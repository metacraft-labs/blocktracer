## The rules for what ties a trace to its transaction, and for a served
## transaction-facts object, shared by the deploy-time served-tree check
## (`blocktracer_served_trees`) and the publisher's in-process scan
## (`verify/publish_scan`) (SEC-962; Source-Resolution.md §4.4). Both judge through these
## procs, so the two cannot disagree about them:
##
## * EVERY TRACE IS TIED TO A CHAIN AND A TX (`traceManifestFindings`): a trace
##   directory's `manifest.json` parses as an object, states a non-empty `chain` and
##   `tx` that derive a key (`txKeyOf`), and names its container (`container.file`,
##   default `trace.ct`) as a plain name the directory holds.
## * EVERY FACTS OBJECT IS WHERE IT IS KEYED (`txFactsLayoutFindings`): a served
##   `d/<chain>/tx/<shard>/<name>.json` sits exactly at `shards.txFactsPath` of its tx.
## * NO PRIVATE PATH IN THE FACTS (`factsPrivatePathFindings`): every string of a
##   served facts object, keys included and at any depth, is matched against the
##   private-path patterns; a string under `native.replay.artifacts[i].sources` that
##   EQUALS a listed upstream path of an entry whose class `artifacts[i]` resolves, and
##   that the current decision does not withhold, is excused, unless the served
##   generation withholds the transaction.
## * NO PRIVATE PATH BESIDE A CONTAINER (`sideFilePrivatePathFindings`): every string of a
##   trace's manifest, position stream, call trace and instruction listing, keys included, is
##   matched against the patterns, whatever the chain; a listed upstream path is excused
##   only where a recording carries its source paths, and only when it would be excused in
##   the path table of the trace's own container. The file's bytes are matched as well as
##   what they parse to, and a file that is not plain JSON is refused.
## * EVERY SOURCE BUNDLE OF A WITHHELD CLASS CAN BE READ (`addSourceBundle`): each one kept
##   under the class's folder is JSON whose `sources` name at least one file, each with its
##   text, and at least one of them not empty; it holds no comment, no zero byte and no member
##   given twice. A class without any bundle is the ordinary
##   withheld class, for which no artifact was ever published: it is no finding.
##
## Each caller supplies how it reads the origin as the upload or publish leaves it.

import std/[json, os, parsejson, sets, streams, strutils, tables]
import ../contract/[identifier_encoding, shards]
import ./[container_scan, private_paths, upstream_paths]

type
  TxKey* = tuple[ok: bool, key, factsPath, why: string]
    ## Where the producers key one transaction id: its key form and facts path, or why
    ## it has none.

  FactsFinding* = tuple[chain, obj, what: string]
    ## One finding: the chain, the object (a tree-relative key) and what is wrong.

proc hiddenPart*(data: string): string

proc addSourceBundle*(refs: var ValueReferences, lines: var HashSet[string],
                      data: string): string =
  ## Adds the paths and source lines of one source bundle, given as its bytes, to `refs` and
  ## `lines`: the keys of its `sources`, and the lines of each `content` (`sourceLinesOf`).
  ## Returns why the object is not a bundle with sources, or "". What it does carry is added
  ## either way. The words never quote the object.
  ##
  ## This is the one reader of a withheld class's bundles, so it also collects their files whole
  ## (`refs.files`), which `shownWithoutStep` holds a shown file against. After an object that is
  ## refused here they stay `unread`, and no such file passes.
  let unreadBefore = refs.files.unread
  refs.files.unread = true        # until every question below is answered
  var b: JsonNode
  try: b = parseJson(data)
  except CatchableError: return "is not JSON"
  let srcs = (if b.kind == JObject: b{"sources"} else: nil)
  if srcs == nil or srcs.kind != JObject: return "states no `sources`"
  if srcs.len == 0: return "names no file in its `sources`"
  var textless = 0
  var someText = false
  for path, entry in srcs:
    if path.len > 0 and path notin refs.paths: refs.paths.add path
    let content = (if entry.kind == JObject: entry{"content"} else: nil)
    if content == nil or content.kind != JString:
      inc textless
      continue
    if content.getStr.strip.len > 0: someText = true
    refs.files.addFile(path, content.getStr)
    for l in sourceLinesOf(content.getStr): lines.incl l
  # Members are taken as they parse: the last of two with one name, and nothing of a comment
  # or behind a zero byte. A bundle that holds more than that does not say all it holds.
  let hidden = hiddenPart(data)
  if hidden.len > 0: return "holds " & hidden
  if textless > 0: return "carries no text for " & $textless & " file(s) of its `sources`"
  if not someText: return "carries no text in its `sources`"
  refs.files.unread = unreadBefore

