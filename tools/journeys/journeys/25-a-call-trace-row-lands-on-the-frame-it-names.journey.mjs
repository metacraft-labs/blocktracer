/**
 * A reader clicks a row in the Call Trace, and the session goes to THAT frame.
 *
 * ## The claim, and why it needed its own journey
 *
 * Journey 09 already asserts that a call-trace click moves the position and
 * that "the session's reported step is the step the call-trace row named". Both
 * are true and neither is this claim, because a step does not name a frame.
 *
 * On the transaction this repository publishes, forty-six frames carry
 * twenty-two distinct steps. Six of them —
 *
 *     Map<K, V, Context>::at          map.nr:36
 *     derive_storage_slot_in_map      map.nr:11
 *     poseidon2_hash_with_separator   hash.nr:221
 *     poseidon2_hash                  hash.nr:212
 *     Poseidon2::hash                 poseidon2.nr:16
 *     Poseidon2::hash_internal        poseidon2.nr:68
 *
 * are all open at the same step, because a call that immediately calls another
 * records no step in between. Journey 09's assertion is satisfied by clicking
 * any of the six and landing on any of the six: they all name the same step, so
 * "the reported step is the step the row named" is green whichever frame the
 * session actually went to, and green when it went to none of them.
 *
 * That is the hole. This journey asserts the thing the coordinate cannot: that
 * the row the reader clicked is the row that comes back MARKED, and that six
 * rows sharing one coordinate land on six different places.
 *
 * ## Why the subject is chosen by collision and not by name
 *
 * The recording with the collision is the one that can judge this; a recording
 * without one cannot, because on it the coordinate and the frame identify the
 * same row and a product keyed on either passes. The synthetic demo corpus is
 * exactly that shape — its frames carry distinct steps — which is why the
 * corpus that runs most often never caught any of this. So the subject is
 * selected by measuring the live pane for a shared coordinate, and the
 * measurement is asserted (`SUBJECTS:` below) rather than assumed: a corpus
 * that lost its colliding recording must turn this journey RED, because the
 * journey can no longer judge its own claim.
 *
 * ## What is deliberately not asserted
 *
 * Not the coordinate's VALUE, and not that the tick moves. Six frames sharing a
 * step means a click between two of them legitimately moves the session
 * nowhere in TIME — the stack is what changed, not the clock. Asserting a tick
 * change here would be asserting that a correct product is broken. What is
 * asserted is the frame: which row is marked, and that the identities the pane
 * numbers its rows with are unique.
 *
 * AND NOT THE POSITION THE ROWS STATE, which is the correction this file
 * carries. An assertion that the six marked frames "state a DIFFERENT source
 * position" stood here and was ledgered red; it contradicted the section it was
 * written for, and it is gone with the reasoning recorded at its old site
 * rather than deleted quietly. Click-Navigation §2.2 states as its own premise
 * that "several functions in several different files can all resolve to a
 * single call site", and §2.3 forbids a check for that document from asserting
 * a coordinate's value at all. The two producers here really do disagree about
 * what a frame's coordinate denotes — the exporter numbers a frame from the
 * callee's first step, the live session from the call site — and §2.3 sends
 * that decision to Trace-Artifacts.md rather than making it.
 *
 * The leading suspect the ledger carried for it is REFUTED and worth recording,
 * because it named the wrong repository. It read: codetracer's
 * `dap_handler.calltrace_jump` performs the jump and never responds, so the
 * position waits on an answer that never comes. BlockTracer never sends
 * `ct/calltrace-jump`: `hydrate.rowHandler` is `selectCalltraceFrame` plus
 * `ct/goto-ticks`, which is what Click-Navigation §4 specifies for a hydrated
 * page ("the seek is `ct/goto-ticks` in BlockTracer … and `ct/calltrace-jump`
 * in CodeTracer"). That command is not on this product's path at any rung.
 *
 * spec: Click-Navigation.md §2.1, §2.2, §2.3 and Debugger-Integration.md §10.9
 * — a row names a frame, a coordinate does not identify one, and the identity
 * that does is the `call:` path.
 */

