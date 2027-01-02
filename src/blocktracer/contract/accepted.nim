## The accepted-generations record, `d/<chain>/accepted.json` (Rendering-And-Delivery
## §4.2b): which of a chain's generations passed validation in full.
##
## A generation root carries no seal and no "validated" mark, no object lists earlier
## generations, and the store keeps `/d` indefinitely, so the presence of a directory
## under `d/<chain>/g/` says nothing about whether the generation in it was ever
## validated, is complete, or meets the schema floor. This record is what says so. It
## is append-only and hash-chained, and `current.json` carries its head
## (`acceptedHead`), so a rewritten, reordered or truncated record, or a root replaced
## after it was accepted, is detectable against the head that current.json records.
##
## This module is PURE: the format, the hashes and the checks. The one writer is the
## publisher's (`publish/publisher.appendAccepted`), and the reader that judges a tree
## against the record is the validator.
##
## ```
## genesis(chain) = "sha256:" ‖ hex(SHA-256("blocktracer/accepted-generations/v1\n" ‖ chain ‖ "\n"))
## entryHash(e)   = "sha256:" ‖ hex(SHA-256("blocktracer/accepted-entry/v1\n" ‖ chain ‖ "\n" ‖
##                    e.generation ‖ "\n" ‖ decimal(e.artifactSchemaVersion) ‖ "\n" ‖
##                    e.rootSha256 ‖ "\n" ‖ e.validatedUnder ‖ "\n" ‖ e.prev ‖ "\n"))
## ```
##
## `validatedUnder` names the validator rule set the generation passed
## (`validator.ValidationRules`). It is inside the hash, so it cannot be changed
## after the fact, and a validator with more rules than the one that accepted an
## entry can tell the entry was not judged under them.
##
## The first entry's `prev` is `genesis(chain)` and each later entry's `prev` is the
## previous entry's `entryHash`; the head is the last entry's `entryHash`.

import std/[json, strutils]
import ./sha256
import ./version

const
  AcceptedFormat* = "blocktracer/accepted-generations/v1"
    ## The record's `format` member, and the genesis preimage's tag.
  AcceptedEntryTag = "blocktracer/accepted-entry/v1"
    ## The entry-hash preimage's tag.

  ValidationRules* = "blocktracer/validation-rules/tree-v1"
    ## WHAT A RECEIPT, AND SO AN ACCEPTED ENTRY, VOUCHES FOR: the rule set the
    ## validator applied to the generation. `tree-v1` is the data-plane walk of the
    ## generation the chain pointer names (its root, every map and every object they
    ## reach, the chain's published source bundles). It does NOT include rules that
    ## judge an entry page against the data plane, so an entry made under it says
    ## nothing about the pages rendered from that generation. The checks of an
    ## uploaded tree's own files judge an upload, not a generation, and are not part of
    ## it either. A later rule set gets a new name, so an entry made under this one
    ## stays valid and is told apart (`AcceptedEntry.validatedUnder`).

  KnownValidationRules* = [ValidationRules]
    ## The rule sets an entry may be made under. Any other is refused, by the writer
    ## and by the validator alike (`entryWhyNot`): fail closed.

  MinArtifactSchemaVersion* = ArtifactSchemaVersion
    ## THE SCHEMA FLOOR of an accepted generation: the `artifactSchemaVersion` the
    ## client derives trace addresses under (`contract/version`). The validator's walk
    ## refuses a trace of a generation whose root states any other version, so a
    ## generation below it is not readable and is never accepted.

  EntryMembers = ["generation", "artifactSchemaVersion", "rootSha256",
                       "validatedUnder", "prev"]
    ## Every member an entry has. Any other member would sit outside the hash, so an
    ## entry carrying one is refused (`parseAccepted`).

type
  AcceptedEntry* = object
    generation*: string
    artifactSchemaVersion*: int
    rootSha256*: string   ## "sha256:<hex>" over the exact published root bytes
    validatedUnder*: string
      ## The validator rule set the generation passed (see the module header).
    prev*: string         ## the previous entry's hash, or `genesis(chain)`

  AcceptedRecord* = object
    chain*: string
    entries*: seq[AcceptedEntry]

  AcceptedError* = object of CatchableError

proc acceptedPath*(chain: string): string =
  ## Where a chain's record is published.
  "d/" & chain & "/accepted.json"

proc rootPath*(chain, generation: string): string =
  ## The generation root the record's digest is taken over.
  "d/" & chain & "/g/" & generation & "/root.json"

