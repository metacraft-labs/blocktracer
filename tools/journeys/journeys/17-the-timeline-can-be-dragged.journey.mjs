// "A visitor who drags the timeline at the top of a session moves the session
//  to where they dropped it."
//
// Debugger-Integration.md §3 (the `ct/goto-ticks` item) and §4.2. The claim is
// the one a visitor made in a bug report — "the slider in the very top can be
// slidable" — and the control they meant is `.dctl`, the trace scrubber in the
// identity bar.
//
// WHY THIS IS NOT A CASE IN JOURNEY 09
// ------------------------------------
// 09 drives ROW CLICKS. A row carries `data-step` and the handler reads it; the
// gesture is a click on an element that already names its own target. A drag
// names nothing: the target is computed from a pointer coordinate against a
// laid-out box, on an element that `setControls` REPLACES on every stop, with a
// pointer capture that has to survive that replacement. None of that machinery
// is exercised by a row click, and all of it can fail on its own.
//
// THE TRAP THIS FILE IS WRITTEN AGAINST
// -------------------------------------
// ASSERTING THAT THE HANDLE MOVED PROVES ONLY THAT THE HANDLE MOVED. A
// decoration that followed the mouse would satisfy it completely — and that is
// not a hypothetical failure mode, it is the CHEAPEST way to implement this
// control wrongly, because painting a handle needs no engine, no round trip and
// no error path. It would look perfect and do nothing.
//
// So every drag is judged TWICE and the two are different claims:
//
//   * THE HANDLE TRACKS THE DRAG — read while the button is still down, which
//     is the only moment at which "follows the pointer" is a statement about
//     anything. After release a handle and a session that both ended up in the
//     right place are indistinguishable from a handle that was dragged and a
//     session that was seeked independently.
//
//   * THE SESSION IS WHERE IT WAS DROPPED — read from `data-step`, which is the
//     SESSION'S OWN account of its position, the same field journey 03's
//     stepping gate and journey 09's jump gate take their verdicts from. It is
//     NEVER read from the handle's coordinates: a handle asked where it is will
//     always say it is where it is, and that is the tautology this journey
//     exists to avoid.
//
// The second is what makes this a scrubber rather than an animation.
//
// AND THE POSITION IS ALSO CHECKED WHEN NOBODY IS DRAGGING
// --------------------------------------------------------
// A handle that does not follow the session while the session moves by other
// means is the same defect in a quieter form — the control lying about where
// you are rather than refusing to take you somewhere. It was TRUE of this
// control before the drag existed (measured: step 671 of 1315 drew tick 24 of
// 48, step 674 drew tick 25) and this file is what keeps it true, because the
// drag introduced a second writer of the handle and a second writer is how a
// readout starts to disagree with its subject.
//
// THE AFFORDANCE IS CHECKED AGAINST THE OTHER BUILD TOO
// -----------------------------------------------------
// This route ships twice (AGENTS.md, "The artefact you photograph is not the
// artefact the visitor loads"), and the crawled build has no script. A
// `role="slider"` on THAT artefact would be this repository's own recurring
// defect — an affordance promising an interaction it does not deliver, after
// the plus-cursor on unclickable rows and the `cursor: pointer` that outlived
// its click handler. So the export is fetched and asserted to carry the track
// and NOT the control.
//
// EMPTY SETS. Every count below is `countIs` against a set whose own size is
// asserted first. "Every drag landed correctly" is vacuously true of a run that
// performed no drags, and a `for` loop that threw on its first iteration is
// exactly how a suite comes to perform none.

import { visit, readFacts, waitForFacts, waitForLanding, gestureAnswered } from "../lib/probe.mjs";
import { transactions, landingOf } from "../lib/corpus.mjs";

export const id = "the-timeline-can-be-dragged";
export const claim =
  "A visitor who drags the timeline at the top of a session moves the session to where they dropped it.";
export const spec = "Debugger-Integration.md §3, §4.2 — BlockTracer";
// 33 -> 34. The added one is the half "every drag left the session at a
// position that stopped changing" was hiding: a dead session stops changing
// too, so the liveness of the session at the moment of the reading is now its
// own claim rather than an assumption inside the settle helper.
//
// 34 -> 35. The same argument, one gesture later, and the drag verdicts got it
// while the KEY WALK did not: `settlePosition` computed `alive` on all eight
// readings and the loop discarded every one. `End` is the last key the control
// advertises, so a key that kills the session with its final press ends the
// walk 8 of 8 and nothing after it asks a question — which is how
// `SC7/End-asks-for-a-coordinate-past-the-end` survived. The session is now
// asked one more.
//
// 35 -> 36. The chain arm's drags were judged on readings it never checked were
// the gesture's result. See "REAL: each drag ran to a LIVE session with no seek
// still outstanding" — the demo arm's equivalent has existed since the `alive`
// correction and this arm, the slow one, had no version of it.
//
// 36 -> 37. The chain arm's mid-drag reading rested on a slow engine and never said
// so. The seeks are held back now (`SEEK_GATE`), and that each reading was taken
// with one unanswered is its own claim.
export const assertions = 37;
export const needsEngine = true;

/** The three fractions every arm drags to. Named once so both arms drag the same. */
const DROPS = [0.75, 0.3, 0.55];

/**
 * The tick a step of a trace SHOULD land on, restated here from the control's
 * own description rather than imported from it.
 *
 * A test that computed this by calling the shipping `markedTick` would agree
 * with the renderer by construction and could not notice the two disagreeing —
 * which is the whole quantity in question. The tolerance below is one tick, and
 * it is there for float rounding at a boundary and NOT to be generous: a handle
 * that ignores the session entirely is off by tens of ticks, and a handle one
 * tick out is a rounding argument, not a defect.
 */
