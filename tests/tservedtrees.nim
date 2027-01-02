## The served-trees check's pieces that its selftest cannot reach through a tree
## (SEC-962): the printable runs it reads from a member's stored bytes, where each
## path text sits in `paths.dat`, the judgement of the path table's stored bytes
## around an allow-listed entry, the refusal of a malformed transaction id, the
## allow-list's loader and the served-facts rule an excuse rests on.
##
## `tools/chain/check-served-trees-selftest.mjs` drives the whole check over real
## containers written by the pinned library and over real trees; it builds and runs
## this suite too. The path-shaped bytes below are synthetic and name no real host or
## account; the upstream paths are the allow-list's own, which are public in the
## pinned release.
##
## It imports the pinned trace-format library (through `verify/container_scan`), so
## it is built inside the dev shell.

import std/[json, os, sets, strutils, tables, unittest]
import codetracer_ctfs/compact
import ../src/blocktracer/verify/[container_scan, private_paths, upstream_paths]
import ../src/blocktracer/contract/shards

const Here = currentSourcePath().parentDir
const PatternsFile = Here & "/../tools/chain/private-path-patterns.json"
const AllowlistFile = Here & "/../tools/chain/private-path-allowlist.json"

proc bytesOf(s: string): seq[byte] =
  for c in s: result.add byte(c)

let (patterns, patternsWhy) = loadPrivatePathPatterns(PatternsFile)
let (allow, allowWhy) = loadUpstreamAllowlist(AllowlistFile)
doAssert patternsWhy.len == 0, patternsWhy
doAssert allowWhy.len == 0, allowWhy
var upA, upB = ""
for p in allow.entries[0].paths:
  if p.endsWith("/fee_juice_contract/src/main.nr"): upA = p
  if "/nargo/" in p: upB = p
doAssert upA.len > 0 and upB.len > 0

suite "rawRunsAt and rawStrings":
  test "printable runs of at least seven bytes, each once, in order":
    let b = bytesOf("ab\0/home/example-user/x\1short\0/home/example-user/x\0~~~~~~~")
    check rawStrings(b) == @["/home/example-user/x", "~~~~~~~"]
    check rawRunsAt(b).len == 3   # one per occurrence, with its offset
    check rawRunsAt(b)[0] == (3, "/home/example-user/x")

  test "a run is cut at every non-printable byte":
    check rawStrings(bytesOf("/root/\x80x")).len == 0
    check rawStrings(bytesOf("/root/x")) == @["/root/x"]

suite "pathTextRangesOf (where each path text sits in paths.dat)":
  proc u64s(xs: openArray[int]): seq[byte] =
    for x in xs:
      for k in 0 ..< 8: result.add byte((x shr (8 * k)) and 0xff)

  test "a bare record is the text itself":
    check pathTextRangesOf(bytesOf("/a/x.nr/b/y.nr"), u64s([0, 7, 14]), ["/a/x.nr", "/b/y.nr"]) ==
      @[(0, 7), (7, 14)]

  test "a length-prefixed record places the text after its varint":
    check pathTextRangesOf(bytesOf("\x07/a/x.nr\x03"), u64s([0, 9]), ["/a/x.nr"]) == @[(1, 8)]

  test "a text that is not where its record puts it gets no range":
    let dat = bytesOf("/a/x.nr")
    check pathTextRangesOf(dat, u64s([0, 7]), ["/a/y.nr"]) == @[(-1, -1)]
    check pathTextRangesOf(dat, u64s([0, 9]), ["/a/x.nr"]) == @[(-1, -1)]   # past the member's end
    check pathTextRangesOf(dat, u64s([0]), ["/a/x.nr"]) == @[(-1, -1)]      # offsets for no record

  test "bytes after the last record belong to no range":
    check pathTextRangesOf(bytesOf("/a/x.nr/a/x.nr/../../y"), u64s([0, 7]), ["/a/x.nr"]) == @[(0, 7)]

