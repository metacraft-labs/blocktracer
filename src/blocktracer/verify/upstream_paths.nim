## THE UPSTREAM PATHS A SERVED TREE MAY CARRY, READ FROM THEIR ONE DATA FILE (SEC-962).
##
## A published release of a third-party contract artifact carries the absolute
## paths of the machine that built it in its own debug information (its
## `file_map`), and a trace that resolves source through that artifact interns
## those paths in its path table. They name the release builder's layout, not a
## host of ours, and they are public in the release itself. The private-path
## patterns (`private_paths.nim`) match them all the same, so the served-trees
## check excuses them, and only them, under the conditions this module and
## `tools/chain/private-path-allowlist.json` state.
##
## `tools/chain/private-path-allowlist.json` (format
## `blocktracer/private-path-allowlist@2`) is the one definition of what may be
## excused; nothing here adds to it. Each entry lists the EXACT absolute
## `file_map` paths of one artifact, cites the release they were read from
## (package, version, https tarball, sha512 integrity) and the artifact inside it,
## and names the class the chain publishes for it (`contractClassId`) with the
## resolution string the ingest writes for it (`origin`). A text is excused only
## when it EQUALS a listed path byte for byte: no prefix, no pattern, no case
## folding, no normalisation.
##
## The file is refused, by name, when it cannot be read, does not parse, states
## another format (the prefix format `@1` among them), lists no entries, or carries
## an entry without a name, with a repeated name, with `prefixes`, without paths,
## with a path that is not the one spelling of a file (`unlistablePath`), with a
## repeated path, without its release citation, without its artifact, or without
## its class. The check never runs on a list it could not read whole.
##
## Where an entry applies is decided by the caller over the served facts
## (`replayExcuseWhyNot`, below) and the current class decision: this module
## decides only whether a text is a listed path and whether the facts' fields hold.

import std/[json, sets, strutils, tables]
import ../contract/sha256

const PrivatePathAllowlistFormat* = "blocktracer/private-path-allowlist@2"

type
  UpstreamEntry* = object
    ## One entry: the exact paths of one artifact, and the class they belong to.
    name*: string
    paths*: HashSet[string]
    contractClassId*: string  ## `0x` and 64 lower-case hex digits
    origin*: string           ## the resolution string the ingest writes for it

  UpstreamAllowlist* = object
    ## The loaded file: its entries in file order, and the sha256 of its bytes (a
    ## verdict reached under one list is never reused under another).
    entries*: seq[UpstreamEntry]
    digest*: string

proc unlistablePath*(p: string): string =
  ## Why `p` cannot be an allow-listed path, or `""`. A listed path is compared
  ## byte for byte, so it must be the one spelling of a file: absolute, no `.` or
  ## `..` segment, no empty segment, no trailing `/`, no backslash, no
  ## percent-escape, no control character. A spelling that could be read as another
  ## path is refused rather than normalised, so the list never names a file other
  ## than the one it shows.
  if p.len == 0: return "is not a non-empty string"
  if not p.startsWith("/"): return "is not absolute"
  if p.endsWith("/"): return "ends in / (a directory, not a file)"
  if "//" in p: return "holds an empty segment (//)"
  if '\\' in p: return "holds a backslash"
  if '%' in p: return "holds a percent sign (an escape could spell another path)"
  for c in p:
    if c < ' ' or c == '\x7f': return "holds a control character"
  for s in p.split('/'):
    if s == "." or s == "..": return "holds a . or .. segment"
  ""

proc isSha512Integrity(s: string): bool =
  ## `sha512-` and the 88-character base64 of a 64-byte digest (86 characters and
  ## `==`), the form the npm registry publishes.
  const B64 = {'A'..'Z', 'a'..'z', '0'..'9', '+', '/'}
  if not s.startsWith("sha512-") or s.len != 7 + 88 or not s.endsWith("=="): return false
  for c in s[7 ..< 7 + 86]:
    if c notin B64: return false
  true

