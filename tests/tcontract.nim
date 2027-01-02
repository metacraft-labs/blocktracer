## Conformance test suite for the M5b data contract and the M5c demo generator.
##
## Covers the milestone verification points:
##   - M5c test_demo_tree_satisfies_the_contract
##   - M5c test_demo_aztec_private_half_is_absent_not_missing
##   - M5c e2e_demo_tree_is_walkable_from_current_json
##   - M5c test_demo_output_is_deterministic
##   - M5b test_contract_conformance_fixture_validates (negative cases)
##   - M5b test_both_producers_satisfy_one_contract (demo + a hand-built EVM tree)

import std/[unittest, os, json, strutils, algorithm, sha1, sequtils, tables, sets, unicode, times]
import ../src/blocktracer/contract/[blake3, model, version, ids, searchidx, entrypage,
                                   accepted]
import ../client/src/viewmodel/search_shapes
import ../src/blocktracer/validator
import ../src/blocktracer/demo/generator
import ../src/blocktracer/contract/container_encoding
import ../src/blocktracer/publish/[cache_policy, encoding]
import ./runtmp

# The synthetic demo tree's slug. It is no longer `aztec`: that slug is the Aztec
# MAINNET's, served at blocktracer.org/aztec, and the fixture moved off it.
const DemoChain = "demo"

proc synthHash(seed, kind: string, n: int): string =
  "0x" & toLowerAscii($secureHash(seed & "|" & kind & "|" & $n))[0 .. 39]
proc synthAddr(seed, kind: string, n: int): string =
  "0x" & toLowerAscii($secureHash(seed & "|addr|" & kind & "|" & $n))[0 .. 39]

# The REAL `noir_space_ship` trace: a CTFS container recorded by `nargo trace`
# (see fixtures/trace/noir_space_ship/README.md), plus the Noir sources the
# generator publishes as content-addressed source bundles.
const fixtureDir = currentSourcePath().parentDir.parentDir / "fixtures" / "trace" / "noir_space_ship"
const fixture = fixtureDir / "zk_shields.ct"
const sourcesDir = fixtureDir / "sources"

proc tmp(name: string): string =
  result = testRunDir("blocktracer-test-") / name
  removeDir result
  createDir result

proc listFiles(dir: string): seq[string] =
  for p in walkDirRec(dir):
    result.add p.relativePath(dir)
  result.sort()

proc writeJsonNl(path: string, node: JsonNode) =
  createDir parentDir(path)
  writeFile(path, node.pretty & "\n")

suite "M5c — demo tree conformance":
  let outDir = tmp("demo")
  let seed = "test-seed-1"
  let nTx = generate(DemoConfig(outDir: outDir, seed: seed, traceFixturePath: fixture, traceSourcesDir: sourcesDir))

  test "the generator emits ten transactions":
    # Eight until VD.6 added txI and txJ, the two subjects §7.0's third row
    # (`absent`, `unsupported`) had never had — see `demo/generator.nim`.
    check nTx == 10

  test "the demo tree validates against the contract (walkable, no dangles)":
    let errs = validateTree(outDir)
    if errs.len > 0:
      for e in errs: echo "  ERR ", e
    check errs.len == 0

  test "the Aztec private half is absent-with-reason, not a failed fetch":
    # txB is the private+public split at block 101, index 0.
    let h = "0x" & toLowerAscii($secureHash(seed & "|tx|1"))[0 .. 39]
    let sh = shardKeyFor("hex", h)
    let ov = parseFile(outDir / "d" / DemoChain / "ts" / "1" / sh / h & ".json")
    check "executions" in ov
    var sawAbsent, sawReady = false
    for e in ov["executions"]:
      if e["selector"].getStr == "private":
        check e["availability"].getStr == "absent"
        check e["reason"].getStr.len > 0
        check "bytes" notin e            # never a container for the private half
        sawAbsent = true
      elif e["selector"].getStr == "public":
        check e["availability"].getStr == "ready"
        sawReady = true
    check sawAbsent and sawReady

  test "immutable facts carry no mutable interpretation":
    let h = "0x" & toLowerAscii($secureHash(seed & "|tx|1"))[0 .. 39]
    let facts = parseFile(outDir / "d" / DemoChain / "tx" / shardKeyFor("hex", h) / h & ".json")
    for forbidden in ["trace", "validation", "finality", "canonical"]:
      check forbidden notin facts

  test "a divergent verdict and an onDemand tx are both represented":
    # txC divergent (block 101 idx1), txD onDemand (block 102 idx0)
    let hc = "0x" & toLowerAscii($secureHash(seed & "|tx|2"))[0 .. 39]
    let hd = "0x" & toLowerAscii($secureHash(seed & "|tx|3"))[0 .. 39]
    let ovc = parseFile(outDir / "d" / DemoChain / "ts" / "1" / shardKeyFor("hex", hc) / hc & ".json")
    let ovd = parseFile(outDir / "d" / DemoChain / "ts" / "1" / shardKeyFor("hex", hd) / hd & ".json")
    check ovc["trace"]["availability"].getStr == "divergent"
    check ovd["trace"]["availability"].getStr == "onDemand"

  # ── §14's degraded subjects, and §8's fifth event kind, as DATA ───────────
  #
  # Three named capture views could not be graded because the tree held no
  # instance of what they are named for: `debugger--event-log` needs a revert,
  # `debugger--truncated` needs `execution.truncated`, and `tx-detail--dense`
  # needs a SECOND transaction with no session (the first is `tx-detail`'s own
  # subject). The renderers were already right in all three cases; only the data
  # was missing. These checks are what stop it going missing again — each one
  # fails if its subject is absent rather than passing over a tree without it.

  proc manifestFor(outDir, tx: string): JsonNode =
    for p in walkDirRec(outDir / "t"):
      if p.extractFilename != "manifest.json": continue
      let m = parseFile(p)
      if m["tx"].getStr == tx: return m
    nil

  proc factsFor(outDir, tx: string): JsonNode =
    parseFile(outDir / "d" / DemoChain / "tx" / shardKeyFor("hex", tx) / tx & ".json")

  proc overlayFor(outDir, tx: string): JsonNode =
    parseFile(outDir / "d" / DemoChain / "ts" / "1" / shardKeyFor("hex", tx) / tx & ".json")

  test "one transaction REVERTED, and its trace is published and undisputed":
    # `debugger--event-log`'s fifth entry kind. The pane appends `evRevert` off
    # the outcome, so without a reverted transaction it renders four of five and
    # correctly refuses to dress txB's `partial` split up as a revert.
    let h = synthHash(seed, "tx", 5)
    let facts = factsFor(outDir, h)
    check facts["outcome"]["overall"].getStr == "reverted"
    # Quantified, not asserted: a revert with no reason gives the metadata pane
    # a label and nothing to put under it.
    check facts["outcome"]["reason"].getStr.len > 0
    # A revert is an outcome, not a recording fault — the session must still
    # OPEN on it, or the event log has no surface to render the revert on.
    check overlayFor(outDir, h)["trace"]["availability"].getStr == "ready"
    check manifestFor(outDir, h)["validation"]["status"].getStr == "match"
    # Exactly one, so the count is a fact a reader can rely on rather than a
    # lower bound that would still pass if a later change made every tx revert.
    var reverted = 0
    for p in walkDirRec(outDir / "d" / DemoChain / "tx"):
      if parseFile(p)["outcome"]["overall"].getStr == "reverted": inc reverted
    check reverted == 1

  test "one recording hit the profile's budget — `execution.truncated`":
    # `debugger--truncated`'s subject. §14's banner is rendered from this flag by
    # `ssr.debugSessionFor`; nothing published it before.
    let h = synthHash(seed, "tx", 6)
    let m = manifestFor(outDir, h)
    check m["execution"]["truncated"].getBool
    # …and it is the ONLY one, so `debugger--truncated` and the plain debugger
    # views cannot both be photographing a truncated session.
    var truncated: seq[string]
    for p in walkDirRec(outDir / "t"):
      if p.extractFilename != "manifest.json": continue
      let mm = parseFile(p)
      if mm["execution"]["truncated"].getBool: truncated.add mm["tx"].getStr
    check truncated == @[h]
    # The transaction SUCCEEDED. Truncation is a fact about the recording, and a
    # truncated recording is precisely one whose ending is missing — so it must
    # not also be the transaction whose terminal event the event log renders.
    check factsFor(outDir, h)["outcome"]["overall"].getStr == "succeeded"
    check factsFor(outDir, h)["outcome"]["overall"].getStr !=
          factsFor(outDir, synthHash(seed, "tx", 5))["outcome"]["overall"].getStr

  test "a SECOND transaction has no session, and it is the densest one":
    # `tx-detail--dense`. After Page-Descriptions §7.0 the metadata page is
    # served only where there is no session, so a dense metadata page needs a
    # second traceless transaction — capturing the first one twice would answer
    # VD.4's extreme-content verification with a duplicate of `tx-detail`.
    var traceless: seq[string]
    for p in walkDirRec(outDir / "d" / DemoChain / "ts"):
      let ov = parseFile(p)
      if "trace" in ov and ov["trace"]["availability"].getStr == "onDemand":
        traceless.add ov["tx"].getStr
    check traceless.len == 2
    let dense = factsFor(outDir, synthHash(seed, "tx", 7))
    let plain = factsFor(outDir, synthHash(seed, "tx", 3))
    check synthHash(seed, "tx", 7) in traceless
    check synthHash(seed, "tx", 3) in traceless
    # Dense on every axis the view's must-show names, and dense RELATIVE to the
    # other traceless transaction — which is the comparison a reviewer makes,
    # and the one a fixed threshold would not survive a reseed of.
    check dense["roles"].len > plain["roles"].len
    check dense["roles"].len >= 5
    check dense["cost"].len > plain["cost"].len
    check dense["cost"].len >= 5
    check dense["payload"]["raw"].getStr.len > plain["payload"]["raw"].getStr.len
    check dense["payload"]["raw"].getStr.len > 1000
    # Every role a DISTINCT address, or "many roles" is one address repeated.
    var addrs: seq[string]
    for r in dense["roles"]: addrs.add r["address"].getStr
    check addrs.deduplicate.len == addrs.len

  test "the new subjects sit in the OLDEST block, so no capture view re-points":
    # `tools/capture/lib/entities.mjs` walks transactions newest block first and
    # every debugger view pins its subject with `txWithAvailability(...)` — "the
    # FIRST transaction whose trace is ready", and so on. A new ready
    # transaction in block 102 would therefore become `readyTx` and silently
    # move the flagship `debugger` view, `tx-detail--session` and four pane
    # views onto a different session, superseding every review recorded against
    # them. This asserts the placement that stops that, in the same order the
    # harness walks.
    for n in [5, 6, 7]:
      check factsFor(outDir, synthHash(seed, "tx", n))["order"]["height"].getInt == 100
    var firstReady = ""
    for height in [102, 101, 100]:
      let bh = synthHash(seed, "block", height)
      for tx in parseFile(outDir / "d" / DemoChain / "block" / bh & ".json")["transactions"]:
        let h = tx.getStr
        let ov = overlayFor(outDir, h)
        let execs = if "trace" in ov: @[ov["trace"]] else: ov["executions"].getElems
        if firstReady.len == 0 and execs.anyIt(it["availability"].getStr == "ready") and
           not execs.anyIt(it{"reconstructed"}.getBool):
          firstReady = h
    # txB, the private/public split at block 101 — unchanged by this milestone.
    check firstReady == synthHash(seed, "tx", 1)

suite "M5c — the published traces are the real noir_space_ship execution":
  # These tests exist because a well-formed but WRONG container passes every
  # structural check in the validator: `container.bytes`/`hash` describe whatever
  # bytes are there, so a stand-in from a different program validates perfectly.
  # The only way to catch that is to assert on the container's own contents.
  let outDir = tmp("realtrace")
  discard generate(DemoConfig(outDir: outDir, seed: "test-seed-1",
                              traceFixturePath: fixture,
                              traceSourcesDir: sourcesDir))

  proc containers(): seq[string] =
    for p in walkDirRec(outDir / "t"):
      if p.extractFilename == "trace.ct": result.add p
    result.sort()

  test "every published container really is the noir_space_ship program":
    let cs = containers()
    # txA, txB-public, txC-divergent, txE-reconstructed, txF-reverted,
    # txG-truncated. Every published execution carries the SAME real container:
    # the demo tree varies the chain facts and the published verdicts around it,
    # never the bytes.
    check cs.len == 6
    let want = readFile(fixture)
    for c in cs:
      let got = readFile(c)
      # Byte-identical to the prepared `nargo trace` output — not merely the same
      # size, and not a re-encoding.
      check got == want
      # CTFS container magic (`c0 de 72 ac`), so this is a real container and not
      # a JSON blob that happens to sit at the right path.
      check got.len > 4
      check got[0] == '\xC0' and got[1] == '\xDE'
      check got[2] == '\x72' and got[3] == '\xAC'
      # The program's own identifiers are interned in the container. `factorial`
      # (the old stand-in) has none of these, so this assertion is what would
      # have failed while the stand-in was in place.
      for marker in ["zk_shields", "src/main.nr", "src/shield.nr",
                     "iterate_asteroids", "remaining_shield"]:
        check marker in got

  test "the manifests describe the real container, not invented numbers":
    # `truncated` is the ONE field in `execution` that is a published claim
    # rather than a measurement of the container, and it is deliberately checked
    # here rather than exempted: `steps` and `frames` stay at the container's
    # real 1315/81 on the truncated manifest too. A manifest that shrank them to
    # look truncated would be describing a container that is not the one beside
    # it, which is exactly the "well-formed but wrong" failure this suite exists
    # to catch. What `truncated` says is where the recording STOPS — the
    # profile's budget rather than the program's end — and that is demo data in
    # the same way `validation: divergent` over the same completed container
    # already is.
    var seen = 0
    var truncatedSeen = 0
    for p in walkDirRec(outDir / "t"):
      if p.extractFilename != "manifest.json": continue
      inc seen
      let m = parseFile(p)
      # ct-print --summary on fixtures/trace/noir_space_ship/zk_shields.ct.
      #
      # MOVED when that fixture was re-recorded at the 2026-10 trace-format
      # revision, and both numbers are the re-reading rather than a relaxation:
      #
      #   frames 80 -> 81   the 2026-10 writer wraps every recording in a
      #                     synthetic `<toplevel>` frame at depth 0 whose only
      #                     child is `main`. The program did not gain a call.
      #   bytes 147456 -> 102400   the writer's LAYOUT moved. `steps` did not,
      #                     which is what says the recording did not.
      #
      # The previous container was at container version 4 / `meta.dat` schema 3
      # and the current reader refused it outright, so this re-recording is what
      # made the fixture readable at all. These two assertions going red is the
      # mechanism `generator.nim` documents working as intended.
      #
      #   bytes 102400 -> 732258   the fixture moved to CTFS §1e's COMPACT
      #                     PROFILE (container version 6), whose members are
      #                     stored INFLATED — §1f replaces each zstd frame with
      #                     its content. §1e states the direction outright: "a
      #                     compact container can be substantially LARGER at
      #                     rest than a full container of the same recording,
      #                     where per-member zstd has already run." Growing is
      #                     the profile working, not a regression.
      #
      # AND THE RECORDING IS UNCHANGED, which is what makes that a renumbering
      # rather than a relaxation: `steps` is still 1315 and `frames` still 81,
      # and the assertion above this constant holds the manifest to the
      # fixture's own length independently of any constant at all. If the
      # recording HAD changed, those three would not have stayed put.
      check m["execution"]["steps"].getInt == 1315
      check m["execution"]["frames"].getInt == 81
      check m["execution"]["languages"].getElems.mapIt(it.getStr) == @["noir"]
      check m["execution"]["sourceLevel"].getBool
      check m["container"]["bytes"].getInt == readFile(fixture).len
      check m["container"]["bytes"].getInt == 732257
      # ── AND THIS TREE IS AN IDENTITY TREE, SO IT SAYS NOTHING AT REST ────
      #
      # `generator.nim` omits `encoding`, `storedBytes` and `storedHash`
      # ENTIRELY under `ceIdentity`, "so a tree published without
      # pre-compression is byte-identical to one published before CCP-6". That
      # is a contract, not an accident, and it is asserted here rather than
      # left as a thing the absence of an assertion happens to allow. The
      # matching half — a brotli tree carrying all three — is the test below.
      check not m["container"].hasKey("encoding")
      check not m["container"].hasKey("storedBytes")
      check not m["container"].hasKey("storedHash")
      if m["execution"]["truncated"].getBool: inc truncatedSeen
    check seen == 6
    # Exactly one truncated recording, and therefore five that are not: the
    # §14 banner has a subject, and it is not on every session.
    check truncatedSeen == 1

  test "a brotli tree carries all three of CTFS §1e's figures, and moves none of them":
    # THE OTHER HALF OF THE CONTRACT ABOVE. That tree is `ceIdentity` and must
    # say nothing about bytes at rest; this one is `ceBrotli` — what
    # `static_export.nim`'s `PublishedEncoding` publishes — and must say all
    # three.
    #
    # §1e: "Three figures — at rest, on the wire, and as the loader sees it —
    # are what a publisher needs, and conflating any two of them is how a size
    # argument goes wrong." The conflation this pins is the one that already
    # happened once, in `check-freshness`'s F4: an object at rest read as the
    # container, which reported twenty-five unchanged recordings as changed.
    #
    # THE INVARIANT IS THAT THE RAW FIGURES DO NOT MOVE. Encoding for rest is a
    # transport decision, and a transport decision that changed what the
    # manifest says about the CONTAINER would be the defect. So the two trees
    # are generated from the same seed and the same fixture and their `bytes`
    # and `hash` are compared directly, rather than each being checked against
    # a constant that could drift with them.
    let brDir = tmp("realtrace-br")
    discard generate(DemoConfig(outDir: brDir, seed: "test-seed-1",
                                traceFixturePath: fixture,
                                traceSourcesDir: sourcesDir,
                                containerEncoding: ceBrotli))
    var seenBr = 0
    for p in walkDirRec(brDir / "t"):
      if p.extractFilename != "manifest.json": continue
      inc seenBr
      let m = parseFile(p)
      let c = m["container"]
      # As the loader sees it — unchanged from the identity tree.
      var plain: JsonNode = nil
      for q in walkDirRec(outDir / "t"):
        if q.extractFilename != "manifest.json": continue
        let pm = parseFile(q)
        if pm["tx"].getStr == m["tx"].getStr: plain = pm["container"]; break
      check plain != nil
      check c["bytes"].getInt == plain["bytes"].getInt
      check c["hash"].getStr == plain["hash"].getStr
      check c["bytes"].getInt == readFile(fixture).len
      # At rest — declared, smaller, and a different object.
      check c["encoding"].getStr == "br"
      check c["storedBytes"].getInt > 0
      check c["storedBytes"].getInt < c["bytes"].getInt
      check c["storedHash"].getStr.startsWith("sha1:")
      check c["storedHash"].getStr != c["hash"].getStr
      # AND THE FILE ON DISK IS THE OBJECT THE MANIFEST DESCRIBES, not the
      # container. A manifest can declare anything; this is the one assertion
      # that holds it to the bytes beside it.
      let onDisk = readFile(p.parentDir / "trace.ct")
      check onDisk.len == c["storedBytes"].getInt
      check contentHashSha1(onDisk) == c["storedHash"].getStr
      # BROTLI, not merely something that differs. Without this the three
      # assertions above are satisfied by any smaller byte string with a
      # matching hash recorded beside it — "it is compressed" would be a claim
      # nothing checked. The round-trip is the claim.
      let back = decodeContainer(onDisk, ceBrotli)
      check back.ok
      check back.data.len == c["bytes"].getInt
      check contentHashSha1(back.data) == c["hash"].getStr
      check back.data == readFile(fixture)
    check seenBr == 6

  test "the overlay advertises the container's true size":
    # The client picks its fetch strategy from this number before it has the
    # object, so a stale value mis-sizes the request.
    let want = readFile(fixture).len
    var checkedAny = false
    for p in walkDirRec(outDir / "d" / DemoChain / "ts"):
      let ov = parseFile(p)
      var traces: seq[JsonNode]
      if "trace" in ov: traces.add ov["trace"]
      if "executions" in ov:
        for e in ov["executions"]: traces.add e
      for t in traces:
        if t{"availability"}.getStr in ["ready", "divergent"]:
          check t["bytes"].getInt == want
          checkedAny = true
    check checkedAny

  test "each manifest names a source bundle that resolves to real Noir source":
    # The container carries no source text (ct-print reports `source_views: []`),
    # so without this edge the debugger steps through code it cannot display.
    var checkedAny = false
    for p in walkDirRec(outDir / "t"):
      if p.extractFilename != "manifest.json": continue
      let m = parseFile(p)
      check m["sourceBundles"].len == 1
      for codeHash, idNode in m["sourceBundles"]:
        let cur = parseFile(outDir / "src" / DemoChain / codeHash / "current.json")
        check cur["sourceBundleId"].getStr == idNode.getStr
        let bundle = parseFile(outDir / cur["bundle"].getStr)
        check bundle["codeHash"].getStr == codeHash
        check bundle["language"].getStr == "noir"
        # The bundle must cover the paths the CONTAINER interns, or a step
        # resolves to a file the viewer does not have. `std/lib.nr` is the Noir
        # stdlib and is legitimately absent.
        for path in ["src/main.nr", "src/shield.nr"]:
          check path in bundle["sources"]
          check bundle["sources"][path]["content"].getStr.len > 0
        # Real source, not a placeholder.
        check "iterate_asteroids" in bundle["sources"]["src/shield.nr"]["content"].getStr
        check "mod shield;" in bundle["sources"]["src/main.nr"]["content"].getStr
        checkedAny = true
    check checkedAny

  test "the bundle id is the content hash of the bytes actually published":
    var checkedAny = false
    for p in walkDirRec(outDir / "src"):
      if p.extractFilename == "current.json": continue
      let body = readFile(p)
      let cur = parseFile(p.parentDir / "current.json")
      check cur["sourceBundleId"].getStr == contentHashSha1(body)
      checkedAny = true
    check checkedAny

