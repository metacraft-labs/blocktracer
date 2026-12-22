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
## escaping (producer side) and its inverse plus extraction (validator side) are
## defined.

import std/[strutils, unicode]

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
    if not islandEscapes(cp):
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

proc unescapeInline*(s: string): string =
  ## Reverse of `escapeInline`, so a reader recovers the exact JSON bytes.
  result = newStringOfCap(s.len)
  var i = 0
  while i < s.len:
    if i + 6 <= s.len and s[i] == '\\' and s[i+1] == 'u' and s[i+2] == '0' and
       s[i+3] == '0':
      let tail = s[i+4 .. i+5]
      case tail.toLowerAscii
      of "3c": result.add '<'; i += 6; continue
      of "3e": result.add '>'; i += 6; continue
      of "26": result.add '&'; i += 6; continue
      else: discard
    result.add s[i]
    inc i

proc extractInlineData*(html: string): tuple[json: string, found: bool] =
  ## Pull the `#bt-data` payload out of an entry page and unescape it back to raw
  ## JSON. The validator parses the result and cross-checks it against the data plane.
  let a = html.find(dataScriptOpen)
  if a < 0: return ("", false)
  let start = a + dataScriptOpen.len
  let b = html.find(dataScriptClose, start)
  if b < 0: return ("", false)
  (unescapeInline(html[start ..< b]), true)
