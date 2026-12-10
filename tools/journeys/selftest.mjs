// selftest.mjs — proof that the journeys BITE.
//
//   node tools/journeys/selftest.mjs
//   just journeys-selftest
//
// A journey that cannot fail is not a test, and this repository already knows
// it: every `ci/test/<subject>.sh` here has a `<subject>-test.sh` beside it that
// plants deliberate violations in real source and proves the check reports them.
// `tools/design/check-tokens-selftest.mjs` does the same, "by planting each
// violation in the real source and restoring it byte-identically". This is that
// file for the journey layer.
//
// HOW AN ARM WORKS
// ----------------
// One arm = one MUTATION in real product source, chosen to break exactly one
// spec claim, plus the NAME of the assertion that must go red. The arm:
//
//   1. records the assertion's verdict on the unmutated tree (it must be GREEN
//      — a mutation that "reddens" something already red proves nothing);
//   2. applies the mutation and rebuilds the exporter;
//   3. reruns that journey alone and demands the NAMED assertion is now RED;
//   4. restores the file byte-for-byte and rebuilds, and demands the assertion
//      is GREEN again.
//
// Step 4 is not tidiness. Without it a mutation that failed to apply, or a
// rebuild that silently reused a stale `dist/`, is indistinguishable from a
// mutation that was killed.
//
// THREE VERDICTS, NEVER TWO
// -------------------------
// Verification-Harness-Traps.md §1a: "A mutation harness needs three verdicts,
// not two. Killed, survived, and NEVER RAN — and the third is the one a
// rc-based harness silently folds into the first." A mutation that does not
// compile has demonstrated nothing about the journey, and is reported as
// DID-NOT-BUILD rather than as a kill. So the verdict is taken from the parsed
// per-assertion records, never from an exit code: `node run.mjs` exits non-zero
// for a red journey, for a browser that would not start and for a syntax error
// in this file, all the same number.
//
// DO NOT COLLAPSE THIS TO TWO. It has already caught the thing it exists for,
// and the case is worth keeping because it is invisible from every other angle.
// `Z3/the-document-is-re-windowed-under-the-position` stopped compiling the day
// a sibling change gave `renderPanes` its own `var view = view` — the mutation
// supplied a second one — and it reported:
//
//     before:  GREEN
//     NEVER RAN — the mutated tree did not compile, so nothing was measured
//                 hydrate.nim(594, 7) Error: redefinition of 'view'
//
// Z3 is the sole arm behind journey 13's "the position moves DOWN the box while
// the pane holds still", which is the one assertion that catches a pane
// re-windowed UNDER the position — a defect `scrollTop` cannot see, because the
// content moves and the viewport does not. So for as long as those two changes
// coexisted, that assertion had no mutation proving it bites: an untested test
// wearing the appearance of a tested one, on the branch that had just been
// merged. Folded into "killed", it would have read as a pass and stayed one.
//
// THE ASSERTION IS NAMED, NOT COUNTED
// -----------------------------------
// An arm passes only if the assertion WRITTEN FOR IT flipped. "The journey went
// red" is satisfied by a mutation that broke some other assertion — a mutation
// that removes the source pane reddens the position check too, and would score
// a kill it did not earn.
//
// EVERY VERDICT NAMES THE ARTEFACT IT WAS TAKEN ON
// ------------------------------------------------
// See `artefactIdentity`. A verdict printed without the identity of the thing it
// was measured on is unfalsifiable, and this file spent a run reporting confident
// verdicts about a bundle nobody had built.
//
// TWO TRAPS, RECORDED SO THE NEXT PERSON DOES NOT LOSE AN HOUR
// -----------------------------------------------------------
// 1. A FRESH WORKTREE BUILDS NOTHING UNTIL `direnv allow` HAS BEEN RUN. The
//    toolchain comes from the flake devShell via `.envrc`, and an unallowed
//    `.envrc` fails by producing an environment without `nim` in it — which
//    surfaces much further downstream than it happens.
//
// 2. GREPPING THE HYDRATION BUNDLE FOR A STRING LITERAL FINDS NOTHING, and that
//    is NOT evidence the string is absent. `nim js` emits Nim string literals as
//    CHAR-CODE ARRAYS, so "Trace to origin" is in the bundle as
//    `[84,114,97,99,101,32,116,111,32,111,114,105,103,105,110]` and matches no
//    text search for itself. Encode the string before searching, or check the
//    behaviour in a browser instead — which is what the journeys are for.

