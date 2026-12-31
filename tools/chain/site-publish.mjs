#!/usr/bin/env node
// site-publish.mjs — the two steps of a continuous site-publish tick that are not the
// ingest, the render or the upload: the DELTA (what the site may publish this tick) and the
// AUDIT (does the built tree publish anything it must not).
//
// Owners: Chain-Data-Ingestion §6.2 ③ and §4.8; Publishing-And-Caching §2.5. The design
// study is docs/chains/aztec/site-publish.md §2–§3.
//
// ── THE STORE IS CLEARED; PROVENANCE STAYS, AND SO DOES THE AUDIT ───────────────────────
//
// Chain-Data-Ingestion §4.8, as amended 2026-12-16: the operator cleared the keyless Aztec
// TxFileStore for fetching, mirroring and publication. A store-sourced body publishes
// exactly like a node-sourced one. From 2026-12-02 until then this file withheld every
// store-only row as `withheld-no-terms`. The gate stays as an ALLOW-LIST: a row is
// published as recorded only when its `bodySource` is in `CLEARED_BODY_SOURCES`
// (lib/refusal.mjs: the node, and the Aztec TxFileStore); any other source is withheld by
// default. What each layer does now:
//
//   L1  the ingest publish script archives every capture, whatever its `bodySource` (infra);
//   L2  `delta` takes containers only from the archive mirror, or from a sealed re-decided
//       set's own directory (§6.2 ⑥), and publishes each row as recorded, `bodySource`
//       included as provenance, when that source is cleared; a row from any other source
//       is published as `withheld-no-terms` and listed in the manifest's `withheld`;
//   L3  `audit` reads the BUILT TREE against the snapshots as they lie on disk — the
//       follower's own and any sealed history — and refuses (exit 65) if a published trace
//       or traced row names a transaction neither records.
//
// ── usage ───────────────────────────────────────────────────────────────────────────────
//
//   node tools/chain/site-publish.mjs delta --snapshot SNAPDIR --mirror DIR --instance I
//        --out DIR [--history HISTDIR]... [--redecided SETDIR]... [--from-block N]
//        [--base MANIFEST] [--slug S] [--late-limit N]
//   node tools/chain/site-publish.mjs audit --tree DIR --snapshot SNAPDIR --chain SLUG
//        [--history HISTDIR]...
//   node tools/chain/site-publish.mjs reverify --chain CHAIN --record DIR --snapshot SNAPDIR
//        --mirror DIR --instance I --runtime DIR [--history HISTDIR]... [--redecided SETDIR]...
//        [--bodies DIR]... [--store-base URL] [--from-block N] [--slug S] [--concurrency N]
//   node tools/chain/site-publish.mjs reverify --chain CHAIN --record DIR --refused-input WHY
//
// `delta` writes OUT/snap/{snapshot.json, ct/, sources/} — a snapshot `blocktracer-chain-
// ingest` reads — and OUT/manifest.json, which says what is new relative to --base (the
// manifest of the last published tick), which rows a re-decided set replaced, and what is
// held back (`pending`). A trace that has not reached the archive holds nothing back: its
// transaction is published as `trace-pending` and counted in `tracesOnTheirWay`. --late-limit is how
// many traces of transactions already published one run adds, oldest first (`lateTraces`).
//
// `reverify` is the daily FULL store-body re-verify (Chain-Data-Ingestion §6.2 ③b): the same
// inputs as `delta`, NO --base (refused), every store-body row's bytes verified again, and a
// result record written to DIR/<chain>/last.json whatever the outcome (lib/reverify-record.mjs).
// It writes nothing else: no delta, no bucket.
//
// Exit codes: 0 ok; 2 usage; 65 the tree audit refused, or a store body did not verify
// (EX_DATAERR); 66 an input refused; 74 the reverify record could not be written.

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, renameSync } from 'node:fs';
import { assertPublishableProvenance } from './lib/publishable.mjs';
import { join, dirname, basename, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { readInputFile, needInputFile } from './lib/input-files.mjs';
import { openReadRecord, readEverything } from './lib/read-record.mjs';
import { statedDigestProblem, archiveNames, REPLACING_NOTE, REPLACING_RUNS_ERROR, REPLACING_NOT_KEPT,
         readReplacingState, replacingCounts, writeReplacingState } from './lib/stated-bytes.mjs';

import { historicStoreBodyNotReplayed, assertRefusalsAreClosed, TRACED_OUTCOMES,
  isClearedBodySource, withholdNoTerms, classifyRefusal }
  from './lib/refusal.mjs';
import { readSealedRedecidedSet, isRedecidable, RedecidedSetRefused, awaitsRedecision,
  pendingRedecision }
  from './lib/redecided-set.mjs';
import { assertStoreBodiesVerify, verifyStoreBodies, loadRuntimeVerifier, retainedBodyReader,
  storeBodyFetcher, previousVerified }
  from './lib/body-recheck.mjs';
import { GENESIS_BLOCK, recordStartProblems, continuityFrom } from './lib/record-start.mjs';
import { REVERIFY_FORMAT, MAX_LISTED_REFUSALS, writeReverifyRecord, isChainName, CONTINUITY_REASONS, readFloorHistory }
  from './lib/reverify-record.mjs';
import { storeUrlRefusal } from './lib/aztec-network-config.mjs';
import { assertReadableSnapshotFormat, SNAPSHOT_FORMAT, requiresRefusalReason,
  retiredRows, formatForGrownSnapshot, settleHeldFormat, assertWritableSnapshot }
  from './lib/snapshot-format.mjs';
import { recountSnapshot } from './lib/recount.mjs';

export class InputRefused extends Error {
  constructor(msg, { continuityReason = null } = {}) {
    super(msg); this.name = 'InputRefused'; this.exitCode = 66;
    // A refusal that IS a continuity finding (a missing height, a broken link) says which: the
    // full re-verify records it as BlockContinuityRefused with that reason (exit 67).
    this.continuityReason = continuityReason;
  }
}
export class TreeAuditFailed extends Error {
  constructor(problems) {
    super(`${problems.length} published trace(s) name a transaction that neither the `
      + `follower's own snapshot nor a sealed history records, and Chain-Data-Ingestion `
      + `§6.2 ③ refuses the publish:\n  `
      + problems.slice(0, 20).join('\n  ')
      + (problems.length > 20 ? `\n  … and ${problems.length - 20} more` : ''));
    this.name = 'TreeAuditFailed';
    this.problems = problems;
    this.exitCode = 65;
  }
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** The held-as-replacing transactions that have been so for REPLACING_RUNS_ERROR runs or more. A
 *  count that is not kept (no --replacing-state) is never one of them, and never reads as 1. */
export function replacingTooLong(manifest) {
  return Object.entries(manifest?.pending?.replacing ?? {})
    .filter(([, n]) => typeof n === 'number' && n >= REPLACING_RUNS_ERROR).map(([tx]) => tx);
}

/** A history row sealed `withheld-no-terms` before the store was cleared (2026-12-16) is
 *  published as what it now is: held in the store, not replayed yet (§4.8, §6.2 ⑤). The
 *  sealed file is never edited; the delta's OUTPUT row is the one that changes. */
export function republishWithheldHistoryRow(t) {
  if (t?.refusalReason !== 'withheld-no-terms') return t;
  return { ...t, ...historicStoreBodyNotReplayed({ blockNumber: t.blockNumber,
    txIndexInBlock: t.txIndexInBlock,
    where: 'site-publish.mjs delta (history sealed before the store was cleared)' }) };
}

/** The outcome, and the refusal reason, of a transaction whose trace is recorded and not in the
 *  archive yet (Data-Contract §5.2). The site publish is its only writer. */
export const TRACE_PENDING = 'trace-pending';

/**
 * A traced row as it is published while its trace file is on its way: everything the finished
 * replay established, without the container's own members. The transaction's facts are immutable,
 * so they are complete at the first publish and need no change when the trace arrives.
 */
export function traceOnItsWay(t) {
  const row = { ...t };
  for (const k of ['container', 'containerBytes', 'containerSha256', 'sourcesSha256', 'sourceBundles']) delete row[k];
  return { ...row, outcome: TRACE_PENDING,
    ...classifyRefusal({ condition: 'trace-not-in-the-archive-yet', where: 'site-publish.mjs delta',
      narrative: 'This transaction was replayed and its trace is recorded. The trace file is still '
        + 'on its way to this site; a later update adds it.' }) };
}

/** The members of a row, and of the snapshot, that name a file beside it (Data-Contract §5.1). */
const FILE_MEMBERS = ['container', 'sourceBundles', 'positions', 'instructions', 'callTrace'];
/** The members that state a file's sha256; its first digits name the file in the archive (`archiveNames`). */
const DIGEST_MEMBERS = ['containerSha256', 'sourcesSha256'];
const isDigest = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isHash = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v);
/** `ct/0x12.ct`: folders and a file below the snapshot's own folder. */
const isPlainRelative = (v) => typeof v === 'string'
  && v.split('/').every((part) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part));
const said = (v) => JSON.stringify(v ?? null).slice(0, 80);

/** No input may say `trace-pending`: only a publish knows whether a trace file has arrived. And what
 *  becomes a file's name has a name's form: a transaction's and a block's hash is a hash, a stated
 *  sha256 is one, and a member that names a file names one below the snapshot's own folder. */
