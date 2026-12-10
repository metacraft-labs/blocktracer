// "A visitor who opens a positioned session is told where it is stopped —
//  including on a chain transaction, where there is no line to mark."
//
// Page-Descriptions.md §14.1a: "The page never degrades. Every one of these
// states shows the complete transaction; what varies is whether a debugger can
// be opened over it." And §7.0's first row, which promises the debugging
// interface for `ready`/`divergent` without promising source text.
//
// THIS IS THE SEED DEFECT "no current-line indicator on chain transactions"
// ------------------------------------------------------------------------
// The defect and its journey are easy to state one notch too strongly, and the
// first draft of journey 01 did: it demanded a source listing of every session
// and reported six correct pages as broken. A recording no source resolved for
// is at instruction level, which is a specified state and not a failure.
//
// What was MISSING is the other half of the same sentence: the session is
// stopped somewhere — it publishes `data-step` and `data-total-steps` — and the
// page never said where. A visitor on a chain transaction was told there was no
// text and was not told which step they were on.
//
// So the claim is a DISJUNCTION over what the page shows, and it holds for both
// kinds of session:
//
//   a session that reports a position must SHOW that position — by marking the
//   row it is on, or by stating the step.
//
// The disjunction is deliberately kept even though both disjuncts now hold on
// every page: the pane states the step AND marks a row, because an
// instruction-level recording now renders the program counters it carries
// (journey 09). Collapsing this to "mark a row" would delete the assertion that
// the sentence is still there for a reader who cannot see a highlight.
//
// WHY 108 `.srcline` ASSERTIONS DID NOT COVER THIS
// -----------------------------------------------
// All of them ran on the demo chain, which publishes source, so all of them
// took the first branch of that disjunction. The second branch had no
// assertions at all, because the pages that need it were never in any suite's
// subject set. This journey asserts BOTH branches and asserts that both have
// members — so a corpus that lost its real-chain captures fails here rather
// than quietly reverting to the demo-only coverage that hid the defect.

// WHAT A CAPTION'S NUMBERS ARE CHECKED AGAINST
// -------------------------------------------
// This journey used to take "says where it is" as satisfied the moment one row
// was marked, so a caption reading "step 129 of 1315" beside a correct mark at
// step 128 passed; without a mark it accepted any caption whose text CONTAINED
// the page's own `data-step` as a substring, so "step 1280" passed for 128; and
// the set of sessions held to the rule was read off the page, so a page that
// stopped calling itself positioned left the set rather than failing it.
//
// Each of those compared the page with itself. Now:
//
//   * the position is the ENGINE'S. A worker wrapper installed before any page
//     script records every `ct/complete-move` the replay engine sends, and the
//     tick that move arrived at (`location.rrTicks`) is what a live caption is
//     held to. The page's `data-step` is compared with it as one more reading,
//     never used as the reference;
//   * a caption's numbers are PARSED and compared as numbers: in the live
//     session the first is the arrived tick, the second (when shown) the
//     recording's total, and a caption that shows any other number disagrees.
//     The served frame's caption, written before any arrival exists, is held
//     the same way to the position that frame publishes. Both are checked
//     whenever the caption is shown, mark or no mark;
//   * the positioned set is the set of sessions the engine ARRIVED in, counted
//     with `countIs` against the corpus and compared member by member with the
//     sessions the page calls positioned.

import { visit, comeUp, readFacts } from "../lib/probe.mjs";
import { transactions, landingOf } from "../lib/corpus.mjs";

export const id = "a-positioned-session-says-where-it-is";
export const claim =
  "A visitor who opens a positioned session is told where it is stopped — including on a chain transaction, where there is no line to mark.";
export const spec = "Page-Descriptions.md §7.0, §14.1a — BlockTracer";
export const assertions = 12;
export const needsEngine = true;

/**
 * The engine, held in flight (journey 26's `HOLD_ENGINE`), for the SERVED
 * reading: the frame a visitor has before the engine arrives, read with no
 * repaint able to land between two evaluates.
 */
const HOLD_ENGINE = ["**/replay-engine/**"];

