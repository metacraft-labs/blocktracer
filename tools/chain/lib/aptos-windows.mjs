// aptos-windows.mjs — how Aptos mainnet's five yield windows are chosen, as a rule that is
// written down before any window is read, and the counts taken over a window once chosen.
//
// The yield method (`tools/chain/yield-method.json`, rule `Y-WHOLE-WINDOWS`) asks for five
// whole windows at depths spanning the chain's history and refuses a window chosen for what
// is in it. A window picked by looking at its transactions measures the picker. So the
// rule here is a function of two numbers only — the timestamp of the chain's first block
// and the timestamp of the head at pinning — and of constants fixed in this file. Nothing
// a window contains can move where it is.
//
// ── THE RULE ──────────────────────────────────────────────────────────────────────────
//
//   T₀ = the timestamp of block 1 (block 0 is genesis, whose timestamp is 0), and
//   T_H = the ledger timestamp of the head the windows are pinned against.
//
//   Four windows at FRACTIONS of the chain's elapsed time, T₀ + f · (T_H − T₀) for
//   f ∈ {0.02, 0.25, 0.5, 0.75}, and one RECENT window at T_H − 1 day. Each window starts
//   at the FIRST block whose timestamp is at or after its target and runs for
//   BLOCKS_PER_WINDOW consecutive blocks.
//
// Why these constants, each fixed before a window was enumerated:
//
//   * 0.02 of the chain's age is about a month after launch (October 2022), so one
//     window precedes 2023 for as long as the chain is younger than about fifty years.
//   * 0.25, 0.5 and 0.75 spread three windows evenly over the rest of the history; each
//     is far older than the public fullnode's pruning window (about 150M versions, under
//     eleven days in December 2026), so only an archive can serve them.
//   * One day back keeps the recent window inside the public fullnode's retention, so the
//     same window can be read from the public node and from the archive.
//   * BLOCKS_PER_WINDOW is 10, chosen from the ledger-wide mean alone (8,557,695,418
//     versions over 1,261,156,502 blocks on 2026-12-18, about 6.8 per block, of which two
//     are the block's own metadata and checkpoint transactions), so a window holds
//     roughly fifty user transactions: the cost of a Sui window of two checkpoints,
//     where every transaction is replayed with a trace.
//
// Times are by BLOCK TIMESTAMP, never by version or height arithmetic, because Aptos's
// throughput changed by more than an order of magnitude over its history: a fraction of
// the height is a different date from the same fraction of the time.

/** The fractions of the chain's elapsed time at which four windows start. */
export const FRACTIONS = Object.freeze([0.02, 0.25, 0.5, 0.75]);

/** The age, in seconds before the head, at which the recent window starts. */
export const RECENT_AGE_SECONDS = 86_400;

/** Consecutive blocks per window. */
export const BLOCKS_PER_WINDOW = 10;

/**
 * The five target timestamps, in microseconds, oldest first: the four fractions, then the
 * recent age. Integer microseconds (floored), so a recomputation from the recorded inputs is
 * exact.
 */
export function targetTimesUs(genesisUs, headUs) {
  if (!Number.isSafeInteger(genesisUs) || !Number.isSafeInteger(headUs) || !(headUs > genesisUs)) {
    throw new Error(`targets need integer timestamps with head ${headUs} after genesis ${genesisUs}`);
  }
  const span = headUs - genesisUs;
  const out = FRACTIONS.map((f) => ({ name: `f${f}`, targetUs: genesisUs + Math.floor(f * span) }));
  out.push({ name: `head-${RECENT_AGE_SECONDS}s`, targetUs: headUs - RECENT_AGE_SECONDS * 1_000_000 });
  for (let i = 1; i < out.length; i++) {
    if (!(out[i].targetUs > out[i - 1].targetUs)) {
      throw new Error(`target ${out[i].name} is not after ${out[i - 1].name}: the chain is too young `
        + `for the recent window to follow the last fraction`);
    }
  }
  return out;
}

/**
 * The first block whose timestamp is at or after `targetUs`, between two known headers `lo`
 * and `hi` (`{ height, timestampUs }`) with lo.timestampUs < targetUs ≤ hi.timestampUs.
 * Interpolation with a bisection step whenever an interval failed to halve, so a change in
 * block rate cannot stall it. Returns the block and its predecessor, which bracket the
 * target: the evidence that no earlier block qualifies. Bounded: throws after `maxSteps`
 * header reads rather than returning a block that is not the first.
 */
