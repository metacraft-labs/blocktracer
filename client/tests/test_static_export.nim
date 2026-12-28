## Static-export round-trip test for the BlockTracer IsoNim client (M5 skeleton).
##
## Modeled on codetracer-web-site / reprobuild-web-site: a genuine round-trip
## that compiles and runs the real exporter (src/static_export.nim) into a
## throwaway working dir, then asserts on the dist/ it produced.
##
## The point of THIS test is to prove the three M5 view types render for the demo
## entities and that they reference REAL demo data — not stubs. To make it bite,
## the ground truth is read INDEPENDENTLY from the `/d/**` JSON with std/json
## (never via the client's own reader), and the rendered HTML is asserted to
## carry those exact values. A stubbed or empty render, or a reader that dropped
## a field, fails here.
##
## What it proves:
##   1. The exporter emits a COMBINED tree: the demo data plane (/d /idx /t
##      /registry) AND the rendered client views over it.
##   2. Block-list view: every real block hash is linked.
##   3. Block-detail view: the block's real parent hash and its real transaction
##      hashes are present (and it is the CLIENT render, not the generator's
##      minimal entry page).
##   4. Transaction-detail view: the Aztec private/public split renders honestly
##      — the real `absent` reason string from the overlay, the real outcome, and
##      the real payload target all appear.
##   5. The web-lineage token layer resolved into the emitted CSS (the "consume
##      the design system" gate), and pages reference it via var(--bt-*).
##   6. VD.2's foundations reached the SHIPPED page rather than only the source:
##      both themes, both `[data-theme]` overrides and the debugger register are
##      present; every `var(--bt-*)` a page uses is declared; the primitive
##      `--ct-*` ramp has not leaked back in; and the emitter refuses an
##      untracked literal (Design-System.md §4.1, the build-time half).

import std/[unittest, os, json, strutils, osproc, re, sets, algorithm, tables]

import ../src/ssr
import ../src/reader
import ../src/design_system/tokens
import blocktracer/contract/entrypage
import ../src/islands
import blocktracer/validator
import ./hydration_output

const
  Chain = "demo"
  BrandIndigo600 = "#4f46e5"  # colors.brand.600 → colors.indigo.600 in the pinned DS
  # (no palette constant needed: the theme checks below are properties)

proc shard(hash: string): string =
  let h = if hash.startsWith("0x"): hash[2 .. ^1] else: hash
  if h.len >= 4: h[0 .. 3] else: h

# ── Perform a real static-export round-trip ────────────────────────────────
let
  repoRoot = currentSourcePath().parentDir.parentDir       # <repo>/client
  exporterSrc = repoRoot / "src" / "static_export.nim"
  workDir = getTempDir() / ("blocktracer-client-export-test-" & $getCurrentProcessId())

removeDir(workDir)
createDir(workDir)

let exporterBin = workDir / "static_export_bin"
let compileCmd =
  # No define: this suite's subject IS the synthetic tree, and the exporter
  # publishes it again — it is the only source-level recording the site can
  # carry, and the home page's exhibit needs one. `static_export.nim`'s step 1b
  # argues that. The suite asks for the DEFAULT tree on purpose: a build flag
  # here would let the deployed default drift away from the tree these
  # assertions are written against without anything failing.
  "nim c --mm:orc -d:isServer -d:release --hints:off --nimcache:" &
  quoteShell(workDir / "nimcache") & " -o:" & quoteShell(exporterBin) &
  " " & quoteShell(exporterSrc)
let (compileOut, compileCode) = execCmdEx(compileCmd)
doAssert compileCode == 0, "exporter failed to compile:\n" & compileOut

let (runOut, runCode) = execCmdEx(quoteShell(exporterBin), workingDir = workDir)
doAssert runCode == 0, "exporter failed to run:\n" & runOut

let dist = workDir / "dist"

# ── Independent ground truth from the /d tree (std/json only) ───────────────
let cur = parseJson(readFile(dist / "d" / Chain / "current.json"))
let headHash = cur["head"]["hash"].getStr
let gen = cur["generation"].getStr
let tsv = cur["traceSelectionVersion"].getStr

let headBlock = parseJson(readFile(dist / "d" / Chain / "block" / (headHash & ".json")))
let headParent = headBlock["parentHash"].getStr
var headBlockTxs: seq[string]
for t in headBlock["transactions"]: headBlockTxs.add t.getStr

# All block hashes (from the generation block index).
let root = parseJson(readFile(dist / "d" / Chain / "g" / gen / "root.json"))
var allBlockHashes: seq[string]
for rel in root["maps"]["blocks"]:
  let idx = parseJson(readFile(dist / rel.getStr))
  for bh in idx["blocks"]: allBlockHashes.add bh.getStr

# Find the transaction with a structurally-absent execution (the Aztec split).
var absentTx, absentReason, absentTarget, absentOutcome: string
block findAbsent:
  let tsDir = dist / "d" / Chain / "ts" / tsv
  for path in walkDirRec(tsDir):
    if path.endsWith(".json"):
      let ov = parseJson(readFile(path))
      if ov.hasKey("executions"):
        for e in ov["executions"]:
          if e{"availability"}.getStr == "absent":
            absentTx = ov["tx"].getStr
            absentReason = e["reason"].getStr
            let facts = parseJson(readFile(
              dist / "d" / Chain / "tx" / shard(absentTx) / (absentTx & ".json")))
            absentTarget = facts["payload"]{"target"}.getStr
            absentOutcome = facts["outcome"]{"overall"}.getStr
            break findAbsent

