// "A visitor who clicks a row in the navigation regions sees the position move
//  THERE."
//
// Debugger-Integration.md §3 (the deferred `ct/goto-ticks` item) and §4.2, which
// calls this "the single most valuable interaction in the product — 'take me to
// the line that wrote this value'".
//
// WHY THIS IS A SECOND JOURNEY AND NOT A CASE IN 03
// -------------------------------------------------
// Journey 03 drives the TOOLBAR, and the toolbar and the rows are two different
// code paths that arrive at the same store. `invoke` goes through the ViewModel's
// `invokeToolbarStep`; a row click goes through `gotoTicks`, which sends
// `ct/goto-ticks` and — unlike the toolbar — does NOT call `applyStop` itself. It
// relies entirely on the position arriving back as an unsolicited event.
//
// So a defect that leaves the toolbar working and the rows dead is available,
// and it is the exact shape this repository's README already records from the
// sibling product: `test_every_entry_form_reaches_the_application` proved every
// URL form CLASSIFIES while the function that would consult the classifier at
// run time had ZERO CALLERS. Nothing noticed, because nothing asserted that the
// gesture produced anything. A row whose click handler was never bound, or whose
// bound handler returns before sending, is that defect with a different name —
// and until this file existed, eight journeys and 68 assertions did not click a
// single row.
//
// THE TRAP, THE SAME ONE 03 IS WRITTEN AGAINST
// --------------------------------------------
// Verification-Harness-Traps.md §2: a chain of `success: true` is not a result.
// Measured against the bundle blocktracer.org was serving while this file was
// written, a call-trace row click returns `ct/goto-ticks` success, advances `?t=`
// from absent to 1 and rewrites the recovery anchor from `main.nr:1` to
// `main.nr:12` — while `data-step` stays pinned at 128 and the source pane
// carries ZERO position marks. Every success along the way was real.
//
// So the URL is a CONTROL — proof the gesture reached the engine — and never the
// verdict. The verdict is the step the page reports and the line the pane marks.
//
// AND THE VERDICT IS "THERE", NOT "SOMEWHERE"
// -------------------------------------------
// The claim is that the position moves to the row the visitor clicked, so the
// assertion is an EQUALITY between two things the page reports: the step the row
// names in its own `data-step`, and the step the session reports afterwards.
// "The step changed" would be satisfied by a jump that landed anywhere, which is
// most of what a broken seek does. Nothing here names a step — the target is
// discovered by reading the rows, per rule 4.
//
// AND IT IS DRIVEN OVER BOTH KINDS OF RECORDING
// ---------------------------------------------
// THE DEFECT THIS SECTION EXISTS FOR WAS IN THIS FILE. Until 2026-09-01 the
// subject was chosen as
//
//     withSession.find((t) => !t.real) ?? withSession[0]
//
// which PREFERS a synthetic fixture. With 15 synthetic sessions in the corpus
// the `??` arm could never be reached, so eighteen assertions and thirteen
// killed mutation arms had proven the gesture exclusively on the demo chain —
// while a visitor reported the mark not following their jumps on a REAL
// `aztec-testnet` transaction. Machinery present, correct, and pointed at the
// wrong subject: the same shape as `demo_session.nim`'s `FixtureLine = 32`,
// which made 115 assertions tautological.
//
// Measured on production the day this was written, the two worlds differ
// exactly where it matters: on all six real captures the call trace and event
// log render NO rows at all — the recordings resolve no source positions, so
// there is nothing to click — while the demo chain renders seven navigable
// rows and the jump works. A synthetic-only subject could not see that.
//
// So the arms are SEPARATE and BOTH REQUIRED, and neither may fall back to the
// other. The real arm asserts what a real capture must honour whether or not it
// has rows: the mark exists, the mark FOLLOWS the session, and a region with no
// rows SAYS SO rather than rendering an empty box. A silent empty region is the
// visitor's "it does nothing when I click", and it is the one state that must
// never read as healthy.
//
// EMPTY SETS. `j.atLeast(…, 1)` guards each subject list, because universal
// quantification over nothing passes: "every real capture jumps correctly" is
// vacuously true of a corpus with no real captures, and that is precisely how
// the gap above stayed invisible for as long as it did.

import {
  visit,
  readFacts,
  waitForFacts,
  gestureAnswered,
  waitForLanding,
  waitForShown,
  urlNames,
  SHARED_EVENTLOG,
  SHARED_VIEW_MOUNT_MS,
} from "../lib/probe.mjs";
import { transactions, landingOf } from "../lib/corpus.mjs";

export const id = "a-jump-moves-the-position";
export const claim =
  "A visitor who clicks a row in the navigation regions sees the position move there.";
export const spec = "Debugger-Integration.md §3, §4.2 — BlockTracer";
export const assertions = 38;
export const needsEngine = true;

/**
 * The LIVE rows of each navigation region: CodeTracer's shared Call Trace and
 * Event Log views. Both carry their step as `data-rr-ticks`; a call-trace row
 * links through `.call-text`, an event-log row is itself the control. The
 * served frame writes `.ctrow` and `.evrow`, which `servedNavRows` reads. The
 * Event Log view is mounted only once its tab is shown, so until then that
 * pane still holds the served `.evrow` rows.
 */
const CT_LIVE = ".calltrace-call-line";
const EV_LIVE = "tr.eventLog-row";
const NAV_LIVE = `${CT_LIVE},${EV_LIVE}`;

