## The two hand-written serialisations the static export puts into served
## bytes outside the `ui:` DSL, and the property each must keep.
##
## 1. **The source island** (`debugger/source_island.encodeSourceIsland`). It
##    is served as the contents of a `<script type="application/json">`
##    element, and every string in it — file paths, file text, the pane's
##    reason and notes — comes from a recording or a chain. The property is that
##    the island NEVER contains a raw `<`, whatever those strings are, so
##    `</script` and `<!--` cannot form inside the element; and that it still
##    parses to the values it was built from. It is checked over a real
##    `EditorPane` filled with hostile values from a fixed seed.
##
## 2. **The sitemap** (`sitemap_xml`). Every `<loc>` is XML-escaped, and a route
##    segment outside the identifier alphabet the routes are built from is
##    refused by name rather than written or dropped. The output must parse as
##    XML.
##
## No mocks: both producers are pure functions over values this file builds.

import std/[unittest, json, random, strutils, streams, xmlparser, xmltree]
import ../src/debugger/session_view
import ../src/debugger/source_document
import ../src/debugger/source_island
import ../src/sitemap_xml
import ../../tests/island_hostile_pool

const Seed = 0x5_1A_4D

proc hostilePane(r: var Rand, p: seq[string]): EditorPane =
  ## A pane whose every free-text field is hostile, built through the same
  ## constructor the export uses for its documents.
  result.availability = SourceAvailabilityView.srcSourceLevel
  result.reason = randomString(r, p)
  result.listingCaption = randomString(r, p)
  result.attributionNote = randomString(r, p)
  result.coverageNote = randomString(r, p)
  result.valuesNote = randomString(r, p)
  for _ in 0 .. r.rand(0 .. 2):
    var text = ""
    for _ in 0 .. r.rand(0 .. 4): text.add randomString(r, p) & "\n"
    result.documents.add newSourceDocument(
      "src/" & randomString(r, p) & ".nr", "noir", text)

proc islandInvariantBreaks(island: string): seq[string] =
  ## The island's invariants, each stated by name here rather than only through
  ## the shared `violations`: no raw `<`; no raw U+2028 or U+2029 (each is a line
  ## terminator to an older JavaScript parser and invisible on the page); no
  ## `<!--`; and no `</script` in ANY letter case, since the HTML tokenizer
  ## matches the end tag case-insensitively.
  if '<' in island: result.add "raw <"
  if cps([0x2028]) in island: result.add "raw U+2028"
  if cps([0x2029]) in island: result.add "raw U+2029"
  if "<!--" in island: result.add "contains <!--"
  if "</script" in island.toLowerAscii: result.add "contains </script (any case)"

