#!/usr/bin/env node
// Chain data is ingested and published by Linux builds only (SEC-962).
//
// The capture runtime and the pinned-release set the ingest re-derives source bundles
// from exist only on Linux, so a build for any other platform must REFUSE to ingest or
// publish chain data: never publish without the container scan's inputs or without the
// re-derivation. `src/blocktracer/publish/chain_host.nim` holds the rule; this drives
// both command-line entry points, built in their refusing form on this host with
// `-d:btSimulateNonLinux` (the define can only take publishing away), and built normally
// as the control.
//
//  - refusing build: the ingest exits 2 naming the reason; the publisher exits 2 on a
//    tree holding a chain and writes NOTHING to the store; a tree with no chain is not
//    refused by this rule (the site's other publishes are not chain data).
//  - normal build: neither prints the refusal.
//  - mutant: the publisher's gate removed in a scratch copy -> the refusing build writes
//    the store (red).
//
// Needs the dev shell (`nim`, `$CT_TRACE_FORMAT_NIM_SRC`: the publisher links the
// container scan). Run: `just publish-safety-selftest`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const WORK = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'chain-data-host-'));
const REFUSAL = 'only by Linux builds';
let n = 0;
const ok = (cond, what, detail = '') => {
  if (!cond && detail) console.log(detail);
  assert.ok(cond, what);
  n += 1;
  console.log(`  ok      ${what}`);
};

function build(root, entry, out, defines) {
  const r = spawnSync('nim', ['c', '--hints:off', '--warnings:off', '-d:release', ...defines,
    `--nimcache:${out}.nimcache`, `-o:${out}`, join(root, entry)],
  { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, `building ${entry} ${defines.join(' ')}:\n${(r.stdout + r.stderr).slice(-3000)}`);
  return out;
}
const run = (bin, args) => {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 120000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};

// A tree holding one chain, and one holding none.
const chainTree = join(WORK, 'chain-tree');
mkdirSync(join(chainTree, 'd', 'demo'), { recursive: true });
writeFileSync(join(chainTree, 'd', 'demo', 'current.json'), '{"generation":"1"}\n');
const plainTree = join(WORK, 'plain-tree');
mkdirSync(plainTree, { recursive: true });
writeFileSync(join(plainTree, 'index.html'), '<!doctype html>\n');

function publishArms(root, label) {
  const bin = (name) => join(WORK, `${label}-${name}`);
  const pub = build(root, 'src/blocktracer_publish.nim', bin('publish'), ['-d:btSimulateNonLinux']);
  const store = join(WORK, `${label}-store`);
  mkdirSync(store, { recursive: true });
  const r = run(pub, ['--tree', chainTree, '--backend', 'local', '--dest', store, '--no-lease', '--quiet']);
  return { r, wrote: readdirSync(store).length > 0, pub };
}

console.log('refusing build (-d:btSimulateNonLinux)');
{
  const ing = build(REPO, 'src/blocktracer_chain_ingest.nim', join(WORK, 'sim-ingest'), ['-d:btSimulateNonLinux']);
  const ri = run(ing, ['--snapshot', chainTree, '--out', join(WORK, 'sim-out')]);
  ok(ri.status === 2 && ri.out.includes(REFUSAL), 'the ingest exits 2 and says chain data is Linux-only', ri.out);
  ok(!existsSync(join(WORK, 'sim-out')), '…and writes no output tree');
  const { r, wrote, pub } = publishArms(REPO, 'sim');
  ok(r.status === 2 && r.out.includes(REFUSAL), 'the publisher exits 2 on a tree holding a chain, naming the reason', r.out);
  ok(!wrote, '…and the store stays empty');
  const store2 = join(WORK, 'sim-plain-store');
  mkdirSync(store2, { recursive: true });
  const rp = run(pub, ['--tree', plainTree, '--backend', 'local', '--dest', store2, '--no-lease', '--quiet']);
  ok(!rp.out.includes(REFUSAL), 'a tree with no chain is not refused by this rule', rp.out);
}

console.log('normal build (control)');
{
  const ing = build(REPO, 'src/blocktracer_chain_ingest.nim', join(WORK, 'lin-ingest'), []);
  const ri = run(ing, ['--snapshot', chainTree, '--out', join(WORK, 'lin-out')]);
  ok(!ri.out.includes(REFUSAL), 'the Linux ingest does not refuse on platform grounds', ri.out);
  const pub = build(REPO, 'src/blocktracer_publish.nim', join(WORK, 'lin-publish'), []);
  const store = join(WORK, 'lin-store');
  mkdirSync(store, { recursive: true });
  const r = run(pub, ['--tree', chainTree, '--backend', 'local', '--dest', store, '--no-lease', '--quiet']);
  ok(!r.out.includes(REFUSAL), 'the Linux publisher does not refuse on platform grounds', r.out);
}

console.log('mutant: the publisher gate removed');
{
  const root = join(WORK, 'mutant');
  mkdirSync(root, { recursive: true });
  // `src` reads data under `tools/` at compile time (staticRead), so it comes too.
  for (const d of ['src', 'client', 'tools']) {
    cpSync(join(REPO, d), join(root, d), { recursive: true, filter: (p) => !p.includes('node_modules') });
  }
  for (const f of readdirSync(REPO)) if (f.endsWith('.nims') || f === 'nim.cfg') cpSync(join(REPO, f), join(root, f));
  const target = join(root, 'src', 'blocktracer_publish.nim');
  const before = readFileSync(target, 'utf8');
  const after = before.replace(/  when not chainDataHost:\n    if forgetPart\.len == 0 and treeCarriesChainData\(tree\):\n      stderr\.writeLine chainDataRefusal\("blocktracer-publish"\)\n      quit ExitChainDataUnsupported\n/, '');
  assert.notEqual(after, before, 'the mutation applies');
  writeFileSync(target, after);
  const { r } = publishArms(root, 'mut');
  ok(!r.out.includes(REFUSAL), 'without the gate the refusing build no longer refuses (red)', r.out);
}

rmSync(WORK, { recursive: true, force: true });
console.log(`\nassertion count: ${n}`);
assert.equal(n, 8);
console.log('PASS');
