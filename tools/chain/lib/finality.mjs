// lib/finality.mjs — the follower's block record, and re-checking it at finality.
//
// The follower records blocks up to the proposed TIP (it has to: bodies prune at finality,
// and the site publishes to the tip, D9). A block above finality can be replaced by a reorg,
// or by the prune of an unproven epoch, and the follower used to keep the replaced block and
// its rows for good: on 2026-12-16 the production snapshots held 19 such heights on testnet
// and 247 on mainnet, in runs up to 33 blocks deep.
//
// `reconcileFinalized` closes it. Once per tick it walks the heights that have FINALIZED
// since the last check and compares each recorded block's hash with the node's. A block the
// node no longer has at that height is replaced by the canonical one, and its rows are
// re-decided: a row whose transaction the canonical block does not hold is dropped (and
// forgotten, so the follower can catch the transaction again wherever it was re-included),
// and a canonical transaction without a row gets one, exactly as the backfill would write it.
//
// TWO PASSES, because a dropped transaction may already sit in a block the record holds. A
// transaction re-included at a LOWER height was skipped there while its orphaned row still
// made it "seen", and one re-included in a block the follower had already recorded (at or
// above finality) is never visited again; either way, dropping its orphaned row would leave
// it with no row at all. So after the walk, every dropped transaction is looked up in the
// recorded blocks and given its row where the record now places it. One that cannot be
// fetched this tick is kept in `snap.reinclusionPending` and asked again next tick.
//
// It never reaches below `snap.finalityCheckedTo`. A snapshot that predates this field starts
// checking at the finalized height it first sees; what it already holds below that is the
// opening's canonical re-fetch to repair (blocktracer #141), not a per-tick walk of history.

import { refuseBodyNotSoughtFromStore } from './refusal.mjs';
import { headerAnswerProblem, transactionsAnswerProblem } from './block-answer.mjs';
import { costVectorForRow, executionsForRow } from './producer-facts.mjs';

/** The block record row for a `node_getBlock` header answer. */
export function blockRow(n, head) {
  return {
    number: n,
    hash: head.hash,
    timestamp: Number(head.header.globalVariables.timestamp),
    totalManaUsed: String(head.header.totalManaUsed),
    coinbase: head.header.globalVariables.coinbase,
    feePerL2Gas: head.header.globalVariables.gasFees.feePerL2Gas,
    archiveRoot: head.archive.root,
    parentArchiveRoot: head.header.lastArchive.root,
    transactions: [],
  };
}

/** True when the block carries no transactions (its mana is zero). */
export const isEmptyBlock = (head) => /^0x0*$/.test(String(head.header.totalManaUsed));

/**
 * The replay candidates one block in the follower's window contributes: EVERY transaction of
 * the block the follower has not seen, at any index, in the order the body lists them
 * (L6, intra-block replay). Index > 0 was skipped as `not-first-in-block` until the
 * runtime could rebuild the state transaction k saw from the parent state and the published
 * effects of 0..k-1; it now refuses by name where it cannot, so nothing is skipped here.
 * Kept out of `follow-chain.mjs`'s loop so a selftest can drive the selection itself.
 */
export function windowCandidates(n, full, seen) {
  const out = [];
  for (const [i, eff] of (full?.body?.txEffects ?? []).entries()) {
    if (seen.has(eff.txHash)) continue;
    out.push({ txHash: eff.txHash, blockNumber: n, txIndexInBlock: i,
               revertCode: eff.revertCode, transactionFee: eff.transactionFee });
  }
  return out;
}

/**
 * The row the follower writes for a transaction it saw too late to replay: below the window,
 * at any index of its block. Recorded with the reason, never omitted.
 *
 * An index > 0 transaction was `not-first-in-block` here until L6. That member is retired
 * (`blocktracer/chain-snapshot@4` prohibits it): the runtime replays a transaction at any
 * index, so one the follower did not reach is the run not reaching it, as at index 0.
 */
export function lateTxRow(n, i, eff, where, observedAs = 'it was already below the replayable '
  + 'window when this follower first saw it') {
  const why = refuseBodyNotSoughtFromStore({ blockNumber: n, observedAs, where });
  return {
    txHash: eff.txHash, blockNumber: n, txIndexInBlock: i,
    revertCode: eff.revertCode, transactionFee: eff.transactionFee,
    cost: costVectorForRow(eff.transactionFee),
    executions: executionsForRow(),
    bodyRetained: false, effectVisible: true, firstInBlock: i === 0,
    observedAt: new Date().toISOString(), ...why,
  };
}

