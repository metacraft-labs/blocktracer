// lib/record-start.mjs — the follower record's RECORDED START, and the rules that keep it honest.
//
// The follower records blocks from a start block to its head. Below that start, the chain is
// covered only by sealed histories (Chain-Data-Ingestion §6.2 ⑤), and until those reach genesis
// the record does not cover it. So the record states its start, and what is known below it:
//
//   recordStart: {
//     block,        the first block the follower record holds; set ONCE
//     setAt,        when it was set
//     setFrom,      'cold-start' (the first block a new record held) or 'existing-record'
//                   (the lowest block a record held when the field was introduced)
//     history,      'uncovered' (history below `block` is not covered yet) or 'complete'
//     historyCompleteAt, historySets   when, and by which sealed histories, it was marked complete
//     lowered: [ { from, to, at, reason } ]   every explicit lowering, in order
//   }
//
// The rules:
//   * Set once, by the explicit, logged `--initialise-record-start N`, never by itself: a record
//     that lost the field, or was wiped, makes the follower stop and report. The flag is single
//     use: once the record states a start, a run that still carries it is refused
//     (`assertInitialiseFlagSpent`), so it cannot be left in a unit to restart a wiped record. Nothing changes it
//     silently: the follower refuses to save a record whose
//     `recordStart` differs from the one it loaded or set, except through the two explicit,
//     logged operations below.
//   * It is never raised. `lowerRecordStart` only lowers it, and only when the record already
//     holds every block from the new start up to the old one.
//   * `markHistoryComplete` marks the history below it complete, only when sealed histories hold
//     every block from genesis up to the start, linked as one chain to the start block. Once
//     complete, continuity is required from genesis.
//   * `history: 'uncovered'` is what a reader (the site, the re-verify's record) uses to say that
//     blocks below `block` are not covered yet, so their absence is never read as completeness.

import { redactNodeRefs } from './redact-node-refs.mjs';

/** The first block of an Aztec chain generation: a history covers heights from here (§6.2 ⑤). */
export const GENESIS_BLOCK = 1;

export class RecordStartRefused extends Error {
  constructor(msg) { super(msg); this.name = 'RecordStartRefused'; this.exitCode = 65; }
}

const isBlock = (n) => Number.isSafeInteger(n) && n >= GENESIS_BLOCK;
const isIso = (x) => typeof x === 'string' && Number.isFinite(Date.parse(x));
const plain = (s, max = 200) => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, max);

// THE LOWERING'S REASON IS PUBLISHED. It is stored in `recordStart.lowered`, which the site
// copies from the follower's record with the snapshot, and an operator's words can name a node
// (a host, an address, a URL). So it is redacted (lib/redact-node-refs.mjs, Chain-Data-Ingestion
// §4.9) as a node's own error text is (lib/block-answer.mjs): a character outside printable ASCII
// becomes `-`, a host-label character, first; at most REASON_REDACT_CAP characters are redacted,
// cut at a token; and only then is it cut to 200, so a cut cannot leave half a host behind.
const REASON_REDACT_CAP = 2000;
function redactedReason(s) {
  let t = String(s).replace(/[^\x20-\x7e]/g, '-');
  if (t.length > REASON_REDACT_CAP) {
    const atToken = t.slice(0, REASON_REDACT_CAP).replace(/\S*$/, '');
    t = atToken.trim() ? atToken : t.slice(0, REASON_REDACT_CAP);
  }
  return redactNodeRefs(t).slice(0, 200).trim();
}

/** The problems with a `recordStart` value, or [] when it is well formed. */
export function recordStartProblems(rs) {
  if (rs === null || typeof rs !== 'object' || Array.isArray(rs)) return ['recordStart is not an object'];
  const p = [];
  if (!isBlock(rs.block)) p.push(`recordStart.block is not a block number >= ${GENESIS_BLOCK}`);
  if (!isIso(rs.setAt)) p.push('recordStart.setAt is not a time');
  if (!['cold-start', 'existing-record'].includes(rs.setFrom)) p.push('recordStart.setFrom is not cold-start or existing-record');
  if (!['uncovered', 'complete'].includes(rs.history)) p.push('recordStart.history is not uncovered or complete');
  if (rs.history === 'complete' && (!isIso(rs.historyCompleteAt) || !Array.isArray(rs.historySets)
      || typeof rs.genesisArchiveRoot !== 'string' || !rs.genesisArchiveRoot)) {
    p.push('recordStart.history is complete without historyCompleteAt, historySets and genesisArchiveRoot');
  }
  if (!Array.isArray(rs.lowered) || rs.lowered.some((x) => !x || !isBlock(x.from) || !isBlock(x.to)
      || !(x.to < x.from) || !isIso(x.at) || typeof x.reason !== 'string' || !x.reason)) {
    p.push('recordStart.lowered is not a list of {from > to, at, reason}');
  }
  return p;
}

/** The block continuity must hold from: genesis once the history below is complete, else the start. */
export const continuityFrom = (rs) => (rs.history === 'complete' ? GENESIS_BLOCK : rs.block);

