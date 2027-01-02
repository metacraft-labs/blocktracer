## THE CONTAINER SCAN A PUBLISH RUNS ITSELF (SEC-962; Static-Site-Architecture.md
## §2.1a, "The publish runs the container scan itself"; Source-Resolution.md §4.4,
## "Blocktracer's current list decides").
##
## `blocktracer-publish` switches a chain only after every trace container the cycle
## serves from the tree has been decoded in full with the pinned trace-format library
## (`verify/container_scan`) and judged, in this process, against the CURRENT decision:
##
## * a container no manifest beside it names, whose manifest does not parse, or whose
##   transaction cannot be keyed or has no facts object, fails (its classes cannot be
##   judged);
## * a container that does not decode fails;
## * where the source-display rule judges the chain, the debug data it carries for a
##   class the current decision withholds fails (`withheldDebugFindings`), with the
##   classes and addresses read from the transaction's facts and the decision read
##   through the one admission function (`admissionOf`) over the origin as this publish
##   leaves it (the tree, then the store); a transaction the generation the chain will
##   serve withholds (`source_display.servedSourceWithheld`) is judged with every class
##   withheld, whatever the classes' pointers admit;
## * whatever the chain, every text it carries is matched against the private-path
##   patterns (`privatePathFindings`); a listed upstream path is excused only as the
##   served-tree check excuses it (`upstream_paths.replayExcuseWhyNot`, a transaction
##   the served generation does not withhold, and a decision that does not withhold the
##   entry's class);
## * a source bundle kept for a class so withheld that cannot be read back, or is no bundle
##   with sources, fails by its own name (`served_facts_rules.addSourceBundle`);
## * where the transaction's facts withhold its source (`native.replay.sourceWithheld`,
##   or an artifact's `bindingRefusal`), the container holds no path but the
##   recorder's own, no function name but the recorder's frames and no source view.
##
## This is the container half of `tools/chain/check-served-trees.mjs`'s check,
## restricted to the containers the publish serves and read through the store rather
## than a staged copy, so a publish into any origin judges them; the deploy check
## still runs the whole-tree rules over a staged copy before a client ships.
##
## The patterns and the allow-list are the committed files, compiled in
## (`committedPatterns`, `committedAllowlist`) and pinned by digest
## (`publisher.committedScanInputsSha256`); nothing replaces them at run time. A copy
## that does not parse refuses every publish.

import std/[algorithm, json, os, sequtils, sets, strutils, tables]
import results

import ../chain/[source_display, display_decision]
import ../contract/[identifier_encoding, sha256, shards, trace_record]
import ../publish/[folder_listing, objectstore, publisher]
import ./[container_scan, private_paths, served_facts_rules, served_trace_rules, upstream_paths]

const committedPatterns = staticRead("../../../tools/chain/private-path-patterns.json")
const committedAllowlist = staticRead("../../../tools/chain/private-path-allowlist.json")

type
  ServedView = ref object
    ## The origin as this publish leaves it: for a key the origin holds and the run
    ## leaves in place (`fromStore`, `publisher.storedCopiesKept`), the stored copy;
    ## otherwise the tree, then the store.
    tree: string
    store: ObjectStore
    fromStore: HashSet[string]
    unreadable: seq[string]  ## kept stored copies the origin could not return

proc fetchRel(v: ServedView, rel: string): tuple[found: bool, data: string, why: string] =
  # THE STORED COPY IS WHAT STAYS SERVED (SEC-962). A key the run skips because the
  # origin holds it serves the origin's bytes after the run, so those are the bytes
  # judged. One the origin no longer has is uploaded from the tree by the cycle (its
  # own listing decides), so the tree's are read; one it cannot return is recorded and
  # refuses the run (`servedContainerFindings`).
  if rel in v.fromStore:
    let (data, outcome) = v.store.fetch(rel)
    case outcome
    of foFound: return (true, data, "")
    of foAbsent: discard
    of foUnreadable:
      if rel notin v.unreadable: v.unreadable.add rel
      return (true, "", rel & " is held by the origin and could not be read back")
  if fileExists(v.tree / rel):
    try: return (true, readFile(v.tree / rel), "")
    except CatchableError as e: return (true, "", e.msg)
  let (data, outcome) = v.store.fetch(rel)
  case outcome
  of foFound: (true, data, "")
  of foAbsent: (false, "", "")
  of foUnreadable: (true, "", rel & " could not be read from the origin")

