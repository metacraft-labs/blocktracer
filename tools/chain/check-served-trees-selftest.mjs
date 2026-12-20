#!/usr/bin/env node
// Selftest of tools/chain/check-served-trees.mjs (SEC-962), one arm per rule.
//
// Every container here is written by the pinned trace-format library's own writer
// (tests/served_trees_fixture.nim) and every tree is a real directory the check
// reads, so nothing the check decides is stubbed. One stand-in: the unreachable
// origin is a `fetch` that throws or answers 500, because a test cannot make a real
// host stop answering on demand; the check's code path past `fetch` is the one a
// real outage takes.
//
// Needs the dev shell (`$CT_TRACE_FORMAT_NIM_SRC`, `nim`). Run: `just sec962-selftest`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, resolveHelper, generationsReadBy, SOURCE_DECISION_RULE } from './check-served-trees.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const WORK = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'served-trees-selftest-'));
const CACHE = join(WORK, 'cache');
let n = 0;
const ok = (cond, what) => { assert.ok(cond, what); n += 1; console.log(`  ok      ${what}`); };

// ── The pinned library's writer, built once ───────────────────────────────────
function buildFixtureWriter() {
  const lib = process.env.CT_TRACE_FORMAT_NIM_SRC;
  assert.ok(lib, 'CT_TRACE_FORMAT_NIM_SRC is not set: run inside the dev shell');
  const h = createHash('sha256').update(lib).update(readFileSync(join(REPO, 'tests', 'served_trees_fixture.nim')));
  const bin = join(CACHE, 'fixture', h.digest('hex').slice(0, 16), 'served-trees-fixture');
  if (existsSync(bin)) return bin;
  mkdirSync(dirname(bin), { recursive: true });
  const paths = [`-p:${lib}/src`, ...(process.env.CT_NIM_EXTRA_PATHS ?? '').split(':').filter(Boolean).map((p) => `-p:${p}`)];
  const r = spawnSync('nim', ['c', '--hints:off', '-d:release', ...paths, `--nimcache:${dirname(bin)}/nimcache`,
    `-o:${bin}`, join(REPO, 'tests', 'served_trees_fixture.nim')], { stdio: 'inherit' });
  assert.equal(r.status, 0, 'the fixture writer builds');
  return bin;
}
const WRITER = buildFixtureWriter();
const HELPER = resolveHelper({ cacheDir: CACHE });

let specN = 0;
function writeContainer(out, spec) {
  const specPath = join(WORK, `spec-${specN++}.json`);
  writeFileSync(specPath, JSON.stringify({ out, ...spec }));
  mkdirSync(dirname(out), { recursive: true });
  const r = spawnSync(WRITER, [specPath], { stdio: 'inherit' });
  assert.equal(r.status, 0, `the fixture writer writes ${out}`);
}

// ── Trees ────────────────────────────────────────────────────────────────────
const CHAIN = 'aztec-testnet';
const RELEASE = JSON.parse(readFileSync(join(HERE, 'source-display.json'), 'utf8')).releases[0];
const hex = (s, len = 64) => createHash('sha256').update(s).digest('hex').slice(0, len);
const TX = `0x${hex('tx-one')}`;
const A = `0x${hex('address-a')}`;            // the class the arms withhold or show
const CLS = `0x${hex('class-a')}`;
const OWN = `/aztec/${TX}.avm`;
const TRACE = `t/ab/cd/abcd${hex('trace', 22)}`;

