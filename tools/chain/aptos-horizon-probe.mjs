#!/usr/bin/env node
// aptos-horizon-probe.mjs — how far back each Aptos REST endpoint serves the state a replay
// reads, measured on a fixed ladder of ages and compared against a committed reading.
//
//   node tools/chain/aptos-horizon-probe.mjs [--record]
//
// The Aptos twin of `sui-horizon-probe.mjs`, with the same exit-status contract:
// 0 the committed reading holds (or was recorded), 1 a horizon moved or a control failed,
// 2 no committed reading to compare against (run with --record).
//
// ── WHY A STANDING CHECK ──────────────────────────────────────────────────────────────
//
// Aptos's prestate is read by REST at a ledger version:
// the fork's `aptos move replay` and the module fetch in the recorder's `aptos_replay.rs`
// both read the state at V−1 for a transaction at version V. The protocol needs no
// archive, but an ENDPOINT prunes. The public fullnodes answer `410 version_pruned` below
// their `oldest_ledger_version` and kept about eleven days when this probe was first run
// (measurements/aptos-endpoint-horizon.json); their 410 names a keyless archive that
// reports history from version 0.
// Which endpoint serves which depth decides where a window can be taken, so the reach of
// each is read, committed, and re-read, and a re-read that finds less fails by name.
//
// ── WHAT IS MEASURED, AND WHY THAT IS NOT CIRCULAR ────────────────────────────────────
//
// 1. The ladder maps each AGE (1 h … 2 y, measured back from the archive's ledger
//    timestamp) to the first version of a real block, by an interpolation search on
//    `/blocks/by_height` timestamps against the archive — the only endpoint that can
//    answer an old age. One rung is a fixed version near genesis (1,000,000). Every
//    version asked for is one the chain itself names, so a refusal cannot be an absent
//    version mistaken for a pruned one.
// 2. Each endpoint is asked, at every rung's V−1, for the state a replay would read: the
//    `0x1::account::Account` resource. It is read from the same versioned state store and
//    behind the same ledger-version gate as the `0x1::code::PackageRegistry` the module
//    fetch reads, and it is 443 bytes where the registry is ~960 KB — so the probe costs
//    the endpoint nothing it would notice. The answer is classified: 200 served, 410 with
//    `version_pruned` / `block_pruned` pruned, 404 `version_not_found` absent, anything
//    else an error (a rung not measured is never read as either verdict).
// 3. The endpoint's self-report (`oldest_ledger_version` from `/v1`) is recorded BESIDE
//    the measurement and never in place of it: the probe asks for state just above it
//    (must be served) and just below it (must be pruned), δ = 1% of the reported window
//    apart. A report the endpoint's own answers contradict fails the run.
// 4. A CONTROL asks for a version 10^9 beyond the endpoint's head, which must be refused
//    as `version_not_found`. That shows "served" is an answer the endpoint can withhold.
//
// ── THE COMPARISON RULE, AND WHY A TOLERANCE ──────────────────────────────────────────
//
// A pruning fullnode's window is set in VERSIONS (the ledger pruner's prune window), not
// in days: across six readings on 2026-12-18 (13:25Z to 14:11Z) both public hosts reported
// head − oldest between 149,799,988 and 150,000,000 versions. Its reach in days
// therefore moves daily, both because the tip moves and because throughput varies. The
// rules, in `compareEndpoint`:
//
//   - THE WINDOW. The measured window's lower bound (head − the served-side version) may
//     not fall below (1 − TOLERANCE) × the committed one. TOLERANCE is 5%: the pruner
//     works in batches and the bracket itself is ±1% wide, both well inside 5%, and a
//     configuration change (the public window has no reason to move by less than tens of
//     millions of versions) is far outside it. An archive's window is its whole history,
//     so the same rule fails when the archive loses its genesis.
//   - A RUNG served then and pruned (or absent) now FAILS BY NAME when its depth now is
//     inside the shrunk committed window, (1 − TOLERANCE) × that lower bound: the endpoint
//     refused state it kept before. A rung pruned now whose depth lies at or beyond that
//     line is a pruning-boundary rung — its age maps to more versions than it did,
//     because throughput rose — and it is reported as a note, because the window rule is
//     what judges retention. An endpoint that reported no pruning when committed (the
//     archive) has no boundary band, so a rung it stops serving always fails.
//   - A rung pruned then and served now is a stale reading (it under-states reach): it
//     fails, asking for a re-record, only when its depth is beyond (1 + TOLERANCE) × the
//     committed window's upper bound; inside that it is a note.
//   - A failed control, a contradicted self-report, a rung answered with an error, or a
//     rung or endpoint not measured, fails.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ledgerInfo, restAnswer, restBaseFor, restGet } from './lib/aptos-rest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const READING_FORMAT = 'blocktracer/aptos-endpoint-horizon@1';
const READING = join(HERE, 'measurements', 'aptos-endpoint-horizon.json');

