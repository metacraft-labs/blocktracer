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
import { main as listWithheld } from './list-withheld-served-objects.mjs';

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
      integrity: RELEASE.integrity }, ...extra } }, null, 1)}\n`;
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
  ok((await run(valueCase([{ name: SECRET_PATH, value: { int: 1 } }, { name: PRIVATE, value: { int: 2 } }],
    { shown: true }))).code === 0,
     'CONTROL: a shown class\'s variable NAMED like a withheld path or a private path passes (names are not matched)');
  for (const [what, value, needle] of [
    ['a withheld class\'s path', { string: `at ${SECRET_PATH}:5` }, `names the path '${SECRET_PATH}'`],
    ['a withheld class\'s path, nested', { struct: [{ int: 1 }, { seq: [{ string: SECRET_PATH }] }], fields: ['a', 'b'] },
      `names the path '${SECRET_PATH}'`],
    ['a withheld class\'s source line', { string: SECRET_LINE }, 'holds the source line'],
    ['a withheld class\'s source line, nested', { variant: 'Some', of: { tuple: [{ int: 0 }, { string: `    ${SECRET_LINE}` }] } },
      'holds the source line'],
    ['a private-path-shaped value', { string: PRIVATE }, 'private-path-shaped text (/home/<user>)'],
    ['a private-path-shaped value, nested', { struct: [{ error: 'open C:\\Users\\example-user\\x failed' }] },
      'private-path-shaped text (<drive>:\\Users\\<user>)'],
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
  for (const [shape, value] of [['/Users/<user>', '/Users/example-user/x'], ['/root/<name>', 'cd /root/build'],
    ['/nix/store/<hash>-<name>', `/nix/store/${'a'.repeat(32)}-example`], ['<drive>:\\Users\\<user>', 'd:/users/example-user']]) {
    ok(failsWith(await run(valueCase(v({ string: value }), { withBundle: false })), `(${shape})`),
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
      '--cache', cache, '--drops', join(HERE, 'source-display-drops.json')], { encoding: 'utf8' });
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
  const rec = JSON.parse(readFileSync(files[0], 'utf8'));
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
  // MUTATION: a copy of the lister without the exclusion lists the upload's own directory,
  // which the arm above refuses, so the arm bites.
  const lister = readFileSync(join(HERE, 'list-withheld-served-objects.mjs'), 'utf8');
  const exclusion = 'if (existsSync(join(site, dir))) { // the upload\'s own';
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
     && /import \{ resolveHelper, liveCopyRefusals \} from '\.\/check-served-trees\.mjs'/.test(src),
     'the lister holds no verb that writes or deletes, and reaches the check only through its own helper');
}

console.log(`\nassertion count: ${n}`);
assert.equal(n, 6 + 10 + 6 + (2 + 3 + 3 + 3 + 1 + 2 + 2 + 1) + (3 + 6 + 2 + 4 + 2 + 4) + 11 + 5 + 3
  + 5 + 4
  + 6
  + 2); // a transaction its served txstate withholds: stated, and not stated
rmSync(WORK, { recursive: true, force: true });
console.log('PASS');
