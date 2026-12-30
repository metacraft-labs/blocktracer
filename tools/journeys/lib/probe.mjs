// The probe: load a URL in a real browser and report FACTS. It asserts nothing.
//
// WHY IT ASSERTS NOTHING
// ----------------------
// Every judgement lives in a journey file, so that one function produces the
// numbers both the control arm and the mutation arm are judged on. A probe that
// decided anything would be a second place for a verdict to come from, and the
// two would drift — which is the shape `ci/test/client-sdk-boundary.sh` and its
// self-test exist to keep apart in this repository already.
//
// It is modelled on CodeTracer's `ci/test/web_renderer_probe.mjs`, and copies
// its two load-bearing decisions:
//
//   * `visibleText` is `innerText` — what is RENDERED. `textContent` (the DOM's
//     text) is reported beside it as `domText` and is asserted by NOTHING. On a
//     browser with no fonts a correct page lays out zero glyphs, and reading
//     `textContent` instead would make every gate here pass over exactly the
//     blank page it exists to catch. That is not hypothetical: it cost that
//     repository a blocked deploy on 2026-08-31. `run.mjs`'s Arm I is the
//     control that catches the same condition here.
//
//   * `pageErrors` is the single most important field. A module that fails to
//     load leaves no in-page error, because the `catch` that would record one is
//     inside the module that did not run (Verification-Harness-Traps.md §3). The
//     page's own uncaught exceptions are the only record, so they are collected
//     from the first navigation and printed on failure rather than summarised.

// Playwright is resolved from `tools/capture/node_modules` — the ONE pinned
// install in this repository (`just capture-setup`, `tools/capture/package-lock.json`,
// version-matched against the Nix browser bundle by `tools/capture/lib/pinned-env.mjs`).
//
// A second `package.json` here would be a second pin, and a skewed pair
// "usually WORKS and silently changes the pixels" — which is why that file
// refuses a skew rather than hashing it. One pin, resolved explicitly.
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { cpus, loadavg } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const captureRequire = createRequire(pathToFileURL(join(HERE, "..", "..", "capture", "package.json")));

/**
 * RESOLVED WHEN A BROWSER IS ASKED FOR, NOT WHEN THIS MODULE IS EVALUATED — and
 * the difference is an exit code, which is to say the difference between a
 * refusal and a verdict.
 *
 * THE DEFECT THIS REPLACES. The resolution used to sit at module scope, in a
 * bare `try`/`catch` that threw an Error carrying `exitCode = 2`. That code is
 * only ever honoured in ONE place — `run.mjs`'s `main().catch`, which reads
 * `err.exitCode` off the error and assigns `process.exitCode`. A module-scope
 * throw happens while the ESM graph is being EVALUATED, before `main` exists, so
 * it never reached that handler: node printed the stack and exited 1.
 *
 * Measured on a host with no `tools/capture/node_modules`:
 *
 *     $ node tools/journeys/run.mjs ; echo $?
 *     Error: playwright is not installed.
 *     1
 *
 * One. The same code a RED JOURNEY exits with. So the most basic "this gate did
 * not run" condition in the whole layer — the browser is not installed —
 * reported itself, to every caller, as "the product is broken". That is this
 * repository's signature defect wearing the uniform of the machinery built
 * against it: `README.md` states exit 2 for a refusal, `site.mjs` raises exit 2
 * for four of them, `gate-selftest` went to the trouble of a THIRD code (3) for
 * a precondition, and evaluation order quietly discarded the distinction for the
 * one condition that fires before anything else can.
 *
 * WHY DEFERRED HERE RATHER THAN WRAPPED IN `run.mjs`. Wrapping the import at the
 * one call site would fix one caller. Twenty-six journey files, `selftest.mjs`
 * and this module's other three consumers import it too, and the failure has to
 * arrive the same way for all of them. Deferring also restores a property
 * `run.mjs`'s own footer claims and did not have — that `discover()` can be
 * exercised without a browser — because importing it no longer requires one.
 *
 * IT IS NOT A SILENT SKIP AND MUST NEVER BECOME ONE. Nothing here returns null,
 * degrades, or reports "no browser available" as a state. The same Error, with
 * the same text and the same `exitCode`, is thrown from the first `openBrowser`
 * — which `run.mjs` calls before it judges anything and inside the `try` whose
 * rejection `main().catch` reads. Later, louder, and with its code intact.
 *
 * Memoised on the FAILURE as well as the success: a second `openBrowser` (journey
 * 14 opens its own) must not re-run a resolve that already failed and report a
 * different sentence than the first one did.
 */
let resolved = null;

function requirePlaywright() {
  if (resolved === null) {
    // `require`, not `await import`: playwright ships CommonJS, and its named
    // exports are only sometimes recovered by the ESM-CJS interop — `chromium`
    // came back `undefined` here on the first attempt, which fails much later
    // and much less clearly than a resolve error.
    try {
      const { chromium } = captureRequire("playwright");
      if (!chromium) throw new Error("playwright resolved but exports no `chromium`");
      resolved = { chromium };
    } catch (err) {
      resolved = { why: err && err.message ? err.message : String(err) };
    }
  }
  if (resolved.chromium) return resolved.chromium;
  const e = new Error(
    "playwright is not installed.\n" +
      "  This layer uses the single pinned install in tools/capture.\n" +
      "  remedy: just capture-setup\n" +
      `  (resolver said: ${resolved.why})`,
  );
  e.exitCode = 2;
  throw e;
}

/**
 * Launch one browser for a whole run. Journeys share it; each gets a fresh page.
 *
 * THE PACKAGE AND THE BINARY ARE TWO ARTEFACTS, AND BOTH ABSENCES ARE REFUSALS.
 * Fixing the module-scope throw above exposed the same defect one layer down and
 * it was found by measuring, not by reading: with the pinned package installed
 * and `PLAYWRIGHT_BROWSERS_PATH` naming a bundle built for a different playwright
 * (chromium-1194 where 1.61.1 wants 1228 — exactly the skew
 * `tools/capture/lib/pinned-env.mjs` refuses rather than hashes), `launch()`
 * rejects with playwright's own "Executable doesn't exist … npx playwright
 * install". That error carries no `exitCode`, so `main().catch` fell to its `: 1`
 * branch and a host with no browser reported the same code as a product defect.
 *
 * Measured, before this wrapper:
 *
 *     $ PLAYWRIGHT_BROWSERS_PATH=<bundle for another playwright> \
 *       node tools/journeys/run.mjs --dist <a valid tree> ; echo $?
 *     Error: Executable doesn't exist at …/chromium_headless_shell-1228/…
 *     1
 *
 * The original message is preserved verbatim — it names the exact path and
 * revision, which is the whole diagnosis — and only the classification is added.
 * Nothing is swallowed and nothing degrades: no journey runs, and the run says
 * why.
 */
/**
 * SLOW THE MACHINE DOWN ON PURPOSE, because the interesting reds are the ones
 * that only appear on a slower one.
 *
 * `JOURNEY_CPU_THROTTLE=N` applies CDP `Emulation.setCPUThrottlingRate`, which
 * divides the renderer's and the worker's CPU by N. It is a DIAGNOSTIC knob and
 * it is off unless the variable is set, so an unset run is byte-for-byte the run
 * this file did before.
 *
 * Why this rather than borrowing a runner: the two things that differ between
 * this workstation and the CI host are speed and machine, and speed is the one
 * every fixed wait in this directory is written against. A throttle reproduces
 * the CONDITION; re-running in CI only reproduces the verdict, and a verdict
 * does not say which wait ran out.
 */
export async function applyCpuThrottle(page) {
  const rate = Number(process.env.JOURNEY_CPU_THROTTLE ?? "1");
  if (!(rate > 1)) return;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
}

/**
 * SPACE OUT THE ENGINE'S ANSWERS ON PURPOSE, the other half of a slow runner.
 *
 * `JOURNEY_MESSAGE_GAP_MS=N` delivers the replay worker's messages to the page
 * in their order, each at least N ms after the one before. Like
 * `JOURNEY_CPU_THROTTLE` it is a DIAGNOSTIC knob, off unless set, and an unset
 * run is byte-for-byte the run without it.
 *
 * WHY A SECOND KNOB. The throttle slows every thread by one factor, so it keeps
 * their ORDER: measured 2026-12-05 at throttle 4 and 12, on the demo and on
 * `aztec-testnet-frames`, every session had its shared views mounted, its
 * landing painted and step-forward live by the time `visit` settled, and
 * journey 03 stayed green. The reds the suite gets on CI are about order. A
 * stop is written in several paints, each driven by one of the engine's
 * replies: measured with an in-page observer on the demo, a step wrote
 * `data-step` 5 -> 8 while the address bar still said `t=5`, and published
 * `t=8` ~26 ms later, on the paint the NEXT reply caused
 * (`Hydration.pendingQuery`). Journey 03 read inside that window on a loaded
 * CI runner. Spacing the replies widens every such window to N ms and leaves
 * the order of everything else alone, which is the condition and nothing else.
 */
