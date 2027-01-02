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
// The private-path values planted below ("/home/example-user/…" and the like) are
// synthetic: they are shaped like private paths on purpose and name no real host.
// The one exception is the upstream release build paths the allow-list names, which
// are public: they are read from the pinned npm artifact, and the allow-list section
// reads that artifact to prove it (from $BT_UPSTREAM_ARTIFACT_TGZ, else a cache, else
// a fetch verified against the cited integrity; it fails, never skips, without one).
//
// THE MUTATIONS. A rule's arm must stop finding what it plants when that rule is
// taken out, or the arm does not test the rule. Each mutant is a copy of the helper's
// sources with one decision changed, written to this run's scratch directory and built
// there, never beside the sources; it is handed the committed data files by path. The
// sources and data files are checked byte for byte (sha256) after every mutant.
//
// Needs the dev shell (`$CT_TRACE_FORMAT_NIM_SRC`, `nim`). Run: `just publish-safety-selftest`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { main, resolveHelper, generationsReadBy, SOURCE_DECISION_RULE, treeIdentity } from './check-served-trees.mjs';
import { main as listWithheld } from './list-withheld-served-objects.mjs';
import { DEFAULT_FOLD_RULES } from './fold_rules.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const WORK = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'served-trees-selftest-'));
const CACHE = join(WORK, 'cache');
// The private-path patterns' one data file, which the helper reads at run time.
const PATTERNS = join(HERE, 'private-path-patterns.json');
// The upstream allow-list's one data file, which the helper reads at run time too.
const ALLOWLIST = join(HERE, 'private-path-allowlist.json');
// Both data files are handed to the helper by path, so a mutant built elsewhere reads
// the committed ones.
const DATA_ARGS = ['--private-path-patterns', PATTERNS, '--private-path-allowlist', ALLOWLIST];
let n = 0;
// SERVED_TREES_SELFTEST_COLLECT=1: a red check is noted and the run goes on, so that one run shows
// every one of them. The run still ends red. Without it the first red check ends the run.
const COLLECT = process.env.SERVED_TREES_SELFTEST_COLLECT === '1';
const reds = [];
let listed = false;
const listReds = () => { if (!COLLECT || listed) return; listed = true; console.log(`${reds.length} red`); for (const w of reds) console.log(`  RED     ${w}`); };
process.on('exit', listReds);
const ok = (cond, what, detail = '') => {
  if (!cond && detail) console.log(detail);
  if (!COLLECT) assert.ok(cond, what);
  n += 1;
  if (!cond) reds.push(what);
  console.log(`  ${cond ? 'ok ' : 'RED'}     ${what}`);
};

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
// Every generation states the transaction's `sourceWithheld` in its txstate: null
// (it may bind its classes) unless an arm withholds it, and an arm may leave the
// member out (`withheld: OMIT`), which a judged chain reads as withheld.
const OMIT = Symbol('no sourceWithheld member');
function generation(dir, gen, { marker = true, reads = [], withheld = null } = {}) {
  put(dir, `d/${CHAIN}/current.json`, { chain: CHAIN, generation: gen });
  put(dir, `d/${CHAIN}/g/${gen}/txstate/${TX.slice(2, 6)}/${TX}.json`,
    { canonical: true, ...(withheld === OMIT ? {} : { sourceWithheld: withheld }) });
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
  // The id is the sha1 of the bundle's bytes, as every producer derives it.
  const bytes = `${JSON.stringify({ codeHash: cls,
    provider: `npm:${RELEASE.name}@${RELEASE.version}`,
    debug: { binding: 'pinned-package', pin: { name: RELEASE.name, version: RELEASE.version,
      integrity: RELEASE.integrity }, ...extra },
    // Every producer writes `sources`; this path and text occur in no recording here.
    sources: { '/contracts/admitted/src/lib.nr': { content: 'fn of_the_admitted_bundle() {}' } } }, null, 1)}\n`;
  const id = createHash('sha1').update(bytes).digest('hex');
  put(dir, `src/${CHAIN}/${cls}/current.json`,
    { chain: CHAIN, codeHash: cls, sourceBundleId: `sha1:${id}`, bundle: `src/${CHAIN}/${cls}/${id}.json` });
  put(dir, `src/${CHAIN}/${cls}/${id}.json`, bytes);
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

// ── THE FIXTURE WRITER IS BYTE-DETERMINISTIC ─────────────────────────────────────
// The same spec, written twice (to two paths, a moment apart), gives the same bytes; the
// arms that compare a stored copy with the tree's rely on it. The mutant lets the writer
// mint its recording id again, and the two writes differ.
console.log('the fixture container writer is byte-deterministic');
{
  const twice = (writer) => {
    const outs = [join(WORK, 'det', `${writer === WRITER ? 'w' : 'm'}-1.ct`), join(WORK, 'det', `${writer === WRITER ? 'w' : 'm'}-2.ct`)];
    for (const out of outs) {
      const specPath = join(WORK, `spec-${specN++}.json`);
      writeFileSync(specPath, JSON.stringify({ out, ...withDebug() }));
      mkdirSync(dirname(out), { recursive: true });
      assert.equal(spawnSync(writer, [specPath], { stdio: 'inherit' }).status, 0, `the writer writes ${out}`);
    }
    return outs.map((o) => readFileSync(o));
  };
  const [a, b] = twice(WRITER);
  ok(a.length > 0 && a.equals(b), `one spec written twice gives identical bytes (${a.length} bytes)`);
  const root = join(WORK, 'writer-mutant');
  mkdirSync(join(root, 'tests'), { recursive: true });
  const src = readFileSync(join(REPO, 'tests', 'served_trees_fixture.nim'), 'utf8');
  const from = ',\n                                recordingId = fixtureRecordingId(spec)).get';
  assert.equal(src.split(from).length, 2, 'the writer mutation has one target');
  writeFileSync(join(root, 'tests', 'served_trees_fixture.nim'), src.replace(from, ').get'));
  const lib = process.env.CT_TRACE_FORMAT_NIM_SRC;
  const paths = [`-p:${lib}/src`, ...(process.env.CT_NIM_EXTRA_PATHS ?? '').split(':').filter(Boolean).map((q) => `-p:${q}`)];
  const mbin = join(root, 'served-trees-fixture');
  assert.equal(spawnSync('nim', ['c', '--hints:off', '-d:release', ...paths, `--nimcache:${root}/nimcache`,
    `-o:${mbin}`, join(root, 'tests', 'served_trees_fixture.nim')], { stdio: 'inherit' }).status, 0, 'the mutant writer builds');
  const [ma, mb] = twice(mbin);
  ok(!ma.equals(mb), 'MUTANT (the writer mints its recording id): the two writes differ (the arm goes red)');
}

let caseN = 0;
function scenario(build) {
  const root = join(WORK, `case-${caseN++}`);
  const site = join(root, 'site');
  const live = join(root, 'live');
  const origin = join(root, 'origin');
  for (const d of [site, live, origin]) mkdirSync(d, { recursive: true });
  registry(site);
  const t = { site, live, origin };
  build(t);   // an arm may point two of them at one folder
  return t;
}
async function run({ site, live, origin }, extra = [], opts = {}) {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(' ')); };
  let code;
  try {
    code = await main(['--site', site, '--origin', opts.originUrl ?? origin,
      ...(live ? ['--pointer-targets', live] : []), '--cache', opts.cache ?? CACHE, '--helper', opts.helper ?? HELPER,
      ...DATA_ARGS, ...extra],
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
  // The same two over a generation this upload rebuilds, and what an earlier upload of the
  // same generation left at the origin: that is kept, so it is what a reader gets.
  const over = (build) => run(scenario((t) => { servedMarked(t); generation(t.origin, '1', { marker: false }); build(t); }));
  const mixed = await over((t) => generation(t.site, '2', { reads: ['1'] }));
  ok(failsWith(mixed, 'this upload builds generation 2') && mixed.text.includes('which reads generation 1,'),
     'a rebuilt generation that states the marker and reads an unmarked one fails');
  const leftAt = (f, opts) => over((t) => {
    generation(t.site, '2');
    const other = join(t.site, '..', 'other');
    generation(other, '2', opts);
    put(t.origin, `d/${CHAIN}/g/2/${f}`, readFileSync(join(other, `d/${CHAIN}/g/2/${f}`), 'utf8'));
  });
  ok(failsWith(await leftAt('summary.json', { marker: false }), 'the origin serves generation 2 of'),
     'a rebuilt generation whose unmarked summary the origin holds already fails');
  const oldRoot = await leftAt('root.json', { reads: ['1'] });
  ok(failsWith(oldRoot, 'the origin serves generation 2 of') && oldRoot.text.includes('which reads generation 1,'),
     'a rebuilt generation whose root the origin holds already, reading an unmarked one, fails');
  const rescued = await over((t) => { generation(t.site, '2', { marker: false }); generation(t.origin, '2'); put(t.origin, `d/${CHAIN}/current.json`, { chain: CHAIN, generation: '1' }); });
  ok(failsWith(rescued, 'this upload builds generation 2 of') && !rescued.text.includes('the origin serves generation 2 of'),
     'a marked generation the origin holds does not speak for an unmarked upload of it');
  ok(failsWith(await over((t) => { generation(t.site, '2'); rmSync(join(t.site, `d/${CHAIN}/g/2/summary.json`)); }),
    `d/${CHAIN}/g/2/summary.json cannot be read`),
     'a rebuilt generation that comes without its summary fails');
  // Only the root comes with the upload; the origin holds the generation whole, and clean.
  ok(failsWith(await over((t) => {
    generation(t.origin, '2');
    put(t.origin, `d/${CHAIN}/current.json`, { chain: CHAIN, generation: '1' });
    generation(t.site, '2', { reads: ['1'] });
    rmSync(join(t.site, `d/${CHAIN}/g/2/summary.json`));
  }), 'this upload builds generation 2 of'),
     'an upload that carries only the root of a generation is judged by that root');
  ok(failsWith(await over((t) => { generation(t.site, '2'); put(t.site, `d/${CHAIN}/g/2/root.json`, {}); }), 'has no maps'),
     'a root without maps fails: what it reads is not known');
  const same = await leftAt('root.json', {});
  ok(same.code === 0 && same.text.includes('rebuilt by this upload'),
     'CONTROL: a rebuilt generation whose own root the origin holds already passes');
  const throwing = async () => { throw new Error('connection refused'); };
  ok(failsWith(await run(scenario((t) => servedMarked(t)), [],
    { originUrl: 'https://origin.invalid', fetchImpl: throwing }), 'is unreachable'),
     'an origin whose current.json does not answer fails');
  const status500 = async () => ({ ok: false, status: 500, text: async () => '' });
  ok(failsWith(await run(scenario((t) => servedMarked(t)), [],
    { originUrl: 'https://origin.invalid', fetchImpl: status500 }), 'HTTP 500'),
     'an origin that answers current.json with an error fails');
  // The live copy is staged (M2 refuses one without the chain's pointer); the ORIGIN does
  // not serve the chain, and the upload does not build it.
  ok(failsWith(await run(scenario(({ live }) => { generation(live, '1'); txObject(live); withdraw(live); })),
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
  // A TRANSACTION THE SERVED GENERATION WITHHOLDS shows none of its classes, whatever
  // their pointers admit: the same tree fails, and so does a manifest recommending a
  // bundle and a position stream beside it. A txstate without the member is withheld.
  const txWithheld = (state) => scenario((t) => {
    servedMarked(t, withDebug());
    const id = admit(t.live);
    generation(t.live, '1', { withheld: state });
    generation(t.origin, '1', { withheld: state });
    put(t.live, `${TRACE}/manifest.json`, { schema: 1, chain: CHAIN, tx: TX,
      sourceBundles: { [CLS]: id }, container: { file: 'trace.ct' } });
    put(t.live, `${TRACE}/positions.json`, { steps: [] });
  });
  for (const [what, state] of [['states executed-class-unpinned', 'executed-class-unpinned'],
    ['does not state sourceWithheld', OMIT]]) {
    const r = await run(txWithheld(state));
    ok(failsWith(r, `[withheld-debug-data] ${TRACE}/trace.ct: funcs:`)
       && r.text.includes('[withheld-trace]') && r.text.includes('recommends 1 source bundle(s)')
       && r.text.includes('a position stream is published beside its container'),
       `a transaction whose served txstate ${what} fails on its debug data, its recommended bundle and its positions, though its class is admitted`);
  }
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

console.log('variable values: decoded in full; names unscanned, values judged (SEC-962)');
{
  // The withheld class's source bundle, left in the served tree after its pointer
  // was withdrawn: the check learns the class's paths and source lines from it.
  const SECRET_PATH = '/contracts/foo/src/main.nr';
  const SECRET_LINE = 'let fee_basis_points = amount * 3;';
  const bundle = (dir) => put(dir, `src/${CHAIN}/${CLS}/${hex('old-bundle', 40)}.json`, {
    codeHash: CLS, sources: { [SECRET_PATH]: { content: `fn secret_transfer(amount: Field) -> Field {\n    ${SECRET_LINE}\n}\n` } } });
  // A bytecode-level container whose step inside the withheld class's call
  // carries `values`, and optionally extra function-table names.
  const withValues = (values, functions = []) => ({ ...bytecodeOnly,
    functions: [...bytecodeOnly.functions, ...functions],
    body: bytecodeOnly.body.map((b, i) => (i === 3 ? { ...b, values } : b)) });
  const valueCase = (values, { functions = [], shown = false, withBundle = true } = {}) =>
    scenario((t) => { servedMarked(t, withValues(values, functions)); if (withBundle) bundle(t.live); if (shown) admit(t.live); });
  // `opcode` is a recorder register, so these arms judge the value alone.
  const v = (value, name = 'opcode') => [{ name, value }];
  // Private-path-shaped test values are synthetic: `example-user` is no account,
  // and the store hash is 32 repeated characters of the store alphabet.
  const PRIVATE = '/home/example-user/project/src/x.nr';

  ok((await run(valueCase(v({ string: 'transfer ok: 0x2a' })))).code === 0,
     'CONTROL: a clean value of a withheld class passes');
  ok((await run(valueCase(v({ string: `at ${SECRET_PATH}:5` }), { shown: true }))).code === 0,
     'CONTROL: a shown class\'s value may name its own path');
  ok((await run(valueCase([{ name: SECRET_PATH, value: { int: 1 } }], { shown: true }))).code === 0,
     'CONTROL: a shown class\'s variable NAMED like a withheld path passes (names are not matched against references)');
  const named = await run(valueCase([{ name: PRIVATE, value: { int: 2 } }], { shown: true }));
  ok(failsWith(named, '[private-path]') && named.text.includes('varnames: 1 private-path-shaped text(s)')
     && !named.text.includes('example-user'),
     'a variable NAMED like a private path fails, shown class or not: every text of every container is matched');
  for (const [what, value, needle] of [
    ['a withheld class\'s path', { string: `at ${SECRET_PATH}:5` }, `names the path '${SECRET_PATH}'`],
    ['a withheld class\'s path, nested', { struct: [{ int: 1 }, { seq: [{ string: SECRET_PATH }] }], fields: ['a', 'b'] },
      `names the path '${SECRET_PATH}'`],
    ['a withheld class\'s source line', { string: SECRET_LINE }, 'holds the source line'],
    ['a withheld class\'s source line, nested', { variant: 'Some', of: { tuple: [{ int: 0 }, { string: `    ${SECRET_LINE}` }] } },
      'holds the source line'],
    ['a private-path-shaped value', { string: PRIVATE }, 'private-path-shaped text (pattern home-linux)'],
    ['a private-path-shaped value, nested', { struct: [{ error: 'open C:\\Users\\example-user\\x failed' }] },
      'private-path-shaped text (pattern home-windows)'],
  ]) {
    const r = await run(valueCase(v(value)));
    ok(failsWith(r, needle) && !r.text.includes(PRIVATE) && !r.text.includes('example-user'),
       `${what} in a variable value fails (values), and the finding does not repeat a private path`);
  }
  for (const [what, value] of [['a withheld class\'s function name', { string: 'called Foo::secret_fee' }],
    ['a withheld class\'s function name, nested', { seq: [{ raw: 'Foo::secret_fee(3)' }] }]]) {
    ok(failsWith(await run(valueCase(v(value), { functions: ['Foo::secret_fee'] })), "values: 1 value(s) naming a withheld function"),
       `${what} in a variable value fails (values)`);
  }
  for (const [shape, value] of [['home-macos', '/Users/example-user/x'], ['home-root', 'cd /root/build'],
    ['nix-store', `/nix/store/${'a'.repeat(32)}-example`], ['home-windows', 'd:/users/example-user']]) {
    ok(failsWith(await run(valueCase(v({ string: value }), { withBundle: false })), `(pattern ${shape})`),
       `the private-path matcher recognises ${shape}`);
  }
  // A byte array or a string type spells text: it is decoded and judged like a string,
  // nested or not. Only an isolated numeric scalar is a number that carries none.
  const bytesOf = (s, type) => ({ type, seq: [...Buffer.from(s, 'utf8')].map((b) => ({ int: b })) });
  for (const [what, value, needle, opts] of [
    ['a private-path-shaped [u8; N] value', bytesOf(PRIVATE, `[u8; ${PRIVATE.length}]`), 'private-path-shaped text', { withBundle: false }],
    ['a private-path-shaped str<N> value', bytesOf(PRIVATE, `str<${PRIVATE.length}>`), 'private-path-shaped text', { withBundle: false }],
    ['a private-path-shaped [u8; N] value nested in a struct and an array',
      { struct: [{ int: 1 }, { seq: [bytesOf(PRIVATE, `[u8; ${PRIVATE.length}]`)] }], fields: ['a', 'b'] },
      'private-path-shaped text', { withBundle: false }],
    ['a withheld class\'s path in a [u8] value', bytesOf(`at ${SECRET_PATH}:5`, '[u8]'), `names the path '${SECRET_PATH}'`, {}],
  ]) {
    const r = await run(valueCase(v(value), opts));
    ok(failsWith(r, needle) && !r.text.includes(PRIVATE) && !r.text.includes('example-user'),
       `${what} is decoded to text and fails (values)`);
  }
  ok((await run(valueCase(v({ type: 'Field', int: 1234567 }), { withBundle: false }))).code === 0,
     'CONTROL: a numeric scalar is a number, not text, and passes');
  ok((await run(valueCase(v(bytesOf('transfer ok', '[u8; 11]'))))).code === 0,
     'CONTROL: a [u8] value spelling clean text passes');
  ok((await run(valueCase([{ name: 'opcode', value: { string: 'src/home/user.nr' } }, { name: 'contextId', value: { string: '/home/' } },
    { name: 'l2Gas', value: { string: 'homework/home/x' } }, { name: 'daGas', value: { string: '/nix/store/short-x' } }],
    { withBundle: false }))).code === 0,
     'CONTROL: relative paths, a bare /home/ and a short store-like text are not private-path-shaped');
  ok(failsWith(await run(valueCase(v({ cborHex: 'a1ff' }))), '[container]') ,
     'an undecodable variable value fails the container, never skipped');

  // The cache: neither a pre-change verdict nor one reached without the bundle answers.
  const cache = join(WORK, 'cache-values');
  const t = valueCase(v({ string: `at ${SECRET_PATH}:5` }), { withBundle: false });
  const helperRun = () => {
    const r = spawnSync(HELPER, ['--site', t.site, '--pointer-targets', t.live, '--chain', CHAIN,
      '--cache', cache, '--drops', join(HERE, 'source-display-drops.json'),
      ...DATA_ARGS], { encoding: 'utf8' });
    return { code: r.status, out: JSON.parse(r.stdout) };
  };
  const first = helperRun();
  ok(first.code === 0 && first.out.stats.scanned === 1, 'CONTROL: without the bundle the path is unknown and the value passes');
  bundle(t.live);
  const second = helperRun();
  ok(second.code === 1 && second.out.stats.cacheHits === 0
     && second.out.findings.some((f) => f.what.startsWith('values:')),
     'a bundle that appears is never answered from a verdict reached without it');
  // A verdict the previous checker would have cached for the same container and
  // decision, under its own key (container hash, decision, checker version).
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(d, e.name)); else if (e.name.endsWith('.json')) files.push(join(d, e.name));
  } };
  walk(cache);
  const rec = JSON.parse(readFileSync(files[0], 'utf8')).reachedFrom;
  const oldVersion = rec.checkerVersion.replace(/^served-trees\/\d+\+container-scan\/\d+/, 'served-trees/1+container-scan/1');
  ok(oldVersion !== rec.checkerVersion, 'CONTROL: the checker version moved from the previous one');
  rmSync(cache, { recursive: true });
  const oldKey = createHash('sha256').update(`${rec.containerHash}\n${rec.displayDecisionId}\n${oldVersion}`).digest('hex');
  put(cache, `${oldKey.slice(0, 2)}/${oldKey}.json`, { containerHash: rec.containerHash,
    displayDecisionId: rec.displayDecisionId, checkerVersion: oldVersion, findings: [] });
  const third = helperRun();
  ok(third.code === 1 && third.out.stats.cacheHits === 0 && third.out.stats.scanned === 1,
     'a clean verdict cached by the previous checker version is not reused');
}

console.log('variables, call arguments, tables, unmapped calls, unnamed containers and events (SEC-962)');
{
  const withBody = (body, over = {}) => ({ ...bytecodeOnly, body, ...over });
  const stepWith = (values) => bytecodeOnly.body.map((b, i) => (i === 3 ? { ...b, values } : b));
  const withheldWith = (spec, extra = () => {}) => scenario((t) => { servedMarked(t, spec); extra(t); });
  // Variables: any variable or argument that is not a recorder register is debug data.
  ok((await run(withheldWith(withBody(stepWith([{ name: 'opcode', value: { int: 7 } },
    { name: 'contextId', value: { int: 1 } }]))))).code === 0,
     'CONTROL: recorder registers on a withheld class\'s step pass');
  ok((await run(scenario((t) => { servedMarked(t, withBody(stepWith([{ name: 'amount', value: { int: 5 } }])));
    admit(t.live); }))).code === 0,
     'CONTROL: a shown class\'s step may carry a variable from debug information');
  ok(failsWith(await run(withheldWith(withBody(stepWith([{ name: 'amount', value: { int: 5 } }])))),
    "variables: 1 variable(s) or argument(s) that are not recorder registers"),
     'a non-register variable on a withheld class\'s step fails, whatever its value (variables)');
  ok(failsWith(await run(withheldWith(withBody(bytecodeOnly.body.map((b, i) => (i === 2
    ? { ...b, args: [{ name: 'recipient', value: { int: 1 } }] } : b))))), 'argument #'),
     'a call argument other than the address, on a withheld class\'s call, fails (variables)');
  ok(failsWith(await run(withheldWith({ ...bytecodeOnly, varnames: ['secret_local'] })),
    "varnames: the variable-name table names 'secret_local'"),
     'a variable name in the table that no register or shown class uses fails (varnames)');
  ok(failsWith(await run(withheldWith({ ...bytecodeOnly, types: ['FeeJuiceStorage'] })),
    "types: the type table names 'FeeJuiceStorage'"),
     'a type name in the table that no register or shown class uses fails (types)');
  // Every doubt withholds: a call at an address the transaction maps to no class.
  const B = `0x${hex('address-b')}`;
  const unmapped = await run(scenario((t) => {
    servedMarked(t, withBody(bytecodeOnly.body.map((b) => (b.address ? { ...b, address: B } : b))));
    admit(t.live);
  }));
  ok(failsWith(unmapped, `calls: call 1 ('enqueued-call-0') runs at address ${B}`) && unmapped.text.includes(TRACE),
     'a call at an address that maps to no class fails, naming the address and the trace, though no class is withheld');
  // Every container in either tree, not only the ones a manifest names.
  const ORPHAN = 't/zz/zz/zzzzorphan0000000000000000';
  ok(failsWith(await run(scenario((t) => { servedMarked(t); writeContainer(join(t.live, ORPHAN, 'trace.ct'), bytecodeOnly); })),
    `[container] ${ORPHAN}/trace.ct: no manifest names this container`),
     'a container no manifest names fails');
  ok(failsWith(await run(scenario((t) => { servedMarked(t); writeContainer(join(t.site, ORPHAN, 'trace.ct'), withDebug()); })),
    `[withheld-debug-data] ${ORPHAN}/trace.ct: funcs:`),
     'a container no manifest names is still decoded and judged');
  // Events: a withheld function name, or a path a withheld class's bundle names.
  const eventBody = (text) => [...bytecodeOnly.body.slice(0, 4), { event: text }, ...bytecodeOnly.body.slice(5)];
  ok(failsWith(await run(withheldWith(withBody(eventBody('calling Foo::secret_fee now'),
    { functions: [...bytecodeOnly.functions, 'Foo::secret_fee'] }))), "events: I/O event 0: it names the function 'Foo::secret_fee'"),
     'an event naming a withheld class\'s function fails (events)');
  ok(failsWith(await run(withheldWith(withBody(eventBody('loaded /contracts/foo/src/main.nr')), (t) =>
    put(t.live, `src/${CHAIN}/${CLS}/${hex('old-bundle', 40)}.json`, { codeHash: CLS,
      sources: { '/contracts/foo/src/main.nr': { content: 'fn f() {}' } } }))),
    "events: I/O event 0: it names the path '/contracts/foo/src/main.nr'"),
     'an event naming a path from a withheld class\'s bundle fails (events)');
}

console.log('the verdict cache: reused only for the same container, decision and checker');
{
  const cache = join(WORK, 'cache-arm');
  const t = scenario((x) => { servedMarked(x, withDebug()); admit(x.live); });
  const helperRun = () => {
    const r = spawnSync(HELPER, ['--site', t.site, '--pointer-targets', t.live, '--chain', CHAIN,
      '--cache', cache, '--drops', join(HERE, 'source-display-drops.json'),
      ...DATA_ARGS], { encoding: 'utf8' });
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
    v.reachedFrom.checkerVersion = 'served-trees/0';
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

console.log('--pointer-targets is required, and must be a staged live copy (SEC-962)');
{
  const t = scenario((x) => servedMarked(x));
  const refused = async (args) => {
    const lines = [];
    const orig = console.error;
    console.error = (...a) => { lines.push(a.join(' ')); };
    let code;
    try { code = await main(args); } finally { console.error = orig; }
    return { code, text: lines.join('\n') };
  };
  const base = ['--site', t.site, '--origin', t.origin, '--cache', CACHE, '--helper', HELPER];
  const missing = await refused(base);
  ok(missing.code === 2 && missing.text.includes('--pointer-targets DIR is required'),
     'a check without --pointer-targets is refused by name (no upload-only form)');
  const gone = await refused([...base, '--pointer-targets', join(t.site, 'no-such-dir')]);
  ok(gone.code === 2 && gone.text.includes('does not exist'),
     'a --pointer-targets directory that does not exist is refused by name');
  const empty = join(WORK, 'empty-live');
  mkdirSync(empty, { recursive: true });
  const unstaged = await refused([...base, '--pointer-targets', empty]);
  ok(unstaged.code === 2 && unstaged.text.includes(`no d/{chain}/current.json for ${CHAIN}`),
     'a --pointer-targets directory without the chain\'s current.json is refused, naming the chain');
  ok((await refused([...base, '--pointer-targets', t.live])).code === 0,
     'CONTROL: the same check over the staged live copy passes');
  const h = spawnSync(HELPER, ['--site', t.site, '--chain', CHAIN, '--drops',
    join(HERE, 'source-display-drops.json')], { encoding: 'utf8' });
  ok(h.status === 2 && h.stderr.includes('--pointer-targets DIR is required'),
     'the tree helper refuses to run without --pointer-targets');
}

console.log('a container is judged whatever chain its manifest names (SEC-962)');
{
  // A second chain the rule judges, with its own generation, transaction, withdrawn
  // class and trace, in the live copy. Its trace carries debug data of the withheld
  // class unless `clean`.
  const OTHER = 'aztec-devnet';
  const TRACE2 = `t/ef/01/ef01${hex('trace-two', 22)}`;
  const registryWith = (dir, chains) => {
    const reg = JSON.parse(readFileSync(join(dir, 'registry/chains.v1.json'), 'utf8'));
    for (const c of chains) reg.chains[c] = reg.chains[CHAIN];
    put(dir, 'registry/chains.v1.json', reg);
  };
  const otherTrace = (dir, chain, spec) => {
    put(dir, `d/${chain}/current.json`, { chain, generation: '1' });
    put(dir, `d/${chain}/g/1/summary.json`, { chain, generation: '1', sourceDecision: SOURCE_DECISION_RULE });
    put(dir, `d/${chain}/g/1/root.json`, { chain, generation: '1', maps: {} });
    // Its generation states the transaction's sourceWithheld, as every generation of a
    // judged chain does: null, so its classes are judged by their own decisions.
    put(dir, `d/${chain}/g/1/txstate/${TX.slice(2, 6)}/${TX}.json`, { canonical: true, sourceWithheld: null });
    put(dir, `d/${chain}/tx/${TX.slice(2, 6)}/${TX}.json`, { chain, codeEdges: [{ address: A, codeHash: CLS }] });
    put(dir, `src/${chain}/${CLS}/current.json`, { chain, codeHash: CLS, withheld: true });
    writeContainer(join(dir, TRACE2, 'trace.ct'), spec);
    put(dir, `${TRACE2}/manifest.json`, { schema: 1, chain, tx: TX, sourceBundles: {}, container: { file: 'trace.ct' } });
  };
  const single = ['--chain', CHAIN];

  // THE SINGLE-CHAIN FORM: a registered chain it was not given is still judged.
  ok((await run(scenario((t) => { servedMarked(t); registryWith(t.site, [OTHER]); otherTrace(t.live, OTHER, bytecodeOnly); }),
    single)).code === 0,
     'CONTROL: --chain C over a clean container of another registered chain passes');
  const leaked = await run(scenario((t) => { servedMarked(t); registryWith(t.site, [OTHER]); otherTrace(t.live, OTHER, withDebug()); }),
    single);
  ok(failsWith(leaked, `${OTHER}: [withheld-debug-data] ${TRACE2}/trace.ct: funcs:`),
     '--chain C still scans a container of another registered chain, and its withheld debug data fails, naming that chain');
  const undecided = await run(scenario((t) => {
    servedMarked(t); registryWith(t.site, [OTHER]); otherTrace(t.live, OTHER, bytecodeOnly);
    put(t.live, `src/${OTHER}/${CLS}/current.json`, 'not a pointer');
  }), single);
  ok(failsWith(undecided, `the current decision of chain '${OTHER}' for its classes cannot be formed`),
     '--chain C fails a container of another chain whose decision cannot be formed, naming the chain');

  // THE REGISTRY FORM: a container naming a chain the registry lacks fails, naming it,
  // and is still decoded so the finding says what it carries.
  const UNLISTED = 'aztec-unlisted';
  const unlisted = await run(scenario((t) => { servedMarked(t); otherTrace(t.live, UNLISTED, withDebug()); }));
  ok(failsWith(unlisted, `its manifest names chain '${UNLISTED}', which is not in the client registry`)
     && unlisted.text.includes(`${UNLISTED}: [withheld-debug-data] ${TRACE2}/trace.ct`),
     'the registry form fails a container whose manifest names an unregistered chain, naming it, and judges what it carries');
  ok(failsWith(await run(scenario((t) => { servedMarked(t); otherTrace(t.live, UNLISTED, bytecodeOnly); })),
    `its manifest names chain '${UNLISTED}'`),
     'a clean container of an unregistered chain fails too: it cannot be judged');

  // A REGISTERED CHAIN THE RULE DOES NOT JUDGE: its containers are not skipped. Each is
  // decoded in full and every text it carries is matched against the private-path
  // patterns, in the single-chain form and in the registry form alike.
  const UNJUDGED = 'evm-testnet';
  const registryUnjudged = (dir) => {
    const reg = JSON.parse(readFileSync(join(dir, 'registry/chains.v1.json'), 'utf8'));
    reg.chains[UNJUDGED] = { ...reg.chains[CHAIN], recorder: { ...reg.chains[CHAIN].recorder, id: 'evm' },
      vm: { instructionSet: 'evm' } };
    put(dir, 'registry/chains.v1.json', reg);
  };
  const planted = { ...bytecodeOnly, body: bytecodeOnly.body.map((b, i) => (i === 3
    ? { ...b, values: [{ name: 'opcode', value: { string: '/home/example-user/x.sol' } }] } : b)) };
  for (const [form, extra] of [['--chain C', single], ['the registry form', []]]) {
    ok((await run(scenario((t) => { servedMarked(t); registryUnjudged(t.site); otherTrace(t.origin, UNJUDGED, bytecodeOnly); otherTrace(t.live, UNJUDGED, bytecodeOnly); }),
      extra)).code === 0,
       `CONTROL (${form}): a clean container of a registered chain the rule does not judge passes`);
    const leak = await run(scenario((t) => { servedMarked(t); registryUnjudged(t.site); otherTrace(t.origin, UNJUDGED, bytecodeOnly); otherTrace(t.live, UNJUDGED, planted); }),
      extra);
    ok(failsWith(leak, `${UNJUDGED}: [private-path] ${TRACE2}/trace.ct: values:`) && leak.text.includes('(pattern home-linux)')
       && !leak.text.includes('example-user'),
       `${form}: a container of a registered chain the rule does not judge is matched against the private-path patterns`);
    ok(failsWith(await run(scenario((t) => { servedMarked(t); registryUnjudged(t.site); otherTrace(t.origin, UNJUDGED, bytecodeOnly);
      otherTrace(t.live, UNJUDGED, { ...bytecodeOnly, truncate: 40 }); }), extra),
    `${UNJUDGED}: [container] ${TRACE2}/trace.ct: undecodable`),
       `${form}: an undecodable container of a registered chain the rule does not judge fails`);
  }

  // THE ADDRESS MAP IS PART OF THE VERDICT'S KEY: a transaction whose address-to-class
  // map changed, with the same classes, is never answered from the cache.
  const cache = join(WORK, 'cache-address-map');
  const t = scenario((x) => servedMarked(x));
  const helperRun = () => {
    const r = spawnSync(HELPER, ['--site', t.site, '--pointer-targets', t.live, '--chain', CHAIN,
      '--cache', cache, '--drops', join(HERE, 'source-display-drops.json'),
      ...DATA_ARGS], { encoding: 'utf8' });
    return { code: r.status, out: JSON.parse(r.stdout) };
  };
  ok(helperRun().out.stats.scanned === 1 && helperRun().out.stats.cacheHits === 1,
     'CONTROL: the same container, decision, references and address map is answered from the cache');
  txObject(t.live, [{ address: A, codeHash: CLS }, { address: `0x${hex('address-b')}`, codeHash: CLS }]);
  const moved = helperRun();
  ok(moved.out.stats.cacheHits === 0 && moved.out.stats.scanned === 1,
     'a changed address map with the same classes is judged afresh, not answered from the cache');
}

console.log('the private-path patterns are data, read from their one file (SEC-962)');
{
  // A bytecode-level container whose step inside the withheld class's call carries
  // one register value (`opcode`), so an arm judges the value alone.
  const valueCase = (values) => scenario((t) => servedMarked(t, { ...bytecodeOnly,
    body: bytecodeOnly.body.map((b, i) => (i === 3 ? { ...b, values } : b)) }));
  const v = (value) => [{ name: 'opcode', value }];
  // THE COMMITTED FILE'S FORMAT. Its bytes are shared with the pre-deploy tool that
  // introduced it and are taken as they are; this asserts what a reader relies on.
  const doc = JSON.parse(readFileSync(PATTERNS, 'utf8'));
  const names = (doc.patterns ?? []).map((p) => p.name);
  ok(doc.format === 'blocktracer/private-path-patterns@1' && Array.isArray(doc.patterns) && doc.patterns.length > 0
     && doc.patterns.every((p) => ['name', 'regex', 'description'].every((k) => typeof p[k] === 'string' && p[k].trim() !== ''))
     && new Set(names).size === names.length,
     'the committed pattern file states its format and names each pattern once, with a regex and a description');
  ok(doc.patterns.every((p) => { const re = new RegExp(p.regex, 'u'); return !re.test(''); }),
     'every committed regex compiles in JavaScript and matches no empty text');
  // One planted value per pattern: every pattern of the committed file is found by the
  // helper, by name, and by JavaScript reading the same regex. Synthetic values: no
  // account is named `example-user`, and the store hashes repeat one character.
  const planted = {
    'home-linux': 'open /home/example-user/x.nr',
    'home-macos': '/Users/example-user/x',
    'home-windows': 'C:\\Users\\example-user\\x',
    'home-root': 'cd /root/build',
    'nix-store': `/nix/store/${'a'.repeat(32)}-example`,
    'guix-store': `/gnu/store/${'b'.repeat(32)}-example`,
    'build-dir': 'cd /build/source',
    'nix-var': '/nix/var/nix/profiles/per-user/example-user',
  };
  // A dot segment hides nothing: a path that reaches a home directory through one is
  // private-path-shaped too.
  for (const [value, name] of [['../home/example-user/x', 'home-linux'], ['./root/x', 'home-root']]) {
    ok(failsWith(await run(valueCase(v({ string: value }))), `(pattern ${name})`),
       `a value reaching ${name} through a dot segment is found`);
  }
  ok(names.every((name) => name in planted) && Object.keys(planted).every((name) => names.includes(name)),
     'every committed pattern has a planted value here, and every planted value a pattern');
  for (const p of doc.patterns) {
    const value = planted[p.name];
    ok(new RegExp(p.regex, 'u').test(value)
       && failsWith(await run(valueCase(v({ string: value }))), `(pattern ${p.name})`),
       `the planted value of ${p.name} is found by the helper reading the committed file, by name`);
  }
  // A PATTERN REMOVED FROM THE FILE IS NO LONGER FOUND: the helper reads the file it is
  // given, and nothing in code adds the pattern back.
  const without = join(WORK, 'patterns-without-home-linux.json');
  writeFileSync(without, JSON.stringify({ ...doc, patterns: doc.patterns.filter((p) => p.name !== 'home-linux') }));
  ok((await run(valueCase(v({ string: planted['home-linux'] })),
    ['--private-path-patterns', without])).code === 0,
     'with home-linux removed from the file, its planted value is no longer found');
  ok(failsWith(await run(valueCase(v({ string: planted['home-macos'] })),
    ['--private-path-patterns', without]), '(pattern home-macos)'),
     'CONTROL: the patterns left in that file are still found');
  // A missing or malformed file refuses the run, by name, with exit 2.
  const t = valueCase(v({ string: 'transfer ok' }));
  const helperWith = (file) => spawnSync(HELPER, ['--site', t.site, '--pointer-targets', t.live, '--chain', CHAIN,
    '--drops', join(HERE, 'source-display-drops.json'), '--private-path-allowlist', ALLOWLIST,
    ...(file ? ['--private-path-patterns', file] : [])],
  { encoding: 'utf8' });
  const variant = (name, text) => { const f = join(WORK, name); writeFileSync(f, text); return f; };
  const one = (p) => JSON.stringify({ ...doc, patterns: [{ ...doc.patterns[0], ...p }] });
  for (const [what, file, needle] of [
    ['without --private-path-patterns', null, '--private-path-patterns FILE is required'],
    ['a missing file', join(WORK, 'no-such-patterns.json'), 'cannot be read'],
    ['a file that is not JSON', variant('p-notjson.json', '{"format": '), 'does not parse as JSON'],
    ['another format', variant('p-format.json', JSON.stringify({ ...doc, format: 'blocktracer/private-path-patterns@2' })),
      'states format'],
    ['no patterns', variant('p-none.json', JSON.stringify({ ...doc, patterns: [] })), 'lists no patterns'],
    ['a pattern without a description', variant('p-nodesc.json', one({ description: '' })), 'has no description'],
    ['a repeated name', variant('p-repeat.json', JSON.stringify({ ...doc, patterns: [doc.patterns[0], doc.patterns[0]] })),
      'repeats the name'],
    ['a regex outside the portable subset (\\s)', variant('p-ws.json', one({ regex: '/home/\\s' })), 'leaves the portable subset'],
    ['a regex outside the portable subset (lookbehind)', variant('p-lb.json', one({ regex: '(?<=x)/home/' })),
      'leaves the portable subset'],
    ['a regex that matches the empty text', variant('p-empty.json', one({ regex: '(?:/home/)?' })), 'matches the empty text'],
  ]) {
    const r = helperWith(file);
    ok(r.status === 2 && r.stderr.includes(needle), `the helper refuses ${what}, by name, with exit 2`);
  }
  ok(helperWith(PATTERNS).status === 0, 'CONTROL: the helper runs over the committed file');
  ok((await run(t, ['--private-path-patterns', join(WORK, 'no-such-patterns.json')])).code === 2,
     'the check refuses to run, with exit 2, when the pattern file is missing');
}

console.log('a bundle is the bytes its id names (SEC-962)');
{
  ok((await run(scenario((t) => { servedMarked(t, withDebug()); admit(t.live); }))).code === 0,
     'CONTROL: a bundle whose bytes hash to its id admits its class');
  const tampered = await run(scenario((t) => {
    servedMarked(t, withDebug());
    const id = admit(t.live).slice('sha1:'.length);
    const p = join(t.live, `src/${CHAIN}/${CLS}/${id}.json`);
    writeFileSync(p, readFileSync(p, 'utf8').replace('"codeHash"', '"codeHash" '));
  }));
  ok(failsWith(tampered, 'not to its sourceBundleId'),
     'a bundle whose bytes do not hash to its id is not admitted: the served-pointer check names it');
}

console.log('the live data plane is staged read-only, by one script');
{
  // A stand-in `aws` on PATH records every call and serves a fixed bucket listing: the
  // script's only job is the calls it makes, and no test may reach a real bucket.
  const bin = join(WORK, 'fake-aws-bin');
  const log = join(WORK, 'fake-aws.log');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'aws'), `#!/usr/bin/env bash
echo "$*" >> "${log}"
[ "$FAKE_EMPTY" = 1 ] && exit 0
dest="$4"; prefix="\${3##*/}"
mkdir -p "$dest" && echo x > "$dest/one-\${prefix}.json"
`, { mode: 0o755 });
  const script = join(HERE, 'stage-live-data-plane.sh');
  const stage = (dest, env = {}) => spawnSync('bash', [script, 'live-bucket', 'https://r2.invalid', dest],
    { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`,
      AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'secret', GITHUB_ENV: '', ...env } });
  writeFileSync(log, '');
  const dest = join(WORK, 'staged');
  const r = stage(dest);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  ok(r.status === 0 && calls.length === 5
       && calls.every((c) => /^s3 sync s3:\/\/live-bucket\/(d|idx|t|src|registry) \S+ --endpoint-url https:\/\/r2\.invalid --only-show-errors$/.test(c)),
     'the script only ever syncs FROM the bucket, one call per data-plane prefix');
  ok(['d', 'idx', 't', 'src', 'registry'].every((p) => existsSync(join(dest, p))),
     'every data-plane prefix is staged');
  ok(stage(join(WORK, 'staged-empty'), { FAKE_EMPTY: '1' }).status === 1,
     'a stage that brought nothing is refused');
  ok(stage(join(WORK, 'staged-nocred'), { AWS_ACCESS_KEY_ID: '' }).status === 1,
     'a stage without a credential is refused');
}

console.log('the withheld-objects lister names exactly what the check fails on, and deletes nothing');
{
  // The lister runs the same helper over the same trees, so each arm is a tree the check
  // judges: the transaction's served copy sits in the live copy, and the upload holds none.
  const listed = (t, txs) => {
    const out = [];
    const orig = console.log;
    console.log = (...a) => { out.push(a.join(' ')); };
    let code;
    try {
      code = listWithheld(['--site', t.site, '--pointer-targets', t.live, '--chain', CHAIN,
        '--cache', CACHE, '--helper', HELPER, '--json', ...txs.flatMap((x) => ['--tx', x])]);
    } finally { console.log = orig; }
    return { code, doc: code === 2 ? null : JSON.parse(out.join('\n')) };
  };
  const served = () => scenario((t) => {
    servedMarked(t, withDebug());
    const id = admit(t.live);
    generation(t.live, '1', { withheld: 'executed-class-unpinned' });
    generation(t.origin, '1', { withheld: 'executed-class-unpinned' });
    put(t.live, `${TRACE}/manifest.json`, { schema: 1, chain: CHAIN, tx: TX,
      sourceBundles: { [CLS]: id }, container: { file: 'trace.ct' } });
    put(t.live, `${TRACE}/positions.json`, { steps: [] });
  });
  const keys = [`${TRACE}/manifest.json`, `${TRACE}/positions.json`, `${TRACE}/trace.ct`];
  const hit = listed(served(), [TX]);
  ok(hit.code === 0 && JSON.stringify(Object.keys(hit.doc.listed)) === JSON.stringify([TX])
     && hit.doc.listed[TX].length === 1 && hit.doc.listed[TX][0].dir === TRACE
     && JSON.stringify(hit.doc.listed[TX][0].keys) === JSON.stringify(keys)
     && hit.doc.listed[TX][0].findings.some((f) => f.startsWith('[withheld-debug-data]'))
     && hit.doc.uncovered.length === 0,
     'a withheld transaction\'s served trace directory is listed, every key in it, and nothing is left uncovered');
  const shown = listed(scenario((t) => { servedMarked(t, withDebug()); admit(t.live); }), [TX]);
  ok(shown.code === 0 && shown.doc.listed[TX] === undefined && shown.doc.uncovered.length === 0,
     'CONTROL: a transaction whose class is shown has nothing listed');
  const other = `0x${hex('another-tx')}`;
  const unnamed = listed(served(), [other]);
  ok(unnamed.code === 1 && Object.keys(unnamed.doc.listed).length === 0
     && unnamed.doc.uncovered.some((f) => /not one of the named transactions/.test(f.why)),
     'a withheld trace of a transaction not named is NOT listed, and the run says the check would still fail');
  const carried = served();
  mkdirSync(join(carried.site, TRACE), { recursive: true });
  for (const f of ['manifest.json', 'trace.ct']) {
    writeFileSync(join(carried.site, TRACE, f), readFileSync(join(carried.live, TRACE, f)));
  }
  const own = listed(carried, [TX]);
  ok(own.code === 1 && Object.keys(own.doc.listed).length === 0
     && own.doc.uncovered.some((f) => /the upload itself carries/.test(f.why)),
     'a trace directory the upload itself carries is never listed');
  // What the check only names, because the origin serves it already, is listed too, apart.
  const alarmed = () => scenario((t) => {
    servedMarked(t);
    for (const d of [t.live, t.origin]) generation(d, '1', { withheld: 'executed-class-unpinned' });
    put(t.live, `${TRACE}/instructions.json`, { path: OWN, file: 'src/x.nr' });
  });
  const al = listed(alarmed(), [TX]);
  ok(al.code === 0 && Object.keys(al.doc.listed).length === 0 && al.doc.otherAlarms.length === 0
     && al.doc.alarms[TX]?.length === 1 && al.doc.alarms[TX][0].dir === TRACE
     && al.doc.alarms[TX][0].keys.includes(`${TRACE}/instructions.json`)
     && al.doc.alarms[TX][0].alarms.some((f) => f.startsWith(`[withheld-trace] ${TRACE}/instructions.json: `)),
     'a withheld transaction\'s trace with nothing but an alarm: its directory and keys are listed as alarms');
  const alOther = listed(alarmed(), [other]);
  ok(alOther.code === 0 && Object.keys(alOther.doc.alarms).length === 0 && alOther.doc.otherAlarms.length === 1
     && /not one of the named transactions/.test(alOther.doc.otherAlarms[0].why),
     'an alarm of a transaction not named is said apart, and the run still passes');
  // MUTATION: a copy of the lister without the exclusion lists the upload's own directory,
  // which the arm above refuses, so the arm bites.
  const lister = readFileSync(join(HERE, 'list-withheld-served-objects.mjs'), 'utf8');
  const exclusion = 'if (uploadCarriesTraceDir(site, dir)) { // the upload\'s own';
  const mutantPath = join(WORK, 'list-withheld-mutant.mjs');
  writeFileSync(mutantPath, lister.replace(exclusion, 'if (false) {')
    .replace("from './check-served-trees.mjs'", `from '${join(HERE, 'check-served-trees.mjs')}'`));
  const { listFromFindings: mutant } = await import(mutantPath);
  const { listFromFindings: real } = await import('./list-withheld-served-objects.mjs');
  const carriedFinding = [{ chain: CHAIN, check: 'withheld-trace', object: `${TRACE}/manifest.json`, what: 'w' }];
  const ctx = { site: carried.site, live: carried.live, chain: CHAIN, txs: [TX] };
  ok(lister.includes(exclusion) && real(carriedFinding, ctx).listed.size === 0
     && mutant(carriedFinding, ctx).listed.size === 1,
     'MUTATION: without the upload\'s-own exclusion the lister lists the upload\'s directory, which the arm refuses');
  const src = lister
    .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  ok(!/\b(rmSync|unlinkSync|rmdirSync|writeFileSync|renameSync|fetch|DELETE|s3)\b/.test(src)
     && /import \{ resolveHelper, liveCopyRefusals, helperArgs, servedGenerationOf, traceDirOf, treeIdentity,\s+uploadCarriesTraceDir \} from '\.\/check-served-trees\.mjs'/.test(src)
     && /helperArgs\(/.test(src) && !/'--private-path-patterns', |'--drops', /.test(src),
     'the lister holds no verb that writes or deletes, and runs the check\'s helper with the check\'s own argument builder');
}

console.log('the one-deploy excuse: the recorded listing, by its sha256, on the recorded trees only');
{
  // End to end through the real helper: the trees of the lister arm above (a withheld
  // transaction's served trace in the live copy, none in the upload), the listing the real
  // lister writes, and the check run with it as its excuse. The pure decisions and their
  // mutations are in served-trees-excuse-selftest.mjs.
  const t = scenario((x) => {
    servedMarked(x, withDebug());
    const id = admit(x.live);
    generation(x.live, '1', { withheld: 'executed-class-unpinned' });
    generation(x.origin, '1', { withheld: 'executed-class-unpinned' });
    put(x.live, `${TRACE}/manifest.json`, { schema: 1, chain: CHAIN, tx: TX,
      sourceBundles: { [CLS]: id }, container: { file: 'trace.ct' } });
    put(x.live, `${TRACE}/positions.json`, { steps: [] });
  });
  const out = [];
  const orig = console.log;
  console.log = (...a) => { out.push(a.join(' ')); };
  let lcode;
  try {
    lcode = listWithheld(['--site', t.site, '--pointer-targets', t.live, '--chain', CHAIN,
      '--cache', CACHE, '--helper', HELPER, '--json', '--tx', TX]);
  } finally { console.log = orig; }
  const listingPath = join(WORK, 'excuse-listing.json');
  writeFileSync(listingPath, `${out.join('\n')}\n`);
  const listingSha = createHash('sha256').update(readFileSync(listingPath)).digest('hex');
  const excuse = (s = listingSha, path = listingPath) => ['--excuse-listing', path, '--excuse-listing-sha256', s];
  const listed = JSON.parse(readFileSync(listingPath, 'utf8'));
  ok(lcode === 0 && listed.stagedIdentity === treeIdentity(t.live) && listed.uploadIdentity === treeIdentity(t.site)
     && typeof listed.generation === 'string' && listed.generation.length > 0,
     'the lister writes the staged identity, the upload identity and the generation into the listing');
  const bare = await run(t);
  ok(lcode === 0 && bare.code === 1 && bare.text.includes('[withheld-'),
     'CONTROL: without the excuse the deploy is refused on the served trace');
  const verdictOut = join(WORK, 'excuse-verdict.json');
  const good = await run(t, [...excuse(), '--verdict-out', verdictOut]);
  const verdict = JSON.parse(readFileSync(verdictOut, 'utf8'));
  ok(good.code === 0 && verdict.verdict === 'pass' && verdict.excuse?.listingSha256 === listingSha
     && verdict.excuse.excused.length > 0 && verdict.excuse.excused.every((f) => f.includes(TRACE)),
     'the exact-key excuse passes the deploy, and its verdict records the listing\'s sha256 and every finding it excused');
  const wrong = await run(t, excuse('0'.repeat(64)));
  ok(wrong.code === 2 && /REFUSED: the excuse listing hashes to/.test(wrong.text), 'a wrong sha256 refuses the run');
  // THE GENERATION: a listing of the same trees, made for another generation of the chain,
  // recorded with its own sha256. The identities match; the generation this run serves does not.
  const genDoc = JSON.parse(readFileSync(listingPath, 'utf8'));
  genDoc.generation = `${genDoc.generation}-other`;
  const genPath = join(WORK, 'excuse-generation.json');
  writeFileSync(genPath, `${JSON.stringify(genDoc, null, 1)}\n`);
  const otherGen = await run(t, excuse(createHash('sha256').update(readFileSync(genPath)).digest('hex'), genPath));
  ok(otherGen.code === 2 && /REFUSED: this run serves generation .* and the excuse listing was made for generation .*-other/.test(otherGen.text),
     'a listing made for another generation of the chain refuses the run, though both identities match');
  const doc = JSON.parse(readFileSync(listingPath, 'utf8'));
  for (const d of doc.listed[TX]) d.keys = [d.dir];
  const prefixPath = join(WORK, 'excuse-prefix.json');
  writeFileSync(prefixPath, `${JSON.stringify(doc)}\n`);
  const prefix = await run(t, excuse(createHash('sha256').update(readFileSync(prefixPath)).digest('hex'), prefixPath));
  ok(prefix.code === 2 && /not a file under/.test(prefix.text), 'a listing that names the trace directory, not its keys, is refused');
  const oneKey = JSON.parse(readFileSync(listingPath, 'utf8'));
  for (const d of oneKey.listed[TX]) d.keys = [`${TRACE}/positions.json`];
  const oneKeyPath = join(WORK, 'excuse-one-key.json');
  writeFileSync(oneKeyPath, `${JSON.stringify(oneKey)}\n`);
  const narrow = await run(t, excuse(createHash('sha256').update(readFileSync(oneKeyPath)).digest('hex'), oneKeyPath));
  ok(narrow.code === 1 && narrow.text.includes(`${TRACE}/trace.ct`),
     'a finding on a key the listing does not name still refuses the deploy');
  writeFileSync(join(t.site, 'extra.json'), '{}');
  const moved = await run(t, excuse());
  ok(moved.code === 2 && /the upload .* not the recorded/.test(moved.text), 'an upload that is not the recorded one refuses the run');
  rmSync(join(t.site, 'extra.json'));
  // A SKIPPED OR DONE DELETE, THEN ANOTHER DEPLOY WITH THE SAME LISTING: the trees changed, and the
  // check recomputes their identities from the trees themselves, so nothing a caller computes on
  // the spot can make the listing fit them.
  for (const k of ['manifest.json', 'positions.json', 'trace.ct']) rmSync(join(t.live, TRACE, k));
  const reused = await run(t, excuse());
  ok(reused.code === 2 && /staged live copy .* not the recorded/.test(reused.text),
     'the same listing on a changed tree is REFUSED: the excuse serves one deploy');
  const refreshed = JSON.parse(readFileSync(listingPath, 'utf8'));
  refreshed.stagedIdentity = treeIdentity(t.live);
  writeFileSync(listingPath, `${JSON.stringify(refreshed, null, 1)}\n`);
  const fresh = await run(t, excuse());
  ok(fresh.code === 2 && /hashes to .* not the recorded/.test(fresh.text),
     'a listing re-stating the changed tree\'s fresh identity no longer has the recorded sha256, and is refused');
  const old = await run(t, ['--excuse-listing', listingPath, '--excuse-listing-sha256', listingSha,
    '--staged-identity', treeIdentity(t.live)]);
  ok(old.code === 2 && /unknown argument --staged-identity/.test(old.text), 'no identity is taken from the command line');
  const partial = await run(t, ['--excuse-listing', listingPath]);
  ok(partial.code === 2 && /given together or not at all/.test(partial.text), 'an excuse without its sha256 is refused');
}

// ══ SEC-962, the rules the served-tree check gained beyond the class decision ══
//
// Every arm below plants one defect in otherwise clean trees and requires the check
// to FAIL naming it, beside controls required to PASS. Each mutant afterwards takes one
// decision out of a copy of the helper and requires its arms' findings to disappear.

// ── The mutants: a copy of the helper's sources with one decision changed ────────
// The sources and the data files the helper reads, by sha256, before any mutant.
function sourcesDigest() {
  const h = createHash('sha256');
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { h.update(p); h.update('\0'); h.update(readFileSync(p)); h.update('\0'); }
    }
  };
  walk(join(REPO, 'src'));
  for (const f of readdirSync(HERE).sort()) {
    if (f.endsWith('.json') || f === 'check-served-trees.mjs') { h.update(f); h.update(readFileSync(join(HERE, f))); }
  }
  return h.digest('hex');
}
const SOURCES_DIGEST = sourcesDigest();
let mutantN = 0;
/** Build a helper from a copy of the sources with `edits` ([file, from, to]) applied; its path. */
function buildMutant(name, edits) {
  const root = join(WORK, 'mutants', `m${mutantN++}`);
  cpSync(join(REPO, 'src'), join(root, 'src'), { recursive: true });
  // The data files the sources read at compile time, read-only copies beside them.
  for (const dir of ['tools/chain', 'tools/verify']) {
    mkdirSync(join(root, dir), { recursive: true });
    for (const f of readdirSync(join(REPO, dir))) {
      if (f.endsWith('.json')) cpSync(join(REPO, dir, f), join(root, dir, f));
    }
  }
  for (const [file, from, to] of edits) {
    const p = join(root, file);
    const src = readFileSync(p, 'utf8');
    ok(src.split(from).length === 2, `mutation "${name}": its target occurs once in ${file}`);
    writeFileSync(p, src.replace(from, to));
  }
  const lib = process.env.CT_TRACE_FORMAT_NIM_SRC;
  const bin = join(root, 'blocktracer-served-trees');
  const paths = [`-p:${lib}/src`, ...(process.env.CT_NIM_EXTRA_PATHS ?? '').split(':').filter(Boolean).map((p) => `-p:${p}`)];
  const r = spawnSync('nim', ['c', '--hints:off', '--warnings:off', '-d:release', ...paths, `-d:TraceFormatSrc=${lib}`,
    `--nimcache:${join(root, 'nimcache')}`, `-o:${bin}`, join(root, 'src', 'blocktracer_served_trees.nim')],
  { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] });
  assert.equal(r.status, 0, `mutation "${name}": the mutant builds`);
  return bin;
}
/**
 * Each arm of `armNames` (from `arms`) run under the mutant: its planted defect's own
 * finding must be gone. The sources are then checked to be the committed ones.
 */
async function mutantLoses(m, arms) {
  const bin = buildMutant(m.name, m.edits);
  for (const armName of m.arms) {
    const a = arms.find((x) => x.name === armName);
    assert.ok(a, `mutation ${m.name}: no arm ${armName}`);
    const r = await run(scenario(a.build), a.extra ?? [], { helper: bin, cache: join(WORK, 'cache-mutant') });
    if (r.text.includes(a.needle)) console.log(r.text);
    ok(!r.text.includes(a.needle), `mutation "${m.name}": ${armName}: its finding is gone (the arm goes red)`);
  }
  ok(sourcesDigest() === SOURCES_DIGEST, `mutation "${m.name}": the sources and data files are unchanged (sha256)`);
}
async function arms(list) {
  for (const a of list) {
    const r = await run(scenario(a.build), a.extra ?? []);
    if (!failsWith(r, a.needle)) console.log(r.text);
    ok(failsWith(r, a.needle), `${a.name}: FAILS naming ${a.needle}`);
  }
}
const passes = async (what, build, check = () => true) => {
  const r = await run(scenario(build));
  if (r.code !== 0) console.log(r.text);
  ok(r.code === 0 && check(r), `CONTROL: ${what} PASSES`);
};
const excusedOf = (r) => Number((/(\d+) upstream path finding\(s\) excused/.exec(r.text) ?? [0, -1])[1]);
const HS = 'src/blocktracer_served_trees.nim';

console.log('the verdict cache: everything a verdict is reached from is part of its key');
{
  // The address map has its arm above; so has everything else. The container's bytes, the admitted
  // classes, the bundles and the last class of each address stay as they are; one thing changes.
  const OTHER = `0x${hex('class-other')}`, TX2 = `0x${hex('tx-two')}`;
  const manifest = (dir, over) => put(dir, `${TRACE}/manifest.json`, { schema: 1, chain: CHAIN, tx: TX,
    sourceBundles: {}, container: { file: 'trace.ct' }, ...over });
  const CHANGES = [
    ['a further withheld class that no address names', (x) => txObject(x.live, [{ address: A, codeHash: CLS }, { codeHash: OTHER }])],
    ['a second withheld class at the same address', (x) => txObject(x.live, [{ address: A, codeHash: OTHER }, { address: A, codeHash: CLS }])],
    ['another encoding in the manifest', (x) => manifest(x.live, { container: { file: 'trace.ct', encoding: 'br' } })],
    ['another recorder in the registry', (x) => {
      const file = join(x.site, 'registry/chains.v1.json');
      const doc = JSON.parse(readFileSync(file, 'utf8'));
      doc.chains[CHAIN].recorder.id = 'aztec-avm-next';
      writeFileSync(file, JSON.stringify(doc));
    }],
    ['another transaction', (x) => {
      put(x.live, `d/${CHAIN}/g/1/txstate/${TX2.slice(2, 6)}/${TX2}.json`, { canonical: true, sourceWithheld: null });
      put(x.live, `d/${CHAIN}/tx/${TX2.slice(2, 6)}/${TX2}.json`, { chain: CHAIN, codeEdges: [{ address: A, codeHash: CLS }] });
      manifest(x.live, { tx: TX2 });
    }],
  ];
  const statsOf = (x, dir, helper = HELPER) => {
    const r = spawnSync(helper, ['--site', x.site, '--pointer-targets', x.live, '--chain', CHAIN,
      '--cache', dir, '--drops', join(HERE, 'source-display-drops.json'), ...DATA_ARGS], { encoding: 'utf8' });
    const { scanned, cacheHits } = JSON.parse(r.stdout).stats;
    return `${scanned} judged, ${cacheHits} from the cache`;
  };
  const JUDGED = '1 judged, 0 from the cache', KEPT = '0 judged, 1 from the cache';
  const kept = (x, dir) => statsOf(x, dir) === JUDGED && statsOf(x, dir) === KEPT;
  const withOther = () => scenario((x) => { servedMarked(x); withdraw(x.live, OTHER); });
  for (const [i, [what, change]] of CHANGES.entries()) {
    const x = withOther(), dir = join(WORK, `cache-reached-from-${i}`);
    ok(kept(x, dir), `CONTROL: before ${what}, the verdict is answered from the cache`);
    change(x);
    ok(statsOf(x, dir) === JUDGED, `${what} is judged afresh, not answered from the cache`);
    // What the host's unpacking program refused may be the host's doing.
    if (what.startsWith('another encoding')) ok(statsOf(x, dir) === JUDGED, 'a container that could not be unpacked is tried again, its verdict is not kept');
  }
  // A check that leaves these out of the key answers each of them from the cache.
  const name = 'a verdict kept under less than it was reached from';
  const less = buildMutant(name, [
    ['src/blocktracer/verify/container_scan.nim', '  for name, value in s.fieldPairs: h.addPart(name, keyPart(value))\n',
      '  for name, value in s.fieldPairs:\n    when name notin ["txHash", "recorderId", "withheld"]: h.addPart(name, keyPart(value))\n'],
    [HS, '"encoding": encoding,', '"encoding": "",'],
  ]);
  for (const [i, [what, change]] of CHANGES.entries()) {
    const x = withOther(), dir = join(WORK, `cache-reached-from-less-${i}`);
    statsOf(x, dir, less);
    change(x);
    ok(statsOf(x, dir, less) === KEPT, `mutation "${name}": ${what} is answered from the cache (the arm goes red)`);
  }
  // The source-display table is compiled in: a check built with another one keeps its own verdicts.
  const table = buildMutant('another source-display table', [['tools/chain/source-display.json', '  "_comment": [\n', '  "_comment": [\n    "Another table.",\n']]);
  const x = withOther(), dir = join(WORK, 'cache-another-table');
  ok(kept(x, dir) && statsOf(x, dir, table) === JUDGED && statsOf(x, dir, table) === KEPT,
     'a verdict reached under another source-display table is not reused');
  ok(sourcesDigest() === SOURCES_DIGEST, `mutation "${name}": the sources and data files are unchanged (sha256)`);
}
const STR = 'src/blocktracer/verify/served_trace_rules.nim';
const SD = 'src/blocktracer/chain/source_display.nim';
const SFR = 'src/blocktracer/verify/served_facts_rules.nim';
const CS = 'src/blocktracer/verify/container_scan.nim';
const UP = 'src/blocktracer/verify/upstream_paths.nim';

// ── The upstream allow-list (S1): exact paths, the path table only, served facts ──
const ALLOW = JSON.parse(readFileSync(ALLOWLIST, 'utf8'));
const PINNED = ALLOW.entries[0];
const UP_A = PINNED.paths.find((p) => p.endsWith('/fee_juice_contract/src/main.nr'));
const UP_B = PINNED.paths.find((p) => p.includes('/nargo/'));
assert.ok(UP_A && UP_B, 'the allow-list lists the FeeJuice main.nr and a nargo path');
const UP_DIR_PREFIX = UP_A.slice(0, UP_A.indexOf('/noir-projects/') + 1);
const P_CLS = PINNED.class.contractClassId;
const P_ADDR = `0x${'0'.repeat(63)}3`;
const OTHER_CLS = `0x${'cd'.repeat(32)}`;
const OTHER_ADDR = `0x${hex('address-other')}`;
const UP_FACTS = `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`;
// Synthetic host paths of OUR machines, one per pattern a build or fleet host would
// leave: none of them is excused, even in the path table.
const HOST_PATHS = {
  'home-linux': '/home/example-fleet-user/work/src/main.nr',
  'home-macos': '/Users/example-fleet-user/work/src/main.nr',
  'build-dir': '/build/example-build-dir/src/main.nr',
  'nix-var': '/nix/var/nix/profiles/per-user/example-fleet-user/profile/src/main.nr',
};
// Texts that come close to a listed path and are not one: each a spelling a prefix
// or a normalising comparison would have excused. Every one is a finding.
const NEAR = {
  contains: `file://${UP_A}`,
  'extends the user segment of': UP_A.replace('/aztec-dev/', '/aztec-dev-x/'),
  'extends the last segment of': UP_A.replace('/aztec-packages/', '/aztec-packagesx/'),
  'continues with a private path after': `${UP_DIR_PREFIX}/root/example-dir/src/lib.nr`,
};
const ESCAPES = {
  'climbs out with ..': `${UP_DIR_PREFIX}../../example-fleet-user/key.nr`,
  'goes through a ./ segment': UP_A.replace('/noir-projects/', '/./noir-projects/'),
  'has an empty // segment': UP_A.replace('/noir-projects/', '//noir-projects/'),
  'climbs out with backslashes': `${UP_DIR_PREFIX}..\\..\\example-fleet-user\\key.nr`,
  'climbs out with %2e%2e': `${UP_DIR_PREFIX}%2e%2e/%2e%2e/example-fleet-user/key.nr`,
  'is a listed path with a suffix appended': `${UP_A}/../../../../../example-fleet-user/key.nr`,
  'is a listed path with an extension appended': `${UP_A}.bak`,
  'is only a prefix of listed paths': UP_DIR_PREFIX,
};
// The FeeJuice class, shown by the current decision, ran at P_ADDR; the trace's path
// table carries two of its release's build paths and a relative stdlib path. The
// served facts resolve the class to the pinned release; the other contract they list
// positioned nothing.
const upReplay = (over = {}) => ({
  sourceLevel: false,
  contractRungs: [{ address: P_ADDR, rung: 2, positioned: 4 }, { address: OTHER_ADDR, rung: 3, positioned: 0 }],
  artifacts: [{ address: P_ADDR, contractClassId: P_CLS, resolved: true, origin: PINNED.class.origin },
    { address: OTHER_ADDR, contractClassId: OTHER_CLS, resolved: false, origin: null }],
  ...over,
});
const upFacts = (over = {}) => ({ chain: CHAIN, codeEdges: [{ address: P_ADDR, codeHash: P_CLS }], native: { replay: upReplay(over) } });
const upSpec = (over = {}) => ({
  paths: [{ path: OWN }, { path: UP_A }, { path: 'std/cmp.nr' }, { path: UP_B }],
  functions: ['<toplevel>', 'enqueued-call-0'],
  body: [{ call: 0 }, { step: 0, line: 1 }, { call: 1, address: P_ADDR }, { step: 1, line: 3 }, { step: 3, line: 4 },
    { return: true }, { return: true }],
  ...over,
});
const withPath2 = (p) => upSpec({ paths: [{ path: OWN }, { path: UP_A }, { path: p }, { path: UP_B }] });
const upServed = ({ spec = upSpec(), facts = upFacts(), withheld = false } = {}) => (t) => {
  generation(t.origin, '1');
  generation(t.live, '1');
  put(t.live, UP_FACTS, facts);
  if (withheld) withdraw(t.live, P_CLS); else admit(t.live, P_CLS);
  trace(t.live, spec);
};
const NOT_EXCUSED = 'is not excused here';
const ORPHAN_UP = 't/zz/zz/zzzzupstream00000000000000';

console.log('the upstream allow-list: the pinned release\'s own build paths, and nothing else (SEC-962)');
{
  // The committed file, read as the helper reads it.
  ok(ALLOW.format === 'blocktracer/private-path-allowlist@2', 'the allow-list states format blocktracer/private-path-allowlist@2');
  const comment = Array.isArray(ALLOW._comment) ? ALLOW._comment.join(' ') : '';
  ok(comment.includes('REVIEWED DATA FILE') && comment.includes('native.replay.artifacts[]')
    && comment.includes('contractClassId') && comment.includes('native.replay.contractRungs[]'),
  'the allow-list says every change to it is reviewed, and names the served fields it rests on');
  ok(createHash('sha256').update(readFileSync(ALLOWLIST)).digest('hex')
    === '6d0f36e60fcf19ba450cdf17570e287b51933f30102911b5068a935f3fb9237d',
  'the allow-list is the reviewed bytes (sha256 6d0f36e6…237d)');
}
// THE LIST IS EXACTLY THE PINNED ARTIFACT'S ABSOLUTE file_map PATHS, for every entry. Each
// release's tarball comes from its variable (RELEASE_TGZ_VARS: the flake's fixed-output
// fetch, which `nix develop` exports) and nowhere else: no cache, no registry, so this proof never touches the
// network. Its sha512 must equal the integrity the list cites, so no unverified byte is
// read. Without it this FAILS: the proof is never skipped.
function tarMember(tar, want) {
  let paxPath = null;
  for (let off = 0; off + 512 <= tar.length;) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const field = (a, b) => h.subarray(a, b).toString('latin1').replace(/\0.*$/s, '');
    const size = parseInt(field(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
      paxPath = m ? m[1] : null;
      continue;
    }
    const prefix = field(345, 500);
    const name = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    paxPath = null;
    if (name === want) return body;
  }
  return null;
}
// Which variable names each cited release's tarball. The flake fetches each by a
// fixed-output derivation and `nix develop` exports it; a release with no variable here
// fails the proof rather than skipping it.
const RELEASE_TGZ_VARS = {
  // The older name is still read, second, so a caller that sets only it keeps working.
  '@aztec/protocol-contracts@5.3.0-nightly.20260819': ['BT_PROTOCOL_CONTRACTS_53_TGZ', 'BT_UPSTREAM_ARTIFACT_TGZ'],
  '@aztec-labs/protocol-contracts@6.0.0': ['BT_AZTEC_LABS_PROTOCOL_CONTRACTS_600_TGZ'],
};
async function pinnedTarball(entry) {
  const want = entry.release.integrity;
  const verify = (b) => `sha512-${createHash('sha512').update(b).digest('base64')}` === want;
  const release = `${entry.release.package}@${entry.release.version}`;
  const vars = RELEASE_TGZ_VARS[release];
  if (!vars) throw new Error(`${entry.name}: no tarball variable is known for ${release}; add it to RELEASE_TGZ_VARS and the flake`);
  const name = vars.find((v) => process.env[v]);
  if (!name) {
    throw new Error(`$${vars[0]} is not set: it names the pinned release `
      + 'tarball, which the flake fetches by a fixed-output derivation and `nix develop` '
      + 'exports. Run this selftest inside `nix develop`.');
  }
  const path = process.env[name];
  assert.ok(existsSync(path), `$${name} names ${path}, which is not a file`);
  const b = readFileSync(path);
  assert.ok(verify(b), `$${name} (${path}) does not match the cited integrity`);
  return { bytes: b, from: `$${name}` };
}
const listedVersusArtifact = (artifact, listed) => {
  const abs = new Set(Object.values(artifact.file_map ?? {}).map((f) => f?.path)
    .filter((p) => typeof p === 'string' && p.startsWith('/')));
  return { extra: listed.filter((p) => !abs.has(p)), missing: [...abs].filter((p) => !listed.includes(p)), abs };
};
for (const e of ALLOW.entries) {
  const tgz = await pinnedTarball(e);
  const member = tarMember(gunzipSync(tgz.bytes), e.artifact);
  ok(member !== null, `${e.name}: the pinned release (read from ${tgz.from}, sha512 verified) holds ${e.artifact}`);
  const artifact = JSON.parse(member.toString('utf8'));
  const d = listedVersusArtifact(artifact, e.paths);
  ok(d.extra.length === 0, `${e.name}: every one of the ${e.paths.length} listed paths is a file_map path of the pinned artifact`);
  ok(d.missing.length === 0 && d.abs.size === e.paths.length,
    `${e.name}: the list is exactly the artifact's ${d.abs.size} absolute file_map paths (none missing, none extra)`);
  const withExtra = listedVersusArtifact(artifact, [...e.paths, `${UP_A}.bak`]);
  const withOneOut = listedVersusArtifact(artifact, e.paths.slice(1));
  ok(withExtra.extra.length === 1 && withOneOut.missing.length === 1,
    `${e.name}: CONTROL: an extra path and a left-out path are each reported`);
}
{
  // A missing or malformed list refuses the run, by name, with exit 2, as the pattern
  // file does: the helper, and the check through it.
  const t = scenario((x) => servedMarked(x));
  const bad = join(WORK, 'allowlists');
  mkdirSync(bad, { recursive: true });
  const variant = (name, body) => { const f = join(bad, name); writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body)); return f; };
  const withEntry = (over) => ({ ...ALLOW, entries: [{ ...PINNED, ...over }] });
  const helperWith = (file) => spawnSync(HELPER, ['--site', t.site, '--pointer-targets', t.live, '--chain', CHAIN,
    '--drops', join(HERE, 'source-display-drops.json'), '--private-path-patterns', PATTERNS,
    ...(file ? ['--private-path-allowlist', file] : [])], { encoding: 'utf8' });
  const cases = [
    ['without --private-path-allowlist', null, '--private-path-allowlist FILE is required'],
    ['a missing file', join(bad, 'absent.json'), 'cannot be read'],
    ['a file that is not JSON', variant('broken.json', '{"format": '), 'does not parse as JSON'],
    ['another format', variant('format.json', { ...ALLOW, format: 'x@1' }), 'states format'],
    ['the prefix format (@1)', variant('v1.json', { ...ALLOW, format: 'blocktracer/private-path-allowlist@1' }), 'states format'],
    ['no entries', variant('empty.json', { ...ALLOW, entries: [] }), 'lists no entries'],
    ['an entry listing prefixes', variant('prefixes.json', withEntry({ prefixes: [UP_DIR_PREFIX] })), 'exact paths only'],
    ['an entry with no paths', variant('nopaths.json', withEntry({ paths: [] })), 'lists no paths'],
    ...[['a relative path', 'home/aztec-dev/x.nr', 'is not absolute'],
      ['a directory', UP_DIR_PREFIX, 'ends in /'],
      ['a .. segment', `${UP_DIR_PREFIX}../x.nr`, '. or .. segment'],
      ['a . segment', `${UP_DIR_PREFIX}./x.nr`, '. or .. segment'],
      ['an empty segment', UP_A.replace('/noir-projects/', '//noir-projects/'), 'empty segment'],
      ['a backslash', `${UP_DIR_PREFIX}x\\y.nr`, 'backslash'],
      ['a percent sign', `${UP_DIR_PREFIX}%2e%2e/x.nr`, 'percent sign'],
      ['a control character', `${UP_DIR_PREFIX}x\ny.nr`, 'control character'],
    ].map(([what, path, needle]) => [`${what} listed`, variant(`bad-${what.replace(/\W+/g, '-')}.json`,
      withEntry({ paths: [...PINNED.paths, path] })), needle]),
    ['a repeated path', variant('repeat.json', withEntry({ paths: [...PINNED.paths, UP_A] })), 'repeats the path'],
    ['a release without a sha512 integrity', variant('nointegrity.json',
      withEntry({ release: { ...PINNED.release, integrity: 'sha1-abc' } })), 'sha512 integrity'],
    ['a class id that is not 0x and 64 lower-case hex digits', variant('noclass.json',
      withEntry({ class: { ...PINNED.class, contractClassId: P_CLS.toUpperCase() } })), 'contractClassId'],
  ];
  for (const [what, file, needle] of cases) {
    const r = helperWith(file);
    ok(r.status === 2 && r.stderr.includes(needle) && (file === null || r.stderr.includes('the run is refused')),
      `the helper refuses ${what}, by name, with exit 2`);
  }
  ok(helperWith(ALLOWLIST).status === 0, 'CONTROL: the helper runs over the committed list');
  ok((await run(t, ['--private-path-allowlist', join(bad, 'absent.json')])).code === 2,
    'the check refuses to run, with exit 2, when the allow-list is missing');
}

console.log('the upstream allow-list over real containers and served facts (SEC-962)');
const UP_ARMS = [
  { name: 'an upstream path in a value', build: upServed({ spec: upSpec({ body: [{ call: 0 }, { call: 1, address: P_ADDR },
    { step: 1, line: 3, values: [{ name: 'opcode', value: { string: UP_A } }] }, { return: true }, { return: true }] }) }),
  needle: `[private-path] ${TRACE}/trace.ct: values: 1 private-path-shaped text(s), first: record` },
  { name: 'an upstream path in an I/O event', build: upServed({ spec: upSpec({ body: [{ call: 0 }, { call: 1, address: P_ADDR },
    { step: 1, line: 3 }, { event: `opened ${UP_B}` }, { return: true }, { return: true }] }) }),
  needle: `[private-path] ${TRACE}/trace.ct: events: 1 private-path-shaped text(s)` },
  { name: 'an upstream path in a call argument', build: upServed({ spec: upSpec({ body: [{ call: 0 },
    { call: 1, address: P_ADDR, args: [{ name: 'src', value: { string: UP_A } }] }, { step: 1, line: 3 }, { return: true },
    { return: true }] }) }),
  needle: `[private-path] ${TRACE}/trace.ct: values: 1 private-path-shaped text(s), first: call 1, argument` },
  ...Object.keys(HOST_PATHS).map((p) => ({ name: `a host path (${p}) in the path table`, build: upServed({ spec: withPath2(HOST_PATHS[p]) }),
    needle: `[private-path] ${TRACE}/trace.ct: paths: 1 private-path-shaped text(s), first: path 2 (pattern ${p})` })),
  ...Object.entries(NEAR).map(([k, p]) => ({ name: `a path that ${k} a listed path, in the path table`, build: upServed({ spec: withPath2(p) }),
    needle: `[private-path] ${TRACE}/trace.ct: paths: 1 private-path-shaped text(s), first: path 2` })),
  ...Object.entries(ESCAPES).map(([k, p]) => ({ name: `a path that ${k}, in the path table`, build: upServed({ spec: withPath2(p) }),
    needle: `[private-path] ${TRACE}/trace.ct: paths: 1 private-path-shaped text(s), first: path 2` })),
  // native.replay.artifacts[] and contractRungs[] are judged whole (every rung, no duplicates: X2).
  { name: 'a contract missing from artifacts[] positioned steps', build: upServed({ facts: upFacts({ contractRungs: [
    { address: P_ADDR, positioned: 4 }, { address: OTHER_ADDR, positioned: 0 }, { address: '0x77', positioned: 3 }] }) }),
  needle: 'does not state positioned: 0 for a contract that is not in native.replay.artifacts[]' },
  { name: 'two artifacts[] entries for one address', build: upServed({ facts: upFacts({
    artifacts: [{ address: P_ADDR, contractClassId: OTHER_CLS, resolved: false, origin: null },
      { address: P_ADDR, contractClassId: P_CLS, resolved: true, origin: PINNED.class.origin }],
    contractRungs: [{ address: P_ADDR, positioned: 4 }] }) }),
  needle: 'native.replay.artifacts[0] and [1] name one address' },
  { name: 'two artifacts[] entries for one class', build: upServed({ facts: upFacts({
    artifacts: [{ address: P_ADDR, contractClassId: P_CLS, resolved: true, origin: PINNED.class.origin },
      { address: '0x04', contractClassId: P_CLS, resolved: true, origin: PINNED.class.origin }],
    contractRungs: [{ address: P_ADDR, positioned: 4 }, { address: '0x04', positioned: 4 }] }) }),
  needle: 'native.replay.artifacts[0] and [1] name one contractClassId' },
  { name: 'two contractRungs[] entries for one address', build: upServed({ facts: upFacts({ contractRungs: [
    { address: P_ADDR, positioned: 4 }, { address: P_ADDR, positioned: 4 }, { address: OTHER_ADDR, positioned: 0 }] }) }),
  needle: 'native.replay.contractRungs[0] and [1] name one address' },
  { name: 'the facts field absent (no native.replay.artifacts)', build: upServed({ facts: upFacts({ artifacts: undefined }) }), needle: NOT_EXCUSED },
  { name: 'the facts name a different class', build: upServed({ facts: upFacts({ artifacts: [
    { address: P_ADDR, contractClassId: OTHER_CLS, resolved: true, origin: PINNED.class.origin }] }) }), needle: NOT_EXCUSED },
  { name: 'the facts name the class unresolved', build: upServed({ facts: upFacts({ artifacts: [
    { address: P_ADDR, contractClassId: P_CLS, resolved: false, origin: null }] }) }), needle: NOT_EXCUSED },
  { name: 'the facts resolve the class to another origin', build: upServed({ facts: upFacts({ artifacts: [
    { address: P_ADDR, contractClassId: P_CLS, resolved: true, origin: 'npm:example-user-package@1.0.0 Example' }] }) }),
  needle: NOT_EXCUSED },
  { name: 'the class id upper-cased in the facts', build: upServed({ facts: upFacts({ artifacts: [
    { address: P_ADDR, contractClassId: P_CLS.toUpperCase(), resolved: true, origin: PINNED.class.origin }] }) }), needle: NOT_EXCUSED },
  { name: 'a user class beside it positioned steps', build: upServed({ facts: upFacts({ contractRungs: [
    { address: P_ADDR, positioned: 4 }, { address: OTHER_ADDR, positioned: 7 }] }) }), needle: NOT_EXCUSED },
  { name: 'a user class beside it with no contractRungs', build: upServed({ facts: upFacts({ contractRungs: undefined }) }), needle: NOT_EXCUSED },
  // The series' own condition: an allow-listed path never overrides a withheld decision.
  { name: 'the current decision withholds the pinned class', build: upServed({ withheld: true }),
    needle: `the current decision withholds class ${P_CLS}` },
  { name: 'no served facts for the trace', build: (t) => { upServed()(t); rmSync(join(t.live, UP_FACTS)); },
    needle: 'cannot be read, so its classes cannot be judged' },
  { name: 'facts that do not parse', build: (t) => { upServed()(t); put(t.live, UP_FACTS, '{"native": '); },
    needle: 'cannot be read, so its classes cannot be judged' },
  { name: 'a listed path with a suffix in the path table\'s bytes, outside every entry',
    build: upServed({ spec: upSpec({ pathsDatSuffix: `${UP_A}/../../example-fleet-user/x` }) }),
    needle: `[private-path] ${TRACE}/trace.ct: paths.dat: stored bytes hold a private-path-shaped text (pattern home-linux)` },
  { name: 'the upstream container where no manifest names it',
    build: (t) => { upServed()(t); writeContainer(join(t.live, ORPHAN_UP, 'trace.ct'), upSpec()); },
    needle: `[private-path] ${ORPHAN_UP}/trace.ct: paths: path 1 is an allow-listed upstream path (pattern home-linux); `
      + 'the allow-listed upstream path (aztec-protocol-contracts-fee-juice) is not excused here: no manifest names this container' },
];
await arms(UP_ARMS);
await passes('the pinned class shown, its facts resolving it, its two build paths in the path table',
  upServed(), (r) => excusedOf(r) >= 2);
await passes('every listed path, in a resolved FeeJuice path table',
  upServed({ spec: upSpec({ paths: [{ path: OWN }, ...PINNED.paths.map((p) => ({ path: p }))] }) }),
  (r) => excusedOf(r) >= PINNED.paths.length);
await passes('a contract absent from artifacts[] with positioned: 0', upServed({ facts: upFacts({ contractRungs: [
  { address: P_ADDR, positioned: 4 }, { address: OTHER_ADDR, positioned: 0 }, { address: '0x77', positioned: 0 }] }) }));
{
  // The excuse is PER PATH: in one path table, the listed paths are excused and the
  // host path beside them is still the finding, the only one.
  const r = await run(scenario(upServed({ spec: withPath2(HOST_PATHS['home-linux']) })));
  ok(failsWith(r, 'paths: 1 private-path-shaped text(s), first: path 2 (pattern home-linux)')
    && !r.text.includes('path 1 is an allow-listed') && !r.text.includes('path 3 is an allow-listed')
    && !r.text.includes('example-fleet-user'),
  'a listed path and a host path in one path table: only the host path fails, and the finding does not repeat it');
}
const UP_MUTANTS = [
  { name: 'the allow-list applied everywhere, not only in the path table',
    edits: [[CS, '    for t in texts:\n      let shape = memo.shapeOf(t.text, patterns)',
      '    for t in texts:\n      let shape = (if allow.allowEntryFor(t.text).len > 0: "" else: memo.shapeOf(t.text, patterns))']],
    arms: ['an upstream path in a value', 'an upstream path in a call argument'] },
  { name: 'prefix matching restored',
    edits: [[UP, '    if text in e.paths: result.add e.name',
      '    if text.startsWith("/home/aztec-dev/aztec-packages/") or text.startsWith("/home/aztec-dev/nargo/"): result.add e.name']],
    arms: Object.keys(ESCAPES).map((k) => `a path that ${k}, in the path table`) },
  { name: 'the served-facts condition dropped',
    edits: [[HS, 'let why = (if unkeyedWhy.len > 0: unkeyedWhy else: excuseWhyNot(chain, manifest, names))',
      'let why = (if unkeyedWhy.len > 0: unkeyedWhy else: "")']],
    arms: ['the facts name a different class', 'the facts name the class unresolved', 'the facts field absent (no native.replay.artifacts)',
      'a user class beside it positioned steps', 'the current decision withholds the pinned class'] },
  { name: 'only artifacts[] rungs judged',
    edits: [[UP, '    if pos == nil or pos.kind != JInt or pos.getInt != 0:', '    if i >= 0 and (pos == nil or pos.kind != JInt or pos.getInt != 0):']],
    arms: ['a contract missing from artifacts[] positioned steps'] },
  { name: 'every copy of an excusable text removed from the path table\'s bytes',
    edits: [[CS, "          for k in a ..< b: rest[k] = '\\0'", '          rest = rest.replace(run[a ..< b], "\\0")']],
    arms: ['a listed path with a suffix in the path table\'s bytes, outside every entry'] },
  { name: 'duplicates not refused',
    edits: [[UP, '    if ak in byAddr:', '    if false:'], [UP, '      if ck in byClass:', '      if false:'], [UP, '    if rk in rungAt:', '    if false:']],
    arms: ['two artifacts[] entries for one address', 'two artifacts[] entries for one class', 'two contractRungs[] entries for one address'] },
  { name: 'the current decision not consulted',
    edits: [[HS, '    if a.admitted: return ""', '    if true: return ""']],
    arms: ['the current decision withholds the pinned class'] },
];
for (const m of UP_MUTANTS) await mutantLoses(m, UP_ARMS);

// ── SHARED PATHS: two artifacts of one release, one path, either entry ─────────────
// The 6.0.0 FeeJuice and ContractInstanceRegistry artifacts share build paths. A text
// both entries list is excused by EITHER, in a container whose facts resolve THAT
// entry's class; a text only an unresolved class's entry lists stays a finding.
console.log('shared upstream paths: any listing entry whose class the facts resolve, and no other');
const E600 = ALLOW.entries.filter((e) => e.release.package === '@aztec-labs/protocol-contracts' && e.release.version === '6.0.0');
const FJ6 = E600.find((e) => e.artifact.endsWith('/FeeJuice.json'));
const CIR6 = E600.find((e) => e.artifact.endsWith('/ContractInstanceRegistry.json'));
assert.ok(FJ6 && CIR6, 'the allow-list lists the 6.0.0 FeeJuice and ContractInstanceRegistry artifacts');
const SHARED = FJ6.paths.find((x) => CIR6.paths.includes(x) && x.includes('/noir-projects/'));
const FJ6_ONLY = FJ6.paths.find((x) => !CIR6.paths.includes(x) && x.endsWith('/fee_juice_contract/src/main.nr'));
const CIR6_ONLY = CIR6.paths.find((x) => !FJ6.paths.includes(x) && x.endsWith('/contract_instance_registry_contract/src/main.nr'));
assert.ok(SHARED && FJ6_ONLY && CIR6_ONLY, 'the two 6.0.0 entries share a path and each lists one of its own');
ok(ALLOW.entries.indexOf(FJ6) < ALLOW.entries.indexOf(CIR6),
  'the FeeJuice entry comes first, so a first-match lookup would name it for the shared path');
const S_ADDR = `0x${'0'.repeat(63)}2`;
const s6Facts = (cls, origin) => ({ chain: CHAIN, codeEdges: [{ address: S_ADDR, codeHash: cls }], native: { replay: {
  sourceLevel: false,
  contractRungs: [{ address: S_ADDR, rung: 2, positioned: 4 }, { address: OTHER_ADDR, rung: 3, positioned: 0 }],
  artifacts: [{ address: S_ADDR, contractClassId: cls, resolved: true, origin },
    { address: OTHER_ADDR, contractClassId: OTHER_CLS, resolved: false, origin: null }] } } });
const s6Served = (cls, origin, a, b) => (t) => {
  generation(t.origin, '1');
  generation(t.live, '1');
  put(t.live, UP_FACTS, s6Facts(cls, origin));
  admit(t.live, cls);
  trace(t.live, upSpec({ paths: [{ path: OWN }, { path: a }, { path: 'std/cmp.nr' }, { path: b }],
    body: [{ call: 0 }, { step: 0, line: 1 }, { call: 1, address: S_ADDR }, { step: 1, line: 3 }, { step: 3, line: 4 },
      { return: true }, { return: true }] }));
};
const VIA_SECOND = s6Served(CIR6.class.contractClassId, CIR6.class.origin, SHARED, CIR6_ONLY);
await passes('a path both 6.0.0 entries list, excused through the SECOND (its class resolved), beside that entry\'s own path',
  VIA_SECOND, (r) => excusedOf(r) >= 2);
await passes('the same shared path excused through the FIRST, in a FeeJuice transaction',
  s6Served(FJ6.class.contractClassId, FJ6.class.origin, SHARED, FJ6_ONLY), (r) => excusedOf(r) >= 2);
await arms([
  { name: 'a path ONLY the FeeJuice entry lists, in a ContractInstanceRegistry transaction',
    build: s6Served(CIR6.class.contractClassId, CIR6.class.origin, SHARED, FJ6_ONLY),
    needle: `paths: path 3 is an allow-listed upstream path (pattern home-linux); the allow-listed upstream path (${FJ6.name}) ${NOT_EXCUSED}` },
]);
{
  // A transaction whose facts resolve NEITHER class: every listed path is a finding.
  const r = await run(scenario(s6Served(OTHER_CLS, 'npm:example-user-package@1.0.0 Example', SHARED, CIR6_ONLY)));
  const notExcused = (r.text.match(/is an allow-listed upstream path \(pattern home-linux\); the allow-listed upstream path \([^)]*\) is not excused here/g) ?? []).length;
  ok(r.code === 1 && notExcused === 2 && excusedOf(r) === 0,
    'a transaction whose facts resolve neither 6.0.0 class: both listed paths FAIL, none is excused');
}
{
  // MUTANT: only the FIRST listing entry is considered. The shared path then rests on
  // the FeeJuice entry, whose class this ContractInstanceRegistry transaction does not
  // resolve, so the control above goes red.
  const bin = buildMutant('first listing entry only', [[UP, '    if text in e.paths: result.add e.name',
    '    if text in e.paths and result.len == 0: result.add e.name']]);
  const r = await run(scenario(VIA_SECOND), [], { helper: bin, cache: join(WORK, 'cache-mutant') });
  ok(r.code === 1 && r.text.includes(`(${FJ6.name}) ${NOT_EXCUSED}`),
    'mutation "first listing entry only": the shared path through the second entry is NOT excused (the control goes red)');
  ok(sourcesDigest() === SOURCES_DIGEST, 'mutation "first listing entry only": the sources and data files are unchanged (sha256)');
}

