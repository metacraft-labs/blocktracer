## SDK-CONSUMER: the ONE projection from CodeTracer's ViewModels onto the pane
## types the debug route renders.
##
## ## Why this is here and not in `client/src`
##
## Everything under `client/src` compiles with isonim and nim-everywhere on the
## Nim path and nothing else — that is what `static_export.nim` is, and the
## property is load-bearing rather than incidental (`AGENTS.md` §1a: "Everything
## else compiles with no debugger on the Nim path at all — that is the layering,
## not a comment about it"). This module imports `codetracer_embed`, so it
## belongs on the other side of that line.
##
## `client/hydrate/` is that side: the tree compiled by `nim js` WITH the Embed
## SDK, producing the bundle the debug route defers. It reads `client/src` and
## `client/src` never reads it.
##
## ## Why it is not in the test that used to own it
##
## `tests/tdebugpanes.nim` carried this projection and said of it: "`project*`
## below is deliberately small and deliberately in a test. The shipping adapter
## is `WorkerBackendService` plus a hydration entry point … When the adapter
## lands it replaces these functions and nothing below them."
##
## The adapter has landed, so this is that replacement. The suite now imports
## these functions instead of defining its own, which changes what `just
## debug-panes` is evidence FOR: it used to prove that a projection resembling
## the shipping one rendered; it now drives the shipping one. A private copy in
## the test would have made that suite green about code nobody serves — the
## exact failure `ci/test/debug-panes-test.sh` checks for in the other
## direction, on the renderers.
##
## ## Facade only
##
## The single import from the CodeTracer side is `codetracer_embed`
## (CodeTracer-Embed-SDK.md §7). Nothing here reaches an internal module, and
## `ci/test/debug-panes-test.sh` re-checks that against this file's own imports.
##
## The live session is the SDK's own `DebuggerSession` (HSF-B1): this module
## projects its ViewModels and decodes nothing off the wire.

import std/[json, options, strutils]

import codetracer_embed

import ../src/debugger/deeplink_landing
import ../src/debugger/flow_view
import ../src/debugger/instruction_listing
import ../src/debugger/session_view
import ../src/debugger/source_island
export deeplink_landing
# `flow_view` is in this module's PUBLIC surface — `projectFlowWindow` returns
# its `FlowWindowInput` and `applyLiveFlow` takes its `EditorPane` — so a
# consumer that could call them but not name their types would have to reach
# past this facade to use it.
export flow_view

# ---------------------------------------------------------------------------
# One session: the SDK's `DebuggerSession`
# ---------------------------------------------------------------------------
#
# Headless-SDK-Front-Ends HSF-B1 (Shared-DOM-Front-Ends D8): the live session
# is the SDK's own. `DebuggerSession` performs the handshake, wakes the panel
# ViewModels once a trace is open, and its stop loader loads the locals on
# every stop; the ViewModels load their own call-trace sections, event-log
# pages and flow windows from the viewports this page measures. Nothing here
# decorates the backend or decodes the wire any more: the four decorators
# (`live_locals`, `live_navigation`, `live_origin`, `live_flow`) and their
# private decoders went when the SDK started doing what they did — the store
# applies its own call-trace answers, the stop loader its locals, `FlowVM`
# keeps the window the layout reads, `OriginChainVM` applies its own chains,
# and the worker transport delivers events in the envelope the SDK reads.

type
  LiveSession* = ref object
    ## One live debugging session of this page.
    ##
    ## A `ref`: the panel ViewModels exist only once the trace is open
    ## (`DebuggerSession`'s `dspReady`), and the origin-chain ViewModel is
    ## built then, so every holder of the session must see the same object.
    debugger*: DebuggerSession
    originChain*: OriginChainVM
      ## Built once the session is ready; the State pane's "where did this
      ## value come from" control. Driven by the visitor, so it costs nothing
      ## on a session where nobody asks.
    sourcePublished*: bool
      ## Whether the page published this recording's source (the source
      ## island's own declaration). The engine cannot know it.
    valuesWrittenAt*: string
      ## The stop identity a host wrote values for itself (`applyLocals`), or
      ## "" — values the stop loader did not fetch but which are this
      ## position's all the same.
    shownFiles*: seq[string]
      ## The source files the page publishes (`source_island.islandSourcePaths`),
      ## which are files of classes it shows. A stop is named in the address only
      ## in one of them (`stopQuery`).
    frameGate*: LiveFrameGate
      ## Which call-trace rows may show their name, file and line: the page's own
      ## source-display decision (`source_island.islandFrameGate`). The engine
      ## reads its frames from the container and cannot know it.
    localsTimedOut*: string
      ## The stop identity (`stopIdentityOf`) whose locals the page gave up
      ## waiting for (`LocalsDeadlineMs`), or "". §8 forbids an indeterminate
      ## wait, and the stop loader keeps no clock: the page owns the deadline.

const
  NoSourceOriginNote* =
    "This recording carries no source, so a value cannot be traced to its " &
    "origin: the origin is read from the line that assigned the value, and " &
    "the code that ran did not publish the source it was built from."
    ## The §14 sentence for a recording that cannot support the capability.

  ReadingNote* = "Reading the values at this position…"
    ## What the State pane says between a move and its answer.
  NoValuesNote* = "The engine reports no values at this position."
    ## A true empty frame.
  RefusedNote* = "The replay engine did not answer with values here."
  TimedOutNote* = "The replay engine did not answer with values for this " &
    "position."
  LocalsDeadlineMs* = 8000
    ## How long a position may wait for its values before the pane says it did
    ## not get them — generous, because a cold engine on a slow link is a
    ## legitimate wait, not a failure.

proc store*(s: LiveSession): ReplayDataStore = s.debugger.store
proc ready*(s: LiveSession): bool = s.debugger.isReady
  ## Whether the trace is open and the panel ViewModels exist.
proc editor*(s: LiveSession): EditorVM = s.debugger.session.editorVM
proc calltrace*(s: LiveSession): CalltraceVM = s.debugger.session.calltraceVM
proc state*(s: LiveSession): StateVM = s.debugger.session.stateVM
proc eventLog*(s: LiveSession): EventLogVM = s.debugger.session.eventLogVM
proc controls*(s: LiveSession): DebugControlsVM =
  s.debugger.session.debugControlsVM
proc flow*(s: LiveSession): FlowVM = s.debugger.session.flowVM
proc arrived*(s: LiveSession): bool = s.store.positionReported.val
  ## Whether the engine has stated a position — tick 0 included. The store's
  ## fact (`ReplayDataStore.positionReported`), not inferred from the step.

proc openLiveSession*(backend: BackendService; sourceIsPublished: bool;
                      totalSteps: int; frameGate: LiveFrameGate;
                      shownFiles: seq[string]): LiveSession =
  ## A session over `backend`, not yet launched (`launchLive` opens the
  ## trace). The backend is a parameter so that the browser's worker and
  ## `tests/tdebugpanes.nim`'s `MockBackendService` run the same code.
  ##
  ## Two facts this page knows and the engine does not are written into the
  ## store here, before anything is asked: the session is a completed replay
  ## (a published container has no recording head, so stepping backward must
  ## be offered), and whether the source was published (§14: without it the
  ## editor renders instruction-level stepping, not an empty pane).
  let session = newDebuggerSession(backend)
  session.store.setSessionMode(completedReplay)
  session.store.setSourceAvailability(
    if sourceIsPublished: savVerified else: savUnverified)
  # THE FLOW WINDOW ONLY WHERE THE PAGE DRAWS IT. The engine answers
  # `ct/load-flow` with every step of the call the debugger is in, and the
  # request has no bound to give it: on a recording whose one call holds
  # 21,014 steps, each step of the session cost an 85 MB answer, which
  # `project` then dropped because a listing has no line to put a value beside.
  # The loader is made here, before the launch, because the session's own
  # would send the first request the moment the trace is open.
  session.stops = createStopLoader(session.app.session,
    if inlineValuesLoaded(sourceIsPublished, totalSteps): DefaultStopPanes
    else: DefaultStopPanes - {spFlow})
  LiveSession(debugger: session, sourcePublished: sourceIsPublished,
              frameGate: frameGate, shownFiles: shownFiles)