const TICKS = 48;
const tickFor = (step, total) => {
  if (!(total > 0) || step <= 0) return 0;
  // `lastStep`, not `total`: the final tick is the claim that the trace has
  // ended, and the last coordinate a 345-step recording has is 344.
  if (step >= lastStep(total)) return TICKS;
  return Math.min(TICKS - 1, Math.max(1, Math.round((step / total) * TICKS)));
};

/**
 * The LAST coordinate a seek may name, mirroring `session_view.lastStep`.
 *
 * `total` is a COUNT and the coordinates are zero-based, so `total` is one past
 * the end — and asking for it does not fail, it TRAPS the WASM engine
 * (`load_local_calltrace: invalid step_id`) and the session answers nothing for
 * the rest of the visit. Measured against the published engine; the arm at the
 * end of this file is what presses the key that used to ask for it.
 */
const lastStep = (total) => Math.max(0, total - 1);

/** The step a pointer `f` of the way along the track is asking for. */
const stepFor = (f, total) =>
  Math.min(lastStep(total), Math.max(1, Math.floor(Math.min(1, Math.max(0, f)) * total + 0.5)));

/**
 * The control, as the page presents it — geometry, affordance and handle.
 *
 * `hitAtCentre` is asked of `document.elementFromPoint` at the track's own
 * centre, and it is not a formality. A drag driven at coordinates that some
 * other element occupies would be a drag this suite performed on the wrong
 * thing, and every assertion after it would be a statement about that thing.
 */
const readTrack = (page) =>
  page.evaluate(() => {
    const track = document.querySelector(".dctl");
    if (!track) return { present: false };
    const ticks = [...track.querySelectorAll(".tick")];
    const r = track.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    return {
      present: true,
      // The session's step, read in the SAME evaluate as the handle, so the two
      // describe one paint (`steppingReadings`).
      step: document.querySelector(".dbg")?.getAttribute("data-step") ?? null,
      // Seeks the page has asked for and the gate has kept from the engine.
      heldSeeks: window.__seekGate?.held.length ?? 0,
      rect: { x: r.left, y: r.top, w: r.width, h: r.height },
      ticks: ticks.length,
      // 1-based, matching the control's own numbering; 0 = no handle drawn.
      handleTick: ticks.findIndex((t) => t.classList.contains("at")) + 1,
      elapsed: ticks.filter((t) => t.classList.contains("on")).length,
      seekable: track.classList.contains("seekable"),
      role: track.getAttribute("role"),
      tabindex: track.getAttribute("tabindex"),
      valueMax: track.getAttribute("aria-valuemax"),
      valueNow: track.getAttribute("aria-valuenow"),
      // WHAT THE CONTROL SAYS ABOUT ITS OWN KEYS. The track has answered the
      // arrows, Page Up/Down and Home/End since it became seekable, and named
      // none of them anywhere a visitor could read — the same complaint that
      // was made about the stepping buttons beside it, on the control that had
      // its keys bound first.
      title: track.getAttribute("title") ?? "",
      keyShortcuts: track.getAttribute("aria-keyshortcuts") ?? "",
      hitAtCentre: !!hit && (hit === track || track.contains(hit)),
    };
  });

/**
 * What the EXPORT ships for this page, parsed the same way the live side is
 * read — journey 09's `servedNavRows` rule, for the same reason. `DOMParser`
 * runs no scripts, so this is the artefact a crawler gets.
 */
const servedControl = (page, url) =>
  page.evaluate(async (u) => {
    const doc = new DOMParser().parseFromString(
      await (await fetch(u, { cache: "no-store" })).text(),
      "text/html",
    );
    return {
      tracks: doc.querySelectorAll(".dctl").length,
      announced: doc.querySelectorAll(
        '.dctl[role], .dctl[tabindex], .dctl[aria-valuemax], .dctl.seekable',
      ).length,
    };
  }, url);

/**
 * Poll until the session's own step stops changing, or give up and SAY so.
 *
 * QUIESCENCE, NEVER "until it says what I want". Waiting for the expected value
 * would make the assertion after it unfalsifiable — it would pass whenever it
 * could pass and time out otherwise, which is a slower way of asserting
 * nothing. So this waits for the session to stop moving and the caller then
 * compares wherever it stopped against wherever the pointer was released.
 *
 * THE QUIET WINDOW IS SIX SECONDS AND THAT NUMBER WAS MEASURED — on one
 * machine, which is why it stopped being the test. A real chain capture answers
 * a seek in about 2.1 s and was observed taking 3.0; the first draft of this
 * helper accepted 750 ms of stillness and therefore declared the session settled
 * while a seek was still in flight, reporting three chain drags as landing on
 * step 7, 32 and 32 when the drop points were 259, 104 and 190. It was the
 * harness that was wrong, and it was wrong in the expensive direction — a gate
 * that cries wolf gets switched off, and then it is not there for the real one.
 *
 * Raising the window to six seconds did not fix that; it moved it to a slower
 * host, where the same reading came back. The block below the next one is the
 * actual correction, and the window survives only as a floor beneath it.
 */
