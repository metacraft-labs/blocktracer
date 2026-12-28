## Chain text cannot be mistaken for page data on a debug page: a source path, a
## call frame's module and a variable name that hold the island's id, rendered by
## the real panes and written the way the export writes a page.
##
##   nim c -r client/tests/test_reserved_word_panes.nim
import std/[unittest, json, strutils]
import blocktracer/contract/entrypage
import ../src/debugger/session_view
import ../src/debugger/source_document
import ../src/debugger/deeplink_landing
import ../src/components/debugger as dbgc
import ../src/pages/debug as debugPg

proc oldSlug(path: string): string =
  ## The fold as it stood before the reserved word was kept out of slugs.
  for c in path:
    if c in {'a'..'z', 'A'..'Z', '0'..'9'}: result.add c else: result.add '-'

proc copiesOf(html, cls: string): seq[string] =
  ## What hydrate's copy binding (`copyTextOf`) yields for each element of class `cls`:
  ## its text, with each `reserved-word` span read through `restoreReservedWord`.
  proc decoded(t: string): string =
    t.multiReplace(("&hyphen;", "\xE2\x80\x90"), ("&lt;", "<"), ("&gt;", ">"),
                   ("&quot;", "\""), ("&amp;", "&"))
  var i = 0
  while true:
    let k = html.find("class=\"" & cls & "\"", i)
    if k < 0: break
    var j = html.find('>', k) + 1
    var depth = 1
    var text, word = ""
    var inWord = false
    while depth > 0 and j < html.len:
      if html[j] == '<':
        let e = html.find('>', j)
        let tag = html[j .. e]
        if tag.startsWith("</"):
          dec depth
          if inWord:
            text.add restoreReservedWord(decoded(word))
            inWord = false
        else:
          inc depth
          if "reserved-word" in tag:
            inWord = true
            word = ""
        j = e + 1
      else:
        if inWord: word.add html[j] else: text.add html[j]
        inc j
    result.add decoded(text)
    i = j

proc attrValues(html, name: string): seq[string] =
  var i = 0
  while true:
    let k = html.find(name & "=\"", i)
    if k < 0: break
    let s = k + name.len + 2
    let e = html.find('"', s)
    result.add html[s ..< e]
    i = e + 1

proc splitIsland(page: string): tuple[outside, json: string] =
  ## The page with its island cut out, and the island's JSON. The island's own opening
  ## tag carries the island's id by design, so a check of the page's other bytes runs on
  ## `outside`. Both are "" when the page holds no complete island, so a check on them
  ## fails as an assertion instead of slicing out of range.
  let a = page.find(dataScriptOpen)
  if a < 0: return ("", "")
  let s = a + dataScriptOpen.len
  let e = page.find(dataScriptClose, s)
  if e < 0: return ("", "")
  (page[0 ..< a] & page[e + dataScriptClose.len .. ^1], page[s ..< e])