// ── A withheld execution shows no source (S2, X3, X4, L1, N2, N3) ────────────────
console.log('a transaction whose facts withhold its source shows none (SEC-962)');
const W_TX = `0x${'ef'.repeat(32)}`;
const W_AVM = `/aztec/${W_TX}.avm`;
const W_ADDR = `0x${hex('address-w')}`;
const W_CLS = `0x${'56'.repeat(32)}`;
const W_DIR = `t/wh/ld/whld${hex('withheld-trace', 22)}`;
const W_FACTS = `d/${CHAIN}/tx/${W_TX.slice(2, 6)}/${W_TX}.json`;
const W_PTR = `src/${CHAIN}/${W_CLS}/current.json`;
const W_BUNDLE_HASH = '0123456789abcdef0123456789abcdef01234567';
const W_BUNDLE_ID = `sha1:${W_BUNDLE_HASH}`;
const W_BUNDLE = `src/${CHAIN}/${W_CLS}/${W_BUNDLE_HASH}.json`;
const wFacts = (replayOver = {}, artOver = {}) => ({ chain: CHAIN, codeEdges: [{ address: W_ADDR, codeHash: W_CLS }],
  native: { replay: {
    sourceWithheld: true,
    sourceLevel: false,
    contractRungs: [{ address: W_ADDR, rung: 3, positioned: 0 }],
    artifacts: [{ address: W_ADDR, contractClassId: W_CLS, resolved: true, origin: 'npm:example-package@1.0.0 Example',
      bindingRefusal: 'debug-conflict', ...artOver }],
    ...replayOver,
  } } });
