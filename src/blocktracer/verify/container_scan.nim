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
##   never a skip: a member nobody reads is a member nobody checked. Every
##   variable VALUE is decoded to the end of its bytes, nested values included
##   (`ValueText`); a value that does not decode, or a value-stream event this
##   module cannot read, refuses the container too.
## * `withheldDebugFindings` judges the decoded facts against the decision: the
##   classes the transaction executed, split into shown and withheld by the one
##   admission function (`source_display.admissionOf`), and the address each class
##   ran at. Attribution follows the validator's rule
##   (`validator.checkPublishedPositionsAndFrames`): a call belongs to the class of
##   its own `contractAddress`, a step to the class of the deepest call that spans
##   it (`source_display.stepClasses`), and anything no recorded address places is
##   judged as shown only while no executed class is withheld. A source file no step
##   stands in is a shown class's when the bundle published for that class holds it
##   and the container carries nothing else of it (`shownWithoutStep`).
##
## Variables (Source-Resolution §4.4, "What the container check judges as debug
## data", SEC-962). The recorder's own registers (`isRecorderRegisterName`) are
## its fixed schema; any OTHER variable or call argument present in a step or call
## of a withheld class came from debug information and fails, whatever its value —
## the definition the live-frame gate applies to a class it leaves ungated. A
## variable's name is not otherwise matched. Every text a variable VALUE carries,
## a register's included, is judged for a withheld class like any other member: it
## fails when it names one of that class's paths, function names or source lines
## (`ValueReferences`), or when it is shaped like a private path
## (`privatePathShape`, by the patterns of `tools/chain/private-path-patterns.json`
## the caller loaded). No class of values is excluded; the spec names none.
##
## This module needs the pinned library on the Nim path, which `config.nims` puts
## there from `$CT_TRACE_FORMAT_NIM_SRC` (the dev shells and the packages set it).
## The served-tree check (`src/blocktracer_served_trees.nim`) and the publisher's
## in-process scan (`verify/publish_scan`) import it.

import std/[algorithm, json, options, sequtils, sets, strutils, tables]
import results
import codetracer_ctfs/types
import codetracer_ctfs/compact
from codetracer_ctfs/container import readWholeFileCompression
import codetracer_trace_types
import codetracer_trace_writer/[new_trace_reader, step_map_builder, call_stream,
  io_event_stream, full_document_json, cbor, value_stream, step_encoding, varint]

import ../chain/source_display
import ../contract/[container_encoding, sha256]
import ../publish/encoding
import ./[checker_version, private_paths, upstream_paths]
export ContainerScanVersion

const MinRawStringLen* = 7
  ## The shortest printable run `rawStrings` keeps: `/root/x`, the shortest text
  ## any private-path pattern can match, is seven characters.

const MinSourceLineChars* = 12
  ## A source line is matched only when it holds at least this many characters
  ## once leading and trailing whitespace is removed. Shorter lines (`}`, `fn f() {`)
  ## are shared by most source files and by ordinary values, so matching them would
  ## say nothing about which class a value came from.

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
    addressUnknown*: bool
      ## The argument is there and is not one text that says something: which class ran in
      ## the call is not known. A call without the argument is the recorder's own frame.

  ValueText* = object
    ## One text a decoded variable value carries — a string, a raw or error text,
    ## a char, a variant's discriminator, a struct's field name, an enum's name, at
    ## any depth of a compound value — and where the value sits.
    record*: int  ## the exec record whose value record holds it; -1 for a call's
    call*: int    ## the call whose argument, return value or exception it is; -1 otherwise
    at*: string   ## where, for a finding ("record 12, value of variable #3")
    text*: string

  ValueUse* = object
    ## One decoded value: whose it is, and every type id it and its nested values
    ## name. `varnameId` is the variable or call argument it is the value of; -1 for
    ## a place's value, a return value or an exception.
    record*, call*, varnameId*: int
    at*: string
    typeIds*: seq[uint64]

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
    pathRecords*: seq[string]
      ## Per path id, the whole stored bytes of its record in `paths.dat`
      ## (`pathRecordsOf`): the path, its line table where it has one, and anything else.
    sourceViewPaths*: seq[int]
      ## The path ids a source view (`srcviews.dat`) carries text for.
    stepMapPaths*: seq[int]
      ## The path ids the step map (`step-map.ns`) lists lines of.
    values*: int  ## how many variable values were decoded
    valueTexts*: seq[ValueText]
      ## Every text those values carry (`collectValueTexts`).
    valueUses*: seq[ValueUse]
      ## Every decoded value, by owner and the types it names.
    varnames*: seq[string]  ## the variable-name table
    types*: seq[string]     ## the type table
    sourceViewTexts*: seq[tuple[pathId: int, text: string]]
      ## The text of every source view, by the path it is a view of.
    metaTexts*: seq[tuple[at, text: string]]
      ## Every string `meta.dat` carries, in every section its header declares.
    rawMembers*: seq[CompactMember]
      ## Every member's stored payload, as the image holds it.
    pathTextRanges*: seq[tuple[first, last: int]]
      ## Per path id, the exact byte range `[first, last)` of its text inside the
      ## `paths.dat` member's bytes, or `(-1, -1)` where the text is not one
      ## contiguous run of its own record (`pathTextRangesOf`).

  ScanSubject* = object
    ## What one container is judged against: its transaction, the recorder that
    ## wrote it, and the CURRENT decision for every class the transaction executed.
    txHash*: string
    recorderId*: string
    classOfAddress*: Table[string, string]  ## lowercase address -> class
    shown*: HashSet[string]
    withheld*: HashSet[string]
    references*: ValueReferences
      ## What the caller knows of the withheld classes from outside the container
      ## (their source bundles); the container's own unjustified paths, function
      ## names and source-view lines are added to it when values are judged. Its
      ## `files` are what a shown file is held against (`shownWithoutStep`).
    shownFiles*: BundleFiles
      ## The files of the bundles published for the SHOWN classes this transaction
      ## ran: for each, the bundle its pointer names (`Admission.bundle`).
    privatePaths*: PrivatePathPatterns
      ## The private-path patterns every value text is matched against
      ## (`privatePathShape`); with none loaded, no text is private-path-shaped, so
      ## the caller refuses to scan without them.

  BundleFiles* = object
    ## The files of one or more source bundles: a shown class's as `addBundleFiles` reads them,
    ## a withheld class's as `served_facts_rules.addSourceBundle` does.
    texts*: Table[string, seq[string]]  ## path -> each distinct text a bundle gives it
    unread*: bool
      ## Whether a bundle, or a file of one, could not be read. Then nothing is known
      ## to be shown by it, and nothing is known not to be a withheld class's.

  ValueReferences* = object
    ## A withheld class's debug data, as variable values are matched against it.
    paths*: seq[string]        ## matched as a substring of a value's text
    names*: seq[string]        ## matched as a whole token (`containsToken`)
    sourceLines*: seq[string]  ## matched as a whole line, whitespace-stripped
    files*: BundleFiles        ## the same bundles' files, whole

  ScanFinding* = object
    ## One piece of a withheld class's debug data, by the member that carries it.
    member*: string
      ## funcs | paths | steps | events | line-lengths | source-views | step-map |
      ## values | variables | varnames | types | calls
    what*: string
    excuse*: seq[string]
      ## The upstream allow-list entries that could excuse this finding (a
      ## path-table entry that equals a listed path, or the path table's stored
      ## bytes once only such entries' exact ranges are removed): every name in
      ## `excuseGroups`, once. Whether one does depends on the served facts beside
      ## the container, which the caller decides on every run; empty for a finding
      ## nothing can excuse.
    excuseGroups*: seq[seq[string]]
      ## Per excusable text of the finding (the path-table entry, or each excused
      ## range of the stored bytes), the names of EVERY entry that lists it
      ## (`allowEntriesFor`). The caller excuses the finding only when each text has
      ## an entry whose class the served facts resolve (`chooseExcusing`).

