## The display decision of one transaction, read from the published tree
## (Trace-Artifacts.md §2.1a).
##
## Which classes' source may be shown is an input of `traceArtifactId`, and three
## parties compute it: the producers that write a trace, the validator that checks
## the tree, and the client that derives the trace's address. Each reads the same
## published `/src` pointers through this one function, with its own `read`, so the
## address one writes is the address the others derive. Each class is decided by
## `source_display.admissionOf`, the one admission every reader of a pointer uses.
##
## Kept out of `source_display.nim`, which imports only the standard library's
## backend-neutral modules: this one hashes (`contract/ids`) and reads files.

import std/[json, os]

import ./source_display
from ./rebuild_records import insideTreePath
import ../contract/ids

export DisplayDecisionPair, DisplayDecisionError, PublishedRead

type
  DisplayDecision* = object
    ## A transaction's `displayDecisionId` (Trace-Artifacts.md §2.1a), or why it
    ## could not be computed.
    id*: string                       ## `sha256:…`; empty when `error` is set
    pairs*: seq[DisplayDecisionPair]  ## the admitted classes, as found
    error*: string

proc decisionFromPointers*(chain: string, codeHashes: openArray[string],
                           judged, syntheticGeneration: bool,
                           read: PublishedRead): DisplayDecision =
  ## THE display decision of a transaction whose code hashes are `codeHashes`: the
  ## classes `source_display.admissionOf` admits from their
  ## `/src/{chain}/{codeHash}/current.json` pointers and, where the rule judges the
  ## chain, the bundles those name. The producers, the validator and the client all
  ## call this, each with its own `read`, so the address one of them writes is the
  ## address the others derive.
  ##
  ## An absent pointer and a withdrawal admit nothing. A pointer `admissionOf`
  ## refuses, or an object that is present and unreadable, is an error rather than
  ## a guess: a guess would address the trace under a decision nobody published.
  var seen: seq[string]
  for cls in codeHashes:
    if cls.len == 0 or cls in seen: continue
    seen.add cls
    let a = admissionOf(chain, cls, judged, syntheticGeneration, read)
    if a.error.len > 0: return DisplayDecision(error: a.error)
    if a.admitted: result.pairs.add (codeHash: cls, sourceBundleId: a.sourceBundleId)
  try:
    result.id = deriveDisplayDecisionId(result.pairs)
  except DisplayDecisionError as e:
    result = DisplayDecision(error: e.msg)

proc fileReader*(roots: openArray[string]): PublishedRead =
  ## A `PublishedRead` over a tree on disk: the first of `roots` that holds the
  ## object answers (a delta's output, then its base). Empty roots are skipped. A path that is not
  ## below the tree is an error, like an object that is there and cannot be read.
  var rs: seq[string]
  for r in roots:
    if r.len > 0: rs.add r
  result = proc (rel: string): tuple[found: bool, node: JsonNode, error: string,
                                     data: string] =
    if not insideTreePath(rel): return (true, nil, "'" & rel & "' is not a path below the tree", "")
    for r in rs:
      let p = r & "/" & rel
      if fileExists(p):
        var data = ""
        try:
          data = readFile(p)
          return (true, parseJson(data), "", data)
        except CatchableError as e: return (true, nil, p & ": " & e.msg, data)
    (false, nil, "", "")