function put(dir, rel, obj) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), typeof obj === 'string' ? obj : `${JSON.stringify(obj, null, 1)}\n`);
}
function registry(dir) {
  put(dir, 'registry/chains.v1.json', { version: 1, chains: { [CHAIN]: {
    recorder: { id: 'aztec-avm', build: `sha1:${hex('build', 40)}`, version: 'fixture' },
    traceSchema: 'ctfs/v6', identifierEncoding: { address: 'hex', block: 'hex', transaction: 'hex' },
    ordering: { kind: 'blockIndex' }, vm: { instructionSet: 'aztec-avm' } } } });
}
function generation(dir, gen, { marker = true, reads = [] } = {}) {
  put(dir, `d/${CHAIN}/current.json`, { chain: CHAIN, generation: gen });
  put(dir, `d/${CHAIN}/g/${gen}/summary.json`,
    { chain: CHAIN, generation: gen, ...(marker ? { sourceDecision: SOURCE_DECISION_RULE } : {}) });
  put(dir, `d/${CHAIN}/g/${gen}/root.json`, { chain: CHAIN, generation: gen, maps: {
    summary: `d/${CHAIN}/g/${gen}/summary.json`,
    height: [`d/${CHAIN}/g/${gen}/height/0.json`, ...reads.map((g) => `d/${CHAIN}/g/${g}/height/1.json`)] } });
}
function txObject(dir, edges = [{ address: A, codeHash: CLS }]) {
  put(dir, `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`, { chain: CHAIN, codeEdges: edges });
}
function admit(dir, cls = CLS, extra = {}) {
  const id = hex(`bundle-${cls}`, 40);
  put(dir, `src/${CHAIN}/${cls}/current.json`,
    { chain: CHAIN, codeHash: cls, sourceBundleId: `sha1:${id}`, bundle: `src/${CHAIN}/${cls}/${id}.json` });
  put(dir, `src/${CHAIN}/${cls}/${id}.json`, { codeHash: cls,
    provider: `npm:${RELEASE.name}@${RELEASE.version}`,
    debug: { binding: 'pinned-package', pin: { name: RELEASE.name, version: RELEASE.version,
      integrity: RELEASE.integrity }, ...extra } });
  return `sha1:${id}`;
}
function withdraw(dir, cls = CLS) {
  put(dir, `src/${CHAIN}/${cls}/current.json`, { chain: CHAIN, codeHash: cls, withheld: true });
}
function trace(dir, spec, { sourceBundles = {}, files = {} } = {}) {
  writeContainer(join(dir, TRACE, 'trace.ct'), spec);
  put(dir, `${TRACE}/manifest.json`, { schema: 1, chain: CHAIN, tx: TX, sourceBundles,
    container: { file: 'trace.ct' } });
  for (const [f, body] of Object.entries(files)) put(dir, `${TRACE}/${f}`, body);
}

// The containers. `body` items: call (function index, address), step (path index,
// line), return, event (text).
const bytecodeOnly = {
  paths: [{ path: OWN }], functions: ['<toplevel>', 'enqueued-call-0'],
  body: [{ call: 0 }, { step: 0, line: 1 }, { call: 1, address: A }, { step: 0, line: 2 },
    { event: `${A} rung=3 artifact=NONE-PROVED` }, { step: 0, line: 3 }, { return: true }, { return: true }],
};
const withDebug = (over = {}) => ({
  paths: [{ path: OWN }, { path: '/contracts/foo/src/main.nr' }],
  functions: ['<toplevel>', 'enqueued-call-0', 'Foo::bar'],
  body: [{ call: 0 }, { step: 0, line: 1 }, { call: 1, address: A }, { step: 0, line: 2 },
    { call: 2, address: A }, { step: 1, line: 5 }, { step: 1, line: 6 }, { return: true },
    { return: true }, { return: true }],
  ...over,
});

let caseN = 0;
function scenario(build) {
  const root = join(WORK, `case-${caseN++}`);
  const site = join(root, 'site');
  const live = join(root, 'live');
  const origin = join(root, 'origin');
  for (const d of [site, live, origin]) mkdirSync(d, { recursive: true });
  registry(site);
  build({ site, live, origin });
  return { site, live, origin };
}
async function run({ site, live, origin }, extra = [], opts = {}) {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(' ')); };
  let code;
  try {
    code = await main(['--site', site, '--origin', opts.originUrl ?? origin,
      ...(live ? ['--pointer-targets', live] : []), '--cache', CACHE, '--helper', HELPER, ...extra],
    { fetchImpl: opts.fetchImpl });
  } finally { console.error = orig; }
  const text = lines.join('\n');
  if (process.env.SERVED_TREES_SELFTEST_VERBOSE) console.log(text);
  return { code, text };
}
const failsWith = (r, needle) => r.code === 1 && r.text.includes(needle);

