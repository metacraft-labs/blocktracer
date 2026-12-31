## A delta over a generation written before the rule (Static-Site-Architecture.md §2.1a).
##
## A generation states in its `summary.json` that its source pointers were written under
## the class-decision rule, and the publisher switches a judged chain only to a
## generation that states it and whose root reads no shard of one that does not. A site
## published before the rule holds a generation without the statement, and the
## continuous publisher makes nothing but deltas. So the first delta over such a
## generation writes every shard itself, and states the rule when it wrote every source
## pointer the base holds again. The next one is an ordinary delta.
##
## Driven over the committed live mainnet capture, renumbered so that it spans two
## epochs, through the real ingest, the real validator (the delta as it is uploaded, the
## base as `--pointer-targets`) and the real publisher into a local store. The base is a
## real full ingest, published, with what an older build did not write taken out of the
## stored and the local copy alike (`age`).
##
## THE ONE STAND-IN, as in tests/tstoppedpublish.nim: the publisher is handed a
## container-scan verdict written by `rehearse/scan_attestation` (PASS for the tree as it
## is, no scan run). What a container carries is not this suite's subject.

import std/[algorithm, json, os, posix, sequtils, sets, strutils, tables, unittest]
import ../src/blocktracer/chain/ingest
import ../src/blocktracer/chain/source_display
import ../src/blocktracer/contract/[container_encoding, shards]
import ../src/blocktracer/publish/objectstore
import ../src/blocktracer/publish/publisher
import ../src/blocktracer/rehearse/scan_attestation
import ../src/blocktracer/validator

const Chain = "aztec-mainnet"
const Offset = 125        # blocks 79529..79931 become 79654..80056: epochs 79 and 80
const FirstCut = 80_010   # the base: all of epoch 79 and the start of 80
const SecondCut = 80_030  # the first delta; the second one holds the whole capture

let fixture = currentSourcePath().parentDir / "fixtures" / "chain-snapshots" / "aztec-mainnet-live"
let work = getTempDir() / ("bt-unmarked-base-" & $getCurrentProcessId())
removeDir work
createDir work

proc writeCut(dir: string, below: int) =
  ## The capture, renumbered, as far as the blocks below `below`. The transactions of the
  ## first epoch get an initiator, which the capture names for none, so that the chain has an
  ## address index too, and one that the later blocks leave as it is.
  var d = parseJson(readFile(fixture / "snapshot.json"))
  for (rows, number) in [("blocks", "number"), ("transactions", "blockNumber")]:
    var kept = newJArray()
    for r in d[rows]:
      r[number] = %(r[number].getInt + Offset)
      if rows == "transactions" and epochOf(r[number].getInt) == 79:
        r["roles"] = %*[{"role": "initiator", "address": "0x" & "0a".repeat(32)}]
      if r[number].getInt < below: kept.add r
    d[rows] = kept
  for k in ["tip", "finalized", "replayableFrom", "replayableTo"]:
    d["window"][k] = %min(d["window"][k].getInt + Offset, below - 1)
  d["counts"] = %*{"blocks": d["blocks"].len, "transactions": d["transactions"].len}
  createDir dir
  writeFile(dir / "snapshot.json", pretty(d, 1))

proc delta(snapshot, generation, base, outDir: string) =
  discard ingestSnapshot(IngestConfig(outDir: outDir, snapshotDir: snapshot,
                                      generation: generation, baseDir: base))

proc genFile(tree, generation, name: string, chain = Chain): string =
  tree / "d" / chain / "g" / generation / name

proc edit(path: string, change: proc (n: JsonNode)) =
  let n = parseJson(readFile(path))
  change(n)
  writeFile(path, n.pretty & "\n")

