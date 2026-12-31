## The container scan searches each distinct text of a container once, and says exactly what it
## said when it searched every one (`scan_judge.nim`, the judgement as it was): the same findings
## in the same order, over the recorded containers and over made-up ones. How often it searches
## is counted, not timed.
##
## The recorded containers are not in git (`client/fixtures/chain/README.md`): without them that
## one test is SKIPPED, never passed.

import std/[algorithm, json, os, random, sets, strutils, tables, unittest]
import results
import codetracer_ctfs/compact
import ../src/blocktracer/verify/[container_scan, private_paths, upstream_paths]
import scan_judge

const Root = currentSourcePath().parentDir.parentDir
let (patterns, patternsWhy) = loadPrivatePathPatterns(Root / "tools/chain/private-path-patterns.json")
let (allow, allowWhy) = loadUpstreamAllowlist(Root / "tools/chain/private-path-allowlist.json")
doAssert patternsWhy.len == 0 and allowWhy.len == 0, patternsWhy & allowWhy

const Digest = "0123456789abcdfghijklmnpqrsvwxyz"
let planted = {
  # One text for each pattern of the file, and beside it one of the same length that holds none.
  "home-linux": ("x /home/example-user", "x_/home/example-user"),
  "home-macos": ("/Users/example-user", "/users/example-user"),
  "home-windows": ("C:\\Users\\example", "C:\\Usage\\example"),
  "home-root": ("at /root/x", "at_/root/x"),
  "nix-store": ("/nix/store/" & Digest & "-x", "/nix/stare/" & Digest & "-x"),
  "guix-store": ("/gnu/store/" & Digest & "-x", "/gnu/store/" & Digest & "/x"),
  "build-dir": (" /build/src/a.nr", "./rebuild/src/a.n"[0 .. 15]),
  "nix-var": ("(/nix/var/log)", "(/nix/bar/log)"),
}.toTable

proc bytesOf(s: string): seq[byte] =
  for c in s: result.add byte(c)

proc addValue(f: var ContainerFacts, text: string) =
  let i = f.valueTexts.len
  f.valueTexts.add ValueText(record: i, call: -1, at: "record " & $i & ", value of variable #0", text: text)

proc subjects(): seq[ScanSubject] =
  result.add ScanSubject(txHash: "0x1", recorderId: "aztec-avm", privatePaths: patterns)
  var s = ScanSubject(txHash: "0x1", recorderId: "aztec-avm", privatePaths: patterns)
  s.classOfAddress["0xa"] = "0xc1"; s.withheld.incl "0xc1"
  s.classOfAddress["0xb"] = "0xc2"; s.shown.incl "0xc2"
  s.references.paths = @["src/secret.nr"]
  s.references.names = @["Foo::secret"]
  s.references.sourceLines = @["let hidden = compute(1);"]
  result.add s

proc differences(f: ContainerFacts): tuple[found: int, different: seq[string]] =
  ## Both judgements of `f` beside the judge's: how many findings, and where they differ.
  proc hold(now, before: seq[ScanFinding], r: var tuple[found: int, different: seq[string]]) =
    r.found += now.len
    if now != before: r.different.add "now " & $now & "\nbefore " & $before
  hold(container_scan.privatePathFindings(f, patterns, allow), scan_judge.privatePathFindings(f, patterns, allow), result)
  for s in subjects():
    hold(container_scan.withheldDebugFindings(f, s), scan_judge.withheldDebugFindings(f, s), result)

template sameAsBefore(f: ContainerFacts, what: string): int =
  ## A template, so that a difference fails the test it stands in and not the run alone.
  let d = differences(f)
  checkpoint what
  check d.different == newSeq[string]()
  d.found

