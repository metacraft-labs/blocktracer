## A toolbar click the SDK would drop is HELD, not lost.
##
## ## The defect this exists for
##
## A step reaches the engine through `DebugControlsVM.invokeToolbarStep` ->
## `ReplayDataStore.requestStep`, and the SDK declines it in two places without
## saying so:
##
##   * `canStepForward` (and its siblings) is false while the store's debugger
##     status is not `dsIdle` — i.e. while a move is being applied;
##   * `requestStep` returns early when its `RequestTracker` still holds an
##     identical step as pending. The entry is retired only when the step's
##     own DAP RESPONSE completes.
##
## The page draws the toolbar at each render from `canDo(vm, a)`, and the
## engine's answers to a step do not arrive in one piece: the `stopped` event,
## the position it asks for, and the response to the `next` itself are separate
## worker messages. Measured on the demo session with the worker's messages
## spaced 30 ms apart (`JOURNEY_MESSAGE_GAP_MS`): the stop was applied, the
## store went `dsIdle`, the toolbar was painted live — and the `next` that
## caused it was still pending in the tracker. The visitor's next click passed
## every check the page makes and was discarded by `requestStep` as a duplicate:
## no request, no error, the session simply did not move (codetracer-pm
## `2026-12-05-blocktracer-a-live-looking-step-control-drops-the-click-while-
## the-last-move-is-still-arriving.md`).
##
## ## Why the page tracks the wire instead of asking the tracker
##
## `RequestTracker.pending` is private to the SDK and its key spelling
## (`command|direction|thread`) is an implementation detail of `requestStep`.
## Mirroring that spelling here would be a second producer of the SDK's own
## key, correct only until the pin moves. What the page CAN see for itself is
## every message it posts and every message the worker answers with — the
## same vantage `session_watch` uses — so "a step is in flight" is read off the
## wire: a step request was posted and its response has not arrived.
##
## That is deliberately coarser than the SDK's rule. The tracker refuses only
## an IDENTICAL step; this holds ANY step while one is in flight, so moves
## reach the engine one at a time and in the order they were asked for. A
## visitor who clicks "step over" twice asked for two steps, and gets two.
##
## ## Why it queues rather than greying the button
##
## The issue offered both. Greying would repaint the toolbar off and on around
## every step — on a fast engine, a flicker on every click — and would still
## lose a click that lands in the gap. Holding the click keeps the toolbar's
## promise literally: a control drawn live acts when clicked.
##
## Pure Nim, no DOM: `tests/tdebugpanes.nim` drives it on the C backend.

import std/[json, strutils]

import ../src/debugger/session_view

const
  StepCommands* = ["next", "stepBack", "stepIn", "stepOut", "continue",
                   "reverseContinue", "ct/reverseStepIn", "ct/reverseStepOut"]
    ## Every DAP command `requestStep` can send (`stepDirectionToDapCommand`
    ## at the pin). A step the page cannot recognise on the wire is one it
    ## cannot hold a click behind, so this list is checked against the SDK's
    ## by `tests/tdebugpanes.nim` rather than trusted.

  HeldClickMs* = 10_000
    ## How long a held click waits, WITH NO STEP IN FLIGHT, before it is let go.
    ##
    ## While a step the page asked for is still unanswered the click waits for
    ## it however long that takes: the engine is demonstrably working, and the
    ## SDK would drop the click if it were sent. Measured with the replies
    ## spaced 600 ms apart: the `next` from 8 to 671 is answered after 32
    ## program-output events, ~20 s after its stop was painted, and a click
    ## made at the stop lapsed at 10 s with its step never sent — journey 13's
    ## walk "stopped advancing" there, which is how Z1's restore went red on a
    ## slow runner. A fixed limit on that wait is a limit a slower engine
    ## reaches; a click is never lost behind a move that is still arriving.
    ## (A session that dies clears the gate in `hydrate.fail`.)
    ##
    ## What this limit is for is the other kind of hold. A click still held after it was made
    ## on a control the session cannot act on at all — a toolbar painted live
    ## a moment before the session reached a boundary — and firing it whenever
    ## the session next became able to would be a move nobody asked for at
    ## that position.

