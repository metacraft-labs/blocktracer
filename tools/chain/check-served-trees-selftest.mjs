#!/usr/bin/env node
// Selftest of tools/chain/check-served-trees.mjs (SEC-962): one planted defect per
// arm, each required to FAIL, beside controls required to PASS.
//
// Every container here is written by the pinned trace-format library's own writer
// (tests/served_trees_fixture.nim) and every tree is a real directory the check
// walks, so nothing the check decides is stubbed. Each arm mutates one object of a
// copy of the clean trees, runs the check, restores the object, and asserts by
// sha256 that the trees are the clean ones again before the next arm, so no arm
// can pass on a defect an earlier arm left behind.
//
// The private-path values planted below ("/home/example-user/…" and the like) are
// synthetic: they are shaped like private paths on purpose and name no real host.
//
// Needs the dev shell (`$CT_TRACE_FORMAT_NIM_SRC`, `nim`).
// Run: `just check-served-trees-selftest`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import {
  main, resolveHelper, loadPatterns, nonPortable, privatePathCheck, PATTERNS_FILE, PATTERNS_FORMAT,
} from './check-served-trees.mjs';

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
  const src = join(REPO, 'tests', 'served_trees_fixture.nim');
  const h = createHash('sha256').update(lib).update(readFileSync(src));
  const bin = join(CACHE, 'fixture', h.digest('hex').slice(0, 16), 'served-trees-fixture');
  mkdirSync(dirname(bin), { recursive: true });
  const paths = [`-p:${lib}/src`, ...(process.env.CT_NIM_EXTRA_PATHS ?? '').split(':').filter(Boolean).map((p) => `-p:${p}`)];
  const r = spawnSync('nim', ['c', '--hints:off', '-d:release', ...paths, `--nimcache:${dirname(bin)}/nimcache`,
    `-o:${bin}`, src], { stdio: 'inherit' });
  assert.equal(r.status, 0, 'the fixture writer builds');
  return bin;
}
const WRITER = buildFixtureWriter();
const HELPER = resolveHelper({ cacheDir: CACHE });

