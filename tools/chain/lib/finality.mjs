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
 * (Aztec-Live-Chain-Replay L6). Index > 0 was skipped as `not-first-in-block` until the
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
export function lateTxRow(n, i, eff, where) {
  const why = refuseBodyNotSoughtFromStore({ blockNumber: n,
    observedAs: 'it was already below the replayable window when this '
      + 'follower first saw it',
    where });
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
    if (!head || head.__err) { report.stoppedAt = n; break; }        // asked again next tick
    report.checked++;
    if (head.hash === snap.blocks[at].hash) { snap.finalityCheckedTo = n; continue; }

    // REPLACED. The canonical block, and its rows re-decided.
    const full = isEmptyBlock(head) ? null : await getBlock(n, true);
    if (!isEmptyBlock(head) && (!full || full.__err)) { report.stoppedAt = n; break; }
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
    if (!bodies.has(n)) bodies.set(n, await getBlock(n, true));
    const full = bodies.get(n);
    const effects = full?.body?.txEffects;
    const i = Array.isArray(effects) ? effects.findIndex((e) => e.txHash === t) : -1;
    if (!full || full.__err || i < 0) { pending.push(t); continue; }
    snap.transactions.push(lateTxRow(n, i, effects[i], 'lib/finality.mjs reconcileFinalized (re-included)'));
    seen.add(t);
    report.addedRows++;
    report.reincluded.push({ txHash: t, block: n });
    log({ event: 'reorg-reincluded', txHash: t, block: n });
  }
  report.reinclusionPending = pending;
  if (pending.length) snap.reinclusionPending = pending; else delete snap.reinclusionPending;
}