suite "a debug page whose chain text holds the island's id is written and read":
  let paths = ["src/bt-data.nr", "src/bt_data.nr", "lib/main.nr"]
  var docs: seq[SourceDocument]
  for p in paths: docs.add newSourceDocument(p, "noir", "fn main() {}\nlet x = bt-data;\n")
  let source = dbgc.renderSource(EditorPane(availability: srcSourceLevel, activeIndex: 0,
                                            currentLine: 1, documents: docs))
  let frames = dbgc.renderCallTrace(CallTracePane(costLabel: "gas", frames: @[
    CallFrame(depth: 0, fn: "bt-data", module: "bt-data::Token", line: 1, step: 1,
              anchor: lineAnchor("src/bt-data.nr", 1)),
    CallFrame(depth: 1, fn: "transfer", module: "lib", line: 2, step: 2,
              anchor: lineAnchor("lib/main.nr", 2))]))
  let state = dbgc.renderState(StatePane(values: @[
    StateValue(name: "bt-data", typ: "Field", value: "BT-Data 1", origin: "bt-data + 1")]))
  let body = "<html><head><title>debug</title></head><body>" & source & frames & state &
             "</body></html>"
  var page, refused = ""
  try: page = withIsland(body, %*{"kind": "tx"})
  except ValueError as e: refused = e.msg

  test "the page is written, not refused, and its island is read":
    check refused == ""
    if refused.len > 0: checkpoint("refused: " & refused)
    let (_, found) = extractInlineData(page)
    check found
    check islandProblem(page) == ""

  test "each data-path, data-module, data-name and data-anchor decodes to the chain's own text":
    var got: seq[string]
    for name in ["data-path", "data-module", "data-name", "data-anchor"]:
      for v in attrValues(page, name): got.add decodeReservedAttr(v)
    for p in paths: check p in got
    check "bt-data::Token" in got
    check "bt-data" in got
    check lineAnchor("src/bt-data.nr", 1) in got

  test "ids and href fragments never hold the island's id, and agree with the client's anchors":
    # Every id and href outside the island: the island's own tag is id="bt-data".
    let (outside, _) = splitIsland(page)
    check outside.len > 0
    for v in attrValues(outside, "id") & attrValues(outside, "href"):
      check "bt-data" notin v.toLowerAscii
    check ("id=\"" & docAnchor("src/bt-data.nr") & "\"") in outside
    check ("href=\"#" & docAnchor("src/bt-data.nr") & "\"") in outside

  test "two paths that collided before still collide, and no pair that was distinct collides now":
    # pathSlug folds every non-alphanumeric to '-', so these collided already; the
    # change maps the slug of each to ONE slug, as before (no new collision class).
    let a = "src/bt-data.nr"
    let b = "src/bt_data.nr"
    check oldSlug(a) == oldSlug(b)                                # a collision that existed
    check (pathSlug(a) == pathSlug(b)) == (oldSlug(a) == oldSlug(b))
    for x in paths:
      for y in paths:
        check (pathSlug(x) == pathSlug(y)) == (oldSlug(x) == oldSlug(y))

  test "the served page holds no token anywhere, and a copy of a marked value yields the chain's text":
    # Every byte but the island's own opening tag: the page around it, and its JSON.
    let (outside, json) = splitIsland(page)
    check outside.len > 0 and json.len > 0
    check islandTokenAt(outside) < 0
    check islandTokenAt(json) < 0
    check "bt-data" in copiesOf(page, "ctname copyable")
    check "BT-Data 1" in copiesOf(page, "stval copyable")

  test "the WHOLE debug page, its bar and share link included, is written, and the link carries the path":
    for path in ["src/bt-data.nr", "src/debt-database.nr", "src/a%2Dbt-data%.nr"]:
      var doc = newSourceDocument(path, "noir", "fn main() {}\nlet x = 1;\n")
      doc.lines[0].current = true
      let html = debugPg.debugPage(DebugSessionView(chain: "demo", txHash: "0x01",
        hasFrame: true, containerPath: "t/x.ct", traceContentHash: "blake3:" & "ab".repeat(32),
        editor: EditorPane(availability: srcSourceLevel, activeIndex: 0, currentLine: 1,
                           documents: @[doc])))
      check islandTokenAt(html) >= 0                       # the bare page does hold the word
      var written, refused = ""
      try: written = withIsland("<html><head></head><body>" & html & "</body></html>", %*{"kind": "tx"})
      except ValueError as e: refused = e.msg
      check refused == ""
      check islandProblem(written) == ""
      var anchors: seq[string]
      for v in attrValues(written, "href"):
        if v.startsWith("?v="):
          let p = parseDeepLink(v.replace("&amp;", "&").split('#')[0])
          check p.errors.len == 0
          anchors.add p.link.anchor.data
      check anchors == @[path & ":1"]

  test "no name or path stops the page, and the share link gives each path back byte for byte":
    let odd = ["100%.nr", "a%2Db.nr", "bt%2Ddata.nr", "%", "%2", "%2D", "%zz.nr",
               "a\"b'c.nr", "a\nb.nr", "a\r\nb\tc.nr", "a&b=c#d?e.nr", "&quot;&#45;&amp;.nr",
               "bt&#45;data.nr", "bt&hyphen;data.nr", "</script></body>.nr", "<!--.nr", "-->.nr",
               "a b+c\\d.nr", "a:b:7.nr", "\x01\x7F.nr"]
    for text in odd:
      var doc = newSourceDocument(text, "noir", "fn main() {}\nlet x = 1;\n")
      doc.lines[0].current = true
      let html = debugPg.debugPage(DebugSessionView(chain: "demo", txHash: "0x01",
        hasFrame: true, containerPath: "t/x.ct", traceContentHash: "blake3:" & "ab".repeat(32),
        calltrace: CallTracePane(costLabel: "gas", frames: @[
          CallFrame(depth: 0, fn: text, module: text, line: 1, step: 1,
                    anchor: lineAnchor(text, 1))]),
        editor: EditorPane(availability: srcSourceLevel, activeIndex: 0, currentLine: 1,
                           documents: @[doc])))
      checkpoint("text: " & escape(text))
      var written, refused = ""
      try: written = withIsland("<html><head></head><body>" & html & "</body></html>", %*{"kind": "tx"})
      except ValueError as e: refused = e.msg
      check refused == ""
      check islandProblem(written) == ""
      # Nothing here holds the word, so no address is changed in any byte.
      check attrValues(written, "href") == attrValues(html, "href")
      var anchors: seq[string]
      for v in attrValues(written, "href"):
        if v.startsWith("?v="):
          let p = parseDeepLink(v.replace("&amp;", "&").split('#')[0])
          check p.errors.len == 0
          anchors.add p.link.anchor.data
      check anchors == @[text & ":1"]
