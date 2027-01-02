## `blocktracer-publish` — the resumable, incremental delta publisher (M8).
##
## Reconciles a generated tree (one generation from the demo generator, or the real
## pipeline's processing output) against an object-store backend: uploads only the
## additions, in dependency order, then atomically flips `current.json`. Idempotent
## and resumable — a re-run uploads zero content objects, and a killed run resumes
## from the published `current.json` with no gap or double-upload.
##
## Usage:
##   blocktracer-publish --tree DIR --backend local --dest DIR [--chain C] [--writer ID]
##   blocktracer-publish --tree DIR --backend s3 --bucket NAME [--endpoint URL]
##                        [--prefix P] [--chain C] [--writer ID]
##
## Flags:
##   --tree DIR       the generated tree to publish (required)
##   --backend        local | s3          (default: local)
##   --dest DIR       local backend: the store directory (required for local)
##   --bucket NAME    s3/r2 backend: bucket name (required for s3)
##   --endpoint URL   s3/r2 backend: R2 endpoint (https://<acct>.r2.cloudflarestorage.com)
##   --prefix P       s3/r2 backend: key prefix inside the bucket
##   --chain C        publish only chain C (default: every chain under DIR/d)
##   --writer ID      lease owner id (default: publisher-<pid>)
##   --no-lease       skip the per-chain single-writer lease (local preview only)
##   --halt-before-pointer   stop after content, before the visibility flip (drill)
##   --refresh        re-read every key-existence object and supersede the ones whose
##                    bytes differ from the tree's. OFF by default: the ordinary cycle
##                    must upload zero on a re-run, and this one costs a GET per object.
##                    It is what makes "a range can be refreshed after a producer fix"
##                    true — without it a corrected object never reaches a store that
##                    already holds the wrong one, because its key did not move.
##
## The continuous site publisher's flags (Publishing-And-Caching §2.5):
##   --merge-registry        merge this tree's rows into the stored registry
##                           by compare-and-set (R1–R4) instead of
##                           refusing a tree that lacks the store's other chains
##   --allow-new-chain       R2: the run that adds a slug says so
##   --declared-globals F    R5: the whole-site keys (one per line) this publish
##                           may carry; any other is refused
##   --pointer-cas           flip `current.json` with If-Match on the ETag read
##                           at start (If-None-Match when it was absent)
##   --base-generation G     with --pointer-cas: the generation this tree built
##                           on; the run refuses unless the store still names it
##   --report F              write a JSON report of the run to F on success: per chain, its
##                           published generation and EVERY trace record superseded (an
##                           edge may hold the old bytes: purge these keys), kept or
##                           left uncompared. The log shows only counts and first keys.
##                           A run that fails, or races (exit 4), writes no report, and
##                           a report already at F is removed when the run starts.
##   --overwrite-pages F     the pages a render pack re-rendered (one key per line):
##                           written after the pointer even when present, and a
##                           page whose stored `bt-head` mark is ahead is skipped
##   --accept-receipt F      the receipt `blocktracer-validate --receipt F` wrote for
##                           this tree: each chain's generation is appended to its
##                           accepted-generations record (d/<chain>/accepted.json)
##                           before the flip, and the flip records the record's head
##                           (Rendering-And-Delivery §4.2b). Without it nothing is
##                           appended and the stored head is carried forward
##   --recover-own-lease     once the container scan has passed and before taking
##                           leases, delete this writer's OWN dead chain and
##                           registry leases (writer id
##                           `<unit>@<machine-id>:<boot-id>:<pid>[:<nonce>]`);
##                           never another writer's. A run the scan refuses
##                           deletes nothing
##   --break-stale-leases    once the container scan has passed and before taking
##                           leases, delete EVERY `_leases/*.lock`, whoever holds
##                           it, printing each holder: for an origin only one
##                           serialized workflow writes, where a lease present at
##                           the start belongs to a killed run. A run the scan
##                           refuses deletes nothing
##   --forget-sitemap-part P --reason TEXT
##                           the operator's RECORDED step for a sitemap part that is lost
##                           or deliberately removed (a demoted chain): writes the tombstone
##                           sitemap/_forgotten/P.json that the index merge honours (S8);
##                           needs no --tree; deletes nothing; exits 65 without a reason.
##
## SIGTERM releases every lease this process holds before exiting 143, so a
## stopped or timed-out unit does not wedge its chain for every other writer.