function assertUsableRows(snap, what) {
  for (const b of snap?.blocks ?? []) {
    if (!isHash(b?.hash)) throw new InputRefused(`${what} has a block whose hash is not one: ${said(b?.hash)}`);
  }
  const named = (doc, member, whose) => {
    if (doc[member] == null || doc[member] === '' || isPlainRelative(doc[member])) return;
    throw new InputRefused(`${what}: ${whose}'s ${member} is not a file below the snapshot's folder: ${said(doc[member])}`);
  };
  for (const r of snap?.transactions ?? []) {
    if (!isHash(r?.txHash)) throw new InputRefused(`${what} has a row whose txHash is not a hash: ${said(r?.txHash)}`);
    for (const m of FILE_MEMBERS) named(r, m, r.txHash);
    for (const m of DIGEST_MEMBERS) {
      if (r[m] != null && !isDigest(r[m])) throw new InputRefused(`${what}: ${r.txHash}'s ${m} is not a sha256: ${said(r[m])}`);
    }
  }
  if (snap) named(snap, 'artifactResolution', 'the snapshot');
  const t = (snap?.transactions ?? []).find((r) => r?.outcome === TRACE_PENDING || r?.refusalReason === TRACE_PENDING);
  if (t) {
    throw new InputRefused(`${what} carries ${t.txHash} as ${TRACE_PENDING}, which only the site publish `
      + 'writes, for one publish (Data-Contract §5.2)');
  }
}

/** The sealed history snapshot (backfill-history.mjs) must be the one that was sealed. */
export function readSealedHistory(dir) {
  const snapPath = join(dir, 'snapshot.json');
  const sealPath = join(dir, 'SEALED.json');
  const sealBytes = readInputFile(sealPath);
  if (sealBytes === null) {
    throw new InputRefused(`${dir} has no SEALED.json: a history snapshot is joined only `
      + `once backfill-history.mjs has finished and sealed it`);
  }
  const bytes = needInputFile(snapPath);
  const seal = JSON.parse(sealBytes);
  if (seal.sha256 !== sha256(bytes)) {
    throw new InputRefused(`${snapPath} does not match its seal (sha256 ${seal.sha256}); `
      + `a sealed history is never edited, only re-made`);
  }
  return { snap: JSON.parse(bytes), seal };
}

function rollupOf(snap) {
  const p = snap?.provenance ?? {};
  return { l1ChainId: String(p.l1ChainId ?? ''), rollupVersion: String(p.rollupVersion ?? ''),
           rollupAddress: String(p.rollupAddress ?? '').toLowerCase() };
}

/** One rollup per site chain. A field either side does not state is not compared. */
export function assertSameRollup(a, b, what) {
  const ra = rollupOf(a), rb = rollupOf(b);
  for (const k of Object.keys(ra)) {
    if (ra[k] && rb[k] && ra[k] !== rb[k]) {
      throw new InputRefused(`${what}: ${k} ${ra[k]} vs ${rb[k]}. Two rollups are never `
        + `published under one site chain; a new rollup is a new generation's opening `
        + `(Chain-Data-Ingestion §6.2 ⑤)`);
    }
  }
}

/**
 * THE PUBLISHED RANGE IS ONE CHAIN, OR NOTHING IS PUBLISHED (§9.1).
 *
 * Every height from the lowest published block to the head is present, and each block's
 * `parentArchiveRoot` is the `archiveRoot` of the block below it. That covers the history/
 * follower seam (`parent(fromBlock) = archive(fromBlock − 1)`), a hole inside either side,
 * and a history spliced from another fork. A block missing either root cannot be linked, and
 * is refused rather than waved through: an unchecked link is how a broken seam would pass.
 */
export function assertContiguous(blocks) {
  const nums = [...blocks.keys()].sort((a, b) => a - b);
  if (nums.length === 0) return;
  const missing = [];
  for (let n = nums[0]; n <= nums[nums.length - 1] && missing.length < 10; n++) {
    if (!blocks.has(n)) missing.push(n);
  }
  if (missing.length) {
    throw new InputRefused(`the published range ${nums[0]}..${nums[nums.length - 1]} is not `
      + `contiguous: no block at ${missing.join(', ')}${missing.length === 10 ? ', …' : ''}. `
      + `Fill the hole with a sealed history (backfill-history.mjs over those heights, `
      + `passed as another --history) before publishing`, { continuityReason: 'missing-height' });
  }
  for (let i = 1; i < nums.length; i++) {
    const b = blocks.get(nums[i]), p = blocks.get(nums[i - 1]);
    if (!b.parentArchiveRoot || !p.archiveRoot) {
      throw new InputRefused(`block ${b.number}: cannot check its link to block ${p.number} `
        + `(parentArchiveRoot ${b.parentArchiveRoot ?? 'absent'}, archiveRoot `
        + `${p.archiveRoot ?? 'absent'})`, { continuityReason: 'broken-link' });
    }
    if (b.parentArchiveRoot !== p.archiveRoot) {
      throw new InputRefused(`block ${b.number}'s parentArchiveRoot ${b.parentArchiveRoot} is `
        + `not block ${p.number}'s archiveRoot ${p.archiveRoot}: the range is not one chain`, { continuityReason: 'broken-link' });
    }
  }
}

/**
 * The DELTA. Pure over its inputs except for reading containers from the mirror.
 *
 * `history` is one sealed history snapshot, or a list of them. Each contributes the blocks
 * below `fromBlock` AND the blocks the follower does not hold: a follower that missed a
 * height (a restart, a poll that skipped it) is filled from a sealed backfill of that
 * height, never by editing the follower's live snapshot. Where both hold a height, their
 * hashes must agree.
 *
 * @returns {{snapshot: object, copies: Array<[string,string,string?]>, manifest: object}} a copy is
 *   where from, where to, and, for a file of a sealed set, the sha256 it was read with
 */
/** How DECIDED a row is: a trace, in the archive or on its way (4), any decided refusal or chain-absent row (3), the retired
 *  `not-first-in-block` (2), `not-attempted`, the run did not look (1). */
const decidedness = (t) => (TRACED_OUTCOMES.includes(t.outcome) || t.outcome === TRACE_PENDING ? 4
  : t.refusalReason === 'not-attempted' ? 1 : t.refusalReason === 'not-first-in-block' ? 2 : 3);
const SIDE_RANK = { redecided: 3, follower: 2, history: 1 };

/** ONE ROW PER TRANSACTION, by rule: the most decided row wins; on a tie a re-decided set's
 *  row beats the follower's, which beats a history's (the follower is nearer the chain at the
 *  seam); identical rows collapse. Two DIFFERENT rows that tie on both are refused, naming
 *  both, because no rule says which is the chain's answer.
 *  @returns {{rows: object[], resolved: {txHash, kept, dropped}[]}} */
export function oneRowPerTransaction(rows, sideOf) {
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.txHash)) by.set(r.txHash, []);
    by.get(r.txHash).push(r);
  }
  const out = [], resolved = [];
  const label = (r) => ({ side: sideOf(r), outcome: r.outcome ?? null, refusalReason: r.refusalReason ?? null, blockNumber: r.blockNumber });
  for (const r of rows) {
    const all = by.get(r.txHash);
    if (!all) continue;               // already emitted
    by.delete(r.txHash);
    if (all.length === 1) { out.push(r); continue; }
    const ranked = [...all].sort((a, b) => decidedness(b) - decidedness(a)
      || SIDE_RANK[sideOf(b)] - SIDE_RANK[sideOf(a)]);
    const [win, next] = ranked;
    if (decidedness(next) === decidedness(win) && sideOf(next) === sideOf(win)
        && JSON.stringify(next) !== JSON.stringify(win)) {
      throw new InputRefused(`${r.txHash} has two different ${sideOf(win)} rows of equal standing `
        + `(${win.outcome}/${win.refusalReason ?? '-'} at ${win.blockNumber} and `
        + `${next.outcome}/${next.refusalReason ?? '-'} at ${next.blockNumber}); no rule says which `
        + 'is the chain\'s answer, so the delta is refused');
    }
    out.push(win);
    resolved.push({ txHash: r.txHash, kept: label(win), dropped: ranked.slice(1).map(label) });
  }
  return { rows: out, resolved };
}

