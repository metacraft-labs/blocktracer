## The debug route's surface: the slim identity bar, the pane arrangement, and
## the six pane renderers.
##
## ## The arrangement is CodeTracer's MODEL, composed by BlockTracer
##
## `renderLayout` walks a `LayoutNode` — the type from the vendored copy of
## CodeTracer's `headless_app/layout_model.nim` — and turns it into markup:
##
##   `lnRow` / `lnColumn` → a flex container on that axis
##   `weight`             → a flex fraction, via a class from the weight ladder
##   `lnStack`            → tabs, one visible at a time
##   `lnPane`             → the pane renderer for that `PaneKind`
##
## Nothing here decides *what the arrangement is*. `session_layout
## .blockTracerReplayLayout()` decides that, over the same primitives and the
## same closed `PaneKind`. It used to be `defaultReplayLayout()` verbatim; that
## module stays byte-identical to CodeTracer's and the composition moved out of
## it, because the desktop app's default and a web session's default are two
## decisions and only one of them is ours to make. `session_layout.nim` carries
## the reasoning.
##
## `renderLayout` is total over `LayoutNodeKind` and over `PaneKind`, so a pane
## added to CodeTracer's enum is a compile error here rather than a blank
## region — which is the failure mode `GoldenLayoutResolvedConfig` has today
## and the reason `lpUnknownPane` exists in the model at all. Totality is also
## why `renderStack` survives an arrangement that places no stack: `lnStack` is
## a shape of the model, not a feature of BlockTracer's default, and a restored
## layout may still carry one.
##
## ## No layout engine, no drag, no persistence
##
## Weights become CSS flex fractions and the browser does the arithmetic. There
## is no measurement, no resize observer, no saved user layout, and no
## GoldenLayout. `stack` becomes `:target`-driven tabs, so switching a tab is a
## link — it works with no JavaScript at all, which is what lets the static
## route be the debugger's honest first frame rather than a placeholder for
## one.
##
## ## Why the metadata pane sits outside the walked tree
##
## Page-Descriptions §7.1 puts the transaction's metadata in the session "as a
## pane in the session, beside the debugger's own panes". `PaneKind` is
## CodeTracer's closed enum and has no member for it — deliberately: it
## enumerates the panes `SessionViewModel` owns, and a chain transaction is not
## one of them. Adding a value to the vendored copy would make it a fork rather
## than a copy and would fail `ci/test/layout-model-vendor.sh`.
##
## So the replay region is the walked tree and BlockTracer's own pane is
## composed beside it with the same pane chrome. `Debugger-Integration` §3
## licenses exactly this: "BlockTracer's contribution is which panes are open
## by default … and the three augmentations in §4."
##
## The debug controls make the same move in the opposite direction — a pane of
## `PaneKind` that BlockTracer renders OUTSIDE the tree, in the identity bar.
## `session_layout.ControlsArePlacedInTheBar` is where that is written down and
## `pages/debug.nim` is where it is done.

import std/strutils
import isonim/ssr/escape
import isonim/dsl/ui
import ./icons
import ./shortcut_list
import ../debugger/flow_view
import ../debugger/vendor/frontend/headless_app/layout_model
import ../debugger/vendor/frontend/viewmodel/views/debug_control_marks
import ../debugger/replay_engine
import ../debugger/session_view
import ../debugger/keymap
# NOT `../viewutil`. These renderers are compiled TWICE — once by
# `static_export.nim` for the served HTML, and once by `nim js` for the
# hydration bundle, which is what makes the live session's markup the same
# markup by construction rather than by review. `viewutil` reaches
# `blocktracer_client` and `reader`, and therefore the filesystem, so importing
# it here would put a file reader on a browser bundle's import graph. The one
# symbol this module used from it, `truncHash`, now lives in `session_view`.

# ── appending rendered markup ──────────────────────────────────────────────

proc addHtml(dest: var string; src: string) {.inline.} =
  ## Append rendered markup that may be MEGABYTES long. Use this, and not
  ## `dest.add src`, wherever `src` is a whole rendered pane, panel, document or
  ## subtree rather than a class name or a few characters.
  ##
  ## ## WHY THIS EXISTS: `add` IS NOT SAFE ON THE JS BACKEND AT SCALE
  ##
  ## Nim's JS backend represents `string` as a JS ARRAY OF CHAR CODES, and
  ## compiles `dest.add(src)` to:
  ##
  ##   dest.push.apply(dest, src)
  ##
  ## `Function.prototype.apply` passes every element of `src` as a separate
  ## ARGUMENT, so appending an n-character string makes an n-argument call. Every
  ## engine caps that at roughly 65k–125k arguments, and past the cap the call
  ## throws `RangeError: Maximum call stack size exceeded`.
  ##
  ## This is ARGUMENT-COUNT exhaustion, NOT recursion depth. That distinction is
  ## why the fix is here and not in the per-row loops: nothing was recursing.
  ## The DSL's `for` bodies already accumulate row by row — a row is ~100
  ## characters and appends fine — and the stack trace of the failure has ONE
  ## frame, not thousands. Deepening the stack or trampolining the renderers
  ## would have changed nothing.
  ##
  ## The failure it fixes was total rather than cosmetic. On the FeeJuice
  ## transaction the source pane's document is 4,082,980 bytes; `renderSource`
  ## threw on `panels.add`, the exception left `renderPanes` before the call
  ## trace was written, and EVERY live pane stayed unhydrated. The statically
  ## exported page was correct throughout — the static build is the C backend,
  ## where `add` is an ordinary amortised append — so the whole defect was
  ## invisible to anything that only read the served HTML.
  ##
  ## `&` compiles to `dest.concat(src)`, which takes the operand as ONE argument
  ## and has no such cap; it is measured safe past 5 MB. It copies where `add`
  ## appends in place, so this is reserved for the handful of call sites whose
  ## operand is a whole rendered subtree and whose append count is small (panels
  ## per layout node, documents per pane, folded groups per call trace) rather
  ## than applied to the per-row loops, where in-place append is what keeps
  ## rendering linear.
  ##
  ## The native backend keeps `add` — the static export renders every page on
  ## the site and has no reason to pay for the copy.
  when defined(js):
    dest = dest & src
  else:
    dest.add src

# ── weights → flex fractions ───────────────────────────────────────────────

const MaxWeight* = 12
  ## The weight ladder `debugger_css.nim` emits rules for.
  ## `blockTracerReplayLayout` uses 1, 2 and 3 and `defaultReplayLayout`
  ## uses 1, 2, 3 and 9; the ladder is wider so a change has room, and
  ## `weightClass` REFUSES a weight outside it rather than silently rendering
  ## the wrong proportions. A static export turns that refusal into a failed
  ## build, which is where a layout that cannot be rendered should surface.

proc weightClass*(w: float): string =
  ## `weight` → the class carrying its flex fraction.
  ##
  ## `0` means "equal share with the other zero-weighted siblings" (the model
  ## says so), which is a flex fraction of 1.
  let n = (if w <= 0.0: 1 else: int(w + 0.5))
  if float(n) != (if w <= 0.0: 1.0 else: w) or n > MaxWeight:
    raise newException(ValueError,
      "layout weight " & $w & " is not an integer in 1 .." & $MaxWeight &
      "; debugger_css.nim emits no flex fraction for it")
  "w" & $n

# ── pane chrome ────────────────────────────────────────────────────────────
#
# CODETRACER'S OWN CHROME, NOT A LOOKALIKE. The element names and class
# vocabulary below are GoldenLayout's — `.lm_stack`, `.lm_header`, `.lm_tabs`,
# `.lm_tab`, `.lm_title`, `.lm_items`, `.lm_content` — because the rules that
# draw them are CodeTracer's, compiled from its own vendored `.styl` sources by
# `components/ct_components_css`. BlockTracer's previous vocabulary (`.pane`,
# `.panehead`, `.panetitle`, `.panebody`) was a second spelling of the same
# ideas, which is exactly why no CodeTracer rule could reach this markup and why
# the debugger read as a different product.
#
# EVERY PANE IS A STACK, including a pane that is alone. That is not padding:
# in CodeTracer a panel's name is always a TAB, and `.lm_header`/`.lm_tabs` is
# where the tab lives. A lone pane rendered with a plain header would be the one
# surface on the page whose title did not look like a tab.
#
# The nesting is exact, because `golden_layout.styl` depends on it:
# `.lm_stack > .lm_header > .lm_tabs > .lm_tab` and
# `.lm_stack > .lm_items > .lm_content`. Its two `:has()` rules — the ones that
# square the corner where a first or last tab meets its panel — are written
# against those child combinators, so a different depth silently loses them.

proc paneTab(title, targetId: string; linked, isDefault: bool): string =
  ## One tab. `linked` renders the title as an `<a>` into the panel's fragment,
  ## which is how a stack switches with no JavaScript; a lone pane has nothing
  ## to switch to and renders a `<span>`, so the page has no link that does
  ## nothing.
  ##
  ## `btdefault` marks the tab the region opens on. It is BlockTracer's own
  ## class and spelled in BlockTracer's own vocabulary on purpose — it is NOT
  ## part of GoldenLayout's, and an `lm_`-prefixed name would claim it was.
  ## Upstream has no counterpart because upstream has script: it puts
  ## `.lm_active` on whichever tab its model says, at render time. Here the
  ## model's `activeIndex` has to survive into a STATIC selector, and this is
  ## it — see `activeTabCss` in `ct_components_css`.
  ui:
    li(class = "lm_tab" & (if isDefault: " btdefault" else: "") &
               " t-" & targetId):
      if linked:
        a(class = "lm_title", href = "#" & targetId): text title
      else:
        span(class = "lm_title"): text title

proc paneChrome(title, id, cls, body: string; weight = 1.0;
                header = true): string =
  ## One pane: a one-tab stack, and a scrolling panel.
  ##
  ## `header = false` IS THE CODE PANE, AND IT IS NOT AN EXCEPTION TO THE RULE
  ## ABOVE — it is that rule applied to the one pane whose tabs are its
  ## CONTENT. A panel's name is always a tab, and the Code pane's names are its
  ## open files: `renderSource`'s `.srcstrip` is a `.lm_header` holding one
  ## `.lm_tab` per document, rendered inside the document panel so the active
  ## one is right with no JavaScript. Giving the stack a header as well put a
  ## tab reading "CODE" above a second file strip drawn by different rules —
  ## two strips, two idioms, and a heading the product does not need. The file
  ## tabs are the header now, and the stack has none of its own.
  ##
  ## Every pane gets the same chrome — including the metadata pane, which is
  ## what makes §7.1's "a pane … rather than a bespoke surface" true of the
  ## markup and not only of the prose.
  ##
  ## `id` lands on `.lm_content` and not on the stack, which is a change from
  ## the `.pane` markup and a deliberate one. It is the panel that `:target`
  ## has to be able to name — the tab strip's links, `?pane=`, a shared deep
  ## link and the capture harness's `#pane-eventlog` all resolve to a PANEL —
  ## and one id cannot be both the region and the panel inside it.
  let strip =
    if not header: ""
    else: (block:
      ui:
        tdiv(class = "lm_header"):
          ul(class = "lm_tabs"):
            raw paneTab(title, id, linked = false, isDefault = true))
  ui:
    tdiv(class = "ln lm_stack " & weightClass(weight)):
      raw strip
      tdiv(class = "lm_items"):
        tdiv(class = "lm_content btdefault " & cls, id = id):
          tdiv(class = "component-container"):
            raw body

proc paneNote(note: string): string =
  ## What a pane says when it has nothing to show. The review brief's
  ## anti-requirement is "Empty panes. A pane with nothing in it must say why,
  ## not sit blank", so there is no code path that renders an empty body.
  ##
  ## `.empty-overlay` is CodeTracer's own empty-state class — the first
  ## selector in `empty_states.styl`'s shared group — so "this panel has
  ## nothing to show" is drawn by the same rule in both products.
  ##
  ## IT IS NOT USED FOR EVERY NOTE, and the line is upstream's own. That
  ## stylesheet's header states its scope as panel-level messages and
  ## explicitly excludes "inline 'no rows yet' lines that sit *within* a list
  ## alongside real rows … the side inset would indent them out of line with
  ## the rows around them". FIVE notes on this route are exactly that — the
  ## `.srcrung` caption above the listing, the decoded-input note beside the
  ## payload rows, the no-session prose (whose block is centred while the prose
  ## itself is deliberately left-aligned), and the attribution and coverage
  ## notes in the `.srcattr` / `.srccause` strips above the source documents.
  ## They carry `.btnote`, which is BlockTracer's and says so. Applying the
  ## shared treatment to them was measured and reverted: `empty_states.styl`
  ## centres its text, and the decoded-input paragraph came out centred over
  ## four lines.
  ##
  ## The last two arrived at `.btnote` by a correction rather than by design:
  ## they were the last users of the retired pane-note class, which
  ## `debugger_css.nim`'s retirement table had already listed as deleted and
  ## replaced by `.empty-overlay`. Both halves of that were wrong — the class
  ## was still live in markup and in a rule, and `.empty-overlay` is not what
  ## a note inside a strip wants, by upstream's own line quoted above.
  ui:
    p(class = "empty-overlay"): text note

# ── copying a value out (§13) ──────────────────────────────────────────────
#
# `Copyable` — and the whole argument for why this is a CSS affordance and not
# a button — now lives in `../debugger/session_view`, which this module already
# imports. It moved because §7.1's "one source" applies to the AFFORDANCE as
# well as to the facts: the explorer's transaction page renders the same
# `MetaRow` seq this pane does, and a class constant only the pane could reach
# is how the pane got one-click selection and the page did not.

# ── the five replay panes ──────────────────────────────────────────────────

func tokenClass*(k: TokenKind): string =
  ## The CSS class for a lexical kind.
  ##
  ## Total over `TokenKind`, so a kind added to the lexer is a compile error
  ## here rather than an unstyled span. `debugger_css.nim` carries a rule for
  ## every class this returns, and `test_debug_route` checks that in both
  ## directions — the two files are the one place the mapping could drift, and
  ## a token whose class has no rule would render as unremarkable text while
  ## the lexer reported success.
  ##
  ## `tkPlain` is deliberately given no class: `renderSource` emits it as a bare
  ## text node, so returning one would create a class nothing uses.
  case k
  of tkPlain: ""
  of tkComment: "tk-comment"
  of tkKeyword: "tk-keyword"
  of tkType: "tk-type"
  of tkFunction: "tk-function"
  of tkString: "tk-string"
  of tkNumber: "tk-number"
  of tkPunctuation: "tk-punct"

# ── omniscience: the recorded values, beside the code ──────────────────────

proc renderAnnotations*(annotations: seq[LineAnnotation];
                        selected: int): string =
  ## One line's value labels — `Omniscience-Flow.md`'s three renderings.
  ##
  ##     [x=10]        a value the line reads
  ##     [x: 10 → 20]  a value the line WRITES
  ##     [→230]        the call's return value
  ##
  ## ## Why each part is its own span
  ##
  ## The name, the separator, the old value, the arrow and the new value are
  ## five spans, not one string. The stylesheet has to be able to recede the
  ## name and the superseded value while keeping the current one at full
  ## strength — a label rendered as one run of text can only be one weight, and
  ## `10 → 20` in one weight reads as two equally-current values rather than as
  ## a change. It is also what lets the value alone be the copy target later
  ## without the name coming with it.
  ##
  ## `title` carries `annotationText`, the ONE definition of the label as a
  ## string. Two spellings of `10 → 20` would be two chances to render it
  ## backwards, and the direction of that arrow is the whole content of the
  ## label.
  ##
  ## ## Only the displayed pass is emitted, and it used to be all of them
  ##
  ## Every pass the window carried was in the markup, with the stylesheet
  ## showing one — which is what made the loop-iteration rail work with
  ## scripting off: its segments were `:target` links and a generated ladder
  ## swapped which pass's labels were displayed.
  ##
  ## That control has been removed (`renderSource`), so no selector can reach
  ## another pass any more, and the labels for them would be markup nothing can
  ## ever display: on a line inside the demo's eight-pass loop, seven labels out
  ## of eight, on every line of every loop. `flow_view.applyFlow` still LAYS OUT
  ## every pass — it is the pane's model of what the recording holds, and the
  ## omniscience suite checks the recording against it pass by pass — and the
  ## filter is here, at the one layer that knows what is drawn.
  ##
  ## The `fv-i<N>` class stays on the chip that survives, because it is what
  ## `.fv.now` is derived from and because a label that names its own pass is
  ## what a reader hovers to find out which one they are looking at. `fv-any`
  ## is a line outside every loop and belongs to all of them.
  ##
  ## ## Every recorded value is emitted
  ##
  ## Nothing here decides which of a line's values the reader is allowed. There
  ## is no width budget, no priority order and no `+N` count, and the three
  ## sections of documentation that used to be here explaining those things are
  ## gone with them — see the "Why there is no width budget here" header in
  ## `debugger/flow_view.nim` for what they said, what it measured, and what
  ## CodeTracer desktop does instead.
  ##
  ## The run is a flex item on `.srcline`, which is `min-width:max-content`
  ## inside an `overflow:auto` pane. A line with more labels than fit is a line
  ## that is WIDER, and the pane scrolls to it — which is exactly what the
  ## desktop does (`ui/flow.nim:258-271` raises Monaco's
  ## `scrollBeyondLastColumn` to cover the widest flow row rather than dropping
  ## anything from it). A label cannot be separated from its line by that
  ## scroll, because the label and the line are items on the same row.
  ##
  proc chip(a: LineAnnotation): string =
    let now = (if a.iteration < 0 or a.iteration == selected: " now" else: "")
    ui:
      # `.now` is the pass the pane is drawing, and it is what the stylesheet
      # shows. Since the caller now emits no chip for any other pass this is
      # true of every chip that reaches here — it is kept because `.fv` is
      # `display:none` by default and `.fv.now` is what turns one on, so a chip
      # without it would be invisible rather than merely unmarked.
      span(class = "fv " & $a.slot & " m-" & $a.mode & " " &
                   iterationClass(a.iteration) & now,
           title = annotationText(a),
           # The source column the value's expression occupies, or -1 when
           # nothing in the line's text is what it names. Inert data, exactly
           # as `data-step` is: it is what the spec's parallel-column and
           # multiline modes need and neither is drawn today, and shipping it
           # costs nothing while re-deriving it later would mean re-running
           # the layout in the browser.
           `data-col` = $a.column):
        if a.label.len > 0:
          span(class = "fvn"): text a.label
          span(class = "fvsep"): text (if a.mode == vmChanged: ":" else: "=")
        if a.mode == vmChanged:
          span(class = "fvv was"): text a.beforeValue
          span(class = "fvto"): text "→"
          span(class = "fvv"): text a.afterValue
        elif a.mode == vmAfter:
          if a.label.len == 0:
            span(class = "fvto"): text "→"
          span(class = "fvv"): text a.afterValue
        else:
          span(class = "fvv"): text a.beforeValue

  result = ui:
    span(class = "ann"):
      for a in annotations:
        # `< 0` is `NoIteration`: a label outside every loop, true in every
        # pass. Anything else belongs to one pass, and only the displayed one
        # is drawn.
        if a.iteration < 0 or a.iteration == selected:
          raw chip(a)