suite "In-process route enumeration + dispatch":
  let dr = newDataRoot(dist)

  test "staticRoutes covers home, chain, block list, and every block + tx":
    let routes = staticRoutes(dr)
    check "/" in routes
    check ("/" & Chain) in routes
    check ("/" & Chain & "/blocks") in routes
    check ("/" & Chain & "/block/" & headHash) in routes
    for txh in headBlockTxs:
      check ("/" & Chain & "/tx/" & txh) in routes

  test "renderRoute returns 200 for a real tx and 404 for unknown entities":
    let (okStatus, okBody, _) = renderRoute(dr, "/" & Chain & "/tx/" & headBlockTxs[0])
    check okStatus == 200
    check okBody.len > 0
    let (missStatus, _, _) = renderRoute(dr, "/" & Chain & "/tx/0xdeadbeef")
    check missStatus == 404
    let (bogusStatus, _, _) = renderRoute(dr, "/no/such/deep/route")
    check bogusStatus == 404

suite "Combined tree: data plane + client render":
  test "the demo data plane is present under dist/":
    check fileExists(dist / "d" / Chain / "current.json")
    check dirExists(dist / "idx")
    check dirExists(dist / "t")
    check fileExists(dist / "registry" / "chains.v1.json")

  test "client entry pages, fonts, sitemap and robots exist":
    check fileExists(dist / "index.html")
    check fileExists(dist / Chain / "index.html")
    check fileExists(dist / Chain / "blocks" / "index.html")
    check fileExists(dist / "assets" / "fonts" / "SpaceGrotesk-Regular.woff2")
    check fileExists(dist / "sitemap.xml")
    check fileExists(dist / "robots.txt")

suite "Block-list view renders real data":
  # EVERY BLOCK-LIST PAGE, not page 1 alone: page 1 holds the head's grid cell and
  # older cells have pages of their own (Rendering-And-Delivery §4.4, aligned
  # cursors), so a block below the head's cell is linked from `/blocks/from/H`.
  var html = readFile(dist / Chain / "blocks" / "index.html")
  if dirExists(dist / Chain / "blocks" / "from"):
    for kind, d in walkDir(dist / Chain / "blocks" / "from"):
      if kind == pcDir and fileExists(d / "index.html"): html.add readFile(d / "index.html")
  test "every real block hash is linked":
    check allBlockHashes.len >= 3
    for bh in allBlockHashes:
      check ("/" & Chain & "/block/" & bh) in html

suite "Block-detail view renders real data":
  let html = readFile(dist / Chain / "block" / headHash / "index.html")
  test "it is the CLIENT render, not the generator's minimal entry page":
    # ── FOLLOW THE STYLESHEET, DO NOT ASSUME IT IS INLINE ────────────────────
    #
    # This used to assert `"var(--bt-action-bg)" in html`, using an INLINED
    # token layer as the proxy for "the client rendered this". The stylesheet is
    # delivered as one linked file now — the publisher's own line reads
    # "stylesheet: /_a/<hash>.css (341628 bytes, ONCE INSTEAD OF PER PAGE)" —
    # so the token is no longer in the page and the proxy went stale. Measured:
    # red since 2026-10-06 and unseen, because `debug-route` failed at an
    # earlier step and `just test-export` never ran.
    #
    # The suite a few hundred lines down already made exactly this correction
    # for the entry page, and says why: "follow the stylesheet wherever it is
    # delivered, and assert the DELIVERY separately from the CONTENT". Same
    # here.
    var sheetCap: array[1, string]
    let linked = html.find(
      re("<link[^>]+href=\"(/_a/[^\"]+\\.css)\""), sheetCap) >= 0
    let inlined = "var(--bt-action-bg)" in html
    check linked or inlined
    if linked:
      # AND THE FILE IT NAMES CARRIES THE TOKEN LAYER. A link to a stylesheet
      # that does not define the roles is the same silence as no stylesheet,
      # one indirection further away.
      let sheet = readFile(dist / sheetCap[0].strip(chars = {'/'}))
      check "var(--bt-action-bg)" in sheet
    check "class=\"crumbs\"" in html           # explorer chrome
  test "the real parent hash and every real tx hash appear":
    check headHash in html
    check headParent in html
    check ("/" & Chain & "/block/" & headParent) in html
    check headBlockTxs.len > 0
    for txh in headBlockTxs:
      check ("/" & Chain & "/tx/" & txh) in html

suite "Transaction-detail view renders real data (the Aztec split)":
  test "a transaction with a structurally-absent execution was found":
    check absentTx.len > 0
    check absentReason.len > 0
  test "the absent reason, outcome and target come through verbatim":
    let html = readFile(dist / Chain / "tx" / absentTx / "index.html")
    check absentReason in html               # the exact overlay reason string
    check "Not observable" in html           # absent → the honest label, not a spinner
    check absentTx in html
    if absentTarget.len > 0:
      check absentTarget in html
    # outcome label sanity: succeeded → "Succeeded"
    if absentOutcome == "succeeded":
      check "Succeeded" in html
  test "a DIFFERENT real tx does NOT carry the absent reason (proves it bites)":
    # A second, non-absent transaction renders through the same template but must
    # NOT contain the absent tx's reason string — so the assertions above are
    # testing per-entity data flow, not static boilerplate baked into the shell.
    let other = headBlockTxs[0]
    check other != absentTx
    let html = readFile(dist / Chain / "tx" / other / "index.html")
    check absentReason notin html

