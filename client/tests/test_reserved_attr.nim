## The reserved-attribute codec and the path slug: chain text cannot be mistaken for
## page data in a data attribute or an id.
##
##   nim c -r client/tests/test_reserved_attr.nim
##   nim js -d:nodejs -r client/tests/test_reserved_attr.nim
##
## Both backends read the same vectors (`vectors/reserved-attr-codec.json`, compiled
## in), so the server's encoder and the hydrated page's decoder cannot drift.
import std/[unittest, json, strutils]
import ../src/debugger/session_view

const vectors = staticRead("vectors/reserved-attr-codec.json")

proc oldSlug(path: string): string =
  ## The fold as it stood before the reserved word was kept out of slugs.
  for c in path:
    if c in {'a'..'z', 'A'..'Z', '0'..'9'}: result.add c else: result.add '-'

const hydrateSources = [
  staticRead("../hydrate/engine_transport.nim"),
  staticRead("../hydrate/hydrate.nim"),
  staticRead("../hydrate/live_breakpoints.nim"),
  staticRead("../hydrate/live_preferences.nim"),
  staticRead("../hydrate/live_source.nim"),
  staticRead("../hydrate/session_project.nim"),
  staticRead("../hydrate/session_watch.nim"),
  staticRead("../hydrate/step_gate.nim")]
  ## Every module under client/hydrate.
const debuggerSource = staticRead("../src/components/debugger.nim")
const chainDerived = ["data-path", "data-module", "data-name", "data-anchor"]
const notChainDerived = ["data-action", "data-content-hash", "data-copy", "data-kb",
  "data-positioned", "data-step", "data-trace", "data-line", "data-total-steps",
  "data-reveal-seq", "data-written",
  # The exporter's own constant: which engine this page starts.
  "data-replay-engine"]

suite "chain text cannot be mistaken for page data in a data attribute or an id":
  let v = parseJson(vectors)

  test "every vector encodes and decodes exactly, in this backend":
    check v["pairs"].len > 0
    for p in v["pairs"]:
      check encodeReservedAttr(p["plain"].getStr) == p["encoded"].getStr
      check decodeReservedAttr(p["encoded"].getStr) == p["plain"].getStr

  test "the decoder refuses every other % sequence, never passing it through":
    check v["invalid"].len > 0
    for bad in v["invalid"]:
      expect ValueError: discard decodeReservedAttr(bad.getStr)

  test "an encoded value never holds the island's id":
    for p in v["pairs"]:
      check "bt-data" notin encodeReservedAttr(p["plain"].getStr).toLowerAscii

  test "the slug never produced '_' before, and only slugs that held the island's id change":
    # Every path over an alphabet that reaches the reserved word in every way the fold
    # can make it, up to length 9: deterministic, and exhaustive enough to cover it.
    const alpha = ["b", "B", "t", "T", "d", "D", "a", "A", "-", ".", "_", "/", "x"]
    var paths = @["bt-data", "BT_DATA", "src/bt.data.nr", "bt-data-bt-data", "a/b/c.nr", ""]
    var seed = 7'u32
    for n in 0 ..< 20000:
      var p = ""
      let len = int(seed mod 10'u32)
      for k in 0 ..< len:
        seed = seed * 1103515245'u32 + 12345'u32
        p.add alpha[int((seed shr 16) mod uint32(alpha.len))]
      seed = seed * 1103515245'u32 + 12345'u32
      paths.add p
    var changed, wrong = 0
    for p in paths:
      let before = oldSlug(p)
      let after = pathSlug(p)
      check '_' notin before
      if "bt-data" in before.toLowerAscii:
        inc changed
        if before.replace('_', '-') != after.replace('_', '-'): inc wrong
      elif after != before: inc wrong
      if "bt-data" in after.toLowerAscii: inc wrong
      if "bt-data" in lineAnchor(p, 3).toLowerAscii or "bt-data" in docAnchor(p).toLowerAscii:
        inc wrong
    check changed > 0
    check wrong == 0

  test "every chain-derived data attribute hydrate reads goes through the codec, both ways":
    # Reads: in client/hydrate, each read of a chain-derived attribute is
    # `reservedAttr(...)`; every other data attribute read is one this list names as not
    # chain-derived. Writes: components/debugger.nim writes each chain-derived one
    # through `encodeReservedAttr`.
    var bad: seq[string]
    var reads = 0
    for src in hydrateSources:
      var i = 0
      while true:
        let k = src.find("\"data-", i)
        if k < 0: break
        let e = src.find('"', k + 1)
        let name = src[k + 1 ..< e]
        let before = src[max(0, k - 40) ..< k]
        if "attr(" in before or "Attr(" in before or "getAttribute(" in before:
          inc reads
          if name in chainDerived:
            if "reservedAttr(" notin before: bad.add "read of " & name & " bypasses the codec"
          elif name notin notChainDerived:
            bad.add "read of " & name & " is not classified"
        i = e + 1
    for name in chainDerived:
      var i = 0
      while true:
        let k = debuggerSource.find("`" & name & "` = ", i)
        if k < 0: break
        let rest = debuggerSource[k + name.len + 5 ..< min(debuggerSource.len, k + name.len + 5 + 20)]
        if not rest.startsWith("encodeReservedAttr("): bad.add "write of " & name & " bypasses the codec"
        i = k + 1
    check reads > 0
    check bad.len == 0
    if bad.len > 0: checkpoint(bad.join("; "))

  test "a copied value reads a marked word as the chain wrote it":
    let shown = "src/bt" & "\xE2\x80\x90" & "data/x.nr"
    check restoreReservedWord(shown) == "src/bt-data/x.nr"
    check restoreReservedWord("no mark") == "no mark"

  test "hydrate's text reads: a copy reads marked words through copyTextOf, the island as JSON":
    # The two places hydration READS page text (client/hydrate/hydrate.nim): the source
    # island's textContent, which is JSON whose escape decodes to the identical text, and
    # the copy binding of `.copyable` values, which reads each marked word as the chain
    # wrote it. Every other textContent use writes text from data.
    let h = hydrateSources[1]
    let k = h.find("querySelectorAll(\".copyable\")")
    check k > 0
    check "copyTextOf(e)" in h[k ..< min(h.len, k + 120)]
    check "restoreReservedWord(" in h
    check "result.island = $island.textContent" in h
