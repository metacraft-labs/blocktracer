#!/usr/bin/env node
// backfill-history.mjs — a generation's HISTORY, from its genesis to where the follower
// started, as a SEALED snapshot the site publisher joins (Chain-Data-Ingestion §6.2 ⑤).
//
// One-off per chain generation; repeated only when a generation opens. The design and its
// measured cost are docs/chains/aztec/site-publish.md §9.
//
// ── WHAT EACH HISTORIC TRANSACTION BECOMES ─────────────────────────────────────────────
//
// Block headers and `txEffects` never prune, so every block and every transaction is
// listed. What prunes is the transaction BODY, so this pass traces nothing, and each
// transaction is a NAMED row — never omitted (ING-3):
//
//   node still serves the body      not-attempted (historic-range-not-replayed)
//   body in the TxFileStore         not-attempted (historic-range-not-replayed), bodySource
//                                   `store`: replayable, and replayed by the re-decide
//                                   pass (`ingest-range.mjs --redecide`, §6.2 ⑥). The store
//                                   was cleared for publication 2026-12-16 (§4.8); before
//                                   that this row was `withheld-no-terms`
//   no body anywhere                body-unavailable (the store was asked and said no)
//   store could not be asked        body-source-unreachable
//
// AT ANY INDEX OF THE BLOCK (L6, intra-block replay; Chain-Data-Ingestion §6.2 ⑤, as
// amended). An index > 0 transaction was sealed `not-first-in-block` here, because the
// runtime could replay only the first transaction of a block. It now replays any index,
// against the parent state through the intra-block overlay whose predecessor effects come
// from the block body the node always serves, so an index-k row takes the same three rows
// an index-0 one does and a store-held body is sealed `not-attempted`, for ⑥ to decide.
// No new history snapshot writes `not-first-in-block` (`chain-snapshot@4` prohibits it).
//
// ── WHY IT REFUSES RATHER THAN CONTINUES ───────────────────────────────────────────────
//
// The node's rollup identity is asserted at the START and at the END, and against
// --expect-rollup when given. A node that switched rollup mid-run would splice two chains
// into one history; the testnet instance read MAINNET until 2026-11-13.
//
// It saves as it goes (atomic rename every --checkpoint blocks) and resumes: a block
// already in the output is not fetched again. It writes SEALED.json — the snapshot's
// sha256, its range and the rollup — only when the whole range is present and contiguous;
// `site-publish.mjs delta` joins nothing that is not sealed.
//
// usage:
//   node tools/chain/backfill-history.mjs --url NODE --out DIR --from 1 --to N
//   node tools/chain/backfill-history.mjs --url NODE --out DIR --heights FILE   (re-fetch)
//        [--network testnet|mainnet] [--config REF | --store-base URL]
//        [--expect-rollup 0x…] [--concurrency 4] [--checkpoint 500] [--chain SLUG]

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { assertPublishableProvenance } from './lib/publishable.mjs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { refuseBodyUnavailable, refuseBodySourceUnreachable,
         classifyRefusal, historicStoreBodyNotReplayed, assertRefusalsAreClosed,
         positionInBlock } from './lib/refusal.mjs';
import { optionsProblem } from './lib/known-options.mjs';
import { recountSnapshot } from './lib/recount.mjs';
import { headerAnswerProblem, transactionsAnswerProblem } from './lib/block-answer.mjs';
import { SNAPSHOT_FORMAT, settleHeldFormat, assertWritableSnapshot }
  from './lib/snapshot-format.mjs';
import { costVectorForRow, executionsForRow } from './lib/producer-facts.mjs';
import { classify, storeBasePath, bodyUrl, HASH_BYTES } from './backfill-bodies.mjs';
import { PINNED_NETWORK_CONFIG, readNetworkConfig, storeBases, allowStoreHostsFromArgv }
  from './lib/aztec-network-config.mjs';

export class HistoryRefused extends Error {
  constructor(msg) { super(msg); this.name = 'HistoryRefused'; }
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function rollupIdentity(info) {
  return {
    l1ChainId: String(info?.l1ChainId ?? ''),
    rollupVersion: String(info?.rollupVersion ?? ''),
    rollupAddress: String(info?.l1ContractAddresses?.rollupAddress ?? '').toLowerCase(),
  };
}

const sameRollup = (a, b) => a.l1ChainId === b.l1ChainId && a.rollupVersion === b.rollupVersion
  && a.rollupAddress === b.rollupAddress;

async function pool(items, width, worker) {
  let i = 0;
  const run = async () => { while (i < items.length) { const k = i++; await worker(items[k]); } };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, run));
}