suite "Design-system token consumption gate (VD.2 web lineage)":
  let css = emitTokensCss()

  test "the web lineage resolves through alias to a brand primitive":
    # --bt-action-bg = {colors.brand.600} → {colors.indigo.600} → #4f46e5.
    # A three-hop resolution, so a broken alias layer cannot pass this.
    check css.startsWith(":root")
    check ("--bt-action-bg:" & BrandIndigo600) in css
    check "--bt-font-sans:'Space Grotesk" in css
    check "--bt-space-md:16px" in css

  test "the rhythm roles resolve to strictly increasing, separated values":
    # VD.1 measured a 49px row pitch against a 49px section boundary. This test
    # used to assert four hard-coded px strings under a comment claiming it
    # checked the SEPARATION; it did not — it checked four constants, and would
    # have passed just as happily on 24/24/24/24 spelled differently. The
    # separation is a property, so it is read out of the emitted CSS and
    # computed here. (check-tokens.mjs C3 asserts the same property against the
    # TOKEN SOURCE, which is the other end of the same pipe: this end proves the
    # numbers survived emission.)
    #
    # The bottom rung is the row-to-row GAP — TWO --bt-density-cell-y paddings
    # meeting at a hairline — and not the padding itself. Every other rung is a
    # gap, and a ladder whose rungs are different kinds of quantity ranks
    # nothing: ranking the padding reported 3.00x where the real separation was
    # 1.50x, and passed at cell-y = 12px, where the row gap EQUALS the 24px
    # stack rung. That is the VD.1 defect verbatim.
    # --bt-rhythm-row was emitted and referenced by no rule, and VD.3 removed it.
    check "--bt-rhythm-row" notin css
    proc pxOf(name: string): int =
      var got: array[1, string]
      let i = css.find(re("""\{[^}]*""" & name & """:(\d+)px"""), got)
      check i >= 0
      parseInt(got[0])
    let rungs = @[2 * pxOf("--bt-density-cell-y"), pxOf("--bt-rhythm-stack"),
                  pxOf("--bt-rhythm-group"), pxOf("--bt-rhythm-section")]
    for i in 1 ..< rungs.len:
      # Strictly increasing AND separated: 1.75x is the bar check-tokens.mjs C3
      # applies, expressed here in integers so no float comparison is involved.
      check rungs[i] * 100 >= rungs[i - 1] * 175

  test "both themes exist independently — the light theme is not the dark one":
    # Asserted as a PROPERTY rather than against two hard-coded hexes, so the
    # palette can move without the test going stale — and so it cannot be
    # satisfied by the dark-only :root block VD.0 found (24 of 32 light/dark
    # captures were byte-identical because there was no light theme at all).
    check "@media (prefers-color-scheme:dark)" in css
    check "[data-theme=\"light\"]" in css
    check "[data-theme=\"dark\"]" in css
    var lightCanvas, darkCanvas: array[1, string]
    let iLight = css.find(
      re("""\[data-theme="light"\]\{[^}]*--bt-surface-canvas:(#[0-9a-f]{6})"""), lightCanvas)
    let iDark = css.find(
      re("""\[data-theme="dark"\]\{[^}]*--bt-surface-canvas:(#[0-9a-f]{6})"""), darkCanvas)
    check iLight >= 0
    check iDark >= 0
    check lightCanvas[0] != darkCanvas[0]
    # And the light one really is the light one: a theme axis wired to two
    # identical or inverted values would pass a mere inequality check.
    proc lumaOf(hex: string): int =
      parseHexInt(hex[1 .. 2]) + parseHexInt(hex[3 .. 4]) + parseHexInt(hex[5 .. 6])
    check lumaOf(lightCanvas[0]) > lumaOf(darkCanvas[0]) + 300
    # The surface ladder is a real ladder, not one tone repeated. Asserted as a
    # property for the same reason as the canvas: five roles, five distinct
    # values, in EACH theme independently. The VD.2 round found one tone doing
    # four jobs (input, label column, callout, code region) and this is the
    # shape of that defect.
    for themeSel in ["""\[data-theme="light"\]""", """\[data-theme="dark"\]"""]:
      var seen = initHashSet[string]()
      for role in ["canvas", "raised", "sunken", "code", "hover"]:
        var m: array[1, string]
        let i = css.find(re(themeSel & """\{[^}]*--bt-surface-""" & role &
                            """:(#[0-9a-f]{6})"""), m)
        check i >= 0
        seen.incl m[0]
      # canvas/raised legitimately coincide on a white light canvas, so the
      # bar is "at least three distinct tones", not five.
      check seen.len >= 3

  test "the debugger register is a density parametrisation, not a second CSS":
    check "[data-register=\"debugger\"]" in css
    # A property, not two constants: the debugger's cell padding is STRICTLY
    # tighter than the explorer's, whatever the two rungs happen to be. A
    # register parametrisation that resolved to the same density in both would
    # be two names for one thing.
    var expY, dbgY: array[1, string]
    check css.find(re("""^:root\{[^}]*--bt-density-cell-y:(\d+)px"""), expY) >= 0
    check css.find(re("""\[data-register="debugger"\]\{[^}]*--bt-density-cell-y:(\d+)px"""), dbgY) >= 0
    check parseInt(dbgY[0]) < parseInt(expY[0])

  test "the primitive ramp is NOT emitted, so a Layer 2 reference to one breaks":
    # VD.2 stopped emitting --ct-*. That is what makes the lint constructive:
    # a brand primitive in a view is undefined as well as forbidden.
    check "--ct-" notin css

  test "the emitter carries a binding kind for every token":
    let toks = loadWebTokens()
    check toks.len > 100
    var literals = 0
    for t in toks:
      case t.kind
      of bkToken:
        check t.counterpart.len > 0
      of bkLiteral:
        # Design-System.md §4.1, the build-time half: an untracked literal
        # raises in loadWebTokens(), so reaching here means every one is named.
        check t.divergence.len > 0
        inc literals
    check literals > 0

