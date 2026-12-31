## The rules for what a trace directory may serve BESIDE its container, for a
## transaction whose source is withheld (SEC-962; Source-Resolution.md §4.4,
## "Blocktracer's current list decides" and "The executed class").
##
## Two rules withhold a transaction's source, and each says what the objects of its
## trace directories (`t/**`) may still show:
##
## * THE SERVED GENERATION WITHHOLDS IT (`source_display.servedSourceWithheld`: the
##   txstate's `sourceWithheld` in the generation the chain will serve; where the
##   source-display rule judges the chain, a txstate that states nothing withholds too).
##   Its manifest recommends no source bundle and claims no `execution.sourceLevel`, no
##   `positions.json` is served beside its container, no frame of its
##   `calltrace.json` carries a name, path, line or arguments from debug information
##   (`source_display.frameFromDebug`), and its `instructions.json` places nothing in
##   source; a call trace or listing that does not parse fails. `txWithheldTraceFindings`,
##   `txWithheldListingFindings`.
## * THE CURRENT DECISION WITHHOLDS SOME OF ITS CLASSES, and not the transaction: no call
##   frame and no positioned step of such a class, or of a class that nothing states,
##   carries debug information, no path is named that a shown class does not use, and the
##   listing places nothing in source. `classWithheldTraceFindings`. Where the facts
##   withhold the transaction too, their rule (below) is the stricter one and judges alone.
## * ITS SERVED FACTS WITHHOLD IT (`native.replay.sourceWithheld`, or any
##   `native.replay.artifacts[].bindingRefusal`). The facts claim no source level and
##   name no source path; its manifests name no source bundle and claim no
##   `execution.sourceLevel`; a `positions.json` positions nothing; its call trace and
##   instruction listing place nothing in source and name no frame the recorder does
##   not write; a refused class's pointer names no bundle; and none of those objects,
##   nor a bundle they name, carries `debug_symbols` or `file_map`.
##   `executedClassFactsFindings`, `executedClassTraceFindings`,
##   `executedClassPointerFindings`.
##
## The deploy-time served-tree check (`blocktracer_served_trees`) and the publisher's
## in-process scan (`verify/publish_scan`) both judge through these procs, so the two
## cannot disagree about a withheld transaction's manifest, positions, call trace,
## listing, bundles or pointers. What the containers themselves carry is
## `verify/container_scan`'s, and stays with each caller.
##
## JSON only: this module does not import the container decoder.

import std/[json, sets, strutils, tables]
import ../chain/source_display

type
  RuleFinding* = tuple[obj, what: string]
    ## One finding: the object it is about (a tree-relative key) and what is wrong.

  ServedObjectRead* = proc (rel: string): tuple[present: bool, node: JsonNode] {.closure.}
    ## An object as the origin will serve it: `present` when it is served at all, and
    ## `node` its parsed JSON (nil when it does not parse).

const DebugKeys* = ["debug_symbols", "file_map"]
  ## Members that carry a compiler's debug information wherever they appear.
const SourceKeys* = ["path", "paths", "line", "lines", "column", "file", "files", "source",
  "sources", "sourceView", "sourceViews", "srcview", "srcviews", "sourceText"]
  ## Members that place an item in source.

proc isSet*(n: JsonNode): bool =
  ## A member is set unless it is absent, `null` or `false`.
  n != nil and n.kind != JNull and not (n.kind == JBool and not n.getBool)

proc deepKey*(n: JsonNode, keys: openArray[string], at = ""): string =
  ## The first key path at which `n` carries one of `keys`, at any depth, or `""`.
  if n == nil: return ""
  case n.kind
  of JObject:
    for k, v in n:
      let here = (if at.len > 0: at & "." & k else: k)
      if k in keys: return here
      let below = deepKey(v, keys, here)
      if below.len > 0: return below
  of JArray:
    for i, v in n.getElems:
      let below = deepKey(v, keys, at & "[" & $i & "]")
      if below.len > 0: return below
  else: discard
  ""

proc deepKeysSet*(n: JsonNode, keys: openArray[string], at: string, acc: var seq[string]) =
  ## Every key path at which `n` carries one of `keys` with a value other than `null`.
  if n == nil: return
  case n.kind
  of JObject:
    for k, v in n:
      let here = (if at.len > 0: at & "." & k else: k)
      if k in keys and v.kind != JNull: acc.add here
      deepKeysSet(v, keys, here, acc)
  of JArray:
    for i, v in n.getElems: deepKeysSet(v, keys, at & "[" & $i & "]", acc)
  else: discard

