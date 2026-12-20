## served-trees-scan: the container half of `tools/chain/check-served-trees.mjs`
## (SEC-962). It decodes trace containers in full with the pinned trace-format
## library (`served_trees_decode.nim`) and reports what each one carries; the
## check judges that report. The check builds this against
## `$CT_TRACE_FORMAT_NIM_SRC` and runs it over the containers it found. It reads
## the files it is given and writes only to stdout.
##
##   served-trees-scan --jobs FILE      one JSON object per line: {"id", "path"}
##   served-trees-scan --checker-version
##
## Output: one JSON object per job, one per line:
##   {"id", "ok": true, "members": [name], "steps", "calls", "values",
##    "texts": [{"at", "text"}],      every distinct decoded text of each section
##                                     (the part of `at` before its colon), at its
##                                     first place in that section
##    "raw": [{"member", "text"}]}    every distinct printable run of each member's bytes
##   {"id", "ok": false, "why"}       the container did not decode
## and a last line `{"done": N, "peakRssKiB": K}`.
##
## Exit 0 when every job was processed (whatever the verdicts), 2 on a usage
## error or an unreadable job list.

import std/[json, os, sets, strutils]
import results
import ./served_trees_decode

const ScanVersion* = "served-trees-scan/2"
  ## /2: a text is reported once per SECTION rather than once per container, so
  ## a text the path table carries is still reported where a value repeats it.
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
    for s in rawStrings(m.payload):
      rawRuns.add %*{"member": m.name, "text": s}
  %*{"id": id, "ok": true, "members": t.get.members, "steps": t.get.stepPath.len,
     "calls": t.get.calls, "values": t.get.values, "texts": texts, "raw": rawRuns}

proc main(): int =
  let args = commandLineParams()
  if args.len == 1 and args[0] == "--checker-version":
    echo CheckerVersion
    return 0
  if args.len != 2 or args[0] != "--jobs":
    stderr.writeLine "served-trees-scan: usage: served-trees-scan --jobs FILE | --checker-version"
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
