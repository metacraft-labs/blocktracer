// "A visitor who moves is shown which values the motion changed."
//
// Debugger-Integration §4.2 (the pane's job is to mark change) and
// Page-Descriptions.md §7.0 (hydration turns a positioned frame into a stepping
// one — and stepping is the thing the mark is about).
//
// WHY A TIME-TRAVEL DEBUGGER CAN DO THIS AND OTHERS CANNOT
// -------------------------------------------------------
// The position you came from is still queryable, so the diff needs no extra
// recording and no second request: `LocalsFeed` has already held the previous
// position's values on the way past, and captures them as the baseline at the
// one moment the identity of "the position you came from" is knowable — the
// request for the NEW position going out while `forTicks` still names the old.
//
// FOUR DECISIONS, EACH ASSERTED HERE RATHER THAN STATED
// -----------------------------------------------------
// 1. CHANGED MEANS "DIFFERS FROM THE POSITION YOU CAME FROM", for every motion
//    and in both directions. Not "written by this line", not per-tick. Every
//    motion this product offers has a reverse, and the mark has to mean the
//    same thing coming back as it did going in.
// 2. THE COLOUR IS NEUTRAL — changed vs unchanged, never increase vs decrease.
//    A backward step reverses the sense of any directional encoding, so a
//    red/green reading would be wrong on half the motions on the toolbar. That
//    is why this file asserts a MEMBERSHIP (which rows are marked) and never a
//    direction: there is no direction to assert, by design.
// 3. A LONG MOTION MAY MARK EVERYTHING, AND THAT IS CORRECT. Asserted rather
//    than hoped: where every row on screen is marked, every row must still
//    carry its name and its value and the pane must still be a pane. A frame in
//    which everything changed should read as "everything here is different",
//    not as a pane that has broken.
// 4. A NAME THAT WAS NOT IN SCOPE IS "APPEARED", NOT "CHANGED". There is no
//    previous value for it to differ from, and a reader told "changed" would go
//    looking for one. It is the ordinary case on a step INTO a call.
//
// THE FALSE PASS THIS FILE IS WRITTEN AGAINST
// -------------------------------------------
// "A highlight class is present" proves nothing whatsoever. It is satisfied by
// a pane that marks every row, by one that marks a row at random, and — the
// case that actually shipped — by one that marked whichever row the ViewModel
// had SELECTED, under a stylesheet that says "changed". Nor is "some rows are
// marked and some are not" enough: that is satisfied by any arbitrary split.
//
// So the verdict is an EQUALITY OF SETS, taken over a step on which some values
// changed and some did not. A step where everything changed, or nothing did,
// cannot tell a working diff from a blanket highlight, so the existence of a
// mixed step is a counted control of its own — and the marked set is compared
// against a set this journey computes from its OWN two readings of the pane,
// never against anything a fixture supplied.
//
// NOTHING BELOW NAMES A VALUE, A VARIABLE, A STEP OR A TRANSACTION. Rule 4.

import {
  visit,
  readFacts,
  consoleMark,
  waitForConsoleLine,
  POSITION_ANSWERED,
  LOCALS_ANSWERED,
  tickOf,
  waitForValuesSettled,
  waitForSharedView,
  waitForLanding,
  gestureAnswered,
  SHARED_STATE,
} from "../lib/probe.mjs";
import { transactions, landingOf } from "../lib/corpus.mjs";

export const id = "a-motion-says-which-values-it-changed";
export const claim = "A visitor who moves is shown which values the motion changed.";
export const spec = "Debugger-Integration.md §4.2, Page-Descriptions.md §7.0 — BlockTracer";
// 3 subject counts, 7 per arm over two arms, and 7 taken across both walks
// together — the mixed step, the name that arrived, and the everything-marked
// reading are each rarer than one walk can be relied on to produce.
export const assertions = 3 + 2 * 7 + 7;
export const needsEngine = true;

const WALK = 8;

/** One settled reading of the Values pane, as a visitor could read it. */
const paneOf = (facts) => ({
  step: facts.step,
  rows: facts.stateRows,
  note: facts.stateNote,
});

