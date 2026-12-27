#!/usr/bin/env node
// pruned-second-node-selftest.mjs — a cross-check whose second node has pruned the block
// (Chain-Data-Ingestion §4.9 limit 4, [status:proposed] 2026-12-27; lib/state-proof.mjs and
// lib/body-proxy.mjs).
//
// The body proxy between two stand-in nodes, with REAL mainnet answers at block 60301
// (fixtures/chain-answers/aztec-mainnet/60301-witnesses.json) and the runtime's own classes and
// hashers. Offline: both nodes are local servers.
//   - an honest pruned second node: the first node's witness is used, proven against the header
//     both nodes give; a slot's low leaf proves value 0; a nullifier said to be absent is proven
//     by its low leaf;
//   - the first node lies about a value, a path or the header: the run stops each time;
//   - "pruned" for a block inside the second node's window, with another code, or for a method
//     that is not a witness: a difference, the run stops;
//   - an answer that cannot be proven (a note hash said to be absent) stops nothing: only its
//     replay is marked, and another replay in the same run, and in the next, is proven clean;
//   - ingest-range and follow-chain defer such a replay instead of deciding it.
//
// Run: node tools/chain/pruned-second-node-selftest.mjs --runtime <aztec-avm-runtime v6 build>
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBodyProxy } from './lib/body-proxy.mjs';
import { prunedAnswer, askedBlock, loadProofKit, verifyWitness } from './lib/state-proof.mjs';
import { DeferredCandidates, DEFERRED_OBSERVED_AS, UNPROVABLE_OBSERVED_AS } from './lib/finality.mjs';

const EXPECTED = 39;
const HERE = dirname(fileURLToPath(import.meta.url));
const runtimeAt = process.argv.indexOf('--runtime');
const runtime = runtimeAt > 0 ? process.argv[runtimeAt + 1] : '';
if (!runtime) {
  console.error('pruned-second-node-selftest: --runtime <path-to-aztec-avm-runtime> is required (its replay/node_modules hold the hashers)');
  process.exit(2);
}
let n = 0, failed = 0;
const ok = (cond, what) => { n++; if (cond) console.log(`  ok    ${what}`); else { failed++; console.log(`  FAIL  ${what}`); } };

const FX = JSON.parse(readFileSync(join(HERE, '../../fixtures/chain-answers/aztec-mainnet/60301-witnesses.json'), 'utf8'));
const B60301 = 60301;
const NET = { l1ChainId: 1, rollupVersion: 1, l1ContractAddresses: { rollupAddress: '0x603a' } };
const PRUNED = FX.prunedError;                               // the second node's real answer
const prunedFor = (block, to = 108164) => ({ code: PRUNED.code,
  message: `Unable to find leaf for block ${block} in the archive tree: world state history has been pruned to block ${to}` });