suite "privatePathFindings over the path table's stored bytes":
  # A container whose path table holds one allow-listed path (path 1) at byte 1 of
  # `paths.dat`; `dat` is the member's whole stored bytes.
  proc facts(dat: string, rangeAt = 1, member = "paths.dat"): ContainerFacts =
    result.paths = @["/fixture/tx.avm", upA]
    result.pathTextRanges = @[(-1, -1), (rangeAt, rangeAt + upA.len)]
    result.rawMembers = @[CompactMember(name: member, payload: bytesOf(dat))]

  test "only an allowed entry's exact range: excusable with it":
    let fs = privatePathFindings(facts("|" & upA & "\0"), patterns, allow)
    check fs.len == 2
    for f in fs: check f.excuse == @[allow.entries[0].name]

  test "a host path beside an allowed entry is a finding nothing excuses":
    let fs = privatePathFindings(facts("|" & upA & "^/home/example-fleet-user/x"), patterns, allow)
    var plain = 0
    for f in fs:
      if f.member == "paths.dat" and f.excuse.len == 0: inc plain
    check plain == 1

  test "a second copy of a listed path outside every range is a finding nothing excuses":
    let fs = privatePathFindings(facts("|" & upA & "|" & upA & "/../../example-fleet-user/x"),
                                 patterns, allow)
    var plain = 0
    for f in fs:
      if f.member == "paths.dat" and f.excuse.len == 0: inc plain
    check plain == 1

  test "a listed path one byte from its entry's range is a finding nothing excuses":
    let fs = privatePathFindings(facts("|" & upA & "\0", rangeAt = 0), patterns, allow)
    var plain = 0
    for f in fs:
      if f.member == "paths.dat" and f.excuse.len == 0: inc plain
    check plain == 1

  test "an allowed text in another member's stored bytes is a finding nothing excuses":
    var f = facts("\0")
    f.rawMembers.add CompactMember(name: "values.dat", payload: bytesOf("x " & upA))
    var plain = 0
    for x in privatePathFindings(f, patterns, allow):
      if x.member == "values.dat" and x.excuse.len == 0: inc plain
    check plain == 1

  test "an allowed text outside the path table is a finding nothing excuses":
    var f: ContainerFacts
    f.valueTexts = @[ValueText(record: 0, call: -1, at: "record 0, value of variable #0", text: upA)]
    let fs = privatePathFindings(f, patterns, allow)
    check fs.len == 1 and fs[0].member == "values" and fs[0].excuse.len == 0

  test "a meta.dat string is judged":
    var f: ContainerFacts
    f.metaTexts = @[("meta.workdir", "/home/example-user/work")]
    let fs = privatePathFindings(f, patterns, allow)
    check fs.len == 1 and fs[0].member == "meta" and "example-user" notin fs[0].what

suite "identifierKeyRefusal (a served id that is not an id of its chain has no key)":
  let hexRow = %*{"identifierEncoding": {"address": "hex", "block": "hex", "transaction": "hex"}}
  let enc = parseChainIdentifierEncoding(hexRow)

  test "a well-formed hex tx, in either case, is keyed":
    check identifierKeyRefusal(enc, KindTransaction, "0x0A807E4E99") == ""
    check txFactsPath("chain-a", "0x0A807E4E99", enc) == "d/chain-a/tx/0a80/0x0a807e4e99.json"

  test "an empty payload or a character outside the alphabet is refused":
    for tx in ["0xnot-a-hex-id", "0xab/cd", "0x", "0x0a/../b", "0xab cd"]:
      check identifierKeyRefusal(enc, KindTransaction, tx).len > 0

suite "subjectDigest (what a kept verdict was reached from)":
  proc subject(): ScanSubject =
    ScanSubject(txHash: "0xaa", recorderId: "aztec-avm", classOfAddress: {"0x01": "0x0c"}.toTable,
      shown: toHashSet(["0x0c"]), withheld: toHashSet(["0x0d", "0x0e"]),
      references: ValueReferences(paths: @["/a.nr"], names: @["f"], sourceLines: @["let x"]), privatePaths: patterns)

  test "every field is in it: a change of any one gives another digest":
    var seen = @[subjectDigest(subject())]
    template changed(what: string, change: untyped) =
      block:
        var s {.inject.} = subject()
        change
        let d = subjectDigest(s)
        checkpoint what
        check d notin seen
        seen.add d
    changed("the transaction"): s.txHash = "0xab"
    changed("the recorder"): s.recorderId = "another"
    changed("an address"): s.classOfAddress["0x02"] = "0x0c"
    changed("the class of an address"): s.classOfAddress["0x01"] = "0x0f"
    changed("a shown class"): s.shown.incl "0x0f"
    changed("a withheld class"): s.withheld.incl "0x0f"
    changed("a class withheld instead of shown"):
      s.shown.excl "0x0c"
      s.withheld.incl "0x0c"
    changed("a path of a bundle"): s.references.paths.add "/b.nr"
    changed("a name of a bundle"): s.references.names.add "g"
    changed("a line of a bundle"): s.references.sourceLines.add "let y"
    changed("the patterns"): s.privatePaths.digest = "another"

  test "the order in which a set or a map was filled is not, and no two lists read alike":
    var s = subject()
    s.withheld = toHashSet(["0x0e", "0x0d"])
    check subjectDigest(s) == subjectDigest(subject())
    var (one, two) = (subject(), subject())
    one.references.paths = @["/a.nr\n- 1 b"]
    two.references.paths = @["/a.nr", "b"]
    check subjectDigest(one) != subjectDigest(two)
    (one, two) = (subject(), subject())
    one.references.paths = @["x"]; one.references.names = @[]
    two.references.paths = @[]; two.references.names = @["x"]
    check subjectDigest(one) != subjectDigest(two)