# ── The served generation withholds the transaction ──────────────────────────────

proc txWithheldReason*(tx, reason: string): string =
  ## The sentence every finding of `txWithheldTraceFindings` starts with.
  "transaction " & tx & " is withheld by the generation the chain will serve (" &
    reason & ")"

proc listingInSource(j: JsonNode, own: string): tuple[path: bool, keys: seq[string]] =
  ## What an instruction listing places in source: whether its `path` is another one than
  ## `own`, the recorder's own path for the transaction ("" when it writes none), and the
  ## key path of every other source-placing member it sets.
  var keys: seq[string]
  deepKeysSet(j, SourceKeys, "", keys)
  for k in keys:
    if k == "path":
      let p = j{"path"}
      result.path = p == nil or p.kind != JString or own.len == 0 or p.getStr.toLowerAscii != own
    else: result.keys.add k

proc txWithheldTraceFindings*(dir: string, manifest: JsonNode, read: ServedObjectRead,
                              why: string): seq[RuleFinding] =
  ## The objects of trace directory `dir` (its manifest `manifest`) of a transaction the
  ## served generation withholds (`why`, from `txWithheldReason`): no recommended bundle,
  ## no source-level claim, no position stream and no call frame from debug information.
  let sb = (if manifest != nil and manifest.kind == JObject: manifest{"sourceBundles"} else: nil)
  if sb != nil and sb.kind == JObject and sb.len > 0:
    result.add (dir & "/manifest.json", why & " and this manifest recommends " & $sb.len &
      " source bundle(s)")
  if manifest != nil and manifest.kind == JObject and manifest{"execution"}{"sourceLevel"}.getBool:
    result.add (dir & "/manifest.json", why & " and this manifest claims sourceLevel")
  if read(dir & "/positions.json").present:
    result.add (dir & "/positions.json", why & " and a position stream is published beside its container")
  let cf = read(dir & "/calltrace.json").node
  let frames = (if cf != nil and cf.kind == JObject: cf{"frame"} else: nil)
  if frames != nil and frames.kind == JArray:
    var fromDebug = 0
    for f in frames:
      if f.kind == JObject and frameFromDebug(f{"name"}, f{"path"}, f{"line"}, f{"args"}):
        inc fromDebug
    if fromDebug > 0:
      result.add (dir & "/calltrace.json", why & " and " & $fromDebug &
        " call frame(s) carry debug information")

proc listingFindings(acc: var seq[RuleFinding], dir, own: string, read: ServedObjectRead,
                     why: string) =
  ## The instruction listing of `dir`, where nothing of the transaction, or of one of its
  ## classes, may be shown in source.
  let at = dir & "/instructions.json"
  let ins = read(at)
  if not ins.present: return
  if ins.node == nil or ins.node.kind != JObject:
    acc.add (at, why & " and this file does not parse as a JSON object, so what it shows " &
      "cannot be read")
    return
  let placed = listingInSource(ins.node, own)
  if placed.path:
    acc.add (at, why & " and this listing names a path other than the transaction's own " &
      "instruction path")
  if placed.keys.len > 0:
    acc.add (at, why & " and this listing places " & $placed.keys.len & " item(s) in source")

proc frameExtras(f: JsonNode): bool =
  ## Whether a call frame carries what `frameFromDebug` does not look at: it is no object,
  ## or sets a source-placing member other than its own `path` and `line`.
  if f.kind != JObject: return true
  var keys: seq[string]
  deepKeysSet(f, SourceKeys, "", keys)
  for k in keys:
    if k notin ["path", "line"]: return true

proc besideFrames(cf: JsonNode): int =
  ## How many source-placing members a call trace sets outside its frames.
  for k, v in cf:
    if k == "frame": continue
    var keys: seq[string]
    deepKeysSet(%*{k: v}, SourceKeys, "", keys)
    result += keys.len

