#!/usr/bin/env node
// site-publish-selftest.mjs — the site path's terms gate (L2, L3) and the history backfill,
// each shown able to fail.
//
// Owners: Chain-Data-Ingestion §4.8 and §6.2 ③⑤; docs/chains/aztec/site-publish.md §3, §9.
//
// The three-row fixture the study asks for: a `node` row, a `store` row and an UNLABELLED
// row, plus an archive mirror that WRONGLY holds the store row's container. The backfill is
// driven through its CLI against a stub node and a stub body store on real HTTP, so the
// wiring from flags to requests is what is tested, not a function with the network removed.

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { computeDelta, auditTree, readSealedHistory, InputRefused, isNodeSourced }
  from './site-publish.mjs';
import { backfillHistory, HistoryRefused } from './backfill-history.mjs';
import { deletionList, walkTxCursors, v5BlockCursors, DeletionListRefused }
  from './v5-deletion-list.mjs';
import { SNAPSHOT_FORMAT } from './lib/snapshot-format.mjs';

const here = dirname(fileURLToPath(import.meta.url));
let asserted = 0, failed = 0;
const ck = (label, cond) => {
  asserted++;
  if (cond) console.log(`  ok    ${label}`);
  else { failed++; console.log(`  FAIL  ${label}`); }
};
const bite = (label, cond) => { asserted++; if (cond) console.log(`  bite  ${label}`);
  else { failed++; console.log(`  FAIL  ${label} (the mutation did not bite)`); } };
const test = (name) => console.log(`\n── ${name} ──`);
const throwsAs = (fn, cls) => { try { fn(); return false; } catch (e) { return e instanceof cls; } };

const tmp = mkdtempSync(join(tmpdir(), 'site-publish-selftest-'));
const h = (n) => `0x${String(n).padStart(64, '0')}`;
const prov = { kind: 'live-capture', chain: 'aztec-testnet', l1ChainId: '11155111',
               rollupVersion: '679261766', rollupAddress: '0x1f435a7f' };
const block = (n) => ({ number: n, hash: h(1000 + n), archiveRoot: h(2000 + n),
                        parentArchiveRoot: h(2000 + n - 1), transactions: [] });
const traced = (n, tx, extra) => ({ txHash: tx, blockNumber: n, txIndexInBlock: 0,
  revertCode: 0, transactionFee: '0x10', outcome: 'replayed', reason: 'replayed',
  container: `ct/${tx}.ct`, containerBytes: 4, effects: { matched: 3, mismatched: 0 },
  recording: { steps: 9 }, recordedBy: 'abc', refusalReason: undefined, ...extra });

const NODE = h(11), STORE = h(12), UNLAB = h(13), NFIB = h(14), STORE_REFUSED = h(15),
  LATE = h(16);
const follower = {
  format: SNAPSHOT_FORMAT, provenance: prov, captures: [],
  blocks: [10, 11, 12, 13].map(block),
  transactions: [
    traced(10, NODE, { bodySource: 'node' }),
    traced(11, STORE, { bodySource: 'store' }),
    traced(11, UNLAB, { txIndexInBlock: 0 }),
    { txHash: NFIB, blockNumber: 11, txIndexInBlock: 1, revertCode: 0, outcome:
      'not-first-in-block', refusalReason: 'not-first-in-block', reason: 'index 1' },
    { txHash: STORE_REFUSED, blockNumber: 12, txIndexInBlock: 0, revertCode: 0,
      outcome: 'refused', refusalReason: 'runtime-refused', reason: 'r', refusal: 'Nope',
      detail: 'derived from the store body', bodySource: 'store' },
  ],
};
const mirror = join(tmp, 'mirror');
const cap = join(mirror, 'captures', 'aztec-testnet');
mkdirSync(cap, { recursive: true });
writeFileSync(join(cap, `${NODE}.ct`), 'NODE');
writeFileSync(join(cap, `${NODE}.json`), '{}');
writeFileSync(join(cap, `${STORE}.ct`), 'WRONGLY-ARCHIVED');   // L1 failed; L2 must hold

