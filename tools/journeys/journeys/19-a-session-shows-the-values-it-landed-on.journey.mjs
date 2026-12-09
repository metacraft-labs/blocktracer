// "A visitor who opens a transaction sees the values at the position it opened
//  at — without stepping."
//
// Page-Descriptions.md §7.0 (hydration replaces the served frame with a live
// one) and §8 (no indeterminate wait).
//
// THE REPORT THIS FILE IS WRITTEN FROM
// ------------------------------------
// "I clicked on a transaction … I still got bytecode listing and no working
// call trace and values panels." Measured against `blocktracer-dev.pages.dev`
// on the transaction named: the Call Trace filled with three frames at 1.2s
// and the Values pane never filled at all. It sat on "Reading the values at
// this position…" for as long as the tab was open, and one click of Step
// forward filled it with five rows. The values were in the container the whole
// time; nothing ever asked for them. `ct/load-locals` requests reaching the
// engine at the landing position: ZERO.
//
// WHY EVERY EXISTING VALUES JOURNEY WAS GREEN THROUGH IT
// -----------------------------------------------------
// Journey 11 takes a landing reading. Its honesty verdict is that every reading
// is "either values or a sentence saying why there are none" — and "Reading the
// values at this position…" IS a sentence, so a pane that never stops saying it
// satisfies the check written to catch a pane that says nothing. Every other
// arm of 11, 16 and 18 STEPS first, and stepping is the thing that repairs the
// defect. A suite can walk fifteen positions of a session and never judge the
// one a visitor actually arrives at.
//
// THE VERDICT IS A ROUND TRIP, NOT A ROW COUNT
// --------------------------------------------
// "The pane has rows at landing" is the obvious assertion and it is the wrong
// one: a frame with no locals is a TRUE empty Values pane, and a journey that
// demanded rows would fail on a correct product the first time a recording
// landed on one. So the claim is stated as a relation between two readings of
// ONE page at ONE coordinate — read the landing, step away, step back, read
// again. The second reading is taken after a motion, which is the path the
// product was already known to serve correctly, so the pair answers the only
// question that matters: does arriving show what returning shows?
//
//   before the fix   landing "" rows / "Reading the values at this position…"
//                    returned 5 rows          -> DISAGREE, red
//   after the fix    landing  5 rows
//                    returned 5 rows          -> agree, green
//   a frame that genuinely has no locals
//                    landing  0 rows / "The engine reports no values at this
//                    returned 0 rows /  position."   -> agree, green
//
// It cannot pass vacuously on an empty pane — an all-empty corpus is caught by
// the counted non-vacuity control below, which requires at least one subject
// whose returned reading has rows in it, so the equality is being asserted over
// something.
//
// NOTHING BELOW NAMES A TRANSACTION, A CHAIN, A FILE, A STEP OR A VALUE.
// Rule 4. The subjects are the sessions that carry a container, ranked by the
// length of their recording and capped, because hydrating one costs a worker
// and an 18 MB wasm.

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
  SHARED_CALLTRACE,
  SHARED_VIEW_MOUNT_MS,
} from "../lib/probe.mjs";
import { transactions } from "../lib/corpus.mjs";

export const id = "a-session-shows-the-values-it-landed-on";
export const claim =
  "A visitor who opens a transaction sees the values at the position it opened at, without stepping — the same values returning to that position shows.";
export const spec = "Page-Descriptions.md §7.0, §8 — BlockTracer";
export const assertions = 10;
export const needsEngine = true;

/**
 * The sentence the pane shows between a move and its answer.
 *
 * `live_locals.ReadingNote`. Spelled here so that a rename upstream shows up as
 * this journey failing to recognise the state it forbids, rather than as a
 * silent green — and it is the ONE state forbidden as a resting place, because
 * it is the only one that promises an arrival. Every other sentence the pane
 * can show is terminal and truthful.
 */
const READING_NOTE = "Reading the values at this position…";
// `live_locals.TimedOutNote`, verbatim. A pane carrying it is not reporting
// what the recording holds at this coordinate — it is reporting that the
// engine did not answer within `LocalsDeadlineMs` ON THIS MACHINE. See the
// skip beside `landing` for why that cannot be one side of this equality.
const TIMED_OUT_NOTE =
  "The replay engine did not answer with values for this position.";

