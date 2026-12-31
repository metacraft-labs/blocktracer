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
##   the path table of the trace's own container.
##
## Each caller supplies how it reads the origin as the upload or publish leaves it.

import std/[json, os, sets, strutils]
import ../contract/[identifier_encoding, shards]
import ./[container_scan, private_paths, upstream_paths]

type
  TxKey* = tuple[ok: bool, key, factsPath, why: string]
    ## Where the producers key one transaction id: its key form and facts path, or why
    ## it has none.

  FactsFinding* = tuple[chain, obj, what: string]
    ## One finding: the chain, the object (a tree-relative key) and what is wrong.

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

const unknownTraceFile* = "is of no kind that a trace directory may serve"

proc sideFilePrivatePathFindings*(chain, dir: string,
                                  read: proc (rel: string): tuple[present: bool, node: JsonNode],
                                  patterns: PrivatePathPatterns, allow: UpstreamAllowlist,
                                  excuseWhyNot: proc (groups: seq[seq[string]]): string,
                                  excused: var int): seq[FactsFinding] =
  ## Every private-path-shaped string of the JSON files of trace directory `dir` (see the
  ## module comment). `excuseWhyNot` says why the container's own rule would not excuse
  ## listed paths there, given per path the entries that list it ("" when it would). A
  ## finding names the file, the pattern and the count, never the text or a member's name.
  ## A file that does not parse is a finding: nothing it holds can be judged.
  for f in TraceJsonFiles:
    let rel = dir & "/" & f
    let s = read(rel)
    if not s.present: continue
    if s.node == nil:
      result.add (chain, rel, "does not parse as JSON, so what it holds cannot be judged")
      continue
    var plain = 0
    var firstShape = ""
    var groups: seq[seq[string]]
    var listedShape = ""
    proc text(t: string, sourcePath: bool) =
      let shape = privatePathShape(t, patterns)
      if shape.len == 0: return
      let es = (if sourcePath: allow.allowEntriesFor(t) else: @[])
      if es.len > 0:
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
    if s.node.kind == JObject:
      for k, x in s.node:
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
    else: walk(s.node)
    if plain > 0:
      result.add (chain, rel, $plain & " private-path-shaped text(s) (first: " & firstShape & ")")
    if groups.len > 0:
      let why = excuseWhyNot(groups)
      if why.len == 0: excused += groups.len
      else:
        result.add (chain, rel, $groups.len & " allow-listed upstream path(s) (first: " &
          listedShape & ") are not excused here: " & why)
