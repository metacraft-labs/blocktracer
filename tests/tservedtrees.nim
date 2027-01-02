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
import ../src/blocktracer/verify/[container_scan, private_paths, served_facts_rules, upstream_paths]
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
    changed("a file of a withheld class's bundle"): s.references.files.addFile("/a.nr", "let x")
    changed("a withheld class's bundle that is not read"): s.references.files.unread = true
    changed("a file of a shown class's bundle"): s.shownFiles.addFile("/a.nr", "let x")
    changed("its text"): s.shownFiles.addFile("/a.nr", "let y")
    changed("its path"): s.shownFiles.addFile("/b.nr", "let x")
    changed("a second text of it"):
      s.shownFiles.addFile("/a.nr", "let x")
      s.shownFiles.addFile("/a.nr", "let y")
    changed("a shown class's bundle that is not read"): s.shownFiles.unread = true
    changed("the patterns"): s.privatePaths.digest = "another"

  test "the order in which a set or a map was filled is not, and no two lists read alike":
    var s = subject()
    s.withheld = toHashSet(["0x0e", "0x0d"])
    check subjectDigest(s) == subjectDigest(subject())
    var (one, two) = (subject(), subject())
    for (path, text) in {"/a": "x", "/a": "y", "/b": "x"}: one.shownFiles.addFile(path, text)
    for (path, text) in {"/b": "x", "/a": "y", "/a": "x"}: two.shownFiles.addFile(path, text)
    check subjectDigest(one) == subjectDigest(two)
    (one, two) = (subject(), subject())
    one.references.paths = @["/a.nr\n- 1 b"]
    two.references.paths = @["/a.nr", "b"]
    check subjectDigest(one) != subjectDigest(two)
    (one, two) = (subject(), subject())
    one.references.paths = @["x"]; one.references.names = @[]
    two.references.paths = @[]; two.references.names = @["x"]
    check subjectDigest(one) != subjectDigest(two)
    # Two lists that only the lengths tell apart.
    (one, two) = (subject(), subject())
    one.references.paths = @["/a.nr\n- b"]
    two.references.paths = @["/a.nr", "b"]
    check subjectDigest(one) != subjectDigest(two)
    # Enough entries to collide, so that the order they came in shows in a set and in a map.
    (one, two) = (subject(), subject())
    for i in 0 ..< 40: one.withheld.incl $i
    for i in countdown(39, 0): two.withheld.incl $i
    check subjectDigest(one) == subjectDigest(two)
    (one, two) = (subject(), subject())
    for i in 0 ..< 40: one.classOfAddress[$i] = "0x0c"
    for i in countdown(39, 0): two.classOfAddress[$i] = "0x0c"
    check subjectDigest(one) == subjectDigest(two)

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

