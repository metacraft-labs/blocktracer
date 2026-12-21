## Test helper: a copy of a committed chain capture whose protocol-contract classes
## state the binding the source-display rule reads.
##
## WHY A COPY, AND WHY IT IS JUSTIFIED. The committed Aztec captures were written by a
## runtime that states no `binding` for a resolved class, so as committed every one of
## them is shown at the bytecode level (`tools/chain/source-display.json`,
## Source-Resolution.md §4.4). Suites that are about how a page shows source it IS
## allowed to show therefore ingest a COPY in which each record whose origin names the
## 5.3.0-nightly protocol contracts release states what a runtime that writes the
## binding writes for it (aztec-avm-runtime `replay/src/artifact_resolution.ts`
## `sourceBundlesFor`, and the `--json` report of `replay_settled_transaction.mjs`):
## `binding: "pinned-package"` and that release's lockfile pin, which the table
## records. The artifact entries, the post-hoc sidecar and the source bundles are
## edited alike, so the records agree, as the ingest requires. A bound sidecar entry
## also carries what such a runtime's resolution records beside the binding: its
## `admitted: true` and the class's debug digest, taken from a source bundle of the
## same class in the capture (Source-Resolution.md §4.4: a transaction known only
## through the sidecar inherits the capture's decision for the class only when its
## entry states them). Nothing else in the capture changes. This edit is the stand-in, and it is the only one: no committed
## capture has been re-recorded by such a runtime yet, and re-recording needs
## transaction bodies the network has pruned.
##
## Every suite that uses it also keeps an arm over the capture AS COMMITTED, which is
## shown at the bytecode level, so the copy cannot hide what the committed tree does.
##
## THE SIDECAR IS RESTAMPED TOO (SEC-962), AND THAT IS THE SECOND STAND-IN. The
## committed `artifact-resolution.json` sidecars were written by a runtime revision
## that `tools/chain/sidecar-runtimes.json` no longer lists, so the ingest ignores
## them for every transaction the source-display rule judges. A runtime that writes
## the binding is a pinned one, so the copy's sidecar names the pinned sidecar-writing
## revision (`restampSidecar`); its answers are otherwise the committed ones, until
## the sidecars are re-resolved with that runtime. `pinnedSidecarCopy` makes a copy
## with only this edit, for suites that grade what the sidecar fills while the
## capture's records stay as committed.
##
## THE BOUND BUNDLES CARRY THEIR DEBUG INFORMATION, AND THAT IS THE THIRD STAND-IN
## (SEC-962). The ingest shows a bundle the capture offers only when its debug
## digest, recomputed by the shared rule from the debug symbols and file map the
## bundle carries, equals every recorded digest (`tools/chain/debug-digest.mjs`,
## which production ingests run). A runtime that writes the binding writes that
## debug information into each bundle (aztec-avm-runtime `SourceBundle.debugSymbols`
## / `fileMap`); the committed bundles predate it, and their recorded digests were
## computed by an earlier rule. So each bound bundle is given the debug information
## of the release it names, re-derived from that release by
## `tools/chain/rederive-class.mjs` (the files the committed bundles carry are that
## release's file map, byte for byte), and every record of the class states the
## digest the shared rule gives over it. `testDigester` is the digest tool every
## suite's ingest is given, as production's is.

import std/[json, os, strutils, tables]
import blocktracer/chain/[source_display, rederive]

const
  BoundOrigin* = "npm:@aztec/protocol-contracts@5.3.0-nightly.20260819"
    ## The release whose records the copy binds; an origin naming it is bound.
  BoundIntegrity* = "sha512-K7nhMmz4AmyXVFFV/9J6p0lhXbAX5WZR6N+9raCPYpx8CRdEFwFRxCBLfrcIkWvj0DeMRmVCG3MLsbHm5Ow0vg=="
    ## That release's sha512 integrity, as `tools/chain/source-display.json` lists it.

proc boundPin*(): JsonNode =
  ## The lockfile pin the bound records carry.
  %*{"name": "@aztec/protocol-contracts", "version": "5.3.0-nightly.20260819",
     "integrity": BoundIntegrity}

let toolsDir = currentSourcePath().parentDir.parentDir.parentDir / "tools" / "chain"

let testDigester* = nodeDebugDigester(toolsDir / "debug-digest.mjs")
  ## The debug digest tool production ingests run (`ingest-range.mjs` passes it).

const BoundTarballVar = "BT_PROTOCOL_CONTRACTS_53_TGZ"
  ## The bound release's tarball, and the only place it is read from: the flake's
  ## fixed-output fetch of it, which `nix develop` exports under this name.

proc boundReleaseTarball(r: AllowedRelease): string =
  ## The bound release's tarball from `BoundTarballVar`; "" for any other release, which
  ## the rederiver then refuses (it never fetches). Raises, naming the variable, when it
  ## is missing.
  if r.name == "@aztec/protocol-contracts" and r.version == "5.3.0-nightly.20260819":
    releaseTarballFromEnv(BoundTarballVar, r.name & "@" & r.version)
  else: ""

var rederived = initTable[string, Rederived]()

proc boundContract(contract: string): Rederived =
  ## The bound release's `contract`, re-derived (once per run). The suite REFUSES
  ## rather than skips when the release cannot be read.
  if contract notin rederived:
    let release = AllowedRelease(name: "@aztec/protocol-contracts",
      version: "5.3.0-nightly.20260819", integrity: BoundIntegrity)
    let r = nodeRederiver(toolsDir / "rederive-class.mjs", boundReleaseTarball)(release, contract)
    doAssert r.ok, "the 5.3.0-nightly protocol contracts release could not be " &
      "re-derived for " & contract & " from $" & BoundTarballVar & " (" & r.why & ")"
    rederived[contract] = r
  rederived[contract]

