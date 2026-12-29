#!/usr/bin/env node
// body-proxy-crosscheck-selftest.mjs: proof that the body proxy's interim cross-check
// (lib/body-proxy.mjs `crossCheckUrl`, lib/cross-check-url.mjs; Chain-Data-Ingestion §4.9) asks a
// second node every historic question, refuses on any difference, and fails closed.
//
//   node tools/chain/body-proxy-crosscheck-selftest.mjs
//
// Offline: two local JSON-RPC nodes and a stub runtime (the proxy loads three modules from a
// runtime; forwarding uses none of them). Each refusal is paired with its control:
//   A. agreement: answers pass through; only compared calls reach the second node;
//   B. key order alone is not a difference;
//   C. a real difference refuses THAT call by name, flags the run, is not cached;
//   D. the second node rate-limited or HANGING (fetch timeout) flags `crossCheckUnreachable`,
//      never the primary's `throttled`;
//   E. node info and the tip number are not compared; node info is compared ONCE at start
//      (same L1 chain, rollup version and rollup address), and a second node on another
//      network refuses the proxy's start;
//   M1. the allow-list: getBlock and every witness type are compared; a method on neither list
//      is refused by name and never forwarded;
//   M2. answers are matched by request ID: a node that reorders a batch is still matched
//      right; two requests with one id are refused;
//   M3. follow-chain fails closed when the cross-check was asked for and the proxy is not
//      running (--no-body-store);
//   M4. the flag is parsed strictly: '=' form, no value, given twice, plain http off loopback,
//      credentials, a dRPC host, and the primary itself; ingest-range refuses a bad one with
//      zero requests;
//   F. off by default: with no crossCheckUrl the second node sees zero requests.
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startBodyProxy, CROSS_CHECKED, CROSS_CHECK_UNCOMPARED, canonicalJson } from './lib/body-proxy.mjs';
import { crossCheckUrlFromArgv, CrossCheckUrlRefused } from './lib/cross-check-url.mjs';
import { classifyRefusal } from './lib/refusal.mjs';
import { useMetaDatV7Stub } from './lib/meta-dat-v7-stub.mjs';
// The replaying tools this runs as children refuse to start without a meta.dat 7 converter.
useMetaDatV7Stub();

const HERE = dirname(fileURLToPath(import.meta.url));
// THE DECLARED COUNT. Every arm below is offline and host-independent, so this is the total,
// and `ci.yml`'s step for this suite states the same figure (`refusal-selftest.mjs` compares
// the two). A run that executes a different number of arms fails.
const BASE_ARMS = 44;
let n = 0, failed = 0;
const ok = (cond, what) => { n++; if (!cond) { failed++; console.log(`FAIL ${what}`); } else console.log(`ok   ${what}`); };
const refusal = (f) => { try { f(); return null; } catch (e) { return e; } };

// ── a stub runtime: just the three modules startBodyProxy loads ──────────────────────────────
const rt = await mkdtemp(join(tmpdir(), 'crosscheck-rt-'));
const pkg = async (name, rel, src) => {
  const root = join(rt, 'replay/node_modules', name);
  await mkdir(join(root, rel, '..'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, rel), src);
};
await pkg('@aztec-foundation/bb.js', 'dest/node/index.js', 'export const BarretenbergSync = { initSingleton: async () => {} };');
await pkg('@aztec-labs/stdlib', 'dest/tx/index.js', 'export class Tx {}');
await pkg('@aztec-labs/foundation', 'dest/json-rpc/convert.js', 'export const jsonStringify = (v) => JSON.stringify(v);');

