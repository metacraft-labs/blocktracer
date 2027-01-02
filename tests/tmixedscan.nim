## A recording in which a class the page shows ran beside one it withholds, through both
## users of the container scan: the publisher's (`verify/publish_scan`) and the
## served-trees check (`src/blocktracer_served_trees.nim`).
##
## THE SUBJECT IS REAL. `aztec-testnet-frames` is committed, its containers are made from it by
## `tools/fixtures/prepare-recordings.mjs`, which has to run first, and its transaction
## `0x0a807e4e…` ran FeeJuice, whose records state the binding, and a contract no
## artifact was found for. Its path table names 16 source files, and no step stands in
## five of them: they only name inlined calls. All 16 are in FeeJuice's bundle. Both
## users must let the recording pass, and both must refuse it once a bundle known of the
## withheld class gives one of the five another text, or cannot be read.
##
## `tests/tservedtrees.nim` holds the rule's own cases, one per condition.
##
## Built in the dev shell: it needs the pinned trace-format library, `node` for the digest
## tool, and `nim` to build the served-trees check, which is a program and not a module.

import std/[json, os, osproc, sequtils, strutils, unittest]
import ../src/blocktracer/publish/[objectstore, publisher]
import ../src/blocktracer/verify/publish_scan
from ../src/blocktracer/chain/ingest import IngestConfig, ingestSnapshot
from ../src/blocktracer/chain/rederive import nodeDebugDigester
import ./runtmp

const
  Chain = "aztec-testnet-frames"
  Tx = "0x0a807e4e9909fc66ceeb52e4192406077a06ce378ab9e00717555fbd41b50592"
  WithheldClass = "0x18e71511d56a60456b0e17c109e4227faa28ab4d2fd1799361fe47fa2ea6d32b"
  NoStepFile = "/home/aztec-dev/aztec-packages/noir-projects/noir-protocol-circuits/crates/types/src/hash.nr"
let repo = currentSourcePath().parentDir.parentDir
let capture = repo / "client" / "fixtures" / "chain" / Chain
let work = testRunDir("bt-mixed-scan-")

proc ingested(name: string): string =
  ## The committed capture, ingested as production does, with the digest tool that lets a
  ## bound class be shown.
  result = work / name
  createDir result
  discard ingestSnapshot(IngestConfig(outDir: result, snapshotDir: capture,
    debugDigest: nodeDebugDigester(repo / "tools" / "chain" / "debug-digest.mjs")))

proc containerOf(tree: string): string =
  for p in walkDirRec(tree / "t", relative = true):
    if p.extractFilename != "manifest.json": continue
    let m = parseJson(readFile(tree / "t" / p))
    if m{"tx"}.getStr == Tx:
      return "t/" & p.parentDir & "/" & m{"container"}{"file"}.getStr("trace.ct")

proc publisherSays(tree: string): seq[string] =
  ## The publisher's scan over every key a publish of `tree` into an empty store serves.
  servedContainerFindings(newLocalObjectStore(work / "no-store"), tree,
                          servedKeysOfRun(tree, @[Chain]), publishScanInputs())

let helper = work / "blocktracer-served-trees"
block:
  let (said, code) = execCmdEx(quoteShellCommand(["nim", "c",
    "--hints:off", "--warnings:off", "--nimcache:" & work / "nimcache", "-o:" & helper,
    repo / "src" / "blocktracer_served_trees.nim"]))
  doAssert code == 0, said

proc servedTreesSays(tree: string, live = work / "live"): JsonNode =
  ## The served-trees check over `tree`, with nothing live beside it unless `live` is given.
  createDir live
  let data = repo / "tools" / "chain"
  let (said, code) = execCmdEx(quoteShellCommand([helper, "--site", tree,
    "--pointer-targets", live, "--chain", Chain, "--drops", data / "source-display-drops.json",
    "--private-path-patterns", data / "private-path-patterns.json",
    "--private-path-allowlist", data / "private-path-allowlist.json"]),
    options = {poUsePath})
  doAssert code in [0, 1], said
  parseJson(said)

proc publishedText(tree: string): string =
  ## The text of `NoStepFile` in the bundle published for the shown class.
  for p in walkDirRec(tree / "src" / Chain):
    if not p.endsWith(".json") or p.extractFilename == "current.json" or WithheldClass in p: continue
    let text = parseJson(readFile(p)){"sources"}{NoStepFile}{"content"}.getStr
    if text.len > 0: return text

proc about(doc: JsonNode, container: string): seq[string] =
  for f in doc["findings"]:
    if f["object"].getStr == container: result.add f["check"].getStr & ": " & f["what"].getStr