export async function firstBlockAtOrAfter(getHeader, lo, hi, targetUs, maxSteps = 64) {
  if (!(lo.timestampUs < targetUs && targetUs <= hi.timestampUs)) {
    throw new Error(`target ${targetUs} is not in (${lo.timestampUs}, ${hi.timestampUs}]`);
  }
  let bisectNext = false;
  for (let steps = 0; ; steps++) {
    if (hi.height - lo.height <= 1) return { block: hi, predecessor: lo, reads: steps };
    if (steps >= maxSteps) {
      throw new Error(`no first block at or after ${targetUs} after ${maxSteps} reads`);
    }
    const span = hi.height - lo.height;
    let h = bisectNext
      ? lo.height + Math.floor(span / 2)
      : lo.height + Math.round(((targetUs - lo.timestampUs) / (hi.timestampUs - lo.timestampUs)) * span);
    h = Math.min(hi.height - 1, Math.max(lo.height + 1, h));
    const b = await getHeader(h);
    if (b.timestampUs < targetUs) lo = b; else hi = b;
    bisectNext = hi.height - lo.height > span / 2;
  }
}

/**
 * Is `start` the first block at or after `targetUs`, by the two headers that bracket it?
 * The check a committed pin is held to without the network.
 */
export const bracketsTarget = (predecessor, start, targetUs) =>
  predecessor.height + 1 === start.height
  && predecessor.timestampUs < targetUs && targetUs <= start.timestampUs;

/** The window `[start, start + BLOCKS_PER_WINDOW − 1]` for a starting height. */
export const windowFrom = (start, blocks = BLOCKS_PER_WINDOW) => [start, start + blocks - 1];

/**
 * The transaction types the protocol itself writes. Every one is listed in a block's
 * `systemTransactions` and never becomes a row (S5-SYSTEM-TRANSACTIONS); only a user
 * transaction is replayed.
 */
export const SYSTEM_TRANSACTION_TYPES = Object.freeze([
  'block_metadata_transaction', 'block_epilogue_transaction', 'genesis_transaction',
  'state_checkpoint_transaction', 'validator_transaction',
]);

/** `user`, `system`, or `other` — a type neither list names, counted rather than dropped. */
export function transactionClass(tx) {
  if (tx?.type === 'user_transaction') return 'user';
  if (SYSTEM_TRANSACTION_TYPES.includes(tx?.type)) return 'system';
  return 'other';
}

/**
 * The module a user transaction's ENTRY FUNCTION is in, as `address::module`, or null for a
 * payload that names none (a script). A multisig payload is read through to the entry
 * function it carries. This is the entry module only: the modules the transaction goes on
 * to call are known only from a trace.
 */
export function entryModuleOf(tx) {
  let p = tx?.payload;
  if (p?.type === 'multisig_payload') p = p.transaction_payload ?? null;
  if (p?.type !== 'entry_function_payload' || typeof p.function !== 'string') return null;
  const parts = p.function.split('::');
  if (parts.length !== 3 || parts.some((s) => s.length === 0)) return null;
  return `${parts[0].toLowerCase()}::${parts[1]}`;
}

/** The payload kind of a user transaction, as the REST API names it, for the census. */
export const payloadKindOf = (tx) => tx?.payload?.type ?? 'none';

/**
 * The census of one window's blocks: the transaction count by class and by type, the user
 * transactions' payload kinds, and the distinct entry modules. The denominator is every
 * transaction of every block, enumerated, and it must equal the blocks' own version spans.
 */
export function windowCensus(blocks) {
  const byClass = { user: 0, system: 0, other: 0 };
  const byType = {};
  const payloadKinds = {};
  const modules = new Map();
  let spanned = 0;
  for (const b of blocks) {
    spanned += Number(BigInt(b.last_version) - BigInt(b.first_version) + 1n);
    for (const tx of b.transactions) {
      byClass[transactionClass(tx)]++;
      byType[tx.type] = (byType[tx.type] ?? 0) + 1;
      if (transactionClass(tx) !== 'user') continue;
      const k = payloadKindOf(tx);
      payloadKinds[k] = (payloadKinds[k] ?? 0) + 1;
      const m = entryModuleOf(tx);
      if (m !== null) modules.set(m, (modules.get(m) ?? 0) + 1);
    }
  }
  const transactions = byClass.user + byClass.system + byClass.other;
  if (transactions !== spanned) {
    throw new Error(`the blocks span ${spanned} versions and hold ${transactions} transactions`);
  }
  const sorted = Object.fromEntries([...modules].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return {
    blocks: blocks.length,
    firstVersion: blocks.length ? String(blocks[0].first_version) : null,
    lastVersion: blocks.length ? String(blocks.at(-1).last_version) : null,
    transactions, ...byClass, byType, payloadKinds,
    distinctEntryModules: modules.size, entryModules: sorted,
  };
}
