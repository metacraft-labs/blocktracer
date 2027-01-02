## Self-test for `blocktracer-rehearse` — does the coverage gate BITE?
##
## A rehearsal that refuses is only worth something if it refuses the right
## things, and a coverage contract is only worth something if it is SATISFIABLE
## — a gate that can never be green gets turned off, and a gate that is always
## green measures nothing. So this suite asserts both ends:
##
##   * a HEALTHY corpus reaches every cell of the contract and produces no
##     finding. Without this the tool would be indistinguishable from one that
##     always refuses.
##   * each DELIBERATELY BROKEN corpus produces the specific finding it should,
##     and only that one.
##
## and, in between, the claim the whole tool rests on:
##
##   * `--mode partial` meets **the same set of cells** as `--mode full` over
##     the same corpus, at a fraction of the objects. That is the sufficiency
##     argument, measured rather than asserted.
##
## The unit blocks at the top cover three bugs that were IN this tool and were
## found by running it against a real 878-object publish tree rather than by
## reading it. Each produced confident, wrong output and no error:
##
##   * `chainOf` read a top-level directory off an entry page, so `about/` was
##     a chain; the drill then reported three false defects about the lease,
##     the resume and the pointer flip.
##   * `generationOf` indexed `d/{chain}/g/{gen}` one segment off, so every key
##     reported generation "" and the generation dimension silently vanished.
##   * `mentions` was a substring test, so a registry that had lost `demo`
##     still "mentioned" it via `demo-rehearsal-b` — the check passed on the
##     one input it was written for.

import std/[algorithm, json, os, sequtils, strutils, tables, unittest]

import ../src/blocktracer/chain/source_display
import ../src/blocktracer/contract/ids
import ../src/blocktracer/publish/objectstore
import ../src/blocktracer/publish/publisher
import ../src/blocktracer/rehearse/corpus
import ../src/blocktracer/rehearse/coverage
import ../src/blocktracer/rehearse/drill
import ../src/blocktracer/rehearse/register
import ./runtmp

# ---------------------------------------------------------------------------
# A synthetic corpus: small, and carrying at least one object of every class
# `classOf` can emit, because that is what the contract asks for.
# ---------------------------------------------------------------------------

proc w(dir, key, data: string) =
  createDir parentDir(dir / key)
  writeFile(dir / key, data)

