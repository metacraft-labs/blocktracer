// "A visitor who steps sees the engine's recorded values, placed on the source
//  lines they were recorded on."
//
// The narrower half of the report. The other half — that the overlay FOLLOWS the
// position and belongs to the function the session is in — is journey 19, which
// is RED and ledgered with the cause. Splitting them is not bookkeeping: they
// close on different fixes, and one entry in the ledger has to be able to close
// on one of them.
//
// `Omniscience-Flow.md` (the inline values overlay and its loop rail), and
// Page-Descriptions.md §7.0 — "hydration is what turns a POSITIONED first frame
// into a STEPPING one", and every pane it turns.
//
// WHAT WAS ON SCREEN BEFORE THIS JOURNEY EXISTED
// ----------------------------------------------
// Nothing. Measured on `dev`, on the built site with the published engine
// staged, with `Worker.postMessage` and the worker's message handler wrapped
// before the page's own scripts ran:
//
//   * `ct/load-flow` went out on every position change — 4 requests over 4
//     steps. The request was never missing.
//   * `ct/updated-flow` came back on every one of them, on BOTH answer paths,
//     carrying `viewUpdates[0].steps`: 14 steps with values on 13 distinct
//     source lines for the Noir recording, 345 for an Aztec capture.
//   * The source pane carried 0 value labels at the landing position and 0
//     after four steps — against 23 on the SERVED frame of the same page, read
//     with scripting off.
//
// So the answer arrived and was discarded, and hydration REMOVED an overlay the
// static export had drawn. `flow_vm.applyFlowUpdate` reads `loops` and
// `location.rrTicks` out of that answer and leaves `steps` untouched;
// `FlowVM.steps` has one writer, a setter nothing calls.
//
// THE FALSE PASS THIS JOURNEY IS WRITTEN AGAINST
// ----------------------------------------------
// "The overlay is present" proves nothing, and would have been GREEN on the
// served frame throughout the defect — 23 labels, none of them live. The same
// trap journeys 07 and 11 were seeded from, and it arrives here in its purest
// form because the exporter ships a REAL overlay for the served position: the
// artefact whose persistence would be the defect is indistinguishable, by a
// presence check, from the fix.
//
// So presence is never the verdict. Three things are, and each is a relation
// between two readings the page itself produced:
//
//   1. the overlay CHANGES as the position moves — a pane frozen on the served
//      frame, or on the first window it received, fails;
//   2. every annotated line lies inside the function the session is in, where
//      "the function the session is in" is derived from the page's own source
//      text and the page's own position mark and from nothing the overlay says;
//   3. what is on screen is not what the exporter wrote — the served reading is
//      taken first, with scripting off, and is disqualifying.
//
// NOTHING BELOW NAMES A VALUE, a variable, a line or a step.
//
// AND IT IS DRIVEN OVER BOTH KINDS OF RECORDING, for the reason six journeys in
// this directory had to learn: a `??` fallback between subject kinds makes "none
// of this kind was available" and "one passed" the same green. The two kinds
// have DIFFERENT correct answers here and that is the point of driving both. A
// chain capture is rung 3 — instruction level, no published source — and
// `flow_view`'s rule 1 is that below source level there is nothing to place a
// value against and the honest overlay is ABSENT. The engine sends 345 steps
// with values for it anyway. So the real-capture arm asserts the overlay stays
// empty, which is the one assertion in this file that a "draw what we have"
// implementation would fail.

import { visit, readFacts, waitForLanding, gestureAnswered } from "../lib/probe.mjs";
import { transactions, landingOf, publishedFacts } from "../lib/corpus.mjs";

export const id = "a-stepped-session-shows-the-values-recorded-on-its-lines";
export const claim =
  "A visitor who steps sees the engine's recorded values, placed on the source lines they were recorded on.";
export const spec = "Omniscience-Flow.md; Page-Descriptions.md §7.0 — BlockTracer";
// 3 subject sets + the source arm + two absence arms (the instruction listing
// and the rung-2 capture that displays source and recorded nothing on it).
export const assertions = 3 + 6 + 5 + 5; // 19
export const needsEngine = true;

