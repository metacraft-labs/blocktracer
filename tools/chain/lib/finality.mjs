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
    // `blockHash`: the block this candidate was listed in. Its row names it only once the replay is
    // shown to have run on it (follow-chain.mjs reads the header around the replay); a row is kept
    // only where the recorded block at its height is that block.
    out.push({ txHash: eff.txHash, blockNumber: n, txIndexInBlock: i,
               revertCode: eff.revertCode, transactionFee: eff.transactionFee, blockHash: full?.hash });
  }
  return out;
}

/**
 * DID THE REPLAY RUN ON THE CANDIDATE'S BLOCK? The candidate's `blockHash` is the poll's, and a
 * whole tick can lie between the poll and the replay; the driver is given only the transaction,
 * and reports no block hash. So the header of the candidate's height is read directly BEFORE and
 * directly AFTER the replay, and both must be the candidate's block; and where the driver reports
 * the height and index it found (`l2BlockNumber`, `txIndexInBlock`), they must be the candidate's.
 * Returns null, or `{ why, ... }`: then the follower writes no row and drops the replay's files.
 * LIMIT: two reads that agree do not prove that the block did not flip away and back between
 * them; that needs the runtime to report the hash of the block it read.
 */
export function replayBlockMoved(c, before, after, decided = {}) {
  const hashOf = (h) => (!h || h.__err || headerAnswerProblem(c.blockNumber, h)) ? null : h.hash;
  const b = hashOf(before);
  if (b !== c.blockHash) return { why: 'block-changed-before-replay', block: c.blockNumber, was: c.blockHash, now: b };
  const a = hashOf(after);
  if (a !== c.blockHash) return { why: 'block-changed-during-replay', block: c.blockNumber, was: c.blockHash, now: a };
  if (decided.l2BlockNumber != null && Number(decided.l2BlockNumber) !== c.blockNumber) {
    return { why: 'driver-reports-another-height', block: c.blockNumber, reported: decided.l2BlockNumber };
  }
  if (decided.txIndexInBlock != null && Number(decided.txIndexInBlock) !== c.txIndexInBlock) {
    return { why: 'driver-reports-another-index', block: c.blockNumber, index: c.txIndexInBlock, reported: decided.txIndexInBlock };
  }
  return null;
}

/**
 * THE CANDIDATES OF ONE WINDOW BLOCK, TAKEN ONLY FROM AN ANSWER FIT TO BE BELIEVED. The header and
 * the transaction list must both be block n's (lib/block-answer.mjs): a list that disagrees with
 * its header (a reorg between the two reads) or fails the fee check is no block at all, and its
 * transactions would be replayed beside a recorded block that does not list them. And at a height
 * the record holds, only the recorded block's transactions are taken, or the replacement's once it
 * is opened (`opened`), whose rows are held until it is complete. Anything else is asked again
 * next poll. Returns `windowCandidates`' list, or [].
 */
/**
 * An answer at a height the record does NOT hold that is unfit to be believed (no header, a header
 * for another block, or a gas-using block whose transaction list is torn or fails the fee check).
 * Its transactions are not candidates this poll, so the record must not reach this height in this
 * tick either: the backfill would read the block again on its own and write every transaction a
 * late row while it is still in the window. The follower holds the record below it.
 */
/** The transactions a poll's answer for block `n` lists, or null when the answer is not fit to be
 *  believed (no header, a header or a transaction list that does not answer `n`). */
export function listedInAnswer(n, head, full) {
  if (!head || headerAnswerProblem(n, head)) return null;
  if (isEmptyBlock(head)) return new Set();
  if (transactionsAnswerProblem(n, head, full)) return null;
  return new Set((full?.body?.txEffects ?? []).map((e) => e.txHash));
}

export function unfitUnrecordedAnswer({ knownBlocks, n, head, full }) {
  if (knownBlocks.has(n)) return false;
  if (!head || headerAnswerProblem(n, head)) return true;
  if (isEmptyBlock(head)) return false;
  return Boolean(transactionsAnswerProblem(n, head, full));
}