proc buildTree(dir, chain: string, gens: seq[string],
               registryChains: seq[string], extraKeys: seq[string] = @[]) =
  removeDir dir
  createDir dir
  # release assets — the one class the demo generator never emits
  w(dir, "assets/fonts/Test-Regular.woff2", "\x00\x01woff2-bytes")
  w(dir, "assets/hydrate.js", "// hydration bundle\n")
  # The site home — a WHOLE-SITE object, so it names every chain the tree's
  # registry does. An earlier fixture had it name only its own chain, and the
  # drill correctly reported the second tree's publish as losing the first
  # chain from `index.html`. That was the fixture being wrong and the check
  # being right, and it is written this way so the distinction stays visible.
  w(dir, "index.html",
    "<!doctype html><title>BlockTracer</title>" &
    registryChains.mapIt("<a href=\"/" & it & "\">" & it & "</a>").join(""))
  # entry pages
  w(dir, chain & "/tx/0xaa/index.html", "<!doctype html>tx page")
  w(dir, chain & "/block/0xbb/index.html", "<!doctype html>block page")
  # input-addressed trace container + its manifest. The key is derived from the
  # trace's inputs, so every producer tree that carries this key carries THESE
  # bytes, whichever chain the tree is for. Two trees that disagree on it are a
  # determinism incident, and the publisher refuses to publish either over the
  # other (Trace-Artifacts §2.8a). An earlier fixture put the chain's name in the
  # bytes, and the drill's whole-site publish (B2), which takes the shared
  # objects from the second tree, was refused over the first tree's container.
  # That was the fixture being wrong and the refusal being right.
  let container = "CTFS\x00container-bytes-for-ccddeeff"
  w(dir, "t/aa/bb/ccddeeff/trace.ct", container)
  w(dir, "t/aa/bb/ccddeeff/manifest.json",
    $(%*{"traceArtifactId": "ccddeeff",
         "container": {"hash": "sha256:deadbeef", "bytes": container.len}}) & "\n")
  # Immutable content. Enough of it that a partial selection is genuinely
  # smaller than the whole — a fixture where `--mode partial` selects every
  # object cannot demonstrate anything about partial selection.
  for i in 1 .. 12:
    let h = "0x" & align($i, 2, '0')
    w(dir, "d/" & chain & "/block/" & h & ".json",
      $(%*{"chain": chain, "height": i, "hash": h}) & "\n")
    w(dir, "d/" & chain & "/tx/" & h & "a.json",
      $(%*{"chain": chain, "hash": h & "a"}) & "\n")
    w(dir, "d/" & chain & "/ts/1/" & h & "a.json", $(%*{"overlay": 1}) & "\n")
  # two segment RANGES, so the cardinality cell is reachable
  w(dir, "d/" & chain & "/seg/aa/0xaaaa/1-1.json", $(%*{"from": 1, "to": 1}) & "\n")
  w(dir, "d/" & chain & "/seg/aa/0xaaaa/2-2.json", $(%*{"from": 2, "to": 2}) & "\n")
  # index shards (two) and the names-index pointer
  w(dir, "idx/hash/1/00.bin", "\x00shard-zero")
  w(dir, "idx/hash/1/01.bin", "\x00shard-one")
  w(dir, "idx/" & chain & "/names/meta.json", $(%*{"version": 1}) & "\n")
  # source bundle + its moving pointer
  # The pointer names its bundle by both its id and its path, and the two are one
  # bundle: the shape every reader of a pointer admits (SEC-962).
  const bundleHex = "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"
  w(dir, "src/" & chain & "/0xcode/" & bundleHex & ".json", $(%*{"files": []}) & "\n")
  w(dir, "src/" & chain & "/0xcode/current.json",
    $(%*{"chain": chain, "codeHash": "0xcode", "sourceBundleId": "sha1:" & bundleHex,
         "bundle": "src/" & chain & "/0xcode/" & bundleHex & ".json"}) & "\n")
  # labels — a chain-scoped pointer, outside generations
  w(dir, "d/" & chain & "/labels/0.json", $(%*{"labels": {}}) & "\n")
  # generations
  for g in gens:
    w(dir, "d/" & chain & "/g/" & g & "/height/0.json",
      $(%*{"chain": chain, "epoch": 0, "heights": {"1": "0x01", "2": "0x02"}}) & "\n")
    w(dir, "d/" & chain & "/g/" & g & "/blocks/0.json",
      $(%*{"chain": chain, "epoch": 0, "blocks": ["0x01", "0x02"]}) & "\n")
    w(dir, "d/" & chain & "/g/" & g & "/root.json",
      $(%*{"contractVersion": 1, "chain": chain, "generation": g,
           "maps": {"summary": "d/" & chain & "/g/" & g & "/summary.json",
                    "height": ["d/" & chain & "/g/" & g & "/height/0.json"]}}) & "\n")
  # the visibility pointer, naming the last generation
  w(dir, "d/" & chain & "/current.json",
    $(%*{"chain": chain, "generation": gens[^1],
         "head": {"height": 2, "hash": "0x02"}}) & "\n")
  # the registry
  var chainsNode = newJObject()
  for c in registryChains:
    chainsNode[c] = %*{"recorder": {"id": "test"}, "traceSchema": "ctfs/v4",
                       "identifierEncoding": {"address": "hex", "block": "hex",
                                              "transaction": "hex"}}
  w(dir, "registry/chains.v1.json", $(%*{"version": 1, "chains": chainsNode}) & "\n")
  for k in extraKeys: w(dir, k, "extra\n")

const
  judgedClasses = ["0xc1", "0xc2", "0xc3", "0xc4", "0xc5", "0xc6"]
  withheldClass = "0xc3a"
  staleFirst = "0".repeat(40)   ## a bundle no pointer names, first in its bucket
  staleLast = "f".repeat(40)    ## and one that is last

proc namedBundleKey(dir, chain, codeHash: string): string =
  parseJson(readFile(dir / sourcePointerPath(chain, codeHash)))["bundle"].getStr