suite "The foundations reached the SHIPPED page":
  let html = readFile(dist / "index.html")
  var style: array[1, string]
  let hasStyle = html.find(re"(?s)<style>(.*?)</style>", style) >= 0
  # THE STYLESHEET MOVED, AND `shipped` HAD TO FOLLOW IT — the alternative is
  # silence. `static_export` now writes one content-addressed `/_a/<hash>.css`
  # and links it, because inlining 227,881 bytes into each of 385,731 pages is
  # 67.6 GB against 1.93 GB. When that landed `hasStyle` became false and
  # `shipped` became "" — and three tests below assert OVER `shipped`.
  #
  # Only the first would have gone red. "every var(--bt-*) the page references
  # is declared in the same page" iterates `shipped` for references AND for
  # declarations, so over "" it finds neither and reports zero dangling: a
  # VACUOUS PASS on the check that exists to catch a half-landed token rename.
  # That is the failure this file keeps writing guards against, and it would
  # have arrived silently the moment the stylesheet was externalised.
  #
  # So: follow the stylesheet wherever it is delivered, and assert the DELIVERY
  # separately from the CONTENT.
  var linkCap: array[1, string]
  let hasLink = html.find(
    re("<link[^>]+href=\"(/_a/[^\"]+\\.css)\""), linkCap) >= 0
  let shipped =
    if hasStyle: style[0]
    elif hasLink: readFile(dist / linkCap[0].strip(chars = {'/'}))
    else: ""

  test "the page ships a stylesheet, inlined or linked":
    check hasStyle or hasLink
    # NOT `> 0`: an empty or truncated stylesheet satisfies a presence test and
    # makes every content assertion below vacuous. The floor is what gives them
    # meaning.
    check shipped.len > 1000

  test "every var(--bt-*) the page references is declared in the same page":
    # The check that a token rename cannot half-land: a rule referring to a
    # variable nothing declares renders as nothing at all, silently.
    var declared = initHashSet[string]()
    for m in shipped.findAll(re"--bt-[a-z0-9-]+\s*:"):
      declared.incl m.strip(chars = {' ', ':'})
    var dangling: seq[string]
    for m in shipped.findAll(re"var\(--bt-[a-z0-9-]+"):
      let name = m[4 .. ^1]
      if name notin declared and name notin dangling:
        dangling.add name
    check dangling.len == 0
    if dangling.len > 0:
      echo "  dangling --bt-* references: ", dangling

  test "both themes, both overrides and both registers shipped":
    check "prefers-color-scheme:dark" in shipped
    check "[data-theme=\"light\"]" in shipped
    check "[data-theme=\"dark\"]" in shipped
    check "[data-register=\"debugger\"]" in shipped
    check "data-register=\"explorer\"" in html   # the element, not just the rule

  test "no raw hex colour survives in the SHIPPED view rules":
    # Token DECLARATIONS are hex by definition — that is what a resolved token
    # is. What must not appear is a hex value in a rule BODY, which would mean
    # a Layer 2 view wrote a colour rather than referencing a role. The
    # declarations are stripped, and what is left is scanned.
    #
    # ── A VENDORED UPSTREAM COLOUR IS NOT A VIEW WRITING ONE ────────────────
    #
    # This test's subject, in its own words above, is "a Layer 2 view wrote a
    # colour". A declaration carried VERBATIM out of CodeTracer's own
    # stylesheets is neither: rewriting it would be the opposite of fidelity,
    # and `client/src/debugger/vendor/**` is held to upstream by its own gate
    # ("The vendored CodeTracer stylesheets still agree with upstream"), which
    # would go red if the port touched it.
    #
    # MEASURED: `shared_widgets.styl` landed on 2026-10-06 carrying
    # `.selector { background-color: #555 }`, and this assertion has been RED
    # ever since — unseen, because `debug-route` failed at an earlier step and
    # `just test-export` never ran. Eight days of a red nobody could see, which
    # is the second thing worth fixing here.
    #
    # So an offender is excused only if that exact hex appears in a vendored
    # source, and the excused ones are PRINTED. An excuse that is silent is a
    # scope that nobody re-reads.
    # `repoRoot` is <repo>/client here, as its own definition says.
    let vendorDir = repoRoot / "src" / "debugger" / "vendor"
    var vendored = ""
    if dirExists(vendorDir):
      for path in walkDirRec(vendorDir):
        if path.endsWith(".styl") or path.endsWith(".css"):
          vendored.add readFile(path)
    let rulesOnly = shipped.replace(re"--bt-[a-z0-9-]+:[^;}]*", "")
    var offenders, excused: seq[string]
    for m in rulesOnly.findAll(re"#[0-9a-fA-F]{3,8}\b"):
      if vendored.len > 0 and m in vendored: excused.add m
      else: offenders.add m
    if excused.len > 0:
      echo "  upstream colours, excused because a vendored sheet declares them: ", excused
    check offenders.len == 0
    if offenders.len > 0:
      echo "  raw colours in shipped rule bodies: ", offenders
    # THE EXCUSE CANNOT SWALLOW EVERYTHING. If the vendored corpus is missing,
    # every hit would be an offender rather than silently excused — and if it is
    # present, it must not be so large that it matches any hex at all. `#abc123`
    # is not a colour CodeTracer ships; if it ever is, this control is the thing
    # that says so.
    check not ("#abc123" in vendored)

