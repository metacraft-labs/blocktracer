## The projection the debug route's panes render — one frame of a replay
## session, as plain data.
##
## ## Why this type exists at all
##
## The five panes BlockTracer shows are CodeTracer's (`EditorVM`,
## `CalltraceVM`, `StateVM`, `EventLogVM`, `DebugControlsVM`), and they are
## reactive: signals, memos, an owner scope, a `BackendService` underneath. The
## debug route is rendered by `static_export.nim`, which is a `nim c` of the
## client with **isonim and nim-everywhere on the Nim path and nothing else**
## (`flake.nix`, `packages.default`). Those two facts cannot both be served by
## having the pane renderers read ViewModels directly.
##
## So the renderers read *this* instead: a settled, renderer-free snapshot of
## what the five panes contain at one time coordinate. It has two producers,
## and the split is deliberate:
##
##   * `demo_session.nim` — the static tree's producer. Everything it can
##     derive from published data it derives (identity, outcome, cost, the
##     manifest's execution summary, the source bundle); the replay content it
##     cannot derive without an engine it supplies as clearly-labelled fixture
##     data, exactly as `MockBackendService` does for CodeTracer's own unit
##     tests. That is what makes the debug route renderable today.
##
##   * `tests/tdebugpanes.nim` — the SDK producer, compiled against the real
##     Embed SDK. It drives the five ViewModels through `MockBackendService`
##     and projects them onto the types below, then renders the same panes over
##     the result. This is the half that proves the renderers are renderers of
##     *session* data and not of a bespoke fixture shape.
##
## When `WorkerBackendService` lands, hydration replaces producer one with a
## live session and neither the types below nor a single pane renderer changes.
##
## ## Deliberately not here
##
## No signals, no reactivity, no engine, no measurement and no CSS. A field
## here is a value a pane displays; anything a pane would *compute* belongs to
## the ViewModel that owns it, upstream of this projection.

import std/strutils
import ./source_highlight
export source_highlight
import ./live_frame_gate
export live_frame_gate

# ---------------------------------------------------------------------------
# Phases — Page-Descriptions §8: "Loading is phased and honest — fetching,
# then opening, then positioning — never an indeterminate spinner."
# ---------------------------------------------------------------------------

type
  SessionPhase* = enum
    ## Where the replay **engine** is. Not where the panes are — `hasFrame`
    ## answers that, and the two are deliberately separate.
    ##
    ## The separation is the whole of §7.0 made into a type. The static route
    ## serves a complete, positioned first frame out of published data while
    ## the engine — an 18 MB wasm bundle plus its worker, loaded from
    ## `replay_engine.ReplayEngineBase` — has not been fetched at all. A single
    ## field cannot say both "there is a step on screen" and "nothing can move
    ## it yet", and a page that collapsed them would either draw a loading
    ## skeleton over content it already has, or present inert controls as live
    ## ones. Both are lies this milestone is specifically trying not to tell.
    ##
    ## An enum, not a percentage and not a bool, because §8 requires the page
    ## to *name* the phase.
    spFetching = "fetching"
      ## The engine has not arrived. **This is what the static route serves**,
      ## with the panes already populated behind it.
    spOpening = "opening"
      ## The container is open; the engine is starting.
    spPositioning = "positioning"
      ## Seeking to the requested time coordinate before first paint.
    spReady = "ready"
      ## The engine is live and positioned: the controls can move time. Only
      ## hydration produces this, so no statically exported page carries it.
    spAwaitingGeneration = "awaitingGeneration"
      ## §7.0's `onDemand` row: no trace has been recorded yet. Distinct from
      ## `spFetching`, because nothing is being fetched, and distinct from
      ## `spUnavailable`, because a session CAN exist once generation runs.
      ## Collapsing either pair would make the route offer the wrong action.
    spNotPublished = "notPublished"
      ## The transaction was recorded, and no recording is published at the address
      ## its source pointers give now. Distinct from `spAwaitingGeneration`, because
      ## there is nothing here a visitor can ask to have generated, and from
      ## `spUnavailable`, because a recording is possible.
    spUnavailable = "unavailable"
      ## No session will open. `unavailableReason` says why, and the route
      ## renders metadata with no debugging affordance (§7.0's `absent` /
      ## `unsupported` row).

  SessionIntegrity* = enum
    ## What the recorder verdict says about this trace, as it bears on the
    ## banner above the session (Page-Descriptions §8).
    siUnknown = "unknown"
    siValidated = "validated"
    siDivergent = "divergent"
      ## Non-dismissible banner. Never folded into a phase: a divergent trace
      ## still opens and still steps; what changed is what it may be trusted
      ## to prove.
    siTruncated = "truncated"

func phaseLabel*(p: SessionPhase): string =
  ## The word the visitor reads. §8 forbids an indeterminate spinner, so each
  ## phase has to have a name that means something on its own.
  case p
  of spFetching: "Fetching the engine and the trace"
  of spOpening: "Opening the trace"
  of spPositioning: "Positioning at the requested step"
  of spReady: "Stepping"
  of spAwaitingGeneration: "No trace recorded yet"
  # "No session" was this page's OWN vocabulary on the one surface where the
  # visitor is least likely to share it: `spUnavailable` heads a region that
  # tells a visitor why the thing they came for cannot exist, and the heading
  # named the internal object that will not be constructed rather than the fact
  # about the transaction. §7.0's row is about the trace. VD.1 removed the same
  # class of leak from `availabilityState`, which used to render the serialised
  # enum (`onDemand`) as a badge, and from `roleLabel`, which used to print
  # `feePayer`. The two labels below now say what the sentence under them
  # elaborates, so a reader who only reads headings still learns the state.
  of spNotPublished: "No recording published here"
  of spUnavailable: "No trace, and none possible"

func phaseShortLabel*(p: SessionPhase): string =
  ## The same phase in one word, for the rail in the identity bar.
  ##
  ## §8 requires the loading to be "phased and honest — fetching, then opening,
  ## then positioning". Naming all three and marking the current one is what
  ## satisfies that, and it has to fit on a bar beside the toolbar it explains;
  ## `phaseLabel`'s sentences are for a pane header, where there is room for a
  ## sentence. Two spellings of one enum, both exhaustive `case`s over it, so a
  ## phase added later has to answer both rather than silently inheriting one.
  case p
  of spFetching: "Fetching"
  of spOpening: "Opening"
  of spPositioning: "Positioning"
  of spReady: "Stepping"
  of spAwaitingGeneration: "Not recorded"
  of spNotPublished: "Not published"
  of spUnavailable: "Not recordable"

# ---------------------------------------------------------------------------
# Editor pane — the source view
# ---------------------------------------------------------------------------

type
  AnnotationSlot* = enum
    ## Where a per-line value overlay attaches.
    ##
    ## CodeTracer's omniscience shows values beside the expressions they belong
    ## to (`[x=10] [y=20]`, `[x: 10→20]`, `[→230]`). Two slots, because those
    ## examples are two different things: a value that belongs *at* a column in
    ## the line, and a value that belongs to the line as a whole.
    ##
    ## The distinction is DATA, not a drawing instruction, and the two are
    ## deliberately not two visual treatments today. `renderSource` draws both
    ## in one trailing run after the code, which is what
    ## `Omniscience-Flow.md`'s own wireframe shows —
    ##
    ##     | 5  │  let mut remaining = initial_shield; │ [remaining=10000] |
    ##     | 8  │  let damage = compute(asteroid);  [damage=850]           |
    ##
    ## — and what its `# [x=10] [y=20] [sum=30]` examples show. Splitting a line
    ## of code to inject a label mid-expression is the spec's *Multiline
    ## Visualization*, which it records as "not fully implemented" upstream
    ## either, and it makes the code itself unreadable at the widths this pane
    ## is served at.
    ##
    ## What the slot decides is whether the label CAN be pointed at an
    ## expression: `asInline` carries the source column the value's expression
    ## occupies and reads in that order; `asTrailing` has no column because
    ## nothing in the line's text is what it names. That is exactly the
    ## fidelity rule — a value whose expression `flow_layout` could not find in
    ## the source is never given a column it might be wrong about, it is given
    ## none.
    asInline = "inline"
    asTrailing = "trailing"

  ValueMode* = enum
    ## Which of a recorded step's two values a label shows, and therefore how it
    ## reads. `Omniscience-Flow.md` §"Before/After Values", with its renderings:
    ##
    ## | Mode        | Display                     | Example      |
    ## | ----------- | --------------------------- | ------------ |
    ## | `vmBefore`  | value before the expression | `[x=10]`     |
    ## | `vmAfter`   | value after the expression  | `[→230]`     |
    ## | `vmChanged` | both                        | `[x: 10→20]` |
    ##
    ## Three members and the same three meanings as the Embed SDK's
    ## `FlowValueMode`, spelled `vm*` rather than `fvm*` for the reason
    ## `SourceAvailabilityView`'s members are spelled `src*`: the two enums live
    ## in one scope wherever both are imported, and a distinct prefix removes
    ## the class of mistake rather than relying on qualification at every use.
    ##
    ## `vmChanged` and not `vmBeforeAndAfter`: on this surface the mode's
    ## meaning to a reader is "this line wrote this variable", and that is the
    ## single most valuable thing an inline value can say.
    vmBefore = "before"
    vmAfter = "after"
    vmChanged = "changed"

  LineAnnotation* = object
    ## One value overlay on one line: a variable, its recorded value or values,
    ## and the loop pass it belongs to.
    ##
    ## `iteration` is what keeps the overlay honest across a loop. A line inside
    ## a `for` body has one label per pass, and only the selected pass's may be
    ## on screen — a value from pass 5 rendered while the session is in pass 2
    ## is a value that never existed at this position. It is `-1` for a line
    ## outside any loop, which is always shown.
    slot*: AnnotationSlot
    column*: int          ## 0-based source column of the expression;
                          ## meaningful for `asInline`, `-1` otherwise
    label*: string        ## the expression, e.g. `remaining_shield`
    beforeValue*: string  ## its value entering the line
    afterValue*: string   ## its value leaving the line
    mode*: ValueMode
    iteration*: int       ## the loop pass, or -1 for "outside any loop"

func annotationText*(a: LineAnnotation): string =
  ## The label as one string — the plain-text form of the three renderings.
  ##
  ## The renderer emits the same three shapes as separate spans so the name, the
  ## arrow and the value can be styled apart; this is the single definition they
  ## are both derived from, and it is what travels on `title` and what a test
  ## asserts against. Two spellings of one label would be two chances to render
  ## `10 → 20` as `20 → 10`.
  case a.mode
  of vmBefore: a.label & "=" & a.beforeValue
  of vmAfter:
    # A return value has no expression in the source at all — the spec's
    # `[→230]`. A first assignment does, and reads better as `[shield_pct=90]`
    # than as `[shield_pct→90]`: the arrow means "changed from", and there was
    # nothing to change from.
    if a.label.len == 0: "→" & a.afterValue
    else: a.label & "=" & a.afterValue
  of vmChanged: a.label & ": " & a.beforeValue & " → " & a.afterValue

type
  FlowRail* = object
    ## WHICH LOOP PASS THE PANE IS DRAWING, and nothing else any more.
    ##
    ## It used to be the loop-iteration CONTROL — `Omniscience-Flow.md`'s "Loop
    ## Slider Control", `[Iteration: 3/8]` over a track of `:target` segments,
    ## drawn above the Code pane's file tabs. A reader asked for it to go
    ## (`components/debugger.renderSource`), and with the control went its
    ## renderer, its stylesheet rungs, and every field that existed only to feed
    ## them: the header's line and href, the enclosing function's name, each
    ## pass's trace tick and whether the session had reached it, the
    ## session-versus-displayed pass distinction, and `navigable`.
    ##
    ## What is left is what the PANE still asks. `flow_view.applyFlow` attaches
    ## every pass the window records to the lines — it is the pane's model of
    ## the recording, and the omniscience suite checks it pass by pass — and
    ## `components/debugger.renderAnnotations` draws ONE of them. `selected` is
    ## which, and it is the only thing those two have to agree about.
    ## `loopIndex = 0` is still how a position outside every loop says there is
    ## no pass to choose.
    loopIndex*: int       ## 0 when the position is not inside a loop
    selected*: int        ## the pass whose values and branch claims are drawn

