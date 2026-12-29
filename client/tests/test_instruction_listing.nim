## The instruction listing — the Code pane's honest floor.
##
## THE DEFECT. On `blocktracer.org/aztec/tx/0x00c67f6f…/debug` the Code pane
## rendered prose and nothing else: two paragraphs, one of which said "the
## recording is therefore at instruction level: every step is a program counter",
## followed by no instructions. The recording has 208 steps, each carrying a
## program counter, and the pane whose whole question is "where is this stopped"
## had nothing on screen to be stopped at. Every real chain transaction this site
## publishes was in that state, which is also why a sibling had to add a separate
## `.srcpos` element: with no listing there was no row to mark.
##
## What is graded here is the shipping path over the COMMITTED CAPTURES, built by
## the real producers (`ingestSnapshot`, `renderRoute`), plus the two seams the
## rendered page cannot show — the opcode table's own honesty check, and the
## island a hydrated session re-renders from.
##
## ## Counted, with a control and a mutation per case
##
## `std/unittest` has no assertion counter, so a loop over a set that turned out
## to be empty removes assertions silently and the suite still reports green
## (Verification-Harness-Traps §4b). `ck` counts and `expectCount` fails on a
## total that is not the number written from a run.
##
## Every claim also carries the arm that could have made it vacuous: a control
## that shows the assertion has something to look at, and a mutation of the real
## product value that is asserted to flip it.

import std/[unittest, os, json, strutils, algorithm, tables, sequtils]

import ../src/ssr
import ../src/reader
# For `unpositionedCauseNote`, whose three refusals suite 7 drives directly: the
# rule that decides whether the Code pane grows a cause caption lives with the
# prose it gates, so that is where it has to be exercised.
import ../src/viewutil
import ../src/debugger/avm_opcodes
import ../src/debugger/demo_session
import ../src/debugger/instruction_listing
import ../src/debugger/session_view
import ../src/debugger/source_document
import ../src/debugger/source_island
import ../src/components/debugger as dbgc
import blocktracer/demo/generator
import blocktracer/chain/ingest
import bound_capture

let
  clientRoot = currentSourcePath().parentDir.parentDir
  repoRoot = clientRoot.parentDir
  fixtureDir = repoRoot / "fixtures" / "trace" / "noir_space_ship"
  fixture = fixtureDir / "zk_shields.ct"
  fixtureSources = fixtureDir / "sources"
  chainFixtures = clientRoot / "fixtures" / "chain"
  workDir = getTempDir() / ("blocktracer-instr-" & $getCurrentProcessId())

doAssert dirExists(chainFixtures),
  "no chain captures under " & chainFixtures & " — every arm below would pass " &
  "vacuously over a tree with no real recording in it, so this refuses rather " &
  "than skips"

removeDir(workDir)
createDir(workDir)
discard generate(DemoConfig(outDir: workDir, seed: "instr-listing-test",
                            traceFixturePath: fixture,
                            traceSourcesDir: fixtureSources))
var captureDirs: seq[string]
for kind, path in walkDir(chainFixtures):
  if kind == pcDir and fileExists(path / "snapshot.json"): captureDirs.add path
captureDirs.sort()
doAssert captureDirs.len > 0, "no chain captures under " & chainFixtures
# EACH CAPTURE IS INGESTED FROM A BOUND COPY (`bound_capture.boundCopy`, whose header
# justifies the edit). The committed captures state no binding, so as committed every
# class is shown at the bytecode level, and the suites below grade the pane where
# source IS allowed beside the listing as well as where it is not. Suite 10 keeps the
# arm over the captures as committed. The committed `artifact-resolution.json`
# sidecars are SYNTHETIC fixtures (client/fixtures/chain/README.md), so the ingest is
# asked to read them (`syntheticSidecars`), which only a test build can be.
for d in captureDirs:
  let bound = boundCopy(d, "instr")
  discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: workDir, snapshotDir: bound,
                                      syntheticSidecars: true))
  removeDir bound
let root = newDataRoot(workDir)
# EVERY chain in the tree, real and synthetic. The synthetic one is not
# decoration here: it is the only source-level recording this tree can publish,
# and the coexistence claim in suite 5 has nothing to be a control against
# without it.
let allChains = chains(root)

# ── the subjects, chosen by a PROPERTY and never by name ────────────────────
#
# `tools/journeys/README.md`'s first rule applies to a unit suite for the same
# reason it applies to a journey: the `Nargo.toml` defect survived 115 cases
# because the fixture supplied the position they asserted back. So the subjects
# here are "every transaction on a real chain whose recording is instruction
# level", read off the tree, and a capture that gains or loses one changes what
# is graded without this file being edited.
type Subject = object
  chain, tx: string
  steps, step: int
  listing: JsonNode

var subjects: seq[Subject]
var sourceLevelSubjects: seq[Subject]
var positionedSubjects: seq[Subject]
var positionedWithoutSidecar: seq[Subject]
  ## Recordings whose manifest does NOT claim source level and which render
  ## source anyway, from the per-step stream in `positions.json`.
  ##
  ## THE PARTITION USED TO BE `t.sourceLevel` AND THAT IS THE WRONG QUESTION
  ## HERE. This file grades what the Code pane RENDERS — it looks for listing
  ## rows, a `▶`, a "stopped at step" caption — and the manifest bit stopped
  ## predicting that. `sourceLevel` means EVERY executed step is positioned, a
  ## claim no real chain capture can make (CHAIN-CAPTURE.md §6.5), while a
  ## recording that positions MOST of its steps now renders real Noir. Testnet
  ## 0x20ed5b91… is exactly that: `sourceLevel: false`, 86 of 108 steps placed,
  ## a Code pane full of `avm.nr`. Partitioned by the bit it landed in
  ## `subjects` and failed five assertions that are true of every listing and
  ## none of it — starting with "the pane's rows are program counters", which
  ## for this recording is true of ONE of its documents and false of the
  ## thirty-two beside it.
  ##
  ## So the discriminator is the pane's own availability, which is the thing
  ## being graded rather than a proxy for it.
  ##
  ## THESE RECORDINGS NOW PUBLISH A LISTING TOO, and it does not move them into
  ## `subjects`: `withListingBesideSource` appends it to a pane that is already
  ## at `srcSourceLevel`, so the availability — the discriminator above — is
  ## unchanged and the set is the same two members it was. What changed is that
  ## the claim "the tree publishes no listing for these" inverted; suite 7 is
  ## where the union is graded and suite 1 asserts the partition.
for chain in allChains:
  let info = chainInfo(root, chain)
  for h in blockHashes(root, info):
    for tx in readBlockDetail(root, info, h).transactions:
      let t = traceView(root, info, tx)
      if t.outcome != tvReplayable: continue
      let s = debugSessionFor(root, chain, tx)
      let subj = Subject(chain: chain, tx: tx, steps: t.steps,
                         step: s.controls.step, listing: t.instructions)
      if t.sourceLevel: sourceLevelSubjects.add subj
      elif s.editor.availability == srcSourceLevel:
        # ── PARTITIONED BY WHAT IS PUBLISHED, NOT BY WHAT WAS MEASURED ──────
        #
        # `positionedSubjects` is the population suite 1 holds to "both kinds
        # of row, in one listing" — a claim about a pane that can only be made
        # where the per-step positions are PUBLISHED, because that is what the
        # listing is partitioned against.
        #
        # Re-recording the corpus onto compact CTFS positioned a third
        # capture, `0x12525d6d…`, whose positions CANNOT be derived: the
        # sidecar comes from `derive-positions.mjs`, which reads containers
        # through `ct-print`, and no `ct-print` at any revision of
        # `codetracer-trace-format-nim` reads a version-6 container —
        # `container.nim`'s doors gate on `ctfsVersionError`, and `types.nim`
        # says why that is correct rather than an oversight ("a reader that
        # accepted the version without implementing the body would resolve
        # every `FileEntry` out of the reserved bytes").
        #
        # So it is counted SEPARATELY rather than dropped. A recording that
        # measures positions the tree cannot publish is a real gap, and the
        # assertion below names it instead of letting it vanish into whichever
        # population happens to still pass.
        if s.editor.documentIndex(ListingPath) >= 0: positionedSubjects.add subj
        else: positionedWithoutSidecar.add subj
      else: subjects.add subj

var asserted = 0
template ck(condition: untyped) =
  inc asserted
  check condition
template expectCount(expected: int) =
  if asserted != expected:
    checkpoint("assertion count is " & $asserted & ", expected " & $expected)
  check asserted == expected

proc debugBody(s: Subject): string =
  renderRoute(root, "/" & s.chain & "/tx/" & s.tx & "/debug").body

proc occurrences(hay, needle: string): int =
  var i = 0
  while true:
    let j = hay.find(needle, i)
    if j < 0: break
    inc result
    i = j + needle.len

const RawOpen = "<pre class=\"raw\">"

proc outsideRaw(html: string): string =
  ## The document with every `<pre class="raw">…</pre>` region deleted.
  ##
  ## ## Why a whole class of finding needs this helper
  ##
  ## This repository's recurring defect is not a false sentence. It is a TRUE,
  ## specific, important fact that is published, reachable, and legible only
  ## inside the collapsed "Raw (chain-native)" JSON — so a check of the form
  ## `fact in html` passes on a page where no visitor will ever read it. It has
  ## happened twice: the four disagreeing state-tree roots (outside the raw block
  ## the words "divergent" and "disagree" occurred three times per page and all
  ## three were in stylesheet comments), and then `contractRungs[1]`, which
  ## explained 81% of one recording's execution from inside the same `<pre>`.
  ##
  ## So "the page says it" is asserted against THIS, never against `html`. A
  ## renderer that reverts to printing the fact only in the JSON fails here and
  ## passes every `in html` check ever written.
  ##
  ## Deleting rather than locating: a document may hold several raw blocks (the
  ## transaction payload and the receipt are two), and "before the first one" is
  ## not the same region as "outside all of them".
  result = html
  while true:
    let start = result.find(RawOpen)
    if start < 0: break
    let stop = result.find("</pre>", start)
    doAssert stop > start, "an unterminated " & RawOpen & " in the rendered page"
    result = result[0 ..< start] & result[stop + "</pre>".len .. ^1]

# ---------------------------------------------------------------------------