/** How many times each session is stepped. See journey 11 on why it is a walk. */
const WALK = 10;

/**
 * The viewport this journey judges at, stated rather than inherited.
 *
 * IT NO LONGER DEPENDS ON THE WIDTH, and stating one is now belt and braces
 * rather than the load-bearing declaration it was. This paragraph used to say
 * that the overlay was laid out against the code pane's width by a
 * container-query ladder of eight regimes, that "how many values are on screen"
 * was therefore a question about a width, and that at Playwright's launch
 * default the honest answer was zero labels and a row of `+N` counts. All of
 * that was true, and the behaviour it described has been removed: every value
 * the window records is now drawn at every width, and the pane scrolls to the
 * ones that do not fit. See the "Why there is no width budget here" header in
 * `client/src/debugger/flow_view.nim`.
 *
 * The viewport stays declared because the SERVED-versus-LIVE comparison below
 * still has to be made at one width — a scrolled pane and an unscrolled one
 * would differ in what is inside the viewport even with identical markup.
 *
 * `wide` is `tools/capture/views.mjs`'s primary size, so this reads the overlay
 * at the width the visual corpus photographs it at rather than at a second one
 * invented here.
 */
const VIEWPORT = { width: 1920, height: 1080 };

/**
 * Merge the function headers several readings saw into one map per document.
 *
 * THE REASON THIS WAS NECESSARY IS GONE; THE MERGE IS KEPT AS A DEFENCE. It
 * read: `openAtCurrent` narrows the ACTIVE document to six lines above the
 * position, so a page whose session has stepped past a function's header no
 * longer renders it — at the demo session's later positions `fn main` is not in
 * the DOM at all, and a single reading would report "no enclosing function" for
 * a line plainly inside one.
 *
 * `openAtCurrent` no longer exists (`client/src/debugger/source_document.nim`
 * carries the account) and `renderSource` emits every line of every document, so
 * one reading of a debug page now sees every header and the merge is redundant
 * there. It is not removed: `source_document.windowAround` still narrows a pane
 * for the home page's embed, and the headers are a fact about the FILE that does
 * not move, so accumulating them across readings is correct whether or not any
 * single reading was complete.
 */
function mergeHeaders(into, facts) {
  for (const [doc, heads] of Object.entries(facts.fnHeaders ?? {})) {
    const seen = (into[doc] ??= new Map());
    for (const h of heads) if (h.n >= 0) seen.set(h.n, h.name);
  }
  for (const [doc, last] of Object.entries(facts.docLastLine ?? {})) {
    into.$last ??= {};
    into.$last[doc] = Math.max(into.$last[doc] ?? -1, last);
  }
  return into;
}

/**
 * The function containing `line` in `doc`, from merged headers, or `null`.
 *
 * `null` is a real answer and not a failure: a Noir file's `mod` and `use`
 * lines are outside every function, and a session standing on one is standing
 * outside every function. The journey counts those readings separately rather
 * than folding them in, because "no function contains this line" and "the
 * overlay is in the wrong function" must not be the same verdict.
 */
function enclosing(headers, doc, line) {
  const heads = headers[doc];
  if (!heads || heads.size === 0 || !Number.isFinite(line) || line < 0) return null;
  const ns = [...heads.keys()].sort((a, b) => a - b);
  let open = null;
  for (const n of ns) if (n <= line && (open === null || n > open)) open = n;
  if (open === null) return null;
  const next = ns.find((n) => n > open);
  return {
    name: heads.get(open),
    first: open,
    last: next === undefined ? (headers.$last?.[doc] ?? open) : next - 1,
  };
}

/** One reading of the overlay, reduced to what a visitor could read off it. */
const reading = (facts) => ({
  step: facts.step,
  marked: Number(facts.markedNumber),
  doc: facts.shownDoc,
  facts,
  lines: (facts.flowLines ?? []).map((r) => r.n),
  // The whole overlay as one comparable string. A class change elsewhere must
  // not present as "the engine supplied different values", so this is the
  // rendered text and the line it is on, and nothing else.
  text: (facts.flowLines ?? []).map((r) => `${r.n}:${r.labels.join(",")}`).join(" | "),
  labels: (facts.flowLines ?? []).reduce((n, r) => n + r.labels.length, 0),
  labelValues: (facts.flowLines ?? []).flatMap((r) => r.values ?? []),
});