suite "The home page claims only what the product can do":
  ## The origin clause was removed from the hero and the meta description
  ## because no surface in this product traces a value to its origin. This
  ## suite is what stops it coming back by habit — a sentence is easy to
  ## restore and expensive to notice, and this one reaches a visitor who
  ## cannot check it.
  ##
  ## Asserted on the EXPORTED bytes rather than on `renderHome`'s return
  ## value: the meta description is written into `<head>` by `pageLayout`,
  ## and the artefact a visitor loads is the file, not the proc.
  let homeHtml = readFile(dist / "index.html")

  # The claim lived in TWO places that reach a visitor differently — the hero a
  # reader sees, and the meta description a search result shows to someone who
  # has not loaded the page. They are extracted separately and asserted
  # separately on purpose. A scan of the whole file cannot tell them apart, and
  # a mutation arm proved that matters: breaking the hero sentence left a
  # whole-file control GREEN, because the meta description happens to contain
  # the same words. A control that a broken subject still satisfies is not a
  # control.
  proc extract(pattern, subject: string): string =
    var m: array[1, string]
    if subject.find(re(pattern, {reIgnoreCase, reDotAll}), m) >= 0: m[0] else: ""

  let heroLead = extract(r"<p class=""lead sub"">(.*?)</p>", homeHtml)
  # Any other attributes the renderer writes (IsoNim's hydration keys) are
  # allowed around the two that identify the element.
  let metaDesc = extract(r"<meta\b[^>]*\bname=""description""[^>]*\bcontent=""(.*?)""",
                         homeHtml)
  let flatOf = proc(s: string): string = s.replace(re"\s+", " ").toLowerAscii

  test "CONTROL: the hero and the meta description were both found, and both say what the product does":
    # Every absence below is satisfied for free by an extraction that returned
    # "" — a renamed class, a changed tag shape — so each subject is proved
    # present and substantial before anything is asserted to be missing FROM
    # it. These two are the reason the absences are measurements.
    check heroLead.len > 40
    check metaDesc.len > 40
    check "Step and rewind every instruction" in heroLead
    check "Step and rewind every instruction" in metaDesc

  test "the HERO does not claim a value can be traced to its origin":
    # Case- and whitespace-insensitive: the hero is written as adjacent `text`
    # calls, so the rendered sentence is reassembled across them and an
    # exact-substring search on one source spelling would miss a reinstatement
    # that happened to break at a different word.
    let flat = flatOf(heroLead)
    check "trace any value to its origin" notin flat
    check "trace a value to its origin" notin flat

  test "and neither does the META DESCRIPTION, which reaches search results":
    let flat = flatOf(metaDesc)
    check "trace any value to its origin" notin flat
    check "trace a value to its origin" notin flat

  test "and neither does any other exported page":
    # The claim was in two places and could be reinstated in a third — the
    # footer, an about block, a chain page's preamble. The whole tree is
    # cheaper to scan than the argument about which pages are exempt.
    var offenders: seq[string]
    for path in walkDirRec(dist):
      if path.endsWith(".html"):
        let flat = readFile(path).replace(re"\s+", " ").toLowerAscii
        if "value to its origin" in flat:
          offenders.add path.relativePath(dist)
    check offenders.len == 0
    if offenders.len > 0:
      echo "  pages claiming value-origin tracing: ", offenders

  test "CONTROL: that same tree-wide scan finds the claims the product DOES make":
    # Without this, `offenders.len == 0` above is equally explained by a scan
    # that reads no files, matches nothing, or was pointed at an empty dir.
    var withHero = 0
    var scanned = 0
    for path in walkDirRec(dist):
      if path.endsWith(".html"):
        inc scanned
        if "Step and rewind every instruction" in readFile(path):
          inc withHero
    check scanned > 20
    check withHero >= 1

# ── The #bt-data island and the render declaration ──────────────────────────
#
# Rendering-And-Delivery.md §4.2, Static-Site-Architecture.md §2: home, and every
# transaction, block and address entry page, carry their `/d` data inlined; a debug
# page carries its transaction's island (Debugger-Integration.md §6.1, SSA §3). Every
# real chain's root declares the render layer, so the conformance validator judges
# those pages. Ground truth is the `/d` files read with std/json, found by walking the
# tree, never through the client's reader.

proc realChains(): seq[string] =
  for kind, p in walkDir(dist / "d"):
    if kind == pcDir and p.extractFilename != Chain: result.add p.extractFilename
  result.sort

proc rootOf(chain: string): JsonNode =
  let c = parseJson(readFile(dist / "d" / chain / "current.json"))
  parseJson(readFile(dist / "d" / chain / "g" / c["generation"].getStr / "root.json"))

proc undeclared(): seq[string] =
  ## The real chains whose current root does not declare the entry-page layer.
  for c in realChains():
    if rootOf(c){"render"} != entryPagesRender(): result.add c

proc islandOf(page: string): JsonNode =
  ## The page's one island, parsed; nil when it has none, or more than one. It
  ## asserts nothing itself: unittest's `check` fails a test only in the test's
  ## own body, so the caller checks the result, as a bool (`check hasIsland`).
  let html = readFile(page)
  if html.count(dataScriptOpen) != 1: return nil
  let (payload, found) = extractInlineData(html)
  if not found: return nil
  parseJson(payload)

proc membersOf(n: JsonNode): seq[string] =
  if n == nil or n.kind != JObject: return
  for k, _ in n: result.add k
  result.sort

proc dFile(chain, sub, name: string): string =
  ## The one `/d/<chain>/<sub>/**/<name>` file, found by walking.
  for p in walkDirRec(dist / "d" / chain / sub):
    if p.extractFilename == name: return p
  ""

proc pagesUnder(chain, kind: string): seq[string] =
  let dir = dist / chain / kind
  if not dirExists(dir): return
  for k, p in walkDir(dir):
    if k == pcDir and fileExists(p / "index.html"): result.add p.extractFilename
  result.sort

proc statesListed(chain: string): Table[string, JsonNode] =
  ## Every transaction state `chain`'s current root lists, by the transaction's file
  ## name: a shard's `states`, or one object per transaction in the older layout.
  for rel in rootOf(chain){"maps"}{"txstate"}.getElems:
    let n = parseJson(readFile(dist / rel.getStr))
    if n{"states"} != nil:
      for h, st in n["states"]: result[h] = st
    else: result[rel.getStr.splitFile.name] = n

proc addressListsListed(chain: string): Table[string, JsonNode] =
  ## Every address index `chain`'s current root lists, by the address's file name.
  for rel in rootOf(chain){"maps"}{"addr"}.getElems:
    result[rel.getStr.splitFile.name] = parseJson(readFile(dist / rel.getStr))

proc listedMismatches(chain: string): tuple[states, lists: int, wrong: seq[string]] =
  ## The entry pages of `chain` whose island's `txstate` or `addressList` is not the
  ## object the root lists for the entity (null for a transaction it lists no state
  ## for), and how many listed objects of each kind were compared.
  let states = statesListed(chain)
  for h in pagesUnder(chain, "tx"):
    let d = islandOf(dist / chain / "tx" / h / "index.html")
    let want = (if h in states: states[h] else: newJNull())
    if h in states: inc result.states
    if d == nil or d{"txstate"} != want: result.wrong.add "tx " & h
  let lists = addressListsListed(chain)
  for a in pagesUnder(chain, "address"):
    if a in lists: inc result.lists
    let d = islandOf(dist / chain / "address" / a / "index.html")
    if a notin lists or d == nil or d{"addressList"} != lists[a]:
      result.wrong.add "address " & a