/** See "THE COMPARISON RULE" above. */
export const TOLERANCE = 0.05;

/**
 * The endpoints. `public-fullnode` is what `restBaseFor('mainnet')` and the recorder's
 * `rest_base_url("mainnet")` resolve to, so it is the one a capture reads by default;
 * `public-api` is the other public host; `archive`
 * is the endpoint both name in their 410 answers.
 */
export const ENDPOINTS = Object.freeze([
  { name: 'public-fullnode', url: restBaseFor('mainnet') },
  { name: 'public-api', url: 'https://api.mainnet.aptoslabs.com' },
  { name: 'archive', url: 'https://archive.mainnet.aptoslabs.com' },
]);

const HOUR = 3600;
const DAY = 24 * HOUR;
/** The ladder: ages back from the archive's ledger timestamp, then one fixed early version. */
export const LADDER = Object.freeze([
  { name: '1h', ageSeconds: HOUR },
  { name: '1d', ageSeconds: DAY },
  { name: '7d', ageSeconds: 7 * DAY },
  { name: '14d', ageSeconds: 14 * DAY },
  { name: '30d', ageSeconds: 30 * DAY },
  { name: '180d', ageSeconds: 180 * DAY },
  { name: '1y', ageSeconds: 365 * DAY },
  { name: '2y', ageSeconds: 730 * DAY },
  { name: 'genesis+1M', version: 1_000_000 },
]);

/** The state a rung asks for at a ledger version. */
export const prestatePath = (v) => `/accounts/0x1/resource/0x1::account::Account?ledger_version=${v}`;

/**
 * A ladder's problems, each a sentence; empty means usable. Names are unique, age rungs
 * come first with strictly increasing positive ages, and fixed rungs name a positive
 * version (V−1 must be a version too).
 */
export function validateLadder(ladder) {
  const problems = [];
  const names = new Set();
  let lastAge = 0;
  let fixedSeen = false;
  for (const r of ladder) {
    if (names.has(r.name)) problems.push(`rung name ${r.name} is used twice`);
    names.add(r.name);
    if (r.ageSeconds !== undefined) {
      if (fixedSeen) problems.push(`age rung ${r.name} follows a fixed-version rung`);
      if (!(r.ageSeconds > lastAge)) problems.push(`rung ${r.name}'s age is not older than the rung before it`);
      lastAge = r.ageSeconds;
    } else if (Number.isSafeInteger(r.version) && r.version >= 1) {
      fixedSeen = true;
    } else {
      problems.push(`rung ${r.name} has neither an age nor a version of at least 1`);
    }
  }
  return problems;
}

/**
 * Classify one REST answer. Only a 410 carrying the node's own pruning code is "pruned";
 * a 410 without one is an error, never a pruned verdict, because the verdict is what
 * the comparison judges.
 */
export function classifyAnswer(status, text) {
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON: classified below */ }
  const errorCode = body && typeof body === 'object' ? (body.error_code ?? null) : null;
  if (status === 200 && body !== null) return { outcome: 'served', status, errorCode: null };
  if (status === 410 && (errorCode === 'version_pruned' || errorCode === 'block_pruned')) {
    return { outcome: 'pruned', status, errorCode,
             oldestLedgerVersion: body.oldest_ledger_version ?? null,
             archivalEndpoint: body.archival_endpoint ?? null };
  }
  if (status === 404 && (errorCode === 'version_not_found' || errorCode === 'block_not_found')) {
    return { outcome: 'absent', status, errorCode };
  }
  return { outcome: 'error', status, errorCode };
}

/**
 * Find a block whose timestamp is within `toleranceUs` of `targetUs`, between two known
 * block headers `lo` and `hi` (`{ height, timestampUs, version }`), by interpolation with
 * a bisection step whenever the interval failed to halve. Bounded: after `maxSteps`
 * header reads it throws rather than returning a block at the wrong age.
 */