export async function applyMessageGap(page) {
  const gap = Number(process.env.JOURNEY_MESSAGE_GAP_MS ?? "0");
  if (!(gap > 0)) return;
  await page.addInitScript((ms) => {
    const Base = window.Worker;
    window.Worker = class extends Base {
      set onmessage(handler) {
        let next = 0;
        super.onmessage = (e) => {
          const at = Math.max(performance.now(), next);
          next = at + ms;
          setTimeout(() => handler.call(this, e), at - performance.now());
        };
      }
      get onmessage() {
        return super.onmessage;
      }
    };
  }, gap);
}

export async function openBrowser() {
  const chromium = requirePlaywright();
  let browser = null;
  try {
    browser = await chromium.launch({ chromiumSandbox: false });
    // LAUNCHING IS NOT THE SAME AS LIVING, and the difference cost a CI
    // afternoon. `launch()` resolves as soon as the browser answers once; if
    // the process then DIES — the host killed it, it ran out of memory, its
    // shared-memory mount was too small — the handle is still returned and
    // every later call fails with playwright's own
    //
    //     browser.newPage: Target page, context or browser has been closed
    //
    // which names nothing about why. Measured on run 39400689697: on four of
    // `journeys-bite`'s eight shards that sentence arrived at the FIRST
    // `newPage` of Arm I, and `selftest.mjs` then reported nine arms NEVER RAN
    // — the verdict that means "this arm describes something that is not
    // there", about nine arms that were all perfectly well described. Shards 2
    // and 5 passed the same commit on the same runner, so it is a condition of
    // the host at that moment, not of the tree.
    //
    // So the liveness is PROVED here, where it can still be classified, by
    // doing the smallest thing that needs a live browser. A dead one is a
    // REFUSAL — exit 2, DID NOT RUN — and not a verdict, which is the whole
    // distinction this suite is built on: the host failed to supply an
    // instrument, and nothing was measured. One page per run is the cost.
    const probe = await browser.newPage();
    await probe.close();
    return browser;
  } catch (err) {
    if (browser) {
      // It launched and then did not survive. Say THAT, rather than the
      // "did not launch" sentence below, which would send a reader to
      // `pinned-env.mjs` and a version skew that is not the problem.
      try { await browser.close(); } catch {}
      const e = new Error(
        "the browser launched and then died before it could be used, so nothing\n" +
          "  can be judged. This is NOT a missing or mismatched browser — `launch()`\n" +
          "  succeeded and the process answered; it was gone by the first page.\n" +
          "  On a shared runner the usual cause is the host reclaiming it under memory\n" +
          "  pressure from a neighbouring job, so the same commit passes on a quieter\n" +
          "  one. Check what else was running, and `journeys-bite`'s `max-parallel`.\n" +
          `  (playwright said: ${err && err.message ? err.message : err})`,
      );
      e.exitCode = 2;
      throw e;
    }
    const e = new Error(
      "the pinned browser did not launch, so nothing can be judged.\n" +
        "  The playwright PACKAGE resolved; its BROWSER did not. These are two artefacts\n" +
        "  and a version-matched pair — see tools/capture/lib/pinned-env.mjs, which refuses\n" +
        "  a skew rather than hashing it.\n" +
        "  remedy: run inside the project shell, which supplies both and the fontconfig\n" +
        "          Arm I needs:  nix run .#capture-env -- node tools/journeys/run.mjs …\n" +
        `  (playwright said: ${err && err.message ? err.message : err})`,
    );
    e.exitCode = 2;
    throw e;
  }
}

/**
 * Read the facts a journey judges, out of a live page.
 *
 * Kept in ONE function, and called both before and after an interaction, so a
 * "the position moved" claim compares two readings taken by the same code. Two
 * bespoke readings would let a step that changed nothing look like a step that
 * changed something the second reading happened to spell differently.
 */
