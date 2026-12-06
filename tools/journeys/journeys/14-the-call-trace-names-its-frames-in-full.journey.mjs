// "A visitor reading the Call Trace sees every frame's function name in full,
//  can reach its path on hover, and reads the selected frame's whole context
//  beside the transaction."
//
// Page-Descriptions.md §7.1 — the metadata pane is "a pane in the session,
// beside the debugger's own panes".
//
// THE FALSE PASS THIS FILE IS BUILT TO EXCLUDE
// -------------------------------------------
// "The path is absent from the row" is satisfied by a row that renders
// NOTHING. So the absence of the path is never asserted on its own here.
// Every arm asserts the positive first — that the PAINTED function name is the
// WHOLE function name — and only then that the path left the paint without
// leaving the page.
//
// "The painted name is the whole name" is not "the name is in the DOM"
// either. `textContent` is identical whether the name is drawn in full or
// ellipsised to a third of itself; CSS truncation is invisible to it. The
// measurement is the element's own overflow — `scrollWidth > clientWidth` —
// taken at a real viewport with the real stylesheet, which is the same thing
// the eye is reporting when it says the pane is cut.
//
// AND IT IS HIT-TESTED AT ITS OWN CENTRE
// --------------------------------------
// A width reading says a box is big enough. It does not say anything is
// visible in it: an element can measure correctly and be covered by a sticky
// header, an overlay or its own neighbour. `document.elementFromPoint` at the
// element's centre is what distinguishes "painted" from "present", and this
// campaign has already had painted content wrongly reported ABSENT for want of
// it. Rows are scrolled into view before the reading, because a row below the
// fold hit-tests as covered and that would be this file making the same
// mistake in the other direction.
//
// SUBJECTS ARE PROPERTIES, NEVER FIXTURES
// ---------------------------------------
// No transaction, chain, file or function is named below. The served arm takes
// the session whose Call Trace paints the MOST rows; the live arm takes the
// session whose Call Trace repeats the most function names, which is what
// recursion IS and is what makes it the subject worth judging — every frame
// shares a name, so a truncated name identifies nothing at all.
//
// WHY THE LIVE ARM EXISTS AT ALL
// ------------------------------
// A tour program's replay panes are empty on the static route — `demo_session`
// describes one program and `withPublishedSources` refuses to draw another
// program's frames beside it. So the deepest call trees this product can show
// are painted by the hydration bundle or by nothing, and a file that judged
// only the served page would never have seen one.

import {
  visit,
  openBrowser,
  waitForSharedView,
  waitForLanding,
  waitForShown,
  waitForStable,
  SHARED_CALLTRACE,
  SHARED_VIEW_MOUNT_MS,
} from "../lib/probe.mjs";
import { transactions } from "../lib/corpus.mjs";

export const id = "call-trace-names-its-frames-in-full";
export const claim =
  "A visitor reading the Call Trace sees every frame's function name in full, can reach its path on hover, and reads the selected frame's whole context beside the transaction.";
export const spec = "Page-Descriptions.md §7.1 — BlockTracer";
export const needsEngine = true;
// 2 subject counts + 2 x 8 shared row questions + 4 served-only + 4 live-only.
export const assertions = 28;