test('L2 — the delta publishes node-sourced traces and withholds the rest');
{
  const d = computeDelta({ follower, mirrorDir: mirror, instance: 'aztec-testnet' });
  const row = (tx) => d.snapshot.transactions.find((t) => t.txHash === tx) ?? {};
  ck('the node row keeps its trace', row(NODE).outcome === 'replayed'
     && row(NODE).container === `ct/${NODE}.ct`);
  ck('…and its container comes from the mirror', d.copies.some(([s]) => s.endsWith(`${NODE}.ct`)));
  for (const [label, tx] of [['store', STORE], ['unlabelled', UNLAB],
                             ['store-replayed refusal', STORE_REFUSED]]) {
    const r = row(tx);
    ck(`the ${label} row is withheld-no-terms, outcome pruned`,
       r.refusalReason === 'withheld-no-terms' && r.outcome === 'pruned');
    ck(`…and carries nothing derived from the body`, r.container === undefined
       && r.effects === undefined && r.recording === undefined && r.refusal === undefined
       && r.detail === undefined && r.recordedBy === undefined);
    ck(`…and keeps what the block supplies`, r.txHash === tx && r.revertCode === 0);
  }
  ck('the store container the mirror WRONGLY holds is not copied',
     !d.copies.some(([s]) => s.endsWith(`${STORE}.ct`)));
  ck('a row with no body-derived content is left as it is',
     row(NFIB).refusalReason === 'not-first-in-block');
  ck('the manifest names the three withheld rows', d.manifest.withheld.length === 3);
  ck('nothing is pending, so every block is in', d.manifest.head === 13 && d.manifest.pending === null);
  ck('--slug renames the published chain, and only that',
     computeDelta({ follower, mirrorDir: mirror, instance: 'aztec-testnet', slug: 'aztec' })
       .snapshot.provenance.chain === 'aztec' && d.snapshot.provenance.chain === 'aztec-testnet');
  bite('mutation: reading an absent bodySource as `node` would publish the unlabelled trace',
       ((t) => t.bodySource === 'node' || t.bodySource === undefined)(follower.transactions[2])
       && !isNodeSourced(follower.transactions[2]));
}

test('L2 — a trace that has not reached the archive holds back its block and above');
{
  const f = { ...follower, transactions: [...follower.transactions,
    traced(12, LATE, { bodySource: 'node' })] };
  const d = computeDelta({ follower: f, mirrorDir: mirror, instance: 'aztec-testnet' });
  ck('the head stops below the pending block', d.manifest.head === 11
     && d.manifest.pending?.fromBlock === 12);
  ck('…and no row at or above it is in the snapshot',
     d.snapshot.transactions.every((t) => t.blockNumber <= 11));
}

test('the history join: one rollup, one hash per height, base-relative newness');
{
  const history = { format: SNAPSHOT_FORMAT, provenance: { ...prov, kind: 'history-backfill' },
    blocks: [7, 8, 9, 10].map(block), transactions: [] };
  const d = computeDelta({ follower, history, mirrorDir: mirror, instance: 'aztec-testnet',
                          fromBlock: 10, base: { head: 11 } });
  ck('blocks below fromBlock come from history, the rest from the follower',
     d.snapshot.blocks.map((b) => b.number).join() === '13,12,11,10,9,8,7');
  ck('newness is relative to the base head', d.manifest.newBlocks.join() === '12,13');
  ck('a history from another rollup is refused', throwsAs(() => computeDelta({ follower,
    history: { ...history, provenance: { ...prov, rollupAddress: '0xe37a2663' } },
    mirrorDir: mirror, instance: 'aztec-testnet', fromBlock: 10 }), InputRefused));
  const forked = { ...history, blocks: history.blocks.map((b) => b.number === 10
    ? { ...b, hash: h(9999) } : b) };
  ck('a history that disagrees with the follower about a block is refused',
     throwsAs(() => computeDelta({ follower, history: forked, mirrorDir: mirror,
       instance: 'aztec-testnet', fromBlock: 0 }), InputRefused));
}

