## The layers that continuous publishes add to the hash index (`hash_index.addIndexLayer`):
## nothing stored is rewritten, no entry is lost, and a search stays a handful of requests
## however many publishes there were. Real files in a directory of its own; no mocks.

import std/[unittest, os, json, strutils, sets, tables, sequtils]
import ../../src/blocktracer/contract/hashshard
import ../../src/blocktracer/contract/sha256
import ../src/hash_index

let work = getTempDir() / ("bt-index-layers-" & $getCurrentProcessId())
removeDir work
createDir work

proc hashOf(n: int): string =
  ## Every 16th one ends in the digit 0, as real hashes do.
  let h = sha256Hex("entry " & $n)
  "0x" & (if n mod 16 == 0: h[0 .. ^2] & "0" else: h)
proc entry(n: int, chain = "aztec"): HashEntry =
  HashEntry(encoding: "hex", identifier: hashOf(n), chain: chain, kind: hkTx)
proc emptyMeta(): JsonNode =
  %*{"indexVersion": "1", "prefixLen": 2, "shardCount": 0, "entryCount": 0, "shards": []}

type Store = object
  dir: string
  bytes: Table[string, string]    ## every part ever written
  rewritten: seq[string]

proc publish(s: var Store, meta: var JsonNode, chain: string, es: seq[HashEntry],
             dataDir = ""): seq[string] =
  ## One publish: a pack into a new directory, then its files into the store.
  let pack = work / "pack"
  removeDir pack
  result = addIndexLayer(pack, (if dataDir.len > 0: dataDir else: s.dir), chain, meta, es)
  for key in result:
    let bytes = readFile(pack / key)
    if key.endsWith(".bin"):
      if s.bytes.getOrDefault(key, bytes) != bytes: s.rewritten.add key
      s.bytes[key] = bytes
    createDir(parentDir(s.dir / key))
    writeFile(s.dir / key, bytes)
  meta = parseJson(readFile(s.dir / "idx" / "hash" / "meta.json"))

proc entriesOf(s: Store, meta: JsonNode): seq[HashEntry] =
  for d in meta{"deltas"}.getElems:
    for sh in d["shards"]:
      result.add decodeHashShard(readFile(s.dir / "idx/hash/1" / d["dir"].getStr / sh.getStr & ".bin")).entries

suite "the layers of the hash index":
  test "600 publishes: every hash is found, no part was rewritten, and a search is a few requests":
    var s = Store(dir: work / "many")
    var meta = emptyMeta()
    var most = 0
    for tick in 0 ..< 600:
      # Four new entries, and one that the publish before had already (a page rendered again).
      discard s.publish(meta, "aztec", (tick * 4 - 1 ..< tick * 4 + 4).toSeq.filterIt(it >= 0).mapIt(entry(it)))
      most = max(most, meta["deltas"].len)
    check s.rewritten.len == 0
    check most <= 7                       # log4 of 2,400 entries is 5.6
    let found = s.entriesOf(meta).mapIt(it.identifier)
    check found.len in 2400 .. 2400 + meta["deltas"].len   # the repeated one may be in two layers
    check found.toHashSet == toSeq(0 ..< 2400).mapIt(hashOf(it)).toHashSet

  test "each layer that stays is at least LayerFoldRatio times the next one":
    let meta = parseJson(readFile(work / "many" / "idx" / "hash" / "meta.json"))
    let sizes = meta["deltas"].getElems.mapIt(it["entryCount"].getInt)
    for i in 1 ..< sizes.len: check sizes[i - 1] >= LayerFoldRatio * sizes[i]

  test "a layer of another chain and one that names no chain are never taken in":
    var s = Store(dir: work / "two")
    var meta = emptyMeta()
    discard s.publish(meta, "aztec-testnet", @[entry(1, "aztec-testnet")])
    let peer = meta["deltas"][0]
    var unnamed = peer.copy
    unnamed.delete "chain"
    unnamed["dir"] = %"d-older"
    copyDir(s.dir / "idx/hash/1" / peer["dir"].getStr, s.dir / "idx/hash/1/d-older")
    meta["deltas"].add unnamed
    discard s.publish(meta, "aztec", toSeq(10 ..< 60).mapIt(entry(it)))
    check meta["deltas"].len == 3
    check meta["deltas"][0] == peer and meta["deltas"][1] == unnamed
    expect ValueError: discard s.publish(meta, "aztec", @[entry(3, "aztec-testnet")])

  test "a layer that the data tree does not hold whole stays named, and is taken in once it does":
    var s = Store(dir: work / "gone")
    var meta = emptyMeta()
    discard s.publish(meta, "aztec", toSeq(0 ..< 3).mapIt(entry(it)))
    let first = meta["deltas"][0]
    let shard = "idx/hash/1" / first["dir"].getStr / first["shards"][0].getStr & ".bin"
    copyDir(s.dir, work / "gone-data")
    let whole = readFile(work / "gone-data" / shard)
    # The last one has the right length and header: it decodes, to another hash.
    var changed = whole
    changed[whole.len - 10] = chr(ord(changed[whole.len - 10]) xor 1)
    check decodeHashShard(changed).err.len == 0 and decodeHashShard(changed).entries != decodeHashShard(whole).entries
    for damaged in ["", whole[0 ..< whole.len - 3], changed]:
      writeFile(work / "gone-data" / shard, damaged)
      var m = meta.copy
      discard s.publish(m, "aztec", toSeq(3 ..< 9).mapIt(entry(it)), work / "gone-data")
      check m["deltas"].len == 2 and m["deltas"][0] == first
    removeFile(work / "gone-data" / shard)
    var m = meta.copy
    discard s.publish(m, "aztec", toSeq(3 ..< 9).mapIt(entry(it)), work / "gone-data")
    check m["deltas"].len == 2 and m["deltas"][0] == first
    discard s.publish(meta, "aztec", toSeq(3 ..< 9).mapIt(entry(it)))
    check meta["deltas"].len == 1 and s.entriesOf(meta).len == 9

  test "the same publish again changes nothing, and other entries get another directory":
    var s = Store(dir: work / "again")
    var meta = emptyMeta()
    let keys = s.publish(meta, "aztec", @[entry(1), entry(2)])
    let once = meta.copy
    check s.publish(meta, "aztec", @[entry(2), entry(1)]) == keys
    check meta == once
    var other = emptyMeta()
    check s.publish(other, "aztec", @[entry(1), entry(3)]) != keys
    check s.rewritten.len == 0

  test "with a second format in the descriptor both are layered, and the first stays hex only":
    var s = Store(dir: work / "formats")
    var meta = emptyMeta()
    meta["versions"] = %*[{"version": "1", "prefixLen": 2, "shards": []},
                          {"version": "2", "prefixLen": 2, "shards": []}]
    let sui = HashEntry(encoding: "base58", identifier: "4".repeat(44), chain: "aztec", kind: hkTx)
    for es in [@[entry(1)], @[entry(2), sui]]: discard s.publish(meta, "aztec", es)
    check meta["deltas"].len == 1 and meta["deltas"][0]["entryCount"].getInt == 2
    check meta["versions"][0]["deltas"] == meta["deltas"]
    check meta["versions"][1]["deltas"].len == 1
    check meta["versions"][1]["deltas"][0]["entryCount"].getInt == 3

removeDir work