proc renderPositionHead(pos: DebugControlsPane): string =
  ## THE POSITION IN WORDS — and the only statement of it on a pane that has no
  ## line to put it on.
  ##
  ## `renderSource` below has two outputs and until now only one of them could
  ## say where the session is standing. A source-level pane says it with
  ## `.srcline.cur`; an instruction-level pane — `srcUnverified`, which is every
  ## real chain transaction this site currently publishes, because nothing
  ## resolves those contracts' compiled artifacts — returned `.srcnone`, two
  ## paragraphs of prose, and no position mark of any kind. The pane whose entire
  ## subject is "where is the execution stopped" was silent about it on the only
  ## transactions the chain actually has.
  ##
  ## That is not a styling gap. It is the debugger's single most important
  ## affordance missing on a whole class of page, and it is missing on BOTH
  ## builds: `client/dist` (what `just export` ships and the capture harness
  ## photographs) and the `flake.nix` build that serves `/assets/hydrate.js`,
  ## because hydration re-renders this pane through this same function and
  ## `projectEditor` puts a chain session on `srcUnverified` exactly as the
  ## static exporter does. One renderer, one defect, two artefacts.
  ##
  ## What it may honestly say is the STEP, and only the step. There is no line
  ## number to claim and none is claimed: `recording.stepsPositioned` is 0 for
  ## every transaction in the chain capture, so a line here would be invented.
  ## The step is the coordinate the session genuinely has — it is what
  ## `data-step` carries, what the scrubber sits at, and what a share link
  ## anchors to.
  ##
  ## IT IS A CAPTION NOW, NOT THE ONLY ANSWER. The pane has rows again — the
  ## recording's own program counters, one per recorded step
  ## (`instruction_listing.nim`) — so `.srcline.cur` marks the position visually
  ## and this states it in words. The head is kept for the reason the gutter
  ## marks carry a redundant channel: a highlight is a paint, and a reader on a
  ## printed page, a screen reader, or a pane scrolled away from the position
  ## gets the sentence instead. It is also still the ONLY answer wherever there
  ## are no rows at all, which is a state the route keeps — a transaction whose
  ## trace has not been recorded, and any recording whose instruction stream the
  ## tree does not publish.
  ##
  ## AND ON THE SOURCE-LEVEL OUTPUT AS WELL, which it was not. `.srcline.cur`
  ## needs a published row AT the position, and a live session can arrive where
  ## the published document has none — a terminal position past the program's
  ## last line is the ordinary case. That pane was positioned, marked no row and
  ## stated no position anywhere in it. So `renderSource` draws this head first
  ## on all three of its outputs, and where a row IS marked the two state one
  ## coordinate through two channels, exactly as the listing does. They do not
  ## drift apart on a live page: `moveSourceMark` rewrites the row's mark and
  ## this head's numbers in the same pass.
  ##
  ## It reads `DebugControlsPane` rather than taking a step of its own, so there
  ## is ONE producer of the coordinate and two renderings of it. §7.1's "from one
  ## source" rule is about producers, not about how many places a fact may
  ## appear — and the toolbar's `128 / 208` sits in the page chrome, forty rows
  ## above the pane a reader is looking at when they ask "where am I".
  ##
  ## Nothing at all when the session is not positioned. `spAwaitingGeneration`,
  ## `srcAbsent` ("this execution ran no contract code") and a pre-positioning
  ## frame have no head to draw.
  ##
  ## `step <= 0` USED TO BE PART OF THAT GUARD AND IS NOT ANY MORE, and the
  ## reason it was there is the reason it has to go. Its comment read: "a head
  ## reading 'step 0' would be the confident-but-wrong answer this product may
  ## not ship" — true while the landing rule could not produce tick 0, so a 0
  ## here meant "nobody set a position" and `positioned` was the field it was
  ## standing in for. `demo_session.chainEntryStep` makes tick 0 the ordinary
  ## landing of every instruction-level recording, and tick 0 IS a position: it
  ## is the first instruction the recording executed, the listing marks its row,
  ## and the toolbar and the share anchor both report it. Keeping the guard
  ## suppressed a TRUE sentence on eight published pages — the one sentence the
  ## pane exists to say — which is the same defect the guard was written against,
  ## pointing the other way.
  ##
  ## `positioned` is now the whole of the "is there a position" test, which is
  ## what that field means, and `totalSteps <= 0` still refuses a head with no
  ## denominator to state.
  if not pos.positioned or pos.totalSteps <= 0: return ""
  ui:
    tdiv(class = "srcpos", `aria-current` = "true"):
      # `aria-hidden` on the glyph and the sentence beside it carrying the
      # meaning, for the reason the gutter marks carry a redundant channel: a
      # screen reader announcing "black right-pointing triangle" says nothing,
      # and `aria-current` alone is not announced on a `div` by every reader.
      span(class = "p", `aria-hidden` = "true"): text "▶"
      span(class = "srcposlabel"):
        text "The session is stopped at step "
        span(class = "num"): text $pos.step
        text " of "
        span(class = "num"): text $pos.totalSteps

