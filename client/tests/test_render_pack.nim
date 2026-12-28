## The render pack's dependency set, PROVEN (Rendering-And-Delivery §4.4).
##
## For a generation G and its successor G+1, every route is rendered over both, and:
##
##   * every route whose bytes changed, or that appeared, is in `routesAffectedBy(Δ)`;
##   * every route in `routesAffectedBy(Δ)` exists in G+1;
##   * no route of G disappears — a sealed list page keeps its address and bytes.
##
## Two fixtures, both through the real producer:
##
##   aztec   the committed live mainnet capture, cut for G and whole for G+1, so new
##           blocks, new transactions and a finality move all happen at once;
##   demo    the synthetic chain, generation 1 → 2 (block 103 and its transaction),
##           whose blocks link to their parents, so the block page's position line
##           is exercised (the capture's parents do not resolve as indexed).
##
## And the aligned-cursor rules the pack depends on, over a quiet stretch.

import std/[unittest, os, osproc, json, tables, strutils, sets, algorithm, sequtils]
import ../../src/blocktracer/contract/hashshard
import ../../src/blocktracer/contract/ids
import ../../src/blocktracer/contract/entrypage
import ../../src/blocktracer/contract/trace_record
import ../../src/blocktracer/validator
import ../../src/blocktracer_client
import ../src/ssr
import ../src/reader
import ../src/viewutil
import ../src/hash_index
import ../../src/blocktracer/chain/ingest
from ../../src/blocktracer/chain/display_decision import fileReader
from ../../src/blocktracer/chain/source_display import ownTraceVersions
import ../../src/blocktracer/demo/generator
from ../../src/blocktracer/publish/objectstore import newLocalObjectStore
from ../../src/blocktracer/publish/publisher import storedTraceConflicts
import ./hydration_output

let repo = currentSourcePath().parentDir.parentDir.parentDir
let work = getTempDir() / ("bt-render-pack-" & $getCurrentProcessId())
removeDir work
createDir work

proc renderAll(tree: string): Table[string, string] =
  let r = newDataRoot(tree)
  for route in staticRoutes(r):
    let (st, body, _) = renderRoute(r, route)
    result[route] = $st & "\n" & body

proc pointer(tree, chain: string): JsonNode =
  parseJson(readFile(tree / "d" / chain / "current.json"))

proc blockRefsOf(tree, chain: string): Table[int, string] =
  let r = newDataRoot(tree)
  let info = chainInfo(r, chain)
  for h in blockHashes(r, info): result[readBlockDetail(r, info, h).height] = h

type GateResult = object
  changed, added, removed, missing, phantom: seq[string]
  affected: int

proc gate(a, b, chain: string, prevGeneration = ""): GateResult =
  let ra = renderAll(a)
  let rb = renderAll(b)
  let p = pointer(a, chain)
  let aff = routesAffectedBy(newDataRoot(b), RenderDelta(chain: chain,
    prevHead: p["head"]["height"].getInt, prevFinalized: p["finalized"]["height"].getInt,
    prevGeneration: prevGeneration))
  let affSet = toHashSet(aff)
  result.affected = aff.len
  for k, v in rb:
    if k notin ra: result.added.add k
    elif ra[k] != v: result.changed.add k
  for k in ra.keys:
    if k notin rb: result.removed.add k
  for k in result.changed & result.added:
    if k notin affSet: result.missing.add k
  for k in aff:
    if k notin rb: result.phantom.add k
  result.missing.sort()
  result.phantom.sort()

# ── fixture 1: the live capture, cut and whole ──────────────────────────────

let fx = repo / "tests" / "fixtures" / "chain-snapshots" / "aztec-mainnet-live"
proc writeCut(dir: string, cut, finalizedLag: int) =
  var d = parseJson(readFile(fx / "snapshot.json"))
  var blocks = newJArray()
  for b in d["blocks"]:
    if cut < 0 or b["number"].getInt < cut: blocks.add b
  var txs = newJArray()
  for t in d["transactions"]:
    if cut < 0 or t["blockNumber"].getInt < cut: txs.add t
  d["blocks"] = blocks
  d["transactions"] = txs
  if cut >= 0:
    for k in ["tip", "replayableTo"]: d["window"][k] = %min(d["window"][k].getInt, cut - 1)
    d["window"]["finalized"] = %(cut - 1 - finalizedLag)
  d["counts"] = %*{"blocks": blocks.len, "transactions": txs.len}
  createDir dir
  writeFile(dir / "snapshot.json", pretty(d, 1))

suite "the dependency set is proven over a real capture (new blocks, txs, finality)":
  writeCut(work / "sA", 79_880, 30)
  writeCut(work / "sB", -1, 0)
  discard ingestSnapshot(IngestConfig(outDir: work / "A", snapshotDir: work / "sA", generation: "gA"))
  discard ingestSnapshot(IngestConfig(outDir: work / "B", snapshotDir: work / "sB", generation: "gB"))
  let g = gate(work / "A", work / "B", "aztec-mainnet")

  test "the delta is not vacuous: pages changed and pages appeared":
    checkpoint "changed " & $g.changed.len & ", added " & $g.added.len & ", affected " & $g.affected
    check g.changed.len >= 10
    check g.added.len >= 50

  test "every changed or new route is in routesAffectedBy":
    if g.missing.len > 0: checkpoint "missing: " & g.missing[0 ..< min(10, g.missing.len)].join(", ")
    check g.missing.len == 0

  test "every route in routesAffectedBy exists":
    if g.phantom.len > 0: checkpoint "phantom: " & g.phantom.join(", ")
    check g.phantom.len == 0

  test "no route of G disappears: sealed list pages keep their address":
    if g.removed.len > 0: checkpoint "removed: " & g.removed.join(", ")
    check g.removed.len == 0

  test "a live block page states its position: only the oldest says it is the oldest":
    # The parent fix (ingest: Aztec's parent is the block whose archive root the
    # snapshot names) — before it, all 403 of these pages read "the oldest block
    # this generation indexes".
    let r = newDataRoot(work / "B")
    var oldest, positioned = 0
    for route in staticRoutes(r):
      if "/block/" notin route: continue
      let body = renderRoute(r, route).body
      let i = body.find("class=\"pagerwhere\">")
      let where = (if i < 0: "" else: body[i ..< min(body.len, i + 120)])
      if "the oldest block" in where: inc oldest
      elif "\">Height " in where: inc positioned
    checkpoint "oldest " & $oldest & ", positioned " & $positioned
    check oldest == 1
    check positioned > 300

  test "the pack is O(delta), not O(chain)":
    let routesB = staticRoutes(newDataRoot(work / "B")).len
    checkpoint "affected " & $g.affected & " of " & $routesB
    check g.affected * 3 < routesB

suite "the dependency set is proven over a chain that replaced its last ten blocks":
  # The same capture, with every block from `Fork` up replaced by one with the same
  # transactions, and two more on top. `Fork` lies above the finalized block and below the
  # previous head. The tree is what a publisher holds: the previous one with the new over it.
  const Chain = "aztec-mainnet"
  const Fork = 79_870     # these two hold one transaction each
  const Moved = 79_872
  const MovedTo = 79_875  # in the next list page: nothing new falls in theirs
  var dropped, moved: string
  proc other(id: string): string = id[0 ..< ^4] & (if id.endsWith("beef"): "f00d" else: "beef")
  writeCut(work / "sR", 79_882, 30)
  block:
    let f = work / "sR" / "snapshot.json"
    var d = parseJson(readFile(f))
    var renamed: Table[string, string]
    for b in d["blocks"]:
      if b["number"].getInt < Fork: continue
      for k in ["hash", "archiveRoot"]: renamed[b[k].getStr] = other(b[k].getStr)
    var s = pretty(d, 1)
    for was, now in renamed: s = s.replace(was, now)
    d = parseJson(s)
    # And two transactions fare otherwise: one is on the chain no longer, and one is
    # in a later block.
    proc blockAt(n: int): JsonNode =
      for b in d["blocks"]:
        if b["number"].getInt == n: return b
    var kept = newJArray()
    for t in d["transactions"]:
      if t["blockNumber"].getInt == Fork: dropped = t["txHash"].getStr
      else:
        if t["blockNumber"].getInt == Moved:
          t["blockNumber"] = %(MovedTo)
          moved = t["txHash"].getStr
        kept.add t
    doAssert blockAt(MovedTo)["transactions"].len == 0
    blockAt(MovedTo)["transactions"] = blockAt(Moved)["transactions"]
    for n in [Fork, Moved]: blockAt(n)["transactions"] = newJArray()
    d["transactions"] = kept
    d["counts"]["transactions"] = %kept.len
    writeFile(f, pretty(d, 1))
  copyDir(work / "A", work / "R")
  discard ingestSnapshot(IngestConfig(outDir: work / "Rnew", snapshotDir: work / "sR", generation: "gR"))
  for f in walkDirRec(work / "Rnew", relative = true):
    createDir((work / "R" / f).parentDir)
    copyFile(work / "Rnew" / f, work / "R" / f)
  let blocksOfA = blockRefsOf(work / "A", Chain)
  let blocksOfR = blockRefsOf(work / "R", Chain)
  let g = gate(work / "A", work / "R", Chain, "gA")

  test "the fixture replaced exactly the blocks from the fork up":
    for h, hash in blocksOfA: check (blocksOfR[h] != hash) == (h >= Fork)
    check pointer(work / "A", Chain)["finalized"]["height"].getInt < Fork

  test "every changed or new route is in routesAffectedBy":
    if g.missing.len > 0: checkpoint "missing: " & g.missing[0 ..< min(10, g.missing.len)].join(", ")
    check g.missing.len == 0

  test "beside them it holds only the pages of the replaced blocks, which say so":
    var before = initHashSet[string]()
    for h, hash in blocksOfA:
      if h >= Fork: before.incl "/" & Chain & "/block/" & hash.toLowerAscii
    let gone = "/" & Chain & "/tx/" & dropped.toLowerAscii
    check g.phantom.toHashSet == before + [gone, gone & "/debug"].toHashSet
    let r = newDataRoot(work / "R")
    for route in before:
      let (st, body, _) = renderRoute(r, route)
      check st == 200
      check "cdReorganisedAway" in body

  test "the page of a transaction that is gone changed, and one that moved names its new block":
    let a = newDataRoot(work / "A")
    let r = newDataRoot(work / "R")
    let gone = "/" & Chain & "/tx/" & dropped.toLowerAscii
    let (st, body, _) = renderRoute(r, gone)
    proc canonicalRow(html: string): string =
      let i = html.find("<dt>Canonical</dt>")
      if i >= 0: result = html[i ..< html.find("</dd>", i)]
    check st == 200
    check "Yes" in canonicalRow(renderRoute(a, gone).body)
    check "No" in canonicalRow(body) and "Yes" notin canonicalRow(body)
    let at = renderRoute(r, "/" & Chain & "/tx/" & moved.toLowerAscii).body
    check ("/block/" & blocksOfR[MovedTo]) in at
    check ("/block/" & blocksOfA[Moved]) notin at
    # The list page that held both changed too, though its new blocks hold neither.
    check ("/" & Chain & "/txs/from/79874") in g.changed

  test "a head below the published one is refused":
    expect DataPlaneError:
      discard routesAffectedBy(newDataRoot(work / "A"),
        RenderDelta(chain: Chain, prevHead: 79_881, prevFinalized: 79_851, prevGeneration: "gA"))

  test "CONTROL: without the previous generation the replaced blocks below the head are missed":
    let blind = gate(work / "A", work / "R", Chain)
    check blind.missing.len > 0

  test "a previous generation the tree does not hold is refused, not taken for nothing replaced":
    expect DataPlaneError:
      discard routesAffectedBy(newDataRoot(work / "R"),
        RenderDelta(chain: Chain, prevHead: 79_879, prevFinalized: 79_849, prevGeneration: "gone"))