proc age(tree, generation: string, chain = Chain, wholly = true) =
  ## Take out what a build from before the rule did not write: the statement, the root's
  ## `artifactSchemaVersion`, and what a transaction's state says beside its finality.
  ## Not `wholly`: the statement alone, so that every shard is the one written today.
  edit(genFile(tree, generation, "summary.json", chain), proc (n: JsonNode) = n.delete("sourceDecision"))
  if not wholly: return
  let rootFile = genFile(tree, generation, "root.json", chain)
  edit(rootFile, proc (n: JsonNode) = n.delete("artifactSchemaVersion"))
  for p in parseJson(readFile(rootFile))["maps"]["txstate"]:
    edit(tree / p.getStr, proc (n: JsonNode) =
      for _, state in n["states"]:
        for member in ["inclusion", "sourceWithheld"]:
          if state.hasKey(member): state.delete(member))

proc listed(tree, generation: string, chain = Chain): seq[string] =
  ## Every shard the generation's root lists.
  let maps = parseJson(readFile(genFile(tree, generation, "root.json", chain)))["maps"]
  for k in ["height", "blocks", "txstate", "addr"]:
    for p in maps{k}.getElems: result.add p.getStr

proc states(tree, generation: string, chain = Chain): string =
  parseJson(readFile(genFile(tree, generation, "summary.json", chain))){"sourceDecision"}.getStr

proc files(tree: string): seq[string] =
  for f in walkDirRec(tree, relative = true): result.add f
  result.sort()

proc sameTree(a, b: string): bool =
  files(a) == files(b) and files(a).allIt(readFile(a / it) == readFile(b / it))

proc advance(base, tree: string) =
  ## What the site's tick does with its base mirror after a publish.
  for f in files(tree):
    createDir (base / f).parentDir
    copyFile(tree / f, base / f)

proc publish(store: ObjectStore, tree, onto: string, halt = false): tuple[flipped: bool, refusal: string] =
  ## Publish `tree`, built on generation `onto` ("" for the first publish).
  var o = defaultOptions()
  o.containerScanVerdict = unscannedVerdictFor(tree)
  o.pointerCas = onto.len > 0
  o.baseGeneration = onto
  o.haltBeforePointer = halt
  try: (publishTree(store, tree, o)[0].pointerFlipped, "")
  except PublishError as e: (false, e.msg)

proc publish(store, tree, onto: string, halt = false): tuple[flipped: bool, refusal: string] =
  publish(newLocalObjectStore(store), tree, onto, halt)

type BucketListing = ref object of LocalObjectStore
  ## The real local store, with the listings under `src/` made by the real S3 store. The
  ## stand-in is its `aws`, which fails: no bucket is reachable from here.
  s3: S3ObjectStore

type ClosedHeadStore = ref object of LocalObjectStore
  ## The real local store, but the chain's pointer is there and cannot be read.

method fetch(s: ClosedHeadStore, key: string): tuple[data: string, outcome: FetchOutcome] =
  if key == "d/" & Chain & "/current.json": ("", foUnreadable)
  else: procCall fetch(LocalObjectStore(s), key)

type MeanwhileStore = ref object of LocalObjectStore
  ## The real local store, and another writer that acts just before the chain's switch.
  meanwhile: proc ()

method putIfMatch(s: MeanwhileStore, key, data, etag: string): bool =
  if key == "d/" & Chain & "/current.json" and s.meanwhile != nil: s.meanwhile()
  procCall putIfMatch(LocalObjectStore(s), key, data, etag)

method list(s: BucketListing, prefix: string): seq[string] =
  if prefix.startsWith("src/"): s.s3.list(prefix) else: procCall list(LocalObjectStore(s), prefix)

proc served(store: string, chain = Chain): string =
  parseJson(readFile(store / "d" / chain / "current.json"))["generation"].getStr

writeCut(work / "s0", FirstCut)
writeCut(work / "s1", SecondCut)
writeCut(work / "s2", high(int))

# The site as it was published before the rule: `old` is both the store and the mirror.
let old = work / "old"
discard ingestSnapshot(IngestConfig(outDir: work / "g0", snapshotDir: work / "s0", generation: "g0"))
doAssert publish(old, work / "g0", "").flipped
age(old, "g0")