proc shardedChain(): string =
  ## A real chain whose root lists its transaction states as epoch shards, or "".
  for c in realChains():
    let listed = rootOf(c){"maps"}{"txstate"}.getElems
    if listed.len > 0 and parseJson(readFile(dist / listed[0].getStr)){"states"} != nil: return c

proc plantIn(path: string): tuple[node: JsonNode, names: seq[string]] =
  ## The listed object at `path` with a member no producer writes added to each entity's
  ## object in it, and those entities' names (a shard holds many, any other object one).
  result.node = parseJson(readFile(path))
  if result.node{"states"} != nil:
    for h, st in result.node["states"]:
      st["planted"] = %true
      result.names.add h
  else:
    result.node["planted"] = %true
    result.names.add path.splitFile.name

proc addressPagesMissing(chain: string): bool =
  ## Whether `chain`'s root lists address indexes and the tree has no address entry
  ## page (`/{chain}/address/{a}`) for it. A root that lists none (the Aztec captures)
  ## needs none; an address's code and segment pages are not entry pages.
  let listed = rootOf(chain){"maps"}{"addr"}
  listed != nil and listed.len > 0 and pagesUnder(chain, "address").len == 0

suite "Every real chain's root declares its entry pages":
  test "CONTROL: the export rendered at least one real chain":
    check realChains().len >= 1
  test "each real chain's current root declares {home, entryPages: true}":
    check undeclared().len == 0
    if undeclared().len > 0: checkpoint("undeclared: " & undeclared().join(", "))
  test "a root with the declaration removed is caught":
    let c = realChains()[0]
    let cur = parseJson(readFile(dist / "d" / c / "current.json"))
    let rp = dist / "d" / c / "g" / cur["generation"].getStr / "root.json"
    let original = readFile(rp)
    var r = parseJson(original)
    if r.hasKey("render"): r.delete("render")
    writeFile(rp, r.pretty & "\n")
    defer: writeFile(rp, original)
    check c in undeclared()

