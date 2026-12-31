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
##   (`source_display.frameFromDebug`), and the call trace and `instructions.json` hold no
##   member that their writers do not write; one that does not parse fails.
##   `txWithheldTraceFindings`, `txWithheldListingFindings`.
## * THE CURRENT DECISION WITHHOLDS SOME OF ITS CLASSES, and not the transaction: no call
##   frame and no positioned step of such a class, or of a class that nothing states,
##   carries debug information, no path is named that a shown class does not use, and the
##   listing places nothing in source. `classWithheldTraceFindings`. The members of the three
##   files are the same closed list. Where the facts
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

# ── The members a side file may hold where source is withheld ─────────────────────
#
# A CLOSED LIST, not a list of forbidden names: a member that is not here, or that has
# another type, is refused by name. It applies where a transaction's or a class's source
# is withheld.
#
# The list is what the writers write. `src/blocktracer/chain/ingest.nim` publishes
# `instructions.json` and `calltrace.json` with every member the capture's file has, so
# their writers are the tools that derive them from a recording; it writes
# `positions.json` itself, from a fixed list. A tool that writes one more member has to add
# it here, or withheld transactions are refused. `null` says nothing and is always let
# through, and so is a member that is missing.

const DerivedFoldRules = {
  # `DEFAULT_FOLD_RULES` of `tools/chain/fold_rules.mjs`, word for word. The self-test
  # publishes a withheld transaction with that file's own rules, so a changed sentence
  # there fails here first.
  "noir-stdlib": "Noir's standard library — hashing, comparison, Option and operator " &
    "machinery that the contract calls but does not contain",
  "vendored-crate": "a third-party crate vendored in through nargo — poseidon2 is here, " &
    "and it is the single largest consumer of steps in a typical Aztec public call"}

proc isListOf(n: JsonNode, kinds: set[JsonNodeKind]): bool =
  if n.kind != JArray: return false
  for x in n:
    if x.kind notin kinds: return false
  true

proc isSchema(n: JsonNode, name: string): bool =
  ## `<name>/<number>`: the writer's own name, whatever its version.
  if n.kind != JString: return false
  let parts = n.getStr.split('/')
  parts.len == 2 and parts[0] == name and parts[1].len in 1 .. 4 and parts[1].allCharsInSet(Digits)

proc isTx(n: JsonNode, tx: string): bool =
  n.kind == JString and tx.len > 0 and cmpIgnoreCase(n.getStr, tx) == 0

proc isMeasuredBy(n: JsonNode): bool =
  ## `tools/chain/<tool>.mjs (read from the container)`, what every deriving tool states.
  const head = "tools/chain/"
  const tail = ".mjs (read from the container)"
  if n.kind != JString: return false
  let s = n.getStr
  s.len > head.len + tail.len and s.startsWith(head) and s.endsWith(tail) and
    s[head.len ..< s.len - tail.len].allCharsInSet({'a'..'z', '0'..'9', '-'})

proc isTime(n: JsonNode): bool =
  n.kind == JString and n.getStr.len <= 40 and
    n.getStr.allCharsInSet(Digits + {'T', 'Z', ':', '-', '+', '.'})

proc isFoldRules(n: JsonNode): bool =
  if n.kind != JArray: return false
  for r in n:
    if r.kind != JObject or r.len != 2 or r{"id"} == nil or r{"why"} == nil: return false
    if (r{"id"}.getStr, r{"why"}.getStr) notin DerivedFoldRules: return false
  true

proc listingMember(k: string, v: JsonNode, tx: string): bool =
  ## Whether `instructions.json` may hold `k` with the value `v`. Written by
  ## `tools/chain/derive-instructions.mjs` (its `payload`); `l2` is null when the gas meter
  ## did not move. The value of `path` is judged on its own (`listingFindings`).
  case k
  of "schema": v.isSchema("avm-instructions")
  of "tx": v.isTx(tx)
  of "isa": v.kind == JString and v.getStr == "aztec-avm"
  of "path": true
  of "steps", "counters": v.kind == JInt
  of "pc", "op", "l2", "ctx": v.isListOf({JInt, JNull})
  else: false

proc callTraceMember(k: string, v: JsonNode, tx: string): bool =
  ## Whether `calltrace.json` may hold `k` with the value `v` beside its frames. Written by
  ## `tools/chain/derive-calltrace.mjs` (its `out`): `readWithAcceptShiftedGlobalIndex` only
  ## in a run with that option, and `foldRules` empty with `--no-fold`. The ingest recounts
  ## `foldedFrames` and `foldedSteps` (`source_display.retallyFolds`).
  case k
  of "schema": v.isSchema("avm-call-frames")
  of "tx": v.isTx(tx)
  of "callsOpened", "frames", "steps", "foldedFrames", "foldedSteps": v.kind == JInt
  of "foldRules": v.isFoldRules
  of "measuredPostHoc", "readWithAcceptShiftedGlobalIndex": v.kind == JBool
  of "measuredBy": v.isMeasuredBy
  of "frame": v.kind == JArray
  else: false