/**
 * THE ENGINE'S ARRIVALS, read off the wire rather than off the page.
 *
 * Installed before any page script runs (`visit`'s `initScript`), because the
 * hydration bundle constructs its worker during its own startup. Every message
 * the worker posts is inspected; a `ct/complete-move` is the engine saying a
 * move has completed, and its `location.rrTicks` is the tick it arrived at —
 * the same field CodeTracer's `ReplayDataStore.applyCompleteMove` reads.
 * Worker→main DAP traffic is a JSON STRING (`dap.rs` posts
 * `JsValue::from_str`) and the worker's own bootstrap messages are objects, so
 * both shapes are handled. A `ct/complete-move` with no numeric tick is counted
 * in `untimed` rather than dropped, so "the engine moved and did not say where"
 * is a reading and not a silence.
 */
const WIRE = () => {
  window.__ctArrivals = { ticks: [], untimed: 0 };
  const Native = window.Worker;
  const note = (raw) => {
    let d = raw;
    if (typeof d === "string") {
      try {
        d = JSON.parse(d);
      } catch {
        return;
      }
    }
    if (!d || typeof d !== "object") return;
    if ((d.event ?? d.command) !== "ct/complete-move") return;
    const loc = d.body && typeof d.body === "object" ? d.body.location : null;
    const t = loc && typeof loc === "object" ? loc.rrTicks : undefined;
    if (typeof t === "number" && Number.isInteger(t) && t >= 0) window.__ctArrivals.ticks.push(t);
    else window.__ctArrivals.untimed += 1;
  };
  window.Worker = function (url, opts) {
    const w = new Native(url, opts);
    w.addEventListener("message", (e) => note(e.data));
    return w;
  };
  window.Worker.prototype = Native.prototype;
};

/** How long a live session gets for the engine's landing to arrive and be painted. */
const ARRIVAL_MS = 45000;

/** The position caption, as RENDERED: present, on screen, and its text. */
const readCaption = (page) =>
  page.evaluate(() => {
    const el = document.querySelector(".srcpos, .dbgpos, [data-position-statement]");
    const shown =
      !!el &&
      typeof el.checkVisibility === "function" &&
      el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    return { present: !!el, shown, text: shown ? (el.innerText ?? "").trim() : "" };
  });

/**
 * Every number a caption shows, as numbers. Digit groups joined by a comma or
 * a (thin/narrow) space are one number — "1,315" is 1315 and not 1 and 315 —
 * so a grouped rendering is read as the number a visitor reads.
 */
export function captionNumbers(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(/\d+(?:[,   ]\d{3})*/g)) {
    out.push(Number(m[0].replace(/[^\d]/g, "")));
  }
  return out;
}

/**
 * Does a shown caption agree with a position? Its FIRST number is the tick
 * (the engine's arrival, in a live session), its second — when it shows one —
 * the recording's total, and it shows no other number. Returns null when it
 * agrees, else the reason.
 */
export function captionDisagreement(caption, tick, total, source = "the engine arrived at tick") {
  const nums = captionNumbers(caption.text);
  if (nums.length === 0) return `"${caption.text}" states no number`;
  if (nums[0] !== tick) {
    return `"${caption.text}" states step ${nums[0]}, ${source} ${tick}`;
  }
  if (nums.length >= 2 && nums[1] !== total) {
    return `"${caption.text}" states a total of ${nums[1]}, the recording has ${total}`;
  }
  if (nums.length > 2) return `"${caption.text}" states ${nums.length} numbers, of which only two are the position`;
  return null;
}

/**
 * Wait for the engine's landing: at least one arrival on the wire, the page's
 * step equal to the LAST of them, and both readings unchanged across three
 * samples — so a landing made of several moves is judged at its last one, and
 * the caption is read after the paint that follows it.
 */
