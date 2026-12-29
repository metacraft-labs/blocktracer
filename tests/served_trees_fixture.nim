## Writes the trace containers `tools/chain/check-served-trees-selftest.mjs` judges
## (SEC-962), with the pinned trace-format library's own writer, so each arm's
## container is a real one and differs from the control in exactly the member the
## arm names. No mock: the check under test decodes these bytes with the same
## library the published containers are read with.
##
## Usage: served_trees_fixture SPEC.json
##
## SPEC: `{out, paths: [{path, lineCount?}], lineCountTable, functions: [name],
## body: [{call, address, args?} | {step, line, values?} | {return} | {event}],
## sourceViews: [{path, text}], varnames: [name], types: [name], extraMember,
## pathsDatSuffix, metaDatVersion, truncate}`. `metaDatVersion` overwrites the version field
## of the `meta.dat` member, as in a container of an older recorder. `pathsDatSuffix` appends those bytes to the
## `paths.dat` member after its last record, outside every entry `paths.off`
## delimits. `varnames` and `types` are interned and used by nothing. `call` and `step` index `functions` and
## `paths`; `event` is a trace-log event's text, recorded at the current step.
## A step's `values` and a call's `args` are `[{name, value}]`: the variable's
## name, and a value as
## `{string}`, `{int}`, `{seq: [value]}`, `{tuple: [value]}`, `{struct: [value],
## fields?: [name]}`, `{variant, of: value}`, `{raw}`, `{error}`, `{enum}`, or
## `{cborHex}` — bytes written as they are, for a value that does not decode.
## Any value may carry `type: NAME`: it, and the values nested in it, are written
## with that type, registered in the type table under NAME (e.g. `[u8; 5]`,
## `str<5>`); otherwise the type is `Field`.
##
## BYTE-DETERMINISTIC: the same spec, written to any `out`, gives the same bytes. The
## writer otherwise mints a fresh UUIDv7 `recording_id` for every container (its
## metadata member), so two writes of one spec differed; the id is derived from the
## spec instead (`fixtureRecordingId`).

import std/[json, os, sha1, strutils, tables]
import results
import codetracer_trace_types
import codetracer_ctfs/[compact, base40]
import codetracer_trace_writer/[multi_stream_writer, compact_profile, cbor, call_stream,
  value_stream]

var namedTypes = initTable[string, TypeId]()
  ## The type ids of the `type` names the spec's values carry (`registerValueTypes`).

proc valueOf(j: JsonNode, parentType: TypeId): ValueRecord =
  ## The ValueRecord a fixture spec describes (see the module comment).
  let typeId = (if j.hasKey("type"): namedTypes[j["type"].getStr] else: parentType)
  if j.hasKey("string"): ValueRecord(kind: vrkString, text: j["string"].getStr, strTypeId: typeId)
  elif j.hasKey("int"): ValueRecord(kind: vrkInt, intVal: j["int"].getInt, intTypeId: typeId)
  elif j.hasKey("raw"): ValueRecord(kind: vrkRaw, rawStr: j["raw"].getStr, rawTypeId: typeId)
  elif j.hasKey("error"): ValueRecord(kind: vrkError, errorMsg: j["error"].getStr, errorTypeId: typeId)
  elif j.hasKey("enum"): ValueRecord(kind: vrkEnum, enumName: j["enum"].getStr, enumTypeId: typeId)
  elif j.hasKey("seq"):
    var e: seq[ValueRecord]
    for x in j["seq"]: e.add valueOf(x, typeId)
    ValueRecord(kind: vrkSequence, seqElements: e, seqTypeId: typeId)
  elif j.hasKey("tuple"):
    var e: seq[ValueRecord]
    for x in j["tuple"]: e.add valueOf(x, typeId)
    ValueRecord(kind: vrkTuple, tupleElements: e, tupleTypeId: typeId)
  elif j.hasKey("struct"):
    var e: seq[ValueRecord]
    var names: seq[string]
    for x in j["struct"]: e.add valueOf(x, typeId)
    for n in j{"fields"}.getElems: names.add n.getStr
    ValueRecord(kind: vrkStruct, fieldValues: e, fieldNames: names, structTypeId: typeId)
  elif j.hasKey("variant"):
    ValueRecord(kind: vrkVariant, discriminator: j["variant"].getStr,
                contents: @[valueOf(j["of"], typeId)], variantTypeId: typeId)
  else:
    raise newException(ValueError, "unknown value spec " & $j)

proc valueBytes(j: JsonNode, typeId: TypeId): seq[byte] =
  if j.hasKey("cborHex"):
    let h = j["cborHex"].getStr
    for i in countup(0, h.len - 2, 2): result.add byte(parseHexInt(h[i .. i + 1]))
  else:
    var enc = CborEncoder.init()
    enc.encodeCborValueRecord(valueOf(j, typeId))
    result = enc.getBytes

proc registerValueTypes(w: var MultiStreamTraceWriter, j: JsonNode) =
  ## Register, once, every `type` name a value in `j` carries, at any depth.
  case j.kind
  of JObject:
    if j.hasKey("type") and j["type"].kind == JString and j["type"].getStr notin namedTypes:
      namedTypes[j["type"].getStr] = TypeId(w.registerType(j["type"].getStr,
                                                           uint8(ord(tkString))).get)
    for _, x in j: registerValueTypes(w, x)
  of JArray:
    for x in j: registerValueTypes(w, x)
  else: discard