proc buildJudgedTree(dir, chain: string) =
  ## One chain, one generation, and THE SOURCE-DISPLAY RULE JUDGES IT, as it judges
  ## the demo chain: its row names the recorder the rule covers, so the publisher
  ## opens the bundle of every pointer it serves before it switches. More classes
  ## than a bucket takes, and two superseded bundles named so that they are the first
  ## and the last of the bundle bucket: at `perBucket` 1 and 2 the bucket alone picks
  ## no bundle that any pointer names.
  buildTree(dir, chain, @["1"], @[chain])
  removeDir dir / "src"             # `buildTree`'s bundle is not named by its bytes
  proc bundle(codeHash, text: string): string =
    (%*{"codeHash": codeHash, "chain": chain, "provider": SyntheticFixtureProvider,
        "compiler": {"name": "nargo"}, "debug": newJObject(),
        "sources": {"main.nr": {"content": text}}}).pretty & "\n"
  for c in judgedClasses:
    let bytes = bundle(c, "fn main() {} // " & c)
    let id = contentHashSha1(bytes)
    let key = sourceBundleObjectPath(chain, c, id)
    w(dir, key, bytes)
    w(dir, sourcePointerPath(chain, c),
      $(%*{"chain": chain, "codeHash": c, "sourceBundleId": id, "bundle": key}) & "\n")
  for name in [staleFirst, staleLast]:
    w(dir, "src/" & chain & "/0xc1/" & name & ".json", bundle("0xc1", name))
  w(dir, sourcePointerPath(chain, withheldClass),
    $withdrawalPointer(chain, withheldClass) & "\n")
  w(dir, "d/" & chain & "/g/1/summary.json",
    $(%*{"chain": chain, "generation": "1", "sourceDecision": SourceDecisionRule,
         "provenance": {"kind": "synthetic"}}) & "\n")
  let reg = dir / "registry/chains.v1.json"
  var j = parseJson(readFile(reg))
  j["chains"][chain]["recorder"]["id"] = %"aztec-avm"
  writeFile(reg, $j & "\n")
  doAssert chainJudgedBySourceDisplay(dir, chain)

proc scratch(name: string): string =
  result = testRunDir("bt-trehearse-") / name
  removeDir result
  createDir result

proc runOver(trees: seq[string], name: string, mode = rmPartial,
             derive = true, perBucket = 3): DrillReport =
  var o = defaultDrillOptions()
  o.mode = mode
  o.derive = derive
  o.perBucket = perBucket
  o.workDir = scratch(name & "-work")
  runDrill(trees, o)

func findingIdsOf(r: DrillReport): seq[string] =
  result = r.findings.mapIt(it.id)
  result.sort()
  result = result.deduplicate(isSorted = true)

# ═══ units — the three bugs that were in this tool ═════════════════════════

suite "path reading: a chain is a directory under d/, not a top-level folder":
  test "chainsIn reads d/ and ignores static page directories":
    let keys = @["d/aztec/current.json", "d/aztec-testnet/current.json",
                 "about/index.html", "chains/index.html", "404.html",
                 "aztec/tx/0xaa/index.html"]
    check chainsIn(keys) == @["aztec", "aztec-testnet"]

  test "MUTATION BITE: reading the page directory instead would give four":
    # The defect this replaced, spelled out: the entry-page rule alone cannot
    # tell `aztec/tx/…` from `about/…`, and on the real publish tree it named
    # `about` as the corpus's first chain.
    let keys = @["about/index.html", "chains/index.html", "aztec/tx/0xaa/index.html"]
    var byPageDir: seq[string] = @[]
    for k in keys:
      let d = k.split('/')[0]
      if d notin byPageDir: byPageDir.add d
    check byPageDir.len == 3          # what the old rule saw
    check chainsIn(keys).len == 0     # what the tree actually declares

  test "generationOf indexes d/{chain}/g/{gen}, not one segment over":
    check generationOf("d/demo/g/7/root.json") == "7"
    check generationOf("d/demo/g/7/addr/aa/0xaa.json") == "7"
    check generationOf("d/demo/block/0x01.json") == ""
    check generationOf("idx/hash/1/00.bin") == ""

  test "familyOf splits ocContent into the sub-kinds the selector must see":
    # `classOf` calls all four `ocContent`; a selector bucketed on class alone
    # took three keys from a bucket of 78 and picked no `seg/` object at all.
    check familyOf("d/demo/block/0x01.json") == "block"
    check familyOf("d/demo/seg/aa/0xaa/1-1.json") == "seg"
    check familyOf("d/demo/tx/0xaa.json") == "tx"
    check classOf("d/demo/block/0x01.json") == classOf("d/demo/seg/aa/0xaa/1-1.json")

  test "two addresses in one block are one block range, whatever their names' hashes":
    let a = "d/demo/seg/aa/0xaa/1-1-" & "a".repeat(32) & ".json"
    let b = "d/demo/seg/bb/0xbb/1-1-" & "b".repeat(32) & ".json"
    check Tree(keys: @[a, b]).addressRangesOf == @["1-1"]
    check Tree(keys: @[a, b, "d/demo/seg/aa/0xaa/2-2.json"]).addressRangesOf == @["1-1", "2-2"]