import { readFile, writeFile, readdir, rm } from "node:fs/promises";
import { writeFileSync, readFileSync, writeSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { hostname, cpus, loadavg } from "node:os";

// ── IS THIS FILE BEING RUN, OR MERELY LOADED? ─────────────────────────────
//
// It writes to real product source, so the two must not be the same thing.
// `process.argv[1]` is the script node was given; under `node -e`, under an
// editor's module resolver, and under any future caller that imports `ARMS`,
// it is either undefined or some other file. `pathToFileURL(undefined)`
// THROWS, so the undefined case is tested first and not merely compared.
//
// Used twice, and the second use matters as much as the first: the `exit`
// hook below prints `RESULT: DID NOT RUN` for any process that reaches the
// end without a verdict, which is EVERY importer. A verdict nobody asked for,
// about a run that never started, written over the journal of the last real
// one — the same defect `queryMode` is there to prevent, arriving by a
// different door.
const RUNNING_AS_ENTRY_POINT =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const CLIENT = join(REPO, "client");
const REPORT = join(HERE, ".selftest-report.json");
const JOURNAL = join(HERE, ".selftest-journal.json");

/**
 * The arms.
 *
 * `find` must occur EXACTLY ONCE in the file — asserted before the edit. A
 * mutation applied twice, or to a line that moved, is a different experiment
 * from the one described here, and a `replaceAll` would hide that.
 */
const ARMS = [
  // ── THREE ARMS RETIRED WITH THE LOOP RAIL ───────────────────────────────
  //
  // `Z/link-to-a-line-that-is-not-there`, `Z/live-paint-drops-the-target` and
  // `Z/line-link-cannot-select-its-document` all named the journey
  // `a-link-to-a-line-arrives-at-that-line`, and that journey had exactly one
  // subject: the flow rail's "line 4" link on the home page. The rail was
  // removed at a reader's request (`components/debugger.renderSource`), the
  // journey went with it, and an arm naming a journey that does not exist is a
  // mutation nothing can judge.
  //
  // The first of the three also mutated a line that no longer exists:
  // `source_document.windowAround` re-aimed the rail's href when the narrowing
  // dropped its target, and that whole block is gone with the only link it
  // protected. Measured on the built tree before retiring them: `href="#L-`
  // occurs ZERO times across every page the exporter writes, so there is no
  // in-page line link left for any of the three to be about.
  //
  // WHAT THEY GUARDED IS NOT ALL GONE. `hydrate.retargetFragment` and
  // `.srcdoc.alt:has(:target)` are still in the product and still matter to a
  // visitor who arrives on a SHARED `#L-…` URL — `session_view.lineAnchor`'s
  // ids are stable and are what such a link names. Nothing drives that path
  // today, and it is written here rather than left for the next reader to
  // rediscover: a journey that loads a line fragment directly, with no link to
  // click, is what brings these three back.
  {
    id: "A/no-position-mark",
    why:
      "Remove the class that marks the execution position. This is the shape of the" +
      " defect a user reported as 'no current-line indicator': the listing renders," +
      " the session knows where it is, and nothing on screen says so.",
    file: join(CLIENT, "src", "components", "debugger.nim"),
    find: `(if ln.current: " cur" else: "") &`,
    replace: `(if false: " cur" else: "") &`,
    journey: "served-frame-marks-the-position",
    assertion: "SERVED: exactly one line carries the position mark",
  },
  {
    id: "B/opens-on-the-manifest",
    why:
      "Force the source pane onto the first document instead of the one the session" +
      " is positioned in. This is the mechanism of the `Nargo.toml` defect, stated in" +
      " the fix's own comment: 'left activeIndex at 0 — which after the sort is" +
      " whatever path sorts first, typically Nargo.toml — while currentLine kept a" +
      " line number belonging to a different file.' 115 debug-route cases could not" +
      " see it because their fixture supplied the position they then asserted back." +
      " RE-AIMED 2026-11-27, from `demo_session.nim`'s `focus(pane, posPath, posLine)`" +
      " to the rule that decides which document panel is on screen. The old mutation" +
      " set the pane's ACTIVE document to the manifest. Since a429545f (codetracer-pm" +
      " #103) only the active document carries rows; every other panel is a" +
      " `.srclazy` placeholder drawn when it is opened. So the mutation also took" +
      " every row of the positioned file off the page, the `.fv` value chips with" +
      " them, and `lib/corpus.mjs`'s `hasRecordedValues` is read off those chips." +
      " Under the mutation no transaction in the corpus had values, run.mjs's" +
      " engine arm refused 'recordings with source and values recorded on it: no" +
      " subject of this kind in the corpus', and journey 02 was never reached." +
      " Measured on arch, 2026-11-27: NEVER RAN on 28d07e93 (the #117 promotion" +
      " head), KILLED on origin/dev c48799f9 ('showing Nargo.toml, position is in" +
      " null'), the same as `journeys-bite (2)` in CI run 45963116577. A refusal is" +
      " never a kill, so the arm proved nothing on any tree carrying a429545f. The" +
      " defect a reader sees is unchanged: the pane opens on the first file while" +
      " the position is in another. The mutation now makes that state with the" +
      " CSS. The first panel in the pane is shown and the default panel hidden, so" +
      " the positioned file and its value chips stay in the markup. The assertion" +
      " and its journey are unchanged. The model-level form, `activeIndex` left at" +
      " 0, is still asserted directly by `client/tests/test_entry_state.nim`.",
    file: join(CLIENT, "src", "components", "debugger_css.nim"),
    find: `.srcdoc.alt{display:none}
.srcdoc.alt:target{display:flex}
`,
    replace: `.srcdoc.alt{display:none}
.srcdoc.alt:target,.srcdoc.alt:nth-child(1 of .srcdoc){display:flex}
.srcdoc.alt:nth-child(1 of .srcdoc) ~ .srcdoc.def{display:none}
`,
    journey: "served-frame-marks-the-position",
    assertion: "SERVED: the file on screen is the file the position is in",
  },
  {
    id: "E/the-position-path-never-matches",
    why:
      "Narrow the position resolver back to exact string equality. The engine" +
      " names the file it RECORDED at ('/…/noir_space_ship/src/main.nr') and the" +
      " bundle names it relative to the package root ('src/main.nr'), so `==` is" +
      " false for every file in every session and no hydrated session marks a" +
      " line. This shipped, and it hid behind the Nargo.toml fix: an unmatched" +
      " position clears currentLine, so the pane marked none instead of marking" +
      " the wrong one — indistinguishable from a bundle that lacks the file." +
      " RE-AIMED 2026-10-31, from `decodeSourceIsland`'s resolver call to" +
      " `decodeSourceIslandAt`'s, because the first one stopped being the" +
      " resolver the hydrated mark goes through. fe404a1 split the decode in" +
      " two — the island is decoded ONCE with no position, and each stop" +
      " applies the position to the kept copy — and from that commit on," +
      " `decodeSourceIsland` has exactly ONE caller in the shipping client" +
      " (`cachedIslandBase = decodeSourceIsland(raw, \"\", NoRow)`), which" +
      " passes an EMPTY path. An empty `currentPath` resolves to -1 under both" +
      " the rule and the mutation, so the old mutation reached the bundle and" +
      " could not change one rendered line: it SURVIVED in CI run 41165206831," +
      " `journeys-bite (3)`, the only non-killed arm of that shard. The move is" +
      " not a weakening — the mutation is the same narrowing, on the call the" +
      " live session now makes.",
    file: join(CLIENT, "src", "debugger", "source_island.nim"),
    find: `  let at = positionDocumentIndex(cachedIslandPaths, currentPath)`,
    replace: `  var at = -1
  for pi, pp in cachedIslandPaths:
    if pp == currentPath: at = pi`,
    journey: "position-survives-hydration",
    assertion: "HYDRATED: exactly one line carries the position mark",
  },
  {
    id: "F/data-step-goes-stale",
    why:
      "Stop writing the session's step back to the root. `data-step` was READ" +
      " once out of the served DOM and never written again, so it reported the" +
      " landing step for the rest of the session however far the session moved." +
      " Note which assertion this arm targets: the URL still advances with every" +
      " step, so a check written against `location.search` stays green. The" +
      " verdict has to come from what the page RENDERS.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `  ui.root.setAttribute("data-step", ($view.controls.step).cstring)`,
    replace: `  discard ($view.controls.step)`,
    journey: "stepping-moves-the-position",
    assertion: "the session's reported step advanced",
  },
  {
    id: "PC1/the-live-caption-states-the-next-step",
    why:
      "Have the live session's in-place mark move write the caption one step ahead:" +
      " 'The session is stopped at step N+1 of M' while the engine's" +
      " `ct/complete-move` arrived at N and `data-step` and the marked row both stand" +
      " at N. Journey 05 used to pass this, three ways at once: it judged only the" +
      " served frame; a marked row short-circuited the caption check, so a wrong" +
      " number beside a valid mark was never read; and without a mark the caption" +
      " only had to CONTAIN the page's own `data-step` as a substring. The live" +
      " caption is now parsed and its numbers compared with the tick the engine" +
      " arrived at, read off the worker's wire.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `                   ($pos.step).cstring, ($pos.totalSteps).cstring)`,
    replace: `                   ($(pos.step + 1)).cstring, ($pos.totalSteps).cstring)`,
    journey: "a-positioned-session-says-where-it-is",
    assertion: "every number a shown caption states is the engine's arrived tick, or the recording's total",
  },
  {
    id: "PC2/the-served-caption-states-the-next-step",
    why:
      "Have the exporter render the position caption one step ahead of the frame it" +
      " is drawn in: 'step 1 of 235' on a served frame that publishes step 0 and" +
      " marks row 0. A visitor reads it until the engine arrives. The live session" +
      " rewrites the caption's numbers in place (`moveSourceMark`), so a live-only" +
      " check cannot see this producer; the served caption is held to its own" +
      " frame's published position, numerically and whether or not a row is marked.",
    file: join(CLIENT, "src", "components", "debugger.nim"),
    find: `        span(class = "num"): text $pos.step`,
    replace: `        span(class = "num"): text $(pos.step + 1)`,
    journey: "a-positioned-session-says-where-it-is",
    assertion: "every number a served caption states is the step its frame publishes, or the total",
  },
  // `J/the-locals-reply-is-discarded-again` MOVED TO CODETRACER, 2026-10-29. The code it mutated
  // (`client/hydrate/live_*.nim`, or the landing call in `hydrate.nim`)
  // was removed when the live session became the Embed SDK's
  // DebuggerSession; the job is the SDK's now, so the claim is graded
  // there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm J — `sdk/stop_loader.loadLocals` throws the `ct/load-locals` answer away — killed by test_stop_loader "one stop issues the locals once; a closed pane's load is not issued".
  {
    id: "K/the-served-values-stand",
    why:
      "Narrow the State pane's latch back to `values.len > 0`, so a pane with a" +
      " sentence and no values is not 'content' and never replaces the served" +
      " one. This is the mechanism by which the defect was INVISIBLE rather than" +
      " the defect itself: the exporter's ten fixture rows stayed on screen under" +
      " whatever position the visitor stepped to, and journey 07's original" +
      " non-vacuity control was satisfied by exactly those rows. Note which" +
      " assertion this targets — the pane is full, it is just full of another" +
      " frame, so every count of it stays green.",
    // RE-AIMED 2026-10-30. The mutation used to narrow `writePane`'s latch for
    // the State pane, which a live page no longer writes: since 7ffa280 the
    // pane is CodeTracer's shared State view, mounted by `mountSharedPanes`.
    // Keeping that view from mounting is not the defect either — the pane is
    // then written by `renderPanes` with the live values (measured: SURVIVED).
    // The served values stand only when a live paint writes nothing, so that
    // is the mutation: the paint neither mounts nor renders.
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `  h.mountSharedPanes(view)\n  renderPanes(h.ui, view, h.latch, h.keymap)`,
    // `h.session` is never nil here, so the guard keeps both calls compiled
    // (removing them lets the bundle drop code a build gate requires) and
    // runs neither.
    replace: `  if h.session.isNil: h.mountSharedPanes(view)  # MUTATED: the live paint writes nothing\n  if h.session.isNil: renderPanes(h.ui, view, h.latch, h.keymap)`,
    journey: "a-stepped-session-shows-the-values-it-is-at",
    assertion: "no reading of the Values pane is the SERVED frame's values",
  },
  // `L/the-value-kind-is-misread` MOVED TO CODETRACER, 2026-10-29. The code it mutated
  // (`client/hydrate/live_*.nim`, or the landing call in `hydrate.nim`)
  // was removed when the live session became the Embed SDK's
  // DebuggerSession; the job is the SDK's now, so the claim is graded
  // there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm L — `json_adapter.toPValue` reads an Int from the wrong field — killed by "an Int local is drawn with its value".
  {
    id: "C/phase-renamed",
    why:
      "Rename a SessionPhase's published string. §7.0's table is a claim about" +
      " availability, and the page publishes a phase; the mapping between them is" +
      " the one place the two vocabularies meet. A renamed phase must fail there, by" +
      " name, rather than quietly reclassifying 48 of 62 pages into no row at all.",
    file: join(CLIENT, "src", "debugger", "session_view.nim"),
    find: `    spUnavailable = "unavailable"`,
    replace: `    spUnavailable = "no-trace-possible"`,
    journey: "availability-decides-the-landing",
    assertion: "every transaction's phase is one §7.0 names",
  },
  {
    id: "D/a-link-to-the-primary-action",
    why:
      "Label a control on the session page 'Debug'. Page-Descriptions.md §7.0 names" +
      " this exact regression as rule 1's anti-goal — 'a button that opens the" +
      " debugger is a link to the primary action, not the primary action' — and" +
      " records that it 'survived a review with this section open'.",
    file: join(CLIENT, "src", "pages", "debug.nim"),
    find: `        text "← " & s.chain`,
    replace: `        text "Debug"`,
    journey: "tx-page-is-the-session",
    assertion: "no page offers to open a debugger",
  },
  // `G/the-seek-lands-somewhere-else` MOVED TO CODETRACER, 2026-10-30. It mutated `hydrate.rowHandler`'s seek, which the shared Call Trace's rows do not use: their click is the SDK's,
  // so it SURVIVED (selftest at b801c56): the job is the SDK's since the
  // shared views were mounted (7ffa280). Graded there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm G — `calltrace_vm.doubleClickEntry` jumps one tick past the row — killed by "a call-trace row's click jumps to that row's own tick" (codetracer 4e957b2a90).
  // `H/the-event-log-rows-are-not-bound` MOVED TO CODETRACER, 2026-10-30. It mutated `hydrate.rowHandler`'s binding on the event log's rows, which the shared Event Log's rows do not use: their click is the SDK's,
  // so it SURVIVED (selftest at b801c56): the job is the SDK's since the
  // shared views were mounted (7ffa280). Graded there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm H — `event_log_vm.doubleClickRow` returns before it seeks — killed by "an event-log row's click jumps to that event" (codetracer 4e957b2a90).
  {
    id: "M/the-calltrace-reply-is-discarded-again",
    why:
      "RE-AIMED 2026-10-29. `live_navigation.nim`, which this arm used to mutate, was deleted when the live session became the Embed SDK's DebuggerSession. The session view now takes its call trace from one assignment in `session_project`; replacing it with an empty pane discards the engine's answer for the REAL subject the way dropping `updateCalltraceSection` did." +
      "Drop the `ct/updated-calltrace` payload on the floor, which is exactly what" +
      " the pinned store does with it: `requestCalltraceSection`'s `onComplete` takes" +
      " no response argument and only sets `loadingState` idle, and" +
      " `updateCalltraceSection` had no caller in this repository outside" +
      " `tests/tdebugpanes.nim`. That is the defect this module was written for, and" +
      " it was INVISIBLE for the life of both panes because the static export ships" +
      " fixture rows for the demo chain — `ctrow` read 12 before a step and 12 after," +
      " on a session whose engine had just answered. The arm restores the defect on" +
      " the one surface the fixture cannot cover: a rung-3 capture, whose export" +
      " ships no navigation rows at all, so every row on screen came from the engine" +
      " or from nowhere." +
      " THIS ARM SURVIVED, AND THE ASSERTION IT NAMED IS WHY. It targeted" +
      " \"REAL: the navigation regions have rows on screen to click\" — one" +
      " `atLeast(…, 1)` over the union selector `.ctrow,.evrow`. The two regions" +
      " are written by two different procs on two different engine events" +
      " (`applyCalltrace` on `ct/updated-calltrace`, `applyEvents` on" +
      " `ct/updated-events`), so a union with a floor of one is cleared by either" +
      " half alone: with the call-trace reply on the floor the event rows kept it" +
      " green at \"counted 3\", and the verdict could not even say which region" +
      " the 3 came from. The journey now counts each region for itself and this" +
      " arm names the CALL TRACE alone, which is the half the mutation removes." +
      " Splitting it also turned up a second thing the union had hidden: the real" +
      " arm never chose the Event Log's tab, so its 6 rows were in the DOM and" +
      " never on screen — the union had always been a call-trace reading wearing" +
      " a plural name." +
      " AND SPLITTING THE COUNT WAS NOT ENOUGH, WHICH IS THE REAL FINDING. A" +
      " floor of one over `.ctrow` alone ALSO survived, at \"counted 3\", because" +
      " the journey's premise about this subject was false: it said a rung-3" +
      " export \"ships NO navigation rows at all, so every row on screen here came" +
      " from the engine and nothing else could have put it there\", and the served" +
      " frame in fact ships 6. With the reply on the floor the export's own rows" +
      " are what is left standing, so the pane looks populated and every count" +
      " with a floor clears. The arm now names the assertion that compares the" +
      " call trace to its OWN served baseline, DOM AGAINST DOM — comparing the" +
      " VISIBLE count against the served one survived a third time, because" +
      " `checkVisibility` has no meaning in the `DOMParser` document the served" +
      " count is taken from, so the inequality held for the wrong reason while" +
      " the pane was showing precisely the exporter's rows. Measured across the" +
      " mutation: unmutated 8 rows in the DOM against 6 served; mutated 6" +
      " against 6. With the reply discarded the pane holds exactly the row set" +
      " the exporter wrote, which is the defect stated as an equality. Same" +
      " shape as arm O's CONTROL, per region instead of over the union.",
    file: join(CLIENT, "hydrate", "session_project.nim"),
    find: `  result.calltrace = projectCalltrace(s.calltrace, base.traceContentHash)`,
    replace: `  result.calltrace = CallTracePane(costLabel: "ACIR")`,
    journey: "a-jump-moves-the-position",
    assertion: "REAL: the CALL TRACE is the engine's answer, not the row set the export shipped",
  },
  {
    id: "N/the-position-is-compared-by-number-alone",
    why:
      "Compare the marked LINE NUMBER instead of the marked position. The demo" +
      " session's first row naming a step it is not on is `iterate_asteroids` at step" +
      " 9, and jumping there moves the mark from `main.nr:1` to `shield.nr:1` — the" +
      " number is 1 both times and the FILE is not. This arm proves the comparison is" +
      " a relation rather than an integer: with it in place a working jump reads as a" +
      " mark that never moved, which is the direction that gets a gate switched off." +
      " It went in the day the live call trace landed, because that is the day the" +
      " demo arm's target stopped being a row in the same file.",
    file: join(REPO, "tools", "journeys", "journeys",
               "09-a-jump-moves-the-position.journey.mjs"),
    find: `  (after.markedNumber !== before.markedNumber || after.markedDoc !== before.markedDoc);`,
    replace: `  after.markedNumber !== before.markedNumber;`,
    journey: "a-jump-moves-the-position",
    assertion: "the marked position moved to the row's step",
  },
  {
    id: "O/the-export-answers-for-the-live-path",
    why:
      "RE-AIMED 2026-10-29. `live_navigation.nim`, which this arm used to mutate, was deleted when the live session became the Embed SDK's DebuggerSession; the engine's call trace now reaches the page only through `session_project.projectCalltrace`, whose frames decide whether the shared view is mounted at all. Projecting no frames leaves the pane holding the rows the exporter wrote, which is the state this arm exists for." +
      "Ignore BOTH navigation events, so the panes fall back to whatever the static" +
      " export drew. On the demo chain that is 12 call-trace rows and 8 event rows —" +
      " a full, plausible, clickable pane that no engine reply touched. This is the" +
      " precise state the product shipped in, and the reason it survived every" +
      " assertion in this file: the fixture was standing in for a dead live path and" +
      " nothing compared the two. The arm's target is the control that now does — a" +
      " hydrated row count equal to the served one is the signature, and it is the" +
      " thing a reader would never notice by looking at the pane." +
      " THIS ARM SURVIVED, AND THE ARITHMETIC IS WHY — the mutation is unchanged" +
      " and the assertion it names is what moved. The control read the UNION" +
      " `.ctrow,.evrow` against the served union, and a sum cannot say which" +
      " addend moved. Measured across this mutation, on this arm's own subject:" +
      " the CALL TRACE falls back to exactly the twelve rows the exporter wrote" +
      " (12 against 12, the defect stated as an equality) while the EVENT LOG does" +
      " not move at all — 20 rows against 8 served, mutated and unmutated alike," +
      " because dropping BlockTracer's own feed does not stop the pinned store" +
      " applying `ct/updated-events` for itself. Union: 32 against 20," +
      " 'different', GREEN —" +
      " with the call trace showing the exporter's rows. The control now asks each" +
      " region against its OWN served baseline and requires BOTH, which is the" +
      " same repair arm M's reading forced on the real assertion one screen down.",
    file: join(CLIENT, "hydrate", "session_project.nim"),
    find: `  for line in vm.visibleLines.val:
    result.frames.add CallFrame(`,
    replace: `  for line in vm.visibleLines.val[0 ..< 0]:
    result.frames.add CallFrame(`,
    journey: "a-jump-moves-the-position",
    assertion: "CONTROL: the navigation rows are the engine's, not the export's",
  },
  {
    id: "I/the-list-goes-silent-about-source",
    why:
      "Gate the source badge out of the shared transactions table. Every row still" +
      " renders, the Debug action still resolves, the transaction page still states" +
      " the fact, and the table is once again unable to tell a session that steps" +
      " through Noir from one that steps through opcodes. This is `debugCell`'s own" +
      " recorded defect in this feature's shape — the cell compiled, ran, and" +
      " emitted nothing — and it is the reason the assertion compares the row to" +
      " the PUBLISHED FACTS rather than to whatever the row happens to say.",
    file: join(CLIENT, "src", "components", "tables.nim"),
    find: `                  if sourcesStated(t.sources.state):`,
    replace: `                  if false and sourcesStated(t.sources.state):`,
    journey: "a-transaction-list-says-what-can-be-debugged",
    assertion: "every row states the state its recording carries",
  },
  {
    id: "J/the-page-drops-what-the-list-promised",
    why:
      "Stop producing the `Sources` metadata row, leaving the list badge alone. The" +
      " list goes on offering the state and the surface a visitor ACTS on stops" +
      " mentioning it — §7.1's 'rendered in two places … from one source, and the" +
      " two cannot be allowed to diverge', diverging. Surgical on purpose: every" +
      " list assertion must stay green or the arm would be proving something" +
      " weaker than it claims.",
    file: join(CLIENT, "src", "viewutil.nim"),
    find: `  if sourcesStated(v.sources.state):`,
    replace: `  if false and sourcesStated(v.sources.state):`,
    journey: "a-transaction-list-says-what-can-be-debugged",
    assertion: "the transaction's own page states what its list row did",
  },
  {
    id: "P/the-recordings-ending-never-leaves-the-manifest",
    why:
      "Withhold the manifest's `ending` from the one place that has both the" +
      " transaction's facts and its trace manifest in hand. `ExecutionSummary" +
      ".ending` is still published, still decoded, still on the `TraceView` — it" +
      " simply stops being passed to the row producer, so every debug page falls" +
      " back to stating nothing about where its recording stops. That is the exact" +
      " shape of the defect this journey was written for, and it is the shape a" +
      " regression would take: the fact reaches the consumer and the consumer drops" +
      " it on the floor one call short of the screen. Aimed at the wiring rather" +
      " than at the two strings, because a value spelled twice in one function is" +
      " a typo and a value that never arrives is the failure that shipped.",
    file: join(CLIENT, "src", "ssr.nim"),
    find: `    ending = t.ending)`,
    replace: `    ending = eeUnstated)`,
    journey: "a-failed-execution-is-tellable-from-a-completed-one",
    assertion: "the two are tellable apart by what the page says about the execution",
  },
  {
    id: "O1/the-engine-never-gets-the-source",
    why:
      "Stop writing the recording's own source into the engine's VFS. This is the" +
      " state every session was in before today: `ct/originChain` still answers" +
      " `success: true` for every value, still returns one hop each, and every hop" +
      " says kind `unknown`, confidence 0, 'built-in: source unavailable'. The arm" +
      " exists because that is a CHAIN OF SUCCESSFUL CALLS carrying no information," +
      " and an assertion that counted replies rather than classifications would not" +
      " move.",
    file: join(CLIENT, "hydrate", "live_source.nim"),
    find: `  let files = sourceFilesOf(island)`,
    replace: `  let files: seq[SourceFile] = @[]`,
    journey: "a-value-can-be-traced-to-its-origin",
    assertion: "a value's origin is actually CLASSIFIED, not merely answered",
  },
  // `O2/a-control-on-every-row` RETIRED, 2026-10-30. It mutated
  // `client/hydrate/live_origin.nim` to offer an origin control on every row
  // that had a summary. That file was removed when the live session became the
  // Embed SDK's DebuggerSession (0f412a6), and the State pane became CodeTracer's
  // shared view (7ffa280), which badges EVERY summarized row by specification:
  // codetracer-pm `spec/GUI/Debugging-Features/Value-Origin-Tracking.md`
  // §3.2.1, "Every variable row in the Variable State Pane carries a compact
  // inline origin badge", with a question-mark glyph for `UnknownSource`. The
  // defect this arm planted is now the specified behaviour, so there is nothing
  // to mutate toward it. What the journey still guards — that no badge CLAIMS an
  // origin where none could be classified — is asserted by journey 07's
  // NO-SOURCE arm over the shared view's badges (`ct-origin-icon-question`).
  {
    id: "Q1/the-lead-in-window-comes-back",
    why:
      "Re-introduce the six-line lead-in the Code pane used to take, in the" +
      " renderer this time. This IS the reported defect: on `loops and iteration`" +
      " the pane showed thirteen lines of an 83-line file under a banner reading" +
      " 'Showing from line 71'. It is aimed at the COUNT and not at the banner," +
      " because the banner is the false pass this journey is built to exclude — a" +
      " file shorter than the lead-in carries no banner either, so only an" +
      " equality against the file's own published length can tell 'the whole file'" +
      " from 'some of it'.",
    file: join(CLIENT, "src", "components", "debugger.nim"),
    find: `    let first = (if d.lines.len > 0: d.lines[0].number else: 1)`,
    replace: `    var d = d
    if p.currentLine > 7:
      var keep: seq[SourceLine]
      for ln in d.lines:
        if ln.number >= p.currentLine - 6: keep.add ln
      if keep.len > 0: d.lines = keep
    let first = (if d.lines.len > 0: d.lines[0].number else: 1)`,
    journey: "a-source-file-is-shown-whole",
    assertion: "every Code pane holds one row per line of the file its page publishes",
  },
  {
    id: "Q2/a-reduction-announced-that-nobody-made",
    why:
      "Emit the `Showing from line N` notice unconditionally, WITHOUT dropping a" +
      " single row. The pane then renders the whole file and tells the reader it" +
      " is a window onto it — an announcement of a reduction that was not made," +
      " which §13 rules out in the same breath as a silent one. The arm is the" +
      " orthogonal half of Q1 and is surgical on purpose: every count in the" +
      " journey must stay green, or it would be proving the banner assertion with" +
      " a mutation that had already broken the file." +
      " RE-AIMED 2026-11-29: a429545f made this test the `elif` of the served-window branch; same condition, same edit.",
    file: join(CLIENT, "src", "components", "debugger.nim"),
    find: `        elif first > 1:`,
    replace: `        elif first >= 1:`,
    journey: "a-source-file-is-shown-whole",
    assertion: "no Code pane announces a window onto the file",
  },
  {
    id: "Q3/the-files-last-line-is-dropped",
    why:
      "Drop the last line of every file at the splitter: `setLen(len - 1)` becomes" +
      " `setLen(len - 2)`, so the trailing-newline guard eats a real line along" +
      " with the phantom one. That off-by-one is the most ordinary way a" +
      " whole-file pane stops being one, and it is invisible to a reader who never" +
      " scrolls — the pane opens on the position, the position is marked, and the" +
      " file simply ends one line early. It reaches the RENDERED rows and not the" +
      " island (`#bt-session-source` carries the file's TEXT, which this does not" +
      " touch), so what the page publishes and what the page paints disagree by" +
      " exactly one line, which is the comparison this journey makes." +
      " NOT SURGICAL, deliberately: a lost line also reddens the count and the" +
      " unbroken-range assertions, which is honest, because a product that lost" +
      " its last line HAS lost a line. The claim is only that the assertion NAMED" +
      " here flips; the surgical arm of the set is Q2." +
      " THE OBVIOUS ARM DOES NOT WORK, and that is worth recording: setting" +
      " `.src` to `overflow:hidden` was tried first and SURVIVED, because an" +
      " `overflow:hidden` box is still scrollable PROGRAMMATICALLY — `scrollTop`" +
      " moves it and only the reader cannot. A probe that drives the container" +
      " reports such a pane as reachable, and it is not.",
    file: join(CLIENT, "src", "debugger", "source_document.nim"),
    find: `    result.setLen(result.len - 1)`,
    replace: `    result.setLen(result.len - 2)`,
    journey: "a-source-file-is-shown-whole",
    assertion: "scrolling a Code pane to its end paints the file's last line",
  },
  {
    id: "FL1/the-pane-is-rebuilt-with-what-it-already-says",
    why:
      "Remove the content guard from `writePane`, restoring the state a visitor" +
      " reported as flicker. Every event that could change a pane rewrites all four" +
      " of them, so one forward step becomes 28 `innerHTML` assignments of which 21" +
      " are byte-identical — the Call Trace's 24 KB and the Event Log's 7.5 KB torn" +
      " down and rebuilt seven times each to say what they already said. NOTE WHICH" +
      " ASSERTION THIS TARGETS. The pane shows the right rows before and after, the" +
      " position moves, the values are the engine's: every reading taken AFTER a" +
      " step is green, which is why this survived journeys 03, 09 and 11 for the" +
      " life of the route. Only a reading taken during the step can see it.",
    // RE-AIMED 2026-10-31. This removed `writePane`'s guard, which a live page
    // reaches almost never now: the source pane moves its mark in place
    // (`writeEditor`) and the other three panes are CodeTracer's shared views,
    // whose sections around them are written by `writeSlot` on every paint —
    // and SURVIVED for that reason (selftest at 3c1d0d6). `writeSlot`'s own
    // guard is now the one that keeps a paint from rewriting what a pane
    // already says.
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `  if html == slot.written: return\n  let target = pane.querySelector(selector)`,
    replace: `  let target = pane.querySelector(selector)  # MUTATED: no content guard`,
    journey: "a-step-repaints-only-what-it-changed",
    assertion: "no pane write rewrote the markup the pane already held",
  },
  // `FL2/the-panes-move-before-the-values-arrive` MOVED TO CODETRACER, 2026-10-30. It mutated `renderAfterMove`'s first-paint guard; the shared State view keeps its rows until the store's answer, so painting early no longer empties it,
  // so it SURVIVED (selftest at b801c56): the job is the SDK's since the
  // shared views were mounted (7ffa280). Graded there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm FL2 — `stop_loader.loadLocals` clears the values before its answer — killed by "a move keeps the values on screen until its answer arrives" (codetracer 4e957b2a90).
  // `VD1/the-mark-follows-the-selection-again` MOVED TO CODETRACER, 2026-10-29. The code it mutated
  // (`client/hydrate/live_*.nim`, or the landing call in `hydrate.nim`)
  // was removed when the live session became the Embed SDK's
  // DebuggerSession; the job is the SDK's now, so the claim is graded
  // there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm VD1 — `StateVM.isChanged` follows the selection — killed by "the changed mark follows the value, not the selection".
  // `VD2/every-value-is-marked-changed` MOVED TO CODETRACER, 2026-10-29. The code it mutated
  // (`client/hydrate/live_*.nim`, or the landing call in `hydrate.nim`)
  // was removed when the live session became the Embed SDK's
  // DebuggerSession; the job is the SDK's now, so the claim is graded
  // there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm VD2 — `value_changes.diffAt` marks every value present at the anchor — killed by "an unchanged value is not marked changed".
  // `VD3/an-arrival-reads-as-a-change` MOVED TO CODETRACER, 2026-10-29. The code it mutated
  // (`client/hydrate/live_*.nim`, or the landing call in `hydrate.nim`)
  // was removed when the live session became the Embed SDK's
  // DebuggerSession; the job is the SDK's now, so the claim is graded
  // there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm VD3 — `value_changes.diffAt` records an arrival as a modification (drawn alike by design; the model keeps the distinction) — killed by "a name new in scope is recorded as added, not modified".
  {
    id: "O3/an-unexplained-absence",
    why:
      "Drop the sentence that says why a value in a source-less recording cannot be" +
      " traced. The pane then shows values, offers no origin control, and explains" +
      " nothing — which is correct behaviour and an unreadable surface at the same" +
      " time, and is indistinguishable from the feature having silently broken. The" +
      " arm guards the half of this journey that is about what the product SAYS" +
      " rather than what it offers.",
    file: join(CLIENT, "hydrate", "session_project.nim"),
    find: `    result.originNote = NoSourceOriginNote`,
    replace: `    result.originNote = ""`,
    journey: "a-value-can-be-traced-to-its-origin",
    assertion: "NO-SOURCE: the pane says why a value here cannot be traced",
  },
  // `Z/the-plus-comes-back` RETIRED, 2026-10-30, with the assertion it named
  // ("copyable value cells sitting inside a navigable row — each computes
  // `pointer`", journey 12). It mutated the `a .copyable` cursor rule, which
  // matched the name cell of BlockTracer's own anchor rows. Every live page
  // mounts CodeTracer's shared Call Trace view instead (7ffa280), whose rows
  // carry no `.copyable` cell, so the assertion measured the row itself — the
  // same elements as "call-trace rows" — and the rule it guarded is reached by
  // no live row. The arm SURVIVED for that reason (selftest at b801c56).
  {
    id: "Q/the-copy-control-loses-its-cursor",
    why:
      "Return the controls hydration adds to having no cursor of their own, the state" +
      " in which they shipped: a focusable, click-bound control on the truncated" +
      " identifiers — the one population whose ONLY route to the full value is that" +
      " control — presenting under a plain arrow. `auto` rather than deleting the rule," +
      " so the mutation is one token and cannot be confused with a file that failed to" +
      " save.",
    file: join(CLIENT, "src", "components", "debugger_css.nim"),
    // ANCHORED TO THE COMMENT ABOVE IT, and it has to be. The bare selector
    // `[role="button"]{cursor:pointer}` stopped being unique the moment the
    // breakpoint gutter landed in this same stylesheet: `.srcline .n[role=
    // "button"]{cursor:pointer}` CONTAINS it as a substring, so the bare form
    // matches twice and `find` must occur exactly once. Two independently
    // correct changes composing into an ambiguous mutation target is precisely
    // what the exactly-once rule is for — without it this arm would have
    // silently mutated the gutter's rule instead of the copy control's and
    // gone on reporting a kill it did not earn.
    find: `keep \`not-allowed\` from their own, higher-specificity rules. */
[role="button"]{cursor:pointer}`,
    replace: `keep \`not-allowed\` from their own, higher-specificity rules. */
[role="button"]{cursor:auto}`,
    journey: "a-clickable-surface-shows-the-hand",
    assertion: "copy controls hydration added to this page — each computes `pointer`",
  },
  {
    id: "R/the-blanket-fix",
    why:
      "THE WRONG FIX, WHICH PASSES EVERY ASSERTION ON THE HYDRATED PAGE. Change" +
      " `.copyable` itself to `pointer` instead of subordinating it where a click means" +
      " something else. Arm 1 of the journey goes green — the rows show the hand — and" +
      " the copy affordance is gone from the served page, where the rows are inert" +
      " `div.ctrow` and `user-select:all` plus a copy cursor was the only true thing" +
      " that surface said. This is the arm the NO-SCRIPT scope control exists for, and" +
      " without it the journey could not tell a scoped fix from a deletion.",
    file: join(CLIENT, "src", "components", "debugger_css.nim"),
    find: `.copyable{user-select:all;cursor:copy;border-radius:var(--bt-radius-xs);`,
    replace: `.copyable{user-select:all;cursor:pointer;border-radius:var(--bt-radius-xs);`,
    journey: "a-clickable-surface-shows-the-hand",
    assertion: "NO-SCRIPT: the copy affordance survives where nothing encloses it",
  },
  {
    id: "S/a-hand-on-something-inert",
    why:
      "THE DEFECT MIRRORED. Widen the row rule from `a.ctrow,a.evrow` to `.ctrow,.evrow`" +
      " so it also paints the served page's rows, which carry no `href` and jump" +
      " nowhere. Every assertion about the hydrated page stays green — those rows are" +
      " anchors and were already `pointer` — and what reddens is the inverse claim on" +
      " the one population where it is not vacuous. This is the sibling repository's" +
      " `build-clickable` shape: a cursor promising a click the element cannot deliver," +
      " which a spec asserting the CLASS would have gone on passing.",
    file: join(CLIENT, "src", "components", "debugger_css.nim"),
    find: `a.ctrow,a.evrow{cursor:pointer}`,
    replace: `.ctrow,.evrow{cursor:pointer}`,
    journey: "a-clickable-surface-shows-the-hand",
    assertion:
      "NO-SCRIPT: no row that cannot be clicked offers the hand that says it can",
  },
  {
    id: "T/a-hand-on-a-heading",
    why:
      "THE INVERSE DIRECTION OF §13, AIMED AT THE PAGE-WIDE RULE RATHER THAN AT ONE" +
      " PANE. Leak `cursor:pointer` onto `.lm_title` — a heading, inside no anchor and" +
      " carrying no role, which Front-End-Architecture §7 guarantees cannot be a" +
      " hand-rolled control either. Every surface this journey names stays green," +
      " because none of them is a pane title; what reddens is the set-equality sweep," +
      " which is the assertion that has to catch a cursor defect on a pane nobody" +
      " thought to enumerate. Without this arm the sweep could be reading a constant" +
      " and reporting zero violations forever.",
    file: join(CLIENT, "src", "components", "styles.nim"),
    find: `button{cursor:pointer}`,
    replace: `button,.lm_title{cursor:pointer}`,
    journey: "a-clickable-surface-shows-the-hand",
    assertion:
      "nothing that is not an anchor, a button or an interactive role shows the hand",
  },
  {
    id: "U/the-mark-is-painted-and-nothing-is-sent",
    why:
      "Paint the breakpoint and tell the engine nothing. This is not a" +
      " hypothetical shape — it is what the product did until this feature" +
      " landed, measured at ZERO `setBreakpoints` frames sent by the whole" +
      " bundle. The gutter is rendered from a set this repository owns, so all" +
      " three marks appear, `aria-pressed` is correct on all three, and" +
      " Continue runs straight past them to the end of the recording. Every" +
      " assertion that reads the DOM stays green; only the wire says otherwise," +
      " which is why the journey counts frames at all.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `  h.render()
  h.sendBreakpoints(path)`,
    replace: `  h.render()
  discard path`,
    journey: "continuing-stops-at-a-breakpoint",
    assertion: "CONTROL: three `setBreakpoints` frames reached the engine, one per click",
  },
  {
    id: "V/only-the-clicked-line-is-sent",
    why:
      "Send just the line that was clicked instead of the file's whole set." +
      " DAP `setBreakpoints` REPLACES a source's breakpoints —" +
      " `dap_handler.set_breakpoints` calls `clear_breakpoints_for_source`" +
      " first — so a request naming one line does not add a breakpoint, it" +
      " makes that line the ONLY one in the file. The gutter still shows three" +
      " marks because the page's own set is untouched; the engine has one, and" +
      " the forward walk reaches a single line instead of all three. This is" +
      " the arm for the sentence in `live_breakpoints`'s header that a reader" +
      " would most plausibly 'simplify'.",
    file: join(CLIENT, "hydrate", "live_breakpoints.nim"),
    find: `  let lines = s.linesFor(path)
  let name =`,
    replace: `  let lines = (if s.linesFor(path).len > 0: @[s.linesFor(path)[^1]] else: @[])
  let name =`,
    journey: "continuing-stops-at-a-breakpoint",
    assertion: "the forward walk reaches all three marked lines, not just the first",
  },
  {
    id: "W/the-breakpoint-names-a-file-the-trace-does-not-have",
    why:
      "Name a file the recording never interned, so no breakpoint resolves and" +
      " Continue reaches none of them. Aimed at the forward walk rather than at" +
      " the mark, because the marks are painted from this page's own set and" +
      " all three still appear." +
      "\n    THIS ARM WAS FIRST WRITTEN AS THE ABSOLUTE PATH — prefixing the" +
      " document's path with the recording machine's directory, the correction" +
      " `live_source.nim` warns silently removes a feature — AND IT SURVIVED." +
      " That is worth recording rather than hiding: `set_breakpoints` resolves" +
      " through `db.rs`'s `load_path_id`, which is `reader.fuzzy_path_id_for`," +
      " and the fuzzy match absorbs a prefix. So the absolute spelling is NOT a" +
      " defect for breakpoints, even though it is one for the origin" +
      " classifier, which builds its own probe path and does not go through" +
      " that lookup. The two failure modes are not the same and this arm may" +
      " not pretend they are.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `    (attr(doc, "data-path"), intAttr(row, "data-line"))`,
    replace: `    ("not-a-file-in-this-trace.nr", intAttr(row, "data-line"))`,
    journey: "continuing-stops-at-a-breakpoint",
    assertion: "continuing forward stops at least three times",
  },
  {
    id: "X/an-empty-set-still-reaches-the-engine",
    why:
      "Remove the short-circuit that answers a continue with no breakpoints" +
      " without a round trip. §10.8 requires the control to SAY there was" +
      " nothing to reach rather than run to the end; the engine does the" +
      " opposite, so a session with no breakpoints would be sent to the last" +
      " step of the recording and seeked back — a jump the visitor did not ask" +
      " for, and one they would SEE. The restore keeps the final position" +
      " correct, which is exactly why this arm is aimed at the wire: the" +
      " position assertion alone would survive it.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `    if h.breakpoints.isEmpty():`,
    replace: `    if false:`,
    journey: "continuing-stops-at-a-breakpoint",
    assertion: "no `continue` reached the engine at all, so there was no jump to undo",
  },
  {
    id: "Y/reversing-rewinds-to-the-first-breakpoint",
    why:
      "Make reverse continue seek to the earliest breakpoint hit instead of" +
      " asking the engine to find the nearest preceding one. THE ERROR A" +
      " SINGLE BREAKPOINT CANNOT CATCH: with one breakpoint, or from a" +
      " position just after the first, 'nearest preceding' and 'first in the" +
      " file' are the same answer and this mutation is invisible. The journey" +
      " sets three and reverses from the last, and it asserts the two are" +
      " DIFFERENT before comparing, so the discrimination is not vacuous." +
      " Implemented as a seek to the recording's start, which is where a" +
      " reverse-continue that ignores the current position ends up.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `    h.continueFrom = h.session.store.debugger.val.rrTicks
    h.continueAwaiting = true`,
    replace: `    h.continueFrom = h.session.store.debugger.val.rrTicks
    if not forward:
      h.gotoTicks(0)
      return
    h.continueAwaiting = true`,
    journey: "continuing-stops-at-a-breakpoint",
    assertion:
      "the first reverse continue lands on the stop NEAREST BEFORE it, not the first in the file",
  },

  // ── The three halves of the reveal policy, one arm each ─────────────────
  //
  // A visitor reported that stepping scrolled the pane on every step and pinned
  // the position to its top edge. The fix has three separable parts — WHEN the
  // pane moves, WHERE the position lands when it does, and whether the document
  // underneath it is stable enough for either question to mean anything — and a
  // single arm that reverted the lot would prove only that journey 13 notices
  // SOMETHING. Each of these reverts exactly one part and names the assertion
  // that must go red, and R and S are written so that the assertion Q targets
  // stays GREEN under them: if it did not, the three would be one arm wearing
  // three hats.
  {
    id: "Z1/the-pane-scrolls-on-every-step",
    why:
      "Remove the guard that leaves an already-correct scroller alone, so the reveal" +
      " centres on every step whether or not the position is on screen. This is the" +
      " first half of the reported defect — 'the editor should auto-scroll only when" +
      " the caret leaves the visible area' — and it is the half NO other journey can" +
      " see: the position is still marked, still on screen and still correct, so" +
      " journeys 03, 06 and 09 stay green throughout. The only thing that changes is a" +
      " number nothing else in this directory reads." +
      " THIS ARM ALREADY EARNED ITS KEEP ONCE. Aimed at an earlier fast path above" +
      " the loop it SURVIVED, because that path could only fire when this guard would" +
      " have fired anyway — two places that agreed, one of them dead. The fast path" +
      " is gone and the policy has one home, which is the difference between a" +
      " mutation that measures something and one that measures a duplicate.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `    if (sameDoc && inside(s)) continue;`,
    replace: `    if (false) continue;`,
    journey: "source-pane-holds-still-while-the-position-is-visible",
    assertion: "SOURCE: a step to a position already on screen leaves `scrollTop` UNCHANGED",
  },
  {
    id: "Z2/the-revealed-position-is-anchored-to-the-top",
    why:
      "Anchor the reveal to the TOP of the box instead of centring it — the" +
      " `revealLineNearTop` behaviour the product had, via `scrollIntoView()`'s" +
      " no-argument form. The gate stays: the pane still moves only when the position" +
      " has left the box, so Q's assertion stays green and this arm is judged on the" +
      " destination alone. That separation is the point. It is also the second" +
      " sentence of the report — 'I would scroll with half a screen perhaps to allow" +
      " further movement without auto-scroll' — which is a claim about where the line" +
      " lands and not about whether it moved." +
      " IT IS AIMED AT THE LISTING ARM, and the first draft aimed at the source arm" +
      " and SURVIVED. The demo document is 886px against a 512px box, so its only" +
      " reveal is 138px from the end and a top-anchored scroll CLAMPS — the line lands" +
      " six rows down, satisfying every context assertion, because the scroller ran" +
      " out of document before it could put the line at the top. The chain listing is" +
      " 7975px and its reveal is nowhere near either end, so the defect is expressible" +
      " there. Which arm can express a defect is a property of the subject, not of the" +
      " assertion, and the journey states the same claim about both.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `    var centred = lineTop - (s.clientHeight - cr.height) / 2;`,
    replace: `    var centred = lineTop;`,
    journey: "source-pane-holds-still-while-the-position-is-visible",
    // REPOINTED, AND THE OLD TARGET IS THE FINDING. This arm SURVIVED two
    // independent full passes against "LISTING: the revealed position is NOT
    // the first line on screen", and the reason is that THE MUTATION ERASES ITS
    // OWN SUBJECT:
    //
    //   unmutated  LISTING  30 steps → 29 on screen, 1 DEPARTURE, 1 reveal
    //   mutated    LISTING  30 steps → 30 on screen, 0 DEPARTURES, 0 reveals
    //
    // Centring leaves half a box below the revealed line, so the walk departs
    // again a dozen steps later. Top-anchoring leaves a WHOLE box below it, and
    // thirty steps never depart a second time. The assertion then quantified
    // over nothing and `countIs(0, 0)` was green — a defect that makes itself
    // unobservable, read as a defect that was not there. The harder it bites,
    // the fewer subjects survive to notice it.
    //
    // The paragraph above claiming the SOURCE arm cannot express this — "the
    // demo document is 886px against a 512px box … a top-anchored scroll
    // CLAMPS" — has also expired: that document is now 369px of range over a
    // 517px box and produces two reveals, one of them clear of both ends and
    // landing at index 0. Repointing to the source arm would work today and
    // would be the same bet on geometry that failed here.
    //
    // So the target is the claim made over BOTH arms' reveals at once. It can
    // only lose its subject if NEITHER document produced a reveal clear of its
    // ends, and that is an asserted subject count rather than a silent zero.
    assertion: "no reveal in EITHER rendering puts the position on the first line of the box",
  },
  {
    id: "Z3/the-document-is-re-windowed-under-the-position",
    why:
      "Restore the windowing `renderPanes` used to do — drop every line above" +
      " `currentLine - 6` on every stop — while leaving the reveal policy entirely" +
      " alone. This is the SECOND mechanism of the reported defect and the reason" +
      " journey 13 does not judge `scrollTop` alone: with the document rebuilt" +
      " beneath the position on every step, the position sits at row 7 by" +
      " construction and `scrollTop` is 0 before and 0 after. Q's assertion stays" +
      " GREEN under this arm — nothing scrolls, because nothing needs to — and so" +
      " does every assertion in journeys 03, 06 and 09, which is precisely how this" +
      " half shipped. The pane moves under the reader and no reading of the scroll" +
      " offset can see it; only the position's distance from the top of the box can." +
      " The windowing is written out inline rather than restored as a call, because" +
      " an arm is one edit in one file and `openAtCurrent` no longer exists — the" +
      " sibling fix removed the constant, the proc and both call sites, so there is" +
      " nothing left to call and the mutation has to spell the window out." +
      " IT HANGS OFF `var view = view`, AND IT DID NOT USED TO. Anchored to" +
      " `noteRevealAnchor(ui.editor)` — the line above — it inserted a SECOND" +
      " `var view = view` over the one already there, and the mutated tree stopped" +
      " compiling: `hydrate.nim(594, 7) Error: redefinition of 'view'`. This arm was" +
      " therefore NEVER RAN on `dev`, not killed, for as long as both changes have" +
      " been in the tree together. It measured nothing, and the journey assertion it" +
      " is the sole guard for — the one that catches the half `scrollTop` cannot" +
      " see — had no mutation proving it bites." +
      " That is the third verdict earning its place. An rc-based harness scores a" +
      " build failure as a kill, because a red journey and a broken build both exit" +
      " non-zero; this one reports DID-NOT-BUILD and is why the gap was visible at" +
      " all rather than sitting under a green summary.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `  var view = view`,
    replace: `  var view = view
  block:
    let ai = view.editor.activeIndex
    if ai >= 0 and ai < view.editor.documents.len:
      let all = view.editor.documents[ai].lines
      var keep = all
      keep.setLen(0)
      for ln in all:
        if ln.number >= view.editor.currentLine - 6: keep.add ln
      if keep.len > 0: view.editor.documents[ai].lines = keep`,
    journey: "source-pane-holds-still-while-the-position-is-visible",
    assertion:
      "LISTING: the position moves DOWN the box while the pane holds still, rather than staying pinned to one offset",
  },
  {
    id: "P2/the-path-leaves-the-page-as-well-as-the-row",
    why:
      "Stop stating the path as data on the row. This is the FALSE PASS this" +
      " journey exists to exclude, made real: 'the row does not paint a path' is" +
      " still true — truer than before — and the pane has quietly stopped being able" +
      " to say where any frame is. It is also the live defect, because" +
      " `hydrate.rowsOf` resolves a `src:` deep link against this attribute." +
      " THIS ARM WAS DEAD FOR 24 DAYS AND SAID SO EVERY RUN, WHICH IS THE ONLY" +
      " REASON IT IS RECOVERABLE. `f388cdf` (2026-09-04, the folding pane) split" +
      " one row renderer into three — a `<summary>` for a folded parent, an `<a>`" +
      " for a linked row, a `<div>` for the rest — and re-indented the third by" +
      " four columns. The `find` still carried the OLD indentation, so it matched" +
      " zero times and `selftest.mjs` reported NEVER RAN rather than a verdict." +
      " That commit edited this file and did not move this arm, which is how a" +
      " renderer split can take an arm with it." +
      " IT NOW NAMES ALL THREE RENDERERS, and that is not tidiness. Mutating only" +
      " the `<div>` arm would leave the `<summary>` and `<a>` rows still carrying" +
      " `data-module`, and the assertion is a floor (`counted 40, needs at least" +
      " 1`) — so a one-renderer mutation would SURVIVE while the title went on" +
      " claiming the path had left the row. 'Stop stating the path as data on the" +
      " row' is a claim about the row, and the row has three spellings.",
    file: join(CLIENT, "src", "components", "debugger.nim"),
    // THE WHOLE THREE-WAY BRANCH, because `\`data-module\` = f.module` occurs
    // three times and `find` demands exactly one occurrence. Spanning the
    // branch is also what makes the mutation honest: see the note above.
    find: `      ui:
        summary(class = cls, \`data-step\` = $f.step, \`data-anchor\` = f.anchor,
                title = tip, \`data-module\` = f.module):
          raw frameCells(f)
    elif f.href.len > 0:
      ui:
        a(class = cls, href = f.href, \`data-step\` = $f.step,
          \`data-anchor\` = f.anchor, title = tip,
          \`data-module\` = f.module):
          raw frameCells(f)
    else:
      ui:
        tdiv(class = cls, \`data-step\` = $f.step, \`data-anchor\` = f.anchor,
             title = tip, \`data-module\` = f.module):
          raw frameCells(f)`,
    replace: `      ui:
        summary(class = cls, \`data-step\` = $f.step, \`data-anchor\` = f.anchor,
                title = tip, \`data-module\` = ""):
          raw frameCells(f)
    elif f.href.len > 0:
      ui:
        a(class = cls, href = f.href, \`data-step\` = $f.step,
          \`data-anchor\` = f.anchor, title = tip,
          \`data-module\` = ""):
          raw frameCells(f)
    else:
      ui:
        tdiv(class = cls, \`data-step\` = $f.step, \`data-anchor\` = f.anchor,
             title = tip, \`data-module\` = ""):
          raw frameCells(f)`,
    journey: "call-trace-names-its-frames-in-full",
    assertion: "SERVED: rows carry their path as data",
  },
  {
    id: "P3/the-panel-drops-the-path-it-was-given-to-hold",
    why:
      "Remove the one fact that makes the path's departure from the row safe. The" +
      " row stops painting it, the panel stops stating it, and the path is then" +
      " reachable on hover and nowhere a reader can select or read it at length —" +
      " which is the trade this change is only allowed to make because the panel" +
      " holds the other end of it.",
    file: join(CLIENT, "src", "debugger", "session_view.nim"),
    find: `      result.facts.add selectionFact("Source", where, identifier = true)`,
    replace: `      discard where`,
    journey: "call-trace-names-its-frames-in-full",
    assertion: "SERVED: the selection area states the path the row no longer paints",
  },
  {
    id: "P4/no-frame-is-current-on-a-live-session",
    why:
      "Remove the position fallback and wait for `CallFrame.current` alone. This is" +
      " not a hypothetical: `CalltraceVM.selectedEntry` is read and never written," +
      " so on a hydrated session NO frame is ever marked, and the panel measured" +
      " here fell through to the source line while 49 frames were on screen beside" +
      " it. The arm is the reason that fallback exists, and it targets a LIVE" +
      " assertion because the served page — where the demo producer does mark a" +
      " frame — stays green throughout." +
      " THIS ARM WAS DEAD AND HAS BEEN REPAIRED: its `find` still carried the" +
      " `and v.controls.step > 0` conjunct that the guard shed when step 0 was" +
      " recognised as a real position, so the string occurred ZERO times and the" +
      " arm silently proved nothing about the assertion below." +
      " AND THEN IT SURVIVED, WHICH SAID SOMETHING ABOUT THE PRODUCT AND NOT" +
      " ABOUT THE JOURNEY. The mutation moved: it was aimed at" +
      " `session_view.selectionDetail`'s position fallback, and the sentence" +
      " above — \"`CalltraceVM.selectedEntry` is read and never written\" — has" +
      " not been true since `selectLandingFrame` landed. There are now TWO" +
      " writers of `selectedEntry` (`selectCalltraceFrame` on a row click," +
      " `selectLandingFrame` on the landing), so a frame is marked on every" +
      " surface a journey reaches: the demo producer marks one on the served" +
      " page, and the landing seed marks one on a live session. With a frame" +
      " marked, `selectionDetail`'s FIRST loop always sets `chosen` and the" +
      " fallback beneath it is unreachable — removing it changed nothing" +
      " observable, which is what a survival on a correct assertion means." +
      " Two readings established that rather than assuming it: the arm survived" +
      " the post-click assertion (`clicked=\"calculate_damage\"" +
      " panel=\"calculate_damage\"` — the click writes the selection itself), and" +
      " then survived a newly added ARRIVAL assertion too, which is the reading" +
      " the fallback would have to be load-bearing for." +
      " A THIRD READING RULED OUT THE OBVIOUS REPAIR. Re-aiming the mutation at" +
      " the landing seed's own position walk — `selectLandingFrame`'s" +
      " `if lines.len == 0: return false` forced true, so the walk never runs —" +
      " ALSO survived, at \"counted 1, the claim says 1\": a frame was still" +
      " current on arrival. `selectLandingFrame` tries the recovery ANCHOR first" +
      " (`if anchor.len > 0 and s.selectCalltraceFrame(anchor): return true`) and" +
      " returns before the walk, so on this subject the anchor is what marks the" +
      " frame. That is a third writer standing behind the second." +
      " SO THIS ARM IS LEFT POINTED AT THE CODE IT IS ABOUT, SURVIVING, AND SAID" +
      " SO. Retargeting it at whichever writer happens to be reachable would" +
      " make it a passing arm that no longer names the fallback in its own" +
      " title, and the honest state of the fallback is: unreachable on every" +
      " surface the journeys can currently drive, because three separate writers" +
      " mark a frame before `selectionDetail` ever consults it. Killing this arm" +
      " needs a SUBJECT, not a stronger assertion — a live session with no" +
      " recovery anchor whose `visibleLines` are empty at seed time — and the" +
      " assertion it now names is the one that would see it the moment such a" +
      " subject exists. The assertion is a genuine gain regardless: this journey" +
      " gathered `current` on every row and a `selection` panel read, and" +
      " asserted on NEITHER for the live arm, so nothing checked that a live" +
      " landing marks a frame at all.",
    file: join(CLIENT, "src", "debugger", "session_view.nim"),
    find: `  if chosen < 0 and v.controls.positioned:
    for i, f in v.calltrace.frames:
      if f.step > 0 and f.step <= v.controls.step: chosen = i`,
    replace: `  if false:
    discard`,
    journey: "call-trace-names-its-frames-in-full",
    assertion: "LIVE: exactly one frame is current on arrival, before anything is clicked",
  },
  {
    id: "SC1/the-scrubber-is-only-an-animation",
    why:
      "Make every scrub seek a no-op while leaving the painting alone. This is THE" +
      " defect journey 12 was written against and the cheapest way to build the" +
      " control wrongly: the handle follows the pointer perfectly, the cursor" +
      " changes, the readout counts up, and the session never moves — a decoration" +
      " with a grab cursor. Note which assertion it is aimed at. The mid-drag" +
      " tracking check stays GREEN with this in place, because the handle really" +
      " does track, and that is exactly why 'the handle moved' cannot be the" +
      " verdict.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `  if step <= 0: return
  h.gotoTicks(step, onSettled = proc() =`,
    replace: `  if step <= 0 or true: return
  h.gotoTicks(step, onSettled = proc() =`,
    journey: "the-timeline-can-be-dragged",
    assertion: "every drop moved the marked source position, not only the readout",
  },
  {
    id: "SC2/the-handle-waits-for-the-engine",
    why:
      "Stop painting the handle under the pointer, so it only moves when a seek is" +
      " answered. The session still ends up exactly where it was dropped — every" +
      " landing assertion stays green — and the control becomes unusable, because" +
      " on a real chain capture a seek takes about 2.1 s and the handle spends the" +
      " whole gesture two seconds behind the hand. Aimed at the REAL arm because" +
      " that is where the lag is large enough to be a fact rather than a" +
      " stopwatch argument, and because it is the arm that proves the mid-drag" +
      " reading is doing work no post-release reading could do.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `  let track = ui.controls.querySelector(".dctl")
  if track == nil: return
  let p = DebugControlsPane(step: step, totalSteps: totalSteps, positioned: step > 0)`,
    replace: `  let track = ui.controls.querySelector(".dctl")
  if track == nil or true: return
  let p = DebugControlsPane(step: step, totalSteps: totalSteps, positioned: step > 0)`,
    journey: "the-timeline-can-be-dragged",
    assertion: "REAL: the handle stayed under the pointer even while the engine lagged behind it",
  },
  // ── THE ARM THAT IS NOT HERE, AND WHERE ITS DEFECT IS COVERED INSTEAD ──
  //
  // There was an arm `SC-stale/the-drop-point-loses-to-a-stale-target`, restoring the
  // coalescing regression that shipped in the drag's first draft: a target
  // decided when an earlier seek settled, issued after a newer one had already
  // gone out, so the gesture finished on a step the visitor merely dragged
  // THROUGH (released at 1052, ended at 707).
  //
  // IT SURVIVED, AND THE HONEST READING IS THAT THIS LAYER CANNOT JUDGE IT.
  // Reproducing the defect needs a pointer move to arrive after the in-flight
  // slot is released and before the deferred send — a window one microtask
  // drain wide. Across roughly two dozen chances in a full journey run, no real
  // pointer move landed there. Forcing it with injected pointer events from
  // deep in the microtask queue did produce the stale REQUEST, and still not
  // the stale resting place, because the engine's own latency varies by a
  // factor of forty-five between the demo recording (46 ms median) and a real
  // chain capture (~2.1 s) and the staging depends on which one answers when.
  //
  // An arm that reproduces its own defect only sometimes is a coin, not
  // evidence, and a green run containing one is worse than no arm at all.
  //
  // So the rule moved out of the browser instead: `client/src/debugger/
  // scrub_queue.nim` is the coalescing decision as ordinary data, and
  // `client/tests/test_scrub_queue.nim` states that exact ordering as six
  // lines with no clock in it, plus a MUTATION BITE case writing out the
  // defective variant and showing it lands on the dragged-through step. Two
  // deliberate mutations of the shipping module were checked by hand: removing
  // the pending-clear reddens suite 1 case 2 and nothing else, and removing
  // `drain`'s `nxt != sent` guard reddened NOTHING — which is how that guard
  // was found to be unreachable and deleted, with the invariant it claimed
  // asserted across a sixty-move drag instead.
  //
  // What journey 12 still owns is the end-to-end claim: the handle tracks the
  // pointer while the button is down, and the session's own `data-step`
  // afterwards is the step the release point names.
  {
    id: "SC3/the-affordance-ships-without-the-gesture",
    why:
      "Put the seekable class on the track in the RENDERER, so the scriptless build" +
      " carries it too. That build has no bundle, so nothing there can honour it —" +
      " which makes this the house defect in its purest form, after the plus-cursor" +
      " on rows that were not clickable and the `cursor: pointer` that outlived the" +
      " click handler it belonged to (with a spec asserting the class by name). It" +
      " is a ONE-WORD edit and it changes nothing a visitor of the hydrated page" +
      " could see, which is precisely why the guard has to read the other artefact" +
      " rather than the DOM in front of it.",
    file: join(CLIENT, "src", "components", "debugger.nim"),
    find: `      tdiv(class = "dctl"):`,
    replace: `      tdiv(class = "dctl seekable"):`,
    journey: "the-timeline-can-be-dragged",
    assertion: "the scriptless build promises no gesture: no role, no tab stop, no range, no cursor class",
  },
  {
    id: "SC4/the-handle-stops-telling-the-truth",
    why:
      "Freeze the drawn playhead at the first tick, leaving the drag untouched." +
      " This is the QUIETER member of the same defect family — not a control that" +
      " refuses to take you somewhere, but one that lies about where you are — and" +
      " it is the form the drag made newly possible, because painting the handle" +
      " from a pointer added a second writer of a readout that used to have one." +
      " Every drag assertion stays green: the mid-drag paint goes through" +
      " `paintScrubber`, which is not mutated, and the landings are read from the" +
      " session. Only the stepping readings, taken through the toolbar's entirely" +
      " separate sender, can see it.",
    file: join(CLIENT, "src", "components", "debugger.nim"),
    find: `  let filled = p.markedTick`,
    replace: `  let filled = (if p.positioned: 1 else: 0)`,
    journey: "the-timeline-can-be-dragged",
    assertion: "after every toolbar step the handle sits on the tick the session's own step names",
  },
  {
    id: "SC5/only-a-drag-counts-as-a-gesture",
    why:
      "Stop seeking on the press, so the control answers a drag and ignores a" +
      " click. A visitor who has just learnt the track is draggable will click it," +
      " and this is the version of the product where that does nothing — or worse," +
      " re-seeks to wherever the previous drag ended, because the release path" +
      " still commits the last target. The drags all keep working, which is the" +
      " point: the click was a deliberate decision and it needs an assertion of its" +
      " own or it is one refactor from being dropped as redundant.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `    # THE PRESS SEEKS. See the \`scrubbing\` field block: a click on the track is
    # a press and a release at one point, so making the press act is what makes
    # a bare click seek there, with no second code path to keep in agreement.
    scrubTo(stepUnderPointer(track, pointerX(ev))))`,
    replace: `    discard track)`,
    journey: "the-timeline-can-be-dragged",
    assertion: "a click on the track, with no drag at all, takes the session to that point",
  },
  {
    id: "SC6/the-keyboard-goes-dead-again",
    why:
      "Return from the keydown handler before it reads a key. The slider keeps" +
      " `role=\"slider\"` and its tab stop, so it is still announced as a range" +
      " control and still focusable — and no key moves it, which is a" +
      " `role=\"button\"` that neither Enter nor Space activates wearing a" +
      " different name. This route has shipped that once already. The arm exists" +
      " because the real defect here was not a missing handler but a WORKING one" +
      " whose key never matched: `keyName` was declared `string`, so Nim wrapped" +
      " it in `toJSStr`, which walks its argument as character codes and returns" +
      " something no branch matches — it compiled, ran, threw nothing, and every" +
      " key fell through to `else`.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `    if track == nil: return
    let total = totalNow()`,
    replace: `    if track == nil: return
    if true: return
    let total = totalNow()`,
    journey: "the-timeline-can-be-dragged",
    assertion: "the slider answers the keyboard it puts itself in the tab order for",
  },
  {
    id: "SC7/End-asks-for-a-coordinate-past-the-end",
    why:
      "Put back the number `End` used to ask for. This is not a synthetic" +
      " mutation — it is the defect as it shipped, and it was found by the" +
      " assertion it is aimed at. `totalSteps` is a COUNT and the time" +
      " coordinates are zero-based, so `total` is one past the last step the" +
      " recording has; the engine does not refuse it, it PANICS" +
      " (`load_local_calltrace: invalid step_id`) and traps the WASM module, and" +
      " the session answers nothing for the rest of the visit. Measured on a" +
      " 345-step recording: ticks 343 and 344 answered, 345 killed it, and a" +
      " `Home` pressed afterwards did nothing at all. Nothing in the repository" +
      " had ever asked for that coordinate — the drags release at 0.9 — so the" +
      " one value that ends the session sat exactly where no check looked." +
      " THIS ARM SURVIVED AT \"counted 8, the claim says 8\", and the walk it was" +
      " aimed at is why. The engine paints the stop on its way down, so" +
      " `data-step` changes and `End` scores as \"moved\" while the module traps" +
      " underneath — and `End` is the LAST key the control advertises, so no" +
      " gesture ever followed it. Everything downstream read a corpse: the" +
      " tooltip verdict is a DOM attribute read, and a trap inside the replay" +
      " worker raises no `pageerror` on the document, which is the only thing" +
      " `probe.mjs` listens for. `settlePosition` had computed `alive` on every" +
      " reading in the loop and the loop threw all eight away. The arm now names" +
      " the assertion that presses one more key afterwards — the symptom above," +
      " stated as a verdict — and it kills with \"alive=false settled=false —" +
      " Home moved 658 -> 658\"." +
      " RE-AIMED 2026-10-29, WITH THE ENGINE PIN: the `meta.dat` 7 engine" +
      " (codetracer c0408ecad) returns an error for an out-of-range step where" +
      " 571c64cca's `.expect(\"load_local_calltrace: invalid step_id\")` panicked," +
      " so the session survives and the assertion above stays green (measured:" +
      " SURVIVED, \"alive=true — Home moved 658 -> 1\"). The defect did not go" +
      " away; its symptom moved. `End` now asks for a step that does not exist and" +
      " goes nowhere, and the key walk reports it by name: \"answered … Home:658->1;" +
      " INERT End@658 — counted 7, the claim says 8\". The arm is aimed there. The" +
      " assertion it used to name stays in the journey, against an engine that" +
      " traps again.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `      of smEnd: lastStep(total)`,
    replace: `      of smEnd: total`,
    journey: "the-timeline-can-be-dragged",
    assertion: "every key the scrubber advertises moves the session",
  },
  {
    id: "SC8/the-scrubber-stops-naming-its-keys",
    why:
      "Reduce the scrubber's tooltip to the control's name, which is what it" +
      " said for the whole life of the control: `role=\"slider\"`, a tab stop," +
      " eight keys answered, and not one of them named anywhere a visitor could" +
      " read. That is the same complaint a visitor made about the stepping" +
      " buttons beside it, and the arm exists because a sentence derived from a" +
      " table is exactly the kind of thing a later edit replaces with a literal" +
      " that then stops tracking the table.",
    file: join(CLIENT, "src", "debugger", "keymap.nim"),
    find: `  ScrubName & " — " & parts.join(", ")`,
    replace: `  ScrubName`,
    journey: "the-timeline-can-be-dragged",
    assertion: "the tooltip names every key the control advertises",
  },

  // ── THE CHORD IN THE TOOLTIP, WHICH IS WHAT WAS REPORTED (journey 20) ────
  //
  // The keymap landed with no mutation arm at all, and its Nim suite is where
  // the composition is checked. That suite compares the RENDERER'S OUTPUT
  // STRING; this arm is aimed at the assertion that reads the attribute off a
  // hydrated page, because a renderer that is correct and a page that never
  // shows its output is this route's signature defect and the Nim suite cannot
  // tell the difference.
  {
    id: "KB1/the-tooltip-drops-the-chord",
    why:
      "Return the control's plain name from the keymap-aware `controlLabel`, so" +
      " the button is labelled exactly as the served frame labels it. The chord" +
      " is still bound, the dialog still lists it, and the one channel the" +
      " visitor's report was about — 'I still don't see the keyboard shortcuts" +
      " being displayed in the tooltips of the debugger control buttons' —" +
      " silently stops carrying it. Every Nim assertion about the DIALOG, every" +
      " assertion about dispatch, and the chord that steps the session all stay" +
      " green.",
    file: join(CLIENT, "src", "debugger", "keymap.nim"),
    find: `  if not bound: name
  else: name & " (" & describe(c) & ")"`,
    replace: `  if not bound: name
  else: name`,
    journey: "a-chord-steps-the-session",
    assertion: "every button's tooltip names the chord the dialog gives that same move",
  },

  // ── THE PLAYHEAD, AS A FACT JOURNEY 06 CAN NOW SEE (journey 06) ──────────
  //
  // Both arms exist because that journey's one conditional assertion could not
  // fail. It read
  //
  //     const reportsPosition = Number(live.facts.step) > 0 && …;
  //     j.expect(!reportsPosition || (live.facts.marked === 1 && …), …)
  //
  // and BOTH of its subjects land on step 0 — the engine's `run-to-entry` parks
  // at tick 0 and says so — so the antecedent was false on every run, and the
  // assertion asserted nothing on a journey that was green throughout.
  //
  // The replacement asserts the tick UNCONDITIONALLY, on both the served frame
  // and the live one, as a PAIR: which tick carries `.at` and how many carry
  // `.on`. These two arms are aimed one at each, and they are aimed at different
  // halves on purpose — PH1 moves the playhead without changing whether there is
  // one, PH2 removes it without moving anything else. A single arm could not
  // tell those apart, and the second is the defect this journey missed.
  {
    id: "PH1/the-playhead-drifts-back-a-tick",
    why:
      "Truncate instead of rounding when the step is turned into a tick, which is" +
      " the exact regression `markedTick`'s header records: every position in the" +
      " trace is drawn EARLIER than it is, by up to a whole tick, in one direction." +
      " The playhead is still there, still moves, still leads a correct elapsed run" +
      " — only its ARITHMETIC is wrong, which is why nothing that asks whether a" +
      " playhead exists can see it. Aimed at the SERVED frame: at step 128 of 1315" +
      " the tick goes 5 -> 4, while the live frame sits at step 0 where truncation" +
      " and rounding agree, so this arm reddens the served assertion and leaves the" +
      " live one green.",
    file: join(CLIENT, "src", "debugger", "session_view.nim"),
    find: `  else: clamp(int(p.fraction * float(TimelineTicks) + 0.5),`,
    replace: `  else: clamp(int(p.fraction * float(TimelineTicks) + 0.0),`,
    journey: "position-survives-hydration",
    assertion: "HYDRATED-SERVED: the playhead is on the tick the session's own step names",
  },
  {
    id: "PH2/a-session-at-tick-zero-has-no-position-again",
    why:
      "Restore `positioned = step > 0` in `projectControls` — the defect this" +
      " journey's header describes and could not assert. `ReplayDataStore`" +
      " initialises `rrTicks` to 0, so a session the engine has PARKED on the first" +
      " step and a session that has heard nothing hold the same number; reading the" +
      " number instead of the arrival makes 48 ticks with not one marked, on a page" +
      " whose served frame had just drawn the playhead on tick 18. Nothing else" +
      " changes: the source mark stays, `data-step` stays, every other assertion in" +
      " the journey stays green. That is what made it invisible, and it is why the" +
      " tick had to become a fact `probe.mjs` collects.",
    file: join(CLIENT, "hydrate", "session_project.nim"),
    find: `  result.positioned = engineReported or served.positioned`,
    replace: `  result.positioned = step > 0`,
    journey: "position-survives-hydration",
    // AIMED AT STEP 0, BECAUSE THAT IS THE ONLY STEP THE DEFECT IS WRONG AT.
    // `step > 0` bites only where the step IS zero, and neither landing is
    // there any more — measured, the demo arm lands at step 5 of 1315 and the
    // chain arm at step 1 of 790 — so aimed at either landing's playhead this
    // SURVIVED on every run from 2026-10-16 to 2026-12-08 (registered in
    // `known-survivors.json` until then). Journey 06 now takes each session to
    // step 0 by clicking the call-trace row that names it, waits for the engine
    // to answer 0, and judges the playhead there. Measured on 384f1105 with
    // this mutation: `step 0 of 1315 names tick 1 of 48 — drew 48 ticks,
    // playhead on 0 (0 marked)`, against `playhead on 1 (1 marked)` without it.
    assertion: "HYDRATED-AT-STEP-0: the playhead is on the tick the session's own step names",
  },

  // ── THE CURSOR SWEEP'S NEW ROLES (journey 12) ────────────────────────────
  //
  // The sweep's interactive selector had fallen behind the product: it named no
  // `[role="slider"]`, so the scrubber — the one control whose correct cursor is
  // not `pointer` — was never measured, and it spelled "inert" as `[disabled]`
  // while `renderControls` spells it `aria-disabled`, so eight dead buttons were
  // required to show the hand and never had a subject to prove it on.
  {
    id: "CU1/the-scrubber-offers-the-wrong-hand",
    why:
      "Give the track `cursor:pointer`. This is the fix a sweep with ONE expectation" +
      " across all roles would have forced: a range is dragged to a value, not" +
      " clicked to one, and a pointing hand on a continuous control says the wrong" +
      " thing about the gesture. It is also the shape of the sibling repository's" +
      " `build-clickable` defect, where a class kept `cursor:pointer` with a spec" +
      " pinned to the class name. Note that §13's INVERSE catches it too — the" +
      " slider is deliberately not in `CLICKABLE`, so a hand there has no clickable" +
      " ancestor and is reported as an orphan. The two directions cross-check.",
    file: join(CLIENT, "src", "components", "debugger_css.nim"),
    find: `.dctl.seekable{cursor:grab}`,
    replace: `.dctl.seekable{cursor:pointer}`,
    journey: "a-clickable-surface-shows-the-hand",
    assertion: "the timeline scrubber, which is dragged and not clicked — each computes `grab`",
  },
  {
    id: "CU2/the-hand-never-closes",
    why:
      "Leave the offer and remove the operation: the track keeps `grab` at rest and" +
      " stops going to `grabbing` under the pointer. Every at-rest reading in the" +
      " file stays green, because at rest nothing changed — this is only visible to" +
      " a reading taken with the button still down, which is the one reading a" +
      " cursor sweep has no reason to take unless somebody wrote it. `.scrubbing`" +
      " and `:active` are removed together, since the pointer is captured for the" +
      " duration and either alone would leave the other answering.",
    file: join(CLIENT, "src", "components", "debugger_css.nim"),
    find: `.dctl.seekable:active,.dctl.scrubbing{cursor:grabbing}`,
    replace: `.dctl.seekable:active,.dctl.scrubbing{cursor:grab}`,
    journey: "a-clickable-surface-shows-the-hand",
    assertion: "the scrubber closes the hand while it is being dragged, and offers it open at rest",
  },
  {
    id: "CU3/a-dead-control-offers-the-hand",
    why:
      "Give the inert stepping buttons `cursor:pointer`. §13's second half, broken" +
      " as plainly as it can be — eight controls that cannot be operated, saying" +
      " they can. This arm is the reason the inert population is judged on the" +
      " NO-SCRIPT frame at all: the hydrated arm settles on `controlsLive > 0` and" +
      " has zero inert buttons, so the same mutation there reddens nothing. An" +
      " assertion whose subject set is empty on every arm that runs it is the" +
      " failure this whole directory is written against.",
    file: join(CLIENT, "src", "components", "debugger_css.nim"),
    find: `.dcbtn.off{background:var(--bt-surface-raised);
  color:var(--bt-text-subtle);border-color:var(--bt-border-subtle);
  cursor:not-allowed}`,
    replace: `.dcbtn.off{background:var(--bt-surface-raised);
  color:var(--bt-text-subtle);border-color:var(--bt-border-subtle);
  cursor:pointer}`,
    journey: "a-clickable-surface-shows-the-hand",
    assertion:
      "NO-SCRIPT: inert stepping controls, which cannot be operated — each computes `not-allowed`",
  },
  {
    id: "CU4/a-role-the-sweep-has-never-heard-of",
    why:
      "Relabel the scrubber `role=\"progressbar\"` — which is precisely what" +
      " `tickClass`'s header says this control must not be mistaken for, and a" +
      " plausible edit for someone who has only seen the elapsed run. The point of" +
      " the arm is not the role: it is that ADDING A ROLE IS HOW THIS SWEEP WENT" +
      " STALE. `role=\"slider\"` arrived on the track from a change with no reason to" +
      " think about the cursor journey, and nothing here noticed for as long as the" +
      " control existed. The inventory assertion is that omission mechanised, and" +
      " this proves it fires.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: `  track.setAttribute("role", "slider")`,
    replace: `  track.setAttribute("role", "progressbar")`,
    journey: "a-clickable-surface-shows-the-hand",
    assertion:
      "every role the page uses is one this sweep either expects a cursor for or knows is not actuated",
  },

  // ── the omniscience overlay (journey 18) ─────────────────────────────────
  //
  // Two arms, aimed at two things the overlay claims — and NOT at "the overlay
  // is present", which was TRUE throughout the defect on the served frame and is
  // the false pass journey 18 is written against.
  //
  // ONE ARM WAS TRIED AND WITHDRAWN, and it is worth the lines. "Keep the first
  // flow window and drop every later one" should be a kill and cannot be:
  // measured on the wire, the engine ALREADY answers every `ct/load-flow` with
  // one window computed for tick 0 whatever position was asked about, so
  // freezing it changes nothing observable. That is journey 19's defect, and
  // the arm that would have proved journey 18 could see it is exactly the arm
  // that proves journey 18 cannot. Journey 19 exists because of it.

  // `F1/an-overlay-of-names-with-no-values` MOVED TO CODETRACER, 2026-10-29. The code it mutated
  // (`client/hydrate/live_*.nim`, or the landing call in `hydrate.nim`)
  // was removed when the live session became the Embed SDK's
  // DebuggerSession; the job is the SDK's now, so the claim is graded
  // there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm F1 — `flow_vm.flowValueOf` draws a recorded string blank — killed by "a recorded string is drawn with its text".

  // `F2/the-engine-window-never-reaches-the-pane` MOVED TO CODETRACER, 2026-10-29. The code it mutated
  // (`client/hydrate/live_*.nim`, or the landing call in `hydrate.nim`)
  // was removed when the live session became the Embed SDK's
  // DebuggerSession; the job is the SDK's now, so the claim is graded
  // there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm F2 — `flow_vm.applyFlowUpdate` refuses every window — killed by test_stop_loader "one stop asks for its flow window once, and the window is adopted".

  // A THIRD ARM WAS TRIED AND WITHDRAWN TOO — `flow_view.applyFlow`'s rule 1,
  // `if pane.availability != srcSourceLevel: return`, aimed at what is now the
  // journey's two absence assertions ("REAL:" and "SOURCE-SHOWN: a session that
  // recorded no values is given no values overlay"; it was one arm and one
  // assertion, spelled "REAL: an instruction-level session is given no values
  // overlay", before the journey gained its second absence subject).
  //
  // IT SURVIVES ON BOTH, AND THE REASON RECORDED HERE FOR THE FIRST ONE WAS
  // WRONG. It read: "the gate is doubled — `session_project.projectReplayPanes`
  // only calls `applyLiveFlow` inside `if result.editor.availability ==
  // srcSourceLevel`". There is no such `if`. `projectReplayPanes` calls
  // `applyLiveFlow` unconditionally and branches on its RETURN VALUE, which is
  // a different arrangement with a different reason (see `applyLiveFlow`'s
  // header: calling `applyFlow` unconditionally would clear the rail on every
  // position whose window has not landed).
  //
  // WHAT ACTUALLY HOLDS EACH ONE, MEASURED on the built site with the worker
  // wrapped, five `step-forward`s per subject:
  //
  //   * the instruction listing — `pane.availability` is not `srcSourceLevel`,
  //     so rule 1 is genuinely the gate, and it is the ONLY one. This arm would
  //     bite here. It stays withdrawn because it cannot bite on the other
  //     subject, and an arm that kills one of two assertions written against
  //     one claim reads as covering both.
  //
  //   * the rung-2 capture — `availability` IS `srcSourceLevel` (the page
  //     declares it: the source island holds 32 resolved Noir files), so rule 1
  //     does not fire at all. Two other things hold the overlay empty, and both
  //     are absences of DATA rather than refusals: the engine answers
  //     `ct/load-flow` with 13 steps carrying ZERO values, and the window's path
  //     is the `.avm` instruction pseudo-file, which matches none of the pane's
  //     Noir documents, so `applyFlow` returns at `index < 0`.
  //
  // That second reading is why the SOURCE-SHOWN assertion is not a tautology.
  // Nothing in the product refuses to draw an overlay on that page; if the
  // engine ever answered it with values keyed to a Noir document, they WOULD be
  // drawn on lines whose values were never recorded, and the assertion goes red.
  // It guards a real direction, and no single-line mutation can simulate it.
  {
    id: "O4/the-control-does-not-say-what-it-would-answer",
    why:
      "Drop the classified expression out of the origin control's own title, leaving" +
      " the label 'Trace to origin: ' with nothing after it. Every other reading of" +
      " the surface is unmoved — the control is rendered, it is rendered on exactly" +
      " the two values whose origin the engine classified, and the labelled and" +
      " authored counts both still read 2 — so this is the shape a presence check" +
      " cannot see, and the shape a `startsWith` check cannot see either. It is the" +
      " same NR-05 direction as O2 arriving through the label instead of through the" +
      " guard: the button says it will answer and names no answer. The journey" +
      " printed these titles as notes for its whole life and asserted nothing about" +
      " them, so the evidence sat two lines above a green verdict.",
    file: join(CLIENT, "src", "components", "debugger.nim"),
    find: `                   title = "Trace to origin: " & v.origin):`,
    replace: `                   title = "Trace to origin: "):`,
    journey: "a-value-can-be-traced-to-its-origin",
    assertion: "and each control names the origin it would trace to",
  },
  // `R/the-landing-position-is-never-asked-about` MOVED TO CODETRACER, 2026-10-29. The code it mutated
  // (`client/hydrate/live_*.nim`, or the landing call in `hydrate.nim`)
  // was removed when the live session became the Embed SDK's
  // DebuggerSession; the job is the SDK's now, so the claim is graded
  // there: codetracer `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py`
  // arm R — `stop_loader.follow` takes the landing stop as already loaded — killed by "a loader that starts following at a stop asks about that stop".
  {
    id: "S/the-file-list-unfolds-in-place",
    why:
      "Put the opened file list back IN FLOW. This is not an analogue of a defect," +
      " it is a defect that SHIPPED and was rejected by the reporter: the first" +
      " answer to 'the Code panel renders its tabs on multiple rows' made the strip" +
      " one row and turned the wrap into a DISCLOSURE — the same anchors unfolding" +
      " into the same wrapped grid, in place, in flow. Measured on the 32-file" +
      " bundle, the unfolded state was EIGHT rows and 196px at 1280, against the" +
      " seven rows and 172px that had been filed as the bug, so the control's open" +
      " state was larger than the thing it was written to fix." +
      " AND EVERY ASSERTION IN THAT JOURNEY WAS GREEN OVER IT. Six of them read the" +
      " CLOSED strip — one row, marked tab visible, every file reachable — and the" +
      " seventh only counted what the open state CONTAINED. None read what opening" +
      " it COST, which is why the journey certified a layout its own reporter then" +
      " rejected, and why the two assertions this arm is aimed at exist at all." +
      " The replacement is byte-for-byte the rule that shipped, so this arm" +
      " reconstructs the rejected product rather than inventing a way to break the" +
      " new one.",
    file: join(CLIENT, "src", "components", "debugger_css.nim"),
    find: `.srcallt:checked ~ .srctabs{position:absolute;top:100%;right:0;z-index:2;
  flex-direction:column;flex-wrap:nowrap;align-items:stretch;
  width:max-content;max-width:100%;`,
    replace: `.srcallt:checked ~ .srctabs{flex-wrap:wrap;`,
    journey: "a-long-file-list-fits-on-one-row",
    assertion: "opening the file list moves neither the source nor the row it opened from",
  },
  {
    id: "FJ1/the-landing-forgets-which-frame-it-resolved",
    why:
      "Discard the frame `resolveLanding` identified, keeping the coordinate —" +
      " which is the state this path was in before frame identity landed, and" +
      " the exact shape of 'the anchor is computed, rendered, and dropped at the" +
      " moment of use'. The link still resolves, the notice still says where it" +
      " landed, `?t=` still seeks; only WHICH FRAME is thrown away. On the" +
      " subject journey 26 drives, six links share one coordinate, so a landing" +
      " that keeps only the coordinate cannot tell them apart and the served" +
      " mark stays on whichever frame the static producer chose.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: "  markServedFrame(root, result.frame)",
    replace: "  markServedFrame(root, -1)",
    journey: "a-link-to-a-frame-arrives-at-that-frame",
    assertion: "the row each link marks is the row that link NAMED",
  },
  {
    id: "FJ2/the-row-stops-carrying-its-anchor",
    why:
      "Stop rendering `data-anchor` on an ordinary call-trace row. This is the" +
      " OTHER half of the same defect and it is aimed at a different assertion:" +
      " FJ1 keeps the anchor and discards what it resolved to, this keeps the" +
      " resolution and removes the anchor to resolve. `hydrate.rowsOf` reads the" +
      " attribute to build the pane `resolveLanding` matches against, so a row" +
      " without one is a row no `call:` link can name — and the mark never moves" +
      " off the frame an unlinked visit marks. Written because the anchor was" +
      " present, correct and unread once already; if it is reintroduced and then" +
      " discarded again, this is what notices.",
    file: join(CLIENT, "src", "components", "debugger.nim"),
    find: "        tdiv(class = cls, `data-step` = $f.step, `data-anchor` = f.anchor,\n             title = tip, `data-module` = f.module):",
    replace: "        tdiv(class = cls, `data-step` = $f.step, `data-anchor` = \"\",\n             title = tip, `data-module` = f.module):",
    journey: "a-link-to-a-frame-arrives-at-that-frame",
    assertion: "every one of them moved the mark off the row an unlinked visit marks",
  },
  {
    id: "FJ3/the-landing-selects-no-frame",
    why:
      "Stop seeding the call-trace selection on a landing, which is the state" +
      " this pane was in until `selectLandingFrame` landed: `projectCalltrace`" +
      " renders `current` from `selectedEntry`, and the only writer of" +
      " `selectedEntry` was a CLICK, so a hydrated session drew every frame" +
      " unmarked and threw away the mark the served page and the incoming link" +
      " had both already put on a row. Measured then: 47 served rows with one" +
      " `cur`, and one second later 48 hydrated rows with none — hydration" +
      " rendering LESS than the page it replaced, which `Page-Descriptions.md`" +
      " §7.0 forbids in exactly that direction. The mutation leaves the seam and" +
      " the flag, so nothing looks missing; it only declines to write the" +
      " pointer, which is the shape the defect actually had.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    // RE-AIMED 2026-11-08: the landing becomes a `FramePin` (`pinFrame`),
    // with `selectLandingFrame` only for a link that names no frame. Neither
    // runs under this mutation. The assertion moved with it, below.
    find: "    if h.landingAnchor.len > 0:\n      # The link's own coordinate, which `afterReady` seeks to; a link with\n      # none settles wherever the frame is first held.\n      h.pinFrame(h.landingAnchor,\n                 if h.landing.coordinate > 0: h.landing.coordinate else: -1)\n    else:\n      discard h.session.selectLandingFrame(\"\")",
    replace: "    discard  # MUTATED: the landing selects no frame",
    journey: "a-link-to-a-frame-arrives-at-that-frame",
    // RE-AIMED, and the move is the point rather than a detail. This arm used
    // to name the CONTROL assertion, which reads the pane before the engine —
    // and it only ever flipped that assertion because journey 26's reads were
    // UNPINNED and sometimes landed on the hydrated pane by accident. When the
    // reads were pinned to the pre-engine state the defect became invisible to
    // it and this arm SURVIVED, measured. The mutation is unchanged; what it
    // needed was an assertion that looks where the defect is, which is the
    // hydrated pane, and journey 26 now makes one.
    //
    // AND RE-AIMED AGAIN 2026-11-08, to the IDENTITY. Since the SDK follows
    // the debugger's call (codetracer `markReady`, `f288cfadc3`) a row is
    // marked after every move whatever the landing does, so the §7.0 floor
    // holds under this mutation and naming it would let the arm survive.
    // What the landing alone contributes now is WHICH frame, and that is
    // what goes red: all six links arrive at the follow's frame.
    assertion: "and it is STILL the frame the link named, carried across by anchor",
  },
  {
    id: "FJ4/the-landing-forgets-its-anchor-across-hydration",
    why:
      "Seed the live selection with NO anchor, so the pane falls back to the" +
      " frame the session is stopped in instead of the frame the LINK named." +
      " This is the half of the landing that only exists after hydration and it" +
      " is the one a pre-engine reading cannot see: `markServedFrame` has already" +
      " marked the right served row, `selectLandingFrame` still runs, the flag is" +
      " still set and the pane still marks exactly one row — so §7.0's floor is" +
      " untouched and only the IDENTITY is wrong. On this subject that is the" +
      " whole claim: six frames share step 59, `selectionDetail` resolves an" +
      " empty anchor to the innermost of them, and all six links land on" +
      " `Poseidon2::hash_internal` after hydration however they were marked" +
      " before it. `Click-Navigation.md` §4 is the rule being broken — the" +
      " identity, not the index, is the thing that must survive the change of" +
      " numbering between 47 served rows and 48 live ones.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    // RE-AIMED 2026-11-08: the anchor is the landing's `FramePin` since the
    // SDK started following the debugger's call; a pin with no anchor holds
    // nothing, so the follow's frame stays marked.
    find: "      h.pinFrame(h.landingAnchor,",
    replace: "      h.pinFrame(\"\",  # MUTATED: the anchor is dropped",
    journey: "a-link-to-a-frame-arrives-at-that-frame",
    assertion: "and it is STILL the frame the link named, carried across by anchor",
  },
  {
    id: "FP1/the-follow-overrides-the-chosen-frame",
    why:
      "Never undo the SDK's follow. Since codetracer `f288cfadc3` the shared" +
      " Call Trace marks the call the debugger is in after every move, and a" +
      " move BY FRAME (a §6.0a link, a row click) lands on a step several" +
      " frames share, where the engine reports the innermost one as current." +
      " `FramePin` holds the chosen frame against that mark at its coordinate;" +
      " with the hold gone, every link and click on the six frames open at" +
      " step 59 marks the follow's frame instead. Measured before the pin" +
      " existed: all six links of journey 26 arrived at `enqueued-call-0`.",
    file: join(CLIENT, "hydrate", "hydrate.nim"),
    find: "  if h.pin.anchor.len == 0 or h.pin.applying or h.session.calltrace.isNil:\n    return",
    replace: "  return  # MUTATED: the SDK's follow is never undone",
    journey: "a-link-to-a-frame-arrives-at-that-frame",
    assertion: "and it is STILL the frame the link named, carried across by anchor",
  },
  // `FP2/a-shared-row-click-pins-nothing` MOVED TO CODETRACER, 2026-11-08.
  // A click on a shared Call Trace row is the SDK's: it selects the row's
  // call with `selectCallForMove`, and the follow leaves that selection alone
  // at the stop the click's jump lands on. Graded there:
  // `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py` arm CK —
  // the follow undoes a row click — killed by "the clicked call stays marked
  // at the stop the jump lands on" (codetracer a3986b0de1). Journey 25 reads
  // the clicked row back on the live page.
  // `CT1/two-frames-answer-to-one-identity` MOVED TO CODETRACER, 2026-10-31.
  // It mutated `session_project.withCallAnchors`, the served projection's
  // anchors, and SURVIVED: the live rows are the shared Call Trace's, and
  // the identity journey 25 reads off them (`data-call-key`) is the call key
  // the SDK's store takes from the engine. Graded there: codetracer
  // `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py` arm CT1 —
  // `replay_data_store` blanks every row's call key — killed by "every
  // call-trace row carries its own call key" (codetracer 52dc517ffc).
  // `SE/a-failed-call-reads-as-returning-nothing` IS GRADED IN CODETRACER
  // FROM THE START, 2026-11-02. Journey 01's failed-call verdicts read a
  // Starknet entry point's Error return and Error event, and both are drawn
  // by the SDK's shared views from the store's decode, none of it code in
  // this repository. Arm SE in
  // `src/frontend/viewmodel/tests/unit/run-hsf-sdk-mutations.py` drops the
  // return from the row in `replay_data_store.callReturnTextOf` and is killed
  // by "a failed call's return is drawn as its error" (codetracer 324806f1ed).
  // Journey 01's "jumping to an Error event marks a call whose return is an
  // error" reads the same return on the live page.
  {
    id: "PP1/the-hydrated-pane-has-one-answer-again",
    why:
      "Take away `projectEditor`'s SECOND answer for a position that resolves to" +
      " no published document, which is the state this branch was in and the" +
      " reason journey 27 existed. `aztec-testnet-frames/0x0a807e4e\u2026` runs 459" +
      " steps across two contracts at two fidelities; at 373 of them the engine" +
      " reports `/aztec/<txHash>.avm`, a bytecode object no bundle carries." +
      " `positionDocumentIndex` correctly finds nothing and `decodeSourceIsland`" +
      " correctly clears the mark \u2014 and then the page said NOTHING: 224 rows of" +
      " Noir on screen, no marked row, no position head, no note, with the" +
      " session at step 0 of 459.\n\n" +
      "      THE MUTATION LEAVES EVERYTHING ELSE STANDING, which is the point:" +
      " the listing is still published, still in the island, still one of the" +
      " pane's documents, and the served frame still marks its line. Only the" +
      " live join declines to use it. That is exactly the shape the defect had" +
      " \u2014 nothing missing, nothing broken, one pane silent about where it is.",
    file: join(CLIENT, "hydrate", "session_project.nim"),
    find: "      if holdsListing and positionDocumentIndex(paths, position.file) < 0:",
    replace: "      if false:  # MUTATED: an unresolvable position falls back to nothing",
    journey: "a-partly-positioned-recording-says-where-it-is",
    assertion: "LIVE: the pane marks the row the session is standing on",
  },
  {
    id: "PP2/the-ladder-is-a-contest-again",
    why:
      "Stop the listing joining the source documents, so the Code-pane ladder" +
      " goes back to being a CONTEST: `withSourcePositions` wins, takes the pane," +
      " and a recording that positions 86 of its 459 steps renders 32 Noir" +
      " documents and no row at all for the other 373. `Source-Resolution.md` \u00a77:" +
      " \"Partial source coverage | Source-level stepping where sources exist," +
      " instruction-level elsewhere, with the boundary visible in the source pane" +
      " rather than silent.\"\n\n" +
      "      THE SERVED FRAME SURVIVES THIS MUTATION, which is why the arm is" +
      " aimed at a LIVE assertion: the middle rung's own landing rule moves the" +
      " served step to one there IS source for (\"a page may not report a" +
      " position it is not showing\"), landing this recording on 107, so the" +
      " static page marks a line either way. Hydration lands at tick 0 and has no" +
      " counterpart \u2014 which is how a defect on 373 of 459 steps hid behind a" +
      " green static export until journey 27 was written.\n\n" +
      "      IT IS THE EXPORTER HALF, AND IT COULD NOT BE MEASURED UNTIL 6f106f2." +
      " `demo_session.nim` is exporter-only \u2014 nothing under `client/hydrate`" +
      " imports it \u2014 so mutating it never moves the hydration bundle, `nim js`" +
      " left the bundle's mtime alone, and the exporter's freshness gate refused" +
      " the build: NEVER RAN, measured here on 2026-09-06 before that commit was" +
      " on this branch. `build.sh` stamps its own output now, so the arm reaches" +
      " the product it is aimed at.",
    file: join(CLIENT, "src", "debugger", "demo_session.nim"),
    find: "  session.editor.documents.add listingDocument(listing, -1)",
    replace: "  return  # MUTATED: the listing does not join the source documents",
    journey: "a-partly-positioned-recording-says-where-it-is",
    assertion: "LIVE: the pane marks the row the session is standing on",
  },
];

const log = (s = "") => console.log(s);

// ---------------------------------------------------------------------------
// "DID NOT RUN" AND "FAILED" MUST NOT LOOK THE SAME TO A HUMAN
// ---------------------------------------------------------------------------
//
// Verification-Harness-Traps.md §1a's third verdict, applied to THE SUITE and
// not only to its arms. The arms have had it since this file was written: a
// mutation that does not compile is DID-NOT-BUILD, never a kill. The suite
// itself had two verdicts — `RESULT: OK` and `RESULT: FAILED` — and a third
// state it could reach and could not say: it never got there at all.
//
// THIS IS NOT HYPOTHETICAL AND IT IS THE WORSE FAILURE OF THE FAMILY. This
// suite has been observed dying part-way through with NO `RESULT` line, and
// **a stall producing no verdict reads to a human exactly like a suite nobody
// bothered to run.** A suite that never completes cannot tell you which of its
// arms are dead — which is the one question it exists to answer — so every
// journey's green is unbacked for as long as it is in that state. Two dead arms
// (`P4`'s `find` string occurring zero times, `break-check.mjs`'s two markers
// renamed out from under it) were found BY HAND rather than by this file
// reporting them, because this file was not reaching its summary.
//
// Three mechanisms, in increasing order of how violent an ending they survive:
//
//   1. EVERY EXIT PATH PRINTS A `RESULT:` LINE. `finish()` is the only way to
//      set an exit code, and an `exit` handler prints `RESULT: DID NOT RUN` if
//      nothing else did — which covers a `throw`, a `process.exit()` from a
//      dependency, and the top-level `catch`. The catch used to print a stack
//      and no verdict, which is exactly the shape being ruled out.
//   2. SIGINT / SIGTERM / SIGHUP ARE CAUGHT. An agent's shell wrapper giving up
//      at a timeout, a Ctrl-C, a CI cancellation: all three arrive as signals,
//      and a signal handler can both print the verdict and — see `inFlight` —
//      put the mutated file back. `finally` cannot; it does not run when the
//      process is signalled, which is how `K/the-served-values-stand` was left
//      in a worktree.
//   3. A JOURNAL ON DISK, written before the first arm and rewritten after each
//      one. `SIGKILL` and an OOM kill defeat 1 and 2 by construction — nothing
//      runs — so the evidence has to be something already written. The NEXT run
//      reads it and says how far the last one got. That turns "the log just
//      stops" into a named arm and a count.
//
// The journal is NOT a cache and is never read to skip work. It is read for
// exactly one purpose: to say that a previous run did not finish, and where.
// ---------------------------------------------------------------------------
// SHARDS, BECAUSE THE SUITE DOES NOT FIT IN AN HOUR
// ---------------------------------------------------------------------------
//
// MEASURED, on a warm tree with local builds: ~1.9 minutes an arm — 115 minutes
// over the 62 arms that existed when this was timed, and 65 arms now. The RATE
// is the measurement and the total is a multiplication, said that way round
// because the count moves with every arm added and the sentence quoting a total
// went stale twice without anything noticing. Each arm
// rebuilds and reruns its journey THREE times — before, mutated, restored — so
// the cost is a journey's runtime times three, times the number of arms aimed
// at it. `the-timeline-can-be-dragged` runs 339 s per arm and has eight arms:
// 45 minutes, about 39% of the whole suite, from one journey. It earns it —
// two subject arms, three real drags each, and a settle budget whose 6 s quiet
// window is measured against a chain seek observed at 3.0 s — but it means the
// suite has no hope of finishing inside a box smaller than two hours.
//
// AND THINGS THAT RUN IT HAVE SUCH BOXES. A run under an agent's background
// task was killed at ~60 minutes while running arm 47 of 62, with no verdict:
// the reported symptom, reproduced exactly. `--arm` cannot answer it, because
// it selects by NAME and a name is not a budget.
//
// `--shard i/n` slices the arms, and `--combine n` reads the shards' journals
// back and issues ONE verdict over the union. The slice is by STRIDE and not by
// contiguous block, deliberately: the eight expensive arms are adjacent in the
// list, so a contiguous shard would hold all of them and be the whole problem
// again. A stride spreads them.
//
// THE COMBINE IS NOT AN OR OF PASSES. It fails unless the shards' arms, unioned,
// are EXACTLY the full arm list — every arm once, none missing, none twice —
// and every one of them killed. A shard that never ran leaves no journal and
// the combine says which one, as DID NOT RUN rather than as a failure. That is
// the same three-verdict rule one level up: "n-1 shards passed" is not a claim
// about the suite.
// `i/n` -> {i, of}, or null. ONE parser, used by `--shard` and `--list-shard`,
// for the same reason there is one `shardOf`: a second copy could accept an
// argument the first rejects, and then the partition proof and the run would be
// talking about different slices.
const shardArg = (s) => {
  const m = /^(\d+)\/(\d+)$/.exec(s ?? "");
  if (!m) return null;
  const [i, of] = [Number(m[1]), Number(m[2])];
  return i >= 1 && i <= of ? { i, of } : null;
};

const shardIdx = process.argv.indexOf("--shard");
const shard = shardIdx < 0 ? null : shardArg(process.argv[shardIdx + 1]);

// Set by the `--list-*` modes. See the `process.on("exit")` hook: a query must
// not leave a journal behind, and must not print a verdict onto output the
// caller is reading as data.
let queryMode = false;

// THE SLICE, AS ONE EXPRESSION IN ONE PLACE.
//
// `main` slices the arms with this, and `--list-shard` reports the slice with
// it. Written twice, the report would be a MODEL of the slice rather than the
// slice, and a partition proof over a model proves nothing about what runs —
// the two could drift and every check would still pass. Whatever is wrong with
// this function is wrong in both directions at once, which is the property that
// makes the proof in `selftest-verdict-test.sh` worth having.
//
// BY MEASURED COST, NOT BY STRIDE, since 2026-12-08. The stride spread the
// expensive arms but not their COST: at 8 shards its slices ranged from 18 to
// 58 minutes of median arm time, and shard 5 — K, P, R, Z1, SC3, PH2, FJ2 —
// was cut off at 150 minutes on two slow runners (codetracer-pm
// issues/2026-12-08-blocktracer-journeys-bite-shard-5-exceeds-its-150-minute-bound-on-slow-runners-and-z1-does-not-restore-green.md).
// Now each arm carries its median seconds from `arm-costs.json`, and the arms
// are dealt longest-first to whichever shard holds the least so far (ties to
// the earlier arm and the lower shard, so the slice is a pure function of the
// list and the table). An arm the table does not name yet weighs the table's
// median, so a new arm is placed as a typical one until it is measured.
//
// Still one expression of the slice, used by `main` and `--list-shard` alike,
// and still a partition by construction: every arm is dealt to exactly one
// shard. `selftest-verdict-test.sh` probe 5 proves that over the real list.
const ARM_COSTS = (() => {
  try {
    return JSON.parse(readFileSync(join(HERE, "arm-costs.json"), "utf8")).seconds ?? {};
  } catch {
    return {};
  }
})();
const typicalCost = (() => {
  const v = Object.values(ARM_COSTS).filter((x) => x > 0).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : 1;
})();
export const armCost = (id) => (ARM_COSTS[id] > 0 ? ARM_COSTS[id] : typicalCost);
const shardOf = (arms, s) => {
  const order = arms
    .map((a, i) => ({ a, i, cost: armCost(a.id) }))
    .sort((x, y) => y.cost - x.cost || x.i - y.i);
  const load = new Array(s.of).fill(0);
  const dealt = new Map();
  for (const { a, i, cost } of order) {
    let k = 0;
    for (let j = 1; j < s.of; j++) if (load[j] < load[k]) k = j;
    load[k] += cost;
    dealt.set(i, k);
  }
  return arms.filter((_, i) => dealt.get(i) === s.i - 1);
};

const journalPath = shard
  ? JOURNAL.replace(/\.json$/, `.shard-${shard.i}of${shard.of}.json`)
  : JOURNAL;

const journal = {
  startedAt: new Date().toISOString(),
  finishedAt: null,
  status: "running",
  planned: null,
  armFilter: null,
  shard,
  arms: [],
  lastArmStarted: null,
};

const writeJournal = () => {
  try {
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  } catch {
    /* a journal that cannot be written must not be able to fail the run */
  }
};

/**
 * The file this run has mutated and not yet put back, or `null`.
 *
 * Held at module scope precisely so a SIGNAL HANDLER can reach it. The restore
 * in `main` is a `finally` and remains the normal path; this is the one that
 * runs when there is no normal path left.
 */
let inFlight = null;
const restoreInFlight = () => {
  if (!inFlight) return null;
  const { file, original } = inFlight;
  inFlight = null;
  try {
    writeFileSync(file, original);
    return file;
  } catch {
    return `${file} — RESTORE FAILED, the mutation is still in the tree`;
  }
};

let verdictPrinted = false;

/**
 * `console.log` STRAIGHT TO THE FILE DESCRIPTOR, and this is not a style
 * preference.
 *
 * Node's `process.stdout` is synchronous only for files and TTYs. **To a PIPE
 * it is asynchronous** — and `process.exit()` does not drain it, nor does an
 * `exit` handler get another turn of the loop. So the two paths that exist to
 * guarantee a verdict, the signal handler and the `exit` handler, are exactly
 * the two whose `console.log` can be discarded, and only when the output is
 * piped. Under `> file` it works; under `| tee run.log`, in a CI log collector,
 * or through an agent's shell wrapper, the verdict silently disappears — which
 * would restore the very thing this whole section removes, on the runs most
 * likely to need it.
 *
 * `selftest-verdict-test.sh` runs the SIGTERM probe both redirected and piped
 * for this reason. With `console.log` here the piped one prints no verdict.
 */
const logSync = (s) => {
  try {
    writeSync(1, s + "\n");
  } catch {
    console.log(s); // EAGAIN on a full pipe: better a late line than none
  }
};

/**
 * Print the run's one verdict, and record it. The ONLY way an exit code is set.
 *
 * `status` is the machine word and goes in the journal; `line` is what a human
 * reads. They are produced together so they cannot disagree, which is the same
 * rule `artefactIdentity` imposes on a verdict and the thing it was measured on.
 */
const finish = (status, line, code) => {
  verdictPrinted = true;
  journal.status = status;
  journal.finishedAt = new Date().toISOString();
  writeJournal();
  logSync(line);
  process.exitCode = code;
};

const progressSoFar = () => {
  const done = journal.arms.length;
  const planned = journal.planned ?? ARMS.length;
  const where = journal.lastArmStarted
    ? `, while running ${journal.lastArmStarted}`
    : done === 0
      ? ", before the first arm"
      : "";
  return `after ${done} of ${planned} arm(s)${where}`;
};

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    const restored = restoreInFlight();
    logSync("");
    if (restored) logSync(`  ${sig} — restored the mutated file: ${restored}`);
    finish(
      "did-not-run",
      `RESULT: DID NOT RUN — ${sig} ${progressSoFar()}.\n` +
        `        No arm's verdict below is a statement about the arms that never ran,\n` +
        `        and this run has judged NOTHING. Re-run, or run the remainder with\n` +
        `        \`--arm <substring>\`.`,
      2,
    );
    process.exit(2);
  });
}