proc renderSource*(p: EditorPane; pos = DebugControlsPane()): string =
  ## The static source renderer.
  ##
  ## Per line: a gutter number, an execution marker, and the line's text inside
  ## `<code>` — as classified `<span>`s when the file's language has a lexer
  ## profile, and as the ONE text node it has always been when it does not.
  ## The seam this function reserved was used exactly as described: the spans
  ## arrive on `SourceLine.tokens`, already computed at export time by
  ## `source_highlight`, and nothing around them moved. Still no library, and
  ## still no JavaScript.
  ##
  ## The fallback is the honest half. A language with no profile, and an
  ## instruction-level session where there is no source and no lexer applies,
  ## both render plain — never mis-tokenised by whichever lexer happened to be
  ## available. A Solidity lexer over Noir would produce confident nonsense.
  ##
  ## A line also carries what the recording says about its CONTROL FLOW: the
  ## passes in which it sits inside a branch that was evaluated and not taken,
  ## as `nt-i*` classes plus `ntnow` for the session's own pass. Nothing is
  ## decided here — `flow_view.notTakenPasses` owns the claim and its header
  ## owns the argument for when it may be made — and nothing is stamped: the
  ## classes are re-derived from the pane on every render, so a hydrated
  ## `renderPanes` that replaces this pane's `innerHTML` gets them again rather
  ## than losing decorations it never applied.
  ##
  ## `data-line` and the element `id` carry the line's stable identity
  ## (`session_view.lineAnchor`), derived from the file path and the line
  ## number rather than from render order. That id is what an inline value
  ## overlay, a deep link and a scroll-into-view will all address. The overlay
  ## slot itself is rendered when a line carries annotations and is empty in
  ## everything this milestone ships — the point is that adding one is a
  ## producer change, not a restructuring of this function.
  # ## TWO KINDS OF ROW, ONE RENDERER
  #
  # A pane at `srcUnverified` that CARRIES DOCUMENTS is an instruction listing —
  # the program counters the recording holds, one row per step — and it goes
  # down the same path everything below draws. That is the point rather than a
  # convenience: the current-position fill, the `▶` in its own `.p` cell, the
  # `aria-current` on the row, the stable anchors and the windowing are the
  # marks this pane owes a reader, and an instruction listing that re-drew them
  # would be an imitation free to drift from the original. Going through this
  # function is what makes "the position is marked the same way" a property of
  # the code rather than a claim about it — including the `.p`/`.m` split a
  # sibling landed so the branch glyph could not displace the position glyph.
  #
  # What differs is what the pane says ABOVE the rows: source gets a tab strip
  # naming its files, a listing gets a caption naming its columns and the
  # bytecode object its counters index, and the listing keeps the stated reason
  # for having no source — beside the rows now, rather than instead of them.
  #
  # `srcUnverified` with NO documents is unchanged and is still a state this
  # route has: a transaction whose trace has not been recorded yet, and any
  # recording whose instruction stream the tree does not publish. It renders the
  # reason and the supply-sources action, exactly as before.
  #
  # AND SO IS `srcUnverified` WITH DOCUMENTS THAT ARE NOT A LISTING. The test
  # used to be `documents.len > 0`, which is not a test for "these rows are an
  # instruction listing" — it is a test for "there are rows". Handed a pane at
  # `srcUnverified` whose documents were SOURCE, this function drew a
  # `.src.instr` grid, under a FILE TAB STRIP, over syntax-highlighted program
  # text, beneath a paragraph saying no source is published for the code that
  # ran. Four channels, each contradicting the next, on the one screen whose
  # whole job is to say what fidelity a reader is getting. The
  # `tests/tdebugpanes.nim` case that asserts "nothing pretending to be code"
  # had not compiled since the day it landed, so nothing said so.
  #
  # `session_view.ListingPath` is what makes the disagreement unreachable.
  # `instruction_listing.listingDocument` is the only producer of listing rows
  # and files every one of them under that path; `session_project`'s live branch
  # decodes the island by the same name. So the pane's own documents answer what
  # they are, and the answer is the one the producers already gave — rather than
  # a count, which any pane can satisfy.
  #
  # What the other branch then means is what `srcUnverified` has always meant:
  # the recording steps, and there is no text this page is entitled to show.
  # Unverified source is not a weaker kind of source. Rendering it would be the
  # pane vouching for bytes nothing verified, which is the exact claim this
  # availability exists to withhold.
  #
  # AND THE TEST IS ON THE DOCUMENT, NOT ON THE PANE, WHICH IS WHAT LETS ONE
  # PANE HOLD BOTH. It used to require `availability == srcUnverified` as well,
  # and that was exact while a pane was one rung for a whole session. It stopped
  # being exact when the ladder became a union for a partly-positioned recording
  # (`demo_session.withListingBesideSource`): that pane is `srcSourceLevel`, it
  # carries 32 Noir files AND the recording's 459 program counters, and which
  # kind of rows are in front of a reader is a question about the document they
  # are looking at. The availability is still consulted — a pane at `srcAbsent`
  # showed no code before this and shows none now — but it no longer decides
  # what a document IS.
  let listing = p.documents.len > 0 and
                p.availability in {srcUnverified, srcSourceLevel} and
                activePath(p) == ListingPath
  if p.documents.len == 0 or
     (p.availability != srcSourceLevel and not listing):
    # The head FIRST, and outside `.srcnone`. A reader asking "where is this
    # stopped" gets the answer before the explanation of why there is no text to
    # put it on, and `.srcnone`'s prose block is byte-identical to what it was.
    # Concatenated rather than emitted from one `ui:` block with two roots, for
    # the reason `renderAnnotations` gives: two roots are wrapped in an
    # anonymous `div` that nothing asked for.
    let none = ui:
      tdiv(class = "srcnone"):
        p(class = "empty-overlay"):
          text (if p.reason.len > 0: p.reason
                else: "No source is published for the code this transaction ran.")
        if p.availability == srcUnverified:
          p(class = "empty-overlay"):
            text "Stepping continues at instruction level."
          # A CONTROL THAT CANNOT ACT HAS TO SAY SO AS A CONTROL. This button
          # was a bare `<button class="btn ghost sm">` with no handler, href,
          # form, `data-action` or `aria-disabled`, on a route that ships no
          # script at all — so it promised the one thing this page cannot do,
          # in the live style, directly under the sentence explaining the
          # limitation it claimed to lift. vd10-r1's adversarial reviewer on
          # `debugger--testnet/wide/light` named it the weakest element on the
          # screen and it is the only control here that hid its incapacity:
          # every one of the eight stepping buttons already carries
          # `aria-disabled="true"` with a bespoke reason, and so do Share and
          # the download.
          #
          # Same three channels the stepping controls use, and the long comment
          # on `renderControls` argues for them: `.disabled` carries the
          # disabled surface, foreground and `cursor:not-allowed`;
          # `aria-disabled` puts the same fact on the accessibility tree; the
          # `title` names the move AND what it is waiting for.
          #
          # `aria-disabled` and NOT the `disabled` attribute, for the reason
          # given there: a `disabled` button leaves the tab order and in
          # several browsers stops showing its own tooltip, so the one channel
          # that explains WHY it is inert would be unreachable exactly for the
          # readers who most need it.
          #
          # NOT DELETED, though the tx-detail precedent argued for deleting the
          # analogous one. vd9-r2's L5 withdrew a P1 about an absent
          # `supply an ABI` action on the grounds that a control which would be
          # inert even in a product that accepted ABIs is the "retry that
          # cannot succeed" §1 forbids, and that the note naming the gap is the
          # honest render. That reasoning turns on the subject having no raw
          # bytes to decode. Here the gap is real and general — this trace runs
          # at instruction level because no source is published for it — so the
          # route is a thing the product genuinely intends and does not yet
          # have. An inert control that states what it waits for says that; a
          # deleted one says the limitation has no route out at all, which
          # would be the page claiming something worse than the truth.
          # THE REASON NAMES NO MECHANISM, and the first version of it was
          # FALSE. It said "this route ships no client script, so there is
          # nowhere to upload them". That is true of the `just export` build the
          # capture harness photographs — `client/dist` contains zero `.js` —
          # and FALSE of the build a visitor reaches: `flake.nix` builds the
          # deployable site with `-d:hydrationBundle=/assets/hydrate.js` and
          # serves it on this exact route. vd10-r2's adversarial reviewer caught
          # it in the same report that confirmed the control itself was fixed.
          #
          # So a commit made to stop a control claiming something it could not
          # support shipped a sentence that misattributed its own cause on the
          # only build that matters. The lesson is narrower than "check your
          # facts": an explanation that names a BUILD-DEPENDENT mechanism is a
          # claim about an artefact, and the artefact the campaign photographs
          # is not the artefact the visitor loads. What is true on every build is
          # that the product has no route to accept sources yet, so that is all
          # this says.
          button(class = "btn ghost sm disabled",
                 `aria-disabled` = "true",
                 title = "BlockTracer cannot accept supplied sources yet. " &
                         "Stepping continues at instruction level in the " &
                         "meantime."):
            text "Supply sources"
    return renderPositionHead(pos) & none
  # ADDRESSED IN PLACE, not copied: `activeDocument` returns the document by
  # value, and a Cairo transaction's listing is tens of thousands of lines,
  # copied on every stop.
  let docIndex = activeIndexOf(p)
  template doc: untyped = p.documents[docIndex]

  # THE SHORTEST TAIL OF EACH PATH THAT IS STILL UNIQUE, and it is a real defect
  # this fixes rather than a tidy-up.
  #
  # The strip used to label a tab with `d.path` entire. On the demo fixture that
  # is `src/shield.nr` and it reads well. On the first REAL source bundle — the
  # 32 Noir files of Aztec's FeeJuice, keyed at the absolute CI paths the
  # container interned — each label is 96 characters like
  # `/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr`,
  # every one wraps to two lines, and the strip took roughly six sevenths of the
  # pane. The source the whole page exists to show was four visible lines at the
  # bottom. A tab strip that crowds out the document is not a smaller version of
  # a tab strip.
  #
  # Not the basename, which would be wrong rather than merely short: a real Noir
  # bundle has `std/field/mod.nr` and `std/hash/mod.nr` in it, and two tabs both
  # labelled `mod.nr` is a control a reader cannot use. So each label grows by
  # whole path segments until nothing else in the set shares it, which gives
  # `avm.nr` where that is unambiguous and `field/mod.nr` where it is not. The
  # full path stays on `title`, and the anchor is unchanged: this renames the
  # LABEL and nothing about identity.
  #
  # A MOVE PATH'S DIRECTORY IS AN ACCOUNT ADDRESS, 66 characters of hex, and two
  # packages publishing a module of one name (Sui's `price_feed` at two
  # addresses) leave the address as the only segment that tells them apart. The
  # whole label was then ~90 characters, wider than the strip at desktop widths,
  # so the marked tab could not be on screen. Such a segment is shortened IN THE
  # LABEL to its first and last four digits — `0xa5b1…fec9/bytecode/price_feed.mvb`
  # — unless that would make two labels equal. Only a DIRECTORY segment of 16 or
  # more hex digits is touched: no other chain's paths have one, and a file name
  # that is a hash (a Starknet `<class hash>.casm`) is left whole.
  func shortHexDirs(label: string): string =
    var segs = label.split('/')
    for i in 0 ..< segs.len - 1:
      let s = segs[i]
      if s.len >= 18 and s.startsWith("0x") and s[2 .. ^1].allCharsInSet(HexDigits):
        segs[i] = s[0 .. 5] & "…" & s[^4 .. ^1]
    segs.join("/")

  func tabLabel(path: string; all: seq[string]): string =
    let segs = path.split('/')
    var full = path
    for take in 1 .. segs.len:
      let tail = segs[segs.len - take .. ^1].join("/")
      var shared = 0
      for other in all:
        let os = other.split('/')
        if take > os.len: continue
        if os[os.len - take .. ^1].join("/") == tail: inc shared
      if shared == 1:
        full = tail
        break
    let short = shortHexDirs(full)
    if short == full: return full
    # The shortened label must still be unique, or it is a control a reader
    # cannot use: compare it with every other path's shortened form.
    for other in all:
      if other != path and shortHexDirs(other).endsWith(short): return full
    short

  proc tabStrip(activePath: string): string =
    ## The strip, rendered once PER PANEL with that panel's own tab marked.
    ##
    ## Emitting it per panel is what lets the active tab be correct for N
    ## documents with no JavaScript and no per-document CSS. The alternative —
    ## one shared strip corrected by `:target ~` selectors — can only reach the
    ## first and last tab, which is why `renderStack` gets away with it for a
    ## two-pane stack and why it would silently mismark a four-file bundle.
    ##
    ## AN INSTRUCTION LISTING GETS A CAPTION INSTEAD, and not a one-tab strip.
    ## A tab strip answers "which of these files am I looking at", and a listing
    ## is one bytecode object, so the strip would be a control with one option
    ## and nothing to say. The caption answers the question a listing actually
    ## raises — what are these columns, and what are these counters offsets
    ## into — which is the difference between a grid of hex and a disassembly.
    ##
    ## THE TEST IS THE PANEL'S OWN PATH AND NOT THE PANE'S CAPTION. It read
    ## `p.listingCaption.len > 0`, which is a fact about the RECORDING, and on a
    ## union pane that is true while a Noir file is on screen — so the 32 source
    ## documents would each have lost their tab strip to a caption describing a
    ## bytecode object none of them is. `tabStrip` is called once per panel with
    ## that panel's own path, so the panel can answer for itself.
    # A LISTING-ONLY PANE GETS THE CAPTION AND KEEPS THE STACK'S HEADER; A
    # LISTING BESIDE SOURCE GETS BOTH THE STRIP AND THE CAPTION.
    #
    # The argument for the caption is unchanged and is in this proc's header: a
    # tab strip answers "which of these files am I looking at", and a listing on
    # its own is one bytecode object, so a one-tab strip would be a control with
    # one option. What changed is that the strip is now also the pane's HEADER
    # (`renderLayout` gives `paneEditor` no `lm_header` when it draws one), and
    # a panel that replaces it with a caption leaves the pane with no name at
    # all. `editorKeepsStackHeader` is the other half of this decision and the
    # two have to agree; it is asserted in `test_debug_route`.
    #
    # On a UNION pane the caption is emitted under the strip instead of in place
    # of it. Measured on `/aztec-testnet-frames/tx/0x006894…`: targeting the
    # listing document dropped the header, so the Code pane lost its title on
    # one of its own tabs — journey 01 counted four pane titles where it
    # requires five.
    let listingPanel = activePath == ListingPath and p.listingCaption.len > 0
    if listingPanel and p.documents.len <= 1:
      return ui:
        p(class = "instrcap"): text p.listingCaption
    var allPaths: seq[string]
    for di in 0 ..< p.documents.len: allPaths.add p.documents[di].path

    # ONE ROW, AND THE OVERFLOW IS A DROPDOWN MENU.
    #
    # The strip used to wrap. On the 32-file FeeJuice bundle it wrapped to SEVEN
    # rows at 1280 (172px of a 672px pane — a quarter of the document's height
    # spent on chrome), six at 1440 and five at 1920. That is the defect: a tab
    # strip is a way IN to the document beneath it, so a strip that displaces the
    # document has inverted its own purpose, and capping its height only bounded
    # how much it could take rather than stopping it taking it.
    #
    # THE FIRST FIX MADE THAT WORSE IN ITS OPEN STATE AND THAT IS WHY THIS ONE
    # EXISTS. The row stopped wrapping — it scrolls — and the wrapped grid became
    # a DISCLOSURE the reader unfolds. Measured on the same bundle: unfolding it
    # produced EIGHT rows and 196px at 1280, against the seven rows and 172px
    # that were reported as the defect. A control whose open state is bigger than
    # the bug is not a fix with a switch on it; the reader who opens it is back
    # in the layout they complained about, having asked for it. The report was
    # "we should have a drop down menu for the tabs that don't fit", and a menu
    # is the thing a disclosure is not: it OVERLAYS the document instead of
    # displacing it, so opening it moves nothing on the page.
    #
    # THE MENU IS THE STRIP. This is the whole design and it is what makes the
    # markup objection to a menu — recorded here, and correct about the form it
    # was aimed at — not apply to this one.
    #
    #   A second `<nav>` listing the files would cost a SECOND copy of the
    #   anchors, and the strip is rendered once per panel over 32 panels, so the
    #   duplicating form costs 1024 extra anchors on a page that already carries
    #   every line of every document.
    #
    #   THAT ESTIMATE WAS RIGHT ABOUT THE COUNT AND IT IS WORTH SAYING WHAT THE
    #   COUNT IS WORTH, because "1024 extra anchors" reads like a verdict and is
    #   only a quantity. Measured on the built page: it is 4.04 MB, its 1024 tab
    #   anchors are 233,856 bytes of it, and they average 228 bytes each — most
    #   of that the interned CI path repeated in `href` and `title`. So a
    #   duplicating menu is +5.8% of the page's bytes and a DOUBLING of its tab
    #   markup, on the largest page the site serves. Not the catastrophe the bare
    #   count suggests, and not nothing either: it is a real cost that buys
    #   nothing, which is the reason to decline it rather than the size of it.
    #
    #   So nothing is duplicated. There is ONE `<nav class="srctabs">` per panel
    #   holding one anchor per document, exactly as before, and the open state is
    #   that same element laid out as a vertical overlay panel — `position`,
    #   `flex-direction` and a surface, which is CSS over markup that already
    #   exists. The anchor count is UNCHANGED at 1024, and the page's markup
    #   grows by the length of the trigger's label and nothing else.
    #
    #   WHICH IS WHY THE MENU HOLDS EVERY FILE AND NOT ONLY THE OVERFLOW. The
    #   report said "the tabs that don't fit", and a menu holding only those
    #   would be the smaller thing — but only against the DUPLICATING form,
    #   where every item in it is a second copy and fewer items is less copying.
    #   Here there are no copies to count, so the cheaper menu and the complete
    #   one are the same menu. And CSS cannot know what fits: a static split
    #   would have to be sized for the narrowest width the debugger supports and
    #   would then hide, at 1920, files there was room for — a menu that is
    #   wrong about its own name in the direction that costs the reader.
    #
    #   It also settles the second objection by construction rather than by
    #   care. `tools/journeys/lib/frame.mjs` and `lib/probe.mjs` read
    #   `.srctab.on` with `querySelector`, on the assumption that exactly one
    #   exists per visible panel — an assumption a duplicating menu breaks the
    #   moment it lists the active file too. One element cannot disagree with
    #   itself: there is one marked tab because there is one list, in the closed
    #   state and the open one, and neither reader needed changing.
    #
    # WHY A CHECKBOX AND NOT `<details>`. `:target` is already spent on choosing
    # the document, so the open state cannot be a fragment; and a `<details>`
    # that must show its contents while CLOSED depends on overriding the UA's
    # own hiding, which is exactly the kind of thing that differs between
    # engines. A checkbox with a `<label>` is the plain CSS-only toggle this
    # codebase already uses for the shortcut presets, and it is a real form
    # control, so it is focusable and operable from the keyboard for free — and
    # the menu's items are the same real links they are in the row, so the whole
    # control is reachable by Tab without a line of script.
    #
    # IT IS EMITTED ONLY WHEN THE ROW CANNOT BE ASSUMED TO HOLD THE BUNDLE.
    # Measured on the narrowest viewport the debugger is designed for: at 1280
    # the strip is 520px and the 32 tabs measure 3623px unwrapped, so a tab
    # averages ~113px and about four of them fit. Below that count the menu would
    # open onto the row the reader is already looking at — a control with nothing
    # to do — so the small demo bundles do not get one.
    const tabsOneRowFits = 4
    let allId = "srcall-" & docAnchor(activePath)
    # BUILT AS STRINGS AND `raw`-ed IN, not written as a top-level `if` inside
    # the `ui:` body — that form evaporates, which `renderPresetChooser` in
    # `shortcut_list.nim` records having shipped twice.
    var toggle, opener = ""
    if p.documents.len > tabsOneRowFits:
      toggle = ui:
        input(class = "srcallt", `type` = "checkbox", id = allId)
      opener = ui:
        label(class = "srcall", `for` = allId, role = "button"):
          # `role="button"` is load-bearing rather than decorative: journey
          # `12-a-clickable-surface-shows-the-hand` counts every element that
          # computes `cursor:pointer` and has no clickable ancestor as an
          # orphan, and requires zero of them. A bare `<label>` matches none of
          # its selectors; with the role it is a subject of that sweep instead
          # of a violation of it.
          #
          # THE CARET IS TEXT, and the two states name themselves rather than
          # relying on it: a caret alone says "there is more here" and says
          # nothing about what, and this control's whole job is to name the
          # thing the row could not show. `▾`/`▴` is the same register as the
          # position mark's `▶` and the listing's `·` — glyphs this pane already
          # spends, not an icon system this layer would have to import.
          span(class = "srcallmore"):
            text "All " & $p.documents.len & " files ▾"
          span(class = "srcallless"): text "Close ▴"
    # CONCATENATED, NOT A TWO-ROOT `ui:` BLOCK. A block with two roots is
    # wrapped in an anonymous `<div>`, and that wrapper would become
    # `.srcdoc`'s only child — the panel is a flex COLUMN whose strip is
    # `flex:0 0 auto` and whose listing is `flex:1 1 0`, and both would be
    # measuring against the wrapper instead. `renderSource`'s own `wrap` and
    # the rail that used to sit beside it both record the same hazard.
    let caption =
      if not listingPanel: ""
      else: (block:
        ui:
          p(class = "instrcap"): text p.listingCaption)
    let strip = ui:
      # `lm_header` ON THE STRIP, AND THE STRIP IS NOW THE PANE'S ONLY HEADER.
      #
      # The Code pane used to carry TWO strips: GoldenLayout's, holding one tab
      # reading "CODE", and this one below it, holding the file names drawn as
      # bold text by rules of BlockTracer's own. A reader reported both halves —
      # the label is a heading the product does not need, and the file names
      # "should become standard tabs". They are the same finding twice: in
      # CodeTracer the editor stack's tabs ARE the open files, so a pane title
      # over a second, differently-drawn file strip is one strip too many and
      # the wrong one is the real tab.
      #
      # So `renderLayout` renders no `.lm_header` for `paneEditor` (see its
      # `lnPane` arm) and this strip takes the class instead. It stays INSIDE
      # the document panel, rendered once per panel, because that is what keeps
      # the active tab correct for N documents with no JavaScript — the long
      # argument at the top of this proc. Exactly one panel is displayed, so
      # exactly one strip is, and it lands at the top of the pane where the
      # other panes' tabs are.
      #
      # `class="srctabs"` STAYS EXACTLY THAT, alone in its attribute. Four suites
      # match the literal `class="srctabs"` — `test_instruction_listing` asserts
      # it occurs zero times over a listing and more than zero over source, and
      # `test_chain_provenance` asserts its absence — so appending a modifier to
      # it would fail one of them and silently make the other two vacuous. The
      # scrolling behaviour therefore goes on `.srctabs` itself and the new
      # parts get a wrapper of their own.
      tdiv(class = "srcstrip lm_header"):
        raw toggle
        nav(class = "srctabs"):
          for di in 0 ..< p.documents.len:
            template d: untyped = p.documents[di]
            # `ct-tab` is APPENDED, never prepended: `test_debug_route` matches
            # the literal `class="srctab`, so the first class stays put. The nav
            # above keeps `class="srctabs"` alone, for the four suites named there.
            #
            # THIS IS THE ONLY TAB STRIP STILL DRAWN BY BLOCKTRACER'S OWN RULES.
            # The pane tabs are already CodeTracer's `lm_tab` (golden_layout) and
            # the frame selector is deliberately its BUTTON component
            # (`ct-button-image-md-secondary`, asserted in test_debug_route),
            # because a frame control is a control and not a tab. So of the
            # "three idioms in one screenshot" the first review round found, this
            # strip was the only one that was a divergence rather than a choice.
            #
            # `data-selected` as well as `.on`: tab.styl carries the selected
            # treatment on the attribute and `.on` is BlockTracer's spelling, so
            # emitting both leaves neither side's rules dark.
            #
            # `lm_tab` / `lm_title` / `lm_active`, which is the whole of what
            # "standard tabs" costs: those three classes are what
            # `golden_layout.styl` draws a tab with, the port emits its rules
            # verbatim, and `.lm_active` is a REAL class here rather than the
            # `btdefault` stand-in `renderStack` needs — this strip is rendered
            # once per panel with that panel's own tab marked, so the active tab
            # is known at render time and no `:target` substitution is involved.
            #
            # `.on` and `data-selected` are kept beside them. `.on` is
            # BlockTracer's spelling and three journeys read `.srctab.on`;
            # `tab.styl` carries the design system's selected treatment on the
            # attribute. Emitting all three leaves no side's rules dark.
            a(class = "srctab lm_tab ct-tab" &
                      (if d.path == activePath: " on lm_active" else: ""),
              href = "#" & docAnchor(d.path),
              title = d.path,
              `data-selected` = (if d.path == activePath: "true" else: "false")):
              span(class = "lm_title"): text tabLabel(d.path, allPaths)
        raw opener
    strip & caption

  proc body(d: SourceDocument): string =
    ## One document's lines, plus the notice when the pane opens part-way in.
    ##
    ## `isListing` IS PER DOCUMENT AND NOT THE PANE'S. This read the outer
    ## `listing` flag, which names the ACTIVE document, and on a union pane that
    ## would have stamped `.src.instr` on 32 Noir files whenever the reader was
    ## standing on a program counter — and told them their source was "Steps
    ## 1–83". The class drives the listing's monospace grid and `.src.instr
    ## .srcline` is what journey 10 counts, so getting it from anywhere but the
    ## document in hand is how one pane's rows come to be described as another's.
    let isListing = d.path == ListingPath
    let first = (if d.lines.len > 0: d.lines[0].number else: 1)
    ui:
      tdiv(class = "src" & (if isListing: " instr" else: "")):
        # THE NOTICE, AND THE ONE REDUCTION LEFT TO ANNOUNCE.
        #
        # The session pane no longer takes a window: `source_document
        # .openAtCurrent` is gone and `pages/debug.nim` and `hydrate/hydrate.nim`
        # both render every line of every document. So on the debug route this
        # branch is now silent, which is the whole of the change a reader asked
        # for — "Showing from line 71" over an 83-line file whose first 70 lines
        # were dropped.
        #
        # It is NOT deleted, because there is still a caller that genuinely
        # narrows: `ssr.featuredSession` calls `windowAround(radius = 12)` for the
        # home page's embedded session, which is a fixed-height box with no
        # scrollbar to reach the position with. That reduction is real, so it is
        # announced — §13's rule that a reduction is announced rather than silent
        # — and the honest banner is the part this pane always got right. What was
        # wrong was the reduction underneath it, not the sentence about it.
        if d.totalLines > d.lines.len and d.lines.len > 0:
          # `servedWindow`: an over-long document on the served page, cut at
          # either end. Said with the whole length and where the rest is.
          let last = d.lines[^1].number
          tdiv(class = "srcfrom"):
            text (if isListing: "Steps " else: "Lines ") & $first & "–" & $last &
                 " of " & $d.totalLines &
                 ", around where the session is stopped. The whole file is " &
                 "drawn when the session starts."
        elif first > 1:
          let last = d.lines[^1].number
          tdiv(class = "srcfrom"):
            # THE SENTENCE WAS REWRITTEN TWICE OVER, FOR TWO SEPARATE FAULTS.
            #
            # It read: "Showing from line 71 — the session's position is below,
            # and the lines above it are not in this window." A reader reported
            # it as copy addressed to whoever wrote the windower rather than to
            # anyone reading the page: it describes what the reduction did to
            # the document instead of telling a visitor what is in front of
            # them, and "not in this window" is the implementation's own word
            # for it.
            #
            # And by the time that was reported it was also WRONG. The clause
            # was written when the only windower was `openAtCurrent`, which
            # dropped every line ABOVE the position — so the position really was
            # below the notice. That windower is gone. The one remaining caller
            # is `ssr.featuredSession`'s `windowAround(radius = 12)`, which takes
            # `radius` lines on EITHER side, so the position is in the MIDDLE of
            # what is shown, not below it. The home page has been telling
            # visitors to look below a marker that is centred in the box.
            #
            # A range rather than a start, because a range is what a reader can
            # act on — it maps the excerpt onto the full file they can open —
            # whereas "from line 71" leaves the extent unstated. §13's rule that
            # a reduction is announced rather than silent is satisfied more
            # completely by naming both ends of it.
            #
            # Still named in the unit the rows are actually in: `line` is the one
            # word the instruction listing has spent four paragraphs explaining
            # it does not have.
            if isListing:
              text "Steps " & $first & "–" & $last &
                   ", centred on where the session is stopped."
            else:
              text "Lines " & $first & "–" & $last &
                   ", centred on where the session is stopped."
        # By index and in place: `for ln in d.lines` copies each line object
        # on the JS backend, and a CASM listing has tens of thousands.
        for lnIndex in 0 ..< d.lines.len:
          template ln: untyped = d.lines[lnIndex]
          tdiv(class = "srcline" &
                       (if ln.current: " cur" else: "") &
                       (if ln.executed: " hit" else: "") &
                       (if ln.breakpoint: " bp" else: "") &
                       # THE DEBUG MAP'S ANSWER, MARKED AS THAT AND NOT AS
                       # EVIDENCE. See `SourceLine.compilerAttributed`. A class
                       # of its own rather than a variant of `hit`: the step is
                       # real and the gutter dot is earned, so this ADDS a
                       # qualification instead of withdrawing a measurement.
                       (if ln.compilerAttributed: " cattr" else: "") &
                       notTakenClasses(ln.notTaken, p.flow.selected) &
                       ranClasses(ln.ran, p.flow.selected),
               id = ln.anchor, `data-line` = $ln.number,
               # THE POSITION ON THE ACCESSIBILITY TREE, which it was not on at
               # all. Every visual channel this row carries for "you are here" —
               # the fill, the rail, the position ink, the `▶` — is a paint, and
               # a reader who gets the DOM and not the pixels had no way to tell
               # the current line from any other. `aria-current` is the one
               # attribute that means exactly this.
               #
               # Valued on EVERY row rather than emitted on one, because the DSL
               # emits an attribute whose value is dynamic unconditionally, and
               # `false` is the ARIA spelling of "does not represent the current
               # item" — the same pattern `renderControls` uses for
               # `aria-disabled`. It also makes the fact countable in both
               # directions: a suite can assert one `true` AND that the rest are
               # `false`, which an absent attribute cannot distinguish from a
               # renderer that stopped emitting it.
               `aria-current` = (if ln.current: "true" else: "false")):
            # The block rail. Emitted only on a line that carries a claim, and
            # shown only in the passes where it holds, so a run of untaken lines
            # draws one continuous edge — which is what makes the region read as
            # a BLOCK the execution skipped rather than as a few unrelated dim
            # rows. It is the desktop feature's actual subject: `else { … }`, not
            # `else`.
            #
            # An absolutely positioned child rather than a border on the row,
            # because the row's border is already the current-position rail and
            # a line can be both — the demo's line 32 is where the session
            # stands AND the arm two earlier passes declined. Two edges side by
            # side state two facts; one edge fought over by two rules states
            # whichever rule was written last.
            # THE ATTRIBUTION MARK, AND IT IS AN ELEMENT RATHER THAN AN
            # ATTRIBUTE ON THE ROW.
            #
            # It was `data-compiler-attributed` valued on every row, for
            # `aria-current`'s reason — countable in both directions. Two things
            # were wrong with that. It changed the markup of EVERY line of every
            # page, which three exact-string assertions in `test_debug_route`
            # correctly caught and which is ~30 bytes times every line times 348
            # pages on a product whose page weight is already a finding. And the
            # `aria-current` argument does not carry over: `false` is ARIA's own
            # spelling of "not the current item", whereas a `data-` attribute
            # reading `false` on every unmarked row is a claim nobody asked for.
            #
            # An element emitted only where the mark holds is the idiom this row
            # already uses for the two branch rails immediately below, and it
            # carries the ACCESSIBLE NAME the attribute could not: a reader who
            # gets the DOM and not the pixels is told what the mark means rather
            # than left to look up an attribute. Countability survives — the
            # marked rows are `.cattr` on the row and `.cattrmark` inside it, and
            # the unmarked total is the `srcline` count minus that.
            if ln.compilerAttributed:
              span(class = "cattrmark",
                   `aria-label` = "this position is where the compiler keyed " &
                                  "the code, not necessarily where it ran"):
                text "?"
            if ln.notTaken.len > 0:
              span(class = "ntbar")
            # The affirmative rail. Same position as `.ntbar` and never at the
            # same time as it: a line cannot both run and not run in one pass,
            # and only one pass is displayed at a time, so the two block marks
            # are mutually exclusive by construction rather than by z-order.
            if ln.ran.len > 0:
              span(class = "rnbar")
            # THE POSITION GETS A COLUMN OF ITS OWN, and this is the fix for a
            # defect the stylesheet had already MEASURED and filed: "`▶` is
            # never painted anywhere in the corpus" (Q18, recorded in
            # `debugger_css.nim` beside `.srcline.cur .mt,.srcline.cur .mn`).
            #
            # The cause is structural rather than cosmetic. `.m` is ONE glyph
            # cell asked to answer two independent questions — "what does the
            # recording say about this line" (`·` steppable, `⊙` ran in this
            # pass, `⊘` did not) and "is the session standing here" (`▶`) — and
            # CSS resolves the collision by hiding one of them:
            # `.srcline.ntnow .mg{display:none}` and
            # `.srcline.rnnow .mg{display:none}`. The line the session is
            # stopped at is, structurally, also the arm that ran in the
            # displayed pass — the demo fixture's `shield.nr:32` is exactly
            # that, and it is the flagship view — so `.mg` is hidden on the one
            # row whose glyph matters most, on every page that has one. The
            # position glyph was not merely losing a contrast fight; it was not
            # drawn.
            #
            # Two cells, two questions, no contention. `.p` carries the
            # position and NOTHING else, so no branch rule can reach it and no
            # future one can: they select `.mg`, `.mn` and `.mt`, which are all
            # inside `.m`. This is the "channel the branch mark does not contend
            # for" the fix has to be, and it is a channel rather than a
            # re-tinting — `672dfc4` already spent the colour channel, giving
            # the current line's `⊙`/`⊘` the position ink to lift them off the
            # band, which fixed a contrast floor and left the current line with
            # a branch glyph WEARING position ink and no position glyph at all.
            # That rule stays; it is about legibility on the band. This is about
            # which fact is being stated.
            #
            # Emitted on EVERY row and not only the current one. A cell that
            # appeared only where the session stands would shift that row's code
            # text right by its own width relative to every other row, and a
            # listing whose current line is the one line that does not align is
            # a worse artefact than one with no marker. It is also why the width
            # cannot be widened on `.cur` alone.
            #
            # ## AND IT IS WHAT OPENS THE PANE AT THE POSITION ON A PAGE WITH NO
            # ## SCRIPT
            #
            # `source_document.openAtCurrent` used to do that by DELETING every
            # line above the position and having `.srcfrom` announce the loss —
            # "Showing from line 71 …" — because "the pane has no JavaScript to
            # scroll with". A browser will scroll a focused element into view
            # before it paints, and it needs no script to do it, so the position
            # cell takes `tabindex="-1"` and `autofocus` and the whole file
            # stays. `source_document.nim` carries the full account.
            #
            # ON THE POSITION CELL AND NOT ON THE ROW because the DSL emits a
            # named attribute unconditionally, and `autofocus` is an HTML boolean:
            # `autofocus="false"` is TRUE, so a row-level attribute would autofocus
            # every row and the browser would honour the FIRST — line 1, which is
            # the defect inverted. `.p` is already the only cell whose CONTENT is
            # conditional on `ln.current`, so the branch exists here and costs
            # nothing. It is also the correct target on its own terms: `.p` is the
            # position marker, leftmost in the row, so scrolling it into view
            # scrolls the row into view.
            #
            # `tabindex="-1"` and NOT `0`, for the reason `renderControls` gives
            # for preferring `aria-disabled` to `disabled`: the tab order belongs
            # to the controls a reader operates, and a source row is not one. `-1`
            # is focusable programmatically and by `autofocus`, and unreachable by
            # Tab, which is exactly the pair wanted.
            #
            # `aria-label` because the accessible name of this cell would otherwise
            # be the glyph `▶`, and `autofocus` means a screen reader lands on it
            # at page load. The row's own `aria-current="true"` states the fact for
            # a reader walking the DOM; this states it for the reader dropped here.
            if ln.current:
              span(class = "p", tabindex = "-1", autofocus = "autofocus",
                   `aria-label` = "the session is stopped on line " & $ln.number):
                text "▶"
            else:
              span(class = "p"): text " "
            # THE BREAKPOINT GUTTER. The line number is the target, because it
            # is the gutter a reader already points at and the conventional
            # place the gesture lives in every debugger that has one.
            #
            # The interactive attributes are emitted ONLY on a live pane
            # (`breakpointsEnabled`). On the static export this stays exactly
            # the span it has always been: a served page has no engine, so a
            # focusable `aria-pressed` control there would announce itself to a
            # screen reader as a toggle and then do nothing.
            #
            # `aria-pressed` and not `aria-checked`: this is a toggle button,
            # and it is valued on EVERY interactive line rather than emitted on
            # the marked ones, for the reason `aria-current` above is — so a
            # suite can count the `true`s AND the `false`s, which an absent
            # attribute cannot distinguish from a renderer that stopped
            # emitting it.
            #
            # Keyboard operation is NOT free here and is not assumed. This is a
            # `span`, so neither Enter nor Space fires a click on it — the
            # lesson `bindGestures` records against `role="button"` rows. The
            # role and the tabindex make it reachable and announced; the
            # `keydown` handler in `hydrate.bindBreakpointGutter` is what makes
            # it operable, and the two are a pair.
            if p.breakpointsEnabled:
              span(class = "n",
                   role = "button",
                   tabindex = "0",
                   `aria-pressed` = (if ln.breakpoint: "true" else: "false"),
                   `aria-label` =
                     (if ln.breakpoint: "Remove breakpoint on line "
                      else: "Set breakpoint on line ") & $ln.number):
                text $ln.number
            else:
              span(class = "n"): text $ln.number
            # The gutter marker, and — on a line inside a branch that was
            # evaluated and not taken — the SECOND glyph that replaces it in the
            # passes where that is true.
            #
            # Two glyphs in the markup and one on screen, for the reason the
            # iteration counter carries one span per pass: CSS can change which
            # element is shown and cannot rewrite text, so a single marker would
            # keep saying `·` ("you can stop here") on a line the displayed pass
            # never reached. The pair is emitted only for a line that carries a
            # claim, so an ordinary listing is byte-identical to before.
            #
            # It is a redundant channel and not the only one: the code text is
            # dimmed as well. Rubric A7 — the dimming alone would be a contrast
            # difference, which is the signal a reader with low vision, a bad
            # screen or a printed page loses first, and "did not run" is not a
            # decoration.
            span(class = "m"):
              # THREE STATES, THREE GLYPHS. `⊘` did not run in this pass, `⊙`
              # ran in this pass, and the ordinary marker underneath means the
              # pane is making no claim about this line — which is a real state
              # and not a default: an arm the recorder never instrumented, a
              # branch the session has not reached, a chain that went two ways.
              #
              # `⊙` and `⊘` are one glyph family — the same circle, with and
              # without the stroke through it — so the pair reads as one
              # question answered two ways rather than as two unrelated marks.
              # Neither is green or red: on this product the danger family means
              # a REVERTED execution, and a succeeded transaction with arms
              # painted in the failure colour would say the wrong thing louder
              # than the right one. Not taking a branch, and taking one, are
              # both ordinary control flow.
              #
              # `▶` IS NO LONGER ONE OF THEM. It moved to `.p` above, and with
              # it went the reason this cell ever had to choose: `·` and `▶`
              # were competing for one slot, so a steppable line the session was
              # standing on could say "you are here" or "you can stop here" and
              # not both, and a line with a branch claim said neither. Now the
              # current line states all three of its facts at once — it is
              # steppable, it ran in this pass, and the session is on it — which
              # is what was true all along.
              if ln.notTaken.len > 0 or ln.ran.len > 0:
                span(class = "mg"):
                  text (if ln.executed: "·" else: " ")
                if ln.notTaken.len > 0:
                  span(class = "mn"): text "⊘"
                if ln.ran.len > 0:
                  span(class = "mt"): text "⊙"
              else:
                text (if ln.executed: "·" else: " ")
            code(class = "t"):
              # No tokens means the language has no profile — render the line
              # as the ONE text node it was before highlighting existed. This
              # is the honest output for a file nothing here can lex, and for
              # an instruction-level listing where no lexer applies at all.
              if ln.tokens.len == 0:
                text ln.text
              else:
                for tok in ln.tokens:
                  # `tkPlain` carries whitespace and unremarkable identifiers.
                  # It gets no span: a wrapper that sets no colour is markup
                  # nobody reads, and it would roughly double the bytes of
                  # every source pane on the site.
                  if tok.kind == tkPlain:
                    text tok.text
                  else:
                    span(class = tokenClass(tok.kind)): text tok.text
            # Every value the trace recorded on this line, all on this row.
            # An empty `annotations` emits no `.ann` at all rather than an
            # empty one, so a line the flow window says nothing about costs
            # the markup nothing.
            if ln.annotations.len > 0:
              raw renderAnnotations(ln.annotations, p.flow.selected)

  # ONLY THE ACTIVE DOCUMENT CARRIES ROWS. Every other panel names its file and
  # says how long it is, and its rows are drawn when it is opened: hydration
  # makes the opened file the active one and re-renders (`hydrate.nim`,
  # `openDocument`). Measured 2026-11-25 over the built sites: an Aptos debug
  # page was 26,497,056 bytes, 22.5 MB of it the rows of 58 documents of which a
  # reader sees one at a time, and hydration's first paint rebuilt all of them
  # from the island regardless. Pre-rendering the unopened ones bought no
  # speed, and it put two Aptos pages and a Starknet one over Cloudflare Pages'
  # 25 MiB per-file limit (codetracer-pm #103). The island still carries every
  # document's text, so nothing a session can open is missing from the page.
  proc lazyBody(d: SourceDocument): string =
    let isListing = d.path == ListingPath
    let unit = (if isListing: " steps" else: " lines")
    ui:
      # A listing's panel says it is one (`instr`) whether or not its rows are
      # drawn yet, so a pane holding both kinds of document still names both.
      tdiv(class = "src" & (if isListing: " instr" else: "") & " srclazy",
           `data-lines` = $d.lines.len):
        p(class = "empty-overlay"):
          text d.path & ": " & $d.lines.len & unit &
               ", drawn when this file is opened."

  # The ACTIVE document is emitted LAST so that `.srcdoc.alt:target` can reach
  # forward and hide it. CSS has only a forward sibling combinator, and the
  # active document is the one every alternate has to be able to displace.
  var panels = ""
  # By index and in place, for the reason `doc` above is: each `d` would
  # otherwise be a copy of a whole document.
  for di in 0 ..< p.documents.len:
    template d: untyped = p.documents[di]
    if d.path == doc.path: continue
    let alt = ui:
      tdiv(class = "srcdoc alt", id = docAnchor(d.path), `data-path` = d.path):
        raw tabStrip(d.path)
        raw lazyBody(d)
    panels.addHtml alt
  let def = ui:
    # `data-path` carries the document's REAL path beside the anchor id.
    #
    # The id is `docAnchor(path)` — a mangled, URL-safe spelling (`src/main.nr`
    # becomes `D-src-main-nr`) chosen so it can be a fragment target. That
    # mangling is not invertible: `src/main.nr` and `src-main.nr` produce the
    # same anchor. A breakpoint has to name the file to the engine EXACTLY as
    # the trace interned it (see `live_breakpoints`'s header on the relative
    # path), so the unmangled path has to travel with the markup rather than be
    # reconstructed from the id.
    tdiv(class = "srcdoc def", id = docAnchor(doc.path), `data-path` = doc.path):
      raw tabStrip(doc.path)
      raw body(doc)
  panels.addHtml def
  # CONCATENATED, not emitted from one `ui:` block. The rail's `:target`
  # anchors, the rail and the listing must be SIBLINGS — `#fit-3:target ~
  # .srcwrap .fv` is the only shape CSS offers for "a control up here changes
  # what is shown down there", and a block with two roots wraps them in an
  # anonymous `<div>` that breaks the relationship. The wrapper also gave
  # `.srcwrap` an auto-height parent to resolve `height:100%` against, which
  # collapsed `.src` — a `flex:1 1 0` child of a flex column with no height —
  # to zero rows, so the pane rendered its tab strip over an empty well.
  let wrap = ui:
    tdiv(class = "srcwrap"):
      raw panels

  # ── §5's VISIBLE TRANSITION: WHICH RUNG THE POSITION IS ON ────────────────
  #
  # `Debugger-Integration.md` §5: "The transition is visible: entering an
  # unverified contract from a verified one changes the pane's header to say so,
  # so the user is never confused about why names disappeared." §7's row for the
  # same state ends "with the boundary visible in the source pane rather than
  # SILENT".
  #
  # Emitted only for a pane whose recording is at TWO fidelities, which is the
  # only pane that has a boundary to be on one side of. `positionedSteps` and
  # `positionedOf` are the coverage the middle rung measured off the recording's
  # own per-step positions; an ordinary source-level pane carries `0 / 0` and an
  # ordinary listing carries the same, so neither grows a header it has nothing
  # to put in.
  #
  # BOTH SIDES, AND THE SENTENCE CHANGES. A note that only appeared on the
  # instruction side would say "you have left the source" and never "you are in
  # it, and it does not cover everything" — and the second is the one a reader
  # needs BEFORE they step off the edge. It is drawn from `listing`, which names
  # the document the reader is looking at, so crossing the boundary rewrites it:
  # that is what makes it a transition rather than a disclaimer.
  #
  # The counts are stated in both, because "which rung" without "how much" is a
  # label a reader cannot act on.
  let rung =
    if p.positionedSteps > 0 and p.positionedOf > p.positionedSteps:
      let unpositioned = p.positionedOf - p.positionedSteps
      ui:
        tdiv(class = "srcrung" & (if listing: " atinstr" else: " atsource"),
             `aria-live` = "polite"):
          p(class = "btnote"):
            if listing:
              text "Instruction level here. This recording resolves source for "
              span(class = "num"): text $p.positionedSteps
              text " of its "
              span(class = "num"): text $p.positionedOf
              text " steps, and the session is standing on one of the "
              span(class = "num"): text $unpositioned
              text " it does not — so the row below it is the program counter " &
                   "the VM was on, not a line of code."
            else:
              text "Source level here. This recording resolves source for "
              span(class = "num"): text $p.positionedSteps
              text " of its "
              span(class = "num"): text $p.positionedOf
              text " steps; stepping into the other "
              span(class = "num"): text $unpositioned
              text " continues in the instruction listing, which is one of the " &
                   "documents in this pane."
    else: ""

  # THE ATTRIBUTION CAVEAT, above the documents and on BOTH sides of the rung
  # boundary — see `EditorPane.attributionNote` for why it is not appended to
  # `reason`. It is about the `?`-marked SOURCE lines, so a reader on the source
  # document is the one who most needs it, and that is the document `reason` is
  # never read on.
  let attribution =
    if p.attributionNote.len == 0: ""
    else: (block:
      ui:
        tdiv(class = "srcattr", `aria-live` = "polite"):
          p(class = "btnote"): text p.attributionNote)

  # THE CAUSE OF THE STEPS WITH NO LINE, DIRECTLY UNDER THE RATIO THAT STATES
  # THEM, and on both sides of the rung boundary for the reason `rung` itself is:
  # a reader standing in the source is the one who has not yet stepped off the
  # edge, and is therefore the one the sentence is most useful to.
  #
  # IMMEDIATELY AFTER `rung` AND BEFORE `attribution`, and the order is the
  # argument. `rung` says "86 of 459, and the other 373 continue in the listing";
  # this says WHICH CONTRACT those 373 are and why no line exists for them. They
  # are one thought split over two elements, and putting the attribution caveat
  # — which is about lines that ARE marked — between them would separate the
  # question from its answer with an unrelated paragraph.
  #
  # Its own element rather than more text inside `rung`'s `<p>`: the two are
  # independently reachable (a pane can have a boundary and no per-contract
  # record, and `unpositionedCauseNote` returns "" then), and one note carrying
  # two paragraphs' worth of prose is the shape a reader skips.
  let cause =
    if p.coverageNote.len == 0: ""
    else: (block:
      ui:
        tdiv(class = "srccause", `aria-live` = "polite"):
          p(class = "btnote"): text p.coverageNote)

  if not listing:
    # NO LOOP RAIL ABOVE THE TAB STRIP. `renderFlowRail` used to be the first
    # thing this branch emitted: a strip reading
    # `LOOP iterate_asteroids line 4  Iteration 3 of 8  [1][2][3]…[8]`, sitting
    # between the pane's title and the file tabs. A reader's report was that
    # they could not tell what it was for and that it should go, in the same
    # breath as the "CODE" title above it — two pieces of chrome stacked over
    # the file names, on the one pane whose header should BE the file names.
    #
    # What goes with it: the `.frtarget` anchors, the `#fit-N:target` ladder in
    # `debugger_css.nim` that those anchors drove, and the per-pass layout in
    # `flow_view.applyFlow` that existed to fill the passes the ladder could
    # reach. A static pane now lays out the pass the SESSION is in and draws
    # that one, which is what `.fv.now` and `.ntnow` have always shown before
    # any segment was targeted. Nothing a reader could see without operating the
    # removed control is different.
    #
    # THE POSITION HEAD FIRST, as on the other two outputs: before the notes,
    # the tab strip and the rows. A source-level session can arrive where the
    # published document has no row, and then `.srcline.cur` marks nothing — the
    # head is what still says where the session is. Its own guard keeps it off a
    # pane with no position, so an unpositioned or fetching session renders
    # exactly what it did before.
    return renderPositionHead(pos) & rung & cause & attribution & wrap

  # ── the instruction listing's own chrome ──────────────────────────────────
  #
  # THE POSITION HEAD, THE REASON, THEN THE ROWS — in that order and all three,
  # which is the whole shape of the fix.
  #
  # The head stays. It is the sentence form of the position and it is now the
  # listing's caption rather than its only content: a reader who cannot see a
  # highlighted row — a screen reader, a printed page, a pane scrolled away from
  # the position — still gets "step 128 of 208" in words. Two channels for one
  # fact is what this pane already does for every other mark it draws.
  #
  # The reason stays too, and this is the part that was wrong before rather than
  # merely thin. It said the recording is at instruction level and then rendered
  # nothing at instruction level, so the words were doing the listing's job.
  # Beside the rows they do their own: they say why these are program counters
  # rather than source, and they carry the one action that could change it.
  #
  # It is deliberately ABOVE the rows and not below them. The rows scroll — there
  # are hundreds of them — and an explanation at the bottom of a scrollport is an
  # explanation nobody reaches. `.srcnone`'s own block is unchanged, so the
  # no-documents state and this one say the same thing in the same markup.
  let why = ui:
    tdiv(class = "srcnone"):
      p(class = "empty-overlay"):
        text (if p.reason.len > 0: p.reason
              else: "No source is published for the code this transaction ran.")
      # The action, in the state it has always been in. See its long comment in
      # the no-documents branch above: it is inert, it says so on three channels,
      # and it is kept rather than deleted because supplying sources is a route
      # this product intends and does not yet have.
      button(class = "btn ghost sm disabled",
             `aria-disabled` = "true",
             title = "BlockTracer cannot accept supplied sources yet. " &
                     "The instructions below are what this recording carries."):
        text "Supply sources"
  renderPositionHead(pos) & rung & cause & attribution & why & wrap