export const readFacts = (page) =>
  page.evaluate(() => {
    const root = document.querySelector(".dbg");
    const count = (sel) => document.querySelectorAll(sel).length;
    const text = (sel) => document.querySelector(sel)?.textContent?.trim() ?? null;

    // The marked line is read as a RELATION — its own number and its own text —
    // and never compared against a constant written in a test. The defect this
    // suite was seeded from survived 115 cases whose fixture supplied the line
    // number the cases then asserted back.
    const cur = document.querySelector(".srcline.cur");

    // RENDERED, NOT PRESENT. The source pane holds every document in the bundle
    // at once and hides all but one with CSS (`:target` tabs, so the session
    // stays navigable with scripting off). So `.srcline` counts lines that
    // EXIST, and most of them are `display:none`.
    //
    // The first version of this probe read the first `.srcline` in the DOM and
    // reported `[package]` — the hidden Nargo.toml — for a page that was
    // showing `src/shield.nr` correctly. It called a correct page broken, which
    // is the more expensive direction of wrong: a gate that cries wolf is
    // switched off, and then it is not there for the real one.
    //
    // `checkVisibility` is asked of the element, so `display:none`, zero size
    // and `visibility:hidden` are all one question with one answer.
    const shown = (e) =>
      !!e && typeof e.checkVisibility === "function"
        ? e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        : false;
    const shownDocs = [...document.querySelectorAll(".srcdoc")].filter(shown);

    return {
      // ---- the session's own account of where it is -------------------------
      phase: root?.getAttribute("data-session-phase") ?? null,
      step: root?.getAttribute("data-step") ?? null,
      // WHETHER THAT STEP MEANS ANYTHING — asked of the page, not inferred
      // from the number.
      //
      // `Number(step) > 0` is the sentinel the PRODUCT retired, and
      // `debug.nim` says why in as many words: "step 0 is a real position, so
      // `0` cannot also spell `no position`. The page knows which it is and
      // now says so." It says so in `data-positioned`, and reading the number
      // instead is how this directory kept re-deriving a fact the markup
      // already carries. Measured on the committed corpus: ELEVEN pages are
      // `data-positioned="1"` at `data-step="0"` — every instruction-level
      // chain capture, whose listing starts at step 0 — and the sentinel
      // called all eleven unpositioned.
      positioned: root?.getAttribute("data-positioned") === "1",
      totalSteps: root?.getAttribute("data-total-steps") ?? null,
      trace: root?.getAttribute("data-trace") ?? null,
      // IS THE SCRUBBER STILL WORKING? Written by `publishSeekOutstanding`,
      // which is the scrub queue's own state rather than a guess made from how
      // long `data-step` has held still. Absent on a session that has never
      // been scrubbed, and that reads correctly as "nothing outstanding".
      seekOutstanding: root?.getAttribute("data-seek-outstanding") === "1",

      // ---- the source pane ---------------------------------------------------
      srclines: count(".srcline"),
      // PER DOCUMENT, NOT PER LINE. A line is hidden by its document — the
      // `.srcdoc` alternates the pane is not showing — so visibility is asked
      // once per document and its lines are counted, minus any a `hidden`
      // attribute takes out. Asking every line cost the page about 27 s over
      // one visit to a 70,727-line Starknet session, on every settle poll,
      // which is the instrument slowing the subject it measures. Lines outside
      // any document are still asked one by one.
      srclinesShown: (() => {
        let n = 0;
        for (const doc of document.querySelectorAll(".srcdoc")) {
          if (shown(doc)) n += doc.querySelectorAll(".srcline:not([hidden])").length;
        }
        for (const ln of document.querySelectorAll(".srcline")) {
          if (!ln.closest(".srcdoc") && shown(ln)) n += 1;
        }
        return n;
      })(),
      marked: count(".srcline.cur"),
      markedShown: shown(cur),
      markedNumber: cur?.querySelector(".n")?.textContent?.trim() ?? null,
      markedText: cur?.querySelector(".t")?.textContent ?? null,
      markedDoc: cur?.closest(".srcdoc")?.id ?? null,

      // Which FILE the visitor is looking at, and how many are on screen at
      // once. "The debugger opened on the package manifest" is a statement
      // about this, and the manifest is in the DOM of a correct page too.
      docsShown: shownDocs.length,
      shownDoc: shownDocs.length === 1 ? shownDocs[0].id : null,
      shownDocLabel:
        shownDocs.length === 1
          ? (shownDocs[0].querySelector(".srctab.on")?.textContent?.trim() ?? null)
          : null,
      firstShownLineText:
        [...document.querySelectorAll(".srcline")].filter(shown)[0]?.querySelector(".t")
          ?.textContent?.trim() ?? null,

      // ---- WHERE THE SOURCE PANE IS SCROLLED TO ------------------------------
      //
      // A visitor reported that stepping scrolled the pane on every step and
      // pinned the position to its top edge, and the assertion that would have
      // caught it is a reading of `scrollTop` — NOT "the marked line is
      // visible", which is true of the defect and true of the fix and therefore
      // certifies neither. Journey 13 owns the judgement; this reports the
      // numbers.
      //
      // THE SCROLLER IS FOUND, NOT NAMED. `#pane-editor` is the
      // element the hydration bundle holds and it is NOT where the lines
      // overflow: `.src` is, and on the demo pane the panel has a scroll range
      // of ZERO (539 == 539) while `.src` has 886 against a 512 box. A probe
      // that read the panel's own `scrollTop` would have reported 0 before the fix and
      // 0 after it — a constant, from which any assertion at all can be written
      // green. So this walks out from the marked line and takes the first
      // ancestor that actually scrolls, which is the element the visitor's
      // wheel turns.
      //
      // `sourceInView` is reported and is deliberately NOT the verdict, for the
      // reason above: it is the assertion that passes under both behaviours.
      // HOW MANY REVEALS HAVE RUN, published by `revealCurrentLine` on the pane
      // it reveals into (`#pane-editor`, which is `Ui.editor`).
      //
      // It exists because the reveal's whole policy is to do NOTHING when the
      // position is already on screen — no scroll, no class, no event a restore
      // does not also fire — so on the case the feature exists for there was
      // nothing to observe and a harness could only sleep. `null` before the
      // first reveal, because the exporter does not write the attribute.
      revealSeq: (() => {
        const pane = document.querySelector("#pane-editor");
        const v = pane && pane.getAttribute("data-reveal-seq");
        return v === null || v === undefined ? null : Number(v);
      })(),
      sourceScroll: (() => {
        const pane = document.querySelector("#pane-editor");
        if (!pane || !cur) return null;
        const scrollers = [];
        for (let e = cur; e; e = e.parentElement) {
          const oy = getComputedStyle(e).overflowY;
          if ((oy === "auto" || oy === "scroll") && e.scrollHeight > e.clientHeight + 1) scrollers.push(e);
          if (e === pane) break;
        }
        if (scrollers.length === 0) return { scrollable: false, top: 0, range: 0 };
        const s = scrollers[0];
        const r = s.getBoundingClientRect();
        const top = r.top + s.clientTop;
        const bottom = top + s.clientHeight;
        const cr = cur.getBoundingClientRect();

        // The lines ON SCREEN in this scroller, in document order, so the
        // position's place among them can be stated as an index rather than as
        // a pixel count that means nothing without the line pitch.
        const band = [...document.querySelectorAll(".srcline")].filter((l) => {
          const lr = l.getBoundingClientRect();
          return lr.top >= top - 0.5 && lr.bottom <= bottom + 0.5;
        });
        const numberOf = (e) => e?.querySelector(".n")?.textContent?.trim() ?? null;
        return {
          scrollable: true,
          top: Math.round(s.scrollTop),
          range: Math.round(s.scrollHeight - s.clientHeight),
          boxHeight: Math.round(s.clientHeight),
          lineHeight: Math.round(cr.height),
          // The position's distance from the top and bottom of the box. "Not
          // flush against either edge" is a claim about these two numbers.
          fromTop: Math.round(cr.top - top),
          fromBottom: Math.round(bottom - cr.bottom),
          inView: cr.top >= top && cr.bottom <= bottom,
          onScreen: band.length,
          indexOnScreen: band.indexOf(cur),
          firstOnScreen: numberOf(band[0]),
          lastOnScreen: numberOf(band[band.length - 1]),
        };
      })(),

      // ---- the Values pane ---------------------------------------------------
      // Scoped to `#pane-state`, not to `.strow` document-wide. The transaction
      // page renders the same rows outside the debugger, and a journey that
      // counted both would report a pane that had not changed as one that had.
      //
      // The pane is read as three things and NEVER as an expected value: how
      // many rows it has, what each row's three cells say, and — when it has no
      // rows — the sentence it shows instead. That last field is the whole
      // point of reading the pane here rather than counting rows: "no values"
      // and "the values of some other frame" are the two answers a Values pane
      // can give wrongly, and a row count cannot tell them apart.
      //
      // TWO RENDERINGS OF ONE PANE. Before the session is live the pane is the
      // served markup (`.strow`, `components/debugger.renderState`); once it is
      // live it is CodeTracer's shared State view (Shared-DOM-Front-Ends Q6,
      // `hydrate.mountSharedPanes`), whose rows are `.value-expanded` with
      // `.value-name` / `.value-expanded-text` / `.value-type`, and whose
      // changed value carries `.value-changed`. The reading is the same three
      // cells either way. The shared view has no "appeared" mark, so a mounted
      // row reports `appeared: false`.
      stateRows: document.querySelector("#pane-state .isonim-state")
        ? [...document.querySelectorAll("#pane-state .isonim-state .value-expanded")]
          .filter(shown)
          .map((r) => ({
            name: r.querySelector(".value-name")?.textContent?.trim() ?? "",
            value: r.querySelector(".value-expanded-text")?.textContent?.trim() ?? "",
            type: r.querySelector(".value-type")?.textContent?.trim() ?? "",
            changed: !!r.querySelector(".value-expanded-text.value-changed"),
            appeared: false,
          }))
        : [...(document.querySelector("#pane-state")?.querySelectorAll(".strow") ?? [])]
        .filter(shown)
        .map((r) => ({
          name: r.querySelector(".stname")?.textContent?.trim() ?? "",
          value: r.querySelector(".stval")?.textContent?.trim() ?? "",
          type: r.querySelector(".sttype")?.textContent?.trim() ?? "",
          // WHAT THE LAST MOTION DID TO THIS ROW, as the pane marks it. Read as
          // two independent booleans and not as one tri-state, so a row that
          // somehow carried both classes is visible to a journey rather than
          // being resolved here into whichever the probe happened to test
          // first — the renderer's mutual exclusion is a claim to assert, not
          // an assumption to build the instrument on.
          changed: r.classList.contains("chg"),
          appeared: r.classList.contains("new"),
        })),
      // The sentence in place of rows: the served pane's empty overlay, or —
      // once the shared view is mounted — the caption BlockTracer keeps above
      // it (`renderStateCaption`), when the view has no rows to show.
      // VISIBLE overlays only: the mounted State view keeps its empty-state
      // overlay in the DOM, hidden, while it has rows.
      stateNote: ([...document.querySelectorAll("#pane-state .empty-overlay")].find(shown)
          ?.textContent?.trim()) ||
        (document.querySelector("#pane-state .isonim-state") &&
         ![...document.querySelectorAll("#pane-state .isonim-state .value-expanded")].some(shown)
          ? document.querySelector("#pane-state .livecap .stcap")?.textContent?.trim() ?? ""
          : ""),

      // THE FUNCTION HEADERS THIS PAGE RENDERED, per document, as raw rows.
      //
      // A FACT ABOUT THE FILE and not about the session, which is why it is
      // reported per document rather than resolved here.
      //
      // The justification this comment used to give — `source_document
      // .openAtCurrent` narrows the ACTIVE document to six lines above the
      // position, so at the demo session's later positions `fn main` has
      // scrolled out of the window entirely — NO LONGER HOLDS: that proc is gone
      // and `renderSource` emits every line of every document, so a debug page
      // read once now carries every header. What survives is the weaker and
      // still-true version: which headers a page renders is a property of the
      // PAGE, `windowAround` still narrows the home page's embed, and a probe
      // that resolved "the enclosing function" here would be deciding on one
      // page's behalf.
      //
      // So the rows are handed over and the journey merges what several
      // readings saw. That is also what keeps this the probe's job: headers are
      // observations, "which function is the session in" is a judgement.
      //
      // Noir functions are top-level and do not nest, so a header list plus a
      // line number is enough to answer it. A brace matcher would be more
      // general and would also be a second, subtler thing to be wrong about
      // inside a function that is supposed to assert nothing.
      fnHeaders: Object.fromEntries(
        [...document.querySelectorAll(".srcdoc")].map((d) => [
          d.id,
          [...d.querySelectorAll(".srcline")]
            .map((ln) => ({
              n: Number(ln.querySelector(".n")?.textContent?.trim() ?? -1),
              t: ln.querySelector(".t")?.textContent ?? "",
            }))
            .filter((r) => /^\s*(pub\s+)?(unconstrained\s+)?fn\s+[A-Za-z_]/.test(r.t))
            .map((r) => ({
              n: r.n,
              name: (r.t.match(/fn\s+([A-Za-z_]\w*)/) ?? [null, null])[1],
            })),
        ]),
      ),

      // The last row each document rendered, so a consumer can bound the final
      // function without inventing an end for it.
      docLastLine: Object.fromEntries(
        [...document.querySelectorAll(".srcdoc")].map((d) => {
          const rows = [...d.querySelectorAll(".srcline")];
          return [
            d.id,
            rows.length
              ? Number(rows[rows.length - 1].querySelector(".n")?.textContent?.trim() ?? -1)
              : -1,
          ];
        }),
      ),

      // ---- the omniscience overlay -------------------------------------------
      // Read out of the SHOWN document only, and per line. The source pane holds
      // every document in the bundle at once and hides all but one, so a
      // document-wide count would report the values of a file the visitor is not
      // looking at — the same trap `shownDocs` above exists for.
      //
      // Reported as (line number, label texts), never as an expected value. The
      // question a journey asks of this is whether it CHANGES with the position
      // and whether the lines it lands on are the lines of the function the
      // session is in; both are relations between two readings of the page, and
      // neither is a number written in a test.
      //
      // `.fv` and not `.ann`: one `.ann` span holds a line's whole run of
      // labels, so reading its `textContent` would concatenate them and make
      // "three labels" and "one label spelling all three" indistinguishable.
      // `.fv` is one chip, and now every `.fv` is a label: the `+N` elision
      // pill this reading used to separate out is gone, along with the width
      // budget that produced it (see the "Why there is no width budget here"
      // header in `client/src/debugger/flow_view.nim`).
      //
      // Filtered by `shown`, which is load-bearing here rather than tidy: every
      // pass the window carries is in the markup at once and the stylesheet
      // shows one. Reading the DOM instead of the render would report every
      // pass's values on screen simultaneously.
      flowLines: shownDocs.length === 1
        ? [...shownDocs[0].querySelectorAll(".srcline")]
            .map((ln) => ({
              n: Number(ln.querySelector(".n")?.textContent?.trim() ?? -1),
              // Every `.fv` on the row, with no exclusion. There used to be
              // one — `.fv.fvmore`, the `+N` count of the values that did not
              // fit — and its removal is why `labels` and `values` now have
              // the same selector as each other and as the page.
              labels: [...ln.querySelectorAll(".fv")]
                .filter(shown)
                .map((a) => a.textContent.trim())
                .filter(Boolean),
              // The VALUE half of each label, read from the `.fvv` spans rather
              // than by splitting the label's text on a separator.
              //
              // Structural because the split is not reliable and the failure it
              // has to catch is exactly the one a split misses: a renderer that
              // produced the empty string for a kind it did not recognise emits
              // `x=` for a scalar — which any split notices — and `x=[, , ]` for
              // an array of them, which has a non-empty right-hand side and
              // reads as a value. `renderAnnotations` puts the value, and only
              // the value, in `.fvv`, so this is the same string the stylesheet
              // draws at full strength.
              values: [...ln.querySelectorAll(".fv")]
                .filter(shown)
                .map((a) =>
                  [...a.querySelectorAll(".fvv")].map((v) => v.textContent).join(""),
                ),
              // Kept as a field, and kept EMPTY, on purpose. A journey that
              // asserted `pills.length === 0` must keep meaning that, and a
              // reading that dropped the key would make such an assertion pass
              // against `undefined.length` errors or silently against nothing.
              // If a `+N` ever comes back this reports it.
              pills: [...ln.querySelectorAll(".fvmore")]
                .filter(shown)
                .map((a) => a.textContent.trim())
                .filter(Boolean),
            }))
            .filter((r) => r.labels.length > 0 || r.pills.length > 0)
        : [],

      // ---- the stepping controls --------------------------------------------
      controlsLive: count(".dcbtn:not(.off)"),
      controlsInert: count(".dcbtn.off"),
      buttons: count("button"),

      // ---- THE TIMELINE'S PLAYHEAD -------------------------------------------
      //
      // WHY THIS FACT EXISTS AT ALL. It did not, and the cost is on the record:
      // `projectControls` read the store's `rrTicks` as a position and
      // `positioned` as `step > 0`, so a session the engine had parked on tick 0
      // drew 48 ticks with NOT ONE of them marked — no playhead, on a page whose
      // served frame had just drawn one on its correct tick. Nothing in this
      // directory could see it, because nothing in this directory read a tick.
      // Journey 06's header recorded the landing as an observation it chose not
      // to assert, and its one implication was guarded by `step > 0` — false
      // exactly when the defect was present.
      //
      // THREE NUMBERS, NOT ONE, AND THE POINT IS THE RELATION BETWEEN THEM.
      //
      //   ticks  how many the control drew. 48 is `session_view.TimelineTicks`
      //          and is a fixed number by design (a filled bar would need a
      //          per-render `style`, which `tools/design/check-tokens.mjs` A5
      //          refuses), so a count that is not 48 is a control that is not
      //          this control.
      //   at     WHICH tick carries the playhead — 1-based, matching
      //          `markedTick`'s own numbering, and 0 for "no playhead drawn".
      //   on     how many carry the elapsed run BEHIND the playhead.
      //
      // Either of the last two alone is forgeable. A renderer that marked tick 1
      // always satisfies "a playhead exists"; a progress bar with no playhead at
      // all satisfies "the elapsed run grows". Together with the session's own
      // `step`/`totalSteps` they are not: `at` must be the tick that step names
      // and `on` must be exactly the ticks before it, so a step of 128 in a
      // 1315-step trace has to put `.at` on tick 5 of 48 with 4 ticks elapsed,
      // and there is no single wrong answer that satisfies both.
      //
      // `atCount` is separate from `at` deliberately. `at` is a `findIndex` and
      // would report the FIRST of several marked ticks as though it were the
      // only one — resolving a control that had drawn two playheads into a
      // reading that looks correct. The judgement "exactly one" belongs to a
      // journey; this reports what is there.
      //
      // `null` when there is no track, never a zero-filled record: a page with
      // no timeline and a timeline with no playhead are different statements,
      // and a consumer that could not tell them apart would assert over the
      // first believing it was judging the second.
      timeline: (() => {
        const track = document.querySelector(".dctl");
        if (!track) return null;
        const ticks = [...track.querySelectorAll(".tick")];
        return {
          ticks: ticks.length,
          at: ticks.findIndex((t) => t.classList.contains("at")) + 1,
          atCount: ticks.filter((t) => t.classList.contains("at")).length,
          on: ticks.filter((t) => t.classList.contains("on")).length,
          // The affordance, beside the readout, because the two are stamped by
          // different builds: `components/debugger` renders the track on every
          // build and `hydrate.markScrubberSeekable` adds the gesture on the one
          // that can honour it. A journey comparing the served frame with the
          // hydrated one needs both halves from one reading.
          seekable: track.classList.contains("seekable"),
          role: track.getAttribute("role"),
        };
      })(),

      // ---- the frame at large -----------------------------------------------
      paneTitles: [...document.querySelectorAll(".lm_title")].map((e) => e.textContent.trim()),
      reasonText: text(".reason"),
      engineNotice: text("#dbg-engine-failure") ?? "",
      // Set by the product's engine deadline only (`hydrate.nim`): the opening
      // stage it found. See `deadlineStageIsWork` for how a journey reads it.
      engineDeadlineStage: root?.getAttribute("data-engine-deadline-stage") ?? "",
      positionNotice: text("#dbg-position-notice") ?? "",

      // ---- rendered vs DOM text; see the header ------------------------------
      visibleText: (document.body?.innerText ?? "").trim().length,
      domText: (document.body?.textContent ?? "").trim().length,

      // ---- the address bar ---------------------------------------------------
      urlPath: location.pathname,
      urlQuery: location.search,
    };
  });

