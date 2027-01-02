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
## * EVERY FOLDER of either tree can be listed; one that cannot be is refused by its name;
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
##   patterns matches. A bundle kept for a withheld class that cannot be read, or is no
##   bundle with sources, fails by its own name (`addSourceBundle`). A verdict is cached under (container hash,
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
import blocktracer/contract/[sha256, identifier_encoding, shards, container_encoding, trace_record]
import blocktracer/publish/[folder_listing, objectstore, publisher, encoding]
import blocktracer/verify/[checker_version, container_scan, private_paths, upstream_paths, served_trace_rules,
                           served_facts_rules]

const ProgressEvery = 50_000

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

type BundleReferences = tuple[refs: ValueReferences, unusable: seq[tuple[obj, what: string]]]

proc bundleReferences(roots: openArray[string], chain, cls: string): BundleReferences =
  ## What the trees know of a class's debug data from its source bundles: every
  ## bundle object either tree holds under `src/<chain>/<class>/` (the pointer,
  ## `current.json`, is not one), whatever the pointer says now, as `addSourceBundle` reads
  ## it. Both copies of one that both trees hold are read, because the upload leaves a
  ## stored bundle in place. Each copy that `addSourceBundle` refuses, or that cannot be
  ## read, is named.
  let prefix = "src/" & chain & "/" & cls & "/"
  var lines = initHashSet[string]()
  for i, root in roots:
    if root.len == 0: continue
    let held = newLocalObjectStore(root)
    let copy = (if i == 0: " (the site's copy)" else: " (the served copy)")
    var keys: seq[string]
    try: keys = held.list(prefix)
    except ObjectListError: result.unusable.add (prefix, UnlistableBundles & copy)
    for key in keys:
      if not key.endsWith(".json") or key == prefix & "current.json": continue
      let (data, outcome) = held.fetch(key)
      let refused = (if outcome != foFound: "cannot be read"
                     else: result.refs.addSourceBundle(lines, data))
      if refused.len > 0:
        result.unusable.add (key, unusableBundle(refused) & copy)
  for l in lines: result.refs.sourceLines.add l
  result.refs.paths.sort()
  result.refs.sourceLines.sort()
  result.unusable.sort()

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
  let checkerVersion = checkerVersionUnder(privatePaths.digest, allow.digest)
  let roots = @[site, live]
  let read = fileReader(roots)
  let servedObject: ServedObjectRead = proc (rel: string): tuple[present: bool, node: JsonNode] =
    ## An object as the origin serves it once the upload lands: the site's, else the live copy's.
    for r in roots:
      if fileExists(r / rel): return (true, readJsonAt([r], rel))
    (false, nil)
  var findings: seq[Finding]
  proc fail(check, chain, obj, what: string) =
    findings.add Finding(check: check, chain: chain, obj: obj, what: what)
  var alreadyServed: seq[Finding]
  let ownOrigin = live.len > 0 and sameFile(site, live)
  proc failSide(check, chain, obj, what: string) =
    ## A finding about a trace's side file. One the origin already serves, which the site
    ## does not carry or carries with the same bytes, is reported beside the findings and
    ## does not fail the check: refusing the upload would not take it away, and would stop
    ## every later one (`publisher.ContainerScanReport`).
    ## A site checked against itself (a deploy that is its own origin) serves nothing yet.
    let kept = not ownOrigin and live.len > 0 and fileExists(live / obj) and
      (not fileExists(site / obj) or
       (try: readFile(site / obj) == readFile(live / obj) except CatchableError: false))
    if kept: alreadyServed.add Finding(check: check, chain: chain, obj: obj, what: what)
    else: fail(check, chain, obj, what)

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
  var unknownTraceFiles = initOrderedSet[string]()      # t/** files of no known kind
  var sideFileDirs = initOrderedTable[string, seq[string]]()  # t/** dir holding a side file -> roots
  let started = getMonoTime()
  for i, r in roots:
    var unlisted: seq[string]
    for rel in filesBelow(r, unlisted):
      inc objects
      if objects mod ProgressEvery == 0:
        stderr.writeLine "served-trees: " & $objects & " objects walked, " &
          $traceDirs.len & " trace directories, " &
          $((getMonoTime() - started).inMilliseconds) & " ms"
      if rel.endsWith(".ct") and rel notin allContainers:
        allContainers[rel] = r
      if rel.startsWith("t/") and rel.endsWith("/manifest.json"):
        let d = rel[0 ..< rel.len - "/manifest.json".len]
        traceDirs.mgetOrPut(d, @[]).add r
      elif rel.startsWith("t/") and rel.endsWith("/trace.ct"):
        traceCtDirs.incl rel[0 ..< rel.len - "/trace.ct".len]
      if rel.startsWith("t/") and traceFileKind(rel) == tfUnknown: unknownTraceFiles.incl rel
      elif rel.startsWith("t/") and rel.extractFilename in TraceJsonFiles:
        let d = rel.parentDir.replace('\\', '/')
        if r notin sideFileDirs.getOrDefault(d): sideFileDirs.mgetOrPut(d, @[]).add r
      if rel.startsWith("d/") and rel.endsWith(".json") and rel notin factsFiles:
        let parts = rel.split('/')
        if parts.len == 5 and parts[2] == "tx": factsFiles[rel] = r
      elif r == live and rel.startsWith("src/") and rel.endsWith("/current.json"):
        livePointers.add rel
    for folder in unlisted:
      fail("tree", "", (if folder.len > 0: folder else: ".") & "/",
           "cannot be listed, so what it holds is not judged" &
           (if i == 0: " (the site's copy)" else: " (the served copy)"))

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
  var refsOfClass = initTable[string, BundleReferences]()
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
  proc keyOf(chain, tx: string): TxKey =
    ## Where the producers key one transaction id of `chain`: its key form and its
    ## facts path, or why it has none (a chain the registry lacks, an encoding the
    ## shared derivation refuses, an id that is not an id of its chain).
    txKeyOf(rowOf(chain), chain, tx)
  var judgedOf = initTable[string, bool]()
  var syntheticOf = initTable[string, bool]()
  proc judgedChain(chain: string): bool =
    if chain notin judgedOf: judgedOf[chain] = rowOf(chain) != nil and chainJudgedBySourceDisplay(site, chain)
    judgedOf[chain]
  proc syntheticChain(chain: string): bool =
    if chain notin syntheticOf: syntheticOf[chain] = isSynthetic(roots, chain)
    syntheticOf[chain]

  var ownVersions = initTable[string, tuple[versionOf: Table[string, string], error: string]]()
  proc replayRecord(chain, tx: string): tuple[rel: string, node: JsonNode, error: string] =
    ## The trace record that adds to the facts of `tx` in the served generation
    ## (`contract/trace_record`), or a nil node. Every rule below that judges a transaction by
    ## its facts reads them with that record, as every reader of the site does.
    let row = rowOf(chain)
    if row == nil: return
    if chain notin ownVersions: ownVersions[chain] = ownTraceVersions(read, chain)
    try: servedReplayRecord(read, ownVersions[chain], chain, tx, parseChainIdentifierEncoding(row))
    except CatchableError as e: ("", nil, "the chain's identifier encoding cannot be read: " & e.msg)

  var heldVersions = initTable[string, seq[string]]()
  proc ownVersionsHeld(chain: string): seq[string] =
    ## The record versions of single transactions that either tree holds, in a fixed order.
    if chain notin heldVersions:
      var vs: seq[string]
      for r in roots:
        if r.len == 0: continue
        for kind, p in walkDir(r / "d" / chain / "ts", relative = true):
          if kind == pcDir and p.startsWith(OwnVersionPrefix) and p notin vs: vs.add p
      vs.sort()
      heldVersions[chain] = vs
    heldVersions[chain]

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

  proc excuseWhyNot(chain: string, manifest: JsonNode, names: seq[seq[string]]): string =
    ## Whether the allow-list excuses a finding in a container of the trace whose
    ## manifest is `manifest`: `""` when it does, else why not. `names` holds, per
    ## excusable text of the finding, every entry that lists it.
    ## FAIL-CLOSED: the manifest names the container and states `chain` and `tx`; the
    ## tx derives a key; the served facts at the path it derives parse; each text has
    ## an entry whose class those facts resolve (`chooseExcusing`); their
    ## `native.replay` holds for every chosen entry (`replayExcuseWhyNot`); and the
    ## current decision withholds none of the chosen entries' classes
    ## (`decisionAllowsExcuse`).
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
    let stored = readJsonAt([holder], k.factsPath)
    if stored == nil or stored.kind != JObject:
      return k.factsPath & " does not parse as a JSON object"
    let record = replayRecord(chain, manifest{"tx"}.getStr)
    if record.error.len > 0: return record.error
    let f = withReplay(stored, record.node)
    let (es, notChosen) = allow.chooseExcusing(f{"native"}{"replay"}, names)
    if notChosen.len > 0: return k.factsPath & ": " & notChosen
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
      if sf.excuseGroups.len > 0: v["excuse"] = %sf.excuseGroups
      result.add v

  proc reportPrivate(chain, crel: string, v: JsonNode, manifest: JsonNode,
                     unkeyedWhy = "") =
    ## One private-path verdict entry of the container `crel`: excused (counted) when
    ## its allow-list entries excuse it here (`excuseWhyNot`), else a finding.
    let what = v{"member"}.getStr & ": " & v{"what"}.getStr
    var names: seq[seq[string]]
    var listed: seq[string]
    for g in v{"excuse"}.getElems:
      var group: seq[string]
      for n in g.getElems:
        group.add n.getStr
        if n.getStr notin listed: listed.add n.getStr
      if group.len > 0: names.add group
    if names.len == 0:
      fail("private-path", chain, crel, what)
      return
    let why = (if unkeyedWhy.len > 0: unkeyedWhy else: excuseWhyNot(chain, manifest, names))
    if why.len == 0:
      inc excused
      return
    fail("private-path", chain, crel, what & "; the allow-listed upstream path (" &
      listed.join(", ") & ") is not excused here: " & why)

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
        for f in SideStreamFiles:
          let a = site / d / f
          let b = live / d / f
          let ina = fileExists(a)
          let inb = fileExists(b)
          # One that only the served tree holds is an alarm (`sideFilePathFindings`).
          if ina and not inb:
            fail("unchanged-trace", chain, d / f, "present in the site only")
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
      let record = replayRecord(chain, tx)
      let txObj = withReplay(readJsonAt(roots, txRel), record.node)
      if txObj == nil or record.error.len > 0:
        fail("container", chain, crel, (if txObj == nil: "its transaction object " & txRel &
          " cannot be read" else: record.error) & ", so its classes cannot be judged")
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
      # ONE THAT NO BLOCK OF THE GENERATION HOLDS ANY MORE has no state entry, so nothing names
      # the record its trace was served with. The contracts it ran are still in the records under
      # versions of their own; without them every call would be one at an unknown address. This
      # shows nothing more: all its classes are withheld above.
      if txWithheld == SourceWithheldUnstated and record.node == nil:
        for v in ownVersionsHeld(chain):
          let r = readJsonAt(roots, traceSelectionPath(chain, v, tx, enc))
          if r == nil or r{"codeEdges"} == nil or r["codeEdges"].kind != JArray: continue
          for e in r["codeEdges"]:
            let ad = e{"address"}.getStr.toLowerAscii
            let cls = e{"codeHash"}.getStr
            if ad.len == 0 or cls.len == 0: continue
            if ad notin subject.classOfAddress: subject.classOfAddress[ad] = cls
            if cls notin codeHashes: codeHashes.add cls
      # Facts that withhold the transaction show none of its classes either.
      let factsWithhold = factsWithholding(txObj).withholds
      var decisionError = ""
      for cls in codeHashes:
        if txWithheld.len > 0:
          subject.withheld.incl cls
          continue
        let a = admissionOf(chain, cls, true, synthetic, read)
        if a.error.len > 0: decisionError = a.error
        if a.admitted and not factsWithhold: subject.shown.incl cls else: subject.withheld.incl cls
      for cls in codeHashes:
        if cls notin subject.withheld: continue
        let k = chain & "/" & cls
        if k notin refsOfClass:
          refsOfClass[k] = bundleReferences(roots, chain, cls)
          for (obj, what) in refsOfClass[k].unusable: fail("source-bundle", chain, obj, what)
        for p in refsOfClass[k].refs.paths:
          if p notin subject.references.paths: subject.references.paths.add p
        for l in refsOfClass[k].refs.sourceLines: subject.references.sourceLines.add l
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
        (if txWithheld.len > 0 or factsWithhold: newSeq[string]() else: codeHashes), true, synthetic, read)
      # …AND THE OBJECTS BESIDE EACH OF ITS CONTAINERS, in whichever tree holds them:
      # no recommended bundle, no source-level claim, no position stream, and no call
      # frame carrying a name, path, line or arguments from debug information.
      if txWithheld.len > 0:
        for x in txWithheldTraceFindings(d, m, servedObject, txWithheldReason(tx, txWithheld)):
          fail("withheld-trace", chain, x.obj, x.what)
        for x in txWithheldListingFindings(d, recorderOwnPath(recorderId, tx), tx, servedObject,
                                           txWithheldReason(tx, txWithheld)):
          failSide("withheld-trace", chain, x.obj, x.what)
      elif not factsWithhold:
        # …AND, where only some of its classes are withheld, nothing of one of those. Where
        # the facts withhold the transaction, `executedClassFindings` judges more strictly.
        for x in classWithheldTraceFindings(d, recorderOwnPath(recorderId, tx), tx, servedObject,
                                            subject.classOfAddress, subject.shown,
                                            subject.withheld, namesNoClass(edges)):
          failSide("withheld-class", chain, x.obj, x.what)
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
      # The names inside the trees, not where the trees lie.
      fail("served-pointers", chain, "src/" & chain,
           (roots & roots.mapIt(it.normalizedPath)).foldl(
             a.replace(b.strip(leading = false, chars = {'/'}) & "/", ""), e.msg))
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
    # The rule is `served_facts_rules.traceManifestFindings`, shared with the publisher.
    var dirs = initOrderedSet[string]()
    for d, _ in traceDirs: dirs.incl d
    for d in traceCtDirs: dirs.incl d
    proc held(rel: string): bool =
      for r in roots:
        if fileExists(r / rel): return true
      false
    proc readAt(rel: string): JsonNode = readJsonAt(roots, rel)
    for d in dirs:
      for x in served_facts_rules.traceManifestFindings(d, held, readAt, keyOf):
        fail("trace-manifest", x.chain, x.obj, x.what)
  traceManifestFindings()

  # ── EVERY FACTS OBJECT IS WHERE IT IS KEYED (`txFactsLayoutFindings`). A served
  # transaction-facts object `d/<chain>/tx/<shard>/<name>.json` sits where the
  # producers write it: exactly `shards.txFactsPath` of its tx (`keyOf`), the shard
  # derived from the tx and the name its key form. One elsewhere is an object no
  # reader looks up, and one the per-transaction checks would key wrongly.
  proc txFactsLayoutFindings() =
    # The rule is `served_facts_rules.txFactsLayoutFindings`, shared with the publisher.
    for rel, _ in factsFiles:
      for x in served_facts_rules.txFactsLayoutFindings(rel, keyOf):
        fail("tx-facts", x.chain, x.obj, x.what)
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
      let stored = readJsonAt([holder], rel)
      if stored == nil or stored.kind != JObject:
        fail("executed-class", chain, rel, "does not parse as a JSON object, so whether it " &
          "withholds the transaction's source cannot be read")
        continue
      let record = replayRecord(chain, rel.extractFilename.changeFileExt(""))
      if record.error.len > 0:
        fail("executed-class", chain, rel, record.error & ", so whether the transaction's " &
          "source is withheld cannot be read")
        continue
      let f = withReplay(stored, record.node)
      for x in factsFormFindings(rel, stored, f): fail("executed-class", chain, x.obj, x.what)
      let w = factsWithholding(f)
      if not w.withholds: continue
      let why = w.why
      proc shows(at, what: string) =
        fail("executed-class", chain, at, what & " for a transaction whose facts withhold source (" & why & ")")
      for x in executedClassFactsFindings(rel, f, w): fail("executed-class", chain, x.obj, x.what)
      let txKey = keyOf(chain, rel.split('/')[4].changeFileExt(""))
      let tk = chain & "\0" & (if txKey.ok: txKey.key else: rel.split('/')[4].changeFileExt(""))
      let recorderId = recorderOf(chain)
      for (dir, manifest) in tracesOf.getOrDefault(tk):
        # The manifest, positions, call trace and listing, and the bundles named.
        let own = recorderOwnPath(recorderId, manifest{"tx"}.getStr)
        for x in executedClassTraceFindings(chain, dir, manifest, own, servedObject, rel, w):
          fail("executed-class", chain, x.obj, x.what)
        for x in executedClassMemberFindings(dir, manifest{"tx"}.getStr, servedObject, w):
          failSide("executed-class", chain, x.obj, x.what)
        # The trace's own container, and every other container its directory holds.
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
      for x in executedClassPointerFindings(chain, rel, f, w, servedObject):
        fail("executed-class", chain, x.obj, x.what)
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
    # The rule is `served_facts_rules.factsPrivatePathFindings`, shared with the publisher.
    for rel, holder in factsFiles:
      let chain = rel.split('/')[1]
      let f = readJsonAt([holder], rel)
      if f == nil or f.kind != JObject: continue
      # The facts' name is the transaction's key form (`txFactsPath`).
      let withheld = txWithheldWhy(chain, rel.extractFilename.changeFileExt(""), f)
      for x in served_facts_rules.factsPrivatePathFindings(rel, f, privatePaths, allow, withheld,
                                                          decisionAllowsExcuse, excused):
        fail("private-path", x.chain, x.obj, x.what)
      # What its trace record adds, under the record's own name.
      let record = replayRecord(chain, rel.extractFilename.changeFileExt(""))
      if record.node != nil:
        for x in served_facts_rules.factsPrivatePathFindings(record.rel, withReplay(f, record.node),
            privatePaths, allow, withheld, decisionAllowsExcuse, excused):
          fail("private-path", x.chain, x.obj, x.what)
  factsPrivatePathFindings()

  # ── NO PRIVATE PATH BESIDE A CONTAINER (`sideFilePrivatePathFindings`), whatever the
  # chain: every manifest, position stream, call trace and instruction listing of either tree, each
  # tree's own copy, a directory without a manifest included.
  proc sideFilePathFindings() =
    # A FILE OF NO KNOWN KIND is refused by name (`served_facts_rules.TraceFileKind`).
    for rel in unknownTraceFiles: failSide("trace-file", "", rel, unknownTraceFile)
    # NO LINK UNDER `t/`, nor `t` itself as one: what a link leads to can change after this.
    for r in roots:
      if r.len == 0: continue
      if symlinkExists(r / "t"): fail("trace-file", "", "t", traceFileLink)
      elif dirExists(r / "t"):
        for p in walkDirRec(r / "t", yieldFilter = {pcLinkToFile, pcLinkToDir}, relative = true):
          fail("trace-file", "", "t/" & p.replace('\\', '/'), traceFileLink)
    for d, rs in sideFileDirs:
      let m = readJsonAt(roots, d / "manifest.json")
      let chain = (if m != nil and m.kind == JObject: m{"chain"}.getStr else: "")
      let whyNotHere = proc (groups: seq[seq[string]]): string = excuseWhyNot(chain, m, groups)
      # ONE THE SERVED TREE HOLDS IN A TRACE THE SITE ALSO CARRIES, WITHOUT IT, as the
      # publisher judges it: refusing the upload would not take it away.
      if site in traceDirs.getOrDefault(d):
        for f in SideStreamFiles:
          if fileExists(live / d / f) and not fileExists(site / d / f):
            failSide("unchanged-trace", chain, d & "/" & f, servedTreeOnly)
      var seen = initHashSet[string]()
      for r in rs:
        let root = r
        let own: SideFileRead = proc (rel: string): tuple[present: bool, data: string] =
          if not fileExists(root / rel): return (false, "")
          try: (true, readFile(root / rel)) except CatchableError: (true, "")
        if m == nil:
          for f in TraceJsonFiles:
            if f != "manifest.json" and fileExists(root / d / f) and
               not seen.containsOrIncl(d & "/" & f):
              failSide("trace-file", chain, d & "/" & f, "no manifest beside it ties it to a trace")
        for x in sideFilePrivatePathFindings(chain, d, own, privatePaths, allow, whyNotHere, excused):
          if not seen.containsOrIncl(x.obj & "\0" & x.what): failSide("private-path", chain, x.obj, x.what)
  sideFilePathFindings()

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
  var already = newJArray()
  for f in alreadyServed:
    already.add %*{"check": f.check, "chain": f.chain, "object": f.obj, "what": f.what}
  echo $(%*{"findings": fs, "alreadyServed": already, "stats": stats, "containers": perContainer,
            "servedContainers": served,
            "privatePathPatternsSha256": privatePaths.digest,
            "privatePathAllowlistSha256": allow.digest})
  if findings.len > 0: 1 else: 0

when isMainModule:
  quit(main())