proc isClassId(s: string): bool =
  s.len == 66 and s.startsWith("0x") and s[2 .. ^1].allCharsInSet({'0'..'9', 'a'..'f'})

proc nonEmpty(n: JsonNode): bool =
  n != nil and n.kind == JString and n.getStr.strip.len > 0

proc parseUpstreamAllowlist*(bytes, at: string): tuple[allow: UpstreamAllowlist,
                                                       why: string] =
  ## The entries of a file's `bytes` (`at` names it in a refusal), or why the file
  ## is refused.
  var doc: JsonNode
  try: doc = parseJson(bytes)
  except CatchableError as e:
    return (UpstreamAllowlist(), at & " does not parse as JSON (" & e.msg & ")")
  if doc.kind != JObject: return (UpstreamAllowlist(), at & " is not a JSON object")
  if doc{"format"}.getStr != PrivatePathAllowlistFormat:
    return (UpstreamAllowlist(), at & " states format " & $(doc{"format"}) & ", not " &
      PrivatePathAllowlistFormat)
  let list = doc{"entries"}
  if list == nil or list.kind != JArray or list.len == 0:
    return (UpstreamAllowlist(), at & " lists no entries")
  var res = UpstreamAllowlist(digest: sha256Hex(bytes))
  var names = initHashSet[string]()
  for i, e in list.getElems:
    let where = at & " entries[" & $i & "]"
    if e.kind != JObject: return (UpstreamAllowlist(), where & " is not an object")
    if not nonEmpty(e{"name"}): return (UpstreamAllowlist(), where & " has no name")
    let name = e["name"].getStr
    if names.containsOrIncl(name):
      return (UpstreamAllowlist(), where & " repeats the name " & name)
    let w = where & " (" & name & ")"
    if e.hasKey("prefixes"):
      return (UpstreamAllowlist(), w & " lists prefixes: format @2 excuses exact paths only (`paths`)")
    let ps = e{"paths"}
    if ps == nil or ps.kind != JArray or ps.len == 0:
      return (UpstreamAllowlist(), w & " lists no paths")
    var entry = UpstreamEntry(name: name, paths: initHashSet[string]())
    for p in ps:
      let bad = (if p.kind != JString: "is not a non-empty string" else: unlistablePath(p.getStr))
      if bad.len > 0:
        return (UpstreamAllowlist(), w & " has the path " & $p & ", which " & bad)
      if entry.paths.containsOrIncl(p.getStr):
        return (UpstreamAllowlist(), w & " repeats the path " & $p)
    let r = e{"release"}
    if r == nil or r.kind != JObject or not nonEmpty(r{"package"}) or not nonEmpty(r{"version"}) or
       r{"tarball"} == nil or r{"tarball"}.kind != JString or
       not r{"tarball"}.getStr.startsWith("https://") or
       r{"integrity"} == nil or r{"integrity"}.kind != JString or
       not isSha512Integrity(r{"integrity"}.getStr):
      return (UpstreamAllowlist(), w & " does not cite its release by package, version, " &
        "https tarball and sha512 integrity")
    if not nonEmpty(e{"artifact"}): return (UpstreamAllowlist(), w & " names no artifact")
    let c = e{"class"}
    if c == nil or c.kind != JObject or c{"contractClassId"} == nil or
       c{"contractClassId"}.kind != JString or not isClassId(c{"contractClassId"}.getStr) or
       not nonEmpty(c{"origin"}):
      return (UpstreamAllowlist(), w & " names no class by contractClassId (0x and 64 " &
        "lower-case hex digits) and origin")
    entry.contractClassId = c["contractClassId"].getStr
    entry.origin = c["origin"].getStr
    res.entries.add entry
  (res, "")

proc loadUpstreamAllowlist*(path: string): tuple[allow: UpstreamAllowlist, why: string] =
  ## `parseUpstreamAllowlist` over the file at `path`, read now.
  var bytes = ""
  try: bytes = readFile(path)
  except CatchableError as e:
    return (UpstreamAllowlist(), path & " cannot be read (" & e.msg & ")")
  parseUpstreamAllowlist(bytes, path)