suite "M5c — determinism":
  ## The property that makes the demo tree a usable regression fixture: the same
  ## seed produces a byte-identical tree AND byte-identical `.ct` containers.
  ## Verified by DIFFING the trees, never by asserting a recorded hash — a hash
  ## constant is a number somebody updates when it goes red.
  let a = tmp("det-a")
  let b = tmp("det-b")
  let other = tmp("det-other")
  discard generate(DemoConfig(outDir: a, seed: "same", traceFixturePath: fixture, traceSourcesDir: sourcesDir))
  discard generate(DemoConfig(outDir: b, seed: "same", traceFixturePath: fixture, traceSourcesDir: sourcesDir))
  discard generate(DemoConfig(outDir: other, seed: "different", traceFixturePath: fixture, traceSourcesDir: sourcesDir))

  test "the same seed produces a byte-identical tree, containers included":
    let fa = listFiles(a)
    check fa == listFiles(b)
    # A floor on the comparison, so this cannot pass over a tree the generator
    # failed to write. Without it the whole suite reduces to `@[] == @[]`, which
    # is the shape of a check that passes when its subject is absent.
    check fa.len >= 61
    check fa.anyIt(it.endsWith(".ct"))
    var compared = 0
    for rel in fa:
      check readFile(a / rel) == readFile(b / rel)
      inc compared
    check compared == fa.len

  test "a DIFFERENT seed produces a different tree — the check is not vacuous":
    # The negative control. "Byte-identical" is only evidence of determinism if
    # the generator is capable of producing something else; a generator that
    # ignored its seed entirely would pass the test above perfectly.
    let fa = listFiles(a)
    let fo = listFiles(other)
    check fa.len >= 61
    check fo.len >= 61
    # Nearly every path in the tree is hash-addressed, so the seed moves the
    # paths themselves. The two file LISTS are not merely different — they
    # barely overlap, and the handful that do are the fixed-name objects
    # (`registry/…`, `index.html`, `d/aztec/current.json`, the generation maps).
    check fa != fo
    check fa.filterIt(it in fo).len < fa.len div 2
    # The file COUNT is deliberately not asserted equal. The hash index emits one
    # `.bin` per OCCUPIED two-hex prefix, so how many shards exist depends on how
    # the seed's hashes collide — 145 at one seed and 146 at another, both
    # correct. A test that demanded equal counts would be asserting a property
    # the design does not have.
    #
    # The fixed-name objects, however, must differ in CONTENT — otherwise the
    # trees could differ only in filenames while publishing identical facts.
    check readFile(a / "d" / DemoChain / "current.json") !=
          readFile(other / "d" / DemoChain / "current.json")
    check readFile(a / "d" / DemoChain / "labels" / "0.json") !=
          readFile(other / "d" / DemoChain / "labels" / "0.json")
    # The containers, however, are the SAME bytes at every seed: they are
    # vendored, not generated, and the seed keys the chain facts around them.
    proc oneContainer(dir: string): string =
      for p in walkDirRec(dir / "t"):
        if p.extractFilename == "trace.ct": return readFile(p)
      ""
    check oneContainer(a).len > 0
    check oneContainer(a) == oneContainer(other)

suite "generated demo recording input identity":
  test "changed supplied program inputs move the immutable artifact address":
    # This checks publication identity over real filesystem input bytes. The
    # producer/cache integration separately re-records the changed Prover input;
    # this test does not pretend the unchanged container is that new execution.
    let work = tmp("program-input-identity")
    defer: removeDir work
    let copied = work / "sources"
    copyDir(sourcesDir, copied)
    let prover = copied / "Prover.toml"
    let original = readFile(prover)
    const seed = "program-input-identity"
    let tx = synthHash(seed, "tx", 0)
    proc identity(outDir: string): tuple[execution, artifact: string] =
      discard generate(DemoConfig(outDir: outDir, seed: seed,
        traceFixturePath: fixture, traceSourcesDir: copied))
      for path in walkDirRec(outDir / "t"):
        if path.extractFilename != "manifest.json": continue
        let manifest = parseFile(path)
        if manifest["tx"].getStr == tx:
          return (manifest["executionInputId"].getStr,
                  manifest["traceArtifactId"].getStr)
      raise newException(ValueError, "the real generated transaction has no artifact")
    let before = identity(work / "before")
    writeFile(prover, original & "\n# changed supplied prover bytes\n")
    let changed = identity(work / "changed")
    check changed.execution != before.execution
    check changed.artifact != before.artifact
    writeFile(prover, original)
    let restored = identity(work / "restored")
    check restored == before
    # Existing three-argument callers describe their own chain capsule; a demo
    # program binding must not change those unrelated real-chain fallback IDs.
    check demoExecutionInputId("chain", "tx", "call") ==
      "sha1:" & toLowerAscii($secureHash("chain\x1ftx\x1fcall"))

suite "M5b — the contract names no producer":
  test "a hand-built EVM-shaped tree validates against the same contract version":
    # A DIFFERENT producer, DIFFERENT chain, DIFFERENT discriminated-union values,
    # validated by the same validator with no producer-specific branch.
    let d = tmp("evm")
    let chain = "eth"
    let recId = "evm"; let recVer = "1.0.0"
    let recBuild = recorderBuildHash(recId, recVer)
    let profH = profileHash("default")
    let traceSchema = "ctfs/v4"
    writeJsonNl(d / "registry" / "chains.v1.json", %*{
      "version": ContractVersion,
      "chains": {chain: {
        "recorder": {"id": recId, "build": recBuild, "version": recVer},
        "profile": {"name": "default", "hash": profH},
        "traceSchema": traceSchema}}})
    let tx = "0xdeadbeef" & repeat("0", 56)
    let blk = "0xabc123" & repeat("0", 58)
    let execId = demoExecutionInputId(chain, tx, "call")
    let facts = TransactionFacts(
      chain: chain,
      id: TxId(kind: tikHash, hash: tx),
      order: TxOrder(kind: tokBlockIndex, obBlock: blk, obHeight: 19_000_000, obIndex: 12),
      outcome: Outcome(overall: ooReverted, reason: "InsufficientBalance()", parts: @[]),
      roles: @[Role(role: "initiator", address: "0x1111" & repeat("0", 36)),
               Role(role: "feePayer", address: "0x2222" & repeat("0", 36))],
      cost: @[Cost(name: "gas", used: "21000", limit: "21000", price: "12",
                   unit: "gas", token: "ETH", refundable: false)],
      payloadRaw: "0xa9059cbb", payloadSelector: "0xa9059cbb",
      payloadTarget: "0x3333" & repeat("0", 36), logs: @[],
      codeEdges: @[], executions: @[Execution(selector: "call", executionInputId: execId)],
      native: %*{"evm": {"type": 2}})
    writeJsonNl(d / "d" / chain / "tx" / shardKeyFor("hex", tx) / tx & ".json", facts.toJson)
    writeJsonNl(d / "d" / chain / "block" / blk & ".json",
      BlockDetail(chain: chain, hash: blk, height: 19_000_000,
        parentHash: "0x00", transactions: @[tx]).toJson)
    writeJsonNl(d / "d" / chain / "g" / "1" / "txstate" / shardKeyFor("hex", tx) / tx & ".json",
      %*{"chain": chain, "tx": tx, "canonical": true, "finality": "finalized"})
    let ov = TraceSelection(chain: chain, tx: tx, hasSingle: true,
      singleTrace: ExecTrace(availability: taReady, bytes: readFile(fixture).len,
        hasValidation: true,
        validation: ValidationSummary(status: vsMatch, strength: 2)))
    writeJsonNl(d / "d" / chain / "ts" / "1" / shardKeyFor("hex", tx) / tx & ".json", ov.toJson)
    # the derived artifact
    # No code edges, so the display decision is the empty one (§2.1a).
    let tid = deriveTraceArtifactId(execId, recId, recBuild, profH, traceSchema,
                                    deriveDisplayDecisionId([]))
    let sh = traceShards(tid)
    let adir = d / "t" / sh.a / sh.b / tid
    createDir adir
    let bytes = readFile(fixture)
    writeFile(adir / "trace.ct", bytes)
    let manifest = TraceManifest(schema: ContractVersion, traceArtifactId: tid,
      executionInputId: execId, chain: chain, tx: tx,
      recorder: RecorderRef(id: recId, build: recBuild, version: recVer),
      profile: ProfileRef(name: "default", hash: profH), sourceBundles: newJObject(),
      container: ContainerRef(file: "trace.ct", bytes: bytes.len, blockSize: 4096,
        hash: contentHashSha1(bytes)),
      execution: ExecutionSummary(steps: 100, frames: 5, truncated: false,
        sourceLevel: true, languages: @["solidity"]),
      validation: ValidationSummary(status: vsMatch, strength: 2),
      validationOracle: "receipt-compare", prestateStrategy: "prestate-trace")
    writeJsonNl(adir / "manifest.json", manifest.toJson)
    # generation root + current pointer
    let summaryRel = "d" / chain / "g" / "1" / "summary.json"
    let heightRel = "d" / chain / "g" / "1" / "height" / "0.json"
    let blocksRel = "d" / chain / "g" / "1" / "blocks" / "0.json"
    let txstateRel = "d" / chain / "g" / "1" / "txstate" / shardKeyFor("hex", tx) / tx & ".json"
    writeJsonNl(d / summaryRel, %*{"chain": chain, "generation": "1",
      "counters": {"blocks": 1, "transactions": 1}, "coverageMode": "eager", "stale": false})
    writeJsonNl(d / heightRel, %*{"chain": chain, "epoch": 0, "heights": {"19000000": blk}})
    writeJsonNl(d / blocksRel, %*{"chain": chain, "epoch": 0, "blocks": [blk]})
    let root = GenerationRoot(contractVersion: ContractVersion, chain: chain,
      generation: "1", traceSelectionVersion: "1",
      artifactSchemaVersion: ArtifactSchemaVersion, summaryPath: summaryRel,
      heightPaths: @[heightRel], blockIndexPaths: @[blocksRel], addrPaths: @[],
      txstatePaths: @[txstateRel])
    let rootPath = d / "d" / chain / "g" / "1" / "root.json"
    writeJsonNl(rootPath, root.toJson)
    writeJsonNl(d / "d" / chain / "current.json", %*{"chain": chain,
      "generation": "1", "traceSelectionVersion": "1",
      "head": {"height": 19000000, "hash": blk},
      "finalized": {"height": 19000000, "hash": blk}})

    let errs = validateTree(d)
    if errs.len > 0:
      for e in errs: echo "  ERR ", e
    check errs.len == 0

    # A root that states no address version is refused, for exactly that reason: the
    # client would look for this trace under the version it derives.
    var unstated = root
    unstated.artifactSchemaVersion = 0
    writeJsonNl(rootPath, unstated.toJson)
    let refused = validateTree(d)
    check refused.len == 1
    check refused.len > 0 and ("the generation root states artifactSchemaVersion 0 (0: none), " &
      "and the client derives this trace's address under version " & $ArtifactSchemaVersion) in $refused[0]

suite "M5c — /idx search indices and HTML entry pages":
  let outDir = tmp("idx")
  let seed = "idx-seed"
  discard generate(DemoConfig(outDir: outDir, seed: seed, traceFixturePath: fixture, traceSourcesDir: sourcesDir))

  test "the render + idx layers are emitted and declared in the generation root":
    let root = parseFile(outDir / "d" / DemoChain / "g" / "1" / "root.json")
    check "idx" in root and "render" in root
    check fileExists(outDir / "index.html")
    check fileExists(outDir / "idx" / DemoChain / "names" / "meta.json")
    # at least one hash shard and one name shard exist
    var hashShards, nameShards = 0
    for p in walkDirRec(outDir / "idx" / "hash"):
      if p.endsWith(".bin"): inc hashShards
    for p in walkDirRec(outDir / "idx" / DemoChain / "names"):
      if p.endsWith(".bin"): inc nameShards
    check hashShards > 0 and nameShards == 2

  test "the tx entry page inlines its data as a materialised view of /d":
    let h = synthHash(seed, "tx", 0)
    let page = outDir / DemoChain / "tx" / h / "index.html"
    check fileExists(page)
    let html = readFile(page)
    check "content=\"noindex,follow\"" in html          # N1 addressable-only
    check (siteBase & "/" & DemoChain & "/tx/" & h) in html          # canonical
    let (payload, found) = extractInlineData(html)
    check found
    let data = parseJson(payload)
    check data["kind"].getStr == "tx"
    check data["txHash"].getStr == h
    let onDisk = parseFile(outDir / "d" / DemoChain / "tx" / shardKeyFor("hex", h) / h & ".json")
    check data["facts"] == onDisk                        # a view, not a second truth

  test "the home page is the one index,follow page (§5 class I0)":
    let html = readFile(outDir / "index.html")
    check "content=\"index,follow\"" in html
    check (siteBase & "/\">") in html or (siteBase & "/\"") in html

  test "the hash index resolves every entity (tx, block, address)":
    let root = parseFile(outDir / "d" / DemoChain / "g" / "1" / "root.json")
    let hi = root["idx"]["hash"]
    let ver = hi["version"].getStr
    let pfx = hi["prefixLen"].getInt
    proc resolves(hexHash: string, kind: int): bool =
      let shard = outDir / "idx" / "hash" / ver /
        hashPrefix("hex", hexHash, pfx) & ".bin"
      if not fileExists(shard): return false
      for e in lookupHash(readFile(shard), "hex", hexHash):
        if e.chain == DemoChain and e.kind == kind: return true
      false
    check resolves(synthHash(seed, "tx", 0), hkTx)
    check resolves(synthHash(seed, "block", 100), hkBlock)
    check resolves(synthAddr(seed, "feepayer", 0), hkAddress)

  test "name shards decode, place terms correctly, and carry provenance (§6.2)":
    let meta = parseFile(outDir / "idx" / DemoChain / "names" / "meta.json")
    let shardBits = meta["shardBits"].getInt
    var sawCurated, sawSelf = false
    for sp in meta["shards"]:
      let dec = decodeNameShard(readFile(outDir / sp.getStr))
      check dec.err.len == 0
      for t in dec.terms:
        check shardOf(t.term, shardBits) == dec.shardNo
        for p in t.postings:
          check p.provenance in [provCurated, provSelfDeclared]
          if p.provenance == provCurated: sawCurated = true
          if p.provenance == provSelfDeclared: sawSelf = true
    check sawCurated and sawSelf    # curated names AND a self-declared one (adversarial corpus)

# ───────────────────────────────────────────────────────────────────────────
# THE ISLAND HAS ONE WRITER AND ONE READER (Rendering-And-Delivery.md §4.2;
# Threat-Model.md §8.8a item 2). `dataIsland` writes every island on the site, the
# demo generator's and the client export's; `extractInlineData` is the only reader.
# Code points are built with `Rune`, never typed as escapes.

const bs = chr(92)   # a backslash, spelled so no escape is typed

proc islandBody(island: string): string =
  ## The island's JSON text, between its tags.
  check island.startsWith(dataScriptOpen) and island.endsWith(dataScriptClose)
  island[dataScriptOpen.len ..< island.len - dataScriptClose.len]

proc jsonEscape(cp: int): string =
  ## The six-character escape of `cp`, or its UTF-16 surrogate pair above U+FFFF.
  if cp <= 0xFFFF: return bs & "u" & toHex(cp, 4).toLowerAscii
  let v = cp - 0x10000
  bs & "u" & toHex(0xD800 + (v shr 10), 4).toLowerAscii &
    bs & "u" & toHex(0xDC00 + (v and 0x3FF), 4).toLowerAscii

proc shortEscape(cp: int): string =
  ## JSON's two-character escape for the five C0 characters that have one. `$` on a
  ## `JsonNode` writes these before the island's serialiser sees the text, so the raw
  ## character never reaches the island either way.
  case cp
  of 0x08: bs & "b"
  of 0x09: bs & "t"
  of 0x0A: bs & "n"
  of 0x0C: bs & "f"
  of 0x0D: bs & "r"
  else: ""

