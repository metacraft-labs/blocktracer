## The pre-rendered entry-page contract: the small, shared conventions a conformant
## HTML entry page must follow (Static-Site-Architecture.md §2, §4; Rendering-And-
## Delivery.md §4.2). Kept in `contract/` — not in the demo — so the conformance
## validator depends on it without depending on any producer, exactly as it reads raw
## JSON rather than the demo's types.
##
## What is contractual here is narrow and precise: a page carries its entity data in a
## `<script type="application/json" id="bt-data">` island, written by
## `escapeIsland` so that no `<` reaches the element and a token containing
## `</script>` cannot break out of the tag (§4.2). This module is the one place that
## escaping (producer side) and extraction (validator side) are defined.

import std/[json, strutils, unicode]

const
  siteBase* = "https://blocktracer.org"
    ## Canonical origin used in `<link rel="canonical">` (§4.2 example).
  dataScriptId* = "bt-data"
    ## The id of the inlined-data island (§4.2).
  dataScriptOpen* = "<script type=\"application/json\" id=\"" & dataScriptId & "\">"
  dataScriptClose* = "</script>"

func islandEscapes(cp: int): bool =
  ## Whether `escapeIsland` writes code point `cp` as an escape. The set, by range:
  ## the four ASCII characters `<` `>` `&` `@`; C0, DEL and C1; the bidirectional
  ## formatting characters; the line and paragraph separators; the invisible format
  ## characters; and the tag characters.
  case cp
  of 0x3C, 0x3E, 0x26, 0x40: true           # < > & @
  of 0x00 .. 0x1F, 0x7F .. 0x9F: true       # C0, DEL, C1
  of 0x00AD: true                           # soft hyphen
  of 0x061C: true                           # Arabic letter mark
  of 0x180E: true                           # Mongolian vowel separator
  of 0x200B: true                           # zero width space
  of 0x200E, 0x200F: true                   # left-to-right / right-to-left mark
  of 0x2028, 0x2029: true                   # line / paragraph separator
  of 0x202A .. 0x202E: true                 # bidi embeddings and overrides
  of 0x2060 .. 0x2064: true                 # word joiner, invisible operators
  of 0x2066 .. 0x2069: true                 # bidi isolates
  of 0xFEFF: true                           # zero width no-break space (BOM)
  of 0xE0000 .. 0xE007F: true               # tag characters
  else: false

proc addJsonEscape(result: var string, unit: int) =
  ## JSON's six-character escape for one UTF-16 code unit: a backslash, `u` and
  ## four lowercase hex digits (RFC 8259 §7).
  const digits = "0123456789abcdef"
  result.add '\\'
  result.add 'u'
  for shift in [12, 8, 4, 0]:
    result.add digits[(unit shr shift) and 0xF]

func utf8SequenceAt(s: string, i: int): int =
  ## The length of the well-formed UTF-8 sequence starting at `s[i]`, or 0 when
  ## the bytes there are not one: a stray continuation byte, a truncated
  ## sequence, an overlong form, an encoded surrogate, or a value above U+10FFFF
  ## (Unicode 15, Table 3-7, "Well-Formed UTF-8 Byte Sequences").
  let b0 = ord(s[i])
  template cont(k: int, lo = 0x80, hi = 0xBF): bool =
    i + k < s.len and ord(s[i + k]) >= lo and ord(s[i + k]) <= hi
  if b0 < 0x80: 1
  elif b0 >= 0xC2 and b0 <= 0xDF:
    (if cont(1): 2 else: 0)
  elif b0 == 0xE0:
    (if cont(1, 0xA0) and cont(2): 3 else: 0)
  elif (b0 >= 0xE1 and b0 <= 0xEC) or b0 == 0xEE or b0 == 0xEF:
    (if cont(1) and cont(2): 3 else: 0)
  elif b0 == 0xED:
    (if cont(1, 0x80, 0x9F) and cont(2): 3 else: 0)
  elif b0 == 0xF0:
    (if cont(1, 0x90) and cont(2) and cont(3): 4 else: 0)
  elif b0 >= 0xF1 and b0 <= 0xF3:
    (if cont(1) and cont(2) and cont(3): 4 else: 0)
  elif b0 == 0xF4:
    (if cont(1, 0x80, 0x8F) and cont(2) and cont(3): 4 else: 0)
  else: 0