// ── two stand-in nodes; each arm sets what they answer ─────────────────────────────────────
const mkNode = () => {
  const node = { calls: [], answer: () => ({ result: null }) };
  node.server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const list = Array.isArray(body) ? body : [body];
      node.calls.push(...list.map((r) => r.method));
      const out = list.map((r) => ({ jsonrpc: '2.0', id: r.id,
        ...(r.method === 'aztec_getNodeInfo' ? { result: { ...NET, nodeVersion: '6.0.0' } } : node.answer(r)) }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  return node;
};
const A = mkNode(), B = mkNode();
for (const s of [A.server, B.server]) await new Promise((r) => s.listen(0, '127.0.0.1', r));
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;
const key = (m, p) => `${m} ${JSON.stringify(p)}`;
/** The honest first node: the fixture's answers, the header for any block asked. */
const honest = (over = {}) => (r) => {
  const k = key(r.method, r.params);
  if (k in over) return over[k];
  if (r.method === 'aztec_getBlock') return { result: { header: FX.header, number: r.params[0] } };
  for (const w of ['publicData', 'publicDataZeroValue', 'nullifier', 'lowNullifier']) {
    const m = { publicData: 'aztec_getPublicDataWitness', publicDataZeroValue: 'aztec_getPublicDataWitness',
      nullifier: 'aztec_getNullifierMembershipWitness', lowNullifier: 'aztec_getLowNullifierMembershipWitness' }[w];
    if (k === key(m, FX[w].params)) return { result: FX[w].result };
  }
  return { result: null };
};
/** The pruned second node: blocks and headers in full, every witness "pruned". */
const pruned = (over = {}) => (r) => {
  const k = key(r.method, r.params);
  if (k in over) return over[k];
  if (r.method === 'aztec_getBlock') return { result: { header: FX.header, number: r.params[0] } };
  return { error: prunedFor(askedBlock(r.params) ?? 0) };
};
const start = () => startBodyProxy({ upstreamUrl: urlOf(A.server), runtime, storeBase: 'https://store.invalid',
  storeBasePath: 'x', rps: 0, attempts: 2, crossCheckUrl: urlOf(B.server), log: () => {} });
const ask = async (proxy, token, method, params, id = 1) => {
  const r = await fetch(token ? proxy.replayUrl(token) : proxy.url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify([{ jsonrpc: '2.0', id, method, params }]) });
  return (await r.json())[0];
};
const T1 = `0x${'11'.repeat(32)}`, T2 = `0x${'22'.repeat(32)}`;
const PD = ['aztec_getPublicDataWitness', FX.publicData.params];

// ── 1. recognising "pruned" strictly ───────────────────────────────────────────────────────
console.log('1. "pruned" is recognised strictly');
ok(JSON.stringify(prunedAnswer(PD[0], PD[1], { error: PRUNED })) === JSON.stringify({ prunedTo: 108164, block: B60301 }),
   'the second node\'s real answer for block 60301 is "pruned to 108164"');
ok(prunedAnswer(PD[0], [108164, PD[1][1]], { error: prunedFor(108164, 108164) }) === null
   && prunedAnswer(PD[0], [108200, PD[1][1]], { error: prunedFor(108200, 108164) }) === null,
   'not "pruned": a block at or above the pruning height (inside its window)');
ok(prunedAnswer(PD[0], PD[1], { error: { ...PRUNED, code: -32000 } }) === null
   && prunedAnswer(PD[0], PD[1], { error: { ...PRUNED, message: `${PRUNED.message}.` } }) === null
   && prunedAnswer(PD[0], [60300, PD[1][1]], { error: PRUNED }) === null,
   'not "pruned": another code, other wording, or the wording naming another block');
ok(prunedAnswer('aztec_getBlock', [B60301], { error: PRUNED }) === null
   && prunedAnswer(PD[0], ['latest', PD[1][1]], { error: PRUNED }) === null
   && prunedAnswer(PD[0], [{ hash: '0x01' }, PD[1][1]], { error: PRUNED }) === null,
   'not "pruned": a method that is not a witness, or a block not named by number');

// ── 2. the real witnesses prove themselves; changed ones do not ───────────────────────────
console.log('2. the real witnesses prove themselves against the real header');
const kit = await loadProofKit(runtime);
const v = (m, p, r, h = FX.header) => verifyWitness(kit, m, p, r, h);
ok((await v(PD[0], PD[1], FX.publicData.result)).ok && (await v(PD[0], FX.publicDataZeroValue.params, FX.publicDataZeroValue.result)).ok
   && (await v('aztec_getNullifierMembershipWitness', FX.nullifier.params, FX.nullifier.result)).ok
   && (await v('aztec_getLowNullifierMembershipWitness', FX.lowNullifier.params, FX.lowNullifier.result)).ok,
   'all four real witnesses lead to their roots in the real header (control: the proof is not vacuous)');
const lieValue = structuredClone(FX.publicData.result); lieValue.leafPreimage.leaf.value = `0x${'00'.repeat(31)}01`;
const liePath = structuredClone(FX.publicData.result);
{ const b = Buffer.from(liePath.siblingPath, 'base64'); b[4 + 31] ^= 1; liePath.siblingPath = b.toString('base64'); }
const otherHeader = structuredClone(FX.header); otherHeader.state.partial.publicDataTree.root = `0x${'0a'.repeat(32)}`;
ok((await v(PD[0], PD[1], lieValue)).contradiction && (await v(PD[0], PD[1], liePath)).contradiction
   && (await v(PD[0], PD[1], FX.publicData.result, otherHeader)).contradiction,
   'a changed value, a changed sibling, or another header: a contradiction');
ok((await v(PD[0], [B60301, `0x${'20'.padEnd(64, '0')}`], FX.publicData.result)).contradiction
   && (await v('aztec_getNullifierMembershipWitness', FX.lowNullifier.params, FX.lowNullifier.result)).contradiction,
   'the right path for the wrong question (another slot; a low leaf offered as the member): a contradiction');
ok((await v(PD[0], FX.publicDataTrueLowLeaf.params, FX.publicDataTrueLowLeaf.result)).ok
   && (await v(PD[0], FX.publicDataTrueLowLeaf.params, FX.publicDataTrueLowLeaf.result, otherHeader)).contradiction,
   'a real LOW leaf (a smaller slot, a larger next slot) proves a slot\'s value 0; against another root it does not');
const nh7 = FX.noteHashAt107000;
ok((await v('aztec_getNoteHashMembershipWitness', nh7.params, nh7.result, nh7.header)).ok
   && (await v('aztec_getNoteHashMembershipWitness', [107000, `0x${'00'.repeat(31)}05`], nh7.result, nh7.header)).contradiction,
   'a real note hash proves itself at block 107000; another value with its path does not');
const farIndex = structuredClone(FX.publicData.result); farIndex.index = (BigInt(farIndex.index) + (1n << 40n)).toString(); // the same path bits, one above the tree
ok((await v(PD[0], PD[1], farIndex)).contradiction, 'a leaf index outside the tree: a contradiction');
// AN L1-TO-L2 PROOF from the runtime's own hasher (no public method lists the messages): a leaf,
// a sibling per level, the root they make put in a copy of the header.
const L1_LEAF = `0x${'2b'.repeat(31)}07`;
const l1Sibs = Array.from({ length: kit.L1_TO_L2_MSG_TREE_HEIGHT }, (_, i) => kit.Fr.fromString(`0x${(i + 1).toString(16).padStart(64, '0')}`));
let l1Node = kit.Fr.fromString(L1_LEAF).toBuffer();
{ let i = 5n; for (const f of l1Sibs) { l1Node = (await ((i & 1n) ? kit.computeMerkleHash(f.toBuffer(), l1Node) : kit.computeMerkleHash(l1Node, f.toBuffer()))).toBuffer(); i >>= 1n; } }
const l1Header = structuredClone(FX.header); l1Header.state.l1ToL2MessageTree.root = `0x${l1Node.toString('hex')}`;
// as a node sends it: base64 of the length-prefixed buffer
const l1Path = new kit.SiblingPath(kit.L1_TO_L2_MSG_TREE_HEIGHT, l1Sibs.map((f) => f.toBuffer())).toBuffer().toString('base64');
const L1M = 'aztec_getL1ToL2MessageMembershipWitness';
ok((await v(L1M, [B60301, L1_LEAF], ['5', l1Path], l1Header)).ok && (await v(L1M, [B60301, L1_LEAF], ['6', l1Path], l1Header)).contradiction
   && (await v(L1M, [B60301, L1_LEAF], [true, l1Path], l1Header)).contradiction,
   'an L1-to-L2 message proves itself at its index; another index, or an index that is not a number, does not');
const nhNull = await v('aztec_getNoteHashMembershipWitness', [B60301, `0x${'33'.repeat(31)}01`], null);
ok(nhNull.ok === false && nhNull.contradiction === false, 'a null answer carries no proof: unprovable, not a contradiction');

// ── 3. through the proxy ───────────────────────────────────────────────────────────────────
console.log('3. through the proxy, the second node pruned');
A.answer = honest(); B.answer = pruned();
let p = await start();
let out = await ask(p, T1, ...PD);
let acct = p.takeReplay(T1);
ok(out.result?.leafPreimage?.leaf?.value === FX.publicData.result.leafPreimage.leaf.value && !p.crossCheckMismatched
   && !p.crossCheckUnreachable, 'an honest pruned second node: the first node\'s witness is served, nothing stops');
ok(acct.proven === 1 && acct.compared === 0 && acct.unprovable.length === 0 && p.stats.crossCheck.proven === 1
   && p.stats.crossCheck.pruned === 1 && p.stats.crossCheck.headers === 1, '…counted as proven (its replay and the run), one header compared');
out = await ask(p, T2, 'aztec_getPublicDataWitness', FX.publicDataZeroValue.params);
ok('result' in out && p.takeReplay(T2).proven === 1 && p.stats.crossCheck.headers === 1,
   'a low leaf proves a slot\'s value 0; the same block\'s header is not asked again');
A.answer = honest({ [key('aztec_getNullifierMembershipWitness', FX.lowNullifier.params)]: { result: null } });
out = await ask(p, T1, 'aztec_getNullifierMembershipWitness', FX.lowNullifier.params);
ok('result' in out && out.result === null && p.takeReplay(T1).proven === 1 && A.calls.includes('aztec_getLowNullifierMembershipWitness')
   && !p.crossCheckMismatched, 'a nullifier said to be absent is proven absent by its low leaf, asked of the first node');
await p.close();
for (const [what, low] of [
  ['its "low leaf" is the nullifier\'s own leaf (it is present)', { result: FX.nullifier.result }],
  ['its low leaf has a changed sibling', (() => { const r = structuredClone(FX.lowNullifier.result);
    const b = Buffer.from(r.siblingPath, 'base64'); b[4 + 31] ^= 1; r.siblingPath = b.toString('base64'); return { result: r }; })()],
]) {
  A.answer = honest({ [key('aztec_getNullifierMembershipWitness', FX.nullifier.params)]: { result: null },
    [key('aztec_getLowNullifierMembershipWitness', FX.nullifier.params)]: low });
  B.answer = pruned();
  const q = await start();
  const o = await ask(q, T1, 'aztec_getNullifierMembershipWitness', FX.nullifier.params);
  ok(q.crossCheckMismatched && 'error' in o, `a nullifier said to be absent, and ${what}: stop`);
  await q.close();
}
{
  A.answer = honest({ [key('aztec_getNullifierMembershipWitness', FX.lowNullifier.params)]: { result: null },
    [key('aztec_getLowNullifierMembershipWitness', FX.lowNullifier.params)]: { error: { code: -32000, message: 'gone' } } });
  B.answer = pruned();
  const q = await start();
  const o = await ask(q, T1, 'aztec_getNullifierMembershipWitness', FX.lowNullifier.params);
  ok('error' in o && !q.crossCheckMismatched && q.takeReplay(T1).unprovable.length === 1,
     'a nullifier said to be absent whose low leaf cannot be had: unprovable, its replay deferred, no stop');
  await q.close();
}
A.answer = honest(); B.answer = honest();
p = await start();
await ask(p, T1, ...PD);
acct = p.takeReplay(T1);
ok(acct.compared === 1 && acct.proven === 0 && p.stats.crossCheck.headers === 0, 'CONTROL: a second node that answers is compared, as before, with no header asked');
await p.close();

console.log('4. a lie or a real difference stops the run');
const stops = async (what, aAns, bAns) => {
  A.answer = aAns; B.answer = bAns;
  const q = await start();
  const o = await ask(q, T1, ...PD);
  const stopped = q.crossCheckMismatched && 'error' in o && q.takeReplay(T1).unprovable.length === 0;
  await q.close();
  ok(stopped, what);
};
await stops('the first node lies about the value: stop', honest({ [key(...PD)]: { result: lieValue } }), pruned());
await stops('the first node lies about a sibling of the path: stop', honest({ [key(...PD)]: { result: liePath } }), pruned());
await stops('the first node gives another header than the second: stop',
  honest({ [key('aztec_getBlock', [B60301])]: { result: { header: otherHeader, number: B60301 } } }), pruned());
await stops('"pruned" for a block inside the second node\'s window: stop', honest(), pruned({ [key(...PD)]: { error: prunedFor(B60301, B60301) } }));
await stops('the pruned wording with another error code: stop', honest(), pruned({ [key(...PD)]: { error: { ...PRUNED, code: -32000 } } }));
{
  A.answer = honest(); B.answer = pruned({ [key('aztec_getBlock', [B60301])]: { error: prunedFor(B60301) } });
  const q = await start();
  const o = await ask(q, T1, 'aztec_getBlock', [B60301]);
  ok(q.crossCheckMismatched && 'error' in o, '"pruned" for a method that is not a witness (the header itself): stop');
  await q.close();
}
await stops('the first node\'s header names another block: stop',
  honest({ [key('aztec_getBlock', [B60301])]: { result: { header: { ...FX.header, globalVariables: { ...FX.header.globalVariables, blockNumber: 60300 } }, number: B60301 } } }), pruned());
{
  A.answer = honest(); B.answer = pruned({ [key('aztec_getBlock', [B60301])]: { result: null } });
  const q = await start();
  await ask(q, T1, ...PD);
  ok(q.crossCheckUnreachable && !q.crossCheckMismatched, 'the second node cannot give the header: unreachable, stop');
  await q.close();
}

console.log('5. an unprovable answer defers its replay and stops nothing');
const NH = ['aztec_getNoteHashMembershipWitness', [B60301, `0x${'33'.repeat(31)}01`]];
for (const run of ['this run', 'the next run']) {
  A.answer = honest(); B.answer = pruned();
  const q = await start();
  const first = await ask(q, T1, ...NH);
  const second = await ask(q, T2, ...PD, 2);
  const a1 = q.takeReplay(T1), a2 = q.takeReplay(T2);
  ok('error' in first && /state unprovable/.test(first.error.message) && a1.unprovable.length === 1 && a1.unprovable[0].method === NH[0],
     `${run}: the first transaction's note hash said to be absent is unprovable; its replay is marked`);
  ok('result' in second && a2.proven === 1 && a2.unprovable.length === 0 && !q.crossCheckMismatched && !q.crossCheckUnreachable
     && q.stats.crossCheck.unprovable === 1, `${run}: the second transaction is proven clean and the run is not stopped`);
  await q.close();
}
{
  A.answer = honest(); B.answer = pruned();
  const q = await start();
  const o = await ask(q, '', ...NH);
  ok('error' in o && q.crossCheckUnreachable, 'an unprovable answer to a request on no replay\'s path cannot be deferred: stop');
  await q.close();
}
{
  A.answer = honest(); B.answer = pruned();
  const q = await start();
  const [s1, s2] = [q.replaySession(T1), q.replaySession(T1)];
  await fetch(s1.url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: NH[0], params: NH[1] }]) });
  await fetch(s2.url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: PD[0], params: PD[1] }]) });
  const [r2, r1] = [s2.take(), s1.take()];
  ok(s1.url !== s2.url && r1.unprovable.length === 1 && r2.unprovable.length === 0 && r2.proven === 1,
     'two replays of one transaction at once have their own paths: each gets its own account');
  await q.close();
}
{
  A.answer = honest(); B.answer = pruned();
  const q = await start();
  await ask(q, T1, ...NH);
  await ask(q, T1, ...NH, 3);
  ok(q.takeReplay(T1).unprovable.length === 2 && q.takeReplay(T1).unprovable.length === 0,
     'an account is read once: taking it removes it');
  await q.close();
}