// ── the one reading both arms are judged on ────────────────────────────────
//
// Returned from a single `page.evaluate` so that every number describes ONE
// layout. Reading widths in one call and text in another lets a re-render
// between them produce a pair that never coexisted.
const READ_ROWS = () => {
  const shown = (e) =>
    !!e && typeof e.checkVisibility === "function"
      ? e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      : false;

  // The call-ORDER view only. The aggregate view is a `:target` alternate that
  // CSS hides, and its rows are functions rather than frames.
  const view = document.querySelector(".ctview.def");
  if (!view) return { rows: [], selection: null };

  const rows = [...view.querySelectorAll(".ctrow")].filter(shown).map((row) => {
    const name = row.querySelector(".ctname");
    if (!name) return { noName: true };

    // Into view FIRST, then measure and hit-test. A row below the fold is not
    // covered; it is simply not on screen, and testing it where it is not
    // would report a defect this pane does not have.
    row.scrollIntoView({ block: "center" });
    const r = name.getBoundingClientRect();
    const hit = document.elementFromPoint(
      Math.round(r.left + r.width / 2),
      Math.round(r.top + r.height / 2),
    );

    return {
      text: name.textContent,
      // +1px absorbs sub-pixel layout. A real ellipsis overflows by far more —
      // the measured case before this change needed 217px in a 152px box.
      truncated: name.scrollWidth > name.clientWidth + 1,
      paintedAtCentre: !!hit && (name === hit || name.contains(hit)),
      shown: shown(name),
      pathElements: row.querySelectorAll(".ctmod").length,
      title: row.getAttribute("title"),
      // What hovering the row shows: its tooltip, whose first line is the name.
      tooltipLead: (row.getAttribute("title") ?? "").split("\n")[0],
      hoverText: row.getAttribute("title") ?? "",
      dataModule: row.getAttribute("data-module"),
      dataStep: row.getAttribute("data-step"),
      line: row.querySelector(".ctline")?.textContent ?? null,
      current: row.classList.contains("cur"),
    };
  });

  // WOULD THE WIDEST NAME HAVE BEEN CUT BEFORE?
  //
  // Rebuilt in the page, at this viewport, in this stylesheet: the row's own
  // `.ctfn` is cloned, the retired `.ctmod` span is put back beside the name
  // with the path the row still carries as data, and the two retired
  // declarations are restored on it. If the name overflows THAT, the subject
  // is a case this change actually fixed rather than one that always fit.
  //
  // THE ROW IS PINNED TO THE PANE'S WIDTH WHILE THE CLONE IS IN IT, and
  // without that this control stopped measuring. `.ctrow` is `width:max-content
  // ; min-width:100%` inside a `.ctrows` that scrolls sideways, so a row grows
  // to fit whatever is put in it — including the clone — and the clone's name
  // then has all the width it could want. Measured on the 47-frame session:
  // "needs 492px, had 492px", which is the reconstruction answering a question
  // about a layout it was no longer reproducing.
  //
  // `width:100%` is exactly what `.ctrow` resolved to before the rows could
  // scroll, so this restores the constraint rather than relaxing the claim. The
  // control still has to FIND the name overflowing; if the widest name fits in
  // the pane with its path beside it, this is still a subject the change did
  // not fix and this still fails.
  let witness = null;
  const widest = rows
    .filter((r) => !r.noName && r.dataModule)
    .sort((a, b) => b.text.length - a.text.length)[0];
  if (widest) {
    const row = [...view.querySelectorAll(".ctrow")].find(
      (e) => e.querySelector(".ctname")?.textContent === widest.text,
    );
    const fn = row?.querySelector(".ctfn");
    if (fn) {
      const rowWidth = row.style.width;
      row.style.width = "100%";
      const clone = fn.cloneNode(true);
      clone.style.overflow = "hidden";
      const nm = clone.querySelector(".ctname");
      nm.style.whiteSpace = "nowrap";
      nm.style.overflow = "hidden";
      nm.style.textOverflow = "ellipsis";
      const mod = document.createElement("span");
      mod.textContent = widest.dataModule;
      mod.style.whiteSpace = "nowrap";
      mod.style.fontSize = getComputedStyle(document.documentElement)
        .getPropertyValue("--bt-type-label-size");
      clone.appendChild(mod);
      fn.parentElement.insertBefore(clone, fn);
      witness = {
        name: widest.text,
        cutWithPath: nm.scrollWidth > nm.clientWidth + 1,
        needed: nm.scrollWidth,
        had: nm.clientWidth,
      };
      clone.remove();
      row.style.width = rowWidth;
    }
  }

  const sel = document.querySelector("#dbg-selection");
  const selection = !sel
    ? null
    : {
        shown: shown(sel),
        heading: sel.querySelector(".mdexectitle")?.textContent ?? null,
        note: sel.querySelector(".empty-overlay")?.textContent ?? null,
        facts: Object.fromEntries(
          [...sel.querySelectorAll("dt")].map((dt, i) => [
            dt.textContent,
            sel.querySelectorAll("dd")[i]?.textContent ?? null,
          ]),
        ),
      };

  return { rows, selection, witness };
};