async function waitForArrival(page, budgetMs = ARRIVAL_MS) {
  const read = () =>
    page.evaluate(() => {
      const a = window.__ctArrivals ?? { ticks: [], untimed: 0 };
      const root = document.querySelector(".dbg");
      return {
        ticks: a.ticks.slice(),
        untimed: a.untimed,
        step: root?.getAttribute("data-step") ?? null,
      };
    });
  const deadline = Date.now() + budgetMs;
  let last = await read();
  let same = 0;
  for (;;) {
    const landed =
      last.ticks.length > 0 && last.step === String(last.ticks[last.ticks.length - 1]);
    if (landed && same >= 2) return { reached: true, ...last };
    if (Date.now() > deadline) return { reached: false, ...last };
    await page.waitForTimeout(150);
    const now = await read();
    same = JSON.stringify(now) === JSON.stringify(last) ? same + 1 : 0;
    last = now;
  }
}

/**
 * The live reading a verdict is taken from: the arrival, then the page's facts
 * and caption, accepted only if no further arrival came in while the page was
 * being read — so the caption is never compared with a tick older than the one
 * it was painted for. Bounded by the arrival budget like the wait itself.
 */
async function settledReading(page, budgetMs = ARRIVAL_MS) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const arrival = await waitForArrival(page, Math.max(0, deadline - Date.now()));
    const facts = await readFacts(page);
    const caption = await readCaption(page);
    const after = await page.evaluate(() => window.__ctArrivals?.ticks.length ?? 0);
    if (after === arrival.ticks.length || Date.now() > deadline) return { arrival, facts, caption };
  }
}

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);
  const sessions = all.filter((t) => landingOf(t.phase) === "session");
  j.subjects(sessions, 4, "transactions whose landing is a session");

  // THE SPLIT IS SOURCE / NO SOURCE, and it used to be spelled `hasListing`
  // because those were the same question: a recording no source resolved for
  // rendered prose and no rows. They came apart when the Code pane started
  // rendering the program counters such a recording carries, so a chain session
  // now has a row to mark AND still has no source. The claim below is unchanged
  // and both of its branches still have members; what changed is that the
  // second branch is no longer the one with nothing on screen.
  const withSource = sessions.filter((t) => t.hasSource);
  const withoutSource = sessions.filter((t) => !t.hasSource);
  j.atLeast(withSource.length, 1, "some session HAS source to mark a line in");
  j.atLeast(
    withoutSource.length,
    1,
    "some session has NO source — the branch the demo path never exercised",
  );
  j.note(
    `${sessions.length} sessions: ${withSource.length} with source, ` +
      `${withoutSource.length} at instruction level`,
  );

  const seen = [];
  const slow = [];
  for (const t of sessions) {
    // THE SERVED FRAME, engine held: what a visitor reads before the engine
    // arrives, with no repaint able to land between two evaluates.
    const held = await visit(browser, site.origin, t.debugPath, { holdRoutes: HOLD_ENGINE });
    let served;
    try {
      served = { facts: held.facts, caption: await readCaption(held.page) };
    } finally {
      await held.page.close();
    }

    // THE LIVE SESSION, with the wire observed: where the engine arrived, and
    // what the page says once that arrival is painted.
    const v = await comeUp(browser, site.origin, t.debugPath, { initScript: WIRE });
    try {
      if (v.outcome === "slow-host") {
        slow.push(`${t.txPath}: ${v.why}`);
        continue;
      }
      const live = v.outcome === "live" ? await settledReading(v.page) : null;
      const ticks = live?.arrival.ticks ?? [];
      seen.push({
        t,
        served,
        outcome: v.outcome,
        why: v.why,
        arrival: live?.arrival ?? null,
        // The engine's arrival set is the sessions it ARRIVED in, at the last
        // tick it reported — the landing, not an intermediate move.
        arrived: ticks.length > 0 ? ticks[ticks.length - 1] : null,
        facts: live?.facts ?? v.facts,
        caption: live?.caption ?? { present: false, shown: false, text: "" },
      });
    } finally {
      await v.page.close();
    }
  }
  if (slow.length) {
    j.notRun(`${slow.length} session(s) never came up on this host: ${slow.join("; ")}`);
  }

  // THE POSITIONED SET IS THE ENGINE'S. A session is held to the rule because
  // the engine arrived in it, not because the page says it is positioned — a
  // page that stopped saying so would otherwise leave the set instead of
  // failing it. Counted against the CORPUS, per branch, with `countIs`: an
  // `atLeast(…, 1)` here was satisfied by one survivor of many.
  const arrived = seen.filter((s) => s.arrived !== null);
  const noSourceArrived = arrived.filter((s) => !s.t.hasSource);
  const withSourceArrived = arrived.filter((s) => s.t.hasSource);
  const notArrived = (list) =>
    list
      .filter((t) => !arrived.some((s) => s.t === t))
      .map((t) => {
        const s = seen.find((x) => x.t === t);
        return s
          ? `${t.txPath} (${s.outcome}; ${s.why}; ${s.arrival ? `${s.arrival.ticks.length} arrival(s), ${s.arrival.untimed} without a tick, page step ${s.arrival.step}` : "no arrival read"})`
          : `${t.txPath} (did not come up)`;
      })
      .join("; ");
  j.countIs(
    noSourceArrived.length,
    withoutSource.length,
    `SUBJECTS: the engine arrives at a position in every session with NO source${
      noSourceArrived.length === withoutSource.length ? "" : `; not: ${notArrived(withoutSource)}`
    }`,
  );
  j.countIs(
    withSourceArrived.length,
    withSource.length,
    `SUBJECTS: the engine arrives at a position in every session WITH source${
      withSourceArrived.length === withSource.length ? "" : `; not: ${notArrived(withSource)}`
    }`,
  );

  // MEMBER BY MEMBER: the live page calls a session positioned, and publishes
  // the step, exactly where the engine arrived. Two counts that happen to agree
  // are not two sets that agree.
  const positionedOf = (f) => f.positioned && Number(f.totalSteps) > 0;
  const liveAgrees = (s) =>
    positionedOf(s.facts) === (s.arrived !== null) &&
    (s.arrived === null || s.facts.step === String(s.arrived));
  const liveAgreeing = seen.filter(liveAgrees);
  j.countIs(
    liveAgreeing.length,
    seen.length,
    `the live page reports a position in exactly the sessions the engine arrived in, at the tick it arrived at${
      liveAgreeing.length === seen.length
        ? ""
        : `; differ: ${seen
            .filter((s) => !liveAgrees(s))
            .map((s) => `${s.t.txPath} (engine ${s.arrived ?? "none"}, page positioned=${s.facts.positioned} step ${s.facts.step}/${s.facts.totalSteps})`)
            .join("; ")}`
    }`,
  );

  // THE SERVED FRAME, before the engine arrives — the reading the seed defect
  // was filed against: a chain transaction's page that stated no step.
  //
  // Its position is NOT held to the engine's tick. It is written before any
  // arrival exists, and the served landing and the engine's landing are two
  // producers' answers that differ on this corpus today (chain captures serve
  // step 0 and the engine lands on tick 1; the demo serves 128 and lands on 5).
  // Whether they must agree is a claim about hydration, not about whether a
  // page says where it is. What the served frame IS held to: every session
  // with NO source reports a position in it (the subjects of the branch the
  // seed defect is filed against), every served frame that reports a position
  // says where it is, and every number its caption shows is that position.
  //
  // The tour programs' served frames report none, by design — the replay there
  // is nobody's until hydration runs (AGENTS.md §1c) — so the served rule
  // covers the frames that report one, and the no-source branch is pinned to
  // the engine's set so it cannot shrink with them.
  const noSourceServedPositioned = noSourceArrived.filter((s) => positionedOf(s.served.facts));
  j.countIs(
    noSourceServedPositioned.length,
    noSourceArrived.length,
    `SUBJECTS: the served frame of every session with NO source reports a position${
      noSourceServedPositioned.length === noSourceArrived.length
        ? ""
        : `; not: ${noSourceArrived
            .filter((s) => !noSourceServedPositioned.includes(s))
            .map((s) => `${s.t.txPath} (served positioned=${s.served.facts.positioned} step ${s.served.facts.step}/${s.served.facts.totalSteps})`)
            .join("; ")}`
    }`,
  );

  // "SAYS WHERE IT IS": a mark on screen, or a caption on screen. Kept as a
  // disjunction — but a caption is no longer excused by a mark beside it: every
  // caption that is shown is held to its numbers below.
  const servedHeld = arrived.filter((s) => positionedOf(s.served.facts));
  const servedSaysWhere = (s) =>
    (s.served.facts.marked === 1 && s.served.facts.markedShown) || s.served.caption.shown;
  const saysWhere = servedHeld.filter(servedSaysWhere);
  j.countIs(
    saysWhere.length,
    servedHeld.length,
    `every positioned session says where it is stopped${
      saysWhere.length === servedHeld.length
        ? ""
        : `; silent: ${servedHeld
            .filter((s) => !saysWhere.includes(s))
            .map((s) => `${s.t.txPath} (served step ${s.served.facts.step}/${s.served.facts.totalSteps}, marked=${s.served.facts.marked}, caption ${s.served.caption.present ? "present but not shown" : "absent"})`)
            .join("; ")}`
    }`,
  );
  // BOTH BRANCHES, SEPARATELY. Asserting only the total lets a corpus in which
  // every session has a listing satisfy the rule with the branch that hid the
  // defect. This is the assertion the seed defect is filed against — and its
  // population is the engine's arrival set, so `0 of 0` is a red rather than
  // the pass it used to print.
  const noSourceSaysWhere = noSourceArrived.filter(servedSaysWhere);
  j.countIs(
    noSourceSaysWhere.length,
    noSourceArrived.length,
    `every positioned session WITHOUT source still says where it is stopped` +
      ` (${noSourceSaysWhere.length} of ${noSourceArrived.length})`,
  );

  // THE SERVED CAPTION'S NUMBERS, against the position the served frame itself
  // publishes — the only position it has, since the engine is held. Parsed and
  // compared as numbers, and read whether or not a row is marked: a marked row
  // used to excuse the caption entirely, so "step 1 of 235" beside a mark at
  // step 0 passed. The caption is written by the exporter's renderer here and by
  // the bundle's in-place mark move once live (`moveSourceMark`), so each
  // rendering is checked where it is the one on screen.
  const servedCaptioned = servedHeld.filter((s) => s.served.caption.shown);
  const servedWrong = [];
  for (const s of servedCaptioned) {
    const why = captionDisagreement(
      s.served.caption,
      Number(s.served.facts.step),
      Number(s.served.facts.totalSteps),
      "the served frame publishes step",
    );
    if (why !== null) servedWrong.push(`${s.t.txPath}: ${why}`);
  }
  j.countIs(
    servedCaptioned.length - servedWrong.length,
    servedCaptioned.length,
    `every number a served caption states is the step its frame publishes, or the total` +
      ` (${servedCaptioned.length} caption(s)${servedWrong.length ? `; wrong: ${servedWrong.join("; ")}` : ""})`,
  );

  // EVERY NUMBER A LIVE CAPTION SHOWS, once the engine has arrived: the first
  // is the tick it arrived at, the second the recording's total as the export
  // published it (`t.totalSteps`, read off the tree before any page opened),
  // and nothing else. Checked whenever the caption is on screen.
  //
  // The population is pinned first: the seed defect's branch promises the
  // sentence ("The session is stopped at step N of M", on the pane with no line
  // to mark), so every source-less session must show it, live.
  const noSourceCaptioned = noSourceArrived.filter((s) => s.caption.shown);
  j.countIs(
    noSourceCaptioned.length,
    noSourceArrived.length,
    `SUBJECTS: every positioned session WITHOUT source states its position in words, live (${noSourceCaptioned.length} of ${noSourceArrived.length})`,
  );
  const captioned = arrived.filter((s) => s.caption.shown);
  const wrong = [];
  for (const s of captioned) {
    // The total is the export's, because a hydration defect can move the live page's total but not the published tree.
    const why = captionDisagreement(s.caption, s.arrived, s.t.totalSteps);
    if (why !== null) wrong.push(`${s.t.txPath}: ${why}`);
  }
  j.countIs(
    captioned.length - wrong.length,
    captioned.length,
    `every number a shown caption states is the engine's arrived tick, or the recording's total` +
      ` (${captioned.length} caption(s)${wrong.length ? `; wrong: ${wrong.join("; ")}` : ""})`,
  );
}