/**
 * Read once the page has stopped changing.
 *
 * For STABILITY, not for a particular sentence: the overlay arrives a round
 * trip after the position does, so a reading taken the instant the step lands
 * would catch the pane between the two and report the defect this journey
 * exists to detect. Waiting for a specific string instead would assert the
 * product's copy from inside the timing loop and hang the day it changed.
 */
async function settled(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let seen = JSON.stringify(reading(await readFacts(page)));
  let stable = 0;
  let last = null;
  while (Date.now() < deadline && stable < 3) {
    await page.waitForTimeout(150);
    last = reading(await readFacts(page));
    const now = JSON.stringify(last);
    stable = now === seen ? stable + 1 : 0;
    seen = now;
  }
  return last ?? reading(await readFacts(page));
}

/** The served frame's overlay: the same URL with scripting off. */
async function servedOverlay(browser, origin, path) {
  // The SAME viewport as the live reading. The overlay no longer varies with
  // width, but the SCROLL POSITION of a pane does, and the values now live at
  // the end of rows that can outrun it — so two widths would still compare two
  // different slices of one overlay and report a difference the position had
  // nothing to do with. That is the one comparison this journey cannot afford
  // to get wrong, since "it is still the exporter's overlay" is its central
  // negative.
  const ctx = await browser.newContext({ javaScriptEnabled: false, viewport: VIEWPORT });
  try {
    const page = await ctx.newPage();
    await page.goto(origin + path, { waitUntil: "domcontentloaded", timeout: 45000 });
    return reading(await readFacts(page));
  } finally {
    await ctx.close();
  }
}

// ── WAITING FOR THE OVERLAY'S OWN ANSWER ──────────────────────────────────
//
// `settled` asks only that the page stop changing, and the overlay arrives a
// round trip AFTER the position — so between the two it is stable on the
// previous answer, or at `ready` on the exporter's (codetracer-pm
// issues/2026-12-05-blocktracer-journeys-act-before-the-live-session-has-settled-one-unledgered-red-per-run.md).
// The overlay's answer is a `ct/updated-flow` (or the `ct/load-flow` reply) on
// the worker port, counted here with the same wrapper journey 19 reads the
// window through. Each reading waits for that count to move first, and only
// then for stability. The budget is a tolerance: a session that is sent no
// window (the absence arms may be such) falls through to `settled` and is
// judged on what is drawn.
const FLOW_COUNTER = `
window.__flowAnswered = 0;
(function () {
  const Native = window.Worker;
  function seen(raw) {
    let d = raw;
    if (typeof d === "string") { try { d = JSON.parse(d); } catch { return; } }
    if (!d || typeof d !== "object") return;
    const name = d.command || d.event || null;
    if (name === "ct/load-flow" || name === "ct/updated-flow") window.__flowAnswered += 1;
  }
  window.Worker = function (url, opts) {
    const w = new Native(url, opts);
    w.addEventListener("message", (e) => seen(e.data));
    return w;
  };
  window.Worker.prototype = Native.prototype;
})();
`;
const FLOW_ANSWER_MS = 15000;

const flowAnswered = (page) => page.evaluate(() => window.__flowAnswered ?? 0);

/** Poll until the flow answer count exceeds `than`; bounded, never throws. */
async function flowAnsweredAfter(page, than, budgetMs = FLOW_ANSWER_MS) {
  const deadline = Date.now() + budgetMs;
  while ((await flowAnswered(page)) <= than && Date.now() < deadline) {
    await page.waitForTimeout(100);
  }
}

/**
 * Step once and wait for ITS answer; `null` when the position did not move.
 *
 * The answer is attributed (`gestureAnswered`): "`data-step` differs" was also
 * satisfied by a landing still being painted. And the click waits for
 * step-forward to be live — a click on an `.off` control is dropped without a
 * trace, which under a message gap stalled this walk at three positions.
 */
