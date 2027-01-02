## SDK-CONSUMER: the one place the debug route builds the three shared views
## (Call Trace, State, Event Log), and the one place it refuses to.
##
## The shared views draw rows straight from the Embed SDK's ViewModels: function
## names, paths, lines, local names and values, event files and lines, all read
## from the container. On a page whose source-display decision gates those rows
## (`live_frame_gate`), drawing them unchanged would show debug information the
## served page withholds, so each builder below refuses on such a page. The check
## is here, inside the builders, and not only at the call site, because the views
## themselves draw everything when given nothing (`hydrate.mountSharedPanes` asks
## `mountsSharedPanes` first as well, and draws the page's own gated panes).
##
## A presenter can be re-added once the Embed SDK offers a host row-presenter hook that is actually applied.

import codetracer_embed
import codetracer_ui_components

import ../src/debugger/live_frame_gate
import ./session_project

proc calltraceViewBuilder*[R, N](r: R; s: LiveSession; links: RowLinks):
    proc(): N =
  ## The shared Call Trace for `s`, as the builder `mountInto` calls, or `nil`
  ## when the page's decision gates the engine's rows.
  if not mountsSharedPanes(s.frameGate): return nil
  let vm = s.calltrace
  result = proc(): N = renderCalltracePanel[R, N](r, vm, links)

proc stateViewBuilder*[R, N](r: R; s: LiveSession): proc(): N =
  ## The shared State view for `s`, or `nil` when the page's decision gates it.
  if not mountsSharedPanes(s.frameGate): return nil
  let vm = s.state
  result = proc(): N = renderStatePanel[R, N](r, vm)

proc eventLogViewBuilder*[R, N](r: R; s: LiveSession; links: RowLinks):
    proc(): N =
  ## The shared Event Log for `s`, or `nil` when the page's decision gates it.
  if not mountsSharedPanes(s.frameGate): return nil
  let vm = s.eventLog
  result = proc(): N = renderEventLogPanel[R, N](r, vm, links)