proc rootDigest*(rootBytes: string): string =
  ## `rootSha256` for the exact bytes of a published generation root.
  "sha256:" & sha256Hex(rootBytes)

proc isRootDigest*(s: string): bool =
  ## Whether `s` has the form of `rootDigest`: "sha256:" and 64 lowercase hex digits.
  s.len == 7 + 64 and s.startsWith("sha256:") and
    s[7 .. ^1].allCharsInSet({'0' .. '9', 'a' .. 'f'})

proc entryWhyNot*(generation: string, artifactSchemaVersion: int,
                  rootSha256, validatedUnder: string, declaredVersion: int): string =
  ## THE ONE RULE for what may be, or stay, an accepted entry, given the
  ## `artifactSchemaVersion` the generation's published root declares (-1: none). ""
  ## when it may; otherwise why not. The writer applies it before appending
  ## (`publisher.acceptGeneration`, the bootstrap) and the validator to every entry of
  ## a published record, so the writer never appends an entry the validator refuses.
  if validatedUnder notin KnownValidationRules:
    return "lists generation '" & generation & "' as validated under '" &
      validatedUnder & "', a rule set this validator does not know (it knows " &
      KnownValidationRules.join(", ") & ")"
  if artifactSchemaVersion < MinArtifactSchemaVersion:
    return "lists generation '" & generation & "' at artifactSchemaVersion " &
      $artifactSchemaVersion & ", below the schema floor " & $MinArtifactSchemaVersion
  if declaredVersion != artifactSchemaVersion:
    return "lists generation '" & generation & "' at artifactSchemaVersion " &
      $artifactSchemaVersion & ", and its root declares " &
      (if declaredVersion < 0: "none" else: $declaredVersion)
  if not isRootDigest(rootSha256):
    return "lists generation '" & generation & "' with root digest '" & rootSha256 &
      "', which is not \"sha256:\" and 64 lowercase hex digits"
  ""

proc declaredVersionOf*(rootBytes: string): int =
  ## The `artifactSchemaVersion` a generation root's bytes declare, or -1 when they
  ## declare none, declare a non-integer, or are not a JSON object.
  try:
    let rn = parseJson(rootBytes)
    if rn != nil and rn.kind == JObject and rn{"artifactSchemaVersion"} != nil and
       rn{"artifactSchemaVersion"}.kind == JInt:
      return rn["artifactSchemaVersion"].getInt
  except CatchableError: discard
  -1

proc checkField(what, s: string) =
  if s.len == 0 or '\n' in s or '\r' in s:
    raise newException(AcceptedError, what & " '" & s.escape &
      "' is empty or holds a line break, so it cannot enter the hash preimage")

proc genesis*(chain: string): string =
  ## The `prev` of a chain's first entry. Per chain, so an entry cannot be moved from
  ## one chain's record to another's with its links intact.
  checkField("chain", chain)
  "sha256:" & sha256Hex(AcceptedFormat & "\n" & chain & "\n")

proc entryHash*(chain: string, e: AcceptedEntry): string =
  ## The canonical hash of one entry (see the module header).
  checkField("chain", chain)
  checkField("generation", e.generation)
  checkField("rootSha256", e.rootSha256)
  checkField("validatedUnder", e.validatedUnder)
  checkField("prev", e.prev)
  "sha256:" & sha256Hex(AcceptedEntryTag & "\n" & chain & "\n" & e.generation & "\n" &
                        $e.artifactSchemaVersion & "\n" & e.rootSha256 & "\n" &
                        e.validatedUnder & "\n" & e.prev & "\n")

proc head*(r: AcceptedRecord): string =
  ## The record's head: its last entry's hash, or "" for an empty record.
  if r.entries.len == 0: "" else: entryHash(r.chain, r.entries[^1])

proc nextEntry*(r: AcceptedRecord, generation: string, artifactSchemaVersion: int,
                rootSha256, validatedUnder: string): AcceptedEntry =
  ## The entry that would follow `r`'s last one.
  AcceptedEntry(generation: generation, artifactSchemaVersion: artifactSchemaVersion,
                rootSha256: rootSha256, validatedUnder: validatedUnder,
                prev: (if r.entries.len == 0: genesis(r.chain) else: r.head))

proc toJson*(r: AcceptedRecord): JsonNode =
  var es = newJArray()
  for e in r.entries:
    es.add %*{"generation": e.generation,
              "artifactSchemaVersion": e.artifactSchemaVersion,
              "rootSha256": e.rootSha256, "validatedUnder": e.validatedUnder,
              "prev": e.prev}
  %*{"format": AcceptedFormat, "chain": r.chain, "entries": es}

