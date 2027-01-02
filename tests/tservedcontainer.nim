## A container that is published already keeps the bytes it is stored with, and a new one is
## packed the same way every time.
##
## The site tick hands the ingest the whole record in every run, with the published tree as its
## base. A trace is never written over at its address, so a recording that the base serves has to
## come out as it went in, whatever quality packed it, and packing it again would only cost time.
##
## The publication is the real `ingestSnapshot` over the committed `readable-container` document
## and the codec the real `brotli`; the container's contents are synthetic, as in
## tests/tcontainerencoding.nim, which gives the reasons. How often brotli packs is counted by a
## `brotli` in front of the real one that writes one line for each call.

import std/[algorithm, json, os, posix, sequtils, strutils, unittest]
import ../src/blocktracer/chain/[ingest, raw_container]
import ../src/blocktracer/contract/[container_encoding, ids, sha256]
import ../src/blocktracer/publish/encoding

let subject = currentSourcePath().parentDir.parentDir / "fixtures" / "chain-health" / "readable-container"
let work = getTempDir() / ("bt-served-container-" & $getCurrentProcessId())
removeDir work
createDir work / "bin"
let calls = work / "calls"
let real = brotliPath()
doAssert real.len > 0, "brotli is not on PATH: this suite needs the real one"
writeFile(work / "bin" / "brotli", "#!/bin/sh\necho \"$*\" >> '" & calls & "'\nexec '" & real & "' \"$@\"\n")
setFilePermissions(work / "bin" / "brotli", {fpUserRead, fpUserWrite, fpUserExec})
putEnv("PATH", work / "bin" & ":" & getEnv("PATH"))

proc packed(): seq[string] =
  ## The packing calls so far, unpacking left out.
  if fileExists(calls):
    for l in lines(calls):
      if l.startsWith("-q "): result.add l.splitWhitespace[1]

proc container(seed: int): string =
  ## Compressible, and long enough that the two qualities give different bytes.
  result = CtfsMagic & "\x06\x00\x00"
  var x = seed
  for i in 0 ..< 60_000:
    x = (x * 1103515245 + 12345) and 0x7fffffff
    result.add chr(ord('a') + ((x shr 16) mod (if i mod 97 < 60: 3 else: 20)))

proc snapshot(name, ct: string): string =
  result = work / name
  createDir result
  for kind, path in walkDir(subject):
    let n = path.extractFilename
    if n == "ct": continue
    if kind == pcDir: copyDir(path, result / n) else: copyFile(path, result / n)
  let snap = parseJson(readFile(result / "snapshot.json"))
  let rel = snap["transactions"][0]["container"].getStr
  createDir result / rel.parentDir
  writeFile(result / rel, ct)
  snap["transactions"][0]["containerBytes"] = %ct.len
  writeFile(result / "snapshot.json", snap.pretty & "\n")

proc ingest(snap, name: string, base = "", quality = 0, enc = ceBrotli, generation = "1", packs = ""): string =
  result = work / name
  discard ingestSnapshot(IngestConfig(outDir: result, snapshotDir: snap, generation: generation, baseDir: base,
                                      containerEncoding: enc, containerQuality: quality, packStore: packs))

proc under(tree, name: string): seq[string] =
  if dirExists(tree / "t"):
    for p in walkDirRec(tree / "t", relative = true):
      if p.extractFilename == name: result.add "t/" & p

let ct = container(1)
let snap = snapshot("snap", ct)