type
  SourceLine* = object
    ## One rendered line of source.
    ##
    ## `anchor` is the stable identity the whole design turns on: a per-line id
    ## that does not move when the pane re-renders, so an overlay, a deep link,
    ## a breakpoint gutter and a scroll-into-view all address the same thing.
    ## It is derived from the file path and the line number, never from a
    ## render-order counter.
    number*: int
    text*: string
    anchor*: string
    executed*: bool       ## the trace visited this line at least once
    current*: bool        ## the session's position is on this line
    compilerAttributed*: bool
      ## THE RECORDING PLACES STEPS ON THIS LINE AND THE PLACEMENT IS NOT
      ## EVIDENCE THAT THIS LINE RAN.
      ##
      ## A source position in a chain recording comes from the contract's
      ## compiled debug map, and a compiler is free to key one compiled
      ## instruction sequence to any one of the source spans that produced it.
      ## Two shapes of that reach this product's pages, both measured on
      ## `aztec-testnet-frames/0x0a807e4e…`:
      ##
      ##   * **A `quote { … }` template body.** Noir's `comptime` derive
      ##     machinery emits code from a template, and the map keys the emitted
      ##     code to the template's own line — so a frame lands on
      ##     `std/cmp.nr:15`, a closure inside `derive_eq`, and on
      ##     `serde/src/serialization.nr:260`, inside `derive_deserialize`.
      ##     `branch_regions.findQuoteBodies` locates these.
      ##
      ##   * **A position the recording's own step order contradicts.** Steps
      ##     15–26 sit at `main.nr:223`, inside `if selector ==
      ##     CHECK_BALANCE_SELECTOR`, and step 100 sits at `main.nr:214`, inside
      ##     the `INCREASE_PUBLIC_BALANCE` arm above it — both inside ONE call of
      ##     `FeeJuice::public_dispatch`, each visited in exactly one contiguous
      ##     run, and the HIGHER line's run finishes 74 steps before the lower
      ##     one's begins. Forward control flow through one invocation cannot do
      ##     that, and a loop cannot produce it either: a loop revisits, which
      ##     would give one of them a second run. So at least one of the two
      ##     attributions is not a place the execution reached, and the
      ##     recording does not say which — which is why BOTH are marked and
      ##     neither is silently corrected.
      ##
      ## WHY THIS IS NOT FOLDED INTO `executed`. The step is real, the recording
      ## really does carry it, and the line really is the map's answer — so
      ## un-marking the gutter would delete a measurement. What is false is the
      ## inference a reader draws, and that is a separate claim needing a
      ## separate mark. `notTaken`/`ran` are also the wrong home: those are
      ## claims about CONTROL FLOW derived from a branch chain's mutual
      ## exclusion, and this is a claim about the DEBUG MAP.
      ##
      ## Empty is "nothing is claimed", as it is for `notTaken` — a line with no
      ## mark is not asserted to be soundly attributed, only unexamined. The
      ## producer is `demo_session.markCompilerAttributed` and it is the only one.
    breakpoint*: bool
      ## The visitor has marked this line, and Continue stops here.
      ##
      ## Part of the RENDERED view rather than a class hydration stamps onto
      ## the DOM, because `renderPanes` replaces the editor pane's `innerHTML`
      ## on every stop: a mark painted directly onto the row would survive
      ## until the visitor's next step and then vanish, which is the one
      ## failure mode a breakpoint must not have. Carrying it here means the
      ## re-render that moves the position also repaints the marks.
      ##
      ## Always `false` on a statically exported page. Breakpoints are a live
      ## session's state — the served frame has no engine to stop — so the
      ## export renders no marks and the field costs it one `false` per line.
    annotations*: seq[LineAnnotation]
      ## Every value the trace recorded on this line, all of them rendered.
      ##
      ## THERE IS NO WIDTH BUDGET HERE, and its absence is the correction. This
      ## field used to be paired with an `elisions` seq: `flow_view.planElision`
      ## measured each chip against the code pane's width in eight quantised
      ## regimes, dropped every label that did not fit, and replaced the dropped
      ## ones with a dashed `+N` chip carrying the rest on `title`. Measured over
      ## the demo session's `0xd663…` window, that arithmetic drew 88 of the 186
      ## recorded values at the WIDEST regime it serves and 0 of them below a
      ## 515px pane — a pane under half the values and, on a phone, an overlay
      ## made entirely of counts.
      ##
      ## CodeTracer desktop budgets nothing. Its inline values are Monaco
      ## `after`-content decorations and every recorded value gets one; the only
      ## thing that gives way is the TEXT INSIDE one box, by
      ## `overflow:hidden;text-overflow:ellipsis` on `.flow-inline-value-box`
      ## (`src/frontend/styles/components/flow.styl:292-311` in codetracer).
      ## A value is never removed and nothing is ever counted. The row simply
      ## runs as wide as it needs and scrolls with the editor's content.
      ##
      ## This pane already had the same answer available: `.src` is
      ## `overflow:auto` and `.srcline` is `min-width:max-content`, so a row
      ## carrying every one of its labels is a row that is wider and scrolls —
      ## it cannot overdraw the code and it cannot leave the pane clipped. The
      ## values were being withheld from a surface that had room to scroll to
      ## them.
    notTaken*: seq[int]
      ## The loop passes in which this line sits inside a branch that was
      ## evaluated and **not taken**, or `[-1]` for a conditional outside every
      ## loop. Empty — the default — means no such claim is being made.
      ##
      ## A SEQ and not a bool, for the reason `LineAnnotation.iteration` is not
      ## one: the demo trace takes `shield.nr:29` on passes 0 and 1 and
      ## `shield.nr:32` on pass 2, so the same line is untaken in some passes and
      ## executed in others. A single flag would be wrong in half of them, and it
      ## would be wrong *silently* — the line would render dimmed while its own
      ## inline value for that pass sat beside it at full strength.
      ##
      ## EMPTY IS NOT "TAKEN". It is "nothing is claimed", which is the state of
      ## every line the pane cannot supply positive evidence about — a branch
      ## the session has not reached, an arm the recorder emitted no step for, a
      ## file in a language with no lexer, and every line of an instruction-level
      ## listing. `flow_view.notTakenPasses` is the only producer and its header
      ## is where that distinction is argued.
    ran*: seq[int]
      ## The loop passes in which a step was RECORDED on this line, inside a
      ## branch arm's interior. `[-1]` for a conditional outside every loop.
      ## Empty means no such claim is being made.
      ##
      ## The affirmative counterpart of `notTaken`, and deliberately its mirror
      ## image rather than its complement: EMPTY IS NOT "DID NOT RUN", exactly as
      ## empty `notTaken` is not "ran". A line with neither is the third state —
      ## the pane cannot tell — and it is a real state with a real cause: an arm
      ## the recorder never instrumented, a branch the session has not reached,
      ## an arm whose chain went two ways in one pass.
      ##
      ## Before this field there were only two renderings and three states, so
      ## "ran" and "cannot tell" were drawn identically — an untaken arm was
      ## dimmed and everything else was left alone, which meant the absence of
      ## dimming carried both "this executed" and "nothing is known". The
      ## marker exists to separate them.
      ##
      ## `flow_view.branchPasses` is the only producer and derives this from the
      ## same evidence in the same walk as `notTaken`, so the two cannot claim
      ## the same line in the same pass.
    tokens*: seq[SourceToken]
      ## The line, partitioned into classified spans by `source_highlight`.
      ##
      ## EMPTY means "render `text` as one text node", which is what a file in a
      ## language no profile covers gets, and what every line got before
      ## highlighting existed. It is deliberately not "a single `tkPlain`
      ## token": the renderer has to be able to tell "lexed, and every run came
      ## out unremarkable" from "not lexed at all", because only the second may
      ## fall back to the pre-highlighting markup.
      ##
      ## Computed once, at static-export time, by `newSourceDocument` — the page
      ## ships no JavaScript, so there is nowhere else it could happen. It
      ## travels WITH the line so that `windowAround`, which copies
      ## `SourceLine`s into a narrower document, keeps the highlighting without
      ## re-lexing and without knowing the language. (`openAtCurrent` was named
      ## here too and no longer exists; the property is the same for any future
      ## narrower.)

  SourceDocument* = object
    ## One file in the editor pane.
    path*: string         ## as the trace interns it, e.g. `src/shield.nr`
    language*: string     ## `noir`, `solidity`, … — used for labelling only
    lines*: seq[SourceLine]
    totalLines*: int
      ## How long the file is when `lines` is a window of it
      ## (`source_document.servedWindow`); 0 when `lines` is the whole file.

  SourceAvailabilityView* = enum
    ## What the source pane can show, and therefore what it must say when it
    ## shows nothing. Mirrors `SourceAvailability` on the Embed SDK's seam.
    ##
    ## The values are prefixed `src` and not `sav`, which is what the seam's own
    ## enum uses. They are two enums with the same three meanings living in one
    ## scope wherever both are imported — `tests/tdebugpanes.nim` projects one
    ## onto the other — and Nim resolves that by qualification, which is a rule
    ## a reader has to keep in their head at every use site. A distinct prefix
    ## costs nothing and removes the class of mistake entirely.
    srcSourceLevel = "sourceLevel"
      ## A bundle resolved; the pane shows code.
    srcUnverified = "unverified"
      ## Code ran, nobody published source for it. Instruction-level stepping,
      ## supply-sources prominent (§14).
    srcAbsent = "absent"
      ## No contract code executed. There is nothing to supply sources *for*,
      ## which is a different sentence.

  EditorPane* = object
    availability*: SourceAvailabilityView
    reason*: string           ## why, when `availability != srcSourceLevel`
    listingCaption*: string
      ## What the rows ARE, for a pane whose documents are an instruction
      ## listing rather than source (`instruction_listing.listingCaption`).
      ##
      ## On the pane and not on the document, for the reason `flow` is: it is a
      ## statement about this RECORDING — how many steps it holds, which columns
      ## it could fill, which bytecode object its counters index — and a document
      ## is a bag of rows that would carry the same caption wherever it was
      ## rendered from.
      ##
      ## Empty on every source-level pane, and empty is how `renderSource` knows
      ## not to draw a caption strip at all. A pane at source level has a tab
      ## strip naming its files instead, which answers the same question.
    attributionNote*: string
      ## What the `?`-marked lines in this pane mean, when there are any.
      ##
      ## A FIELD OF ITS OWN AND NOT AN ADDITION TO `reason`, and the placement is
      ## the point. `renderSource` reads `reason` only inside the INSTRUCTION
      ## LISTING's chrome — correctly, because `reason` is "why this pane is not
      ## at source level" — so a caveat about SOURCE lines appended there is
      ## visible on the one document it is not about. This sentence belongs with
      ## the rung header, above the documents, on both sides of the boundary.
      ##
      ## Empty is the ordinary state: it is set exactly when
      ## `demo_session.markCompilerAttributed` marked at least one line, and the
      ## count it quotes is that proc's return value rather than a second walk.
    coverageNote*: string
      ## WHY the steps this pane cannot place have no source line — which
      ## contract they ran in, and whether the artifact was looked for.
      ##
      ## A SECOND NOTE BESIDE `attributionNote` RATHER THAN A SECOND MECHANISM,
      ## and rather than more text inside the first. The two are about opposite
      ## halves of the same pane: `attributionNote` is about lines that ARE
      ## marked and may be in the wrong place, and this is about steps that are
      ## marked NOWHERE. Merging them would produce one paragraph a reader has
      ## to disentangle, and either sentence is drawn without the other on real
      ## recordings — `0x20ed5b91…` carries both, the eight rung-3 recordings
      ## carry neither, and a recording with a second contract and no `comptime`
      ## template would carry only this one.
      ##
      ## Everything in it is DERIVED: the counts, the contract addresses, the
      ## rung and the resolution verdict all come from
      ## `reader.ContractCoverageView`, folded from `native.replay.contractRungs`
      ## joined with `native.replay.artifacts`. `ssr.debugSessionFor` is the only
      ## producer, and it declines to write anything at all unless the pane has a
      ## rung boundary AND some contract positioned none of its steps — so a
      ## single-contract transaction, and one that positions everything, grow no
      ## note rather than an empty or a manufactured one.
      ##
      ## It travels in the source island for `attributionNote`'s reason and with
      ## the same consequence if it did not: it is folded from the manifest,
      ## which the page does not carry, so a hydrated pane cannot recompute it
      ## and the cause would appear on the served page and vanish on the
      ## visitor's first step.
    valuesNote*: string
      ## That the values are not drawn beside the lines, when the recording is
      ## too long for it (`inlineValuesNote`). Empty otherwise.
    documents*: seq[SourceDocument]
    activeIndex*: int         ## which document the pane shows
    currentLine*: int         ## 0 when the session is not positioned
    flow*: FlowRail
      ## The loop-iteration control, when the session is inside a loop.
      ##
      ## On the PANE and not on a document because it is a statement about where
      ## the SESSION is, not about a file: the same file rendered for a session
      ## outside the loop carries no rail. `flow_view.applyFlow` is the only
      ## producer, and it refuses to produce one at all below source-level
      ## fidelity — see its header.
    breakpointsEnabled*: bool
      ## May the gutter be clicked to set a breakpoint?
      ##
      ## False on every statically exported page, and that is the point. A
      ## breakpoint is a request to an ENGINE — it is `setBreakpoints` on the
      ## wire, and Continue stopping at it — so a served frame with no engine
      ## can host the gutter but not the gesture. Emitting the `role`,
      ## `tabindex` and `aria-pressed` of a control there would put a
      ## focusable, announced button on the page that does nothing when
      ## pressed, which is the failure `toolbarActionId` and `projectControls`
      ## both go out of their way to make impossible on the toolbar.
      ##
      ## Only hydration sets it, and only once the session is live — the same
      ## rule and the same moment as `projectControls(live = true)`.
    positionedSteps*, positionedOf*: int
      ## How many of the recording's steps carry a source position, out of how
      ## many it holds. `0 / 0` on every pane whose text did not come from a
      ## per-step position stream — the fixture's, a listing's, and a bundle
      ## that won because the manifest already claimed `sourceLevel`.
      ##
      ## THE PANE CARRIES THE COVERAGE BECAUSE THE PANE IS WHAT OVERCLAIMS
      ## WITHOUT IT. A recording that positions 86 of its 108 steps shows real
      ## Noir at 86 of them, and the honest frame has to be able to say which
      ## number it is showing and which it is not. Kept as the two counts rather
      ## than a ratio or a bool so the sentence `renderSource` writes is the
      ## measurement and not a rounding of it.
      ##
      ## `positionedOf > positionedSteps` is the partial case, and it is the one
      ## `canHeadline` refuses: an exhibit chosen for the home page may not be a
      ## recording whose stepping runs out of source part-way through, and
      ## CHAIN-CAPTURE.md §6.2 reserves that choice for a person rather than for
      ## whatever appeared in the tree.