// ── 6. the producers defer such a replay ──────────────────────────────────────────────────
console.log('6. ingest-range and follow-chain defer a replay with an unprovable answer');
const IR = readFileSync(join(HERE, 'ingest-range.mjs'), 'utf8');
const FC = readFileSync(join(HERE, 'follow-chain.mjs'), 'utf8');
const checks = {
  irUrl: (s) => s.includes('const session = proxy.replaySession(t.txHash);') && s.includes('url: session.url, txHash: t.txHash'),
  irDefer: (s) => /const account = session\.take\(\);\n\s*if \(account\.unprovable\.length\) \{[\s\S]{0,700}?putBack\(\);[\s\S]{0,300}?return \{ left: 'state-unprovable' \};\n\s*\}\n(?:\s*\/\/[^\n]*\n)*\s*if \(decided\.conversionFailed\)/.test(s),
  irNoRewrite: (s) => s.includes('new Set([...ctx.notConverted, ...ctx.deferredUnprovable].map((x) => x.txHash))'),
  fcUrl: (s) => s.includes('const session = proxy ? proxy.replaySession(c.txHash) : null;') && s.includes('url: session ? session.url : replayUrl'),
  // …and the deferral comes BEFORE the row is built (its `recordedBy: runtimeCommit`)
  fcDefer: (s) => s.indexOf("event: 'state-unprovable'") > 0 && s.indexOf("event: 'state-unprovable'") < s.indexOf('recordedBy: runtimeCommit,')
    && /if \(account\.unprovable\.length\) \{[\s\S]{0,800}?unprovableThisTick\.push\(c\);\n\s*return;\n\s*\}/.test(s)
    && s.includes("deferred.defer(unprovableThisTick, 'state-unprovable');"),
};
const mutants = {
  irUrl: [IR.replace('url: session.url, txHash', 'url: proxy.url, txHash'), 'irUrl'],
  irDefer: [IR.replace("    return { left: 'state-unprovable' };\n", ''), 'irDefer'],
  irNoRewrite: [IR.replace('[...ctx.notConverted, ...ctx.deferredUnprovable]', '[...ctx.notConverted]'), 'irNoRewrite'],
  fcUrl: [FC.replace('url: session ? session.url : replayUrl', 'url: replayUrl'), 'fcUrl'],
  fcAfterRow: [(() => { const at = FC.indexOf('      // A STATE ANSWER THAT COULD NOT BE PROVEN'); const end = FC.indexOf('      // A CONVERSION THAT FAILED', at);
    const block = FC.slice(at, end); const rest = FC.slice(0, at) + FC.slice(end); const row = rest.indexOf('      // A row for a replaced block is held');
    return rest.slice(0, row) + block + rest.slice(row); })(), 'fcDefer'],
  fcDefer: [FC.replace(/(if \(account\.unprovable\.length\) \{[\s\S]{0,800}?)unprovableThisTick\.push\(c\);\n/, '$1'), 'fcDefer'],
  fcReason: [FC.replace("deferred.defer(unprovableThisTick, 'state-unprovable');", 'deferred.defer(unprovableThisTick);'), 'fcDefer'],
};
ok(checks.irUrl(IR) && checks.irDefer(IR) && checks.irNoRewrite(IR),
   'ingest-range: each replay posts to its own path; an unprovable one is put back as found and left, before anything else is decided');
ok(checks.fcUrl(FC) && checks.fcDefer(FC), 'follow-chain: the same path; an unprovable replay writes no row and is deferred');
const bad = Object.entries(mutants).filter(([k, [m, c]]) => m === (k.startsWith('fc') ? FC : IR) || checks[c](m)).map(([k]) => k);
ok(bad.length === 0, `MUTANTS: each of the ${Object.keys(mutants).length} lines removed fails its own check${bad.length ? ` — not: ${bad.join(', ')}` : ''}`);

{
  const d = new DeferredCandidates();
  d.defer([{ txHash: T1, blockNumber: 9 }], 'state-unprovable');
  d.defer([{ txHash: T2, blockNumber: 9 }]);
  const held = d.ceiling(20, 5) === 8;
  ok(held && d.rowObservedAs(T1) === UNPROVABLE_OBSERVED_AS && d.rowObservedAs(T2) === DEFERRED_OBSERVED_AS
     && d.size === 0, 'the follower: a deferred unprovable replay holds the record below its block, and its late row says why');
}

for (const s of [A.server, B.server]) s.close();
if (n !== EXPECTED) { console.log(`FAIL — ${n} assertion(s) ran, ${EXPECTED} expected`); process.exit(1); }
if (failed) { console.log(`FAIL — ${failed} assertion(s)`); process.exit(1); }
console.log(`OK — ${n}/${EXPECTED}`);
process.exit(0);