type
  StepGate* = object
    ## What the page knows about the moves it has asked for.
    inFlight: seq[int]
      ## `seq` of each step request posted and not yet answered.
    queued: seq[tuple[id: int, action: DebugAction]]
      ## Clicks held because the SDK would have dropped them, oldest first.
    lastId: int

func isStepCommand*(command: string): bool = command in StepCommands

proc noteRequest*(g: var StepGate; messageJson: string) =
  ## A message the page is posting to the worker.
  if not messageJson.contains("\"request\""): return
  var node: JsonNode
  try: node = parseJson(messageJson)
  except CatchableError: return
  if node.isNil or node.kind != JObject: return
  if node{"type"}.getStr("") != "request": return
  if not isStepCommand(node{"command"}.getStr("")): return
  g.inFlight.add node{"seq"}.getInt(-1)

func requestSeqOf*(raw: string): int =
  ## The `request_seq` of a DAP response, read off the text; -1 if it has none.
  ##
  ## SCANNED, NOT PARSED. Every payload the worker sends while a step is in
  ## flight passes through here — call-trace sections and values replies
  ## included, which on a chain capture run to megabytes — and the first
  ## version built a `JsonNode` tree of each, which on the Nim JS backend is
  ## many times the payload's size. Journey 18's page crashed in 2 of 2 runs
  ## under `JOURNEY_MESSAGE_GAP_MS=30` with that version; the machine's /tmp
  ## quota ran out during the same runs, so the parse is a suspect, not a
  ## proven cause. With the scan, 8 of 8 runs were green. Only events and
  ## responses arrive here, and of those only a response has `request_seq`.
  const key = "\"request_seq\""
  let at = raw.find(key)
  if at < 0: return -1
  var i = at + key.len
  while i < raw.len and raw[i] in {' ', '\t', '\n', '\r', ':'}: inc i
  if i >= raw.len or raw[i] notin {'0'..'9'}: return -1
  result = 0
  while i < raw.len and raw[i] in {'0'..'9'}:
    result = result * 10 + (ord(raw[i]) - ord('0'))
    inc i

proc noteAnswer*(g: var StepGate; raw: string) =
  ## A raw payload from the worker. Only a response can retire a step.
  if g.inFlight.len == 0: return
  let rs = requestSeqOf(raw)
  if rs < 0: return
  let at = g.inFlight.find(rs)
  if at >= 0: g.inFlight.delete(at)

func stepInFlight*(g: StepGate): bool = g.inFlight.len > 0

func hasQueued*(g: StepGate): bool = g.queued.len > 0

proc offer*(g: var StepGate; action: DebugAction; vmAccepts: bool):
    tuple[now: bool, heldId: int] =
  ## A click on a control the page drew live. `now` means dispatch it now;
  ## otherwise it was held under `heldId`, for `expire` after `HeldClickMs`.
  ##
  ## A click behind an already-held one is held too, whatever the VM says, so
  ## the moves keep the order they were asked in.
  if g.queued.len == 0 and not g.stepInFlight and vmAccepts:
    return (true, 0)
  inc g.lastId
  g.queued.add (g.lastId, action)
  (false, g.lastId)

proc expire*(g: var StepGate; heldId: int): bool =
  ## `HeldClickMs` after a click was held: let it go, unless a step is still
  ## in flight, in which case it stays held and this returns true — the caller
  ## asks again `HeldClickMs` later. See `HeldClickMs`.
  for i, q in g.queued:
    if q.id == heldId:
      if g.stepInFlight: return true
      g.queued.delete(i)
      return false

proc take*(g: var StepGate; vmAccepts: proc(a: DebugAction): bool):
    tuple[found: bool, action: DebugAction] =
  ## The oldest held click, if the session can take it now.
  if g.queued.len == 0 or g.stepInFlight: return
  let a = g.queued[0].action
  if not vmAccepts(a): return
  g.queued.delete(0)
  (true, a)

proc clear*(g: var StepGate) =
  ## A session that has stopped (failed, refused) acts on nothing it held.
  g.queued.setLen(0)
  g.inFlight.setLen(0)
