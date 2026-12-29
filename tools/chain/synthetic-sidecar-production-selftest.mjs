#!/usr/bin/env node
// A PRODUCTION BUILD OF THE INGEST NEVER READS A SYNTHETIC SIDECAR (SEC-962).
//
// The committed `artifact-resolution.json` sidecars under client/fixtures/chain/ are
// marked synthetic (`measuredBy.synthetic: true`): they stand in for what a trusted
// resolver would answer and are evidence of no real capture. `IngestConfig.syntheticSidecars`
// lets a TEST read one, and only a build that defines `btSyntheticSidecars` honours it,
// which only tests/config.nims and client/tests/config.nims do. This suite builds the
// production entry point, `src/blocktracer_chain_ingest.nim`, from the repository root
// with `-u:btSyntheticSidecars`, proves the define is absent from that build (`nim dump`,
// with the test target's dump as the positive control), and runs it over a copy of the
// committed aztec capture whose sidecar names the pinned, trusted runtime revision, so
// that the trust table would accept it and only the mark can turn it away:
//
//  * `synthetic: true`, `false` and `"x"` (any value but null): the ingest reports the
//    sidecar in `sidecarNotices` as marked synthetic, and nothing of it reaches the
//    output: none of its class ids, which the snapshot itself never names;
//  * `null`, and the member absent (the controls): the trust table's path, and the
//    sidecar's class ids do reach the output;
//  * a mutant whose production build honours the mark (`synthetic: true` read without
//    the test switch) puts the class ids in the output for the `true` arm: red.
//
// Needs the dev shell (`nim`) and the capture's generated containers. Run:
// `just publish-safety-selftest`, which prepares them first; a direct `node` run on a clean
// checkout needs `just prepare-recordings` before it, and refuses by name without. Offline.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const CAPTURE = join(REPO, 'client', 'fixtures', 'chain', 'aztec');

// ── The capture's containers are generated, not tracked ─────────────────────────
// Its `ct/*.ct` files are outputs of `tools/fixtures/prepare-recordings.mjs` (listed in
// tools/fixtures/recordings.json), so a clean checkout has none. Every arm copies the
// capture and the ingest opens them, so without them each arm would die on an `open`
// that says nothing of the cause. Refuse first, naming every missing file and the
// command that makes them. This is a failure, never a skip: a suite that skipped here
// would let a gate pass with the production build never run. It runs before WORK is
// made, so a refusal leaves nothing behind.
{
  const refuse = (lines) => {
    for (const l of lines) console.error(l);
    process.exit(1);
  };
  const containers = JSON.parse(readFileSync(join(CAPTURE, 'snapshot.json'), 'utf8'))
    .transactions.map((t) => t.container).filter(Boolean);
  if (containers.length === 0) refuse([`${relative(REPO, CAPTURE)}/snapshot.json names no container: nothing to ingest`]);
  // A container is a path inside the capture; one that leads out of it is a broken snapshot.
  const outside = containers.filter((c) => {
    const r = relative(CAPTURE, join(CAPTURE, c));
    return r === '' || r.startsWith('..') || isAbsolute(r);
  });
  if (outside.length) refuse(outside.map((c) => `${relative(REPO, CAPTURE)}/snapshot.json: container ${c} is not inside the capture`));
  // A regular file (statSync follows a link, so a dangling one counts as missing).
  const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
  const missing = containers.filter((c) => !isFile(join(CAPTURE, c)));
  if (missing.length) {
    refuse([...missing.map((c) => `generated recordings missing: ${relative(REPO, join(CAPTURE, c))}`),
      'run `just prepare-recordings` first (`just publish-safety-selftest` does); this suite never skips']);
  }
}

const WORK = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'synthetic-sidecar-'));
const ENTRY = 'src/blocktracer_chain_ingest.nim';
const DEFINE = 'btSyntheticSidecars';
let n = 0;
const ok = (cond, what, detail = '') => {
  if (!cond && detail) console.log(detail);
  assert.ok(cond, what);
  n += 1;
  console.log(`  ok      ${what}`);
};

// ── The define is absent from the production build ──────────────────────────────
/** The symbols `nim dump` reports defined for `entry`, compiled from `root` with `flags`. */
function definedSymbols(root, entry, flags) {
  const r = spawnSync('nim', ['dump', '--hints:off', ...flags, entry], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, `nim dump ${entry}:\n${r.stderr.slice(-2000)}`);
  const text = `${r.stdout}\n${r.stderr}`;
  const at = text.indexOf('-- list of currently defined symbols --');
  assert.ok(at >= 0, `nim dump ${entry} lists its defined symbols`);
  const end = text.indexOf('-- end of list --', at);
  return new Set(text.slice(at, end > at ? end : undefined).split('\n').map((l) => l.trim()).filter(Boolean));
}
console.log('the production build defines no btSyntheticSidecars');
ok(!definedSymbols(REPO, ENTRY, [`-u:${DEFINE}`]).has(DEFINE),
  `${ENTRY}, compiled from the repository root with -u:${DEFINE}: the define is absent`);
ok(!definedSymbols(REPO, ENTRY, []).has(DEFINE),
  `${ENTRY}, compiled from the repository root as the packages compile it: the define is absent`);
ok(definedSymbols(REPO, 'tests/tchainsnapshot.nim', []).has(DEFINE),
  'CONTROL: the test target tests/tchainsnapshot.nim defines it, so the dump would see it');

