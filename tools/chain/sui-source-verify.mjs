#!/usr/bin/env node
// sui-source-verify.mjs — compile every located Sui package source and compare it, module
// by module and byte for byte, with the package that ran.
//
//   node tools/chain/sui-source-verify.mjs
//        # offline: check the committed reading (hashes re-derive, chain bytes are the
//        # transcripts', sources are the plan's)
//   node tools/chain/sui-source-verify.mjs --sui <sui binary> [--only <id@version>]
//        [--bwrap <bubblewrap>] [--cache DIR] [--git-cache DIR] [--dep-cache DIR]
//        [--fetch-dependencies] [--keep]
//        # compile and compare; writes measurements/sui-source-verify.json
//   node tools/chain/sui-source-verify.mjs --sui <sui binary> [--bwrap <bubblewrap>] --record-fixture [--profile P]
//
// ── PROFILES AND THE TWO RATES ────────────────────────────────────────────────────────
//
// Each package is compiled under the `default` profile, and under `v6` only when `default`
// compiled and compared as a mismatch (`verifyPackage` in lib/sui-verify.mjs, whose header
// says what each profile is). Both attempts are recorded, with the profile that matched and
// the package's classification. The reading's `rates` and this script's output state the
// verification rate twice — `default` alone, and `default` or `v6` — and the offline check
// re-derives both from the attempts, so neither figure can be edited by hand without the
// check going red.
//
// ── INPUTS ────────────────────────────────────────────────────────────────────────────
//
// The packages are the ones `sui-source-plan.mjs` located (`measurements/sui-source-plan.json`,
// outcome `located`); their source files are read from the plan's cache directory
// (`<cache>/src/<owner>__<repo>/<commit>/<path>`, as `--record` wrote them), each checked
// against the SHA-256 the plan recorded. The bytes that ran are decoded from the committed
// GraphQL transcripts (`sui-packages.mjs`), at the storage id and version the trace entered —
// never at the registry's latest version.
//
// A `local` dependency is taken from another located package of the same repository and
// commit when the plan has one (Sui's framework depends on `../move-stdlib`). With
// `--fetch-dependencies`, one the plan does not have is fetched through the same blob-bound
// path the plan uses (`gitTree` + `fetchPackageFiles`), from the same commit; without it, the
// package is `build-failed` with the dependency named.
//
// A `git` dependency, transitively, and the framework the compiler would add implicitly, are
// never fetched by the compiler: `lib/sui-deps.mjs` resolves them from the dependency cache
// (`--dep-cache`, default `$XDG_CACHE_HOME/blocktracer/sui-deps` or
// `~/.cache/blocktracer/sui-deps`, a directory of the user's own, mode 0700), names them by
// `local` paths in the staged manifests, and refuses the build before the compiler starts when
// one is missing. Nothing in that cache is trusted: each entry is proved from its commit id
// (lib/sui-deps.mjs's header). A named revision (a tag) is bound to its commit by the
// committed records — the plan's located rows and the committed reading's resolved
// dependencies — and, with `--fetch-dependencies`, asked of github.com again on every run; a
// tag that now names another commit than the committed record is refused.
// `--fetch-dependencies` fills that cache first through the same blob-bound path
// (`fetchIntoCache`); without it the cache must already hold the graph. The compiler's own
// cache (`--git-cache`, its MOVE_HOME) is then expected to stay empty.
//
// ── RUNNING IT ────────────────────────────────────────────────────────────────────────
//
// Each compile is an external process whose memory this script cannot bound, so run it
// under a resource-limited unit, one package per run (`--only`), e.g.
//
//   systemd-run --user --unit=<name> --collect -p MemoryMax=3G -p RuntimeMaxSec=600 --wait \
//     --setenv=TMPDIR=<scratch> node tools/chain/sui-source-verify.mjs --sui <sui> --only 0x1@25
//
// Every package is built in one fresh directory made for the run (`privateScratch`,
// lib/sui-source.mjs): `$TMPDIR/sui-build-XXXXXX` when TMPDIR is a directory of the user's
// that nobody else can write to, else `$XDG_CACHE_HOME/blocktracer/sui-build/sui-build-XXXXXX`
// (or under `~/.cache`), mode 0700, owner and symbolic links checked; it is removed at the end
// unless `--keep`. The plan's source cache (`--cache`) defaults to `$TMPDIR/sui-src-cache` under
// such a TMPDIR, else `…/blocktracer/sui-src-cache`, and is refused when it is not private.
//
// With `--only`, the row for that package replaces its row in the reading and the others are
// kept, and the row records the memory peak of the cgroup the run was in (the unit's, which
// includes the compiler) and the run's wall time.
//
// The compiler is started in a bubblewrap sandbox (`sandboxIsolation` in lib/sui-verify.mjs,
// whose header lists what it holds): no network, a new root with only the compiler's Nix
// closure and the build directory, and an environment set in full. bubblewrap is named by
// `--bwrap`, or by `SUI_SANDBOX_BWRAP`, which the flake's dev shells set to the pinned
// nixpkgs bubblewrap (pass it through a unit with `--setenv=SUI_SANDBOX_BWRAP=…`); it is
// never looked up on PATH. A compile needs Linux, unprivileged user namespaces and a `sui`
// from the Nix store; elsewhere the run is refused before any package is staged.
// `--fetch-dependencies` fetches before the compile, through the one egress path
// (lib/egress-proxy.mjs): its fetch and git clients run in a bubblewrap sandbox with no network
// of its own, the egress proxy's socket their only way out. That sandbox names bubblewrap by
// `SUI_SANDBOX_BWRAP` alone and needs a Node and a git from the Nix store (`SUI_EGRESS_NODE`, else
// this process's node); where it cannot be made, the fetch is refused.
//
// Exit status: 0 the reading is consistent / every package compared ran; 1 it is not / a run
// failed for a reason other than a verdict; 2 no plan or no reading, or no sandbox.