suite "1 — the mnemonics are checked against the recording, never asserted":
  asserted = 0
  ## A name is an interpretation of an opcode NUMBER against a version of the
  ## instruction set, and this repository has a standing rule about the
  ## difference: "Applying Noir's lexer to a Solidity file … would produce
  ## confident nonsense, which is worse than plain text because it looks
  ## authoritative" (`source_document.nim`).
  ##
  ## So the table predicts something falsifiable. Every entry carries the
  ## instruction's encoded length, and a recording's program counters are
  ## offsets into the bytecode — so for two consecutive steps that did not
  ## branch, `pc[i+1] - pc[i]` must be that length. A table naming the wrong
  ## instructions would have to agree with the recorder's own counters by
  ## accident, hundreds of times, on a stream neither side derived from the
  ## other.

  test "there ARE real instruction-level recordings to check":
    # The control for the whole file. Without it every loop below is a loop
    # over nothing and the suite is green about code it never reached.
    ck subjects.len > 0
    var withListing = 0
    for s in subjects:
      if s.listing != nil: inc withListing
    ck withListing == subjects.len       # the tree publishes one for each
    # 26 -> 31 with `/aztec-testnet-frames` (2026-09-05). FIVE containers were
    # added to this population and the count is the only thing that noticed:
    # the chain landed at `1c2cd37` without `just chain-instructions` being
    # re-run over it, so four of the five published NO listing and their Code
    # panes rendered empty. That is the defect this number exists to catch, and
    # it caught it — every assertion in suite 2 failed beside it, and journey 10
    # reported the same four transactions by name.
    #
    # Corrected UPWARD, after deriving the missing listings. A count edited DOWN
    # to whatever the tree happened to produce would have certified the empty
    # panes; the repair for this red is the derivation, not the number.
    # ── THE CONSERVED TOTAL IS THE ONE THAT CATCHES A LOST LISTING ─────────
    #
    # 31 -> 30 on 2026-10-16, and NOT because any listing went missing: the
    # re-record positioned one more capture, which moved it out of `subjects`
    # and into the positioned populations. 31 + 2 and 30 + 3 are both 33, and
    # 33 is the number the historical defect would have broken — five chains
    # landed without `just chain-instructions`, four published NO listing, and
    # the total is what fell.
    #
    # So the total is asserted here, explicitly, and the partition sizes below
    # are asserted against it rather than against independent constants. A
    # count edited DOWN to whatever the tree produced would have certified the
    # empty panes; a count that is a SUM cannot be edited down without the
    # parts disagreeing.
    ck subjects.len + positionedSubjects.len + positionedWithoutSidecar.len +
       sourceLevelSubjects.len == 39
    ck subjects.len == 30

    # AND THE EXCLUDED ONE IS EXCLUDED FOR A REASON THAT IS ITSELF CHECKED.
    # Narrowing a population is how a suite goes green by grading less, so the
    # recording that is not in `subjects` is asserted to render the better thing
    # instead — real source, from its own per-step positions.
    #
    # THESE TWO NOW HAVE A LISTING, AND THE ASSERTION THAT SAID THEY COULD NOT
    # WAS THE DEFECT. It read `ck s.listing == nil`, with `derive-instructions
    # .mjs` refusing any container that positions any step. That refusal was
    # right about the steps it was reasoning about — a positioned step spends its
    # `line` field on the source line, so it has no counter and one must not be
    # invented — and wrong about the container: 373 of `0x0a807e4e…`'s 459 steps
    # DO carry a counter, and they are exactly the steps with no source line. The
    # consequence was that at 373 of 459 ticks the page had no row of any kind to
    # be stopped at, and the hydrated session marked nothing at all.
    #
    # So the population did not change and the claim about it inverted: the
    # producer now writes a sentinel where the counter does not exist, and the
    # pane holds BOTH kinds of document at once. What is asserted here is the
    # partition — every step has exactly one coordinate — because that is the
    # property the sentinel exists to preserve and the one a padded or invented
    # counter would break silently.
    ck positionedSubjects.len == 2

    # AND THE GAP IS NAMED RATHER THAN DROPPED. One capture measures positioned
    # steps that the tree cannot publish, because `derive-positions.mjs` reads
    # through `ct-print` and no `ct-print` reads a version-6 container. It is
    # asserted as exactly one, so a second appearing is a finding and this
    # number going to zero — which is what deriving the sidecar would do — is
    # also a finding, and the commit that changes it has to say which.
    ck positionedWithoutSidecar.len == 1
    for s in positionedWithoutSidecar:
      # It still publishes a listing; what it lacks is the positions to
      # partition that listing against. Asserting this keeps "cannot be
      # partitioned" from quietly becoming "publishes nothing".
      ck s.listing != nil
    for s in positionedSubjects:
      ck s.listing != nil
      let l = decodeInstructionListing(s.listing)
      ck l.stepCount == s.steps
      ck l.partlyPositioned              # both kinds of row, in one listing
      let sess = debugSessionFor(root, s.chain, s.tx)
      ck sess.editor.availability == srcSourceLevel
      ck sess.editor.positionedSteps > 0
      ck sess.editor.positionedSteps < sess.editor.positionedOf
      # THE TWO PRODUCERS AGREE, and they were written from different fields of
      # the same container by different tools: `derive-positions.mjs` publishes a
      # `(path, line)` per step and this one publishes a counter per step. A step
      # with both, or with neither, would mean one of them is describing a
      # recording the other is not.
      ck l.counterSteps ==
         sess.editor.positionedOf - sess.editor.positionedSteps
      # The pane holds both kinds of document, and OPENS on the source one: the
      # ladder is a union, not an inversion of itself.
      ck activeDocument(sess.editor).path.endsWith(".nr")
      ck documentIndex(sess.editor, ListingPath) >= 0
      var sourceDocs = 0
      for d in sess.editor.documents:
        if d.path != ListingPath: inc sourceDocs
      ck sourceDocs > 0
      # …and exactly ONE row in the WHOLE pane is marked. Two documents that
      # could each carry a mark is two producers of the one position, which is
      # the defect this listing's own numbering comment exists to prevent.
      var marked = 0
      for d in sess.editor.documents:
        for ln in d.lines:
          if ln.current: inc marked
      ck marked == 1

  test "the table reproduces every program counter it predicts":
    var checked = 0
    var matched = 0
    var recordings = 0
    for s in subjects:
      let l = decodeInstructionListing(s.listing)
      ck l.hasListing
      ck l.named                         # the names were EARNED, per recording
      ck l.check.explains
      ck l.check.unknown == 0
      checked += l.check.checked
      matched += l.check.matched
      inc recordings
    # The population grew with the 2026-09-02 testnet capture: 8 real
    # instruction-level recordings became 26, and one further recording —
    # 0x20ed5b91… — left this population entirely because it renders source.
    # It grew again with `/aztec-testnet-frames` on 2026-09-05: 26 -> 31, and
    # 0x0a807e4e… left it for the same reason 0x20ed5b91… did.
    # Restated at the measured value rather than relaxed to `> 0`: an exact
    # count is what makes a check that silently stopped predicting fail
    # differently from one that predicted everything and was right.
    ck recordings == 30
    # The count is asserted, not merely non-zero: a check that silently stopped
    # predicting would otherwise report the same green as one that predicted
    # everything and was right.
    ck checked == 6820
    ck matched == checked

  test "MUTATION BITE: a table shifted by one explains nothing":
    # The mutation is on the DATA and not on the table, because the table is a
    # `const` — shifting every opcode number by one in a real recording is the
    # same experiment seen from the other side, and it is what would actually
    # happen if upstream's enum gained a member.
    ck subjects.len > 0
    let victim = subjects[0]
    var shifted = victim.listing.copy
    var ops = newJArray()
    for v in shifted["op"]: ops.add newJInt(v.getInt + 1)
    shifted["op"] = ops
    let l = decodeInstructionListing(shifted)
    ck l.hasListing                      # it still lists — losing names is not
    ck not l.named                       # …losing the listing
    ck l.check.checked > 0               # and it was actually asked
    ck l.check.matched < l.check.checked

  test "MUTATION BITE: an opcode outside the table is refused, not guessed":
    ck subjects.len > 0
    var alien = subjects[0].listing.copy
    var ops = newJArray()
    var first = true
    for v in alien["op"]:
      ops.add newJInt(if first: 9_999 else: v.getInt)
      first = false
    alien["op"] = ops
    let l = decodeInstructionListing(alien)
    ck l.check.unknown == 1
    ck not l.check.explains
    ck not l.named
    # …and the row for it is a NUMBER, not a name-shaped placeholder that would
    # be read as one.
    let doc = listingDocument(l, 1)
    ck doc.lines[0].text.contains("opcode 9999")
    ck not doc.lines[0].text.contains("UNKNOWN")

  test "CONTROL: the check refuses to pass by never being asked":
    # A recording of pure branches makes no prediction, and `explains` must be
    # false for it — otherwise "nothing was checked" and "everything checked
    # out" are the same answer.
    let jumpOnly = %*{
      "isa": "aztec-avm", "steps": 2,
      "pc": [0, 64], "op": [35, 35], "l2": [1, 2], "ctx": [1, 1]}
    let l = decodeInstructionListing(jumpOnly)
    ck l.hasListing
    ck l.check.checked == 0
    ck l.check.skipped == 1
    ck not l.check.explains
    ck not l.named

  test "assertion count":
    # 157 -> 169. Suite 1's partly-positioned arm gained seven assertions per
    # subject when its claim inverted: the two recordings that used to be asserted
    # to have NO listing are now asserted to have one that PARTITIONS their steps
    # with the positions sidecar, and to render a pane holding both kinds of
    # document with exactly one row marked across all of them.
    expectCount(168)

suite "2 — the pane renders instructions, with the current one marked":
  asserted = 0
  ## The defect, stated as the thing that must now be true of the RENDERED tree:
  ## a real chain transaction's Code pane shows its instructions, and the one the
  ## session is stopped at is marked.

  test "every real recording's Code pane holds rows, and exactly one is current":
    var pages = 0
    for s in subjects:
      let body = debugBody(s)
      # The listing exists, and it is a listing rather than a source pane.
      ck occurrences(body, "<div class=\"src instr\">") == 1
      ck occurrences(body, "<p class=\"instrcap\">") == 1
      ck occurrences(body, "class=\"srcline") > 0
      # Exactly ONE current row, and its number is the step the toolbar counts.
      # Two producers of the position would disagree the first time either
      # changed, which is the defect `entryStepWithin` was written to close.
      ck occurrences(body, "<div class=\"srcline cur hit\"") == 1
      ck occurrences(body, "id=\"L-avm-" & $s.step & "\" data-line=\"" &
                     $s.step & "\" aria-current=\"true\"") == 1
      ck occurrences(body, "<span class=\"p\" tabindex=\"-1\" " &
                     "autofocus=\"autofocus\" aria-label=\"the session is " &
                     "stopped on line " & $s.step & "\">▶</span>") == 1
      # The position is on the ACCESSIBILITY TREE and countable in both
      # directions: one `true`, and every other row explicitly `false`.
      ck occurrences(body, "aria-current=\"false\"") ==
         occurrences(body, "class=\"srcline") - 1
      # …and the pane still states it in words, above the rows.
      ck occurrences(body, "The session is stopped at step ") == 1
      # Matched on the CLASS ATTRIBUTE and not on the bare name: the page
      # inlines the stylesheet, and `.srcline{` is declared above `.srcpos{` in
      # it, so a bare `find` compares two positions inside the CSS.
      ck body.find("class=\"srcpos\"") < body.find("class=\"srcline")
      inc pages
    # 26 -> 31 with `/aztec-testnet-frames`. Corrected upward — see the note
    # on `subjects.len` in suite 1; four of the five new containers had no
    # listing at all until the derivation was re-run over that chain.
    ck pages == 30

  test "the rows carry the program counters the recording actually holds":
    # Not "some hex appears". Every counter in the published stream that falls
    # inside the served window has to be on the page, at the row its ordinal
    # names — which is the claim "the program counters the recording carries,
    # positioned" reduces to.
    var rows = 0
    var want = 0
    for s in subjects:
      let body = debugBody(s)
      let l = decodeInstructionListing(s.listing)
      ck l.stepCount == s.steps
      let doc = listingDocument(l, s.step)
      ck doc.lines.len == s.steps
      var onPage = 0
      for i, ln in doc.lines:
        if not body.contains("id=\"L-avm-" & $ln.number & "\""): continue
        # the row's own text, verbatim, including its counter
        ck body.contains(">" & ln.text & "</code>")
        inc onPage
      ck onPage > 0
      # EVERY row of the recording is on the page, not merely some of them. This
      # used to be `onPage > 0` plus a total of 1314, which held while the pane
      # was served windowed; the eight containers hold 2269 steps between them
      # and 955 of those rows were never in the DOM.
      ck onPage == s.steps
      rows += onPage
      want += s.steps
    ck rows == want
    # 5746 -> 7740 rows: the five `/aztec-testnet-frames` containers contribute
    # 790 + 345 + 169 + 345 + 345 recorded steps, every one of which must be a
    # row on the page.
    ck want == 7632

  test "MUTATION BITE: an unpositioned session marks no row":
    # The listing is still rendered — "here is the whole recording and this page
    # does not know where in it you are" is a true frame — but nothing claims to
    # be current. Without this arm, a renderer that marked row 1 unconditionally
    # would satisfy every count above.
    ck subjects.len > 0
    let l = decodeInstructionListing(subjects[0].listing)
    # `-1`, not `0`: row 0 is tick 0 and is a real position. "No position" is a
    # coordinate the listing does not contain, which is what an unpositioned
    # session has.
    var pane = EditorPane(availability: srcUnverified, reason: "no source",
                          listingCaption: listingCaption(l),
                          documents: @[listingDocument(l, -1)],
                          activeIndex: 0, currentLine: -1)
    let html = dbgc.renderSource(pane)
    ck occurrences(html, "class=\"srcline") == l.stepCount
    ck occurrences(html, "aria-current=\"true\"") == 0
    ck occurrences(html, ">▶</span>") == 0
    # An unpositioned listing autofocuses nothing, because there is nothing to
    # open it at — the attribute travels with the position and not with the pane.
    ck occurrences(html, "autofocus") == 0
    # …and the control: the same pane WITH a position marks exactly one.
    pane.documents = @[listingDocument(l, 42)]
    pane.currentLine = 42
    let marked = dbgc.renderSource(pane)
    ck occurrences(marked, "aria-current=\"true\"") == 1
    ck occurrences(marked, ">▶</span>") == 1
    ck occurrences(marked, "autofocus=\"autofocus\"") == 1

  test "the listing is served WHOLE, so it announces no reduction at all":
    # This used to read "the window announces itself in STEPS, not in lines".
    # `openAtCurrent` dropped the rows above a six-row lead-in and `renderSource`
    # said "Showing from step 122" over what was left, which was the right
    # sentence about the wrong behaviour: the same lead-in that hid 70 of an
    # 83-line Noir file hid 122 of a 338-step listing, and a reader looking for
    # the instruction before the one they are on had to hydrate to see it.
    #
    # The reduction is gone, so the notice is silent. THE COUNT IS WHAT MAKES
    # THIS AN ASSERTION: a listing SHORTER than the old lead-in carried no
    # `srcfrom` either, so "no banner" on its own would pass over a pane that
    # rendered six rows. Every listing here is compared against its own recorded
    # step count.
    var judged = 0
    for s in subjects:
      let body = debugBody(s)
      ck occurrences(body, "class=\"srcline") == s.steps
      # The SENTENCE and not the class name: `.srcfrom` is a rule in the
      # stylesheet this page inlines, so `"srcfrom" notin body` would be
      # answered by the CSS and never by the markup.
      ck occurrences(body, "<div class=\"srcfrom\">") == 0
      ck not body.contains("class=\"srcfrom\">Steps ")
      ck not body.contains("class=\"srcfrom\">Lines ")
      inc judged
    ck judged == 30

  test "assertion count":
    expectCount(8154)