/**
 * Navigate, wait for a condition, and hand back the facts plus the page.
 *
 * `settle` is a predicate over the facts rather than a fixed sleep. A fixed
 * sleep is how a suite comes to measure the machine it runs on; a predicate
 * that never fires is a timeout, and a timeout is reported as one rather than
 * as a product failure — Verification-Harness-Traps.md §3: "a timeout is a
 * symptom, not a diagnosis".
 */
/**
 * The same page, with SCRIPTING OFF — the served frame and nothing else.
 *
 * This exists for exactly one comparison and should not be reached for by
 * anything else. `just export` ships a build with no JS at all, and on the
 * hydrated build the served frame is still what a reader sees until the bundle
 * runs; the source pane opens at the position on that frame through `autofocus`
 * on the marked row plus a `scroll-margin-block-start`, with no code involved.
 *
 * Turning scripting off is the only way to read what THAT mechanism did on its
 * own. With the bundle running, the hydrated reveal has already had its say by
 * the time any probe can look, and the two would be indistinguishable — which is
 * precisely the confusion a journey about their interaction must not be built
 * on.
 *
 * It returns facts only. There is no settling to do: nothing on this page will
 * ever change.
 */
export async function visitWithoutScript(browser, origin, path, { timeoutMs = 45000 } = {}) {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto(origin + path, { waitUntil: "load", timeout: timeoutMs });
  // The READING is a round trip and must see the settled layout rather than race it.
  // So: the fonts, then the autofocus scroll, then a layout that reads the same three
  // times running. Nothing on this page changes after that (no script runs).
  await page.evaluate(() => document.fonts.ready.then(() => true));
  // Three equal readings can all come BEFORE the autofocus scroll on a busy host, and
  // then a page that opens at its position reads as standing at the top. So the scroll
  // is waited for by what causes it: the element has the focus. Not asked of a hidden
  // element, nor of a URL with a fragment target; the browser autofocuses neither.
  const focusBy = Date.now() + 10000;
  const focusLanded = () =>
    page.evaluate(() => {
      const el = document.querySelector("[autofocus]");
      if (!el || !el.checkVisibility() || document.querySelector(":target")) return true;
      return document.activeElement === el;
    });
  while (!(await focusLanded()) && Date.now() < focusBy) {
    await page.waitForTimeout(100);
  }
  const { value: facts } = await waitForStable(page, readFacts, {
    samples: 3,
    intervalMs: 100,
    budgetMs: 10000,
  });
  await context.close();
  return facts;
}