import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeId } from './lib/sui-packages.mjs';
import {
  committedBindings, defaultDependencyCacheDir, dependencyCache, fetchIntoCache,
} from './lib/sui-deps.mjs';
import {
  defaultSourceCacheDir, ensurePrivateDir, fetchPackageFiles, gitResolveRevision, gitTree, parseRepository, privateScratch,
  safeRepoPath,
} from './lib/sui-source.mjs';
import {
  BUILD_PROFILES, buildPackage, cgroupMemoryPeak, CLASSIFICATIONS, publishableLog, rederivePackage, sandboxIsolation,
  SECRET_LINE,
  stageTree, suiVersion, verificationRates, VERIFY_FORMAT, verifyPackage,
} from './lib/sui-verify.mjs';
import { enteredIdentities, PLAN } from './sui-source-plan.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const READING = join(HERE, 'measurements', 'sui-source-verify.json');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const keyOf = (r) => `${r.storageId}@${r.version}`;

/** Where the plan's cache keeps a located package's files. */
export const sourceDir = (cache, source) => {
  const r = parseRepository(source.repository);
  if (r === null) throw new Error(`'${source.repository}' is not a GitHub repository URL`);
  if (!/^[0-9a-f]{40}$/.test(String(source.commit))) throw new Error(`'${source.commit}' is not a commit id`);
  const path = safeRepoPath(source.path, { allowEmpty: true });
  return join(cache, 'src', `${r.owner}__${r.repo}`, source.commit, ...(path ? path.split('/') : []));
};

/** A bundle over files on disk: `{ path, files, read }`. */
export const diskBundle = (dir, path, files) => ({
  path, files,
  read: (rel) => { const p = join(dir, ...rel.split('/')); return existsSync(p) ? readFileSync(p) : null; },
});

/**
 * A `{ id, version }` selector from `--only`: a storage id (short ids such as `0x1` are
 * normalised) or a unique prefix of one, `@`, a version.
 */