// ── the same reading, of CodeTracer's MOUNTED Call Trace ────────────────────
//
// THE LIVE ARM USED TO READ `.ctview.def .ctrow` — the SERVED rows — and was
// green only because it read them before CodeTracer's shared Call Trace mounted
// over them. Once the shared view mounts (`hydrate.mountSharedPanes`) the
// served rows are gone, so the arm either judged the export under a "LIVE"
// label or, if the mount came between its reading and its click, timed out
// clicking a row that no longer existed (journey 25's failure, c2f779bd).
// codetracer-pm
// issues/2026-12-05-blocktracer-journeys-act-before-the-live-session-has-settled-one-unledgered-red-per-run.md.
//
// The same questions, asked of the mounted row's own markup:
//   name           `data-function`; painted as `.call-text`, "<name> #<ordinal>"
//                  — the painted name is that text with its ordinal removed
//   tooltip lead   the shared row carries no tooltip naming it, so the name it
//                  states as data, `data-function`, is what the paint is held to
//   hover text     every `title` the row carries — what hovering it can show
//   path as data   `data-path`
//   path painted   any text node in the row that contains `data-path`
//   current        `.event-selected`
// One `evaluate`, for the same reason as `READ_ROWS`.
const READ_SHARED_ROWS = (sel) => {
  const shown = (e) =>
    !!e && typeof e.checkVisibility === "function"
      ? e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      : false;
  const rows = [...document.querySelectorAll(sel)].filter(shown).map((row) => {
    const name = row.querySelector(".call-text");
    const fn = row.getAttribute("data-function") ?? "";
    if (!name || fn === "") return { noName: true };
    row.scrollIntoView({ block: "center" });
    const r = name.getBoundingClientRect();
    const hit = document.elementFromPoint(
      Math.round(r.left + r.width / 2),
      Math.round(r.top + r.height / 2),
    );
    // Cut either by the name's own overflow or by the box that clips the call
    // (`.call-child-box` is `overflow:hidden` with a max width).
    const box = name.closest(".call-child-box")?.getBoundingClientRect();
    const path = row.getAttribute("data-path") ?? "";
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let pathElements = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (path !== "" && n.textContent.includes(path)) pathElements += 1;
    }
    const titles = [row, ...row.querySelectorAll("[title]")]
      .map((e) => e.getAttribute("title"))
      .filter((t) => t);
    return {
      text: (name.textContent ?? "").replace(/ #\d+$/, ""),
      truncated:
        name.scrollWidth > name.clientWidth + 1 || (!!box && r.right > box.right + 1),
      paintedAtCentre: !!hit && (name === hit || name.contains(hit)),
      shown: shown(name),
      pathElements,
      title: titles.join("\n") || null,
      tooltipLead: fn,
      hoverText: titles.join("\n"),
      dataModule: path,
      dataStep: row.getAttribute("data-rr-ticks"),
      callKey: row.getAttribute("data-call-key"),
      line: row.getAttribute("data-line"),
      current: row.classList.contains("event-selected"),
    };
  });
  const s = document.querySelector("#dbg-selection");
  const selection = !s
    ? null
    : {
        shown: shown(s),
        heading: s.querySelector(".mdexectitle")?.textContent ?? null,
        note: s.querySelector(".empty-overlay")?.textContent ?? null,
        facts: Object.fromEntries(
          [...s.querySelectorAll("dt")].map((dt, i) => [
            dt.textContent,
            s.querySelectorAll("dd")[i]?.textContent ?? null,
          ]),
        ),
      };
  return { rows, selection, witness: null };
};