// ---------------------------------------------------------------------------
// THE RUN-WIDE UNCAUGHT-ERROR REGISTER
//
// Every uncaught exception thrown by any page this suite loads is recorded
// here, whatever the journey that loaded it went on to assert. `run.mjs` reads
// it after the last journey and fails the run over it.
//
// ## Why a register, and not one more assertion
//
// `pageErrors` has been returned by `visit` from the beginning, and four of the
// thirty-one journeys assert it is empty. The other twenty-seven load pages
// too, and for them an uncaught exception was simply not a result: it was
// collected, handed back, and dropped on the floor.
//
// That is how SEVEN uncaught errors per load survived on the FeeJuice
// transaction — the busiest page in the corpus and the one the product is
// demonstrated on — for as long as anyone had been looking at it. `renderSource`
// threw on a four-megabyte document, the exception unwound out of `renderPanes`
// before the call-trace pane was written, and EVERY live pane stayed
// unhydrated. Nothing went red, because the journeys that load that page assert
// what is in the DOM, and the DOM still held the correct STATICALLY exported
// markup underneath. A page that throws its way out of hydration and a page
// that hydrated perfectly are the same page to a DOM query.
//
// So the check may not be opt-in. An assertion each journey has to remember is
// an assertion that will be missing from the journey that needed it, which is
// exactly the shape of what happened. This one cannot be forgotten: it is
// wired into the act of loading a page, and a journey gets it by existing.
//
// ## The stack, not just the message
//
// The handler used to keep `e.message` alone. "Maximum call stack size
// exceeded" names no file, no function and no line, and it is the same string
// for every possible cause — so the one artefact that says WHERE was being
// discarded at the moment of capture. The stack is kept now, and the gate
// prints the first one in full, because the count tells you there is a defect
// and only the stack tells you which.
export const UNCAUGHT = [];

/** Forget everything recorded so far. For the harness's own self-tests. */
export function resetUncaught() {
  UNCAUGHT.length = 0;
}

export async function visit(
  browser,
  origin,
  path,
  {
    settle = null,
    timeoutMs = 45000,
    // THE SETTLE BUDGET IS NOT THE NAVIGATION TIMEOUT, and it must OUTLIVE the
    // product's own watchdog.
    //
    // These were one number, 45000, and that is exactly `EngineDeadlineMs` in
    // `client/hydrate/hydrate.nim:83`. The watchdog is armed during bundle
    // startup — before `page.goto(…, {waitUntil:"load"})` resolves — so the two
    // countdowns start within milliseconds of each other with the SAME budget,
    // and the product's fires first. `h.fail` then calls `markUnavailable`,
    // which resets `data-session-phase` to `spFetching`: the phase a session
    // that is still ARRIVING also carries. So the harness gave up at the moment
    // the state it was reading had just been tidied, and "the engine is still
    // coming at 45s" and "the engine failed at 45s" produced the same reading.
    //
    // Above it, deliberately, rather than below. Below would make the harness
    // give up first and report a timeout of its own, which is a different way
    // of not knowing. Outliving the watchdog means the failure has ALREADY been
    // written by the time this loop ends, and `facts.engineNotice`
    // (`#dbg-engine-failure`, read by `readFacts`) then carries the product's
    // own sentence naming which of the two faults it was — the engine never
    // loaded, or it loaded and refused the container.
    //
    // THE GENERAL RULE, because "keep the harness budget under the product's"
    // is NOT one and stating it as one would get this line "fixed" back:
    //
    //   BELOW the product's deadline when you need to catch the condition
    //   BEFORE the product tidies it away. A cleared spinner, a reset phase, a
    //   pane the product blanked on giving up — sample after that and you read
    //   the tidy-up and call it success. This is a false PASS and it is
    //   invisible in a green run.
    //
    //   ABOVE it when the product WRITES ITS OWN FAILURE RECORD and you want to
    //   read that record. Giving up first only tells you that you gave up
    //   first; outliving it tells you what happened, in the product's own
    //   words.
    //
    // Which one applies is decided by ONE question — does the product leave
    // evidence behind when its deadline fires? Here it does (`h.fail` ->
    // `#dbg-engine-failure`), so above. Where it does not, go below.
    //
    // 60s = EngineDeadlineMs + 15s. The margin is for the watchdog's own
    // handler to run and paint, not for more waiting.
    settleMs = 60000,
    initScript = null,
    viewport = null,
    // HOLD A SUBRESOURCE IN FLIGHT, so the state before it arrives stops being
    // a window and becomes the page.
    //
    // Some claims are ABOUT the interval during a download — §6.3's "a shared
    // link opens at the position rather than at the start with a visible jump"
    // is judged on what the visitor has while the 18 MB engine is still coming.
    // That interval is real and it is short, and a probe that merely reads
    // EARLY is sampling a race: measured on the deep capture, `announceLanding`
    // has marked the served rows by 155–212 ms and hydration repaints the pane
    // from the live producer at 2.3–2.7 s. A read placed between them lands on
    // either side depending on the machine, and journey 26 was doing exactly
    // that — 20 runs on one unchanged tree gave 14 red and 6 green, with the
    // SUBJECT itself moving (step 58 on 12 runs, step 59 on 8) because the two
    // producers number their rows differently.
    //
    // Holding the request removes the deadline instead of racing it: the
    // handler is never resolved, so the resource stays in flight, the product
    // stays in the state the claim is about, and the read has no deadline to
    // beat. This is NOT the same as blocking or failing the request — an abort
    // makes the product take its FAILURE path (`h.fail` -> `markUnavailable`),
    // which is a third state and not the one under test.
    //
    // The held request is released when the page closes; `page.close()` returns
    // in 2–5 ms with three engine requests outstanding.
    holdRoutes = null,
    // OPEN THE PAGE IN THIS CONTEXT, so it shares the context's storage with a
    // page the journey already drove (journey 22: a preset chosen on
    // /settings, then the debug route that reads it). Through `visit` rather
    // than `context.newPage()`, so the page carries the console buffer the
    // attributed waits read, and the diagnostic knobs.
    context = null,
  } = {},
) {
  // A VIEWPORT ONLY WHEN THE CALLER NAMES ONE, and then it is a fact about the
  // run rather than the launcher's default. It matters for anything read out of
  // a container query: the inline values overlay publishes every pane width's
  // answer at once and the stylesheet picks one, so "how many values are on
  // screen" is a question about a width, and a journey that did not state its
  // width would be measuring whichever one Playwright shipped with. Journeys
  // that name none are byte-for-byte unaffected.
  const page = context
    ? await context.newPage()
    : viewport
      ? await (await browser.newContext({ viewport })).newPage()
      : await browser.newPage();
  await applyCpuThrottle(page);
  await applyMessageGap(page);
  // BEFORE `goto`, which is the only moment that is any use: a route registered
  // after navigation would be installed around a request already in progress.
  for (const pattern of holdRoutes ?? []) {
    // Deliberately never resolved — not `abort()`, not `fulfill()`. See the
    // option's header for why a failure is a different state from a delay.
    await page.route(pattern, () => {});
  }
  const pageErrors = [];
  const consoleErrors = [];
  const consoleLines = [];
  // `pageErrors` keeps the MESSAGES, unchanged, because journeys assert on it
  // and several join it into their own failure text. The register beside it
  // keeps the message AND the stack AND the page that produced them, which is
  // what makes the run-wide gate able to name a culprit rather than a count.
  page.on("pageerror", (e) => {
    const message = String(e && e.message ? e.message : e);
    pageErrors.push(message);
    UNCAUGHT.push({
      url: origin + path,
      path,
      message,
      stack: (e && e.stack ? String(e.stack) : "").trim(),
    });
  });
  // EVERY LINE, not only the errors — this filter threw away the product's one
  // diagnostic channel.
  //
  // It kept `type() === "error"` and dropped the rest, and the rest is not
  // noise. Measured on one debug route, load only, no stepping: 1099 console
  // messages, of which 23 `log`, 355 `warning`, 721 `info`, and ZERO errors.
  // Everything this filter admitted was empty and everything it rejected was
  // the session describing itself.
  //
  // Two things in there are directly useful to the settle problem this file has
  // elsewhere. The hydration bundle emits `[PIPELINE]` lines — 12 fired in that
  // run, including `updateDebuggerPosition: … setting rrTicks=…` — and the
  // replay engine logs its DAP traffic, `stopped` and `stackTrace` among it. A
  // `stopped` event is the signal a stepping journey actually wants, and it was
  // being discarded by severity while the journeys waited on durations instead.
  //
  // The strings are char-array encoded in the generated `hydrate.js`, which is
  // why a source grep for `console.log` over `client/**/*.nim` finds nothing
  // and why "the product emits no console output" was believed and repeated.
  // It is captured here so the next person can look rather than grep.
  //
  // `consoleErrors` is unchanged and still error-only: callers assert on it.
  page.on("console", (m) => {
    const text = m.text().slice(0, 300);
    consoleLines.push({ type: m.type(), text });
    if (m.type() === "error") consoleErrors.push(text);
  });
  // ATTACHED TO THE PAGE, so a helper that only receives `page` can wait on the
  // product's own announcements. `walk(page)`, `stepOnce(page, before)` and the
  // rest take no visit result, and threading one through every signature to
  // reach a buffer is churn that would put people off using it.
  page.__ctConsole = consoleLines;

  // INSTALLED BEFORE ANY PAGE SCRIPT RUNS, which is the only moment that is any
  // use: the hydration bundle constructs its worker during its own startup, so
  // a wrapper added after navigation would be installed around a `Worker` that
  // had already been built and would observe nothing.
  //
  // It exists because some claims are not visible in the DOM at all. "The click
  // painted a mark" and "the click painted a mark AND told the engine" render
  // identically, and the second is the one a breakpoint journey depends on —
  // the build this repository shipped for months painted nothing and sent
  // nothing, and a DOM-only instrument would have called a mark-only
  // implementation correct. Journeys that need no such reading pass nothing
  // and are byte-for-byte unaffected.
  if (initScript) await page.addInitScript(initScript);

  await page.goto(origin + path, { waitUntil: "load", timeout: timeoutMs });

  let settled = settle === null;
  let timedOut = false;
  if (settle) {
    const deadline = Date.now() + settleMs;
    for (;;) {
      if (settle(await readFacts(page))) {
        settled = true;
        break;
      }
      if (Date.now() > deadline) {
        timedOut = true;
        break;
      }
      await page.waitForTimeout(250);
    }
  }

  return {
    page,
    facts: await readFacts(page),
    pageErrors,
    consoleErrors,
    consoleLines,
    settled,
    timedOut,
  };
}