/**
 * Re-check the heights finalized since the last call. `getBlock(n, full)` is the node
 * (`node_getBlock`, `{ includeTransactions: true }` when `full`); it resolves to the answer or
 * to null/`{__err}`. `seen` is the follower's set of transaction hashes it has rows for.
 * Mutates `snap` and `seen`; returns what it did.
 */
export async function reconcileFinalized(snap, { finalized, getBlock, seen, log = () => {} }) {
  const report = { checked: 0, replaced: [], droppedRows: [], addedRows: 0, stoppedAt: null,
                   reincluded: [], reinclusionPending: [] };
  if (!Number.isInteger(finalized) || finalized < 1) return report;
  if (!Number.isInteger(snap.finalityCheckedTo)) {
    snap.finalityCheckedTo = finalized;
    report.initialized = true;
    return report;
  }
  const byNumber = new Map(snap.blocks.map((b, i) => [b.number, i]));
  for (let n = snap.finalityCheckedTo + 1; n <= finalized; n++) {
    const at = byNumber.get(n);
    if (at === undefined) { snap.finalityCheckedTo = n; continue; }   // the backfill records it
    const head = await getBlock(n, false);
    // Only an answer FOR block n (lib/block-answer.mjs); anything else is asked again next tick.
    if (headerAnswerProblem(n, head)) { report.stoppedAt = n; break; }
    report.checked++;
    if (head.hash === snap.blocks[at].hash) { snap.finalityCheckedTo = n; continue; }

    // REPLACED. The canonical block, and its rows re-decided.
    // A replacement is recorded only from a transaction list for THIS block that is consistent with
    // its header (lib/block-answer.mjs): never an empty list for a block that used gas, and never a
    // list for another block. Otherwise nothing is replaced or dropped, and it is asked again.
    const full = isEmptyBlock(head) ? null : await getBlock(n, true);
    if (!isEmptyBlock(head) && transactionsAnswerProblem(n, head, full)) { report.stoppedAt = n; break; }
    const row = blockRow(n, head);
    const effects = full?.body?.txEffects ?? [];
    const canonical = new Set(effects.map((e) => e.txHash));
    for (const e of effects) row.transactions.push(e.txHash);
    const orphan = snap.blocks[at];
    snap.blocks[at] = row;
    const kept = [];
    for (const t of snap.transactions) {
      if (t.blockNumber === n && !canonical.has(t.txHash)) {
        report.droppedRows.push({ txHash: t.txHash, outcome: t.outcome });
        seen.delete(t.txHash);
        continue;
      }
      kept.push(t);
    }
    snap.transactions = kept;
    for (const [i, eff] of effects.entries()) {
      if (seen.has(eff.txHash)) continue;
      snap.transactions.push(lateTxRow(n, i, eff, 'lib/finality.mjs reconcileFinalized'));
      seen.add(eff.txHash);
      report.addedRows++;
    }
    report.replaced.push({ number: n, was: orphan.hash, now: head.hash });
    log({ event: 'reorg-replaced', block: n, was: orphan.hash, now: head.hash,
          droppedRows: report.droppedRows.length });
    snap.finalityCheckedTo = n;
  }
  await rowReincluded(snap, report, { getBlock, seen, log });
  return report;
}

/**
 * Pass two: a transaction whose orphaned row was dropped (this call, or a call whose block
 * fetch failed) gets its row in the recorded block that now lists it. One no recorded block
 * lists stays forgotten; the backfill catches it when it records that block.
 */