let specN = 0;
function container(spec) {
  const out = join(WORK, 'containers', `c-${specN}.ct`);
  const specPath = join(WORK, 'containers', `spec-${specN++}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(specPath, JSON.stringify({ out, ...spec }));
  const r = spawnSync(WRITER, [specPath], { stdio: 'inherit' });
  assert.equal(r.status, 0, `the fixture writer writes ${out}`);
  return readFileSync(out);
}

// ── The containers ───────────────────────────────────────────────────────────
// The clean one carries texts that come CLOSE to the private-path shapes and are
// not one (relative paths through `home`, a bare `/home/`, `/homepage`, a store
// prefix with a short hash), so the control shows the definition does not match
// them.
const NIX_HASH = '0123456789abcdfghijklmnpqrsvwxyz';   // 32 characters of the store alphabet
const cleanSpec = (over = {}) => ({
  paths: ['/fixture/tx.avm', 'contracts/token/src/main.nr', 'src/home/user/lib.nr'],
  functions: ['<toplevel>', 'transfer'],
  body: [
    { call: 0 },
    { step: 0, line: 1, values: [{ name: 'note', value: { string: 'see /homepage and a/home/x' } }] },
    { call: 1, args: [{ name: 'to', value: { string: '0x1234' } }] },
    { step: 1, line: 5, values: [{ name: 'acc', value: { seq: [{ struct: [{ string: '/home/' }, { int: 7 }],
      fields: ['label', 'n'] }] } }] },
    { event: 'rung=3 /nix/store/short-name' },
    { step: 2, line: 9 },
    { return: true }, { return: true },
  ],
  ...over,
});
const clean = cleanSpec();
const cleanTwo = container(cleanSpec({ functions: ['<toplevel>', 'mint'] }));
const C = {
  clean: container(clean),
  two: cleanTwo,
  flat: container(cleanSpec({ body: [{ call: 0 },
    { step: 0, line: 1, values: [{ name: 'p', value: { string: '/home/example-user/secret.nr' } }] },
    { return: true }] })),
  nested: container(cleanSpec({ body: [{ call: 0 },
    { step: 0, line: 1, values: [{ name: 'p', value: { seq: [{ struct: [{ int: 1 },
      { variant: 'Some', of: { string: 'C:\\Users\\example-user\\proj\\main.nr' } }], fields: ['a', 'b'] }] } }] },
    { return: true }] })),
  callArg: container(cleanSpec({ body: [{ call: 0 },
    { call: 1, args: [{ name: 'src', value: { string: `/nix/store/${NIX_HASH}-example-source/lib.nr` } }] },
    { step: 0, line: 1 }, { return: true }, { return: true }] })),
  pathTable: container(cleanSpec({ paths: ['/fixture/tx.avm', '/Users/example-user/proj/main.nr'],
    body: [{ call: 0 }, { step: 1, line: 1 }, { return: true }] })),
  event: container(cleanSpec({ body: [{ call: 0 }, { step: 0, line: 1 },
    { event: 'opened /root/example-dir/key' }, { return: true }] })),
  truncated: container({ ...clean, truncate: 200 }),
  unknownMember: container({ ...clean, extraMember: 'extra.dat' }),
};

// ── The clean trees ──────────────────────────────────────────────────────────
const SHARED = 't/aa/bb/aabbtraceone';
const SITE_ONLY = 't/cc/dd/ccddtracetwo';
const LIVE_ONLY = 't/ee/ff/eefftracethree';
function put(dir, rel, body) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), Buffer.isBuffer(body) || typeof body === 'string' ? body : `${JSON.stringify(body)}\n`);
}
function traceDir(dir, d, ct, { encoding } = {}) {
  put(dir, `${d}/trace.ct`, encoding === 'br' ? brotliCompressSync(ct) : ct);
  put(dir, `${d}/manifest.json`, { schema: 1, chain: 'chain-a', container: { file: 'trace.ct',
    ...(encoding ? { encoding } : {}) } });
  put(dir, `${d}/positions.json`, { steps: [1, 5, 9] });
  put(dir, `${d}/calltrace.json`, { calls: [{ f: 'transfer' }] });
  put(dir, `${d}/instructions.json`, { ops: ['ADD', 'CALL'] });
}
const CLEAN = join(WORK, 'clean');
const site = join(CLEAN, 'site');
const live = join(CLEAN, 'live');
const origin = join(CLEAN, 'origin');
put(site, 'registry/chains.v1.json', { version: 1, chains: { 'chain-a': { traceSchema: 'ctfs/v6' },
  'chain-b': { traceSchema: 'ctfs/v6' } } });
put(site, 'd/chain-a/current.json', { chain: 'chain-a', generation: 'g2' });
put(site, 'src/chain-a/0xabc/current.json', { chain: 'chain-a', codeHash: '0xabc', bundle: 'src/chain-a/0xabc/b.json' });
traceDir(site, SHARED, C.clean);
traceDir(site, SITE_ONLY, C.two);
for (const c of ['chain-a', 'chain-b']) {
  put(live, `d/${c}/current.json`, { chain: c, generation: 'g1' });
  put(origin, `d/${c}/current.json`, { chain: c, generation: 'g1' });
}
put(live, 'src/chain-a/0xabc/current.json', { chain: 'chain-a', codeHash: '0xabc', bundle: 'src/chain-a/0xabc/a.json' });
put(live, 'src/chain-b/0xdef/current.json', { chain: 'chain-b', codeHash: '0xdef', withheld: true });
traceDir(live, SHARED, C.clean);
traceDir(live, LIVE_ONLY, C.two, { encoding: 'br' });
// A container no manifest names, in both trees: it is scanned like any other.
put(site, 'extra/orphan.ct', C.two);
put(live, 't/99/99/9999orphan/trace.ct', C.two);

function treeDigest(root) {
  const h = createHash('sha256');
  const walk = (rel) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else { h.update(r); h.update('\0'); h.update(readFileSync(join(root, r))); h.update('\0'); }
    }
  };
  walk('');
  return h.digest('hex');
}
const CLEAN_DIGEST = treeDigest(CLEAN);

async function check(args, opts = {}) {
  const lines = [];
  const code = await main([...args, '--cache', CACHE, '--helper', HELPER], { log: (s) => lines.push(s), ...opts });
  return { code, out: lines.join('\n') };
}
const std = () => ['--site', site, '--origin', origin, '--pointer-targets', live];

/**
 * One arm: mutate the clean trees (`mutate` returns the files it changed, which are
 * restored afterwards), run the check, judge the result, then assert the trees are
 * byte-for-byte the clean ones again.
 */
async function arm(name, mutate, judge, args = std) {
  const saved = new Map();
  const touch = (file) => {
    if (!saved.has(file)) saved.set(file, existsSync(file) ? readFileSync(file) : null);
    return file;
  };
  mutate(touch);
  let r;
  try { r = await check(args()); } finally {
    for (const [file, body] of saved) {
      if (body === null) { rmSync(file, { force: true }); continue; }
      if (existsSync(file)) chmodSync(file, 0o644);
      writeFileSync(file, body);
    }
  }
  judge(r, name);
  assert.equal(treeDigest(CLEAN), CLEAN_DIGEST, `${name}: the trees are restored (sha256)`);
}
const fails = (needle) => (r, name) => {
  if (r.code !== 1 || !r.out.includes(needle)) console.log(r.out);
  ok(r.code === 1 && r.out.includes(needle), `${name}: FAILS naming ${needle}`);
};
const failsWithoutText = (needle, text) => (r, name) => {
  fails(needle)(r, name);
  ok(!r.out.includes(text), `${name}: the finding does not repeat the text`);
};

console.log('check-served-trees selftest');

// ── Controls ─────────────────────────────────────────────────────────────────
{
  const r = await check(std());
  if (r.code !== 0) console.log(r.out);
  ok(r.code === 0 && r.out.includes('PASS'), 'control: the clean trees PASS');
  ok(/6 containers \(6 decoded, 0 from cache/.test(r.out),
    'control: all six containers are decoded, the unnamed ones and the brotli-encoded one included');
  ok(r.out.includes('1 trace(s) in both trees'), 'control: the shared trace is compared');
  const again = await check(std());
  ok(again.code === 0 && /6 containers \(0 decoded, 6 from cache/.test(again.out),
    'control: a second run answers every container from the cache and still PASSES');
  const viaUploadTree = await check(['--upload-tree', site, '--origin', origin, '--pointer-targets', live,
    '--chain', 'chain-a', '--generation', 'g2']);
  ok(viaUploadTree.code === 0, 'control: the one-chain form (--chain --generation --upload-tree) PASSES');
}

// ── 1. The live copy ─────────────────────────────────────────────────────────
{
  const r = await check(['--site', site, '--origin', origin]);
  ok(r.code === 2 && r.out.includes('--pointer-targets DIR is required'), '--pointer-targets missing: REFUSED');
  const r2 = await check(['--site', site, '--origin', origin, '--pointer-targets', join(WORK, 'no-such-dir')]);
  ok(r2.code === 2 && r2.out.includes('is not a directory'), '--pointer-targets nonexistent: REFUSED');
  const r3 = await check([...std(), '--drops', 'x']);
  ok(r3.code === 2 && r3.out.includes('unknown argument --drops'), 'an unknown flag: REFUSED');
}
await arm('--pointer-targets incomplete', (t) => rmSync(t(join(live, 'd/chain-b/current.json'))),
  fails('[pointer-targets] live:d/chain-b/current.json'));

// ── 2. Every container decodes ───────────────────────────────────────────────
await arm('undecodable container', (t) => writeFileSync(t(join(site, SHARED, 'trace.ct')), C.truncated),
  fails('[container] upload:t/aa/bb/aabbtraceone/trace.ct: undecodable'));
await arm('unknown member', (t) => writeFileSync(t(join(live, SHARED, 'trace.ct')), C.unknownMember),
  fails("the member 'extra.dat', which this check does not decode"));
await arm('bytes that are no container and declare no encoding',
  (t) => writeFileSync(t(join(site, 'extra/orphan.ct')), 'not a container'),
  fails('[container] upload:extra/orphan.ct: undecodable: the bytes are not a CTFS container'));
await arm('a brotli container whose manifest declares no encoding',
  (t) => writeFileSync(t(join(live, LIVE_ONLY, 'manifest.json')), JSON.stringify({ schema: 1, container: { file: 'trace.ct' } })),
  fails(`[container] live:${LIVE_ONLY}/trace.ct: undecodable`));

// ── 3. No private path ───────────────────────────────────────────────────────
await arm('private path, a flat value', (t) => writeFileSync(t(join(site, SITE_ONLY, 'trace.ct')), C.flat),
  failsWithoutText('values: record 0, value of variable #0 holds a private-path-shaped text (pattern home-linux)', 'example-user'));
await arm('private path, a nested value', (t) => writeFileSync(t(join(site, SITE_ONLY, 'trace.ct')), C.nested),
  failsWithoutText('field #1 variant content #0 holds a private-path-shaped text (pattern home-windows)', 'example-user'));
await arm('private path, a call argument', (t) => writeFileSync(t(join(site, SITE_ONLY, 'trace.ct')), C.callArg),
  failsWithoutText('calls: call 1, argument #0 holds a private-path-shaped text (pattern nix-store)', 'example-source'));
await arm('private path, the path table', (t) => writeFileSync(t(join(site, SITE_ONLY, 'trace.ct')), C.pathTable),
  failsWithoutText('paths: path #1 holds a private-path-shaped text (pattern home-macos)', 'example-user'));
await arm('private path, an I/O event', (t) => writeFileSync(t(join(site, SITE_ONLY, 'trace.ct')), C.event),
  failsWithoutText('events: event #0, content holds a private-path-shaped text (pattern home-root)', 'example-dir'));
await arm('private path, in the LIVE copy', (t) => writeFileSync(t(join(live, SHARED, 'trace.ct')), C.flat),
  fails(`[private-path] live:${SHARED}/trace.ct`));
await arm('private path, in a container no manifest names',
  (t) => writeFileSync(t(join(live, 't/99/99/9999orphan/trace.ct')), C.flat),
  fails('[private-path] live:t/99/99/9999orphan/trace.ct'));
await arm('private path, in a brotli-encoded container',
  (t) => writeFileSync(t(join(live, LIVE_ONLY, 'trace.ct')), brotliCompressSync(C.callArg)),
  fails(`[private-path] live:${LIVE_ONLY}/trace.ct`));
// A verdict answered from the cache keeps its findings: the flat-value container
// was decoded by the arm above, so this run decodes nothing.
await arm('private path, answered from the cache', (t) => writeFileSync(t(join(site, SITE_ONLY, 'trace.ct')), C.flat),
  (r, name) => {
    fails('[private-path]')(r, name);
    ok(/\(0 decoded, 6 from cache/.test(r.out), `${name}: every verdict came from the cache`);
  });

// ── 3b. The pattern file ─────────────────────────────────────────────────────
// The committed file is the one definition: its shape, and every pattern against
// a text it must match and a text it must not. A pattern without examples here
// fails, so a pattern cannot be added untested.
const EXAMPLES = {
  'home-linux': ['see /home/example-user/x.nr', 'a/home/example-user/x'],
  'home-macos': ['"/Users/example-user/proj"', '/Users/'],
  'home-windows': ['d:/users/example-user/x', 'xC:\\Users\\example-user'],
  'home-root': ['(/root/example-dir)', '/rooted/x'],
  'nix-store': [`/nix/store/${NIX_HASH}-example-source`, '/nix/store/0123456789abcdefghijklmnpqrstuvw-x'],
  'guix-store': [`x=/gnu/store/${NIX_HASH}-example`, `/gnu/store/${NIX_HASH}-`],
};
{
  const doc = JSON.parse(readFileSync(PATTERNS_FILE, 'utf8'));
  ok(doc.format === PATTERNS_FORMAT, `the pattern file states format ${PATTERNS_FORMAT}`);
  ok(Array.isArray(doc._comment) && doc._comment.length > 0 && doc._comment.join(' ').includes('PORTABLE SUBSET'),
    'the pattern file says why, and states the portable subset');
  ok(Array.isArray(doc.patterns) && doc.patterns.length >= 6
    && doc.patterns.every((p) => typeof p.name === 'string' && p.name.trim() && typeof p.description === 'string' && p.description.trim()),
    'every pattern has a non-empty name and description');
  const loaded = loadPatterns();
  ok(!loaded.why && loaded.patterns.length === doc.patterns.length, 'every regex compiles (JavaScript, u flag) and keeps to the portable subset');
  for (const p of loaded.patterns) {
    const ex = EXAMPLES[p.name];
    ok(Array.isArray(ex), `pattern ${p.name} has a positive and a negative example here`);
    ok(p.re.test(ex[0]), `pattern ${p.name} matches its positive example`);
    ok(!loaded.patterns.some((q) => q.re.test(ex[1])), `pattern ${p.name}'s negative example matches no pattern`);
  }
  // A Windows profile path is written with either separator, and in any case.
  const win = loaded.patterns.find((p) => p.name === 'home-windows');
  ok(win && ['C:\\Users\\example-user\\x', 'C:/Users/example-user/x', 'e:\\USERS\\example-user', 'c:/users\\example-user']
    .every((s) => win.re.test(s)), 'pattern home-windows matches both separator forms, in any letter case');
  // The stored bytes of a member are judged too. A member the decode already found
  // a text in is not reported twice; a member whose text the decode did not surface
  // is reported through its bytes. (Every member the decoder accepts is decoded, so
  // this arm drives the judgement with the helper's report shape directly.)
  const byBytes = privatePathCheck({ texts: [{ at: 'paths: path #1', text: '/home/example-user/a' }],
    raw: [{ member: 'paths.dat', text: '/home/example-user/a' }, { member: 'steps.dat', text: 'x /root/example-dir' }] },
  { patterns: loaded.patterns });
  ok(byBytes.length === 2 && byBytes[1].what === 'steps.dat: stored bytes hold a private-path-shaped text (pattern home-root)'
    && !byBytes.some((f) => f.what.includes('example')),
  'a member\'s stored bytes are judged, once per member, and the finding does not repeat the text');
  ok(nonPortable('(?<=x)/home/') && nonPortable('\\s') && nonPortable('(?i)a') && !nonPortable('(?:^|[\\/])\\x27'),
    'the portable-subset guard refuses lookbehind, \\s and inline flags, and accepts (?:, escaped punctuation and \\xHH');
}
{
  const bad = join(WORK, 'patterns');
  mkdirSync(bad, { recursive: true });
  const doc = JSON.parse(readFileSync(PATTERNS_FILE, 'utf8'));
  const variant = (name, body) => { const f = join(bad, name); writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body)); return f; };
  const refused = async (what, file, needle) => {
    const r = await check(std(), { patternsFile: file });
    ok(r.code === 2 && r.out.includes('the run is refused') && r.out.includes(needle), `pattern file ${what}: the run is REFUSED`);
  };
  await refused('missing', join(bad, 'absent.json'), 'cannot be read');
  await refused('not JSON', variant('broken.json', '{"format": '), 'does not parse as JSON');
  await refused('of another format', variant('format.json', { ...doc, format: 'x@1' }), 'states format');
  await refused('with an empty pattern list', variant('empty.json', { ...doc, patterns: [] }), 'lists no patterns');
  await refused('with a nameless pattern', variant('nameless.json', { ...doc, patterns: [{ ...doc.patterns[0], name: '' }] }), 'has no name');
  await refused('with a regex that does not compile', variant('nocompile.json',
    { ...doc, patterns: [{ ...doc.patterns[0], regex: '[/home/' }] }), 'does not compile');
  await refused('with a lookbehind', variant('lookbehind.json',
    { ...doc, patterns: [{ ...doc.patterns[0], regex: '(?<![a-z])/home/[a-z]' }] }), 'leaves the portable subset');
  // THE MUTATION: with the home-linux pattern removed, the flat-value planted defect
  // is no longer found, so its arm (which requires a FAIL) would be red.
  const without = variant('without-home-linux.json', { ...doc, patterns: doc.patterns.filter((p) => p.name !== 'home-linux') });
  const saved = readFileSync(join(site, SITE_ONLY, 'trace.ct'));
  writeFileSync(join(site, SITE_ONLY, 'trace.ct'), C.flat);
  let r;
  try { r = await check(std(), { patternsFile: without }); } finally { writeFileSync(join(site, SITE_ONLY, 'trace.ct'), saved); }
  ok(r.code === 0, 'mutation: with home-linux removed from the pattern file, the planted /home value is NOT found (its arm goes red)');
  assert.equal(treeDigest(CLEAN), CLEAN_DIGEST, 'the trees are restored after the mutation (sha256)');
  // The cache key carries the pattern file: the same container judged under the
  // committed file is a finding again, not a cached pass.
  writeFileSync(join(site, SITE_ONLY, 'trace.ct'), C.flat);
  try { r = await check(std()); } finally { writeFileSync(join(site, SITE_ONLY, 'trace.ct'), saved); }
  ok(r.code === 1 && r.out.includes('(pattern home-linux)'), 'a verdict reached under another pattern file is not reused');
  assert.equal(treeDigest(CLEAN), CLEAN_DIGEST, 'the trees are restored (sha256)');
}

