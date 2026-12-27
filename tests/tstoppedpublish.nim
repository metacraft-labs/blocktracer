## A publish that stopped between its objects and its pointer, then a changed row.
##
## The site tick ingests a DELTA over its base mirror (what the store held when the
## tick began), publishes the objects, then moves the pointer, and only after that
## advances the base mirror (docs/chains/aztec/site-publish.md §2, steps 3, 6 and 7).
## A tick stopped before the pointer leaves its objects in the store and the base
## where it was. If a row of a NEW transaction changes before the next tick, the next
## delta again sees the transaction as new, and writes its objects under the same keys.
## The publisher skips a content key that is present (`stKeyExistence`), so the
## question is which bytes the store then serves for that transaction: the next
## tick's, or the stopped tick's.
##
## Driven through the real producer (`ingestSnapshot`, delta scope with a base) over
## the committed live mainnet capture, and the real publisher into a local store. The
## served bytes are read the way a reader reads them: the pointer names the generation,
## its root and the transaction's state entry name the trace-record version, and the keys
## follow from those.
##
## A SECOND STAND-IN, for one suite: `Md5ListingStore`, a local store whose listing reports
## each object's MD5 as its ETag. That is what S3 and R2 list for an object put in one part,
## and it is what lets the publisher compare a kept record without reading it back; the
## local store reports no ETag at all. Reads and writes are the local store's own.
##
## THE ONE STAND-IN, as in tests/tpublish.nim: the publisher is handed a container-scan
## verdict written by `rehearse/scan_attestation` (PASS for the tree as it is, no scan
## run). This suite is about which stored bytes a key keeps, not what a container
## carries, and the capture's rows carry no containers.

import std/[unittest, os, json, strutils, tables, sequtils, md5]
import ../src/blocktracer/chain/ingest
import ../src/blocktracer/contract/shards
import ../src/blocktracer/contract/identifier_encoding
import ../src/blocktracer/publish/objectstore
import ../src/blocktracer/publish/publisher except publishTree
from ../src/blocktracer/publish/publisher import nil
import ../src/blocktracer/rehearse/scan_attestation
import ../src/blocktracer/contract/version
import ../src/blocktracer/contract/trace_record

const Chain = "aztec-mainnet"
const Published = 79_880   # the first publish holds the blocks below this
const Top = 79_890         # the next ticks hold the blocks below this
const Changed = 79_887     # a block above the first publish, with one transaction

let repo = currentSourcePath().parentDir.parentDir
let fx = repo / "tests" / "fixtures" / "chain-snapshots" / "aztec-mainnet-live"
let work = getTempDir() / ("bt-stopped-publish-" & $getCurrentProcessId())
removeDir work
createDir work

proc encodingOf(tree: string): ChainIdentifierEncoding =
  ## The chain's identifier encoding, as its registry row publishes it.
  parseChainIdentifierEncoding(parseJson(readFile(
    tree / "registry" / ("chains.v" & $ContractVersion & ".json")))["chains"][Chain])

proc publishTree(store: ObjectStore, treeDir: string, opts: PublishOptions): seq[PublishResult] =
  ## `publisher.publishTree` behind the stand-in verdict (see the header).
  var o = opts
  if o.containerScanVerdict.len == 0: o.containerScanVerdict = unscannedVerdictFor(treeDir)
  publisher.publishTree(store, treeDir, o)

proc writeCut(dir: string, below: int, reason = "", fee = ""): string =
  ## The capture below `below`. With `reason`, the row of block `Changed` is decided
  ## again with that sentence (a row whose trace record changes); with `fee`, it states that
  ## fee (a row whose facts change). Returns its hash.
  var d = parseJson(readFile(fx / "snapshot.json"))
  var blocks, txs = newJArray()
  for b in d["blocks"]:
    if b["number"].getInt < below: blocks.add b
  for t in d["transactions"]:
    if t["blockNumber"].getInt >= below: continue
    if t["blockNumber"].getInt == Changed:
      result = t["txHash"].getStr
      if reason.len > 0:
        t["reason"] = %reason
        t["refusalReason"] = %"not-attempted"
      if fee.len > 0: t["cost"][0]["used"] = %fee    # the facts take the fee from here
    txs.add t
  d["blocks"] = blocks
  d["transactions"] = txs
  for k in ["tip", "replayableTo"]: d["window"][k] = %min(d["window"][k].getInt, below - 1)
  d["window"]["finalized"] = %(below - 31)
  d["counts"] = %*{"blocks": blocks.len, "transactions": txs.len}
  createDir dir
  writeFile(dir / "snapshot.json", pretty(d, 1))