export async function searchBlockAtTime(getHeader, lo, hi, targetUs, toleranceUs, maxSteps = 16) {
  if (!(lo.timestampUs <= targetUs && targetUs <= hi.timestampUs)) {
    throw new Error(`target ${targetUs} is outside [${lo.timestampUs}, ${hi.timestampUs}]`);
  }
  let bisectNext = false;
  for (let steps = 1; steps <= maxSteps; steps++) {
    if (hi.height - lo.height <= 1) {
      const best = targetUs - lo.timestampUs <= hi.timestampUs - targetUs ? lo : hi;
      if (Math.abs(best.timestampUs - targetUs) <= toleranceUs) return { ...best, steps: steps - 1 };
      throw new Error(`no block within ${toleranceUs} µs of ${targetUs}`);
    }
    const span = hi.height - lo.height;
    let h = bisectNext
      ? lo.height + Math.floor(span / 2)
      : lo.height + Math.round(((targetUs - lo.timestampUs) / (hi.timestampUs - lo.timestampUs)) * span);
    h = Math.min(hi.height - 1, Math.max(lo.height + 1, h));
    const b = await getHeader(h);
    if (Math.abs(b.timestampUs - targetUs) <= toleranceUs) return { ...b, steps };
    if (b.timestampUs < targetUs) lo = b; else hi = b;
    bisectNext = hi.height - lo.height > span / 2;
  }
  throw new Error(`no block within ${toleranceUs} µs of ${targetUs} after ${maxSteps} reads`);
}

/** The time a rung's age may miss by: 1% of the age, and never less than ten minutes. */
export const ageToleranceUs = (ageSeconds) => Math.max(600, ageSeconds / 100) * 1e6;

/** Compare one endpoint's fresh reading with its committed one: `{ problems, notes }`. */
export function compareEndpoint(committed, fresh, tolerance = TOLERANCE) {
  const problems = [];
  const notes = [];
  const who = fresh.name;
  if (fresh.control?.refused !== true) {
    problems.push(`${who}: the control (a version beyond the head) was answered `
      + `${fresh.control?.status ?? 'not at all'}, not refused as absent, so a "served" rung `
      + 'cannot be told from an endpoint that answers everything');
  }
  if (fresh.window?.consistent !== true) {
    problems.push(`${who}: its self-reported oldest version ${fresh.window?.selfReportedOldest} `
      + `is contradicted by its answers (served-side ${fresh.window?.servedAnswer?.outcome}, `
      + `pruned-side ${fresh.window?.prunedAnswer?.outcome ?? 'none'})`);
  }
  if (committed === undefined) {
    problems.push(`${who}: no committed reading names this endpoint; re-record`);
    return { problems, notes };
  }
  if (committed.url !== fresh.url) {
    problems.push(`${who}: the committed reading is for ${committed.url}, not ${fresh.url}`);
    return { problems, notes };
  }
  const wC = committed.window.lowerBound;
  const wCUpper = committed.window.upperBound ?? wC;
  const wF = fresh.window.lowerBound;
  if (wF < (1 - tolerance) * wC) {
    problems.push(`${who}: its window shrank from at least ${wC} versions (${committed.measuredAt}) `
      + `to at least ${wF}, beyond the ${tolerance * 100}% tolerance`);
  }
  const before = new Map(committed.rungs.map((r) => [r.name, r]));
  const now = new Map(fresh.rungs.map((r) => [r.name, r]));
  for (const [name, b] of before) {
    const r = now.get(name);
    if (r === undefined) { problems.push(`${who}: rung ${name} was not measured`); continue; }
    if (r.outcome === 'error') {
      problems.push(`${who}: rung ${name} was not measured: answered ${r.status}`
        + `${r.errorCode ? ` ${r.errorCode}` : ''}`);
      continue;
    }
    if (b.outcome === 'served' && r.outcome !== 'served') {
      // An endpoint that reported no pruning when committed (an archive) has no
      // boundary band: every rung it served is inside its window.
      const prunes = committed.window.prunedAt !== null && committed.window.prunedAt !== undefined;
      if (r.outcome === 'absent' || !prunes || r.depth < (1 - tolerance) * wC) {
        problems.push(`${who}: rung ${name} (version ${r.askedAt}, ${r.depth} below the head) `
          + `was served on ${committed.measuredAt} and is ${r.outcome} now: the horizon shrank`);
      } else {
        notes.push(`${who}: rung ${name} is ${r.outcome} now at depth ${r.depth}, at or past the `
          + `committed window (${wC}) less ${tolerance * 100}%: a boundary rung, judged by the window`);
      }
    } else if (b.outcome !== 'served' && r.outcome === 'served') {
      if (r.depth > (1 + tolerance) * wCUpper) {
        problems.push(`${who}: rung ${name} is served now and was not on ${committed.measuredAt}, `
          + `${r.depth} versions deep against a committed window of at most ${wCUpper}: the `
          + 'committed reading under-states reach; re-record it');
      } else {
        notes.push(`${who}: rung ${name} is served now and was not before, within tolerance of the window`);
      }
    }
  }
  for (const name of now.keys()) {
    if (!before.has(name)) notes.push(`${who}: rung ${name} is not in the committed reading`);
  }
  return { problems, notes };
}