for listed in [true, false]:
  # `listed`: the block names the transaction from the start and only its row is late, which
  # is what the follower does. The other form, a block that names it later, holds as well.
  suite "a transaction whose row is missing for one publish, its block the same (listed: " & $listed & ")":
    # The block lies below the finalized one, so nothing else brings its pages into the pack.
    const Chain = "aztec-mainnet"
    const Late = 79_863
    let dir = work / ("late-" & $listed)
    createDir dir
    var late: string
    writeCut(dir / "sW", 79_882, 10)
    writeCut(dir / "sL", 79_884, 10)
    block:
      let f = dir / "sW" / "snapshot.json"
      var d = parseJson(readFile(f))
      var kept = newJArray()
      for t in d["transactions"]:
        if t["blockNumber"].getInt == Late: late = t["txHash"].getStr
        else: kept.add t
      if not listed:
        for b in d["blocks"]:
          if b["number"].getInt == Late: b["transactions"] = newJArray()
      d["transactions"] = kept
      d["counts"]["transactions"] = %kept.len
      writeFile(f, pretty(d, 1))
    proc over(base, snap, gen, dest: string) =
      copyDir(base, dest)
      let fresh = dest & "-new"
      discard ingestSnapshot(IngestConfig(outDir: fresh, snapshotDir: snap, generation: gen))
      for f in walkDirRec(fresh, relative = true):
        createDir((dest / f).parentDir)
        copyFile(fresh / f, dest / f)
    over(work / "A", dir / "sW", "gW", dir / "W")
    over(dir / "W", dir / "sL", "gL", dir / "L")
    let page = "/" & Chain & "/tx/" & late.toLowerAscii

    test "the fixture: the block is the same one, and it was final before the row came back":
      check late.len > 0
      check blockRefsOf(dir / "W", Chain)[Late] == blockRefsOf(dir / "L", Chain)[Late]
      check pointer(dir / "W", Chain)["finalized"]["height"].getInt >= Late

    test "when it goes, its page is written again":
      let g = gate(work / "A", dir / "W", Chain, "gA")
      if g.missing.len > 0: checkpoint "missing: " & g.missing.join(", ")
      check g.missing.len == 0
      check g.phantom == (if listed: newSeq[string]() else: @[page, page & "/debug"].sorted)
      check (page in g.changed) == listed

    test "when it comes back, its page, its block and its list page are written again":
      let g = gate(dir / "W", dir / "L", Chain, "gW")
      if g.missing.len > 0: checkpoint "missing: " & g.missing.join(", ")
      check g.missing.len == 0 and g.phantom.len == 0
      check page in (if listed: g.changed else: g.added)

    test "CONTROL: without the comparison its page is missed":
      check page in gate(dir / "W", dir / "L", Chain).missing

suite "a row decided again in the same block":
  # Below the finalized block and off the head's list page: nothing else brings its pages.
  const Chain = "aztec-mainnet"
  const At = 79_863
  const Also = 79_870          # a second one, in the same publish
  let dir = work / "retrace"
  createDir dir
  var tx: string
  writeCut(dir / "sR", 79_880, 30)
  block:
    let f = dir / "sR" / "snapshot.json"
    var d = parseJson(readFile(f))
    for t in d["transactions"]:
      if t["blockNumber"].getInt in [At, Also]:
        if t["blockNumber"].getInt == At: tx = t["txHash"].getStr.toLowerAscii
        t["reason"] = %"Decided again: this sentence is new."
        t["refusalReason"] = %"not-attempted"     # what a block's and a list's row show
    writeFile(f, pretty(d, 1))
  copyDir(work / "A", dir / "R")
  discard ingestSnapshot(IngestConfig(outDir: dir / "R-new", snapshotDir: dir / "sR",
    generation: "gR", baseDir: work / "A"))
  for f in walkDirRec(dir / "R-new", relative = true):
    createDir((dir / "R" / f).parentDir)
    copyFile(dir / "R-new" / f, dir / "R" / f)
  proc records(tree, version: string): Table[string, string] =
    for f in walkDirRec(tree / "d" / Chain / "ts" / version, relative = true):
      result[f] = readFile(tree / "d" / Chain / "ts" / version / f)
  proc ownVersions(tree: string): Table[string, string] =      # transaction -> the version its state names
    let root = parseJson(readFile(tree / "d" / Chain / "g" / pointer(tree, Chain)["generation"].getStr / "root.json"))
    for p in root["maps"]["txstate"]:
      for key, st in parseJson(readFile(tree / p.getStr))["states"]:
        if st{"traceVersion"} != nil: result[key] = st["traceVersion"].getStr
  let first = records(work / "A", "1")
  let own = ownVersions(dir / "R")
  let page = "/" & Chain & "/tx/" & tx
  let blockPage = "/" & Chain & "/block/" & blockRefsOf(work / "A", Chain)[At].toLowerAscii
  let listPage = txsFromUrl(Chain, gridTop(At, BlockPageSize))

  test "two changed records get a version of their own each, and the layer stays as it was":
    check tx.len > 0
    check own.len == 2 and tx in own
    check pointer(dir / "R", Chain)["traceSelectionVersion"].getStr == "1"
    check records(dir / "R", "1") == first
    for key, version in own:
      let now = records(dir / "R", version)
      check now.len == 1
      for f, bytes in now:
        check f.splitFile.name == key
        check version == ownVersionOf(bytes) and version.len == 34
        check bytes != first[f] and "this sentence is new" in bytes
    let found = validateTree(dir / "R")
    if found.len > 0: checkpoint found.join("\n")
    check found.len == 0

  test "CONTROL: the validator refuses a record whose version is not the name of its bytes":
    let bad = dir / "bad"
    copyDir(dir / "R", bad)
    for f in walkDirRec(bad / "d" / Chain / "ts" / own[tx]): writeFile(f, readFile(f) & "\n")
    check validateTree(bad).anyIt("not the name of its content" in it)

  test "nothing moves on when no published record changes, also with new transactions":
    discard ingestSnapshot(IngestConfig(outDir: dir / "N", snapshotDir: work / "sB",
      generation: "gN", baseDir: work / "A"))
    check pointer(dir / "N", Chain)["traceSelectionVersion"].getStr == "1"
    discard ingestSnapshot(IngestConfig(outDir: dir / "S", snapshotDir: dir / "sR",
      generation: "gS", baseDir: dir / "R"))
    check pointer(dir / "S", Chain)["traceSelectionVersion"].getStr == "1"
    check not dirExists(dir / "S" / "d" / Chain / "ts")
    let after = dir / "S-served"
    copyDir(dir / "R", after)
    for f in walkDirRec(dir / "S", relative = true):
      createDir((after / f).parentDir)
      copyFile(dir / "S" / f, after / f)
    check ownVersions(after) == own          # the two keep theirs

  test "its pages are written again, and every page that changed is in the pack":
    let g = gate(work / "A", dir / "R", Chain, "gA")
    if g.missing.len > 0: checkpoint "missing: " & g.missing.join(", ")
    check g.missing.len == 0 and g.phantom.len == 0
    for p in [page, blockPage, listPage]:
      checkpoint p
      check p in g.changed

  test "CONTROL: without the previous generation its page, its block's and the list page are missed":
    let missing = gate(work / "A", dir / "R", Chain).missing
    for p in [page, blockPage, listPage]:
      checkpoint p
      check p in missing

  test "a listed transaction that lost its row before another one's record changed":
    # W has no row for it, and keeps its record; the next publish changes another one.
    const Gone = 79_863
    let base = dir / "W"
    copyDir(work / "A", base)
    proc ingestOver(snap, gen: string; edit: proc (d: JsonNode)) =
      var d = parseJson(readFile(work / "sA" / "snapshot.json"))
      edit(d)
      d["counts"]["transactions"] = %d["transactions"].len
      createDir dir / snap
      writeFile(dir / snap / "snapshot.json", pretty(d, 1))
      let fresh = dir / (snap & "-new")
      discard ingestSnapshot(IngestConfig(outDir: fresh, snapshotDir: dir / snap,
        generation: gen, baseDir: base))
      for f in walkDirRec(fresh, relative = true):
        createDir((base / f).parentDir)
        copyFile(fresh / f, base / f)
    var lost: string
    proc drop(d: JsonNode) =
      var kept = newJArray()
      for t in d["transactions"]:
        if t["blockNumber"].getInt == Gone: lost = t["txHash"].getStr.toLowerAscii
        else: kept.add t
      d["transactions"] = kept
    ingestOver("sW", "gW", drop)
    let before = dir / "W-before"
    copyDir(base, before)
    check pointer(before, Chain)["traceSelectionVersion"].getStr == "1"
    ingestOver("sX", "gX", proc (d: JsonNode) =
      drop(d)
      for t in d["transactions"]:
        if t["blockNumber"].getInt == Also: t["reason"] = %"Decided again: this sentence is new.")
    check pointer(base, Chain)["traceSelectionVersion"].getStr == "1" and ownVersions(base).len == 1
    let g = gate(before, base, Chain, "gW")
    if g.missing.len > 0: checkpoint "missing: " & g.missing.join(", ")
    check g.missing.len == 0
    check lost.len > 0 and lost notin ownVersions(base)

  test "a state that names a record which is not there is refused":
    let cut = dir / "cut"
    copyDir(dir / "R", cut)
    for f in walkDirRec(cut / "d" / Chain / "ts" / own[tx]): removeFile f
    expect DataPlaneError:
      discard routesAffectedBy(newDataRoot(cut), RenderDelta(chain: Chain,
        prevHead: 79_879, prevFinalized: 79_849, prevGeneration: "gA"))