proc ingestDelta(snap, gen, base, outDir: string) =
  ## Step 3 of the tick: the delta only, over the base mirror.
  discard ingestSnapshot(IngestConfig(outDir: outDir, snapshotDir: snap, generation: gen,
                                      baseDir: base))

proc advance(base, tree: string) =
  ## Step 7 of the tick, after a publish that moved the pointer.
  for f in walkDirRec(tree, relative = true):
    createDir((base / f).parentDir)
    copyFile(tree / f, base / f)

proc cas(gen: string): PublishOptions =
  result = defaultOptions()
  result.pointerCas = true
  result.baseGeneration = gen

proc served(store: string, tx: string): tuple[generation, version, facts, record: string] =
  ## What a reader of the store gets for `tx`: the pointer, then the root it names.
  let cur = parseJson(readFile(store / "d" / Chain / "current.json"))
  result.generation = cur["generation"].getStr
  let root = parseJson(readFile(store / "d" / Chain / "g" / result.generation / "root.json"))
  let enc = encodingOf(store)
  var state: JsonNode
  for p in root["maps"]["txstate"]:
    let st = parseJson(readFile(store / p.getStr)){"states"}{txStateKey(enc, tx)}
    if st != nil: state = st
  result.version = traceVersionOf(state, root{"traceSelectionVersion"}.getStr("1"))
  let f = store / txFactsPath(Chain, tx, enc)
  let r = store / traceSelectionPath(Chain, result.version, tx, enc)
  result.facts = if fileExists(f): readFile(f) else: ""
  result.record = if fileExists(r): readFile(r) else: ""

proc staleKeys(store, tree: string): seq[string] =
  ## Every object the tick's tree wrote whose stored bytes are other ones, pointers aside
  ## (rewritten every tick by design).
  for k in walkDirRec(tree, relative = true):
    let key = k.replace('\\', '/')
    if strategyOf(classOf(key)) == stUnconditional: continue
    let s = store / key
    if not fileExists(s) or readFile(s) != readFile(tree / key): result.add key

# ── the fixture: one publish, then two ticks over the same base ─────────────

discard writeCut(work / "s0", Published)
let tx = writeCut(work / "s1", Top)
discard writeCut(work / "s2", Top, "Decided again: this sentence is the second tick's.")
doAssert tx.len > 0

let base = work / "base"
discard ingestSnapshot(IngestConfig(outDir: base, snapshotDir: work / "s0", generation: "g0"))

proc firstPublish(store: string) =
  doAssert publishTree(newLocalObjectStore(store), base, defaultOptions())[0].pointerFlipped

# Tick 1: ingested and published, and stopped between the objects and the pointer.
ingestDelta(work / "s1", "g1", base, work / "t1")
# Tick 2: the row changed in between; the base is where tick 1 found it.
ingestDelta(work / "s2", "g2", base, work / "t2")

