## verify/unpacked_record.nim — what packed containers were found to unpack to, by content.
##
## The validator holds a packed container to two pairs of figures: the stored ones, which it
## checks on the bytes at rest, and the raw ones, for which it unpacks them. A tick validates the
## whole chain, and unpacking a chain's recordings takes longer than everything else it does.
##
## An entry says: bytes with this stored hash, under this encoding, unpack to a container of this
## length and hash. That holds for these bytes wherever they lie and whenever they are read, so
## it is not a claim about a file. The validator still reads every packed object and computes its
## stored hash in every run; what an entry spares is the unpacking.
##
## An entry is believed only where it agrees with the manifest that is being checked, so it can
## let a check pass and never fail one: whatever is refused is refused for its own bytes.
##
## Kept as lines, added as they are learned, so a walk that is stopped goes on where it was. A
## line that is not whole is none. The caller owns the file, as it owns the tree it validates.

import std/[os, strutils, tables]

const Header = "blocktracer/unpacked-containers@1"

type
  Unpacked* = tuple[bytes: int, hash: string]
  UnpackedRecord* = ref object
    path: string
    known: Table[string, Unpacked]
    used: OrderedTable[string, Unpacked]
    file: File
    hits*: int       ## containers that were not unpacked, because an entry says what they hold

proc isContentHash(s: string): bool =
  result = s.len == 45 and s.startsWith("sha1:")
  if result:
    for c in s[5 .. ^1]:
      if c notin {'0' .. '9', 'a' .. 'f'}: return false

func line(key: string, u: Unpacked): string = key & " " & $u.bytes & " " & u.hash & " ."

proc openUnpackedRecord*(path: string): UnpackedRecord =
  ## The record at `path`, empty when there is none or it is something else.
  result = UnpackedRecord(path: path)
  if fileExists(path):
    let lines = readFile(path).split('\n')
    if lines.len > 0 and lines[0] == Header:
      for l in lines[1 .. ^1]:
        let p = l.split(' ')
        if p.len != 5 or p[4] != "." or not isContentHash(p[0]) or not isContentHash(p[3]) or
           p[2].len == 0 or p[2].len > 15 or not p[2].allCharsInSet(Digits): continue
        result.known[p[0] & " " & p[1]] = (parseInt(p[2]), p[3])
  # A cut last line stays behind the line end that is written first.
  let fresh = not fileExists(path) or not readFile(path).startsWith(Header & "\n")
  result.file = open(path, if fresh: fmWrite else: fmAppend)
  result.file.write(if fresh: Header & "\n" else: "\n")
  result.file.flushFile()

proc lookup*(r: UnpackedRecord, storedHash, encoding: string, u: var Unpacked): bool =
  ## What bytes with `storedHash` under `encoding` unpack to. The caller has computed the hash
  ## from the bytes in front of it.
  if r == nil: return false
  let key = storedHash & " " & encoding
  result = key in r.known
  if result:
    u = r.known[key]
    r.used[key] = u
    inc r.hits

proc learn*(r: UnpackedRecord, storedHash, encoding: string, u: Unpacked) =
  if r == nil: return
  let key = storedHash & " " & encoding
  r.known[key] = u
  r.used[key] = u
  r.file.write(line(key, u) & "\n")
  r.file.flushFile()

proc close*(r: UnpackedRecord, whole: bool) =
  ## After a walk that saw the whole tree only what it met stays, so the record doesn't grow for
  ## ever. Whole or not at all.
  if r == nil: return
  r.file.close()
  if not whole: return
  var text = Header & "\n"
  for key, u in r.used: text.add line(key, u) & "\n"
  let tmp = r.path & ".tmp"
  writeFile(tmp, text)
  moveFile(tmp, r.path)