proc site(tag: string): tuple[store, base: string] =
  ## A store and a base mirror of their own, both holding the old generation.
  result = (work / tag & "-store", work / tag & "-base")
  copyDir(old, result.store)
  copyDir(old, result.base)

delta(work / "s1", "g1", old, work / "t1")

suite "the first delta over a generation written before the rule":
  test "the fixture: the old generation is judged, unmarked, and refused by today's validator":
    check sourceDisplayInScope(Chain, "", [])
    check states(old, "g0") == ""
    check parseJson(readFile(genFile(old, "g0", "root.json"))){"artifactSchemaVersion"} == nil
    check validateTree(old).anyIt("does not state sourceWithheld" in it)
    check heightShardPath(Chain, "g0", 79) in listed(old, "g0")

  test "it states the rule, and its root reads no shard of the old generation":
    check states(work / "t1", "g1") == SourceDecisionRule
    let shards = listed(work / "t1", "g1")
    check heightShardPath(Chain, "g1", 79) in shards and heightShardPath(Chain, "g1", 80) in shards
    check shards.allIt("/g/g1/" in it and fileExists(work / "t1" / it))

  test "nor one that is byte for byte what it would write itself":
    # The old generation without its statement, and nothing else changed: over a base that
    # states the rule all of these are carried forward.
    let marked = work / "g0"
    let bare = work / "bare"
    copyDir(marked, bare)
    age(bare, "g0", wholly = false)
    delta(work / "s0", "g1", marked, work / "over-marked")
    delta(work / "s0", "g1", bare, work / "over-bare")
    let carried = listed(work / "over-marked", "g1")
    for kind in ["/height/", "/blocks/", "/txstate/", "/addr/"]:
      check carried.anyIt(kind in it)
    check carried.allIt("/g/g0/" in it)
    check listed(work / "over-bare", "g1").len == carried.len
    check listed(work / "over-bare", "g1").allIt("/g/g1/" in it)
    check states(work / "over-bare", "g1") == SourceDecisionRule

  test "what did not change is still not written: it is a delta":
    let oldBlocks = files(old / "d" / Chain / "block")
    check oldBlocks.len > 300
    check oldBlocks.allIt(not fileExists(work / "t1" / "d" / Chain / "block" / it))

  test "the validator accepts the delta over the old objects":
    let errors = validateTree(work / "t1", old)
    if errors.len > 0: checkpoint errors[0 .. min(4, errors.high)].join("\n")
    check errors.len == 0

  test "it is published, and the next delta is an ordinary one":
    let s = site("ticks")
    let first = publish(s.store, work / "t1", "g0")
    checkpoint first.refusal
    check first.flipped and served(s.store) == "g1"
    advance(s.base, work / "t1")
    delta(work / "s2", "g2", s.base, work / "t2")
    check states(work / "t2", "g2") == SourceDecisionRule
    check heightShardPath(Chain, "g1", 79) in listed(work / "t2", "g2")
    check validateTree(work / "t2", s.base).len == 0
    let second = publish(s.store, work / "t2", "g1")
    checkpoint second.refusal
    check second.flipped and served(s.store) == "g2"