suite "a publish stopped before its pointer, then a changed row":
  let store = work / "store"
  firstPublish(store)
  var halt = cas("g0")
  halt.haltBeforePointer = true
  let stopped = publishTree(newLocalObjectStore(store), work / "t1", halt)[0]
  let second = publishTree(newLocalObjectStore(store), work / "t2", cas("g0"))[0]
  let enc = encodingOf(store)

  test "the fixture: tick 1 stopped with its objects stored, tick 2 moved the pointer":
    check stopped.haltedBeforePointer and not stopped.pointerFlipped
    check fileExists(store / txFactsPath(Chain, tx, enc))
    check second.pointerFlipped
    check served(store, tx).generation == "g2"

  test "the fixture: the row's trace record differs between the two ticks":
    let v = served(store, tx).version
    let r1 = work / "t1" / traceSelectionPath(Chain, v, tx, enc)
    let r2 = work / "t2" / traceSelectionPath(Chain, v, tx, enc)
    check fileExists(r1) and fileExists(r2)
    check readFile(r1) != readFile(r2)

  test "the store serves tick 2's record for the changed row":
    let v = served(store, tx).version
    check served(store, tx).record == readFile(work / "t2" / traceSelectionPath(Chain, v, tx, enc))

  test "the store serves every object of tick 2 as tick 2 wrote it":
    let stale = staleKeys(store, work / "t2")
    if stale.len > 0: checkpoint "served from the stopped tick: " & stale.join(", ")
    check stale.len == 0

  test "the ordinary tick that healed it was not refused, and superseded only that record":
    check second.contentRefreshed == @[traceSelectionPath(Chain, "1", tx, enc)]

  test "the run's report lists that record for an edge purge":
    let rep = publishReport([second])
    check rep["chains"][0]["traceRecordsSuperseded"] == %*[traceSelectionPath(Chain, "1", tx, enc)]
    check rep["chains"][0]["traceRecordsKept"].len == 0

  test "a second run of the same tree after that is green and writes nothing":
    let again = publishTree(newLocalObjectStore(store), work / "t2", cas("g2"))[0]
    check again.pointerFlipped
    check again.contentUploaded.len == 0
    check again.contentRefreshed.len == 0
    check staleKeys(store, work / "t2").len == 0

type Md5ListingStore = ref object of LocalObjectStore

method listMeta(s: Md5ListingStore, prefix: string): Table[string, StoredMeta] =
  result = initTable[string, StoredMeta]()
  for k in s.list(prefix):
    let p = s.root / k
    if fileExists(p): result[k] = StoredMeta(etag: getMD5(readFile(p)), size: getFileSize(p).int, md5Known: true)

proc contents(store: string): Table[string, string] =
  ## Every object of a local store, and its bytes.
  for f in walkDirRec(store, relative = true): result[f.replace('\\', '/')] = readFile(store / f)

proc refusal(store, tree: string, opts: PublishOptions): string =
  ## The publisher's refusal of `tree`, or "" when it published.
  try: discard publishTree(newLocalObjectStore(store), tree, opts)
  except PublishError: return getCurrentExceptionMsg()

# A row of the FIRST publish decided again, two ways: as a delta over the base, which gives its
# record a version of its own (`contract/trace_record`), and as a FULL ingest, which has no
# base and always writes the first version.
var older: string
block:
  var d = parseJson(readFile(work / "s0" / "snapshot.json"))
  for t in d["transactions"]:
    if older.len == 0:
      older = t["txHash"].getStr
      t["reason"] = %"Decided again: a published row."
      t["refusalReason"] = %"not-attempted"
  createDir(work / "s3")
  writeFile(work / "s3" / "snapshot.json", pretty(d, 1))
ingestDelta(work / "s3", "g3", base, work / "t3")
discard ingestSnapshot(IngestConfig(outDir: work / "f3", snapshotDir: work / "s3", generation: "g3f"))

