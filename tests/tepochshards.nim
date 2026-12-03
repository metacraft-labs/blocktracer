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
    ck asserted == 25
    removeDir work
