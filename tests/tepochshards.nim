## The data contract a continuous publisher needs (Static-Site-Architecture §2.1,
## amended 2026-12-02; Publishing-And-Caching §2.5; docs/chains/aztec/site-publish.md
## §8.4, M1/M2/M4/I1):
##
##   M1  the height map and block list are written per EPOCH of `EpochBlocks` heights;
##   M2  transaction states are per-epoch shards, not one object per transaction;
##   M4  the address index is carried forward while the address is untouched;
##   I1  `ingestSnapshot` with `baseDir` writes only what differs from the base, and
##       the new root lists the base's unchanged shards BY THEIR EXISTING PATHS.
##
## And the reader half: the Client SDK resolves a transaction's state and an address's
## index through the root's listing, including a path under an EARLIER generation, and
## the validator accepts such a tree and refuses one whose carried shard is gone.
##
## Driven over the committed live mainnet capture, renumbered so it spans two epochs,
## through the real producer, validator and SDK — no constructed tree.

import std/[unittest, os, json, strutils, sequtils, tables]

import ../src/blocktracer/chain/ingest
import ../src/blocktracer/validator
import ../src/blocktracer/contract/shards
import ../src/blocktracer/contract/identifier_encoding
import ../src/blocktracer/chain/[source_display, display_decision]
import ../src/blocktracer_client

let liveMainnet = currentSourcePath().parentDir / "fixtures" / "chain-snapshots" /
                  "aztec-mainnet-live"
const chain = "aztec-mainnet"
doAssert fileExists(liveMainnet / "snapshot.json"), "fixture missing: " & liveMainnet

var asserted = 0
template ck(condition: untyped) =
  inc asserted
  check condition

proc tempDir(tag: string): string =
  result = getTempDir() / ("bt-epochshards-" & tag & "-" & $getCurrentProcessId())
  removeDir result
  createDir result

proc files(dir: string): seq[string] =
  for p in walkDirRec(dir): result.add p.relativePath(dir)

const shiftTo = 79_654   # 403 blocks 79529..79931 -> 79654..80056: epochs 79 and 80,
                         # with four of the nine transactions on each side of 80000
const cutAt = 80_010     # the base holds all of epoch 79 and the start of 80

proc writeShifted(dir: string, cut: int) =
  ## The fixture, renumbered, optionally holding only heights below `cut`. Counts are
  ## recomputed from the rows, so the reader's tally rules hold.
  var d = parseJson(readFile(liveMainnet / "snapshot.json"))
  let off = 79_529 - shiftTo
  var blocks = newJArray()
  for b in d["blocks"]:
    var b2 = b.copy
    b2["number"] = %(b["number"].getInt - off)
    if cut < 0 or b2["number"].getInt < cut: blocks.add b2
  var txs = newJArray()
  for t in d["transactions"]:
    var t2 = t.copy
    t2["blockNumber"] = %(t["blockNumber"].getInt - off)
    if cut < 0 or t2["blockNumber"].getInt < cut: txs.add t2
  d["blocks"] = blocks
  d["transactions"] = txs
  for k in ["tip", "finalized", "replayableFrom", "replayableTo"]:
    var v = d["window"][k].getInt - off
    if cut >= 0: v = min(v, cut - 1)
    d["window"][k] = %v
  d["counts"] = %*{"blocks": blocks.len, "transactions": txs.len}
  createDir dir
  writeFile(dir / "snapshot.json", pretty(d, 1))

