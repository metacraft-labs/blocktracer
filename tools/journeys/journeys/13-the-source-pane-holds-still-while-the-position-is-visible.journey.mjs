// "A visitor stepping a session sees the source pane hold still while the
//  position is on screen, and sees the position placed in context when it is
//  not."
//
// Page-Descriptions.md §7.0 (hydration "is what turns a POSITIONED first frame
// into a STEPPING one") and Debugger-Integration.md §7, which gives a whole
// navigation 50 ms — a pane that re-lays-out and re-scrolls on every step is
// spending that budget on movement the visitor did not ask for.
//
// THE REPORT THIS JOURNEY EXISTS FOR
// ----------------------------------
//     "When I step in through the instructions listing, the editor scrolls in a
//      way that the caret/cursor/current-line stay as the top line. No other
//      debugger that I know of behaves this way. My expectation is that the
//      editor should auto-scroll only when the caret leaves the visible area and
//      then I would scroll with half a screen perhaps to allow further movement
//      without auto-scroll."
//
// Two sentences, two claims, and they are different claims: the pane must not
// MOVE while the position is visible, and when it does move the position must
// land with context rather than against an edge.
//
// THE TRAP, AND IT IS THE WHOLE REASON THIS FILE IS WRITTEN THE WAY IT IS
// -----------------------------------------------------------------------
// "THE CURRENT LINE IS VISIBLE AFTER STEPPING" PASSES UNDER THE DEFECT.
//
// It is true when the line is pinned to the top of the pane — which is exactly
// what the visitor was complaining about — and it is true when the line is
// properly revealed. A journey shaped that way would have printed GREEN over
// the reported behaviour and certified it. Journeys 03, 06 and 09 all assert a
// marked line and all three were green on the defect; that is not a criticism of
// them, it is the point. They assert that the position is RENDERED. Nothing
// anywhere asserted where the pane was, and "somewhere" is not an answer to a
// complaint about movement.
//
// So `sourceScroll.inView` is read, reported and asserted by NOTHING. The four
// verdicts are the four that discriminate:
//
//   1. A step to a position that is ALREADY ON SCREEN leaves `scrollTop`
//      UNCHANGED. Under the defect, every step re-anchored the pane.
//
//   1b. AND THE POSITION MOVES DOWN THE BOX while it does. `scrollTop` alone is
//      not enough, because the defect had a second mechanism that leaves it
//      perfectly constant: the pane was re-windowed on every stop, so the
//      position sat at row 7 of a document rebuilt beneath it and `scrollTop`
//      was 0 throughout. Measured before the fix, the position stood at 65.7,
//      65.8, 65.9, 66.0, 66.1 and 66.2 pixels from the top over six steps —
//      "the current-line stays as the top line", with nothing scrolling at all.
//      Measured after: 27, 50, 73, 96, 119, 143, 166, 189.
//
//   2. A step to a position that is OFF SCREEN moves `scrollTop`, and the
//      position lands with context: not the first line on screen, not the last,
//      and not flush against either edge. Under the defect the destination was
//      always the top of the pane, which is the "top line" of the report.
//
//   3. Over a run of steps, the number of times the pane MOVED is FEWER than the
//      number of steps — the visitor's complaint expressed as a count. Under the
//      defect the two numbers were equal.
//
// WHY THE COUNT IS OF POSITIONS AND NOT OF `scroll` EVENTS
// --------------------------------------------------------
// Events cannot carry this claim on this product, and saying so is better than
// measuring the wrong thing. `renderPanes` writes the pane with `innerHTML`, so
// the scroller is a NEW element on every render and starts at 0; restoring the
// reader's offset onto it is a change, and fires a `scroll` event, whatever the
// reveal policy then decides. The visitor sees none of that — the write and the
// restore are one synchronous task, so nothing is painted at the zero — but an
// event listener cannot tell a restore from a policy scroll.
//
// The PAINTED offset can: it is read after the step has settled, it is what the
// visitor is looking at, and it is unchanged across a step that should not have
// moved the pane. So the count is of steps that changed `scrollTop`, which is
// the number the report is about.
//
// WHERE `scrollTop` IS READ FROM
// ------------------------------
// The scroller is FOUND by walking out from the marked line (`lib/probe.mjs`,
// `sourceScroll`), not named. `#pane-editor` is the element the
// product's own code holds and it is not the source pane's scroller — `.src` is.
// Measured: `.src` client 512 / scroll 886 on demo source, client 549 / scroll
// 7975 on a chain listing, while the panel on the demo pane does not scroll at
// all (539 == 539). A journey that read the panel's `scrollTop` would have read a
// constant 0 before the fix and 0 after, and a constant supports any assertion
// its author wants.
//
// AND THE FIRST PAINT IS ITS OWN CLAIM, BECAUSE TWO SCROLLS MEET THERE
// --------------------------------------------------------------------
// The served frame opens the pane at the position with `autofocus` on the marked
// row plus a `scroll-margin-block-start` — no script, and the whole mechanism on
// a `just export` build. Then the bundle runs, rewrites the pane and this policy
// decides whether to move it. Two separately-correct changes, landed from two
// different reports, meeting exactly once; the failure available there is a
// double jump that every other assertion in this file is blind to, because both
// endpoints show the position.
//
// The obvious assertion — "the hydrated landing keeps the served offset" — is
// FALSE, and writing it would have been a false RED. The hydrated session does
// not land where the served frame stands: on the demo subject the served frame
// marks `shield.nr:32` and the session lands on `main.nr:1`, a different FILE,
// and on the chain capture the file is the same and the position moves from step
// 128 to step 0. Journey 06 records that move and declines to judge it, and it is
// not this journey's to judge either.
//
// So the first paint is judged by the POLICY'S OWN RULE, applied to the one
// transition whose starting point it does not choose: the pane leaves the served
// offset exactly when that offset no longer shows the position. Three cases —
// different document, same document with the position out of the box, same
// document with it inside — all three written, and the one taken is named in the
// transcript.
//
// AND IT IS DRIVEN OVER BOTH KINDS OF RECORDING
// ---------------------------------------------
// The visitor said "the instructions listing", which is the REAL-capture
// rendering: no source positions resolve, so the pane is a disassembly and the
// "line" is a program counter. That arm is therefore the one the report came
// from and it is not optional. The demo arm is source-level and is the one with
// a short enough document to step OFF the screen inside a journey's patience,
// which is what makes assertion 2 reachable at all. Two arms, each with its
// subject list asserted non-empty, and no fallback between them — a `??` there
// is how six journeys in this directory came to judge only the demo chain.

