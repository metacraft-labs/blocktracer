## The resumable, incremental delta publisher (M8).
##
## It takes a **generated tree** (one generation from the demo generator, or the
## real pipeline's processing output — the two are interchangeable behind the M5b
## contract) and reconciles it against an `ObjectStore` so that only what is missing
## is uploaded, in an order that never lets a visible reference dangle, and the
## per-chain pointer flips last. It implements, from
## the publishing and caching specification:
##
##   §2.1 **Delta** — three upload strategies, one per object class:
##        * content-addressed (blocks, tx facts, overlays, segments, generation
##          maps, index shards, assets, entry pages) → "already there" is a pure
##          **key-existence** check; present ⇒ skip.
##        * input-addressed (`/t/**` trace container + manifest) → key existence is
##          *not* enough (Trace-Artifacts §2.8); the stored bytes / `traceContentHash`
##          are compared, and a mismatch is a **determinism incident**, never a
##          silent skip.
##        * pointer objects (`current.json`, `labels`, `registry`, the names index
##          pointer, the site home) → rewritten **unconditionally** every cycle.
##
##   §2.2 **Ordering** — content before references, the generation root before the
##        pointer: containers → manifests → block/tx/overlay/segment data → index
##        shards → generation maps → `g/{gen}/root.json` (seals) → `current.json`
##        (the visibility flip). Encoded as a per-class rank; additions are uploaded
##        in rank order and `current.json` is always last.
##
##   §2.3 **Atomicity & idempotency** — a cycle interrupted before the pointer flip
##        leaves only unreferenced content (harmless; the next run completes it), and
##        re-running a cycle uploads **zero** content objects.
##
##   §2.3 **Lease** — cycles are strictly ordered per chain; a single-writer lease
##        (an atomic `putIfAbsent`) refuses a second concurrent publisher.
##
##   Pipeline-Architecture §3.2a **Resumable sync state** — the publisher keeps no
##   cross-run system of record. `head`/`generation` are reconstructed from the
##   published `current.json`, so a killed-and-restarted run re-diffs against the
##   store and resumes with no gap and no double-upload.

import std/[json, os, strutils, algorithm, sequtils, tables, md5, sets, posix, times, random, options, tempfiles]
import ../chain/source_display
import ../verify/checker_version
import ../contract/sha256
from ../contract/shards import txStateShardEpoch

import ./objectstore
import ./cache_policy
import ./folder_listing
export cache_policy
import ../contract/accepted

# ---------------------------------------------------------------------------
# Object classification (§2.1) and ordering rank (§2.2).
# ---------------------------------------------------------------------------

type
  ObjClass* = enum
    ocAsset            ## content-hashed release asset / font
    ocEntryPage        ## pre-rendered per-entity HTML (immutable for a fixed entity)
    ocTraceContainer   ## /t/**/trace.ct — input-addressed
    ocTraceManifest    ## /t/**/manifest.json — input-addressed
    ocContent          ## immutable data content (block/tx/ts/seg)
    ocIndexShard       ## /idx/** version-addressed shard (immutable at its path)
    ocSourceBundle     ## /src/{chain}/{codeHash}/{bundleHash}.json — immutable
                       ## content-addressed source bundle (Source-Resolution §5).
                       ## Its `current.json` sibling is a POINTER, not this class.
    ocGenMap           ## d/{chain}/g/{gen}/** except root.json
    ocGenRoot          ## d/{chain}/g/{gen}/root.json — seals the generation
    ocPointer          ## ◆ names-index pointer, labels, registry, site home
    ocCurrent          ## d/{chain}/current.json — THE per-chain visibility flip

  Strategy* = enum
    stKeyExistence     ## present ⇒ skip
    stContentHash      ## present ⇒ compare bytes/hash; mismatch ⇒ incident
    stUnconditional    ## always (re)write — a pointer

func classOf*(key: string): ObjClass =
  ## Classify a tree-relative key purely by path shape. The producer never tags an
  ## object; the layout is the contract.
  let k = key.replace('\\', '/')
  if k.endsWith("/current.json") and k.startsWith("d/"):
    return ocCurrent
  if k.startsWith("t/"):
    if k.endsWith("/trace.ct"): return ocTraceContainer
    if k.endsWith("/manifest.json"): return ocTraceManifest
    return ocContent
  if k.startsWith("d/"):
    if "/g/" in k:
      if k.endsWith("/root.json"): return ocGenRoot
      return ocGenMap
    if "/labels/" in k: return ocPointer
    if "/block/" in k or "/tx/" in k or "/ts/" in k or "/seg/" in k:
      return ocContent
    return ocContent
  if k.startsWith("idx/"):
    if k.endsWith("meta.json"): return ocPointer   # the names-index pointer
    return ocIndexShard
  if k.startsWith("src/"):
    # Source bundles: the bundle object is immutable and content-addressed, while
    # `current.json` is the one thing that moves when a better interpretation of
    # the same code lands (Source-Resolution.md §5). Overwriting a bundle in place
    # would be a correctness bug, so it must never get the pointer's
    # write-unconditionally strategy.
    if k.endsWith("/current.json"): return ocPointer
    return ocSourceBundle
  if k.startsWith("registry/"):
    return ocPointer                               # version-tagged, short-TTL pointer
  if k.startsWith("assets/") or k.startsWith("_a/"):
    return ocAsset
  if k == "index.html" or k == "sitemap.xml" or k == "robots.txt":
    return ocPointer                               # site home / release pointers
  if k.startsWith("sitemap/") and k.endsWith(".xml"):
    return ocPointer                               # a sitemap part: rewritten, it grows (S1)
  if k.endsWith(".html"):
    return ocEntryPage
  # Anything unrecognised is treated as immutable content: safe (skip-if-present),
  # never silently overwritten.
  ocContent

func strategyOf*(cls: ObjClass): Strategy =
  case cls
  of ocTraceContainer, ocTraceManifest: stContentHash
  of ocPointer, ocCurrent: stUnconditional
  else: stKeyExistence

func isTraceRecordKey*(k: string): bool =
  ## A trace record, EXACTLY: six segments, `d`, a chain, `ts`, a version, a shard and a
  ## `.json` name (`shards.nim`, `traceSelectionPath`).
  let p = k.split('/')
  p.len == 6 and p[0] == "d" and p[1].len > 0 and p[2] == "ts" and p[3].len > 0 and
    p[4].len > 0 and p[5].len > ".json".len and p[5].endsWith(".json")

func isFactsKey*(k: string): bool =
  ## A transaction's facts, EXACTLY: five segments, `d`, a chain, `tx`, a shard and a `.json`
  ## name (`shards.nim`, `txFactsPath`).
  let p = k.split('/')
  p.len == 5 and p[0] == "d" and p[1].len > 0 and p[2] == "tx" and p[3].len > 0 and
    p[4].len > ".json".len and p[4].endsWith(".json")

func isTransactionKey*(k: string): bool =
  ## The two objects of a transaction that are immutable once a generation lists it.
  isTraceRecordKey(k) or isFactsKey(k)

func supersedableKey*(k: string): bool =
  ## A BLOCK OBJECT (`d/{chain}/block/{hash}.json`) is keyed by the block, and its content is
  ## the producer's rendering of it, including the block's transaction list. That list can
  ## GROW after the object is first written: a later pass finds a transaction the first one
  ## had not seen. So a block object is superseded whenever its bytes change, on every
  ## publish (the same ETag/byte compare `--refresh` makes), instead of skip-if-present,
  ## which left 27 served mainnet transactions missing from their blocks' pages. Every other
  ## content object keeps skip-if-present unless `--refresh`. An unchanged block object is
  ## still not rewritten.
  ## EXACTLY that shape: four segments, `d`, a chain, `block`, a `.json` name. A look-alike
  ## (`d/x/blocks/…`, `d/x/y/block/…`, `t/…/block/…`) is not a block object.
  ##
  ## A TRACE RECORD (`isTraceRecordKey`) is superseded too, but only where no served generation
  ## lists its transaction, and `assertTraceRecordsSupersedable` decides that before the run
  ## writes anything. The case it is for: a publish stopped before its pointer moved
  ## leaves the records of transactions no served generation lists yet; if the row changes
  ## before the next tick, that tick writes the same key with other bytes, and skipping it
  ## would serve the stopped tick's record from then on in place of the one this run decided.
  ##
  ## A TRANSACTION'S FACTS (`isFactsKey`) are superseded under the same guard and for the same
  ## case. A delta ingest compares them with its base, which never saw a stopped publish: kept,
  ## the stopped one's facts would stand beside this run's record, which does not say that they
  ## differ (`contract/trace_record`).
  let p = k.split('/')
  isTransactionKey(k) or
    (p.len == 4 and p[0] == "d" and p[1].len > 0 and p[2] == "block" and p[3].endsWith(".json"))

func immutableCacheProblem*(key, cacheControl: string): string =
  ## A SUPERSEDED BLOCK OBJECT must never be uploaded with a header that lets an edge keep it
  ## unchanged: `immutable`, or a max-age / s-maxage above one hour. A cached old block object
  ## would outlive the supersede. "" when acceptable.
  ##
  ## A trace record is left out on purpose: `/ts/**` IS immutable at the edge (one version, one
  ## content), and the only record ever superseded is one whose transaction no served
  ## generation lists (`assertTraceRecordsSupersedable`). What that leaves open: the client
  ## reads a transaction's record whenever its facts exist, listed or not, so a reader who
  ## looked the transaction up by hash between a stopped publish and the next tick may have
  ## the stopped publish's record in an edge cache.
  ## A transaction's facts are the same case.
  if isTransactionKey(key) or not supersedableKey(key) or cacheControl.len == 0: return ""
  let c = cacheControl.toLowerAscii
  if "immutable" in c:
    return key & " would be uploaded as immutable (" & cacheControl & ") and it is superseded when its content changes"
  for d in c.split(','):
    let kv = d.strip.split('=')
    if kv.len == 2 and kv[0].strip in ["max-age", "s-maxage"]:
      try:
        if parseInt(kv[1].strip) > 3600:
          return key & " would be cached for " & kv[1].strip & "s (" & cacheControl & ") and it is superseded when its content changes"
      except ValueError: discard
  ""

func rankOf*(cls: ObjClass): int =
  ## Upload order (§2.2). Lower first; `ocCurrent` is always last.
  case cls
  of ocAsset: 0
  of ocSourceBundle: 5        # a bundle exists before any manifest recommends it
  of ocTraceContainer: 10     # container before its manifest
  of ocTraceManifest: 11      # manifest before the tx data that claims the trace
  of ocContent: 20            # block/tx/overlay/segment data
  of ocIndexShard: 24
  of ocGenMap: 30             # height/blocks/addr/txstate/summary
  of ocGenRoot: 40            # seals the generation
  of ocEntryPage: 45
  of ocPointer: 90            # non-visibility pointers (names meta, labels, home)
  of ocCurrent: 100           # the visibility flip — last, always

# ---------------------------------------------------------------------------
# Sync state (Pipeline-Architecture §3.2a) — reconstructed, never held.
# ---------------------------------------------------------------------------

type
  SyncState* = object
    present*: bool          ## a published `current.json` was found
    generation*: string     ## last published generation
    headHeight*: int
    headHash*: string

  PublishError* = object of CatchableError
    ## Declared HERE and not with `PublishResult` below, because
    ## `readSyncState` is the first thing in this module that has to raise it.

proc readSyncState*(store: ObjectStore, chain: string): SyncState =
  ## Rebuild the per-chain sync head from published output alone. This is the whole
  ## of the publisher's "memory": there is no local system of record, so a fresh
  ## process resumes exactly where the store says the last one left off.
  ##
  ## ── `present: false` MEANS "THE STORE SAID THERE IS NOTHING HERE", AND FOR
  ##    ONE RUN IT MEANT "I COULD NOT TELL". ─────────────────────────────────
  ##
  ## `publishChain` reads `present: false` as first go-live and builds a fresh
  ## generation `1`, then flips `current.json` to it. That is correct over an
  ## empty chain and catastrophic over a full one, and this proc used to
  ## produce it for THREE different reasons: the key is absent, the read
  ## failed, and the bytes did not parse. Only the first is an empty chain.
  ##
  ## On 2026-10-14 the second one happened. Run 38524448139 logged `resumed-from
  ## generation: (none)` against a chain holding 102,690 blocks and published
  ## the fixture tree over it. Nothing was lost from the bucket — generation
  ## `raztec00001` still answers 200 — but the pointer stopped naming it.
  ##
  ## So the three causes now have three answers. Absence is the only one that
  ## returns, and the other two raise: a publisher that cannot read a chain's
  ## pointer must stop, because every path from here either resumes that
  ## chain or REPLACES it, and it no longer knows which it would be doing.
  let key = "d" / chain / "current.json"
  let (data, outcome) = store.fetch(key)
  case outcome
  of foAbsent:
    return SyncState(present: false)
  of foUnreadable:
    raise newException(PublishError,
      "cannot read " & key & " — the store did not answer. This is NOT an " &
      "empty chain: refusing to resume, because publishing from here would " &
      "build a fresh generation over whatever history that pointer names.")
  of foFound:
    discard
  try:
    let j = parseJson(data)
    SyncState(present: true, generation: j{"generation"}.getStr,
      headHeight: j{"head"}{"height"}.getInt,
      headHash: j{"head"}{"hash"}.getStr)
  except CatchableError as e:
    # A pointer that EXISTS and does not parse is a corrupt pointer, not an
    # absent one — and the repair for it is a human looking at the bytes, not
    # a publisher quietly minting a generation `1` beside them.
    raise newException(PublishError,
      "malformed " & key & " (" & $data.len & " bytes): " & e.msg &
      ". Refusing to resume: the pointer exists, so this chain is not new.")

# ---------------------------------------------------------------------------
# The publish result — the audit trail the milestone's proofs assert against.
# ---------------------------------------------------------------------------

type
  PublishRaceError* = object of PublishError
    ## The publish switched the chain, and then found that a concurrent publish had
    ## changed a source pointer it wrote. The served tree mixes two publishes'
    ## pointers until a re-run rewrites them; the CLI exits `ExitPublishRaced`. Also raised
    ## when everything is published but the hash index's descriptor (`mergeHashIndexUnderCas`).

  PublishRetryError* = object of PublishError
    ## Refused before the switch only because other publishes were quicker, not because of
    ## anything in the tree: the same tree may be offered again. The CLI exits `ExitPublishRetry`.

  PublishResult* = object
    chain*: string
    resumedFrom*: SyncState        ## what the store said on entry
    publishedGeneration*: string   ## generation `current.json` names on exit
    contentUploaded*: seq[string]  ## immutable/input-addressed objects newly written
    contentSkipped*: seq[string]   ## already present ⇒ not rewritten
    contentRefreshed*: seq[string] ## present with DIFFERENT bytes and rewritten (§refresh)
    pointersWritten*: seq[string]  ## ◆ objects rewritten unconditionally
    determinismIncidents*: seq[string]  ## input-addressed key present with different bytes
    traceRecordsSuperseded*: seq[string] ## trace records stored with other bytes and rewritten from
                                   ## the tree (under `pointerCas`, or `refreshContent`). An edge
                                   ## may still hold the old bytes (`/ts/**` is immutable there),
                                   ## so the caller's report lists every one for a purge.
    traceRecordsKept*: seq[string] ## trace records stored with OTHER bytes and kept, since the
                                   ## run had no `--pointer-cas` (`supersedes`): served as stored
    traceRecordsUncompared*: int   ## …stored trace records kept and not compared: the listing
                                   ## gave no MD5 ETag, and a compare would cost a read each
    pointerFlipped*: bool          ## did `current.json` get (re)written this run
    accepted*: bool                ## was the generation appended to (or already in)
                                   ## the chain's accepted-generations record
    acceptDeferredToBootstrap*: bool ## a receipt was given, and the store holds this
                                   ## chain from before the record existed, so the
                                   ## bootstrap writes its first entries
    haltedBeforePointer*: bool     ## crash simulated before the visibility flip
    registryMerged*: bool          ## the registry row was merged into the stored one (§2.5)
    registryWritten*: bool         ## …and the merge changed it, so it was written
    hashIndexMerged*: bool         ## this chain's index layers were merged into the stored descriptor
    hashIndexWritten*: bool        ## …and the merge changed it, so it was written
    hashIndexNotWritten*: string   ## non-empty: why the descriptor could NOT be written. The publish
                                   ## goes on, and search does not find what this one added
    hashIndexRetry*: bool          ## …and whether another run of the same tree can still write it
    sitemapIndexParts*: int        ## parts the merged sitemap index names (0 = not merged)
    sitemapIndexWritten*: bool     ## …and the merge changed it, so it was written
    sitemapLegacyReplaced*: bool   ## the stored sitemap.xml was a single urlset, now an index
    sitemapIndexDeferred*: string  ## non-empty: the merge was refused AFTER the flip; the next tick retries
    pagesRewritten*: seq[string]   ## existing pages a pack overwrote, after the pointer
    pagesGuarded*: seq[string]     ## …and those skipped because the stored one is newer
    listedPrefixes*: seq[string]   ## the prefixes the store was listed under (§2.5)
    confirmed*: int                ## keys the post-upload listing compared before the flip
    sideFilesAlreadyServed*: seq[string] ## findings about objects beside a container that the
                                   ## origin served before this run, unchanged by it. The run
                                   ## goes on; each needs a person (`ContainerScanReport`)
    pointersWithdrawn*: seq[string] ## served source pointers of classes this generation
                                    ## does not judge, withdrawn because the current
                                    ## source-display list no longer admits their bundle

  ServedObjectFinding* = tuple[obj, what: string]
    ## A finding about the object `obj` (a tree-relative key).

  ContainerScanReport* = object
    ## What a container scan found.
    findings*: seq[string]  ## each refuses the run
    alreadyServed*: seq[ServedObjectFinding]
      ## findings about objects beside a container that the origin already serves and the
      ## run would leave as they are. Refusing the run would not take such an object away,
      ## and would stop every later publish of the chain with it: it is reported by name,
      ## the run goes on, and the run never writes that object itself.

  ContainerScanner* = proc (store: ObjectStore, treeDir: string,
                            servedKeys: seq[string],
                            fromStore: HashSet[string]): ContainerScanReport {.closure.}
    ## The container scan run IN THIS PROCESS, once per run and before the run writes
    ## anything (`assertRunScanned`): every finding over the keys `servedKeys` of
    ## `treeDir` that a publish into `store` serves (its containers, and the trace
    ## directories it writes into), none when they pass
    ## (`verify/publish_scan.publishContainerScanner`). `fromStore` names the tree keys
    ## the origin already holds and the run leaves in place (`storedCopiesKept`): the
    ## scan reads those from the store, since the stored copy is what stays served. A
    ## type here so this module does not import the decoder; `blocktracer-publish`
    ## always sets one.

  PublishOptions* = object
    chain*: string             ## "" ⇒ discover chains under d/
    writer*: string            ## lease owner id
    takeLease*: bool           ## acquire the per-chain single-writer lease
    haltBeforePointer*: bool   ## simulate a crash after content, before the flip
    maxContentUploads*: int    ## >0 ⇒ stop after N content puts (mid-cycle crash)
    refreshContent*: bool      ## see below — re-read and supersede changed bytes
    mergeRegistry*: bool       ## merge this tree's rows into the stored registry (R1–R5)
    allowNewChain*: bool       ## R2: a merged publish may add a chain the store lacks
    declaredGlobals*: seq[string] ## R5: whole-site keys the render pack declares
    pointerCas*: bool          ## flip `current.json` by compare-and-set on its ETag
    progress*: bool            ## say on stderr what each phase is doing — a publish
                               ## that printed nothing for 3 h 49 min (run 47370444679)
                               ## could not be told from a hung one
    overwritePages*: seq[string] ## pages a render pack re-rendered: rewritten even
                                 ## when present, after the pointer, guarded by `bt-head`
    baseGeneration*: string    ## with pointerCas: the generation this tree built on
                               ## ("" = the store's pointer must be absent)
    withdrawUnadmittedUnjudged*: bool
      ## Write a withdrawal for a served pointer of a class this generation does not
      ## judge whose bundle the current source-display list no longer admits
      ## (`withdrawDroppedClasses`). OFF by default, pending a decision on whether a
      ## publish may withdraw a class it did not judge. Off, such a pointer is left
      ## in place and the deploy-time check fails on it (`checkServedPointers`), so
      ## the chain is not switched: fail-closed, never served.
    dropsAllowList*: string
      ## The reviewed allow-list of drops (`tools/chain/source-display-drops.json`'s
      ## shape) the deploy-time drop check reads; "" is the committed list, compiled in.
    containerScanner*: ContainerScanner
      ## The in-process container scan (see `ContainerScanner`). Set, it runs once per
      ## run, before anything is written, and any finding refuses the whole run; a verdict, when one is given too, is
      ## checked IN ADDITION and never instead. `blocktracer-publish` always sets it.
      ## Nil only for a library caller (the publisher's own suites, the rehearsal
      ## drill over scratch stores), which must then hand a verdict.
    afterScan*: proc () {.closure.}
      ## Run once the run's container scan has passed (`assertRunScanned`) and before
      ## the run's first write; nil runs nothing. `blocktracer-publish --recover-own-lease`
      ## recovers its own dead leases here, so a lease is deleted only by a run whose scan
      ## passed: a refused run writes and deletes nothing (SEC-962).
    containerScanVerdict*: string
      ## The container scan's verdict document (`tools/chain/check-served-trees.mjs
      ## --verdict-out FILE`). A run writes anything only when it states PASS for exactly
      ## the generation each switching chain makes current, under the private-path
      ## patterns and upstream allow-list below, and lists every container the run
      ## serves from the tree with the bytes it judged (`containerScanVerdictFindings`).
      ## With no in-process scanner, "" (none given) refuses every run.
    acceptReceipt*: JsonNode   ## the validator's receipt for this tree
                               ## (`blocktracer-validate --receipt`), or nil. With
                               ## one, each chain's generation is appended to its
                               ## accepted-generations record before the flip
                               ## (`acceptGeneration`); without one nothing is
                               ## appended and the stored head is carried forward.

  ## ── `refreshContent`, and why "present ⇒ skip" is not enough on its own ────
  ##
  ## §2.1's key-existence strategy is exactly right for the property it is
  ## defending: these objects are addressed by an identity that does not depend
  ## on the producer, so a re-run must not pay to re-upload them, and a cycle
  ## re-run must upload ZERO. That is a performance contract and a correctness
  ## one, and the default is unchanged.
  ##
  ## It is not the whole story, because "content-addressed" is doing two jobs at
  ## this layer and only one of them is true. `/t/**` really is addressed by its
  ## own bytes — a differing container at the same key is a determinism incident
  ## and is refused, which is what `stContentHash` is for. But
  ## `d/{chain}/block/{blockHash}.json` is addressed by the BLOCK's hash while
  ## its bytes are a *rendering* of that block by this producer at this version.
  ## Fix a field in `ingest.nim` and the key does not move, so under
  ## key-existence alone the corrected object can never reach a store that
  ## already holds the wrong one. Not "is republished late" — never.
  ##
  ## An incremental-coverage pipeline is built on the opposite promise: a range
  ## can be uploaded now and REFRESHED later if a defect is found in what
  ## produced it. `refreshContent` is that path. It compares the stored bytes
  ## against what the tree now says and rewrites on a difference, reporting them
  ## separately from first-time uploads so "how much of the store did this run
  ## supersede" is a number rather than an inference.
  ##
  ## It deliberately does NOT extend to `stContentHash`. A `/t/**` container
  ## whose bytes moved under a fixed input is a non-deterministic recorder, and
  ## quietly overwriting it is the one thing §2.8a exists to prevent.

