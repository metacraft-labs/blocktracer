#!/usr/bin/env node
// sui-source-plan.mjs — the source resolution plan for every Sui package the committed
// windows' transactions entered: identity → provider → revision → files.
//
//   node tools/chain/sui-source-plan.mjs                       # offline: re-plan from the fixture
//   node tools/chain/sui-source-plan.mjs --record [--cache DIR]
//                                   # ask the snapshot manifest, MVR and GitHub; write the fixture
//
// ── WHAT IT RECORDS ───────────────────────────────────────────────────────────────────
//
// The packages are S1's: the 26 identities `sui-packages.mjs` resolves from the committed
// transcripts and the executed record (`measurements/sui-entered-modules.json`). For each,
// `lib/sui-source.mjs` picks the provider (framework snapshot for a system package, the Move
// Registry otherwise) and `--record` asks it:
//
//   - the snapshot manifest at the commit `main` named when the reading was taken (recorded),
//     the protocol version each system package's transactions executed under (from the
//     transcript's checkpoint reads), and the snapshot's compiled bytes for that protocol,
//     compared module by module with the chain's;
//   - MVR's reverse resolution for every non-system storage id (one bulk request), and for
//     each registered one its answer at the version that ran — plus, for an upgraded
//     package, its latest answer, kept only as the control that shows they differ;
//   - for every located package, the tree at the revision (a tag resolved to its commit),
//     its Move.toml and `sources/**.move` fetched through `fetchLimited`, each checked
//     against its git blob id, and the repository's root licence.
//
// The fixture `measurements/sui-source-plan.json` keeps the plan and the answers it was
// made from — the manifest entries it used (and the protocols next to them), the snapshot
// module digests, MVR's answers verbatim (reduced to the fields read) — and per file only
// its path, size and SHA-256. Sources are NOT committed: they are written under the cache
// directory, outside the repository. The offline mode re-plans every package from the
// fixture's answers and the transcripts, and fails if any outcome or revision differs.
//
// `--record` reaches the network only through the one egress path (lib/egress-proxy.mjs): every
// fetch and every git listing is made by a client in a bubblewrap sandbox with no network of its
// own, whose only way out is the egress proxy. It needs `SUI_SANDBOX_BWRAP` (the flake's dev shells
// set it) and a Node and a git from the Nix store (`SUI_EGRESS_NODE`, else this process's node), and
// is refused where the sandbox cannot be made.
//
// Exit status: 0 the plan re-derives, 1 it does not, 2 no fixture.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { enteredPackages, normalizeId, packagesFromTranscript } from './lib/sui-packages.mjs';
import {
  checkedSystemPlan, classifyLicence, decodeSnapshotPackage, defaultSourceCacheDir, ensurePrivateDir, fetchLimited,
  fetchPackageFiles,
  gitBlobId, gitTree, licenceFile, moveTomlDependencies, MVR_ENDPOINT, mvrSourcePlan, outcome,
  parseRepository, rawUrl, republicationFor, REPUBLICATION_RULE, safeMvrName, SNAPSHOT_DIR, SNAPSHOT_MANIFEST, SOURCE_PLAN_FORMAT, SUI_REPOSITORY,
  transactionProtocols, LIMITS,
} from './lib/sui-source.mjs';
import { ENTERED, TRANSCRIPTS } from './sui-package-identity-check.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLAN = join(HERE, 'measurements', 'sui-source-plan.json');
export const WINDOWS = Object.freeze(['28845372-28845373', '336000001']);

/**
 * The packages entered, from the committed record: per identity, its window, the
 * transactions that entered it and the protocol version each executed under.
 */