/** Compare a whole fresh reading with the committed one: `{ problems, notes }`. */
export function compareReadings(committed, fresh, tolerance = TOLERANCE) {
  const problems = [];
  const notes = [];
  const before = new Map((committed?.endpoints ?? []).map((e) => [e.name, e]));
  for (const e of fresh.endpoints) {
    const c = compareEndpoint(before.get(e.name), e, tolerance);
    problems.push(...c.problems);
    notes.push(...c.notes);
  }
  for (const name of before.keys()) {
    if (!fresh.endpoints.some((e) => e.name === name)) problems.push(`endpoint ${name} was not measured`);
  }
  return { problems, notes };
}

/** A fetch that spaces its requests: polite to keyless endpoints with anonymous limits. */
function pacedFetch(gapMs) {
  let last = 0;
  let count = 0;
  const f = async (url, init) => {
    const wait = last + gapMs - Date.now();
    if (wait > 0) await new Promise((ok) => setTimeout(ok, wait));
    last = Date.now();
    count++;
    return fetch(url, init);
  };
  f.count = () => count;
  return f;
}

async function headerAt(base, height, opts) {
  const b = await restGet(base, `/blocks/by_height/${height}?with_transactions=false`, opts);
  return { height: Number(b.block_height), timestampUs: Number(b.block_timestamp),
           version: Number(b.first_version) };
}

/** Map the ladder to block versions against the archive. */
async function mapLadder(archive, opts) {
  const info = await ledgerInfo(archive, opts);
  const headUs = Number(info.ledgerTimestampUs);
  let hi = await headerAt(archive, info.blockHeight, opts);
  const lo = await headerAt(archive, 1, opts);
  const mapped = [];
  for (const rung of LADDER) {
    if (rung.version !== undefined) { mapped.push({ name: rung.name, version: rung.version }); continue; }
    const target = headUs - rung.ageSeconds * 1e6;
    const b = await searchBlockAtTime((h) => headerAt(archive, h, opts), lo, hi, target,
      ageToleranceUs(rung.ageSeconds));
    mapped.push({ name: rung.name, ageSeconds: rung.ageSeconds, height: b.height,
                  version: b.version, timestampUs: b.timestampUs, searchReads: b.steps });
    hi = b;   // the next rung is older: search below this one
  }
  return { archiveHead: { version: Number(info.ledgerVersion), timestampUs: headUs }, rungs: mapped };
}

async function ask(base, version, opts) {
  const { status, text } = await restAnswer(base, prestatePath(version), opts);
  return classifyAnswer(status, text);
}

async function measureEndpoint(ep, ladder, archive, opts) {
  const info = await ledgerInfo(ep.url, opts);
  const head = Number(info.ledgerVersion);
  const oldest = Number(info.oldestLedgerVersion);
  const delta = oldest > 0 ? Math.ceil((head - oldest) / 100) : 0;
  const servedAt = oldest + delta;
  const prunedAt = oldest > 0 ? Math.max(0, oldest - delta) : null;
  const servedAnswer = await ask(ep.url, servedAt, opts);
  const prunedAnswer = prunedAt === null ? null : await ask(ep.url, prunedAt, opts);
  const oldestBlock = await restGet(archive, `/blocks/by_version/${servedAt}?with_transactions=false`, opts);
  const rungs = [];
  for (const r of ladder.rungs) {
    const askedAt = r.version - 1;
    const a = await ask(ep.url, askedAt, opts);
    rungs.push({ name: r.name, askedAt, depth: head - askedAt, outcome: a.outcome, status: a.status,
                 errorCode: a.errorCode });
  }
  const controlAt = head + 1_000_000_000;
  const control = await ask(ep.url, controlAt, opts);
  const served = rungs.filter((r) => r.outcome === 'served');
  return {
    name: ep.name,
    url: ep.url,
    measuredAt: new Date().toISOString(),
    head: { version: head, timestampUs: Number(info.ledgerTimestampUs), blockHeight: info.blockHeight },
    selfReported: { oldestLedgerVersion: oldest, oldestBlockHeight: info.oldestBlockHeight },
    window: {
      selfReportedOldest: oldest,
      servedAt, servedAnswer,
      prunedAt, prunedAnswer,
      consistent: servedAnswer.outcome === 'served'
        && (prunedAnswer === null || prunedAnswer.outcome === 'pruned'),
      lowerBound: head - servedAt,
      upperBound: prunedAt === null ? head : head - prunedAt,
      servedSideTimestampUs: Number(oldestBlock.block_timestamp),
      ageDaysAtLeast: Number(oldestBlock.block_timestamp) > 0
        ? Number(((Number(info.ledgerTimestampUs) - Number(oldestBlock.block_timestamp)) / 864e8).toFixed(2))
        : 'genesis',
    },
    rungs,
    deepestServed: served.length ? served[served.length - 1].name : null,
    control: { askedAt: controlAt, status: control.status, errorCode: control.errorCode,
               refused: control.outcome === 'absent' },
  };
}

