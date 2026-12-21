## The decoder behind `tools/chain/check-served-trees.mjs` (SEC-962): it reads a
## published trace container IN FULL with the pinned trace-format library and
## yields every text it carries, with where each one sits.
##
## The library is the flake's `codetracer-trace-format-nim` input, which the dev
## shell exposes as `$CT_TRACE_FORMAT_NIM_SRC` (its `.nimble` requires are in
## `$CT_NIM_EXTRA_PATHS`). Nothing in the default build imports this module; the
## check builds `served_trees_scan.nim` against that library on demand.
##
## `decodeContainerTexts` decodes every member the module knows (`KnownMembers`):
## `meta.dat`, the path, function, type and variable-name tables, every exec record
## and the position of every step, every variable value (nested values included,
## each decoded to its last byte), every call with its arguments, return value and
## exception, every I/O event, every source view and the step map. A container it
## cannot decode, one that is not a compact (version 6) image whose members it can
## list, and one that carries a member it does not know are REFUSED: a member
## nobody reads is a member nobody checked, so a refusal is a finding, never a skip.
##
## Every text the decode yields is kept with the place it came from
## (`ContainerText`), and `rawStrings` lists the printable runs in every member's
## stored bytes. This module JUDGES nothing: the check matches those texts against
## the private-path patterns it reads from `tools/chain/private-path-patterns.json`,
## so the patterns live in one data file and not in code.

import std/options
import results
import codetracer_ctfs/types
import codetracer_ctfs/compact
from codetracer_ctfs/container import readWholeFileCompression
import codetracer_trace_types
import codetracer_trace_writer/[new_trace_reader, step_map_builder, call_stream,
  io_event_stream, full_document_json, cbor, value_stream, step_encoding, varint]

const ContainerDecodeVersion* = "served-trees-decode/2"
  ## Part of every cache key the check derives from this module's output: a
  ## change to what is decoded changes this, so no verdict reached from an older
  ## decode is reused.
  ## /2: `pathTextRanges`, where each path-table text sits in `paths.dat`.

const MinRawStringLen* = 7
  ## The shortest printable run `rawStrings` keeps: `/root/x`, the shortest
  ## text any private-path pattern can match, is seven characters.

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
  ## The members this module decodes. Any other member is refused by name.

type
  ContainerText* = object
    ## One text a container carries, and where. `at` names the member and the
    ## record ("values: record 12, variable #3"); it never holds the text.
    at*: string
    text*: string

  ContainerTexts* = object
    ## What a full decode yields.
    members*: seq[string]
    paths*: seq[string]
    functions*: seq[string]
    stepPath*: seq[int]   ## per exec record, the path id of its position; -1 for a non-step
    calls*: int
    values*: int          ## how many variable values were decoded
    texts*: seq[ContainerText]
    rawMembers*: seq[CompactMember]
      ## Every member's stored payload, as the image holds it.
    pathTextRanges*: seq[tuple[first, last: int]]
      ## Per path id, the exact byte range `[first, last)` of its text inside
      ## the `paths.dat` member's bytes, or `(-1, -1)` where the text is not one
      ## contiguous run of its own record (`pathTextRangesOf`).

proc toBytes(s: string): seq[byte] =
  result = newSeq[byte](s.len)
  if s.len > 0: copyMem(addr result[0], unsafeAddr s[0], s.len)

proc text(b: openArray[byte]): string =
  result = newString(b.len)
  if b.len > 0: copyMem(addr result[0], unsafeAddr b[0], b.len)

proc addText(t: var ContainerTexts, at, s: string) =
  if s.len > 0: t.texts.add ContainerText(at: at, text: s)

proc collectStrings[T](x: T, at: string, t: var ContainerTexts) =
  ## Every string in a plain object, at any depth (sequences, options, nested
  ## objects). Used for `meta.dat`, whose optional sections each carry strings,
  ## so that a field added to the format is read without a change here.
  when T is string:
    t.addText(at, x)
  elif T is seq[byte] or T is array:
    discard
  elif T is seq:
    for i, e in x: collectStrings(e, at & "[" & $i & "]", t)
  elif T is Option:
    if x.isSome: collectStrings(x.get, at, t)
  elif T is object or T is tuple:
    for name, v in x.fieldPairs: collectStrings(v, at & "." & name, t)
  else:
    discard