proc toBytes(s: string): seq[byte] =
  result = newSeq[byte](s.len)
  if s.len > 0: copyMem(addr result[0], unsafeAddr s[0], s.len)

proc text(b: openArray[byte]): string =
  result = newString(b.len)
  if b.len > 0: copyMem(addr result[0], unsafeAddr b[0], b.len)

proc spellsText*(typeName: string): bool =
  ## Whether a value of this type (by its name in the container's type table)
  ## spells text (Source-Resolution §4.4, "What the container check judges as debug
  ## data"): a byte array or slice (`[u8; N]`, `[u8]`, `&[u8]`, `&[u8; N]`) or a
  ## string (`str<N>`, `str`). Such a value is a sequence of bytes, and it is
  ## decoded to text and judged like any string; only an isolated numeric scalar
  ## (an integer or a field element) is a number that carries no text.
  var n = ""
  for c in typeName:
    if c notin Whitespace: n.add c
  if n.startsWith("&"): n = n[1 .. ^1]
  n == "str" or (n.startsWith("str<") and n.endsWith(">")) or n == "[u8]" or
    (n.startsWith("[u8;") and n.endsWith("]"))

proc bytesText(v: ValueRecord): tuple[ok: bool, text: string] =
  ## The text a sequence of byte values spells: every element an integer in
  ## 0..255. Anything else (a field element, a wider integer) spells nothing that
  ## can be read without guessing its packing, and is not decoded.
  if v.kind != vrkSequence: return
  for e in v.seqElements:
    if e.kind != vrkInt or e.intVal < 0 or e.intVal > 255: return
    result.text.add char(e.intVal)
  result.ok = true

proc collectValueTexts(v: ValueRecord, types: openArray[string], acc: var seq[string]) =
  ## Every text `v` carries, at any depth. An isolated numeric scalar (int, float,
  ## bool, big integer) carries none. A sequence whose type (`types`, the
  ## container's type table) spells text (`spellsText`) is decoded to that text,
  ## wherever it is nested. A string packed into field elements is not typed as one
  ## and is not decoded: its packing cannot be read without guessing. A `ValueRef`
  ## names a compound value encoded earlier in the same stream, whose texts are
  ## collected where it is encoded; a `Cell` names a place, whose value arrives in
  ## its own value-stream event.
  case v.kind
  of vrkString: acc.add v.text
  of vrkRaw: acc.add v.rawStr
  of vrkError: acc.add v.errorMsg
  of vrkChar: acc.add $v.charVal
  of vrkEnum: acc.add v.enumName
  of vrkSequence:
    let t = int(topLevelTypeId(v))
    if t >= 0 and t < types.len and spellsText(types[t]):
      let b = bytesText(v)
      if b.ok: acc.add b.text
    for e in v.seqElements: collectValueTexts(e, types, acc)
  of vrkTuple:
    for e in v.tupleElements: collectValueTexts(e, types, acc)
  of vrkSet:
    for e in v.setMembers: collectValueTexts(e, types, acc)
  of vrkStruct:
    for n in v.fieldNames: acc.add n
    for e in v.fieldValues: collectValueTexts(e, types, acc)
  of vrkVariant:
    acc.add v.discriminator
    for e in v.contents: collectValueTexts(e, types, acc)
  of vrkReference:
    for e in v.dereferenced: collectValueTexts(e, types, acc)
  of vrkInt, vrkFloat, vrkBool, vrkNone, vrkCell, vrkBigInt, vrkValueRef: discard