const ValueCutHint* = 24
  ## Above how many characters a Values row is given a `title` carrying its
  ## whole value.
  ##
  ## A HEURISTIC AND SAID TO BE ONE. The pane cuts what does not fit
  ## (`.stval`, `text-overflow:ellipsis`), and how much fits is a function of
  ## the pane's width, the viewport and the font — none of which a static
  ## renderer knows. So this is not "the value is cut"; it is "the value is
  ## long enough that it MIGHT be", and the cost of being wrong is asymmetric:
  ## over-marking adds a tooltip repeating text the reader can already see,
  ## under-marking loses data the page holds — so it is set LOW on purpose and
  ## is not tuned to a measured width. It is close to CodeTracer's own
  ## `FLOW_VALUE_LIMIT` (30 characters, `ui/flow.nim`), which is the one number
  ## upstream has for "this is long enough to need cutting".

const MaxIndentDepth* = 8
  ## The depth the indentation ladder in `debugger_css.nim` has rules for.
  ##
  ## `depthClass` CLAMPS to it and marks the row, rather than emitting a `d9`
  ## no stylesheet answers. That distinction is the whole point: an unclamped
  ## class silently resolves to zero indentation, so a trace deeper than the
  ## ladder does not look deep — it looks FLAT, and a flattened call trace is
  ## indistinguishable from a correct one on a screenshot. Depth is the call
  ## trace's only structural signal, and losing it silently is precisely the
  ## "density collapse" VD.5's `verify_debugger_holds_under_load` exists to
  ## rule out.
  ##
  ## `weightClass` above refuses an out-of-ladder weight outright, because a
  ## layout that cannot be rendered is a build error. A frame is different: the
  ## trace is DATA and arrives at whatever depth it arrives at, so refusing
  ## would turn a deep transaction into a failed page. Clamping and SAYING SO
  ## is the honest form of the same rule.