proc escapeSet(): seq[int] =
  ## The union the one serialiser escapes: `<`, `>`, `&` (§4.2), `@` (so no CDN
  ## address filter rewrites island text), and §8.8a's set: the bidirectional
  ## controls, C0 and DEL, C1, the separators, the invisible format characters
  ## and the tag characters.
  result = @[0x3C, 0x3E, 0x26, 0x40]
  for c in 0x00 .. 0x1F: result.add c
  result.add 0x7F
  for c in 0x80 .. 0x9F: result.add c
  for c in [0x061C, 0x200E, 0x200F, 0x2028, 0x2029, 0x200B, 0xFEFF, 0x180E, 0x00AD]:
    result.add c
  for c in 0x202A .. 0x202E: result.add c
  for c in 0x2066 .. 0x2069: result.add c
  for c in 0x2060 .. 0x2064: result.add c
  for c in 0xE0000 .. 0xE007F: result.add c

suite "the entry-page island: one writer, one reader":
  test "a /d string holding a backslash then 'u003c' comes back exactly":
    # The text a byte-level unescape would turn into an invalid JSON escape.
    let tricky = "a" & bs & "u003c b" & bs & bs & "u0026 c" & bs & "u003e"
    let data = %*{"kind": "tx", "s": tricky, "list": [tricky]}
    let (payload, found) = extractInlineData(
      "<html><body>" & dataIsland(data) & "</body></html>")
    check found
    check payload == islandBody(dataIsland(data))   # the reader rewrites nothing
    check parseJson(payload) == data
    check parseJson(payload)["s"].getStr == tricky

  test "the island escapes the whole set and decodes to the same value":
    var missed: seq[string]
    for cp in escapeSet():
      let raw = $Rune(cp)
      let value = "x" & raw & "y"
      let body = islandBody(dataIsland(%*{"s": value}))
      let escaped = jsonEscape(cp) in body.toLowerAscii or
                    (shortEscape(cp).len > 0 and shortEscape(cp) in body)
      if raw in body or not escaped:
        missed.add "U+" & toHex(cp, 4)
      if parseJson(body)["s"].getStr != value:
        missed.add "U+" & toHex(cp, 4) & " (decodes differently)"
    if missed.len > 0:
      checkpoint($missed.len & " not escaped, first: " & missed[0 ..< min(8, missed.len)].join(", "))
    check missed.len == 0

  test "an '@' is written as its JSON escape, and decodes to the same value":
    let value = "dev@example.org and @handle"
    let body = islandBody(dataIsland(%*{"s": value}))
    check '@' notin body
    check body.count(bs & "u0040") == 2
    check parseJson(body)["s"].getStr == value

  test "each of the five C0 characters with a short JSON escape is written as exactly that escape":
    # The escape-set test accepts JSON's two-character escape for these five. Here each
    # is pinned: the island's whole body is the expected bytes, so no raw byte, no
    # six-character form beside it and no other encoding can pass.
    var checked = 0
    for cp in [0x08, 0x09, 0x0A, 0x0C, 0x0D]:
      let value = "x" & $Rune(cp) & "y"
      let body = islandBody(dataIsland(%*{"s": value}))
      let want = "{\"s\":\"x" & shortEscape(cp) & "y\"}"
      check shortEscape(cp).len == 2
      check body == want
      if body != want: checkpoint("U+" & toHex(cp, 4) & ": got " & body & ", want " & want)
      check parseJson(body)["s"].getStr == value
      inc checked
    check checked == 5

  test "characters outside the set are written as they are":
    # U+200C/U+200D and the variation selectors are NOT in the set (§8.8a): an
    # emoji sequence or a Persian word must reach the page unchanged.
    for cp in [0x200C, 0x200D, 0xFE0F, 0x00E9, 0x4E2D]:
      let raw = $Rune(cp)
      check raw in islandBody(dataIsland(%*{"s": raw}))

  test "withIsland places exactly one island, before </body>":
    let page = withIsland("<html><body><main>x</main></body></html>", %*{"kind": "home"})
    check page.count(dataScriptOpen) == 1
    check page.find(dataScriptOpen) < page.rfind("</body>")
    expect ValueError: discard withIsland(page, %*{"kind": "home"})        # a second
    expect ValueError: discard withIsland("<html><main>x</main></html>", %*{"kind": "home"})

  test "no module but contract/entrypage writes or parses an island":
    let repo = currentSourcePath().parentDir.parentDir
    var writers, readers: seq[string]
    for dir in ["src", "client/src", "tools"]:
      for f in walkDirRec(repo / dir):
        if not f.endsWith(".nim"): continue
        let rel = relativePath(f, repo)
        let text = readFile(f)
        if rel != "src/blocktracer/contract/entrypage.nim" and
           ("dataScriptOpen" in text or "id=\"bt-data\"" in text or
            "id=" & bs & "\"bt-data" in text):
          writers.add rel
        if "extractInlineData(" in text: readers.add rel
    check writers.len == 0
    if writers.len > 0: checkpoint("island text outside the contract: " & writers.join(", "))
    check "src/blocktracer/validator.nim" in readers

suite "a page with any second bt-data token outside the one island is refused":
  let data = %*{"kind": "home", "chains": []}
  let island = dataIsland(data)
  proc page(before, after: string): string =
    "<!doctype html><html><head></head><body><main>x</main>" & before & island & after &
      "</body></html>"

  const planted = [
    """<script id="bt-data" type="application/json">{"kind":"x"}</script>""",
    """<script type=application/json id=bt-data>{"kind":"x"}</script>""",
    """<script type='application/json' id='bt-data'>{"kind":"x"}</script>""",
    """<SCRIPT TYPE="application/json" ID="BT-DATA">{"kind":"x"}</SCRIPT>""",
    "<script\n  type=\"application/json\"\tid = \"bt-data\" >{}</script>",
    """<div id="bt-data"></div>""",
    """<div id="bt&#45;data"></div>""",
    """<div id="bt&#x2d;data"></div>""",
    """<div id="&#98;&#x74;-data"></div>""",
    """<div id="bt&#45data"></div>""",
    """<div id="bt-data" id="other"></div>""",
    """<!--><div id="bt-data"></div>""",
    """<!-- x --!><div id="bt-data"></div>""",
    """<a title="<div id=bt-data>">a</a>""",
    """<!-- <div id="bt-data"></div> -->""",
    """<p>&lt;div id="bt-data"&gt;</p>""",
    """<script>var s = '<!--<script>';</script><div id="bt-data"></div>""",
    """<script><!--<script></script><div id="bt-data"></div>--></script>""",
    """<svg><desc></svg><div id="bt-data"></div>""",
    """<math><mi></math><style><div id="bt-data"></div></style>""",
    """<select><style></select><div id="bt-data"></div></style></select>""",
    """<textarea><div id="bt-data"></div></textarea>""",
    """<div data-x="bt-data2"></div>""",
  ]

  test "withIsland never writes a page the reader refuses: each case is rewritten or refused":
    var wrong: seq[string]
    for k, el in planted:
      try:
        let html = withIsland("<html><body>" & el & "</body></html>", data)
        let (payload, found) = extractInlineData(html)
        if not found or parseJson(payload) != data:
          wrong.add "case " & $(k + 1) & " written unreadable: " & islandProblem(html)
      except ValueError as e:
        if "token at byte " notin e.msg: wrong.add "case " & $(k + 1) & ": " & e.msg
    check wrong.len == 0
    if wrong.len > 0: checkpoint(wrong.join("; "))

  test "a second bt-data token AFTER the island: no island is read, and the reason is named":
    var missed: seq[string]
    for k, el in planted:
      let html = page("", el)
      if extractInlineData(html).found or "second \"bt-data\" token" notin islandProblem(html):
        missed.add "case " & $(k + 1)
    check missed.len == 0
    if missed.len > 0: checkpoint("read anyway: " & missed.join("; "))

  test "a second bt-data token BEFORE the island: no island is read, and the reason is named":
    var missed: seq[string]
    for k, el in planted:
      let html = page(el, "")
      if extractInlineData(html).found or "second \"bt-data\" token" notin islandProblem(html):
        missed.add "case " & $(k + 1)
    check missed.len == 0
    if missed.len > 0: checkpoint("read anyway: " & missed.join("; "))

  test "an island not in the writer's form, or not closed after its JSON, is not read":
    for html in ["<html><body>" & planted[0] & "</body></html>",
                 "<html><body>" & island[0 ..< island.len - dataScriptClose.len] & "</body></html>",
                 "<html><body>" & island & island & "</body></html>"]:
      check not extractInlineData(html).found
      check islandProblem(html).len > 0

  test "NEGATIVE CONTROL: no second token, and the island's own text may hold one":
    let near = ["<p>bt_data btdata bt-dat a data-bt</p>",
                "<div id=\"bt&hyphen;data\"></div>",
                "<p>bt" & $Rune(0x2010) & "data</p>",
                "<div id=\"bt&#x2010;data\"></div>"]
    var wrong: seq[string]
    for k, el in near:
      let html = page(el, el)
      let (payload, found) = extractInlineData(html)
      if not found or parseJson(payload) != data: wrong.add "case " & $(k + 1) & ": " & islandProblem(html)
      try: discard withIsland("<html><body>" & el & "</body></html>", data)
      except ValueError as e: wrong.add "case " & $(k + 1) & " (withIsland): " & e.msg
    let inner = %*{"kind": "tx", "reason": "bt-data <bt-data> &#45; BT-DATA"}
    let (payload, found) = extractInlineData(page("", "").replace(island, dataIsland(inner)))
    if not found or parseJson(payload) != inner: wrong.add "the island's own text"
    check wrong.len == 0
    if wrong.len > 0: checkpoint("refused: " & wrong.join("; "))

suite "chain text cannot be mistaken for page data":
  let data = %*{"kind": "tx", "reason": "bt-data"}
  proc wi(page: string): string =
    ## withIsland's page, or "REFUSED <reason>": a refusal fails the test by assertion,
    ## never by an exception escaping it.
    try: withIsland(page, data)
    except ValueError as e: "REFUSED " & e.msg
  proc textOf(html: string): string =
    ## The text a browser shows for `html`'s markup-free text: the references this
    ## page uses decoded.
    html.multiReplace(("&hyphen;", $Rune(0x2010)), ("&lt;", "<"), ("&gt;", ">"),
                      ("&quot;", "\""), ("&amp;", "&"))

  test "a chain string holding the island's id is shown with its hyphen as U+2010, and the page is read":
    let hyph = $Rune(0x2010)
    proc shownText(html: string): string =
      ## The text a reader sees outside attributes: tags dropped, references decoded.
      var inTag = false
      var t = ""
      for c in html:
        if c == '<': inTag = true
        elif c == '>': inTag = false
        elif not inTag: t.add c
      textOf(t)
    for (shown, want) in [("Reverted: bt-data", "Reverted: bt" & hyph & "data"),
                          ("BT-Data and bt-data", "BT" & hyph & "Data and bt" & hyph & "data"),
                          ("bt&amp;#45;data", "bt&#45;data")]:
      for place in ["<p>" & shown & "</p>", "<a title=\"" & shown & "\">x</a>",
                    "<title>" & shown & "</title>"]:
        let html = wi("<html><head></head><body>" & place & "</body></html>")
        let (payload, found) = extractInlineData(html)
        check found
        check found and parseJson(payload) == data
        check islandProblem(html) == ""
        if place.startsWith("<p>"): check want in shownText(html)
        else: check want in textOf(html)

  test "a substituted text node carries the mark, and the page no note":
    let html = wi("<html><body><p>Reverted: bt-data</p></body></html>")
    check ("<span class=\"" & reservedWordClass & "\" title=\"" & reservedWordNote &
           "\" aria-label=\"bt&hyphen;data (" & reservedWordNote & ")\">bt&hyphen;data</span>") in html
    check reservedWordPageNote notin html
    check islandProblem(html) == ""

  test "a substituted displayed attribute or title triggers the page note, once":
    for page in ["<html><body><a title=\"bt-data\">x</a><img alt=\"BT-DATA\"></body></html>",
                 "<html><head><title>bt-data</title></head><body><footer>f</footer></body></html>"]:
      let html = wi(page)
      check html.count(reservedWordPageNote) == 1
      check "class=\"" & reservedWordClass & "\"" notin html
      check islandProblem(html) == ""
    let footed = wi("<html><body><a title=\"bt-data\">x</a><footer>f</footer></body></html>")
    check footed.find(reservedWordPageNote) < footed.find("</footer>")

  test "a page with no substitution has neither the mark nor the note":
    let html = wi("<html><head><title>t</title></head><body><p>bt_data</p>" &
                          "<a title=\"bt-dat\">x</a></body></html>")
    check "class=\"" & reservedWordClass & "\"" notin html
    check reservedWordPageNote notin html

  proc refusedAt(page: string, needle: string): bool =
    ## withIsland refuses `page`, naming the byte where `needle` starts.
    try:
      discard withIsland(page, data)
      false
    except ValueError as e:
      ("token at byte " & $page.find(needle)) in e.msg

  test "context text: a word in a text node is substituted and marked":
    let html = wi("<html><body><p>a bt-data b</p></body></html>")
    check ("class=\"" & reservedWordClass & "\"") in html
    check islandProblem(html) == ""

  test "context title: a word in <title> is substituted, with the page note":
    let html = wi("<html><head><title>bt-data</title></head><body></body></html>")
    check "<title>bt&hyphen;data</title>" in html
    check html.count(reservedWordPageNote) == 1

  test "context display attribute: a word in title, alt or aria-label is substituted, with the page note":
    for attr in ["title", "alt", "aria-label"]:
      let html = wi("<html><body><a " & attr & "=\"bt-data\">x</a></body></html>")
      check (attr & "=\"bt&hyphen;data\"") in html
      check html.count(reservedWordPageNote) == 1

  test "context option and SVG text: a word there is marked like any text (kept, not refused), and the page is read":
    # No renderer puts chain text in these today. Marking is kept over refusing: a span
    # an <option> cannot hold is dropped by the parser and its text still shows U+2010,
    # so the page holds no token and stays readable either way.
    for page in ["<html><body><select><option>bt-data</option></select></body></html>",
                 "<html><body><svg><text>bt-data</text></svg></body></html>"]:
      let html = wi(page)
      check ("class=\"" & reservedWordClass & "\"") in html
      check islandProblem(html) == ""
      let k = html.find(dataScriptOpen)
      check k >= 0
      if k >= 0: check islandTokenAt(html[0 ..< k]) < 0

  test "context data attribute: a word in a data-* value is left as it is, and refused by name":
    check refusedAt("<html><body><div data-path=\"bt-data\"></div></body></html>", "bt-data\"></div>")

  test "context id: a word in an id is left as it is, and refused by name":
    check refusedAt("<html><body><div id=\"x-bt-data\"></div></body></html>", "bt-data\"></div>")

  test "context href: a word in an address is written with %2D, the same address, and nothing is marked":
    for (given, want) in [("/q?a=src:src%2Fbt-data.nr:3#L-1", "/q?a=src:src%2Fbt%2Ddata.nr:3#L-1"),
                          ("/debt-database", "/debt%2Ddatabase"),
                          ("?a=BT-Data&amp;b=bt-data", "?a=BT%2DData&amp;b=bt%2Ddata")]:
      let html = wi("<html><body><a href=\"" & given & "\">x</a></body></html>")
      check ("href=\"" & want & "\"") in html
      check reservedWordPageNote notin html
      check islandProblem(html) == ""
    # A spelling no address on the site has is still refused, never rewritten.
    check refusedAt("<html><body><a href=\"/q?bt&#45;data\">x</a></body></html>", "bt&#45;data")

  test "context script: a word in a script body is left as it is, and refused by name":
    check refusedAt("<html><body><script>var s = 'bt-data';</script></body></html>", "bt-data';")

  test "context style: a word in a style body is left as it is, and refused by name":
    check refusedAt("<html><body><style>.bt-data{}</style></body></html>", "bt-data{}")

  test "context comment: a word in a comment is left as it is, and refused by name":
    check refusedAt("<html><body><!-- bt-data --></body></html>", "bt-data -->")

  test "an island's JSON never holds the island's id, and decodes to the same string":
    for v in ["bt-data", "BT-DATA", "a bt-data b Bt-Data", "bt--data", "xbt-datax"]:
      let body = escapeIsland($(%*{"s": v}))
      check islandTokenAt(body) < 0
      check parseJson(body)["s"].getStr == v

  test "an escape that ends in a letter cannot complete the island's id: each character, by code point":
    for cp in [0x8B, 0x9B, 0x200B, 0x202B, 0xE000B, 0x08]:
      for (b, rest) in [("b", "t-data"), ("B", "T-DATA"), ("b", "T-Data")]:
        let v = b & $Rune(cp) & rest
        let body = escapeIsland($(%*{"s": v}))
        check islandTokenAt(body) < 0
        check parseJson(body)["s"].getStr == v
        if islandTokenAt(body) >= 0: checkpoint("U+" & toHex(cp, 4) & " left the id in " & body)

  test "property: escapeIsland's output never holds the island's id, case-folded, and decodes to the same value":
    # Half the values are built AROUND the id: each case variant, with nothing, one of
    # the code points in `breaks`, or JSON's \b (U+0008) between its `b` and `t`, inside random
    # context. The rest are random over the same alphabet. The guard below proves the
    # generated set carries the id, so the property cannot pass vacuously.
    let breaks = @["", $Rune(0x8B), $Rune(0x9B), $Rune(0x200B), $Rune(0x202B), $Rune(0xE000B), $char(8)]
    let bs = @["b", "B"]
    let ts = @["t-data", "T-DATA", "t-Data", "T-dAtA"]
    let alphabet = @["b", "B", "t", "T", "-", "d", "D", "a", "A", "x", " ", "\\", $char(8),
                     $Rune(0x8B), $Rune(0x9B), $Rune(0x200B), $Rune(0x202B), $Rune(0xE000B),
                     "<", "&", "@"]
    var seed = 12345'u32
    proc next(m: int): int =
      seed = seed * 1103515245'u32 + 12345'u32
      int((seed shr 16) mod uint32(m))
    var held, wrong, bearing = 0
    var perBreak = newSeq[int](breaks.len)
    for n in 0 ..< 20000:
      var v = ""
      for k in 0 ..< next(6): v.add alphabet[next(alphabet.len)]
      if n mod 2 == 0:
        let b = next(breaks.len)
        v.add bs[next(bs.len)] & breaks[b] & ts[next(ts.len)]
        inc perBreak[b]
        for k in 0 ..< next(6): v.add alphabet[next(alphabet.len)]
      if "t-data" in v.toLowerAscii: inc bearing
      let body = escapeIsland($(%*{"s": v}))
      if islandTokenAt(body) >= 0: inc held
      if parseJson(body)["s"].getStr != v: inc wrong
    check bearing >= 10000                       # anti-vacuity: the id is generated
    for b in 0 ..< breaks.len: check perBreak[b] >= 1000
    check held == 0
    check wrong == 0

  test "escapeIsland is linear: a value full of the id at 1x and 4x, and 10 MB within a bound":
    let unit = "b" & $Rune(0x200B) & "t-data bt-data BT-DATA "
    proc timed(copies: int): float =
      let v = unit.repeat(copies)
      let t0 = epochTime()
      let body = escapeIsland($(%*{"s": v}))
      result = epochTime() - t0
      check islandTokenAt(body) < 0
    let one = timed(40_000)
    let four = timed(160_000)
    check four < 8.0 * max(one, 0.001)
    if four >= 8.0 * max(one, 0.001): checkpoint("1x " & $one & "s, 4x " & $four & "s")
    let big = timed(10_000_000 div unit.len)     # about 10 MB
    check big < 30.0
    checkpoint("10 MB in " & $big & "s; 1x " & $one & "s, 4x " & $four & "s")

  test "a page still holding the token is refused, naming the byte and the bytes there":
    let html = "<html><body><main><div id=\"bt&#45;data\"></div></main></body></html>"
    var msg = ""
    try: discard withIsland(html, data)
    except ValueError as e: msg = e.msg
    check ("token at byte " & $html.find("bt&#45;data")) in msg
    check "bt&#45;data" in msg