proc collectTypeIds(v: ValueRecord, acc: var seq[uint64]) =
  ## The type id of `v` and of every value nested in it. A `Cell` and a
  ## `ValueRef` carry none of their own.
  if v.kind notin {vrkCell, vrkValueRef}:
    let t = topLevelTypeId(v)
    if t notin acc: acc.add t
  case v.kind
  of vrkSequence:
    for e in v.seqElements: collectTypeIds(e, acc)
  of vrkTuple:
    for e in v.tupleElements: collectTypeIds(e, acc)
  of vrkSet:
    for e in v.setMembers: collectTypeIds(e, acc)
  of vrkStruct:
    for e in v.fieldValues: collectTypeIds(e, acc)
  of vrkVariant:
    for e in v.contents: collectTypeIds(e, acc)
  of vrkReference:
    for e in v.dereferenced: collectTypeIds(e, acc)
  else: discard

proc addValue(facts: var ContainerFacts, record, call, varnameId: int, at: string,
              data: openArray[byte]): Result[void, string] =
  ## Decode one CBOR value to its last byte and keep the texts it carries.
  var dec = CborDecoder.init(data)
  let v = decodeCborValueRecord(dec)
  if v.isErr:
    return err(at & ": the value does not decode: " & v.unsafeError)
  if dec.remaining != 0:
    return err(at & ": " & $dec.remaining & " byte(s) follow the value")
  inc facts.values
  var use = ValueUse(record: record, call: call, varnameId: varnameId, at: at)
  collectTypeIds(v.get, use.typeIds)
  facts.valueUses.add use
  var texts: seq[string]
  collectValueTexts(v.get, facts.types, texts)
  for t in texts:
    if t.len > 0:
      facts.valueTexts.add ValueText(record: record, call: call, at: at, text: t)
  ok()

proc collectStrings[T](x: T, at: string, acc: var seq[tuple[at, text: string]]) =
  ## Every string in a plain object, at any depth (sequences, options, nested
  ## objects). Used for `meta.dat`, whose optional sections each carry strings, so
  ## that a field added to the format is read without a change here.
  when T is string:
    if x.len > 0: acc.add (at, x)
  elif T is seq[byte] or T is array:
    discard
  elif T is seq:
    for i, e in x: collectStrings(e, at & "[" & $i & "]", acc)
  elif T is Option:
    if x.isSome: collectStrings(x.get, at, acc)
  elif T is object or T is tuple:
    for name, v in x.fieldPairs: collectStrings(v, at & "." & name, acc)
  else:
    discard

proc pathTextRangesOf*(dat, off: openArray[byte], paths: openArray[string]):
    seq[tuple[first, last: int]] =
  ## Where each path text sits in `paths.dat`, byte for byte. `paths.off` holds
  ## `paths.len + 1` little-endian u64 offsets and record `i` is
  ## `dat[off[i] ..< off[i+1]]` (the library's `VariableRecordTable`). The text is
  ## either the whole record (the bare layout) or the `len` bytes after the
  ## record's leading LEB128 `len` (the line-count and column-aware layouts); it is
  ## located only in those two places, and must equal the decoded text there.
  ## Anything else answers `(-1, -1)`: no range is claimed for a text that cannot be
  ## placed exactly, so nothing is ever removed on a guess.
  result = newSeq[tuple[first, last: int]](paths.len)
  for i in 0 ..< paths.len: result[i] = (-1, -1)
  if off.len mod 8 != 0 or off.len div 8 != paths.len + 1: return
  proc u64At(b: openArray[byte], at: int): uint64 =
    for k in 0 ..< 8: result = result or (uint64(b[at + k]) shl (8 * k))
  proc equalAt(b: openArray[byte], at: int, s: string): bool =
    if at < 0 or at + s.len > b.len: return false
    for k in 0 ..< s.len:
      if b[at + k] != byte(s[k]): return false
    true
  for i in 0 ..< paths.len:
    let a = u64At(off, 8 * i)
    let z = u64At(off, 8 * (i + 1))
    if z < a or z > uint64(dat.len): continue
    let (first, last) = (int(a), int(z))
    let s = paths[i]
    if last - first == s.len and equalAt(dat, first, s):
      result[i] = (first, last)
      continue
    if last <= first: continue
    var pos = 0
    let n = decodeVarint(dat.toOpenArray(first, last - 1), pos)
    if n.isOk and n.get == uint64(s.len) and first + pos + s.len <= last and
       equalAt(dat, first + pos, s):
      result[i] = (first + pos, first + pos + s.len)

proc pathRecordsOf*(dat, off: openArray[byte], count: int): seq[string] =
  ## The `count` records of `paths.dat`, each whole, by the little-endian u64 offsets of
  ## `paths.off`. Offsets that do not cover the member's bytes exactly, in order and from
  ## end to end, give no record at all, so no byte of the member goes unaccounted for.
  if off.len != 8 * (count + 1): return
  var at = newSeq[uint64](count + 1)
  for i in 0 .. count:
    for k in 0 ..< 8: at[i] = at[i] or (uint64(off[8 * i + k]) shl (8 * k))
  if at[0] != 0 or at[count] != uint64(dat.len): return
  for i in 0 ..< count:
    if at[i + 1] < at[i] or at[i + 1] > uint64(dat.len): return @[]
    result.add text(dat.toOpenArray(int(at[i]), int(at[i + 1]) - 1))

