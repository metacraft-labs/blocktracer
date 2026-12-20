## Writes the trace containers `tools/chain/check-served-trees-selftest.mjs` judges
## (SEC-962), with the pinned trace-format library's own writer, so each arm's
## container is a real one and differs from the control in exactly the member the
## arm names. No mock: the check under test decodes these bytes with the same
## library the published containers are read with.
##
## Usage: served_trees_fixture SPEC.json
##
## SPEC: `{out, paths: [{path, lineCount?}], lineCountTable, functions: [name],
## body: [{call, address} | {step, line} | {return} | {event}], sourceViews:
## [{path, text}], extraMember, truncate}`. `call` and `step` index `functions` and
## `paths`; `event` is a trace-log event's text, recorded at the current step.

import std/[json, os]
import results
import codetracer_trace_types
import codetracer_ctfs/[compact, base40]
import codetracer_trace_writer/[multi_stream_writer, compact_profile, cbor, call_stream]

proc main(): int =
  let spec = parseJson(readFile(paramStr(1)))
  let outPath = spec["out"].getStr
  let fullPath = outPath & ".full"
  var w = initMultiStreamWriter(fullPath, "aztec-live-chain-replay").get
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
      doAssert w.registerCall(funcIds[item["call"].getInt], args).isOk
    elif item.hasKey("step"):
      doAssert w.registerStep(pathIds[item["step"].getInt], uint64(item["line"].getInt), []).isOk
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