import {
  visit,
  visitWithoutScript,
  readFacts,
  waitForFacts,
  waitForLanding,
  gestureAnswered,
} from "../lib/probe.mjs";
import { transactions, landingOf } from "../lib/corpus.mjs";

export const id = "source-pane-holds-still-while-the-position-is-visible";
export const claim =
  "A visitor stepping a session sees the source pane hold still while the position is on screen.";
export const spec = "Page-Descriptions.md §7.0; Debugger-Integration.md §7 — BlockTracer";
// 41 -> 43, and it is TWO because the verdict block runs once per surface:
// SOURCE (the debug route's own pane) and LISTING (the whole-file view). The
// first draft wrote 42, counting the assertion rather than its executions, and
// the declared-count check caught it — which is the check earning its place,
// since a miscount is exactly how an arm that silently stopped running looks.
//
// What the added pair asserts is the half `scrollTop` cannot see from the
// other direction: not "did the pane move", but "did the reveal RUN on the
// steps where it chose not to move it". Before `data-reveal-seq` there was
// nothing to ask — a reveal that held still left no trace at all, which is why
// the wait for it in this file used to be a duration.
// 45 -> 47. One per arm: the walk's ending is now asserted to have been the
// trace running out rather than the session dying. See the block at
// `if (!sessionMoved)` — run 34018128849 stopped this walk after one step on a
// 790-step capture and nothing here could say which of three events that was.
// 47 -> 49. One per arm, and they are the guard the `CONTROL: the served
// frame stands off the top` records used to carry by accident: the arm's
// subject is now LOOKED FOR by that property instead of being `[0]` of a
// corpus-ordered filter, so "no capture in this corpus can support the claim"
// is a named, counted subject verdict rather than a control failing with
// every reading below it reported VACUOUS. See the block above the two
// `arm(...)` calls for what moved and why.
export const assertions = 49;
export const needsEngine = true;

// The walk stops at `MAX_STEPS` or when the trace ends, whichever comes first,
// and `MIN_STEPS` is the floor below which there is not enough of a walk to
// judge. The demo recording offers about thirteen steps past its landing and the
// chain captures offer hundreds; one cap and one floor cover both, and neither
// number is an expectation about a recording — every verdict below is a relation
// between two things the walk measured.
//
// The cap is what makes the listing arm reach a reveal at all: its box holds 23
// rows and the position starts one row into it, so it takes twenty-odd steps to
// walk out of the bottom. An eight-step walk left that arm — the rendering the
// report was about — judging the hold-still half and nothing else.
const MAX_STEPS = 30;
const MIN_STEPS = 10;

/**
 * Step once and wait for the session to actually move.
 *
 * A predicate, never a sleep. `scrollTop` read before the pane has been
 * rewritten is the PREVIOUS step's reading, and a journey whose central claim is
 * "this number did not change" must never be able to satisfy itself by reading
 * the same frame twice. So the wait is on the position — `data-step` or the
 * marked line — and the scroll reading is taken only after it has moved.
 */
async function stepOnce(page, before) {
  const revealBefore = before.revealSeq ?? null;
  // THE SESSION ADVANCED — asked of the engine's ANSWER, attributed. `moved`
  // is this walk's TERMINATION condition (the demo recording ends after about
  // thirteen steps), and it used to be "`data-step` or the mark differs from
  // before", which a landing that was still being painted also satisfied: the
  // first step's reading was then the landing's, not the step's. The answer is
  // now the gesture's own (`gestureAnswered`), and a step that is not answered
  // inside the budget is "did not move", as before.
  const { tick } = await gestureAnswered(page, () => page.click('[data-action="step-forward"]'), {
    url: false,
    control: "step-forward",
  });
  const now = await readFacts(page);
  const moved = tick !== null && (now.step !== before.step || now.markedNumber !== before.markedNumber);
  // THE REVEAL IS NOW WAITED FOR, and it used to be slept through.
  //
  // This was `waitForTimeout(120)` under the note "the reveal runs inside the
  // same task as the pane write, but the READING is a separate round trip". The
  // note was right and the instrument was a guess: 120ms was chosen against
  // nothing, and on a loaded machine the reading could be taken before the
  // reveal had run — on a journey whose entire subject is what the reveal did.
  //
  // There was nothing else to wait on, because a reveal that holds still moves
  // no scroll, sets no class and fires no event a restore does not also fire.
  // `data-reveal-seq` is that missing trace: `revealCurrentLine` increments it
  // on every call, including the calls where it decides to change nothing.
  if (revealBefore !== null) {
    await waitForFacts(page, (f) => (f.revealSeq ?? -1) > revealBefore, 8000);
  }
  return { moved, facts: await readFacts(page) };
}