proc allowEntriesFor*(a: UpstreamAllowlist, text: string): seq[string] =
  ## The names of EVERY entry that lists `text` exactly, byte for byte, in the file's
  ## order; empty when none. Two artifacts of one release share build paths (a library
  ## both were compiled against), so one text can be listed by several entries, and
  ## any one of them may excuse it in a given container (`chooseExcusing`).
  for e in a.entries:
    if text in e.paths: result.add e.name

proc allowEntryFor*(a: UpstreamAllowlist, text: string): string =
  ## The name of the first entry that lists `text` exactly, byte for byte; `""` when
  ## none. Whether `text` is listed at all; which entry may excuse it is decided per
  ## container (`allowEntriesFor`, `chooseExcusing`).
  let all = a.allowEntriesFor(text)
  if all.len > 0: all[0] else: ""

proc entryNamed*(a: UpstreamAllowlist, name: string): tuple[found: bool, entry: UpstreamEntry] =
  for e in a.entries:
    if e.name == name: return (true, e)
  (false, UpstreamEntry())

proc resolvesTo*(artifact: JsonNode, e: UpstreamEntry): bool =
  ## Whether one `native.replay.artifacts[]` entry resolves the entry's class to its
  ## release: its `contractClassId` EQUALS the entry's (no case folding), `resolved`
  ## is `true` and its `origin` EQUALS the entry's.
  artifact != nil and artifact.kind == JObject and
    artifact{"contractClassId"} != nil and artifact{"contractClassId"}.kind == JString and
    artifact{"contractClassId"}.getStr == e.contractClassId and
    artifact{"resolved"} != nil and artifact{"resolved"}.kind == JBool and
    artifact{"resolved"}.getBool and
    artifact{"origin"} != nil and artifact{"origin"}.kind == JString and
    artifact{"origin"}.getStr == e.origin

proc chooseExcusing*(a: UpstreamAllowlist, replay: JsonNode,
                     groups: openArray[seq[string]]): tuple[es: seq[UpstreamEntry], why: string] =
  ## The entries that may excuse a finding here, or why none can. `groups` holds, per
  ## excusable text of the finding (a path-table entry, or one excused range of the
  ## path table's stored bytes), the names of every entry that lists it
  ## (`allowEntriesFor`). An entry is CHOSEN when the served facts `replay`
  ## (`native.replay`) carry an artifact that resolves its class to its origin
  ## (`resolvesTo`); every text needs at least one chosen entry that lists it. The
  ## caller then holds every other condition against ALL chosen entries together
  ## (`replayExcuseWhyNot`, the withheld transaction, the current decision), exactly
  ## as for a single entry, so a second entry can only excuse what its own class's
  ## artifact lists, in a transaction whose facts name that class.
  let arts = (if replay != nil and replay.kind == JObject: replay{"artifacts"} else: nil)
  var chosen: seq[string]
  for g in groups:
    var listedHere = false
    for n in g:
      let (found, e) = a.entryNamed(n)
      if not found: return (@[], "the allow-list has no entry " & n)
      var resolved = false
      if arts != nil and arts.kind == JArray:
        for art in arts.getElems:
          if resolvesTo(art, e):
            resolved = true
            break
      if resolved:
        listedHere = true
        if n notin chosen: chosen.add n
    if not listedHere:
      return (@[], "no allow-list entry that lists it (" & g.join(", ") &
        ") has its class resolved (resolved: true) to the entry's origin in the served facts")
  for e in a.entries:
    if e.name in chosen: result.es.add e

