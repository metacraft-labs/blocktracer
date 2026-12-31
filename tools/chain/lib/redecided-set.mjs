// redecided-set.mjs — the SEALED RE-DECIDED SET (Chain-Data-Ingestion §6.2 ⑥): rows that
// replace named rows of a follower snapshot or a sealed history for exactly the listed
// transactions, with their containers, under one seal.
//
// One module, read by both sides: `ingest-range.mjs --redecide` writes and seals a set,
// `site-publish.mjs delta --redecided DIR` reads it. The seal's rules and the "may this row
// be replaced" predicate live here ONCE, so the writer's selection and the reader's
// acceptance cannot drift apart (Verification-Harness-Traps: one predicate, one function).
//
// Layout:
//
//   DIR/snapshot.json   { format: REDECIDED_FORMAT, chain, input, select, provenance,
//                         runtimeCommit, transactions: [row…] }
//   DIR/ct/<hash>.ct, DIR/sources/<hash>.json   for each traced row
//   DIR/SEALED.json     { format: REDECIDED_SEAL_FORMAT, sha256, files: {rel: sha256}, … }
//
// A set is never edited after sealing; a different decision is a different set.

import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { listInputFolder, needInputFile, readInputFile } from './input-files.mjs';
import { readEverything } from './read-record.mjs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadavg as osLoadavg } from 'node:os';

import { TRACED_OUTCOMES, classifyRefusal, positionInBlock } from './refusal.mjs';
import { GENERIC_ERROR_CLASSES } from './replay.mjs';
import { runtimeCommitAt } from './runtime-commit.mjs';

export const REDECIDED_FORMAT = 'blocktracer/redecided-set@1';
export const REDECIDED_SEAL_FORMAT = 'blocktracer/redecided-seal@1';

export class RedecidedSetRefused extends Error {
  constructor(msg) { super(msg); this.name = 'RedecidedSetRefused'; this.exitCode = 66; }
}

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/**
 * WHICH ROWS A RE-DECIDED SET MAY REPLACE, by the side the row comes from.
 *
 *   follower  `runtime-refused`: the runtime revision that recorded it is the thing that
 *             was wrong (v5-era decode errors, a since-fixed path fault).
 *             `runtime-budget-exceeded`: the replay ran out of its time budget, which is a
 *             fact about that run and not about the transaction; `ingest-range --redecide`
 *             retries it, with `--replay-budget-s` raised when the operator chooses. A traced row, a
 *             private-only row, or any other member is the follower's own current answer
 *             and is never overwritten from outside it.
 *   history   `not-attempted` (listed, not replayed) or `withheld-no-terms` (sealed before
 *             the store was cleared on 2026-12-16): the history pass never replays, so
 *             these are the rows the replay exists for. And `runtime-budget-exceeded`, which
 *             `ingest-range --replay` writes on this side when a replay runs out of time.
 *   both      `not-first-in-block` (Chain-Data-Ingestion §6.2 ⑥, as amended for
 *             L6, intra-block replay). The reason it recorded — the runtime could replay
 *             only index 0 — no longer holds once the intra-block overlay ships, which is the
 *             "gate since lifted" case. The member is retired (`chain-snapshot@4` prohibits
 *             it) and its rows exist only in older snapshots and sealed histories, which are
 *             never rewritten, so ⑥ is the only way they are replaced.
 *
 * EVERY OTHER untraced member, on either side, stays non-replaceable: a set naming such a row
 * is refused whole.
 */
export const REDECIDABLE = Object.freeze({
  // `not-attempted` on the follower side: a row whose body the node had pruned and whose store
  // was never asked (selection `store-unasked`). The run did not look; a re-run that asks does.
  follower: Object.freeze(['runtime-refused', 'runtime-budget-exceeded', 'not-first-in-block',
    'not-attempted', 'l1-to-l2-message-unseedable']),
  // `l1-to-l2-message-unseedable` on both sides: repairable by a runtime that can seed the
  // message. Only the two GATED selections below pick it (SELECTION_NEEDS), so no ordinary run
  // re-runs these rows before a reviewed runtime can answer them.
  history: Object.freeze(['not-attempted', 'withheld-no-terms', 'runtime-budget-exceeded',
    'not-first-in-block', 'l1-to-l2-message-unseedable']),
});

