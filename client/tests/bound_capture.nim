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

import std/[json, os, strutils]

const
  BoundOrigin* = "npm:@aztec/protocol-contracts@5.3.0-nightly.20260819"
    ## The release whose records the copy binds; an origin naming it is bound.
  BoundIntegrity* = "sha512-K7nhMmz4AmyXVFFV/9J6p0lhXbAX5WZR6N+9raCPYpx8CRdEFwFRxCBLfrcIkWvj0DeMRmVCG3MLsbHm5Ow0vg=="
    ## That release's sha512 integrity, as `tools/chain/source-display.json` lists it.

proc boundPin*(): JsonNode =
  ## The lockfile pin the bound records carry.
  %*{"name": "@aztec/protocol-contracts", "version": "5.3.0-nightly.20260819",
     "integrity": BoundIntegrity}

proc bindRecord*(n: JsonNode) =
  ## State the binding on one record (an artifact entry or a source bundle) whose
  ## origin names the bound release; leave every other record as it is.
  if n.kind == JObject and n{"origin"}.getStr.startsWith(BoundOrigin):
    n["binding"] = %"pinned-package"
    n["pin"] = boundPin()

proc bindCapture*(dir: string) =
  ## Bind, in place, every record of the capture at `dir` whose origin names the
  ## bound release: the snapshot's artifact entries, the post-hoc sidecar's, and the
  ## source bundles.
  # The debug digest each class's source bundles state, for the sidecar entries.
  var digestOf: seq[(string, string)]
  if dirExists(dir / "sources"):
    for f in walkDir(dir / "sources"):
      if not f.path.endsWith(".json"): continue
      let doc = parseJson(readFile(f.path))
      if doc{"bundles"} != nil and doc["bundles"].kind == JArray:
        for b in doc["bundles"]:
          if b{"debugDigest"}.getStr.len > 0:
            digestOf.add (b{"codeHash"}.getStr, b{"debugDigest"}.getStr)
  var snap = parseJson(readFile(dir / "snapshot.json"))
  for t in snap["transactions"]:
    if t{"artifacts"} != nil and t["artifacts"].kind == JArray:
      for a in t["artifacts"]: bindRecord(a)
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
  if dirExists(dir / "sources"):
    for f in walkDir(dir / "sources"):
      if not f.path.endsWith(".json"): continue
      var doc = parseJson(readFile(f.path))
      if doc{"bundles"} != nil and doc["bundles"].kind == JArray:
        for b in doc["bundles"]: bindRecord(b)
      writeFile(f.path, $doc)

proc boundCopy*(src, tag: string): string =
  ## A bound copy of the capture at `src`, in a fresh temporary directory the caller
  ## removes.
  result = getTempDir() / ("bt-bound-" & tag & "-" & src.extractFilename & "-" &
                           $getCurrentProcessId())
  removeDir result
  copyDir(src, result)
  bindCapture(result)