export function computeDelta({ follower, history = null, redecided = [], mirrorDir, instance,
                               fromBlock = 0, base = null, slug = '', replacingState = null, lateLimit = null,
                               reader = readEverything }) {
  const histories = (Array.isArray(history) ? history : history ? [history] : []);
  for (const hs of histories) assertSameRollup(hs, follower, 'history and follower disagree');
  assertUsableRows(follower, 'the follower\'s snapshot');
  for (const hs of histories) assertUsableRows(hs, 'a sealed history');

  const blocks = new Map();
  const historyTo = fromBlock - 1;
  const followerHeights = new Set((follower.blocks ?? []).map((b) => b.number));
  // Heights each history supplies, and the history blocks by height for the overlap check.
  // A Map, not `blocks.find` per follower block: 69k history x 46k follower blocks was a
  // quadratic scan.
  const fromHistory = new Set();
  const historyBlock = new Map();
  // A CANONICAL RE-FETCH (`backfill-history.mjs --heights`, provenance.kind
  // `canonical-refetch`) supersedes the follower at its heights: the follower recorded
  // those blocks above finality and a reorg replaced them, so the node's canonical block
  // and its rows are published instead, and the follower's are not. Every other history
  // only fills heights below `fromBlock` or heights the follower does not hold, and a
  // disagreement with the follower is refused. `assertContiguous` below proves the result.
  const canonical = new Set();
  for (const hs of histories) {
    const isCanon = hs.provenance?.kind === 'canonical-refetch';
    for (const b of hs.blocks ?? []) {
      const prior = historyBlock.get(b.number);
      if (prior && prior.hash !== b.hash) {
        throw new InputRefused(`block ${b.number}: two histories disagree (${prior.hash} vs `
          + `${b.hash})`);
      }
      historyBlock.set(b.number, b);
      if (isCanon) canonical.add(b.number);
      if (isCanon || b.number < fromBlock || !followerHeights.has(b.number)) {
        blocks.set(b.number, b);
        fromHistory.add(b.number);
      }
    }
  }
  const superseded = [];
  for (const b of follower.blocks ?? []) {
    if (b.number < fromBlock) continue;
    if (canonical.has(b.number)) {
      if (historyBlock.get(b.number).hash !== b.hash) superseded.push(b.number);
      continue;
    }
    const h = historyBlock.get(b.number);
    if (h && h.hash !== b.hash) {
      throw new InputRefused(`block ${b.number}: history has ${h.hash}, follower has `
        + `${b.hash}`);
    }
    blocks.set(b.number, b);
  }

  // THE RE-DECIDED SETS (§6.2 ⑥), indexed by transaction. A transaction in two sets is
  // two answers to one question, and neither wins by order.
  const sets = (Array.isArray(redecided) ? redecided : [redecided]).filter(Boolean);
  const replacement = new Map();
  for (const { set, dir, files } of sets) {
    assertUsableRows(set, `the re-decided set ${dir}`);
    for (const t of set.transactions ?? []) {
      if (replacement.has(t.txHash)) {
        throw new RedecidedSetRefused(`${t.txHash} is in two re-decided sets `
          + `(${replacement.get(t.txHash).dir} and ${dir})`);
      }
      replacement.set(t.txHash, { row: t, dir, files });
    }
  }
  const replaced = [];
  const awaiting = [];
  const baseHead = base?.head ?? -1;
  const deferred = new Set(); // late traces beyond this run's limit, chosen below
  /** The re-decided row for `t`, if a set holds one; refuses a row the set may not replace. */
  const redecide = (t, side) => {
    const r = replacement.get(t.txHash);
    if (!r) return null;
    replacement.delete(t.txHash);
    if (!isRedecidable(t, side)) {
      throw new RedecidedSetRefused(`${r.dir}: ${t.txHash} would replace the ${side}'s `
        + `row ${t.outcome}/${t.refusalReason ?? '-'}, which a re-decided set may not replace `
        + `(Chain-Data-Ingestion §6.2 ⑥). The whole set is refused`);
    }
    if (r.row.blockNumber !== t.blockNumber || r.row.txIndexInBlock !== t.txIndexInBlock) {
      throw new RedecidedSetRefused(`${r.dir}: ${t.txHash} is at ${r.row.blockNumber}/`
        + `${r.row.txIndexInBlock} in the set and ${t.blockNumber}/${t.txIndexInBlock} in the `
        + `${side}'s snapshot. The whole set is refused`);
    }
    if (deferred.has(t.txHash)) return null;   // checked like the others; its answer waits for a later run
    replaced.push(t.txHash);
    return r;
  };

  // Containers come ONLY from the archive mirror (L2), or for a re-decided row from its
  // sealed set. A traced row whose container is not in the mirror yet is published without
  // it, as `trace-pending` (§6.2 ③, `traceOnItsWay`), and a later tick adds the trace.
  //
  // HELD, WITH ITS BLOCK AND EVERYTHING ABOVE IT, in two cases only: the container is there and
  // the files are not the ones the row names, in a block that is not published yet; and a
  // transaction whose trace the site already serves. A published trace never goes back to
  // pending, and a transaction published without its trace never stops the site (its wrong files
  // are named in `tracesOnTheirWay.wrongFiles`). The base manifest says which traces are served
  // (`traced`); one written before it said so holds every such row it covers.
  const servedTraces = Array.isArray(base?.traced) ? new Set(base.traced) : null;
  const traceIsServed = (t) => (servedTraces ? servedTraces.has(t.txHash) : t.blockNumber <= (base?.head ?? -1));
  const capDir = join(mirrorDir, 'captures', instance);
  // LATE TRACES: of transactions published without one. A backlog of them must not make new
  // blocks wait, so a run adds at most `lateLimit`, oldest first, and publishes the others without
  // their traces, as `trace-pending`. No limit without a base that says which traces it serves: that is a
  // first publish, or one that re-reads everything.
  if (lateLimit !== null && servedTraces) {
    const isLate = (t) => t.blockNumber <= baseHead && !servedTraces.has(t.txHash);
    const candidates = new Map();
    for (const hs of histories) for (const t of hs.transactions ?? []) if (fromHistory.has(t.blockNumber) && isLate(t)) candidates.set(t.txHash, t);
    for (const t of follower.transactions ?? []) if (t.blockNumber >= fromBlock && !fromHistory.has(t.blockNumber) && isLate(t)) candidates.set(t.txHash, t);
    let left = lateLimit;
    for (const t of [...candidates.values()].sort((x, y) => x.blockNumber - y.blockNumber || x.txIndexInBlock - y.txIndexInBlock)) {
      const row = replacement.get(t.txHash)?.row ?? t;
      if (!TRACED_OUTCOMES.includes(row.outcome) || !isClearedBodySource(row.bodySource)) continue;
      if (!replacement.has(t.txHash)) {
        const names = archiveNames(row);
        const ct = join(capDir, names.ct);
        if (!existsSync(ct)) continue;
        // One whose files are not whole yet does not use up the limit; past the limit nobody asks.
        if (left > 0 && statedDigestProblem(row, reader.digest(ct),
          names.sources === null ? null : reader.digest(join(capDir, names.sources)))) continue;
      }
      if (left > 0) left -= 1; else deferred.add(t.txHash);
    }
  }
  const rows = [];
  const copiesOf = new Map(); // a row published with files -> its copies, so only a row that is kept brings any
  const digestOf = new Map(); // the same rows -> who states the container's digest: its set's `seal`, the `row`, or nobody (`none`)
  let firstPending = Infinity;
  const noContainer = new Map(); // txHash -> its lowest block: a follower can repeat a row
  const wrongFiles = new Set();  // published without their traces: the files are there, and not the row's
  const replacing = [];          // { tx, blockHash }: held because its files are not yet the row's (stale)
  // THE TERMS GATE (§4.8, §8.2): a row whose body came from a source that is not cleared is
  // withheld, whatever its outcome, before anything derived from the body is published.
  const withheld = [];
  const termsGate = (row) => {
    if (isClearedBodySource(row.bodySource)) return null;
    withheld.push(row.txHash);
    return withholdNoTerms(row, { where: 'site-publish.mjs delta (body source not cleared)' });
  };
  const takeRedecided = ({ row, dir, files }) => {
    const w = termsGate(row);
    if (w) { rows.push(w); return; }
    if (TRACED_OUTCOMES.includes(row.outcome)) {
      // As the seal was checked: what is copied later must be the same bytes (writeDelta).
      const ct = `ct/${row.txHash}.ct`, src = `sources/${row.txHash}.json`;
      const copies = [[join(dir, ct), ct, files[ct].sha256, files[ct].bytes]];
      if (src in files) copies.push([join(dir, src), src, files[src].sha256, files[src].bytes]);
      const t = { ...row, container: ct, containerBytes: files[ct].bytes };
      copiesOf.set(t, copies);
      digestOf.set(t, 'seal');
      rows.push(t);
    } else {
      rows.push(row);
    }
  };
  // Every row is tagged with where it came from, for ONE ROW PER TRANSACTION below.
  const sideOf = new WeakMap();
  const tagLast = (side) => { if (rows.length) sideOf.set(rows[rows.length - 1], side); };
  for (const hs of histories) {
    for (const t of hs.transactions ?? []) {
      if (!fromHistory.has(t.blockNumber)) continue;
      const r = redecide(t, 'history');
      if (r) { takeRedecided(r); tagLast('redecided'); }
      else { rows.push(termsGate(t) ?? republishWithheldHistoryRow(t)); tagLast('history'); }
    }
  }
  const followerFrom = rows.length;
  for (const t0 of follower.transactions ?? []) {
    if (t0.blockNumber < fromBlock) continue;
    // A height the follower does not hold a block for is the history's, rows included.
    if (fromHistory.has(t0.blockNumber)) continue;
    const r = redecide(t0, 'follower');
    if (r) { takeRedecided(r); tagLast('redecided'); continue; }
    // A ROW WAITING FOR RE-DECISION (§6.2 ⑥) publishes as `not-attempted`, the placeholder
    // the re-decide run itself writes, and not as the generic `runtime-refused (Error)` an
    // old runtime revision recorded: that verdict is the thing under re-decision. A later
    // tick that joins the row's sealed set (`--redecided`) replaces it with the answer.
    if (awaitsRedecision(t0)) {
      rows.push(pendingRedecision(t0, 'generic-error', 'site-publish.mjs delta (awaiting '
        + 're-decision)'));
      awaiting.push(t0.txHash);
      continue;
    }
    const w = termsGate(t0);
    if (w) { rows.push(w); continue; }
    if (TRACED_OUTCOMES.includes(t0.outcome)) {
      // THE ROW'S OWN FILES: under the keys that name its bytes when it states them
      // (`archiveNames`), else the old names.
      const names = archiveNames(t0);
      const ct = join(capDir, names.ct);
      const src = names.sources === null ? null : join(capDir, names.sources);
      // NOT THERE YET, TOO: a container or sources file that is not the bytes the row names
      // (S5-CONTAINER-BYTES, lib/stated-bytes.mjs); held like a missing one. It is named as
      // REPLACING only when a file is there with other bytes, or a container is there without its
      // stated sources; a container that is not there is only missing.
      const ctFile = reader.digest(ct), srcFile = src === null ? null : reader.digest(src);
      const stale = statedDigestProblem(t0, ctFile, srcFile);
      if (!traceIsServed(t0) && (ctFile === null || deferred.has(t0.txHash) || (stale && t0.blockNumber <= baseHead))) {
        if (stale && ctFile !== null) wrongFiles.add(t0.txHash);
        rows.push(traceOnItsWay(t0));
        continue;
      }
      if (stale && ctFile !== null) replacing.push({ tx: t0.txHash, blockHash: t0.blockHash ?? null });
      if (ctFile === null || stale) {
        firstPending = Math.min(firstPending, t0.blockNumber);
        noContainer.set(t0.txHash, Math.min(t0.blockNumber, noContainer.get(t0.txHash) ?? Infinity));
      }
      const t = { ...t0, container: `ct/${t0.txHash}.ct`, containerBytes: ctFile !== null
        ? ctFile.bytes : t0.containerBytes };
      // A file that isn't there is held above, so its row, and this copy, are not kept.
      const copies = [[ct, t.container, ctFile?.sha256, ctFile?.bytes]];
      if (srcFile !== null) copies.push([src, `sources/${t0.txHash}.json`, srcFile.sha256, srcFile.bytes]);
      copiesOf.set(t, copies);
      digestOf.set(t, typeof t0.containerSha256 === 'string' ? 'row' : 'none');
      rows.push(t);
      continue;
    }
    rows.push(t0);
  }

  for (let i = followerFrom; i < rows.length; i++) if (!sideOf.has(rows[i])) sideOf.set(rows[i], 'follower');
  // ONE ROW PER TRANSACTION. Two sealed histories that both hold a block each contribute its
  // rows, and a follower can repeat one; published, the transaction is counted twice and
  // indexed once (the served mainnet generation counted 79 such rows). Resolved by rule.
  const unique = oneRowPerTransaction(rows, (r) => sideOf.get(r) ?? 'follower');
  rows.length = 0; rows.push(...unique.rows);
  const duplicateRows = unique.resolved;

  // A set row that matched no published row replaces nothing, and a set that says more than
  // it can apply is a set built against some other input.
  if (replacement.size) {
    const [h, { dir }] = replacement.entries().next().value;
    throw new RedecidedSetRefused(`${dir}: ${replacement.size} row(s) match no row of the `
      + `follower above ${fromBlock} or of a joined history (first: ${h}). The whole set is `
      + `refused`);
  }

  // A BLOCK THAT LISTS A TRANSACTION WITH NO ROW holds back its block and above, as a pending
  // trace does. The follower writes a block's list entry and the transaction's row together,
  // except for a transaction a reorganisation moved into a block it could not fetch again
  // (`reinclusionPending`, lib/finality.mjs): that row comes with a later follower tick. Every
  // page that lists the transaction reads its row, so a published block without it stops the
  // render pack (`txView` raises) or would need a row this tick does not have. Inventing one,
  // or publishing the block without it, is what this refuses.
  //
  // Only ABOVE THE PUBLISHED HEAD. A block at or below it is already served, and the pack
  // refuses a head below the published one, so holding there would only move the stop. Such a
  // listing is published as before and the manifest names it (`rowlessPublished`). It renders
  // when an earlier publish stored the transaction's facts (a row that returns late); for one
  // never published the pack still stops, and that name is what the tick can report.
  //
  // Against the rows that are KEPT: a row cut by a hold above its listing block (a pending
  // trace, or an orphaned row left in a higher block) is as missing as one never written, so
  // the check repeats until the cut no longer moves.
  const rowAt = new Map(rows.map((t) => [t.txHash.toLowerCase(), t.blockNumber]));
  let readyTo = firstPending === Infinity ? Math.max(-1, ...blocks.keys()) : firstPending - 1;
  let firstRowless = Infinity;
  const rowless = new Map(); // txHash -> the lowest held block that lists it
  const rowlessPublished = new Map(); // txHash -> the lowest published block that lists it
  for (;;) {
    let first = Infinity;
    for (const b of blocks.values()) {
      if (b.number > readyTo) continue;
      for (const tx of b.transactions ?? []) {
        const key = String(tx).toLowerCase();
        const at = rowAt.get(key);
        if (at !== undefined && at <= readyTo) continue;
        const into = b.number <= baseHead ? rowlessPublished : rowless;
        into.set(key, Math.min(b.number, into.get(key) ?? Infinity));
        if (b.number > baseHead) first = Math.min(first, b.number);
      }
    }
    if (first === Infinity) break;
    firstRowless = first;
    readyTo = first - 1;
  }
  const keptBlocks = [...blocks.values()].filter((b) => b.number <= readyTo)
    .sort((a, b) => b.number - a.number);
  assertContiguous(new Map(keptBlocks.map((b) => [b.number, b])));
  const keptRows = rows.filter((t) => t.blockNumber <= readyTo);
  const keptHashes = new Set(keptRows.map((t) => t.txHash));
  const keptCopies = keptRows.flatMap((t) => copiesOf.get(t) ?? []);

  // THE FOLLOWER'S FORMAT, not the current one: stamping `@2` over an `@1` file whose old
  // rows carry no `refusalReason` would claim a guarantee the rows do not meet.
  //
  // AND NOT A TOKEN THAT PROHIBITS A ROW THE JOIN CARRIES (L6). A follower written after L6
  // is `@4`, which prohibits `not-first-in-block`, and a history sealed before L6 still
  // carries such rows, read whole under its own token and replaced only by a ⑥ set. Joined
  // under `@4` they would be refused by the reader, so the delta keeps the newest token that
  // allows every row it carries — the rule a grower applies (`formatForGrownSnapshot`).
  const followerFormat = follower.format ?? SNAPSHOT_FORMAT;
  const joinedFormat = retiredRows({ transactions: keptRows }, followerFormat).length === 0
    ? followerFormat : formatForGrownSnapshot({ transactions: keptRows });
  const snapshot = {
    ...follower,
    format: joinedFormat,
    // THE SITE SLUG, when it differs from the follower's instance name: the
    // ingest names the published chain after `provenance.chain`, and the
    // follower for `aztec-mainnet` publishes the site's `aztec`.
    provenance: { ...follower.provenance, ...(slug ? { chain: slug } : {}),
      firstCapturedAt: histories[0]?.provenance?.capturedAt ?? follower.provenance?.firstCapturedAt },
    blocks: keptBlocks,
    transactions: keptRows,
  };
  // THE HOLD ENDS IN THE JOIN. A pre-L6 follower stays `@3` because its live file keeps its
  // legacy rows; once ⑥ sets have replaced every one of them here, the joined snapshot has
  // none and is written at `@4` — the exit from the transitional hold.
  settleHeldFormat(snapshot);
  recountSnapshot(snapshot);
  if (requiresRefusalReason(snapshot.format)) assertRefusalsAreClosed(snapshot.transactions);
  assertWritableSnapshot(snapshot, 'site-publish.mjs delta');

  const head = keptBlocks.length ? keptBlocks[0].number : -1;
  // A HEAD BELOW THE PUBLISHED ONE IS HELD, by name, and publishes nothing. The record stops
  // below a block while a transaction a reorg moved into it is replayed there, and a hold above
  // can cut it lower still; the site cannot serve a lower head (the pack refuses it, exit 3, the
  // second line of defence). So the delta is unchanged: the tick ends at step 2 with nothing
  // published, and names the wait in its report and gauges. It is NOT a publish: the tick keeps
  // the last-publish time as it was, so the stale alert fires if the wait does not end.
  const heldBelowPublished = base && head < baseHead
    ? { head, publishedHead: baseHead, reason: 'record-below-published-head',
      note: 'the record stops below the published head; nothing is published until it passes it again' }
    : null;
  // The runs in a row of each replacing hold, from the tick's state file (`replacingState`, the
  // entries read; null when the run was given none, and then the count is "not kept").
  const counts = replacingCounts(replacing, replacingState);
  const onTheirWay = keptRows.filter((t) => t.outcome === TRACE_PENDING);
  const lateAdded = !servedTraces ? 0 : keptRows.filter((t) => t.blockNumber <= baseHead
    && TRACED_OUTCOMES.includes(t.outcome) && !servedTraces.has(t.txHash)).length;
  // How many published containers are held to a digest, and by whom. `none`: the file is taken as it
  // is, so nothing here can tell other bytes. (Such a row's `containerBytes` is no help: an older
  // follower wrote it before the uploader converted the container.)
  const traceDigests = { seal: 0, row: 0, none: 0 };
  for (const t of keptRows) if (digestOf.has(t)) traceDigests[digestOf.get(t)] += 1;
  const manifest = {
    format: 'blocktracer/site-delta@1',
    instance,
    fromBlock,
    historyTo: histories.length ? historyTo : null,
    // Heights where the follower's block was not canonical and a re-fetch replaced it.
    superseded: superseded.sort((a, b) => a - b),
    head,
    headHash: keptBlocks[0]?.hash ?? null,
    base: base ? { head: baseHead, generation: base.generation ?? null } : null,
    blocks: keptBlocks.length,
    transactions: keptRows.length,
    newBlocks: keptBlocks.filter((b) => b.number > baseHead).map((b) => b.number).sort((a, b) => a - b),
    newTransactions: keptRows.filter((t) => t.blockNumber > baseHead).map((t) => t.txHash),
    // Rows withheld because their body source is not cleared (§4.8, §8.2). Empty for Aztec
    // since 2026-12-16: both of its sources are cleared.
    withheld: withheld.filter((h) => keptHashes.has(h)),
    redecided: replaced.filter((h) => keptHashes.has(h)),
    // two rows for one transaction, resolved by rule (`oneRowPerTransaction`): which was kept
    duplicateRowsResolved: duplicateRows.filter((d) => keptHashes.has(d.txHash)),
    // Rows published as waiting for re-decision: answered by a later `--redecided` set.
    awaitingRedecision: awaiting.filter((h) => keptHashes.has(h)).length,
    // The transactions this publish serves with a trace: the next one reads them (`traceIsServed`).
    traced: keptRows.filter((t) => TRACED_OUTCOMES.includes(t.outcome)).map((t) => t.txHash),
    traceDigests,
    // Published without a trace that is recorded and not in the archive yet. One that stays here
    // is a trace that never arrives.
    tracesOnTheirWay: { count: onTheirWay.length,
      oldestBlock: onTheirWay.length ? Math.min(...onTheirWay.map((t) => t.blockNumber)) : null,
      // Of these, the ones whose files are in the archive and are not the ones the row names.
      wrongFiles: onTheirWay.filter((t) => wrongFiles.has(t.txHash)).map((t) => t.txHash).sort() },
    // Traces this run adds to transactions published before, and those it leaves for later runs.
    lateTraces: { added: lateAdded, left: deferred.size, limit: lateLimit },
    pending: firstPending === Infinity ? null
      : { fromBlock: firstPending,
        // The transactions of that block without a container, and how many lack one in all,
        // that block and every one above it together.
        transactions: [...noContainer].filter(([, b]) => b === firstPending).map(([h]) => h).sort(),
        missing: noContainer.size,
        note: 'a trace has not reached the archive',
        // Held because the archive's files are not the bytes the row names, with how many runs in a
        // row each has been (--replacing-state); REPLACING_RUNS_ERROR runs is an error (`replacingTooLong`).
        replacing: counts.runs,
        replacingNote: REPLACING_NOTE },
    // The block a transaction's missing row holds back, and the transactions it lists without
    // one. Held like `pending`, under its own name: the remedy is the follower's next tick.
    rowless: firstRowless === Infinity ? null
      : { fromBlock: firstRowless,
        transactions: [...rowless].filter(([, b]) => b === firstRowless).map(([h]) => h).sort(),
        missing: rowless.size,
        note: 'a block lists a transaction whose row has not reached the snapshot; if a later '
          + 'follower tick does not bring it, re-fetch that block canonically' },
    // Listings without a row in blocks already published: not held (see above), named here.
    rowlessPublished: [...rowlessPublished].map(([txHash, block]) => ({ txHash, block }))
      .sort((a, b) => a.block - b.block || (a.txHash < b.txHash ? -1 : 1)),
    heldBelowPublished,
    // A run without a new block still publishes when it adds a trace.
    changed: (head !== baseHead || lateAdded > 0) && heldBelowPublished === null,
  };
  return { snapshot, copies: keptCopies, manifest, replacingNext: counts.entries };
}