process.on("exit", () => {
  // A QUERY IS NOT A RUN. `--list-shard` and `--list-arms` mutate nothing,
  // build nothing and judge nothing; they answer a question about the arm list
  // and return. Without this line the hook below treated them as a run that
  // ended without a verdict — printing `RESULT: DID NOT RUN` onto the stdout
  // the caller is parsing as arm ids, AND overwriting the journal of whatever
  // real run last happened. Caught by the partition proof itself: the union of
  // four shards came to 72 lines against a 64-arm list.
  if (!RUNNING_AS_ENTRY_POINT) return;
  if (queryMode) return;
  if (verdictPrinted) return;
  // A `throw`, a dependency calling `process.exit`, or any path that reached
  // the end without going through `finish`. Printing here is the difference
  // between "this run has no verdict" and a log that merely stops.
  restoreInFlight();
  journal.status = "did-not-run";
  journal.finishedAt = new Date().toISOString();
  writeJournal();
  logSync("");
  logSync(`RESULT: DID NOT RUN — the run ended without a verdict ${progressSoFar()}.`);
});

// ── the known-survivor register ────────────────────────────────────────────
//
// `known-survivors.json` names arms whose mutation IS applied and whose named
// assertion does not see it, because the SUBJECT that would see it does not
// exist in the corpus the journeys drive. It is the same idiom, and the same
// trade, as `ledger.json` beside it and `ci/test/ci-coverage.known-dark.txt`
// one directory over: the debt is visible and dated rather than silently green.
//
// IT FAILS IN BOTH DIRECTIONS, and the second direction is the point. A
// registered arm that survives is reported and does not fail the run; a
// registered arm that is KILLED fails the run by name, so an entry cannot
// outlive the gap it records. A one-directional register is how a suite comes
// to describe a product that no longer exists — which is the sentence
// `ledger.json` already carries, applied one layer down.
//
// ONLY A SURVIVAL IS EXCUSED. A registered arm reporting NEVER RAN still fails.
// An entry claims "the mutation reaches the artefact and the assertion is green
// with the defect in place"; a `find` that stopped matching, an assertion that
// was renamed and a tree that did not come back are none of them that claim,
// and an entry that swallowed them would be the exemption list this is not.
const SURVIVOR_FIELDS = ["reason", "cause", "subject", "closed_by", "evidence", "recorded"];