proc rawRunsAt*(payload: openArray[byte], minLen = MinRawStringLen):
    seq[tuple[offset: int, text: string]] =
  ## Every run of printable ASCII (space to `~`) at least `minLen` bytes long in a
  ## member's stored bytes, with the offset of its first byte, one per occurrence:
  ## the path table's bytes are judged by position, so a run that repeats is not
  ## folded into its first copy.
  var cur = ""
  var start = 0
  for i, b in payload:
    if b >= 0x20'u8 and b <= 0x7e'u8:
      if cur.len == 0: start = i
      cur.add char(b)
    else:
      if cur.len >= minLen: result.add (start, cur)
      cur.setLen 0
  if cur.len >= minLen: result.add (start, cur)

proc rawStrings*(payload: openArray[byte], minLen = MinRawStringLen): seq[string] =
  ## The printable runs (`rawRunsAt`) of a member's stored bytes, each once, in
  ## order of first appearance — what `strings(1)` would print. They let the check
  ## judge a text that sits in a member outside the structures this module decodes.
  var seen = initHashSet[string]()
  for (_, s) in rawRunsAt(payload, minLen):
    if not seen.containsOrIncl(s): result.add s

proc decodeContainerFacts*(raw: string): Result[ContainerFacts, string] =
  ## Decode a RAW container (after any transport encoding is undone) in full with
  ## the pinned reader. `err` names what could not be decoded.
  var facts: ContainerFacts
  let data = toBytes(raw)
  if data.len < 6 or data[5] != CtfsVersionV6:
    return err("not a version-6 (compact) container, so its members cannot be listed")
  let scheme = ? readWholeFileCompression(data)
  let image = ? reconstructImage(data)
  facts.rawMembers = ? decodeCompactContainer(image, bodyReconstructed = scheme != wfcNone)
  for m in facts.rawMembers:
    facts.members.add m.name
    if m.name notin KnownMembers:
      return err("the container carries the member '" & m.name & "', which this check " &
                 "does not decode")
  var r = ? openNewTraceFromBytes(data)
  # meta.dat: every string field, in every section the header declares.
  collectStrings(r.meta, "meta", facts.metaTexts)
  for i in 0'u64 ..< r.functionCount():
    facts.functions.add(? r.function(i))
  for i in 0'u64 ..< r.pathCount():
    facts.paths.add(? r.path(i))
    let kind = r.pathTableKind(i)
    if (kind.isSome and kind.get == ptkLines) or r.recordedLineCount(i) > 0:
      facts.lineTablePaths.add int(i)
  for i in 0'u64 ..< r.typeCount(): facts.types.add(? r.typeName(i))
  for i in 0'u64 ..< r.varnameCount(): facts.varnames.add(? r.varname(i))
  for i in 0'u64 ..< r.sourceViewCount():
    let v = ? r.sourceView(i)
    if int(v.pathId) notin facts.sourceViewPaths: facts.sourceViewPaths.add int(v.pathId)
    facts.sourceViewTexts.add (int(v.pathId), text(v.content))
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
  # Every variable value of every exec record, decoded in full. A raise record's
  # message is the value of the exception, so it is kept with them.
  for i in 0 ..< int(n):
    if records[i].kind == sekRaise and records[i].message.len > 0:
      facts.valueTexts.add ValueText(record: i, call: -1,
        at: "record " & $i & ", raised exception message", text: text(records[i].message))
  if "values.dat" in facts.members:
    let vc = ? r.valueCount()
    if vc != n:
      return err("the value stream holds " & $vc & " records and the exec stream " & $n)
    for i in 0'u64 ..< vc:
      let evs = ? r.valueEvents(i)
      let skipped = r.lastSkippedValueTags()
      if skipped.len > 0:
        return err("value record " & $i & " carries value-stream event tag(s) " &
                   $skipped & ", which this check cannot decode")
      for ev in evs:
        case ev.kind
        of veStepValues:
          for v in ev.values:
            ? facts.addValue(int(i), -1, int(v.varnameId), "record " & $i &
                             ", value of variable #" & $v.varnameId, v.data)
        of veCellValue, veCompoundValue, veAssignCell:
          ? facts.addValue(int(i), -1, -1, "record " & $i & ", value of place " &
                           $ev.place, ev.valueCbor)
        of veAssignment:
          var dec = CborDecoder.init(ev.assignment.rvalueCbor)
          let rv = decodeCborRValue(dec)
          if rv.isErr or dec.remaining != 0:
            return err("record " & $i & ": an assignment's right-hand side does not decode")
          if rv.get.kind == rvkFieldAccess and rv.get.faField.len > 0:
            facts.valueTexts.add ValueText(record: int(i), call: -1,
              at: "record " & $i & ", assignment field", text: rv.get.faField)
        of veBindVariable, veDropVariable, veDropVariables, veAssignCompoundItem,
           veVariableCell: discard
  elif n > 0:
    return err("the container records " & $n & " exec records and no value stream")
  # Calls, with the address each names.
  for k in 0'u64 ..< (? r.callCount()):
    let c = ? r.call(k)
    if c.functionId >= uint64(facts.functions.len):
      return err("call " & $k & " names function " & $c.functionId &
                 ", which the function table lacks")
    var call = ContainerCall(function: facts.functions[c.functionId],
      entryStep: c.entryStep, exitStep: c.exitStep, depth: int(c.depth))
    let ck = facts.calls.len
    for a in c.args:
      let name = ? r.varname(a.varnameId)
      if name == ContractAddressArg:
        let v = decodeValueBytesToJson(a.value)
        let said = (if v.kind == JObject and v{"kind"}.getStr == "String": v{"text"}.getStr
                    else: "")
        if said.len == 0 or call.address.len > 0: call.addressUnknown = true
        call.address = said
      ? facts.addValue(-1, ck, int(a.varnameId), "call " & $k & ", argument #" &
                       $a.varnameId, a.value)
    if c.returnValue.len > 0 and
       not (c.returnValue.len == 1 and c.returnValue[0] == VoidReturnMarker):
      ? facts.addValue(-1, ck, -1, "call " & $k & ", return value", c.returnValue)
    if c.exception.len > 0:
      ? facts.addValue(-1, ck, -1, "call " & $k & ", exception", c.exception)
    facts.calls.add call
  for k in 0'u64 ..< (? r.ioEventCount()):
    let e = ? r.ioEvent(k)
    facts.events.add text(e.data) & (if e.metadata.len > 0: " " & text(e.metadata) else: "")
  # Where each path text sits in the path table's bytes, so the check removes exactly
  # an excused entry's bytes from them and judges everything else.
  var dat, off: seq[byte]
  for m in facts.rawMembers:
    if m.name == "paths.dat": dat = m.payload
    elif m.name == "paths.off": off = m.payload
  facts.pathTextRanges = pathTextRangesOf(dat, off, facts.paths)
  facts.pathRecords = pathRecordsOf(dat, off, facts.paths.len)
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