const ExitPublishRaced* = 4
  ## The `blocktracer-publish` exit status for a `PublishRaceError`: the publish
  ## must be run again. Not 75 (the follower's caught-up status, which the unit
  ## treats as success), so a raced tick colours the unit red as well.

const ExitPublishRetry* = 5
  ## The `blocktracer-publish` exit status for a `PublishRetryError`: nothing was switched,
  ## and the caller may keep the tree for its next run.

proc defaultOptions*(): PublishOptions =
  PublishOptions(chain: "", writer: "publisher-" & $getCurrentProcessId(),
                 takeLease: true, haltBeforePointer: false, maxContentUploads: 0,
                 refreshContent: false, mergeRegistry: false, allowNewChain: false,
                 pointerCas: false)

func supersedes*(key: string, opts: PublishOptions): bool =
  ## Whether a stored key whose bytes differ is rewritten by this run without `--refresh`. A
  ## block object always is. A trace record or a transaction's facts only under `--pointer-cas`: that is the run that
  ## states the generation it was built on, which `assertTraceRecordsSupersedable` needs to
  ## tell a stopped publish's leftover from a record a reader read. Without it a differing
  ## record is kept, as it always was, and named in `traceRecordsKept`.
  supersedableKey(key) and (opts.pointerCas or not isTransactionKey(key))

# ---------------------------------------------------------------------------
# Lease (§2.3): one writer per chain, enforced by an atomic putIfAbsent.
# Kept under a reserved `_leases/` prefix, outside the browser-visible namespace.
# ---------------------------------------------------------------------------

const leasePrefix = "_leases"

proc leaseKey*(chain: string): string = leasePrefix / chain & ".lock"

const registryLeaseName* = "registry"
  ## `_leases/registry.lock` serialises every read-merge-write of `sitemap.xml` (S2). It
  ## has the registry's name because it once held that merge too, which is a
  ## compare-and-set now (R4). It is a name no chain may take, because chain slugs are
  ## lowercase-hyphenated and a chain called `registry` would collide with this lease and
  ## with nothing else.

var leaseHeld*: proc (key: string) {.nimcall.} = nil
var leaseDropped*: proc (key: string) {.nimcall.} = nil
  ## Hooks for a caller that must release held leases from a SIGTERM handler
  ## (`blocktracer_publish.nim`). A handler cannot ask the publisher which leases
  ## it holds, so it is told as they are taken and released.

proc acquireLease*(store: ObjectStore, chain, writer: string): bool =
  result = store.putIfAbsent(leaseKey(chain), writer & "\n")
  if result and leaseHeld != nil: leaseHeld(leaseKey(chain))

proc releaseLease*(store: ObjectStore, chain, writer: string) =
  ## Only the holder releases. A stale lease is never broken by anyone else — see
  ## `recoverOwnLease` for the one case a writer may delete one.
  let (data, ok) = store.get(leaseKey(chain))
  if ok and data.strip() == writer:
    store.del(leaseKey(chain))
  if leaseDropped != nil: leaseDropped(leaseKey(chain))

# ── OWN-LEASE RECOVERY (Publishing-And-Caching §2.5) ─────────────────────────
#
# A lease taken with `putIfAbsent` and never auto-broken wedges its chain for
# EVERY writer, CI included, when its holder is SIGKILLed, OOM-killed or timed
# out. A TTL would fix that and break something else: CI's `--refresh` publishes
# have held a lease for 5+ hours. So the rule is narrower than a TTL — a writer
# may delete a lease only when it can PROVE the lease is its own and dead:
#
#   own   the writer id has this writer's unit AND this host's machine id, a pair
#         only one unit on one host ever writes, and systemd never overlaps a
#         oneshot with itself;
#   dead  on this unit and host, the holder's pid is gone (`kill(pid, 0)` fails
#         with ESRCH), whatever boot it ran in; or this boot is known, both
#         ids record a boot, and the holder's is not this boot.
#
# Writer ids that do not parse are never "own". Another writer's lease is never
# deleted by anything in this module.
#
# A boot id is UNKNOWN when this process cannot read its own (a unit with
# `ProcSubset=pid`, a restricted /proc) or when the lease or this writer's id
# records an empty one (what an id built from an unreadable boot id carries).
# An unknown boot never makes a lease dead, and it does not need to for the
# one proof left: a missing pid is dead in any boot. What it leaves undecided
# is a LIVE pid, which proves nothing across boots because pids are reused, so
# that lease is kept and the refusal is named `boot-id-unknown`. This process's
# own pid is always live.

type WriterId* = object
  unit*, machine*, boot*: string
  pid*: int

proc parseWriterIdFields(s: string, allowEmptyBoot: bool):
                        tuple[id: WriterId, ok: bool] =
  let w = s.strip()
  let at = w.rfind('@')
  if at <= 0: return
  let f = w[at + 1 .. ^1].split(':')
  if f.len < 3 or f[0].len == 0: return
  if f[1].len == 0 and not allowEmptyBoot: return
  var pid = 0
  try: pid = parseInt(f[2]) except ValueError: return
  # A pid is a positive pid_t: `pidAliveHere` hands it to kill(2), and a value
  # outside pid_t's range would raise on the conversion instead of answering.
  if pid <= 0 or pid > int(high(Pid)): return
  (WriterId(unit: w[0 ..< at], machine: f[0], boot: f[1], pid: pid), true)

proc parseWriterId*(s: string): tuple[id: WriterId, ok: bool] =
  ## `<unit>@<machine-id>:<boot-id>:<pid>[:<nonce>]`. Every field but the nonce
  ## must be present; an empty boot id does not parse, and neither does a pid
  ## that is not a positive pid_t.
  parseWriterIdFields(s, allowEmptyBoot = false)

type LeaseVerdict* = enum
  ## Why a writer may, or may not, delete a lease. The string values are the
  ## names the CLI reports.
  lvAbsent = "absent"               ## no lease to recover
  lvNotOwn = "not-own"              ## another unit's, another host's, or unparseable
  lvLive = "live"                   ## own, and its process may still be running
  lvBootUnknown = "boot-id-unknown" ## own unit and host, its pid is alive, and
                                    ## the boot it ran in cannot be confirmed:
                                    ## this boot cannot be read, or the lease or
                                    ## this writer's id records an empty one.
                                    ## Treated as live
  lvDead = "dead"                   ## own, and provably dead

proc ownLeaseVerdict*(holder, mine: string, currentBoot: Option[string],
                      pidAlive: proc (pid: int): bool): LeaseVerdict =
  ## Pure: judge `holder` (a lease body) against `mine` (this writer's id).
  ## `currentBoot` is `none` when this process cannot read its boot id.
  # Parsed allowing an empty boot field: on this unit and host such a lease is
  # still own, and judged by its pid alone.
  let (h, hok) = parseWriterIdFields(holder, allowEmptyBoot = true)
  let (m, mok) = parseWriterIdFields(mine, allowEmptyBoot = true)
  if not (hok and mok): return lvNotOwn
  if h.unit != m.unit or h.machine != m.machine: return lvNotOwn
  let bootKnown = currentBoot.isSome and h.boot.len > 0 and m.boot.len > 0
  if bootKnown and h.boot != currentBoot.get: return lvDead
  if h.pid == m.pid: return lvLive        # this very process: not dead
  if not pidAlive(h.pid): return lvDead   # gone: dead in any boot
  # Alive. In this boot that is a live holder; across boots it proves nothing.
  if bootKnown: lvLive else: lvBootUnknown

proc ownDeadLease*(holder, mine: string, currentBoot: Option[string],
                   pidAlive: proc (pid: int): bool): bool =
  ## Pure: is `holder` (a lease body) a lease of `mine`'s unit on `mine`'s host
  ## that provably no longer has a live process behind it?
  ownLeaseVerdict(holder, mine, currentBoot, pidAlive) == lvDead

proc pidAliveHere*(pid: int): bool =
  ## `kill(pid, 0)`: alive unless the kernel says there is no such process.
  posix.kill(Pid(pid), 0) == 0 or errno == EPERM

const bootIdPath* = "/proc/sys/kernel/random/boot_id"

proc currentBootId*(path = bootIdPath): Option[string] =
  ## This boot's id, or `none` when it cannot be read (a unit with
  ## `ProcSubset=pid`, a restricted /proc) or reads empty. `path` exists so a
  ## test can stand in for an unreadable /proc.
  let b = try: readFile(path).strip()
          except CatchableError: ""
  if b.len > 0: some(b) else: none(string)

proc tryRecoverOwnLease*(store: ObjectStore, name, mine: string,
                         currentBoot = currentBootId(),
                         pidAlive: proc (pid: int): bool = pidAliveHere):
                        tuple[recovered: bool, reason: LeaseVerdict] =
  ## Delete `_leases/<name>.lock` iff it is `mine`'s own dead lease, and say
  ## why not otherwise. The read and the delete are not atomic, and need not be:
  ## the only writer that can create a lease with this unit-and-host prefix is
  ## this unit, and this unit is the one running.
  let (data, ok) = store.get(leaseKey(name))
  if not ok: return (false, lvAbsent)
  let v = ownLeaseVerdict(data, mine, currentBoot, pidAlive)
  if v != lvDead: return (false, v)
  store.del(leaseKey(name))
  (true, lvDead)

proc recoverOwnLease*(store: ObjectStore, name, mine: string,
                      currentBoot = currentBootId(),
                      pidAlive: proc (pid: int): bool = pidAliveHere): bool =
  ## `tryRecoverOwnLease`, answering only whether the lease was deleted.
  tryRecoverOwnLease(store, name, mine, currentBoot, pidAlive).recovered

proc listed(store: ObjectStore, prefix: string): seq[string] =
  ## `store.list`, whose failure refuses the publish by name.
  try: store.list(prefix)
  except CatchableError as e:
    raise newException(PublishError, "the origin's keys under '" & prefix &
      "' are not known, so nothing is decided from them: " & e.msg)

proc breakStaleLeases*(store: ObjectStore): seq[tuple[key, holder: string]] =
  ## Delete EVERY lease under `_leases/`, whoever holds it, and return each key with the
  ## holder it named. This is the operator's "a lease present now is stale" step, for an
  ## origin that only one serialized workflow writes (its concurrency group runs one
  ## publish at a time, so a lease left there belongs to a run that was killed). It
  ## breaks the single-writer guarantee for any writer that is in fact running, which is
  ## why it is only ever an explicit choice (`blocktracer-publish --break-stale-leases`),
  ## and it runs only after the run's container scan has passed (`afterScan`), so a run
  ## the scan refuses deletes nothing (SEC-962).
  for key in listed(store, leasePrefix & "/"):
    if not key.endsWith(".lock"): continue
    let (data, ok) = store.get(key)
    store.del(key)
    result.add (key, (if ok: data.strip() else: ""))

# ---------------------------------------------------------------------------
# Tree enumeration.
# ---------------------------------------------------------------------------

proc enumerateTree(treeDir: string): seq[string] =
  ## All tree-relative keys, excluding the lease namespace and temp files.
  for p in walkDirRec(treeDir):
    let rel = p.relativePath(treeDir).replace('\\', '/')
    if rel.startsWith(leasePrefix & "/"): continue
    if ".tmp." in rel: continue
    result.add rel
  result.sort()

proc traceContentHash(manifestJson: string): string =
  ## The stored container hash the input-addressed skip compares against
  ## (Publishing-And-Caching §2.1 / Pipeline-Architecture §3.6).
  try: parseJson(manifestJson){"container"}{"hash"}.getStr
  except CatchableError: ""

# ---------------------------------------------------------------------------
# The publishing cycle for one chain.
# ---------------------------------------------------------------------------

proc discoverChains(treeDir: string): seq[string] {.used.} =
  let d = treeDir / "d"
  if not dirExists(d): return
  for entry in walkDir(d):
    if entry.kind == pcDir: result.add extractFilename(entry.path)
  result.sort()

proc keyBelongs(k, chain: string, treeChains: seq[string]): bool =
  ## Whether a publish of `chain` carries tree key `k`: `d/{chain}/`, `src/{chain}/`,
  ## the chain's own entry pages, and every site-level key (see `publishChain`, "AN
  ## ALLOWLIST DROPPED EIGHT OBJECTS SILENTLY").
  if k.startsWith("d/"): return k.startsWith("d/" & chain & "/")
  # Source bundles are filed per chain under /src/{chain}/ (Source-Resolution
  # §5). Without this, a manifest's `sourceBundles` recommendation is published
  # while the bundle it names never is, and the debugger steps through code it
  # cannot display.
  if k.startsWith("src/"): return k.startsWith("src/" & chain & "/")
  let seg = k.split('/')[0]
  if seg in treeChains: return seg == chain          # some chain's entry pages
  return true                                        # site-level: every chain carries it

proc servedKeysOfRun*(treeDir: string, chains: seq[string]): seq[string] =
  ## Every tree key a publish of `chains` from `treeDir` uploads, skips, compares or
  ## rewrites: the union of each chain's cycle (`keyBelongs`), less `sitemap.xml`, which
  ## is merged from the store and never uploaded. Sorted.
  let treeChains = discoverChains(treeDir)
  for k in enumerateTree(treeDir):
    if k == "sitemap.xml": continue
    for c in chains:
      if keyBelongs(k, c, treeChains):
        result.add k
        break

# ---------------------------------------------------------------------------
# The registry merge (Publishing-And-Caching §2.5, R1–R5).
# ---------------------------------------------------------------------------
#
# The registry is ONE global object and, once more than one unattended publisher
# exists, every one of them writes it. A tree that holds one chain cannot carry
# the other chains' rows except by copying them from somewhere, and the only
# place that is current is the store. So a merged publish reads the stored
# registry, replaces the rows of the chains it publishes, and writes the result:
#
#   R1  other chains' rows are copied verbatim from the store
#   R2  a chain the store does not list is refused unless `allowNewChain`,
#       because adding a slug is promotion (Deployment-And-Operations §6c.3)
#   R3  the stored default recorder pin is KEPT and `recorders` is unioned; a
#       tree whose traced rows rely on a different default is refused
#   R4  the merge is written only while the stored registry is the one it was made from
#       (a compare-and-set, tried again on a loss). No lease: a dead holder of one may not
#       stop the other chains
#   R5  the publish carries no whole-site object the render pack did not declare
#
# A merge that changes nothing is not written.

proc treeRegistryRel*(treeDir: string): string =
  ## The tree's `registry/chains.v*.json`, or "" when it carries none. The
  ## contract version lives in the filename, so the tree is asked, not told.
  let regDir = treeDir / "registry"
  if not dirExists(regDir): return ""
  for kind, path in walkDir(regDir):
    let base = extractFilename(path)
    if kind == pcFile and base.startsWith("chains.v") and base.endsWith(".json"):
      return "registry/" & base
  ""

proc unrecordedTracedRows*(treeDir, chain: string, limit = 5): seq[string] =
  ## Files under `d/<chain>/` holding a traced execution (`ready` or `divergent`)
  ## that names no recorder of its own. Such a row is addressed under the chain's
  ## DEFAULT pin, so it is only correct under the default it was ingested with.
  proc walk(n: JsonNode): bool =
    case n.kind
    of JObject:
      let av = n{"availability"}
      if av != nil and av.kind == JString and av.getStr in ["ready", "divergent"] and
         n{"recorder"} == nil:
        return true
      for _, v in n.pairs:
        if walk(v): return true
    of JArray:
      for v in n.items:
        if walk(v): return true
    else: discard
    false
  let base = treeDir / "d" / chain
  if not dirExists(base): return
  for path in walkDirRec(base):
    if not path.endsWith(".json"): continue
    let data = readFile(path)
    if "\"availability\"" notin data: continue
    var j: JsonNode
    try: j = parseJson(data) except CatchableError: continue
    if walk(j):
      result.add path.relativePath(treeDir)
      if result.len >= limit: return

proc traceSchemaConflict*(stored, tree: JsonNode, chain: string): string =
  ## R6. "" when `tree`'s row for `chain` addresses its traces under the stored
  ## row's `traceSchema` (or either side states none); otherwise the refusal,
  ## naming both.
  let s = stored{"chains"}{chain}{"traceSchema"}.getStr
  let t = tree{"chains"}{chain}{"traceSchema"}.getStr
  if s.len == 0 or t.len == 0 or s == t: return ""
  "R6: chain '" & chain & "' is registered with traceSchema '" & s & "' and this " &
    "tree addresses its traces under '" & t & "'. Pages and clients derive every " &
    "trace address from the registered schema, so these containers would be " &
    "published where nothing looks for them, and a merge would strand every trace " &
    "already published under '" & s & "'. Label the producer from its containers' " &
    "own header (the schema the bytes are), or move the chain to the new schema " &
    "deliberately, with its published traces."

proc assertTraceSchemaAgreesWithStore*(store: ObjectStore, treeDir, chain: string,
                                       keys: seq[string]) =
  ## R6 against the store. FAILS CLOSED: a stored registry the store did not answer for, or
  ## that does not parse, refuses the publish, because "could not check" is not "agrees".
  ## An ABSENT registry has no row to disagree with.
  let treeReg = treeRegistryRel(treeDir)
  if treeReg.len == 0 or not keys.anyIt(it.startsWith("t/")): return
  let (data, outcome) = store.fetch(treeReg)
  case outcome
  of foAbsent: return
  of foUnreadable:
    raise newException(PublishError,
      "R6: cannot read the stored " & treeReg & ", so this tree's traceSchema cannot be " &
      "checked against the registered one; refusing rather than publishing traces that " &
      "may be addressed where nothing looks")
  of foFound:
    var stored: JsonNode
    try: stored = parseJson(data)
    except JsonParsingError as e:
      raise newException(PublishError,
        "R6: the stored " & treeReg & " does not parse (" & e.msg & "); refusing")
    let why = traceSchemaConflict(stored, parseJson(readFile(treeDir / treeReg)), chain)
    if why.len > 0: raise newException(PublishError, why)