const ListingPath* = "avm"
  ## The document path an INSTRUCTION LISTING is filed under, and therefore the
  ## prefix of every one of its rows' anchors (`lineAnchor`).
  ##
  ## IT IS THE ANSWER TO "what kind of rows are these". An `EditorPane` at
  ## `srcUnverified` carrying documents is a listing when — and only when — its
  ## documents are THIS document: `instruction_listing.listingDocument` is the
  ## one producer of them and files every one here, and `session_project`'s live
  ## branch decodes the island by this same name. `components/debugger
  ## .renderSource` reads it for exactly that reason, and the alternative it
  ## replaced (`documents.len > 0`) could not tell a listing from a pane that
  ## had been handed source it is not entitled to show.
  ##
  ## Declared HERE rather than in `instruction_listing`, which re-exports it, so
  ## the renderer can ask what it is looking at without importing a producer.
  ##
  ## SHORT AND SYNTHETIC, deliberately. The recorder interns the executed
  ## object as `/aztec/<txHash>.avm`, and using that would put a 66-character
  ## hash inside every one of a few hundred row ids for no gain — the listing
  ## is one object, so there is nothing for a per-file id to disambiguate. The
  ## interned path is carried on the listing and stated in the caption, which
  ## is where a reader can act on it.
  ##
  ## The extension matters: `source_highlight.profileForDocument` decides by
  ## extension and answers `avm` with NO profile, so a listing is rendered as
  ## the plain text it is rather than coloured by whichever lexer was
  ## available. That is the same refusal `source_document.nim`'s header states,
  ## reached without a special case.

const ReservedWord = "bt-data"
  ## The id of the entry pages' data island. A slug or a data attribute built from
  ## chain text never holds it as bytes, so chain text cannot be mistaken for page data.

func pathSlug*(path: string): string =
  ## Path characters that are not safe in an HTML id, folded to `-`. A slug that would
  ## read as the island's id (`bt-data` in any ASCII case) has that hyphen written `_`,
  ## which the fold produces nowhere else, so no other slug changes and no two differ
  ## only there.
  result = newStringOfCap(path.len)
  for c in path:
    if c in {'a'..'z', 'A'..'Z', '0'..'9'}: result.add c
    else: result.add '-'
  let lower = result.toLowerAscii
  var i = 0
  while true:
    let k = lower.find(ReservedWord, i)
    if k < 0: break
    result[k + 2] = '_'
    i = k + ReservedWord.len

func encodeReservedAttr*(s: string): string =
  ## Chain text as a DATA attribute's value (`data-path`, `data-module`, `data-name`,
  ## `data-anchor`): `%` written `%25`, and the hyphen of each case-folded `bt-data`
  ## written `%2D`, and nothing else changed. `decodeReservedAttr` reverses it exactly.
  let lower = s.toLowerAscii
  result = newStringOfCap(s.len)
  var i = 0
  while i < s.len:
    if s[i] == '%':
      result.add "%25"
    elif s[i] == '-' and i >= 2 and i + 4 < s.len and lower[i - 2 .. i + 4] == ReservedWord:
      result.add "%2D"
    else:
      result.add s[i]
    inc i

func restoreReservedWord*(shown: string): string =
  ## The text of a `reserved-word` span (`entrypage.neutralizeIslandToken`) as the
  ## chain wrote it: the U+2010 the page shows in place of its hyphen made `-` again.
  ## A copy of a value reads its spans through this, so it copies the value.
  shown.replace("\xE2\x80\x90", "-")

func decodeReservedAttr*(s: string): string =
  ## The chain text `encodeReservedAttr` wrote. STRICT: `%25` and `%2D` are the only
  ## sequences it decodes; any other `%` is a `ValueError`, never passed through.
  result = newStringOfCap(s.len)
  var i = 0
  while i < s.len:
    if s[i] == '%':
      if i + 3 <= s.len and s[i + 1 .. i + 2] == "25": result.add '%'
      elif i + 3 <= s.len and s[i + 1 .. i + 2] == "2D": result.add '-'
      else: raise newException(ValueError, "not a reserved-attribute encoding at byte " & $i)
      i += 3
    else:
      result.add s[i]
      inc i

func lineAnchor*(path: string; line: int): string =
  ## The stable per-line id. Path characters that are not safe in an HTML id
  ## are folded to `-`; the line number keeps the id unique within the file.
  "L-" & pathSlug(path) & "-" & $line

func docAnchor*(path: string): string =
  ## The stable per-DOCUMENT id, which the source pane's tab strip targets.
  ##
  ## Same folding as `lineAnchor` and a different prefix, so a document id can
  ## never collide with one of its own line ids.
  "D-" & pathSlug(path)

const InlineValuesMaxSteps* = 2_000
  ## The longest recording whose lines carry their values.
  ##
  ## They come from the engine's `ct/load-flow`, asked at every step and
  ## answered with every step of the call the debugger is in; the request
  ## cannot be bounded. Measured in a browser: 1.2 MB and 0.9 s of a blocked
  ## page per step of the session at 2,034 steps, 85 MB at 21,014. A call is
  ## never longer than its recording, so the recording's length bounds it.

func inlineValuesLoaded*(sourceIsPublished: bool; totalSteps: int): bool =
  ## Whether a live session asks for the values beside the lines: only a pane
  ## at source level draws them, and only a recording short enough can.
  sourceIsPublished and totalSteps <= InlineValuesMaxSteps

func inlineValuesNote*(sourceIsPublished: bool; totalSteps: int): string =
  ## What the code pane says when its lines carry no values for that length.
  if not sourceIsPublished or inlineValuesLoaded(true, totalSteps): return ""
  "This recording is too long to show values beside the lines. The Values " &
    "pane has them for the current step."

func activeIndexOf*(p: EditorPane): int =
  ## The index of the document `activeDocument` returns, or -1 when there is
  ## none — so a caller can address it in place instead of copying it, which
  ## for a CASM listing is tens of thousands of lines on every stop.
  if p.documents.len == 0: -1
  elif p.activeIndex >= 0 and p.activeIndex < p.documents.len: p.activeIndex
  else: 0

func activeDocument*(p: EditorPane): SourceDocument =
  let i = activeIndexOf(p)
  if i < 0: SourceDocument() else: p.documents[i]

func activePath*(p: EditorPane): string =
  ## The active document's path, without copying the document.
  let i = activeIndexOf(p)
  if i < 0: "" else: p.documents[i].path

# ---------------------------------------------------------------------------
# Call trace pane
# ---------------------------------------------------------------------------

type
  CallFrame* = object
    ## One frame. `depth` is the nesting level (0 = entry point); the renderer
    ## turns it into indentation, so the producer never spells a pixel.
    depth*: int
    fn*: string           ## function or entry-point name
    module*: string       ## the contract / module it belongs to
      ##
      ## NO LONGER PAINTED IN THE ROW. It is the row's `data-module` attribute
      ## and part of its tooltip, and `renderCallTrace` gives the whole of the
      ## row's text width to `fn`. The path is what was long; the name is what
      ## the reader came for, and a pane this narrow cannot show both at full
      ## length. `hydrate.rowsOf` reads the attribute — it used to scrape this
      ## string back out of the `.ctmod` element's `textContent`, which is a
      ## coupling to a PRESENTATION choice, and this change is exactly the kind
      ## of edit that would have broken it silently.
    line*: int            ## the frame's source line, or 0 when it has none
      ## Painted beside the name, because a coordinate is a few characters and
      ## a path is not — the same split VS Code and IntelliJ make.
      ##
      ## **It does not, on its own, tell two frames of the same function
      ## apart.** Both producers give the frame's SOURCE location, and a
      ## function is declared once: the demo's two `calculate_damage` frames
      ## carry the same line, and so do two frames of a recursive call. What
      ## separates them is `step`, which is why the row already carries it as
      ## `data-step` and why the selection panel leads with it. Rendered
      ## because it orients the reader in the file, not because it identifies
      ## the frame.
    cost*: string         ## already formatted by the producer
    costUnit*: string
    step*: int            ## the time coordinate the frame starts at
    current*: bool        ## contains the session's position
    anchor*: string
      ## The row's §6.0a recovery anchor, in the link's own wire spelling
      ## (`call:0.2.6`, `src:src/shield.nr:32`). Data, like `step`: it is what a
      ## share link from this row would carry and what
      ## `deeplink_landing.resolveAnchor` matches an incoming link against. A
      ## frame with no derivable anchor carries `""`, which is not an error —
      ## the coordinate alone still names the position while the container is
      ## the one it was taken from.
    foldedBy*: string
      ## The id of the rule that starts this frame's subtree CLOSED, or `""` for
      ## a frame the reader sees open.
      ##
      ## ## Folded is not elided, and this field is the whole difference
      ##
      ## A third of the steps in a typical Aztec public call are inside
      ## poseidon2. The pane starts that subtree shut so the tree reads, and the
      ## frames are all still HERE: `frames` holds every one the recorder wrote,
      ## in order, at its real depth. This marks which of them the renderer draws
      ## as a closed disclosure the reader can open. Nothing is dropped from the
      ## sequence, nothing is summarised out of it, and `selfCostRows` aggregates
      ## over the same complete list it always did.
      ##
      ## It is the RULE'S ID and not a `bool` because a reader who cannot tell
      ## why a node came up shut cannot tell folding from missing data. `foldWhy`
      ## carries the sentence; this carries the name to attribute it to.
    foldWhy*: string
      ## Why this class of code is folded, in a sentence the reader is shown.
      ## Empty when `foldedBy` is.
    hiddenDescendants*: int
      ## Frames inside this one. `0` unless `foldedBy` is set.
    hiddenSteps*: int
      ## Steps inside this one, its own included. `0` unless `foldedBy` is set.
      ##
      ## **BOTH COUNTS ARE READ, NEVER COMPUTED HERE.** They are properties of
      ## the whole recording — `tools/chain/derive-calltrace.mjs` walks every
      ## `Call`, `Return` and `Step` event in the container to get them, and
      ## cross-checks `hiddenSteps` against the recording's own step clock
      ## (`endStep - step`) before writing it down. A view that re-derived them
      ## from the rows it happened to hold would be answering a different
      ## question, and would answer it differently depending on what else the
      ## page had loaded. There is deliberately no `func hiddenSteps(...)` in
      ## this file to tempt anyone.
      ##
      ## Steps is the number that says how much of the trace is behind the
      ## triangle; frames is the number that says how tangled it is. The row
      ## shows both because "2 frames" and "22 steps" answer different
      ## questions and the reader deciding whether to open has both.
    href*: string
      ## Where clicking this row goes, or `""` for a row that is not a link.
      ##
      ## Empty on every statically exported page and non-empty only in a
      ## hydrated one, which is the staging Debugger-Integration §3 asks for:
      ## "until hydration lands such a link would reload the page at a
      ## coordinate the static export cannot honour". The static export still
      ## cannot honour one — a query string does not select a file — so the
      ## PRODUCER decides, not the renderer, and the served page keeps rows
      ## that are rows.

  CallTracePane* = object
    frames*: seq[CallFrame]
    costLabel*: string    ## the column heading, e.g. `gas`, `ACIR opcodes`
    costUnit*: string     ## the unit the column is in, carried ONCE by the
                          ## header rather than repeated on every row. Empty
                          ## means "take it from the frames", so a producer
                          ## that only fills `CallFrame.costUnit` still renders
                          ## a labelled column.
    note*: string         ## what the pane says when `frames` is empty
                          ##
                          ## `sortedByCost` used to sit here, meaning "the
                          ## cost-sorted view is the active one". Nothing ever
                          ## read it — the two views are `:target` alternates
                          ## and CSS decides which is shown — and the view it
                          ## named no longer exists: the second view is now an
                          ## aggregation by function (`selfCostRows`), not an
                          ## ordering of frames. A field carrying a stale
                          ## meaning that no code consults is worse than no
                          ## field, so it is gone rather than renamed.

  SelfCostRow* = object
    ## One function in the aggregate view: its own cost, summed over every
    ## frame of it, with the callees' cost taken out.
    ##
    ## Chrome DevTools' `Bottom-up` and Datadog's `Span List` are aggregations,
    ## not orderings, and the difference is the whole feature: sorting 500
    ## frames gives 500 rows in a new order, and aggregating gives ~30 whose top
    ## row is the answer. A frame is an *occurrence*; this is a *function*, so
    ## `calls` is part of the row rather than something the reader counts.
    fn*: string
    module*: string
    calls*: int           ## how many frames of this function the trace has
    cost*: int            ## summed self cost, in the pane's unit
    unmetered*: bool
      ## At least one frame of this function reported no numeric cost, so
      ## `cost` is a floor rather than the total. Carried rather than hidden:
      ## an aggregate that silently dropped an unmetered frame would rank a
      ## function below one it may well exceed, and nothing on screen would say
      ## the number was partial.