/**
 * INITIALISE `snap.recordStart`, explicitly (`--initialise-record-start N`), ONCE. Refused when the
 * record already states one, or when `n` is not the record's lowest block (`setFrom`
 * 'existing-record'), or, for a cold start (`setFrom` 'cold-start'), when the record does not
 * start at `n`. Nothing else sets it: a follower whose record lost the field, or whose record was
 * wiped, stops and reports (`requireRecordStart`) instead of setting it again.
 */
export function initialiseRecordStart(snap, n, { now = () => new Date(), setFrom = 'existing-record' } = {}) {
  if (snap.recordStart !== undefined) {
    throw new RecordStartRefused(`the record already states a recorded start (block ${plain(snap.recordStart?.block)}); `
      + 'it is initialised only once');
  }
  if (!isBlock(n)) throw new RecordStartRefused(`--initialise-record-start ${plain(n)} is not a block number >= ${GENESIS_BLOCK}`);
  if (!['cold-start', 'existing-record'].includes(setFrom)) throw new RecordStartRefused(`setFrom ${plain(setFrom)} is not cold-start or existing-record`);
  let low = Infinity;
  for (const b of snap.blocks ?? []) if (Number.isSafeInteger(b?.number) && b.number < low) low = b.number;
  if (low === Infinity) throw new RecordStartRefused(`the record holds no block yet, so its start cannot be set to ${n}`);
  if (low !== n) throw new RecordStartRefused(`the record's lowest block is ${low}, not ${n}`);
  snap.recordStart = { block: n, setAt: now().toISOString(), setFrom, history: 'uncovered', lowered: [] };
  return snap.recordStart;
}

/** Refuse a record that states no well-formed recorded start. */
export function requireRecordStart(snap) {
  if (snap.recordStart === undefined) {
    throw new RecordStartRefused('the record states no recorded start; it is never set again after a wipe or a '
      + 'deleted field, only once by --initialise-record-start N');
  }
  const p = recordStartProblems(snap.recordStart);
  if (p.length) throw new RecordStartRefused(`the record's recordStart is malformed: ${p.join('; ')}`);
  return snap.recordStart;
}

/**
 * `--initialise-record-start` IS SINGLE USE. Once the record states a start, a run that still
 * carries the flag is refused, whatever N it names: the operator removes the flag after its first
 * use. Left in the unit it would be harmless only until the record is wiped; then it would start
 * a NEW record from N by itself, and the floor catches that only when the start had been lowered
 * or the history completed. `initArg` is the flag's value, undefined when it is absent.
 */
export function assertInitialiseFlagSpent(snap, initArg) {
  if (initArg === undefined || snap.recordStart === undefined) return;
  throw new RecordStartRefused(`--initialise-record-start ${plain(initArg)} is single use, and this record's start was `
    + `set already (block ${plain(snap.recordStart?.block)}): remove the flag from the unit. Left in place, it would `
    + 'start a new record by itself if this one were wiped');
}

/** What `assertRecordStartKept` compares: the recorded start as last set or explicitly changed. */
export const keptRecordStart = (snap) => JSON.stringify(snap.recordStart ?? null);

/** Refuse a record whose `recordStart` changed other than through an explicit operation. */
export function assertRecordStartKept(snap, kept) {
  const now = keptRecordStart(snap);
  if (now !== kept) {
    throw new RecordStartRefused(`the record's recordStart changed without an explicit operation `
      + `(was ${plain(kept)}, now ${plain(now)}); it is set once, lowered only by --lower-record-start `
      + `and marked complete only by --mark-history-complete`);
  }
}

/**
 * LOWER the recorded start to `to`, explicitly. Refused unless `to` is below the current start
 * and at or above genesis, a reason is given, and the record already holds every block from `to`
 * up to the current start. Returns the entry appended to `lowered`.
 */
export function lowerRecordStart(snap, to, { reason, now = () => new Date() } = {}) {
  const rs = snap.recordStart;
  const p = recordStartProblems(rs);
  if (p.length) throw new RecordStartRefused(`no well-formed recordStart to lower: ${p.join('; ')}`);
  if (!isBlock(to)) throw new RecordStartRefused(`--lower-record-start ${plain(to)} is not a block number >= ${GENESIS_BLOCK}`);
  if (!(to < rs.block)) throw new RecordStartRefused(`--lower-record-start ${to} is not below the recorded start ${rs.block}; it is never raised`);
  if (typeof reason !== 'string' || !reason.trim()) throw new RecordStartRefused('lowering the recorded start needs a reason (--record-start-reason)');
  const held = new Set((snap.blocks ?? []).map((b) => b.number));
  const missing = [];
  for (let n = to; n < rs.block && missing.length < 10; n++) if (!held.has(n)) missing.push(n);
  if (missing.length) {
    throw new RecordStartRefused(`the record does not hold blocks ${missing.join(', ')}${missing.length === 10 ? ', …' : ''}, `
      + `so its start cannot be lowered to ${to}`);
  }
  const entry = { from: rs.block, to, at: now().toISOString(), reason: redactedReason(reason.trim()) };
  rs.lowered.push(entry);
  rs.block = to;
  return entry;
}