/**
 * Write a delta, but only after every row decided from a store body has had its bytes verified
 * HERE, by the pinned runtime's verifier (lib/body-recheck.mjs). This is the only writer of a
 * delta. `gate.verify` null (no runtime) refuses every such row, so the default is refusal.
 */
export async function publishDelta(outDir, d, gate, { listContainers = false } = {}) {
  // Incremental only against the previous verified run of THIS verifier (its manifest's
  // bodyVerifier); a missing, malformed or other-verifier manifest verifies every row.
  const previous = previousVerified(gate?.previousBodyVerifier, gate?.verify?.pin);
  const res = await assertStoreBodiesVerify(d.snapshot.transactions, { ...gate, previous });
  // Which verifier decided, over which snapshot, and the set the next run may skip.
  d.manifest.bodyVerifier = gate?.verify?.pin ? {
    ...gate.verify.pin,
    generation: `r${sha256(JSON.stringify(d.snapshot, null, 1) + '\n').slice(0, 12)}`,
    checked: res.checked, skipped: res.skipped, rows: res.record,
  } : null;
  writeDelta(outDir, d, listContainers);
  return res;
}

/**
 * With `listContainers` a container is not copied into the snapshot folder: `containers.json` names
 * the file it lies in, its sha256 and its length, and the ingest reads it there when it needs the
 * bytes, held to both (`src/blocktracer/chain/raw_container.nim`).
 */