/**
 * The prefix `live_locals` puts on an ENGINE refusal.
 *
 * `live_locals.RefusedNotePrefix`. A session the engine would not serve is not
 * a subject for a claim about the product: the pane is doing exactly the right
 * thing with the answer it was given, and counting it as a defect here would
 * report an engine fault in the product's vocabulary — which is the mistake
 * `run.mjs`'s Arm II exists one level up to refuse. Refusals are counted,
 * named, and excluded, and the count of what SURVIVES that exclusion is itself
 * a subject assertion, so an engine that refuses everything fails this journey
 * BY NAME rather than emptying it into a green.
 */
const REFUSED_PREFIX = "The replay engine did not answer with values here:";

/**
 * How many sessions of EACH KIND are hydrated. A budget, never the claim.
 *
 * Per kind, and not a single cap over the whole corpus, for the reason
 * `corpus.mjs` gives about `check-coverage.mjs`: ranked by recording length, a
 * single cap of four took four demo recordings and judged no chain capture at
 * all — on a journey written from a report about a chain transaction. The two
 * kinds are separated by the product's own `data-provenance` marker rather than
 * by a chain name.
 */
const CAP_PER_KIND = 2;

/** One reading of both panes, as a visitor could read them. */
const READ = () => {
  const shown = (e) =>
    !!e && typeof e.checkVisibility === "function"
      ? e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      : false;
  const all = (s) => [...document.querySelectorAll(s)];
  // The call-ORDER view only. The aggregate view is a `:target` alternate whose
  // rows are functions rather than frames, and counting the class alone would
  // count one pane's rows twice in two different meanings (journey 14).
  //
  // ONCE LIVE, THE ROWS ARE THE SHARED VIEWS' (Shared-DOM-Front-Ends Q6,
  // `hydrate.mountSharedPanes`): call-trace rows `.calltrace-call-line` naming
  // the function in `data-function`, value rows `.value-expanded` with
  // `.value-name` / `.value-expanded-text` / `.value-type`. The pane's sentence
  // is then BlockTracer's caption above the view (`.livecap .stcap`, where
  // "Reading the values at this position…" is written), or the view's own
  // empty state when it is VISIBLE — the view keeps that overlay in the DOM,
  // hidden, while it has rows.
  const sharedCt = document.querySelector(".isonim-calltrace");
  const sharedSt = document.querySelector("#pane-state .isonim-state");
  const ct = sharedCt
    ? all(".isonim-calltrace .calltrace-call-line").filter(shown)
    : all(".ctview.def .ctrow").filter(shown);
  const st = sharedSt
    ? all("#pane-state .isonim-state .value-expanded").filter(shown)
    : all("#pane-state .strow").filter(shown);
  const caption = document.querySelector("#pane-state .livecap .stcap")?.textContent?.trim() ?? "";
  const overlay = all("#pane-state .empty-overlay").find(shown)?.textContent?.trim() ?? "";
  return {
    step: document.querySelector(".dbg")?.getAttribute("data-step") ?? null,
    calltraceRows: ct.length,
    calltraceNames: ct.map((r) =>
      sharedCt ? r.getAttribute("data-function") ?? "" : r.querySelector(".ctname")?.textContent ?? ""),
    valueRows: st.length,
    valueCells: st.map((r) => sharedSt
      ? {
          name: r.querySelector(".value-name")?.textContent?.trim() ?? "",
          value: r.querySelector(".value-expanded-text")?.textContent?.trim() ?? "",
          type: r.querySelector(".value-type")?.textContent?.trim() ?? "",
        }
      : {
          name: r.querySelector(".stname")?.textContent?.trim() ?? "",
          value: r.querySelector(".stval")?.textContent?.trim() ?? "",
          type: r.querySelector(".sttype")?.textContent?.trim() ?? "",
        }),
    note: sharedSt ? (caption || (st.length === 0 ? overlay : "")) : overlay,
  };
};

/**
 * The pane's content as one comparable string.
 *
 * The RENDERED text and the note, and nothing else. A class change elsewhere —
 * the changed/appeared marks a motion legitimately adds — must not present as
 * "the engine supplied different values", which is the comparison this journey
 * would otherwise be making instead of the one it means.
 */
const content = (r) =>
  `${r.valueRows} rows [${r.valueCells.map((c) => `${c.name}=${c.value}:${c.type}`).join(" | ")}] note=${JSON.stringify(r.note)}`;