proc bytecodeFrameMember(k: string, v: JsonNode): bool =
  ## Whether a call frame that shows nothing in source may hold `k` with the value `v`.
  ## Written by `tools/chain/lib/calltrace_frames.mjs` (`strip`); the ingest then takes out
  ## the source (`source_display.stripDebugFromFrame`), the fold marks too, because which
  ## frames are folded is decided from their paths.
  case k
  of "name": v.kind == JString and isRecorderFrameName(v.getStr)
  of "depth", "step", "endStep": v.kind == JInt
  of "args": v.kind == JArray and v.len == 0
  of "contractAddress":
    v.kind == JString and v.getStr.len in 3 .. 66 and v.getStr.startsWith("0x") and
      v.getStr[2 .. ^1].allCharsInSet(HexDigits)
  of "hiddenDescendants", "hiddenSteps": v.kind == JInt and v.getInt == 0
  else: false     # `path`, `line`, `foldedBy` and `foldWhy` among them: null, or refused

proc positionsMember(k: string, v: JsonNode, tx: string, none: bool): bool =
  ## Whether `positions.json` may hold `k` with the value `v`. The ingest writes `schema`,
  ## `tx`, `steps`, `positioned`, `artifactRung`, `measuredPostHoc`, `measuredAt`, `paths`,
  ## `pathId`, `line` and `column`. `measuredBy` and `readWithAcceptShiftedGlobalIndex` are
  ## in the capture's file (`tools/chain/derive-positions.mjs`), which the ingest does not
  ## copy whole. Which paths and steps may be stated is judged on its own; `none`: no step.
  case k
  of "schema": v.isSchema("avm-source-positions")
  of "tx": v.isTx(tx)
  of "steps", "positioned", "artifactRung": v.kind == JInt
  of "measuredPostHoc", "readWithAcceptShiftedGlobalIndex": v.kind == JBool
  of "measuredAt": v.isTime
  of "measuredBy": v.isMeasuredBy
  of "paths": v.isListOf({JString})
  of "pathId", "line", "column": v.isListOf(if none: {JNull} else: {JInt, JNull})
  else: false

template membersNot(n: JsonNode, at: string, allowed: untyped): seq[string] =
  ## The members of the object `n` for which `allowed` (over `k` and `v`) does not hold,
  ## as a finding names them. A name that is no plain identifier could itself be the text
  ## that must not be shown, so it is not repeated.
  var acc: seq[string]
  for k {.inject.}, v {.inject.} in n:
    if v.kind != JNull and not allowed:
      acc.add at & (if k.len in 1 .. 40 and k.allCharsInSet(Letters + Digits + {'_'}): k
                    else: "(a name that is no identifier)")
  acc

proc frameFromDebug(f: JsonNode): bool =
  f.kind == JObject and frameFromDebug(f{"name"}, f{"path"}, f{"line"}, f{"args"})

proc frameMembersNot(f: JsonNode): seq[string] =
  ## What a frame that shows nothing in source may not hold, beyond what `frameFromDebug`
  ## already says of it.
  if f.kind != JObject: @["frame (no object)"]
  elif frameFromDebug(f): @[]
  else: membersNot(f, "frame.", bytecodeFrameMember(k, v))

proc foreignMembers(acc: var seq[RuleFinding], at, why, what: string, foreign: seq[string]) =
  if foreign.len == 0: return
  var names: seq[string]
  for f in foreign:
    if names.len < 6 and f notin names: names.add f
  acc.add (at, why & " and this " & what & " holds " & $foreign.len & " member(s) that its " &
    "writers do not write, or not with this type: " & names[0 ..< min(5, names.len)].join(", ") &
    (if names.len > 5: ", …" else: ""))

proc listingFindings(acc: var seq[RuleFinding], dir, own, tx: string, read: ServedObjectRead,
                     why: string) =
  ## The instruction listing of `dir`, where nothing of the transaction `tx`, or of one of
  ## its classes, may be shown in source: its `path` is `own`, the recorder's own path for
  ## the transaction ("" when it writes none), and it holds no member but a listing's.
  let at = dir & "/instructions.json"
  let ins = read(at)
  if not ins.present: return
  if ins.node == nil or ins.node.kind != JObject:
    acc.add (at, why & " and this file does not parse as a JSON object, so what it shows " &
      "cannot be read")
    return
  let p = ins.node{"path"}
  if p != nil and p.kind != JNull and
     (p.kind != JString or own.len == 0 or p.getStr.toLowerAscii != own):
    acc.add (at, why & " and this listing names a path other than the transaction's own " &
      "instruction path")
  acc.foreignMembers(at, why, "listing", membersNot(ins.node, "", listingMember(k, v, tx)))