proc depthClass*(depth: int): string =
  ## `depth` → its indentation class, clamped to the ladder and marked.
  if depth < 0: "d0"
  elif depth <= MaxIndentDepth: "d" & $depth
  else: "d" & $MaxIndentDepth & " deeper"

const SelfCostViewId* = "calltrace-self-cost"
  ## The aggregate view's `:target` id. Named here because the footer link, the
  ## panel and the capture harness all address it and a third spelling is a
  ## view that can be reached but never marked.

type
  CallTracePart* = enum
    ## Which markup `renderCallTrace` produces.
    ctpWhole        ## the pane, as the static export and the served page draw it
    ctpLiveShell    ## the pane with the call-order view's rows replaced by the
                    ## mount point of the shared Call Trace view
    ctpSelfCost     ## the by-function view alone, which the live build rewrites
                    ## beside the mounted view

const CallTraceMountClass* = "ctmount"
  ## Where the live build mounts the shared Call Trace view (`ctpLiveShell`).

proc renderCallTrace*(p: CallTracePane; part = ctpWhole): string =
  ## The Call Trace pane. `part` selects the live build's two pieces of it:
  ## the shared view replaces the call-order rows only (Shared-DOM-Front-Ends
  ## Q6), and the by-function cost aggregation, which the shared view has no
  ## counterpart for, stays this module's in both builds — one renderer, so the
  ## two cannot drift.
  if p.frames.len == 0 and part == ctpWhole:
    return paneNote(if p.note.len > 0: p.note else:
      "The call structure comes from the execution trace.")

  # Declared before the row builders because the tooltip reads it: the unit is
  # the COLUMN's, carried once by the header, and a frame that does not repeat
  # it must still be describable on hover.
  let unit = (if p.costUnit.len > 0: p.costUnit
              elif p.frames.len > 0: p.frames[0].costUnit else: "")

  proc frameCells(f: CallFrame): string =
    ## The row's contents, so the two element shapes below cannot drift. A row
    ## is an `<a>` when the producer gave it a destination and a `<div>` when it
    ## did not, and everything inside is written once.
    ##
    ## **The name is painted in full and the path is not painted at all.**
    ## `.ctname` and `.ctmod` used to share the row's one flexible column with
    ## `text-overflow:ellipsis` on both, so a narrow pane cut BOTH of them and
    ## the reader got a truncated name beside a truncated path — two half
    ## identifiers where one whole one was wanted. The path is the long part
    ## and the rarely load-bearing part, so it leaves the row: it rides as
    ## `data-module` and in the row's tooltip, and the name gets the width.
    ##
    ## This generalises what the stylesheet already did at 720px, where
    ## `.ctmod` was `display:none` — the pane had ALREADY decided the path was
    ## the droppable half; it only decided it at one breakpoint.
    let name = ui:
      span(class = "ctfn"):
        span(class = "ctname " & Copyable): text f.fn
        # A coordinate is a few characters; a path is not. Dropped entirely
        # when the producer has no line, rather than rendered as `:0`.
        if f.line > 0:
          span(class = "ctline"): text ":" & $f.line
    # WHAT IS BEHIND THE TRIANGLE, SAID IN NUMBERS THE PRODUCER SUPPLIED.
    #
    # Both figures are read off the frame; neither is computed here, and there is
    # no arithmetic in this proc that could drift from the container's. See
    # `CallFrame.hiddenSteps` for why that is structural rather than tidiness.
    #
    # BOTH NUMBERS, because they answer different questions: steps say how much
    # of the trace is inside, frames say how tangled it is, and the reader
    # deciding whether to open wants the first far more often than the second.
    # Steps therefore go last, where the eye lands.
    let hidden = if f.foldedBy.len == 0: "" else: ui:
      span(class = "cthidden"):
        text $f.hiddenDescendants & (if f.hiddenDescendants == 1: " frame · "
                                     else: " frames · ") &
             groupDigits(f.hiddenSteps) &
             (if f.hiddenSteps == 1: " step" else: " steps")
    let cost = ui:
      span(class = "ctcost num"): text f.cost
    name & hidden & cost

  proc rowOf(f: CallFrame; asSummary: bool): string =
    ## One row's element. `asSummary` makes it the `<summary>` of a folded
    ## frame's disclosure; everything else about it is identical, which is the
    ## point — a folded frame is a row in its ordinary place, not a different
    ## kind of thing standing in for one.
    # `data-step` is the time coordinate the frame starts at — the same
    # coordinate `?t=` carries (Debugger-Integration §6.2), which is why
    # it needs no protocol of its own.
    #
    # `href` is what turns the row into a jump target, and it is the
    # PRODUCER's decision, not this renderer's. §3 deferred these on the
    # grounds that "until hydration lands such a link would reload the
    # page at a coordinate the static export cannot honour" — which is
    # still true of a static export, because a query string does not
    # select a file. What changed is that hydration now READS the
    # coordinate (§6.0a), so a link is honourable exactly where a script
    # is running to honour it. The served page keeps rows that are rows;
    # the hydrated page has anchors, and gets focus, Enter, middle-click
    # and the status bar from the platform rather than from a `keydown`
    # handler that would have to reimplement all four.
    #
    # `data-anchor` rides alongside as the row's §6.0a recovery anchor.
    # It is what makes the SERVED page able to resolve an incoming link
    # before a byte is fetched: §7.0 makes this page the session's first
    # frame from published data, so these rows already describe the
    # artifact the link is about, and §6.3 wants resolution "before first
    # paint" rather than after a round trip to an engine that has not
    # loaded. Inert either way — a row with no href does nothing with it.
    #
    # `ctfolded` marks the row as the head of a closed subtree. It is on the row
    # rather than only on the `<details>` because every reader of a row —
    # `hydrate.rowsOf`, `entities.mjs`, the tests — finds rows by `.ctrow`, and a
    # class that lived one element up would be invisible to all of them.
    let cls = "ctrow " & depthClass(f.depth) &
              (if f.current: " cur" else: "") &
              (if f.foldedBy.len > 0: " ctfolded" else: "")
    #
    # `title` and `data-module` come AFTER `data-anchor` and that order
    # is load-bearing: `tools/capture/lib/entities.mjs` matches
    # `data-step="…" data-anchor="…"` as ADJACENT attributes, so anything
    # inserted between them silently stops the capture harness finding
    # rows. New attributes go on the end.
    #
    # `title` is the path's new home. A native tooltip rather than a
    # styled one because this route ships no JavaScript and must work
    # with scripting off: `title` is the only hover text a static page
    # can offer, and it is reachable by keyboard focus and to a screen
    # reader, which a CSS-only `::after` popover is not. Its content is
    # DERIVED from the frame by `session_view.frameTooltip` — no clause
    # of it is spelled here, so a row cannot describe a fact its own
    # data does not carry.
    #
    # `data-module` is the path as DATA. `hydrate.rowsOf` needs it to
    # resolve a `src:` deep link against the served rows, and it used to
    # get it by reading `.ctmod`'s `textContent` — scraping a
    # presentation element for a value. That coupling is why removing a
    # span from this row would otherwise have broken deep-link landing
    # with nothing to catch it.
    let tip = frameTooltip(f, unit)
    if asSummary:
      # A FOLDED ROW IS A `<summary>` AND NOT A LINK, EVEN WHEN HYDRATION GAVE IT
      # ONE. A closed node's primary action is opening it, and `<summary>` is
      # what makes that action the platform's: the disclosure toggles on click
      # and on Enter, it is in the tab order, and a screen reader announces it
      # collapsed or expanded — none of which a `<div>` plus script gets for
      # free. Nesting the jump link inside would put two actions on one row with
      # no way to tell them apart by keyboard.
      #
      # Nothing is lost by it. `data-step`, `data-anchor` and `data-module` are
      # unchanged, so `hydrate.rowsOf` and `deeplink_landing.resolveAnchor` still
      # see this frame; a link that lands ON it opens the fold and reveals the
      # subtree, which is what a reader following that link wanted. And on the
      # statically exported page no row is a link at all, so this costs the
      # served page nothing.
      ui:
        summary(class = cls, `data-step` = $f.step, `data-anchor` = f.anchor,
                title = tip, `data-module` = f.module):
          raw frameCells(f)
    elif f.href.len > 0:
      ui:
        a(class = cls, href = f.href, `data-step` = $f.step,
          `data-anchor` = f.anchor, title = tip,
          `data-module` = f.module):
          raw frameCells(f)
    else:
      ui:
        tdiv(class = cls, `data-step` = $f.step, `data-anchor` = f.anchor,
             title = tip, `data-module` = f.module):
          raw frameCells(f)

  proc rows(frames: seq[CallFrame]): string =
    ## The rows, with every folded subtree wrapped in a real disclosure.
    ##
    ## ## Why `<details>` here, when the source tab overflow chose a checkbox
    ##
    ## That decision (see `renderSourceTabs`) turned on a requirement this does
    ## not have: that menu must show its contents WHILE CLOSED, which means
    ## overriding the user agent's own hiding, which differs between engines. A
    ## folded frame wants the opposite — its contents hidden while closed and
    ## revealed when opened — which is precisely what `<details>` does natively.
    ## The objection was to using `<details>` against its grain; this is with it.
    ##
    ## ## Closed by default, and openable is the whole feature
    ##
    ## No `open` attribute, so the subtree starts shut. There is no elision
    ## anywhere in this pane: every frame the recorder wrote is in `frames` and
    ## every one of them is in this markup, at its real depth, in call order. The
    ## reader opens `Poseidon2::hash` and its steps are there. That is why the
    ## producer marks frames instead of removing them, and why this walk must
    ## never `continue` past a frame without emitting it.
    ##
    ## ## The subtree is a contiguous run, which is a fact about the producer
    ##
    ## Frames arrive in call order, so a frame's descendants are exactly the
    ## frames after it with a greater depth, up to the first one at its depth or
    ## shallower. That is the same shape `session_view.selfCost` already walks.
    ## Nested folds cannot occur — the producer folds the OUTERMOST match and
    ## stops descending — but this recurses rather than assuming it, because a
    ## renderer that silently dropped an inner fold mark would show an open
    ## subtree while the row above it claimed a count for a closed one.
    proc emit(i: int; upto: int): string =
      var k = i
      while k < upto:
        let f = frames[k]
        if f.foldedBy.len == 0:
          result.add rowOf(f, asSummary = false)
          k.inc
          continue
        var j = k + 1
        while j < upto and frames[j].depth > f.depth: j.inc
        # A MARK WITH NOTHING UNDER IT IS DRAWN AS AN ORDINARY ROW.
        #
        # `derive-calltrace.mjs` never marks a leaf and `ingest.nim` refuses a
        # stream that does, so this cannot arrive from the published tree. It is
        # here anyway because the alternative is a disclosure triangle on an
        # empty subtree: the reader opens it, nothing happens, and the row has
        # told them something is hidden when nothing is. That failure is silent
        # and it is in the one place this pane cannot afford one, so the
        # renderer does not rely on the producer's promise to avoid it.
        if j == k + 1:
          result.add rowOf(f, asSummary = false)
          k = j
          continue
        let head = rowOf(f, asSummary = true)
        let body = emit(k + 1, j)
        let wrapped = ui:
          details(class = "ctfold"):
            raw head
            raw body
        result.addHtml wrapped
        k = j

    ui:
      tdiv(class = "ctrows"):
        raw emit(0, frames.len)

  proc head(first, cost: string; withCalls: bool): string =
    ## The unit belongs to the COLUMN, not to every row in it. Repeating it per
    ## row spends width on a token that never varies, and the width it spends
    ## is taken from the frame column, which is the one that truncates.
    ui:
      tdiv(class = "cthead"):
        span(class = "ctfn"): text first
        if withCalls:
          span(class = "ctcalls"): text "Calls"
        span(class = "ctcost"):
          text cost
          if unit.len > 0:
            span(class = "ctunit"): text " " & unit

  # ── the aggregate view ───────────────────────────────────────────────────
  #
  # This replaced a cost-SORTED view, and the replacement is the finding rather
  # than the ranking: Chrome DevTools' `Bottom-up` is an AGGREGATION, and
  # sorting 500 frames gives 500 rows in a new order while aggregating gives
  # ~30 whose top row is the answer. `session_view.selfCostRows` does the
  # arithmetic — self cost is a frame's cost with its direct callees' taken out
  # — and this renders it.
  #
  # Still FLAT, and for the reason the sorted view was: these rows are not in
  # call order. There a flat rendering avoided drawing a tree the ordering did
  # not describe; here there is no tree to draw at all, because a function is
  # not a frame and has no depth. The reasoning survives the change that made
  # it moot, which is why it is restated rather than deleted.
  proc costRows(): string =
    ui:
      tdiv(class = "ctrows"):
        for r in selfCostRows(p):
          # Same treatment as a frame row, and for the same reason: this view
          # shares the pane's width and shared `.ctfn` column, so leaving the
          # path painted here would have left half the pane still truncating
          # two things at once. A function row has no line of its own — it is a
          # function, not an occurrence — so the tooltip is name and path.
          tdiv(class = "ctrow d0 flat" & (if r.unmetered: " partial" else: ""),
               title = (if r.module.len > 0: r.fn & "\n" & r.module else: r.fn),
               `data-module` = r.module):
            span(class = "ctfn"):
              span(class = "ctname " & Copyable): text r.fn
            span(class = "ctcalls num"): text $r.calls
            if r.unmetered:
              # A floor, marked as one. An aggregate that silently dropped an
              # unmetered frame would rank this function below one it may well
              # exceed, and the number would look exactly like a total.
              span(class = "ctcost num floor",
                   title = "At least one frame of this function reported no " &
                           "metered cost, so this total is a floor."):
                span(class = "ctfloorsign"): text "≥"
                text formatCost(r.cost)
            else:
              span(class = "ctcost num"): text formatCost(r.cost)

  # Both views are REAL alternates reached by a `:target` link, on the same
  # no-JavaScript mechanism as the pane stack's tabs — not a label styled as an
  # action. VD.5's first round recorded `.ctsort` as an affordance that lies;
  # a control that switches a view is the fix.
  let selfCost = ui:
    tdiv(class = "ctview alt", id = SelfCostViewId):
      raw head("Function", "Self " & p.costLabel, withCalls = true)
      raw costRows()
      tdiv(class = "ctfoot"):
        span: text "By function — self cost, callees excluded."
        a(class = "ctsort", href = "#pane-calltrace"): text "Call order"
  if part == ctpSelfCost:
    return selfCost
  ui:
    tdiv(class = "ct"):
      raw selfCost
      tdiv(class = "ctview def"):
        if part == ctpLiveShell:
          tdiv(class = CallTraceMountClass)
        else:
          # NO COLUMN HEADER OVER THE FRAMES, and two separate findings land on
          # the same deletion.
          #
          # CodeTracer's call trace has none: it is a TREE of calls, and a tree
          # does not get a `FRAME | ACIR opcodes` strip over it any more than a
          # file listing gets one. A reader comparing the two panes reported
          # this one as "looks different", and the header was the first thing
          # on it that upstream has no counterpart for.
          #
          # And it was `position:sticky` with no `z-index`, so while the pane
          # scrolled it floated over the rows passing under it and let them
          # paint through — reported as "some kind of floating element that
          # obscures the others while scrolling", and reproduced in Chromium on
          # the home page's embed at 1680×1050.
          #
          # The unit it carried moves to the footer, which is the one strip
          # this view keeps and already names the ordering. It is said once per
          # pane there instead of once per pane here, which is what the header
          # was for.
          raw rows(p.frames)
        tdiv(class = "ctfoot"):
          span:
            text "By call order."
            if unit.len > 0:
              text " "
              span(class = "ctunit"): text p.costLabel & " " & unit & "."
          a(class = "ctsort", href = "#" & SelfCostViewId): text "Self cost"