// A DEAD SESSION STOPS CHANGING TOO, and that is what this used to report as
// settled.
//
// The cap was 90000 against `EngineDeadlineMs = 45000`
// (`client/hydrate/hydrate.nim:83`), so the product's watchdog always fired
// first; but the cap was never really the mechanism. The quiet period was: a
// session that never went live, or that failed at 45s, holds one `step` value
// forever, so `f.step === last` is true from the first sample and this returned
// `settled: true` after six seconds of nothing happening.
//
// The verdict that rests on it — "every drag left the session at a position
// that stopped changing" — was therefore satisfiable by a session that was
// never running. That is not a weak assertion, it is one a broken build passes
// more easily than a working one.
//
// `alive` is the correction and it is read off the product, not inferred:
// `#dbg-engine-failure` carries the sentence `h.fail` writes, and
// `controlsLive` counts the stepping buttons `markUnavailable` turns `.off`.
// A settled reading now has to come from a session that is still answering.
//
// AND THE QUIET WINDOW IS NO LONGER THE WHOLE TEST, because six seconds of
// stillness is not the same fact as "the gesture is over".
//
// The window above was measured, and the measurement was of the wrong machine.
// It cleared a 2.1–3.0 s seek on the workstation it was taken on; CI is slower,
// and a seek that takes longer than the window holds `data-step` still WHILE ITS
// ANSWER IS IN FLIGHT. This helper then declared the session settled mid-seek
// and the caller compared a position the drag was still travelling through
// against the point the pointer was released at. Run 34018128849 is that
// failure: three chain drags reported as landing at 16, 73 and 237 for release
// points 593, 237 and 435 — and the same three drags reproduce here at
// `JOURNEY_CPU_THROTTLE=15`, where the session is measured ARRIVING at 593, 237
// and 435 after 8.3, 10.5 and 10.0 s. The product was right every time.
//
// THE FIX IS NOT A BIGGER NUMBER. Whatever duration went in would be a bet
// about the slowest machine that will ever run this, lost silently, and this
// campaign has set a bound from the top of its own estimated range twice and had
// it fail there. `data-seek-outstanding` is the scrub queue's own answer to the
// question the stopwatch was approximating — see `publishSeekOutstanding` in
// `client/hydrate/hydrate.nim` — so the wait is now a predicate over the
// product's state and has no number in it that a faster or slower host can
// falsify.
//
// The window is KEPT on top of it rather than replaced by it. It costs six
// seconds and it covers the paths that do not go through the scrub queue at all,
// where the attribute is absent and reads — correctly — as "nothing
// outstanding". Requiring both is strictly stronger than requiring either.
//
// `alive` NOW ALSO ENDS THE WAIT, and that is not a shortcut. A session whose
// engine has trapped never clears `data-seek-outstanding` — nothing answers, so
// nothing settles the slot — so a loop that waited for the flag alone would sit
// out the full cap on every reading, which on the eight-key walk below is twelve
// minutes of waiting to learn something the first reading already knew. The
// caller records `alive` and asserts on it; this returns as soon as it is false.
// A SEEK THAT NEVER LANDS IS NOT A SLOW SEEK, and telling them apart cheaply is
// what `STALL_MS` is for.
//
// Waiting on `data-seek-outstanding` alone has a cost the quiet window did not:
// a build whose scrubber never answers holds the flag at `"1"` for ever, so
// every reading in this file would run to `capMs`. That is not hypothetical
// either — it is what several `SC*` mutation arms DO, deliberately, and this
// journey takes twenty-odd readings. At 90 s each that is half an hour per arm,
// against `journeys-bite` shards already bounded at `timeout-minutes: 150`; a
// correctness fix that converts killed arms into timed-out shards has not fixed
// anything.
//
// The discriminator is that a slow engine still ANSWERS, and answering moves
// `data-step`. A drag's readings walk — 16, 38, 593 — with a gap between each
// pair; a wedged one never moves at all. So the budget is on time since the
// last change to EITHER the step or the flag, and it only has to exceed the
// longest gap between two consecutive answers.
//
// MEASURED, on the 790-step chain capture, largest gap between answers: 1.4 s
// unthrottled, 3.1 s at `JOURNEY_CPU_THROTTLE=6`, 9.8 s at 15. Twenty seconds is
// twice the worst of those, and that worst was taken at a throttle roughly five
// times more severe than the ~2.9x this repository's CI was measured at. It is
// NOT set at the top of the observed range — that mistake has been made twice
// here — and the failure it guards is bounded in the safe direction anyway: too
// short reports `settled: false`, which is a red naming the gesture, never a
// green.
//
// WHAT IT STILL COSTS, RECORDED HERE SO THE NEXT PERSON DOES NOT HAVE TO
// REDISCOVER IT FROM A SLOW SHARD. Bounding the wedged case does not make it
// free: an arm that stops the scrubber answering pays `STALL_MS` on each of
// this journey's twenty-odd readings instead of the six seconds the old quiet
// window charged. Measured on `journeys-selftest`:
//
//   SC1/the-scrubber-is-only-an-animation   935 s  (~+355 s; it wedges the queue)
//   SC2/the-handle-waits-for-the-engine     591 s  (unchanged; it does not)
//   SC7/End-asks-for-a-coordinate-past-the-end  579 s against 575 s before
//
// So the cost lands on ONE arm, not the family: only the arms that stop seeks
// being answered pay it. Against `journeys-bite` shards bounded at
// `timeout-minutes: 150` and observed running 66–92 min, ~6 added minutes on a
// single arm has headroom. If a shard ever does time out, this constant is the
// first place to look — but lower it against a re-measured inter-answer gap,
// never against the shard clock.
const STALL_MS = 20000;