suite "the head tags escape the attribute value they carry":
  # canonicalLink and robotsMeta write their value into a double-quoted attribute, so
  # each of `&`, `<`, `>` and `"` is written as its entity and the value cannot end
  # the attribute or the tag.
  test "canonicalLink escapes & < > and the double quote":
    check canonicalLink("https://blocktracer.org/x\"><script>&y") ==
      "<link rel=\"canonical\" href=\"https://blocktracer.org/x&quot;&gt;&lt;script&gt;&amp;y\">"

  test "robotsMeta escapes & < > and the double quote":
    check robotsMeta("noindex\" onload=\"<x>&") ==
      "<meta name=\"robots\" content=\"noindex&quot; onload=&quot;&lt;x&gt;&amp;\">"

  test "NEGATIVE CONTROL: a value with none of them is written as it is":
    check canonicalLink("https://blocktracer.org/eth/tx/0xab") ==
      "<link rel=\"canonical\" href=\"https://blocktracer.org/eth/tx/0xab\">"
    check robotsMeta("noindex,follow") == "<meta name=\"robots\" content=\"noindex,follow\">"

suite "M5c — the new /idx + entry-page assertions bite":
  proc freshIdx(name: string): string =
    result = tmp(name)
    discard generate(DemoConfig(outDir: result, seed: "bite", traceFixturePath: fixture, traceSourcesDir: sourcesDir))

  test "removing the home page fails conformance":
    let d = freshIdx("bite-home")
    removeFile(d / "index.html")
    check validateTree(d).len > 0

  test "flipping a tx entry page to index,follow fails":
    let d = freshIdx("bite-robots")
    let h = synthHash("bite", "tx", 0)
    let page = d / DemoChain / "tx" / h / "index.html"
    writeFile(page, readFile(page).replace("noindex,follow", "index,follow"))
    check validateTree(d).len > 0

  test "tampering with a tx entry page's inlined data fails (view drift)":
    let d = freshIdx("bite-view")
    let h = synthHash("bite", "tx", 0)
    let page = d / DemoChain / "tx" / h / "index.html"
    # Corrupt the inlined outcome so the page disagrees with /d — the materialised
    # view is no longer faithful.
    writeFile(page, readFile(page).replace("\"succeeded\"", "\"reverted\""))
    check validateTree(d).len > 0

  test "deleting a declared hash-index shard fails":
    let d = freshIdx("bite-hashdel")
    let h = synthHash("bite", "tx", 0)
    removeFile(d / "idx" / "hash" / "1" / hashPrefix("hex", h, 2) & ".bin")
    check validateTree(d).len > 0

  test "corrupting a hash-index shard's bytes fails":
    let d = freshIdx("bite-hashbytes")
    var shard = ""
    for p in walkDirRec(d / "idx" / "hash"):
      if p.endsWith(".bin"): shard = p; break
    writeFile(shard, "XXXX not a shard")
    check validateTree(d).len > 0

  test "corrupting a name shard's bytes fails":
    let d = freshIdx("bite-namebytes")
    writeFile(d / "idx" / DemoChain / "names" / "0.bin", "not a name shard")
    check validateTree(d).len > 0

  test "dropping shardBits from names meta.json fails":
    let d = freshIdx("bite-meta")
    let mp = d / "idx" / DemoChain / "names" / "meta.json"
    var m = parseFile(mp)
    m.delete("shardBits")
    writeFile(mp, m.pretty & "\n")
    check validateTree(d).len > 0

suite "M5b — malformed trees fail conformance":
  proc freshDemo(name: string): string =
    result = tmp(name)
    discard generate(DemoConfig(outDir: result, seed: "neg", traceFixturePath: fixture, traceSourcesDir: sourcesDir))

  proc firstTxFactsPath(dir: string): string =
    for p in walkDirRec(dir / "d" / DemoChain / "tx"):
      if p.endsWith(".json"): return p
    ""

  test "a forbidden mutable field in immutable facts fails":
    let d = freshDemo("neg-forbidden")
    let fp = firstTxFactsPath(d)
    var n = parseFile(fp)
    n["validation"] = %*{"status": "match"}
    writeFile(fp, n.pretty & "\n")
    check validateTree(d).len > 0

  test "availability:absent without a reason fails":
    let d = freshDemo("neg-absent")
    # txB overlay (private+public) — drop the private reason.
    let h = "0x" & toLowerAscii($secureHash("neg" & "|tx|1"))[0 .. 39]
    let ovp = d / "d" / DemoChain / "ts" / "1" / shardKeyFor("hex", h) / h & ".json"
    var ov = parseFile(ovp)
    for e in ov["executions"]:
      if e["selector"].getStr == "private": e.delete("reason")
    writeFile(ovp, ov.pretty & "\n")
    check validateTree(d).len > 0

  test "a broken discriminated-union tag fails":
    let d = freshDemo("neg-union")
    let fp = firstTxFactsPath(d)
    var n = parseFile(fp)
    n["id"].delete("kind")
    writeFile(fp, n.pretty & "\n")
    check validateTree(d).len > 0

  test "a container byte-size mismatch fails":
    let d = freshDemo("neg-bytes")
    var mp = ""
    for p in walkDirRec(d / "t"):
      if p.endsWith("manifest.json"): mp = p; break
    var n = parseFile(mp)
    n["container"]["bytes"] = %(n["container"]["bytes"].getInt + 1)
    writeFile(mp, n.pretty & "\n")
    check validateTree(d).len > 0

  test "an unsupported contract version in root.json fails":
    let d = freshDemo("neg-version")
    let rp = d / "d" / DemoChain / "g" / "1" / "root.json"
    var n = parseFile(rp)
    n["contractVersion"] = %(ContractVersion + 99)
    writeFile(rp, n.pretty & "\n")
    check validateTree(d).len > 0

  # --- the M5c real-trace edges, each verified to bite -----------------------

  # SORTED, and it requires the field the caller is about to mutate.
  #
  # This used to return the first `walkDirRec` hit whose overlay had a `trace`,
  # and `walkDirRec` yields in FILESYSTEM order — which differs between hosts.
  # Of the 17 overlays the demo tree publishes with a `trace`, four carry no
  # `bytes` at all (an on-demand trace advertises no container size), so the
  # selector had a 4-in-17 chance of handing back an overlay the test then
  # indexed with ["bytes"]. It drew a good one on GitHub-hosted ubuntu for as
  # long as anyone had looked, and drew a bad one the first time this job ran
  # on the self-hosted runner: `Unhandled exception: key not found: bytes`.
  #
  # The test was never about "whichever overlay comes first"; it is about an
  # overlay that ADVERTISES A SIZE. So the predicate now says so, and the sort
  # makes the choice the same on every host.
  proc firstOverlayAdvertisingBytes(dir: string): seq[string] =
    for p in walkDirRec(dir / "d" / DemoChain / "ts"):
      let n = parseFile(p)
      if n{"trace"} != nil and n{"trace"}{"bytes"} != nil: result.add p
    sort(result)

  test "an overlay advertising the wrong container size fails":
    # The client sizes its fetch from this before it has the object.
    let d = freshDemo("neg-overlay-bytes")
    let candidates = firstOverlayAdvertisingBytes(d)
    # The positive control on the scan: an empty candidate list would make the
    # mutation below a no-op and the assertion after it vacuous.
    check candidates.len > 0
    let op = candidates[0]
    var n = parseFile(op)
    n["trace"]["bytes"] = %(n["trace"]["bytes"].getInt div 2)
    writeFile(op, n.pretty & "\n")
    let errs = validateTree(d)
    check errs.len > 0
    check errs.anyIt("overlay advertises bytes" in it)

  test "a manifest naming a source bundle that was never published fails":
    let d = freshDemo("neg-bundle-missing")
    var mp = ""
    for p in walkDirRec(d / "t"):
      if p.endsWith("manifest.json"): mp = p; break
    var n = parseFile(mp)
    # Name a bundle for a class nothing published. The class is not one the
    # transaction ran, so the display decision and the trace's address are
    # unchanged and the manifest is still the one the validator reaches.
    n["sourceBundles"]["0x" & repeat("e", 64)] = %("sha1:" & repeat("0", 40))
    writeFile(mp, n.pretty & "\n")
    let errs = validateTree(d)
    check errs.len > 0
    check errs.anyIt("with no published" in it)

  test "a trace whose class lost its source pointer is not at the address it was written to":
    # Deleting the class's pointer and bundle changes the display decision the
    # pointers give (Trace-Artifacts.md §2.1a), so the address a reader derives no
    # longer holds the trace that was published for the old decision.
    let d = freshDemo("neg-bundle-withdrawn")
    var mp = ""
    for p in walkDirRec(d / "t"):
      if p.endsWith("manifest.json"): mp = p; break
    let n = parseFile(mp)
    for codeHash, _ in n["sourceBundles"]:
      removeDir(d / "src" / DemoChain / codeHash)
    let errs = validateTree(d)
    check errs.anyIt("no trace is published at" in it)

  test "a source bundle whose pointer dangles fails":
    let d = freshDemo("neg-bundle-pointer")
    var cp = ""
    for p in walkDirRec(d / "src"):
      if p.endsWith("current.json"): cp = p; break
    check cp.len > 0
    # The pointer still names one bundle by both its id and its path (a pointer whose
    # two names disagree is refused for that instead), and that bundle is absent.
    var n = parseFile(cp)
    let codeHash = cp.parentDir.extractFilename
    n["sourceBundleId"] = %("sha1:" & "deadbeef".repeat(5))
    n["bundle"] = %("src/" & DemoChain & "/" & codeHash & "/" & "deadbeef".repeat(5) & ".json")
    writeFile(cp, n.pretty & "\n")
    let errs = validateTree(d)
    check errs.len > 0
    check errs.anyIt("references a missing bundle" in it)

  test "a source bundle with empty source content fails":
    # A bundle that is structurally perfect but carries no readable source is
    # exactly the failure this edge exists to catch.
    let d = freshDemo("neg-bundle-empty")
    var bp = ""
    for p in walkDirRec(d / "src"):
      if p.endsWith(".json") and not p.endsWith("current.json"): bp = p; break
    check bp.len > 0
    var n = parseFile(bp)
    n["sources"]["src/shield.nr"]["content"] = %""
    # The bundle is re-published as a producer would publish it: under the id of its
    # new bytes, with every object that named the old id naming the new one, and its
    # trace moved to the address the new display decision derives. So the edit
    # reaches the content rule, and not the rule that a bundle is the bytes its id
    # names (SEC-962) or the rule that a trace is at its derived address.
    let bytes = n.pretty & "\n"
    let oldId = bp.splitFile.name
    let newId = toLowerAscii($secureHash(bytes))
    removeFile(bp)
    writeFile(bp.parentDir / (newId & ".json"), bytes)
    var traceDir = ""
    for p in walkDirRec(d):
      if p.endsWith(".json"):
        let text = readFile(p)
        if oldId in text:
          writeFile(p, text.replace(oldId, newId))
          if p.endsWith("/manifest.json") and (d / "t") in p: traceDir = p.parentDir
    check traceDir.len > 0
    const Moved = "no trace is published at "
    for e in validateTree(d):
      let at = e.find(Moved)
      if at >= 0:
        let target = d / e[at + Moved.len .. ^1].split(',')[0]
        if not dirExists(target):
          createDir(target.parentDir)
          moveDir(traceDir, target)
          break
    let errs = validateTree(d)
    check errs.len > 0
    if not errs.anyIt("has empty content" in it): checkpoint(errs.join("\n"))
    check errs.anyIt("has empty content" in it)
    check not errs.anyIt("not to its sourceBundleId" in it)

  # --- a data-plane object of the wrong JSON shape is a NAMED finding ----------
  #
  # Each arm below replaces one published object, or one member of it, with a
  # value of another JSON kind. The validator must report it as a finding that
  # names the object and the shape it has, and must go on producing its list:
  # an object of the wrong kind is a defect of the tree, never a reason for the
  # validator itself to stop. An abort is caught here and turned into a failing
  # line, so a red arm says which object stopped the walk.
  proc findingsOrAbort(d: string): seq[string] =
    try:
      result = validateTree(d)
    except AssertionDefect as e:
      result = @["ABORTED: AssertionDefect: " & e.msg]
    for f in result:
      if f.startsWith("ABORTED"): checkpoint f

  proc rel(d, p: string): string = p.relativePath(d).replace('\\', '/')

  # Overlays carrying an `executions` member, sorted for the reason
  # `firstOverlayAdvertisingBytes` gives.
  proc overlaysWithExecutions(dir: string): seq[string] =
    for p in walkDirRec(dir / "d" / DemoChain / "ts"):
      let n = parseFile(p)
      if n{"executions"} != nil and n{"executions"}.kind == JArray and
         n{"executions"}.len > 0:
        result.add p
    sort(result)

  proc firstManifestPath(dir: string): string =
    var all: seq[string]
    for p in walkDirRec(dir / "t"):
      if p.endsWith("manifest.json"): all.add p
    sort(all)
    if all.len > 0: all[0] else: ""

  test "an overlay whose `executions` is not an array is a named finding":
    let d = freshDemo("shape-executions")
    let ovs = overlaysWithExecutions(d)
    check ovs.len > 0
    let op = ovs[0]
    var n = parseFile(op)
    n["executions"] = %*{"selector": "public", "availability": "ready"}
    writeFile(op, n.pretty & "\n")
    let errs = findingsOrAbort(d)
    check errs.anyIt(it.startsWith(rel(d, op)) and "executions" in it and
                     "not an array" in it)
    check not errs.anyIt(it.startsWith("ABORTED"))

  test "transaction facts whose `executions` is not an array are a named finding":
    let d = freshDemo("shape-facts-executions")
    let fp = firstTxFactsPath(d)
    check fp.len > 0
    var n = parseFile(fp)
    n["executions"] = %"not a list"
    writeFile(fp, n.pretty & "\n")
    let errs = findingsOrAbort(d)
    check errs.anyIt(it.startsWith(rel(d, fp)) and "executions" in it and
                     "not an array" in it)
    check not errs.anyIt(it.startsWith("ABORTED"))

  test "a manifest that is not a JSON object is a named finding":
    let d = freshDemo("shape-manifest")
    let mp = firstManifestPath(d)
    check mp.len > 0
    writeFile(mp, "[1, 2, 3]\n")
    let errs = findingsOrAbort(d)
    check errs.anyIt(it.startsWith(rel(d, mp)) and "not an object" in it)
    check not errs.anyIt(it.startsWith("ABORTED"))

  test "transaction facts that are not a JSON object are a named finding":
    let d = freshDemo("shape-facts")
    let fp = firstTxFactsPath(d)
    check fp.len > 0
    writeFile(fp, "[\"not\", \"facts\"]\n")
    let errs = findingsOrAbort(d)
    check errs.anyIt(it.startsWith(rel(d, fp)) and "not an object" in it)
    check not errs.anyIt(it.startsWith("ABORTED"))

  test "an overlay that is not a JSON object is a named finding":
    let d = freshDemo("shape-overlay")
    let ovs = overlaysWithExecutions(d)
    check ovs.len > 0
    let op = ovs[0]
    writeFile(op, "[]\n")
    let errs = findingsOrAbort(d)
    check errs.anyIt(it.startsWith(rel(d, op)) and "not an object" in it)
    check not errs.anyIt(it.startsWith("ABORTED"))

  test "an overlay execution row that is not an object is a named finding":
    let d = freshDemo("shape-exec-row")
    let ovs = overlaysWithExecutions(d)
    check ovs.len > 0
    let op = ovs[0]
    var n = parseFile(op)
    n["executions"] = %*["ready", 7]
    writeFile(op, n.pretty & "\n")
    let errs = findingsOrAbort(d)
    check errs.anyIt(it.startsWith(rel(d, op) & ".executions[") and
                     "not an object" in it)
    check not errs.anyIt(it.startsWith("ABORTED"))

  test "an address list that is not a JSON object is a named finding":
    let d = freshDemo("shape-addr-list")
    # The address lists the generation root references, which are the ones the
    # walk reads.
    let root = parseFile(d / "d" / DemoChain / "g" / "1" / "root.json")
    var all: seq[string]
    for p in root{"maps"}{"addr"}.getElems: all.add d / p.getStr
    sort(all)
    check all.len > 0
    check fileExists(all[0])
    let ap = all[0]
    writeFile(ap, "[\"segment\"]\n")
    let errs = findingsOrAbort(d)
    check errs.anyIt(it.startsWith(rel(d, ap)) and "not an object" in it)
    check not errs.anyIt(it.startsWith("ABORTED"))

  test "a registry whose `chains` is not an object is a named finding":
    let d = freshDemo("shape-registry-chains")
    let rp = d / "registry" / ("chains.v" & $ContractVersion & ".json")
    check fileExists(rp)
    var n = parseFile(rp)
    n["chains"] = %*[DemoChain]
    writeFile(rp, n.pretty & "\n")
    let errs = findingsOrAbort(d)
    check errs.anyIt(it.startsWith("registry") and "chains" in it and
                     "not an object" in it)
    check not errs.anyIt(it.startsWith("ABORTED"))

  test "a tree that publishes under d/ with no chain registry is named up front":
    let d = freshDemo("shape-no-registry")
    let rr = "registry/chains.v" & $ContractVersion & ".json"
    check fileExists(d / rr)
    removeFile(d / rr)
    let errs = findingsOrAbort(d)
    # FIRST, and by its own sentence: whether a later check happens to read the
    # registry must not decide whether its absence is reported.
    check errs.len > 0
    check errs.len > 0 and errs[0].startsWith(rr) and "carries no chain registry" in errs[0]
    check not errs.anyIt(it.startsWith("ABORTED"))

suite "contract version wiring":
  test "the artifact-schema constant is in lock-step with version.nim":
    check ArtifactSchemaVersion == 3
    check ContractVersion == 1