suite "a container that is published already":
  let base = ingest(snap, "base", quality = 11)
  let at = base.under("trace.ct")
  doAssert at.len == 1
  let stored = readFile(base / at[0])

  test "the two qualities give other bytes, so keeping them is seen":
    let nine = encodeContainer(ct, ceBrotli, FollowerBrotliQuality)
    check nine.ok and nine.data != stored
    check encodeContainer(ct, ceBrotli).data == stored

  test "it is not packed again: neither container nor manifest is written, and the base is as it was":
    let before = packed().len
    let manifest = readFile(base / at[0].parentDir / "manifest.json")
    let tree = ingest(snap, "again", base, quality = FollowerBrotliQuality, generation = "2")
    check packed().len == before
    check tree.under("trace.ct").len == 0
    check tree.under("manifest.json").len == 0
    check readFile(base / at[0]) == stored
    check readFile(base / at[0].parentDir / "manifest.json") == manifest

  test "CONTROL: without the base it is packed, once, with the quality that was asked for":
    let before = packed()
    let tree = ingest(snap, "alone", quality = FollowerBrotliQuality)
    check packed()[before.len .. ^1] == @["9"]
    check tree.under("trace.ct") == at
    check readFile(tree / at[0]) != stored

  test "one whose manifest doesn't describe it is not taken for served":
    # Each case spoils one thing in a copy of the base; the recording is then packed again.
    proc spoiled(name: string, change: proc (dir: string)): string =
      result = work / name
      copyDir(base, result)
      change(result / at[0].parentDir)
    proc member(dir, key: string, value: JsonNode) =
      let m = parseJson(readFile(dir / "manifest.json"))
      if value == nil: m["container"].delete(key) else: m["container"][key] = value
      writeFile(dir / "manifest.json", m.pretty & "\n")
    for (name, change) in {
      "stored bytes changed": proc (dir: string) = writeFile(dir / "trace.ct", stored[0 .. ^2] & "x"),
      "stored bytes cut": proc (dir: string) = writeFile(dir / "trace.ct", stored[0 .. ^2]),
      "no container": proc (dir: string) = removeFile(dir / "trace.ct"),
      "no manifest": proc (dir: string) = removeFile(dir / "manifest.json"),
      "manifest cut": proc (dir: string) = writeFile(dir / "manifest.json", "{"),
      "another recording": proc (dir: string) = member(dir, "hash", %contentHashSha1("x")),
      "another length": proc (dir: string) = member(dir, "bytes", %(ct.len + 1)),
      "another encoding": proc (dir: string) = member(dir, "encoding", nil),
      "another stored hash": proc (dir: string) = member(dir, "storedHash", %contentHashSha1("x")),
      "no stored length": proc (dir: string) = member(dir, "storedBytes", nil),
    }:
      let b = spoiled("spoiled " & name, change)
      let before = packed().len
      checkpoint name
      try: discard ingest(snap, "from " & name, b, quality = FollowerBrotliQuality, generation = "2")
      except CatchableError: discard       # a changed published trace may be refused further on
      check packed().len == before + 1

suite "a new container":
  test "packed twice it gives the same bytes, so a publish that was cut off can be made again":
    let a = ingest(snap, "first", quality = FollowerBrotliQuality)
    let b = ingest(snap, "second", quality = FollowerBrotliQuality)
    check a.under("trace.ct") == b.under("trace.ct")
    for p in a.under("trace.ct"):
      check readFile(a / p) == readFile(b / p)
      check readFile(a / p.parentDir / "manifest.json") == readFile(b / p.parentDir / "manifest.json")

  test "the quality of a followed chain is 9, and of the committed captures 11":
    check FollowerBrotliQuality == 9
    check BrotliQuality == 11
    let cli = readFile(currentSourcePath().parentDir.parentDir / "src" / "blocktracer_chain_ingest.nim")
    check cli.count("containerQuality: FollowerBrotliQuality") == 1