// ── two nodes whose answers each arm sets ─────────────────────────────────────────────────────
const NET = { l1ChainId: 1, rollupVersion: 2070860440, l1ContractAddresses: { rollupAddress: '0xE37A' } };
const mkNode = (nodeVersion) => {
  const node = { calls: [], answer: () => null, status: 200, headers: {}, reverse: false, hang: false, info: { ...NET, nodeVersion } };
  node.server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (node.hang) return;                    // never answers: the proxy's timeout must fire
      const body = JSON.parse(raw);
      const list = Array.isArray(body) ? body : [body];
      node.calls.push(...list.map((r) => r.method));
      if (node.status !== 200) { res.writeHead(node.status, node.headers); res.end('too many requests'); return; }
      let out = list.map((r) => ({ jsonrpc: '2.0', id: r.id,
        result: r.method === 'aztec_getNodeInfo' ? node.info : node.answer(r) }));
      if (node.reverse) out = out.reverse();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  return node;
};
const A = mkNode('6.2.0'), B = mkNode('6.0.0');
for (const s of [A.server, B.server]) await new Promise((r) => s.listen(0, '127.0.0.1', r));
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;
const base = {
  aztec_getBlock: { number: 5, archive: '0x01' },
  aztec_getBlockData: { header: { state: { root: '0xaa' }, number: 5 }, archive: '0x01' },
  aztec_getPublicDataWitness: { index: 7, leafPreimage: { slot: '0x1', value: '0x2a' }, siblingPath: ['0x0'] },
  aztec_getNoteHashMembershipWitness: { index: 3, siblingPath: ['0x5'] },
  aztec_getLowNullifierMembershipWitness: { index: 4, leafPreimage: { nullifier: '0x9' } },
  aztec_getL1ToL2MessageMembershipWitness: [12, ['0x6']],
  aztec_getBlockNumber: 98455,
};
A.answer = (r) => base[r.method] ?? null;
B.answer = (r) => (r.method === 'aztec_getBlockNumber' ? 98456 : base[r.method] ?? null);