suite "the first publish is cut off before its pointer":
  test "the same tree, published again, switches the chain":
    let s = site("resumed")
    discard publish(s.store, work / "t1", "g0", halt = true)
    check served(s.store) == "g0" and fileExists(genFile(s.store, "g1", "root.json"))
    let again = publish(s.store, work / "t1", "g0")
    checkpoint again.refusal
    check again.flipped and served(s.store) == "g1"
    check files(work / "t1").allIt(fileExists(s.store / it))

  test "a new delta over the same base is the same tree":
    delta(work / "s1", "g1", old, work / "t1-again")
    check files(work / "t1").len > 0
    check sameTree(work / "t1", work / "t1-again")

  test "what a refused publish of the same generation left is what the gate judges":
    # The store keeps a root and a summary it has. A tree that states the rule must not
    # switch the chain to a stored generation that does not.
    let s = site("leftover")
    let summary = genFile(s.store, "g1", "summary.json")
    createDir summary.parentDir
    copyFile(genFile(work / "t1", "g1", "summary.json"), summary)
    age(s.store, "g1", wholly = false)
    let after = publish(s.store, work / "t1", "g0")
    checkpoint after.refusal
    check not after.flipped and served(s.store) == "g0"
    check "generation g1 of " & Chain & " is unmarked" in after.refusal

  test "and so is its root: a stored one that reads the old generation":
    let s = site("leftover-root")
    let root = genFile(s.store, "g1", "root.json")
    createDir root.parentDir
    copyFile(genFile(work / "t1", "g1", "root.json"), root)
    edit(root, proc (n: JsonNode) = n["maps"]["height"].elems[0] = %heightShardPath(Chain, "g0", 79))
    let after = publish(s.store, work / "t1", "g0")
    checkpoint after.refusal
    check not after.flipped and served(s.store) == "g0"
    check "which reads generation g0, is unmarked" in after.refusal

suite "a base that holds source pointers":
  const Frames = "aztec-testnet-frames"
  let capture = currentSourcePath().parentDir.parentDir / "client" / "fixtures" / "chain" / Frames

  test "all written again: stated, valid and published":
    # No digest tool is given, so the ingest withdraws every class: pointers all the same.
    let store = work / "frames-store"
    discard ingestSnapshot(IngestConfig(outDir: work / "f0", snapshotDir: capture, generation: "g0",
                                        containerEncoding: ceBrotli))
    let first = publish(store, work / "f0", "")
    checkpoint first.refusal
    check first.flipped
    age(store, "g0", Frames)
    copyDir(store, work / "frames-base")
    discard ingestSnapshot(IngestConfig(outDir: work / "f1", snapshotDir: capture, generation: "g1",
                                        baseDir: work / "frames-base", containerEncoding: ceBrotli))
    let pointers = files(work / "frames-base" / "src" / Frames).filterIt(it.endsWith("current.json"))
    check pointers.len > 0
    check pointers.allIt(fileExists(work / "f1" / "src" / Frames / it))
    check states(work / "f1", "g1", Frames) == SourceDecisionRule
    check listed(work / "f1", "g1", Frames).allIt("/g/g1/" in it)
    let errors = validateTree(work / "f1", work / "frames-base")
    if errors.len > 0: checkpoint errors[0 .. min(4, errors.high)].join("\n")
    check errors.len == 0
    let second = publish(store, work / "f1", "g0")
    checkpoint second.refusal
    check second.flipped and served(store, Frames) == "g1"