proc escapeIsland*(json: string): string =
  ## Write already-serialised JSON text (UTF-8) so that it can be served as the
  ## contents of an inline `<script type="application/json">` island (§4.2;
  ## Front-End-Architecture.md §9.4). Every inline JSON island in this repository
  ## is written through this one procedure.
  ##
  ## **The set.** Every occurrence of each of these characters is written as
  ## JSON's six-character escape — a backslash, a lowercase `u` and four
  ## lowercase hex digits:
  ##
  ## * the ASCII characters `<`, `>`, `&` and `@`;
  ## * C0 (U+0000–U+001F), DEL (U+007F) and C1 (U+0080–U+009F);
  ## * the bidirectional formatting characters U+061C, U+200E, U+200F,
  ##   U+202A–U+202E and U+2066–U+2069;
  ## * the line and paragraph separators U+2028 and U+2029;
  ## * the invisible format characters U+200B, U+2060–U+2064, U+FEFF, U+180E and
  ##   U+00AD;
  ## * the tag characters U+E0000–U+E007F. These lie above U+FFFF, so each is
  ##   written as its UTF-16 surrogate pair: two escapes, high surrogate first
  ##   (RFC 8259 §7).
  ##
  ## * the `-` of the island's id, `bt-data`, wherever its seven bytes occur in any
  ##   ASCII case IN THE OUTPUT, so no island's bytes hold that token
  ##   (`hasIslandToken`), whatever escape precedes it. That `-` is inside a string
  ##   literal, where its six-character escape is the same `-`.
  ##
  ## Everything else passes through unchanged, byte for byte.
  ##
  ## **What that guarantees.** No `<` byte appears in the output, so neither
  ## `</script` (the element's only terminator) nor `<!--` can form inside the
  ## island, whatever the strings in it say. The output carries none of the
  ## characters above raw, so the island's bytes read the same in any viewer.
  ## The input must be JSON text with no whitespace between tokens, which is
  ## what `$` on a `JsonNode` writes. In such text these characters can only
  ## occur inside string literals, where a `\uXXXX` escape denotes the same
  ## character; so `parseJson(escapeIsland($v)) == v` for every `JsonNode` `v`
  ## for which `parseJson($v) == v`.
  ## (Tab, line feed and carriage return are JSON whitespace as well as C0
  ## controls: in pretty-printed input they would be escaped between tokens
  ## too, and the result would not parse.)
  ##
  ## Escapes already present in the input — an escaped backslash, an existing
  ## `\uXXXX` — are plain ASCII bytes outside the set and pass through untouched.
  ## Nothing is unescaped.
  ##
  ## **Invalid UTF-8.** A byte that does not start a well-formed UTF-8 sequence
  ## (`utf8SequenceAt`) is copied through unchanged and the walk resumes at the
  ## next byte, so a valid sequence after it is still examined. Such a byte is
  ## 0x80 or above, and a conforming UTF-8 decoder (the WHATWG Encoding
  ## Standard's, which a browser uses for the page) reads it as U+FFFD, never as
  ## a character of the set. In particular an overlong spelling of `<` is not
  ## rewritten into one.
  result = newStringOfCap(json.len + json.len div 8)
  var i = 0
  while i < json.len:
    let n = utf8SequenceAt(json, i)
    if n == 0:
      result.add json[i]
      inc i
      continue
    let cp = int(runeAt(json, i))
    if cp == ord('-') and result.len >= 2 and i + 4 < json.len and
       result[^2] in {'b', 'B'} and result[^1] in {'t', 'T'} and
       cmpIgnoreCase(json[i + 1 .. i + 4], "data") == 0:
      # THE OUTPUT holds no island id, checked on what is WRITTEN, in the same single
      # pass: `bt` here is the output's last two bytes, so an escape whose last hex
      # digit is `b` (for U+008B, U+009B, U+200B, U+202B, or a surrogate of U+E000B), or
      # JSON's own `\b`, followed by `t-data` is caught too. The `data` after the `-`
      # is input copied as it is: no escape starts with a letter.
      result.addJsonEscape(cp)
    elif not islandEscapes(cp):
      result.add json[i ..< i + n]
    elif cp > 0xFFFF:
      let v = cp - 0x10000
      result.addJsonEscape(0xD800 + (v shr 10))
      result.addJsonEscape(0xDC00 + (v and 0x3FF))
    else:
      result.addJsonEscape(cp)
    i += n