proc mergeRegistryRows*(stored, tree: JsonNode, chains: seq[string],
                        allowNewChain: bool,
                        unrecorded: proc (chain: string): seq[string]): JsonNode =
  ## Pure merge of `tree`'s rows for `chains` into `stored` (R1–R3). Raises
  ## `PublishError` on an R2 or R3 refusal.
  result = stored.copy()
  if result{"chains"} == nil or result["chains"].kind != JObject:
    result["chains"] = newJObject()
  for c in chains:
    let t = tree{"chains"}{c}
    if t == nil:
      raise newException(PublishError,
        "refusing a merged publish of '" & c & "': this tree's registry has no row " &
        "for it, so there is nothing to merge")
    let s0 = stored{"chains"}{c}
    if s0 == nil:
      if not allowNewChain:
        raise newException(PublishError,
          "R2: refusing to add chain '" & c & "' to the stored registry. Adding a " &
          "slug is a promotion (Deployment-And-Operations §6c.3), not a routine " &
          "publish; pass --allow-new-chain on the run that is that decision.")
      result["chains"][c] = t.copy()
      continue
    var row = t.copy()
    let sPin = s0{"recorder"}{"build"}.getStr
    let tPin = t{"recorder"}{"build"}.getStr
    if sPin.len > 0:
      row["recorder"] = s0["recorder"].copy()
      if tPin.len > 0 and tPin != sPin:
        let bad = unrecorded(c)
        if bad.len > 0:
          raise newException(PublishError,
            "R3: chain '" & c & "' is pinned in the store to recorder build '" & sPin &
            "' and this tree was ingested under default '" & tPin & "'. The merge " &
            "keeps the stored default, so a traced row that names no recorder would " &
            "be addressed under the wrong build — e.g. " & bad.join(", ") &
            ". Every such row must carry `recordedBy`.")
    # `recorders` is the union, by build, sorted as `ingest.nim` sorts it.
    var byBuild = initTable[string, JsonNode]()
    for src in [s0{"recorders"}, t{"recorders"}]:
      if src != nil and src.kind == JArray:
        for r in src.items:
          let b = r{"build"}.getStr
          if b.len > 0 and not byBuild.hasKey(b): byBuild[b] = r.copy()
    if byBuild.len > 0:
      var builds = toSeq(byBuild.keys)
      builds.sort()
      var arr = newJArray()
      for b in builds: arr.add byBuild[b]
      row["recorders"] = arr
    result["chains"][c] = row

proc wholeSiteKeys*(treeDir: string, chains: seq[string]): seq[string] =
  ## R5: the keys a publish of `chains` would carry that are scoped to no chain
  ## and are not content-addressed (`t/**`) or the registry.
  let treeChains = discoverChains(treeDir)
  for k in enumerateTree(treeDir):
    if k.startsWith("t/") or k.startsWith("registry/"): continue
    if k.startsWith("d/") or k.startsWith("src/"): continue
    let seg = k.split('/')[0]
    # A chain's entry pages are scoped to it whether or not this tree also
    # carries its data (a pages-only pack does not).
    if seg in treeChains or seg in chains: continue
    result.add k

proc assertMergedPublishIsScoped*(treeDir: string, chains, declared: seq[string]) =
  let allowed = toHashSet(declared)
  var extra: seq[string]
  for k in wholeSiteKeys(treeDir, chains):
    if k notin allowed: extra.add k
  if extra.len > 0:
    raise newException(PublishError,
      "R5: refusing a merged publish that carries " & $extra.len & " whole-site " &
      "object(s) its render pack did not declare, e.g. " &
      extra[0 ..< min(5, extra.len)].join(", ") & ". A one-chain tree's whole-site " &
      "objects were built without the other chains and would overwrite theirs.")

proc mergeRegistryUnderCas*(store: ObjectStore, treeDir, rel: string,
                            chains: seq[string], opts: PublishOptions,
                            res: var PublishResult, tries = 5) =
  ## R4. The store is read, the merge redone against what is there NOW, and the result
  ## written only while nobody changed the registry since that read, and only if it differs.
  ## NO LEASE: a holder that was killed would keep every other chain from publishing until
  ## its own unit ran again. Beaten in every try, the publish is refused before the switch,
  ## and the same tree may be offered again (`PublishRetryError`).
  var r = initRand(getCurrentProcessId() + int(epochTime() * 1000))
  let tree = parseJson(readFile(treeDir / rel))
  for attempt in 1 .. tries:
    let (data, outcome, etag) = store.fetchTagged(rel)
    var settled = false
    case outcome
    of foUnreadable:
      raise newException(PublishError, "cannot read " & rel & "; refusing to merge")
    of foAbsent:
      if not opts.allowNewChain:
        raise newException(PublishError,
          "R2: the store holds no " & rel & ", so every chain in this publish would " &
          "be new; pass --allow-new-chain on the run that is that decision.")
      settled = store.putIfAbsent(rel, readFile(treeDir / rel))
      res.registryWritten = settled
    of foFound:
      let stored = parseJson(data)
      let merged = mergeRegistryRows(stored, tree, chains, opts.allowNewChain,
        proc (c: string): seq[string] = unrecordedTracedRows(treeDir, c))
      # The drop guard, again, as a check on the merge rather than on the tree.
      let storedChains = stored{"chains"}
      if storedChains != nil and storedChains.kind == JObject:
        for name, _ in storedChains.pairs:
          if merged{"chains"}{name} == nil:
            raise newException(PublishError, "merge dropped chain " & name)
      if merged == stored: settled = true
      else:
        settled = store.putIfMatch(rel, pretty(merged) & "\n", etag)
        res.registryWritten = settled
    if settled:
      res.registryMerged = true
      res.pointersWritten.add rel
      return
    if attempt < tries: sleep(200 + r.rand(800))
  raise newException(PublishRetryError, "R4: another publish changed " & rel & " during each of " &
    $tries & " tries; nothing was switched")

# ---------------------------------------------------------------------------
# The hash index's descriptor: one object that every chain's publish changes.
# ---------------------------------------------------------------------------
#
# `idx/hash/meta.json` names the index's base and the layers that publishes added
# (`client/src/hash_index.addIndexLayer`). A pack builds it from the stored one, minutes
# before the publish. Written as it is, it would drop a layer that another chain's publish
# added meanwhile, and search would not find that chain's newest transactions. So a merged
# publish reads the stored descriptor again, replaces only its own chain's layers in it, and
# writes it only while nobody changed it since that read (`putIfMatch`).
#
# An index that is not written is not made good by a later pack, which starts from the stored
# descriptor. So a run that could not write it, for a reason that can pass, publishes its
# pages, tries once more at its end, and then asks to be run again (`PublishRaceError`).
#
# A tree that carries BASE parts (a whole-site release, `--rebuild-hash-index`) replaces the
# whole index on purpose, and its descriptor is written as it is. The caller has to say so: a
# merged publish carries only the whole-site keys it was given with `--declared-globals` (R5),
# and a pack never declares a base part, so a tick whose tree held one is refused.

const hashIndexDescriptor* = "idx/hash/meta.json"

func isHashIndexBasePart(k: string): bool =
  ## `idx/hash/{format}/{prefix}.bin`; a layer's part has one segment more.
  k.startsWith("idx/hash/") and k.endsWith(".bin") and k.count('/') == 3

proc mergeHashIndexDescriptor*(stored, tree: JsonNode, chain: string): JsonNode =
  ## `stored`, with the layers of `chain` replaced by those `tree` names, in every format both
  ## know. The base and the layers of every other chain, or of none, stay as stored.
  proc withLayers(node, ours: JsonNode): JsonNode =
    if node{"prefixLen"} != ours{"prefixLen"}:
      raise newException(PublishError, "the stored " & hashIndexDescriptor &
        " has another prefixLen than this tree's layers")
    result = node.copy()
    var layers = newJArray()
    let mine = ours{"deltas"}.getElems.filterIt(it{"chain"}.getStr == chain)
    for d in node{"deltas"}.getElems:
      if d{"chain"}.getStr != chain or d in mine: layers.add d
    for d in mine:
      if d notin layers.getElems: layers.add d
    if layers.len > 0 or node.hasKey("deltas"): result["deltas"] = layers
  if stored.kind != JObject or stored{"indexVersion"} != tree{"indexVersion"}:
    raise newException(PublishError, "the stored " & hashIndexDescriptor &
      " is of another format than this tree's")
  result = withLayers(stored, tree)
  if stored{"versions"} != nil:
    var versions = newJArray()
    for v in stored{"versions"}.getElems:
      let ours = tree{"versions"}.getElems.filterIt(it{"version"} == v{"version"})
      if ours.len != 1:
        raise newException(PublishError, "the stored " & hashIndexDescriptor & " names format " &
          v{"version"}.getStr & ", for which this tree has no layers")
      versions.add withLayers(v, ours[0])
    result["versions"] = versions

proc mergeHashIndexUnderCas*(store: ObjectStore, treeDir, chain: string,
                             res: var PublishResult, tries = 5) =
  ## Bounded, and never raises: an index that cannot be written must not keep the chain's
  ## pages back. What went wrong is said on stderr and in `hashIndexNotWritten`.
  ## `hashIndexRetry` tells the two kinds apart: a store that failed or other publishes that
  ## were quicker can go better next time; a descriptor that is damaged or of another format
  ## cannot, and is left alone.
  var r = initRand(getCurrentProcessId() + int(epochTime() * 1000))
  var why = ""
  res.hashIndexRetry = false
  try:
    let text = readFile(treeDir / hashIndexDescriptor)
    let tree = parseJson(text)
    for attempt in 1 .. tries:
      var written = false
      var stored: JsonNode
      var tag = ""
      var absent = false
      try:
        let (data, outcome, etag) = store.fetchTagged(hashIndexDescriptor)
        tag = etag
        case outcome
        of foUnreadable: why = "the store did not answer for it"
        of foAbsent: absent = true
        of foFound: stored = parseJson(data)
      except JsonParsingError: raise
      except CatchableError as e: why = e.msg
      if absent or stored != nil:
        let merged = (if absent: tree else: mergeHashIndexDescriptor(stored, tree, chain))
        if stored != nil and merged == stored:   # also a write that did land, though it failed here
          res.hashIndexMerged = true
          res.hashIndexNotWritten = ""
          return
        try:
          written = (if absent: store.putIfAbsent(hashIndexDescriptor, text)
                     else: store.putIfMatch(hashIndexDescriptor, pretty(merged), tag))
          why = "another publish changed it during each of " & $attempt & " tries"
        except CatchableError as e: why = e.msg
      if written:
        res.hashIndexMerged = true
        res.hashIndexWritten = true
        res.hashIndexNotWritten = ""
        res.pointersWritten.add hashIndexDescriptor
        return
      if attempt < tries: sleep(100 + r.rand(400))
    res.hashIndexRetry = true
  except CatchableError as e: why = e.msg
  res.hashIndexNotWritten = why
  stderr.writeLine "hash index: ", hashIndexDescriptor, " NOT WRITTEN (", why, "). The pages of '",
    chain, "' are published all the same; search does not find what this publish added."

# ---------------------------------------------------------------------------
# The sitemap index (Publishing-And-Caching §2.5, S1): a merged pointer, like the registry.
# ---------------------------------------------------------------------------
#
# `sitemap.xml` is ONE global object over every chain's parts (`sitemap/site.xml`,
# `sitemap/{chain}/lists.xml`, `…/e{epoch}.xml`, `…/a{c}.xml`). A tree holds one chain's
# parts, so an index built from a tree names one chain, and uploading it would drop the
# others' parts from search. So the tree's own `sitemap.xml` is NEVER uploaded; the index
# is built here, from the STORE's parts plus this tree's, under a lease of its own:
#
#   S1  every part this tree carries is at most 50,000 URLs and 50 MB (the protocol's cap);
#       refused before anything is uploaded
#   S2  read-merge-write under `_leases/registry.lock`: the merge lists the parts in the store
#       and reads the index, and no single object's tag covers both. A dead holder only defers
#       the sitemap (S7), never a chain
#   S3  the index names every part the stored index named; one it named that the store no
#       longer holds is refused, never silently dropped
#   S4  every part the index names is in the store (listed after this publish's uploads)
#   S5  a stored single-urlset sitemap.xml (the pre-S1 format) is replaced by the index
#   S6  a merge that changes nothing is not written
#   S7  the merge runs AFTER the chain's pointer flip; a busy lease is retried (3 tries, jittered),
#       and a merge still refused is DEFERRED, never a failed chain publish (the next tick retries)
#   S8  a part an operator FORGOT (a logged tombstone, `forgetSitemapPart`) is left out of the
#       index and never refused for being missing: the way out of S3 for a lost or demoted part
#   S9  sitemap.xml and every part are uploaded Cache-Control "public, max-age=300,
#       stale-while-revalidate=86400": mutable and short, never immutable (§2.9)

type SitemapLeaseBusy* = object of PublishError

const sitemapTombstonePrefix* = "sitemap/_forgotten/"

proc forgetSitemapPart*(store: ObjectStore, part, reason, writer: string) =
  ## S8. The operator's explicit, logged step for a part that is lost, or deleted on purpose
  ## (a demoted chain): a tombstone the merge honours. It deletes nothing.
  if not (part.startsWith("sitemap/") and part.endsWith(".xml")) or ".." in part or
     part.startsWith(sitemapTombstonePrefix):
    raise newException(PublishError, "forget: '" & part & "' is not a sitemap part key")
  if reason.strip.len == 0:
    raise newException(PublishError, "forget: a reason is required; it is the record")
  let body = $(%*{"format": "blocktracer/sitemap-forget@1", "part": part, "reason": reason,
                  "writer": writer, "at": $now().utc})
  store.put(sitemapTombstonePrefix & part & ".json", body & "\n")
  stderr.writeLine "sitemap: FORGOT ", part, " (", reason, ") by ", writer

const sitemapPartMaxUrls* = 50_000
const sitemapPartMaxBytes* = 50 * 1024 * 1024

func isSitemapPart*(k: string): bool =
  k.startsWith("sitemap/") and k.endsWith(".xml")

func sitemapLocs*(xml: string): seq[string] =
  ## Every `<loc>` value, in order.
  var i = 0
  while true:
    let a = xml.find("<loc>", i)
    if a < 0: break
    let b = xml.find("</loc>", a)
    if b < 0: break
    result.add xml[a + 5 ..< b].strip
    i = b + 6

func sitemapPartProblem*(key, xml: string): string =
  ## S1. "" when the part is within the protocol's limits.
  if xml.len > sitemapPartMaxBytes:
    return "S1: sitemap part " & key & " is " & $xml.len & " bytes, over the protocol's " &
      $sitemapPartMaxBytes
  let n = xml.count("<url>")
  if n > sitemapPartMaxUrls:
    return "S1: sitemap part " & key & " names " & $n & " URLs, over the protocol's " &
      $sitemapPartMaxUrls & "; split it"
  ""

func siteOriginOf*(xml: string): string =
  ## `scheme://host` of the first `<loc>` (a part's pages are on the site's own origin).
  let locs = sitemapLocs(xml)
  if locs.len == 0: return ""
  let u = locs[0]
  let s = u.find("://")
  if s < 0: return ""
  let e = u.find('/', s + 3)
  if e < 0: u else: u[0 ..< e]

func sitemapIndexXml*(origin: string, parts: seq[string]): string =
  result = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
  result.add "<sitemapindex xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n"
  for p in parts:
    result.add "  <sitemap><loc>" & origin & "/" & p & "</loc></sitemap>\n"
  result.add "</sitemapindex>\n"

proc mergeSitemapIndexUnderLease*(store: ObjectStore, treeDir: string, treeParts: seq[string],
                                  writer: string, res: var PublishResult) =
  ## S2–S6. `treeParts` are already uploaded and confirmed.
  var origin = ""
  for p in treeParts:
    origin = siteOriginOf(readFile(treeDir / p))
    if origin.len > 0: break
  if origin.len == 0:
    raise newException(PublishError, "sitemap: no part this tree carries names a page, so " &
      "the site origin for the index is unknown; refusing to write sitemap.xml")
  if not store.putIfAbsent(leaseKey(registryLeaseName), writer & "\n"):
    raise newException(SitemapLeaseBusy,
      "registry lease " & leaseKey(registryLeaseName) & " is held by another writer; " &
      "refusing to write sitemap.xml outside it (S2). Retry next tick.")
  if leaseHeld != nil: leaseHeld(leaseKey(registryLeaseName))
  try:
    var forgotten = initHashSet[string]()
    var inStore = initHashSet[string]()
    for k in listed(store, "sitemap/"):
      if k.startsWith(sitemapTombstonePrefix) and k.endsWith(".xml.json"):
        forgotten.incl k[sitemapTombstonePrefix.len ..< k.len - ".json".len]
      elif isSitemapPart(k) and not k.startsWith(sitemapTombstonePrefix):
        inStore.incl k
    for f in forgotten: inStore.excl f                      # S8
    for p in treeParts:
      if p in forgotten: continue
      if p notin inStore:
        raise newException(PublishError, "S4: sitemap part " & p & " was uploaded and the " &
          "store does not list it; refusing to name it in sitemap.xml")
    let (data, outcome) = store.fetch("sitemap.xml")
    var named: seq[string]
    case outcome
    of foUnreadable:
      raise newException(PublishError, "cannot read sitemap.xml; refusing to merge (S2)")
    of foAbsent: discard
    of foFound:
      if "<sitemapindex" in data:
        for loc in sitemapLocs(data):
          let i = loc.find("/sitemap/")
          if i < 0:
            raise newException(PublishError, "S3: the stored sitemap.xml names " & loc &
              ", which is not a sitemap part; refusing to rewrite it")
          named.add loc[i + 1 .. ^1]
      else:
        res.sitemapLegacyReplaced = true             # S5
    for p in named:
      if p notin inStore and p notin forgotten:
        raise newException(PublishError, "S3: the stored sitemap.xml names " & p & ", and " &
          "the store does not hold it; refusing to drop it silently or to name a missing part")
    var parts = toSeq(inStore)
    parts.sort()
    let merged = sitemapIndexXml(origin, parts)
    res.sitemapIndexParts = parts.len
    if outcome != foFound or merged != data:          # S6
      let tmp = getTempDir() / "bt-sitemap-index-" & $getCurrentProcessId() & ".xml"
      writeFile(tmp, merged)
      defer: removeFile(tmp)
      store.putMany(@[BulkItem(key: "sitemap.xml", srcPath: tmp)])
      res.sitemapIndexWritten = true
      res.pointersWritten.add "sitemap.xml"
  finally:
    releaseLease(store, registryLeaseName, writer)

proc mergeSitemapIndexAfterFlip*(store: ObjectStore, treeDir: string, treeParts: seq[string],
                                 writer: string, res: var PublishResult, tries = 3) =
  ## S7. Retries a busy lease with jitter; any refusal left is DEFERRED, never raised: the
  ## chain's pointer has already flipped, and the next tick merges again.
  var r = initRand(getCurrentProcessId() + int(epochTime() * 1000))
  for attempt in 1 .. tries:
    try:
      mergeSitemapIndexUnderLease(store, treeDir, treeParts, writer, res)
      res.sitemapIndexDeferred = ""
      return
    except SitemapLeaseBusy as e:
      res.sitemapIndexDeferred = e.msg
      if attempt < tries: sleep(500 + r.rand(1500))
    except PublishError as e:
      res.sitemapIndexDeferred = e.msg
      break
  stderr.writeLine "sitemap: index merge DEFERRED to the next tick: ", res.sitemapIndexDeferred

# ---------------------------------------------------------------------------
# Scoped listing: the store is listed under the prefixes this publish touches,
# never as a whole (`listMeta("")` listed 386,502 objects on 2026-11-02).
# ---------------------------------------------------------------------------

proc coveringPrefixes(out0: var seq[string]): seq[string] =
  ## Sorted, with every prefix another prefix already covers dropped.
  out0.sort()
  for p in out0:
    if result.len > 0 and p.startsWith(result[^1]) and result[^1].endsWith("/"):
      continue
    if result.len > 0 and result[^1] == p: continue
    result.add p

proc listingPrefixes*(keys: seq[string], exactBelow = 8, budget = 64): seq[string] =
  ## Every key is covered by exactly the prefixes returned. Keys are grouped by
  ## directory; a directory contributing fewer than `exactBelow` keys is listed
  ## key by key (one request each), a larger one as a whole — so a delta's few new
  ## blocks do not list every block the chain has.
  ##
  ## ── AND AT MOST `budget` OF THEM, BECAUSE EACH ONE IS A PROCESS ───────────
  ##
  ## The rule above is right for a delta and ruinous for a site. A static site is
  ## one `index.html` per directory, so "fewer than 8 keys" is true of nearly every
  ## directory in it, and a 21,165-file tree became ~20,000 single-key listings —
  ## each its own `aws` process, before a single byte was uploaded. Run 47370444679
  ## spent 3 h 49 min there and was cancelled.
  ##
  ## So when the fine answer exceeds `budget`, it is coarsened: every key deeper
  ## than `d` directories is covered by its ancestor directory at depth `d`, for
  ## the DEEPEST `d` that fits. Coarser listings return more keys than the tree
  ## needs, which costs pages of 1000 inside one process — not processes. The
  ## coarsening stops at depth 1: the store is still never listed as a whole
  ## (`listMeta("")` listed 386,502 objects on 2026-11-02), so a key at the root
  ## is always listed exactly. A delta under the budget lists exactly what it did.
  var byDir = initOrderedTable[string, seq[string]]()
  var maxDepth = 0
  for k in keys:
    let i = k.rfind('/')
    let dir = if i < 0: "" else: k[0 .. i]
    byDir.mgetOrPut(dir, @[]).add k
    maxDepth = max(maxDepth, k.count('/'))
  # The fine answer: where each key is listed when nothing is coarsened.
  var fine = initTable[string, string]()
  for dir, ks in byDir:
    for k in ks:
      fine[k] = if dir.len == 0 or ks.len < exactBelow: k else: dir
  var out0: seq[string]
  for k in keys: out0.add fine[k]
  result = coveringPrefixes(out0)
  if result.len <= budget: return
  for d in countdown(maxDepth - 1, 1):
    var coarse: seq[string]
    for k in keys:
      if k.count('/') > d:
        coarse.add k.split('/')[0 ..< d].join("/") & "/"
      else:
        coarse.add fine[k]
    result = coveringPrefixes(coarse)
    if result.len <= budget: return