/**
 * Wait for the pane to hold an ANSWER, and then to stop changing.
 *
 * STABILITY WAS NOT SETTLEDNESS, AND THAT IS WHY THIS WALK READ ZEROES. The
 * loop below declares the pane settled after three consecutive identical
 * readings 130ms apart — about 390ms — and "Reading the values at this
 * position…" is perfectly stable for the whole second it is on screen. So the
 * pane's PENDING state satisfied the predicate and the reading was taken of
 * the sentence rather than of the values that arrive after it.
 *
 * MEASURED on `aztec-testnet-frames/0x00689495…`, nine positions:
 * `updateLocals: setting 5 variables` in the log at every one of them, the
 * pane showing the pending sentence and 0 rows at eight, and five rows at all
 * nine when the pane is waited for — 1.1s after the position answer, every
 * time. The header below records the engine and the recording being ruled out
 * one at a time; this is the third thing in the chain and it was the harness.
 *
 * `waitForValuesSettled` FIRST, then stability. The two are different
 * questions and both are needed: the first says the pane has an answer for
 * this position, the second says it has stopped moving. A pane that genuinely
 * has no values settles on its own sentence and passes the first immediately,
 * so this is not a wait for a particular outcome.
 */
async function settled(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  await waitForValuesSettled(page, timeoutMs);
  let seen = "";
  let stable = 0;
  let facts = await readFacts(page);
  while (Date.now() < deadline && stable < 3) {
    await page.waitForTimeout(130);
    facts = await readFacts(page);
    const now = JSON.stringify(paneOf(facts));
    stable = now === seen ? stable + 1 : 0;
    seen = now;
  }
  return paneOf(facts);
}

// ── THE CHAIN ARM'S ZERO IS NOT YET A VERDICT ABOUT THE PRODUCT ───────────
//
// `CHAIN: CONTROL — transitions with values on both sides` reads 0 on
// `aztec-testnet-frames/0x00689495…`, and the engine is not the reason. Asked
// directly over the worker protocol, it answers `ct/load-locals` at every tick
// of that walk — ticks 5 through 13, five named locals each time.
//
// WHAT THE PAGE DOES DEPENDS ON HOW THE DRIVER WAITS, which is the part that
// has to be settled before this is called a defect. Three drives of the same
// subject, same clicks, same `settled`:
//
//   click, then sleep and sample for 20s          5 rows at every sample,
//                                                 from +500ms to +20s
//   click, then `settled` and click again         7 positions of 9 with rows
//   click, then `waitForConsoleLine` + `waitForFacts`
//     then `settled` — i.e. THIS walk             1 position of 9 with rows
//
// The third is the one that is red, and it is also the one that waits
// LONGEST, so "the driver is too fast" does not explain it. Making
// `waitForConsoleLine`'s scan linear instead of quadratic did not move it
// either (1 of 9 before and after), so neither does "the driver starves the
// page", at least not through that loop.
//
// What is known: the page emits ~10,000 console lines on landing and ~7,600
// per step, nearly all of them the replay engine's own INFO and WARN output,
// and the hydration bundle logs TWO `updateDebuggerPosition` and ONE
// `updateLocals` per move. One reply for two position writes is consistent
// with the pane being put back to `lpPending` by a second request the engine
// never answers — `live_locals.LocalsDeadlineMs` would then end it 8s later —
// but the 20s sample above shows no such regression, so that story is not
// established either.
//
// Left RED deliberately. The arm is not ledgered and the wait is not relaxed:
// a journey that goes green by waiting differently would be measuring the
// driver, and the next person should start from the three readings above
// rather than from a silenced assertion.

/**
 * The console index just past the FIRST position line at or after `from` that
 * names `tick` — the attributed answer — so a Values reply is looked for after
 * it and a late reply for the previous position is not taken for this one's.
 */
function positionLineIndex(page, from, tick) {
  const buf = page.__ctConsole;
  for (let i = from; i < buf.length; i += 1) {
    if (POSITION_ANSWERED(buf[i].text) && tickOf(buf[i].text) === tick) return i + 1;
  }
  return from;
}