proc collectValueTexts(v: ValueRecord, at: string, t: var ContainerTexts) =
  ## Every text `v` carries, at any depth. Numeric kinds carry none. A
  ## `ValueRef` names a compound value encoded earlier in the same stream, whose
  ## texts are collected where it is encoded; a `Cell` names a place, whose value
  ## arrives in its own value-stream event.
  case v.kind
  of vrkString: t.addText(at, v.text)
  of vrkRaw: t.addText(at, v.rawStr)
  of vrkError: t.addText(at, v.errorMsg)
  of vrkChar: t.addText(at, $v.charVal)
  of vrkEnum: t.addText(at, v.enumName)
  of vrkSequence:
    for i, e in v.seqElements: collectValueTexts(e, at & " [" & $i & "]", t)
  of vrkTuple:
    for i, e in v.tupleElements: collectValueTexts(e, at & " (" & $i & ")", t)
  of vrkSet:
    for i, e in v.setMembers: collectValueTexts(e, at & " {" & $i & "}", t)
  of vrkStruct:
    for i, n in v.fieldNames: t.addText(at & " field name #" & $i, n)
    for i, e in v.fieldValues: collectValueTexts(e, at & " field #" & $i, t)
  of vrkVariant:
    t.addText(at & " discriminator", v.discriminator)
    for i, e in v.contents: collectValueTexts(e, at & " variant content #" & $i, t)
  of vrkReference:
    for i, e in v.dereferenced: collectValueTexts(e, at & " referent #" & $i, t)
  of vrkInt, vrkFloat, vrkBool, vrkNone, vrkCell, vrkBigInt, vrkValueRef: discard

proc addValue(t: var ContainerTexts, at: string, data: openArray[byte]):
    Result[void, string] =
  ## Decode one CBOR value to its last byte and keep the texts it carries.
  var dec = CborDecoder.init(data)
  let v = decodeCborValueRecord(dec)
  if v.isErr:
    return err(at & ": the value does not decode: " & v.unsafeError)
  if dec.remaining != 0:
    return err(at & ": " & $dec.remaining & " byte(s) follow the value")
  inc t.values
  collectValueTexts(v.get, at, t)
  ok()

proc pathTextRangesOf*(dat, off: openArray[byte], paths: openArray[string]):
    seq[tuple[first, last: int]] =
  ## Where each path text sits in `paths.dat`, byte for byte. `paths.off` holds
  ## `paths.len + 1` little-endian u64 offsets and record `i` is
  ## `dat[off[i] ..< off[i+1]]` (the library's `VariableRecordTable`). The text is
  ## either the whole record (the bare layout) or the `len` bytes after the
  ## record's leading LEB128 `len` (the line-count and column-aware layouts); it
  ## is located only in those two places, and must equal the decoded text there.
  ## Anything else answers `(-1, -1)`: no range is claimed for a text that cannot
  ## be placed exactly, so nothing is ever removed on a guess.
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
    var pos = 0
    let n = decodeVarint(dat.toOpenArray(first, last - 1), pos)
    if n.isOk and n.get == uint64(s.len) and first + pos + s.len <= last and
       equalAt(dat, first + pos, s):
      result[i] = (first + pos, first + pos + s.len)