function loadKnownSurvivors() {
  try {
    const parsed = JSON.parse(readFileSync(join(HERE, "known-survivors.json"), "utf8"));
    return parsed.known_survivors ?? {};
  } catch {
    // A register that cannot be read is an EMPTY one, deliberately: the failure
    // mode of "could not parse, so excuse nothing" is a red run that names the
    // arm, which is loud. The opposite default excuses everything, quietly.
    return {};
  }
}

const KNOWN_SURVIVORS = loadKnownSurvivors();

const isRegistered = (id) => Object.prototype.hasOwnProperty.call(KNOWN_SURVIVORS, id);

/**
 * ARMS THAT CANNOT BE GRADED, because the assertion they name is red before
 * any mutation for a cause outside the journey — an upstream defect with its
 * own record. `known-survivors.json`'s `known_blocked` section, with the same
 * discipline as the survivors beside it: an entry needs every field, it excuses
 * only the case it describes (a NEVER RAN whose assertion was ALREADY RED), and
 * an entry whose arm is KILLED fails the run until it is deleted — the target
 * went green, so the arm can be graded and must be.
 */
const BLOCKED_FIELDS = ["reason", "cause", "closed_by", "recorded"];

function loadKnownBlocked() {
  try {
    const parsed = JSON.parse(readFileSync(join(HERE, "known-survivors.json"), "utf8"));
    return parsed.known_blocked ?? {};
  } catch {
    return {};
  }
}

