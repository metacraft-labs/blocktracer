## blocktracer-served-trees: the tree half of the check a deploy runs before it
## ships a client that applies the class-decision rule (Static-Site-Architecture.md
## §2.1a, "A client is not shipped ahead of the pointers it reads"; Source-Resolution
## §4.4, "Blocktracer's current list decides"). SEC-962.
##
## `tools/chain/check-served-trees.mjs` builds this against the pinned trace-format
## library and runs it after it has settled which generation each chain will serve;
## it reads two LOCAL directories and writes nothing but its cache:
##
##   --site DIR             the tree this deploy uploads
##   --pointer-targets DIR  a copy of what the origin serves now (required)
##
## Every object is read through `display_decision.fileReader([site, live])`: the
## site first, then the live copy, which is what the origin serves once the upload
## lands. (This is the local equivalent of the validator's render-over-live
## `pathOf`, which this tree does not carry yet.)
##
## For each chain it is given it runs:
##
## * THE SERVED POINTERS (the deploy-time check, `publisher.checkServedPointers`)
##   over that merged view, so a malformed pointer or an admitted pointer whose
##   bundle the one admission function does not admit fails before the upload;
## * THE DROPS: a class whose source the served tree showed before (a live manifest
##   recommends a bundle for it, or a live pointer names one) and that the current
##   decision shows at the bytecode level fails, unless
##   `tools/chain/source-display-drops.json` lists it;
## * EVERY CONTAINER: every `/t/**/trace.ct` of the chain in either tree is decoded
##   in full with the pinned library (`verify/container_scan`) and judged against
##   the current decision for its transaction's classes; an undecodable container,
##   one with a member the check does not know, and any debug data of a withheld
##   class fail. Every variable value is decoded too and fails when it names a
##   withheld class's path, function name or source line — known from the
##   container and from every source bundle either tree holds for that class
##   (`src/<chain>/<class>/*.json`) — or is shaped like a private path. A verdict
##   is cached under (container hash, displayDecisionId, checker version, digest of
##   those bundle references) and reused only when all four are equal;
## * EVERY OTHER CONTAINER: a `.ct` file anywhere in either tree that no manifest
##   names fails, since its transaction and classes cannot be
##   judged; it is still decoded and judged as a transaction that shows no class,
##   so the finding says what it carries;
## * UNCHANGED TRACES: a trace directory in both trees must carry byte-identical
##   `positions.json`, `calltrace.json` and `instructions.json`.
##
## Output: one JSON document on stdout (`findings`, `stats`, `containers`); a
## progress line on stderr every 50,000 objects. Exit 0 when there is no finding,
## 1 when there is one, 2 on a usage error.

import std/[json, os, sets, strutils, tables, times, algorithm, monotimes]
import results

import blocktracer/chain/[source_display, display_decision]
import blocktracer/contract/[sha256, identifier_encoding, shards, container_encoding]
import blocktracer/publish/[objectstore, publisher, encoding]
import blocktracer/verify/container_scan

const ServedTreesVersion* = "served-trees/4"
  ## /4: a transaction the served generation withholds is judged with every class withheld.
const TraceFormatSrc {.strdefine.} = ""
  ## The pinned library's source path the build was handed (its store path names
  ## its content), part of the checker version.
const CheckerVersion* = ServedTreesVersion & "+" & ContainerScanVersion & "+" &
  TraceFormatSrc.extractFilename
const ProgressEvery = 50_000
const DropsFormat* = "blocktracer/source-display-drops@1"
const UnchangedTraceFiles = ["positions.json", "calltrace.json", "instructions.json"]

type
  Finding = object
    check, chain, obj, what: string

  OverlayStore = ref object of ObjectStore
    ## The origin as it will be once the upload lands: the site first, then the
    ## live copy. Read-only: every write raises.
    roots: seq[string]

proc rootFor(s: OverlayStore, key: string): string =
  for r in s.roots:
    if fileExists(r / key): return r
  ""

method exists*(s: OverlayStore, key: string): bool = s.rootFor(key).len > 0
method get*(s: OverlayStore, key: string): tuple[data: string, ok: bool] =
  let r = s.rootFor(key)
  if r.len == 0: ("", false) else: (readFile(r / key), true)
method fetch*(s: OverlayStore, key: string): tuple[data: string, outcome: FetchOutcome] =
  let r = s.rootFor(key)
  if r.len == 0: return ("", foAbsent)
  try: (readFile(r / key), foFound) except CatchableError: ("", foUnreadable)