suite "withheldDebugFindings over a file no step stands in":
  # A recording of two classes: `Shown` at 0xa1 runs steps 0 and 1 in `src/main.nr`,
  # `Withheld` at 0xb2 runs steps 2 and 3 in the recorder's own listing. The path table
  # also names `src/inlined.nr`, where no step stands: a recorder interns such a file to
  # name an inlined call. The facts are written here, field by field, because the rule is
  # about combinations no committed recording holds; `tests/tmixedscan.nim` runs the rule
  # over a real one, through both of its users.
  const Tx = "0x01"
  const Own = "/aztec/0x01.avm"
  const Inlined = "fn helper() {\n  1\n}\n"
  proc bundle(files: openArray[(string, string)]): JsonNode =
    result = %*{"sources": {}}
    for (path, text) in files: result["sources"][path] = %*{"content": text}
  proc recording(): ContainerFacts =
    result.functions = @["Shown::main", "context2"]
    result.paths = @[Own, "src/main.nr", "src/inlined.nr"]
    result.pathRecords = result.paths        # bare records: the path and nothing else
    result.stepPath = @[1, 1, 0, 0]
    result.calls = @[
      ContainerCall(function: "Shown::main", entryStep: 0, exitStep: 1, depth: 1, address: "0xa1"),
      ContainerCall(function: "context2", entryStep: 2, exitStep: 3, depth: 1, address: "0xb2")]
  proc judgedBy(shown: JsonNode, withheld: openArray[string]): ScanSubject =
    ## The subject as both users fill it: the published bundle of the shown class, and
    ## the bytes of every bundle known of the withheld one, through `addSourceBundle`.
    result = ScanSubject(txHash: Tx, recorderId: "aztec-avm", privatePaths: patterns,
      classOfAddress: {"0xa1": "Shown", "0xb2": "Withheld"}.toTable,
      shown: toHashSet(["Shown"]), withheld: toHashSet(["Withheld"]))
    result.shownFiles.addBundleFiles(shown)
    var lines = initHashSet[string]()
    for data in withheld: discard result.references.addSourceBundle(lines, data)
  proc judgedBy(shown: JsonNode): ScanSubject = judgedBy(shown, newSeq[string]())
  proc judgedBy(shown, withheld: JsonNode): ScanSubject = judgedBy(shown, [$withheld])
  let both = bundle({"src/main.nr": "fn main() {}\n", "src/inlined.nr": Inlined})
  proc members(f: ContainerFacts, s: ScanSubject): seq[string] =
    for x in withheldDebugFindings(f, s): result.add x.member

  test "in the shown class's published bundle, and named only: it passes":
    check members(recording(), judgedBy(both)).len == 0

  test "in no published bundle: refused, as before":
    check members(recording(), judgedBy(bundle({"src/main.nr": "fn main() {}\n"}))) == @["paths"]

  proc stored(record: string): ContainerFacts =
    ## The recording with this stored record for the file, as a table or a count makes it.
    result = recording()
    result.pathRecords[2] = record
    result.lineTablePaths = @[2]

  test "with the line table, or the line count, of the published text: it passes":
    for record in publishedPathRecords("src/inlined.nr", Inlined):
      check members(stored(record), judgedBy(both)).len == 0

  test "a source view of the file: refused, even with the published text":
    # A view also carries a name and a source map, which can hold other files.
    var f = recording()
    f.sourceViewPaths = @[2]
    f.sourceViewTexts = @[(2, Inlined)]
    check members(f, judgedBy(both)) == @["paths", "source-views"]

  test "a line table or a line count of another text: refused":
    # One line more; one column more in the last line.
    for other in [Inlined & "x\n", Inlined & " "]:
      check members(stored(publishedPathRecords("src/inlined.nr", other)[3]), judgedBy(both)) ==
        @["paths", "line-lengths"]
    check members(stored(publishedPathRecords("src/inlined.nr", Inlined & "x\n")[1]),
                  judgedBy(both)) == @["paths", "line-lengths"]

  test "any byte more in the file's stored record: refused":
    for record in publishedPathRecords("src/inlined.nr", Inlined):
      check members(stored(record & "\n  let hidden = 1;"), judgedBy(both)) == @["paths", "line-lengths"]
    # Nor does a record this check could not take from the member count as a plain one.
    var f = recording()
    f.pathRecords.setLen 0
    check members(f, judgedBy(both)) == @["paths"]

  test "a file of the withheld class only: refused":
    check members(recording(), judgedBy(bundle({"src/main.nr": "fn main() {}\n"}),
                                        bundle({"src/inlined.nr": Inlined}))) == @["paths"]

  test "in a bundle of each class: it passes with one text and is refused with two":
    check members(recording(), judgedBy(both, bundle({"src/inlined.nr": Inlined}))).len == 0
    check members(recording(), judgedBy(both, bundle({"src/inlined.nr": Inlined & " "}))) == @["paths"]

  test "a bundle that cannot be read, of either class: refused":
    for unreadable in [newJNull(), %*{}, %*{"sources": []},
                       %*{"sources": {"src/other.nr": {"bytes": 3}}}]:
      check members(recording(), judgedBy(both, unreadable)) == @["paths"]
      var s = judgedBy(both)
      s.shownFiles.addBundleFiles(unreadable)
      check members(recording(), s) == @["paths"]

  test "a bundle of the withheld class that is refused by its name: no such file passes":
    # The first three give the file the published text, as far as they can be read.
    let whole = $bundle({"src/inlined.nr": Inlined})
    check members(recording(), judgedBy(both, [whole])).len == 0
    let twice = """{"sources": {"src/inlined.nr": {"content": "another text"}, """ &
      whole["{\"sources\":{".len .. ^1]
    check parseJson(twice) == parseJson(whole)
    for refused in [twice, "/* another text */" & whole, whole & "\0another text", whole[0 .. ^3],
                    """{"sources": {}}""", """{"sources": {"src/other.nr": {"content": " \n"}}}"""]:
      var refs: ValueReferences
      var lines = initHashSet[string]()
      check refs.addSourceBundle(lines, refused).len > 0
      check refs.files.unread
      check members(recording(), judgedBy(both, [refused])) == @["paths"]
      # One that is whole, before it or after it, does not speak for it.
      check members(recording(), judgedBy(both, [whole, refused])) == @["paths"]
      check members(recording(), judgedBy(both, [refused, whole])) == @["paths"]

  test "a step of the withheld class in the file: refused, whatever the bundles hold":
    var f = recording()
    f.stepPath = @[1, 1, 2, 0]
    check members(f, judgedBy(both, bundle({"src/inlined.nr": Inlined}))) == @["steps", "paths"]

  test "the step map, events and values are judged as before":
    var f = recording()
    f.stepMapPaths = @[2]
    check members(f, judgedBy(both)) == @["step-map"]
    f = recording()
    f.events = @["see src/inlined.nr"]
    check members(f, judgedBy(both)) == @["events"]
    f = recording()
    f.valueTexts = @[ValueText(record: 2, call: -1, at: "record 2", text: "src/inlined.nr")]
    check members(f, judgedBy(both)) == @["values"]

  test "the records are the library's bytes: UTF-16 units, one more per line, the last line":
    # "ab", a clef (two UTF-16 units) and the empty text after the last newline: columns
    # 3, 3 and 1, stored as the changes 3, 0 and -2 in zigzag, which are 6, 0 and 3.
    check publishedPathRecords("a", "ab\n\xF0\x9D\x84\x9E\n") ==
      @["a", "\x01a\x03", "\x01a\x00", "\x01a\x03\x06\x00\x03"]

  test "the records of a path table cover the member's bytes from end to end, or there are none":
    proc u64s(xs: openArray[int]): seq[byte] =
      for x in xs:
        for k in 0 ..< 8: result.add byte((x shr (8 * k)) and 0xff)
    let dat = bytesOf("/a/b")
    check pathRecordsOf(dat, u64s([0, 2, 4]), 2) == @["/a", "/b"]
    for off in [[0, 2, 3], [1, 2, 4], [0, 5, 4], [0, 3, 2]]:
      check pathRecordsOf(dat, u64s(off), 2).len == 0
    check pathRecordsOf(dat, u64s([0, 4]), 2).len == 0