const UnlistableBundles* = "this folder of a withheld class's source bundles cannot be listed"
  ## The finding about a folder that does not say which bundles it holds.

proc unusableBundle*(why: string): string =
  ## The finding about a withheld class's source bundle that `addSourceBundle` refuses.
  "this source bundle of a withheld class " & why

proc txKeyOf*(row: JsonNode, chain, tx: string): TxKey =
  ## Where the producers key transaction `tx` of `chain`, whose registry row is `row`
  ## (nil when no registry lists the chain), through `shards.txFactsPath`.
  if row == nil:
    return (false, "", "", "no client registry lists the chain, so its transaction encoding is unknown")
  try:
    let enc = parseChainIdentifierEncoding(row)
    let refusal = identifierKeyRefusal(enc, KindTransaction, tx)
    if refusal.len > 0: return (false, "", "", "the tx cannot be keyed: " & refusal)
    let path = txFactsPath(chain, tx, enc)
    (true, path.extractFilename.changeFileExt(""), path, "")
  except CatchableError as e:
    (false, "", "", e.msg)

proc isTxFactsKey*(rel: string): bool =
  ## Whether `rel` has the shape of a transaction-facts object, `d/<chain>/tx/<shard>/<name>.json`.
  let parts = rel.split('/')
  parts.len == 5 and parts[0] == "d" and parts[2] == "tx" and rel.endsWith(".json")

proc traceManifestFindings*(dir: string, held: proc (rel: string): bool,
                            readJson: proc (rel: string): JsonNode,
                            keyOf: proc (chain, tx: string): TxKey): seq[FactsFinding] =
  ## The trace directory `dir` (one holding a `manifest.json` or a `trace.ct`): its
  ## manifest, as `readJson` reads it, ties it to a chain and a tx and names a container
  ## `held` says it holds.
  let at = dir / "manifest.json"
  if not held(at):
    return @[("", at, "is missing, so the trace is tied to no chain and transaction")]
  let m = readJson(at)
  if m == nil or m.kind != JObject:
    return @[("", at, "does not parse as a JSON object, so the trace is tied to no chain and transaction")]
  var stated = true
  for k in ["chain", "tx"]:
    if m{k} == nil or m{k}.kind != JString or m{k}.getStr.len == 0:
      result.add (m{"chain"}.getStr, at, "states no " & k &
        ", so no served facts can be judged against the trace")
      stated = false
  let chain = m{"chain"}.getStr
  let c = m{"container"}
  if c == nil or c.kind != JObject:
    result.add (chain, at, "names no container object")
  else:
    let cf = c{"file"}
    let cfile = (if cf == nil: "trace.ct" elif cf.kind == JString: cf.getStr else: "")
    if cfile.len == 0 or '/' in cfile or '\\' in cfile or cfile == "." or cfile == "..":
      result.add (chain, at, "names a container outside its trace directory")
    elif not held(dir / cfile):
      result.add (chain, at, "names the container " & cfile &
        ", which the trace directory does not hold in either tree")
  if not stated: return
  let k = keyOf(chain, m{"tx"}.getStr)
  if not k.ok:
    result.add (chain, at, "its chain and tx cannot be keyed (" & k.why &
      "), so no served facts can be judged against the trace")

proc txFactsLayoutFindings*(rel: string, keyOf: proc (chain, tx: string): TxKey): seq[FactsFinding] =
  ## The facts object `rel` (`isTxFactsKey`) sits where its tx is keyed.
  let parts = rel.split('/')
  let chain = parts[1]
  let k = keyOf(chain, parts[4].changeFileExt(""))
  if not k.ok:
    result.add (chain, rel, "where it belongs cannot be derived: " & k.why)
  elif k.factsPath != rel:
    let want = k.factsPath.split('/')
    result.add (chain, rel,
      (if want.len == 5 and want[4] != parts[4]: "is not named by the tx's key form (" & want[4] & ")"
       else: "sits in shard " & parts[3] & ", and its tx derives shard " &
         (if want.len == 5: want[3] else: k.factsPath)))