export function enteredIdentities() {
  const entered = JSON.parse(readFileSync(ENTERED, 'utf8')).transactions;
  const pk = Object.fromEntries(WINDOWS.map((w) => [w, packagesFromTranscript(join(TRANSCRIPTS, w))]));
  const proto = Object.fromEntries(WINDOWS.map((w) => [w, transactionProtocols(join(TRANSCRIPTS, w))]));
  const out = new Map();
  for (const t of entered) {
    if (t.steppedModules.length === 0) continue;
    const at = proto[t.window].get(t.digest);
    if (at === undefined) throw new Error(`${t.digest}: no checkpoint read in its transcript lists it`);
    for (const p of enteredPackages(t.steppedModules, pk[t.window])) {
      const key = `${p.storageId}@${p.version}`;
      if (!out.has(key)) out.set(key, { pkg: p, window: t.window, digests: [], protocols: new Set() });
      out.get(key).digests.push(t.digest);
      out.get(key).protocols.add(at.protocolVersion);
    }
  }
  for (const [key, e] of out) {
    // A system package at one version that two protocols ran is possible (the framework need
    // not change between protocols) but then the plan would need one row per protocol; the
    // committed windows have none, so it is refused here rather than silently collapsed.
    if (e.pkg.system && e.protocols.size !== 1) {
      throw new Error(`${key} ran under protocols ${[...e.protocols].join(', ')}`);
    }
  }
  return { entries: [...out.values()], packages: pk };
}