proc listScoped(store: ObjectStore, prefixes: seq[string]): Table[string, StoredMeta] =
  store.listMetaMany(prefixes)

func listingCompareLabel(sizeAndMd5, sizeOnly, md5Only, presenceOnly: int): string =
  ## What the pre-flip listing really compared. A uniform run uses one phrase;
  ## a mixed run names each share so a key that lacked an MD5 or a size is not
  ## reported as if it had been checked that way. `LocalObjectStore` reports
  ## neither size nor MD5, so that run is `presence only`.
  let compared = sizeAndMd5 + sizeOnly + md5Only + presenceOnly
  if compared == 0 or (sizeAndMd5 == 0 and sizeOnly == 0 and md5Only == 0):
    return "presence only"
  if sizeAndMd5 == compared: return "size+md5"
  if sizeOnly == compared: return "size only"
  if md5Only == compared: return "md5 only"
  var parts: seq[string]
  if sizeAndMd5 > 0: parts.add "size+md5 for " & $sizeAndMd5
  if sizeOnly > 0: parts.add "size only for " & $sizeOnly
  if md5Only > 0: parts.add "md5 only for " & $md5Only
  if presenceOnly > 0: parts.add "presence only for " & $presenceOnly
  parts.join(", ")

# ---------------------------------------------------------------------------
# Mutable pages (Publishing-And-Caching §2.5): a render pack re-renders pages
# the store already holds — listing pages, and entity pages whose finality moved.
# Under key-existence they would never be rewritten, so the pack names them and
# they are written AFTER the pointer. A listing page carries
# `<meta name="bt-head" content="<chain>:<H>[,…]">`; a stored page whose mark is
# ahead of ours for any chain is left alone, so an older render never replaces a
# newer listing.
# ---------------------------------------------------------------------------

proc headMarkIn*(html: string): Table[string, int] =
  result = initTable[string, int]()
  # By attribute, not by a literal tag: the renderer adds its own attributes
  # (`<meta data-hk="7" name="bt-head" content="…" />`), and a literal-prefix
  # match found no mark on any real page, so nothing was ever guarded.
  let a = html.find("name=\"bt-head\"")
  if a < 0: return
  let tagEnd = html.find('>', a)
  const c = "content=\""
  let i = html.find(c, a)
  if i < 0 or (tagEnd >= 0 and i > tagEnd): return
  let j = html.find('"', i + c.len)
  if j < 0: return
  for part in html[i + c.len ..< j].split(','):
    let c = part.rfind(':')
    if c <= 0: continue
    try: result[part[0 ..< c]] = parseInt(part[c + 1 .. ^1])
    except ValueError: discard

proc storedIsAhead*(stored, ours: string): bool =
  ## Is any chain's head in the stored page's mark above ours?
  let s = headMarkIn(stored)
  let o = headMarkIn(ours)
  for chain, h in s:
    if chain in o and h > o[chain]: return true
  false

# ---------------------------------------------------------------------------
# The accepted-generations record (Rendering-And-Delivery §4.2b): its ONE writer.
# ---------------------------------------------------------------------------
#
# Append-only, enforced here and not by convention: the stored record is read, the
# proposed one must extend it exactly (`accepted.mergeAppend`: no entry rewritten,
# removed or reordered, the hash chain verifying), and the write is a
# compare-and-set on the stored object, so a concurrent writer fails this one
# instead of being overwritten. The publisher's flip and the bootstrap
# (`blocktracer_accept_generations`) both write through `appendAccepted`.

proc storedAccepted*(store: ObjectStore, chain: string):
    tuple[record: AcceptedRecord, present: bool, etag: string] =
  ## The chain's stored record. Raises `PublishError` when it cannot be read or is not
  ## a record: an unreadable record is never treated as an absent one.
  let key = acceptedPath(chain)
  let (data, outcome, etag) = store.fetchTagged(key)
  case outcome
  of foAbsent: (AcceptedRecord(chain: chain), false, "")
  of foUnreadable:
    raise newException(PublishError, "cannot read " & key & "; nothing is appended")
  of foFound:
    let (rec, err) = parseAccepted(data, chain)
    if err.len > 0:
      raise newException(PublishError, key & " is not an accepted-generations " &
        "record (" & err & "); nothing is appended")
    let v = verifyChain(rec)
    if v.error.len > 0:
      raise newException(PublishError, key & "'s hash chain does not verify (" &
        v.error & "); nothing is appended")
    (rec, true, etag)

proc appendAccepted*(store: ObjectStore, proposed: AcceptedRecord): AcceptedRecord =
  ## Write `proposed` as the chain's record when it extends the stored one exactly.
  ## Refuses (raises `PublishError`) a rewrite, a removal, a reorder, a chain that does
  ## not verify, and a lost compare-and-set. Returns the record now stored.
  let chain = proposed.chain
  let key = acceptedPath(chain)
  let (stored, present, etag) = storedAccepted(store, chain)
  # THE STORED RECORD MUST STILL HOLD THE HEAD THE STORED POINTER RECORDS. A record
  # cut back to an older prefix (a copy over it, a restore) verifies on its own, and
  # appending to it would lose the entries after the cut without a word.
  let ck = "d/" & chain & "/current.json"
  let (pdata, poutcome, _) = store.fetchTagged(ck)
  if poutcome == foUnreadable:
    raise newException(PublishError, "cannot read " & ck & "; nothing is appended")
  if poutcome == foFound:
    var head = ""
    try:
      let pn = parseJson(pdata)
      if pn.kind == JObject and pn{"acceptedHead"} != nil:
        if pn{"acceptedHead"}.kind != JString:
          raise newException(PublishError, ck & " records an acceptedHead that is not " &
            "a string; nothing is appended")
        head = pn["acceptedHead"].getStr
    except JsonParsingError:
      raise newException(PublishError, ck & " is not JSON; nothing is appended")
    if head.len > 0:
      if not present:
        raise newException(PublishError, ck & " records acceptedHead " & head &
          ", and there is no " & key & ": the record was removed. Nothing is " &
          "appended; restore the record")
      if head notin verifyChain(stored).hashes:
        raise newException(PublishError, ck & " records acceptedHead " & head &
          ", which is the hash of no entry of the stored " & key & ": the record was " &
          "cut back or replaced. Nothing is appended; restore the record")
  let (merged, err) = mergeAppend(stored, proposed)
  if err.len > 0:
    raise newException(PublishError, "refusing to write " & key & ": " & err)
  # EVERY NEW ENTRY BY THE VALIDATOR'S OWN RULE, against the root this store serves:
  # the root is there, it hashes to the entry's digest, and the entry may be accepted
  # at the version that root declares (`accepted.entryWhyNot`).
  for i in stored.entries.len ..< merged.entries.len:
    let e = merged.entries[i]
    let (rootBytes, ok) = store.get(rootPath(chain, e.generation))
    if not ok:
      raise newException(PublishError, "refusing to write " & key & ": generation '" &
        e.generation & "' has no root in the store (" & rootPath(chain, e.generation) & ")")
    if rootDigest(rootBytes) != e.rootSha256:
      raise newException(PublishError, "refusing to write " & key & ": generation '" &
        e.generation & "' is listed with root digest " & e.rootSha256 & ", and the " &
        "store's root hashes to " & rootDigest(rootBytes))
    let why = entryWhyNot(e.generation, e.artifactSchemaVersion, e.rootSha256,
                          e.validatedUnder, declaredVersionOf(rootBytes))
    if why.len > 0:
      raise newException(PublishError, "refusing to write " & key & ": the entry " & why)
  if present and merged.entries.len == stored.entries.len: return stored
  let bytes = serialize(merged)
  let won = (if present: store.putIfMatch(key, bytes, etag)
             else: store.putIfAbsent(key, bytes))
  if not won:
    raise newException(PublishError, key & " changed after this run read it; " &
      "another writer appended. Nothing was overwritten")
  merged

proc acceptGeneration*(store: ObjectStore, chain, generation, rootSha256: string,
                       artifactSchemaVersion: int, validatedUnder: string): AcceptedRecord =
  ## Append `generation` to the chain's record, or do nothing when it is already
  ## listed with the same digest, schema and rule set (a re-run). Listed with anything
  ## else is refused: an accepted root is never re-accepted under another digest.
  let (stored, _, _) = storedAccepted(store, chain)
  for e in stored.entries:
    if e.generation == generation:
      if e.rootSha256 == rootSha256 and e.artifactSchemaVersion == artifactSchemaVersion and
         e.validatedUnder == validatedUnder:
        return stored
      raise newException(PublishError, "generation '" & generation & "' of " & chain &
        " is already accepted with root digest " & e.rootSha256 & " at schema " &
        $e.artifactSchemaVersion & " under " & e.validatedUnder &
        "; refusing to accept it again as " & rootSha256 & " at schema " &
        $artifactSchemaVersion & " under " & validatedUnder)
  var proposed = stored
  proposed.entries.add stored.nextEntry(generation, artifactSchemaVersion, rootSha256,
                                        validatedUnder)
  appendAccepted(store, proposed)

proc withAcceptedHead*(pointerBytes, head: string): string =
  ## `current.json`'s bytes with `acceptedHead` set to `head`, or without it when
  ## `head` is empty; the bytes unchanged when they already say so.
  let n = parseJson(pointerBytes)
  if n.kind != JObject:
    raise newException(PublishError, "current.json is not a JSON object")
  if head.len == 0:
    if not n.hasKey("acceptedHead"): return pointerBytes
    n.delete("acceptedHead")
    return n.pretty & "\n"
  if n{"acceptedHead"} != nil and n{"acceptedHead"}.kind == JString and
     n["acceptedHead"].getStr == head: return pointerBytes
  n["acceptedHead"] = %head
  n.pretty & "\n"

proc receiptEntry(receipt: JsonNode, chain: string): JsonNode =
  ## The receipt's entry for `chain`, or nil.
  if receipt == nil or receipt.kind != JObject: return nil
  for g in receipt{"generations"}.getElems:
    if g{"chain"}.getStr == chain: return g
  nil

proc chainJudgedBySourceDisplay*(treeDir, chain: string): bool =
  ## Whether the source-display rule judges `chain`, from its slug and the recorder
  ## its row in the tree's registry pins (`source_display.sourceDisplayInScope`).
  var recorder = ""
  let rel = treeRegistryRel(treeDir)
  if rel.len > 0:
    try:
      let row = parseJson(readFile(treeDir / rel)){"chains"}{chain}
      if row != nil: recorder = row{"recorder"}{"id"}.getStr
    except CatchableError: discard
  sourceDisplayInScope(chain, recorder, [])

proc treeGenerationIsSynthetic(treeDir, chain: string): bool =
  ## Whether the tree's generation for `chain` declares itself synthetic, half of
  ## the demo fixture exemption (`source_display.isSyntheticFixtureBundle`).
  try:
    let gen = parseJson(readFile(treeDir / "d" / chain / "current.json")){"generation"}.getStr
    let summary = parseJson(readFile(treeDir / "d" / chain / "g" / gen / "summary.json"))
    summary{"provenance"}{"kind"}.getStr == "synthetic"
  except CatchableError: false

proc storeReader(store: ObjectStore): PublishedRead =
  ## `source_display.PublishedRead` over an object store.
  result = proc (rel: string): tuple[found: bool, node: JsonNode, error: string,
                                     data: string] =
    let (data, outcome) = store.fetch(rel)
    case outcome
    of foAbsent: (false, nil, "", "")
    of foUnreadable: (true, nil, rel & " could not be read from the origin", "")
    of foFound:
      try: (true, parseJson(data), "", data)
      except CatchableError: (true, nil, rel & " is not JSON", data)

type ServedCheck* = object
  current*: string  ## the bytes of `current.json` that `etag` belongs to
  present*: bool   ## whether the origin serves `d/{chain}/current.json`
  etag*: string    ## its ETag as the check read it, the switch's compare value

proc checkServedPointers*(store: ObjectStore, treeDir, chain: string): ServedCheck =
  ## THE DEPLOY-TIME CHECK (Static-Site-Architecture.md §2.1a). Reads the chain's
  ## `current.json` with its ETag, which is what the switch compares against, and
  ## then every `/src/{chain}/{codeHash}/current.json` the origin serves. Where the
  ## source-display rule judges the chain, the publish fails, naming each, on a
  ## pointer that is malformed or unreadable, an admitted pointer the one admission
  ## function does not admit (its bundle missing, another class's, or without an
  ## admissible binding), and a pointer for a class this generation judges (one its
  ## tree writes) that differs from the one it wrote.
  let ck = "d" / chain / "current.json"
  let (current, outcome, etag) = store.fetchTagged(ck)
  case outcome
  of foUnreadable:
    raise newException(PublishError, "cannot read " & ck & " with its ETag; the " &
      "switch must be conditional, so nothing is switched")
  of foAbsent: result = ServedCheck(present: false)
  of foFound: result = ServedCheck(present: true, etag: etag, current: current)
  if not chainJudgedBySourceDisplay(treeDir, chain): return
  let synthetic = treeGenerationIsSynthetic(treeDir, chain)
  let read = storeReader(store)
  var findings: seq[string]
  var served = listed(store, "src/" & chain & "/")
  served.sort()
  for key in served:
    let parts = key.split('/')
    if parts.len != 4 or parts[3] != "current.json": continue
    let codeHash = parts[2]
    let pr = read(key)
    if pr.found and pr.error.len > 0:
      findings.add key & ": " & pr.error
      continue
    let p = readSourcePointer((if pr.found: pr.node else: nil), chain, codeHash)
    case p.kind
    of pkRefused:
      findings.add key & ": " & p.why
      continue
    of pkNames:
      let a = admissionOf(chain, codeHash, true, synthetic, read)
      if not a.admitted:
        findings.add key & ": the admitted pointer's bundle is not admitted: " &
          (if a.error.len > 0: a.error else: a.why)
    of pkAbsent, pkWithheld: discard
    if fileExists(treeDir / key):
      var wrote: JsonNode
      try: wrote = parseJson(readFile(treeDir / key))
      except CatchableError: wrote = nil
      if wrote == nil or pr.node != wrote:
        findings.add key & ": the generation judges this class and the origin " &
          "serves a pointer that differs from the one it wrote"
  if findings.len > 0:
    raise newException(PublishError, "the served source pointers of chain '" & chain &
      "' fail the deploy-time check, so the chain is not switched: " &
      findings.join("; "))

# ---------------------------------------------------------------------------
# THE SERVED-TREE GATES THE PUBLISH RUNS BEFORE THE SWITCH (SEC-962; Static-Site-
# Architecture.md §2.1a). `tools/chain/check-served-trees.mjs` runs the same two rules
# over a staged copy of the origin before an upload; these run inside the publish,
# against the store itself, so a publish cannot switch a chain without them.
#
#  * THE GENERATION GATE: where the source-display rule judges the chain, the
#    generation the switch makes current states `sourceDecision: "class-decision@1"`
#    in its `summary.json`, and so does every generation its root reads shards from.
#    A delta over an unmarked base states it only when it wrote every shard and every
#    source pointer itself; that the origin holds no other pointer is checked at the
#    switch (`switchFindings`). Both are read as the store SERVES them: a `/g/` object an
#    earlier, refused publish of the same generation left there is kept, so the tree's
#    own copy would say what no reader gets. The tree itself is held to the same before
#    anything is uploaded (`candidateFindings`).
#  * THE DROP CHECK: a class whose served pointer named a bundle when the publish
#    began (it was shown at source level) and that the store, as the switch would
#    leave it, no longer admits through the one admission function is a drop; it
#    fails unless the reviewed allow-list names it. The pointer is the published
#    decision (every reader decides from it alone), so it is what "was shown" means.
# ---------------------------------------------------------------------------

const DropsFormat* = "blocktracer/source-display-drops@1"
const committedDropsJson = staticRead("../../../tools/chain/source-display-drops.json")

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

proc allowedDrops*(doc: JsonNode): HashSet[string] =
  ## The `chain/codeHash` keys an allow-list of the right shape names.
  result = initHashSet[string]()
  if doc != nil and doc.kind == JObject and doc{"drops"} != nil and doc{"drops"}.kind == JArray:
    for e in doc{"drops"}.getElems:
      if e.kind == JObject: result.incl e{"chain"}.getStr & "/" & e{"codeHash"}.getStr

proc droppedClassFindings*(chain: string, before: OrderedTable[string, string],
                           synthetic: bool, read: PublishedRead,
                           allowed: HashSet[string]): seq[tuple[cls, where, what: string]] =
  ## THE DROP RULE, the one implementation the publish and the served-trees check
  ## share: every class of `before` (class -> where it was shown) that the tree read
  ## through `read` no longer admits, and that `allowed` does not list.
  for cls, where in before:
    let a = admissionOf(chain, cls, true, synthetic, read)
    if a.admitted: continue
    if (chain & "/" & cls) in allowed: continue
    result.add (cls, where, "class '" & cls & "' was shown at source level and " &
      "the current decision shows it at the bytecode level (" &
      (if a.error.len > 0: a.error else: a.why) & "); it is not in " &
      "tools/chain/source-display-drops.json")

proc servedShownClasses*(store: ObjectStore, chain: string): OrderedTable[string, string] =
  ## The classes of `chain` whose served pointer names a bundle (not absent, not a
  ## withdrawal, not malformed), each with its pointer key: what the origin shows at
  ## source level now.
  result = initOrderedTable[string, string]()
  var served = listed(store, "src/" & chain & "/")
  served.sort()
  for key in served:
    let parts = key.split('/')
    if parts.len != 4 or parts[3] != "current.json": continue
    let (data, outcome) = store.fetch(key)
    if outcome != foFound: continue
    var node: JsonNode
    try: node = parseJson(data)
    except CatchableError: continue
    if readSourcePointer(node, chain, parts[2]).kind == pkNames:
      result[parts[2]] = key

proc generationsReadByRoot*(root: JsonNode, chain: string): seq[string] =
  ## The generations a generation root reads shards from, by the `d/{chain}/g/{gen}/`
  ## paths it lists (`check-served-trees.mjs` `generationsReadBy`).
  let prefix = "d/" & chain & "/g/"
  var gens = initHashSet[string]()
  proc walk(v: JsonNode) =
    case v.kind
    of JString:
      let s = v.getStr
      let i = s.find(prefix)
      if i >= 0:
        let g = s[i + prefix.len .. ^1].split('/')[0]
        if g.len > 0: gens.incl g
    of JArray:
      for x in v: walk(x)
    of JObject:
      for _, x in v: walk(x)
    else: discard
  if root != nil: walk(root)
  for g in gens: result.add g
  result.sort()

func shardPathProblem(path, chain, kind: string): string =
  ## Why `path` is not `d/{chain}/g/{generation}/{kind}/….json` in its one spelling, or "".
  ## A path with a second spelling could name a generation other than the one it reads.
  let parts = path.split('/')
  if parts.len < 6 or parts[0] != "d" or parts[1] != chain or parts[2] != "g" or
     parts[4] != kind or not path.endsWith(".json"):
    return "is not a " & kind & " shard of the chain"
  for part in parts:
    if part in ["", ".", ".."] or part.anyIt(it in {'\0'..' ', '\x7f', '\\', '%', '?', '#'}):
      return "is not spelled as a published path is"

func rootProblems(root: JsonNode, chain, gen: string): seq[string] =
  ## What is wrong with the shape of a generation root. The gate reads from its paths which
  ## generations it is made of, so a member it does not know is not passed over.
  if root == nil or root.kind != JObject: return @["is not an object"]
  if root{"chain"}.getStr != chain or root{"generation"}.getStr != gen:
    result.add "does not name the chain and the generation it is the root of"
  let maps = root{"maps"}
  if maps == nil or maps.kind != JObject:
    result.add "has no maps"
    return
  for kind, v in maps:
    case kind
    of "summary":
      if v.getStr != "d/" & chain & "/g/" & gen & "/summary.json":
        result.add "names another summary than its own"
    of "height", "blocks", "addr", "txstate":
      if v.kind != JArray:
        result.add "maps." & kind & " is not a list"
        continue
      for p in v:
        let why = (if p.kind != JString: "is not a path" else: shardPathProblem(p.getStr, chain, kind))
        if why.len > 0:
          result.add "maps." & kind & ": " & $p & " " & why
          break                      # one of each kind names the fault
    else: result.add "has the unknown map " & escapeJson(kind)
  if maps{"summary"} == nil: result.add "names no summary"

type StoredBytes* = Table[string, tuple[data: string, ok: bool]]
  ## Stored objects' bytes, as `ObjectStore.getMany` answers.

