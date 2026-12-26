// lib/block-answer.mjs — whether a node's answer for block `n` may be recorded as block `n`.
//
// Every path that records a block (the follower's backfill and its finality re-check, the history
// and block backfills, the capture and the range ingest) asks the node twice: once for the header
// (`node_getBlock(n)`) and, for a block that used gas, once for its transactions
// (`node_getBlock(n, { includeTransactions: true })`). It records the block only when both answers
// are for block `n` and agree with each other, and when the transaction list is consistent with the
// header:
//
//   * the header answer is an object with a header, `globalVariables.blockNumber` equal to `n`,
//     and a hash;
//   * the transaction answer has the same block number and the SAME hash as the header answer;
//   * its `body.txEffects` is a list, each entry naming a txHash;
//   * a header that used gas (`totalManaUsed` non-zero) has at least one transaction: an empty
//     list for a non-empty block is a failed read, never an empty block;
//   * when the header states `totalFees`, the entries' `transactionFee`s sum to it exactly: a list
//     that is too short (or too long) but not empty is a failed read too. A header without
//     `totalFees` is not checked this way.
//
// Each function returns null when the answer may be recorded, or a sentence naming what is wrong.

import { redactNodeRefs } from './redact-node-refs.mjs';

// A NODE'S OWN WORDS CAN NAME IT: a fetch fault (`connect ECONNREFUSED 10.0.0.5:8545`) or a
// JSON-RPC error carrying its URL. Every sentence below is STORED (`snap.recordGap.error`, the
// `record-gap` event, a backfill's `stoppedAt`), and a snapshot is published, so it is redacted
// (lib/redact-node-refs.mjs, Chain-Data-Ingestion §4.9) before it is cut to length: a cut first
// could leave half a host that no pattern recognises any more. Two details make that hold:
//   * a node's message is not otherwise bounded, so at most REDACT_CAP characters are redacted, and
//     that cut drops the token it lands in (a cut inside `10.9.8.7` would leave `10.9.8.`);
//   * a character outside printable ASCII becomes `-`, a host-label character, before redaction,
//     so `nöde-01:8545` is still one host (`n-de-01:8545`) and not `n?` beside a shorter one.
// AND A REASON IS NEVER EMPTY: the callers read '' as "no problem", so an error that came to nothing
// would be ACCEPTED as an answer. A single token longer than the cap keeps its hard cut (a URL or a
// host is still recognised from its start), and whatever is left empty is named as unreadable.
const REDACT_CAP = 2000;
const bounded = (t) => {
  if (t.length <= REDACT_CAP) return t;
  const atToken = t.slice(0, REDACT_CAP).replace(/\S*$/, '');
  return atToken.trim() ? atToken : t.slice(0, REDACT_CAP);
};
const plain = (s) => redactNodeRefs(bounded(String(s)).replace(/[^\x20-\x7e]/g, '-')).slice(0, 200).trim()
  || 'an unreadable node error';

/** True when a header's `totalManaUsed` says the block carries no transaction. */
export const usedNoGas = (head) => /^0x0*$|^0$/.test(String(head?.header?.totalManaUsed ?? ''));

/** Why the HEADER answer `head` may not be recorded as block `n`, or null. */
export function headerAnswerProblem(n, head) {
  if (!head || typeof head !== 'object') return 'no answer';
  if (head.__err) return plain(head.__err);
  const gv = head.header?.globalVariables;
  if (!gv) return 'an answer without a header';
  if (head.header.totalManaUsed === undefined || head.header.totalManaUsed === null) return 'a header without totalManaUsed';
  if (Number(gv.blockNumber) !== n) return `an answer for block ${plain(gv.blockNumber)}, not ${n}`;
  if (typeof head.hash !== 'string' || !head.hash) return 'an answer without a block hash';
  return null;
}

/** Why the TRANSACTION answer `full` may not be recorded for block `n`, whose header answer was
 *  `head` (already accepted by `headerAnswerProblem`), or null. */
export function transactionsAnswerProblem(n, head, full) {
  if (!full || typeof full !== 'object') return 'no answer';
  if (full.__err) return plain(full.__err);
  const bn = full.header?.globalVariables?.blockNumber;
  if (Number(bn) !== n) return `a transaction list for block ${plain(bn)}, not ${n}`;
  if (full.hash !== head.hash) return `a transaction list for block hash ${plain(full.hash)}, not ${plain(head.hash)}`;
  const effects = full.body?.txEffects;
  if (!Array.isArray(effects)) return 'an answer without a transaction list';
  if (effects.some((e) => typeof e?.txHash !== 'string' || !e.txHash)) return 'a transaction list entry without a txHash';
  if (!usedNoGas(head) && effects.length === 0) {
    return `a block that used gas (totalManaUsed ${plain(head.header.totalManaUsed)}) answered with no transaction`;
  }
  // TOO SHORT, BUT NOT EMPTY. The header states the block's totalFees, the sum of its
  // transactions' fees, so a list that misses a transaction (or carries one too many) does not
  // sum to it. Checked whenever the header states totalFees; then an entry that states no
  // readable fee leaves the list uncheckable, and it is refused for that.
  const stated = head.header.totalFees;
  if (stated !== undefined && stated !== null) {
    const total = bigOf(stated);
    if (total === null) return `a header whose totalFees ${plain(stated)} is not a number`;
    let sum = 0n;
    for (const e of effects) {
      const f = bigOf(e.transactionFee);
      if (f === null) return 'a transaction list entry without a readable transactionFee, so the list cannot be checked against the header\'s totalFees';
      sum += f;
    }
    if (sum !== total) {
      return `a transaction list of ${effects.length} whose fees sum to ${sum}, not the header's totalFees ${total}: a transaction is missing or extra`;
    }
  }
  return null;
}

/** A fee as a BigInt (hex or decimal, never negative), or null when it is not one. */
function bigOf(x) {
  if (typeof x !== 'string' && typeof x !== 'number' && typeof x !== 'bigint') return null;
  const s = String(x).trim();
  if (!/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(s)) return null;
  return BigInt(s);
}
