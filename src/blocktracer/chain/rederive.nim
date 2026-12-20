## Re-deriving a contract class from the release that pins it (SEC-962;
## Static-Site-Architecture.md §2.1a). The work is `tools/chain/rederive-class.mjs`
## (`tools/chain/lib/release-rederive.mjs`), run under `node`; this module is the
## ingest's interface to it, and `IngestConfig.rederive` takes a `Rederiver` so a test
## can hand it a local tarball.

import std/[json, os, osproc, streams, strutils, tables]
import ./source_display

type
  Rederived* = object
    ## One class re-derived from the release that pins it
    ## (`tools/chain/lib/release-rederive.mjs` `rederiveFromRelease`).
    ok*: bool
    why*: string                                 ## when not `ok`
    debugDigest*: string                         ## recomputed by the shared rule
    language*: string                            ## `noir` for a Noir artifact
    files*: seq[tuple[path, content: string]]    ## the artifact's file map
    fileDigests*: Table[string, string]          ## path -> sha256 of its source
    debugSymbols*: JsonNode                      ## `{public_dispatch}` as the artifact stores it
    fileMap*: JsonNode                           ## the artifact's `file_map` as stored

  Rederiver* = proc (release: AllowedRelease, contract: string): Rederived {.closure.}
    ## Fetches `release`, checks it against its integrity and re-derives
    ## `contract`'s artifact from it. Injectable so a test can hand it a local
    ## tarball; `nodeRederiver` is the implementation.


proc nodeRederiver*(tool: string,
                   tarballFor: proc (r: AllowedRelease): string = nil): Rederiver =
  ## A `Rederiver` that runs `tools/chain/rederive-class.mjs` (`tool`) under `node`.
  ## With `tarballFor`, the release is read from the file it names; otherwise it is
  ## fetched from the npm registry. A run that fails, or answers anything but the
  ## tool's JSON, is `ok: false`.
  result = proc (release: AllowedRelease, contract: string): Rederived =
    var args = @[tool, "--name", release.name, "--version", release.version,
                 "--integrity", release.integrity, "--contract", contract]
    let local = (if tarballFor == nil: "" else: tarballFor(release))
    if local.len > 0: args.add @["--tarball", local]
    else: args.add "--fetch"
    var outp = ""
    var code = -1
    try:
      let p = startProcess(findExe("node"), args = args,
                           options = {poStdErrToStdOut})
      outp = p.outputStream.readAll()
      code = p.waitForExit()
      p.close()
    except CatchableError as e:
      return Rederived(why: "the re-derivation tool could not be run: " & e.msg)
    if code != 0:
      return Rederived(why: "the re-derivation tool exited " & $code)
    var j: JsonNode
    try: j = parseJson(outp.strip.splitLines[^1])
    except CatchableError:
      return Rederived(why: "the re-derivation tool answered no JSON")
    if not j{"ok"}.getBool:
      return Rederived(why: j{"why"}.getStr("the re-derivation failed"))
    result = Rederived(ok: true, debugDigest: j{"debugDigest"}.getStr,
                       language: j{"language"}.getStr)
    if j{"files"} != nil and j["files"].kind == JObject:
      for path, src in j["files"]: result.files.add (path: path, content: src.getStr)
    if j{"fileDigests"} != nil and j["fileDigests"].kind == JObject:
      for path, d in j["fileDigests"]: result.fileDigests[path] = d.getStr
    result.debugSymbols = j{"debugSymbols"}
    result.fileMap = j{"fileMap"}

type
  DebugDigest* = object
    ## A source bundle's debug digest, recomputed from the debug information it carries
    ## (`tools/chain/lib/release-rederive.mjs` `bundleDebugDigestOf`).
    ok*: bool
    why*: string         ## when not `ok`
    debugDigest*: string ## by the shared rule

  DebugDigester* = proc (bundle: JsonNode): DebugDigest {.closure.}
    ## Recomputes a source bundle's debug digest by the shared digest rule over its
    ## `debugSymbols.public_dispatch` and `fileMap`, and checks its `files` are exactly
    ## the file map's. Injectable like `Rederiver`; `nodeDebugDigester` is the
    ## implementation (the rule is the runtime's, held to its vector in JavaScript).

proc nodeDebugDigester*(tool: string): DebugDigester =
  ## A `DebugDigester` that runs `tools/chain/debug-digest.mjs` (`tool`) under `node`
  ## over the bundle, written to a temporary file. A run that fails, or answers
  ## anything but the tool's JSON, is `ok: false`. Answers are kept per bundle text,
  ## so a class offered by many transactions is digested once.
  var memo = initTable[string, DebugDigest]()
  result = proc (bundle: JsonNode): DebugDigest =
    let text = $bundle
    if text in memo: return memo[text]
    let path = getTempDir() / ("bt-debug-digest-" & $getCurrentProcessId() & ".json")
    var outp = ""
    var code = -1
    try:
      writeFile(path, text)
      let p = startProcess(findExe("node"), args = @[tool, path],
                           options = {poStdErrToStdOut})
      outp = p.outputStream.readAll()
      code = p.waitForExit()
      p.close()
    except CatchableError as e:
      result = DebugDigest(why: "the debug digest tool could not be run: " & e.msg)
    finally:
      try: removeFile(path) except CatchableError: discard
    if result.why.len > 0: return
    if code != 0:
      return DebugDigest(why: "the debug digest tool exited " & $code)
    var j: JsonNode
    try: j = parseJson(outp.strip.splitLines[^1])
    except CatchableError:
      return DebugDigest(why: "the debug digest tool answered no JSON")
    result = (if j{"ok"}.getBool: DebugDigest(ok: true, debugDigest: j{"debugDigest"}.getStr)
              else: DebugDigest(why: j{"why"}.getStr("the debug digest could not be recomputed")))
    memo[text] = result