proc factsPrivatePathFindings*(rel: string, f: JsonNode, patterns: PrivatePathPatterns,
                               allow: UpstreamAllowlist, txWithheldWhy: string,
                               decisionAllowsExcuse: proc (chain, cls: string): string,
                               excused: var int): seq[FactsFinding] =
  ## Every private-path-shaped string of the parsed facts object `f` at `rel` (see the
  ## module comment). `txWithheldWhy` is why the served generation withholds the
  ## transaction ("" when it does not); `decisionAllowsExcuse` why the current decision
  ## forbids excusing a path of a class ("" when it does not). `excused` counts the
  ## strings the allow-list excused. A finding names the pattern and the field, never
  ## the text.
  if f == nil or f.kind != JObject: return
  let chain = rel.split('/')[1]
  let arts = f{"native"}{"replay"}{"artifacts"}
  var found: seq[FactsFinding]
  var nExcused = 0
  proc excusing(i: int, text: string): bool =
    if txWithheldWhy.len > 0: return false
    if arts == nil or arts.kind != JArray or i < 0 or i >= arts.len: return false
    for e in allow.entries:
      if text in e.paths and resolvesTo(arts[i], e) and
         decisionAllowsExcuse(chain, e.contractClassId).len == 0:
        return true
    false
  proc visit(n: JsonNode, at: string, under: int) =
    proc judge(text, where: string) =
      let shape = privatePathShape(text, patterns)
      if shape.len == 0: return
      if under >= 0 and excusing(under, text):
        inc nExcused
        return
      found.add (chain, rel, where & " holds a private-path-shaped text (" & shape & ")")
    case n.kind
    of JString: judge(n.getStr, (if at.len > 0: at else: "(the document)"))
    of JObject:
      for k, v in n:
        let here = (if at.len > 0: at & "." & k else: k)
        judge(k, "the key " & here)
        var u = under
        if here.startsWith("native.replay.artifacts[") and here.endsWith("].sources"):
          let inner = here["native.replay.artifacts[".len ..< here.len - "].sources".len]
          if inner.len > 0 and inner.allCharsInSet(Digits): u = parseInt(inner)
        visit(v, here, u)
    of JArray:
      for i, v in n.getElems: visit(v, at & "[" & $i & "]", under)
    else: discard
  visit(f, "", -1)
  excused += nExcused
  found

type
  TraceFileKind* = enum
    ## THE KINDS OF FILE A TRACE DIRECTORY MAY SERVE, each with its rules. A new kind is a
    ## new member here and the rules that judge it; until then it is refused by name.
    tfUnknown       ## no kind below: refused by name (`unknownTraceFile`)
    tfContainer     ## `*.ct`: decoded in full (`container_scan`), and named by a manifest
    tfManifest      ## `traceManifestFindings`, and the patterns
    tfPositions     ## the patterns, and the rules of `served_trace_rules`
    tfCalltrace     ## as tfPositions
    tfInstructions  ## as tfPositions

const TraceJsonFiles* = ["manifest.json", "positions.json", "calltrace.json", "instructions.json"]
  ## The JSON objects of a trace directory, all matched against the private-path patterns.

proc traceFileKind*(rel: string): TraceFileKind =
  ## The kind of the key `rel` under `t/`: exact names, directly in a trace directory
  ## (`t/<a>/<b>/<id>/`). A container is judged wherever it lies.
  if rel.endsWith(".ct"): return tfContainer
  let parts = rel.split('/')
  if parts.len != 5: return tfUnknown
  case parts[4]
  of "manifest.json": tfManifest
  of "positions.json": tfPositions
  of "calltrace.json": tfCalltrace
  of "instructions.json": tfInstructions
  else: tfUnknown

const SideStreamFiles* = ["positions.json", "calltrace.json", "instructions.json"]
  ## The files beside a container that a trace may also lack.

const servedTreeOnly* = "present in the served tree only"
  ## Of a side file the origin holds in a trace the site also carries, without that file.

const traceFileLink* = "is a link, and a trace directory serves plain files only"

const unknownTraceFile* = "is of no kind that a trace directory may serve"

type SideFileRead* = proc (rel: string): tuple[present: bool, data: string] {.closure.}
  ## A file as the origin will serve it: `present` when it is served at all, and its bytes.

proc hiddenPart*(data: string): string =
  ## What the JSON text `data`, which parses, holds beside plain JSON values: `""`, a
  ## comment, a zero byte or a member given twice. Members are compared as they parse, so an
  ## escaped spelling of a name is the same name.
  var inString = false
  var i = 0
  while i < data.len:
    if inString:
      if data[i] == '\\': inc i
      elif data[i] == '"': inString = false
    elif data[i] == '"': inString = true
    elif data[i] == '/': return "a comment"
    elif data[i] == '\0': return "a zero byte"
    inc i
  var p: JsonParser
  p.open(newStringStream(data), "")
  defer: p.close()
  # Per object or list we are in: whether it is an object that expects a member's name, and
  # the names it has given so far.
  var nest: seq[tuple[isObject, wantsName: bool, names: HashSet[string]]]
  template valueDone() =
    if nest.len > 0 and nest[^1].isObject: nest[^1].wantsName = true
  while true:
    p.next()
    case p.kind
    of jsonError, jsonEof: return ""
    of jsonObjectStart: nest.add (true, true, initHashSet[string]())
    of jsonArrayStart: nest.add (false, false, initHashSet[string]())
    of jsonObjectEnd, jsonArrayEnd:
      discard nest.pop()
      valueDone()
    else:
      if nest.len > 0 and nest[^1].isObject and nest[^1].wantsName:
        if nest[^1].names.containsOrIncl(p.str): return "a member given twice"
        nest[^1].wantsName = false
      else: valueDone()