proc escapeInline*(s: string): string {.deprecated: "use escapeIsland".} =
  ## The former name of `escapeIsland`, which escaped only `<`, `>` and `&`.
  ## Forwards to `escapeIsland`.
  escapeIsland(s)

proc headAttr(s: string): string =
  for c in s:
    case c
    of '&': result.add "&amp;"
    of '<': result.add "&lt;"
    of '>': result.add "&gt;"
    of '"': result.add "&quot;"
    else: result.add c

proc canonicalLink*(href: string): string =
  ## `<link rel="canonical" href="…">`: the canonical link of an entry page, in the
  ## form Rendering-And-Delivery.md §4.2 shows and the validator reads. Every page
  ## writer emits it through here.
  "<link rel=\"canonical\" href=\"" & headAttr(href) & "\">"

proc robotsMeta*(robots: string): string =
  ## `<meta name="robots" content="…">`: a page's robots policy, in the same form.
  "<meta name=\"robots\" content=\"" & headAttr(robots) & "\">"

proc entryPagesRender*(): JsonNode =
  ## The `render` a generation root declares when the site renders its home and its
  ## per-entity entry pages (`GenerationRoot.render`): the home page's file, and
  ## `entryPages` so the transaction, block and address pages are judged too.
  %*{"home": "index.html", "entryPages": true}

proc renderLayerFlag*(flag: string, isDelta: bool): JsonNode =
  ## The `IngestConfig.renderLayer` for `blocktracer-chain-ingest --render-layer`:
  ## `entry-pages` declares `entryPagesRender()`, `none` a JSON null. Unset, a delta
  ## asks nothing (nil) and so inherits its base's declaration, and a full generation
  ## declares none: the command publishes data, and only a site build that renders
  ## the entry pages declares them (the static export asks for the layer itself).
  case flag
  of "entry-pages": entryPagesRender()
  of "none": newJNull()
  else: (if isDelta: nil else: newJNull())

proc dataIsland*(data: JsonNode): string =
  ## THE ISLAND, as one string: the opening tag, `data` as compact JSON escaped by
  ## `escapeIsland`, and the closing tag. The ONE writer every producer of an entry
  ## page calls (the demo generator's pages and the client's static export), so every
  ## island on the site is escaped by one rule (Threat-Model.md §8.8a, item 2).
  dataScriptOpen & escapeIsland($data) & dataScriptClose

proc islandTokenAt*(s: string): int =
  ## The byte offset in `s` where the island's id, `bt-data`, begins as a token, or -1:
  ## searched in any ASCII case, with every numeric character reference (`&#…` or
  ## `&#x…`, with or without its `;`) decoded first.
  var text = newStringOfCap(s.len)
  var at = newSeqOfCap[int](s.len)     # the offset in `s` of each byte of `text`
  var i = 0
  while i < s.len:
    if s[i] == '&' and i + 1 < s.len and s[i + 1] == '#':
      var j = i + 2
      let hex = j < s.len and s[j] in {'x', 'X'}
      if hex: inc j
      let first = j
      var cp = 0
      while j < s.len and (if hex: s[j] in HexDigits else: s[j] in Digits):
        cp = min(cp * (if hex: 16 else: 10) +
                 (if hex: parseHexInt($s[j]) else: ord(s[j]) - ord('0')), 0x110000)
        inc j
      if j > first:
        if j < s.len and s[j] == ';': inc j
        if cp == 0 or cp > 0x10FFFF or cp in 0xD800 .. 0xDFFF: cp = 0xFFFD
        for b in $Rune(cp):
          text.add b
          at.add i
        i = j
        continue
    text.add s[i]
    at.add i
    inc i
  let k = text.toLowerAscii.find(dataScriptId)
  if k < 0: -1 else: at[k]