proc txWithheldListingFindings*(dir, own, tx: string, read: ServedObjectRead,
                                why: string): seq[RuleFinding] =
  ## The further rules for the same transaction `tx` (`why`): a call
  ## trace or instruction listing that does not parse as an object, a listing under another
  ## path than `own`, the recorder's own path for the transaction ("" for a recorder this
  ## check does not know: every path fails), and any member that the writers of the two
  ## files do not write.
  result.listingFindings(dir, own, tx, read, why)
  let at = dir & "/calltrace.json"
  let cf = read(at)
  if not cf.present: return
  if cf.node == nil or cf.node.kind != JObject:
    result.add (at, why & " and this file does not parse as a JSON object, so what it shows " &
      "cannot be read")
    return
  var foreign = membersNot(cf.node, "", callTraceMember(k, v, tx))
  for f in cf.node{"frame"}.getElems: foreign.add frameMembersNot(f)
  result.foreignMembers(at, why, "call trace", foreign)

# ── The current decision withholds some of its classes ───────────────────────────

proc namesNoClass*(edges: JsonNode): bool =
  ## Whether an executed contract of `codeEdges` is stated without its class. The ingest
  ## writes such an edge for a contract whose class the capture could not resolve.
  if edges != nil and edges.kind == JArray:
    for e in edges:
      if e{"codeHash"}.getStr.len == 0: return true

proc classWithheldTraceFindings*(dir, own, tx: string, read: ServedObjectRead,
                                 classOfAddress: Table[string, string],
                                 shown, withheld: HashSet[string],
                                 edgeWithoutClass: bool): seq[RuleFinding] =
  ## The side files of trace directory `dir`, of the transaction `tx` that ran the classes `shown`
  ## and `withheld` (the current decision for each) at the addresses `classOfAddress`, and
  ## whose recorder's own path is `own`. Unless every class is shown, a frame or a step that
  ## ran in another class than a shown one, or in a class that no recorded address states,
  ## carries nothing from debug information; the position stream names no path that no step
  ## of a shown class uses; and the listing places nothing in source. A transaction for which
  ## no class is stated shows nothing. A contract whose class nothing states is judged as a
  ## withheld one: an edge without a class (`edgeWithoutClass`), or a frame at an address no
  ## edge names. Where that is all that is withheld, a step no contract's frame spans keeps
  ## its position, as in the ingest.
  let cfAt = dir & "/calltrace.json"
  let cf = read(cfAt)
  let frames = (if cf.node != nil and cf.node.kind == JObject: cf.node{"frame"} else: nil)
  var unstated = edgeWithoutClass
  var oddAddress = 0
  for f in frames.getElems:
    let stated = (if f.kind == JObject: f{"contractAddress"} else: nil)
    let ad = stated.getStr.toLowerAscii
    if ad.len > 0 and ad notin classOfAddress: unstated = true
    # A frame without an address is the recorder's own; one that states it as no text is not.
    if stated != nil and stated.kind != JNull and ad.len == 0: inc oddAddress
  if oddAddress > 0:
    result.add (cfAt, $oddAddress & " call frame(s) state their contract address in a form " &
      "the rule does not know, so which class ran there is not known")
  if withheld.len == 0 and shown.len > 0 and not unstated: return
  let onlyUnstated = withheld.len == 0 and shown.len > 0
  let why = "a class of this transaction is not shown in source by the current decision"
  result.listingFindings(dir, own, tx, read, why)
  var spans: seq[FrameSpan]
  if cf.present:
    if cf.node == nil or cf.node.kind != JObject:
      result.add (cfAt, why & " and this file does not parse as a JSON object, so what it " &
        "shows cannot be read")
    else:
      var unbound = 0
      var foreign = membersNot(cf.node, "", callTraceMember(k, v, tx))
      for f in frames.getElems:
        if f.kind == JObject:
          let e = f{"endStep"}
          spans.add FrameSpan(step: f{"step"}.getInt(0),
            endStep: (if e != nil and e.kind == JInt: e.getInt else: -1),
            depth: f{"depth"}.getInt(0), address: f{"contractAddress"}.getStr)
          if classOfAddress.getOrDefault(f{"contractAddress"}.getStr.toLowerAscii) in shown:
            continue
          if frameFromDebug(f): inc unbound
        foreign.add frameMembersNot(f)
      if unbound > 0:
        result.add (cfAt, $unbound & " call frame(s) carry debug information " &
          "of a class that the current decision shows at the bytecode level")
      result.foreignMembers(cfAt, why, "call trace", foreign)
  let posAt = dir & "/positions.json"
  let pos = read(posAt)
  if not pos.present: return
  if pos.node == nil or pos.node.kind != JObject:
    result.add (posAt, why & " and this file does not parse as a JSON object, so what it " &
      "positions cannot be read")
    return
  result.foreignMembers(posAt, why, "stream", membersNot(pos.node, "", positionsMember(k, v, tx, false)))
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
  # The contract each step ran in, whether or not anything states its class.
  var itself = initTable[string, string]()
  if onlyUnstated:
    for s in spans: itself[s.address.toLowerAscii] = s.address
  let stepContract = stepClasses(spans, steps, itself)
  var unbound = 0
  var used = initHashSet[int]()
  for i in 0 ..< steps:
    let isShown = stepClass[i] in shown or (onlyUnstated and stepContract[i].len == 0)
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