// ---------------------------------------------------------------------------
// BRINGING A SESSION UP: live, or the product's own verdict, and nothing else
//
// A session that is opening ends in one of two states the product writes
// itself: LIVE (`phase=ready` with live controls), or GIVEN UP, when its engine
// deadline (`EngineDeadlineMs`, 45 s, `client/hydrate/hydrate.nim`) passes
// first and the page says why in `#dbg-engine-failure`, with the opening stage
// it found in `data-engine-deadline-stage`. `comeUp` waits for one of the two
// and reports which. It does not race the product with a clock of its own:
// `visit`'s 60 s settle bound did, and a session still being painted live at
// 61.8 s (measured: the 130-frame Starknet session at half a core) read as one
// that never came up.
//
// A DEADLINE THAT FOUND THE ENGINE STILL WORKING IS NOT A VERDICT ON THE
// SESSION. Stages `osDownloadingTrace` .. `osPositioning` mean the engine was
// reached, nothing was refused, and it had not finished. On a starved host
// that is the expected reading, not a defect: measured on arch (32 CPUs), the
// deepest Starknet session is live in 16.3 s unloaded, 53.0 s capped at one
// core, and given up at `osOpeningTrace` at half a core; the CI runner that
// went red ran the engine arm 5-10x slower than its green runs. Such a subject
// is UNJUDGED (`outcome: "slow-host"`), and the journey says DID NOT RUN.
// `osEngineNotLoaded` and `osRefused` are things that went wrong, and so is a
// deadline that never wrote its verdict: those are `outcome: "failed"`.
//
// COME_UP_BOUND_MS is a hang guard, not a budget. The budget is the product's
// 45 s; the guard only has to outlive it plus the paint that follows, which
// took up to 17 s on a starved host (61.8 s from navigation, above). 180 s is
// three times the longest terminal state measured.
export const COME_UP_BOUND_MS = 180000;

/** Deadline stages in which the engine was reached and was still working. */
const WORKING_STAGES = new Set([
  "osDownloadingTrace",
  "osStartingEngine",
  "osHandshaking",
  "osOpeningTrace",
  "osPositioning",
]);

/** True when the product's deadline found the engine still working. */
export function deadlineStageIsWork(stage) {
  return WORKING_STAGES.has(stage);
}

/**
 * Open a debug route and wait for the session to come up, or for the product
 * to give up. Returns `visit`'s result plus `outcome` ("live" | "slow-host" |
 * "failed"), `ms` from navigation to that state, and `why` (one line).
 */
export async function comeUp(browser, origin, path, opts = {}) {
  const t0 = Date.now();
  const isLive = (f) => f.phase === "ready" && f.controlsLive > 0;
  const v = await visit(browser, origin, path, {
    settleMs: COME_UP_BOUND_MS,
    ...opts,
    settle: (f) => isLive(f) || f.engineDeadlineStage !== "" || f.engineNotice !== "",
  });
  const ms = Date.now() - t0;
  const f = v.facts;
  const host = `load ${loadavg()[0].toFixed(1)} on ${cpus().length} CPUs`;
  let outcome;
  let why;
  if (isLive(f)) {
    outcome = "live";
    why = `live after ${(ms / 1000).toFixed(1)} s (${host})`;
  } else if (deadlineStageIsWork(f.engineDeadlineStage)) {
    outcome = "slow-host";
    why =
      `the product's engine deadline passed at ${f.engineDeadlineStage} with nothing refused, ` +
      `${(ms / 1000).toFixed(1)} s after navigation (${host})`;
  } else {
    outcome = "failed";
    why = f.engineDeadlineStage
      ? `the product gave up at ${f.engineDeadlineStage}: ${f.engineNotice.slice(0, 160)}`
      : f.engineNotice
        ? `the engine failed: ${f.engineNotice.slice(0, 160)}`
        : `neither live nor given up after ${(ms / 1000).toFixed(1)} s, past the product's own deadline (phase=${f.phase}, ${host})`;
  }
  return { ...v, outcome, ms, why };
}

// ---------------------------------------------------------------------------
// WAITING ON WHAT THE PRODUCT SAYS, rather than on what the DOM has become.
//
// The hydration bundle announces its own pipeline on the console, and until
// this layer stopped filtering by severity nobody could see it. Two lines
// matter here, both measured firing in a live session:
//
//   [PIPELINE] updateDebuggerPosition: storeId=1 setting rrTicks=1 (was 0)
//              file=/aztec/0x….avm line=5
//   [PIPELINE] updateLocals: setting 5 variables
//
// WHY THIS BEATS POLLING THE DOM FOR A CHANGE, which is what the step waits in
// journeys 03, 09 and 16 did. They loop until `step` or `markedNumber` differs
// from before, so they cannot tell "the engine has not answered yet" from "the
// engine answered and the position legitimately did not move" — two steps
// landing on one line, a step at the end of a range. The first is a wait, the
// second is a RESULT, and a loop that treats them alike spins its full 15s and
// then hands back the reading it started with.
//
// `updateDebuggerPosition` is emitted on every stop whether or not anything
// moved, and it carries the tick, the file and the line. So the wait becomes
// "the engine answered this gesture" and the ASSERTION becomes "and here is
// what moved" — which is the separation these journeys were written to have.
// ---------------------------------------------------------------------------

/** How many console lines have been seen. Take before a gesture. */
export function consoleMark(page) {
  return (page.__ctConsole || []).length;
}

/**
 * Wait for a console line matching `test` to arrive AFTER `sinceIndex`.
 *
 * Returns the line, or `null` on timeout — never throws, because a timeout is a
 * result the caller has to be able to report. It DOES throw when no buffer is
 * attached, which is not the same thing: that means the page did not come from
 * `visit()` and the wait would silently be a no-op, which is the shape of check
 * that passes by not running.
 */
