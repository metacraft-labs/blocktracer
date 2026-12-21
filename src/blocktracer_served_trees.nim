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
##   --private-path-patterns FILE
##                          the private-path patterns, `tools/chain/private-path-patterns.json`
##                          (required; read now, refused when missing or malformed)
##   --private-path-allowlist FILE
##                          the upstream paths a path table may carry,
##                          `tools/chain/private-path-allowlist.json` (required; read
##                          now, refused when missing or malformed)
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
##   (`src/<chain>/<class>/*.json`) — or holds a text one of the private-path
##   patterns matches. A verdict is cached under (container hash,
##   displayDecisionId, checker version with the patterns file's sha256, digest of
##   those bundle references, digest of the transaction's address-to-class map) and
##   reused only when all five are equal;
## * CONTAINERS OF A CHAIN THE RULE DOES NOT JUDGE: every such container is still
##   decoded in full (an undecodable one fails) and every text it carries is
##   matched against the private-path patterns;
## * CONTAINERS OF A CHAIN IT WAS NOT GIVEN: a container whose manifest names a
##   registered chain outside `--chain` is judged by that chain's own rule and
##   decision, and one whose manifest names a chain the site's registry lacks fails,
##   naming the chain (and is still decoded and judged as showing no class);
## * EVERY OTHER CONTAINER: a `.ct` file anywhere in either tree that no manifest
##   names fails, since its transaction and classes cannot be
##   judged; it is still decoded and judged as a transaction that shows no class,
##   so the finding says what it carries;
## * UNCHANGED TRACES: a trace directory in both trees must carry byte-identical
##   `positions.json`, `calltrace.json` and `instructions.json`;
## * NO PRIVATE PATH, IN ANY CONTAINER: every container above, whatever its chain,
##   its decision or whether a manifest names it, has every text it carries — every
##   table, event, source view, `meta.dat` string and value, and the printable runs
##   of every member's stored bytes — matched against the private-path patterns
##   (`container_scan.privatePathFindings`). The one exception is the upstream
##   allow-list's, per path (`excuseWhyNot`): a path-table entry that EQUALS a path
##   `tools/chain/private-path-allowlist.json` lists is excused only when the
##   trace's manifest names the container, chain and tx, the served transaction
##   facts at the path that tx derives resolve the entry's class to its release
##   with no other contract positioned (`upstream_paths.replayExcuseWhyNot`), the
##   generation the chain will serve does not withhold the transaction
##   (`txWithheldWhy`), and the current decision does not withhold that class.
##   Whether a finding is excused is decided on every run, never cached;
## * EVERY TRACE IS TIED TO A CHAIN AND A TX (`traceManifestFindings`): every
##   trace directory under `t/` holds a manifest that parses, states a `chain` and
##   a `tx` that derive a key, and names its container, which the directory holds;
## * EVERY FACTS OBJECT IS WHERE IT IS KEYED (`txFactsLayoutFindings`): a served
##   `d/<chain>/tx/<shard>/<name>.json` sits at exactly `shards.txFactsPath` of its
##   tx, the path the producers write it at;
## * A WITHHELD EXECUTION SHOWS NO SOURCE (`executedClassFindings`): for served
##   facts that withhold the transaction's source (`native.replay.sourceWithheld`,
##   or any `native.replay.artifacts[].bindingRefusal`), nothing served for that
##   transaction shows any: no source bundle, position, source-level claim, source
##   path in the facts, `debug_symbols` or `file_map`; its own containers hold no
##   path but the recorder's own, no function name but the recorder's frames and
##   no source view; its call trace and instruction listing place nothing in
##   source; and no refused class's pointer names a bundle;
## * NO PRIVATE PATH IN THE FACTS (`factsPrivatePathFindings`): every string of
##   every served facts object, keys included, is matched against the patterns;
##   only a listed path under `native.replay.artifacts[i].sources` of the pinned
##   class, resolved and not withheld, of a transaction the served generation does
##   not withhold (`txWithheldWhy`), is excused.
##
## Output: one JSON document on stdout (`findings`, `stats`, `containers`, and for
## the verdict a publish is bound to, `servedContainers`: every container's
## `publisher.containerDigest`, with `privatePathPatternsSha256` and
## `privatePathAllowlistSha256`, the sha256 of the two data files it ran under); a
## progress line on stderr every 50,000 objects. Exit 0 when there is no finding,
## 1 when there is one, 2 on a usage error.

import std/[json, os, sets, sequtils, strutils, tables, times, algorithm, monotimes]
import results

import blocktracer/chain/[source_display, display_decision]
import blocktracer/contract/[sha256, identifier_encoding, shards, container_encoding]
import blocktracer/publish/[objectstore, publisher, encoding]
import blocktracer/verify/[container_scan, private_paths, upstream_paths]

const ServedTreesVersion* = "served-trees/8"
  ## /8: above both lines it joins, so no verdict cached by either is reused: the
  ## private-path checks (/7) and the per-transaction withholding (/4 on its own line).
  ## A transaction the served generation withholds is judged with every class
  ## withheld, and no allow-listed upstream path excuses anything in its containers.
const TraceFormatSrc {.strdefine.} = ""
  ## The pinned library's source path the build was handed (its store path names
  ## its content), part of the checker version.
const CheckerVersion* = ServedTreesVersion & "+" & ContainerScanVersion & "+" &
  TraceFormatSrc.extractFilename
