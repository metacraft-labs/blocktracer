## The source-display decision for the LIVE call-trace pane.
##
## The served page puts its call frames through the source-display rule
## (`reader.gateTraceView`): a frame of a class whose source is not shown keeps
## only what the recording measured — its depth and its step range — and loses
## its function name, path and line. The hydrated page draws the call trace a
## second time, from the replay engine, and the engine reads its frames straight
## out of the container, which carries debug-derived names, files and lines for
## every class it ran. Its rows carry no contract address, so the engine cannot
## be asked which class a row belongs to.
##
## So the page carries the answer. The server, which has the call frames and the
## class decision, attributes every step to the class it ran in
## (`source_display.stepClasses`, the same attribution the per-step positions are
## filtered by) and writes the steps whose class is shown into the page beside the
## source (`source_island`). The live pane maps each row to the step that entered
## it and shows the row's name, file and line only when that step is shown. The
## rule itself is never re-derived here: this module only reads the decision the
## server wrote.
##
## FAIL CLOSED. A row whose steps cannot be read from the page, or that the page
## does not list as shown, is drawn as `BytecodeFrameName` with no file and no
## line — exactly what the static pane draws for a withheld class.
##
## THE STATE PANE AND THE EVENT LOG are not gated row by row: their values and events
## carry no class either. A gated page shows one sentence in each of them instead
## (`HiddenSharedPaneNote`, `session_view.hideSharedPanes`).
##
## WHAT THIS GATE DOES NOT COVER. The flow overlay may keep a window until the engine
## sends the next one, in a library file a shown and a withheld class share. And the
## gate is the page's: the container itself is served whole. What keeps a withheld
## class's data out of it is the check of the containers before they are published
## (`src/blocktracer/verify/publish_scan.nim`).

import std/json
# Not `source_display`: this module is compiled for the browser, and that one hashes
# (`frame_names` says why).
import blocktracer/chain/frame_names

const HiddenSharedPaneNote* = "hidden: unverified debug information"
  ## What the State and Event Log panes say on a gated page instead of the
  ## engine's values and events, which carry the withheld class's debug
  ## information and cannot be filtered row by row.

const OffsetMeasuredOnEngineWasm* =
  "d696b18d6a833e786eb70692f71769b7598d419037173b2da0457d0567c6ddd0"
  ## The sha256 of the replay engine's wasm (`client/hydrate/engine-pin.txt`,
  ## `pkg/db_backend_bg.wasm`) the tick offset `liveFrameShown` joins on was
  ## measured with. `client/tests/test_live_frame_gate.nim` fails when the pin
  ## names another build, so a new engine is re-measured before it ships.

type
  StepRange* = tuple[lo, hi: int]
    ## Steps `lo ..< hi`.

  LiveFrameGate* = object
    ## Which steps of a recording ran in a class whose source may be shown.
    ##
    ## `gated == false` (the default) is a page on which no withheld class carries
    ## debug-derived data, or whose chain the rule does not judge: the live panes
    ## are drawn as the engine reports them. `gated == true` is a page on which one
    ## does: the call trace is drawn by the page from rows put through
    ## `gateLiveFrame`, a stop is shown in the source pane only where
    ## `liveFrameShown` admits it, and the shared views, which draw the engine's
    ## data directly, are not mounted (`mountsSharedPanes`). An empty `shown`
    ## shows no row's debug information at all.
    gated*: bool
    shown*: seq[StepRange]

proc liveFrameGateFor*(stepClass: openArray[string],
                       shownClass: proc(cls: string): bool): LiveFrameGate =
  ## The gate for a recording whose step `i` ran in class `stepClass[i]` (`""`
  ## where no frame places it). `shownClass` is the caller's own decision for a
  ## class, the one its served frames and positions were put through
  ## (`reader.gateTraceView`), so this module never restates the rule.
  result.gated = true
  var i = 0
  while i < stepClass.len:
    if shownClass(stepClass[i]):
      let lo = i
      while i < stepClass.len and shownClass(stepClass[i]): inc i
      result.shown.add (lo, i)
    else:
      inc i