// A served tree the rule wrote: marked, served by the origin, a bytecode-level class.
const servedMarked = ({ site, live, origin }, spec = bytecodeOnly) => {
  generation(origin, '1');
  generation(live, '1');
  txObject(live);
  withdraw(live);
  trace(live, spec);
};

console.log('the served generation: marked, rebuilt, or the deploy fails');
{
  ok((await run(scenario((t) => servedMarked(t)))).code === 0,
     'CONTROL: a marked served generation with a bytecode-level container passes');
  const old = await run(scenario((t) => { servedMarked(t); generation(t.origin, '1', { marker: false }); }));
  ok(failsWith(old, 'does not state sourceDecision') && old.text.includes('re-render it'),
     'an old served generation that is not rebuilt and states no marker fails');
  const rebuilt = await run(scenario((t) => {
    servedMarked(t); generation(t.origin, '1', { marker: false }); generation(t.site, '2');
  }));
  ok(rebuilt.code === 0 && rebuilt.text.includes('rebuilt by this upload'),
     'a generation rebuilt by this upload passes over an unmarked served one');
  ok(failsWith(await run(scenario((t) => {
    servedMarked(t); generation(t.origin, '1', { marker: false }); generation(t.site, '2', { marker: false });
  })), 'a delta over an unmarked base'),
     'a generation rebuilt here as a delta over an unmarked base fails');
  ok(failsWith(await run(scenario((t) => {
    servedMarked(t); generation(t.origin, '1', { marker: false }); generation(t.origin, '2', { reads: ['1'] });
  })), 'which reads generation 1'),
     'a marked delta that reads an unmarked base generation fails');
  const throwing = async () => { throw new Error('connection refused'); };
  ok(failsWith(await run(scenario((t) => servedMarked(t)), [],
    { originUrl: 'https://origin.invalid', fetchImpl: throwing }), 'is unreachable'),
     'an origin whose current.json does not answer fails');
  const status500 = async () => ({ ok: false, status: 500, text: async () => '' });
  ok(failsWith(await run(scenario((t) => servedMarked(t)), [],
    { originUrl: 'https://origin.invalid', fetchImpl: status500 }), 'HTTP 500'),
     'an origin that answers current.json with an error fails');
  ok(failsWith(await run(scenario(({ live }) => { txObject(live); withdraw(live); })),
    'does not serve d/aztec-testnet/current.json'),
     'a chain the origin does not serve and the upload does not build fails');
  ok(JSON.stringify(generationsReadBy({ maps: { h: ['d/c/g/3/x', 'd/c/g/1/y'] } }, 'c')) === '["1","3"]',
     'CONTROL: the generations a root reads are found by their paths');
  const single = await run(scenario((t) => { servedMarked(t); generation(t.site, '7'); }),
    ['--chain', CHAIN, '--generation', '7']);
  ok(single.code === 0 && single.text.includes('serves generation 7, rebuilt'),
     'the single form checks one chain at the generation it names');
}

console.log('drops: a class the served tree showed that is now bytecode-level');
{
  const dropped = (t, extra = {}) => {
    servedMarked(t, withDebug());
    admit(t.live, CLS, extra);
    put(t.live, `${TRACE}/manifest.json`, { schema: 1, chain: CHAIN, tx: TX,
      sourceBundles: { [CLS]: 'sha1:x' }, container: { file: 'trace.ct' } });
    withdraw(t.site);               // this deploy withdraws the class
    // Re-render the trace bytecode-level so only the drop rule speaks.
    writeContainer(join(t.site, TRACE, 'trace.ct'), bytecodeOnly);
    put(t.site, `${TRACE}/manifest.json`, { schema: 1, chain: CHAIN, tx: TX, sourceBundles: {},
      container: { file: 'trace.ct' } });
  };
  ok(failsWith(await run(scenario((t) => dropped(t))), '[drop]'),
     'a drop without an allow-list entry fails');
  ok(failsWith(await run(scenario((t) => dropped(t, { measuredPostHoc: true }))), '[drop]'),
     'a drop of a class the served tree showed through a sidecar-filled binding fails too');
  const allow = join(WORK, 'drops-allow.json');
  writeFileSync(allow, JSON.stringify({ format: 'blocktracer/source-display-drops@1', drops: [{
    chain: CHAIN, codeHash: CLS, reason: 'the release left the list',
    review: { by: 'security review', record: [{ id: 'r-1', date: '2026-12-20' }] } }] }));
  ok((await run(scenario((t) => dropped(t)), ['--drops', allow])).code === 0,
     'the same drop listed in the reviewed allow-list passes');
  const bad = join(WORK, 'drops-bad.json');
  writeFileSync(bad, JSON.stringify({ format: 'blocktracer/source-display-drops@1', drops: [{
    chain: CHAIN, codeHash: CLS, reason: 'x', review: { by: 'r', record: [{ id: 'r-1' }] } }] }));
  ok(failsWith(await run(scenario((t) => dropped(t)), ['--drops', bad]), '[drops-allow-list]'),
     'an allow-list entry whose review record carries no date is refused');
  const committed = JSON.parse(readFileSync(join(HERE, 'source-display-drops.json'), 'utf8'));
  ok(committed.format === 'blocktracer/source-display-drops@1' && committed.drops.length === 0,
     'the committed allow-list is empty');
  ok((await run(scenario((t) => servedMarked(t)), ['--drops', join(HERE, 'source-display-drops.json')])).code === 0,
     'CONTROL: the committed allow-list keeps its shape');
}

