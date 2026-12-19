## chain/snapshot_format.nim
##
## The reader's half of the snapshot's version policy — Data-Contract.md §5.2.
##
## ## Why this file reads bytes instead of declaring a string
##
## For the reason `refusal_reasons.nim` beside it gives, and the cost here is the
## same shape. The producer's half is `tools/chain/lib/snapshot-format.mjs`; both
## halves read `tools/chain/snapshot-format.json`, this one with `staticRead` at
## COMPILE time, so a token added there is readable here without anybody
## remembering to copy it and a malformed policy fails the BUILD rather than
## producing a gate that waves everything through.
##
## The gate was previously a bare `!=` against a literal in `ingest.nim`, with
## the same literal spelled at four producers, two consumers, one test helper and
## three committed fixtures. What that arrangement cannot express is precisely
## what happened: `refusalReason` became MANDATORY on every untraced row while
## every one of those ten sites went on saying `@1`, so the token named two
## incompatible shapes and nothing in an artifact could say which it was.
##
## ## What `@2` is, and what the reader does with `@1`
##
## `@2` requires `transactions[].refusalReason` on every untraced row. `@1` left
## it optional, and this reader is the one that treated it as optional — which is
## why the bump is not cosmetic and also why `@1` stays readable: the only member
## `@2` adds is one this side already tolerated the absence of.
##
## §3's rule is that a version the reader does not support is refused BY NAME
## rather than misread, and §5.2's that an unknown token is never partially read.
## `@1` is neither unknown nor partially read — it is enumerated in `readable`
## and every member of it is consumed. What changes is that on `@2` the reader
## ENFORCES the member, which is what makes the token a checkable statement about
## the tree rather than a label on it.
##
## ## What `@3` is
##
## `@2`'s members plus §5.3's four producer-stated facts (Data-Contract.md
## §5.2a, Chain-Producer-Contract CPC-7), so a producer can tell what it owes
## from the token alone. The reader refuses a `@3` short of one, naming the
## member and the rule. It refuses an `@1`/`@2` short of one too, as it did
## before `@3` existed: the published contract has no "not stated" form, and
## inventing one is a separate design (operator ruling 2026-12-19).
##
## ## What `@4` is
##
## `@3`'s members plus ONE PROHIBITION (Data-Contract.md §5.2a, Aztec-Live-Chain-
## Replay L6): no row carries `outcome` or `refusalReason` `not-first-in-block`,
## the member retired once the runtime replays a transaction at any index of its
## block. The prohibition is `retiredValues` in the policy file, and the reader
## refuses a `@4` row carrying one, naming the row and the rule
## (S5-NOT-FIRST-IN-BLOCK-RETIRED). `@1`–`@3` rows carrying it are read whole:
## the outcome stays in the untraced population for exactly that reason.
##
## ## The outcome partition is here because the gate needs it
##
## "Every untraced row carries a reason" is only checkable against a definition
## of untraced, and the three populations are not interchangeable: a traced row
## must carry NO reason id, an untraced one must carry one, and a chain-absent
## row (Aztec's private half) must carry a SENTENCE and no id at all. The
## producer side reads the same three lists out of the same file.

import std/[json, strutils]

const snapshotFormatJson = staticRead("../../../tools/chain/snapshot-format.json")

const StatedFactMembers* = [
  "provenance.recorder", "provenance.prestateStrategy",
  "transactions[].cost", "transactions[].executions"]
  ## §5.3's producer-stated facts, spelled as `mandatoryMembers` spells them.
  ## Data-Contract.md §5.2a: required from `blocktracer/chain-snapshot@3` on.

const RetirableMembers* = ["transactions[].outcome", "transactions[].refusalReason"]
  ## The two row members a token may prohibit a value of (`retiredValues`).

