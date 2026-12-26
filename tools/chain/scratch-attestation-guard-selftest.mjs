#!/usr/bin/env node
// The scratch attestation never reaches a production build (SEC-962).
//
// `src/blocktracer/rehearse/scan_attestation.nim` writes a PASSING container-scan verdict
// for a tree without scanning it. It exists for scratch stores nothing serves: the
// rehearsal drill and the publisher's own suites. It is kept out of production in two
// ways, and this selftest holds both:
//
//  1. STRUCTURALLY: the module refuses to compile (`{.error.}`) unless the build defines
//     `btScratchAttestation`, and only the test and rehearsal targets define it
//     (`tests/config.nims`, `src/blocktracer_rehearse.nims`). A production entry point
//     that reached it, directly or through any chain of imports, would not build.
//  2. BY THE IMPORT GRAPH: every production entry point is checked by the compiler with
//     `--processing:filenames`, which names every module the build reads, transitively;
//     none may be the attestation (or the drill that writes it). The packages and the
//     follower scripts are checked for the define, the rehearsal binary and the module.
//
// A control shows the graph walk sees a transitive import (a test target reaches the
// module through `rehearse/drill`), and a mutant adds the import to a module the
// publisher imports, in a scratch copy of the sources, and must turn the check red.
//
// Needs the dev shell (`nim`, `$CT_TRACE_FORMAT_NIM_SRC`). Run: `just publish-safety-selftest`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const WORK = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'scratch-attestation-guard-'));
const MODULE = 'rehearse/scan_attestation.nim';
const DRILL = 'rehearse/drill.nim';
let n = 0;
const ok = (cond, what, detail = '') => {
  if (!cond && detail) console.log(detail);
  assert.ok(cond, what);
  n += 1;
  console.log(`  ok      ${what}`);
};

/** Every production entry point: the binaries the packages and the deploy build. */
export const PRODUCTION_ENTRIES = [
  ['src/blocktracer_publish.nim', []],
  ['src/blocktracer_chain_ingest.nim', []],
  ['src/blocktracer_served_trees.nim', []],
  ['src/blocktracer_validate.nim', []],
  ['src/blocktracer_verify_published.nim', []],
  ['src/blocktracer_follower_state.nim', []],
  ['client/src/static_export.nim', ['--mm:orc', '-d:isServer']],
];