/**
 * How long the engine gets to answer with a call trace before a wait for it is
 * called a dead feed.
 *
 * IT IS A TOLERANCE FOR THE RUNNER, NOT THE CLAIM. The claim is "the engine's
 * rows arrived"; both waits below are for the asserted condition, so a feed
 * that never answers still runs the budget out and fails with the counts it
 * would have failed with anyway.
 *
 * MEASURED ON THIS JOURNEY'S OWN REAL SUBJECT, idle, five trials: 1423, 1453,
 * 1434, 1480 and 1503 ms from `ready` to the first `.calltrace-call-line`, four
 * rows every time. The budget was 15000 — a tenfold margin — and it still ran
 * out in CI, on a runner that was carrying a 386,502-object R2 staging job and
 * three other `ci` runs: `journeys-bite (8)` of run 41363664689 reported this
 * journey's REAL call-trace assertion as `served 6 call-trace row(s), hydrated
 * 0 in the DOM`, which is the reading the mutation it was aimed at produces, so
 * arm `M/the-calltrace-reply-is-discarded-again` recorded NEVER RAN — "the
 * assertion is ALREADY RED before the mutation" — and proved nothing. A
 * baseline that fails for the same reason as the defect cannot judge the
 * defect.
 *
 * 45 SECONDS BECAUSE THE SUITE ALREADY SAYS SO: it is the prevailing
 * page-level budget across `tools/journeys/journeys` (eleven uses against ten
 * of 15000), so this stops being the outlier rather than becoming a new
 * number. The comment on the demo arm's wait records the same failure mode
 * arriving once before, on run 39352321787, "produced by a feed that was three
 * seconds late rather than dead".
 */
const ENGINE_ANSWER_MS = 45000;

/**
 * The rows of one navigation region, as the page presents them.
 *
 * RENDERED, NOT PRESENT — the same rule probe.mjs states for `.srcline`. The
 * call trace holds rows for sections that are not on screen, and a journey that
 * counted the DOM would quantify over rows no visitor can click.
 */
const readRows = (page, selector) =>
  page.evaluate((sel) => {
    const shown = (e) =>
      !!e &&
      typeof e.checkVisibility === "function" &&
      e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const all = [...document.querySelectorAll(sel)];
    const onScreen = all.filter(shown);
    const step = (r) => r.getAttribute("data-step") ?? r.getAttribute("data-rr-ticks");
    return {
      total: all.length,
      shown: onScreen.length,
      // A row "names a step to jump to" when it carries the coordinate the seek
      // is made of. `gotoTicks` returns before sending for a row that does not,
      // so a region of rows without one is a region of inert rows.
      shownNamingAStep: onScreen.filter((r) => (step(r) ?? "").length > 0).length,
      steps: onScreen.map(step),
    };
  }, selector);

/** The index, among ALL rows of `selector`, of one on screen naming a step the session is not on. */
const pickTarget = (page, selector) =>
  page.evaluate((sel) => {
    const shown = (e) =>
      !!e &&
      typeof e.checkVisibility === "function" &&
      e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const all = [...document.querySelectorAll(sel)];
    const now = document.querySelector(".dbg")?.getAttribute("data-step");
    const step = (r) => r.getAttribute("data-step") ?? r.getAttribute("data-rr-ticks");
    const row = all.filter(shown).find((r) => (step(r) ?? "") !== "" && step(r) !== now);
    if (!row) return null;
    return {
      index: all.indexOf(row),
      step: step(row),
      label: (row.textContent ?? "").trim().slice(0, 60),
    };
  }, selector);

/**
 * Every pane in the session, and whether it says ANYTHING.
 *
 * A pane is MUTE when it renders no rows and states no reason — an empty box
 * where the product's own §7.0 requires that "no state renders less than the
 * truth". That is the state a visitor reads as "I clicked and nothing
 * happened", and on a recording with no resolved source positions it is the
 * difference between "this recording carries no frames, here is why" and a
 * navigation region that silently does not work.
 *
 * Read by PROPERTY and never by pane name: a pane counts as speaking if it has
 * rows of any kind or a non-empty note. A selector spelling `#pane-calltrace`
 * would be a second place to rename, and would go quietly green if the pane it
 * names ever stopped being rendered at all.
 */
const readPaneHealth = (page) =>
  page.evaluate(() => {
    const panes = [...document.querySelectorAll(".dbg .lm_stack")];
    const speaks = (p) =>
      p.querySelectorAll(".ctrow,.evrow,.strow,.srcline,.calltrace-call-line,.eventLog-row,.value-name").length > 0 ||
      [...p.querySelectorAll(".empty-overlay")].some((n) => (n.textContent ?? "").trim().length > 0);
    return {
      panes: panes.length,
      mute: panes.filter((p) => !speaks(p)).length,
      muteTitles: panes
        .filter((p) => !speaks(p))
        .map((p) => p.querySelector(".lm_title")?.textContent?.trim() || p.id || "(unnamed)"),
    };
  });

/** The navigation rows on screen, across BOTH regions, and how many name a step. */
const readNavigable = (page) =>
  page.evaluate((nav) => {
    const shown = (e) =>
      !!e &&
      typeof e.checkVisibility === "function" &&
      e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const rows = [...document.querySelectorAll(nav)].filter(shown);
    const step = (r) => r.getAttribute("data-step") ?? r.getAttribute("data-rr-ticks");
    return {
      shown: rows.length,
      namingAStep: rows.filter((r) => (step(r) ?? "").length > 0).length,
    };
  }, NAV_LIVE);

/**
 * "The position moved" as a RELATION, never a line number alone.
 *
 * THE DEMO ARM CAUGHT THIS THE DAY THE LIVE CALL TRACE LANDED. With the pane
 * fed by the engine rather than by the export, the first row naming a step the
 * session is not on is `iterate_asteroids` at step 9 — and jumping there moves
 * the mark from `main.nr:1` to `shield.nr:1`. The line number is 1 both times.
 * A journey comparing numbers would have called a working jump broken, which is
 * the expensive direction: a gate that cries wolf gets switched off.
 *
 * `probe.mjs` states this rule for its own reading of the marked line ("read as
 * a RELATION — its own number and its own text"); this is the same rule applied
 * to the comparison.
 */