export async function waitForConsoleLine(page, test, { sinceIndex = 0, budgetMs = 20000 } = {}) {
  const buf = page.__ctConsole;
  if (!buf) {
    throw new Error(
      "waitForConsoleLine: no console buffer on this page — it did not come from visit()",
    );
  }
  const deadline = Date.now() + budgetMs;
  // THE CURSOR ADVANCES. It used to restart at `sinceIndex` on every poll, so
  // each 100 ms tick re-tested every line already rejected — quadratic in the
  // number of lines the page produces while the wait is open.
  //
  // That was affordable when this buffer's own comment was written and it is
  // not now, and the difference is this campaign's doing. The figure recorded
  // there is "1099 console messages" for one debug route, load only. MEASURED
  // today on a chain capture the engine can now OPEN: 10,025 lines at landing
  // and ~7,600 per step, nearly all of them the replay engine's own INFO and
  // WARN lines (`expr_loader.rs`, `db.rs`, `trace_reader.rs`,
  // `flow_preloader.rs`) — the engine doing the work that re-recording the
  // corpus made possible. Rescanning that from the start, ten times a second,
  // is tens of millions of `includes` in the driver, on the same machine the
  // browser is trying to paint on.
  //
  // IT IS AN EFFICIENCY FIX AND NOTHING MORE, and that is worth saying because
  // the first draft of this comment claimed otherwise. A nine-position walk of
  // `aztec-testnet-frames/0x00689495…` reads five Values rows at 7 positions
  // when it is driven with no console listener of its own and at 1 position
  // when a second listener is attached beside this buffer's — so driver-side
  // console work really can starve the page at this volume. But making this
  // scan linear did NOT move that walk: 1 of 9 before, 1 of 9 after. Whatever
  // is costing `a-motion-says-which-values-it-changed`'s chain arm its Values
  // rows, it is not this loop, and the measurement that would have shown it is
  // a walk driven exactly as that journey drives it rather than one with an
  // extra listener in it.
  //
  // Every line is still tested, exactly once, and the answer is unchanged.
  let i = sinceIndex;
  for (;;) {
    for (; i < buf.length; i += 1) {
      if (test(buf[i].text)) return buf[i].text;
    }
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(100);
  }
}

/** The engine answered a gesture with a position. */
export const POSITION_ANSWERED = (t) => t.includes("[PIPELINE] updateDebuggerPosition:");

/** The engine answered a position with its locals. */
export const LOCALS_ANSWERED = (t) => t.includes("[PIPELINE] updateLocals:");

/**
 * Poll `readFacts` until `test` holds. Returns the facts either way, plus
 * whether the condition was reached — never a bare boolean, because a caller
 * that times out still has to report WHAT it saw.
 */
export async function waitForFacts(page, test, budgetMs = 8000) {
  const deadline = Date.now() + budgetMs;
  let facts = await readFacts(page);
  while (!test(facts) && Date.now() < deadline) {
    await page.waitForTimeout(100);
    facts = await readFacts(page);
  }
  return { facts, reached: test(facts) };
}

/**
 * The sentence the Values pane shows while it is waiting for this position's
 * reply — `live_locals.ReadingNote`, verbatim but for the ellipsis, which is
 * matched by `includes` rather than compared so the harness does not depend on
 * the exact character.
 */
export const VALUES_PENDING_NOTE = "Reading the values at this position";

/**
 * Wait for the Values pane to hold an ANSWER for where the session now stands.
 *
 * WHY A SEPARATE WAIT, WHEN THE POSITION HAS ALREADY BEEN WAITED FOR. Because
 * they are two replies and only the first one is what `POSITION_ANSWERED`
 * reports. `StateVM`'s auto-load effect issues more than one `ct/load-locals`
 * per move — `live_locals.nim`'s "THE FLICKER" header says so and says why —
 * and a reading taken when the position lands catches the pane mid-sentence.
 *
 * MEASURED on `aztec-testnet-frames/0x00689495…`, a nine-position walk driven
 * exactly as journeys 07 and 16 drive one:
 *
 *   read at the position answer        1 position of 9 had rows
 *   …and the log at the other eight    `updateLocals: setting 5 variables`
 *                                      with the pane reading the pending
 *                                      sentence and 0 rows
 *   read after this wait               9 of 9, five rows each, 1.1s later
 *
 * So the eight zeroes were not the product losing an answer and not the engine
 * failing to give one — `a-motion-says-which-values-it-changed`'s header
 * records both of those being ruled out, and the one reading it was missing is
 * the line above. THE PRODUCT IS CORRECT AND THE WALK WAS EARLY.
 *
 * THIS IS NOT "WAIT LONGER UNTIL IT PASSES", which that header rightly refuses.
 * The predicate is the pane's own two terminal states — it has rows, or it is
 * saying something that is not "I am still reading" — so a pane that genuinely
 * has no values here settles on its sentence and this returns immediately with
 * `reached` true. A pane that never leaves the sentence times out, and the
 * caller gets `reached: false` to report as the failure it is.
 */
export async function waitForValuesSettled(page, budgetMs = 15000) {
  return waitForFacts(
    page,
    (f) => (f.stateRows?.length ?? 0) > 0 || !(f.stateNote ?? "").includes(VALUES_PENDING_NOTE),
    budgetMs,
  );
}

/**
 * The tick of the LAST position the page has already answered, or null.
 *
 * WHY A GESTURE CANNOT BE MARKED AGAINST A TALKING PAGE. `consoleMark` takes
 * the buffer's length, the gesture is made, and the next `POSITION_ANSWERED`
 * line after that mark is read as the gesture's answer. If the LANDING is
 * still answering — `goLive` publishes `phase === "ready"` with the controls,
 * not with the engine's reply — then the first line after the mark is the
 * landing's, `tickOf` gives the tick the session is ALREADY on, and
 * `waitForFacts(step === tick)` is satisfied before the gesture has been
 * answered at all. The reading that follows is of the position the page was
 * at when it was clicked.
 *
 * MEASURED on `/demo/tx/0x0baa77f7…/debug` with `JOURNEY_CPU_THROTTLE=4`:
 * clicking at `ready` reported "did not move" in 1 of 4 runs, and 2 of 5 on a
 * second pass; unthrottled it is 6 of 6; and clicking then sleeping 3s before
 * reading is 6 of 6 AT throttle 4, which is what says the click was never the
 * problem. On CI it took `stepping-moves-the-position` red twice, on a
 * different arm each time.
 *
 * A QUIESCENCE WAIT WAS TRIED FIRST AND IS NOT ENOUGH, which is worth saying
 * because it is the obvious answer. "No position line for 700ms" is trivially
 * true at a handover that has not started talking yet, and requiring one line
 * first still fails: `aztec-testnet-frames/0x00689495…` takes about nine
 * seconds to answer its landing and emits ~7,600 console lines doing it, with
 * gaps. Measured after that repair, the REAL arm still failed 1 run in 2.
 *
 * So the answer is ATTRIBUTED rather than waited for. The caller records the
 * tick the page has already reached, and then accepts only a line that names
 * a DIFFERENT one. A landing echo is skipped because it repeats a tick that
 * was already current; the gesture's own answer is not.
 *
 * AND A STEP THAT DOES NOT MOVE IS STILL REPORTED AS ONE. `stepOnce`'s own
 * comment refuses "wait for `step` to differ" because a step that lands where
 * it started is a RESULT. It still is: at the end of a trace no differing
 * tick arrives, the bounded wait runs out, and the verdict is taken from the
 * facts exactly as before — unchanged, and red. What changed is only which
 * line is allowed to end the wait.
 */
export function lastPositionTick(page) {
  const buf = page.__ctConsole;
  if (!buf) {
    throw new Error(
      "lastPositionTick: no console buffer on this page — it did not come from visit()",
    );
  }
  for (let i = buf.length - 1; i >= 0; i -= 1) {
    if (POSITION_ANSWERED(buf[i].text)) return tickOf(buf[i].text);
  }
  return null;
}