type
  RetiredValue* = object
    member*: string   ## one of `RetirableMembers`
    value*: string    ## the prohibited value
    rule*: string     ## the §5 rule a refusal of it cites

  SnapshotFormatPolicy* = object
    current*: string             ## the token a producer in this tree writes
    readable*: seq[string]       ## every token this build can read, in order
    mandatoryRefusalReason*: seq[string]
      ## the tokens on which `transactions[].refusalReason` is required
    mandatoryStatedFacts*: seq[string]
      ## the tokens on which §5.3's stated facts are required (`@3` on, CPC-7)
    traced*: seq[string]
    untraced*: seq[string]
    chainAbsent*: seq[string]
    retiredTokens*: seq[string]
      ## parallel to `retired`: the token each list belongs to
    retired*: seq[seq[RetiredValue]]
      ## per readable token, the values it prohibits (`@4`: `not-first-in-block`)

proc parseSnapshotFormat(): SnapshotFormatPolicy =
  let doc = parseJson(snapshotFormatJson)
  if doc{"format"}.getStr != "blocktracer/snapshot-format@1":
    raise newException(ValueError,
      "tools/chain/snapshot-format.json declares format '" &
      doc{"format"}.getStr & "', and this module only knows " &
      "blocktracer/snapshot-format@1. A half-read version gate is no gate.")
  result.current = doc{"current"}.getStr
  if result.current.len == 0:
    raise newException(ValueError,
      "tools/chain/snapshot-format.json names no `current` token.")
  for t in doc{"readable"}.getElems:
    let s = t.getStr
    if s.len == 0:
      raise newException(ValueError, "an empty token in `readable`")
    result.readable.add s
  if result.readable.len == 0:
    raise newException(ValueError,
      "tools/chain/snapshot-format.json lists no readable tokens. An empty list " &
      "would refuse every snapshot ever written, including this tree's own.")
  if result.current notin result.readable:
    raise newException(ValueError,
      "tools/chain/snapshot-format.json: `current` is '" & result.current &
      "' and it is not in `readable`. A tree that cannot read what it writes is " &
      "not a version policy.")
  let mandatory = doc{"mandatoryMembers"}
  if mandatory == nil or mandatory.kind != JObject:
    raise newException(ValueError,
      "tools/chain/snapshot-format.json declares no `mandatoryMembers`. Without " &
      "it the tokens differ by nothing a reader can check, which is the state " &
      "this file exists to end.")
  for tok in result.readable:
    let members = mandatory{tok}
    if members == nil or members.kind != JArray:
      raise newException(ValueError,
        "tools/chain/snapshot-format.json: readable token '" & tok &
        "' has no `mandatoryMembers` entry. A token whose requirements are " &
        "unstated is a token whose gate cannot be written — state the empty " &
        "list deliberately.")
    var listedFacts: seq[string]
    for m in members.getElems:
      if m.getStr == "transactions[].refusalReason":
        result.mandatoryRefusalReason.add tok
      if m.getStr in StatedFactMembers:
        listedFacts.add m.getStr
    # THE FOUR FACTS ARE ONE SET. A token that required the recorder but not
    # the execution partition would promise a snapshot whose trace addresses
    # still could not be derived, so a policy listing some of them fails the
    # BUILD — the producer half (`lib/snapshot-format.mjs`) refuses the same
    # file for the same reason when it loads.
    if listedFacts.len == StatedFactMembers.len:
      result.mandatoryStatedFacts.add tok
    elif listedFacts.len > 0:
      raise newException(ValueError,
        "tools/chain/snapshot-format.json: readable token '" & tok &
        "' lists " & listedFacts.join(", ") & " of §5.3's stated facts and not " &
        "the rest. The four are one set: list all of them or none.")
  let outcomes = doc{"outcomes"}
  if outcomes == nil or outcomes.kind != JObject:
    raise newException(ValueError,
      "tools/chain/snapshot-format.json declares no `outcomes` partition.")
  for (group, dest) in [("traced", 0), ("untraced", 1), ("chainAbsent", 2)]:
    let arr = outcomes{group}
    if arr == nil or arr.kind != JArray or arr.len == 0:
      raise newException(ValueError,
        "tools/chain/snapshot-format.json: outcome population '" & group &
        "' is missing or empty. An empty population makes every claim over it " &
        "vacuously true, which is the shape of green this whole campaign is about.")
    for o in arr.getElems:
      case dest
      of 0: result.traced.add o.getStr
      of 1: result.untraced.add o.getStr
      else: result.chainAbsent.add o.getStr
  # ── WHAT EACH TOKEN PROHIBITS (`@4`'s retired member) ─────────────────────
  #
  # Stated for every readable token, empty where nothing is retired, for
  # `mandatoryMembers`' reason: an unstated prohibition cannot be told from a
  # forgotten one. The producer half refuses the same malformed file at load.
  let retiredTable = doc{"retiredValues"}
  if retiredTable == nil or retiredTable.kind != JObject:
    raise newException(ValueError,
      "tools/chain/snapshot-format.json declares no `retiredValues`. State an " &
      "empty list per token deliberately.")
  for tok in result.readable:
    let list = retiredTable{tok}
    if list == nil or list.kind != JArray:
      raise newException(ValueError,
        "tools/chain/snapshot-format.json: readable token '" & tok &
        "' has no `retiredValues` entry. State the empty list deliberately.")
    var vals: seq[RetiredValue]
    for e in list.getElems:
      let rv = RetiredValue(member: e{"member"}.getStr, value: e{"value"}.getStr,
                            rule: e{"rule"}.getStr)
      # ONE RULE, because the reader cites each rule through a compile-time
      # constant (`contract_rules.nim`) and has one for this prohibition. A
      # second retirement under another rule needs its own constant first.
      if rv.member notin RetirableMembers or rv.value.len == 0 or
          rv.rule != "S5-NOT-FIRST-IN-BLOCK-RETIRED":
        raise newException(ValueError,
          "tools/chain/snapshot-format.json: token '" & tok & "' retires an entry " &
          "that names no retirable member, no value or no S5 rule: " & $e)
      vals.add rv
    result.retiredTokens.add tok
    result.retired.add vals

  # THE THREE ARE A PARTITION, and an overlap is a build failure rather than a
  # double-count at run time. An outcome in two populations would make
  # `accountedFor` count it twice and would make "every untraced row carries a
  # reason" both required and forbidden of the same row.
  var seen: seq[string]
  for o in result.traced & result.untraced & result.chainAbsent:
    if o in seen:
      raise newException(ValueError,
        "tools/chain/snapshot-format.json: outcome '" & o & "' appears in more " &
        "than one population. The three are a partition.")
    seen.add o
  # A RETIRED OUTCOME IS STILL AN OUTCOME: older tokens read it, so it stays in
  # its population, and a prohibition on a token no population holds could
  # never fire.
  for vals in result.retired:
    for rv in vals:
      if rv.member == "transactions[].outcome" and rv.value notin seen:
        raise newException(ValueError,
          "tools/chain/snapshot-format.json retires outcome '" & rv.value &
          "', which is in no population.")