suite "mentions is a token test, because a substring test cannot see the loss":
  test "a chain named as a JSON key or a path segment is mentioned":
    check mentions("""{"chains":{"demo":{}}}""", "demo")
    check mentions("idx/demo/names/meta.json", "demo")
    check mentions("demo", "demo")

  test "MUTATION BITE: the superstring that defeated the substring version":
    # This is the exact input the first version got wrong: a registry that had
    # LOST `demo` and gained `demo-rehearsal-b` still contained the characters.
    let robbed = """{"chains":{"demo-rehearsal-b":{"recorder":{}}}}"""
    check "demo" in robbed            # the old test said: still there
    check not mentions(robbed, "demo")  # the token test says: gone

  test "real-corpus shape, not only the derived one":
    check not mentions("""{"chains":{"aztec-testnet":{}}}""", "aztec")
    check mentions("""{"chains":{"aztec-testnet":{},"aztec":{}}}""", "aztec")

# ═══ selection ═════════════════════════════════════════════════════════════

suite "partial selection is bounded and keeps what the contract asks about":
  setup:
    let dir = scratch("sel")
    buildTree(dir / "t", "demo", @["1", "2"], @["demo"])
    let all = treeKeys(dir / "t")

  test "every mandatory object survives the selection":
    let sel = selectKeys(dir / "t", all, rmPartial, 1)
    for k in all:
      if classOf(k) == ocCurrent or k.startsWith("registry/") or
         k == "index.html" or (k.startsWith("idx/") and k.endsWith("meta.json")) or
         (k.endsWith("/root.json") and "/g/" in k):
        check k in sel

  test "both segment ranges are selected, at per-bucket 2":
    let sel = selectKeys(dir / "t", all, rmPartial, 2)
    var ranges: seq[string] = @[]
    for k in sel:
      if "/seg/" in k and extractFilename(k) notin ranges:
        ranges.add extractFilename(k)
    check ranges.len >= 2

  test "partial is smaller than full and full is everything":
    check selectKeys(dir / "t", all, rmFull, 3) == all
    check selectKeys(dir / "t", all, rmPartial, 1).len < all.len

suite "a source pointer that is selected takes the bundle it names":
  setup:
    let dir = scratch("closed")
    let tree = dir / "t"
    buildJudgedTree(tree, "demo")
    let all = treeKeys(tree)

  test "the named bundle is in, for every pointer taken, and no other class's":
    for perBucket in [1, 2]:
      let sel = selectKeys(tree, all, rmPartial, perBucket)
      let pointers = sel.filterIt(it.startsWith("src/") and classOf(it) == ocPointer)
      # The pointers are sampled, so fewer than the tree has: what follows is about a
      # selection and not about everything.
      check pointers.len == perBucket
      var named: seq[string] = @[]
      for p in pointers: named.add namedBundleKey(tree, "demo", p.split('/')[2])
      for b in named: check b in sel
      # And the bucket itself picked none of them: only the pointers brought them in.
      let stale = sel.filterIt(staleFirst in it or staleLast in it)
      check stale.len == perBucket
      check sel.countIt(classOf(it) == ocSourceBundle) == perBucket + named.len

  test "a pointer that names no bundle, or one that is not in the tree, adds nothing":
    removeFile tree / namedBundleKey(tree, "demo", "0xc1")
    w(tree, sourcePointerPath("demo", "0xc6"), "not JSON")
    let keys = treeKeys(tree)
    let sel = selectKeys(tree, keys, rmPartial, 2)
    check sourcePointerPath("demo", "0xc1") in sel
    check sourcePointerPath("demo", "0xc6") in sel
    for k in sel: check k in keys
    check sel.countIt(classOf(it) == ocSourceBundle) == 2       # the two stale ones

  test "a generation's summary is taken, wherever it sorts in its bucket":
    # The publisher refuses to switch a judged chain whose summary it cannot read.
    w(tree, "d/demo/g/1/about.json", "{}\n")
    let sel = selectKeys(tree, treeKeys(tree), rmPartial, 1)
    check "d/demo/g/1/about.json" in sel
    check "d/demo/g/1/summary.json" in sel

