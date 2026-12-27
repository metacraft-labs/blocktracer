## A transaction's trace record: the version it is stored under, and what it adds to the
## transaction's facts (Static-Site-Architecture.md §2.3b).
##
## A record is `/d/{chain}/ts/{version}/{shard}/{tx}.json`. The generation root names the
## version of the whole layer. A transaction whose record changed after it was published has a
## version of its own instead, which its state entry names (`traceVersion`), so one late trace
## does not write every record of the chain again.
##
## The facts are immutable and are published before a transaction is recorded, or recorded
## again. What the replay established then stands in the record: `replay` (its figures) and
## `codeEdges` (the contracts it ran). Every reader takes them from there, through `withReplay`,
## because the address of the trace is derived from those contracts.
##
## `recordedIn` is the block the trace was recorded in, where that is not the block the facts
## name. A trace's address names neither, so this is how a publish knows whose recording it is.

import std/[json, strutils]
import ./sha256

const OwnVersionPrefix* = "c-"

proc ownVersionOf*(record: string): string =
  ## The version of a record that has one of its own: its content's name, so the bytes stored
  ## under it are never other ones.
  OwnVersionPrefix & sha256Hex(record)[0 ..< 32]

proc traceVersionOf*(state: JsonNode, layerVersion: string): string =
  ## The version `state`, a transaction's state entry, reads its record at: its own, or the
  ## layer's when it names none (or there is no entry).
  result = (if state != nil and state.kind == JObject: state{"traceVersion"}.getStr else: "")
  if result.len == 0: result = layerVersion

proc addReplay*(record, servedFacts, facts: JsonNode) =
  ## Put into `record` what `facts`, the row as it is now, say of the replay and the facts
  ## already served do not. `replay` is null when the served ones have figures the row lost.
  let was = servedFacts{"native"}{"replay"}
  let now = facts{"native"}{"replay"}
  if was != now: record["replay"] = (if now == nil: newJNull() else: now)
  if servedFacts{"codeEdges"} != facts{"codeEdges"}:
    record["codeEdges"] = (if facts{"codeEdges"} == nil: newJArray() else: facts["codeEdges"])

proc servedBlock*(servedFacts: JsonNode): string =
  ## The block the facts already served of a transaction name; "" when none are served, or on a
  ## chain whose transactions are not ordered by block.
  (if servedFacts != nil: servedFacts{"order"}{"block"}.getStr else: "")

proc recordedBlock*(record: JsonNode, factsBlock: string): string =
  ## The block the trace of `record` was recorded in.
  result = record{"recordedIn"}.getStr
  if result.len == 0: result = factsBlock

proc addRecordedBlock*(record: JsonNode, factsBlock, recordedIn: string) =
  ## Say in `record` where its trace was recorded, when the facts name another block.
  if recordedIn.len > 0 and factsBlock.len > 0 and recordedIn != factsBlock:
    record["recordedIn"] = %recordedIn

proc fitsTrace*(record: JsonNode, recorderId, recorderBuild, sourceDecision: string): bool =
  ## Whether `record` is one of a trace by this recorder under this source decision (""
  ## when it admits no source): the parts of the trace's address that a record states.
  if record == nil or record.kind != JObject or
     record{"sourceDecision"}.getStr != sourceDecision: return false
  proc fits(e: JsonNode): bool =
    e != nil and e.kind == JObject and e{"availability"}.getStr in ["ready", "divergent"] and
      e{"recorder"}{"id"}.getStr == recorderId and e{"recorder"}{"build"}.getStr == recorderBuild
  if fits(record{"trace"}): return true
  if record{"executions"} != nil and record["executions"].kind == JArray:
    for e in record["executions"]:
      if fits(e): return true

proc addsReplay*(record: JsonNode): bool =
  ## Whether `record` says of the replay what the facts do not.
  record != nil and record.kind == JObject and (record.hasKey("replay") or record.hasKey("codeEdges"))

proc withReplay*(facts, record: JsonNode): JsonNode =
  ## `facts` as a reader takes them: with the record's `replay` and `codeEdges` in place of
  ## their own, where it has them. `facts` itself when it has neither.
  if facts == nil or facts.kind != JObject or not addsReplay(record): return facts
  result = facts.copy
  if record.hasKey("codeEdges"): result["codeEdges"] = record["codeEdges"]
  if record.hasKey("replay"):
    if result{"native"} == nil or result["native"].kind != JObject: result["native"] = newJObject()
    if record["replay"].kind == JNull:
      if result["native"].hasKey("replay"): result["native"].delete("replay")
    else: result["native"]["replay"] = record["replay"]