suite "a tree that does not state the rule is refused before anything is uploaded":
  proc refusedUnwritten(tag, tree: string, store: string, why: string): bool =
    ## Refused for `why`, and the store is file for file what it was.
    let before = work / tag & "-before"
    copyDir(store, before)
    let r = publish(store, tree, "g0")
    checkpoint tag & ": " & r.refusal
    not r.flipped and why in r.refusal and "nothing is uploaded" in r.refusal and
      sameTree(store, before)

  proc variant(tag: string, change: proc (root: JsonNode)): string =
    result = work / tag & "-tree"
    copyDir(work / "t1", result)
    edit(genFile(result, "g1", "root.json"), change)

  let unstated = work / "t1-unstated"
  copyDir(work / "t1", unstated)
  age(unstated, "g1", wholly = false)
  let unmarked = "generation g1 of " & Chain & " is unmarked"

  test "it leaves nothing behind, so the corrected tree switches under the same id":
    let s = site("unwritten")
    check refusedUnwritten("unwritten", unstated, s.store, unmarked)
    let after = publish(s.store, work / "t1", "g0")
    checkpoint after.refusal
    check after.flipped and served(s.store) == "g1"

  test "a stored summary that states it does not speak for the tree":
    let s = site("rescued")
    discard publish(s.store, work / "t1", "g0", halt = true)
    check states(s.store, "g1") == SourceDecisionRule
    check refusedUnwritten("rescued", unstated, s.store, unmarked)

  test "a shard of any older generation, over one that does not state the rule":
    # The older generation states it itself; the one served now does not.
    let s = site("older")
    let older = genFile(s.store, "g00", "summary.json")
    createDir older.parentDir
    copyFile(genFile(work / "t1", "g1", "summary.json"), older)
    let tree = variant("older", proc (n: JsonNode) =
      n["maps"]["height"].elems[0] = %heightShardPath(Chain, "g00", 79))
    check refusedUnwritten("older", tree, s.store, "reads shards of generation g00")

  test "a root whose generations cannot be told from it":
    let at = "d/" & Chain & "/g/"
    proc shape(tag: string, change: proc (n: JsonNode), why: string): auto = (tag, change, why)
    let shapes = @[
      shape("no-maps", proc (n: JsonNode) = n.delete("maps"), "has no maps"),
      shape("unknown-map", proc (n: JsonNode) = n["maps"]["heights"] = %[at & "g1/height/79.json"], "has the unknown map"),
      shape("no-list", proc (n: JsonNode) = n["maps"]["height"] = %(at & "g1/height/79.json"), "maps.height is not a list"),
      shape("no-path", proc (n: JsonNode) = n["maps"]["blocks"].elems[0] = %7, "is not a path"),
      shape("dots", proc (n: JsonNode) = n["maps"]["height"].elems[0] = %(at & "g1/../g0/height/79.json"), "maps.height"),
      shape("escaped", proc (n: JsonNode) = n["maps"]["height"].elems[0] = %(at & "g1/height/%2e%2e/79.json"), "is not spelled as"),
      shape("other-kind", proc (n: JsonNode) = n["maps"]["height"].elems[0] = %(at & "g1/blocks/79.json"), "is not a height shard"),
      shape("other-chain", proc (n: JsonNode) = n["maps"]["height"].elems[0] = %("d/other/g/g1/height/79.json"), "is not a height shard"),
      shape("other-summary", proc (n: JsonNode) = n["maps"]["summary"] = %(at & "g0/summary.json"), "another summary"),
      shape("other-name", proc (n: JsonNode) = n["generation"] = %"g0", "does not name the chain and the generation")]
    for (tag, change, why) in shapes:
      let s = site("shape-" & tag)
      check refusedUnwritten("shape-" & tag, variant("shape-" & tag, change), s.store, why)

  test "nor may the stored root, whatever the tree has":
    # g1/root.json was left by an earlier publish and reads g00, which states the rule.
    let s = site("older-stored")
    for name in ["summary.json", "root.json"]:
      for g in ["g00", "g1"]:
        createDir genFile(s.store, g, name).parentDir
        copyFile(genFile(work / "t1", "g1", name), genFile(s.store, g, name))
    edit(genFile(s.store, "g1", "root.json"), proc (n: JsonNode) =
      n["maps"]["height"].elems[0] = %heightShardPath(Chain, "g00", 79))
    let r = publish(s.store, work / "t1", "g0")
    checkpoint r.refusal
    check not r.flipped and served(s.store) == "g0" and "reads shards of generation g00" in r.refusal

  test "source pointers come only with the switch that was judged with them":
    # The chain is served under the rule. A tree with a pointer and without a pointer of the
    # chain itself, or naming a generation that only the store holds and that states nothing.
    let class = "0x" & "7e".repeat(32)
    let s = site("no-switch")
    check publish(s.store, work / "t1", "g0").flipped
    let before = work / "no-switch-before"
    copyDir(s.store, before)
    for tag in ["no-pointer", "old-generation"]:
      let tree = work / tag & "-tree"
      createDir tree / "registry"
      copyDir(work / "t1" / "registry", tree / "registry")
      createDir (tree / sourcePointerPath(Chain, class)).parentDir
      writeFile(tree / sourcePointerPath(Chain, class), withdrawalPointer(Chain, class).pretty & "\n")
      createDir tree / "d" / Chain
      if tag == "old-generation":
        copyFile(old / "d" / Chain / "current.json", tree / "d" / Chain / "current.json")
      else:
        createDir tree / "d" / Chain / "labels"
        writeFile(tree / "d" / Chain / "labels" / "0.json", "{}")
      var o = defaultOptions()
      o.containerScanVerdict = unscannedVerdictFor(tree)
      o.chain = Chain
      for whole in [true, false]:
        var said = ""
        try:
          if whole: discard publishTree(newLocalObjectStore(s.store), tree, o)
          else: discard publishChain(newLocalObjectStore(s.store), tree, Chain, o)
        except PublishError as e: said = e.msg
        checkpoint tag & ", " & $whole & ": " & said
        check "nothing is uploaded" in said and sameTree(s.store, before)

  test "a pointer that is not a regular file":
    let class = "0x" & "7c".repeat(32)
    for tag in ["head", "class", "folder"]:
      let s = site("pointer-" & tag)
      let tree = work / "pointer-" & tag & "-tree"
      copyDir(work / "t1", tree)
      let link = (case tag
        of "head": "d" / Chain / "current.json"
        of "class": sourcePointerPath(Chain, class)
        else: "src" / Chain / class)
      let to = tree & "-elsewhere"
      if tag == "folder":
        createDir to
        writeFile(to / "current.json", "{}")
      elif tag == "head": moveFile(tree / link, to)
      else: writeFile(to, "{}")
      createDir (tree / link).parentDir
      createSymlink(to, tree / link)
      let r = publish(s.store, tree, "g0")
      checkpoint tag & ": " & r.refusal
      check not r.flipped and link & " is not a regular file" in r.refusal and sameTree(s.store, old)

  test "nor is one of the base taken for written again":
    let class = "0x" & "7d".repeat(32)
    let pointer = sourcePointerPath(Chain, class)
    let base = work / "pointer-base"
    createDir (base / pointer).parentDir
    writeFile(base / pointer, "{}")
    check pointersAllWritten(base, Chain, [pointer].toHashSet)
    moveFile(base / pointer, base / "elsewhere")
    createSymlink(base / "elsewhere", base / pointer)
    check not pointersAllWritten(base, Chain, [pointer].toHashSet)