suite "a derived chain is a legitimate tree of its own chain":
  setup:
    let dir = scratch("derived")
    let tree = dir / "t"
    buildJudgedTree(tree, "demo")
    let source = materialise(tree, dir / "t0", "T0", treeKeys(tree))
    let derived = deriveChainTree(source, dir / "b", "demo", "demo-b")

  test "every source pointer reads as its own chain's and names a bundle that is there":
    for c in judgedClasses:
      let p = readSourcePointer(parseJson(derived.readKey(sourcePointerPath("demo-b", c))),
                                "demo-b", c)
      check p.why == ""
      check p.kind == pkNames
      check p.bundle in derived.keys
      check bundleBytesWhyNot(p.sourceBundleId, derived.readKey(p.bundle), p.bundle) == ""
    let withheld = readSourcePointer(
      parseJson(derived.readKey(sourcePointerPath("demo-b", withheldClass))),
      "demo-b", withheldClass)
    check withheld.kind == pkWithheld

  test "no pointer and no generation object names the first chain":
    var read = 0
    for k in derived.keys:
      if chainOf(k) != "demo-b" and not k.startsWith("idx/demo-b/"): continue
      if classOf(k) notin {ocCurrent, ocPointer, ocGenRoot, ocGenMap}: continue
      inc read
      checkpoint k
      check not mentions(derived.readKey(k), "demo")
    check read >= judgedClasses.len + 6
    check generationsReadByRoot(parseJson(derived.readKey("d/demo-b/g/1/root.json")),
                                "demo-b") == @["1"]

  test "the tree it was derived from is unchanged":
    for c in judgedClasses:
      let k = sourcePointerPath("demo", c)
      check parseJson(readFile(tree / k))["chain"].getStr == "demo"
      check source.readKey(k) == readFile(tree / k)

# ═══ the register, which must fail in BOTH directions ══════════════════════

suite "the known-findings register is not an exemption list":
  setup:
    let dir = scratch("reg")
    let path = dir / "known.json"
    proc writeRegister(body: JsonNode) =
      writeFile(path, $(%*{"known_findings": body}) & "\n")
    let full = %*{
      "reason": "r", "cause": "c", "subject": "s",
      "closed_by": "cb", "evidence": "e", "recorded": "2026-09-29"}

  test "a registered finding that OCCURS does not fail the run":
    writeRegister(%*{"invariant/x": full})
    let rec = reconcile(@["invariant/x"], loadRegister(path), path)
    check rec.clean()
    check rec.excused == @["invariant/x"]

  test "an UNREGISTERED finding fails":
    writeRegister(%*{})
    let rec = reconcile(@["invariant/x"], loadRegister(path), path)
    check not rec.clean()
    check rec.unregistered == @["invariant/x"]

  test "a registered finding that STOPS occurring fails, demanding deletion":
    writeRegister(%*{"invariant/x": full})
    let rec = reconcile(@[], loadRegister(path), path)
    check not rec.clean()
    check rec.stale == @["invariant/x"]

  test "an entry missing any of the six fields refuses the register":
    for missing in requiredFields:
      var partial = copy(full)
      partial.delete(missing)
      writeRegister(%*{"invariant/x": partial})
      let rec = reconcile(@["invariant/x"], loadRegister(path), path)
      check not rec.clean()
      check rec.malformed.len == 1
      check missing in rec.malformed[0]

  test "the register this repository ships is well-formed":
    let shipped = currentSourcePath().parentDir.parentDir /
                  "tools" / "rehearse" / "known-findings.json"
    check fileExists(shipped)
    check malformedEntries(shipped).len == 0

# ═══ the healthy corpus: the contract is SATISFIABLE ═══════════════════════