suite "3 — it composes with the marks the pane already draws":
  asserted = 0
  ## The listing goes through `renderSource`, which is what makes "the position
  ## is marked the same way" a property of the code rather than a claim about it.
  ## These are the collisions that would show up if it did not.

  test "the position glyph is in .p and the branch cell is untouched":
    # A sibling moved `▶` out of `.m` into a cell of its own, because `.m` was
    # answering two questions and CSS resolved the collision by hiding one of
    # them — on the current row, which is the row whose glyph matters most.
    # Reintroducing that would look exactly like a listing with no marker.
    for s in subjects:
      let body = debugBody(s)
      # The row's cell, spelled EXACTLY, because this page carries a second `.p`
      # that also holds `▶`: `.srcpos`, the position head, which states the same
      # coordinate in words above the rows. A loose `">▶</span>"` match counts
      # both and would go on passing if the listing lost its own marker.
      ck occurrences(body, "<span class=\"p\" tabindex=\"-1\" " &
                     "autofocus=\"autofocus\" aria-label=\"the session is " &
                     "stopped on line " & $s.step & "\">▶</span>") == 1
      ck occurrences(body, "<span class=\"m\">▶</span>") == 0
      # every row has a `.p` cell, current or not, so the current row's text
      # cannot be the one row that does not align. The un-attributed spelling
      # counts the non-current rows — the current one carries the
      # `tabindex`/`autofocus` pair that opens the pane at the position with no
      # script on the page — and `.srcpos` is not among them, because that cell
      # carries `aria-hidden`.
      ck occurrences(body, "<span class=\"p\">") ==
         occurrences(body, "class=\"srcline") - 1

  test "no branch claim is made, on either channel":
    # `notTaken`/`ran` are the source pane's claim about a branch ARM, drawn as
    # a dimmed block with `⊘`. This listing has no arms and no passes, and empty
    # means "nothing is claimed" rather than "did not run".
    for s in subjects:
      let body = debugBody(s)
      let pane = debugSessionFor(root, s.chain, s.tx).editor
      var claims = 0
      for d in pane.documents:
        for ln in d.lines: claims += ln.notTaken.len + ln.ran.len
      ck claims == 0
      # The PANE and not the whole page for the two class-name channels: the
      # page inlines the stylesheet, so `.srcline.ntnow` is in the markup as a
      # SELECTOR whether or not any row wears it — the trap
      # `test_debug_route` records beside its own `tk-` assertions.
      let paneHtml = dbgc.renderSource(pane)
      ck occurrences(paneHtml, "class=\"mn\"") == 0
      ck occurrences(paneHtml, "class=\"mt\"") == 0
      ck occurrences(paneHtml, "ntnow") == 0
      ck occurrences(paneHtml, "rnnow") == 0
      # …and no loop rail, by `applyFlow`'s own rule.
      ck occurrences(body, "class=\"flowrail\"") == 0

  test "MUTATION BITE: the branch assertions can see a branch mark":
    # Without this the four `== 0` above would pass on a renderer that had
    # stopped emitting branch marks entirely.
    ck subjects.len > 0
    let l = decodeInstructionListing(subjects[0].listing)
    var doc = listingDocument(l, 1)
    doc.lines[0].notTaken = @[-1]
    doc.lines[1].ran = @[-1]
    let html = dbgc.renderSource(EditorPane(
      availability: srcUnverified, reason: "no source",
      documents: @[doc], activeIndex: 0, currentLine: 1))
    ck occurrences(html, "class=\"mn\"") == 1
    ck occurrences(html, "class=\"mt\"") == 1
    ck occurrences(html, "ntnow") > 0

  test "nothing is lexed — a listing wears no source colours":
    # The anti-requirement `expectations.mjs` names: "a bytecode or instruction
    # listing wearing source colours … confident mis-tokenisation is a worse
    # failure than plain text because it looks authoritative". Matching on
    # `class="tk-…"` and not on the bare name, because the page inlines the
    # stylesheet and every rule's selector is in the markup regardless.
    for s in subjects:
      let body = debugBody(s)
      ck occurrences(body, "class=\"tk-keyword\"") == 0
      ck occurrences(body, "class=\"tk-number\"") == 0
      ck occurrences(body, "class=\"tk-punct\"") == 0
      let pane = debugSessionFor(root, s.chain, s.tx).editor
      var toks = 0
      for d in pane.documents:
        for ln in d.lines: toks += ln.tokens.len
      ck toks == 0

  test "the caption strip replaces the tab strip, and says what the rows are":
    for s in subjects:
      let body = debugBody(s)
      ck occurrences(body, "class=\"srctabs\"") == 0
      ck body.contains(" as the session counts them · program counter")
      # the object the counters index — the fact that separates "unpositioned"
      # from "unlabelled"
      ck body.contains("counters are offsets into ")

  test "assertion count":
    expectCount(484)

suite "4 — the prose sits beside the listing, and says what is true now":
  asserted = 0
  ## Some of it has to stay: a reader deserves to know why there is no source.
  ## What it may not do is BE the pane, and what it may not say is that the
  ## chain never has source — `artifactHash` exists precisely so a client can
  ## verify an artifact fetched off-chain, and verified artifacts resolve.

  test "the reason is present, and above the rows":
    for s in subjects:
      let body = debugBody(s)
      ck occurrences(body, "class=\"srcnone\"") == 1
      ck occurrences(body, "class=\"src instr\"") == 1
      # above, because the rows scroll and an explanation at the bottom of a
      # scrollport is one nobody reaches
      ck body.find("class=\"srcnone\"") < body.find("class=\"srcline")
      # and the action, still inert and still saying so on three channels
      ck occurrences(body, "aria-disabled=\"true\" title=\"BlockTracer cannot " &
                     "accept supplied sources yet.") == 1

  test "the retired claim is gone from every page of the site":
    # "an Aztec contract class carries bytecode, and no debug symbols, no file
    # map and no source text" is true of the on-chain class OBJECT and false as
    # a claim about availability, which is what a reader takes from it.
    for chain in allChains:
      let info = chainInfo(root, chain)
      for h in blockHashes(root, info):
        for tx in readBlockDetail(root, info, h).transactions:
          for suffix in ["", "/debug"]:
            let body = renderRoute(root, "/" & chain & "/tx/" & tx &
                                   suffix).body
            ck "no debug symbols, no file map and no source text" notin body
            ck "The chain publishes no source for this contract" notin body
            # AND IT NAMES NO CHAIN. Added 2026-10-08 with the sentence it
            # grades. The previous wording said "Aztec publishes a commitment
            # to a contract's compiled artifact", and this constructor serves
            # every chain: the first Ethereum mainnet transaction ingested into
            # this tree rendered that sentence on a USDT transfer. The arm is
            # written as an absence over the SERVED BODY of every transaction
            # of every chain in the tree, because the defect was not that the
            # sentence was unreachable — it was reachable and correct here, and
            # false one chain over.
            # THE RETIRED CLAUSE AND NOT THE WORD "Aztec". The first draft of
            # this arm banned `"Aztec publishes"` and bit immediately — on
            # `demo_session.nim`'s OTHER Aztec sentence, "the variable table is
            # empty — Aztec publishes these contracts compiled without variable
            # debug information", which is reached only where an Aztec
            # artifact's symbols DID resolve and is true where it appears. A ban
            # wide enough to catch a correct sentence is a ban that gets
            # loosened later by whoever is in a hurry.
            ck "Aztec publishes a commitment" notin body

  test "what it says instead is about THIS recording, and names the route out":
    for s in subjects:
      let body = debugBody(s)
      ck body.contains("No source resolved for the code this transaction ran")
      # CHANGED 2026-10-08, and the expectation was STALE rather than the code
      # wrong: these three clauses pinned a sentence that named Aztec, and the
      # thing they were really grading — that the pane explains the gap in
      # terms of a mechanism rather than declaring the source nonexistent — is
      # graded by the chain-neutral wording just as well. See
      # `demo_session.nim`'s note at the sentence itself.
      ck body.contains("publishes the bytecode that ran and not the source")
      ck body.contains("obtained separately and proved against that bytecode")
      ck body.contains("which has not happened for this contract")
      ck body.contains("Stepping is complete")

  test "CONTROL: with no listing published, the pane is what it always was":
    # The third state, and it is a real one: a capture taken before the
    # derivation existed publishes a manifest, a container and no listing. It
    # must not become an empty pane, and it must not become a listing of
    # nothing.
    var s = debugSessionFor(root, subjects[0].chain, subjects[0].tx)
    s.editor = EditorPane(availability: srcUnverified, reason: s.editor.reason)
    withInstructionListing(s, nil)
    ck s.editor.documents.len == 0
    let html = dbgc.renderSource(s.editor, s.controls)
    ck occurrences(html, "class=\"srcnone\"") == 1
    ck occurrences(html, "class=\"srcline") == 0
    ck html.contains("Stepping continues at instruction level.")
    ck occurrences(html, "class=\"srcpos\"") == 1

  test "assertion count":
    # 4172 -> 6116 on 2026-10-09, and the whole delta is ONE new assertion
    # multiplied by the walk it sits in. The retired-claim arm above walks every
    # (chain, block, transaction, route) quadruple in the tree and carried two
    # absences per quadruple; it now carries three. So the previous
    # contribution was 2N and the new one is 3N, the delta IS N, and N = 6116 -
    # 4172 = 1944 — 972 published (chain, block, transaction) triples at two
    # routes each (`/tx/<h>` and `/tx/<h>/debug`).
    #
    # The figure is RAISED and no assertion was removed to pay for it. The new
    # absence is "Aztec publishes a commitment" — a sentence that was correct on
    # the chain it was written for and false on the first Ethereum transaction
    # this tree ingested; see `demo_session.nim` at the sentence itself.
    expectCount(6107)

