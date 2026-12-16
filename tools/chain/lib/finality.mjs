// lib/finality.mjs — the follower's block record, and re-checking it at finality.
//
// The follower records blocks up to the proposed TIP (it has to: bodies prune at finality,
// and the site publishes to the tip, D9). A block above finality can be replaced by a reorg,
// or by the prune of an unproven epoch, and the follower used to keep the replaced block and
// its rows for good: on 2026-12-16 the production snapshots held 19 such heights on testnet
// and 247 on mainnet, in runs up to 33 blocks deep (codetracer-pm issue
// 2026-12-16-blocktracer-follower-keeps-blocks-a-reorg-replaced.md).
//
// `reconcileFinalized` closes it. Once per tick it walks the heights that have FINALIZED
// since the last check and compares each recorded block's hash with the node's. A block the
// node no longer has at that height is replaced by the canonical one, and its rows are
// re-decided: a row whose transaction the canonical block does not hold is dropped (and
// forgotten, so the follower can catch the transaction again wherever it was re-included),
// and a canonical transaction without a row gets one, exactly as the backfill would write it.
//
// It never reaches below `snap.finalityCheckedTo`. A snapshot that predates this field starts
// checking at the finalized height it first sees; what it already holds below that is the
// opening's canonical re-fetch to repair (blocktracer #141), not a per-tick walk of history.

import { refuseNotFirstInBlock, refuseBodyNotSoughtFromStore } from './refusal.mjs';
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
 * The row the follower writes for a transaction it saw too late to replay: below the window,
 * or not first in its block. Recorded with the reason, never omitted.
 */
export function lateTxRow(n, i, eff, where) {
  const why = i !== 0
    ? refuseNotFirstInBlock({ blockNumber: n, txIndexInBlock: i, where })
    : refuseBodyNotSoughtFromStore({ blockNumber: n,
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
  const report = { checked: 0, replaced: [], droppedRows: [], addedRows: 0, stoppedAt: null };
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
  return report;
}