async function stepOnce(page, before) {
  const flowsBefore = await flowAnswered(page);
  const { tick } = await gestureAnswered(
    page,
    () => page.click('[data-action="step-forward"]').catch(() => {}),
    { url: false, control: "step-forward" },
  );
  const now = reading(await readFacts(page));
  if (tick === null || (now.step === before.step && now.marked === before.marked)) return null;
  await flowAnsweredAfter(page, flowsBefore);
  return now;
}

/** Walk a session, collecting one settled reading per position reached. */
async function walk(browser, origin, tx) {
  const { page, facts } = await visit(browser, origin, tx.debugPath, {
    settle: (f) => f.phase === "ready",
    timeoutMs: 60000,
    viewport: VIEWPORT,
    initScript: FLOW_COUNTER,
  });
  // Reading 0 is the LANDING's overlay: at `ready` it can still be the
  // exporter's, so the landing's position answer and the first flow answer
  // are waited for before it is taken.
  await waitForLanding(page);
  await flowAnsweredAfter(page, 0);
  const readings = [await settled(page)];
  const headers = mergeHeaders({}, facts);
  mergeHeaders(headers, readings[0].facts);
  for (let i = 0; i < WALK; i++) {
    const moved = await stepOnce(page, readings[readings.length - 1]);
    if (moved === null) break;
    const next = await settled(page);
    mergeHeaders(headers, next.facts);
    readings.push(next);
  }
  return { readings, headers, phase: facts.phase };
}

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);
  // Two lists, each asserted non-empty, and both driven. Never a `??` between
  // them: they have different correct answers below, and a fallback would make
  // "the other kind was not in the tree" pass as "this kind was checked".
  //
  // The predicates are the corpus's OWN classification, read out of the served
  // markup, which is what makes the arms principled rather than a demo/real
  // split that happens to line up today.
  //
  // THE FIRST ARM'S PREDICATE WAS `hasSource` AND THAT WAS WRONG, measurably
  // and not as a matter of taste. It selected `aztec-testnet/0x20ed5b91` — a
  // rung-2 chain capture that publishes 32 Noir files and records no values on
  // any of them — and this journey read the resulting 0 labels as the product
  // having lost the overlay. The sentence this paragraph used to end on ("a
  // chain capture whose contract gains a verified artifact moves into the first
  // arm on its own, and this file needs no edit") described that displacement
  // as a feature. It happened, and it was not one: the capture that gained a
  // verified artifact gained SOURCE TO DISPLAY, not VALUES TO SHOW.
  //
  // The two facts are separate and `corpus.mjs` now names both. The arms below
  // split on `hasRecordedValues` — did the exporter draw a value on a source
  // line — which is the property this journey's claim actually turns on. See
  // the "third category" header in `corpus.mjs` for why the split can never go
  // back to being two-valued: `docs/CHAIN-CAPTURE.md` §6.5 establishes that rung
  // 1 is structurally unreachable for any real Aztec transaction, so "displays
  // source" and "is source-level" stay apart for chain captures permanently.
  const sessions = all.filter((t) => landingOf(t.phase) === "session");
  const sourceLevel = j.subjects(
    sessions.filter((t) => t.hasSource && t.hasRecordedValues),
    1,
    "the tree holds a session whose Code pane shows SOURCE with values recorded on it",
  );
  // EVERY SESSION THAT RECORDED NO VALUES, of either kind. See the "third
  // category" header in `corpus.mjs`: an instruction listing and a rung-2 chain
  // capture that displays source both have nothing to place a value against,
  // and rule 1 gives them the same correct answer — an ABSENT overlay. Uniting
  // them is what keeps the rung-2 capture ASSERTED. Selecting the source arm on
  // `hasRecordedValues` moved it out of that arm, and a category that leaves one
  // arm and joins no other is a subject the suite has silently stopped judging.
  //
  // AND THE RECORDING'S OWN COUNT HAS TO AGREE. `hasRecordedValues` reads the
  // overlay the EXPORTER drew, and the exporter draws one only for the fixture
  // program it can replay at build time — for a real capture it draws none
  // whatever the recording holds. That was harmless while no real capture that
  // carries values had source to show values against. An Aptos recording does:
  // `native.replay.varnames` is 174–288 on the published window, its source
  // resolved (a7c5fc5), and the live session rightly draws the engine's values on
  // it — which this arm would have called a defect. So a session whose published
  // replay record counts interned variable names is not a "recorded no values"
  // subject. An ABSENT count (every Aztec capture predates the member) keeps the
  // session in: absent is not a number of values.
  const internsNames = new Set();
  for (const t of sessions) {
    const n = (await publishedFacts(site.root, t.chain, t.hash))?.native?.replay?.varnames;
    if (Number.isInteger(n) && n > 0) internsNames.add(t.debugPath);
  }
  const recordedNone = (t) => !t.hasRecordedValues && !internsNames.has(t.debugPath);
  const noValues = j.subjects(
    sessions.filter(recordedNone),
    1,
    "the tree holds a session whose recording placed NO values on its rows",
  );

  // ── the source-level arm ────────────────────────────────────────────────
  {
    const tx = sourceLevel[0];
    const served = await servedOverlay(browser, site.origin, tx.debugPath);
    const { readings, headers } = await walk(browser, site.origin, tx);
    // The served reading's window sits at a different position and therefore
    // renders different headers; folding it in is one more independent look at
    // the same file.
    mergeHeaders(headers, served.facts);

    // CONTROL, first and counted: the walk actually walked. Every claim below
    // quantifies over these readings, and a walk that never moved would satisfy
    // all of them vacuously.
    j.atLeast(readings.length, 4, "CONTROL: the session reached several positions");
    const positions = new Set(readings.map((r) => r.step));
    j.expect(
      positions.size === readings.length,
      "CONTROL: every reading was taken at a different position",
      `${positions.size} distinct steps over ${readings.length} readings`,
    );

    // 1. THERE ARE VALUES ON SCREEN AT ALL, and it is a verdict rather than a
    //    control: for the whole life of the defect this number was zero at
    //    every position of every hydrated session, while the SERVED frame of
    //    the same page showed 23 labels. It is the first half of the report,
    //    and the assertions after it are the half a presence check cannot see.
    const withOverlay = readings.filter((r) => r.labels > 0);
    j.atLeast(withOverlay.length, 1, "a live session is given a values overlay at all");

    // 2. AND EACH LABEL CARRIES A VALUE, not just a name.
    //
    //    `live_locals.valueText` renders CodeTracer's `Value`, and its own
    //    header records that the pinned SDK's equivalent has the wrong ordinal
    //    for seven of eleven kinds — it renders a Noir `Field` correctly and
    //    every string, bool, char, array and tuple as the empty string. That
    //    produces a full overlay of `name=` with nothing after the sign: the
    //    right number of labels, in the right places, saying nothing. A count
    //    cannot see it, so the labels are read.
    //
    //    NOTHING NAMES A VALUE. The test is that a label has a right-hand side,
    //    not what the right-hand side says.
    const allLabels = withOverlay.flatMap((r) => r.labelValues);
    j.atLeast(allLabels.length, 8, "SUBJECTS: label values to inspect");
    j.countIs(
      allLabels.filter((v) => !/[0-9A-Za-z]/.test(v)).length,
      0,
      "every value label carries a value and not just a name",
    );

    // 3. AND IT IS NOT THE EXPORTER'S. The served overlay is a real one, drawn
    //    for the frame the page was served at, and a hydrated session still
    //    showing it is the defect wearing the fix's clothes.
    j.expect(
      withOverlay.every((r) => r.text !== served.text),
      "no live reading is the overlay the exporter wrote",
      `served ${served.labels} labels on ${served.lines.length} lines; ` +
        `live readings ${withOverlay.map((r) => r.labels).join("/")}`,
    );

    // WHAT IS DELIBERATELY NOT ASSERTED HERE, AND WHERE IT WENT
    //
    // "The overlay changes as the position moves" and "every annotated line is
    // inside the function the session is in" are the OTHER half of the report,
    // and both are RED. They are journey 19's, with one ledger entry naming one
    // cause: the engine answers every `ct/load-flow` with the same file-wide
    // window, computed for tick 0, so the labels do not move and some of them
    // sit on lines outside the enclosing function.
    //
    // They were briefly asserted here and passed, and it is worth recording why
    // they did. The pane used to open six lines above the position
    // (`openAtCurrent`), so the SET OF LABELS ON SCREEN was a function of the
    // position even though the window behind it was a constant, and the labels
    // that fell outside the function were the ones scrolled off the top. When
    // `a-source-file-is-shown-whole` landed and the pane stopped cutting the
    // file, both assertions went red WITHOUT the overlay changing at all — the
    // cut had been supplying the evidence. Keeping them here would have made
    // this journey red for a defect it does not name, and moving them is what
    // lets one entry in the ledger close on one fix.
  }

  // ── the two absence arms ────────────────────────────────────────────────
  // A different correct answer, and the assertion a "draw what we have"
  // implementation fails. The engine sends these recordings a full window of
  // values; there is nothing to place them against, and rule 1 is that they
  // are ABSENT rather than approximate.
  //
  // TWO ARMS AND NOT ONE, because "recorded no values" is now two different
  // pages and only one of them was ever driven. An instruction listing has NO
  // SOURCE LINE to draw a label on, so a renderer that drew whatever the engine
  // sent, wherever it could, passes that arm for free. The rung-2 chain capture
  // does have source lines — 8,354 of them — and no values recorded against
  // them, so it is the page where "draw what we have" actually shows. Driving
  // only the instruction listing left the discriminating case unasserted.
  //
  // Each is selected by property and asserted non-empty above and below; there
  // is no `??` between them, for the reason the header gives.
  await absenceArm(browser, site, j, noValues[0], "REAL");

  const sourceShownNoValues = j.subjects(
    sessions.filter((t) => t.hasSource && recordedNone(t)),
    1,
    "the tree holds a session that DISPLAYS SOURCE and recorded no values on it",
  );
  await absenceArm(browser, site, j, sourceShownNoValues[0], "SOURCE-SHOWN");
}