import std/[os, parseopt, strutils, posix, json]
import blocktracer/publish/objectstore
import blocktracer/publish/chain_host
import blocktracer/publish/publisher
import blocktracer/verify/publish_scan

# ── SIGTERM: release held leases, from a signal handler ─────────────────────
#
# A handler may only call async-signal-safe functions. So every lease the
# publisher takes is turned, AT ACQUISITION, into a ready-made action: a path to
# `unlink` (local store) or an argv to `fork`+`execvp` (the `aws` delete). The
# handler only walks that table. The release is unconditional on ownership by
# then, which is sound: these are exactly the leases this process created.
const maxHeld = 8
var heldKeys: array[maxHeld, string]
var heldArgv: array[maxHeld, cstringArray]
var heldPath: array[maxHeld, cstring]
var heldUsed: array[maxHeld, bool]
var theStore: ObjectStore

proc onHeld(key: string) {.nimcall.} =
  for i in 0 ..< maxHeld:
    if not heldUsed[i]:
      heldKeys[i] = key
      if theStore of S3ObjectStore:
        heldArgv[i] = allocCStringArray(S3ObjectStore(theStore).deleteArgv(key))
      elif theStore of LocalObjectStore:
        heldPath[i] = cast[cstring](allocShared0(LocalObjectStore(theStore).localPath(key).len + 1))
        copyMem(heldPath[i], LocalObjectStore(theStore).localPath(key).cstring,
                LocalObjectStore(theStore).localPath(key).len)
      heldUsed[i] = true
      return

proc onDropped(key: string) {.nimcall.} =
  for i in 0 ..< maxHeld:
    if heldUsed[i] and heldKeys[i] == key:
      heldUsed[i] = false
      if heldArgv[i] != nil: deallocCStringArray(heldArgv[i]); heldArgv[i] = nil
      if heldPath[i] != nil: deallocShared(heldPath[i]); heldPath[i] = nil
      return

proc onTerm(sig: cint) {.noconv.} =
  for i in 0 ..< maxHeld:
    if not heldUsed[i]: continue
    if heldPath[i] != nil:
      discard posix.unlink(heldPath[i])
    elif heldArgv[i] != nil:
      let pid = posix.fork()
      if pid == 0:
        discard posix.execvp(heldArgv[i][0], heldArgv[i])
        posix.exitnow(127)
      elif pid > 0:
        var st: cint
        discard posix.waitpid(pid, st, 0)
  posix.exitnow(128 + sig)

proc usage() =
  stderr.writeLine """usage:
  blocktracer-publish --tree DIR --backend local --dest DIR [--chain C] [--writer ID]
  blocktracer-publish --tree DIR --backend s3 --bucket NAME [--endpoint URL] [--prefix P]
                      [--parallelism N] [--transfer-concurrency N] [--quiet]

  --parallelism N            aws processes run at once for listings and read-backs (16)
  --transfer-concurrency N   requests one bulk upload keeps in flight (64)
  --quiet                    no per-phase progress on stderr
  --merge-registry           merge this chain's registry row and its hash-index layers into
                             the stored ones, each by compare-and-set
  --drops FILE               the reviewed drops allow-list the deploy-time drop check
                             reads (default: the committed tools/chain/source-display-drops.json)
  --accept-receipt FILE      the receipt blocktracer-validate --receipt wrote for this tree
  --container-scan-verdict FILE
                             a container scan verdict for the generation(s) this publish
                             switches to (tools/chain/check-served-trees.mjs --verdict-out),
                             checked IN ADDITION to the scan this publisher always runs
                             itself over every container it serves (SEC-962): a chain is
                             switched only when both pass
  The container scan reads only the committed private-path patterns and upstream
  allow-list, compiled in and pinned by digest; --private-path-patterns and
  --private-path-allowlist were removed and are refused (exit 2).
  --withdraw-unadmitted-unjudged
                             withdraw a served pointer of a class the tree does not judge
                             whose bundle the current list no longer admits. Off by
                             default: such a pointer is left in place and the deploy-time
                             check fails the publish on it"""