suite "a trace that arrives after its transaction was published":
  # Two transactions of one published state, neither with a trace: one was recorded and its
  # container was on its way, the other was never attempted. The next publish has both.
  const Chain = "aztec-testnet-frames"
  const Late = 69_347
  const Again = 69_357
  let dir = work / "arrives"
  # An address page is made for an address that a row names, and no capture of this chain names
  # one. So each of the two names the contract it called.
  const LateAt = "0x2a9a1d0e8f1974267536abefa565e7a7351f92ddbe95ec13c57c79b70664f7c8"
  const AgainAt = "0x28406d385702001e13128d90fcc3251bb55359c8e2238dd8db37e7e6af4e060f"
  let capture = dir / "capture"
  createDir dir
  copyDir(repo / "client" / "fixtures" / "chain" / Chain, capture)
  block:
    var d = parseJson(readFile(capture / "snapshot.json"))
    for t in d["transactions"]:
      let at = t["blockNumber"].getInt
      if at in [Late, Again]:
        t["roles"] = %*[{"role": "initiator", "address": (if at == Late: LateAt else: AgainAt)}]
    writeFile(capture / "snapshot.json", pretty(d, 1))
  copyDir(capture, dir / "s1")
  var late, again: string
  block:
    let f = dir / "s1" / "snapshot.json"
    var d = parseJson(readFile(f))
    for i in 0 ..< d["transactions"].len:
      let t = d["transactions"][i]
      if t["blockNumber"].getInt == Late:
        late = t["txHash"].getStr
        for k in ["container", "containerBytes", "containerSha256", "sourcesSha256", "sourceBundles"]:
          if t.hasKey(k): t.delete k
        t["outcome"] = %"trace-pending"
        t["refusalReason"] = %"trace-pending"
        t["reason"] = %"Its trace is recorded and on its way."
      elif t["blockNumber"].getInt == Again:
        again = t["txHash"].getStr
        let row = %*{"outcome": "not-attempted", "refusalReason": "not-attempted", "replayed": false,
               "reason": "Nobody has replayed it yet."}
        for k in ["txHash", "blockNumber", "txIndexInBlock", "revertCode", "transactionFee", "cost",
                  "executions", "roles", "bodyRetained", "effectVisible", "firstInBlock", "capturedAt", "capturedWindow"]:
          row[k] = t[k]
        d["transactions"].elems[i] = row
    writeFile(f, pretty(d, 1))
  discard ingestSnapshot(IngestConfig(outDir: dir / "one", snapshotDir: dir / "s1", generation: "g1"))
  discard ingestSnapshot(IngestConfig(outDir: dir / "tick", snapshotDir: capture, generation: "g2",
    baseDir: dir / "one"))
  copyDir(dir / "one", dir / "two")
  for f in walkDirRec(dir / "tick", relative = true):
    createDir((dir / "two" / f).parentDir)
    copyFile(dir / "tick" / f, dir / "two" / f)
  # What a full ingest of the finished capture says: the figures and contracts to expect.
  discard ingestSnapshot(IngestConfig(outDir: dir / "whole", snapshotDir: capture, generation: "g"))
  let slug = toSeq(walkDir(dir / "one" / "d"))[0].path.lastPathPart
  proc view(tree, tx: string): TransactionView =
    let r = newDataRoot(tree)
    let info = chainInfo(r, slug)
    let res = transaction(info.store, info.session, tx)
    doAssert res.outcome == roFound, res.reason
    res.view
  proc recordOf(tree, tx: string): JsonNode =
    ## The record its state entry names.
    let root = parseJson(readFile(tree / "d" / slug / "g" / pointer(tree, slug)["generation"].getStr / "root.json"))
    for p in root["maps"]["txstate"]:
      let st = parseJson(readFile(tree / p.getStr))["states"]{tx.toLowerAscii}
      if st == nil: continue
      let v = traceVersionOf(st, "1")
      for f in walkDirRec(tree / "d" / slug / "ts" / v):
        if f.splitFile.name == tx.toLowerAscii: return parseJson(readFile(f))

  test "the fixture: before, neither has a trace; after, both have one, in the same blocks":
    for tx in [late, again]:
      checkpoint tx
      check view(dir / "one", tx).selection.allExecTraces.allIt(it.availability == taAbsent)
      check view(dir / "two", tx).selection.allExecTraces.anyIt(it.availability == taReady)

  test "neither transaction's facts are written again":
    check not dirExists(dir / "tick" / "d" / slug / "tx")

  test "the record of the late one adds nothing, the other's carries its figures and contracts":
    check not addsReplay(recordOf(dir / "two", late))
    let r = recordOf(dir / "two", again)
    check r["replay"]["instructionsExecuted"].getInt == 790
    check r["codeEdges"].len > 0

  test "a reader sees each as if it had been published with its trace":
    for tx in [late, again]:
      checkpoint tx
      let got = view(dir / "two", tx).facts
      let want = view(dir / "whole", tx).facts
      check got.native == want.native and want.native{"replay"} != nil
      check got.codeEdges == want.codeEdges and want.codeEdges.len > 0

  test "the served tree is valid, so each trace is at the address a reader derives":
    let found = validateTree(dir / "two")
    if found.len > 0: checkpoint found.join("\n")
    check found.len == 0

  test "every page that changed is in the pack, those of the addresses they touched among them":
    let g = gate(dir / "one", dir / "two", slug, "g1")
    if g.missing.len > 0: checkpoint "missing: " & g.missing.join(", ")
    if g.phantom.len > 0: checkpoint "phantom: " & g.phantom.join(", ")
    check g.missing.len == 0 and g.phantom.len == 0
    for at in [LateAt, AgainAt]:
      check ("/" & slug & "/address/" & at) in g.changed
    for tx in [late, again]:
      check ("/" & slug & "/tx/" & tx) in g.changed
      check ("/" & slug & "/tx/" & tx & "/debug") in g.changed

  test "a transaction recorded again shows the figures of its new recording, and keeps its facts":
    let snap = dir / "s3"
    copyDir(capture, snap)
    let f = snap / "snapshot.json"
    var d = parseJson(readFile(f))
    for t in d["transactions"]:
      if t["blockNumber"].getInt == Again: t["instructionsExecuted"] = %791
    writeFile(f, pretty(d, 1))
    discard ingestSnapshot(IngestConfig(outDir: dir / "tick3", snapshotDir: snap, generation: "g3",
      baseDir: dir / "whole"))
    check not dirExists(dir / "tick3" / "d" / slug / "tx")
    let served = dir / "three"
    copyDir(dir / "whole", served)
    for f in walkDirRec(dir / "tick3", relative = true):
      createDir((served / f).parentDir)
      copyFile(dir / "tick3" / f, served / f)
    check view(served, again).facts.native["replay"]["instructionsExecuted"].getInt == 791
    check view(dir / "whole", again).facts.native["replay"]["instructionsExecuted"].getInt == 790

  test "the page of a trace on its way says so, and does not call it refused":
    let r = newDataRoot(dir / "one")
    let page = renderRoute(r, "/" & slug & "/tx/" & late).body
    check "Its trace is recorded and on its way." in page
    check "Trace on its way" in page
    check "class=\"refusal-label\"" notin page and "data-refusal=" notin page
    # CONTROL: the other one was not attempted, and is labelled.
    let refused = renderRoute(r, "/" & slug & "/tx/" & again).body
    check "data-refusal=\"not-attempted\"" in refused and "class=\"refusal-label\"" in refused

  # ── the chain replaces the blocks from one of them up ────────────────────
  proc replaceFrom(snap: string, at: int, edit: proc (d: JsonNode) = nil) =
    ## Every block of the capture `snap` from `at` up becomes another block with the same rows.
    let f = snap / "snapshot.json"
    var s = readFile(f)
    for b in parseJson(s)["blocks"]:
      if b["number"].getInt < at: continue
      for k in ["hash", "archiveRoot"]:
        let was = b[k].getStr
        s = s.replace(was, was[0 ..< ^4] & (if was.endsWith("beef"): "f00d" else: "beef"))
    let d = parseJson(s)
    if edit != nil: edit(d)
    writeFile(f, pretty(d, 1))
  proc over(base, tick, to: string) =
    copyDir(base, to)
    for f in walkDirRec(tick, relative = true):
      createDir((to / f).parentDir)
      copyFile(tick / f, to / f)
  proc otherBytes(snap, tx: string) =
    ## The container of `tx` recorded again: as long, and not the same bytes, with one step more.
    let f = snap / "ct" / tx & ".ct"
    var b = readFile(f)
    b[^1] = char(ord(b[^1]) xor 1)
    writeFile(f, b)
    let s = snap / "snapshot.json"
    let d = parseJson(readFile(s))
    for t in d["transactions"]:
      if t["txHash"].getStr == tx: t["instructionsExecuted"] = %(t["instructionsExecuted"].getInt + 1)
    writeFile(s, pretty(d, 1))
  proc conflicts(origin, tick: string): seq[string] =
    ## The trace objects of `tick` the publisher refuses over `origin`, as it does before its
    ## first write.
    var keys: seq[string]
    for f in walkDirRec(tick / "t", relative = true): keys.add "t/" & f.replace('\\', '/')
    storedTraceConflicts(newLocalObjectStore(origin), tick, keys).findings

  test "a transaction that left the chain before its trace came promises no trace any more":
    copyDir(dir / "s1", dir / "s4")
    replaceFrom(dir / "s4", Late, proc (d: JsonNode) =
      for b in d["blocks"]:
        if b["number"].getInt == Late: b["transactions"] = newJArray()
      var kept = newJArray()
      for t in d["transactions"]:
        if t["blockNumber"].getInt != Late: kept.add t
      d["transactions"] = kept
      d["counts"]["transactions"] = %kept.len
      d["counts"]["accountedFor"] = %kept.len)
    discard ingestSnapshot(IngestConfig(outDir: dir / "tick4", snapshotDir: dir / "s4", generation: "g4",
      baseDir: dir / "one"))
    over(dir / "one", dir / "tick4", dir / "four")
    check not view(dir / "four", late).hasState
    let page = renderRoute(newDataRoot(dir / "four"), "/" & slug & "/tx/" & late).body
    check "was replaced, so no trace is shown for it here" in page
    check "on its way" notin page and "class=\"refusal-label\"" notin page
    check "No trace was recorded for this" notin page

  test "one recorded again in another block, with other bytes, keeps its published trace: no run refuses":
    copyDir(capture, dir / "s5")
    replaceFrom(dir / "s5", Again)
    otherBytes(dir / "s5", again)
    let was = view(dir / "two", again)
    let res = ingestSnapshot(IngestConfig(outDir: dir / "tick5", snapshotDir: dir / "s5", generation: "g5",
      baseDir: dir / "two"))
    check res.tracesKept == @[KeptTrace(tx: again, reason: "recorded again in another block, with other bytes")]
    check conflicts(dir / "two", dir / "tick5").len == 0
    over(dir / "two", dir / "tick5", dir / "five")
    let now = view(dir / "five", again)
    check now.facts.order.obBlock != was.facts.order.obBlock
    check now.selection == was.selection
    check now.facts.native == was.facts.native
    let found = validateTree(dir / "five")
    if found.len > 0: checkpoint found.join("\n")
    check found.len == 0
    # And so does the run after it, whose base already has the new blocks.
    let next = ingestSnapshot(IngestConfig(outDir: dir / "tick6", snapshotDir: dir / "s5", generation: "g6",
      baseDir: dir / "five"))
    check next.tracesKept == res.tracesKept
    check conflicts(dir / "five", dir / "tick6").len == 0

  proc tick(base, snap, name: string): IngestResult =
    ## One publish of `snap` over the tree `base`: its output in `tick-name`, the site after it
    ## in `site-name`. The publisher refuses none of it, and what is served is valid.
    result = ingestSnapshot(IngestConfig(outDir: dir / "tick-" & name, snapshotDir: snap,
      generation: "g-" & name, baseDir: base))
    let refused = conflicts(base, dir / "tick-" & name)
    doAssert refused.len == 0, name & ": " & refused.join("\n")
    over(base, dir / "tick-" & name, dir / "site-" & name)
    let found = validateTree(dir / "site-" & name)
    doAssert found.len == 0, name & ": " & found.join("\n")
  proc without(snap, tx: string): string =
    ## The capture `snap` in which the block of `tx` is another one that does not hold it.
    result = snap & "-gone"
    copyDir(snap, result)
    let at = parseJson(readFile(snap / "snapshot.json"))["transactions"].elems.filterIt(
      it["txHash"].getStr == tx)[0]["blockNumber"].getInt
    let blk = parseJson(readFile(snap / "snapshot.json"))["blocks"].elems.filterIt(it["number"].getInt == at)[0]
    doAssert blk["transactions"].len == 1, "the fixture: the block holds this transaction only"
    replaceFrom(result, at, proc (d: JsonNode) =
      for b in d["blocks"]:
        if b["number"].getInt == at: b["transactions"] = newJArray()
      var kept = newJArray()
      for t in d["transactions"]:
        if t["txHash"].getStr != tx: kept.add t
      d["transactions"] = kept
      d["counts"]["transactions"] = %kept.len
      d["counts"]["accountedFor"] = %kept.len)

  test "traced in a second block and back in its first with other bytes: the trace stays":
    copyDir(capture, dir / "second")
    replaceFrom(dir / "second", Again)
    copyDir(capture, dir / "back")
    otherBytes(dir / "back", again)
    check tick(dir / "one", dir / "second", "second").tracesKept.len == 0
    let was = recordOf(dir / "site-second", again)
    check was{"recordedIn"}.getStr.len > 0
    for (base, name) in [("site-second", "back"), ("site-back", "back2")]:
      checkpoint name
      check tick(dir / base, dir / "back", name).tracesKept ==
        @[KeptTrace(tx: again, reason: "recorded again in another block, with other bytes")]
      check recordOf(dir / "site-" & name, again) == was

  test "the same recording in another block: the record names the block it was made in":
    copyDir(capture, dir / "same-bytes")
    replaceFrom(dir / "same-bytes", Again)
    # The published facts name the first block, and the trace came in the second one.
    let res = tick(dir / "site-second", capture, "home")
    check res.tracesKept.len == 0
    check recordOf(dir / "site-home", again){"recordedIn"} == recordOf(dir / "site-second", again){"recordedIn"}
    # And one that was made in the first block says nothing after the move.
    check tick(dir / "two", dir / "same-bytes", "moved").tracesKept.len == 0
    check recordOf(dir / "site-moved", again){"recordedIn"} == nil

  test "the same recording with another file beside it is named as that":
    copyDir(dir / "two", dir / "beside")
    var n = 0
    for f in walkDirRec(dir / "beside" / "t"):
      if f.extractFilename != "manifest.json" or parseJson(readFile(f)){"tx"}.getStr != again: continue
      writeFile(f, readFile(f) & "\n")
      inc n
    check n == 1
    let res = ingestSnapshot(IngestConfig(outDir: dir / "tick-beside", snapshotDir: capture, generation: "g-b",
      baseDir: dir / "beside"))
    check res.tracesKept == @[KeptTrace(tx: again,
      reason: "the same recording, with other files beside it: manifest.json")]

  test "only a record of this recorder, under this source decision, fits a trace":
    let r = %*{"sourceDecision": "d", "trace": {"availability": "ready", "recorder": {"id": "a", "build": "1"}}}
    check fitsTrace(r, "a", "1", "d")
    check not fitsTrace(r, "b", "1", "d")
    check not fitsTrace(r, "a", "2", "d")
    check not fitsTrace(r, "a", "1", "")
    r["trace"]["availability"] = %"absent"
    check not fitsTrace(r, "a", "1", "d")

  test "one that nobody had replayed, that left the chain: no refusal is shown for it":
    discard tick(dir / "one", without(dir / "s1", again), "unplayed")
    check not view(dir / "site-unplayed", again).hasState
    let page = renderRoute(newDataRoot(dir / "site-unplayed"), "/" & slug & "/tx/" & again).body
    check "so no trace is shown for it here" in page and "class=\"refusal-label\"" notin page

  test "one whose trace arrived, that left the chain and came back with other bytes, has its trace":
    let was = recordOf(dir / "two", late)
    copyDir(capture, dir / "returned")
    for i in 1 .. 2: replaceFrom(dir / "returned", Late)     # a third block, not the one without it
    otherBytes(dir / "returned", late)
    discard tick(dir / "two", without(capture, late), "left")
    check not view(dir / "site-left", late).hasState
    let page = renderRoute(newDataRoot(dir / "site-left"), "/" & slug & "/tx/" & late).body
    check "so no trace is shown for it here" in page and "before its trace reached" notin page
    let res = tick(dir / "site-left", dir / "returned", "returned")
    check res.tracesKept.mapIt(it.tx) == @[late]
    check recordOf(dir / "site-returned", late) == was
    check view(dir / "site-returned", late).selection.allExecTraces.anyIt(it.availability == taReady)

  test "other bytes in the same block, which no rule expects: that transaction keeps its trace, the run goes on":
    copyDir(capture, dir / "s7")
    otherBytes(dir / "s7", again)
    let was = recordOf(dir / "two", again)
    check tick(dir / "two", dir / "s7", "same").tracesKept ==
      @[KeptTrace(tx: again, reason: "recorded again in the same block, with other bytes")]
    check recordOf(dir / "site-same", again) == was

  test "CONTROL: a publish that has no record to keep is still the publisher's to refuse":
    discard ingestSnapshot(IngestConfig(outDir: dir / "tick7", snapshotDir: dir / "s7", generation: "g7"))
    let refused = conflicts(dir / "two", dir / "tick7")
    check refused.len > 0 and refused.anyIt("trace.ct" in it)
    # The base holds the trace, and its record says another source decision: nothing is kept.
    copyDir(dir / "two", dir / "misfit")
    for f in walkDirRec(dir / "misfit" / "d" / slug / "ts"):
      if f.splitFile.name != again.toLowerAscii: continue
      let r = parseJson(readFile(f))
      r["sourceDecision"] = %"another decision"
      writeFile(f, pretty(r) & "\n")
    let res = ingestSnapshot(IngestConfig(outDir: dir / "tick8", snapshotDir: dir / "s7", generation: "g8",
      baseDir: dir / "misfit"))
    check res.tracesKept.len == 0
    check conflicts(dir / "misfit", dir / "tick8").len > 0

  test "a late trace on a chain not ordered by height: the block that lists the transaction is found":
    let tree = dir / "noheight"
    copyDir(dir / "two", tree)
    let facts = view(tree, late).facts
    for p in parseJson(readFile(tree / "d" / slug / "g" / "g2" / "root.json"))["maps"]["txstate"]:
      let d = parseJson(readFile(tree / p.getStr))
      if d["states"]{late.toLowerAscii} == nil: continue
      d["states"][late.toLowerAscii]["inclusion"].delete "height"
      writeFile(tree / p.getStr, pretty(d) & "\n")
    for f in walkDirRec(tree / "d" / slug / "tx"):
      if f.splitFile.name != late.toLowerAscii: continue
      let d = parseJson(readFile(f))
      d["order"] = %*{"kind": "globalVersion", "version": "7"}
      writeFile(f, pretty(d) & "\n")
    let p = pointer(dir / "one", slug)
    let routes = routesAffectedBy(newDataRoot(tree), RenderDelta(chain: slug,
      prevHead: p["head"]["height"].getInt, prevFinalized: p["finalized"]["height"].getInt,
      prevGeneration: "g1"))
    check ("/" & slug & "/block/" & facts.order.obBlock) in routes

  test "a generation whose root cannot be read is an error, not one without records of their own":
    check ownTraceVersions(fileReader([dir / "two"]), slug).versionOf.len > 0
    copyDir(dir / "two", dir / "noroot")
    removeFile(dir / "noroot" / "d" / slug / "g" / "g2" / "root.json")
    check "the root of the generation g2 cannot be read" in ownTraceVersions(fileReader([dir / "noroot"]), slug).error