# ── WHAT A VERDICT WAS REACHED FROM, FOR WHOEVER KEEPS ONE ───────────────────────
#
# `keyPart` turns one field of the subject into text, and there is one for each kind of field
# there is. A field of a new kind has none, and then nothing builds: a verdict can't be kept
# under a key that leaves something out.

proc addPart(h: var string, name, value: string) =
  ## Its name, its length and its text, so that no two lists of parts read alike.
  h.add name & " " & $value.len & " " & value & "\n"

proc keyPart(x: string): string = x

proc keyPart(x: bool): string = $x

proc keyPart(x: seq[string]): string =
  for v in x: result.addPart("-", v)

proc keyPart(x: HashSet[string]): string =
  for v in sorted(toSeq(x)): result.addPart("-", v)

proc keyPart(x: Table[string, string]): string =
  for k in sorted(toSeq(x.keys)):
    result.addPart("key", k)
    result.addPart("value", x[k])

proc keyPart(x: Table[string, seq[string]]): string =
  ## The order of the texts under one key is not in it: it says only which was read first.
  for k in sorted(toSeq(x.keys)):
    result.addPart("key", k)
    result.addPart("values", keyPart(sorted(x[k])))

proc keyPart(x: PrivatePathPatterns): string = x.digest

proc keyPart(x: BundleFiles): string =
  for name, value in x.fieldPairs: result.addPart(name, keyPart(value))

proc keyPart(x: ValueReferences): string =
  for name, value in x.fieldPairs: result.addPart(name, keyPart(value))

proc subjectDigest*(s: ScanSubject): string =
  ## The sha256 over every field of `s`. Two subjects with one digest are judged alike.
  var h = ""
  for name, value in s.fieldPairs: h.addPart(name, keyPart(value))
  sha256Hex(h)

proc privatePathShape*(text: string, patterns: PrivatePathPatterns): string =
  ## THE PRIVATE-PATH JUDGEMENT of one text (SEC-962): `""` when `text` holds none,
  ## otherwise `pattern <name>` for the first pattern of
  ## `tools/chain/private-path-patterns.json` it holds (never the text itself,
  ## which may be a real path or credential). The patterns are data, read from that
  ## one file at run time (`private_paths.loadPrivatePathPatterns`); no shape is
  ## written here. Each names a host's account or build layout, which a published
  ## trace must never carry (Source-Resolution §4.4).
  let name = patterns.firstMatching(text)
  if name.len > 0: "pattern " & name else: ""

type ShapeMemo = Table[string, string]
  ## What `privatePathShape` said of each text of ONE container under ONE set of patterns.
  ## A recording repeats the same few texts once per step, and the answer depends on the text
  ## and the patterns alone. The table compares whole texts, so no two texts share an answer.

proc shapeOf(memo: var ShapeMemo, text: string, patterns: PrivatePathPatterns): string =
  ## `privatePathShape`, asked once for each distinct text.
  memo.withValue(text, known): return known[]
  result = privatePathShape(text, patterns)
  memo[text] = result

proc containsToken*(text, name: string): bool =
  ## Whether `name` occurs in `text` with no identifier character (letter, digit
  ## or `_`) immediately before or after it, so a function named `add` matches
  ## `add(1, 2)` and not `address`.
  const Ident = {'A'..'Z', 'a'..'z', '0'..'9', '_'}
  if name.len == 0: return false
  var at = text.find(name)
  while at >= 0:
    let e = at + name.len
    if (at == 0 or text[at - 1] notin Ident) and (e >= text.len or text[e] notin Ident):
      return true
    at = text.find(name, at + 1)
  false

proc sourceLinesOf*(text: string): seq[string] =
  ## The lines of a source text that a value is matched against: each
  ## whitespace-stripped line of at least `MinSourceLineChars` characters.
  for line in text.splitLines:
    let t = line.strip
    if t.len >= MinSourceLineChars: result.add t