const positionMoved = (before, after) =>
  after.markedNumber !== null &&
  (after.markedNumber !== before.markedNumber || after.markedDoc !== before.markedDoc);

const positionOf = (f) => `${f.markedDoc ?? "?"}:${f.markedNumber ?? "?"}`;

/**
 * How many navigation rows the EXPORT ships for this page, read out of the
 * served markup rather than out of a rendered DOM.
 *
 * THE CONTROL THAT WOULD HAVE CAUGHT THE DEFECT THIS JOURNEY WAS BLIND TO. The
 * live Call Trace and Event Log were never populated on any capture: the engine
 * answered `ct/updated-calltrace` and nothing wrote the reply into the store.
 * The demo chain hid it completely, because the static export ships fixture
 * rows for it — `ctrow` sat at 12 before a step and 12 after, and 12 was the
 * export's number. Every assertion in this file was satisfied by those rows.
 *
 * Fetched, then parsed with `DOMParser` and counted THROUGH THE SAME SELECTOR
 * the hydrated side uses. `DOMParser` runs no scripts, so this is still what the
 * export wrote rather than what hydration made of it — and counting both sides
 * the same way is the part that has to be right. The first draft split the raw
 * text on `class="ctrow`, which also matches the `ctrows` CONTAINER, so it
 * reported 22 where the DOM reported 20 and the control passed on a two-row
 * measurement artefact while the live path was fully disabled. Mutation arm O
 * caught exactly that, which is what arms are for.
 */
const servedNavRows = (page, url) =>
  page.evaluate(async (u) => {
    const text = await (await fetch(u, { cache: "no-store" })).text();
    const doc = new DOMParser().parseFromString(text, "text/html");
    // PER REGION AS WELL AS IN TOTAL. The total alone cannot say which pane a
    // difference came from, and the two panes are filled by two different
    // engine events — see the split reading at the end of the real arm.
    return {
      ct: doc.querySelectorAll(".ctrow").length,
      ev: doc.querySelectorAll(".evrow").length,
      total: doc.querySelectorAll(".ctrow,.evrow").length,
    };
  }, url);

/**
 * Click, then wait for THE ENGINE TO ANSWER THIS CLICK, then for the panes AND
 * the address bar to carry it.
 *
 * IT USED TO WAIT FOR THE DOM TO DIFFER, and journey 03's correction applies
 * unchanged: that cannot tell "the engine has not answered yet" from "the
 * engine answered and the jump landed where we already were". The wait is "the
 * engine answered this gesture"; whether anything moved is left to the
 * assertions.
 *
 * ATTRIBUTED, AND THE URL BY ITS TICK (`gestureAnswered`). This took the FIRST
 * `updateDebuggerPosition` after the click, and then waited for `urlQuery` to
 * differ from `before`'s. Both can be satisfied by the LANDING rather than the
 * jump: `ready` is published before the landing's own answer, so its late line
 * was the "answer" and its late `t=` write (one paint after the panes,
 * `Hydration.pendingQuery`) was the "advanced" coordinate — the CONTROL then
 * passed on a click that had not been answered, and the verdicts read the
 * landing (codetracer-pm issues/2026-12-05-blocktracer-journeys-act-before-the-live-session-has-settled-one-unledgered-red-per-run.md).
 * Now a line repeating the tick the page already reported does not end the
 * wait, and the address bar must name the answered tick (`urlNames`; step 0
 * carries no `t=`, and this journey's call-trace target IS step 0).
 *
 * THIS CANNOT TURN A REAL DEFECT GREEN. A product that never writes the
 * coordinate runs the bounded wait out and the CONTROL compares the queries
 * exactly as before; an unanswered click returns the facts as they stand.
 */
async function jump(page, index, selector) {
  await page.evaluate(
    ({ sel, i }) => document.querySelectorAll(sel)[i].scrollIntoView({ block: "center" }),
    { sel: selector, i: index },
  );
  // A shared call-trace row is a container whose link is `.call-text`; a
  // shared event-log row is itself the control (`role="button"`).
  const row = page.locator(selector).nth(index);
  const link = row.locator(".call-text");
  const target = (await link.count()) > 0 ? link.first() : row;
  return (await gestureAnswered(page, () => target.click())).facts;
}

/**
 * The LANDING, answered and painted in full — `data-step` at its tick and the
 * address bar naming it — so a `before` taken from it is not overtaken by the
 * landing's own late writes (`waitForLanding`; the `t=` follows one paint
 * later). A landing whose URL never carries the tick falls through after the
 * bounded wait, and the CONTROL that compares the queries judges what it sees.
 */