/**
 * Backfill [from, to] into `outDir`. `rpc(method, params)` and `fetchBody(txHash)` are the
 * two boundaries; the CLI wires them to HTTP and the selftest to stub servers.
 * `fetchBody` resolves to `{status, bytes}` (status 0 for a transport failure).
 */
export async function backfillHistory({ rpc, fetchBody, outDir, from, to, heights = null,
                                        chain = '', endpoint = '', expectRollup = '',
                                        concurrency = 4, checkpoint = 500, log = () => {} }) {
  // HEIGHTS MODE (`--heights FILE`): a CANONICAL RE-FETCH of named heights, not a range.
  // The follower records blocks above finality and never re-checks them, so a block a reorg
  // replaced stays in its snapshot; `site-publish.mjs delta` publishes this snapshot's block
  // and rows at those heights instead of the follower's (provenance.kind
  // `canonical-refetch`). Sealed when every named height is present. Links are checked by the
  // delta, against the blocks around each height.
  const list = heights ? [...new Set(heights)].sort((a, b) => a - b) : null;
  if (list) {
    if (list.length === 0 || list.some((n) => !Number.isInteger(n) || n < 1)) {
      throw new HistoryRefused('--heights names no valid block height');
    }
    from = list[0]; to = list[list.length - 1];
  }
  const stats = { rpcCalls: 0, storeCalls: 0, startedAt: Date.now() };
  const call = async (m, p) => { stats.rpcCalls++; return rpc(m, p); };

  const info0 = await call('node_getNodeInfo', []);
  const rollup = rollupIdentity(info0);
  if (expectRollup && rollup.rollupAddress !== expectRollup.toLowerCase()) {
    throw new HistoryRefused(`the node serves rollup ${rollup.rollupAddress}, not the `
      + `expected ${expectRollup}`);
  }

  mkdirSync(outDir, { recursive: true });
  const snapPath = join(outDir, 'snapshot.json');
  if (existsSync(join(outDir, 'SEALED.json'))) {
    throw new HistoryRefused(`${outDir} is already sealed; a sealed history is re-made in `
      + `a new directory, never extended`);
  }
  const snap = existsSync(snapPath) ? JSON.parse(readFileSync(snapPath, 'utf8')) : {
    format: SNAPSHOT_FORMAT,
    // NO `endpoint`: no node URL or host is ever published (Chain-Data-Ingestion §4.9).
    provenance: { kind: list ? 'canonical-refetch' : 'history-backfill', chain, ...rollup,
                  nodeVersion: info0?.nodeVersion ?? '' },
    captures: [], blocks: [], transactions: [],
  };
  // a history extended from an older build may carry one: it is dropped, never republished
  if (snap.provenance) delete snap.provenance.endpoint;
  const prior = rollupIdentity({ l1ChainId: snap.provenance.l1ChainId,
    rollupVersion: snap.provenance.rollupVersion,
    l1ContractAddresses: { rollupAddress: snap.provenance.rollupAddress } });
  if (!sameRollup(prior, rollup)) {
    throw new HistoryRefused(`resuming ${snapPath}, taken against rollup `
      + `${JSON.stringify(prior)}, from a node serving ${JSON.stringify(rollup)}`);
  }

  const known = new Set(snap.blocks.map((b) => b.number));
  const save = () => {
    snap.blocks.sort((a, b) => b.number - a.number);
    snap.transactions.sort((a, b) => b.blockNumber - a.blockNumber
      || a.txIndexInBlock - b.txIndexInBlock);
    recountSnapshot(snap);
    assertRefusalsAreClosed(snap.transactions);
    // A resumed pre-L6 history with no legacy row left is written at `@4` (L6 hold gate).
    settleHeldFormat(snap);
    assertWritableSnapshot(snap, snapPath);
    assertPublishableProvenance(snap, 'tools/chain/backfill-history.mjs'); // §4.9, the write-time gate
    writeFileSync(`${snapPath}.tmp`, JSON.stringify(snap, null, 1) + '\n');
    renameSync(`${snapPath}.tmp`, snapPath);
  };

  async function rowFor(n, i, eff) {
    const base = {
      txHash: eff.txHash, blockNumber: n, txIndexInBlock: i,
      revertCode: eff.revertCode, transactionFee: eff.transactionFee,
      cost: costVectorForRow(eff.transactionFee), executions: executionsForRow(),
      effectVisible: true, firstInBlock: i === 0, bodyRetained: false,
      observedAt: new Date().toISOString(),
    };
    const byHash = await call('node_getTxByHash', [eff.txHash]);
    if (byHash && !byHash.__err) {
      return { ...base, bodyRetained: true, bodySource: 'node', outcome: 'not-attempted',
        ...classifyRefusal({ condition: 'historic-range-not-replayed',
          where: 'backfill-history.mjs',
          narrative: `This transaction is ${positionInBlock(n, i)} and the node still `
            + `serves its body, so it can be re-executed. It lies in this generation's history, which `
            + `is listed rather than replayed, so no trace was recorded for it.` }) };
    }
    stats.storeCalls++;
    const { status, bytes } = await fetchBody(eff.txHash);
    const ans = classify(eff.txHash, status, bytes);
    if (ans.outcome === 'verified') {
      return { ...base, ...historicStoreBodyNotReplayed({ blockNumber: n, txIndexInBlock: i,
                                                          where: 'backfill-history.mjs' }) };
    }
    if (ans.outcome === 'unavailable') {
      return { ...base, storeOutcome: ans.outcome, ...refuseBodySourceUnreachable({
        blockNumber: n, txIndexInBlock: i, storeOutcome: ans.outcome, storeReason: ans.reason,
        where: 'backfill-history.mjs' }) };
    }
    return { ...base, storeOutcome: ans.outcome, ...refuseBodyUnavailable({
      blockNumber: n, storeOutcome: ans.outcome,
      observedAs: 'lies in this generation\'s history, below where the follower started',
      where: 'backfill-history.mjs' }) };
  }

  const todo = [];
  for (const n of list ?? Array.from({ length: to - from + 1 }, (_, i) => from + i)) {
    if (!known.has(n)) todo.push(n);
  }
  let sinceCheckpoint = 0;
  for (let k = 0; k < todo.length; k += checkpoint) {
    const slice = todo.slice(k, k + checkpoint);
    const got = [];
    await pool(slice, concurrency, async (n) => {
      const head = await call('node_getBlock', [n]);
      // Only an answer FOR block n is recorded as block n (lib/block-answer.mjs).
      const hp = headerAnswerProblem(n, head);
      if (hp) throw new HistoryRefused(`block ${n}: ${hp}`);
      const mana = String(head.header.totalManaUsed);
      const row = {
        number: n, hash: head.hash,
        timestamp: Number(head.header.globalVariables.timestamp),
        totalManaUsed: mana, coinbase: head.header.globalVariables.coinbase,
        feePerL2Gas: head.header.globalVariables.gasFees.feePerL2Gas,
        archiveRoot: head.archive.root, parentArchiveRoot: head.header.lastArchive.root,
        transactions: [],
      };
      const txs = [];
      if (!/^0x0*$/.test(mana)) {
        const full = await call('node_getBlock', [n, { includeTransactions: true }]);
        // A block that used gas is recorded only with ITS transaction list, never an empty one.
        const tp = transactionsAnswerProblem(n, head, full);
        if (tp) throw new HistoryRefused(`block ${n}: ${tp}`);
        for (const [i, eff] of full.body.txEffects.entries()) {
          row.transactions.push(eff.txHash);
          txs.push(await rowFor(n, i, eff));
        }
      }
      got.push({ row, txs });
    });
    for (const { row, txs } of got) {
      snap.blocks.push(row); known.add(row.number);
      snap.transactions.push(...txs);
    }
    sinceCheckpoint += slice.length;
    save();
    log({ event: 'heartbeat', phase: 'history', block: slice[slice.length - 1],
          blocks: snap.blocks.length, transactions: snap.transactions.length });
  }

  const info1 = await call('node_getNodeInfo', []);
  if (!sameRollup(rollupIdentity(info1), rollup)) {
    throw new HistoryRefused(`the node's rollup changed during the run: `
      + `${JSON.stringify(rollup)} at the start, ${JSON.stringify(rollupIdentity(info1))} `
      + `at the end; nothing is sealed`);
  }

  const present = snap.blocks.map((b) => b.number).filter((n) => n >= from && n <= to);
  const contiguous = list ? list.every((n) => known.has(n))
    : present.length === to - from + 1;
  // Parent links: block n's parentArchiveRoot is block n-1's archiveRoot. A height list is
  // not a chain; its links are the delta's to check.
  const byNum = new Map(snap.blocks.map((b) => [b.number, b]));
  const broken = [];
  for (let n = from + 1; n <= to && !list; n++) {
    const b = byNum.get(n), p = byNum.get(n - 1);
    if (b && p && b.parentArchiveRoot !== p.archiveRoot) broken.push(n);
  }
  save();
  const bytes = readFileSync(snapPath, 'utf8');
  const members = {};
  for (const t of snap.transactions) members[t.refusalReason ?? t.outcome] =
    (members[t.refusalReason ?? t.outcome] ?? 0) + 1;
  const report = {
    range: [from, to], rollup, blocks: snap.blocks.length,
    transactions: snap.transactions.length, members,
    rpcCalls: stats.rpcCalls, storeCalls: stats.storeCalls,
    seconds: Math.round((Date.now() - stats.startedAt) / 1000),
    snapshotBytes: Buffer.byteLength(bytes), contiguous, brokenParentLinks: broken.slice(0, 10),
    sealed: false,
  };
  if (contiguous && broken.length === 0) {
    writeFileSync(join(outDir, 'SEALED.json'), JSON.stringify({
      format: 'blocktracer/history-seal@1', range: [from, to], ...(list ? { heights: list } : {}),
      rollup,
      sha256: sha256(bytes), sealedAt: new Date().toISOString(),
      blocks: snap.blocks.length, transactions: snap.transactions.length,
    }, null, 2) + '\n');
    report.sealed = true;
  }
  return report;
}