/**
 * Read once the panes have stopped changing.
 *
 * For STABILITY, not for a particular sentence: waiting on a string would be
 * asserting the product's copy from inside the timing loop, and would hang the
 * day the copy changed. The defect this file is written against produces a
 * PERFECTLY STABLE reading — the Reading note never goes away — so settling is
 * not the verdict and must not be mistaken for one. It only guarantees that the
 * two readings compared below are each a whole state rather than a pane caught
 * mid-update.
 */
async function settled(page, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = await page.evaluate(READ);
  let seen = JSON.stringify(last);
  let stable = 0;
  while (Date.now() < deadline && stable < 3) {
    await page.waitForTimeout(200);
    last = await page.evaluate(READ);
    const now = JSON.stringify(last);
    stable = now === seen ? stable + 1 : 0;
    seen = now;
  }
  return last;
}

/**
 * Settled, AND PAST THE PRODUCT'S OWN DEADLINE IF IT IS STILL READING.
 *
 * `settled` returns after three unchanged samples — 600ms — and the comment
 * above says why that is right for comparing two whole states. It is NOT right
 * for the one assertion that calls a session STUCK, because "Reading…" is
 * perfectly stable while it is still legitimately pending:
 * `live_locals.LocalsDeadlineMs` is 8000, and until it fires the pane is
 * supposed to say exactly that.
 *
 * So the stuck assertion was reading at ~800ms and calling a transient state
 * permanent. It claimed a property of the END of the wait and measured the
 * start of it. That is the same shape as a check that passes by winning a
 * race, pointed the other way — this one FAILED by losing one.
 *
 * Waiting past the deadline is what makes the claim and the measurement the
 * same sentence: after it, a pane still saying "Reading…" is a pane that
 * ignored its own deadline, which is the defect worth failing on.
 */
async function settledOrDeadlinePassed(page, readingNote, graceMs = 4000) {
  const first = await settled(page);
  if (first.note !== readingNote) return first;
  // 8000 is the product's constant; the grace covers scheduler slop on a
  // loaded runner. Re-settling after it distinguishes "still pending" from
  // "pending forever".
  //
  // POLLED, NOT SLEPT. The wait's job is only that a pane STILL reading is
  // read after the deadline; a pane that leaves the sentence earlier has
  // answered, and its answer is what is then settled and read. So the poll
  // ends as soon as the note is no longer the reading note, and a pane that
  // keeps it is still read only once the whole 8000 + grace has passed.
  const deadline = Date.now() + 8000 + graceMs;
  while (Date.now() < deadline) {
    if ((await page.evaluate(READ)).note !== readingNote) break;
    await page.waitForTimeout(200);
  }
  return settled(page);
}

/**
 * Click a control and wait for the engine to report the stop it caused.
 *
 * A SELECTOR AND NOT AN `ElementHandle`, which is what broke this journey as an
 * instrument. `page.$` resolves the node once and returns a handle to THAT node;
 * the debugger re-renders its control strip on every engine stop, so between the
 * resolve and the click the node the handle names has been replaced and
 * Playwright throws `Element is not attached to the DOM`. That threw out of
 * `run()` and took the seven assertions below the loop with it: the journey
 * declared nine and made two, which reports nothing about the seven rather than
 * reporting them red. `page.click` re-resolves the selector on each retry, so a
 * re-render is waited through instead of raced — and it is what the nine other
 * journeys driving this same control already do.
 *
 * A FAILED CLICK IS STILL A FINDING, not a swallow. It returns `moved: false`,
 * which is the same answer the pre-existing "the control is not available" path
 * gives, and that answer is already GATED: `judged`/`comparable` both carry a
 * `j.subjects(…, 1, …)` floor, so a run in which no session could be moved fails
 * by name. The reason is threaded back to the caller so it reaches the journal
 * rather than disappearing into an empty set.
 */
/**
 * The console index just past the first position line at or after `from` that
 * names `tick` — the attributed answer — so the Values reply is looked for
 * after it, not taken from the previous position.
 */
function positionLineIndex(page, from, tick) {
  const buf = page.__ctConsole;
  for (let i = from; i < buf.length; i += 1) {
    if (POSITION_ANSWERED(buf[i].text) && tickOf(buf[i].text) === tick) return i + 1;
  }
  return from;
}