export function isRedecidable(row, side) {
  const allowed = REDECIDABLE[side];
  if (!allowed) throw new Error(`isRedecidable: unknown side ${side}`);
  return !TRACED_OUTCOMES.includes(row?.outcome) && allowed.includes(row?.refusalReason);
}

/** Every file a sealed set must hold: each traced row's container, and its sources when
 *  the row names them. */
function requiredFiles(set) {
  const need = [];
  for (const t of set.transactions ?? []) {
    if (TRACED_OUTCOMES.includes(t.outcome)) need.push(`ct/${t.txHash}.ct`);
  }
  return need;
}

function listFiles(dir) {
  const out = [];
  for (const sub of ['ct', 'sources']) {
    for (const f of listInputFolder(join(dir, sub))) out.push(`${sub}/${f}`);
  }
  return out;
}

/** Seal DIR. Refuses an already-sealed directory, a set with any row still undecided
 *  (`not-attempted`), and a traced row whose container is not on disk. */
export function sealRedecidedSet(dir, { sealedAt = new Date().toISOString() } = {}) {
  const sealPath = join(dir, 'SEALED.json');
  if (existsSync(sealPath)) throw new RedecidedSetRefused(`${dir} is already sealed`);
  const bytes = readFileSync(join(dir, 'snapshot.json'));
  const set = JSON.parse(bytes);
  if (set.format !== REDECIDED_FORMAT) {
    throw new RedecidedSetRefused(`${dir}/snapshot.json is ${set.format}, not ${REDECIDED_FORMAT}`);
  }
  const open = (set.transactions ?? []).filter((t) => t.outcome === 'not-attempted');
  if (open.length) {
    throw new RedecidedSetRefused(`${open.length} row(s) are still not-attempted (first: `
      + `${open[0].txHash}); a set is sealed only when every row it lists is decided`);
  }
  const missing = requiredFiles(set).filter((rel) => !existsSync(join(dir, rel)));
  if (missing.length) {
    throw new RedecidedSetRefused(`traced row(s) with no container on disk: ${missing.slice(0, 5).join(', ')}`);
  }
  const files = {};
  for (const rel of listFiles(dir)) files[rel] = sha256(readFileSync(join(dir, rel)));
  const seal = {
    format: REDECIDED_SEAL_FORMAT, sha256: sha256(bytes), files, sealedAt,
    rows: set.transactions.length, chain: set.chain ?? null,
    runtimeCommit: set.runtimeCommit ?? null,
  };
  writeFileSync(`${sealPath}.tmp`, JSON.stringify(seal, null, 1) + '\n');
  renameSync(`${sealPath}.tmp`, sealPath);
  return seal;
}

/** Read a sealed set, verifying the seal over the rows AND every file. `files` says what was read:
 *  `{ "ct/<tx>.ct": { sha256, bytes }, … }`, so that a later use of a file can be compared. `reader`
 *  says how a file's digest is got: read (the default), or known from an earlier run (lib/read-record.mjs). */
export function readSealedRedecidedSet(dir, reader = readEverything) {
  const sealPath = join(dir, 'SEALED.json');
  const sealBytes = readInputFile(sealPath);
  if (sealBytes === null) {
    throw new RedecidedSetRefused(`${dir} has no SEALED.json: a re-decided set is joined only `
      + `once ingest-range.mjs --redecide has decided every row and sealed it`);
  }
  const seal = JSON.parse(sealBytes);
  if (seal.format !== REDECIDED_SEAL_FORMAT) {
    throw new RedecidedSetRefused(`${sealPath} is ${seal.format}, not ${REDECIDED_SEAL_FORMAT}`);
  }
  const bytes = needInputFile(join(dir, 'snapshot.json'));
  if (sha256(bytes) !== seal.sha256) {
    throw new RedecidedSetRefused(`${dir}/snapshot.json does not match its seal; a sealed set `
      + `is never edited, only re-made`);
  }
  const set = JSON.parse(bytes);
  if (set.format !== REDECIDED_FORMAT) {
    throw new RedecidedSetRefused(`${dir}/snapshot.json is ${set.format}, not ${REDECIDED_FORMAT}`);
  }
  const onDisk = listFiles(dir);
  const sealed = Object.keys(seal.files ?? {});
  const extra = onDisk.filter((f) => !(f in seal.files));
  const absent = sealed.filter((f) => !onDisk.includes(f));
  if (extra.length || absent.length) {
    throw new RedecidedSetRefused(`${dir}: files differ from the seal (unsealed `
      + `${extra.slice(0, 3).join(', ') || 'none'}; missing ${absent.slice(0, 3).join(', ') || 'none'})`);
  }
  const files = {};
  for (const rel of sealed) {
    files[rel] = reader.digest(join(dir, rel));
    if (files[rel] === null) throw new RedecidedSetRefused(`${dir}/${rel} is not there any more`);
    if (files[rel].sha256 !== seal.files[rel]) {
      throw new RedecidedSetRefused(`${dir}/${rel} does not match its seal`);
    }
  }
  const unsealedContainer = requiredFiles(set).filter((rel) => !(rel in seal.files));
  if (unsealedContainer.length) {
    throw new RedecidedSetRefused(`${dir}: traced row(s) whose container the seal does not `
      + `cover: ${unsealedContainer.slice(0, 3).join(', ')}`);
  }
  return { set, seal, dir, files };
}

