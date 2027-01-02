## The accepted-generations bootstrap (Rendering-And-Delivery §4.2b): the one-time,
## recorded step that writes the first entries of each chain's record for a store
## that predates the record.
##
## A store published before the record existed holds generations nothing has
## accepted, and the publisher appends nothing to such a chain's record until this
## bootstrap has written its first entry (`publisher`, `acceptDeferredToBootstrap`).
## This module is that bootstrap's logic; the command line is
## `blocktracer_accept_generations.nim`.
##
## * `planBootstrap` is READ-ONLY. Over a LOCAL tree (a snapshot of the store) it
##   validates each chain's CURRENT generation in full with the validator
##   (`validateGenerationRun`), and returns its result, the record it would write,
##   with hashes, and the head `current.json` would get. Older generations are not
##   planned: nothing in this validator's rule set (`validator.ValidationRules`) says
##   which of them a page still needs, so none is accepted by the bootstrap. A tree it
##   cannot plan (no `d/`, no registry, no chain, a chain whose `current.json` is
##   missing or names no generation) is refused with a `PublishError` that names what
##   is missing.
## * `applyBootstrap` writes that plan's entries, for the generations that passed,
##   through the publisher's ONE append-only writer (`publisher.appendAccepted`), then
##   `current.json`'s `acceptedHead` by compare-and-set. It refuses when a record
##   already exists unless it equals the plan exactly, when the store's roots are not
##   the bytes the plan judged, and when the store's pointer has moved.

import std/[algorithm, json, os, sequtils, strutils, tables]
import ../validator
import ../contract/accepted
import ../contract/version
import ./objectstore
import ./publisher

type
  PlanRow* = object
    chain*, generation*: string
    current*: bool                 ## the generation the chain pointer names
    passed*: bool                  ## validated in full with no finding and no gap
    findings*: seq[string]         ## the findings and NOT MEASURED lines, when not
    rootSha256*: string
    artifactSchemaVersion*: int    ## the root's own; -1 when it declares none

  ChainPlan* = object
    chain*, currentGeneration*: string
    rows*: seq[PlanRow]
    record*: AcceptedRecord        ## what `applyBootstrap` would write
    head*: string                  ## the `acceptedHead` current.json would get

  BootstrapPlan* = object
    chains*: seq[ChainPlan]

proc declaredSchemaVersion(rootBytes: string): tuple[version: int, error: string] =
  ## The `artifactSchemaVersion` a generation root declares, or -1 when it declares
  ## none or not an integer. `error` is set when the bytes are not a JSON object.
  result.version = -1
  try:
    let rn = parseJson(rootBytes)
    if rn == nil or rn.kind != JObject:
      result.error = "not a JSON object"
      return
    let asv = rn{"artifactSchemaVersion"}
    if asv != nil and asv.kind == JInt: result.version = asv.getInt
  except CatchableError as e:
    result.error = "not JSON: " & e.msg

proc plannablePointers(tree: string): Table[string, string] =
  ## Per chain under `tree/d`, the generation its `current.json` names, after
  ## checking that the tree can be planned at all. Raises `PublishError`, naming
  ## the object, when it cannot: the plan judges every generation against the
  ## tree's own registry and starts from each chain's pointer, so a tree without
  ## either is refused rather than planned in part.
  let registryRel = "registry/chains.v" & $ContractVersion & ".json"
  if not dirExists(tree / "d"):
    raise newException(PublishError, "the tree " & tree & " has no d/ data plane; " &
      "there is nothing to plan")
  if not fileExists(tree / registryRel):
    raise newException(PublishError, "the tree " & tree & " has no " & registryRel &
      ": every generation is judged against the chain's registry row, so a tree " &
      "without the registry cannot be planned. Plan over a snapshot that carries it")
  for k in walkDir(tree / "d"):
    if k.kind != pcDir: continue
    let chain = extractFilename(k.path)
    let rel = "d/" & chain & "/current.json"
    if not fileExists(tree / rel):
      raise newException(PublishError, rel & " is missing: the chain's pointer names " &
        "its current generation, and the plan starts from it")
    var gen = ""
    try:
      let n = parseJson(readFile(tree / rel))
      if n != nil and n.kind == JObject and n{"generation"} != nil and
         n{"generation"}.kind == JString:
        gen = n{"generation"}.getStr
    except CatchableError as e:
      raise newException(PublishError, rel & " is not JSON: " & e.msg)
    # A generation id is one path segment and one line: it names a directory and
    # enters the record's hash preimage.
    if gen.len == 0 or gen in [".", ".."] or
       gen.contains({'/', '\\', '\n', '\r', '\0'}):
      raise newException(PublishError, rel & " names no generation: it must be a " &
        "JSON object whose 'generation' is a non-empty generation id")
    result[chain] = gen
  if result.len == 0:
    raise newException(PublishError, "the tree " & tree & " has no chain under d/; " &
      "there is nothing to plan")