func costValue*(f: CallFrame): int =
  ## A frame's cost as a number, or `-1` when it has none.
  ##
  ## The producer has already FORMATTED the cost for display (`"1,315"`), so the
  ## separators come back out to work with it. A cost column can legitimately
  ## carry `—` for an unmetered frame, and that is `-1` rather than a crash or a
  ## zero — zero would be a claim, and the pane has to be able to say it does not
  ## know.
  for c in f.cost:
    if c in {'0'..'9'}: result = result * 10 + (ord(c) - ord('0'))
    elif c notin {',', '_', ' '}: return -1

func groupDigits*(n: int): string =
  ## `1315` → `1,315`. THE grouping, for every read-only quantity this product
  ## renders, and the reason it is no longer called `formatCost`.
  ##
  ## ## The rule, which existed and was never written down
  ##
  ## Six reviewers across three triples filed digit grouping in round vd9-r2,
  ## every one of them on rubric B7 ("comparable formatting across
  ## magnitudes"), and the sharpest formulations were "two conventions, with no
  ## rule a reader can infer" and "pick one convention for every count and cost
  ## on the page". They were right that no rule could be inferred. They were
  ## wrong that there was none: the code has followed one consistently, and the
  ## defect is that it was followed by accident in one pane and nowhere else.
  ##
  ## **A figure the reader will COPY is rendered exactly as it was published.
  ## A figure the reader only READS is grouped.**
  ##
  ## `.copyable` is `user-select:all`, so the rendered text IS the copied text:
  ## a separator inserted into a copyable figure silently corrupts an on-chain
  ## quantity on its way to a terminal. That is why the Values pane's `10000`
  ## and the metadata grid's fee are ungrouped and MUST stay ungrouped — three
  ## reviewers filed the Values pane as part of the inconsistency and the
  ## correct answer to them is that those digits are a traced program's own
  ## data, sit inside array literals already comma-separated
  ## (`[100, 2000, 200, …]`, which grouping would render genuinely ambiguous),
  ## and are copyable. `ctcost` carries no `.copyable` and is grouped.
  ##
  ## ## What was actually broken, and what was NOT
  ##
  ## The identity bar and the home page rendered the trace's step count
  ## ungrouped while every other read-only count on the page was grouped.
  ## Neither readout is copyable, so both were on the wrong side of the rule
  ## above; they now call this, and that part stands.
  ##
  ## **The reason originally given here was false and is withdrawn.** It said
  ## the identity bar printed "the SAME NUMBER" the Call Trace printed as
  ## `1,315`. It does not. `FixtureTotalSteps` is the recorded trace's STEP
  ## count from `ct-print --summary`; the Call Trace's `main` row is 1,315 ACIR
  ## OPCODES. `fixtureCallTrace` builds frames as
  ## `frame(name; depth, step: int; cost: string)` with step and cost as
  ## separate fields, and `main` begins at step 1. The two are equal only by
  ## coincidence in this one recording.
  ##
  ## Two vd9-r2 lenses conflated them, I believed the conflation, and the change
  ## made the collision WORSE — the two numbers are now character-identical
  ## about 700px apart where they used to look unlike. A vd10-r1 adversarial
  ## reviewer then read them as one quantity and derived an arithmetic
  ## impossibility from it. Three readers misled by the same pair, one of them
  ## in code.
  ##
  ## The grouping is kept because it is right on its own terms — `totalSteps` is
  ## an integer in the view model, not one of the chain-native strings the data
  ## contract forbids the view from reformatting — and because the old
  ## difference only ever signalled anything by accident. The missing piece is
  ## the readout's UNIT; see `reviews/QUEUED-DECISIONS.md` Q20.
  ##
  ## The 19-digit fee is NOT fixed here and must not be fixed by grouping it —
  ## see `reviews/QUEUED-DECISIONS.md` Q16. Two reviewers named the remedy the
  ## rule permits ("lead with an abbreviated magnitude and keep the exact figure
  ## secondary", "carry a scaled form beside the exact one"), and that is a new
  ## element in a facts grid no reviewer has seen, i.e. a taste call.
  let digits = $n
  for i, c in digits:
    if i > 0 and (digits.len - i) mod 3 == 0: result.add ','
    result.add c

func formatCost*(n: int): string =
  ## One Call Trace cost cell. The grouping is `groupDigits`; what belongs to
  ## COST and not to grouping is the em dash: a frame the producer did not meter
  ## has no number, and `-1` is the absence rather than a quantity.
  if n < 0: "—" else: groupDigits(n)

func frameWhere*(f: CallFrame): string =
  ## `zk_shields · src/shield.nr:41` — the frame's place, as one string.
  ##
  ## Both halves are optional and each is omitted when the producer has none,
  ## so a frame with a path and no line reads `src/shield.nr` rather than
  ## `src/shield.nr:0`. Shared by the tooltip and the selection panel: those
  ## two must not be able to disagree about where a frame is.
  result = f.module
  if f.line > 0:
    result.add(if result.len > 0: ":" & $f.line else: "line " & $f.line)

func frameTooltip*(f: CallFrame; paneUnit = ""): string =
  ## The hover text for one call-trace row — what the row stopped painting.
  ##
  ## **Every clause is read off the frame.** A fact the producer did not supply
  ## is absent from the tooltip rather than described by a constant, which is
  ## the same rule the debugger controls' tooltips follow for their chords: the
  ## text is derived from the data, never spelled twice. `paneUnit` is the
  ## column's unit (`CallTracePane.costUnit`), used only when the frame carries
  ## none of its own — the header holds it once for the pane, so a frame need
  ## not repeat it to be describable here.
  ##
  ## The name leads even though the row still paints it in full. The tooltip is
  ## a description of a ROW, and a description that opened with the path would
  ## make the reader find the subject in the second line.
  result = f.fn
  let where = frameWhere(f)
  if where.len > 0: result.add "\n" & where
  var tail: seq[string] = @[]
  if f.step > 0: tail.add "starts at step " & groupDigits(f.step)
  if f.cost.len > 0:
    let unit = if f.costUnit.len > 0: f.costUnit else: paneUnit
    tail.add f.cost & (if unit.len > 0: " " & unit else: "")
  if tail.len > 0: result.add "\n" & tail.join(" · ")
  # WHY THIS NODE CAME UP CLOSED, IN THE ROW'S OWN HOVER TEXT.
  #
  # A fold the reader cannot account for is indistinguishable from missing data,
  # and the counts alone do not say WHY — they say how much. The producer returns
  # the RULE rather than a boolean precisely so this sentence exists to be shown,
  # and this is where a static page can show it: `title` is the only hover text a
  # route that ships no JavaScript can offer, and it reaches keyboard focus and a
  # screen reader, which a CSS-only popover does not.
  #
  # Read off the frame like every other clause. A frame that is not folded adds
  # nothing here, so no row describes a state it is not in.
  if f.foldedBy.len > 0 and f.foldWhy.len > 0:
    result.add "\nFolded by default — " & f.foldWhy & "."

func selfCost*(frames: seq[CallFrame]; i: int): int =
  ## Frame `i`'s cost with its DIRECT callees' cost removed, or `-1` when the
  ## frame itself is unmetered.
  ##
  ## The cost a producer reports is inclusive — the demo's `main` carries the
  ## whole trace's 1,315 — so subtracting the children is what turns "this frame
  ## and everything under it" into "this frame". Direct children are the run of
  ## frames after `i` at `depth + 1`, up to the first frame at `depth` or
  ## shallower; that is the call order the pane is rendered in, and it is the
  ## only structure the pane has.
  let own = costValue(frames[i])
  if own < 0: return -1
  result = own
  let d = frames[i].depth
  for j in i + 1 ..< frames.len:
    if frames[j].depth <= d: break
    if frames[j].depth == d + 1:
      let child = costValue(frames[j])
      # An unmetered child cannot be subtracted, so it is not: the parent's
      # self cost then over-reports rather than under-reports, and
      # `SelfCostRow.unmetered` is what says the number is not exact.
      if child > 0: result -= child
  if result < 0: result = 0

func selfCostRows*(p: CallTracePane): seq[SelfCostRow] =
  ## The call trace aggregated by function, heaviest self cost first.
  ##
  ## This replaces a cost-SORTED view, and the replacement is the point rather
  ## than the ranking. Chrome's `Bottom-up` view answers "which function is this
  ## execution spending itself in", which a reordered frame list does not: the
  ## demo's seven frames become five rows, `calculate_damage`'s two occurrences
  ## become one row carrying `2` and their combined self cost, and the top row
  ## is the answer instead of the start of a comparison.
  ##
  ## Rendered flat by `renderCallTrace`, for the reason the sorted view was:
  ## these rows are not in call order and have no tree, so an indent would draw
  ## a structure the ordering does not describe. Here it is not even a risk —
  ## a function is not a frame and has no depth to draw.
  var index: seq[tuple[fn, module: string]]
  for i, f in p.frames:
    let self = selfCost(p.frames, i)
    var at = -1
    for k, key in index:
      if key.fn == f.fn and key.module == f.module: at = k
    if at < 0:
      index.add (f.fn, f.module)
      result.add SelfCostRow(fn: f.fn, module: f.module)
      at = result.len - 1
    inc result[at].calls
    if self < 0: result[at].unmetered = true
    else: result[at].cost += self
  # Insertion sort, descending by self cost — the same shape the pane's sorted
  # view used, kept because the row count is a pane's worth and a stable sort
  # keeps equal-cost functions in first-call order rather than in an arbitrary
  # one that would change between renders of the same trace.
  for i in 1 ..< result.len:
    let cur = result[i]
    var j = i - 1
    while j >= 0 and result[j].cost < cur.cost:
      result[j + 1] = result[j]
      dec j
    result[j + 1] = cur

