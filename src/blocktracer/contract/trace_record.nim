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

proc firstServedElsewhere*(servedFacts: JsonNode, blockHash: string): bool =
  ## Whether the facts already served of a transaction name another block than `blockHash`,
  ## the one that holds it now. False when none are served.
  servedFacts != nil and servedFacts{"order"}{"block"}.getStr != blockHash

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
