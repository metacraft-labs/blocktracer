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

import std/[algorithm, json, os, posix, sequtils, strutils, unittest]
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

proc publish(store, tree, onto: string, halt = false): tuple[flipped: bool, refusal: string] =
  ## Publish `tree`, built on generation `onto` ("" for the first publish).
  var o = defaultOptions()
  o.containerScanVerdict = unscannedVerdictFor(tree)
  o.pointerCas = onto.len > 0
  o.baseGeneration = onto
  o.haltBeforePointer = halt
  try: (publishTree(newLocalObjectStore(store), tree, o)[0].pointerFlipped, "")
  except PublishError as e: (false, e.msg)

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
    let unstated = work / "t1-unstated"
    copyDir(work / "t1", unstated)
    age(unstated, "g1", wholly = false)
    check "generation g1 of " & Chain & " is unmarked" in publish(s.store, unstated, "g0").refusal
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