suite "a publish stopped before its pointer, then a row with other facts":
  # The base never saw the stopped publish's facts, so the next delta cannot say in its record
  # that they differ: the facts in the store have to be this delta's own.
  const Fee = "0x0000000000000000000000000000000000000000000000000000000000000fee"
  discard writeCut(work / "s2f", Top, fee = Fee)
  ingestDelta(work / "s2f", "g2f", base, work / "t2f")
  let store = work / "store-facts"
  firstPublish(store)
  let enc = encodingOf(store)
  let facts = txFactsPath(Chain, tx, enc)
  var halt = cas("g0")
  halt.haltBeforePointer = true
  discard publishTree(newLocalObjectStore(store), work / "t1", halt)

  test "the fixture: the stopped publish left other facts than the next tick writes":
    check readFile(store / facts) == readFile(work / "t1" / facts)
    check readFile(store / facts) != readFile(work / "t2f" / facts)
    check not fileExists(base / facts)

  test "the next tick's own facts are served, and named for an edge purge":
    let r = publishTree(newLocalObjectStore(store), work / "t2f", cas("g0"))[0]
    check r.pointerFlipped
    check served(store, tx).facts == readFile(work / "t2f" / facts)
    check staleKeys(store, work / "t2f").len == 0
    check facts in r.traceRecordsSuperseded

  test "facts of a transaction the served generation lists are never rewritten: refused by name":
    let own = work / "store-facts-served"
    firstPublish(own)
    var d = parseJson(readFile(work / "s0" / "snapshot.json"))
    for t in d["transactions"]:
      if t["txHash"].getStr == older: t["cost"][0]["used"] = %Fee
    createDir(work / "s0f")
    writeFile(work / "s0f" / "snapshot.json", pretty(d, 1))
    discard ingestSnapshot(IngestConfig(outDir: work / "f0f", snapshotDir: work / "s0f", generation: "g0f"))
    let at = txFactsPath(Chain, older, enc)
    check readFile(work / "f0f" / at) != readFile(own / at)
    let before = contents(own)
    let msg = refusal(own, work / "f0f", cas("g0"))
    checkpoint msg
    check "the served generation 'g0' lists the transaction of " & at in msg
    check contents(own) == before

suite "a full ingest over the store it would change is refused, and writes nothing":
  let store = work / "store-full"
  firstPublish(store)
  let enc = encodingOf(store)
  let v1 = traceSelectionPath(Chain, "1", older, enc)
  let before = contents(store)

  test "the fixture: the full ingest writes version 1, and its record of a served row differs":
    check fileExists(work / "f3" / v1)
    check readFile(work / "f3" / v1) != before[v1]

  test "built on the served generation, it is refused: that generation lists the transaction":
    let msg = refusal(store, work / "f3", cas("g0"))
    checkpoint msg
    check "trace-record-supersede refused" in msg
    check "the served generation 'g0' lists the transaction of " & v1 in msg
    check contents(store) == before

  test "without compare-and-set (--halt-before-pointer) it keeps the served record, and names it":
    # The run supersedes no trace record without `--pointer-cas`; it keeps the stored one, as
    # it always did, and says so. The listing's MD5 ETags let it compare without a read.
    let copy = work / "store-full-nocas"
    copyDir(store, copy)
    var o = defaultOptions()
    o.haltBeforePointer = true
    let r = publishTree(Md5ListingStore(root: copy), work / "f3", o)[0]
    check r.haltedBeforePointer
    check r.traceRecordsKept == @[v1]
    check r.traceRecordsUncompared == 0
    check v1 notin r.contentRefreshed
    check readFile(copy / v1) == before[v1]

  test "on a store whose listing gives no MD5, the kept records are counted, not read":
    let copy = work / "store-full-nocas-plain"
    copyDir(store, copy)
    var o = defaultOptions()
    o.haltBeforePointer = true
    let r = publishTree(newLocalObjectStore(copy), work / "f3", o)[0]
    check r.traceRecordsKept.len == 0
    check r.traceRecordsUncompared > 0
    check readFile(copy / v1) == before[v1]