suite "M1/M2/I1 — epoch shards, carried forward by path":
  let work = tempDir("work")
  let snapA = work / "snapA"
  let snapB = work / "snapB"
  writeShifted(snapA, cutAt)
  writeShifted(snapB, -1)
  let base = work / "base"
  let full = work / "full"
  let delta = work / "delta"
  discard ingestSnapshot(IngestConfig(outDir: base, snapshotDir: snapA, generation: "gA"))
  discard ingestSnapshot(IngestConfig(outDir: full, snapshotDir: snapB, generation: "gB"))
  discard ingestSnapshot(IngestConfig(outDir: delta, snapshotDir: snapB, generation: "gB",
                                      baseDir: base))
  let rootB = parseJson(readFile(delta / "d" / chain / "g" / "gB" / "root.json"))["maps"]
  let rootFull = parseJson(readFile(full / "d" / chain / "g" / "gB" / "root.json"))["maps"]

  test "a full ingest writes one height and block shard per epoch it covers":
    ck rootFull["height"].getElems.mapIt(it.getStr) ==
       @[heightShardPath(chain, "gB", 79), heightShardPath(chain, "gB", 80)]
    ck rootFull["blocks"].len == 2

  test "transaction states are per-epoch shards, not one object per transaction":
    let ts = rootFull["txstate"].getElems.mapIt(it.getStr)
    ck ts.len > 0 and ts.allIt(txStateShardEpoch(it) >= 0)
    ck not dirExists(full / "d" / chain / "g" / "gB" / "txstate" / "00")

  test "the delta lists the SEALED epoch by the base's path, and rewrites only the open one":
    ck rootB["height"].getElems.mapIt(it.getStr) ==
       @[heightShardPath(chain, "gA", 79), heightShardPath(chain, "gB", 80)]
    ck rootB["blocks"].getElems.mapIt(it.getStr) ==
       @[blockIndexShardPath(chain, "gA", 79), blockIndexShardPath(chain, "gB", 80)]
    ck not fileExists(delta / heightShardPath(chain, "gB", 79))

  test "the delta writes a fraction of the full tree":
    let d = files(delta).len
    let f = files(full).len
    checkpoint "delta " & $d & " files, full " & $f
    ck d * 2 < f

  test "base + delta validates, and is the same chain the full ingest describes":
    let merged = work / "merged"
    copyDir(base, merged)
    for rel in files(delta):
      createDir parentDir(merged / rel)
      copyFile(delta / rel, merged / rel)
    ck validateTree(merged).len == 0
    ck validateTree(full).len == 0
    # The same heights → hashes, whichever generation's path holds each shard.
    proc heights(root, tree: string): Table[string, string] =
      for p in parseJson(readFile(tree / root))["maps"]["height"]:
        for k, v in parseJson(readFile(tree / p.getStr))["heights"]: result[k] = v.getStr
    ck heights("d/" & chain & "/g/gB/root.json", merged) ==
       heights("d/" & chain & "/g/gB/root.json", full)

  test "the ingest states where each transaction is, and the validator compares it":
    let enc = hexIdentifierEncoding()
    var shards: Table[int, JsonNode]
    for p in rootFull["txstate"]:
      shards[txStateShardEpoch(p.getStr)] = parseJson(readFile(full / p.getStr))
    var seen, wrong = 0
    for f in files(full / "d" / chain / "block"):
      let b = parseJson(readFile(full / "d" / chain / "block" / f))
      for i, tx in b["transactions"].getElems:
        inc seen
        let now = shards[epochOf(b["height"].getInt)]["states"][txStateKey(enc, tx.getStr)]{"inclusion"}
        if now{"block"} != b["hash"] or now{"height"} != b["height"] or now{"index"}.getInt(-1) != i:
          inc wrong
    ck seen == 9 and wrong == 0
    let path = full / txStateShardPath(chain, "gB", 79)
    let kept = readFile(path)
    for (member, bad) in [("block", %("0x" & "5a".repeat(32))), ("height", %"79990"), ("index", newJNull())]:
      var s = parseJson(kept)
      for key, st in s["states"]:
        st["inclusion"][member] = bad
        break
      writeFile(path, $s)
      ck validateTree(full).anyIt("inclusion does not name the block" in it)
    writeFile(path, kept)
    # A second state for one transaction, in another epoch's shard.
    let path80 = full / txStateShardPath(chain, "gB", 80)
    let kept80 = readFile(path80)
    var s80 = parseJson(kept80)
    for key, st in parseJson(kept)["states"]:
      s80["states"][key] = st
      break
    writeFile(path80, $s80)
    ck validateTree(full).anyIt("the shard of epoch 80 has a state for" in it)
    writeFile(path80, kept80)

  test "MUTATION BITE: a carried shard that is gone is a dangling reference":
    let broken = work / "broken"
    copyDir(work / "merged", broken)
    removeFile(broken / heightShardPath(chain, "gA", 79))
    ck validateTree(broken).anyIt("dangling" in it)