async function rowReincluded(snap, report, { getBlock, seen, log }) {
  const want = new Set([...(snap.reinclusionPending ?? []), ...report.droppedRows.map((d) => d.txHash)]);
  for (const t of [...want]) if (seen.has(t)) want.delete(t);
  if (want.size === 0) { delete snap.reinclusionPending; return; }
  const where = new Map();                              // txHash -> lowest recorded block listing it
  for (const b of snap.blocks) {
    for (const t of b.transactions ?? []) {
      if (want.has(t) && !(where.get(t) <= b.number)) where.set(t, b.number);
    }
  }
  const pending = [];
  const bodies = new Map();
  for (const t of want) {
    const n = where.get(t);
    if (n === undefined) continue;
    if (!bodies.has(n)) {
      const head = await getBlock(n, false);
      const full = headerAnswerProblem(n, head) ? null : await getBlock(n, true);
      bodies.set(n, full && !transactionsAnswerProblem(n, head, full) ? full : null);
    }
    const full = bodies.get(n);
    const effects = full?.body?.txEffects;
    const i = Array.isArray(effects) ? effects.findIndex((e) => e.txHash === t) : -1;
    if (!full || i < 0) { pending.push(t); continue; }
    snap.transactions.push(lateTxRow(n, i, effects[i], 'lib/finality.mjs reconcileFinalized (re-included)'));
    seen.add(t);
    report.addedRows++;
    report.reincluded.push({ txHash: t, block: n });
    log({ event: 'reorg-reincluded', txHash: t, block: n });
  }
  report.reinclusionPending = pending;
  if (pending.length) snap.reinclusionPending = pending; else delete snap.reinclusionPending;
}

/** What a deferred candidate's row says was observed of it, once its block left the window. */
export const DEFERRED_OBSERVED_AS = 'it was in the replayable window when this follower saw it, '
  + 'and its block finalized before a tick reached it (the ticks that offered it were bounded)';
/** The `observedAs` of a late row the backfill writes for a transaction whose earlier row named a
 *  block a reorg replaced, recorded where its block had already finalized. */
export const REORGED_OBSERVED_AS = 'this follower had written its row for a block a reorg replaced before that '
  + 'height was recorded, and the block that lists it had finalized before it could be replayed there';

/**
 * The window candidates a bounded tick did NOT reach (lib/follower-tick.mjs `runBoundedTick`),
 * and the rules that keep them without an outcome and keep the follower from claiming
 * progress it did not make.
 *
 * A bounded tick works newest block first and stops at a block boundary, so what it leaves is
 * the OLDER end of the window. The follower's block record is contiguous (a hole is a wrong
 * answer) and the record's head is what everything downstream reads as how far the follower
 * has got: the snapshot's newest block, and the head of what the site publishes from it
 * (`site-publish.mjs` publishes the blocks the record holds, and the rows at or below them).
 *
 *   * `ceiling(tip, finalized)` is how far the record may extend this tick: the block below the
 *     LOWEST block still in the window that holds a deferred candidate, or the tip when there is
 *     none. Above that block the tick did complete blocks, but the record cannot reach them
 *     without stepping over one it did not complete. Their replayed rows are kept; their blocks
 *     are recorded by the tick that completes, or loses, the block below them.
 *   * Because the record stops below a deferred block, the backfill writes no row for a
 *     deferred candidate while it is in the window, and does not mark it seen: the next poll
 *     lists it again (`windowCandidates`).
 *   * A candidate a later tick reaches is no longer deferred (`reached`), whatever that tick
 *     then decides for it, exactly as a candidate reached on its first tick.
 *   * Once its block has FINALIZED it has left the window, and the follower never reaches below
 *     the finalized tip, so it stops holding the ceiling down. The backfill then records its
 *     block, and its row says what was observed (`rowObservedAs`): it was in the window, and no
 *     tick reached it before it finalized.
 *
 * In memory only, and nothing is lost to a restart: a deferred block is not in the record, so a
 * new process lists its candidates again while it is in the window, and records it, like any
 * block it did not see in time, once it is not.
 */