suite "the first publish after every trace address moved":
  # The published state is one of artifactSchemaVersion 1: its traces lie at the version 1
  # addresses and its root states no version. One tick over it, with two new blocks.
  const Chain = "aztec-testnet-frames"
  const Cut = 69_360
  let dir = work / "moved"
  let capture = repo / "client" / "fixtures" / "chain" / Chain
  copyDir(capture, dir / "sOld")
  block:
    let f = dir / "sOld" / "snapshot.json"
    var d = parseJson(readFile(f))
    for (list, at) in {"blocks": "number", "transactions": "blockNumber"}:
      var kept = newJArray()
      for x in d[list]:
        if x[at].getInt < Cut: kept.add x
      d[list] = kept
      d["counts"][list] = %kept.len
    d["counts"]["accountedFor"] = d["counts"]["transactions"]
    d["window"]["tip"] = %(Cut - 1)
    d["window"]["replayableTo"] = %(Cut - 1)
    writeFile(f, pretty(d, 1))
  discard ingestSnapshot(IngestConfig(outDir: dir / "old", snapshotDir: dir / "sOld", generation: "gOld"))
  let slug = toSeq(walkDir(dir / "old" / "d"))[0].path.lastPathPart
  let pin = parseJson(readFile(dir / "old" / "registry" / "chains.v1.json"))["chains"][slug]
  proc manifests(tree: string): Table[string, JsonNode] =     # directory -> manifest
    for f in walkDirRec(tree / "t", relative = true):
      if f.lastPathPart == "manifest.json":
        result["t" / f.parentDir] = parseJson(readFile(tree / "t" / f))
  var oldDirOf: Table[string, string]                          # transaction -> its version 1 directory
  for at, m in manifests(dir / "old"):
    let v1 = deriveTraceArtifactIdV1(m["executionInputId"].getStr, m["recorder"]["id"].getStr,
      m["recorder"]["build"].getStr, m["profile"]["hash"].getStr, pin["traceSchema"].getStr)
    let sh = traceShards(v1)
    let to = "t" / sh.a / sh.b / v1
    createDir((dir / "old" / to).parentDir)
    moveDir(dir / "old" / at, dir / "old" / to)
    m["traceArtifactId"] = %v1
    writeFile(dir / "old" / to / "manifest.json", m.pretty & "\n")
    oldDirOf[m["tx"].getStr] = to
  let oldRoot = dir / "old" / "d" / slug / "g" / "gOld" / "root.json"
  block:
    let root = parseJson(readFile(oldRoot))
    root.delete "artifactSchemaVersion"
    writeFile(oldRoot, root.pretty & "\n")
  discard ingestSnapshot(IngestConfig(outDir: dir / "tick", snapshotDir: capture,
    generation: "gNew", baseDir: dir / "old"))
  copyDir(dir / "old", dir / "new")
  for f in walkDirRec(dir / "tick", relative = true):
    createDir((dir / "new" / f).parentDir)
    copyFile(dir / "tick" / f, dir / "new" / f)
  let g = gate(dir / "old", dir / "new", slug, "gOld")
  let pack = toHashSet(routesAffectedBy(newDataRoot(dir / "new"), RenderDelta(chain: slug,
    prevHead: Cut - 1, prevFinalized: 69_335, prevGeneration: "gOld")))
  proc debugPage(tx: string): string = "/" & slug & "/tx/" & tx.toLowerAscii & "/debug"

  test "the fixture: old traces at version 1 addresses only, and the new root states version 3":
    check oldDirOf.len >= 4
    check parseJson(readFile(dir / "new" / "d" / slug / "g" / "gNew" / "root.json"))[
      "artifactSchemaVersion"].getInt == 3
    let routes = staticRoutes(newDataRoot(dir / "old"))
    for tx in oldDirOf.keys: check debugPage(tx) in routes

  test "the tick writes every old trace again, with the same container":
    var newDirOf: Table[string, string]
    for at, m in manifests(dir / "tick"): newDirOf[m["tx"].getStr] = at
    for tx, was in oldDirOf:
      checkpoint tx
      check tx in newDirOf
      check newDirOf.getOrDefault(tx) != was
      check readFile(dir / "tick" / newDirOf.getOrDefault(tx) / "trace.ct") ==
        readFile(dir / "old" / was / "trace.ct")
      check fileExists(dir / "new" / was / "trace.ct")       # a saved link still answers

  test "every old transaction's debug page is in the pack and names the file at the new address":
    let r = newDataRoot(dir / "new")
    for tx, was in oldDirOf:
      let page = debugPage(tx)
      checkpoint page
      check page in pack
      let body = renderRoute(r, page).body
      let i = body.find("data-trace=\"/")
      check i >= 0
      let named = body[i + 13 ..< body.find('"', i + 13)]
      check fileExists(dir / "new" / named)
      check was notin body

  test "every page that changed is in the pack, and the pack is every page of the chain":
    if g.missing.len > 0: checkpoint "missing: " & g.missing.join(", ")
    check g.missing.len == 0 and g.phantom.len == 0 and g.removed.len == 0
    for route in staticRoutes(newDataRoot(dir / "new")):
      if route.startsWith("/" & slug & "/"):
        checkpoint route
        check route in pack

  test "CONTROL: when the previous root states the same version, an old page is not rendered again":
    let same = dir / "same"
    copyDir(dir / "new", same)
    let f = same / "d" / slug / "g" / "gOld" / "root.json"
    let root = parseJson(readFile(f))
    root["artifactSchemaVersion"] = %3
    writeFile(f, root.pretty & "\n")
    let missing = gate(dir / "old", same, slug, "gOld").missing
    var old = 0
    for tx in oldDirOf.keys:
      if debugPage(tx) in missing: inc old
    check old > 0