export async function measure({ gapMs = 400 } = {}) {
  const fetchImpl = pacedFetch(gapMs);
  const opts = { fetchImpl };
  const archive = ENDPOINTS.find((e) => e.name === 'archive').url;
  const ladder = await mapLadder(archive, opts);
  const endpoints = [];
  for (const ep of ENDPOINTS) endpoints.push(await measureEndpoint(ep, ladder, archive, opts));
  return {
    format: READING_FORMAT,
    measuredAt: new Date().toISOString(),
    tolerance: TOLERANCE,
    prestate: prestatePath('<V-1>'),
    ladder,
    endpoints,
    requests: fetchImpl.count(),
  };
}

function summarize(reading) {
  for (const e of reading.endpoints) {
    const rungs = e.rungs.map((r) => `${r.name}:${r.outcome}`).join(' ');
    console.error(`${e.name} (${e.url}): head ${e.head.version}, self-reported oldest `
      + `${e.selfReported.oldestLedgerVersion}; measured window ≥ ${e.window.lowerBound} versions `
      + `(${e.window.ageDaysAtLeast === 'genesis' ? 'back to genesis' : `≥ ${e.window.ageDaysAtLeast} days`}), self-report ${e.window.consistent ? 'confirmed' : 'CONTRADICTED'}; `
      + `control ${e.control.refused ? 'refused' : 'NOT refused'}; deepest served ${e.deepestServed}`);
    console.error(`  ${rungs}`);
  }
  console.error(`${reading.requests} requests, measured ${reading.measuredAt}`);
}

async function main(argv) {
  const problems = validateLadder(LADDER);
  if (problems.length) throw new Error(`the ladder is unusable: ${problems.join('; ')}`);
  const fresh = await measure();
  console.log(JSON.stringify(fresh, null, 1));
  summarize(fresh);
  if (argv.includes('--record')) {
    const bad = fresh.endpoints.filter((e) => !e.control.refused || !e.window.consistent
      || e.rungs.some((r) => r.outcome === 'error'));
    if (bad.length) {
      console.error(`refusing to record: ${bad.map((e) => e.name).join(', ')} failed a control, `
        + 'contradicted its self-report, or answered a rung with an error');
      process.exit(1);
    }
    writeFileSync(READING, `${JSON.stringify(fresh, null, 1)}\n`);
    console.error(`recorded ${READING}`);
    return;
  }
  if (!existsSync(READING)) {
    console.error(`no committed reading at ${READING}; run with --record`);
    process.exit(2);
  }
  const committed = JSON.parse(readFileSync(READING, 'utf8'));
  if (committed.format !== READING_FORMAT) {
    console.error(`the committed reading is ${committed.format}, not ${READING_FORMAT}`);
    process.exit(2);
  }
  const { problems: fails, notes } = compareReadings(committed, fresh);
  for (const n of notes) console.error(`  note  ${n}`);
  for (const p of fails) console.error(`  FAIL  ${p}`);
  if (fails.length) process.exit(1);
  console.error(`the committed reading (${committed.measuredAt}) still holds within `
    + `${TOLERANCE * 100}%: no endpoint's window shrank and no rung inside it stopped being served`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`aptos-horizon-probe.mjs: ${e.message}`);
    process.exit(1);
  });
}