export function selectRow(rows, only) {
  const m = /^(0x[0-9a-fA-F]+)@(\d+)$/.exec(String(only));
  if (m === null) throw new Error(`--only '${only}' is not <storage id>@<version>`);
  const v = Number(m[2]);
  const exact = m[1].length <= 66 ? normalizeId(m[1]) : null;
  const hits = rows.filter((r) => r.version === v
    && (r.storageId === exact || r.storageId.startsWith(m[1].toLowerCase())));
  const exactHit = hits.filter((r) => r.storageId === exact);
  if (exactHit.length === 1) return exactHit[0];
  if (hits.length !== 1) throw new Error(`--only '${only}' matches ${hits.length} located package(s)`);
  return hits[0];
}

/** The resolver for `local` dependencies: the plan's own rows first, then (optionally) a fetch. */
function localResolver({ row, plan, cache, fetchDependencies }) {
  return async (repoPath) => {
    const sibling = plan.packages.find((r) => r.outcome === 'located'
      && r.source.repository === row.source.repository && r.source.commit === row.source.commit
      && r.source.path === repoPath);
    if (sibling) return diskBundle(sourceDir(cache, sibling.source), repoPath, sibling.files);
    if (!fetchDependencies) return null;
    const { owner, repo } = parseRepository(row.source.repository);
    const tree = await gitTree({ owner, repo, revision: row.source.commit, path: repoPath, cacheDir: cache });
    if (tree === null) return null;
    const got = await fetchPackageFiles({ owner, repo, commit: tree.commit, path: repoPath, entries: tree.entries });
    if (got === null || got.limits) return null;
    const dir = sourceDir(cache, { ...row.source, path: repoPath });
    for (const f of got.files) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      writeFileSync(join(dir, f.path), f.bytes);
    }
    return diskBundle(dir, repoPath, got.files.map(({ path, size, sha256: h }) => ({ path, size, sha256: h })));
  };
}

/** The plan's located rows as `{ repository, revision, commit }`: committed tag bindings. */
export const planBindingRows = (plan) => plan.packages.filter((r) => r.outcome === 'located' && r.source)
  .map((r) => ({ repository: r.source.repository, revision: r.source.revision, commit: r.source.commit }));

/** A committed reading's resolved dependency rows, every attempt of every package. */
export const readingBindingRows = (reading) => (reading?.packages ?? [])
  .flatMap((p) => (p.attempts ?? []).flatMap((a) => a.dependencies?.resolved ?? []));

/** One located plan row, compiled and compared under `default`, then `v6` on a mismatch. */
export async function verifyRow({ row, plan, chainModules, cache, sui, gitCache, keep,
                                  fetchDependencies, runImpl, depCache, compilerVersion, isolation, bindings,
                                  scratch: given }) {
  const bundle = diskBundle(sourceDir(cache, row.source), row.source.path, row.files);
  // A scratch made here is this row's and goes with it (unless `keep`); a given one is the caller's.
  const scratch = given ?? privateScratch('sui-build');
  try {
    return await verifyRowIn({ row, plan, chainModules, cache, sui, gitCache, keep, fetchDependencies, runImpl,
                               depCache, compilerVersion, isolation, bindings, bundle, scratch });
  } finally {
    if (given === undefined && !keep) rmSync(scratch, { recursive: true, force: true });
  }
}

async function verifyRowIn({ row, plan, chainModules, cache, sui, gitCache, keep, fetchDependencies, runImpl,
                             depCache, compilerVersion, isolation, bindings, bundle, scratch }) {
  const deps = depCache ?? defaultDependencyCacheDir();
  const v = await verifyPackage({
    bundle, chainModules, sui, keep, runImpl, scratch, compilerVersion, depCache: deps,
    resolveLocal: localResolver({ row, plan, cache, fetchDependencies }),
    moveHome: gitCache ?? undefined,
    ...(isolation ? { isolation } : {}),
    bindings: bindings ?? committedBindings(planBindingRows(plan)),
    ...(fetchDependencies ? {
      fetchDependency: (spec) => fetchIntoCache({ cache: dependencyCache(deps), gitCacheDir: cache, ...spec }),
      resolveRevision: ({ repository, revision }) => {
        const { owner, repo } = parseRepository(repository);
        return gitResolveRevision({ owner, repo, revision, cacheDir: cache });
      },
    } : {}),
  });
  return {
    storageId: row.storageId, originalId: row.originalId, version: row.version, system: row.system,
    provider: row.provider, ...(row.registryName ? { registryName: row.registryName } : {}),
    ...(row.protocolVersion !== undefined ? { protocolVersion: row.protocolVersion } : {}),
    source: { repository: row.source.repository, commit: row.source.commit, path: row.source.path },
    ...v,
  };
}