console.log('containers: every served container decodes, and carries no withheld class\'s debug data');
{
  const withheldWith = (spec) => scenario((t) => servedMarked(t, spec));
  ok((await run(scenario((t) => { servedMarked(t, withDebug()); admit(t.live); }))).code === 0,
     'CONTROL: a shown class\'s debug data passes');
  ok((await run(withheldWith({ ...bytecodeOnly, lineCountTable: true }))).code === 0,
     'CONTROL: the recorder\'s own path with a line count passes');
  const debug = await run(withheldWith(withDebug()));
  for (const m of ['funcs:', 'steps:', 'paths:']) {
    ok(failsWith(debug, `[withheld-debug-data] ${TRACE}/trace.ct: ${m}`),
       `a withheld class's debug data fails on its ${m.slice(0, -1)}`);
  }
  ok(failsWith(await run(withheldWith({ ...bytecodeOnly, functions: [...bytecodeOnly.functions, 'Foo::bar'] })),
    "funcs: the function table names 'Foo::bar'"),
     'a withheld class\'s function name alone in the table fails (funcs)');
  ok(failsWith(await run(withheldWith({ ...bytecodeOnly, paths: [{ path: OWN }, { path: '/c/src/x.nr' }] })),
    "paths: the path table names '/c/src/x.nr'"),
     'a withheld class\'s source path alone in the table fails (paths)');
  ok(failsWith(await run(withheldWith({ ...bytecodeOnly, lineCountTable: true,
    paths: [{ path: OWN }, { path: '/c/src/x.nr', lineCount: 40 }] })), 'line-lengths:'),
     'a per-line length table for a withheld class\'s file fails (line-lengths)');
  for (const [what, text] of [['a source-level rung', `${A} rung=2 binding`],
    ['an artifact', `${A} rung=3 artifact=npm:${RELEASE.name}@${RELEASE.version}`],
    ['a Noir frame count with no class shown', 'replay steps=3 noirFrames=4 noirFunctions=2']]) {
    ok(failsWith(await run(withheldWith({ ...bytecodeOnly,
      body: [...bytecodeOnly.body.slice(0, 4), { event: text }, ...bytecodeOnly.body.slice(5)] })), 'events:'),
       `an event naming ${what} for a withheld class fails (events)`);
  }
  ok(failsWith(await run(withheldWith({ ...bytecodeOnly, sourceViews: [{ path: 0, text: 'fn main() {}' }],
    paths: [{ path: OWN }, { path: '/c/src/x.nr' }] })), 'paths:'),
     'CONTROL: a source view sits beside a path the scan also names');
  ok(failsWith(await run(withheldWith({ ...withDebug(), truncate: 300 })), '[container]'),
     'an undecodable container fails, never skipped');
  ok(failsWith(await run(withheldWith({ ...bytecodeOnly, extraMember: 'mystery.dat' })),
    "the member 'mystery.dat'"),
     'a container with a member the check does not know fails');
  ok(failsWith(await run(scenario((t) => { servedMarked(t, withDebug()); txObject(t.live, []); })),
    '[withheld-debug-data]'),
     'debug data in a transaction whose object names no class fails');
  ok(failsWith(await run(scenario((t) => {
    servedMarked(t); rmSync(join(t.live, `d/${CHAIN}/tx`), { recursive: true });
  })), 'cannot be read, so its classes cannot be judged'),
     'a container whose transaction object is missing fails');
  // Old and new: a stale container in the live copy fails though the site never names it.
  ok(failsWith(await run(scenario((t) => { servedMarked(t, withDebug()); generation(t.site, '2'); })),
    '[withheld-debug-data]'),
     'a served container the upload does not touch is scanned too');
}