proc hasIslandToken(s: string): bool =
  ## Whether `s` holds the island's id as a token (`islandTokenAt`).
  islandTokenAt(s) >= 0

proc tokenPlace(s: string, at: int): string =
  ## Where a token is: its byte offset and the bytes around it.
  "at byte " & $at & " (" & escape(s[max(0, at - 40) ..< min(s.len, at + 40)]) & ")"

type IslandSpan = object
  count: int                    ## openings written in the writer's exact form
  contentStart, contentEnd: int ## the JSON, when `count` is 1 and the island is closed
  open, closeEnd: int           ## the whole element; `closeEnd` is -1 when not closed

proc islandSpan(html: string): IslandSpan =
  result.closeEnd = -1
  var at = html.find(dataScriptOpen)
  result.open = at
  while at >= 0:
    inc result.count
    at = html.find(dataScriptOpen, at + 1)
  if result.count != 1: return
  result.contentStart = result.open + dataScriptOpen.len
  # The island's JSON holds no `<` (escapeIsland), so its first `<` is the close.
  let e = html.find('<', result.contentStart)
  if e >= 0 and html.continuesWith(dataScriptClose, e):
    result.contentEnd = e
    result.closeEnd = e + dataScriptClose.len

proc islandProblemOf(html: string, sp: IslandSpan): string =
  if sp.count == 0: return "no island written as " & dataScriptOpen
  if sp.count > 1:
    return $sp.count & " islands; a page carries exactly one"
  if sp.closeEnd < 0: return "the island is not closed by " & dataScriptClose & " after its JSON"
  let before = islandTokenAt(html[0 ..< sp.open])
  if before >= 0:
    return "the page carries a second \"" & dataScriptId & "\" token outside the one island, " &
      tokenPlace(html, before)
  let after = islandTokenAt(html[sp.closeEnd .. ^1])
  if after >= 0:
    return "the page carries a second \"" & dataScriptId & "\" token outside the one island, " &
      tokenPlace(html, sp.closeEnd + after)
  ""

proc pageTokenProblem*(html: string): string =
  ## Why a page WITHOUT an island may not be written as it stands: it holds the
  ## island's id as a token (`hasIslandToken`). "" when it does not.
  let at = islandTokenAt(html)
  if at >= 0: "the page carries the \"" & dataScriptId & "\" token " & tokenPlace(html, at) else: ""

const
  reservedWordNote* = "display substitutes U+2010 in a reserved word"
    ## What a reader is told where a page shows U+2010 in place of the hyphen of the
    ## island's id (`neutralizeIslandToken`). It holds no token itself.
  reservedWordClass* = "reserved-word"
    ## The class of the span that marks a substituted word in page text.
  reservedWordPageNote* = "<p class=\"reserved-word-note\">Note: this page's " &
    reservedWordNote & ". Where a word shows U+2010 (&hyphen;), the original text has a " &
    "hyphen.</p>"
    ## The page-level note, placed once when an attribute value or a <title> shows it.
  displayAttributes = ["title", "alt", "aria-label", "aria-description", "placeholder",
                       "content", "label"]
    ## The attributes whose value a browser shows (or reads aloud) rather than acts on.
  linkAttributes = ["href"]
    ## The attributes that hold an address. `%2D` is the same address as `-` there.
  rcdataNames = ["title", "textarea"]
  rawTextNames = ["script", "style", "xmp", "iframe", "noembed", "noframes", "noscript"]
  tagSpace = {' ', '\t', '\n', '\f', '\r'}

