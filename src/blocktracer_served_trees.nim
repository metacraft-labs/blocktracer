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
##   --pointer-targets DIR  a copy of what the origin serves now (optional)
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
##   class fail. A verdict is cached under (container hash, displayDecisionId,
##   checker version) and reused only when all three are equal;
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

const ServedTreesVersion* = "served-trees/1"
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
  if live.len > 0 and not dirExists(live):
    stderr.writeLine "blocktracer-served-trees: --pointer-targets " & live & " does not exist"
    return 2
  let roots = (if live.len > 0: @[site, live] else: @[site])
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
      if rel.startsWith("t/") and rel.endsWith("/manifest.json"):
        let d = rel[0 ..< rel.len - "/manifest.json".len]
        traceDirs.mgetOrPut(d, @[]).add r
      elif r == live and rel.startsWith("src/") and rel.endsWith("/current.json"):
        livePointers.add rel

  let store = OverlayStore(roots: roots)
  var stats = %*{"objects": 0, "traces": 0, "containers": 0, "scanned": 0,
                 "cacheHits": 0, "containerBytes": 0, "scanMicros": 0,
                 "peakRssKiB": 0, "checkerVersion": CheckerVersion}
  var perContainer = newJArray()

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
    if live.len > 0:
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
      var decisionError = ""
      for cls in codeHashes:
        let a = admissionOf(chain, cls, true, synthetic, read)
        if a.error.len > 0: decisionError = a.error
        if a.admitted: subject.shown.incl cls else: subject.withheld.incl cls
      let decision = decisionFromPointers(chain, codeHashes, true, synthetic, read)
      if decisionError.len > 0 or decision.error.len > 0:
        fail("container", chain, crel, "the current decision for its classes cannot be " &
          "formed: " & (if decision.error.len > 0: decision.error else: decisionError))
        continue
      let stored = readFile(holder / crel)
      stats["containerBytes"] = %(stats["containerBytes"].getInt + stored.len)
      let storedHash = "sha256:" & sha256Hex(stored)
      let key = sha256Hex(storedHash & "\n" & decision.id & "\n" & CheckerVersion)
      let cachePath = (if cacheDir.len > 0: cacheDir / key[0 .. 1] / key & ".json" else: "")
      var verdict: JsonNode = nil
      if cachePath.len > 0 and fileExists(cachePath):
        try:
          let cached = parseJson(readFile(cachePath))
          # Reused only when all three halves of the key are the ones in hand.
          if cached{"containerHash"}.getStr == storedHash and
             cached{"displayDecisionId"}.getStr == decision.id and
             cached{"checkerVersion"}.getStr == CheckerVersion and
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
        if decodeWhy.len == 0:
          let facts = decodeContainerFacts(raw)
          if facts.isErr:
            decodeWhy = facts.error
          else:
            for sf in withheldDebugFindings(facts.get, subject):
              verdict.add %*{"member": sf.member, "what": sf.what}
        if decodeWhy.len > 0:
          verdict.add %*{"member": "container", "what": "undecodable: " & decodeWhy}
        let us = (getMonoTime() - t0).inMicroseconds
        stats["scanned"] = %(stats["scanned"].getInt + 1)
        stats["scanMicros"] = %(stats["scanMicros"].getInt + int(us))
        perContainer.add %*{"container": crel, "bytes": stored.len, "us": us}
        if cachePath.len > 0:
          createDir parentDir(cachePath)
          let tmp = cachePath & ".tmp." & $getCurrentProcessId()
          writeFile(tmp, $(%*{"containerHash": storedHash,
            "displayDecisionId": decision.id, "checkerVersion": CheckerVersion,
            "findings": verdict}))
          moveFile(tmp, cachePath)
      for v in verdict:
        fail(if v{"member"}.getStr == "container": "container" else: "withheld-debug-data",
             chain, crel, v{"member"}.getStr & ": " & v{"what"}.getStr)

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
