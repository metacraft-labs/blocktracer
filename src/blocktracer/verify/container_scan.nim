## THE ONE DECODER FOR WHAT A PUBLISHED TRACE CONTAINER CARRIES (SEC-962).
##
## Source-Resolution.md §4.4 ("Blocktracer's current list decides") and
## Static-Site-Architecture.md §2.1a: a recording may carry debug data — function
## names, source paths, lines, per-line length tables — only for a class it may
## show, because the published `/t/**/trace.ct` is a static asset whether or not a
## view draws it. This module reads a container with the PINNED trace-format
## library (`codetracer-trace-format-nim`, the flake's `codetracer-trace-format-nim`
## input, `$CT_TRACE_FORMAT_NIM_SRC` in the dev shell) and judges it against the
## CURRENT class decision. It is the one module every consumer that judges a
## container's contents uses; it never shells out to `ct-print`.
##
## Two halves:
##
## * `decodeContainerFacts` decodes a raw container IN FULL — every function,
##   path, exec record and its position, call (with its `contractAddress`
##   argument), value record, I/O event, source view, per-line length table and
##   the step map — and refuses a container it cannot decode, one that is not a
##   compact (version 6) image whose members it can list, and one that carries a
##   member this module does not know (`KnownMembers`). A refusal is a finding,
##   never a skip: a member nobody reads is a member nobody checked.
## * `withheldDebugFindings` judges the decoded facts against the decision: the
##   classes the transaction executed, split into shown and withheld by the one
##   admission function (`source_display.admissionOf`), and the address each class
##   ran at. Attribution follows the validator's rule
##   (`validator.checkPublishedPositionsAndFrames`): a call belongs to the class of
##   its own `contractAddress`, a step to the class of the deepest call that spans
##   it (`source_display.stepClasses`), and anything no recorded address places is
##   judged as shown only while no executed class is withheld.
##
## This module needs the pinned library on the Nim path, so it is compiled only by
## the tools that run it (`tools/chain/check-served-trees.mjs` builds
## `src/blocktracer_served_trees.nim` against it); nothing in the default build
## imports it.

import std/[json, options, sets, strutils, tables]
import results
import codetracer_ctfs/types
import codetracer_ctfs/compact
from codetracer_ctfs/container import readWholeFileCompression
import codetracer_trace_writer/[new_trace_reader, step_map_builder, call_stream,
  io_event_stream, full_document_json]

import ../chain/source_display

const ContainerScanVersion* = "container-scan/1"
  ## Part of every cache key a caller derives from this module's verdict: a change
  ## to what is decoded or how it is judged changes this, so no verdict reached by
  ## an older rule is reused.

const KnownMembers* = [
  "meta.dat",
  "paths.dat", "paths.off",
  "funcs.dat", "funcs.off",
  "types.dat", "types.off",
  "varnames.dat", "varnames.off",
  "steps.dat", "steps.idx",
  "values.dat", "values.idx",
  "calls.dat", "calls.idx",
  "events.dat", "events.idx",
  "srcviews.dat", "srcviews.off",
  "step-map.ns"]
  ## The members this module decodes. Any other member is refused by name: it may
  ## carry debug data, and nothing here reads it.

const ContractAddressArg* = "contractAddress"
  ## The call argument the judged recorder names the executing contract with
  ## (`tools/chain/derive-calltrace.mjs` reads the same argument).

type
  ContainerCall* = object
    ## One call record: its function's name, the steps it spans and the address
    ## its `contractAddress` argument names (`""` when it names none).
    function*: string
    entryStep*, exitStep*: uint64
    depth*: int
    address*: string

  ContainerFacts* = object
    ## Everything `withheldDebugFindings` judges, as the pinned reader decoded it.
    members*: seq[string]
    functions*: seq[string]
    paths*: seq[string]
    stepPath*: seq[int]
      ## Per exec record, the path id its position resolves to; `-1` for a record
      ## that is not a step.
    calls*: seq[ContainerCall]
    events*: seq[string]
      ## Per I/O event, its content and metadata as text.
    lineTablePaths*: seq[int]
      ## The path ids `paths.dat` records a per-line length table or a line count for.
    sourceViewPaths*: seq[int]
      ## The path ids a source view (`srcviews.dat`) carries text for.
    stepMapPaths*: seq[int]
      ## The path ids the step map (`step-map.ns`) lists lines of.
    values*: int  ## how many value records were decoded

  ScanSubject* = object
    ## What one container is judged against: its transaction, the recorder that
    ## wrote it, and the CURRENT decision for every class the transaction executed.
    txHash*: string
    recorderId*: string
    classOfAddress*: Table[string, string]  ## lowercase address -> class
    shown*: HashSet[string]
    withheld*: HashSet[string]

  ScanFinding* = object
    ## One piece of a withheld class's debug data, by the member that carries it.
    member*: string  ## funcs | paths | steps | events | line-lengths | source-views | step-map
    what*: string