// ── which rows, and what a row waits as (shared by ingest-range --redecide and the delta) ──

/** WHICH ROWS a re-decide run is for (`ingest-range.mjs --redecide --select`). Every pick
 *  goes through `isRedecidable`, the predicate the site delta refuses a set with, so a run
 *  cannot select a row the delta would then refuse. */
//
// NO SELECTION TESTS `firstInBlock` ANY MORE (L6). Each used to, because the runtime could
// replay index 0 only, so a pick at any other index would have been refused again. The
// runtime now replays every index, so the history pass seals an index-k row `not-attempted`
// like an index-0 one and ⑥ decides it (Chain-Data-Ingestion §6.2 ⑤, as amended).
//
// `history-undecided` therefore EXCLUDES `not-first-in-block`, which `isRedecidable` admits on
// the history side: those rows are the two `not-first-in-block` selections' population, and a
// row picked by two selections would be re-decided twice into two sets.
const isNotFirstInBlock = (t) => t?.refusalReason === 'not-first-in-block';
const isOverBudget = (t) => t?.refusalReason === 'runtime-budget-exceeded';
const isL1ToL2 = (t) => t?.refusalReason === 'l1-to-l2-message-unseedable';
export const REDECIDE_SELECTIONS = Object.freeze({
  'generic-error': {
    side: 'follower',
    pick: (t) => isRedecidable(t, 'follower') && !isNotFirstInBlock(t)
      && GENERIC_ERROR_CLASSES.includes(t.refusal),
  },
  'history-undecided': {
    side: 'history',
    pick: (t) => isRedecidable(t, 'history') && !isNotFirstInBlock(t) && !isOverBudget(t) && !isL1ToL2(t),
  },
  // THE ROWS A REPLAY RAN OUT OF TIME ON, one selection per side. A budget is a fact about the
  // run, so these are retried, usually with a larger `--replay-budget-s`. `history-undecided`
  // excludes them for the reason it excludes `not-first-in-block`: one row, one selection.
  'budget-exceeded': {
    side: 'follower',
    pick: (t) => isOverBudget(t) && isRedecidable(t, 'follower'),
  },
  'history-budget-exceeded': {
    side: 'history',
    pick: (t) => isOverBudget(t) && isRedecidable(t, 'history'),
  },
  // L6: the rows a pre-L6 producer recorded `not-first-in-block`, one selection per side.
  'not-first-in-block': {
    side: 'follower',
    pick: (t) => isNotFirstInBlock(t) && isRedecidable(t, 'follower'),
  },
  'history-not-first-in-block': {
    side: 'history',
    pick: (t) => isNotFirstInBlock(t) && isRedecidable(t, 'history'),
  },
  // THE FOLLOWER ROWS NOBODY ASKED THE STORE FOR. The node had pruned the body when the
  // follower first saw the transaction (or the runtime was told it does not exist), and the
  // keyless file store, which serves bodies for the chain's history, was never asked: outcome
  // `pruned`, member `not-attempted`, no `storeOutcome`. Their sentence says "re-running this
  // range with the body proxy asks"; this is that re-run. A row carrying the store's answer is
  // not picked: that row was asked.
  'store-unasked': {
    side: 'follower',
    pick: (t) => isRedecidable(t, 'follower') && t.outcome === 'pruned'
      && t.refusalReason === 'not-attempted' && !t.storeOutcome,
  },
  // THE ROWS THAT READ AN L1-TO-L2 MESSAGE THE REPLAY COULD NOT HOLD, one selection per side.
  // GATED (SELECTION_NEEDS): a run replays them only on a runtime the reviewed
  // runtime-capabilities.json says can seed L1-to-L2 messages. On any other runtime the run
  // replays nothing and writes nothing, and the rows stay as published, pending.
  'l1-to-l2-pending': {
    side: 'follower',
    pick: (t) => isL1ToL2(t) && isRedecidable(t, 'follower'),
  },
  'history-l1-to-l2-pending': {
    side: 'history',
    pick: (t) => isL1ToL2(t) && isRedecidable(t, 'history'),
  },
  // THE ROWS AN OLDER RUNTIME'S HYDRATION BOUND STOPPED. `HydrationDidNotConverge` was raised
  // under a 12-round bound; a transaction that discovers one nested call per round needs more
  // (the mainnet burst at blocks 89,250-89,327 needs 22), and the bound is now 64. Re-run on the
  // current runtime. `generic-error` does not pick these: their class is named, not generic.
  'hydration-unconverged': {
    side: 'follower',
    pick: (t) => isRedecidable(t, 'follower') && t.refusal === 'HydrationDidNotConverge',
  },
});