# ═══════════════════════════════════════════════════════════════════════════
# `displayDecisionId`, the last input of `traceArtifactId` (Trace-Artifacts.md
# §2.1a). The vectors are a shared fixture: the client's tests read the same file
# (client/tests/test_chain_viewmodels.nim), so the producer and the client are
# held to one set of values rather than each to its own.
# ═══════════════════════════════════════════════════════════════════════════

const DisplayDecisionVectors = currentSourcePath().parentDir /
  "fixtures" / "display-decision-vectors.json"

suite "display decision — the shared vectors and the trace address":
  test "every shared vector derives its stated id":
    let vs = parseFile(DisplayDecisionVectors)["vectors"]
    check vs.len == 3
    for v in vs:
      var pairs: seq[DisplayDecisionPair]
      for p in v["pairs"]: pairs.add (codeHash: p[0].getStr, sourceBundleId: p[1].getStr)
      let got = deriveDisplayDecisionId(pairs)
      checkpoint v["name"].getStr & ": " & got
      check got == v["displayDecisionId"].getStr

  test "the empty decision is the SHA-256 of the prefix alone":
    check DisplayDecisionPrefix == "blocktracer/display-decision/v1\n"
    check deriveDisplayDecisionId([]) ==
      "sha256:fee83f59a5f5546e2b60f3c9a2def642709ba86b876d46787437fbfd6767198e"

  test "the input order does not change the id":
    let a = (codeHash: "0x01", sourceBundleId: "sha1:aa")
    let b = (codeHash: "0x02", sourceBundleId: "sha1:bb")
    check deriveDisplayDecisionId([a, b]) == deriveDisplayDecisionId([b, a])

  test "a tab or a newline in a pair, or a class named twice, is refused":
    expect DisplayDecisionError:
      discard deriveDisplayDecisionId([(codeHash: "0x01\t", sourceBundleId: "sha1:aa")])
    expect DisplayDecisionError:
      discard deriveDisplayDecisionId([(codeHash: "0x01", sourceBundleId: "sha1:a\na")])
    expect DisplayDecisionError:
      discard deriveDisplayDecisionId([(codeHash: "0x01", sourceBundleId: "sha1:aa"),
                                       (codeHash: "0x01", sourceBundleId: "sha1:bb")])

  test "the decision is an input of the trace address, and the same one gives the same address":
    let none = deriveDisplayDecisionId([])
    let one = deriveDisplayDecisionId([(codeHash: "0x01", sourceBundleId: "sha1:aa")])
    let t0 = deriveTraceArtifactId("exec-1", "evm", "sha1:b", "sha1:p", "ctfs/v1", none)
    check t0 == deriveTraceArtifactId("exec-1", "evm", "sha1:b", "sha1:p", "ctfs/v1", none)
    check t0 != deriveTraceArtifactId("exec-1", "evm", "sha1:b", "sha1:p", "ctfs/v1", one)
    check t0.len == 26

  test "BLAKE3 matches the reference program at every length where it takes another path":
    # The values are b3sum 1.8.5's, over the input of the official test vectors: byte i is
    # i mod 251. One block and two, one chunk and two, whole and unbalanced trees.
    for (n, want) in {
      0: "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262",
      1: "2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213",
      63: "e9bc37a594daad83be9470df7f7b3798297c3d834ce80ba85d6e207627b7db7b",
      64: "4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98",
      65: "de1e5fa0be70df6d2be8fffd0e99ceaa8eb6e8c93a63f2d8d1c30ecb6b263dee",
      1023: "10108970eeda3eb932baac1428c7a2163b0e924c9a9e25b35bba72b28f70bd11",
      1024: "42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7",
      1025: "d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444",
      2048: "e776b6028c7cd22a4d0ba182a8bf62205d2ef576467e838ed6f2529b85fba24a",
      2049: "5f4d72f40d7a5f82b15ca2b2e44b1de3c2ef86c426c95c1af0b6879522563030",
      3073: "7124b49501012f81cc7f11ca069ec9226cecb8a2c850cfe644e327d22d3e1cd3",
      5121: "628bd2cb2004694adaab7bbd778a25df25c47b9d4155a55f8fbd79f2fe154cff",
      102400: "bc3e3d41a1146b069abffad3c0d44860cf664390afce4d9661f7902e7943e085"}:
      var input = newString(n)
      for i in 0 ..< n: input[i] = char(i mod 251)
      var got = ""
      for b in blake3(input): got.add toHex(b).toLowerAscii
      checkpoint $n
      check got == want

  test "the trace address is the §2.1 preimage, field for field":
    # Computed independently of this package, from the spec's text alone:
    # base32(BLAKE3("blocktracer/trace/v1" ␟ "3" ␟ exec ␟ recorder ␟ build ␟
    # profile ␟ schema ␟ displayDecisionId))[0..25] with the reference program b3sum,
    # and SHA-1 over "1" with no decision for version 1.
    check deriveTraceArtifactId("exec-1", "evm", "sha1:b", "sha1:p", "ctfs/v1",
                                deriveDisplayDecisionId([])) ==
      "nytr5i5cawnidiinyclcxo65ap"
    check deriveTraceArtifactIdV1("exec-1", "evm", "sha1:b", "sha1:p", "ctfs/v1") ==
      "h5fru53nt6qoufit3du57qwns7"

  test "a version 1 address can still be derived, and it is not a current one":
    let v1 = deriveTraceArtifactIdV1("exec-1", "evm", "sha1:b", "sha1:p", "ctfs/v1")
    check v1.len == 26
    for d in [deriveDisplayDecisionId([]), ""]:
      check v1 != deriveTraceArtifactId("exec-1", "evm", "sha1:b", "sha1:p", "ctfs/v1", d)

# ═══════════════════════════════════════════════════════════════════════════
# The §5 hash index, once it stopped being hex-only.
#
# NO MOCKS ARE USED IN THIS SUITE AND NONE ARE JUSTIFIED, because none are
# needed: every arm below runs the real codec over real values, and the arms
# that need a non-hex chain build one out of `HashEntry`s directly — which is
# the producers' own input type, not a stand-in for it. The one thing that is
# constructed rather than captured is the base58/bech32 IDENTIFIERS, and those
# are literals of the alphabets `tools/chain/identifier-encodings.json`
# declares, not fixtures of a chain this tree does not yet publish.
# ═══════════════════════════════════════════════════════════════════════════