proc whenReady(s: LiveSession) =
  ## The panel ViewModels exist from here on.
  if s.originChain.isNil:
    s.originChain = createOriginChainVM(s.store)

proc launchLive*(s: LiveSession; trace: TraceSource) =
  ## Open `trace` through the SDK's own handshake (`DebuggerSession.launch`).
  ## On a synchronous transport the session is ready when this returns; on
  ## the worker it becomes ready when the answers arrive, and `phase` says so.
  s.debugger.launch(trace, clientId = "blocktracer")
  if s.debugger.isReady:
    s.whenReady()

proc settleLaunch*(s: LiveSession) =
  ## Call when `phase` has moved to ready on an asynchronous transport.
  if s.debugger.isReady:
    s.whenReady()

proc applyPosition*(s: LiveSession; ticks: uint64; file: string; line: int) =
  ## Write a stop the engine reported into the store, through the SDK's one
  ## move decoder (`applyCompleteMove`): the position, `positionReported`, and
  ## the debugger back to idle so the step controls are live again.
  s.store.applyCompleteMove(%*{"location": {
    "path": file, "line": line, "rrTicks": ticks}})

proc stopShown*(s: LiveSession; ticks: uint64): bool =
  ## The page's source-display decision for the stop at `ticks`: whether the step
  ## it stands on ran in a class whose source may be shown (`live_frame_gate`,
  ## the same tick join as the call trace). The ONE place a stop is judged: the
  ## source pane, the flow overlay (`projectReplayPanes`) and the address the
  ## page publishes for the stop (`stopQuery`) all read it.
  s.frameGate.liveFrameShown(int(ticks))

func publishedPathOf*(published: openArray[string]; file: string): string =
  ## The published document `file` names, or `""`.
  ##
  ## AN EXACT MATCH, after one normalisation: a single leading `./` is stripped
  ## from either side. Nothing else is folded — not case, not a trailing slash,
  ## not URL-encoding, and above all not a path suffix. Every Noir contract has
  ## `src/main.nr`, so a withheld class's file (`/home/dev/withheld/src/main.nr`,
  ## `lib/src/main.nr`) ends in a published path, and a suffix match would name
  ## it. A file that matches two published documents is ambiguous and matches
  ## none.
  func norm(p: string): string =
    if p.startsWith("./"): p[2 .. ^1] else: p
  let want = norm(file)
  if want.len == 0: return ""
  for p in published:
    if norm(p) == want:
      if result.len > 0 and result != p: return ""
      result = p

proc stopDocument*(s: LiveSession; ticks: uint64; file: string): string =
  ## The document a stop at `ticks` naming `file` may be shown in, or `""`: the
  ## ONE answer the source pane, the flow overlay and the stop's address all read,
  ## so they cannot disagree about which file the session is in.
  ##
  ## `""` when `stopShown` withholds the stop. On a gated page, otherwise, the
  ## published document `publishedPathOf` matches EXACTLY, never by suffix: every
  ## Noir package has `src/main.nr`, so another package's copy must not land on
  ## the shown one's. The page publishes each file under the path the recorder
  ## recorded, which is the path the engine reports, so the exact match is the
  ## one that fires on a real session. An ungated page withholds nothing and
  ## takes the engine's file as it always has.
  if not s.stopShown(ticks): return ""
  if not s.frameGate.gated: return file
  publishedPathOf(s.shownFiles, file)

proc stopQuery*(s: LiveSession; contentHash: string; ticks: uint64;
                file: string; line: int): string =
  ## The §6.0a query for a stop: the tick and the content witness always, and a
  ## `src:` anchor only where `stopShown` admits the stop. A stop the page
  ## withholds is shared by its tick alone, so the address bar and every link
  ## copied from it name no withheld file.
  ##
  ## On a gated page the anchor also needs the file to BE a document the page
  ## publishes (`publishedPathOf` over `shownFiles`), and it then names that
  ## document's own path, never the engine's string: the tick and the file
  ## arrive in different replies, so a shown tick can come with another stop's
  ## file. An ungated page withholds nothing and names the engine's file as it
  ## always has.
  let path = s.stopDocument(ticks, file)
  let anchor =
    if path.len > 0 and line > 0:
      "src:" & path & ":" & $line
    else: ""
  positionQuery(contentHash, int(ticks), anchor)

proc close*(s: LiveSession) =
  ## Dispose the session and everything it owns.
  if not s.originChain.isNil:
    s.originChain.dispose()
  s.debugger.dispose()

func classifiedOriginOf*(summary: OriginSummary): string =
  ## The origin the State pane offers a control for: a summary that SAYS
  ## something — not a placeholder, not "unknown source", not zero
  ## confidence. A summary is present on essentially every local, so "has a
  ## summary" would put a control everywhere.
  if summary.isPlaceholder: return ""
  if summary.terminatorKind == tkwUnknownSource: return ""
  if summary.confidence <= 0.0: return ""
  summary.terminatorExpr

proc localsNote*(s: LiveSession; values: int): string =
  ## What the State pane says instead of values, or "" when it has this
  ## position's values. From the stop loader's own record of the current
  ## stop's load.
  if not s.ready or s.debugger.stops.isNil:
    return ReadingNote
  let stop = stopIdentityOf(s.store.debugger.val)
  if s.valuesWrittenAt.len > 0 and s.valuesWrittenAt == stop:
    return (if values == 0: NoValuesNote else: "")
  case s.debugger.stops.status[spLocals].val
  of plsApplied:
    if values == 0: NoValuesNote else: ""
  of plsFailed:
    RefusedNote
  of plsNone, plsInFlight, plsDropped:
    if s.localsTimedOut.len > 0 and s.localsTimedOut == stop: TimedOutNote
    else: ReadingNote

proc settlingPosition*(s: LiveSession): bool =
  ## Whether the current stop's values are still on their way — what the
  ## page waits a few frames for before painting, so a step does not flash
  ## "Reading…" for an answer that is about to land.
  s.ready and not s.debugger.stops.isNil and
    s.debugger.stops.status[spLocals].val == plsInFlight

proc noteLocalsDeadline*(s: LiveSession) =
  ## The page's deadline for the current stop's values has passed.
  if s.settlingPosition or
     (s.ready and s.debugger.stops.status[spLocals].val != plsApplied):
    s.localsTimedOut = stopIdentityOf(s.store.debugger.val)

# ---------------------------------------------------------------------------
# ViewModel state -> the pane types the renderers read
# ---------------------------------------------------------------------------