/**
 * Mark the history below the recorded start COMPLETE, explicitly. `histories` is
 * `[{ name, snap, sealSha256, expectedSha256 }]`: each a sealed history snapshot already checked
 * against its own seal (`sealSha256`), and `expectedSha256` the seal the operator REVIEWED, given
 * with the operation. A seal is only a hash of the file beside it, so it proves nothing unless it
 * is the reviewed one. Refused unless every seal is the reviewed one; no two histories disagree
 * about a block; together they hold every block from genesis up to the start, each linked to the
 * one below it, the last one linked to the start block; and block 1 links to
 * `genesisArchiveRoot`, the chain's genesis archive root as the operator states it. Returns the
 * updated `recordStart`.
 */
export function markHistoryComplete(snap, histories, { now = () => new Date(), genesisArchiveRoot = null } = {}) {
  const rs = snap.recordStart;
  const p = recordStartProblems(rs);
  if (p.length) throw new RecordStartRefused(`no well-formed recordStart to mark: ${p.join('; ')}`);
  if (rs.history === 'complete') return rs;
  if (!Array.isArray(histories) || histories.length === 0) {
    throw new RecordStartRefused('--mark-history-complete needs at least one sealed --history');
  }
  if (typeof genesisArchiveRoot !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(genesisArchiveRoot)) {
    throw new RecordStartRefused('--mark-history-complete needs the chain\'s genesis archive root (--genesis-archive-root 0x…)');
  }
  for (const x of histories) {
    if (typeof x.expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(x.expectedSha256)) {
      throw new RecordStartRefused(`history ${plain(x.name, 128)}: no reviewed seal sha256 was given (--history DIR=SHA256)`);
    }
    if (x.sealSha256 !== x.expectedSha256) {
      throw new RecordStartRefused(`history ${plain(x.name, 128)}: its seal ${plain(x.sealSha256, 64)} is not the reviewed `
        + `${x.expectedSha256}`);
    }
  }
  const byNumber = new Map();
  const whose = new Map();                     // block number -> the history that supplied it
  const same = (a, b) => a.hash === b.hash && a.archiveRoot === b.archiveRoot && a.parentArchiveRoot === b.parentArchiveRoot;
  for (const { name, snap: hs } of histories) {
    for (const b of hs?.blocks ?? []) {
      if (!Number.isSafeInteger(b?.number)) continue;
      const prior = byNumber.get(b.number);
      if (prior && !same(prior, b)) {
        throw new RecordStartRefused(`two histories disagree about block ${b.number} (${plain(name, 128)} has hash `
          + `${plain(b.hash, 66)}, another has ${plain(prior.hash, 66)})`);
      }
      if (!prior) { byNumber.set(b.number, b); whose.set(b.number, name); }
    }
  }
  const start = (snap.blocks ?? []).find((b) => b.number === rs.block);
  if (!start) throw new RecordStartRefused(`the record does not hold its own start block ${rs.block}`);
  // A HISTORY THAT HOLDS THE START BLOCK TOO must hold the SAME block: one that disagrees covers a
  // different chain below it, whatever its links say. (The record's copy is the one kept.)
  const theirs = byNumber.get(rs.block);
  if (theirs && !same(theirs, start)) {
    throw new RecordStartRefused(`history ${plain(whose.get(rs.block), 128)} disagrees with the record about the start `
      + `block ${rs.block} (it has hash ${plain(theirs.hash, 66)}, the record has ${plain(start.hash, 66)})`);
  }
  byNumber.set(rs.block, start);
  const missing = [];
  for (let n = GENESIS_BLOCK; n < rs.block && missing.length < 10; n++) if (!byNumber.has(n)) missing.push(n);
  if (missing.length) {
    throw new RecordStartRefused(`the histories do not hold blocks ${missing.join(', ')}${missing.length === 10 ? ', …' : ''} `
      + `below the recorded start ${rs.block}`);
  }
  const first = byNumber.get(GENESIS_BLOCK);
  if (first.parentArchiveRoot !== genesisArchiveRoot) {
    throw new RecordStartRefused(`block ${GENESIS_BLOCK} does not link to the genesis archive root ${plain(genesisArchiveRoot, 66)} `
      + `(its parentArchiveRoot is ${plain(first.parentArchiveRoot, 66)})`);
  }
  for (let n = GENESIS_BLOCK + 1; n <= rs.block; n++) {
    const b = byNumber.get(n), prev = byNumber.get(n - 1);
    if (!b.parentArchiveRoot || !prev.archiveRoot || b.parentArchiveRoot !== prev.archiveRoot) {
      throw new RecordStartRefused(`block ${n} does not link to block ${n - 1} across the histories and the record`);
    }
  }
  rs.history = 'complete';
  rs.historyCompleteAt = now().toISOString();
  rs.historySets = histories.map((x) => plain(x.name, 128));
  rs.historySeals = histories.map((x) => x.expectedSha256);
  rs.genesisArchiveRoot = genesisArchiveRoot;
  return rs;
}