const ProgressEvery = 50_000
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
  var site, live, cacheDir, dropsPath, patternsPath, allowPath = ""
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
    of "--private-path-patterns": patternsPath = need(i)
    of "--private-path-allowlist": allowPath = need(i)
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
  # The private-path patterns are data, read now from their one file; a scan without
  # them would find no private path at all, so the run is refused instead.
  if patternsPath.len == 0:
    stderr.writeLine "blocktracer-served-trees: --private-path-patterns FILE is required"
    return 2
  let (privatePaths, patternsWhy) = loadPrivatePathPatterns(patternsPath)
  if patternsWhy.len > 0:
    stderr.writeLine "blocktracer-served-trees: the private-path patterns cannot be " &
      "used, so the run is refused: " & patternsWhy
    return 2
  # The upstream allow-list is data too, read now from its one file; a scan without it
  # would excuse nothing it could not read, so a missing or malformed list refuses the
  # run as the patterns do.
  if allowPath.len == 0:
    stderr.writeLine "blocktracer-served-trees: --private-path-allowlist FILE is required"
    return 2
  let (allow, allowWhy) = loadUpstreamAllowlist(allowPath)
  if allowWhy.len > 0:
    stderr.writeLine "blocktracer-served-trees: the upstream allow-list cannot be " &
      "used, so the run is refused: " & allowWhy
    return 2
  # A verdict reached under one set of patterns, or one allow-list, is never reused
  # under another.
  let checkerVersion = CheckerVersion & "+patterns:" & privatePaths.digest[0 ..< 16] &
    "+allow:" & allow.digest[0 ..< 16]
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
  allowed = allowedDrops(dropsDoc)

  # Every object of both trees, once.
  var objects = 0
  var traceDirs = initOrderedTable[string, seq[string]]()   # rel dir -> roots holding it
  var allContainers = initOrderedTable[string, string]()     # rel .ct path -> first root holding it
  var namedContainers = initHashSet[string]()
  var livePointers: seq[string]
  var factsFiles = initOrderedTable[string, string]()   # rel d/<chain>/tx/<shard>/<name>.json -> first root
  var traceCtDirs = initOrderedSet[string]()            # t/** dirs holding a trace.ct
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
      elif rel.startsWith("t/") and rel.endsWith("/trace.ct"):
        traceCtDirs.incl rel[0 ..< rel.len - "/trace.ct".len]
      if rel.startsWith("d/") and rel.endsWith(".json") and rel notin factsFiles:
        let parts = rel.split('/')
        if parts.len == 5 and parts[2] == "tx": factsFiles[rel] = r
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
                 "peakRssKiB": 0, "checkerVersion": checkerVersion}
  var perContainer = newJArray()
  var refsOfClass = initTable[string, ValueReferences]()
  var excused = 0

  # ── THE SITE'S REGISTRY, read once: how each chain writes its identifiers and which
  # recorder wrote its traces. Every key below is derived through `shards.txFactsPath`
  # from these rows, the function the producers write with, so no second copy of the
  # shard or case rule exists here.
  let siteRegRel = treeRegistryRel(site)
  let siteReg = (if siteRegRel.len > 0: readJsonAt([site], siteRegRel) else: nil)
  proc rowOf(chain: string): JsonNode =
    if siteReg != nil and siteReg.kind == JObject and siteReg{"chains"} != nil and
       siteReg{"chains"}.kind == JObject: siteReg{"chains"}{chain} else: nil
  proc recorderOf(chain: string): string =
    let row = rowOf(chain)
    if row != nil and row.kind == JObject: row{"recorder"}{"id"}.getStr else: ""
  proc keyOf(chain, tx: string): tuple[ok: bool, key, factsPath, why: string] =
    ## Where the producers key one transaction id of `chain`: its key form and its
    ## facts path, or why it has none (a chain the registry lacks, an encoding the
    ## shared derivation refuses, an id that is not an id of its chain).
    let row = rowOf(chain)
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
  var judgedOf = initTable[string, bool]()
  var syntheticOf = initTable[string, bool]()
  proc judgedChain(chain: string): bool =
    if chain notin judgedOf: judgedOf[chain] = rowOf(chain) != nil and chainJudgedBySourceDisplay(site, chain)
    judgedOf[chain]
  proc syntheticChain(chain: string): bool =
    if chain notin syntheticOf: syntheticOf[chain] = isSynthetic(roots, chain)
    syntheticOf[chain]

  proc decisionAllowsExcuse(chain, cls: string): string =
    ## Why the current decision forbids excusing a listed path of class `cls`, or
    ## `""`. AN ALLOW-LISTED PATH NEVER OVERRIDES A WITHHELD DECISION: where the
    ## source-display rule judges the chain, the class must be admitted
    ## (`admissionOf`, the one admission function); elsewhere a published
    ## withdrawal, or a pointer that cannot be read, forbids it too, and only a class
    ## with no pointer at all is left to the served facts alone.
    let judged = judgedChain(chain)
    let a = admissionOf(chain, cls, judged, syntheticChain(chain), read)
    if a.error.len > 0:
      return "the current decision of class " & cls & " cannot be formed: " & a.error
    if a.admitted: return ""
    if not judged and not read(sourcePointerPath(chain, cls)).found: return ""
    "the current decision withholds class " & cls & " (" & a.why & ")"

  proc txWithheldWhy(chain, tx: string, facts: JsonNode): string =
    ## Why nothing of transaction `tx` (its served facts `facts`) may be excused, or `""`.
    ## A TRANSACTION THE SERVED GENERATION WITHHOLDS (its txstate's `sourceWithheld`,
    ## Source-Resolution §4.4) shows nothing from debug data, so an allow-listed upstream
    ## path never makes its content pass. Where the rule judges the chain, a txstate
    ## that states nothing is withheld too; on a chain it does not judge, no transaction
    ## is withheld.
    if not judgedChain(chain): return ""
    let row = rowOf(chain)
    if row == nil: return "no client registry lists the chain, so its txstate cannot be read"
    var enc: ChainIdentifierEncoding
    try: enc = parseChainIdentifierEncoding(row)
    except CatchableError as e:
      return "the chain's identifier encoding cannot be read: " & e.msg
    let height = (if facts != nil and facts.kind == JObject: facts{"order"}{"height"}.getInt(-1) else: -1)
    let withheld = servedSourceWithheld(read, chain, tx, height, enc)
    if withheld.len == 0: return ""
    "transaction " & tx & " is withheld by the generation the chain will serve (" &
      withheld & "), and an upstream path never excuses a withheld transaction's content"

  proc excuseWhyNot(chain: string, manifest: JsonNode, names: seq[string]): string =
    ## Whether the allow-list entries `names` excuse a finding in a container of the
    ## trace whose manifest is `manifest`: `""` when they do, else why not.
    ## FAIL-CLOSED: the manifest names the container and states `chain` and `tx`; the
    ## tx derives a key; the served facts at the path it derives parse; their
    ## `native.replay` holds for every entry (`replayExcuseWhyNot`); and the current
    ## decision withholds none of the entries' classes (`decisionAllowsExcuse`).
    if manifest == nil or manifest.kind != JObject:
      return "no manifest names this container"
    if manifest{"chain"}.getStr != chain or manifest{"tx"}.getStr.len == 0:
      return "the trace's manifest.json states no chain and tx"
    let k = keyOf(chain, manifest{"tx"}.getStr)
    if not k.ok: return "the trace's chain and tx cannot be keyed: " & k.why
    var holder = ""
    for r in roots:
      if fileExists(r / k.factsPath):
        holder = r
        break
    if holder.len == 0:
      return "the tree serves no transaction facts for the trace's tx (" & k.factsPath & ")"
    let f = readJsonAt([holder], k.factsPath)
    if f == nil or f.kind != JObject:
      return k.factsPath & " does not parse as a JSON object"
    var es: seq[UpstreamEntry]
    for n in names:
      let (found, e) = allow.entryNamed(n)
      if not found: return "the allow-list has no entry " & n
      es.add e
    let why = replayExcuseWhyNot(f{"native"}{"replay"}, k.factsPath, es)
    if why.len > 0: return why
    let withheld = txWithheldWhy(chain, manifest{"tx"}.getStr, f)
    if withheld.len > 0: return withheld
    for e in es:
      let d = decisionAllowsExcuse(chain, e.contractClassId)
      if d.len > 0: return d
    ""

  proc privateVerdict(facts: ContainerFacts): seq[JsonNode] =
    ## The private-path findings of one decoded container, as verdict entries; an
    ## excusable one carries the entries that could excuse it.
    for sf in privatePathFindings(facts, privatePaths, allow):
      var v = %*{"check": "private-path", "member": sf.member, "what": sf.what}
      if sf.excuse.len > 0: v["excuse"] = %sf.excuse
      result.add v

  proc reportPrivate(chain, crel: string, v: JsonNode, manifest: JsonNode,
                     unkeyedWhy = "") =
    ## One private-path verdict entry of the container `crel`: excused (counted) when
    ## its allow-list entries excuse it here (`excuseWhyNot`), else a finding.
    let what = v{"member"}.getStr & ": " & v{"what"}.getStr
    var names: seq[string]
    for n in v{"excuse"}.getElems: names.add n.getStr
    if names.len == 0:
      fail("private-path", chain, crel, what)
      return
    let why = (if unkeyedWhy.len > 0: unkeyedWhy else: excuseWhyNot(chain, manifest, names))
    if why.len == 0:
      inc excused
      return
    fail("private-path", chain, crel, what & "; the allow-listed upstream path (" &
      names.join(", ") & ") is not excused here: " & why)

  # ── EVERY CONTAINER OF A CHAIN THE SOURCE-DISPLAY RULE DOES NOT JUDGE (Source-
  # Resolution §4.4, "every served container is judged"). No class of such a chain is
  # withheld, so no debug data is; but the container is still decoded in full (one
  # that does not decode fails) and every text it carries is matched against the
  # private-path patterns (`privatePathFindings`), fail-closed.
  proc scanUnjudgedChain(chain: string) =
    for d, _ in traceDirs:
      let m = readJsonAt(roots, d / "manifest.json")
      if m == nil:
        fail("container", chain, d / "manifest.json", "cannot be read")
        continue
      if m{"chain"}.getStr != chain: continue
      stats["traces"] = %(stats["traces"].getInt + 1)
      let c = m{"container"}
      if c == nil or c.kind != JObject: continue
      let crel = d / c{"file"}.getStr("trace.ct")
      var holder = ""
      for r in roots:
        if fileExists(r / crel):
          holder = r
          break
      # A container neither tree holds fails for every trace (`traceManifestFindings`).
      if holder.len == 0: continue
      stats["containers"] = %(stats["containers"].getInt + 1)
      var raw = readFile(holder / crel)
      stats["containerBytes"] = %(stats["containerBytes"].getInt + raw.len)
      let parsed = parseContainerEncoding(c{"encoding"}.getStr(""))
      if not parsed.ok:
        fail("container", chain, crel, "undecodable: " & parsed.why)
        continue
      if parsed.enc != ceIdentity:
        let dec = decodeContainer(raw, parsed.enc)
        if not dec.ok:
          fail("container", chain, crel, "undecodable: " & dec.why)
          continue
        raw = dec.data
      let facts = decodeContainerFacts(raw)
      stats["scanned"] = %(stats["scanned"].getInt + 1)
      if facts.isErr:
        fail("container", chain, crel, "undecodable: " & facts.error)
        continue
      for v in privateVerdict(facts.get): reportPrivate(chain, crel, v, m)

  # ── EVERY CONTAINER OF ONE CHAIN, in either tree: decoded in full and judged against
  # the current decision for its transaction's classes (see the module comment).
  proc scanChain(chain: string, synthetic: bool, enc: ChainIdentifierEncoding,
                 recorderId: string) =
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
      # A container neither tree holds fails for every trace (`traceManifestFindings`).
      if holder.len == 0: continue
      stats["containers"] = %(stats["containers"].getInt + 1)
      let tx = m{"tx"}.getStr
      # The transaction's classes and the address each ran at, from the facts at the
      # path the producers write them (`txFactsPath`, through `keyOf`).
      let k = keyOf(chain, tx)
      if not k.ok:
        fail("container", chain, crel, "its transaction cannot be keyed (" & k.why &
          "), so its classes cannot be judged")
        continue
      let txRel = k.factsPath
      let txObj = readJsonAt(roots, txRel)
      if txObj == nil:
        fail("container", chain, crel, "its transaction object " & txRel &
          " cannot be read, so its classes cannot be judged")
        continue
      var subject = ScanSubject(txHash: tx, recorderId: recorderId,
        privatePaths: privatePaths, classOfAddress: initTable[string, string](),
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
      # The address map is part of the key too: which class each address ran is what
      # attributes a call and its steps, so a verdict reached under another map is
      # never reused.
      var addrLines: seq[string]
      for ad, cls in subject.classOfAddress: addrLines.add ad & "\t" & cls
      addrLines.sort()
      let addrDigest = sha256Hex(addrLines.join("\n"))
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
        fail("container", chain, crel, "the current decision of chain '" & chain &
          "' for its classes cannot be formed: " &
          (if decision.error.len > 0: decision.error else: decisionError))
        continue
      let stored = readFile(holder / crel)
      stats["containerBytes"] = %(stats["containerBytes"].getInt + stored.len)
      let storedHash = "sha256:" & sha256Hex(stored)
      let key = sha256Hex(storedHash & "\n" & decision.id & "\n" & checkerVersion & "\n" &
                          refDigest & "\n" & addrDigest)
      let cachePath = (if cacheDir.len > 0: cacheDir / key[0 .. 1] / key & ".json" else: "")
      var verdict: JsonNode = nil
      if cachePath.len > 0 and fileExists(cachePath):
        try:
          let cached = parseJson(readFile(cachePath))
          # Reused only when all five parts of the key are the ones in hand.
          if cached{"containerHash"}.getStr == storedHash and
             cached{"displayDecisionId"}.getStr == decision.id and
             cached{"checkerVersion"}.getStr == checkerVersion and
             cached{"referencesDigest"}.getStr == refDigest and
             cached{"addressMapDigest"}.getStr == addrDigest and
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
            for v in privateVerdict(facts.get): verdict.add v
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
            "displayDecisionId": decision.id, "checkerVersion": checkerVersion,
            "referencesDigest": refDigest, "addressMapDigest": addrDigest,
            "findings": verdict}))
          moveFile(tmp, cachePath)
      for v in verdict:
        if v{"check"}.getStr == "private-path":
          reportPrivate(chain, crel, v, m)
          continue
        fail(if v{"member"}.getStr == "container": "container" else: "withheld-debug-data",
             chain, crel, v{"member"}.getStr & ": " & v{"what"}.getStr)

  for chain in chains:
    let judged = chainJudgedBySourceDisplay(site, chain)
    let synthetic = isSynthetic(roots, chain)
    # ── The deploy-time pointer check, over the origin as the upload leaves it.
    try:
      discard checkServedPointers(store, site, chain)
    except CatchableError as e:
      fail("served-pointers", chain, "src/" & chain, e.msg)
    if not judged:
      scanUnjudgedChain(chain)
      continue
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
    for d in droppedClassFindings(chain, before, synthetic, read, allowed):
      fail("drop", chain, d.where, d.what)

    # ── Every container of the chain, in either tree.
    scanChain(chain, synthetic, enc, recorderId)

  # ── EVERY CONTAINER WHOSE MANIFEST NAMES A CHAIN THIS RUN WAS NOT GIVEN. A served
  # container is judged whatever chain its manifest names, so neither the single-chain
  # form (`--chain C`) nor a chain missing from the registry lets one go unscanned:
  #
  # * a chain the site's registry carries is judged by its own rule, decision and
  #   registry row, exactly as if it had been given (a chain the source-display rule
  #   does not judge has every container decoded and matched against the
  #   private-path patterns, `scanUnjudgedChain`); a row that cannot be read, or a
  #   decision that cannot be formed, fails naming the chain;
  # * a chain the registry does not carry cannot be judged at all: each of its
  #   containers fails, naming the chain, and is still decoded and judged as a
  #   transaction that shows no class, so the finding says what it carries.
  var otherChains: seq[string]
  var otherDirs = initOrderedTable[string, seq[string]]()   # chain -> trace dirs
  for d, _ in traceDirs:
    let m = readJsonAt(roots, d / "manifest.json")
    if m == nil or m.kind != JObject: continue
    let x = m{"chain"}.getStr
    if x in chains: continue
    if x notin otherChains: otherChains.add x
    otherDirs.mgetOrPut(x, @[]).add d
  for x in otherChains:
    let row = rowOf(x)
    if row != nil:
      if not chainJudgedBySourceDisplay(site, x):
        scanUnjudgedChain(x)
        continue
      var enc: ChainIdentifierEncoding
      try: enc = parseChainIdentifierEncoding(row)
      except ValueError as e:
        fail("registry", x, siteRegRel, "a served container names chain '" & x &
          "', whose registry row cannot be read, so it cannot be judged: " & e.msg)
        continue
      scanChain(x, isSynthetic(roots, x), enc, row{"recorder"}{"id"}.getStr)
      continue
    for d in otherDirs[x]:
      let m = readJsonAt(roots, d / "manifest.json")
      let c = m{"container"}
      if c == nil or c.kind != JObject: continue
      let crel = d / c{"file"}.getStr("trace.ct")
      var holder = ""
      for r in roots:
        if fileExists(r / crel):
          holder = r
          break
      fail("container", x, crel, "its manifest names chain '" & x & "', which is not " &
        "in the client registry, so its classes cannot be judged")
      if holder.len == 0: continue
      stats["containers"] = %(stats["containers"].getInt + 1)
      var raw = readFile(holder / crel)
      let parsed = parseContainerEncoding(c{"encoding"}.getStr(""))
      if not parsed.ok:
        fail("container", x, crel, "undecodable: " & parsed.why)
        continue
      if parsed.enc != ceIdentity:
        let dec = decodeContainer(raw, parsed.enc)
        if not dec.ok:
          fail("container", x, crel, "undecodable: " & dec.why)
          continue
        raw = dec.data
      let facts = decodeContainerFacts(raw)
      if facts.isErr:
        fail("container", x, crel, "undecodable: " & facts.error)
        continue
      let subject = ScanSubject(privatePaths: privatePaths,
        classOfAddress: initTable[string, string](),
        shown: initHashSet[string](), withheld: initHashSet[string]())
      for sf in withheldDebugFindings(facts.get, subject):
        fail("withheld-debug-data", x, crel, sf.member & ": " & sf.what)
      for v in privateVerdict(facts.get):
        reportPrivate(x, crel, v, m, "its chain is not in the client registry")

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
    let subject = ScanSubject(privatePaths: privatePaths,
      classOfAddress: initTable[string, string](),
      shown: initHashSet[string](), withheld: initHashSet[string]())
    for sf in withheldDebugFindings(facts.get, subject):
      fail("withheld-debug-data", "", rel, sf.member & ": " & sf.what)
    for v in privateVerdict(facts.get):
      reportPrivate("", rel, v, nil, "no manifest names this container")
  stats["orphanContainers"] = %orphans

  # ── EVERY TRACE IS TIED TO A CHAIN AND A TX (`traceManifestFindings`). A trace
  # directory's manifest is how its container is tied to a chain and a transaction:
  # every check above and below that reads served facts for a trace reads them
  # through it. So every trace directory under `t/` (one holding a `manifest.json` or
  # a `trace.ct`) must hold a manifest that parses as an object and states a
  # non-empty `chain` and `tx`, that pair must derive a key (`keyOf`: the chain is in
  # the client registry, its row declares an encoding the shared derivation reads,
  # and the tx is well formed in it), and the manifest must name its container
  # (`container.file`, default `trace.ct`) as a plain name the directory holds — for
  # every trace, whatever its transaction: a manifest whose container is not there
  # serves a trace whose bytes are missing, and no check can judge bytes that are not
  # there. A trace that states neither, or whose tx cannot be keyed, would escape every
  # per-transaction judgement.
  proc traceManifestFindings() =
    var dirs = initOrderedSet[string]()
    for d, _ in traceDirs: dirs.incl d
    for d in traceCtDirs: dirs.incl d
    for d in dirs:
      let at = d / "manifest.json"
      var present = false
      for r in roots:
        if fileExists(r / at): present = true
      if not present:
        fail("trace-manifest", "", at, "is missing, so the trace is tied to no chain and transaction")
        continue
      let m = readJsonAt(roots, at)
      if m == nil or m.kind != JObject:
        fail("trace-manifest", "", at, "does not parse as a JSON object, so the trace is " &
          "tied to no chain and transaction")
        continue
      var stated = true
      for k in ["chain", "tx"]:
        if m{k} == nil or m{k}.kind != JString or m{k}.getStr.len == 0:
          fail("trace-manifest", m{"chain"}.getStr, at, "states no " & k &
            ", so no served facts can be judged against the trace")
          stated = false
      let chain = m{"chain"}.getStr
      let c = m{"container"}
      if c == nil or c.kind != JObject:
        fail("trace-manifest", chain, at, "names no container object")
      else:
        let cf = c{"file"}
        let cfile = (if cf == nil: "trace.ct" elif cf.kind == JString: cf.getStr else: "")
        if cfile.len == 0 or '/' in cfile or '\\' in cfile or cfile == "." or cfile == "..":
          fail("trace-manifest", chain, at, "names a container outside its trace directory")
        else:
          var held = false
          for r in roots:
            if fileExists(r / d / cfile): held = true
          if not held:
            fail("trace-manifest", chain, at, "names the container " & cfile &
              ", which the trace directory does not hold in either tree")
      if not stated: continue
      let k = keyOf(chain, m{"tx"}.getStr)
      if not k.ok:
        fail("trace-manifest", chain, at, "its chain and tx cannot be keyed (" & k.why &
          "), so no served facts can be judged against the trace")
  traceManifestFindings()

  # ── EVERY FACTS OBJECT IS WHERE IT IS KEYED (`txFactsLayoutFindings`). A served
  # transaction-facts object `d/<chain>/tx/<shard>/<name>.json` sits where the
  # producers write it: exactly `shards.txFactsPath` of its tx (`keyOf`), the shard
  # derived from the tx and the name its key form. One elsewhere is an object no
  # reader looks up, and one the per-transaction checks would key wrongly.
  proc txFactsLayoutFindings() =
    for rel, _ in factsFiles:
      let parts = rel.split('/')
      let chain = parts[1]
      let k = keyOf(chain, parts[4].changeFileExt(""))
      if not k.ok:
        fail("tx-facts", chain, rel, "where it belongs cannot be derived: " & k.why)
      elif k.factsPath != rel:
        let want = k.factsPath.split('/')
        fail("tx-facts", chain, rel,
          (if want.len == 5 and want[4] != parts[4]: "is not named by the tx's key form (" & want[4] & ")"
           else: "sits in shard " & parts[3] & ", and its tx derives shard " &
             (if want.len == 5: want[3] else: k.factsPath)))
  txFactsLayoutFindings()

  # Every trace by the (chain, tx in key form) its manifest states, for the two
  # per-transaction checks below. A tx that cannot be keyed is held as spelled (and
  # has already failed above).
  var tracesOf = initOrderedTable[string, seq[tuple[dir: string, manifest: JsonNode]]]()
  for d, _ in traceDirs:
    let m = readJsonAt(roots, d / "manifest.json")
    if m == nil or m.kind != JObject or m{"chain"}.getStr.len == 0 or m{"tx"}.getStr.len == 0:
      continue
    let chain = m{"chain"}.getStr
    let k = keyOf(chain, m{"tx"}.getStr)
    tracesOf.mgetOrPut(chain & "\0" & (if k.ok: k.key else: m{"tx"}.getStr), @[]).add (d, m)

  # ── A WITHHELD EXECUTION SHOWS NO SOURCE (`executedClassFindings`). Served facts
  # withhold a transaction's source when `native.replay.sourceWithheld` is set, or any
  # `native.replay.artifacts[].bindingRefusal` is (any value but absent, `false` or
  # `null` sets them). For such a transaction, in the trees as the upload leaves them:
  #
  # * a `bindingRefusal` without `sourceWithheld` fails (the two must agree), and
  #   `native.replay.sourceLevel` set fails (a source-level claim);
  # * the facts name no source path: any `native.replay.artifacts[i].sources` that is
  #   not absent, `null` or empty fails, a listed upstream path included;
  # * every trace whose manifest states that chain and tx (the tx in key form): a
  #   non-empty `sourceBundles` fails; `execution.sourceLevel` set fails; a
  #   `positions.json` that does not state `positioned: 0` with no `paths` fails;
  # * that trace's OWN container and every other container in its trace directory,
  #   named by the manifest or not, as decoded: a path-table entry other than the
  #   recorder's own path for the transaction (`recorderOwnPath`), a function name
  #   other than one the recorder writes itself (`isRecorderFrameName`), or any source
  #   view fails, and so does a container that does not decode;
  # * that trace's `calltrace.json` and `instructions.json`: a frame name the
  #   recorder does not write, or a source-placing key (`SourceKeys`) with a value
  #   other than `null`, fails (the listing's own `path` must be the recorder's own
  #   path); either file that does not parse fails;
  # * each refused class's pointer `src/<chain>/<contractClassId>/current.json`
  #   naming a bundle fails;
  # * the facts, those manifests, positions, call traces and listings, and every
  #   bundle named above that the trees hold: a `debug_symbols` or `file_map` key at
  #   any depth fails.
  #
  # Facts that do not parse fail, since whether they withhold cannot be read.
  const DebugKeys = ["debug_symbols", "file_map"]
  const SourceKeys = ["path", "paths", "line", "lines", "column", "file", "files", "source",
    "sources", "sourceView", "sourceViews", "srcview", "srcviews", "sourceText"]
  proc isSet(n: JsonNode): bool =
    n != nil and n.kind != JNull and not (n.kind == JBool and not n.getBool)
  proc deepKey(n: JsonNode, keys: openArray[string], at = ""): string =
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
  proc deepKeysSet(n: JsonNode, keys: openArray[string], at: string, acc: var seq[string]) =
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
  proc nearestTraceDir(crel: string): string =
    var d = crel.parentDir.replace('\\', '/')
    while d.len > 0 and d != "." and d notin traceDirs: d = d.parentDir.replace('\\', '/')
    (if d in traceDirs: d else: "")
  var containersOfDir = initTable[string, seq[string]]()
  for crel, _ in allContainers:
    let d = nearestTraceDir(crel)
    if d.len > 0: containersOfDir.mgetOrPut(d, @[]).add crel
  proc existsAny(rel: string): bool =
    for r in roots:
      if fileExists(r / rel): return true
    false

  proc executedClassFindings() =
    for rel, holder in factsFiles:
      let chain = rel.split('/')[1]
      let f = readJsonAt([holder], rel)
      if f == nil or f.kind != JObject:
        fail("executed-class", chain, rel, "does not parse as a JSON object, so whether it " &
          "withholds the transaction's source cannot be read")
        continue
      let replay = f{"native"}{"replay"}
      if replay == nil or replay.kind != JObject: continue
      let arts = replay{"artifacts"}
      var refusedAt: seq[int]
      if arts != nil and arts.kind == JArray:
        for i, a in arts.getElems:
          if a.kind == JObject and isSet(a{"bindingRefusal"}): refusedAt.add i
      let withheld = isSet(replay{"sourceWithheld"})
      if not withheld and refusedAt.len == 0: continue
      let why = (if withheld: "native.replay.sourceWithheld is set"
                 else: "native.replay.artifacts[" & $refusedAt[0] & "].bindingRefusal is set")
      if not withheld:
        fail("executed-class", chain, rel, "native.replay.artifacts[" & refusedAt.join(", ") &
          "].bindingRefusal is set and native.replay.sourceWithheld is not")
      if isSet(replay{"sourceLevel"}):
        fail("executed-class", chain, rel, "claims native.replay.sourceLevel while " & why)
      proc shows(at, what: string) =
        fail("executed-class", chain, at, what & " for a transaction whose facts withhold source (" & why & ")")
      proc debugIn(at: string, n: JsonNode) =
        let k = deepKey(n, DebugKeys)
        if k.len > 0:
          fail("executed-class", chain, at, "carries " & k & " for a transaction whose facts " &
            "withhold source (" & rel & ": " & why & ")")
      debugIn(rel, f)
      # The facts themselves name no source path: every artifact's `sources` is absent,
      # null or empty. A listed upstream path is no exception here.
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
            fail("executed-class", chain, rel, "names " & $n & " source path(s) in " &
              "native.replay.artifacts[" & $i & "].sources while " & why)
      proc bundleFile(bundleRel: string) =
        # Only a path inside the tree: no absolute path, no `..` segment.
        if bundleRel.len == 0 or bundleRel.startsWith("/") or ".." in bundleRel.split('/'): return
        if not existsAny(bundleRel): return
        let b = readJsonAt(roots, bundleRel)
        if b != nil: debugIn(bundleRel, b)
      let txKey = keyOf(chain, rel.split('/')[4].changeFileExt(""))
      let tk = chain & "\0" & (if txKey.ok: txKey.key else: rel.split('/')[4].changeFileExt(""))
      let recorderId = recorderOf(chain)
      for (dir, manifest) in tracesOf.getOrDefault(tk):
        let at = dir / "manifest.json"
        let sb = manifest{"sourceBundles"}
        if sb != nil and sb.kind == JObject and sb.len > 0:
          shows(at, "names " & $sb.len & " source bundle(s)")
          for codeHash, id in sb:
            if id.kind == JString and ':' in id.getStr and '/' notin codeHash:
              bundleFile(sourceBundleObjectPath(chain, codeHash, id.getStr))
        if isSet(manifest{"execution"}{"sourceLevel"}):
          shows(at, "claims execution.sourceLevel")
        debugIn(at, manifest)
        let posRel = dir / "positions.json"
        if existsAny(posRel):
          let p = readJsonAt(roots, posRel)
          let none = p != nil and p.kind == JObject and p{"positioned"} != nil and
            p{"positioned"}.kind == JInt and p{"positioned"}.getInt == 0 and
            (p{"paths"} == nil or p{"paths"}.kind != JArray or p{"paths"}.len == 0)
          if not none: shows(posRel, "serves source positions")
          if p != nil: debugIn(posRel, p)
        # The trace's own container, and every other container its directory holds.
        let own = recorderOwnPath(recorderId, manifest{"tx"}.getStr)
        proc judgeContainer(crel: string, encoding: string) =
          var holderC = ""
          for r in roots:
            if fileExists(r / crel):
              holderC = r
              break
          var raw = readFile(holderC / crel)
          let parsed = parseContainerEncoding(encoding)
          var decodeWhy = ""
          if not parsed.ok: decodeWhy = parsed.why
          elif parsed.enc != ceIdentity:
            let dec = decodeContainer(raw, parsed.enc)
            if dec.ok: raw = dec.data else: decodeWhy = dec.why
          if decodeWhy.len == 0:
            let cf = decodeContainerFacts(raw)
            if cf.isErr: decodeWhy = cf.error
            else:
              var paths = 0
              for p in cf.get.paths:
                if own.len == 0 or p.toLowerAscii != own: inc paths
              if paths > 0: shows(crel, "its path table holds " & $paths & " source path(s)")
              var funcs = 0
              for n in cf.get.functions:
                if not isRecorderFrameName(n): inc funcs
              if funcs > 0:
                shows(crel, "its function table holds " & $funcs & " source-level function name(s)")
              if cf.get.sourceViewTexts.len > 0:
                shows(crel, "it carries " & $cf.get.sourceViewTexts.len & " source view(s)")
          if decodeWhy.len > 0:
            shows(crel, "was not decoded (" & decodeWhy & "), so what it shows cannot be judged")
        let c = manifest{"container"}
        var named = ""
        if c != nil and c.kind == JObject:
          let cf = c{"file"}
          let cfile = (if cf == nil: "trace.ct" elif cf.kind == JString: cf.getStr else: "")
          if cfile.len > 0 and '/' notin cfile and '\\' notin cfile and cfile != "." and
             cfile != ".." and existsAny(dir / cfile):
            named = dir / cfile
            judgeContainer(named, c{"encoding"}.getStr(""))
        for crel in containersOfDir.getOrDefault(dir):
          if crel != named: judgeContainer(crel, "")
        # The call trace and the instruction listing beside it.
        for side in ["calltrace.json", "instructions.json"]:
          let sRel = dir / side
          if not existsAny(sRel): continue
          let j = readJsonAt(roots, sRel)
          if j == nil or j.kind != JObject:
            shows(sRel, "does not parse as a JSON object, so what it shows cannot be read")
            continue
          debugIn(sRel, j)
          if side == "calltrace.json" and j{"frame"} != nil and j{"frame"}.kind == JArray:
            var named = 0
            for fr in j{"frame"}.getElems:
              if not (fr.kind == JObject and fr{"name"} != nil and fr{"name"}.kind == JString and
                      isRecorderFrameName(fr{"name"}.getStr)):
                inc named
            if named > 0: shows(sRel, "holds " & $named & " frame(s) with a source-level function name")
          var keys: seq[string]
          deepKeysSet(j, SourceKeys, "", keys)
          if side == "instructions.json" and "path" in keys:
            keys.keepItIf(it != "path")
            let p = j{"path"}
            if p == nil or p.kind != JString or own.len == 0 or p.getStr.toLowerAscii != own:
              shows(sRel, "names a path other than the transaction's own instruction path")
          if keys.len > 0:
            shows(sRel, "places " & $keys.len & " item(s) in source (" &
              keys[0 ..< min(3, keys.len)].join(", ") & (if keys.len > 3: ", …" else: "") & ")")
      for i in refusedAt:
        let cls = arts[i]{"contractClassId"}.getStr
        if cls.len == 0 or '/' in cls: continue
        let ptrRel = sourcePointerPath(chain, cls)
        if not existsAny(ptrRel): continue
        let pj = readJsonAt(roots, ptrRel)
        if pj == nil or pj.kind != JObject: continue   # the served-pointer check reports it
        if isSet(pj{"bundle"}) or isSet(pj{"sourceBundleId"}):
          fail("executed-class", chain, ptrRel, "names a source bundle for a class whose " &
            "binding the transaction refuses (" & rel & ")")
        bundleFile(pj{"bundle"}.getStr)
  executedClassFindings()

  # ── NO PRIVATE PATH IN THE FACTS (`factsPrivatePathFindings`). Every string of every
  # served facts object, keys included and at any depth
  # (`native.replay.artifacts[].sources` among them), is matched against the
  # private-path patterns. The one exception is the allow-list's, per path: a string
  # under `native.replay.artifacts[i].sources` that EQUALS a listed path of an entry
  # whose class `artifacts[i]` resolves (`upstream_paths.resolvesTo`), and whose class
  # the current decision does not withhold (`decisionAllowsExcuse`). A finding names
  # the pattern and the field, never the text. Facts that do not parse are the
  # previous check's finding.
  proc factsPrivatePathFindings() =
    for rel, holder in factsFiles:
      let chain = rel.split('/')[1]
      let f = readJsonAt([holder], rel)
      if f == nil or f.kind != JObject: continue
      let arts = f{"native"}{"replay"}{"artifacts"}
      # The facts' name is the transaction's key form (`txFactsPath`).
      let withheld = txWithheldWhy(chain, rel.extractFilename.changeFileExt(""), f)
      proc excusing(i: int, text: string): bool =
        if withheld.len > 0: return false
        if arts == nil or arts.kind != JArray or i < 0 or i >= arts.len: return false
        for e in allow.entries:
          if text in e.paths and resolvesTo(arts[i], e) and
             decisionAllowsExcuse(chain, e.contractClassId).len == 0:
            return true
        false
      proc visit(n: JsonNode, at: string, under: int) =
        proc judge(text, where: string) =
          let shape = privatePathShape(text, privatePaths)
          if shape.len == 0: return
          if under >= 0 and excusing(under, text):
            inc excused
            return
          fail("private-path", chain, rel, where & " holds a private-path-shaped text (" & shape & ")")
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
  factsPrivatePathFindings()

  stats["excused"] = %excused
  stats["objects"] = %objects
  stats["peakRssKiB"] = %vmHwmKiB()
  # THE BYTES THIS RUN JUDGED, for the verdict the publish is bound to
  # (`publisher.containerScanVerdictFindings`): every container of either tree, as the
  # origin serves it once the upload lands (the site's copy where both hold one), and
  # the patterns and allow-list the run used.
  var served = newJObject()
  for rel, holder in allContainers:
    try: served[rel] = %containerDigest(readFile(holder / rel))
    except CatchableError as e:
      fail("container", "", rel, "cannot be read to record its digest: " & e.msg)
  var fs = newJArray()
  findings.sort(proc (a, b: Finding): int = cmp(a.chain & a.obj & a.what, b.chain & b.obj & b.what))
  for f in findings:
    fs.add %*{"check": f.check, "chain": f.chain, "object": f.obj, "what": f.what}
  echo $(%*{"findings": fs, "stats": stats, "containers": perContainer,
            "servedContainers": served,
            "privatePathPatternsSha256": privatePaths.digest,
            "privatePathAllowlistSha256": allow.digest})
  if findings.len > 0: 1 else: 0

when isMainModule:
  quit(main())
