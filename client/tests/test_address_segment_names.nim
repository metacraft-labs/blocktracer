## A published address segment is never written again (Static-Site-Architecture §2.2), so a
## segment whose content changed must have another name; under the old one the store keeps
## the old bytes, and the address page shows a history the chain no longer has.
##
## Each case ingests one chain twice, publishes both into one store by the publisher's own
## rule for objects that are already there, and reads the address page from that store:
##
##   * a block that is not final is replaced, and its successor holds another transaction, at
##     the same height or at another one;
##   * CONTROL: a block in which the address has no transaction is replaced;
##   * older blocks are published after newer ones (a backfill);
##   * a transaction's row arrives after its block did, and the block stays the same;
##   * the chain's own history below the window changes, over the same range.
##
## What leads a reader to a segment moves only after the segment is in the store, and the
## pages of a segment that is another object now are written again.
import std/[unittest, os, json, strutils, sequtils, tables, sets]
import ../../src/blocktracer/chain/ingest
import ../../src/blocktracer/publish/publisher
import ../../src/blocktracer/contract/[ids, sha256]
import ../src/ssr
import ../src/reader
import ../src/viewutil

const Chain = "aztec-mainnet"
const Height = 79_889            # the capture's newest block with a transaction
const Address = "0x" & "ab".repeat(32)
const Other = "0x" & "cd".repeat(32)
const Second = "0x" & "5e".repeat(32)
const Replaced = "0x" & "7a".repeat(32)
const Third = "0x" & "3c".repeat(32)

let capture = parseJson(readFile(currentSourcePath().parentDir.parentDir.parentDir / "tests" /
  "fixtures" / "chain-snapshots" / "aztec-mainnet-live" / "snapshot.json"))
let work = getTempDir() / ("bt-segment-names-" & $getCurrentProcessId())
removeDir work
createDir work

proc blockAt(d: JsonNode): JsonNode =
  for b in d["blocks"]:
    if b["number"].getInt == Height: return b

proc rowAt(d: JsonNode): JsonNode =
  for t in d["transactions"]:
    if t["blockNumber"].getInt == Height: return t

let first = capture.rowAt["txHash"].getStr

proc tree(name: string; edit: proc (d: JsonNode)): string =
  ## The capture with every transaction sent by `Address`, `edit`ed and ingested whole.
  var d = capture.copy
  for t in d["transactions"]: t["roles"] = %*[{"role": "sender", "address": Address}]
  d["window"]["finalized"] = %(Height - 10)
  edit(d)
  d["counts"] = %*{"blocks": d["blocks"].len, "transactions": d["transactions"].len}
  createDir work / name / "snapshot"
  writeFile(work / name / "snapshot" / "snapshot.json", pretty(d, 1))
  result = work / name / "tree"
  discard ingestSnapshot(IngestConfig(outDir: result, snapshotDir: work / name / "snapshot",
                                      generation: "g-" & name))

proc publishInto(store, tree: string) =
  ## What the publisher leaves in the store: an object of a kind it does not write again
  ## keeps the bytes that are there.
  for f in walkDirRec(tree, relative = true):
    let key = f.replace('\\', '/')
    if fileExists(store / f) and strategyOf(classOf(key)) == stKeyExistence and
       not supersedableKey(key): continue
    createDir((store / f).parentDir)
    copyFile(tree / f, store / f)

proc segments(tree: string): Table[string, string] =
  let dir = tree / "d" / Chain / "seg"
  for f in walkDirRec(dir, relative = true): result[f] = readFile(dir / f)

proc keptName(a, b: string): seq[string] =
  ## The segments of `b` that differ from `a`'s and have the same name.
  let old = segments(a)
  for f, bytes in segments(b):
    if f in old and old[f] != bytes: result.add f

proc addressPages(store: string): seq[string] =
  let r = newDataRoot(store)
  let listed = addressSegmentPaths(r, chainInfo(r, Chain), Address)
  check listed.found
  result.add addressUrl(Chain, Address)
  for i in 1 ..< listed.paths.len:
    result.add addressSegmentUrl(Chain, Address, segmentIdOf(listed.paths[i]))

proc shown(store: string): HashSet[string] =
  ## Every transaction that some page of the address's history names. Only the address's
  ## own pages are read: a block that lists a transaction without a row has no list page.
  let r = newDataRoot(store)
  for route in addressPages(store):
    let page = renderRoute(r, route)
    check page.status == 200
    for part in page.body.split("/tx/")[1 .. ^1]:
      if part.len >= 66: result.incl part[0 ..< 66].toLowerAscii