export class DeferredCandidates {
  constructor() { this.byTx = new Map(); }           // txHash -> blockNumber
  get size() { return this.byTx.size; }
  has(txHash) { return this.byTx.has(txHash); }
  /** Defer the candidates a tick left (`runBoundedTick`'s `left`). */
  defer(candidates) {
    for (const c of candidates) this.byTx.set(c.txHash, c.blockNumber);
  }
  /** The candidates a tick reached are no longer deferred, whatever it decided for them. */
  reached(candidates) {
    for (const c of candidates) this.byTx.delete(c.txHash);
  }
  /** The highest block the record may hold this tick (see the class comment). */
  ceiling(tip, finalized) {
    let low = Infinity;
    for (const n of this.byTx.values()) if (n > finalized && n < low) low = n;
    return low === Infinity ? tip : Math.min(tip, low - 1);
  }
  /**
   * The `observedAs` for the late row of `txHash`, recorded in block `n` by the backfill: the
   * deferred wording when it was deferred (and it is forgotten), `undefined` otherwise.
   */
  rowObservedAs(txHash) {
    if (!this.byTx.has(txHash)) return undefined;
    this.byTx.delete(txHash);
    return DEFERRED_OBSERVED_AS;
  }
  /** Forget what can no longer matter: a candidate with a row, or one at or below `recordedTo`. */
  prune(seen, recordedTo) {
    for (const [t, n] of [...this.byTx]) if (seen.has(t) || n <= recordedTo) this.byTx.delete(t);
  }
}

/**
 * The follower's backfill: record blocks `from .. to` that the record does not hold yet, so the
 * block list stays contiguous, and give every transaction of a recorded block that has no row
 * the row of one seen too late. `to` is `deferred.ceiling(tip, finalized)`, never above it: the
 * record's head is the follower's progress, and a bounded tick must not move it past a block it
 * did not complete. `getBlock(n, full)` is the node. Mutates `snap`, `seen`, `knownBlocks` and
 * `deferred`. Returns how many blocks it added, the record's head after it, the gap it stopped
 * at (null when it reached `to`), and the rows it dropped (`droppedRows`), moved (`replacedRows`)
 * or deferred for a replay in their new block (`deferredByReorg`).
 *
 * THE ROWS FOLLOW THE BLOCK THAT IS RECORDED. The follower writes a row while its block is still
 * proposed, before the height is recorded here, and a reorg can replace the block in between. So
 * a row naming n that n does not list, or lists at another index, is dropped; a transaction n
 * lists whose row names another height (that no recorded block lists it at) is placed again in
 * n. While n is above `finalized` such a transaction is deferred and the record stops below n,
 * so the next poll replays it in its new place; once n has finalized it gets a late row that
 * says a reorg moved it (`REORGED_OBSERVED_AS`). Without `finalized` every such row is late.
 *
 * THE RECORD HOLDS EVERY BLOCK BELOW ITS HEAD, OR STOPS WITH A NAMED GAP. A block is recorded
 * only from the node's own answers: its header, and, for a block that carries transactions, its
 * transaction list. When either cannot be had after `attempts` tries, the backfill records
 * nothing at or above that block on this call. It writes `snap.recordGap` (the block, which
 * answer was missing, the attempts and the error) and returns. The next call starts at the
 * highest recorded block + 1, which is the gap, and clears `snap.recordGap` once that block is
 * recorded. A node that never answers for a block therefore holds the record below it, by name;
 * it cannot make the block drop out of a record whose head is above it.
 *
 * Moved here from `follow-chain.mjs`, then given `to`, the deferred wording, the gap and the
 * rows that follow the recorded block, so a selftest can drive the bound the record obeys.
 */