/** What a selection needs the runtime to be able to do before it may replay anything. */
export const SELECTION_NEEDS = Object.freeze({
  'l1-to-l2-pending': 'l1-to-l2-seeding',
  'history-l1-to-l2-pending': 'l1-to-l2-seeding',
});

export const RUNTIME_CAPABILITIES_PATH = new URL('../runtime-capabilities.json', import.meta.url).pathname;

/** The commit a runtime checkout is at (its OWN git HEAD, or a `.runtime-commit` stamp), or
 *  ''. Re-exported from `runtime-commit.mjs`, the one reader every tool shares. */
export { runtimeCommitAt };

/** '' when `select` may replay on `runtimeCommit`; otherwise why the rows stay pending. */
export function selectionGateProblem(select, runtimeCommit, path = RUNTIME_CAPABILITIES_PATH) {
  const need = SELECTION_NEEDS[select];
  if (!need) return '';
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  if (doc.format !== 'blocktracer/runtime-capabilities@1' || !Array.isArray(doc.runtimes)) {
    throw new RedecidedSetRefused(`${path} is not a blocktracer/runtime-capabilities@1 file`);
  }
  const entry = doc.runtimes.find((r) => r && r.commit === runtimeCommit);
  if (entry && Array.isArray(entry.capabilities) && entry.capabilities.includes(need)) return '';
  return `--select ${select} needs a runtime that can do '${need}', and runtime `
    + `${runtimeCommit || '(unknown commit)'} is not listed with it in ${path}: the rows stay `
    + 'pending as published, and nothing is replayed or written';
}

/** Fields that are a previous run's JUDGEMENT about a row, beyond the ones `decideRow`
 *  clears: who recorded it and what it concluded. A re-decided row carries none of them;
 *  the previous verdict is kept, whole, under `redecided.from`. */
const PRIOR_VERDICT_FIELDS = ['replayed', 'recordedBy', 'replayedAt', 'replayMs', 'kind',
  'bodyRetained', 'withheldFromPublication'];

export function pendingRedecision(t, select, where) {
  const row = { ...t };
  for (const k of PRIOR_VERDICT_FIELDS) delete row[k];
  delete row.storeOutcome; delete row.storeReason;
  // The old verdict's own words go too: `refusal: 'Error'` beside `not-attempted` would
  // still publish the crash being re-decided. They are kept, whole, under `redecided.from`.
  delete row.refusal; delete row.detail;
  return {
    ...row,
    outcome: 'not-attempted',
    ...classifyRefusal({
      condition: 'historic-range-not-replayed', where,
      narrative: select === 'store-unasked'
        ? `This transaction is ${positionInBlock(t.blockNumber, t.txIndexInBlock)}. The node `
          + `had pruned its body and the keyless transaction file store was not asked when it `
          + `was first seen; a re-run that asks the store is deciding it and has not reached it yet.`
        : `This transaction is ${positionInBlock(t.blockNumber, t.txIndexInBlock)}. `
        + `Its earlier verdict `
        + `(${t.refusalReason ?? t.outcome}${t.refusal ? `, ${t.refusal}` : ''}) is being `
        + `re-decided on the current runtime and the run has not reached it yet.` }),
    redecided: {
      select,
      from: { outcome: t.outcome ?? null, refusalReason: t.refusalReason ?? null,
              refusal: t.refusal ?? null, recordedBy: t.recordedBy ?? null,
              bodySource: t.bodySource ?? null,
              detail: typeof t.detail === 'string' ? t.detail.slice(0, 300) : null },
    },
  };
}

