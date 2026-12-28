## ct_member_diff.nim — show that a `meta-dat-v7` conversion changed nothing but the version.
##
## WHY MEMBERS AND NOT DECODED VALUES. The pinned reader (`openNewTraceFromBytes`) reads
## `meta.dat` 7 only, so the original (`meta.dat` 6) cannot be decoded by it, and a
## comparison of decoded steps "before and after" would need a second, older reader. It is
## not needed: every step, value, call and event the reader decodes comes from the payload of
## a container member. This tool decodes the member list of BOTH files from disk, with the
## pinned trace-format library, and requires the same members in the same order with
## byte-identical payloads, except bytes 4-5 of `meta.dat` (its schema version). Equal
## payloads decode to equal steps and values. It then decodes every path, step, value, call
## and event of the converted file with the pinned reader and prints the counts. (It does not
## repeat `meta_dat_v7.nim`'s step-map walk: that tool has already done it before it wrote.)
##
## Output, one line on stdout:
##   members <n> identical except meta.dat <from> -> <to>; decoded: <p> paths, <s> steps, <v> values, <c> calls, <e> events
## Exit 0 when that holds; 1 with the reason on stderr otherwise; 2 on usage.
##
## Usage: ct_member_diff ORIGINAL.ct CONVERTED.ct

import std/os
import results
import codetracer_ctfs/types
import codetracer_ctfs/compact
from codetracer_ctfs/container import readWholeFileCompression
import codetracer_trace_writer/new_trace_reader

const MetaMember = "meta.dat"

proc toBytes(s: string): seq[byte] =
  result = newSeq[byte](s.len)
  if s.len > 0: copyMem(addr result[0], unsafeAddr s[0], s.len)

proc members(stored: seq[byte]): Result[seq[CompactMember], string] =
  if stored.len < 6 or stored[5] != CtfsVersionV6:
    return err("not a version-6 (compact) container")
  let scheme = ? readWholeFileCompression(stored)
  let image = ? reconstructImage(stored)
  decodeCompactContainer(image, bodyReconstructed = scheme != wfcNone)

proc metaVersion(p: seq[byte]): Result[uint16, string] =
  if p.len < 6 or p[0] != byte('C') or p[1] != byte('T') or p[2] != byte('M') or
      p[3] != byte('D'):
    return err("meta.dat has no CTMD magic")
  ok(uint16(p[4]) or (uint16(p[5]) shl 8))

proc compare(a, b: seq[byte]): Result[string, string] =
  let ma = ? members(a)
  let mb = ? members(b)
  if ma.len != mb.len:
    return err("member count " & $ma.len & " -> " & $mb.len)
  var fromV, toV = 0'u16
  var sawMeta = false
  for i in 0 ..< ma.len:
    if ma[i].name != mb[i].name:
      return err("member " & $i & " is " & ma[i].name & " in the original and " & mb[i].name &
                 " in the converted file")
    if ma[i].name == MetaMember:
      sawMeta = true
      fromV = ? metaVersion(ma[i].payload)
      toV = ? metaVersion(mb[i].payload)
      if ma[i].payload.len != mb[i].payload.len:
        return err("meta.dat changed length")
      for k in 0 ..< ma[i].payload.len:
        if k != 4 and k != 5 and ma[i].payload[k] != mb[i].payload[k]:
          return err("meta.dat differs at byte " & $k & ", not only in its version")
    elif ma[i].payload != mb[i].payload:
      return err("member " & ma[i].name & " differs")
  if not sawMeta:
    return err("no meta.dat member")
  # The converted file, decoded in full by the pinned reader (meta.dat 7 only).
  var r = ? openNewTraceFromBytes(b)
  var paths, values, calls, events = 0'u64
  for i in 0'u64 ..< r.pathCount():
    discard ? r.path(i)
    inc paths
  let n = ? r.stepCount()
  for i in 0'u64 ..< n:
    discard ? r.step(i)
    values += uint64((? r.values(i)).len)
  for k in 0'u64 ..< (? r.callCount()):
    discard ? r.call(k)
    inc calls
  for k in 0'u64 ..< (? r.ioEventCount()):
    discard ? r.ioEvent(k)
    inc events
  ok("members " & $ma.len & " identical except meta.dat " & $fromV & " -> " & $toV &
     "; decoded: " & $paths & " paths, " & $n & " steps, " & $values & " values, " &
     $calls & " calls, " & $events & " events")

proc main(): int =
  let args = commandLineParams()
  if args.len != 2:
    stderr.writeLine "usage: ct_member_diff ORIGINAL.ct CONVERTED.ct"
    return 2
  let r = compare(toBytes(readFile(args[0])), toBytes(readFile(args[1])))
  if r.isErr:
    stderr.writeLine args[1], ": ", r.error
    return 1
  echo r.get
  0

when isMainModule:
  quit(main())