type ObjectsAt = proc (keys: seq[string]): StoredBytes
  ## Where a generation's root and summaries are read from.

proc generationFindings(chain, gen: string, at: ObjectsAt): seq[string] =
  ## Generation `gen` and every generation its root reads state the marker, and the root is
  ## one of which that can be told.
  let rootRel = "d/" & chain & "/g/" & gen & "/root.json"
  let stored = at(@[rootRel])[rootRel]
  var root: JsonNode = nil
  if stored.ok:
    try: root = parseJson(stored.data)
    except CatchableError: discard
  if root == nil: result.add rootRel & " cannot be read"
  else:
    for why in rootProblems(root, chain, gen): result.add rootRel & " " & why
  var gens = @[gen]
  for g in generationsReadByRoot(root, chain):
    if g notin gens: gens.add g
  let summaries = at(gens.mapIt("d/" & chain & "/g/" & it & "/summary.json"))
  for g in gens:
    let rel = "d/" & chain & "/g/" & g & "/summary.json"
    var s: JsonNode = nil
    if summaries[rel].ok:
      try: s = parseJson(summaries[rel].data)
      except CatchableError: discard
    if s == nil:
      result.add rel & " cannot be read"
    elif s.kind != JObject or s{"sourceDecision"}.getStr != SourceDecisionRule:
      result.add "generation " & gen & " of " & chain &
        (if g == gen: "" else: ", which reads generation " & g & ",") &
        " is unmarked: " & rel & " does not state " &
        "sourceDecision \"" & SourceDecisionRule & "\""

proc treeGeneration(treeDir, chain: string): string =
  ## The generation the tree's pointer names, or "".
  try: parseJson(readFile(treeDir / "d" / chain / "current.json")){"generation"}.getStr
  except CatchableError: ""

proc generationGateFindings*(store: ObjectStore, treeDir, chain: string): seq[string] =
  ## THE GENERATION GATE (see above): where the rule judges `chain`, the tree's
  ## generation and every generation its root reads state the marker. All of them are
  ## read from the store, which holds this run's objects by now: a root or summary it
  ## held before is the one that is served, whatever the tree has.
  if not chainJudgedBySourceDisplay(treeDir, chain): return
  let gen = treeGeneration(treeDir, chain)
  if gen.len == 0:
    return @["the tree names no generation of " & chain & " in d/" & chain & "/current.json"]
  generationFindings(chain, gen, proc (keys: seq[string]): StoredBytes = store.getMany(keys))

type RuleStated* = tuple[states: bool, why: string]
  ## Whether the generation an origin serves states the rule, and if not, what is missing.

proc servedStatesTheRule*(store: ObjectStore, chain: string, served: ServedCheck): RuleStated =
  ## Whether the generation that the pointer in `served` names states the marker, and
  ## every generation its root reads too. `why` names what is missing. Whatever cannot be
  ## read or told is "no".
  if not served.present: return (false, "the origin serves no generation of the chain")
  var gen = ""
  try: gen = parseJson(served.current){"generation"}.getStr
  except CatchableError: discard
  if gen.len == 0: return (false, "the served pointer names no generation")
  let at = "d/" & chain & "/g/"
  var root: JsonNode
  try: root = parseJson(store.fetch(at & gen & "/root.json").data)
  except CatchableError: discard
  if root == nil: return (false, "the root of the served generation " & gen & " cannot be read")
  let odd = rootProblems(root, chain, gen)
  if odd.len > 0: return (false, "the root of the served generation " & gen & " " & odd.join(", "))
  var keys = @[at & gen & "/summary.json"]
  for g in generationsReadByRoot(root, chain):
    if g != gen: keys.add at & g & "/summary.json"
  let summaries = store.getMany(keys)
  for k in keys:
    var s: JsonNode
    try: s = parseJson(summaries[k].data)
    except CatchableError: discard
    if s == nil or s.kind != JObject or s{"sourceDecision"}.getStr != SourceDecisionRule:
      return (false, "the served generation is " & gen & " and " & k &
        " does not state sourceDecision \"" & SourceDecisionRule & "\"")
  (true, "")

func isSourceBundleKey(key, chain: string): bool =
  ## `src/{chain}/{codeHash}/{bundleHash}.json`, the one kind of object beside a pointer
  ## that belongs under `/src/{chain}/`.
  let parts = key.split('/')
  parts.len == 4 and parts[0] == "src" and parts[1] == chain and parts[2].len > 0 and
    parts[3].len > ".json".len and parts[3].endsWith(".json") and
    parts[3][0 .. ^6].allCharsInSet(HexDigits)

proc unwrittenPointers(store: ObjectStore, chain: string, written: HashSet[string]): seq[string] =
  ## What the origin holds under `/src/{chain}/` that is not in `written` and is not a
  ## bundle by its name. Anything of another name counts as a pointer.
  for key in listed(store, "src/" & chain & "/"):
    if not isSourceBundleKey(key, chain) and key notin written: result.add key
  result.sort()

func named(keys: seq[string]): string =
  keys[0 ..< min(keys.len, 20)].join(", ") &
    (if keys.len > 20: " and " & $(keys.len - 20) & " more" else: "")

proc olderShardFindings(chain, gen: string, at: ObjectsAt, present: bool,
                        replaced: proc (): RuleStated): seq[string] =
  ## Over a served generation that does not state the rule, the root of `gen` reads shards
  ## of its own generation only. Over no generation at all, it may read others (a site
  ## published anew with its history); the gate has seen that each states the rule.
  if not present: return
  let rootRel = "d/" & chain & "/g/" & gen & "/root.json"
  var root: JsonNode
  try: root = parseJson(at(@[rootRel])[rootRel].data)
  except CatchableError: return @[rootRel & " cannot be read"]
  let others = generationsReadByRoot(root, chain).filterIt(it != gen)
  if others.len == 0: return
  let (states, why) = replaced()
  if not states:
    result.add "generation " & gen & " of " & chain & " reads shards of generation " &
      others.join(", ") & ", and " & why & ": the first generation after that writes every shard itself"

proc switchFindings*(store: ObjectStore, chain, gen: string, served: ServedCheck,
                     replaced: RuleStated, written: HashSet[string]): seq[string] =
  ## THE SWITCH FROM A GENERATION THAT DOES NOT STATE THE RULE, OR FROM NONE, to `gen`,
  ## which does (Static-Site-Architecture.md §2.1a). Its statement says that each served
  ## source pointer was written under the rule. The ingest can show that for its base and
  ## its output; a pointer that only the origin holds is in neither, so here every pointer
  ## the origin holds has to be in `written`, which is what this run put there, withdrawals
  ## included. And the root, as the origin serves it, reads no older generation.
  ##
  ## Once a generation that states the rule is served, a pointer in place was written under
  ## it or passed this, and is left. `replaced` is `servedStatesTheRule` of `served`.
  if replaced.states: return
  result = olderShardFindings(chain, gen,
    proc (keys: seq[string]): StoredBytes = store.getMany(keys), served.present,
    proc (): RuleStated = replaced)
  let left = unwrittenPointers(store, chain, written)
  if left.len == 0: return
  result.add "the origin holds " & left.named & ", which this run did not write, and " & replaced.why &
    ", so a source pointer left in place may predate the rule. Withdraw what is no longer " &
    "shown, or remove what is no pointer, while nothing publishes the chain"

proc candidateFindings*(store: ObjectStore, treeDir, chain: string): seq[string] =
  ## THE SAME GATE OVER THE TREE ITSELF, BEFORE ANYTHING IS WRITTEN. A root or summary is
  ## never written over, so an unmarked one, once uploaded and then refused, stands in the
  ## way of the corrected tree under the same generation id. And a marked one that the
  ## store kept does not speak for a tree that does not state the rule.
  ##
  ## What the tree does not carry (a generation it reads, or its own when it is rendered
  ## over one the store holds) is read from the store. Over a served generation that does
  ## not state the rule, or none that is known to, every shard is one of the tree's own
  ## generation: only then does no older one come with it.
  if not chainJudgedBySourceDisplay(treeDir, chain): return
  let gen = treeGeneration(treeDir, chain)
  if gen.len == 0: return            # the scan or `assertNoPointerWithoutSwitch` refuses it
  proc at(keys: seq[string]): StoredBytes =
    result = store.getMany(keys.filterIt(not fileExists(treeDir / it)))
    for k in keys:
      if fileExists(treeDir / k): result[k] = (readFile(treeDir / k), true)
  result = generationFindings(chain, gen, at)
  if result.len > 0: return
  let (current, outcome) = store.fetch("d/" & chain & "/current.json")
  if outcome == foUnreadable:
    return @["d/" & chain & "/current.json cannot be read from the origin"]
  let served = ServedCheck(present: outcome == foFound, current: current)
  result.add olderShardFindings(chain, gen, at, served.present,
    proc (): RuleStated = servedStatesTheRule(store, chain, served))

proc assertNoPointerWithoutSwitch(treeDir: string, chains: seq[string]) =
  ## Source pointers and generations of a judged chain are published only with the switch
  ## that is judged with them: a tree that brings some names the generation to switch to.
  for chain in chains:
    if fileExists(treeDir / "d" / chain / "current.json") or
       not chainJudgedBySourceDisplay(treeDir, chain): continue
    for part in ["src" / chain, "d" / chain / "g"]:
      for f in walkDirRec(treeDir / part, relative = true):
        raise newException(PublishError, "the tree holds " & part / f & " and no d/" & chain &
          "/current.json: source pointers and generations are published only with the switch " &
          "that was judged with them, so nothing is uploaded")

proc assertCandidatesStateTheRule(store: ObjectStore, treeDir: string, chains: seq[string]) =
  var findings: seq[string]
  for chain in chains: findings.add candidateFindings(store, treeDir, chain)
  if findings.len > 0:
    raise newException(PublishError, "the tree fails the deploy-time gate, so nothing is " &
      "uploaded: " & findings.join("; "))

# ---------------------------------------------------------------------------
# THE PUBLISH RUNS ONLY BEHIND THE CONTAINER SCAN OF ITS OWN GENERATION (SEC-962;
# Static-Site-Architecture.md §2.1a, "The publish runs the container scan itself").
#
# A publish writes NOTHING unless the container scan PASSED, once per run and before the
# first lease, upload, pointer, registry merge or withdrawal (`assertRunScanned`), over
# every key the run serves (`servedKeysOfRun`), whether or not a chain of the run
# switches; and for each chain that switches, for exactly the generation it switches
# to: every served trace container decoded and judged as the served-tree check judges
# it (the per-class decision, the private-path patterns and the
# upstream allow-list, the withheld-execution rules). The decoder is the pinned
# trace-format library (`verify/container_scan`). `blocktracer-publish` runs it IN
# PROCESS (`PublishOptions.containerScanner`, `verify/publish_scan`), and a verdict
# it is given is checked in addition. A library caller without a scanner must hand a
# passing verdict BOUND to the generation it switches to. The verdict is
# the document `tools/chain/check-served-trees.mjs --verdict-out FILE` writes from
# the one run of that check (the upload tree laid over a staged copy of the live
# origin), and it binds in four ways, each checked here before the switch:
#
#  * the generation: it names, for this chain, the generation id this publish makes
#    current. A verdict for another generation, or a "recent pass", is not one;
#  * the bytes: every container this cycle serves from the tree is listed with the
#    sha256 of the bytes the scan judged, so a container changed after the scan, or
#    one the scan never saw, refuses the switch even under the right id;
#  * the inputs: it states the sha256 of the private-path patterns and of the
#    upstream allow-list it ran under, and they must be the ones this publish holds
#    (the committed files unless the options name others); a verdict reached under
#    weaker patterns or a wider allow-list, or one that names none, is not one;
#  * the outcome: it states `pass` with no finding. A failing verdict refuses the
#    switch naming its findings.
#
# A workflow step that runs the same check does not replace this: the publish itself
# refuses. Nothing here is cached: the verdict is read and judged on every switch.
# ---------------------------------------------------------------------------

const ContainerScanVerdictFormat* = "blocktracer/container-scan-verdict@1"
const committedPatternsJson = staticRead("../../../tools/chain/private-path-patterns.json")
const committedAllowlistJson = staticRead("../../../tools/chain/private-path-allowlist.json")

proc committedScanInputsSha256*(): tuple[patterns, allowlist: string] =
  ## The sha256 of the committed private-path patterns and upstream allow-list, the
  ## inputs a verdict must name when the options name no others.
  (sha256Hex(committedPatternsJson), sha256Hex(committedAllowlistJson))

proc containerDigest*(bytes: string): string =
  ## How a verdict names a container's bytes: `sha256:` and 64 lowercase hex digits.
  "sha256:" & sha256Hex(bytes)

proc containerScanVerdictFindings*(doc: JsonNode, generations: OrderedTable[string, string],
                                   served: OrderedTable[string, string],
                                   patternsSha256, allowlistSha256: string): seq[string] =
  ## Why `doc` is not a passing container-scan verdict for the run that switches each
  ## chain of `generations` to its generation, or `[]`. `served` maps every container
  ## key the run serves from the tree to its `containerDigest`; `patternsSha256` and
  ## `allowlistSha256` are the sha256 of the private-path patterns and upstream
  ## allow-list the publish holds.
  if doc == nil or doc.kind != JObject:
    return @["the verdict is not a JSON object"]
  if doc{"format"}.getStr != ContainerScanVerdictFormat:
    return @["the verdict states format '" & doc{"format"}.getStr & "', not " &
             ContainerScanVerdictFormat]
  let gens = doc{"generations"}
  for chain, generation in generations:
    let g = (if gens != nil and gens.kind == JObject: gens{chain} else: nil)
    if g == nil or g.kind != JString or g.getStr.len == 0:
      result.add "the verdict names no generation of chain '" & chain & "'"
    elif g.getStr != generation:
      result.add "the verdict was reached for generation " & g.getStr & " of chain '" &
        chain & "', not generation " & generation & ", which this publish switches to"
  let findings = doc{"findings"}
  let nFindings = (if findings != nil and findings.kind == JArray: findings.len else: 0)
  if doc{"verdict"}.getStr != "pass":
    var line = "the container scan did not pass (verdict '" & doc{"verdict"}.getStr & "')"
    if nFindings > 0:
      var named: seq[string]
      for f in findings.getElems:
        if named.len >= 10: break
        named.add (if f.kind == JString: f.getStr else: $f)
      line.add ": " & named.join("; ")
      if nFindings > named.len: line.add "; and " & $(nFindings - named.len) & " more"
    result.add line
  elif findings == nil or findings.kind != JArray or nFindings > 0:
    result.add "the verdict states pass but does not state an empty `findings` list"
  # THE CHECKER IS THE ONE THIS PUBLISHER WAS BUILT WITH (`checker_version`): exactly,
  # under the committed patterns and allow-list. Any other version, older, newer or from
  # another decoder, is refused by name.
  let wantChecker = checkerVersionUnder(patternsSha256, allowlistSha256)
  let gotChecker = doc{"checkerVersion"}.getStr
  if gotChecker.len == 0:
    result.add "the verdict names no checker version"
  elif gotChecker != wantChecker:
    result.add "the verdict was reached by checker '" & gotChecker & "', and this " &
      "publisher accepts only the checker it was built with ('" & wantChecker & "')"
  for (field, what, want) in [("privatePathPatternsSha256", "private-path patterns", patternsSha256),
                              ("privatePathAllowlistSha256", "upstream allow-list", allowlistSha256)]:
    let got = doc{field}.getStr
    if got.len == 0:
      result.add "the verdict states no " & what & " (`" & field & "`): a scan without them is not one"
    elif got != want:
      result.add "the verdict was reached under " & what & " sha256 " & got &
        ", not the ones this publish holds (sha256 " & want & ")"
  let judged = doc{"containers"}
  if judged == nil or judged.kind != JObject:
    result.add "the verdict lists no `containers` it judged"
    return
  var unjudged: seq[string]
  for key, digest in served:
    let j = judged{key}
    if j == nil or j.kind != JString:
      unjudged.add "container " & key & ", which this generation serves, was not judged by the scan"
    elif j.getStr != digest:
      unjudged.add "container " & key & " differs from the bytes the scan judged (judged " &
        j.getStr & ", serving " & digest & ")"
  for i, u in unjudged:
    if i >= 10:
      result.add "and " & $(unjudged.len - 10) & " more container(s) the scan did not judge as served"
      break
    result.add u

proc containerScanFindings*(treeDir: string, generations: OrderedTable[string, string],
                            containerKeys: seq[string], opts: PublishOptions): seq[string] =
  ## THE CONTAINER-SCAN GATE (see above), from the options: the verdict file is read
  ## now, and a missing or unreadable one is a finding naming it, so the run is refused
  ## (fail closed). The patterns and allow-list a verdict must name are the committed
  ## ones; no option replaces them.
  let (patterns, allow) = committedScanInputsSha256()
  if opts.containerScanVerdict.len == 0:
    result.add "no container-scan verdict was given (--container-scan-verdict FILE, " &
      "written by tools/chain/check-served-trees.mjs --verdict-out)"
    return
  var doc: JsonNode
  try: doc = parseJson(readFile(opts.containerScanVerdict))
  except CatchableError as e:
    result.add "the container-scan verdict " & opts.containerScanVerdict &
      " cannot be read (" & e.msg & ")"
    return
  if result.len > 0: return
  var served = initOrderedTable[string, string]()
  for k in containerKeys:
    try: served[k] = containerDigest(readFile(treeDir / k))
    except CatchableError as e:
      result.add "container " & k & " cannot be read from the tree (" & e.msg & ")"
  if result.len > 0: return
  containerScanVerdictFindings(doc, generations, served, patterns, allow)

proc storedTraceConflicts*(store: ObjectStore, treeDir: string,
                           keys: seq[string]): tuple[findings: seq[string],
                                                     stored: StoredBytes] =
  ## THE BYTES THE ORIGIN WILL SERVE ARE THE BYTES THE SCAN JUDGED (SEC-962), for every
  ## trace object. A container the origin already holds is never overwritten: under
  ## `/t/**` a differing copy is a determinism incident (§2.8a), and any other `.ct` key
  ## is skipped when present. The rest of a trace directory, its manifest, position
  ## stream, call trace and instruction listing, is judged with its container as ONE
  ## UNIT (the container is read through the manifest beside it, and the objects beside
  ## it are judged against the same transaction), so a stored copy of any of them that
  ## differs from the tree's is refused too, whatever `--refresh` says: a unit made of
  ## the tree's container and a stored manifest was never judged. So for every key of
  ## `keys` (the run's `/t/**` keys and containers) the origin holds, its stored bytes
  ## must equal the tree's, the bytes the scan reads; one that differs, or that the
  ## origin lists and cannot return, is a finding and the run is refused. `stored` is
  ## what was read, handed to the cycle so it does not read the same objects again.
  if keys.len == 0: return
  let listed = listScoped(store, listingPrefixes(keys))
  let present = keys.filterIt(listed.hasKey(it))
  result.stored = store.getMany(present)
  for k in present:
    let what = (if k.endsWith(".ct"): "container " else: "trace object ")
    let (sd, sok) = result.stored[k]
    if not sok:
      result.findings.add what & k & " is held by the origin and cannot be read " &
        "back, so the bytes it would serve cannot be compared with the ones the scan judged"
    elif sd != readFile(treeDir / k):
      result.findings.add what & k & ": the origin already holds different bytes " &
        "at this key, and a trace directory is judged as one unit and never " &
        "overwritten (a determinism incident), so the origin would serve bytes the " &
        "scan did not judge"

proc keepsStoredCopy*(key: string, opts: PublishOptions): bool =
  ## Whether a run with `opts` leaves the origin's copy of tree key `key` in place when
  ## the origin already holds one, so that the STORED bytes, not the tree's, are what
  ## the key serves after the run (SEC-962). Read from the cycle's own strategy:
  ##
  ## * a pointer and `current.json` (`stUnconditional`) are rewritten from the tree, and
  ##   so is a page `overwritePages` names (rewritten after the switch; a stored page
  ##   whose `bt-head` mark is ahead is kept, and no scan reads a page);
  ## * `/t/**` containers and manifests (`stContentHash`) are never overwritten;
  ## * any other content (`stKeyExistence`) is skipped when present, unless the run
  ##   supersedes it: under `refreshContent`, for a block object always, and for a trace
  ##   record or a transaction's facts under `pointerCas` (`supersedes`), a differing stored
  ##   copy is replaced by the tree's bytes.
  if key in opts.overwritePages: return false
  case strategyOf(classOf(key))
  of stUnconditional: false
  of stContentHash: true
  of stKeyExistence: not (opts.refreshContent or supersedes(key, opts))