/**
 * "This session is given no values overlay", asserted over one subject.
 *
 * `prefix` distinguishes the two arms' assertion texts. It is load-bearing
 * rather than cosmetic: `selftest.mjs` resolves an arm's target with
 * `r.what.includes(assertion)` and treats two hits as no hit, so two arms
 * sharing an assertion text would disarm the mutation aimed at either.
 */
async function absenceArm(browser, site, j, tx, prefix) {
  j.note(`${prefix}: driving ${tx.debugPath}`);
  const { readings } = await walk(browser, site.origin, tx);
  j.atLeast(readings.length, 2, `${prefix}: the session reached several positions`);
  j.expect(
    readings.some((r) => r.step !== readings[0].step),
    `${prefix}: CONTROL — the walk moved the position`,
    `steps ${readings.map((r) => r.step).join(" -> ")}`,
  );
  // THE PRECONDITION FOR AN ABSENCE TO BE A MEASUREMENT.
  //
  // Both assertions below are `countIs(…, 0)` over `flowLines`, and
  // `probe.mjs` returns `flowLines: []` for ANY page where `shownDocs.length
  // !== 1` — deliberately, because the source pane holds every document at
  // once and a document-wide read would report the overlay of a file nobody is
  // looking at. The consequence here is that a session showing zero documents,
  // or four, produces an empty overlay reading and satisfies "there is no
  // overlay" for a reason that has nothing to do with the claim.
  //
  // The source arm has a positive backstop — it asserts labels are PRESENT, so
  // an empty read reddens there. This arm asserts only absences, so it has
  // none, and the precondition has to be stated. `docsShown` comes from the
  // same reading and is exactly the condition `flowLines` gates on.
  j.countIs(
    readings.filter((r) => r.facts.docsShown === 1).length,
    readings.length,
    `${prefix}: CONTROL — every reading had one document on screen, so an empty overlay is a measurement`,
  );
  j.countIs(
    readings.filter((r) => r.labels > 0).length,
    0,
    `${prefix}: a session that recorded no values is given no values overlay`,
  );
  j.countIs(
    readings.filter((r) => r.lines.length > 0).length,
    0,
    `${prefix}: and no annotated lines at all`,
  );
}
