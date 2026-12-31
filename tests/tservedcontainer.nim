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

import std/[json, os, strutils, unittest]
import ../src/blocktracer/chain/ingest
import ../src/blocktracer/contract/[container_encoding, ids]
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

proc ingest(snap, name: string, base = "", quality = 0, enc = ceBrotli, generation = "1"): string =
  result = work / name
  discard ingestSnapshot(IngestConfig(outDir: result, snapshotDir: snap, generation: generation, baseDir: base,
                                      containerEncoding: enc, containerQuality: quality))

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

removeDir work
