## Writes the trace containers `tools/chain/check-served-trees-selftest.mjs` judges
## (SEC-962), with the pinned trace-format library's own writer, so each arm's
## container is a real one and differs from the control in exactly what the arm
## names. No mock: the check under test decodes these bytes with the same library
## the published containers are read with.
##
## Usage: served_trees_fixture SPEC.json
##
## SPEC: `{out, paths: [path], functions: [name], body: [item], srcviews?,
## extraMember?, pathsDatSuffix?, truncate?}`. A body item is one of
##
## * `{call: i, args?: [{name, value}]}` — a call of `functions[i]`;
## * `{step: i, line: n, values?: [{name, value}]}` — a step in `paths[i]`;
## * `{return: true}` — the innermost call returns;
## * `{event: text}` — a trace-log event's text, recorded at the current step.
##
## A value is `{string}`, `{int}`, `{seq: [value]}`, `{tuple: [value]}`,
## `{struct: [value], fields?: [name]}` or `{variant, of: value}`.
## `srcviews: [{path: i, text}]` registers an alternate source view of `paths[i]`
## holding `text`. `extraMember` appends a member of that name the decoder does not know;
## `pathsDatSuffix` appends those bytes to the `paths.dat` member after its last record,
## outside every entry `paths.off` delimits;
## `truncate` cuts the written container to that many bytes.

import std/[json, os]
import results
import codetracer_trace_types
import codetracer_ctfs/[compact, base40]
import codetracer_trace_writer/[multi_stream_writer, compact_profile, cbor, call_stream,
  value_stream]

proc valueOf(j: JsonNode, typeId: TypeId): ValueRecord =
  ## The ValueRecord a fixture spec describes (see the module comment).
  if j.hasKey("string"): ValueRecord(kind: vrkString, text: j["string"].getStr, strTypeId: typeId)
  elif j.hasKey("int"): ValueRecord(kind: vrkInt, intVal: j["int"].getInt, intTypeId: typeId)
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
  var enc = CborEncoder.init()
  enc.encodeCborValueRecord(valueOf(j, typeId))
  enc.getBytes

proc main(): int =
  let spec = parseJson(readFile(paramStr(1)))
  let outPath = spec["out"].getStr
  let fullPath = outPath & ".full"
  var w = initMultiStreamWriter(fullPath, "served-trees-fixture").get
  doAssert w.setWorkdir("/fixture").isOk
  var pathIds: seq[uint64]
  for p in spec["paths"]: pathIds.add w.registerPath(p.getStr).get
  var funcIds: seq[uint64]
  for f in spec["functions"]: funcIds.add w.registerFunction(f.getStr).get
  let strType = TypeId(w.registerType("Field", uint8(ord(tkString))).get)
  for item in spec["body"]:
    if item.hasKey("call"):
      var args: seq[CallArg]
      for a in item{"args"}.getElems:
        args.add CallArg(varnameId: w.registerVarname(a["name"].getStr).get,
                         value: valueBytes(a["value"], strType))
      doAssert w.registerCall(funcIds[item["call"].getInt], args).isOk
    elif item.hasKey("step"):
      var vals: seq[VariableValue]
      for v in item{"values"}.getElems:
        vals.add VariableValue(varnameId: w.registerVarname(v["name"].getStr).get,
                               data: valueBytes(v["value"], strType))
      doAssert w.registerStep(pathIds[item["step"].getInt], uint64(item["line"].getInt), vals).isOk
    elif item.hasKey("return"):
      doAssert w.registerReturn(@[VoidReturnMarker]).isOk
    elif item.hasKey("event"):
      let t = item["event"].getStr
      var data = newSeq[byte](t.len)
      for i, c in t: data[i] = byte(c)
      doAssert w.registerIOEvent(elkTraceLogEvent, data).isOk
  for v in spec{"srcviews"}.getElems:
    let t = v["text"].getStr
    var content = newSeq[byte](t.len)
    for i, c in t: content[i] = byte(c)
    doAssert w.registerSourceView(pathIds[v["path"].getInt], 0'u8, "fixture-view", content,
                                  newSeq[byte]()).isOk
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
