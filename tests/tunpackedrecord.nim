## A walk with a record of what packed containers unpack to says exactly what a walk without one
## says, and unpacks only what is new (`verify/unpacked_record.nim`).
##
## The trees are the real ingest's over the committed `readable-container` document, the validator
## and brotli are the real ones, the container's contents are synthetic (the reasons are in
## tests/tcontainerencoding.nim). How often brotli unpacks is counted by a `brotli` in front of it.

import std/[json, os, strutils, unittest]
import ../src/blocktracer/chain/ingest
import ../src/blocktracer/contract/[container_encoding, ids]
import ../src/blocktracer/publish/encoding
import ../src/blocktracer/validator

let subject = currentSourcePath().parentDir.parentDir / "fixtures" / "chain-health" / "readable-container"
let work = getTempDir() / ("bt-unpacked-record-" & $getCurrentProcessId())
removeDir work
createDir work / "bin"
let calls = work / "calls"
let real = brotliPath()
doAssert real.len > 0, "brotli is not on PATH: this suite needs the real one"
writeFile(work / "bin" / "brotli", "#!/bin/sh\necho \"$*\" >> '" & calls & "'\nexec '" & real & "' \"$@\"\n")
setFilePermissions(work / "bin" / "brotli", {fpUserRead, fpUserWrite, fpUserExec})
let path = getEnv("PATH")
putEnv("PATH", work / "bin" & ":" & path)

proc unpackings(): int =
  if fileExists(calls):
    for l in lines(calls):
      if l.startsWith("-d "): inc result

let ct = CtfsMagic & "\x06\x00\x00" & repeat("a container that packs well. ", 2000)
let snap = work / "snap"
copyDir(subject, snap)
block:
  let doc = parseJson(readFile(snap / "snapshot.json"))
  let rel = doc["transactions"][0]["container"].getStr
  createDir snap / rel.parentDir
  writeFile(snap / rel, ct)
  doc["transactions"][0]["containerBytes"] = %ct.len
  writeFile(snap / "snapshot.json", doc.pretty & "\n")
let good = work / "good"
discard ingestSnapshot(IngestConfig(outDir: good, snapshotDir: snap, generation: "1", containerEncoding: ceBrotli))
var dir = ""
for p in walkDirRec(good / "t", relative = true):
  if p.extractFilename == "trace.ct": dir = "t" / p.parentDir
doAssert dir.len > 0
let stored = readFile(good / dir / "trace.ct")

type Said = tuple[findings, gaps: seq[string], receipt: string]
proc walk(tree: string, record = ""): Said =
  let r = validateTreeRunWithReceipt(tree, unpackedRecord = record)
  # What brotli says of a stream names the temporary file it was given.
  for f in r.findings:
    var words = f.errorLine.split(' ')
    for w in words.mitems:
      if "bt-enc-" in w: w = "TEMPORARY"
    result.findings.add words.join(" ")
  for f in r.notMeasured: result.gaps.add f.errorLine
  result.receipt = if r.receipt == nil: "none" else: $r.receipt

var n = 0
proc filled(): string =
  ## A record that knows the good tree's container.
  inc n
  result = work / ("record-" & $n)
  discard walk(good, result)

proc overlaySays(tree: string, bytes: int) =
  ## The container's length as the tree's overlay advertises it.
  for f in walkDirRec(tree / "d"):
    if "/ts/" in f:
      let o = parseJson(readFile(f))
      for e in o{"executions"}.getElems & @[o{"trace"}]:
        if e != nil and e.kind == JObject and e.hasKey("bytes"): e["bytes"] = %bytes
      writeFile(f, o.pretty & "\n")

proc spoiled(what: string): string =
  inc n
  result = work / ("tree-" & $n)
  copyDir(good, result)
  let (file, manifest) = (result / dir / "trace.ct", result / dir / "manifest.json")
  let m = parseJson(readFile(manifest))
  proc holds(bytes: string) =
    writeFile(file, bytes)
    m["container"]["storedBytes"] = %bytes.len
    m["container"]["storedHash"] = %contentHashSha1(bytes)
  case what
  of "nothing": discard
  of "stored bytes": writeFile(file, stored[0 .. ^2] & "x")
  of "stored length": writeFile(file, stored & "x")
  of "stored hash": m["container"]["storedHash"] = %contentHashSha1("x")
  of "no stored hash": m["container"].delete("storedHash")
  of "raw length": m["container"]["bytes"] = %(ct.len + 1)
  of "raw hash": m["container"]["hash"] = %contentHashSha1("x")
  of "both raw figures": (m["container"]["bytes"] = %7; m["container"]["hash"] = %contentHashSha1("x"))
  of "another container": holds(encodeContainer(ct & "more", ceBrotli).data)
  of "no container": holds(encodeContainer("no container at all", ceBrotli).data)
  of "no container, described as it is":
    # The figures of manifest and overlay all fit, so only what the bytes are is left to refuse.
    let raw = "no container at all"
    holds(encodeContainer(raw, ceBrotli).data)
    m["container"]["bytes"] = %raw.len
    m["container"]["hash"] = %contentHashSha1(raw)
    overlaySays(result, raw.len)
  of "no brotli stream": holds("not a stream")
  of "raw bytes at rest": holds(ct)
  of "encoding taken away": m["container"].delete("encoding")
  of "instruction set":
    # Checked after the container, whatever was found out about it.
    writeFile(result / dir / "instructions.json", $(%*{"isa": "another-machine"}))
    for f in walkDirRec(result / "registry"):
      let reg = parseJson(readFile(f))
      for chain, row in reg["chains"]: row["vm"] = %*{"instructionSet": "this-machine"}
      writeFile(f, reg.pretty & "\n")
  of "overlay length": overlaySays(result, ct.len + 5)
  else: doAssert false, what
  writeFile(manifest, m.pretty & "\n")