proc removedScanInput(flag: string): string =
  ## Why a removed scan-input option is refused (SEC-962).
  "error: --" & flag & " was removed: the container scan reads only the committed " &
    "tools/chain/private-path-patterns.json and private-path-allowlist.json, compiled " &
    "into this build and pinned by digest; nothing on the command line replaces them"

proc main() =
  var
    tree = ""
    backend = "local"
    dest = ""
    bucket = ""
    endpoint = ""
    prefix = ""
    parallelism = 16
    transferConcurrency = 64
    opts = defaultOptions()
    forgetPart = ""
    forgetReason = ""
  opts.progress = true
  # Accept both `--flag value` (space) and `--flag:value` / `--flag=value` (colon).
  var pending = ""
  var reportPath = ""
  proc assign(k, v: string) =
    case k
    of "tree", "t": tree = v
    of "backend", "b": backend = v
    of "dest", "d": dest = v
    of "bucket": bucket = v
    of "endpoint": endpoint = v
    of "prefix": prefix = v
    of "parallelism": parallelism = parseInt(v)
    of "transfer-concurrency": transferConcurrency = parseInt(v)
    of "chain", "c": opts.chain = v
    of "writer", "w": opts.writer = v
    of "declared-globals":
      for ln in readFile(v).splitLines():
        if ln.strip().len > 0: opts.declaredGlobals.add ln.strip()
    of "base-generation": opts.baseGeneration = v
    of "forget-sitemap-part": forgetPart = v
    of "reason": forgetReason = v
    of "drops": opts.dropsAllowList = v
    of "container-scan-verdict": opts.containerScanVerdict = v
    of "report": reportPath = v
    of "overwrite-pages":
      for ln in readFile(v).splitLines():
        if ln.strip().len > 0: opts.overwritePages.add ln.strip()
    of "accept-receipt":
      # Requires a file in the validation-receipt format; the receipt's root digest
      # must match the root published.
      var r: JsonNode
      try: r = parseJson(readFile(v))
      except CatchableError as e:
        stderr.writeLine "error: --accept-receipt " & v & ": " & e.msg; quit 2
      if r.kind != JObject or r{"format"}.getStr != "blocktracer/validation-receipt/v1":
        stderr.writeLine "error: --accept-receipt " & v & " is not a validation receipt"
        quit 2
      opts.acceptReceipt = r
    else: discard
  const valueFlags = ["tree", "t", "backend", "b", "dest", "d", "bucket",
                      "endpoint", "prefix", "chain", "c", "writer", "w",
                      "declared-globals", "base-generation", "overwrite-pages",
                      "parallelism", "transfer-concurrency", "forget-sitemap-part", "reason",
                      "drops", "container-scan-verdict", "report", "accept-receipt"]
  var recoverOwn = false
  var breakStale = false
  var p = initOptParser()
  for kind, key, val in p.getopt():
    case kind
    of cmdLongOption, cmdShortOption:
      case key
      of "no-lease": opts.takeLease = false
      of "halt-before-pointer": opts.haltBeforePointer = true
      of "refresh": opts.refreshContent = true
      of "merge-registry": opts.mergeRegistry = true
      of "allow-new-chain": opts.allowNewChain = true
      of "pointer-cas": opts.pointerCas = true
      of "withdraw-unadmitted-unjudged": opts.withdrawUnadmittedUnjudged = true
      of "recover-own-lease": recoverOwn = true
      of "break-stale-leases": breakStale = true
      of "private-path-patterns", "private-path-allowlist":
        # REMOVED, AND REFUSED BY NAME rather than ignored as an unknown flag would be:
        # a caller passing one expects it to take effect, and it never does.
        stderr.writeLine removedScanInput(key)
        quit 2
      of "quiet": opts.progress = false
      of "help", "h": usage(); return
      else:
        if key in valueFlags:
          if val.len > 0: assign(key, val)      # colon/equals form
          else: pending = key                   # space form: value is next token
        # unknown flag: ignore
    of cmdArgument:
      if pending.len > 0: assign(pending, key); pending = ""
    else: discard

  if forgetPart.len == 0 and (tree.len == 0 or not dirExists(tree)):
    stderr.writeLine "error: --tree must be an existing directory"
    usage(); quit 2

  # CHAIN DATA IS PUBLISHED BY LINUX BUILDS ONLY (SEC-962): elsewhere the scan's and the
  # re-derivation's inputs do not exist, so this refuses rather than publish without them.
  when not chainDataHost:
    if forgetPart.len == 0 and treeCarriesChainData(tree):
      stderr.writeLine chainDataRefusal("blocktracer-publish")
      quit ExitChainDataUnsupported

  var store: ObjectStore
  case backend
  of "local":
    if dest.len == 0:
      stderr.writeLine "error: local backend needs --dest DIR"; quit 2
    store = newLocalObjectStore(dest)
  of "s3", "r2":
    if bucket.len == 0:
      stderr.writeLine "error: s3 backend needs --bucket NAME"; quit 2
    store = newS3ObjectStore(bucket, prefix = prefix, endpoint = endpoint,
                             parallelism = parallelism,
                             transferConcurrency = transferConcurrency)
  else:
    stderr.writeLine "error: unknown --backend '" & backend & "'"; quit 2

  if forgetPart.len > 0:
    # S8: the operator's recorded "forget part X" step: a tombstone, no tree, no delete.
    try:
      forgetSitemapPart(store, forgetPart, forgetReason, opts.writer)
    except PublishError as e:
      stderr.writeLine "error: ", e.msg; quit 65
    quit 0

  # THE CONTAINER SCAN, IN THIS PROCESS, BEFORE EVERY SWITCH (SEC-962). Unconditional:
  # no flag turns it off, and a verdict only adds a check.
  opts.containerScanner = publishContainerScanner(publishScanInputs())

  theStore = store
  leaseHeld = onHeld
  leaseDropped = onDropped
  signal(SIGTERM, onTerm)

  # OWN-LEASE RECOVERY RUNS ONLY AFTER THE SCAN HAS PASSED (SEC-962). Deleting a lease
  # is a write, and nothing is written before the run's container scan passes, so the
  # recovery is handed to the publisher, which runs it after `assertRunScanned` and
  # before its first write. A run the scan refuses leaves its own dead lease in place.
  proc recoverOwnLeases() =
    let chains = if opts.chain.len > 0: @[opts.chain] else: @[]
    for name in chains & @[registryLeaseName]:
      let (recovered, reason) = tryRecoverOwnLease(store, name, opts.writer)
      if recovered:
        echo "recovered own dead lease ", leaseKey(name)
      elif reason == lvBootUnknown:
        stderr.writeLine "lease ", leaseKey(name), " not recovered: ", $reason,
          " (its pid is alive, but its boot cannot be confirmed: the boot id is",
          " unreadable here, or empty in the lease or in --writer; it is treated",
          " as live)"
  proc breakLeases() =
    for (key, holder) in breakStaleLeases(store):
      echo "broke stale lease ", key, " (was held by: ",
        (if holder.len > 0: holder else: "<unreadable>"), ")"
  proc afterScan() =
    if breakStale: breakLeases()
    if recoverOwn: recoverOwnLeases()
  if recoverOwn or breakStale:
    opts.afterScan = afterScan

  var incidents = 0
  # A report left by an earlier run must not be read as this one's: it goes before anything
  # is published, and only a run that succeeds writes a new one.
  if reportPath.len > 0 and fileExists(reportPath): removeFile(reportPath)
  try:
    let results = publishTree(store, tree, opts)
    for r in results:
      echo "chain ", r.chain, ":"
      let from0 = if r.resumedFrom.present: r.resumedFrom.generation else: "(none)"
      echo "  resumed-from generation : ", from0
      echo "  published generation    : ",
        (if r.publishedGeneration.len > 0: r.publishedGeneration else: "(unchanged)")
      echo "  content uploaded        : ", r.contentUploaded.len
      echo "  confirmed               : ", r.confirmed
      echo "  content skipped         : ", r.contentSkipped.len
      echo "  content refreshed       : ", r.contentRefreshed.len
      echo "  pointers written        : ", r.pointersWritten.len
      echo "  pointer flipped         : ", r.pointerFlipped
      if r.registryMerged:
        echo "  registry merged         : ", (if r.registryWritten: "written" else: "unchanged")
      if r.hashIndexMerged:
        echo "  hash index merged       : ", (if r.hashIndexWritten: "written" else: "unchanged")
      if r.hashIndexNotWritten.len > 0:
        echo "  HASH INDEX NOT WRITTEN  : ", r.hashIndexNotWritten
      echo "  listed prefixes         : ", r.listedPrefixes.len
      if r.pagesRewritten.len + r.pagesGuarded.len > 0:
        echo "  pages rewritten         : ", r.pagesRewritten.len
        echo "  pages guarded (newer)   : ", r.pagesGuarded.len
      if r.haltedBeforePointer:
        echo "  HALTED before pointer flip (content is in place, not yet visible)"
      if r.traceRecordsSuperseded.len > 0:
        echo "  records, facts replaced : ", r.traceRecordsSuperseded.len,
          " (every key in the --report file, for an edge purge)"
        for k in r.traceRecordsSuperseded[0 ..< min(5, r.traceRecordsSuperseded.len)]: echo "    > ", k
      if r.traceRecordsKept.len > 0:
        echo "  TRACE RECORDS KEPT      : ", r.traceRecordsKept.len,
          " stored with other bytes, not superseded without --pointer-cas"
        for k in r.traceRecordsKept[0 ..< min(5, r.traceRecordsKept.len)]: echo "    ~ ", k
      if r.traceRecordsUncompared > 0:
        echo "  trace records uncompared: ", r.traceRecordsUncompared,
          " kept as stored (no MD5 ETag to compare with)"
      if r.sideFilesAlreadyServed.len > 0:
        echo "  ALREADY SERVED, REFUSED : ", r.sideFilesAlreadyServed.len,
          " finding(s) on objects served before this run, which it did not write"
        for k in r.sideFilesAlreadyServed: echo "    ! ", k
      if r.determinismIncidents.len > 0:
        incidents += r.determinismIncidents.len
        echo "  DETERMINISM INCIDENTS   : ", r.determinismIncidents.len
        for k in r.determinismIncidents: echo "    ! ", k
    if reportPath.len > 0:
      # Written whole or not at all (a temporary file moved into place): a reader of the
      # report never sees half of one. After the summary above, so a report that cannot be
      # written loses nothing: the run has published, and every key the report would have
      # listed for the edge purge is printed instead.
      try:
        let tmp = reportPath & ".partial"
        writeFile(tmp, pretty(publishReport(results)) & "\n")
        moveFile(tmp, reportPath)
      except IOError, OSError:
        stderr.writeLine "published; report not written to " & reportPath & ": " &
          getCurrentExceptionMsg()
        for r in results:
          for k in r.traceRecordsSuperseded: echo "  superseded (purge): ", k
        quit 1
  except PublishRaceError as e:
    # EXIT 4 MEANS "RE-RUN": the chain was switched, and a concurrent publish then
    # changed a source pointer this one wrote (Static-Site-Architecture.md §2.1a), or the
    # hash index's descriptor could not be written.
    # `tools/chain/ingest-range.mjs` marks the range `publishRaced` on this status,
    # and the next `follow-to-tip.mjs` tick runs that range again before any new
    # one, which re-publishes this generation's pointers.
    stderr.writeLine "publish raced, re-run required: " & e.msg
    quit ExitPublishRaced
  except PublishRetryError as e:
    # EXIT 5: nothing was switched and nothing is wrong with the tree; offer it again.
    stderr.writeLine "publish refused, the same tree may be offered again: " & e.msg
    quit ExitPublishRetry
  except ObjectListError as e:
    # A listing outside the publisher's own gates, all before the switch.
    stderr.writeLine "publish failed: " & e.msg
    quit 1
  except PublishError as e:
    stderr.writeLine "publish failed: " & e.msg
    quit 1

  if incidents > 0:
    stderr.writeLine "publish completed WITH " & $incidents &
      " determinism incident(s) — see above; those objects were NOT overwritten"
    quit 3

main()