proc txWithheldListingFindings*(dir, own: string, read: ServedObjectRead,
                                why: string): seq[RuleFinding] =
  ## The further rules for the same transaction (`why`): a call
  ## trace or instruction listing that does not parse as an object, a listing that places
  ## anything in source, and a call trace that does so by another member than a frame's
  ## `path` or `line`. The listing's own `path` is `own`, the recorder's own path for the
  ## transaction ("" for a recorder this check does not know: every path fails).
  result.listingFindings(dir, own, read, why)
  let at = dir & "/calltrace.json"
  let cf = read(at)
  if not cf.present: return
  if cf.node == nil or cf.node.kind != JObject:
    result.add (at, why & " and this file does not parse as a JSON object, so what it shows " &
      "cannot be read")
    return
  var extra = besideFrames(cf.node)
  let frames = cf.node{"frame"}
  if frames != nil and frames.kind == JArray:
    for f in frames:
      if frameExtras(f): inc extra
  if extra > 0:
    result.add (at, why & " and " & $extra & " part(s) of this call trace name source in " &
      "another member than a frame's path or line")

# ── The current decision withholds some of its classes ───────────────────────────

proc classWithheldTraceFindings*(dir, own: string, read: ServedObjectRead,
                                 classOfAddress: Table[string, string],
                                 shown, withheld: HashSet[string]): seq[RuleFinding] =
  ## The side files of trace directory `dir`, of a transaction that ran the classes `shown`
  ## and `withheld` (the current decision for each) at the addresses `classOfAddress`, and
  ## whose recorder's own path is `own`. Unless every class is shown, a frame or a step that
  ## ran in another class than a shown one, or in a class that no recorded address states,
  ## carries nothing from debug information; the position stream names no path that no step
  ## of a shown class uses; and the listing places nothing in source. A transaction for which
  ## no class is stated shows nothing.
  if withheld.len == 0 and shown.len > 0: return
  let why = "a class of this transaction is not shown in source by the current decision"
  result.listingFindings(dir, own, read, why)
  let cfAt = dir & "/calltrace.json"
  let cf = read(cfAt)
  var spans: seq[FrameSpan]
  if cf.present:
    if cf.node == nil or cf.node.kind != JObject:
      result.add (cfAt, why & " and this file does not parse as a JSON object, so what it " &
        "shows cannot be read")
    else:
      var unbound = besideFrames(cf.node)
      let frames = cf.node{"frame"}
      if frames != nil and frames.kind == JArray:
        for f in frames:
          if f.kind != JObject:
            inc unbound
            continue
          let e = f{"endStep"}
          spans.add FrameSpan(step: f{"step"}.getInt(0),
            endStep: (if e != nil and e.kind == JInt: e.getInt else: -1),
            depth: f{"depth"}.getInt(0), address: f{"contractAddress"}.getStr)
          if (frameFromDebug(f{"name"}, f{"path"}, f{"line"}, f{"args"}) or frameExtras(f)) and
             classOfAddress.getOrDefault(f{"contractAddress"}.getStr.toLowerAscii) notin shown:
            inc unbound
      if unbound > 0:
        result.add (cfAt, $unbound & " call frame(s) or member(s) carry debug information " &
          "of a class that the current decision shows at the bytecode level")
  let posAt = dir & "/positions.json"
  let pos = read(posAt)
  if not pos.present: return
  if pos.node == nil or pos.node.kind != JObject:
    result.add (posAt, why & " and this file does not parse as a JSON object, so what it " &
      "positions cannot be read")
    return
  # A step is positioned when ANY of the three columns states something for it.
  var columns: array[3, seq[JsonNode]]
  for c, name in ["pathId", "line", "column"]:
    let n = pos.node{name}
    if n == nil or n.kind == JNull: continue
    if n.kind != JArray:
      result.add (posAt, why & " and this stream's " & name & " is not a list, so what it " &
        "positions cannot be read")
      return
    columns[c] = n.getElems
  let steps = max(columns[0].len, max(columns[1].len, columns[2].len))
  let stepClass = stepClasses(spans, steps, classOfAddress)
  var unbound = 0
  var used = initHashSet[int]()
  for i in 0 ..< steps:
    let isShown = stepClass[i] in shown
    for col in columns:
      if i < col.len and col[i].kind != JNull and not isShown:
        inc unbound
        break
    if isShown and i < columns[0].len and columns[0][i].kind == JInt: used.incl columns[0][i].getInt
  if unbound > 0:
    result.add (posAt, $unbound & " step(s) of a class that the current decision shows at " &
      "the bytecode level are positioned in source")
  var unused = 0
  let paths = pos.node{"paths"}
  if paths != nil and paths.kind notin {JNull, JArray}: unused = 1
  elif paths != nil and paths.kind == JArray:
    for i in 0 ..< paths.len:
      if i notin used: inc unused
  if unused > 0:
    result.add (posAt, why & " and this stream names " & $unused & " path(s) that no step of " &
      "a shown class uses")