import {
  visit,
  consoleMark,
  waitForConsoleLine,
  POSITION_ANSWERED,
  SHARED_CALLTRACE,
  SHARED_VIEW_MOUNT_MS,
  waitForValuesSettled,
  waitForStable,
} from "../lib/probe.mjs";
import { transactions, landingOf } from "../lib/corpus.mjs";

export const id = "a-call-trace-row-lands-on-the-frame-it-names";
export const claim =
  "A reader who clicks a call-trace row lands on the frame that row names, and that row is the one marked — even where several frames share a coordinate.";
export const spec =
  "Click-Navigation.md §2.1–§2.3; Debugger-Integration.md §10.9 — BlockTracer";
export const needsEngine = true;
export const assertions = 11;

// TWO RENDERINGS OF THE CALL-ORDER ROWS. The served page draws them with
// `components/debugger.renderCallTrace` (`.ctview.def .ctrow`, the identity in
// `data-anchor`, the coordinate in `data-step`, the mark `.cur`). Once the
// session is live the live build mounts CodeTracer's shared Call Trace view in
// their place (Shared-DOM-Front-Ends Q6), whose rows state the same two
// identities as `data-call-key` and `data-rr-ticks` (the step), name the
// function in `data-function`, and mark the selected call `.event-selected`.
// A gesture lands on its `.call-text`, which selects the call and moves the
// session there. The claim is the same over either.
const SHARED_ROWS = SHARED_CALLTRACE;
const SERVED_ROWS = ".ctview.def .ctrow";

/*
 * `SHARED_VIEW_MOUNT_MS` (lifted into probe.mjs from here): how long a settled
 * session gets to mount the shared Call Trace before the subject is read.
 *
 * THE SUBJECT IS READ FROM THE RENDERING THE GESTURES DRIVE. `visit` settles on
 * `ready` with live controls, and the shared view mounts a moment AFTER that in
 * some runs. Read before the mount, `readRows` returned the served rows, whose
 * identities are a different scheme from the mounted ones for the same six
 * frames (`data-anchor="call:0.0.0.3.3"` … at `data-step="59"` served;
 * `data-call-key="17"` … at `data-rr-ticks="60"` mounted). By the gestures the
 * view had mounted, so the click looked for a served anchor among shared rows,
 * found nothing, and `page.click` waited out its 30 s. Measured 2026-12-03, 16
 * local runs and both CI attempts on blocktracer #118: every run that read step
 * 59 was red (6 of 6, plus 2 of 2 in CI), every run that read step 60 green (0
 * of 10 red). codetracer-pm
 * issues/2026-12-03-blocktracer-call-trace-journey-intermittently-finds-no-live-call-trace-rows.md.
 *
 * WHICH SIDE OF THE PRODUCT'S DEADLINE, by probe.mjs's rule (`visit`,
 * `settleMs`): does the product leave evidence behind when its deadline fires?
 * Here there is no product deadline left to fire. Once the session is live the
 * engine watchdog returns without acting (`if h.live or h.stopped: return`,
 * `client/hydrate/hydrate.nim`), and a mount that never comes writes no record
 * and tidies nothing: the served rows simply stay. So the "above" reason —
 * outlive the deadline to read the product's own failure sentence — has no
 * sentence to read, and the "below" reason — beat a tidy-up that would read as
 * success — is met here not by timing but by refusing to fall back: a session
 * that never mounts is held as the subject and the CONTROL fails by name, it is
 * never judged on the served rows. What the budget is then is a tolerance for
 * the runner and nothing else, and the only evidence a failed mount leaves is
 * an uncaught page error (`renderPanes` throwing, the 2026-09-04 cause recorded
 * at the CONTROL), which `visit` collects and the CONTROL prints.
 *
 * 45 s IS JOURNEY 09's MEASURED BUDGET FOR THIS SAME EVENT (`ENGINE_ANSWER_MS`:
 * `ready` to the first `.calltrace-call-line` was 1.4–1.5 s idle, and 15 s ran
 * out on a loaded CI runner), so this is not a new number. It is spent in full
 * only on a session that never mounts, and only once: the search stops there.
 */