# ── fixture 2: the demo chain, generation 1 → 2 ─────────────────────────────

let trace = repo / "fixtures" / "trace" / "noir_space_ship"
suite "the dependency set is proven where block pages state their position":
  discard generate(DemoConfig(outDir: work / "D1", seed: "pack",
    traceFixturePath: trace / "zk_shields.ct", traceSourcesDir: trace / "sources"))
  discard generate(DemoConfig(outDir: work / "D2", seed: "pack",
    traceFixturePath: trace / "zk_shields.ct", traceSourcesDir: trace / "sources",
    generation: "2", extraBlocks: @[103]))
  let g = gate(work / "D1", work / "D2", "demo")

  test "something changed":
    check g.changed.len + g.added.len > 0

  test "every changed or new route is in routesAffectedBy":
    if g.missing.len > 0: checkpoint "missing: " & g.missing.join(", ")
    check g.missing.len == 0

  test "every route in routesAffectedBy exists, and none disappeared":
    if g.phantom.len > 0: checkpoint "phantom: " & g.phantom.join(", ")
    if g.removed.len > 0: checkpoint "removed: " & g.removed.join(", ")
    check g.phantom.len == 0 and g.removed.len == 0

  test "one publish that adds two segments to an address leaves no segment without a page":
    # Blocks 103 and 104 at once, both paid by the same address, whose newest segment
    # was 102. Until now that page was the address itself, so 102 needs its own as well.
    discard generate(DemoConfig(outDir: work / "D3", seed: "pack",
      traceFixturePath: trace / "zk_shields.ct", traceSourcesDir: trace / "sources",
      generation: "3", extraBlocks: @[103, 104]))
    let two = gate(work / "D1", work / "D3", "demo")
    check two.added.countIt(it.endsWith("/seg/103-103")) == 1
    if two.missing.len > 0: checkpoint "missing: " & two.missing.join(", ")
    check two.missing.len == 0
    check two.phantom.len == 0 and two.removed.len == 0
    let base = two.added.filterIt(it.endsWith("/seg/103-103"))[0].rsplit('/', maxsplit = 1)[0]
    proc segmentsAt(tree: string, prevHead: int): HashSet[string] =
      for route in routesAffectedBy(newDataRoot(tree),
          RenderDelta(chain: "demo", prevHead: prevHead, prevFinalized: prevHead)):
        if route.startsWith(base & "/"): result.incl route[base.len + 1 .. ^1]
    # The previous head may have been replaced, so its own segment does not end the walk.
    check segmentsAt(work / "D3", 102) == ["103-103", "102-102", "100-100"].toHashSet
    # It does end: an older segment has its page.
    check segmentsAt(work / "D3", 103) == ["103-103", "102-102"].toHashSet

    # History below the window that arrives later: its page, and the one that links to it.
    let tree = work / "D3-history"
    copyDir(work / "D3", tree)
    let address = base.split('/')[3]
    var index = ""
    for f in walkDirRec(tree / "d" / "demo" / "g" / "3" / "addr"):
      if f.endsWith(address & ".json"): index = f
    let j = parseJson(readFile(index))
    let older = j["segments"][0].getStr.rsplit('/', maxsplit = 1)[0] & "/1-2.json"
    writeFile(tree / older, $(%*{"chain": "demo", "address": address, "fromBlock": 1,
      "toBlock": 2, "transactions": [], "untraced": [], "complete": true, "limit": 1}))
    j["segments"].add %older
    writeFile(index, $j)
    check segmentsAt(tree, 103) == ["103-103", "102-102", "100-100", "1-2"].toHashSet
    check renderRoute(newDataRoot(tree), base & "/1-2").status == 200

  test "only the addresses the NEW transactions touch have pages that changed":
    # The demo rewrites every address index under the new generation, so the
    # pack's address rule over-approximates here; this asks the stronger thing
    # directly — an untouched address's pages are byte-identical.
    # Touched = every address-shaped identifier in the new transactions' published
    # facts (roles, edges, logs): over-generous, so a stray below is a real one.
    var touched = initHashSet[string]()
    for route in g.added:
      if "/tx/" notin route or route.endsWith("/debug"): continue
      let tx = route.split('/')[3]
      for p in walkDirRec(work / "D2" / "d" / "demo" / "tx"):
        if p.endsWith(tx & ".json"):
          let raw = readFile(p)
          var k = raw.find("0x")
          while k >= 0:
            var e = k + 2
            while e < raw.len and raw[e] in HexDigits: inc e
            if e - k == 42: touched.incl raw[k ..< e].toLowerAscii
            k = raw.find("0x", e)
    checkpoint "touched: " & $touched
    var stray: seq[string]
    for route in g.changed:
      if "/address/" in route and route.split('/')[3] notin touched: stray.add route
    if stray.len > 0: checkpoint "untouched address pages changed: " & stray.join(", ")
    check stray.len == 0

  test "a block page states its height, never the head's":
    let r = newDataRoot(work / "D2")
    var sawPosition = false
    for route in staticRoutes(r):
      if "/block/" notin route: continue
      let body = renderRoute(r, route).body
      check " of " & $chainInfo(r, "demo").headHeight & "." notin body
      let i = body.find("class=\"pagerwhere\">")
      let where = (if i < 0: "" else: body[i ..< min(body.len, i + 120)])
      if "\">Height " in where and "oldest" notin where: sawPosition = true
    check sawPosition