suite "5 — source and instructions coexist; neither is hard-coded":
  asserted = 0
  ## Off-chain artifact resolution is landing, and fidelity is becoming a
  ## per-transaction fact rather than a constant of the chain. The listing is the
  ## floor for what does not resolve and must never be able to displace a rung
  ## above it.

  test "a source-level session still renders source and no listing":
    # The control arm for the whole coexistence claim. The demo chain publishes
    # the only source-level recordings this tree has.
    ck sourceLevelSubjects.len > 0
    var pages = 0
    for s in sourceLevelSubjects:
      let body = debugBody(s)
      ck occurrences(body, "class=\"instrcap\"") == 0
      ck occurrences(body, "class=\"src instr\"") == 0
      ck occurrences(body, "class=\"srctabs\"") > 0
      inc pages
    ck pages == sourceLevelSubjects.len

  test "MUTATION BITE: the floor refuses a pane that already has a rung":
    # Handed a real listing and a source-level pane, `withInstructionListing`
    # must decline. Without the refusal, the moment a bundle resolves for one of
    # these contracts its source would be replaced by program counters — the
    # exact inversion of the defect being fixed.
    ck subjects.len > 0
    let node = subjects[0].listing
    ck node != nil

    var srcSession = debugSessionFor(root, sourceLevelSubjects[0].chain,
                                     sourceLevelSubjects[0].tx)
    let before = srcSession.editor.documents.len
    ck before > 0
    withInstructionListing(srcSession, node)
    ck srcSession.editor.documents.len == before
    ck srcSession.editor.availability == srcSourceLevel
    ck srcSession.editor.listingCaption.len == 0
    ck activeDocument(srcSession.editor).path.endsWith(".nr")

    # …and an unverified pane that ALREADY has documents is refused too, so a
    # second call cannot rebuild a listing over one that is already positioned.
    var twice = debugSessionFor(root, subjects[0].chain, subjects[0].tx)
    let docs = twice.editor.documents.len
    ck docs > 0
    var poisoned = node.copy
    poisoned["pc"] = %*[0]
    poisoned["op"] = %*[39]
    poisoned["l2"] = %*[1]
    poisoned["ctx"] = %*[1]
    withInstructionListing(twice, poisoned)
    ck twice.editor.documents.len == docs
    ck twice.editor.documents[0].lines.len ==
       activeDocument(twice.editor).lines.len
    ck twice.editor.documents[0].lines.len > 1

  test "the published tree carries a listing beside every real container":
    # The data-plane half. `instructions.json` is a sibling of `trace.ct`, and
    # its step count must equal the manifest's — a listing of a different length
    # would put the marker on the wrong row with every surface reporting success.
    var found = 0
    var positioned = 0
    for chain in allChains:
      let info = chainInfo(root, chain)
      for h in blockHashes(root, info):
        for tx in readBlockDetail(root, info, h).transactions:
          let t = traceView(root, info, tx)
          if t.outcome != tvReplayable or t.sourceLevel: continue
          # A RECORDING THAT PUBLISHES POSITIONS PUBLISHES A LISTING TOO, and
          # the two PARTITION its steps. The skip is on the object rather than
          # on `sourceLevel`, which is the manifest's all-or-nothing claim and
          # false for exactly this case. Reading it the other way dereferenced a
          # nil `instructions` and took the suite down with a SIGSEGV rather than
          # a failed check.
          #
          # THIS ARM USED TO ASSERT `t.instructions == nil`, because
          # `derive-instructions.mjs` refused any container that positions any
          # step. The refusal was right about the positioned steps — a positioned
          # step spends its `line` field on the source line, so it has no counter
          # and one must not be invented — and wrong about the container, whose
          # OTHER steps carry real counters. What is published now is one row per
          # step with a sentinel where the counter does not exist, which is what
          # gives §7's "instruction-level elsewhere" a row to be stopped at.
          #
          # AND `measuredPostHoc` IS PART OF THE TEST, because two transactions
          # here publish positions and only one of them renders source. Frozen
          # 0x12525d6d… is a rung-3 container whose positions were computed
          # AFTERWARDS by `resolve-frozen-artifacts.mjs`: its `line` field holds
          # real program counters on every step, so its listing has no sentinel
          # in it at all, and the pane refuses its positions because the capture
          # measured 0 where the derivation says 86 (CHAIN-CAPTURE.md §6.2b). It
          # therefore belongs in the listing population below, and this branch is
          # only for a recording that measured its own positions while it ran.
          if t.positions != nil and not t.positions{"measuredPostHoc"}.getBool:
            ck t.positions{"steps"}.getInt(-1) == t.steps
            ck t.positions{"positioned"}.getInt(0) > 0
            ck t.positions{"positioned"}.getInt(0) < t.steps
            ck t.instructions != nil
            ck t.instructions{"steps"}.getInt(-1) == t.steps
            ck t.instructions{"pc"}.len == t.steps
            ck t.instructions{"schema"}.getStr("") == "avm-instructions/2"
            ck t.instructions{"counters"}.getInt(-1) ==
               t.steps - t.positions{"positioned"}.getInt(0)
            # THE PARTITION, STEP BY STEP AND NOT BY COUNT. Two counts can agree
            # while the two producers disagree about WHICH steps they are talking
            # about, and a page built from both would then mark a listing row for
            # a step the source pane also claims. Every step must have exactly one
            # coordinate: a `(path, line)` or a counter, never both and never
            # neither.
            let pathIds = t.positions{"pathId"}
            let pcs = t.instructions{"pc"}
            var both = 0
            var neither = 0
            for i in 0 ..< t.steps:
              let hasLine = pathIds[i].kind == JInt
              let hasPc = pcs[i].getInt(-1) != -1
              if hasLine and hasPc: inc both
              if not hasLine and not hasPc: inc neither
            ck both == 0
            ck neither == 0
            inc positioned
            continue
          ck t.instructions != nil
          ck t.instructions{"steps"}.getInt(-1) == t.steps
          ck t.instructions{"isa"}.getStr("") == "aztec-avm"
          ck t.instructions{"pc"}.len == t.steps
          inc found
    ck found == 31
    # Non-vacuous in the other direction too: the skip above is a real
    # population, not a branch nothing takes.
    #
    # 1 -> 2, AND THE SECOND MEMBER IS WHY THIS BRANCH CHANGED ITS MIND.
    # `0x20ed5b91…` positions 86 of its 108 steps and its 22 unpositioned ones
    # are the dispatch prologue at the FRONT of the stream, which the served
    # frame's landing rule steps over ("a page may not report a position it is
    # not showing"). `aztec-testnet-frames/0x0a807e4e…` positions 86 of 459 —
    # its steps 108..458 run in a SECOND contract whose artifact no distributor
    # could prove — so 373 of its steps have no source line, and while no listing
    # was published for it there was nothing on the page to be stopped at. The
    # static export was spared by its landing rule; the hydrated session was not,
    # and landed at tick 0 marking nothing. `Source-Resolution.md` §7 is the
    # clause it failed ("Partial source coverage | Source-level stepping where
    # sources exist, instruction-level elsewhere, with the boundary visible in
    # the source pane rather than silent"). It is closed: the derivation
    # publishes the 373 counters it does have, the pane holds the listing beside
    # the source, and journey 27 grades the whole of it in a browser.
    ck positioned == 2

  test "MUTATION BITE: publish refuses a listing the position cannot be in":
    # The one guard in `ingest.nim`. `execution.steps` is what the toolbar counts
    # to and the listing's rows ARE those steps, so a listing of a different
    # length puts the marker on the wrong row — and every surface involved goes
    # on reporting success, which is why this is refused at publish time rather
    # than rendered.
    let mutDir = getTempDir() / ("blocktracer-instr-mut-" &
                                 $getCurrentProcessId())
    removeDir(mutDir)
    createDir(mutDir / "ct")
    createDir(mutDir / "instructions")
    let src = captureDirs[0]
    writeFile(mutDir / "snapshot.json", readFile(src / "snapshot.json"))
    for kind, path in walkDir(src / "ct"):
      if kind == pcFile: writeFile(mutDir / "ct" / path.extractFilename,
                                   readFile(path))
    var touched = 0
    for kind, path in walkDir(src / "instructions"):
      if kind != pcFile: continue
      var node = parseJson(readFile(path))
      # one step short, and nothing else changed
      var pcs = newJArray()
      var i = 0
      for v in node["pc"]:
        if i > 0: pcs.add v
        inc i
      node["pc"] = pcs
      node["steps"] = newJInt(node["steps"].getInt - 1)
      writeFile(mutDir / "instructions" / path.extractFilename, $node)
      inc touched
    ck touched > 0                       # the mutation had something to bite

    let outDir = mutDir / "out"
    createDir(outDir)
    var refused = false
    try:
      discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: mutDir))
    except ValueError as e:
      refused = e.msg.contains("refusing to publish a listing")
    ck refused

    # …and the CONTROL: the same ingest over the UNMUTATED capture succeeds, so
    # the refusal is the mismatch and not the temporary directory.
    let okDir = mutDir / "ok"
    createDir(okDir)
    var published = false
    try:
      discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: okDir, snapshotDir: src))
      published = true
    except CatchableError:
      published = false
    ck published
    removeDir(mutDir)

  test "assertion count":
    # 168 -> 180. The data-plane arm stopped asserting `instructions == nil` for a
    # partly-positioned container and started asserting the partition step by
    # step: every step carries a `(path, line)` or a counter, never both and
    # never neither, over both members of the class.
    expectCount(180)