suite "a source pointer that only the origin holds":
  let class = "0x" & "6b".repeat(32)
  let stray = sourcePointerPath(Chain, class)

  proc put(root, key, text: string) =
    createDir (root / key).parentDir
    writeFile(root / key, text)

  test "over a generation without the statement: refused by the pointer's name":
    let s = site("origin-only")
    put(s.store, stray, withdrawalPointer(Chain, class).pretty & "\n")
    check states(work / "t1", "g1") == SourceDecisionRule   # its base holds no pointer
    let r = publish(s.store, work / "t1", "g0")
    checkpoint r.refusal
    check not r.flipped and served(s.store) == "g0"
    check "the origin holds " & stray & ", which this run did not write, and the served generation is g0" in r.refusal
    # Once it is gone, the same tree switches the chain.
    removeFile(s.store / stray)
    check publish(s.store, work / "t1", "g0").flipped

  test "over no generation at all: refused too":
    let store = work / "origin-empty-store"
    put(store, stray, withdrawalPointer(Chain, class).pretty & "\n")
    let r = publish(store, work / "g0", "")
    checkpoint r.refusal
    check not r.flipped and not fileExists(store / "d" / Chain / "current.json")
    check "the origin holds " & stray & ", which this run did not write, and the origin serves no generation" in r.refusal

  test "anything there that is not a bundle by its name counts, a link too":
    for i, odd in ["src" / Chain / "current.json", "src" / Chain / class / "old" / "current.json",
                   "src" / Chain / class / "current.JSON"]:
      let s = site("origin-odd" & $i)
      put(s.store, odd, "{}")
      let r = publish(s.store, work / "t1", "g0")
      checkpoint odd & ": " & r.refusal
      check not r.flipped and served(s.store) == "g0" and odd in r.refusal
    let s = site("origin-link")
    createDir s.store / "src" / Chain
    createSymlink(s.store / "nowhere", s.store / "src" / Chain / class)
    let r = publish(s.store, work / "t1", "g0")
    check not r.flipped and served(s.store) == "g0" and "src" / Chain / class in r.refusal

  test "CONTROL: a bundle is not a pointer":
    let s = site("origin-bundle")
    put(s.store, "src" / Chain / class / "ab".repeat(20) & ".json", "{}")
    let r = publish(s.store, work / "t1", "g0")
    checkpoint r.refusal
    check r.flipped

  test "CONTROL: over a generation that states the rule it is left in place":
    let s = site("origin-later")
    check publish(s.store, work / "t1", "g0").flipped
    advance(s.base, work / "t1")
    put(s.store, stray, withdrawalPointer(Chain, class).pretty & "\n")
    delta(work / "s2", "g2", s.base, work / "t2-later")
    let r = publish(s.store, work / "t2-later", "g1")
    checkpoint r.refusal
    check r.flipped and served(s.store) == "g2"

  test "a served generation counts as stating it only with every generation it reads":
    # The served one states the rule and reads a shard of the old one, which does not.
    let s = site("served-mixed")
    check publish(s.store, work / "t1", "g0").flipped
    advance(s.base, work / "t1")
    delta(work / "s2", "g2", s.base, work / "t2-mixed")
    # The next tree reads g1, which states the rule; the root of the served g1 reads g0.
    edit(genFile(s.store, "g1", "root.json"), proc (n: JsonNode) =
      n["maps"]["height"].elems[0] = %heightShardPath(Chain, "g0", 79))
    let r = publish(s.store, work / "t2-mixed", "g1")
    checkpoint r.refusal
    check not r.flipped and served(s.store) == "g1"
    check "reads shards of generation g1" in r.refusal and "/g/g0/summary.json does not state" in r.refusal

  test "nor does one count whose root does not say what it reads":
    let s = site("served-odd")
    check publish(s.store, work / "t1", "g0").flipped
    advance(s.base, work / "t1")
    delta(work / "s2", "g2", s.base, work / "t2-odd")
    edit(genFile(s.store, "g1", "root.json"), proc (n: JsonNode) = n["maps"].delete("summary"))
    let r = publish(s.store, work / "t2-odd", "g1")
    checkpoint r.refusal
    check not r.flipped and "the root of the served generation g1 names no summary" in r.refusal

  test "a served pointer that cannot be read refuses, for a tree that reads an older generation":
    let s = site("served-closed")
    check publish(s.store, work / "t1", "g0").flipped
    advance(s.base, work / "t1")
    delta(work / "s2", "g2", s.base, work / "t2-closed")
    let r = publish(ClosedHeadStore(root: s.store), work / "t2-closed", "g1")
    checkpoint r.refusal
    check not r.flipped and "nothing is uploaded" in r.refusal and
      "d/" & Chain & "/current.json cannot be read from the origin" in r.refusal
    check publish(s.store, work / "t2-closed", "g1").flipped     # the store is what refused it

  test "a link that leads nowhere is listed, and is no object that is present":
    let store = newLocalObjectStore(work / "dangling-store")
    store.put("src/x/there.json", "{}")
    createSymlink(work / "dangling-store" / "nowhere", work / "dangling-store" / "src" / "x" / "gone.json")
    check store.list("src/x/").sorted == @["src/x/gone.json", "src/x/there.json"]
    check toSeq(store.listMeta("src/x/").keys) == @["src/x/there.json"]

  test "a pointer that another writer adds before the switch is named after it":
    let s = site("meanwhile")
    let store = MeanwhileStore(root: s.store, meanwhile: proc () =
      put(s.store, stray, withdrawalPointer(Chain, class).pretty & "\n"))
    let r = publish(store, work / "t1", "g0")
    checkpoint r.refusal
    check served(s.store) == "g1" and stray in r.refusal and "is switched to generation g1" in r.refusal

  test "a folder of the origin that cannot be listed refuses":
    if geteuid() == 0:
      skip()   # root lists every folder
    else:
      let s = site("origin-closed")
      createDir s.store / "src" / Chain / class
      setFilePermissions(s.store / "src" / Chain / class, {})
      let r = publish(s.store, work / "t1", "g0")
      setFilePermissions(s.store / "src" / Chain / class, {fpUserRead, fpUserWrite, fpUserExec})
      checkpoint r.refusal
      check not r.flipped and served(s.store) == "g0" and "are not known" in r.refusal

  test "a listing that fails refuses the publish":
    let aws = work / "aws-fails"
    writeFile(aws, "#!/bin/sh\necho 'An error occurred (AccessDenied)' >&2\nexit 255\n")
    setFilePermissions(aws, {fpUserRead, fpUserWrite, fpUserExec})
    let s = site("listing-fails")
    put(s.store, stray, withdrawalPointer(Chain, class).pretty & "\n")
    let r = publish(BucketListing(root: s.store, s3: newS3ObjectStore("b", awsBin = aws)),
                    work / "t1", "g0")
    checkpoint r.refusal
    check not r.flipped and served(s.store) == "g0"
    check "AccessDenied" in r.refusal and "src/" & Chain & "/" in r.refusal