suite "a published record is never rewritten, also not once its transaction has another one":
  # The delta gives the row's new record a version of its own; the full ingest then writes the
  # first version again, with a record of that row other than the one generation g0 served.
  let store = work / "store-older"
  firstPublish(store)
  let enc = encodingOf(store)
  let v1 = traceSelectionPath(Chain, "1", older, enc)
  let served0 = readFile(store / v1)
  let moved = publishTree(newLocalObjectStore(store), work / "t3", cas("g0"))[0]
  let before = contents(store)

  test "the fixture: the delta gave the record a version of its own, and kept the first one":
    check moved.pointerFlipped
    check served(store, older).version == ownVersionOf(served(store, older).record)
    check readFile(store / v1) == served0
    check moved.traceRecordsSuperseded.len == 0
    check readFile(work / "f3" / v1) != served0

  test "the full ingest built on the served generation is refused for the record it would rewrite":
    let msg = refusal(store, work / "f3", cas("g3"))
    checkpoint msg
    check "the served generation 'g3' lists the transaction of " & v1 in msg
    check contents(store) == before
    check readFile(store / v1) == served0

  test "other bytes under a version of its own are refused, as those of any version not read":
    let spoilt = work / "store-spoilt"
    firstPublish(spoilt)
    let at = traceSelectionPath(Chain, served(store, older).version, older, enc)
    createDir((spoilt / at).parentDir)
    writeFile(spoilt / at, "{}\n")
    let was = contents(spoilt)
    let msg = refusal(spoilt, work / "t3", cas("g0"))
    checkpoint msg
    check "is of version 'c-" in msg
    check "a version another generation read is never rewritten" in msg
    check contents(spoilt) == was

suite "a transaction an earlier generation served, then lost, comes back with another record":
  # An earlier generation served the record of `tx`, and a reorganisation removed `tx` from
  # the generations after it, so the served one (g0) does not list it. The base mirror keeps
  # the record, as step 7 copies every published object into it and nothing removes one.
  # Its bytes are the stopped tick's record of the same row (another decision of it).
  let store = work / "store-back"
  firstPublish(store)
  let enc = encodingOf(store)
  let v1 = traceSelectionPath(Chain, "1", tx, enc)
  let earlier = readFile(work / "t1" / v1)
  let base2 = work / "base-back"
  copyDir(base, base2)
  for d in [base2, store]:
    createDir((d / v1).parentDir)
    writeFile(d / v1, earlier)
  ingestDelta(work / "s2", "g6", base2, work / "t6")
  let res = publishTree(newLocalObjectStore(store), work / "t6", cas("g0"))[0]

  test "the fixture: g0 lists no state for it, and the new record differs from the earlier one":
    check served(store, tx).generation == "g6"
    let g0root = parseJson(readFile(store / "d" / Chain / "g" / "g0" / "root.json"))
    check g0root["maps"]["txstate"].len > 0
    for p in g0root["maps"]["txstate"]:
      check txStateShardEpoch(p.getStr) >= 0
      let sh = parseJson(readFile(store / p.getStr))
      check not sh{"states"}.hasKey(txStateKey(enc, tx))
    check readFile(work / "t2" / v1) != earlier

  test "its new record gets a version of its own, so the earlier one is never superseded":
    check res.pointerFlipped
    check served(store, tx).version != "1"
    check readFile(store / v1) == earlier
    check v1 notin res.contentRefreshed
    check served(store, tx).record == readFile(work / "t6" / traceSelectionPath(Chain,
      served(store, tx).version, tx, enc))

  test "CONTROL: without the record in the base the same row stays at version 1":
    let r2 = parseJson(readFile(work / "t2" / "d" / Chain / "g" / "g2" / "root.json"))
    check r2["traceSelectionVersion"].getStr == "1"

