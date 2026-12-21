## A container-scan verdict for a SCRATCH store, written without running the scan
## (SEC-962).
##
## `publisher.publishChain` switches a chain only behind a passing container-scan
## verdict bound to the generation it switches to and to the bytes of every container
## it serves (`publisher.containerScanVerdictFindings`). The real verdict comes from
## `tools/chain/check-served-trees.mjs --verdict-out`, whose decoder is the pinned
## trace-format library; the rehearsal drill and the publisher's own suites are built
## without that library and exercise the publisher's delta, lease, ordering and
## pointer mechanics, not what a container carries. They publish into scratch
## directories that nothing serves, and this module writes the verdict they hand the
## publisher: PASS for every generation the tree names, listing every container the
## tree holds with its current bytes, under the committed patterns and allow-list.
##
## IT ASSERTS A SCAN IT DID NOT RUN. It is for stores nothing serves, and for nothing
## else, and that is structural: the module refuses to compile unless the build
## defines `btScratchAttestation`, which only the test and rehearsal targets do, and
## `tools/chain/scratch-attestation-guard-selftest.mjs` walks every production entry
## point's import graph for it. `blocktracer-publish` itself runs the scan in process
## (`verify/publish_scan`) and has no path that switches without it. The suites that
## test the gate itself (`tests/tpublish.nim`, "the container scan") hand the publisher
## verdicts they build arm by arm, and `tools/chain/check-served-trees-selftest.mjs`
## runs the real scan into the real publisher.

when not defined(btScratchAttestation):
  {.error: "rehearse/scan_attestation asserts a container scan it did not run, so it " &
    "is compiled only into the test and rehearsal targets, which define " &
    "btScratchAttestation (tests/config.nims, src/blocktracer_rehearse.nims). A " &
    "production build reached it; see tools/chain/scratch-attestation-guard-selftest.mjs".}

import std/[json, os, strutils]
import ../publish/publisher
import ../verify/checker_version

const UnscannedCheckerVersion* = "unscanned-scratch-attestation"
  ## What a verdict this module wrote states as its `attestation`, so it names itself.
  ## Its `checkerVersion` is the one the publisher accepts (`checkerVersionUnder`): the
  ## publisher takes a verdict only from its own checker, and this module is compiled
  ## only into the scratch targets.

proc unscannedVerdictJson*(treeDir: string): JsonNode =
  ## The verdict document for `treeDir` as it is now (see the module comment).
  let (patterns, allowlist) = committedScanInputsSha256()
  var gens = newJObject()
  if dirExists(treeDir / "d"):
    for kind, path in walkDir(treeDir / "d"):
      if kind notin {pcDir, pcLinkToDir}: continue
      let cur = path / "current.json"
      if not fileExists(cur): continue
      try:
        let g = parseJson(readFile(cur)){"generation"}.getStr
        if g.len > 0: gens[path.extractFilename] = %g
      except CatchableError: discard
  var containers = newJObject()
  for p in walkDirRec(treeDir, relative = true):
    let rel = p.replace('\\', '/')
    if rel.endsWith(".ct"):
      containers[rel] = %containerDigest(readFile(treeDir / rel))
  %*{"format": ContainerScanVerdictFormat, "verdict": "pass", "findings": [],
     "checkerVersion": checkerVersionUnder(patterns, allowlist),
     "attestation": UnscannedCheckerVersion,
     "privatePathPatternsSha256": patterns, "privatePathAllowlistSha256": allowlist,
     "generations": gens, "containers": containers}

proc unscannedVerdictFor*(treeDir: string): string =
  ## Write `unscannedVerdictJson(treeDir)` beside the tree (never inside it, where the
  ## publish would carry it) and return its path.
  var dir = treeDir
  while dir.len > 1 and dir.endsWith("/"): dir.setLen(dir.len - 1)
  result = dir & ".container-scan.json"
  writeFile(result, pretty(unscannedVerdictJson(treeDir)) & "\n")