# ── the aligned-cursor rules ────────────────────────────────────────────────

suite "aligned cursors: sealed pages on the block grid, empty cells skipped":
  let r = newDataRoot(work / "B")
  let info = chainInfo(r, "aztec-mainnet")

  test "every block-list cursor sits on the grid, and page 1 ends at its cell":
    var p = blocksFrom(r, info, -1)
    check p.rows[^1].height mod BlockPageSize == 0 or not p.hasMore
    while p.hasMore:
      check p.nextFrom mod BlockPageSize == BlockPageSize - 1
      p = blocksFrom(r, info, p.nextFrom)

  test "a transaction page holds every transaction of its cell, and only those":
    var p = txsFrom(r, info, -1)
    var pages = 0
    while p.hasMore:
      check p.nextFrom mod TxPageSize == TxPageSize - 1
      p = txsFrom(r, info, p.nextFrom)
      inc pages
      check p.rows.len > 0                       # an empty cell is never linked
      check p.fromHeight div TxPageSize == p.toHeight div TxPageSize
    check pages >= 1

  test "the bound: a page is at most a cell of blocks' transactions":
    var p = txsFrom(r, info, -1)
    var maxPerBlock = 0
    for h in blockHashes(r, info):
      maxPerBlock = max(maxPerBlock, readBlockDetail(r, info, h).transactions.len)
    while true:
      check p.rows.len <= TxPageSize * maxPerBlock
      if not p.hasMore: break
      p = txsFrom(r, info, p.nextFrom)

# ── S2 and the pack CLI, end to end ─────────────────────────────────────────

suite "the pack CLI: S2 delta shards make a tick's hashes findable before a release":
  let exe = work / "static_export"
  let (buildOut, code) = execCmdEx("nim c --mm:orc -d:isServer -d:release --hints:off " &
    "--warnings:off -o:" & exe & " " & (repo / "client" / "src" / "static_export.nim"))
  if code != 0: checkpoint buildOut
  let p = pointer(work / "A", "aztec-mainnet")
  writeFile(work / "m.json", $(%*{"chain": "aztec-mainnet",
    "prevHead": p["head"]["height"], "prevFinalized": p["finalized"]["height"]}))
  writeFile(work / "meta.json", $(%*{"indexVersion": "1", "prefixLen": 4,
    "shardCount": 1, "entryCount": 0, "shards": ["0000"]}))
  proc pack(dest: string): int =
    let (o2, c2) = execCmdEx(exe & " --routes-affected-by " & work / "m.json" &
      " --data " & work / "B" & " --out " & dest & " --hash-meta " & work / "meta.json",
      workingDir = repo / "client")
    if c2 != 0: checkpoint o2
    c2
  let packDir = work / "pack"
  proc packOut(dest: string): tuple[output: string, exitCode: int] =
    execCmdEx(exe & " --routes-affected-by " & work / "m.json" &
      " --data " & work / "B" & " --out " & dest & " --hash-meta " & work / "meta.json",
      workingDir = repo / "client")

  test "a pack into a non-empty --out is refused by name, and that directory is left as it was":
    let busy = work / "pack-busy"
    createDir(busy)
    writeFile(busy / "keep.txt", "kept")
    let (o, c) = packOut(busy)
    check c == 2
    check ("static-export: REFUSED --out " & busy) in o
    check readFile(busy / "keep.txt") == "kept"
    check not dirExists(busy / "_pack")

  test "a pack whose head is below the published one exits 3, says so, and writes nothing":
    let kept = readFile(work / "m.json")
    var lower = parseJson(kept)
    lower["prevHead"] = %99_999_999
    lower["prevGeneration"] = %"gA"
    writeFile(work / "m.json", $lower)
    let dest = work / "pack-lower"
    let (o, c) = packOut(dest)
    writeFile(work / "m.json", kept)
    check c == 3
    check "static-export: REFUSED pack: the new head" in o
    check not dirExists(dest)

  test "a STOPPED pack (a refusal mid-pack) leaves <out> untouched, and its partial as designed":
    # A refusal mid-pack, without a test hook: a copy of the data whose trace selection
    # overlays do not parse. The page renderer never reads them, so every page renders;
    # the island does, so the first transaction page is refused and the pack exits 3.
    let broken = work / "B-broken"
    copyDir(work / "B", broken)
    var corrupted = 0
    for f in walkDirRec(broken / "d"):
      if "/ts/" in f.replace('\\', '/') and f.endsWith(".json"):
        writeFile(f, "{")
        inc corrupted
    check corrupted >= 1                                   # anti-vacuity
    proc packFrom(data, dest: string): tuple[output: string, exitCode: int] =
      execCmdEx(exe & " --routes-affected-by " & work / "m.json" & " --data " & data &
        " --out " & dest & " --hash-meta " & work / "meta.json", workingDir = repo / "client")
    # <out> absent before: absent after.
    let absent = work / "pack-stopped"
    let (o1, c1) = packFrom(broken, absent)
    check c1 == 3
    check o1.contains("static-export: REFUSED page /")
    check not dirExists(absent)
    check dirExists(absent & ".partial")                   # left beside it, never in it
    # <out> an empty directory before: still empty after.
    let empty = work / "pack-stopped-empty"
    createDir(empty)
    check packFrom(broken, empty).exitCode == 3
    var entries = 0
    for _ in walkDir(empty): inc entries
    check entries == 0
    # The next pack into the same <out> removes the partial and completes.
    check packFrom(work / "B", absent).exitCode == 0
    check not dirExists(absent & ".partial")
    check fileExists(absent / "_pack" / "pages.txt")

  test "a completed pack leaves no partial directory, and a stale one is removed first":
    let dest = work / "pack-fresh"
    createDir(dest & ".partial")
    writeFile(dest & ".partial" / "stale.html", "stale")
    check packOut(dest).exitCode == 0
    check not dirExists(dest & ".partial")
    check not fileExists(dest / "stale.html")
    check fileExists(dest / "_pack" / "pages.txt")

  test "the pack runs and declares what it wrote":
    check code == 0
    check pack(packDir) == 0
    let declared = readFile(packDir / "_pack" / "declared-globals.txt")
    check "idx/hash/meta.json" in declared and "sitemap.xml" in declared
    # S4: the pack writes and declares the site part, so the merged index never names a
    # part that no pack wrote.
    check fileExists(packDir / "sitemap" / "site.xml")
    check "sitemap/site.xml" in declared.splitLines

  test "every entry page of the pack carries its island, transaction and block pages among them":
    var kinds = initHashSet[string]()
    var without: seq[string]
    for f in walkDirRec(packDir):
      let p = relativePath(f, packDir).replace('\\', '/').split('/')
      if p[^1] != "index.html" or p.len notin 4 .. 5 or p[1] notin ["tx", "block", "address"]: continue
      if p.len == 5 and not (p[1] == "tx" and p[3] == "debug"): continue
      kinds.incl p[1]
      if not extractInlineData(readFile(f)).found: without.add p.join("/")
    check "tx" in kinds and "block" in kinds
    check without.len == 0
    if without.len > 0: checkpoint(without[0 ..< min(5, without.len)].join(", "))

  test "the descriptor gains ONE delta, and every new transaction is in its shards":
    let meta = parseJson(readFile(packDir / "idx" / "hash" / "meta.json"))
    check meta["deltas"].len == 1
    let dir = meta["deltas"][0]["dir"].getStr
    check dir.len == 34 and dir.startsWith("d-")
    check meta["deltas"][0]["chain"].getStr == "aztec-mainnet"
    var inDelta = initHashSet[string]()
    for sh in meta["deltas"][0]["shards"]:
      let d = decodeHashShard(readFile(packDir / "idx" / "hash" / "1" / dir /
                                       sh.getStr & ".bin"))
      check d.err.len == 0
      for e in d.entries: inDelta.incl e.identifier.toLowerAscii
    var newTxs = 0
    for route in renderAll(work / "B").keys:
      if "/tx/" in route and not route.endsWith("/debug") and
         route notin renderAll(work / "A"):
        inc newTxs
        check route.split('/')[3].toLowerAscii in inDelta
    check newTxs > 0

  test "a re-run of the same tick replaces its own delta rather than stacking it":
    writeFile(work / "meta.json", readFile(packDir / "idx" / "hash" / "meta.json"))
    check pack(work / "pack-again") == 0
    let meta = parseJson(readFile(work / "pack-again" / "idx" / "hash" / "meta.json"))
    check meta["deltas"].len == 1

  test "a pack takes in the layer that an earlier pack of its chain left in the data tree":
    let before = parseJson(readFile(packDir / "idx" / "hash" / "meta.json"))
    let hash = "0x" & "5a".repeat(31) & "00"
    let own = work / "layer-of-an-earlier-pack"
    var stored = before
    discard addIndexLayer(own, own, "aztec-mainnet", stored,
      @[HashEntry(encoding: "hex", identifier: hash, chain: "aztec-mainnet", kind: hkTx)])
    copyDir(own / "idx" / "hash" / "1", work / "B" / "idx" / "hash" / "1")
    writeFile(work / "meta.json", pretty(%*{"indexVersion": "1", "prefixLen": before["prefixLen"],
      "shardCount": 1, "entryCount": 0, "shards": ["0000"], "deltas": [stored["deltas"][^1]]}))
    check pack(work / "pack-folds") == 0
    removeDir(work / "B" / "idx")
    let meta = parseJson(readFile(work / "pack-folds" / "idx" / "hash" / "meta.json"))
    check meta["deltas"].len == 1
    check meta["deltas"][0]["entryCount"].getInt == before["deltas"][0]["entryCount"].getInt + 1