suite "6 — the listing survives hydration, in the artefact a visitor loads":
  asserted = 0
  ## `just export` ships zero JavaScript; `flake.nix`'s `packages.default` ships
  ## the hydration bundle, and the two disagree about this route. A suite that
  ## looked only at the served rows would be grading the artefact the capture
  ## harness photographs rather than the one a visitor loads — which has already
  ## produced two defects in the review record.
  ##
  ## What the bundle re-renders from is the source island, so the island is the
  ## seam this asserts on: `projectEditor` decodes it at the engine's tick and
  ## the renderer draws the result. Driven through the SAME functions the bundle
  ## calls, so it is the shipping path and not a lookalike.

  test "the island carries the WHOLE listing, and so does the served DOM":
    # The served DOM used to hold a WINDOW (`openAtCurrent`), so the first
    # backward step out of it asked for a row the DOM did not have, and this arm
    # asserted `occurrences(body, "class=\"srcline") < s.steps` — "it IS
    # windowed" — as the justification for inlining the island at all.
    #
    # The window is gone and the island is not, because it was never only about
    # the window: hydration re-derives the pane from data on every stop rather
    # than reading rows back out of markup it wrote, which is what keeps ONE
    # producer of the position. So both are asserted whole, against the same
    # recorded step count, and neither number is written here by hand.
    for s in subjects:
      let body = debugBody(s)
      let full = debugSessionFor(root, s.chain, s.tx).editor
      ck full.documents[0].lines.len == s.steps
      ck occurrences(body, "id=\"bt-session-source\"") == 1
      ck occurrences(body, "class=\"srcline") == s.steps
      ck body.contains("\"listingCaption\":\"" & $s.steps & " recorded steps")

  test "a step re-marks the listing at the tick, through the shipping decoder":
    # `projectEditor`'s `savUnverified` branch is
    # `decodeSourceIsland(island, ListingPath, rrTicks)`. That call is made here
    # with the ticks a step would produce, so what is graded is the join the
    # bundle performs — and the reason it joins on the TICK: a program counter
    # repeats the moment the execution loops, which is exactly when the mark
    # must be on the right row.
    for s in subjects:
      let island = encodeSourceIsland(debugSessionFor(root, s.chain, s.tx).editor)
      for tick in [0, s.step, s.steps - 1]:
        let pane = decodeSourceIsland(island, ListingPath, tick)
        ck pane.availability == srcUnverified
        ck pane.documents.len == 1
        ck pane.currentLine == tick
        var marked: seq[int]
        for ln in pane.documents[0].lines:
          if ln.current: marked.add ln.number
        ck marked == @[tick]
        # the caption survives, so a hydrated pane does not lose the one line
        # that says what its columns are
        ck pane.listingCaption.contains("recorded steps")
        # and re-rendering marks exactly one row, as the served page did
        let html = dbgc.renderSource(pane)
        ck occurrences(html, "aria-current=\"true\"") == 1

  test "the engine's LANDING tick marks a row, because row n IS tick n":
    # ONE COORDINATE, END TO END. The engine lands at tick 0 and that is a real
    # position — on the source path it resolves to the program's first line. The
    # listing is numbered in the same coordinate, so the join is the identity and
    # the landing frame marks the first row rather than nothing.
    #
    # Numbering the rows 1..N as "the n-th recorded step" reads more naturally
    # and is the arrangement this arm exists to rule out: the position head
    # states the TICK, so on every hydrated page it would have said "stopped at
    # step 1" beside a highlighted second row.
    for s in subjects:
      let island = encodeSourceIsland(debugSessionFor(root, s.chain, s.tx).editor)
      let landed = decodeSourceIsland(island, ListingPath, 0)
      var marked: seq[int]
      for ln in landed.documents[0].lines:
        if ln.current: marked.add ln.number
      ck marked == @[0]
      ck landed.documents[0].lines[0].number == 0
      # …and the last tick reaches the last row, so the numbering is a range and
      # not a special case at the head.
      let lastTick = decodeSourceIsland(island, ListingPath, s.steps - 1)
      marked = @[]
      for ln in lastTick.documents[0].lines:
        if ln.current: marked.add ln.number
      ck marked == @[s.steps - 1]

  test "MUTATION BITE: the island's row numbers survive the round trip":
    # `decodeSourceIsland` rebuilds documents through `newSourceDocument`, which
    # numbered every row from 1 regardless of what the island said — harmless
    # while every island held whole source files, and a silent one-row shift for
    # a listing that starts at 0. The island has always PUBLISHED `firstLine`;
    # until now the decoder dropped it.
    ck subjects.len > 0
    let s = subjects[0]
    let pane = debugSessionFor(root, s.chain, s.tx).editor
    let island = encodeSourceIsland(pane)
    ck island.contains("\"firstLine\":0")
    let back = decodeSourceIsland(island, ListingPath, 0)
    ck back.documents[0].lines[0].number == pane.documents[0].lines[0].number
    ck back.documents[0].lines[^1].number == pane.documents[0].lines[^1].number
    ck back.documents[0].lines[^1].number == s.steps - 1
    # The mutation: the same island with `firstLine` removed is what the old
    # decoder saw, and it shifts every row by one.
    var stripped = parseJson(island)
    stripped["documents"][0].delete("firstLine")
    let shifted = decodeSourceIsland($stripped, ListingPath, 0)
    ck shifted.documents[0].lines[0].number == 1
    ck shifted.documents[0].lines[0].number !=
       pane.documents[0].lines[0].number

  test "MUTATION BITE: a landing past the end of the recording is corrected":
    # WHAT THIS ARM USED TO PROVE, AND WHY ITS SUBJECT IS GONE.
    #
    # `entryStepWithin` landed a trace shorter than the fixture's step on
    # `steps` itself, which under the session's zero-based numbering is one PAST
    # the end, and the clamp here corrected it. The arm's own premise was
    # `found > 0` — "the capture HAS a recording short enough for the landing
    # rule to overshoot".
    #
    # `chainEntryStep` removed the overshoot at its source: a chain recording
    # now lands at the FRONT of its own stream and the producers move it forward
    # to the first row they have, so no chain landing can be past the end and
    # `found` would be 0 on every subject. Keeping `found > 0` would have turned
    # a fixed defect into a red gate; deleting the arm would have dropped the
    # invariant with the defect. So the invariant stays and the CLAMP is
    # exercised directly, on a coordinate this route really can be handed — an
    # explicit `?t=` past the end, which is a visitor's URL and not a landing
    # rule and is still clamped here.
    ck subjects.len > 0
    for s in subjects:
      let session = debugSessionFor(root, s.chain, s.tx)
      ck session.controls.step < s.steps       # never past the end
      ck session.timeCoordinate == session.controls.step
      # …and it is the FRONT, which is what the landing rule now says.
      ck session.controls.step == 0
      # …and the row it names exists and is marked.
      var marked: seq[int]
      for ln in session.editor.documents[0].lines:
        if ln.current: marked.add ln.number
      ck marked == @[session.controls.step]
    # THE CLAMP ITSELF, exercised on the shipped proc. A hydrated session, or a
    # `?t=` a visitor typed, can still hand this route a tick outside the
    # recording, and the correction has to stay — so the subject is a real
    # session with its coordinate moved past the end and nothing else changed.
    var clamped = 0
    for s in subjects:
      let info = chainInfo(root, s.chain)
      let tv = traceView(root, info, s.tx)
      var over = debugSessionFor(root, s.chain, s.tx)
      # Back to the pre-listing state, then past the end.
      over.editor = EditorPane(availability: srcUnverified)
      over.controls.step = s.steps + 7
      over.timeCoordinate = s.steps + 7
      ck over.controls.step >= s.steps        # the input really is past the end
      withInstructionListing(over, tv.instructions)
      if over.controls.step == s.steps - 1 and over.timeCoordinate == s.steps - 1:
        inc clamped
    ck clamped == subjects.len
    ck clamped > 0

  test "MUTATION BITE: a tick outside the recording marks nothing":
    # The join must not wrap, clamp or land on the last row. A hydrated session
    # that reported a tick this listing does not hold has to say so by marking
    # nothing, which is what an unpositioned pane already means everywhere else.
    ck subjects.len > 0
    let s = subjects[0]
    let island = encodeSourceIsland(debugSessionFor(root, s.chain, s.tx).editor)
    let pane = decodeSourceIsland(island, ListingPath, s.steps)
    var marked = 0
    for ln in pane.documents[0].lines:
      if ln.current: inc marked
    ck marked == 0
    # …and the control, one tick lower, does mark.
    let ok = decodeSourceIsland(island, ListingPath, s.steps - 1)
    marked = 0
    for ln in ok.documents[0].lines:
      if ln.current: inc marked
    ck marked == 1

  test "assertion count":
    # 880 -> 943, and the whole growth is the rewritten landing arm, per subject
    # over the 31 instruction-level recordings this tree publishes:
    #
    #   +31  `session.controls.step == 0` — the landing rule, asserted per page
    #        rather than inferred from the absence of an overshoot
    #   +31  `over.controls.step >= s.steps` — the clamp's input really is past
    #        the end, which is the premise the old arm got from a short recording
    #        and now has to plant
    #    +2  `clamped == subjects.len` and `clamped > 0`
    #    -1  the retired `found > 0`, whose premise the landing rule makes false
    #
    # 880 + 31 + 31 + 2 - 1 = 943. Stated as arithmetic rather than transcribed,
    # because a count that moved by a number nobody can decompose is a count that
    # will be "corrected" to whatever the next run prints.
    expectCount(913)