const KNOWN_BLOCKED = loadKnownBlocked();

const isBlocked = (id) => Object.prototype.hasOwnProperty.call(KNOWN_BLOCKED, id);

/** Whether an arm's recorded verdict is one a register entry excuses. */
const isExcused = (a) =>
  (a.verdict === "survived" && isRegistered(a.id)) ||
  (a.verdict === "blocked" && isBlocked(a.id));

/**
 * What is WRONG WITH THE REGISTER ITSELF, as a list of sentences.
 *
 * Checked before anything is spent, in `main` and in `combine`, because both of
 * the faults below are global facts about the file and neither depends on which
 * arms were exercised. A register that can accrue names nobody checks is a
 * register that will one day excuse an arm that came back.
 */
function registerProblems() {
  const out = [];
  for (const [id, entry] of Object.entries(KNOWN_SURVIVORS)) {
    if (!ARMS.some((a) => a.id === id)) {
      out.push(`AN ARM NO LONGER IN THIS FILE  ${id}  (known-survivors.json is stale)`);
      continue;
    }
    const missing = SURVIVOR_FIELDS.filter((f) => !String(entry?.[f] ?? "").trim());
    if (missing.length > 0) {
      out.push(
        `INCOMPLETE REGISTER ENTRY  ${id}  — missing ${missing.join(", ")}.` +
          " An entry without all six says a gap exists and nothing about what would close it.",
      );
    }
  }
  for (const [id, entry] of Object.entries(KNOWN_BLOCKED)) {
    if (!ARMS.some((a) => a.id === id)) {
      out.push(`A BLOCKED ARM NO LONGER IN THIS FILE  ${id}  (known_blocked is stale)`);
      continue;
    }
    if (isRegistered(id)) {
      out.push(`AN ARM IN BOTH REGISTERS  ${id}  — it is either blocked or a survivor, not both.`);
    }
    const missing = BLOCKED_FIELDS.filter((f) => !String(entry?.[f] ?? "").trim());
    if (missing.length > 0) {
      out.push(`INCOMPLETE BLOCKED ENTRY  ${id}  — missing ${missing.join(", ")}.`);
    }
  }
  return out;
}