# ---------------------------------------------------------------------------
# State pane
# ---------------------------------------------------------------------------

type
  StateValue* = object
    depth*: int           ## nesting inside a structured value
    name*: string
    typ*: string
    value*: string
    changed*: bool
      ## This value DIFFERS from the one the same name held at the position the
      ## session came from.
      ##
      ## Not "increased", not "written by this line", and not directional. Every
      ## motion this product offers has a reverse — step, step in, step out and
      ## continue all run backwards — so "changed" is a relation between two
      ## positions and carries no arrow. A backward step from B to A marks
      ## exactly the rows a forward step from A to B marks, which is the
      ## property that makes the marking readable at all when the visitor is
      ## moving both ways.
      ##
      ## Meaningless on a statically exported page and false there: a served
      ## frame is a landing, and there is no position it was reached from.
    appeared*: bool
      ## This NAME was not in scope at the position the session came from.
      ##
      ## Distinct from `changed` because there is no previous value to have
      ## changed from, and a reader told "changed" would go looking for one. It
      ## is the ordinary case on a step INTO a call, where every local of the new
      ## frame is new — so it has to read as its own thing rather than as a frame
      ## in which everything changed at once.
      ##
      ## The two are mutually exclusive by construction (`live_locals.ValueDiff`
      ## is one enum), and the renderer relies on that rather than restating it.
    origin*: string
      ## What tracing this value to its origin would SHOW, in one line — the
      ## classified terminator expression. Empty means no control is offered
      ## for this row, and empty is the common case: a value the classifier
      ## could not attribute has nothing behind a control, and a control with
      ## nothing behind it is one that cannot succeed.
      ##
      ## Filled only from a summary that is actually classified — a non-zero
      ## confidence and a terminator that is not `unknownSource`. The engine
      ## answers `success: true` with `confidence: 0` and
      ## `terminatorKind: "unknownSource"` for every value it could not
      ## attribute, so keying the affordance off the REPLY rather than off the
      ## CLASSIFICATION would put a control on every row of every session and
      ## have it answer "unknown" on all of them.
  StatePane* = object
    values*: seq[StateValue]
    note*: string
    originNote*: string
      ## Why no value in this pane can be traced to its origin, when none can.
      ##
      ## Set for a recording that published no source: the classifier works by
      ## parsing the right-hand side of a source assignment, so with no source
      ## there is nothing to parse and the honest answer is a sentence rather
      ## than a row of controls that would each answer "unknown". Every chain
      ## capture this explorer publishes is in that state, and saying so is the
      ## correct product behaviour for them, not a degraded one.
      ##
      ## RE-COUNTED OVER `client/dist`, BECAUSE THIS SENTENCE WAS ONE SHORT AND
      ## OVER-GENERAL AT ONCE. It said "on all eight", and the corpus holds TEN
      ## chain captures. `execution.sourceLevel` is false on all ten, so the
      ## origin chain is genuinely unavailable on every one of them — but
      ## `sourceBundles` is empty on only EIGHT. The other two declare a bundle,
      ## because a partly-positioned recording may publish its text while still
      ## refusing the all-or-nothing source-level claim. So two of the ten have
      ## source text in the page and still no origin chain, which is the state
      ## the old sentence said could not exist.
      ##
      ## Empty when the recording DID publish source, whether or not any
      ## individual value turned out to be classifiable.

# ---------------------------------------------------------------------------
# Event log pane
# ---------------------------------------------------------------------------

type
  EventKind* = enum
    ## The four kinds Debugger-Integration §3 puts in one stream, plus program
    ## output, which a Noir trace produces a great deal of.
    ##
    ## An enum and not a string because the pane's whole job is to make the
    ## kinds distinguishable, and the review brief's anti-requirement is "four
    ## kinds rendered identically with only a differing label". A closed set is
    ## what lets the renderer give each one a glyph and a shape.
    evCall = "call"
    evStorageWrite = "storageWrite"
    evEvent = "event"
    evRevert = "revert"
    evOutput = "output"

  EventRow* = object
    kind*: EventKind
    step*: int
    label*: string
    detail*: string
    current*: bool
    anchor*: string       ## §6.0a wire spelling — `log:3`, `sw:shields[0]#1`,
                          ## `revert`. See `CallFrame.anchor`.
    href*: string         ## `""` unless this row is a link. See `CallFrame.href`.

  EventLogPane* = object
    rows*: seq[EventRow]
    note*: string

func eventKindLabel*(k: EventKind): string =
  case k
  of evCall: "call"
  of evStorageWrite: "write"
  of evEvent: "event"
  of evRevert: "revert"
  of evOutput: "output"

func eventKindGlyph*(k: EventKind): string =
  ## A shape per kind, so the kinds differ by more than colour (rubric A7).
  case k
  of evCall: "→"
  of evStorageWrite: "◆"
  of evEvent: "◇"
  of evRevert: "✕"
  of evOutput: "·"

# ---------------------------------------------------------------------------
# Debug controls pane
# ---------------------------------------------------------------------------

type
  DebugAction* = enum
    ## The moves `DebugControlsVM` exposes, in toolbar order. Backward first in
    ## each pair: reverse stepping is the product's premise, and a toolbar that
    ## buries it behind a menu is the finding the review brief names.
    ##
    ## The order is CodeTracer's own — `isonim_debug_controls_view.nim` lays
    ## the desktop toolbar out as `[reverse-next][next]`,
    ## `[reverse-step-in][step-in]`, `[reverse-step-out][step-out]`,
    ## `[reverse-continue][continue]` — because a desktop user reaches for
    ## these by position before they read a glyph.
    ##
    ## It did not used to be. The list was a PALINDROME (all four reverse moves
    ## on the left, all three forward moves on the right) while this very
    ## comment claimed it was paired, and `reverse-step-in` was missing
    ## altogether — three reverse moves against four forward ones on the
    ## surface whose whole premise is that time runs both ways. VD.5's
    ## continuity check against the desktop app found both.
    daStepBackward = "step-backward"
    daStepForward = "step-forward"
    daReverseStepIn = "reverse-step-in"
    daStepIn = "step-in"
    daReverseStepOut = "reverse-step-out"
    daStepOut = "step-out"
    daReverseContinue = "reverse-continue"
    daContinue = "continue"

  ControlButton* = object
    ## A control is an ACTION and whether it can act. Its label and its mark are
    ## derived from the action by `controlLabel` and by
    ## `components/icons`, and are not carried here.
    ##
    ## It used to carry both as data, and two producers — `projectControls` for
    ## the live session and `fixtureControls` for the served page — each held
    ## their own copy of the eight-row table. That is a shape in which the two
    ## renderings of one toolbar can disagree without any check noticing, and
    ## they DID: the copies drifted to the point where `daStepForward`, which
    ## `toolbarActionId` maps to DAP's `next` (Step Over), was labelled "Step
    ## forward" and wore `▶` — the universal Resume mark — while Continue wore
    ## `⏭`, the media "next track" mark a visitor reported as looking like a
    ## music player. Deriving both from the action leaves one place to be wrong.
    action*: DebugAction
    enabled*: bool

  DebugControlsPane* = object
    buttons*: seq[ControlButton]
    statusText*: string
    outcome*: string
      ## What the LAST continue did, when what it did was nothing.
      ##
      ## `Debugger-Integration.md` §10.8: "Where there is no breakpoint to
      ## reach in a direction, the control says so — rather than running to the
      ## end of the recording and stopping there, which reads as a jump the
      ## visitor did not ask for."
      ##
      ## Separate from `statusText`, which is the ViewModel's account of the
      ## session's PHASE and is overwritten on every stop. This is the outcome
      ## of one gesture, it is set only by that gesture, and it is cleared by
      ## the next move — so a stale "no breakpoint ahead" cannot sit over a
      ## session that has since stepped somewhere.
      ##
      ## Empty on every statically exported page and on every ordinary move:
      ## a continue that DID reach a breakpoint says so by arriving there, and
      ## a banner repeating it would be the noise that trains a reader to
      ## ignore the one that matters.
    step*: int            ## the current time coordinate
    totalSteps*: int      ## from the manifest's execution summary
    positioned*: bool     ## whether `step` means anything yet

# ── WHY THIS LIVES HERE AND NOT IN `hydrate/session_project` ──────────────
#
# It is the other half of what `controlLabel` below does: a control is an
# ACTION, and everything else about it — its name, its wire id, and now its
# MARK — is derived from that action rather than carried beside it. The
# `ControlButton` comment above records what happened when two producers each
# kept their own copy of the toolbar: the copies drifted until Step Over was
# labelled "Step forward" and wore the Resume glyph.
#
# It was in `hydrate/session_project`, which is the browser bundle, so the
# SERVED renderer could not reach it. `components/debugger` needs it to ask
# CodeTracer's vendored `debug_control_marks` for a mark — that module is
# keyed by exactly these eight strings — and the alternative was a second
# `case` over the same enum producing the same eight literals, in the file
# whose own comments are about not doing that.
#
# `session_project` still has it: it imports this module and the symbol is
# exported, so the VM dispatch it was written for is unchanged.
func toolbarActionId*(a: DebugAction): string =
  ## BlockTracer's `DebugAction` → the `actionId` `DebugControlsVM
  ## .invokeToolbarStep` dispatches on.
  ##
  ## Two vocabularies, and they agree on six of eight. `daStepForward` is DAP's
  ## `next` and `daStepBackward` is CodeTracer's `reverse-next`; the six others
  ## are spelled identically in both. A total `case` rather than a table so
  ## that a control added to the toolbar is a compile error here — an unmapped
  ## action would otherwise reach the VM as an unknown string, be ignored, and
  ## present as a button that is enabled and does nothing, which is the one
  ## failure mode this whole route is built to avoid.
  case a
  of daStepForward: "next"
  of daStepBackward: "reverse-next"
  of daStepIn: "step-in"
  of daStepOut: "step-out"
  of daContinue: "continue"
  of daReverseContinue: "reverse-continue"
  of daReverseStepIn: "reverse-step-in"
  of daReverseStepOut: "reverse-step-out"

func controlLabel*(a: DebugAction): string =
  ## What the control is CALLED — its `title`, its `aria-label`, and the name a
  ## reader checks a mark against. One total `case`, so a control added to the
  ## toolbar is a compile error here rather than an unnamed button.
  ##
  ## These are DAP's names for the requests behind them, which is what
  ## `toolbarActionId` dispatches and what CodeTracer's desktop toolbar calls
  ## them. Two of them did not used to be. `daStepForward` sends `next` and
  ## `daStepBackward` sends `reverse-next` — Step Over and its reverse — but
  ## they were labelled "Step forward" and "Step backward", which names a
  ## granularity this product does not have a control for and reads, next to a
  ## Step In button, as though the two were alternatives. A visitor who trusted
  ## the label would expect a single-step move and get a whole line.
  ##
  ## ## No chords, and why the tooltips do not name any
  ##
  ## They are absent rather than pending. A visitor asked why the shortcuts are
  ## not in these tooltips, and the answer is that this surface has none to
  ## show: the only `keydown` handler on the controls is the scrubber's
  ## arrow-key seek (`hydrate.bindGestures`), and no stepping command is bound
  ## to a key anywhere in the bundle.
  ##
  ## The desktop app's set cannot simply be adopted. It is F8 / F10 / F11 / F12
  ## with Shift for the reverse of each (`Debugger-Controls.md`), and this is a
  ## page in somebody else's browser: F12 opens the developer tools and a page
  ## cannot prevent it, F11 is fullscreen, and on macOS — where the report came
  ## from — F8/F10/F11/F12 are system media keys unless the visitor has changed
  ## a global setting. A tooltip naming a chord that does not fire is worse than
  ## a tooltip naming none, so this states the name only.
  ##
  ## Choosing a keymap that is honest in a browser is a product decision and is
  ## recorded as open in `Debugger-Controls.md`. When one exists it composes
  ## HERE, into the one string the toolbar already reads, so it cannot be added
  ## to the tooltip without also being bound.
  case a
  of daStepBackward: "Reverse step over"
  of daStepForward: "Step over"
  of daReverseStepIn: "Reverse step in"
  of daStepIn: "Step in"
  of daReverseStepOut: "Reverse step out"
  of daStepOut: "Step out"
  of daReverseContinue: "Reverse continue"
  of daContinue: "Continue"