async function settlePosition(page, quietMs = 6000, capMs = 90000) {
  const deadline = Date.now() + capMs;
  const period = 500;
  const need = Math.ceil(quietMs / period);
  let last = null;
  let lastOutstanding = null;
  let lastChange = Date.now();
  let stable = 0;
  const aliveIn = (f) => f.engineNotice === "" && f.controlsLive > 0;
  while (Date.now() < deadline) {
    const f = await readFacts(page);
    // The corpse case, answered at once and reported as what it is.
    if (!aliveIn(f)) return { facts: f, settled: false, alive: false, quiet: false };
    // A seek in flight RESETS the count rather than merely failing to advance
    // it: the window is meant to measure stillness after the engine went idle,
    // and stillness during an outstanding answer is the thing it was mistaking
    // for that.
    const changed = f.step !== last || f.seekOutstanding !== lastOutstanding;
    if (changed) {
      stable = 0;
      lastChange = Date.now();
    }
    last = f.step;
    lastOutstanding = f.seekOutstanding;
    if (!changed && !f.seekOutstanding && ++stable >= need) {
      return { facts: f, settled: true, alive: true, quiet: true };
    }
    if (f.seekOutstanding && Date.now() - lastChange >= STALL_MS) {
      // The engine is not slow, it has stopped. Reported as unsettled — the
      // caller's verdict is that there was no result to judge.
      return { facts: f, settled: false, alive: true, quiet: false };
    }
    await page.waitForTimeout(period);
  }
  const f = await readFacts(page);
  return { facts: f, settled: false, alive: aliveIn(f), quiet: false };
}

/**
 * A gate on the scrubber's seeks, installed before any script of the page runs.
 *
 * While it is closed, a `ct/goto-ticks` the page posts is kept here instead of
 * reaching the worker. To the page that is an engine that has not answered yet:
 * its one seek stays in flight and newer targets wait behind it. `open` sends what
 * was kept, in order, and everything after it passes. The engine is the real one
 * and answers every seek; only WHEN it hears of one is the journey's.
 *
 * WHY A GATE AND NOT A SLOW ENGINE. Whether the handle follows the pointer by itself
 * can only be read while a seek is unanswered. That used to be left to the chain
 * capture's engine, which took about 2.1 s for one. Then the page stopped asking
 * for values it does not draw and started the engine with its log off, a seek was
 * answered before the reading was taken, and a page that never painted the handle
 * passed. `ms` keeps how long each seek took once sent, for the journey's note.
 */
const SEEK_GATE = () => {
  const gate = (window.__seekGate = { closed: false, held: [], ms: [] });
  const sentAt = new Map();
  let release = () => {};
  gate.close = () => { gate.closed = true; };
  gate.open = () => { gate.closed = false; release(); };
  const Base = window.Worker;
  window.Worker = class extends Base {
    constructor(...args) {
      super(...args);
      const send = (m, rest) => {
        sentAt.set(m.seq, performance.now());
        super.postMessage(m, ...rest);
      };
      release = () => { for (const [m, rest] of gate.held.splice(0)) send(m, rest); };
      this.sendSeek = send;
      super.addEventListener("message", (e) => {
        const d = typeof e.data === "string" && e.data.startsWith("{") ? JSON.parse(e.data) : e.data;
        if (d?.type !== "response" || !sentAt.has(d.request_seq)) return;
        gate.ms.push(Math.round(performance.now() - sentAt.get(d.request_seq)));
        sentAt.delete(d.request_seq);
      });
    }
    postMessage(m, ...rest) {
      if (m?.command !== "ct/goto-ticks") return super.postMessage(m, ...rest);
      if (gate.closed) gate.held.push([m, rest]);
      else this.sendSeek(m, rest);
      return undefined;
    }
  };
};

/**
 * ONE REAL DRAG: press, move, release — and a reading taken WHILE THE BUTTON IS
 * STILL DOWN.
 *
 * The mid-drag reading is the entire reason this is a drag and not two clicks.
 * It is taken at the last move, before `mouse.up`, so what it measures is the
 * handle under a pointer the visitor has not yet let go of.
 *
 * With `hold`, no seek of the drag reaches the engine before that reading is taken
 * and the button is up (`SEEK_GATE`), so the handle can only have been moved by the
 * page. Without it the engine answers as it likes, and its answers repaint the
 * control under the pointer.
 */
async function drag(page, fraction, total, { hold = false } = {}) {
  const t0 = await readTrack(page);
  const r = t0.rect;
  const y = r.y + r.h / 2;
  // Start near the left edge and drag to `fraction`, so the gesture always
  // crosses most of the track and the release point is never the press point.
  const startX = r.x + r.w * 0.02;
  const endX = r.x + Math.min(r.w - 1, r.w * fraction);
  const before = await readFacts(page);

  if (hold) await page.evaluate(() => window.__seekGate.close());
  await page.mouse.move(startX, y);
  await page.mouse.down();
  let mid = null;
  const MOVES = 10;
  for (let i = 1; i <= MOVES; i++) {
    await page.mouse.move(startX + ((endX - startX) * i) / MOVES, y);
    if (i === MOVES) mid = await readTrack(page);
  }
  await page.mouse.up();
  if (hold) await page.evaluate(() => window.__seekGate.open());

  const dropFraction = (endX - r.x) / r.w;
  const wanted = stepFor(dropFraction, total);
  const after = await settlePosition(page);
  return {
    fraction,
    wanted,
    before,
    mid,
    after: after.facts,
    settled: after.settled,
    // Recorded beside `settled` so a red says WHICH half failed: a session that
    // never stopped moving, or one that stopped because it had died.
    alive: after.alive,
    quiet: after.quiet,
    landed: Number(after.facts.step),
    // Did the handle follow the pointer while it was down? Compared against the
    // step the RELEASE POINT names, because the last move is at that point.
    handleFollowed:
      mid.handleTick > 0 && Math.abs(mid.handleTick - tickFor(wanted, total)) <= 1,
    // Did the session end up there? Read from the session, never from the handle.
    landedAtDrop: Math.abs(Number(after.facts.step) - wanted) <= Math.ceil(total / (TICKS * 2)),
    exact: Number(after.facts.step) === wanted,
    // Was the reading above taken with the drag's seek asked for and unanswered?
    unanswered: mid.heldSeeks === 1 && mid.step === before.step,
    markMoved:
      after.facts.markedNumber !== null &&
      (after.facts.markedNumber !== before.markedNumber ||
        after.facts.markedDoc !== before.markedDoc),
  };
}