suite "the source island never carries a raw <":
  test "for hostile path, text and reason fields, over a real EditorPane":
    echo "  source island property seed: ", Seed
    var r = initRand(Seed)
    let p = pool()
    var failures = 0
    for i in 0 ..< 1500:
      let pane = hostilePane(r, p)
      let island = encodeSourceIsland(pane)
      var bad: seq[string]
      bad.add islandInvariantBreaks(island)
      bad.add violations(island)
      try:
        let j = parseJson(island)
        if j["reason"].getStr != pane.reason: bad.add "reason differs"
        if j["coverageNote"].getStr != pane.coverageNote: bad.add "coverageNote differs"
        if j["valuesNote"].getStr != pane.valuesNote: bad.add "valuesNote differs"
        for k, d in pane.documents:
          if j["documents"][k]["path"].getStr != d.path: bad.add "path differs"
          if j["documents"][k]["text"].getStr != documentText(d): bad.add "text differs"
      except CatchableError as e:
        bad.add "does not parse: " & e.msg
      if bad.len > 0:
        inc failures
        if failures <= 5: echo "  iteration ", i, ": ", bad.join("; ")
    check failures == 0

  test "the fixed breakouts, one at a time":
    for payload in ["</script>", "</script><script>alert(1)</script>", "<!--",
                    "<!--<script>", "</SCRIPT >"]:
      var pane: EditorPane
      pane.availability = srcSourceLevel
      pane.reason = payload
      pane.documents = @[newSourceDocument(payload & ".nr", "noir", payload & "\n")]
      let island = encodeSourceIsland(pane)
      check '<' notin island
      check islandInvariantBreaks(island).len == 0
      check violations(island).len == 0
      check parseJson(island)["reason"].getStr == payload

  test "no raw line or paragraph separator, no <!--, no </script in any case":
    let sep = cps([0x2028]) & "x" & cps([0x2029])
    for payload in [sep, "a" & sep & "</ScRiPt>" & sep, "<!--" & sep & "-->",
                    "</SCRIPT", "</script", "</sCrIpT >", "<!--<SCRIPT>"]:
      var pane: EditorPane
      pane.availability = srcSourceLevel
      pane.reason = payload
      pane.coverageNote = payload
      pane.documents = @[newSourceDocument("d/" & payload & ".nr", "noir",
                                           payload & "\n" & payload & "\n")]
      let island = encodeSourceIsland(pane)
      let breaks = islandInvariantBreaks(island)
      check breaks.len == 0
      if breaks.len > 0: echo "  breaks: ", breaks.join("; ")
      let j = parseJson(island)
      check j["reason"].getStr == payload
      check j["documents"][0]["path"].getStr == "d/" & payload & ".nr"

  proc stringFree(n: JsonNode): bool =
    ## Whether `n` holds only booleans, integers, arrays and objects (object keys
    ## aside): no string and no other scalar anywhere in it.
    if n == nil: return false
    case n.kind
    of JBool, JInt: result = true
    of JArray:
      result = true
      for e in n:
        if not stringFree(e): return false
    of JObject:
      result = true
      for _, v in n:
        if not stringFree(v): return false
    else: result = false

  proc randomGate(r: var Rand): LiveFrameGate =
    ## A gate as the server may write one: ungated, or gated with well-formed step
    ## ranges, starting at 0, at small or at large step numbers, some empty and
    ## some adjacent to the one before.
    result.gated = r.rand(0 .. 3) > 0
    if not result.gated: return
    var at = [0, 1, 7, 1 shl 20, int(high(int32)), 1 shl 40][r.rand(0 .. 5)]
    for _ in 0 ..< r.rand(0 .. 6):
      let lo = at + (if r.rand(0 .. 1) == 0: 0 else: r.rand(1 .. 1000))
      let hi = lo + [0, 1, r.rand(2 .. 1000), 1 shl 30][r.rand(0 .. 3)]
      result.shown.add (lo: lo, hi: hi)
      at = hi

  test "the frame gate travels inside the island and round-trips":
    # THE GATE CARRIES NO TEXT. It is booleans and step numbers only, so no
    # chain-controlled string, a class name included, can reach the island
    # through it, and the island's escaping is never asked to cover the gate.
    let fixed = @[LiveFrameGate(), LiveFrameGate(gated: true),
                  LiveFrameGate(gated: true, shown: @[(lo: 0, hi: 0)]),
                  LiveFrameGate(gated: true, shown: @[(lo: 0, hi: 1), (lo: 1, hi: 4)])]
    for g in fixed:
      check stringFree(g.toJson)
    echo "  frame gate property seed: ", Seed
    var r = initRand(Seed)
    let p = pool()
    var failures = 0
    for i in 0 ..< 400:
      let gate = randomGate(r)
      let pane = hostilePane(r, p)
      let island = encodeSourceIsland(pane, gate)
      var bad: seq[string]
      if not stringFree(gate.toJson): bad.add "the gate holds a string"
      bad.add islandInvariantBreaks(island)
      bad.add violations(island)
      try:
        let j = parseJson(island)
        let carried = j{"frameGate"}
        if carried == nil:
          bad.add "the island carries no frameGate"
        else:
          if not stringFree(carried): bad.add "the carried gate holds a string"
          let back = liveFrameGateFromJson(carried)
          if back.toJson != gate.toJson: bad.add "the gate differs: " & $carried
          if back != gate: bad.add "the gate's fields differ"
        if j["reason"].getStr != pane.reason: bad.add "reason differs"
        if j["coverageNote"].getStr != pane.coverageNote: bad.add "coverageNote differs"
        for k, d in pane.documents:
          if j["documents"][k]["path"].getStr != d.path: bad.add "path differs"
          if j["documents"][k]["text"].getStr != documentText(d): bad.add "text differs"
      except CatchableError as e:
        bad.add "does not parse: " & e.msg
      if bad.len > 0:
        inc failures
        if failures <= 5: echo "  iteration ", i, ": ", bad.join("; ")
    check failures == 0