proc bindRecord*(n: JsonNode) =
  ## State the binding on one record (an artifact entry or a source bundle) whose
  ## origin names the bound release; leave every other record as it is.
  if n.kind == JObject and n{"origin"}.getStr.startsWith(BoundOrigin):
    n["binding"] = %"pinned-package"
    n["pin"] = boundPin()

proc pinnedSidecarRuntime*(): string =
  ## The revision `tools/chain/sidecar-runtimes.json` pins for the sidecar-writing
  ## runtime input.
  for e in SidecarRuntimes:
    if e.pinned and e.flakeInput == "aztec-avm-runtime": return e.rev
  raise newException(ValueError, "tools/chain/sidecar-runtimes.json pins no " &
                     "aztec-avm-runtime revision")

proc restampSidecar*(dir: string): bool =
  ## Name the pinned sidecar-writing revision as the writer of the capture's sidecar
  ## at `dir`, in place, when the revision it names is not one the trust table
  ## lists, and state on each entry that states none the `executedClassFrom` that
  ## revision writes for a class it took from a query pinned to the row's block
  ## (`node-at-block`, Source-Resolution §4.4). The committed sidecars predate the
  ## member, and the binder doubts a row without a record of its own whose entries
  ## state none; a test that needs the sidecar's answer read makes the copy say what
  ## the pinned writer would. Whether it changed anything.
  let side = dir / "artifact-resolution.json"
  if not fileExists(side): return false
  var sd = parseJson(readFile(side))
  var changed = false
  let by = sd{"measuredBy"}
  if by != nil and by.kind == JObject and
     not sidecarRuntimeAccepted(by{"runtimeCommit"}.getStr):
    by["runtimeCommit"] = %pinnedSidecarRuntime()
    changed = true
  let txs = sd{"transactions"}
  if txs != nil and txs.kind == JArray:
    for t in txs:
      let arts = t{"artifacts"}
      if arts == nil or arts.kind != JArray: continue
      for a in arts:
        if a.kind == JObject and a{"executedClassFrom"}.getStr.len == 0:
          a["executedClassFrom"] = %"node-at-block"
          changed = true
  if changed: writeFile(side, $sd)
  changed

proc pinnedSidecarCopy*(src, tag: string): string =
  ## A copy of the capture at `src` whose sidecar names the pinned runtime
  ## (`restampSidecar`) and which is otherwise as committed, in a fresh temporary
  ## directory the caller removes.
  result = getTempDir() / ("bt-pinside-" & tag & "-" & src.extractFilename & "-" &
                           $getCurrentProcessId())
  removeDir result
  copyDir(src, result)
  discard restampSidecar(result)

proc bindCapture*(dir: string) =
  ## Bind, in place, every record of the capture at `dir` whose origin names the
  ## bound release: the snapshot's artifact entries, the post-hoc sidecar's, and the
  ## source bundles; and name the pinned runtime as the sidecar's writer
  ## (`restampSidecar`).
  discard restampSidecar(dir)
  # The bound bundles first: each carries its release's debug information, and the
  # digest the shared rule gives over it is what every record of the class states.
  var digestOf: seq[(string, string)]
  if dirExists(dir / "sources"):
    for f in walkDir(dir / "sources"):
      if not f.path.endsWith(".json"): continue
      var doc = parseJson(readFile(f.path))
      if doc{"bundles"} != nil and doc["bundles"].kind == JArray:
        for b in doc["bundles"]:
          bindRecord(b)
          if b.kind == JObject and b{"binding"}.getStr == "pinned-package":
            let contract = b{"origin"}.getStr[BoundOrigin.len .. ^1].strip
            let r = boundContract(contract)
            b["debugSymbols"] = r.debugSymbols.copy
            b["fileMap"] = r.fileMap.copy
            b["debugDigest"] = %r.debugDigest
          if b{"debugDigest"}.getStr.len > 0:
            digestOf.add (b{"codeHash"}.getStr, b{"debugDigest"}.getStr)
      writeFile(f.path, $doc)
  var snap = parseJson(readFile(dir / "snapshot.json"))
  for t in snap["transactions"]:
    if t{"artifacts"} != nil and t["artifacts"].kind == JArray:
      for a in t["artifacts"]:
        bindRecord(a)
        if a.kind == JObject and a{"binding"}.getStr == "pinned-package" and
           a.hasKey("debugDigest"):
          for (cls, digest) in digestOf:
            if cls == a{"contractClassId"}.getStr: a["debugDigest"] = %digest
  writeFile(dir / "snapshot.json", $snap)
  let side = dir / "artifact-resolution.json"
  if fileExists(side):
    var sd = parseJson(readFile(side))
    if sd{"transactions"} != nil and sd["transactions"].kind == JArray:
      for e in sd["transactions"]:
        if e{"artifacts"} != nil and e["artifacts"].kind == JArray:
          for a in e["artifacts"]:
            bindRecord(a)
            if a.kind == JObject and a{"binding"}.getStr == "pinned-package":
              a["admitted"] = %true
              for (cls, digest) in digestOf:
                if cls == a{"contractClassId"}.getStr: a["debugDigest"] = %digest
    writeFile(side, $sd)

proc boundCopy*(src, tag: string): string =
  ## A bound copy of the capture at `src`, in a fresh temporary directory the caller
  ## removes.
  result = getTempDir() / ("bt-bound-" & tag & "-" & src.extractFilename & "-" &
                           $getCurrentProcessId())
  removeDir result
  copyDir(src, result)
  bindCapture(result)