const batch = (id) => [
  { jsonrpc: '2.0', id: id + 1, method: 'aztec_getBlockData', params: [5] },
  { jsonrpc: '2.0', id: id + 2, method: 'aztec_getPublicDataWitness', params: [4, '0x1'] },
  { jsonrpc: '2.0', id: id + 3, method: 'aztec_getNodeInfo', params: [] },
];
const ask = async (proxy, body) => (await fetch(proxy.url, { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
const start = (crossCheckUrl, extra = {}) => startBodyProxy({ upstreamUrl: urlOf(A.server), runtime: rt,
  storeBase: 'https://store.invalid', storeBasePath: 'x', rps: 0, attempts: 2, crossCheckUrl, ...extra });
const reset = () => { A.calls = []; B.calls = []; };

ok(CROSS_CHECKED.has('aztec_getPublicDataWitness') && !CROSS_CHECKED.has('aztec_getNodeInfo')
   && CROSS_CHECK_UNCOMPARED.has('aztec_getNodeInfo'), 'the compared set holds the witness reads; node info is uncompared');
ok(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }) === canonicalJson({ a: [{ c: 3, d: 2 }], b: 1 }), 'canonical JSON ignores key order');
for (const condition of ['node-cross-check-mismatch-this-run', 'node-cross-check-unreachable-this-run']) {
  ok(classifyRefusal({ condition, where: 'selftest' }).refusalReason === 'not-attempted', `${condition} classifies as not-attempted`);
}

// A + E. agreement; node info compared only at start
let p = await start(urlOf(B.server));
reset();
let out = await ask(p, batch(0));
ok(out.every((r) => 'result' in r) && out[1].result.leafPreimage.value === '0x2a', 'A1 agreeing nodes: every call answered with the primary\'s result');
ok(B.calls.length === 2 && !B.calls.includes('aztec_getNodeInfo'), `A2 only the 2 compared calls reached the second node (${B.calls.join(',')})`);
ok(!p.crossCheckMismatched && !p.crossCheckUnreachable && p.stats.crossCheck.compared === 2, 'A3 nothing flagged; 2 compared');
ok(out[2].result.nodeVersion === '6.2.0', 'E1 node info differing in version between the nodes is not a mismatch');
out = await ask(p, [{ jsonrpc: '2.0', id: 9, method: 'aztec_getBlockNumber', params: [] }]);
ok(out[0].result === 98455 && !B.calls.includes('aztec_getBlockNumber') && !p.crossCheckMismatched, 'E2 the tip number is allowed and not compared');
await p.close();
B.info = { ...NET, rollupVersion: 679261766, nodeVersion: '6.0.0' };
const wrongNet = await start(urlOf(B.server)).then(() => null, (e) => e);
ok(wrongNet && /not on one network/.test(wrongNet.message), 'E3 a second node on another network refuses the proxy\'s start');
B.info = { ...NET, nodeVersion: '6.0.0' };
const rightNet = await start(urlOf(B.server)).then((q) => q, () => null);
ok(rightNet !== null, 'E3 control: the same network starts');
await rightNet?.close();

// B. key order only
B.answer = (r) => (r.method === 'aztec_getPublicDataWitness'
  ? { siblingPath: ['0x0'], leafPreimage: { value: '0x2a', slot: '0x1' }, index: 7 } : base[r.method] ?? null);
p = await start(urlOf(B.server));
out = await ask(p, batch(10));
ok(out.every((r) => 'result' in r) && !p.crossCheckMismatched, 'B1 the same answer in another key order is not a difference');
await p.close();

// C. a real difference
B.answer = (r) => (r.method === 'aztec_getPublicDataWitness'
  ? { ...base.aztec_getPublicDataWitness, leafPreimage: { slot: '0x1', value: '0x99' } } : base[r.method] ?? null);
p = await start(urlOf(B.server));
reset();
out = await ask(p, batch(20));
ok(out[1].error && /cross-check mismatch on aztec_getPublicDataWitness/.test(out[1].error.message), 'C1 the disagreeing call is refused by name');
ok('result' in out[0] && 'result' in out[2], 'C2 the agreeing call in the same batch is still answered');
ok(p.crossCheckMismatched && p.stats.crossCheck.firstMismatch?.method === 'aztec_getPublicDataWitness', 'C3 the run is flagged, naming the method');
await ask(p, batch(30));
ok(A.calls.filter((m) => m === 'aztec_getPublicDataWitness').length === 2, 'C4 the disagreeing answer was not cached');
ok(!p.throttled, 'C5 a mismatch is not reported as the primary being throttled');
await p.close();
B.answer = (r) => (r.method === 'aztec_getBlockNumber' ? 98456 : base[r.method] ?? null);

// M1. the allow-list
p = await start(urlOf(B.server));
reset();
const m1 = [
  { jsonrpc: '2.0', id: 41, method: 'aztec_getBlock', params: [5] },
  { jsonrpc: '2.0', id: 42, method: 'aztec_getNoteHashMembershipWitness', params: [4, '0x5'] },
  { jsonrpc: '2.0', id: 43, method: 'aztec_getLowNullifierMembershipWitness', params: [4, '0x9'] },
  { jsonrpc: '2.0', id: 44, method: 'aztec_getL1ToL2MessageMembershipWitness', params: [4, '0x6'] },
];
out = await ask(p, m1);
ok(out.every((r) => 'result' in r) && m1.every((r) => B.calls.includes(r.method)),
  'M1a getBlock and the note-hash, low-nullifier and L1-to-L2 witnesses are all compared');
B.answer = (r) => (r.method === 'aztec_getL1ToL2MessageMembershipWitness' ? [13, ['0x6']] : base[r.method] ?? null);
out = await ask(p, [{ jsonrpc: '2.0', id: 45, method: 'aztec_getL1ToL2MessageMembershipWitness', params: [4, '0x7'] }]);
ok(out[0].error && p.crossCheckMismatched, 'M1a control: a different L1-to-L2 witness is a mismatch');
await p.close();
B.answer = (r) => (r.method === 'aztec_getBlockNumber' ? 98456 : base[r.method] ?? null);
p = await start(urlOf(B.server));
reset();
out = await ask(p, [{ jsonrpc: '2.0', id: 46, method: 'aztec_getPublicStorageAt', params: [4, '0x1', '0x2'] }]);
ok(out[0].error && /not on the cross-check allow-list/.test(out[0].error.message) && p.crossCheckUnreachable,
  'M1b a method on neither list is refused by name and the run is flagged');
ok(!A.calls.includes('aztec_getPublicStorageAt') && !B.calls.includes('aztec_getPublicStorageAt'), 'M1b …and it reached neither node');
await p.close();

// M2. answers matched by request id
A.reverse = true; B.reverse = true;
p = await start(urlOf(B.server));
out = await ask(p, batch(50));
ok(out[0]?.id === 51 && out[0]?.result?.archive === '0x01' && out[1]?.id === 52 && out[1]?.result?.leafPreimage?.value === '0x2a'
   && !p.crossCheckMismatched, 'M2a nodes that reverse a batch are still matched to the right calls');
await p.close();
A.reverse = false; B.reverse = false;
p = await start(urlOf(B.server));
out = await ask(p, [
  { jsonrpc: '2.0', id: 60, method: 'aztec_getBlockData', params: [5] },
  { jsonrpc: '2.0', id: 60, method: 'aztec_getPublicDataWitness', params: [4, '0x1'] },
]);
ok(out[1].error && /duplicate request id/.test(out[1].error.message), 'M2b two requests with one id: the second is refused');
await p.close();

// D. the second node rate-limited, or hanging
B.status = 429; B.headers = { 'retry-after': '9999' };
const limitedStart = await start(urlOf(B.server)).then((q) => q, (e) => e);
ok(limitedStart instanceof Error, 'D1 a second node rate-limiting at start refuses the start (no node info)');
B.status = 200; B.headers = {};
p = await start(urlOf(B.server));
B.status = 429; B.headers = { 'retry-after': '9999' };
out = await ask(p, batch(70));
ok(p.crossCheckUnreachable && !p.crossCheckMismatched && !p.throttled, 'D2 rate-limited mid-run: crossCheckUnreachable, not the primary\'s throttle');
ok(out[1].error && /could not be asked/.test(out[1].error.message), 'D3 the unchecked call is refused, not answered unchecked');
await p.close();
B.status = 200; B.headers = {};
p = await start(urlOf(B.server), { fetchTimeoutMs: 300 });
B.hang = true;
const t0 = Date.now();
// A test-level deadline, so a proxy with no fetch timeout FAILS this arm instead of hanging.
out = await Promise.race([ask(p, batch(80)), new Promise((r) => setTimeout(() => r('HUNG'), 15_000))]);
ok(out !== 'HUNG' && p.crossCheckUnreachable && Date.now() - t0 < 10_000, `D4 a hanging second node times out (${Date.now() - t0} ms) and flags unreachable`);
B.hang = false;
if (out === 'HUNG') { for (const s of [A.server, B.server]) s.closeAllConnections?.(); }
await Promise.race([p.close(), new Promise((r) => setTimeout(r, 1000))]);

// F. off by default
p = await start('');
reset();
out = await ask(p, batch(90));
ok(out.every((r) => 'result' in r) && B.calls.length === 0 && !p.crossCheckMismatched, 'F1 off by default: the second node sees zero requests');
out = await ask(p, [{ jsonrpc: '2.0', id: 95, method: 'aztec_getPublicStorageAt', params: [] }]);
ok(!(out[0].error && /allow-list/.test(out[0].error.message ?? '')), 'F2 off: no allow-list refusal (the cross-check is not on)');
await p.close();

// M4. strict parsing
const P = 'https://aztec.drpc.org';
ok(crossCheckUrlFromArgv(['--url', P], P) === '', 'M4 absent: off');
ok(crossCheckUrlFromArgv(['--cross-check-url=https://rpc.example.org/'], P) === 'https://rpc.example.org', 'M4 the = form, normalised');
ok(crossCheckUrlFromArgv(['--cross-check-url', 'https://rpc.example.org'], P) === 'https://rpc.example.org', 'M4 the space form');
for (const [args, why] of [
  [['--cross-check-url'], 'no value (last position)'],
  [['--cross-check-url', '--other'], 'a flag as its value'],
  [['--cross-check-url='], 'an empty = value'],
  [['--cross-check-url', 'https://a.example.org', '--cross-check-url=https://b.example.org'], 'given twice'],
  [['--cross-check-url', 'http://rpc.example.org'], 'plain http off loopback'],
  [['--cross-check-url', 'https://u:p@rpc.example.org'], 'credentials'],
  [['--cross-check-url', 'https://aztec-testnet.drpc.org'], 'a dRPC host'],
  [['--cross-check-url', 'https://AZTEC.drpc.org/'], 'the primary itself'],
]) {
  ok(refusal(() => crossCheckUrlFromArgv(args, P)) instanceof CrossCheckUrlRefused, `M4 refused: ${why}`);
}
ok(crossCheckUrlFromArgv(['--cross-check-url', 'http://127.0.0.1:9'], P) === 'http://127.0.0.1:9', 'M4 control: plain http on loopback is admitted');

// M3 + M4 end to end
{
  let hits = 0;
  const node = createServer((req, res) => { hits++; res.writeHead(500); res.end(); });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  const nodeUrl = `http://127.0.0.1:${node.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'crosscheck-e2e-'));
  for (const f of ['avm.wasm', 'ct.wasm']) await writeFile(join(dir, f), '');
  const tool = (file, args) => new Promise((resolve) => {
    const c = spawn(process.execPath, [join(HERE, file), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    c.stderr.on('data', (b) => { err += b; });
    const t = setTimeout(() => c.kill('SIGKILL'), 30000);
    c.on('exit', (code) => { clearTimeout(t); resolve({ code, err }); });
  });
  const fc = ['--runtime', dir, '--avm', join(dir, 'avm.wasm'), '--ct-writer', join(dir, 'ct.wasm'),
    '--url', nodeUrl, '--snapshot', join(dir, 'snap'), '--deadline-min', '0', '--until', '1', '--no-body-store'];
  const h0 = hits;
  let r = await tool('follow-chain.mjs', [...fc, '--cross-check-url', 'http://127.0.0.1:1']);
  ok(r.code === 2 && /body proxy that performs the cross-check is not running/.test(r.err) && hits === h0,
    `M3 follow-chain with --cross-check-url and no proxy (--no-body-store) refuses, exit 2 (got ${r.code})`);
  r = await tool('follow-chain.mjs', fc);
  ok(!/cross-check/.test(r.err), 'M3 control: without --cross-check-url there is no such refusal');
  const before = hits;
  r = await tool('ingest-range.mjs', ['--url', nodeUrl, '--from', '10', '--to', '11', '--no-publish',
    '--state', join(dir, 'state'), '--cross-check-url', 'https://aztec.drpc.org']);
  ok(r.code === 2 && /refusing --cross-check-url/.test(r.err) && hits === before,
    `M4 ingest-range with a dRPC cross-check refuses, exit 2, zero requests (got ${r.code}, ${hits - before} requests)`);
  node.close();
  await rm(dir, { recursive: true, force: true });
}

for (const s of [A.server, B.server]) s.close();
await rm(rt, { recursive: true, force: true });
console.log(`\n${n - failed}/${n} passed`);
if (n !== BASE_ARMS) {
  console.error(`body-proxy-crosscheck-selftest: ${n} arm(s) ran and ${BASE_ARMS} are declared`);
  process.exit(1);
}
process.exit(failed ? 1 : 0);