suite "the matcher and its judge":
  test "every pattern of the file has a planted text, and its twin of the same length holds none":
    check patterns.patterns.len == planted.len
    for p in patterns.patterns:
      let (bad, good) = planted[p.name]
      check bad.len == good.len
      check container_scan.privatePathShape(bad, patterns) == "pattern " & p.name
      check container_scan.privatePathShape(good, patterns) == ""

  test "it says the same of every text one character away from a planted one":
    for name, (bad, good) in planted:
      for text in [bad, good]:
        for i in 0 .. text.high:
          for c in [text[i], '/', '\\', ':', '\0', 'x', '-', '\xff']:
            var t = text
            t[i] = c
            check container_scan.privatePathShape(t, patterns) == scan_judge.privatePathShape(t, patterns)
          let cut = text[0 ..< i] & text[i + 1 .. ^1]
          check container_scan.privatePathShape(cut, patterns) == scan_judge.privatePathShape(cut, patterns)

  test "what a match needs: groups, repetitions, classes and alternatives":
    # The patterns of the file are plainer than these. Each has a text that it matches.
    var seed = 11
    for (regex, matching) in {"ab|cb": "xcb", "a(?:b|cb)d": "qacbd", "x+y?z": "xxz", "x{0,3}y": "y", "(?:ab){2}": "cababc",
                              "(?:ab)*c": "c", "[ab]c": "zbc", "a.c$": "dabc", "^q|rq": "arq", "a(?:|b)c": "ac", "ab{0}c": "ac",
                              "a(?:b(?:c|d)|x)y": "abdy", "a\\xe9b": "a\xe9b", "(?:a|b)(?:c|a)": "ba"}:
      let doc = %*{"format": PrivatePathPatternsFormat, "patterns": [{"name": "p", "regex": regex, "description": "d"}]}
      let (ps, why) = parsePrivatePathPatterns($doc, "test")
      check why == ""
      check private_paths.firstMatching(ps, matching) == "p" and scan_judge.firstMatching(ps, matching) == "p"
      inc seed
      var rng = initRand(seed)
      for _ in 0 ..< 400:
        var t = ""
        for _ in 0 ..< rng.rand(6): t.add "abcdqrxyz\xe9"[rng.rand(9)]
        check private_paths.firstMatching(ps, t) == scan_judge.firstMatching(ps, t)

suite "the same findings as before":
  test "each planted text, alone and repeated, in every place a container holds text":
    var found = 0
    for name, (bad, good) in planted:
      for text in [bad, good]:
        for times in [1, 5]:
          var fs: array[9, ContainerFacts]
          for k in 0 ..< times:
            fs[0].functions.add text
            fs[1].paths.add text
            fs[2].varnames.add text
            fs[3].types.add text
            fs[4].events.add text
            fs[5].addValue "clean " & $k
            fs[5].addValue text
            fs[6].metaTexts.add ("meta.workdir", text)
            fs[8].sourceViewPaths.add 0
            fs[8].sourceViewTexts.add (0, text)
          fs[7].rawMembers = @[CompactMember(name: "values.dat", payload: bytesOf("\1" & repeat(good & "\0" & text & "\2", times)))]
          for i, f in fs: found += sameAsBefore(f, name & " in place " & $i & ", " & $times & " times")
    check found > planted.len * 2 * 9

  test "an upstream path in the path table, its bytes, and a copy beside it":
    var ups: seq[string]
    for p in allow.entries[0].paths: ups.add p
    ups.sort()
    let up = ups[0]
    for more in ["\0", "^/home/example-user/x", "|" & up]:
      var f = ContainerFacts(paths: @["/aztec/0x1.avm", up], pathTextRanges: @[(-1, -1), (1, 1 + up.len)])
      f.rawMembers = @[CompactMember(name: "paths.dat", payload: bytesOf("|" & up & more))]
      f.addValue up
      check sameAsBefore(f, "upstream " & more.escape) > 0

  test "made-up containers: many repeated texts, many distinct ones, and both":
    var rng = initRand(20261231)
    var pool: seq[string]
    for name, (bad, good) in planted: pool.add [bad, good]
    pool.sort()          # a table's own order is not this test's business
    pool.add ["", "0x00", "src/secret.nr", "in src/secret.nr:3", "Foo::secret", "a Foo::secret(1)", "let hidden = compute(1);", "\xff\0/"]
    for round in 0 ..< 60:
      var f = ContainerFacts(functions: @["<toplevel>", "enqueued-call-0", "Foo::bar"], paths: @["/aztec/0x1.avm", "src/other.nr"])
      let distinctShare = [0, 10, 50, 100][round mod 4]
      var bytes = ""
      for i in 0 ..< 400:
        let text = if rng.rand(99) < distinctShare: "value " & $rng.rand(1_000_000) & (if rng.rand(9) == 0: " /root/" & $i else: "")
                   else: pool[rng.rand(pool.high)]
        f.addValue text
        f.stepPath.add rng.rand(1)
        if i mod 7 == 0: f.events.add text
        bytes.add text & "\0"
      f.calls = @[ContainerCall(function: "enqueued-call-0", address: "0xa", entryStep: 0, exitStep: 199, depth: 0),
                  ContainerCall(function: "Foo::bar", address: "0xb", entryStep: 200, exitStep: 399, depth: 0)]
      f.valueTexts.add ValueText(record: -1, call: 0, at: "call 0, argument #0", text: pool[round mod pool.len])
      f.rawMembers = @[CompactMember(name: "values.dat", payload: bytesOf(bytes)), CompactMember(name: "events.dat", payload: bytesOf(bytes & bytes))]
      check sameAsBefore(f, "round " & $round) > 0

  test "the printable runs of a member: each once, in the order of their first place":
    let s = bytesOf("second run\0first run\0second run\0short\0third run\0first run")
    check container_scan.rawStrings(s) == @["second run", "first run", "third run"]
    check container_scan.rawStrings(s) == scan_judge.rawStrings(s)

  test "every recorded container of the repository":
    var files: seq[string]
    for p in walkDirRec(Root / "client/fixtures/chain"):
      if p.endsWith(".ct"): files.add p
    files.sort()
    if files.len == 0:
      echo "    no recorded container is here (package fixture-recordings)"
      skip()
    else:
      var judged = 0
      var older: seq[string]
      for p in files:
        let facts = decodeContainerFacts(readFile(p))
        if facts.isErr:                   # no container of today's version: named, not passed over
          older.add p.extractFilename & ": " & facts.error
          continue
        var f = facts.get
        # The judge searches every text, so a long recording would take it minutes: the first
        # 500 values and the first 20,000 bytes of a member. The scan itself has no such limit.
        if f.valueTexts.len > 500: f.valueTexts.setLen 500
        for m in f.rawMembers.mitems:
          if m.payload.len > 20_000: m.payload.setLen 20_000
        check sameAsBefore(f, p) >= 0
        f.addValue "/home/example-user/x"
        check sameAsBefore(f, p & ", planted") > 0
        inc judged
      echo "    ", judged, " of ", files.len, " recorded containers"
      for o in older: echo "    not judged: ", o
      check judged > 0