// ── the CLI ────────────────────────────────────────────────────────────────────────────

async function cli(argv) {
  const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  // A word this tool does not know is refused before anything is asked or written.
  const why = optionsProblem(argv, {
    values: ['url', 'out', 'from', 'to', 'heights', 'network', 'config', 'store-base',
      'allow-store-host', 'chain', 'expect-rollup', 'concurrency', 'checkpoint'],
  });
  if (why) { console.error(`backfill-history: ${why}`); return 2; }
  const url = arg('url'), out = arg('out');
  const heightsFile = arg('heights');
  const heights = heightsFile
    ? readFileSync(heightsFile, 'utf8').split(/\s+/).filter(Boolean).map(Number) : null;
  // In heights mode `from`/`to` are derived from the list; the flags are not read.
  const from = Number(arg('from', 1)), to = Number(arg('to'));
  if (!url || !out || (!heights && (!Number.isInteger(from) || !Number.isInteger(to) || to < from))) {
    console.error('usage: --url NODE --out DIR (--from N --to M | --heights FILE) [--network N] '
      + '[--config REF | --store-base URL] [--expect-rollup 0x…] [--concurrency 4] '
      + '[--checkpoint 500]');
    return 2;
  }
  let id = 0;
  const rpc = async (method, params) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
        if (r.status === 429 || r.status >= 500) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        return j.error ? { __err: j.error.message ?? 'rpc error' } : j.result;
      } catch (e) {
        if (attempt >= 6) throw e;
        await new Promise((res) => setTimeout(res, 500 * 2 ** attempt));
      }
    }
  };
  let storeBase = arg('store-base', '');
  if (!storeBase) {
    const ref = arg('config', PINNED_NETWORK_CONFIG);
    const network = arg('network', '');
    try {
      storeBase = storeBases(await readNetworkConfig(ref), network,
        { allowHosts: allowStoreHostsFromArgv(process.argv.slice(2)) })[0] ?? '';
    } catch (e) {
      console.error(`refusing: ${ref}: ${e.message}`);
      return 1;
    }
    if (!storeBase) {
      console.error(`refusing: ${ref} declares no txCollectionFileStoreUrls for "${network}"`);
      return 1;
    }
  }
  const basePath = storeBasePath(await rpc('node_getNodeInfo', []));
  const fetchBody = async (txHash) => {
    try {
      const r = await fetch(bodyUrl(storeBase, basePath, txHash),
                            { headers: { range: `bytes=0-${HASH_BYTES - 1}` }, redirect: 'error' });
      const bytes = new Uint8Array(await r.arrayBuffer());
      return { status: r.status === 206 ? 200 : r.status, bytes };
    } catch { return { status: 0, bytes: null }; }
  };
  const report = await backfillHistory({
    rpc, fetchBody, outDir: out, from, to, heights, chain: arg('chain', ''), endpoint: url,
    expectRollup: arg('expect-rollup', ''), concurrency: Number(arg('concurrency', 4)),
    checkpoint: Number(arg('checkpoint', 500)),
    log: (o) => console.error(`backfill-history: ${JSON.stringify({ at: new Date().toISOString(), ...o })}`),
  });
  console.log(JSON.stringify(report, null, 2));
  return report.sealed ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { process.exit(await cli(process.argv.slice(2))); }
  catch (e) { console.error(`backfill-history: ${e.name}: ${e.message}`); process.exit(1); }
}
