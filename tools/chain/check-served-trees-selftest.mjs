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
// The one exception is the upstream release build paths the allow-list names
// (`/home/aztec-dev/…`), which are public: they are read from the pinned npm
// artifact, and section 3c reads that artifact to prove it.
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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, gunzipSync } from 'node:zlib';
import {
  main, resolveHelper, loadPatterns, nonPortable, privatePathCheck, PATTERNS_FILE, PATTERNS_FORMAT,
  loadAllowlist, ALLOWLIST_FILE, ALLOWLIST_FORMAT, PER_CLASS_CHECKS, executedClassDisplayCheck,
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
// Two of the exact upstream release build paths the allow-list names.
const ALLOW = JSON.parse(readFileSync(ALLOWLIST_FILE, 'utf8'));
const PINNED = ALLOW.entries[0];
const UP_A = PINNED.paths.find((p) => p.endsWith('/fee_juice_contract/src/main.nr'));
const UP_B = PINNED.paths.find((p) => p.includes('/nargo/'));
assert.ok(UP_A && UP_B, 'the allow-list lists the FeeJuice main.nr and a nargo path');
const UP_DIR_PREFIX = UP_A.slice(0, UP_A.indexOf('/noir-projects/') + 1);   // the build root's checkout, with its '/'
// Synthetic host paths of OUR machines, one per pattern a build or fleet host
// would leave: none of them is excused, even in the path table.
const HOST_PATHS = {
  'home-linux': '/home/example-fleet-user/work/src/main.nr',
  'home-macos': '/Users/example-fleet-user/work/src/main.nr',
  'build-dir': '/build/example-build-dir/src/main.nr',
  'nix-var': '/nix/var/nix/profiles/per-user/example-fleet-user/profile/src/main.nr',
};
// Texts that come close to a listed path and are not one: each spelling that a
// prefix (or a normalising) comparison would have excused. Every one is a finding.
const NEAR_PREFIX = {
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
const upSpec = (over = {}) => cleanSpec({
  paths: ['/fixture/tx.avm', UP_A, 'std/cmp.nr', UP_B],
  body: [{ call: 0 }, { step: 1, line: 3 }, { step: 3, line: 4 }, { step: 0, line: 1 }, { return: true }],
  ...over,
});
function upstreamContainers() {
  const out = {
    upstream: container(upSpec()),
    upValue: container(upSpec({ body: [{ call: 0 },
      { step: 1, line: 3, values: [{ name: 'p', value: { string: UP_A } }] }, { return: true }] })),
    upEvent: container(upSpec({ body: [{ call: 0 }, { step: 1, line: 3 }, { event: `opened ${UP_B}` }, { return: true }] })),
    upArg: container(upSpec({ body: [{ call: 0 },
      { call: 1, args: [{ name: 'src', value: { string: UP_A } }] }, { step: 1, line: 3 }, { return: true }, { return: true }] })),
  };
  // The planted text is path #2 in each; UP_A beside it (path #1) stays excusable.
  for (const [name, p] of Object.entries(HOST_PATHS)) out[`host:${name}`] = container(upSpec({ paths: ['/fixture/tx.avm', UP_A, p, UP_B] }));
  for (const [name, p] of Object.entries(NEAR_PREFIX)) out[`near:${name}`] = container(upSpec({ paths: ['/fixture/tx.avm', UP_A, p, UP_B] }));
  for (const [name, p] of Object.entries(ESCAPES)) out[`esc:${name}`] = container(upSpec({ paths: ['/fixture/tx.avm', UP_A, p, UP_B] }));
  // A path through a dot segment into a home directory, in an I/O event: the
  // patterns must see it (a '.' does not hide a /home/ or /root/).
  out.allListed = container(upSpec({ paths: ['/fixture/tx.avm', ...PINNED.paths] }));
  // The path table's own bytes carry, after its last entry and outside every range
  // paths.off delimits, a listed path with a synthetic user's path appended.
  out.upTrailing = container(upSpec({ pathsDatSuffix: `${UP_A}/../../example-fleet-user/x` }));
  out.dotHome = container(upSpec({ body: [{ call: 0 }, { step: 1, line: 3 },
    { event: 'opened srv/../home/example-fleet-user/key' }, { return: true }] }));
  out.dotRoot = container(upSpec({ body: [{ call: 0 }, { step: 1, line: 3 },
    { event: 'opened x/./root/example-dir/key' }, { return: true }] }));
  return out;
}

// The clean one carries texts that come CLOSE to the private-path shapes and are
// not one (relative paths through `home`, a bare `/home/`, `/homepage`, a store
// prefix with a short hash), so the control shows the definition does not match
// them.
const NIX_HASH = '0123456789abcdfghijklmnpqrsvwxyz';
// The withheld transaction (check 6) and its instruction-level containers: the
// control holds only the transaction's instruction path and instruction-level frame
// names, as a recording no source resolved for does; each arm adds one thing that
// shows source.
const W_TX = `0x${'ef'.repeat(32)}`;
const W_AVM = `/aztec/${W_TX}.avm`;
const wSpec = (over = {}) => ({
  paths: [W_AVM],
  functions: ['<toplevel>', 'enqueued-call-0', 'context2'],
  body: [{ call: 0 }, { call: 1 }, { step: 0, line: 0 }, { call: 2 }, { step: 0, line: 0 }, { return: true },
    { return: true }, { return: true }],
  ...over,
});
function withheldContainers() {
  return {
    wClean: container(wSpec()),
    wSourcePath: container(wSpec({ paths: [W_AVM, 'contracts/example/src/main.nr'] })),
    wOtherTx: container(wSpec({ paths: [`/aztec/0x${'12'.repeat(32)}.avm`] })),
    wFunction: container(wSpec({ functions: ['<toplevel>', 'enqueued-call-0', 'Example::transfer'] })),
    wSourceView: container(wSpec({ srcviews: [{ path: 0, text: 'fn transfer(to: Field) { }' }] })),
  };
}   // 32 characters of the store alphabet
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
  ...upstreamContainers(),
  unknownMember: container({ ...clean, extraMember: 'extra.dat' }),
  ...withheldContainers(),
};

// ── The clean trees ──────────────────────────────────────────────────────────
const SHARED = 't/aa/bb/aabbtraceone';
const SITE_ONLY = 't/cc/dd/ccddtracetwo';
const LIVE_ONLY = 't/ee/ff/eefftracethree';
function put(dir, rel, body) {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), Buffer.isBuffer(body) || typeof body === 'string' ? body : `${JSON.stringify(body)}\n`);
}
// Every trace directory's manifest states its chain and its own tx (no facts are
// served for these, so no per-transaction check applies to them).
const traceTx = (d) => `0x${createHash('sha256').update(d).digest('hex')}`;
function traceDir(dir, d, ct, { encoding } = {}) {
  put(dir, `${d}/trace.ct`, encoding === 'br' ? brotliCompressSync(ct) : ct);
  put(dir, `${d}/manifest.json`, { schema: 1, chain: 'chain-a', tx: traceTx(d), container: { file: 'trace.ct',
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
// A trace whose path table carries the allow-listed upstream prefixes, beside the
// served facts that resolve its class to the pinned release (its manifest's chain
// and tx name them): the control PASSES with those findings excused.
const UP_DIR = 't/up/st/upstreamtrace';
const UP_TX = `0x${'ab'.repeat(32)}`;
const UP_FACTS = `d/chain-a/tx/abab/${UP_TX}.json`;
const OTHER_CLASS = `0x${'cd'.repeat(32)}`;
const upFacts = (replayOver = {}) => ({ chain: 'chain-a', id: { kind: 'hash', hash: UP_TX },
  native: { replay: {
    sourceLevel: false,
    contractRungs: [{ address: '0x03', rung: 2, positioned: 4 }, { address: '0x2f', rung: 3, positioned: 0 }],
    artifacts: [
      { address: '0x03', contractClassId: PINNED.class.contractClassId, resolved: true, origin: PINNED.class.origin },
      { address: '0x2f', contractClassId: OTHER_CLASS, resolved: false, origin: null },
    ],
    ...replayOver,
  } } });
put(site, `${UP_DIR}/trace.ct`, C.upstream);
put(site, `${UP_DIR}/manifest.json`, { schema: 1, chain: 'chain-a', tx: UP_TX, container: { file: 'trace.ct' } });
put(site, UP_FACTS, upFacts());
// A transaction whose facts withhold its source (check 6), served with nothing that
// shows source: its trace directory holds a manifest that names no bundle and
// claims no source level and a positions.json that positions nothing, and the
// refused class's pointer names no bundle. The control PASSES on it.
const W_DIR = 't/wh/ld/withheldtrace';
const W_FACTS = `d/chain-a/tx/efef/${W_TX}.json`;
const W_CLASS = `0x${'56'.repeat(32)}`;
const W_PTR = `src/chain-a/${W_CLASS}/current.json`;
const W_BUNDLE_ID = 'sha1:0123456789abcdef0123456789abcdef01234567';
const W_BUNDLE = `src/chain-a/${W_CLASS}/0123456789abcdef0123456789abcdef01234567.json`;
const wFacts = (replayOver = {}, artOver = {}) => ({ chain: 'chain-a', id: { kind: 'hash', hash: W_TX },
  native: { replay: {
    sourceWithheld: true,
    sourceLevel: false,
    contractRungs: [{ address: '0x05', rung: 3, positioned: 0 }],
    artifacts: [{ address: '0x05', contractClassId: W_CLASS, resolved: true, origin: 'npm:example-package@1.0.0 Example',
      bindingRefusal: 'debug-conflict', ...artOver }],
    ...replayOver,
  } } });
const wManifest = (over = {}) => ({ schema: 1, chain: 'chain-a', tx: W_TX, container: { file: 'trace.ct' },
  sourceBundles: {}, execution: { steps: 3, sourceLevel: false }, ...over });
put(site, W_FACTS, wFacts());
put(site, `${W_DIR}/manifest.json`, wManifest());
put(site, `${W_DIR}/positions.json`, { schema: 'avm-source-positions/1', tx: W_TX, steps: 3, positioned: 0, paths: [] });
put(site, `${W_DIR}/trace.ct`, C.wClean);
const wFrame = (over = {}) => ({ name: 'enqueued-call-0', depth: 1, step: 0, path: null, line: null, args: [],
  contractAddress: '0x05', ...over });
const wCalltrace = (frames = [wFrame()]) => ({ schema: 'avm-call-frames/3', tx: W_TX, callsOpened: 1, frames: frames.length + 1,
  steps: 2, foldRules: [], frame: [{ name: '<toplevel>', depth: 0, step: 0, path: null, line: null, args: [], contractAddress: null },
    ...frames] });
const wInstructions = (over = {}) => ({ schema: 'avm-instructions/2', tx: W_TX, isa: 'aztec-avm', path: W_AVM, steps: 2,
  counters: 2, pc: [0, 5], op: [1, 2], ...over });
put(site, `${W_DIR}/calltrace.json`, wCalltrace());
put(site, `${W_DIR}/instructions.json`, wInstructions());
put(site, W_PTR, { chain: 'chain-a', codeHash: W_CLASS, withheld: true });
// A container no manifest names, in both trees: it is scanned like any other.
// (Outside t/: a trace directory under t/ must carry a manifest.)
put(site, 'extra/orphan.ct', C.two);
put(live, 'x/99/99/9999orphan/trace.ct', C.two);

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

// The data files are passed explicitly, so a mutant copy of the check, which lives
// in this run's scratch directory rather than beside them, reads the same ones.
async function check(args, { run = main, cache = CACHE, ...opts } = {}) {
  const lines = [];
  const code = await run([...args, '--cache', cache, '--helper', HELPER], { log: (s) => lines.push(s),
    patternsFile: PATTERNS_FILE, allowlistFile: ALLOWLIST_FILE, ...opts });
  return { code, out: lines.join('\n') };
}
const std = () => ['--site', site, '--origin', origin, '--pointer-targets', live];

/**
 * One arm: mutate the clean trees (`mutate` returns the files it changed, which are
 * restored afterwards), run the check, judge the result, then assert the trees are
 * byte-for-byte the clean ones again.
 */
async function arm(name, mutate, judge, args = std, opts = {}) {
  const saved = new Map();
  const touch = (file) => {
    if (!saved.has(file)) saved.set(file, existsSync(file) ? readFileSync(file) : null);
    return file;
  };
  mutate(touch);
  let r;
  try { r = await check(args(), opts); } finally {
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
  ok(/8 containers \(8 decoded, 0 from cache/.test(r.out),
    'control: all eight containers are decoded, the unnamed ones and the brotli-encoded one included');
  ok(/, [1-9]\d* upstream path finding\(s\) excused/.test(r.out),
    'control: the upstream trace\'s path-table entries are excused (served facts resolve its class to the pinned release)');
  ok(r.out.includes('1 trace(s) in both trees'), 'control: the shared trace is compared');
  const again = await check(std());
  ok(again.code === 0 && /8 containers \(0 decoded, 8 from cache/.test(again.out),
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
  (t) => writeFileSync(t(join(live, 'x/99/99/9999orphan/trace.ct')), C.flat),
  fails('[private-path] live:x/99/99/9999orphan/trace.ct'));
// An unnamed container inside a NON-withheld trace directory is decoded and judged
// like every other container (check 2 and 3 cover every *.ct in both trees).
await arm('private path, in an unnamed container of a trace that withholds nothing',
  (t) => put(site, t(join(site, SITE_ONLY, 'extra.ct')) && `${SITE_ONLY}/extra.ct`, C.flat),
  fails(`[private-path] upload:${SITE_ONLY}/extra.ct: values: record 0, value of variable #0 holds`));
await arm('an undecodable unnamed container of a trace that withholds nothing',
  (t) => put(site, t(join(site, SITE_ONLY, 'extra.ct')) && `${SITE_ONLY}/extra.ct`, 'not a container'),
  fails(`[container] upload:${SITE_ONLY}/extra.ct: undecodable`));
await arm('private path, in a brotli-encoded container',
  (t) => writeFileSync(t(join(live, LIVE_ONLY, 'trace.ct')), brotliCompressSync(C.callArg)),
  fails(`[private-path] live:${LIVE_ONLY}/trace.ct`));
// A verdict answered from the cache keeps its findings: the flat-value container
// was decoded by the arm above, so this run decodes nothing.
await arm('private path, answered from the cache', (t) => writeFileSync(t(join(site, SITE_ONLY, 'trace.ct')), C.flat),
  (r, name) => {
    fails('[private-path]')(r, name);
    ok(/\(0 decoded, 8 from cache/.test(r.out), `${name}: every verdict came from the cache`);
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
  'build-dir': ['cd /build/example-build-dir', 'out/build/example'],
  'nix-var': ['/nix/var/nix/profiles/per-user/example-user', '/nix/variant/x'],
};
{
  const doc = JSON.parse(readFileSync(PATTERNS_FILE, 'utf8'));
  ok(doc.format === PATTERNS_FORMAT, `the pattern file states format ${PATTERNS_FORMAT}`);
  ok(Array.isArray(doc._comment) && doc._comment.length > 0 && doc._comment.join(' ').includes('PORTABLE SUBSET'),
    'the pattern file says why, and states the portable subset');
  ok(Array.isArray(doc.patterns) && doc.patterns.length >= 8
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
  // A '.' does not hide a home directory or the superuser's: a dot segment before
  // it, at the start or inside a path, is matched like any other boundary.
  const home = loaded.patterns.find((p) => p.name === 'home-linux');
  const root = loaded.patterns.find((p) => p.name === 'home-root');
  ok(['../home/example-user/x', 'srv/../home/example-user/x', './home/example-user/x', 'a/./home/example-user/x',
    `${UP_DIR_PREFIX}../../example-user/x`].every((t) => home.re.test(t))
    && ['../root/example-dir', 'x/./root/example-dir', '/srv/../root/example-dir'].every((t) => root.re.test(t)),
  'patterns home-linux and home-root match after a . or .. segment');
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
  // THE MUTATION of the dot fix: with '.' put back among the characters that may not
  // precede a match, a home directory reached through a dot segment is missed.
  const dotted = variant('dot-hides.json', { ...doc, patterns: doc.patterns.map((p) => ({ ...p,
    regex: p.regex.split('[^A-Za-z0-9_~-]').join('[^A-Za-z0-9._~-]') })) });
  for (const [key, needle] of [['dotHome', 'pattern home-linux'], ['dotRoot', 'pattern home-root']]) {
    const savedUp = readFileSync(join(site, UP_DIR, 'trace.ct'));
    writeFileSync(join(site, UP_DIR, 'trace.ct'), C[key]);
    let good; let bad;
    try {
      good = await check(std());
      bad = await check(std(), { patternsFile: dotted, cache: join(WORK, 'cache-dotted') });
    } finally { writeFileSync(join(site, UP_DIR, 'trace.ct'), savedUp); }
    ok(good.code === 1 && good.out.includes(`events: event #0, content holds a private-path-shaped text (${needle})`),
      `a home directory reached through a dot segment (${key}) FAILS`);
    ok(bad.code === 0, `mutation: with '.' hiding a match again, ${key} is NOT found (its arm goes red)`);
    assert.equal(treeDigest(CLEAN), CLEAN_DIGEST, 'the trees are restored (sha256)');
  }
  // The cache key carries the pattern file: the same container judged under the
  // committed file is a finding again, not a cached pass.
  writeFileSync(join(site, SITE_ONLY, 'trace.ct'), C.flat);
  try { r = await check(std()); } finally { writeFileSync(join(site, SITE_ONLY, 'trace.ct'), saved); }
  ok(r.code === 1 && r.out.includes('(pattern home-linux)'), 'a verdict reached under another pattern file is not reused');
  assert.equal(treeDigest(CLEAN), CLEAN_DIGEST, 'the trees are restored (sha256)');
}

// ── 3c. Upstream paths: the allow-list ───────────────────────────────────────
// The pinned artifact itself, read: the allow-listed paths must be EXACTLY the
// absolute paths of that artifact's own debug information (its `file_map`): every
// listed path is one of them, and none of them is left out.
// The tarball comes from $BT_UPSTREAM_ARTIFACT_TGZ, else a cache, else a fetch
// under a hard timeout; whichever it is, its sha512 must equal the integrity the
// allow-list cites, so no unverified byte is read.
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
async function pinnedTarball(entry) {
  const want = entry.release.integrity;
  const verify = (b) => `sha512-${createHash('sha512').update(b).digest('base64')}` === want;
  const env = process.env.BT_UPSTREAM_ARTIFACT_TGZ;
  if (env) {
    const b = readFileSync(env);
    assert.ok(verify(b), `$BT_UPSTREAM_ARTIFACT_TGZ (${env}) does not match the cited integrity`);
    return { bytes: b, from: '$BT_UPSTREAM_ARTIFACT_TGZ' };
  }
  const cached = join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? '.', '.cache'), 'blocktracer', 'upstream',
    `${createHash('sha256').update(want).digest('hex').slice(0, 32)}.tgz`);
  if (existsSync(cached) && verify(readFileSync(cached))) return { bytes: readFileSync(cached), from: 'the cache' };
  let res;
  try {
    res = await fetch(entry.release.tarball, { signal: AbortSignal.timeout(60000), headers: { 'user-agent': 'artifact-check/1' } });
  } catch (e) {
    throw new Error(`the pinned release cannot be read: set $BT_UPSTREAM_ARTIFACT_TGZ to ${entry.release.tarball} (${e.message})`);
  }
  assert.ok(res.ok, `fetching ${entry.release.tarball}: HTTP ${res.status}`);
  const b = Buffer.from(await res.arrayBuffer());
  assert.ok(verify(b), `${entry.release.tarball} does not match the cited integrity`);
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(cached, b);
  return { bytes: b, from: entry.release.tarball };
}
/**
 * How `listed` differs from the absolute `file_map` paths of `artifact`:
 * `{extra: listed paths the artifact does not carry, missing: absolute artifact
 * paths not listed}`.
 */
const listedVersusArtifact = (artifact, listed) => {
  const abs = new Set(Object.values(artifact.file_map ?? {}).map((f) => f?.path)
    .filter((p) => typeof p === 'string' && p.startsWith('/')));
  return { extra: listed.filter((p) => !abs.has(p)), missing: [...abs].filter((p) => !listed.includes(p)), abs };
};
{
  const doc = ALLOW;
  ok(doc.format === ALLOWLIST_FORMAT, `the allow-list states format ${ALLOWLIST_FORMAT}`);
  const comment = Array.isArray(doc._comment) ? doc._comment.join(' ') : '';
  ok(comment.includes('REVIEWED DATA FILE') && comment.includes('native.replay.artifacts[]')
    && comment.includes('contractClassId') && comment.includes('native.replay.contractRungs[]'),
  'the allow-list says every change to it is reviewed, and names the served fields it rests on');
  const loaded = loadAllowlist();
  ok(!loaded.why && loaded.entries.length === doc.entries.length, 'the committed allow-list loads');
  for (const e of doc.entries) {
    const tgz = await pinnedTarball(e);
    const member = tarMember(gunzipSync(tgz.bytes), e.artifact);
    ok(member !== null, `${e.name}: the pinned release (read from ${tgz.from}, sha512 verified) holds ${e.artifact}`);
    const artifact = JSON.parse(member.toString('utf8'));
    const d = listedVersusArtifact(artifact, e.paths);
    ok(d.extra.length === 0, `${e.name}: every one of the ${e.paths.length} listed paths is a file_map path of the pinned artifact`);
    ok(d.missing.length === 0 && d.abs.size === e.paths.length,
      `${e.name}: the list is exactly the artifact's ${d.abs.size} absolute file_map paths (none missing, none extra)`);
    // The same reading reports a path the artifact does not carry, and a listed
    // path left out, so the two assertions above can fail.
    const withExtra = listedVersusArtifact(artifact, [...e.paths, `${UP_A}.bak`]);
    const withOneOut = listedVersusArtifact(artifact, e.paths.slice(1));
    ok(withExtra.extra.length === 1 && withOneOut.missing.length === 1,
      `${e.name}: control: an extra path and a left-out path are each reported`);
  }
}
{
  // A missing or malformed allow-list refuses the run, as the pattern file does.
  const bad = join(WORK, 'allowlists');
  mkdirSync(bad, { recursive: true });
  const variant = (name, body) => { const f = join(bad, name); writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body)); return f; };
  const withEntry = (over) => ({ ...ALLOW, entries: [{ ...PINNED, ...over }] });
  const refused = async (what, file, needle) => {
    const r = await check(std(), { allowlistFile: file });
    ok(r.code === 2 && r.out.includes('the upstream allow-list cannot be used') && r.out.includes(needle),
      `allow-list ${what}: the run is REFUSED`);
  };
  await refused('missing', join(bad, 'absent.json'), 'cannot be read');
  await refused('not JSON', variant('broken.json', '{"format": '), 'does not parse as JSON');
  await refused('of another format', variant('format.json', { ...ALLOW, format: 'x@1' }), 'states format');
  await refused('with no entries', variant('empty.json', { ...ALLOW, entries: [] }), 'lists no entries');
  // Format @2 lists exact paths, each the one spelling of a file.
  await refused('of the prefix format (@1)', variant('v1.json', { ...ALLOW, format: 'blocktracer/private-path-allowlist@1' }), 'states format');
  await refused('with prefixes', variant('prefixes.json', withEntry({ prefixes: [UP_DIR_PREFIX] })), 'exact paths only');
  await refused('with no paths', variant('nopaths.json', withEntry({ paths: [] })), 'lists no paths');
  for (const [what, path, needle] of [
    ['a relative path', 'home/aztec-dev/x.nr', 'is not absolute'],
    ['a directory', UP_DIR_PREFIX, 'ends in /'],
    ['a .. segment', `${UP_DIR_PREFIX}../x.nr`, '. or .. segment'],
    ['a . segment', `${UP_DIR_PREFIX}./x.nr`, '. or .. segment'],
    ['an empty segment', UP_A.replace('/noir-projects/', '//noir-projects/'), 'empty segment'],
    ['a backslash', `${UP_DIR_PREFIX}x\\y.nr`, 'backslash'],
    ['a percent sign', `${UP_DIR_PREFIX}%2e%2e/x.nr`, 'percent sign'],
    ['a control character', `${UP_DIR_PREFIX}x\ny.nr`, 'control character'],
  ]) {
    await refused(`with ${what} listed`, variant(`bad-${what.replace(/\W+/g, '-')}.json`, withEntry({ paths: [...PINNED.paths, path] })), needle);
  }
  await refused('with a repeated path', variant('repeat.json', withEntry({ paths: [...PINNED.paths, UP_A] })), 'repeats the path');
  await refused('without a sha512 integrity', variant('nointegrity.json',
    withEntry({ release: { ...PINNED.release, integrity: 'sha1-abc' } })), 'sha512 integrity');
  await refused('without a class id', variant('noclass.json',
    withEntry({ class: { ...PINNED.class, contractClassId: '0x1F85' } })), 'contractClassId');
}
{
  // The stored bytes of the path table: an allowed text is removed before its
  // printable runs are judged, so what is left is judged unchanged; any other
  // member's bytes are judged as they are.
  const { patterns } = loadPatterns();
  const allow = loadAllowlist();
  const texts = [{ at: 'paths: path #1', text: UP_A }];
  // `pathTable` is the helper's exact byte range of each path id's text in paths.dat,
  // and `offset` a run's first byte there.
  const table = [null, [11, 11 + UP_A.length]];
  const at = (text, offset = 10) => ({ texts, pathTable: table, raw: [{ member: 'paths.dat', text, offset }] });
  const only = privatePathCheck(at(`|${UP_A}B@`), { patterns, allow });
  ok(only.length === 2 && only.every((f) => Array.isArray(f.excuse)),
    'the path table\'s stored bytes holding only an allowed entry\'s exact range are excusable with it');
  const plus = privatePathCheck(at(`|${UP_A}^${HOST_PATHS['home-linux']}`), { patterns, allow });
  ok(plus.some((f) => f.what.startsWith('paths.dat:') && !f.excuse),
    'a host path beside an allowed text in the path table\'s stored bytes is a finding no entry excuses');
  const copy = privatePathCheck(at(`|${UP_A}|${UP_A}/../../example-fleet-user/x`), { patterns, allow });
  ok(copy.some((f) => f.what.startsWith('paths.dat:') && !f.excuse),
    'a second copy of a listed path outside every entry\'s range is a finding no entry excuses');
  const shifted = privatePathCheck(at(`|${UP_A}B@`, 9), { patterns, allow });
  ok(shifted.some((f) => f.what.startsWith('paths.dat:') && !f.excuse),
    'a listed path one byte away from its entry\'s range is a finding no entry excuses');
  const noOffset = privatePathCheck({ texts, pathTable: table, raw: [{ member: 'paths.dat', text: `|${UP_A}B@` }] }, { patterns, allow });
  ok(noOffset.some((f) => f.what.startsWith('paths.dat:') && !f.excuse),
    'a path-table run without an offset has nothing removed: a finding no entry excuses');
  const elsewhere = privatePathCheck({ texts, raw: [{ member: 'values.dat', text: `x ${UP_A}` }] }, { patterns, allow });
  ok(elsewhere.some((f) => f.what.startsWith('values.dat:') && !f.excuse),
    'an allowed text in another member\'s stored bytes is a finding no entry excuses');
  const inValue = privatePathCheck({ texts: [{ at: 'values: record 0, value of variable #0', text: UP_A }] }, { patterns, allow });
  ok(inValue.length === 1 && !inValue[0].excuse, 'an allowed text outside the path table is a finding no entry excuses');
}

// The arms over real containers and trees. Each must FAIL; the control (the clean
// trees, whose upstream trace PASSES) is the "field equal" case.
const NOT_EXCUSED = 'is not excused here';
const swapUp = (key) => (t) => writeFileSync(t(join(site, UP_DIR, 'trace.ct')), C[key]);
const setFacts = (body) => (t) => writeFileSync(t(join(site, UP_FACTS)), typeof body === 'string' ? body : `${JSON.stringify(body)}\n`);
const UP_ARMS = [
  { name: 'an upstream path in a value', mutate: swapUp('upValue'),
    needle: '[private-path] upload:t/up/st/upstreamtrace/trace.ct: values: record 0, value of variable #0 holds' },
  { name: 'an upstream path in an I/O event', mutate: swapUp('upEvent'),
    needle: 'events: event #0, content holds a private-path-shaped text (pattern home-linux)' },
  { name: 'an upstream path in a call argument', mutate: swapUp('upArg'),
    needle: 'calls: call 1, argument #0 holds a private-path-shaped text (pattern home-linux)' },
  ...Object.keys(HOST_PATHS).map((p) => ({ name: `a host path (${p}) in the path table`, mutate: swapUp(`host:${p}`),
    needle: `paths: path #2 holds a private-path-shaped text (pattern ${p})` })),
  ...Object.keys(NEAR_PREFIX).map((k) => ({ name: `a path that ${k} an allowed prefix, in the path table`,
    mutate: swapUp(`near:${k}`), needle: 'paths: path #2 holds a private-path-shaped text' })),
  ...Object.keys(ESCAPES).map((k) => ({ name: `a path that ${k}, in the path table`,
    mutate: swapUp(`esc:${k}`), needle: 'paths: path #2 holds a private-path-shaped text' })),
  // native.replay.artifacts[] and contractRungs[] are judged whole (every rung, no duplicates).
  { name: 'a contract missing from artifacts[] positioned steps', mutate: setFacts(upFacts({ contractRungs: [
    { address: '0x03', positioned: 4 }, { address: '0x2f', positioned: 0 }, { address: '0x77', positioned: 3 }] })),
  needle: 'does not state positioned: 0 for a contract that is not in native.replay.artifacts[]' },
  { name: 'two artifacts[] entries for one address', mutate: setFacts(upFacts({
    artifacts: [{ address: '0x2f', contractClassId: OTHER_CLASS, resolved: false, origin: null },
      { address: '0x2f', contractClassId: PINNED.class.contractClassId, resolved: true, origin: PINNED.class.origin }],
    contractRungs: [{ address: '0x2f', positioned: 4 }] })),
  needle: 'native.replay.artifacts[0] and [1] name one address' },
  { name: 'two artifacts[] entries for one class', mutate: setFacts(upFacts({
    artifacts: [{ address: '0x03', contractClassId: PINNED.class.contractClassId, resolved: true, origin: PINNED.class.origin },
      { address: '0x04', contractClassId: PINNED.class.contractClassId, resolved: true, origin: PINNED.class.origin }],
    contractRungs: [{ address: '0x03', positioned: 4 }, { address: '0x04', positioned: 4 }] })),
  needle: 'native.replay.artifacts[0] and [1] name one contractClassId' },
  { name: 'two contractRungs[] entries for one address', mutate: setFacts(upFacts({ contractRungs: [
    { address: '0x03', positioned: 4 }, { address: '0x03', positioned: 4 }, { address: '0x2f', positioned: 0 }] })),
  needle: 'native.replay.contractRungs[0] and [1] name one address' },
  { name: 'the facts field absent (no native.replay.artifacts)', mutate: setFacts(upFacts({ artifacts: undefined })), needle: NOT_EXCUSED },
  { name: 'the facts name a different class', mutate: setFacts(upFacts({ artifacts: [
    { address: '0x03', contractClassId: OTHER_CLASS, resolved: true, origin: PINNED.class.origin }] })), needle: NOT_EXCUSED },
  { name: 'the facts name the class unresolved', mutate: setFacts(upFacts({ artifacts: [
    { address: '0x03', contractClassId: PINNED.class.contractClassId, resolved: false, origin: null }] })), needle: NOT_EXCUSED },
  { name: 'the facts resolve the class to another origin', mutate: setFacts(upFacts({ artifacts: [
    { address: '0x03', contractClassId: PINNED.class.contractClassId, resolved: true, origin: 'npm:example-user-package@1.0.0 Example' }] })),
  needle: NOT_EXCUSED },
  { name: 'the class id upper-cased in the facts', mutate: setFacts(upFacts({ artifacts: [
    { address: '0x03', contractClassId: PINNED.class.contractClassId.toUpperCase(), resolved: true, origin: PINNED.class.origin }] })),
  needle: NOT_EXCUSED },
  { name: 'a user class beside it positioned steps', mutate: setFacts(upFacts({ contractRungs: [
    { address: '0x03', positioned: 4 }, { address: '0x2f', positioned: 7 }] })), needle: NOT_EXCUSED },
  { name: 'a user class beside it with no contractRungs', mutate: setFacts(upFacts({ contractRungs: undefined })), needle: NOT_EXCUSED },
  { name: 'the facts unparsable', mutate: setFacts('{"native": '), needle: NOT_EXCUSED },
  { name: 'no served facts for the trace', mutate: (t) => rmSync(t(join(site, UP_FACTS))), needle: NOT_EXCUSED },
  { name: 'a manifest that states no tx', mutate: (t) => writeFileSync(t(join(site, UP_DIR, 'manifest.json')),
    JSON.stringify({ schema: 1, chain: 'chain-a', container: { file: 'trace.ct' } })), needle: NOT_EXCUSED },
  { name: 'a listed path with a suffix in the path table\'s bytes, outside every entry', mutate: swapUp('upTrailing'),
    needle: `[private-path] upload:${UP_DIR}/trace.ct: paths.dat: stored bytes hold a private-path-shaped text (pattern home-linux)` },
  { name: 'the upstream container where no manifest names it', mutate: (t) => writeFileSync(t(join(site, 'extra/orphan.ct')), C.upstream),
    needle: '[private-path] upload:extra/orphan.ct: paths: path #1' },
  { name: 'the upstream container in the live copy, whose tree serves no facts for it',
    mutate: (t) => writeFileSync(t(join(live, SHARED, 'trace.ct')), C.upstream), needle: `[private-path] live:${SHARED}/trace.ct` },
];
for (const a of UP_ARMS) await arm(`upstream: ${a.name}`, a.mutate, fails(a.needle));
// The excuse is PER PATH: in one path table, the listed path is excused and the
// host path beside it is still the finding, the only one.
await arm('upstream: a listed path and a fleet path in one path table', swapUp('host:home-linux'), (r, name) => {
  fails('paths: path #2 holds a private-path-shaped text (pattern home-linux)')(r, name);
  ok(!r.out.includes('path #1 holds') && !r.out.includes('path #3 holds'), `${name}: the listed paths beside it are excused`);
});
await arm('upstream: every listed path, in a resolved FeeJuice path table', swapUp('allListed'), (r, name) => {
  if (r.code !== 0) console.log(r.out);
  const m = /, (\d+) upstream path finding\(s\) excused/.exec(r.out);
  ok(r.code === 0 && m && Number(m[1]) >= PINNED.paths.length, `${name}: PASSES with each of the ${PINNED.paths.length} paths excused`);
});
await arm('upstream: a contract absent from artifacts[] with positioned: 0', setFacts(upFacts({ contractRungs: [
  { address: '0x03', positioned: 4 }, { address: '0x2f', positioned: 0 }, { address: '0x77', positioned: 0 }] })), (r, name) => {
  if (r.code !== 0) console.log(r.out);
  ok(r.code === 0, `${name}: PASSES (it contributed no source position)`);
});
// "Field equal → passes", stated as its own arm: the clean trees with the facts
// rewritten byte-for-byte the same PASS, and the excused count is not zero.
await arm('upstream: the facts name the pinned class, resolved, to its origin', setFacts(upFacts()), (r, name) => {
  if (r.code !== 0) console.log(r.out);
  ok(r.code === 0 && /, [1-9]\d* upstream path finding\(s\) excused/.test(r.out), `${name}: PASSES with the findings excused`);
});

// THE MUTATIONS. Each is a copy of the check with one decision changed, run over the
// arms that decision serves; each arm must stop failing under it, or the arm does
// not test that decision. The copies are written to this run's scratch directory,
// never beside the check, and are handed the committed data files (`check`); they
// use their own cache, so no verdict the original reached is reused. (The I/O-event
// arm is not listed under the first mutant: its text is not a listed path, so the
// exact comparison alone keeps it failing there.) The scan's per-section reporting
// is load-bearing too: reporting each text once per container instead hides the
// value arm's text behind the path table's.
const SRC = readFileSync(join(HERE, 'check-served-trees.mjs'), 'utf8');
async function withMutant(name, edits, body) {
  let src = SRC;
  for (const [from, to] of edits) {
    ok(src.split(from).length === 2, `mutation "${name}": its target occurs once in the check`);
    src = src.replace(from, to);
  }
  const file = join(WORK, `check-served-trees-mutant-${process.pid}-${createHash('sha256').update(name).digest('hex').slice(0, 8)}.mjs`);
  writeFileSync(file, src);
  try {
    const mutant = await import(`${pathToFileURL(file).href}?${Date.now()}`);
    await body(mutant);
  } finally {
    rmSync(file, { force: true });
  }
}
async function mutantArms(m, arms) {
  await withMutant(m.name, m.edits, async (mutant) => {
    for (const armName of m.arms) {
      const a = arms.find((x) => x.name === armName);
      assert.ok(a, `mutation ${m.name}: no arm ${armName}`);
      await arm(`mutation "${m.name}": ${armName}`, a.mutate, (r, name) => {
        if (r.code !== 0) console.log(r.out);
        ok(r.code === 0, `${name}: the planted defect PASSES under the mutant (its arm goes red)`);
      }, std, { run: mutant.main, cache: join(WORK, 'cache-mutant') });
    }
  });
}
const MUTANTS = [
  { name: 'the allow-list applied everywhere, not only in the path table',
    edits: [['const entry = section === PATH_TABLE_SECTION ? allowEntryFor(', 'const entry = true ? allowEntryFor(']],
    arms: ['an upstream path in a value', 'an upstream path in a call argument'] },
  { name: 'prefix matching restored',
    edits: [['if (e.paths.has(text)) return e.name;',
      "if (['/home/aztec-dev/aztec-packages/', '/home/aztec-dev/nargo/'].some((pre) => text.startsWith(pre))) return e.name;"]],
    arms: Object.keys(ESCAPES).map((k) => `a path that ${k}, in the path table`) },
  { name: 'the served-facts condition dropped',
    edits: [['const why = upstreamExcuse({', "const why = '' && upstreamExcuse({"]],
    arms: ['the facts name a different class', 'the facts name the class unresolved', 'the facts field absent (no native.replay.artifacts)',
      'a user class beside it positioned steps', 'no served facts for the trace'] },
  { name: 'only artifacts[] rungs judged',
    edits: [['    if (r.positioned !== 0) {\n      return `${factsRel} native.replay.contractRungs[${j}] does not state',
      '    if (i !== undefined && r.positioned !== 0) {\n      return `${factsRel} native.replay.contractRungs[${j}] does not state']],
    arms: ['a contract missing from artifacts[] positioned steps'] },
  { name: 'every copy of an excusable text removed from the path table\'s bytes',
    edits: [["rest = rest.slice(0, a) + '\\0'.repeat(b - a) + rest.slice(b);", "rest = rest.split(r.text.slice(a, b)).join('\\0');"]],
    arms: ['a listed path with a suffix in the path table\'s bytes, outside every entry'] },
  { name: 'duplicates not refused',
    edits: [['if (byAddr.has(ak)) return', 'if (false) return'], ['if (byClass.has(ck)) return', 'if (false) return'],
      ['if (rungAt.has(rk)) return', 'if (false) return']],
    arms: ['two artifacts[] entries for one address', 'two artifacts[] entries for one class', 'two contractRungs[] entries for one address'] },
];
for (const m of MUTANTS) await mutantArms(m, UP_ARMS);

// ── 6. A withheld execution shows no source ──────────────────────────────────
const wPut = (tree, rel, body) => (t) => put(tree, t(join(tree, rel)) && rel, body);
const W_ARMS = [
  { name: 'the trace manifest names a source bundle', mutate: wPut(site, `${W_DIR}/manifest.json`,
    wManifest({ sourceBundles: { [W_CLASS]: W_BUNDLE_ID } })),
  needle: `[executed-class] upload:${W_DIR}/manifest.json: names 1 source bundle(s)` },
  { name: 'positions served', mutate: wPut(site, `${W_DIR}/positions.json`,
    { schema: 'avm-source-positions/1', tx: W_TX, steps: 3, positioned: 2, paths: ['contracts/example/src/main.nr'] }),
  needle: `[executed-class] upload:${W_DIR}/positions.json: serves source positions` },
  { name: 'a positions.json that does not parse', mutate: wPut(site, `${W_DIR}/positions.json`, '{"positioned": '),
    needle: `[executed-class] upload:${W_DIR}/positions.json: serves source positions` },
  { name: 'the manifest claims source level', mutate: wPut(site, `${W_DIR}/manifest.json`,
    wManifest({ execution: { steps: 3, sourceLevel: true } })), needle: 'claims execution.sourceLevel' },
  { name: 'the facts claim source level', mutate: wPut(site, W_FACTS, wFacts({ sourceLevel: true })),
    needle: `[executed-class] upload:${W_FACTS}: claims native.replay.sourceLevel` },
  { name: 'a named bundle carries debug_symbols', mutate: (t) => {
    wPut(site, `${W_DIR}/manifest.json`, wManifest({ sourceBundles: { [W_CLASS]: W_BUNDLE_ID } }))(t);
    wPut(site, W_BUNDLE, { schema: 1, codeHash: W_CLASS, sources: [], debug: { debug_symbols: 'x' } })(t);
  }, needle: `[executed-class] upload:${W_BUNDLE}: carries debug.debug_symbols` },
  { name: 'the manifest carries file_map', mutate: wPut(site, `${W_DIR}/manifest.json`,
    wManifest({ debug: { file_map: { 0: { path: 'src/main.nr' } } } })),
  needle: `[executed-class] upload:${W_DIR}/manifest.json: carries debug.file_map` },
  { name: 'the refused class\'s pointer names a bundle', mutate: wPut(site, W_PTR,
    { chain: 'chain-a', codeHash: W_CLASS, sourceBundleId: W_BUNDLE_ID, bundle: W_BUNDLE }),
  needle: `[executed-class] upload:${W_PTR}: names a source bundle for a class whose binding the transaction refuses` },
  { name: 'a bindingRefusal without sourceWithheld', mutate: wPut(site, W_FACTS, wFacts({ sourceWithheld: undefined })),
    needle: 'bindingRefusal is set and native.replay.sourceWithheld is not' },
  { name: 'sourceWithheld alone, with a bundle named', mutate: (t) => {
    wPut(site, W_FACTS, wFacts({}, { bindingRefusal: null }))(t);
    wPut(site, `${W_DIR}/manifest.json`, wManifest({ sourceBundles: { [W_CLASS]: W_BUNDLE_ID } }))(t);
  }, needle: 'names 1 source bundle(s) for a transaction whose facts withhold source (native.replay.sourceWithheld is set)' },
  { name: 'facts that do not parse', mutate: wPut(site, W_FACTS, '{"native": {"replay": '),
    needle: `[executed-class] upload:${W_FACTS}: does not parse as JSON` },
  { name: 'the same in the LIVE copy', mutate: (t) => {
    wPut(live, W_FACTS, wFacts())(t);
    // Its own trace address, so the unchanged-trace check has nothing to compare.
    wPut(live, 't/wl/ld/withheldlive/manifest.json', wManifest({ sourceBundles: { [W_CLASS]: W_BUNDLE_ID } }))(t);
    // With the container it names: a missing one fails for any trace (check 6a).
    wPut(live, 't/wl/ld/withheldlive/trace.ct', C.wClean)(t);
  }, needle: '[executed-class] live:t/wl/ld/withheldlive/manifest.json: names 1 source bundle(s)' },
  // The trace's OWN container, as decoded, and its call trace and instruction listing.
  ...[['wSourcePath', 'a source path in the path table', 'its path table holds 1 source path(s)'],
    ['wOtherTx', 'another transaction\'s instruction path in the path table', 'its path table holds 1 source path(s)'],
    ['wFunction', 'a source-level function name', 'its function table holds 1 source-level function name(s)'],
    ['wSourceView', 'a source view', 'it carries 1 source view(s)'],
  ].map(([key, what, needle]) => ({ name: `the trace's container carries ${what}`,
    mutate: (t) => writeFileSync(t(join(site, W_DIR, 'trace.ct')), C[key]),
    needle: `[executed-class] upload:${W_DIR}/trace.ct: ${needle}` })),
  { name: 'a call-trace frame placed in source', mutate: wPut(site, `${W_DIR}/calltrace.json`,
    wCalltrace([wFrame({ path: 'contracts/example/src/main.nr', line: 7 })])),
  needle: `[executed-class] upload:${W_DIR}/calltrace.json: places 2 item(s) in source` },
  { name: 'a call-trace frame with a source-level name', mutate: wPut(site, `${W_DIR}/calltrace.json`,
    wCalltrace([wFrame({ name: 'Example::transfer' })])),
  needle: `[executed-class] upload:${W_DIR}/calltrace.json: holds 1 frame(s) with a source-level function name` },
  { name: 'a call trace that does not parse', mutate: wPut(site, `${W_DIR}/calltrace.json`, '{"frame": ['),
    needle: `[executed-class] upload:${W_DIR}/calltrace.json: does not parse as JSON` },
  { name: 'an instruction listing naming a source path', mutate: wPut(site, `${W_DIR}/instructions.json`,
    wInstructions({ path: 'contracts/example/src/main.nr' })),
  needle: `[executed-class] upload:${W_DIR}/instructions.json: names a path other than the transaction's instruction path` },
  { name: 'an instruction listing carrying source lines', mutate: wPut(site, `${W_DIR}/instructions.json`,
    wInstructions({ line: [3, 4] })),
  needle: `[executed-class] upload:${W_DIR}/instructions.json: places 1 item(s) in source (line)` },
  { name: 'a trace manifest spelling the tx in upper case', mutate: wPut(site, `${W_DIR}/manifest.json`,
    wManifest({ tx: `0x${W_TX.slice(2).toUpperCase()}`, sourceBundles: { [W_CLASS]: W_BUNDLE_ID } })),
  needle: `[executed-class] upload:${W_DIR}/manifest.json: names 1 source bundle(s)` },
];
for (const a of W_ARMS) await arm(`withheld: ${a.name}`, a.mutate, fails(a.needle));
// Controls: the same objects served for a transaction whose facts do NOT withhold
// (the fields absent, false or null) PASS, so the arms above fail on the fields.
const showsSource = (t) => {
  wPut(site, `${W_DIR}/manifest.json`, wManifest({ sourceBundles: { [W_CLASS]: W_BUNDLE_ID }, execution: { steps: 3, sourceLevel: true } }))(t);
  wPut(site, `${W_DIR}/positions.json`, { schema: 'avm-source-positions/1', tx: W_TX, steps: 3, positioned: 2, paths: ['src/main.nr'] })(t);
  wPut(site, W_PTR, { chain: 'chain-a', codeHash: W_CLASS, sourceBundleId: W_BUNDLE_ID, bundle: W_BUNDLE })(t);
};
const passes = (r, name) => {
  if (r.code !== 0) console.log(r.out);
  ok(r.code === 0 && !r.out.includes('[executed-class]'), `${name}: PASSES`);
};
await arm('withheld control: the withheld transaction serving no source', () => {}, passes);
for (const [what, replay, art] of [
  ['absent', { sourceWithheld: undefined, sourceLevel: true }, { bindingRefusal: undefined }],
  ['false / null', { sourceWithheld: false, sourceLevel: true }, { bindingRefusal: null }],
]) {
  await arm(`withheld control: the fields ${what}, with source shown`, (t) => {
    wPut(site, W_FACTS, wFacts(replay, art))(t);
    showsSource(t);
  }, passes);
}
// THE MUTATIONS: without the check, every arm above passes; with the agreement rule
// removed from the source, the refusal-without-withheld arm passes; with the trace's
// own container and sidecars not judged, those arms pass; with the tx compared as
// spelled, the upper-case arm passes.
{
  const at = PER_CLASS_CHECKS.indexOf(executedClassDisplayCheck);
  ok(at >= 0, 'check 6 is registered in PER_CLASS_CHECKS');
  PER_CLASS_CHECKS.splice(at, 1);
  try {
    for (const a of W_ARMS) {
      await arm(`mutation "check 6 removed": ${a.name}`, a.mutate, (r, name) => {
        if (r.code !== 0) console.log(r.out);
        ok(r.code === 0, `${name}: the planted defect PASSES without the check (its arm goes red)`);
      });
    }
  } finally {
    PER_CLASS_CHECKS.splice(at, 0, executedClassDisplayCheck);
  }
  const W_MUTANTS = [
    { name: 'agreement rule removed',
      edits: [["      if (!withheld) {\n        fail('executed-class', object, `native.replay.artifacts[",
        "      if (false) {\n        fail('executed-class', object, `native.replay.artifacts["]],
      arms: ['a bindingRefusal without sourceWithheld'] },
    { name: 'the withheld trace\'s own container and sidecars not judged',
      edits: [['          named = `${dir}/${cfile}`;\n          judgeContainer(named);', '          named = `${dir}/${cfile}`;'],
        ["for (const side of ['calltrace.json', 'instructions.json']) {", 'for (const side of []) {']],
      arms: W_ARMS.filter((a) => /container carries|call-trace|call trace|instruction listing/.test(a.name)).map((a) => a.name) },
    { name: 'the tx compared as spelled',
      edits: [['txKey: (label, chain, tx) => { const a = keyed.get(factsKey(label, chain, tx)); return a?.ok ? a.key : tx; },',
        'txKey: (label, chain, tx) => tx,']],
      arms: ['a trace manifest spelling the tx in upper case'] },
  ];
  for (const m of W_MUTANTS) await mutantArms(m, W_ARMS);
}

// A withheld transaction's facts name no source path, its manifest's container
// exists, and every container in its trace directory is judged. Each arm FAILS; each
// mutant (one decision removed) loses its arm's finding.
const W2_ARMS = [
  { name: 'the withheld facts name a relative source path', mutate: wPut(site, W_FACTS,
    wFacts({}, { sources: ['contracts/secret/src/main.nr'] })),
  needle: `[executed-class] upload:${W_FACTS}: names 1 source path(s) in native.replay.artifacts[0].sources` },
  { name: 'a container the manifest does not name shows source', mutate: (t) => put(site, t(join(site, W_DIR, 'extra.ct')) && `${W_DIR}/extra.ct`, C.wSourcePath),
    needle: `[executed-class] upload:${W_DIR}/extra.ct: its path table holds 1 source path(s)` },
  { name: 'a container in a subdirectory of the trace shows source', mutate: (t) => put(site, t(join(site, W_DIR, 'sub/x.ct')) && `${W_DIR}/sub/x.ct`, C.wFunction),
    needle: `[executed-class] upload:${W_DIR}/sub/x.ct: its function table holds 1 source-level function name(s)` },
  { name: 'a container the manifest does not name does not decode', mutate: (t) => put(site, t(join(site, W_DIR, 'extra.ct')) && `${W_DIR}/extra.ct`, 'not a container'),
    needle: `[executed-class] upload:${W_DIR}/extra.ct: was not decoded` },
];
for (const a of W2_ARMS) await arm(`withheld: ${a.name}`, a.mutate, fails(a.needle));
await arm('withheld control: empty sources in the withheld facts', wPut(site, W_FACTS, wFacts({}, { sources: [] })), passes);
// The mutants: each arm's finding is gone under the mutant that removes its decision
// (the undecodable container still fails as a container, so the judgement is that
// the arm's own finding is absent).
async function mutantLoses(m, arms) {
  await withMutant(m.name, m.edits, async (mutant) => {
    for (const armName of m.arms) {
      const a = arms.find((x) => x.name === armName);
      assert.ok(a, `mutation ${m.name}: no arm ${armName}`);
      await arm(`mutation "${m.name}": ${armName}`, a.mutate, (r, name) => {
        if (r.out.includes(a.needle)) console.log(r.out);
        ok(!r.out.includes(a.needle), `${name}: the planted defect is NOT found under the mutant (its arm goes red)`);
      }, std, { run: mutant.main, cache: join(WORK, 'cache-mutant') });
    }
  });
}
await mutantLoses({ name: 'the withheld facts\' sources not judged',
  edits: [["if (n > 0) fail('executed-class', object, `names ${n} source path(s)", "if (false) fail('executed-class', object, `names ${n} source path(s)"]],
  arms: ['the withheld facts name a relative source path'] }, W2_ARMS);
await mutantLoses({ name: 'only the named container judged',
  edits: [['for (const crel of containersOf(label, dir)) {', 'for (const crel of []) {']],
  arms: ['a container the manifest does not name shows source', 'a container in a subdirectory of the trace shows source',
    'a container the manifest does not name does not decode'] }, W2_ARMS);

// ── 6a. Every trace is tied to a chain and a tx; facts sit where they are keyed ──
const L_ARMS = [
  { name: 'a trace manifest that states no tx', mutate: wPut(site, `${W_DIR}/manifest.json`, wManifest({ tx: undefined })),
    needle: `[trace-manifest] upload:${W_DIR}/manifest.json: states no tx` },
  { name: 'a trace manifest that states no chain', mutate: wPut(site, `${W_DIR}/manifest.json`, wManifest({ chain: undefined })),
    needle: `[trace-manifest] upload:${W_DIR}/manifest.json: states no chain` },
  { name: 'a trace directory with no manifest', mutate: (t) => rmSync(t(join(site, W_DIR, 'manifest.json'))),
    needle: `[trace-manifest] upload:${W_DIR}/manifest.json: is missing` },
  // A manifest whose chain and tx derive no key: every per-transaction check would
  // miss it (each arm names a source bundle, which a keyed withheld trace fails on).
  { name: 'a trace manifest whose tx is malformed', mutate: wPut(site, `${W_DIR}/manifest.json`,
    wManifest({ tx: '0xnot-a-hex-id', sourceBundles: { [W_CLASS]: W_BUNDLE_ID } })),
  needle: `[trace-manifest] upload:${W_DIR}/manifest.json: its chain and tx cannot be keyed` },
  { name: 'a trace manifest naming a chain no registry lists', mutate: wPut(site, `${W_DIR}/manifest.json`,
    wManifest({ chain: 'chain-zz', sourceBundles: { [W_CLASS]: W_BUNDLE_ID } })),
  needle: `[trace-manifest] upload:${W_DIR}/manifest.json: its chain and tx cannot be keyed (no client registry lists the chain` },
  { name: 'a trace manifest whose tx holds a path separator', mutate: wPut(site, `${W_DIR}/manifest.json`,
    wManifest({ tx: `${W_TX.slice(0, 10)}/${W_TX.slice(10)}`, sourceBundles: { [W_CLASS]: W_BUNDLE_ID } })),
  needle: `[trace-manifest] upload:${W_DIR}/manifest.json: its chain and tx cannot be keyed` },
  // A manifest naming a container its directory lacks fails for EVERY trace, not
  // only a withheld one: the deploy would serve a trace whose bytes are not there.
  { name: 'a trace manifest naming a container its directory lacks', mutate: (t) => put(site,
    t(join(site, SITE_ONLY, 'manifest.json')) && `${SITE_ONLY}/manifest.json`,
    { schema: 1, chain: 'chain-a', tx: traceTx(SITE_ONLY), container: { file: 'missing.ct' } }),
  needle: `[trace-manifest] upload:${SITE_ONLY}/manifest.json: names the container missing.ct, which the trace directory does not hold` },
  { name: 'a trace manifest in the LIVE copy whose trace.ct is gone', mutate: (t) => rmSync(t(join(live, LIVE_ONLY, 'trace.ct'))),
    needle: `[trace-manifest] live:${LIVE_ONLY}/manifest.json: names the container trace.ct, which the trace directory does not hold` },
  { name: 'a withheld trace manifest naming a container its directory lacks', mutate: wPut(site, `${W_DIR}/manifest.json`,
    wManifest({ container: { file: 'missing.ct' } })),
  needle: `[trace-manifest] upload:${W_DIR}/manifest.json: names the container missing.ct, which the trace directory does not hold` },
  { name: 'transaction facts in the wrong shard', mutate: (t) => {
    rmSync(t(join(site, W_FACTS)));
    wPut(site, `d/chain-a/tx/0000/${W_TX}.json`, wFacts())(t);
  }, needle: `[tx-facts] upload:d/chain-a/tx/0000/${W_TX}.json: sits in shard 0000, and its tx derives shard efef` },
  { name: 'transaction facts not named by the key form', mutate: (t) => {
    rmSync(t(join(site, W_FACTS)));
    wPut(site, `d/chain-a/tx/efef/0x${W_TX.slice(2).toUpperCase()}.json`, wFacts())(t);
  }, needle: 'is not named by the tx\'s key form' },
];
for (const a of L_ARMS) await arm(a.name, a.mutate, fails(a.needle));
await mutantArms({ name: 'trace manifests not required', edits: [
  ['export const PER_CLASS_CHECKS = [traceManifestCheck, ', 'export const PER_CLASS_CHECKS = [']],
arms: ['a trace manifest that states no tx', 'a trace manifest that states no chain', 'a trace directory with no manifest'] }, L_ARMS);
await mutantArms({ name: 'trace keys not required', edits: [
  ["      if (!a?.ok) {\n        fail('trace-manifest', at, `its chain and tx cannot be keyed", "      if (false) {\n        fail('trace-manifest', at, `its chain and tx cannot be keyed"]],
arms: ['a trace manifest whose tx is malformed', 'a trace manifest naming a chain no registry lists',
  'a trace manifest whose tx holds a path separator'] }, L_ARMS);
await mutantArms({ name: 'a missing named container not required', edits: [
  ["fail('trace-manifest', at, `names the container ${cfile}, which", "void ('trace-manifest', at, `names the container ${cfile}, which"]],
arms: ['a trace manifest naming a container its directory lacks', 'a trace manifest in the LIVE copy whose trace.ct is gone',
  'a withheld trace manifest naming a container its directory lacks'] }, L_ARMS);
await mutantArms({ name: 'facts layout not judged', edits: [
  ['export const PER_CLASS_CHECKS = [traceManifestCheck, txFactsLayoutCheck, ', 'export const PER_CLASS_CHECKS = [traceManifestCheck, ']],
arms: ['transaction facts in the wrong shard', 'transaction facts not named by the key form'] }, L_ARMS);

// ── 7. No private path in the served facts ───────────────────────────────────
const F_ARMS = [
  { name: 'a host path in a facts field', mutate: setFacts(upFacts({ note: HOST_PATHS['home-linux'] })),
    needle: `[private-path] upload:${UP_FACTS}: native.replay.note holds a private-path-shaped text (pattern home-linux)` },
  { name: 'a host path in the pinned class\'s sources', mutate: setFacts(upFacts({ artifacts: [
    { address: '0x03', contractClassId: PINNED.class.contractClassId, resolved: true, origin: PINNED.class.origin,
      sources: [UP_A, HOST_PATHS['build-dir']] },
    { address: '0x2f', contractClassId: OTHER_CLASS, resolved: false, origin: null }] })),
  needle: `[private-path] upload:${UP_FACTS}: native.replay.artifacts[0].sources[1] holds a private-path-shaped text (pattern build-dir)` },
  { name: 'a listed path in an unresolved class\'s sources', mutate: setFacts(upFacts({ artifacts: [
    { address: '0x03', contractClassId: PINNED.class.contractClassId, resolved: true, origin: PINNED.class.origin },
    { address: '0x2f', contractClassId: OTHER_CLASS, resolved: false, origin: null, sources: [UP_A] }] })),
  needle: `[private-path] upload:${UP_FACTS}: native.replay.artifacts[1].sources[0] holds a private-path-shaped text` },
  { name: 'a listed path outside sources', mutate: setFacts(upFacts({ note: UP_A })),
    needle: `[private-path] upload:${UP_FACTS}: native.replay.note holds a private-path-shaped text` },
  { name: 'a host path in the withheld facts, in the LIVE copy', mutate: wPut(live, W_FACTS, wFacts({ nixProfile: HOST_PATHS['nix-var'] })),
    needle: `[private-path] live:${W_FACTS}: native.replay.nixProfile holds a private-path-shaped text (pattern nix-var)` },
];
for (const a of F_ARMS) await arm(`facts: ${a.name}`, a.mutate, fails(a.needle));
await arm('facts: listed paths in the pinned, resolved class\'s sources', setFacts(upFacts({ artifacts: [
  { address: '0x03', contractClassId: PINNED.class.contractClassId, resolved: true, origin: PINNED.class.origin, sources: [UP_A, UP_B] },
  { address: '0x2f', contractClassId: OTHER_CLASS, resolved: false, origin: null }] })), (r, name) => {
  if (r.code !== 0) console.log(r.out);
  ok(r.code === 0, `${name}: PASSES`);
});
await mutantArms({ name: 'facts not judged', edits: [
  ['executedClassDisplayCheck, factsPrivatePathCheck];', 'executedClassDisplayCheck];']],
arms: F_ARMS.map((a) => a.name) }, F_ARMS);
await mutantArms({ name: 'facts excuse not confined to sources', edits: [
  ['if (under !== null && excusing(under).some(', 'if (excusing(under ?? 0).some(']],
arms: ['a listed path outside sources'] }, F_ARMS);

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