const TimelineTicks* = 48
  ## The scrubber is a fixed number of discrete ticks rather than a filled bar,
  ## because a filled bar needs a per-render width and an inline `style`
  ## attribute — which `tools/design/check-tokens.mjs` A5 rejects, correctly:
  ## an inline style is a design value no token layer can reach.
  ##
  ## It lives HERE, beside the arithmetic, rather than in the renderer that
  ## used to own it, because hydration now needs the same number to answer
  ## "which tick is the pointer over". Two spellings of 48 would be two
  ## controls: one the renderer draws and one the drag moves.

func lastStep*(totalSteps: int): int =
  ## The LAST TIME COORDINATE A SEEK MAY NAME, given a recording of that length.
  ##
  ## `totalSteps` is a COUNT and the coordinates are ZERO-BASED — `run-to-entry`
  ## parks at 0 and `session_project` records that 0 is a real position — so the
  ## coordinates are `0 .. totalSteps-1` and `totalSteps` itself is one past the
  ## end.
  ##
  ## THAT IS MEASURED, NOT INFERRED, AND WHAT IT COST IS WHY THIS FUNCTION
  ## EXISTS. Driving `ct/goto-ticks` against the published engine over the
  ## deployed build, on a 345-step recording: ticks 343 and 344 answered
  ## normally; tick 345 killed the session with
  ##
  ##     panicked at src/dap_handler.rs:1126:14:
  ##     load_local_calltrace: invalid step_id
  ##     RuntimeError: unreachable
  ##
  ## — a WASM trap, after which the engine answers nothing for the rest of the
  ## visit. A `Home` pressed afterwards did nothing at all.
  ##
  ## Two gestures could request it and both were reachable by a visitor: `End`
  ## on the focused scrubber asked for `totalSteps` outright, and a drag or
  ## click at the extreme right of the track resolved to the same number through
  ## `stepAtFraction`. Nothing in the repository had ever asked for it — the
  ## journeys' drags release at 0.9 and the suites step, so the one coordinate
  ## that traps the engine sat exactly where no check looked.
  max(0, totalSteps - 1)

func fraction*(p: DebugControlsPane): float =
  ## Where the scrubber sits, 0.0 .. 1.0. A float, because the renderer turns
  ## it into a percentage width and nothing else may.
  ##
  ## THE END IS `lastStep`, NOT `totalSteps`. It used to be the count, which
  ## was a comparison against a coordinate the recording does not have: the
  ## fraction could then only reach 1.0 at a step no session can be at, so with
  ## the seek correctly clamped the playhead would stop one tick short of the
  ## end of a trace that had ended. `markedTick` reserves the final tick for
  ## `fraction == 1.0` precisely to make "the trace has ended" a claim rather
  ## than a rounding, and this is the step at which that claim is true.
  ##
  ## The DIVISOR is deliberately still `totalSteps`, and only the terminal
  ## comparison moved. Dividing by `lastStep` would shift every intermediate
  ## position by a fraction of a tick for no reason but tidiness, and the
  ## handle's arithmetic is mirrored by checks that would then disagree with it
  ## everywhere rather than at the one coordinate that was wrong.
  if p.totalSteps <= 0 or p.step <= 0: 0.0
  elif p.step >= lastStep(p.totalSteps): 1.0
  else: p.step.float / p.totalSteps.float

func markedTick*(p: DebugControlsPane): int =
  ## Which tick carries the playhead, 1 .. `TimelineTicks`, or 0 for none.
  ##
  ## Extracted from `renderControls`, unchanged, because the drag needs the
  ## renderer's OWN answer and not a second implementation of it. The handle
  ## painted while the pointer is down and the handle drawn when the engine
  ## answers are then the same tick by construction, rather than two roundings
  ## that agree until one of them is edited.
  ##
  ## NEAREST tick, not the one below it. `int()` truncates, and truncation is a
  ## systematic bias in one direction: the fixture sits at step 128 of 1315 =
  ## 9.7%, which truncated to tick 4 of 48 and read as 8.3%. Every position the
  ## scrubber can show was reported as EARLIER in the trace than it is, by up
  ## to a whole tick; rounding halves the worst case and removes the bias.
  ##
  ## The LAST tick is reserved for `fraction == 1.0`. Rounding would otherwise
  ## let step 1314 of 1315 land on it, and the final tick is not a measurement
  ## — it is the claim that the trace has ended, which is a different kind of
  ## statement from "roughly here" and must not be made by rounding error.
  if not p.positioned: 0
  else: clamp(int(p.fraction * float(TimelineTicks) + 0.5),
              1, (if p.fraction >= 1.0: TimelineTicks else: TimelineTicks - 1))

func tickClass*(p: DebugControlsPane; i, marked: int): string =
  ## The class on tick `i` when the playhead is on tick `marked`.
  ##
  ## The tick AT the position is marked separately from the ticks before it.
  ## Without it the control is a progress bar, and a progress bar at 10% on a
  ## page that is loading an 18 MB engine reads as the engine's load progress
  ## rather than as position in the trace — which is how five of six VD.5
  ## round-1 reviewers described it. The elapsed run says how far; the marker
  ## says WHERE, and the scrubber's only job is the second one.
  ##
  ## A `func` because the renderer is no longer the only caller: hydration
  ## repaints the handle from under a pointer that is still down, and a second
  ## spelling of this expression would be a handle that moves one way while
  ## being dragged and another way when the engine answers.
  "tick" & (if p.positioned and i == marked: " at"
            elif i <= marked: " on" else: "")

func stepAtFraction*(p: DebugControlsPane; f: float): int =
  ## The step a pointer `f` of the way along the track is asking for.
  ##
  ## THE INVERSE OF `fraction`, and it is deliberately continuous rather than
  ## snapped to a tick. The 48 ticks are how the position is DRAWN — a
  ## consequence of A5 forbidding a per-render width — and making them the
  ## resolution of the gesture as well would throw away 27 steps of precision
  ## per tick on this recording for no reason but the renderer's constraint.
  ##
  ## Rounded rather than truncated, for `markedTick`'s reason: truncation would
  ## make every drop land at or before the point the visitor released, never
  ## after, which is a bias and not a rounding.
  ##
  ## Clamped to 1, never 0: `positioned` is `step > 0`, so a seek to step 0
  ## would ask the session to report that it has no position — a state the
  ## engine cannot be in and the scrubber must not request.
  ##
  ## AND CLAMPED ABOVE TO `lastStep`, WHICH IS NOT `totalSteps`. It was, and a
  ## drag or click at the extreme right of the track therefore asked for a
  ## coordinate one past the end of the recording — which does not fail, it
  ## TRAPS the WASM engine and ends the session. See `lastStep` for the
  ## measurement. The upper bound belongs here as well as at the sender,
  ## because the number this returns is also the number the handle is painted
  ## at: clamping only when sending would leave the playhead drawn at a
  ## position the session was never taken to.
  if p.totalSteps <= 0: 0
  else: clamp(int(clamp(f, 0.0, 1.0) * float(p.totalSteps) + 0.5),
              1, lastStep(p.totalSteps))

# ---------------------------------------------------------------------------
# The transaction metadata pane (Page-Descriptions §7.1)
# ---------------------------------------------------------------------------

type
  MetaRow* = object
    ## One label/value pair of §7.2's facts.
    ##
    ## §7.1 requires the pane and the pre-rendered page to render **from one
    ## source**. This is that source: `viewutil.txMetadataRows` builds the seq
    ## once, the explorer's overview grid renders it, and the pane renders it.
    ## Two producers of the same facts is the failure mode the milestone names,
    ## so there is exactly one.
    label*: string
    value*: string
    suffix*: string       ## a muted trailer — a unit, a token symbol
    identifier*: bool     ## render as a machine value (mono)
    badge*: string        ## a badge class, "" for none
    href*: string         ## a link target, "" for none
    dataProvenance*: string
      ## When set, the row's `dd` carries `data-provenance="<kind>"`.
      ##
      ## Exactly one row ever sets it — the provenance row — and it is here
      ## rather than left to the label because the label is COPY. Every check
      ## that asks "does this page state where its data came from" finds the
      ## marker by this attribute: the corpus checks, the provenance suite, and
      ## the reviewers' expectation blocks. Keying them on the string "Data"
      ## would make a copy edit silently delete the guarantee.
      ##
      ## It matters most in the debugger register, which since 2026-08-31 has no
      ## band and no chip: this attribute is the only machine-findable
      ## provenance marker on those 74 pages, and without it "every chain-scoped
      ## page carries a marker" would be true of the explorer and false here,
      ## with nothing to say so.
    note*: string
      ## A producer's own sentences about this fact, quoted — rendered under the
      ## value, one rung quieter, the relationship `.notice .reason` already
      ## gives the §14 treatments in the explorer register.
      ##
      ## Added for the provenance row, which is the first fact here whose value
      ## is a three-word badge and whose evidence is three sentences about an
      ## endpoint, a moment and a block range. Every other row's value IS the
      ## whole fact, so `note` is empty on all of them and renders nothing.
      ##
      ## It is a field on the ROW and not a second list beside it, because §7.1's
      ## rule is that the pane and the page render these facts from one source:
      ## a note that travelled separately would be a second source, and the two
      ## could come to disagree about which fact it belonged to.

  ExecutionRow* = object
    ## One execution's trace state — the Aztec private/public split, honestly.
    selector*: string
    availability*: string
    reason*: string
    badge*: string

  MetadataPane* = object
    chain*: string
    hash*: string
    outcome*: string
    outcomeBadge*: string
    revertReason*: string
    revertReasonLabel*: string
      ## What to call `revertReason`. Carried rather than derived in the pane
      ## because the pane must not hold a second opinion about the outcome
      ## vocabulary — `viewutil.outcomeReasonLabel` owns it, and the
      ## transaction page reads the same function.
    revertReasonTone*: string
      ## How severe `revertReason` is, as a class the stylesheet colours.
      ##
      ## Carried for the same reason as the label, and it has to travel WITH
      ## the label rather than be assumed by the stylesheet: a rule that
      ## painted every reason in the danger colour would render the demo's
      ## Aztec split transaction — `partial`, both halves succeeded — in red,
      ## which is the label defect `outcomeReasonLabel` fixed, made again in
      ## colour. Naming the outcome correctly and then colouring it as a
      ## failure says the same wrong thing twice as loudly.
    rows*: seq[MetaRow]
    executions*: seq[ExecutionRow]

    payload*: seq[MetaRow]
      ## §7.2 section 3 — the decoded input, as rows from the same producer as
      ## `rows`. Carried by the PANE and not only by an explorer page because
      ## §7.0 makes the transaction route land in the session for a published
      ## trace: a fact that lived only on a page nobody is served any more is a
      ## fact the product lost.
    payloadNote*: string
      ## Why the parameters are raw bytes, when they are.
    native*: string
      ## §7.2 section 8 — the chain-native transaction and receipt JSON,
      ## verbatim, already formatted by the producer. Empty when the tree
      ## publishes none.

# ---------------------------------------------------------------------------
# Where the link landed (Debugger-Integration §6.0a)
# ---------------------------------------------------------------------------

type
  PositionNotice* = object
    ## §6.0a's verdict about the link this page was opened with, reduced to the
    ## two things a pane renderer needs: a machine-readable outcome and the
    ## sentence to show.
    ##
    ## Two plain strings and no import of the Client SDK, deliberately. This
    ## module is the renderer-free projection every pane reads and is compiled
    ## twice — by `static_export.nim` and by `nim js` — and the SDK's facade
    ## does not compile for the second (`std/sha1`). The DECISION belongs to
    ## `blocktracer_client_deeplink.resolvePosition`, which owns §6.0a's
    ## precedence and writes the sentence so every consumer says the same true
    ## thing; `deeplink_landing.nim` is what carries its answer here. What this
    ## type must never become is a second opinion about the same question.
    outcome*: string
      ## `PositionOutcome`'s wire spelling — `exact`, `recoveredByAnchor`,
      ## `nearestEnclosingFrame`, `startOfExecution`, `noReplayableArtifact` —
      ## or `""` when no link asked for a position and there is nothing to
      ## decide. An ORDINARY visit is `""`, not `exact`: "the link was honoured
      ## exactly" and "there was no link" are different facts, and only the
      ## second may render nothing.
    statement*: string
      ## The sentence. Non-empty for every outcome §6.0a calls visible, and
      ## empty for `exact` — which is the one branch that is allowed to be
      ## silent, because the page is showing precisely what was asked for.

