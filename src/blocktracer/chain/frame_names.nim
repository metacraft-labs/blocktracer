## The call-frame names the judged recorders write themselves, apart from any that
## came from a contract's debug information.
##
## A MODULE OF ITS OWN SO THAT A BROWSER BUILD CAN ASK. The debug page's gate
## (`client/src/debugger/live_frame_gate.nim`) needs this one question answered on
## the JS backend, and `source_display`, which holds the rest of the rule, hashes
## with `std/sha1`, which does not compile there (`src/blocktracer_client_deeplink.nim`
## says why). So this module imports `std/strutils` and nothing else.
##
## THE TABLE IS STILL `tools/chain/source-display.json` (`recorderFrameNames`).
## `source_display` reads it at compile time and fails the build where the lists below
## are not exactly the table's, so the two cannot come apart. It re-exports this
## module; everything that is not compiled for a browser imports it from there.

import std/strutils

const RecorderFrameNamesExact* = ["<toplevel>", "<internal call>"]
  ## Names a recorder writes as they stand.

const RecorderFrameNamesNumbered* = ["enqueued-call-", "context"]
  ## Names a recorder writes with a decimal number after them.

const BytecodeFrameName* = "<internal call>"
  ## The label a call frame carries when its class may not be shown at source level:
  ## the frame, its depth and its step range are the recording's own facts, and its
  ## name, path and line came from debug information whose binding to the class is
  ## not established. It is one of the table's `recorderFrameNames`.

proc isRecorderFrameName*(name: string): bool =
  ## Whether a call frame's name is one the judged recorders write themselves
  ## (`recorderFrameNames` in `tools/chain/source-display.json`) rather than one taken
  ## from a contract's debug information.
  if name in RecorderFrameNamesExact: return true
  for p in RecorderFrameNamesNumbered:
    if name.len > p.len and name.startsWith(p) and
       name[p.len .. ^1].allCharsInSet(Digits):
      return true
  false