/** The function names of the mounted rows, in order: what the repeat count is of. */
const sharedNames = (page) =>
  page.evaluate(
    (sel) => [...document.querySelectorAll(sel)].map((r) => r.getAttribute("data-function")),
    SHARED_CALLTRACE,
  );

/**
 * Open a candidate as a LIVE session and wait for the rendering this arm
 * judges: `ready`, then CodeTracer's Call Trace mounted (no fallback to the
 * served rows — c2f779bd), the landing painted, rows rendered, and the row set
 * no longer changing (the view binds its window after measuring it).
 */
async function openLive(browser, origin, path) {
  const v = await visit(browser, origin, path, {
    viewport: { width: 1440, height: 900 },
    settle: (f) => f.phase === "ready" && f.controlsLive > 0,
  });
  if (!v.settled) return { v, mounted: false, settled: false };
  const mounted = await waitForSharedView(v.page, SHARED_CALLTRACE);
  if (mounted) {
    await waitForLanding(v.page);
    await waitForShown(v.page, SHARED_CALLTRACE);
    await waitForStable(v.page, sharedNames);
    // AND THE LANDING FRAME'S MARK. The view writes its rows first and the
    // mark on the landing frame after them (journey 26 measures the same
    // order), so "exactly one frame is current on arrival" read between the
    // two counts 0 on a correct build. Waited for: one `.event-selected` row,
    // the same three reads running; bounded, and the assertion reads what is
    // there if it never comes.
    await waitForStable(
      v.page,
      (p) =>
        p.evaluate(
          (sel) => {
            const n = document.querySelectorAll(`${sel}.event-selected`).length;
            return n === 1 ? "one" : `n=${n}@${performance.now()}`;
          },
          SHARED_CALLTRACE,
        ),
      { budgetMs: 15000 },
    );
  }
  return { v, mounted, settled: true };
}