/** A follower row that a re-decide run exists for and that no joined set has answered yet.
 *  The site delta publishes it as `pendingRedecision(t, 'generic-error', …)` and not as the
 *  generic `runtime-refused` verdict the old runtime gave it (Chain-Data-Ingestion §6.2 ⑥):
 *  that verdict is the thing being re-decided, and publishing it would state as the chain's
 *  answer what is known to be one runtime revision's crash. */
export const awaitsRedecision = (t) => REDECIDE_SELECTIONS['generic-error'].pick(t);

/** ROWS LEFT PENDING (`ingest-range.mjs --redecide --leave-pending A,B`): a row this runtime
 *  refused by one of the named runtime classes is left OUT of the sealed set, because a later
 *  runtime or module can answer it and a sealed set can neither be topped up nor joined
 *  beside a second set for the same transaction. Its follower row keeps waiting for
 *  re-decision (`awaitsRedecision`), so the delta publishes it as `not-attempted`. Returns the
 *  rows to seal and a record of each one left out (kept in the set, under the seal). */
export function leavePending(rows, classes) {
  const names = new Set(classes ?? []);
  const kept = [], left = [];
  for (const t of rows) {
    if (names.size && t.outcome === 'refused' && names.has(t.refusal)) {
      left.push({ txHash: t.txHash, blockNumber: t.blockNumber, txIndexInBlock: t.txIndexInBlock,
        refusal: t.refusal, refusalReason: t.refusalReason ?? null,
        runtimeCommit: t.redecided?.runtimeCommit ?? null });
    } else kept.push(t);
  }
  return { kept, left };
}

/** THE ADMISSION WINDOW (`ingest-range.mjs --redecide --admit-for S`): a run may START a row
 *  only until `admitUntilMs`; a row already replaying is never interrupted. A step with a time
 *  cap (a 50-minute turn) closes admission early enough for its in-flight rows to finish, so
 *  the cap throws no decided work away. `admitUntilMs` of Infinity (no `--admit-for`) never
 *  closes. */
export const admissionOpen = (admitUntilMs, nowMs = Date.now()) => nowMs < admitUntilMs;

/** `--max-load5 L` as given on the command line: a finite number >= 0 (0, the default, means
 *  no bound). Anything else is refused rather than read as NaN, because `admitWhenLoadBelow`
 *  treats a non-positive bound as "no bound" and a typo would silently switch the throttle off. */
export function parseMaxLoad5(raw) {
  const s = String(raw ?? '').trim();
  const v = /^[0-9]+(\.[0-9]+)?$/.test(s) ? Number(s) : NaN;
  if (!Number.isFinite(v)) {
    throw new RangeError(`--max-load5 must be a non-negative number (0 = no bound), got ${JSON.stringify(String(raw))}`);
  }
  return v;
}

/** ADMISSION ON A SHARED HOST: a re-decide worker starts its next row only while the host's
 *  five-minute load average is below `maxLoad5` (`ingest-range.mjs --redecide --max-load5`).
 *  It waits, polling, while the load is at or above it, and returns how many polls it waited
 *  (0 when admitted at once, or when no bound is set). A row already replaying is never
 *  interrupted: the bound throttles starts, which is what a co-tenant's lane needs. */
export async function admitWhenLoadBelow(maxLoad5, { loadavg = osLoadavg, pollMs = 30_000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), stop = () => false,
  onWait = () => {} } = {}) {
  if (!(maxLoad5 > 0)) return 0;
  let waits = 0;
  for (let load5 = loadavg()[1]; load5 >= maxLoad5 && !stop(); load5 = loadavg()[1]) {
    if (waits === 0) onWait(load5);
    waits++;
    await sleep(pollMs);
  }
  return waits;
}