proc storedCopiesKept*(store: ObjectStore, servedKeys: seq[string],
                       opts: PublishOptions): HashSet[string] =
  ## THE NON-CONTAINER OBJECTS THE ORIGIN WILL GO ON SERVING FROM ITS OWN COPY
  ## (SEC-962): every JSON key of `servedKeys` the origin already holds and the run
  ## leaves in place (`keepsStoredCopy`). The in-process scan reads these from the
  ## store, so the facts, manifests, position streams, call traces, instruction
  ## listings, bundles and generation maps it judges are the bytes the origin serves
  ## after the run, not the tree's. Trace objects (`/t/**`) and containers are not here:
  ## a stored one must equal the tree's (`storedTraceConflicts`), so the tree's bytes are
  ## the served ones. The scan reads only JSON objects and containers, so a page or an asset is
  ## never asked for. One scoped listing; it reads nothing and writes nothing.
  let candidates = servedKeys.filterIt(it.endsWith(".json") and not it.startsWith("t/") and
                                       keepsStoredCopy(it, opts))
  if candidates.len == 0: return
  let listed = listScoped(store, listingPrefixes(candidates))
  for k in candidates:
    if listed.hasKey(k): result.incl k

proc runScanFindings*(store: ObjectStore, treeDir: string, chains: seq[string],
                      opts: PublishOptions): tuple[subject: string, findings: seq[string],
                                                   stored: StoredBytes,
                                                   alarms: seq[ServedObjectFinding]] =
  ## THE RUN'S CONTAINER SCAN (see above): every finding over the keys a publish of
  ## `chains` from `treeDir` serves (`servedKeysOfRun`), from the in-process scanner
  ## when one is set (a verdict, when given too, is checked in addition) and otherwise
  ## from the verdict alone. `subject` names what the run switches, for the refusal.
  ## The in-process scanner judges the stored copy of every object the run leaves in
  ## place (`storedCopiesKept`); a verdict binds containers only, and judges none of
  ## them, which is one reason a verdict alone is for library callers.
  ## Reads only: nothing is written to `store`.
  var generations = initOrderedTable[string, string]()
  var subjects: seq[string]
  for chain in chains:
    let cur = treeDir / "d" / chain / "current.json"
    if not fileExists(cur):
      subjects.add "chain '" & chain & "' (whose tree switches no generation)"
      continue
    var g = ""
    try: g = parseJson(readFile(cur)){"generation"}.getStr
    except CatchableError: discard
    if g.len == 0:
      result.findings.add "d/" & chain & "/current.json in the tree names no " &
        "generation, so no container-scan verdict can be bound to it"
      subjects.add "chain '" & chain & "'"
      continue
    generations[chain] = g
    subjects.add "generation " & g & " of chain '" & chain & "'"
  result.subject = subjects.join(", ")
  if result.findings.len > 0: return
  let served = servedKeysOfRun(treeDir, chains)
  let containers = served.filterIt(it.endsWith(".ct"))
  let conflicts = storedTraceConflicts(store, treeDir,
                                       served.filterIt(it.startsWith("t/") or it.endsWith(".ct")))
  result.findings.add conflicts.findings
  result.stored = conflicts.stored
  if opts.containerScanner != nil:
    let fromStore = storedCopiesKept(store, served, opts)
    let scan = opts.containerScanner(store, treeDir, served, fromStore)
    result.findings.add scan.findings
    result.alarms = scan.alreadyServed
    if opts.containerScanVerdict.len > 0:
      result.findings.add containerScanFindings(treeDir, generations, containers, opts)
  else:
    result.findings.add containerScanFindings(treeDir, generations, containers, opts)

proc assertRunScanned*(store: ObjectStore, treeDir: string, chains: seq[string],
                       opts: PublishOptions): tuple[stored: StoredBytes,
                                                     alarms: seq[ServedObjectFinding]] {.discardable.} =
  ## Refuse the run, before it writes anything, unless its container scan passes
  ## (`runScanFindings`). Returns the stored containers it read, for the cycle, and what it
  ## found in objects the origin already serves. Those are written to stderr here, so a run
  ## that fails later has named them too.
  let (subject, findings, stored, alarms) = runScanFindings(store, treeDir, chains, opts)
  result = (stored, alarms)
  for a in alarms: stderr.writeLine "ALARM: already served, not written again: " &
    a.obj & ": " & a.what
  if findings.len > 0:
    raise newException(PublishError, "the container scan has not passed for " & subject &
      ", so nothing is published or switched: " & findings.join("; "))

proc withdrawDroppedClasses*(store: ObjectStore, treeDir, chain: string): seq[string] =
  ## Write a withdrawal for every class whose pointer the store serves, that this
  ## tree does not write a pointer for (the generation does not judge it), and whose
  ## served bundle the current source-display list no longer admits
  ## (`source_display.servedBundleNoLongerAdmitted`). Returns the pointer keys it
  ## wrote. Nothing is written where the rule does not judge the chain.
  if not chainJudgedBySourceDisplay(treeDir, chain): return
  let synthetic = treeGenerationIsSynthetic(treeDir, chain)
  let read = storeReader(store)
  var served = listed(store, "src/" & chain & "/")
  served.sort()
  for key in served:
    if not key.endsWith("/current.json"): continue
    let parts = key.split('/')
    if parts.len != 4: continue
    if fileExists(treeDir / key): continue          # judged: the generation wrote its own
    let codeHash = parts[2]
    if servedBundleNoLongerAdmitted(chain, codeHash, read, synthetic):
      store.put(key, pretty(withdrawalPointer(chain, codeHash)) & "\n")
      result.add key

proc assertTraceRecordsSupersedable*(store: ObjectStore, chain: string,
                                     differing: seq[string], opts: PublishOptions,
                                     servedPointer: tuple[read, found: bool, data: string]) =
  ## Raise `PublishError` unless every trace record and facts object in `differing` (stored, with bytes
  ## other than this tree's) is one whose transaction no served generation lists. Called before the cycle's
  ## first write, under the chain's lease, so one refusal leaves every byte of THIS CHAIN as
  ## it was. In a run of several chains, a chain whose cycle finished before has its own
  ## pointer and lease, and what it published is a complete, valid state of its own.
  ##
  ## ONE VERSION, ONE CONTENT. A record a reader read may be held by any cache as
  ## immutable, so under its version it never changes: a delta ingest that finds a record
  ## in its base changed writes the new one under a version of its own, which its content
  ## names (`contract/trace_record`). The base mirror keeps every record a moved pointer ever
  ## served, so that covers a transaction an earlier generation served, a reorganisation
  ## removed and a later block brings back. What it cannot cover is a record a publish
  ## stopped before its pointer: the base never saw it. So a differing record may be
  ## superseded only when ALL of these hold, and the run is refused by name otherwise:
  ##   * the chain serves nothing (no pointer: no reader), or
  ##   * the tree was built on the generation the store serves (`--pointer-cas` with that
  ##     `--base-generation`; the pointer read here is the one the switch compares), and
  ##   * a record is of the version that generation reads (facts have none; another version was read by
  ##     another generation; a version of its own is named by its content and cannot differ), and
  ##   * that generation lists no state for the transaction, in ANY of its txstate shards
  ##     (a transaction's state is in the epoch it is in now, which its facts may not say).
  ## A tree that is not a delta over the served base, such as a full ingest, which always
  ## writes the first version, is refused rather than mixed into what is served. A pointer,
  ## root or shard that cannot be read or decoded refuses too: it never means "not served".
  ##
  ## WHAT IT TRUSTS: the base mirror. `--base-generation` is the tree's declaration that it
  ## was built on the served generation; the guard checks the store serves that generation,
  ## not that the tree's base mirror really held it. A delta built on a stale or wrong base
  ## would not have given a version of its own to a record an earlier generation served.
  if differing.len == 0: return
  proc refuse(why: string) =
    raise newException(PublishError, "trace-record-supersede refused: " & differing[0] &
      (if differing.len > 1: " and " & $(differing.len - 1) & " more" else: "") &
      " hold other bytes in the store, and " & why & "; nothing is published")
  let ck = "d" / chain / "current.json"
  var pointer = servedPointer
  if not pointer.read:
    let (d, o) = store.fetch(ck)
    case o
    of foUnreadable: refuse("the store's " & ck & " cannot be read")
    of foAbsent: pointer = (true, false, "")
    of foFound: pointer = (true, true, d)
  if not pointer.found: return
  var gen = ""
  try: gen = parseJson(pointer.data){"generation"}.getStr
  except CatchableError: discard
  if gen.len == 0: refuse("the store's " & ck & " names no generation that can be decoded")
  if not opts.pointerCas or opts.baseGeneration != gen:
    refuse("this tree is not declared built on the served generation '" & gen &
      "' (--pointer-cas --base-generation " & gen & ")")
  let rk = "d" / chain / "g" / gen / "root.json"
  var root: JsonNode
  let (rd, ro) = store.fetch(rk)
  if ro != foFound: refuse("the served generation's " & rk & " cannot be read")
  try: root = parseJson(rd)
  except CatchableError: refuse("the served generation's " & rk & " cannot be decoded")
  # Read the way the client reads it (`blocktracer_client/decode.nim`, `decodeGenerationRoot`;
  # `entities.nim`, the transaction's state): the version is required, the txstate listing
  # is `maps.txstate`. With epoch shards listed, a transaction is served when ANY of them
  # has its key. With none, the client reads the per-transaction object at this
  # generation's own path, listed or not, so that object is what is looked for.
  let version = (if root.kind == JObject: root{"traceSelectionVersion"}.getStr else: "")
  let maps = (if root.kind == JObject: root{"maps"} else: nil)
  if version.len == 0 or maps == nil or maps.kind != JObject:
    refuse("the served generation's " & rk & " states no trace version or maps")
  let paths = maps{"txstate"}
  if paths != nil and paths.kind != JArray:
    refuse("the served generation's " & rk & " lists its txstate as something other than a list")
  var listed = initHashSet[string]()      # state keys of every epoch shard
  var shards = 0
  if paths != nil:
    for pn in paths:
      if pn.kind != JString: refuse("the served generation's " & rk & " lists a txstate path that is not a string")
      let sp = pn.getStr
      if txStateShardEpoch(sp) < 0: continue
      inc shards
      let (sd, so) = store.fetch(sp)
      if so != foFound: refuse("the served txstate shard " & sp & " cannot be read")
      var states: JsonNode
      try: states = parseJson(sd){"states"}
      except CatchableError: refuse("the served txstate shard " & sp & " cannot be decoded")
      if states == nil or states.kind != JObject:
        refuse("the served txstate shard " & sp & " has no states")
      for k in states.keys: listed.incl k
  for key in differing:
    let p = key.split('/')
    if p[1] != chain: refuse(key & " is not a record of chain '" & chain & "'")
    let (shard, id) = (p[^2], p[^1][0 ..< ^".json".len])
    let v = (if isFactsKey(key): version else: p[3])
    if v != version:
      refuse(key & " is of version '" & v & "', and the served generation '" & gen &
        "' reads version '" & version & "': a version another generation read is never rewritten")
    var served = id in listed
    if shards == 0:
      # The same shard and name segments as the record's (`shards.nim`, `txStatePath`).
      let tk = "d/" & chain & "/g/" & gen & "/txstate/" & shard & "/" & id & ".json"
      let (_, to) = store.fetch(tk)
      if to == foUnreadable: refuse("the served state object " & tk & " cannot be read")
      served = to == foFound
    if served:
      refuse("the served generation '" & gen & "' lists the transaction of " & key)