proc factsFormWhyNot*(facts: JsonNode): string =
  ## Why the replay that `facts` state has a form `factsWithholding` does not know, or "".
  ## Known: no `native`, no `replay` in it, no `artifacts` in that (absent or `null`), and
  ## otherwise an object, an object, and a list of objects, as the ingest writes them.
  if facts == nil or facts.kind != JObject: return "the facts are not an object"
  let native = facts{"native"}
  if native == nil or native.kind == JNull: return
  if native.kind != JObject: return "native is not an object"
  let replay = native{"replay"}
  if replay == nil or replay.kind == JNull: return
  if replay.kind != JObject: return "native.replay is not an object"
  let arts = replay{"artifacts"}
  if arts == nil or arts.kind == JNull: return
  if arts.kind != JArray: return "native.replay.artifacts is not a list"
  for i, a in arts.getElems:
    if a.kind != JObject: return "native.replay.artifacts[" & $i & "] is not an object"

proc factsFormFindings*(factsRel: string, stored, withRecord: JsonNode): seq[RuleFinding] =
  ## The facts at `factsRel`, as they are stored and with what the transaction's trace record
  ## adds: a replay in a form the rule does not know is refused by the object's name.
  var why = factsFormWhyNot(stored)
  if why.len == 0:
    why = factsFormWhyNot(withRecord)
    if why.len > 0: why.add " (with its trace record)"
  if why.len > 0:
    result.add (factsRel, "states its replay in a form the rule does not know: " & why &
      ", so whether it withholds the transaction's source cannot be read")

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

proc executedClassMemberFindings*(dir, tx: string, read: ServedObjectRead,
                                  w: FactsWithholding): seq[RuleFinding] =
  ## The further rules for the same transaction `tx`, beside `executedClassTraceFindings`: any
  ## member of its position stream, call trace or listing that the writers of these files do
  ## not write, and any step the stream still states a line for.
  if not w.withholds: return
  let why = "the facts of this transaction withhold its source (" & w.why & ")"
  proc objectAt(rel: string): JsonNode =
    result = read(rel).node
    if result == nil or result.kind != JObject: result = newJObject()   # judged there
  let pos = objectAt(dir & "/positions.json")
  result.foreignMembers(dir & "/positions.json", why, "stream",
    membersNot(pos, "", positionsMember(k, v, tx, true)))
  let cf = objectAt(dir & "/calltrace.json")
  var foreign = membersNot(cf, "", callTraceMember(k, v, tx))
  for f in cf{"frame"}.getElems: foreign.add frameMembersNot(f)
  result.foreignMembers(dir & "/calltrace.json", why, "call trace", foreign)
  result.foreignMembers(dir & "/instructions.json", why, "listing",
    membersNot(objectAt(dir & "/instructions.json"), "", listingMember(k, v, tx)))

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
    if cls.len == 0 or '/' in cls:
      result.add (factsRel, "native.replay.artifacts[" & $i & "].bindingRefusal is set, and " &
        "the class is stated in a form the rule does not know, so its pointer is not found")
      continue
    let ptrRel = sourcePointerPath(chain, cls)
    let p = read(ptrRel)
    if not p.present: continue
    let pj = p.node
    if pj == nil or pj.kind != JObject: continue
    if isSet(pj{"bundle"}) or isSet(pj{"sourceBundleId"}):
      result.add (ptrRel, "names a source bundle for a class whose binding the " &
        "transaction refuses (" & factsRel & ")")
    result.bundleFindings(pj{"bundle"}.getStr, read, factsRel, w.why)