proc substituteHyphen(s: string, by = "&hyphen;"): tuple[text: string, n: int] =
  ## `s` with each case-folded `bt-data` written with `by` for its hyphen.
  let lower = s.toLowerAscii
  var i = 0
  while true:
    let k = lower.find(dataScriptId, i)
    if k < 0:
      result.text.add s[i .. ^1]
      return
    result.text.add s[i ..< k + 2]
    result.text.add by
    result.text.add s[k + 3 ..< k + dataScriptId.len]
    inc result.n
    i = k + dataScriptId.len

proc markText(s: string): tuple[text: string, n: int] =
  ## Page TEXT `s` with each case-folded `bt-data` shown with U+2010 and MARKED: a
  ## span whose title and accessible name say so.
  let lower = s.toLowerAscii
  var i = 0
  while true:
    let k = lower.find(dataScriptId, i)
    if k < 0:
      result.text.add s[i .. ^1]
      return
    let word = s[k ..< k + 2] & "&hyphen;" & s[k + 3 ..< k + dataScriptId.len]
    result.text.add s[i ..< k]
    result.text.add "<span class=\"" & reservedWordClass & "\" title=\"" & reservedWordNote &
      "\" aria-label=\"" & word & " (" & reservedWordNote & ")\">" & word & "</span>"
    inc result.n
    i = k + dataScriptId.len

proc neutralizeIslandToken*(html: string): string =
  ## `html` (a page this repository rendered, before its island is placed) with the
  ## island's id, `bt-data` in any ASCII case, no longer written as that token wherever
  ## a browser SHOWS chain text, and every such place marked for the reader:
  ##
  ## * in a TEXT node, the word is wrapped in a `reserved-word` span whose title and
  ##   accessible name say that the display substitutes U+2010;
  ## * in a displayed attribute (`title`, `alt`, `aria-label`, `placeholder`, `content`,
  ##   …) and in a `<title>` or `<textarea>`, where no markup can go, the hyphen is
  ##   written `&hyphen;` (shown as U+2010), and the page carries one note, placed before
  ##   its last `</footer>` or else its last `</body>`;
  ## * in a link's address (`href`), the hyphen is written `%2D`, which is the same
  ##   address: a query field or a path that is decoded gives the chain's own text, so
  ##   there is nothing to mark.
  ##
  ## Nothing else is rewritten: comments, the bodies of `<script>`, `<style>` and the
  ## other raw-text elements, and every other attribute value keep their bytes, because
  ## there the value is acted on rather than shown. A token left in one of those makes
  ## the page refused by name (`withIsland`), never silently changed.
  var noted = 0
  var i = 0
  let lower = html.toLowerAscii
  while i < html.len:
    let lt = html.find('<', i)
    let textEnd = (if lt < 0: html.len else: lt)
    let (t, _) = markText(html[i ..< textEnd])
    result.add t
    if lt < 0: break
    i = lt
    if html.continuesWith("<!--", i):
      let e = html.find("-->", i + 4)
      let stop = (if e < 0: html.len else: e + 3)
      result.add html[i ..< stop]
      i = stop
      continue
    if i + 1 < html.len and (html[i + 1] in {'!', '?', '/'}):
      let e = html.find('>', i)
      let stop = (if e < 0: html.len else: e + 1)
      result.add html[i ..< stop]
      i = stop
      continue
    if i + 1 >= html.len or html[i + 1] notin Letters:
      result.add '<'
      inc i
      continue
    # A start tag: its name, then its attributes, rewriting only displayed values.
    var k = i + 1
    while k < html.len and html[k] notin tagSpace and html[k] notin {'/', '>'}: inc k
    let name = lower[i + 1 ..< k]
    result.add html[i ..< k]
    while k < html.len and html[k] != '>':
      if html[k] in tagSpace or html[k] == '/':
        result.add html[k]
        inc k
        continue
      let a = k
      inc k
      while k < html.len and html[k] notin tagSpace and html[k] notin {'/', '>', '='}: inc k
      let attr = lower[a ..< k]
      result.add html[a ..< k]
      if k < html.len and html[k] == '=':
        result.add '='
        inc k
        if k < html.len and html[k] in {'"', '\''}:
          let q = html[k]
          let e = html.find(q, k + 1)
          let stop = (if e < 0: html.len else: e)
          var value = html[k + 1 ..< stop]
          if attr in displayAttributes:
            let (v, n) = substituteHyphen(value)
            value = v
            noted += n
          elif attr in linkAttributes:
            value = substituteHyphen(value, "%2D").text
          result.add q
          result.add value
          if e >= 0: result.add q
          k = (if e < 0: html.len else: e + 1)
        else:
          let v0 = k
          while k < html.len and html[k] notin tagSpace and html[k] != '>': inc k
          result.add html[v0 ..< k]
    if k < html.len:
      result.add '>'
      inc k
    i = k
    if name in rawTextNames or name in rcdataNames:
      let e = lower.find("</" & name, i)
      let stop = (if e < 0: html.len else: e)
      if name in rcdataNames:
        let (v, n) = substituteHyphen(html[i ..< stop])
        result.add v
        noted += n
      else:
        result.add html[i ..< stop]
      i = stop
  if noted > 0:
    var at = result.rfind("</footer>")
    if at < 0: at = result.rfind("</body>")
    if at >= 0: result = result[0 ..< at] & reservedWordPageNote & result[at .. ^1]