/**
 * THE PER-POLL STEP OF A PAUSED HELD GROUP (follow-chain.mjs). `blocker`: the candidate that held a
 * group back, `{ tx, block, hash, sincePoll }`, or null. `obtainable(tx)`: whether a replay of it
 * could be had now, `{ obtainable, outcome }`. Returns the blocker for the next poll:
 *   - its block no longer pending at that hash (installed, replaced again, finalized): null;
 *   - its body back: null, and the candidate goes first in its group (`preferFirst`);
 *   - still not to be had: kept, and the pending set is paused with the outcome on it.
 * LIMIT: a body the store holds no copy of never comes back, so the pending set gets no turn until
 * finality settles the heights; the outcome on `replacementPaused` tells that from a store that
 * was only unreachable.
 */
export async function heldPauseStep({ blocker, pending, obtainable, polls, log = () => {} }) {
  if (!blocker) return null;
  if (pending.hashOf(blocker.block) !== blocker.hash) {
    log({ event: 'held-replay-pause-ended', ...blocker, reason: 'the held block is no longer pending as it was' });
    return null;
  }
  const got = await obtainable(blocker.tx);
  if (got.obtainable) {
    pending.preferFirst(blocker.tx);
    log({ event: 'held-replay-resumed', ...blocker, outcome: got.outcome,
          consequence: 'its body is back; it is replayed first in its group' });
    return null;
  }
  pending.pause({ ...blocker, outcome: got.outcome, forPolls: polls - blocker.sincePoll });
  return blocker;
}