proc stepShown*(g: LiveFrameGate, step: int): bool =
  ## Whether step `step` ran in a shown class. `false` for a negative step and for
  ## a step past the end of every range.
  if step < 0: return false
  for r in g.shown:
    if step >= r.lo and step < r.hi: return true
  false

proc liveFrameShown*(g: LiveFrameGate, tick: int): bool =
  ## Whether a live call-trace row whose engine tick is `tick` may show its name,
  ## file and line; and, for a stop at `tick`, whether the source pane may mark
  ## the engine's line and overlay its values (`session_project`).
  ##
  ## THE TWO PRODUCERS NUMBER A FRAME DIFFERENTLY, AND THE JOIN READS BOTH. The
  ## static frames carry `step`, the index of the callee's first step (a counter
  ## advanced once per `Step` event and read at the `Call`). The engine's rows
  ## carry `rrTicks`. Measured with the pinned replay engine over
  ## `client/fixtures/chain/aztec-testnet-frames`, transaction `0x0a807e4e…`:
  ## the engine's first 47 rows carry the static producer's 47 frames' depths and
  ## names in the same order (a 48th, nameless, sits at the end tick); 46 of them
  ## carry `rrTicks == step + 1`; the one that does not is `<toplevel>`, which
  ## opens before any step and carries 0 in both. So the
  ## frame a row with tick `t` names opened at static step `t - 1`, or at `t`
  ## for a frame that opens before the first step. The measurement is of one
  ## engine build, `OffsetMeasuredOnEngineWasm`; a pin to another build fails
  ## the suite until the offset is measured again.
  ##
  ## Both candidates must be shown. That covers the measured offset and its one
  ## exception without choosing between them, and it never shows a row because
  ## the offset was read the wrong way: a row next to a class boundary is held
  ## back rather than shown with the neighbouring class's decision.
  ##
  ## A recorder whose frames can open without a step of their own must carry each
  ## frame's class in the page; the gate then judges the frame by that class.
  if not g.gated: return true
  if tick < 0: return false
  if not g.stepShown(tick): return false
  tick == 0 or g.stepShown(tick - 1)

proc mountsSharedPanes*(g: LiveFrameGate): bool =
  ## Whether the page may mount the shared Call Trace, State and Event Log views.
  ## They draw names, files, lines and values straight from the engine, so a page
  ## whose decision gates any row mounts none of them.
  not g.gated

proc gateLiveFrame*(g: LiveFrameGate, tick: int,
                    name, file: var string, line: var int) =
  ## Reduce one live call-trace row to what the recording measured when
  ## `liveFrameShown` does not admit it: a name taken from debug information
  ## becomes `BytecodeFrameName` (a name the recorder writes itself, such as
  ## `<toplevel>` or `enqueued-call-0`, is kept, as the static pane keeps it), and
  ## the file and line are cleared. `line == 0` is what the pane draws as no line.
  if g.liveFrameShown(tick): return
  if name.len > 0 and not isRecorderFrameName(name):
    name = BytecodeFrameName
  file = ""
  line = 0

proc toJson*(g: LiveFrameGate): JsonNode =
  ## The gate as the page carries it: `{"gated": false}`, or `{"gated": true,
  ## "shown": [[lo, hi], …]}`.
  result = %*{"gated": g.gated}
  if g.gated:
    var ranges = newJArray()
    for r in g.shown: ranges.add %*[r.lo, r.hi]
    result["shown"] = ranges

proc liveFrameGateFromJson*(n: JsonNode): LiveFrameGate =
  ## The gate a page carries. Anything but an object that states `"gated":
  ## false`, or a well-formed list of ranges, reads as a gate that shows nothing:
  ## a page whose decision cannot be read shows no row's debug information.
  result.gated = true
  if n == nil or n.kind != JObject: return
  let gated = n{"gated"}
  if gated == nil or gated.kind != JBool: return
  if not gated.getBool:
    result.gated = false
    return
  let ranges = n{"shown"}
  if ranges == nil or ranges.kind != JArray: return
  var shown: seq[StepRange]
  for r in ranges:
    if r.kind != JArray or r.len != 2 or r[0].kind != JInt or r[1].kind != JInt:
      return
    let lo = r[0].getInt
    let hi = r[1].getInt
    if lo < 0 or hi < lo: return
    shown.add (lo, hi)
  result.shown = shown