proc replayExcuseWhyNot*(replay: JsonNode, factsRel: string,
                         es: openArray[UpstreamEntry]): string =
  ## Why the served facts `replay` (`native.replay` of `factsRel`) cannot carry an
  ## upstream excuse for the entries `es`, or `""`. FAIL-CLOSED: every field read
  ## here must be present and equal to what the entries state.
  ##
  ## * `native.replay.artifacts[]` is a non-empty array of objects, each naming an
  ##   `address`; no two name one address, and no two name one `contractClassId`
  ##   (a duplicate makes "the" class of an address ambiguous);
  ## * for each entry: an artifact whose `contractClassId` equals the entry's, and
  ##   every such artifact resolves it (`resolvesTo`);
  ## * `native.replay.contractRungs[]` is an array of objects naming an `address`,
  ##   no two naming one address; EVERY rung whose address is not an artifact of an
  ##   entry's class states `positioned: 0`, whether or not its contract is in
  ##   `artifacts[]` (a contract that ran with positioned steps and is missing from
  ##   `artifacts[]` is not excused by its absence); and every other artifact has
  ##   such a rung. So no contract but the pinned one contributed a source position,
  ##   and no path-table entry can be another contract's.
  if replay == nil or replay.kind != JObject:
    return factsRel & " carries no native.replay"
  let arts = replay{"artifacts"}
  if arts == nil or arts.kind != JArray or arts.len == 0:
    return factsRel & " carries no native.replay.artifacts[]"
  var byAddr = initTable[string, int]()
  var byClass = initTable[string, int]()
  for i, a in arts.getElems:
    if a.kind != JObject or a{"address"} == nil or a{"address"}.kind != JString or
       a{"address"}.getStr.len == 0:
      return factsRel & " native.replay.artifacts[" & $i & "] names no address"
    let ak = a["address"].getStr.toLowerAscii
    if ak in byAddr:
      return factsRel & " native.replay.artifacts[" & $byAddr[ak] & "] and [" & $i &
        "] name one address"
    byAddr[ak] = i
    if a{"contractClassId"} != nil and a{"contractClassId"}.kind == JString and
       a{"contractClassId"}.getStr.len > 0:
      let ck = a["contractClassId"].getStr.toLowerAscii
      if ck in byClass:
        return factsRel & " native.replay.artifacts[" & $byClass[ck] & "] and [" & $i &
          "] name one contractClassId"
      byClass[ck] = i
  var pinnedAt = initHashSet[int]()
  for e in es:
    var mine: seq[int]
    for i, a in arts.getElems:
      if a{"contractClassId"} != nil and a{"contractClassId"}.kind == JString and
         a{"contractClassId"}.getStr == e.contractClassId:
        mine.add i
    if mine.len == 0:
      return factsRel & " names no native.replay.artifacts[].contractClassId equal to the entry's class"
    for i in mine:
      if not resolvesTo(arts[i], e):
        return factsRel & " does not resolve that class (resolved: true) to the entry's origin"
      pinnedAt.incl i
  let rungs = replay{"contractRungs"}
  if rungs == nil or rungs.kind != JArray:
    return factsRel & " carries no native.replay.contractRungs[]"
  var rungAt = initTable[string, int]()
  for j, r in rungs.getElems:
    if r.kind != JObject or r{"address"} == nil or r{"address"}.kind != JString or
       r{"address"}.getStr.len == 0:
      return factsRel & " native.replay.contractRungs[" & $j & "] names no address"
    let rk = r["address"].getStr.toLowerAscii
    if rk in rungAt:
      return factsRel & " native.replay.contractRungs[" & $rungAt[rk] & "] and [" & $j &
        "] name one address"
    rungAt[rk] = j
    let i = byAddr.getOrDefault(rk, -1)
    if i >= 0 and i in pinnedAt: continue
    let pos = r{"positioned"}
    if pos == nil or pos.kind != JInt or pos.getInt != 0:
      return factsRel & " native.replay.contractRungs[" & $j & "] does not state positioned: 0 " &
        "for a contract that is not " &
        (if i < 0: "in native.replay.artifacts[]" else: "of the pinned class")
  for i, a in arts.getElems:
    if i in pinnedAt: continue
    if a["address"].getStr.toLowerAscii notin rungAt:
      return factsRel & " carries another class (native.replay.artifacts[" & $i &
        "]) with no native.replay.contractRungs[] entry stating positioned: 0"
  ""