proc storedTexts(data: string, excused: CountTable[string]): string =
  ## The bytes of the JSON text `data` that can hold a text: every string as it is written,
  ## less one copy per count of each text in `excused`, and, where anything but the signs and
  ## numbers of JSON stands outside a string, all that follows.
  var left = excused
  var i = 0
  while i < data.len:
    case data[i]
    of '"':
      let start = i + 1
      inc i
      while i < data.len and data[i] != '"':
        if data[i] == '\\': inc i
        inc i
      let text = data[start ..< min(i, data.len)]
      if left.getOrDefault(text) > 0: left.inc(text, -1)
      else:
        result.add '"'
        result.add text
      inc i
    of ' ', '\t', '\r', '\n', '{', '}', '[', ']', ':', ',', '+', '-', '.', '0'..'9', 'a'..'z', 'E':
      inc i
    else:
      result.add '"'
      result.add data[i .. ^1]
      return

proc sideFilePrivatePathFindings*(chain, dir: string, read: SideFileRead,
                                  patterns: PrivatePathPatterns, allow: UpstreamAllowlist,
                                  excuseWhyNot: proc (groups: seq[seq[string]]): string,
                                  excused: var int): seq[FactsFinding] =
  ## Every private-path-shaped string of the JSON files of trace directory `dir` (see the
  ## module comment). `excuseWhyNot` says why the container's own rule would not excuse
  ## listed paths there, given per path the entries that list it ("" when it would). A
  ## finding names the file, the pattern and the count, never the text or a member's name.
  ## A file that does not parse is a finding: nothing it holds can be judged. So is one that
  ## is not plain JSON (`hiddenPart`).
  ## Then the stored bytes are matched, as a container's are, less the listed paths found
  ## where they may stand. A file whose parsed texts gave a finding is not named again.
  for f in TraceJsonFiles:
    let rel = dir & "/" & f
    let s = read(rel)
    if not s.present: continue
    let node = (try: parseJson(s.data) except CatchableError: nil)
    if node == nil:
      result.add (chain, rel, "does not parse as JSON, so what it holds cannot be judged")
      continue
    let hidden = hiddenPart(s.data)
    if hidden.len > 0:
      result.add (chain, rel, "holds " & hidden & ", which a plain JSON file does not")
    var plain = 0
    var firstShape = ""
    var listed = initCountTable[string]()
    var groups: seq[seq[string]]
    var listedShape = ""
    proc text(t: string, sourcePath: bool) =
      let shape = privatePathShape(t, patterns)
      if shape.len == 0: return
      let es = (if sourcePath: allow.allowEntriesFor(t) else: @[])
      if es.len > 0:
        listed.inc t
        if listedShape.len == 0: listedShape = shape
        groups.add es
      else:
        inc plain
        if firstShape.len == 0: firstShape = shape
    proc walk(n: JsonNode) =
      case n.kind
      of JString: text(n.getStr, false)
      of JArray:
        for x in n: walk(x)
      of JObject:
        for k, x in n:
          text(k, false)
          walk(x)
      else: discard
    # WHERE A RECORDING CARRIES ITS SOURCE PATHS: a stream's `paths` and a frame's `path`.
    if node.kind == JObject:
      for k, x in node:
        text(k, false)
        if f == "positions.json" and k == "paths" and x.kind == JArray:
          for p in x:
            if p.kind == JString: text(p.getStr, true) else: walk(p)
        elif f == "calltrace.json" and k == "frame" and x.kind == JArray:
          for fr in x:
            if fr.kind != JObject:
              walk(fr)
              continue
            for fk, fv in fr:
              text(fk, false)
              if fk == "path" and fv.kind == JString: text(fv.getStr, true) else: walk(fv)
        else: walk(x)
    else: walk(node)
    if plain > 0:
      result.add (chain, rel, $plain & " private-path-shaped text(s) (first: " & firstShape & ")")
    if plain == 0:
      let stored = privatePathShape(storedTexts(s.data, listed), patterns)
      if stored.len > 0:
        result.add (chain, rel, "its stored bytes hold a private-path-shaped text (" & stored & ")")
    if groups.len > 0:
      let why = excuseWhyNot(groups)
      if why.len == 0: excused += groups.len
      else:
        result.add (chain, rel, $groups.len & " allow-listed upstream path(s) (first: " &
          listedShape & ") are not excused here: " & why)