proc planBootstrap*(tree: string): BootstrapPlan =
  ## The plan over the local tree `tree`. Reads only. Raises `PublishError` with a
  ## named reason when the tree cannot be planned (`plannablePointers`).
  let currents = plannablePointers(tree)
  var chains: seq[string]
  for c in currents.keys: chains.add c
  chains.sort()
  for chain in chains:
    var cp = ChainPlan(chain: chain, currentGeneration: currents[chain],
                       record: AcceptedRecord(chain: chain))
    let gen = cp.currentGeneration
    var row = PlanRow(chain: chain, generation: gen, current: true,
                      artifactSchemaVersion: -1)
    let rootFile = tree / rootPath(chain, gen)
    if not fileExists(rootFile):
      row.findings.add rootPath(chain, gen) & ": the generation has no root"
    else:
      let bytes = readFile(rootFile)
      row.rootSha256 = rootDigest(bytes)
      let declared = declaredSchemaVersion(bytes)
      row.artifactSchemaVersion = declared.version
      if declared.error.len > 0:
        row.findings.add rootPath(chain, gen) & ": " & declared.error
      let rep = validateGenerationRun(tree, chain, gen)
      for f in rep.findings: row.findings.add f.errorLine
      for f in rep.notMeasured: row.findings.add "NOT MEASURED " & f.errorLine
      if declared.error.len == 0 and row.artifactSchemaVersion < MinArtifactSchemaVersion:
        row.findings.add (if row.artifactSchemaVersion < 0:
          "the root declares no artifactSchemaVersion"
        else: "artifactSchemaVersion " & $row.artifactSchemaVersion) &
          ", and a generation is accepted only at the floor " &
          $MinArtifactSchemaVersion & " or above"
    row.passed = row.findings.len == 0
    # A chain or generation id that cannot enter the record's hash preimage is a
    # refusal of the plan, named, not an escaping error.
    try:
      if row.passed:
        cp.record.entries.add cp.record.nextEntry(gen, row.artifactSchemaVersion,
                                                  row.rootSha256, ValidationRules)
      cp.head = cp.record.head
    except AcceptedError as e:
      raise newException(PublishError, "chain '" & chain & "' generation '" & gen &
        "' cannot be recorded: " & e.msg)
    cp.rows.add row
    result.chains.add cp

proc render*(plan: BootstrapPlan): seq[string] =
  ## The plan as the lines `--plan` prints and `--apply` logs.
  for cp in plan.chains:
    result.add "chain " & cp.chain & " (current generation '" &
      cp.currentGeneration & "')"
    for r in cp.rows:
      result.add "  generation '" & r.generation & "'" &
        (if r.current: " [current]" else: "") & ": " &
        (if r.passed: "PASSED" else: "FAILED, not written")
      for f in r.findings: result.add "    - " & f
    let hashes = verifyChain(cp.record).hashes
    for i, e in cp.record.entries:
      result.add "  would write entry " & $i & ": generation '" & e.generation &
        "' artifactSchemaVersion " & $e.artifactSchemaVersion & " rootSha256 " &
        e.rootSha256 & " validatedUnder " & e.validatedUnder & " prev " & e.prev & " -> hash " & hashes[i]
    result.add "  " & acceptedPath(cp.chain) & ": " & $cp.record.entries.len &
      " entr" & (if cp.record.entries.len == 1: "y" else: "ies")
    result.add "  current.json acceptedHead would be: " &
      (if cp.head.len > 0: cp.head else: "(none: nothing passed)")