proc serialize*(r: AcceptedRecord): string =
  ## The bytes the writer stores. The hashes are over the fields, not these bytes, so
  ## a reader never depends on the formatting.
  r.toJson.pretty & "\n"

proc parseAccepted*(data, chain: string): tuple[record: AcceptedRecord, error: string] =
  ## Parse a stored record for `chain`. Shape only: links are `verifyChain`'s.
  var n: JsonNode
  try: n = parseJson(data)
  except CatchableError as e: return (AcceptedRecord(), "not JSON: " & e.msg)
  if n.kind != JObject: return (AcceptedRecord(), "not a JSON object")
  if n{"format"}.getStr != AcceptedFormat:
    return (AcceptedRecord(), "format is '" & n{"format"}.getStr & "', expected '" &
            AcceptedFormat & "'")
  if n{"chain"}.getStr != chain:
    return (AcceptedRecord(), "names chain '" & n{"chain"}.getStr & "', and it is " &
            chain & "'s record")
  let es = n{"entries"}
  if es == nil or es.kind != JArray: return (AcceptedRecord(), "has no entries list")
  result.record.chain = chain
  # A member's kind is read only through `kindOf`: an absent member is nil, and is
  # reported like a member of the wrong kind.
  proc kindOf(e: JsonNode, member: string): JsonNodeKind =
    let m = e{member}
    if m == nil: JNull else: m.kind
  for i, e in es.getElems:
    if e == nil or e.kind != JObject or kindOf(e, "generation") != JString or
       kindOf(e, "artifactSchemaVersion") != JInt or kindOf(e, "rootSha256") != JString or
       kindOf(e, "validatedUnder") != JString or kindOf(e, "prev") != JString:
      return (AcceptedRecord(), "entry " & $i & " lacks a string generation, " &
              "rootSha256, validatedUnder or prev, or an integer artifactSchemaVersion")
    for k in e.keys:
      if k notin EntryMembers:
        return (AcceptedRecord(), "entry " & $i & " carries a member '" & k &
                "' that is outside the entry's hash")
    result.record.entries.add AcceptedEntry(
      generation: e["generation"].getStr,
      artifactSchemaVersion: e["artifactSchemaVersion"].getInt,
      rootSha256: e["rootSha256"].getStr, validatedUnder: e["validatedUnder"].getStr,
      prev: e["prev"].getStr)

proc verifyChain*(r: AcceptedRecord): tuple[hashes: seq[string], error: string] =
  ## Recompute every entry's hash and check every `prev` link and that no generation
  ## is listed twice. `hashes[i]` is entry `i`'s hash.
  var seen: seq[string]
  var prev = ""
  try: prev = genesis(r.chain)
  except AcceptedError as e: return (@[], e.msg)
  for i, e in r.entries:
    if e.prev != prev:
      return (result.hashes, "entry " & $i & " (generation '" & e.generation &
              "') links to " & e.prev & ", and the entry before it hashes to " & prev &
              ": an entry was changed, removed or reordered")
    if e.generation in seen:
      return (result.hashes, "generation '" & e.generation & "' is listed twice")
    seen.add e.generation
    try: prev = entryHash(r.chain, e)
    except AcceptedError as x: return (result.hashes, "entry " & $i & ": " & x.msg)
    result.hashes.add prev

proc mergeAppend*(stored: AcceptedRecord, proposed: AcceptedRecord):
    tuple[record: AcceptedRecord, error: string] =
  ## THE APPEND-ONLY RULE. `proposed` may be written over `stored` only when
  ## `stored`'s entries are an exact prefix of `proposed`'s and `proposed`'s chain
  ## verifies. Anything else (an entry rewritten, removed or reordered) is refused.
  if stored.chain != proposed.chain:
    return (stored, "the proposed record is for chain '" & proposed.chain &
            "', the stored one for '" & stored.chain & "'")
  if proposed.entries.len < stored.entries.len:
    return (stored, "the proposed record has " & $proposed.entries.len &
            " entries and the stored one " & $stored.entries.len &
            ": a record is never shortened")
  for i, e in stored.entries:
    if proposed.entries[i] != e:
      return (stored, "the proposed record differs from the stored one at entry " &
              $i & " (generation '" & e.generation & "'): stored entries are never " &
              "rewritten or reordered")
  let v = verifyChain(proposed)
  if v.error.len > 0: return (stored, "the proposed record does not verify: " & v.error)
  (proposed, "")