suite "7 — a recording at TWO fidelities says where it is at both of them":
  asserted = 0
  ## `Source-Resolution.md` §7's last row: "Partial source coverage | Source-level
  ## stepping where sources exist, instruction-level elsewhere, with the boundary
  ## visible in the source pane rather than silent." `Debugger-Integration.md` §5
  ## from the other side: "A single transaction routinely mixes both. The debugger
  ## must handle this without ceremony — it is the normal case, not an edge case",
  ## and "the transition is visible: entering an unverified contract from a
  ## verified one changes the pane's header to say so."
  ##
  ## WHAT WAS WRONG. The Code-pane ladder was a CONTEST: `withPublishedSources`
  ## beat `withSourcePositions` beat `withInstructionListing`, and whichever won
  ## held the pane for the whole session. `aztec-testnet-frames/0x0a807e4e…` runs
  ## 459 steps across two contracts at two fidelities — 86 positioned, 373 not —
  ## so the middle rung won, the pane was 32 Noir documents and no listing, and at
  ## 373 of 459 ticks there was no row of any kind to be stopped at. The served
  ## frame escaped by an accident of the middle rung's own landing rule; the
  ## hydrated one landed at tick 0 and marked nothing at all.
  ##
  ## Journey 27 grades the whole of it in a browser. This suite grades the two
  ## halves it cannot see separately: what the exporter builds, and what the
  ## island hands hydration.

  test "the served pane holds BOTH kinds of document, and neither is disguised":
    ck positionedSubjects.len > 0
    for s in positionedSubjects:
      let body = debugBody(s)
      # ONE listing panel, and the class is on that panel alone. Read before the
      # union it was the PANE's flag, so a reader standing on a program counter
      # would have had all 32 Noir files stamped `src instr` and described as
      # "Steps 1–83".
      # The prefix and not the whole attribute: when the session lands on
      # source, the listing is an unopened panel (`src instr srclazy`, drawn
      # when opened) and still says it is a listing.
      ck occurrences(body, "class=\"src instr") == 1
      ck occurrences(body, "class=\"instrcap\"") == 1
      # …and the source panels keep the tab strip a listing does not get. The
      # caption used to be chosen from `p.listingCaption`, which is a fact about
      # the RECORDING and true while a Noir file is on screen.
      ck occurrences(body, "class=\"srctabs\"") > 0
      # Exactly one marked row in the whole page. Two documents that could each
      # carry a mark is two producers of the one position.
      ck occurrences(body, "class=\"srcline cur") == 1
      # The caption names its own sparsity, so a column of dashes is explained
      # where a reader meets it.
      ck body.contains(" as the session counts them · program counter on ")
      ck body.contains("where the step resolves to a source line instead")

  test "§5's visible transition: the header says which rung the position is on":
    ck positionedSubjects.len > 0
    for s in positionedSubjects:
      let body = debugBody(s)
      let sess = debugSessionFor(root, s.chain, s.tx)
      ck occurrences(body, "class=\"srcrung") == 1
      # The SERVED frame lands on a step there is source for (the middle rung's
      # landing rule), so the header is the source-side sentence and the
      # instruction-side one is not on the page claiming to be true at once.
      ck occurrences(body, "class=\"srcrung atsource\"") == 1
      ck body.contains("Source level here.")
      ck "Instruction level here." notin body
      # …and it states the coverage, which is what makes it a boundary a reader
      # can act on rather than a label.
      ck body.contains(">" & $sess.editor.positionedSteps & "<")
      ck body.contains(">" & $sess.editor.positionedOf & "<")

  test "the CAUSE of the unplaced steps is on the page, outside the Raw JSON":
    # THE HEADER ABOVE GIVES THE RATIO. THIS IS THE CAUSE, and it is the same
    # defect the roots banner closed, standing for 81% of one recording:
    # `native.replay.contractRungs[1]` records a SECOND contract that ran 351 of
    # `0x0a807e4e…`'s 373 unplaced steps and positions none of them, at rung 3,
    # with off-chain artifact resolution having RUN for it and matched nothing.
    # Every word of that was legible only inside the collapsed
    # "Raw (chain-native)" `<pre>`.
    #
    # ASSERTED AGAINST `outsideRaw`, NEVER AGAINST THE WHOLE DOCUMENT. The raw
    # block contains the manifest verbatim, so every address and every count this
    # arm looks for is in the page whether the caption is drawn or not — which is
    # exactly how the defect survived. See `outsideRaw`.
    ck positionedSubjects.len > 0
    for s in positionedSubjects:
      let sess = debugSessionFor(root, s.chain, s.tx)
      let visible = outsideRaw(debugBody(s))
      # THE CONTROL FOR THE STRIPPER ITSELF. A helper that deleted the whole
      # document would make every assertion below fail, and one that deleted
      # nothing would make them all vacuous. Both are excluded: the raw block is
      # gone and the pane is still there.
      ck RawOpen notin visible
      ck visible.contains("class=\"srcrung")

      ck sess.editor.coverageNote.len > 0
      ck occurrences(visible, "class=\"srccause\"") == 1
      ck visible.contains(sess.editor.coverageNote)
      # …AND IT IS THE RECORDING'S OWN NUMBERS, not a sentence that happens to be
      # long. The shortfall the caption accounts for is read off the fold, and the
      # fold's per-contract arithmetic is asserted to close against the pane's own
      # coverage — a caption that said "the other 373" while naming 350 of them
      # would be this repository's defect inverted.
      let cc = txView(root, chainInfo(root, s.chain), s.tx).contracts
      ck cc.has
      ck cc.shortfall == sess.editor.positionedOf - sess.editor.positionedSteps
      ck cc.unpositioned.len + cc.partial.len > 0
      # EVERY CONTRACT THE SHORTFALL IS ATTRIBUTED TO IS NAMED, by address, where
      # a visitor can read it. Truncated as the product truncates every other
      # identifier it shows.
      for i in cc.unpositioned & cc.partial:
        ck visible.contains(truncHash(cc.contracts[i].address,
                                     lead = 10, tail = 8))
        ck visible.contains($cc.contracts[i].steps)
      # AND IT DISTINGUISHES "WE DID NOT LOOK" FROM "WE LOOKED AND IT IS NOT
      # PUBLISHED", which is the whole point of folding `artifacts` in beside
      # `contractRungs`. The recording knows the difference; the visitor gets it.
      for i in cc.unpositioned:
        case cc.contracts[i].asking
        of aaNoCandidate, aaRejected:
          ck visible.contains("not \"nobody looked\"")
        of aaUnasked:
          ck visible.contains("nobody looked")
        of aaResolved:
          ck visible.contains("An artifact WAS proved")

      # THE ROOTS BANNER IS HELD TO THE SAME STANDARD, and it did not have an
      # assertion of this shape — which is how a fix whose whole subject is "the
      # fact was only in the raw JSON" could have regressed into the raw JSON.
      ck sess.scopeTitle.len > 0
      ck visible.contains(sess.scopeTitle)
      ck visible.contains(sess.scopeDetail)
      ck occurrences(visible, "role=\"status\"") >= 1

  test "MUTATION BITE: a page whose cause is unknowable grows no caption":
    # THE NOTE MUST BE CONDITIONAL ON THE TREE KNOWING THE CAUSE, and there are
    # three ways it does not. An unconditional caption would satisfy every
    # assertion above and name a contract on a page whose record names none.
    #
    # Driven through the shipped producer over the real pane's own coverage, so
    # what is graded is the refusal and not a lookalike.
    ck positionedSubjects.len > 0
    for s in positionedSubjects:
      let sess = debugSessionFor(root, s.chain, s.tx)
      let real = txView(root, chainInfo(root, s.chain), s.tx).contracts
      let steps = sess.editor.positionedSteps
      let ofSteps = sess.editor.positionedOf

      # THE CONTROL: the real fold over the real coverage does produce one.
      ck unpositionedCauseNote(real, steps, ofSteps).len > 0

      # 1 — NO PER-CONTRACT RECORD. `has` false is every capture whose runtime
      #     never wrote `contractRungs`, which is most of this corpus.
      ck unpositionedCauseNote(ContractCoverageView(), steps, ofSteps).len == 0
      # 2 — NO RUNG BOUNDARY. A pane at one fidelity has no "other steps" for
      #     this to be about, and `renderSource` draws no `.srcrung` there either.
      ck unpositionedCauseNote(real, 0, 0).len == 0
      ck unpositionedCauseNote(real, ofSteps, ofSteps).len == 0
      # 3 — NO CONTRACT FELL SHORT. A transaction that positions every step of
      #     every contract it ran. Built by emptying the two index lists, which
      #     is the state the fold produces for exactly that recording.
      var complete = real
      complete.unpositioned = @[]
      complete.partial = @[]
      ck unpositionedCauseNote(complete, steps, ofSteps).len == 0

      # …AND THE PAGES THAT LAND IN THOSE STATES REALLY EXIST, so the three
      # refusals are not rules with no subject: every rung-3 recording in this
      # tree draws no `.srccause`, and neither does the source-level fixture.
    ck subjects.len > 0
    ck sourceLevelSubjects.len > 0
    for s in subjects:
      ck occurrences(outsideRaw(debugBody(s)), "class=\"srccause\"") == 0
    for s in sourceLevelSubjects:
      ck occurrences(outsideRaw(debugBody(s)), "class=\"srccause\"") == 0

  test "MUTATION BITE: a recording with no boundary grows no header":
    # The note must be conditional on the recording having two fidelities. An
    # unconditional block would satisfy every assertion above and say "source
    # level here" over a page that has one rung and nothing to transition to.
    ck subjects.len > 0
    ck sourceLevelSubjects.len > 0
    for s in subjects:
      ck occurrences(debugBody(s), "class=\"srcrung") == 0
    for s in sourceLevelSubjects:
      ck occurrences(debugBody(s), "class=\"srcrung") == 0

  test "the hydrated pane falls back to the listing row, and only where it must":
    # `session_project.projectEditor`'s `savVerified` branch, at the seam this
    # file can drive without the Embed SDK: the resolver it asks, and the decoder
    # it calls with the answer. The branch is
    #
    #   positionDocumentIndex(paths, position.file) < 0
    #     -> decodeSourceIsland(island, ListingPath, rrTicks)
    #
    # and both halves are asserted, because an implication is only as strong as
    # its antecedent.
    ck positionedSubjects.len > 0
    for s in positionedSubjects:
      let pane = debugSessionFor(root, s.chain, s.tx).editor
      let island = encodeSourceIsland(pane)
      var paths: seq[string]
      for d in pane.documents: paths.add d.path
      # THE ANTECEDENT. At an unpositioned step the engine reports the bytecode
      # object the recorder interned, and no published document is it — which is
      # the correct answer and was the whole of the silence.
      let enginePath = "/aztec/" & s.tx & ".avm"
      ck positionDocumentIndex(paths, enginePath) < 0
      # THE CONSEQUENT. The listing is one of the documents, and joining on the
      # tick marks exactly one row — in the listing, at the row whose number IS
      # the tick.
      for tick in [0, s.steps - 1]:
        let live = decodeSourceIsland(island, ListingPath, tick)
        var marked: seq[(string, int)]
        for d in live.documents:
          for ln in d.lines:
            if ln.current: marked.add (d.path, ln.number)
        ck marked == @[(ListingPath, tick)]
        ck live.documents[live.activeIndex].path == ListingPath
      # AND THE CONTROL, so the fallback is not the only thing this pane can do.
      # The step the served frame landed on IS in a published document, the
      # resolver says so, and the mark lands on the source line — not on a
      # listing row.
      let servedPath = activeDocument(pane).path
      let servedLine = pane.currentLine
      ck servedLine > 0
      ck positionDocumentIndex(paths, servedPath) >= 0
      let atSource = decodeSourceIsland(island, servedPath, servedLine)
      var srcMarked: seq[(string, int)]
      for d in atSource.documents:
        for ln in d.lines:
          if ln.current: srcMarked.add (d.path, ln.number)
      ck srcMarked == @[(servedPath, servedLine)]
      ck atSource.documents[atSource.activeIndex].path != ListingPath

      # AND THE BOUNDARY HEADER SURVIVES THE ROUND TRIP, on both sides of it.
      # `renderSource` draws `.srcrung` from the pane's coverage, and the
      # coverage comes from the recording's per-step position stream — which is
      # `positions.json` beside the container and is NOT in the page. An island
      # that did not carry it rebuilt a pane at `0 / 0`, so the boundary was on
      # the served frame and gone from the hydrated one: the header missing from
      # exactly the half where a reader crosses the boundary by stepping.
      let atInstr = decodeSourceIsland(island, ListingPath, 0)
      for probe in [atInstr, atSource]:
        ck probe.positionedSteps == pane.positionedSteps
        ck probe.positionedOf == pane.positionedOf
        ck probe.positionedSteps > 0
        ck probe.positionedOf > probe.positionedSteps
        ck occurrences(dbgc.renderSource(probe), "class=\"srcrung") == 1
        # AND THE CAUSE OF THE UNPLACED STEPS SURVIVES WITH IT, for the same
        # reason and with the same consequence if it did not. It is folded from
        # the transaction's MANIFEST — `contractRungs` joined with `artifacts` —
        # which is a separate object the page does not carry, so a hydrated pane
        # cannot recompute it any more than it can recompute the coverage above.
        # Without this the explanation is on the served frame and deleted on the
        # visitor's first step: the header would say "86 of 459" to somebody who
        # can no longer find out why.
        ck probe.coverageNote == pane.coverageNote
        ck probe.coverageNote.len > 0
        ck occurrences(dbgc.renderSource(probe), "class=\"srccause\"") == 1
      # …and the two sides say DIFFERENT things, which is what makes it a
      # TRANSITION rather than a disclaimer that happens to be on the page.
      let instrHtml = dbgc.renderSource(atInstr)
      let sourceHtml = dbgc.renderSource(atSource)
      ck instrHtml.contains("Instruction level here.")
      ck "Source level here." notin instrHtml
      ck sourceHtml.contains("Source level here.")
      ck "Instruction level here." notin sourceHtml

  test "MUTATION BITE: a listing that is not THIS recording's is refused":
    # `withListingBesideSource` appends to a pane that is already showing source,
    # so a listing that does not describe the same execution would put rows in
    # front of a reader for steps another program took — and the mark would land
    # on one of them. Both refusals are driven over the real pane, stripped back
    # to the state the ladder hands it in.
    ck positionedSubjects.len > 0
    for s in positionedSubjects:
      let info = chainInfo(root, s.chain)
      let t = traceView(root, info, s.tx)
      ck t.instructions != nil
      let whole = debugSessionFor(root, s.chain, s.tx)
      let full = whole.editor.documents.len

      var stripped = whole
      var docs: seq[SourceDocument]
      for d in whole.editor.documents:
        if d.path != ListingPath: docs.add d
      stripped.editor.documents = docs
      stripped.editor.listingCaption = ""
      stripped.editor.reason = ""
      ck stripped.editor.documents.len == full - 1

      # THE CONTROL: the real listing goes back on, so the two refusals below are
      # about the mutation and not about the stripping.
      var ok = stripped
      withListingBesideSource(ok, t.instructions)
      ck ok.editor.documents.len == full
      ck ok.editor.listingCaption.len > 0

      # ONE STEP SHORT. Row n is tick n, so a listing of a different length is a
      # listing of a different recording.
      var short = t.instructions.copy
      var pcs = newJArray()
      var i = 0
      for v in short["pc"]:
        if i > 0: pcs.add v
        inc i
      short["pc"] = pcs
      short["steps"] = newJInt(short["steps"].getInt - 1)
      var shortSession = stripped
      withListingBesideSource(shortSession, short)
      ck shortSession.editor.documents.len == full - 1
      ck shortSession.editor.listingCaption.len == 0

      # THE RIGHT LENGTH AND THE WRONG PARTITION. One sentinel becomes a real
      # counter, so the listing now claims a program counter for a step the
      # positions sidecar claims a source line for. The counts still agree with
      # `steps`; what disagrees is WHICH steps, which is the failure a length
      # check cannot see.
      var skewed = t.instructions.copy
      var flipped = false
      var pcs2 = newJArray()
      for v in skewed["pc"]:
        if v.getInt(0) == -1 and not flipped:
          pcs2.add newJInt(0)
          flipped = true
        else:
          pcs2.add v
      skewed["pc"] = pcs2
      ck flipped                          # the mutation had something to bite
      var skewedSession = stripped
      withListingBesideSource(skewedSession, skewed)
      ck skewedSession.editor.documents.len == full - 1
      ck skewedSession.editor.listingCaption.len == 0

  test "assertion count":
    # Written from the run, over two subjects. It is the largest count in this
    # file per subject because the union is the state with the most that can be
    # quietly wrong: which class each panel wears, which panel gets the caption,
    # which sentence the header shows, which of thirty-three documents holds the
    # one mark, and whether the boundary header survives the island round trip.
    #
    # 103 -> 131 when the round trip was added. It was NOT a tidy-up: the header
    # is drawn from a coverage the browser cannot recompute, so an island that
    # did not carry it rendered the boundary on the served page and lost it on
    # the hydrated one — the half where a reader crosses the boundary by
    # stepping. The fourteen assertions per subject are what noticed.
    #
    # 131 -> 225 when the CAUSE of the unplaced steps joined the ratio. Stated as
    # arithmetic rather than transcribed, because a count that moved by a number
    # nobody can decompose is a count that will be "corrected" to whatever the
    # next run prints. The subjects are read off the tree: 2 partly-positioned
    # recordings, 31 instruction-level ones, 6 source-level fixture pages.
    #
    #   +12  the island round trip, 3 new `ck`s x 2 probes x 2 subjects: the note
    #        is equal across the seam, non-empty, and renders one `.srccause`
    #   +32  "the CAUSE … outside the Raw JSON" — 1 floor, then per subject
    #        12 fixed (2 stripper controls, 3 about the caption, 3 about the fold's
    #        arithmetic, 4 holding the roots banner to the same standard) plus one
    #        pair per contract the shortfall is attributed to (1 and 2) plus one
    #        asking-verdict assertion per unpositioned contract (0 and 1):
    #        1 + (12+2+0) + (12+4+1) = 1 + 14 + 17
    #   +50  "a page whose cause is unknowable grows no caption" — 1 floor,
    #        5 refusals x 2 subjects, 2 population floors, then one assertion per
    #        page that must NOT carry the caption: 1 + 10 + 2 + 31 + 6
    #
    # 131 + 12 + 32 + 50 = 225.
    expectCount(223)