/** The register's own cost, printed wherever a run is about to say OK. */
function printRegister(excusedIds) {
  if (excusedIds.length === 0) return;
  log("");
  log(`  ${excusedIds.length} registered survivor(s) — recorded, not excused away:`);
  for (const id of excusedIds) {
    if (isBlocked(id)) {
      const b = KNOWN_BLOCKED[id];
      log(`  ${id}  (BLOCKED, recorded ${b.recorded})`);
      log(`    reason:     ${b.reason}`);
      log(`    cause:      ${b.cause}`);
      log(`    closed by:  ${b.closed_by}`);
      continue;
    }
    const e = KNOWN_SURVIVORS[id];
    log(`    ${id}   (recorded ${e.recorded})`);
    log(`      needs a subject: ${e.subject.split(". ")[0]}.`);
    log(`      closed by: ${e.closed_by.split(". ")[0]}.`);
  }
  log("  A registered arm is one whose mutation REACHES the artefact and whose");
  log("  assertion is green with the defect in place. This run is green because that");
  log("  debt is written down with what would close it, NOT because it is closed.");
}

/** What the PREVIOUS run's journal says, or `null` if there is none. */
function previousRun() {
  try {
    return JSON.parse(readFileSync(journalPath, "utf8"));
  } catch {
    return null;
  }
}

/** The per-journey wall-clock table, over any list of journalled arms. */
function timingTable(arms) {
  const per = new Map();
  for (const a of arms) {
    const e = per.get(a.journey) ?? { arms: 0, seconds: 0 };
    e.arms += 1;
    e.seconds += a.seconds ?? 0;
    per.set(a.journey, e);
  }
  const total = arms.reduce((n, a) => n + (a.seconds ?? 0), 0) || 1;
  log("wall clock, by journey:");
  for (const [j, e] of [...per].sort((a, b) => b[1].seconds - a[1].seconds)) {
    log(
      `  ${String(e.seconds).padStart(5)}s  ${String(Math.round((100 * e.seconds) / total)).padStart(3)}%  ` +
        `${String(e.arms).padStart(2)} arm(s)  ${String(Math.round(e.seconds / e.arms)).padStart(4)}s/arm  ${j}`,
    );
  }
  log(`  ${String(total).padStart(5)}s                ${arms.length} arm(s)  TOTAL`);
  log("");
}

/**
 * `--combine n` — one verdict over n shards' journals.
 *
 * Read `combine` as an ASSERTION about coverage, not as a merge. It is the
 * place where "the full set" is claimed, so it has to be the place that checks
 * the full set is what was run.
 */
function combine(n) {
  log("=== journey selftest — combining shards ===");
  log("");
  // THE REGISTER IS CHECKED BEFORE ANYTHING IS SPENT, and it refuses rather
  // than failing. A stale or incomplete `known-survivors.json` is not a fact
  // about the product — it is a run that cannot respect its own register, and
  // discovering that after forty minutes of arms would be the same waste
  // `--list-shard` exists to avoid one layer up. Exit 2, so it reads as the
  // refusal it is and not as a verdict about an arm.
  {
    const problems = registerProblems();
    if (problems.length > 0) {
      for (const line of problems) log(`  ${line}`);
      finish(
        "did-not-run",
        "RESULT: DID NOT RUN — known-survivors.json does not describe this arm list, so no\n" +
          "        verdict here could respect it. Fix the register, then re-run.",
        2,
      );
      return;
    }
  }

  const shards = [];
  const missing = [];
  for (let i = 1; i <= n; i += 1) {
    const p = JOURNAL.replace(/\.json$/, `.shard-${i}of${n}.json`);
    try {
      shards.push({ i, ...JSON.parse(readFileSync(p, "utf8")) });
    } catch {
      missing.push(i);
    }
  }
  for (const s of shards) {
    log(`  shard ${s.i}/${n}: ${s.status}, ${(s.arms ?? []).length} of ${s.planned ?? "?"} arm(s), ` +
        `started ${s.startedAt}`);
  }
  for (const i of missing) log(`  shard ${i}/${n}: NO JOURNAL — it did not run, or ran elsewhere`);
  log("");

  const unfinished = shards.filter((s) => s.status === "running");
  if (missing.length > 0 || unfinished.length > 0) {
    for (const s of unfinished) {
      log(`  shard ${s.i}/${n} never finished` +
          (s.lastArmStarted ? ` — it stopped while running ${s.lastArmStarted}` : ""));
    }
    finish(
      "did-not-run",
      `RESULT: DID NOT RUN — ${missing.length + unfinished.length} of ${n} shard(s) produced no` +
        " verdict, so there is nothing here to combine. This is NOT a failure: the arms in\n" +
        "        those shards were not judged either way.",
      2,
    );
    return;
  }

  // EVERY ARM ONCE. A stride that skipped one, an `n` that disagrees between
  // the shards and the combine, or two shards run with the same index would all
  // otherwise produce a confident verdict over a subset.
  const seen = new Map();
  for (const s of shards) for (const a of s.arms ?? []) {
    seen.set(a.id, [...(seen.get(a.id) ?? []), { ...a, shard: s.i }]);
  }
  const absent = ARMS.filter((a) => !seen.has(a.id)).map((a) => a.id);
  const twice = [...seen].filter(([, v]) => v.length > 1).map(([k]) => k);
  const alien = [...seen.keys()].filter((id) => !ARMS.some((a) => a.id === id));
  if (absent.length || twice.length || alien.length) {
    for (const id of absent) log(`  NOT RUN BY ANY SHARD  ${id}`);
    for (const id of twice) log(`  RUN BY MORE THAN ONE SHARD  ${id}`);
    for (const id of alien) log(`  AN ARM NO LONGER IN THIS FILE  ${id}  (the shards are stale)`);
    finish(
      "did-not-run",
      `RESULT: DID NOT RUN — the shards do not cover the arm list exactly, so a verdict\n` +
        "        over them would be a verdict over a subset wearing the full set's name.",
      2,
    );
    return;
  }

  const all = [...seen.values()].map((v) => v[0]);
  const notKilled = all.filter((a) => a.verdict !== "killed");
  timingTable(all);
  log(`${all.length} arm(s) over ${n} shard(s): ` +
      `${all.length - notKilled.length} killed, ` +
      `${notKilled.filter((a) => a.verdict === "survived").length} survived, ` +
      `${notKilled.filter((a) => a.verdict === "never").length} never ran`);
  for (const a of notKilled) {
    log(`  ${a.verdict === "survived" ? "SURVIVED " : a.verdict === "blocked" ? "BLOCKED  " : "NEVER RAN"}  ${a.id}  [shard ${a.shard}]`);
  }

  // THE REGISTER IS APPLIED HERE TOO, and this is the place it most has to be:
  // `--combine` is where "the full set" is claimed, so a rule the shards apply
  // and the combine does not would make the suite's own headline verdict
  // disagree with every leg of it.
  const excused = all.filter(isExcused);
  const revived = all.filter((a) => a.verdict === "killed" && (isRegistered(a.id) || isBlocked(a.id)));
  const unexcused = notKilled.filter((a) => !isExcused(a));
  for (const a of unexcused.filter((x) => isRegistered(x.id))) {
    log(`  ${a.id} IS IN known-survivors.json, AND THAT DOES NOT COVER A ${a.verdict.toUpperCase()}.`);
  }
  for (const a of revived) {
    log(`  REGISTERED BUT KILLED  ${a.id}  [shard ${a.shard}] — the gap is closed; DELETE THE ENTRY.`);
  }

  if (unexcused.length > 0 || revived.length > 0) {
    finish(
      "failed",
      "RESULT: FAILED — every arm must be killed by the assertion written for it," +
        " or be in known-survivors.json with what would close it",
      1,
    );
    return;
  }
  log("  Each journey reddens on the defect it exists to catch, and only then.");
  printRegister(excused.map((a) => a.id));
  finish(
    "ok",
    excused.length > 0
      ? `RESULT: OK\n        ${excused.length} arm(s) were NOT killed and are in` +
          " known-survivors.json, with what would close each."
      : "RESULT: OK",
    0,
  );
}

/**
 * Does this arm's journey judge the HYDRATED artefact?
 *
 * If it does, the mutation has to reach `hydrate.js` or the arm measures the
 * previous bundle — the mutation on disk, absent from the thing under test, and
 * the arm reporting SURVIVED against a defect it never introduced.
 *
 * THIS IS DERIVED, NOT DECLARED, because the declared version was wrong on its
 * first use. The rule was written as "arms that touch `client/hydrate/`", and
 * arm E touches `client/src/debugger/source_island.nim` — which the bundle
 * compiles against just as much, because `hydrate.nim` imports it through
 * `session_project`. The arm rebuilt only the exporter and survived. The
 * comment in this file already said what would happen; the flag encoding it
 * asked the wrong question.
 *
 * The right question is not "which file did I edit" — that needs an import
 * closure nobody maintains — but "which artefact is this journey judging",
 * which the journey already answers: `needsEngine` is exactly the set of
 * journeys that drive a live session. So an arm cannot forget the flag, because
 * there is no flag.
 */
async function judgesHydratedArtefact(journeyId) {
  const dir = join(HERE, "journeys");
  for (const f of await readdir(dir)) {
    if (!f.endsWith(".journey.mjs")) continue;
    const m = await import(join(dir, f));
    if (m.id === journeyId) return !!m.needsEngine;
  }
  throw new Error(`arm targets journey '${journeyId}', which does not exist`);
}

const DIST = join(CLIENT, "dist");
const BUNDLE = join(DIST, "assets", "hydrate.js");

/**
 * WHICH ARTEFACT WAS MEASURED — printed beside every verdict, and checked.
 *
 * ## The defect this exists for
 *
 * `rebuild()` used to be called ONCE at the top with no `hydration`, so the
 * "before" reading of every arm was taken against whatever `dist/` happened to
 * hold. It was found because an arm scored `NEVER RAN — the assertion is
 * ALREADY RED before the mutation`, from a hand-staged mutation still sitting in
 * a stale bundle. That is the LUCKY outcome, because it is loud.
 *
 * The quiet outcomes are the reason this function exists. A stale bundle that is
 * CORRECT gives a green before-reading, a mutation that never reaches the
 * artefact, a green after-reading — and a false `SURVIVED`, which reads as "this
 * assertion does not detect this defect" and sends someone to strengthen a test
 * that was already fine. A stale bundle that is already MUTATED gives the mirror
 * image, a false `KILLED`: an assertion certified as biting when it does not.
 * Neither prints anything unusual.
 *
 * That is an instrument reporting a VERDICT rather than a VALUE, inside the one
 * tool whose job is to certify that every other instrument is honest — so it can
 * launder exactly the class of error it was built to catch. The fix is not to
 * remember to rebuild. It is that a verdict with no artefact identity beside it
 * is unfalsifiable, so every verdict below carries one and the run refuses to
 * score an arm whose artefact did not move.
 *
 * ## What is hashed, and what is not
 *
 * The bundle, separately and by name, because that is the artefact the stale
 * reading was of. And everything the build WRITES that a journey can read: the
 * exported pages and their JavaScript and CSS.
 *
 * `dist/replay-engine/**` is excluded. It is 18 MB of `.js` and `.wasm` that
 * `lib/engine.mjs` STAGES into the tree from a cache — it is fetched, never
 * built, so no mutation can change it and its presence or absence depends only
 * on whether a journey has run yet. Including it made two consecutive exports of
 * identical source hash differently, which would have made the restore check
 * below fail on every arm.
 *
 * Verified byte-deterministic across three consecutive exports of an unchanged
 * tree: the bundle and the rendered digest are both stable.
 */
async function filesUnder(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name === "replay-engine") continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) await filesUnder(full, out);
    else if (/\.(html|js|css)$/.test(e.name)) out.push(full);
  }
  return out;
}

const shortHash = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 16);

/**
 * THE MEASURING INSTRUMENT IS PART OF THE ARTEFACT, AND LEAVING IT OUT COST AN
 * ARM ITS WHOLE LIFE.
 *
 * `N/the-position-is-compared-by-number-alone` mutates
 * `journeys/09-a-jump-moves-the-position.journey.mjs` — a JOURNEY, not product
 * source — because what it is testing is journey 09's own comparison: whether
 * "the marked position moved" is a RELATION or an integer. That is a legitimate
 * arm and a valuable one; the demo session's first row naming a step it is not
 * on moves the mark from `main.nr:1` to `shield.nr:1`, so a comparison on the
 * number alone reads a working jump as a mark that never moved.
 *
 * It scored `NEVER RAN — the artefact is byte-identical to the unmutated one`
 * on the first complete pass, and the diagnosis written from that — "the
 * mutation does not reach what the journey measures" — WAS WRONG. Editing a
 * journey file cannot change `client/dist` or the hydration bundle. By
 * construction. So `sameArtefact` was always true for this arm, and it would
 * have reported NEVER RAN on every run forever, including the run in which the
 * comparison was deleted outright.
 *
 * MEASURED, by applying the arm's own mutation by hand and running journey 09:
 *
 *     [FAILED] the marked position moved to the row's step
 *              — D-src-main-nr:1 -> D-src-shield-nr:1
 *
 * The arm is aimed at the right site and the journey does depend on it. The
 * only thing wrong was that the identity this harness compares did not include
 * the file the arm edits.
 *
 * So the journey sources are hashed too. `run.mjs` imports every
 * `journeys/*.journey.mjs` and everything under `lib/` at run time, which makes
 * them as much a part of what a verdict was taken on as `dist/` is — and, for a
 * meta-arm, the only part that moves. Product arms are unaffected: they touch no
 * file under here, so their before/after `instrument` hash is identical and the
 * byte-identity guard still catches a product mutation that missed the build.
 */
async function instrumentIdentity() {
  const h = createHash("sha256");
  for (const dir of [join(HERE, "journeys"), join(HERE, "lib")]) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!e.isFile() || !e.name.endsWith(".mjs")) continue;
      h.update(e.name);
      h.update(await readFile(join(dir, e.name)).catch(() => Buffer.alloc(0)));
    }
  }
  return h.digest("hex").slice(0, 16);
}

async function artefactIdentity() {
  const bundle = await readFile(BUNDLE).catch(() => null);
  const files = await filesUnder(DIST);
  const h = createHash("sha256");
  for (const f of files.sort()) {
    h.update(f.slice(DIST.length));
    h.update(await readFile(f).catch(() => Buffer.alloc(0)));
  }
  return {
    rendered: h.digest("hex").slice(0, 16),
    bundle: bundle ? shortHash(bundle) : "ABSENT",
    bundleBytes: bundle ? bundle.length : 0,
    files: files.length,
    instrument: await instrumentIdentity(),
  };
}

const sameArtefact = (a, b) =>
  a.rendered === b.rendered && a.bundle === b.bundle && a.instrument === b.instrument;
const describe = (id) =>
  `rendered ${id.rendered} · bundle ${id.bundle} · instrument ${id.instrument}` +
  ` (${id.bundleBytes} B over ${id.files} files)`;