suite "the upstream allow-list's loader":
  test "the committed list loads: its entries, their exact paths, their classes":
    # The 5.3.0-nightly FeeJuice entry, then the 6.0.0 FeeJuice and
    # ContractInstanceRegistry entries, each its artifact's absolute file_map set.
    check allow.entries.len == 3
    check allow.entries[0].paths.len == 25
    check allow.entries[1].paths.len == 25
    check allow.entries[2].paths.len == 26
    check allow.allowEntryFor(upA) == allow.entries[0].name
    check allow.allowEntriesFor(upA) == @[allow.entries[0].name]
    check allow.allowEntryFor(upA & ".bak") == ""
    check allow.allowEntriesFor(upA & ".bak").len == 0
    check allow.allowEntryFor(upA[0 ..< upA.len - 1]) == ""

  test "a path two entries list names both, in the file's order":
    var shared = ""
    for x in allow.entries[1].paths:
      if x in allow.entries[2].paths:
        shared = x
        break
    check shared.len > 0
    check allow.allowEntriesFor(shared) == @[allow.entries[1].name, allow.entries[2].name]
    check allow.allowEntryFor(shared) == allow.entries[1].name

  test "a path that is not the one spelling of a file is refused":
    for (p, needle) in [("home/x.nr", "not absolute"), ("/a/", "ends in /"),
                        ("/a/../x.nr", ". or .. segment"), ("/a/./x.nr", ". or .. segment"),
                        ("/a//x.nr", "empty segment"), ("/a\\x.nr", "backslash"),
                        ("/a/%2e/x.nr", "percent sign"), ("/a/x\n.nr", "control character")]:
      check needle in unlistablePath(p)
    check unlistablePath(upA) == ""

suite "replayExcuseWhyNot (the served facts an excuse rests on)":
  let e = allow.entries[0]
  let other = "0x" & "cd".repeat(32)
  proc replay(arts, rungs: JsonNode): JsonNode = %*{"artifacts": arts, "contractRungs": rungs}
  let pinned = %*{"address": "0x03", "contractClassId": e.contractClassId, "resolved": true,
                  "origin": e.origin}
  let unresolved = %*{"address": "0x2f", "contractClassId": other, "resolved": false, "origin": nil}

  test "the pinned class resolved, every other contract at positioned: 0":
    check replayExcuseWhyNot(replay(%*[pinned, unresolved],
      %*[{"address": "0x03", "positioned": 4}, {"address": "0x2f", "positioned": 0}]), "f", [e]) == ""

  test "a contract outside artifacts[] that positioned steps refuses":
    check "not in native.replay.artifacts[]" in replayExcuseWhyNot(replay(%*[pinned, unresolved],
      %*[{"address": "0x03", "positioned": 4}, {"address": "0x2f", "positioned": 0},
         {"address": "0x77", "positioned": 3}]), "f", [e])

  test "duplicates refuse by name":
    check "name one address" in replayExcuseWhyNot(replay(%*[pinned, pinned],
      %*[{"address": "0x03", "positioned": 4}]), "f", [e])
    var p2 = pinned.copy
    p2["address"] = %"0x04"
    check "name one contractClassId" in replayExcuseWhyNot(replay(%*[pinned, p2],
      %*[{"address": "0x03", "positioned": 4}, {"address": "0x04", "positioned": 4}]), "f", [e])
    check "name one address" in replayExcuseWhyNot(replay(%*[pinned],
      %*[{"address": "0x03", "positioned": 4}, {"address": "0x03", "positioned": 4}]), "f", [e])

  test "the class unresolved, of another origin or spelled in another case refuses":
    var p = pinned.copy
    p["resolved"] = %false
    check replayExcuseWhyNot(replay(%*[p], %*[]), "f", [e]).len > 0
    p = pinned.copy
    p["origin"] = %"npm:example-package@1.0.0 Example"
    check replayExcuseWhyNot(replay(%*[p], %*[]), "f", [e]).len > 0
    p = pinned.copy
    p["contractClassId"] = %e.contractClassId.toUpperAscii
    check replayExcuseWhyNot(replay(%*[p], %*[]), "f", [e]).len > 0
    check replayExcuseWhyNot(nil, "f", [e]).len > 0