proc withIsland*(html: string, data: JsonNode): string =
  ## `html` with `dataIsland(data)` placed immediately before its LAST `</body>`.
  ## A page carries exactly one island (Rendering-And-Delivery.md §4.2), so a page
  ## that already holds one, or has no `</body>` to place it before, is refused
  ## (`ValueError`) rather than given a second island or none.
  ## The page's own text never carries the island's id: `neutralizeIslandToken`
  ## rewrites it first. A page that still holds the token after that (an island, or a
  ## numeric-reference spelling no escaped text produces) is refused.
  let existing = html.find(dataScriptOpen)
  if existing >= 0:
    raise newException(ValueError, "the page already carries an island " &
      tokenPlace(html, existing))
  let html = neutralizeIslandToken(html)
  let tok = islandTokenAt(html)
  if tok >= 0:
    raise newException(ValueError, "the page already carries the \"" & dataScriptId &
      "\" token " & tokenPlace(html, tok))
  let at = html.rfind("</body>")
  if at < 0:
    raise newException(ValueError, "the page has no </body> to place the #bt-data island before")
  html[0 ..< at] & dataIsland(data) & "\n" & html[at .. ^1]

proc extractInlineData*(html: string): tuple[json: string, found: bool] =
  ## Pull the `#bt-data` payload out of an entry page: the island text exactly as it
  ## stands, which IS the JSON. Every escape the writer makes is a JSON escape
  ## (backslash, u, four hex digits) that `parseJson` decodes to the same value,
  ## so nothing is unescaped first. (A byte-level unescape here also rewrote such a sequence after an
  ## escaped backslash, and turned a correct page's island into invalid JSON.)
  ## The one reader of an island: the validator and every test go through it.
  ##
  ## The island is the page's ONE island in the writer's exact form, closed by
  ## `</script>` right after its JSON, and a page with any second "bt-data" token
  ## outside it is refused. `islandProblem` says why a page has none.
  let sp = islandSpan(html)
  if islandProblemOf(html, sp).len > 0: return ("", false)
  (html[sp.contentStart ..< sp.contentEnd], true)

proc islandProblem*(html: string): string =
  ## Why `extractInlineData` finds no island in `html`, or "" when it finds one.
  islandProblemOf(html, islandSpan(html))