suite "a healthy corpus meets every cell and produces no finding":
  setup:
    # Two chains arriving as TWO producer trees, each carrying a registry that
    # names BOTH — which is the shape "ingest every chain into one tree" makes,
    # and the only tree shape that may legitimately rewrite a global object.
    let dir = scratch("healthy")
    buildTree(dir / "a", "alpha", @["1", "2"], @["alpha", "beta"])
    buildTree(dir / "b", "beta", @["1", "2"], @["alpha", "beta"])

  test "full mode: 100% of the contract, zero findings":
    let r = runOver(@[dir / "a", dir / "b"], "healthy-full", rmFull)
    # Compared as a list, so a failure names the findings and not only their count.
    check r.findingIdsOf() == newSeq[string]()
    check r.ledger.unmet().len == 0
    # The two trees' registries name both chains, so publishing the second tree
    # over the first is ACCEPTED (B1), and so is the whole-site tree (B2). A B1
    # refused for any other reason would meet the `refuses` cell without
    # exercising the registry guard at all.
    check "publish accepted" in r.ledger.cells[cellId(dimInvariant,
      "global-pointer-no-chain-loss/refuses")].witness
    check "accepted" in r.ledger.cells[cellId(dimInvariant,
      "global-pointer-no-chain-loss/accepts")].witness

  test "A4: a tampered input-addressed object is REFUSED, and the drill reports it":
    # The drill republishes a tree whose trace container differs from the stored
    # copy. The publisher refuses that run (Trace-Artifacts §2.8a: never a write);
    # the scenario must run, see the refusal, and leave no finding.
    let r = runOver(@[dir / "a", dir / "b"], "a4-refused", rmFull)
    check "A4 determinism incident" in r.scenariosRun
    check "scenario/A4" notin r.findingIdsOf()
    let cell = r.ledger.cells[cellId(dimBranch, "content-hash/differs")]
    check cell.hits > 0
    check "refused" in cell.witness

  test "partial mode meets THE SAME cells, on a fraction of the objects":
    # This is the tool's whole claim. It is checked as a set equality between
    # the two modes, not as a count: two runs can meet the same NUMBER of cells
    # and meet different ones.
    let full = runOver(@[dir / "a", dir / "b"], "same-full", rmFull)
    let part = runOver(@[dir / "a", dir / "b"], "same-part", rmPartial, perBucket = 2)
    var fullMet, partMet: seq[string] = @[]
    for id, c in full.ledger.cells:
      if c.hits > 0: fullMet.add id
    for id, c in part.ledger.cells:
      if c.hits > 0: partMet.add id
    fullMet.sort(); partMet.sort()
    check partMet == fullMet
    check part.findingIdsOf() == newSeq[string]()
    check part.objectsSelected < part.objectsConsidered

  test "no derivation was needed — the corpus supplied the shapes itself":
    let r = runOver(@[dir / "a", dir / "b"], "healthy-noderive", rmPartial,
                    derive = false)
    check r.derivations.len == 0
    check r.ledger.unmet().len == 0
    check r.findingIdsOf() == newSeq[string]()

# ═══ the broken corpora: each must be REFUSED, by name ═════════════════════

suite "a corpus whose trees each know only their own chain LOSES a chain":
  # ── THIS TEST CHANGED SHAPE, BECAUSE THE PUBLISHER GAINED A GUARD ────────
  #
  # It used to demand `invariant/global-pointer-no-chain-loss` as a FINDING: the
  # drill published tree b over a store holding tree a, then subtracted the
  # global objects and reported that `registry/chains.v1.json` had stopped
  # naming `alpha`. That is detection AFTER the damage, and it was the only
  # thing standing between this corpus and a lost chain.
  #
  # `publishTree` now calls `assertRegistryKeepsKnownChains` BEFORE the lease
  # and before any write, so the second publish is REFUSED and the loss never
  # happens. `drill.nim`'s B1 emits that finding only `if not bRefused` — so the
  # finding being absent is the guard working, and demanding it was demanding
  # that the guard be gone.
  #
  # The property is therefore asserted where it now lives: the refusal, its
  # reason, and the ledger cell that records the measurement either way. The old
  # expectation is kept as the NEGATIVE: if that finding ever comes back, the
  # up-front refusal has stopped refusing.
  test "the registry clobber is REFUSED before the second publish writes":
    let dir = scratch("clobber")
    buildTree(dir / "a", "alpha", @["1", "2"], @["alpha"])   # registry: alpha only
    buildTree(dir / "b", "beta", @["1", "2"], @["beta"])     # registry: beta only
    let r = runOver(@[dir / "a", dir / "b"], "clobber", rmPartial)

    # The coverage cell is MET either way: the property was measured.
    let cell = r.ledger.cells[cellId(dimInvariant,
      "global-pointer-no-chain-loss/refuses")]
    check cell.hits > 0

    # And what it measured is a refusal, naming the object and the chain.
    check "publish refused" in cell.witness
    check "registry/chains.v1.json" in cell.witness
    check "alpha" in cell.witness

    # THE NEGATIVE: the post-hoc finding must NOT appear. It can only appear if
    # the publish was accepted, which is the state this guard exists to prevent.
    check "invariant/global-pointer-no-chain-loss" notin r.findingIdsOf()