proc jsonAt(v: ServedView, rel: string): JsonNode =
  let (found, data, why) = v.fetchRel(rel)
  if not found or why.len > 0: return nil
  try: parseJson(data) except CatchableError: nil

proc reader(v: ServedView): PublishedRead =
  result = proc (rel: string): tuple[found: bool, node: JsonNode, error: string,
                                     data: string] =
    let (found, data, why) = v.fetchRel(rel)
    if not found: return (false, nil, "", "")
    if why.len > 0: return (true, nil, why, "")
    try: (true, parseJson(data), "", data)
    except CatchableError: (true, nil, rel & " is not JSON", data)

proc bundleReferences(v: ServedView, chain, cls: string):
    tuple[refs: ValueReferences, unusable: seq[ServedObjectFinding]] =
  ## What the origin knows of a class's debug data from its source bundles: every
  ## bundle object under `src/<chain>/<class>/` in the tree or the store (the pointer is
  ## not one), as `addSourceBundle` reads it, and each one that it refuses or that cannot be
  ## read back. So is the folder itself, where it or one below it cannot be listed.
  let prefix = "src/" & chain & "/" & cls & "/"
  var keys = initHashSet[string]()
  let folder = v.tree / prefix[0 .. ^2]
  if not isAbsent(folder):
    try:
      for (path, kind) in everythingBelow(folder):
        if kind == ekFile: keys.incl prefix & path
        else: result.refs.files.unread = true      # a link, say: what it leads to is not read
    except OSError:
      result.refs.files.unread = true
      result.unusable.add (prefix, "[source-bundle] " & UnlistableBundles)
  for k in v.store.list(prefix): keys.incl k
  var lines = initHashSet[string]()
  for key in keys:
    if not key.endsWith(".json"): result.refs.files.unread = true      # no bundle, so not read
    if not key.endsWith(".json") or key == prefix & "current.json": continue
    let (found, data, why) = v.fetchRel(key)
    if not found or why.len > 0: result.refs.files.unread = true
    let refused = (if not found or why.len > 0: "cannot be read back"
                   else: result.refs.addSourceBundle(lines, data))
    if refused.len > 0: result.unusable.add (key, "[source-bundle] " & unusableBundle(refused))
  for l in lines: result.refs.sourceLines.add l
  result.refs.paths.sort()
  result.refs.sourceLines.sort()
  result.unusable.sort()

type
  PublishScanInputs* = object
    ## The private-path patterns and upstream allow-list a publish scans under.
    patterns*: PrivatePathPatterns
    allow*: UpstreamAllowlist
    why*: string  ## why they cannot be used ("" when they can)

proc publishScanInputs*(): PublishScanInputs =
  ## The committed patterns and allow-list, as compiled into this build. They are the
  ## bytes `publisher.committedScanInputsSha256` digests, so a verdict is bound to them.
  let (p, pWhy) = parsePrivatePathPatterns(committedPatterns, "tools/chain/private-path-patterns.json")
  let (a, aWhy) = parseUpstreamAllowlist(committedAllowlist, "tools/chain/private-path-allowlist.json")
  doAssert sha256Hex(committedPatterns) == committedScanInputsSha256().patterns and
    sha256Hex(committedAllowlist) == committedScanInputsSha256().allowlist,
    "the scan's compiled-in inputs differ from the ones a verdict is bound to"
  result = PublishScanInputs(patterns: p, allow: a)
  if pWhy.len > 0: result.why = "the private-path patterns cannot be used: " & pWhy
  elif aWhy.len > 0: result.why = "the upstream allow-list cannot be used: " & aWhy