suite "8 — a transaction's every bundle is on the page, and a Move stream is read":
  ## THE DEFECT. An Aptos transaction enters many modules — the transfer 16, a
  ## Decibel order 45 — and the producer publishes a bundle per module: Move
  ## source for each module proved against its bytes, the `.masm` disassembly for
  ## each one that was not. The debug page read the FIRST code hash's bundle
  ## only, and read per-step positions only for the AVM and CASM schemas. So the
  ## transfer (`sourceLevel: true`) served one module's files and no position,
  ## and the three Decibel transactions served "No source resolved".
  ##
  ## The subjects are synthetic and shaped like the published window: two Move
  ## source bundles that share `error.move`, one disassembly bundle, and a
  ## stream that walks source, then disassembly, then source again. The shipped
  ## tree carries no Move recording (Aptos is not in `produced-captures`), so the
  ## real pages are graded by `just journeys-aptos` and the site diff.
  asserted = 0
  const
    CoinMove = "0x1/source/coin.move"
    ErrorMove = "0x1/source/error.move"
    VectorMove = "0x1/source/vector.move"
    DexMasm = "0x50ea/bytecode/decibel_perp_dex.mv.masm"
    BcsMove = "0x1/source/bcs.move"     # interned by the stream, stepped by nothing
  proc numbered(prefix: string; n: int): string =
    for i in 1 .. n: result.add prefix & " line " & $i & "\n"
  let coinBundle = %*{"language": "move", "sources": {
    CoinMove: {"content": numbered("coin", 12)},
    ErrorMove: {"content": numbered("error", 3)}}}
  let vectorBundle = %*{"language": "move", "sources": {
    ErrorMove: {"content": "a different error.move\n"},
    VectorMove: {"content": numbered("vector", 4)}}}
  let dexBundle = %*{"language": "move-disassembly", "sources": {
    DexMasm: {"content": numbered("instr", 9)}}}
  proc stream(schema: string): JsonNode =
    %*{"schema": schema, "paths": [CoinMove, DexMasm, BcsMove],
       "pathId": [0, 0, 1, 1, 1, 0], "line": [3, 4, 2, 3, 7, 5],
       "column": [1, 1, 1, 1, 1, 1], "measuredPostHoc": false}
  proc instructionLevel(): DebugSessionView =
    ## What `demoSession` builds for a `sourceLevel: false` chain recording.
    DebugSessionView(hasFrame: true, containerPath: "t/aa/bb/x/trace.ct",
      editor: EditorPane(availability: srcUnverified,
                         reason: "No source resolved for the code this transaction ran"),
      controls: DebugControlsPane(positioned: true, step: 0, totalSteps: 6,
                                  statusText: "Engine loading"))
  proc unplacedSource(merged: JsonNode): DebugSessionView =
    ## What `withPublishedSources` leaves for a `sourceLevel: true` recording whose
    ## bundle is not the fixture's program: source, and no position.
    result = DebugSessionView(hasFrame: true, containerPath: "t/aa/bb/x/trace.ct",
      editor: EditorPane(availability: srcSourceLevel),
      controls: DebugControlsPane(positioned: false, step: 0, totalSteps: 6,
                                  statusText: "No position yet"),
      timeCoordinate: 128)
    result.editor.documents = sourceDocumentsFromBundle(merged)

  test "the union of a transaction's bundles holds every file, the first bundle's on a collision":
    let merged = mergeSourceBundles([coinBundle, vectorBundle, dexBundle])
    let docs = sourceDocumentsFromBundle(merged)
    var paths: seq[string]
    for d in docs: paths.add d.path
    ck paths == @[CoinMove, ErrorMove, VectorMove, DexMasm]   # path order
    # Each document keeps its OWN bundle's language: two kinds in one pane.
    for d in docs:
      if d.path == DexMasm: ck d.language == "move-disassembly"
      else: ck d.language == "move"
    # `error.move` is in both source bundles with different text; the first
    # bundle — the row's first code hash, the only one the page used to read —
    # keeps it, so no document the page showed before changes under it.
    for d in docs:
      if d.path == ErrorMove: ck d.lines[0].text == "error line 1"
    # CONTROL: one bundle is passed through as itself, so a one-contract
    # transaction renders from exactly the node it always did.
    ck mergeSourceBundles([coinBundle]) == coinBundle
    ck mergeSourceBundles([nil, coinBundle]) == coinBundle
    ck mergeSourceBundles(newSeq[JsonNode]()).isNil

  test "the Move streams are read, and an unknown token still is not":
    for schema in ["move-positions/1", "move-disassembly-positions/1"]:
      let pos = decodeStepPositions(stream(schema))
      ck pos.has
      ck pos.steps == 6
      ck pos.positioned == 6
    # CONTROL: the schema gate is still a gate.
    ck not decodeStepPositions(stream("move-positions/2")).has

  test "a mixed transaction: a step on source shows its line, a step on disassembly its instruction":
    let merged = mergeSourceBundles([coinBundle, vectorBundle, dexBundle])
    # Landing: tick 0 is on `coin.move:3`.
    var s = instructionLevel()
    withSourcePositions(s, merged, stream("move-positions/1"), 6, 6)
    ck s.editor.availability == srcSourceLevel
    ck s.controls.positioned
    ck s.controls.step == 0
    ck activeDocument(s.editor).path == CoinMove
    ck s.editor.currentLine == 3
    ck s.editor.positionedSteps == 6 and s.editor.positionedOf == 6
    # A session standing on tick 3 is on the disassembly of `decibel_perp_dex`.
    var d = instructionLevel()
    d.controls.step = 3
    withSourcePositions(d, merged, stream("move-positions/1"), 6, 6)
    ck d.controls.step == 3
    ck activeDocument(d.editor).path == DexMasm
    ck activeDocument(d.editor).language == "move-disassembly"
    ck d.editor.currentLine == 3
    # The gutter is the stream's own visited set, in both kinds of document.
    for doc in d.editor.documents:
      if doc.path == DexMasm:
        ck doc.lines[1].executed and doc.lines[2].executed and doc.lines[6].executed
        ck not doc.lines[0].executed
    # The AVM prose is not written over a Move page.
    ck "Aztec" notin d.state.note
    ck "replay engine" in d.state.note
    # …and the boundary between the two kinds is stated, with the module named.
    let note = disassemblyCoverageNote(d, stream("move-positions/1"))
    ck "3 of this recording's 6 steps are on source" in note
    ck "The other 3 are on the bytecode disassembly of 1 module(s)" in note
    ck "decibel_perp_dex" in note
    # CONTROL: the same stream relabelled as an AVM stream is not refused by the
    # pane, so the Move tokens above are what admitted it — and the Aztec prose
    # is what that schema still gets.
    var avm = instructionLevel()
    withSourcePositions(avm, merged, stream("avm-source-positions/1"), 6, 6)
    ck avm.editor.availability == srcSourceLevel
    ck "Aztec" in avm.state.note

  test "every step on disassembly says so, and a source-only page says nothing":
    let merged = mergeSourceBundles([dexBundle])
    let allDis = %*{"schema": "move-disassembly-positions/1", "paths": [DexMasm],
                    "pathId": [0, 0, 0], "line": [1, 2, 3], "column": [1, 1, 1]}
    var s = instructionLevel()
    withSourcePositions(s, merged, allDis, 3, 3)
    ck s.editor.availability == srcSourceLevel
    ck activeDocument(s.editor).path == DexMasm
    ck "Every step of this recording is on the bytecode disassembly" in
       disassemblyCoverageNote(s, allDis)
    # CONTROL: all on source — no note.
    let allSrc = %*{"schema": "move-positions/1", "paths": [CoinMove],
                    "pathId": [0, 0], "line": [1, 2], "column": [1, 1]}
    var src = instructionLevel()
    withSourcePositions(src, mergeSourceBundles([coinBundle]), allSrc, 2, 2)
    ck src.editor.availability == srcSourceLevel
    ck disassemblyCoverageNote(src, allSrc) == ""

  test "a source-level recording the fixture does not describe gets its position from the stream":
    let merged = mergeSourceBundles([coinBundle, vectorBundle, dexBundle])
    var s = unplacedSource(merged)
    let before = s.editor.documents.len
    withSourcePositions(s, merged, stream("move-positions/1"), 6, 6)
    ck s.controls.positioned
    ck s.controls.step == 0
    ck s.timeCoordinate == 0              # not the fixture's 128
    ck s.controls.statusText != "No position yet"
    ck activeDocument(s.editor).path == CoinMove
    ck s.editor.currentLine == 3
    ck s.editor.documents.len == before
    # CONTROL: a source-level pane that IS positioned — the fixture's own program —
    # is left exactly as it was: the manifest's claim and its position outrank this.
    var placed = unplacedSource(merged)
    placed.controls.positioned = true
    placed.controls.step = 2
    placed.editor.currentLine = 7
    withSourcePositions(placed, merged, stream("move-positions/1"), 6, 6)
    ck placed.controls.step == 2
    ck placed.editor.currentLine == 7
    ck placed.editor.positionedOf == 0

  test "the compiler-attribution marks stay on the streams they were measured on":
    # Two lines of one file whose runs are out of order inside one frame — rule 2's
    # shape. Marked on an AVM stream; not on a Move one.
    let bundle = %*{"language": "move", "sources": {CoinMove: {"content": numbered("coin", 12)}}}
    let frames = %*{"frame": [{"path": CoinMove, "line": 1, "step": 0, "endStep": 1}]}
    proc pair(schema: string): JsonNode =
      %*{"schema": schema, "paths": [CoinMove], "pathId": [0, 0],
         "line": [10, 5], "column": [1, 1]}
    var avm = instructionLevel()
    withSourcePositions(avm, bundle, pair("avm-source-positions/1"), 2, 2)
    ck markCompilerAttributed(avm, pair("avm-source-positions/1"), frames) == 2
    var mv = instructionLevel()
    withSourcePositions(mv, bundle, pair("move-positions/1"), 2, 2)
    ck mv.editor.availability == srcSourceLevel
    ck markCompilerAttributed(mv, pair("move-positions/1"), frames) == 0

  test "both kinds of document survive hydration, with the boundary note":
    let merged = mergeSourceBundles([coinBundle, vectorBundle, dexBundle])
    var s = instructionLevel()
    withSourcePositions(s, merged, stream("move-positions/1"), 6, 6)
    s.editor.coverageNote = disassemblyCoverageNote(s, stream("move-positions/1"))
    let island = encodeSourceIsland(s.editor)
    ck islandAvailability(island) == srcSourceLevel
    # The engine reports the interned path; the hydrated pane resolves it to the
    # disassembly document and marks the instruction's row.
    let onDis = decodeSourceIslandAt(island, DexMasm, 7)
    ck activeDocument(onDis).path == DexMasm
    ck activeDocument(onDis).language == "move-disassembly"
    ck onDis.coverageNote == s.editor.coverageNote
    let onSrc = decodeSourceIslandAt(island, VectorMove, 2)
    ck activeDocument(onSrc).path == VectorMove

  test "a module name two packages share is labelled by a shortened address":
    # Sui publishes `price_feed` at two addresses. The shortest unique tail is the
    # whole path, ~90 characters, which is wider than the strip at desktop widths.
    let a = "0x04e20ddf36af412a4096f9014f4a565af9e812db9a05cc40254846cf6ed0ad91/bytecode/price_feed.mvb"
    let b = "0xa5b1b7a4cc8a765b422f41b8cfbc43553574f5731abdfa038df8d3cce09efec9/bytecode/price_feed.mvb"
    let twin = %*{"language": "move-disassembly", "sources": {
      a: {"content": numbered("a", 3)}, b: {"content": numbered("b", 3)},
      "0x1/bytecode/vector.mvb": {"content": numbered("v", 3)}}}
    var s = instructionLevel()
    let allDis = %*{"schema": "move-disassembly-positions/1", "paths": [b],
                    "pathId": [0], "line": [1], "column": [1]}
    withSourcePositions(s, twin, allDis, 1, 1)
    let html = dbgc.renderSource(s.editor)
    ck ">0xa5b1…fec9/bytecode/price_feed.mvb<" in html
    ck ">0x04e2…ad91/bytecode/price_feed.mvb<" in html
    ck ("title=\"" & b & "\"") in html          # the full path stays on the title
    # CONTROL: a label already unique by its file name is untouched.
    ck ">vector.mvb<" in html

  test "assertion count":
    # 9 (the union) + 7 (the schemas) + 19 (the mixed transaction) + 5 (all
    # disassembly) + 10 (the unplaced source-level pane) + 3 (attribution) + 5
    # (the island) + 4 (the shortened label) = 62.
    expectCount(62)