function writeDelta(outDir, { snapshot, copies, manifest }, listContainers) {
  const listed = {};
  const snapDir = join(outDir, 'snap');
  mkdirSync(join(snapDir, 'ct'), { recursive: true });
  mkdirSync(join(snapDir, 'sources'), { recursive: true });
  for (const [src, rel, was, length] of copies) {
    if (listContainers && rel.startsWith('ct/')) {
      if (was === undefined) throw new InputRefused(`${src} is not there, and a published row needs it`);
      listed[rel] = { path: resolve(src), sha256: was, bytes: length };
      continue;
    }
    const bytes = readInputFile(src);
    if (was !== undefined && (bytes === null || sha256(bytes) !== was)) {
      throw new InputRefused(`${src} is not the file that was read a moment ago with sha256 ${was}`);
    }
    if (bytes !== null) writeFileSync(join(snapDir, rel), bytes);
  }
  if (listContainers) {
    writeFileSync(join(snapDir, 'containers.json'), JSON.stringify({ format: 'blocktracer/snapshot-containers@1', containers: listed }) + '\n');
  }
  const tmp = join(snapDir, 'snapshot.json.tmp');
  assertPublishableProvenance(snapshot, 'tools/chain/site-publish.mjs'); // §4.9, the write-time gate
  writeFileSync(tmp, JSON.stringify(snapshot, null, 1) + '\n');
  renameSync(tmp, join(snapDir, 'snapshot.json'));
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

// ── the AUDIT (L3) ─────────────────────────────────────────────────────────────────────

function* walkFiles(dir) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walkFiles(p);
    else yield p;
  }
}

function hasTracedExecution(n) {
  if (Array.isArray(n)) return n.some(hasTracedExecution);
  if (n && typeof n === 'object') {
    if (n.availability === 'ready' || n.availability === 'divergent') return true;
    return Object.values(n).some(hasTracedExecution);
  }
  return false;
}

/**
 * Every trace manifest under `t/**` that belongs to `chain`, and every traced overlay row
 * under `d/<chain>/`, must name a transaction that the follower's own snapshot, or a sealed
 * history the delta joined, RECORDS. Returns the problems; empty means the tree may be
 * published.
 *
 * Which body source served it no longer matters (§4.8, 2026-12-16). What still matters is
 * that the tree, which is the ingest's and the render's output, cannot publish a trace for a
 * transaction the pipeline never recorded — a stale tree, a wrong mirror, another chain's
 * captures — and this reads the INPUTS as they lie on disk, not the delta's output, so a
 * defect in the delta cannot vouch for itself.
 */
export function auditTree({ treeDir, follower, histories = [], chain }) {
  const recorded = new Set();
  for (const s of [follower, ...histories]) {
    for (const t of s?.transactions ?? []) recorded.add(String(t.txHash).toLowerCase());
  }
  const problems = [];
  let manifests = 0, tracedRows = 0;
  for (const p of walkFiles(join(treeDir, 't'))) {
    if (!p.endsWith('/manifest.json')) continue;
    const m = readJson(p);
    if (m.chain !== chain) continue;
    manifests++;
    if (!recorded.has(String(m.tx).toLowerCase())) {
      problems.push(`${p.slice(treeDir.length + 1)}: trace of ${m.tx}, which no follower or `
        + `history row records`);
    }
  }
  for (const p of walkFiles(join(treeDir, 'd', chain))) {
    if (!p.endsWith('.json')) continue;
    const raw = readFileSync(p, 'utf8');
    if (!raw.includes('"availability"')) continue;
    const j = JSON.parse(raw);
    if (!hasTracedExecution(j) || typeof j.tx !== 'string') continue;
    tracedRows++;
    if (!recorded.has(j.tx.toLowerCase())) {
      problems.push(`${p.slice(treeDir.length + 1)}: traced row for ${j.tx}, which no `
        + `follower or history row records`);
    }
  }
  return { problems, manifests, tracedRows, recorded: recorded.size };
}