proc privatePathFindings*(f: ContainerFacts, patterns: PrivatePathPatterns,
                          allow: UpstreamAllowlist): seq[ScanFinding] =
  ## EVERY TEXT A CONTAINER CARRIES, AGAINST THE PRIVATE-PATH PATTERNS (SEC-962;
  ## Source-Resolution §4.4, "every served container is judged"), whatever its
  ## chain, its decision or whether a manifest names it. Every member a decoded text
  ## sits in is matched: the function, path, variable-name and type tables, the I/O
  ## events, the source views, `meta.dat`'s strings and every variable value
  ## (`valueTexts`). One finding per member, counting its texts and naming the first
  ## by where it is and the pattern, never by the text, which may be a real path.
  ##
  ## Then the STORED BYTES of every member: each printable run (`rawRunsAt`) is
  ## matched too, so a text that sits in a member outside the structures decoded
  ## above is still judged. A member whose decoded texts already produced a finding
  ## is not reported again through its bytes.
  ##
  ## THE ONE EXCEPTION is the upstream allow-list's (`upstream_paths`), and only in
  ## the path table: an entry whose text EQUALS a listed path, byte for byte, is
  ## reported as its own finding marked with the entry (`excuse`), which the caller
  ## excuses or not on every run from the served facts beside the container. The
  ## same text anywhere else is a finding nothing excuses. In the path table's
  ## stored bytes only the exact byte ranges of such entries (`pathTextRanges`) are
  ## removed before the runs are matched; every other byte of that member — a second
  ## copy of a listed path among them — and every other member's bytes are judged
  ## unchanged.
  var hit = initHashSet[string]()   # member stems a non-excusable finding covers
  var memo: ShapeMemo
  proc judge(member: string, stems: openArray[string],
             texts: openArray[tuple[at, text: string]], acc: var seq[ScanFinding]) =
    var count = 0
    var first = ""
    for t in texts:
      let shape = memo.shapeOf(t.text, patterns)
      if shape.len > 0:
        inc count
        if first.len == 0: first = t.at & " (" & shape & ")"
    if count > 0:
      acc.add ScanFinding(member: member, what: $count &
        " private-path-shaped text(s), first: " & first)
      for s in stems: hit.incl s
  var t: seq[tuple[at, text: string]]
  for i, x in f.functions: t.add ("function " & $i, x)
  judge("funcs", ["funcs"], t, result)
  t.setLen 0
  var listed: seq[tuple[id: int, entries: seq[string], shape: string]]
  for i, x in f.paths:
    let entries = allow.allowEntriesFor(x)
    if entries.len > 0:
      let shape = privatePathShape(x, patterns)
      if shape.len > 0: listed.add (i, entries, shape)
    else:
      t.add ("path " & $i, x)
  judge("paths", ["paths"], t, result)
  for l in listed:
    result.add ScanFinding(member: "paths", what: "path " & $l.id &
      " is an allow-listed upstream path (" & l.shape & ")", excuse: l.entries,
      excuseGroups: @[l.entries])
  t.setLen 0
  for i, x in f.varnames: t.add ("variable name " & $i, x)
  judge("varnames", ["varnames"], t, result)
  t.setLen 0
  for i, x in f.types: t.add ("type " & $i, x)
  judge("types", ["types"], t, result)
  t.setLen 0
  for i, x in f.events: t.add ("I/O event " & $i, x)
  judge("events", ["events"], t, result)
  t.setLen 0
  for x in f.sourceViewTexts: t.add ("the source view of path " & $x.pathId, x.text)
  judge("source-views", ["srcviews"], t, result)
  t.setLen 0
  for x in f.valueTexts: t.add (x.at, x.text)
  # Values are stored in the value stream, call arguments in the call stream and a
  # raised exception's message in the exec stream.
  judge("values", ["values", "calls", "steps"], t, result)
  t.setLen 0
  for x in f.metaTexts: t.add (x.at, x.text)
  judge("meta", ["meta"], t, result)
  # The stored bytes.
  for m in f.rawMembers:
    let stem = m.name.split('.')[0]
    if stem in hit: continue
    var shape = ""
    var excuse: seq[string]
    var groups: seq[seq[string]]
    if m.name == "paths.dat":
      for (offset, run) in rawRunsAt(m.payload):
        var rest = run
        var used: seq[seq[string]]
        for (first, last) in f.pathTextRanges:
          let a = first - offset
          let b = last - offset
          if first < 0 or a < 0 or b > run.len or b <= a: continue
          let entries = allow.allowEntriesFor(run[a ..< b])
          if entries.len == 0: continue
          if entries notin used: used.add entries
          # NULs keep every other byte where it was; no pattern continues through one.
          for k in a ..< b: rest[k] = '\0'
        # What is left is judged first, so bytes an excused range only abutted (a
        # text that starts where an entry ends) are judged as starting there.
        let left = privatePathShape(rest, patterns)
        if left.len > 0:
          shape = left
          excuse.setLen 0
          groups.setLen 0
          break
        if used.len > 0:
          let whole = privatePathShape(run, patterns)
          if whole.len > 0:
            if shape.len == 0: shape = whole
            for g in used:
              if g notin groups: groups.add g
              for e in g:
                if e notin excuse: excuse.add e
    else:
      for s in rawStrings(m.payload):
        let x = memo.shapeOf(s, patterns)
        if x.len > 0:
          shape = x
          break
    if shape.len > 0:
      result.add ScanFinding(member: m.name, what: "stored bytes hold a " &
        "private-path-shaped text (" & shape & ")", excuse: excuse,
        excuseGroups: groups)

proc addFile*(b: var BundleFiles, path, text: string) =
  ## One file of a bundle, each distinct text of a path once.
  if text notin b.texts.getOrDefault(path): b.texts.mgetOrPut(path, @[]).add text

proc addBundleFiles*(b: var BundleFiles, bundle: JsonNode) =
  ## The files of the bundle published for a SHOWN class (`sources`: path -> `{content}`), added
  ## to `b`. Anything that is not such a bundle, or a file without a text, is `unread`.
  let srcs = (if bundle != nil and bundle.kind == JObject: bundle{"sources"} else: nil)
  if srcs == nil or srcs.kind != JObject:
    b.unread = true
    return
  for path, entry in srcs:
    let content = (if entry.kind == JObject: entry{"content"} else: nil)
    if content == nil or content.kind != JString:
      b.unread = true
      continue
    b.addFile(path, content.getStr)