// ── 4. Unchanged traces (N7) ─────────────────────────────────────────────────
for (const f of ['positions.json', 'calltrace.json', 'instructions.json']) {
  await arm(`N7: ${f} differs`, (t) => writeFileSync(t(join(live, SHARED, f)), '{"changed":true}\n'),
    fails(`[unchanged-trace] ${SHARED}/${f}: differs`));
}
await arm('N7: positions.json in one tree only', (t) => rmSync(t(join(site, SHARED, 'positions.json'))),
  fails(`[unchanged-trace] ${SHARED}/positions.json: present in the live copy only`));

// ── 5. The pointers parse ────────────────────────────────────────────────────
await arm('unparsable /src pointer', (t) => writeFileSync(t(join(live, 'src/chain-b/0xdef/current.json')), '{"withheld": tr'),
  fails('[pointer] live:src/chain-b/0xdef/current.json: does not parse as JSON'));
await arm('unreadable /src pointer', (t) => chmodSync(t(join(site, 'src/chain-a/0xabc/current.json')), 0o000),
  fails('[pointer] upload:src/chain-a/0xabc/current.json: cannot be read'));
await arm('unparsable d/<chain>/current.json', (t) => writeFileSync(t(join(live, 'd/chain-a/current.json')), '[1,'),
  fails('[pointer] live:d/chain-a/current.json: does not parse as JSON'));
await arm('d/<chain>/current.json that is not an object', (t) => writeFileSync(t(join(site, 'd/chain-a/current.json')), '"g2"\n'),
  fails('[pointer] upload:d/chain-a/current.json: is not a JSON object'));
await arm("the origin's d/<chain>/current.json unparsable", (t) => writeFileSync(t(join(origin, 'd/chain-b/current.json')), 'nope'),
  fails('[pointer] origin:d/chain-b/current.json: unreadable'));
await arm("the origin serves no d/<chain>/current.json the upload lacks", (t) => rmSync(t(join(origin, 'd/chain-b/current.json'))),
  fails('[pointer] origin:d/chain-b/current.json: is not served'));
await arm('no client registry', (t) => rmSync(t(join(site, 'registry/chains.v1.json'))),
  fails('[registry] upload:registry'));

rmSync(WORK, { recursive: true, force: true });
console.log(`check-served-trees selftest: ${n} assertions passed`);
