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
##      that hashes to that digest. This is judged per FILE: a file is positioned by the
##      map of any record that states the digest of its published text, so by those of
##      the modules its code is inlined into as well. The text is governed by (1) alone;
##   3. the list entry MAY name the same artifact, `{path, sha256}`; one that does not
##      leaves the file to the record, which the entry binds by its own sha256;
##   4. an entry `artifacts` digest the record's own `artifacts` does not state refuses
##      the capture (`artifactsDisagree`).
##
## A DISASSEMBLY IS NOT A SOURCE TEXT (`isModuleListing`). It is derived from the
## chain's own module bytes and no compiler's source map positions it, so no record
## speaks of it and the rules above do not apply to it.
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
      ## Whether the record's source map may position steps: the record names it
      ## under `artifacts["sourceMap:<unit>"]`, the file is in the tree, and its sha256
      ## equals the record's `artifacts[key].sha256` (and the entry's, when the entry
      ## names the artifact too).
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
  ## dependency digests, and whether the unit's source map is present and is the file
  ## the record states (rules 1 to 4 of the generic record reader).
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
  let ownKey = "sourceMap:" & c.unit
  var ownPath = ""
  var ownDigest = ""
  let own = (if recArts == nil or recArts.kind != JObject: nil else: recArts{ownKey})
  if own != nil:
    ownPath = own{"path"}.getStr
    ownDigest = digestOf(own{"sha256"})
  if entryArtifacts != nil and entryArtifacts.kind == JObject:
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
      if key == ownKey: ownPath = art{"path"}.getStr
  if ownPath.len == 0:
    c.sourceMapWhy = "neither the record nor its entry names a source map file for the unit"
  elif ownDigest.len != 64:
    c.sourceMapWhy = "the record states no 64-digit sha256 for the unit's source map"
  elif not insideTreePath(ownPath):
    c.sourceMapWhy = "the source map path " & ownPath & " is not inside the snapshot directory"
  elif not fileExists(snapshotDir / ownPath):
    c.sourceMapWhy = "the source map " & ownPath & " is not in the snapshot"
  elif sha256Hex(readFile(snapshotDir / ownPath)) != ownDigest:
    c.sourceMapWhy = "the source map " & ownPath & " does not hash to its listed sha256"
  else:
    c.sourceMapShown = true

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

proc recordAdmitsPositions*(checks: openArray[RebuildRecordCheck], path, content: string): bool =
  ## RULE 2, PER FILE: a step placed in `path` keeps its position only when an intact
  ## record states the digest of THIS text at that path and its source map is present in
  ## the tree under the digest the record states (`sourceMapShown`). The digest is what
  ## tells two builds of an upgraded module apart: the map of one positions nothing in
  ## the text of the other. A file whose code is inlined into other modules is listed by
  ## their records too, and any one of their maps licenses it.
  let got = sha256Hex(content)
  for c in checks:
    if c.ok and c.sourceMapShown and c.textDigests.getOrDefault(path) == got: return true
  false

proc shortAddress(a: string): string =
  ## A Move address without its leading zeros, lowercase: `0x01` and `0x1` are one.
  if not a.startsWith("0x"): return ""
  "0x" & a[2 .. ^1].toLowerAscii.strip(trailing = false, chars = {'0'})

proc isModuleListing*(shape, language, path, content: string): bool =
  ## Whether a file of a bundle is the DISASSEMBLY of an Aptos module, as the recorder
  ## writes it: its bundle says so (`shape`, `language`), it is at
  ## `0x<address>/bytecode/<module>.mv.masm`, and it opens as `aptos move disassemble`
  ## opens every listing, naming the same module:
  ##
  ##   // Bytecode version v10
  ##   module 0x<address>::<module>
  ##
  ## This tells a listing from a source text under a wrong label. Whether the listing is
  ## the chain's is the producer's to answer (`produce-aptos-snapshot.mjs`).
  const Ext = ".mv.masm"
  if shape != "disassembly" or language != "move-disassembly": return false
  let parts = path.split('/')
  if parts.len != 3 or parts[1] != "bytecode" or not parts[2].endsWith(Ext): return false
  if parts[0].len < 3 or not parts[0].startsWith("0x") or
     not parts[0][2 .. ^1].allCharsInSet(HexDigits): return false
  let name = parts[2][0 ..< parts[2].len - Ext.len]
  if name.len == 0 or not name.allCharsInSet(Letters + Digits + {'_', '$'}): return false
  let lines = content.split('\n', maxsplit = 2)
  const Head = "// Bytecode version v"
  if lines.len < 2 or not lines[0].startsWith(Head): return false
  let version = lines[0][Head.len .. ^1]
  if version.len == 0 or not version.allCharsInSet(Digits): return false
  let named = lines[1].split("::")
  named.len == 2 and named[0].startsWith("module 0x") and named[1] == name and
    shortAddress(named[0]["module ".len .. ^1]) == shortAddress(parts[0])