/** The tick `updateDebuggerPosition` says it moved to, or null. */
export function tickOf(positionLine) {
  const m = positionLine && positionLine.match(/rrTicks=(\d+)/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// WAITING FOR THE STATE A READING IS ABOUT.
//
// `visit`'s `settle` (`phase === "ready" && controlsLive > 0`) says the engine
// has answered and SOME control is live. It does not say that the rendering a
// journey goes on to judge has been written. One unledgered red per CI run,
// each time in a different journey, came from that gap. The journeys acted
// before the live session had settled:
//
//   * CodeTracer's shared views mount a moment AFTER `ready`. Until they do,
//     the served rows are on screen, and a reading falls back to them
//     (journey 25, c2f779bd; journey 12's event log).
//   * A stop writes `data-step` and the panes in one render, and the address
//     bar's `t=` on the NEXT PAINT (`Hydration.pendingQuery`). A reading taken
//     when the step changes can still see the old URL (journey 03).
//   * A gesture on a control that still carries `.off` is dropped without a
//     sound (`canAct`), and `controlsLive > 0` says nothing about WHICH control
//     is live (journey 22's chord).
//
// Each helper below waits for one such state by its own predicate, with a
// budget that is a tolerance for the runner and nothing else, and returns
// whether it was reached instead of throwing — the caller's assertion is what
// names a failure. None of them sleeps.
// ---------------------------------------------------------------------------

/**
 * How long a settled session gets to mount a shared view.
 *
 * 45 s is journey 09's measured budget for the same event (`ENGINE_ANSWER_MS`:
 * `ready` to the first `.calltrace-call-line` was 1.4–1.5 s idle and 15 s ran
 * out on a loaded CI runner), first lifted out of journey 25 by c2f779bd. Once
 * the session is live the product has no deadline left that could fire during
 * it (the engine watchdog returns on `h.live`), so it is spent in full only by
 * a session that never mounts.
 */
export const SHARED_VIEW_MOUNT_MS = 45000;

/** CodeTracer's mounted Call Trace rows. Absent while the served rows show. */
export const SHARED_CALLTRACE = ".isonim-calltrace .calltrace-call-line";
/** CodeTracer's mounted Values (State) view. */
export const SHARED_STATE = "#pane-state .isonim-state";
/** CodeTracer's mounted Event Log rows. */
export const SHARED_EVENTLOG = ".eventLog-row";

/**
 * Wait for a shared view to be attached. Returns whether it was.
 *
 * NO FALLBACK TO THE SERVED ROWS, which is the point: a journey that reads the
 * served rows when the mounted ones are late judges the export under a live
 * label, or mixes identities from two renderings (c2f779bd). A caller whose
 * view never mounts keeps its subject and fails a CONTROL by name.
 */
export async function waitForSharedView(page, selector, budgetMs = SHARED_VIEW_MOUNT_MS) {
  return page
    .waitForSelector(selector, { state: "attached", timeout: budgetMs })
    .then(() => true, () => false);
}

/**
 * Wait for at least one element matching `selector` to be RENDERED (not only
 * attached). Rows a windowed view writes after measuring its viewport are
 * attached and empty first; a count taken then is zero (journey 12).
 */
export async function waitForShown(page, selector, budgetMs = SHARED_VIEW_MOUNT_MS) {
  return page
    .waitForFunction(
      (sel) => [...document.querySelectorAll(sel)].some((e) => e.checkVisibility()),
      selector,
      { timeout: budgetMs, polling: 100 },
    )
    .then(() => true, () => false);
}

/** The `t=` of the address bar the facts were read with, or null. */
export function urlTick(facts) {
  return new URLSearchParams(facts?.urlQuery ?? "").get("t");
}

/**
 * Does the address bar the facts were read with name position `tick`?
 *
 * Step 0 is written WITHOUT a `t=` (`positionQuery`: `if step > 0`), so at
 * tick 0 the answer is a query the page wrote (`v=` present) carrying no `t`.
 * Comparing `urlTick` with "0" instead never matches, and a wait on it spends
 * its whole budget on a correct page.
 */
export function urlNames(facts, tick) {
  const q = new URLSearchParams(facts?.urlQuery ?? "");
  if (String(tick) === "0") return q.get("v") !== null && q.get("t") === null;
  return q.get("t") === String(tick);
}

/**
 * Wait for the session's LANDING to be answered and painted.
 *
 * `ready` is published with the controls, not with the landing's own position
 * reply (`lastPositionTick`'s header measures ~9 s for a chain capture), so a
 * `before` read at `ready` can still be the served frame, and the landing's
 * late line can be taken for a gesture's answer. This waits for the first
 * position line on the page and for the DOM AND the address bar to carry its
 * tick, and returns the facts read then.
 *
 * 45 s: the same tolerance as a mount (`SHARED_VIEW_MOUNT_MS`), for the same
 * reason — it is spent only by a landing that never comes.
 */
export async function waitForLanding(page, budgetMs = SHARED_VIEW_MOUNT_MS) {
  const line = await waitForConsoleLine(page, POSITION_ANSWERED, { sinceIndex: 0, budgetMs });
  const tick = tickOf(line);
  if (tick === null) return { reached: false, tick, facts: await readFacts(page) };
  // The address bar too: it is written one paint after the panes, and a
  // `before` whose URL is still the served one makes "the time coordinate
  // advanced" true of a gesture that went nowhere.
  const r = await waitForFacts(page, (f) => f.step === tick && urlNames(f, tick), 8000);
  return { reached: r.reached, tick, facts: r.facts };
}

/**
 * Wait for a named stepping control to be live. A gesture on a control that
 * still carries `.off` is dropped by the product without a trace, and the
 * journey then reads "did not move".
 */
export async function waitForControl(page, action, budgetMs = SHARED_VIEW_MOUNT_MS) {
  return page
    .waitForSelector(`.dcbtn[data-action="${action}"]:not(.off)`, {
      state: "attached",
      timeout: budgetMs,
    })
    .then(() => true, () => false);
}

/**
 * Make a gesture and wait for ITS answer, fully painted.
 *
 * With `control`, the gesture is made only once that control is live.
 *
 * The answer is ATTRIBUTED (`lastPositionTick`): a line repeating the tick the
 * page already reported is a landing echo and does not end the wait. Then the
 * DOM must carry the tick and — unless `url: false` — so must the address bar,
 * which is written one paint after the panes. A gesture that is not answered
 * (the end of a trace) runs out its budget and returns `tick: null` with the
 * facts as they stand, so "did not move" stays a RESULT the caller judges.
 */
/**
 * The delay `JOURNEY_MESSAGE_GAP_MS` adds to an answer that is N replies long.
 *
 * A wall-clock budget written for unspaced replies is not a budget for spaced
 * ones: the knob delays EVERY reply, so a gesture whose answer queues behind
 * the move before it waits for that move's whole tail. Measured at 600 ms on
 * the demo: the `next` from step 8 to 671 is answered behind 32 program-output
 * events, ~20 s after its stop was painted, and a click made at that stop is
 * (correctly) held by the page until then — longer than the 15 s a gesture had.
 * The walk then read a held click as "the session stopped advancing", and the
 * click fired afterwards, under the next reading. The budget grows by the delay
 * the knob itself induces and by nothing else, so an unset knob leaves every
 * budget exactly as it was.
 */
export const KNOB_REPLIES = 50;
export const knobDelayMs = (replies = KNOB_REPLIES) =>
  Math.max(0, Number(process.env.JOURNEY_MESSAGE_GAP_MS ?? "0") || 0) * replies;

export async function gestureAnswered(
  page,
  act,
  { budgetMs = 15000 + knobDelayMs(), paintMs = 8000, url = true, control = null } = {},
) {
  // `control`: the `data-action` the gesture drives. The product turns its
  // controls `.off` while a move is still being applied, and a click or chord
  // on an `.off` control is dropped without a trace; measured on journey 13's
  // walk, the third step's click landed while all eight controls were off and
  // the walk read "the session stopped advancing" at step 671 of 1315. Waited
  // for, within the gesture's own budget.
  if (control !== null) await waitForControl(page, control, budgetMs);
  const priorTick = lastPositionTick(page);
  const mark = consoleMark(page);
  await act();
  const answered = await waitForConsoleLine(
    page,
    (t) => POSITION_ANSWERED(t) && tickOf(t) !== priorTick,
    { sinceIndex: mark, budgetMs },
  );
  const tick = tickOf(answered);
  if (tick === null) return { tick, painted: false, facts: await readFacts(page) };
  const r = await waitForFacts(
    page,
    (f) => f.step === tick && (!url || urlNames(f, tick)),
    paintMs,
  );
  return { tick, painted: r.reached, facts: r.facts };
}

/**
 * Wait until `read(page)` returns the same JSON `samples` times in a row,
 * `intervalMs` apart. For a reading that has several writers after an answered
 * gesture (a windowed view still binding rows). Never a substitute for waiting
 * on the answer itself: a pane that has not started changing is also stable.
 */
export async function waitForStable(
  page,
  read,
  { samples = 3, intervalMs = 150, budgetMs = 15000 } = {},
) {
  const deadline = Date.now() + budgetMs;
  let last = JSON.stringify(await read(page));
  let same = 1;
  while (same < samples && Date.now() < deadline) {
    await page.waitForTimeout(intervalMs);
    const now = JSON.stringify(await read(page));
    same = now === last ? same + 1 : 1;
    last = now;
  }
  return { reached: same >= samples, value: JSON.parse(last) };
}

/**
 * Wait for the search page to reach an outcome: it navigated away from
 * `/search`, or its slot carries a terminal state (any but `resolved`, which
 * searchboot writes just before it navigates). A miss never navigates, so waiting
 * for the URL alone spends its whole budget and then reads whatever the slot
 * held at that instant.
 */
export async function waitForSearchOutcome(page, budgetMs = 45000) {
  return page
    .waitForFunction(
      () => {
        if (!location.pathname.startsWith("/search")) return true;
        const state =
          document.querySelector("#search-result [data-search-state]")?.getAttribute(
            "data-search-state",
          ) ?? "";
        // `resolved` is the one state that is followed by a navigation.
        return state !== "" && state !== "resolved";
      },
      null,
      { timeout: budgetMs, polling: 100 },
    )
    .then(() => true, () => false);
}