/**
 * Would the step's DESTINATION have been on screen without moving the pane?
 *
 * THIS PREDICATE IS THE JOURNEY, AND THE OBVIOUS ONE IS WRONG. The first draft
 * asked whether the position was visible BEFORE the step — which is a question
 * with a constant answer, because the position before the step is where the pane
 * is already looking. It classified a genuine reveal (line 17 to line 23, six
 * lines past the bottom edge) as "a step to a position already on screen", and
 * reported the correct product as broken. A gate that cries wolf gets switched
 * off, and then it is not there for the real one.
 *
 * The question is about the DESTINATION at the OLD offset, and it is exact
 * arithmetic rather than a second measurement: the document is not re-windowed,
 * so a line's offset into the scrolled content is the same before and after the
 * step, and `top + fromTop` recovers it from the reading taken afterwards.
 * Subtracting the offset the pane was at gives where that line WOULD have sat in
 * the box had nothing scrolled.
 *
 * A change of DOCUMENT is classified as off screen whatever the arithmetic says,
 * because the content geometry it is arithmetic over is a different file's.
 */
function destinationWasOnScreen(topBefore, docBefore, after) {
  const s = after.sourceScroll;
  if (!s || !s.scrollable || topBefore === null) return null;
  if (docBefore !== null && after.markedDoc !== docBefore) return false;
  const inContent = s.top + s.fromTop;
  const wouldSitAt = inContent - topBefore;
  return wouldSitAt >= 0 && wouldSitAt + s.lineHeight <= s.boxHeight;
}

/**
 * Walk a session forward, collecting one scroll reading per step.
 *
 * Each entry records whether the step's destination needed a reveal, and whether
 * the pane actually moved — the two numbers every verdict below is a relation
 * between.
 *
 * It returns the trail AND why it stopped, because the caller has to tell a
 * short walk apart from a dead one — see the `stop` field and `stillAnswers`.
 */
/**
 * Does the session still ANSWER? Asked by giving it something it can do.
 *
 * A LIVENESS FLAG IS NOT ENOUGH HERE, and the reason is a deadline. When the
 * replay worker traps, nothing on the document changes: the trap raises no
 * `pageerror` (it is not an error on the document, which is the only thing
 * `probe.mjs` listens for), `#dbg-engine-failure` stays empty and the stepping
 * buttons stay live until the product's own watchdog fires at
 * `EngineDeadlineMs = 45000`. `stepOnce` gives up after fifteen. So a walk that
 * stopped because the engine had just died would read as perfectly healthy for
 * the thirty seconds between those two numbers — which is the whole window this
 * check lives in, and it would have said "alive" through all of it.
 *
 * So the session is ASKED rather than inspected. `step-backward` is the
 * question: whichever way the trace ran out going forward, a session at step N
 * can always go to N-1, so an answer means the engine is still there and a
 * silence means it is not. It is the same move `SC7` forced on the sibling
 * journey — press one more key and see whether anything replies — on the
 * gesture this journey drives.
 */
async function stillAnswers(page) {
  const before = await readFacts(page);
  // ATTRIBUTED, so a late answer to the last forward step cannot be read as
  // this backward one's reply (`gestureAnswered`).
  const { tick, facts } = await gestureAnswered(
    page,
    () => page.click('[data-action="step-backward"]'),
    { url: false, control: "step-backward" },
  );
  return { answered: tick !== null, facts, from: before.step };
}