suite "a base whose source pointers are not all written again":
  let class = "0x" & "5a".repeat(32)    # a class no row of the capture ran
  let stray = sourcePointerPath(Chain, class)

  proc refused(tag: string, base, store: string): bool =
    ## The delta over `base` does not state the rule, and the chain stays where it is.
    let tree = work / tag & "-tree"
    delta(work / "s1", "g1", base, tree)
    let r = publish(store, tree, "g0")
    checkpoint tag & ": " & r.refusal
    states(tree, "g1") == "" and not r.flipped and served(store) == "g0" and
      "generation g1 of " & Chain & " is unmarked" in r.refusal

  test "a pointer that this run does not write":
    let s = site("foreign")
    for root in [s.base, s.store]:
      createDir (root / stray).parentDir
      writeFile(root / stray, withdrawalPointer(Chain, class).pretty & "\n")
    check refused("foreign", s.base, s.store)

  test "a folder of pointers that is a link, or a file":
    for kind in ["class-link", "link", "file"]:
      let s = site(kind)
      createDir s.base / "src"
      if kind == "link":
        createDir s.base / "elsewhere"
        createSymlink(s.base / "elsewhere", s.base / "src" / Chain)
      elif kind == "class-link":
        createDir s.base / "elsewhere"
        createDir s.base / "src" / Chain
        createSymlink(s.base / "elsewhere", s.base / "src" / Chain / class)
      else: writeFile(s.base / "src" / Chain, "")
      check refused(kind, s.base, s.store)

  test "a folder that cannot be listed is not an empty one":
    if geteuid() == 0:
      skip()   # root lists every folder
    else:
      for closed in ["src", "src" / Chain, "src" / Chain / class]:
        let s = site("closed" & $closed.count('/'))
        createDir s.base / "src" / Chain / class
        setFilePermissions(s.base / closed, {})
        let ok = refused("closed" & $closed.count('/'), s.base, s.store)
        setFilePermissions(s.base / closed, {fpUserRead, fpUserWrite, fpUserExec})
        check ok

  test "CONTROL: the same folders, empty and open, hold no pointer":
    let s = site("open")
    createDir s.base / "src" / Chain / class
    delta(work / "s1", "g1", s.base, work / "open-tree")
    check states(work / "open-tree", "g1") == SourceDecisionRule
    check publish(s.store, work / "open-tree", "g0").flipped

removeDir work