/** One package's plan from recorded answers: the provider's outcome, without the files. */
export function planFor(e, fixture) {
  if (e.pkg.system) {
    const protocolVersion = [...e.protocols][0];
    const snap = fixture.snapshot.modules[String(protocolVersion)]?.[e.pkg.storageId] ?? null;
    if (snap === null && fixture.snapshot.entries[String(protocolVersion)] !== undefined) {
      throw new Error(`no recorded snapshot for ${e.pkg.storageId} at protocol ${protocolVersion}`);
    }
    return { provider: 'framework-snapshot',
             ...checkedSystemPlan(e.pkg, protocolVersion, fixture.snapshot.entries, snap ?? []) };
  }
  const name = fixture.mvr.reverse[e.pkg.storageId] ?? null;
  const atVersion = name === null ? null : fixture.mvr.answers[`${name}/${e.pkg.version}`] ?? null;
  return { provider: 'move-registry', ...mvrSourcePlan(e.pkg, { name, atVersion }) };
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function record(cacheDir) {
  // The cache holds the files the verifier compiles, so it must be the user's own
  // (`ensurePrivateDir`: created 0700, refused when another user owns it, others can write
  // to it or its path holds a symbolic link).
  ensurePrivateDir(cacheDir);
  const { entries } = enteredIdentities();
  let mvrRequests = 0;
  const mvrJson = async (path, body) => {
    mvrRequests++;
    await pause(400);
    try {
      return JSON.parse((await fetchLimited(`${MVR_ENDPOINT}${path}`, {
        maxBytes: LIMITS.maxApiBytes, method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        headers: { 'content-type': 'application/json', accept: 'application/json' } })).toString('utf8'));
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  };
  const rawPace = () => pause(120);

  // The snapshot manifest and compiled bytes, at the commit `main` names now.
  const { owner, repo } = SUI_REPOSITORY;
  const snapTree = await gitTree({ owner, repo, revision: 'main', path: SNAPSHOT_DIR, cacheDir });
  const blob = (p) => snapTree.entries.find((x) => x.path === p);
  const fetchBlob = async (p, maxBytes) => {
    const b = blob(p);
    if (b === undefined) return null;
    const bytes = await fetchLimited(rawUrl(owner, repo, snapTree.commit, p), { maxBytes });
    await rawPace();
    if (gitBlobId(bytes) !== b.blobId) throw new Error(`${p}: not the blob the tree names`);
    return bytes;
  };
  const manifestBytes = await fetchBlob(SNAPSHOT_MANIFEST, LIMITS.maxApiBytes);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const protocols = Object.keys(manifest).map(Number).sort((a, b) => a - b);
  const snapshotDirs = [...new Set(snapTree.entries
    .map((x) => /\/bytecode_snapshot\/(\d+)\//.exec(x.path)?.[1]).filter(Boolean).map(Number))]
    .sort((a, b) => a - b);
  const used = new Set(entries.filter((e) => e.pkg.system).map((e) => [...e.protocols][0]));
  // The protocols used, the ones beside them (the adjacent-revision control), and 28–30,
  // around protocol 29, which has a snapshot directory and no manifest entry.
  const excerpt = new Set([28, 29, 30]);
  for (const p of used) for (const q of [p - 1, p, p + 1]) excerpt.add(q);
  const fixture = {
    format: SOURCE_PLAN_FORMAT,
    measuredAt: new Date().toISOString(),
    snapshot: {
      repository: `https://github.com/${owner}/${repo}`,
      manifestPath: SNAPSHOT_MANIFEST,
      pinnedFrom: 'main',
      commit: snapTree.commit,
      manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
      protocols,
      snapshotDirectories: snapshotDirs,
      entries: Object.fromEntries([...excerpt].sort((a, b) => a - b)
        .filter((p) => manifest[String(p)] !== undefined).map((p) => [String(p), manifest[String(p)]])),
      modules: {},
    },
    mvr: { endpoint: MVR_ENDPOINT, requests: 0, reverse: {}, answers: {}, latest: {} },
    republicationRule: REPUBLICATION_RULE,
    licences: {},
    packages: [],
  };
  // Snapshot bytes for every (protocol used, system package entered) — and the same
  // packages at each OTHER used protocol, which is the version-mismatch control.
  const systemIds = [...new Set(entries.filter((e) => e.pkg.system).map((e) => e.pkg.storageId))];
  for (const p of used) {
    fixture.snapshot.modules[String(p)] = {};
    for (const id of systemIds) {
      const bytes = await fetchBlob(`${SNAPSHOT_DIR}/bytecode_snapshot/${p}/${id}`, LIMITS.maxFileBytes);
      if (bytes === null) continue;
      const s = decodeSnapshotPackage(bytes);
      fixture.snapshot.modules[String(p)][id] = s.modules;
    }
  }

  // MVR: one reverse resolution for every non-system storage id, then per registered package
  // the version that ran, and for an upgraded one the latest (the control).
  const others = entries.filter((e) => !e.pkg.system);
  const rev = await mvrJson('/v1/reverse-resolution/bulk',
                            { package_ids: others.map((e) => e.pkg.storageId) });
  for (const [id, v] of Object.entries(rev?.resolution ?? {})) {
    if (v?.name) fixture.mvr.reverse[normalizeId(id)] = v.name;
  }
  const reduce = (a) => (a === null ? null : { name: a.name, version: a.version,
    package_address: a.package_address, git_info: a.git_info ?? null });
  for (const e of others) {
    const name = fixture.mvr.reverse[e.pkg.storageId];
    if (name === undefined) continue;
    // A name outside MVR's grammar is never put into a request path; planFor reports it.
    try { safeMvrName(name); } catch { continue; }
    fixture.mvr.answers[`${name}/${e.pkg.version}`] = reduce(await mvrJson(`/v1/names/${name}/${e.pkg.version}`));
    if (e.pkg.version > 1) fixture.mvr.latest[name] = reduce(await mvrJson(`/v1/names/${name}`));
  }
  fixture.mvr.requests = mvrRequests;

  // Per package: the plan, then the tree and the files for a located one.
  const trees = new Map();
  for (const e of entries) {
    let plan = planFor(e, fixture);
    const row = { storageId: e.pkg.storageId, originalId: e.pkg.originalId, version: e.pkg.version,
                  system: e.pkg.system, window: e.window, transactions: e.digests.length };
    if (plan.found) {
      const r = parseRepository(plan.source.repository);
      const key = `${r.owner}/${r.repo}@${plan.source.revision}:${plan.source.path}`;
      if (!trees.has(key)) {
        trees.set(key, await gitTree({ owner: r.owner, repo: r.repo, revision: plan.source.revision,
                                       path: plan.source.path, cacheDir }));
      }
      const tree = trees.get(key);
      if (tree === null) {
        plan = { provider: plan.provider, ...outcome('revision-not-found', { claimed: plan.source }) };
      } else {
        const got = await fetchPackageFiles({ owner: r.owner, repo: r.repo, commit: tree.commit,
          path: plan.source.path, entries: tree.entries, pace: rawPace });
        if (got === null) {
          plan = { provider: plan.provider, ...outcome('not-a-move-package', { claimed: { ...plan.source, commit: tree.commit } }) };
        } else if (got.limits) {
          plan = { provider: plan.provider, ...outcome('limits-exceeded', { detail: got.limits }) };
        } else {
          plan.source.commit = tree.commit;
          const dest = join(cacheDir, 'src', `${r.owner}__${r.repo}`, tree.commit, plan.source.path);
          for (const f of got.files) {
            mkdirSync(dirname(join(dest, f.path)), { recursive: true });
            writeFileSync(join(dest, f.path), f.bytes);
          }
          const toml = got.files.find((f) => f.path === 'Move.toml');
          plan.moveTomlDependencies = moveTomlDependencies(toml.bytes.toString('utf8'));
          plan.files = got.files.map(({ path, size, sha256 }) => ({ path, size, sha256 }));
          plan.sourceBytes = got.bytes;
          const lk = `${r.owner}/${r.repo}@${tree.commit}`;
          if (fixture.licences[lk] === undefined) {
            const lf = licenceFile(tree.root);
            if (lf === null) {
              fixture.licences[lk] = { file: null, spdx: null, permitsRepublishing: null };
              fixture.licences[lk].republication = republicationFor(fixture.licences[lk]);
            } else {
              const text = await fetchLimited(rawUrl(r.owner, r.repo, tree.commit, lf.path));
              await rawPace();
              if (gitBlobId(text) !== lf.blobId) throw new Error(`${lk} ${lf.path}: not its blob`);
              const c = classifyLicence(text.toString('utf8'));
              fixture.licences[lk] = { file: lf.path, ...c, republication: republicationFor(c) };
            }
          }
          plan.licence = lk;
        }
      }
    }
    fixture.packages.push({ ...row, ...plan });
    console.error(`${row.storageId.slice(0, 10)}…@${row.version} ${plan.provider} ${plan.outcome}`
      + `${plan.source ? ` ${plan.source.revision}` : ''}${plan.sourceBytes ? ` ${plan.sourceBytes} B` : ''}`);
  }
  writeFileSync(PLAN, `${JSON.stringify(fixture, null, 1)}\n`);
  return 0;
}

/** Re-plan every package from the fixture's answers; the differences, as sentences. */
export function replan(fixture) {
  const { entries } = enteredIdentities();
  const diffs = [];
  if (entries.length !== fixture.packages.length) {
    diffs.push(`${entries.length} packages entered, the fixture plans ${fixture.packages.length}`);
  }
  for (const e of entries) {
    const row = fixture.packages.find((r) => r.storageId === e.pkg.storageId && r.version === e.pkg.version);
    if (row === undefined) { diffs.push(`${e.pkg.storageId}@${e.pkg.version}: not in the fixture`); continue; }
    const p = planFor(e, fixture);
    // Fetch-time outcomes (revision, path, limits) can only narrow a located plan.
    const fetchTime = ['revision-not-found', 'not-a-move-package', 'limits-exceeded'];
    if (p.outcome !== row.outcome && !(p.outcome === 'located' && fetchTime.includes(row.outcome))) {
      diffs.push(`${e.pkg.storageId}@${e.pkg.version}: re-planned ${p.outcome}, recorded ${row.outcome}`);
    } else if (p.found && row.found && p.source.revision !== row.source.revision) {
      diffs.push(`${e.pkg.storageId}@${e.pkg.version}: revision ${p.source.revision}, recorded ${row.source.revision}`);
    }
  }
  return diffs;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--record')) {
    const i = argv.indexOf('--cache');
    // The default is `defaultSourceCacheDir()`: `$TMPDIR/sui-src-cache` under a TMPDIR of the
    // user's own, else `$XDG_CACHE_HOME/blocktracer/sui-src-cache` (or under `~/.cache`).
    return record(i >= 0 ? argv[i + 1] : defaultSourceCacheDir());
  }
  if (!existsSync(PLAN)) { console.error(`no committed plan at ${PLAN}`); return 2; }
  const fixture = JSON.parse(readFileSync(PLAN, 'utf8'));
  const diffs = replan(fixture);
  for (const r of fixture.packages) {
    console.error(`${r.storageId.slice(0, 10)}…@${r.version} ${r.provider} ${r.outcome}`
      + `${r.source ? ` ${r.source.revision}` : ''}${r.sourceBytes ? ` ${r.sourceBytes} B, ${r.files.length} files` : ''}`);
  }
  for (const d of diffs) console.error(`DIFFERS: ${d}`);
  return diffs.length ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { console.error(e.stack ?? e.message); process.exit(1); });
}