proc applyBootstrap*(store: ObjectStore, plan: BootstrapPlan, log: var seq[string]) =
  ## Write `plan` to `store`. Raises `PublishError` on any refusal; what was written
  ## before a refusal is in `log`.
  for cp in plan.chains:
    if cp.record.entries.len == 0:
      log.add cp.chain & ": nothing passed; nothing written"
      continue
    if not cp.rows.anyIt(it.current and it.passed):
      raise newException(PublishError, cp.chain & ": the current generation '" &
        cp.currentGeneration & "' did not pass; refusing to bootstrap a record whose " &
        "head the pointer would not be able to name")
    # The store's roots must be the bytes the plan judged.
    for e in cp.record.entries:
      let (bytes, ok) = store.get(rootPath(cp.chain, e.generation))
      if not ok or rootDigest(bytes) != e.rootSha256:
        raise newException(PublishError, cp.chain & ": the store's " &
          rootPath(cp.chain, e.generation) & " is not the root the plan validated " &
          "(the snapshot is stale or the store changed); nothing written")
    # THE POINTER FIRST, before anything is written: it must still name the
    # generation the plan judged, and any head it records must be the plan's.
    let ck = "d/" & cp.chain & "/current.json"
    let (data, outcome, etag) = store.fetchTagged(ck)
    if outcome != foFound:
      raise newException(PublishError, cp.chain & ": cannot read " & ck & "; nothing written")
    var g, priorHead = ""
    try:
      let pn = parseJson(data)
      if pn.kind == JObject:
        g = pn{"generation"}.getStr
        if pn{"acceptedHead"} != nil: priorHead = $pn["acceptedHead"]
        if pn{"acceptedHead"} != nil and pn["acceptedHead"].kind == JString:
          priorHead = pn["acceptedHead"].getStr
    except CatchableError: discard
    if g != cp.currentGeneration:
      raise newException(PublishError, cp.chain & ": the store's pointer names '" & g &
        "' and the plan was made at '" & cp.currentGeneration & "'; re-plan. Nothing written")
    if priorHead.len > 0 and priorHead != cp.head:
      raise newException(PublishError, cp.chain & ": " & ck & " already records " &
        "acceptedHead " & priorHead & ", which the plan does not produce (" & cp.head &
        "): a record existed. Nothing written; restore it rather than bootstrap anew")
    let (stored, present, _) = storedAccepted(store, cp.chain)
    if present:
      if stored.entries != cp.record.entries:
        raise newException(PublishError, acceptedPath(cp.chain) & " already exists " &
          "and differs from the plan; the bootstrap writes a record only once")
      log.add cp.chain & ": " & acceptedPath(cp.chain) & " already equals the plan"
    else:
      discard appendAccepted(store, cp.record)
      log.add cp.chain & ": wrote " & acceptedPath(cp.chain) & " with " &
        $cp.record.entries.len & " entries, head " & cp.head
    # Then the pointer's head, by compare-and-set against the bytes checked above.
    let updated = withAcceptedHead(data, cp.head)
    if updated == data:
      log.add cp.chain & ": " & ck & " already records head " & cp.head
    elif store.putIfMatch(ck, updated, etag):
      log.add cp.chain & ": " & ck & " now records acceptedHead " & cp.head
    else:
      raise newException(PublishError, cp.chain & ": " & ck & " changed while the " &
        "bootstrap ran; the record is written, re-run --apply to record its head")
