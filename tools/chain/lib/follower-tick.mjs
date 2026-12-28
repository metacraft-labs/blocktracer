// lib/follower-tick.mjs — how long one tick of the Aztec follower may run before it polls again.
//
// ── THE DEFECT THIS BOUNDS ────────────────────────────────────────────────────────────
//
// `follow-chain.mjs` polls the tip and the finalized height, lists the replayable window
// `finalized+1 .. tip` newest first, and replays the candidates one at a time. It used to
// replay EVERY candidate before it polled again, and `--deadline-min` was read only between
// ticks. A tick's length was therefore the window's candidate count times the time one
// candidate takes, with nothing above it. When the block rate jumped, one window held 202
// candidates at about 3.5 minutes each: about ten hours with no poll, the follower fell some
// 860 blocks behind the tip, and the blocks that arrived and finalized meanwhile were never
// offered at all.
//
// ── THE BOUND ─────────────────────────────────────────────────────────────────────────
//
// A tick now ends after `maxCandidates` candidates or `maxMs` milliseconds, whichever comes
// first, and the follower polls again. Three rules go with it:
//
//   * THE CUT LANDS ON A BLOCK BOUNDARY. A block's transactions are replayed together, in
//     index order, with the body fetched once (L6, intra-block replay), and each block has a
//     time budget of its own (`BlockBudgets`, lib/replay.mjs). A block is never split across
//     ticks: when a bound is reached inside a block, the tick finishes that block first.
//     So a tick can overrun its time bound by at most one block's replays.
//   * THE RUN DEADLINE IS CHECKED BETWEEN CANDIDATES, not only between ticks. It MAY stop the
//     tick inside a block, because it ends the run rather than the tick: nothing resumes the
//     block in this process, and the next run offers its remaining transactions again while
//     they are still in the window.
//   * A CANDIDATE THE TICK DID NOT REACH HAS NO OUTCOME. It is returned in `left`, and the
//     caller defers it (lib/finality.mjs `DeferredCandidates`) so that nothing records it as
//     refused. The next poll lists it again while it is still in the window.
//
// The bound changes WHEN the follower polls, never WHICH blocks are candidates: the window is
// still `finalized+1 .. tip`, and the follower still never reaches below the finalized tip.

/**
 * THE DEFAULT TIME BOUND: 20 minutes.
 *
 * From the follower's own cadence facts (its header): the replayable window is `tip -
 * finalized` ≈ 25 blocks at the measured 72-second cadence, about 30 minutes. A block that
 * reaches the tip is therefore replayable for about 30 minutes, and the follower must poll at
 * least once inside that span or the block can finalize unseen. Twenty minutes, plus the
 * one-minute `--interval` sleep, leaves headroom for the block-boundary overrun (a tick
 * finishes the block it is in) while still polling well inside every window.
 */
export const DEFAULT_TICK_MAX_MIN = 20;

/**
 * THE DEFAULT COUNT BOUND: 6 candidates.
 *
 * The time bound divided by what one candidate costs. The burst that motivated this bound
 * measured about 3.5 minutes per candidate, and the slowest converging replay measured took
 * 902 s (`DEFAULT_REPLAY_BUDGET_S`, lib/replay.mjs); 6 × 3.5 min ≈ 21 min, so in the measured
 * regime the two bounds agree. The count bound is the one that does not depend on the clock:
 * it caps the work between two polls even when every candidate is quick (a private-only
 * transaction is decided from its body with no replay) and the time bound would let a long
 * run of them through.
 */
export const DEFAULT_TICK_MAX_CANDIDATES = 6;

/** A non-negative whole number from a flag value; `0` disables that bound. Throws on doubt. */
function parseBound(name, raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw);
  if (!/^[0-9]+$/.test(s)) {
    throw new RangeError(`--${name} must be a non-negative whole number (0 disables this bound), `
      + `got [${s}]`);
  }
  return Number(s);
}

/**
 * The tick bound from the two flags' raw values (`undefined` for an absent flag).
 * @returns {{ maxCandidates: number, maxMs: number, maxMin: number }}
 */
export function parseTickBound({ maxCandidates, maxMin } = {}) {
  const c = parseBound('tick-max-candidates', maxCandidates, DEFAULT_TICK_MAX_CANDIDATES);
  const m = parseBound('tick-max-min', maxMin, DEFAULT_TICK_MAX_MIN);
  return { maxCandidates: c, maxMin: m, maxMs: m * 60_000 };
}

/**
 * Offer `candidates` (newest block first, each block's transactions in index order) to
 * `offer`, one at a time, until they run out, a bound is reached at a block boundary, the run
 * deadline passes, or `offer` asks the run to stop.
 *
 * `offer(c)` resolves to `'stop'` when the run's target is reached, and to anything else to go
 * on. `now` is the clock (injectable, so a selftest can run a burst in fake time).
 *
 * @returns {Promise<{ done: number, left: object[], reason: null|'candidates'|'time'|'deadline'|'stop',
 *                     elapsedMs: number }>}
 *   `left` is every candidate not offered, in order. `reason` is null when the tick ran out of
 *   candidates; otherwise it names what ended the tick early.
 */
export async function runBoundedTick(candidates, offer, {
  now = Date.now, startedAt, maxCandidates = DEFAULT_TICK_MAX_CANDIDATES,
  maxMs = DEFAULT_TICK_MAX_MIN * 60_000, deadline = Infinity,
  // Which two neighbouring candidates the bound may not separate: by default the same block; the
  // follower adds the blocks of a pending replacement (lib/finality.mjs `PendingReplacements`).
  together = (a, b) => a.blockNumber === b.blockNumber,
} = {}) {
  const t0 = startedAt ?? now();
  let done = 0;
  // `counted`: the candidates the bound counts. An offer that answers 'skip' spent nothing (a held
  // group that cannot complete this tick, lib/finality.mjs `PendingReplacements`) and is reached
  // (`done`) without taking a turn from the rest of the window.
  let counted = 0;
  const result = (reason, i) => ({ done, left: candidates.slice(i), reason, elapsedMs: now() - t0 });
  for (let i = 0; i < candidates.length; i++) {
    // THE RUN DEADLINE, between candidates. It may land inside a block: it ends the run, so no
    // later tick of this process would resume that block anyway.
    if (now() >= deadline) return result('deadline', i);
    const verdict = await offer(candidates[i]);
    done++;
    if (verdict !== 'skip') counted++;
    if (verdict === 'stop') return result('stop', i + 1);
    // THE TICK BOUND, only where the next candidate opens a different block: a block is
    // never split across ticks.
    const next = candidates[i + 1];
    if (next && !together(candidates[i], next)) {
      if (maxCandidates > 0 && counted >= maxCandidates) return result('candidates', i + 1);
      if (maxMs > 0 && now() - t0 >= maxMs) return result('time', i + 1);
    }
  }
  return result(null, candidates.length);
}