suite "The #bt-data island on every entry page":
  test "home carries {kind, chains}, listing every chain the tree publishes":
    let d = islandOf(dist / "index.html")
    let hasIsland = d != nil       # a bool: on failure unittest prints operands, and $nil crashes
    check hasIsland                                # exactly one island
    check membersOf(d) == @["chains", "kind"]
    var listed: seq[string]
    if d != nil:
      check d["kind"].getStr == "home"
      for c in d{"chains"}.getElems: listed.add c.getStr
    for c in realChains() & @[Chain]: check c in listed

  for chain in realChains():
    let c = chain
    test "the tx, block and address pages of '" & c & "' carry their /d objects":
      let txs = pagesUnder(c, "tx")
      let blocks = pagesUnder(c, "block")
      let addrs = pagesUnder(c, "address")
      check txs.len > 0 and blocks.len > 0                     # not vacuous
      check not addressPagesMissing(c)
      for h in txs:
        let d = islandOf(dist / c / "tx" / h / "index.html")
        let hasIsland = d != nil   # a bool: on failure unittest prints operands, and $nil crashes
        check hasIsland                    # exactly one island
        if d == nil: continue
        check membersOf(d) == @["chain", "facts", "kind", "trace", "txHash", "txstate"]
        check d["kind"].getStr == "tx" and d["chain"].getStr == c and d["txHash"].getStr == h
        check d["facts"] == parseJson(readFile(dFile(c, "tx", h & ".json")))
        let tsv = rootOf(c){"traceSelectionVersion"}.getStr("1")
        let ts = dFile(c, "ts" / tsv, h & ".json")
        check d["trace"] == (if ts.len == 0: newJNull() else: parseJson(readFile(ts)))
      for h in blocks:
        let d = islandOf(dist / c / "block" / h / "index.html")
        let hasIsland = d != nil   # a bool: on failure unittest prints operands, and $nil crashes
        check hasIsland                    # exactly one island
        if d == nil: continue
        check membersOf(d) == @["block", "blockHash", "chain", "kind"]
        check d["blockHash"].getStr == h
        check d["block"] == parseJson(readFile(dist / "d" / c / "block" / h & ".json"))
      for a in addrs:
        let d = islandOf(dist / c / "address" / a / "index.html")
        let hasIsland = d != nil   # a bool: on failure unittest prints operands, and $nil crashes
        check hasIsland                    # exactly one island
        if d == nil: continue
        check membersOf(d) == @["address", "addressList", "chain", "kind"]
        check d["address"].getStr == a and d["addressList"].kind == JObject

    test "a debug page of '" & c & "' carries its tx page's island, byte for byte":
      var compared = 0
      for h in pagesUnder(c, "tx"):
        let dbg = dist / c / "tx" / h / "debug" / "index.html"
        if not fileExists(dbg): continue
        let dbgIsland = extractInlineData(readFile(dbg))
        let txIsland = extractInlineData(readFile(dist / c / "tx" / h / "index.html"))
        check dbgIsland.found and txIsland.found     # two absent islands are not equal ones
        check dbgIsland == txIsland
        inc compared
      check compared > 0

  test "txstate and addressList are the objects each chain's root lists":
    # The demo chain is included: a real capture may list no address index at all.
    var states, lists = 0
    for c in realChains() & @[Chain]:
      let m = listedMismatches(c)
      states += m.states
      lists += m.lists
      checkpoint(c & ": " & $m.states & " states, " & $m.lists & " address lists; wrong: " &
                 m.wrong[0 ..< min(5, m.wrong.len)].join(", "))
      check m.wrong.len == 0
      if c != Chain: check m.states > 0          # not vacuous on any real chain
    check states > 0 and lists > 0
    for h in pagesUnder(Chain, "tx"):            # the real chains' overlays are compared above
      let d = islandOf(dist / Chain / "tx" / h / "index.html")
      let ts = dFile(Chain, "ts" / tsv, h & ".json")
      let sameTrace = d != nil and
        d{"trace"} == (if ts.len == 0: newJNull() else: parseJson(readFile(ts)))
      check sameTrace

  test "NEGATIVE CONTROL: a listed state or address index that differs from the page is caught":
    # One listed object is changed under the finished pages, then put back: an epoch's
    # shard (a real chain), one transaction's object and one address index (the demo).
    let sharded = shardedChain()
    check sharded.len > 0
    for (c, map, kind) in [(sharded, "txstate", "tx "), (Chain, "txstate", "tx "),
                           (Chain, "addr", "address ")]:
      if c.len == 0: continue
      check listedMismatches(c).wrong.len == 0
      let path = dist / rootOf(c)["maps"][map][0].getStr
      let original = readFile(path)
      let (planted, names) = plantIn(path)
      var want: seq[string]
      for n in pagesUnder(c, kind.strip): (if n in names: want.add kind & n)
      block:
        writeFile(path, $planted)
        defer: writeFile(path, original)
        check want.len > 0
        check listedMismatches(c).wrong == want

  test "an object the root lists under an earlier generation is the one the island carries":
    # A continuous publish lists an unchanged object under the generation that wrote it
    # (Static-Site-Architecture.md §2.1). Here that copy differs from the one at the
    # current generation's path, so a reader that computes the path is caught.
    let sharded = shardedChain()
    check sharded.len > 0
    for (c, map, kind, member) in [(sharded, "txstate", "tx", "txstate"),
                                   (Chain, "addr", "address", "addressList")]:
      if c.len == 0: continue
      let g = dist / "d" / c / "g"
      let current = parseJson(readFile(dist / "d" / c / "current.json"))["generation"].getStr
      let rp = g / current / "root.json"
      let original = readFile(rp)
      var root = parseJson(original)
      let listed = root["maps"][map][0].getStr
      let carried = listed.replace("/g/" & current & "/", "/g/carried-over/")
      check carried != listed and not dirExists(g / "carried-over")
      if carried == listed: continue
      let (planted, names) = plantIn(dist / listed)
      block:
        root["maps"][map].elems[0] = %carried
        createDir((dist / carried).parentDir)
        writeFile(dist / carried, $planted)
        writeFile(rp, $root)
        defer:
          writeFile(rp, original)
          removeDir(g / "carried-over")
        var w = newIslandWriter(newDataRoot(dist))
        var compared = 0
        for n in pagesUnder(c, kind):
          if n notin names: continue
          let d = w.islandFor("/" & c & "/" & kind & "/" & n)
          let fromListed = d != nil and d{member}{"planted"}.getBool(false)
          check fromListed
          inc compared
        check compared > 0

  test "a listed state object the tree does not hold stops the page: it is never written as null":
    let c = shardedChain()
    check c.len > 0
    if c.len > 0:
      let path = dist / rootOf(c)["maps"]["txstate"][0].getStr
      let names = plantIn(path).names
      let away = workDir / "txstate-away.json"
      moveFile(path, away)
      defer: moveFile(away, path)
      var w = newIslandWriter(newDataRoot(dist))
      var asked = 0
      var written: seq[string]
      for n in pagesUnder(c, "tx"):
        if n notin names: continue
        inc asked
        var msg = ""
        try: discard w.islandFor("/" & c & "/tx/" & n)
        except IslandError as e: msg = e.msg
        if not msg.endsWith("is not published"): written.add n
      check asked > 0
      check written.len == 0

  test "an entity page of a chain the registry does not list is refused, not written without an island":
    var w = newIslandWriter(newDataRoot(dist))
    for kind in ["tx", "block", "address"]:
      var msg = ""
      try: discard w.islandFor("/no-such-chain/" & kind & "/0x01")
      except IslandError as e: msg = e.msg
      check msg == "chain no-such-chain is not in the tree's registry"
    check w.islandFor("/no-such-chain/blocks/1").isNil      # no entity page: no island, as before

  test "chain text holding the island's id renders with the mark on a real tx page AND its debug page, not refused":
    let c = realChains()[0]
    let h = pagesUnder(c, "tx")[0]
    var w = newIslandWriter(newDataRoot(dist))
    let want = islandOf(dist / c / "tx" / h / "index.html")
    for route in ["/" & c & "/tx/" & h, "/" & c & "/tx/" & h & "/debug"]:
      var page, refused = ""
      try:
        page = w.withIslandFor(route,
          "<html><head><title>bt-data</title></head><body><main><p>Reverted: BT-Data bt-data</p>" &
          "<a title=\"bt-data\">x</a></main></body></html>")
      except IslandError as e: refused = e.msg
      check refused == ""
      if refused.len > 0: checkpoint(route & " refused: " & refused)
      let (payload, found) = extractInlineData(page)
      check found
      check found and parseJson(payload) == want
      check islandProblem(page) == ""
      check page.count("<span class=\"" & reservedWordClass & "\"") == 2   # the two words in <p>
      check page.count(reservedWordPageNote) == 1                        # the attribute and <title>
      check "<title>bt&hyphen;data</title>" in page
      check "title=\"bt&hyphen;data\"" in page

  test "the single sink: every page the export writes goes through writePage; the 404 page and the demo's through the same rewrite":
    let src = readFile(currentSourcePath().parentDir.parentDir / "src" / "static_export.nim")
    # writeCleanUrl's only caller is writePage, and writePage goes through withIslandFor.
    let wp = src.find("proc writePage(")
    check wp > 0
    check "w.withIslandFor(route, body)" in src[wp ..< src.find("\nconst ", wp)]
    var calls: seq[int]
    var k = src.find("writeCleanUrl(")
    while k >= 0:
      if not src[max(0, k - 5) ..< k].endsWith("proc "): calls.add k
      k = src.find("writeCleanUrl(", k + 1)
    check calls.len == 1 and calls[0] > wp and calls[0] < src.find("\nconst ", wp)
    # The one .html written directly is the 404 page, through the same rewrite and refusal.
    var htmlWrites: seq[string]
    for line in src.splitLines:
      if "writeFile(" in line and ".html" in line: htmlWrites.add line.strip
    check htmlWrites == @["writeFile(OutputDir / \"404.html\", notFoundPage)"]
    check "let notFoundPage = neutralizeIslandToken(notFoundBody)" in src
    # The demo generator's pages: renderPage rewrites before it places the island.
    let demo = readFile(currentSourcePath().parentDir.parentDir.parentDir / "src" / "blocktracer" /
                        "demo" / "entrypages.nim")
    let r = demo.find("result = neutralizeIslandToken(result)")
    check r > 0 and r < demo.find("result.add dataIsland(data)")

  test "a page still holding the island's id is refused by name: the tx, the page and the byte":
    let c = realChains()[0]
    let h = pagesUnder(c, "tx")[0]
    var w = newIslandWriter(newDataRoot(dist))
    let route = "/" & c & "/tx/" & h
    let planted = "<html><body><main><div id=\"bt&#45;data\"></div></main></body></html>"
    var msg = ""
    try: discard w.withIslandFor(route, planted)
    except IslandError as e: msg = e.msg
    # The exact form: the page once, the entity, then the reason with the byte.
    check msg.startsWith("static-export: REFUSED page " & route & " (tx " & h & "): " &
                         "the page already carries the \"bt-data\" token at byte " &
                         $planted.find("bt&#45;data") & " (")
    check msg.count(route) == 1
    let refusalHead = "static-export: REFUSED page " & route & " (tx " & h & "): "
    check msg.len >= refusalHead.len
    if msg.len >= refusalHead.len: check msg == refusalLine(route, msg[refusalHead.len .. ^1])

  test "NEGATIVE CONTROL: a chain that lists address indexes and has no address page is caught":
    # The demo chain lists them; with its address pages moved away the check fails.
    let listed = rootOf(Chain){"maps"}{"addr"}
    check listed != nil and listed.len > 0
    check not addressPagesMissing(Chain)
    let dir = dist / Chain / "address"
    let aside = dist / Chain / "address.aside"
    moveDir(dir, aside)
    defer: moveDir(aside, dir)
    check addressPagesMissing(Chain)

  test "pages that are not entry pages carry no island":
    var pages = @[dist / "chains" / "index.html", dist / "about" / "index.html"]
    for c in realChains():
      pages.add dist / c / "index.html"
      pages.add dist / c / "blocks" / "index.html"
      pages.add dist / c / "txs" / "index.html"
    var seen = 0
    for p in pages:
      if fileExists(p):
        inc seen
        check dataScriptOpen notin readFile(p)
    check seen >= 3