suite "a served listing that cannot be decoded refuses, and never reads as not served":
  # The stopped-publish case, whose ordinary tick supersedes (the first suite), with one
  # object of the served generation spoilt in turn: the decision must not be taken blind.
  let store = work / "store-unreadable"
  firstPublish(store)
  var halt = cas("g0")
  halt.haltBeforePointer = true
  discard publishTree(newLocalObjectStore(store), work / "t1", halt)
  let rootKey = "d" / Chain / "g" / "g0" / "root.json"
  let shardKey = parseJson(readFile(store / rootKey))["maps"]["txstate"][0].getStr

  test "a listed shard that is ABSENT: refused by name, and nothing written":
    let kept = readFile(store / shardKey)
    removeFile(store / shardKey)
    let before = contents(store)
    let msg = refusal(store, work / "t2", cas("g0"))
    checkpoint msg
    check "the served txstate shard " & shardKey & " cannot be read" in msg
    check contents(store) == before
    writeFile(store / shardKey, kept)

  for spoilt in [shardKey, rootKey]:
    test "spoilt " & spoilt.extractFilename & ": refused by name, and nothing written":
      let kept = readFile(store / spoilt)
      writeFile(store / spoilt, "{not json")
      let before = contents(store)
      let msg = refusal(store, work / "t2", cas("g0"))
      checkpoint msg
      check "trace-record-supersede refused" in msg
      check "cannot be decoded" in msg or "states no trace version" in msg
      check contents(store) == before
      writeFile(store / spoilt, kept)

  test "CONTROL: the same store unspoilt publishes the ordinary tick":
    check refusal(store, work / "t2", cas("g0")) == ""
    check staleKeys(store, work / "t2").len == 0

suite "the served generation's listing, read the way the client reads it":
  # The stopped-publish case again, on copies of one store, with the served generation's
  # root changed so that it lists no epoch shard: the client then reads the per-transaction
  # state object at the generation's own path, so that object decides.
  let src = work / "store-listing"
  firstPublish(src)
  var halt = cas("g0")
  halt.haltBeforePointer = true
  discard publishTree(newLocalObjectStore(src), work / "t1", halt)
  let enc = encodingOf(src)
  let v1 = traceSelectionPath(Chain, "1", tx, enc)
  let rootKey = "d" / Chain / "g" / "g0" / "root.json"
  proc noShards(store: string) =
    var r = parseJson(readFile(store / rootKey))
    r["maps"]["txstate"] = newJArray()
    writeFile(store / rootKey, pretty(r))

  test "no epoch shard and no state object for it: superseded":
    let s = work / "store-listing-a"
    copyDir(src, s); noShards(s)
    check refusal(s, work / "t2", cas("g0")) == ""
    check readFile(s / v1) == readFile(work / "t2" / v1)

  test "no epoch shard, and the generation's state object for it exists: refused":
    let s = work / "store-listing-b"
    copyDir(src, s); noShards(s)
    let tk = txStatePath(Chain, "g0", tx, enc)
    createDir((s / tk).parentDir)
    writeFile(s / tk, "{}")
    let before = contents(s)
    let msg = refusal(s, work / "t2", cas("g0"))
    checkpoint msg
    check "the served generation 'g0' lists the transaction of " & v1 in msg
    check contents(s) == before

  test "a record of another chain is refused by name":
    let cur = readFile(src / "d" / Chain / "current.json")
    var msg = ""
    try:
      assertTraceRecordsSupersedable(newLocalObjectStore(src), Chain,
        @["d/other-chain/ts/1/ab/0xab.json"], cas("g0"), (true, true, cur))
    except PublishError: msg = getCurrentExceptionMsg()
    checkpoint msg
    check "is not a record of chain '" & Chain & "'" in msg

  test "no pointer at all: nothing is served, so it is superseded":
    let s = work / "store-listing-c"
    copyDir(src, s)
    removeFile(s / "d" / Chain / "current.json")
    check refusal(s, work / "t2", cas("")) == ""
    check readFile(s / v1) == readFile(work / "t2" / v1)

# ── a late trace, cut between each two of the objects it is published in ───────
#
# The order is fixed: the trace's container, its manifest, the record, the state entry that
# names it, the root, the pointer (Static-Site-Architecture §2.3b).

type CutStore = ref object of LocalObjectStore
  cutAt: ObjClass   ## the publish dies in the middle of the first upload of this class

method putMany(s: CutStore, items: seq[BulkItem]) =
  if classOf(items[0].key) != s.cutAt:
    procCall LocalObjectStore(s).putMany(items)
    return
  if items.len > 1: procCall LocalObjectStore(s).putMany(items[0 ..< items.len div 2])
  raise newException(IOError, "cut")