const wManifest = (over = {}) => ({ schema: 1, chain: CHAIN, tx: W_TX, container: { file: 'trace.ct' },
  sourceBundles: {}, execution: { steps: 3, sourceLevel: false }, ...over });
const wSpec = (over = {}) => ({
  paths: [{ path: W_AVM }], functions: ['<toplevel>', 'enqueued-call-0', 'context2'],
  body: [{ call: 0 }, { call: 1, address: W_ADDR }, { step: 0, line: 0 }, { call: 2, address: W_ADDR }, { step: 0, line: 0 },
    { return: true }, { return: true }, { return: true }],
  ...over,
});
const wFrame = (over = {}) => ({ name: 'enqueued-call-0', depth: 1, step: 0, path: null, line: null, args: [],
  contractAddress: W_ADDR, ...over });
const wCalltrace = (frames = [wFrame()]) => ({ schema: 'avm-call-frames/3', tx: W_TX, callsOpened: 1, frames: frames.length + 1,
  steps: 2, foldRules: [], frame: [{ name: '<toplevel>', depth: 0, step: 0, path: null, line: null, args: [], contractAddress: null },
    ...frames] });
const wInstructions = (over = {}) => ({ schema: 'avm-instructions/2', tx: W_TX, isa: 'aztec-avm', path: W_AVM, steps: 2,
  counters: 2, pc: [0, 5], op: [1, 2], ...over });