async function walk(page, maxSteps) {
  const trail = [];
  // WHY THE WALK ENDED, RECORDED WHERE IT ENDS. `trail` is a length and a
  // length cannot answer the question the caller has to ask; see the block on
  // `if (!sessionMoved) break` below, and the assertion in `arm` that reads
  // this.
  let stop = { reason: "the cap", facts: null };
  let prev = await readFacts(page);
  for (let i = 0; i < maxSteps; i++) {
    const topBefore = prev.sourceScroll?.top ?? null;
    const fromTopBefore = prev.sourceScroll?.fromTop ?? null;
    const docBefore = prev.markedDoc ?? null;
    const revealSeqBefore = prev.revealSeq ?? null;
    const { moved: sessionMoved, facts: after } = await stepOnce(page, prev);

    // THE WALK STOPS WHEN THE SESSION DOES, and this is a correctness fix
    // rather than a speed one. The demo recording has about thirteen steps
    // ahead of its landing; a fixed thirty clicked seventeen times at a trace
    // that had ended, and every one of those non-steps entered the trail as a
    // step during which the pane did not move and the position did not advance.
    // The count assertions then read a product that was working perfectly as
    // one that had stopped moving the position — a false RED, which is the
    // direction that gets a gate switched off.
    //
    // A run that ends early is not silently shorter, either: the number of
    // steps actually taken is asserted against a floor below.
    //
    // AND "THE SESSION STOPPED" IS THREE DIFFERENT EVENTS WEARING ONE NAME.
    // The trace ran out; the engine died and answers nothing; or it is alive,
    // has more trace ahead of it, and simply did not answer inside
    // `stepOnce`'s fifteen seconds. The first is the reason this `break`
    // exists. The second is `SC7`'s defect exactly — a walk that killed its
    // session and then read a corpse for eight readings — and it raises no
    // `pageerror`, because a trap inside the replay worker is not an error on
    // the document and `probe.mjs` listens for nothing else.
    //
    // Run 34018128849 ended this walk after ONE step on a 790-step capture and
    // the journey could say only "counted 1, the claim needs at least 10". That
    // is a true sentence that names none of the three, and the three want
    // opposite fixes. So the session's own account of itself is taken HERE, at
    // the moment the walk gives up, and asserted by the caller.
    if (!sessionMoved) {
      stop = { reason: "the session stopped advancing", facts: after };
      break;
    }

    trail.push({
      needsNoReveal: destinationWasOnScreen(topBefore, docBefore, after),
      topBefore,
      fromTopBefore,
      topAfter: after.sourceScroll?.top ?? null,
      moved: (after.sourceScroll?.top ?? null) !== topBefore,
      // DID THE REVEAL RUN? Separate from `moved`, and that separation is the
      // whole point: on a step whose destination is already on screen the
      // reveal runs and deliberately moves nothing, so `moved` is false and
      // says nothing about whether the reveal happened at all.
      revealSeqBefore,
      revealSeqAfter: after.revealSeq ?? null,
      revealAdvanced:
        revealSeqBefore !== null &&
        (after.revealSeq ?? null) !== null &&
        after.revealSeq > revealSeqBefore,
      markedBefore: prev.markedNumber,
      markedAfter: after.markedNumber,
      scroll: after.sourceScroll,
      step: after.step,
    });
    prev = after;
  }
  return { trail, stop };
}

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);
  const withSession = all.filter((t) => landingOf(t.phase) === "session" && t.hasListing);
  j.subjects(withSession, 3, "transactions whose landing is a session with rows in its Code pane");

  const synthetic = withSession.filter((t) => !t.real);
  const realCaptures = withSession.filter((t) => t.real);
  j.atLeast(synthetic.length, 1, "SUBJECTS: synthetic sessions, so the source-level arm has a subject");
  j.atLeast(
    realCaptures.length,
    1,
    "SUBJECTS: REAL-capture sessions, so the instruction listing the report named has a subject",
  );

  // The two prefixes are SYMMETRIC, and that is a requirement of this harness
  // rather than a style choice: `nameCollisions` refuses an assertion whose name
  // CONTAINS another's, because a selftest arm aimed at the shorter one would
  // resolve to two records and silently never run. A bare name paired with a
  // `REAL:`-prefixed one is exactly that shape.
  // ── THE SUBJECT IS CHOSEN BY THE PROPERTY ITS CONTROL NEEDS ───────────
  //
  // Both arms used to take `[0]` of a corpus-ordered filter, and the comment
  // on `CONTROL: the served frame stands off the top` said why that was safe:
  // "Measured 491px on the source arm and 2637px on the listing arm, and both
  // subjects are `[0]` of a corpus-ordered filter, so it is stable."
  //
  // IT WAS NOT STABLE, AND THE SENTENCE AFTER IT IS WHAT HAPPENED. "A future
  // subject whose position sits at the top of its file reddens this and says
  // why." The re-record of the container-3 captures changed which capture is
  // `realCaptures[0]`, the new one lands at step 0 of its listing, its served
  // `scrollTop` is 0, and the journey went red on a control — correctly, and
  // about the corpus rather than the product. Every verdict downstream of it
  // reported VACUOUS, which is the harness saying the same thing.
  //
  // A POSITIONAL PICK IS NOT A SUBJECT FILTER. This journey states what its
  // subject must support and then looks for one, like the `j.subjects` lines
  // above it: the served frame must stand off the top, because "the pane held
  // still" and "the pane moved to the top" are the SAME reading at offset 0
  // and the walk below cannot tell them apart. The corpus is probed with
  // scripting off — no engine, no hydration — so the cost is one static page
  // load per candidate until one qualifies.
  //
  // WHAT STILL FAILS, AND IT IS THE READING THAT MATTERS. If NO capture in the
  // corpus can support the claim, the `j.atLeast` below reddens naming the
  // count, which is the corpus-shaped statement the control was making by
  // accident. The control itself stays where it is: it is measured on the
  // arm's OWN visit, so it also catches a selection that probed something
  // other than what the arm reads.
  const offTop = async (candidates, what) => {
    const readings = [];
    for (const t of candidates) {
      const probe = await visitWithoutScript(browser, site.origin, t.debugPath);
      const top = probe.sourceScroll?.top ?? null;
      readings.push(`${t.debugPath} scrollTop ${top}`);
      if (top !== null && top > 0) {
        j.note(`${what}: chose ${t.debugPath} — served scrollTop ${top}, after ${readings.length - 1} that stood at the top`);
        return { picked: t, tried: readings };
      }
    }
    return { picked: null, tried: readings };
  };

  const sourceSubject = await offTop(synthetic, "SOURCE");
  const listingSubject = await offTop(realCaptures, "LISTING");
  j.atLeast(
    sourceSubject.picked ? 1 : 0,
    1,
    "SUBJECTS: a synthetic session whose served frame stands off the top, so the source arm can tell holding from moving-to-the-top",
  );
  j.atLeast(
    listingSubject.picked ? 1 : 0,
    1,
    "SUBJECTS: a REAL-capture session whose served frame stands off the top, so the listing arm can tell holding from moving-to-the-top",
  );
  if (!sourceSubject.picked || !listingSubject.picked) {
    j.note(
      `no subject stands off the top — synthetic: ${sourceSubject.tried.join("; ")} | real: ${listingSubject.tried.join("; ")}`,
    );
    return;
  }

  const reveals = [
    ...(await arm(browser, site, j, sourceSubject.picked, "SOURCE")),
    ...(await arm(browser, site, j, listingSubject.picked, "LISTING")),
  ];

  // ── WHERE A REVEAL LANDS, ASKED OF EVERY REVEAL THIS RUN PRODUCED ──────
  //
  // WHY THE PER-ARM VERSION OF THIS CLAIM WAS NOT ENOUGH, AND IT IS A
  // MEASUREMENT AND NOT A PRECAUTION. `Z2/the-revealed-position-is-anchored-
  // to-the-top` anchors the reveal to the top of the box instead of centring
  // it, and it SURVIVED two independent full passes against `LISTING: the
  // revealed position is NOT the first line on screen`. Measured here, on the
  // mutated tree:
  //
  //   unmutated  LISTING  30 steps → 29 already on screen, 1 DEPARTURE, 1 unclamped reveal
  //   mutated    LISTING  30 steps → 30 already on screen, 0 DEPARTURES, 0 reveals
  //
  // THE MUTATION ERASES ITS OWN SUBJECT. Centring leaves about half a box
  // below the revealed line, so the walk departs again a dozen steps later;
  // top-anchoring leaves a WHOLE box below it, and a thirty-step walk never
  // departs a second time. The arm's assertion then had nothing to quantify
  // over, `countIs(0, 0)` was green, and a defect that makes itself
  // unobservable read as a defect that was not there. A self-erasing mutation
  // is the hardest kind for a per-subject arm to catch, because the harder the
  // defect bites the fewer subjects survive to notice it.
  //
  // The whole target rested on ONE reveal out of a thirty-step walk. So the
  // destination claim is also made over the UNION of both arms' reveals: two
  // documents of very different lengths, and it can only lose its subject if
  // NEITHER produced a reveal clear of both ends — which is the SUBJECTS
  // assertion immediately below, not a silent zero.
  //
  // The per-arm assertions stay exactly as they are. They say something this
  // one does not: that the policy holds for THAT rendering. This says the
  // policy holds at all, and it is the one a self-erasing mutation cannot
  // starve.
  const clear = reveals.filter((r) => r.top > 0 && r.top < r.range);
  j.atLeast(
    clear.length,
    1,
    "SUBJECTS: reveals across both renderings that landed clear of both ends of their document",
  );
  j.countIs(
    clear.filter((r) => r.indexOnScreen === 0).length,
    0,
    "no reveal in EITHER rendering puts the position on the first line of the box",
  );
}