proc publishChainCycle(store: ObjectStore, treeDir, chain: string,
                       opts: PublishOptions, done: var HashSet[string],
                       prefetched: StoredBytes): PublishResult =
  ## One chain's cycle, after the run's container scan has passed (`assertRunScanned`).
  ## `done`: site-level keys an earlier chain's cycle IN THIS RUN already
  ## uploaded, skipped, refreshed or compared. See `publishTree`.
  result.chain = chain
  # AN ORIGIN THAT CANNOT SWITCH CONDITIONALLY IS REFUSED BEFORE ANYTHING IS WRITTEN
  # (Static-Site-Architecture.md §2.1a). The switch below is a compare-and-swap and
  # never falls back to an unconditional write.
  if not store.supportsConditionalSwitch:
    raise newException(PublishError, "this origin (" & store.originKind &
      ") cannot switch d/" & chain & "/current.json conditionally; refusing to " &
      "publish rather than switch it unconditionally")
  result.resumedFrom = readSyncState(store, chain)
  # WHAT THE ORIGIN SHOWS AT SOURCE LEVEL BEFORE THIS PUBLISH WRITES ANYTHING, for
  # the drop check before the switch: this cycle uploads its own pointers ahead of
  # the switch, so "before" has to be read now.
  let judgedChain = chainJudgedBySourceDisplay(treeDir, chain)
  let shownBefore = (if judgedChain: servedShownClasses(store, chain)
                     else: initOrderedTable[string, string]())

  # ── THE POINTER IS A COMPARE-AND-SET (Publishing-And-Caching §2.5) ────────
  #
  # The tick records the stored pointer and its ETag NOW and refuses unless that
  # is the generation it built on; the flip at the end is conditional on the same
  # ETag. A concurrent flip therefore fails this run instead of being overwritten
  # by it — which is how an older render would otherwise roll a chain back.
  var casEtag = ""
  # The pointer as the CAS read it: `assertTraceRecordsSupersedable` judges against this
  # same read, so what it calls served is what the switch's ETag compare holds to.
  var casPointer: tuple[read, found: bool, data: string]
  if opts.pointerCas:
    let ck = "d" / chain / "current.json"
    let (cdata, coutcome, ctag) = store.fetchTagged(ck)
    case coutcome
    of foUnreadable:
      raise newException(PublishError, "cannot read " & ck & " with its ETag; " &
        "a compare-and-set flip is impossible, so nothing is published")
    of foAbsent:
      if opts.baseGeneration.len > 0:
        raise newException(PublishError, "pointer-cas: " & ck & " is absent but " &
          "this tree was built on generation '" & opts.baseGeneration & "'")
      casPointer = (true, false, "")
    of foFound:
      var g = ""
      try: g = parseJson(cdata){"generation"}.getStr
      except CatchableError: discard
      if g != opts.baseGeneration:
        raise newException(PublishError, "pointer-cas: the store's " & ck &
          " names generation '" & g & "', and this tree was built on '" &
          opts.baseGeneration & "'. Another writer moved the chain; rebuild on " &
          "what is there.")
      casEtag = ctag
      casPointer = (true, true, cdata)

  # Order the additions by rank; `current.json` is separated out so it is written
  # strictly last, and only after everything it could reference is in place.
  var keys = enumerateTree(treeDir)
  # Only keys belonging to this chain, plus the chain-agnostic layers (assets,
  # global hash index, registry, site home) that the tree also carries.
  # ── AN ALLOWLIST DROPPED EIGHT OBJECTS SILENTLY, SO THE RULE IS INVERTED ──
  #
  # This used to admit site-root objects by three literal names — `index.html`,
  # `sitemap.xml`, `robots.txt`. Everything else at the root belonged to no chain
  # and was skipped at exit 0 with no warning. Found by a coverage rehearsal that
  # subtracted a published store from the tree, not by anything in this file:
  #
  #   404.html  about/  chains/  search/  settings/
  #   replay-engine/worker.js  replay-engine/pkg/db_backend.js  …_bg.wasm
  #
  # `replay-engine/**` is the one that breaks production. It is the debugger's
  # engine, wasm included; serving from R2 without it means every page renders,
  # the publish exits 0, and every debug session fails to load. `404.html` was
  # fixed here by name and that fix was the same mistake one notch smaller — the
  # NEXT root file reproduces it.
  #
  # So the question is no longer "is this key on the list" but "is this key
  # SCOPED TO SOME CHAIN": `d/{chain}/`, `src/{chain}/`, or a first segment that
  # names a chain. Anything else is site-level and belongs to every chain, so it
  # is published once (content is skip-if-present, pointers are idempotent) and
  # a new root file or directory is carried by default instead of vanishing.
  let treeChains = discoverChains(treeDir)
  keys = keys.filterIt(keyBelongs(it, chain, treeChains))
  # THE RECORD IS NEVER CONTENT. Only this module writes it (`appendAccepted`); a
  # tree that carries one would otherwise reach the store as an ordinary object.
  for k in keys:
    if k.startsWith("d/") and k.endsWith("/accepted.json") and k.count('/') == 2:
      raise newException(PublishError, "the tree carries " & k & "; an accepted-" &
        "generations record is written only by the publisher, never uploaded from a tree")
  # ── A SITE-LEVEL KEY IS PUBLISHED ONCE PER RUN, NOT ONCE PER CHAIN ─────────
  #
  # Every chain carries the site-level keys (above), which is right for a
  # one-chain publish and was eleven times the work for an eleven-chain one: the
  # first cycle uploaded `t/**`, `idx/**` and the site's pages, and each of the
  # next ten listed them again and re-read every `/t/**` object for its byte
  # compare. The same process, the same tree, the same bytes — so a key an
  # earlier cycle settled is not asked about again.
  proc siteLevel(k: string): bool =
    not (k.startsWith("d/") or k.startsWith("src/") or k.split('/')[0] in treeChains)
  keys = keys.filterIt(not (siteLevel(it) and it in done))
  # S1: the tree's own sitemap.xml names only this tree's parts, so it is never uploaded;
  # the index is merged from the store below. Every part is within the protocol's cap
  # before anything is written.
  keys = keys.filterIt(it != "sitemap.xml")
  let sitemapParts = keys.filterIt(isSitemapPart(it))
  for k in sitemapParts:
    let bad = sitemapPartProblem(k, readFile(treeDir / k))
    if bad.len > 0: raise newException(PublishError, bad)

  keys.sort(proc(a, b: string): int =
    let ra = rankOf(classOf(a))
    let rb = rankOf(classOf(b))
    if ra != rb: cmp(ra, rb) else: cmp(a, b))

  var contentPuts = 0
  var currentKey = ""
  var halted = false

  # ── ONE LISTING INSTEAD OF ONE `head-object` PER KEY ──────────────────────
  #
  # The present⇒skip decision is unchanged; only how the store is asked is. A
  # single `list-objects-v2` answers "which of these keys exist" for the whole
  # prefix, and it answers it BETTER than a HEAD per key: N interleaved HEADs
  # observe N different moments of the store, this observes one. It is taken
  # here, inside the cycle, which is after `publishTree` has the lease — so the
  # one writer permitted to move this chain is the one holding the snapshot.
  var probe = keys
  if opts.takeLease: probe.add leaseKey(chain)
  result.listedPrefixes = listingPrefixes(probe)
  let stored = listScoped(store, result.listedPrefixes)
  let regRel = if opts.mergeRegistry: treeRegistryRel(treeDir) else: ""

  # ── R6: THE TRACE SCHEMA A TRACE IS ADDRESSED UNDER IS THE STORED ROW'S ────
  #
  # A trace's address (`/t/**`) is derived from the chain's `traceSchema`, and a
  # page or client derives it from the STORED registry row, not from the tree that
  # uploaded the trace. A tree whose traces were addressed under another schema
  # publishes every container where nothing looks for it — the published Aztec
  # generations did exactly that (`ctfs/v4` containers, a `ctfs/v6` row) and every
  # trace link answered 404. Refused whether or not this publish merges: a merge
  # would move the row and strand every trace already published under the old one.
  assertTraceSchemaAgreesWithStore(store, treeDir, chain, keys)

  # ── IS THIS STORE'S ETag AN MD5 OF THE OBJECT? ────────────────────────────
  #
  # `--refresh` has to answer "do the stored bytes differ from the tree's", and
  # a listing already carries an ETag which for an ordinary single-part PUT is
  # exactly that MD5 — so the answer is usually free. It is not free to ASSUME:
  # a store using SSE-KMS returns an ETag that is not a digest of the object at
  # all, and is a 32-hex string indistinguishable from one that is.
  #
  # So it is measured rather than assumed, at zero cost, against the one object
  # in the store whose exact bytes this process knows: the lease it just wrote.
  # If the ETag of the lease is the MD5 of the lease, ETags here are MD5s.
  #
  # The failure is one-sided either way, which is why this is safe before it is
  # fast: a mismatched ETag can only make `--refresh` re-upload something that
  # did not need it. It can never report a changed object as unchanged, because
  # that would take an MD5 collision with the tree's own bytes.
  var etagsAreMd5 = false
  if opts.takeLease:
    let lk = leaseKey(chain)
    if stored.hasKey(lk) and stored[lk].md5Known:
      etagsAreMd5 = stored[lk].etag == getMD5(opts.writer & "\n")

  # ── THE BULK BATCH, FLUSHED AT EVERY RANK BOUNDARY ────────────────────────
  #
  # §2.2's ordering is a rank order: nothing of rank r+1 may exist in the store
  # before everything of rank r does, which is what stops a manifest naming a
  # container that is not there and a generation root sealing maps that are not.
  # Batching WITHIN a rank cannot violate that; batching ACROSS one would. So
  # the batch is flushed whenever the rank changes — at most one bulk transfer
  # per class, and the phases stay in the order they were written in.
  var batch: seq[BulkItem] = @[]
  var batchRank = -1
  var confirmed: seq[string] = @[]   # every key handed to `putMany` this cycle

  proc flush() =
    if batch.len == 0: return
    if opts.progress:
      stderr.writeLine "  ", chain, ": uploading ", batch.len, " object(s) of rank ", batchRank
    # raises on a partial or failed transfer, and on a create-only trace object that
    # appeared in the store after the run read it back (`ObjectAppearedError`): that
    # object is not overwritten, and the run is refused before anything references it.
    try:
      store.putMany(batch)
    except ObjectAppearedError as e:
      raise newException(PublishError, "the origin now holds " & e.keys.join(", ") &
        ", which it did not hold when this run read it back; a trace object is never " &
        "overwritten, and the run's scan did not judge the stored bytes, so the run is " &
        "refused before its pointer moves")
    for it in batch: confirmed.add it.key
    batch.setLen 0

  # ── THE OBJECT'S OWN ENCODING, READ FROM ITS OWN MANIFEST (CCP-6) ─────────
  #
  # A container stored pre-compressed must be uploaded with the matching
  # `Content-Encoding` as object metadata, and the one place that fact is written
  # down is the `manifest.json` sitting beside it — the same document a consumer
  # reads it from, which is what keeps the two from disagreeing. There is no
  # tree-level marker on purpose: a second copy of the fact is a second thing to
  # go stale, and §2.8's determinism model already treats `t/**` as addressed by
  # its inputs.
  #
  # AN UNREADABLE MANIFEST RAISES, and it does not return "". That would be the
  # permissive default this campaign has now named four times, and here it is the
  # most expensive form of it: the object would be uploaded with its compressed
  # bytes and no header, which is the one state no consumer can parse and none
  # can diagnose.
  proc encodingOf(key: string): string =
    if classOf(key) != ocTraceContainer: return ""
    let mpath = treeDir / key.parentDir / "manifest.json"
    if not fileExists(mpath):
      # Rank order puts the manifest in the same tree as the container, on disk,
      # whatever the upload order is — so its absence is a malformed tree and not
      # a race. `validateTree` says so too; this says it before anything is sent.
      raise newException(CatchableError,
        "refusing to upload " & key & ": no manifest.json beside it, so whether the " &
        "object carries a Content-Encoding cannot be known. An object uploaded with " &
        "compressed bytes and no header is unparseable by every consumer")
    let m = parseJson(readFile(mpath))
    m{"container"}{"encoding"}.getStr("")

  proc item(key, srcPath: string): BulkItem =
    let bad = immutableCacheProblem(key, cacheControlFor(key))
    if bad.len > 0: raise newException(PublishError, bad)
    # A `/t/**` container or manifest is written CREATE-ONLY (SEC-962): it is never
    # overwritten, so one another writer put there after this run's read-back is
    # refused instead of replaced.
    BulkItem(key: key, srcPath: srcPath, contentEncoding: encodingOf(key),
             createOnly: strategyOf(classOf(key)) == stContentHash)

  let overwrite = toHashSet(opts.overwritePages)

  # ── THE STORED BYTES THE LOOP WILL COMPARE, FETCHED BEFORE IT, TOGETHER ─────
  #
  # Exactly the keys the loop below reads with a GET — a present `/t/**` object
  # (the determinism compare, which stays a byte compare) and, under `--refresh`,
  # a present object whose ETag cannot stand in for its MD5. Read here in one
  # concurrent batch instead of one `aws` process at a time inside the loop; the
  # comparison each one feeds is unchanged. Taken under the lease, like the listing.
  var needBytes: seq[string]
  for key in keys:
    let cls = classOf(key)
    if cls == ocCurrent or not stored.hasKey(key): continue
    if key in overwrite or key == regRel: continue
    if not fileExists(treeDir / key): continue
    case strategyOf(cls)
    of stContentHash: needBytes.add key
    of stKeyExistence:
      if (opts.refreshContent or supersedes(key, opts)) and not (etagsAreMd5 and stored[key].md5Known):
        needBytes.add key
    of stUnconditional: discard
  # Trace objects the run's scan already read back (`storedTraceConflicts`) are not
  # read again.
  var storedBytes = store.getMany(needBytes.filterIt(it notin prefetched))
  for k in needBytes:
    if k in prefetched: storedBytes[k] = prefetched[k]
  if opts.progress:
    stderr.writeLine "  ", chain, ": ", keys.len, " tree keys, ", stored.len,
      " stored under ", result.listedPrefixes.len, " prefixes, ", needBytes.len,
      " read back for a byte compare"

  # EVERY TRACE RECORD AND FACTS OBJECT THIS RUN WOULD SUPERSEDE IS JUDGED HERE, BEFORE THE FIRST WRITE,
  # with the same compare the loop below makes. One that a reader may have read refuses
  # the run, so a refusal writes nothing of this chain, `haltBeforePointer` or not. Only
  # under `--pointer-cas` (`supersedes`); `--refresh` is the operator's own overwrite and
  # is left as it was.
  if opts.pointerCas and not opts.refreshContent:
    var differing: seq[string]
    for key in keys:
      if not isTransactionKey(key) or not stored.hasKey(key): continue
      if key in overwrite or not fileExists(treeDir / key): continue
      let data = readFile(treeDir / key)
      let m = stored[key]
      let same =
        if etagsAreMd5 and m.md5Known: m.etag == getMD5(data)
        else:
          let (sd, sok) = storedBytes[key]
          sok and sd == data
      if not same: differing.add key
    assertTraceRecordsSupersedable(store, chain, differing, opts, casPointer)

  var deferredPages: seq[string]
  for key in keys:
    let cls = classOf(key)
    if cls == ocCurrent:
      currentKey = key           # deferred to the very end
      continue
    if key in overwrite and stored.hasKey(key):
      deferredPages.add key      # rewritten after the pointer, guarded
      continue
    let srcPath = treeDir / key
    if not fileExists(srcPath): continue
    if key == regRel:
      # R4: the registry is not written from the tree; it is merged into the
      # store's by compare-and-set, at its rank.
      flush()
      mergeRegistryUnderCas(store, treeDir, regRel, @[chain], opts, result)
      continue
    if key == hashIndexDescriptor and opts.mergeRegistry and not keys.anyIt(isHashIndexBasePart(it)):
      # After the parts it names (a lower rank, flushed here), before the pointer.
      flush()
      mergeHashIndexUnderCas(store, treeDir, chain, result)
      continue

    let rank = rankOf(cls)
    if rank != batchRank:
      flush()
      batchRank = rank

    # Queueing an upload (`batch.add` + `inc contentPuts`, below) never reads the
    # bytes into this process: `putMany` transfers from the tree file itself, so
    # a skipped object now costs no local I/O either.
    case strategyOf(cls)
    of stKeyExistence:
      if stored.hasKey(key):
        if opts.refreshContent or supersedes(key, opts):
          let data = readFile(srcPath)
          let m = stored[key]
          let same =
            if etagsAreMd5 and m.md5Known:
              m.etag == getMD5(data)
            else:
              let (sd, sok) = storedBytes[key]
              sok and sd == data
          if same:
            result.contentSkipped.add key
          else:
            # A refresh is a WRITE and is counted against the upload budget, so a
            # `maxContentUploads` crash drill stops in the same place whether the
            # objects it is stopping among are new or superseded.
            if opts.maxContentUploads > 0 and contentPuts >= opts.maxContentUploads:
              halted = true; break
            batch.add item(key, srcPath)
            inc contentPuts
            result.contentRefreshed.add key
            if isTransactionKey(key): result.traceRecordsSuperseded.add key
        else:
          result.contentSkipped.add key
          # A TRACE RECORD KEPT WITHOUT `--pointer-cas` IS NAMED, NOT HIDDEN: its stored bytes
          # are served in place of the tree's. Compared only where the listing's MD5 ETag
          # makes it free; elsewhere it would cost one read per record, so it is counted.
          if isTraceRecordKey(key) and not opts.pointerCas:
            let m = stored[key]
            if etagsAreMd5 and m.md5Known:
              if m.etag != getMD5(readFile(srcPath)): result.traceRecordsKept.add key
            else:
              inc result.traceRecordsUncompared
      else:
        if opts.maxContentUploads > 0 and contentPuts >= opts.maxContentUploads:
          halted = true; break
        batch.add item(key, srcPath)
        inc contentPuts
        result.contentUploaded.add key
    of stContentHash:
      # DELIBERATELY STILL A READ PER OBJECT. This is the determinism check, not
      # a skip optimisation: `/t/**` is addressed by the input that produced it,
      # so equal-key-different-bytes is an incident to be raised and never a
      # write to be made. Answering it from a listing's ETag would replace the
      # comparison with a digest of it, and the object whose bytes are in
      # question is the last one to take on faith. These are also the rarest
      # objects in a cycle — the historic ranges published on 2026-09-09 contain
      # none at all — so the per-object cost buys the property at no scale.
      if stored.hasKey(key):
        let data = readFile(srcPath)
        let (sd, sok) = storedBytes[key]
        let same =
          if cls == ocTraceManifest:
            sok and traceContentHash(sd) == traceContentHash(data)
          else:
            sok and sd == data
        if same:
          result.contentSkipped.add key
        else:
          # Input-addressed identity matched but the bytes did not: a
          # non-deterministic producer. Do NOT overwrite; record and alarm (§2.8a).
          result.determinismIncidents.add key
      else:
        if opts.maxContentUploads > 0 and contentPuts >= opts.maxContentUploads:
          halted = true; break
        batch.add item(key, srcPath)
        inc contentPuts
        result.contentUploaded.add key
    of stUnconditional:
      # A pointer — rewritten every cycle, idempotently. Their write order is
      # load-bearing ACROSS ranks (after everything they name, before
      # `current.json`), and that is what the rank flush above already enforces:
      # rank 90 is its own batch, written after every lower rank has returned.
      # Within the rank nothing orders one pointer against another, so they go up
      # together — 269 of them in the 2026-12-04 site tree, which one process each
      # turned into minutes — and the pre-flip confirmation now covers them too.
      batch.add item(key, srcPath)
      result.pointersWritten.add key

  flush()

  if halted:
    result.haltedBeforePointer = true
    result.publishedGeneration = result.resumedFrom.generation
    return

  # ── FAILURE ATOMICITY: THE POINTER FOLLOWS THE OBJECTS, NOT THE INTENT ────
  #
  # A bulk transfer moves many objects under one exit code, so "it returned" has
  # to be turned back into "each of these keys is in the store" before anything
  # references them. One listing does that for the whole cycle. Without it the
  # flip would be advertising a generation on the strength of a process's exit
  # status — which is the shape of the defect that put a pointer at head 74399
  # over a height map that stopped at 74099.
  if confirmed.len > 0:
    let after = listScoped(store, listingPrefixes(confirmed))
    var bad: seq[string] = @[]
    var compared = 0
    var sizeAndMd5 = 0
    var sizeOnly = 0
    var md5Only = 0
    var presenceOnly = 0
    for k in confirmed:
      inc compared
      let src = treeDir / k
      if not after.hasKey(k):
        bad.add k & " (absent)"
        inc presenceOnly
      else:
        let sizeKnown = after[k].size >= 0
        let md5Known = etagsAreMd5 and after[k].md5Known
        if sizeKnown and md5Known: inc sizeAndMd5
        elif sizeKnown: inc sizeOnly
        elif md5Known: inc md5Only
        else: inc presenceOnly
        if sizeKnown and after[k].size != getFileSize(src):
          # A short object is the shape a truncated transfer takes, and it is
          # invisible to a presence check.
          bad.add k & " (size " & $after[k].size & " != " & $getFileSize(src) & ")"
        elif md5Known and after[k].etag != getMD5(readFile(src)):
          bad.add k & " (content digest differs)"
      if bad.len >= 5: break        # the first few name the failure; the count is the story
    if bad.len > 0:
      raise newException(PublishError,
        "refusing to flip the pointer: " & $confirmed.len &
        " object(s) were uploaded in bulk and the store does not confirm all of " &
        "them — " & bad.join("; "))
    # A future early exit that left `bad` empty would otherwise flip the pointer
    # over keys the listing never looked at. The five-bad-key `break` above
    # raises before this, and keeps its message.
    doAssert compared == confirmed.len
    result.confirmed = compared
    if opts.progress:
      stderr.writeLine "  ", chain, ": confirmed ", compared, "/", confirmed.len,
        " by listing (", listingCompareLabel(sizeAndMd5, sizeOnly, md5Only, presenceOnly), ")"

  # ── THE ACCEPTED-GENERATIONS RECORD, BETWEEN THE CONTENT AND THE FLIP ──────
  #
  # Write order (Rendering-And-Delivery §4.2b): content, then the record's new
  # entry, then `current.json` naming the record's head. A stop after the append
  # and before the flip leaves the record one entry ahead of the pointer's head,
  # which the validator accepts; the pointer never names a head the record lacks.
  # The entry is appended only on the validator's receipt for THIS root's bytes.
  var acceptedHeadNow = ""
  if currentKey.len > 0:
    var gen = ""
    try: gen = parseJson(readFile(treeDir / currentKey)){"generation"}.getStr
    except CatchableError: discard
    if opts.acceptReceipt != nil:
      let r = receiptEntry(opts.acceptReceipt, chain)
      let rootKey = rootPath(chain, gen)
      if r == nil or r{"generation"}.getStr != gen:
        raise newException(PublishError, "the validation receipt has no entry for " &
          chain & " generation '" & gen & "'; refusing to flip a generation it does " &
          "not accept")
      # The root as it will be served: the tree's, or, for a tree rendered over a
      # generation the store already holds, the store's.
      var rootBytes = ""
      var haveRoot = false
      if fileExists(treeDir / rootKey):
        rootBytes = readFile(treeDir / rootKey)
        haveRoot = true
      else:
        let (d, outcome) = store.fetch(rootKey)
        case outcome
        of foFound: (rootBytes, haveRoot) = (d, true)
        of foAbsent: discard
        of foUnreadable:
          raise newException(PublishError, "cannot read " & rootKey & ": the store did " &
            "not answer, so the validation receipt cannot be compared with it; refusing " &
            "to flip " & chain & " to generation '" & gen & "'")
      if haveRoot and rootDigest(rootBytes) != r{"rootSha256"}.getStr:
        raise newException(PublishError, "the validation receipt's root digest for " &
          chain & " generation '" & gen & "' is not the digest of " & rootKey &
          " as published; refusing to accept bytes the validator did not judge")
      # The receipt's members are judged by the same rule the validator applies to a
      # published entry (`accepted.entryWhyNot`), so this writer never appends an
      # entry that would make every later validation of the record fail.
      if r{"artifactSchemaVersion"} == nil or r{"artifactSchemaVersion"}.kind != JInt or
         r{"validatedUnder"} == nil or r{"validatedUnder"}.kind != JString or
         r{"rootSha256"} == nil or r{"rootSha256"}.kind != JString:
        raise newException(PublishError, "the validation receipt's entry for " & chain &
          " generation '" & gen & "' lacks an integer artifactSchemaVersion, a string " &
          "validatedUnder or a string rootSha256; refusing to accept it")
      let asv = r["artifactSchemaVersion"].getInt
      let under = r["validatedUnder"].getStr
      if haveRoot:
        let why = entryWhyNot(gen, asv, r["rootSha256"].getStr, under,
                              declaredVersionOf(rootBytes))
        if why.len > 0:
          raise newException(PublishError, "the validation receipt's entry for " &
            chain & " " & why & "; refusing to accept it")
      let (stored, present, _) = storedAccepted(store, chain)
      if not haveRoot:
        # A tree rendered over a generation that is neither in the tree nor in this
        # store (a dry run into an empty local store): there is no root to bind the
        # receipt to, so nothing is appended. Accepting less is the safe direction. A
        # record that exists keeps its head on the pointer.
        if present: acceptedHeadNow = stored.head
        if opts.progress:
          stderr.writeLine "  " & chain & ": " & rootKey & " is neither in the tree " &
            "nor in the store; generation '" & gen & "' is not appended"
      elif not present and result.resumedFrom.present:
        # A CHAIN PUBLISHED BEFORE THE RECORD EXISTED. Its older generations are
        # unaccepted until the one-time bootstrap writes the record's first
        # entries (blocktracer-accept-generations), and the bootstrap refuses an
        # existing record that differs from its plan. So the first record of an
        # existing chain is the bootstrap's to write, never this run's: nothing is
        # appended, and the flip records no head.
        result.acceptDeferredToBootstrap = true
        if opts.progress:
          stderr.writeLine "  " & chain & ": no " & acceptedPath(chain) & " yet; " &
            "generation '" & gen & "' is not appended until the accepted-" &
            "generations bootstrap has run"
      else:
        acceptedHeadNow = acceptGeneration(store, chain, gen, r{"rootSha256"}.getStr,
                                           asv, under).head
        result.accepted = true
    else:
      let (stored, present, _) = storedAccepted(store, chain)
      if present: acceptedHeadNow = stored.head

  if opts.haltBeforePointer:
    # Crash simulated after all content is in place but before the visibility flip.
    # The store now holds unreferenced content (safe, §2.3) and `current.json`
    # still names the previous generation.
    result.haltedBeforePointer = true
    result.publishedGeneration = result.resumedFrom.generation
    return

  # ── A CLASS THIS GENERATION DOES NOT JUDGE, WHOSE SERVED BUNDLE THE CURRENT LIST
  # NO LONGER ADMITS, IS WITHDRAWN ONLY BEHIND `withdrawUnadmittedUnjudged`
  # (Static-Site-Architecture.md §2.1a) ────────────────────────────────────────
  #
  # The generation wrote its own pointer for every class it judges; every other
  # class keeps the pointer already served. When that pointer admits a bundle the
  # source-display list has since dropped, it would go on showing source no rule
  # allows. With the option, the publish writes a withdrawal for it here: after this
  # cycle's objects, before the flip and before any deploy-time check reads the
  # served pointers; a pointer that still admits is not rewritten. Without it (the
  # default, pending a decision), the pointer is left in place and the deploy-time
  # check below fails on it, so the chain is not switched: fail-closed.
  if opts.withdrawUnadmittedUnjudged:
    result.pointersWithdrawn = withdrawDroppedClasses(store, treeDir, chain)

  # Step 12: the visibility flip. Everything it can reference is already present.
  #
  # ── THE SERVED POINTERS ARE CHECKED LAST, AND THE SWITCH IS CONDITIONAL ON WHAT
  # THE CHECK READ (Static-Site-Architecture.md §2.1a, "The served pointers are
  # checked at deploy time") ────────────────────────────────────────────────
  #
  # `checkServedPointers` is the last thing before the switch: it reads the chain's
  # `current.json` with its ETag, then every `/src/{chain}/*/current.json` the origin
  # serves, and fails the publish on any it may not serve. The switch is then a
  # compare-and-swap against the ETag the check read (`putIfMatch`, or
  # `putIfAbsent` when the check read nothing), so a publish that ran concurrently
  # on this origin makes this one fail instead of being overwritten or overwriting
  # it. There is no unconditional write here, on any origin: one that cannot
  # switch conditionally was refused before anything was written
  # (`supportsConditionalSwitch`).
  if currentKey.len > 0:
    var bytes = readFile(treeDir / currentKey)
    # The pointer records the head this run established, and no other: a head the
    # tree's own current.json carries is never passed through.
    bytes = withAcceptedHead(bytes, acceptedHeadNow)
    # THE SERVED-TREE GATES, before the served-pointer check reads the ETag the
    # switch compares against: the generation gate and the drop check (see
    # `generationGateFindings`), over the store as this cycle has left it.
    if judgedChain:
      var gate = generationGateFindings(store, treeDir, chain)
      var dropsDoc: JsonNode = nil
      let dropsText = (if opts.dropsAllowList.len == 0: committedDropsJson
                       else: (try: readFile(opts.dropsAllowList) except CatchableError: ""))
      try: dropsDoc = parseJson(dropsText)
      except CatchableError: dropsDoc = nil
      let shape = dropsFindings(dropsDoc)
      for w in shape: gate.add "the drops allow-list: " & w
      let allowed = (if shape.len == 0: allowedDrops(dropsDoc) else: initHashSet[string]())
      for d in droppedClassFindings(chain, shownBefore,
                                    treeGenerationIsSynthetic(treeDir, chain),
                                    storeReader(store), allowed):
        gate.add d.where & ": " & d.what
      if gate.len > 0:
        raise newException(PublishError, "the served tree of chain '" & chain &
          "' fails the deploy-time gate, so the chain is not switched: " &
          gate.join("; "))
    # THE CONTAINER SCAN RAN BEFORE THIS RUN WROTE ANYTHING (`assertRunScanned`, from
    # `publishTree` and the one-chain `publishChain`), over every key the run serves.
    let checked = checkServedPointers(store, treeDir, chain)
    let gen = treeGeneration(treeDir, chain)
    let written = toHashSet(result.pointersWritten & result.pointersWithdrawn)
    var replaced: RuleStated = (true, "")
    if judgedChain:
      replaced = servedStatesTheRule(store, chain, checked)
      let findings = switchFindings(store, chain, gen, checked, replaced, written)
      if findings.len > 0:
        raise newException(PublishError, "chain '" & chain & "' is not switched: " &
          findings.join("; "))
    if opts.pointerCas and checked.etag != casEtag:
      raise newException(PublishError, "pointer-cas: " & currentKey & " changed " &
        "after this run read it; another writer flipped the chain. Its content " &
        "is in place and unreferenced; nothing was overwritten.")
    let won =
      if not checked.present: store.putIfAbsent(currentKey, bytes)
      else: store.putIfMatch(currentKey, bytes, checked.etag)
    if not won:
      raise newException(PublishError, "conditional switch lost: " & currentKey &
        " changed after the served-pointer check read it; another publish switched " &
        "the chain. Its content is in place and unreferenced; nothing was overwritten.")
    # ── AND THE SOURCE POINTERS ARE RE-READ AFTER THE SWITCH ──────────────────
    #
    # A class's `/src/{chain}/{codeHash}/current.json` is one mutable object per
    # class (the served path the spec fixes), so a concurrent publish can overwrite
    # a pointer or withdrawal this one wrote, after this one's check and before or
    # after its switch, and the conditional switch of `current.json` cannot see that.
    # So every source pointer this publish wrote, and every withdrawal it wrote for
    # an unjudged class, is read back once the switch has succeeded, and the publish
    # fails, naming each, when the origin now serves something else.
    var raced: seq[string]
    var mine: seq[(string, JsonNode)]
    for k in result.pointersWritten:
      if k.startsWith("src/" & chain & "/") and k.endsWith("/current.json"):
        mine.add (k, parseJson(readFile(treeDir / k)))
    for k in result.pointersWithdrawn:
      mine.add (k, withdrawalPointer(chain, k.split('/')[2]))
    proc servedNow(k: string): JsonNode =
      let (data, outcome) = store.fetch(k)
      if outcome == foFound:
        try: return parseJson(data)
        except CatchableError: discard
      nil
    for (k, wrote) in mine:
      let found = servedNow(k)
      if found != nil and found == wrote: continue
      let cls = k.split('/')[2]
      var line = "class " & cls & " (" & k & "): this publish wrote " & $wrote &
                 ", the origin serves " & (if found == nil: "nothing readable" else: $found)
      # A CLASS THIS PUBLISH WITHDREW IS NEVER LEFT ADMITTED. Its withdrawal is
      # written again and read back before the publish fails; an admitting pointer
      # someone else wrote over it would otherwise stay served until the re-run.
      if wrote{WithheldMember} != nil:
        store.put(k, pretty(wrote) & "\n")
        let again = servedNow(k)
        line.add (if again != nil and again == wrote: "; the withdrawal was written again"
                  else: "; the withdrawal could NOT be written again")
      raced.add line
    # A POINTER THAT CAME IN BETWEEN THE LISTING AND THE SWITCH, which only a writer
    # without the chain's lease can add. Asked only where the listing decided, that is over
    # a generation that did not state the rule. It is no race that a re-run settles: the
    # generation served from now on states the rule, and a re-run leaves what is in place.
    if not replaced.states:
      var late: seq[string]
      for attempt in 1 .. 3:         # a re-run would not ask again
        try:
          late = unwrittenPointers(store, chain, written)
          break
        except PublishError as e:
          if attempt == 3: raced.add "the source pointers could not be listed again (" & e.msg & ")"
          else: sleep(1000)
      if late.len > 0:
        raise newException(PublishError, "chain '" & chain & "' is switched to generation " & gen &
          ", and something else wrote " & late.named & " meanwhile. A re-run does not undo that: " &
          "withdraw or remove it while nothing publishes the chain" &
          (if raced.len > 0: "; and: " & raced.join("; ") else: ""))
    if raced.len > 0:
      raise newException(PublishRaceError, "a concurrent publish changed source " &
        "pointer(s) this publish wrote for chain '" & chain & "' after it switched " &
        currentKey & "; re-run the publish, which rewrites this generation's " &
        "pointers: " & raced.join("; "))
    result.pointersWritten.add currentKey
    result.pointerFlipped = true

  # Mutable pages last: an abort before here leaves the pointer ahead of its
  # listings until the next tick, never a listing ahead of its data.
  var batchPages: seq[BulkItem]
  var marked: seq[string]
  for key in deferredPages:
    if headMarkIn(readFile(treeDir / key)).len > 0: marked.add key
  let storedPages = store.getMany(marked)    # concurrently, as above
  for key in deferredPages:
    let ours = readFile(treeDir / key)
    if headMarkIn(ours).len > 0:
      let (sd, sok) = storedPages[key]
      if sok and storedIsAhead(sd, ours):
        result.pagesGuarded.add key
        continue
    batchPages.add BulkItem(key: key, srcPath: treeDir / key)
    result.pagesRewritten.add key
  if batchPages.len > 0: store.putMany(batchPages)

  # S2-S9: the sitemap index, merged AFTER the flip from every part in the store; a refusal is
  # deferred to the next tick, never a failed chain publish.
  if sitemapParts.len > 0:
    mergeSitemapIndexAfterFlip(store, treeDir, sitemapParts, opts.writer, result)

  if result.hashIndexRetry:
    mergeHashIndexUnderCas(store, treeDir, chain, result)
    if result.hashIndexRetry:
      raise newException(PublishRaceError, "chain '" & chain & "' is switched and its pages are " &
        "written, but " & hashIndexDescriptor & " is not (" & result.hashIndexNotWritten &
        "); re-run the publish of this tree, which writes it")

  result.publishedGeneration = readSyncState(store, chain).generation
  for k in result.contentUploaded & result.contentSkipped & result.contentRefreshed &
           result.pointersWritten & result.determinismIncidents:
    if siteLevel(k): done.incl k