/** The bytes that ran, per `<storage id>@<version>`, from the committed transcripts. */
export function chainModulesByKey() {
  const { entries } = enteredIdentities();
  return new Map(entries.map((e) => [`${e.pkg.storageId}@${e.pkg.version}`, e.pkg.modules]));
}

/** Check a committed reading offline. Returns the problems, as sentences. */
export function checkReading(reading, plan, chain = chainModulesByKey()) {
  const out = [];
  if (reading.format !== VERIFY_FORMAT) out.push(`format ${reading.format}, expected ${VERIFY_FORMAT}`);
  if (JSON.stringify(reading.profiles) !== JSON.stringify(BUILD_PROFILES)) {
    out.push('the reading\'s profiles are not the named build profiles');
  }
  if (JSON.stringify(reading.classifications) !== JSON.stringify(CLASSIFICATIONS)) {
    out.push('the reading\'s classifications are not the named classifications');
  }
  // The reading is published; a host path in it (a build log, a cache) is a leak.
  // Matched anywhere in a string, not only at its start: a log line repeats a command line.
  const text = JSON.stringify(reading);
  const hostPath = /(?:^|[^A-Za-z0-9_.<>-])\/(?:home|tmp|run|var|nix|Users|root|sys)\/[^\s"]*/.exec(text);
  if (hostPath) out.push(`the reading contains a host path (${hostPath[0].slice(0, 60)}…)`);
  // Key material: the scratch HOME's throwaway client key must never reach the reading.
  // Each string is tested line by line, the way `publishableLog` scrubs it.
  const strings = [];
  JSON.stringify(reading, (_, v) => { if (typeof v === 'string') strings.push(v); return v; });
  if (strings.some((v) => v.split('\n').some((l) => SECRET_LINE.test(l)))) {
    out.push('the reading contains key material (a recovery phrase, a keypair line or a private key)');
  }
  // A cgroup path names host-local units.
  const cgroup = /[A-Za-z0-9@_.-]+\.(?:slice|scope)\//.exec(text);
  if (cgroup) out.push(`the reading contains a cgroup path (${cgroup[0].slice(0, 60)}…)`);
  // The rates' denominators are the plan's: every located package recorded, and the plan's
  // not-located rows exactly, so neither figure can be taken over a subset.
  const planNotLocated = plan.packages.filter((r) => r.outcome !== 'located')
    .map((r) => ({ storageId: r.storageId, version: r.version, planOutcome: r.outcome }));
  if (JSON.stringify(reading.notLocated) !== JSON.stringify(planNotLocated)) {
    out.push('the reading\'s not-located packages are not the plan\'s');
  }
  const located = new Map(plan.packages.filter((r) => r.outcome === 'located').map((r) => [keyOf(r), r]));
  const seenKeys = new Set();
  let planBindings = new Map();
  try { planBindings = committedBindings(planBindingRows(plan)); } catch (e) { out.push(e.message); }
  for (const p of reading.packages) {
    const k = keyOf(p);
    if (seenKeys.has(k)) { out.push(`${k}: recorded twice`); continue; }
    seenKeys.add(k);
    const planned = located.get(k);
    if (planned === undefined) { out.push(`${k}: not a located package in the plan`); continue; }
    if (planned.source.commit !== p.source.commit || planned.source.path !== p.source.path) {
      out.push(`${k}: compiled ${p.source.commit}:${p.source.path}, the plan located ${planned.source.commit}:${planned.source.path}`);
    }
    if (!Object.hasOwn(CLASSIFICATIONS, p.classification)) {
      out.push(`${k}: classification '${p.classification}' is not a named classification`);
    }
    for (const a of p.attempts ?? []) {
      if (!Object.hasOwn(BUILD_PROFILES, a.profile)) out.push(`${k}: profile '${a.profile}' is not a named profile`);
    }
    const ran = chain.get(k);
    if (ran === undefined) { out.push(`${k}: no transcript holds the package that ran`); continue; }
    const ranSha = new Map(ran.map((m) => [m.name, sha256(m.bytes)]));
    for (const a of p.attempts ?? []) {
      for (const m of a.modules) {
        if (m.chainSha256 !== undefined && ranSha.get(m.name) !== m.chainSha256) {
          out.push(`${k}: ${a.profile}: module ${m.name}'s recorded chain bytes are not the transcript's`);
        }
      }
      const onChain = a.modules.filter((m) => m.chainSha256 !== undefined).map((m) => m.name).sort();
      if (onChain.join() !== [...ranSha.keys()].sort().join()) {
        out.push(`${k}: ${a.profile}: the reading's chain modules are not the package's (${onChain.length} vs ${ranSha.size})`);
      }
    }
    for (const d of rederivePackage(p)) out.push(`${k}: ${d}`);
    // A resolved dependency is bound to a commit: its own revision when that is a commit id,
    // and the plan's binding when the plan names the same revision.
    for (const a of p.attempts ?? []) {
      for (const d of a.dependencies?.resolved ?? []) {
        const at = `${k}: ${a.profile}: dependency ${d.repository}@${d.revision}:${d.subdir || '.'}`;
        if (!/^[0-9a-f]{40}$/.test(String(d.commit))) out.push(`${at} records no commit id`);
        else if (d.commitObject !== undefined && !/^[0-9a-f]{40}$/.test(String(d.commitObject))) {
          out.push(`${at} records a tagged commit that is not a commit id`);
        }
        else if (/^[0-9a-f]{40}$/.test(String(d.revision)) && d.commit !== d.revision) out.push(`${at} records commit ${d.commit}`);
        else if (planBindings.has(`${d.repository}@${d.revision}`) && planBindings.get(`${d.repository}@${d.revision}`) !== d.commit) {
          out.push(`${at} records commit ${d.commit}, the plan binds it to ${planBindings.get(`${d.repository}@${d.revision}`)}`);
        }
      }
    }
  }
  for (const k of located.keys()) if (!seenKeys.has(k)) out.push(`${k}: located in the plan, not in the reading`);
  // Both rates, re-derived from the attempts; a figure that is not the attempts' is forged.
  const want = verificationRates(reading.packages, (reading.notLocated ?? []).length);
  for (const way of ['defaultOnly', 'defaultOrV6']) {
    const got = reading.rates?.[way];
    for (const [f, n] of Object.entries(want[way])) {
      if (got?.[f] !== n) out.push(`rate ${way}.${f}: recorded ${got?.[f]}, the attempts say ${n}`);
    }
  }
  return out;
}

/** The two rates as one line each, for the CLI. */
export const rateLines = (rates) => [
  `verification rate, default only:   ${rates.defaultOnly.verified}/${rates.defaultOnly.located} located `
    + `(${rates.defaultOnly.verified}/${rates.defaultOnly.entered} entered)`,
  `verification rate, default or v6:  ${rates.defaultOrV6.verified}/${rates.defaultOrV6.located} located `
    + `(${rates.defaultOrV6.verified}/${rates.defaultOrV6.entered} entered)`,
];

/** One line per attempt of a package, for the CLI. */
const attemptLines = (p) => p.attempts.map((a) => `${p.storageId.slice(0, 10)}…@${p.version} ${a.profile} `
  + `${a.outcome}: ${a.counts.byteEqual}/${a.counts.onChain} byte-equal, built ${a.counts.built}`
  + `${a.build?.binaryVersions ? ` (bytecode v${a.build.binaryVersions.join(',')})` : ''}`
  + `${a.build?.reason ? ` — ${a.build.reason}` : ''}`);

// ── THE SELFTEST'S REAL-COMPILE FIXTURE ───────────────────────────────────────────────

/** The two-module package the selftest compiles, and the bytes it is expected to produce. */
export const FIXTURE_DIR = join(HERE, '..', '..', 'fixtures', 'sui-verify');
export const FIXTURE_EXPECTED = join(FIXTURE_DIR, 'expected.json');

/** A fixture package directory as a bundle: every file under it, hashed from disk. */
export function fixtureBundle(dir) {
  const files = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const p = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) { if (p !== 'build') walk(p); continue; }
      if (p === 'Move.toml' || (p.startsWith('sources/') && p.endsWith('.move'))) {
        const b = readFileSync(join(dir, p));
        files.push({ path: p, size: b.length, sha256: sha256(b) });
      }
    }
  };
  walk('');
  return diskBundle(dir, '', files.sort((a, b) => (a.path < b.path ? -1 : 1)));
}

