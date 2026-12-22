## The inline JSON island writer, `contract/entrypage.escapeIsland`, as a
## property.
##
## An island is JSON text served as the contents of a
## `<script type="application/json">` element. The HTML tokenizer ends that
## element at the first `</script`, and a `<!--` inside it changes how the rest
## of the element is tokenized, so the writer must leave no `<` in the bytes at
## all. The same writer also spells out, as JSON escapes, every character that
## could change how the island looks or reads without changing what it says:
## the controls, the bidirectional formatting characters, the line and
## paragraph separators, the invisible format characters and the tag
## characters. The escapes are JSON's own, so the island must still parse to
## the value that was serialised.
##
## Three things are asserted for thousands of random JSON values drawn from a
## pool that contains every character of that set:
##
##   * parsing the output gives the same VALUE as the input;
##   * the output contains none of the characters, and no `<`, `>`, `&` or `@`;
##   * the output never contains `</script` or `<!--`, in any letter case.
##
## No mocks: the writer is a pure function over strings and is called directly.

import std/[unittest, json, random, strutils, unicode]
import ../src/blocktracer/contract/entrypage
import ./island_hostile_pool

const Seed = 0x15_1A_4D

suite "escapeIsland: the six-character JSON escape, by example":
  test "the four ASCII characters are escaped and nothing else in ASCII is":
    check escapeIsland("\"<>&@\"") ==
      "\"" & esc(0x3C) & esc(0x3E) & esc(0x26) & esc(0x40) & "\""
    check escapeIsland("{\"a\":[1,true,null,\"x/y z\"]}") ==
      "{\"a\":[1,true,null,\"x/y z\"]}"

  test "a pre-existing escape passes through untouched":
    let s = "\"\\\\" & "u003c and " & "\\" & "u003c\""
    check escapeIsland(s) == s

  test "controls, DEL and C1 are escaped":
    for cp in [0x00, 0x01, 0x1F, 0x7F, 0x80, 0x85, 0x9F]:
      check escapeIsland("\"" & toUTF8(Rune(cp)) & "\"") == "\"" & esc(cp) & "\""

  test "bidi, separators and invisible format characters are escaped":
    for cp in [0x061C, 0x200E, 0x200F, 0x202A, 0x202E, 0x2066, 0x2069,
               0x2028, 0x2029, 0x200B, 0x2060, 0x2064, 0xFEFF, 0x180E, 0x00AD]:
      check escapeIsland("\"" & toUTF8(Rune(cp)) & "\"") == "\"" & esc(cp) & "\""

  test "a tag character is written as a UTF-16 surrogate pair, high then low":
    check escapeIsland("\"" & toUTF8(Rune(0xE0041)) & "\"") ==
      "\"" & esc(0xDB40) & esc(0xDC41) & "\""
    check escapeIsland("\"" & toUTF8(Rune(0xE0000)) & "\"") ==
      "\"" & esc(0xDB40) & esc(0xDC00) & "\""
    check escapeIsland("\"" & toUTF8(Rune(0xE007F)) & "\"") ==
      "\"" & esc(0xDB40) & esc(0xDC7F) & "\""
    check parseJson(escapeIsland("\"" & toUTF8(Rune(0xE0041)) & "\"")).getStr ==
      toUTF8(Rune(0xE0041))

  test "characters next to the set pass through":
    for cp in [0x00A0, 0x00AE, 0x061B, 0x200A, 0x2010, 0x2027, 0x202F,
               0x2065, 0x206A, 0xFEFE, 0xE0080, 0x1F600]:
      let raw = "\"" & toUTF8(Rune(cp)) & "\""
      check escapeIsland(raw) == raw

  test "invalid UTF-8 passes through byte for byte, and later characters are still found":
    # An overlong spelling of `<` and a truncated three-byte sequence: neither
    # decodes to a character, so neither is rewritten.
    let overlong = "\"" & chr(0xC0) & chr(0xBC) & "\""
    check escapeIsland(overlong) == overlong
    let truncated = "\"" & chr(0xE2) & chr(0x80) & "\""
    check escapeIsland(truncated) == truncated
    # A broken lead byte does not swallow a valid sequence after it.
    let s = "\"" & chr(0xE2) & toUTF8(Rune(0x202E)) & "<\""
    check escapeIsland(s) == "\"" & chr(0xE2) & esc(0x202E) & esc(0x3C) & "\""

suite "escapeIsland: properties over random JSON values":
  test "parse equality, no raw member of the set, no </script or <!--":
    echo "  escapeIsland property seed: ", Seed
    var r = initRand(Seed)
    let p = pool()
    var failures = 0
    for i in 0 ..< 4000:
      let v = randomValue(r, p, 3)
      let src = $v
      let got = escapeIsland(src)
      var bad = violations(got)
      var back: JsonNode
      try: back = parseJson(got)
      except CatchableError as e: bad.add "does not parse: " & e.msg
      if back != nil and back != v: bad.add "parses to a different value"
      if bad.len > 0:
        inc failures
        if failures <= 5:
          echo "  iteration ", i, ": ", bad.join("; ")
          echo "    input:  ", src.escape
    check failures == 0
