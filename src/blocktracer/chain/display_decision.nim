## The display decision of one transaction, read from the published tree
## (Trace-Artifacts.md §2.1a).
##
## Which classes' source may be shown is an input of `traceArtifactId`, and three
## parties compute it: the producers that write a trace, the validator that checks
## the tree, and the client that derives the trace's address. Each reads the same
## published `/src` pointers through this one function, with its own `read`, so the
## address one writes is the address the others derive.
##
## Kept out of `source_display.nim`, which imports only the standard library's
## backend-neutral modules: this one hashes (`contract/ids`) and reads files.

import std/[json, os, strutils]

import ./source_display
import ../contract/ids

export DisplayDecisionPair, DisplayDecisionError

type
  PublishedRead* = proc (rel: string): tuple[found: bool, node: JsonNode,
                                              error: string] {.closure.}
    ## Reads one published object by its tree-relative path. `found` false means
    ## the tree does not hold it; `error` names an object that is there and
    ## cannot be read.

  DisplayDecision* = object
    ## A transaction's `displayDecisionId` (Trace-Artifacts.md §2.1a), or why it
    ## could not be computed.
    id*: string                       ## `sha256:…`; empty when `error` is set
    pairs*: seq[DisplayDecisionPair]  ## the admitted classes, as found
    error*: string

proc decisionFromPointers*(chain: string, codeHashes: openArray[string],
                           judged, syntheticGeneration: bool,
                           read: PublishedRead): DisplayDecision =
  ## THE display decision of a transaction whose code hashes are `codeHashes`,
  ## from the `/src/{chain}/{codeHash}/current.json` pointers and, where the rule
  ## judges the chain, the bundle each names (`admittedBundleId`). The producers,
  ## the validator and the client all call this, each with its own `read`, so the
  ## address one of them writes is the address the others derive.
  ##
  ## An absent pointer admits nothing. A pointer or bundle that is present and
  ## unreadable is an error rather than a guess: a guess would address the trace
  ## under a decision nobody published.
  var seen: seq[string]
  for cls in codeHashes:
    if cls.len == 0 or cls in seen: continue
    seen.add cls
    let base = "src/" & chain & "/" & cls & "/"
    let pr = read(base & "current.json")
    if not pr.found: continue
    if pr.error.len > 0: return DisplayDecision(error: pr.error)
    var bundle: JsonNode = nil
    if judged and pr.node != nil and pr.node.kind == JObject:
      var rel = pr.node{"bundle"}.getStr
      let id = pr.node{"sourceBundleId"}.getStr
      if rel.len == 0 and id.len > 0: rel = base & id[id.find(':') + 1 .. ^1] & ".json"
      if rel.len > 0:
        let br = read(rel)
        if br.found and br.error.len > 0: return DisplayDecision(error: br.error)
        if br.found: bundle = br.node
    let id = admittedBundleId(pr.node, bundle, cls, judged, syntheticGeneration)
    if id.len > 0: result.pairs.add (codeHash: cls, sourceBundleId: id)
  try:
    result.id = deriveDisplayDecisionId(result.pairs)
  except DisplayDecisionError as e:
    result = DisplayDecision(error: e.msg)

proc fileReader*(roots: openArray[string]): PublishedRead =
  ## A `PublishedRead` over a tree on disk: the first of `roots` that holds the
  ## object answers (a delta's output, then its base). Empty roots are skipped.
  var rs: seq[string]
  for r in roots:
    if r.len > 0: rs.add r
  result = proc (rel: string): tuple[found: bool, node: JsonNode, error: string] =
    for r in rs:
      let p = r & "/" & rel
      if fileExists(p):
        try: return (true, parseJson(readFile(p)), "")
        except CatchableError as e: return (true, nil, p & ": " & e.msg)
    (false, nil, "")
