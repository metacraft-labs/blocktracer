## chain/rebuild_records.nim — the snapshot's rebuild records, read only through
## the list that names them (Source-Resolution.md §4.0, "Where a record lives").
##
## A rebuild record is one JSON file per unit in the snapshot tree, outside every
## source bundle, and the snapshot's `rebuildRecords` member lists each with its unit
## and the sha256 of the file. This module reads a record ONLY through that list: a
## file the list does not name is never opened, and a listed file that is missing,
## that sits outside the snapshot directory, or whose sha256 differs from its entry
## counts as NO RECORD. It is never a refusal of the capture, because a missing record
## only withholds what the record would have licensed.
##
## WHAT A RECORD LICENSES, PER ARTIFACT AND NEVER PER UNIT (`recordAdmitsText`,
## `recordAdmitsPositions`). A capture that carries a `rebuildRecords` list has every
## published source file and every step position judged against it:
##
##   1. a source TEXT file is shown when its sha256 equals the record's
##      `sourceDigest.files` entry for its path, or a `sourceDigest.dependencies` digest;
##   2. step POSITIONS derive from a source map, so a step keeps its position only when
##      the record's `artifacts["sourceMap:<unit>"]` names a map file the tree carries
##      that hashes to that digest; otherwise the unit's steps are unpositioned and its
##      text is still governed by (1);
##   3. each entry `artifacts` member is `{path, sha256}`;
##   4. an entry `artifacts` digest the record's own `artifacts` does not state refuses
##      the capture (`artifactsDisagree`).
##
## It does not judge a record's match result: the per-chain rows that do (§4.1–§4.4)
## read the verified records.
##
## The digest is SHA-256 (FIPS 180-4,
## <https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.180-4.pdf>), implemented in
## `contract/sha256.nim` because this package declares no third-party dependency and the standard library
## carries none; `tests/tchainsnapshot.nim` checks it against the FIPS test vectors.

import std/[json, os, strutils, tables]

import ../contract/sha256
export sha256   # `sha256Hex`, which this module used to define

type
  RebuildRecordCheck* = object
    ## One entry of `rebuildRecords`, and whether its file is a record.
    unit*, path*: string
    ok*: bool             ## the file is present, inside the tree, and its sha256 matches
    why*: string          ## why it counts as no record, when `ok` is false
    record*: JsonNode     ## the parsed record, when `ok`
    textDigests*: Table[string, string]
      ## `sourceDigest.files` of the record: source path -> the digest a shown text
      ## file must have (lowercase hex, any `sha256:` prefix removed)
    dependencyDigests*: seq[string]
      ## `sourceDigest.dependencies[].digest`, on the same terms
    sourceMapShown*: bool
      ## Whether the record's source map may position steps: the entry names it
      ## under `artifacts["sourceMap:<unit>"]`, the file is in the tree, and its sha256
      ## equals both the entry's and the record's own `artifacts[key].sha256`.
    sourceMapWhy*: string ## why not, when `sourceMapShown` is false
    artifactsDisagree*: string
      ## Non-empty when the entry's `artifacts` names a digest the record's own
      ## `artifacts` does not: the capture is refused for it (`S5-REBUILD-ARTIFACTS-AGREE`).

proc insideTreePath*(rel: string): bool =
  ## A relative path with no `..` component and no root, so it names a file inside
  ## the snapshot directory and nowhere else.
  if rel.len == 0 or rel.isAbsolute or rel.startsWith("/") or rel.startsWith("\\"): return false
  for part in rel.replace('\\', '/').split('/'):
    if part == "..": return false
  true

proc digestOf(n: JsonNode): string =
  ## A digest as a record states it: lowercase hex, with a `sha256:` prefix removed.
  result = (if n == nil or n.kind != JString: "" else: n.getStr.toLowerAscii)
  if result.startsWith("sha256:"): result = result["sha256:".len .. ^1]