proc addSecond(d: JsonNode) =
  ## A second transaction in the block: listed by it, with a row of its own.
  var row = d.rowAt.copy
  row["txHash"] = %Second
  row["txIndexInBlock"] = %1
  row["firstInBlock"] = %false
  d.blockAt["transactions"].add %Second
  var rows = newJArray()
  for t in d["transactions"]:
    rows.add t
    if t["txHash"].getStr == first: rows.add row
  d["transactions"] = rows

proc unwritten(a, store, generation: string): seq[string] =
  ## The address's pages that read differently after the second publish and are not among
  ## the ones it writes.
  let old = newDataRoot(a)
  let now = newDataRoot(store)
  let before = chainInfo(old, Chain)
  let written = routesAffectedBy(now, RenderDelta(chain: Chain, prevHead: before.headHeight,
    prevFinalized: before.finalizedHeight, prevGeneration: generation)).toHashSet
  var changed = 0
  for route in addressPages(store):
    if renderRoute(now, route).body == renderRoute(old, route).body: continue
    inc changed
    if route notin written: result.add route
  check changed > 0

template bothPublished(name: string; a, b: proc (d: JsonNode)): tuple[a, b, store: string] =
  block:
    let ta = tree(name & "-a", a)
    let tb = tree(name & "-b", b)
    let store = work / name / "store"
    publishInto(store, ta)
    publishInto(store, tb)
    (ta, tb, store)