suite "a container that is listed, not copied, and what the pack store keeps of it":
  # The same snapshot without its `ct/`: the recording lies elsewhere, as in the follower's archive.
  let archive = work / "archive"
  createDir archive
  let file = archive / "one.ct"
  let rel = parseJson(readFile(snap / "snapshot.json"))["transactions"][0]["container"].getStr
  proc listed(name: string, change: proc (list: JsonNode) = nil): string =
    result = work / name
    copyDir(snap, result)
    removeDir result / "ct"
    writeFile(file, ct)
    let list = %*{"format": ContainerListFormat, "containers": {rel: {"path": file, "sha256": sha256Hex(ct), "bytes": ct.len}}}
    if change != nil: change(list)
    writeFile(result / ContainerListName, $list)
  proc tree(root: string): seq[(string, string)] =
    for p in walkDirRec(root, relative = true): result.add (p, readFile(root / p))
    result.sort()
  proc kept(store: string): seq[string] =
    for p in walkDirRec(store): result.add p.extractFilename
  proc refused(snap: string, packs = ""): string =
    try: discard ingest(snap, "refused", quality = 9, packs = packs)
    except CatchableError as e: result = e.msg
    removeDir work / "refused"

  let l = listed("listed")
  let packs = work / "packs"

  test "the tree is the same as with the copied container":
    check tree(ingest(l, "from list", quality = 9)) == tree(ingest(snap, "from copy", quality = 9))
    check tree(ingest(l, "from list raw", enc = ceIdentity)) == tree(ingest(snap, "from copy raw", enc = ceIdentity))

  test "a run that was stopped goes on with what it packed: nothing is read or packed again":
    let first = tree(ingest(l, "stopped", quality = 9, packs = packs))
    check kept(packs).len == 3
    let sha = sha256Hex(ct)
    writeFile(packs / sha[0 .. 1] / (sha & ".json.tmp"), "left by a killed run")
    removeFile file                     # so a read would fail
    let before = packed().len
    check tree(ingest(l, "went on", quality = 9, packs = packs)) == first
    check packed().len == before
    writeFile(file, ct)

  test "served by the base: not read, not written, and the store lets its packed copy go":
    let theirs = ingest(l, "their base", quality = 11)
    removeFile file
    let before = packed().len
    let next = ingest(l, "next", theirs, quality = 9, generation = "2", packs = packs)
    check packed().len == before
    check next.under("trace.ct").len == 0 and next.under("manifest.json").len == 0
    check kept(packs).filterIt(".q9." in it).len == 0
    check kept(packs).filterIt(it.endsWith(".json")) == @[sha256Hex(ct) & ".json"]
    writeFile(file, ct)

  test "a link or a pipe in the place of the listed file is refused, and not waited for":
    moveFile(file, archive / "two.ct")
    createSymlink(archive / "two.ct", file)
    check "is not a regular file" in refused(l)
    removeFile file
    check mkfifo(file.cstring, 0o600) == 0
    check "is not a regular file" in refused(l)
    removeFile file
    moveFile(archive / "two.ct", file)

  test "CONTROL: without the store the file is read":
    removeFile file
    check "cannot be read" in refused(l)
    writeFile(file, ct)

  test "a file that is not the one that was listed is refused":
    for bytes in [container(2), ct & "x", ct[0 .. ^2], ""]:
      writeFile(file, bytes)
      check "is not the file that was listed" in refused(l)
    writeFile(file, ct)

  test "a row that states another digest than its file is listed with is refused":
    let other = listed("other digest")
    let doc = parseJson(readFile(other / "snapshot.json"))
    doc["transactions"][0]["containerSha256"] = %sha256Hex("another recording")
    # A row that states its container states its sources too.
    doc["transactions"][0]["sourcesSha256"] = %sha256Hex(readFile(other / doc["transactions"][0]["sourceBundles"].getStr))
    writeFile(other / "snapshot.json", $doc)
    check "states containerSha256" in refused(other)
    check "states containerSha256" in refused(other, packs)

  test "a list that is none is refused, and is not an empty one":
    proc spoil(name: string): proc (n: JsonNode) =
      result = proc (n: JsonNode) =
        case name
        of "format": n["format"] = %"x"
        of "no containers": n.delete("containers")
        of "relative path": n["containers"][rel]["path"] = %"one.ct"
        of "no digest": n["containers"][rel].delete("sha256")
        of "short digest": n["containers"][rel]["sha256"] = %"ab"
        of "no length": n["containers"][rel].delete("bytes")
        of "without": n["containers"].delete(rel)
        else: doAssert false, name
    for name in ["format", "no containers", "relative path", "no digest", "short digest", "no length"]:
      checkpoint name
      check ContainerListName in refused(listed("list " & name, spoil(name)))
    let cut = listed("list cut")
    writeFile(cut / ContainerListName, "{")
    check "does not parse" in refused(cut)
    # One that leaves the container out: it is looked for in the snapshot folder, as ever.
    check refused(listed("list without", spoil("without"))).len > 0

  test "an entry of the store that is not whole, or doesn't fit, is not there":
    let sha = sha256Hex(ct)
    let whole = tree(ingest(l, "whole", quality = 9))
    for (name, suffix, bytes) in [("record cut", ".json", "{"),
        ("record of another length", ".json", $(%*{"format": PackRecordFormat, "sha256": sha, "bytes": 1, "hash": "sha1:x"})),
        ("record of another recording", ".json", $(%*{"format": PackRecordFormat, "sha256": sha256Hex("x"), "bytes": ct.len, "hash": "sha1:x"})),
        ("packed bytes cut", ".q9.br", "x"), ("packed bytes without their hash", ".q9.br.hash", "")]:
      let store = work / "packs " & name
      discard ingest(l, "fills " & name, quality = 9, packs = store)
      writeFile(store / sha[0 .. 1] / (sha & suffix), bytes)
      checkpoint name
      check tree(ingest(l, "after " & name, quality = 9, packs = store)) == whole

  test "what is packed at another quality is another entry":
    discard ingest(l, "at 9", quality = 9, packs = packs)
    let before = packed().len
    discard ingest(l, "at 11", quality = 11, packs = packs)
    check packed()[before .. ^1] == @["11"]

removeDir work