// ── the CLI ────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { (o._ ??= []).push(a); continue; }
    const k = a.slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) o[k] = argv[++i];
    else o[k] = true;
  }
  return o;
}

/** Every value of a repeatable flag, in order. */
const repeated = (argv, flagName) => argv.flatMap((x, i) => (x === flagName && i + 1 < argv.length
  ? [argv[i + 1]] : []));

function loadFollower(dir) {
  const p = join(dir, 'snapshot.json');
  const s = JSON.parse(needInputFile(p));
  assertReadableSnapshotFormat(s.format, p);
  return s;
}

// ── the FULL RE-VERIFY (Chain-Data-Ingestion §6.2 ③b) ─────────────────────────────────────

class ReverifyRefused extends Error {
  constructor(msg, exitCode) { super(msg); this.name = 'ReverifyRefused'; this.exitCode = exitCode; }
}

/** The first and last block the computed site covers, or null when it covers none. */
function blockRange(snapshot) {
  // A loop, not Math.min(...ns): a mainnet site is ~100k numbers, past the argument limit.
  let fromBlock = Infinity, toBlock = -Infinity;
  for (const n of [...(snapshot.blocks ?? []).map((b) => b.number),
                   ...(snapshot.transactions ?? []).map((t) => t.blockNumber)]) {
    if (!Number.isSafeInteger(n)) continue;
    if (n < fromBlock) fromBlock = n;
    if (n > toBlock) toBlock = n;
  }
  return fromBlock <= toBlock ? { fromBlock, toBlock } : null;
}

export { GENESIS_BLOCK };

/** A continuity refusal names its reason from a closed set (lib/reverify-record.mjs
 *  CONTINUITY_REASONS), carried in the record as `errorReason`, so a reader sees WHY. */
class BlockContinuityRefused extends Error {
  constructor(reason, msg) {
    super(msg);
    if (!CONTINUITY_REASONS.includes(reason)) throw new TypeError(`unknown continuity reason ${reason}`);
    this.name = 'BlockContinuityRefused'; this.exitCode = 67; this.reason = reason;
  }
}

/**
 * THE COMPUTED SITE HOLDS EVERY BLOCK FROM `from` TO ITS HEAD, AS ONE CHAIN. Checked by the full
 * re-verify on its own, whatever path built the inputs. `from` is the follower record's recorded
 * start, or genesis once the history below it is complete (lib/record-start.mjs `continuityFrom`).
 * The site's lowest block is at or below `from` and never below genesis; each height from there
 * to the highest block appears exactly once; each block's `parentArchiveRoot` is the
 * `archiveRoot` of the block below it; and every transaction row sits in a block the site holds.
 * TRANSACTION PRESENCE, per block: a block states `totalManaUsed` and a `transactions` list; one
 * that used gas lists at least one transaction; every transaction a block lists has a row in that
 * block; and every row is listed by its block. Throws BlockContinuityRefused (exit 67), naming
 * what is missing.
 */
export function assertBlockContinuity(snapshot, from) {
  const byNumber = new Map();
  let low = Infinity, top = -Infinity;
  for (const b of snapshot?.blocks ?? []) {
    if (!Number.isSafeInteger(b?.number)) throw new BlockContinuityRefused('bad-height', 'a block has no whole-number height');
    if (byNumber.has(b.number)) throw new BlockContinuityRefused('repeated-height', `block ${b.number} appears twice`);
    byNumber.set(b.number, b);
    if (b.number < low) low = b.number;
    if (b.number > top) top = b.number;
  }
  if (!byNumber.size) throw new BlockContinuityRefused('no-block', 'the computed site holds no block');
  if (low < GENESIS_BLOCK) {
    throw new BlockContinuityRefused('below-genesis', `the computed site holds block ${low}, below genesis block ${GENESIS_BLOCK}`);
  }
  if (low > from) {
    throw new BlockContinuityRefused('above-start', `the computed site starts at block ${low}, above block ${from}, `
      + `where continuity is required from`);
  }
  const missing = [];
  for (let n = low; n <= top && missing.length < 10; n++) if (!byNumber.has(n)) missing.push(n);
  if (missing.length) {
    throw new BlockContinuityRefused('missing-height', `the computed site ${low}..${top} has no block at `
      + `${missing.join(', ')}${missing.length === 10 ? ', …' : ''}`);
  }
  for (let n = low + 1; n <= top; n++) {
    const b = byNumber.get(n), prev = byNumber.get(n - 1);
    if (!b.parentArchiveRoot || !prev.archiveRoot || b.parentArchiveRoot !== prev.archiveRoot) {
      throw new BlockContinuityRefused('broken-link', `block ${n} does not link to block ${n - 1} (parentArchiveRoot `
        + `${b.parentArchiveRoot ?? 'absent'}, archiveRoot ${prev.archiveRoot ?? 'absent'})`);
    }
  }
  const rowsByBlock = new Map();
  for (const t of snapshot.transactions ?? []) {
    if (!byNumber.has(t?.blockNumber)) {
      throw new BlockContinuityRefused('row-outside', `transaction ${String(t?.txHash).slice(0, 18)}… is in block `
        + `${t?.blockNumber}, which the computed site does not hold`);
    }
    const k = String(t.txHash).toLowerCase();
    if (!rowsByBlock.has(t.blockNumber)) rowsByBlock.set(t.blockNumber, new Set());
    rowsByBlock.get(t.blockNumber).add(k);
  }
  // TRANSACTION PRESENCE, per block (never only heights and links).
  for (const [n, b] of byNumber) {
    if (b.totalManaUsed === undefined || b.totalManaUsed === null || !Array.isArray(b.transactions)) {
      throw new BlockContinuityRefused('block-transactions-unverifiable', `block ${n} states no totalManaUsed or `
        + 'transactions list, so its transactions cannot be checked');
    }
    const listed = new Set(b.transactions.map((x) => String(x).toLowerCase()));
    if (!/^0x0*$|^0$/.test(String(b.totalManaUsed)) && listed.size === 0) {
      throw new BlockContinuityRefused('block-transactions-missing', `block ${n} used gas (totalManaUsed `
        + `${String(b.totalManaUsed).slice(0, 34)}) and lists no transaction`);
    }
    const rows = rowsByBlock.get(n) ?? new Set();
    for (const x of listed) {
      if (!rows.has(x)) {
        throw new BlockContinuityRefused('transaction-row-missing', `block ${n} lists transaction ${x.slice(0, 18)}…, `
          + 'which has no row');
      }
    }
    for (const x of rows) {
      if (!listed.has(x)) {
        throw new BlockContinuityRefused('row-not-in-block', `transaction ${x.slice(0, 18)}… has a row in block ${n}, `
          + 'which does not list it');
      }
    }
  }
}

/** The transactions a computed delta holds because their files are there with other bytes than their rows name. */
const archiveFilesReplaced = (d) => Object.keys(d?.manifest?.pending?.replacing ?? {});

const setName = (dir) => basename(String(dir).replace(/\/+$/, '')).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || '_';

/**
 * One full re-verify: `load()` gives `{ d, gate, historyDirs, redecidedDirs }` (computed with NO
 * base); every store-body row of `d.snapshot` is verified by `gate.verify`; and a result record is
 * written to `recordDir` WHATEVER happens: a refusal (exit 65), a site that does not hold every
 * block from the recorded start (genesis once the history below it is complete) to its head, or
 * whose recorded start or floor does not hold (exit 67), a refused input or a crash (its exit
 * code, 1 by default) are recorded, never lost. `initialiseFloor` is the explicit, logged
 * first-run operation that establishes the floor where no record states one yet. Returns the record. A failure to write the
 * record itself throws (RecordDirRefused, or the fs error): the reader then sees no new record.
 */