suite "§5 hash index — keying per identifier shape":

  # Two real-shaped non-hex identifiers, spelled out so the arms below read as
  # the alphabets they are. The Solana address is 44 base58 characters; the
  # Cardano address is a bech32 string whose payload begins after its last `1`.
  const SolAddr = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"
  const AdaAddr = "addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer" &
                  "3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x"
  const HexHash = "0x" & repeat("ab", 32)

  test "the shard key is the payload's leading slice, in the identifier's own alphabet":
    # hex strips `0x`; bech32 begins after the LAST `1`, which is what stops a
    # whole chain of `addr1…` landing in one bucket.
    check hashPrefix("hex", HexHash, 2) == "ab"
    # …and the SEGMENT is folded where the member declares it (`shardKey.foldKey`),
    # because a shard key names a FILE: `idx/hash/{version}/{prefix}.bin`, and
    # `9W.bin` beside a `9w.bin` is ONE file on a case-insensitive filesystem, at
    # rc 0, with one shard's entries gone. The IDENTIFIER keeps its case — the
    # entry below stores `SolAddr` verbatim — so the bucket is coarser and nothing
    # is lost. Both halves in one arm, so neither can be read as the other.
    check hashPrefix("base58", SolAddr, 2) == "9w"
    check identifierIndexKey("base58", SolAddr) == SolAddr
    check hashPrefix("bech32", AdaAddr, 2) == AdaAddr[AdaAddr.rfind("1") + 1 .. ^1][0 .. 1]
    # …and it is the SAME payload the object tree's shard derivation slices, so
    # the index and the object layout cannot disagree about where one starts.
    check hashPrefix("bech32", AdaAddr, 4) == shardKeyFor("bech32", AdaAddr)

  test "a hex identifier's shard key is byte-for-byte what it always was":
    # The one property `just byte-identity` is the tree-wide form of.
    for n in [1, 2, 4]:
      check hashPrefix("hex", HexHash, n) ==
        identifierPayload("hex", HexHash)[0 ..< n]

  # ═════════════════════════════════════════════════════════════════════════
  # THE SWEEP. Read this before changing anything below it.
  # Historical counts in the defect narrative below describe e8d74ce7 before
  # the Solana band widened. Active census constants and printed results reflect
  # the current table; the widening's pair delta is asserted separately below.
  #
  # WHY IT IS A SWEEP AND NOT A LIST OF LITERALS. §5's consumption rule needs the
  # property "every member a single query matches yields the same payload", and
  # that property is FALSE over the table as declared — 420 of 53,935 candidates
  # yield two distinct payloads (see "§5.5's old claim is FALSE" below). A handful
  # of hand-picked identifiers cannot find that out: the only realistic non-hex
  # identifier anyone reaches for is a 103-character Cardano address, and it could
  # not collide for TWO independent reasons — 103 is outside base58's 43–44 and
  # 87–88 bands, and the string contains `0` and `l`, two of the four digits
  # base58's alphabet deliberately excludes. An arm built from such literals would
  # assert the property and be evidence of nothing.
  #
  # NO EARLIER VERSION OF THIS FILE CONTAINED SUCH AN ARM, and an earlier draft of
  # this comment said one "used to sit here". It did not. The whole index-key
  # derivation is new in this change: at `a145e68`, and equally at the merged
  # `dev` this work now sits on (`4db3414`, which touches only CI and carries
  # these two files unchanged — verified by diffing both refs),
  # `client/src/viewmodel/search_shapes.nim` is 219 lines
  # with no `IndexProbe`, no `indexProbesOf` and no `indexKeysOf`, `hashPrefix`
  # takes no encoding, and neither this file nor that one contains the phrase
  # "same payload". The six-literal arm, the `keys[0]` consumption rule and the
  # payload-dedup rule that replaced it are all intermediate states of ONE
  # uncommitted change. Describing any of them as "the pre-fix code" invites a
  # reader to `git show` a state that does not exist, so this file does not.
  #
  # What follows generates candidates FROM THE DECLARED TABLE: every member's
  # prefixes × every character of its alphabet × every length up to a bound
  # derived from the widest band, plus deterministic mixed-alphabet fills. The
  # bound is derived rather than written down so that widening a band cannot
  # silently outrun the sweep.
  #
  # AND THE PROPERTY IT PINS IS A DIFFERENT ONE, because the old one is false
  # and is not being restored. See `indexProbesOf`: the client fetches EVERY
  # distinct payload, so what has to be true is that the probe set REACHES every
  # (SHARD, ENCODING) pair a producer could have written — which is a property of
  # the derivation and not of the table's current contents.
  #
  # THE PAIR, NOT THE SHARD. Reaching the shard is necessary and not sufficient,
  # because the fetched bytes are then scanned under an encoding and `hitsFor`
  # compares it for equality. A shards-only invariant is green on all 216 queries
  # where two admitted encodings share one payload — see that arm's header.
  # ═════════════════════════════════════════════════════════════════════════

  proc sweepCandidates(): seq[string] =
    var seen = initHashSet[string]()
    var widestPayload, longestPrefix = 0
    for e in IdentifierEncodings:
      for r in e.shapes:
        if r.maxPayload > widestPayload: widestPayload = r.maxPayload
        for p in r.prefixes:
          if p.len > longestPrefix: longestPrefix = p.len
    # Two past the widest reachable identifier: a candidate one character over
    # every band is what proves the band's upper edge is the edge.
    let top = widestPayload + longestPrefix + 2
    for e in IdentifierEncodings:
      if e.shapes.len == 0: continue
      var prefixes = @[""]
      for r in e.shapes:
        for p in r.prefixes:
          if p notin prefixes: prefixes.add p
      let alpha = e.shardKey.alphabet
      for p in prefixes:
        for c in alpha:
          var s = p
          for n in 1 .. top:
            s.add c
            if s notin seen: seen.incl s; result.add s
        # MIXED FILLS, because a uniform one cannot reach a string whose
        # alphabet membership depends on WHICH characters it drew: a bech32
        # payload containing `0` or `l` is not writable in base58, and a sweep
        # of single-character repeats would report every such length clean.
        for seed in 1 .. 4:
          var st = uint32(seed * 7919 + 12345)
          var s = p
          for n in 1 .. top:
            st = st * 1664525'u32 + 1013904223'u32
            s.add alpha[int(st shr 16) mod alpha.len]
            if s notin seen: seen.incl s; result.add s

  # `let`, not `const`: evaluating a hundred thousand strings in the
  # compile-time VM costs minutes and buys nothing — the sweep is run, not baked.
  let Sweep = sweepCandidates()

  test "the sweep covers the closed set's bands and alphabets, not six literals":
    # The generator is derived from the table, so its SIZE is a fact about the
    # table and worth stating: if a member is dropped the count falls, and if a
    # band is widened it rises. It is checked as a floor rather than an equality
    # because a member added to the closed set must not turn this arm red for
    # being bigger than it was.
    check Sweep.len > 50_000
    # Every member with shapes is REACHED — a generator that quietly produced
    # nothing for an encoding would satisfy every "must not contain" assertion
    # below it, which is the trap `Verification-Harness-Traps.md` names first.
    var reached: seq[string] = @[]
    for q in Sweep:
      for enc in identifierEncodingsMatching(q):
        if enc notin reached: reached.add enc
    for e in IdentifierEncodings:
      if e.shapes.len == 0:
        check e.id notin reached          # `decimal` declares none, on purpose
      else:
        check e.id in reached

  test "§5.5's old claim is FALSE, and this is the census that says so":
    # "every member a single query matches yields the SAME payload… §2's rows
    # for those are mutually exclusive with every other row" — the sentence the
    # client's `keys[0]` rested on. Swept, it fails. The arm records WHERE, so a
    # reader can re-derive §5.5's replacement text rather than trust it.
    var overlapping = 0
    var pairs = initCountTable[string]()
    var maxPayloads = 1
    for q in Sweep:
      var safe: seq[string] = @[]
      var payloads: seq[string] = @[]
      for enc in identifierEncodingsMatching(q):
        if not identifierEncodingRule(enc).pathSafe: continue
        safe.add enc
        let p = identifierPayload(enc, q)
        if p notin payloads: payloads.add p
      if payloads.len > 1:
        inc overlapping
        pairs.inc safe.join("+")
        if payloads.len > maxPayloads: maxPayloads = payloads.len
    check overlapping > 0
    # PRINTED, NOT MERELY COMPUTED — and that distinction was a defect here until
    # 2026-09-16. Two docstrings said these figures were "printed by `just test`'s
    # `tcontract` arm", and they were not: `unittest` shows a value only when a
    # `check` FAILS, so a green run printed none of them and a reader following
    # that instruction to re-derive the number got an empty grep. Measured on the
    # log before this line existed: 0 occurrences of `420`, `462` or `53,935`.
    # A figure documented as re-derivable from a run has to actually be in the run.
    echo "  sweep: ", Sweep.len, " candidates; ", overlapping,
         " with >1 distinct payload over pathSafe MATCHES; pairs: ", $pairs
    # TWO pairs, and the second one is not the one the defect was reported
    # against: `bech32`×`ss58` is the same mechanism at SS58's 46–48 band as
    # `bech32`×`base58` is at base58's 43–44 and 87–88.
    check "base58+bech32" in pairs
    check "bech32+ss58" in pairs
    # …AND THE COST BOUND §5's request arithmetic now rests on. Two distinct
    # payloads is two shards is one extra request. A table edit that made it
    # three would turn this red, which is the point: §5's bullet says "at most
    # three requests", and that number has to be re-derivable.
    check maxPayloads == 2

  test "a BARE hex string is also an SS58 account, and the hex arm dropped it":
    # THE THIRD FAMILY, AND IT IS NOT IN §2's TABLE — which is why the arm above
    # cannot see it and why nothing in the spec's wording covers it.
    # `identifierEncodingsMatching` never returns `hex` here: §2's hex rows carry
    # a `0x` prefix and this string has none. It is `hexBodyOf`'s MEASURED
    # EXTENSION — a bare hash, accepted above `BareHexFloor` — that makes the
    # string a hex query at all, and `indexKeysOf` used to `return` on that arm,
    # discarding every other reading before `indexProbesOf` could see it.
    #
    # The hex digits are a subset of base58's and SS58's alphabets, hex folds
    # case and both of those preserve it, so the two payloads differ in case and
    # the two shards are different directories.
    for (q, other) in [("A".repeat(46), "ss58"), ("A".repeat(43), "base58"),
                       ("A".repeat(44), "base58")]:
      check identifierEncodingsMatching(q) == @[other] or
            identifierEncodingsMatching(q) == @[other, "base64"]
      let probes = indexProbesOf(q)
      check probes.len == 2
      check probes[0].encoding == "hex"
      check probes[1].encoding == other
      # Folded against preserved — the same 46 characters in two cases, which
      # `Threat-Model` §11 is explicit are not one identifier.
      check probes[0].payload == toLowerAscii(q)
      check probes[1].payload == q
      check probes[0].payload != probes[1].payload

  test "the ambiguity census, by family and by cost":
    # WHAT AN AMBIGUOUS QUERY COSTS, re-derivable rather than remembered. §5's
    # first bullet is a request count, so the number of distinct shards a query
    # can imply is a number the spec has to be able to state — and this is where
    # it is measured. Four families, one extra request at most.
    var fams = initCountTable[string]()
    var maxProbes = 1
    var ambiguous = 0
    var histogram = initCountTable[int]()
    for q in Sweep:
      let probes = indexProbesOf(q)
      histogram.inc probes.len
      if probes.len <= 1: continue
      inc ambiguous
      if probes.len > maxProbes: maxProbes = probes.len
      fams.inc probes.mapIt(it.encoding).join("+")
    # THE COST HALF OF THIS ARM'S SUBJECT, against the declared bound rather than
    # against a `2` written here. Note what this arm can and cannot see: its
    # population is `sweepCandidates`, which cannot reach a three-payload query at
    # all (see the cross-alphabet header below), so this assertion passing is
    # evidence about the GENERATOR. The cross arm is where the bound is tested
    # against a population that could falsify it.
    # PRINTED for the reason the arm above prints its census: `ambiguous` is the
    # **462** that `indexProbesOf`'s docstring and §5.3's histogram both cite, and
    # it is a DIFFERENT population from the arm above's 420 — probes include the
    # bare-hex arm, pathSafe matches do not. The two were stated as one number for
    # a while, which is the defect that made this line worth adding.
    echo "  probes: ", Sweep.len, " candidates; ", ambiguous,
         " imply >1 distinct payload (= >1 shard = one extra request); max ",
         maxProbes, "; families: ", $fams
    echo "  probe-count histogram: ", $histogram
    check maxProbes == MaxDistinctPayloadsPerQuery
    check ambiguous > 0
    # The two §2-table families…
    check "base58+bech32" in fams
    check "bech32+ss58" in fams
    # …and the two the bare-hex extension adds, which are this repository's own
    # and are in no version of §2.
    check "hex+base58" in fams
    check "hex+ss58" in fams
    # Nothing else — OVER THIS GENERATOR, which is a weaker statement than it
    # reads as. See the cross-alphabet arm below: filling a prefix from another
    # encoding's alphabet, or in another case, reaches two further families. This
    # count is the census of what `sweepCandidates` can emit and is pinned at that.
    check fams.len == 4

  # ═════════════════════════════════════════════════════════════════════════
  # THE CROSS-ALPHABET, MIXED-CASE SWEEP — because the bound asserted above is
  # TRUE BY CONSTRUCTION OF THE GENERATOR AND NOT BY MEASUREMENT.
  #
  # `sweepCandidates` fills a candidate carrying encoding *E*'s prefix from *E's
  # OWN alphabet* (`let alpha = e.shardKey.alphabet`, inside the `for e in
  # IdentifierEncodings` loop). It never crosses one encoding's prefix with
  # another's alphabet, and it never varies case. Both omissions bound what it
  # can conclude:
  #
  #   - bech32's and bech32m's alphabet is ALL-LOWERCASE, so every
  #     bech32-matching candidate it emits is all-lowercase. hex's fold is then a
  #     no-op, and hex's payload is character-identical to base58's and ss58's —
  #     so the generator cannot produce a string where hex, a base58-family
  #     reading AND a bech32 reading are three DIFFERENT payloads.
  #   - an hrp is only ever filled from its own charset, so `FUEL1…` — base58
  #     accepts `L` and rejects `l` — is unreachable, and with it every overlap
  #     that needs a case-varied hrp.
  #
  # So the bound asserted above is a property of the generator. What it guards
  # is §5.3's request arithmetic, which is a claim about the world.
  #
  # THE CONCRETE COUNTEREXAMPLE, executed rather than argued: adding one
  # plausible additive row to bech32 — `bc1`, Bitcoin segwit, whose hrp is
  # spellable in hex because `b`, `c` and `1` are all hex digits — makes
  # `BC1` + `2`×40 imply THREE distinct payloads, and `sweepCandidates` still
  # reports 2. Re-measured 2026-09-16 with the row temporarily added to the shared
  # file and both sweeps recompiled against it:
  #
  #   own-alphabet sweep   53,935 -> 58,539 candidates, maxProbes 2 (UNCHANGED)
  #                        probe families 4 -> 5 (`hex+bech32` is the new one)
  #   cross-alphabet sweep 223,670 -> 251,748 candidates, maxProbes 2 -> 3
  #                        worst = BC1 + `2`×40, exactly the string below
  #
  # READ THE TWO ARMS' REACTIONS TOGETHER, because that is the reason this number
  # is now named. In the arm ABOVE — whose title is "by family AND by cost" — the
  # COST assertion stays green while the FAMILY census (`fams.len == 4`) reddens:
  # it reports a change in the family list while the bound it also claims to
  # measure has moved underneath it unremarked. In THIS arm the bound assertion is
  # the one that reddens. Against a bare `== 2` both reds read as "the client
  # regressed"; against `MaxDistinctPayloadsPerQuery` they read as what they are —
  # the table grew, so the declared bound and §5.3's sentence must move with it.
  #
  #   q = BC12222222222222222222222222222222222222222   (43)
  #     hex     payload = bc1222…  (43)  <- folds
  #     base58  payload = BC1222…  (43)  <- preserves
  #     bech32  payload = 222…     (40)  <- after the last `1`
  #
  # THE BOUND IS STILL 2 AND STILL ABOUT REQUESTS. The (shard, encoding) fix
  # below widens what a fetched shard is SCANNED under; it does not change how
  # many shards are fetched, because the dedup that produces one request per
  # distinct payload is unchanged. So §5.3's arithmetic rests on the same number
  # it did — this arm is what measures it over a population that could have
  # falsified it.
  # ═════════════════════════════════════════════════════════════════════════

  proc caseVariants(s: string): seq[string] =
    ## As typed, folded, raised, and alternating — the fourth because BIP-173
    ## makes a MIXED-case bech32 string invalid while base58 and SS58 treat case
    ## as identity, so a mixed spelling is exactly where the two rules disagree.
    result = @[s, s.toLowerAscii, s.toUpperAscii]
    var alt = ""
    for i, c in s:
      alt.add (if i mod 2 == 0: c.toUpperAscii else: c.toLowerAscii)
    result.add alt

  proc crossCandidates(): seq[string] =
    ## Every declared prefix × every declared alphabet × four case variants —
    ## the cross product `sweepCandidates` does not take.
    var seen = initHashSet[string]()
    var widestPayload, longestPrefix = 0
    var prefixes = @[""]
    var alphabets: seq[string] = @[]
    for e in IdentifierEncodings:
      for r in e.shapes:
        if r.maxPayload > widestPayload: widestPayload = r.maxPayload
        for p in r.prefixes:
          if p.len > longestPrefix: longestPrefix = p.len
          if p notin prefixes: prefixes.add p
      if e.shapes.len > 0 and e.shardKey.alphabet notin alphabets:
        alphabets.add e.shardKey.alphabet
    let top = widestPayload + longestPrefix + 2
    for p in prefixes:
      for alpha in alphabets:
        for c in alpha:
          var s = p
          for n in 1 .. top:
            s.add c
            for v in caseVariants(s):
              if v notin seen: seen.incl v; result.add v
        for seed in 1 .. 4:
          var st = uint32(seed * 7919 + 12345)
          var s = p
          for n in 1 .. top:
            st = st * 1664525'u32 + 1013904223'u32
            s.add alpha[int(st shr 16) mod alpha.len]
            for v in caseVariants(s):
              if v notin seen: seen.incl v; result.add v

  let Cross = crossCandidates()

  test "the request bound survives a CROSS-ALPHABET, MIXED-CASE sweep":
    # ── EVERY FIGURE THIS ARM STATES IS ONE CONSTANT, ASSERTED AS AN EQUALITY, AND
    # ECHOED, for exactly the reason the sibling arm below spells out at
    # `PairsChecked`. It did not used to be. All four numbers lived in PROSE over
    # guards that were nowhere near them — `> 200_000` under a stated 223,670,
    # `> 20_000` under 22,976, a bare `> 0`, and bare membership for 124 and 93 —
    # so nothing compared a stated measurement to the measurement and nothing
    # printed either. Every one of them could have drifted by thousands while this
    # arm went on reporting success, which is the stale-figure shape this campaign
    # has now hit three times in three files.
    #
    # An equality reddens when the closed set grows. That is the intended cost: a
    # new row legitimately moves these counts, and being told to re-read them is
    # the point. A floor absorbs the growth and keeps asserting a figure nobody
    # re-measured. Re-measured 2026-09-16 under Nim 2.2.10.
    const
      CrossCandidates = 223_670    # the population, on the table as declared
      MixedCaseBech32 = 22_976     # …of which reach a mixed-case bech32 reading
      # Solana's 32–42 extension adds 132 folded/preserved witnesses
      # (12 per added length) and 349 base58/bech32m overlaps. The generators
      # themselves have unchanged alphabets and upper bounds.
      FoldedVsPreserved = 216      # …which are hex in one reading and
                                   #   base58-family in another, DIFFERENT payload
      CrossBase58Bech32m = 473     # the two families the own-alphabet generator
      CrossBech32mSs58 = 93        #   cannot see; both need a case-varied hrp
    # The population `sweepCandidates` cannot emit, and the bound re-measured over
    # it.
    echo "    cross-alphabet candidates: ", Cross.len
    check Cross.len == CrossCandidates
    # NOT VACUOUS, and this is the assertion that says so. A cross sweep that
    # reached no mixed-case bech32 string would satisfy the bound below for the
    # same reason the generator above does, and would be the trap
    # `Verification-Harness-Traps.md` names first: a sweep whose population is
    # empty in exactly the region it was written to cover.
    var mixedCaseBech = 0
    for q in Cross:
      if "bech32" in identifierEncodingsMatching(q) and q != q.toLowerAscii:
        inc mixedCaseBech
    echo "    …reaching a mixed-case bech32 reading: ", mixedCaseBech
    check mixedCaseBech == MixedCaseBech32
    # …and it reaches strings that are hex in one reading and base58-family in
    # another with a DIFFERENT payload, which is the shape a three-payload query
    # would have to have. THE `> 0` HERE WAS THE WEAKEST GUARD IN THE FILE: this
    # population is the whole reason the arm exists, and one witness satisfied it.
    var foldedAgainstPreserved = 0
    for q in Cross:
      if canonicalHash(q).len == 0: continue
      for enc in identifierEncodingsMatching(q):
        if not identifierEncodingRule(enc).pathSafe: continue
        if identifierPayload(enc, q) != identifierPayload("hex", q):
          inc foldedAgainstPreserved
          break
    echo "    …hex-folded against a preserved payload: ", foldedAgainstPreserved
    check foldedAgainstPreserved == FoldedVsPreserved
    # THE BOUND. One request per distinct payload; §5.3 spends at most one extra.
    var maxProbes = 1
    var worst = ""
    for q in Cross:
      let n = indexProbesOf(q).len
      if n > maxProbes: maxProbes = n; worst = q
    # THE BOUND, against the one declared number rather than a literal. This is
    # the arm whose population CAN reach 3 — measured, by adding a `bc1` row and
    # re-running: this reports 3 and the own-alphabet arm still reports 2. Before
    # this read `MaxDistinctPayloadsPerQuery`, that measurement reddened a `== 2`
    # written here, which reads as "the client regressed" when what actually
    # happened is that the table grew and the spec's arithmetic moved with it.
    # Now the row and this number move together, in one place, deliberately.
    check maxProbes == MaxDistinctPayloadsPerQuery
    check worst.len > 0
    # THE TWO FAMILIES THE GENERATOR ABOVE CANNOT SEE, named so that this arm
    # reports rather than merely passes. Both need a case-varied hrp: `FUEL1…` is
    # writable in base58 (`L` is in the alphabet, `l` is one of the four digits it
    # excludes) and folds to a bech32m string.
    var fams = initCountTable[string]()
    for q in Cross:
      var safe: seq[string] = @[]
      var payloads: seq[string] = @[]
      for enc in identifierEncodingsMatching(q):
        if not identifierEncodingRule(enc).pathSafe: continue
        safe.add enc
        let p = identifierPayload(enc, q)
        if p notin payloads: payloads.add p
      if payloads.len > 1: fams.inc safe.join("+")
    # ECHOED WHOLE, not just the two that are asserted. Membership was all this
    # used to check, so a family that collapsed from 124 witnesses to 1 passed
    # identically — and the other two families this table holds were neither
    # asserted nor printed, so a reader had no way to see them at all.
    #
    # READ BEFORE ORDERING, and not with `CountTable.sort`: that sort permutes the
    # table's slots in place without rehashing, so every later `[]` on it is
    # undefined. The pairs are copied out into a seq and THAT is ordered.
    let base58Bech32m = fams["base58+bech32m"]
    let bech32mSs58 = fams["bech32m+ss58"]
    var famRows: seq[(int, string)] = @[]
    for fam, n in fams: famRows.add (n, fam)
    famRows.sort(Descending)
    for (n, fam) in famRows: echo "    cross family ", fam, ": ", n
    check base58Bech32m == CrossBase58Bech32m
    check bech32mSs58 == CrossBech32mSs58

  test "the probe set REACHES every (shard, encoding) a producer could have written":
    # THE REPLACEMENT INVARIANT, and the one the design now rests on. For every
    # candidate and every pathSafe member it matches, the shard that member
    # implies is one of the shards `indexProbesOf` will fetch. A producer keyed
    # by its chain's DECLARED encoding; the client does not know the chain; so
    # unless the client's probe set covers every admissible reading, some
    # producer's shard is one the client never asks for — §5.0a's false absence.
    #
    # **IT COMPARED SHARDS ONLY, AND THAT IS WHY IT DID NOT CATCH THE SECOND
    # FALSE ABSENCE.** Reaching the shard is necessary and NOT sufficient: the
    # client also has to scan the bytes it fetched under the encoding the
    # producer declared, because `hitsFor` compares the entry's encoding for
    # equality. `indexProbesOf` deduplicates by payload, so where two admitted
    # encodings shared one payload the probe used to carry only the first by JSON
    # DECLARATION ORDER — and this arm returned `true` on exactly those queries
    # while "does any probe carry the producer's encoding" returned `false`. The
    # shard was fetched, the entry was in it, and the answer was still "absent".
    #
    # So the unit of the invariant is the PAIR. 0 pairs unreachable after the fix,
    # and 216 queries unreachable before it — `base64url`+`ss58` 174,
    # `hex`+`base58` 24, `hex`+`ss58` 18.
    #
    # THE SIZE OF THE POPULATION IS PINNED AS A CONSTANT AND NOT RESTATED IN THIS
    # PROSE, and that is deliberate. This sentence used to carry the figure as
    # words — "15,975 (shard, encoding) pairs checked" — over an assertion that
    # read `checked > 15_000`. The true count was 19,256, so the stated
    # measurement was wrong by 3,281 and the floor beneath it was 4,256 short of
    # the value it was guarding: it could not have caught the error at any point,
    # and the number drifted precisely because nothing compared it to the run.
    # There is now ONE copy of the figure — `PairsChecked` below — and the
    # assertion is an EQUALITY against it, so a divergence between the stated
    # measurement and the measurement is the failure rather than the silence.
    #
    # An equality is right here even though it reddens when the closed set grows:
    # a new row legitimately moves this count, and being told to re-read it is the
    # intended cost. A floor would absorb the growth and go on asserting a figure
    # nobody had re-measured, which is the failure this arm has now had twice.
    # 19,256 -> 19,260 when Search-And-Routing §2 gained the `base64url, 44 chars,
    # `=` padded` row (TON transaction hash / Sui digest). THE +4 IS ATTRIBUTED
    # RATHER THAN ACCEPTED, which is what the equality is for: `sweepCandidates`
    # emits single-character repeats per member, so the four new candidates are the
    # 44-character all-`=` string under base64url's three declared prefixes
    # (`EQ`/`UQ`/`kQ`, 2 + 42) and under no prefix (44). base64's own 44-character
    # row was narrowed by the same `=` suffix in the same change and contributes
    # NOTHING here, because base64 is not `pathSafe` and this loop skips it — which
    # is why the movement is a clean +4 rather than a difference of two effects.
    # At that earlier change everything else was unchanged: 53,935 candidates, 420 with
    # more than one payload, 462 ambiguous probes, max 2, the same four families,
    # and zero unreachable shards or pairs.
    # The 32–44 Solana band adds 3,272 base58 producer pairs at lengths
    # 32–42 over the unchanged 53,935-candidate population. No prior pair
    # disappears; both reachability equalities below remain zero.
    const PairsChecked = 22_532
    #
    # `shardOnly` IS KEPT AND ASSERTED SEPARATELY, rather than deleted as
    # subsumed, because the two can fail independently and a reader who sees only
    # the pair count cannot tell which half moved: a derivation that stopped
    # emitting a payload fails both, and one that stopped carrying an encoding
    # fails only the pair.
    var checked = 0
    var shortBase58Pairs = 0
    var unreachableShard: seq[string] = @[]
    var unreachablePair: seq[string] = @[]
    for q in Sweep:
      let probes = indexProbesOf(q)
      # EVERY ENCODING A PRODUCER COULD HAVE DECLARED FOR THIS STRING, which is
      # the table's matches PLUS the bare-hex extension. `identifierEncodingsMatching`
      # does not return `hex` for a string with no `0x` — §2's hex rows carry the
      # prefix — so enumerating it alone would have left the hex half of the two
      # bare-hex families out of the invariant that is supposed to cover them.
      var declarable: seq[string] = @[]
      if canonicalHash(q).len > 0: declarable.add "hex"
      for enc in identifierEncodingsMatching(q):
        if enc notin declarable: declarable.add enc
      for enc in declarable:
        if not identifierEncodingRule(enc).pathSafe: continue
        inc checked
        if enc == "base58" and q.len in 32 .. 42: inc shortBase58Pairs
        let want = hashPrefix(enc, q, HashShardPrefixLen)
        var shardReached = false
        var pairReached = false
        for p in probes:
          if hashPrefix(p.encoding, p.identifier, HashShardPrefixLen) == want:
            shardReached = true
            # …and the fetched bytes are scanned under this encoding too.
            if enc in p.encodings: pairReached = true
        if not shardReached and q notin unreachableShard: unreachableShard.add q
        if not pairReached and q notin unreachablePair: unreachablePair.add q
    # PRINTED, so the equality below can be re-derived from a green log instead of
    # only from a red one. This is the figure the header used to state as words.
    echo "  pairs: ", checked, " (shard, encoding) pairs checked over ",
         Sweep.len, " candidates; unreachable shard ", unreachableShard.len,
         ", unreachable pair ", unreachablePair.len
    echo "    added short-base58 pairs: ", shortBase58Pairs
    check shortBase58Pairs == 3_272
    check checked == PairsChecked
    check unreachableShard.len == 0
    # THE STRENGTHENED HALF. This is the assertion that goes red on the code as it
    # stood before the payload-dedup fix, with 216 witnesses.
    check unreachablePair.len == 0

  test "the `addr1…` family reaches BOTH shards — the witness that was missed":
    # The exact strings the review executed, named rather than generated, so
    # this arm reads as the defect report it closes. Each is 43/44/87 characters
    # of base58's alphabet AND a bech32 string with an `addr1`/`stake1` human-
    # readable part, and both members are `pathSafe`, so neither is skipped.
    for q in ["addr1" & repeat("q", 38),      # 43 — base58's lower band
              "addr1" & repeat("q", 39),      # 44 — base58's upper band
              "addr1" & repeat("q", 82),      # 87 — base58's signature band
              "stake1" & repeat("q", 38),     # 44
              "addr1" & repeat("q", 41),      # 46 — SS58's band
              "stake1" & repeat("q", 42)]:    # 48 — SS58's band
      let matches = identifierEncodingsMatching(q)
      check "bech32" in matches
      check matches.len >= 2
      # Two probes, two payloads, two shards. The pre-fix client took the first
      # and asked ONE of them.
      let probes = indexProbesOf(q)
      check probes.len == 2
      var shards: seq[string] = @[]
      for p in probes:
        let s = hashPrefix(p.encoding, p.identifier, ShardWidth)
        if s notin shards: shards.add s
      check shards.len == 2
      # The bech32 reading — the one a Cardano producer would have written — is
      # among them, and it is NOT the one declaration order puts first.
      var bechShard = ""
      for p in probes:
        if p.encoding == "bech32":
          bechShard = hashPrefix(p.encoding, p.identifier, ShardWidth)
      check bechShard.len > 0
      check bechShard in shards
      # …and so is the WHOLE-STRING reading, which is the human-readable part
      # keyed as though it were payload: `addr`, `stak`.
      check q[0 ..< ShardWidth] in shards
      check bechShard != q[0 ..< ShardWidth]
    # WHICH ONE `keys[0]` WOULD HAVE PICKED DEPENDS ON DECLARATION ORDER, which
    # is the second and independent reason the rule was unsafe. `base58`
    # precedes `bech32` in the shared file and `bech32` precedes `ss58`, so the
    # pre-fix client asked `addr` for the base58-band witnesses and `qqqq` for
    # the SS58-band ones — missing the other one each time, for a reason that is
    # a fact about the order of a JSON array and nothing else.
    check indexProbesOf("addr1" & repeat("q", 38))[0].encoding == "base58"
    check indexProbesOf("addr1" & repeat("q", 41))[0].encoding == "bech32"

  test "an unambiguous query still costs exactly one shard":
    # The other half of the cost claim, and the reason option (a) was affordable:
    # NOTHING realistically shaped is ambiguous. Nine identifiers, one per member
    # of the closed set that has a realistic spelling, each yielding one probe.
    for q in [HexHash, "0x" & repeat("ab", 20), SolAddr, AdaAddr,
              "stake1uyehkck0lajq8gldd8dk2x2mwm8fnvlqpnvgfvj4pnflkdgkm4y9m",
              "5VERv8NsvbmPmDwPAP2FBQ2QSfmvsFbbLpMqZvnTwsL9VJNRQvKPGqGcmsxRTgcbGGnTA8JvHqHPmmWMPWDvbRXX",
              "fuel1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
              "EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N",
              "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY"]:
      check indexProbesOf(q).len == 1

  test "the 44-character base58/base64 overlap is CLOSED, and by arithmetic":
    # ── WHAT THIS ARM SAID BEFORE, AND WHY IT CHANGED ─────────────────────────
    #
    # It said "a 44-character string matches base58 AND base64, and §2 says
    # both", and that was true while §2's base64 row read `44 chars` with nothing
    # else. The row was AMBIGUOUS: 44 base64 characters with one `=` are 43 data
    # characters and 32 decoded bytes — a digest — while 44 data characters are
    # 33, which is not a digest of anything this tree routes. The row now declares
    # `suffixes: ["="]`, narrowing it to the padded 32-byte form.
    #
    # THE OVERLAP DISAPPEARS AS A CONSEQUENCE, and the reason is arithmetic rather
    # than a judgement: `=` is not a digit of base58's alphabet — base58 excludes
    # `0`, `O`, `I` and `l` and contains no punctuation at all — so no string can
    # end in `=` and be writable in base58. The two rows are now mutually
    # exclusive at 44 characters, which is what §2's own prose claimed of the
    # whole table and was measurably false of it.
    let ms = identifierEncodingsMatching(SolAddr)
    check "base58" in ms
    check "base64" notin ms                    # the narrowing, measured
    check not SolAddr.endsWith("=")
    check '=' notin identifierEncodingRule("base58").alphabet
    # BOTH DIRECTIONS, so this is not a claim that base64 stopped matching
    # anything. A padded 44-character string matches base64 and base64url and NOT
    # base58, which is the other side of the same exclusion.
    const Padded = "0EwlvoDba2xuNCUvJaAMHowfgLOQ7m8CAKCdYCJ+94Q="
    check Padded.len == 44
    check identifierEncodingsMatching(Padded) == @["base64"]
    check identifierEncodingsMatching(
      Padded.replace("+", "-").replace("/", "_")) == @["base64url"]
    # base64's alphabet contains `/`, so it still has no shard — and skipping it
    # must not cost the base58 candidate, which is the one the producer wrote.
    # That is the property the change did NOT touch: the route for a 32-byte
    # digest is the base64url spelling of the same bytes, added as a §2 row rather
    # than bought by widening base64's alphabet.
    check not identifierEncodingRule("base64").pathSafe
    check identifierEncodingRule("base64url").pathSafe
    check indexProbesOf(Padded).len == 0       # base64 is skipped, as before
    check indexProbesOf(Padded.replace("+", "-").replace("/", "_")).len == 1

  test "a base58 and a bech32 identifier round-trip through a shard":
    let entries = @[
      HashEntry(encoding: "hex", identifier: HexHash, chain: "aztec", kind: hkTx),
      HashEntry(encoding: "base58", identifier: SolAddr, chain: "solana",
                kind: hkAddress),
      HashEntry(encoding: "bech32", identifier: AdaAddr, chain: "cardano",
                kind: hkAddress)]
    let bytes = encodeHashShard(entries, 2)
    let dec = decodeHashShard(bytes)
    check dec.err.len == 0
    check dec.fmt == HashFmtKeyForm          # a non-hex entry forces format 2
    check dec.entries.len == 3
    # Every identifier comes back EXACTLY as published — including bech32's
    # human-readable part, which a payload-only entry would have lost.
    var byChain = initTable[string, HashEntry]()
    for e in dec.entries: byChain[e.chain] = e
    check byChain["solana"].identifier == SolAddr
    check byChain["solana"].encoding == "base58"
    check byChain["cardano"].identifier == AdaAddr
    check byChain["cardano"].encoding == "bech32"
    check byChain["aztec"].identifier == HexHash
    # …and the route is reconstructible, which is what "retrievable" means.
    check routeFor(byChain["cardano"].chain, byChain["cardano"].kind,
                   byChain["cardano"].identifier) ==
          "/cardano/address/" & AdaAddr & "/"
    # Exact lookup finds each one under its own encoding.
    check lookupHash(bytes, "base58", SolAddr).len == 1
    check lookupHash(bytes, "bech32", AdaAddr).len == 1
    check lookupHash(bytes, "hex", HexHash).len == 1

  test "the CLIENT recomputes the producer's shard from the query alone":
    # §5: "a derivation the producer can do and the browser cannot is not done."
    # The producer keys from the CHAIN's declared encoding; the client keys from
    # the QUERY's shape, with no registry in hand. They must land on one shard.
    for (declared, id) in [("base58", SolAddr), ("bech32", AdaAddr),
                           ("hex", HexHash)]:
      let producerShard = hashPrefix(declared, id, 2)
      let keys = indexKeysOf(id)
      check keys.len > 0
      var reached = false
      for k in keys:
        if hashPrefix(k.encoding, k.identifier, 2) == producerShard: reached = true
      check reached

  test "an all-hex shard is still format 1, and its bytes have not moved":
    let entries = @[
      HashEntry(encoding: "hex", identifier: HexHash, chain: "aztec", kind: hkTx),
      HashEntry(encoding: "hex", identifier: "0x" & repeat("ab", 20),
                chain: "aztec", kind: hkAddress)]
    check entries.shardIsAllHex
    let bytes = encodeHashShard(entries, 2)
    check ord(bytes[4]) == HashFmtHexBytes
    let dec = decodeHashShard(bytes)
    check dec.err.len == 0
    check dec.fmt == HashFmtHexBytes
    # Format 1 cannot store the `0x` — it stores decoded pairs — so the decoder
    # puts it back rather than leaving every caller to.
    for e in dec.entries:
      check e.encoding == "hex"
      check e.identifier.startsWith("0x")
    check lookupHash(bytes, "hex", HexHash).len == 1

  test "a client that reads only format 1 REFUSES a format-2 shard by name":
    # §6.1: "a client encountering an unknown major version renders a 'please
    # reload' state rather than misinterpreting". The decoder's half of that is
    # a message naming what arrived — which is why v2 lives at its own
    # `{version}` path and never inside `/idx/hash/1/`.
    let v2 = encodeHashShard(@[
      HashEntry(encoding: "base58", identifier: SolAddr, chain: "solana",
                kind: hkAddress)], 2)
    var tampered = v2
    tampered[4] = chr(99)                       # a format neither build knows
    let dec = decodeHashShard(tampered)
    check dec.err.len > 0
    check "unsupported hash-index format 99" in dec.err

  test "a non-hex identifier REFUSES BY NAME instead of crashing a producer":
    # The replaced `hexToBytes` reached `parseHexInt` and raised an unhandled
    # `ValueError` — measured as `parseHexInt: invalid hex integer: 0x`, which
    # names a string function and nothing else. The refusal names the encoding,
    # the identifier, the offending character and the alphabet.
    var msg = ""
    try:
      discard identifierIndexKey("hex", "0xZZZZ")
    except ValueError as e:
      msg = e.msg
    check msg.len > 0
    check "'0xZZZZ'" in msg
    check "'hex'" in msg
    check "'z'" in msg                          # the offending character, folded
    check "0123456789abcdef" in msg             # the alphabet that admits digits
    check "parseHexInt" notin msg

  test "…and so does an identifier whose declared separator is missing":
    var msg = ""
    try:
      discard identifierIndexKey("bech32", "addrqqqqqq")
    except ValueError as e:
      msg = e.msg
    check msg.len > 0
    check "separator" in msg

  test "a base58 identifier declared as hex is refused, not silently keyed":
    # The realistic producer bug: a registry row declaring the wrong encoding
    # for a kind. Keying it anyway publishes an entry nothing can recompute.
    var msg = ""
    try:
      discard identifierIndexKey("hex", SolAddr)
    except ValueError as e:
      msg = e.msg
    check msg.len > 0
    check "registry row declares the wrong encoding" in msg

  test "`decimal` is deliberately not recognised from a bare string (§3's budget)":
    # A block number is answered by local inference at ZERO requests (§8).
    # Recognising it here would route it to the index and cost a fetch.
    check identifierEncodingsMatching("68231").len == 0
    check indexKeysOf("68231").len == 0
    check qsDecimal in shapesOf("68231")

  test "the shared file's shape rule and the hex reader agree about every 0x query":
    # `hexBodyOf` implements a measured extension of §2 that the data cannot
    # express (a bare hash above `BareHexFloor`, and a bare number refused). The
    # two must still agree wherever the user wrote the prefix.
    for body in ["ab", "abcd", repeat("ab", 20), repeat("ab", 32), "0"]:
      check identifierEncodingsMatching("0x" & body) == @["hex"]
      check hexBodyOf("0x" & body) == body

  test "a non-hex query is hash-like now and was NOT before — the window's basis":
    # The compatibility window rests on this: a client built before the widening
    # classified every non-hex string as `qsText`, so it never asked the index
    # about one, so the hex-only `/idx/hash/1/` was complete for every question
    # it could be asked. `qsEncodedId` is what changed.
    check qsEncodedId in shapesOf(SolAddr)
    check qsEncodedId in shapesOf(AdaAddr)
    check isHashLike(shapesOf(SolAddr))
    # …and the hex shapes are untouched, which is the other half.
    check shapesOf(HexHash) == {qsHash32}
    check qsEncodedId notin shapesOf(HexHash)
    check qsText in shapesOf("a plain name")

  test "FORMAT 1's encode path refuses too, and does not reach parseHexInt":
    # THE GAP THE MUTANT FOUND, PINNED SO IT CANNOT COME BACK. For one revision
    # only the format-2 arm keyed through `identifierIndexKey`; format 1 called
    # the hex parser directly. So `just byte-identity-mutant` still killed the
    # demo producer with `invalid hex integer: 0x` — the exact crash this whole
    # step replaced, surviving on the one path left in FRONT of the parser.
    #
    # The shard below is all-`hex` by declaration, so it takes the format-1 arm,
    # and its identifier is not writable in hex.
    var msg = ""
    try:
      discard encodeHashShard(@[HashEntry(encoding: "hex", identifier: "0xQQQQ",
                                          chain: "c", kind: hkTx)], 2)
    except ValueError as e:
      msg = e.msg
    check msg.len > 0
    check "invalid hex integer" notin msg       # NOT the parser's message
    check "identifier encoding 'hex'" in msg
    check "0123456789abcdef" in msg

  test "an SS58 identifier round-trips too — the third row the milestone names":
    # SS58 is base58 of a network prefix plus the account bytes, so its payload
    # rule is base58's and its shard is the leading slice of the whole string.
    # Named separately because the deliverable names all three, and because its
    # length band is the one that distinguishes it from a Solana address.
    const Ss58 = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY"
    check Ss58.len == 48
    check identifierEncodingsMatching(Ss58) == @["ss58"]
    # The SEGMENT folds (`shardKey.foldKey` — a shard key names a file) and the
    # IDENTIFIER does not, which the two lines below assert together.
    check hashPrefix("ss58", Ss58, 2) == "5g"
    check identifierIndexKey("ss58", Ss58) == Ss58
    let bytes = encodeHashShard(@[HashEntry(encoding: "ss58", identifier: Ss58,
                                            chain: "polkadot", kind: hkAddress)], 2)
    let dec = decodeHashShard(bytes)
    check dec.err.len == 0
    check dec.entries[0].identifier == Ss58
    check dec.entries[0].encoding == "ss58"
    check lookupHash(bytes, "ss58", Ss58).len == 1
    # …and the client reaches the same shard from the query alone. ONE probe,
    # because a 48-character SS58 account is not admissible under any other
    # path-safe row — which is checked rather than assumed, since the whole
    # point of §5.6 is that some queries are admissible under two.
    let probes = indexProbesOf(Ss58)
    check probes.len == 1
    check hashPrefix(probes[0].encoding, probes[0].identifier, 2) == "5g"

  test "an identifier kind code maps to the kind a registry row declares":
    check identifierKindOf(hkTx) == KindTransaction
    check identifierKindOf(hkBlock) == KindBlock
    check identifierKindOf(hkAddress) == KindAddress
    check identifierKindOf(0) == ""