suite "the sitemap: every <loc> is XML-escaped, every route segment is in the alphabet":
  const Domain = "https://blocktracer.org"

  proc locs(xml: string): seq[string] =
    var errors: seq[string]
    let doc = parseXml(newStringStream(xml), "sitemap", errors)
    check errors.len == 0
    for loc in doc.findAll("loc"): result.add loc.innerText

  test "a domain carrying & < > \" ' is escaped and re-parses to itself":
    let domain = "https://h.example/?a=1&b=<2>\"'"
    let xml = urlsetXml(domain, @["/", "/demo/tx/0xab", "/ton/tx/Ab-_c="])
    check "&b=" notin xml
    check "<2>" notin xml
    check "&amp;b=&lt;2&gt;&quot;&apos;" in xml
    check locs(xml) == @[domain & "/", domain & "/demo/tx/0xab",
                         domain & "/ton/tx/Ab-_c="]
    let index = sitemapIndexXml(domain, @["sitemap/site.xml", "sitemap/demo/e0.xml"])
    check locs(index) == @[domain & "/sitemap/site.xml",
                           domain & "/sitemap/demo/e0.xml"]

  test "the alphabet the routes are built from is accepted":
    let routes = @["/", "/chains", "/demo/blocks/from/120", "/demo/tx/0xabc",
                   "/demo/address/0xab/seg/10-20", "/demo/address/0xab/code",
                   "/solana/tx/5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnb",
                   "/ton/tx/Ab-_c=", "/cardano/address/addr1qxy"]
    check locs(urlsetXml(Domain, routes)).len == routes.len

  # Each refusal names the route AND its reason, exactly as `sitemap_xml`
  # words it, so a route refused by a different check — or not by the check
  # this row is about — fails here.
  const OutsideAlphabet = " outside the route alphabet"

  test "a route segment carrying & or < is refused by name":
    for (bad, reason) in [
        ("/demo/tx/a&b", "carries the byte 0x26" & OutsideAlphabet),
        ("/demo/tx/a<b", "carries the byte 0x3C" & OutsideAlphabet),
        ("/demo/tx/a>b", "carries the byte 0x3E" & OutsideAlphabet),
        ("/demo/tx/a\"b", "carries the byte 0x22" & OutsideAlphabet),
        ("/demo/tx/a'b", "carries the byte 0x27" & OutsideAlphabet),
        ("/de mo/tx/ab", "carries the byte 0x20" & OutsideAlphabet),
        ("/demo/tx/a.b", "carries the byte 0x2E" & OutsideAlphabet),
        ("/demo//ab", "has an empty segment"),
        ("demo/tx/ab", "does not start with '/'"),
        ("/demo/tx/ab/", "has an empty segment")]:
      var msg = ""
      try:
        discard urlsetXml(Domain, @["/demo/tx/ok", bad])
      except ValueError as e:
        msg = e.msg
      let want = "route '" & bad & "' " & reason
      if want notin msg: echo "  ", bad, ": expected '", want, "', got '", msg, "'"
      check want in msg

  test "a sitemap file name outside the alphabet is refused by name":
    var msg = ""
    try:
      discard sitemapIndexXml(Domain, @["sitemap/de&mo/e0.xml"])
    except ValueError as e:
      msg = e.msg
    check ("sitemap file '/sitemap/de&mo/e0.xml' carries the byte 0x26" &
           OutsideAlphabet) in msg