test('§9.1 — the published range is one chain: seam, holes and forks are refused');
{
  const hist = (nums, edit = (b) => b) => ({ format: SNAPSHOT_FORMAT,
    provenance: { ...prov, kind: 'history-backfill' }, blocks: nums.map(block).map(edit),
    transactions: [] });
  const run = (f, history, fromBlock) => () => computeDelta({ follower: f, history,
    mirrorDir: mirror, instance: 'aztec-testnet', fromBlock });
  // CONTROL: history 7..9 meets the follower at 10, every link holds.
  ck('CONTROL: a history that ends at fromBlock − 1 and links to it is accepted',
     !throwsAs(run(follower, hist([7, 8, 9]), 10), InputRefused));
  ck('a history that stops short of the seam (a gap at 9) is refused',
     throwsAs(run(follower, hist([7, 8]), 10), InputRefused));
  ck('a history whose last block is not the follower\'s parent is refused',
     throwsAs(run(follower, hist([7, 8, 9], (b) => b.number === 9
       ? { ...b, archiveRoot: h(7777) } : b), 10), InputRefused));
  const holed = { ...follower, blocks: follower.blocks.filter((b) => b.number !== 11),
    transactions: follower.transactions.filter((t) => t.blockNumber !== 11) };
  ck('a hole inside the follower\'s own range is refused',
     throwsAs(run(holed, null, 0), InputRefused));
  const filled = computeDelta({ follower: holed, history: [hist([7, 8, 9]), hist([11])],
    mirrorDir: mirror, instance: 'aztec-testnet', fromBlock: 10 });
  ck('…and a second sealed history over the hole fills it, so the range is whole',
     filled.snapshot.blocks.map((b) => b.number).join() === '13,12,11,10,9,8,7');
  ck('a block that cannot be linked (no archive roots) is refused, not waved through',
     throwsAs(run(follower, hist([7, 8, 9], (b) => b.number === 9
       ? { ...b, archiveRoot: undefined } : b), 10), InputRefused));
  bite('mutation: a check over block NUMBERS alone passes the broken seam above',
       ((bs) => bs.every((b, i) => i === 0 || b.number === bs[i - 1].number + 1))(
         [7, 8, 9, 10].map(block).map((b) => b.number === 9 ? { ...b, archiveRoot: h(7777) } : b)));
}