proc servedContainerFindings*(store: ObjectStore, treeDir: string,
                              servedKeys: seq[string],
                              inputs: PublishScanInputs,
                              fromStore: HashSet[string],
                              alreadyServed: var seq[ServedObjectFinding]): seq[string] =
  ## Every finding of the in-process scan (see the module comment) over the keys
  ## `servedKeys` of `treeDir` that a publish into `store` serves: each container among
  ## them, and each trace directory they write into. A key of `fromStore` is read from
  ## the store, whose copy the run leaves served (`publisher.storedCopiesKept`), and one
  ## the origin cannot return is a finding. `[]` passes.
  if inputs.why.len > 0: return @[inputs.why]
  let containerKeys = servedKeys.filterIt(it.endsWith(".ct"))
  let v = ServedView(tree: treeDir, store: store, fromStore: fromStore)
  defer:
    for rel in v.unreadable:
      result.add rel & ": the origin holds it and the run leaves it in place, and it " &
        "could not be read back, so what it would serve cannot be judged"
  let read = v.reader
  let regRel = treeRegistryRel(treeDir)
  let reg = (if regRel.len > 0: v.jsonAt(regRel) else: nil)
  proc rowOf(chain: string): JsonNode =
    if reg != nil and reg.kind == JObject and reg{"chains"} != nil and
       reg{"chains"}.kind == JObject: reg{"chains"}{chain} else: nil
  template fail(crel, what: string) = result.add crel & ": " & what
  var unusableNamed = initHashSet[string]()   # a class's bundles are read once per container
  var ownVersions = initTable[string, tuple[versionOf: Table[string, string], error: string]]()
  proc asServed(facts: JsonNode, chain, tx: string,
                enc: ChainIdentifierEncoding): tuple[facts: JsonNode, error: string] =
    ## The facts as a reader takes them: with what the transaction's record adds.
    if chain notin ownVersions: ownVersions[chain] = ownTraceVersions(read, chain)
    let r = servedReplayRecord(read, ownVersions[chain], chain, tx, enc)
    (withReplay(facts, r.node), r.error)
  proc decisionWithholds(chain, cls: string, judged, synthetic: bool): string =
    ## As the served-tree check's `decisionAllowsExcuse`: why the current decision
    ## forbids excusing a listed path of class `cls`, or "".
    let a = admissionOf(chain, cls, judged, synthetic, read)
    if a.error.len > 0: return "the current decision of class " & cls & " cannot be formed: " & a.error
    if a.admitted: return ""
    if not judged and not read(sourcePointerPath(chain, cls)).found: return ""
    "the current decision withholds class " & cls & " (" & a.why & ")"
  proc listedPathWhyNot(chain, tx, factsRel: string, facts: JsonNode, txWithheld: string,
                        judged, synthetic: bool, groups: seq[seq[string]]): string =
    ## Why listed upstream paths are not excused in the trace of `tx`, or "": per text, any
    ## entry listing it whose class the facts resolve (`chooseExcusing`); every other
    ## condition holds for all chosen entries.
    let (es, notChosen) = inputs.allow.chooseExcusing(facts{"native"}{"replay"}, groups)
    if notChosen.len > 0: return factsRel & ": " & notChosen
    result = replayExcuseWhyNot(facts{"native"}{"replay"}, factsRel, es)
    if result.len > 0: return
    if txWithheld.len > 0:
      return "transaction " & tx & " is withheld by the generation the chain will " &
        "serve (" & txWithheld & "), and an upstream path never excuses a withheld " &
        "transaction's content"
    for e in es:
      result = decisionWithholds(chain, e.contractClassId, judged, synthetic)
      if result.len > 0: return
  proc generationSynthetic(chain: string): bool =
    let cur = v.jsonAt("d" / chain / "current.json")
    if cur == nil: return false
    let s = v.jsonAt("d" / chain / "g" / cur{"generation"}.getStr / "summary.json")
    s != nil and s{"provenance"}{"kind"}.getStr == "synthetic"
  for crel in containerKeys:
    let dir = crel.parentDir
    let manifest = v.jsonAt(dir / "manifest.json")
    if manifest == nil or manifest.kind != JObject:
      fail(crel, "no readable manifest.json beside it names it, so its transaction and " &
        "classes cannot be judged")
      continue
    let c = manifest{"container"}
    let named = (if c != nil and c.kind == JObject: dir / c{"file"}.getStr("trace.ct") else: "")
    if named != crel:
      fail(crel, "the manifest beside it does not name it, so its transaction and " &
        "classes cannot be judged")
      continue
    let chain = manifest{"chain"}.getStr
    let tx = manifest{"tx"}.getStr
    let row = rowOf(chain)
    if chain.len == 0 or tx.len == 0 or row == nil:
      fail(crel, "its manifest states no chain and tx of a chain the tree's registry " &
        "lists, so its classes cannot be judged")
      continue
    var factsRel = ""
    var enc: ChainIdentifierEncoding
    try:
      enc = parseChainIdentifierEncoding(row)
      let refusal = identifierKeyRefusal(enc, KindTransaction, tx)
      if refusal.len > 0: raise newException(ValueError, refusal)
      factsRel = txFactsPath(chain, tx, enc)
    except CatchableError as e:
      fail(crel, "its transaction cannot be keyed (" & e.msg & "), so its classes " &
        "cannot be judged")
      continue
    let factsNode = v.jsonAt(factsRel)
    if factsNode == nil or factsNode.kind != JObject:
      fail(crel, "its transaction object " & factsRel & " cannot be read, so its " &
        "classes cannot be judged")
      continue
    let (facts, factsWhy) = asServed(factsNode, chain, tx, enc)
    if factsWhy.len > 0:
      fail(crel, factsWhy & ", so its classes cannot be judged")
      continue
    # The container, decoded in full.
    let (found, stored, why) = v.fetchRel(crel)
    if not found or why.len > 0:
      fail(crel, "cannot be read" & (if why.len > 0: " (" & why & ")" else: ""))
      continue
    let decoded = decodeStoredContainer(stored, c{"encoding"}.getStr(""))
    if decoded.isErr:
      # The scan opens a container with the reader the site's debugger is pinned to, so a
      # container that reader cannot open is never published; the version is in the error.
      fail(crel, "undecodable: " & decoded.error & " (transaction " & tx & ")")
      continue
    let cf = decoded.get
    let judged = chainJudgedBySourceDisplay(treeDir, chain)
    let synthetic = generationSynthetic(chain)
    let recorderId = row{"recorder"}{"id"}.getStr
    # A TRANSACTION THE SERVED GENERATION WITHHOLDS (its txstate's `sourceWithheld` in
    # the generation the chain will serve, `servedSourceWithheld`; where the rule judges
    # the chain, a txstate that states nothing withholds too) shows none of its classes,
    # whatever their pointers admit through other transactions, and no allow-listed
    # upstream path excuses anything in its containers. As the served-tree check judges it.
    let txWithheld = (if judged: servedSourceWithheld(read, chain, tx,
                                   facts{"order"}{"height"}.getInt(-1), enc)
                      else: "")
    # The withheld debug data, where the rule judges the chain.
    if judged:
      var subject = ScanSubject(txHash: tx, recorderId: recorderId,
        privatePaths: inputs.patterns, classOfAddress: initTable[string, string](),
        shown: initHashSet[string](), withheld: initHashSet[string]())
      var codeHashes: seq[string]
      let edges = facts{"codeEdges"}
      if edges != nil and edges.kind == JArray:
        for e in edges:
          let ad = e{"address"}.getStr.toLowerAscii
          let cls = e{"codeHash"}.getStr
          if ad.len > 0 and cls.len > 0: subject.classOfAddress[ad] = cls
          if cls.len > 0 and cls notin codeHashes: codeHashes.add cls
      # Facts that withhold the transaction show none of its classes either.
      let factsWithhold = factsWithholding(facts).withholds
      var decisionError = ""
      for cls in codeHashes:
        if txWithheld.len > 0:
          subject.withheld.incl cls
          continue
        let a = admissionOf(chain, cls, true, synthetic, read)
        if a.error.len > 0: decisionError = a.error
        if a.admitted and not factsWithhold:
          subject.shown.incl cls
          subject.shownFiles.addBundleFiles(v.jsonAt(a.bundle))
        else: subject.withheld.incl cls
      if decisionError.len > 0:
        fail(crel, "the current decision for its classes cannot be formed: " & decisionError)
        continue
      for cls in codeHashes:
        if cls notin subject.withheld: continue
        let (r, unusable) = v.bundleReferences(chain, cls)
        for (key, what) in unusable:
          if not unusableNamed.containsOrIncl(key): fail(key, what)
        for p in r.paths:
          if p notin subject.references.paths: subject.references.paths.add p
        for l in r.sourceLines: subject.references.sourceLines.add l
        subject.references.files.addFiles(r.files)
      for sf in withheldDebugFindings(cf, subject):
        fail(crel, "[withheld-debug-data] " & sf.member & ": " & sf.what)
    # Every text it carries, against the private-path patterns.
    for sf in privatePathFindings(cf, inputs.patterns, inputs.allow):
      var excuse = sf.excuseGroups.len > 0
      var whyNot = ""
      if excuse:
        whyNot = listedPathWhyNot(chain, tx, factsRel, facts, txWithheld, judged, synthetic,
                                  sf.excuseGroups)
        excuse = whyNot.len == 0
      if not excuse:
        fail(crel, "[private-path] " & sf.member & ": " & sf.what &
          (if whyNot.len > 0: "; the allow-listed upstream path is not excused here: " & whyNot
           else: ""))
    # A transaction whose facts withhold its source shows none in its container.
    if factsWithholding(facts).withholds:
      let own = recorderOwnPath(recorderId, tx)
      var paths, funcs = 0
      for p in cf.paths:
        if own.len == 0 or p.toLowerAscii != own: inc paths
      for n in cf.functions:
        if not isRecorderFrameName(n): inc funcs
      if paths > 0 or funcs > 0 or cf.sourceViewTexts.len > 0:
        fail(crel, "[executed-class] its transaction's facts withhold its source, and it " &
          "carries " & $paths & " source path(s), " & $funcs & " source-level function " &
          "name(s) and " & $cf.sourceViewTexts.len & " source view(s)")

  # ── THE OBJECTS BESIDE THE CONTAINERS ─────────────────────────────────────────────
  #
  # Every trace directory the run writes into (it serves a manifest, a position stream, a
  # call trace, an instruction listing or a container there) is judged with the
  # served-tree check's own rules (`verify/served_trace_rules`), over the origin as this
  # publish leaves it: where the generation the chain will serve withholds the
  # transaction (`txWithheldTraceFindings`), and where its served facts do
  # (`executedClassFactsFindings`, `executedClassTraceFindings`,
  # `executedClassPointerFindings`). Whatever the transaction, the side files carry no
  # private path (`sideFilePrivatePathFindings`) and nothing from the debug information of
  # a class the current decision withholds (`classWithheldTraceFindings`). A finding of
  # these two, or of `txWithheldListingFindings` or `executedClassMemberFindings`, on a side
  # file the origin already serves and this run leaves as it is, goes to `alreadyServed`: it
  # is reported and does not refuse the run. So does a side file only the origin holds, in a
  # trace the tree carries, as in the served-tree check, and one the origin cannot return.
  # A link is no key of a publish (`enumerateTree` yields plain files), so none is uploaded.
  # A directory whose manifest, chain, tx or facts cannot be read is refused, since what it
  # may serve cannot be judged; one reached only through a container is the container pass's finding above.
  let served: ServedObjectRead = proc (rel: string): tuple[present: bool, node: JsonNode] =
    let (found, data, why) = v.fetchRel(rel)
    if not found: return (false, nil)
    if why.len > 0: return (true, nil)
    try: (true, parseJson(data)) except CatchableError: (true, nil)
  var dirs = initOrderedTable[string, bool]()   # dir -> reached through a side file
  for k in servedKeys:
    if not k.startsWith("t/"): continue
    let d = k.parentDir
    if traceFileKind(k) in {tfManifest, tfPositions, tfCalltrace, tfInstructions}: dirs[d] = true
    elif k.endsWith(".ct") and d notin dirs: dirs[d] = false
  var seen = initHashSet[string]()
  template finding(obj, what: string) =
    let line = obj & ": " & what
    if line notin seen:
      seen.incl line
      result.add line
  # The JSON files the tree does not carry and the origin holds, from one scoped listing:
  # most traces have none of some kind, and asking for each would be a call per trace.
  var lacking: seq[string]
  for d, _ in dirs:
    for f in TraceJsonFiles:
      if not fileExists(v.tree / d / f): lacking.add d & "/" & f
  var storedSide = initHashSet[string]()
  if lacking.len > 0:
    let listed = v.store.listMetaMany(listingPrefixes(lacking))
    for k in lacking:
      if listed.hasKey(k): storedSide.incl k
  let (storedData, unreadableSide) = v.store.readBack(storedSide)
  let sideBytes: SideFileRead = proc (rel: string): tuple[present: bool, data: string] =
    if rel in storedData: return (true, storedData[rel])
    if not fileExists(v.tree / rel): return (false, "")
    let (found, data, why) = v.fetchRel(rel)
    (found, (if why.len > 0: "" else: data))
  let servedSide: ServedObjectRead = proc (rel: string): tuple[present: bool, node: JsonNode] =
    let (present, data) = sideBytes(rel)
    if not present: return (false, nil)
    try: (true, parseJson(data)) except CatchableError: (true, nil)
  proc servedAlready(obj: string): bool =
    ## Whether the origin holds `obj` and the run leaves it as it is: no copy in the
    ## tree, or the same bytes. A copy that differs refuses the run by itself.
    if not fileExists(v.tree / obj): return obj in storedSide
    let (data, outcome) = v.store.fetch(obj)
    if outcome != foFound: return false
    try: readFile(v.tree / obj) == data except CatchableError: false
  template sideFinding(obj, what: string) =
    if servedAlready(obj):
      if not seen.containsOrIncl(obj & ": " & what): alreadyServed.add (obj, what)
    else: finding(obj, what)
  # A FILE OF NO KNOWN KIND is refused by name, wherever it lies under `t/`.
  for k in servedKeys:
    if k.startsWith("t/") and traceFileKind(k) == tfUnknown:
      sideFinding(k, "[trace-file] " & unknownTraceFile)
  for d, bySide in dirs:
    for f in TraceJsonFiles:
      let rel = d & "/" & f
      if rel in unreadableSide:
        alreadyServed.add (rel, "[trace] the origin holds this file of trace " & d &
          " and did not return it in three tries, so a person has to look at it")
      elif rel in storedSide and f in SideStreamFiles and fileExists(v.tree / d / "manifest.json"):
        sideFinding(rel, "[unchanged-trace] " & servedTreeOnly)
    let m = v.jsonAt(d / "manifest.json")
    if m == nil or m.kind != JObject:
      if bySide:
        finding(d / "manifest.json", "[trace] cannot be read, so what its trace directory " &
          "serves cannot be judged")
      continue
    let chain = m{"chain"}.getStr
    let tx = m{"tx"}.getStr
    let row = rowOf(chain)
    if chain.len == 0 or tx.len == 0 or row == nil:
      if bySide:
        finding(d / "manifest.json", "[trace] states no chain and tx of a chain the tree's " &
          "registry lists, so what its trace directory serves cannot be judged")
      continue
    var enc: ChainIdentifierEncoding
    var factsRel = ""
    try:
      enc = parseChainIdentifierEncoding(row)
      let refusal = identifierKeyRefusal(enc, KindTransaction, tx)
      if refusal.len > 0: raise newException(ValueError, refusal)
      factsRel = txFactsPath(chain, tx, enc)
    except CatchableError as e:
      if bySide:
        finding(d / "manifest.json", "[trace] its transaction cannot be keyed (" & e.msg &
          "), so what its trace directory serves cannot be judged")
      continue
    let factsNode = v.jsonAt(factsRel)
    if factsNode == nil or factsNode.kind != JObject:
      if bySide:
        finding(d / "manifest.json", "[trace] its transaction object " & factsRel &
          " cannot be read, so what its trace directory serves cannot be judged")
      continue
    let (facts, factsWhy) = asServed(factsNode, chain, tx, enc)
    if factsWhy.len > 0:
      if bySide:
        finding(d / "manifest.json", "[trace] " & factsWhy &
          ", so what its trace directory serves cannot be judged")
      continue
    for x in factsFormFindings(factsRel, factsNode, facts):
      finding(x.obj, "[executed-class] " & x.what)
    let own = recorderOwnPath(row{"recorder"}{"id"}.getStr, tx)
    let judged = chainJudgedBySourceDisplay(treeDir, chain)
    let synthetic = generationSynthetic(chain)
    let w = factsWithholding(facts)
    var withheld = ""
    if judged:
      withheld = servedSourceWithheld(read, chain, tx, facts{"order"}{"height"}.getInt(-1), enc)
      if withheld.len > 0:
        for x in txWithheldTraceFindings(d, m, served, txWithheldReason(tx, withheld)):
          finding(x.obj, "[withheld-trace] " & x.what)
        for x in txWithheldListingFindings(d, own, tx, servedSide, txWithheldReason(tx, withheld)):
          sideFinding(x.obj, "[withheld-trace] " & x.what)
      elif not w.withholds:
        var classOfAddress = initTable[string, string]()
        var shown, hidden = initHashSet[string]()
        let edges = facts{"codeEdges"}
        if edges != nil and edges.kind == JArray:
          for e in edges:
            let ad = e{"address"}.getStr.toLowerAscii
            let cls = e{"codeHash"}.getStr
            if cls.len == 0: continue
            if ad.len > 0: classOfAddress[ad] = cls
            if cls in shown or cls in hidden: continue
            # A decision that cannot be formed shows nothing.
            let a = admissionOf(chain, cls, true, synthetic, read)
            if a.error.len == 0 and a.admitted: shown.incl cls else: hidden.incl cls
        for x in classWithheldTraceFindings(d, own, tx, servedSide, classOfAddress, shown, hidden,
                                            namesNoClass(edges)):
          sideFinding(x.obj, "[withheld-class] " & x.what)
    let whyNotHere = proc (groups: seq[seq[string]]): string =
      listedPathWhyNot(chain, tx, factsRel, facts, withheld, judged, synthetic, groups)
    var excusedBeside = 0
    for x in sideFilePrivatePathFindings(chain, d, sideBytes, inputs.patterns, inputs.allow,
                                         whyNotHere, excusedBeside):
      sideFinding(x.obj, "[private-path] " & x.what)
    if w.withholds:
      for x in executedClassFactsFindings(factsRel, facts, w):
        finding(x.obj, "[executed-class] " & x.what)
      for x in executedClassTraceFindings(chain, d, m, own, served, factsRel, w):
        finding(x.obj, "[executed-class] " & x.what)
      for x in executedClassMemberFindings(d, tx, servedSide, w):
        sideFinding(x.obj, "[executed-class] " & x.what)
      for x in executedClassPointerFindings(chain, factsRel, facts, w, served):
        finding(x.obj, "[executed-class] " & x.what)

  # ── THE MANIFESTS AND FACTS OBJECTS THE RUN SERVES, by the served-tree check's own
  # rules (`verify/served_facts_rules`), over the origin as this publish leaves it ─────
  #
  # Every trace directory the run writes into is tied to a chain and a tx and names a
  # container it holds (`traceManifestFindings`); every transaction-facts object the run
  # serves sits where its tx is keyed (`txFactsLayoutFindings`), parses, and carries no
  # private-path-shaped string outside an allow-listed upstream path its resolved,
  # admitted class names, in a transaction the served generation does not withhold
  # (`factsPrivatePathFindings`).
  let keyOf = proc (chain, tx: string): TxKey = txKeyOf(rowOf(chain), chain, tx)
  proc held(rel: string): bool = v.fetchRel(rel).found
  proc readAt(rel: string): JsonNode = v.jsonAt(rel)
  var traceDirs = initOrderedSet[string]()
  for k in servedKeys:
    if k.startsWith("t/") and (k.endsWith("/manifest.json") or k.endsWith("/trace.ct")):
      traceDirs.incl k.parentDir
  for d in traceDirs:
    for x in served_facts_rules.traceManifestFindings(d, held, readAt, keyOf):
      finding(x.obj, "[trace-manifest] " & x.what)
  var syntheticOf = initTable[string, bool]()
  proc syntheticChain(chain: string): bool =
    if chain notin syntheticOf:
      var s = false
      let cur = v.jsonAt("d" / chain / "current.json")
      if cur != nil:
        let sm = v.jsonAt("d" / chain / "g" / cur{"generation"}.getStr / "summary.json")
        s = sm != nil and sm{"provenance"}{"kind"}.getStr == "synthetic"
      syntheticOf[chain] = s
    syntheticOf[chain]
  let allowsExcuse = proc (chain, cls: string): string =
    decisionWithholds(chain, cls, chainJudgedBySourceDisplay(treeDir, chain), syntheticChain(chain))
  var excused = 0
  for k in servedKeys:
    # …and so does every trace record that adds to them (`contract/trace_record`).
    let isRecord = isTraceRecordKey(k)
    if not isRecord and not isTxFactsKey(k): continue
    if not isRecord:
      for x in served_facts_rules.txFactsLayoutFindings(k, keyOf):
        finding(x.obj, "[tx-facts] " & x.what)
    var f = v.jsonAt(k)
    if f == nil or f.kind != JObject:
      finding(k, (if isRecord: "[trace-record]" else: "[tx-facts]") &
        " does not parse as a JSON object, so what it serves cannot be judged")
      continue
    let chain = k.split('/')[1]
    let tx = k.extractFilename.changeFileExt("")
    if not isRecord:
      for x in factsFormFindings(k, f, f): finding(x.obj, "[executed-class] " & x.what)
    if isRecord:
      if not addsReplay(f): continue
      let key = keyOf(chain, tx)
      let facts = (if key.ok: v.jsonAt(key.factsPath) else: nil)
      if facts == nil or facts.kind != JObject:
        finding(k, "[trace-record] adds to transaction facts that cannot be read, so what it " &
          "serves cannot be judged")
        continue
      f = withReplay(facts, f)
      for x in factsFormFindings(key.factsPath, facts, f):
        finding(x.obj, "[executed-class] " & x.what)
    var withheld = ""
    let row = rowOf(chain)
    if row != nil and chainJudgedBySourceDisplay(treeDir, chain):
      try:
        withheld = servedSourceWithheld(read, chain, tx, f{"order"}{"height"}.getInt(-1),
                                        parseChainIdentifierEncoding(row))
      except CatchableError as e:
        withheld = "the chain's identifier encoding cannot be read: " & e.msg
    for x in served_facts_rules.factsPrivatePathFindings(k, f, inputs.patterns, inputs.allow,
                                                        withheld, allowsExcuse, excused):
      finding(x.obj, "[private-path] " & x.what)

proc servedContainerFindings*(store: ObjectStore, treeDir: string, servedKeys: seq[string],
                              inputs: PublishScanInputs,
                              fromStore = initHashSet[string]()): seq[string] =
  ## Every finding, whatever the origin already serves: for a caller that judges a whole
  ## site rather than a publish into one.
  var already: seq[ServedObjectFinding]
  result = servedContainerFindings(store, treeDir, servedKeys, inputs, fromStore, already)
  for a in already: result.add a.obj & ": " & a.what

proc publishContainerScanner*(inputs: PublishScanInputs): ContainerScanner =
  ## The scanner `blocktracer-publish` hands `publisher.publishChain`
  ## (`PublishOptions.containerScanner`).
  result = proc (store: ObjectStore, treeDir: string, servedKeys: seq[string],
                 fromStore: HashSet[string]): ContainerScanReport =
    result.findings = servedContainerFindings(store, treeDir, servedKeys, inputs, fromStore,
                                              result.alreadyServed)
