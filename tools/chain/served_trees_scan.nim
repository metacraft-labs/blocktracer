## served-trees-scan: the container half of `tools/chain/check-served-trees.mjs`
## (SEC-962). It decodes trace containers in full with the pinned trace-format
## library (`served_trees_decode.nim`) and reports what each one carries; the
## check judges that report. The check builds this against
## `$CT_TRACE_FORMAT_NIM_SRC` and runs it over the containers it found. It reads
## the files it is given and writes only to stdout.
##
##   served-trees-scan --jobs FILE      one JSON object per line: {"id", "path"}
##   served-trees-scan --tx-keys FILE   one JSON object per line: {"id", "chain", "row", "tx"}
##   served-trees-scan --checker-version
##
## Output: one JSON object per job, one per line:
##   {"id", "ok": true, "members": [name], "steps", "calls", "values",
##    "texts": [{"at", "text"}],      every distinct decoded text of each section
##                                     (the part of `at` before its colon), at its
##                                     first place in that section
##    "raw": [{"member", "text"}],    every distinct printable run of each member's bytes,
##                                     except `paths.dat`'s, which are listed once per
##                                     occurrence with `"offset"`, the run's first byte
##    "pathTable": [[first, last] | null]}  per path id, the exact byte range of its
##                                     text in `paths.dat` (`pathTextRangesOf`)
##   {"id", "ok": false, "why"}       the container did not decode
## and a last line `{"done": N, "peakRssKiB": K}`.
##
## `--tx-keys` answers, for each transaction id, where the producers key it: one
## line `{"id", "ok": true, "key", "factsPath"}` or `{"id", "ok": false, "why"}`.
## `row` is the chain's row of the client registry (`null` when none) and is read
## with `parseChainIdentifierEncoding`; `factsPath` is `txFactsPath`
## (`src/blocktracer/contract/shards.nim`) and `key` its last segment, the tx in
## its key form, so the check holds no second copy of the shard or case rule.
##
## Exit 0 when every job was processed (whatever the verdicts), 2 on a usage
## error or an unreadable job list.

import std/[json, os, sets, strutils]
import results
import ./served_trees_decode
import ../../src/blocktracer/contract/shards

const ScanVersion* = "served-trees-scan/3"
  ## /2: a text is reported once per SECTION rather than once per container, so
  ## a text the path table carries is still reported where a value repeats it.
  ## /3: `paths.dat`'s runs carry their offsets and every path text its byte
  ## range, so the check removes exactly the excused entries' bytes.
const TraceFormatSrc {.strdefine.} = ""
  ## The pinned library's source path the build was handed. Its store path names
  ## its content, so it is part of the checker version.
const CheckerVersion* = ScanVersion & "+" & ContainerDecodeVersion & "+" &
  TraceFormatSrc.extractFilename

proc vmHwmKiB(): int =
  ## Peak resident memory of this process so far; -1 where the host has no
  ## `/proc/self/status`.
  try:
    for line in lines("/proc/self/status"):
      if line.startsWith("VmHWM:"):
        return parseInt(line.split(':')[1].strip.split(' ')[0])
  except CatchableError: discard
  -1

proc scanOne*(id, path: string): JsonNode =
  ## What one container file carries.
  var raw: string
  try: raw = readFile(path)
  except CatchableError as e:
    return %*{"id": id, "ok": false, "why": "cannot be read: " & e.msg}
  let t = decodeContainerTexts(raw)
  if t.isErr:
    return %*{"id": id, "ok": false, "why": t.error}
  var texts = newJArray()
  var seen = initHashSet[string]()
  for x in t.get.texts:
    # Once per section, not once per container: the check excuses some texts in
    # the path table only, so the same text elsewhere must reach it on its own.
    let section = x.at.split(':')[0]
    if not seen.containsOrIncl(section & "\0" & x.text):
      texts.add %*{"at": x.at, "text": x.text}
  var rawRuns = newJArray()
  for m in t.get.rawMembers:
    if m.name == "paths.dat":
      for (offset, s) in rawRunsAt(m.payload):
        rawRuns.add %*{"member": m.name, "text": s, "offset": offset}
    else:
      for s in rawStrings(m.payload):
        rawRuns.add %*{"member": m.name, "text": s}
  var pathTable = newJArray()
  for (first, last) in t.get.pathTextRanges:
    pathTable.add(if first < 0: newJNull() else: %*[first, last])
  %*{"id": id, "ok": true, "members": t.get.members, "steps": t.get.stepPath.len,
     "calls": t.get.calls, "values": t.get.values, "texts": texts, "raw": rawRuns,
     "pathTable": pathTable}

proc txKeyOne*(id, chain: string, row: JsonNode, tx: string): JsonNode =
  ## Where the producers key one transaction id of `chain`, read through the
  ## chain's registry row: its key form and its facts path. A row that declares an
  ## encoding outside the closed set, or an encoding that cannot be a path segment,
  ## raises in the shared derivation; that is reported, never defaulted.
  ##
  ## The shared derivation keys whatever it is handed, so a malformed id is refused
  ## first through `identifierKeyRefusal` (the same module): an id that is not an
  ## id of its chain has no key, and the check fails it rather than keying it.
  try:
    let enc = parseChainIdentifierEncoding(row)
    let refusal = identifierKeyRefusal(enc, KindTransaction, tx)
    if refusal.len > 0:
      return %*{"id": id, "ok": false, "why": "the tx cannot be keyed: " & refusal}
    let path = txFactsPath(chain, tx, enc)
    # The key form is the path's last segment: `txFactsPath` names the object by it,
    # and a well-formed id holds no `/`.
    %*{"id": id, "ok": true, "key": path.extractFilename.changeFileExt(""),
       "factsPath": path}
  except CatchableError as e:
    %*{"id": id, "ok": false, "why": e.msg}

proc main(): int =
  let args = commandLineParams()
  if args.len == 1 and args[0] == "--checker-version":
    echo CheckerVersion
    return 0
  if args.len == 2 and args[0] == "--tx-keys":
    try:
      for line in lines(args[1]):
        if line.strip.len == 0: continue
        let j = parseJson(line)
        let row = if j.hasKey("row") and j["row"].kind != JNull: j["row"] else: nil
        stdout.writeLine $txKeyOne(j["id"].getStr, j["chain"].getStr, row, j["tx"].getStr)
    except CatchableError as e:
      stderr.writeLine "served-trees-scan: the key list cannot be read: " & e.msg
      return 2
    return 0
  if args.len != 2 or args[0] != "--jobs":
    stderr.writeLine "served-trees-scan: usage: served-trees-scan --jobs FILE | --tx-keys FILE | --checker-version"
    return 2
  var jobs: seq[(string, string)]
  try:
    for line in lines(args[1]):
      if line.strip.len == 0: continue
      let j = parseJson(line)
      jobs.add (j["id"].getStr, j["path"].getStr)
  except CatchableError as e:
    stderr.writeLine "served-trees-scan: the job list cannot be read: " & e.msg
    return 2
  for (id, path) in jobs:
    stdout.writeLine $scanOne(id, path)
  stdout.writeLine $(%*{"done": jobs.len, "peakRssKiB": vmHwmKiB()})
  0

when isMainModule:
  quit(main())
