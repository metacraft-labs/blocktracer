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