test('D10 — the v5 deletion list: every rendered page of the retired generation, minus v6');
{
  const S = 'aztec-testnet', G = 'rtestnet0001';
  const hashOf = (n) => `0x${n.toString(16).padStart(64, 'a')}`;
  const TX = [hashOf(9001), hashOf(9002), hashOf(9003)];
  const store = (over = {}) => {
    const heights = {}; for (let n = 1; n <= 60; n++) heights[n] = hashOf(n);
    const files = {
      [`/d/${S}/g/${G}/root.json`]: { chain: S, generation: G, maps: { height:
        [`d/${S}/g/${G}/height/0.json`], addr: [], txstate: TX.map((t) =>
          `d/${S}/g/${G}/txstate/${t.slice(2, 6)}/${t}.json`) } },
      [`/d/${S}/g/${G}/summary.json`]: { counters: { blocks: 60, transactions: 3 } },
      [`/d/${S}/g/${G}/height/0.json`]: { heights },
      ...over,
    };
    return async (p) => files[p] ?? null;
  };
  const keep = [`${S}/block/${hashOf(60)}/index.html`, `${S}/txs/from/40/index.html`];
  const ok = await deletionList({ getJson: store(), slug: S, generation: G,
    txCursors: [40, 12], keep });
  ck('CONTROL: 60 block pages, 3 tx + 3 debug pages, 2 block cursors and 2 tx cursors, '
     + 'minus the 2 pages v6 overwrites',
     ok.summary.total === 59 + 3 + 3 + 2 + 1 && ok.summary.overwrittenByV6 === 2);
  ck('…the block cursors follow the v5 rule (head − 25k, down to ≥ 1)',
     v5BlockCursors(60).join() === '35,10' && v5BlockCursors(99092)[0] === 99067
       && v5BlockCursors(99092).at(-1) === 17);
  ck('…a page the v6 render overwrites is not in the list',
     !ok.keys.includes(keep[0]) && !ok.keys.includes(keep[1]));
  ck('…and the keys are page objects, sorted', ok.keys.every((k) => k.endsWith('/index.html'))
     && ok.keys.join() === [...ok.keys].sort().join());
  const refused = async (over, extra = {}) => {
    try { await deletionList({ getJson: store(over), slug: S, generation: G,
      txCursors: [40, 12], keep, ...extra }); return false; }
    catch (e) { return e instanceof DeletionListRefused; }
  };
  ck('a generation with address maps is refused, not half-listed',
     await refused({ [`/d/${S}/g/${G}/root.json`]: { chain: S, generation: G,
       maps: { height: [], addr: ['x'], txstate: [] } } }));
  ck('a root that names another generation is refused',
     await refused({ [`/d/${S}/g/${G}/root.json`]: { chain: S, generation: 'r2', maps: {} } }));
  const gap = {}; for (let n = 1; n <= 60; n++) if (n !== 30) gap[n] = hashOf(n);
  ck('a height map with a hole is refused',
     await refused({ [`/d/${S}/g/${G}/height/0.json`]: { heights: gap } }));
  ck('counts that disagree with the summary are refused',
     await refused({ [`/d/${S}/g/${G}/summary.json`]: { counters: { blocks: 60, transactions: 4 } } }));
  ck('tx cursors that do not strictly decrease are refused', await refused({}, { txCursors: [12, 40] }));
  const pages = { [`/${S}/txs/`]: `<a href="/${S}/txs/from/40">older</a>`,
    [`/${S}/txs/from/40`]: `<a href="/${S}/txs/from/12">older</a><a href="/${S}/txs/">newer</a>`,
    [`/${S}/txs/from/12`]: `<a href="/${S}/txs/from/40">newer</a>` };
  ck('the walk follows the older links to the end',
     (await walkTxCursors(async (p) => pages[p] ?? null, S)).join() === '40,12');
  let broke = false;
  try { await walkTxCursors(async (p) => (p.endsWith('/12') ? null : pages[p]), S); }
  catch (e) { broke = e instanceof DeletionListRefused; }
  ck('a walk that meets an unserved page is refused', broke);
  bite('mutation: ignoring --keep would list a page the v6 render overwrites',
       (await deletionList({ getJson: store(), slug: S, generation: G, txCursors: [40, 12],
         keep: [] })).keys.includes(keep[0]));
}

test('L3 — the audit reads the TREE against the follower\'s own snapshot');
{
  const tree = join(tmp, 'tree');
  const put = (rel, obj) => { mkdirSync(dirname(join(tree, rel)), { recursive: true });
    writeFileSync(join(tree, rel), JSON.stringify(obj)); };
  put('t/aa/bb/one/manifest.json', { chain: 'aztec-testnet', tx: NODE });
  put(`d/aztec-testnet/ts/1/0000/${NODE}.json`,
      { chain: 'aztec-testnet', tx: NODE, trace: { availability: 'ready' } });
  put(`d/aztec-testnet/ts/1/0000/${NFIB}.json`,
      { chain: 'aztec-testnet', tx: NFIB, trace: { availability: 'absent' } });
  put('t/cc/dd/other/manifest.json', { chain: 'aztec', tx: STORE });   // another chain
  const clean = auditTree({ treeDir: tree, follower, chain: 'aztec-testnet' });
  ck('negative control: a tree of node-sourced traces passes',
     clean.problems.length === 0 && clean.manifests === 1 && clean.tracedRows === 1);

  put('t/ee/ff/two/manifest.json', { chain: 'aztec-testnet', tx: STORE });
  put(`d/aztec-testnet/ts/1/0000/${UNLAB}.json`,
      { chain: 'aztec-testnet', tx: UNLAB, trace: { availability: 'divergent' } });
  const dirty = auditTree({ treeDir: tree, follower, chain: 'aztec-testnet' });
  ck('a planted store-sourced trace is found', dirty.problems.some((p) => p.includes(STORE)));
  ck('a planted traced row for an unlabelled transaction is found',
     dirty.problems.some((p) => p.includes(UNLAB)));

  const snapDir = join(tmp, 'follower');
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(join(snapDir, 'snapshot.json'), JSON.stringify(follower));
  const r = spawnSync(process.execPath, [join(here, 'site-publish.mjs'), 'audit',
    '--tree', tree, '--snapshot', snapDir, '--chain', 'aztec-testnet'], { encoding: 'utf8' });
  ck('the CLI refuses that tree with exit 65 and names the rule', r.status === 65
     && /Chain-Data-Ingestion §4\.8/.test(r.stderr));
}