proc decodeContainerTexts*(raw: string): Result[ContainerTexts, string] =
  ## Decode a RAW container (any transport encoding already undone) in full with
  ## the pinned reader. `err` names what could not be decoded.
  var t: ContainerTexts
  let data = toBytes(raw)
  if data.len < 6 or data[5] != CtfsVersionV6:
    return err("not a version-6 (compact) container, so its members cannot be listed")
  let scheme = ? readWholeFileCompression(data)
  let image = ? reconstructImage(data)
  t.rawMembers = ? decodeCompactContainer(image, bodyReconstructed = scheme != wfcNone)
  for m in t.rawMembers:
    t.members.add m.name
    if m.name notin KnownMembers:
      return err("the container carries the member '" & m.name &
                 "', which this check does not decode")
  var r = ? openNewTraceFromBytes(data)
  # meta.dat: every string field, in every section the header declares.
  collectStrings(r.meta, "meta.dat: meta", t)
  # The interning tables.
  for i in 0'u64 ..< r.functionCount():
    let s = ? r.function(i)
    t.functions.add s
    t.addText("funcs: function #" & $i, s)
  for i in 0'u64 ..< r.pathCount():
    let s = ? r.path(i)
    t.paths.add s
    t.addText("paths: path #" & $i, s)
  for i in 0'u64 ..< r.typeCount(): t.addText("types: type #" & $i, ? r.typeName(i))
  for i in 0'u64 ..< r.varnameCount(): t.addText("varnames: name #" & $i, ? r.varname(i))
  for i in 0'u64 ..< r.sourceViewCount():
    let v = ? r.sourceView(i)
    if int(v.pathId) >= t.paths.len:
      return err("source view " & $i & " names path " & $v.pathId &
                 ", which the path table lacks")
    t.addText("srcviews: view #" & $i, text(v.content))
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
  t.stepPath = newSeq[int](n)
  for i in 0 ..< int(n):
    if records[i].kind == sekRaise:
      t.addText("steps: record " & $i & ", raised exception message",
                text(records[i].message))
    if not records[i].isStepRecord:
      t.stepPath[i] = -1
      continue
    let loc = resolveStepLocation(r, space, glis[i])
    if loc.isErr:
      return err("step " & $i & ": " & loc.error)
    let (pathId, _) = loc.get
    if pathId < 0 or pathId >= t.paths.len:
      return err("step " & $i & " resolves to path " & $pathId & ", which the path table lacks")
    t.stepPath[i] = pathId
  # Every variable value of every exec record, decoded in full.
  if "values.dat" in t.members:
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
            ? t.addValue("values: record " & $i & ", value of variable #" &
                         $v.varnameId, v.data)
        of veCellValue, veCompoundValue, veAssignCell:
          ? t.addValue("values: record " & $i & ", value of place " & $ev.place,
                       ev.valueCbor)
        of veAssignment:
          var dec = CborDecoder.init(ev.assignment.rvalueCbor)
          let rv = decodeCborRValue(dec)
          if rv.isErr or dec.remaining != 0:
            return err("record " & $i & ": an assignment's right-hand side does not decode")
          if rv.get.kind == rvkFieldAccess:
            t.addText("values: record " & $i & ", assignment field", rv.get.faField)
        of veBindVariable, veDropVariable, veDropVariables, veAssignCompoundItem,
           veVariableCell: discard
  elif n > 0:
    return err("the container records " & $n & " exec records and no value stream")
  # Calls: arguments, return values and exceptions.
  for k in 0'u64 ..< (? r.callCount()):
    let c = ? r.call(k)
    if c.functionId >= uint64(t.functions.len):
      return err("call " & $k & " names function " & $c.functionId &
                 ", which the function table lacks")
    for a in c.args:
      discard ? r.varname(a.varnameId)
      ? t.addValue("calls: call " & $k & ", argument #" & $a.varnameId, a.value)
    if c.returnValue.len > 0 and
       not (c.returnValue.len == 1 and c.returnValue[0] == VoidReturnMarker):
      ? t.addValue("calls: call " & $k & ", return value", c.returnValue)
    if c.exception.len > 0:
      ? t.addValue("calls: call " & $k & ", exception", c.exception)
    inc t.calls
  # I/O events.
  for k in 0'u64 ..< (? r.ioEventCount()):
    let e = ? r.ioEvent(k)
    t.addText("events: event #" & $k & ", content", text(e.data))
    t.addText("events: event #" & $k & ", metadata", text(e.metadata))
  # Where each path text sits in the path table's bytes, so the check removes
  # exactly an excused entry's bytes from them and judges everything else.
  var dat, off: seq[byte]
  for m in t.rawMembers:
    if m.name == "paths.dat": dat = m.payload
    elif m.name == "paths.off": off = m.payload
  t.pathTextRanges = pathTextRangesOf(dat, off, t.paths)
  # The step map: path ids and lines only, decoded so a malformed one refuses.
  if "step-map.ns" in t.members:
    var m = ? openStepMapIn(data)
    let idx = ? m.loadAll()
    for i in 0 ..< idx.len:
      if int(idx.pathId(i)) >= t.paths.len:
        return err("the step map lists path " & $idx.pathId(i) &
                   ", which the path table lacks")
  ok(t)

proc rawRunsAt*(payload: openArray[byte], minLen = MinRawStringLen):
    seq[tuple[offset: int, text: string]] =
  ## Every printable run (as `rawStrings`) with the offset of its first byte, one
  ## per occurrence: the path table's bytes are judged by position, so a run that
  ## repeats is not folded into its first copy.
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
  ## The runs of printable ASCII (space to `~`) at least `minLen` bytes long in a
  ## member's stored bytes, each once, in order of first appearance — what
  ## `strings(1)` would print. They let the check judge a text that sits in a
  ## member outside the structures this module decodes, while it is stored
  ## uncompressed.
  var seen: seq[string]
  var cur = ""
  template flush() =
    if cur.len >= minLen and cur notin seen: seen.add cur
    cur.setLen 0
  for b in payload:
    if b >= 0x20'u8 and b <= 0x7e'u8: cur.add char(b)
    else: flush()
  flush()
  seen