export function windowBlockCandidates({ knownBlocks, n, head, full, seen, opened = false }) {
  if (!head || headerAnswerProblem(n, head)) return [];
  if (isEmptyBlock(head)) return [];
  if (transactionsAnswerProblem(n, head, full)) return [];
  const rec = knownBlocks.get(n);
  if (rec && rec.hash !== head.hash && !opened) return [];
  return windowCandidates(n, full, seen);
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
  + 'window when this follower first saw it', blockHash = undefined) {
  const why = refuseBodyNotSoughtFromStore({ blockNumber: n, observedAs, where });
  return {
    txHash: eff.txHash, blockNumber: n, txIndexInBlock: i,
    ...(blockHash === undefined ? {} : { blockHash }),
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
  // The canonical bodies this walk fetched for the blocks it replaced, so the re-inclusion pass
  // never fetches one of them again (a failed second fetch left a transaction the walk had just
  // placed in that block's list with no row, and the site's pack stopped there).
  const fetchedThisPass = new Map();
  for (let n = snap.finalityCheckedTo + 1; n <= finalized; n++) {
    const at = byNumber.get(n);
    if (at === undefined) { snap.finalityCheckedTo = n; continue; }   // the backfill records it
    const head = await getBlock(n, false);
    // Only an answer FOR block n (lib/block-answer.mjs); anything else is asked again next tick.
    if (headerAnswerProblem(n, head)) { report.stoppedAt = n; break; }
    report.checked++;
    if (head.hash === snap.blocks[at].hash) {
      // THE RECORDED BLOCK IS FINAL. Its rows must be FROM it (a row is from its block): one naming another block's hash
      // was replayed on another block at this height and is replaced by a late row; one from before
      // rows named a hash is adopted by name, or replaced when it was observed before this block
      // existed (`preFieldRowHolds`). Never a silent match.
      rowsFromFinalBlock(snap, n, snap.blocks[at], { seen, log, report });
      snap.finalityCheckedTo = n; continue;
    }

    // REPLACED. The canonical block, and its rows re-decided.
    // A replacement is recorded only from a transaction list for THIS block that is consistent with
    // its header (lib/block-answer.mjs): never an empty list for a block that used gas, and never a
    // list for another block. Otherwise nothing is replaced or dropped, and it is asked again.
    const full = isEmptyBlock(head) ? null : await getBlock(n, true);
    if (!isEmptyBlock(head) && transactionsAnswerProblem(n, head, full)) { report.stoppedAt = n; break; }
    fetchedThisPass.set(n, full ?? { body: { txEffects: [] } });
    const row = blockRow(n, head);
    const effects = full?.body?.txEffects ?? [];
    const canonical = new Set(effects.map((e) => e.txHash));
    for (const e of effects) row.transactions.push(e.txHash);
    const orphan = snap.blocks[at];
    // THE BLOCK IT REPLACES, named on the one installed (S5-BLOCK-REPLACES): the archive takes
    // another block at a height it holds only under this name, and a rebuild from the archive
    // picks, per height, the block no other replaces.
    row.replaces = orphan.hash;
    snap.blocks[at] = row;
    const kept = [];
    const indexIn = new Map(effects.map((e, i) => [e.txHash, i]));
    const otherBlock = new Set();
    for (const t of snap.transactions) {
      if (t.blockNumber === n && !canonical.has(t.txHash)) {
        report.droppedRows.push({ txHash: t.txHash, outcome: t.outcome });
        seen.delete(t.txHash);
        continue;
      }
      // A row is from its block: the canonical block lists it, but this row's replay ran on the block it REPLACES (a row
      // from before rows named a hash cannot say which, and this height was replaced), or at another
      // index. Kept, it would publish a trace of another block's state.
      if (t.blockNumber === n && (t.blockHash !== head.hash || indexIn.get(t.txHash) !== t.txIndexInBlock)) {
        report.droppedRows.push({ txHash: t.txHash, outcome: t.outcome, why: 'other-block' });
        seen.delete(t.txHash);
        otherBlock.add(t.txHash);
        // NOT adopted, even when it names no hash: at a replaced height the block the record held
        // when this row was written is the orphan, so the row is taken to be of the orphan.
        log({ event: 'row-replayed-on-another-block', chain: snap.provenance?.chain ?? null, tx: t.txHash, block: n,
              index: indexIn.get(t.txHash), rowHash: t.blockHash ?? null, hash: head.hash, redecide: 'store-unasked',
              consequence: 'this height was replaced; the row is of the block it replaced, and a late row says so, with no trace until re-decided' });
        continue;
      }
      kept.push(t);
    }
    snap.transactions = kept;
    for (const [i, eff] of effects.entries()) {
      if (seen.has(eff.txHash)) continue;
      snap.transactions.push(lateTxRow(n, i, eff, 'lib/finality.mjs reconcileFinalized',
        otherBlock.has(eff.txHash) ? REORGED_OBSERVED_AS : undefined, head.hash));
      seen.add(eff.txHash);
      report.addedRows++;
    }
    report.replaced.push({ number: n, was: orphan.hash, now: head.hash });
    log({ event: 'reorg-replaced', block: n, was: orphan.hash, now: head.hash,
          droppedRows: report.droppedRows.length });
    snap.finalityCheckedTo = n;
  }
  await rowReincluded(snap, report, { getBlock, seen, log, fetchedThisPass });
  return report;
}

/**
 * A row written before rows named their block's hash, at a height whose recorded block has
 * FINALIZED unreplaced: does it hold for that block? Only if its replay could have run on it, so
 * only if it was observed at or after the block's own timestamp (`capturedAt`, the moment the
 * follower took the candidate from its window; `observedAt` for a late row). A row observed BEFORE
 * the block existed was replayed on another block at this height. A row with neither time readable
 * is not adopted. This is a NAMED adoption (`blockHashAdopted`), never a silent match.
 * LIMIT: observed at or after the block's timestamp is NEEDED for the replay to have run on this
 * block, and does not PROVE it: a replay on an orphan at this height can also be later than the
 * canonical block's timestamp. Such a row is adopted, under its name, as the best the old row
 * allows; a row that names its hash never depends on this.
 */
export function preFieldRowHolds(row, block) {
  const observedMs = Date.parse(row.capturedAt ?? row.observedAt ?? '');
  if (!Number.isFinite(observedMs) || !Number.isFinite(block.timestamp)) return false;
  if (observedMs < block.timestamp * 1000) {
    return false;
  }
  return true;
}

/** The rows naming a FINAL, unreplaced recorded block `block` at height n (a row is from its block): each must be from
 *  it. Mutates `snap` and `seen`; adds to `report`. */
function rowsFromFinalBlock(snap, n, block, { seen, log, report }) {
  const indexIn = new Map((block.transactions ?? []).map((t, i) => [t, i]));
  const replace = [];
  for (const t of snap.transactions) {
    if (t.blockNumber !== n || !indexIn.has(t.txHash)) continue;
    const atIndex = t.txIndexInBlock === indexIn.get(t.txHash);
    if (t.blockHash === block.hash && atIndex) continue;
    // A row from before the hash field is adopted only AT ITS INDEX in this block, and only if it
    // was observed after the block existed.
    if (t.blockHash === undefined && atIndex && preFieldRowHolds(t, block)) {
      t.blockHash = block.hash;
      t.blockHashAdopted = 'at-finality';
      log({ event: 'row-block-hash-adopted', tx: t.txHash, block: n, hash: block.hash,
            consequence: 'a row from before rows named their block, observed after this final block existed' });
      continue;
    }
    replace.push(t);
  }
  if (!replace.length) return;
  const gone = new Set(replace);
  snap.transactions = snap.transactions.filter((t) => !gone.has(t));
  for (const t of replace) {
    // The block is final and below the window: it cannot be replayed again, so it gets the late
    // row the backfill writes, saying a reorg had moved it.
    const late = lateTxRow(n, indexIn.get(t.txHash), t, 'lib/finality.mjs reconcileFinalized (row from another block)',
      REORGED_OBSERVED_AS, block.hash);
    snap.transactions.push(late);
    seen.add(t.txHash);
    report.droppedRows.push({ txHash: t.txHash, outcome: t.outcome, why: 'other-block' });
    report.addedRows++;
    // Named so a later re-decision takes exactly these: chain, height, transaction. The late row is
    // `pruned` / `not-attempted` with no `storeOutcome`, so `ingest-range.mjs --redecide` selection
    // `store-unasked` (lib/redecided-set.mjs) replays it; until then it has no trace.
    log({ event: 'row-replayed-on-another-block', chain: snap.provenance?.chain ?? null, tx: t.txHash, block: n,
          index: indexIn.get(t.txHash), rowIndex: t.txIndexInBlock,
          why: t.blockHash === block.hash ? 'other-index' : t.blockHash === undefined ? 'no-hash' : 'other-block',
          rowHash: t.blockHash ?? null, hash: block.hash, redecide: 'store-unasked',
          consequence: 'its trace was of another block at this height; replaced by a late row that says so, with no trace until re-decided' });
  }
}

/**
 * Pass two: a transaction whose orphaned row was dropped (this call, or a call whose block
 * fetch failed) gets its row in the recorded block that now lists it. One no recorded block
 * lists stays forgotten; the backfill catches it when it records that block.
 */
async function rowReincluded(snap, report, { getBlock, seen, log, fetchedThisPass = new Map() }) {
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
  const bodies = new Map(fetchedThisPass);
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
    snap.transactions.push(lateTxRow(n, i, effects[i], 'lib/finality.mjs reconcileFinalized (re-included)', undefined, full.hash));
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
/** The same, for a candidate deferred because a state answer of its replay could not be proven
 *  (Chain-Data-Ingestion §4.9 limit 4: the second node had pruned the block, and the first node's
 *  answer carried no proof), and its block finalized before a replay of it could be proven. */
export const UNPROVABLE_OBSERVED_AS = 'it was in the replayable window when this follower saw it, '
  + 'and its block finalized before a replay of it could be checked: a state answer its replay needed '
  + 'could not be proven (the second node had pruned that block)';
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
  constructor() {
    this.byTx = new Map();                           // txHash -> blockNumber
    this.why = new Map();                            // txHash -> 'state-unprovable' (absent: bounded/moved)
  }
  get size() { return this.byTx.size; }
  has(txHash) { return this.byTx.has(txHash); }
  /** Defer the candidates a tick left (`runBoundedTick`'s `left`), or ones whose replay decided
   *  nothing; `why` 'state-unprovable' for a replay with a state answer that could not be proven,
   *  so a late row says that and not that a tick was bounded. The last deferral's reason holds. */
  defer(candidates, why) {
    for (const c of candidates) {
      this.byTx.set(c.txHash, c.blockNumber);
      if (why === 'state-unprovable') this.why.set(c.txHash, why); else this.why.delete(c.txHash);
    }
  }
  /** The candidates a tick reached are no longer deferred, whatever it decided for them. */
  reached(candidates) {
    for (const c of candidates) { this.byTx.delete(c.txHash); this.why.delete(c.txHash); }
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
    const why = this.why.get(txHash);
    this.byTx.delete(txHash);
    this.why.delete(txHash);
    return why === 'state-unprovable' ? UNPROVABLE_OBSERVED_AS : DEFERRED_OBSERVED_AS;
  }
  /**
   * A candidate the node no longer lists at its height is no longer deferred there: a replay that
   * ran on a block a reorg replaced (`replay-block-moved`) is deferred at the height it had, and
   * when the new block there does not list it, nothing would reach it again before finality and
   * the record would stay below that height. `listed`: the transactions a FIT answer for block
   * `n` lists (null for an unfit answer, which releases nothing). Returns the released.
   */
  notListed(n, listed) {
    if (listed === null) return [];
    const out = [];
    for (const [t, at] of [...this.byTx]) if (at === n && !listed.has(t)) { this.byTx.delete(t); this.why.delete(t); out.push(t); }
    return out;
  }
  /** Forget what can no longer matter: a candidate with a row, or one at or below `recordedTo`. */
  prune(seen, recordedTo) {
    for (const [t, n] of [...this.byTx]) if (seen.has(t) || n <= recordedTo) { this.byTx.delete(t); this.why.delete(t); }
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
          : indexIn.get(t.txHash) !== t.txIndexInBlock ? 'other-index'
          // A row is from its block: a row that names the hash of ANOTHER block at this height was replayed on it. A row
          // from before rows named a hash is left to the finality re-check (rowsFromFinalBlock).
          : t.blockHash !== undefined && t.blockHash !== head.hash ? 'other-block' : null;
        if (why) {
          droppedRows.push({ txHash: t.txHash, blockNumber: n, why });
          log({ event: 'record-row-dropped', tx: t.txHash, block: n, why, outcome: t.outcome,
                consequence: why === 'not-listed' ? 'the recorded block does not list it; the block that does gives it a row'
                  : why === 'other-index' ? 'the recorded block lists it at another index; it is placed again there'
                  : 'its row was replayed on another block at this height; it is placed again in the recorded one' });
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
            deferred?.rowObservedAs(eff.txHash) ?? (reorged.has(eff.txHash) ? REORGED_OBSERVED_AS : undefined), head.hash);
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

/**
 * A REORG OF A HEIGHT THE RECORD ALREADY HOLDS, STILL ABOVE FINALITY. The window reads every block
 * above the finalized tip; when the record holds block n with another hash than the node's answer,
 * the record's n was replaced. Returns `{ n, was, now, row }` (`row`: the record row of the node's
 * block, with its transaction list), or null: n not recorded, the same block, or answers that are
 * not for block n (lib/block-answer.mjs), which are asked again next poll.
 */
export function recordedReplacement(knownBlocks, n, head, full) {
  const rec = knownBlocks.get(n);
  if (!rec) return null;
  if (headerAnswerProblem(n, head)) return null;
  if (head.hash === rec.hash) return null;
  if (!isEmptyBlock(head) && transactionsAnswerProblem(n, head, full)) return null;
  const row = blockRow(n, head);
  for (const e of (isEmptyBlock(head) ? [] : full.body.txEffects)) row.transactions.push(e.txHash);
  return { n, was: rec.hash, now: head.hash, row };
}

/**
 * THE REPLACED BLOCKS OF ONE POLL, SWAPPED IN PLACE ONLY WHEN COMPLETE. The record's head never
 * moves back (the site refuses a lower head), so a replaced block is swapped at its height. Until
 * every transaction it lists has a row from it, the new block's rows are HELD here, the old block
 * and its rows stay as recorded, and the follower does not save; the replaced blocks' candidates go
 * first in the tick, so they complete together. Then every pending block is installed at once (all
 * or none: a fork of two heights must not leave a broken link): the new block at its height, the
 * rows naming it that are not from it dropped, the held rows added, each swap logged. A tick that
 * ends first drops the held rows (logged) and the next poll finds the same replacement.
 */
export class PendingReplacements {
  constructor() { this.byBlock = new Map(); }        // n -> { n, was, now, row, listed, rows }
  get size() { return this.byBlock.size; }
  has(n) { return this.byBlock.has(n); }
  /** Open a replacement. A transaction the new block lists whose row is not from it (this height,
   *  this hash, this index) is unseen, so the window offers it again. */
  open(rep, { snap, seen }) {
    if (this.byBlock.has(rep.n)) return;
    const listed = new Map(rep.row.transactions.map((t, i) => [t, i]));
    const unseen = new Set();
    for (const t of snap.transactions) {
      if (listed.has(t.txHash) && !(t.blockNumber === rep.n && t.blockHash === rep.now
          && t.txIndexInBlock === listed.get(t.txHash))) { seen.delete(t.txHash); unseen.add(t.txHash); }
    }
    this.byBlock.set(rep.n, { ...rep, listed, rows: [], unseen });
    this.snap = snap;
  }
  /** The candidates of the pending blocks first (lowest block first, in index order), then the rest
   *  in the order given. */
  orderFirst(candidates) {
    // A swap that would not link (`refused`), or one paused because a candidate of it ended
    // without a row (`paused`), is not replayed toward: its candidates wait, so no replay is spent
    // on rows that would be dropped, and the rest of the window goes on.
    if (this.refused || this.paused) return candidates.filter((c) => !this.byBlock.has(c.blockNumber));
    const firstTx = this.firstTx;
    const first = candidates.filter((c) => this.byBlock.has(c.blockNumber))
      .sort((a, b) => (b.txHash === firstTx) - (a.txHash === firstTx)
        || a.blockNumber - b.blockNumber || a.txIndexInBlock - b.txIndexInBlock);
    return [...first, ...candidates.filter((c) => !this.byBlock.has(c.blockNumber))];
  }
  /** A held group whose replay cannot complete this poll (a candidate of it ended without a row and
   *  its body is still not to be had): none of the pending blocks' candidates gets a turn, the rest
   *  of the window does. `why` is shown on the poll event. A body that never comes back keeps the
   *  pending set paused until finality settles its heights (`heldPauseStep`). */
  pause(why) { this.paused = why; }
  /** The candidate that held the group back last time, now replayable: it goes first in the group,
   *  so a group that still cannot complete is found out by one replay, not by all of them. */
  preferFirst(txHash) { this.firstTx = txHash; }
  /** The pending heights, lowest first. */
  blocks() { return [...this.byBlock.keys()].sort((x, y) => x - y); }
  /** The block hash of pending height n, or undefined. */
  hashOf(n) { return this.byBlock.get(n)?.now; }
  /** The hash of every pending block: what a drop of the held replays removes from `.held/`. */
  heldHashes() { return [...this.byBlock.values()].map((p) => p.now); }
  takesRow(row) { return this.byBlock.has(row.blockNumber); }
  /** A held row, and the `captures` entry of its replay, which joins the record only with it. */
  addRow(row, capture = null) {
    const p = this.byBlock.get(row.blockNumber);
    p.rows.push(row);
    if (capture) (p.captures ??= []).push(capture);
  }
  /** Install every pending block when every one is complete; otherwise nothing. */
  installComplete(snap, { seen, knownBlocks, log = () => {}, quietRefusal = false }) {
    if (!this.byBlock.size) return null;
    // Every pending block must be a block the record holds; otherwise its held rows have no place.
    if ([...this.byBlock.keys()].some((n) => !snap.blocks.some((b) => b.number === n))) return null;
    const fromIt = (p, tx, i) => p.rows.some((r) => r.txHash === tx && r.txIndexInBlock === i)
      || snap.transactions.some((t) => t.txHash === tx && t.blockNumber === p.n && t.blockHash === p.now && t.txIndexInBlock === i);
    // THE RESULT MUST BE ONE CHAIN. Every recorded height from just below the lowest pending block
    // up to the record's head, with the pending blocks in place, must link to the one below it. A
    // recorded block above the node's tip, one the window could not read, or a reorg between the
    // window's reads leaves an old block beside new ones: then nothing is installed (logged once),
    // and the old blocks stay as recorded.
    const low = Math.min(...this.byBlock.keys());
    const chainAfter = snap.blocks.filter((b) => b.number >= low - 1).map((b) => this.byBlock.get(b.number)?.row ?? b)
      .sort((a, b) => a.number - b.number);
    const breakAt = chainAfter.find((b, i) => i > 0 && chainAfter[i - 1].number === b.number - 1
      && b.parentArchiveRoot !== chainAfter[i - 1].archiveRoot);
    this.refused = breakAt ? { blocks: [...this.byBlock.keys()].sort((a, b) => a - b), brokenAt: breakAt.number } : null;
    if (breakAt) {
      // Logged when the hold begins; while it lasts it is on every poll event (trackHeldReplacement).
      if (!this.brokenLogged && !quietRefusal) log({ event: 'window-reorg-not-installed', blocks: [...this.byBlock.keys()].sort((a, b) => a - b),
        brokenAt: breakAt.number, consequence: 'with the replaced blocks in place the record would not link at this height; the old blocks stay recorded' });
      this.brokenLogged = true;
      return null;
    }
    const complete = [...this.byBlock.values()].every((p) => [...p.listed].every(([tx, i]) => fromIt(p, tx, i)));
    if (!complete) return null;
    const report = [];
    for (const p of [...this.byBlock.values()].sort((a, b) => a.n - b.n)) {
      const at = snap.blocks.findIndex((b) => b.number === p.n);
      if (at < 0) continue;
      // the block it replaces, named on the one installed (S5-BLOCK-REPLACES; see reconcileFinalized)
      p.row.replaces = snap.blocks[at].hash;
      snap.blocks[at] = p.row;
      knownBlocks.set(p.n, p.row);
      const held = new Set(p.rows.map((r) => r.txHash));
      const keep = (t) => !held.has(t.txHash) && !(t.blockNumber === p.n
        && !(p.listed.get(t.txHash) === t.txIndexInBlock && t.blockHash === p.now));
      const dropped = snap.transactions.filter((t) => !keep(t));
      snap.transactions = snap.transactions.filter(keep);
      for (const t of dropped) if (!held.has(t.txHash)) seen.delete(t.txHash);
      snap.transactions.push(...p.rows);
      for (const r of p.rows) seen.add(r.txHash);
      if (p.captures?.length) (snap.captures ??= []).push(...p.captures);
      log({ event: 'window-reorg-replaced', block: p.n, was: p.was, now: p.now,
            droppedRows: dropped.length, addedRows: p.rows.length,
            consequence: 'the recorded block was replaced above finality; swapped at its height with its rows' });
      report.push({ number: p.n, was: p.was, now: p.now, droppedRows: dropped.length, addedRows: p.rows.length, rows: p.rows });
    }
    this.byBlock.clear();
    return report;
  }
  /** At the end of a tick: drop what is still held (its transactions unseen), and forget the
   *  replacements; the next poll finds them again. */
  /** Returns the held rows it dropped (their files are lib/held-containers.mjs `discardHeld`'s). */
  discardIncomplete({ seen, log = () => {} }) {
    const dropped = [];
    // `seen` is put back as the rows say: a transaction that still has a row is seen, one whose
    // only row was held is not (the next poll offers it again).
    const hasRow = new Set((this.snap?.transactions ?? []).map((t) => t.txHash));
    for (const p of this.byBlock.values()) {
      for (const tx of new Set([...p.unseen, ...p.rows.map((r) => r.txHash)])) {
        if (hasRow.has(tx)) seen.add(tx); else seen.delete(tx);
      }
      dropped.push(...p.rows);
      log({ event: 'window-reorg-held-rows-dropped', block: p.n, rows: p.rows.length,
            consequence: 'the tick ended before the replaced block was complete; the record keeps the old block for now' });
    }
    this.byBlock.clear();
    this.brokenLogged = false;
    return dropped;
  }
}

/** A held replacement lasting this many blocks is logged as long (and again each time as many more pass). */
export const HELD_LONG_BLOCKS = 40;

/**
 * ACROSS POLLS: a replacement the record cannot take yet (`PendingReplacements#refused`, its
 * swap would not link) ends by itself, when the node's tip passes the record's head so the whole
 * fork is read, or when the heights finalize and the finality re-check replaces them. Until then
 * it is on every `poll` event (`replacementHeld`), and logged as long once it has lasted
 * HELD_LONG_BLOCKS blocks. Returns the state for the next poll (null when nothing is held).
 */
/**
 * A REPLACEMENT OPEN BUT NOT YET COMPLETE (its replays have not all given rows), shown as a hold that
 * would not link is shown: on every `poll` event, and as `window-reorg-held-long` per 40 blocks. A
 * fork whose replays need longer than one run's deadline stays here run after run, until it
 * completes or finality replaces the block (lib/finality.mjs `reconcileFinalized`, whose late rows
 * the re-decision `store-unasked` picks). `forBlocks` counts from the lowest replaced HEIGHT, so it
 * survives a restart; it is an upper bound on how long the hold has lasted. `pending`: the poll's
 * PendingReplacements after the early install, or null. Returns the state for the next poll.
 */
export function trackOpenReplacement(prev, pending, tip, log = () => {}) {
  const blocks = pending ? pending.blocks() : [];
  if (!blocks.length) {
    if (prev) log({ event: 'window-reorg-open-ended', blocks: prev.blocks, forBlocks: prev.forBlocks,
                    consequence: 'the replacement completed, or finality settled the heights' });
    return null;
  }
  const same = prev && JSON.stringify(prev.blocks) === JSON.stringify(blocks);
  const s = { blocks, forBlocks: Math.max(0, tip - blocks[0]), longLogged: same ? prev.longLogged : 0 };
  const step = Math.floor(s.forBlocks / HELD_LONG_BLOCKS);
  if (step > s.longLogged) {
    log({ event: 'window-reorg-held-long', kind: 'not-completed', blocks: s.blocks, forBlocks: s.forBlocks,
          consequence: 'a replaced block above finality has not completed its replays this many blocks above its height; the old block stays recorded until it does or finality replaces it' });
    s.longLogged = step;
  }
  return s;
}

export function trackHeldReplacement(prev, refused, tip, log = () => {}) {
  if (!refused) {
    if (prev) log({ event: 'window-reorg-held-ended', blocks: prev.blocks, forBlocks: tip - prev.sinceTip,
                    consequence: 'the replacement the record could not take is gone or taken' });
    return null;
  }
  // Another set of blocks held is another hold; a tip that moved down does not count backwards.
  const same = prev && JSON.stringify(prev.blocks) === JSON.stringify(refused.blocks);
  const s = { blocks: refused.blocks, brokenAt: refused.brokenAt, sinceTip: same ? prev.sinceTip : tip,
              longLogged: same ? prev.longLogged : 0 };
  s.forBlocks = Math.max(0, tip - s.sinceTip);
  const step = Math.floor(s.forBlocks / HELD_LONG_BLOCKS);
  if (step > s.longLogged) {
    log({ event: 'window-reorg-held-long', blocks: s.blocks, brokenAt: s.brokenAt, forBlocks: s.forBlocks,
          consequence: 'a replaced block above finality has not linked for this many blocks; the old block stays published' });
    s.longLogged = step;
  }
  return s;
}