async function landed(page) {
  const { tick } = await waitForLanding(page);
  if (tick === null) return readFacts(page);
  return (await waitForFacts(page, (f) => f.step === tick && urlNames(f, tick), 8000)).facts;
}

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);
  const withSession = all.filter((t) => landingOf(t.phase) === "session" && t.hasListing);
  j.subjects(withSession, 3, "transactions whose landing is a session with rows in its Code pane");

  // TWO SUBJECT LISTS, EACH ASSERTED NON-EMPTY, AND NO FALLBACK BETWEEN THEM.
  // `find(…) ?? withSession[0]` is what hid this journey's synthetic-only reach
  // for its whole life: the fallback made "no real capture was available" and
  // "a real capture passed" the same green. Selecting by filter and asserting
  // the size makes a corpus that has lost one kind of recording a RED, which is
  // what it is — the journey can no longer judge the claim it makes.
  const synthetic = withSession.filter((t) => !t.real);
  const realCaptures = withSession.filter((t) => t.real);
  j.atLeast(synthetic.length, 1, "SUBJECTS: synthetic sessions, so the demo arm has a subject");
  j.atLeast(
    realCaptures.length,
    1,
    "SUBJECTS: REAL-capture sessions, so the arm the visitor's report came from has a subject",
  );

  const subject = synthetic[0];
  j.note(`driving ${subject.debugPath}`);

  const live = await visit(browser, site.origin, subject.debugPath, {
    settle: (f) => f.phase === "ready" && f.controlsLive > 0,
  });
  const page = live.page;
  try {
    j.expect(
      live.settled && !live.timedOut,
      "the session reached `ready` with live controls, so there are rows to click",
      `phase=${live.facts.phase} live=${live.facts.controlsLive}`,
    );
    // The landing, painted, before anything here is read or clicked: `ready`
    // is published with the controls, not with the landing's own answer.
    await landed(page);

    // THE LIVE PATH RAN, AND THE EXPORT IS NOT ANSWERING FOR IT. See
    // `servedNavRows`. This is the assertion that would have failed for the
    // whole life of the two panes and did not exist to.
    //
    // IT NO LONGER COMPARES COUNTS, and the history below is why it once did.
    // Two changes took the count away as evidence. Since the live session
    // became the Embed SDK's DebuggerSession, the event log's viewport is sized
    // to the served `.evrow` count, so live and served are EQUAL by
    // construction (8 = 8 on the synthetic subject). Since the shared call
    // trace was mounted, its live rows are `.calltrace-call-line`, and `.ctrow`
    // counts only the served frame left behind (7 against 33 live rows). Both
    // arms read red for a reason that was the instrument's, not the product's.
    // The live rows are now told apart by KIND: `.calltrace-call-line` and
    // `tr.eventLog-row` exist only once the engine has answered — the export
    // writes `.ctrow` and `.evrow` — so "the region shows rows of the live
    // kind" is the claim the count used to stand in for. The Event Log view is
    // mounted only when its tab is shown, so this control judges the call
    // trace; the event log's live rows are required where the arm opens its
    // tab ("choosing the Event Log puts its rows on screen" reads EV_LIVE).
    //
    // NOTE WHAT THIS CONTROL DOES AND DOES NOT SAY, because it is the place a
    // reader most often meets "the two producers disagree" and it is easy to
    // read it as settling more than it does. It asserts the two produce a
    // different NUMBER OF ROWS — that is the whole claim, and it is how we know
    // the engine answered rather than the export. It says nothing about the
    // rows' `data-step` values.
    //
    // Those disagree too, and that one is OPEN (#234): the static producer
    // (`tools/chain/lib/calltrace_frames.mjs`) mints `step` as the callee's
    // FIRST STEP, the live producer
    // (`client/hydrate/session_project.projectCalltrace`) as `line.rrTicks`,
    // read on the landing evidence as the CALL SITE, and 44 of 46 shared frames
    // differ by exactly one. Nothing in this suite asserts either convention,
    // and nothing should until the question below is decided — an assertion
    // written now would freeze whichever producer the author happened to
    // measure. The question, and the cheapest test that would settle it, is
    // written at `projectCalltrace`'s `step` field.
    //
    // PER REGION, AND THE UNION IS WHY. This read the UNION —
    // `hydrated !== servedRows.total` over `.ctrow,.evrow` — and the union
    // cannot see the defect this control is named for. Measured on the
    // synthetic subject, with `live_navigation.handleEvent` returning before it
    // reads either event (selftest arm O, the mutation that IS "the export
    // answers for the live path"):
    //
    //                    call trace      event log       union
    //     served             12               8            20
    //     unmutated          70              20            90
    //     mutated            12              20            32
    //
    // The CALL TRACE falls back to exactly the twelve rows the exporter wrote
    // — the defect, stated as an equality. THE EVENT LOG DOES NOT MOVE AT ALL:
    // 20 either way, because dropping BlockTracer's own feed does not stop the
    // pinned store applying `ct/updated-events` for itself (see
    // `live_navigation.applyEvents`' note on the bulk `applyEventLogResponse`,
    // which that proc declines to use). So the union reads 32 against 20,
    // "different", and the control stayed GREEN with the call trace showing
    // the export's rows — arm O survived on exactly that arithmetic.
    //
    // A SUM CANNOT SAY WHICH ADDEND MOVED. That is the same lesson the real
    // arm's own reading below records for `.ctrow,.evrow` with a floor of one,
    // and it is the same repair: ask each region against its OWN served
    // baseline, and require BOTH. Unmutated 70≠12 and 20≠8, green; with the
    // navigation feed dead 12=12, red, whatever the event log is doing.
    //
    // THE EVENT-LOG CONJUNCT IS NOT WHAT KILLS THE ARM, and the table above is
    // why it is here anyway. It is a true and separately checkable claim — the
    // rows on screen are not the eight the exporter wrote — and it is the half
    // a future regression in the OTHER writer would come for. It is recorded
    // as not load-bearing for arm O so that nobody later reads its greenness
    // as evidence about this repository's feed.
    const servedRows = await servedNavRows(page, site.origin + subject.debugPath);

    // AND THE DEMO ARM READ THE GAP TOO — the same defect, one arm over.
    //
    // The REAL arm below carries a bounded `waitForFunction` for exactly this,
    // with a comment explaining that `hydrate.writePane` replaces a served
    // pane only once the reply has frames, so the export's rows are what is on
    // screen until then. This arm had no such wait and read at `ready`.
    //
    // It did not matter on an idle machine, where the demo feed answers inside
    // the first paint. MEASURED on run 39352321787, with three bite shards
    // beside it: `call trace served 12, hydrated 12 · event log served 8,
    // hydrated 8` — the exact signature the control exists to catch, produced
    // by a feed that was three seconds late rather than dead. Green on the run
    // before over the same bytes, green on an idle workstation.
    //
    // The predicate is the claim and the budget is bounded, so a feed that
    // never answers still fails here with the same counts and says which half
    // did not move. Both regions, because this control requires BOTH and a
    // union predicate can be satisfied by the one the arm is not judging —
    // the lesson the paragraph above records for arm O's arithmetic.
    const navAnswered = await page
      .waitForFunction((ct) => document.querySelectorAll(ct).length > 0, CT_LIVE, {
        timeout: ENGINE_ANSWER_MS,
      })
      .then(() => true)
      .catch(() => false);
    const hydrated = await page.evaluate(({ ct, ev }) => ({
      ct: document.querySelectorAll(ct).length,
      ev: document.querySelectorAll(ev).length,
    }), { ct: CT_LIVE, ev: EV_LIVE });
    j.expect(
      hydrated.ct > 0,
      "CONTROL: the navigation rows are the engine's, not the export's",
      `call trace served ${servedRows.ct}, hydrated ${hydrated.ct}` +
        ` · event log served ${servedRows.ev}, ${hydrated.ev} live before its tab is shown` +
        (navAnswered ? "" : " — the feed did not answer within 15s"),
    );

    // ── the call trace ───────────────────────────────────────────────────
    const ct = await readRows(page, CT_LIVE);
    j.atLeast(ct.shown, 1, "the call trace has rows on screen to click");
    // Counted, not existential (§4b): a region where one row of seven is
    // navigable is a broken region, and "at least one names a step" is exactly
    // the assertion that would call it healthy.
    j.countIs(
      ct.shownNamingAStep,
      ct.shown,
      "every call-trace row on screen names a step to jump to",
    );

    const ctTarget = await pickTarget(page, CT_LIVE);
    j.expect(
      ctTarget !== null,
      "CONTROL: some call-trace row on screen names a step the session is not already on",
      ctTarget ? `row "${ctTarget.label}" names step ${ctTarget.step}` : "none found",
    );

    // RE-READ HERE, not `live.facts`: those were taken at `ready`, before the
    // landing's own answer and up to a 45s call-trace wait ago, so "before" was
    // the served frame and a landing still being painted counted as the jump.
    const ctBefore = await readFacts(page);
    const ctAfter = ctTarget ? await jump(page, ctTarget.index, CT_LIVE) : ctBefore;

    // CONTROL ON THE GESTURE. Not the verdict — the proof that the click reached
    // the engine, so that a red verdict below is a statement about the product
    // and not about a row this suite failed to press.
    j.expect(
      ctAfter.urlQuery !== ctBefore.urlQuery,
      "CONTROL: the call-trace click reached the engine (the time coordinate advanced)",
      `${ctBefore.urlQuery} -> ${ctAfter.urlQuery}`,
    );

    // THE VERDICT. Three readings of "the position moved there", each off the page.
    j.expect(
      ctTarget !== null && ctAfter.step === ctTarget.step,
      "the session's reported step is the step the call-trace row named",
      `data-step ${ctBefore.step} -> ${ctAfter.step}, the row named ${ctTarget?.step}`,
    );
    j.countIs(ctAfter.marked, 1, "after the jump, exactly one line carries the position mark");
    j.expect(
      ctAfter.markedShown,
      "the marked line is on screen, not merely in the DOM",
      `marked line ${ctAfter.markedNumber} in ${ctAfter.markedDoc}`,
    );
    j.expect(
      positionMoved(ctBefore, ctAfter),
      "the marked position moved to the row's step",
      `${positionOf(ctBefore)} -> ${positionOf(ctAfter)}`,
    );

    // ── the event log ────────────────────────────────────────────────────
    //
    // A SECOND REGION, AND IT IS NOT ON SCREEN UNTIL IT IS CHOSEN. The event log
    // shares a stacked column with the call trace, so its rows have zero size
    // until its tab is picked — which is why the first draft of this file scored
    // eight passes over a region no click had reached.
    //
    // The tab is found by PROPERTY, never by name: the pane that holds the event
    // rows, and the control whose fragment points at that pane. A renamed pane
    // moves this on its own; a selector spelling "eventlog" would not.
    const opened = await page.evaluate(() => {
      const pane = document.querySelector(".evrow,.eventLog-row")?.closest(".lm_content");
      if (!pane || !pane.id) return { ok: false, why: "the event rows are in no identified pane" };
      const tab = document.querySelector(`a[href="#${CSS.escape(pane.id)}"]`);
      if (!tab) return { ok: false, why: `no control targets #${pane.id}` };
      tab.click();
      return { ok: true, pane: pane.id };
    });
    // The shared Event Log view mounts when its tab is shown and draws its
    // rows once it has measured its viewport — ATTACHED rows are empty until
    // then, so the wait is for one RENDERED, with the mount budget rather than
    // 8s (a loaded runner mounts a shared view well after that).
    await waitForShown(page, SHARED_EVENTLOG, SHARED_VIEW_MOUNT_MS);

    const ev = await readRows(page, EV_LIVE);
    j.atLeast(
      ev.shown,
      1,
      "choosing the Event Log puts its rows on screen",
      );
    j.countIs(
      ev.shownNamingAStep,
      ev.shown,
      "every event-log row on screen names a step to jump to",
    );

    const evTarget = await pickTarget(page, EV_LIVE);
    j.expect(
      evTarget !== null,
      "CONTROL: some event-log row on screen names a step the session is not already on",
      evTarget ? `row "${evTarget.label}" names step ${evTarget.step}` : `none found (${opened.why ?? opened.pane})`,
    );

    // ── THE JUMP IS A SEEK AND NOT A NAVIGATION ──────────────────────────
    //
    // WHY THIS IS HERE, AND WHY EVERY OTHER ASSERTION IN THIS BLOCK IS BLIND TO
    // IT. `H/the-event-log-rows-are-not-bound` removes
    // `rowHandler(h.ui.eventLog, ".evrow")` — the event log's click binding,
    // leaving the call trace's alone — and it SURVIVED, reproduced in three
    // independent runs. It survived because an event-log row IS AN ANCHOR with
    // a real §6.0a href, and `hydrate.nim` says so at the binding itself:
    //
    //     The row IS a link in a hydrated page, and its href is a real, valid
    //     §6.0a URL … What must not happen is the FULL NAVIGATION on an
    //     ordinary click: the session is already open at the right trace, and
    //     reloading it to move one frame would refetch an 18 MB engine to
    //     arrive where a `ct/goto-ticks` gets in a millisecond.
    //
    // Unbind the row and the click is no longer cancelled, so the browser
    // follows the href, the document is torn down, and a NEW session opens at
    // the named step. `data-step` is then right, the mark is right, one line
    // carries it, `?t=` advanced — every assertion above passes, because every
    // one of them is a reading taken AFTER the dust settles, and the dust
    // settles in the right place either way. What is lost is the thing the
    // binding exists for: the seek. An 18 MB engine refetch and a session
    // rebuild, to move one frame.
    //
    // So the reading is taken DURING, and the instrument is the document's own
    // identity. A token stamped on `window` before the gesture is still there
    // afterwards if and only if the same JavaScript context is still running —
    // which no attribute, class or count on the page can tell you, because the
    // reloaded page renders identically to the seeked one. That is the whole
    // reason this defect had no assertion.
    //
    // NOT A FLAG, AND NOT A NUMBER READ BACK EARLY. The two failure modes this
    // directory keeps meeting are a stale-but-plausible value and a set that
    // turned out empty; a token that is either PRESENT or GONE has neither. The
    // control below makes the absence a measurement rather than a typo.
    const TOKEN = `seek-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const stamped = await page.evaluate((t) => {
      globalThis.__btDocumentToken = t;
      return globalThis.__btDocumentToken;
    }, TOKEN);
    j.expect(
      stamped === TOKEN,
      "INSTRUMENT: the live document can be stamped, so its survival is measurable",
      `stamped ${stamped === TOKEN ? "and read back" : `${stamped}, expected ${TOKEN}`}`,
    );

    const evBefore = await readFacts(page);
    const evAfter = evTarget ? await jump(page, evTarget.index, EV_LIVE) : evBefore;

    const survived = await page.evaluate(() => globalThis.__btDocumentToken ?? null);
    j.expect(
      survived === TOKEN,
      "the event-log jump SEEKS the open session and does not reload the page",
      survived === TOKEN
        ? "the document that was stamped before the click is the one still on screen"
        : `the stamp is gone (${survived}) — the click was not cancelled, so the browser` +
          ` followed the row's href and rebuilt the whole session, engine and all, to move one frame`,
    );

    j.expect(
      evAfter.urlQuery !== evBefore.urlQuery,
      "CONTROL: the event-log click reached the engine (the time coordinate advanced)",
      `${evBefore.urlQuery} -> ${evAfter.urlQuery}`,
    );
    j.expect(
      evTarget !== null && evAfter.step === evTarget.step,
      "the session's reported step is the step the event-log row named",
      `data-step ${evBefore.step} -> ${evAfter.step}, the row named ${evTarget?.step}`,
    );
    j.countIs(
      evAfter.marked,
      1,
      "after the event-log jump, exactly one line carries the position mark",
    );
    j.expect(
      evAfter.markedShown && positionMoved(evBefore, evAfter),
      "the event-log jump moved the mark, and it is on screen",
      `${positionOf(evBefore)} -> ${positionOf(evAfter)}, on screen=${evAfter.markedShown}`,
    );

    // A row click that threw inside the bundle would leave the panes standing and
    // the page looking merely unresponsive; the page's own uncaught exceptions
    // are the only record (probe.mjs's header, Traps §3). Read LAST, so it
    // covers the whole session — the landing and both jumps — and not only the
    // instant `ready` was published.
    j.countIs(live.pageErrors.length, 0, "no uncaught page errors while the session came up");
  } finally {
    await page.close();
  }

  // ── THE REAL CAPTURE ──────────────────────────────────────────────────
  //
  // The surface the visitor's report came from, and the one no assertion in
  // this suite had ever driven. It is a SEPARATE subject and a separate page,
  // so a real-capture regression reddens on its own rather than being masked
  // by a demo session that still works.
  await realArm(browser, site, j, realCaptures[0]);
}

