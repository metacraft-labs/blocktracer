// "A visitor who steps sees the panes that changed change, and nothing else move."
//
// Page-Descriptions.md §7.0 (hydration turns a positioned frame into a stepping
// one — it does not turn the page over on every step) and §8 (a wait is shown
// because it is a wait, not because a repaint straddled a frame boundary).
//
// WHAT A VISITOR REPORTED
// -----------------------
// "The values panel is flickering between steps." Two mechanisms were found
// under that sentence, and neither was visible to any check in this repository.
//
// THE FIRST: ONE STEP WAS TWENTY-EIGHT REBUILDS.
// `renderPanes` is the only writer of the panes, and it is called by every
// event that could change one — the stop, the locals reply, the call-trace
// section, the event-log section. Measured against the published engine, a
// single forward step produced SEVEN such calls, each rewriting all four panes'
// `innerHTML`: 28 assignments, of which 21 wrote byte-identical markup. The
// Call Trace's 24 KB and the Event Log's 7.5 KB were destroyed and rebuilt
// seven times each to say exactly what they already said, and
// `scrollToCurrentLine` moved the source pane seven times with them. Not one
// DOM node in the Values pane survived a step.
//
// THE SECOND: THE PAGE PAINTED A FRAME IN WHICH IT CONTRADICTED ITSELF.
// `applyStop` knows the position; the values for it arrive about 13 ms later.
// A frame is 16.7 ms. So the new line, the new step and NO VALUES were painted
// together, one frame, on four steps out of five — the pane emptying to a
// sentence and refilling. That is what the visitor was looking at, and it was
// identical before the first fix, which is why this journey measures both.
//
// THE FALSE PASS THIS FILE IS WRITTEN AGAINST
// -------------------------------------------
// "The pane shows the right values after a step" is true whether the pane was
// updated or destroyed and rebuilt, and it was green throughout both defects —
// journey 11 asserts exactly that and never moved. A repaint is invisible to
// any reading taken after it has finished. So every verdict here is a reading
// taken DURING the step: which nodes survived it, which writes were redundant,
// and what the compositor actually put on screen while it was happening.
//
// THREE READINGS THIS SUITE HAD NEVER TAKEN
// -----------------------------------------
// DOM node identity, mutation counts, and per-animation-frame sampling. A new
// instrument is a new way to be wrong — a gesture that never fires goes green,
// and an observer attached to the wrong node counts zero for ever. So Arm 0
// below proves all three against the real page before a single verdict is
// taken, in the shape `run.mjs`'s Arm I established: the instrument is asked to
// report a change that this file causes on purpose, and must report it.
//
// WHY THE CHAIN CAPTURE AND NOT THE DEMO
// --------------------------------------
// Chosen, not fallen back to — six journeys in this directory once selected
// their subject with `find((t) => !t.real) ?? list[0]`, which prefers a
// synthetic fixture and could never reach its own second arm. Both lists are
// asserted non-empty below and the choice is stated: a rung-3 capture's Call
// Trace and Event Log come ENTIRELY from the engine (its export ships no
// navigation rows at all), and its Values pane changes at every position. That
// makes it the subject on which "only what changed was repainted" is hardest to
// satisfy by accident. The demo chain is journey 14's arm, for the opposite
// reason: it is where a step INTO a frame brings names that were not in scope.

import {
  visit,
  readFacts,
  consoleMark,
  waitForConsoleLine,
  LOCALS_ANSWERED,
  waitForFacts,
  waitForSharedView,
  waitForLanding,
  waitForValuesSettled,
  waitForStable,
  gestureAnswered,
  SHARED_CALLTRACE,
  SHARED_STATE,
  SHARED_VIEW_MOUNT_MS,
} from "../lib/probe.mjs";
import { transactions, landingOf } from "../lib/corpus.mjs";

export const id = "a-step-repaints-only-what-it-changed";
export const claim =
  "A visitor who steps sees the panes that changed change, and nothing else move.";
export const spec = "Page-Descriptions.md §7.0, §8 — BlockTracer";
export const assertions = 22;
export const needsEngine = true;

/** How many steps the session is walked. */
const WALK = 6;

/** The four replay panes, by the id the layout model derives from its own enum. */
const PANES = ["pane-editor", "pane-calltrace", "pane-state", "pane-eventlog"];

/**
 * Install the instrument.
 *
 * Three readings, on the elements the product actually writes. `writePane`
 * assigns to each pane's `.lm_content` panel, so that is what is observed — an observer
 * on the pane WRAPPER would still see the writes bubble up through `subtree`,
 * and would also see anything else the page did inside the wrapper, which is
 * how a mutation counter comes to measure something other than the thing it is
 * named for.
 */