suite "a record of what packed containers unpack to":
  test "the first walk unpacks, the next one doesn't, and both say the same as a walk without":
    let r = work / "first"
    let plain = walk(good)
    check plain.findings.len == 0 and plain.gaps.len == 0 and plain.receipt != "none"
    var before = unpackings()
    check walk(good, r) == plain
    check unpackings() == before + 1
    before = unpackings()
    check walk(good, r) == plain
    check walk(good, r) == plain
    check unpackings() == before

  test "whatever is wrong with a tree is said in the same words, with a filled record and an empty one":
    var refused = 0
    for what in ["nothing", "stored bytes", "stored length", "stored hash", "no stored hash", "raw length", "raw hash",
                 "both raw figures", "another container", "no container", "no container, described as it is",
                 "no brotli stream", "raw bytes at rest", "encoding taken away", "instruction set", "overlay length"]:
      checkpoint what
      let tree = spoiled(what)
      let plain = walk(tree)
      check walk(tree, filled()) == plain
      let own = work / ("own-" & $n)
      check walk(tree, own) == plain       # what a refused tree taught ...
      check walk(tree, own) == plain       # ... doesn't make it pass the next time
      if plain.findings.len > 0: inc refused
      else: check what in ["nothing", "no stored hash"]
    check refused == 14

  test "with a record that knows the bytes no brotli is needed; without one the check is a gap":
    let r = filled()
    putEnv("PATH", "")
    let known = walk(good, r)
    let plain = walk(good)
    putEnv("PATH", work / "bin" & ":" & path)
    check known.gaps.len == 0 and known.findings.len == 0
    check plain.gaps.len == 1 and plain.receipt == "none"

  test "a record that is cut, or something else, is no record, and is one again afterwards":
    let whole = readFile(filled())
    let line = whole.splitLines[1]
    for (what, text) in {"empty": "", "another format": "x\n" & line & "\n", "cut line": whole.splitLines[0] & "\n" & line[0 .. ^3],
                         "cut hash": whole.splitLines[0] & "\n" & line.replace(" .", "x .") & "\n",
                         "no number": whole.splitLines[0] & "\n" & line.replace(" " & $ct.len & " ", " 12a ") & "\n"}:
      checkpoint what
      let r = work / ("spoiled-" & what)
      writeFile(r, text)
      let before = unpackings()
      check walk(good, r) == walk(good)
      check unpackings() == before + 2      # one for each of the two walks
      check readFile(r) == whole

  test "an entry that is wrong refuses nothing: the bytes are unpacked, and the entry is put right":
    for (what, bytes, hash) in [("length", ct.len + 1, contentHashSha1(ct)), ("hash", ct.len, contentHashSha1("x"))]:
      checkpoint what
      let r = filled()
      let whole = readFile(r)
      let p = whole.splitLines[1].split(' ')
      writeFile(r, whole.splitLines[0] & "\n" & [p[0], p[1], $bytes, hash, "."].join(" ") & "\n")
      let before = unpackings()
      check walk(good, r) == walk(good)
      check unpackings() == before + 2
      check readFile(r) == whole

  test "a walk that was stopped leaves what it learned":
    let r = filled()
    let line = readFile(r).splitLines[1]
    # As a killed walk leaves it: whole lines, and one that is not.
    writeFile(r, readFile(r) & "sha1:" & repeat('0', 40) & " br 5 sha1:" & repeat('1', 40) & " .\nsha1:00")
    let before = unpackings()
    check walk(good, r).findings.len == 0
    check unpackings() == before
    check readFile(r).splitLines[1 .. ^1] == @[line, ""]     # and what this tree doesn't hold is gone

putEnv("PATH", path)
removeDir work