export async function recordBlocks(snap, { from, to, getBlock, seen, knownBlocks, deferred,
                                           where = 'follow-chain.mjs backfill',
                                           heartbeat = () => {},
                                           log = () => {},
                                           finalized = undefined,
                                           attempts = BLOCK_FETCH_ATTEMPTS,
                                           retryMs = BLOCK_FETCH_RETRY_MS,
                                           sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
                                           now = () => new Date() }) {
  let added = 0;
  let gap = null;
  const droppedRows = [], replacedRows = [], deferredByReorg = [];
  // The rows by transaction (kept up to date as this call drops and adds rows), and the heights
  // the rows named before this call (a row this call adds names a height it has just recorded).
  const rowOf = new Map(snap.transactions.map((t) => [t.txHash, t]));
  const rowHeights = new Set(snap.transactions.map((t) => t.blockNumber));
  // Transactions whose row this call dropped or moved because the recorded block disagreed.
  const reorged = new Set();
  const fetch = (n, full, head) => fetchBlock(getBlock, n, full, { attempts, retryMs, sleep, head });
  for (let n = from; n <= to; n++) {
    if (knownBlocks.has(n)) continue;
    const got = await fetch(n, false);
    if (!got.answer) { gap = noteRecordGap(snap, n, RECORD_GAP_REASONS.header, got, now); break; }
    const head = got.answer;
    const row = blockRow(n, head);
    let effects = [];
    if (!isEmptyBlock(head)) {
      const body = await fetch(n, true, head);
      if (!body.answer) { gap = noteRecordGap(snap, n, RECORD_GAP_REASONS.body, body, now); break; }
      effects = body.answer.body.txEffects;
    }
    // A ROW WRITTEN WHILE THIS HEIGHT WAS ONLY PROPOSED MAY NAME A BLOCK A REORG HAS SINCE REPLACED.
    // The replay loop writes a row before the height is recorded here; this is the block that is
    // recorded, so the rows follow it. A row naming n that n does not list is dropped (and its
    // transaction forgotten, so the block that does list it gives it a row). A transaction n lists
    // whose row names ANOTHER height is re-placed in n, unless a recorded block lists it there:
    // that conflict is the finality re-check's (reconcileFinalized). Without this, every re-verify
    // refuses the record (row-not-in-block, transaction-row-missing) until it is repaired by hand.
    const indexIn = new Map(effects.map((e, i) => [e.txHash, i]));
    if (rowHeights.has(n)) {
      const kept = [];
      for (const t of snap.transactions) {
        // A row naming n is kept only when n lists its transaction AT ITS INDEX: a replay at
        // another position replayed another block's state.
        const why = t.blockNumber !== n ? null
          : !indexIn.has(t.txHash) ? 'not-listed'
          : indexIn.get(t.txHash) !== t.txIndexInBlock ? 'other-index' : null;
        if (why) {
          droppedRows.push({ txHash: t.txHash, blockNumber: n, why });
          log({ event: 'record-row-dropped', tx: t.txHash, block: n, why, outcome: t.outcome,
                consequence: why === 'not-listed' ? 'the recorded block does not list it; the block that does gives it a row'
                  : 'the recorded block lists it at another index; it is placed again there' });
          seen.delete(t.txHash);
          rowOf.delete(t.txHash);
          reorged.add(t.txHash);
          continue;
        }
        kept.push(t);
      }
      if (kept.length !== snap.transactions.length) snap.transactions = kept;
    }
    const listedBy = (m, tx) => knownBlocks.get(m)?.transactions?.includes(tx) === true;
    for (const eff of effects) {
      if (seen.has(eff.txHash)) {
        const at = rowOf.get(eff.txHash);
        if (at && at.blockNumber !== n && !listedBy(at.blockNumber, eff.txHash)) {
          snap.transactions = snap.transactions.filter((t) => t !== at);
          rowOf.delete(eff.txHash);
          seen.delete(eff.txHash);
          reorged.add(eff.txHash);
          replacedRows.push({ txHash: eff.txHash, from: at.blockNumber, to: n });
          log({ event: 'record-row-replaced', tx: eff.txHash, from: at.blockNumber, block: n, outcome: at.outcome,
                consequence: 'its row named another height; it is placed again in the recorded block' });
        }
      }
    }
    // A TRANSACTION A REORG MOVED INTO n WHILE n IS STILL IN THE WINDOW is replayed again there,
    // never written off as seen too late: it is deferred, and the record stops below n (exactly as
    // for a candidate a bounded tick left), so the next poll lists it and replays it in its new
    // place. Only once n has finalized does it get a late row, and that row says what happened.
    const moved = effects.filter((e) => reorged.has(e.txHash) && !seen.has(e.txHash));
    if (moved.length && deferred && Number.isInteger(finalized) && n > finalized) {
      deferred.defer(moved.map((e) => ({ txHash: e.txHash, blockNumber: n })));
      deferredByReorg.push(...moved.map((e) => ({ txHash: e.txHash, blockNumber: n })));
      log({ event: 'record-stopped-for-replay', block: n, txs: moved.map((e) => e.txHash),
            consequence: 'a reorg moved these into this block while it is in the window; the record stops below it '
              + 'until they are replayed here' });
      break;
    }
    if (effects.length) {
      for (const [i, eff] of effects.entries()) {
        row.transactions.push(eff.txHash);
        if (!seen.has(eff.txHash)) {
          // Seen too late to replay: it is below the window, at any index of its block.
          // Recorded with the reason, never omitted — the explorer has to be able to say why a
          // visible transaction has no trace. The sentence, and the closed-set reason it
          // carries, come from `lib/refusal.mjs` (`refuseBodyNotSoughtFromStore`, through
          // `lateTxRow`): this follower talks to the node and to nothing else, so it cannot
          // honestly reach the PERMANENT `body-unavailable`.
          //
          // A CANDIDATE A BOUNDED TICK LEFT reaches this line only once its block has
          // finalized (the record stops below it until then), and its row says so.
          //
          // AN INDEX > 0 ROW USED TO BE `refuseNotFirstInBlock` HERE. That member is retired
          // (L6, `chain-snapshot@4`): the runtime replays any index, so a transaction this
          // follower did not reach is the run not reaching it, whatever its index.
          const late = lateTxRow(n, i, eff, where,
            deferred?.rowObservedAs(eff.txHash) ?? (reorged.has(eff.txHash) ? REORGED_OBSERVED_AS : undefined));
          snap.transactions.push(late);
          rowOf.set(eff.txHash, late);
          seen.add(eff.txHash);
        }
      }
    }
    snap.blocks.push(row);
    knownBlocks.set(n, row);
    added++;
    if (added % 100 === 0) heartbeat('backfill', { block: n, added });
  }
  if (!gap && snap.recordGap && knownBlocks.has(snap.recordGap.block)) delete snap.recordGap;
  const head = snap.blocks.reduce((m, b) => Math.max(m, b.number), -Infinity);
  deferred?.prune(seen, head);
  return { added, head: head === -Infinity ? null : head, gap, droppedRows, replacedRows, deferredByReorg };
}