suite "a corpus carrying an object no chain's cycle publishes":
  # ── AND THIS ONE CHANGED SHAPE FOR THE SAME REASON, ONE NOTCH EARLIER ────
  #
  # It used to demand `invariant/every-object-is-published` over a tree carrying
  # `404.html` and `about/index.html`, because `publishChain`'s `belongs` was an
  # ALLOWLIST of three site-root names and dropped everything else at exit 0.
  # That rule is gone: `belongs` now asks whether a key is SCOPED TO A CHAIN and
  # carries everything else as site-level, so those two keys are published and
  # the subtraction is empty. The finding's absence is that fix holding.
  #
  # The old corpus is kept, asserting CLEAN, because it is the regression test
  # for the inversion — a return to an allowlist reddens here.
  test "the site-root keys an allowlist used to drop are published now":
    let dir = scratch("orphan")
    buildTree(dir / "a", "alpha", @["1", "2"], @["alpha", "beta"],
              extraKeys = @["404.html", "about/index.html"])
    buildTree(dir / "b", "beta", @["1", "2"], @["alpha", "beta"])
    let r = runOver(@[dir / "a", dir / "b"], "orphan", rmFull)
    check "invariant/every-object-is-published" notin r.findingIdsOf()
    # MET, not merely unviolated: the subtraction ran and found nothing.
    check r.ledger.cells[cellId(dimInvariant,
      "every-object-is-published/holds")].hits > 0

  # THE PROPERTY IS STILL VIOLABLE, and here is the shape that still violates
  # it: a key scoped to a chain the tree does not contain. `belongs` skips it
  # (its first segment is `src/`, and no `src/<chain>/` matches), so it would be
  # absent from the store at exit 0 — which is why `assertEveryObjectIsClaimed`
  # refuses the tree BEFORE the lease. The drill sees that refusal as its A1
  # scenario failing, which is the earliest any caller can see it.
  test "a key scoped to a chain the tree does not contain is REFUSED up front":
    let dir = scratch("misfiled")
    buildTree(dir / "a", "alpha", @["1", "2"], @["alpha", "beta"],
              extraKeys = @["src/gamma/0xcode/0xbundle.json"])
    buildTree(dir / "b", "beta", @["1", "2"], @["alpha", "beta"])
    let r = runOver(@[dir / "a", dir / "b"], "misfiled", rmFull)
    check "scenario/A1" in r.findingIdsOf()
    let f = r.findings.filterIt(it.id == "scenario/A1")[0]
    check "belong to no chain" in f.detail
    check "src/gamma/0xcode/0xbundle.json" in f.detail

  test "MUTATION BITE: without those two keys the same corpus is clean":
    let dir = scratch("orphan-control")
    buildTree(dir / "a", "alpha", @["1", "2"], @["alpha", "beta"])
    buildTree(dir / "b", "beta", @["1", "2"], @["alpha", "beta"])
    let r = runOver(@[dir / "a", dir / "b"], "orphan-control", rmFull)
    check "invariant/every-object-is-published" notin r.findingIdsOf()

suite "a corpus that emits no object of a class":
  test "an unexercised class is a FAILURE, not a percentage":
    let dir = scratch("noasset")
    buildTree(dir / "a", "alpha", @["1", "2"], @["alpha", "beta"])
    buildTree(dir / "b", "beta", @["1", "2"], @["alpha", "beta"])
    removeDir dir / "a" / "assets"
    removeDir dir / "b" / "assets"
    let r = runOver(@[dir / "a", dir / "b"], "noasset", rmFull)
    check cellId(dimClass, $ocAsset) in r.ledger.findingIds()
    check "ocAsset" in r.ledger.renderUnmet()