console.log('the verdict cache: reused only for the same container, decision and checker');
{
  const cache = join(WORK, 'cache-arm');
  const t = scenario((x) => { servedMarked(x, withDebug()); admit(x.live); });
  const helperRun = () => {
    const r = spawnSync(HELPER, ['--site', t.site, '--pointer-targets', t.live, '--chain', CHAIN,
      '--cache', cache, '--drops', join(HERE, 'source-display-drops.json')], { encoding: 'utf8' });
    return { code: r.status, out: JSON.parse(r.stdout) };
  };
  const first = helperRun();
  ok(first.code === 0 && first.out.stats.scanned === 1 && first.out.stats.cacheHits === 0,
     'CONTROL: the first run decodes the container');
  const second = helperRun();
  ok(second.code === 0 && second.out.stats.cacheHits === 1 && second.out.stats.scanned === 0,
     'the same container, decision and checker is answered from the cache');
  withdraw(t.site);   // the decision changes: the class is withheld now
  const third = helperRun();
  ok(third.code === 1 && third.out.stats.scanned === 1 && third.out.stats.cacheHits === 0
     && third.out.findings.some((f) => f.check === 'withheld-debug-data'),
     'a changed decision is never answered from the cache');
  rmSync(join(t.site, `src/${CHAIN}/${CLS}`), { recursive: true });
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(d, e.name)); else if (e.name.endsWith('.json')) files.push(join(d, e.name));
  } };
  walk(cache);
  for (const f of files) {
    const v = JSON.parse(readFileSync(f, 'utf8'));
    v.checkerVersion = 'served-trees/0';
    writeFileSync(f, JSON.stringify(v));
  }
  const fourth = helperRun();
  ok(fourth.out.stats.cacheHits === 0 && fourth.out.stats.scanned === 1,
     'a verdict reached by another checker version is not reused');
  writeContainer(join(t.live, TRACE, 'trace.ct'), withDebug({ body: [...withDebug().body.slice(0, 6),
    { step: 1, line: 7 }, ...withDebug().body.slice(6)] }));
  const fifth = helperRun();
  ok(fifth.out.stats.cacheHits === 0 && fifth.out.stats.scanned === 1,
     'a container with other bytes is not answered from the cache');
}

console.log('unchanged traces and the served pointers');
{
  const both = (t, calltrace) => {
    servedMarked(t);
    trace(t.live, bytecodeOnly, { files: { 'calltrace.json': { frame: [] } } });
    trace(t.site, bytecodeOnly, { files: { 'calltrace.json': calltrace } });
  };
  ok((await run(scenario((t) => both(t, { frame: [] })))).code === 0,
     'CONTROL: an unchanged trace with byte-identical sidecars passes');
  ok(failsWith(await run(scenario((t) => both(t, { frame: [{ name: 'x' }] }))), '[unchanged-trace]'),
     'an unchanged trace address whose calltrace differs fails');
  ok(failsWith(await run(scenario((t) => {
    servedMarked(t);
    put(t.site, `src/${CHAIN}/${CLS}/current.json`, { chain: CHAIN, codeHash: CLS, sourceBundleId: 'sha1:ab' });
  })), '[served-pointers]'),
     'a malformed pointer fails through the deploy-time pointer check');
}

console.log(`\nassertion count: ${n}`);
assert.equal(n, 10 + 6 + (2 + 3 + 3 + 3 + 1 + 2 + 2 + 1) + 5 + 3);
rmSync(WORK, { recursive: true, force: true });
console.log('PASS');