method fetchTagged*(s: OverlayStore, key: string):
    tuple[data: string, outcome: FetchOutcome, etag: string] =
  let (d, o) = s.fetch(key)
  (d, o, (if o == foFound: sha256Hex(d) else: ""))
method list*(s: OverlayStore, prefix: string): seq[string] =
  var seen = initHashSet[string]()
  for r in s.roots:
    for k in newLocalObjectStore(r).list(prefix):
      if k notin seen:
        seen.incl k
        result.add k
method put*(s: OverlayStore, key, data: string) =
  raise newException(CatchableError, "the served-trees check writes nothing to an origin")
method putIfMatch*(s: OverlayStore, key, data, etag: string): bool =
  raise newException(CatchableError, "the served-trees check writes nothing to an origin")
method putIfAbsent*(s: OverlayStore, key, data: string): bool =
  raise newException(CatchableError, "the served-trees check writes nothing to an origin")
method del*(s: OverlayStore, key: string) =
  raise newException(CatchableError, "the served-trees check writes nothing to an origin")

proc readJsonAt(roots: openArray[string], rel: string): JsonNode =
  for r in roots:
    if r.len > 0 and fileExists(r / rel):
      try: return parseJson(readFile(r / rel))
      except CatchableError: return nil
  nil

proc dropsFindings*(doc: JsonNode): seq[string] =
  ## The shape of `tools/chain/source-display-drops.json`: the format, and a
  ## `drops` list whose every entry names a `chain`, a `codeHash`, a non-empty
  ## `reason` and a `review` with a non-empty `by` and one or more `{id, date}`
  ## records, each with its own ISO date (the trust table's review shape).
  if doc == nil or doc.kind != JObject:
    return @["the allow-list is not a JSON object"]
  if doc{"format"}.getStr != DropsFormat:
    result.add "the allow-list states format '" & doc{"format"}.getStr & "', not " & DropsFormat
  let drops = doc{"drops"}
  if drops == nil or drops.kind != JArray:
    result.add "`drops` is not a list"
    return
  for i, e in drops.getElems:
    let at = "drops[" & $i & "]"
    if e.kind != JObject:
      result.add at & " is not an object"
      continue
    for k in ["chain", "codeHash", "reason"]:
      if e{k}.getStr.strip.len == 0: result.add at & " states no `" & k & "`"
    let r = e{"review"}
    if r == nil or r.kind != JObject or r{"by"}.getStr.strip.len == 0:
      result.add at & " carries no `review` stating `by`"
      continue
    let recs = r{"record"}
    var ok = recs != nil and recs.kind == JArray and recs.len > 0
    if ok:
      for x in recs:
        if x.kind != JObject or x{"id"}.getStr.strip.len == 0 or
           x{"date"} == nil or x{"date"}.kind != JString or not isIsoDate(x{"date"}.getStr):
          ok = false
    if not ok:
      result.add at & " carries no `record` list of `{id, date}` records with ISO dates"

proc vmHwmKiB(): int =
  ## Peak resident memory of this process so far, from `/proc/self/status`; -1
  ## where the host has no such file.
  try:
    for line in lines("/proc/self/status"):
      if line.startsWith("VmHWM:"):
        return parseInt(line.split(':')[1].strip.split(' ')[0])
  except CatchableError: discard
  -1

proc isSynthetic(roots: openArray[string], chain: string): bool =
  let cur = readJsonAt(roots, "d" / chain / "current.json")
  if cur == nil: return false
  let s = readJsonAt(roots, "d" / chain / "g" / cur{"generation"}.getStr / "summary.json")
  s != nil and s{"provenance"}{"kind"}.getStr == "synthetic"

proc bundleReferences(store: ObjectStore, chain, cls: string): ValueReferences =
  ## What the trees know of a class's debug data from its source bundles: every
  ## bundle object either tree holds under `src/<chain>/<class>/` (the pointer,
  ## `current.json`, is not one), whatever the pointer says now. Each bundle's
  ## `sources` keys are paths, and the lines of their `content` are source lines
  ## (`sourceLinesOf`). An object that does not parse names nothing.
  let prefix = "src/" & chain & "/" & cls & "/"
  var lines = initHashSet[string]()
  for key in store.list(prefix):
    if not key.endsWith(".json") or key.endsWith("/current.json"): continue
    let (data, ok) = store.get(key)
    if not ok: continue
    var b: JsonNode
    try: b = parseJson(data)
    except CatchableError: continue
    let srcs = (if b.kind == JObject: b{"sources"} else: nil)
    if srcs == nil or srcs.kind != JObject: continue
    for path, entry in srcs:
      if path.len > 0 and path notin result.paths: result.paths.add path
      if entry.kind == JObject and entry{"content"} != nil and entry{"content"}.kind == JString:
        for l in sourceLinesOf(entry{"content"}.getStr): lines.incl l
  for l in lines: result.sourceLines.add l
  result.paths.sort()
  result.sourceLines.sort()