async function rebuild({ hydration = true } = {}) {
  // THE THREE BUNDLES ARE REBUILT FOR EVERY ARM, AND THE NUMBER THAT SAYS WHY
  // IS MEASURED RATHER THAN ESTIMATED.
  //
  // This used to rebuild them only for arms whose journey judges the hydrated
  // artefact, on the reasoning that "`nim js` over `hydrate.nim` costs about a
  // minute and most arms cannot affect what it measures". The first half of
  // that is the COLD cost. Measured on this repository's pinned Nim, with a
  // warm `client/hydrate/nimcache`, applying `A/no-position-mark`'s real
  // mutation to `client/src/components/debugger.nim`: all three bundles rebuilt
  // in EIGHT SECONDS, shell startup included. Against a measured ~5.8 minutes
  // per arm, two rebuilds an arm is under 3% — which is not a trade worth the
  // defect below.
  //
  // THE DEFECT. `static_export.nim`'s `requireFreshBundle` refuses to install a
  // bundle older than the newest `.nim` under the directories it was built
  // from, and `client/src` is one of them for all three bundles. An arm mutates
  // a file under `client/src`. So a rebuild that skipped the bundles produced a
  // tree the exporter REFUSED — `quit 2`, after it had already rewritten
  // `dist/` and before it installed `assets/hydrate.js`, `assets/search.js` and
  // `assets/settings.js`. The arm scored NEVER RAN, the restore rebuilt into
  // the same refusal, and every arm behind it read "no single assertion matched
  // that name on the unmutated tree" off a site with three files missing from
  // it. On 779c702 that was every `journeys-bite` shard: 18 arms, 0 killed, 0
  // survived, 18 never ran, and only the first of those eighteen was a real
  // finding.
  //
  // The second half of the old reasoning was also wrong in a way worth stating:
  // "most arms cannot affect what it measures" is a claim about the JOURNEY,
  // not about the bundle's source graph. Every product arm mutates a module
  // that graph reaches. A tree whose served pages carry a `<script>` for a
  // bundle compiled from different source is exactly the artefact the gate
  // exists to refuse, and the harness was building one on purpose.
  //
  // `hydration` is kept as a parameter — and defaulted to `true` — rather than
  // deleted, so that a caller which passes it explicitly still reads correctly
  // and no call site silently changes meaning.
  if (hydration) {
    try {
      await run("bash", [join(CLIENT, "hydrate", "build.sh"), "--require"], {
        cwd: REPO,
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (err) {
      return { built: false, log: String(err.stderr ?? err.stdout ?? err).slice(-1500) };
    }
    // THE OTHER TWO BUNDLES `export-hydrated` BUILDS, AND WHY THEIR ABSENCE IS
    // NOT A COSMETIC GAP.
    //
    // `client/Justfile`'s deployed recipe is `export-hydrated: hydrate
    // search-bundle settings-bundle`. This function rebuilt the first and the
    // exporter, and never the other two — which was survivable only for as long
    // as nothing checked. `lib/site.mjs` now checks: `settingsChooserLive`
    // refuses a tree whose /settings chooser is served `hidden` with no bundle
    // to unhide it, with EXIT 2, because driving such a tree would judge
    // /settings broken when what is broken is the build that wrote it.
    //
    // The two landed in the same commit (182404c, "export-hydrated never built
    // the settings bundle, so /settings shipped a dead control"), and from that
    // commit every arm in this file scored NEVER RAN — `verdictFor` runs
    // `run.mjs`, `run.mjs` refuses the tree before judging anything, no report
    // is written, and "no single assertion matched that name on the unmutated
    // tree" is what a refusal looks like from in here. 65 arms, 0 killed, 0
    // survived, and a RESULT: FAILED that named none of the cause.
    //
    // Built HERE and not per-arm on purpose: they are inputs the exporter copies
    // rather than code any arm mutates, and the baseline build passes
    // `hydration: true`, so one build serves every arm that follows. An arm that
    // ever mutates `settingsboot/` or the search bundle's sources has to rebuild
    // them itself, and should say so.
    //
    // BUILDING THEM IS HALF THE FIX AND THE DEFINES BELOW ARE THE OTHER HALF.
    // These two recipes only write `client/settingsboot/settings.js` and the
    // search bundle; whether the EXPORTER copies them into `dist/assets` and
    // writes the `<script>` that loads them is decided by `-d:settingsBundle`
    // and `-d:searchBundle`. On this machine the files already existed from an
    // earlier `just export-hydrated`, so the missing piece was only ever the
    // defines — but on a fresh checkout the exporter would `quit 2` on a define
    // whose file was never built, so both halves belong here.
    try {
      await run("just", ["search-bundle", "settings-bundle"], {
        cwd: CLIENT,
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (err) {
      return { built: false, log: String(err.stderr ?? err.stdout ?? err).slice(-1500) };
    }
  }
  try {
    await run(
      "nim",
      [
        "c",
        "-r",
        "--mm:orc",
        "-d:isServer",
        "-d:release",
        "-d:hydrationBundle=/assets/hydrate.js",
        // THE OTHER TWO DEFINES `client/Justfile`'s `export-hydrated` passes.
        // Without them `SettingsBundle`/`SearchBundle` are "" and
        // `installSettingsBundle` returns before copying anything — so the tree
        // this file builds carried a /settings page whose chooser is served
        // `hidden` with no bundle to unhide it. `lib/site.mjs`'s
        // `settingsChooserLive` refuses exactly that tree with EXIT 2, and it
        // began doing so in 182404c, the same commit that added the define to
        // the recipe and did not add it here.
        //
        // THE FAILURE MODE IS WHY THIS COMMENT IS LONG. `run.mjs` refused before
        // judging anything, wrote no report, and `verdictFor` turned "no report"
        // into "no single assertion matched that name on the unmutated tree" —
        // so all 65 arms scored NEVER RAN, in about a second, and the run
        // reported FAILED while naming none of it. A mutation layer that cannot
        // run looks, from its own summary, almost exactly like one that ran.
        "-d:searchBundle=/assets/search.js",
        "-d:settingsBundle=/assets/settings.js",
        "--hints:off",
        // A NIMCACHE INSIDE THIS WORKTREE, and it is not a speed setting.
        //
        // Nim's default is `~/.cache/nim/static_export_r`, keyed on the project
        // FILE NAME and not on its path, so every worktree of this repository
        // on the machine compiles the exporter through ONE directory. Two
        // selftests running at once — which is exactly what `--shard` is for —
        // then interleave their generated C, and both fail with things like
        // `use of undeclared identifier 'T1_'` in a stdlib file neither of them
        // touched. MEASURED: two shards launched together, in two worktrees,
        // both dead inside a minute.
        //
        // `hydrate/build.sh` already passes `--nimcache:"${here}/nimcache"` for
        // the bundle; the exporter was the half that did not. `client/nimcache`
        // is already gitignored by pattern.
        `--nimcache:${join(CLIENT, "nimcache", "selftest-export")}`,
        "src/static_export.nim",
      ],
      { cwd: CLIENT, maxBuffer: 64 * 1024 * 1024 },
    );
    return { built: true };
  } catch (err) {
    return { built: false, log: String(err.stderr ?? err.stdout ?? err).slice(-1500) };
  }
}

/** Run one journey and return its per-assertion records. Never an exit code. */
/**
 * WHICH OF THE FOUR MISSES, at BOTH call sites, because one of them used to
 * throw the diagnosis away.
 *
 * `verdictFor` returns `why` (`no-report` / `no-journey` / `no-record`) and,
 * for a text that matches more than one record, `ambiguous`. The UNMUTATED
 * call site named all of them at length; the MUTATED one printed a single
 * sentence — "the assertion vanished from the mutated run" — and dropped
 * every field that says which vanishing it was.
 *
 * MEASURED COST, which is why this is a function and not a comment:
 * `journeys-bite (1)` of runs 41360663488, 41363664689 and 41366146526 — three
 * runs over byte-identical trees — each failed on
 * `Q3/the-files-last-line-is-dropped` with that one sentence and nothing else.
 * From a CI log there is no way to tell a journey that STOPPED BEFORE
 * RECORDING the assertion (a mutation that throws upstream of it) from one
 * whose wording the mutation changed, and those call for opposite repairs. The
 * comment above `verdictFor` already records this exact shape costing "a CI
 * afternoon each time it happens"; this is the other half of that closure.
 *
 * THE INFERENCE DIFFERS BY PHASE AND SO DOES THE WORDING. On the unmutated
 * tree a missing record means the arm names an assertion that is not there any
 * more. In the mutated run the assertion WAS there a moment ago — the arm only
 * reaches this point because the baseline was found and green — so a missing
 * record means the mutated journey did not get as far as recording it.
 */
/**
 * The red records of a run, as `{ what, detail }` — the detail included.
 *
 * Named and exported rather than inlined so `selftest-diagnosis-test.mjs` can
 * drive it: a `no-record` miss carries these, and whether a THROWN journey's
 * stack survives into the CI log is the whole difference between a readable
 * NEVER RAN and an unreadable one.
 */
export function redRecords(records) {
  return (records ?? [])
    .filter((r) => !r.ok)
    .map((r) => ({ what: String(r.what ?? ""), detail: String(r.detail ?? "") }));
}

/** The sentence `run.mjs` prints when its engine arm (Arm II) refuses. */
export const ENGINE_ARM_REFUSAL = "cannot open part of this corpus";

/**
 * What an exit 2 from `run.mjs` means, which depends on WHICH TREE it ran over.
 *
 * On an UNMUTATED tree (the `before:` reading, and the reading after the
 * restore) exit 2 is a refusal about the run: no browser, no exported site, an
 * engine that cannot open the corpus. Nothing in the suite can be judged, so it
 * is raised as one DID NOT RUN. That is unchanged.
 *
 * On a MUTATED tree the engine-arm refusal is NOT evidence about the engine.
 * Arm II opens one recording of each kind THROUGH THE PRODUCT'S OWN PAGE
 * (`run.mjs` `engineArm` → `askTheEngine`), so a mutation of that page can stop
 * a recording opening while the engine is fine. The unmutated run of the same
 * arm, measured a moment earlier, opened it: that GREEN baseline disproves an
 * engine cause. Measured on #117 (`0ace4de`): `journeys-bite (2)` arm
 * `B/opens-on-the-manifest` and `journeys-bite (4)` arm
 * `PH1/the-playhead-drifts-back-a-tick` each had a GREEN `before:` over the
 * pinned engine and then raised "the engine … cannot open part of this corpus",
 * which ended the whole shard as DID NOT RUN and blamed the engine.
 *
 * So a mutated engine-arm refusal is returned as a MISS (`why:
 * "refused-mutated"`), with what Arm II printed, and the existing scoring
 * decides. A miss scores NEVER RAN, NOT a kill: a mutant is killed only by a
 * red record from its own journey, and here the journey judged nothing. Any
 * OTHER exit 2 on a mutated tree (no browser, `--only` matching nothing, …) is
 * still a fact about the run and is still raised.
 *
 * Returns `{ raise: true }` or `{ raise: false, miss }`.
 */
export function classifyRefusal(output, phase) {
  const text = String(output ?? "");
  if (phase !== "mutated" || !text.includes(ENGINE_ARM_REFUSAL)) return { raise: true };
  const seen = text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => /\[(OK|REFUSED)\]/.test(l) || /^\s{19}\S/.test(l))
    .slice(-12);
  return { raise: false, miss: { found: false, why: "refused-mutated", tail: seen } };
}

export function logMissDiagnosis(miss, arm, phase) {
  const mutated = phase === "mutated";
  if (miss.why === "no-report") {
    if (mutated) {
      log(`               THE MUTATED RUN PRODUCED NO REPORT AT ALL — it did not exit 2`);
      log(`               (that is raised as DID NOT RUN), so it ran and judged nothing.`);
    } else {
      log(`               THE UNMUTATED RUN PRODUCED NO REPORT AT ALL — it did not`);
      log(`               exit 2 (that is raised as DID NOT RUN), so it ran and judged`);
      log(`               nothing. Every arm after this one will say the same thing.`);
    }
    const tail = miss.tail ?? [];
    if (tail.length) {
      log(`               ITS LAST LINES, which are the only evidence there is:`);
      for (const line of tail) log(`                 ${line}`);
    } else {
      log(`               Run \`node tools/journeys/run.mjs --only ${arm.journey}\` and`);
      log(`               read ITS output; the cause is there and not here.`);
    }
  } else if (miss.why === "refused-mutated") {
    log(`               THE MUTATED RUN NEVER REACHED ITS JOURNEY. run.mjs's engine arm,`);
    log(`               which opens one recording of each kind through the product's own`);
    log(`               page, did not see one open under the MUTATED tree. The unmutated`);
    log(`               run of this arm opened it, so no engine cause is claimed: the`);
    log(`               mutation stopped the page opening it. The journey judged nothing,`);
    log(`               so this is NEVER RAN, not a kill. What the engine arm printed:`);
    const tail = miss.tail ?? [];
    if (tail.length) for (const line of tail) log(`                 ${line}`);
    else log(`                 (nothing — re-run \`node tools/journeys/run.mjs --only ${arm.journey}\` over the mutated tree)`);
  } else if (miss.why === "no-journey") {
    log(`               THE REPORT HOLDS NO JOURNEY '${arm.journey}'. It holds:`);
    log(`               ${(miss.saw ?? []).join(", ") || "(none)"}`);
    log(`               An arm names a journey by id; this one names one that did not run.`);
  } else if (miss.why === "no-record") {
    if (mutated) {
      log(`               THE MUTATED JOURNEY RAN — ${miss.records} assertion(s) — and none of`);
      log(`               them contains that text, though the unmutated run recorded it and`);
      log(`               it was GREEN. So the mutation did not make this assertion FAIL, it`);
      log(`               stopped the journey REACHING it: either the journey threw upstream`);
      log(`               of the assertion, or a guard above it stopped holding. Run`);
      log(`               \`node tools/journeys/run.mjs --only ${arm.journey}\` over the`);
      log(`               mutated tree and read where it stops.`);
    } else {
      // TWO CAUSES, OPPOSITE REMEDIES — AND THIS BRANCH USED TO ASSERT ONE OF
      // THEM OUTRIGHT. It said "The assertion was reworded and this arm still
      // names the old wording", which is a claim about the ARM. On blocktracer
      // #108 that claim was false and cost a diagnosis: journey 12 names
      // "continuing forward stops at least three times" VERBATIM in its source
      // and records 30 assertions in a full `journeys` run, but only 12 under a
      // single-journey bite run — so it never reached the assertion and the arm
      // was correct all along. The count cannot separate the two causes, so
      // this names both and prints the evidence instead of choosing one.
      log(`               THE UNMUTATED JOURNEY RAN — ${miss.records} assertion(s) — and none`);
      log(`               of them contains that text. TWO CAUSES, OPPOSITE REMEDIES, and the`);
      log(`               count alone does not separate them:`);
      log(`                 · the assertion was REWORDED — then fix the ARM to name the new`);
      log(`                   text, and the journey is fine;`);
      log(`                 · or the journey STOPPED EARLY and never reached it — then fix`);
      log(`                   the JOURNEY or its subject, and the ARM is already correct.`);
      log(`               A journey that makes FEWER records here than in a full \`journeys\``);
      log(`               run is the second, whatever the wording looks like. Run`);
      log(`               \`node tools/journeys/run.mjs --only ${arm.journey}\` over the`);
      log(`               UNMUTATED tree: if it reaches the assertion there, the cause is`);
      log(`               this run's subject or a gesture, not the wording.`);
    }
    // THE EVIDENCE, FOR BOTH PHASES. These two lists used to print on the
    // mutated branch only, so an unmutated miss — the one that fails a whole
    // SHARD, because every arm behind it reads the same refusal — arrived with
    // three lines of prose and no data at all. The lists are what separate the
    // two causes above without another run, and a CI reader cannot re-run
    // either tree.
    const texts = miss.texts ?? [];
    if (texts.length) {
      log(`               WHAT IT DID ASSERT, so the two sets can be compared without`);
      log(`               another run — a subject chosen differently shows up here as`);
      log(`               several unfamiliar lines, not one missing one:`);
      for (const w of texts.slice(0, 20)) log(`                 · ${w}`);
      if (texts.length > 20) log(`                 … and ${texts.length - 20} more`);
    }
    // AND WHY IT STOPPED THERE. The list above says WHICH assertion is the
    // last one the journey reached; this says what happened at that point.
    // The distinction it carries is the whole question a NEVER RAN raises:
    // a run that reached further than its target leaves a red assertion
    // ABOUT THE SUBJECT, while a gesture that timed out leaves a stack inside
    // the harness, in a phase the mutation's own code path never executes.
    // Those two are the readings an arm's verdict cannot separate, and a
    // reader who has only the CI log cannot re-run either tree.
    const failures = miss.failures ?? [];
    if (failures.length) {
      log(`               AND WHY IT STOPPED THERE — every red record of this run, with`);
      log(`               its detail. A stack here, in a phase the mutation cannot reach,`);
      log(`               is this runner and not this arm:`);
      for (const f of failures.slice(0, 5)) {
        log(`                 ✗ ${f.what}`);
        for (const line of f.detail.split("\n").slice(0, 8)) {
          if (line.trim()) log(`                     ${line}`);
        }
      }
      if (failures.length > 5) log(`                 … and ${failures.length - 5} more red record(s)`);
    }
  }
  // AND WHICH OF THE TWO WAYS IT MISSED. `verdictFor` matches with
  // `r.what.includes(assertion)` and treats any count but 1 as no match, so
  // "the assertion was renamed" and "a SECOND assertion's text now CONTAINS
  // this one" arrive here identically — and the second is a live hazard,
  // because every journey that grows a REAL-capture arm grows a set of
  // near-duplicate assertion texts. Naming the count turns a puzzling
  // NEVER RAN into a one-word diagnosis.
  if (miss.ambiguous > 1) {
    log(`               AMBIGUOUS: ${miss.ambiguous} assertions contain that text.`);
    log(`               An arm must name exactly one. Reword whichever assertion`);
    log(`               CONTAINS the other — a "REAL: " + verbatim copy is the usual cause.`);
  }
}

async function verdictFor(journey, assertion, phase = "unmutated") {
  // THE PREVIOUS READING IS DELETED BEFORE THIS ONE IS TAKEN.
  //
  // `run.mjs --json` writes this file when it produces a verdict and does NOT
  // write it when it refuses. The read below is unconditional, so a refusal left
  // the LAST run's report to be parsed as this one's — and `.selftest-report.json`
  // is gitignored, written in place, and never cleaned, which is the same
  // existence-for-freshness shape `requireFreshBundle` was added to close one
  // layer down.
  //
  // MEASURED, and it is why this line exists rather than being a precaution:
  // with `tools/capture/node_modules` hidden, an arm printed
  //
  //     before:  GREEN   on rendered e0919f45… · bundle fdd593b0…
  //
  // over a run in which no browser existed and no journey executed. That is the
  // worst reading this file can produce — a green baseline invented from an
  // earlier run — and every verdict taken after it would have inherited it.
  //
  // The refusal is now raised below as well, so this is the second of two
  // independent closures of one hole. Both are kept: the raise depends on
  // `run.mjs` spending exit 2 correctly, and this does not depend on anything.
  await rm(REPORT, { force: true });
  let lastOutput = "";
  try {
    await run("node", [join(HERE, "run.mjs"), "--only", journey, "--json", REPORT], {
      cwd: REPO,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    // TWO EXIT CODES, TWO DIFFERENT FACTS, AND THIS USED TO DISCARD BOTH.
    //
    // `run.mjs` reports THREE verdicts and spends two exit codes on them: 1 is
    // a claim about BlockTracer, 2 is a REFUSAL to make one — no browser, no
    // exported site, a tree from another commit, an engine that cannot open the
    // corpus. The `journeys` job reads that distinction and annotates it,
    // `journeys-refusal-exit-code.sh` guards the code path that produces it,
    // and `README.md` states it. THIS caller threw the whole thing away, so a
    // refusal arrived here as an empty report and left as "no single assertion
    // matched that name on the unmutated tree" — an arm scored NEVER RAN, and,
    // once every arm had been, `RESULT: FAILED — every arm must be killed`.
    //
    // Exit 1: a red journey, which is the ordinary case and exactly what a
    // mutated tree is supposed to produce. The verdict comes from the report,
    // not from this, so it is still ignored.
    //
    // Exit 2: THERE IS NO VERDICT TO BE HAD, here or in any arm after this one,
    // because the thing that would produce it did not run. Raised, so it
    // reaches `main().catch` and becomes one `RESULT: DID NOT RUN` with the
    // cause above it, instead of sixty-nine NEVER RANs and a sentence claiming
    // every assertion in the suite is dead.
    //
    // `selftest-verdict-test.sh` probe 4 is the proof, and it is why this was
    // found: it plants the real incident — `tools/capture/node_modules` hidden
    // — and demands a DID NOT RUN verdict, the cause visible, and exit 2. That
    // used to happen by itself, because `probe.mjs` threw at MODULE SCOPE and
    // the throw came out of `judgesHydratedArtefact` in this process. The throw
    // was then deliberately deferred into `requirePlaywright()` — a good change
    // — and it moved the refusal into the CHILD, where this `catch` ate it. The
    // probe went red and stayed red, describing an incident whose mechanism had
    // moved out from under it.
    if (err && err.code === 2) {
      // Arm II prints its per-recording [OK]/[REFUSED] lines on STDOUT and the
      // refusal sentence on STDERR, so both are read. See `classifyRefusal`:
      // on a MUTATED tree an engine-arm refusal is a miss, not a DID NOT RUN.
      const said = String(err.stdout ?? "") + String(err.stderr ?? "");
      const refusal = classifyRefusal(said, phase);
      if (!refusal.raise) return refusal.miss;
      throw new Error(
        `the journeys REFUSED to run '${journey}' — run.mjs exited 2, which is\n` +
          `  "this gate did not run", not a verdict about the product. Nothing below it\n` +
          `  could be judged, and neither could any arm after this one.\n\n` +
          String(err.stderr ?? err.stdout ?? "").slice(-2000),
      );
    }
    /* a red journey exits 1; the verdict comes from the report, not from this */
    // KEEP WHAT IT SAID, THOUGH. A red journey's own output is noise when the
    // report arrives, and it is the ONLY evidence when the report does not —
    // the `no-report` branch below can say that nothing was written and
    // nothing about why, and the next person is told to go and re-run the
    // journey by hand. That round trip is avoidable: the child already
    // printed the reason into this variable.
    lastOutput = String(err.stdout ?? "") + String(err.stderr ?? "");
  }
  const report = JSON.parse(await readFile(REPORT, "utf8").catch(() => "{}"));
  // THREE WAYS TO MISS, AND THEY USED TO ARRIVE AS ONE SENTENCE.
  //
  // `{ found: false }` with nothing else on it printed "no single assertion
  // matched that name on the unmutated tree" whether the report held no such
  // JOURNEY, held the journey with no matching RECORD, or was not written at
  // all. Those are three different problems — a run that produced nothing, an
  // arm naming a journey that no longer exists, and an assertion that was
  // reworded — and only the last is about the arm.
  //
  // It costs a CI afternoon each time it happens. Measured on run 38903629511:
  // every arm of `journeys-bite` shards 5 and 8 reported NEVER RAN, nine at a
  // time, about 1.8 seconds apart, and the summary said `RESULT: FAILED` while
  // naming none of the cause. The comment above `rm(REPORT)` records the same
  // shape from the settings-bundle incident — "all 65 arms scored NEVER RAN,
  // in about a second, and the run reported FAILED while naming none of it" —
  // and the refusal path was closed then. This is the other half of that hole:
  // exit 2 is now named, exit 1 with an unusable report still is not.
  const journeys = report.journeys ?? [];
  if (journeys.length === 0) {
    return { found: false, why: "no-report", tail: lastOutput.trim().split("\n").slice(-12) };
  }
  // DEFENSIVE, and said so rather than left to be chased: `run.mjs --only X`
  // writes a report holding exactly that journey or refuses with exit 2 (which
  // is raised above), so under this caller a report with journeys in it and
  // not this one cannot arise. Tried: pointing an arm at a journey id that
  // does not exist produces `--only … matched no journey` and exit 2, which
  // comes out as DID NOT RUN. The branch stays because the alternative is
  // returning the bare `{found:false}` this whole block exists to stop.
  const j = journeys.find((x) => x.id === journey);
  if (!j || !j.records) {
    return { found: false, why: "no-journey", saw: journeys.map((x) => x.id) };
  }
  const hits = j.records.filter((r) => r.what.includes(assertion));
  if (hits.length !== 1) {
    return {
      found: false,
      ambiguous: hits.length,
      why: hits.length === 0 ? "no-record" : "ambiguous",
      records: j.records.length,
      // THE TEXTS, NOT JUST THE COUNT. A `no-record` on a mutated run says the
      // journey ran and emitted a DIFFERENT set of assertions from the unmutated
      // one, and the count alone cannot say which set: "12 assertions" is equally
      // consistent with one assertion missing and with the journey having chosen a
      // different subject and produced twelve other things. Journey 12's subject is
      // `sourceLevel[0]` out of a corpus-dependent filter, so that is not a remote
      // possibility — and the difference reproduces on CI and never locally, where
      // the corpus is staged differently. These are what make the comparison
      // possible from a CI log alone, without another run.
      texts: j.records.map((r) => String(r.what ?? "")),
      // AND THE DETAIL OF WHATEVER WENT RED, which is the one datum that says
      // WHY the journey stopped short. `run.mjs` records a thrown journey as
      // the assertion "the journey threw" with the STACK as its detail
      // (`run.mjs`, `j.expect(false, "the journey threw", String(err.stack))`),
      // and until now `logMissDiagnosis` printed the names and dropped the
      // details — so a NEVER RAN whose cause was a Playwright click timing out
      // in a phase the mutation cannot even reach read exactly like a mutation
      // that was too broad for its target. On #105 that cost a reconstruction
      // from the journal, the arm's `find`/`replace` text, the enclosing proc's
      // scope and the journey's statement order to establish something one
      // stack line would have said. Capped per record where it is printed, not
      // here, so the report stays complete.
      failures: redRecords(j.records),
    };
  }
  // `vacuous` is carried through because a red that is only a poisoned
  // zero-against-zero is NOT a kill — see the verdict block below and
  // `harness.mjs`'s `#vacuityCheck`.
  return { found: true, ok: hits[0].ok, vacuous: !!hits[0].vacuous, detail: hits[0].detail };
}

/**
 * Is a previous run's mutation still sitting in the tree?
 *
 * THE RESTORE IS A `finally`, AND A `finally` DOES NOT RUN WHEN THE PROCESS IS
 * KILLED. A timeout, a Ctrl-C, an OOM, an agent's shell wrapper giving up at ten
 * minutes — any of those between the write and the restore leaves real product
 * source mutated on disk, and nothing downstream notices. Every later arm then
 * measures a defective tree: `before:` readings are taken against it, and an arm
 * whose assertion is already red is reported NEVER RAN for a reason that has
 * nothing to do with the arm.
 *
 * BOTH OF THIS REPOSITORY'S REAL INCIDENTS ARE THIS SHAPE, and neither was found
 * by the harness:
 *
 *   * `L/the-value-kind-is-misread` — `of tkInt: ""` reached `dev` inside a
 *     commit whose own message says "neither of them a behaviour change". Every
 *     integer local rendered blank until someone re-read the diff.
 *   * `K/the-served-values-stand` — left in a worktree when a selftest process
 *     was killed at a shell timeout, found by `git diff HEAD` and not by
 *     anything here.
 *
 * The test is exact rather than a dirty-tree check, because a dirty tree is
 * normal — an agent's own uncommitted work must not block the suite. A STRANDED
 * MUTATION has a signature no ordinary edit has: the arm's `find` is absent from
 * its file and the arm's `replace` is present. That is precisely "this file has
 * been through this arm and has not come back".
 *
 * Arms whose `replace` CONTAINS their `find` (the mutation appends rather than
 * substitutes) are unaffected: `find` is still there, so they cannot be flagged.
 *
 * Exit 2, never a verdict. A suite that measures a mutated tree is not a suite
 * that failed, it is one that did not run — and saying so is the whole of
 * Verification-Harness-Traps.md §1a's third verdict applied to the harness
 * itself rather than to the arms.
 */
async function strandedMutations() {
  const stranded = [];
  const seen = new Map();
  for (const arm of ARMS) {
    let text = seen.get(arm.file);
    if (text === undefined) {
      text = await readFile(arm.file, "utf8").catch(() => null);
      seen.set(arm.file, text);
    }
    if (text === null) continue;
    if (!text.includes(arm.find) && text.includes(arm.replace)) stranded.push(arm);
  }
  return stranded;
}

async function main() {
  // THE REGISTER IS CHECKED BEFORE ANYTHING IS SPENT, and it refuses rather
  // than failing. A stale or incomplete `known-survivors.json` is not a fact
  // about the product — it is a run that cannot respect its own register, and
  // discovering that after forty minutes of arms would be the same waste
  // `--list-shard` exists to avoid one layer up. Exit 2, so it reads as the
  // refusal it is and not as a verdict about an arm.
  {
    const problems = registerProblems();
    if (problems.length > 0) {
      for (const line of problems) log(`  ${line}`);
      finish(
        "did-not-run",
        "RESULT: DID NOT RUN — known-survivors.json does not describe this arm list, so no\n" +
          "        verdict here could respect it. Fix the register, then re-run.",
        2,
      );
      return;
    }
  }
  const combineIdx = process.argv.indexOf("--combine");
  if (combineIdx >= 0) {
    const n = Number(process.argv[combineIdx + 1]);
    if (!Number.isInteger(n) || n < 1) {
      finish("did-not-run", "RESULT: DID NOT RUN — --combine needs the shard COUNT, e.g. `--combine 4`", 2);
      return;
    }
    combine(n);
    return;
  }
  if (shardIdx >= 0 && !shard) {
    finish("did-not-run", "RESULT: DID NOT RUN — --shard needs `i/n` with 1 <= i <= n, e.g. `--shard 2/4`", 2);
    return;
  }

  // `--list-shard i/n` — the arm ids this shard WOULD run, one per line, and
  // nothing else. No mutation, no build, no browser.
  //
  // It exists so that "every arm runs in exactly one shard, and the union is
  // the whole set" can be PROVED rather than trusted, in a second, without a
  // 280-minute sweep. `--combine` already refuses a union that is not exactly
  // the arm list, but that check only speaks after four shards have run — and
  // a partition defect discovered then has already cost the runner-hours. This
  // answers the same question before anything is spent, and it answers it
  // through `shardOf`, which is the function that does the slicing.
  //
  // `--list-arms` prints the full list, so the union can be compared against
  // the arm list itself rather than against a number.
  const listIdx = process.argv.indexOf("--list-shard");
  if (listIdx >= 0) {
    queryMode = true;
    if (!shardArg(process.argv[listIdx + 1])) {
      console.error("--list-shard needs `i/n` with 1 <= i <= n, e.g. `--list-shard 2/4`");
      process.exitCode = 2;
      return;
    }
    for (const a of shardOf(ARMS, shardArg(process.argv[listIdx + 1]))) console.log(a.id);
    return;
  }
  if (process.argv.includes("--list-arms")) {
    queryMode = true;
    for (const a of ARMS) console.log(a.id);
    return;
  }

  log("=== journey selftest — do the journeys bite? ===");
  log("    One mutation per arm, in real product source, each aimed at ONE");
  log("    assertion. An arm passes only if THAT assertion flips, and only if");
  log("    it was green before and is green again after.");
  log("");

  // WHAT HAPPENED LAST TIME, said out loud before anything else.
  //
  // A run killed by `SIGKILL`, an OOM or a lost machine cannot print its own
  // verdict — nothing of it runs. What it leaves is the journal, and this is
  // the only thing that reads it. Without this, the previous run's silence is
  // indistinguishable from nobody having run the suite at all, which is the
  // whole complaint this block exists to answer.
  const prev = previousRun();
  if (prev && prev.status === "running") {
    const done = (prev.arms ?? []).length;
    log(`the PREVIOUS run did not finish. It started ${prev.startedAt} and stopped`);
    log(`after ${done} of ${prev.planned ?? "?"} arm(s)` +
        (prev.lastArmStarted ? `, while running ${prev.lastArmStarted}.` : "."));
    log(`It printed no verdict, so it judged nothing — NOT a pass, and NOT a failure.`);
    if (done > 0) {
      const kills = prev.arms.filter((a) => a.verdict === "killed").length;
      log(`(what it did reach: ${kills} killed, ` +
          `${prev.arms.filter((a) => a.verdict === "survived").length} survived, ` +
          `${prev.arms.filter((a) => a.verdict === "never").length} never ran — ` +
          `over ${done} arm(s) only, and a verdict over a subset is not this suite's claim.)`);
    }
    log("");
  }

  // BEFORE ANYTHING IS MEASURED. See `strandedMutations` for the two incidents
  // this exists for; the second of them was created by killing this very file
  // at a shell timeout, so it is not a hypothetical.
  const stranded = await strandedMutations();
  if (stranded.length > 0) {
    log("a previous run's mutation is still in the tree, so nothing below would mean");
    log("anything — every `before:` reading would be taken against a defective product.");
    log("");
    for (const arm of stranded) {
      log(`  ${arm.id}`);
      log(`    ${arm.file}`);
      log(`    its \`find\` is absent and its \`replace\` is present, which is this arm`);
      log(`    applied and not restored.`);
    }
    log("");
    log("  remedy: restore those files, then re-run.");
    log("          `git diff HEAD -- <file>` shows it; `git checkout HEAD -- <file>`");
    log("          undoes it. Diff against HEAD and NOT against a branch ref —");
    log("          `origin/dev` moves under you while other agents push, and a diff");
    log("          against a moving base reports their commits as your damage.");
    log("");
    finish("did-not-run", "RESULT: DID NOT RUN", 2);
    return;
  }

  // `hydration: true`, ALWAYS. Not an optimisation to revisit: without it the
  // whole run is judged against whatever bundle was left in `dist/` by whoever
  // built last. See `artefactIdentity` for the two silent verdicts that buys.
  const base = await rebuild({ hydration: true });
  if (!base.built) {
    log("the unmutated tree does not build; nothing below would mean anything");
    log(base.log);
    finish("did-not-run", "RESULT: DID NOT RUN — the unmutated tree does not build", 2);
    return;
  }
  log(`baseline artefact: ${describe(await artefactIdentity())}`);
  log("");

  let killed = 0;
  let survived = 0;
  let neverRan = 0;

  // `--arm <substring>` runs a subset, matching `run.mjs --only`. Each arm
  // rebuilds the tree and re-runs its journey, so the full set is a long job
  // and landing one arm should not require re-proving nineteen others.
  //
  // The FULL set is what the suite claims, so a filtered run says so in its
  // own summary rather than reporting a pass over the arms it skipped.
  const armFilterIdx = process.argv.indexOf("--arm");
  const armFilter = armFilterIdx >= 0 ? process.argv[armFilterIdx + 1] : null;
  let arms = armFilter ? ARMS.filter((a) => a.id.includes(armFilter)) : ARMS;
  if (armFilter) {
    log(`--arm ${armFilter}: running ${arms.length} of ${ARMS.length} arm(s)`);
    log("");
    if (arms.length === 0) {
      finish("did-not-run", `RESULT: DID NOT RUN — no arm's id contains ${armFilter}`, 2);
      return;
    }
  }
  if (shard) {
    arms = shardOf(arms, shard);
    log(`--shard ${shard.i}/${shard.of}: running ${arms.length} of ${ARMS.length} arm(s), ` +
      `~${Math.round(arms.reduce((t, a) => t + armCost(a.id), 0) / 60)} min by arm-costs.json`);
    // THE HOST, so a slow shard is attributable. The same arms on the same tree
    // have run 3-9x slower from one run to the next, the rebuilds (pure CPU)
    // included, and a journal that names the machine and its load is the only
    // record that can say which runner that was.
    journal.host = { name: hostname(), cpus: cpus().length, loadavg: loadavg().map((x) => +x.toFixed(2)) };
    log(`  host ${journal.host.name}: ${journal.host.cpus} cpu(s), load ${journal.host.loadavg.join(" ")}`);
    log(`  A SHARD IS NOT A RUN. Its verdict is about the arms it holds, and the`);
    log(`  suite's claim is the full set — \`--combine ${shard.of}\` makes it, or says`);
    log(`  which shard is missing.`);
    log("");
  }
  journal.planned = arms.length;
  journal.armFilter = armFilter;
  journal.shard = shard;
  writeJournal();

  // Recorded per arm, and reported as a table at the end. Not decoration: the
  // question "does one journey's arms dominate this suite's wall clock, and do
  // they belong in it" is only answerable from measurements, and a suite that
  // does not carry its own timings makes that a matter of opinion every time it
  // is asked. It also localises a stall — an arm that is running when the run
  // is killed is named in the journal, beside how long its neighbours took.
  const recordArm = (arm, verdict, startedAt) => {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    journal.arms.push({ id: arm.id, journey: arm.journey, verdict, seconds, load1: +loadavg()[0].toFixed(2) });
    journal.lastArmStarted = null;
    writeJournal();
    return seconds;
  };

  for (const arm of arms) {
    const started = Date.now();
    journal.lastArmStarted = arm.id;
    writeJournal();
    const needsBundle = await judgesHydratedArtefact(arm.journey);
    log(`--- ${arm.id}`);
    log(`    ${arm.why}`);
    if (needsBundle) {
      log(`    (its journey judges the hydrated artefact)`);
    }
    log(`    target: ${arm.journey} :: "${arm.assertion}"`);

    const original = await readFile(arm.file, "utf8");
    const occurrences = original.split(arm.find).length - 1;
    if (occurrences !== 1) {
      log(`    NEVER RAN — the mutation site occurs ${occurrences} times, expected exactly 1`);
      log(`               (the source moved; this arm is describing a file that no longer exists)`);
      neverRan += 1;
      recordArm(arm, "never", started);
      log("");
      continue;
    }

    // 1. before
    const before = await verdictFor(arm.journey, arm.assertion);
    if (!before.found) {
      log(`    NEVER RAN — no single assertion matched that name on the unmutated tree`);
      logMissDiagnosis(before, arm, "unmutated");
      neverRan += 1;
      recordArm(arm, "never", started);
      log("");
      continue;
    }
    if (!before.ok) {
      if (isBlocked(arm.id)) {
        log(`    BLOCKED  — the assertion is ALREADY RED, and known_blocked says why:`);
        log(`               ${KNOWN_BLOCKED[arm.id].cause}`);
        log(`               (${before.detail})`);
        recordArm(arm, "blocked", started);
        log("");
        continue;
      }
      log(`    NEVER RAN — the assertion is ALREADY RED before the mutation`);
      log(`               (${before.detail})`);
      log(`               A mutation cannot demonstrate anything about an assertion that`);
      log(`               was not green to begin with.`);
      neverRan += 1;
      recordArm(arm, "never", started);
      log("");
      continue;
    }
    const beforeId = await artefactIdentity();
    log(`    before:  GREEN   on ${describe(beforeId)}`);

    // 2. mutate
    //
    // `inFlight` is set BEFORE the write and cleared in the `finally` beside
    // the restore, so a signal arriving anywhere in between has the file and
    // its original bytes to hand. The `finally` is still the normal path; this
    // is the one that exists because a `finally` does not run when the process
    // is signalled, and `K/the-served-values-stand` was left in a worktree by
    // exactly that.
    inFlight = { file: arm.file, original };
    await writeFile(arm.file, original.split(arm.find).join(arm.replace));
    // ── A HOLD POINT, FOR THE ONE TEST THAT HAS TO CATCH THIS MOMENT ───────
    //
    // `selftest-verdict-test.sh`'s SIGTERM probes need a run that is MID-ARM:
    // the mutation on disk and the process still alive, so that signalling it
    // proves the restore happens without a `finally`. They used to find that
    // moment by polling for the mutated file every 500ms — which worked only
    // because the arm was slow.
    //
    // It stopped being slow. Until 2026-10-16 the journeys REFUSED on a
    // container-3 corpus, so every arm spent its time failing; with the corpus
    // re-recorded the same arm completes in 18 seconds, and the probe began
    // sampling after the mutation had already been put back:
    //
    //   [FAILED] the arm's mutation is on disk — the probe has a subject
    //   kill: (3880677) - No such process
    //
    // A faster subject is not a reason to loosen the probe, and a slower one
    // is not something to arrange. The race is removed instead: when
    // `JOURNEY_SELFTEST_HOLD` names a path, the mutation is announced by
    // creating it and the run waits until it is deleted. The probe then has no
    // window to miss — it waits for the file, kills, and deletes.
    //
    // INERT WITHOUT THE VARIABLE, which is why it is safe here: no CI job and
    // no developer run sets it, and the branch is one `if` on an env read.
    const holdPath = process.env.JOURNEY_SELFTEST_HOLD;
    if (holdPath) {
      await writeFile(holdPath, `${arm.id}\n`);
      // Bounded, so a probe that dies without cleaning up cannot wedge a run
      // forever — it becomes a slow arm, which is the old behaviour.
      for (let i = 0; i < 1200 && existsSync(holdPath); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    let verdict;
    let mutatedId = beforeId;
    try {
      const built = await rebuild();
      mutatedId = await artefactIdentity();
      if (built.built) log(`    mutated: ${describe(mutatedId)}`);
      if (built.built && sameArtefact(mutatedId, beforeId)) {
        // THE MUTATION DID NOT REACH THE ARTEFACT, so whatever the journey says
        // next is a statement about the unmutated build. Scored NEVER RAN and
        // not SURVIVED, because "survived" would be read as a fact about the
        // assertion — Verification-Harness-Traps.md §1a: killed, survived and
        // never-ran, and the third is the one an rc-based harness folds into
        // the first.
        log(`    NEVER RAN — the artefact is byte-identical to the unmutated one, so the`);
        log(`               mutation did not reach what the journey measures.`);
        log(`               Either the file is outside this build's graph, or the build`);
        log(`               that would carry it was not run (a bundle arm whose journey`);
        log(`               reports needsEngine === false rebuilds no bundle).`);
        verdict = "never";
      } else if (!built.built) {
        log(`    NEVER RAN — the mutated tree did not compile, so nothing was measured`);
        log(`               ${built.log.split("\n").slice(-3).join(" / ")}`);
        verdict = "never";
      } else {
        const after = await verdictFor(arm.journey, arm.assertion, "mutated");
        if (!after.found) {
          log(`    NEVER RAN — the assertion vanished from the mutated run`);
          logMissDiagnosis(after, arm, "mutated");
          verdict = "never";
        } else if (after.ok) {
          log(`    SURVIVED — the assertion is still GREEN with the defect in place.`);
          log(`               ${after.detail}`);
          verdict = "survived";
        } else if (after.vacuous) {
          // THE FOURTH WAY TO LEARN NOTHING, and it wears a kill's clothes. The
          // assertion went red, but it went red because its own journey had
          // ALREADY failed somewhere upstream and the harness refused to count
          // its zero-against-zero as green (`harness.mjs`, `#vacuityCheck`).
          // That is a fact about the run, not about the mutation: the mutation
          // may have done nothing at all. Scoring it KILLED would certify the
          // assertion as biting on evidence that it never saw the defect —
          // "an assertion certified as biting when it does not", which this
          // file's own header calls the worse of the two false verdicts.
          log(`    NEVER RAN — the assertion went red only as a VACUITY: its journey had`);
          log(`               already failed upstream, so its set was empty and the`);
          log(`               harness refused the zero-against-zero. The mutation was not`);
          log(`               judged. Fix the upstream red first, then re-run this arm.`);
          log(`               ${after.detail}`);
          verdict = "never";
        } else {
          log(`    KILLED   — ${after.detail}`);
          verdict = "killed";
        }
      }
    } finally {
      // 3. restore, byte-for-byte, whatever happened above
      await writeFile(arm.file, original);
      inFlight = null;
    }

    // 4. and prove the restore took
    const restored = await rebuild();
    const restoredId = await artefactIdentity();
    if (!sameArtefact(restoredId, beforeId)) {
      // The SOURCE is restored byte-for-byte above; this says the ARTEFACT came
      // back too. They are not the same claim — a build that silently reused a
      // stale object file, or a `nim js` that exited 0 without writing, leaves
      // the source correct and the tree measuring something else, and every arm
      // after this one would inherit it.
      log(`    NEVER RAN — the artefact did not come back: ${describe(restoredId)}`);
      log(`               was ${describe(beforeId)}`);
      verdict = "never";
    }
    const back = restored.built ? await verdictFor(arm.journey, arm.assertion) : { found: false };
    if (!back.found || !back.ok) {
      log(`    NEVER RAN — the assertion did not come back green after restoring, so the`);
      log(`               red above cannot be attributed to the mutation`);
      verdict = "never";
    } else {
      log(`    after:   GREEN again on ${describe(restoredId)}`);
    }

    if (verdict === "killed") killed += 1;
    else if (verdict === "survived") survived += 1;
    else neverRan += 1;
    const seconds = recordArm(arm, verdict, started);
    log(`    took ${seconds}s`);
    log("");

    // THE RUN STOPS WHEN THE TREE DOES NOT COME BACK, AND IT SAYS SO.
    //
    // `restored.built === false` is not "this arm is dead". It is "the exporter
    // cannot produce a site from the restored source", and every reading taken
    // after it is taken against whatever `dist/` was left behind — which, when
    // the exporter `quit`s part-way, is a directory it has already rewritten and
    // not finished. There is no verdict to be had about the arms that follow.
    //
    // Carrying on was not a neutral choice, it was a MISDIAGNOSIS. Each
    // remaining arm ran its `before` reading against the broken tree, `run.mjs`
    // wrote no report, and `verdictFor` turned that into "no single assertion
    // matched that name on the unmutated tree" — a sentence that says the ARM
    // is describing an assertion nobody has, when what is actually wrong is the
    // site. On 779c702 one arm's failed build was reported as eighteen dead
    // arms, in every shard, and `RESULT: FAILED` named none of the cause. Seventeen
    // of those eighteen lines were false.
    //
    // Reported as DID NOT RUN and not as FAILED, on purpose: this run has
    // judged the arms it recorded and nothing else, and `--combine` will name
    // the arms no shard reached rather than reading a short list as a verdict.
    if (!restored.built) {
      const remaining = arms.length - journal.arms.length;
      log(`the tree did not come back after ${arm.id}, so this run stops here.`);
      log(`${restored.log}`);
      log("");
      log(`  The restore wrote ${arm.file} back byte-for-byte — that is asserted above`);
      log(`  and is not what failed. What failed is the BUILD of the restored tree, and`);
      log(`  until it builds there is no site for a journey to drive. The ${remaining} arm(s)`);
      log(`  after this one have NOT been judged, and are not being called dead:`);
      for (const a of arms.slice(journal.arms.length)) log(`    NOT REACHED  ${a.id}`);
      log("");
      timingTable(journal.arms);
      finish(
        "did-not-run",
        `RESULT: DID NOT RUN — the restored tree does not build, ${progressSoFar()}`,
        2,
      );
      return;
    }
  }

  // Every arm rebuilds the tree and reruns its journey THREE times — before,
  // mutated, restored — so an arm costs three runs of one journey plus two
  // builds, and a journey that is slow is slow eight times over if eight arms
  // point at it. Printed as a table because the alternative is arguing about
  // it: the suite's own numbers decide whether one journey's arms dominate.
  timingTable(journal.arms);

  // THE REGISTER, BOTH DIRECTIONS. `excused` is what it tolerates, `revived` is
  // what it refuses. What is wrong with the FILE was refused at the top of `main`.
  const excused = journal.arms.filter(isExcused);
  const revived = journal.arms.filter(
    (a) => a.verdict === "killed" && (isRegistered(a.id) || isBlocked(a.id)),
  );
  const unexcused = journal.arms.filter((a) => a.verdict !== "killed" && !isExcused(a));

  log(
    `${arms.length} arm(s): ${killed} killed, ${survived} survived, ${neverRan} never ran` +
      (excused.length > 0
        ? ` (${excused.length} of the survival(s) are in known-survivors.json)`
        : ""),
  );
  if (armFilter || shard) log(`(partial run — ${ARMS.length - arms.length} arm(s) not exercised)`);
  if (unexcused.length > 0 || revived.length > 0) {
    // Named, not counted. "Some arm is not killed" sends the reader back
    // through the log; the arms that are not killed are known here, and a dead
    // arm is the finding this suite exists to produce.
    for (const a of unexcused) {
      log(`  ${a.verdict === "survived" ? "SURVIVED " : a.verdict === "blocked" ? "BLOCKED  " : "NEVER RAN"}  ${a.id}`);
      if (isRegistered(a.id)) {
        log(`               IT IS IN known-survivors.json, AND THAT DOES NOT COVER THIS.`);
        log(`               The register excuses a SURVIVAL — the mutation reaching the`);
        log(`               artefact and the assertion staying green. It does not excuse an`);
        log(`               arm that could not be run.`);
      }
    }
    for (const a of revived) {
      log(`  REGISTERED BUT KILLED  ${a.id}`);
      if (isBlocked(a.id)) {
        log(`               known_blocked says this arm's assertion is red upstream, and`);
        log(`               it ran and was killed. The cause is gone; DELETE THE ENTRY.`);
        continue;
      }
      log(`               known-survivors.json says this arm's assertion cannot see its`);
      log(`               mutation, and it just did. The gap is closed; DELETE THE ENTRY.`);
      log(`               (recorded ${KNOWN_SURVIVORS[a.id].recorded} — it needed: ` +
          `${KNOWN_SURVIVORS[a.id].subject.split(". ")[0]}.)`);
    }
    finish(
      "failed",
      armFilter || shard
        ? "RESULT: FAILED — over this subset only; the full set is still this suite's claim"
        : "RESULT: FAILED — every arm must be killed by the assertion written for it," +
            " or be in known-survivors.json with what would close it",
      1,
    );
    return;
  }
  log("  Each journey reddens on the defect it exists to catch, and only then.");
  printRegister(excused.map((a) => a.id));
  // A partial run still exits 0 — `--arm` is the supported way to land one arm
  // without re-proving sixty-one others, and a shard is one leg of a run that
  // does not fit in one box — but neither gets to print the same word as a full
  // run. The suite's claim is the full set, and "OK" over a subset is the
  // sentence someone quotes later.
  // "OK" MAY NOT READ AS "EVERY ARM BITES" WHEN SOME ARE REGISTERED. The
  // RESULT line is the sentence that gets quoted out of this log, so it carries
  // the register's count or the register is invisible at exactly the moment it
  // matters — the same argument that stops a shard or a filtered run printing
  // the bare word.
  const withRegister = (verdict) =>
    excused.length > 0
      ? `${verdict}\n        ${excused.length} arm(s) were NOT killed and are in` +
          " known-survivors.json, with what would close each."
      : verdict;
  finish(
    "ok",
    withRegister(
      shard
        ? `RESULT: OK OVER SHARD ${shard.i}/${shard.of} (${arms.length} of ${ARMS.length} arms).` +
            ` The suite's claim needs \`--combine ${shard.of}\`.`
        : armFilter
          ? `RESULT: OK OVER ${arms.length} OF ${ARMS.length} ARMS — a filtered run. The full set is` +
              " this suite's claim, and it has NOT been made here."
          : "RESULT: OK",
    ),
    0,
  );
}

// ── THIS FILE WRITES TO REAL PRODUCT SOURCE, SO IT RUNS ONLY WHEN INVOKED ──
//
// `main()` used to be called at module scope, with no guard, and that makes
// IMPORTING this file indistinguishable from RUNNING it. An editor's module
// resolver, a `node -e 'import(...)'` typed to read the arm list, a future
// `--combine` caller that wants `ARMS` — any of them starts a full mutation
// sweep that rewrites files under `client/src/`.
//
// MEASURED, which is why this guard is here: `node -e 'import(".../
// selftest.mjs")'`, typed to count arms per journey, rewrote
// `client/src/debugger/source_island.nim` (the `R/the-position-document-is-
// found-by-path` mutation), rebuilt the tree under a journey run that was
// already in flight, and invalidated it. The SIGTERM handler did its job and
// restored the file byte-identically, which is the only reason that incident
// cost a rebuild rather than a diff nobody could explain.
//
// `run.mjs` has carried this guard since it was written — `import.meta.url ===
// pathToFileURL(process.argv[1]).href` — and it is the same guard, for the
// stronger reason: that file only READS the tree.
if (RUNNING_AS_ENTRY_POINT) {
  main().catch((e) => {
    // A verdict, not just a stack. This path used to print the stack and nothing
    // else, so a `playwright is not installed` — which judges nothing — left a log
    // ending in an exception and no `RESULT:` line at all: the exact shape that
    // reads to a human like a suite nobody ran.
    console.error(String(e && e.stack ? e.stack : e));
    restoreInFlight();
    finish("did-not-run", `RESULT: DID NOT RUN — the run threw ${progressSoFar()}`, 2);
  });
}
