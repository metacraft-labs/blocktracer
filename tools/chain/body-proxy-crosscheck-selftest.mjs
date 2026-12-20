#!/usr/bin/env node
// body-proxy-crosscheck-selftest.mjs: proof that the body proxy's interim cross-check
// (lib/body-proxy.mjs `crossCheckUrl`, Chain-Data-Ingestion §4.9) asks a second node every
// historic question and refuses, by name, on any difference.
//
//   node tools/chain/body-proxy-crosscheck-selftest.mjs
//
// Offline: two local JSON-RPC nodes and a stub runtime (the proxy loads three modules from a
// runtime; forwarding uses none of them). Each refusal is paired with its control:
//   A. agreement: both nodes answer alike, so the primary's answers pass through, only the
//      CROSS_CHECKED calls reach the second node, and nothing is flagged;
//   B. key order alone is not a difference;
//   C. a real difference refuses THAT call by name, flags the run, is not cached (re-asked),
//      while an agreeing call in the same batch is still answered;
//   D. the second node rate-limiting past the honoured wait flags `crossCheckUnreachable`,
//      and NOT the primary's `throttled`;
//   E. node info differs between honest nodes and is never compared;
//   F. off by default: with no crossCheckUrl the second node sees zero requests.
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBodyProxy, CROSS_CHECKED, canonicalJson } from './lib/body-proxy.mjs';
import { classifyRefusal } from './lib/refusal.mjs';

let n = 0, failed = 0;
const ok = (cond, what) => { n++; if (!cond) { failed++; console.log(`FAIL ${what}`); } else console.log(`ok   ${what}`); };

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
const mkNode = () => {
  const node = { calls: [], answer: () => null, status: 200, headers: {} };
  node.server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const list = Array.isArray(body) ? body : [body];
      node.calls.push(...list.map((r) => r.method));
      if (node.status !== 200) { res.writeHead(node.status, node.headers); res.end('too many requests'); return; }
      res.writeHead(200, { 'content-type': 'application/json', 'x-aztec-packageversion': '6.2.0' });
      res.end(JSON.stringify(list.map((r) => ({ jsonrpc: '2.0', id: r.id, result: node.answer(r) }))));
    });
  });
  return node;
};
const A = mkNode(), B = mkNode();
for (const s of [A.server, B.server]) await new Promise((r) => s.listen(0, '127.0.0.1', r));
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;
const base = {
  aztec_getBlockData: { header: { state: { root: '0xaa' }, number: 5 }, archive: '0x01' },
  aztec_getPublicDataWitness: { index: 7, leafPreimage: { slot: '0x1', value: '0x2a' }, siblingPath: ['0x0'] },
  aztec_getNodeInfo: { nodeVersion: '6.2.0', enr: 'enr:A' },
};
A.answer = (r) => base[r.method] ?? null;

const batch = (id) => [
  { jsonrpc: '2.0', id: id + 1, method: 'aztec_getBlockData', params: [5] },
  { jsonrpc: '2.0', id: id + 2, method: 'aztec_getPublicDataWitness', params: [4, '0x1'] },
  { jsonrpc: '2.0', id: id + 3, method: 'aztec_getNodeInfo', params: [] },
];
const ask = async (proxy, body) => (await fetch(proxy.url, { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
const start = (crossCheckUrl) => startBodyProxy({ upstreamUrl: urlOf(A.server), runtime: rt,
  storeBase: 'https://store.invalid', storeBasePath: 'x', rps: 0, attempts: 2, crossCheckUrl });

ok(CROSS_CHECKED.has('aztec_getPublicDataWitness') && !CROSS_CHECKED.has('aztec_getNodeInfo'),
  'the compared set holds the witness reads and not node info');
ok(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }) === canonicalJson({ a: [{ c: 3, d: 2 }], b: 1 }), 'canonical JSON ignores key order');
for (const condition of ['node-cross-check-mismatch-this-run', 'node-cross-check-unreachable-this-run']) {
  const c = classifyRefusal({ condition, where: 'selftest' });
  ok(c.refusalReason === 'not-attempted', `${condition} classifies as not-attempted (re-running repairs it)`);
}

// A + E. agreement, and node info differing is ignored
B.answer = (r) => (r.method === 'aztec_getNodeInfo' ? { nodeVersion: '6.0.0', enr: 'enr:B' } : base[r.method] ?? null);
let p = await start(urlOf(B.server));
A.calls = []; B.calls = [];
let out = await ask(p, batch(0));
ok(out.every((r) => 'result' in r) && out[1].result.leafPreimage.value === '0x2a', 'A1 agreeing nodes: every call answered with the primary\'s result');
ok(B.calls.length === 2 && !B.calls.includes('aztec_getNodeInfo'), `A2 only the 2 compared calls reached the second node (${B.calls.join(',')})`);
ok(!p.crossCheckMismatched && !p.crossCheckUnreachable && p.stats.crossCheck.compared === 2, 'A3 nothing flagged; 2 compared');
ok(out[2].result.nodeVersion === '6.2.0', 'E1 node info differing between the nodes is not a mismatch');
await p.close();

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
A.calls = [];
out = await ask(p, batch(20));
ok(out[1].error && /cross-check mismatch on aztec_getPublicDataWitness/.test(out[1].error.message),
  'C1 the disagreeing call is refused by name');
ok('result' in out[0] && 'result' in out[2], 'C2 the agreeing call in the same batch is still answered');
ok(p.crossCheckMismatched && !p.crossCheckUnreachable && p.stats.crossCheck.firstMismatch?.method === 'aztec_getPublicDataWitness',
  'C3 the run is flagged mismatched, naming the first disagreeing method');
await ask(p, batch(30));
ok(A.calls.filter((m) => m === 'aztec_getPublicDataWitness').length === 2, 'C4 the disagreeing answer was not cached: it is asked again');
ok(!p.throttled, 'C5 a mismatch is not reported as the primary being throttled');
await p.close();

// D. the second node rate-limits past the honoured wait
B.status = 429; B.headers = { 'retry-after': '9999' };
p = await start(urlOf(B.server));
out = await ask(p, batch(40));
ok(p.crossCheckUnreachable && !p.crossCheckMismatched, 'D1 a second node that cannot be asked flags crossCheckUnreachable');
ok(!p.throttled, 'D2 control: the PRIMARY is not marked throttled by the second node\'s limit');
ok(out[1].error && /could not be asked/.test(out[1].error.message), 'D3 the unchecked call is refused, not answered unchecked');
await p.close();
B.status = 200; B.headers = {};

// F. off by default
p = await start('');
B.calls = [];
out = await ask(p, batch(50));
ok(out.every((r) => 'result' in r) && B.calls.length === 0 && !p.crossCheckMismatched, 'F1 off by default: the second node sees zero requests');
await p.close();

for (const s of [A.server, B.server]) s.close();
await rm(rt, { recursive: true, force: true });
console.log(`\n${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