# ---------------------------------------------------------------------------
# A BUNDLE IS THE BYTES ITS ID NAMES (SEC-962). A source pointer names a bundle by its
# `sourceBundleId` and by its path; the validator hashes the bytes at the path and
# refuses, naming the pointer, a bundle that does not hash to the id. The subject is a
# real demo tree with one bundle altered by one byte after it was written.
# ---------------------------------------------------------------------------

suite "a source bundle's bytes hash to the id its pointer names":
  test "CONTROL: every demo bundle hashes to its id, and the tree validates":
    let outDir = tmp("bundle-bytes-ok")
    discard generate(DemoConfig(outDir: outDir, seed: "bundle-bytes",
      traceFixturePath: fixture, traceSourcesDir: sourcesDir))
    check validateTree(outDir).len == 0

  test "a bundle altered after it was written is refused, naming its pointer and id":
    let outDir = tmp("bundle-bytes-bad")
    discard generate(DemoConfig(outDir: outDir, seed: "bundle-bytes",
      traceFixturePath: fixture, traceSourcesDir: sourcesDir))
    var pointerRel, bundleRel, id = ""
    for p in walkDirRec(outDir / "src"):
      if p.endsWith("/current.json"):
        let cur = parseJson(readFile(p))
        if cur{"bundle"}.getStr.len > 0:
          pointerRel = p.relativePath(outDir)
          bundleRel = cur["bundle"].getStr
          id = cur["sourceBundleId"].getStr
          break
    check pointerRel.len > 0
    writeFile(outDir / bundleRel, readFile(outDir / bundleRel) & " ")
    let errs = validateTree(outDir)
    check errs.anyIt(pointerRel in it and ("not to its sourceBundleId " & id) in it)

suite "pointer targets — a tree whose chain pointers name generations held elsewhere":
  # A tree rendered over another deployment's data carries its own pages and the
  # chain pointers it publishes, while the generations those pointers name, and
  # the data plane under them, are already in the bucket and are read from a
  # staged copy of it. `validateTree(site, live)` resolves data-plane objects
  # absent from `site` against `live`, and must check them exactly as if they
  # were in `site`.
  #
  # The shape is built from one demo tree: `live` is a full copy, and `site` is a
  # copy with every generation (`d/<chain>/g/`) and every container (`t/`)
  # removed, so those can only be found in `live`.
  proc splitTree(name: string): tuple[full, site, live: string] =
    result.full = tmp(name & "-full")
    discard generate(DemoConfig(outDir: result.full, seed: "pointer-targets",
                                traceFixturePath: fixture, traceSourcesDir: sourcesDir))
    result.site = tmp(name & "-site")
    result.live = tmp(name & "-live")
    copyDir(result.full, result.site)
    copyDir(result.full, result.live)
    for kind, chainDir in walkDir(result.site / "d"):
      if kind == pcDir: removeDir(chainDir / "g")
    removeDir(result.site / "t")

  proc firstContainer(dir: string): string =
    for p in walkDirRec(dir / "t"):
      if p.extractFilename == "trace.ct": return p
    ""

  test "control: the whole tree validates, with and without a pointer-targets tree":
    let t = splitTree("pt-control-full")
    check validateTree(t.full).len == 0
    check validateTree(t.full, t.live).len == 0
    # The run the command line uses walks the same tree to the same findings,
    # and counts the objects it read.
    let run = validateTreeRun(t.full, progressEvery = 0)
    check run.findings.len == 0
    check run.objects > 0

  test "control: without pointer targets the split tree fails as it always has":
    let t = splitTree("pt-control-split")
    check not dirExists(t.site / "d" / DemoChain / "g")
    let errs = validateTree(t.site)
    check errs.anyIt("dangling" in it and "root.json" in it)

  test "a pointer whose generation lives only in the pointer-targets tree PASSES":
    let t = splitTree("pt-good")
    check not dirExists(t.site / "d" / DemoChain / "g")
    check not dirExists(t.site / "t")
    let errs = validateTree(t.site, t.live)
    if errs.len > 0:
      for e in errs: echo "  ERR ", e
    check errs.len == 0

  test "a pointer to a generation neither tree holds FAILS":
    let t = splitTree("pt-dangling")
    let ptrPath = t.site / "d" / DemoChain / "current.json"
    var cur = parseFile(ptrPath)
    cur["generation"] = %"gen-that-was-never-published"
    writeJsonNl(ptrPath, cur)
    let errs = validateTree(t.site, t.live)
    check errs.anyIt("gen-that-was-never-published" in it and "dangling" in it)

  test "a corrupted object resolved from the pointer-targets tree FAILS (hash mismatch)":
    let t = splitTree("pt-corrupt")
    check validateTree(t.site, t.live).len == 0     # the same split, intact, passes
    let ct = firstContainer(t.live)
    check ct.len > 0
    let f = open(ct, fmAppend)
    f.write("\0")
    f.close()
    check firstContainer(t.site).len == 0           # so only `live` holds it
    let errs = validateTree(t.site, t.live)
    if errs.len == 0: echo "  no finding after corrupting ", ct
    check errs.anyIt("container." in it and "does not match" in it)

  test "the pointer-targets tree cannot stand in for the tree's own pages":
    let t = splitTree("pt-pages")
    removeFile(t.site / "index.html")
    check fileExists(t.live / "index.html")
    let errs = validateTree(t.site, t.live)
    check errs.anyIt(it.startsWith("index.html"))

  test "a pointer-targets tree that does not exist FAILS":
    let t = splitTree("pt-absent")
    let errs = validateTree(t.site, t.live & "-absent")
    check errs.anyIt("does not exist" in it)