async function walk(page) {
  const readings = [await settled(page)];
  for (let i = 0; i < WALK; i++) {
    // WAIT FOR THE ENGINE'S ANSWER, not for `step` to differ. A step that lands
    // where it started is a RESULT, and this loop could not tell it from a step
    // still in flight — it spun its full 15s and then took a reading of a
    // position that had already settled.
    //
    // AND THE ANSWER IS ATTRIBUTED, to a live control (codetracer-pm
    // issues/2026-12-05-blocktracer-journeys-act-before-the-live-session-has-settled-one-unledgered-red-per-run.md).
    // The first position line after the click used to end the wait, and a
    // late echo of the previous position is such a line; a click on an `.off`
    // control is dropped without one. `gestureAnswered` waits for step-forward
    // to be live and accepts only a line naming a different tick. Then the
    // Values reply for THAT position (`updateLocals` after the position line),
    // then the pane's answer, then stability (`settled`). The URL is not
    // judged here, so it is not waited for.
    const mark = consoleMark(page);
    const { tick } = await gestureAnswered(page, () => page.click('[data-action="step-forward"]'), {
      url: false,
      control: "step-forward",
    });
    if (tick !== null) {
      await waitForConsoleLine(page, LOCALS_ANSWERED, {
        sinceIndex: positionLineIndex(page, mark, tick),
        budgetMs: 15000,
      });
      await waitForValuesSettled(page);
    }
    readings.push(await settled(page));
  }
  return readings;
}

/**
 * Judge one transition, from THIS journey's own two readings of the pane.
 *
 * The expected sets are computed from what the page reported at the previous
 * position and at this one. Nothing here consults a fixture, and nothing
 * consults the marks in order to decide what the marks should be.
 *
 * Transitions out of a position that showed no rows are not judged: with no
 * previous values there is nothing for the product to diff against, and the
 * feed correctly marks nothing. Judging them would be asserting a claim the
 * product deliberately does not make — and the COUNT of judged transitions is
 * asserted below, so excluding them cannot quietly empty the verdict.
 *
 * A STEP THAT DID NOT MOVE IS NOT A MOTION, and is not judged either. The
 * shared State view marks what the step that PRODUCED the current stop
 * changed, measured against the recording's predecessor rather than against
 * where the visitor came from (codetracer `value_changes.anchorTickFor`). A
 * step that lands where it started keeps those marks, and judging it against
 * an identical previous reading calls every one of them wrong. Measured on the
 * chain subject: nine readings over six distinct positions, and five rows
 * "over-marked" on exactly such a non-move.
 *
 * ONE MARK OR TWO. The served pane draws an arriving name with its own mark;
 * the shared State view has one mark, the changed-value style, and draws an
 * arrival with it — codetracer's intended design (`value_changes.isModified`
 * counts `vchAdded`; codetracer keeps the distinction in the model, guarded by
 * `run-hsf-sdk-mutations.py` arm VD3). With `oneMark`, an arrival is expected
 * to carry the changed mark instead of an arrival mark.
 */
function judge(prev, cur, oneMark) {
  if (prev.rows.length === 0 || cur.rows.length === 0) return null;
  if (prev.step === cur.step) return null;
  const was = new Map(prev.rows.map((r) => [r.name, r.value]));
  const expectChanged = new Set();
  const expectAppeared = new Set();
  const expectUnmarked = new Set();
  for (const r of cur.rows) {
    if (!was.has(r.name)) expectAppeared.add(r.name);
    else if (was.get(r.name) !== r.value) expectChanged.add(r.name);
    else expectUnmarked.add(r.name);
  }
  const markedChanged = new Set(cur.rows.filter((r) => r.changed).map((r) => r.name));
  const markedAppeared = new Set(cur.rows.filter((r) => r.appeared).map((r) => r.name));
  const both = cur.rows.filter((r) => r.changed && r.appeared).map((r) => r.name);

  const diff = (a, b) => [...a].filter((x) => !b.has(x));
  // The marks each row should carry, in the pane's own vocabulary.
  const wantChanged = oneMark ? new Set([...expectChanged, ...expectAppeared]) : expectChanged;
  const wantAppeared = oneMark ? new Set() : expectAppeared;
  return {
    oneMark,
    step: cur.step,
    rows: cur.rows.length,
    expectChanged,
    expectAppeared,
    expectUnmarked,
    markedChanged,
    markedAppeared,
    // Marked but should not be — the "blanket highlight" failure.
    overMarked: diff(markedChanged, wantChanged).concat(diff(markedAppeared, wantAppeared)),
    // Should be marked and is not — the "the feature does nothing" failure.
    underMarked: diff(wantChanged, markedChanged).concat(diff(wantAppeared, markedAppeared)),
    // An unchanged row wearing either mark.
    markedUnchanged: [...expectUnmarked].filter(
      (n) => markedChanged.has(n) || markedAppeared.has(n),
    ),
    both,
    mixed: expectChanged.size > 0 && expectUnmarked.size > 0,
  };
}

