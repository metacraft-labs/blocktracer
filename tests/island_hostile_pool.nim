## Shared by the island-writer suites (`tests/tislandescape.nim` and
## `client/tests/test_island_escape.nim`): the characters an inline JSON island
## must never carry raw, a pool of hostile fragments that contains every one of
## them, and the check that names every rule a candidate island breaks.
##
## Every character is built from its code point, so this file contains none of
## them raw.

import std/[json, random, strutils, unicode]

# The characters the writer must escape, by code point. Built from integers so
# that this file contains none of them raw.
const EscapedRanges*: seq[(int, int)] = @[
  (0x0000, 0x001F), (0x007F, 0x009F),           # C0, DEL, C1
  (0x00AD, 0x00AD),                             # soft hyphen
  (0x061C, 0x061C),                             # Arabic letter mark
  (0x180E, 0x180E),                             # Mongolian vowel separator
  (0x200B, 0x200B),                             # zero width space
  (0x200E, 0x200F),                             # LRM, RLM
  (0x2028, 0x2029),                             # line / paragraph separator
  (0x202A, 0x202E),                             # bidi embeddings and overrides
  (0x2060, 0x2064),                             # word joiner and invisible operators
  (0x2066, 0x2069),                             # bidi isolates
  (0xFEFF, 0xFEFF),                             # BOM / zero width no-break space
  (0xE0000, 0xE007F)]                           # tag characters

func inEscapedSet*(cp: int): bool =
  for (lo, hi) in EscapedRanges:
    if cp >= lo and cp <= hi: return true
  cp in [ord('<'), ord('>'), ord('&'), ord('@')]

func cps*(xs: openArray[int]): string =
  for x in xs: result.add toUTF8(Rune(x))

func esc*(cp: int): string =
  ## JSON's six-character escape, written without typing one.
  "\\" & "u" & toHex(cp, 4).toLowerAscii

proc pool*(): seq[string] =
  ## The fragments random strings are built from.
  result = @["</script>", "</script><script>", "<!--", "-->", "</SCRIPT",
             "<", ">", "&", "@", "a@b.c", "&amp;", "\\", "\"", "\\\"",
             "\\" & "u003c", "\\" & "\\" & "u003c", "/", "plain ascii", " ",
             "\n", "\t", "\r", "0x00ff", "{}", "[]", ":", ","]
  # Multilingual text that must pass through unchanged.
  result.add cps([0x00E9, 0x00FC])                 # Latin-1 letters
  result.add cps([0x0416, 0x0438, 0x0437, 0x043D]) # Cyrillic
  result.add cps([0x05E9, 0x05DC, 0x05D5, 0x05DD]) # Hebrew (strong RTL letters)
  result.add cps([0x0627, 0x0644, 0x0639])         # Arabic letters
  result.add cps([0x4E2D, 0x6587])                 # CJK
  result.add cps([0x1F600, 0x1F680])               # astral, not tags
  result.add cps([0x00A0, 0x2010, 0x2030])         # near the set, not in it
  result.add cps([0xE0080, 0xDFFFF])  # near the tag block
  # Every character of the set, one at a time.
  for (lo, hi) in EscapedRanges:
    for cp in lo .. hi: result.add toUTF8(Rune(cp))

proc randomString*(r: var Rand, p: seq[string]): string =
  for _ in 0 ..< r.rand(0 .. 6): result.add p[r.rand(p.high)]

proc randomValue*(r: var Rand, p: seq[string], depth: int): JsonNode =
  let pick = if depth <= 0: r.rand(0 .. 2) else: r.rand(0 .. 4)
  case pick
  of 0: result = newJString(randomString(r, p))
  of 1: result = newJInt(r.rand(-1000 .. 1000))
  of 2:
    case r.rand(0 .. 2)
    of 0: result = newJBool(r.rand(1) == 1)
    of 1: result = newJNull()
    else: result = newJString(randomString(r, p))
  of 3:
    result = newJArray()
    for _ in 0 ..< r.rand(0 .. 4): result.add randomValue(r, p, depth - 1)
  else:
    result = newJObject()
    for _ in 0 ..< r.rand(0 .. 4):
      result[randomString(r, p)] = randomValue(r, p, depth - 1)

proc violations*(s: string): seq[string] =
  ## Every way `s` breaks the writer's output rules, named.
  if validateUtf8(s) >= 0: result.add "output is not valid UTF-8"
  for r in s.runes:
    if inEscapedSet(int(r)):
      result.add "raw U+" & toHex(int(r), 4)
  let lower = s.toLowerAscii
  if "</script" in lower: result.add "contains </script"
  if "<!--" in lower: result.add "contains <!--"