suite "pointer targets: a path in both trees is judged from the tree under test":
  # `pathOf`'s invariant: a data-plane path the tree under test carries is read from
  # it, whatever the pointer-targets tree holds at the same path, and the walk over
  # `/src` lists both trees, so a path only the pointer-targets tree holds is still
  # judged. The two trees here carry the same demo `/src`; each arm makes one copy
  # of one bundle disagree with the other.
  proc twoTrees(name: string): tuple[site, live: string] =
    let full = tmp(name & "-full")
    discard generate(DemoConfig(outDir: full, seed: "both-trees",
                                traceFixturePath: fixture, traceSourcesDir: sourcesDir))
    result.site = tmp(name & "-site")
    result.live = tmp(name & "-live")
    copyDir(full, result.site)
    copyDir(full, result.live)
    for kind, chainDir in walkDir(result.site / "d"):
      if kind == pcDir: removeDir(chainDir / "g")
    removeDir(result.site / "t")

  proc aBundle(dir: string): string =
    ## A published bundle object, tree-relative, chosen deterministically.
    var all: seq[string]
    for p in walkDirRec(dir / "src"):
      if p.endsWith(".json") and p.extractFilename != "current.json":
        all.add p.relativePath(dir)
    all.sort()
    doAssert all.len > 0, "the demo tree publishes no source bundle"
    all[0]

  test "site good and pointer-targets copy corrupt: passes, judged from the site":
    let t = twoTrees("both-live-corrupt")
    let rel = aBundle(t.site)
    writeFile(t.live / rel, "{ not json")
    let errs = validateTree(t.site, t.live)
    for e in errs: echo "  ERR ", e
    check errs.len == 0

  test "site corrupt and pointer-targets copy good: fails":
    let t = twoTrees("both-site-corrupt")
    let rel = aBundle(t.site)
    writeFile(t.site / rel, "{ not json")
    let errs = validateTree(t.site, t.live)
    check errs.anyIt(rel in it and "invalid JSON" in it)

  test "a path only the pointer-targets tree holds is still judged":
    let t = twoTrees("both-live-only")
    let rel = aBundle(t.site)
    let extra = rel.parentDir / "0000000000000000000000000000000000000000.json"
    writeFile(t.live / extra, "{ not json")
    check not fileExists(t.site / extra)
    check validateTree(t.site, t.live).anyIt(extra in it and "invalid JSON" in it)

  test "a path in both trees is listed once":
    # Each object read is counted. The split tree over its pointer targets reads
    # exactly what the whole tree reads alone; listing `/src` in both trees without
    # judging each path once would read every bundle and pointer a second time.
    let t = twoTrees("both-once")
    let full = tmp("both-once-whole")
    copyDir(t.live, full)
    let whole = validateTreeRun(full, progressEvery = 0)
    let split = validateTreeRun(t.site, t.live, progressEvery = 0)
    check whole.findings.len == 0
    check split.findings.len == 0
    check whole.objects > 0
    check split.objects == whole.objects

suite "the tree's own files: links, stray HTML, host control files":
  # What the uploaders upload is every regular file under the tree. The checks here
  # hold the tree to that: a symbolic link is refused (the publisher skips one, so
  # the validated tree and the uploaded tree would differ), an HTML file that is not
  # a page shape the explorer serves is refused, a static host's control file is
  # refused unless it is a well-formed `_headers`.
  let filesBase = tmp("files-base")
  let seed = "files"
  discard generate(DemoConfig(outDir: filesBase, seed: seed, traceFixturePath: fixture,
                              traceSourcesDir: sourcesDir))
  let txHash = synthHash(seed, "tx", 0)

  proc filesTree(name: string): string =
    result = tmp(name)
    copyDir(filesBase, result)

  proc txPage(d: string): string = d / DemoChain / "tx" / txHash / "index.html"

  test "control: the demo tree validates":
    check validateTree(filesTree("files-control")).len == 0

  test "a symbolic link to a file is refused, not followed":
    let d = filesTree("files-link-file")
    let target = tmp("files-link-target") / "index.html"
    copyFile(txPage(filesBase), target)
    createDir(d / DemoChain / "tx" / "linked")
    createSymlink(target, d / DemoChain / "tx" / "linked" / "index.html")
    check validateTree(d).anyIt("symbolic link" in it)

  test "a symbolic link to a directory is refused, and a loop ends the walk":
    let d = filesTree("files-link-loop")
    createSymlink("..", d / "d" / DemoChain / "loop")
    let errs = validateTree(d)
    check errs.anyIt("d/" & DemoChain & "/loop" in it and "symbolic link" in it)
    # The loop is reported once, not walked: no page is found under it.
    check not errs.anyIt("/loop/" in it)

  test "an HTML file that is not a page shape is refused":
    for (name, rel) in [("files-html-stray", "about.html"),
                        ("files-html-deep", DemoChain / "tx" / "page.html"),
                        ("files-html-404-deep", DemoChain / "404.html"),
                        ("files-html-upper", "chains" / "INDEX.HTML")]:
      let d = filesTree(name)
      createDir(parentDir(d / rel))
      writeFile(d / rel, "<!doctype html><html><head></head><body></body></html>")
      let errs = validateTree(d)
      if not errs.anyIt("not a page" in it): echo "  not refused: ", rel
      check errs.anyIt("not a page" in it)

  test "a 404.html at the root is accepted, and carries no island":
    let d = filesTree("files-404")
    writeFile(d / "404.html", "<!doctype html><html><head>" &
      "<meta name=\"robots\" content=\"noindex,nofollow\"></head><body></body></html>")
    let errs = validateTree(d)
    for e in errs: echo "  ERR ", e
    check errs.len == 0
    writeFile(d / "404.html", "<!doctype html><html><head></head><body>" &
      dataScriptOpen & "{}" & dataScriptClose & "</body></html>")
    check validateTree(d).anyIt("404.html" in it and "#bt-data" in it)

  test "a static host's control file other than _headers is refused":
    for f in ["_redirects", "_routes.json", "_worker.js"]:
      let d = filesTree("files-ctl-" & f.replace(".", "-"))
      writeFile(d / f, "/* /index.html 200\n")
      let errs = validateTree(d)
      if not errs.anyIt(f in it and "control file" in it): echo "  not refused: ", f
      check errs.anyIt(f in it and "control file" in it)
    let d = filesTree("files-ctl-worker-dir")
    createDir(d / "_worker.js")
    writeFile(d / "_worker.js" / "index.js", "export default {}\n")
    check validateTree(d).anyIt("_worker.js" in it and "control file" in it)

  test "a _headers file is accepted only as the store's own rules for files it holds":
    var container = ""
    for p in walkDirRec(filesBase / "t"):
      if p.endsWith(".ct"): container = p.relativePath(filesBase); break
    doAssert container.len > 0, "the demo tree publishes no container"
    let good = filesTree("files-headers-good")
    let pointer = "d" / DemoChain / "current.json"
    doAssert fileExists(good / pointer), "the demo tree publishes no pointer"
    let immutableYear = "public, max-age=31536000, immutable"
    # A key may hold `=`, as a padded base64 identifier does.
    let padded = "aGFzaA==/index.html"
    createDir(good / "aGFzaA==")
    writeFile(good / padded, "<!doctype html>")
    writeFile(good / "_headers", "/" & container & "\n  Content-Encoding: br\n" &
      "/" & pointer & "\n  Cache-Control: " & cacheControlFor(pointer) & "\n" &
      "/" & padded & "\n  Cache-Control: " & cacheControlFor(padded) & "\n")
    let errs = validateTree(good)
    for e in errs: echo "  ERR ", e
    check errs.len == 0
    for (name, body, why) in [
        ("files-headers-other", "/" & container & "\n  Access-Control-Allow-Origin: *\n",
         "Content-Encoding"),
        # A pointer kept for a year, and a key the policy gives no header: both refused.
        ("files-headers-cache", "/" & pointer & "\n  Cache-Control: " & immutableYear & "\n",
         "cache policy"),
        ("files-headers-cache-none", "/" & container & "\n  Cache-Control: " &
         immutableYear & "\n", "it has none"),
        ("files-headers-cache-empty", "/" & container & "\n  Cache-Control:\n",
         "it has none"),
        ("files-headers-cache-orphan", "  Cache-Control: no-store\n", "no path"),
        # A path the file lookup and the host would read differently: cut at a NUL, or
        # decoded, or cut at a query. Each starts with a name the tree holds.
        ("files-headers-nul", "/" & container & "\0/%2e%2e/index.html\n" &
         "  Content-Encoding: br\n", "printable ASCII"),
        ("files-headers-percent", "/%64/" & DemoChain & "/current.json\n" &
         "  Content-Encoding: br\n", "names no file"),
        ("files-headers-percent-name", "/odd%2ejson\n  Content-Encoding: br\n",
         "names no file"),
        ("files-headers-query-name", "/odd?x\n  Content-Encoding: br\n", "names no file"),
        ("files-headers-cr", "/" & container & "\r\n  Content-Encoding: br\n",
         "printable ASCII"),
        ("files-headers-non-ascii", "/" & container & "\n  Content-Encoding: br\n# \xc3\xa9\n",
         "printable ASCII"),
        ("files-headers-glob", "/*\n  Content-Encoding: br\n", "names no file"),
        ("files-headers-missing", "/t/none.ct\n  Content-Encoding: br\n", "names no file"),
        ("files-headers-enc", "/" & container & "\n  Content-Encoding: gzip\n", "gzip"),
        ("files-headers-orphan", "  Content-Encoding: br\n", "no path"),
        # A path that climbs out of the tree, or reaches its file the long way round,
        # names no file in it even when the file it lands on exists.
        ("files-headers-up", "/t/../" & container & "\n  Content-Encoding: br\n",
         "names no file"),
        ("files-headers-double", "//" & container & "\n  Content-Encoding: br\n",
         "names no file"),
        ("files-headers-outside", "/../outside.txt\n  Content-Encoding: br\n",
         "names no file")]:
      let d = filesTree(name)
      writeFile(d / "_headers", body)
      # The file the escaping path lands on exists, so only the path rule refuses it.
      if name == "files-headers-outside": writeFile(d.parentDir / "outside.txt", "x")
      # A file whose name holds the character exists too, for the same reason.
      if name == "files-headers-percent-name": writeFile(d / "odd%2ejson", "{}")
      if name == "files-headers-query-name": writeFile(d / "odd?x", "{}")
      let errs = validateTree(d)
      if not errs.anyIt("_headers" in it and why in it):
        echo "  not refused: ", name
        for e in errs: echo "    ERR ", e
      check errs.anyIt("_headers" in it and why in it)

suite "the accepted-generations record, as published":
  # `d/<chain>/accepted.json` and the pointer's `acceptedHead`, judged as the
  # publisher writes them: the record parses, its hash chain verifies, the pointer
  # names its head, and every generation it lists is still published with the root
  # bytes it was accepted with, at the schema floor, under a rule set the validator
  # knows. No page is judged against the record. The generations besides the current
  # one are whole copies of it, so a finding is the record's and nothing else's.
  let genBase = tmp("acc-base")
  discard generate(DemoConfig(outDir: genBase, seed: "acc", traceFixturePath: fixture,
                              traceSourcesDir: sourcesDir))
  let cur = parseFile(genBase / "d" / DemoChain / "current.json")["generation"].getStr

  proc genTree(name: string): string =
    result = tmp(name)
    copyDir(genBase, result)

  proc copyGeneration(tree, gen: string) =
    ## Generation `cur` copied as generation `gen`, its root's paths rewritten to
    ## name its own objects: a whole generation the chain pointer does not name.
    let src = tree / "d" / DemoChain / "g" / cur
    let dst = tree / "d" / DemoChain / "g" / gen
    copyDir(src, dst)
    var root = parseJson(readFile(dst / "root.json").replace(
      "/g/" & cur & "/", "/g/" & gen & "/"))
    root["generation"] = %gen
    writeJsonNl(dst / "root.json", root)

  proc recordFor(d: string, gens: openArray[string],
                 under = ValidationRules): AcceptedRecord =
    ## A record accepting `gens`, in order, over the roots `d` holds now.
    result = AcceptedRecord(chain: DemoChain)
    for g in gens:
      let bytes = readFile(d / rootPath(DemoChain, g))
      result.entries.add result.nextEntry(g, MinArtifactSchemaVersion, rootDigest(bytes),
                                          under)

  proc publishRecord(d: string, r: AcceptedRecord, head = "") =
    ## `r` as the chain's record, and `head` (the record's own by default) in
    ## `current.json`, as the publisher writes them.
    writeFile(d / acceptedPath(DemoChain), serialize(r))
    var c = parseFile(d / "d" / DemoChain / "current.json")
    c["acceptedHead"] = %(if head.len > 0: head else: r.head)
    writeJsonNl(d / "d" / DemoChain / "current.json", c)

  proc withGenerations(name: string): string =
    result = genTree(name)
    copyGeneration(result, "2")
    copyGeneration(result, "3")

  test "control: a record over three published generations conforms":
    let d = withGenerations("acc-control")
    publishRecord(d, recordFor(d, [cur, "2", "3"]))
    let errs = validateTree(d)
    for e in errs: echo "  ERR ", e
    check errs.len == 0

  test "a tampered entry, a truncated record, a foreign head, a broken link: each fails":
    let base = withGenerations("acc-chain-base")
    let good = recordFor(base, [cur, "2", "3"])
    # A tampered entry: generation 2's digest changed, so entry 3's link breaks.
    block:
      let d = withGenerations("acc-chain-tamper")
      var r = good
      r.entries[1].rootSha256 = rootDigest("something else")
      publishRecord(d, r, head = good.head)
      check validateTree(d).anyIt("hash chain does not verify" in it)
    # Truncated: the last entry removed; the pointer's head names it.
    block:
      let d = withGenerations("acc-chain-trunc")
      var r = good
      r.entries.setLen(2)
      publishRecord(d, r, head = good.head)
      check validateTree(d).anyIt("acceptedHead" in it and "truncated" in it)
    # A head that is no entry's hash.
    block:
      let d = withGenerations("acc-chain-head")
      publishRecord(d, good, head = rootDigest("not a head"))
      check validateTree(d).anyIt("acceptedHead" in it and "hash of no entry" in it)
    # A broken prev link: entry 2 linked to the genesis.
    block:
      let d = withGenerations("acc-chain-prev")
      var r = good
      r.entries[1].prev = genesis(DemoChain)
      publishRecord(d, r, head = good.head)
      check validateTree(d).anyIt("hash chain does not verify" in it and "links to" in it)
    # The rule set is inside the hash: changing it breaks the chain too.
    block:
      let d = withGenerations("acc-chain-under")
      var r = good
      r.entries[0].validatedUnder = "blocktracer/validation-rules/other"
      publishRecord(d, r, head = good.head)
      check validateTree(d).anyIt("hash chain does not verify" in it)

  test "a listed root that changed, a schema below the floor, a mismatched schema: not accepted":
    let d = withGenerations("acc-listed-bad")
    var r = AcceptedRecord(chain: DemoChain)
    r.entries.add r.nextEntry(cur, MinArtifactSchemaVersion,
      rootDigest(readFile(d / rootPath(DemoChain, cur))), ValidationRules)
    r.entries.add r.nextEntry("2", MinArtifactSchemaVersion,
      rootDigest(readFile(d / rootPath(DemoChain, "2"))), ValidationRules)
    r.entries.add r.nextEntry("3", MinArtifactSchemaVersion - 1,
      rootDigest(readFile(d / rootPath(DemoChain, "3"))), ValidationRules)
    publishRecord(d, r)
    # Generation 2's root is changed after it was accepted.
    var root2 = parseFile(d / rootPath(DemoChain, "2"))
    root2["probe"] = %1
    writeJsonNl(d / rootPath(DemoChain, "2"), root2)
    let errs = validateTree(d)
    check errs.anyIt("entries[2]" in it and "root changed after it was accepted" in it)
    check errs.anyIt("entries[3]" in it and "below the schema floor" in it)
    check not errs.anyIt("entries[" & cur & "]" in it)

  test "an entry made under a rule set the validator does not know is a finding":
    let d = withGenerations("acc-unknown-rules")
    publishRecord(d, recordFor(d, [cur, "2"], under = "blocktracer/validation-rules/later"))
    check validateTree(d).anyIt("entries[" & cur & "]" in it and
      "a rule set this validator does not know" in it)

  test "an acceptedHead with no record, and a record with no acceptedHead, each fail":
    block:
      let d = genTree("acc-head-only")
      var c = parseFile(d / "d" / DemoChain / "current.json")
      c["acceptedHead"] = %recordFor(d, [cur]).head
      writeJsonNl(d / "d" / DemoChain / "current.json", c)
      check validateTree(d).anyIt("record was removed" in it)
    block:
      let d = genTree("acc-record-only")
      writeFile(d / acceptedPath(DemoChain), serialize(recordFor(d, [cur])))
      check validateTree(d).anyIt("records no acceptedHead" in it)

  test "an entry with a member outside its hash, or a malformed digest, is refused":
    block:
      let d = genTree("acc-extra-member")
      let r = recordFor(d, [cur])
      publishRecord(d, r)
      var n = parseFile(d / acceptedPath(DemoChain))
      n["entries"][0]["note"] = %"outside the hash"
      writeFile(d / acceptedPath(DemoChain), n.pretty & "\n")
      check validateTree(d).anyIt("outside the entry's hash" in it)
    block:
      let d = genTree("acc-bad-digest")
      var r = AcceptedRecord(chain: DemoChain)
      r.entries.add r.nextEntry(cur, MinArtifactSchemaVersion, "sha256:NOT-HEX",
                                ValidationRules)
      publishRecord(d, r)
      check validateTree(d).anyIt("64 lowercase hex digits" in it)

  test "the receipt: issued for a conforming tree, with the rule set; never for a refused one":
    let d = genTree("acc-receipt")
    let r = validateTreeRunWithReceipt(d)
    check r.findings.len == 0 and r.notMeasured.len == 0
    check r.receipt != nil
    check r.receipt["format"].getStr == ValidationReceiptFormat
    let gens = r.receipt["generations"].getElems
    check gens.len == 1
    check gens[0]["chain"].getStr == DemoChain
    check gens[0]["generation"].getStr == cur
    check gens[0]["rootSha256"].getStr == rootDigest(readFile(d / rootPath(DemoChain, cur)))
    check gens[0]["artifactSchemaVersion"].getInt == MinArtifactSchemaVersion
    check gens[0]["validatedUnder"].getStr == ValidationRules
    # A tree with a finding gets no receipt.
    let bad = genTree("acc-receipt-refused")
    writeFile(bad / "stray.html", "<p>not a page</p>")
    let rb = validateTreeRunWithReceipt(bad)
    check rb.findings.len > 0
    check rb.receipt == nil
    # A root that declares no schema version gets no receipt, and says why.
    let nov = genTree("acc-receipt-noversion")
    var root = parseFile(nov / rootPath(DemoChain, cur))
    root.delete("artifactSchemaVersion")
    writeJsonNl(nov / rootPath(DemoChain, cur), root)
    let rn = validateTreeRunWithReceipt(nov)
    check rn.receipt == nil
    check rn.findings.anyIt("no artifactSchemaVersion" in it.message and
                            "no validation receipt" in it.message)