export async function runReverify({ chain, recordDir, load, now = () => new Date(), verifyRows = verifyStoreBodies,
                                    initialiseFloor = false }) {
  const rec = { format: REVERIFY_FORMAT, chain, startedAt: now().toISOString(), endedAt: null,
                exitCode: 1, error: null, generation: null, fromBlock: null, range: null,
                sets: { history: [], redecided: [] }, verifier: null,
                traceFiles: null, storeBodyRows: 0, refusalCount: 0, refusals: [],
                recordStart: null, recordStartOrigin: null, historyBelow: null, continuityFrom: null,
                errorReason: null, floorInitialised: false };
  // THE FLOOR (lib/record-start.mjs, lib/reverify-record.mjs readFloorHistory), from EVERY record
  // this unit wrote: last.json AND runs/. It fails closed: an absent floor is refused unless this is
  // the explicit first-run initialisation, and an unreadable one is always refused. What it states
  // is carried into THIS record first, whatever happens below.
  let floor;
  try { floor = readFloorHistory(recordDir, chain); } catch (e) { floor = { state: 'unreadable', why: `${e?.name}: ${e?.message}` }; }
  if (floor.state === 'ok') {
    rec.recordStartOrigin = floor.origin;
    rec.recordStart = floor.lowest;
    rec.historyBelow = floor.complete ? 'complete' : null;
  }
  try {
    const { d, gate, historyDirs = [], redecidedDirs = [], fromBlock = null, recordStart = null } = await load();
    rec.sets = { history: historyDirs.map(setName), redecided: redecidedDirs.map(setName) };
    rec.fromBlock = Number.isSafeInteger(fromBlock) && fromBlock >= 0 ? fromBlock : null;
    rec.generation = `r${sha256(JSON.stringify(d.snapshot, null, 1) + '\n').slice(0, 12)}`;
    rec.range = blockRange(d.snapshot);
    // What this run could hold the archive's files to: `noDigest` of them it could NOT check.
    const held = d.manifest?.traceDigests;
    if (held) rec.traceFiles = { checked: held.seal + held.row, noDigest: held.none };
    if (!rec.range) throw new ReverifyRefused('the computed site covers no block, so nothing was verified', 66);
    // THE ARCHIVE'S FILES ARE THE BYTES THEIR ROWS NAME. The delta holds such a row back with every
    // block above it, so the rest would verify, over a shorter site, and look green. This run is the one
    // that reads every file in full (a tick with a read record doesn't), so it says so and fails.
    const other = archiveFilesReplaced(d);
    if (other.length) {
      throw new ReverifyRefused(`${other.length} transaction(s) whose files in the archive are not the bytes their rows name: `
        + other.slice(0, 8).join(' '), 66);
    }
    if (!gate?.verify) throw new ReverifyRefused('no verifier (--runtime): a full re-verify cannot pass without one', 2);
    const pin = gate.verify.pin ?? {};
    const ident = (x) => String(x ?? '').replace(/[^A-Za-z0-9._/-]/g, '_').slice(0, 128) || '_';
    rec.verifier = { repo: ident(pin.repo), rev: ident(pin.rev), bodyStoreSha256: ident(pin.bodyStoreSha256) };
    // CONTINUITY, before any body is read: a site with a block missing below its head is not
    // verified at all, however its rows would fare. It runs from the follower record's recorded
    // start (genesis once the history below it is complete), which is never raised.
    const rsProblems = recordStartProblems(recordStart);
    if (rsProblems.length) {
      throw new BlockContinuityRefused('record-start-missing', `the follower record states no well-formed recorded start: ${rsProblems.join('; ')}`);
    }
    // The record's ORIGINAL start (before any explicit lowering), and its lowerings as one chain.
    const origin = recordStart.lowered.length ? recordStart.lowered[0].from : recordStart.block;
    for (let i = 0; i < recordStart.lowered.length; i++) {
      const x = recordStart.lowered[i];
      const from = i === 0 ? origin : recordStart.lowered[i - 1].to;
      const last = i === recordStart.lowered.length - 1;
      if (x.from !== from || (last && x.to !== recordStart.block)) {
        throw new BlockContinuityRefused('lowering-inconsistent', `the recorded start's lowerings do not run from block `
          + `${origin} to block ${recordStart.block} as one chain`);
      }
    }
    if (floor.state === 'unreadable') {
      throw new BlockContinuityRefused('floor-unreadable', `this unit's records cannot be read for the floor: ${floor.why}`);
    }
    if (floor.state === 'absent') {
      if (!initialiseFloor) {
        throw new BlockContinuityRefused('floor-absent', 'no record of this unit states a floor yet; only the explicit '
          + 'first-run initialisation (--initialise-floor) may establish it');
      }
      rec.floorInitialised = true;
      console.error(`site-publish reverify: floor INITIALISED for ${chain}: recorded start ${recordStart.block}, origin ${origin}, `
        + `history below ${recordStart.history}`);
    } else {
      if (initialiseFloor) {
        throw new BlockContinuityRefused('floor-exists', `a floor already exists (origin ${floor.origin}); --initialise-floor `
          + 'establishes it only the first time');
      }
      if (origin !== floor.origin) {
        throw new BlockContinuityRefused('start-origin-moved', `the recorded start's origin is block ${origin}, but this `
          + `unit's records state ${floor.origin}: it is set once`);
      }
      if (recordStart.block > floor.lowest) {
        throw new BlockContinuityRefused('start-raised', `the recorded start moved UP, from block ${floor.lowest} to `
          + `${recordStart.block}: it is never raised`);
      }
      if (floor.complete && recordStart.history !== 'complete') {
        throw new BlockContinuityRefused('history-uncompleted', 'the history below the recorded start was complete and no longer is');
      }
    }
    rec.recordStartOrigin = origin;
    rec.recordStart = recordStart.block;
    rec.historyBelow = recordStart.history;
    rec.continuityFrom = continuityFrom(recordStart);
    assertBlockContinuity(d.snapshot, rec.continuityFrom);
    // FULL, EXPLICITLY: `previous: null`, whatever the caller's gate holds. The shared verifier may
    // skip a row an earlier verified run recorded (the tick's incremental rule); this run never does.
    const { verify, readRetained, fetchBody, concurrency } = gate;
    // C1: EVERY store-body row is FETCHED from the store on this run. No seal covers a retained
    // copy (a re-decided set's seal covers ct/ and sources/; the follower's bodies/ has none), so a
    // retained copy is CHECKED against the store's bytes, byte for byte, and never stands in for
    // them: a copy that differs is a refusal (retained-copy-differs).
    const retained = typeof readRetained === 'function' ? readRetained : () => null;
    const againstStore = async (txHash, bytes) => {
      const kept = retained(txHash);
      if (kept !== null && Buffer.compare(Buffer.from(kept), Buffer.from(bytes)) !== 0) {
        throw Object.assign(new Error('the retained copy differs from the store'), { outcome: 'retained-copy-differs' });
      }
      return verify(txHash, bytes);
    };
    againstStore.pin = verify.pin;
    const { checked, failures, skipped = 0 } = await verifyRows(d.snapshot.transactions,
      { verify: againstStore, readRetained: () => null, fetchBody, concurrency, previous: null });
    // A full run skips NOTHING: a verifier that reports a skipped row was handed a record to
    // trust, so the run is refused rather than recorded as covering what it did not read.
    if (skipped !== 0) throw new ReverifyRefused(`the verifier skipped ${skipped} row(s); a full re-verify skips none`, 66);
    rec.storeBodyRows = checked;
    rec.refusalCount = failures.length;
    rec.refusals = failures.slice(0, MAX_LISTED_REFUSALS).map((f) => ({
      txHash: String(f.txHash).toLowerCase(), blockNumber: f.blockNumber,
      why: String(f.why).replace(/[^A-Za-z0-9 ._:()/-]/g, '_').slice(0, 80) || '_' }));
    // A run that checked NO store-body row covered nothing: never green.
    rec.exitCode = failures.length ? 65 : checked === 0 ? 66 : 0;
    if (!failures.length && checked === 0) rec.error = 'ReverifyRefused';
  } catch (e0) {
    // ONE ANSWER FOR ONE FINDING: a continuity refusal the delta raised while building the inputs
    // is recorded exactly as the run's own continuity check records it (exit 67, its reason).
    const e = e0 instanceof InputRefused && e0.continuityReason
      ? new BlockContinuityRefused(e0.continuityReason, e0.message) : e0;
    rec.exitCode = Number.isSafeInteger(e?.exitCode) && e.exitCode > 0 && e.exitCode < 256 ? e.exitCode : 1;
    rec.error = /^[A-Za-z0-9_]{1,64}$/.test(e?.name ?? '') ? e.name : 'Error';
    rec.errorReason = e instanceof BlockContinuityRefused ? e.reason : null;
    console.error(`site-publish reverify: ${rec.error}: ${e?.message ?? e}`);
  }
  rec.endedAt = now().toISOString();
  writeReverifyRecord(recordDir, rec);
  return rec;
}

/**
 * The full re-verify's inputs from its flags (`reverify …` minus --chain/--record): the delta's
 * inputs with NO base, history bodies always fetched, and refusals for --base/--out/--recheck and
 * --refused-input. Exported so the selftest runs the real loader over real sealed sets.
 */
export function reverifyLoader(rest) {
  const a = parseArgs(rest);
  return async () => {
    // The unit's script stopped before it could start the run (an unsafe input path, a missing
    // file): recorded as a failed run, so it is never only a record that did not appear.
    if (typeof a['refused-input'] === 'string') {
      throw new ReverifyRefused(`the unit refused its inputs before the run: ${a['refused-input']}`, 66);
    }
    // FULL: no previous run's record may excuse a row, and nothing is written but the record.
    for (const f of ['--base', '--recheck', '--out', '--bodies', '--read-record']) {
      if (rest.includes(f)) throw new ReverifyRefused(`${f} is not accepted: a full re-verify ignores every earlier run, reads bodies only from the producers' own copies or the store, and writes only its record`, 2);
    }
    if (!a.snapshot || !a.mirror || !a.instance) throw new ReverifyRefused('--snapshot, --mirror and --instance are required', 2);
    const concurrency = Number(a.concurrency ?? 6);
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64) throw new ReverifyRefused('--concurrency is not 1..64', 2);
    const load = () => loadDeltaInputs(a, rest, null, { historyBodies: false });
    let inputs = await load();
    // A file being replaced just now (`archiveFilesReplaced`) is whole a moment later: read once more.
    if (!inputs.error && archiveFilesReplaced(inputs.d).length) inputs = await load();
    if (inputs.error) throw new ReverifyRefused('an input flag was refused', inputs.error);
    return { ...inputs, fromBlock: Number(a['from-block'] ?? 0), gate: { ...inputs.gate, concurrency } };
  };
}

