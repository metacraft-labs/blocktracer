## SDK-CONSUMER: the debug route's panes, rendered over the REAL Embed SDK.
##
## `client/src/debugger/session_view.nim` names two producers of a
## `DebugSessionView`. The static one (`demo_session.nim`) is covered by
## `client/tests/test_debug_route.nim`, which runs with no debugger on the Nim
## path at all. This is the other one, and it is the reason the split exists:
##
##   the five headless ViewModels of the Embed SDK — `EditorVM`,
##   `CalltraceVM`, `StateVM`, `EventLogVM`, `DebugControlsVM` — are driven
##   through `MockBackendService`, projected onto the pane types, and rendered
##   by the SAME pane renderers the route uses.
##
## What that buys, concretely: the pane renderers are renderers of *session*
## data. Without this file, `EditorPane`, `CallTracePane`, `StatePane`,
## `EventLogPane` and `DebugControlsPane` would be five shapes that happen to
## suit one fixture, and the first contact with a real session would be a
## rewrite. Here the values on screen come out of a ViewModel that a real
## backend writes through.
##
## ## The projection is the SHIPPING one (revised: hydration landed)
##
## This file used to carry its own `project*` procs and said of them: "the
## shipping adapter is `WorkerBackendService` plus a hydration entry point …
## When the adapter lands it replaces these functions and nothing below them."
##
## It has, and they are gone. The projection now imported from
## `client/hydrate/session_project.nim` is the one the browser bundle runs, and
## that changes what this suite is evidence FOR: it used to show that a
## projection RESEMBLING the shipping one rendered; it now drives the shipping
## one, through `MockBackendService` instead of a worker. A private copy left
## here would have made the suite green about code nobody serves — which is the
## failure `ci/test/debug-panes-test.sh` already guards against in the other
## direction, on the renderers.
##
## What is still local is the DRIVING: `openSession`, the fixture text, and the
## store writes below. Those belong to a test.
##
## ## Facade only
##
## Every import from the CodeTracer side is `codetracer_embed`. M8a's
## `test_thin_slice_uses_only_the_sdk_facade` requires that, and
## `ci/test/debug-panes-test.sh` re-checks it against the file's own imports so
## the claim is not merely a habit.
##
## Build:
##   just debug-panes                 # resolves CODETRACER_SRC / ../codetracer

import std/[json, options, sets, strutils, tables, unittest]

import codetracer_embed
import isonim/core/async_compat

import ../client/src/debugger/vendor/frontend/headless_app/layout_model
import ../client/src/debugger/session_view
import ../client/src/debugger/source_document
import ../client/src/debugger/source_island
import ../client/src/components/debugger as panes
import ../client/hydrate/session_project
import ../client/hydrate/shared_mount
import ../client/hydrate/session_watch
import ../client/hydrate/step_gate
# The shared views the live build mounts (Shared-DOM-Front-Ends Q6/D10), for
# the one suite below that renders them with this page's link builder.
import codetracer_ui_components
import isonim/testing/mock_dom

# ---------------------------------------------------------------------------
# One store, one mock backend, five ViewModels — a consumer's view of them
# ---------------------------------------------------------------------------

type Session = LiveSession
  ## The shipped session shape. `session_project.openLiveSession` builds it,
  ## `session_project.close` tears it down, and this suite only supplies the
  ## backend — which is the whole point: the browser passes a
  ## `WorkerBackendService`, this passes a `MockBackendService`, and everything
  ## downstream is the same code.

proc launched(mock: MockBackendService; sourceIsPublished: bool;
              totalSteps = 1315): Session =
  ## A session opened through the SDK's own handshake, with the viewports a
  ## page would have measured for its panes. Here the suite IS the pane host:
  ## the browser reports what it measures (`hydrate.measureViewports`), this
  ## reports a fixed size, and the ViewModels ask for the windows those sizes
  ## call for either way.
  result = openLiveSession(mock.toBackendService(), sourceIsPublished, totalSteps,
                           frameGate = LiveFrameGate(), shownFiles = @[])
  result.launchLive(localFolderTrace("trace"))
  doAssert result.ready, "the mock answers the handshake synchronously"
  result.calltrace.setViewport(Viewport(rows: 64, cols: 9))
  result.eventLog.setViewport(Viewport(rows: 50))

proc openSessionWith(): tuple[session: Session, mock: MockBackendService] =
  ## The session AND the mock behind it.
  ##
  ## The mock is kept because one thing below cannot be driven any other way:
  ## `ct/load-flow`'s real answer is a queued `ct/updated-flow` EVENT, not its
  ## reply, and reaching the event path needs `emitEvent`. A suite that could
  ## only write through the store would be unable to express that at all.
  let mock = newMockBackendService(autoRespond = true)
  (launched(mock, sourceIsPublished = true), mock)

proc openSession(): Session = openSessionWith().session

# The source text a real session gets from a published source bundle, not from
# the container (Trace-Artifacts §2.5: the container interns paths and
# positions and carries no source text). Kept tiny and inline here — the join
# under test is "position from the trace, text from the bundle, matched by the
# interned path", and a large file would not exercise it any harder.
const ShieldNr = """pub fn iterate_asteroids(initial_shield: Field) -> bool {
    let mut remaining_shield = initial_shield;
    for i in 0..8 {
        let damage = calculate_damage(remaining_shield);
        remaining_shield -= damage;
    }
    remaining_shield as u32 > 0
}
"""

# ---------------------------------------------------------------------------
# The projection: ViewModel state -> the pane types the renderers read
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# The one thing this suite still builds: the SERVED frame the projection
# overlays. In the browser that comes from the page; here it is stated.
# ---------------------------------------------------------------------------

proc sourceIsland(path, language, text: string): string =
  ## The inlined source bundle, built through the SAME encoder `pages/debug.nim`
  ## serves and the same decoder hydration reads — so "position from the trace,
  ## text from the bundle, matched by the interned path" is exercised over the
  ## real carrier rather than over a hand-made `EditorPane`.
  var pane: EditorPane
  pane.availability = SourceAvailabilityView.srcSourceLevel
  pane.documents = @[newSourceDocument(path, language, text)]
  encodeSourceIsland(pane)

proc servedFrame(step, total: int; positioned = true): DebugSessionView =
  ## What the static route rendered before hydration: identity, metadata, and
  ## the step count from the manifest. Everything else comes from the engine.
  ##
  ## `positioned` is a PARAMETER and not `step > 0`, mirroring the `data-positioned`
  ## attribute the served page now writes. Deriving it here would rebuild, inside
  ## the test harness, the exact sentinel the code under test was changed to
  ## remove — and a harness that shares the defect cannot witness it.
  result.chain = "aztec"
  result.txHash = "0xabc1230000000000000000000000000000000000"
  result.hasFrame = true
  result.phase = spFetching
  result.integrity = siValidated
  result.controls.step = step
  result.controls.totalSteps = total
  result.controls.positioned = positioned
  result.metadata = MetadataPane(
    chain: "aztec", hash: result.txHash, outcome: "Succeeded",
    outcomeBadge: "ok",
    rows: @[MetaRow(label: "Block", value: "102:0", identifier: true)])

proc projectSession(s: Session; path, text: string; step, total: int;
                    positioned = true): DebugSessionView =
  ## The shipping projection, over the shipping island encoder.
  projectReplayPanes(s, servedFrame(step, total, positioned),
                     sourceIsland(path, "noir", text))