proc readRecordFacts(c: var RebuildRecordCheck, snapshotDir: string, entryArtifacts: JsonNode) =
  ## The parts of an intact record the per-artifact rule reads: the text digests, the
  ## dependency digests, and whether the source map the entry names is present and
  ## agrees with the record (rules 1, 2 and 4 of the generic record reader).
  let sd = c.record{"sourceDigest"}
  let files = (if sd == nil: nil else: sd{"files"})
  if files != nil and files.kind == JObject:
    for p, d in files: c.textDigests[p] = digestOf(d)
  let deps = (if sd == nil: nil else: sd{"dependencies"})
  if deps != nil and deps.kind == JArray:
    for d in deps:
      let g = digestOf(d{"digest"})
      if g.len > 0: c.dependencyDigests.add g
  let recArts = c.record{"artifacts"}
  c.sourceMapWhy = "the entry names no source map"
  if entryArtifacts == nil or entryArtifacts.kind != JObject: return
  for key, art in entryArtifacts:
    let want = digestOf(art{"sha256"})
    let recArt = (if recArts == nil or recArts.kind != JObject: nil else: recArts{key})
    let recorded = (if recArt == nil: "" else: digestOf(recArt{"sha256"}))
    if recorded != want:
      c.artifactsDisagree = "the entry names " & key & " with sha256 " & want &
        " and the record " & c.path & " states " & (if recorded.len == 0: "none" else: recorded)
      continue
    # ONLY THIS UNIT'S OWN SOURCE MAP positions its steps (rule 2): the key is
    # `sourceMap:<unit>` for the entry's own unit, so a map listed under another
    # unit's key licenses nothing here.
    if key != "sourceMap:" & c.unit: continue
    let ap = art{"path"}.getStr
    if not insideTreePath(ap):
      c.sourceMapWhy = "the source map path " & ap & " is not inside the snapshot directory"
    elif not fileExists(snapshotDir / ap):
      c.sourceMapWhy = "the source map " & ap & " is not in the snapshot"
    elif sha256Hex(readFile(snapshotDir / ap)) != want:
      c.sourceMapWhy = "the source map " & ap & " does not hash to its listed sha256"
    else:
      c.sourceMapShown = true
      c.sourceMapWhy = ""

proc checkRebuildRecord*(snapshotDir, unit, path, sha256: string,
                         entryArtifacts: JsonNode = nil): RebuildRecordCheck =
  ## One entry of the snapshot's `rebuildRecords` list, checked against its file. The
  ## caller reads the entry's members (`chain/ingest.nim`, where the member census sees
  ## them) and passes them in; `entryArtifacts` is the entry's `artifacts` map, key to
  ## `{path, sha256}`, or `nil`.
  result = RebuildRecordCheck(unit: unit, path: path)
  let want = sha256.toLowerAscii
  if unit.len == 0 or path.len == 0 or want.len != 64:
    result.why = "the entry names no unit, no path, or no 64-digit sha256"
  elif not insideTreePath(path):
    result.why = "the path " & path & " is not inside the snapshot directory"
  elif not fileExists(snapshotDir / path):
    result.why = "the file " & path & " is not in the snapshot"
  else:
    let bytes = readFile(snapshotDir / path)
    let got = sha256Hex(bytes)
    if got != want:
      result.why = "the file " & path & " has sha256 " & got & ", not the listed " & want
    else:
      try:
        let doc = parseJson(bytes)
        if doc.kind != JObject:
          result.why = "the file " & path & " is not a JSON object"
        else:
          result.ok = true
          result.record = doc
          readRecordFacts(result, snapshotDir, entryArtifacts)
      except JsonParsingError, ValueError:
        result.why = "the file " & path & " is not JSON"

proc readRebuildRecords*(snapshotDir: string, list: JsonNode): seq[RebuildRecordCheck] =
  ## Every entry of a `rebuildRecords` list, checked (`checkRebuildRecord`). `nil` or a
  ## member that is not a list yields none: an absent list is a capture with no records.
  if list == nil or list.kind != JArray: return
  for e in list:
    result.add checkRebuildRecord(snapshotDir, e{"unit"}.getStr, e{"path"}.getStr,
                                  e{"sha256"}.getStr)

proc recordAdmitsText*(checks: openArray[RebuildRecordCheck], path, content: string): bool =
  ## RULE 1, PER FILE: a source text file is shown when its sha256 equals the digest
  ## an intact record states for that path (`sourceDigest.files`), or the digest of
  ## one of an intact record's dependencies. A file no record covers is not shown.
  let got = sha256Hex(content)
  for c in checks:
    if not c.ok: continue
    if c.textDigests.getOrDefault(path) == got: return true
    if got in c.dependencyDigests: return true
  false

proc recordAdmitsPositions*(checks: openArray[RebuildRecordCheck], path: string): bool =
  ## RULE 2, PER UNIT: a step placed in `path` keeps its position only when an intact
  ## record covering that path names a source map that is present in the tree and
  ## hashes to both the entry's and the record's digest (`sourceMapShown`). Otherwise
  ## the unit's steps are unpositioned, and its text is still governed by rule 1.
  for c in checks:
    if c.ok and c.sourceMapShown and path in c.textDigests: return true
  false