proc projectEditor*(vm: EditorVM; store: ReplayDataStore;
                    island: string; stopShown: bool;
                    stopFile: string): EditorPane =
  ## Position from the session, text from the published bundle, joined on the
  ## interned path — which is how a real session resolves a step to a line.
  ##
  ## The line comes from the STORE's debugger position, not from
  ## `EditorVM.cursorLine`: the second is the user's caret, which a shell moves
  ## on a click, and the pane's current-line marker has to mean "the step the
  ## session is on". They coincide in a real shell only because the shell sets
  ## the caret when a stop arrives.
  ##
  ## `island` is the inlined source bundle (`source_island.nim`) — the same
  ## bytes the static export rendered from. Passing it in rather than reaching
  ## for the DOM keeps this function callable from a test with no document.
  ##
  ## `stopShown` is the page's source-display decision for the step the session
  ## is stopped at (`live_frame_gate.liveFrameShown`, from `projectReplayPanes`).
  ## When it is false the engine's file and line are not used at all: a library
  ## file two classes share is published for the shown one, and a stop of the
  ## withheld one inside it must not mark a line there. The position is then
  ## treated as one no published document holds.
  let position = store.debugger.val.location
  case vm.sourceAvailability.val
  of savVerified:
    if island.len == 0:
      # Verified source, and no bundle to render it from. Not an error and not
      # an empty pane: it is `srcUnverified`'s sentence, which is the honest
      # one — the session can still step, and there is no code to show.
      result.availability = SourceAvailabilityView.srcUnverified
      result.reason = "The source bundle did not reach this page."
    else:
      # `stopFile` is the document `stopDocument` resolved, when the caller
      # resolved one; the engine's own string otherwise.
      let file = (if not stopShown: "" elif stopFile.len > 0: stopFile
                  else: position.file)
      let line = (if stopShown: position.line else: NoRow)
      result = decodeSourceIslandAt(island, file, line)
      result.availability = SourceAvailabilityView.srcSourceLevel
      result.currentLine = line
      # ── AND WHEN THE STEP RESOLVES TO NO PUBLISHED DOCUMENT ────────────────
      #
      # This branch had ONE answer for an unresolvable position — mark nothing —
      # and it was the right one while every source-level recording positioned
      # every step. `aztec-testnet-frames/0x0a807e4e…` does not: it runs 459
      # steps across two contracts at two fidelities, and at 373 of them the
      # engine reports `/aztec/<txHash>.avm`, a bytecode object no bundle
      # carries. `positionDocumentIndex` correctly found nothing,
      # `decodeSourceIsland` correctly cleared the mark, and the page then said
      # NOTHING: 224 rows of Noir on screen, no marked row, no position head and
      # no note, with the session at step 0 of 459. That is the state
      # `Source-Resolution.md` §7 names and forbids — "rather than silent".
      #
      # The second answer is the listing, which the export now publishes BESIDE
      # the source for exactly this class of recording
      # (`demo_session.withListingBesideSource`) and which the island therefore
      # carries as one more document. Row `n` IS tick `n`, so the join is the
      # identity: no conversion, and no second coordinate to disagree with the
      # position head.
      #
      # THE ORDER IS NOT NEGOTIABLE — source first, and the listing only where
      # source did not reach. Reversing it would put a program counter in front
      # of a reader at the 86 steps this recording has a Noir line for, which is
      # the fidelity ladder run backwards.
      #
      # `positionDocumentIndex` and NOT `result.currentLine == 0`: the line above
      # writes the engine's line back unconditionally, so the cleared mark is not
      # observable here. Asking the resolver the same question `decodeSourceIsland`
      # asked is what keeps this from being a second, weaker test of the same
      # thing — the failure `positionDocumentIndex`'s own header records having
      # been masked by exactly that kind of safe fallback.
      var paths: seq[string]
      for d in result.documents: paths.add d.path
      # `holdsListing` and not `hasListing`: the latter is
      # `instruction_listing.hasListing`, in scope here through this module's own
      # imports, and a local shadowing a proc it is not is a rename waiting to
      # resolve to the wrong thing.
      var holdsListing = false
      for docPath in paths:
        if docPath == ListingPath: holdsListing = true
      if holdsListing and (not stopShown or
                           positionDocumentIndex(paths, file) < 0):
        let tick = int(store.debugger.val.rrTicks)
        result = decodeSourceIslandAt(island, ListingPath, tick)
        # The island's availability is `sourceLevel` — this pane HAS resolved
        # source, four tabs away — and restating it here is what stops a
        # malformed island from demoting a session that is showing 32 Noir files
        # to one that claims none were published. Which rung the reader is on is
        # a question about the active document, and `renderSource` reads it there.
        result.availability = SourceAvailabilityView.srcSourceLevel
        result.currentLine = tick
  of savUnverified:
    # INSTRUCTION LEVEL, AND IT STEPS. This branch used to throw the served pane
    # away and return a bare reason, which was right while there was nothing to
    # keep: the pane had no rows. It has rows now — the recording's own program
    # counters, one per step — and they are already in the island, because the
    # island is a serialisation of whatever documents the export rendered and
    # does not care what kind of document they are.
    #
    # So the listing survives the first step instead of vanishing on it. What
    # moves is the MARK, and it moves the way it does at source level: the pane
    # is re-decoded at the engine's position on every stop, so exactly one row is
    # current and it is the row the session is standing on.
    #
    # THE POSITION IS THE TICK, NOT THE ENGINE'S FILE AND LINE. At this fidelity
    # `location.line` is a program counter and `location.file` names a bytecode
    # object, so joining on them would resolve a step against a coordinate the
    # listing is not indexed by — and a program counter repeats the moment the
    # execution loops, which is precisely when a reader most needs the mark to be
    # on the right row. `rrTicks` is the session's own coordinate: it is what a
    # share link anchors to and what `data-step` carries.
    #
    # The listing is numbered in that same coordinate — row `n` is tick `n`,
    # from zero — so the join is the identity and there is nothing to convert.
    # That is the reason for the numbering: any other and the position head,
    # which states the tick, would name a different row from the one highlighted
    # beside it on every hydrated page.
    if island.len == 0:
      result.availability = SourceAvailabilityView.srcUnverified
      result.reason = "No source bundle is published for the code that ran."
    else:
      result = decodeSourceIslandAt(island, ListingPath,
                                  int(store.debugger.val.rrTicks))
      # The island's own availability is `unverified` already; restated for the
      # same reason the branch above restates it, so a malformed island that
      # decoded to `srcAbsent` cannot make a live instruction-level session
      # claim that no contract code ran.
      result.availability = SourceAvailabilityView.srcUnverified
      if result.documents.len == 0:
        result.reason = "No source bundle is published for the code that ran."
  else:
    result.availability = SourceAvailabilityView.srcAbsent
    result.reason = "This execution ran no contract code."

proc copyLayoutWindow[D, S](dst: var D; src: S) =
  ## The SDK's `FlowLayoutWindow` into this page's vendored copy of the same
  ## module (`client/src/debugger/vendor/…/flow_layout.nim`, byte-identical at
  ## the pin, but a different Nim type because it is a different module).
  ## Field by field, so a field added upstream and not vendored fails the
  ## build rather than being dropped.
  dst.tabSize = src.tabSize
  dst.sourceLines = src.sourceLines
  dst.steps.setLen(0)
  for st in src.steps:
    var step: typeof(dst.steps[0])
    step.stepCount = st.stepCount
    step.line = st.line
    step.loopIndex = st.loopIndex
    step.iteration = st.iteration
    step.rrTicks = st.rrTicks
    step.exprOrder = st.exprOrder
    for v in st.beforeValues:
      var value: typeof(step.beforeValues[0])
      value.expression = v.expression
      value.text = v.text
      step.beforeValues.add value
    for v in st.afterValues:
      var value: typeof(step.afterValues[0])
      value.expression = v.expression
      value.text = v.text
      step.afterValues.add value
    dst.steps.add step
  dst.loops.setLen(0)
  for lp in src.loops:
    var loop: typeof(dst.loops[0])
    loop.base = lp.base
    loop.baseIteration = lp.baseIteration
    loop.internal = lp.internal
    loop.first = lp.first
    loop.last = lp.last
    loop.registeredLine = lp.registeredLine
    loop.stepCounts = lp.stepCounts
    loop.rrTicksForIterations = lp.rrTicksForIterations
    loop.iterationSteps = lp.iterationSteps
    dst.loops.add loop