const
  SnapshotFormat* = parseSnapshotFormat()
    ## The version policy, read at compile time from the file the producers read.

proc currentSnapshotFormat*(): string = SnapshotFormat.current

proc isReadableSnapshotFormat*(token: string): bool =
  token in SnapshotFormat.readable

proc readableSnapshotFormatList*(): string =
  ## The tokens, for a refusal message. A refusal that names only what it did not
  ## recognise makes the reader go looking; one that also names what it accepts
  ## makes the fix visible from the failure.
  SnapshotFormat.readable.join(" or ")

proc snapshotRequiresRefusalReason*(token: string): bool =
  ## Does this token require a `refusalReason` on every untraced row?
  ##
  ## THE WHOLE CONTENT OF THE `@1` → `@2` BUMP. On `@1` the reader accepts a row
  ## without one, which is the behaviour that let the pre-ING-3 captures be read;
  ## on `@2` an untraced row without one is refused, naming the row. A version
  ## whose only difference a reader does not act on is a label.
  token in SnapshotFormat.mandatoryRefusalReason

proc snapshotRequiresStatedFacts*(token: string): bool =
  ## Does this token PROMISE §5.3's stated facts — `provenance.recorder`
  ## (`id`, `traceSchema`), `provenance.prestateStrategy`, `transactions[].cost`
  ## and `transactions[].executions`?
  ##
  ## True from `@3` on (CPC-7). This is what the token promises, and the reader's
  ## refusal on `@3` cites it. It is NOT whether an older snapshot short of a
  ## fact is read: on `@1`/`@2` the reader refuses such a snapshot by name too,
  ## as it always has (operator ruling 2026-12-19, q-20261219T015711-97a463),
  ## because the published contract has no "not stated" form for any of the
  ## four — a trace address cannot be derived without the recorder and the
  ## execution selector, and the manifest's `prestateStrategy` and the facts'
  ## `cost` and `executions` are required published members.
  token in SnapshotFormat.mandatoryStatedFacts