suite "the Client SDK reads through the listing":
  let work = getTempDir() / ("bt-epochshards-work-" & $getCurrentProcessId())
  let merged = work / "merged"
  let store = localTree(merged)
  let opened = openChain(store, chain)

  test "the chain opens at the delta generation":
    ck opened.outcome == ooOpened
    ck opened.session.generation == "gB"

  test "a transaction in the CARRIED epoch has its state, read from the base's shard":
    let snap = parseJson(readFile(work / "snapB" / "snapshot.json"))
    var carried, open0 = ""
    for t in snap["transactions"]:
      if epochOf(t["blockNumber"].getInt) == 79 and carried.len == 0: carried = t["txHash"].getStr
      if epochOf(t["blockNumber"].getInt) == 80 and open0.len == 0: open0 = t["txHash"].getStr
    checkpoint "carried " & carried & ", open " & open0
    ck carried.len > 0
    ck txStateShardPath(chain, "gA", 79) in opened.session.root.txstatePaths
    let r = store.transaction(opened.session, carried)
    ck r.outcome == roFound and r.view.hasState and r.view.finality.len > 0
    if open0.len > 0:
      let r2 = store.transaction(opened.session, open0)
      ck r2.outcome == roFound and r2.view.hasState

  test "a transaction moved to another block is where the state says, not where its facts say":
    # The facts object is the stored one, never rewritten; the generation's state moved.
    let snap = parseJson(readFile(work / "snapB" / "snapshot.json"))
    var tx = ""
    for t in snap["transactions"]:
      if epochOf(t["blockNumber"].getInt) == 79: tx = t["txHash"].getStr
    let shard79 = merged / txStateShardPath(chain, "gA", 79)
    let shard80 = merged / txStateShardPath(chain, "gB", 80)
    let was79 = readFile(shard79)
    let was80 = readFile(shard80)
    let before = store.transaction(opened.session, tx)
    ck before.outcome == roFound and epochOf(before.view.facts.order.obHeight) == 79
    const Other = "0x" & "5a".repeat(32)
    # In the same epoch.
    var s79 = parseJson(was79)
    let key = txStateKey(opened.session.identifierEncoding, tx)
    s79["states"][key]["inclusion"] = %*{"block": Other, "height": 79_990, "index": 3}
    writeFile(shard79, $s79)
    let near = store.transaction(opened.session, tx)
    ck near.view.facts.order.obBlock == Other and near.view.facts.order.obHeight == 79_990 and
       near.view.facts.order.obIndex == 3
    # Over the epoch's border: its state is in the next shard.
    var s80 = parseJson(was80)
    s80["states"][key] = %*{"canonical": true, "finality": "pending",
      "inclusion": {"block": Other, "height": 80_001, "index": 0}}
    s79["states"].delete(key)
    writeFile(shard79, $s79)
    writeFile(shard80, $s80)
    let far = store.transaction(opened.session, tx)
    ck far.view.hasState and far.view.facts.order.obHeight == 80_001
    # A state without the member is an older generation's: the facts stand.
    s80["states"][key].delete("inclusion")
    writeFile(shard80, $s80)
    ck store.transaction(opened.session, tx).view.facts.order.obBlock == before.view.facts.order.obBlock
    # Half an inclusion is damage, not an older generation.
    s80["states"][key]["inclusion"] = %*{"height": 80_001}
    writeFile(shard80, $s80)
    ck store.transaction(opened.session, tx).outcome == roMalformed
    writeFile(shard79, was79)
    writeFile(shard80, was80)

  test "a moved transaction is found when the epoch of its facts has no shard any more":
    let snap = parseJson(readFile(work / "snapB" / "snapshot.json"))
    var tx = ""
    for t in snap["transactions"]:
      if epochOf(t["blockNumber"].getInt) == 80: tx = t["txHash"].getStr
    let enc = opened.session.identifierEncoding
    let shard79 = merged / txStateShardPath(chain, "gA", 79)
    let rootFile = merged / "d" / chain / "g" / "gB" / "root.json"
    let was79 = readFile(shard79)
    let wasRoot = readFile(rootFile)
    var s79 = parseJson(was79)
    s79["states"][txStateKey(enc, tx)] = %*{"canonical": true, "finality": "pending",
      "sourceWithheld": nil, "inclusion": {"block": "0x" & "5a".repeat(32), "height": 79_999, "index": 0}}
    var root = parseJson(wasRoot)
    root["maps"]["txstate"] = %[txStateShardPath(chain, "gA", 79)]
    writeFile(shard79, $s79)
    writeFile(rootFile, $root)
    let r = store.transaction(openChain(store, chain).session, tx)
    ck r.view.hasState and r.view.canonical and r.view.facts.order.obHeight == 79_999
    # The publisher's own scan looks it up the same way.
    ck servedSourceWithheld(fileReader([merged]), chain, tx, 80_000, enc) == ""
    writeFile(shard79, was79)
    writeFile(rootFile, wasRoot)
    ck nearestEpochs(@[3, 80, 78, 79, 81], 80) == @[80, 81, 79, 78, 3]

  test "readTxState without a height finds it through the facts":
    let snap = parseJson(readFile(work / "snapB" / "snapshot.json"))
    let tx = snap["transactions"][0]["txHash"].getStr
    let st = store.readTxState(opened.session, tx)
    ck st.found and st.node{"finality"}.getStr.len > 0

  test "a root that lists an address index under an older generation resolves to it":
    let enc = hexIdentifierEncoding()
    let a = "0x" & "ab".repeat(20)
    let listed = @[addressIndexPath(chain, "gA", a, enc),
                   addressIndexPath(chain, "gB", "0x" & "cd".repeat(20), enc)]
    ck listedAddressIndexPath(listed, chain, a, enc) == listed[0]
    ck listedAddressIndexPath(listed, chain, "0x" & "ef".repeat(20), enc) == ""
    ck listedAddressIndexPath(listed, "other-chain", a, enc) == ""

  test "an older generation's per-transaction layout still reads (the fallback)":
    ck txStateShardEpoch(txStatePath(chain, "1", "0x" & "12".repeat(32),
                                     hexIdentifierEncoding())) == -1
    ck txStateShardEpoch(txStateShardPath(chain, "g", 80)) == 80

  test "assertion count":
    ck asserted == 38
    removeDir work