proc projectFlowWindow*(vm: FlowVM; pane: EditorPane;
                        ticks: uint64): FlowWindowInput =
  ## The engine's window, joined to the page's source text.
  ##
  ## Two halves of one overlay that come from two places, which is
  ## `FlowLayoutWindow`'s own design ("who owns the source differs per
  ## consumer"): the engine sends the recorded values and knows nothing about
  ## what this page published, and the page holds the text and knows nothing
  ## about what ran. Only here are both present.
  ##
  ## ## The path is RESOLVED and not compared
  ##
  ## `location.path` is an absolute path on the recording machine —
  ## `/private/tmp/blocktracer-fixture-rec/noir_space_ship/src/main.nr` on the
  ## published fixture — while the pane's documents carry the path the trace
  ## interned, `src/main.nr`. A `==` between them is false for every real
  ## session, which would present as an overlay that silently never appears; and
  ## `flow_view.applyFlow` matches its input's path against the documents with
  ## `==`, so the resolution has to happen HERE and the resolved path has to be
  ## the one handed on.
  ##
  ## `source_island.positionDocumentIndex` is the resolver, and it is the same
  ## one `decodeSourceIsland` uses to decide which document the POSITION is in —
  ## longest matching suffix, resolved against the whole document list rather
  ## than one document at a time. Two different answers to "which file is the
  ## engine talking about" on one page would put the values in a different file
  ## from the current-line mark, which is a failure a reader could not see.
  ##
  ## An unresolvable path yields an input with an empty `path`, which
  ## `applyFlow` refuses — the honest reading of "no window has been loaded for
  ## any file this page is showing".
  if vm.isNil: return
  # A window that named no file resolves to NOTHING, explicitly. The suffix rule
  # is written for two spellings of one real path and says nothing useful about
  # the empty string; letting it decide would make "the engine did not say which
  # file" indistinguishable from "the engine said this one", and the values
  # would land on whichever document sorted first. That is the invented-overlay
  # failure with no wrong data in it at all.
  let enginePath = vm.windowPath.val
  if enginePath.len == 0: return
  var paths: seq[string]
  for doc in pane.documents: paths.add doc.path
  let index = positionDocumentIndex(paths, enginePath)
  if index < 0: return
  result.path = pane.documents[index].path
  for r in vm.windowReturns.val:
    result.returns.add FlowReturn(
      line: r.line,
      # A return recorded outside every real loop belongs to no pass and is
      # shown whatever the rail is set to; `flow_view.NoIteration` is that.
      iteration: (if r.loop > 0: r.iteration else: NoIteration),
      text: r.text)
  # THE SESSION'S TICK, NOT THE WINDOW'S. `locationTicks` decides which loop
  # pass the overlay shows and which pass the rail opens on, and that is a
  # question about where the DEBUGGER is — `flow_view` rule 2, and issue #593,
  # which was a counter that read pass 1 of 8 for as long as the session lasted.
  # The window's own `location.rrTicks` is the engine's answer to a different
  # question and, measured on every answer this build receives, is 0 (journey
  # 15) — so reading it would pin every session to pass 0.
  result.locationTicks = int(ticks)
  copyLayoutWindow(result.window, vm.layoutWindow.val)
  # The text, line for line, from the document the engine's path resolved to.
  # `SourceLine.text` and not the island's raw blob: the pane is what the
  # renderer draws, so placing an expression against anything else would let the
  # column a label is computed at and the line it is drawn on come from two
  # different strings.
  #
  # `sourceLines` is indexed from zero for line 1 (`FlowLayoutWindow.lineText`),
  # and an instruction listing's rows start at 0, so the offset is taken from
  # the document rather than assumed. A window whose first line is not 1 that
  # was indexed as though it were would place every label one row off — which
  # renders perfectly and is wrong everywhere.
  var lines: seq[string] = @[]
  for line in pane.documents[index].lines:
    while lines.len < max(0, line.number - 1): lines.add ""
    lines.add line.text
  result.window.sourceLines = lines

proc applyLiveFlow*(pane: var EditorPane; vm: FlowVM;
                    ticks: uint64): bool =
  ## Draw the engine's window on the pane, if the window is THIS position's.
  ##
  ## The return value is the whole contract: `true` means the overlay and the
  ## rail on this pane both came from `feed`, `false` means nothing was written
  ## and the caller still owns the rail. It is a `bool` and not a silent
  ## mutation because the alternative — calling `applyFlow` unconditionally —
  ## would CLEAR the rail on every position whose window has not landed yet
  ## (`applyFlow` clears before it decides), so a session would flicker the loop
  ## control off and on at every step.
  ##
  ## `ticks` is the SESSION's position and it is what the overlay is laid out
  ## for — see `projectFlowWindow`. It is not a staleness gate: `hasWindow`'s
  ## header records why the tick stopped being one and what refuses a window
  ## that belongs to another file.
  if vm.isNil or vm.layoutWindow.val.steps.len == 0: return false
  let input = projectFlowWindow(vm, pane, ticks)
  if input.path.len == 0: return false
  applyFlow(pane, input)
  true

proc projectCalltrace*(vm: CalltraceVM; contentHash = "";
                       gate: LiveFrameGate): CallTracePane =
  ## The frames, with the two things that make a row a jump target.
  ##
  ## `contentHash` is the artifact the page is opening — `traceContentHash`,
  ## from the served DOM. It is not decoration on the link: §6.0a requires `t`
  ## to travel with the content witness `c`, so a row link built without it
  ## would be one this product's own reader treats as unverifiable. The hash
  ## therefore reaches the projection rather than the renderer, because the
  ## renderer must not build URLs and the ViewModel does not know it.
  ##
  ## `gate` is the page's source-display decision: a row it does not admit keeps
  ## its depth and its tick and is drawn as the static pane draws a withheld
  ## class, with no debug-derived name, file or line (`gateLiveFrame`).
  result.costLabel = "ACIR"
  for line in vm.visibleLines.val:
    var fn = line.name
    var file = line.location.file
    var at = line.location.line
    gate.gateLiveFrame(int(line.rrTicks), fn, file, at)
    result.frames.add CallFrame(
      depth: line.depth,
      fn: fn,
      module: file,
      # The frame's own source line, from the same `Location` the path comes
      # from — so a live row's coordinate and its path can never describe two
      # different places. `0` when the recording has no line for the call,
      # which the renderer draws as nothing rather than as `:0`.
      line: at,
      cost: $line.rrTicks,
      costUnit: "ticks",
      # The time coordinate the frame starts at — what `data-step` carries into
      # the markup, and what a click on the row hands back to the engine.
      #
      # ── WHICH TICK IS "THE FRAME'S" (#234): MEASURED, AND STILL OPEN ────
      #
      # This value and the STATIC producer's `step` (`demo_session.nim`'s
      # `f{"step"}.getInt`, minted by `tools/chain/lib/calltrace_frames.mjs`)
      # fill the same field, are read by the same `hydrate.rowsOf`, and are
      # MINTED FROM DIFFERENT DEFINITIONS. Neither adjusts anything: this line
      # takes `line.rrTicks` verbatim, and the static side reads a counter it
      # increments once per `Step` event, at the moment it sees the `Call` --
      # the index of the callee's FIRST STEP.
      #
      # MEASURED with the engine `client/hydrate/engine-pin.txt` pins, over
      # `aztec-testnet-frames` 0x0a807e4e…: 47 frames in both, with the same
      # depths and names in the same order; 46 carry `rrTicks == step + 1`, and
      # the 47th is `<toplevel>`, which opens before any step and is 0 in both.
      # So the engine's tick is one AFTER the callee's first step. An earlier
      # reading of this comment ("the call site, one earlier") had the sign the
      # wrong way round. `live_frame_gate.liveFrameShown` joins on this
      # measurement, which holds for that engine build only: the build is
      # `live_frame_gate.OffsetMeasuredOnEngineWasm`, and the suite fails when
      # `client/hydrate/engine-pin.txt` names another, so it is re-measured.
      #
      # WHAT IS STILL OPEN is what `data-step` should MEAN, and it is
      # user-visible, because `href` below is `positionQuery(contentHash, step,
      # anchor)`: whoever decides is deciding where clicking a call-trace row
      # lands a visitor. Do NOT settle it by adding a `+1` or a `-1` to either
      # producer: that makes one silently adopt the other's convention with
      # neither written down. Decide it, then state it once in
      # `CallFrame.step`'s own doc comment and make both producers cite it.
      step: int(line.rrTicks),
      current: vm.selectedEntry.val == some(line.index))
  # The anchors first, because the href carries one. Both derived by the shared
  # functions, so a live session's `call:` paths are the static export's.
  withCallAnchors(result)
  for i in 0 ..< result.frames.len:
    result.frames[i].href = positionQuery(
      contentHash, result.frames[i].step, result.frames[i].anchor)