suite "a pack carries the hydration bundle its pages name":
  # A second compilation of the CLI, with the define a deployed exporter has. The one
  # above has none, and is the control for the build that hydrates nothing.
  let exe = work / "static_export_hydrated"
  let (buildOut, code) = execCmdEx("nim c --mm:orc -d:isServer -d:release --hints:off " &
    "--warnings:off -d:hydrationBundle=/assets/hydrate.js --nimcache:" & work / "nc-hydrated" &
    " -o:" & exe & " " & (repo / "client" / "src" / "static_export.nim"))
  if code != 0: checkpoint buildOut
  let bundle = work / "bundle.js"
  const Bytes = "console.log(\"a bundle for this suite\");\n"
  writeFile(bundle, Bytes)
  # The bundle is always named here: a working tree may or may not have built its own.
  proc packWith(dest, options: string): tuple[output: string, exitCode: int] =
    execCmdEx(exe & " --routes-affected-by " & work / "m.json" & " --data " & work / "B" &
      " --out " & dest & " --hash-meta " & work / "meta.json" & options,
      workingDir = repo / "client")
  proc declaredIn(pack: string): seq[string] =
    readFile(pack / "_pack" / "declared-globals.txt").splitLines
  let first = work / "pack-hydrated"

  test "every page that hydrates names a script in the pack, which is its own hash, and it is declared":
    check code == 0
    let (o, c) = packWith(first, " --hydration-bundle " & bundle)
    if c != 0: checkpoint o
    check c == 0
    check debuggerPages(first).len > 0                        # anti-vacuity
    let problems = hydrationProblems(first)
    checkpoint problems.join("; ")
    check problems.len == 0
    check bundleFiles(first) == @[bundleNameOf(Bytes)]
    check readFile(first / "_a" / bundleNameOf(Bytes)) == Bytes
    check ("_a/" & bundleNameOf(Bytes)) in declaredIn(first)
    # The old fixed address is not written: a page published earlier still names it.
    check not fileExists(first / "assets" / "hydrate.js")

  test "CONTROL: a script whose bytes changed after it was named, or that is missing, is a problem":
    let broken = work / "pack-hydrated-broken"
    copyDir(first, broken)
    let page = pagesNamingABundle(broken)[0]
    check bundleProblem(broken, page) == ""
    let file = broken / "_a" / bundleNameOf(Bytes)
    writeFile(file, Bytes & " ")
    check "holds the bytes of" in bundleProblem(broken, page)
    removeFile(file)
    check "not in the output" in bundleProblem(broken, page)

  test "CONTROL: a debugger page that lost its script, or kept the old address, is a problem":
    let page = debuggerPages(first)[0]
    let html = readFile(first / page)
    # Only the attribute: the renderer writes a key of its own before it in the tag.
    let src = " src=\"/_a/" & bundleNameOf(Bytes) & "\""
    check html.count(src) == 1
    for (name, instead, reason) in [
        ("pack-hydrated-lost", " data-lost=\"\"", "names 0 hydration bundles"),
        ("pack-hydrated-old", " src=\"/assets/hydrate.js\"", "names the old fixed address")]:
      let broken = work / name
      copyDir(first, broken)
      check hydrationProblems(broken).len == 0
      writeFile(broken / page, html.replace(src, instead))
      let problems = hydrationProblems(broken)
      check problems.len > 0
      check reason in problems.join("; ")
      for p in problems: check p.startsWith(page)

  test "one changed byte of the bundle changes the name; the same bytes keep it":
    let other = work / "bundle-other.js"
    writeFile(other, Bytes.replace("this", "thIs"))
    check readFile(other).len == Bytes.len
    let second = work / "pack-hydrated-other"
    check packWith(second, " --hydration-bundle " & other).exitCode == 0
    check bundleFiles(second).len == 1
    check bundleFiles(second) != bundleFiles(first)
    check hydrationProblems(second).len == 0
    let copy = work / "bundle-copy.js"
    writeFile(copy, Bytes)
    let third = work / "pack-hydrated-same"
    check packWith(third, " --hydration-bundle " & copy).exitCode == 0
    check bundleFiles(third) == bundleFiles(first)

  # A stand-in engine: what is asked is where it is published and what the pages name.
  proc engineAt(dir: string; glue: string): string =
    createDir(dir / "pkg")
    writeFile(dir / "worker.js", "import \"./pkg/db_backend.js\";\n")
    writeFile(dir / "pkg" / "db_backend.js", glue)
    writeFile(dir / "pkg" / "db_backend_bg.wasm", "\0asm")
    dir
  proc engineDirs(pack: string): seq[string] =
    for kind, d in walkDir(pack / "_a", relative = true):
      if kind == pcDir: result.add d
  proc enginesNamed(pack: string): seq[string] =
    ## The value of every page's `data-replay-engine`, once each.
    const open = "data-replay-engine=\""
    for page in debuggerPages(pack):
      let html = readFile(pack / page)
      let at = html.find(open)
      if at < 0: continue
      let url = html[at + open.len ..< html.find('"', at + open.len)]
      if url notin result: result.add url
  let withBundle = " --hydration-bundle " & bundle & " --replay-engine "

  test "a pack given an engine publishes it under its own hash, names that on every page and declares it":
    let pack = work / "pack-engine"
    let engine = engineAt(work / "engine-1", "glue one")
    let (o, c) = packWith(pack, withBundle & engine)
    if c != 0: checkpoint o
    check c == 0
    let dirs = engineDirs(pack)
    check dirs.len == 1
    check enginesNamed(pack) == @["/_a/" & dirs[0] & "/"]
    for f in ["worker.js", "pkg/db_backend.js", "pkg/db_backend_bg.wasm"]:
      check readFile(pack / "_a" / dirs[0] / f) == readFile(engine / f)
      check ("_a/" & dirs[0] & "/" & f) in declaredIn(pack)
    check not dirExists(pack / "replay-engine")
    check hydrationProblems(pack).len == 0

    # One changed file is another engine, at another address; the same bytes are not.
    let other = work / "pack-engine-other"
    check packWith(other, withBundle & engineAt(work / "engine-2", "glue two")).exitCode == 0
    check engineDirs(other).len == 1
    check engineDirs(other) != dirs
    let same = work / "pack-engine-same"
    check packWith(same, withBundle & engineAt(work / "engine-3", "glue one")).exitCode == 0
    check engineDirs(same) == dirs

  test "CONTROL: a pack given no engine names the address a deployment fills, and writes none":
    check enginesNamed(first) == @["/replay-engine/"]
    check engineDirs(first).len == 0

  test "an engine that is not whole is refused by the file's name, and no pack is left":
    let engine = engineAt(work / "engine-broken", "glue")
    writeFile(engine / "pkg" / "db_backend_bg.wasm", "")
    var said: seq[(string, string)] = @[(withBundle & engine, "db_backend_bg.wasm is empty")]
    said.add (withBundle & work / "no-such-engine", "worker.js is not there")
    said.add (" --hydration-bundle " & bundle & " --replay-engine", "--replay-engine needs a directory")
    for (options, reason) in said:
      let dest = work / "pack-engine-refused"
      let (o, c) = packWith(dest, options)
      check c == 2
      check reason in o
      check not dirExists(dest)

  test "a hydrating pack without its bundle is refused by name, and nothing is written":
    writeFile(work / "empty.js", "")
    for (options, reason) in [
        (" --hydration-bundle " & work / "no-such.js", "hydration bundle not found: "),
        (" --hydration-bundle " & work / "empty.js", "hydration bundle is empty: "),
        (" --hydration-bundle", "--hydration-bundle needs a file")]:
      let dest = work / "pack-refused"
      let (o, c) = packWith(dest, options)
      checkpoint o
      check c == 2
      check reason in o
      check not dirExists(dest)
      check not dirExists(dest & ".partial")

  test "a build that does not hydrate refuses a bundle it would ignore":
    let dest = work / "pack-plain-with-bundle"
    let (o, c) = execCmdEx(work / "static_export" & " --routes-affected-by " & work / "m.json" & " --data " &
      work / "B" & " --out " & dest & " --hash-meta " & work / "meta.json" &
      " --hydration-bundle " & bundle, workingDir = repo / "client")
    check c == 2
    check "was compiled without -d:hydrationBundle" in o
    check not dirExists(dest)

  test "CONTROL: a build that does not hydrate needs no bundle, names none and writes none":
    # The pack the suite above rendered, with the CLI compiled without the define.
    let plain = work / "pack"
    check fileExists(plain / "_pack" / "pages.txt")
    check pagesNamingABundle(plain).len == 0
    check bundleFiles(plain).len == 0