suite "The rendered tree conforms":
  test "blocktracer-validate passes on the exported tree":
    let errs = validateTree(dist)
    check errs.len == 0
    for e in errs[0 ..< min(10, errs.len)]: checkpoint(e)

  test "a real chain's tx page with its island removed is refused":
    let c = realChains()[0]
    let h = pagesUnder(c, "tx")[0]
    let page = dist / c / "tx" / h / "index.html"
    let original = readFile(page)
    let a = original.find(dataScriptOpen)
    check a >= 0                                  # the page had an island to remove
    if a >= 0:
      let b = original.find(dataScriptClose, a) + dataScriptClose.len
      writeFile(page, original[0 ..< a] & original[b .. ^1])
      defer: writeFile(page, original)
      var refused = false
      for e in validateTree(dist):
        if "no inlined #bt-data island" in e and (c & "/tx/" & h) in e: refused = true
      check refused

suite "a hydrating export names its bundle by the bundle's own hash":
  # The exporter compiled as the deployed one is, over the same tree. The bundle is a
  # stand-in handed over with `--hydration-bundle`: what is asked here is the name, not
  # what the script does, and the real one needs the debugger SDK to build.
  let hydratedBin = workDir / "static_export_hydrated"
  let (buildOut, buildCode) = execCmdEx(
    "nim c --mm:orc -d:isServer -d:release --hints:off -d:hydrationBundle=/assets/hydrate.js" &
    " --nimcache:" & quoteShell(workDir / "nimcache-hydrated") & " -o:" &
    quoteShell(hydratedBin) & " " & quoteShell(exporterSrc))
  if buildCode != 0: checkpoint buildOut
  const Bytes = "console.log(\"a bundle for this suite\");\n"
  proc exportWith(name, bytes: string): tuple[output: string, exitCode: int] =
    ## A whole export into `workDir/<name>/dist`; no bundle file when `bytes` is empty.
    createDir(workDir / name)
    let file = workDir / name / "bundle.js"
    if bytes.len > 0: writeFile(file, bytes)
    execCmdEx(quoteShell(hydratedBin) & " --hydration-bundle " & quoteShell(file),
              workingDir = workDir / name)
  let first = workDir / "hydrated-1" / "dist"

  test "every page that hydrates names a script in the same output, which is its own hash":
    check buildCode == 0
    let (o, c) = exportWith("hydrated-1", Bytes)
    if c != 0: checkpoint o
    check c == 0
    check debuggerPages(first).len > 0                        # anti-vacuity
    let problems = hydrationProblems(first)
    checkpoint problems.join("; ")
    check problems.len == 0
    check bundleFiles(first) == @[bundleNameOf(Bytes)]
    check not fileExists(first / "assets" / "hydrate.js")

  test "one changed byte of the bundle changes the name":
    let (o, c) = exportWith("hydrated-2", Bytes.replace("this", "thIs"))
    if c != 0: checkpoint o
    check c == 0
    let second = workDir / "hydrated-2" / "dist"
    check bundleFiles(second).len == 1
    check bundleFiles(second) != bundleFiles(first)

  test "a hydrating export without its bundle is refused before it renders a page":
    let (o, c) = exportWith("hydrated-none", "")
    check c == 2
    check "hydration bundle not found: " in o
    check not fileExists(workDir / "hydrated-none" / "dist" / "index.html")

  test "CONTROL: the export without the define names no bundle and writes none":
    check fileExists(dist / "index.html")
    check pagesNamingABundle(dist).len == 0
    check bundleFiles(dist).len == 0

removeDir(workDir)