proc calltraceEntryOf*(s: LiveSession; anchor: string): Option[int64] =
  ## The live call-trace entry whose §6.0a call path is `anchor`, or `none`
  ## when the held rows do not include it. Only a lookup: it selects nothing,
  ## so a caller can ask whether a frame is held without the miss clearing the
  ## mark the way `selectCalltraceFrame` deliberately does.
  ##
  ## The anchor is resolved over the held rows by each row's logical address
  ## (`CalltraceVM.rowAddress`, codetracer Shared-DOM-Front-Ends D10), the
  ## same call path this page's row links are built from (`rowLinksFor`) and
  ## the static export numbers its rows by. See `selectCalltraceFrame` for why
  ## the paths come from `callPathsOf` over the held rows, once.
  let held = s.store.calltrace.lines.val
  let paths = callPathsOf(held)
  for row in 0 ..< held.len:
    var segs: seq[string]
    for seg in paths[row]: segs.add $seg
    if segs.len > 0 and "call:" & segs.join(".") == anchor:
      # The index is read off the held line rather than carried on the frame
      # because `CallFrame` has no entry index and must not grow one: it is the
      # live ViewModel's private numbering, and putting it on the shared pane
      # type would hand the static producer a field it can only fill with a lie.
      return some(held[row].index)
  none(int64)

proc selectCalltraceFrame*(s: LiveSession; anchor: string): bool =
  ## Make the frame `anchor` names the selected one, so the next projection
  ## marks THAT row and no other.
  ##
  ## ## Why this exists, when `projectCalltrace` above already renders a mark
  ##
  ## It renders `current: vm.selectedEntry.val == some(line.index)` — a
  ## SELECTION, not a coordinate comparison — and it has been right the whole
  ## time. Nothing ever wrote `selectedEntry`, so the comparison was against
  ## `none` on every row of every stop, and a hydrated session drew its frames
  ## with none of them marked. `session_view` records the measurement: "49
  ## frames drawn, none marked." The renderer was not the missing half; the
  ## write was.
  ##
  ## ## Why the anchor is what comes in, and an index is not
  ##
  ## The caller is a click on a row in the DOM, and what that row carries is
  ## `data-anchor`. It could carry a row ordinal instead, and that ordinal would
  ## be wrong twice over: the served page's rows are the static export's and the
  ## live pane's are the engine's, so an ordinal minted by one producer would be
  ## read by the other, and `CalltraceVM` indexes entries from
  ## `startLineIndex` — a windowed pane's first row is not entry zero. The
  ## anchor is a call PATH, both producers derive it from the same function, and
  ## it survives both.
  ##
  ## ## A miss CLEARS, and that is the same contract one layer down
  ##
  ## `false` when the anchor names no frame in the live pane: an event-log row,
  ## whose anchor is a `log:` or `sw:` and names no frame by construction; a
  ## flow segment, which carries none at all; or a served call-trace row the
  ## engine's window does not currently hold. In every one of those the reader
  ## has navigated by something that is not a frame, so the previous selection
  ## stops describing where they are — and a mark left behind would go on
  ## asserting a frame the reader has since navigated away from. It is retired
  ## rather than kept.
  ##
  ## The two layers differ here, and deliberately. `hydrate.markServedFrame`,
  ## which marks the SERVED rows for an incoming deep link, returns without
  ## touching a row on a miss — it must, because a link that names no frame
  ## (an ordinary visit, a `log:` anchor) has to leave the static producer's own
  ## mark alone rather than strip the page's answer and put nothing back. This
  ## layer clears, because here a miss is a GESTURE: the reader clicked
  ## something, and the honest report of "which frame did they choose" is
  ## `none`, not the frame they chose before.
  ##
  ## The caller keeps the seek it was going to do anyway, so a row still moves
  ## the session; it just cannot also claim to have selected a frame.
  ## ## The anchors are recomputed here rather than taken from `projectCalltrace`
  ##
  ## This used to call the full projection and match against its frames.
  ## `projectCalltrace` is a much larger function than it looks: it fills every
  ## pane field and builds a §6.0a URL per frame through `positionQuery`, so a
  ## click was minting forty-six deep links in order to throw all forty-six
  ## away. That is a per-click waste rather than a bundle one — measured, the
  ## bundle is the same size either way — and it is removed because a gesture on
  ## the 16 ms path should not build URLs nobody reads.
  ##
  ## An anchor is a function of the DEPTHS and nothing else — `callPath` reads
  ## no other field — so this builds the one column it needs and stamps it with
  ## the same shared `withCallAnchors` both producers use. The paths are
  ## therefore identical to the ones the pane renders, by construction rather
  ## than by coincidence, which is the property `withCallAnchors` exists to
  ## guarantee; if this derived them a second way, a click could disagree with
  ## the row it clicked.
  # THE ANCHOR IS RESOLVED OVER THE HELD ROWS, by each row's logical address
  # (`CalltraceVM.rowAddress`, codetracer Shared-DOM-Front-Ends D10) -- the
  # same call path this page's row links are built from (`rowLinksFor`) and
  # the static export numbers its rows by. It used to be re-derived here from
  # `visibleLines`' depths, which numbers paths from the first VISIBLE row: a
  # viewport window that does not start at the root (nine rows around step 59
  # on the deep capture) numbered every frame wrongly, so no link's anchor ever
  # matched and every landing fell back to the position's frame.
  #
  # The paths are computed ONCE over the held rows (`callPathsOf`, the function
  # `rowAddress` itself numbers by): `rowAddress(row)` recounts the prefix up
  # to its row on every call, so asking it row by row made this quadratic in
  # the rows held, on a proc the landing calls on every render until its frame
  # is found.
  let entry = s.calltraceEntryOf(anchor)
  if entry.isNone:
    s.calltrace.selectEntry(none(int64))
    return false
  # THE SDK'S SETTER, AND IT COSTS 140,588 BYTES OF BUNDLE — 8% — WHICH IS
  # ACCEPTED RATHER THAN UNNOTICED.
  #
  # Measured three ways on the same three pins, changing one call site at a
  # time: 1,746,191 bytes with this whole proc unreachable, 1,749,615 with it
  # reachable but writing `selectedEntry.val` directly, 1,890,203 through
  # `selectEntry`. The difference is not this proc — it is `CalltraceVM.
  # selectEntry`'s first branch, `collabCore.dispatchLocalViewOp(
  # vokSetCalltraceSelection, …)`, which pulls the whole local-view-op and
  # collaboration graph into a bundle that has no collaboration in it: this
  # product never constructs a `collabCore`, so that branch cannot be taken here
  # and every byte of it is dead at runtime.
  #
  # It is still called, because the alternative is writing a public Signal
  # behind its own setter's back. `selectEntry` is the API `CalltraceVM`
  # publishes for exactly this, and a consumer that assigns the field directly
  # silently opts out of whatever that setter is next taught to do — the
  # dead-code saving would be paid for with a seam that breaks without a
  # symptom. The 140 KB is also 0.8% of what this route already fetches, since
  # the same page pulls an 18 MB replay engine. If it ever matters, the fix
  # belongs in the SDK — a `selectEntry` whose collab branch is behind a
  # compile-time switch — and not in a local bypass here.
  s.calltrace.selectEntry(entry)
  true