suite "the opening rebuilds one chain's hash index over the stored one (site-publish.md §5)":
  # The pack suite above compiled the CLI into `work`; this reuses it.
  let exe = work / "static_export"
  let store = work / "hstore"
  let chain = "aztec-mainnet"
  let full = RenderDelta(chain: chain, prevHead: -1, prevFinalized: -1)
  let rootA = newDataRoot(work / "A")
  let rootB = newDataRoot(work / "B")
  let aEntries = hashEntries(rootA, routesAffectedBy(rootA, full))
  let bEntries = hashEntries(rootB, routesAffectedBy(rootB, full))
  proc hx(c: string): string = "0x" & c.repeat(32)
  let other = @[HashEntry(encoding: "hex", identifier: hx("ab"), chain: "zz-other", kind: hkTx),
                HashEntry(encoding: "hex", identifier: hx("ba"), chain: "zz-other", kind: hkBlock)]
  let stale = HashEntry(encoding: "hex", identifier: hx("cd"), chain: chain, kind: hkBlock)
  let inDelta = HashEntry(encoding: "hex", identifier: hx("ef"), chain: "zz-other", kind: hkTx)
  # THE STORED INDEX: the old generation of `chain` plus a retired hash of it, another
  # chain, and one delta layer a continuous publish added on top.
  writeGlobalHashIndex(store, aEntries & other & @[stale])
  var meta = parseJson(readFile(store / "idx" / "hash" / "meta.json"))
  let pl = meta["prefixLen"].getInt
  let dp = hashPrefix("hex", inDelta.identifier, pl)
  createDir(store / "idx" / "hash" / "1" / "d-gX")
  writeFile(store / "idx" / "hash" / "1" / "d-gX" / dp & ".bin", encodeHashShard(@[inDelta], pl))
  meta["deltas"] = %*[{"dir": "d-gX", "entryCount": 1, "shards": [dp]}]
  writeFile(store / "idx" / "hash" / "meta.json", pretty(meta))
  # WHAT A RELEASE WOULD WRITE for the same content: the other chain (base + delta
  # folded) and the new generation of `chain`, through the release's own writer.
  writeGlobalHashIndex(work / "expected", other & @[inDelta] & bEntries)
  proc rebuild(storeDir, dest, c: string): int =
    let (o, code) = execCmdEx(exe & " --rebuild-hash-index " & c & " --data " & work / "B" &
      " --hash-store " & storeDir & " --out " & dest, workingDir = repo / "client")
    if code != 0: checkpoint o
    code
  proc files(dir: string): seq[string] =
    for f in walkDirRec(dir / "idx" / "hash"): result.add relativePath(f, dir)
    result.sort()

  test "CONTROL: the stored index holds the stale hash, the delta and the other chain":
    let st = readStoredIndex(store)
    check st.entries.anyIt(it.identifier == stale.identifier)
    check st.entries.anyIt(it.identifier == inDelta.identifier)
    check st.entries.anyIt(it.chain == "zz-other")

  test "the rebuild writes exactly what a release over the same content writes":
    check rebuild(store, work / "rebuilt", chain) == 0
    check files(work / "rebuilt") == files(work / "expected")
    for f in files(work / "expected"):
      check readFile(work / "rebuilt" / f) == readFile(work / "expected" / f)

  test "the retired hash is gone, the other chain and its delta entry are kept":
    let st = readStoredIndex(work / "rebuilt")
    check not st.entries.anyIt(it.identifier == stale.identifier)
    check st.entries.anyIt(it.identifier == inDelta.identifier)
    check st.entries.countIt(it.chain == "zz-other") == 3
    check st.entries.countIt(it.chain == chain) == bEntries.len
    check parseJson(readFile(work / "rebuilt" / "idx" / "hash" / "meta.json")){"deltas"} == nil

  test "it lists the keys to publish":
    let keys = readFile(work / "rebuilt" / "_hashidx" / "keys.txt").splitLines.filterIt(it.len > 0)
    check "idx/hash/meta.json" in keys
    check keys.len == files(work / "expected").len

  test "a stored index with a missing shard is refused, not rebuilt from a partial read":
    copyDir(store, work / "hstore-holed")
    removeFile(work / "hstore-holed" / "idx" / "hash" / "1" / "d-gX" / dp & ".bin")
    check rebuild(work / "hstore-holed", work / "rebuilt-holed", chain) != 0

  test "a chain the data does not hold is refused rather than removed from the index":
    check rebuild(store, work / "rebuilt-none", "no-such-chain") != 0

  test "fresh entries may only name the chain being rebuilt":
    expect ValueError:
      discard replaceChainEntries(@[], chain, @[other[0]])

  test "mutation: keeping the stored entries of the chain would keep the retired hash":
    let kept = readStoredIndex(store).entries & bEntries
    check kept.anyIt(it.identifier == stale.identifier)


suite "a new block lists a transaction that has no row, and never had one":
  # THE CASE. The follower writes a block's list entry and the
  # transaction's row together, except for a transaction a reorganisation moved into a block
  # whose details could not be fetched again (`reinclusionPending`, tools/chain/lib/
  # finality.mjs): that block lists it, and its row comes with a later follower tick. Unlike
  # the late row above, this transaction was never published, so the store holds no facts
  # for it. Built as the tick builds it: the previous tree is the base mirror, the delta is
  # ingested over it, and the pack renders the view of both.
  const Chain = "aztec-mainnet"
  const Published = 79_885         # the previous publish holds the blocks below this
  const Rowless = 79_887           # a block above it, with one transaction (asserted)
  let dir = work / "rowless"
  createDir dir
  var lost: string
  var dropped = 0
  writeCut(dir / "s1", Published, 30)
  writeCut(dir / "s2", 79_889, 30)
  block:
    let f = dir / "s2" / "snapshot.json"
    var d = parseJson(readFile(f))
    var kept = newJArray()
    for t in d["transactions"]:
      if t["blockNumber"].getInt == Rowless:
        lost = t["txHash"].getStr
        inc dropped
      else: kept.add t
    d["transactions"] = kept
    d["counts"]["transactions"] = %kept.len
    writeFile(f, pretty(d, 1))
  discard ingestSnapshot(IngestConfig(outDir: dir / "view", snapshotDir: dir / "s1", generation: "g1"))
  let p1 = pointer(dir / "view", Chain)
  copyDir(dir / "view", dir / "held-base")
  writeCut(dir / "s3", Rowless, 30)
  let rowlessNeverPublished = block:
    let r = newDataRoot(dir / "view")
    not hasTx(r, chainInfo(r, Chain), lost)
  var ingested = "accepted"
  try:
    discard ingestSnapshot(IngestConfig(outDir: dir / "new", snapshotDir: dir / "s2",
      generation: "g2", baseDir: dir / "view"))
  except CatchableError as e: ingested = "refused: " & e.msg.splitLines[0]
  if ingested == "accepted":
    for f in walkDirRec(dir / "new", relative = true):
      createDir((dir / "view" / f).parentDir)
      copyFile(dir / "new" / f, dir / "view" / f)
  let exe = work / "static_export"
  if not fileExists(exe):
    let (o, c) = execCmdEx("nim c --mm:orc -d:isServer -d:release --hints:off " &
      "--warnings:off -o:" & exe & " " & (repo / "client" / "src" / "static_export.nim"))
    if c != 0: checkpoint o
  writeFile(dir / "m.json", $(%*{"chain": Chain, "prevHead": p1["head"]["height"],
    "prevFinalized": p1["finalized"]["height"], "prevGeneration": "g1"}))

  test "the fixture: one transaction, in a block above the published head, never published":
    check lost.len > 0 and dropped == 1
    check p1["head"]["height"].getInt == Published - 1
    check rowlessNeverPublished

  proc packOf(view, dest: string): tuple[output: string, exitCode: int] =
    execCmdEx(exe & " --routes-affected-by " & dir / "m.json" & " --data " & view &
      " --out " & dest, workingDir = repo / "client")

  test "the ingest accepts it, and every page that lists the transaction raises":
    check ingested == "accepted"
    let r = newDataRoot(dir / "view")
    var raised: seq[string]
    for route in routesAffectedBy(r, RenderDelta(chain: Chain, prevHead: Published - 1,
        prevFinalized: p1["finalized"]["height"].getInt, prevGeneration: "g1")):
      try: discard renderRoute(r, route)
      except DataPlaneError: raised.add route
    checkpoint "raised: " & raised.join(", ")
    let blockPage = "/" & Chain & "/block/" & blockRefsOf(dir / "view", Chain)[Rowless].toLowerAscii
    check blockPage in raised and "/" in raised and ("/" & Chain & "/txs") in raised

  test "so the pack over that tree refuses, by name and route (why the delta holds it back)":
    let dest = dir / "pack"
    let (o, c) = packOf(dir / "view", dest)
    checkpoint o
    check c == 3
    check "static-export: REFUSED pack: /" in o and "is not in this tree" in o
    check "[DataPlaneError]" notin o          # not an unhandled exception
    check not dirExists(dest)

  test "a capture that stops below that block packs over the same base":
    # This is the shape `site-publish.mjs delta` gives the tick (`rowless`, proved in
    # tools/chain/site-publish-selftest.mjs): the head stops below the listing block. The
    # capture here is cut by hand at that height, not made by the delta.
    let held = dir / "held-view"
    copyDir(dir / "held-base", held)
    discard ingestSnapshot(IngestConfig(outDir: dir / "held-new", snapshotDir: dir / "s3",
      generation: "g3", baseDir: held))
    for f in walkDirRec(dir / "held-new", relative = true):
      createDir((held / f).parentDir)
      copyFile(dir / "held-new" / f, held / f)
    let (o, c) = packOf(held, dir / "held-pack")
    if c != 0: checkpoint o
    check c == 0
    check dirExists(dir / "held-pack" / "_pack")


removeDir work