# ── The served facts withhold the transaction ─────────────────────────────────────

type
  FactsWithholding* = object
    ## Whether a transaction's served facts withhold its source.
    withheld*: bool       ## `native.replay.sourceWithheld` is set
    refusedAt*: seq[int]  ## the `native.replay.artifacts` indices whose `bindingRefusal` is set
    why*: string          ## the reason findings name ("" when nothing is withheld)

proc factsWithholding*(facts: JsonNode): FactsWithholding =
  ## Whether `facts` withhold the transaction's source: `sourceWithheld`, or any
  ## artifact's `bindingRefusal` (any value but absent, `false` or `null` sets them).
  let replay = (if facts != nil and facts.kind == JObject: facts{"native"}{"replay"} else: nil)
  if replay == nil or replay.kind != JObject: return
  let arts = replay{"artifacts"}
  if arts != nil and arts.kind == JArray:
    for i, a in arts.getElems:
      if a.kind == JObject and isSet(a{"bindingRefusal"}): result.refusedAt.add i
  result.withheld = isSet(replay{"sourceWithheld"})
  if result.withheld: result.why = "native.replay.sourceWithheld is set"
  elif result.refusedAt.len > 0:
    result.why = "native.replay.artifacts[" & $result.refusedAt[0] & "].bindingRefusal is set"

proc withholds*(w: FactsWithholding): bool = w.why.len > 0

proc showsWhat(what, why: string): string =
  what & " for a transaction whose facts withhold source (" & why & ")"

proc debugIn(acc: var seq[RuleFinding], at: string, n: JsonNode, factsRel, why: string) =
  let k = deepKey(n, DebugKeys)
  if k.len > 0:
    acc.add (at, "carries " & k & " for a transaction whose facts withhold source (" &
      factsRel & ": " & why & ")")

proc bundleFindings(acc: var seq[RuleFinding], bundleRel: string, read: ServedObjectRead,
                    factsRel, why: string) =
  ## A bundle a withheld transaction's objects name carries no debug information. Only
  ## a path inside the tree is read: no absolute path, no `..` segment.
  if bundleRel.len == 0 or bundleRel.startsWith("/") or ".." in bundleRel.split('/'): return
  let b = read(bundleRel)
  if b.present and b.node != nil: acc.debugIn(bundleRel, b.node, factsRel, why)

proc executedClassFactsFindings*(factsRel: string, facts: JsonNode,
                                 w: FactsWithholding): seq[RuleFinding] =
  ## The served facts `facts` (at `factsRel`) of a transaction they withhold (`w`): the
  ## two statements agree, the facts claim no source level, carry no debug information
  ## and name no source path (a listed upstream path is no exception here).
  if not w.withholds: return
  let replay = facts{"native"}{"replay"}
  if not w.withheld:
    result.add (factsRel, "native.replay.artifacts[" & w.refusedAt.join(", ") &
      "].bindingRefusal is set and native.replay.sourceWithheld is not")
  if isSet(replay{"sourceLevel"}):
    result.add (factsRel, "claims native.replay.sourceLevel while " & w.why)
  result.debugIn(factsRel, facts, factsRel, w.why)
  let arts = replay{"artifacts"}
  if arts != nil and arts.kind == JArray:
    for i, a in arts.getElems:
      if a.kind != JObject: continue
      let src = a{"sources"}
      if src == nil or src.kind == JNull: continue
      let n = (case src.kind
               of JArray: src.len
               of JObject: src.len
               else: 1)
      if n > 0:
        result.add (factsRel, "names " & $n & " source path(s) in " &
          "native.replay.artifacts[" & $i & "].sources while " & w.why)