/** The modules a compile of `entry` (under `root`) reads, by the compiler's own account. */
export function modulesRead(root, entry, flags = [], extraPaths = []) {
  const nimcache = join(WORK, 'nimcache', entry.replace(/[^A-Za-z0-9]/g, '_') + `-${n}`);
  const r = spawnSync('nim', ['check', '--processing:filenames', '--hint:Processing:on',
    '--warnings:off', `--nimcache:${nimcache}`, ...flags, ...extraPaths.map((p) => `--path:${p}`),
    join(root, entry)], { cwd: dirname(join(root, entry)), encoding: 'utf8', maxBuffer: 1 << 28 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const read = new Set();
  for (const m of out.matchAll(/(?:import|include): (\S+\.nim) \[Processing\]/g)) read.add(m[1]);
  return { status: r.status, out, read: [...read] };
}

const reaches = (r, mod) => r.read.some((p) => p.endsWith(`/src/blocktracer/${mod}`)) || r.out.includes(mod);

console.log('no production entry point reads the scratch attestation, directly or transitively');
for (const [entry, flags] of PRODUCTION_ENTRIES) {
  const r = modulesRead(REPO, entry, flags);
  ok(r.status === 0 && r.read.length > 50 && !reaches(r, MODULE) && !reaches(r, DRILL),
    `${entry}: builds, reads ${r.read.length} modules, none of them ${MODULE} or ${DRILL}`,
    r.out.split('\n').filter((l) => !l.includes('[Processing]')).slice(-20).join('\n'));
}

console.log('the module refuses to compile outside a test or rehearsal target');
{
  const src = readFileSync(join(REPO, 'src/blocktracer', MODULE), 'utf8');
  ok(/when not defined\(btScratchAttestation\):\s*\n\s*\{\.error:/.test(src),
    `${MODULE} carries the {.error.} guard on btScratchAttestation`);
  const defines = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (['.git', 'node_modules', 'nimcache', '.fixture-recordings'].includes(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(nims|cfg|nix|nim|just|sh|mjs)$|^Justfile$/.test(e.name)
        && readFileSync(p, 'utf8').includes('btScratchAttestation')) defines.push(p.slice(REPO.length + 1));
    }
  };
  walk(REPO);
  const allowed = ['tests/config.nims', 'src/blocktracer_rehearse.nims', `src/blocktracer/${MODULE}`,
    'tools/chain/scratch-attestation-guard-selftest.mjs'];
  ok(defines.every((p) => allowed.includes(p)) && defines.includes('tests/config.nims')
     && defines.includes('src/blocktracer_rehearse.nims'),
    `only the test and rehearsal targets define btScratchAttestation (${defines.sort().join(', ')})`);
}

console.log('the packages and the follower scripts carry none of it');
{
  const offenders = [];
  const scan = (rel, needles) => {
    const text = readFileSync(join(REPO, rel), 'utf8');
    for (const s of needles) if (text.includes(s)) offenders.push(`${rel}: ${s}`);
  };
  const needles = ['scan_attestation', 'btScratchAttestation', 'blocktracer_rehearse', 'blocktracer-rehearse',
    'unscannedVerdict'];
  scan('flake.nix', needles);
  for (const f of readdirSync(join(HERE, 'nix'))) if (f.endsWith('.nix')) scan(`tools/chain/nix/${f}`, needles);
  for (const f of readdirSync(HERE)) {
    if (f.endsWith('.mjs') && !f.endsWith('-selftest.mjs')) scan(`tools/chain/${f}`, needles);
  }
  for (const f of readdirSync(join(HERE, 'lib'))) if (f.endsWith('.mjs')) scan(`tools/chain/lib/${f}`, needles);
  ok(offenders.length === 0, 'flake.nix, tools/chain/nix and every follower script name none of it',
    offenders.join('\n'));
}

console.log('CONTROL: the walk sees a transitive import');
{
  const r = modulesRead(REPO, 'tests/tverifypublished.nim');
  ok(r.status === 0 && reaches(r, MODULE),
    'tests/tverifypublished.nim (a test target) builds and reads the module, as its suite needs');
  const t = modulesRead(REPO, 'tests/trehearse.nim');
  ok(t.status === 0 && reaches(t, MODULE) && reaches(t, DRILL),
    'tests/trehearse.nim reaches it only through rehearse/drill: a transitive import is seen');
}

console.log('MUTANT: a module the publisher imports imports the attestation');
{
  const root = join(WORK, 'mutant');
  cpSync(join(REPO, 'src'), join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'tools'), { recursive: true });
  cpSync(HERE, join(root, 'tools', 'chain'), { recursive: true,
    filter: (p) => !p.includes('node_modules') && !p.includes(`${join(HERE, 'fixtures')}`) });
  cpSync(join(REPO, 'config.nims'), join(root, 'config.nims'));
  const target = join(root, 'src/blocktracer/verify/publish_scan.nim');
  const before = readFileSync(target, 'utf8');
  const after = before.replace('import ./[container_scan, private_paths, served_facts_rules, served_trace_rules, upstream_paths]\n',
    'import ./[container_scan, private_paths, served_facts_rules, served_trace_rules, upstream_paths]\nimport ../rehearse/scan_attestation\n');
  assert.notEqual(after, before, 'the mutation applies');
  writeFileSync(target, after);
  const r = modulesRead(root, 'src/blocktracer_publish.nim');
  ok(r.status !== 0 && reaches(r, MODULE),
    'the publisher entry point now reaches the module, and the build fails on its guard (red)', r.out.slice(-2000));
  const d = modulesRead(root, 'src/blocktracer_publish.nim', ['-d:btScratchAttestation']);
  ok(reaches(d, MODULE),
    '…and with the define forced the graph walk still names it, so the walk alone also catches it');
}

rmSync(WORK, { recursive: true, force: true });
console.log(`\nassertion count: ${n}`);
assert.equal(n, PRODUCTION_ENTRIES.length + 2 + 1 + 2 + 2);
console.log('PASS');
