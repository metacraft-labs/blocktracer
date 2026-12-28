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


proc releaseTarballFromEnv*(variable, release: string): string =
  ## The release tarball the environment variable `variable` names. Tests read a
  ## pinned release from here and from nowhere else: the flake fetches it by a
  ## fixed-output derivation and its dev shells export the variable, so a test never
  ## looks in the Nix store or asks the registry. Unset, empty or naming no file,
  ## this raises a `ValueError` that names the variable and how to get it, so a
  ## suite without it FAILS rather than skips or goes to the network.
  result = getEnv(variable)
  if result.len == 0:
    raise newException(ValueError, "$" & variable & " is not set: it names the " &
      release & " tarball, which the flake fetches by a fixed-output derivation " &
      "and `nix develop` exports. Run the suite inside `nix develop`.")
  if not fileExists(result):
    raise newException(ValueError, "$" & variable & " names " & result &
      ", which is not a file: it must name the " & release & " tarball that " &
      "`nix develop` exports.")

proc nodeRederiver*(tool: string,
                   tarballFor: proc (r: AllowedRelease): string = nil,
                   fetch = false): Rederiver =
  ## A `Rederiver` that runs `tools/chain/rederive-class.mjs` (`tool`) under `node`.
  ## With `tarballFor`, the release is read from the file it names. Without a local
  ## tarball it is fetched from the npm registry only when `fetch` is true, which the
  ## ingest's command line asks for; by default a release with no local tarball is
  ## `ok: false` and the tool is never started, so a test stays off the network
  ## unless it says otherwise, and none does. A run that fails, or answers anything
  ## but the tool's JSON, is `ok: false`.
  result = proc (release: AllowedRelease, contract: string): Rederived =
    var args = @[tool, "--name", release.name, "--version", release.version,
                 "--integrity", release.integrity, "--contract", contract]
    let local = (if tarballFor == nil: "" else: tarballFor(release))
    if local.len > 0: args.add @["--tarball", local]
    elif not fetch:
      return Rederived(why: "no local tarball of " & release.name & "@" &
                       release.version & ", and fetching is off")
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

proc pinnedReleaseTarballs*(dir: string): proc (r: AllowedRelease): string =
  ## The release tarballs of a PINNED-RELEASE SET (SEC-962): a directory laid out as the
  ## capture runtime's `nix/pinned-release-fetches.nix` writes it, and as the follower
  ## exports it under `AZTEC_PINNED_RELEASE_FETCHES` — one entry per release (a
  ## directory, or a link to one) holding the registry tarball `release.tgz` and
  ## `pin.json` (`{name, version, integrity, resolved}`). A release resolves to its
  ## `release.tgz` only when its entry's `pin.json` states EXACTLY its name, version and
  ## integrity; anything else, and a release the set does not hold, resolves to `""`, so
  ## it is not re-derived and its class is withdrawn. The tool checks the bytes against
  ## the integrity again, so the set's own word is never trusted for them.
  var byPin = initTable[string, string]()
  if dirExists(dir):
    for kind, entry in walkDir(dir):
      if kind notin {pcDir, pcLinkToDir}: continue
      let tgz = entry / "release.tgz"
      if not fileExists(tgz): continue
      try:
        let pin = parseJson(readFile(entry / "pin.json"))
        byPin[pin{"name"}.getStr & "@" & pin{"version"}.getStr & " " &
              pin{"integrity"}.getStr] = tgz
      except CatchableError: discard
  result = proc (r: AllowedRelease): string =
    byPin.getOrDefault(r.name & "@" & r.version & " " & r.integrity)

proc ingestRederiver*(tool, releasesDir: string): Rederiver =
  ## The ingest command line's re-derivation (`blocktracer-chain-ingest --rederive-tool
  ## TOOL [--rederive-releases DIR]`): none without a tool, so every unbundled shown
  ## class is withdrawn; with a pinned-release set, each release is read from it and
  ## never fetched (`pinnedReleaseTarballs`); with a tool and no set, from the registry.
  if tool.len == 0: return nil
  if releasesDir.len > 0:
    return nodeRederiver(tool, pinnedReleaseTarballs(releasesDir), fetch = false)
  nodeRederiver(tool, fetch = true)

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

