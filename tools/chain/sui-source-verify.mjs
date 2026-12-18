#!/usr/bin/env node
// sui-source-verify.mjs — compile every located Sui package source and compare it, module
// by module and byte for byte, with the package that ran.
//
//   node tools/chain/sui-source-verify.mjs
//        # offline: check the committed reading (hashes re-derive, chain bytes are the
//        # transcripts', sources are the plan's)
//   node tools/chain/sui-source-verify.mjs --sui <sui binary> [--only <id@version>]
//        [--cache DIR] [--git-cache DIR] [--fetch-dependencies] [--profile default] [--keep]
//        # compile and compare; writes measurements/sui-source-verify.json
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
// package is `build-failed` with the dependency named. A `git` dependency is fetched by the
// compiler into `--git-cache` (default: inside the build's scratch directory).
//
// ── RUNNING IT ────────────────────────────────────────────────────────────────────────
//
// Each compile is an external process whose memory this script cannot bound, so run it
// under a resource-limited unit, one package per run (`--only`), e.g.
//
//   systemd-run --user --unit=<name> --collect -p MemoryMax=3G -p RuntimeMaxSec=600 --wait \
//     --setenv=TMPDIR=<scratch> node tools/chain/sui-source-verify.mjs --sui <sui> --only 0x1@25
//
// With `--only`, the row for that package replaces its row in the reading and the others are
// kept, and the row records the memory peak of the cgroup the run was in (the unit's, which
// includes the compiler) and the run's wall time.
//
// Exit status: 0 the reading is consistent / every package compared ran; 1 it is not / a run
// failed for a reason other than a verdict; 2 no plan or no reading.