method putIfMatch(s: CutStore, key, data, etag: string): bool =
  if classOf(key) == s.cutAt: raise newException(IOError, "cut")
  procCall LocalObjectStore(s).putIfMatch(key, data, etag)

suite "a late trace whose publish is cut anywhere is published by the next one":
  const Frames = "aztec-testnet-frames"
  const Late = 69_347
  let capture = repo / "client" / "fixtures" / "chain" / Frames
  let before = work / "late-before"
  copyDir(capture, before)
  var lateTx: string
  block:
    var d = parseJson(readFile(before / "snapshot.json"))
    for t in d["transactions"]:
      if t["blockNumber"].getInt != Late: continue
      lateTx = t["txHash"].getStr.toLowerAscii
      for k in ["container", "containerBytes", "containerSha256", "sourcesSha256", "sourceBundles"]:
        if t.hasKey(k): t.delete k
      t["outcome"] = %"trace-pending"
      t["refusalReason"] = %"trace-pending"
      t["reason"] = %"Its trace is recorded and on its way."
    writeFile(before / "snapshot.json", pretty(d, 1))
  let lateBase = work / "late-base"
  discard ingestSnapshot(IngestConfig(outDir: lateBase, snapshotDir: before, generation: "g0"))
  let slug = toSeq(walkDir(lateBase / "d"))[0].path.lastPathPart
  for (tree, gen) in {"late-t1": "g1", "late-t2": "g2"}:
    discard ingestSnapshot(IngestConfig(outDir: work / tree, snapshotDir: capture, generation: gen,
                                        baseDir: lateBase))

  proc readyNow(store: string): tuple[generation: string, ready: bool] =
    ## What a reader of the store gets for the late transaction; every object must be there.
    let cur = parseJson(readFile(store / "d" / slug / "current.json"))
    result.generation = cur["generation"].getStr
    let root = parseJson(readFile(store / "d" / slug / "g" / result.generation / "root.json"))
    let enc = parseChainIdentifierEncoding(parseJson(readFile(
      store / "registry" / ("chains.v" & $ContractVersion & ".json")))["chains"][slug])
    for p in root["maps"]["txstate"]:
      let st = parseJson(readFile(store / p.getStr))["states"]{txStateKey(enc, lateTx)}
      if st == nil: continue
      let r = parseJson(readFile(store / traceSelectionPath(slug,
        traceVersionOf(st, root["traceSelectionVersion"].getStr), lateTx, enc)))
      result.ready = r["trace"]["availability"].getStr == "ready"

  for cut in [ocTraceContainer, ocTraceManifest, ocContent, ocGenMap, ocGenRoot, ocCurrent]:
    test "cut in the upload of " & $cut:
      let store = work / ("store-late-" & $cut)
      discard publishTree(newLocalObjectStore(store), lateBase, defaultOptions())
      check readyNow(store) == ("g0", false)
      expect CatchableError:
        discard publishTree(CutStore(root: store, cutAt: cut), work / "late-t1", cas("g0"))
      # The site is as it was, and nobody is sent to a trace that is not there.
      check readyNow(store) == ("g0", false)
      # The next tick starts from the same base, under another generation.
      check publishTree(newLocalObjectStore(store), work / "late-t2", cas("g0"))[0].pointerFlipped
      check readyNow(store) == ("g2", true)
      check staleKeys(store, work / "late-t2").len == 0

suite "CONTROL: the same two rows without the stopped publish":
  let store = work / "store-control"
  firstPublish(store)
  let second = publishTree(newLocalObjectStore(store), work / "t2", cas("g0"))[0]

  test "tick 2 alone moves the pointer and serves every object as it wrote it":
    check second.pointerFlipped
    check staleKeys(store, work / "t2").len == 0

  test "VACUITY: an object changed in the store is found by the same check":
    let enc = encodingOf(store)
    let key = traceSelectionPath(Chain, "1", tx, enc)
    let kept = readFile(store / key)
    writeFile(store / key, kept & " ")
    check staleKeys(store, work / "t2") == @[key]
    writeFile(store / key, kept)

removeDir work