proc selectLandingFrame*(s: LiveSession; anchor: string): bool =
  ## Seed the call-trace selection ON A LANDING, so the hydrated pane marks a
  ## frame without waiting for a gesture.
  ##
  ## ## The defect this closes, and why nothing caught it for so long
  ##
  ## `projectCalltrace` renders `current: vm.selectedEntry.val == some(...)`,
  ## and the only writer of `selectedEntry` is `selectCalltraceFrame`, which
  ## runs on a CLICK. On a plain landing nothing has clicked, so the comparison
  ## was against `none` for every row and a hydrated session drew its whole call
  ## trace with none of it marked. Measured on the deep capture: the SERVED page
  ## carries 47 rows with exactly one `ctrow … cur`, and one second later the
  ## hydrated pane carries 48 rows with none.
  ##
  ## That is `Page-Descriptions.md` §7.0 — "No state renders less than the
  ## pre-hydration page" — violated by hydration itself, which is the one
  ## direction that clause exists to forbid. It also silently undid
  ## `hydrate.markServedFrame`: a §6.0a link naming a frame marked the served
  ## row and then the first live render threw the mark away, so a link that had
  ## resolved correctly arrived at a pane asserting nothing.
  ##
  ## It hid because `renderSource` used to overflow the JavaScript stack on this
  ## capture's 4 MB document and unwound out of `renderPanes` BEFORE the
  ## call-trace pane was written — so the pane kept the STATIC export's markup,
  ## which DOES mark the current frame, and a journey reading it was reading the
  ## served page's answer through a dead hydration. Fixing the overflow turned a
  ## false green into a true red, which is the only reason there was anything to
  ## fix here.
  ##
  ## ## Which frame a landing selects, and why that is not a new rule
  ##
  ## §6.0a's own precedence, applied to the pane instead of to the coordinate.
  ## The frame the LINK named, when it named one this window holds; otherwise
  ## the frame the SESSION is stopped in. Both are answers the page already
  ## computes elsewhere — `resolveLanding` for the first, and
  ## `session_view.selectionDetail` for the second, in the same words: "frames
  ## are in call order and each carries the coordinate it STARTS at, so the
  ## frame containing the position is the last one that started at or before
  ## it."
  ##
  ## ## Once, on the landing — and the question this deliberately leaves open
  ##
  ## The caller gates this to the first live render that has frames, so a step
  ## afterwards does not re-derive the mark and overwrite a frame the visitor
  ## chose. That matters here rather than being a nicety: a row click is
  ## `selectCalltraceFrame` plus `ct/goto-ticks`, and re-deriving on the stop
  ## that click produces would send all six frames sharing one coordinate back
  ## to the innermost of them — which is precisely the collision
  ## `Click-Navigation.md` §2.2 says a coordinate cannot decide.
  ##
  ## What it leaves open is what a TOOLBAR step should do to the mark. §3.3 of
  ## that document says a row that is no longer current retires its mark, and
  ## §10.9 that "a stale mark is a claim about the current session made out of a
  ## previous one"; both are about a pane whose `current` means "where the
  ## session is", while `selectedEntry` means "which frame was chosen". The two
  ## coincide on a landing and can diverge after a step. Deciding that is a
  ## behavioural question with its own argument, and it is recorded in the
  ## journeys' ledger rather than settled by this proc.
  if anchor.len > 0 and s.selectCalltraceFrame(anchor):
    return true
  let lines = s.calltrace.visibleLines.val
  if lines.len == 0: return false
  # The session's own coordinate, the same field `projectCalltrace` renders the
  # rows' costs from and `projectState` adopts its locals against.
  let ticks = s.store.debugger.val.rrTicks
  var chosen = -1
  for k in 0 ..< lines.len:
    if lines[k].rrTicks <= ticks: chosen = k
  # A window whose first row already starts after the position: the entry frame
  # is the honest answer, and it is the one `startCoordinate` falls back to for
  # the same reason. Never `-1` — a landing that marks nothing is the defect
  # above, arriving again through the degenerate case.
  if chosen < 0: chosen = 0
  s.calltrace.selectEntry(some(lines[chosen].index))
  true

proc applyLocals*(s: LiveSession; variables: seq[Variable]) =
  ## Write values a host already has into the store, as the current
  ## position's (`store.updateLocals` is the SDK's bridge for that).
  s.store.updateLocals(variables)
  s.valuesWrittenAt = stopIdentityOf(s.store.debugger.val)

proc projectState*(s: LiveSession): StatePane =
  ## The values at the position the session is AT, or the reason there are
  ## none to show.
  ##
  ## `currentVariables` alone cannot answer the question the pane asks: it is
  ## a memo over `store.locals.locals`, which holds the previous position's
  ## values while this position's are in flight. `localsNote` reads the stop
  ## loader's record of the CURRENT stop's load, so a pane never shows another
  ## position's values as this one's.
  ##
  ## `note` is what `renderState` draws when there are no values, and it is
  ## produced for EVERY state that is not "this position's values are in the
  ## store". So a live session's State pane always has something in it, which
  ## is what makes `renderPanes`' latch replace the statically exported one —
  ## the served frame's values are never left standing as a fallback.
  let vm = s.state
  result.note = s.localsNote(vm.currentVariables.val.len)
  # WHY NO VALUE HERE CAN BE TRACED, when none can — said once, and said only
  # for the recording that cannot rather than for the value that happened not
  # to be. The origin classifier parses the right-hand side of a source
  # assignment, so a recording that published no source has nothing for it to
  # read; eight of the ten chain captures this explorer publishes are in that
  # state and will stay there, and the other two publish text for a partly
  # positioned recording. Stating it is the correct behaviour for those sessions,
  # and it is what the alternative — a row of controls that each answer
  # "unknown" — would have hidden.
  #
  # SET BEFORE `note`'s EARLY RETURN, AND THAT ORDER IS THE WHOLE FIX.
  #
  # It used to be set after, which made the sentence conditional on the pane
  # having rows — and `noteFor` returns a sentence for EVERY state that is not
  # "this position's values are in the store". So the recording this text was
  # written for was the one recording that could not display it:
  #
  #   * while the engine is answering, `noteFor` is `ReadingNote`, this proc
  #     returned here, and the pane explained nothing about origin for the
  #     whole settle window;
  #   * on a recording with no state at all — `!hasRecordedState`, which is
  #     exactly how journey 07 SELECTS this arm's subject — `noteFor` is
  #     `NoValuesNote` at every position, so the sentence was unreachable
  #     forever rather than briefly.
  #
  # The first of those is what journey 07 caught: it read the pane before the
  # locals reply landed and found an unexplained absence, and it did so only on
  # a machine slow enough to lose the race — CI red, this workstation green, on
  # byte-identical trees. Whether a value can be traced to its origin is a
  # property of the RECORDING, known at session construction from
  # `sourcePublished`, and it does not become unknown while a request is in
  # flight. So it is stated unconditionally and the note goes on deciding only
  # whether there are ROWS to state it beside.
  if not s.sourcePublished:
    result.originNote = NoSourceOriginNote
  if result.note.len > 0: return
  for v in vm.currentVariables.val:
    let summary = vm.originSummaryFor(v.name)
    # WHAT THE LAST MOTION CHANGED, from the position the session came from.
    #
    # The SDK's own answer (`StateVM.valueChanges`, PLAT-51): what the step
    # that produced this stop changed, against the recording's predecessor —
    # the same marking every CodeTracer front-end draws.
    #
    # `changed` used to be `vm.selectedPath.val == v.name`, which is a different
    # fact wearing this one's name: it lit the "changed at this step" hue on
    # whichever row the VM had selected, so the pane's only colour said
    # "selected" while its stylesheet said "changed".
    let diff = vm.valueChanges.val.changeFor(v.name)
    result.values.add StateValue(
      name: v.name, typ: v.typeName, value: v.value,
      changed: diff == vchModified,
      appeared: diff == vchAdded,
      # The control is offered for a CLASSIFIED origin and for nothing else —
      # see `classifiedOriginOf`. A summary is present on essentially every
      # local (6 of 6, measured), so "has a summary" would put a control
      # everywhere; what varies is whether the summary says anything.
      origin: (if summary.isSome: classifiedOriginOf(summary.get) else: ""))