proc isKnownSnapshotOutcome*(outcome: string): bool =
  ## Is this outcome a member of ANY of the three populations?
  ##
  ## THE FOURTH BUCKET, AND WHY IT HAD TO BE CLOSED. §5.2 says the three
  ## populations are "disjoint by construction", and the build above proves
  ## disjointness — no outcome may appear in two. What nothing proved is
  ## EXHAUSTIVENESS, and the two are different claims: a token in none of the
  ## three is in no population at all, so every rule that ranges over a
  ## population silently declines to fire for it while the rules that range over
  ## every row go on firing. Measured, from outside, by a reader who had only §5:
  ## a row with `outcome: "no-public-execution"`, a `reason` and no
  ## `refusalReason` ingested CLEAN on `@2` — refused by `S5-REASON-REQUIRED`
  ## when the sentence was removed, so the reader did classify it (as untraced,
  ## for the container's purposes) while `S5-REFUSALREASON-REQUIRED` did not fire
  ## for the same row. Two rules disagreeing about one row is the shape of the
  ## defect, and `S5-OUTCOME-CLOSED` is the rule that removes the bucket.
  outcome in SnapshotFormat.traced or outcome in SnapshotFormat.untraced or
    outcome in SnapshotFormat.chainAbsent

proc snapshotOutcomeList*(): string =
  ## Every outcome, grouped by the population it belongs to, for a refusal.
  ##
  ## GROUPED RATHER THAN FLAT, because the grouping is the answer a producer
  ## needs: the fix for an unlisted token is to decide which of the three
  ## statements the row is making, and a flat list of seven words does not say
  ## that any of them are three statements.
  "traced: " & SnapshotFormat.traced.join(", ") &
    "; untraced: " & SnapshotFormat.untraced.join(", ") &
    "; chain-absent: " & SnapshotFormat.chainAbsent.join(", ")

proc isUntracedSnapshotOutcome*(outcome: string): bool =
  outcome in SnapshotFormat.untraced

proc isChainAbsentSnapshotOutcome*(outcome: string): bool =
  outcome in SnapshotFormat.chainAbsent

proc isTracedSnapshotOutcome*(outcome: string): bool =
  outcome in SnapshotFormat.traced

proc snapshotRetiredRule*(token, member, value: string): string =
  ## The §5 rule that refuses `value` in `member` on a row of a `token` snapshot,
  ## or "" when the token does not prohibit it. `@4` prohibits
  ## `not-first-in-block` in both `transactions[].outcome` and
  ## `transactions[].refusalReason` (S5-NOT-FIRST-IN-BLOCK-RETIRED); `@1`–`@3`
  ## prohibit nothing, so their rows carrying it are read whole.
  for i, tok in SnapshotFormat.retiredTokens:
    if tok == token:
      for rv in SnapshotFormat.retired[i]:
        if rv.member == member and rv.value == value: return rv.rule
  ""