func isVisible*(n: PositionNotice): bool =
  ## Whether the visitor must be told. §6.0a: "Every branch below (2) is
  ## visible. The client never silently lands somewhere other than where the
  ## link pointed."
  n.statement.len > 0

# ---------------------------------------------------------------------------
# The session
# ---------------------------------------------------------------------------

type
  DebugSessionView* = object
    ## Everything the debug route renders. One value, so a producer cannot
    ## supply half a session and a renderer cannot reach for a second source.
    chain*: string
    txHash*: string
    blockHeight*: int
    blockLabel*: string
      ## The bar's ordering coordinate, in the chain's own unit: "block 19000000",
      ## or "checkpoint 336806210" on a checkpoint-ordered chain, whose
      ## `blockHeight` is the zero default and printed "block 0".
    blockHash*: string
    outcomeLabel*: string
    outcomeBadge*: string
    finality*: string

    phase*: SessionPhase
      ## Where the ENGINE is. See `SessionPhase`.
    hasFrame*: bool
      ## Whether the panes carry a positioned frame. True on the static route
      ## for a published trace, where `phase` is still `spFetching`.
    engineBase*: string
      ## The origin+prefix the engine will be loaded from
      ## (`replay_engine.ReplayEngineBase`), recorded in the page so a reader
      ## can see which origin this build trusts.
    engineCrossOrigin*: bool
    engineBytes*: int
      ## What the visitor is waiting for, in bytes. Shown as a quantity,
      ## because "loading" with no number is the indeterminate spinner §8 rules
      ## out with different words.
    unavailableReason*: string
    unavailableDetail*: string
      ## The PRODUCER's reason for this execution, where the tree published one.
      ##
      ## Separate from `unavailableReason` and never merged into it, for the
      ## reason `components/degraded.DegradationNotice.detail` gives on the
      ## explorer's side of the same split: the first sentence is ours and is a
      ## function of an enum, the second is the pipeline's own words about this
      ## transaction, and folding the two together would turn evidence into
      ## prose. `Trace-Artifacts` requires the reason on every `absent` and
      ## `unsupported` execution, and until VD.6 nothing on this route rendered
      ## it — the debug address of a transaction that can never be debugged said
      ## only what its enum said, which is the same on every such transaction on
      ## every chain.
    integrity*: SessionIntegrity
    integrityDetail*: string
    scopeTitle*, scopeDetail*: string
      ## THE NARROW CLAIM, SAID OUT LOUD — the undismissable qualifier above the
      ## debugger that names what the replay was checked against and what it was
      ## not.
      ##
      ## A SEPARATE PAIR FROM `integrity`/`integrityDetail`, and the separation
      ## is the point. `integrity` is a VERDICT: divergent, truncated, validated
      ## — one of them, and the banner it draws is that verdict. This is a
      ## QUALIFICATION of a verdict that stands: the replay really did reproduce
      ## every published effect, so `siDivergent` would be false, and the four
      ## state-tree roots really do disagree with the block's, so silence would
      ## be an overclaim. Folding this into the enum would have forced a choice
      ## between two statements that are both true.
      ##
      ## Filled by `ssr.debugSessionFor` from `TxView.replay` and the manifest's
      ## `validation.oracle`; empty on every session with nothing to qualify,
      ## and `pages/debug.banner` draws nothing for an empty pair. Carried as
      ## PROSE rather than as the numbers because the numbers already travel on
      ## `TxView.replay` and this route is not their second producer — see the
      ## composition site.
    reconstructed*: bool
      ## The trace was heuristically reconstructed rather than recorded.
      ##
      ## Orthogonal to `integrity`, and deliberately a separate field:
      ## Trace-Artifacts.md §2.3a calls a trace that is BOTH `ready` and
      ## reconstructed the case where "presenting the second as a native
      ## execution trace is the confident lie". Folding it into the integrity
      ## enum would make a reconstructed-and-validated trace indistinguishable
      ## from a recorded one, which is the lie.

    timeCoordinate*: int      ## the `?t=` the URL asked for; 0 when absent
    containerPath*: string    ## the published container, for the download action
    containerBytes*: int
    liveFrameGate*: LiveFrameGate
      ## Which steps ran in a class whose source may be shown, for the call trace
      ## the replay engine draws after hydration (`live_frame_gate`). The page
      ## carries it in the source island; the served call trace is already gated.
    traceContentHash*: string
      ## `traceContentHash` of the artifact this page currently recommends
      ## (Trace-Artifacts.md §2.8), algorithm tag and all.
      ##
      ## Not a pin and not part of any URL. Debugger-Integration §6.0 is
      ## explicit: the link "still resolves to whatever is currently
      ## recommended, so a corrected trace reaches every reader", and `c` only
      ## answers whether the coordinate transfers. This is the value a visitor's
      ## `c` is compared against, which is why it has to be on the SERVED page —
      ## the comparison happens in a browser, before the engine has opened
      ## anything, and there is nowhere else it could come from.
    languages*: seq[string]

    landing*: PositionNotice
      ## What §6.0a's precedence decided about the link this page was opened
      ## with, and the sentence the visitor is owed for it.
    landingCoordinate*: int
      ## The coordinate that precedence produced, or `0` for a branch that
      ## produced none. Separate from `timeCoordinate`, which is what the URL
      ## ASKED for: the two differ in exactly the branches the notice exists to
      ## announce, and collapsing them would make the page unable to say that
      ## they had.

    editor*: EditorPane
    calltrace*: CallTracePane
    state*: StatePane
    eventLog*: EventLogPane
    controls*: DebugControlsPane
    metadata*: MetadataPane

func opensASession*(v: DebugSessionView): bool =
  ## Whether this route may present a debugging affordance at all.
  ## §7.0: `absent` and `unsupported` get "no debugger, and no pretence of one".
  v.phase notin {spUnavailable, spNotPublished}

func engineLive*(v: DebugSessionView): bool =
  ## Whether the controls can actually move time. The one predicate the
  ## toolbar's enablement is allowed to read: a button that is enabled without
  ## an engine behind it is the affordance that lies on click.
  v.phase == spReady

func canShare*(v: DebugSessionView): bool =
  ## A share link needs a published container and a position — NOT a live
  ## engine. Sharing the frame you are looking at is exactly what someone does
  ## while the engine is still arriving.
  v.hasFrame and v.containerPath.len > 0

# ---------------------------------------------------------------------------
# The selection panel — one place for the detail no pane has room for
# ---------------------------------------------------------------------------
#
# ## Why this exists, and why it is not a call-trace feature
#
# The call trace truncated its rows. So does the event log (`.evdetail` is the
# flexible column and it clips; at 720px it is `display:none`). So does the
# source pane's listing, whose rows carry a program counter, an opcode and a
# gas reading in one text cell. Every one of those is the SAME shortage —
# there is nowhere to put detail — and every one of them was on its way to
# inventing its own escape hatch.
#
# One area showing the full context of the current selection serves all of
# them, and serves the next pane too. A pane's job here is to contribute a
# `SelectionDetail`; the panel renders whatever it is given and never learns
# what a call frame is.

type
  SelectionKind* = enum
    ## What the selection IS. The renderer switches on nothing else.
    selNone = "none"
    selFrame = "frame"
    selEvent = "event"
    selLine = "line"

  SelectionDetail* = object
    kind*: SelectionKind
    heading*: string
      ## What the section calls itself, and it says WHICH of the two questions
      ## it is answering — "Selected frame" or "Current frame". A panel that
      ## showed the position under the word "Selected" would report a click
      ## that never happened.
    subject*: string    ## the one identifier the section leads with
    facts*: seq[MetaRow]
      ## Rendered by the SAME `metaRows` the transaction's own facts use, so a
      ## fact cannot acquire a second presentation by being about a frame
      ## instead of about a transaction — the rule §7.1 already imposes on the
      ## metadata pane, extended to the pane it now sits in.
    note*: string       ## why there is nothing, when `kind == selNone`

func selectionFact(label, value: string; identifier = false;
                   suffix = ""): MetaRow =
  MetaRow(label: label, value: value, identifier: identifier, suffix: suffix)

func selectionDetail*(v: DebugSessionView): SelectionDetail =
  ## The current selection, as facts.
  ##
  ## ## It tracks the selection, and falls back to the POSITION
  ##
  ## Not a taste call — the architecture decides it. A statically exported page
  ## ships zero JavaScript, so it has no click-selection at all; a
  ## selection-only panel would be blank on every served page, which is exactly
  ## the artefact §7.0 calls "the session's first frame rendered from published
  ## data". And in the hydrated build the two collapse into one thing anyway:
  ## `hydrate.rowHandler` turns a click on a row into `ct/goto-ticks`, so
  ## clicking a row MOVES the session, and `CallFrame.current` — which is
  ## `CalltraceVM.selectedEntry` — is what a click produced. There is no third
  ## state to track.
  ##
  ## ## Precedence
  ##
  ## Frame, then event, then line. A frame answers "where am I in the program"
  ## most specifically, and on a positioned session all three are true at once;
  ## the event log becomes the subject on a session that has events and no
  ## frames, and the line on one that has neither. Every branch is reachable —
  ## `srcUnverified` sessions with an instruction listing have lines and no
  ## frames, which is the rung-3 case this route serves the most of.
  let unit = (if v.calltrace.costUnit.len > 0: v.calltrace.costUnit
              elif v.calltrace.frames.len > 0: v.calltrace.frames[0].costUnit
              else: "")

  # WHICH FRAME THE SESSION IS IN, from the mark if there is one and from the
  # POSITION if there is not.
  #
  # `CallFrame.current` is `CalltraceVM.selectedEntry`, and on a live session
  # that signal is read and never written — nothing in the hydration bundle or
  # in the Embed SDK's own projection sets it, because a click on a row is
  # `ct/goto-ticks` and the session's answer is a POSITION, not a selection. So
  # on a hydrated session no frame is ever marked, and a panel that waited for
  # the mark showed the source line on the one kind of session that has the
  # most frames to describe. Measured, on the hydrated calls-and-recursion
  # trace: 49 frames drawn, none marked.
  #
  # Frames are in call order and each carries the coordinate it STARTS at, so
  # the frame containing the position is the last one that started at or before
  # it. That is a fact about the rows the pane is already showing, derived here
  # rather than asked of an engine — and it is the same relation
  # `deeplink_landing.startCoordinate` uses to land a link on a frame.
  var chosen = -1
  for i, f in v.calltrace.frames:
    if f.current:
      chosen = i
      break
  # `positioned` alone. The `and v.controls.step > 0` that used to stand here
  # asked the STEP whether the session had a position, and 0 is a real position
  # — the first step of the trace — so it was a sentinel colliding with a valid
  # value, the same family as the one that broke the jump in
  # `hydrate/session_project.nim`. `positioned` is the fact and is already to
  # hand. (`f.step > 0` below is a different question and stays: it asks whether
  # a FRAME states a starting step at all, and frames begin at 1.)
  if chosen < 0 and v.controls.positioned:
    for i, f in v.calltrace.frames:
      if f.step > 0 and f.step <= v.controls.step: chosen = i

  if chosen >= 0:
    let f = v.calltrace.frames[chosen]
    result.kind = selFrame
    result.heading = "Current frame"
    result.subject = f.fn
    result.facts.add selectionFact("Function", f.fn, identifier = true)
    let where = frameWhere(f)
    if where.len > 0:
      result.facts.add selectionFact("Source", where, identifier = true)
    result.facts.add selectionFact("Depth", $f.depth)
    # LEADS the coordinates, and is the reason the panel earns its place in a
    # recursion trace: it is the one fact that differs between two frames of
    # the same function. The line does not — see `CallFrame.line`.
    if f.step > 0:
      result.facts.add selectionFact("Starts at step", groupDigits(f.step))
    if f.cost.len > 0:
      result.facts.add selectionFact("Cost", f.cost, suffix = unit)
    if f.anchor.len > 0:
      result.facts.add selectionFact("Share anchor", f.anchor,
                                     identifier = true)
    return

  for r in v.eventLog.rows:
    if not r.current: continue
    result.kind = selEvent
    result.heading = "Current event"
    result.subject = r.label
    result.facts.add selectionFact("Kind", eventKindLabel(r.kind))
    if r.label.len > 0:
      result.facts.add selectionFact("Where", r.label, identifier = true)
    # The column the event log clips, and the one the 720px breakpoint drops
    # outright. This is where it becomes readable again.
    if r.detail.len > 0:
      result.facts.add selectionFact("Detail", r.detail, identifier = true)
    if r.step > 0:
      result.facts.add selectionFact("Step", groupDigits(r.step))
    if r.anchor.len > 0:
      result.facts.add selectionFact("Share anchor", r.anchor,
                                     identifier = true)
    return

  if v.editor.documents.len > 0 and v.editor.currentLine > 0:
    let doc = activeDocument(v.editor)
    result.kind = selLine
    result.heading = "Current line"
    result.subject = doc.path & ":" & $v.editor.currentLine
    result.facts.add selectionFact("File", doc.path, identifier = true)
    result.facts.add selectionFact("Line", $v.editor.currentLine)
    # `positioned` alone, for the reason above: a session standing on step 0 is
    # standing somewhere, and suppressing its readout told the visitor it had no
    # position when it had the first one.
    if v.controls.positioned:
      result.facts.add selectionFact("Step", groupDigits(v.controls.step))
    # The row's own text. On a source-level session that is the line of code;
    # on a rung-3 session it is the instruction listing's row, which is where
    # the program counter, the opcode and the gas reading live — three facts
    # that have never had anywhere to be read at full width.
    for ln in doc.lines:
      if ln.number == v.editor.currentLine and ln.text.len > 0:
        result.facts.add selectionFact(
          (if v.editor.listingCaption.len > 0: "Instruction" else: "Source"),
          ln.text.strip(), identifier = true)
        break
    return

  result.kind = selNone
  result.heading = "Selection"
  # The same voice the three replay panes use when they have no frame, and for
  # the same reason: a panel that renders empty is indistinguishable from one
  # that is broken.
  result.note =
    if not v.hasFrame:
      "This session has no position yet, so there is nothing to describe. " &
      "Selecting a row in the Call Trace or the Event Log will fill this in."
    else:
      "No row is selected."