suite "a shown class beside a withheld one, with source files no step stands in":
  let tree = ingested("tree")
  let container = containerOf(tree)
  let positions = parseJson(readFile(capture / "positions" / (Tx & ".json")))

  test "vacuity: the recording names files no step stands in, and both classes are decided":
    check container.len > 0
    check NoStepFile in positions["paths"].getElems.mapIt(it.getStr)
    check positions["pathId"].getElems.allIt(
      it.kind == JNull or positions["paths"][it.getInt].getStr != NoStepFile)
    check parseJson(readFile(tree / "src" / Chain / WithheldClass / "current.json")){"withheld"}.getBool

  test "the publisher's scan lets it pass":
    let said = publisherSays(tree)
    for s in said: echo "  ", s
    check said.len == 0

  test "the served-trees check lets it pass":
    let doc = servedTreesSays(tree)
    check doc["stats"]["containers"].getInt == 6
    let said = doc.about(container)
    for s in said: echo "  ", s
    check said.len == 0

  test "both refuse it once a bundle of the withheld class gives such a file another text":
    let other = ingested("tree-other")
    let bundle = other / "src" / Chain / WithheldClass / repeat("ab", 20) & ".json"
    writeFile(bundle, $(%*{"sources": {NoStepFile: {"content": "another text\n"}}}))
    let finding = "[withheld-debug-data] paths: the path table names '" & NoStepFile & "'"
    check publisherSays(other).anyIt(it.startsWith(containerOf(other) & ": " & finding))
    check servedTreesSays(other).about(containerOf(other)).anyIt(
      it.startsWith("withheld-debug-data: paths: the path table names '" & NoStepFile & "'"))

  proc bothRefuse(other, bundle: string): bool =
    ## Whether both name the bundle, and the file in the recording as well.
    let named = "paths: the path table names '" & NoStepFile & "'"
    let (first, second) = (publisherSays(other), servedTreesSays(other))
    first.anyIt(it.startsWith(bundle & ": [source-bundle]")) and
      first.anyIt(it.startsWith(containerOf(other) & ": [withheld-debug-data] " & named)) and
      second.about(bundle).anyIt(it.startsWith("source-bundle: ")) and
      second.about(containerOf(other)).anyIt(it.startsWith("withheld-debug-data: " & named))

  test "both refuse it while a bundle of the withheld class is not JSON":
    let other = ingested("tree-unread")
    let bundle = "src/" & Chain & "/" & WithheldClass & "/" & repeat("cd", 20) & ".json"
    writeFile(other / bundle, "{\"sources\": ")
    check bothRefuse(other, bundle)

  test "both refuse it while a bundle of the withheld class cannot be opened":
    let other = ingested("tree-shut")
    let bundle = "src/" & Chain & "/" & WithheldClass & "/" & repeat("ef", 20) & ".json"
    writeFile(other / bundle, $(%*{"sources": {NoStepFile: {"content": publishedText(other)}}}))
    check not publisherSays(other).anyIt(it.startsWith(containerOf(other)))
    check servedTreesSays(other).about(containerOf(other)).len == 0
    setFilePermissions(other / bundle, {})
    # A user who may open any file proves nothing here.
    expect IOError: discard readFile(other / bundle)
    let refused = bothRefuse(other, bundle)
    setFilePermissions(other / bundle, {fpUserRead, fpUserWrite})
    check refused

  test "both refuse it while the withheld class's bundles cannot be listed":
    let other = ingested("tree-unlisted")
    let folder = "src/" & Chain & "/" & WithheldClass & "/"
    writeFile(other / folder / repeat("ab", 20) & ".json",
              $(%*{"sources": {NoStepFile: {"content": "another text\n"}}}))
    setFilePermissions(other / folder, {fpUserWrite, fpUserExec})
    let unlisted = toSeq(walkDir(other / folder)).len == 0   # not so for a user who may list any
    let refused = bothRefuse(other, folder)
    setFilePermissions(other / folder, {fpUserRead, fpUserWrite, fpUserExec})
    check unlisted
    check refused

  test "both refuse it while a link, or a file that is no bundle, stands among the withheld class's bundles":
    let other = ingested("tree-link")
    let folder = other / "src" / Chain / WithheldClass
    let elsewhere = work / "elsewhere"
    createDir elsewhere
    let text = $(%*{"sources": {NoStepFile: {"content": "another text\n"}}})
    writeFile(elsewhere / "bundle.json", text)
    let named = "paths: the path table names '" & NoStepFile & "'"
    proc refusedByBoth(what: string) =
      checkpoint what
      check publisherSays(other).anyIt(it.startsWith(containerOf(other) & ": [withheld-debug-data] " & named))
      check servedTreesSays(other).about(containerOf(other)).anyIt(it.startsWith("withheld-debug-data: " & named))
    let bundle = folder / repeat("ab", 20) & ".json"
    createSymlink(elsewhere / "bundle.json", bundle)
    refusedByBoth("a link to a bundle")
    removeFile bundle
    createSymlink(elsewhere, folder / "more")
    refusedByBoth("a link to a folder")
    removeFile folder / "more"
    check publisherSays(other).len == 0
    writeFile(folder / "bundle.txt", text)
    refusedByBoth("a file by another name")

  test "the served-trees check reads the served copy of such a bundle beside the site's":
    let other = ingested("tree-two-copies")
    let live = work / "live-two-copies"
    let bundle = "src/" & Chain & "/" & WithheldClass & "/" & repeat("ab", 20) & ".json"
    createDir((live / bundle).parentDir)
    writeFile(other / bundle, $(%*{"sources": {NoStepFile: {"content": publishedText(other)}}}))
    writeFile(live / bundle, readFile(other / bundle))
    let named = "withheld-debug-data: paths: the path table names '" & NoStepFile & "'"
    check not servedTreesSays(other, live).about(containerOf(other)).anyIt(it.startsWith(named))
    writeFile(live / bundle, $(%*{"sources": {NoStepFile: {"content": "another text\n"}}}))
    check servedTreesSays(other, live).about(containerOf(other)).anyIt(it.startsWith(named))