/**
 * Does the handle follow the session when something ELSE moves it?
 *
 * Driven through the toolbar, which is a different sender entirely
 * (`invokeToolbarStep`, not `ct/goto-ticks`), so a handle wired only to its own
 * drag scores nothing here.
 */
async function steppingReadings(page, total, times = 4) {
  const out = [];
  for (let i = 0; i < times; i++) {
    // ATTRIBUTED, on a LIVE control. "`data-step` differs from before" was
    // satisfied by a late answer to an earlier move (the landing, or a drag's
    // superseded seek), and a click on an `.off` control is dropped. The click
    // still swallows its own error: a step that does not move is a RESULT the
    // CONTROL below counts (see
    // `lib/probe.mjs`, "WAITING FOR THE STATE A READING IS ABOUT").
    await gestureAnswered(
      page,
      () => page.click('.dcbtn[data-action="step-forward"]').catch(() => {}),
      { budgetMs: 20000, url: false, control: "step-forward" },
    );
    // Step and handle from ONE evaluate: two reads let a paint fall between.
    const t = await readTrack(page);
    const step = Number(t.step);
    out.push({
      step,
      handleTick: t.handleTick,
      want: tickFor(step, total),
      agrees: Math.abs(t.handleTick - tickFor(step, total)) <= 1,
    });
  }
  return out;
}

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);
  const withSession = all.filter((t) => landingOf(t.phase) === "session" && t.hasListing);

  // TWO SUBJECT LISTS, EACH ASSERTED NON-EMPTY, AND NO FALLBACK BETWEEN THEM —
  // journey 09's rule, and it earned its place on THIS control too. The two arms
  // drag in two different conditions: the demo's engine answers while the pointer
  // is still down, and the chain capture's hears of no seek until it is up
  // (`SEEK_GATE`). So the coalescing that keeps a drag honest is exercised in one
  // shape by the first and in a quite different one by the second. A
  // synthetic-only run would have judged the easy half.
  const synthetic = withSession.filter((t) => !t.real);
  const realCaptures = withSession.filter((t) => t.real);
  j.atLeast(synthetic.length, 1, "SUBJECTS: synthetic sessions, so the demo arm has a subject");
  j.atLeast(
    realCaptures.length,
    1,
    "SUBJECTS: REAL-capture sessions, so the slow-engine arm has a subject",
  );

  await demoArm(browser, site, j, synthetic[0]);
  await chainArm(browser, site, j, realCaptures[0]);
}