proc referencesDigest(r: ValueReferences): string =
  ## The fourth half of a verdict's cache key: the bundle references the verdict
  ## was judged against, so a bundle that appears or changes is never answered
  ## from a verdict reached without it.
  var h = ""
  for p in r.paths: h.add "p\t" & p & "\n"
  for n in r.names: h.add "n\t" & n & "\n"
  for l in r.sourceLines: h.add "l\t" & l & "\n"
  sha256Hex(h)

proc main(): int =
  var site, live, cacheDir, dropsPath = ""
  var chains: seq[string]
  var args = commandLineParams()
  var i = 0
  proc need(i: var int): string =
    inc i
    if i >= args.len:
      stderr.writeLine "blocktracer-served-trees: " & args[i - 1] & " needs a value"
      quit 2
    args[i]
  while i < args.len:
    case args[i]
    of "--site": site = need(i)
    of "--pointer-targets": live = need(i)
    of "--chain": chains.add need(i)
    of "--cache": cacheDir = need(i)
    of "--drops": dropsPath = need(i)
    of "--checker-version":
      echo CheckerVersion
      return 0
    else:
      stderr.writeLine "blocktracer-served-trees: unknown argument " & args[i]
      return 2
    inc i
  if site.len == 0 or not dirExists(site):
    stderr.writeLine "blocktracer-served-trees: --site DIR is required and must exist"
    return 2
  # A staged copy of what the origin serves is required: without it the drop rule, the
  # pointer check over the origin as the upload leaves it and the unchanged-trace check
  # would all read the upload alone and pass against absence.
  if live.len == 0:
    stderr.writeLine "blocktracer-served-trees: --pointer-targets DIR is required"
    return 2
  if not dirExists(live):
    stderr.writeLine "blocktracer-served-trees: --pointer-targets " & live & " does not exist"
    return 2
  let roots = @[site, live]
  let read = fileReader(roots)
  var findings: seq[Finding]
  proc fail(check, chain, obj, what: string) =
    findings.add Finding(check: check, chain: chain, obj: obj, what: what)

  # The reviewed allow-list of drops.
  var allowed = initHashSet[string]()
  if dropsPath.len == 0:
    stderr.writeLine "blocktracer-served-trees: --drops FILE is required"
    return 2
  var dropsDoc: JsonNode
  try: dropsDoc = parseJson(readFile(dropsPath))
  except CatchableError as e:
    fail("drops-allow-list", "", dropsPath, "cannot be read: " & e.msg)
  for w in dropsFindings(dropsDoc): fail("drops-allow-list", "", dropsPath, w)
  if dropsDoc != nil and dropsDoc{"drops"} != nil and dropsDoc{"drops"}.kind == JArray:
    for e in dropsDoc{"drops"}.getElems:
      allowed.incl e{"chain"}.getStr & "/" & e{"codeHash"}.getStr

  # Every object of both trees, once.
  var objects = 0
  var traceDirs = initOrderedTable[string, seq[string]]()   # rel dir -> roots holding it
  var allContainers = initOrderedTable[string, string]()     # rel .ct path -> first root holding it
  var namedContainers = initHashSet[string]()
  var livePointers: seq[string]
  let started = getMonoTime()
  for r in roots:
    for p in walkDirRec(r, relative = true):
      inc objects
      if objects mod ProgressEvery == 0:
        stderr.writeLine "served-trees: " & $objects & " objects walked, " &
          $traceDirs.len & " trace directories, " &
          $((getMonoTime() - started).inMilliseconds) & " ms"
      let rel = p.replace('\\', '/')
      if rel.endsWith(".ct") and rel notin allContainers:
        allContainers[rel] = r
      if rel.startsWith("t/") and rel.endsWith("/manifest.json"):
        let d = rel[0 ..< rel.len - "/manifest.json".len]
        traceDirs.mgetOrPut(d, @[]).add r
      elif r == live and rel.startsWith("src/") and rel.endsWith("/current.json"):
        livePointers.add rel

  # The containers some manifest names, whatever its chain: the rest are judged
  # below as containers no manifest names.
  for d, _ in traceDirs:
    let m = readJsonAt(roots, d / "manifest.json")
    if m != nil and m.kind == JObject and m{"container"} != nil and
       m{"container"}.kind == JObject:
      namedContainers.incl (d / m{"container"}{"file"}.getStr("trace.ct")).replace('\\', '/')
  let store = OverlayStore(roots: roots)
  var stats = %*{"objects": 0, "traces": 0, "containers": 0, "scanned": 0,
                 "cacheHits": 0, "containerBytes": 0, "scanMicros": 0,
                 "peakRssKiB": 0, "checkerVersion": CheckerVersion}
  var perContainer = newJArray()
  var refsOfClass = initTable[string, ValueReferences]()

  for chain in chains:
    let judged = chainJudgedBySourceDisplay(site, chain)
    let synthetic = isSynthetic(roots, chain)
    # ── The deploy-time pointer check, over the origin as the upload leaves it.
    try:
      discard checkServedPointers(store, site, chain)
    except CatchableError as e:
      fail("served-pointers", chain, "src/" & chain, e.msg)
    if not judged: continue
    # Registry row (the site's: the client being shipped reads it).
    let regRel = treeRegistryRel(site)
    let reg = (if regRel.len > 0: readJsonAt([site], regRel) else: nil)
    let row = (if reg != nil: reg{"chains"}{chain} else: nil)
    if row == nil:
      fail("registry", chain, regRel, "the site's registry has no row for the chain")
      continue
    var enc: ChainIdentifierEncoding
    try: enc = parseChainIdentifierEncoding(row)
    except ValueError as e:
      fail("registry", chain, regRel, e.msg)
      continue
    let recorderId = row{"recorder"}{"id"}.getStr

    # ── Drops: what the served tree showed before, against the current decision.
    var before = initOrderedTable[string, string]()   # class -> where it was shown
    block:
      for d, rs in traceDirs:
        if live notin rs: continue
        let m = readJsonAt([live], d / "manifest.json")
        if m == nil or m{"chain"}.getStr != chain: continue
        let sb = m{"sourceBundles"}
        if sb != nil and sb.kind == JObject:
          for cls, _ in sb:
            if cls notin before: before[cls] = d / "manifest.json"
      for rel in livePointers:
        let parts = rel.split('/')
        if parts.len != 4 or parts[1] != chain: continue
        let p = readJsonAt([live], rel)
        if p != nil and p.kind == JObject and
           (p{"bundle"}.getStr.len > 0 or p{"sourceBundleId"}.getStr.len > 0) and
           not p{WithheldMember}.getBool:
          if parts[2] notin before: before[parts[2]] = rel
    for cls, where in before:
      let a = admissionOf(chain, cls, true, synthetic, read)
      if a.admitted: continue
      if (chain & "/" & cls) in allowed: continue
      fail("drop", chain, where, "class '" & cls & "' was shown at source level and " &
        "the current decision shows it at the bytecode level (" &
        (if a.error.len > 0: a.error else: a.why) & "); it is not in " &
        "tools/chain/source-display-drops.json")

    # ── Every container of the chain, in either tree.
    for d, rs in traceDirs:
      let m = readJsonAt(roots, d / "manifest.json")
      if m == nil:
        fail("container", chain, d / "manifest.json", "cannot be read")
        continue
      if m{"chain"}.getStr != chain: continue
      stats["traces"] = %(stats["traces"].getInt + 1)
      # Unchanged traces: the same address in both trees is the same bytes.
      if rs.len == 2:
        for f in UnchangedTraceFiles:
          let a = site / d / f
          let b = live / d / f
          let ina = fileExists(a)
          let inb = fileExists(b)
          if ina != inb:
            fail("unchanged-trace", chain, d / f, "present in " &
              (if ina: "the site" else: "the served tree") & " only")
          elif ina and readFile(a) != readFile(b):
            fail("unchanged-trace", chain, d / f, "differs from the served copy at the same address")
      let c = m{"container"}
      if c == nil or c.kind != JObject: continue
      let crel = d / c{"file"}.getStr("trace.ct")
      var holder = ""
      for r in roots:
        if fileExists(r / crel):
          holder = r
          break
      if holder.len == 0:
        fail("container", chain, crel, "the manifest names a container that neither tree holds")
        continue
      stats["containers"] = %(stats["containers"].getInt + 1)
      let tx = m{"tx"}.getStr
      # The transaction's classes and the address each ran at.
      let txRel = "d" / chain / "tx" / shardKeyFor(enc, KindTransaction, tx) / tx & ".json"
      let txObj = readJsonAt(roots, txRel)
      if txObj == nil:
        fail("container", chain, crel, "its transaction object " & txRel &
          " cannot be read, so its classes cannot be judged")
        continue
      var subject = ScanSubject(txHash: tx, recorderId: recorderId,
        classOfAddress: initTable[string, string](),
        shown: initHashSet[string](), withheld: initHashSet[string]())
      var codeHashes: seq[string]
      let edges = txObj{"codeEdges"}
      if edges != nil and edges.kind == JArray:
        for e in edges:
          let ad = e{"address"}.getStr.toLowerAscii
          let cls = e{"codeHash"}.getStr
          if ad.len > 0 and cls.len > 0: subject.classOfAddress[ad] = cls
          if cls.len > 0 and cls notin codeHashes: codeHashes.add cls
      # A TRANSACTION THE SERVED GENERATION WITHHOLDS (its txstate's `sourceWithheld`,
      # Source-Resolution §4.4) shows none of its classes, whatever their pointers
      # admit, and its decision is the empty set's. Every container of it, in either
      # tree and at any address, is judged that way: a trace written before the
      # withholding still carries what it showed, and the origin still serves it.
      let txHeight = txObj{"order"}{"height"}.getInt(-1)
      let txWithheld = servedSourceWithheld(read, chain, tx, txHeight, enc)
      var decisionError = ""
      for cls in codeHashes:
        if txWithheld.len > 0:
          subject.withheld.incl cls
          continue
        let a = admissionOf(chain, cls, true, synthetic, read)
        if a.error.len > 0: decisionError = a.error
        if a.admitted: subject.shown.incl cls else: subject.withheld.incl cls
      for cls in codeHashes:
        if cls notin subject.withheld: continue
        let k = chain & "/" & cls
        if k notin refsOfClass: refsOfClass[k] = bundleReferences(store, chain, cls)
        for p in refsOfClass[k].paths:
          if p notin subject.references.paths: subject.references.paths.add p
        for l in refsOfClass[k].sourceLines: subject.references.sourceLines.add l
      subject.references.paths.sort()
      subject.references.sourceLines.sort()
      let refDigest = referencesDigest(subject.references)
      let decision = decisionFromPointers(chain,
        (if txWithheld.len > 0: newSeq[string]() else: codeHashes), true, synthetic, read)
      # …AND THE OBJECTS BESIDE EACH OF ITS CONTAINERS, in whichever tree holds them:
      # no recommended bundle, no source-level claim, no position stream, and no call
      # frame carrying a name, path, line or arguments from debug information.
      if txWithheld.len > 0:
        let why = "transaction " & tx & " is withheld by the generation the chain " &
          "will serve (" & txWithheld & ")"
        let sb = m{"sourceBundles"}
        if sb != nil and sb.kind == JObject and sb.len > 0:
          fail("withheld-trace", chain, d / "manifest.json", why &
            " and this manifest recommends " & $sb.len & " source bundle(s)")
        if m{"execution"}{"sourceLevel"}.getBool:
          fail("withheld-trace", chain, d / "manifest.json", why &
            " and this manifest claims sourceLevel")
        for r in roots:
          if fileExists(r / d / "positions.json"):
            fail("withheld-trace", chain, d / "positions.json", why &
              " and a position stream is published beside its container")
            break
        let cf = readJsonAt(roots, d / "calltrace.json")
        let frames = (if cf != nil and cf.kind == JObject: cf{"frame"} else: nil)
        if frames != nil and frames.kind == JArray:
          var fromDebug = 0
          for f in frames:
            if f.kind == JObject and frameFromDebug(f{"name"}, f{"path"}, f{"line"}, f{"args"}):
              inc fromDebug
          if fromDebug > 0:
            fail("withheld-trace", chain, d / "calltrace.json", why & " and " &
              $fromDebug & " call frame(s) carry debug information")
      if decisionError.len > 0 or decision.error.len > 0:
        fail("container", chain, crel, "the current decision for its classes cannot be " &
          "formed: " & (if decision.error.len > 0: decision.error else: decisionError))
        continue
      let stored = readFile(holder / crel)
      stats["containerBytes"] = %(stats["containerBytes"].getInt + stored.len)
      let storedHash = "sha256:" & sha256Hex(stored)
      let key = sha256Hex(storedHash & "\n" & decision.id & "\n" & CheckerVersion & "\n" & refDigest)
      let cachePath = (if cacheDir.len > 0: cacheDir / key[0 .. 1] / key & ".json" else: "")
      var verdict: JsonNode = nil
      if cachePath.len > 0 and fileExists(cachePath):
        try:
          let cached = parseJson(readFile(cachePath))
          # Reused only when all four parts of the key are the ones in hand.
          if cached{"containerHash"}.getStr == storedHash and
             cached{"displayDecisionId"}.getStr == decision.id and
             cached{"checkerVersion"}.getStr == CheckerVersion and
             cached{"referencesDigest"}.getStr == refDigest and
             cached{"findings"} != nil and cached{"findings"}.kind == JArray:
            verdict = cached{"findings"}
            stats["cacheHits"] = %(stats["cacheHits"].getInt + 1)
        except CatchableError: verdict = nil
      if verdict == nil:
        let t0 = getMonoTime()
        verdict = newJArray()
        let parsed = parseContainerEncoding(c{"encoding"}.getStr(""))
        var raw = stored
        var decodeWhy = ""
        if not parsed.ok:
          decodeWhy = parsed.why
        elif parsed.enc != ceIdentity:
          let dec = decodeContainer(stored, parsed.enc)
          if dec.ok: raw = dec.data else: decodeWhy = dec.why
        var valuesDecoded = 0
        if decodeWhy.len == 0:
          let facts = decodeContainerFacts(raw)
          if facts.isErr:
            decodeWhy = facts.error
          else:
            valuesDecoded = facts.get.values
            for sf in withheldDebugFindings(facts.get, subject):
              verdict.add %*{"member": sf.member, "what": sf.what}
        if decodeWhy.len > 0:
          verdict.add %*{"member": "container", "what": "undecodable: " & decodeWhy}
        let us = (getMonoTime() - t0).inMicroseconds
        stats["scanned"] = %(stats["scanned"].getInt + 1)
        stats["scanMicros"] = %(stats["scanMicros"].getInt + int(us))
        perContainer.add %*{"container": crel, "bytes": stored.len, "us": us,
                            "values": valuesDecoded}
        if cachePath.len > 0:
          createDir parentDir(cachePath)
          let tmp = cachePath & ".tmp." & $getCurrentProcessId()
          writeFile(tmp, $(%*{"containerHash": storedHash,
            "displayDecisionId": decision.id, "checkerVersion": CheckerVersion,
            "referencesDigest": refDigest, "findings": verdict}))
          moveFile(tmp, cachePath)
      for v in verdict:
        fail(if v{"member"}.getStr == "container": "container" else: "withheld-debug-data",
             chain, crel, v{"member"}.getStr & ": " & v{"what"}.getStr)

  # ── Every container no manifest names. It fails as such, and is decoded and
  # judged as a transaction that shows no class, by a recorder this check does not
  # know (so its every path is judged), so the finding says what it carries.
  var orphans = 0
  for rel, holder in allContainers:
    if rel in namedContainers: continue
    inc orphans
    fail("container", "", rel, "no manifest names this container, " &
      "so its transaction and classes cannot be judged")
    let facts = decodeContainerFacts(readFile(holder / rel))
    if facts.isErr:
      fail("container", "", rel, "undecodable: " & facts.error)
      continue
    let subject = ScanSubject(classOfAddress: initTable[string, string](),
      shown: initHashSet[string](), withheld: initHashSet[string]())
    for sf in withheldDebugFindings(facts.get, subject):
      fail("withheld-debug-data", "", rel, sf.member & ": " & sf.what)
  stats["orphanContainers"] = %orphans
  stats["objects"] = %objects
  stats["peakRssKiB"] = %vmHwmKiB()
  var fs = newJArray()
  findings.sort(proc (a, b: Finding): int = cmp(a.chain & a.obj & a.what, b.chain & b.obj & b.what))
  for f in findings:
    fs.add %*{"check": f.check, "chain": f.chain, "object": f.obj, "what": f.what}
  echo $(%*{"findings": fs, "stats": stats, "containers": perContainer})
  if findings.len > 0: 1 else: 0

when isMainModule:
  quit(main())