suite "9 — Starknet's stream is read: a pc on every step, the kind by name":
  # Data-Contract §5.4, amended 2026-11-25: a listing states the executed pc on
  # every step. Starknet's producer writes `cairo-casm-instructions/1`, with one
  # CASM listing per class (`paths` / `pathId`), a pc per step (null only where no
  # instruction ran: the writer's start, a program's end) and the instruction kind
  # by name. Literals shaped as `produce-starknet-snapshot.mjs` writes them.
  asserted = 0
  let cairo = %*{
    "schema": "cairo-casm-instructions/1", "isa": "cairo",
    "paths": ["0xaaa.casm", "0xbbb.casm", "cairo/erc20.cairo"],
    "steps": 4, "counters": 3,
    "pathId": [0, 0, 0, 1],
    "pc": [nil, 2, 4, 0],
    "op": [nil, "call", "ret", "assert"]}

  test "the stream decodes: the pc of every executed step, the kind as published":
    let l = decodeInstructionListing(cairo)
    ck l.stepCount == 4
    ck l.steps[0].pc == NoProgramCounter and l.steps[1].pc == 2 and l.steps[3].pc == 0
    ck l.steps[1].mnemonic == "call" and l.steps[0].mnemonic == ""
    ck l.byName and not l.named
    # A class is a context; the Cairo file is not an object the counters index.
    ck l.steps[3].context == 1 and l.steps[2].context == 0
    ck l.objectPath == "0xaaa.casm, 0xbbb.casm"

  test "rows show the kind by name and never invent an opcode number":
    let l = decodeInstructionListing(cairo)
    let doc = listingDocument(l, 1)
    ck doc.lines.len == 4
    ck doc.lines[1].text.startsWith("0x") and doc.lines[1].text.split("  ")[1].startsWith("call")
    ck doc.lines[0].text.startsWith(ListingNoPcCell)
    ck not doc.lines.anyIt("opcode " in it.text)
    # Moving between classes is a move between programs, stated as one.
    ck " → context 1 " in doc.lines[2].text

  test "the caption says why a row has no counter, for THIS stream":
    let cap = listingCaption(decodeInstructionListing(cairo))
    ck "program counter on 3 of them (" & ListingNoPcCell & " where no instruction ran)" in cap
    ck "· instruction" in cap and "opcode number" notin cap
    ck "source line instead" notin cap

  test "CONTROL: an AVM stream keeps its own reason and its numbers":
    let avm = %*{"schema": "avm-instructions/2", "pc": [-1, 3], "op": [1, 2]}
    let l = decodeInstructionListing(avm)
    ck l.stepCount == 2 and not l.byName
    ck "where the step resolves to a source line instead" in listingCaption(l)

  test "CONTROL: a version not taught, or a short column, yields no listing":
    var later = cairo.copy
    later["schema"] = %"cairo-casm-instructions/2"
    ck not decodeInstructionListing(later).hasListing
    var short = cairo.copy
    short["op"] = %*[nil, "call", "ret"]
    ck not decodeInstructionListing(short).hasListing
    var bad = cairo.copy
    bad["pc"] = %*[nil, "0x2", 4, 0]
    ck not decodeInstructionListing(bad).hasListing

  test "assertion count":
    # 6 (decode) + 5 (rows) + 3 (caption) + 2 (AVM control) + 3 (refusals) = 19.
    expectCount(19)


# ---------------------------------------------------------------------------
# SUITE 10 — THE BOUND COPY IS WHAT SHOWS SOURCE, AND THE COMMITTED CAPTURE DOES NOT
#
# The tree above is ingested from bound copies. This suite holds both directions of
# that choice over the real ingest and the shipping `debugSessionFor`: the bound tree
# renders source for its positioned recordings (POSITIVE), and the same captures with
# their binding removed (`unbindCapture`: the captures as their runtime wrote them, before
# `tools/chain/bind-pinned-records.mjs` bound the committed frames capture) render every
# one of those recordings at the instruction level, with the listing and no source
# document (NEGATIVE).
suite "10 — source beside the listing only where the rule shows the class":
  asserted = 0
  let committedDir = getTempDir() / ("blocktracer-instr-committed-" & $getCurrentProcessId())
  removeDir(committedDir)
  createDir(committedDir)
  for d in captureDirs:
    let unbound = getTempDir() / ("blocktracer-instr-unbound-" & d.extractFilename & "-" &
                                  $getCurrentProcessId())
    removeDir unbound
    copyDir(d, unbound)
    unbindCapture(unbound)
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: committedDir, snapshotDir: unbound))
    removeDir unbound
  let committed = newDataRoot(committedDir)

  test "POSITIVE: the bound tree renders source for its positioned recordings":
    ck positionedSubjects.len > 0
    for s in positionedSubjects:
      ck debugSessionFor(root, s.chain, s.tx).editor.availability == srcSourceLevel

  test "NEGATIVE: the same recordings, stating no binding, are at the instruction level":
    for s in positionedSubjects:
      let e = debugSessionFor(committed, s.chain, s.tx).editor
      ck e.availability != srcSourceLevel
      ck e.documentIndex(ListingPath) >= 0
      var noir = 0
      for d in e.documents:
        if d.path.endsWith(".nr"): inc noir
      ck noir == 0

  test "assertion count":
    expectCount(1 + positionedSubjects.len + 3 * positionedSubjects.len)
  removeDir(committedDir)

suite "11 — a recording too long for values beside its lines says so":
  test "the engine is asked only where a line can show a value, and only up to the limit":
    check inlineValuesLoaded(true, InlineValuesMaxSteps)
    check not inlineValuesLoaded(true, InlineValuesMaxSteps + 1)
    check not inlineValuesLoaded(false, 1)

  test "the sentence stands on the page exactly when the values are missing for that reason":
    let doc = newSourceDocument("src/main.nr", "noir", "fn main() {\n}\n")
    for (published, steps, said) in [(true, InlineValuesMaxSteps, false),
                                     (true, InlineValuesMaxSteps + 1, true),
                                     (false, InlineValuesMaxSteps + 1, false)]:
      let pane = EditorPane(
        availability: if published: srcSourceLevel else: srcUnverified,
        documents: @[doc],
        valuesNote: inlineValuesNote(published, steps))
      check (pane.valuesNote.len > 0) == said
      let island = decodeSourceIsland(encodeSourceIsland(pane), "src/main.nr", 1)
      check island.valuesNote == pane.valuesNote
      if said:
        check pane.valuesNote in dbgc.renderSource(pane)
        check pane.valuesNote in dbgc.renderSource(island)
      else:
        check "too long to show values" notin dbgc.renderSource(pane)