proc originStNote(note: string): string =
  ## WHY NO VALUE IN THIS PANE CAN BE TRACED, when none can.
  ##
  ## Said once for the pane, not once per row: it is a property of the
  ## RECORDING, and repeating it beside every value would read as a per-value
  ## failure rather than as the one fact it is.
  ##
  ## A proc rather than markup inlined at the one call site it used to have,
  ## because it now has two — the pane with rows and the pane with a sentence
  ## in place of them — and §7.1's "rendered in two places … from one source,
  ## and the two cannot be allowed to diverge" applies to this as much as to
  ## the facts.
  ui:
    tdiv(class = "stnote"): text note

const LiveCaptionClass* = "livecap"
  ## The live build's caption slot above a mounted shared view: the sentence
  ## `renderStateCaption` / `renderEventLogCaption` writes there.
const LiveMountClass* = "livemount"
  ## Where the live build mounts the shared State or Event Log view.

proc renderLiveShell*(): string =
  ## A pane body for a mounted shared view: BlockTracer's caption above the
  ## view. The caption is what this site says about the RECORDING (machine
  ## columns, values not yet answered, no traceable origin), which the shared
  ## view does not know; the rows are the view's.
  ui:
    tdiv(class = "liveshell"):
      tdiv(class = LiveCaptionClass)
      tdiv(class = LiveMountClass)

proc renderState*(p: StatePane): string =
  # THE ORIGIN SENTENCE OUTLIVES THE ROWS, and that is the fix.
  #
  # This proc used to reach the sentence only after the `values.len == 0`
  # early return, so the pane could say why a value cannot be traced ONLY when
  # it had values to trace — and a recording with no values is precisely the
  # one that cannot trace them. Journey 07 selects this arm's subject with
  # `!hasRecordedState`, so the sentence was structurally unreachable for the
  # exact population it was written for, and the pane rendered its empty state
  # while the explanation sat one branch away. An unexplained absence is
  # indistinguishable from a feature that broke.
  #
  # `session_project` holds the other half: it now sets `originNote` before
  # `note`'s own early return, so the sentence is also there during the settle
  # window rather than appearing only once the engine has answered.
  let origin = if p.originNote.len > 0: originStNote(p.originNote) else: ""
  if p.values.len == 0:
    return paneNote(if p.note.len > 0: p.note else:
      "Variable values come from the execution trace.") & origin
  # THE NOTE ABOVE THE ROWS, when there are both — and here it is LOAD-BEARING
  # rather than merely informative.
  #
  # The rows a chain recording puts in this pane are the AVM's machine columns
  # (`demo_session.withMachineColumns`), not program locals. Drawn without the
  # sentence that says so, `contractAddress` / `opcode` / `contextId` / `l2Gas`
  # read exactly like a variable table — which is the same mislabelling that put
  # `Reader<N>::read(contractAddress)` in `calltrace.json`, reproduced in the one
  # pane whose whole subject is what a value IS. So the caption is not optional
  # decoration for this population; it is the difference between a measurement
  # and a fabrication, and `renderState` reached it only through the EMPTY branch.
  #
  # Same shape as `.instrcap` and `.evcap`, for their reason.
  proc stCaption(note: string): string =
    if note.len == 0: return ""
    ui:
      p(class = "stcap"): text note

  ui:
    tdiv(class = "st"):
      raw stCaption(p.note)
      for v in p.values:
        # Same clamped, linear ladder as the call trace: a value nested deeper
        # than the ladder is marked, never silently drawn at the wrong depth.
        # WHAT THE LAST MOTION DID TO THIS ROW, in two mutually exclusive
        # classes and never in three. `chg` is "differs from the position you
        # came from"; `new` is "was not in scope there". A row that is neither
        # carries no marker at all, which is what makes the marked ones legible
        # — a `continue` over a long stretch may mark every row, and that reads
        # correctly as "everything here is different" precisely because the
        # unmarked state is the pane's ordinary appearance rather than a third
        # decoration.
        tdiv(class = "strow " & depthClass(v.depth) &
                     (if v.changed: " chg" elif v.appeared: " new" else: "")):
          # name → value → type, which is the desktop app's reading order
          # (`isonim_state_view.nim`). It was name → type → value here, so the
          # one pane a CodeTracer user reads fastest put its columns in an
          # order they do not know. The type stays a column of its own at the
          # end rather than trailing the name, so it is scannable down the
          # pane instead of landing at a different x on every row.
          span(class = "stname"): text v.name
          # `title` ON THE VALUE, because the value is now CUT rather than
          # wrapped. `state.styl` states the rule upstream enforces — "the pane
          # does NOT scroll sideways. A value that does not fit is cut with
          # `…`, and its whole text is on hover" — and a cut with no way back to
          # the full text would be this pane losing data it holds. Only when
          # there is something to recover: an attribute repeating a string that
          # is already fully visible is noise in the markup and a tooltip that
          # tells a reader what they can already see.
          #
          # TWO BRANCHES AND NOT A CONDITIONAL ATTRIBUTE VALUE, because `title =
          # ""` is still a `title` attribute. It shipped on every short value —
          # eight bytes a row across every page, and a literal
          # `<span class="stval copyable">9000</span>` that `tests/tdebugpanes`
          # matches exactly stopped matching, which is how it was found.
          if v.value.len > ValueCutHint:
            span(class = "stval " & Copyable, title = v.value): text v.value
          else:
            span(class = "stval " & Copyable): text v.value
          span(class = "sttype"): text v.typ
          # THE ORIGIN CONTROL, on the rows that have an origin and on no
          # others. `v.origin` is the classified terminator expression, so the
          # button's title says what the answer will be BEFORE it is asked —
          # which is the difference between an affordance and a lottery ticket.
          #
          # A row whose value the classifier could not attribute gets no
          # button. That is deliberate and it is the whole point: the engine
          # answers `success: true` for those too, carrying
          # `confidence: 0` and "source unavailable", so a control rendered on
          # every row would be a control that fails on most of them while
          # looking identical to one that works.
          if v.origin.len > 0:
            button(class = "storigin", `data-action` = "origin",
                   `data-name` = v.name,
                   title = "Trace to origin: " & v.origin):
              text "origin"
      # Said once for the pane, not once per row — see `originStNote`, which
      # is also what the empty pane above draws.
      raw origin

proc renderStateCaption*(p: StatePane): string =
  ## The State pane's sentences without its rows, for the live build's caption
  ## slot: the pane's note, then the origin sentence — the order `renderState`
  ## draws them in around its rows.
  let note = p.note
  if note.len > 0:
    result = ui:
      p(class = "stcap"): text note
  if p.originNote.len > 0:
    result.add originStNote(p.originNote)

proc renderEventLog*(p: EventLogPane): string =
  if p.rows.len == 0:
    return paneNote(if p.note.len > 0: p.note else:
      "Calls, storage writes and events come from the execution trace.")

  proc eventCells(r: EventRow): string =
    ## As in the call trace: the contents are written once and the element
    ## shape is the producer's decision. §4.2 calls clicking an event row "the
    ## single most valuable interaction in the product — 'take me to the line
    ## that wrote this value'", and an event row is the ONE surface where the
    ## storage writes are individually addressable, so it is a jump target on
    ## exactly the same terms as a call frame rather than on weaker ones.
    let glyph = ui:
      span(class = "evglyph"): text eventKindGlyph(r.kind)
    let kind = ui:
      span(class = "evkind"): text eventKindLabel(r.kind)
    let step = ui:
      span(class = "evstep num"): text $r.step
    let label = ui:
      span(class = "evlabel " & Copyable): text r.label
    let detail = ui:
      span(class = "evdetail"): text r.detail
    glyph & kind & step & label & detail

  # THE NOTE ABOVE THE ROWS, when there are both.
  #
  # It used to be reachable ONLY through the empty branch above, which made it
  # strictly "why this pane has nothing" — and that was the whole truth while no
  # chain recording could fill the pane. It is not any more: a populated log has
  # something to say that the rows cannot, namely what the recording carries
  # that is NOT in them (`demo_session.withEventLog` spells it out — the
  # reproduced effects are a count, not ten records). A pane that silently
  # dropped that sentence the moment it acquired rows would read as a complete
  # timeline, which is the overclaim.
  #
  # Same shape as `renderSource`'s `listingCaption`: `.evcap` above the scroll
  # region, one sentence, not monospace, and it wraps.
  # Built through its own proc because the pane parameter is named `p` and the
  # DSL's paragraph element is also `p` — the parameter shadows it inside this
  # proc, so the element has to be emitted where it does not.
  proc evCaption(note: string): string =
    if note.len == 0: return ""
    ui:
      p(class = "evcap"): text note

  ui:
    tdiv(class = "ev"):
      raw evCaption(p.note)
      for r in p.rows:
        let cls = "evrow k-" & $r.kind & (if r.current: " cur" else: "")
        if r.href.len > 0:
          a(class = cls, href = r.href, `data-step` = $r.step,
            `data-anchor` = r.anchor):
            raw eventCells(r)
        else:
          tdiv(class = cls, `data-step` = $r.step, `data-anchor` = r.anchor):
            raw eventCells(r)

proc renderEventLogCaption*(p: EventLogPane): string =
  ## The Event Log's note without its rows, for the live build's caption slot.
  let note = p.note
  if note.len > 0:
    result = ui:
      p(class = "evcap"): text note

const PositionNoticeSlotId* = "dbg-position-notice"
  ## The element `renderPositionNotice`'s output goes in.
  ##
  ## A named, always-emitted slot rather than an insertion point hydration
  ## computes: `readUi` resolves every element it writes to once, at a point
  ## where failing means "do not hydrate", and a notice that could not find
  ## somewhere to go would otherwise fail silently — which is precisely the
  ## silent landing §6.0a exists to prevent, reintroduced by the mechanism
  ## meant to prevent it.

proc renderPositionNotice*(s: DebugSessionView): string =
  ## §6.0a's visible branches, as the one sentence the visitor is owed.
  ##
  ## "Every branch below (2) is *visible*. The client never silently lands
  ## somewhere other than where the link pointed." This is where that stops
  ## being a property of a data structure and becomes something on a screen.
  ##
  ## Renders NOTHING for an ordinary visit and nothing for an exact hit — the
  ## two cases where the page is showing precisely what was asked for and a
  ## banner would be noise that trains readers to ignore the one that matters.
  ## Every other outcome renders, whatever it is, because the decision about
  ## which branches speak belongs to `resolvePosition` and is made once.
  ##
  ## `role="status"` and not `role="alert"`: nothing is wrong. A recovered
  ## position is the product working as designed, and the divergence banner
  ## above it is the one that interrupts. The outcome travels as
  ## `data-landing` so the state is inspectable — by a test, by the capture
  ## harness, and by anyone reading the DOM — without parsing the sentence.
  if not s.landing.isVisible: return ""
  ui:
    tdiv(class = "dbgnotice", role = "status", `data-landing` = s.landing.outcome):
      span(class = "noticetitle"): text "Position"
      span(class = "noticetext"): text s.landing.statement

const EngineFailureSlotId* = "dbg-engine-failure"
  ## The element `renderEngineFailure`'s output goes in. Always emitted, empty
  ## on every served page, for the reason `PositionNoticeSlotId` is.