async function gesture(page, action) {
  const before = await page.evaluate(READ);
  const sel = `[data-action="${action}"]:not(.off)`;
  // `$` for PRESENCE only — "is this control offered at this stop?" is a
  // question about now, and an absent control must answer immediately rather
  // than being waited for. The handle is deliberately not kept.
  if ((await page.$(sel)) === null)
    return { moved: false, reading: before, why: `no enabled ${action} control` };
  //
  // THE ANSWER IS ATTRIBUTED, and then the Values reply after it (codetracer-pm
  // issues/2026-12-05-blocktracer-journeys-act-before-the-live-session-has-settled-one-unledgered-red-per-run.md).
  // "`data-step` differs" was satisfied by the first render of the stop, while
  // the Values pane still held the previous position's rows or its pending
  // sentence; `gestureAnswered` waits for the control to be live and accepts
  // only a position line naming a different tick, and the pane is then
  // waited for through its own `updateLocals` and its own terminal state. A
  // gesture not answered within 25 s falls through: `returned` is then judged
  // on whether the step is the landing's, as before.
  let clickError = null;
  const mark = consoleMark(page);
  const { tick } = await gestureAnswered(
    page,
    () =>
      page.click(sel, { timeout: 15000 }).catch((e) => {
        clickError = e;
      }),
    { budgetMs: 25000, url: false, control: action },
  );
  if (clickError !== null) {
    return {
      moved: false,
      reading: before,
      why: `${action} never became clickable: ${String(clickError).split("\n")[0]}`,
    };
  }
  if (tick !== null) {
    await waitForConsoleLine(page, LOCALS_ANSWERED, {
      sinceIndex: positionLineIndex(page, mark, tick),
      budgetMs: 15000,
    });
    await waitForValuesSettled(page);
  }
  // SETTLED THE SAME WAY THE LANDING WAS, and this asymmetry is what made the
  // comparison wrong rather than the product.
  //
  // The landing read goes through `settledOrDeadlinePassed`; this one used
  // bare `settled`, which returns after three unchanged samples. "Reading the
  // values at this position…" is perfectly stable while it is legitimately
  // pending — the exact trap the comment above `settledOrDeadlinePassed`
  // describes — so the return read caught a pane mid-load and the journey
  // compared a LOADED state against a LOADING one:
  //
  //     landing  5 rows [contextId=1 | contractAddress=0x28406d… | daGas=128
  //                      | l2Gas=610827 | opcode=39]  note=""
  //     returned 0 rows []  note="Reading the values at this position…"
  //
  // which is not a disagreement about what the pane says at that coordinate.
  // It is one reading taken before the pane had finished saying anything.
  //
  // The guard existed and was applied to one side of an equality. Both sides
  // now wait the same way, which is the only way "says what it says on
  // returning to it" is a claim about the product at all.
  return { moved: true, reading: await settledOrDeadlinePassed(page, READING_NOTE) };
}

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);

  // Ranked by the length of the recording so that the cap takes the sessions
  // with the most to say, and never by name. Taken per KIND — see CAP_PER_KIND.
  const longest = (xs) => xs.sort((a, b) => b.totalSteps - a.totalSteps).slice(0, CAP_PER_KIND);
  const withContainer = all.filter((t) => t.hasContainer);
  const candidates = [
    ...longest(withContainer.filter((t) => t.real)),
    ...longest(withContainer.filter((t) => !t.real)),
  ];
  j.subjects(candidates, 1, "sessions that carry a container to replay");

  const seen = [];
  const mounts = [];
  for (const t of candidates) {
    // `phase === "ready"` is published by `goLive`, which renders the CONTROLS
    // and deliberately not the panes — so this settles the arrival and the
    // reading below settles the panes. Two waits, because they are two facts.
    const v = await visit(browser, site.origin, t.debugPath, {
      settle: (f) => f.phase === "ready",
    });
    try {
      if (!v.settled) {
        j.note(`SKIPPED (never went live): ${t.debugPath} — ${v.facts.engineNotice || "no notice"}`);
        continue;
      }
      // THE LIVE PANES, MOUNTED, AT THE ANSWERED LANDING. `READ` falls back to
      // the served `.strow` and `.ctview.def .ctrow` rows until the shared
      // views mount, which is after `ready`; a landing read in that gap is the
      // exporter's pane compared with a live one on the way back (codetracer-pm
      // issues/2026-12-05-blocktracer-journeys-act-before-the-live-session-has-settled-one-unledgered-red-per-run.md).
      // No fallback: a session whose views never mount keeps its place and is
      // named by the mount CONTROL below.
      const stateMounted = await waitForSharedView(v.page, SHARED_STATE, SHARED_VIEW_MOUNT_MS);
      const traceMounted = await waitForSharedView(v.page, SHARED_CALLTRACE, SHARED_VIEW_MOUNT_MS);
      const mounted = stateMounted && traceMounted;
      if (mounted) {
        await waitForLanding(v.page);
        // THE LANDING'S VALUES REPLY, as the gesture path waits for its own:
        // the pane receives more than one reply per position, and a reading
        // taken at the first can catch it back on "Reading the values…".
        // Bounded; a reply that never comes is what the deadline read below
        // is for.
        await waitForConsoleLine(v.page, LOCALS_ANSWERED, { sinceIndex: 0, budgetMs: 15000 });
        await waitForValuesSettled(v.page);
      } else
        j.note(
          `${t.debugPath}: ${[!stateMounted && SHARED_STATE, !traceMounted && SHARED_CALLTRACE]
            .filter(Boolean)
            .join(" and ")} never mounted`,
        );
      mounts.push({ t, mounted });
      const landing = await settledOrDeadlinePassed(v.page, READING_NOTE);

      // A DEADLINE IS NOT A READING OF THIS COORDINATE, so it is not compared
      // with one.
      //
      // The claim is that the pane says the SAME THING at a coordinate the
      // session leaves and returns to. `TimedOutNote` is not something the
      // pane says about the coordinate; it is what the product writes when the
      // engine did not answer inside its own 8s budget, and `settledOrDeadline
      // Passed` has already waited that budget plus a grace. Compare it with a
      // later successful reading and the verdict is about how loaded the
      // machine was between the two.
      //
      // MEASURED on run 39352321787, where this journey went red having been
      // green on the run before it with the same bytes:
      // `aztec-testnet-frames/0x00689495…` landed with 0 rows and this note,
      // then answered 5 rows on the way back, and the equality reported them
      // as disagreeing. Eight browser-driving jobs were on a seven-runner pool.
      //
      // Skipped with a reason rather than counted as agreeing, which is what
      // this journey already does for a session it cannot move. Both floors
      // below are `j.subjects(…, 1, …)`, so a run in which EVERY landing timed
      // out fails by name instead of passing over an empty set.
      if (landing.note === TIMED_OUT_NOTE) {
        j.note(
          `SKIPPED (the engine did not answer within its deadline at the landing): ` +
            `${t.debugPath} — ${landing.calltraceRows} frames on screen, so the session ` +
            `is live; it is the VALUES at this coordinate that never arrived`,
        );
        continue;
      }

      // AWAY AND BACK. The second reading is of the SAME coordinate, reached by
      // the path the product was already known to serve — a motion. If the
      // session cannot be moved and returned, it is not a subject for the
      // comparison and says so rather than being counted as agreeing.
      const away = await gesture(v.page, "step-forward");
      const back = away.moved
        ? await gesture(v.page, "step-backward")
        : { moved: false, why: `never left: ${away.why}` };
      const returned =
        back.moved && back.reading.step === landing.step ? back.reading : null;

      seen.push({ t, landing, returned });
      // WHY IT WAS NOT REACHED, and not merely THAT it was not. A session that
      // drops out of `comparable` shrinks the set the equality is taken over,
      // and the `j.subjects` floor tells you the set went empty but not what
      // emptied it. The reason a gesture gave is the only record of that.
      const notReached =
        !back.moved
          ? `not reached — ${back.why}`
          : back.reading.step !== landing.step
            ? `not reached — returned to step ${back.reading.step}, landed at ${landing.step}`
            : null;
      j.note(
        `${t.debugPath}: landing ${landing.valueRows} value rows / ` +
          `${landing.calltraceRows} frames / note=${JSON.stringify(landing.note)}; ` +
          `returned ${returned ? `${returned.valueRows} value rows` : notReached}`,
      );
    } finally {
      await v.page.close();
    }
  }

  // ── THE READINGS ARE THE LIVE PANES' ──────────────────────────────────────
  //
  // Every session that went live mounted both shared views before its landing
  // was read, so no reading below is the exporter's rows under a live label.
  const unmounted = mounts.filter((m) => !m.mounted);
  j.countIs(
    unmounted.length,
    0,
    `CONTROL: every live session mounted the shared Values and Call Trace views before its landing was read` +
      (unmounted.length === 0 ? "" : `; never mounted: ${unmounted.map((m) => m.t.debugPath).join(", ")}`),
  );

  // ── 0. WHAT THE ENGINE ACTUALLY SERVED ────────────────────────────────────
  //
  // A session the engine refused is excluded from every values arm below, and
  // the size of what is left is asserted — so an engine that refuses the whole
  // corpus fails HERE, by name, instead of emptying four verdicts into a green.
  const refused = seen.filter((s) => s.landing.note.startsWith(REFUSED_PREFIX));
  for (const s of refused) j.note(`ENGINE REFUSED (not judged): ${s.t.debugPath}`);
  const judged = seen.filter((s) => !refused.includes(s));
  j.subjects(judged, 1, "landed sessions the replay engine served rather than refused");

  // ── 1. THE LANDING PANE IS NEVER LEFT PROMISING AN ARRIVAL ────────────────
  //
  // §8 forbids an indeterminate wait, and this is the one resting state that is
  // one. Asserted over every subject and not over one, because the defect was
  // universal: it is a property of arriving, not of a recording.
  const promising = judged.filter((s) => s.landing.note === READING_NOTE);
  j.countIs(
    promising.length,
    0,
    `no landed session is left saying it is still reading its values` +
      (promising.length === 0
        ? ""
        : `; stuck: ${promising.map((s) => s.t.debugPath).join(", ")}`),
  );

  // ── 2. THE VERDICT: arriving shows what returning shows ───────────────────
  const comparable = judged.filter((s) => s.returned !== null);
  j.subjects(
    comparable,
    1,
    "landed sessions that could be stepped away from and back to their landing",
  );
  const disagreeing = comparable.filter(
    (s) => content(s.landing) !== content(s.returned),
  );
  j.countIs(
    disagreeing.length,
    0,
    `the Values pane at the landing position says what it says on returning to it` +
      (disagreeing.length === 0
        ? ""
        : `; disagreeing: ${disagreeing
            .map(
              (s) =>
                `${s.t.debugPath}\n             landing  ${content(s.landing)}` +
                `\n             returned ${content(s.returned)}`,
            )
            .join("\n           ")}`),
  );

  // ── 3. NON-VACUITY, COUNTED ───────────────────────────────────────────────
  //
  // The equality above is satisfied by a corpus in which every pane is empty at
  // both readings. This is the control that says the comparison was made over
  // values that exist: at least one subject's RETURNED reading — the one taken
  // after a motion, on the path known to work — has rows in it.
  const withValues = comparable.filter((s) => s.returned.valueRows > 0);
  j.atLeast(
    withValues.length,
    1,
    "at least one session's Values pane has rows in it at all, so the equality is asserted over something",
  );

  // ── 4. …AND THOSE ROWS ARE PAINTED AT THE LANDING, not only after a step ──
  //
  // The positive form of the claim, stated separately from the equality so that
  // a run in which both readings were empty for a NEW reason cannot report this
  // capability as present.
  const landedWithValues = judged.filter((s) => s.landing.valueRows > 0);
  j.atLeast(
    landedWithValues.length,
    1,
    "at least one session paints Values rows at the position it landed on, before any motion",
  );

  // ── 5. THE OTHER PANE OF THE PAIR THE REPORT NAMED ────────────────────────
  //
  // The Call Trace is the half that was already working, and it is asserted
  // here so that a regression which empties BOTH panes cannot present as this
  // journey's Values arms merely agreeing with each other.
  const landedWithFrames = seen.filter((s) => s.landing.calltraceRows > 0);
  j.atLeast(
    landedWithFrames.length,
    1,
    "at least one session paints Call Trace frame rows at the position it landed on",
  );

  // ── 6. A PAINTED ROW IS A ROW WITH SOMETHING IN IT ────────────────────────
  //
  // "The pane has rows" is satisfied by rows rendering blank cells, which is a
  // defect this campaign has already had once, one layer down, in the value
  // decoder (`live_locals`' `tkInt` arm). Counted over the cells rather than
  // over the panes so that one blank row in one session is visible.
  const blank = judged.flatMap((s) =>
    s.landing.valueCells
      .filter((c) => c.name === "" || c.value === "")
      .map((c) => `${s.t.debugPath} ${JSON.stringify(c)}`),
  );
  j.countIs(
    blank.length,
    0,
    `every value row painted at a landing carries a name and a value` +
      (blank.length === 0 ? "" : `; blank: ${blank.join("; ")}`),
  );
}