const rowSelector = (page) =>
  page.evaluate(
    ([shared, served]) => (document.querySelector(shared) ? shared : served),
    [SHARED_ROWS, SERVED_ROWS],
  );

/** Every live call-trace row, with the two identities it carries. */
const readRows = (page) =>
  page.evaluate(([shared]) => {
    const mounted = [...document.querySelectorAll(shared)];
    if (mounted.length > 0) {
      return mounted.map((r, i) => ({
        i,
        step: r.getAttribute("data-rr-ticks"),
        anchor: r.getAttribute("data-call-key"),
        name: r.getAttribute("data-function"),
        current: r.classList.contains("event-selected"),
        // A mounted row is the engine's by construction: the shared view draws
        // only what the session's ViewModel holds.
        live: true,
      }));
    }
    const rows = [...document.querySelectorAll(".ctview.def .ctrow")];
    return rows.map((r, i) => ({
      i,
      step: r.getAttribute("data-step"),
      anchor: r.getAttribute("data-anchor"),
      name: r.querySelector(".ctname")?.textContent ?? null,
      current: r.classList.contains("cur"),
      // WHOSE ROW IS THIS. The live producer gives every frame an `href`, which
      // `renderCallTrace` draws as an `<a>`; the static export leaves it empty
      // and draws a `<div>` (`CallFrame.href` — "Empty on every statically
      // exported page and non-empty only in a hydrated one"). So the tag name
      // is the producer, and the CONTROL below reads it.
      live: r.tagName === "A",
    }));
  }, [SHARED_ROWS]);