/** One arm: drive a session, walk it, and judge every transition. */
async function arm(browser, site, j, subject, tag) {
  j.note(`${tag}: driving ${subject.debugPath}`);
  const live = await visit(browser, site.origin, subject.debugPath, {
    settle: (f) => f.phase === "ready" && f.controlsLive > 0,
  });
  const page = live.page;
  try {
    // THE LANDING READING IS THE MOUNTED PANE'S, ANSWERED. `ready` comes
    // before the shared State view mounts and before the landing's own
    // position answer, and until the mount `stateRows` reads the served
    // `.strow` rows — so reading 0 could be the export's pane and every later
    // one the shared view's, a transition between two renderings judged as a
    // motion (codetracer-pm
    // issues/2026-12-05-blocktracer-journeys-act-before-the-live-session-has-settled-one-unledgered-red-per-run.md).
    // No fallback: a view that never mounts keeps this subject and fails the
    // "went live" record below by name.
    const mounted = await waitForSharedView(page, SHARED_STATE);
    if (mounted) await waitForLanding(page);
    j.expect(
      live.settled && !live.timedOut && mounted,
      `${tag}: the session went live, so the marks on screen are the bundle's`,
      `phase=${live.facts.phase} live=${live.facts.controlsLive}` +
        (mounted ? "" : `; ${SHARED_STATE} never mounted`),
    );
    const readings = await walk(page);
    // The live pane is the shared State view, which has one mark (see `judge`).
    const oneMark = await page.evaluate((sel) => !!document.querySelector(sel), SHARED_STATE);
    j.note(`${tag}: the pane draws ${oneMark ? "ONE mark (the shared State view)" : "two marks"}`);
    const positions = new Set(readings.map((r) => r.step));
    j.atLeast(
      positions.size,
      3,
      `${tag}: CONTROL — the walk moved through distinct positions (${[...positions].join(" → ")})`,
    );

    const verdicts = [];
    for (let i = 1; i < readings.length; i++) {
      const v = judge(readings[i - 1], readings[i], oneMark);
      if (v) verdicts.push(v);
    }
    const judged = verdicts.reduce((a, v) => a + v.rows, 0);
    const differed = verdicts.reduce((a, v) => a + v.expectChanged.size, 0);
    const arrived = verdicts.reduce((a, v) => a + v.expectAppeared.size, 0);
    const held = verdicts.reduce((a, v) => a + v.expectUnmarked.size, 0);
    j.atLeast(
      verdicts.length,
      1,
      `${tag}: CONTROL — transitions with values on both sides, so there is something to judge`,
    );
    // THE BREAKDOWN IS IN THE MESSAGE BECAUSE ONE OF THESE SETS CAN BE EMPTY,
    // and an empty set makes the verdict below it pass over nothing. It is not
    // hypothetical: this walk's source-level arm changes no value IN PLACE —
    // every mark it produces is a name arriving — so `differed` is 0 there and
    // "every row whose value differs carries a mark" is vacuously true on that
    // arm. A mutation arm aimed at it SURVIVED, correctly, and said so.
    //
    // The claim is not weakened by that, because the non-vacuity control for it
    // is taken across BOTH walks below (the mixed step, which requires a
    // non-empty changed set by construction). What would be wrong is leaving a
    // reader to assume this arm's zero was a measurement. It prints the size of
    // what it quantified over.
    j.atLeast(
      judged,
      1,
      `${tag}: CONTROL — rows judged across the walk (${verdicts.length} transitions:` +
        ` ${differed} differed, ${arrived} arrived, ${held} held their value)`,
    );

    // THE TWO DIRECTIONS, SEPARATELY. Over-marking and under-marking are
    // different defects with different causes and neither implies the other: a
    // blanket highlight has zero under-marked rows, and a feature that does
    // nothing has zero over-marked ones.
    const over = verdicts.flatMap((v) => v.overMarked);
    const under = verdicts.flatMap((v) => v.underMarked);
    j.countIs(
      over.length,
      0,
      `${tag}: no row is marked whose value did not differ from the previous position`,
    );
    // THE SIZE OF WHAT THIS QUANTIFIES OVER IS IN THE TEXT, because on one arm
    // it is zero. `differed` is 0 on the source-level walk — every mark it
    // produces is a name ARRIVING, not a value changing in place — so this
    // record is vacuously true there, a mutation arm aimed at it SURVIVED, and
    // the file said so twenty lines above while the transcript line itself read
    // like a measurement. It now reads `(over 0 such rows)`, which is what it
    // is. The claim's non-vacuity is established across BOTH walks by the
    // control in the combined section below.
    j.countIs(
      under.length,
      0,
      `${tag}: every row whose value differs from the previous position carries a mark` +
        ` (over ${differed} such rows)`,
    );
    j.countIs(
      verdicts.flatMap((v) => v.both).length,
      0,
      `${tag}: no row carries both marks at once`,
    );

    return { readings, verdicts };
  } finally {
    await page.close();
  }
}

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);
  const sessions = all.filter((t) => landingOf(t.phase) === "session" && t.hasListing);
  j.subjects(sessions, 3, "transactions whose landing is a session with rows in its Code pane");

  // TWO LISTS, EACH ASSERTED, NO `??` BETWEEN THEM — and BOTH driven. They are
  // not interchangeable here. A source-level recording steps INTO frames, so it
  // is where a name arrives that was not in scope; a rung-3 chain capture
  // reports the machine's own state, whose rows persist across every step and
  // change a few at a time, so it is where a MIXED step is reliable. Each arm
  // supplies the subject the other cannot.
  const synthetic = sessions.filter((t) => !t.real);
  const realCaptures = sessions.filter((t) => t.real);
  j.atLeast(synthetic.length, 1, "SUBJECTS: synthetic sessions, so the source-level arm has a subject");
  j.atLeast(realCaptures.length, 1, "SUBJECTS: REAL-capture sessions, so the chain arm has a subject");

  const a = await arm(browser, site, j, synthetic[0], "SOURCE-LEVEL");
  const b = await arm(browser, site, j, realCaptures[0], "CHAIN");

  const verdicts = [...a.verdicts, ...b.verdicts];
  const readings = [...a.readings, ...b.readings];

  // ── THE MIXED STEP: THE ONLY SHAPE THAT DISCRIMINATES ───────────────────
  // A step on which everything changed, or nothing did, is passed by a blanket
  // highlight and by a feature that does nothing respectively. The claim has to
  // be taken somewhere both answers are on screen at once.
  // THE UNDER-MARKING CLAIM HAS A SUBJECT SOMEWHERE, ASSERTED ONCE.
  //
  // Neither arm can carry this on its own: the source-level walk changes no
  // value in place (`differed` 0, so its copy of "every changed row carries a
  // mark" is vacuous), and the chain walk is one recording. What has to hold is
  // that the pair of walks reached a value that CHANGED — otherwise both copies
  // are vacuous at once and nothing in this file would say so, which is the
  // state the per-arm records cannot detect by construction.
  //
  // Written across the union rather than per arm precisely because it is a claim
  // about the union. If a future corpus change makes the chain walk stop
  // changing values in place too, this reddens and names the condition.
  j.atLeast(
    verdicts.reduce((a, v) => a + v.expectChanged.size, 0),
    1,
    "CONTROL: some position in the two walks changed a value IN PLACE, so the under-marking claim has a subject",
  );

  const mixed = verdicts.filter((v) => v.mixed);
  // THE FLOOR IS 2 AND NOT 1. §4b: an existential control is satisfied by one
  // member of five, and the mixed step is the ONLY shape that discriminates
  // here, so a walk that produced exactly one of them is a claim resting on a
  // single transition. Measured across both arms this walk finds seven.
  j.atLeast(
    mixed.length,
    2,
    "CONTROL: the walks included steps on which SOME values changed and some did not",
  );
  const mixedWrong = mixed.filter(
    (v) => v.overMarked.length || v.underMarked.length || v.markedUnchanged.length,
  );
  const sample = mixed[0];
  j.countIs(
    mixedWrong.length,
    0,
    `on every mixed step the marks are on exactly the values that changed` +
      (sample
        ? ` (first such step: ${sample.markedChanged.size} marked changed,` +
          ` ${sample.expectUnmarked.size} unchanged and unmarked, of ${sample.rows} rows)`
        : ""),
  );
  // A CONTROL THAT WAS TRUE BY CONSTRUCTION HAS BEEN REMOVED FROM HERE.
  //
  // It read
  //
  //     j.countIs(mixed.reduce((a, v) => a + v.expectUnmarked.size, 0) === 0 ? 1 : 0,
  //               0, "CONTROL: those mixed steps had unmarked rows …");
  //
  // and `v.mixed` is DEFINED as `expectChanged.size > 0 && expectUnmarked.size >
  // 0`. Every member of `mixed` therefore has unmarked rows by definition, the
  // sum over a non-empty `mixed` is always positive, the ternary always yields
  // 0, and `countIs(0, 0)` always passes. When `mixed` was empty it failed — but
  // that state is already caught one assertion earlier. It could never fail for
  // the reason its own text gave, and it could never be the only thing failing.
  //
  // It is not re-worded because there is nothing to re-word: ANY control derived
  // from `mixed` is entailed by `mixed`'s definition. What the control was
  // reaching for — "there were enough of these steps for the claim to mean
  // something" — is a statement about how many, and that is the floor raised
  // from 1 to 2 above. One assertion fewer, and the one that remains can fail.

  // ── A NAME THAT WAS NOT IN SCOPE READS AS ITS OWN THING ─────────────────
  const appearedRows = verdicts.reduce((a, v) => a + v.expectAppeared.size, 0);
  j.atLeast(
    appearedRows,
    1,
    "CONTROL: the walks brought names into scope that were not there at the previous position",
  );
  // With two marks an arrival must wear the arrival mark and not the changed
  // one. With one mark (the shared State view) it must wear that mark: drawn
  // like a change by design, but never left unmarked.
  const misread = verdicts.flatMap((v) =>
    [...v.expectAppeared].filter((n) =>
      v.oneMark ? !v.markedChanged.has(n) : v.markedChanged.has(n) || !v.markedAppeared.has(n),
    ),
  );
  j.countIs(
    misread.length,
    0,
    "a name that was not in scope at the previous position is marked as arriving" +
      " (with its own mark where the pane has two; with the changed mark where it has one)",
  );

  // ── EVERYTHING MARKED IS A READING, NOT A BREAKAGE ──────────────────────
  // Decision 3. A long motion may legitimately mark every row on screen; what
  // must not happen is that such a pane stops being a pane.
  const allMarked = readings.filter(
    (r) => r.rows.length > 0 && r.rows.every((x) => x.changed || x.appeared),
  );
  j.atLeast(
    allMarked.length,
    1,
    "CONTROL: the walks reached a position at which EVERY row on screen is marked",
  );
  const broken = allMarked.filter((r) => r.rows.some((x) => !x.name || !x.value) || r.note.length > 0);
  j.countIs(
    broken.length,
    0,
    "a position at which every row is marked still draws every row, with its name and its value",
  );
}
