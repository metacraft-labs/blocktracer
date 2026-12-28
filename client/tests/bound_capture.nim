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
## THE SIDECAR IS NOT RESTAMPED (SEC-962). The committed `artifact-resolution.json`
## sidecars are marked SYNTHETIC (`measuredBy.synthetic: true`,
## client/fixtures/chain/README.md): a production ingest reads nothing from them, and
## a suite that wants their answers asks its ingest to read them
## (`IngestConfig.syntheticSidecars`, honoured only in the test builds). The copy
## keeps the sidecar's writer as committed; `bindCapture` edits its entries' binding
## like every other record's, and states on each entry the `executedClassFrom` a
## pinned writer states (`node-at-block`), which the committed entries predate.
##
## THE BOUND BUNDLES CARRY THEIR DEBUG INFORMATION, AND THAT IS THE SECOND STAND-IN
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

proc bindCapture*(dir: string) =
  ## Bind, in place, every record of the capture at `dir` whose origin names the
  ## bound release: the snapshot's artifact entries, the post-hoc sidecar's, and the
  ## source bundles. The sidecar's writer is left as committed.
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
            # The source a pinned writer states for a class it took from a query
            # pinned to the row's block (`node-at-block`, Source-Resolution §4.4). The
            # committed entries predate the member, and the binder doubts a row without
            # a record of its own whose entries state none.
            if a.kind == JObject and a{"executedClassFrom"}.getStr.len == 0:
              a["executedClassFrom"] = %"node-at-block"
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

proc unbindCapture*(dir: string) =
  ## The inverse of `bindCapture` for the binding statement alone: remove `binding` and
  ## `pin` from every record of the capture at `dir` whose origin names the bound
  ## release (the snapshot's artifact entries and the source bundles). Everything else,
  ## the debug information and digests included, is left as it is. A committed capture
  ## that states the binding (`tools/chain/bind-pinned-records.mjs`) then reads as the
  ## capture its runtime wrote, for a case whose subject is a class that states none.
  proc unbind(n: JsonNode) =
    if n.kind == JObject and n{"origin"}.getStr.startsWith(BoundOrigin):
      for k in ["binding", "pin"]:
        if n.hasKey(k): n.delete(k)
  if dirExists(dir / "sources"):
    for f in walkDir(dir / "sources"):
      if not f.path.endsWith(".json"): continue
      var doc = parseJson(readFile(f.path))
      if doc{"bundles"} != nil and doc["bundles"].kind == JArray:
        for b in doc["bundles"]: unbind(b)
      writeFile(f.path, $doc)
  var snap = parseJson(readFile(dir / "snapshot.json"))
  for t in snap["transactions"]:
    if t{"artifacts"} != nil and t["artifacts"].kind == JArray:
      for a in t["artifacts"]: unbind(a)
  writeFile(dir / "snapshot.json", $snap)