func canHeadline*(v: DebugSessionView): bool =
  ## Whether this session may be the HOME PAGE's featured exhibit.
  ##
  ## THIS IS A POSITIVE RULE, AND THAT IS THE WHOLE POINT OF IT. Every clause
  ## below names something the page will actually SHOW — source text, a named
  ## frame, a named local, a container with bytes in it. None of them names a
  ## session to avoid.
  ##
  ## The rule it replaces was `hasFrame and integrity == siValidated and not
  ## reconstructed`, which is three ways of saying "nothing is wrong with it".
  ## Nothing was wrong with what it picked, either: the home page featured
  ## `aztec-testnet/tx/0x0858d644…`, a real transaction with a real container
  ## that stops at step 128 of 345 and steps normally. It is rung 3 — an Aztec
  ## contract class publishes no debug symbols — so its panes correctly say, on
  ## the front page, under "the deepest view into every transaction":
  ##
  ##   "Calls and storage writes are recorded against program counters rather
  ##    than source lines."
  ##   "Frames are recorded, and without a file map they carry no function names
  ##    or source positions."
  ##   "This recording carries no variable names: naming a local needs debug
  ##    symbols, which an Aztec contract class does not publish."
  ##
  ## Those three sentences are correct and they stay exactly where they are, on
  ## that transaction's own page. What was wrong was the CHOICE OF SUBJECT: the
  ## fidelity ladder's floor as the shop window for the ladder.
  ##
  ## An exclusion — "not the rung-3 one" — would have fixed that instance and
  ## nothing else, because it names the case that was reported rather than the
  ## property that was missing, and it silently promotes the next-worst subject
  ## the moment the data changes. So the clauses are the properties the exhibit
  ## must HAVE, and a tree that holds nothing with them features nothing. See
  ## `ssr.demoSessionFor`, which has no fallback arm on purpose.
  if not v.hasFrame: return false
  # A container that exists, has bytes, and is the one this page recommends.
  # `canShare` asks the first of these for a link; a headline is a stronger
  # claim than a link, so it asks all three.
  if v.containerPath.len == 0: return false
  if v.containerBytes <= 0: return false
  if v.traceContentHash.len == 0: return false
  # Recorded, reproduced, and not heuristically rebuilt. `siDivergent` and
  # `siTruncated` are real recordings that the product publishes and steps —
  # they are simply not what a first impression should be arguing about.
  if v.integrity != siValidated: return false
  if v.reconstructed: return false
  # It has somewhere to step TO, and it is standing somewhere.
  if v.controls.totalSteps <= 0: return false
  if v.controls.step <= 0: return false
  # SOURCE POSITIONS: the pane resolved a bundle and holds lines, and the
  # session is positioned on one of them.
  if v.editor.availability != srcSourceLevel: return false
  if v.editor.documents.len == 0: return false
  if v.editor.currentLine <= 0: return false
  # …and it does not run out of source part-way through. A partly positioned
  # recording is a real one and this product now shows it (see `positionedSteps`
  # and `withSourcePositions`), but the home page's exhibit is a first
  # impression, and one that steps into "no source position for this step" is an
  # argument rather than a demonstration. CHAIN-CAPTURE.md §6.2 puts this choice
  # with a person; the refusal keeps it there instead of letting the strongest
  # capture in the tree take the slot by arriving.
  if v.editor.positionedOf > 0 and
     v.editor.positionedSteps < v.editor.positionedOf: return false
  var hasLines = false
  for d in v.editor.documents:
    if d.lines.len > 0: hasLines = true
  if not hasLines: return false
  # NAMED FRAMES: a call trace whose rows carry function names, not depths.
  if v.calltrace.frames.len == 0: return false
  for f in v.calltrace.frames:
    if f.fn.len == 0: return false
  # NAMED LOCALS: the state pane names what it is showing.
  if v.state.values.len == 0: return false
  for s in v.state.values:
    if s.name.len == 0: return false
  true

func truncHash*(h: string, lead = 6, tail = 4): string =
  ## `0x27a6c250…9a6c` — a middle-truncated hash for dense tables and for the
  ## metadata pane's hero.
  ##
  ## It lived in `viewutil` — which imports `blocktracer_client`, `reader` and
  ## `std/json`, and therefore the filesystem. `components/debugger.nim` used
  ## exactly one symbol from it, this one, and that single edge is what made
  ## the pane renderers unreachable from a `nim js` build: hydration compiles
  ## the SAME renderers to JavaScript, and a renderer that transitively imports
  ## a file reader cannot be compiled for a browser. `viewutil` re-exports
  ## `session_view`, so every existing call site is unchanged.
  if h.len <= lead + tail + 1: return h
  h[0 ..< lead] & "…" & h[h.len - tail ..< h.len]

func truncatedHash*(h: string): string =
  ## A NAME, no longer a second truncation rule. It used to hardcode 8/4 while
  ## `truncHash` defaulted to 6/4, so the debug page showed one hash at two
  ## truncation lengths — the identity bar through this proc, the transaction
  ## pane through the other.
  ##
  ## That is `tx-detail/wide/light/L1/4` one level deeper. There the two lengths
  ## came from one proc called with different arguments, and the resolution was
  ## to stop passing them; here they came from two procs, so the second one
  ## delegates. `reviews/ledger.json` records that resolution's measurement, and
  ## the standard it set is the one that applies: a page shows ONE truncation
  ## rule and the full value, never a third shape.
  ##
  ## Kept rather than deleted because `test_debug_route` asserts on this name.
  truncHash(h)

# ── copying a value out (§13: "every hash, address and identifier is copyable
#    with one click") ───────────────────────────────────────────────────────

const Copyable* = "copyable"
  ## The class that makes a machine value selectable **in one click**.
  ##
  ## ## Why this is a CSS affordance and not a button
  ##
  ## These pages ship no JavaScript, and `navigator.clipboard.writeText` is the
  ## only way markup can put a string on the clipboard. A `<button>Copy</button>`
  ## here would therefore be a control that cannot succeed — the exact defect
  ## `panedismiss` and the inert `.ctsort` span were removed for, and one the
  ## debugger surface had already made twice. Page-Descriptions §13, revised
  ## 2026-08-29, says so directly: "writing to the clipboard requires script,
  ## and the pre-hydration page ships none, so a copy *button* there would be a
  ## control that cannot succeed — which this product does not ship."
  ##
  ## `user-select: all` is the affordance that *does* work with scripting off:
  ## one click selects the whole value, and the platform's own copy gesture
  ## takes it from there. It is less than a copy button and it is not a lie
  ## about being one. `debugger_css.nim` gives it a hover treatment and a
  ## `cursor` so it is discoverable rather than a hidden behaviour, and
  ## `components/layout.nim` concatenates that stylesheet into EVERY page, so
  ## the treatment is available to both registers rather than to the debugger
  ## alone.
  ##
  ## ## Why it lives here and not in `components/debugger.nim`
  ##
  ## Because §7.1 makes the transaction's facts render on TWO surfaces "from
  ## one source, and the two cannot be allowed to diverge" — and this affordance
  ## is the place they had diverged. The metadata pane marked its full hash,
  ## its execution selectors and every identifier value copyable; the explorer's
  ## own transaction page, rendering the same rows from the same `MetaRow` seq,
  ## marked nothing. Six reviewers across the vd8-r3 round independently filed
  ## the missing copy affordance on `tx-detail/wide/light` as a must-show
  ## absence. A class constant that only one of the two surfaces could reach was
  ## how one surface got the affordance and the other did not, so it moved to
  ## the module both already import. `viewutil` re-exports `session_view`, so
  ## the explorer pages reach it with no new import and no new edge to the
  ## filesystem — the same property that brought `truncHash` here.
  ##
  ## ## Where it is applied, and where it deliberately is not
  ##
  ## Only on values rendered **in full**: a frame name, an event label, a
  ## variable's value, an execution selector, a metadata identifier, the hero's
  ## full-hash line. A `user-select: all` on a value that is displayed TRUNCATED
  ## would select and copy `0xa45907…9296` — a string that is not the value and
  ## cannot be pasted anywhere useful. Truncated identifiers (`.dbgid`,
  ## `.mdhash`, the transaction page's `h1` and its breadcrumb) therefore carry
  ## `title` and `data-copy` with the full value instead: the first makes it
  ## readable on hover today, the second is what hydration reads when it
  ## upgrades these into real one-click copy buttons.
  ##
  ## Source lines are not marked either, and that is a judgement rather than an
  ## omission: `user-select: all` on a line of code would make selecting a
  ## sub-expression impossible, and the line is already copyable — `.srcline .n`
  ## and `.srcline .m` are `user-select: none`, so a drag across the pane yields
  ## the code without the gutter, which is what a reader of code actually wants.
  ##
  ## ## The one thing a copy affordance must not do
  ##
  ## Copying must not launder a *deduced* value into a *verified* one. Where a
  ## value's provenance is in question the qualifier travels with it in the same
  ## row — the execution rows carry their availability badge and reason beside
  ## the selector, the identity bar carries `Reconstructed` beside the hash, and
  ## the source pane states `srcUnverified` before it shows anything. Nothing
  ## marks a value copyable in a place where its qualifier is not already
  ## adjacent to it.

func joinLanguages*(v: DebugSessionView): string =
  v.languages.join(", ")

proc hideSharedPanes*(v: var DebugSessionView) =
  ## The State and Event Log panes of a gated page (`mountsSharedPanes` is
  ## false): one sentence each, `HiddenSharedPaneNote`, instead of the engine's
  ## values and events. The call trace is not touched; its rows are gated one by
  ## one (`gateLiveFrame`).
  v.state = StatePane(note: HiddenSharedPaneNote)
  v.eventLog = EventLogPane(note: HiddenSharedPaneNote)