proc kindOf*(row: EventLogRow): EventKind =
  ## The chain reading of an ordinary event row. CodeTracer-Embed-SDK §3.2
  ## keeps every chain concept one layer up, so `kind` is free text the
  ## recorder supplies and turning it into `evStorageWrite` is the CONSUMER's
  ## job — which is what makes this projection the right place for it.
  case row.kind.toLowerAscii
  of "write", "storagewrite": evStorageWrite
  of "call": evCall
  of "revert": evRevert
  of "output", "stdout": evOutput
  else: evEvent

proc projectEventLog*(vm: EventLogVM; contentHash = ""): EventLogPane =
  ## The rows the EventLogVM holds: the window its own load asked for from
  ## the viewport this page measured (`ReplayDataStore.eventLog.rows`, one
  ## window and not the whole log), so no slicing happens here.
  for row in vm.eventRows.val:
    # An event the producer gave no position (a rung row) is not a place to
    # go, and this pane's rows are navigation rows: it is left out, as it
    # always was here. The SDK keeps the fact (`EventLogRow.noPosition`).
    if row.noPosition:
      continue
    result.rows.add EventRow(
      kind: kindOf(row),
      step: int(row.rrTicks),
      label: row.file & ":" & $row.line,
      detail: row.value,
      current: vm.selectedRow.val == some(row.eventIndex))
  # The same staging as the call trace, and the same reason it matters here
  # more: §4.2 calls a click on an event row "the single most valuable
  # interaction in the product — 'take me to the line that wrote this value'".
  # It is the only surface on which an individual storage write is addressable.
  withEventAnchors(result)
  for i in 0 ..< result.rows.len:
    result.rows[i].href = positionQuery(
      contentHash, result.rows[i].step, result.rows[i].anchor)

proc eventAnchorOf(vm: EventLogVM; eventIndex: int): string =
  ## The §6.0a anchor the event `eventIndex` carries in this pane: the one
  ## `withEventAnchors` gives its row in `projectEventLog`, so a mounted row's
  ## link and the projection's `href` name the same anchor. `""` for an event
  ## the projection leaves out (no position) or does not hold.
  ##
  ## The anchor of one row depends on the rows before it (`log:` counts the
  ## pane's events, `sw:` the writes to the same slot), so it is read off the
  ## whole projection rather than computed from the row alone. That is one pass
  ## over the held page per row asked for — a page is the window this pane
  ## measured, tens of rows.
  let pane = projectEventLog(vm)
  var i = 0
  for row in vm.eventRows.val:
    if row.noPosition:
      continue
    if row.eventIndex == eventIndex:
      return (if i < pane.rows.len: pane.rows[i].anchor else: "")
    inc i

proc rowLinksFor*(s: LiveSession; contentHash: string): RowLinks =
  ## The link builder this page passes the shared Call Trace and Event Log
  ## views (Shared-DOM-Front-Ends D10): BlockTracer's half of "the VMs carry the
  ## view-agnostic logical data necessary to construct URLs … and the views
  ## provide the actual URL construction logic".
  ##
  ## Each row's address becomes the §6.0a URL its row had before the panes were
  ## shared, built by the same `positionQuery` with the same three inputs as
  ## `projectCalltrace` / `projectEventLog`:
  ##
  ##   * `contentHash` — the artifact the page opened (`traceContentHash`, from
  ##     the served DOM), so `t` never travels without `c`;
  ##   * the step — the address's `rrTicks`, the field `CallFrame.step` and
  ##     `EventRow.step` are filled from;
  ##   * the anchor — `call:` and the address's `callPath` joined with `.`,
  ##     which the SDK numbers as `deeplink_landing.callPath` does; for an
  ##     event, the anchor `withEventAnchors` gives its row (`eventAnchorOf`).
  ##
  ## An event with no position gets no link: it is not a place to go, and
  ## `projectEventLog` leaves it out for the same reason.
  let eventLog = s.eventLog
  result = proc(a: RowAddress): string =
    case a.kind
    of rakFrame:
      var segs: seq[string]
      for seg in a.callPath: segs.add $seg
      let anchor = if segs.len > 0: "call:" & segs.join(".") else: ""
      positionQuery(contentHash, int(a.rrTicks), anchor)
    of rakEvent:
      if not a.hasPosition: ""
      else: positionQuery(contentHash, int(a.rrTicks),
                          eventAnchorOf(eventLog, a.eventIndex))
    of rakNone: ""

proc canDo*(vm: DebugControlsVM; a: DebugAction): bool =
  ## Whether the VM says this move is available right now.
  ##
  ## `DebugControlsVM` derives four capability memos, not eight: forward,
  ## backward, continue and reverse-continue. The four step-in/step-out moves
  ## have no memo of their own and ride on the DIRECTION's — a step-in is
  ## available exactly when forward motion is, and a reverse-step-out exactly
  ## when backward motion is. Deriving them here rather than hard-coding `true`
  ## keeps a control from being offered at a trace boundary, which is where
  ## reverse stepping is known to trap the engine.
  case a
  of daStepForward, daStepIn: vm.canStepForward.val
  of daStepBackward, daReverseStepIn, daReverseStepOut: vm.canStepBackward.val
  of daStepOut: vm.canStepForward.val
  of daContinue: vm.canContinue.val
  of daReverseContinue: vm.canReverseContinue.val