/** How many times the backfill asks the node for one block's header, or its transaction list,
 *  before it stops at that block with a named gap; and the pause before the k-th retry
 *  (k x this). Three tries over about six seconds: a node blip is ridden out within the tick,
 *  and a block that stays unanswered costs one tick a few seconds, not the record a block. */
export const BLOCK_FETCH_ATTEMPTS = 3;
export const BLOCK_FETCH_RETRY_MS = 2000;

/** The names a record gap carries: which of the node's answers for the block was missing. */
export const RECORD_GAP_REASONS = Object.freeze({
  header: 'block-header-unanswered',
  body: 'block-transactions-unanswered',
});

/**
 * One block from the node, tried up to `attempts` times. An answer counts only when it may be
 * recorded as block `n` (lib/block-answer.mjs): a header answer for block `n`, and, for `full`, a
 * transaction list for the same block and hash as `head` that is consistent with it (never an
 * empty list for a block that used gas). Resolves to `{ answer, attempts }`, with `answer` null and
 * `error` set when every try failed.
 */
export async function fetchBlock(getBlock, n, full, { attempts = BLOCK_FETCH_ATTEMPTS,
                                                      retryMs = BLOCK_FETCH_RETRY_MS,
                                                      sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
                                                      head = null } = {}) {
  const tries = Math.max(1, Math.floor(attempts));
  if (full && !head) throw new TypeError('fetchBlock: a transaction list is checked against its header answer');
  let error = null;
  for (let k = 1; k <= tries; k++) {
    let ans;
    try { ans = await getBlock(n, full); }
    catch (e) { ans = { __err: `${e?.name ?? 'Error'}: ${e?.message ?? e}` }; }
    const problem = full ? transactionsAnswerProblem(n, head, ans) : headerAnswerProblem(n, ans);
    if (!problem) return { answer: ans, attempts: k };
    error = problem;
    if (k < tries) await sleep(retryMs * k);
  }
  return { answer: null, attempts: tries, error: error.replace(/[^\x20-\x7e]/g, '?').slice(0, 200) };
}

/** Write `snap.recordGap` for block `n` (keeping `firstAt` while it is the same block) and return it. */
function noteRecordGap(snap, n, reason, got, now) {
  const at = now().toISOString();
  const same = snap.recordGap?.block === n;
  snap.recordGap = { block: n, reason, attempts: (same ? snap.recordGap.attempts : 0) + got.attempts,
                     firstAt: same ? snap.recordGap.firstAt : at, lastAt: at, error: got.error };
  return snap.recordGap;
}