suite "a segment whose content changed has another name":
  test "a block that is not final is replaced":
    let t = bothPublished("replaced", proc (d: JsonNode) = discard, proc (d: JsonNode) =
      let row = d.rowAt
      d.blockAt["hash"] = %Replaced
      d.blockAt["transactions"] = %[%Second]
      row["txHash"] = %Second)
    check first in shown(t.a) and Second notin shown(t.a)       # control: before
    check Second in shown(t.b) and first notin shown(t.b)       # control: a store of its own
    let page = shown(t.store)
    check Second in page
    check first notin page
    check keptName(t.a, t.b).len == 0
    check unwritten(t.a, t.store, "g-replaced-a").len == 0

  test "after the replacement the address's transaction is at another height":
    const There = Height - 9        # a block without a transaction, 79880
    let t = bothPublished("elsewhere", proc (d: JsonNode) = discard, proc (d: JsonNode) =
      let row = d.rowAt
      d.blockAt["hash"] = %Replaced
      d.blockAt["transactions"] = newJArray()
      for b in d["blocks"]:
        if b["number"].getInt == There:
          check b["transactions"].len == 0
          b["hash"] = %Third
          b["transactions"] = %[%Second]
      row["txHash"] = %Second
      row["blockNumber"] = %There)
    let page = shown(t.store)
    check Second in page
    check first notin page
    check keptName(t.a, t.b).len == 0
    check unwritten(t.a, t.store, "g-elsewhere-a").len == 0

  test "CONTROL: a replaced block without a transaction of the address changes no segment":
    let t = bothPublished("elsewhere-empty", proc (d: JsonNode) = discard, proc (d: JsonNode) =
      for b in d["blocks"]:
        if b["number"].getInt == Height + 5:
          check b["transactions"].len == 0
          b["hash"] = %Third)
    check segments(t.a) == segments(t.b)
    check shown(t.store) == shown(t.a)

  test "older blocks published after newer ones add segments and change none":
    # The pages of before are not compared: they name the lowest recorded block, which moves.
    const From = 79_875
    let t = bothPublished("backfill", proc (d: JsonNode) =
        for k in ["blocks", "transactions"]:
          var kept = newJArray()
          for x in d[k]:
            if x[if k == "blocks": "number" else: "blockNumber"].getInt >= From: kept.add x
          d[k] = kept,
      proc (d: JsonNode) = discard)
    let a = segments(t.a)
    let b = segments(t.b)
    check a.len > 0 and b.len > a.len
    for f, bytes in a: check b.getOrDefault(f) == bytes
    check shown(t.store) == shown(t.b)

  test "a transaction's row arrives after its block did":
    let t = bothPublished("late", proc (d: JsonNode) =
        d.addSecond
        var rows = newJArray()
        for row in d["transactions"]:
          if row["txHash"].getStr != Second: rows.add row
        d["transactions"] = rows,
      proc (d: JsonNode) = d.addSecond)
    check first in shown(t.a) and Second notin shown(t.a)
    check first in shown(t.b) and Second in shown(t.b)
    let page = shown(t.store)
    check first in page
    check Second in page
    check keptName(t.a, t.b).len == 0
    check unwritten(t.a, t.store, "g-late-a").len == 0

  test "the chain's own history below the window changes over the same range":
    proc below(d: JsonNode; fee: bool) =
      var lo = high(int)
      for b in d["blocks"]: lo = min(lo, b["number"].getInt)
      d["addressHistory"] = %*[{"address": Address, "complete": false, "limit": 3, "entries": [
        {"txHash": Other, "blockNumber": lo - 1, "timestamp": 5, "failed": false},
        {"txHash": Replaced, "blockNumber": lo - 3, "timestamp": 3, "failed": false}]}]
      if fee: d["addressHistory"][0]["entries"].elems.insert(
        %*{"txHash": Second, "blockNumber": lo - 2, "timestamp": 4, "failed": false}, 1)
    let t = bothPublished("below", proc (d: JsonNode) = below(d, false), proc (d: JsonNode) = below(d, true))
    check keptName(t.a, t.b).len == 0
    check segments(t.store).len > segments(t.b).len
    check unwritten(t.a, t.store, "g-below-a").len == 0

  test "a chain history that becomes complete changes every page of the address":
    proc history(d: JsonNode; complete: bool) =
      var lo = high(int)
      for b in d["blocks"]: lo = min(lo, b["number"].getInt)
      d["addressHistory"] = %*[{"address": Address, "complete": complete, "limit": 3, "entries": [
        {"txHash": Other, "blockNumber": lo - 1, "timestamp": 5, "failed": false}]}]
    let t = bothPublished("complete", proc (d: JsonNode) = history(d, false),
                          proc (d: JsonNode) = history(d, true))
    check keptName(t.a, t.b).len == 0
    check addressPages(t.store).len > 4       # so that a page lies between the newest and the oldest
    check unwritten(t.a, t.store, "g-complete-a").len == 0

  test "a name is the block range and the hash of the bytes, and an older name still reads":
    for f, bytes in segments(work / "replaced-a" / "tree"):
      let name = addressSegmentName(f)
      check name.digest == sha256Hex(bytes)[0 ..< 32]
      check name.blocks == $parseJson(bytes)["fromBlock"].getInt & "-" & $parseJson(bytes)["toBlock"].getInt
      check segmentIdOf(f) == name.blocks
    # The same tree with the names of before: every page is the same.
    let now = work / "replaced-a" / "tree"
    let before = work / "older-names"
    copyDir(now, before)
    var renamed = 0
    for f in toSeq(walkDirRec(before / "d" / Chain / "seg")):
      moveFile(f, f.parentDir / (segmentIdOf(f) & ".json"))
      inc renamed
    check renamed == segments(now).len and renamed > 0
    for f in walkDirRec(before / "d" / Chain / "g"):
      if "/addr/" notin f: continue
      let j = parseJson(readFile(f))
      var list = newJArray()
      for s in j["segments"]:
        list.add %(s.getStr.rsplit('/', maxsplit = 1)[0] & "/" & segmentIdOf(s.getStr) & ".json")
      j["segments"] = list
      writeFile(f, j.pretty & "\n")
    check addressPages(before) == addressPages(now)
    for route in addressPages(now):
      check renderRoute(newDataRoot(before), route).body == renderRoute(newDataRoot(now), route).body

  test "what did not change keeps its name, and the first generation still reads":
    let again = tree("again", proc (d: JsonNode) = discard)
    let t = work / "replaced-a" / "tree"
    check segments(again) == segments(t)
    check segments(again).len == 9
    # The old generation's list and segments are still in the store that moved on.
    let store = work / "replaced" / "store"
    for f, bytes in segments(t): check readFile(store / "d" / Chain / "seg" / f) == bytes

  test "what leads to a segment is written after it, and the pointer last":
    # In the order of the upload: segment, the generation's lists, its root, the pointer.
    var ranks: seq[int]
    for key in ["d/" & Chain & "/seg/ab/x/1-1.json", "d/" & Chain & "/g/1/addr/ab/x.json",
                "d/" & Chain & "/g/1/root.json",
                "d/" & Chain & "/current.json"]: ranks.add rankOf(classOf(key))
    for i in 1 ..< ranks.len: check ranks[i - 1] < ranks[i]

removeDir work