proc fixtureRecordingId*(spec: JsonNode): string =
  ## The container's `recording_id`, derived from the spec (its `out` left out): the
  ## SHA-1 of the spec's canonical JSON, laid out as a canonical UUIDv7 (version
  ## nibble 7, variant bits 10, lowercase, hyphenated), which the writer requires.
  var s = spec.copy
  if s.kind == JObject and s.hasKey("out"): s.delete("out")
  let h = ($secureHash($s)).toLowerAscii   # 40 hex digits
  var hex = h[0 ..< 32]
  hex[12] = '7'                                                   # version
  hex[16] = "89ab"[parseHexInt($hex[16]) and 3]                   # variant 10
  hex[0 ..< 8] & "-" & hex[8 ..< 12] & "-" & hex[12 ..< 16] & "-" & hex[16 ..< 20] &
    "-" & hex[20 ..< 32]

proc main(): int =
  let spec = parseJson(readFile(paramStr(1)))
  let outPath = spec["out"].getStr
  let fullPath = outPath & ".full"
  var w = initMultiStreamWriter(fullPath, "aztec-live-chain-replay",
                                recordingId = fixtureRecordingId(spec)).get
  doAssert w.setWorkdir("/aztec").isOk
  let table = spec{"lineCountTable"}.getBool
  if table: doAssert w.enableLineCountTable().isOk
  var pathIds: seq[uint64]
  for p in spec["paths"]:
    pathIds.add w.registerPath(p["path"].getStr,
      lineCount = uint64(p{"lineCount"}.getInt(if table: 1000 else: 0))).get
  var funcIds: seq[uint64]
  for f in spec["functions"]: funcIds.add w.registerFunction(f.getStr).get
  let strType = w.registerType("Field", uint8(ord(tkString))).get
  let addrVar = w.registerVarname("contractAddress").get
  for n in spec{"varnames"}.getElems: discard w.registerVarname(n.getStr).get
  for t in spec{"types"}.getElems: discard w.registerType(t.getStr, uint8(ord(tkString))).get
  registerValueTypes(w, spec["body"])
  for sv in spec{"sourceViews"}.getElems:
    let t = sv["text"].getStr
    var content = newSeq[byte](t.len)
    for i, c in t: content[i] = byte(c)
    discard w.registerSourceView(pathIds[sv["path"].getInt], 1, "pretty", content, @[]).get
  for item in spec["body"]:
    if item.hasKey("call"):
      var args: seq[CallArg]
      if item{"address"}.getStr.len > 0:
        var enc = CborEncoder.init()
        enc.encodeCborValueRecord(ValueRecord(kind: vrkString, text: item["address"].getStr,
                                              strTypeId: TypeId(strType)))
        args.add CallArg(varnameId: addrVar, value: enc.getBytes)
      for a in item{"args"}.getElems:
        args.add CallArg(varnameId: w.registerVarname(a["name"].getStr).get,
                         value: valueBytes(a["value"], TypeId(strType)))
      doAssert w.registerCall(funcIds[item["call"].getInt], args).isOk
    elif item.hasKey("step"):
      var vals: seq[VariableValue]
      for v in item{"values"}.getElems:
        vals.add VariableValue(varnameId: w.registerVarname(v["name"].getStr).get,
                               data: valueBytes(v["value"], TypeId(strType)))
      doAssert w.registerStep(pathIds[item["step"].getInt], uint64(item["line"].getInt), vals).isOk
    elif item.hasKey("return"):
      doAssert w.registerReturn(@[VoidReturnMarker]).isOk
    elif item.hasKey("event"):
      let t = item["event"].getStr
      var data = newSeq[byte](t.len)
      for i, c in t: data[i] = byte(c)
      doAssert w.registerIOEvent(elkTraceLogEvent, data).isOk
  doAssert w.close().isOk
  doAssert w.closeCtfs().isOk
  let fullStr = readFile(fullPath)
  removeFile(fullPath)
  var full = newSeq[byte](fullStr.len)
  for i, c in fullStr: full[i] = byte(c)
  var members = compactMembersOf(full).get
  let suffix = spec{"pathsDatSuffix"}.getStr
  if suffix.len > 0:
    var found = false
    for m in members.mitems:
      if m.name == "paths.dat":
        for c in suffix: m.payload.add byte(c)
        found = true
    doAssert found, "the container has no paths.dat member"
  let metaDatVersion = spec{"metaDatVersion"}.getInt(0)
  if metaDatVersion > 0:
    var found = false
    for m in members.mitems:
      if m.name == "meta.dat":
        m.payload[4] = byte(metaDatVersion and 0xff)       # after the four magic bytes
        m.payload[5] = byte(metaDatVersion shr 8)
        found = true
    doAssert found, "the container has no meta.dat member"
  let extra = spec{"extraMember"}.getStr
  if extra.len > 0:
    members.add CompactMember(name: extra, encodedName: base40Encode(extra),
                              payload: @[1'u8, 2, 3, 4])
  var bytes = encodeCompactContainer(members).get
  let cut = spec{"truncate"}.getInt(0)
  if cut > 0 and cut < bytes.len: bytes.setLen(cut)
  var s = newString(bytes.len)
  for i, b in bytes: s[i] = char(b)
  writeFile(outPath, s)
  0

when isMainModule:
  quit(main())