proc executedClassTraceFindings*(chain, dir: string, manifest: JsonNode, own: string,
                                 read: ServedObjectRead, factsRel: string,
                                 w: FactsWithholding): seq[RuleFinding] =
  ## The objects of trace directory `dir` (its manifest `manifest`) of a transaction
  ## whose served facts (`factsRel`) withhold its source (`w`), other than its
  ## containers: the manifest names no bundle and claims no `execution.sourceLevel`, a
  ## `positions.json` states `positioned: 0` with no `paths`, and the call trace and
  ## instruction listing name no frame the recorder does not write and place nothing in
  ## source (the listing's own `path` must be `own`, the recorder's own path for the
  ## transaction). None of them, nor a bundle the manifest names, carries debug
  ## information; one of the side files that does not parse fails.
  if not w.withholds: return
  let why = w.why
  let at = dir & "/manifest.json"
  let sb = manifest{"sourceBundles"}
  if sb != nil and sb.kind == JObject and sb.len > 0:
    result.add (at, showsWhat("names " & $sb.len & " source bundle(s)", why))
    for codeHash, id in sb:
      if id.kind == JString and ':' in id.getStr and '/' notin codeHash:
        result.bundleFindings(sourceBundleObjectPath(chain, codeHash, id.getStr), read,
          factsRel, why)
  if isSet(manifest{"execution"}{"sourceLevel"}):
    result.add (at, showsWhat("claims execution.sourceLevel", why))
  result.debugIn(at, manifest, factsRel, why)
  let posRel = dir & "/positions.json"
  let pos = read(posRel)
  if pos.present:
    let p = pos.node
    let none = p != nil and p.kind == JObject and p{"positioned"} != nil and
      p{"positioned"}.kind == JInt and p{"positioned"}.getInt == 0 and
      (p{"paths"} == nil or p{"paths"}.kind != JArray or p{"paths"}.len == 0)
    if not none: result.add (posRel, showsWhat("serves source positions", why))
    if p != nil: result.debugIn(posRel, p, factsRel, why)
  for side in ["calltrace.json", "instructions.json"]:
    let sRel = dir & "/" & side
    let s = read(sRel)
    if not s.present: continue
    let j = s.node
    if j == nil or j.kind != JObject:
      result.add (sRel, showsWhat("does not parse as a JSON object, so what it shows cannot be read", why))
      continue
    result.debugIn(sRel, j, factsRel, why)
    if side == "calltrace.json" and j{"frame"} != nil and j{"frame"}.kind == JArray:
      var named = 0
      for fr in j{"frame"}.getElems:
        if not (fr.kind == JObject and fr{"name"} != nil and fr{"name"}.kind == JString and
                isRecorderFrameName(fr{"name"}.getStr)):
          inc named
      if named > 0:
        result.add (sRel, showsWhat("holds " & $named & " frame(s) with a source-level function name", why))
    var keys: seq[string]
    deepKeysSet(j, SourceKeys, "", keys)
    if side == "instructions.json" and "path" in keys:
      var rest: seq[string]
      for k in keys:
        if k != "path": rest.add k
      keys = rest
      let p = j{"path"}
      if p == nil or p.kind != JString or own.len == 0 or p.getStr.toLowerAscii != own:
        result.add (sRel, showsWhat("names a path other than the transaction's own instruction path", why))
    if keys.len > 0:
      result.add (sRel, showsWhat("places " & $keys.len & " item(s) in source (" &
        keys[0 ..< min(3, keys.len)].join(", ") & (if keys.len > 3: ", …" else: "") & ")", why))

proc executedClassPointerFindings*(chain, factsRel: string, facts: JsonNode,
                                   w: FactsWithholding,
                                   read: ServedObjectRead): seq[RuleFinding] =
  ## Each class a withheld transaction's facts refuse to bind: its served pointer names
  ## no bundle, and the bundle it names carries no debug information. A pointer that
  ## does not parse is the served-pointer check's finding, not this one's.
  if not w.withholds: return
  let arts = facts{"native"}{"replay"}{"artifacts"}
  for i in w.refusedAt:
    let cls = arts[i]{"contractClassId"}.getStr
    if cls.len == 0 or '/' in cls: continue
    let ptrRel = sourcePointerPath(chain, cls)
    let p = read(ptrRel)
    if not p.present: continue
    let pj = p.node
    if pj == nil or pj.kind != JObject: continue
    if isSet(pj{"bundle"}) or isSet(pj{"sourceBundleId"}):
      result.add (ptrRel, "names a source bundle for a class whose binding the " &
        "transaction refuses (" & factsRel & ")")
    result.bundleFindings(pj{"bundle"}.getStr, read, factsRel, w.why)