/**
 * The inputs `delta` and `reverify` share: the follower, the sealed histories and re-decided sets,
 * the computed delta, and the body gate (retained bodies, the store, the pinned verifier). Returns
 * `{ d, gate, error }`, `error` an exit code for a refused flag.
 */
async function loadDeltaInputs(a, rest, base, { historyBodies = true, replacingState = null, lateLimit = null, reader = readEverything } = {}) {
  const follower = loadFollower(a.snapshot);
  // REPEATABLE: the history below the follower, then any sealed fill of its holes.
  const historyDirs = repeated(rest, '--history');
  const history = historyDirs.length
    ? historyDirs.map((dir) => readSealedHistory(dir).snap) : null;
  const redecided = repeated(rest, '--redecided').map((dir) => readSealedRedecidedSet(dir, reader));
  const d = computeDelta({ follower, history, redecided, mirrorDir: a.mirror,
                           instance: a.instance,
                           fromBlock: Number(a['from-block'] ?? 0), base,
                           slug: typeof a.slug === 'string' ? a.slug : '', replacingState, lateLimit, reader });
  // Store bodies: the producers' retained copies first (the follower's and each set's
  // `bodies/`, plus any --bodies), then the store itself when --store-base is given.
  // A history's bodies/ is NOT part of its seal, so the full re-verify never reads it
  // (`historyBodies: false`): every history body is fetched from the store again.
  const bodyDirs = [join(a.snapshot, 'bodies'), ...(historyBodies ? historyDirs.map((x) => join(x, 'bodies')) : []),
    ...repeated(rest, '--redecided').map((x) => join(x, 'bodies')), ...repeated(rest, '--bodies')];
  let fetchBody = null;
  if (typeof a['store-base'] === 'string') {
    const why = storeUrlRefusal(a['store-base']);
    if (why) { console.error(`site-publish: --store-base refused: ${why}`); return { error: 2 }; }
    const p = follower.provenance ?? {};
    const storePath = `aztec-${p.l1ChainId}-${p.rollupVersion}-${String(p.rollupAddress).toLowerCase()}`;
    fetchBody = storeBodyFetcher(a['store-base'], storePath);
  }
  const verify = typeof a.runtime === 'string' ? await loadRuntimeVerifier(a.runtime) : null;
  return { d, gate: { verify, readRetained: retainedBodyReader(bodyDirs), fetchBody }, historyDirs,
           redecidedDirs: repeated(rest, '--redecided'), recordStart: follower.recordStart ?? null };
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const a = parseArgs(rest);
  if (cmd === 'delta') {
    if (!a.snapshot || !a.mirror || !a.instance || !a.out) {
      console.error('usage: delta --snapshot DIR --mirror DIR --instance I --out DIR '
        + '[--history DIR]... [--redecided DIR]... [--runtime DIR] [--bodies DIR]... [--store-base URL] '
        + '[--from-block N] [--base MANIFEST] [--replacing-state FILE] [--late-limit N] [--read-record FILE]');
      return 2;
    }
    const lateLimit = a['late-limit'] === undefined ? null : Number(a['late-limit']);
    if (lateLimit !== null && (a['late-limit'] === true || !Number.isSafeInteger(lateLimit) || lateLimit < 1)) {
      console.error('site-publish: --late-limit takes a whole number of 1 or more');
      return 2;
    }
    if (rest.includes('--recheck')) {
      // Marker files were accepted once; a file says what its writer chose. Only bytes verified
      // here count, so a marker is refused outright rather than silently ignored.
      console.error('site-publish: --recheck is not accepted: store bodies are verified at publish '
        + '(--runtime, --bodies, --store-base), and no marker file counts as evidence');
      return 2;
    }
    const base = a.base && existsSync(a.base) ? readJson(a.base) : null;
    // THE RUNS IN A ROW (lib/stated-bytes.mjs): read before the holds are decided, rewritten once
    // they are, whether or not this run publishes; a run that fails before them leaves it as it is.
    const statePath = typeof a['replacing-state'] === 'string' ? a['replacing-state'] : null;
    const state = statePath ? readReplacingState(statePath) : null;
    // WHAT WAS READ BEFORE isn't read again (lib/read-record.mjs), and the containers are listed for
    // the ingest, not copied. Kept as soon as the inputs are read: a run that fails later has read them.
    if (a['read-record'] === true) { console.error('site-publish: --read-record takes a file'); return 2; }
    const record = typeof a['read-record'] === 'string' ? openReadRecord(a['read-record']) : null;
    if (record?.problem) console.error(`site-publish: NOTICE: the read record ${record.problem}; every file is read`);
    const { d, gate, error } = await loadDeltaInputs(a, rest, base, { replacingState: state ? state.entries : null, lateLimit,
                                                                      reader: record ?? readEverything });
    if (error) return error;
    if (statePath) writeReplacingState(statePath, d.replacingNext);
    record?.save();
    const replacingStateSaid = !statePath ? REPLACING_NOT_KEPT
      : state.problem ? `written fresh: ${state.problem}` : 'kept';
    await publishDelta(a.out, d, { ...gate, previousBodyVerifier: base?.bodyVerifier }, { listContainers: record !== null });
    const bv = d.manifest.bodyVerifier;
    console.log(JSON.stringify({ ...d.manifest,
                                 bodyVerifier: bv && { rev: bv.rev, generation: bv.generation, checked: bv.checked, skipped: bv.skipped },
                                 newTransactions: d.manifest.newTransactions.length,
                                 newBlocks: d.manifest.newBlocks.length,
                                 redecided: d.manifest.redecided.length,
                                 traced: d.manifest.traced.length,
                                 ...(record ? { filesRead: record.count } : {}),
                                 replacingState: replacingStateSaid }));
    // AN UNREADABLE STATE FILE IS NAMED, never a silent new start; it has been written fresh, so the
    // next run counts again from this one.
    if (state?.problem) {
      console.error(`site-publish: ERROR: the replacing state ${state.problem}; it was written fresh from `
        + 'this run, so its counts started again at 1');
      return 1;
    }
    // A replacement is brief: the same transaction held as replacing in REPLACING_RUNS_ERROR runs
    // in a row is not one, and is an error (the delta is still written: the hold is safe).
    const stuck = replacingTooLong(d.manifest);
    if (stuck.length) {
      console.error(`site-publish: ERROR: ${stuck.length} transaction(s) held as "${REPLACING_NOTE}" in `
        + `${REPLACING_RUNS_ERROR} or more runs in a row; the archive's files are not the bytes their rows `
        + `name: ${stuck.slice(0, 8).join(' ')}`);
      return 1;
    }
    return 0;
  }
  if (cmd === 'audit') {
    if (!a.tree || !a.snapshot || !a.chain) {
      console.error('usage: audit --tree DIR --snapshot SNAPDIR --chain SLUG [--history DIR]...');
      return 2;
    }
    const histories = repeated(rest, '--history').map((dir) => readSealedHistory(dir).snap);
    const r = auditTree({ treeDir: a.tree, follower: loadFollower(a.snapshot), histories,
                          chain: a.chain });
    console.log(JSON.stringify({ manifests: r.manifests, tracedRows: r.tracedRows,
                                 recorded: r.recorded, problems: r.problems.length }));
    if (r.problems.length) throw new TreeAuditFailed(r.problems);
    return 0;
  }
  if (cmd === 'reverify') {
    if (!isChainName(a.chain) || typeof a.record !== 'string') {
      console.error('usage: reverify --chain CHAIN --record DIR --snapshot DIR --mirror DIR --instance I '
        + '--runtime DIR [--history DIR]... [--redecided DIR]... [--bodies DIR]... [--store-base URL] '
        + '[--from-block N] [--slug S] [--concurrency N] [--initialise-floor] | reverify --chain CHAIN --record DIR --refused-input WHY');
      return 2;
    }
    const rec = await runReverify({ chain: a.chain, recordDir: a.record, load: reverifyLoader(rest),
                                    initialiseFloor: rest.includes('--initialise-floor') });
    console.log(JSON.stringify({ chain: rec.chain, exitCode: rec.exitCode, error: rec.error,
      generation: rec.generation, range: rec.range, traceFiles: rec.traceFiles, storeBodyRows: rec.storeBodyRows,
      refusalCount: rec.refusalCount }));
    return rec.exitCode;
  }
  console.error('usage: site-publish.mjs delta|audit|reverify …');
  return 2;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (e) {
    console.error(`site-publish: ${e.name}: ${e.message}`);
    process.exit(e.exitCode ?? 1);
  }
}