proc projectControls*(vm: DebugControlsVM; step, total: int;
                      live: bool; engineReported: bool;
                      served = DebugControlsPane()): DebugControlsPane =
  ## The toolbar, in the order `session_view.DebugAction` declares — which is
  ## CodeTracer's desktop order, backward first in each pair.
  ##
  ## `live` is separate from the per-button capability and gates all of them:
  ## before the engine is ready every button is inert whatever the VM's memos
  ## say, because those memos have a value from the moment the store exists and
  ## it is not yet a statement about a running engine.
  ##
  ## `engineReported` is whether `step` MEANS anything, and `served` is what to
  ## show while it does not. They are two parameters and not one derived
  ## quantity, which is the correction this proc exists in its current shape to
  ## record.
  ##
  ## ## Why not `step > 0`
  ##
  ## `ReplayDataStore` initialises `debugger.rrTicks` to `0`, so a session that
  ## has heard nothing from the engine and a session the engine has parked on the
  ## first step of the trace hold the same number. This proc previously read
  ## `step > 0` as "the engine has reported a frame" — and said so in a comment,
  ## which is how a reviewer, an author and an approver all read past it.
  ##
  ## It is wrong, and not at a boundary nobody visits: tick 0 is where
  ## `run-to-entry` lands, and it is the `data-step` of the FIRST ROW of the call
  ## trace and the event log. So "click the first row" produced an engine report
  ## indistinguishable from silence, the served frame won, the session did not
  ## move, and `09-a-jump-moves-the-position` went red on `dev` — while a
  ## measured before/after at step 128, three mutation arms, and a suite of nine
  ## all stayed green, because not one of them exercised 0.
  ##
  ## The lesson generalises past this proc: when a fix turns on a comparison
  ## against a constant, that constant is the value the tests must include. It is
  ## pinned here by "a session AT step 0 is positioned, and its playhead is on
  ## the first tick" in `tests/tdebugpanes.nim`.
  ##
  ## ## What the two parameters buy
  ##
  ## The engine's answer wins whenever there is one, at tick 0 as at any other.
  ## Until there is one the served frame stands, which keeps the position
  ## monotonic across hydration — Page-Descriptions §7.0's "**No state renders
  ## less than the pre-hydration page**" — and is the loss journey 06's header
  ## records observing ("its hydrated session lands at step 0 of 345") without
  ## asserting, its own implication being guarded by `step > 0` and so passing
  ## VACUOUSLY in exactly the state that was broken.
  # Every action, in declaration order, which is the toolbar's order. The name
  # and the mark come from the action (`controlLabel`, `components/icons`), so
  # this producer and `demo_session.fixtureControls` cannot disagree about
  # either — they used to hold a copy each, and the copies drifted.
  result.buttons = @[]
  for a in DebugAction:
    result.buttons.add ControlButton(action: a, enabled: live and canDo(vm, a))
  result.statusText = vm.statusText.val
  # The engine's tick when it has stated one — INCLUDING 0 — and the served
  # page's when it has not. Neither line asks anything of the step's value.
  result.step = if engineReported: step else: served.step
  result.totalSteps = total
  result.positioned = engineReported or served.positioned

proc projectReplayPanes*(s: LiveSession; base: DebugSessionView;
                         island: string; live = true): DebugSessionView =
  ## The served session, with the five replay panes replaced by the live ones.
  ##
  ## `live` is whether the page has BOUND the gestures that act on the toolbar
  ## (`hydrate.goLive`), and the controls are drawn live only when it has. The
  ## engine's first stop is painted before that: `goLive` waits for the
  ## `threads` reply, which arrives after the landing's `stopped` event, so a
  ## toolbar drawn live from that paint offered a click with no listener
  ## behind it. Measured with the replies spaced 600 ms apart: step-forward
  ## drawn live at the landing, clicked, and no request ever sent — the click
  ## reached `.dbgctl` before its listener existed. On a fast machine the gap is
  ## a few milliseconds; on a loaded CI runner it was the first click of
  ## journey 13's walk, every time it went red. A control drawn live acts when
  ## clicked (Debugger-Integration §10.3), so until it can, it is drawn inert.
  ##
  ## `base` is what the page was SERVED — identity, metadata, integrity,
  ## languages, the container path. Hydration owns none of that and must not
  ## restate it: §7.1 requires the transaction's facts to come "from one
  ## source", and a hydration that rebuilt the metadata pane from the engine
  ## would be a second producer of them, drifting from the crawled page the
  ## moment either changed.
  ##
  ## So this copies `base` and overwrites exactly what the engine owns. That is
  ## also the mechanical form of §7.0's guarantee: there is no field here that
  ## can be made empty by a live session, because every field is either the
  ## served value or a value the engine supplied.
  result = base
  result.phase = spReady
  result.hasFrame = true
  # ONE DECISION FOR THE STOP, read by the source pane, the position it prints
  # and the flow overlay alike: whether the step the session stands on ran in a
  # class whose source may be shown (`live_frame_gate`, the same tick join as the
  # call trace). A stop the page withholds marks no line, prints no source
  # position and carries no values.
  #
  # On a gated page the stop is shown only in the document `stopDocument`
  # resolves exactly, and the flow overlay only when its window names that same
  # document: the window and the stop arrive separately.
  let ticks = s.store.debugger.val.rrTicks
  let stopFile = s.stopDocument(ticks, s.store.debugger.val.location.file)
  let stopShown = s.stopShown(ticks) and
                  (not s.frameGate.gated or stopFile.len > 0)
  result.editor = projectEditor(s.editor, s.store, island, stopShown, stopFile)
  let flowShown = stopShown and
    (not s.frameGate.gated or
     s.stopDocument(ticks, s.flow.windowPath.val) == stopFile)
  # The engine's flow window, and only where the pane can carry one: §14's
  # instruction-level row has no source to place a value against, and
  # `flow_view.applyFlow` refuses for the same reason on the static side. One
  # rule, enforced on both producers rather than remembered by both.
  #
  # The `else` arm that stood here called `projectFlowRail` to keep the loop
  # slider populated for a position whose window had not landed yet. The slider
  # is gone (`session_view.FlowRail`), and what is left of the rail — which pass
  # the pane draws — is `applyFlow`'s own output, so there is nothing a second
  # producer could supply and nothing to regress when it does not run. A pane
  # whose window has not arrived keeps the values it was served.
  if flowShown and
      result.editor.availability == SourceAvailabilityView.srcSourceLevel:
    discard applyLiveFlow(result.editor, s.flow,
                          s.store.debugger.val.rrTicks)
  # `base.traceContentHash` and not a value from the engine: §6.0's witness is
  # a fact about the artifact the PAGE recommends, which the served DOM carries
  # and the engine has no opinion about. Reading it from `base` is also what
  # keeps the rows' links pointing at the same trace the metadata pane
  # describes.
  result.calltrace = projectCalltrace(s.calltrace, base.traceContentHash,
                                      s.frameGate)
  result.state = projectState(s)
  result.eventLog = projectEventLog(s.eventLog, base.traceContentHash)
  # A gated page shows neither: their rows are the engine's own values and events,
  # which name the withheld class's code (`live_frame_gate.mountsSharedPanes`).
  if not mountsSharedPanes(s.frameGate):
    result.hideSharedPanes()
  # `base.controls` and not `base.controls.totalSteps` alone: the served frame's
  # STEP is inherited for the same reason its total is, and for the window in
  # which the engine has not yet stated one. See `projectControls`.
  #
  # `engineReported` is the store's `positionReported` and NOT the step: it is
  # set by every position the engine reports, so tick 0 reports as loudly as
  # tick 128.
  result.controls = projectControls(
    s.controls, int(s.store.debugger.val.rrTicks), base.controls.totalSteps,
    live = live,
    engineReported = s.arrived,
    served = base.controls)
  result.integrity =
    if s.controls.divergenceDetected.val: siDivergent
    elif s.controls.traceTruncated.val: siTruncated
    else: base.integrity