async function demoArm(browser, site, j, subject) {
  j.note(`dragging ${subject.debugPath}`);
  const live = await visit(browser, site.origin, subject.debugPath, {
    settle: (f) => f.phase === "ready" && f.controlsLive > 0,
  });
  const page = live.page;
  try {
    j.expect(
      live.settled && !live.timedOut,
      "the session reached `ready` with live controls, so there is something to scrub",
      `phase=${live.facts.phase} live=${live.facts.controlsLive}`,
    );
    j.countIs(live.pageErrors.length, 0, "no uncaught page errors while the session came up");

    const total = Number(live.facts.totalSteps);

    // THE SAME WAIT AS THE CHAIN ARM'S, AND IT BELONGS ON BOTH. When the
    // chain arm was given this, the demo arm was left reading at `ready` —
    // and on run 39391579661 it failed with the identical symptom one arm
    // over: `seekable=false role=null tabindex=null max=null of 1315`, with
    // all three of its drags landing exactly on the tick they asked for
    // (want == got at f=0.75, 0.3 and 0.55).
    //
    // `readFacts`'s comment beside `seekable` names the build that stamps it:
    // `components/debugger` draws the track on every build and
    // `hydrate.markScrubberSeekable` adds the gesture on the one that can
    // honour it, after `goLive` has published the phase. Fixing one arm and
    // not its sibling is how this journey, 09 and 03 each went red twice.
    //
    // And the LANDING before the first gesture: `ready` precedes the landing's
    // own answer, which could otherwise be taken for a gesture's (see
    // `steppingReadings`).
    await waitForLanding(page);
    await waitForFacts(page, (f) => f.timeline?.seekable === true, 8000);
    const t = await readTrack(page);

    j.expect(
      t.present && t.hitAtCentre,
      "CONTROL: the pointer at the track's own centre lands on the track",
      `hit=${t.hitAtCentre} rect=${JSON.stringify(t.rect)}`,
    );
    j.countIs(t.ticks, TICKS, "the track is drawn as the 48 ticks the control is specified as");
    j.expect(
      t.seekable &&
        t.role === "slider" &&
        t.tabindex === "0" &&
        t.valueMax === String(lastStep(total)),
      "the track is offered as a slider over the whole trace, and no further",
      `seekable=${t.seekable} role=${t.role} tabindex=${t.tabindex} max=${t.valueMax}` +
        ` of ${total} (last coordinate ${lastStep(total)})`,
    );

    // THE DEFECT-FAMILY GUARD. The crawled build must carry the timeline and
    // NOT the promise — the affordance arrives with the bundle that honours it,
    // or this control joins the plus-cursor and the orphaned `cursor: pointer`.
    const served = await servedControl(page, site.origin + subject.debugPath);
    j.countIs(
      served.tracks,
      1,
      "CONTROL: the export ships the timeline itself, so the check below is about a control that exists",
    );
    j.countIs(
      served.announced,
      0,
      "the scriptless build promises no gesture: no role, no tab stop, no range, no cursor class",
    );

    // ── the handle's truthfulness, with nobody dragging ────────────────────
    // THE CONTROL BELOW USED TO CONTAIN ITS OWN ESCAPE HATCH, and it is the
    // vacuity family in its purest form. It read
    //
    //     new Set(readings.map(r => r.handleTick)).size > 1 ||
    //       new Set(readings.map(r => r.step)).size === 1
    //
    // — "a frozen handle is fine if the session never moved". But a session that
    // never moves is precisely the state in which "the handle sits on the tick
    // the session's step names" is untestable: `tickFor` is a pure function of
    // the step, so four readings of one step agree four times for free. The
    // escape disjunct WAS the failure mode.
    //
    // And it was reachable, not theoretical. `steppingReadings` clicks with
    // `.catch(() => {})` and nothing asserted that any click landed, so a dead
    // toolbar produced four identical readings, four free agreements, and a
    // CONTROL that passed by its second disjunct — the whole block green over a
    // session that did not move.
    //
    // So the movement is asserted first, as its own record, read from
    // `data-step` — the session's own account, the field journeys 03 and 09 take
    // their verdicts from, and a fact about the engine rather than about the
    // control being judged. With it in place the agreement below has a subject
    // that is guaranteed to vary, and the disjunct is gone.
    const readings = await steppingReadings(page, total);
    // NOT `countIs(readings.length, 4)`, WHICH COULD NOT FAIL. `steppingReadings`
    // pushes once per iteration of a `for` bounded by its own argument, so the
    // length is 4 by construction and the only way it is not is an exception,
    // which leaves `run()` entirely. A count asserted as the length of the loop
    // that built it is not a test. The number is still pinned — a shortened walk
    // must fail — but it is pinned to readings that FOUND A HANDLE, which is a
    // fact about the page rather than about the iteration.
    j.countIs(
      readings.filter((r) => r.handleTick > 0).length,
      4,
      "four toolbar steps were taken, and each found a handle drawn on the track",
    );
    j.atLeast(
      new Set(readings.map((r) => r.step)).size,
      2,
      "CONTROL: those toolbar steps actually moved the session, so the agreement below is not free",
    );
    j.countIs(
      readings.filter((r) => r.agrees).length,
      readings.length,
      "after every toolbar step the handle sits on the tick the session's own step names",
      );
    j.expect(
      new Set(readings.map((r) => r.handleTick)).size > 1,
      "CONTROL: the readings above are not all one frozen value",
      `steps ${readings.map((r) => r.step).join(",")} ticks ${readings.map((r) => r.handleTick).join(",")}`,
    );

    // ── the drags ──────────────────────────────────────────────────────────
    const drags = [];
    for (const f of DROPS) drags.push(await drag(page, f, total));
    // THE DENOMINATOR IS PINNED TO THE GESTURES, NOT TO THE LOOP.
    //
    // `drags.length === DROPS.length` is true by construction — the loop pushes
    // once per fraction — so it could never fail, while reading as though it
    // had checked something. What is worth checking is that the three gestures
    // were three DIFFERENT gestures: `wanted` is computed from the release
    // coordinate against the laid-out box, so a track with no width, a rect read
    // before layout, or three drops that collapsed onto one point all redden
    // here. Measured 986 / 395 / 723.
    j.countIs(
      new Set(drags.map((d) => d.wanted)).size,
      DROPS.length,
      "three drags were performed, each releasing at a different point on the track",
    );
    j.countIs(
      drags.filter((d) => d.settled).length,
      drags.length,
      "every drag left a LIVE session at a position that stopped changing",
    );
    // The half the sentence above used to hide. A dead session stops changing
    // too, so without this the verdict was satisfiable by a build whose engine
    // never answered — and more easily than by a working one.
    j.countIs(
      drags.filter((d) => d.alive).length,
      drags.length,
      "and the session was still answering when that reading was taken",
    );
    j.countIs(
      drags.filter((d) => d.handleFollowed).length,
      drags.length,
      "while the button was still down the handle sat under the pointer",
      );
    j.countIs(
      drags.filter((d) => d.landedAtDrop).length,
      drags.length,
      "the step the session reports is the step the release point names",
    );
    j.countIs(
      drags.filter((d) => d.markMoved).length,
      drags.length,
      "every drop moved the marked source position, not only the readout",
    );
    j.note(
      "drops " +
        drags.map((d) => `f=${d.fraction} want ${d.wanted} got ${d.landed}`).join("; "),
    );

    // ── a click, and a key ─────────────────────────────────────────────────
    const r = (await readTrack(page)).rect;
    const beforeClick = await readFacts(page);
    await page.mouse.click(r.x + r.w * 0.9, r.y + r.h / 2);
    const clicked = await settlePosition(page);
    const clickWant = stepFor(0.9, total);
    j.expect(
      Math.abs(Number(clicked.facts.step) - clickWant) <= Math.ceil(total / (TICKS * 2)),
      "a click on the track, with no drag at all, takes the session to that point",
      `${beforeClick.step} -> ${clicked.facts.step}, the point names ${clickWant}`,
    );

    const beforeKey = await readFacts(page);
    await page.focus(".dctl");
    await page.keyboard.press("Home");
    const keyed = await settlePosition(page);
    j.expect(
      Number(keyed.facts.step) < Number(beforeKey.step) && Number(keyed.facts.step) >= 1,
      "the slider answers the keyboard it puts itself in the tab order for",
      `Home: ${beforeKey.step} -> ${keyed.facts.step}`,
    );

    // ── EVERY KEY THE CONTROL ADVERTISES IS A KEY IT ANSWERS ────────────
    //
    // The arm above proves ONE key works. This proves the control's own claim
    // about its keys, which is a different statement and the one that goes
    // stale: `aria-keyshortcuts` and the tooltip are derived from
    // `keymap.ScrubKeys`, and a key removed from the dispatcher's `case` while
    // the table kept it would leave the page advertising a key that does
    // nothing. That is exactly what a visitor reported about the buttons — a
    // tooltip naming a key that does not fire is worse than naming none.
    //
    // THE ADVERTISED LIST IS THE SUBJECT SET, read off the page rather than
    // written here, so a build that advertised fewer keys would be judged on
    // fewer and the count assertion below is what catches that.
    const advertised = (await readTrack(page)).keyShortcuts.split(" ").filter(Boolean);
    j.atLeast(advertised.length, 1, "SUBJECTS: keys the scrubber advertises in aria-keyshortcuts");
    const answered = [];
    const inert = [];
    for (const key of advertised) {
      // Re-centred before each key, so a key that moves backwards is not
      // judged from step 1 and a key that moves forwards is not judged from
      // the end — at a boundary a working key and a dead one look identical.
      await page.mouse.click(r.x + r.w * 0.5, r.y + r.h / 2);
      const centred = await settlePosition(page);
      await page.focus(".dctl");
      await page.keyboard.press(key);
      const moved = await settlePosition(page);
      if (Number(moved.facts.step) !== Number(centred.facts.step)) {
        answered.push(`${key}:${centred.facts.step}->${moved.facts.step}`);
      } else {
        inert.push(`${key}@${centred.facts.step}`);
      }
    }
    j.countIs(
      answered.length,
      advertised.length,
      `every key the scrubber advertises moves the session` +
        ` — answered ${answered.join(" ")}${inert.length ? `; INERT ${inert.join(" ")}` : ""}`,
    );

    // AND THE SESSION IS STILL ANSWERING AFTERWARDS, WHICH IS A SEPARATE CLAIM.
    //
    // `SC7/End-asks-for-a-coordinate-past-the-end` SURVIVED the walk above at
    // "counted 8, the claim says 8". Its mutation asks for `total` — one past
    // the last step, because `totalSteps` is a COUNT and the coordinates are
    // zero-based — and the engine does not refuse that: it PANICS
    // (`load_local_calltrace: invalid step_id`) and traps the WASM module. It
    // paints the stop on the way down, so `data-step` changes, `End` scores as
    // "moved", and the walk ends 8 of 8 having killed the session with its last
    // gesture.
    //
    // Nothing downstream could see it. `End` is the LAST key the control
    // advertises, so no key was ever pressed after it. The tooltip verdict
    // below is a DOM attribute read that passes over a corpse. `pageErrors`
    // cannot help either: a trap inside the replay worker raises no `pageerror`
    // on the document, and `probe.mjs` registers no worker-error listener.
    // `settlePosition` has computed `alive` on every one of those readings and
    // the loop threw it away.
    //
    // So the session is asked one more question, which is the arm's own
    // recorded symptom stated as an assertion: "a `Home` pressed afterwards did
    // nothing at all". Re-centred first, so `Home` has somewhere to travel from
    // and a working key cannot read as inert at a boundary.
    //
    // THE ENGINE PINNED SINCE 2026-10-28 NO LONGER TRAPS THERE (codetracer
    // c0408ecad returns an error for an out-of-range step), so against it the
    // same mutation leaves the session alive and `End` goes nowhere: the walk
    // above reports it as `INERT End@…`, and that is where the arm is now aimed.
    // This assertion stays, for an engine that traps again.
    await page.mouse.click(r.x + r.w * 0.5, r.y + r.h / 2);
    const recentred = await settlePosition(page);
    await page.focus(".dctl");
    await page.keyboard.press("Home");
    const afterKeys = await settlePosition(page);
    j.expect(
      afterKeys.alive &&
        Number(afterKeys.facts.step) !== Number(recentred.facts.step),
      "the session still answers a key after every advertised key has been pressed",
      `alive=${afterKeys.alive} settled=${afterKeys.settled}` +
        ` — Home moved ${recentred.facts.step} -> ${afterKeys.facts.step}` +
        ` (the last advertised key was ${advertised[advertised.length - 1]})`,
    );

    // …and the tooltip a pointer user reads names them too, so the list is not
    // only in an attribute assistive technology can see. Checked against the
    // ADVERTISED keys via the printed forms the page itself chose: the arrows
    // are drawn as arrows, so the raw `ArrowLeft` is not what a reader gets.
    const t2 = await readTrack(page);
    const printed = { ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓" };
    const missing = advertised.filter((k) => !t2.title.includes(printed[k] ?? k.replace(/^Page/, "Page ")));
    j.countIs(
      missing.length,
      0,
      `the tooltip names every key the control advertises — "${t2.title}"` +
        `${missing.length ? `; MISSING ${missing.join(" ")}` : ""}`,
    );

    j.countIs(
      live.pageErrors.length,
      0,
      "the whole set of gestures raised no uncaught page error",
    );
  } finally {
    await page.close();
  }
}

/**
 * The same claim against a REAL chain capture, with every seek of a drag held back
 * until the button is up (`SEEK_GATE`).
 *
 * THIS ARM IS WHERE THE COALESCING IS ACTUALLY JUDGED. Against the demo engine
 * a drag drains as fast as it is made and every pointer position reaches the
 * wire; here only the first target and the drop point do, and the
 * gesture is correct precisely BECAUSE the intermediate ones were superseded
 * rather than queued. A suite that ran only on the demo chain would call a
 * scrubber that replays the whole drag at 2 s a frame — arriving at the drop
 * point half a minute late — perfectly healthy.
 *
 * Its assertion texts are reworded rather than prefixed. See `nameCollisions`:
 * a text that CONTAINS a sibling's disarms every mutation arm aimed at the
 * shorter one.
 */
async function chainArm(browser, site, j, subject) {
  j.note(`dragging REAL capture ${subject.debugPath}`);
  const live = await visit(browser, site.origin, subject.debugPath, {
    initScript: SEEK_GATE,
    settle: (f) => f.phase === "ready" && f.controlsLive > 0,
  });
  const page = live.page;
  try {
    j.expect(
      live.settled && !live.timedOut,
      "REAL: the chain session reached `ready` with live controls",
      `phase=${live.facts.phase} live=${live.facts.controlsLive}`,
    );
    j.countIs(live.pageErrors.length, 0, "REAL: the chain session came up with no page errors");

    const total = Number(live.facts.totalSteps);

    // `ready` AND `seekable` ARE TWO EVENTS, AND THIS READ USED TO TAKE THE
    // FIRST FOR THE SECOND. `readFacts`'s own comment beside `seekable` says
    // which build stamps it: "`components/debugger` renders the track on every
    // build and `hydrate.markScrubberSeekable` adds the gesture on the one that
    // can honour it". The settle above waits for `phase === "ready"`, which
    // `goLive` publishes with the controls; the gesture is marked after it.
    //
    // MEASURED on run 39352321787: this assertion read `hit=true
    // seekable=false role=null tabindex=null` while the three drags below it
    // all landed exactly on the tick they asked for — want == got at f=0.75,
    // 0.3 and 0.55. A timeline that seeks correctly and reports no role is not
    // a product that lost its slider; it is a reading taken before the mark
    // was made. It was green on the run before, over the same bytes, and is
    // green on an idle workstation: three browser-driving jobs were sharing
    // the pool.
    //
    // The wait is for the condition the assertion is about, with the timeout
    // AS the failure — so a build that genuinely never marks the track still
    // reddens here, after 8s, with the same sentence.
    //
    // THE LANDING IS WAITED FOR BEFORE THE FIRST DRAG. A chain capture answers
    // its landing in about nine seconds (`lastPositionTick`), after `ready`:
    // the first drag's `before` was then still the served frame, and the
    // landing's answer could arrive during the drag's settle and be read as its
    // result. See
    // `lib/probe.mjs`, "WAITING FOR THE STATE A READING IS ABOUT".
    await waitForLanding(page);
    await waitForFacts(page, (f) => f.timeline?.seekable === true, 8000);
    const t = await readTrack(page);
    j.expect(
      t.present && t.hitAtCentre && t.seekable && t.role === "slider" && t.tabindex === "0",
      "REAL: the chain capture's timeline is a focusable slider under the pointer",
      `hit=${t.hitAtCentre} seekable=${t.seekable} role=${t.role} tabindex=${t.tabindex}`,
    );

    const drags = [];
    for (const f of DROPS) drags.push(await drag(page, f, total, { hold: true }));
    j.countIs(
      new Set(drags.map((d) => d.wanted)).size,
      DROPS.length,
      "REAL: three drags were performed on the chain capture, each releasing somewhere else",
    );
    // THE NEXT VERDICT'S PRECONDITION. A handle that an answered seek has moved is in
    // the right place too, on a page that never paints it.
    j.countIs(
      drags.filter((d) => d.unanswered).length,
      drags.length,
      "REAL: CONTROL — each mid-drag reading was taken with the drag's seek asked for and unanswered",
    );
    j.countIs(
      drags.filter((d) => d.handleFollowed).length,
      drags.length,
      "REAL: the handle stayed under the pointer even while the engine lagged behind it",
    );

    // THE PRECONDITION THE VERDICT BELOW HAD BEEN ASSUMING, AND THIS ARM ALONE
    // HAD NEVER STATED.
    //
    // The demo arm has carried "every drag left a LIVE session at a position
    // that stopped changing" since the `alive` correction; this arm — the one
    // the header calls the interesting one —
    // computed `settled`, `alive` and `quiet` for every drag and asserted none
    // of them. So a reading taken while the engine was still travelling was
    // indistinguishable from a reading taken after it arrived, and the next
    // assertion compared the first kind against the release point and called
    // the product broken. That is exactly what run 34018128849 reported.
    //
    // Stated BEFORE the landing verdict, because it is that verdict's
    // antecedent: "the drag finished somewhere else" is a claim worth making
    // only about a drag that finished. A run where the engine never goes idle
    // now fails HERE, saying the gesture never completed, instead of failing
    // below with a position that was never the gesture's result.
    j.countIs(
      drags.filter((d) => d.settled && d.alive).length,
      drags.length,
      "REAL: each drag ran to a LIVE session with no seek still outstanding, so there is a result to judge",
    );
    j.countIs(
      drags.filter((d) => d.landedAtDrop).length,
      drags.length,
      "REAL: the slow engine still finished each drag at the released point",
    );
    j.countIs(
      drags.filter((d) => d.markMoved).length,
      drags.length,
      "REAL: each drop moved the chain session's marked position",
    );
    j.note(
      "REAL drops " +
        drags.map((d) => `f=${d.fraction} want ${d.wanted} got ${d.landed}`).join("; ") +
        ` — the engine took ${(await page.evaluate(() => window.__seekGate.ms)).join(", ")} ms per seek`,
    );

    // THIS ARM HAD NO DISCRIMINATION CONTROL AT ALL — not even the broken one
    // the demo arm carried. Three swallowed clicks give three identical
    // readings, and `agrees` is a pure function of the step, so three identical
    // readings agree three times and the assertion below passes over a session
    // that never moved. The same guard, on the arm the header calls the
    // interesting one.
    const readings = await steppingReadings(page, total, 3);
    j.atLeast(
      new Set(readings.map((r) => r.step)).size,
      2,
      "REAL: CONTROL — the chain session's toolbar steps reached more than one position",
    );
    j.countIs(
      readings.filter((r) => r.agrees).length,
      readings.length,
      "REAL: the chain capture's handle tracks its session across three toolbar steps",
    );
    j.note(
      `REAL stepping: steps ${readings.map((r) => r.step).join(",")} ` +
        `ticks ${readings.map((r) => r.handleTick).join(",")}`,
    );
  } finally {
    await page.close();
  }
}