/**
 * What a REAL capture must honour, whether or not it has rows to jump from.
 *
 * The jump gesture is not assertable in the same shape here, and pretending
 * otherwise would be the trap this file already fell into once. On every real
 * capture in the corpus the navigation regions render no rows — the recordings
 * resolve no source positions — so "every row jumps correctly" is a claim about
 * an empty set, which passes and means nothing.
 *
 * What IS assertable, and is what the visitor actually reported, is three
 * things: the mark exists, the mark FOLLOWS the session when it moves, and a
 * region with nothing to show says why instead of rendering an empty box. The
 * jump itself is asserted CONDITIONALLY and the branch taken is printed, so the
 * day a real capture gains navigable rows this arm judges them instead of
 * silently continuing to judge their absence.
 */
async function realArm(browser, site, j, subject) {
  j.note(`driving REAL capture ${subject.debugPath}`);
  const live = await visit(browser, site.origin, subject.debugPath, {
    settle: (f) => f.phase === "ready" && f.controlsLive > 0,
  });
  const page = live.page;
  try {
    j.expect(
      live.settled && !live.timedOut,
      "REAL: the session reached `ready` with live controls",
      `phase=${live.facts.phase} live=${live.facts.controlsLive}`,
    );
    // `before` is the LANDING, answered and painted (`landed`): read straight
    // after `ready` it could be the served frame, and the landing's late paint
    // then passed for the jump.
    const before = await landed(page);
    j.countIs(before.marked, 1, "REAL: exactly one line carries the position mark");
    j.expect(
      before.markedShown,
      "REAL: the mark is on screen on the chain capture, not merely in the DOM",
      `marked ${positionOf(before)}`,
    );

    // THE CONTROL, AND ON THIS ARM IT IS THE STRONGEST FORM OF IT. A rung-3
    // export ships NO navigation rows at all — the SSR constructor has no
    // instruction-level arm for these two panes — so every row on screen here
    // came from the engine and nothing else could have put it there.
    const servedRows = await servedNavRows(page, site.origin + subject.debugPath);
    // WAIT FOR THE ANSWER, AND LET THE WAIT RUNNING OUT BE THE FAILURE.
    //
    // `settle` above is `phase === "ready" && controlsLive > 0`, which is the
    // session being usable — not the navigation feed having answered. On the
    // SOURCE-LEVEL arm those coincide closely enough that reading straight
    // after `ready` sees the engine's rows. On a chain capture they do not:
    // measured on this subject, the pane holds the export's six rows at
    // `ready` and carries the engine's eight about three seconds later, which
    // is `hydrate.writePane`'s own stated rule — a served pane is replaced
    // only by one that has frames, so the export's rows are what a visitor
    // reads until the reply lands. This assertion was reading the gap and
    // reporting `served 9, hydrated 9` as a dead feed.
    //
    // IT IS A WAIT FOR THE ASSERTED CONDITION, NOT A SLEEP, and that is the
    // difference that keeps it a verdict: the predicate is the claim itself,
    // the budget is bounded, and a feed that never answers runs the budget out
    // and fails with the same counts it failed with before. Nothing is
    // excused — "the engine's rows arrived" and "the engine's rows arrived
    // within fifteen seconds" are the same claim for a pane a visitor is
    // looking at.
    const navAnswered = await page
      .waitForFunction(
        // The CALL TRACE specifically, not the union: the Event Log is read
        // at the end of this arm once its tab is chosen, so a union predicate
        // can be satisfied by the half this arm is not about to judge, and
        // the call-trace assertion below would read early again.
        (ct) => document.querySelectorAll(ct).length > 0,
        CT_LIVE,
        { timeout: ENGINE_ANSWER_MS },
      )
      .then(() => true)
      .catch(() => false);
    const hydratedRows = await page.evaluate(
      (nav) => document.querySelectorAll(nav).length,
      NAV_LIVE,
    );
    j.expect(
      hydratedRows > 0,
      "REAL: CONTROL — the navigation rows are the engine's, not the export's",
      `served ${servedRows.total} row(s), hydrated ${hydratedRows}` +
        (navAnswered ? "" : " — the feed did not answer within 15s"),
    );

    // ROWS ARE REQUIRED, NOT EXCUSED. This assertion was written the day
    // before as "either jump where the row says, or state why there are no
    // rows", which was honest while the belief was that a rung-3 recording
    // carries no frames. It does carry them — the engine answers with
    // `<toplevel>` and `enqueued-call-0`, both named, both tick-bearing — so
    // the excusing arm was excusing a defect, and it is gone.
    // EACH REGION ANSWERS FOR ITSELF, AND AGAINST ITS OWN SERVED BASELINE.
    //
    // This was one `atLeast(nav.shown, 1)` over the union `.ctrow,.evrow`, and
    // the two regions are written by two different procs in
    // `live_navigation.nim` — `applyCalltrace` on `ct/updated-calltrace`,
    // `applyEvents` on `ct/updated-events`. Two signals, two store fields, two
    // code paths. A union with a floor of one is cleared by either half alone,
    // so the assertion could not tell "both panes filled" from "one pane
    // filled and the other is empty", and the verdict string could not say
    // which: "counted 3, the claim needs at least 1" reads the same either way.
    //
    // `M/the-calltrace-reply-is-discarded-again` SURVIVED on exactly that.
    //
    // AND THE PARAGRAPH THIS ONE REPLACES WAS WRONG ABOUT THE SUBJECT, which
    // is why splitting the count was not on its own enough. It said "a rung-3
    // export ships NO navigation rows at all — so every row on screen here came
    // from the engine and nothing else could have put it there". Measured: this
    // subject's SERVED frame ships 6 navigation rows, and with the call-trace
    // reply dropped the pane still shows 3. So a floor of one over `.ctrow`
    // alone ALSO survived the mutation — the export was holding it up.
    //
    // Hence the discriminator is the served baseline, per region, the same
    // shape as the union CONTROL above: a call trace that is the engine's
    // answer differs from the one the exporter wrote. Unmutated the engine
    // replaces the export's rows; with the reply on the floor the export's own
    // rows are what is left standing, and the two coincide EXACTLY.
    //
    // DOM AGAINST DOM, AND THAT IS NOT A DETAIL. The first form of this
    // compared `ct.shown` — rows a visitor can see — against `servedRows.ct`,
    // which is a count of the SERVED HTML parsed by `DOMParser`, where nothing
    // is laid out and `checkVisibility` has no meaning. Two different
    // populations, so the inequality held for the wrong reason and the arm
    // survived a second time: 6 served against 3 visible reads as "different"
    // while the pane was in fact showing precisely the six rows the exporter
    // wrote. Measured across the mutation, DOM to DOM:
    //
    //     unmutated   8 in the DOM, 4 on screen, 6 served   -> 8 != 6, green
    //     mutated     6 in the DOM, 3 on screen, 6 served   -> 6 == 6, RED
    //
    // The visible count still has to clear one, immediately above, so this pair
    // cannot be satisfied by a pane full of rows nobody can reach.
    const ct = await readRows(page, CT_LIVE);
    j.note(
      `REAL call-trace rows: ${ct.shown} on screen, ${ct.total} in the DOM,` +
        ` ${servedRows.ct} in the served frame` +
        ` (the Event Log is read at the end of this arm, once its tab is chosen)`,
    );
    j.atLeast(
      ct.shown,
      1,
      "REAL: the CALL TRACE has rows on screen to click",
    );
    j.expect(
      ct.total > 0,
      "REAL: the CALL TRACE is the engine's answer, not the row set the export shipped",
      `served ${servedRows.ct} call-trace row(s), hydrated ${ct.total} in the DOM` +
        ` (${ct.shown} on screen)`,
    );

    const nav = await readRows(page, NAV_LIVE);
    j.countIs(
      nav.shownNamingAStep,
      nav.shown,
      "REAL: every navigation row on screen names a step to jump to",
    );

    const target = await pickTarget(page, NAV_LIVE);
    j.expect(
      target !== null,
      "REAL: CONTROL — some row on screen names a step the session is not already on",
      target ? `row "${target.label}" names step ${target.step}` : "none found",
    );

    const after = target ? await jump(page, target.index, NAV_LIVE) : before;
    j.expect(
      after.urlQuery !== before.urlQuery,
      "REAL: CONTROL — the click reached the engine (the time coordinate advanced)",
      `${before.urlQuery} -> ${after.urlQuery}`,
    );

    // THE VERDICT, and it is the visitor's own sentence: the mark follows the
    // jump they performed.
    j.expect(
      target !== null && after.step === target.step,
      "REAL: the session's reported step is the step the row named",
      `data-step ${before.step} -> ${after.step}, the row named ${target?.step}`,
    );
    j.countIs(after.marked, 1, "REAL: after the jump, exactly one line carries the mark");
    j.expect(
      after.markedShown,
      "REAL: the marked line is on screen after the jump",
      `marked ${positionOf(after)}`,
    );
    j.expect(
      positionMoved(before, after),
      "REAL: the mark moved to where the row pointed",
      `${positionOf(before)} -> ${positionOf(after)}`,
    );

    // THE OTHER REGION, ASKED FOR ITSELF — last, so choosing its tab disturbs
    // none of the verdicts above.
    //
    // This arm read `.ctrow,.evrow` as ONE number with a floor of one for its
    // whole life, and the two regions are written by two different procs in
    // `live_navigation.nim` — `applyCalltrace` on `ct/updated-calltrace`,
    // `applyEvents` on `ct/updated-events`. Two signals, two store fields, two
    // code paths, one number: a union with a floor of one is cleared by either
    // half alone, so the assertion could not tell "both panes filled" from
    // "one filled and the other empty".
    //
    // `M/the-calltrace-reply-is-discarded-again` SURVIVED on exactly that, and
    // the output could not even show it: "counted 3, the claim needs at least
    // 1" is the same sentence whichever region the 3 came from.
    //
    // MEASURED WHEN THE SPLIT WAS FIRST TAKEN: 4 call-trace rows on screen and
    // 0 event-log rows, with 6 event rows sitting in the DOM. The event rows
    // were never on screen here because this arm never chose their pane — the
    // demo arm does (see `opened` above) and this one did not, so a union
    // reading on this subject has ALWAYS been a call-trace reading wearing a
    // plural name. That is why the tab is chosen here before the count is
    // taken, by the same property-not-name technique: the pane that holds the
    // event rows, and the control whose fragment points at it.
    const openedReal = await page.evaluate(() => {
      const pane = document.querySelector(".evrow,.eventLog-row")?.closest(".lm_content");
      if (!pane || !pane.id) return { ok: false, why: "the event rows are in no identified pane" };
      const tab = document.querySelector(`a[href="#${CSS.escape(pane.id)}"]`);
      if (!tab) return { ok: false, why: `no control targets #${pane.id}` };
      tab.click();
      return { ok: true, pane: pane.id };
    });
    // Rendered rows, within the mount budget — see the demo arm's same wait.
    await waitForShown(page, SHARED_EVENTLOG, SHARED_VIEW_MOUNT_MS);

    const evReal = await readRows(page, EV_LIVE);
    j.note(
      `REAL event-log rows: ${evReal.shown} on screen, ${evReal.total} in the DOM` +
        ` (tab ${openedReal.ok ? `#${openedReal.pane} chosen` : `NOT chosen — ${openedReal.why}`})`,
    );
    j.atLeast(
      evReal.shown,
      1,
      "REAL: the EVENT LOG has rows on screen too, and they are its own engine reply",
    );

    // Read LAST, so it covers the landing, the jump and the tab — see the demo
    // arm. Reworded rather than prefixed — see `nameCollisions` in
    // lib/harness.mjs: an assertion whose text CONTAINS a sibling's disarms
    // every mutation arm aimed at the shorter one.
    j.countIs(
      live.pageErrors.length,
      0,
      "REAL: the chain session came up with no uncaught page errors",
    );
  } finally {
    await page.close();
  }
}