/** What the page says it is showing, after a gesture has settled. */
const readMarked = (page) =>
  page.evaluate(([shared]) => {
    const sharedCur = document.querySelector(`${shared}.event-selected`);
    if (document.querySelector(shared)) {
      const src = document.querySelector(".srcline.cur");
      const doc = src?.closest(".srcdoc");
      return {
        curAnchor: sharedCur?.getAttribute("data-call-key") ?? null,
        curName: sharedCur?.getAttribute("data-function") ?? null,
        curCount: document.querySelectorAll(`${shared}.event-selected`).length,
        curModule: sharedCur?.getAttribute("data-path") || null,
        curLine: sharedCur ? `:${sharedCur.getAttribute("data-line")}` : null,
        srcLine: src?.querySelector(".n")?.textContent?.trim() ?? null,
        srcDoc: doc?.getAttribute("data-path") ?? doc?.id ?? null,
      };
    }
    const cur = document.querySelector(".ctview.def .ctrow.cur");
    const src = document.querySelector(".srcline.cur");
    const doc = src?.closest(".srcdoc");
    return {
      curAnchor: cur?.getAttribute("data-anchor") ?? null,
      curName: cur?.querySelector(".ctname")?.textContent ?? null,
      curCount: document.querySelectorAll(".ctview.def .ctrow.cur").length,
      // THE POSITION AS THE MARKED ROW STATES IT. Read off the row and not out
      // of the Code pane, because these frames are library code — poseidon2 and
      // the Noir stdlib — and a transaction publishes the CONTRACT's sources,
      // not nargo's. The Code pane may legitimately have no document for
      // `poseidon2.nr` to show, and asserting on it would make the journey red
      // for a source-availability reason that is not this claim. The row's own
      // `data-module` and line are what the product states about where it
      // landed, and they exist on every row at every rung.
      curModule: cur?.getAttribute("data-module") ?? null,
      curLine: cur?.querySelector(".ctline")?.textContent?.trim() ?? null,
      // Carried for the transcript only. Where the sources ARE published this
      // says so, and where they are not a reader can see that is why.
      srcLine: src?.querySelector(".n")?.textContent?.trim() ?? null,
      srcDoc: doc?.getAttribute("data-path") ?? doc?.id ?? null,
    };
  }, [SHARED_ROWS]);

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);
  const withSession = all.filter(
    (t) => landingOf(t.phase) === "session" && t.calltraceFrames > 2,
  );
  j.subjects(withSession, 1, "sessions whose Call Trace paints more than the two AVM-context frames");

  // THE SUBJECT IS THE ONE THAT CAN JUDGE THE CLAIM, found by measuring.
  // Opened, its live pane read, and kept only if its coordinates really do
  // collide. No `?? list[0]`: a corpus with no colliding recording leaves
  // `subject` null and the assertion below goes red, which is honest — the
  // claim is unjudgeable on such a corpus, not satisfied by it.
  let subject = null;
  let page = null;
  let live = null;
  let group = [];
  // Whether the subject's session mounted the shared Call Trace. A subject
  // that settled but never mounted is KEPT (not skipped for a lesser
  // candidate) so that the CONTROL below names the failure.
  let mounted = false;

  // RICHEST FIRST, AND BOUNDED. Opening a session costs an 18 MB engine and a
  // real replay, so this must not walk the corpus: a collision needs a deep
  // tree, the served frame count is already on every transaction, and four is
  // well past the one recording in the published corpus that has forty-six
  // frames. A corpus that grew a second deep recording would still be reached;
  // one that lost the deep recording fails the assertion below rather than
  // spending twenty sessions discovering it.
  const candidates = [...withSession]
    .sort((a, b) => b.calltraceFrames - a.calltraceFrames)
    .slice(0, 4);

  for (const candidate of candidates) {
    const opened = await visit(browser, site.origin, candidate.debugPath, {
      settle: (f) => f.phase === "ready" && f.controlsLive > 0,
    });
    if (!opened.settled) {
      await opened.page.close();
      continue;
    }
    // Wait for the shared view BEFORE reading the group; see
    // `SHARED_VIEW_MOUNT_MS` for why, and why no fallback to the served rows.
    mounted = await opened.page
      .waitForSelector(SHARED_ROWS, { state: "attached", timeout: SHARED_VIEW_MOUNT_MS })
      .then(() => true, () => false);
    if (!mounted) {
      subject = candidate;
      live = opened;
      page = opened.page;
      break;
    }
    // AND FOR THE VIEW TO HAVE WRITTEN ITS ROWS, not only its first one. The
    // selector above is satisfied by the first row attached; the windowed view
    // binds the rest after it, and a group read at that instant can count a
    // collision short or miss it (codetracer-pm
    // issues/2026-12-05-blocktracer-journeys-act-before-the-live-session-has-settled-one-unledgered-red-per-run.md).
    // Bounded; on a timeout the rows are read as they stand.
    await waitForStable(
      opened.page,
      (p) => p.evaluate((sel) => document.querySelectorAll(sel).length, SHARED_ROWS),
    );
    const rows = await readRows(opened.page);
    const byStep = new Map();
    for (const r of rows) {
      if (!byStep.has(r.step)) byStep.set(r.step, []);
      byStep.get(r.step).push(r);
    }
    const biggest = [...byStep.values()].sort((a, b) => b.length - a.length)[0] ?? [];
    if (biggest.length > 1) {
      subject = candidate;
      live = opened;
      page = opened.page;
      group = biggest;
      break;
    }
    await opened.page.close();
  }

  j.expect(
    subject !== null && mounted,
    "SUBJECTS: a live session whose Call Trace gives two or more frames the SAME coordinate",
    subject && mounted
      ? `${subject.chain}/${subject.hash} — ${group.length} rows share step ${group[0].step}`
      : subject
        ? `${subject.chain}/${subject.hash} settled live but CodeTracer's Call Trace never mounted ` +
          `within ${SHARED_VIEW_MOUNT_MS} ms, so no group was read (the CONTROL below names it)`
        : "no session in the corpus paints two frames at one coordinate; the claim cannot be judged here",
  );
  if (!subject) return;

  try {
    if (mounted) j.note(`driving ${subject.debugPath}; ${group.length} rows share step ${group[0].step}`);

    // THE CONTROL, AND IT COMES FIRST SO A FAILURE NAMES THE RIGHT THING.
    //
    // Everything below judges what a click does to the LIVE pane. If the live
    // pane never painted, the rows under the cursor are the static export's,
    // every assertion below fails, and the reading "the anchor is not being
    // honoured" would be wrong — the anchor never got the chance. Journey 09
    // makes the same check for the same reason, and its subject is a small
    // capture where it passes.
    //
    // Measured on 2026-09-04 against this deep capture: it FAILS, and the cause
    // is not the call trace. `renderSource` overflows the JavaScript stack on
    // this transaction's 4 MB source document — Nim-JS builds a string as a
    // char-code array and joins it, which does not scale to a document this
    // size — and it throws out of `renderPanes` BEFORE the call-trace pane is
    // written. So the served rows stand, no live row is ever marked, and seven
    // `Maximum call stack size exceeded` errors are on the page. That is a
    // separate defect in a separate pane, it is present on unmodified `dev`,
    // and it blocks this claim from being judged on the only capture in the
    // corpus that can judge it.
    //
    // IT COUNTS MOUNTED SHARED ROWS, NOT LIVE LINKS. It used to count rows
    // whose `live` was set, which `readRows` also sets for a served `<a>` row,
    // and it re-read the pane rather than judging the rows the group came from:
    // in the 2026-12-03 reds (see `SHARED_VIEW_MOUNT_MS`) it passed 33 of 33
    // while the group had been read from the served rows. The gestures drive
    // the shared view, so the shared view is what must be there.
    const mountedRows = await page.evaluate(
      (sel) => document.querySelectorAll(sel).length,
      SHARED_ROWS,
    );
    j.expect(
      mountedRows > 0,
      "CONTROL: the Call Trace rows are the engine's, not the export's",
      `${mountedRows} rows of CodeTracer's shared Call Trace mounted, ` +
        `${live.pageErrors.length} uncaught page error(s)` +
        (live.pageErrors.length ? ` (first: ${live.pageErrors[0].slice(0, 160)})` : "") +
        "; 0 means the live session never mounted its Call Trace in place of the export's rows" +
        ` within ${SHARED_VIEW_MOUNT_MS} ms of settling, and nothing below judges a live session`,
    );
    if (!mounted) return;

    // THE PREMISE, COUNTED. The collision is what makes the coordinate
    // insufficient, and a subject that quietly stopped colliding would leave
    // every assertion below green while measuring nothing.
    j.atLeast(
      group.length,
      2,
      "the subject really is a case a coordinate cannot decide: several frames, one step",
    );
    j.countIs(
      new Set(group.map((r) => r.anchor)).size,
      group.length,
      "those same rows carry one DISTINCT anchor each, so an identity for them exists",
    );

    // OPEN THE FOLDS FIRST. The deepest of these frames is inside a subtree the
    // pane starts CLOSED — poseidon2, by the `vendored-crate` fold rule — so it
    // is in the DOM and not on screen, and a click on it times out. A reader
    // reaches it by opening the triangle, and this is that gesture.
    //
    // `open = true` rather than clicking the `<summary>`: a folded row IS the
    // summary, so clicking it would both toggle the disclosure and count as
    // choosing that frame, and the journey would be unable to say which of the
    // two the mark came from.
    const folds = await page.evaluate(() => {
      const d = [...document.querySelectorAll(".ctview.def details.ctfold")];
      d.forEach((e) => (e.open = true));
      return d.length;
    });
    j.note(`opened ${folds} folded subtree(s) so every one of the six is on screen`);

    const landings = [];
    const rowSel = await rowSelector(page);
    // On a mounted row the gesture is on its `.call-text` (select and go); on
    // a served row it is the row itself.
    const clickSel = rowSel === SHARED_ROWS ? `${SHARED_ROWS} .call-text` : rowSel;
    for (const target of group) {
      // A MOUNTED ROW IS ADDRESSED BY ITS IDENTITY, NOT ITS POSITION. The
      // shared Call Trace is a window over the trace: scrolling a row into
      // view can move the window, which re-renders the rows, so "the 23rd
      // row" names a different element after every scroll and Playwright's
      // own scroll-before-click kept replacing the one it had found (measured:
      // `element was detached from the DOM, retrying` for 30s). The call key
      // names the same call in every window.
      const target$ = rowSel === SHARED_ROWS
        ? `${SHARED_ROWS}[data-call-key="${target.anchor}"]`
        : null;
      if (target$) {
        await page.evaluate((sel) => document.querySelector(sel)?.scrollIntoView({ block: "center" }), target$);
        // SETTLED, NOT TIMED. The scroll makes the shared view load the window
        // around the new viewport, and it REUSES its row elements: the node that
        // shows call 18 now can show call 19 after the reload lands. A fixed
        // 600 ms wait lost that race about one run in four (measured: every red
        // was this journey's second click, `18 -> 19`), so the click hit a row
        // that had already been re-bound to its neighbour. Wait until the target
        // row has kept its call key and its place for three consecutive reads.
        await page.waitForFunction((sel) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          const box = el.getBoundingClientRect();
          const now = `${el.getAttribute("data-call-key")}@${Math.round(box.top)}`;
          const w = window;
          if (w.__ctSettleKey !== now) { w.__ctSettleKey = now; w.__ctSettleCount = 0; return false; }
          w.__ctSettleCount = (w.__ctSettleCount ?? 0) + 1;
          return w.__ctSettleCount >= 3;
        }, target$, { polling: 150, timeout: 15000 }).catch(() => {});
        await page.evaluate(() => { delete window.__ctSettleKey; delete window.__ctSettleCount; });
      } else {
        await page.evaluate(
          ([sel, i]) => document.querySelectorAll(sel)[i].scrollIntoView({ block: "center" }),
          [rowSel, target.i],
        );
      }
      const mark = consoleMark(page);
      await page.click(target$ ? `${target$} .call-text` : `${clickSel} >> nth=${target.i}`);
      // The engine answers every gesture with a position line whether or not
      // anything moved — which is exactly the case here, since these rows share
      // a tick. Waiting on a DOM change instead would time out on a correct
      // product. See journey 09's `jump` for the same reasoning.
      await waitForConsoleLine(page, POSITION_ANSWERED, { sinceIndex: mark, budgetMs: 15000 });
      // THE MARK THE CLICK WROTE, NOT A FIXED 600 ms AFTER THE ANSWER. These
      // rows share a tick, so the answer cannot be attributed by tick
      // (`lastPositionTick`), and the panes keep being written after it (the
      // Values pane takes several replies per move). Waited for: the Values
      // pane settled, then exactly one selected row and it is the clicked
      // call, held for three consecutive polls so a window re-bind cannot pass
      // for it. Bounded; on a timeout the read below is judged as it stands and
      // the assertions name what was marked.
      await waitForValuesSettled(page);
      if (target$) {
        await page.waitForFunction(([shared, key]) => {
          const sel = [...document.querySelectorAll(`${shared}.event-selected`)];
          const now = sel.length === 1 ? sel[0].getAttribute("data-call-key") : null;
          const w = window;
          if (now !== key) { w.__ctMarkCount = 0; return false; }
          w.__ctMarkCount = (w.__ctMarkCount ?? 0) + 1;
          return w.__ctMarkCount >= 3;
        }, [SHARED_ROWS, target.anchor], { polling: 150, timeout: 15000 }).catch(() => {});
        await page.evaluate(() => { delete window.__ctMarkCount; });
      }
      landings.push({ target, got: await readMarked(page) });
    }

    j.countIs(
      landings.filter((l) => l.got.curCount === 1).length,
      group.length,
      "after each click exactly one call-trace row carries the position mark",
    );
    j.countIs(
      landings.filter((l) => l.got.curAnchor === l.target.anchor).length,
      group.length,
      "the row that is marked is the row that was clicked",
      landings
        .map((l) => `${l.target.name}->${l.got.curName ?? "(none marked)"}`)
        .join(", "),
    );
    j.countIs(
      landings.filter((l) => l.got.curName === l.target.name).length,
      group.length,
      "the marked row names the function the reader chose",
    );
    j.countIs(
      new Set(landings.map((l) => l.got.curAnchor)).size,
      group.length,
      "clicking each of them marks a DIFFERENT frame, not the same one every time",
    );
    // §2.2's OWN reading, over the whole pane — and it stands where an
    // assertion that CONTRADICTED §2.2 used to.
    //
    // What stood here was "…and each of those frames states a DIFFERENT source
    // position", counted over the marked row's `data-module` and `.ctline`. It
    // was red, it was ledgered for three days, and it was never a claim this
    // spec makes. §2.2 says the opposite in as many words: "in a real recording
    // MANY FRAMES SHARE ONE COORDINATE, and several functions in several
    // different files can all resolve to a single call site." Six frames
    // resolving to one call site is the structural fact the whole section is
    // written around, not a defect — and §2.3 adds the rule directly: "A check
    // written for this document must not assert a coordinate's value. It
    // asserts a relation between two things the page reports."
    //
    // MEASURED, so the removal is not an argument from the text alone. The live
    // rows carry the location of the tick they start at, and the six that share
    // one tick therefore share one location; the static export gives the same
    // six `map.nr:36 / map.nr:11 / hash.nr:221 / hash.nr:212 / poseidon2.nr:16
    // / poseidon2.nr:68`, because it numbers a frame from the callee's first
    // step instead. Which of the two a frame's coordinate MEANS is open
    // (`session_project.projectCalltrace`, #234), and §2.3 sends that decision
    // to `Trace-Artifacts.md` rather than settling it — so an assertion that
    // needs one of the two conventions to be the right one is asserting an
    // unmade decision. It was also redundant: the assertion above already
    // establishes that six clicks mark six different FRAMES, by identity, which
    // is the thing a position was standing in for.
    //
    // Its replacement is the arm §5 prescribes for §2.2 and the second half of
    // §10.9's: "over the rows on screen, assert the multiset of frame
    // identities has no duplicate — and, separately, that the multiset of
    // coordinates DOES, so the check proves the two are different questions
    // rather than assuming it." The second half is the `atLeast(group.length,
    // 2)` above; this is the first, and it is quantified over the WHOLE pane
    // rather than over the six, so a producer that numbered one sibling twice
    // anywhere in the tree fails here — "a wrongly numbered path is a link that
    // lands in a real frame that is not the one it named, the failure mode with
    // no visible symptom" (§2.2).
    const pane = await readRows(page);
    const identities = new Set(pane.map((r) => r.anchor));
    j.countIs(
      identities.size,
      pane.length,
      "over the WHOLE pane, every row carries a frame identity no other row carries",
      `${pane.length} rows, ${identities.size} distinct anchors, ` +
        `${new Set(pane.map((r) => r.step)).size} distinct coordinates`,
    );
    j.expect(
      landings.every((l) => l.got.curModule),
      "every one of those landings names the file its frame is in",
      landings
        .map((l) => `${l.got.curModule}:${l.got.curLine} (code pane: ${l.got.srcDoc}:${l.got.srcLine})`)
        .join(", "),
    );
  } finally {
    await page.close();
  }
}