proc addFiles*(b: var BundleFiles, other: BundleFiles) =
  ## Everything `other` holds, added to `b`; `unread` stays once it is set.
  if other.unread: b.unread = true
  for path, texts in other.texts:
    for t in texts: b.addFile(path, t)

proc publishedPathRecords*(path, text: string): seq[string] =
  ## Every record `paths.dat` may hold for the file `path` with this text, byte for byte, in
  ## the library's layouts (`new_trace_reader`, "paths.dat Layout A"): the bare path; the path
  ## and its line count; the path and the conventional table, which states nothing of the
  ## file; the path and its per-line length table. A line's length is its length in UTF-16
  ## code units plus one, because the position past a line's end is one too, and the text
  ## after the last newline is a line (aztec-avm-runtime `ct-host/src/source_map.ts`
  ## `lineLengths`).
  proc varint(v: uint64): string =
    var b: seq[byte]
    encodeVarint(v, b)
    for x in b: result.add char(x)
  let lines = text.split('\n')
  let head = varint(uint64(path.len)) & path
  let count = varint(uint64(lines.len))
  var table = ""
  var before = 0'i64
  for line in lines:
    let columns = int64(utf16Length(line) + 1)
    let change = columns - before      # zigzag: 0, -1, 1, -2, … as 0, 1, 2, 3, …
    table.add varint(if change >= 0: uint64(change) * 2 else: uint64(-change) * 2 - 1)
    before = columns
  @[path, head & count, head & varint(0), head & count & table]

proc shownWithoutStep*(f: ContainerFacts, s: ScanSubject, p: int): bool =
  ## Whether path `p`, in which no step stands, is a file the page may show: a file of
  ## the bundle published for a shown class this transaction ran, and nothing beside it. A
  ## recorder interns such a file to name an inlined call, and nothing in the container
  ## says for which class it did, so the published bundles decide. EVERY DOUBT KEEPS IT
  ## REFUSED:
  ##
  ## * a bundle of a class this transaction ran could not be read (`unread`);
  ## * the path's whole stored record is not one a published text of it gives
  ##   (`publishedPathRecords`): another line table, another count, or any byte more;
  ## * it has a source view. The view's text could be compared, but a view also carries a
  ##   name and a source map, which can hold other files; no recorder the rule judges
  ##   writes one;
  ## * a bundle of a withheld class that holds the path gives it another text.
  ##
  ## Only the path and its line table are judged by this. A step, a call, an event, a
  ## value and the step map are not.
  if s.shownFiles.unread or s.references.files.unread: return false
  if p < 0 or p >= f.paths.len or p >= f.pathRecords.len or p in f.sourceViewPaths: return false
  let path = f.paths[p]
  if path.len == 0: return false
  for text in s.shownFiles.texts.getOrDefault(path):
    if f.pathRecords[p] notin publishedPathRecords(path, text): continue
    if s.references.files.texts.getOrDefault(path).allIt(it == text): return true
  false