/** The five questions asked of any Call Trace, served or live. */
function judgeRows(j, arm, rows, witness) {
  j.atLeast(rows.length, 1, `${arm}: the Call Trace painted frame rows`);

  const named = rows.filter((r) => !r.noName);
  j.countIs(
    named.length,
    rows.length,
    `${arm}: every painted row carries a function name`,
  );

  // THE CLAIM. Not "a name exists" — no name is cut off.
  j.countIs(
    named.filter((r) => r.truncated).length,
    0,
    `${arm}: no painted function name is truncated`,
  );

  // The painted text IS the whole name, checked against the other place the
  // page states it: the tooltip, which the producer derives from the same
  // field. Two things the page reports, related — not a constant this file
  // supplied and asserted back.
  j.countIs(
    named.filter((r) => r.tooltipLead !== r.text).length,
    0,
    `${arm}: the painted name equals the name the row's tooltip leads with`,
  );

  j.countIs(
    named.filter((r) => !r.paintedAtCentre).length,
    0,
    `${arm}: every name is painted at its own centre, not merely in the DOM`,
  );

  // The path left the PAINT. Asserted only after the positive above, because
  // on its own a row that rendered nothing would satisfy it.
  j.countIs(
    named.reduce((n, r) => n + r.pathElements, 0),
    0,
    `${arm}: no row paints a path`,
  );

  // …and did not leave the PAGE. Reachable on hover, and as data for the
  // deep-link reader that used to scrape the retired element.
  const withPath = named.filter((r) => (r.dataModule ?? "") !== "");
  j.atLeast(withPath.length, 1, `${arm}: rows carry their path as data`);
  j.countIs(
    withPath.filter((r) => !r.hoverText.includes(r.dataModule)).length,
    0,
    `${arm}: every row's hover text contains that row's own path`,
  );
}

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);

  // ── SERVED ───────────────────────────────────────────────────────────────
  const served = all
    .map((t) => ({ ...t, frames: t.calltraceFrames }))
    .filter((t) => t.frames > 0)
    .sort((a, b) => b.frames - a.frames);
  j.subjects(served, 1, "served sessions whose Call Trace paints frame rows");

  const s = served[0];
  j.note(`SERVED: ${s.debugPath} (${s.frames} rows in the served markup)`);
  // SCRIPTING OFF. This arm judges the export's own rows, and with the bundle
  // running they are replaced by CodeTracer's mounted view a moment after
  // `ready`: a reading taken with scripting on was "served" only if it beat
  // hydration. `javaScriptEnabled` is a context option (journeys 11, 18, 20).
  const servedCtx = await browser.newContext({ javaScriptEnabled: false });
  const page = { page: await servedCtx.newPage() };
  try {
    await page.page.goto(site.origin + s.debugPath, { waitUntil: "load", timeout: 45000 });
    const read = await page.page.evaluate(READ_ROWS);
    judgeRows(j, "SERVED", read.rows, read.witness);

    // The subject is a case that WOULD have been cut before this change.
    // Without this the arm above could be green on a pane whose names always
    // fitted, which would prove nothing about the defect.
    j.expect(
      !!read.witness && read.witness.cutWithPath,
      "SERVED: the widest name would have been cut with the path restored",
      read.witness
        ? `${JSON.stringify(read.witness.name)} needs ${read.witness.needed}px, had ${read.witness.had}px beside its path`
        : "no row carried both a name and a path",
    );

    j.expect(
      !!read.selection && read.selection.shown,
      "SERVED: the selection area is rendered beside the transaction",
      read.selection ? `heading=${read.selection.heading}` : "absent",
    );
    // It describes the frame the pane MARKS, and it names it — the content the
    // row stopped painting is readable here.
    const marked = read.rows.find((r) => r.current);
    j.expect(
      !!marked && read.selection?.facts?.Function === marked.text,
      "SERVED: the selection area names the frame the pane marks as current",
      `marked=${JSON.stringify(marked?.text)} panel=${JSON.stringify(read.selection?.facts?.Function)}`,
    );
    // THE FALLBACK WAS DOING HALF THE JOB, AND THE HALF IT MISSED IS THE DEFECT.
    //
    // It read `marked?.dataModule ?? "\u0000"` — a NUL sentinel, chosen so that
    // a MISSING marked row fails rather than passes, which is right and is the
    // same care journey 12's `-1`/`-2` sentinels take. But `??` catches only
    // `null` and `undefined`, and `dataModule` is `getAttribute("data-module")`,
    // which is the EMPTY STRING for an attribute that is present and empty.
    // That is exactly what "the path is gone" looks like on the attribute the
    // row still carries — and `"anything".includes("")` is true, so the plainest
    // form of the defect this assertion exists for passed it unconditionally.
    //
    // The non-emptiness is now lifted into the assertion where it can be read,
    // and the literal NUL is gone with it: a NUL byte makes this file BINARY to
    // grep, so `grep -n "atLeast(" *.journey.mjs` silently skipped all 383 lines
    // of it. An instrument that cannot be searched is one nobody audits.
    j.expect(
      !!marked &&
        (marked.dataModule ?? "") !== "" &&
        (read.selection?.facts?.Source ?? "").includes(marked.dataModule),
      "SERVED: the selection area states the path the row no longer paints",
      `row data-module=${JSON.stringify(marked?.dataModule)} ` +
        `panel=${JSON.stringify(read.selection?.facts?.Source)}`,
    );
  } finally {
    await servedCtx.close();
  }

  // ── LIVE: the recursion subject ──────────────────────────────────────────
  //
  // Selected by the property that makes recursion hard to read — the same
  // function name appearing on many frames — rather than by naming a program.
  const own = await openBrowser();
  let live = null;
  try {
    // The sessions a live engine can open: a container to replay. Ranked by the
    // recording's length and capped, because hydrating a session costs a worker
    // and an 18 MB wasm and the arm must not walk the whole corpus to find one.
    // The ranking is a budget, not the claim — the subject is chosen below by
    // the property that matters, which is how many frames share a name.
    //
    // THIS USED TO ALSO REQUIRE `calltraceFrames === 0`, on the premise that the
    // frames of a chain recording "exist ONLY live". That premise is gone:
    // `tools/chain/derive-calltrace.mjs` lifts them out of the container and the
    // served page lists them (CHAIN-CAPTURE.md §6.6). Keeping the clause would
    // have made this arm select from an empty set and fail on a subject
    // shortage, reporting a missing recursion trace where the real change was
    // that the served pane stopped being empty.
    //
    // What the arm proves is unchanged and is now the stronger claim: the LIVE
    // call trace is richer than the served one — the engine expands frames the
    // raw `Call` events do not carry — and it replaces a served pane that
    // already has rows.
    const candidates = all
      .filter((x) => x.hasContainer)
      .sort((a, b) => b.totalSteps - a.totalSteps)
      .slice(0, 4);
    j.note(`LIVE: hydrating ${candidates.length} candidate session(s)`);

    // Each candidate is read from its MOUNTED Call Trace (`openLive`); the
    // best one's page is kept open, so the arrival reading below is of the same
    // session that was ranked, and nothing has been clicked on it.
    let best = null;
    for (const t of candidates) {
      const o = await openLive(own, site.origin, t.debugPath);
      if (!o.settled) {
        await o.v.page.close();
        continue;
      }
      if (!o.mounted) {
        // KEPT, not skipped for a lesser candidate: the rows below then count
        // 0 and the first LIVE assertion fails by name (c2f779bd).
        if (best) await best.v.page.close();
        best = { t, repeats: 0, rows: 0, mounted: false, v: o.v };
        break;
      }
      const names = await sharedNames(o.v.page);
      const repeats = new Set(names.filter((x, i) => names.indexOf(x) !== i)).size;
      if (!best || repeats > best.repeats) {
        if (best) await best.v.page.close();
        best = { t, repeats, rows: names.length, mounted: true, v: o.v };
      } else {
        await o.v.page.close();
      }
    }
    live = best ? best.v.page : null;
    j.subjects(
      best ? [best] : [],
      1,
      "a LIVE session whose Call Trace repeats function names (recursion)",
    );

    if (best) {
      j.note(
        best.mounted
          ? `LIVE: ${best.t.debugPath} — ${best.rows} frames, ${best.repeats} repeated names`
          : `LIVE: ${best.t.debugPath} settled but CodeTracer's Call Trace never mounted within ` +
              `${SHARED_VIEW_MOUNT_MS} ms; ${best.v.pageErrors.length} uncaught page error(s)` +
              (best.v.pageErrors.length ? ` (first: ${best.v.pageErrors[0].slice(0, 160)})` : ""),
      );
      j.atLeast(
        best.repeats,
        1,
        "LIVE: the subject really is a recursion trace — one function, many frames",
      );

      const read = await live.evaluate(READ_SHARED_ROWS, SHARED_CALLTRACE);
      judgeRows(j, "LIVE", read.rows, read.witness);

      // ON ARRIVAL, BEFORE ANYTHING IS CLICKED — the state the position
      // fallback exists for, and the one no LIVE verdict here was taking.
      //
      // `P4/no-frame-is-current-on-a-live-session` SURVIVED this journey. Every
      // LIVE panel verdict below is read AFTER a click, and the click WRITES
      // the selection — `rowHandler` calls `selectCalltraceFrame`, which sets
      // `selectedEntry` — so `selectionDetail`'s first loop finds a `current`
      // frame and the position fallback beneath it is never reached. The arm
      // removes that fallback. A post-click reading cannot see it go, and the
      // survival detail says so exactly: `clicked="calculate_damage"
      // panel="calculate_damage"`.
      //
      // The SERVED arm has had this assertion all along ("SERVED: the selection
      // area names the frame the pane marks as current"). The LIVE arm gathered
      // the very same data — `READ_ROWS` returns `selection`, and every row
      // carries `current` — and asserted on neither of them.
      //
      // Stated as a pair, because "the panel names the marked frame" is
      // vacuously true when NO frame is marked and `find` returns undefined:
      // the count is what makes the absence a failure rather than an empty set.
      j.countIs(
        read.rows.filter((r) => r.current).length,
        1,
        "LIVE: exactly one frame is current on arrival, before anything is clicked",
      );
      const markedLive = read.rows.find((r) => r.current);
      j.expect(
        !!markedLive && read.selection?.facts?.Function === markedLive.text,
        "LIVE: on arrival the selection area names the frame the pane marks",
        `marked=${JSON.stringify(markedLive?.text)}` +
          ` panel=${JSON.stringify(read.selection?.facts?.Function)}` +
          ` heading=${JSON.stringify(read.selection?.heading)}`,
      );

      // THE PANEL IS WHAT MAKES TWO FRAMES OF ONE FUNCTION TELLABLE APART.
      // Click a frame whose name is shared with another frame, and the panel
      // must name THAT function and THAT frame's own coordinate — the fact the
      // line number cannot supply, because a function is declared once.
      // Picked from the MOUNTED rows and addressed by its call key, not its
      // index: the shared view is a window and re-binds its row elements on
      // scroll, so "the i-th row" names a different call after one (journey 25).
      const target = await live.evaluate((sel) => {
        const rows = [...document.querySelectorAll(sel)];
        const names = rows.map((r) => r.getAttribute("data-function"));
        const i = names.findIndex(
          (n, k) => n && names.indexOf(n) !== k && rows[k].getAttribute("data-rr-ticks") !== "0",
        );
        if (i < 0) return null;
        return {
          key: rows[i].getAttribute("data-call-key"),
          name: names[i],
          step: rows[i].getAttribute("data-rr-ticks"),
        };
      }, SHARED_CALLTRACE);
      j.expect(
        !!target,
        "LIVE: a repeated frame is reachable to select",
        JSON.stringify(target),
      );

      if (target) {
        const target$ = `${SHARED_CALLTRACE}[data-call-key="${target.key}"]`;
        await live.evaluate(
          (sel) => document.querySelector(sel)?.scrollIntoView({ block: "center" }),
          target$,
        );
        // The scroll makes the view load the window around it and re-bind its
        // rows; click once the target has held its key and its place for three
        // reads (journey 25's measured race), bounded, then let the click judge.
        // A target that is NOT there never reads as stable (each miss is a new
        // value), and the click is bounded and caught: a row the re-bind took
        // away fails the selection assertion below by name instead of throwing
        // out of the journey after Playwright's 30 s.
        await waitForStable(live, (p) =>
          p.evaluate((sel) => {
            const el = document.querySelector(sel);
            return el ? Math.round(el.getBoundingClientRect().top) : `missing@${performance.now()}`;
          }, target$),
        );
        await live.click(`${target$} .call-text`, { timeout: 15000 }).catch(() => {});
        const settle = Date.now() + 20_000;
        let facts = null;
        while (Date.now() < settle) {
          facts = await live.evaluate(() => {
            const sel = document.querySelector("#dbg-selection");
            if (!sel) return null;
            return Object.fromEntries(
              [...sel.querySelectorAll("dt")].map((dt, i) => [
                dt.textContent,
                sel.querySelectorAll("dd")[i]?.textContent ?? null,
              ]),
            );
          });
          if (facts?.Function === target.name) break;
          await live.waitForTimeout(250);
        }
        j.expect(
          facts?.Function === target.name,
          "LIVE: selecting a repeated frame makes the panel name that function",
          `clicked=${JSON.stringify(target.name)} panel=${JSON.stringify(facts?.Function)}`,
        );
        j.expect(
          !!facts?.["Starts at step"],
          "LIVE: the panel states the coordinate that tells two frames of one function apart",
          `panel step=${JSON.stringify(facts?.["Starts at step"])} row data-step=${target.step}`,
        );
      }
    }
  } finally {
    if (live) await live.close();
    await own.close();
  }
}