const install = (page) =>
  page.evaluate((paneIds) => {
    const bodies = {};
    for (const id of paneIds) {
      const body = document.querySelector("#" + id);
      if (body) bodies[id] = body;
    }
    const hash = (s) => {
      let h = 0;
      for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
      return h;
    };

    const w = (window.__repaint = {
      bodies,
      // One record per observer DELIVERY that carried a childList mutation:
      // which pane, the markup the pane held afterwards, and how many of its
      // mutations swapped nodes out for identically serialised ones.
      // "Redundant" is decided from these rather than inside the observer, so
      // the raw readings stay raw.
      //
      // PER DELIVERY, NOT PER MUTATION. The hash is of the pane AFTER the whole
      // batch, so pushing it once per mutation gave every mutation after the
      // first the same hash as the one before it, and the verdict below read
      // them as rewrites. An `innerHTML` assignment is one mutation, so this
      // was invisible while every pane was written that way; the mounted shared
      // State view updates in place, and on Aptos one step that removes 14 rows
      // is 14 mutations in one delivery — 19 "redundant writes" across a walk
      // in which no delivery left a pane as it found it. `swaps` keeps what the
      // per-mutation reading did catch: two identical assignments in one task
      // are one delivery, and each is a mutation whose removed and added nodes
      // serialise the same.
      writes: [],
      held: {},
      frames: [],
      sampling: false,
    });

    for (const [id, body] of Object.entries(bodies)) {
      const ser = (nodes) => [...nodes].map((n) => n.outerHTML ?? n.textContent).join("");
      new MutationObserver((recs) => {
        const lists = recs.filter((r) => r.type === "childList");
        if (lists.length === 0) return;
        const swaps = lists.filter(
          (r) => r.removedNodes.length > 0 && ser(r.removedNodes) === ser(r.addedNodes),
        ).length;
        w.writes.push({ pane: id, h: hash(body.innerHTML), swaps });
      }).observe(body, { childList: true, subtree: true });
    }

    // NODE IDENTITY, and it is identity rather than a marker. A `data-` stamp
    // asks "is there a node here with my attribute on it", which a rebuild that
    // happened to copy the attribute would answer yes to. `isConnected` asks
    // whether THIS node — the object reference taken before the step — is still
    // in the document.
    w.hold = () => {
      for (const [id, body] of Object.entries(bodies)) {
        w.held[id] = [...body.querySelectorAll("*")];
      }
    };
    w.survivors = () => {
      const out = {};
      for (const [id, nodes] of Object.entries(w.held)) {
        out[id] = { held: nodes.length, alive: nodes.filter((n) => n.isConnected).length };
      }
      return out;
    };
    w.content = () => {
      const out = {};
      for (const [id, body] of Object.entries(bodies)) out[id] = hash(body.innerHTML);
      return out;
    };

    // PER-FRAME SAMPLING: what the compositor was given, not what the code
    // wrote. A repaint that is replaced before the next frame never reaches a
    // visitor's eye, and one that is not, does.
    w.startSampling = () => {
      w.sampling = true;
      const tick = () => {
        if (!w.sampling) return;
        const pane = document.querySelector("#pane-state");
        w.frames.push({
          step: document.querySelector(".dbg")?.getAttribute("data-step") ?? "",
          // Served, the pane's rows are `.strow`; live, it is the shared State
          // view, whose rows are `.value-expanded` (probe.mjs, `stateRows`).
          rows: !pane
            ? -1
            : pane.querySelector(".isonim-state")
              ? pane.querySelectorAll(".isonim-state .value-expanded").length
              : pane.querySelectorAll(".strow").length,
        });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
    return Object.keys(bodies).length;
  }, PANES);

const call = (page, fn) => page.evaluate((f) => window.__repaint[f](), fn);
const writeCount = (page) => page.evaluate(() => window.__repaint.writes.length);
const writesSince = (page, from) =>
  page.evaluate((n) => window.__repaint.writes.slice(n), from);

/**
 * The per-position frame floor the INSTRUMENT arm asserts, and the number
 * `dwell` holds still to satisfy. Hoisted to module scope because it is now two
 * facts about the same quantity: what the walk must PRODUCE and what the verdict
 * REQUIRES, and they must not be able to drift apart.
 */
const FRAMES_PER_POSITION_FLOOR = 30;

/**
 * Hold the session still until the sampler has taken `n` frames AT THE POSITION
 * IT IS AT — never a fixed sleep, for the reason `step` states below: a harness
 * that sleeps measures the machine it runs on.
 *
 * WHY THE WALK NEEDS THIS AT ALL. Every position the walk STOPS at is sampled
 * for as long as the engine takes to answer a step — hundreds of frames. The
 * first and last positions are not stopped at; they are sampled in whatever
 * slivers exist before the first step and after the last, and those slivers are
 * a property of where the position sits in the loop rather than of anything the
 * verdict is about. Measured, same tree, same commit: 0:9 1:96 2:110 3:112 4:111
 * 5:115 6:94 locally, and 0:19 1:412 2:496 3:500 4:484 5:484 6:45 on the runner.
 * The landing is an order of magnitude below its neighbours on BOTH, which is
 * why this was never load flake.
 *
 * Returns the count reached, or -1 if the floor was not met in time — which is
 * left to the INSTRUMENT assertion to report rather than thrown, because "the
 * sampler could not be made to run" is exactly that assertion's subject.
 */
async function dwell(page, n, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let have = 0;
  while (Date.now() < deadline) {
    have = await page.evaluate(() => {
      const at = document.querySelector(".dbg")?.getAttribute("data-step") ?? "";
      return window.__repaint.frames.filter((f) => f.step === at).length;
    });
    if (have >= n) return have;
    await page.waitForTimeout(100);
  }
  return -1;
}

/** Step once and wait for the position to move, then for the pane to settle. */
async function step(page) {
  // ATTRIBUTED, on a LIVE control, then the Values pane's own terminal state.
  // "`data-step` differs, then three equal reads" was satisfied by a late
  // answer to the previous move, and the three reads by the pending note
  // standing still (codetracer-pm
  // issues/2026-12-05-blocktracer-journeys-act-before-the-live-session-has-settled-one-unledgered-red-per-run.md).
  // A step that is not answered falls through to the readings, as before.
  await gestureAnswered(page, () => page.click('[data-action="step-forward"]'), {
    url: false,
    control: "step-forward",
  });
  await waitForValuesSettled(page);
  // A predicate on STABILITY and never a fixed sleep, for the reason journey 11
  // states: a harness that sleeps measures the machine it runs on. Only after
  // the answer and the values above, never instead of them.
  let seen = "";
  let stable = 0;
  const settleBy = Date.now() + 15000;
  while (Date.now() < settleBy && stable < 3) {
    await page.waitForTimeout(120);
    const f = await readFacts(page);
    const now = JSON.stringify([f.step, f.stateRows, f.stateNote]);
    stable = now === seen ? stable + 1 : 0;
    seen = now;
  }
  return readFacts(page);
}

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);
  const sessions = all.filter((t) => landingOf(t.phase) === "session" && t.hasListing);
  j.subjects(sessions, 3, "transactions whose landing is a session with rows in its Code pane");

  // TWO LISTS, EACH ASSERTED, NO `??` BETWEEN THEM. See the header for which is
  // driven here and why.
  const synthetic = sessions.filter((t) => !t.real);
  const realCaptures = sessions.filter((t) => t.real);
  j.atLeast(synthetic.length, 1, "SUBJECTS: synthetic sessions exist, so the corpus still has both kinds");
  j.atLeast(realCaptures.length, 1, "SUBJECTS: REAL-capture sessions, so this journey has its subject");

  const subject = realCaptures[0];
  j.note(`driving REAL capture ${subject.debugPath}`);

  const live = await visit(browser, site.origin, subject.debugPath, {
    settle: (f) => f.phase === "ready" && f.controlsLive > 0,
  });
  const page = live.page;
  try {
    // THE INSTRUMENT IS INSTALLED ON A SETTLED PAGE, NOT AT `ready`. CodeTracer's
    // shared views mount a moment after `ready`, the landing is painted after
    // it, and the Values pane gets more than one reply per position; any of
    // those landing inside ARM 0's windows below was counted as a write this
    // file did not cause ("counted on no other pane", "no pane was written").
    // So: both shared views mounted (no fallback — a session that never mounts
    // fails here by name, as c2f779bd), the landing painted, and the Values
    // pane on a terminal state. NOT the Event Log: on this subject it keeps its
    // served rows and stays unmounted while its tab is closed
    // (`mountSharedPanes` mounts it only once it has live rows or was served
    // none; measured: `#pane-eventlog .livemount` absent after 45 s). Then the
    // writes must have stopped — a baseline for the negative windows, taken
    // only after every precondition above holds. codetracer-pm
    // issues/2026-12-05-blocktracer-journeys-act-before-the-live-session-has-settled-one-unledgered-red-per-run.md.
    const mountedCalltrace = live.settled && (await waitForSharedView(page, SHARED_CALLTRACE));
    const mountedState = live.settled && (await waitForSharedView(page, SHARED_STATE));
    if (live.settled) {
      await waitForLanding(page);
      await waitForValuesSettled(page);
    }
    j.expect(
      live.settled && !live.timedOut && mountedCalltrace && mountedState,
      "the session went live, so the panes on screen are the bundle's to write",
      `phase=${live.facts.phase} live=${live.facts.controlsLive}; mounted within ` +
        `${SHARED_VIEW_MOUNT_MS} ms: Call Trace ${mountedCalltrace}, Values ${mountedState}`,
    );

    const found = await install(page);
    // The baseline: no pane written across four reads 250 ms apart (bounded).
    await waitForStable(page, writeCount, { samples: 4, intervalMs: 250 });
    j.note(`instrument attached to ${found} pane bodies`);
    // AND THAT NUMBER IS NOW ASSERTED, NOT MERELY PRINTED.
    //
    // It was a `j.note` and nothing else — a measurement taken and dropped,
    // which the declared-assertion count cannot see because notes are not
    // records. Arm 0 below proves the observer works, but it proves it on ONE
    // pane (`PROBE_PANE`); if the other three never attached, every verdict
    // silently ran over a quarter of the surface and verdict 2's
    // `if (!s.survivors[pane] …) continue` absorbed the rest without a word.
    //
    // `PANES` is a literal in this file, so the `want` is outside every failure
    // mode the journey judges. This is the file's own rule from its header — "a
    // new instrument is a new way to be wrong; a gesture that never fires goes
    // green" — applied to the attachment as well as to the observation.
    j.countIs(found, PANES.length, "INSTRUMENT: the observer attached to every replay pane body");

    // ── ARM 0: PROVE THE INSTRUMENT ─────────────────────────────────────────
    // Let the landing finish before anything is measured, so a write from the
    // engine's own arrival is not mistaken for one this file caused — and wait
    // for the pane to have ROWS in it rather than for a fixed interval. The
    // first draft waited 2.5 s and proved the instrument against a pane holding
    // a single element, which is a valid proof of a much weaker claim: a
    // "destroyed every node" verdict over one node is close to unfalsifiable.
    //
    // THIS POLL IS BEST-EFFORT AND NOTHING BELOW DEPENDS ON IT, which is worth
    // saying because it looks exactly like a wait that does. It has a bare
    // fall-through: at 20000ms against `LocalsDeadlineMs = 8000`
    // (`client/hydrate/live_locals.nim:87`), a session whose engine never
    // answered leaves the Values pane holding the timeout sentence and no rows,
    // this loop runs out, and execution continues silently.
    //
    // That is FINE HERE and would not be elsewhere. The four instrument
    // assertions that follow are proved on `PROBE_PANE = "pane-editor"` — the
    // source pane, which the EXPORTER draws and which holds hundreds of nodes
    // from the first byte, engine or no engine. See the paragraph below on why
    // the proof is deliberately not taken on the Values pane. So a fall-through
    // costs the proof nothing; it only makes it weaker than intended on the
    // pane it is not taken on.
    //
    // `rowsArrived` is recorded rather than asserted, so a reader of a green run
    // can see which of the two happened instead of assuming the poll succeeded.
    //
    // THE LANDING HAS AN EVENT, BUT NOT NECESSARILY AT THE LANDING — and the
    // second half of that sentence is measured, not hedged.
    //
    // `[PIPELINE] updateLocals: setting N variables` is emitted when the
    // engine's values reach the pane, and it was invisible only because this
    // layer filtered the console by severity and discarded every `log` line.
    // So the event this site was filed as lacking does exist, and it is waited
    // on below rather than slept through.
    //
    // It does NOT fire here. Measured on the built site: at the landing the
    // session sits at `rrTicks=0` with `visibleLines memo: returning empty (no
    // lines in store)` and no `updateLocals` at all — the note below reads
    // "locals answer NOT seen within 20s; values pane rows never arrived" on a
    // green run. Locals arrive once the session STEPS, which is why the walk
    // further down reaches six positions whose Values pane settles with rows.
    //
    // So this row does not simply move out of the "no observable event"
    // category. The event exists and is now used; the FALL-THROUGH is still
    // load-bearing, because at this moment there may be nothing to wait for.
    // That is why both readings are recorded and neither is asserted, and why
    // the paragraph above about the instrument proof being engine-independent
    // is what keeps this honest rather than the wait itself.
    let rowsArrived = false;
    {
      const mark = consoleMark(page);
      const localsAnswered = await waitForConsoleLine(page, LOCALS_ANSWERED, {
        sinceIndex: mark,
        budgetMs: 20000,
      });
      const rows = await waitForFacts(page, (f) => f.stateRows.length > 0, 8000);
      rowsArrived = rows.reached;
      j.note(
        `landing: locals answer ${localsAnswered ? "seen" : "NOT seen within 20s"}; ` +
          `values pane rows ${rowsArrived ? "arrived" : "never arrived"}`,
      );
    }

    // (i) The observer is on the node the product writes, and counts one write
    //     per assignment. The control rewrite is `innerHTML = innerHTML`, so
    //     the pane says exactly what it said and only its NODES change.
    //
    //     PROVED ON THE SOURCE PANE and not on the Values pane, although the
    //     Values pane is the subject. The source pane is drawn by the exporter
    //     and holds hundreds of nodes from the first byte, whereas the Values
    //     pane holds ONE — a sentence — until the engine answers. A first draft
    //     proved "a rewrite destroys every node the pane held" over a single
    //     node, which is a true statement about a claim far weaker than the one
    //     the verdict rests on, and it passed and then flaked. The verdicts
    //     below judge all four panes; the proof is taken where it can be
    //     substantive without waiting on an engine.
    const PROBE_PANE = "pane-editor";
    await call(page, "hold");
    const beforeControl = await writeCount(page);
    await page.evaluate((id) => {
      const b = window.__repaint.bodies[id];
      b.innerHTML = b.innerHTML;
    }, PROBE_PANE);
    // The observer's delivery, waited for rather than slept through (bounded;
    // on timeout the count below names it).
    await page
      .waitForFunction((n) => window.__repaint.writes.length > n, beforeControl, {
        timeout: 2000,
        polling: 20,
      })
      .catch(() => {});
    const controlWrites = await writesSince(page, beforeControl);
    j.countIs(
      controlWrites.filter((x) => x.pane === PROBE_PANE).length,
      1,
      "INSTRUMENT: a rewrite of one pane is counted once, on that pane",
    );
    j.countIs(
      controlWrites.filter((x) => x.pane !== PROBE_PANE).length,
      0,
      "INSTRUMENT: the same rewrite is counted on no other pane",
    );

    // (ii) A rewrite destroys the nodes the pane held. Without this, "the nodes
    //      survived" would be a reading that is true of a rebuilt pane too, and
    //      the verdict below would be satisfied by the defect.
    const afterControl = await call(page, "survivors");
    j.atLeast(
      afterControl[PROBE_PANE].held,
      20,
      `INSTRUMENT CONTROL: the pane held a substantial number of nodes for the rewrite to destroy`,
    );
    j.countIs(
      afterControl[PROBE_PANE].alive,
      0,
      "INSTRUMENT: a rewrite destroys every node the pane was holding",
    );

    // (iii) …and nodes DO survive when the pane is not rewritten. Both
    //       directions, or "alive === held" below would be a reading that
    //       cannot fail.
    await call(page, "hold");
    const beforeQuiet = await writeCount(page);
    await page.waitForTimeout(700);
    const quiet = await call(page, "survivors");
    j.countIs(
      (await writeCount(page)) - beforeQuiet,
      0,
      "INSTRUMENT CONTROL: no pane was written during the quiet window",
    );
    j.countIs(
      quiet[PROBE_PANE].alive,
      quiet[PROBE_PANE].held,
      "INSTRUMENT: every node survives a window in which the pane is not rewritten",
    );

    // ── THE WALK ────────────────────────────────────────────────────────────
    await call(page, "startSampling");
    // THE LANDING IS SAMPLED BEFORE IT IS READ, and this is the fix to the
    // instrument rather than to the verdict. The blink verdict ranges over every
    // position in `settledRowsAt`; the landing is in it whenever the landing
    // carries values, and on this corpus it does. Without a dwell it was the one
    // member of that set the floor could never be met for — not because the
    // sampler was starved but because nothing had asked it to stay.
    const landingFrames = await dwell(page, FRAMES_PER_POSITION_FLOOR * 2);
    const walkFrom = await writeCount(page);
    const readings = [await readFacts(page)];
    const perStep = [];
    for (let i = 0; i < WALK; i++) {
      const before = await call(page, "content");
      await call(page, "hold");
      const facts = await step(page);
      perStep.push({
        before,
        after: await call(page, "content"),
        survivors: await call(page, "survivors"),
        step: facts.step,
      });
      readings.push(facts);
    }
    // …AND SO IS THE POSITION THE WALK ENDS ON, for the same structural reason
    // at the other end: nothing follows the last step, so the last position is
    // sampled only for as long as the two reads after the loop take. It cleared
    // the floor by 15 frames on the runner (45 against 30), which is a margin
    // that decides a verdict by scheduling.
    const finalFrames = await dwell(page, FRAMES_PER_POSITION_FLOOR * 2);
    const walkWrites = await writesSince(page, walkFrom);
    const frames = await page.evaluate(() => {
      window.__repaint.sampling = false;
      return window.__repaint.frames;
    });

    const positions = new Set(readings.map((r) => r.step));
    j.atLeast(
      positions.size,
      3,
      `CONTROL: the walk moved the session through distinct positions (${[...positions].join(" → ")})`,
    );
    j.atLeast(
      walkWrites.length,
      WALK,
      `CONTROL: the panes were written during the walk, so "no redundant write" is a measurement`,
    );

    // ── VERDICT 1: NOTHING IS REWRITTEN WITH WHAT IT ALREADY SAYS ───────────
    // The defect in its own units. This is the assertion the 21-of-28 finding
    // reduces to, and it is exact rather than a bound: a write that produces
    // markup identical to the markup already on screen is work with no product
    // meaning and a teardown with a visible cost.
    const lastSeen = {};
    const redundant = [];
    for (const wr of walkWrites) {
      if (lastSeen[wr.pane] === wr.h || wr.swaps > 0) redundant.push(wr);
      lastSeen[wr.pane] = wr.h;
    }
    j.countIs(
      redundant.length,
      0,
      `no pane write rewrote the markup the pane already held (${walkWrites.length} writes over ${WALK} steps)`,
    );

    // ── VERDICT 2: A PANE THAT DID NOT CHANGE KEEPS ITS NODES ───────────────
    // The discriminating reading. "The pane shows the right thing afterwards"
    // is true of a rebuild; "the nodes are the same objects" is not.
    let unchangedPaneSteps = 0;
    const rebuiltAnyway = [];
    for (const s of perStep) {
      for (const pane of PANES) {
        if (s.before[pane] !== s.after[pane]) continue;
        if (!s.survivors[pane] || s.survivors[pane].held === 0) continue;
        unchangedPaneSteps++;
        if (s.survivors[pane].alive !== s.survivors[pane].held) {
          rebuiltAnyway.push(`${pane}@${s.step}:${s.survivors[pane].alive}/${s.survivors[pane].held}`);
        }
      }
    }
    j.atLeast(
      unchangedPaneSteps,
      1,
      "CONTROL: the walk included panes whose content was the same after the step as before it",
    );
    j.countIs(
      rebuiltAnyway.length,
      0,
      `a pane whose content did not change kept every one of its nodes across the step` +
        (rebuiltAnyway.length ? ` — ${rebuiltAnyway.join(", ")}` : ""),
    );

    // ── VERDICT 3: THE VALUES PANE DOES NOT TAKE BACK WHAT IT HAS SHOWN ─────
    // `noteFor` used to key off "is a request outstanding" rather than "do I
    // hold this position's values", and `StateVM` issues more than one
    // `ct/load-locals` per move — so the pane went values → sentence → values
    // at ONE position, within a single step. A reading taken after the step
    // cannot see it; a per-write reading can.
    const stateWrites = walkWrites.filter((wr) => wr.pane === "pane-state");
    const regressions = [];
    {
      // Replay the per-frame sample rather than the write log: what matters is
      // whether a position that HAD its rows on screen was ever shown without
      // them afterwards, and the frames are where "on screen" is knowable.
      const seenRowsAt = new Set();
      for (const f of frames) {
        if (f.rows > 0) seenRowsAt.add(f.step);
        else if (seenRowsAt.has(f.step)) regressions.push(f.step);
      }
    }
    j.atLeast(
      stateWrites.length,
      1,
      "CONTROL: the Values pane was written during the walk",
    );
    j.countIs(
      regressions.length,
      0,
      "no position had the Values pane's rows taken away again after showing them",
    );

    // ── VERDICT 4: NO FRAME IS PAINTED IN WHICH THE PAGE CONTRADICTS ITSELF ─
    // The visitor's own reading, and the one that names the reported symptom.
    // A position whose settled pane HAS values must never have been painted
    // without them: that frame is the page saying "you are at step N" and "step
    // N has no values" at once, and it is the blink.
    //
    // Note what is NOT named here. Not the sentence, not a class, not a
    // duration — the expectation is a relation between two things this page
    // reported about the same position: what it settled on, and what it painted
    // on the way there.
    const settledRowsAt = new Map();
    for (const r of readings) if (r.stateRows.length > 0) settledRowsAt.set(r.step, r.stateRows.length);
    const sampledAt = new Set(frames.map((f) => f.step));
    const missing = [...positions].filter((p) => !sampledAt.has(p));
    j.countIs(
      missing.length,
      0,
      `INSTRUMENT: the frame sampler saw every position the walk visited (${frames.length} frames)`,
    );

    // ── THE SAMPLER'S DENSITY, WHICH IS WHAT THE BLINK CLAIM RESTS ON ─────
    //
    // THE ASSERTION ABOVE IS A PRESENCE CHECK AND IT WAS THE ONLY THING BACKING
    // THE VERDICT BELOW. It asks whether every position was sampled at least
    // ONCE. A sampler that fired seven times over the whole walk — once per
    // position — passes it, finds no blink, and hands back
    // `countIs(0, 0)`: a clean green that means "the sampler barely ran".
    //
    // The window this journey is looking for is about 13 ms wide against a
    // 16.7 ms frame. Catching it is a matter of sampling DENSITY, not of
    // sampling at all, and `requestAnimationFrame` is exactly the clock that
    // stops being dense when the machine is busy — which is the state this
    // suite runs its own selftest in, four shards two at a time in two
    // worktrees.
    //
    // `FL2/the-panes-move-before-the-values-arrive` SURVIVED one complete pass
    // and was KILLED in another, on the same tree.
    //
    // IT IS NOT RANDOMNESS. IT IS THE MACHINE, AND IT IS REPRODUCIBLE ON EACH
    // SIDE. Measured on this tree with the defect in place:
    //
    //   load average 128    blinks 3,4,4,4,5,5,6,6   KILLED 8 of 8
    //   load average 7–19   blinks 0,1,0,0,0         SURVIVED 4 of 5
    //
    // The blink is the gap between "the position is known" and "the values have
    // arrived" — about 13 ms against a 16.7 ms frame. On a loaded machine the
    // engine lags, the gap widens past a frame, and the contradiction is
    // composited and trivially caught. On an idle one the reply is back before
    // the next frame and nothing is ever painted. **THE FASTER THE MACHINE, THE
    // LESS OBSERVABLE THE DEFECT** — which is also true of the defect itself, and
    // is why the visitor who reported the flicker could see it and a developer
    // on a fast laptop could not.
    //
    // The load in question was not the suite's: 96 orphaned busy-loop processes,
    // leaked by two unrelated agents' load experiments, held this machine at
    // load 128–175 for hours. The original pass that produced FL2's split
    // verdict ran inside that. Two runs, two environments, one tree.
    //
    // SAMPLING HARDER DOES NOT FIX IT, and the floor below is not claimed to:
    // those idle runs sampled 84–172 frames per position, far above it. The
    // sampler was wide awake and there was nothing on screen to see.
    //
    // WHAT WAS TRIED AND DOES NOT WORK, so it is not tried again: holding the
    // engine's `ct/load-locals` replies back by 220 ms to make the window last
    // longer than a frame. It makes the MUTATED tree blink at all six positions,
    // 3 of 3 — and it makes the UNMUTATED tree blink at all six positions too,
    // 3 of 3. An instrument that reddens a correct tree is not an instrument.
    //
    // THAT RESULT NOW HAS A CAUSE, AND IT IS THE FIRST OF THE TWO THIS NOTE
    // OFFERED: the guard does not cover every paint path.
    //
    // `renderAfterMove` is, by its own doc comment, "the ONLY paint in this file
    // that is held at all", and `settlingPosition` is consulted nowhere else.
    // But `hydrate.nim` installs THREE immediate repaint callbacks:
    //
    //     h.session.locals.onApplied      = ... h.render()
    //     h.session.navigation.onApplied  = ... h.render()
    //     h.session.flowWindow.onApplied  = ... h.render()
    //
    // The first is harmless — by the time locals land, the values ARE the
    // values. The other two are not. The Call Trace / Event Log sections and
    // the flow window arrive on their OWN round trips, which do not wait on the
    // locals round trip, so either can land while a move is still settling and
    // call `render` — an immediate, synchronous, ungated paint of the new
    // position with the Values pane still empty. That is the contradiction this
    // verdict forbids, produced by a tree with no mutation in it.
    //
    // It is also exactly why delaying locals reddens the correct tree: the delay
    // does not slow the navigation and flow replies, so it GUARANTEES they win
    // the race and paint first. The instrument was reporting a real defect and
    // was blamed for it.
    //
    // The obvious repair is the one this file's product-side comment records as
    // already tried and reverted — "the first version deferred EVERY paint", and
    // two unrelated journeys went red because a call-trace section arriving is
    // not a move. The narrower form that comment leaves room for is to defer
    // those two paints ONLY while `settlingPosition()` is true, which is the
    // condition that distinguishes "a fact arrived" from "a fact arrived in the
    // middle of a move". NOT MADE HERE: it is a product change whose blast
    // radius is every journey that reads a pane, and it wants its own run.
    //
    // What this means for the verdict below: FL2's kills have never been the
    // assertion catching the mutation, they have been the machine losing a race
    // the product usually wins. The guard is a race, not a guarantee, on any
    // tree — which is the same shape as the arm found tonight to have been
    // "killed" for its whole life by a race rather than by its assertion.
    //
    // So what the floor below DOES close is a different and real hole found on
    // the way: nothing asserted the sampler's duty cycle, so a run whose clock
    // was starved reported the same green as a run in which the defect was
    // absent. A verdict that cannot tell "I looked and it was not there" from
    // "I barely looked" is not a measurement either.
    //
    // So the floor is asserted, per position, and it is deliberately far below
    // the ~160 frames/position a healthy run produces: the claim is not that
    // the machine was fast, it is that the sampler was awake often enough for
    // its silence to mean something. A starved run now REDDENS HERE, naming the
    // instrument, instead of passing quietly below.
    // SCOPED TO THE POSITIONS THE BLINK CLAIM RANGES OVER — every one of them,
    // which it now is. THE PARAGRAPH THAT STOOD HERE WAS WRONG, and it was wrong
    // in the direction that cost a mainline red. It read: the landing "carries no
    // values, so it is not in `settledRowsAt` and no blink at it could ever be
    // counted", and concluded that holding it to this floor would be a false RED
    // for a position the verdict does not look at. The premise is false on this
    // corpus. The landing DOES settle with values — the note below counts seven
    // such positions and the landing is one — so it is in `settledRowsAt`, the
    // blink verdict DOES range over it, and it was being held to a floor its
    // sampling window could not meet. Excluding it, which is what that paragraph
    // argues for, would have left a position inside the verdict and outside the
    // instrument that certifies the verdict: the exact vacuity this arm exists to
    // refuse, one level up. So the WALK was fixed instead — `dwell` gives the
    // landing and the final position a sampling window of their own — and the
    // floor is left applying to every position the blink claim ranges over.
    const perPosition = new Map([...settledRowsAt.keys()].map((p) => [p, 0]));
    for (const f of frames) if (perPosition.has(f.step)) perPosition.set(f.step, perPosition.get(f.step) + 1);
    const starved = [...perPosition].filter(([, n]) => n < FRAMES_PER_POSITION_FLOOR);
    j.note(
      `frames per position: ` +
        [...perPosition].map(([p, n]) => `${p}:${n}`).join(" ") +
        ` (floor ${FRAMES_PER_POSITION_FLOOR}` +
        `; dwell landing=${landingFrames === -1 ? "TIMED OUT" : landingFrames}` +
        ` final=${finalFrames === -1 ? "TIMED OUT" : finalFrames})`,
    );
    j.countIs(
      starved.length,
      0,
      `INSTRUMENT: the frame sampler stayed awake at every position, so an absence of blinks is a reading`,
    );

    const blinks = frames.filter((f) => settledRowsAt.has(f.step) && f.rows === 0);
    j.atLeast(
      settledRowsAt.size,
      1,
      "CONTROL: the walk reached positions whose Values pane settled with rows on screen",
    );
    // WHICH positions blinked, not just how many frames did. This arm's verdict
    // is stochastic in a way the count alone hides: measured over eight runs on
    // five different engine builds, with the defect in place, the blink count
    // came back 3, 4, 4, 4, 5, 5, 6 and 6 out of the same six eligible
    // positions. It never reached zero and the arm killed every time — but a
    // reader comparing two transcripts saw only two different numbers and no way
    // to tell whether a different SET of positions was involved. The set is the
    // thing that would say whether some position never blinks, which is what a
    // zero would have to be made of.
    const blinkAt = [...new Set(blinks.map((f) => f.step))];
    j.note(
      `blinks at position(s) ${blinkAt.join(",") || "none"} of the ${settledRowsAt.size}` +
        ` that settled with values (${blinks.length} frames of ${frames.length})`,
    );
    j.countIs(
      blinks.length,
      0,
      `no painted frame showed an empty Values pane at a position that has values` +
        ` (${frames.length} frames sampled across ${settledRowsAt.size} such positions)`,
    );
  } finally {
    await page.close();
  }
}