proc withheldDebugFindings*(f: ContainerFacts, s: ScanSubject): seq[ScanFinding] =
  ## Every piece of debug data the container carries for a class the current
  ## decision withholds, by member. Empty when some executed class is shown and none
  ## is withheld: then everything in the container may be shown. A transaction whose
  ## object names no class at all shows nothing, so all of its debug data is judged.
  ##
  ## Whatever the decision, a call at an address the transaction maps to no class
  ## fails: which class ran there is a doubt, and every doubt withholds. So does a call that
  ## states its address in a form the rule does not know.
  for k, c in f.calls:
    if c.addressUnknown:
      result.add ScanFinding(member: "calls", what: "call " & $k & " states its contract " &
        "address in a form the rule does not know, so which class ran there is not known")
    if c.address.len > 0 and c.address.toLowerAscii notin s.classOfAddress:
      result.add ScanFinding(member: "calls", what: "call " & $k & " ('" & c.function &
        "') runs at address " & c.address & ", which the transaction maps to no class")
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
  var stepped = initHashSet[int]()
  var badSteps = 0
  var firstBad = -1
  for i, p in f.stepPath:
    if p < 0: continue
    stepped.incl p
    if classShown(stepClass[i]): justified.incl p
    elif not isOwn(f.paths[p]):
      inc badSteps
      if firstBad < 0: firstBad = i
  if badSteps > 0:
    result.add ScanFinding(member: "steps", what: $badSteps & " step(s) of a class " &
      "shown at the bytecode level are positioned in a source file, first step " &
      $firstBad & " in '" & f.paths[f.stepPath[firstBad]] & "'")
  # A FILE NO STEP STANDS IN may still be a shown class's (`shownWithoutStep`). It is
  # not `justified`: it stays among the references values and events are matched against,
  # and the step map may still list no line of it.
  var published = initHashSet[int]()
  for p in 0 ..< f.paths.len:
    if p notin stepped and f.shownWithoutStep(s, p): published.incl p
  for p, path in f.paths:
    if isOwn(path) or p in justified or p in published: continue
    result.add ScanFinding(member: "paths", what: "the path table names '" & path &
      "', and no step of a shown class runs in it")
  for p in f.lineTablePaths:
    if p < f.paths.len and not isOwn(f.paths[p]) and p notin justified and p notin published:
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
  # The references: the withheld classes' debug data, as events and values are
  # matched against it — what the caller knows from their source bundles, and what
  # this container names for no shown class (the same paths, function names and
  # source views judged above).
  var refPaths = s.references.paths
  var refNames = s.references.names
  var refLines = initHashSet[string]()
  for l in s.references.sourceLines: refLines.incl l
  for p, path in f.paths:
    if path.len > 0 and not isOwn(path) and p notin justified and path notin refPaths:
      refPaths.add path
  for name in f.functions:
    if not isRecorderFrameName(name) and name notin shownFunctions and name notin refNames:
      refNames.add name
  for name in badFunctions:
    if name notin refNames: refNames.add name
  for (p, t) in f.sourceViewTexts:
    if p >= f.paths.len or (not isOwn(f.paths[p]) and p notin justified):
      for l in sourceLinesOf(t): refLines.incl l
  # I/O events: the provenance records. A withheld class's record names only its
  # address, its rung and the words `binding` and `admitted=no` (Source-Resolution
  # §4.4), so a record that names a withheld address beside a source-level rung, an
  # artifact or an admission fails; so does any event that names a withheld path or
  # function name (the references), and, when no executed class is shown, one that
  # counts Noir frames.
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
      for path in refPaths:
        if path in ev:
          bad = "it names the path '" & path & "'"
          break
    if bad.len == 0:
      for name in refNames:
        if containsToken(ev, name):
          bad = "it names the function '" & name & "'"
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
  # Variable values. A value belongs to the class of the step its record is (a
  # call's argument, return value and exception to the call's own class), and is
  # judged unless that class is shown. Its text is matched against the references
  # built above; the variable it is the value of is judged below.
  proc ownerClass(record, call: int): string =
    if call >= 0 and call < f.calls.len:
      let c = f.calls[call]
      result = s.classOfAddress.getOrDefault(c.address.toLowerAscii)
      if result.len == 0 and int(c.entryStep) < stepClass.len:
        result = stepClass[int(c.entryStep)]
    elif record >= 0 and record < stepClass.len:
      result = stepClass[record]
  var counts: array[4, int]
  var firsts: array[4, string]
  proc note(kind: int, what: string) =
    inc counts[kind]
    if firsts[kind].len == 0: firsts[kind] = what
  var memo: ShapeMemo
  for vt in f.valueTexts:
    if classShown(ownerClass(vt.record, vt.call)): continue
    let shape = memo.shapeOf(vt.text, s.privatePaths)
    if shape.len > 0:
      note(0, vt.at & " holds a private-path-shaped text (" & shape & ")")
    for p in refPaths:
      if p in vt.text:
        note(1, vt.at & " names the path '" & p & "'")
        break
    for name in refNames:
      if containsToken(vt.text, name):
        note(2, vt.at & " names the function '" & name & "'")
        break
    if refLines.len > 0:
      for l in sourceLinesOf(vt.text):
        if l in refLines:
          note(3, vt.at & " holds the source line '" &
            (if l.len > 60: l[0 ..< 60] & "…" else: l) & "'")
          break
  for kind, what in ["private-path-shaped value(s)", "value(s) naming a withheld path",
                     "value(s) naming a withheld function", "value(s) holding a withheld source line"]:
    if counts[kind] > 0:
      result.add ScanFinding(member: "values", what: $counts[kind] & " " & what &
        " of a class shown at the bytecode level, first: " & firsts[kind])
  # Variables and call arguments (Source-Resolution §4.4; the same definition the
  # live-frame gate applies to a class it leaves ungated): a variable or argument
  # that is not a recorder register (`source_display.isRecorderRegisterName`) came
  # from debug information, so its presence in a step or call of a withheld class
  # fails, whatever its value. The variable-name and type tables are judged like
  # the function table: an entry no register and no value of a shown class uses
  # fails.
  var usedVarnames = initHashSet[int]()
  var usedTypes = initHashSet[uint64]()
  var varCount = 0
  var firstVar = ""
  for u in f.valueUses:
    let name = (if u.varnameId >= 0 and u.varnameId < f.varnames.len: f.varnames[u.varnameId]
                else: "")
    let register = u.varnameId >= 0 and isRecorderRegisterName(s.recorderId, name)
    if register or classShown(ownerClass(u.record, u.call)):
      if u.varnameId >= 0: usedVarnames.incl u.varnameId
      for t in u.typeIds: usedTypes.incl t
    elif u.varnameId >= 0:
      inc varCount
      if firstVar.len == 0:
        firstVar = u.at & " is the variable '" & name & "'"
  if varCount > 0:
    result.add ScanFinding(member: "variables", what: $varCount & " variable(s) or " &
      "argument(s) that are not recorder registers, of a class shown at the bytecode " &
      "level, first: " & firstVar)
  for i, name in f.varnames:
    if i notin usedVarnames and not isRecorderRegisterName(s.recorderId, name):
      result.add ScanFinding(member: "varnames", what: "the variable-name table names '" &
        name & "', and no register or value of a shown class uses it")
  for i, name in f.types:
    # Type id 0 is the trace format's reserved `None` type (`NoneTypeId`), the type
    # of an absent value, which a recording carries whatever its classes.
    if uint64(i) == uint64(NoneTypeId) and name == "None": continue
    if uint64(i) notin usedTypes:
      result.add ScanFinding(member: "types", what: "the type table names '" & name &
        "', and no register or value of a shown class uses it")

proc decodeStoredContainer*(stored, encoding: string): Result[ContainerFacts, string] =
  ## A container as it is stored, under its manifest's `container.encoding`, decoded in
  ## full (`decodeContainerFacts`). An encoding that cannot be read or undone is an
  ## error, like any other container that does not decode.
  let parsed = parseContainerEncoding(encoding)
  if not parsed.ok: return err(parsed.why)
  var raw = stored
  if parsed.enc != ceIdentity:
    let dec = decodeContainer(stored, parsed.enc)
    if not dec.ok: return err(dec.why)
    raw = dec.data
  decodeContainerFacts(raw)