proc snapshotTree*(treeDir: string): string =
  ## A PRIVATE COPY OF THE TREE, TAKEN ONCE BEFORE THE SCAN, that the whole run then
  ## reads: the scan, the gates and every upload (SEC-962). The scan judges bytes it
  ## reads from files, and the upload transfers files, so a tree file rewritten between
  ## the two (by another process, or a build still writing) would be uploaded without
  ## ever being judged. Judged and uploaded from this copy, the bytes judged are the
  ## bytes put. Every container and JSON object, the objects the scan reads, is COPIED
  ## byte for byte into a fresh 0700 directory; any other file (a page, an asset, which
  ## no scan reads) is hard-linked, or copied where a link cannot be made. The caller
  ## removes the directory.
  ##
  ## Only regular files are copied. A tree with a pointer, or anything below `src/`, that is
  ## none is refused, and so is one that cannot be listed whole.
  var files: seq[string]
  try:
    for (path, kind) in everythingBelow(treeDir):
      if kind == ekFile: files.add path
      elif path.startsWith("src/") or path in ["src", "d"] or
           path.extractFilename == "current.json" or
           (path.startsWith("d/") and path.count('/') == 1):
        raise newException(PublishError, "the tree cannot be published: " & path &
          " is not a regular file")
  except OSError as e:
    raise newException(PublishError, "the tree cannot be published: it cannot be listed: " & e.msg)
  result = createTempDir("bt-publish-snapshot-", "")
  setFilePermissions(result, {fpUserRead, fpUserWrite, fpUserExec})
  for p in files:
    let src = treeDir / p
    let dst = result / p
    createDir parentDir(dst)
    if p.endsWith(".ct") or p.endsWith(".json"):
      writeFile(dst, readFile(src))
    else:
      try: createHardlink(src, dst)
      except CatchableError: writeFile(dst, readFile(src))

proc publishChain*(store: ObjectStore, treeDir, chain: string,
                   opts: PublishOptions): PublishResult =
  ## Publish one chain: the container scan over every key the cycle serves, BEFORE
  ## anything is written (`assertRunScanned`), then the cycle, both over one private
  ## snapshot of the tree (`snapshotTree`).
  let treeDir = snapshotTree(treeDir)
  defer: removeDir treeDir
  assertCandidatesStateTheRule(store, treeDir, @[chain])
  let (prefetched, alarms) = assertRunScanned(store, treeDir, @[chain], opts)
  assertNoPointerWithoutSwitch(treeDir, @[chain])
  if opts.afterScan != nil: opts.afterScan()
  var done = initHashSet[string]()
  for a in alarms: done.incl a.obj   # never uploaded, also when the origin loses it meanwhile
  result = publishChainCycle(store, treeDir, chain, opts, done, prefetched)
  for a in alarms: result.sideFilesAlreadyServed.add a.obj & ": " & a.what

# ---------------------------------------------------------------------------
# The global-pointer guard (§2.2a), and the bug it exists for.
# ---------------------------------------------------------------------------
#
# MEASURED, NOT HYPOTHETICAL. Publishing `aztec` and then `aztec-testnet` into one
# bucket left the store's registry naming ONLY `aztec-testnet`. All 102,689 of
# `aztec`'s blocks were still present and fetchable by hash, and invisible,
# because the registry is the only thing that lists a chain.
#
# THE MECHANISM IS NOT VISIBLE FROM THE SYMPTOM. `registry/**` classifies as
# `ocPointer`, whose strategy is `stUnconditional` — "always (re)write". The key
# is GLOBAL: it carries no chain segment, so both chains write the same key.
# `ingest.nim` does merge a registry, and its own comment names this hazard, but
# it merges within ONE TREE (it reads `cfg.outDir/registry` and adds a key). Two
# chains ingested into two trees each produce a registry holding one chain, and
# the second publish overwrites the first. The seam was right; it was at the
# wrong level.
#
# THE FIX IS TO INGEST EVERY CHAIN INTO ONE SHARED TREE, so `ingest.nim`'s merge
# sees both. This guard does not enforce that directly — it refuses the OUTCOME,
# which is the thing that must never reach the store:
#
#   1. a global `stUnconditional` key that is not a known one. A new global
#      pointer added later gets this bug for free, and silently. `idx/**/meta.json`
#      and `index.html` / `sitemap.xml` / `robots.txt` are already in that class
#      and are emitted by the demo generator today; a chain producer that starts
#      emitting one would reproduce this exactly.
#   2. a registry that DROPS a chain the store already holds. This is the check
#      that would have caught the measured bug, and it is content-aware because
#      the generic rule cannot be: the registry is legitimately global and
#      legitimately rewritten, and what makes a write wrong is that it loses a row.

# WHOLE-SITE OBJECTS, AND WHY THEY ARE SAFE WHILE AN UNKNOWN ONE IS NOT.
#
# Once `blocktracer.org` is served from the bucket, the bucket is the origin for the
# SITE and not only the data plane: the published tree carries `index.html`, the
# sitemap, the 404 page, the fonts, and `idx/**` — the global hash index, which
# `buildGlobalHashIndex` computes over EVERY chain at once. All of those are global
# keys under unconditional rewrite, exactly like the registry.
#
# They are nonetheless safe, and the reason is not that they are on this list. It is
# that `assertRegistryKeepsKnownChains` runs beside this check and refuses any tree
# that does not already know every chain the store knows. A tree that passes THAT is
# a whole-site tree by construction, so its whole-site objects were built over the
# whole site and rewriting them loses nothing. A single-chain tree cannot reach this
# point at all.
#
# So this list is not "objects we trust". It is "objects whose sharing we have
# already reasoned about", and the check below exists for the one we have not: a new
# global pointer added later inherits the registry bug for free and silently, and
# should stop a publish until someone decides what merging it means.
const knownGlobalPointers = [
  "registry/",      # merged by ingest.nim within a tree; guarded semantically below
  "src/",           # src/{chain}/{contentHash}/current.json — chain- AND content-scoped
  "idx/",           # global hash index: a release builds it over every chain, a one-chain
                    # publish merges its layers into the stored descriptor (compare-and-set)
  "assets/", "_a/", # fonts and immutable client assets
  "index.html", "sitemap.xml", "robots.txt", "404.html",
  "sitemap/",       # sitemap parts; the index over them is merged under the lease (S1)
]

func isChainScoped(key: string): bool =
  ## `d/{chain}/…` — two chains never write the same key, so a rewrite is safe.
  key.startsWith("d/")

proc assertNoUnknownGlobalPointer(treeDir: string) =
  for key in enumerateTree(treeDir):
    if strategyOf(classOf(key)) != stUnconditional: continue
    if isChainScoped(key): continue
    var known = false
    for k in knownGlobalPointers:
      if key.startsWith(k): known = true
    if known: continue
    raise newException(PublishError,
      "refusing to publish '" & key & "': it is a GLOBAL key (no chain segment) written " &
      "with the unconditional-rewrite strategy, so publishing one chain would overwrite " &
      "whatever another chain wrote there. This is the defect that left the registry naming " &
      "one chain while the other's blocks sat in the store unreferenced. If this object is " &
      "genuinely shared and must be merged across chains, ingest every chain into ONE tree " &
      "so the merge happens before publication, then add its prefix to `knownGlobalPointers` " &
      "with a check like `assertRegistryKeepsKnownChains`.")

proc assertRegistryKeepsKnownChains(store: ObjectStore, treeDir: string) =
  ## A registry write may add chains and may change rows. It may not LOSE a chain.
  # The contract version lives in the filename and this module has no constant for it, so the
  # tree is asked rather than told: whatever `chains.v*.json` it carries is the one to check.
  var rel = ""
  let regDir = treeDir / "registry"
  if dirExists(regDir):
    for kind, path in walkDir(regDir):
      let base = extractFilename(path)
      if kind == pcFile and base.startsWith("chains.v") and base.endsWith(".json"):
        rel = "registry/" & base
        break
  if rel.len == 0: return
  let local = treeDir / rel
  if not fileExists(local): return
  let (stored, ok) = store.get(rel)
  if not ok: return                      # first publish: nothing to lose
  var have, want: JsonNode
  try:
    have = parseJson(stored){"chains"}
    want = parseJson(readFile(local)){"chains"}
  except CatchableError:
    return                               # unparseable is a different problem, not this one
  if have == nil or want == nil: return
  var dropped: seq[string]
  for name, _ in have.pairs:
    if want{name} == nil: dropped.add name
  if dropped.len > 0:
    raise newException(PublishError,
      # NAME THE OBJECT, not only the property. The post-hoc finding this guard
      # replaced listed the global objects that had stopped naming the chain, so
      # a reader knew where to look; the refusal that superseded it named the
      # chains and left the object implicit in the word "registry". `trehearse`
      # asked for the key by name and could not find it — a smaller loss than
      # the chain, and the same kind.
      "refusing to publish a registry that drops chain(s) " & dropped.join(", ") &
      " (the object is " & rel & "): the store lists them and this tree does not. " &
      "The registry is the only object that " &
      "lists a chain, so writing this would leave those chains' objects present in the store " &
      "and invisible to every reader. This happens when each chain is ingested into its OWN " &
      "tree: each tree's registry then holds one chain and the second publish overwrites the " &
      "first. Ingest every chain into ONE shared tree — `ingest.nim` merges a registry within " &
      "a tree — and publish that.")

proc assertEveryObjectIsClaimed(treeDir: string) =
  ## No object in the tree may belong to no chain IN THE TREE.
  ##
  ## SKIPPING IS THE FAILURE MODE, NOT UPLOADING. `publishChain` filters the tree by
  ## `belongs`, so an object no chain claims is not refused — it is silently absent from
  ## the store while the publish exits 0. That shipped a site with no `404.html`, and a
  ## coverage rehearsal later found seven more, including `replay-engine/**`: the
  ## debugger's engine and its wasm, without which every page renders and every debug
  ## session fails to load its engine.
  ##
  ## THE QUESTION IS ABOUT THE TREE, NOT ABOUT THIS RUN. Asking whether the chains being
  ## published claim every key makes a single-chain publish refuse another chain's data,
  ## which is normal and correct. The invariant is that the tree is self-consistent:
  ## every object is scoped to some chain the tree contains, or is site-level.
  ##
  ## `belongs` is now scope-based rather than an allowlist, so nothing should reach this.
  ## That is exactly why it is here: the previous rule also looked complete, and the cost
  ## of being wrong is a defect invisible from the publisher's own output.
  let treeChains = discoverChains(treeDir)
  var orphans: seq[string]
  for key in enumerateTree(treeDir):
    var claimed = false
    if key.startsWith("d/"):
      for c in treeChains:
        if key.startsWith("d/" & c & "/"): claimed = true; break
    elif key.startsWith("src/"):
      for c in treeChains:
        if key.startsWith("src/" & c & "/"): claimed = true; break
    else:
      claimed = true                 # site-level, or a chain's entry pages
    if not claimed: orphans.add key
  if orphans.len > 0:
    raise newException(PublishError,
      "refusing to publish: " & $orphans.len & " object(s) in the tree belong to no chain " &
      "the tree contains, and would be SKIPPED SILENTLY at exit 0, e.g. " &
      orphans[0 ..< min(5, orphans.len)].join(", ") &
      ". Either the owning chain is missing from d/, or the key is misfiled. Do not add " &
      "them to an allowlist by name: that is what dropped `404.html` and `replay-engine/**`.")

proc publishReport*(results: openArray[PublishResult]): JsonNode =
  ## The machine-readable report of a run (`blocktracer-publish --report`): per chain, the
  ## generation it published and EVERY trace record it superseded, kept or left uncompared.
  ## The superseded list is complete on purpose: `/ts/**` is immutable at the edge, so an
  ## edge may still hold an old copy of each, and the deployment purges exactly these keys.
  var chains = newJArray()
  for r in results:
    chains.add %*{"chain": r.chain, "publishedGeneration": r.publishedGeneration,
                  "pointerFlipped": r.pointerFlipped, "haltedBeforePointer": r.haltedBeforePointer,
                  "traceRecordsSuperseded": r.traceRecordsSuperseded,
                  "traceRecordsKept": r.traceRecordsKept,
                  "traceRecordsUncompared": r.traceRecordsUncompared,
                  "sideFilesAlreadyServed": r.sideFilesAlreadyServed}
  %*{"report": "blocktracer-publish", "version": 1, "chains": chains}

proc publishTree*(store: ObjectStore, treeDir: string,
                  opts = defaultOptions()): seq[PublishResult] =
  ## Publish every chain found in `treeDir` (or just `opts.chain`). Each chain is a
  ## strictly-ordered cycle under its own single-writer lease; different chains are
  ## independent (§2.3). The run reads one private snapshot of the tree, taken before
  ## anything else (`snapshotTree`), so the bytes its scan judges are the bytes it puts.
  let treeDir = snapshotTree(treeDir)
  defer: removeDir treeDir
  var chains =
    if opts.chain.len > 0: @[opts.chain] else: discoverChains(treeDir)
  if chains.len == 0:
    raise newException(PublishError, "no chains found under " & treeDir / "d")
  # Before any write, and before the lease: a refusal here costs nothing, while the
  # same refusal after the first pointer lands has already lost a chain.
  assertNoUnknownGlobalPointer(treeDir)
  if opts.mergeRegistry:
    # The same merge the write will do, against the registry as it is now, so an
    # R2/R3 refusal costs nothing. The write reads it again (R4).
    assertMergedPublishIsScoped(treeDir, chains, opts.declaredGlobals)
    let rel = treeRegistryRel(treeDir)
    if rel.len > 0:
      let (data, outcome) = store.fetch(rel)
      if outcome == foUnreadable:
        raise newException(PublishError, "cannot read " & rel & "; refusing to merge")
      if outcome == foFound:
        discard mergeRegistryRows(parseJson(data), parseJson(readFile(treeDir / rel)),
          chains, opts.allowNewChain,
          proc (c: string): seq[string] = unrecordedTracedRows(treeDir, c))
      elif not opts.allowNewChain:
        raise newException(PublishError, "R2: the store holds no " & rel &
          "; pass --allow-new-chain on the run that is that decision.")
  else:
    assertRegistryKeepsKnownChains(store, treeDir)
  assertEveryObjectIsClaimed(treeDir)
  assertCandidatesStateTheRule(store, treeDir, chains)
  # After the scan, whose refusal comes first, and before anything it lets happen.
  var opts = opts
  let onceScanned = opts.afterScan
  opts.afterScan = proc () =
    assertNoPointerWithoutSwitch(treeDir, chains)
    if onceScanned != nil: onceScanned()
  # THE CONTAINER SCAN, ONCE, OVER EVERY KEY THIS RUN SERVES, BEFORE ANY WRITE: no
  # lease, upload, pointer, registry merge or withdrawal precedes it (SEC-962). It used
  # to run inside each chain's cycle just before its switch, so a chain whose tree has
  # no `current.json`, a `haltBeforePointer` run and every site-level object an earlier
  # cycle settled went up unscanned.
  let (prefetched, alarms) = assertRunScanned(store, treeDir, chains, opts)
  if opts.afterScan != nil: opts.afterScan()
  var done = initHashSet[string]()
  for a in alarms: done.incl a.obj   # never uploaded, also when the origin loses it meanwhile
  for chain in chains:
    if opts.takeLease and not acquireLease(store, chain, opts.writer):
      raise newException(PublishError,
        "chain '" & chain & "' is locked by another publisher (lease held)")
    try:
      let t0 = epochTime()
      if opts.progress: stderr.writeLine "chain ", chain, ": publishing"
      result.add publishChainCycle(store, treeDir, chain, opts, done, prefetched)
      # The run's, not one chain's: the first chain's result carries them.
      if result.len == 1:
        for a in alarms: result[0].sideFilesAlreadyServed.add a.obj & ": " & a.what
      if opts.progress:
        stderr.writeLine "chain ", chain, ": done in ", formatFloat(epochTime() - t0,
          ffDecimal, 1), " s — ", result[^1].contentUploaded.len, " uploaded, ",
          result[^1].contentSkipped.len, " skipped"
    finally:
      if opts.takeLease: releaseLease(store, chain, opts.writer)