suite "each distinct text is searched once":
  proc searches(f: ContainerFacts, s: ScanSubject): tuple[private, withheld: int] =
    patternSearches = 0
    discard container_scan.privatePathFindings(f, patterns, allow)
    result.private = patternSearches
    patternSearches = 0
    discard container_scan.withheldDebugFindings(f, s)
    result.withheld = patternSearches

  test "20,000 steps that repeat three texts cost three searches in each judgement":
    var f: ContainerFacts
    for i in 0 ..< 20_000: f.addValue ["one", "two", "/home/example-user/x"][i mod 3]
    let n = searches(f, subjects()[0])
    check n.private == 3
    check n.withheld == 3
    check container_scan.privatePathFindings(f, patterns, allow)[0].what.startsWith("6666 private-path-shaped")

  test "a text of the values and of a member's bytes is one text":
    var f: ContainerFacts
    for i in 0 ..< 100: f.addValue "text number " & $(i mod 10)
    f.rawMembers = @[CompactMember(name: "calls.dat", payload: bytesOf(repeat("text number 1\0text number 2\0", 500)))]
    check searches(f, subjects()[0]).private == 10

  test "as many distinct texts, as many searches: none is left out":
    var f: ContainerFacts
    for i in 0 ..< 5000: f.addValue "text number " & $i
    let n = searches(f, subjects()[0])
    check n.private == 5000
    check n.withheld == 5000

  test "a private text is found again however many texts came before it":
    var f: ContainerFacts
    for i in 0 ..< 20_000: f.addValue "text number " & $i
    for again in 1 .. 2:
      for i in 0 ..< 1000: f.addValue "/root/" & $i
    check container_scan.privatePathFindings(f, patterns, allow)[0].what.startsWith("2000 private-path-shaped text(s), first: record 20000,")
    check container_scan.withheldDebugFindings(f, subjects()[0])[0].what.startsWith("2000 private-path-shaped")