proc renderEngineFailure*(reason: string): string =
  ## The replay engine will not run, said ON THE PAGE.
  ##
  ## ## Why this exists
  ##
  ## `hydrate.markUnavailable` had three sentences to say and nowhere to say
  ## them. It wrote each one into the `title` and `aria-label` of the inert
  ## stepping buttons and into `data-engine-unavailable` on the root, and put
  ## the two words "Engine unavailable" in the controls' status. So the whole
  ## visible treatment of a failed engine was two words, and the diagnosis was
  ## a tooltip: a pointer user had to hover a disabled button to read it, a
  ## touch user could not reach it at all, and a screen-reader user got strictly
  ## more than a sighted one.
  ##
  ## The three sentences are separated at their source precisely because one
  ## sentence covering two faults — an engine that never arrived, and an engine
  ## that arrived and refused the container — sent a real diagnosis down the
  ## wrong path for hours. That separation is worth nothing while the sentence
  ## it distinguishes is only in the accessibility tree.
  ##
  ## ## Why a `.dbgbanner` and not a `.dbgnotice`
  ##
  ## The two banners above are page-level verdicts about the TRACE and stay
  ## true for as long as the page is open; `.dbgnotice` says something about the
  ## LINK, once, on arrival, and explicitly means "nothing is wrong". This is a
  ## verdict of the first kind: the engine is not going to run for this
  ## document, and the sentence stays true. `role="alert"`, like divergence and
  ## unlike truncation, because it appears after first paint and the visitor is
  ## by then looking at controls they have some reason to believe in.
  ##
  ## It is deliberately NOT a retry. §14: "a terminal state with a reason, never
  ## a retry that cannot succeed". The ladder's surviving rungs — the container
  ## download in the identity bar, and the static summary that is this whole
  ## page — are already on screen, and each of the three sentences names the one
  ## that applies.
  if reason.len == 0: return ""
  ui:
    tdiv(class = "dbgbanner bad", role = "alert"):
      span(class = "bannertitle"): text "Replay engine unavailable"
      span(class = "bannertext"): text reason

proc renderPhaseRail*(s: DebugSessionView): string =
  ## §8: "Loading is phased and honest — fetching, then opening, then
  ## positioning — never an indeterminate spinner."
  ##
  ## It lived in `pages/debug.nim` and moved here when hydration landed, for
  ## the reason every renderer on this route is in this file: hydration
  ## RE-RENDERS the rail as the engine advances through the three phases, and a
  ## copy of it in the bundle would be a second producer of the one thing on
  ## the page whose whole job is to be an accurate statement about the engine.
  ## `pages/debug.nim` calls this, the bundle calls this, and the phase a
  ## visitor reads mid-load is drawn by the same code that drew the served one.
  ##
  ## Nothing here is a skeleton. The panes behind this bar are already full:
  ## the loading design exists because the engine is an 18 MB wasm bundle, and
  ## the answer to that is to show the frame we already have rather than to
  ## draw grey boxes shaped like it.
  ##
  ## Renders NOTHING once the engine is live, which is how the rail disappears
  ## on hydration without hydration having to know it exists.
  if s.engineLive: return ""
  ui:
    tdiv(class = "phaserail"):
      for p in [spFetching, spOpening, spPositioning]:
        # The sentence `phaseLabel` spells is what the one-word chip is short
        # FOR, so it is the chip's title rather than something the short form
        # replaced. Fetching additionally carries the quantity, because "how
        # long is this" is the only question the word "fetching" leaves open.
        span(class = "phase" & (if p == s.phase: " on" else: ""),
             title = (if p == spFetching:
                        phaseLabel(p) & " — " & approxMegabytes(s.engineBytes)
                      else: phaseLabel(p))):
          text phaseShortLabel(p)
      # A build that loads the engine from another origin says which one. The
      # default is same-origin (`replay_engine.nim`), so this renders nothing
      # in every build that has not explicitly named a third party — which is
      # the point: there is no origin to disclose until there is.
      if s.engineCrossOrigin:
        span(class = "engineorigin"): text "Engine: " & s.engineBase

func controlMark(a: DebugAction): string =
  ## The action's mark, drawn by CODETRACER and not by this repository.
  ##
  ## `vendor/frontend/viewmodel/views/debug_control_marks` is CodeTracer's own
  ## module, vendored byte-verbatim at the CodeTracer pin (`ci/codetracer-ref.sh`) and
  ## checked by `ci/test/control-marks-vendor.sh`. Its `markFor` is keyed by
  ## the SAME eight action strings `toolbarActionId` produces, so the mark and
  ## the request it accompanies are derived from one expression; and its
  ## `svgMarkup` emits `class="ct-control-mark"`, which the vendored
  ## `components/button.styl` already sizes. The whole control — box, surface,
  ## hairline, hover and now the mark — is upstream's, and an upstream change
  ## to any of it fails the vendor gate until it is re-vendored.
  ##
  ## WHAT THIS REPLACES, AND WHY IT WAS NOT ALREADY THIS. The eight marks were
  ## hand-drawn SVG paths in `components/icons` — `StepOverPath` and its
  ## siblings — in a product whose claim is that its debugger looks like
  ## CodeTracer's. They were close and they were not the same artwork, and
  ## nothing propagated when upstream changed a glyph.
  ##
  ## `markFor` returns a mark with an empty `buttonId` for an action it does
  ## not know, and that cannot happen here — `toolbarActionId` is a total
  ## `case` over the same enum, and `ControlMarkCount` is asserted against the
  ## rendered strip — but it is checked rather than assumed, because a silent
  ## empty mark is exactly the blank-button failure upstream's own header
  ## records.
  let m = markFor(toolbarActionId(a))
  doAssert m.buttonId.len > 0,
    "no CodeTracer control mark for action " & toolbarActionId(a) &
    " — the vendored table and this toolbar have come apart"
  svgMarkup(m)

const ShortcutsLabel* = "Keyboard shortcuts"
  ## The gear's `title` and `aria-label`, and the dialog's heading — one
  ## string, so the control and the thing it opens cannot come to be called
  ## two different names.

proc renderShortcutsDialog*(km: Keymap; mac: bool): string =
  ## The keyboard-shortcuts dialog: which preset is in force, what it binds,
  ## and what this platform will do to each chord.
  ##
  ## ## IT IS RENDERED FROM THE TABLE, WHICH IS THE POINT OF IT
  ##
  ## Every row below comes from iterating `km.bindings` — the same sequence
  ## `keymap.actionFor` matches a key press against. There is no list of
  ## shortcuts in this file to fall out of date, and there cannot be one,
  ## because the loop has nothing to read but the bindings themselves.
  ##
  ## That is the defect this dialog exists to cure rather than to join.
  ## `Debugger-Integration.md` §10.5 records the sibling product shipping
  ## chords "restated as literals" in two documents that already contradict
  ## each other on `Shift+F5`. A settings dialog that listed shortcuts from its
  ## own hardcoded table would be a third copy — and the most authoritative
  ## looking one, because a dialog headed "Keyboard shortcuts" is precisely
  ## where a visitor goes to find out what is true.
  ##
  ## The consequence worth stating plainly: this dialog lists EXACTLY the bound
  ## set. Not the intended set, not the documented set. If a binding is dropped
  ## the row disappears, and if one is added the row appears, with no edit here.
  ##
  ## ## THE HAZARD COLUMN, which is the honest half
  ##
  ## `hazardOf` is computed per chord and per platform, so a preset cannot
  ## claim a key works that this browser will eat. A visitor who picks the
  ## desktop preset on a Mac is told, on the `F12` row, that the browser takes
  ## that key — rather than discovering it by pressing it and concluding the
  ## shortcuts are broken.
  ##
  ## `mac` is passed in rather than sniffed here because this is a pure
  ## renderer shared with a build that has no `navigator`.
  ui:
    tdiv(class = "kbdlg", id = "dbg-shortcuts", hidden = "hidden",
         role = "dialog", `aria-modal` = "true",
         `aria-labelledby` = "dbg-shortcuts-title"):
      tdiv(class = "kbdlgbox"):
        tdiv(class = "kbdlghead"):
          h2(class = "kbdlgtitle", id = "dbg-shortcuts-title"):
            text "Keyboard shortcuts"
          button(class = "kbdlgclose", `data-kb` = "close",
                 title = "Close", `aria-label` = "Close"):
            text "×"

        # THE PRESET PICKER. Radios and not a `<select>`: the options are four
        # and each needs a sentence, which an option element cannot carry.
        #
        # DELEGATED SINCE `/settings` GREW THE SAME LIST. Both this dialog and
        # the settings page show "the keyboard shortcuts", and two procs
        # drawing that would be free to draw it differently — the same defect
        # `keymap.nim`'s one-table rule exists to prevent, one level up. The
        # rows moved to `components/shortcut_list.nim` and neither surface owns
        # one now. `served = false`: this dialog only exists on the hydrated
        # page, so its chooser is live as soon as it is in the DOM.
        raw renderPresetChooser(km.id, served = false)

        # THE ACTIVE BINDINGS. `data-kb-rows` is what a check counts, so the
        # count is read off the rendered set rather than off an intention.
        # `kmNone` renders a sentence rather than an empty table — an empty
        # table reads as a dialog that failed to load, which is the one thing
        # this surface must never look like.
        raw renderBindingRows(km, mac)

        # AND THE TWO REGISTRIES THIS DIALOG USED TO OMIT.
        #
        # It was headed "Keyboard shortcuts" and listed only the stepping
        # preset, while this page also answers the scrubber's six moves and
        # `hydrate.nim`'s own `Enter`/Space/`Escape`. A reader who opened this
        # to find out what a key does was being given a third of the answer
        # under a title that claimed all of it. See `shortcut_list.nim`.
        h3(class = "kbgrouptitle"): text ScrubName
        raw renderScrubRows()
        h3(class = "kbgrouptitle"): text "Always active"
        raw renderHardRows()

        # THE FOOTNOTE IS GONE, and it is the same family as the site
        # footer's "No account, no tracking" and the removed `/settings` page:
        # the product volunteering its privacy posture at a reader who did not
        # ask. Here the mismatch is sharper than either, because the surface is
        # not even about privacy — a reader opens a shortcuts dialog to choose
        # a keybinding preset, and nobody choosing a keybinding wonders whether
        # their choice is being transmitted to a server. Raising the question in
        # order to answer it is what put the thought there.
        #
        # The claim itself remains true and remains stated where someone who
        # DOES ask will look: `/about`, under `What it costs you`.
        #
        # IT STAYS GONE ON THE NEW `/settings` TOO. That page stores the
        # preset choice and says nothing about storing it: the persistence is
        # demonstrated by the choice surviving a reload, which is the only
        # evidence a reader was ever going to accept anyway.

proc renderShortcutsButton*(): string =
  ## The gear, for the identity bar's `.dbgacts` group.
  ##
  ## ## IT IS NOT RENDERED BY THE PAGE, and that is the whole design
  ##
  ## `pages/debug.nim` does not call this. Hydration does, once, and inserts
  ## the result into `.dbgacts` beside Share and Download.
  ##
  ## A gear on the served, script-less page would open nothing. This product
  ## has a standing rule against exactly that, and states it about this exact
  ## family of control — `Page-Descriptions.md` §13, on why there is no
  ## pre-hydration copy button: "a copy *button* there would be a control that
  ## cannot succeed — which this product does not ship." The same discipline
  ## already governs the scrubber, whose `role="slider"` is stamped only by the
  ## compilation that implements the drag.
  ##
  ## So the affordance and the behaviour ship in one artefact and cannot come
  ## apart: the only build that emits this button is the build that binds its
  ## click, and the only build that binds the chords it configures.
  ##
  ## A real `<button>`, not a `role="button"` on a div — `pages/debug.nim`
  ## records why in as many words ("it shipped on this route once already").
  ui:
    button(class = "btn ghost sm icon", id = "dbg-shortcuts-open",
           `data-kb` = "open",
           title = ShortcutsLabel, `aria-label` = ShortcutsLabel,
           `aria-haspopup` = "dialog", `aria-expanded` = "false"):
      raw settingsMark()

proc renderControls*(p: DebugControlsPane; km = keymapOf(kmNone)): string =
  ## The stepping toolbar, the scrubber and the status — rendered into the
  ## identity bar (`pages/debug.nim`), not into a pane of its own.
  ##
  ## ## `km`, AND WHY ITS DEFAULT IS THE EMPTY ONE
  ##
  ## `km` is which chords are bound, and it defaults to `kmNone` so that the
  ## SERVED frame — which has no bundle, no `keydown` handler and therefore no
  ## chords — names no key in any tooltip. Hydration passes the live keymap;
  ## every other caller gets silence.
  ##
  ## This is the safe direction by construction rather than by convention: a
  ## new call site that forgets the argument under-promises. The opposite
  ## default would make forgetting it ship a tooltip naming a key that does
  ## nothing, which is the defect `keymap.controlLabel` exists to prevent.
  ##
  ## ## Why the inertness is on the buttons and not in a paragraph
  ##
  ## This used to be a full-width pane under a row of prose explaining that
  ## stepping had not started yet. The prose is gone. A control that cannot act
  ## has to say so *as a control*: `.dcbtn.off` carries the disabled surface,
  ## the disabled foreground and `cursor: not-allowed`, `aria-disabled` puts the
  ## same fact on the accessibility tree, and the `title` names the move AND
  ## what it is waiting for. Three channels, all attached to the thing that is
  ## inert, and none of them a sentence a reader has to connect to a button two
  ## panes away.
  ##
  ## `aria-disabled` rather than the `disabled` attribute, deliberately: a
  ## `disabled` button leaves the tab order and, in several browsers, stops
  ## showing its own tooltip — so the one channel that explains WHY it is inert
  ## would be unreachable exactly for the users who most need it. The button
  ## cannot act either way; this page has no script and no form behind it.

  ## ## The scrubber is a control, and this is not where it says so
  ##
  ## A visitor reported the track as something they expected to be able to
  ## drag, and they were right to: it is a timeline with a distinct playhead,
  ## which is the shape of a scrubber in every tool this product is measured
  ## against. `hydrate.bindGestures` now binds that drag to `ct/goto-ticks` —
  ## the same primitive a row click and a deep link use.
  ##
  ## But NOTHING is added here. No `role`, no `tabindex`, no `cursor`. The
  ## affordance is stamped by `markScrubberSeekable`, in the one compilation
  ## that also implements the gesture, for `markRailNavigable`'s reason and one
  ## more of its own: this page is ALSO served without a bundle, and a
  ## `role="slider"` on the crawled artefact would be a control that announces
  ## a range it cannot be moved along. That is the defect family this change
  ## exists to close — after a plus-cursor on rows that were not clickable, and
  ## a `cursor: pointer` that outlived the click handler it belonged to — and
  ## reintroducing it in the fix would be an unpleasant irony. The affordance
  ## and the behaviour are emitted by the same file, so they cannot ship apart.
  ##
  ## `markedTick` is `session_view`'s, not this proc's. Hydration needs the
  ## same answer to paint the handle under a pointer that is still down, and
  ## two roundings of one quantity is two controls: the one drawn and the one
  ## dragged.
  let filled = p.markedTick
  ui:
    tdiv(class = "dc"):
      tdiv(class = "dcbtns"):
        for b in p.buttons:
          # THE CHORD COMPOSES HERE, into the one string that already feeds
          # both `title` and `aria-label` — which is where
          # `session_view.controlLabel`'s note said it would, and the reason
          # the note said so: a chord cannot be put in front of a visitor
          # without passing through a keymap that the dispatcher matches key
          # presses against. `km` is empty on the served page, so this is
          # exactly the old string there.
          let label = controlLabel(b.action, km)
          let why = (if b.enabled: label
                     else: label & " — inert until the replay engine loads")
          # `data-action` names the MOVE, in the wire spelling of
          # `DebugAction`, so hydration can bind a button to the command it
          # already claims to be. It is inert data and not an affordance — the
          # same standing `data-copy` has: no role, no `tabindex`, no handler,
          # and no change to what the button does with scripting off. What it
          # replaces is a hydration that had to identify a control by matching
          # its label text, which would make the toolbar's behaviour depend on
          # its wording.
          # `ct-button-image-md-secondary` is CodeTracer's own icon-button class,
          # and it is what draws this control: `button.styl`'s
          # `[class*="ct-button-image-md-"]` sizes it and
          # `[class*="-button-"][class*="-secondary"]` gives it the surface,
          # hairline and hover. `golden_layout.styl` points its `.lm_controls > *`
          # rule at the same treatment, so a pane control and a toolbar control
          # are one button in both products. `.dcbtn` survives beside it for the
          # two things that are BlockTracer's: the pair spacing, and the inert
          # state, whose contrast was measured and must not become `opacity:0.5`.
          button(class = "dcbtn ct-button-image-md-secondary" &
                         (if b.enabled: "" else: " off"),
                 `data-action` = $b.action,
                 title = why, `aria-label` = why,
                 `aria-disabled` = (if b.enabled: "false" else: "true")):
            # The mark is an SVG and not a text glyph, and `raw` because
            # `components/icons` builds it through the DSL and hands back a
            # string — the same path `footer` takes for the provenance marks.
            #
            # It is `aria-hidden` inside that module, so the button's accessible
            # name stays the one `aria-label` gives it. A mark that announced
            # itself would be a control named twice.
            span(class = "dcglyph"): raw controlMark(b.action)
      tdiv(class = "dctl"):
        for i in 1 .. TimelineTicks:
          # `tickClass` is `session_view`'s, for `markedTick`'s reason: the
          # handle hydration paints under a live pointer and the handle drawn
          # when the engine answers are the same mark, and two spellings of
          # this expression would be two marks that agree until one is edited.
          span(class = tickClass(p, i, filled))
      tdiv(class = "dcstatus"):
        span(class = "dcphase"): text p.statusText
        # §10.8's "the control says so". Rendered only when there is something
        # to say, and carrying the outcome as `data-outcome` so a check can
        # read the STATE without matching the sentence — the same separation
        # `renderPositionNotice` makes with `data-landing`, and for the same
        # reason: a suite that asserted the prose would be a suite that has to
        # be edited to reword a message.
        #
        # `role="status"` and not `role="alert"`: reaching the end of the
        # breakpoints is an ordinary outcome of an ordinary gesture, not a
        # fault, and it must not interrupt what a screen-reader user is doing.
        if p.outcome.len > 0:
          span(class = "dcoutcome", role = "status",
               `data-outcome` = "no-breakpoint"):
            text p.outcome
        if p.totalSteps > 0:
          span(class = "dcsteps num"):
            # GROUPED because `dcsteps` carries no `.copyable` and `totalSteps`
            # is an integer in the view model, so the rule on `groupDigits` puts
            # it on the grouped side. That is the whole justification.
            #
            # IT IS NOT "THE SAME QUANTITY THE CALL TRACE PRINTS", which is what
            # this comment used to say, and the correction matters because the
            # false version is why the change was made at all. Two vd9-r2 lenses
            # filed the pair as "the same quantity printed two ways on one
            # screen" and I believed them. They are two DIFFERENT quantities
            # that are equal by coincidence in this one recording:
            #
            #   * `FixtureTotalSteps = 1315` in `debugger/demo_session.nim` is
            #     the recorded trace's STEP count, from `ct-print --summary`
            #     (`traceSteps = 1315` in `demo/generator.nim` says so);
            #   * the Call Trace's `main` row is 1,315 ACIR OPCODES, under an
            #     opcodes header, and `demo_session.fixtureCallTrace` builds
            #     each frame as `frame(name; depth, step: int; cost: string)` —
            #     step and cost are separate fields. `main` begins at step 1.
            #
            # So grouping this readout did not unify two spellings of one
            # number; it made two unrelated numbers character-identical about
            # 700px apart, where before they at least looked unlike. A vd10-r1
            # adversarial reviewer then read the pair as one quantity and
            # derived an arithmetic impossibility from it, which is three
            # readers misled by the same collision, one of them me, in code.
            #
            # The grouping STAYS: it is correct on its own terms and reverting
            # it would restore a difference that only ever signalled the right
            # thing by accident. What is missing is the readout's UNIT, so the
            # two counters stop reading as one — see QUEUED-DECISIONS.md Q20,
            # queued rather than taken because the identity bar is already
            # measured as over-full at 1440.
            text groupDigits(p.step) & " / " & groupDigits(p.totalSteps)