/**
 * The claim, over one recording. The same eleven assertions for both renderings
 * — the policy is not allowed to be right on source and wrong on a disassembly,
 * which is the surface the report was actually about.
 *
 * RETURNS the scroll readings of the reveals this arm produced, so `run` can
 * state the destination claim over both arms at once. See the comment there:
 * a mutation that anchors the reveal to the top of the box also stops the walk
 * from ever departing again, and a per-arm subject list is what that starves.
 */
async function arm(browser, site, j, subject, rendering) {
  const tag = `${rendering}: `;
  j.note(`${tag}driving ${subject.debugPath}`);

  // ── FIRST PAINT: `autofocus` AND THIS POLICY ARE TWO SCROLLS ──────────
  //
  // They are separately correct and they meet once, and that is the shape of
  // interaction two changes landed by two people get wrong. The served frame
  // opens the pane at the position with `autofocus` on the marked row plus a
  // `scroll-margin-block-start` — no code, and it is the whole mechanism on a
  // `just export` build. Then the bundle runs, rewrites the pane, and this
  // policy decides whether to move it.
  //
  // The risk is a double jump: the browser places the position before first
  // paint and hydration immediately yanks it somewhere else, which is a worse
  // reading experience than either mechanism alone and is invisible to every
  // other assertion here because both endpoints show the position.
  //
  // WHAT WAS MEASURED, because the obvious assertion is wrong. "The hydrated
  // landing keeps the served offset" is FALSE, and asserting it would have been
  // a false red: the hydrated session does not land where the served frame
  // stands. On the demo subject the served frame marks `shield.nr:32` and the
  // session lands on `main.nr:1` — a DIFFERENT DOCUMENT — and on the chain
  // capture the document is the same and the position moves from step 128 to
  // step 0. Journey 06 records that move and declines to judge it; it is not
  // this journey's to judge either.
  //
  // So the claim is the POLICY'S OWN RULE, applied to the one transition it
  // does not control the start of: the pane moves off the served offset exactly
  // when that offset no longer shows the position. Three cases, all three
  // stated, and the one taken is reported — a future landing that agrees with
  // the served frame exercises the "must not move" side and this assertion is
  // already written for it.
  const served = await visitWithoutScript(browser, site.origin, subject.debugPath);
  const ss = served.sourceScroll;
  j.expect(
    !!ss && ss.scrollable === true && ss.inView === true,
    `${tag}COMPOSE: with scripting off, the served frame already puts the position on screen`,
    ss
      ? `${served.markedDoc} line ${served.markedNumber} at ${ss.fromTop}px of a ${ss.boxHeight}px box, scrollTop ${ss.top}`
      : "no scroller found from the marked line on the served frame",
  );

  const live = await visit(browser, site.origin, subject.debugPath, {
    settle: (f) => f.phase === "ready" && f.controlsLive > 0,
  });
  const page = live.page;
  try {
    // THE HYDRATED LANDING, PAINTED. `ready` is published before the landing's
    // own answer is painted, so the facts at `ready` can still be the served
    // frame — and then "the hydrated landing" below was the served pane, its
    // offset compared with itself. Waited for: the landing's answer on the DOM,
    // and at least one live reveal (`data-reveal-seq`, which the exporter does
    // not write).
    await waitForLanding(page);
    const landed = (await waitForFacts(page, (f) => (f.revealSeq ?? 0) >= 1, 15000)).facts;
    const hs = landed.sourceScroll;
    j.expect(
      !!hs && hs.scrollable === true && hs.inView === true,
      `${tag}COMPOSE: and the hydrated landing puts the position on screen too`,
      hs
        ? `${landed.markedDoc} line ${landed.markedNumber} at ${hs.fromTop}px, scrollTop ${hs.top}`
        : "no scroller found from the marked line after hydration",
    );

    // Which of the three cases this landing is, decided from the served reading
    // and the hydrated one, and then the rule for that case.
    const sameDoc = !!ss && !!hs && served.markedDoc !== null && served.markedDoc === landed.markedDoc;
    const wouldShow =
      sameDoc && destinationWasOnScreen(ss.top, served.markedDoc, landed) === true;
    const held = !!hs && !!ss && hs.top === ss.top;

    // THE ESCAPE DISJUNCT IS GONE, AND THE CONDITION IT ABSORBED IS ASSERTED.
    //
    // Both "MUST move" branches read `ok = !held || ss.top === 0`. The reasoning
    // behind the disjunct was sound — at a served offset of 0, "the pane held"
    // and "the pane moved to the top" are the SAME reading, so `!held` would be
    // a false red — but the shape is the one this directory has been correcting
    // all day: a verdict that excuses its own blind spot instead of naming it.
    //
    // It was defensible for a second reason too, and that reason is the problem.
    // In a MUST-move branch with `ss.top === 0` the destination is by definition
    // not visible at offset 0, so a pane that held there fails `COMPOSE: and the
    // hydrated landing puts the position on screen too` — a DIFFERENT record, a
    // few lines above. The journey would go red; THIS record would go green, and
    // a `selftest.mjs` arm aimed at its text would score SURVIVED. That is
    // exactly what the breakpoint journey's `countIs(0, 0)` did, and an
    // assertion's own guard has to sit with it rather than somewhere else in the
    // file.
    //
    // So the discriminating precondition is now its own record, unconditional on
    // which of the three cases the landing takes: the served frame stands at a
    // non-zero offset, so "held" and "moved to the top" are distinguishable
    // readings. Measured 491px on the source arm and 2637px on the listing arm,
    // and both subjects are `[0]` of a corpus-ordered filter, so it is stable. A
    // future subject whose position sits at the top of its file reddens this and
    // says why — "this recording can no longer support the claim" — instead of
    // passing over a comparison it cannot make.
    j.expect(
      !!ss && ss.top > 0,
      `${tag}CONTROL: the served frame stands off the top, so holding and moving-to-the-top are different readings`,
      `served scrollTop ${ss?.top} over a ${ss?.range}px range`,
    );

    let why;
    let ok;
    if (!sameDoc) {
      why = `the session landed in a different document (${served.markedDoc} -> ${landed.markedDoc}), so the served offset means nothing and the pane MUST move`;
      ok = !held;
    } else if (!wouldShow) {
      why = `same document, but the landing position is not visible at the served offset ${ss.top}, so the pane MUST move`;
      ok = !held;
    } else {
      why = `same document and the landing position is visible at the served offset ${ss.top}, so the pane MUST NOT move`;
      ok = held;
    }
    j.expect(
      ok,
      `${tag}COMPOSE: hydration moves the pane off the served offset only when that offset no longer shows the position`,
      `${why} — scrollTop ${ss?.top} -> ${hs?.top}`,
    );
    j.expect(
      live.settled && !live.timedOut,
      `${tag}the session reached \`ready\` with live controls, so there is something to step`,
      `phase=${live.facts.phase} live=${live.facts.controlsLive}`,
    );

    // THE INSTRUMENT, BEFORE THE VERDICT. A pane with no scroll range cannot
    // demonstrate either behaviour: "it did not move" is vacuously true of
    // something that cannot move, and that is precisely the false green this
    // journey would produce if it read the wrong element. Asserted, not assumed.
    const at0 = landed.sourceScroll;
    j.expect(
      !!at0 && at0.scrollable === true,
      `${tag}INSTRUMENT: the source pane has a scroller, so "it did not move" is a fact and not a vacuity`,
      at0 ? `range=${at0.range}px over a ${at0.boxHeight}px box` : "no scroller found from the marked line",
    );
    j.atLeast(
      at0?.range ?? 0,
      1,
      `${tag}INSTRUMENT: that scroller has somewhere to go`,
    );

    const { trail, stop } = await walk(page, MAX_STEPS);

    // WHICH OF THE THREE ENDINGS THIS WAS, ASKED OF THE SESSION AND NOT OF THE
    // STEP COUNT.
    //
    // Stated BEFORE the floor below, because it is the floor's diagnosis: when
    // the walk comes up short, "counted 1, the claim needs at least 10" says
    // that a judgement could not be made and this says why. A session that has
    // stopped answering is a RED and it is the product's red — it is `SC7`'s
    // defect, on a different gesture — so this is an assertion and not a note.
    //
    // A walk that ran to the cap was not stopped by anything and has nothing to
    // explain, so it is not asked; one that stopped early is. The engine notice
    // and the live-control count are carried in the detail beside the answer —
    // not as the test, for the deadline reason in `stillAnswers`, but because a
    // red should say everything the session had to say about itself.
    const stopFacts = stop.facts;
    const reply = stopFacts === null ? null : await stillAnswers(page);
    j.expect(
      reply === null || reply.answered,
      `${tag}CONTROL: the walk ended with the session still able to act, so a short walk means the trace ran out and not that the engine died`,
      reply === null
        ? `walked the full ${MAX_STEPS}-step cap, so nothing stopped it`
        : `${stop.reason} after ${trail.length} step(s), at step ${stopFacts.step} of ${stopFacts.totalSteps};` +
          ` stepping back then moved ${reply.from} -> ${reply.facts.step}` +
          ` (engine notice "${reply.facts.engineNotice}", ${reply.facts.controlsLive} live control(s))`,
    );

    // CONTROL ON THE GESTURE, IN TWO PARTS. Neither is the verdict — together
    // they are the proof that the clicks reached the engine, so that a "the pane
    // did not move" reading below is a statement about the policy and not about
    // a session that never stepped. `moves < walked` and "no step scrolled" are
    // both trivially true of a walk of length zero.
    j.atLeast(
      trail.length,
      MIN_STEPS,
      `${tag}CONTROL: the session stepped far enough to judge (the walk stops when the trace does)`,
    );
    const advanced = trail.filter((t) => t.markedAfter !== t.markedBefore).length;
    j.countIs(
      advanced,
      trail.length,
      `${tag}CONTROL: every step of that walk moved the position`,
    );

    // ── VERDICT 1 — THE ONE THAT CATCHES THE REPORTED DEFECT ──────────────
    //
    // Of the steps that began with the position ON SCREEN, how many moved the
    // pane? The answer must be zero, and the number of such steps is asserted
    // first: "every step from a visible position left the pane alone" is
    // vacuously true of a run that never had one.
    const noRevealNeeded = trail.filter((t) => t.needsNoReveal === true);
    j.atLeast(
      noRevealNeeded.length,
      1,
      `${tag}SUBJECTS: steps whose destination was already on screen`,
    );
    const movedAnyway = noRevealNeeded.filter((t) => t.moved);
    j.countIs(
      movedAnyway.length,
      0,
      `${tag}a step to a position already on screen leaves \`scrollTop\` UNCHANGED`,
    );

    // ── AND THE REVEAL RAN ANYWAY ─────────────────────────────────────────
    //
    // THE PAIRING IS THE CLAIM, and neither half is worth much alone. The
    // assertion above says the pane did not move; on its own that is equally
    // true of a build where the reveal never ran, never was called, or threw
    // on its first line. This says the reveal RAN on those same steps — the
    // ones where it decided to hold still — so "held still" is a decision the
    // product made and not an absence.
    //
    // IT IS ASSERTED ON `noRevealNeeded` DELIBERATELY, and that is what keeps
    // it from being a second spelling of `scrollTop`. Asserted over every step
    // it would be satisfied by the steps that scrolled, which are exactly the
    // ones the existing assertions already cover; asserted over the steps that
    // did NOT scroll, the counter is the only evidence that anything happened.
    //
    // `data-reveal-seq` is published by `revealCurrentLine` at entry, so it
    // counts reveals and not scrolls: two reveals that both hold still advance
    // it by two.
    const heldStillWithoutRevealing = noRevealNeeded.filter((t) => !t.revealAdvanced);
    j.countIs(
      heldStillWithoutRevealing.length,
      0,
      `${tag}and the reveal RAN on each of those steps — the pane held still by decision, not by absence`,
    );

    // ── VERDICT 1b — THE HALF `scrollTop` ALONE CANNOT SEE ────────────────
    //
    // `scrollTop` is not sufficient, and this assertion is here because the
    // reported defect had a SECOND mechanism that leaves it perfectly constant.
    // The bundle used to re-window the document on every stop — dropping every
    // line above `currentLine - 6` — so the position sat at row 7 of a document
    // that was rebuilt beneath it. `scrollTop` was 0 before that step and 0
    // after, and every assertion above would have gone green over a pane whose
    // content shifted up by a line each time and whose position never left the
    // top. That is the visitor's sentence exactly: "the current-line stays as
    // the top line".
    //
    // So the pane holding still is asserted the way the visitor perceives it —
    // if the viewport did not move and the position moved to another line, the
    // position must now be somewhere ELSE in the box. Measured before the fix:
    // 65.7, 65.8, 65.9, 66.0, 66.1, 66.2 pixels from the top over six steps
    // that walked six lines. Measured after: 293, 345, 368, 391, 415, 438.
    //
    // HALF A LINE, not a whole one and not zero. A step moves at least one line
    // pitch, so the true delta is never smaller than that; the floor is set
    // below it to absorb the sub-pixel drift visible in the numbers above, and
    // above zero so that rounding cannot manufacture a pass.
    const heldButAdvanced = noRevealNeeded.filter((t) => {
      if (!t.scroll || t.fromTopBefore === null) return false;
      return Math.abs(t.scroll.fromTop - t.fromTopBefore) >= t.scroll.lineHeight / 2;
    });
    j.countIs(
      heldButAdvanced.length,
      noRevealNeeded.length,
      `${tag}the position moves DOWN the box while the pane holds still, rather than staying pinned to one offset`,
    );
    j.note(
      `${tag}the position's distance from the top of the box, step by step: ` +
        trail.map((t) => t.scroll?.fromTop).join(" "),
    );
    if (movedAnyway.length > 0) {
      j.note(
        `${tag}moved anyway: ` +
          movedAnyway.map((t) => `${t.markedBefore}->${t.markedAfter} top ${t.topBefore}->${t.topAfter}`).join(", "),
      );
    }

    // ── VERDICT 3 — THE COMPLAINT AS A COUNT ──────────────────────────────
    //
    // Stated before verdict 2 because it does not depend on the run having
    // produced a departure, and because it is the sentence the report is: the
    // pane moved on EVERY step. `countIs` on the number of moves, so the
    // measurement is in the transcript whichever way it goes, and a strict
    // inequality against the step count as the verdict.
    const moves = trail.filter((t) => t.moved).length;
    j.note(
      `${tag}${trail.length} steps, ${moves} of them moved the pane; tops ` +
        trail.map((t) => t.topAfter).join(" "),
    );
    j.expect(
      moves < trail.length,
      `${tag}over ${trail.length} steps the pane moved FEWER than ${trail.length} times`,
      `it moved ${moves} times`,
    );

    // ── VERDICT 2 — WHERE THE POSITION LANDS WHEN THE PANE DOES MOVE ──────
    //
    // BOTH ARMS MUST REACH A REVEAL, which is why `STEPS` is what it is. An
    // earlier draft walked eight steps and branched on whether a departure had
    // happened, recording four "nothing to judge" assertions when it had not.
    // That kept the declared count constant and judged nothing: the listing arm
    // — the rendering the visitor actually reported — never left its box in
    // eight steps and so never judged the reveal at all. A branch whose empty
    // side records passes is trap 3 with extra steps. The subject list is
    // asserted non-empty instead, and the walk is long enough to produce one.
    const departures = trail.filter((t) => t.needsNoReveal === false);
    j.atLeast(departures.length, 1, `${tag}SUBJECTS: steps whose destination was off screen`);

    const revealed = departures.filter((t) => t.moved);
    j.countIs(
      revealed.length,
      departures.length,
      `${tag}a step to a position off screen MOVES the pane`,
    );

    // WHERE THE CONTEXT CLAIMS MAY BE MADE, AND WHERE THEY MAY NOT.
    //
    // "A line of context on both sides" is not a claim any policy can honour at
    // the ends of a document: the first line of a file has nothing above it and
    // the last has nothing below, and a scroller clamped to 0 or to its maximum
    // is at exactly that. Asserting it there would be demanding a scroll that
    // does not exist, and the journey would be reporting a correct product as
    // broken — the failure direction that gets a gate switched off.
    //
    // So the context claims are scoped to reveals that landed with the scroller
    // strictly inside its range, and THAT set is asserted non-empty in its own
    // right. Without the second half this scoping would be the vacuity it is
    // guarding against.
    const unclamped = departures.filter(
      (t) => t.scroll && t.scroll.top > 0 && t.scroll.top < t.scroll.range,
    );
    j.atLeast(
      unclamped.length,
      1,
      `${tag}SUBJECTS: reveals that landed away from both ends of the document`,
    );

    // "Not the first line on screen" is the report stated exactly: under the
    // reported behaviour the destination was ALWAYS the top line.
    const atTop = unclamped.filter((t) => t.scroll.indexOnScreen === 0);
    j.countIs(atTop.length, 0, `${tag}the revealed position is NOT the first line on screen`);
    const atBottom = unclamped.filter((t) => t.scroll.indexOnScreen === t.scroll.onScreen - 1);
    j.countIs(atBottom.length, 0, `${tag}nor is it the last line on screen`);

    // The same claim in pixels rather than in indices, so a pane that put the
    // line one pitch inside the edge could not pass by arithmetic on line
    // counts. One line of clearance is a FLOOR — the policy centres — and it is
    // stated as a floor so that a future policy of "a third of a screen" would
    // still satisfy the claim this journey is making.
    const flush = unclamped.filter(
      (t) => t.scroll.fromTop < t.scroll.lineHeight || t.scroll.fromBottom < t.scroll.lineHeight,
    );
    j.countIs(
      flush.length,
      0,
      `${tag}the revealed position has at least a line of context on both sides`,
    );
    j.note(
      `${tag}${departures.length} reveal(s), ${unclamped.length} of them clear of both ends: ` +
        unclamped
          .map(
            (t) =>
              `line ${t.markedAfter} at index ${t.scroll.indexOnScreen}/${t.scroll.onScreen}` +
              ` (${t.scroll.fromTop}px from the top, ${t.scroll.fromBottom}px from the bottom)`,
          )
          .join("; "),
    );
    // The scroll readings of every reveal this arm produced, clamped ones
    // included — `run` applies its own end-of-document filter, so the two
    // callers cannot disagree about what "clear of both ends" means.
    return departures.filter((t) => t.scroll).map((t) => t.scroll);
  } finally {
    await page.close();
  }
}