// ── the history backfill, through its CLI, against stub HTTP ────────────────────────────

const TX = { s: h(21), n1: h(22), n2: h(23), node: h(24), gone: h(25), outage: h(26) };
const chainTxs = { 2: [TX.s, TX.n1, TX.n2], 4: [TX.node], 5: [TX.gone], 6: [TX.outage] };
let rollupAddress = '0x1f435a7f';
let nodeInfoCalls = 0;
let flipAfter = Infinity;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/store/')) {
      const tx = `0x${req.url.match(/0x([0-9a-f]+)\.bin$/)[1]}`;
      if (tx === TX.s) { res.writeHead(206); res.end(Buffer.from(tx.slice(2), 'hex')); return; }
      if (tx === TX.outage) { res.writeHead(503); res.end(); return; }
      res.writeHead(404); res.end(); return;
    }
    const { id, method, params } = JSON.parse(body);
    let result = null;
    if (method === 'node_getNodeInfo') {
      if (++nodeInfoCalls > flipAfter) rollupAddress = '0xe37a2663';
      result = { l1ChainId: 11155111, rollupVersion: 679261766, nodeVersion: 'stub',
                 l1ContractAddresses: { rollupAddress } };
    } else if (method === 'node_getBlock') {
      const n = params[0];
      const txs = chainTxs[n] ?? [];
      result = { hash: h(1000 + n), archive: { root: h(2000 + n) },
        header: { totalManaUsed: txs.length ? '0x5' : '0x0', lastArchive: { root: h(2000 + n - 1) },
          globalVariables: { timestamp: 1700000000 + n, coinbase: '0x0',
                             gasFees: { feePerL2Gas: '0x1' } } } };
      if (params[1]?.includeTransactions) {
        result.body = { txEffects: txs.map((t) => ({ txHash: t, revertCode: 0, transactionFee: '0x2' })) };
      }
    } else if (method === 'node_getTxByHash') {
      result = params[0] === TX.node ? { txHash: TX.node } : null;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const runCli = (out, extra = []) => new Promise((resolve) => {
  const p = spawn(process.execPath, [join(here, 'backfill-history.mjs'), '--url', `${base}/rpc`,
    '--store-base', `${base}/store`, '--out', out, '--from', '1', '--to', '6',
    '--checkpoint', '2', '--chain', 'aztec-testnet', ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
  let so = '', se = '';
  p.stdout.on('data', (c) => { so += c; });
  p.stderr.on('data', (c) => { se += c; });
  p.on('close', (code) => resolve({ code, so, se }));
});

test('⑤ the history backfill lists every transaction as a named row, and seals');
{
  const out = join(tmp, 'history');
  const r = await runCli(out, ['--expect-rollup', '0x1F435A7F']);
  let rep = {};
  try { rep = JSON.parse(r.so); } catch { /* reported below */ }
  ck(`the CLI exits 0 and seals (${r.code})`, r.code === 0 && rep.sealed === true);
  ck('every block, contiguous', rep.blocks === 6 && rep.contiguous === true);
  const m = rep.members ?? {};
  ck(`each historic transaction is a named member: ${JSON.stringify(m)}`,
     m['not-first-in-block'] === 2 && m['withheld-no-terms'] === 1
     && m['not-attempted'] === 1 && m['body-unavailable'] === 1
     && m['body-source-unreachable'] === 1);
  ck('the store was asked only for first-in-block bodies the node no longer serves',
     rep.storeCalls === 3);
  const { snap } = readSealedHistory(out);
  ck('the sealed snapshot reads back through the delta\'s own check', snap.blocks.length === 6);
  const w = snap.transactions.find((t) => t.txHash === TX.s);
  ck('the store-only body is withheld and keeps no body-derived field',
     w.refusalReason === 'withheld-no-terms' && w.container === undefined);
  ck('a heartbeat per checkpoint is logged', (r.se.match(/"event":"heartbeat"/g) ?? []).length === 3);
  writeFileSync(join(out, 'snapshot.json'), readFileSync(join(out, 'snapshot.json'), 'utf8') + ' ');
  ck('an edited sealed history is refused by the delta', throwsAs(() => readSealedHistory(out), InputRefused));
  const again = await runCli(out);
  ck('a sealed directory is never extended', again.code !== 0 && /already sealed/.test(again.se));
}

test('⑤ a node whose rollup changes mid-run seals nothing');
{
  const out = join(tmp, 'history-flip');
  nodeInfoCalls = 0; flipAfter = 2; rollupAddress = '0x1f435a7f';
  const r = await runCli(out);
  ck('the run fails and names the change', r.code !== 0 && /rollup changed/.test(r.se));
  ck('…and writes no seal', !existsSync(join(out, 'SEALED.json')));
  flipAfter = Infinity; rollupAddress = '0x1f435a7f';
  const r2 = await runCli(join(tmp, 'history-wrong'), ['--expect-rollup', '0xe37a2663']);
  ck('a node serving another rollup than expected is refused at the start', r2.code !== 0
     && /not the expected/.test(r2.se));
}

test('⑤ an interrupted backfill resumes without re-fetching what it saved');
{
  const out = join(tmp, 'history-resume');
  const rpc = async (m, p) => {
    const r = await fetch(`${base}/rpc`, { method: 'POST', body: JSON.stringify({ id: 1, method: m, params: p }) });
    return (await r.json()).result;
  };
  const fetchBody = async () => ({ status: 404, bytes: null });
  let die = 5;
  const failing = async (m, p) => { if (m === 'node_getBlock' && p[0] === die) throw new Error('cut'); return rpc(m, p); };
  let threw = false;
  try { await backfillHistory({ rpc: failing, fetchBody, outDir: out, from: 1, to: 6,
                                concurrency: 1, checkpoint: 2 }); }
  catch { threw = true; }
  const saved = JSON.parse(readFileSync(join(out, 'snapshot.json'), 'utf8')).blocks.length;
  ck('the interruption leaves the checkpointed blocks on disk', threw && saved === 4);
  const rep = await backfillHistory({ rpc, fetchBody, outDir: out, from: 1, to: 6,
                                      concurrency: 1, checkpoint: 2 });
  ck(`the resume fetches only the rest and seals (${rep.rpcCalls} calls)`,
     rep.sealed && rep.blocks === 6 && rep.rpcCalls <= 2 + 2 * 2 + 2);
  bite('mutation: a backfill that ignored the saved blocks would make more calls',
       rep.rpcCalls < 2 + 6 + 4);
}

server.close();
rmSync(tmp, { recursive: true, force: true });
const BASE_ARMS = 61;
const EXPECTED = BASE_ARMS;
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
  process.exit(1);
}
if (failed) { console.error(`\nFAIL — ${failed} problem(s)`); process.exit(1); }
console.log('OK');