suite "--no-derive answers 'is my real corpus sufficient on its own?'":
  test "one chain in one tree cannot prove the cardinality the defect needs":
    let dir = scratch("onechain")
    buildTree(dir / "a", "alpha", @["1"], @["alpha"])
    let r = runOver(@[dir / "a"], "onechain", rmFull, derive = false)
    let miss = r.ledger.findingIds()
    check cellId(dimCardinality, "chains-in-separate-trees") in miss
    check cellId(dimCardinality, "generations") in miss
    check r.derivations.len == 0

  test "with derivation the same corpus reaches those cells, and says so":
    let dir = scratch("onechain-derived")
    buildTree(dir / "a", "alpha", @["1"], @["alpha"])
    let r = runOver(@[dir / "a"], "onechain-derived", rmFull, derive = true)
    let miss = r.ledger.findingIds()
    check cellId(dimCardinality, "chains-in-separate-trees") notin miss
    check cellId(dimCardinality, "generations") notin miss
    check r.derivations.len == 2
    # the provenance must be visible: a cell met by construction and one met by
    # the operator's corpus are different evidence and must not print the same.
    check "rehearsal-b" in
      r.ledger.cells[cellId(dimCardinality, "chains-in-separate-trees")].witness

suite "one judged chain with more classes than a bucket takes":
  for mode in [rmPartial, rmFull]:
    test "published, and the whole-site tree with a derived chain is accepted, mode " & $mode:
      let dir = scratch("judged-" & $mode)
      buildJudgedTree(dir / "a", "demo")
      let r = runOver(@[dir / "a"], "judged-" & $mode, mode, perBucket = 2)
      # Compared as a list, so a failure names the findings and not only their count.
      check r.findings.mapIt(it.id & ": " & it.detail) == newSeq[string]()
      check r.derivations.len == 2
      check "B2 a legitimate whole-site tree is still accepted" in r.scenariosRun
      let accepts = r.ledger.cells[cellId(dimInvariant,
        "global-pointer-no-chain-loss/accepts")]
      check accepts.hits > 0
      check "2 chain(s)" in accepts.witness
      check "accepted" in accepts.witness

    test "a bundle the producer's tree does not hold is still REFUSED, mode " & $mode:
      let dir = scratch("judged-missing-" & $mode)
      buildJudgedTree(dir / "a", "demo")
      removeFile dir / "a" / namedBundleKey(dir / "a", "demo", "0xc1")
      let r = runOver(@[dir / "a"], "judged-missing-" & $mode, mode, perBucket = 2)
      check r.findingIdsOf() == @["scenario/A1"]
      check "names no published bundle" in r.findings[0].detail
      check sourcePointerPath("demo", "0xc1") in r.findings[0].detail

suite "a store that accepts a write and does not keep it":
  test "the drill reaches the refusing side of the bulk confirmation":
    let dir = scratch("bulk")
    buildTree(dir / "a", "alpha", @["1", "2"], @["alpha", "beta"])
    buildTree(dir / "b", "beta", @["1", "2"], @["alpha", "beta"])
    let r = runOver(@[dir / "a", dir / "b"], "bulk", rmFull)
    let cell = r.ledger.cells[cellId(dimBranch, "bulk-confirm/refused")]
    check cell.hits > 0
    check "refused=true" in cell.witness
    check "scenario/A7" notin r.findingIdsOf()

suite "the drill never writes to the operator's tree":
  test "a tampered object is unlinked first, so the source is untouched":
    let dir = scratch("cow")
    buildTree(dir / "a", "alpha", @["1", "2"], @["alpha", "beta"])
    buildTree(dir / "b", "beta", @["1", "2"], @["alpha", "beta"])
    let ctPath = dir / "a" / "t/aa/bb/ccddeeff/trace.ct"
    let before = readFile(ctPath)
    # A4 tampers with exactly this object, and A5 with a block object.
    let blockPath = dir / "a" / "d/alpha/block/0x01.json"
    let blockBefore = readFile(blockPath)
    discard runOver(@[dir / "a", dir / "b"], "cow", rmFull)
    check readFile(ctPath) == before
    check readFile(blockPath) == blockBefore
