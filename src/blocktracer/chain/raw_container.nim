## chain/raw_container.nim — the recording a transaction's container is made of, read only when
## its bytes are needed.
##
## The site tick gives the ingest the whole record in every run, and nearly all of it is
## published already. Two things let a run leave those recordings unread:
##
## * THE LIST (`containers.json` beside `snapshot.json`, written by `site-publish.mjs delta`
##   when it is given a read record): for a container that is not copied into the snapshot
##   folder, the file it lies in, its sha256 and its length. Whoever reads the file holds it to
##   both, so what is used is what the list names, whatever happened to the file meanwhile.
## * THE PACK STORE (`--pack-store DIR`), the ingest's own folder: per sha256 of a recording
##   what its manifest says of it (`<sha256>.json`), and until the published tree serves it,
##   its packed bytes (`<sha256>.q<quality>.<encoding>`). A run that is stopped goes on with
##   what it packed. Everything in it can be made again: an entry that is not whole, or
##   doesn't fit, is not there.
##
## Without either, every container is read from the snapshot folder, as before.

import std/[json, os, strutils, tables]
import ../contract/[container_encoding, ids, sha256]

const
  ContainerListName* = "containers.json"
  ContainerListFormat* = "blocktracer/snapshot-containers@1"
  PackRecordFormat* = "blocktracer/packed-container@1"

type
  ListedContainer* = object
    path*, sha256*: string
    bytes*: int

  RawContainer* = object
    ## One recording: its length and content hash always, its bytes when they were read.
    bytes*: int
    hash*: string        ## `contentHashSha1` of the bytes
    sha256*: string      ## "" for a container that is read from the snapshot folder
    path*: string        ## where the bytes are
    data*: string        ## "" when they were not read

proc isSha256(s: string): bool =
  result = s.len == 64
  for c in s:
    if c notin {'0' .. '9', 'a' .. 'f'}: return false

proc readContainerList*(snapshotDir: string): Table[string, ListedContainer] =
  ## The list of `snapshotDir`; empty when it has none. One that cannot be read as a list
  ## raises: a container it should name would otherwise be reported as missing.
  let file = snapshotDir / ContainerListName
  if not fileExists(file): return
  proc refuse(why: string) = raise newException(ValueError, file & " " & why)
  var doc: JsonNode
  try: doc = parseJson(readFile(file))
  except CatchableError as e: refuse("does not parse as JSON (" & e.msg & ")")
  if doc.kind != JObject or doc{"format"}.getStr != ContainerListFormat: refuse("is not " & ContainerListFormat)
  let list = doc{"containers"}
  if list == nil or list.kind != JObject: refuse("lists no containers")
  for rel, e in list:
    let c = ListedContainer(path: e{"path"}.getStr, sha256: e{"sha256"}.getStr, bytes: e{"bytes"}.getInt(-1))
    if not isAbsolute(c.path) or not isSha256(c.sha256) or c.bytes < 0 or not rel.startsWith("ct/"):
      refuse("has an entry for " & rel & " that names no file, sha256 and length")
    result[rel] = c

proc entry(store, sha256, suffix: string): string = store / sha256[0 .. 1] / (sha256 & suffix)

proc put(path, bytes: string) =
  ## Whole or not at all: a run can be stopped at any moment.
  createDir path.parentDir
  # One name for each entry, so what a killed run left is written over and does not pile up.
  let tmp = path & ".tmp"
  writeFile(tmp, bytes)
  moveFile(tmp, path)

proc knownRaw*(store: string, c: ListedContainer): RawContainer =
  ## What the pack store says of the recording, `hash` "" when it says nothing that fits.
  result = RawContainer(sha256: c.sha256, path: c.path, bytes: c.bytes)
  if store.len == 0: return
  let file = store.entry(c.sha256, ".json")
  if not fileExists(file): return
  var r: JsonNode
  try: r = parseJson(readFile(file))
  except CatchableError: return
  if r.kind == JObject and r{"format"}.getStr == PackRecordFormat and r{"sha256"}.getStr == c.sha256 and
     r{"bytes"}.getInt(-1) == c.bytes and r{"hash"}.getStr.startsWith("sha1:"):
    result.hash = r{"hash"}.getStr

proc load*(r: var RawContainer) =
  ## Read a listed recording's bytes, held to its length and sha256.
  if r.data.len > 0: return
  # Opening a pipe would wait for its other end, and a link is no input (`lib/input-files.mjs`).
  var regular = false
  try:
    let info = getFileInfo(r.path, followSymlink = false)
    regular = info.kind == pcFile and not info.isSpecial
  except CatchableError as e:
    raise newException(ValueError, "the container at " & r.path & " cannot be read (" & e.msg & ")")
  if not regular:
    raise newException(ValueError, "the container at " & r.path & " is not a regular file")
  var data = ""
  try: data = readFile(r.path)
  except CatchableError as e:
    raise newException(ValueError, "the container at " & r.path & " cannot be read (" & e.msg & ")")
  if data.len != r.bytes or sha256Hex(data) != r.sha256:
    raise newException(ValueError, "the container at " & r.path & " is not the file that was listed with " &
      $r.bytes & " bytes and sha256 " & r.sha256)
  r.data = data
  r.hash = contentHashSha1(data)

proc rememberRaw*(store: string, r: RawContainer) =
  ## Keep what the manifest needs of a recording that was read and is a container.
  if store.len == 0 or r.sha256.len == 0: return
  store.entry(r.sha256, ".json").put((%*{"format": PackRecordFormat, "sha256": r.sha256,
    "bytes": r.bytes, "hash": r.hash}).pretty & "\n")

proc packName(r: RawContainer, enc: ContainerEncoding, quality: int): string =
  ".q" & $quality & "." & $enc

proc packed*(store: string, r: RawContainer, enc: ContainerEncoding, quality: int): string =
  ## The packed bytes an earlier run left, held to the hash it wrote beside them; "" when none.
  if store.len == 0 or r.sha256.len == 0: return
  let file = store.entry(r.sha256, r.packName(enc, quality))
  try:
    let (data, said) = (readFile(file), readFile(file & ".hash").strip)
    if data.len > 0 and contentHashSha1(data) == said: result = data
  except CatchableError: discard

proc keepPacked*(store: string, r: RawContainer, enc: ContainerEncoding, quality: int, data: string) =
  if store.len == 0 or r.sha256.len == 0: return
  let file = store.entry(r.sha256, r.packName(enc, quality))
  file.put(data)
  put(file & ".hash", contentHashSha1(data) & "\n")

proc dropPacked*(store: string, r: RawContainer, enc: ContainerEncoding, quality: int) =
  ## The published tree has these bytes now.
  if store.len == 0 or r.sha256.len == 0: return
  let file = store.entry(r.sha256, r.packName(enc, quality))
  for f in [file, file & ".hash"]:
    if fileExists(f): removeFile f