proc toBytes(s: string): seq[byte] =
  result = newSeq[byte](s.len)
  if s.len > 0: copyMem(addr result[0], unsafeAddr s[0], s.len)

proc text(b: openArray[byte]): string =
  result = newString(b.len)
  if b.len > 0: copyMem(addr result[0], unsafeAddr b[0], b.len)

proc decodeContainerFacts*(raw: string): Result[ContainerFacts, string] =
  ## Decode a RAW container (after any transport encoding is undone) in full with
  ## the pinned reader. `err` names what could not be decoded.
  var facts: ContainerFacts
  let data = toBytes(raw)
  if data.len < 6 or data[5] != CtfsVersionV6:
    return err("not a version-6 (compact) container, so its members cannot be listed")
  let scheme = ? readWholeFileCompression(data)
  let image = ? reconstructImage(data)
  facts.members = ? compactMemberNames(image, bodyReconstructed = scheme != wfcNone)
  for m in facts.members:
    if m notin KnownMembers:
      return err("the container carries the member '" & m & "', which this check " &
                 "does not decode")
  var r = ? openNewTraceFromBytes(data)
  for i in 0'u64 ..< r.functionCount():
    facts.functions.add(? r.function(i))
  for i in 0'u64 ..< r.pathCount():
    facts.paths.add(? r.path(i))
    let kind = r.pathTableKind(i)
    if (kind.isSome and kind.get == ptkLines) or r.recordedLineCount(i) > 0:
      facts.lineTablePaths.add int(i)
  for i in 0'u64 ..< r.typeCount(): discard ? r.typeName(i)
  for i in 0'u64 ..< r.varnameCount(): discard ? r.varname(i)
  for i in 0'u64 ..< r.sourceViewCount():
    let v = ? r.sourceView(i)
    if int(v.pathId) notin facts.sourceViewPaths: facts.sourceViewPaths.add int(v.pathId)
  # Every exec record, and the position of every step.
  let records = ? r.execRecords()
  let n = ? r.stepCount()
  if uint64(records.len) != n:
    return err("the exec stream holds " & $records.len & " records and declares " & $n)
  var glis = newSeq[uint64](n)
  if n > 0:
    let fetched = ? r.stepAbsoluteGlobalLineIndices(0'u64, n, glis)
    if fetched != n:
      return err("only " & $fetched & " of " & $n & " step positions could be read")
  let space = r.globalPositionSpace()
  facts.stepPath = newSeq[int](n)
  for i in 0 ..< int(n):
    if not records[i].isStepRecord:
      facts.stepPath[i] = -1
      continue
    let loc = resolveStepLocation(r, space, glis[i])
    if loc.isErr:
      return err("step " & $i & ": " & loc.error)
    let (pathId, _) = loc.get
    if pathId < 0 or pathId >= facts.paths.len:
      return err("step " & $i & " resolves to path " & $pathId & ", which the path table lacks")
    facts.stepPath[i] = pathId
    facts.values += (? r.values(uint64(i))).len
  # Calls, with the address each names.
  for k in 0'u64 ..< (? r.callCount()):
    let c = ? r.call(k)
    if c.functionId >= uint64(facts.functions.len):
      return err("call " & $k & " names function " & $c.functionId &
                 ", which the function table lacks")
    var call = ContainerCall(function: facts.functions[c.functionId],
      entryStep: c.entryStep, exitStep: c.exitStep, depth: int(c.depth))
    for a in c.args:
      let name = ? r.varname(a.varnameId)
      if name == ContractAddressArg:
        let v = decodeValueBytesToJson(a.value)
        call.address = (if v.kind == JObject: v{"text"}.getStr else: "")
    facts.calls.add call
  for k in 0'u64 ..< (? r.ioEventCount()):
    let e = ? r.ioEvent(k)
    facts.events.add text(e.data) & (if e.metadata.len > 0: " " & text(e.metadata) else: "")
  if "step-map.ns" in facts.members:
    var m = ? openStepMapIn(data)
    let idx = ? m.loadAll()
    for i in 0 ..< idx.len:
      let p = int(idx.pathId(i))
      if p notin facts.stepMapPaths: facts.stepMapPaths.add p
  ok(facts)

proc recorderOwnPath*(recorderId, txHash: string): string =
  ## The one path the judged recorder writes itself: the transaction's bytecode
  ## pseudo-file (`/aztec/<txHash>.avm`, the `workdir` the recorder states and the
  ## hash). `""` for a recorder this module does not know, so every path of such a
  ## container is judged as debug data.
  if recorderId == "aztec-avm": "/aztec/" & txHash.toLowerAscii & ".avm" else: ""

proc withheldDebugFindings*(f: ContainerFacts, s: ScanSubject): seq[ScanFinding] =
  ## Every piece of debug data the container carries for a class the current
  ## decision withholds, by member. Empty when some executed class is shown and none
  ## is withheld: then everything in the container may be shown. A transaction whose
  ## object names no class at all shows nothing, so all of its debug data is judged.
  if s.withheld.len == 0 and s.shown.len > 0: return
  let own = recorderOwnPath(s.recorderId, s.txHash)
  proc isOwn(p: string): bool = own.len > 0 and p.toLowerAscii == own
  proc classShown(cls: string): bool = cls.len > 0 and cls in s.shown
  var spans: seq[FrameSpan]
  var shownFunctions = initHashSet[string]()
  var badFunctions: seq[string]
  for c in f.calls:
    let cls = s.classOfAddress.getOrDefault(c.address.toLowerAscii)
    spans.add FrameSpan(step: int(c.entryStep), endStep: int(c.exitStep) + 1,
                        depth: c.depth, address: c.address)
    if classShown(cls):
      shownFunctions.incl c.function
    elif not isRecorderFrameName(c.function) and c.function notin badFunctions:
      badFunctions.add c.function
  for name in badFunctions:
    result.add ScanFinding(member: "funcs", what: "a call of a class shown at the " &
      "bytecode level is named '" & name & "'")
  for name in f.functions:
    if not isRecorderFrameName(name) and name notin shownFunctions and
       name notin badFunctions:
      result.add ScanFinding(member: "funcs", what: "the function table names '" &
        name & "', and no call of a shown class uses it")
  let stepClass = stepClasses(spans, f.stepPath.len, s.classOfAddress)
  var justified = initHashSet[int]()
  var badSteps = 0
  var firstBad = -1
  for i, p in f.stepPath:
    if p < 0: continue
    if classShown(stepClass[i]): justified.incl p
    elif not isOwn(f.paths[p]):
      inc badSteps
      if firstBad < 0: firstBad = i
  if badSteps > 0:
    result.add ScanFinding(member: "steps", what: $badSteps & " step(s) of a class " &
      "shown at the bytecode level are positioned in a source file, first step " &
      $firstBad & " in '" & f.paths[f.stepPath[firstBad]] & "'")
  for p, path in f.paths:
    if isOwn(path) or p in justified: continue
    result.add ScanFinding(member: "paths", what: "the path table names '" & path &
      "', and no step of a shown class runs in it")
  for p in f.lineTablePaths:
    if p < f.paths.len and not isOwn(f.paths[p]) and p notin justified:
      result.add ScanFinding(member: "line-lengths", what: "'" & f.paths[p] &
        "' carries a per-line length table, and no step of a shown class runs in it")
  for p in f.sourceViewPaths:
    if p >= f.paths.len or (not isOwn(f.paths[p]) and p notin justified):
      result.add ScanFinding(member: "source-views", what: "a source view carries " &
        "text for path " & $p & ", and no step of a shown class runs in it")
  for p in f.stepMapPaths:
    if p >= f.paths.len or (not isOwn(f.paths[p]) and p notin justified):
      result.add ScanFinding(member: "step-map", what: "the step map lists lines of " &
        "path " & $p & ", and no step of a shown class runs in it")
  # I/O events: the provenance records. A withheld class's record names only its
  # address, its rung and the words `binding` and `admitted=no` (Source-Resolution
  # §4.4), so a record that names a withheld address beside a source-level rung, an
  # artifact or an admission fails; so does any event that names an unjustified
  # source path, and, when no executed class is shown, one that counts Noir frames.
  # `artifact=NONE-PROVED` is the bytecode-level record and is not debug data.
  var withheldAddrs: seq[string]
  for a, cls in s.classOfAddress:
    if cls in s.withheld: withheldAddrs.add a.toLowerAscii
  for k, ev in f.events:
    let low = ev.toLowerAscii
    var bad = ""
    for seg in low.split("||"):
      for a in withheldAddrs:
        if a in seg:
          for marker in ["rung=1", "rung=2", "admitted=yes"]:
            if marker in seg:
              bad = "it states '" & marker & "' for withheld address " & a
              break
          # `artifact=NONE-…` says no artifact was proved; any other value names one.
          let at = seg.find("artifact=")
          if bad.len == 0 and at >= 0 and
             not seg[at + "artifact=".len .. ^1].startsWith("none"):
            bad = "it names an artifact for withheld address " & a
        if bad.len > 0: break
      if bad.len > 0: break
    if bad.len == 0:
      for p, path in f.paths:
        if not isOwn(path) and p notin justified and path.len > 0 and path in ev:
          bad = "it names the path '" & path & "'"
          break
    if bad.len == 0 and s.shown.len == 0:
      for key in ["noirframes=", "noirfunctions="]:
        let at = low.find(key)
        if at >= 0:
          var j = at + key.len
          var digits = ""
          while j < low.len and low[j] in Digits:
            digits.add low[j]
            inc j
          if digits.len > 0 and digits.strip(trailing = false, chars = {'0'}).len > 0:
            bad = "it counts " & key & digits & " with no class shown"
            break
    if bad.len > 0:
      result.add ScanFinding(member: "events", what: "I/O event " & $k & ": " & bad)