/**
 * The trees with, beside the ordinary served trace, a transaction whose facts
 * withhold its source, served with nothing that shows source: its trace's manifest
 * names no bundle and claims no source level, its positions position nothing, its
 * call trace and listing place nothing in source, and the refused class is withdrawn.
 * `over` replaces one object (by name) or adds others; `tree` is where they are put.
 */
const wServed = (over = {}, tree = 'site') => (t) => {
  servedMarked(t);
  // The served generation states the transaction's sourceWithheld, as every generation
  // of a judged chain does: null, since its classes are pinned and only its facts refuse
  // a binding. So these arms judge the facts' rule alone.
  for (const d of [t.live, t.origin]) {
    put(d, `d/${CHAIN}/g/1/txstate/${W_TX.slice(2, 6)}/${W_TX}.json`, { canonical: true, sourceWithheld: null });
  }
  const dir = t[tree];
  const objs = {
    facts: [W_FACTS, wFacts()], manifest: [`${W_DIR}/manifest.json`, wManifest()],
    positions: [`${W_DIR}/positions.json`, { schema: 'avm-source-positions/1', tx: W_TX, steps: 3, positioned: 0, paths: [] }],
    calltrace: [`${W_DIR}/calltrace.json`, wCalltrace()], instructions: [`${W_DIR}/instructions.json`, wInstructions()],
    pointer: [W_PTR, { chain: CHAIN, codeHash: W_CLS, withheld: true }],
  };
  for (const [k, [rel, body]] of Object.entries(objs)) {
    const b = k in over ? over[k] : body;
    if (b !== null) put(dir, rel, b);
  }
  if (over.spec !== null) writeContainer(join(dir, W_DIR, 'trace.ct'), over.spec ?? wSpec());
  for (const [rel, body] of over.extra ?? []) {
    if (typeof body === 'object' && body && body.container) writeContainer(join(dir, rel), body.container);
    else put(dir, rel, body);
  }
};
const W_ARMS = [
  { name: 'the trace manifest names a source bundle', build: wServed({ manifest: wManifest({ sourceBundles: { [W_CLS]: W_BUNDLE_ID } }) }),
    needle: `[executed-class] ${W_DIR}/manifest.json: names 1 source bundle(s)` },
  { name: 'positions served', build: wServed({ positions: { schema: 'avm-source-positions/1', tx: W_TX, steps: 3, positioned: 2,
    paths: ['contracts/example/src/main.nr'] } }), needle: `[executed-class] ${W_DIR}/positions.json: serves source positions` },
  { name: 'a positions.json that does not parse', build: wServed({ positions: '{"positioned": ' }),
    needle: `[executed-class] ${W_DIR}/positions.json: serves source positions` },
  { name: 'the manifest claims source level', build: wServed({ manifest: wManifest({ execution: { steps: 3, sourceLevel: true } }) }),
    needle: `[executed-class] ${W_DIR}/manifest.json: claims execution.sourceLevel` },
  { name: 'the facts claim source level', build: wServed({ facts: wFacts({ sourceLevel: true }) }),
    needle: `[executed-class] ${W_FACTS}: claims native.replay.sourceLevel` },
  { name: 'a named bundle carries debug_symbols', build: wServed({ manifest: wManifest({ sourceBundles: { [W_CLS]: W_BUNDLE_ID } }),
    extra: [[W_BUNDLE, { schema: 1, codeHash: W_CLS, sources: [], debug: { debug_symbols: 'x' } }]] }),
  needle: `[executed-class] ${W_BUNDLE}: carries debug.debug_symbols` },
  { name: 'the manifest carries file_map', build: wServed({ manifest: wManifest({ debug: { file_map: { 0: { path: 'src/main.nr' } } } }) }),
    needle: `[executed-class] ${W_DIR}/manifest.json: carries debug.file_map` },
  { name: 'the refused class\'s pointer names a bundle', build: wServed({ pointer: { chain: CHAIN, codeHash: W_CLS,
    sourceBundleId: W_BUNDLE_ID, bundle: W_BUNDLE } }),
  needle: `[executed-class] ${W_PTR}: names a source bundle for a class whose binding the transaction refuses` },
  { name: 'a bindingRefusal without sourceWithheld', build: wServed({ facts: wFacts({ sourceWithheld: undefined }) }),
    needle: 'bindingRefusal is set and native.replay.sourceWithheld is not' },
  { name: 'sourceWithheld alone, with a bundle named', build: wServed({ facts: wFacts({}, { bindingRefusal: null }),
    manifest: wManifest({ sourceBundles: { [W_CLS]: W_BUNDLE_ID } }) }),
  needle: 'names 1 source bundle(s) for a transaction whose facts withhold source (native.replay.sourceWithheld is set)' },
  { name: 'facts that do not parse', build: wServed({ facts: '{"native": {"replay": ' }),
    needle: `[executed-class] ${W_FACTS}: does not parse as a JSON object` },
  { name: 'the same in the LIVE copy', build: wServed({ manifest: wManifest({ sourceBundles: { [W_CLS]: W_BUNDLE_ID } }) }, 'live'),
    needle: `[executed-class] ${W_DIR}/manifest.json: names 1 source bundle(s)` },
  // The trace's OWN container, as decoded, and its call trace and instruction listing.
  ...[[wSpec({ paths: [{ path: W_AVM }, { path: 'contracts/example/src/main.nr' }] }), 'a source path in the path table',
    'its path table holds 1 source path(s)'],
  [wSpec({ paths: [{ path: `/aztec/0x${'12'.repeat(32)}.avm` }] }), 'another transaction\'s instruction path in the path table',
    'its path table holds 1 source path(s)'],
  [wSpec({ functions: ['<toplevel>', 'enqueued-call-0', 'Example::transfer'] }), 'a source-level function name',
    'its function table holds 1 source-level function name(s)'],
  [wSpec({ sourceViews: [{ path: 0, text: 'fn transfer(to: Field) { }' }] }), 'a source view', 'it carries 1 source view(s)'],
  ].map(([spec, what, needle]) => ({ name: `the trace's container carries ${what}`, build: wServed({ spec }),
    needle: `[executed-class] ${W_DIR}/trace.ct: ${needle}` })),
  { name: 'a call-trace frame placed in source', build: wServed({ calltrace: wCalltrace([wFrame({ path: 'contracts/example/src/main.nr', line: 7 })]) }),
    needle: `[executed-class] ${W_DIR}/calltrace.json: places 2 item(s) in source` },
  { name: 'a call-trace frame with a source-level name', build: wServed({ calltrace: wCalltrace([wFrame({ name: 'Example::transfer' })]) }),
    needle: `[executed-class] ${W_DIR}/calltrace.json: holds 1 frame(s) with a source-level function name` },
  { name: 'a call trace that does not parse', build: wServed({ calltrace: '{"frame": [' }),
    needle: `[executed-class] ${W_DIR}/calltrace.json: does not parse as a JSON object` },
  { name: 'an instruction listing naming a source path', build: wServed({ instructions: wInstructions({ path: 'contracts/example/src/main.nr' }) }),
    needle: `[executed-class] ${W_DIR}/instructions.json: names a path other than the transaction's own instruction path` },
  { name: 'an instruction listing carrying source lines', build: wServed({ instructions: wInstructions({ line: [3, 4] }) }),
    needle: `[executed-class] ${W_DIR}/instructions.json: places 1 item(s) in source (line)` },
  { name: 'a trace manifest spelling the tx in upper case', build: wServed({ manifest: wManifest({
    tx: `0x${W_TX.slice(2).toUpperCase()}`, sourceBundles: { [W_CLS]: W_BUNDLE_ID } }) }),
  needle: `[executed-class] ${W_DIR}/manifest.json: names 1 source bundle(s)` },
  // The facts name no source path, and every container in the trace directory is judged.
  { name: 'the withheld facts name a relative source path', build: wServed({ facts: wFacts({}, { sources: ['contracts/secret/src/main.nr'] }) }),
    needle: `[executed-class] ${W_FACTS}: names 1 source path(s) in native.replay.artifacts[0].sources` },
  { name: 'a container the manifest does not name shows source', build: wServed({ extra: [[`${W_DIR}/extra.ct`,
    { container: wSpec({ paths: [{ path: W_AVM }, { path: 'contracts/example/src/main.nr' }] }) }]] }),
  needle: `[executed-class] ${W_DIR}/extra.ct: its path table holds 1 source path(s)` },
  { name: 'a container in a subdirectory of the trace shows source', build: wServed({ extra: [[`${W_DIR}/sub/x.ct`,
    { container: wSpec({ functions: ['<toplevel>', 'enqueued-call-0', 'Example::transfer'] }) }]] }),
  needle: `[executed-class] ${W_DIR}/sub/x.ct: its function table holds 1 source-level function name(s)` },
  { name: 'a container the manifest does not name does not decode', build: wServed({ extra: [[`${W_DIR}/extra.ct`, 'not a container']] }),
    needle: `[executed-class] ${W_DIR}/extra.ct: was not decoded` },
];
await arms(W_ARMS);
await passes('the withheld transaction serving no source', wServed(), (r) => !r.text.includes('[executed-class]'));
await passes('empty sources in the withheld facts', wServed({ facts: wFacts({}, { sources: [] }) }));
for (const [what, replay, art] of [
  ['absent', { sourceWithheld: undefined, sourceLevel: true }, { bindingRefusal: undefined }],
  ['false / null', { sourceWithheld: false, sourceLevel: true }, { bindingRefusal: null }],
]) {
  // The same objects served for a transaction whose facts do NOT withhold, with its
  // class admitted: the arms above fail on the fields, not on the objects.
  await passes(`the withholding fields ${what}, with source shown`, (t) => {
    wServed({ facts: wFacts(replay, art), pointer: null })(t);
    const id = admit(t.site, W_CLS);
    put(t.site, `${W_DIR}/manifest.json`, wManifest({ sourceBundles: { [W_CLS]: id }, execution: { steps: 3, sourceLevel: true } }));
    put(t.site, `${W_DIR}/positions.json`, { schema: 'avm-source-positions/1', tx: W_TX, steps: 3, positioned: 2, paths: ['src/main.nr'] });
  }, (r) => !r.text.includes('[executed-class]'));
}
const W_ALL = W_ARMS.map((a) => a.name);
const W_MUTANTS = [
  { name: 'the withheld-execution check removed', edits: [[HS, '  executedClassFindings()\n', '  discard\n']], arms: W_ALL },
  { name: 'agreement rule removed', edits: [[STR, '  if not w.withheld:\n    result.add (factsRel, "native.replay.artifacts[', '  if false:\n    result.add (factsRel, "native.replay.artifacts[']],
    arms: ['a bindingRefusal without sourceWithheld'] },
  { name: 'the withheld trace\'s own container and sidecars not judged',
    edits: [[HS, '            judgeContainer(named, c{"encoding"}.getStr(""))', '            discard'],
      [STR, '  for side in ["calltrace.json", "instructions.json"]:', '  for side in newSeq[string]():']],
    arms: W_ARMS.filter((a) => /trace's container carries|call-trace|call trace|instruction listing/.test(a.name)).map((a) => a.name) },
  { name: 'the tx compared as spelled',
    edits: [[HS, 'tracesOf.mgetOrPut(chain & "\\0" & (if k.ok: k.key else: m{"tx"}.getStr), @[])', 'tracesOf.mgetOrPut(chain & "\\0" & m{"tx"}.getStr, @[])']],
    arms: ['a trace manifest spelling the tx in upper case'] },
  { name: 'the withheld facts\' sources not judged',
    edits: [[STR, '      if n > 0:\n        result.add (factsRel, "names "', '      if false:\n        result.add (factsRel, "names "']],
    arms: ['the withheld facts name a relative source path'] },
  { name: 'only the named container judged',
    edits: [[HS, '        for crel in containersOfDir.getOrDefault(dir):', '        for crel in newSeq[string]():']],
    arms: ['a container the manifest does not name shows source', 'a container in a subdirectory of the trace shows source',
      'a container the manifest does not name does not decode'] },
];
for (const m of W_MUTANTS) await mutantLoses(m, W_ARMS);

// ── Every trace is tied to a chain and a tx; every facts object is where it is keyed ──
console.log('every trace names its chain, tx and container; facts sit where their tx is keyed (SEC-962)');
const L_ARMS = [
  { name: 'a trace manifest that states no tx', build: wServed({ manifest: wManifest({ tx: undefined }) }),
    needle: `[trace-manifest] ${W_DIR}/manifest.json: states no tx` },
  { name: 'a trace manifest that states no chain', build: wServed({ manifest: wManifest({ chain: undefined }) }),
    needle: `[trace-manifest] ${W_DIR}/manifest.json: states no chain` },
  { name: 'a trace directory with no manifest', build: wServed({ manifest: null }),
    needle: `[trace-manifest] ${W_DIR}/manifest.json: is missing` },
  { name: 'a trace manifest whose tx is malformed', build: wServed({ manifest: wManifest({ tx: '0xnot-a-hex-id' }) }),
    needle: `[trace-manifest] ${W_DIR}/manifest.json: its chain and tx cannot be keyed` },
  { name: 'a trace manifest naming a chain no registry lists', build: wServed({ manifest: wManifest({ chain: 'chain-zz' }) }),
    needle: `[trace-manifest] ${W_DIR}/manifest.json: its chain and tx cannot be keyed (no client registry lists the chain` },
  { name: 'a trace manifest whose tx holds a path separator', build: wServed({ manifest: wManifest({ tx: `${W_TX.slice(0, 10)}/${W_TX.slice(10)}` }) }),
    needle: `[trace-manifest] ${W_DIR}/manifest.json: its chain and tx cannot be keyed` },
  { name: 'a trace manifest that names no container', build: wServed({ manifest: wManifest({ container: undefined }) }),
    needle: `[trace-manifest] ${W_DIR}/manifest.json: names no container object` },
  // A manifest naming a container its directory lacks fails for EVERY trace, not only
  // a withheld one: the deploy would serve a trace whose bytes are not there.
  { name: 'a trace manifest naming a container its directory lacks', build: (t) => {
    servedMarked(t);
    put(t.live, `${TRACE}/manifest.json`, { schema: 1, chain: CHAIN, tx: TX, sourceBundles: {}, container: { file: 'missing.ct' } });
  }, needle: `[trace-manifest] ${TRACE}/manifest.json: names the container missing.ct, which the trace directory does not hold` },
  { name: 'a trace manifest whose trace.ct is gone from the LIVE copy', build: (t) => { servedMarked(t); rmSync(join(t.live, TRACE, 'trace.ct')); },
    needle: `[trace-manifest] ${TRACE}/manifest.json: names the container trace.ct, which the trace directory does not hold` },
  { name: 'a trace manifest of another, unregistered chain naming a container its directory lacks', build: (t) => {
    servedMarked(t);
    put(t.live, `${W_DIR}/manifest.json`, wManifest({ chain: 'chain-zz', container: { file: 'missing.ct' } }));
  }, needle: `[trace-manifest] ${W_DIR}/manifest.json: names the container missing.ct, which the trace directory does not hold` },
  { name: 'transaction facts in the wrong shard', build: wServed({ facts: null, extra: [[`d/${CHAIN}/tx/0000/${W_TX}.json`, wFacts()]] }),
    needle: `[tx-facts] d/${CHAIN}/tx/0000/${W_TX}.json: sits in shard 0000, and its tx derives shard ${W_TX.slice(2, 6)}` },
  { name: 'transaction facts not named by the key form', build: wServed({ facts: null,
    extra: [[`d/${CHAIN}/tx/${W_TX.slice(2, 6)}/0x${W_TX.slice(2).toUpperCase()}.json`, wFacts()]] }),
  needle: 'is not named by the tx\'s key form' },
  { name: 'transaction facts of a chain no registry lists', build: wServed({ extra: [[`d/chain-zz/tx/${W_TX.slice(2, 6)}/${W_TX}.json`, wFacts()]] }),
    needle: `[tx-facts] d/chain-zz/tx/${W_TX.slice(2, 6)}/${W_TX}.json: where it belongs cannot be derived` },
];
await arms(L_ARMS);
await mutantLoses({ name: 'trace manifests not judged', edits: [[HS, '  traceManifestFindings()\n', '  discard\n']],
  arms: ['a trace manifest that states no tx', 'a trace directory with no manifest', 'a trace manifest that names no container',
    'a trace manifest whose tx is malformed'] }, L_ARMS);
await mutantLoses({ name: 'trace keys not required', edits: [[SFR,
  '  if not k.ok:\n    result.add (chain, at, "its chain and tx cannot be keyed (" & k.why &',
  '  if false:\n    result.add (chain, at, "its chain and tx cannot be keyed (" & k.why &']],
arms: ['a trace manifest whose tx is malformed', 'a trace manifest naming a chain no registry lists',
  'a trace manifest whose tx holds a path separator'] }, L_ARMS);
await mutantLoses({ name: 'a missing named container not required', edits: [[SFR,
  '    elif not held(dir / cfile):\n', '    elif false:\n']],
arms: ['a trace manifest naming a container its directory lacks', 'a trace manifest whose trace.ct is gone from the LIVE copy',
  'a trace manifest of another, unregistered chain naming a container its directory lacks'] }, L_ARMS);
await mutantLoses({ name: 'facts layout not judged', edits: [[HS, '  txFactsLayoutFindings()\n', '  discard\n']],
  arms: ['transaction facts in the wrong shard', 'transaction facts not named by the key form',
    'transaction facts of a chain no registry lists'] }, L_ARMS);

// ── No private path in the served facts (X4) ──────────────────────────────────
console.log('every string of every served facts object is matched against the patterns (SEC-962)');
const F_ARMS = [
  { name: 'a host path in a facts field', build: upServed({ facts: upFacts({ note: HOST_PATHS['home-linux'] }) }),
    needle: `[private-path] ${UP_FACTS}: native.replay.note holds a private-path-shaped text (pattern home-linux)` },
  { name: 'a host path in a facts key', build: upServed({ facts: { ...upFacts(), [HOST_PATHS['home-macos']]: 1 } }),
    needle: `[private-path] ${UP_FACTS}: the key ${HOST_PATHS['home-macos']}` },
  { name: 'a host path in the pinned class\'s sources', build: upServed({ facts: upFacts({ artifacts: [
    { address: P_ADDR, contractClassId: P_CLS, resolved: true, origin: PINNED.class.origin, sources: [UP_A, HOST_PATHS['build-dir']] },
    { address: OTHER_ADDR, contractClassId: OTHER_CLS, resolved: false, origin: null }] }) }),
  needle: `[private-path] ${UP_FACTS}: native.replay.artifacts[0].sources[1] holds a private-path-shaped text (pattern build-dir)` },
  { name: 'a listed path in an unresolved class\'s sources', build: upServed({ facts: upFacts({ artifacts: [
    { address: P_ADDR, contractClassId: P_CLS, resolved: true, origin: PINNED.class.origin },
    { address: OTHER_ADDR, contractClassId: OTHER_CLS, resolved: false, origin: null, sources: [UP_A] }] }) }),
  needle: `[private-path] ${UP_FACTS}: native.replay.artifacts[1].sources[0] holds a private-path-shaped text` },
  { name: 'a listed path outside sources', build: upServed({ facts: upFacts({ note: UP_A }) }),
    needle: `[private-path] ${UP_FACTS}: native.replay.note holds a private-path-shaped text` },
  { name: 'a listed path in the pinned class\'s sources while the decision withholds it', build: upServed({ withheld: true,
    facts: upFacts({ artifacts: [
      { address: P_ADDR, contractClassId: P_CLS, resolved: true, origin: PINNED.class.origin, sources: [UP_A] },
      { address: OTHER_ADDR, contractClassId: OTHER_CLS, resolved: false, origin: null }] }) }),
  needle: `[private-path] ${UP_FACTS}: native.replay.artifacts[0].sources[0] holds a private-path-shaped text` },
  { name: 'a host path in the withheld facts, in the LIVE copy', build: wServed({ facts: wFacts({ nixProfile: HOST_PATHS['nix-var'] }) }, 'live'),
    needle: `[private-path] ${W_FACTS}: native.replay.nixProfile holds a private-path-shaped text (pattern nix-var)` },
];
await arms(F_ARMS);
{
  const r = await run(scenario(upServed({ facts: upFacts({ artifacts: [
    { address: P_ADDR, contractClassId: P_CLS, resolved: true, origin: PINNED.class.origin, sources: [UP_A, UP_B] },
    { address: OTHER_ADDR, contractClassId: OTHER_CLS, resolved: false, origin: null }] }) })));
  if (r.code !== 0) console.log(r.text);
  ok(r.code === 0 && !r.text.includes('example'), 'CONTROL: listed paths in the pinned, resolved, shown class\'s sources PASS');
}
await mutantLoses({ name: 'facts not judged', edits: [[HS, '  factsPrivatePathFindings()\n', '  discard\n']],
  arms: F_ARMS.map((a) => a.name) }, F_ARMS);
await mutantLoses({ name: 'the facts excuse not confined to sources', edits: [[SFR,
  '      if under >= 0 and excusing(under, text):', '      if excusing(max(under, 0), text):']],
arms: ['a listed path outside sources'] }, F_ARMS);
await mutantLoses({ name: 'the current decision not consulted for the facts', edits: [[HS, '    if a.admitted: return ""', '    if true: return ""']],
  arms: ['a listed path in the pinned class\'s sources while the decision withholds it'] }, F_ARMS);

// ── What a trace record adds to the facts is judged as the facts are ───────────
// Static-Site-Architecture §2.3b: a transaction published before it was replayed keeps its
// facts, and its trace record carries the replay's figures and the contracts it ran. The
// arms are the trees above with the replay moved there.
console.log('the replay a trace record adds to the facts is judged as if the facts carried it');
const RECORD = `d/${CHAIN}/ts/c-${hex('record', 32)}/${TX.slice(2, 6)}/${TX}.json`;
const inRecord = (build, facts, { recordThere = true } = {}) => (t) => {
  build(t);
  put(t.live, UP_FACTS, { chain: CHAIN, codeEdges: [] });
  if (recordThere) {
    put(t.live, RECORD, { chain: CHAIN, tx: TX, trace: { availability: 'ready' }, replay: facts.native.replay, codeEdges: facts.codeEdges });
  }
  const gen = JSON.parse(readFileSync(join(t.live, `d/${CHAIN}/current.json`), 'utf8')).generation;
  const state = `d/${CHAIN}/g/${gen}/txstate/${TX.slice(2, 6)}/${TX}.json`;
  const root = JSON.parse(readFileSync(join(t.live, `d/${CHAIN}/g/${gen}/root.json`), 'utf8'));
  root.maps.txstate = [state];
  for (const dir of [t.live, t.origin]) {
    put(dir, `d/${CHAIN}/g/${gen}/root.json`, root);
    put(dir, state, { ...JSON.parse(readFileSync(join(t.live, state), 'utf8')), traceVersion: RECORD.split('/')[3] });
  }
};
const R_ARMS = [
  { name: 'a host path in the replay a record adds', build: inRecord(upServed(), upFacts({ note: HOST_PATHS['home-linux'] })),
    needle: `[private-path] ${RECORD}: native.replay.note holds a private-path-shaped text (pattern home-linux)` },
  { name: 'a withheld execution stated by a record alone', build: inRecord(wServed(), wFacts({ sourceWithheld: undefined })),
    needle: 'bindingRefusal is set and native.replay.sourceWithheld is not' },
  { name: 'a state that names a record nobody holds', build: inRecord(upServed(), upFacts(), { recordThere: false }),
    needle: `its trace record ${RECORD} cannot be read, so its classes cannot be judged` },
];
await arms(R_ARMS);
{
  const r = await run(scenario(inRecord(upServed(), upFacts())));
  if (r.code !== 0) console.log(r.text);
  ok(r.code === 0 && excusedOf(r) > 0, 'CONTROL: the shown class known from the record alone: its listed paths PASS');
}
await mutantLoses({ name: 'the record not read', edits: [['src/blocktracer/contract/trace_record.nim',
  '  if facts == nil or facts.kind != JObject or not addsReplay(record): return facts\n', '  if true: return facts\n']],
arms: R_ARMS.slice(0, 2).map((a) => a.name) }, R_ARMS);

// A transaction that a reorganisation took off the chain: no state entry names its record any
// more, its trace is still served, and its facts name no contract.
{
  const leftTheChain = (withRecord) => scenario((t) => {
    servedMarked(t);
    const facts = `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`;
    const { codeEdges, ...rest } = JSON.parse(readFileSync(join(t.live, facts), 'utf8'));
    assert.ok(codeEdges.length > 0, 'the fixture\'s facts name the contract');
    put(t.live, facts, { ...rest, codeEdges: [] });
    if (withRecord) put(t.live, RECORD, { chain: CHAIN, tx: TX, trace: { availability: 'ready' }, codeEdges });
    for (const d of [t.live, t.origin]) rmSync(join(d, `d/${CHAIN}/g/1/txstate/${TX.slice(2, 6)}/${TX}.json`));
  });
  const r = await run(leftTheChain(true));
  if (r.code !== 0) console.log(r.text);
  ok(r.code === 0, 'a transaction that left the chain: its trace is judged by the contracts its own record names, and passes');
  ok(failsWith(await run(leftTheChain(false)), 'which the transaction maps to no class'),
    'CONTROL: the same without the record fails, a call at an unknown address');
}

// ── No upstream path excuses a transaction the served generation withholds ─────
// Source-Resolution §4.4: a transaction whose txstate withholds its source (or, on a
// judged chain, states nothing) shows nothing from debug data, so neither excuse, the
// path table's (`excuseWhyNot`) nor the facts' (`factsPrivatePathFindings`), applies
// to it, though its class is admitted and its facts resolve it. The controls are the
// excused trees above, whose txstate states `sourceWithheld: null`.
console.log('no upstream path excuses anything of a transaction the served generation withholds');
const txWithheldUp = (state, over = {}) => (t) => {
  upServed(over)(t);
  generation(t.origin, '1', { withheld: state });
  generation(t.live, '1', { withheld: state });
};
const WITHHELD_TX_ARMS = [
  { name: 'the served txstate withholds the transaction: its path-table paths are not excused',
    build: txWithheldUp('executed-class-unpinned'),
    needle: `is not excused here: transaction ${TX} is withheld by the generation the chain will serve (executed-class-unpinned)` },
  { name: 'the served txstate states nothing for the transaction: its path-table paths are not excused',
    build: txWithheldUp(OMIT),
    needle: `is not excused here: transaction ${TX} is withheld by the generation the chain will serve (` },
  { name: 'the served txstate withholds the transaction: a listed path in its facts\' sources is not excused',
    build: txWithheldUp('executed-class-unpinned', { facts: upFacts({ artifacts: [
      { address: P_ADDR, contractClassId: P_CLS, resolved: true, origin: PINNED.class.origin, sources: [UP_A] },
      { address: OTHER_ADDR, contractClassId: OTHER_CLS, resolved: false, origin: null }] }) }),
    needle: `[private-path] ${UP_FACTS}: native.replay.artifacts[0].sources[0] holds a private-path-shaped text` },
];
await arms(WITHHELD_TX_ARMS);
await mutantLoses({ name: 'the served txstate not consulted by the excuses', edits: [[HS,
  '    if withheld.len == 0: return ""\n    "transaction " & tx & " is withheld',
  '    if true: return ""\n    "transaction " & tx & " is withheld']],
arms: WITHHELD_TX_ARMS.map((a) => a.name) }, WITHHELD_TX_ARMS);

// ── The side files of a trace: position stream, call trace, instruction listing ──
// Judged for every transaction: no private path outside the recorder's source-path members;
// nothing in source for a transaction the served txstate withholds; and nothing from the
// debug information of a class only its pointer withholds. The container of each arm carries
// no debug data, so the object beside it is the only finding. The publisher runs the same
// arms further down.
console.log('the side files of a trace are judged by the same rules (SEC-962)');
const SIDE_HOST = '/home/example-user/project/src/x.nr';
const SIDE_SRC = '/contracts/foo/src/main.nr';
const sideBuild = ({ txWithheld = null, classWithheld = false, edges, facts = null, files = {} } = {}) => (t) => {
  generation(t.live, '1');
  txObject(t.live, edges);
  if (facts) put(t.live, `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`, facts);
  if (classWithheld) withdraw(t.live); else admit(t.live);
  generation(t.site, '2', { withheld: txWithheld });
  trace(t.site, bytecodeOnly);
  for (const [f, body] of Object.entries(files)) put(t.site, `${TRACE}/${f}`, body);
};
const sideFrame = (over = {}) => ({ name: 'enqueued-call-0', depth: 1, step: 0, endStep: 3, contractAddress: A,
  path: null, line: null, args: [], ...over });
const sideFull = (over = {}) => sideFrame({ foldedBy: null, foldWhy: null, hiddenDescendants: 0, hiddenSteps: 0, ...over });
const sideSteps = (over = {}) => ({ steps: 3, positioned: 2, pathId: [null, 0, 0], line: [null, 5, 6],
  column: [null, null, null], paths: [SIDE_SRC], ...over });
const B2D = 'executed-class-unpinned';
const SIDE_B = `0x${hex('address-b')}`;        // a contract whose class nothing states
const SIDE_FACTS = { chain: CHAIN, codeEdges: [{ address: A, codeHash: CLS }], native: { replay: { sourceWithheld: B2D,
  artifacts: [{ address: A, contractClassId: CLS, bindingRefusal: B2D }] } } };
const FOREIGN = 'member(s) that its writers do not write, or not with this type: ';
const SIDE = Object.fromEntries([
  ['a host path among a position stream\'s paths', { files: { 'positions.json': sideSteps({ paths: [SIDE_HOST] }) } },
    `[private-path] ${TRACE}/positions.json: 1 private-path-shaped text(s) (first: pattern home-linux)`],
  ['a host path in a call frame', { files: { 'calltrace.json': { frame: [sideFrame({ path: SIDE_HOST })] } } },
    `[private-path] ${TRACE}/calltrace.json: 1 private-path-shaped text(s)`],
  ['a host path in an instruction listing', { files: { 'instructions.json': { path: OWN, note: SIDE_HOST } } },
    `[private-path] ${TRACE}/instructions.json: 1 private-path-shaped text(s)`],
  ['a host path as a member\'s name', { files: { 'positions.json': { [SIDE_HOST]: 1 } } },
    `[private-path] ${TRACE}/positions.json: 1 private-path-shaped text(s)`],
  ['a call trace that does not parse', { files: { 'calltrace.json': '{"frame": [' } },
    `[private-path] ${TRACE}/calltrace.json: does not parse as JSON`],
  ['a listing naming a source file, for a withheld transaction', { txWithheld: B2D, files: { 'instructions.json': { path: OWN, file: 'src/x.nr' } } },
    `this listing holds 1 ${FOREIGN}file`],
  ['a listing under another path, for a withheld transaction', { txWithheld: B2D, files: { 'instructions.json': { path: SIDE_SRC } } },
    'this listing names a path other than the transaction\'s own instruction path'],
  ['a call trace that is no object, for a withheld transaction', { txWithheld: B2D, files: { 'calltrace.json': '[1]' } },
    'this file does not parse as a JSON object'],
  ['a call frame of a class only its pointer withholds', { classWithheld: true, files: { 'calltrace.json': { frame: [sideFrame({ name: 'Foo::bar', path: SIDE_SRC, line: 5 })] } } },
    `[withheld-class] ${TRACE}/calltrace.json: 1 call frame(s) carry debug information`],
  ['positioned steps of a class only its pointer withholds', { classWithheld: true, files: { 'calltrace.json': { frame: [sideFrame()] }, 'positions.json': sideSteps() } },
    `[withheld-class] ${TRACE}/positions.json: 2 step(s) of a class`],
  ['a listing naming a source file, for a class only its pointer withholds', { classWithheld: true, files: { 'instructions.json': { path: OWN, file: 'src/x.nr' } } },
    `[withheld-class] ${TRACE}/instructions.json: a class of this transaction is not shown in source by the current decision and this listing holds 1 ${FOREIGN}file`],
  ['source lines beside steps that name no path, for such a class', { classWithheld: true, files: { 'calltrace.json': { frame: [sideFrame()] }, 'positions.json': sideSteps({ positioned: 0, pathId: [null, null, null], paths: [] }) } },
    `[withheld-class] ${TRACE}/positions.json: 2 step(s) of a class`],
  ['a source path that no step uses, for such a class', { classWithheld: true, files: { 'calltrace.json': { frame: [sideFrame()] }, 'positions.json': sideSteps({ positioned: 0, pathId: [null, null, null], line: [null, null, null] }) } },
    'this stream names 1 path(s) that no step of a shown class uses'],
  ['source text in a call frame, for a withheld transaction', { txWithheld: B2D, files: { 'calltrace.json': { frame: [sideFrame({ sourceText: 'fn main() {}' })] } } },
    `this call trace holds 1 ${FOREIGN}frame.sourceText`],
  ['a named call frame of a transaction whose facts state no class', { edges: [], files: { 'calltrace.json': { frame: [sideFrame({ name: 'Foo::bar', path: SIDE_SRC, line: 5 })] } } },
    `[withheld-class] ${TRACE}/calltrace.json: 1 call frame(s) carry debug information`],
  ['a file of no known kind beside a good trace', { files: { 'notes.json': { a: 1 } } },
    `[trace-file] ${TRACE}/notes.json: is of no kind that a trace directory may serve`],
  ['a file with a known name in a folder below the trace', { files: { 'sub/positions.json': { positioned: 0, paths: [] } } },
    `[trace-file] ${TRACE}/sub/positions.json: is of no kind that a trace directory may serve`],
  ['a host path in the manifest', { files: { 'manifest.json': { schema: 1, chain: CHAIN, tx: TX, sourceBundles: {}, container: { file: 'trace.ct' }, note: SIDE_HOST } } },
    `[private-path] ${TRACE}/manifest.json: 1 private-path-shaped text(s)`],
  // 18: members no writer of the file writes, or with another type.
  ['function names in a listing, for a withheld transaction', { txWithheld: B2D, files: { 'instructions.json': { path: OWN, function: ['Foo::secret'] } } },
    `this listing holds 1 ${FOREIGN}function`],
  ['a text where a listing holds a number, for a withheld transaction', { txWithheld: B2D, files: { 'instructions.json': { path: OWN, steps: 'let k = 1;' } } },
    `this listing holds 1 ${FOREIGN}steps`],
  ['a function name in another member of a frame, for a withheld transaction', { txWithheld: B2D, files: { 'calltrace.json': { frame: [sideFrame({ function: 'Foo::secret' })] } } },
    `this call trace holds 1 ${FOREIGN}frame.function`],
  ['a list for a frame\'s name and an object for its arguments, for a withheld transaction', { txWithheld: B2D, files: { 'calltrace.json': { frame: [sideFrame({ name: ['Foo::secret'], args: { k: '7' } })] } } },
    `this call trace holds 2 ${FOREIGN}frame.name, frame.args`],
  ['the fold marks of a frame, for a withheld transaction', { txWithheld: B2D, files: { 'calltrace.json': { frame: [sideFrame({ foldedBy: 'noir-stdlib', foldWhy: 'x', hiddenSteps: 2 })] } } },
    `this call trace holds 3 ${FOREIGN}frame.foldedBy, frame.foldWhy, frame.hiddenSteps`],
  ['function names in a position stream, for a class only its pointer withholds', { classWithheld: true, files: { 'positions.json': sideSteps({ positioned: 0, pathId: [null, null, null], line: [null, null, null], paths: [], functions: ['Foo::secret'] }) } },
    `this stream holds 1 ${FOREIGN}functions`],
  ['function names in a listing, for a transaction whose facts withhold source', { classWithheld: true, facts: SIDE_FACTS, files: { 'instructions.json': { path: OWN, function: ['Foo::secret'] } } },
    `[executed-class] ${TRACE}/instructions.json: the facts of this transaction withhold its source`],
  // 25: a contract whose class nothing states, beside a shown class.
  ['a named frame of a contract stated without its class', { edges: [{ address: A, codeHash: CLS }, { address: SIDE_B, codeHash: '' }], files: { 'calltrace.json': { frame: [sideFrame(), sideFrame({ contractAddress: SIDE_B, name: 'Secret::f', path: SIDE_SRC, line: 5 })] } } },
    `[withheld-class] ${TRACE}/calltrace.json: 1 call frame(s) carry debug information`],
  ['a named frame at an address the facts do not state', { files: { 'calltrace.json': { frame: [sideFrame(), sideFrame({ contractAddress: SIDE_B, name: 'Secret::f', path: SIDE_SRC, line: 5 })] } } },
    `[withheld-class] ${TRACE}/calltrace.json: 1 call frame(s) carry debug information`],
  // 27: files that are not plain JSON.
  ['a host path in a comment', { files: { 'positions.json': `{"steps": 3, "paths": [] /* ${SIDE_HOST} */}` } },
    `[private-path] ${TRACE}/positions.json: its stored bytes hold a private-path-shaped text (pattern home-linux)`],
  ['source text in a comment, for a withheld transaction', { txWithheld: B2D, files: { 'instructions.json': `{"path": "${OWN}"} // let k = 7;` } },
    `[private-path] ${TRACE}/instructions.json: holds a comment, which a plain JSON file does not`],
  ['a member given twice, the first under an escaped name', { files: { 'positions.json': `{"p\\u0061ths": ["${SIDE_SRC}"], "steps": 3, "paths": []}` } },
    `[private-path] ${TRACE}/positions.json: holds a member given twice`],
  ['text after a zero byte', { files: { 'instructions.json': `{"path": "${OWN}"}\u0000 let k = 7;` } },
    `[private-path] ${TRACE}/instructions.json: holds a zero byte`],
].map(([name, over, needle]) => [name, { name, over, needle, build: sideBuild(over) }]));
const SIDE_ARMS = Object.values(SIDE);
await arms(SIDE_ARMS);
// A deploy that is its own origin checks the site against itself: nothing is served yet.
const ownOrigin = (build) => (t) => {
  build(t);
  cpSync(t.live, t.site, { recursive: true, force: false });
  t.live = t.site;
  t.origin = t.site;
};
const OWN_ARMS = [0, 15].map((i) => ({ ...SIDE_ARMS[i], name: `${SIDE_ARMS[i].name}, the site checked against itself`,
  build: ownOrigin(SIDE_ARMS[i].build) }));
await arms(OWN_ARMS);
await passes('a clean site checked against itself', ownOrigin(sideBuild()));
{
  // The mutant still names them, as alarms, and passes the site.
  const bin = buildMutant('a site checked against itself taken for served', [[HS, '    let kept = not ownOrigin and live.len > 0', '    let kept = live.len > 0']]);
  for (const a of OWN_ARMS) {
    const r = await run(scenario(a.build), [], { helper: bin, cache: join(WORK, 'cache-mutant') });
    ok(r.code === 0 && r.text.includes('ALARM'), `mutation "a site checked against itself taken for served": ${a.name}: it passes (the arm goes red)`, r.text);
  }
}
const SIDE_CLEAN = [
  ['an admitted class with frames and positions in its source', { files: { 'calltrace.json': { frame: [sideFrame({ name: 'Foo::bar', path: SIDE_SRC, line: 5 })] }, 'positions.json': sideSteps(), 'instructions.json': { path: OWN } } }],
  ['a withheld transaction with its own listing and the recorder\'s frames', { txWithheld: B2D, files: { 'calltrace.json': { frame: [sideFrame()] }, 'instructions.json': { path: OWN } } }],
  ['a class withheld by its pointer, with the recorder\'s frames and no position', { classWithheld: true, files: { 'calltrace.json': { frame: [sideFrame()] }, 'positions.json': sideSteps({ positioned: 0, pathId: [null, null, null], line: [null, null, null], paths: [] }) } }],
  // Every member the writers write: `derive-instructions.mjs`, `derive-calltrace.mjs` with
  // the fold rules it uses today, `calltrace_frames.mjs` (`strip`), and the ingest.
  ['a withheld transaction with every member its writers write', { txWithheld: B2D, files: {
    'instructions.json': { schema: 'avm-instructions/2', tx: TX, isa: 'aztec-avm', path: OWN, steps: 3, counters: 2, pc: [0, 5, -1], op: [1, 2, 3], l2: null, ctx: [1, 1, 1] },
    'calltrace.json': { schema: 'avm-call-frames/3', tx: TX, callsOpened: 1, frames: 2, steps: 3,
      foldRules: DEFAULT_FOLD_RULES.map((r) => ({ id: r.id, why: r.why })), foldedFrames: 0, foldedSteps: 0, measuredPostHoc: false,
      measuredBy: 'tools/chain/derive-calltrace.mjs (read from the container)', readWithAcceptShiftedGlobalIndex: true,
      frame: [sideFull({ name: '<toplevel>', depth: 0, contractAddress: null, endStep: null }), sideFull({ name: '<internal call>' })] } } }],
  ['a class withheld by its pointer, with the stream the ingest writes', { classWithheld: true, files: { 'calltrace.json': { frame: [sideFull()] },
    'positions.json': { schema: 'avm-source-positions/1', tx: TX, steps: 3, positioned: 0, artifactRung: 1, measuredPostHoc: true,
      measuredAt: '2026-12-20T10:11:12.345Z', paths: [], pathId: [null, null, null], line: [null, null, null], column: [null, null, null] } } }],
  ['a shown class beside a contract without one, whose frame the ingest stripped', { edges: [{ address: A, codeHash: CLS }, { address: SIDE_B, codeHash: '' }],
    files: { 'instructions.json': { path: OWN }, 'positions.json': sideSteps(),
      'calltrace.json': { frame: [sideFrame({ name: 'Foo::bar', path: SIDE_SRC, line: 5 }), sideFull({ name: '<internal call>', step: 3, endStep: 3, contractAddress: SIDE_B })] } } }],
  ['a listing with a further member, where every class is shown', { files: { 'instructions.json': { path: OWN, function: ['Foo::bar'] } } }],
];
for (const [what, over] of SIDE_CLEAN) await passes(what, sideBuild(over));
// A listed upstream path is excused beside a container as it is inside one: as a stream's
// path or a frame's, in a transaction whose facts resolve its class, and nowhere else.
const upBeside = (f, body, over = {}) => (t) => {
  upServed(over)(t);
  const held = [t.site, t.live, t.origin].filter((d) => existsSync(join(d, TRACE, 'manifest.json')));
  assert.ok(held.length > 0, 'the upstream fixture holds the trace');
  for (const d of held) put(d, `${TRACE}/${f}`, body);
};
const upAlone = excusedOf(await run(scenario(upServed())));   // what the container alone has excused
assert.ok(upAlone > 0, 'the upstream fixture has paths excused in its container');
await passes('a listed upstream path as a stream\'s path', upBeside('positions.json', { positioned: 0, paths: [UP_A] }), (r) => excusedOf(r) === upAlone + 1);
await passes('a listed upstream path as a frame\'s path', upBeside('calltrace.json', { frame: [sideFrame({ contractAddress: P_ADDR, path: UP_A, line: 3 })] }), (r) => excusedOf(r) === upAlone + 1);
// The same trace as a NEW one: the site brings it, and the served tree does not have it.
const upNew = (f, body, over = {}) => (t) => {
  upServed(over)(t);
  generation(t.site, '2');
  cpSync(join(t.live, TRACE), join(t.site, TRACE), { recursive: true });
  rmSync(join(t.live, TRACE), { recursive: true });
  put(t.site, `${TRACE}/${f}`, body);
};
// The container holds no listed path here, so the object beside it is the only finding.
const UP_BARE = upSpec({ paths: [{ path: OWN }],
  body: [{ call: 0 }, { step: 0, line: 1 }, { call: 1, address: P_ADDR }, { step: 0, line: 2 }, { return: true }, { return: true }] });
const SIDE_UP = [
  ['a listed upstream path in another member', { positioned: 0, paths: [], note: UP_A }, { spec: UP_BARE },
    `[private-path] ${TRACE}/positions.json: 1 private-path-shaped text(s)`],
  ['a listed upstream path the facts do not resolve', { positioned: 0, paths: [UP_A] },
    { spec: UP_BARE, facts: upFacts({ artifacts: [{ address: P_ADDR, contractClassId: P_CLS, resolved: false, origin: null }] }) },
    `[private-path] ${TRACE}/positions.json: 1 allow-listed upstream path(s) (first: pattern`],
];
const SIDE_UP_ARMS = SIDE_UP.map(([name, body, over, needle]) => ({ name, build: upNew('positions.json', body, over), needle }));
await arms(SIDE_UP_ARMS);
// The same file in the served tree already: named, and not refused, when the site does not
// carry the trace and when it brings it with the same bytes. With other bytes it is a new file.
const alarmLines = (r) => r.text.split('\n').filter((l) => l.includes('ALARM')).join('\n');
const otherLines = (r) => r.text.split('\n').filter((l) => !l.includes('ALARM')).join('\n');
const isAlarm = (r, needle) => r.code === 0 && alarmLines(r).includes(needle) && !otherLines(r).includes(needle);
const isRefused = (r, needle) => r.code === 1 && otherLines(r).includes(needle) && !alarmLines(r).includes(needle);
// The site brings the trace again; `body`, when given, is its own copy of `f`.
const broughtAgain = (build, f = null, body = null) => (t) => {
  build(t);
  if (!existsSync(join(t.site, 'd'))) generation(t.site, '2');
  cpSync(join(t.live, TRACE), join(t.site, TRACE), { recursive: true });
  if (f) put(t.site, `${TRACE}/${f}`, body);
};
const SIDE_UP_SERVED = SIDE_UP.flatMap(([name, body, over, needle]) => [
  { name: `${name}, served and not in the site`, build: upBeside('positions.json', body, over), needle },
  { name: `${name}, served and in the site with the same bytes`, build: broughtAgain(upBeside('positions.json', body, over)), needle },
]);
// The first is one of the files the unchanged-trace rule compares; the second is a name that
// rule does not compare, so its own finding is the only one.
const SIDE_CHANGED = [
  { name: 'a listed upstream path in another member, served with other bytes', needle: SIDE_UP[0][3],
    build: broughtAgain(upBeside('positions.json', { positioned: 0, paths: [], note: UP_A, more: 1 }, SIDE_UP[0][2]), 'positions.json', SIDE_UP[0][1]) },
  { name: 'a file of no known kind, served with other bytes', needle: `[trace-file] ${TRACE}/notes.json: `,
    build: broughtAgain(upBeside('notes.json', { a: 1 }, { spec: UP_BARE }), 'notes.json', { a: 2 }) },
];
for (const a of SIDE_UP_SERVED) {
  const r = await run(scenario(a.build));
  ok(isAlarm(r, a.needle), `${a.name}: named as an alarm, and the check passes`, r.text);
}
for (const a of SIDE_CHANGED) {
  const r = await run(scenario(a.build));
  ok(isRefused(r, a.needle), `${a.name}: refused, and no alarm`, r.text);
}
const inAlarm = (r, a) => alarmLines(r).includes(a.needle) && !otherLines(r).includes(a.needle);
for (const [name, edit, list, red] of [
  ['what is already served is refused', [HS, '    if kept: alreadyServed.add', '    if false: alreadyServed.add'], SIDE_UP_SERVED, (r, a) => isRefused(r, a.needle)],
  ['a new file taken for a served one', [HS, '    if kept: alreadyServed.add', '    if true: alreadyServed.add'], SIDE_UP_ARMS, (r, a) => isAlarm(r, a.needle)],
  ['a changed file taken for a served one', [HS, '(try: readFile(site / obj) == readFile(live / obj) except CatchableError: false)', 'true'], SIDE_CHANGED, inAlarm],
]) {
  const bin = buildMutant(name, [edit]);
  for (const a of list) {
    const r = await run(scenario(a.build), [], { helper: bin, cache: join(WORK, 'cache-mutant') });
    ok(red(r, a), `mutation "${name}": ${a.name}: the other answer (the arm goes red)`, r.text);
  }
  ok(sourcesDigest() === SOURCES_DIGEST, `mutation "${name}": the sources and data files are unchanged (sha256)`);
}
// ── A WITHHELD CLASS'S SOURCE BUNDLES CAN BE READ ────────────────────────────
// Its bundles say what a recording may not show, so one that cannot be read, or carries no
// sources, is refused by its name, in the site and in the served tree. A class without any
// bundle is the ordinary withheld class, and a shown class's bundles are not asked here.
const KEPT_BUNDLE = `src/${CHAIN}/${CLS}/${hex('kept-bundle', 40)}.json`;
const KEPT_TEXT = 'let only_in_the_kept_bundle = 1;';
const WHOLE_BUNDLE = JSON.stringify({ codeHash: CLS, sources: { '/contracts/kept/src/main.nr': { content: `fn kept() {\n    ${KEPT_TEXT}\n}\n` } } });
const BUNDLE_WHY = 'this source bundle of a withheld class ';
const BUNDLE_FORMS = [
  ['cut off', WHOLE_BUNDLE.slice(0, -4), 'is not JSON'],
  ['not JSON', `${KEPT_TEXT}\n`, 'is not JSON'],
  ['without sources', JSON.stringify({ codeHash: CLS, note: KEPT_TEXT }), 'states no `sources`'],
  ['with a list for its sources', JSON.stringify({ codeHash: CLS, sources: [KEPT_TEXT] }), 'states no `sources`'],
  ['with empty sources', JSON.stringify({ codeHash: CLS, sources: {} }), 'names no file in its `sources`'],
  ['with a file that has no text', JSON.stringify({ codeHash: CLS, sources: { '/a.nr': { content: KEPT_TEXT }, '/b.nr': {} } }), 'carries no text for 1 file(s) of its `sources`'],
  ['with blank files only', JSON.stringify({ codeHash: CLS, sources: { '/a.nr': { content: ' \n' } } }), 'carries no text in its `sources`'],
];
const withBundles = (put_, over = { classWithheld: true }) => (t) => { sideBuild(over)(t); put_(t); };
const BUNDLE_ARMS = BUNDLE_FORMS.flatMap(([what, bytes, why]) => [['site', 'the site\'s copy'], ['live', 'the served copy']].map(([where, copy]) => ({
  name: `a withheld class's bundle ${what}, ${copy}`, build: withBundles((t) => put(t[where], KEPT_BUNDLE, bytes)), obj: KEPT_BUNDLE, why,
  needle: `[source-bundle] ${KEPT_BUNDLE}: ${BUNDLE_WHY}${why} (${copy})` })));
BUNDLE_ARMS.push({ name: 'a withheld class\'s bundle whole in the site and cut off in the served tree', obj: KEPT_BUNDLE, why: 'is not JSON',
  build: withBundles((t) => { put(t.site, KEPT_BUNDLE, WHOLE_BUNDLE); put(t.live, KEPT_BUNDLE, WHOLE_BUNDLE.slice(0, -4)); }),
  needle: `[source-bundle] ${KEPT_BUNDLE}: ${BUNDLE_WHY}is not JSON (the served copy)` });
BUNDLE_ARMS.push({ name: 'a bundle cut off, of a class a withheld transaction ran', obj: KEPT_BUNDLE, why: 'is not JSON',
  build: withBundles((t) => put(t.live, KEPT_BUNDLE, WHOLE_BUNDLE.slice(0, -4)), { txWithheld: B2D }),
  needle: `[source-bundle] ${KEPT_BUNDLE}: ${BUNDLE_WHY}is not JSON (the served copy)` });
const BUNDLE_CLEAN = [
  ['a withheld class without any bundle', withBundles(() => {})],
  ['a withheld class\'s bundle, whole, in the site', withBundles((t) => put(t.site, KEPT_BUNDLE, WHOLE_BUNDLE))],
  ['a withheld class\'s bundle, whole, in the served tree', withBundles((t) => put(t.live, KEPT_BUNDLE, WHOLE_BUNDLE))],
  ['a shown class with a further bundle cut off', withBundles((t) => put(t.live, KEPT_BUNDLE, WHOLE_BUNDLE.slice(0, -4)), {})],
];
for (const a of BUNDLE_ARMS) {
  const r = await run(scenario(a.build));
  ok(failsWith(r, a.needle) && !r.text.includes('only_in_the_kept_bundle'), `${a.name}: FAILS naming it, and quotes nothing of it`, r.text);
}
for (const [what, build] of BUNDLE_CLEAN) await passes(what, build);
{
  const t = scenario(BUNDLE_CLEAN[2][1]);
  chmodSync(join(t.live, KEPT_BUNDLE), 0o000);
  const r = await run(t);
  chmodSync(join(t.live, KEPT_BUNDLE), 0o600);
  ok(failsWith(r, `[source-bundle] ${KEPT_BUNDLE}: ${BUNDLE_WHY}cannot be read (the served copy)`), 'a withheld class\'s bundle that cannot be read: FAILS naming it', r.text);
  // What a refused bundle does carry is still compared.
  const PART = '/contracts/kept/src/main.nr';
  const both = await run(scenario((x) => {
    servedMarked(x, { ...bytecodeOnly, body: bytecodeOnly.body.map((b, i) => (i === 3 ? { ...b, values: [{ name: 'opcode', value: { string: `at ${PART}:5` } }] } : b)) });
    put(x.live, KEPT_BUNDLE, { codeHash: CLS, sources: { [PART]: { content: KEPT_TEXT }, '/b.nr': {} } });
  }));
  ok(failsWith(both, '[source-bundle]') && both.text.includes(`names the path '${PART}'`), 'a bundle with one file without text: refused, and its other file is still compared', both.text);
}
{
  const name = 'an unreadable source bundle passed over';
  const bin = buildMutant(name, [[HS, 'for (obj, what) in refsOfClass[k].unusable: fail("source-bundle", chain, obj, what)', 'discard']]);
  for (const a of BUNDLE_ARMS) {
    const r = await run(scenario(a.build), [], { helper: bin, cache: join(WORK, 'cache-mutant') });
    ok(r.code === 0, `mutation "${name}": ${a.name}: it passes (the arm goes red)`, r.text);
  }
  ok(sourcesDigest() === SOURCES_DIGEST, `mutation "${name}": the sources and data files are unchanged (sha256)`);
}
// ── A FORM THE RULE DOES NOT KNOW IS REFUSED BY NAME ─────────────────────────
// The replay in the facts, in every kind its writer does not write, stated by the facts and
// by a trace record; and a call's contract address that is not one text.
const SIDE_FACTS_AT = `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`;
const factsWith = (native) => ({ chain: CHAIN, codeEdges: [{ address: A, codeHash: CLS }], native });
const FORM_WHY = (why) => `states its replay in a form the rule does not know: ${why}`;
const FORM_ARMS = [
  ['a replay that is a text', { replay: 'any' }, 'native.replay is not an object'],
  ['a replay that is a list', { replay: [{ sourceWithheld: B2D }] }, 'native.replay is not an object'],
  ['a native member that is a list', [{ replay: { sourceWithheld: B2D } }], 'native is not an object'],
  ['artifacts that are an object', { replay: { artifacts: { a: { bindingRefusal: B2D } } } }, 'native.replay.artifacts is not a list'],
  ['an artifact that is a text', { replay: { artifacts: [{ address: A, contractClassId: CLS }, 'any'] } }, 'native.replay.artifacts[1] is not an object'],
].map(([name, native, why]) => ({ name, build: sideBuild({ facts: factsWith(native) }), why: FORM_WHY(why), needle: `[executed-class] ${SIDE_FACTS_AT}: ${FORM_WHY(why)}` }));
const recordStates = (replay) => (t) => {
  sideBuild()(t);
  inRecord(() => {}, { native: { replay }, codeEdges: [{ address: A, codeHash: CLS }] })(t);
  // The generation the site switches to names the record as well.
  const state = `d/${CHAIN}/g/2/txstate/${TX.slice(2, 6)}/${TX}.json`;
  const root = JSON.parse(readFileSync(join(t.site, `d/${CHAIN}/g/2/root.json`), 'utf8'));
  root.maps.txstate = [state];
  put(t.site, `d/${CHAIN}/g/2/root.json`, root);
  put(t.site, state, { ...JSON.parse(readFileSync(join(t.site, state), 'utf8')), traceVersion: RECORD.split('/')[3] });
};
FORM_ARMS.push({ name: 'artifacts that are an object, in the trace record', build: recordStates({ artifacts: { a: { bindingRefusal: B2D } } }),
  why: FORM_WHY('native.replay.artifacts is not a list (with its trace record)'),
  needle: `[executed-class] ${SIDE_FACTS_AT}: ${FORM_WHY('native.replay.artifacts is not a list (with its trace record)')}` });
// The facts as they are stored are judged too, where a record replaces what they say; and so
// are facts of a transaction that has no trace.
FORM_ARMS.push({ name: 'a replay that is a text, in facts whose trace record states another', why: FORM_WHY('native.replay is not an object'),
  build: (t) => { recordStates({ artifacts: [] })(t); put(t.live, SIDE_FACTS_AT, { chain: CHAIN, codeEdges: [], native: { replay: 'any' } }); },
  needle: `[executed-class] ${SIDE_FACTS_AT}: ${FORM_WHY('native.replay is not an object')}` });
const LONE_TX = `0x${hex('a transaction without a trace')}`;
const LONE_FACTS = `d/${CHAIN}/tx/${LONE_TX.slice(2, 6)}/${LONE_TX}.json`;
FORM_ARMS.push({ name: 'a replay that is a text, in facts the site brings without a trace', why: FORM_WHY('native.replay is not an object'), at: LONE_FACTS,
  build: (t) => { sideBuild()(t); put(t.site, LONE_FACTS, { chain: CHAIN, codeEdges: [], native: { replay: 'any' } }); },
  needle: `[executed-class] ${LONE_FACTS}: ${FORM_WHY('native.replay is not an object')}` });
const FORM_CLEAN = [
  ['facts the site brings without a trace', (t) => { sideBuild()(t); put(t.site, LONE_FACTS, { chain: CHAIN, codeEdges: [], native: { replay: null } }); }],
  ['facts with a native member and no replay', sideBuild({ facts: factsWith({}) })],
  ['facts whose replay is null', sideBuild({ facts: factsWith({ replay: null }) })],
  ['facts whose replay states no artifacts', sideBuild({ facts: factsWith({ replay: { steps: 3 } }) })],
  ['facts whose replay states its artifacts as a list', sideBuild({ facts: factsWith({ replay: { artifacts: [{ address: A, contractClassId: CLS, bindingRefusal: null }] } }) })],
  ['a trace record that states its artifacts as a list', recordStates({ artifacts: [{ address: A, contractClassId: CLS }] })],
];
const ADDRESS_WHY = 'calls: call 1 states its contract address in a form the rule does not know';
const calledWith = (args, address) => (t) => {
  sideBuild()(t);
  trace(t.site, { ...bytecodeOnly, body: bytecodeOnly.body.map((b, i) => (i === 2 ? { call: 1, ...(address ? { address } : {}), args } : b)) });
};
const ADDRESS_ARMS = [
  ['a call whose contract address is a number', calledWith([{ name: 'contractAddress', value: { int: 5 } }])],
  ['a call whose contract address is an empty text', calledWith([{ name: 'contractAddress', value: { string: '' } }])],
  ['a call whose contract address is a list', calledWith([{ name: 'contractAddress', value: { seq: [{ string: A }] } }])],
  ['a call that states its contract address twice', calledWith([{ name: 'contractAddress', value: { string: A } }], A)],
].map(([name, build]) => ({ name, build, needle: ADDRESS_WHY }));
const ADDRESS_CLEAN = [
  ['a call whose contract address is a text', calledWith([{ name: 'contractAddress', value: { string: A } }])],
  ['a call without a contract address', calledWith([])],
];
// A bundle that holds more than its members say as they parse.
const HIDDEN_ARMS = [
  ['its sources twice', `{"codeHash":"${CLS}","sources":{"/a.nr":{"content":"${KEPT_TEXT}"}},"sources":{"/b.nr":{"content":"fn b() {}"}}}`, 'a member given twice'],
  ['a file twice', `{"codeHash":"${CLS}","sources":{"/a.nr":{"content":"${KEPT_TEXT}"},"/a.nr":{"content":"fn b() {}"}}}`, 'a member given twice'],
  ['a comment', `{"codeHash":"${CLS}",/* ${KEPT_TEXT} */"sources":{"/b.nr":{"content":"fn b() {}"}}}`, 'a comment'],
  ['a zero byte', `{"codeHash":"${CLS}","sources":{"/b.nr":{"content":"fn b() {}"}}}\0${KEPT_TEXT}`, 'a zero byte'],
].map(([name, bytes, what]) => ({ name: `a withheld class's bundle with ${name}`, obj: KEPT_BUNDLE, why: `holds ${what}`,
  build: withBundles((t) => put(t.live, KEPT_BUNDLE, bytes)), needle: `[source-bundle] ${KEPT_BUNDLE}: ${BUNDLE_WHY}holds ${what} (the served copy)` }));
// A transaction that its facts alone withhold: the state entry states nothing against it, and
// its class is admitted through other transactions.
const factsAlone = (more = () => {}) => (t) => {
  sideBuild({ facts: factsWith({ replay: { sourceWithheld: B2D, artifacts: [{ address: A, contractClassId: CLS }] } }) })(t);
  more(t);
};
const KEPT_PATH = '/contracts/kept/src/main.nr';
const valueSays = (text) => ({ ...bytecodeOnly, body: bytecodeOnly.body.map((b, i) => (i === 3 ? { ...b, values: [{ name: 'opcode', value: { string: text } }] } : b)) });
const FACTS_ARMS = [
  { name: 'a bundle cut off, of a class of a transaction its facts alone withhold', needle: `${BUNDLE_WHY}is not JSON`,
    build: factsAlone((t) => put(t.live, KEPT_BUNDLE, WHOLE_BUNDLE.slice(0, -4))) },
  { name: 'a value naming a path of that class\'s bundle', needle: `names the path '${KEPT_PATH}'`,
    build: factsAlone((t) => { put(t.live, KEPT_BUNDLE, WHOLE_BUNDLE); trace(t.site, valueSays(`at ${KEPT_PATH}:5`)); }) },
];
const FACTS_CLEAN = [
  ['a transaction its facts alone withhold, with its class\'s bundles whole', factsAlone((t) => put(t.live, KEPT_BUNDLE, WHOLE_BUNDLE))],
  ['the same value where nothing withholds the transaction', (t) => { sideBuild()(t); put(t.live, KEPT_BUNDLE, WHOLE_BUNDLE); trace(t.site, valueSays(`at ${KEPT_PATH}:5`)); }],
];
// A call frame's address, in a trace whose classes are all shown.
const FRAME_AT = `${TRACE}/calltrace.json`;
const frameSays = (contractAddress) => sideBuild({ files: { 'calltrace.json': { frame: [sideFrame({ name: '<toplevel>', depth: 0, contractAddress: null }),
  sideFrame({ name: 'Foo::bar', path: SIDE_SRC, line: 5, contractAddress })] } } });
const FRAME_WHY = '1 call frame(s) state their contract address in a form the rule does not know';
const FRAME_ARMS = [['a number', 5], ['a list', [A]], ['an empty text', '']].map(([what, value]) => ({
  name: `a call frame whose contract address is ${what}`, build: frameSays(value), needle: `[withheld-class] ${FRAME_AT}: ${FRAME_WHY}` }));
const FRAME_CLEAN = [
  ['a call frame whose contract address is a text', frameSays(A)],
  ['a call frame whose contract address is null', frameSays(null)],
  ['a call frame without a contract address', frameSays(undefined)],
];
// A refused artifact that does not say, as a text, which class it is about.
const refusing = (contractClassId) => sideBuild({ classWithheld: true,
  facts: factsWith({ replay: { sourceWithheld: B2D, artifacts: [{ address: A, bindingRefusal: B2D, ...(contractClassId === undefined ? {} : { contractClassId }) }] } }) });
const REFUSED_WHY = 'native.replay.artifacts[0].bindingRefusal is set, and the class is stated in a form the rule does not know';
const REFUSED_ARMS = [['no class', undefined], ['a number for its class', 7], ['an empty class', '']].map(([what, value]) => ({
  name: `a refused artifact with ${what}`, build: refusing(value), needle: `[executed-class] ${SIDE_FACTS_AT}: ${REFUSED_WHY}` }));
const REFUSED_CLEAN = [['a refused artifact that names its class', refusing(CLS)]];
// The list of state entries in the generation's root, and the record's version in an entry.
const ROOT_2 = `d/${CHAIN}/g/2/root.json`;
const STATE_2 = `d/${CHAIN}/g/2/txstate/${TX.slice(2, 6)}/${TX}.json`;
const SHARD_2 = `d/${CHAIN}/g/2/txstate/e0.json`;
const change = (dir, rel, f) => { const j = JSON.parse(readFileSync(join(dir, rel), 'utf8')); put(dir, rel, f(j) ?? j); };
const listing = (txstate) => (t) => { sideBuild()(t); change(t.site, ROOT_2, (j) => { j.maps.txstate = txstate; }); };
const entrySays = (traceVersion) => (t) => { listing([STATE_2])(t); change(t.site, STATE_2, (j) => { j.traceVersion = traceVersion; }); };
const shardSays = (more) => (t) => {
  listing([SHARD_2])(t);
  put(t.live, SIDE_FACTS_AT, { chain: CHAIN, order: { height: 5 }, codeEdges: [{ address: A, codeHash: CLS }] });
  put(t.site, SHARD_2, { chain: CHAIN, epoch: 0, states: { [TX]: { canonical: true, sourceWithheld: null, ...more } } });
};
const LIST_WHY = 'the root of the generation 2 lists its state entries in a form the rule does not know';
const VERSION_WHY = (rel) => `a state entry at ${rel} names its trace record in a form the rule does not know`;
// The publisher's generation gate refuses an odd root before its scan, in its own words.
const STATE_ARMS = [
  ['a list of state entries that is a text', listing(STATE_2), LIST_WHY, 'maps.txstate is not a list'],
  ['a list of state entries that is an object', listing({ 0: STATE_2 }), LIST_WHY, 'maps.txstate is not a list'],
  ['a root whose maps are a list', (t) => { sideBuild()(t); change(t.site, ROOT_2, (j) => { j.maps = [{ txstate: [STATE_2] }]; }); }, LIST_WHY, 'has no maps'],
  ['a trace version that is a number', entrySays(7), VERSION_WHY(STATE_2)],
  ['a trace version that is a list, in a shard', shardSays({ traceVersion: ['c-1'] }), VERSION_WHY(SHARD_2)],
].map(([name, build, needle, gate]) => ({ name, build, needle, gate }));
const STATE_CLEAN = [
  ['a root that lists no state entries', sideBuild()],
  ['a root whose list of state entries is null', listing(null), 'the gate wants a list'],
  ['a state entry that names no trace version', listing([STATE_2])],
  ['a state entry whose trace version is null', entrySays(null)],
  ['a shard whose entries name no trace version', shardSays({})],
];
const LATER_ARMS = [...FRAME_ARMS, ...REFUSED_ARMS, ...STATE_ARMS];
const LATER_CLEAN = [...FRAME_CLEAN, ...REFUSED_CLEAN, ...STATE_CLEAN];
const LATER_FAULTS = [
  ['a frame\'s address in an unknown form passed over', [STR, '  if oddAddress > 0:\n', '  if false:\n', []], FRAME_ARMS],
  ['a refused artifact without its class passed over', [STR, "    if cls.len == 0 or '/' in cls:\n      result.add (factsRel, ", "    if cls.len == 0 or '/' in cls:\n      if false: result.add (factsRel, ", []], REFUSED_ARMS],
  ['a list or a version in an unknown form passed over', [SD, '     (listed != nil and listed.kind notin {JNull, JArray}):\n    result.error = ', '     (listed != nil and listed.kind notin {JNull, JArray}):\n    if false: result.error = ',
    [['    if v != nil and v.kind notin {JNull, JString}:\n', '    if false:\n']]], STATE_ARMS],
];
await arms(LATER_ARMS);
for (const [what, build] of LATER_CLEAN) await passes(what, build);
for (const [name, [file, from, to, more], list] of LATER_FAULTS) {
  const bin = buildMutant(name, [[file, from, to], ...more.map(([f, t]) => [file, f, t])]);
  for (const a of list) {
    const r = await run(scenario(a.build), [], { helper: bin, cache: join(WORK, 'cache-mutant') });
    ok(r.code === 0, `mutation "${name}": ${a.name}: it passes (the arm goes red)`, r.text);
  }
  ok(sourcesDigest() === SOURCES_DIGEST, `mutation "${name}": the sources and data files are unchanged (sha256)`);
}
await arms(FORM_ARMS);
await arms(ADDRESS_ARMS);
await arms(HIDDEN_ARMS);
await arms(FACTS_ARMS);
for (const [what, build] of [...FORM_CLEAN, ...ADDRESS_CLEAN, ...FACTS_CLEAN]) await passes(what, build);
const NO_FORM = [STR, '  if why.len > 0:\n    result.add (factsRel, ', '  if false:\n    result.add (factsRel, '];
const NO_ADDRESS = [CS, '    if c.addressUnknown:\n', '    if false:\n'];
const NO_HIDDEN = [SFR, '  if hidden.len > 0: return "holds " & hidden\n', '  discard hidden\n'];
const FACTS_ASIDE = (file) => [file, 'if a.admitted and not factsWithhold:', 'if a.admitted:'];
for (const [name, edit, list] of [['a replay in an unknown form passed over', NO_FORM, FORM_ARMS], ['an address in an unknown form passed over', NO_ADDRESS, ADDRESS_ARMS],
  ['a hidden part of a bundle passed over', NO_HIDDEN, HIDDEN_ARMS], ['the facts\' withholding not asked for the classes', FACTS_ASIDE(HS), FACTS_ARMS]]) {
  const bin = buildMutant(name, [edit]);
  for (const a of list) {
    const r = await run(scenario(a.build), [], { helper: bin, cache: join(WORK, 'cache-mutant') });
    ok(r.code === 0, `mutation "${name}": ${a.name}: it passes (the arm goes red)`, r.text);
  }
  ok(sourcesDigest() === SOURCES_DIGEST, `mutation "${name}": the sources and data files are unchanged (sha256)`);
}
// ── EVERY FOLDER OF EITHER TREE CAN BE LISTED ────────────────────────────────
{
  const FOLDER = 'idx/further/more';
  const withFolder = () => scenario((t) => { sideBuild()(t); put(t.site, `${FOLDER}/a.json`, { a: 1 }); });
  const closed = async (opts = {}) => {
    const t = withFolder();
    chmodSync(join(t.site, FOLDER), 0o000);
    try { return await run(t, [], opts); } finally { chmodSync(join(t.site, FOLDER), 0o700); }
  };
  const open = await run(withFolder());
  ok(open.code === 0, 'CONTROL: a tree whose every folder can be listed PASSES', open.text);
  const r = await closed();
  ok(failsWith(r, `[tree] ${FOLDER}/: cannot be listed, so what it holds is not judged (the site's copy)`) && !r.text.includes(`${WORK}/`),
    'a folder that cannot be listed: FAILS, by its name in the tree', r.text);
  // What is neither a file, a folder nor a link is seen by the walk too.
  const piped = scenario(sideBuild());
  assert.equal(spawnSync('mkfifo', [join(piped.site, TRACE, 'pipe')]).status, 0, 'a pipe can be made');
  const p = await run(piped);
  ok(failsWith(p, `[trace-file] ${TRACE}/pipe: `), 'a pipe in a trace directory: FAILS, by its name', p.text);
  const name = 'a folder that cannot be listed passed over';
  const bin = buildMutant(name, [[HS, '    for folder in unlisted:\n      fail(', '    for folder in unlisted:\n      if false: fail(']]);
  const m = await closed({ helper: bin, cache: join(WORK, 'cache-mutant') });
  ok(m.code === 0, `mutation "${name}": it passes (the arm goes red)`, m.text);
  ok(sourcesDigest() === SOURCES_DIGEST, `mutation "${name}": the sources and data files are unchanged (sha256)`);
}
await mutantLoses({ name: 'the side files not matched against the patterns', edits: [[HS, '  sideFilePathFindings()\n\n', '  if false: sideFilePathFindings()\n\n']],
  arms: [0, 1, 2, 3, 4, 17].map((i) => SIDE_ARMS[i].name) }, SIDE_ARMS);
await mutantLoses({ name: 'files of no known kind not refused', edits: [[HS, '    for rel in unknownTraceFiles: failSide(', '    for rel in unknownTraceFiles: (if false: failSide('],
  [HS, '"trace-file", "", rel, unknownTraceFile)\n', '"trace-file", "", rel, unknownTraceFile))\n']],
arms: [15, 16].map((i) => SIDE_ARMS[i].name) }, SIDE_ARMS);
await mutantLoses({ name: 'the listing of a withheld transaction not judged', edits: [[HS,
  '        for x in txWithheldListingFindings(d, recorderOwnPath(recorderId, tx), tx, servedObject,\n                                           txWithheldReason(tx, txWithheld)):\n          failSide(',
  '        for x in txWithheldListingFindings(d, recorderOwnPath(recorderId, tx), tx, servedObject,\n                                           txWithheldReason(tx, txWithheld)):\n          if false: failSide(']],
arms: [5, 6, 7, 13].map((i) => SIDE_ARMS[i].name) }, SIDE_ARMS);
await mutantLoses({ name: 'a class withheld by its pointer not judged beside the container', edits: [[HS,
  '          failSide("withheld-class", chain, x.obj, x.what)\n', '          discard\n']],
arms: [8, 9, 10, 11, 12, 14].map((i) => SIDE_ARMS[i].name) }, SIDE_ARMS);
await mutantLoses({ name: 'a transaction whose facts state no class taken for a shown one', edits: [[STR,
  '  if withheld.len == 0 and shown.len > 0 and not unstated: return\n', '  if withheld.len == 0: return\n']],
arms: [14, 25, 26].map((i) => SIDE_ARMS[i].name) }, SIDE_ARMS);
await mutantLoses({ name: 'members no writer writes let through', edits: [[STR, '  if foreign.len == 0: return\n', '  if true: return\n']],
  arms: [5, 10, 13, 18, 19, 20, 21, 22, 23, 24].map((i) => SIDE_ARMS[i].name) }, SIDE_ARMS);
// A link under t/, to a file and to a folder, is refused by the check. The publisher uploads none.
const linkArm = (name, to, dir) => ({ name, needle: `[trace-file] ${TRACE}/${dir ? 'more' : 'instructions.json'}: is a link`,
  build: (t) => { sideBuild()(t); put(t.site, 'elsewhere/a.json', { path: OWN }); symlinkSync(to, join(t.site, TRACE, dir ? 'more' : 'instructions.json')); } });
const LINK_ARMS = [linkArm('a side file that is a link', '../../../../elsewhere/a.json', false),
  linkArm('a link to a folder beside a good trace', '../../../../elsewhere', true)];
await arms(LINK_ARMS);
await mutantLoses({ name: 'links under t/ let through', edits: [[HS, "          fail(\"trace-file\", \"\", \"t/\" & p", "          if false: fail(\"trace-file\", \"\", \"t/\" & p"]],
  arms: LINK_ARMS.map((a) => a.name) }, LINK_ARMS);
await arms([{ name: 'a schema that is not the writer\'s, for a withheld transaction',
  build: sideBuild({ txWithheld: B2D, files: { 'instructions.json': { schema: 'secret-fn-instructions/1', path: OWN } } }),
  needle: `this listing holds 1 ${FOREIGN}schema` }]);
await mutantLoses({ name: 'a side file that is not plain JSON let through', edits: [[SFR, '    if hidden.len > 0:\n', '    if false:\n'],
  [SFR, '      if stored.len > 0:\n', '      if false:\n']], arms: [27, 28, 29, 30].map((i) => SIDE_ARMS[i].name) }, SIDE_ARMS);
// A side file only the served tree holds, in a trace the site carries without it: named, and
// counted in the verdict. The publisher does the same further down.
const onlyServed = () => scenario((t) => {
  sideBuild({ files: { 'positions.json': sideSteps() } })(t);
  cpSync(join(t.site, TRACE), join(t.live, TRACE), { recursive: true });
  rmSync(join(t.site, TRACE, 'positions.json'));
});
const ONLY_SERVED = `[unchanged-trace] ${TRACE}/positions.json: present in the served tree only`;
{
  const out = join(WORK, 'only-served-verdict.json');
  const r = await run(onlyServed(), ['--verdict-out', out]);
  const v = JSON.parse(readFileSync(out, 'utf8'));
  ok(r.code === 0 && r.text.includes('ALARM') && r.text.includes(ONLY_SERVED) && v.verdict === 'pass' && v.alarms === 1,
    'a side file only the served tree holds: the check names it and passes, and its verdict counts one alarm', r.text);
}

// ── The publish runs behind this check's verdict (Static-Site-Architecture §2.1a) ──
// The real scan, over containers the pinned writer wrote, into the real publisher
// (`blocktracer-publish`, built from this checkout): a site that rebuilds generation 2
// over a served generation 1 is checked with `--verdict-out`, and the publisher is run
// with that verdict against the live copy as its store. Only a passing verdict for
// exactly the generation the site makes current switches the chain.
console.log('the publish switches only behind this check\'s verdict for exactly its generation (SEC-962)');
{
  const pubBin = join(WORK, 'blocktracer-publish');
  {
    const r = spawnSync('nim', ['c', '--hints:off', '--warnings:off', `--nimcache:${join(WORK, 'nimcache-publish')}`,
      `-o:${pubBin}`, join(REPO, 'src', 'blocktracer_publish.nim')], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 26 });
    if (r.status !== 0) console.log(r.stdout, r.stderr);
    assert.equal(r.status, 0, 'the publisher builds');
  }
  // Generation 1 served (no container); the site rebuilds the chain as `gen` and
  // carries the trace whose container is `spec`.
  const rebuild = (spec, gen = '2') => scenario((t) => {
    generation(t.origin, '1');
    generation(t.live, '1');
    txObject(t.live);
    withdraw(t.live);
    generation(t.site, gen);
    trace(t.site, spec);
  });
  const servedGen = (live) => JSON.parse(readFileSync(join(live, `d/${CHAIN}/current.json`), 'utf8')).generation;
  const publish = (t, verdict) => spawnSync(pubBin, ['--tree', t.site, '--backend', 'local', '--dest', t.live,
    '--chain', CHAIN, '--no-lease', '--quiet', '--container-scan-verdict', verdict], { encoding: 'utf8' });
  let vN = 0;
  const checked = async (t, extra = []) => {
    const verdict = join(WORK, `verdict-${vN++}.json`);
    const r = await run(t, ['--verdict-out', verdict, ...extra]);
    return { r, verdict };
  };

  const clean = rebuild(bytecodeOnly);
  const c = await checked(clean);
  const doc = JSON.parse(readFileSync(c.verdict, 'utf8'));
  const ctKey = `${TRACE}/trace.ct`;
  ok(c.r.code === 0 && doc.verdict === 'pass' && doc.findings.length === 0 && doc.generations[CHAIN] === '2',
     'CONTROL: the check passes a clean rebuilt generation and its verdict names generation 2');
  ok(doc.containers[ctKey] === `sha256:${createHash('sha256').update(readFileSync(join(clean.site, ctKey))).digest('hex')}`
     && doc.privatePathPatternsSha256 === createHash('sha256').update(readFileSync(PATTERNS)).digest('hex')
     && doc.privatePathAllowlistSha256 === createHash('sha256').update(readFileSync(ALLOWLIST)).digest('hex')
     && doc.checkerVersion.startsWith('served-trees/'),
     'the verdict binds the bytes of the container it judged, the patterns and the allow-list');
  const p = publish(clean, c.verdict);
  if (p.status !== 0) console.log(p.stdout, p.stderr);
  ok(p.status === 0 && servedGen(clean.live) === '2',
     'CONTROL: the publisher switches the chain behind that verdict');

  const PRIVATE = '/home/example-user/project/src/x.nr';
  for (const [what, spec, needle] of [
    ['a private-path value in a served container', { ...bytecodeOnly,
      body: bytecodeOnly.body.map((b, i) => (i === 3 ? { ...b, values: [{ name: 'opcode', value: { string: PRIVATE } }] } : b)) },
    '[private-path]'],
    ['a withheld class\'s debug data in a served container', withDebug(), '[withheld-debug-data]'],
    ['an undecodable served container', { ...withDebug(), truncate: 300 }, 'undecodable'],
  ]) {
    const t = rebuild(spec);
    const v = await checked(t);
    const said = publish(t, v.verdict);
    ok(failsWith(v.r, needle) && JSON.parse(readFileSync(v.verdict, 'utf8')).verdict === 'fail'
       && said.status !== 0 && said.stderr.includes('the container scan has not passed for generation 2')
       && said.stderr.includes(needle) && servedGen(t.live) === '1',
       `${what}: the check fails it, and the publish is refused naming it; generation 1 stays served`);
  }

  // THE PUBLISHER TAKES A VERDICT ONLY FROM THE CHECKER IT WAS BUILT WITH: the same
  // verdict, its checker version changed, is refused by name.
  {
    const t = rebuild(bytecodeOnly);
    const v = await checked(t);
    const vdoc = JSON.parse(readFileSync(v.verdict, 'utf8'));
    const theirs = vdoc.checkerVersion.replace('served-trees/', 'served-trees/0');
    const other = join(WORK, 'verdict-other-checker.json');
    writeFileSync(other, JSON.stringify({ ...vdoc, checkerVersion: theirs }));
    const r = publish(t, other);
    ok(v.r.code === 0 && r.status !== 0 && r.stderr.includes(`the verdict was reached by checker '${theirs}'`)
       && r.stderr.includes(`accepts only the checker it was built with ('${vdoc.checkerVersion}')`)
       && servedGen(t.live) === '1',
      'a passing verdict from another checker version is refused, naming both versions', r.stderr);
  }
  const gen3 = rebuild(bytecodeOnly, '3');
  const other = publish(gen3, c.verdict);
  ok(other.status !== 0 && other.stderr.includes("reached for generation 2 of chain 'aztec-testnet', not generation 3")
     && servedGen(gen3.live) === '1',
     'a passing verdict for ANOTHER generation does not switch this one');

  const refused = rebuild(bytecodeOnly);
  const stale = join(WORK, 'verdict-stale.json');
  cpSync(c.verdict, stale);
  const r2 = await run(refused, ['--verdict-out', stale, '--private-path-patterns', join(WORK, 'no-such-patterns.json')]);
  const after = publish(refused, stale);
  ok(r2.code === 2 && !existsSync(stale) && after.status !== 0
     && after.stderr.includes(`the container-scan verdict ${stale} cannot be read`) && servedGen(refused.live) === '1',
     'a check refused for a missing pattern file leaves no verdict (an earlier one is removed), and the publish is refused');
}

// ── The publisher runs the container scan itself (Static-Site-Architecture §2.1a) ──
// `blocktracer-publish` scans every container it serves IN PROCESS
// (`verify/publish_scan`) before the switch, with no verdict file at all: a clean
// generation switches, and a private-path value, a withheld class's debug data or an
// undecodable container refuses it. Two mutants of the publisher, built from a copy of
// the sources in this run's scratch directory, show the arms depend on the scan: one
// that skips the in-process scan lets the withheld debug data through, and one whose CLI
// sets no scanner refuses even the clean generation for want of a verdict.
console.log('the publisher scans the containers it serves in process, with no verdict file (SEC-962)');
{
  const pubBin = join(WORK, 'blocktracer-publish');
  const servedGen = (live) => JSON.parse(readFileSync(join(live, `d/${CHAIN}/current.json`), 'utf8')).generation;
  const rebuild = (spec, gen = '2') => scenario((t) => {
    generation(t.live, '1');
    txObject(t.live);
    withdraw(t.live);
    generation(t.site, gen);
    trace(t.site, spec);
  });
  const bare = (t, bin = pubBin) => spawnSync(bin, ['--tree', t.site, '--backend', 'local', '--dest', t.live,
    '--chain', CHAIN, '--no-lease', '--quiet'], { encoding: 'utf8' });
  const PRIVATE = '/home/example-user/project/src/x.nr';
  const dirtySpecs = [
    ['a private-path value', { ...bytecodeOnly,
      body: bytecodeOnly.body.map((b, i) => (i === 3 ? { ...b, values: [{ name: 'opcode', value: { string: PRIVATE } }] } : b)) },
    '[private-path]'],
    ['a withheld class\'s debug data', withDebug(), '[withheld-debug-data]'],
    ['an undecodable container', { ...withDebug(), truncate: 300 }, 'undecodable'],
    // A recording older than the reader: the control's own container, its metadata at version 6.
    ['a container whose metadata the reader does not read', { ...bytecodeOnly, metaDatVersion: 6 }, 'version 6'],
  ];
  const clean = rebuild(bytecodeOnly);
  const c = bare(clean);
  if (c.status !== 0) console.log(c.stdout, c.stderr);
  ok(c.status === 0 && servedGen(clean.live) === '2',
    'CONTROL: with no verdict file, the in-process scan passes a clean generation and the chain switches');
  for (const [what, spec, needle] of dirtySpecs) {
    const t = rebuild(spec);
    const r = bare(t);
    ok(r.status !== 0 && r.stderr.includes('the container scan has not passed for generation 2')
       && r.stderr.includes(needle) && (needle !== 'version 6' || r.stderr.includes(`(transaction ${TX})`))
       && servedGen(t.live) === '1',
       `${what} in a served container: the publish is refused by its own scan, naming it; generation 1 stays served`);
  }
  // THE SCAN RUNS BEFORE ANY WRITE, whatever the run switches: a run halted before its
  // pointer, and a tree whose chain switches nothing, are refused with the store (the
  // live copy) byte-identical, the lease namespace included.
  const storeBytes = (dir) => {
    const out = [];
    const walk = (d) => {
      for (const n of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, n.name);
        if (n.isDirectory()) walk(p); else out.push(`${p.slice(dir.length)}\0${readFileSync(p).toString('base64')}`);
      }
    };
    walk(dir);
    return out.sort().join('\n');
  };
  {
    const halted = rebuild(withDebug());
    const noSwitch = rebuild(withDebug());
    rmSync(join(noSwitch.site, `d/${CHAIN}/current.json`));
    const before = [storeBytes(halted.live), storeBytes(noSwitch.live)];
    const h = spawnSync(pubBin, ['--tree', halted.site, '--backend', 'local', '--dest', halted.live,
      '--chain', CHAIN, '--quiet', '--halt-before-pointer'], { encoding: 'utf8' });
    const s = spawnSync(pubBin, ['--tree', noSwitch.site, '--backend', 'local', '--dest', noSwitch.live,
      '--chain', CHAIN, '--quiet'], { encoding: 'utf8' });
    ok(h.status !== 0 && h.stderr.includes('[withheld-debug-data]') && storeBytes(halted.live) === before[0]
       && s.status !== 0 && s.stderr.includes('[withheld-debug-data]') && storeBytes(noSwitch.live) === before[1],
      'a run halted before its pointer, and a tree that switches nothing, are refused by the scan with the store unchanged');
  }
  // The mutants, built from a copy of the sources (the decoder's paths from the dev shell).
  const lib = process.env.CT_TRACE_FORMAT_NIM_SRC;
  const nimPaths = [`-p:${lib}/src`, ...(process.env.CT_NIM_EXTRA_PATHS ?? '').split(':').filter(Boolean).map((q) => `-p:${q}`)];
  const mutantPublisher = (name, file, from, to, more = []) => {
    const root = join(WORK, `publisher-${name}`);
    cpSync(join(REPO, 'src'), join(root, 'src'), { recursive: true });
    cpSync(HERE, join(root, 'tools', 'chain'), { recursive: true, filter: (q) => !q.startsWith(join(HERE, 'fixtures')) });
    const target = join(root, file);
    const before = readFileSync(target, 'utf8');
    assert.equal(before.split(from).length, 2, `the mutation "${name}" has one target in ${file}`);
    let after = before.replace(from, to);
    for (const [f2, t2] of more) {
      assert.equal(after.split(f2).length, 2, `the mutation "${name}" has one target in ${file}`);
      after = after.replace(f2, t2);
    }
    writeFileSync(target, after);
    const bin = join(root, 'blocktracer-publish');
    const r = spawnSync('nim', ['c', '--hints:off', '--warnings:off', ...nimPaths, `-p:${join(root, 'src')}`,
      `--nimcache:${join(root, 'nimcache')}`, `-o:${bin}`, join(root, 'src', 'blocktracer_publish.nim')],
    { encoding: 'utf8', maxBuffer: 1 << 26 });
    if (r.status !== 0) console.log(r.stdout, r.stderr);
    assert.equal(r.status, 0, `the mutant "${name}" builds`);
    return bin;
  };
  const skipped = mutantPublisher('scan skipped', 'src/blocktracer/publish/publisher.nim',
    '    result.findings.add scan.findings\n', '    discard scan\n');
  const leak = rebuild(withDebug());
  const m1 = bare(leak, skipped);
  ok(m1.status === 0 && servedGen(leak.live) === '2',
    'MUTANT (the in-process scan skipped): the withheld debug data is published and the chain switches (the arm goes red)');
  const unset = mutantPublisher('no scanner', 'src/blocktracer_publish.nim',
    '  opts.containerScanner = publishContainerScanner(', '  discard (');
  const m2 = bare(rebuild(bytecodeOnly), unset);
  ok(m2.status !== 0 && m2.stderr.includes('no container-scan verdict was given'),
    'MUTANT (the CLI sets no scanner): even the clean generation is refused for want of a verdict (the control goes red)');
  // ── --backend s3: A FAILING SCAN MAKES ZERO OBJECT-STORE WRITES ────────────────
  // The R2 workflows run the publisher with `--backend s3` and no verdict, so the
  // in-process scan is their gate. The publisher here is the real one and its S3 store
  // the real one (`S3ObjectStore`, which runs `aws` for every call). THE STAND-IN is
  // `aws` itself: no S3 endpoint is reachable from this suite, so a shim first on PATH
  // answers every read as an empty bucket (a listing with no keys, a 404 for an object)
  // and records every invocation. The claim is about which calls the publisher makes,
  // which the record shows exactly: no `put-object` (a lease, a pointer), no
  // `delete-object`, no `cp`/`sync`/`mv`/`rm` into the bucket.
  {
    const shimDir = join(WORK, 'aws-shim');
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(join(shimDir, 'aws'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$*" >> "$AWS_SHIM_LOG"',
      'case "$*" in',
      '  *list-objects-v2*IsTruncated*) echo \'{"keys": null, "truncated": false, "next": null}\'; exit 0 ;;',
      '  *list-objects-v2*) exit 0 ;;',
      '  *head-object*|*get-object*) echo "An error occurred (404) when calling the HeadObject operation: Not Found" >&2; exit 254 ;;',
      '  "s3 cp s3://"*) echo "An error occurred (NoSuchKey) when calling the GetObject operation: The specified key does not exist." >&2; exit 1 ;;',
      'esac',
      'exit 0', ''].join('\n'), { mode: 0o755 });
    const writes = (log) => log.split('\n').filter((l) => /put-object|delete-object/.test(l)
      || /^s3 (sync|mv|rm)\b/.test(l) || (/^s3 cp\b/.test(l) && !/^s3 cp s3:\/\//.test(l)));
    let sN = 0;
    const s3Publish = (t, bin = pubBin) => {
      const log = join(WORK, `aws-${sN++}.log`);
      writeFileSync(log, '');
      const r = spawnSync(bin, ['--tree', t.site, '--backend', 's3', '--bucket', 'scan-gate-bucket',
        '--endpoint', 'http://127.0.0.1:9', '--chain', CHAIN, '--quiet'], { encoding: 'utf8',
        env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}`, AWS_SHIM_LOG: log } });
      return { ...r, log: readFileSync(log, 'utf8') };
    };
    // The bucket starts empty, so the site carries everything the scan reads: the
    // generation, the transaction's facts and the class's withdrawal.
    const s3Tree = (spec) => scenario((t) => {
      generation(t.site, '2');
      txObject(t.site);
      withdraw(t.site);
      trace(t.site, spec);
    });
    const dirty = s3Publish(s3Tree(withDebug()));
    ok(dirty.status !== 0 && dirty.stderr.includes('[withheld-debug-data]') && dirty.log.trim().length > 0
       && writes(dirty.log).length === 0,
      '--backend s3, the scan failing: refused, and the publisher made no write to the bucket (no lease, put or delete)',
      `${dirty.stderr}\n${dirty.log}`);
    const clean = s3Publish(s3Tree(bytecodeOnly));
    ok(writes(clean.log).length > 0,
      'CONTROL: --backend s3 with a passing scan does write (the record sees writes when there are any)', clean.log);
    const late = mutantPublisher('scan after the first write', 'src/blocktracer/publish/publisher.nim',
      '  let (prefetched, alarms) = assertRunScanned(store, treeDir, chains, opts)\n  if opts.afterScan != nil: opts.afterScan()\n  var done = initHashSet[string]()\n',
      '  var prefetched: StoredBytes\n  var alarms: seq[ServedObjectFinding]\n  var done = initHashSet[string]()\n',
      [['        "chain \'" & chain & "\' is locked by another publisher (lease held)")\n',
        '        "chain \'" & chain & "\' is locked by another publisher (lease held)")\n' +
        '    (prefetched, alarms) = assertRunScanned(store, treeDir, chains, opts)\n']]);
    const m3 = s3Publish(s3Tree(withDebug()), late);
    ok(m3.status !== 0 && writes(m3.log).some((l) => l.includes('_leases/')),
      'MUTANT (the scan after the lease): the failing scan still refuses, but the lease was already written (the arm goes red)',
      m3.log);
  }

  // ── A TRANSACTION THE SERVED GENERATION WITHHOLDS, judged as the served-tree check
  // judges it (Source-Resolution §4.4): its txstate's `sourceWithheld` in the generation
  // the chain will serve (`servedSourceWithheld`) withholds every class it ran, though
  // the class is admitted through other transactions (its pointer names a bundle), and
  // no allow-listed upstream path excuses anything in its containers.
  {
    const doubted = (spec, withheld) => scenario((t) => {
      generation(t.live, '1');
      txObject(t.live);
      admit(t.live);
      generation(t.site, '2', { withheld });
      trace(t.site, spec);
    });
    const d = doubted(withDebug(), 'executed-class-unpinned');
    const chk = await run(d);
    const r = bare(d);
    ok(failsWith(chk, '[withheld-debug-data]') && r.status !== 0 && r.stderr.includes('[withheld-debug-data]')
       && servedGen(d.live) === '1',
      'a doubted transaction whose class is admitted elsewhere: the check fails its debug data, and so does the publisher\'s own scan');
    const u = doubted(withDebug(), OMIT);
    const ru = bare(u);
    ok(ru.status !== 0 && ru.stderr.includes('[withheld-debug-data]') && servedGen(u.live) === '1',
      'a txstate that states nothing for the transaction withholds it too: refused');
    const c = doubted(withDebug(), null);
    const cc = await run(c);
    const rc = bare(c);
    ok(cc.code === 0 && rc.status === 0 && servedGen(c.live) === '2',
      'CONTROL: the same transaction, not withheld, with its class admitted: the check passes and the chain switches',
      `${cc.text}\n${rc.stderr}`);
    const upTree = (withheld) => scenario((t) => {
      generation(t.live, '1');
      put(t.live, UP_FACTS, upFacts());
      admit(t.live, P_CLS);
      generation(t.site, '2', { withheld });
      trace(t.site, upSpec());
    });
    const ue = bare(upTree('executed-class-unpinned'));
    ok(ue.status !== 0 && ue.stderr.includes(`is not excused here: transaction ${TX} is withheld by the generation the chain will serve (executed-class-unpinned)`),
      'an allow-listed upstream path in a withheld transaction\'s container is not excused: refused', ue.stderr);
    const uc = upTree(null);
    const ucr = bare(uc);
    ok(ucr.status === 0 && servedGen(uc.live) === '2',
      'CONTROL: the same upstream paths, the transaction not withheld: excused, and the chain switches', ucr.stderr);
    const ignores = mutantPublisher('served txstate ignored', 'src/blocktracer/verify/publish_scan.nim',
      '        if txWithheld.len > 0:\n          subject.withheld.incl cls\n          continue\n', '');
    const md = doubted(withDebug(), 'executed-class-unpinned');
    const mr = bare(md, ignores);
    ok(mr.status === 0 && servedGen(md.live) === '2',
      'MUTANT (the served txstate not consulted): the doubted transaction\'s debug data is published (the arm goes red)');
  }

  // ── THE OBJECTS BESIDE A WITHHELD TRANSACTION'S CONTAINER (Source-Resolution §4.4):
  // the publisher's own scan judges every trace directory it writes into with the
  // served-tree check's rules (`verify/served_trace_rules`), so a position stream, a call
  // frame from debug information, a recommended bundle or a source-level claim served
  // for a withheld transaction refuses the publish, as it fails the check. The container
  // in each arm carries no debug data, so the object beside it is the only finding.
  {
    const FRAME = { name: 'Foo::bar', depth: 1, step: 0, path: '/contracts/foo/src/main.nr', line: 5, args: [] };
    const withObjects = (b2d, { files = {}, sourceBundles = {}, manifest = {}, facts = null } = {}) => scenario((t) => {
      generation(t.live, '1');
      // Facts that refuse the class's binding go with its withdrawal (a pointer naming a
      // bundle for a refused class is its own finding); otherwise the class is admitted.
      if (facts) { put(t.live, `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`, facts); withdraw(t.live); } else {
        txObject(t.live);
        admit(t.live);
      }
      generation(t.site, '2', { withheld: b2d });
      trace(t.site, bytecodeOnly, { sourceBundles, files });
      const m = JSON.parse(readFileSync(join(t.site, TRACE, 'manifest.json'), 'utf8'));
      put(t.site, `${TRACE}/manifest.json`, { ...m, ...manifest });
    });
    const B2D_ARMS = [
      ['a position stream', { files: { 'positions.json': { positioned: 1, paths: ['/contracts/foo/src/main.nr'] } } },
        'a position stream is published beside its container'],
      ['a call frame from debug information', { files: { 'calltrace.json': { frame: [FRAME] } } },
        'call frame(s) carry debug information'],
      ['a recommended source bundle', { sourceBundles: { [CLS]: 'sha1:0123456789abcdef0123456789abcdef01234567' } },
        'this manifest recommends 1 source bundle(s)'],
      ['a source-level claim', { manifest: { execution: { sourceLevel: true } } }, 'this manifest claims sourceLevel'],
    ];
    for (const [what, over, needle] of B2D_ARMS) {
      const t = withObjects('executed-class-unpinned', over);
      const chk = await run(t);
      const r = bare(t);
      ok(failsWith(chk, '[withheld-trace]') && chk.text.includes(needle) && r.status !== 0
         && r.stderr.includes('[withheld-trace]') && r.stderr.includes(needle) && servedGen(t.live) === '1',
        `${what} served for a transaction the served txstate withholds: the check fails it and the publisher refuses it`,
        `${chk.text}\n${r.stderr}`);
    }
    const ctl = withObjects('executed-class-unpinned');
    const ctlR = bare(ctl);
    ok(ctlR.status === 0 && servedGen(ctl.live) === '2',
      'CONTROL: the withheld transaction with nothing beside its container but its manifest: the chain switches', ctlR.stderr);
    const wFactsOf = (replay) => ({ chain: CHAIN, codeEdges: [{ address: A, codeHash: CLS }],
      native: { replay: { sourceWithheld: 'executed-class-unpinned',
        artifacts: [{ address: A, contractClassId: CLS, bindingRefusal: 'executed-class-unpinned' }], ...replay } } });
    const EC_ARMS = [
      ['a position stream that positions something', { files: { 'positions.json': { positioned: 2, paths: ['/x.nr'] } } },
        'serves source positions for a transaction whose facts withhold source'],
      ['a call frame with a source-level name', { files: { 'calltrace.json': { frame: [FRAME] } } },
        'frame(s) with a source-level function name'],
      ['the facts claiming source level', { facts: wFactsOf({ sourceLevel: true }) },
        'claims native.replay.sourceLevel while native.replay.sourceWithheld is set'],
    ];
    for (const [what, over, needle] of EC_ARMS) {
      const t = withObjects(null, { facts: wFactsOf({}), ...over });
      const chk = await run(t);
      const r = bare(t);
      ok(failsWith(chk, '[executed-class]') && chk.text.includes(needle) && r.status !== 0
         && r.stderr.includes('[executed-class]') && r.stderr.includes(needle) && servedGen(t.live) === '1',
        `${what}, for a transaction whose facts withhold source: the check fails it and the publisher refuses it`,
        `${chk.text}\n${r.stderr}`);
    }
    const ecCtl = withObjects(null, { facts: wFactsOf({}) });
    const ecR = bare(ecCtl);
    ok(ecR.status === 0 && servedGen(ecCtl.live) === '2',
      'CONTROL: the transaction whose facts withhold source, serving none: the chain switches', ecR.stderr);
    // Mutants: the publisher's trace-directory pass removed, and each shared rule disabled.
    const MUTANTS = [
      ['the trace-directory pass removed', 'src/blocktracer/verify/publish_scan.nim',
        '  for d, bySide in dirs:\n', '  for d, bySide in initOrderedTable[string, bool]():\n', B2D_ARMS[0], 'executed-class-unpinned'],
      ['the position-stream rule disabled', STR, '  if read(dir & "/positions.json").present:\n', '  if false:\n',
        B2D_ARMS[0], 'executed-class-unpinned'],
      ['the debug-frame rule disabled', STR,
        '      if f.kind == JObject and frameFromDebug(f{"name"}, f{"path"}, f{"line"}, f{"args"}):\n', '      if false:\n',
        B2D_ARMS[1], 'executed-class-unpinned'],
      ['the recommended-bundle rule disabled', STR,
        '  if sb != nil and sb.kind == JObject and sb.len > 0:\n    result.add (dir & "/manifest.json", why & " and this manifest recommends "',
        '  if false:\n    result.add (dir & "/manifest.json", why & " and this manifest recommends "', B2D_ARMS[2], 'executed-class-unpinned'],
      ['the source-level-claim rule disabled', STR,
        '  if manifest != nil and manifest.kind == JObject and manifest{"execution"}{"sourceLevel"}.getBool:\n',
        '  if false:\n', B2D_ARMS[3], 'executed-class-unpinned'],
      ['the executed-class positions rule disabled', STR, '    if not none: result.add (posRel,',
        '    if false: result.add (posRel,', EC_ARMS[0], null],
    ];
    for (const [name, file, from, to, [what, over], b2d] of MUTANTS) {
      const bin = mutantPublisher(name, file, from, to);
      const t = withObjects(b2d, b2d ? over : { facts: wFactsOf({}), ...over });
      const r = bare(t, bin);
      ok(r.status === 0 && servedGen(t.live) === '2',
        `MUTANT (${name}): ${what} is published (the arm goes red)`, r.stderr);
    }
  }

  // ── THE SIDE FILES, BY THE PUBLISHER ─────────────────────────────────────────────
  // The same arms as the check's, refused before anything is written. An object the origin
  // ALREADY serves, unchanged by the run, is named (stderr, and the report) and does not
  // refuse: the refusal would not take it away and would stop every later publish.
  {
    const PS = 'src/blocktracer/verify/publish_scan.nim';
    const storeOf = (dir) => createHash('sha256').update(readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort()
      .map((f) => `${f} ${createHash('sha256').update(readFileSync(f)).digest('hex')}`).join('\n')).digest('hex');
    // The check prints `[rule] object: what`, the publisher `object: [rule] what`.
    const said = (needle) => needle.replace(/^(\[[a-z-]+\]) (\S+): /, '$2: $1 ');
    for (const a of SIDE_ARMS) {
      const t = scenario(a.build);
      const before = storeOf(t.live);
      const r = bare(t);
      ok(r.status === 1 && r.stderr.includes(said(a.needle)) && !r.stderr.includes('ALARM') && storeOf(t.live) === before,
        `${a.name}: the publisher refuses it and writes nothing`, r.stderr);
    }
    for (const [what, over] of SIDE_CLEAN) {
      const t = scenario(sideBuild(over));
      const r = bare(t);
      ok(r.status === 0 && servedGen(t.live) === '2' && !r.stderr.includes('ALARM'), `CONTROL: ${what}: the chain switches`, r.stderr);
    }
    const HOST = SIDE['a host path among a position stream\'s paths'];
    const served = (over = HOST.over) => scenario((t) => { sideBuild(over)(t); cpSync(join(t.site, TRACE), join(t.live, TRACE), { recursive: true }); });
    const report = join(WORK, 'side-report.json');
    const goesOn = (t, needle, bin = pubBin, count = 1) => {
      const at = `${TRACE}/positions.json`;
      const kept = readFileSync(join(t.live, at), 'utf8');
      const r = spawnSync(bin, ['--tree', t.site, '--backend', 'local', '--dest', t.live, '--chain', CHAIN, '--no-lease', '--quiet',
        '--report', report], { encoding: 'utf8' });
      const named = r.status === 0 ? JSON.parse(readFileSync(report, 'utf8')).chains[0].sideFilesAlreadyServed : [];
      return { r, good: r.status === 0 && servedGen(t.live) === '2' && r.stderr.includes('ALARM: already served') && r.stderr.includes(said(needle))
        && !r.stderr.includes(SIDE_HOST) && named.length === count && named.every((x) => x.includes(at)) && readFileSync(join(t.live, at), 'utf8') === kept };
    };
    const same = goesOn(served(), HOST.needle);
    ok(same.good, 'already served with the same bytes: named in stderr and the report, and the chain switches', same.r.stderr);
    const left = served();
    rmSync(join(left.site, TRACE, 'positions.json'));
    // Two alarms: what it holds, and that only the origin holds it.
    const leftChecked = await run(left);
    ok(leftChecked.code === 0 && leftChecked.text.includes(ONLY_SERVED) && leftChecked.text.includes(HOST.needle),
      'served by the origin and absent from the tree: the check names it and passes too', leftChecked.text);
    const leftover = goesOn(left, HOST.needle, pubBin, 2);
    ok(leftover.good, 'served by the origin and absent from the tree: named in stderr and the report, and the chain switches', leftover.r.stderr);
    const only = goesOn(onlyServed(), `${TRACE}/positions.json: [unchanged-trace] present in the served tree only`);
    ok(only.good, 'only the origin holds it, and nothing in it is refused: named all the same, and the chain switches', only.r.stderr);
    const stray = served({ files: { 'notes.json': { a: 1 } } });
    const rs2 = bare(stray);
    ok(rs2.status === 0 && servedGen(stray.live) === '2' && rs2.stderr.includes(`ALARM: already served, not written again: ${TRACE}/notes.json: [trace-file]`),
      'a file of no known kind already served with the same bytes: named, and the chain switches', rs2.stderr);
    // The origin lists it and cannot return it: named, and not called broken.
    const unread = served();
    rmSync(join(unread.site, TRACE, 'positions.json'));
    chmodSync(join(unread.live, TRACE, 'positions.json'), 0o000);
    const ru = bare(unread);
    chmodSync(join(unread.live, TRACE, 'positions.json'), 0o600);
    ok(ru.status === 0 && servedGen(unread.live) === '2' && ru.stderr.includes(`the origin holds this file of trace ${TRACE} and did not return it in three tries`)
      && !ru.stderr.includes('does not parse'), 'served by the origin and unreadable: named, and the chain switches', ru.stderr);
    // No name of an object makes its finding one about an object already served.
    const odd = scenario(sideBuild());
    cpSync(join(odd.site, TRACE, 'trace.ct'), join(odd.site, 't', '[already served] x.ct'));
    const rk = bare(odd);
    ok(rk.status === 1 && servedGen(odd.live) === '1', 'a new container under an odd name, which no manifest names: refused', rk.stderr);
    const second = served();
    put(second.site, `${TRACE}/instructions.json`, { path: OWN, note: SIDE_HOST });
    const rn = bare(second);
    ok(rn.status === 1 && rn.stderr.includes(said(SIDE['a host path in an instruction listing'].needle)) && servedGen(second.live) === '1',
      'one already served and one new: the new one refuses the run', rn.stderr);
    const differs = served();
    put(differs.site, `${TRACE}/positions.json`, sideSteps({ paths: [SIDE_HOST, SIDE_HOST] }));
    const rd = bare(differs);
    ok(rd.status === 1 && servedGen(differs.live) === '1' && rd.stderr.includes('the origin already holds different bytes'),
      'served with other bytes than the tree\'s: refused', rd.stderr);
    // The run is refused for the bytes that differ, and what the new copy holds is named as a
    // finding about a new object, never as one about an object already served.
    const changed = () => { const t = served(); put(t.live, `${TRACE}/positions.json`, sideSteps()); return t; };
    const linesOf = (r, alarm) => r.stderr.split('\n').filter((l) => l.startsWith('ALARM') === alarm).join('\n');
    const ct = changed();
    const rc = bare(ct);
    ok(rc.status === 1 && servedGen(ct.live) === '1' && linesOf(rc, false).includes(said(HOST.needle)) && !linesOf(rc, true).includes(said(HOST.needle)),
      'a changed copy of a served file: its finding refuses the run, and no alarm names it', rc.stderr);
    const oldRule = scenario((t) => { sideBuild({ txWithheld: B2D, files: { 'positions.json': sideSteps() } })(t); cpSync(join(t.site, TRACE), join(t.live, TRACE), { recursive: true }); });
    const ro = bare(oldRule);
    ok(ro.status === 1 && ro.stderr.includes('a position stream is published beside its container') && servedGen(oldRule.live) === '1',
      'a rule that refused before still refuses an object already served', ro.stderr);
    // A withheld class's source bundles, in the tree and in the origin.
    const bundleSaid = (a) => `${a.obj}: [source-bundle] ${BUNDLE_WHY}${a.why}`;
    for (const a of BUNDLE_ARMS) {
      const t = scenario(a.build);
      const before = storeOf(t.live);
      const r = bare(t);
      ok(r.status === 1 && r.stderr.includes(bundleSaid(a)) && !r.stderr.includes('only_in_the_kept_bundle') && storeOf(t.live) === before,
        `${a.name}: the publisher refuses it, quotes nothing of it and writes nothing`, r.stderr);
    }
    const shut = scenario(BUNDLE_CLEAN[2][1]);
    chmodSync(join(shut.live, KEPT_BUNDLE), 0o000);
    const rshut = bare(shut);
    chmodSync(join(shut.live, KEPT_BUNDLE), 0o600);
    ok(rshut.status === 1 && rshut.stderr.includes(`${KEPT_BUNDLE}: [source-bundle] ${BUNDLE_WHY}cannot be read back`) && servedGen(shut.live) === '1',
      'a withheld class\'s bundle that the origin holds and does not return: refused', rshut.stderr);
    for (const [what, build] of BUNDLE_CLEAN) {
      const t = scenario(build);
      const r = bare(t);
      ok(r.status === 0 && servedGen(t.live) === '2', `CONTROL: ${what}: the chain switches`, r.stderr);
    }
    const passedOver = mutantPublisher('an unreadable source bundle passed over', PS, 'if not unusableNamed.containsOrIncl(key): fail(key, what)', 'discard unusableNamed.containsOrIncl(key)');
    for (const a of BUNDLE_ARMS) {
      const t = scenario(a.build);
      const r = bare(t, passedOver);
      ok(r.status === 0 && servedGen(t.live) === '2', `MUTANT (an unreadable source bundle passed over): ${a.name}: the chain switches (the arm goes red)`, r.stderr);
    }
    // A form the rule does not know, by the publisher.
    for (const a of [...FORM_ARMS.map((x) => ({ ...x, said: `${x.at ?? SIDE_FACTS_AT}: [executed-class] ${x.why}` })), ...ADDRESS_ARMS.map((x) => ({ ...x, said: ADDRESS_WHY })),
      ...HIDDEN_ARMS.map((x) => ({ ...x, said: bundleSaid(x) })), ...FACTS_ARMS.map((x) => ({ ...x, said: x.needle }))]) {
      const t = scenario(a.build);
      const before = storeOf(t.live);
      const r = bare(t);
      ok(r.status === 1 && r.stderr.includes(a.said) && storeOf(t.live) === before, `${a.name}: the publisher refuses it and writes nothing`, r.stderr);
    }
    for (const [what, build] of [...FORM_CLEAN, ...ADDRESS_CLEAN, ...FACTS_CLEAN]) {
      const t = scenario(build);
      const r = bare(t);
      ok(r.status === 0 && servedGen(t.live) === '2', `CONTROL: ${what}: the chain switches`, r.stderr);
    }
    for (const [name, [file, from, to], list] of [['a replay in an unknown form passed over', NO_FORM, FORM_ARMS], ['an address in an unknown form passed over', NO_ADDRESS, ADDRESS_ARMS],
      ['a hidden part of a bundle passed over', NO_HIDDEN, HIDDEN_ARMS], ['the facts\' withholding not asked for the classes', FACTS_ASIDE(PS), FACTS_ARMS]]) {
      const bin = mutantPublisher(name, file, from, to);
      for (const a of list) {
        const t = scenario(a.build);
        const r = bare(t, bin);
        ok(r.status === 0 && servedGen(t.live) === '2', `MUTANT (${name}): ${a.name}: the chain switches (the arm goes red)`, r.stderr);
      }
    }
    // The same forms in a frame, a refused artifact and the state entries, by the publisher.
    for (const a of LATER_ARMS) {
      const t = scenario(a.build);
      const before = storeOf(t.live);
      const r = bare(t);
      ok(r.status === 1 && r.stderr.includes(a.gate ?? said(a.needle)) && storeOf(t.live) === before, `${a.name}: the publisher refuses it and writes nothing`, r.stderr);
    }
    for (const [what, build] of LATER_CLEAN.filter(([, , gate]) => !gate)) {
      const t = scenario(build);
      const r = bare(t);
      ok(r.status === 0 && servedGen(t.live) === '2', `CONTROL: ${what}: the chain switches`, r.stderr);
    }
    for (const [name, [file, from, to, more], list] of LATER_FAULTS) {
      const bin = mutantPublisher(name, file, from, to, more);
      for (const a of list.filter((x) => !x.gate)) {
        const t = scenario(a.build);
        const r = bare(t, bin);
        ok(r.status === 0 && servedGen(t.live) === '2', `MUTANT (${name}): ${a.name}: the chain switches (the arm goes red)`, r.stderr);
      }
    }
    for (const [name, file, from, to, arm, more] of [
      ['side files the patterns match', SFR, '    if plain > 0:\n', '    if false:\n', 0],
      ['the names of members', SFR, '      for k, x in node:\n        text(k, false)\n', '      for k, x in node:\n', 3,
        [['      if stored.len > 0:\n', '      if false:\n']]],
      ['side files that do not parse', SFR, '      result.add (chain, rel, "does not parse as JSON,', '      if false: result.add (chain, rel, "does not parse as JSON,', 4],
      ['members of a listing', STR, '  acc.foreignMembers(at, why, "listing",', '  if false: acc.foreignMembers(at, why, "listing",', 5],
      ['the path of a listing', STR, '     (p.kind != JString or own.len == 0 or p.getStr.toLowerAscii != own):\n    acc.add', '     false:\n    acc.add', 6],
      ['a call trace that is no object', STR, '    result.add (at, why & " and this file does not parse', '    if false: result.add (at, why & " and this file does not parse', 7],
      ['frames of a withheld class', STR, '      if unbound > 0:\n        result.add (cfAt,', '      if false:\n        result.add (cfAt,', 8],
      ['steps of a withheld class', STR, '  if unbound > 0:\n    result.add (posAt,', '  if false:\n    result.add (posAt,', 9,
        [['  if unused > 0:\n', '  if false:\n']]],
      ['lines of steps without a path', STR, '  for c, name in ["pathId", "line", "column"]:\n', '  for c, name in ["pathId", "-", "-"]:\n', 11],
      ['paths that no step uses', STR, '  if unused > 0:\n', '  if false:\n', 12],
      ['other members of a call trace', STR, '  result.foreignMembers(at, why, "call trace", foreign)\n', '  discard foreign\n', 13],
      ['files of no known kind', PS, '    if k.startsWith("t/") and traceFileKind(k) == tfUnknown:\n', '    if false:\n', 15],
      ['the manifest\'s texts', SFR, 'const TraceJsonFiles* = ["manifest.json", ', 'const TraceJsonFiles* = [', 17],
      ['new objects taken for served ones', PS, '    if outcome != foFound: return false\n', '    if outcome != foFound: return true\n', 0],
    ]) {
      const a = SIDE_ARMS[arm];
      const t = scenario(a.build);
      const r = bare(t, mutantPublisher(name, file, from, to, more));
      ok(r.status === 0 && servedGen(t.live) === '2', `MUTANT (${name}): ${a.name}: the chain switches (the arm goes red)`, r.stderr);
    }
    const never = goesOn(served(), HOST.needle, mutantPublisher('served objects taken for new ones', PS,
      '    if outcome != foFound: return false\n', '    return false\n'));
    const taken = bare(changed(), mutantPublisher('changed objects taken for served ones', PS,
      '    try: readFile(v.tree / obj) == data except CatchableError: false\n', '    true\n'));
    ok(linesOf(taken, true).includes(said(HOST.needle)) && !linesOf(taken, false).includes(said(HOST.needle)),
      'MUTANT (changed objects taken for served ones): it is only an alarm (the arm goes red)', taken.stderr);
    ok(!never.good && never.r.status === 1, 'MUTANT (served objects taken for new ones): the run is refused (the arm goes red)', never.r.stderr);
  }

  // ── THE SCAN'S INPUTS ARE THE COMMITTED FILES, AND NOTHING ELSE ─────────────────
  // `--private-path-patterns` and `--private-path-allowlist` are refused by name (exit 2,
  // nothing read or written); a lookalike the CLI does not know changes nothing the scan
  // reads, so a private path is still refused under the committed patterns; and
  // scanned-publish.mjs refuses to pass either.
  {
    const permissive = join(WORK, 'permissive-patterns.json');
    writeFileSync(permissive, `${JSON.stringify({ format: 'blocktracer/private-path-patterns@1', patterns: [] })}\n`);
    const PRIVATE_SPEC = { ...bytecodeOnly,
      body: bytecodeOnly.body.map((b, i) => (i === 3 ? { ...b, values: [{ name: 'opcode', value: { string: '/home/example-user/project/src/x.nr' } }] } : b)) };
    for (const args of [['--private-path-patterns', permissive], ['--private-path-allowlist', permissive],
      [`--private-path-patterns=${permissive}`]]) {
      const t = rebuild(PRIVATE_SPEC);
      const r = spawnSync(pubBin, ['--tree', t.site, '--backend', 'local', '--dest', t.live, '--chain', CHAIN,
        '--no-lease', '--quiet', ...args], { encoding: 'utf8' });
      ok(r.status === 2 && r.stderr.includes(`--${args[0].replace(/^--/, '').split('=')[0]}`) && r.stderr.includes('removed')
         && servedGen(t.live) === '1',
        `${args.join(' ').replace(permissive, 'FILE')}: refused by name with exit 2, nothing published`, r.stderr);
    }
    const typo = rebuild(PRIVATE_SPEC);
    const tr = spawnSync(pubBin, ['--tree', typo.site, '--backend', 'local', '--dest', typo.live, '--chain', CHAIN,
      '--no-lease', '--quiet', '--private-path-pattern', permissive], { encoding: 'utf8' });
    ok(tr.status !== 0 && tr.stderr.includes('[private-path]') && servedGen(typo.live) === '1',
      'an option the CLI does not know changes no input: the committed patterns still refuse the private path', tr.stderr);
    const sp = spawnSync(process.execPath, [join(HERE, 'scanned-publish.mjs'), '--publish-bin', pubBin, '--',
      '--tree', typo.site, '--backend', 'local', '--dest', typo.live, '--private-path-patterns', permissive], { encoding: 'utf8' });
    ok(sp.status === 2 && sp.stderr.includes('--private-path-patterns') && servedGen(typo.live) === '1',
      'scanned-publish.mjs refuses publisher arguments naming a scan input', sp.stderr);
    const lax = mutantPublisher('override accepted', 'src/blocktracer_publish.nim',
      '        stderr.writeLine removedScanInput(key)\n        quit 2\n', '        discard\n');
    const mt = rebuild(PRIVATE_SPEC);
    const mr = spawnSync(lax, ['--tree', mt.site, '--backend', 'local', '--dest', mt.live, '--chain', CHAIN,
      '--no-lease', '--quiet', '--private-path-patterns', permissive], { encoding: 'utf8' });
    ok(mr.status !== 2, 'MUTANT (the removed option accepted): it is no longer refused by name (the arms go red)', mr.stderr);
  }

  // ── THE BYTES THE ORIGIN WILL SERVE ARE THE BYTES THE SCAN JUDGED ───────────────
  // A container the origin already holds is never overwritten, so a stored copy that
  // differs from the tree's (here: one carrying a withheld class's debug data, under a
  // clean tree) would stay served behind a scan of the tree's bytes. The run is refused.
  {
    const differing = () => {
      const t = rebuild(bytecodeOnly);
      writeContainer(join(t.live, TRACE, 'trace.ct'), withDebug());
      return t;
    };
    const t = differing();
    const r = bare(t);
    ok(r.status !== 0 && r.stderr.includes(`container ${TRACE}/trace.ct: the origin already holds different bytes`)
       && servedGen(t.live) === '1',
      'a stored container whose bytes differ from the tree\'s: refused, and generation 1 stays served', r.stderr);
    // The origin's copy is written from the same spec, by the same (byte-deterministic)
    // writer: the bytes are equal because the writer is, not because a file was copied.
    const same = rebuild(bytecodeOnly);
    writeContainer(join(same.live, TRACE, 'trace.ct'), bytecodeOnly);
    const rs = bare(same);
    ok(rs.status === 0 && servedGen(same.live) === '2',
      'CONTROL: the same container already stored with the tree\'s bytes: the chain switches', rs.stderr);
    const blind = mutantPublisher('stored bytes not compared', 'src/blocktracer/publish/publisher.nim',
      '  result.findings.add conflicts.findings\n', '');
    const m = differing();
    const mr = bare(m, blind);
    ok(servedGen(m.live) === '2',
      'MUTANT (the stored bytes not compared): the chain switches over the stored debug data (the arm goes red)', mr.stderr);
  }

  // ── EVERY OTHER OBJECT THE ORIGIN KEEPS IS JUDGED AS STORED ─────────────────────
  // Facts, manifests, position streams and every other object the run skips because
  // the origin holds it stay served as the origin holds them, so the in-process scan
  // reads THOSE bytes (`storedCopiesKept`), before any write; one the origin holds and
  // cannot return refuses the run. Here the tree is clean and the stored copy is not:
  // stored facts that map the container's address to a withheld class, and a stored
  // manifest that does not name the container.
  {
    const CLS2 = `0x${hex('class-shown')}`;
    const kept = ({ facts = null, manifest = null } = {}) => scenario((t) => {
      generation(t.live, '1');
      withdraw(t.live);
      if (facts) put(t.live, `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`, facts);
      if (manifest) put(t.live, `${TRACE}/manifest.json`, manifest);
      generation(t.site, '2');
      txObject(t.site, [{ address: A, codeHash: CLS2 }]);
      admit(t.site, CLS2);
      trace(t.site, withDebug());
    });
    const STALE_FACTS = { chain: CHAIN, codeEdges: [{ address: A, codeHash: CLS }] };
    const STALE_MANIFEST = { schema: 1, chain: CHAIN, tx: TX, sourceBundles: {}, container: { file: 'other.ct' } };
    const arms = [
      ['facts mapping its address to a withheld class', { facts: STALE_FACTS }, '[withheld-debug-data]'],
      // A stored trace object is judged as one unit with its container: one that differs
      // from the tree's is refused by the read-back itself (`storedTraceConflicts`).
      ['a manifest that does not name the container', { manifest: STALE_MANIFEST },
        `trace object ${TRACE}/manifest.json: the origin already holds different bytes`],
    ];
    for (const [what, over, needle] of arms) {
      const t = kept(over);
      const before = storeBytes(t.live);
      const r = bare(t);
      ok(r.status !== 0 && r.stderr.includes('the container scan has not passed') && r.stderr.includes(needle)
         && storeBytes(t.live) === before && servedGen(t.live) === '1',
        `stored ${what}, under a clean tree: refused by the scan of the stored copy, the store unchanged`, r.stderr);
    }
    const same = kept();
    for (const rel of [`d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`, `${TRACE}/manifest.json`]) {
      mkdirSync(dirname(join(same.live, rel)), { recursive: true });
      writeFileSync(join(same.live, rel), readFileSync(join(same.site, rel)));
    }
    const rs = bare(same);
    ok(rs.status === 0 && servedGen(same.live) === '2',
      'CONTROL: the facts and manifest already stored with the tree\'s bytes: the chain switches', rs.stderr);
    const benign = kept({ facts: { chain: CHAIN, codeEdges: [{ address: A, codeHash: CLS2 }], note: 'stored earlier' } });
    const rb = bare(benign);
    ok(rb.status === 0 && servedGen(benign.live) === '2'
       && readFileSync(join(benign.live, `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`), 'utf8').includes('stored earlier'),
      'stored facts that differ and pass: judged as stored, the chain switches and the stored copy stays served', rb.stderr);
    const locked = kept({ facts: STALE_FACTS });
    const factsPath = join(locked.live, `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`);
    chmodSync(factsPath, 0o000);
    const rl = bare(locked);
    chmodSync(factsPath, 0o644);
    ok(rl.status !== 0 && rl.stderr.includes('could not be read back') && servedGen(locked.live) === '1',
      'stored facts the origin holds and cannot return: refused, naming the object', rl.stderr);
    const treeOnly = mutantPublisher('kept copies judged from the tree', 'src/blocktracer/publish/publisher.nim',
      '    let fromStore = storedCopiesKept(store, served, opts)\n', '    let fromStore = initHashSet[string]()\n');
    {
      const [what, over] = arms[0];
      const t = kept(over);
      const r = bare(t, treeOnly);
      ok(r.status === 0 && servedGen(t.live) === '2',
        `MUTANT (the kept copies judged from the tree): the chain switches over stored ${what} (the arm goes red)`, r.stderr);
    }
    const unitless = mutantPublisher('trace objects not read back', 'src/blocktracer/publish/publisher.nim',
      'served.filterIt(it.startsWith("t/") or it.endsWith(".ct"))', 'served.filterIt(it.endsWith(".ct"))');
    {
      const [what, over] = arms[1];
      const t = kept(over);
      const r = bare(t, unitless);
      ok(r.status === 0 && servedGen(t.live) === '2',
        `MUTANT (only containers read back): the chain switches over stored ${what} (the arm goes red)`, r.stderr);
    }
  }

  // ── THE MANIFESTS AND FACTS THE RUN SERVES, BY THE SERVED-TREE CHECK'S RULES ─────
  // The publisher's scan runs the served-tree check's trace-manifest, facts-layout and
  // facts private-path rules itself (`verify/served_facts_rules`, shared by both). Each
  // arm plants one object only those rules judge, beside a clean container.
  {
    const D2 = `t/ee/ff/eeff${hex('side-trace', 22)}`;
    const FACTS_AT = `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`;
    const ruleArms = [
      ['a trace manifest naming a container its directory lacks', (t) => put(t.site, `${D2}/manifest.json`,
        { schema: 1, chain: CHAIN, tx: TX, sourceBundles: {}, container: { file: 'missing.ct' } }),
      `${D2}/manifest.json: [trace-manifest] names the container missing.ct, which the trace directory does not hold`],
      ['transaction facts in the wrong shard', (t) => put(t.site, `d/${CHAIN}/tx/0000/${TX}.json`, { chain: CHAIN, codeEdges: [] }),
        `d/${CHAIN}/tx/0000/${TX}.json: [tx-facts] sits in shard 0000, and its tx derives shard ${TX.slice(2, 6)}`],
      ['a host path in a served facts field', (t) => {
        rmSync(join(t.live, FACTS_AT));
        put(t.site, FACTS_AT, { chain: CHAIN, codeEdges: [{ address: A, codeHash: CLS }], note: '/home/example-user/project/x.nr' });
      }, `${FACTS_AT}: [private-path] note holds a private-path-shaped text`],
    ];
    const planted = (plant) => {
      const t = rebuild(bytecodeOnly);
      plant(t);
      return t;
    };
    for (const [what, plant, needle] of ruleArms) {
      const t = planted(plant);
      const r = bare(t);
      ok(r.status !== 0 && r.stderr.includes('the container scan has not passed') && r.stderr.includes(needle)
         && servedGen(t.live) === '1',
        `${what}: the publisher's own scan refuses it, by the served-tree check's rule`, r.stderr);
    }
    const RULE_MUTANTS = [
      ['trace manifests not judged by the publisher',
        '    for x in served_facts_rules.traceManifestFindings(d, held, readAt, keyOf):\n'],
      ['facts layout not judged by the publisher', '    for x in served_facts_rules.txFactsLayoutFindings(k, keyOf):\n'],
      ['facts strings not judged by the publisher',
        '    for x in served_facts_rules.factsPrivatePathFindings(k, f, inputs.patterns, inputs.allow,\n'
        + '                                                        withheld, allowsExcuse, excused):\n'],
    ];
    RULE_MUTANTS.forEach(([name, from], i) => {
      const bin = mutantPublisher(name, 'src/blocktracer/verify/publish_scan.nim', from, '    for x in newSeq[FactsFinding]():\n');
      const t = planted(ruleArms[i][1]);
      const r = bare(t, bin);
      ok(r.status === 0 && servedGen(t.live) === '2',
        `MUTANT (${name}): ${ruleArms[i][0]} is published (the arm goes red)`, r.stderr);
    });
    // …and what a trace record adds to the facts, which are not published again.
    const recordAt = `d/${CHAIN}/ts/c-${hex('late', 32)}/${TX.slice(2, 6)}/${TX}.json`;
    const plantRecord = (t) => put(t.site, recordAt, { chain: CHAIN, tx: TX, trace: { availability: 'absent', reason: 'fixture' },
      replay: { note: '/home/example-user/project/x.nr' } });
    const late = planted(plantRecord);
    const refused = bare(late);
    ok(refused.status !== 0 && refused.stderr.includes(`${recordAt}: [private-path] native.replay.note holds a private-path-shaped text`)
       && servedGen(late.live) === '1', 'a host path in the replay a trace record adds: the publisher\'s own scan refuses it', refused.stderr);
    const skips = mutantPublisher('trace records not judged by the publisher', 'src/blocktracer/verify/publish_scan.nim',
      '    if not isRecord and not isTxFactsKey(k): continue\n', '    if not isTxFactsKey(k): continue\n');
    const lateMutant = planted(plantRecord);
    const let_ = bare(lateMutant, skips);
    ok(let_.status === 0 && servedGen(lateMutant.live) === '2',
      'MUTANT (trace records not judged by the publisher): it is published (the arm goes red)', let_.stderr);
  }

  // ── THE SAME SCAN OVER A WHOLE BUILT SITE (blocktracer-scan-site) ────────────────
  // A deploy that uploads a built site as a whole runs no publish, so
  // `src/blocktracer_scan_site.nim` runs the publisher's scan over every key of the site,
  // with an empty store (the site is the whole origin). Its arms: a clean site passes; a
  // withheld class's debug data, and a host path in a facts object, each fail by name;
  // an option naming a scan input is refused. The mutant reads the site's containers only,
  // so the facts arm passes.
  {
    const buildScanSite = (root, out) => {
      const r = spawnSync('nim', ['c', '--hints:off', '--warnings:off', ...nimPaths, `-p:${join(root, 'src')}`,
        `--nimcache:${out}.nimcache`, `-o:${out}`, join(root, 'src', 'blocktracer_scan_site.nim')],
      { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
      if (r.status !== 0) console.log(r.stdout, r.stderr);
      assert.equal(r.status, 0, `blocktracer-scan-site builds from ${root}`);
      return out;
    };
    const scanBin = buildScanSite(REPO, join(WORK, 'scan-site'));
    const FACTS_AT = `d/${CHAIN}/tx/${TX.slice(2, 6)}/${TX}.json`;
    const wholeSite = (spec, plant = () => {}) => scenario((t) => {
      generation(t.site, '2');
      txObject(t.site);
      withdraw(t.site);
      trace(t.site, spec);
      plant(t);
    }).site;
    const hostFacts = (t) => put(t.site, FACTS_AT,
      { chain: CHAIN, codeEdges: [{ address: A, codeHash: CLS }], note: '/home/example-user/project/x.nr' });
    const scanOf = (site, bin = scanBin, extra = []) => spawnSync(bin, ['--tree', site, ...extra], { encoding: 'utf8' });
    const c = scanOf(wholeSite(bytecodeOnly));
    ok(c.status === 0 && c.stdout.includes('site scan passed: 1 container(s)'),
      'blocktracer-scan-site: CONTROL: a clean site passes', `${c.stdout}\n${c.stderr}`);
    const d = scanOf(wholeSite(withDebug()));
    ok(d.status === 1 && d.stderr.includes(`${TRACE}/trace.ct: [withheld-debug-data]`),
      'blocktracer-scan-site: a withheld class\'s debug data in a container fails, by name', d.stderr);
    const f = scanOf(wholeSite(bytecodeOnly, hostFacts));
    ok(f.status === 1 && f.stderr.includes(`${FACTS_AT}: [private-path] note holds a private-path-shaped text`),
      'blocktracer-scan-site: a host path in a facts object fails, by name', f.stderr);
    const o = scanOf(wholeSite(bytecodeOnly), scanBin, ['--private-path-patterns', 'x.json']);
    ok(o.status === 2, 'blocktracer-scan-site: an option naming a scan input is refused (exit 2)', o.stderr);
    // A folder below a withheld class's own that cannot be listed, by both programs.
    const SHUT = `src/${CHAIN}/${CLS}/more`;
    const withShut = (dir, use) => {
      put(dir, `${SHUT}/kept.json`, WHOLE_BUNDLE);
      chmodSync(join(dir, SHUT), 0o000);
      try { return use(); } finally { chmodSync(join(dir, SHUT), 0o700); }
    };
    const FOLDER_WHY = `src/${CHAIN}/${CLS}/: [source-bundle] this folder of a withheld class's source bundles cannot be listed`;
    const listable = wholeSite(bytecodeOnly, (t) => put(t.site, `${SHUT}/kept.json`, WHOLE_BUNDLE));
    const open = scanOf(listable);
    ok(open.status === 0, 'blocktracer-scan-site: CONTROL: a further folder of a withheld class that can be listed passes', open.stderr);
    const shutSite = wholeSite(bytecodeOnly);
    const shut = withShut(shutSite, () => scanOf(shutSite));
    ok(shut.status === 1 && shut.stderr.includes(FOLDER_WHY), 'blocktracer-scan-site: one that cannot be listed fails, by name', shut.stderr);
    const shutTree = scenario(BUNDLE_CLEAN[0][1]);
    let checked;
    put(shutTree.live, `${SHUT}/kept.json`, WHOLE_BUNDLE);
    chmodSync(join(shutTree.live, SHUT), 0o000);
    try { checked = await run(shutTree); } finally { chmodSync(join(shutTree.live, SHUT), 0o700); }
    ok(failsWith(checked, `[source-bundle] src/${CHAIN}/${CLS}/: this folder of a withheld class's source bundles cannot be listed (the served copy)`)
      && checked.text.includes('[served-pointers]') && !checked.text.includes(`${WORK}/`),
      'the check: one in the served tree that cannot be listed FAILS, by name', checked.text);
    {
      const r2 = join(WORK, 'scan-site-folder-mutant');
      cpSync(join(REPO, 'src'), join(r2, 'src'), { recursive: true });
      cpSync(HERE, join(r2, 'tools', 'chain'), { recursive: true, filter: (q) => !q.startsWith(join(HERE, 'fixtures')) });
      const at = join(r2, 'src', 'blocktracer', 'verify', 'publish_scan.nim');
      const text = readFileSync(at, 'utf8');
      const target = '      result.unusable.add (prefix, "[source-bundle] " & UnlistableBundles)\n';
      assert.equal(text.split(target).length, 2, 'the folder mutation has one target');
      writeFileSync(at, text.replace(target, '      discard\n'));
      const passes2 = withShut(shutSite, () => scanOf(shutSite, buildScanSite(r2, join(r2, 'scan-site'))));
      ok(passes2.status === 0, 'MUTANT (a folder that cannot be listed passed over): it passes (the arm goes red)', passes2.stderr);
    }
    const root = join(WORK, 'scan-site-mutant');
    cpSync(join(REPO, 'src'), join(root, 'src'), { recursive: true });
    cpSync(HERE, join(root, 'tools', 'chain'), { recursive: true, filter: (q) => !q.startsWith(join(HERE, 'fixtures')) });
    const target = join(root, 'src', 'blocktracer_scan_site.nim');
    const before = readFileSync(target, 'utf8');
    const from = '    result.add f.replace(\'\\\\\', \'/\')\n';
    assert.equal(before.split(from).length, 2, 'the scan-site mutation has one target');
    writeFileSync(target, before.replace(from, '    if f.endsWith(".ct"): result.add f.replace(\'\\\\\', \'/\')\n'));
    const m = scanOf(wholeSite(bytecodeOnly, hostFacts), buildScanSite(root, join(root, 'scan-site')));
    ok(m.status === 0, 'MUTANT (blocktracer-scan-site reads the containers only): the host path in the facts passes (the arm goes red)', m.stderr);
  }

  // ── --recover-own-lease RUNS ONLY AFTER THE SCAN HAS PASSED ─────────────────────
  // Deleting a lease is a write, so a run the scan refuses must not delete even the
  // writer's own dead lease. The lease here is provably the writer's and dead (same unit
  // and machine, a boot id that is not this boot's).
  {
    const OWN_DEAD = 'bt-publish-selftest@machine-a:not-this-boot:4242:n0\n';
    const WRITER = 'bt-publish-selftest@machine-a:this-run:4243:n1';
    const LEASE = join('_leases', `${CHAIN}.lock`);
    const withLease = (spec) => {
      const t = rebuild(spec);
      put(t.live, LEASE, OWN_DEAD);
      return t;
    };
    const recovering = (t, bin = pubBin) => spawnSync(bin, ['--tree', t.site, '--backend', 'local', '--dest', t.live,
      '--chain', CHAIN, '--quiet', '--recover-own-lease', '--writer', WRITER], { encoding: 'utf8' });
    const failing = withLease(withDebug());
    const before = storeBytes(failing.live);
    const rf = recovering(failing);
    ok(rf.status !== 0 && rf.stderr.includes('[withheld-debug-data]') && !rf.stdout.includes('recovered own dead lease')
       && existsSync(join(failing.live, LEASE)) && readFileSync(join(failing.live, LEASE), 'utf8') === OWN_DEAD
       && storeBytes(failing.live) === before,
      '--recover-own-lease with a failing scan: refused, and the writer\'s own dead lease is still there (no write, no delete)',
      `${rf.stdout}\n${rf.stderr}`);
    const passing = withLease(bytecodeOnly);
    const rp = recovering(passing);
    ok(rp.status === 0 && rp.stdout.includes(`recovered own dead lease ${LEASE}`) && !existsSync(join(passing.live, LEASE))
       && servedGen(passing.live) === '2',
      'CONTROL: --recover-own-lease with a passing scan: the own dead lease is recovered and the chain switches',
      `${rp.stdout}\n${rp.stderr}`);
    // The mutant runs the lease step where it used to run: before the publish, so before
    // the scan.
    const early = mutantPublisher('leases handled before the scan', 'src/blocktracer_publish.nim',
      '  if recoverOwn or breakStale:\n    opts.afterScan = afterScan\n', '  afterScan()\n');
    const m = withLease(withDebug());
    const rm = recovering(m, early);
    ok(rm.status !== 0 && !existsSync(join(m.live, LEASE)),
      'MUTANT (the own lease recovered before the scan): the refused run has deleted the lease (the arm goes red)',
      `${rm.stdout}\n${rm.stderr}`);
    // --break-stale-leases (the R2 workflows' "a lease present now is stale" step, moved
    // into the publisher): every lease, whoever holds it, broken only after the scan.
    const OTHER = 'some-other-writer\n';
    const REG = join('_leases', 'registry.lock');
    const withStale = (spec) => {
      const t = rebuild(spec);
      put(t.live, LEASE, OTHER);
      put(t.live, REG, OTHER);
      return t;
    };
    const breaking = (t, bin = pubBin) => spawnSync(bin, ['--tree', t.site, '--backend', 'local', '--dest', t.live,
      '--chain', CHAIN, '--quiet', '--break-stale-leases'], { encoding: 'utf8' });
    const sf = withStale(withDebug());
    const sBefore = storeBytes(sf.live);
    const rsf = breaking(sf);
    ok(rsf.status !== 0 && rsf.stderr.includes('[withheld-debug-data]') && !rsf.stdout.includes('broke stale lease')
       && storeBytes(sf.live) === sBefore,
      '--break-stale-leases with a failing scan: refused, and every lease is still there (no delete)', `${rsf.stdout}\n${rsf.stderr}`);
    const sp = withStale(bytecodeOnly);
    const rsp = breaking(sp);
    ok(rsp.status === 0 && rsp.stdout.includes(`broke stale lease ${LEASE} (was held by: some-other-writer)`)
       && rsp.stdout.includes(`broke stale lease ${REG}`) && !existsSync(join(sp.live, LEASE)) && servedGen(sp.live) === '2',
      'CONTROL: --break-stale-leases with a passing scan: each lease is broken, its holder named, and the chain switches',
      `${rsp.stdout}\n${rsp.stderr}`);
    const mb = withStale(withDebug());
    const rmb = breaking(mb, early);
    ok(rmb.status !== 0 && !existsSync(join(mb.live, LEASE)),
      'MUTANT (the leases broken before the scan): the refused run has deleted them (the arm goes red)',
      `${rmb.stdout}\n${rmb.stderr}`);
  }
}

// ── Every caller publishes through the scan (tools/chain/scanned-publish.mjs) ─────
// The followers (`eth-ingest-range.mjs`, `ingest-range.mjs`), the proofs, go-live.sh and
// the `publish` recipe run the publisher through scanned-publish.mjs, which scans exactly
// the tree it publishes over the store's live copy and passes the verdict. Real scan, real
// publisher, real containers. One stand-in: a publisher that only records that it ran
// (`stubPublisher`), where the arm's claim is that the publisher was NOT run. The
// follower arms run `eth-ingest-range.mjs` end to end with an ingest stand-in that writes
// the case's tree (`stubIngest`): the follower's filing and ledger are its own, and the
// ingest's output is what the arm is about, so a fixed tree is the honest input.
console.log('every caller publishes through the container scan of the tree it publishes (SEC-962)');
{
  const pubBin = join(WORK, 'blocktracer-publish');
  const SP = join(HERE, 'scanned-publish.mjs');
  const servedGen = (live) => JSON.parse(readFileSync(join(live, `d/${CHAIN}/current.json`), 'utf8')).generation;
  const rebuild = (spec, gen = '2') => scenario((t) => {
    generation(t.live, '1');
    txObject(t.live);
    withdraw(t.live);
    generation(t.site, gen);
    trace(t.site, spec);
  });
  const wrapped = (t, { script = SP, bin = pubBin, extra = [], own = [] } = {}) => spawnSync(process.execPath,
    [script, '--publish-bin', bin, '--scan-cache', CACHE, ...own, '--', '--tree', t.site, '--backend', 'local',
      '--dest', t.live, '--chain', CHAIN, '--no-lease', '--quiet', ...extra], { encoding: 'utf8' });
  const stubPublisher = () => {
    const bin = join(WORK, `stub-publish-${caseN}`);
    const marker = `${bin}.ran`;
    writeFileSync(bin, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    return { bin, marker };
  };

  const clean = rebuild(bytecodeOnly);
  const w1 = wrapped(clean);
  if (w1.status !== 0) console.log(w1.stdout, w1.stderr);
  ok(w1.status === 0 && servedGen(clean.live) === '2',
     'CONTROL: scanned-publish scans a clean rebuilt generation and the publisher switches it');

  // A side file the origin already serves does not stop the publish here either: the check
  // before the publisher names it and passes.
  const kept = scenario((t) => { SIDE['a host path among a position stream\'s paths'].build(t);
    cpSync(join(t.site, TRACE), join(t.live, TRACE), { recursive: true }); });
  const wk = wrapped(kept);
  ok(wk.status === 0 && servedGen(kept.live) === '2' && wk.stderr.includes('check-served-trees: ALARM, already served')
    && wk.stderr.includes('ALARM: already served, not written again') && !wk.stderr.includes(SIDE_HOST),
  'a side file the origin already serves: scanned-publish names it twice and the publisher switches', `${wk.stdout}\n${wk.stderr}`);

  const dirty = rebuild(withDebug());
  const stub = stubPublisher();
  const w2 = wrapped(dirty, { bin: stub.bin });
  ok(w2.status === 1 && w2.stderr.includes('[withheld-debug-data]') && !existsSync(stub.marker)
     && servedGen(dirty.live) === '1',
     'a tree whose container carries a withheld class\'s debug data is refused by the scan; the publisher never runs');

  const s3 = rebuild(bytecodeOnly);
  const stub3 = stubPublisher();
  const w3 = spawnSync(process.execPath, [SP, '--publish-bin', stub3.bin, '--scan-cache', CACHE, '--',
    '--tree', s3.site, '--backend', 's3', '--bucket', 'b', '--chain', CHAIN], { encoding: 'utf8' });
  ok(w3.status === 2 && w3.stderr.includes('none was given') && !existsSync(stub3.marker),
     'a bucket publish with no staged live copy is REFUSED before anything runs, never published unscanned');

  // The first publish of a chain into an empty local store: the store is the origin, it
  // serves no pointer for the chain, and the upload builds it.
  const fresh = rebuild(bytecodeOnly);
  rmSync(fresh.live, { recursive: true, force: true });
  txObject(fresh.site);
  withdraw(fresh.site);
  const w4 = wrapped(fresh);
  if (w4.status !== 0) console.log(w4.stdout, w4.stderr);
  ok(w4.status === 0 && servedGen(fresh.live) === '2',
     'CONTROL: the first publish into an empty local store passes as a new chain and switches');
  const w5 = spawnSync(process.execPath, [SP, '--publish-bin', stubPublisher().bin, '--scan-cache', CACHE,
    '--live-copy', join(WORK, 'empty-live'), '--', '--tree', fresh.site, '--backend', 's3', '--bucket', 'b',
    '--chain', CHAIN], { encoding: 'utf8' });
  mkdirSync(join(WORK, 'empty-live'), { recursive: true });
  const w5b = spawnSync(process.execPath, [SP, '--publish-bin', stubPublisher().bin, '--scan-cache', CACHE,
    '--live-copy', join(WORK, 'empty-live'), '--', '--tree', fresh.site, '--backend', 's3', '--bucket', 'b',
    '--chain', CHAIN], { encoding: 'utf8' });
  ok(w5.status === 2 && w5b.status === 2 && w5b.stderr.includes('is not a staged live copy'),
     'a staged copy that lacks the chain is refused unless the publish names it new (--allow-new-chain)');
  const servesIt = rebuild(bytecodeOnly);
  const w6 = await run({ site: servesIt.site, live: join(WORK, 'empty-live'), origin: servesIt.live },
    ['--chain', CHAIN, '--new-chain', CHAIN]);
  ok(failsWith(w6, 'is named new, and the origin\'s d/aztec-testnet/current.json is served'),
     'a chain named new that the origin serves fails: a copy without its pointer is not a copy of the origin');

  // THE FOLLOWER, end to end: eth-ingest-range.mjs files a snapshot, ingests, and publishes.
  const stubIngest = (tree) => {
    const bin = join(WORK, `stub-ingest-${caseN}`);
    writeFileSync(bin, `#!${process.execPath}\nconst fs = require('node:fs');\nconst a = process.argv;\n`
      + `fs.cpSync(${JSON.stringify(tree)}, a[a.indexOf('--out') + 1], { recursive: true });\n`
      + 'console.log(JSON.stringify({ ok: true }));\n', { mode: 0o755 });
    return bin;
  };
  const snapshot = join(WORK, 'follower-snapshot');
  put(snapshot, 'snapshot.json', { format: JSON.parse(readFileSync(join(HERE, 'snapshot-format.json'), 'utf8')).current,
    provenance: { chain: CHAIN, tool: 'selftest' }, blocks: [{ number: 7, hash: `0x${hex('block-7')}` }],
    transactions: [] });
  const follower = (t, script = join(HERE, 'eth-ingest-range.mjs')) => spawnSync(process.execPath,
    [script, '--snapshot', snapshot, '--state', join(t.site, '..', 'state'), '--chain', CHAIN,
      '--ingest-bin', stubIngest(t.site), '--publish-bin', pubBin, '--backend', 'local', '--dest', t.live,
      '--writer', 'selftest', '--json'], { encoding: 'utf8', env: { ...process.env, XDG_CACHE_HOME: join(WORK, 'xdg') } });
  mkdirSync(join(WORK, 'xdg', 'blocktracer'), { recursive: true });
  cpSync(CACHE, join(WORK, 'xdg', 'blocktracer', 'served-trees'), { recursive: true });
  const fClean = rebuild(bytecodeOnly);
  const f1 = follower(fClean);
  if (f1.status !== 0) console.log(f1.stdout, f1.stderr);
  // The publisher switches only behind a passing verdict, so generation 2 served is the scan
  // having passed for it.
  ok(f1.status === 0 && servedGen(fClean.live) === '2',
     'CONTROL: the follower (eth-ingest-range.mjs) publishes its tree behind a passing scan');
  const fDirty = rebuild(withDebug());
  const f2 = follower(fDirty);
  if (f2.status === 0) console.log(f2.stdout, f2.stderr);
  ok(f2.status !== 0 && f2.stderr.includes('[withheld-debug-data]') && servedGen(fDirty.live) === '1',
     'the follower refuses to publish a tree whose scan fails; generation 1 stays served');

  // THE MUTATION: scanned-publish.mjs with the verdict NOT passed to the publisher and its
  // own check's outcome ignored. The copy lives in this run's scratch directory and imports
  // the committed modules by path. Since the publisher scans every container it serves
  // itself (`verify/publish_scan`), the wrapper's verdict is a second gate, not the only
  // one: a clean tree still publishes, and the follower over a tree carrying a withheld
  // class's debug data is still refused, now by the publisher's own scan.
  const absImports = (src) => src.replace(/from '\.\/(.+?)'/g, (_, m) => `from '${join(HERE, m)}'`);
  const mutSP = join(WORK, 'scanned-publish-mutant.mjs');
  const spSrc = readFileSync(SP, 'utf8');
  const dropped = spSrc.replace("[...publishArgv, '--container-scan-verdict', verdictOut]", 'publishArgv')
    .replace('const code = await check(s.args);', 'await check(s.args); const code = 0;');
  assert.notEqual(dropped, spSrc, 'the mutation applies');
  writeFileSync(mutSP, absImports(dropped));
  const mClean = rebuild(bytecodeOnly);
  const mut1 = wrapped(mClean, { script: mutSP });
  const mutEIR = join(WORK, 'eth-ingest-range-mutant.mjs');
  writeFileSync(mutEIR, absImports(readFileSync(join(HERE, 'eth-ingest-range.mjs'), 'utf8'))
    .replace(`from '${join(HERE, 'scanned-publish.mjs')}'`, `from '${mutSP}'`)
    .replace('fileURLToPath(import.meta.url)', JSON.stringify(join(HERE, 'eth-ingest-range.mjs'))));
  const mFol = rebuild(withDebug());
  const mut2 = follower(mFol, mutEIR);
  if (mut1.status !== 0 || mut2.status === 0) console.log(mut1.stderr, mut2.stdout, mut2.stderr);
  ok(mut1.status === 0 && servedGen(mClean.live) === '2'
     && mut2.status !== 0 && mut2.stderr.includes('[withheld-debug-data]') && servedGen(mFol.live) === '1',
     'MUTANT (no verdict passed, the check ignored): the publisher\'s own scan still refuses the follower\'s leaking tree');
}

// ── The pieces no tree reaches (tests/tservedtrees.nim) ───────────────────────────
console.log('the decoder\'s, the loader\'s and the key derivation\'s own contract (tests/tservedtrees.nim)');
{
  const lib = process.env.CT_TRACE_FORMAT_NIM_SRC;
  const paths = [`-p:${lib}/src`, ...(process.env.CT_NIM_EXTRA_PATHS ?? '').split(':').filter(Boolean).map((p) => `-p:${p}`)];
  const r = spawnSync('nim', ['c', '-r', '--hints:off', '--warnings:off', ...paths, `--nimcache:${join(WORK, 'nimcache-unit')}`,
    `-o:${join(WORK, 'tservedtrees')}`, join(REPO, 'tests', 'tservedtrees.nim')], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) console.log(r.stdout, r.stderr);
  const oks = (r.stdout.match(/\[OK\]/g) ?? []).length;
  ok(r.status === 0 && oks === 24 && !/\[FAILED\]/.test(r.stdout), `tests/tservedtrees.nim: all ${oks} of 24 cases pass`);
}

console.log(`\nassertion count: ${n}`);
const tally = (18 + 6 + (2 + 3 + 3 + 3 + 1 + 2 + 2 + 1) + (3 + 7 + 2 + 4 + 2 + 4) + 11 + 5 + 3
  + 5 + (7 + 6) + (3 + 8 + 2 + 2 + 11 + 1) + 2 + 4
  + 6
  // SEC-962's later rules: the allow-list file and its proof, its arms over real
  // trees, the withheld execution, the trace and facts layout, the facts' strings,
  // and the Nim suite.
  + 28 + 76 + 84 + 34 + 23 + 1
  // The verdict's key: five things it is reached from, each with its control; one that is not
  // kept; the mutant (two targets found once, all five red); another table (its target, its
  // arm); the sources unchanged.
  + 5 * 2 + 1 + (2 + 5) + 2 + 1
  // The two 6.0.0 entries' release proofs (four each), and the shared paths: the entry
  // order, two controls, one arm, the neither-class case, and the first-match mutant's
  // target found once, its control red, its sources unchanged.
  + 8 + 8
  // A transaction its served txstate withholds: stated, and not stated; and the
  // withheld-objects lister (five arms, two about alarms, and its mutant).
  + 2 + 8
  // No upstream-path excuse for a transaction its served txstate withholds: three
  // arms, and the mutant's: its target found once, its three arms red, its sources
  // unchanged.
  + 3 + 5
  // What a trace record adds to the facts: three arms, the control, and the mutant's: its
  // target found once, its two arms red, its sources unchanged; and one that left the chain.
  + 4 + 4 + 2
  // The publish behind this check's verdict, and another checker's verdict refused.
  + 9
  // Every caller publishes through the scan (scanned-publish.mjs, the follower), and a side
  // file already served does not stop it.
  + 10
  // The publisher's own in-process scan (its control and four kinds of container), its
  // run-before-any-write arm, its two mutants, and --backend s3's zero writes on a failing
  // scan with its control and mutant.
  + 11
  // A transaction the served generation withholds: five arms and a mutant.
  + 6
  // The objects beside a withheld transaction's container: four arms and a control per
  // withholding rule (one rule has three), and six mutants.
  + 5 + 4 + 6
  // The side files, by the check: thirty-one arms, seven controls, two excused and two not
  // (those two again as already served, without and with the site's own copy; two served with
  // other bytes; and three mutants: four, two and two arms red, each its target found once,
  // its sources unchanged),
  // and seven mutants (six, two, four, six, three, ten and four arms red; each its target found
  // once, two of them with two targets, its sources unchanged), a file only the served tree
  // holds, two links and their mutant, and another writer's schema. A site checked against itself: two arms, a control and a mutant.
  + 31 + 7 + 4 + 4 + 2 + (4 + 2 + 2 + 3 * 2) + (6 + 2 + 4 + 6 + 3 + 10 + 4 + 7 * 2 + 2) + 1 + (2 + 2 + 2) + 1 + (2 + 1 + 1 + 2)
  // The side files, by the publisher: the same arms and controls, eleven about objects already
  // served, and sixteen mutants.
  + 31 + 7 + 11 + 16
  // A withheld class's source bundles, by the check: sixteen arms, four controls, one that
  // cannot be read, one that is refused and still compared, and the
  // mutant (its target found once, all sixteen red, its sources unchanged); by the publisher:
  // the same arms and controls, one the origin does not return, and the mutant.
  + 16 + 4 + 2 + (1 + 16 + 1) + 16 + 1 + 4 + 16
  // A form the rule does not know, by the check: eight arms about the replay, four about an
  // address, four about a bundle's hidden part and two about a transaction its facts alone
  // withhold, ten controls, and a mutant for each kind (its target found once, all its arms
  // red, its sources unchanged); by the publisher: the same arms, controls and mutants.
  + (8 + 4 + 4 + 2) + (6 + 2 + 2) + (18 + 4 * 2) + (8 + 4 + 4 + 2) + (6 + 2 + 2) + (8 + 4 + 4 + 2)
  // The same in a frame's address, a refused artifact's class and the state entries: three,
  // three and five arms, nine controls and three mutants (four targets found once, their arms
  // red, the sources unchanged each time), by the check; by the publisher the same, less one
  // control and three mutant arms, which its generation gate answers first.
  + (3 + 3 + 5) + (3 + 1 + 5) + (11 + 4 + 3) + 11 + 8 + 8
  // A folder of a tree that cannot be listed: a control, an arm, a pipe, and a mutant (its
  // target found once, the arm red, its sources unchanged).
  + 3 + 3
  // The scan's inputs: three refusals, the unknown option, scanned-publish, and the mutant.
  + 6
  // A stored container that differs from the tree's: refused, its control, the mutant.
  + 3
  // Every other kept object judged as stored: two refusals, the control, the benign
  // differing copy, the unreadable copy, and the mutant's two red arms.
  + 7
  // --recover-own-lease and --break-stale-leases after the scan only: for each, the
  // refused run, its control and the mutant.
  + 3 + 3
  // The publisher's own trace-manifest, facts-layout and facts private-path rules: three
  // arms, and a mutant each; and the same for what a trace record adds.
  + 3 + 3 + 2
  // blocktracer-scan-site: its control, three refusals, and its mutant; and a folder that
  // cannot be listed: a control, one refusal by each program, and a mutant.
  + 5 + 4
  // The fixture writer's determinism, and its mutant.
  + 2
  // The one-deploy excuse: the listing's identities and generation, the control, the
  // pass and its verdict, a wrong sha256, another generation, a directory key, a key
  // not listed, a moved upload, the reused listing, its re-stated identity, no identity
  // flag, and an excuse without its sha256.
  + 12);
if (COLLECT && reds.length) {
  if (n !== tally) console.log(`the tally is ${tally}, counted ${n}`);
  process.exit(1);
}
assert.equal(n, tally);
rmSync(WORK, { recursive: true, force: true });
console.log('PASS');