import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeId } from './lib/sui-packages.mjs';
import { fetchPackageFiles, gitTree, parseRepository, safeRepoPath } from './lib/sui-source.mjs';
import {
  BUILD_PROFILES, buildPackage, cgroupMemoryPeak, rederive, stageTree, suiVersion, VERIFY_FORMAT,
  verifyBundle,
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

/** One located plan row, compiled and compared. */
export async function verifyRow({ row, plan, chainModules, cache, sui, profile, gitCache, keep,
                                  fetchDependencies, runImpl }) {
  const bundle = diskBundle(sourceDir(cache, row.source), row.source.path, row.files);
  const v = await verifyBundle({
    bundle, chainModules, sui, profile, keep, runImpl,
    resolveLocal: localResolver({ row, plan, cache, fetchDependencies }),
    scratch: join(process.env.TMPDIR ?? tmpdir(), 'sui-verify'),
    moveHome: gitCache ?? undefined,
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
  const located = new Map(plan.packages.filter((r) => r.outcome === 'located').map((r) => [keyOf(r), r]));
  const seenKeys = new Set();
  for (const p of reading.packages) {
    const k = keyOf(p);
    if (seenKeys.has(k)) { out.push(`${k}: recorded twice`); continue; }
    seenKeys.add(k);
    const planned = located.get(k);
    if (planned === undefined) { out.push(`${k}: not a located package in the plan`); continue; }
    if (planned.source.commit !== p.source.commit || planned.source.path !== p.source.path) {
      out.push(`${k}: compiled ${p.source.commit}:${p.source.path}, the plan located ${planned.source.commit}:${planned.source.path}`);
    }
    if (!Object.hasOwn(BUILD_PROFILES, p.profile)) out.push(`${k}: profile '${p.profile}' is not a named profile`);
    const ran = chain.get(k);
    if (ran === undefined) { out.push(`${k}: no transcript holds the package that ran`); continue; }
    const ranSha = new Map(ran.map((m) => [m.name, sha256(m.bytes)]));
    for (const m of p.modules) {
      if (m.chainSha256 !== undefined && ranSha.get(m.name) !== m.chainSha256) {
        out.push(`${k}: module ${m.name}'s recorded chain bytes are not the transcript's`);
      }
    }
    const onChain = p.modules.filter((m) => m.chainSha256 !== undefined).map((m) => m.name).sort();
    if (onChain.join() !== [...ranSha.keys()].sort().join()) {
      out.push(`${k}: the reading's chain modules are not the package's (${onChain.length} vs ${ranSha.size})`);
    }
    for (const d of rederive(p)) out.push(`${k}: ${d}`);
  }
  return out;
}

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
async function recordFixture(sui, profile) {
  const bundle = fixtureBundle(join(FIXTURE_DIR, 'tiny'));
  const scratch = join(process.env.TMPDIR ?? tmpdir(), 'sui-verify');
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(join(scratch, 'fixture-'));
  try {
    const staged = await stageTree(join(work, 'tree'), bundle, async () => null);
    const b = await buildPackage({ sui, packageDir: staged.packageDir, profile,
                                   home: join(work, 'home'), moveHome: join(work, 'move-home') });
    if (!b.ok) { console.error(b.stderrTail); return 1; }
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
      const c = p.counts;
      console.error(`${p.storageId.slice(0, 10)}…@${p.version} ${p.profile} ${p.outcome} `
        + `${c.byteEqual}/${c.onChain} byte-equal (built ${c.built}) bundle ${p.bundle}`);
    }
    for (const p of problems) console.error(`PROBLEM: ${p}`);
    return problems.length ? 1 : 0;
  }

  const profile = arg(argv, '--profile') ?? 'default';
  if (argv.includes('--record-fixture')) return recordFixture(sui, profile);
  const cache = arg(argv, '--cache') ?? join(process.env.TMPDIR ?? tmpdir(), 'sui-src-cache');
  const gitCache = arg(argv, '--git-cache');
  const only = arg(argv, '--only');
  const t0 = Date.now();
  const located = plan.packages.filter((r) => r.outcome === 'located');
  const rows = only === undefined ? located : [selectRow(located, only)];
  const chain = chainModulesByKey();
  const version = await suiVersion(sui);
  const reading = existsSync(READING) ? JSON.parse(readFileSync(READING, 'utf8')) : null;
  const done = [];
  for (const row of rows) {
    const chainModules = chain.get(keyOf(row));
    if (chainModules === undefined) throw new Error(`${keyOf(row)}: no transcript holds the package that ran`);
    const r = await verifyRow({ row, plan, chainModules, cache, sui, profile, gitCache,
                                keep: argv.includes('--keep'),
                                fetchDependencies: argv.includes('--fetch-dependencies') });
    r.compiler = version;
    r.measuredAt = new Date().toISOString();
    if (only !== undefined) {
      const peak = cgroupMemoryPeak();
      r.run = { wallSeconds: Math.round((Date.now() - t0) / 100) / 10,
                memoryPeakBytes: peak?.peakBytes ?? null };
    }
    done.push(r);
    const c = r.counts;
    console.error(`${r.storageId.slice(0, 10)}…@${r.version} ${profile} ${r.outcome}: ${c.byteEqual}/${c.onChain} `
      + `byte-equal, built ${c.built}${r.build.reason ? ` — ${r.build.reason}` : ''}`);
    if (r.build.log) console.error(r.build.log);
  }
  const kept = (reading?.packages ?? []).filter((p) => !done.some((d) => keyOf(d) === keyOf(p)));
  const order = new Map(plan.packages.map((r, i) => [keyOf(r), i]));
  const out = {
    format: VERIFY_FORMAT,
    measuredAt: new Date().toISOString(),
    plan: { file: 'measurements/sui-source-plan.json', sha256: sha256(readFileSync(PLAN)) },
    profiles: BUILD_PROFILES,
    rule: 'a module is verified only when its compiled bytes equal the bytes that ran; a package '
      + 'with any module not verified (or missing on either side, or a failed build) has its whole '
      + 'bundle discarded',
    packages: [...kept, ...done].sort((a, b) => order.get(keyOf(a)) - order.get(keyOf(b))),
    notLocated: plan.packages.filter((r) => r.outcome !== 'located')
      .map((r) => ({ storageId: r.storageId, version: r.version, planOutcome: r.outcome })),
  };
  writeAtomic(READING, out);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { console.error(e.stack ?? e.message); process.exit(1); });
}