/**
 * Compile `fixtures/sui-verify/tiny` and write the bytes it produced to `expected.json`,
 * with the compiler that produced them. Run once per compiler pin; the selftest then holds
 * every later compile with that compiler to these bytes.
 */
async function recordFixture(sui, profile, isolation) {
  const bundle = fixtureBundle(join(FIXTURE_DIR, 'tiny'));
  const work = privateScratch('sui-build');
  try {
    const staged = await stageTree(join(work, 'tree'), bundle, async () => null);
    const b = await buildPackage({ sui, packageDir: staged.packageDir, profile, isolation, buildRoot: work,
                                   home: join(work, 'home'), moveHome: join(work, 'move-home') });
    if (!b.ok) { console.error(publishableLog(b.stderrTail, { work, sui, also: [isolation.executable] })); return 1; }
    writeAtomic(FIXTURE_EXPECTED, {
      note: 'The modules `sui move build` produced from ./tiny under the named profile, with the '
        + 'compiler named. Written by `node tools/chain/sui-source-verify.mjs --sui <sui> --record-fixture`.',
      compiler: await suiVersion(sui), profile,
      sources: bundle.files,
      modules: b.modules.map((m) => ({ name: m.name, size: m.bytes.length, sha256: sha256(m.bytes),
                                       base64: m.bytes.toString('base64') })),
    });
    console.error(`recorded ${b.modules.length} module(s) to ${FIXTURE_EXPECTED}`);
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const writeAtomic = (file, value) => {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`);
  renameSync(tmp, file);
};

const arg = (argv, name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };

export async function main(argv = process.argv.slice(2)) {
  if (!existsSync(PLAN)) { console.error(`no plan at ${PLAN}`); return 2; }
  const plan = JSON.parse(readFileSync(PLAN, 'utf8'));
  const sui = arg(argv, '--sui');
  if (sui === undefined) {
    if (!existsSync(READING)) { console.error(`no committed reading at ${READING}`); return 2; }
    const reading = JSON.parse(readFileSync(READING, 'utf8'));
    const problems = checkReading(reading, plan);
    for (const p of reading.packages) {
      for (const l of attemptLines(p)) console.error(l);
      console.error(`  => ${p.classification} (matched: ${p.matchedProfile ?? 'none'}), bundle ${p.bundle}`);
    }
    // The re-derived rates are printed, not the recorded ones: a forged figure shows as a
    // PROBLEM below, and the line above it is what the attempts support.
    for (const l of rateLines(verificationRates(reading.packages, (reading.notLocated ?? []).length))) {
      console.error(l);
    }
    for (const p of problems) console.error(`PROBLEM: ${p}`);
    return problems.length ? 1 : 0;
  }

  // `--profile` chooses the fixture's profile only: a package is always compiled `default`
  // first, and `v6` only on a mismatch, so a profile cannot be chosen per package.
  // The compiler only ever runs without network access; a host that cannot provide that is
  // refused here, before any package is staged, rather than recorded as failed builds.
  const isolation = sandboxIsolation({ sui, bwrap: arg(argv, '--bwrap') ?? process.env.SUI_SANDBOX_BWRAP });
  if (isolation.refusal) { console.error(`sui-source-verify: ${isolation.refusal}`); return 2; }
  if (argv.includes('--record-fixture')) return recordFixture(sui, arg(argv, '--profile') ?? 'default', isolation);
  if (argv.includes('--profile')) { console.error('--profile applies to --record-fixture only'); return 2; }
  let cache;
  let scratch;
  try {
    cache = ensurePrivateDir(arg(argv, '--cache') ?? defaultSourceCacheDir());
    // One fresh private build directory for the run (`privateScratch`), removed at the end
    // unless `--keep` asks for the build trees to stay.
    scratch = privateScratch('sui-build');
  } catch (e) {
    console.error(`sui-source-verify: ${e.message}`);
    return 2;
  }
  const keep = argv.includes('--keep');
  try {
    return await compareRows({ argv, plan, sui, isolation, cache, scratch, keep });
  } finally {
    if (keep) console.error(`build trees kept in ${scratch}`);
    else rmSync(scratch, { recursive: true, force: true });
  }
}

async function compareRows({ argv, plan, sui, isolation, cache, scratch, keep }) {
  const gitCache = arg(argv, '--git-cache');
  const only = arg(argv, '--only');
  const t0 = Date.now();
  const located = plan.packages.filter((r) => r.outcome === 'located');
  const rows = only === undefined ? located : [selectRow(located, only)];
  const chain = chainModulesByKey();
  const version = await suiVersion(sui);
  const reading = existsSync(READING) ? JSON.parse(readFileSync(READING, 'utf8')) : null;
  // A named revision's committed binding: the plan's, and the committed reading's earlier
  // resolutions. Two committed records that disagree refuse the run.
  let bindings;
  try { bindings = committedBindings([...planBindingRows(plan), ...readingBindingRows(reading)]); } catch (e) {
    console.error(`sui-source-verify: ${e.message}`);
    return 2;
  }
  const done = [];
  for (const row of rows) {
    const chainModules = chain.get(keyOf(row));
    if (chainModules === undefined) throw new Error(`${keyOf(row)}: no transcript holds the package that ran`);
    const r = await verifyRow({ row, plan, chainModules, cache, sui, gitCache, compilerVersion: version, isolation, bindings,
                                depCache: arg(argv, '--dep-cache'), keep, scratch,
                                fetchDependencies: argv.includes('--fetch-dependencies') });
    r.compiler = version;
    r.measuredAt = new Date().toISOString();
    if (only !== undefined) {
      const peak = cgroupMemoryPeak();
      r.run = { wallSeconds: Math.round((Date.now() - t0) / 100) / 10,
                memoryPeakBytes: peak?.peakBytes ?? null };
    }
    done.push(r);
    for (const l of attemptLines(r)) console.error(l);
    console.error(`  => ${r.classification} (matched: ${r.matchedProfile ?? 'none'}), bundle ${r.bundle}`);
    for (const a of r.attempts) if (a.build.log) console.error(a.build.log);
  }
  const kept = (reading?.packages ?? []).filter((p) => !done.some((d) => keyOf(d) === keyOf(p)));
  const order = new Map(plan.packages.map((r, i) => [keyOf(r), i]));
  const packages = [...kept, ...done].sort((a, b) => order.get(keyOf(a)) - order.get(keyOf(b)));
  const notLocated = plan.packages.filter((r) => r.outcome !== 'located')
    .map((r) => ({ storageId: r.storageId, version: r.version, planOutcome: r.outcome }));
  const rates = verificationRates(packages, notLocated.length);
  const out = {
    format: VERIFY_FORMAT,
    measuredAt: new Date().toISOString(),
    plan: { file: 'measurements/sui-source-plan.json', sha256: sha256(readFileSync(PLAN)) },
    profiles: BUILD_PROFILES,
    rule: 'a module is verified only when its compiled bytes equal the bytes that ran; a package '
      + 'with any module not verified (or missing on either side, or a failed build) has its whole '
      + 'bundle discarded under that profile. Profile v6 is tried only after a default mismatch, '
      + 'every attempt is kept, and the rate is stated both ways',
    classifications: CLASSIFICATIONS,
    rates,
    notes: reading?.notes ?? [],
    packages,
    notLocated,
  };
  writeAtomic(READING, out);
  for (const l of rateLines(rates)) console.error(l);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { console.error(e.stack ?? e.message); process.exit(1); });
}