function build(root, out) {
  const r = spawnSync('nim', ['c', '--hints:off', '--warnings:off', '-d:release', `-u:${DEFINE}`,
    `--nimcache:${out}.nimcache`, `-o:${out}`, join(root, ENTRY)], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, `building ${ENTRY}:\n${(r.stdout + r.stderr).slice(-3000)}`);
  return out;
}

// ── The arms ─────────────────────────────────────────────────────────────────────
const sidecar = JSON.parse(readFileSync(join(CAPTURE, 'artifact-resolution.json'), 'utf8'));
const classIds = [...new Set(sidecar.transactions.flatMap((t) => (t.artifacts ?? []).map((a) => a.contractClassId)))];
const snapshotText = readFileSync(join(CAPTURE, 'snapshot.json'), 'utf8');
ok(classIds.length > 0 && classIds.every((c) => !snapshotText.includes(c)),
  `vacuity: the sidecar names ${classIds.length} class id(s), and the snapshot names none of them`);
const runtimes = JSON.parse(readFileSync(join(HERE, 'sidecar-runtimes.json'), 'utf8'));
const pinned = runtimes.pinned.find((p) => p.flakeInput === 'aztec-avm-runtime');
assert.ok(pinned?.rev, 'sidecar-runtimes.json pins an aztec-avm-runtime revision');

let caseN = 0;
/** A copy of the capture whose sidecar names the pinned runtime, with `synthetic` set as given. */
function capture(synthetic) {
  const dir = join(WORK, `cap-${caseN++}`);
  cpSync(CAPTURE, dir, { recursive: true });
  const sd = JSON.parse(readFileSync(join(dir, 'artifact-resolution.json'), 'utf8'));
  sd.measuredBy.runtimeCommit = pinned.rev;
  delete sd.measuredBy.synthetic;
  if (synthetic !== undefined) sd.measuredBy.synthetic = synthetic;
  writeFileSync(join(dir, 'artifact-resolution.json'), `${JSON.stringify(sd, null, 1)}\n`);
  return dir;
}
/** Every file of the output tree, as one string. */
function treeText(dir) {
  const parts = [];
  const walk = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (!p.endsWith('.ct')) parts.push(readFileSync(p, 'utf8'));
    }
  };
  if (existsSync(dir)) walk(dir);
  return parts.join('\n');
}
function ingest(bin, synthetic) {
  const cap = capture(synthetic);
  const out = join(WORK, `out-${caseN}`);
  const r = spawnSync(bin, ['--snapshot', cap, '--out', out], { encoding: 'utf8', maxBuffer: 1 << 26 });
  let doc = null;
  try { doc = JSON.parse(r.stdout); } catch { /* reported below */ }
  const text = treeText(out);
  return { status: r.status, doc, raw: `${r.stdout}\n${r.stderr}`, idsOut: classIds.filter((c) => text.includes(c)).length };
}

const prod = build(REPO, join(WORK, 'ingest'));
console.log('a production ingest over a sidecar marked synthetic');
for (const [label, value] of [['true', true], ['false', false], ['"x"', 'x']]) {
  const r = ingest(prod, value);
  const notice = (r.doc?.sidecarNotices ?? []).some((s) => s.includes('marked synthetic'));
  ok(r.status === 0 && r.doc?.ok === true && notice && r.idsOut === 0,
    `synthetic: ${label}: ignored and reported, and none of its ${classIds.length} class id(s) reaches the output`, r.raw.slice(-3000));
}
console.log('CONTROL: the trust table\'s path');
for (const [label, value] of [['null', null], ['absent', undefined]]) {
  const r = ingest(prod, value);
  const notice = (r.doc?.sidecarNotices ?? []).some((s) => s.includes('marked synthetic'));
  ok(r.status === 0 && r.doc?.ok === true && !notice && r.idsOut === classIds.length,
    `synthetic: ${label}: read through the trust table, and its class ids reach the output`, r.raw.slice(-3000));
}

console.log('mutant: the production build honours the mark');
{
  const root = join(WORK, 'mutant');
  mkdirSync(root, { recursive: true });
  for (const d of ['src', 'client', 'tools']) {
    cpSync(join(REPO, d), join(root, d), { recursive: true,
      filter: (p) => !p.includes('node_modules') && !p.includes(join('client', 'dist')) });
  }
  for (const f of ['config.nims', 'flake.lock', 'flake.nix']) cpSync(join(REPO, f), join(root, f));
  cpSync(join(REPO, 'fixtures'), join(root, 'fixtures'), { recursive: true });
  const target = join(root, 'src/blocktracer/chain/ingest.nim');
  const before = readFileSync(target, 'utf8');
  const from = 'let syntheticRead = syntheticMarked and cfg.syntheticSidecars and\n';
  assert.equal(before.split(from).length, 2, 'the mutation has one target');
  writeFileSync(target, before.replace(from, 'let syntheticRead = syntheticMarked and\n'));
  const r = ingest(build(root, join(WORK, 'ingest-mutant')), true);
  ok(r.idsOut > 0, 'MUTANT (the mark honoured in production): synthetic: true puts its class ids in the output (red)', r.raw.slice(-2000));
}

console.log(`\nassertion count: ${n}`);
assert.equal(n, 3 + 1 + 3 + 2 + 1);
rmSync(WORK, { recursive: true, force: true });
console.log('PASS');