# ── the metadata pane (§7.1) ───────────────────────────────────────────────

proc metaValue(r: MetaRow): string =
  ## The inside of one row's `dd`.
  ##
  ## A proc returning a STRING rather than a block inlined at the two `dd`
  ## branches below, for the reason `layout.hydrationScriptTag` is one: the
  ## branch is over an ATTRIBUTE, and the isonim DSL emits an attribute whose
  ## value is `""` rather than omitting it, so `dd(\`data-provenance\` = r.x)`
  ## put `data-provenance=""` on every row that is not the provenance row —
  ## which would make `grep -c data-provenance` count metadata rows instead of
  ## provenance markers, and turn the one machine-findable guarantee in this
  ## register into a number that is right for the wrong reason.
  ui:
    tdiv:
      if r.href.len > 0:
        a(href = r.href, class = "identifier"): text r.value
      elif r.badge.len > 0:
        span(class = "badge " & r.badge): text r.value
      elif r.identifier:
        # Rendered in FULL — an address, a target, a cost pair, a decoded
        # argument — so one click selects the whole of it. `Copyable` lives
        # here rather than at either call site for the same reason this
        # helper does: a row must not acquire a second presentation by
        # being in the other list.
        span(class = "identifier " & Copyable): text r.value
      else:
        text r.value
      if r.suffix.len > 0:
        span(class = "muted"): text " " & r.suffix

proc metaRows(rows: seq[MetaRow]; cls: string): string =
  ## One `<dl>` of §7.2 facts. Shared by the overview rows and the decoded
  ## input so a row cannot acquire a second presentation by being in the other
  ## list.
  ui:
    dl(class = cls):
      for r in rows:
        dt: text r.label
        # `data-provenance` ONLY on the row that has one — it is the only
        # machine-findable provenance marker in this register, so it must
        # not also appear, empty, on every other fact.
        if r.dataProvenance.len > 0:
          dd(`data-provenance` = r.dataProvenance):
            raw metaValue(r)
        else:
          dd:
            raw metaValue(r)
        # THE NOTE IS ITS OWN `dd`, SPANNING BOTH COLUMNS.
        #
        # A `dt` may have several `dd`s, so this is ordinary markup rather than
        # a trick — and it is what the round that introduced the provenance row
        # asked for. Put inside the value `dd`, the paragraph inherited
        # `.mddl dd`'s `text-align:right`: nine to fifteen lines of prose set
        # flush-right, ragged-left, at a ~28-character measure, in a pane whose
        # two other paragraphs are flush-left. Three adversarial reviewers
        # across three triples independently named it the single weakest
        # element on the page, and several noted the irony directly — the one
        # element carrying the register's honesty claim was its least readable
        # text.
        #
        # Spanning both columns fixes the measure as well as the alignment. The
        # label gutter sat empty beside a paragraph squeezed into the value
        # column, so the row was tall for no reason: reviewers measured it at
        # 39% of the Transaction pane's height, a LARGER share of its new host
        # than the 17% of the viewport the band it replaced had taken.
        if r.note.len > 0:
          dd(class = "rownote"):
            p(class = "reason measure"): text r.note

proc renderMetadata*(m: MetadataPane): string =
  ui:
    tdiv(class = "md"):
      tdiv(class = "mdhero"):
        span(class = "badge " & m.outcomeBadge): text m.outcome
        # Displayed TRUNCATED, so it is not `Copyable`: selecting the rendered
        # text would yield an ellipsis, which is not the hash. The full value
        # travels on `title` (readable on hover) and on `data-copy` (what
        # hydration reads when it turns this into a copy button).
        span(class = "identifier mdhash", title = m.hash,
             # The DEFAULT 6/4, not 10/8. `tx-detail/wide/light/L1/4` was this
             # same defect on the explorer side: one hash appeared at three
             # lengths on one page because the hero passed 10/8 while every
             # other call took the defaults. Its resolution is recorded in
             # reviews/ledger.json -- the hero took the defaults, leaving the
             # page exactly two forms, one truncation rule and the full value.
             # The debugger pane had inherited the same split.
             `data-copy` = m.hash): text truncHash(m.hash)
      # The hash IN FULL, below the truncation, exactly as the metadata page's
      # hero renders it (`pages/tx.nim`: a truncated `h1` over a full-hash
      # lead). §7.2 section 1 asks for "hash with copy", and after §7.0 this
      # pane is what a visitor and a crawler are served at the transaction's
      # own canonical URL — a page that states its subject's identity only in
      # two different truncations has lost the fact that identifies it. The
      # slim identity bar keeps its truncation, because §8's collapse is a
      # width constraint and this pane is not under it.
      #
      # And because it IS the full value, it is the copy target: one click
      # selects the whole hash. That is what §7.2's "with copy" can honestly
      # mean on a page with no script.
      p(class = "mdfull identifier " & Copyable): text m.hash
      if m.revertReason.len > 0:
        p(class = "mdrevert " & m.revertReasonTone):
          text m.revertReasonLabel & ": " & m.revertReason
      raw metaRows(m.rows, "mddl")
      if m.executions.len > 0:
        tdiv(class = "mdexec"):
          span(class = "mdexectitle"): text "Executions"
          for e in m.executions:
            tdiv(class = "mdexecrow"):
              # The selector is copyable and its availability badge is its
              # immediate sibling, so what is copied never arrives without the
              # qualifier that says how much it is worth.
              span(class = "sel " & Copyable): text e.selector
              span(class = "badge " & e.badge): text e.availability
              if e.reason.len > 0:
                span(class = "reason"): text e.reason
      # §7.2 sections 3 and 8, in the pane rather than only on a page.
      #
      # §7.0 makes the transaction route land in the SESSION where a trace is
      # published, so a fact that lived only on the explorer page would be a
      # fact the product stopped serving — to a visitor and to a crawler
      # alike. §7.1 says "§7.2 specifies *what* that metadata is", so the pane
      # carries §7.2, not a subset of it chosen by what fits.
      if m.payload.len > 0:
        tdiv(class = "mdsec", id = "decoded-input"):
          span(class = "mdexectitle"): text "Decoded input"
          raw metaRows(m.payload, "mddl mdpayload")
          if m.payloadNote.len > 0:
            p(class = "btnote"): text m.payloadNote
      if m.native.len > 0:
        tdiv(class = "mdsec", id = "raw"):
          span(class = "mdexectitle"): text "Raw (chain-native)"
          pre(class = "raw"): text m.native

const SelectionSlotId* = "dbg-selection"
  ## The selection section's id. Named here, beside the other two slots, for
  ## the reason `SelfCostViewId` is: the page emits it, the hydration bundle
  ## re-renders into it and a test addresses it, and a third spelling is a
  ## panel that exists and never updates.

proc renderSelection*(d: SelectionDetail): string =
  ## The current selection, as a section of the transaction pane.
  ##
  ## ## It SUPPLEMENTS the transaction's facts and displaces none of them
  ##
  ## Appended below them, not folded into them and not put above them. Three
  ## reasons, in the order they bind:
  ##
  ## 1. `pages/debug.nim` states this pane's own contract — it "is present in
  ##    every state ... because a visitor deep-linked into a stepping session
  ##    still needs to know what they are looking at". The transaction's
  ##    identity is the thing that must not be displaced by a transient
  ##    selection, so replacing part of it is ruled out before taste enters.
  ## 2. The transaction is the STABLE subject and the selection is the moving
  ##    one. A block that re-renders on every step, placed above a block that
  ##    never changes, makes the fixed facts jump on each step.
  ## 3. It costs no new layout. The pane is already a scrolling stack of
  ##    `.mdsec` blocks (`Decoded input`, `Raw (chain-native)`); this is a
  ##    third one, built from the same three elements, so it inherits the
  ##    pane's scrolling and adds no CSS. The design lint (A5/A7) exists to
  ##    stop a view inventing presentation, and reusing the section idiom is
  ##    how this one avoids doing so.
  ui:
    tdiv(class = "mdsec", id = SelectionSlotId):
      span(class = "mdexectitle"): text d.heading
      if d.kind == selNone:
        # A stated absence, in the voice the replay panes already use. An
        # empty section would be indistinguishable from a broken one.
        p(class = "empty-overlay"): text d.note
      else:
        raw metaRows(d.facts, "mddl")

# ── walking the layout ─────────────────────────────────────────────────────

proc paneBody(kind: PaneKind; s: DebugSessionView): string =
  ## Total over `PaneKind`: a pane CodeTracer adds is a compile error here.
  case kind
  # `s.controls` and not just `s.editor`: the pane's position head reads the
  # session's step, and there is exactly one producer of it. See
  # `renderPositionHead`.
  of paneEditor: renderSource(s.editor, s.controls)
  of paneCalltrace: renderCallTrace(s.calltrace)
  of paneState: renderState(s.state)
  of paneEventLog: renderEventLog(s.eventLog)
  of paneDebugControls: renderControls(s.controls)
  of paneFlow, paneSearch, panePointList, paneScratchpad,
     paneShell, paneFileTree, paneBuildOutput, paneVcs, paneAgentActivity,
     paneTerminalOutput, paneTestResults, paneConstraints, paneProblems,
     paneRequests, paneLowLevelCode:
    # Not placed by `blockTracerReplayLayout`, so unreachable today. Rendered as
    # a named, empty pane rather than left to `else: discard`, because the point
    # of the model's closed enum is that an unplaced pane is visible.
    #
    # `paneFileTree` and `paneBuildOutput` are CodeTracer's PLAT-16 additions,
    # and they arrived here as a COMPILE ERROR on the re-vendor — which is this
    # `case` working as its doc comment says it should. Both are desktop-shell
    # surfaces (a project tree, a build log); BlockTracer serves one recorded
    # transaction and has neither a project nor a build, so neither is placed.
    # They are listed rather than swept into an `else` so that the NEXT pane
    # CodeTracer adds still stops a build here and gets a decision.
    #
    # The re-vendor at the HSF-B1 pin brought seven more (VCS, agent activity,
    # terminal output, test results, constraints, problems, requests) and
    # removed the Timeline (PLAT-51). All seven are desktop or live-session
    # surfaces a recorded transaction does not have, so none is placed.
    #
    # The re-vendor at codetracer f288cfadc3 brought `paneLowLevelCode`, the
    # desktop's own pane for a native frame's disassembly listing. BlockTracer
    # draws a VM's instruction listing inside the Code pane instead (see
    # `editorKeepsStackHeader`), so the separate pane is not placed.
    paneNote("The " & $kind & " pane is not part of BlockTracer's session.")

func editorKeepsStackHeader*(p: EditorPane): bool =
  ## Whether the Code pane needs the stack to name it.
  ##
  ## It does NOT when `renderSource.tabStrip` draws a file strip, because that
  ## strip is a `.lm_header` and is the pane's name — one header per pane, and
  ## the one that names the file is the right one. It DOES in the two states
  ## where no strip is drawn:
  ##
  ##   * no documents at all (`srcAbsent`, or a recording with nothing to show),
  ##     where `renderSource` returns the position head and a reason; and
  ##   * a pane that is ONLY an instruction listing, where the caption names the
  ##     columns instead — `tabStrip`'s own argument, which this agrees with
  ##     rather than overrides.
  ##
  ## A union pane — a listing BESIDE source documents — draws the strip, and the
  ## listing panel carries the caption under it. So the header is never absent
  ## and never doubled, in any of the four states the pane has.
  ##
  ## THE TWO PROCS MUST AGREE AND NOTHING MAKES THEM. `tabStrip` decides what it
  ## draws from `p`, and this decides whether to draw a header over it from the
  ## same `p`; they are in different procs because one is called per panel and
  ## the other once per pane. `test_debug_route` walks all four states and
  ## asserts exactly one header in each, which is what holds them together.
  if p.documents.len == 0: return true
  p.documents.len == 1 and p.documents[0].path == ListingPath and
    p.listingCaption.len > 0

proc paneClass*(kind: PaneKind): string =
  case kind
  of paneEditor: "p-source"
  of paneCalltrace: "p-calltrace"
  of paneState: "p-state"
  of paneEventLog: "p-eventlog"
  of paneDebugControls: "p-controls"
  else: "p-other"

proc paneId*(kind: PaneKind): string =
  ## The capture harness and any deep link address a pane by this id, so it is
  ## derived from the model's own enum spelling rather than hand-listed.
  "pane-" & ($kind).toLowerAscii

proc renderStack(node: LayoutNode; s: DebugSessionView): string =
  ## A tabbed region, switched by `:target`.
  ##
  ## THE PANELS ARE NOW IN SOURCE ORDER, and the reversal this used to need is
  ## gone with the sibling-combinator trick that forced it. The old markup put
  ## the tab strip and the panels in ONE sibling list so a targeted panel could
  ## reach forward to the strip; CodeTracer's nesting puts them in two subtrees
  ## (`.lm_header` and `.lm_items`), which no sibling combinator crosses. The
  ## switch is therefore expressed with `:has()` on the stack — see the
  ## `lm_content`/`lm_tab` block in `debugger_css.nim` — and `:has()` does not
  ## care about order. The whole session is still navigable with scripting off,
  ## which is what the reversal was protecting.
  ##
  ## `activeIndex` is honoured through `btdefault` rather than through DOM
  ## order — the tab and the panel the model names both carry the class, and
  ## the stylesheet opens on it. A restored layout whose active child is its
  ## second renders correctly, which the previous ordering-based mechanism
  ## could not have done.
  var tabs = ""
  var panels = ""
  for i, child in node.children:
    let isDefault = i == node.activeIndex
    tabs.addHtml paneTab(child.title, paneId(child.pane), linked = true,
                         isDefault = isDefault)
    let panel = ui:
      tdiv(class = "lm_content " & (if isDefault: "btdefault " else: "") &
                   paneClass(child.pane),
           id = paneId(child.pane)):
        tdiv(class = "component-container"):
          raw paneBody(child.pane, s)
    panels.addHtml panel
  ui:
    tdiv(class = "ln lm_stack " & weightClass(node.weight)):
      tdiv(class = "lm_header"):
        ul(class = "lm_tabs"):
          raw tabs
      tdiv(class = "lm_items"):
        raw panels

proc renderLayout*(node: LayoutNode; s: DebugSessionView): string =
  ## The walk. Total over `LayoutNodeKind`.
  ##
  ## A row or a column now interleaves `.lm_splitter` elements between its
  ## children — CodeTracer's own panel separator, 4px, drawn by
  ## `golden_layout.styl`. It is `aria-hidden` and inert: GoldenLayout makes
  ## the same element draggable from JavaScript and this route has none, so
  ## `debugger_css.nim` neutralises the resize cursor and the hover highlight
  ## rather than offering a grip that cannot be taken. What it keeps is the
  ## thing the operator asked for and the gap it replaces never was — a drawn
  ## separator between panels, at CodeTracer's weight and colour.
  if node.isNil: return ""
  case node.kind
  of lnPane:
    # The Code pane's header is its file strip, which `renderSource` draws
    # inside the document panel — except in the states where it draws none, and
    # then the stack names the pane as it does every other. See `paneChrome`'s
    # `header` parameter and `editorKeepsStackHeader`.
    paneChrome(node.title, paneId(node.pane), paneClass(node.pane),
               paneBody(node.pane, s), node.weight,
               header = node.pane != paneEditor or
                        editorKeepsStackHeader(s.editor))
  of lnStack:
    renderStack(node, s)
  of lnRow, lnColumn:
    let axis = if node.kind == lnRow: "lm_horizontal" else: "lm_vertical"
    var kids = ""
    for i, c in node.children:
      if i > 0:
        let splitter = ui:
          tdiv(class = "lm_splitter " & axis, `aria-hidden` = "true")
        kids.addHtml splitter
      kids.addHtml renderLayout(c, s)
    ui:
      tdiv(class = "ln " & (if node.kind == lnRow: "row" else: "col") & " " &
                   weightClass(node.weight)):
        raw kids