proc writeRow(index: int; kind, file: string; line: int;
              value: string; ticks: uint64): EventLogRow =
  EventLogRow(eventId: ticks, eventIndex: index, kindId: 1, kind: kind,
              file: file, line: line, value: value,
              rrTicks: ticks, maxRRTicks: 4096'u64)

# ---------------------------------------------------------------------------

suite "M8a — the debug panes render the Embed SDK's own ViewModels":

  test "the Embed SDK is really the one being linked":
    # The same guard `tests/tembedhandoff.nim` opens with: if this file
    # compiled against a local stand-in, everything below would be a test of
    # nothing.
    check CodeTracerEmbedFacadeModule == "codetracer_embed"

  test "a session driven through MockBackendService renders every pane":
    createRoot proc(dispose: proc()) =
      let s = openSession()

      # Position: what a `stopped` event would write.
      s.store.updateDebuggerPosition(128'u64, file = "src/shield.nr", line = 5,
                                     sourceGeneration = 1, sourceDigest = "d1")
      s.store.setSourceAvailability(savVerified)
      s.store.setSessionMode(completedReplay)

      # Call structure.
      s.calltrace.setViewport(Viewport(rows: 8, cols: 9))
      s.store.updateCalltraceSection(@[
        makeCallLine("main", 0, 1'u64, file = "src/main.nr", line = 12),
        makeCallLine("iterate_asteroids", 1, 6'u64, file = "src/shield.nr", line = 1),
        makeCallLine("calculate_damage", 2, 41'u64, file = "src/shield.nr", line = 4),
      ], startIndex = 0'i64, totalCount = 3'u64)

      # Variables.
      # `applyLocals` and not `store.updateLocals`: since `live_locals`, values
      # in the store are not on their own a statement about WHICH position they
      # belong to, and `projectState` refuses to render values it cannot place.
      # A driver that mirrors a reply into the store directly — which is what
      # this suite is, standing in for the parse `live_locals` does against a
      # real engine — says here that they are this position's.
      s.applyLocals(@[
        makeVariable("initial_shield", "10000", "Field"),
        makeVariable("remaining_shield", "9000", "Field"),
      ])

      # Events, of more than one kind.
      s.eventLog.setViewport(Viewport(rows: 10))
      s.eventLog.appendLiveDebuggerStop(
        writeRow(0, "Call", "src/shield.nr", 1, "initial_shield=10000", 6'u64))
      s.eventLog.appendLiveDebuggerStop(
        writeRow(1, "Write", "src/shield.nr", 5, "10000 → 9900", 31'u64))
      s.eventLog.appendLiveDebuggerStop(
        writeRow(2, "Revert", "src/main.nr", 35, "constraint not satisfied", 1299'u64))

      let view = projectSession(s, "src/shield.nr", ShieldNr, 128, 1315)
      let html = panes.renderLayout(defaultReplayLayout(), view)

      # ── the values on screen came out of the ViewModels ──────────────────
      # Source: the position is the EditorVM's, the text is the bundle's, and
      # the two met on the interned path.
      check s.editor.activeFileName.val == "src/shield.nr"
      check s.store.debugger.val.location.line == 5
      # The bundle's text reached the pane. Checked on the PROJECTION rather
      # than by substring-matching the markup: since VD.5 a source line is a run
      # of `<span>`s, so its text is no longer contiguous in the HTML, and a
      # test that matched fragments of it would be asserting the tokenisation
      # instead of the handoff this suite is about.
      check view.editor.documents[0].lines[4].text ==
            "        remaining_shield -= damage;"
      check ("id=\"" & lineAnchor("src/shield.nr", 5) & "\"") in html
      check "class=\"srcline cur" in html

      # Call trace: every visible line of the CalltraceVM, at its depth.
      # Matched through the `ctname` class and not on the bare name — the
      # source pane now renders `calculate_damage` as a `tk-function` span too,
      # so an unqualified `>name</span>` would be satisfied by the wrong pane.
      # The class is BUILT from the `Copyable` constant rather than spelled
      # out: a frame name is a value a reader takes out of the session (§13),
      # and a test that restated the attribute would fail the next time the set
      # of copyable values changes, which is not what it is here to detect.
      #
      # Qualified `session_view.` and NOT `panes.`, which is what it said when
      # it landed and is why this file stopped compiling that same day.
      # `components/debugger` USES the constant but does not re-export it, and a
      # qualified name in Nim resolves only against what a module defines or
      # exports — so `panes.Copyable` is an undeclared identifier, and the whole
      # suite went dark on a symbol that was right there. `viewutil` re-exports
      # it for the explorer's pages; the renderers are the same constant's other
      # reader, and here the definition is named directly.
      check s.calltrace.visibleLines.val.len == 3
      for line in s.calltrace.visibleLines.val:
        check ("<span class=\"ctname " & session_view.Copyable & "\">" &
               line.name & "</span>") in html
        check ("ctrow d" & $line.depth) in html

      # State: every variable the StateVM currently exposes.
      check s.state.currentVariables.val.len == 2
      for v in s.state.currentVariables.val:
        check (">" & v.name & "</span>") in html
        check (">" & v.value & "</span>") in html

      # Event log: the three kinds, distinguished in the markup rather than
      # only in a label.
      check s.eventLog.totalEventCount.val == 3
      check "evrow k-call" in html
      check "evrow k-storageWrite" in html
      check "evrow k-revert" in html

      # Controls: the affordances the DebugControlsVM derives, including the
      # backward pair, which is the product's premise.
      check s.controls.canStepBackward.val
      check s.controls.canReverseContinue.val
      check ("<span class=\"dcphase\">" & s.controls.statusText.val) in html
      check "dcbtn off" notin html

      s.close()
      dispose()

  test "MUTATION BITE: moving a ViewModel moves the rendered pane":
    # Without this, every assertion above could be satisfied by a renderer
    # that ignores its argument and prints the fixture it was written against.
    createRoot proc(dispose: proc()) =
      let s = openSession()
      s.store.setSourceAvailability(savVerified)
      s.store.setSessionMode(completedReplay)
      s.calltrace.setViewport(Viewport(rows: 8, cols: 9))
      s.store.updateCalltraceSection(@[
        makeCallLine("main", 0, 1'u64, file = "src/main.nr", line = 12)],
        startIndex = 0'i64, totalCount = 1'u64)
      s.store.updateDebuggerPosition(10'u64, file = "src/shield.nr", line = 2)
      s.applyLocals(@[makeVariable("remaining_shield", "10000", "Field")])

      let before = panes.renderLayout(defaultReplayLayout(),
        projectSession(s, "src/shield.nr", ShieldNr, 10, 1315))

      # One step later: the position moved, the variable was written, and a
      # frame was pushed. Every one of those is a change to a signal in the
      # store — the seam a real backend writes through.
      s.store.updateDebuggerPosition(11'u64, file = "src/shield.nr", line = 5)
      s.applyLocals(@[makeVariable("remaining_shield", "9000", "Field")])
      s.store.updateCalltraceSection(@[
        makeCallLine("main", 0, 1'u64, file = "src/main.nr", line = 12),
        makeCallLine("calculate_damage", 1, 41'u64, file = "src/shield.nr", line = 4)],
        startIndex = 0'i64, totalCount = 2'u64)

      let after = panes.renderLayout(defaultReplayLayout(),
        projectSession(s, "src/shield.nr", ShieldNr, 11, 1315))

      check before != after
      check ("id=\"" & lineAnchor("src/shield.nr", 2) & "\" data-line=\"2\"") in before
      check "class=\"srcline cur" in before
      # Every one of these names the PANE it belongs to. An unqualified
      # `>value</span>` used to be unambiguous and is not any more: the source
      # pane emits `tk-number` spans around numeric literals and `tk-function`
      # spans around call names, so `>calculate_damage</span>` is now satisfied
      # by line 4 of the source in BOTH renders and the mutation bite would
      # have stopped biting — silently, and while still passing on the `in`
      # half of every pair.
      let stval = "<span class=\"stval " & session_view.Copyable & "\">"
      let ctname = "<span class=\"ctname " & session_view.Copyable & "\">"
      check (stval & "10000</span>") in before
      check (stval & "9000</span>") notin before
      check (stval & "9000</span>") in after
      check (ctname & "calculate_damage</span>") notin before
      check (ctname & "calculate_damage</span>") in after

      s.close()
      dispose()

  test "a degraded state arriving over the BACKEND SEAM reaches the panes":
    # Not a host-side setter: a `CtReplayStatus` event pushed through
    # `MockBackendService.emitEvent`, which is the path a real worker uses.
    createRoot proc(dispose: proc()) =
      let s = openSession()
      s.store.setSourceAvailability(savVerified)
      s.store.setSessionMode(completedReplay)
      s.store.updateDebuggerPosition(1'u64, file = "src/shield.nr", line = 2)
      check not s.controls.divergenceDetected.val

      s.store.setTraceIntegrity(tiDivergent)
      check s.controls.divergenceDetected.val
      let view = projectSession(s, "src/shield.nr", ShieldNr, 1, 1315)
      check view.integrity == siDivergent

      s.store.setSourceAvailability(savUnverified)
      let degraded = projectSession(s, "src/shield.nr", ShieldNr, 1, 1315)
      let html = panes.renderSource(degraded.editor)
      # §14's "no verified source" row: instruction-level stepping, with the
      # supply-sources action prominent — and nothing pretending to be code.
      check "Supply sources" in html
      check "instruction level" in html
      check "remaining_shield" notin html

      s.close()
      dispose()
  test "the flow window arrives on the EVENT path, not on the reply":
    ## Omniscience's loop pass selection, over the real `FlowVM`.
    ##
    ## `Omniscience-Flow.md` records the hazard this test is shaped around:
    ## `ct/load-flow`'s real answer is a queued `ct/updated-flow` EVENT
    ## (`db-backend/src/dap.rs`), so "a panel that consumed only the reply would
    ## stay empty forever against the real engine while every mock-driven test
    ## passed". Nothing here writes the window through a reply or through a
    ## setter: the ONLY way it reaches the ViewModel is `emitEvent`, which is
    ## the path a worker uses.
    ##
    ## IT USED TO JUDGE THE LOOP SLIDER and now judges what is left of it. The
    ## rail was removed (`session_view.FlowRail`), and with it `projectFlowRail`
    ## — the second producer this test drove. `applyLiveFlow` is the only one
    ## now, so every assertion below goes through `projectSession`, which is the
    ## path the route actually takes.
    createRoot proc(dispose: proc()) =
      let (s, mock) = openSessionWith()
      s.store.setSourceAvailability(savVerified)
      s.store.setSessionMode(completedReplay)

      # ── before the event: no loop, and therefore no pass to draw ─────────
      # The negative first, so the assertions after it cannot be satisfied by a
      # pane that reports a loop unconditionally.
      s.store.updateDebuggerPosition(175'u64, file = "src/shield.nr", line = 6)
      check s.flow.focusedLoop.val == -1
      let blank = projectSession(s, "src/shield.nr", ShieldNr, 175, 1315)
      check blank.editor.flow.loopIndex == 0

      # …and the position change DID make the VM ask. A window that appeared
      # without the request having been issued would be reading something else.
      var asked = false
      for received in mock.receivedCommands:
        if received.command == "ct/load-flow": asked = true
      check asked

      # ── the window, delivered exactly as the engine delivers it ──────────
      # Eight passes of `for i in 0..8 {` on line 4, with the header tick of
      # each — the real `rrTicksForIterations` of the `zk_shields` recording.
      # `location.rrTicks` is 175, which is INSIDE the third pass's body and not
      # on any header: the case issue #593 got wrong by comparing for equality
      # and freezing the counter at pass 1.
      mock.emitEvent(%*{
        "kind": "CtUpdatedFlow",
        "data": {
          "location": {"rrTicks": 175},
          "viewUpdates": [{
            "location": {"rrTicks": 175},
            "loops": [
              {},
              {"first": 4, "last": 15, "registeredLine": 4,
               "rrTicksForIterations": [13, 95, 175, 257, 339, 421, 503, 585]}]
          }]
        }})

      check s.flow.focusedLoop.val == 1
      check s.flow.totalIterations.val == 8
      check s.flow.selectedIteration.val == 2      # the pass 175 falls inside

      # ── and the PANE draws no pass, because this window has no steps ─────
      #
      # The payload above is a loop TABLE and nothing else — `loops`, with no
      # `steps` beside them — which is what the old `projectFlowRail` consumed:
      # it read `vm.loops` directly and could draw a slider over a window that
      # carried no values at all. `applyFlow` is the only producer now and it
      # refuses a window with no steps, so the pane reports no loop.
      #
      # That is the right answer rather than a loss. `flow.selected` exists to
      # say which pass's VALUES are drawn, and a window with no steps has none
      # to choose between. The pane-level claim is made where it can be made
      # honestly: the captured-window block below drives a REAL `ct/updated-flow`
      # from the pinned SDK, steps and all, and asserts `loopIndex` and
      # `selected` off it.
      let view = projectSession(s, "src/shield.nr", ShieldNr, 175, 1315)
      check view.editor.flow.loopIndex == 0

      # And nothing of the removed control survives in the markup it renders.
      let html = panes.renderSource(view.editor)
      for gone in ["class=\"flowrail\"", "class=\"frseg", "class=\"frtarget\"",
                   "href=\"#fit-", "Iteration 3 of 8"]:
        check gone notin html

      s.close()
      dispose()

  test "the VM tells two unplaceable windows apart, and the pane draws neither":
    # TWO SHAPES THE ENGINE CAN PRODUCE, told apart at the layer that can.
    #
    #   * A loop with NO RECORDED PASSES: `pickFocusedLoop` skips it, so the VM
    #     reports no focused loop at all.
    #   * A loop WITH passes and no line to attach anything to: the VM focuses
    #     it and counts its passes, because both are facts the payload carries.
    #
    # The PANE draws neither, and for a reason that is the same in both: these
    # payloads are loop tables with no `steps`, and `applyFlow` — the only
    # producer of `EditorPane.flow` since the loop rail went — refuses a window
    # with no values to lay out.
    #
    # `projectFlowRail` used to make the second case interesting: it read
    # `vm.loops` directly, so it WOULD have drawn a slider here, and it had a
    # rule of its own refusing a `registeredLine <= 0` because "Loop line -1" is
    # worse than no rail. Both the producer and its rule are gone; the VM's own
    # distinction is what is left to assert, and it is asserted.
    createRoot proc(dispose: proc()) =
      let (s, mock) = openSessionWith()
      s.store.setSourceAvailability(savVerified)
      s.store.setSessionMode(completedReplay)
      s.store.updateDebuggerPosition(175'u64, file = "src/shield.nr", line = 6)

      mock.emitEvent(%*{
        "kind": "CtUpdatedFlow",
        "data": {"location": {"rrTicks": 175},
                 "viewUpdates": [{"loops": [{}, {"first": 4, "last": 15,
                                                 "registeredLine": 4,
                                                 "rrTicksForIterations": []}]}]}})
      check s.flow.focusedLoop.val == -1
      check projectSession(s, "src/shield.nr", ShieldNr, 175, 1315)
              .editor.flow.loopIndex == 0

      mock.emitEvent(%*{
        "kind": "CtUpdatedFlow",
        "data": {"location": {"rrTicks": 175},
                 "viewUpdates": [{"loops": [{}, {"rrTicksForIterations": [13, 95]}]}]}})
      check s.flow.focusedLoop.val == 1
      check s.flow.totalIterations.val == 2
      check projectSession(s, "src/shield.nr", ShieldNr, 175, 1315)
              .editor.flow.loopIndex == 0

      s.close()
      dispose()


  test "a source-less recording says WHY, in the pane that has no rows to say it beside":
    ## THE DEFECT, PINNED IN THE ONE PLACE A BROWSER CANNOT PIN IT.
    ##
    ## `NoSourceOriginNote` was reachable only from the pane's NON-EMPTY
    ## branch — `session_project` set it after `note`'s early return, and
    ## `renderState` drew it after `values.len == 0`'s. So the recording that
    ## cannot trace a value (the one with no values) was the one recording that
    ## could not display the reason, and the pane rendered its empty state with
    ## the explanation sitting one branch away.
    ##
    ## Journey 07 selects that arm's subject with `!hasRecordedState` and reads
    ## `#pane-state .stnote`. It found nothing — but only on a machine slow
    ## enough to read the pane before the locals reply landed, so the same tree
    ## was RED in CI and GREEN on an idle workstation. A journey cannot be asked
    ## to lose a race on demand; this states the invariant directly instead.
    ##
    ## Whether a value can be traced is a property of the RECORDING, known from
    ## `sourcePublished` at construction. It does not become unknown while a
    ## request is in flight, and it does not stop being worth saying because
    ## there is no row to say it beside.
    createRoot proc(dispose: proc()) =
      let mock = newMockBackendService(autoRespond = true)
      let s = launched(mock, sourceIsPublished = false)
      s.store.setSessionMode(completedReplay)
      s.store.updateDebuggerPosition(175'u64, file = "src/shield.nr", line = 6)
      let view = projectSession(s, "src/shield.nr", ShieldNr, 175, 1315)

      # THE EMPTY PANE IS THE STATE UNDER TEST, not an incidental detail: no
      # locals reply has put a row on screen, so `note` speaks and the sentence
      # has nothing to hang beside. Asserted rather than assumed — if a reply
      # ever did land here the test would be judging the other branch, which is
      # the branch that already worked.
      check view.state.values.len == 0
      check view.state.note.len > 0

      let html = panes.renderState(view.state)
      check "class=\"stnote\"" in html
      check NoSourceOriginNote in html

      s.close()
      dispose()

  test "a stop asks for the flow window only where the page can draw it":
    ## The answer holds every step of the call the debugger is in, so a page that
    ## drops it, or a recording too long for it, must not ask: not at the
    ## opening, and not at a stop. The locals are asked for either way, which is
    ## what shows that the stop was seen.
    for (published, steps, asks) in [(true, InlineValuesMaxSteps, true),
                                     (true, InlineValuesMaxSteps + 1, false),
                                     (false, 1315, false)]:
      createRoot proc(dispose: proc()) =
        let mock = newMockBackendService(autoRespond = true)
        let s = launched(mock, published, steps)
        s.store.updateDebuggerPosition(175'u64, file = "src/shield.nr", line = 6)
        s.store.updateDebuggerPosition(176'u64, file = "src/shield.nr", line = 7)
        var flows, locals = 0
        for received in mock.receivedCommands:
          if received.command == "ct/load-flow": inc flows
          if received.command == "ct/load-locals": inc locals
        checkpoint($published & " " & $steps & ": " & $flows & " flow requests")
        check (flows > 0) == asks
        check locals >= 2
        s.close()
        dispose()

  test "a recording that DID publish source says nothing about origin":
    ## The other direction, so the check above cannot be satisfied by a pane
    ## that states the sentence unconditionally. A blanket note would pass every
    ## assertion journey 07 makes about the source-less capture and would be
    ## wrong on every session that can actually trace a value — the same shape
    ## as `VD2/every-value-is-marked-changed`, one pane over.
    createRoot proc(dispose: proc()) =
      let (s, _) = openSessionWith()   # sourceIsPublished = true
      s.store.setSessionMode(completedReplay)
      s.store.updateDebuggerPosition(175'u64, file = "src/shield.nr", line = 6)
      let view = projectSession(s, "src/shield.nr", ShieldNr, 175, 1315)

      check view.state.originNote.len == 0
      check "class=\"stnote\"" notin panes.renderState(view.state)

      s.close()
      dispose()

  test "the arrangement over SDK data is still the model's, not a copy":
    createRoot proc(dispose: proc()) =
      let s = openSession()
      s.store.setSourceAvailability(savVerified)
      s.store.updateDebuggerPosition(1'u64, file = "src/shield.nr", line = 2)
      let view = projectSession(s, "src/shield.nr", ShieldNr, 1, 1315)

      let reference = panes.renderLayout(defaultReplayLayout(), view)
      for pane in allPanes(defaultReplayLayout()):
        check ("id=\"pane-" & ($pane).toLowerAscii & "\"") in reference

      var swapped = defaultReplayLayout()
      check activate(swapped, paneEventLog)
      check panes.renderLayout(swapped, view) != reference

      s.close()
      dispose()

  test "a frame is chosen by its ANCHOR, where its coordinate cannot choose it":
    ## `selectCalltraceFrame` — the live half of frame identity, and the half a
    ## row click runs. Driven here because it is the one part of that seam a
    ## hermetic suite cannot reach: it writes `CalltraceVM.selectedEntry`, which
    ## only exists with the Embed SDK on the path.
    ##
    ## The section below is the shape the published transaction has and the
    ## reason the feature exists: FIVE frames carrying TWO distinct ticks,
    ## because a call that immediately calls another records no step in between.
    ## Four of them share tick 59. Anything that selects by coordinate has one
    ## answer for those four; `projectCalltrace` renders `current` from
    ## `selectedEntry`, so what is asserted is that the frame ASKED FOR is the
    ## frame marked.
    createRoot proc(dispose: proc()) =
      let s = openSession()
      s.calltrace.setViewport(Viewport(rows: 8, cols: 9))
      # NUMBERED, and the numbering is not decoration. `CallLine.index` is what
      # `selectedEntry` is compared against, and the SDK's `makeCallLine`
      # convenience constructor hardcodes `index: 0` while
      # `updateCalltraceSection` stores the seq verbatim — so a section built
      # only from that constructor gives EVERY row index 0, a state the real
      # pipeline never produces and in which one selection marks all five rows.
      # `live_navigation.callLinesOf` numbers them `startCallLineIndex + i`,
      # which is what this reproduces; without it this test asserts against a
      # store no engine could put the product in.
      var section = @[
        makeCallLine("main", 0, 1'u64, file = "src/main.nr", line = 1),
        makeCallLine("Map::at", 1, 59'u64, file = "src/map.nr", line = 36),
        makeCallLine("derive_storage_slot_in_map", 2, 59'u64,
                     file = "src/map.nr", line = 11),
        makeCallLine("poseidon2_hash", 3, 59'u64, file = "src/hash.nr", line = 212),
        makeCallLine("Poseidon2::hash", 4, 59'u64,
                     file = "src/poseidon2.nr", line = 16),
      ]
      for k in 0 ..< section.len: section[k].index = int64(k)
      s.store.updateCalltraceSection(section, startIndex = 0'i64, totalCount = 5'u64)

      let before = projectCalltrace(s.calltrace, gate = LiveFrameGate())
      check before.frames.len == 5

      # THE PREMISE, COUNTED. Four frames on one tick, five distinct anchors —
      # a control that stopped holding would leave every check below vacuous.
      var ticks: HashSet[int]
      var anchors: HashSet[string]
      for f in before.frames:
        ticks.incl f.step
        anchors.incl f.anchor
      check ticks.len == 2
      check anchors.len == 5

      # Nothing is marked until something chooses. This is the state a hydrated
      # session was in for every frame of every stop: `selectedEntry` is `none`,
      # so `projectCalltrace`'s comparison is false on every row.
      for f in before.frames:
        check not f.current

      for i in 1 ..< before.frames.len:
        check s.selectCalltraceFrame(before.frames[i].anchor)
        let after = projectCalltrace(s.calltrace, gate = LiveFrameGate())
        var marked: seq[int]
        for k in 0 ..< after.frames.len:
          if after.frames[k].current: marked.add k
        # EXACTLY ONE, AND THAT ONE. Not `after.frames[i].current`, which a pane
        # marking everything would also satisfy.
        check marked == @[i]
        check after.frames[i].fn == before.frames[i].fn

      # A miss RETIRES the selection rather than leaving the last one standing,
      # which is what a click on an event-log row must do: it names no frame,
      # and the honest answer to "which frame did the reader choose" is none.
      check not s.selectCalltraceFrame("call:9.9.9")
      var stillMarked = 0
      for f in projectCalltrace(s.calltrace, gate = LiveFrameGate()).frames:
        if f.current: inc stillMarked
      check stillMarked == 0

      s.close()
      dispose()

  test "a LANDING marks a frame, by the link's identity or by the position":
    ## `selectLandingFrame` — the writer that closes §7.0's floor on this pane.
    ##
    ## The defect it exists for: `projectCalltrace` renders `current` from
    ## `selectedEntry`, whose only writer was a CLICK, so a hydrated session drew
    ## every frame unmarked while the served page it replaced marked one.
    ## Hydration rendering LESS than the pre-hydration page is the one direction
    ## `Page-Descriptions.md` §7.0 forbids outright.
    ##
    ## Both branches are driven, because they answer different questions and the
    ## second is the one an ordinary visit takes.
    createRoot proc(dispose: proc()) =
      let s = openSession()
      s.calltrace.setViewport(Viewport(rows: 8, cols: 9))
      # The same five-frame, two-tick shape as the test above, and for the same
      # reason: four frames answer to one coordinate, so a landing that resolved
      # by coordinate could not tell them apart. `index` is numbered because
      # `makeCallLine` leaves every row at 0 and one selection would then mark
      # all five — a state the real pipeline never produces.
      var section = @[
        makeCallLine("main", 0, 1'u64, file = "src/main.nr", line = 1),
        makeCallLine("Map::at", 1, 59'u64, file = "src/map.nr", line = 36),
        makeCallLine("derive_storage_slot_in_map", 2, 59'u64,
                     file = "src/map.nr", line = 11),
        makeCallLine("poseidon2_hash", 3, 59'u64, file = "src/hash.nr", line = 212),
        makeCallLine("Poseidon2::hash", 4, 59'u64,
                     file = "src/poseidon2.nr", line = 16),
      ]
      for k in 0 ..< section.len: section[k].index = int64(k)
      s.store.updateCalltraceSection(section, startIndex = 0'i64, totalCount = 5'u64)

      let before = projectCalltrace(s.calltrace, gate = LiveFrameGate())
      check before.frames.len == 5
      # THE PREMISE. Nothing is marked before the landing writes anything — so a
      # mark counted afterwards is one this proc put there.
      var marked0 = 0
      for f in before.frames:
        if f.current: inc marked0
      check marked0 == 0

      # BRANCH ONE: the link named a frame, and it is that frame — not the
      # innermost one containing its coordinate, which for a `call:` into these
      # four is a different row every time.
      check s.selectLandingFrame(before.frames[2].anchor)
      var byLink: seq[int]
      for k, f in projectCalltrace(s.calltrace, gate = LiveFrameGate()).frames:
        if f.current: byLink.add k
      check byLink == @[2]

      # BRANCH TWO: no link. The frame the SESSION is in — "the last one that
      # started at or before the position", which at tick 59 is the deepest of
      # the four sharing it and NOT `main`, the row a fallback to zero would
      # pick.
      s.calltrace.selectEntry(none(int64))
      s.store.updateDebuggerPosition(59'u64, file = "src/poseidon2.nr", line = 16)
      check s.selectLandingFrame("")
      var byPosition: seq[int]
      for k, f in projectCalltrace(s.calltrace, gate = LiveFrameGate()).frames:
        if f.current: byPosition.add k
      check byPosition == @[4]

      # AND A POSITION BEFORE EVERY ROW STILL MARKS ONE. A landing that marks
      # nothing is the defect above arriving through the degenerate case, so the
      # entry frame is the answer rather than `none`.
      s.calltrace.selectEntry(none(int64))
      s.store.updateDebuggerPosition(0'u64, file = "src/main.nr", line = 1)
      check s.selectLandingFrame("")
      var byFallback: seq[int]
      for k, f in projectCalltrace(s.calltrace, gate = LiveFrameGate()).frames:
        if f.current: byFallback.add k
      check byFallback == @[0]

      s.close()
      dispose()

  test "the timeline's playhead SURVIVES hydration, on its own tick — step 0 included":
    ## Page-Descriptions §7.0: "No state renders less than the pre-hydration
    ## page." Journey 06 asserts the marked SOURCE LINE survives; nothing
    ## asserted the PLAYHEAD did, and it did not.
    ##
    ## `ReplayDataStore` initialises `debugger.rrTicks` to 0, and a freshly-live
    ## session has not been moved off it: `goLive` renders the ready page before
    ## its seek returns, and a session with no `?t=` issues no seek at all. So
    ## the store says 0, `positioned` was `step > 0`, and `renderControls`'s
    ## `filled` collapsed to 0 — not one of the 48 ticks carried `.at` or `.on`,
    ## on a page whose served frame had drawn the playhead moments before.
    ##
    ## THE FIRST FIX FOR THAT INTRODUCED A WORSE BUG, and arm D is the memorial.
    ## It distinguished "the engine has reported" from "there is a position" by
    ## testing `step > 0`, which is the same conflation one level up: tick 0 is a
    ## REAL position, so a session the engine parked there looked silent, the
    ## served frame won, and the jump stopped working. Presence is now carried by
    ## `LiveSession.reported`, and no assertion here may be satisfiable by a
    ## session that merely has a large step.
    ##
    ## THE PLAYHEAD'S TICK IS ASSERTED, NOT ITS EXISTENCE. "Something is marked"
    ## is satisfied by a playhead parked anywhere, including the wrong end of the
    ## trace, so each arm pins the SPECIFIC tick by counting the `.on` ticks that
    ## precede the `.at` one — `renderControls` marks `i == filled` as `.at` and
    ## every `i < filled` as `.on`, so that count IS the position, read off the
    ## rendered markup rather than from the pane object that produced it.
    createRoot proc(dispose: proc()) =
      let s = openSession()
      s.store.setSourceAvailability(savVerified)

      # The rendered scrubber, as three counts. Nothing here restates the
      # renderer's arithmetic — it reads the marks back off the HTML.
      proc scrubber(view: DebugSessionView):
          tuple[total, before, at: int] =
        let html = panes.renderControls(view.controls)
        (html.count("class=\"tick"),
         html.count("class=\"tick on\""),
         html.count("class=\"tick at\""))

      var asserted = 0

      # ARM A — THE DEFECT. The engine has said nothing, so the store still
      # holds its initial 0; the served page stood at step 128 of 1315.
      check s.store.debugger.val.rrTicks == 0'u64   # the arm's precondition
      inc asserted
      let live = projectSession(s, "src/shield.nr", ShieldNr, 128, 1315)
      let a = scrubber(live)

      # 48 ticks, asserted so that a change to the renderer's `TimelineTicks`
      # reddens HERE rather than silently shifting every expected index below.
      check a.total == 48
      inc asserted
      # 128/1315 = 0.09734; 0.09734*48 = 4.672; +0.5 -> 5.172; truncated -> 5.
      # So the playhead is the 5th tick and exactly 4 ticks are filled behind it.
      check a.at == 1
      inc asserted
      check a.before == 4
      inc asserted
      check live.controls.step == 128
      inc asserted
      check live.controls.positioned
      inc asserted

      # ARM B — THE ENGINE OVERRIDES IT. The fallback must yield the moment a
      # real frame arrives, or it is a hardcode that would pin every session to
      # the served step forever.
      #
      # `applyPosition` and NOT `store.updateDebuggerPosition`: the first is the
      # shipping path a stop takes (`applyStop` calls it) and the one that
      # records that the engine has reported. Writing the store directly would
      # move the number while leaving the session saying it had heard nothing,
      # which is a state the product cannot be in and would make this arm
      # evidence about a fiction.
      s.applyPosition(700'u64, file = "src/shield.nr", line = 5)
      check s.store.debugger.val.rrTicks == 700'u64  # the arm really mutated
      inc asserted
      let moved = projectSession(s, "src/shield.nr", ShieldNr, 128, 1315)
      let b = scrubber(moved)
      check moved.controls.step == 700          # the ENGINE's, not the served 128
      inc asserted
      # 700/1315 = 0.53232; *48 = 25.551; +0.5 -> 26.051; truncated -> 26.
      check b.at == 1
      inc asserted
      check b.before == 25
      inc asserted
      # And it MOVED — the two arms are distinguishable, which is what a third
      # position buys that a second one does not.
      check b.before != a.before
      inc asserted

      # ARM C — NO POSITION IS STILL NO POSITION. The fallback must not
      # MANUFACTURE one: a served page that published `data-step="0"` was not
      # positioned, and the hydrated session must not claim otherwise. Without
      # this arm "keep the served step" would be indistinguishable from "always
      # claim a position", which would put a playhead on every unpositioned page.
      let fresh = openSession()
      fresh.store.setSourceAvailability(savVerified)
      check fresh.store.debugger.val.rrTicks == 0'u64
      inc asserted
      let unpositioned =
        projectSession(fresh, "src/shield.nr", ShieldNr, 0, 1315,
                       positioned = false)
      let c = scrubber(unpositioned)
      check not unpositioned.controls.positioned
      inc asserted
      check unpositioned.controls.step == 0
      inc asserted
      check c.at == 0
      inc asserted
      check c.before == 0
      inc asserted
      check c.total == 48        # the ticks are drawn; none of them is marked
      inc asserted

      # ARM D — STEP 0 IS A POSITION. THIS IS THE ARM THE OTHERS DID NOT COVER.
      #
      # The first version of this fix read `step > 0` as "the engine has
      # reported", which collides with the engine reporting tick 0 — the first
      # step of the trace, where `run-to-entry` lands and what the FIRST ROW of
      # the call trace and event log carries. So clicking the first row produced
      # a report indistinguishable from silence, the served frame won, the
      # session did not move, and `09-a-jump-moves-the-position` went red on
      # `dev` while arms A, B and C above all stayed green — none of them
      # exercises 0. When a fix turns on a comparison against a constant, that
      # constant is the value the test must include.
      #
      # THE PAIR IS ASSERTED, because either half alone is forgeable: "positioned
      # at step 0" is satisfied by a session that reports a position it does not
      # draw, and "a playhead exists" is satisfied by one parked on the served
      # frame's tick. Together they say the session is AT step 0 and SHOWS it.
      let atZero = openSession()
      atZero.store.setSourceAvailability(savVerified)
      # The served page stood at 128 and was positioned, so a fallback that
      # ignored the engine would be VISIBLE here as tick 5 rather than tick 1.
      # That is what makes this arm able to fail.
      atZero.applyPosition(0'u64, file = "src/shield.nr", line = 2)
      check atZero.store.debugger.val.rrTicks == 0'u64
      inc asserted
      let zeroView = projectSession(atZero, "src/shield.nr", ShieldNr, 128, 1315)
      let d = scrubber(zeroView)
      check zeroView.controls.step == 0        # the ENGINE's 0, not the served 128
      inc asserted
      check zeroView.controls.positioned       # …and 0 is a POSITION
      inc asserted
      # fraction is 0.0 at step 0, and `filled` is clamped to a minimum of 1, so
      # the playhead is the FIRST tick and nothing is filled behind it.
      check d.at == 1
      inc asserted
      check d.before == 0
      inc asserted
      check d.total == 48
      inc asserted
      # And it is distinguishable from the served frame's tick, which is the
      # whole content of "the session moved THERE rather than somewhere".
      check d.before != a.before
      inc asserted
      atZero.close()

      # THE COUNT ITSELF. Twenty-four `check`s ran — an arm deleted, an arm that
      # failed to compile into the block, or a `check` that never executed
      # reddens HERE, which is the one failure a suite of passing assertions
      # cannot otherwise report.
      check asserted == 24

      fresh.close()
      s.close()
      dispose()

# ---------------------------------------------------------------------------
# The captured window: a real `ct/updated-flow`, from the pinned Embed SDK
# ---------------------------------------------------------------------------
#
# `projectFlowRail`'s header — the proc is gone with the loop rail, and the
# paragraph is quoted here because it is the reason this block exists —
# recorded why the VALUES did not cross before this suite grew it:
#
#     neither the parse nor the rendering can be checked against anything here:
#     a test written against a payload this repository invented would pass
#     whatever the engine actually sends
#
# The objection is answered by not inventing one. `capture_zk_shields_flow.nim`
# in the pinned SDK recorded `viewUpdates[0]` of a real `ct/updated-flow`
# event, verbatim, from the engine replaying `noir_space_ship` — the same
# program `fixtures/trace/noir_space_ship/zk_shields.ct` in THIS repository was
# recorded from — and ships it beside its own tests. So the parse below is
# checked against bytes the engine wrote, at the commit the CodeTracer pin
# names (`ci/codetracer-ref.sh`), and a drift in the wire format fails this suite rather than passing it.
#
# THE EXPECTATIONS ARE RELATIONS, NOT CONSTANTS. Every value asserted below is
# recomputed from the capture by a second, deliberately naive reader in this
# file and compared against what the projection produced. A constant copied out
# of the capture would be satisfied by a projection that had copied the same
# constant; the two readers agreeing is the evidence. The SIZES are constants,
# and they are asserted, because a relation that quantifies over an empty set
# is a pass (`Verification-Harness-Traps.md` §4).

const CodetracerSrc* {.strdefine.} = ""
  ## The Embed SDK checkout `ci/test/debug-panes-test.sh` resolved, passed in
  ## rather than re-derived here — the script already finds it three ways
  ## (`$CODETRACER_SRC`, the sibling checkout, the Nix input) and two resolvers
  ## is how the tree this suite compiles against and the tree it reads fixtures
  ## from come to differ.

const ReturnExpression = "return"
  ## The pseudo-expression a flow step records its return value under.

const CapturedWindowPath =
  "src/frontend/viewmodel/tests/fixtures/flow/zk_shields_flow_window.json"

proc capturedWindow(): JsonNode =
  ## The capture, or a raise. NOT an empty object and not a `skip`: a suite that
  ## quietly passed when it could not find the one artefact it is written
  ## against is the false green this block exists to be.
  parseJson(readFile(CodetracerSrc & "/" & CapturedWindowPath))

proc recordedPairs(view: JsonNode): seq[(int, string, int)] =
  ## Every (line, expression, pass) the engine recorded a value for, read
  ## straight out of the capture.
  ##
  ## The naive reader. It knows three things — a step's `position` is a source
  ## line, its `loop`/`iteration` name the pass, and `beforeValues`/`afterValues`
  ## are keyed by expression name — and nothing else. `return` is excluded
  ## because it is not an expression and does not travel as one
  ## (`live_flow.ReturnExpression`); a step outside every real loop is
  ## `flow_view.NoIteration`, which is the same rule `toAnnotation` applies.
  var seen = initTable[string, bool]()
  for step in view{"steps"}:
    let line = step{"position"}.getInt(0)
    let loop = step{"loop"}.getInt(0)
    let pass = if loop > 0: step{"iteration"}.getInt(0) else: NoIteration
    for field in ["beforeValues", "afterValues"]:
      let map = step{field}
      if map == nil or map.kind != JObject: continue
      for name, _ in map:
        if name == ReturnExpression: continue
        let key = $line & "\x1f" & name & "\x1f" & $pass
        if seen.hasKeyOrPut(key, true): continue
        result.add (line, name, pass)

proc paneLabels(pane: EditorPane; path: string): seq[(int, string, int)] =
  ## The same triple, read off the pane the renderers draw.
  for doc in pane.documents:
    if doc.path != path: continue
    for line in doc.lines:
      for ann in line.annotations:
        if ann.label.len == 0: continue
        result.add (line.number, ann.label, ann.iteration)

proc labelTextFor(pane: EditorPane; path: string; line: int;
                  expression: string): string =
  for doc in pane.documents:
    if doc.path != path: continue
    for row in doc.lines:
      if row.number != line: continue
      for ann in row.annotations:
        if ann.label == expression:
          return (if ann.afterValue.len > 0: ann.afterValue else: ann.beforeValue)
  ""

suite "M8b — omniscience follows a live session":

  test "a REAL ct/updated-flow window puts its values on the lines it recorded them on":
    createRoot proc(dispose: proc()) =
      # The capture first, and its own size asserted, so nothing below can
      # quantify over an empty set and pass.
      check CodetracerSrc.len > 0
      let capture = capturedWindow()
      let view = capture{"viewUpdate"}
      let position = capture{"position"}
      check view != nil and view.kind == JObject
      check view{"steps"}.len == 76        # the window the engine sent
      check view{"loops"}.len == 2         # the placeholder, and one real loop
      check capture{"sourceLines"}.len == 68

      # The file, from the capture's own `sourceLines`. Not a copy of
      # `shield.nr` kept here: the placement rules ask where an expression
      # occurs in a line, so the text the values were recorded against has to be
      # the text they are placed against, and the capture carries both.
      var shieldNr = ""
      for line in capture{"sourceLines"}:
        shieldNr.add line.getStr("") & "\n"

      let (s, mock) = openSessionWith()
      s.store.setSourceAvailability(savVerified)
      s.store.setSessionMode(completedReplay)

      let ticks = uint64(position{"rrTicks"}.getInt(0))
      check ticks == 121'u64               # the position the capture was taken at
      s.store.updateDebuggerPosition(
        ticks, file = "src/shield.nr", line = position{"line"}.getInt(0))

      # ── the negative first ────────────────────────────────────────────────
      # Before the window arrives there are no values, so nothing after it can
      # be satisfied by a pane that annotates unconditionally.
      let blank = projectSession(s, "src/shield.nr", shieldNr,
                                 int(ticks), 1315)
      check paneLabels(blank.editor, "src/shield.nr").len == 0
      check s.flow.layoutWindow.val.steps.len == 0

      # …and the move DID make the session ask. A window that appeared without
      # the request having gone out would be reading something else.
      var asked = 0
      for received in mock.receivedCommands:
        if received.command == "ct/load-flow": inc asked
      check asked >= 1

      # ── the window, delivered as the engine delivers it ───────────────────
      # `viewUpdates[0]` verbatim, under the envelope location the event
      # carries. The EVENT path and not a setter: `ct/load-flow`'s real answer
      # is a queued `ct/updated-flow`, and a consumer that read only the reply
      # would be empty against the real engine while this suite passed.
      mock.emitEvent(%*{
        "kind": "ct/updated-flow",
        "data": {"location": position, "viewUpdates": [view]}})

      check s.flow.layoutWindow.val.steps.len > 0
      check s.flow.windowFunction.val == "iterate_asteroids"

      let live = projectSession(s, "src/shield.nr", shieldNr, int(ticks), 1315)
      let shown = paneLabels(live.editor, "src/shield.nr")
      let recorded = recordedPairs(view)

      # The two readers, and the size of the set the comparison is over.
      check recorded.len == 179
      check shown.len == recorded.len

      var missing = 0
      for pair in recorded:
        if pair notin shown: inc missing
      check missing == 0

      # Nothing INVENTED, either. The pane may not carry a label the engine did
      # not record — the direction a projection that fell back to "some
      # plausible value" would fail on, and the one a coverage check alone
      # cannot see.
      var invented = 0
      for pair in shown:
        if pair notin recorded: inc invented
      check invented == 0

      # ── the VALUE, not just the name ──────────────────────────────────────
      # `live_locals.valueText` renders the engine's `Value`; the capture holds
      # the same value as raw JSON. Both are read here and compared, so a
      # renderer that produced an empty string for every kind — the exact defect
      # `live_locals`' ordinal table was derived to avoid — fails.
      var wireValue = ""
      var wireLine = 0
      for step in view{"steps"}:
        let value = step{"afterValues"}{"initial_shield"}
        if value != nil and value.kind == JObject and
           value{"kind"}.getInt(-1) == 7:
          wireValue = value{"i"}.getStr("")
          wireLine = step{"position"}.getInt(0)
          break
      check wireValue.len > 0
      check wireLine > 0
      check labelTextFor(live.editor, "src/shield.nr", wireLine,
                         "initial_shield") == wireValue

      # ── the pass a label belongs to (rule 2) ──────────────────────────────
      # Every pass writes the SAME nine lines, so a projection that dropped the
      # pass would collapse them into one line's worth of labels and show pass
      # 7's numbers while the session is in pass 1. Counted, and the count is
      # cross-checked against the capture rather than stated: the two readers
      # have to agree about how many passes recorded anything.
      var passes: seq[int] = @[]
      for (_, _, pass) in shown:
        if pass >= 0 and pass notin passes: passes.add pass
      var wirePasses: seq[int] = @[]
      for (_, _, pass) in recorded:
        if pass >= 0 and pass notin wirePasses: wirePasses.add pass
      check passes.len == 8
      check wirePasses.len == passes.len

      # EIGHT PASSES OF VALUES, AND THE WINDOW RECORDS NINE. The ninth is the
      # loop header's last evaluation — the one that ended the loop. The engine
      # records a step for it (`exprOrder: ["i"]`, on line 4) and no values, so
      # it is a pass that exists and a pass with nothing to show. The rail that
      # used to COUNT them is gone (`session_view.FlowRail`), so the count is
      # asserted where it still lives: the window the VM parsed.
      check s.flow.totalIterations.val == 9

      # And the pane opens on the pass the POSITION is in, derived from the
      # tick and not defaulted to 0 (issue #593). 121 falls between the second
      # and third iteration headers, which is pass 1.
      check live.editor.flow.loopIndex == 1
      check live.editor.flow.selected == 1

      # ── and moving inside the function RE-SELECTS THE PASS ────────────────
      #
      # The window is a window over `iterate_asteroids`, not over tick 121, so a
      # step to another position in the same loop is still this window's. What
      # changes is WHICH PASS is on screen, and that is decided by the SESSION's
      # tick and not by the window's own `location.rrTicks` — which the engine
      # leaves at 0 on every answer this build receives (journey 19), so a
      # projection reading it would pin every session to pass 0 for ever. That
      # is issue #593 arriving through a field that is not filled rather than
      # through a comparison that is wrong.
      #
      # 257 is the FOURTH iteration header of this loop, so the rail must open
      # on pass 3.
      s.store.updateDebuggerPosition(257'u64, file = "src/shield.nr", line = 9)
      check s.flow.layoutWindow.val.steps.len > 0
      let moved = projectSession(s, "src/shield.nr", shieldNr, 257, 1315)
      check moved.editor.flow.loopIndex == 1
      check moved.editor.flow.selected == 3
      # …and the labels are still the engine's, on the same lines. The overlay
      # does not blink off between two positions of one function — which it did
      # while the tick was the gate, and which made the pane jump a beat after
      # every step (`live_flow.hasWindow`).
      check paneLabels(moved.editor, "src/shield.nr").len == 179

      s.close()
      dispose()

  test "instruction level gets no overlay, however full the window is":
    ## Rule 1, over the same real window. Below source-level fidelity there is
    ## nothing to place a value against, and the failure mode is not an empty
    ## pane — it is a complete, confident, entirely fictional one. The window
    ## here is the same 76 real steps; the only thing that changes is what the
    ## page published.
    createRoot proc(dispose: proc()) =
      let capture = capturedWindow()
      let view = capture{"viewUpdate"}
      let position = capture{"position"}
      var shieldNr = ""
      for line in capture{"sourceLines"}:
        shieldNr.add line.getStr("") & "\n"

      let (s, mock) = openSessionWith()
      s.store.setSessionMode(completedReplay)
      let ticks = uint64(position{"rrTicks"}.getInt(0))
      s.store.setSourceAvailability(savVerified)
      s.store.updateDebuggerPosition(ticks, file = "src/shield.nr", line = 7)
      mock.emitEvent(%*{
        "kind": "ct/updated-flow",
        "data": {"location": position, "viewUpdates": [view]}})

      # The control: at source level this window DOES annotate. Without it the
      # assertion below would be satisfied by a window that never applied.
      check s.flow.layoutWindow.val.steps.len > 0
      let verified = projectSession(s, "src/shield.nr", shieldNr,
                                    int(ticks), 1315)
      check paneLabels(verified.editor, "src/shield.nr").len == 179
      # …and the pane knows which loop pass those labels belong to, which is
      # the other half of what `applyFlow` writes. §14's row binds BOTH, and a
      # mock-driven test of this rule used to sit in the suite above — it drove
      # a loop TABLE with no steps, which `applyFlow` refuses outright, so both
      # of its arms would now read zero and prove nothing. The claim is made
      # here instead, where the window is real and the positive arm is real.
      check verified.editor.flow.loopIndex > 0

      s.store.setSourceAvailability(savUnverified)
      let degraded = projectSession(s, "src/shield.nr", shieldNr,
                                    int(ticks), 1315)
      var labels = 0
      for doc in degraded.editor.documents:
        for line in doc.lines: labels += line.annotations.len
      check labels == 0
      check degraded.editor.flow.loopIndex == 0

      s.close()
      dispose()

  test "a window for another FILE annotates nothing on this one":
    ## The path is resolved, not compared — the engine sends an absolute path on
    ## the recording machine and the pane's documents carry the interned one, so
    ## a `==` would be false for every real session. Resolving it must not
    ## become resolving it to WHATEVER is open: a window loaded for `main.nr`
    ## has nothing to say about `shield.nr`, and putting its values there would
    ## be values on lines they were never recorded on.
    createRoot proc(dispose: proc()) =
      let capture = capturedWindow()
      let view = capture{"viewUpdate"}
      var shieldNr = ""
      for line in capture{"sourceLines"}:
        shieldNr.add line.getStr("") & "\n"

      let (s, mock) = openSessionWith()
      s.store.setSourceAvailability(savVerified)
      s.store.setSessionMode(completedReplay)
      s.store.updateDebuggerPosition(121'u64, file = "src/shield.nr", line = 7)

      # The same window, relabelled as another file's. Everything else about it
      # is the engine's.
      mock.emitEvent(%*{
        "kind": "ct/updated-flow",
        "data": {
          "location": {
            "path": "/somewhere/noir_space_ship/src/main.nr",
            "line": 12, "rrTicks": 121},
          "viewUpdates": [view]}})

      check s.flow.layoutWindow.val.steps.len > 0
      let view2 = projectSession(s, "src/shield.nr", shieldNr, 121, 1315)
      check paneLabels(view2.editor, "src/shield.nr").len == 0

      s.close()
      dispose()

# ---------------------------------------------------------------------------
# M8c — the event log's decode is the SDK's, and the filter is ours
# ---------------------------------------------------------------------------
#
# WHY THIS SUITE EXISTS
#
# `live_navigation.applyEvents` is the only thing in this repository that turns
# a live `ct/updated-events` payload into rows a visitor can click, and until
# `positionedEvents` landed it did so with a SECOND COPY of a mapping the Embed
# SDK owns (`replay_data_store.eventLogRowFromJson`, whose own doc names the
# bare array this event carries as one of the three envelopes it reads). Nothing
# in Nim covered it at all: the only coverage was `tools/journeys/09-a-jump-
# moves-the-position`, which needs a deployed page and a real engine, so the
# decode was validated by reading production captures by hand.
#
# Two claims, and they pull in opposite directions, which is why both are here:
#
#   1. THE DECODE IS NOT OURS. Every field a visitor sees on an event row must
#      come out of the SDK's decoder. A copy that agreed today is exactly what
#      was there before, and it drifted the moment the SDK grew a spelling it
#      did not have (`rrEventId` absent -> fall back to the tick; the copy fell
#      back to 0 and collapsed every such row into one under append-dedup).
#
#   2. THE FILTER IS OURS. A row that cannot name a position is not a
#      NAVIGATION row, and the SDK must not learn that: its other three
#      consumers render exactly such rows on purpose — every `stdout` line is
#      one. So `directLocationRRTicks < 0` is dropped HERE and nowhere else.
#
# THE BODY BELOW IS THE WIRE, NOT A CONVENIENCE. Field names, nesting and the
# `-1` tick are the ones `live_navigation`'s header records off a real
# `aztec-testnet` session; `ct.mapping-rung` is an annotation about the
# recording as a whole and is the row that must not appear.
#
# THE EXPECTATIONS ARE WRITTEN OUT, NOT COMPUTED. Nothing below calls
# `eventRowsOf`, `positionedEvents` or the SDK's decoder to decide what it
# should have got — an oracle that called the loader it was checking is the
# failure this campaign already met once. Every expected string, line and tick
# is a literal read off the body by eye.

const UpdatedEventsBody = """[
  {"rrEventId": 0, "kind": 8, "semanticKind": "ct.mapping-rung",
   "metadata": "ct.mapping-rung", "content": "rung 3: instruction level",
   "directLocationRRTicks": -1, "highLevelPath": "", "highLevelLine": 0,
   "maxRRTicks": 344},
  {"rrEventId": 11, "kind": 1, "semanticKind": "Call",
   "metadata": "ct.call", "content": "enqueued-call-0",
   "directLocationRRTicks": 0, "highLevelPath": "src/main.nr",
   "highLevelLine": 12, "maxRRTicks": 344,
   "sourceGeneration": 1, "sourceDigest": "d1"},
  {"rrEventId": 12, "kind": 2, "semanticKind": "Write",
   "metadata": "ct.storage-write", "content": "balance 10000 -> 9900",
   "directLocationRRTicks": 128, "highLevelPath": "src/shield.nr",
   "highLevelLine": 5, "maxRRTicks": 344,
   "sourceGeneration": 1, "sourceDigest": "d1"},
  {"kind": 0, "semanticKind": "", "metadata": "ct.stdout", "stdout": true,
   "content": "shield online", "directLocationRRTicks": 200,
   "highLevelPath": "src/shield.nr", "highLevelLine": 9, "maxRRTicks": 344},
  {"rrEventId": 14, "kind": 3, "semanticKind": "Revert",
   "metadata": "ct.revert", "content": "constraint not satisfied",
   "directLocationRRTicks": 344, "highLevelPath": "src/main.nr",
   "highLevelLine": 35, "maxRRTicks": 344}
]"""

const RungContent = "rung 3: instruction level"
  ## The one row that must never reach a pane, named by its CONTENT. An
  ## assertion on the COUNT would be cleared by any four rows — including four
  ## wrong ones, or the rung row plus three of the four real ones.

suite "M8c — the event log, decoded by the SDK":

  test "an event with no position never becomes a row, on the SDK's own route":
    ## The rung row — an event the producer recorded with no position
    ## (`directLocationRRTicks: -1`) — used to be dropped by this
    ## repository's own event decoder before it reached the pane. The decoder
    ## is the SDK's now (`EventLogVM`'s own `ct/event-load`), which keeps the
    ## fact as `EventLogRow.noPosition`; `projectEventLog` leaves such rows
    ## out, because every row of this pane is a navigation row and a tick-0
    ## stand-in would send the visitor to the start of the trace.
    ##
    ## Two claims, both asserted: the route is LIVE (the positioned row is on
    ## screen, so the second claim is not vacuous), and the rung row is NOT.
    createRoot proc(dispose: proc()) =
      let mock = newMockBackendService(autoRespond = true)
      # The engine's answer to the request the VM issues for itself. Enqueued
      # BEFORE the session exists, because the effect fires on creation.
      for _ in 0 .. 3:
        # The DAP response envelope the worker transport resolves with.
        mock.expect("ct/event-load",
                    %*{"type": "response", "command": "ct/event-load",
                       "success": true,
                       "body": {"events": parseJson(UpdatedEventsBody)}})
      let s = launched(mock, sourceIsPublished = true)
      s.store.setSessionMode(completedReplay)
      # A position, so the effect's `hasDebuggerPosition` arm fires again.
      s.store.updateDebuggerPosition(128'u64, file = "src/shield.nr", line = 5)

      check mock.findCommand("ct/event-load").isSome
      # The answer's callback runs on the platform's next turn, as it does in
      # the browser.
      drainPlatformCallbacks()

      let pane = projectEventLog(s.eventLog)
      var rung = 0
      for r in pane.rows:
        if r.detail == RungContent: inc rung

      # The reply route is live: its rows are on screen at all.
      var positioned = 0
      for r in pane.rows:
        if r.detail == "constraint not satisfied": inc positioned
      check positioned == 1

      # The rung row is decoded (the SDK keeps it, marked) and not shown.
      check rung == 0
      var marked = 0
      for row in s.store.eventLog.rows.val:
        if row.noPosition: inc marked
      check marked == 1

      s.close()
      dispose()

# ---------------------------------------------------------------------------
# D10 — a mounted shared row links to the §6.0a URL its row always had
# ---------------------------------------------------------------------------

proc hrefsOf(node: MockNode; cls: string; found: var seq[string]) =
  ## The `href` of every element carrying class `cls`, in document order;
  ## `"<none>"` for one that has no `href`.
  if node.isNil: return
  if node.kind == mnkElement and
      cls in node.attributes.getOrDefault("class", "").split(' '):
    found.add node.attributes.getOrDefault("href", "<none>")
  for child in node.children:
    hrefsOf(child, cls, found)

proc hrefsOf(node: MockNode; cls: string): seq[string] =
  hrefsOf(node, cls, result)

const LinkContentHash =
  "5f2c1d0e9b8a7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d"
  ## A served `traceContentHash`: what makes a row's URL carry its `c`.

suite "D10 — a mounted shared row links to the URL its row always had":

  test "the shared Call Trace and Event Log draw the projection's href on every row":
    ## Before the panes were shared, each live row was an `<a href>` whose URL
    ## `projectCalltrace` / `projectEventLog` built (§6.0a: `t`, `c`, `a`).
    ## The shared views cannot build a URL; they draw what `rowLinksFor` builds
    ## from each row's address. The claim: for every row, the mounted view's
    ## `href` IS the projection's — so the scheme did not move, and a link
    ## copied from the live page is the link the page always gave.
    ##
    ## The rows are chosen so the anchors are not all alike: nested and sibling
    ## calls (`call:0`, `call:0.0`, `call:0.0.0`, `call:0.0.1`, `call:0.1`), a
    ## log, a storage write and a revert, and — the CONTROL — an event with no
    ## position, which the projection leaves out and the view must not link.
    createRoot proc(dispose: proc()) =
      let s = openSession()
      s.store.updateDebuggerPosition(41'u64, file = "src/shield.nr", line = 4)
      s.store.setSessionMode(completedReplay)
      s.calltrace.setViewport(Viewport(rows: 16, cols: 9))
      s.store.updateCalltraceSection(@[
        makeCallLine("main", 0, 1'u64, file = "src/main.nr", line = 12),
        makeCallLine("iterate_asteroids", 1, 6'u64, file = "src/shield.nr", line = 1),
        makeCallLine("calculate_damage", 2, 41'u64, file = "src/shield.nr", line = 4),
        makeCallLine("calculate_damage", 2, 52'u64, file = "src/shield.nr", line = 4),
        makeCallLine("report", 1, 77'u64, file = "src/main.nr", line = 30),
      ], startIndex = 0'i64, totalCount = 5'u64)
      var noPosition = writeRow(3, "Output", "", 0, "rung 3", 0'u64)
      noPosition.noPosition = true
      s.store.applyEventLogRows(@[
        writeRow(0, "Call", "src/shield.nr", 1, "initial_shield=10000", 6'u64),
        writeRow(1, "Event", "src/shield.nr", 3, "Damage(100)", 30'u64),
        writeRow(2, "Write", "src/shield.nr", 5, "10000 → 9900", 31'u64),
        noPosition,
        writeRow(4, "Revert", "src/main.nr", 35, "constraint not satisfied", 1299'u64),
      ], 0, recordsTotal = 5)
      drainPlatformCallbacks()

      let links = s.rowLinksFor(LinkContentHash)
      let r = MockRenderer()
      let calltrace = renderCalltracePanel[MockRenderer, MockNode](
        r, s.calltrace, links)
      let eventLog = renderEventLogPanel[MockRenderer, MockNode](
        r, s.eventLog, links)
      drainPlatformCallbacks()

      # ── the call trace ───────────────────────────────────────────────────
      let frames = projectCalltrace(s.calltrace, LinkContentHash,
                                    gate = LiveFrameGate()).frames
      let callHrefs = calltrace.hrefsOf("call-text")
      check frames.len == 5
      check callHrefs.len == frames.len
      var anchors: seq[string]
      for i in 0 ..< min(frames.len, callHrefs.len):
        check frames[i].href.len > 0
        check callHrefs[i] == frames[i].href
        anchors.add frames[i].anchor
      check anchors == @["call:0", "call:0.0", "call:0.0.0", "call:0.0.1",
                         "call:0.1"]
      # The URL carries the content witness and the frame's coordinate, by the
      # one emitter (`positionQuery`), not a spelling of this test's.
      if callHrefs.len == 5:
        check callHrefs[3] == positionQuery(LinkContentHash, 52, "call:0.0.1")

      # ── the event log ────────────────────────────────────────────────────
      let rows = projectEventLog(s.eventLog, LinkContentHash).rows
      let eventHrefs = eventLog.hrefsOf("eventLog-row-link")
      check rows.len == 4          # the no-position event is not a row there
      check eventHrefs.len == 5    # ... and is still drawn by the shared view
      if eventHrefs.len == 5 and rows.len == 4:
        check eventHrefs[0] == rows[0].href
        check eventHrefs[1] == rows[1].href
        check eventHrefs[2] == rows[2].href
        check eventHrefs[3] == "<none>"   # CONTROL: nowhere to go, no link
        check eventHrefs[4] == rows[3].href
        check rows[1].anchor == "log:0"
        check rows[2].anchor.startsWith("sw:")
        check rows[3].anchor == "revert"
        # A call event names no frame of its own (the call trace does), so it
        # links by its coordinate alone.
        check rows[0].anchor == ""
        check eventHrefs[0] == positionQuery(LinkContentHash, 6, "")

      s.close()
      dispose()


# ---------------------------------------------------------------------------
# The opening watch: what the page may say about a session that is not live
# ---------------------------------------------------------------------------
#
# WHY A SCRIPTED WORKER, and what it is not. The four cases below need the
# replay engine to answer the handshake in particular ways — refuse a container,
# or stay silent on `launch` for longer than the page waits. The real engine is
# a wasm Web Worker; this suite runs on the C backend with no worker at all, and
# the pinned engine can only be made to stay silent by a recording far too large
# to ship as a fixture (the 673,363-step EVM recording took more than 902 s).
#
# So the WORKER is scripted and everything above it is the shipping code: the
# SDK's own `WorkerBackend` and `DebuggerSession` (through
# `session_project.openLiveSession` / `launchLive`), and `session_watch`, fed
# exactly as `hydrate.nim` feeds it — each raw payload is shown to the watch
# BEFORE `WorkerBackend.deliver`, each outbound one as it is posted.
#
# The refusal script is not invented. `PinnedEngineLaunchRefusal` and
# `PinnedEngineNoTraceOpen` are the payloads the PINNED engine (wasm sha256
# `d696b18d…`, client/hydrate/engine-pin.txt) posted, verbatim, when it was
# driven in the SDK's handshake order over the real worker with a `meta.dat` 6
# container (measured 2026-11-26 through codetracer's
# `wasm-testing/node-host/worker_host.mjs`). The double `launch` answer — success,
# then a failure carrying the same `request_seq` — is the engine's behaviour, and
# the reason the SDK goes `dspReady` on a container it could not open.

const
  PinnedEngineMetaDat6Reason =
    "handle_message_browser failed: CTFS from_bytes failed for \"trace/trace.ct\": " &
    "meta.dat is malformed: meta.dat: version 6 is not readable: this reader reads " &
    "version 7 only. Version 5 and below carry a path list after recorder_id that " &
    "version 7 does not, and version 6 predates the event kinds 14-23, so none of " &
    "them is read as version 7. Re-record the trace with a current recorder"
  PinnedEngineNoTraceOpen =
    "no trace is open: `threads` cannot be serviced — `configurationDone` and a " &
    "`launch` naming `traceFolder` \"trace\" both arrived, so the handshake is " &
    "COMPLETE and opening the trace from the virtual filesystem is what failed. " &
    "Check that the folder was written to the VFS before `launch`; the worker log " &
    "carries the setup error."

  FixedEngineMetaDat6Reason =
    "CTFS from_bytes failed for \"trace/trace.ct\": meta.dat is malformed: " &
    "meta.dat: version 6 is not readable: this reader reads version 7 only"
    ## The shape of the refusal from an engine carrying codetracer's
    ## handshake fix, which refuses a container the browser engine cannot
    ## open on the handshake itself: ONE answer to the request that
    ## completes the handshake, `success: false`.

type
  WorkerScript = enum
    wsRefusesMetaDat6   ## the pinned engine, over a `meta.dat` 6 container
    wsRefusesOnce       ## a fixed engine: `launch` answered ONCE, `success: false`
    wsNeverAnswersLaunch ## an engine still opening the trace when the page gives up

  ScriptedOpening = ref object
    backend: WorkerBackend
    service: BackendService
    session: Session
    watch: SessionWatch
    refusedAt: int        ## how many payloads had arrived when the watch refused
    delivered: int
    script: WorkerScript

proc response(requestSeq: int; command: string; success: bool;
              message = ""; seqNo = 0): string =
  $(%*{"seq": seqNo, "type": "response", "request_seq": requestSeq,
       "success": success, "command": command,
       "message": (if message.len == 0: newJNull() else: %message),
       "body": newJObject()})

proc feed(o: ScriptedOpening; raw: string) =
  ## `hydrate.nim`'s inbound hook, line for line: the watch first, then the
  ## transport.
  inc o.delivered
  if o.watch.noteInbound(raw) and o.refusedAt == 0:
    o.refusedAt = o.delivered
  o.backend.deliver(raw)

proc answer(o: ScriptedOpening; messageJson: string) =
  ## The scripted worker. Bootstrap control traffic is fed by the test itself.
  o.watch.noteOutbound(messageJson)
  let req = parseJson(messageJson)
  let rs = req["seq"].getInt
  let command = req["command"].getStr
  case command
  of "initialize":
    o.feed response(rs, command, true, seqNo = 1)
    o.feed $(%*{"seq": 2, "type": "event", "event": "initialized", "body": {}})
  of "configurationDone":
    o.feed response(rs, command, true, seqNo = 3)
  of "launch":
    case o.script
    of wsRefusesMetaDat6:
      o.feed response(rs, command, true, seqNo = 4)
      o.feed response(rs, command, false, PinnedEngineMetaDat6Reason)
    of wsRefusesOnce:
      o.feed response(rs, command, false, FixedEngineMetaDat6Reason, seqNo = 4)
    of wsNeverAnswersLaunch:
      discard
  else:
    case o.script
    of wsRefusesMetaDat6, wsRefusesOnce:
      o.feed response(rs, command, false,
                      PinnedEngineNoTraceOpen.replace("`threads`", "`" & command & "`"))
    of wsNeverAnswersLaunch:
      discard

proc openScripted(script: WorkerScript): ScriptedOpening =
  let o = ScriptedOpening(script: script)
  o.backend = newWorkerBackend(postProc = proc(messageJson: string) =
    o.answer(messageJson))
  o.backend.onControl(proc(message: JsonNode) = o.watch.noteControl(message))
  o.service = o.backend.toBackendService()
  o.session = openLiveSession(o.service, sourceIsPublished = false,
                              totalSteps = 1315, frameGate = LiveFrameGate(),
                              shownFiles = @[])
  # The worker's bootstrap, in the order the real one posts it.
  o.feed $(%*{"type": "wasm-loaded"})
  o.feed $(%*{"type": "trace-loaded", "files": [{"vfsPath": "trace/trace.ct"}]})
  o.feed "ready"
  o.session.launchLive(localFolderTrace("trace"))
  drainPlatformCallbacks()
  o

suite "the opening watch — what the page may say about a session that is not live":

  test "a container the pinned engine REFUSES is reported with the engine's reason":
    let o = openScripted(wsRefusesMetaDat6)
    # The defect, stated: the SDK is ready over a container the engine could
    # not open, because `launch`'s FIRST answer was success. Nothing that
    # reads the session alone can tell.
    check o.session.debugger.phase.val == dspReady
    # The watch saw the second answer, and it names the request and the reason.
    check o.watch.refusal.isSome
    check o.refusedAt > 0
    if o.watch.refusal.isSome:
      let r = o.watch.refusal.get
      check r.command == "launch"
      check r.message == PinnedEngineMetaDat6Reason
      check r.refusalKind == dseUnsupportedTraceKind
      let sentence = r.refusalSentence
      check "refused to open this trace container" in sentence
      check "meta.dat: version 6 is not readable" in sentence
      check "downloaded and opened in CodeTracer" in sentence
    check o.watch.stage == osRefused
    # The deadline, should it still fire, says the same thing and not the
    # retired guess.
    let v = o.watch.deadlineVerdict("/replay-engine/", 45_000)
    check v.stage == osRefused
    check "version 6 is not readable" in v.sentence
    check "rejected the container's format" notin v.sentence
    o.session.close()

  test "an engine that refuses ONCE, on the handshake, is reported the same way":
    # The engine the page will get once its pin carries codetracer's fix:
    # no success first, so the SDK fails the launch itself, and the watch
    # must still carry the reason and agree with the SDK's classification.
    let o = openScripted(wsRefusesOnce)
    check o.session.debugger.phase.val == dspFailed
    check o.session.debugger.failure.val == some(dseUnsupportedTraceKind)
    check o.watch.refusal.isSome
    check o.refusedAt > 0
    if o.watch.refusal.isSome:
      let r = o.watch.refusal.get
      check r.command == "launch"
      check r.refusalKind == o.session.debugger.failure.val.get
      check "meta.dat: version 6 is not readable" in r.refusalSentence
    check o.watch.stage == osRefused
    o.session.close()

  test "the first request's refusal is a refusal too, and a pane's is not":
    # Start from a watch that missed the launch answer (an engine that answers
    # `launch` once, with success, and refuses only later).
    var w = SessionWatch(wasmLoaded: true, traceLoaded: true, workerReady: true)
    for (sq, cmd) in [(1, "initialize"), (2, "configurationDone"), (3, "launch"),
                      (4, "threads"), (5, "ct/load-locals")]:
      w.noteOutbound($(%*{"seq": sq, "type": "request", "command": cmd,
                          "arguments": {}}))
    for (sq, cmd) in [(1, "initialize"), (2, "configurationDone"), (3, "launch")]:
      check not w.noteResponse(parseJson(response(sq, cmd, true)))
    check w.stage == osPositioning
    # A panel's own request failing is that pane's business.
    check not w.noteResponse(parseJson(response(5, "ct/load-locals", false, "x")))
    check w.refusal.isNone
    # `threads` failing is the engine saying no trace is open.
    check w.noteResponse(parseJson(response(4, "threads", false,
                                            PinnedEngineNoTraceOpen)))
    check w.refusal.get.command == "threads"
    check "no trace is open" in w.refusal.get.refusalSentence
    # First refusal wins.
    check not w.noteResponse(parseJson(response(3, "launch", false, "later")))
    check w.refusal.get.command == "threads"

  test "a launch the engine has not answered is STILL OPENING, never a rejected format":
    let o = openScripted(wsNeverAnswersLaunch)
    check o.session.debugger.phase.val == dspLaunching
    check o.watch.refusal.isNone
    check o.watch.stage == osOpeningTrace
    let v = o.watch.deadlineVerdict("/replay-engine/", 45_000, totalSteps = 673_363)
    check v.stage == osOpeningTrace
    check v.kind == dseCancelled
    check "still opening this trace" in v.sentence
    check "673,363 steps" in v.sentence
    check "after 45 s" in v.sentence
    check "downloaded and opened in CodeTracer" in v.sentence
    # The retired sentence, and the classification that went with it.
    check "rejected the container" notin v.sentence
    check "format" notin v.sentence
    check "would not open" notin v.sentence
    check "the the" notin v.sentence
    check v.kind != dseUnsupportedTraceKind
    # Settled as the page settles it, the session agrees with the sentence.
    o.session.debugger.failStart(v.kind, "no answer within 45000 ms")
    check o.session.debugger.phase.val == dspFailed
    check o.session.debugger.failure.val == some(dseCancelled)
    o.session.close()

  test "each stage before the trace is open gets its own sentence":
    var w: SessionWatch
    var v = w.deadlineVerdict("/replay-engine/", 45_000)
    check v.stage == osEngineNotLoaded
    check v.kind == classifyStartFailure(engineReached = false)
    check "never loaded from /replay-engine/" in v.sentence
    w.noteControl(%*{"type": "wasm-loaded"})
    v = w.deadlineVerdict("/replay-engine/", 45_000)
    check v.stage == osDownloadingTrace
    check "not finished downloading" in v.sentence
    w.noteControl(%*{"type": "trace-loaded"})
    v = w.deadlineVerdict("/replay-engine/", 45_000)
    check v.stage == osStartingEngine
    w.noteControl(%*{"type": "worker-status", "status": "ready"})
    w.noteOutbound($(%*{"seq": 1, "type": "request", "command": "initialize",
                        "arguments": {}}))
    v = w.deadlineVerdict("/replay-engine/", 45_000)
    check v.stage == osHandshaking
    check "opening requests" in v.sentence
    check "rejected the container's format" notin v.sentence


# ---------------------------------------------------------------------------
# A click on a live-drawn step control is never dropped
# ---------------------------------------------------------------------------
#
# A step control that looks live must not drop the click while the last move
# is still arriving. The first test is the
# INSTRUMENT: it shows the SDK itself discarding a step the controls say is
# allowed, in the order the engine's answers were measured arriving (the stop
# applied, the `next` response not yet). Without it the gate's tests would be
# about a hazard nobody had shown exists. The rest pin `step_gate`, which is
# what `hydrate.invoke` consults.

proc sent(mock: MockBackendService; command: string): int =
  for c in mock.receivedCommands:
    if c.command == command: inc result

proc stepRequest(sq: int; command = "next"): string =
  $(%*{"seq": sq, "type": "request", "command": command,
       "arguments": {"threadId": 1}})

proc stepResponse(requestSeq: int; command = "next"): string =
  $(%*{"seq": 900 + requestSeq, "type": "response", "request_seq": requestSeq,
       "success": true, "command": command, "body": {}})

suite "a step control drawn live acts when clicked":
  test "INSTRUMENT: the SDK drops a step while the last one's response is pending, though its controls offer it":
    let (s, mock) = openSessionWith()
    check s.controls.canStepForward.val
    mock.deferResponses = true
    mock.clearReceivedCommands()
    s.controls.invokeToolbarStep("next")
    check mock.sent("next") == 1
    # The stop is applied before the step's own response arrives — the order
    # measured on the demo session under JOURNEY_MESSAGE_GAP_MS=30.
    let at = s.store.debugger.val
    s.store.debugger.val = DebuggerState(rrTicks: at.rrTicks + 3,
      location: at.location, status: dsIdle, threadId: at.threadId)
    check s.controls.canStepForward.val          # the toolbar would be live
    s.controls.invokeToolbarStep("next")
    check mock.sent("next") == 1                  # ... and the click is gone
    mock.settleAllDeferred(%*{})
    s.controls.invokeToolbarStep("next")
    check mock.sent("next") == 2                  # the same click, a moment later
    s.close()

  test "the gate recognises every command the SDK can step with":
    var sdk: HashSet[string]
    for d in StepDirection: sdk.incl stepDirectionToDapCommand(d)
    check sdk == StepCommands.toHashSet

  test "a click while a step is on the wire is held, and released by that step's response":
    var g: StepGate
    check g.offer(daStepForward, vmAccepts = true).now
    g.noteRequest(stepRequest(12))
    check g.stepInFlight
    # The VM says yes — this is the moment the SDK would drop the click.
    let held = g.offer(daStepForward, vmAccepts = true)
    check not held.now
    check g.hasQueued
    check not g.take(proc(a: DebugAction): bool = true).found
    # An event, and another request's response, do not retire the step.
    g.noteAnswer($(%*{"seq": 40, "type": "event", "event": "stopped",
                      "body": {"reason": "step", "threadId": 1}}))
    g.noteAnswer(stepResponse(13, "stackTrace"))
    check g.stepInFlight
    g.noteAnswer(stepResponse(12))
    check not g.stepInFlight
    let t = g.take(proc(a: DebugAction): bool = true)
    check t.found and t.action == daStepForward
    check not g.hasQueued

  test "a click the VM refuses is held until the VM can take it":
    var g: StepGate
    check not g.offer(daStepBackward, vmAccepts = false).now
    var accepts = false
    check not g.take(proc(a: DebugAction): bool = accepts).found
    accepts = true
    check g.take(proc(a: DebugAction): bool = accepts).found

  test "held clicks keep the order they were made in":
    var g: StepGate
    g.noteRequest(stepRequest(5, "stepIn"))
    discard g.offer(daStepForward, vmAccepts = true)
    discard g.offer(daStepBackward, vmAccepts = true)
    g.noteAnswer(stepResponse(5, "stepIn"))
    check g.take(proc(a: DebugAction): bool = true).action == daStepForward
    # The second waits for the first's own move, which the page posts.
    g.noteRequest(stepRequest(6))
    check not g.take(proc(a: DebugAction): bool = true).found
    g.noteAnswer(stepResponse(6))
    check g.take(proc(a: DebugAction): bool = true).action == daStepBackward

  test "a held click expires, and a stopped session forgets what it held":
    var g: StepGate
    let held = g.offer(daContinue, vmAccepts = false)
    check not g.expire(held.heldId)
    check not g.hasQueued
    g.noteRequest(stepRequest(7))
    discard g.offer(daStepForward, vmAccepts = true)
    g.clear()
    check not g.hasQueued and not g.stepInFlight

  test "a held click does not lapse while the step before it is still arriving":
    # Measured under JOURNEY_MESSAGE_GAP_MS=600: a `next` answered ~20 s after
    # its stop was painted, behind 32 output events. The click made at the stop
    # must survive every `HeldClickMs` that passes while that step is unanswered.
    var g: StepGate
    g.noteRequest(stepRequest(17))
    let held = g.offer(daStepForward, vmAccepts = true)
    check not held.now
    check g.expire(held.heldId)          # 10 s: still in flight, ask again
    check g.expire(held.heldId)          # 20 s: still in flight
    check g.hasQueued
    g.noteAnswer(stepResponse(17))
    let t = g.take(proc(a: DebugAction): bool = true)
    check t.found and t.action == daStepForward
    check not g.expire(held.heldId)      # a released click has nothing to lapse

  test "requests that are not steps are not waited for":
    var g: StepGate
    g.noteRequest($(%*{"seq": 3, "type": "request", "command": "stackTrace",
                       "arguments": {}}))
    g.noteRequest("not json")
    check not g.stepInFlight
    check g.offer(daStepForward, vmAccepts = true).now

  test "a response's request_seq is read off its text, never by building a JSON tree":
    check requestSeqOf(stepResponse(12)) == 12
    check requestSeqOf("""{"seq":4,"type":"response","request_seq" : 731,"body":{}}""") == 731
    check requestSeqOf($(%*{"seq": 40, "type": "event", "event": "stopped",
                             "body": {"reason": "step"}})) == -1
    check requestSeqOf("""{"request_seq":"x"}""") == -1
    check requestSeqOf("") == -1

proc gateOver(classes: openArray[string], withheld: openArray[string]): LiveFrameGate =
  ## A gate over synthetic step classes, judged as `reader.gateTraceView` judges
  ## a transaction that executed classes: a listed class is withheld.
  let w = @withheld
  liveFrameGateFor(classes, proc(cls: string): bool = cls.len > 0 and cls notin w)

suite "the live source pane reads the served class decision":

  proc gatedSourceSession(gate: LiveFrameGate; ticks: uint64; line: int;
                          file = "src/shield.nr"; flowFile = ""):
      tuple[s: LiveSession, mock: MockBackendService, island: string,
            text: string, position: JsonNode] =
    ## A source-level session stopped at `ticks` on `src/shield.nr:line`, the
    ## captured flow window for that file delivered as the engine delivers it,
    ## and an island that carries the source AND an instruction listing (as the
    ## export publishes beside source for a recording whose steps it cannot all
    ## place). `src/shield.nr` stands for a library file two classes share: the
    ## file is published, and whether a stop in it may be shown is the step's.
    let capture = capturedWindow()
    var text = ""
    for l in capture{"sourceLines"}: text.add l.getStr("") & "\n"
    var pane: EditorPane
    pane.availability = SourceAvailabilityView.srcSourceLevel
    pane.documents = @[newSourceDocument("src/shield.nr", "noir", text)]
    var listing = SourceDocument(path: ListingPath, language: "avm")
    for n in 0 ..< 200:
      listing.lines.add SourceLine(number: n, text: "pc " & $n, executed: true)
    pane.documents.add listing
    let island = encodeSourceIsland(pane)
    let mock = newMockBackendService(autoRespond = true)
    let s = openLiveSession(mock.toBackendService(), sourceIsPublished = true,
                            totalSteps = 200, frameGate = gate,
                            shownFiles = islandSourcePaths(island))
    s.launchLive(localFolderTrace("trace"))
    s.store.setSourceAvailability(savVerified)
    s.store.setSessionMode(completedReplay)
    s.store.updateDebuggerPosition(ticks, file = file, line = line)
    var position = capture{"position"}.copy
    position["rrTicks"] = %int(ticks)
    position["line"] = %line
    # The engine names the flow window's file the way it names the stop's.
    position["path"] = %(if flowFile.len > 0: flowFile else: file)
    mock.emitEvent(%*{"kind": "ct/updated-flow",
      "data": {"location": position, "viewUpdates": [capture{"viewUpdate"}]}})
    (s, mock, island, text, position)

  proc marked(p: EditorPane; path: string): seq[int] =
    for d in p.documents:
      if d.path == path:
        for l in d.lines:
          if l.current: result.add l.number

  # Steps 0..120 ran in class A, 121 onward in class B, which is withheld.
  var classes: seq[string]
  for i in 0 ..< 200: classes.add (if i < 121: "A" else: "B")

  test "a stop at a withheld step in a published file marks nothing in it":
    createRoot proc(dispose: proc()) =
      let gate = gateOver(classes, ["B"])
      let (s, _, island, _, _) = gatedSourceSession(gate, 125'u64, 4)
      check s.flow.layoutWindow.val.steps.len > 0     # the engine sent values
      let v = projectReplayPanes(s, servedFrame(125, 200), island)
      check marked(v.editor, "src/shield.nr").len == 0
      check paneLabels(v.editor, "src/shield.nr").len == 0
      check v.editor.currentLine != 4
      # The listing stands in, at the step's own row.
      check v.editor.activeIndex >= 0 and v.editor.activeIndex < v.editor.documents.len
      if v.editor.activeIndex >= 0 and v.editor.activeIndex < v.editor.documents.len:
        check v.editor.documents[v.editor.activeIndex].path == ListingPath
      check marked(v.editor, ListingPath) == @[125]
      dispose()

  test "CONTROL: a stop at a shown step in the same file is marked as before":
    createRoot proc(dispose: proc()) =
      let gate = gateOver(classes, ["B"])
      let (s, _, island, _, _) = gatedSourceSession(gate, 121'u64 - 1, 4)
      let v = projectReplayPanes(s, servedFrame(120, 200), island)
      check marked(v.editor, "src/shield.nr") == @[4]
      check v.editor.currentLine == 4
      dispose()

  test "a page whose decision cannot be read marks nothing either":
    createRoot proc(dispose: proc()) =
      let (s, _, island, _, _) = gatedSourceSession(islandFrameGate(""), 50'u64, 4)
      let v = projectReplayPanes(s, servedFrame(50, 200), island)
      check marked(v.editor, "src/shield.nr").len == 0
      check paneLabels(v.editor, "src/shield.nr").len == 0
      check v.editor.currentLine != 4
      dispose()

  test "the address a withheld stop publishes names no file":
    createRoot proc(dispose: proc()) =
      let gate = gateOver(classes, ["B"])
      let (s, _, _, _, _) = gatedSourceSession(gate, 125'u64, 4)
      let q = s.stopQuery(LinkContentHash, 125'u64, "src/shield.nr", 4)
      check "src:" notin q and "shield.nr" notin q
      check q == positionQuery(LinkContentHash, 125, "")
      dispose()

  test "CONTROL: a shown stop's address carries its source anchor as before":
    createRoot proc(dispose: proc()) =
      let gate = gateOver(classes, ["B"])
      let (s, _, _, _, _) = gatedSourceSession(gate, 120'u64, 4)
      check s.stopQuery(LinkContentHash, 120'u64, "src/shield.nr", 4) ==
        positionQuery(LinkContentHash, 120, "src:src/shield.nr:4")
      dispose()

  test "a shown tick with a file the page does not publish names no file":
    # The tick and the file reach the page by different replies, so a tick that
    # is shown can arrive with a file from another stop: the file must be one
    # the island publishes as well.
    createRoot proc(dispose: proc()) =
      let gate = gateOver(classes, ["B"])
      let (s, _, _, _, _) = gatedSourceSession(gate, 120'u64, 4)
      # Every Noir contract has `src/main.nr`, so a withheld class's file can end
      # in a published path: a suffix match would name it. Only the published
      # path itself, after stripping one leading `./`, is a match.
      for file in ["src/withheld.nr", "/aztec/0x0a807e4e.avm", ListingPath, "",
                   "/home/dev/withheld_contract/src/shield.nr",
                   "lib/src/shield.nr", "shield.nr", "SRC/shield.nr",
                   "src/shield.nr/", "src%2Fshield.nr", "././src/shield.nr"]:
        let q = s.stopQuery(LinkContentHash, 120'u64, file, 4)
        check "src:" notin q
        check q == positionQuery(LinkContentHash, 120, "")
      dispose()

  test "another package's file of the same name paints nothing":
    # Every Noir package has `src/main.nr`. A stop whose engine file is ANOTHER
    # package's copy of the published `src/shield.nr` — at a shown tick, or a
    # stale one — must not mark a line, overlay values or name the file.
    createRoot proc(dispose: proc()) =
      let gate = gateOver(classes, ["B"])
      for (ticks, file) in [(120'u64, "/home/dev/other_pkg/src/shield.nr"),
                            (60'u64, "lib/src/shield.nr")]:
        let (s, _, island, _, _) = gatedSourceSession(gate, ticks, 4, file)
        let v = projectReplayPanes(s, servedFrame(int(ticks), 200), island)
        check marked(v.editor, "src/shield.nr").len == 0
        check paneLabels(v.editor, "src/shield.nr").len == 0
        check v.editor.currentLine != 4
        check "src:" notin s.stopQuery(LinkContentHash, ticks, file, 4)
      dispose()

  test "a flow window for another package's file overlays nothing":
    createRoot proc(dispose: proc()) =
      let gate = gateOver(classes, ["B"])
      let (s, _, island, _, _) = gatedSourceSession(gate, 120'u64, 4,
        flowFile = "/home/dev/other_pkg/src/shield.nr")
      let v = projectReplayPanes(s, servedFrame(120, 200), island)
      check marked(v.editor, "src/shield.nr") == @[4]
      check paneLabels(v.editor, "src/shield.nr").len == 0
      dispose()

  test "CONTROL: the shown class's own file still paints, overlays and anchors":
    createRoot proc(dispose: proc()) =
      let gate = gateOver(classes, ["B"])
      let (s, _, island, _, _) = gatedSourceSession(gate, 120'u64, 4)
      let v = projectReplayPanes(s, servedFrame(120, 200), island)
      check marked(v.editor, "src/shield.nr") == @[4]
      check paneLabels(v.editor, "src/shield.nr").len > 0
      check s.stopQuery(LinkContentHash, 120'u64, "src/shield.nr", 4) ==
        positionQuery(LinkContentHash, 120, "src:src/shield.nr:4")
      dispose()

  test "a stop's anchor names the published document, never the engine's string":
    createRoot proc(dispose: proc()) =
      let gate = gateOver(classes, ["B"])
      let (s, _, _, _, _) = gatedSourceSession(gate, 120'u64, 4)
      let want = positionQuery(LinkContentHash, 120, "src:src/shield.nr:4")
      check s.stopQuery(LinkContentHash, 120'u64, "src/shield.nr", 4) == want
      check s.stopQuery(LinkContentHash, 120'u64, "./src/shield.nr", 4) == want
      dispose()

  test "an unreadable decision publishes no anchor either":
    createRoot proc(dispose: proc()) =
      let (s, _, _, _, _) = gatedSourceSession(islandFrameGate(""), 50'u64, 4)
      check "src:" notin s.stopQuery(LinkContentHash, 50'u64, "src/shield.nr", 4)
      dispose()

suite "a gated page draws its own panes and mounts none of the engine's":

  proc gatedSession(gate: LiveFrameGate): LiveSession =
    ## One session whose engine names a class the page withholds (`B::f`,
    ## opening at static step 4, so tick 5) beside one it shows (`main`).
    let mock = newMockBackendService(autoRespond = true)
    let s = openLiveSession(mock.toBackendService(), sourceIsPublished = true,
                            totalSteps = 8, frameGate = gate, shownFiles = @[])
    s.launchLive(localFolderTrace("trace"))
    s.calltrace.setViewport(Viewport(rows: 16, cols: 9))
    s.eventLog.setViewport(Viewport(rows: 50))
    s.store.updateCalltraceSection(@[
      makeCallLine("main", 0, 1'u64, file = "src/main.nr", line = 12),
      makeCallLine("B::f", 1, 5'u64, file = "src/b.nr", line = 3),
    ], startIndex = 0'i64, totalCount = 2'u64)
    s.store.applyEventLogRows(@[
      writeRow(0, "Call", "src/b.nr", 3, "secret=1", 5'u64)], 0, recordsTotal = 1)
    drainPlatformCallbacks()
    s

  proc gatedPanes(gate: LiveFrameGate): DebugSessionView =
    ## The live projection of `gatedSession`.
    projectReplayPanes(gatedSession(gate), servedFrame(1, 8),
                       sourceIsland("src/shield.nr", "noir", ShieldNr))

  proc builtViews(s: LiveSession): int =
    ## How many of the three shared views the mount path builds for `s`, asked
    ## of the builders directly: `hydrate.mountSharedPanes`' own early return is
    ## not in the way, so this is the builders' own refusal.
    let r = MockRenderer()
    let links = s.rowLinksFor("")
    let views = [
      calltraceViewBuilder[MockRenderer, MockNode](r, s, links),
      stateViewBuilder[MockRenderer, MockNode](r, s),
      eventLogViewBuilder[MockRenderer, MockNode](r, s, links)]
    for build in views:
      if build != nil and build() != nil: inc result

  test "the State and Event Log say they are hidden, and the call trace is gated":
    createRoot proc(dispose: proc()) =
      var classes = @["A", "A", "A", "A", "B", "B", "B", "B"]
      let gate = gateOver(classes, ["B"])
      check not mountsSharedPanes(gate)
      let v = gatedPanes(gate)
      check v.state.values.len == 0 and v.state.note == HiddenSharedPaneNote
      check v.eventLog.rows.len == 0 and v.eventLog.note == HiddenSharedPaneNote
      check v.calltrace.frames.len == 2
      if v.calltrace.frames.len == 2:
        check v.calltrace.frames[0].fn == "main"
        check v.calltrace.frames[0].module == "src/main.nr"
        check v.calltrace.frames[1].fn == "<internal call>"
        check v.calltrace.frames[1].module == "" and v.calltrace.frames[1].line == 0
      dispose()

  test "CONTROL: an ungated page keeps the engine's values, events and names":
    createRoot proc(dispose: proc()) =
      check mountsSharedPanes(LiveFrameGate())
      let v = gatedPanes(LiveFrameGate())
      check v.state.note != HiddenSharedPaneNote
      check v.eventLog.note != HiddenSharedPaneNote
      check v.eventLog.rows.len == 1
      check v.calltrace.frames.len == 2
      if v.calltrace.frames.len == 2:
        check v.calltrace.frames[1].fn == "B::f"
        check v.calltrace.frames[1].module == "src/b.nr"
      dispose()

  test "the mount path itself refuses a gated page, and mounts a shown one":
    createRoot proc(dispose: proc()) =
      let gate = gateOver(@["A", "A", "A", "A", "B", "B", "B", "B"], ["B"])
      check builtViews(gatedSession(gate)) == 0
      check builtViews(gatedSession(LiveFrameGate())) == 3
      # A gated page whose decision cannot be read is gated too.
      check builtViews(gatedSession(islandFrameGate(""))) == 0
      dispose()
