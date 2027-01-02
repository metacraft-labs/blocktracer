## M8 — publisher conformance suite (local backend, no credentials).
##
## Proves the incremental publishing contract from
## the publishing and caching specification:
##
##   * §2.1/§2.2 incremental delta + ordering — generation 1 publishes fully and is
##     crawlable; generation 2 (a new block) uploads ONLY the delta and flips the
##     pointer; generation-1 immutable content is skipped, not rewritten.
##   * §2.3 idempotency — a second publish of the same generation uploads zero
##     content objects.
##   * Pipeline-Architecture §3.2a resumability — a run killed before the pointer
##     flip, and a run killed mid-content, both resume from published output with no
##     gap and no double-upload; sync state is reconstructed, never held.
##   * §2.3 single-writer lease — a second concurrent publisher is refused.
##   * §2.1 determinism incident — an input-addressed key present with different
##     bytes is reported and never silently overwritten.
##
##   * SEC-962 the container-scan gate — a chain is switched only behind a passing
##     container-scan verdict bound to the generation it switches to, to the bytes of
##     every container it serves and to the patterns and allow-list it holds.
##
## Each block also carries a MUTATION-BITE check: a deliberate perturbation that
## makes the very assertion above fail, proving the assertion is not vacuous.
##
## THE ONE STAND-IN: `publishTree` and `publishChain` below hand the publisher a
## container-scan verdict written by `rehearse/scan_attestation` (PASS for the tree
## as it is, no scan run). Its stores are scratch directories, and every suite except
## the three about the container scan is about the publisher's delta, ordering, lease
## and pointer mechanics, not what a container carries. Two of the three call
## `publisher.publishTree` themselves, with the verdict each arm builds or a scanner that
## only records what it is asked; the last suite
## of the file gives it the real scanner over a real container, for which this file is
## compiled with the pinned trace-format library (`$CT_TRACE_FORMAT_NIM_SRC`, root
## `config.nims`). `tools/chain/check-served-trees-selftest.mjs` drives the scan's
## other rules through the built publisher.

import std/[unittest, os, strutils, sha1, sequtils, sets, json, algorithm, options, posix, tables]
import ../src/blocktracer/validator
import ../src/blocktracer/demo/generator
import ../src/blocktracer/publish/objectstore
import ../src/blocktracer/publish/publisher except publishTree, publishChain
from ../src/blocktracer/publish/publisher import nil
import ../src/blocktracer/rehearse/scan_attestation
import ../src/blocktracer/verify/checker_version

proc publishTree(store: ObjectStore, treeDir: string,
                 opts = defaultOptions()): seq[PublishResult] =
  ## `publisher.publishTree` behind the stand-in verdict (see the header).
  var o = opts
  if o.containerScanVerdict.len == 0: o.containerScanVerdict = unscannedVerdictFor(treeDir)
  publisher.publishTree(store, treeDir, o)

proc publishChain(store: ObjectStore, treeDir, chain: string,
                  opts: PublishOptions): PublishResult =
  ## `publisher.publishChain` behind the stand-in verdict (see the header).
  var o = opts
  if o.containerScanVerdict.len == 0: o.containerScanVerdict = unscannedVerdictFor(treeDir)
  publisher.publishChain(store, treeDir, chain, o)
import ./runtmp
import ../src/blocktracer/publish/accept_bootstrap
import ../src/blocktracer/contract/accepted
from ../src/blocktracer/contract/sha256 import sha256Hex
from ../src/blocktracer/chain/ingest import IngestConfig, ingestSnapshot
from ../src/blocktracer/chain/rederive import nodeDebugDigester
from ../src/blocktracer/verify/publish_scan import publishContainerScanner, publishScanInputs

# The synthetic demo tree's slug. It is no longer `aztec`: that slug is the Aztec
# MAINNET's, served at blocktracer.org/aztec, and the fixture moved off it.
const DemoChain = "demo"

# The REAL `noir_space_ship` trace: a CTFS container recorded by `nargo trace`
# (see fixtures/trace/noir_space_ship/README.md), plus the Noir sources the
# generator publishes as content-addressed source bundles.
const fixtureDir = currentSourcePath().parentDir.parentDir / "fixtures" / "trace" / "noir_space_ship"
const fixture = fixtureDir / "zk_shields.ct"
const sourcesDir = fixtureDir / "sources"

proc synthHash(seed, kind: string, n: int): string =
  "0x" & toLowerAscii($secureHash(seed & "|" & kind & "|" & $n))[0 .. 39]

proc tmp(name: string): string =
  result = testRunDir("blocktracer-publish-test-") / name
  removeDir result
  createDir result

proc genGen1(dir, seed: string) =
  discard generate(DemoConfig(outDir: dir, seed: seed, traceFixturePath: fixture, traceSourcesDir: sourcesDir))

proc genGen2(dir, seed: string) =
  ## Generation 2 = generation 1 + block 103 (one new public tx with a ready trace).
  discard generate(DemoConfig(outDir: dir, seed: seed, traceFixturePath: fixture, traceSourcesDir: sourcesDir,
    generation: "2", extraBlocks: @[103]))

proc findTraceCt(storeDir: string): string =
  for p in walkDirRec(storeDir / "t"):
    if p.endsWith("trace.ct"): return p
  ""

const seed = "publish-seed"

proc accepting(tree: string, base = defaultOptions()): PublishOptions =
  ## `base` with the validator's receipt for `tree`: the path on which the publisher
  ## appends the tree's generation to the accepted-generations record before its flip
  ## (Rendering-And-Delivery §4.2b).
  result = base
  let r = validateTreeRunWithReceipt(tree)
  doAssert r.receipt != nil, "the validator issued no receipt for " & tree & ": " &
    $r.findings.len & " finding(s)"
  result.acceptReceipt = r.receipt

# ---------------------------------------------------------------------------

suite "M8 — generation 1 publishes fully and is crawlable":
  let tree1 = tmp("g1-tree")
  let dest = tmp("g1-store")
  genGen1(tree1, seed)
  let store = newLocalObjectStore(dest)
  let res = publishTree(store, tree1, defaultOptions())

  test "one chain, resumed from nothing, pointer flipped to generation 1":
    check res.len == 1
    check res[0].chain == DemoChain
    check res[0].resumedFrom.present == false
    check res[0].publishedGeneration == "1"
    check res[0].pointerFlipped

  test "everything was uploaded; nothing pre-existed to skip":
    check res[0].contentUploaded.len > 0
    check res[0].contentSkipped.len == 0
    check res[0].determinismIncidents.len == 0

  test "the published store validates against the contract (walkable, no dangles)":
    let errs = validateTree(dest)
    if errs.len > 0:
      for e in errs: echo "  ERR ", e
    check errs.len == 0

  test "MUTATION BITE: dropping a published block detail makes the store dangle":
    # If the publisher had failed to upload content, the walk would dangle here.
    let d2 = tmp("g1-bite-store")
    let s2 = newLocalObjectStore(d2)
    discard publishTree(s2, tree1, defaultOptions())
    var someBlock = ""
    for p in walkDirRec(d2 / "d" / DemoChain / "block"):
      if p.endsWith(".json"): someBlock = p; break
    removeFile(someBlock)
    check validateTree(d2).len > 0

suite "M8 — idempotency: re-publishing a generation uploads zero content":
  let tree1 = tmp("idem-tree")
  let dest = tmp("idem-store")
  genGen1(tree1, seed)
  let store = newLocalObjectStore(dest)
  let first = publishTree(store, tree1, defaultOptions())[0]

  test "the second identical publish uploads zero content objects (§2.3)":
    let second = publishTree(store, tree1, defaultOptions())[0]
    check second.contentUploaded.len == 0
    check second.contentSkipped.len == first.contentUploaded.len
    check second.determinismIncidents.len == 0
    # The pointer is still rewritten unconditionally (idempotent rewrite).
    check ("d/" & DemoChain & "/current.json") in second.pointersWritten
    check second.pointerFlipped

  test "MUTATION BITE: a single missing object makes the idempotent re-run upload it":
    # Delete one already-published content object; the 'zero content' invariant must
    # now be violated by exactly one — proving the assertion above is not vacuous.
    let d2 = tmp("idem-bite-store")
    let s2 = newLocalObjectStore(d2)
    discard publishTree(s2, tree1, defaultOptions())
    var oneTx = ""
    for p in walkDirRec(d2 / "d" / DemoChain / "tx"):
      if p.endsWith(".json"): oneTx = p; break
    removeFile(oneTx)
    let redo = publishTree(s2, tree1, defaultOptions())[0]
    check redo.contentUploaded.len == 1

suite "M8 — incremental delta: generation 2 uploads only the new block":
  let tree1 = tmp("delta-tree1")
  let tree2 = tmp("delta-tree2")
  let dest = tmp("delta-store")
  genGen1(tree1, seed)
  genGen2(tree2, seed)
  let store = newLocalObjectStore(dest)
  let g1 = publishTree(store, tree1, accepting(tree1))[0]
  let g2 = publishTree(store, tree2, accepting(tree2))[0]

  test "generation 2 resumes from generation 1 and flips the pointer forward":
    check g2.resumedFrom.present
    check g2.resumedFrom.generation == "1"
    check g2.publishedGeneration == "2"
    check g2.pointerFlipped

  test "only the delta is uploaded; generation-1 content is skipped, not rewritten":
    check g2.contentUploaded.len > 0
    check g2.contentUploaded.len < g1.contentUploaded.len   # a genuine delta
    check g2.contentSkipped.len > 0                         # gen-1 objects skipped
    # The new sealed generation root IS in the delta; no generation-1 map is.
    check ("d/" & DemoChain & "/g/2/root.json") in g2.contentUploaded
    check not g2.contentUploaded.anyIt(it.startsWith(("d/" & DemoChain & "/g/1/")))

  test "the delta contains exactly the new block's data and its one new trace":
    let b103 = synthHash(seed, "block", 103)
    check (("d/" & DemoChain & "/block/") & b103 & ".json") in g2.contentUploaded
    # one new ready trace ⇒ its container + manifest (2 input-addressed objects)
    check g2.contentUploaded.filterIt(it.startsWith("t/")).len == 2

  test "the store validates at generation 2, generation 1 content still present":
    let errs = validateTree(dest)
    if errs.len > 0:
      for e in errs: echo "  ERR ", e
    check errs.len == 0
    check fileExists(dest / "d" / DemoChain / "g" / "1" / "root.json")  # not deleted
    check fileExists(dest / "d" / DemoChain / "g" / "2" / "root.json")

  test "re-publishing generation 2 uploads zero content (idempotent delta)":
    let again = publishTree(store, tree2, defaultOptions())[0]
    check again.contentUploaded.len == 0
    check again.pointerFlipped

  test "MUTATION BITE: publishing gen 2 into an EMPTY store uploads far more":
    # The small delta above is meaningful only because gen 1 was already present.
    # Against a fresh store, gen 2 must upload a full tree, not a delta.
    let d2 = tmp("delta-bite-store")
    let s2 = newLocalObjectStore(d2)
    let full = publishTree(s2, tree2, defaultOptions())[0]
    # A fresh store uploads the whole tree — at least double the incremental delta.
    check full.contentUploaded.len >= g2.contentUploaded.len * 2

suite "M8 — resumability: killed before the pointer flip":
  let tree1 = tmp("resume-tree1")
  let tree2 = tmp("resume-tree2")
  let dest = tmp("resume-store")
  genGen1(tree1, seed)
  genGen2(tree2, seed)
  let store = newLocalObjectStore(dest)
  discard publishTree(store, tree1, accepting(tree1))

  test "a run halted before the flip leaves content in place but not yet visible":
    var opts = accepting(tree2)
    opts.haltBeforePointer = true
    let halted = publishTree(store, tree2, opts)[0]
    check halted.haltedBeforePointer
    check halted.pointerFlipped == false
    check halted.contentUploaded.len > 0
    # Reconstructed from published output: the pointer still names generation 1.
    check readSyncState(store, DemoChain).generation == "1"
    # Extra unreferenced content is harmless — the store is still crawlable at gen 1.
    check validateTree(dest).len == 0

  test "the restarted run reconstructs state and completes with zero content re-upload":
    # A brand-new publisher process (no in-memory state) resumes purely from the store.
    let resumed = publishTree(store, tree2, accepting(tree2))[0]
    check resumed.resumedFrom.generation == "1"   # read from the store, not memory
    check resumed.contentUploaded.len == 0         # no double-upload
    check resumed.pointerFlipped
    check resumed.publishedGeneration == "2"
    check validateTree(dest).len == 0

  test "MUTATION BITE: without the halted run's uploads, the resume DOES upload content":
    # Proves the 'zero on resume' assertion depends on the halted run's content being
    # real. Drop one object the halted run wrote; the resume must now re-upload it.
    let d2 = tmp("resume-bite-store")
    let s2 = newLocalObjectStore(d2)
    discard publishTree(s2, tree1, defaultOptions())
    var opts = defaultOptions()
    opts.haltBeforePointer = true
    discard publishTree(s2, tree2, opts)
    removeFile(d2 / "d" / DemoChain / "g" / "2" / "root.json")
    let resumed = publishTree(s2, tree2, defaultOptions())[0]
    check resumed.contentUploaded.len == 1

suite "M8 — resumability: killed mid-content, no gap or double-count":
  let tree1 = tmp("mid-tree1")
  let tree2 = tmp("mid-tree2")
  let dest = tmp("mid-store")
  genGen1(tree1, seed)
  genGen2(tree2, seed)
  let store = newLocalObjectStore(dest)
  discard publishTree(store, tree1, accepting(tree1))

  test "a mid-content crash uploads a bounded prefix and does not flip the pointer":
    var opts = defaultOptions()
    opts.maxContentUploads = 3
    let crash = publishTree(store, tree2, opts)[0]
    check crash.contentUploaded.len == 3
    check crash.haltedBeforePointer
    check crash.pointerFlipped == false
    check readSyncState(store, DemoChain).generation == "1"

  test "the restart uploads exactly the remainder — union is complete and disjoint":
    # Compute the full delta from a clean run against a separate gen-1 store.
    let refDest = tmp("mid-ref-store")
    let refStore = newLocalObjectStore(refDest)
    discard publishTree(refStore, tree1, defaultOptions())
    let full = publishTree(refStore, tree2, defaultOptions())[0]

    # The mid-crash store already holds 3 of them; the restart uploads the rest.
    var opts = accepting(tree2)
    opts.maxContentUploads = 3
    let d2 = tmp("mid-store-2")
    let s2 = newLocalObjectStore(d2)
    discard publishTree(s2, tree1, accepting(tree1))
    let crash = publishTree(s2, tree2, opts)[0]
    let rest = publishTree(s2, tree2, accepting(tree2))[0]

    let union = toHashSet(crash.contentUploaded & rest.contentUploaded)
    check crash.contentUploaded.len == 3
    check rest.pointerFlipped
    # No object uploaded twice, and the union equals the full delta — no gap.
    check (toHashSet(crash.contentUploaded) * toHashSet(rest.contentUploaded)).len == 0
    check union == toHashSet(full.contentUploaded)
    check validateTree(d2).len == 0

suite "M8 — single-writer lease per chain":
  let tree1 = tmp("lease-tree")
  let dest = tmp("lease-store")
  genGen1(tree1, seed)
  let store = newLocalObjectStore(dest)

  test "a second publisher is refused while the lease is held":
    check acquireLease(store, DemoChain, "writer-1")
    var opts = defaultOptions()
    opts.writer = "writer-2"
    expect PublishError:
      discard publishTree(store, tree1, opts)

  test "after release, the lease can be re-acquired and publishing proceeds":
    releaseLease(store, DemoChain, "writer-1")
    check acquireLease(store, DemoChain, "writer-2")
    releaseLease(store, DemoChain, "writer-2")
    let res = publishTree(store, tree1, defaultOptions())[0]
    check res.pointerFlipped

  test "MUTATION BITE: a non-atomic 'lease' would let both writers in":
    # putIfAbsent is a real atomic create: the second acquire must fail. A plain
    # exists-then-put would return true here — this asserts it does not.
    let d2 = tmp("lease-bite-store")
    let s2 = newLocalObjectStore(d2)
    check acquireLease(s2, DemoChain, "w1")
    check acquireLease(s2, DemoChain, "w2") == false

suite "M8 — determinism incident on input-addressed objects":
  let tree1 = tmp("det-tree")
  let dest = tmp("det-store")
  genGen1(tree1, seed)
  let store = newLocalObjectStore(dest)
  discard publishTree(store, tree1, defaultOptions())

  test "a stored trace container with different bytes refuses the run, and is never overwritten":
    # SEC-962: the stored copy is what the origin would serve, and the scan judged the
    # tree's, so the run is refused before it writes anything (the incident is still
    # never overwritten).
    let ct = findTraceCt(dest)
    check ct.len > 0
    writeFile(ct, "TAMPERED-BYTES-not-the-real-container")   # nondeterministic producer
    var before: seq[(string, string)]
    for p in walkDirRec(dest, relative = true): before.add (p, readFile(dest / p))
    var said = ""
    try: discard publishTree(store, tree1, defaultOptions())
    except PublishError as e: said = e.msg
    check "the origin already holds different bytes at this key" in said
    check "/trace.ct" in said
    var after: seq[(string, string)]
    for p in walkDirRec(dest, relative = true): after.add (p, readFile(dest / p))
    let unchanged = after == before
    check unchanged
    check readFile(ct) == "TAMPERED-BYTES-not-the-real-container"

  test "MUTATION BITE: identical bytes are NOT an incident (skip, not alarm)":
    # Re-publish over a clean store: the same container bytes must skip silently.
    let d2 = tmp("det-bite-store")
    let s2 = newLocalObjectStore(d2)
    discard publishTree(s2, tree1, defaultOptions())
    let res = publishTree(s2, tree1, defaultOptions())[0]
    check res.determinismIncidents.len == 0

suite "M8 — refresh: a corrected content object supersedes the published one":
  ## THE PROPERTY AN INCREMENTAL-COVERAGE PIPELINE IS BUILT ON, and the one the
  ## suite above does not reach. Every other case here asks whether a re-run
  ## uploads NOTHING; this one asks what happens when it should upload something
  ## because the producer changed its mind about bytes it already published.
  ##
  ## `d/{chain}/block/{hash}.json` is keyed by the block's hash and filled with
  ## this producer's rendering of that block. Fix a field and the key does not
  ## move, so key-existence — which is the whole of the default strategy — skips
  ## it forever. That is not a slow refresh, it is no refresh: the store keeps
  ## the wrong object for the life of the chain.
  let tree1 = tmp("refresh-tree")
  let dest = tmp("refresh-store")
  genGen1(tree1, seed)
  let store = newLocalObjectStore(dest)
  discard publishTree(store, tree1, defaultOptions())

  # A TX object: block objects are now superseded on every publish when their bytes change
  # (`supersedableKey`, suite "a BLOCK object is superseded…"), so the skip-if-present default
  # and what `--refresh` adds are shown on another content class, which still has them.
  proc aContentKey(): string =
    for p in walkDirRec(tree1 / "d" / DemoChain / "tx"):
      if p.endsWith(".json"): return p.relativePath(tree1).replace('\\', '/')
    ""

  let key = aContentKey()
  let corrected = "{\"corrected\": true}"

  test "the default cycle SKIPS a changed content object — the defect, stated":
    check key.len > 0
    let before = store.get(key)
    check before.ok
    writeFile(tree1 / key, corrected)          # a producer fix, same key
    let res = publishTree(store, tree1, defaultOptions())[0]
    check key in res.contentSkipped
    check res.contentRefreshed.len == 0
    # And the consumer still reads the OLD bytes. This is the assertion the
    # whole option exists for.
    let after = store.get(key)
    check after.ok
    check after.data == before.data
    check after.data != corrected

  test "with --refresh the same run supersedes it, and a consumer sees the new bytes":
    var opts = defaultOptions()
    opts.refreshContent = true
    let res = publishTree(store, tree1, opts)[0]
    check key in res.contentRefreshed
    check key notin res.contentSkipped
    let after = store.get(key)
    check after.ok
    check after.data == corrected

  test "a refresh over an UNCHANGED tree still uploads and refreshes nothing":
    # The cost of the option must be a GET per object, not a PUT per object:
    # a refresh that rewrote everything would make idempotence conditional on
    # which flag was passed.
    var opts = defaultOptions()
    opts.refreshContent = true
    let res = publishTree(store, tree1, opts)[0]
    check res.contentRefreshed.len == 0
    check res.contentUploaded.len == 0
    check res.contentSkipped.len > 0

  test "MUTATION BITE: --refresh does NOT overwrite a divergent trace container":
    # §2.8a is untouched by this: an input-addressed container whose bytes moved
    # under a fixed input is a non-deterministic recorder, and the refresh path
    # must not become a way to launder one into the store.
    let ct = findTraceCt(dest)
    check ct.len > 0
    let published = readFile(ct)
    for p in walkDirRec(tree1 / "t"):
      if p.endsWith("trace.ct"): writeFile(p, "TAMPERED-BY-A-NONDETERMINISTIC-RECORDER")
    var opts = defaultOptions()
    opts.refreshContent = true
    var said = ""
    try: discard publishTree(store, tree1, opts)
    except PublishError as e: said = e.msg
    # The run is refused before any write (SEC-962): the stored container is kept.
    check "the origin already holds different bytes at this key" in said
    check readFile(ct) == published

# ───────────────────────────────────────────────────────────────────────────
# THE ONE COMPARE-AND-SET IN THE SYSTEM, AND THE ONLY PART OF IT THAT IS PURE.
#
# `S3ObjectStore.putIfAbsent` is the whole of the single-writer lease across
# machines, and it is unreachable from this suite by design: the suite is
# credential-free and drives `LocalObjectStore`, whose `putIfAbsent` is a real
# `O_EXCL`. That is exactly how the `--body /dev/stdin` defect lived — the only
# conditional-create in the system had never run, and it returned false on every
# call, on every store, in every state, which `publisher.nim` reported as
# "locked by another publisher (lease held)" over an EMPTY bucket.
#
# The fix for that split a 412 from every other failure, and then the
# discriminator reintroduced the same misdiagnosis class one line down: it was
# `"PreconditionFailed" in outp or "412" in outp`, over a string that is MERGED
# stdout+stderr (`run` sets `poStdErrToStdOut`) and therefore carries the AWS
# CLI's whole diagnostic, including the hex `RequestId` / `HostId` pair S3 prints
# for every failure. `412` in an arbitrary hex identifier is an operational
# certainty rather than a curiosity, so a credential error, a missing bucket or a
# rejected argument list became "another writer won the CAS race" — and a lease
# reported as held is WAITED FOR, so the operator sees a hang instead of the
# error.
#
# NO MOCKS HERE, and none needed: the discriminator is a pure function of the
# CLI's output, so the real function is driven over real CLI output strings.
# Extracting it was the point — a rule only reachable through a network call is a
# rule with no test, which is how the substring got in.
suite "putIfAbsent tells a CAS loss from an error it must not swallow":
  # The real shapes. AWS CLI v2 prints the error code parenthesised; the
  # identifiers are what the substring test tripped over.
  const casLoss = """
An error occurred (PreconditionFailed) when calling the PutObject operation: At least one of the pre-conditions you specified did not hold
"""
  const casLossNumeric = "upload failed: HTTP 412 precondition failed\n"

  test "a real precondition failure IS a CAS loss":
    check isPreconditionFailure(casLoss)
    check isPreconditionFailure(casLossNumeric)

  test "a credential error whose RequestId happens to contain 412 is NOT":
    # This is the arm the old rule failed. The identifiers below are the shape
    # `aws s3api` prints on every failure; the `412` inside them is the accident.
    const badCreds = """
An error occurred (InvalidAccessKeyId) when calling the PutObject operation: The AWS Access Key Id you provided does not exist in our records
RequestId: 9F41236A412C0E11
HostId: b7a412ee9f3c1d
"""
    check not isPreconditionFailure(badCreds)

  test "…and neither is a missing bucket, or a rejected argument list":
    const noBucket = """
An error occurred (NoSuchBucket) when calling the PutObject operation: The specified bucket does not exist
RequestId: 00412AB9CD
"""
    const badArgs = """
Error parsing parameter '--body': Blob values must be a path to a file. Request id 412f00d
"""
    check not isPreconditionFailure(noBucket)
    check not isPreconditionFailure(badArgs)

  test "MUTATION BITE: the bare-substring rule this replaces calls all three a CAS loss":
    # The pairing that makes the arms above evidence rather than assertions: the
    # OLD rule, spelled out, over the same three inputs. If it did not misfire on
    # them the arms above would be testing nothing.
    proc oldRule(outp: string): bool =
      "PreconditionFailed" in outp or "412" in outp
    const badCreds = """
An error occurred (InvalidAccessKeyId) when calling the PutObject operation
RequestId: 9F41236A412C0E11
"""
    const noBucket = "An error occurred (NoSuchBucket)\nRequestId: 00412AB9CD\n"
    const badArgs = "Error parsing parameter '--body'. Request id 412f00d\n"
    check oldRule(badCreds) and oldRule(noBucket) and oldRule(badArgs)
    check not isPreconditionFailure(badCreds)
    check not isPreconditionFailure(noBucket)
    check not isPreconditionFailure(badArgs)
    # And it must still ACCEPT what it should: a gate that refused every 412
    # would trade a false lease for a false error, which is the other direction
    # of the same defect.
    check oldRule(casLoss) and isPreconditionFailure(casLoss)

  test "the word alone, in prose, is not the error CODE":
    # The parenthesised form is the CLI's own; a message that merely mentions
    # preconditions is not a precondition failure. This is why the match is
    # anchored rather than a word search.
    check not isPreconditionFailure(
      "the PreconditionFailed response is documented at https://example.invalid\n")

# ── DEL-1b: A STATIC TREE ADVERTISES ITS ENCODING, OR IT IS UNPARSEABLE ───────
#
# `LocalObjectStore` used to REFUSE any item carrying a `Content-Encoding`,
# because a directory has no per-object metadata and compressed bytes served as
# identity are bytes no consumer can parse and none can diagnose. The refusal
# named its own remedy — the Cloudflare Pages `_headers` file — and then
# `publish-r2.yml`'s DRY RUN, the only way to exercise the publisher without
# writing to production, hit it the moment the exporter started pre-compressing:
#
#   objectstore.nim(200) putMany
#   Error: LocalObjectStore cannot store a Content-Encoding …
#
# So the remedy is implemented here, and these arms hold it to the two properties
# the refusal was protecting: every compressed object gets a rule, and no rule is
# ever lost. The second is the one with teeth — `putMany` is called ONCE PER
# CONTENT-ENCODING GROUP AND ONCE PER CHAIN, so a `_headers` written rather than
# appended keeps only the final group's rules and silently drops the rest, which
# is the original defect wearing a fix's clothes.
#
# Arm 3 fails when the file is rewritten instead of appended to, arm 4 when it is written
# without a rule, and arm 5 is the joint one: an identity group can only erase a brotli
# group's rules if the write is BOTH unguarded and truncating, the shape a well-meaning
# "just rewrite it each time" refactor produces.
suite "DEL-1b — a local tree advertises Content-Encoding via `_headers`":
  proc seeded(dir: string, keys: openArray[string]): seq[BulkItem] =
    ## Items whose bytes exist on disk, as the publisher's always do.
    for k in keys:
      let src = dir / k.replace("/", "_")
      writeFile(src, "body-of-" & k)
      result.add BulkItem(key: k, srcPath: src, contentEncoding: "br")

  test "a compressed object gets a Pages rule, and the bytes still land":
    let d = getTempDir() / "bt-headers-1-" & $getCurrentProcessId()
    removeDir(d); createDir(d)
    defer: removeDir(d)
    let store = newLocalObjectStore(d / "out")
    store.putMany(seeded(d, ["t/36/5b/365bij6u5xylb6xcqk64zys766/trace.ct"]))

    let text = readFile(d / "out" / "_headers")
    # The format is Cloudflare Pages' and is not a choice: a path at column zero,
    # then INDENTED `Header: value` lines. Netlify reads the same shape.
    check "\n/t/36/5b/365bij6u5xylb6xcqk64zys766/trace.ct\n" in "\n" & text
    check "  Content-Encoding: br" in text
    # A rule for an object that is not there would be a rule no host applies.
    check fileExists(d / "out" / "t/36/5b/365bij6u5xylb6xcqk64zys766/trace.ct")

  test "every rule names a path that exists, with exactly one leading slash":
    let d = getTempDir() / "bt-headers-2-" & $getCurrentProcessId()
    removeDir(d); createDir(d)
    defer: removeDir(d)
    let store = newLocalObjectStore(d / "out")
    store.putMany(seeded(d, ["t/aa/bb/one/trace.ct", "t/cc/dd/two/trace.ct"]))

    var rules = 0
    for line in readFile(d / "out" / "_headers").splitLines:
      if line.len == 0 or line.startsWith("  "): continue
      inc rules
      check line.startsWith("/") and not line.startsWith("//")
      check fileExists(d / "out" / line.strip(chars = {'/'}))
    check rules == 2

  test "a second call APPENDS — one group per chain, and none may be lost":
    let d = getTempDir() / "bt-headers-3-" & $getCurrentProcessId()
    removeDir(d); createDir(d)
    defer: removeDir(d)
    let store = newLocalObjectStore(d / "out")
    # Exactly the real shape: chain A's brotli group, then chain B's.
    store.putMany(seeded(d, ["t/aa/bb/chain-a/trace.ct"]))
    store.putMany(seeded(d, ["t/cc/dd/chain-b/trace.ct"]))

    let text = readFile(d / "out" / "_headers")
    check "/t/aa/bb/chain-a/trace.ct" in text
    check "/t/cc/dd/chain-b/trace.ct" in text

    # MUTATION BITE: the rewrite this append replaces, spelled out over the same
    # two groups. It keeps the last and drops the first — a tree whose earlier
    # chains are compressed at rest and advertised nowhere.
    let hp = d / "out" / "_headers-rewritten"
    for grp in ["/t/aa/bb/chain-a/trace.ct", "/t/cc/dd/chain-b/trace.ct"]:
      writeFile(hp, grp & "\n  Content-Encoding: br\n")   # no `prior &`
    check "/t/cc/dd/chain-b/trace.ct" in readFile(hp)
    check "/t/aa/bb/chain-a/trace.ct" notin readFile(hp)

  test "an identity publish writes no `_headers` at all":
    let d = getTempDir() / "bt-headers-4-" & $getCurrentProcessId()
    removeDir(d); createDir(d)
    defer: removeDir(d)
    let store = newLocalObjectStore(d / "out")
    writeFile(d / "plain", "raw bytes")
    store.putMany(@[BulkItem(key: "d/x/index.json", srcPath: d / "plain",
                             contentEncoding: "")])
    # Not an empty file, not a file of blank lines: absent. A `_headers` with no
    # rules is indistinguishable from one whose rules were dropped.
    check not fileExists(d / "out" / "_headers")
    check readFile(d / "out" / "d/x/index.json") == "raw bytes"

  test "…and an identity group cannot erase the rules a brotli group wrote":
    let d = getTempDir() / "bt-headers-5-" & $getCurrentProcessId()
    removeDir(d); createDir(d)
    defer: removeDir(d)
    let store = newLocalObjectStore(d / "out")
    store.putMany(seeded(d, ["t/aa/bb/compressed/trace.ct"]))
    writeFile(d / "plain", "raw bytes")
    store.putMany(@[BulkItem(key: "d/x/index.json", srcPath: d / "plain",
                             contentEncoding: "")])
    check "/t/aa/bb/compressed/trace.ct" in readFile(d / "out" / "_headers")


# ──────────────────────────────────────────────────────────────────────────
# A POINTER THE STORE COULD NOT READ IS NOT AN EMPTY CHAIN.
#
# `publishChain` resumes from `readSyncState`, and reads `present: false` as
# "first go-live": it builds a fresh generation `1` and flips `current.json`
# to it. Over an empty chain that is the whole point. Over a chain holding
# 102,690 blocks it replaces the history the pointer named.
#
# Both happened. Run 38524448139 on 2026-10-14 logged `resumed-from
# generation: (none)` against the live Aztec chains and published the ~560-
# object fixture tree over them. Nothing was deleted — `raztec00001` and
# `rtestnet0001` still answer 200 — but the pointer stopped naming them, and
# blocktracer.org has served the fixture ever since.
#
# The cause was one boolean. `ObjectStore.get` answers "did bytes come back",
# which is `false` both when the store says the key is NOT THERE and when the
# store does not answer at all; `readSyncState` mapped both to `present:
# false`, and so did a `current.json` that existed and did not parse.
#
# These tests ask the three causes separately, through a stub store that can
# produce each one on demand. A stub and not a directory, because the point
# is what `readSyncState` DECIDES when handed each outcome — and `foUnreadable`
# from a real filesystem means arranging a permission failure, which is a test
# about the machine's umask rather than about the publisher.
# ──────────────────────────────────────────────────────────────────────────

type StubStore = ref object of ObjectStore
  outcome: FetchOutcome
  body: string

method fetch(s: StubStore, key: string): tuple[data: string, outcome: FetchOutcome] =
  (s.body, s.outcome)

suite "the publisher refuses to mistake an unreadable pointer for an absent one":

  test "ABSENT — the store answered, and the chain really is new":
    let s = StubStore(outcome: foAbsent, body: "")
    let st = readSyncState(s, DemoChain)
    check st.present == false
    check st.generation == ""

  test "FOUND — the pointer is read and its generation lifted":
    let s = StubStore(outcome: foFound,
      body: """{"generation":"raztec00001","head":{"height":102690,"hash":"0xabc"}}""")
    let st = readSyncState(s, DemoChain)
    check st.present
    check st.generation == "raztec00001"
    check st.headHeight == 102690

  test "UNREADABLE — the store did not answer, so the publisher STOPS":
    # The regression itself. Before the fix this returned `present: false`,
    # which is the publisher's word for "nothing to resume from" — and the
    # next thing it does with that word is mint a generation `1`.
    let s = StubStore(outcome: foUnreadable, body: "")
    expect PublishError:
      discard readSyncState(s, DemoChain)
    # …and it says WHICH key, so the operator is not left guessing the chain.
    try:
      discard readSyncState(s, DemoChain)
    except PublishError as e:
      check ("d" / DemoChain / "current.json") in e.msg
      check "NOT an empty chain" in e.msg

  test "MALFORMED — a pointer that exists and does not parse is corrupt, not absent":
    let s = StubStore(outcome: foFound, body: "{ this is not json")
    expect PublishError:
      discard readSyncState(s, DemoChain)
    try:
      discard readSyncState(s, DemoChain)
    except PublishError as e:
      check "not new" in e.msg

  test "MUTATION BITE: the three outcomes are not all the same answer":
    # Guards the shape of the fix rather than its message. If a later change
    # collapses `foUnreadable` back into a plain return — the exact regression
    # — this fails, because the absent case and the unreadable case would then
    # both produce a value and neither would raise.
    var raised = 0
    for outcome in [foAbsent, foUnreadable]:
      let s = StubStore(outcome: outcome, body: "")
      try: discard readSyncState(s, DemoChain)
      except PublishError: raised.inc
    check raised == 1

# ===========================================================================
# The continuous site publisher (Publishing-And-Caching §2.5)
# ===========================================================================

import std/[json, tables, algorithm]

type RecordingStore = ref object of LocalObjectStore
  ## Records every prefix the publisher lists, and can make another writer move
  ## the pointer between the publisher's read and its conditional write.
  prefixes: seq[string]
  raceOnCas: bool

method listMeta(s: RecordingStore, prefix: string): Table[string, StoredMeta] =
  s.prefixes.add prefix
  procCall listMeta(ObjectStore(s), prefix)

method putIfMatch(s: RecordingStore, key, data, etag: string): bool =
  if s.raceOnCas:
    s.put(key, """{"generation":"r-someone-else","head":{"height":1,"hash":"0x"}}""")
  procCall putIfMatch(LocalObjectStore(s), key, data, etag)

proc newRecordingStore(dir: string): RecordingStore =
  createDir dir
  RecordingStore(root: dir)

const regRel = "registry/chains.v1.json"

proc otherRow(): JsonNode =
  %*{"recorder": {"id": "aztec-avm", "build": "sha1:508588d9", "version": "x"},
     "recorders": [{"id": "aztec-avm", "build": "sha1:508588d9", "version": "x"}],
     "profile": {"name": "default", "hash": "sha1:00"}, "untouched": [1, 2, 3]}

proc seedRegistry(store: ObjectStore, tree: string, withDemo: bool, demoPin = "") =
  var reg = parseJson(readFile(tree / regRel))
  if not withDemo: reg["chains"].delete("demo")
  elif demoPin.len > 0: reg["chains"]["demo"]["recorder"]["build"] = %demoPin
  reg["chains"]["aztec"] = otherRow()
  store.put(regRel, pretty(reg))

proc mergedOpts(tree: string): PublishOptions =
  result = defaultOptions()
  result.mergeRegistry = true
  result.declaredGlobals = wholeSiteKeys(tree, @[DemoChain])

suite "§2.5 — scoped listing: the store is never listed as a whole":
  let tree = tmp("scope-tree")
  genGen1(tree, seed)
  let store = newRecordingStore(tmp("scope-store"))
  let res = publishTree(store, tree, defaultOptions())[0]

  test "no listing of the empty prefix, and every listed prefix is non-empty":
    check store.prefixes.len > 0
    check "" notin store.prefixes

  test "every published key is covered by a listed prefix":
    var uncovered = 0
    for k in res.contentUploaded & res.contentSkipped:
      var hit = false
      for p in res.listedPrefixes:
        if k.startsWith(p): hit = true; break
      if not hit: inc uncovered
    check uncovered == 0

  test "a re-publish over the scoped listing still uploads zero content":
    let again = publishTree(store, tree, defaultOptions())[0]
    check again.contentUploaded.len == 0

  test "MUTATION BITE: a directory with few keys is listed key by key, not as a dir":
    let ps = listingPrefixes(@["d/x/block/0xa.json", "d/x/block/0xb.json", "z.html"])
    check ps == @["d/x/block/0xa.json", "d/x/block/0xb.json", "z.html"]
    var many: seq[string]
    for i in 0 ..< 20: many.add "d/x/block/0x" & $i & ".json"
    check listingPrefixes(many) == @["d/x/block/"]

suite "§2.5 R1/R4 — a one-chain publish MERGES its row into the stored registry":
  let tree = tmp("merge-tree")
  genGen1(tree, seed)
  let dest = tmp("merge-store")
  let store = newLocalObjectStore(dest)
  seedRegistry(store, tree, withDemo = true)
  let before = parseJson(store.get(regRel).data)

  test "without merging, the drop guard refuses (the defect this replaces)":
    expect PublishError:
      discard publishTree(store, tree, defaultOptions())

  test "merged: the other chain's row is kept verbatim and the pointer flips":
    let res = publishTree(store, tree, mergedOpts(tree))[0]
    check res.pointerFlipped and res.registryMerged
    let after = parseJson(store.get(regRel).data)
    check after["chains"]["aztec"] == before["chains"]["aztec"]
    check after["chains"]["demo"] != nil
    check not store.exists(leaseKey(registryLeaseName))

  test "a merge that changes nothing is not written":
    let res = publishTree(store, tree, mergedOpts(tree))[0]
    check res.registryMerged and not res.registryWritten

  test "R4: a lease that another writer holds, or left behind dead, does not matter, and no row is lost":
    var reg = parseJson(store.get(regRel).data)
    reg["chains"]["demo"]["stale"] = %true          # so that this publish has a row to write
    store.put(regRel, pretty(reg))
    check store.putIfAbsent(leaseKey(registryLeaseName), "someone-else\n")
    let res = publishTree(store, tree, mergedOpts(tree))[0]
    check res.pointerFlipped and res.registryWritten
    let after = parseJson(store.get(regRel).data)
    check after["chains"]["aztec"] == before["chains"]["aztec"]
    check after["chains"]["demo"] != nil and after["chains"]["demo"]{"stale"} == nil
    check store.fetch(leaseKey(registryLeaseName)).data == "someone-else\n"   # never taken over
    store.del(leaseKey(registryLeaseName))

# The registry and the descriptor of the hash index are one object each for every chain. THE
# STAND-IN: `MeanwhileStore` is the real directory store; between this run's read of `on` and its
# conditional write it lets another publish run to its end, as often as the test says.
const idxKey = "idx/hash/meta.json"

type MeanwhileStore = ref object of LocalObjectStore
  on: string
  meanwhile: proc ()
  times, casCalls: int

method putIfMatch(s: MeanwhileStore, key, data, etag: string): bool =
  if key == s.on:
    inc s.casCalls
    if s.times > 0:
      dec s.times
      s.meanwhile()
  procCall putIfMatch(LocalObjectStore(s), key, data, etag)

method putIfAbsent(s: MeanwhileStore, key, data: string): bool =
  if key == s.on and s.times > 0:
    dec s.times
    s.meanwhile()
  procCall putIfAbsent(LocalObjectStore(s), key, data)

type FailingStore = ref object of LocalObjectStore
  ## The real store, whose conditional write of the index descriptor fails `failures` times
  ## with an error of the store itself; `lands` writes the bytes all the same.
  failures: int
  lands: bool

method putIfMatch(s: FailingStore, key, data, etag: string): bool =
  if key == idxKey and s.failures > 0:
    dec s.failures
    if s.lands: discard procCall putIfMatch(LocalObjectStore(s), key, data, etag)
    raise newException(CatchableError, "InternalError")
  procCall putIfMatch(LocalObjectStore(s), key, data, etag)

type DeafStore = ref object of LocalObjectStore

method fetchTagged(s: DeafStore, key: string):
    tuple[data: string, outcome: FetchOutcome, etag: string] =
  if key == idxKey: ("", foUnreadable, "")
  else: procCall fetchTagged(LocalObjectStore(s), key)

type TiredStore = ref object of LocalObjectStore
  ## The real store, which cannot return a key of `tired` that many more times.
  tired: Table[string, int]
  asked: seq[string]

method fetch(s: TiredStore, key: string): tuple[data: string, outcome: FetchOutcome] =
  s.asked.add key
  if s.tired.getOrDefault(key) > 0:
    dec s.tired[key]
    return ("", foUnreadable)
  procCall fetch(LocalObjectStore(s), key)

suite "a stored object is asked for three times":
  test "one that comes at the third try is read, one that does not is named, one that is gone is neither":
    let dir = tmp("read-back")
    let plain = newLocalObjectStore(dir)
    for k in ["at-once", "third", "never"]: plain.put(k, "bytes of " & k)
    let s = TiredStore(root: dir, tired: {"third": 2, "never": 3}.toTable)
    let (data, unreadable) = s.readBack(["at-once", "third", "never", "gone"].toHashSet, pauseMs = 0)
    check data == {"at-once": "bytes of at-once", "third": "bytes of third"}.toTable
    check unreadable == ["never"].toHashSet
    check s.asked.count("at-once") == 1
    check s.asked.count("third") == 3
    check s.asked.count("never") == 3
    check s.asked.count("gone") == 1

proc layer(chain, dir: string): JsonNode =
  %*{"dir": dir, "chain": chain, "entryCount": 1, "shards": ["03"]}

proc descriptor(layers: varargs[JsonNode]): JsonNode =
  %*{"indexVersion": "1", "prefixLen": 2, "shardCount": 1, "entryCount": 9, "shards": ["03"],
     "deltas": @layers}

proc dirsIn(store: ObjectStore): seq[string] =
  parseJson(store.get(idxKey).data)["deltas"].getElems.mapIt(it["dir"].getStr)

proc treeWith(name: string, d: JsonNode): string =
  ## A directory that holds only the descriptor: what the merge reads of a tree.
  result = tmp(name)
  createDir result / "idx/hash"
  writeFile(result / idxKey, pretty(d))

proc registry(aztec, demo: int): JsonNode =
  result = %*{"chains": {"aztec": otherRow(), "demo": otherRow()}}
  result["chains"]["aztec"]["height"] = %aztec
  result["chains"]["demo"]["height"] = %demo

proc regTree(name: string, r: JsonNode): string =
  ## A directory that holds only the registry: what the merge reads of a tree without data.
  result = tmp(name)
  createDir result / "registry"
  writeFile(result / regRel, pretty(r))

proc heights(store: ObjectStore): (int, int) =
  let c = parseJson(store.get(regRel).data)["chains"]
  (c["aztec"]["height"].getInt, c["demo"]["height"].getInt)

suite "§2.5 R4 — two chains publish at once: the registry keeps the rows of both":
  # Both trees were built on the registry with the heights 1 and 1.
  let a = regTree("reg-a", registry(2, 1))
  let d = regTree("reg-d", registry(1, 2))
  var opts = defaultOptions()
  opts.mergeRegistry = true

  for (first, firstChain, second, secondChain) in [(a, "aztec", d, "demo"), (d, "demo", a, "aztec")]:
    test "interleaved, " & firstChain & " writes between the other's read and write: the loser's second try":
      let dir = tmp("reg-int-" & firstChain)
      let store = MeanwhileStore(root: dir, on: regRel, times: 1)
      store.put(regRel, pretty(registry(1, 1)))
      # A dead writer's lease lies there the whole time.
      check store.putIfAbsent(leaseKey(registryLeaseName), "killed\n")
      var r1, r2: PublishResult
      store.meanwhile = proc () =
        mergeRegistryUnderCas(newLocalObjectStore(dir), first, regRel, @[firstChain], opts, r1)
      mergeRegistryUnderCas(store, second, regRel, @[secondChain], opts, r2)
      check store.casCalls == 2 and r1.registryWritten and r2.registryWritten
      check heights(store) == (2, 2)

  test "always beaten: refused as one that may be tried again, and the others' rows stand":
    let dir = tmp("reg-beaten")
    let store = MeanwhileStore(root: dir, on: regRel, times: 99)
    store.put(regRel, pretty(registry(1, 1)))
    var n = 1
    store.meanwhile = proc () =
      inc n
      newLocalObjectStore(dir).put(regRel, pretty(registry(n, 1)))
    var r: PublishResult
    expect PublishRetryError: mergeRegistryUnderCas(store, d, regRel, @["demo"], opts, r, tries = 3)
    check store.casCalls == 3 and not r.registryMerged and not r.registryWritten
    check heights(store) == (4, 1) and ExitPublishRetry == 5

  test "beaten in a whole publish: nothing is switched, and the same tree then publishes":
    let tree = tmp("reg-whole")
    genGen1(tree, seed)
    let dir = tmp("reg-whole-store")
    let store = MeanwhileStore(root: dir, on: regRel, times: 5)
    seedRegistry(store, tree, withDemo = true)
    var n = 0
    store.meanwhile = proc () =
      inc n
      var reg = parseJson(store.get(regRel).data)
      reg["chains"]["aztec"]["height"] = %n
      reg["chains"]["demo"]["stale"] = %true
      newLocalObjectStore(dir).put(regRel, pretty(reg))
    store.meanwhile()
    expect PublishRetryError: discard publishTree(store, tree, mergedOpts(tree))
    check not store.exists("d/" & DemoChain & "/current.json")
    let res = publishTree(store, tree, mergedOpts(tree))[0]
    check res.pointerFlipped
    check parseJson(store.get(regRel).data)["chains"]["aztec"]["height"].getInt == n

suite "two chains publish at once: the hash index keeps the layers of both":
  # Both packs were built on the same stored descriptor: `old` is a layer of each chain, and
  # each pack folded its own into a new one.
  let before = descriptor(layer("aztec", "d-a1"), layer("demo", "d-d1"))
  let a = treeWith("idx-a", descriptor(layer("demo", "d-d1"), layer("aztec", "d-a2")))
  let d = treeWith("idx-d", descriptor(layer("aztec", "d-a1"), layer("demo", "d-d2")))

  for (first, firstChain, second, secondChain) in [(a, "aztec", d, "demo"), (d, "demo", a, "aztec")]:
    test "one after the other, " & firstChain & " first":
      let store = newLocalObjectStore(tmp("idx-seq-" & firstChain))
      store.put(idxKey, pretty(before))
      var r1, r2: PublishResult
      mergeHashIndexUnderCas(store, first, firstChain, r1)
      mergeHashIndexUnderCas(store, second, secondChain, r2)
      check r1.hashIndexWritten and r2.hashIndexWritten
      check dirsIn(store).sorted == @["d-a2", "d-d2"]

    test "interleaved, " & firstChain & " writes between the other's read and write: the loser's second try":
      let dir = tmp("idx-int-" & firstChain)
      let store = MeanwhileStore(root: dir, on: idxKey, times: 1)
      store.put(idxKey, pretty(before))
      var r1, r2: PublishResult
      store.meanwhile = proc () = mergeHashIndexUnderCas(newLocalObjectStore(dir), first, firstChain, r1)
      mergeHashIndexUnderCas(store, second, secondChain, r2)
      check store.casCalls == 2
      check r1.hashIndexWritten and r2.hashIndexWritten and r2.hashIndexNotWritten == ""
      check dirsIn(store).sorted == @["d-a2", "d-d2"]

  test "both find no descriptor: the second one adds its layer to the first one's":
    let dir = tmp("idx-none")
    let store = MeanwhileStore(root: dir, on: idxKey, times: 1)
    let other = treeWith("idx-n1", descriptor(layer("aztec", "d-a2")))
    var r1, r2: PublishResult
    store.meanwhile = proc () = mergeHashIndexUnderCas(newLocalObjectStore(dir), other, "aztec", r1)
    mergeHashIndexUnderCas(store, treeWith("idx-n2", descriptor(layer("demo", "d-d2"))), "demo", r2)
    check r1.hashIndexWritten and r2.hashIndexWritten and dirsIn(store) == @["d-a2", "d-d2"]

  test "an error of the store uses up one try, and a write that landed all the same is seen":
    for lands in [false, true]:
      let store = FailingStore(root: tmp("idx-fail-" & $lands), failures: 1, lands: lands)
      store.put(idxKey, pretty(before))
      var r: PublishResult
      mergeHashIndexUnderCas(store, d, "demo", r)
      check r.hashIndexMerged and r.hashIndexWritten == not lands
      check r.hashIndexNotWritten == "" and dirsIn(store) == @["d-a1", "d-d2"]

  test "always beaten: it stops after its tries, says so, and leaves the stored one alone":
    let dir = tmp("idx-beaten")
    let store = MeanwhileStore(root: dir, on: idxKey, times: 99)
    store.put(idxKey, pretty(before))
    var n = 0
    store.meanwhile = proc () =
      inc n
      newLocalObjectStore(dir).put(idxKey, pretty(descriptor(layer("aztec", "d-x" & $n), layer("demo", "d-d1"))))
    var r: PublishResult
    mergeHashIndexUnderCas(store, d, "demo", r, tries = 3)
    check store.casCalls == 3 and not r.hashIndexWritten and not r.hashIndexMerged
    check "3 tries" in r.hashIndexNotWritten and r.hashIndexRetry
    check dirsIn(store) == @["d-x3", "d-d1"]

  test "a stored one that is damaged, of another format, or not readable is not overwritten":
    var deeper = before.copy
    deeper["prefixLen"] = %3
    var newer = before.copy
    newer["versions"] = %*[{"version": "2", "prefixLen": 2, "shards": []}]
    for i, text in ["{", pretty(deeper), pretty(newer)]:
      let store = newLocalObjectStore(tmp("idx-odd-" & $i))
      store.put(idxKey, text)
      var r: PublishResult
      mergeHashIndexUnderCas(store, d, "demo", r)
      check r.hashIndexNotWritten.len > 0 and not r.hashIndexRetry and store.get(idxKey).data == text
    let deaf = DeafStore(root: tmp("idx-deaf"))
    deaf.put(idxKey, pretty(before))
    var r: PublishResult
    mergeHashIndexUnderCas(deaf, d, "demo", r, tries = 2)
    check "did not answer" in r.hashIndexNotWritten and r.hashIndexRetry and dirsIn(deaf) == @["d-a1", "d-d1"]

  test "layers that name no chain and the stored base stay, and every format is merged":
    var stored = descriptor(%*{"dir": "d-old", "entryCount": 1, "shards": ["03"]}, layer("demo", "d-d1"))
    stored["entryCount"] = %77
    var tree = descriptor(layer("demo", "d-d2"))
    for (n, dirs) in [(stored, "d-e1"), (tree, "d-e2")]:
      n["versions"] = %*[{"version": "2", "prefixLen": 2, "shards": ["04"], "deltas": [layer("demo", dirs)]}]
    let merged = mergeHashIndexDescriptor(stored, tree, "demo")
    check merged["entryCount"].getInt == 77
    check merged["deltas"].getElems.mapIt(it["dir"].getStr) == @["d-old", "d-d2"]
    check merged["versions"][0]["deltas"].getElems.mapIt(it["dir"].getStr) == @["d-e2"]
    check mergeHashIndexDescriptor(merged, tree, "demo") == merged

  proc packTree(name: string): string =
    ## The demo tree as a pack has it: the generator's own index, base parts and all, taken out,
    ## and one layer of this chain in its place.
    result = tmp(name)
    genGen1(result, seed)
    removeDir result / "idx/hash"
    let tree = result
    createDir tree / "idx/hash/1/d-d2"
    writeFile(tree / "idx/hash/1/d-d2/03.bin", "part")
    writeFile(tree / idxKey, readFile(d / idxKey))

  test "a whole publish merges it, and one whose index is damaged still switches the chain":
    let tree = packTree("idx-tree")
    for damaged in [false, true]:
      let store = newLocalObjectStore(tmp("idx-publish-" & $damaged))
      seedRegistry(store, tree, withDemo = true)
      store.put(idxKey, (if damaged: "{" else: pretty(descriptor(layer("aztec", "d-a2"), layer("demo", "d-d1")))))
      let res = publishTree(store, tree, mergedOpts(tree))[0]
      check res.pointerFlipped and res.hashIndexMerged == not damaged
      check store.exists("idx/hash/1/d-d2/03.bin")
      if damaged: check res.hashIndexNotWritten.len > 0 and store.get(idxKey).data == "{"
      else: check dirsIn(store) == @["d-a2", "d-d2"]

  test "an index that the store does not take: the pages are published, and the run asks to be run again":
    let tree = packTree("idx-later")
    let store = FailingStore(root: tmp("idx-later-store"), failures: 10)
    seedRegistry(store, tree, withDemo = true)
    store.put(idxKey, pretty(before))
    expect PublishRaceError: discard publishTree(store, tree, mergedOpts(tree))
    check store.failures == 0 and store.exists("d/" & DemoChain & "/current.json")
    check dirsIn(store) == @["d-a1", "d-d1"]
    # The same tree again, on its own generation, writes it.
    let res = publishTree(store, tree, mergedOpts(tree))[0]
    check res.hashIndexWritten and dirsIn(store) == @["d-a1", "d-d2"]
    # A store that takes it at the end of the run needs no second one.
    let late = FailingStore(root: tmp("idx-late-store"), failures: 5)
    seedRegistry(late, tree, withDemo = true)
    late.put(idxKey, pretty(before))
    check publishTree(late, tree, mergedOpts(tree))[0].hashIndexWritten
    check dirsIn(late) == @["d-a1", "d-d2"]

  test "a tick's tree with a base part is refused before any write: its pack declares only layers (R5)":
    let tree = packTree("idx-stray")
    var opts = mergedOpts(tree)                    # declares what the pack made, before the stray part
    writeFile(tree / "idx/hash/1/03.bin", "base part")
    let store = newLocalObjectStore(tmp("idx-stray-store"))
    seedRegistry(store, tree, withDemo = true)
    store.put(idxKey, pretty(before))
    var said = ""
    try: discard publishTree(store, tree, opts)
    except PublishError as e: said = e.msg
    check "R5" in said and "idx/hash/1/03.bin" in said
    check store.get(idxKey).data == pretty(before) and not store.exists("d/" & DemoChain & "/current.json")

  test "a tree with base parts replaces the descriptor, as a release and a rebuild do":
    let tree = tmp("idx-base")
    genGen1(tree, seed)
    createDir tree / "idx/hash/1"
    writeFile(tree / "idx/hash/1/03.bin", "base part")
    writeFile(tree / idxKey, pretty(descriptor()))
    let store = newLocalObjectStore(tmp("idx-base-store"))
    seedRegistry(store, tree, withDemo = true)
    store.put(idxKey, pretty(before))
    let res = publishTree(store, tree, mergedOpts(tree))[0]
    check res.pointerFlipped and not res.hashIndexMerged and dirsIn(store).len == 0

suite "§2.5 R2 — adding a chain is a promotion, not a publish":
  let tree = tmp("r2-tree")
  genGen1(tree, seed)
  let store = newLocalObjectStore(tmp("r2-store"))
  seedRegistry(store, tree, withDemo = false)

  test "a chain absent from the stored registry is refused, before any write":
    expect PublishError:
      discard publishTree(store, tree, mergedOpts(tree))
    check not store.exists("d" / DemoChain / "current.json")

  test "…and admitted with allowNewChain, keeping the other row":
    var o = mergedOpts(tree)
    o.allowNewChain = true
    discard publishTree(store, tree, o)
    let after = parseJson(store.get(regRel).data)
    check after["chains"]["demo"] != nil and after["chains"]["aztec"] == otherRow()

suite "§2.5 R3 — the stored recorder pin is kept, never silently moved":
  let tree = tmp("r3-tree")
  genGen1(tree, seed)

  test "tree rows that rely on a different default are refused":
    check unrecordedTracedRows(tree, DemoChain).len > 0
    let store = newLocalObjectStore(tmp("r3-store"))
    seedRegistry(store, tree, withDemo = true, demoPin = "sha1:other")
    expect PublishError:
      discard publishTree(store, tree, mergedOpts(tree))

  test "with every row recorded, the stored pin is kept and recorders are unioned":
    let stored = %*{"chains": {"c": {"recorder": {"build": "A"},
                                     "recorders": [{"build": "A"}]}}}
    let tr = %*{"chains": {"c": {"recorder": {"build": "B"},
                                 "recorders": [{"build": "B"}], "x": 1}}}
    let m = mergeRegistryRows(stored, tr, @["c"], false,
                              proc (c: string): seq[string] = @[])
    check m["chains"]["c"]["recorder"]["build"].getStr == "A"
    check m["chains"]["c"]["recorders"].len == 2
    check m["chains"]["c"]["x"].getInt == 1

  test "MUTATION BITE: the same merge with an unrecorded row refuses":
    let stored = %*{"chains": {"c": {"recorder": {"build": "A"}}}}
    let tr = %*{"chains": {"c": {"recorder": {"build": "B"}}}}
    expect PublishError:
      discard mergeRegistryRows(stored, tr, @["c"], false,
                                proc (c: string): seq[string] = @["d/c/ts/x.json"])

suite "§2.5 R5 — a merged publish carries only the whole-site objects it declares":
  let tree = tmp("r5-tree")
  genGen1(tree, seed)
  let store = newLocalObjectStore(tmp("r5-store"))
  seedRegistry(store, tree, withDemo = true)

  test "an undeclared whole-site object refuses the publish before any write":
    var o = mergedOpts(tree)
    check "index.html" in o.declaredGlobals
    o.declaredGlobals = o.declaredGlobals.filterIt(it != "index.html")
    expect PublishError:
      discard publishTree(store, tree, o)
    check not store.exists("d" / DemoChain / "current.json")
    check not store.exists("index.html")

suite "§2.5 — the pointer is a compare-and-set":
  let tree1 = tmp("cas-tree1")
  genGen1(tree1, seed)
  let tree2 = tmp("cas-tree2")
  genGen2(tree2, seed)

  test "an absent pointer is created; the base must then be empty":
    let store = newRecordingStore(tmp("cas-store-a"))
    var o = defaultOptions()
    o.pointerCas = true
    check publishTree(store, tree1, o)[0].pointerFlipped
    o.baseGeneration = "1"
    check publishTree(store, tree2, o)[0].publishedGeneration == "2"

  test "a tree built on a generation the store no longer names is refused":
    let store = newRecordingStore(tmp("cas-store-b"))
    discard publishTree(store, tree1, defaultOptions())
    var o = defaultOptions()
    o.pointerCas = true
    o.baseGeneration = "0"
    expect PublishError:
      discard publishTree(store, tree2, o)
    check readSyncState(store, DemoChain).generation == "1"

  test "a flip racing another writer fails, and the other writer's pointer stands":
    let store = newRecordingStore(tmp("cas-store-c"))
    discard publishTree(store, tree1, defaultOptions())
    store.raceOnCas = true
    var o = defaultOptions()
    o.pointerCas = true
    o.baseGeneration = "1"
    expect PublishError:
      discard publishTree(store, tree2, o)
    check readSyncState(store, DemoChain).generation == "r-someone-else"
    check not store.exists(leaseKey(DemoChain))

  test "MUTATION BITE: without pointerCas the same race is silently overwritten":
    let store = newRecordingStore(tmp("cas-store-d"))
    discard publishTree(store, tree1, defaultOptions())
    store.put("d" / DemoChain / "current.json",
              """{"generation":"r-someone-else","head":{"height":1,"hash":"0x"}}""")
    discard publishTree(store, tree2, defaultOptions())
    check readSyncState(store, DemoChain).generation == "2"

suite "§2.5 — a writer may recover only its OWN, provably dead lease":
  let me = "blocktracer-ingest-aztec@m1:bootA:100:n1"
  let alive = proc (pid: int): bool = pid == 200
  let bootA = some("bootA")
  let unknown = none(string)
  proc heldBy(store: ObjectStore, body: string): bool =
    ## The lease is still there AND is the same lease: its body is `body`.
    let (data, ok) = store.get(leaseKey("aztec"))
    ok and data == body & "\n"
  test "own, previous boot: dead":
    check ownDeadLease("blocktracer-ingest-aztec@m1:bootOLD:200:n0", me, bootA, alive)
  test "own, this boot, pid gone: dead":
    check ownDeadLease("blocktracer-ingest-aztec@m1:bootA:300:n0", me, bootA, alive)
  test "own, this boot, pid alive: NOT dead":
    check not ownDeadLease("blocktracer-ingest-aztec@m1:bootA:200:n0", me, bootA, alive)
  test "another unit, another host, or an unparseable id: never touched":
    check not ownDeadLease("blocktracer-ingest-aztec-testnet@m1:bootOLD:1:n", me, bootA, alive)
    check not ownDeadLease("blocktracer-ingest-aztec@m2:bootOLD:1:n", me, bootA, alive)
    check not ownDeadLease("publisher-1234", me, bootA, alive)
    check not ownDeadLease("ci-run-77", me, bootA, alive)
  test "an empty boot id, in the lease or in --writer, with a live pid: kept and named":
    # An id built from an unreadable boot id carries an empty boot field. (Its
    # pid-gone cases are dead: see the tests after the restricted-/proc one.)
    check not parseWriterId("blocktracer-ingest-aztec@m1::300:n0").ok
    let meNoBoot = "blocktracer-ingest-aztec@m1::100:n1"
    for cb in [bootA, unknown]:
      # empty boot in the lease, pid alive
      check ownLeaseVerdict("blocktracer-ingest-aztec@m1::200:n0", me, cb, alive) == lvBootUnknown
      # empty boot in this writer's own id, against an old, current or empty boot
      check ownLeaseVerdict("blocktracer-ingest-aztec@m1:bootOLD:200:n0", meNoBoot, cb, alive) == lvBootUnknown
      check ownLeaseVerdict("blocktracer-ingest-aztec@m1:bootA:200:n0", meNoBoot, cb, alive) == lvBootUnknown
      check ownLeaseVerdict("blocktracer-ingest-aztec@m1::200:n0", meNoBoot, cb, alive) == lvBootUnknown
      # another unit or host stays not-own, empty boot or not
      check ownLeaseVerdict("blocktracer-ingest-aztec-testnet@m1::300:n0", me, cb, alive) == lvNotOwn
      check ownLeaseVerdict("blocktracer-ingest-aztec@m2::300:n0", me, cb, alive) == lvNotOwn
      check ownLeaseVerdict("blocktracer-ingest-aztec@m2:bootOLD:300:n0", meNoBoot, cb, alive) == lvNotOwn
      # and the lease is never deleted, with the reason named
      for (holder, mine) in [("blocktracer-ingest-aztec@m1::200:n0", me),
                             ("blocktracer-ingest-aztec@m1:bootOLD:200:n0", meNoBoot)]:
        let store = newLocalObjectStore(tmp("recover-empty-boot"))
        check store.putIfAbsent(leaseKey("aztec"), holder & "\n")
        let r = tryRecoverOwnLease(store, "aztec", mine, cb, alive)
        check not r.recovered
        check $r.reason == "boot-id-unknown"
        check heldBy(store, holder)
  test "recoverOwnLease deletes its own dead lease and leaves CI's alone":
    let store = newLocalObjectStore(tmp("recover-store"))
    check store.putIfAbsent(leaseKey("aztec"), "blocktracer-ingest-aztec@m1:bootOLD:7:n\n")
    check recoverOwnLease(store, "aztec", me, bootA, alive)
    check not store.exists(leaseKey("aztec"))
    check store.putIfAbsent(leaseKey("aztec"), "publisher-4242\n")
    check tryRecoverOwnLease(store, "aztec", me, bootA, alive) == (false, lvNotOwn)
    check not recoverOwnLease(store, "aztec", me, bootA, alive)
    check heldBy(store, "publisher-4242")

  # An unreadable boot id is UNKNOWN, never stale: it never makes a lease dead
  # by itself. A live pid behind such a lease is kept and the reason named.
  test "unknown boot: a LIVE lease of this unit, recorded under another boot, is kept and the reason named":
    # The concurrent holder's boot differs from the one this writer's own id
    # states, and its pid is alive: it may be a live holder, so it is kept.
    let store = newLocalObjectStore(tmp("recover-unknown-live"))
    let body = "blocktracer-ingest-aztec@m1:bootB:200:n0"
    check store.putIfAbsent(leaseKey("aztec"), body & "\n")
    let r = tryRecoverOwnLease(store, "aztec", me, unknown, alive)
    check not r.recovered
    check r.reason == lvBootUnknown
    check $r.reason == "boot-id-unknown"
    check heldBy(store, body)
    check not recoverOwnLease(store, "aztec", me, unknown, alive)
    check heldBy(store, body)
  test "unknown boot: a lease recording this writer's own boot, pid gone, is recovered":
    let store = newLocalObjectStore(tmp("recover-unknown-sameboot-dead"))
    check store.putIfAbsent(leaseKey("aztec"), "blocktracer-ingest-aztec@m1:bootA:300:n0\n")
    let r = tryRecoverOwnLease(store, "aztec", me, unknown, alive)
    check r.recovered and r.reason == lvDead
    check not store.exists(leaseKey("aztec"))
  test "unknown boot: a lease recording this writer's own boot, pid alive, is kept":
    # Its boot cannot be confirmed (this writer's stated boot is not this
    # boot's id read back), so it is kept and named like any other live pid.
    let store = newLocalObjectStore(tmp("recover-unknown-sameboot-live"))
    check store.putIfAbsent(leaseKey("aztec"), "blocktracer-ingest-aztec@m1:bootA:200:n0\n")
    let r = tryRecoverOwnLease(store, "aztec", me, unknown, alive)
    check (not r.recovered) and r.reason == lvBootUnknown
    check heldBy(store, "blocktracer-ingest-aztec@m1:bootA:200:n0")
    # ... and this very process's own lease is never dead.
    check ownLeaseVerdict(me, me, unknown, alive) == lvLive
  # On the same unit and host, a MISSING pid (kill(pid, 0) fails with ESRCH)
  # proves the holder dead whatever its boot. Only a LIVE pid proves nothing
  # across boots, since pids are reused: that is the one case a boot id that
  # is unknown (unreadable here, or empty in an id) leaves undecided.
  let meNoBoot = "blocktracer-ingest-aztec@m1::100:n1"
  test "unknown boot: a reboot-left lease (another boot, pid gone) is dead and deleted":
    # /proc unreadable, and the lease left by a holder that died with the
    # previous boot: its pid is gone, so the lease is dead and recovered.
    check ownLeaseVerdict("blocktracer-ingest-aztec@m1:bootOLD:300:n0", me, unknown, alive) == lvDead
    let store = newLocalObjectStore(tmp("recover-unknown-reboot"))
    check store.putIfAbsent(leaseKey("aztec"), "blocktracer-ingest-aztec@m1:bootOLD:300:n0\n")
    check tryRecoverOwnLease(store, "aztec", me, unknown, alive) == (true, lvDead)
    check not store.exists(leaseKey("aztec"))
  test "an empty-boot lease whose pid is gone is dead and deleted, boot known or not":
    for cb in [bootA, unknown]:
      check ownLeaseVerdict("blocktracer-ingest-aztec@m1::300:n0", me, cb, alive) == lvDead
      let store = newLocalObjectStore(tmp("recover-empty-lease-boot-dead"))
      check store.putIfAbsent(leaseKey("aztec"), "blocktracer-ingest-aztec@m1::300:n0\n")
      check recoverOwnLease(store, "aztec", me, cb, alive)
      check not store.exists(leaseKey("aztec"))
  test "an empty --writer boot: a holder whose pid is gone is dead and deleted":
    for cb in [bootA, unknown]:
      for holder in ["blocktracer-ingest-aztec@m1:bootOLD:300:n0",
                     "blocktracer-ingest-aztec@m1:bootA:300:n0",
                     "blocktracer-ingest-aztec@m1::300:n0"]:
        check ownLeaseVerdict(holder, meNoBoot, cb, alive) == lvDead
        let store = newLocalObjectStore(tmp("recover-empty-writer-boot-dead"))
        check store.putIfAbsent(leaseKey("aztec"), holder & "\n")
        check recoverOwnLease(store, "aztec", meNoBoot, cb, alive)
        check not store.exists(leaseKey("aztec"))
  test "a live pid under an unknown or empty boot is kept as boot-id-unknown":
    # unknown current boot: another boot, and the writer's own stated boot
    for holder in ["blocktracer-ingest-aztec@m1:bootB:200:n0",
                   "blocktracer-ingest-aztec@m1:bootA:200:n0"]:
      check ownLeaseVerdict(holder, me, unknown, alive) == lvBootUnknown
    for cb in [bootA, unknown]:
      # empty boot in the lease, or in --writer
      for (holder, mine) in [("blocktracer-ingest-aztec@m1::200:n0", me),
                             ("blocktracer-ingest-aztec@m1:bootOLD:200:n0", meNoBoot),
                             ("blocktracer-ingest-aztec@m1::200:n0", meNoBoot)]:
        check ownLeaseVerdict(holder, mine, cb, alive) == lvBootUnknown
        let store = newLocalObjectStore(tmp("recover-unknown-boot-live"))
        check store.putIfAbsent(leaseKey("aztec"), holder & "\n")
        let r = tryRecoverOwnLease(store, "aztec", mine, cb, alive)
        check (not r.recovered) and $r.reason == "boot-id-unknown"
        check heldBy(store, holder)
  test "this process's own pid is live, under an unknown or empty boot":
    for cb in [bootA, unknown]:
      check ownLeaseVerdict(meNoBoot, meNoBoot, cb, alive) == lvLive
      check ownLeaseVerdict("blocktracer-ingest-aztec@m1::100:n9", me, cb, alive) == lvLive
    check ownLeaseVerdict(me, me, unknown, alive) == lvLive
    check ownLeaseVerdict("blocktracer-ingest-aztec@m1:bootOLD:100:n9", me, unknown, alive) == lvLive
  test "a pid outside pid_t's range does not parse: not-own, and no crash":
    # `kill(2)` takes a pid_t; a larger pid in a lease must be refused at the
    # parse, never converted (which would raise and stop the publisher).
    let over = $(int64(high(int32)) + 1)
    for pid in [over, "99999999999"]:
      let huge = "blocktracer-ingest-aztec@m1:bootA:" & pid & ":n0"
      check not parseWriterId(huge).ok
      for cb in [bootA, unknown]:
        check ownLeaseVerdict(huge, me, cb, pidAliveHere) == lvNotOwn
        check ownLeaseVerdict(me, huge, cb, pidAliveHere) == lvNotOwn
        let store = newLocalObjectStore(tmp("recover-huge-pid"))
        check store.putIfAbsent(leaseKey("aztec"), huge & "\n")
        check tryRecoverOwnLease(store, "aztec", me, cb, pidAliveHere) == (false, lvNotOwn)
        check heldBy(store, huge)
    # the largest pid_t still parses
    check parseWriterId("blocktracer-ingest-aztec@m1:bootA:" & $high(int32) & ":n0").ok
  test "known boot: verdicts and reasons for the ordinary cases":
    check ownLeaseVerdict("blocktracer-ingest-aztec@m1:bootOLD:200:n0", me, bootA, alive) == lvDead
    check ownLeaseVerdict("blocktracer-ingest-aztec@m1:bootA:300:n0", me, bootA, alive) == lvDead
    check ownLeaseVerdict("blocktracer-ingest-aztec@m1:bootA:200:n0", me, bootA, alive) == lvLive
    check ownLeaseVerdict("publisher-4242", me, bootA, alive) == lvNotOwn
    let store = newLocalObjectStore(tmp("recover-reasons"))
    check tryRecoverOwnLease(store, "aztec", me, bootA, alive).reason == lvAbsent
    check store.putIfAbsent(leaseKey("aztec"), "blocktracer-ingest-aztec@m1:bootA:200:n0\n")
    check tryRecoverOwnLease(store, "aztec", me, bootA, alive) == (false, lvLive)
    check heldBy(store, "blocktracer-ingest-aztec@m1:bootA:200:n0")
  test "currentBootId is none, never empty":
    let b = currentBootId()
    check b.isNone or b.get.len > 0
  # Under `ProcSubset=pid` the boot id file cannot be read, while the writer id
  # the unit built still carries a real boot id. The boot is then unknown, and
  # a LIVE lease held by a concurrent publisher of the unit is kept and named.
  # A template, not a proc: its checks must expand inside the calling test, so
  # that a failing one marks THAT case failed. From a proc, a failed check only
  # sets the exit code and the case still reports OK.
  template unreadableBootKeepsLiveLease(path: string) =
    let boot = currentBootId(path)
    check boot.isNone                                  # UNKNOWN, not ""
    let store = newLocalObjectStore(tmp("restricted-proc-store"))
    # A concurrent publisher of this unit, recorded under a boot other than
    # the one this writer's id states, and alive.
    let body = "blocktracer-ingest-aztec@m1:bootB:200:n0"
    check store.putIfAbsent(leaseKey("aztec"), body & "\n")
    let r = tryRecoverOwnLease(store, "aztec", me, boot, alive)
    check not r.recovered
    check $r.reason == "boot-id-unknown"
    check heldBy(store, body)
    check not recoverOwnLease(store, "aztec", me, boot, alive)
    check heldBy(store, body)
  test "a restricted /proc (unreadable boot id) never deletes a live lease":
    let dir = tmp("restricted-proc")
    let unreadable = dir / "boot_id"
    writeFile(unreadable, "bootA\n")
    setFilePermissions(unreadable, {})                 # chmod 000
    defer: setFilePermissions(unreadable, {fpUserRead, fpUserWrite})
    var readable = true
    try: discard readFile(unreadable) except IOError: readable = false
    if readable:
      # e.g. run as root, which reads a mode-000 file: it cannot stand in for
      # a restricted /proc here, so this arm proves nothing and is skipped.
      # The missing-file arm below does not need it and still runs.
      echo "    SKIP: a mode-000 file is readable to this user (root?): ",
           "it cannot stand in for an unreadable boot id"
      skip()
    else:
      unreadableBootKeepsLiveLease(unreadable)
  test "a missing boot id file never deletes a live lease":
    unreadableBootKeepsLiveLease(tmp("restricted-proc-missing") / "no-such-boot_id")

suite "§2.5 — mutable pages: rewritten after the pointer, guarded by bt-head":
  let tree = tmp("pages-tree")
  genGen1(tree, seed)
  let store = newLocalObjectStore(tmp("pages-store"))
  discard publishTree(store, tree, defaultOptions())
  proc page(mark: string, body: string): string =
    # The RENDERER'S shape, attribute order and `data-hk` included — a hand-written
    # `<meta name=… content=…>` let a literal-prefix parser pass here and guard
    # nothing on a real page.
    "<html><head>" & (if mark.len > 0: "<meta data-hk=\"7\" name=\"bt-head\" content=\"" & mark & "\" />" else: "") &
      "</head><body>" & body & "</body></html>"
  let listKey = "demo/blocks/index.html"
  let entityKey = "demo/block/0xabc/index.html"
  createDir tree / "demo" / "blocks"
  createDir tree / "demo" / "block" / "0xabc"

  test "the mark is read, and only a stored mark AHEAD of ours wins":
    check headMarkIn(page("a:5,b:7", ""))["b"] == 7
    check storedIsAhead(page("demo:9", ""), page("demo:8", ""))
    check not storedIsAhead(page("demo:8", ""), page("demo:9", ""))
    check not storedIsAhead(page("", ""), page("demo:9", ""))

  test "without overwritePages, a present page is skipped — the defect, stated":
    store.put(listKey, page("demo:100", "old"))
    writeFile(tree / listKey, page("demo:103", "new"))
    discard publishTree(store, tree, defaultOptions())
    check "old" in store.get(listKey).data

  test "with it, an older stored listing is rewritten after the pointer":
    var o = defaultOptions()
    o.overwritePages = @[listKey]
    let res = publishTree(store, tree, o)[0]
    check listKey in res.pagesRewritten
    check "new" in store.get(listKey).data

  test "a NEWER stored listing is left alone (a stale render cannot roll it back)":
    store.put(listKey, page("demo:110", "newest"))
    var o = defaultOptions()
    o.overwritePages = @[listKey]
    let res = publishTree(store, tree, o)[0]
    check listKey in res.pagesGuarded
    check "newest" in store.get(listKey).data

  test "an entity page with no mark (finality moved) is rewritten":
    store.put(entityKey, page("", "Unfinalized"))
    writeFile(tree / entityKey, page("", "Finalized"))
    var o = defaultOptions()
    o.overwritePages = @[entityKey]
    discard publishTree(store, tree, o)
    check "Finalized" in store.get(entityKey).data and
          "Unfinalized" notin store.get(entityKey).data

# ---------------------------------------------------------------------------
# Throughput (run 47370444679): a 21,165-file site tree spent 3 h 49 min making
# one `aws` call per directory before uploading anything, and was cancelled.
# ---------------------------------------------------------------------------

import std/[times, strtabs]

suite "throughput — a site-shaped tree is listed under a bounded set of prefixes":
  # One `index.html` per directory, the way a static site is laid out, plus a
  # root page. The fine rule lists every one of these key by key.
  var site: seq[string] = @["index.html", "robots.txt"]
  for top in ["alpha", "beta", "gamma"]:
    for i in 0 ..< 300:
      site.add top & "/tx/0x" & $i & "/index.html"
      if i mod 3 == 0: site.add top & "/tx/0x" & $i & "/debug/index.html"

  test "at most `budget` prefixes, never the empty one, every key covered":
    let ps = listingPrefixes(site)
    check ps.len <= 64
    check "" notin ps
    for k in site:
      check ps.anyIt(k == it or (it.endsWith("/") and k.startsWith(it)))

  test "the deepest depth that fits is chosen, so root keys stay exact":
    let ps = listingPrefixes(site)
    check "index.html" in ps and "robots.txt" in ps
    check ps.anyIt(it == "alpha/tx/") or ps.anyIt(it == "alpha/")

  test "CONTROL: without the budget the same tree is ~1200 single-key listings":
    check listingPrefixes(site, budget = high(int)).len > 1000

  test "a delta under the budget is listed exactly as before":
    let delta = @["d/x/block/0xa.json", "d/x/block/0xb.json", "z.html"]
    check listingPrefixes(delta) == listingPrefixes(delta, budget = high(int))

type CountingStore = ref object of LocalObjectStore
  reads: CountTable[string]
  singlePuts: seq[string]    ## `put` called by the publisher itself
  batchedPuts: seq[string]   ## keys handed to `putMany`
  inBatch: bool

method get(s: CountingStore, key: string): tuple[data: string, ok: bool] =
  s.reads.inc key
  procCall get(LocalObjectStore(s), key)

method getMany(s: CountingStore, keys: seq[string]):
    Table[string, tuple[data: string, ok: bool]] =
  for k in keys: s.reads.inc k
  procCall getMany(ObjectStore(s), keys)   # base: per-key `get`, so uncounted again below

method put(s: CountingStore, key, data: string) =
  if not s.inBatch: s.singlePuts.add key
  procCall put(LocalObjectStore(s), key, data)

method putMany(s: CountingStore, items: seq[BulkItem]) =
  # The local backend's `putMany` writes through `put`; those are not single puts.
  for it in items: s.batchedPuts.add it.key
  s.inBatch = true
  defer: s.inBatch = false
  procCall putMany(LocalObjectStore(s), items)

proc twoChainTree(name: string): string =
  ## The demo tree with its chain copied under a second slug: two chains, one
  ## set of site-level keys (`t/**`, `idx/**`, the site's pages) they both carry.
  result = tmp(name)
  genGen1(result, seed)
  copyDir(result / "d" / DemoChain, result / "d" / "demo2")

suite "throughput — a site-level key is settled once per run, not once per chain":
  let tree = twoChainTree("twochain-tree")
  var traceKeys: seq[string]
  for p in walkDirRec(tree / "t"): traceKeys.add p.relativePath(tree)

  test "the tree has /t/** objects for this to be about":
    check traceKeys.len > 0

  test "a two-chain re-publish byte-compares each /t/** object exactly once":
    let dir = tmp("twochain-store")
    discard publishTree(newLocalObjectStore(dir), tree, defaultOptions())
    let store = CountingStore(root: dir)
    let res = publishTree(store, tree, defaultOptions())
    check res.len == 2
    for k in traceKeys:
      # One `getMany` count; the base `getMany` then calls `get`, counted too.
      check store.reads[k] == 2
    check res.allIt(it.determinismIncidents.len == 0)
    check res.allIt(it.contentUploaded.len == 0)

  test "CONTROL: two separate chain cycles read each one twice as often":
    let dir = tmp("twochain-store-ctl")
    discard publishTree(newLocalObjectStore(dir), tree, defaultOptions())
    let store = CountingStore(root: dir)
    for c in ["demo", "demo2"]:
      discard publishChain(store, tree, c, defaultOptions())
    for k in traceKeys:
      check store.reads[k] == 4

  test "pointers go up in the rank's batch, not one write each":
    let store = CountingStore(root: tmp("twochain-ptr"))
    let res = publishTree(store, tree, defaultOptions())
    check res[0].pointersWritten.len > 0
    for k in res[0].pointersWritten:
      # `current.json` is the one write that stays alone, and last.
      if classOf(k) != ocCurrent: check k in store.batchedPuts
    for k in store.singlePuts:
      check classOf(k) notin {ocPointer}

# --- the S3 backend's concurrency, against a stand-in `aws` -----------------

proc fakeAws(dir: string): string =
  ## Answers the three calls the pool makes. Every call sleeps $FAKE_SLEEP, so
  ## concurrency shows up in wall-clock time. A prefix containing FAIL fails; a
  ## prefix containing BIG lists 5000 objects (~200 KB, over any pipe buffer).
  result = dir / "aws"
  writeFile(result, """#!/usr/bin/env bash
sleep "${FAKE_SLEEP:-0}"
args=("$@")
if [ "$1 $2" = "s3api list-objects-v2" ]; then
  for ((i=0;i<${#args[@]};i++)); do [ "${args[$i]}" = "--prefix" ] && p="${args[$((i+1))]}"; done
  case "$p" in *FAIL*) echo "An error occurred (AccessDenied)" >&2; exit 255;; esac
  n=3; case "$p" in *BIG*) n=5000;; esac
  for ((i=0;i<n;i++)); do printf '%sk%05d\t"0123456789abcdef0123456789abcdef"\t%d\n' "$p" "$i" "$i"; done
  exit 0
fi
if [ "$1 $2" = "s3 cp" ]; then
  src="${@: -2:1}"; dst="${@: -1}"
  case "$src" in *missing*) echo "fatal error: 404" >&2; exit 1;; esac
  printf 'bytes:%s' "${src#s3://*/}" > "$dst"; exit 0
fi
exit 2
""")
  setFilePermissions(result, {fpUserRead, fpUserWrite, fpUserExec})

suite "an S3 listing is whole or it raises":
  # `aws` is a script that answers page after page from files: no bucket is reachable here.
  # What it is told, and what it answers, are the CLI's own forms.
  proc bucket(name: string, pages: openArray[(int, string)]): S3ObjectStore =
    let dir = tmp(name)
    for i, (code, body) in pages:
      writeFile(dir / "page" & $i, body)
      writeFile(dir / "code" & $i, $code)
    writeFile(dir / "aws", "#!/usr/bin/env bash\ncd " & quoteShell(dir) & "\n" & """
i=0; [ -e n ] && i=$(cat n); echo $((i+1)) > n; printf '%s\n' "$*" >> asked
[ -e "page$i" ] || { echo "no page $i" >&2; exit 9; }
[ "$(cat "code$i")" = 0 ] || echo "An error occurred (AccessDenied)" >&2
cat "page$i"; exit "$(cat "code$i")"
""")
    setFilePermissions(dir / "aws", {fpUserRead, fpUserWrite, fpUserExec})
    newS3ObjectStore("b", prefix = "site", awsBin = dir / "aws")

  proc failure(s: S3ObjectStore): string =
    try: discard s.list("src/x/")
    except ObjectListError as e: return e.msg

  test "every page, and each key as it is":
    let s = bucket("list-pages", [
      (0, """{"keys": ["site/src/x/a b.json", "site/src/x/ä.json"], "truncated": true, "next": "T1"}"""),
      (0, """{"keys": ["site/src/x/c.json"], "truncated": false, "next": null}""")])
    check s.list("src/x/") == @["src/x/a b.json", "src/x/ä.json", "src/x/c.json"]
    let asked = readFile(s.awsBin.parentDir / "asked").strip().splitLines()
    check asked.len == 2 and "--continuation-token" notin asked[0] and
      "--continuation-token T1" in asked[1] and "--no-paginate" in asked[0]

  test "CONTROL: a prefix with no key is an empty list":
    check bucket("list-none", [(0, """{"keys": null, "truncated": false, "next": null}""")]).list("src/x/").len == 0

  test "a call that fails raises, on the first page and on a later one":
    check "AccessDenied" in bucket("list-fail", [(255, "")]).failure
    check "AccessDenied" in bucket("list-fail2", [
      (0, """{"keys": ["site/src/x/a"], "truncated": true, "next": "T1"}"""), (255, "")]).failure

  test "a next page that is the same one again raises":
    let again = """{"keys": ["site/src/x/a"], "truncated": true, "next": "T1"}"""
    check "names no next one" in bucket("list-again", [(0, again), (0, again), (0, again)]).failure

  test "a listing that does not say it is whole raises":
    for i, (body, why) in {
        """{"keys": ["site/src/x/a"], "truncated": true, "next": null}""": "names no next one",
        """{"keys": ["site/src/x/a"], "truncated": null, "next": null}""": "whether it is the last",
        "{}": "whether it is the last", "": "not JSON",
        """{"keys": [7], "truncated": false, "next": null}""": "a key is not a string",
        """{"keys": "site/src/x/a", "truncated": false, "next": null}""": "not a list"}:
      check why in bucket("list-open" & $i, [(0, body)]).failure

suite "throughput — the S3 backend runs its calls concurrently, on files":
  let dir = tmp("fake-aws")
  let aws = fakeAws(dir)

  test "eight listings at parallelism 8 take about one call's time":
    putEnv("FAKE_SLEEP", "0.4")
    defer: delEnv("FAKE_SLEEP")
    let s = newS3ObjectStore("b", awsBin = aws, parallelism = 8)
    var ps: seq[string]
    for i in 0 ..< 8: ps.add "p" & $i & "/"
    let t0 = epochTime()
    let got = s.listMetaMany(ps)
    let dt = epochTime() - t0
    check got.len == 24
    check dt < 2.0

  test "CONTROL: the same eight at parallelism 1 take eight calls' time":
    putEnv("FAKE_SLEEP", "0.4")
    defer: delEnv("FAKE_SLEEP")
    let s = newS3ObjectStore("b", awsBin = aws, parallelism = 1)
    var ps: seq[string]
    for i in 0 ..< 8: ps.add "p" & $i & "/"
    let t0 = epochTime()
    discard s.listMetaMany(ps)
    check epochTime() - t0 >= 3.2

  test "a listing larger than a pipe buffer comes back whole, beside others":
    let s = newS3ObjectStore("b", awsBin = aws, parallelism = 4)
    let got = s.listMetaMany(@["BIG1/", "BIG2/", "small/"])
    check got.len == 10003
    check got["BIG1/k04999"].size == 4999 and got["BIG1/k04999"].md5Known

  test "a failed listing RAISES; it is never an empty answer":
    let s = newS3ObjectStore("b", awsBin = aws, parallelism = 4)
    expect CatchableError:
      discard s.listMetaMany(@["ok/", "FAIL/"])
    expect CatchableError:
      discard s.listMeta("FAIL/")
    check s.listMeta("ok/") == s.listMetaMany(@["ok/"]) and s.listMeta("ok/").len == 3

  test "getMany: each key's own bytes, and a missing one is not ok":
    let s = newS3ObjectStore("b", prefix = "pre", awsBin = aws, parallelism = 4)
    let got = s.getMany(@["a/x.json", "missing/y.json", "t/z/trace.ct"])
    check got["a/x.json"] == ("bytes:pre/a/x.json", true)
    check got["t/z/trace.ct"] == ("bytes:pre/t/z/trace.ct", true)
    check not got["missing/y.json"].ok

suite "throughput — the bulk transfer's concurrency is set, never imposed":
  let dir = tmp("aws-config")
  let saved = getEnv("AWS_CONFIG_FILE")
  let savedProfile = getEnv("AWS_PROFILE")

  test "a profile without an s3 block gets one, the rest kept verbatim":
    writeFile(dir / "config", "[default]\nregion = auto\n\n[profile other]\nregion = x\n")
    putEnv("AWS_CONFIG_FILE", dir / "config")
    delEnv("AWS_PROFILE")
    let env = newS3ObjectStore("b", transferConcurrency = 48).transferEnv()
    check env != nil
    let cfg = readFile(env["AWS_CONFIG_FILE"])
    check "max_concurrent_requests = 48" in cfg
    check cfg.find("[default]") < cfg.find("max_concurrent_requests") and
          cfg.find("max_concurrent_requests") < cfg.find("[profile other]")
    check "region = auto" in cfg and "region = x" in cfg

  test "a named profile that is absent is added under its own header":
    writeFile(dir / "config", "[default]\nregion = auto\n")
    putEnv("AWS_CONFIG_FILE", dir / "config")
    putEnv("AWS_PROFILE", "r2")
    let cfg = readFile(newS3ObjectStore("b").transferEnv()["AWS_CONFIG_FILE"])
    check cfg.find("[profile r2]") < cfg.find("max_concurrent_requests")

  test "an operator's own s3 block wins: nothing is overridden":
    writeFile(dir / "config", "[default]\ns3 =\n  max_concurrent_requests = 5\n")
    putEnv("AWS_CONFIG_FILE", dir / "config")
    delEnv("AWS_PROFILE")
    check newS3ObjectStore("b").transferEnv() == nil

  if saved.len > 0: putEnv("AWS_CONFIG_FILE", saved) else: delEnv("AWS_CONFIG_FILE")
  if savedProfile.len > 0: putEnv("AWS_PROFILE", savedProfile) else: delEnv("AWS_PROFILE")

# ---------------------------------------------------------------------------
# THE TRACE OBJECTS GO UP BEFORE THE SOURCE POINTERS (Trace-Artifacts.md §2.1a).
#
# A reader derives a trace's address from the `/src` pointers of the classes the
# transaction ran, so a pointer must never name a display decision whose `/t/`
# objects are not yet in the store. The publisher's rank order is what makes that
# true: every `/t/` object ranks below every `/src/**/current.json`. The store
# below is the real local backend with the order of its writes recorded; nothing
# about the publish is stood in for.
# ---------------------------------------------------------------------------

type OrderStore = ref object of LocalObjectStore
  writes: seq[string]   ## every key written, in the order it was written

method put(s: OrderStore, key, data: string) =
  s.writes.add key
  procCall put(LocalObjectStore(s), key, data)

method putIfAbsent(s: OrderStore, key, data: string): bool =
  # A `/t/**` container or manifest is written create-only (SEC-962), through here.
  s.writes.add key
  procCall putIfAbsent(LocalObjectStore(s), key, data)

suite "§2.1a — a generation uploads its trace objects before it moves a source pointer":
  test "by rank: every /t/ object class sorts before a source pointer":
    let pointer = rankOf(classOf("src/demo/0x01/current.json"))
    for k in ["t/ab/cd/abcd/trace.ct", "t/ab/cd/abcd/manifest.json",
              "t/ab/cd/abcd/positions.json", "t/ab/cd/abcd/calltrace.json",
              "t/ab/cd/abcd/instructions.json"]:
      check rankOf(classOf(k)) < pointer

  test "in a real publish, no source pointer is written before the last /t/ object":
    let tree = tmp("order-tree")
    genGen1(tree, seed)
    let store = OrderStore(root: tmp("order-store"))
    discard publishTree(store, tree, defaultOptions())
    var lastTrace = -1
    var firstPointer = high(int)
    for i, k in store.writes:
      if k.startsWith("t/"): lastTrace = i
      if k.startsWith("src/") and k.endsWith("/current.json"):
        firstPointer = min(firstPointer, i)
    check lastTrace >= 0
    check firstPointer < high(int)
    check lastTrace < firstPointer

# ---------------------------------------------------------------------------
# A CLASS THE GENERATION DOES NOT JUDGE, WHOSE SERVED BUNDLE THE CURRENT LIST NO
# LONGER ADMITS, IS WITHDRAWN BY THE PUBLISH (Static-Site-Architecture.md §2.1a;
# SEC-962).
#
# The demo chain is judged by the source-display rule through the recorder it pins.
# The store already serves pointers for two classes the demo tree does not judge:
# one names a bundle whose pin the list does not hold (dropped), the other a bundle
# stating a release the list does hold (still admitting). The publish withdraws the
# first, before the flip, and leaves the second byte for byte.
# ---------------------------------------------------------------------------

import ../src/blocktracer/chain/source_display

proc listedRelease(): JsonNode =
  parseJson(readFile(currentSourcePath().parentDir.parentDir / "tools" / "chain" /
                     "source-display.json"))["releases"][0]

proc seedServedClass(store: ObjectStore, codeHash: string, pin: JsonNode): string =
  ## Serve a pointer and a bundle for `codeHash`; returns the pointer key. The id is
  ## the sha1 of the bundle's bytes, as every producer derives it.
  let bytes = pretty(%*{
    "schema": 1, "codeHash": codeHash, "chain": DemoChain,
    "provider": "npm:" & pin["name"].getStr & "@" & pin["version"].getStr,
    "language": "noir", "sources": {},
    "debug": {"binding": "pinned-package", "pin": pin}}) & "\n"
  let id = "sha1:" & toLowerAscii($secureHash(bytes))
  let bundleRel = sourceBundleObjectPath(DemoChain, codeHash, id)
  store.put(bundleRel, bytes)
  result = sourcePointerPath(DemoChain, codeHash)
  store.put(result, pretty(%*{"chain": DemoChain, "codeHash": codeHash,
                              "sourceBundleId": id, "bundle": bundleRel}) & "\n")

proc allowListFor(dir: string, classes: openArray[string]): string =
  ## A reviewed drops allow-list naming `classes` of the demo chain, written to `dir`.
  var drops = newJArray()
  for c in classes:
    drops.add %*{"chain": DemoChain, "codeHash": c, "reason": "a test drop",
                 "review": {"by": "security review",
                            "record": [{"id": "test record", "date": "2026-12-20"}]}}
  result = dir / "drops.json"
  writeFile(result, $(%*{"format": DropsFormat, "drops": drops}))

suite "§2.1a — the publish withdraws an unjudged class the current list no longer admits":
  # Only behind `withdrawUnadmittedUnjudged` (off by default), and a class the served
  # tree showed is a drop the reviewed allow-list must name, or the publish refuses
  # before the switch.
  let rel = listedRelease()
  let admittedPin = %*{"name": rel["name"], "version": rel["version"],
                       "integrity": rel["integrity"]}
  let droppedPin = %*{"name": rel["name"], "version": "0.0.1-dropped",
                      "integrity": "sha512-" & repeat("A", 86) & "=="}
  let dropped = "0x" & repeat("d1", 32)
  let kept = "0x" & repeat("a2", 32)

  test "the demo chain is judged, so the rule applies":
    let tree = tmp("b1-judged-tree")
    genGen1(tree, seed)
    check chainJudgedBySourceDisplay(tree, DemoChain)

  test "dropped: withdrawn before the flip; still admitting: untouched":
    let tree = tmp("b1-tree")
    genGen1(tree, seed)
    let store = newLocalObjectStore(tmp("b1-store"))
    # A generation that states the rule is served. Over none, a pointer this run did not
    # write refuses the switch.
    discard publishTree(store, tree, defaultOptions())
    let droppedKey = seedServedClass(store, dropped, droppedPin)
    let keptKey = seedServedClass(store, kept, admittedPin)
    let keptBefore = store.get(keptKey).data
    check not fileExists(tree / droppedKey) and not fileExists(tree / keptKey)
    var opts = defaultOptions()
    opts.withdrawUnadmittedUnjudged = true
    opts.dropsAllowList = allowListFor(tmp("b1-allow"), [dropped])
    let res = publishTree(store, tree, opts)
    check res.len == 1 and res[0].pointerFlipped
    check res[0].pointersWithdrawn == @[droppedKey]
    check parseJson(store.get(droppedKey).data) == withdrawalPointer(DemoChain, dropped)
    check store.get(keptKey).data == keptBefore

  test "a class the generation judges keeps the pointer the generation wrote":
    let tree = tmp("b1-own-tree")
    genGen1(tree, seed)
    var own = ""
    for p in walkDirRec(tree / "src" / DemoChain):
      if p.endsWith("/current.json"): own = p.relativePath(tree); break
    check own.len > 0
    let store = newLocalObjectStore(tmp("b1-own-store"))
    var opts = defaultOptions()
    opts.withdrawUnadmittedUnjudged = true
    let res = publishTree(store, tree, opts)
    check own notin res[0].pointersWithdrawn
    check store.get(own).data == readFile(tree / own)

  test "the whole admission verdict: an unjudged pointer whose bundle is missing is withdrawn":
    let tree = tmp("b1-missing-tree")
    genGen1(tree, seed)
    let store = newLocalObjectStore(tmp("b1-missing-store"))
    let missing = "0x" & repeat("b3", 32)
    let key = seedServedClass(store, missing, admittedPin)
    # The pointer names a bundle the origin does not hold: the list would admit its
    # pin, and the admission function does not admit it.
    store.del(parseJson(store.get(key).data)["bundle"].getStr)
    var opts = defaultOptions()
    opts.withdrawUnadmittedUnjudged = true
    opts.dropsAllowList = allowListFor(tmp("b1-missing-allow"), [missing])
    let res = publishTree(store, tree, opts)
    check key in res[0].pointersWithdrawn
    check parseJson(store.get(key).data) == withdrawalPointer(DemoChain, missing)

  test "OFF BY DEFAULT: the unjudged unadmitted pointer is left in place and the deploy check fails":
    # Fail-closed: without the option nothing is withdrawn, so the served pointer still
    # names a bundle the current list does not admit, and the deploy-time check
    # (`checkServedPointers`) refuses it: the chain is not switched, and the class is
    # never served as admitted. (With the allow-list the drop check passes, so the
    # refusal below is the served-pointer check's.)
    let tree = tmp("b1-off-tree")
    genGen1(tree, seed)
    let store = newLocalObjectStore(tmp("b1-off-store"))
    let droppedKey = seedServedClass(store, dropped, droppedPin)
    let before = store.get(droppedKey).data
    check not defaultOptions().withdrawUnadmittedUnjudged
    var opts = defaultOptions()
    opts.dropsAllowList = allowListFor(tmp("b1-off-allow"), [dropped])
    var said = ""
    try:
      discard publishTree(store, tree, opts)
    except PublishError as e:
      said = e.msg
    check "fail the deploy-time check" in said and droppedKey in said and
          "the admitted pointer's bundle is not admitted" in said
    check store.get(droppedKey).data == before
    check not store.exists("d" / DemoChain / "current.json")
    var direct = ""
    try:
      discard checkServedPointers(store, tree, DemoChain)
    except PublishError as e:
      direct = e.msg
    check droppedKey in direct

  test "OFF BY DEFAULT, and no allow-list: the drop check refuses first, by name":
    let tree = tmp("b1-off2-tree")
    genGen1(tree, seed)
    let store = newLocalObjectStore(tmp("b1-off2-store"))
    let droppedKey = seedServedClass(store, dropped, droppedPin)
    var said = ""
    try:
      discard publishTree(store, tree, defaultOptions())
    except PublishError as e:
      said = e.msg
    check "fails the deploy-time gate" in said and droppedKey in said and
          "was shown at source level" in said
    check not store.exists("d" / DemoChain / "current.json")

# ---------------------------------------------------------------------------
# THE SERVED-TREE GATES RUN INSIDE THE PUBLISH, BEFORE THE SWITCH (SEC-962;
# Static-Site-Architecture.md §2.1a).
#
# `tools/chain/check-served-trees.mjs` runs the generation gate and the drop check
# before an upload; the publisher runs them too, against the store, so a publish
# cannot switch a chain without them. Each case publishes generation 1 of the demo
# chain (judged through its recorder), then a generation 2 broken in one way, into
# the real local store, and asserts that `current.json` still names generation 1.
# ---------------------------------------------------------------------------

proc genAtGen(dir, generation: string, extra: seq[int]) =
  discard generate(DemoConfig(outDir: dir, seed: seed, traceFixturePath: fixture,
    traceSourcesDir: sourcesDir, generation: generation, extraBlocks: extra))

proc publishRefusal(store: ObjectStore, tree: string, opts: PublishOptions): string =
  try:
    discard publishTree(store, tree, opts)
  except PublishError as e:
    return e.msg
  ""

proc firstShownClass(tree: string): string =
  for p in walkDirRec(tree / "src" / DemoChain):
    if p.endsWith("/current.json"): return p.parentDir.extractFilename
  ""

suite "§2.1a — the publish runs the generation gate and the drop check before the switch":
  var noLease = defaultOptions()
  noLease.takeLease = false

  test "CONTROL: the demo generation states the marker and switches":
    let tree = tmp("gate-ctl")
    genAtGen(tree, "1", @[])
    check parseJson(readFile(tree / "d" / DemoChain / "g" / "1" / "summary.json")){
      "sourceDecision"}.getStr == SourceDecisionRule
    let store = newLocalObjectStore(tmp("gate-ctl-store"))
    check publishTree(store, tree, noLease)[0].pointerFlipped

  test "an unmarked generation refuses, by name, before the switch":
    let first = tmp("gate-n2-first")
    genAtGen(first, "1", @[])
    let store = newLocalObjectStore(tmp("gate-n2-store"))
    discard publishTree(store, first, noLease)
    let tree = tmp("gate-n2-tree")
    genAtGen(tree, "2", @[103])
    let sp = tree / "d" / DemoChain / "g" / "2" / "summary.json"
    var summary = parseJson(readFile(sp))
    summary.delete("sourceDecision")
    writeFile(sp, pretty(summary) & "\n")
    let said = publishRefusal(store, tree, noLease)
    check "fails the deploy-time gate" in said and "generation 2 of demo is unmarked" in said
    check readSyncState(store, DemoChain).generation == "1"

  test "a generation that reads an unmarked served generation refuses":
    let first = tmp("gate-n2b-first")
    genAtGen(first, "1", @[])
    let dir = tmp("gate-n2b-store")
    let store = newLocalObjectStore(dir)
    discard publishTree(store, first, noLease)
    # The served generation 1 loses its marker; generation 2's root reads a shard of it.
    let served = dir / "d" / DemoChain / "g" / "1" / "summary.json"
    var s1 = parseJson(readFile(served))
    s1.delete("sourceDecision")
    writeFile(served, pretty(s1) & "\n")
    let tree = tmp("gate-n2b-tree")
    genAtGen(tree, "2", @[103])
    let rp = tree / "d" / DemoChain / "g" / "2" / "root.json"
    var root = parseJson(readFile(rp))
    root["readsFrom"] = %[("d/" & DemoChain & "/g/1/summary.json")]
    writeFile(rp, pretty(root) & "\n")
    let said = publishRefusal(store, tree, noLease)
    check "which reads generation 1" in said and "is unmarked" in said
    check readSyncState(store, DemoChain).generation == "1"

  test "a publish that would drop a shown class refuses before the switch; the allow-list admits it":
    let first = tmp("gate-n6-first")
    genAtGen(first, "1", @[])
    let dir = tmp("gate-n6-store")
    let store = newLocalObjectStore(dir)
    discard publishTree(store, first, noLease)
    let tree = tmp("gate-n6-tree")
    genAtGen(tree, "2", @[103])
    let cls = firstShownClass(first)
    check cls.len > 0 and fileExists(tree / sourcePointerPath(DemoChain, cls))
    # The class was shown by generation 1; generation 2 withdraws it.
    check readSourcePointer(parseJson(store.get(sourcePointerPath(DemoChain, cls)).data),
                            DemoChain, cls).kind == pkNames
    writeFile(tree / sourcePointerPath(DemoChain, cls),
              pretty(withdrawalPointer(DemoChain, cls)) & "\n")
    let said = publishRefusal(store, tree, noLease)
    check "fails the deploy-time gate" in said and ("class '" & cls & "' was shown") in said and
          "source-display-drops.json" in said
    check readSyncState(store, DemoChain).generation == "1"
    # The same drop, reviewed: the allow-list names it and the publish switches.
    var allowed = noLease
    allowed.dropsAllowList = allowListFor(tmp("gate-n6-allow"), [cls])
    check publishTree(store, tree, allowed)[0].pointerFlipped
    check readSyncState(store, DemoChain).generation == "2"

  test "a malformed allow-list refuses the publish":
    let tree = tmp("gate-bad-allow-tree")
    genAtGen(tree, "1", @[])
    let store = newLocalObjectStore(tmp("gate-bad-allow-store"))
    var opts = noLease
    let bad = tmp("gate-bad-allow") / "drops.json"
    writeFile(bad, $(%*{"format": DropsFormat, "drops": [{"chain": DemoChain}]}))
    opts.dropsAllowList = bad
    check "the drops allow-list" in publishRefusal(store, tree, opts)

  test "a served bundle whose bytes do not hash to its id is not admitted, by name":
    let first = tmp("gate-n5-first")
    genAtGen(first, "1", @[])
    let dir = tmp("gate-n5-store")
    let store = newLocalObjectStore(dir)
    discard publishTree(store, first, noLease)
    let cls = firstShownClass(first)
    let p = readSourcePointer(parseJson(store.get(sourcePointerPath(DemoChain, cls)).data),
                              DemoChain, cls)
    check p.kind == pkNames
    # The bundle at the path is replaced; the pointer still names the old id.
    store.put(p.bundle, store.get(p.bundle).data & " ")
    let a = admissionOf(DemoChain, cls, true, true, proc (rel: string):
        tuple[found: bool, node: JsonNode, error: string, data: string] =
      let (d, ok) = store.get(rel)
      if not ok: return (false, nil, "", "")
      (true, parseJson(d), "", d))
    check not a.admitted and
          ("not to its sourceBundleId " & p.sourceBundleId) in a.why
    var said = ""
    try:
      discard checkServedPointers(store, first, DemoChain)
    except PublishError as e:
      said = e.msg
    check ("not to its sourceBundleId " & p.sourceBundleId) in said

# ---------------------------------------------------------------------------
# THE SERVED POINTERS ARE CHECKED LAST AND THE SWITCH IS CONDITIONAL
# (Static-Site-Architecture.md §2.1a; SEC-962).
#
# WHY STUB ORIGINS, AND WHY THEY ARE JUSTIFIED. The origins the publisher writes
# are a local directory and an S3-compatible object store (R2 in production). The
# S3 backend's conditional writes cannot be exercised here without network and a
# credential, and no S3-compatible server is in the development shell, so the
# contract it relies on is the one its API documents (S3:
# https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html; R2:
# https://developers.cloudflare.com/r2/api/s3/api/): a PutObject with If-Match
# succeeds only while the stored ETag is the one given, and one with
# If-None-Match: * only while the key is absent, evaluated atomically. The local
# directory implements exactly that (`putIfMatch` / `putIfAbsent`), so these cases
# run on it. Two stubs derive from it and change one thing each:
#   * `InterleavingStore` runs a second, complete publish on the same origin at the
#     moment the first one switches, which is the race the conditional write exists
#     for; every write still goes through the real directory store.
#   * `NoCasStore` declares that it cannot switch conditionally, which is the one
#     property the publisher must refuse on.
# ---------------------------------------------------------------------------

type InterleavingStore = ref object of LocalObjectStore
  interleave: proc ()    ## runs just before this store's switch
  afterSwitch: proc ()   ## runs just after this store's switch succeeded

proc around(s: InterleavingStore, key: string, write: proc (): bool): bool =
  let isSwitch = key.endsWith("d/" & DemoChain & "/current.json")
  if isSwitch and s.interleave != nil:
    let other = s.interleave
    s.interleave = nil
    other()
  result = write()
  if isSwitch and result and s.afterSwitch != nil:
    let other = s.afterSwitch
    s.afterSwitch = nil
    other()

method putIfMatch(s: InterleavingStore, key, data, etag: string): bool =
  s.around(key, proc (): bool = procCall putIfMatch(LocalObjectStore(s), key, data, etag))

method putIfAbsent(s: InterleavingStore, key, data: string): bool =
  s.around(key, proc (): bool = procCall putIfAbsent(LocalObjectStore(s), key, data))

type NoCasStore = ref object of LocalObjectStore

method supportsConditionalSwitch(s: NoCasStore): bool = false

suite "§2.1a — the switch is a compare-and-swap on what the served-pointer check read":
  var noLease = defaultOptions()
  noLease.takeLease = false

  proc genAt(dir, generation: string, extra: seq[int]) =
    discard generate(DemoConfig(outDir: dir, seed: seed, traceFixturePath: fixture,
      traceSourcesDir: sourcesDir, generation: generation, extraBlocks: extra))

  test "two interleaved publishes on one origin: the second switch fails":
    let first = tmp("cas-first")
    genAt(first, "1", @[])
    let mine = tmp("cas-mine")
    genAt(mine, "2", @[103])
    let theirs = tmp("cas-theirs")
    genAt(theirs, "3", @[103, 104])
    let dir = tmp("cas-store")
    let store = InterleavingStore(root: dir)
    discard publishTree(store, first, noLease)
    store.interleave = proc () =
      discard publishTree(newLocalObjectStore(dir), theirs, noLease)
    var said = ""
    try:
      discard publishTree(store, mine, noLease)
    except PublishError as e:
      said = e.msg
    check "conditional switch lost" in said
    # The publish that switched first is the one served; it was not overwritten.
    check readSyncState(store, DemoChain).generation == "3"

  test "CONTROL: the same publish with no interleaving switches":
    let first = tmp("cas-ctl-first")
    genAt(first, "1", @[])
    let mine = tmp("cas-ctl-mine")
    genAt(mine, "2", @[103])
    let store = InterleavingStore(root: tmp("cas-ctl-store"))
    discard publishTree(store, first, noLease)
    let res = publishTree(store, mine, noLease)
    check res[0].pointerFlipped
    check readSyncState(store, DemoChain).generation == "2"

  test "a concurrent publish that rewrites a source pointer after the switch fails the re-verify":
    # Theirs is the same generation with one class's pointer turned into a
    # withdrawal: a conflicting decision about one served pointer. It writes its
    # objects after ours switched, and stops before its own switch.
    let first = tmp("rv-first")
    genAt(first, "1", @[])
    let mine = tmp("rv-mine")
    genAt(mine, "2", @[103])
    let theirs = tmp("rv-theirs")
    copyDir(mine, theirs)
    var cls = ""
    for p in walkDirRec(theirs / "src" / DemoChain):
      if p.endsWith("/current.json"):
        cls = p.parentDir.extractFilename
        writeFile(p, pretty(withdrawalPointer(DemoChain, cls)) & "\n")
        break
    check cls.len > 0
    let dir = tmp("rv-store")
    let store = InterleavingStore(root: dir)
    discard publishTree(store, first, noLease)
    var halted = noLease
    halted.haltBeforePointer = true
    store.afterSwitch = proc () =
      discard publishTree(newLocalObjectStore(dir), theirs, halted)
    var said = ""
    var rerun = false
    try:
      discard publishTree(store, mine, noLease)
    except PublishRaceError as e:
      said = e.msg
      rerun = true
    except PublishError as e:
      said = e.msg
    # By name, with what it wrote and what it found, and as the re-run status.
    check rerun and ExitPublishRaced == 4
    check "concurrent publish changed source pointer" in said and ("class " & cls) in said and
          "this publish wrote" in said and "the origin serves" in said
    # Theirs did not switch, and its own switch would now fail: it read nothing
    # newer than generation 1 and the origin serves 2.
    check readSyncState(store, DemoChain).generation == "2"
    var lost = ""
    try:
      discard publishTree(newLocalObjectStore(dir), theirs, noLease)
    except PublishError as e:
      lost = e.msg
    check lost.len == 0 or "conditional switch lost" in lost or
          "concurrent publish" in lost

  test "a concurrent publish that re-admits a class this one withdrew: the withdrawal is served again":
    # Mine withdraws one class; theirs (the same generation as written) admits it,
    # and writes its objects after mine switched.
    let first = tmp("rw-first")
    genAt(first, "1", @[])
    let theirs = tmp("rw-theirs")
    genAt(theirs, "2", @[103])
    let mine = tmp("rw-mine")
    copyDir(theirs, mine)
    var cls = ""
    for p in walkDirRec(mine / "src" / DemoChain):
      if p.endsWith("/current.json"):
        cls = p.parentDir.extractFilename
        writeFile(p, pretty(withdrawalPointer(DemoChain, cls)) & "\n")
        break
    check cls.len > 0
    let dir = tmp("rw-store")
    let store = InterleavingStore(root: dir)
    discard publishTree(store, first, noLease)
    var halted = noLease
    halted.haltBeforePointer = true
    store.afterSwitch = proc () =
      discard publishTree(newLocalObjectStore(dir), theirs, halted)
    # Mine withdraws a class generation 1 showed: a drop, which the reviewed
    # allow-list has to name for the switch to happen at all.
    var mineOpts = noLease
    mineOpts.dropsAllowList = allowListFor(tmp("rw-allow"), [cls])
    var said = ""
    try:
      discard publishTree(store, mine, mineOpts)
    except PublishRaceError as e:
      said = e.msg
    check ("class " & cls) in said and "the withdrawal was written again" in said
    let served = parseJson(store.get(sourcePointerPath(DemoChain, cls)).data)
    check served == withdrawalPointer(DemoChain, cls)

  test "an origin that cannot switch conditionally is refused, and nothing is written":
    let tree = tmp("nocas-tree")
    genGen1(tree, seed)
    let dir = tmp("nocas-store")
    let store = NoCasStore(root: dir)
    var said = ""
    try:
      discard publishTree(store, tree, noLease)
    except PublishError as e:
      said = e.msg
    check "cannot switch" in said and "refusing to publish" in said
    var written = 0
    for _ in walkDirRec(dir): inc written
    check written == 0

  test "a malformed served pointer fails the check, and the chain is not switched":
    let tree = tmp("check-tree")
    genGen1(tree, seed)
    let store = newLocalObjectStore(tmp("check-store"))
    let cls = "0x" & repeat("c4", 32)
    let key = sourcePointerPath(DemoChain, cls)
    store.put(key, $(%*{"chain": DemoChain, "codeHash": cls,
                        "sourceBundleId": "sha1:" & repeat("ab", 20)}))
    var said = ""
    try:
      discard publishTree(store, tree, noLease)
    except PublishError as e:
      said = e.msg
    check key in said and "deploy-time check" in said
    check not readSyncState(store, DemoChain).present

suite "§2.5 R6 — a tree addressing its traces under another traceSchema is refused":
  test "the pure check: same, missing on either side, and different (naming both)":
    let a = %*{"chains": {"x": {"traceSchema": "ctfs/v6"}}}
    let b = %*{"chains": {"x": {"traceSchema": "ctfs/v4"}}}
    let none = %*{"chains": {"x": {}}}
    check traceSchemaConflict(a, a, "x") == ""
    check traceSchemaConflict(a, none, "x") == "" and traceSchemaConflict(none, a, "x") == ""
    let why = traceSchemaConflict(a, b, "x")
    check why.startsWith("R6:") and "'ctfs/v6'" in why and "'ctfs/v4'" in why

  let tree = tmp("r6-tree")
  genGen1(tree, seed)
  test "vacuity: the tree carries traces and its registry states a traceSchema":
    var traces = 0
    for f in walkDirRec(tree / "t"): inc traces
    check traces > 0
    check parseJson(readFile(tree / regRel))["chains"][DemoChain]["traceSchema"].getStr.len > 0

  proc storeWithSchema(name, schema: string): LocalObjectStore =
    result = newLocalObjectStore(tmp(name))
    var reg = parseJson(readFile(tree / regRel))
    reg["chains"][DemoChain]["traceSchema"] = %schema
    result.put(regRel, pretty(reg))

  test "a stored row on another schema REFUSES the publish, merged or not, and writes no registry":
    for merged in [true, false]:
      let store = storeWithSchema("r6-store-" & $merged, "ctfs/v4")
      let before = store.get(regRel).data
      var msg = ""
      try:
        discard publishTree(store, tree, (if merged: mergedOpts(tree) else: defaultOptions()))
      except PublishError as e:
        msg = e.msg
      check msg.startsWith("R6:") and "'ctfs/v4'" in msg
      check store.get(regRel).data == before

  test "FAIL CLOSED: a stored registry the store did not answer for refuses, naming the key":
    var msg = ""
    try:
      assertTraceSchemaAgreesWithStore(StubStore(outcome: foUnreadable, body: ""), tree, DemoChain, @["t/a/b/c/trace.ct"])
    except PublishError as e:
      msg = e.msg
    check msg.startsWith("R6: cannot read") and regRel in msg

  test "FAIL CLOSED: a stored registry that does not parse refuses":
    expect PublishError:
      assertTraceSchemaAgreesWithStore(StubStore(outcome: foFound, body: "{ not json"), tree, DemoChain, @["t/a/b/c/trace.ct"])

  test "CONTROL: an ABSENT stored registry has nothing to disagree with":
    assertTraceSchemaAgreesWithStore(StubStore(outcome: foAbsent, body: ""), tree, DemoChain, @["t/a/b/c/trace.ct"])
    check true

  test "CONTROL: the same publish over a stored row on the tree's own schema goes through":
    let schema = parseJson(readFile(tree / regRel))["chains"][DemoChain]["traceSchema"].getStr
    let store = storeWithSchema("r6-store-same", schema)
    let res = publishTree(store, tree, mergedOpts(tree))[0]
    check res.pointerFlipped

suite "a BLOCK object is superseded when its content changes; other content keeps skip-if-present":
  let tree = tmp("blockgrow-tree")
  genGen1(tree, seed)
  let dest = tmp("blockgrow-store")
  let store = newLocalObjectStore(dest)
  discard publishTree(store, tree, defaultOptions())
  var blockKey, txKey = ""
  for f in walkDirRec(tree / "d" / DemoChain / "block"):
    blockKey = f.relativePath(tree).replace('\\', '/'); break
  for f in walkDirRec(tree / "d" / DemoChain / "tx"):
    txKey = f.relativePath(tree).replace('\\', '/'); break

  test "vacuity: the tree has a block object and a tx object, both published":
    check blockKey.len > 0 and txKey.len > 0
    check store.exists(blockKey) and store.exists(txKey)

  test "a block object whose transaction list GREW is rewritten by a plain publish (no --refresh)":
    var b = parseJson(readFile(tree / blockKey))
    b["transactions"] = %(b{"transactions"}.getElems & @[%"0x00000000000000000000000000000000000000000000000000000000000000ab"])
    writeFile(tree / blockKey, $b)
    let res = publishTree(store, tree, defaultOptions())[0]
    check blockKey in res.contentRefreshed
    check store.get(blockKey).data == readFile(tree / blockKey)

  test "an UNCHANGED block object is not rewritten":
    let res = publishTree(store, tree, defaultOptions())[0]
    check blockKey notin res.contentRefreshed and blockKey notin res.contentUploaded

  test "CONTROL: another content class (a tx object) that changed keeps skip-if-present without --refresh":
    let before = store.get(txKey).data
    writeFile(tree / txKey, readFile(tree / txKey) & " ")
    let res = publishTree(store, tree, defaultOptions())[0]
    check txKey notin res.contentRefreshed
    check store.get(txKey).data == before

suite "a block object is recognised by its EXACT key shape, and is never uploaded as immutable":
  test "the exact shape d/{chain}/block/{hash}.json, and look-alikes that are not":
    check supersedableKey("d/aztec/block/0xab.json")
    check not supersedableKey("d/aztec/blocks/0xab.json")
    check not supersedableKey("d/aztec/x/block/0xab.json")
    check not supersedableKey("t/ab/cd/block/0xab.json")
    check not supersedableKey("d/aztec/block/0xab.ct")
    check not supersedableKey("d//block/0xab.json")
    check not supersedableKey("xd/aztec/block/0xab.json")

  test "a trace record d/{chain}/ts/{version}/{shard}/{id}.json, and look-alikes that are not":
    check supersedableKey("d/aztec/ts/1/17c9/0x17c9.json")
    check supersedableKey("d/aztec/ts/2-0123456789ab/17c9/0x17c9.json")
    check not supersedableKey("d/aztec/ts/1/0x17c9.json")          # no shard
    check not supersedableKey("d/aztec/ts/1/17c9/x/0x17c9.json")   # one segment too many
    check not supersedableKey("d/aztec/ts//17c9/0x17c9.json")      # no version
    check supersedableKey("d/aztec/tx/17c9/0x17c9.json")           # a transaction's facts, the same
    check not supersedableKey("d/aztec/tx/0x17c9.json")
    check not supersedableKey("d/aztec/tx/17c9/x/0x17c9.json")
    check not supersedableKey("d/aztec/g/g1/txstate/e1.json")
    check not supersedableKey("t/aztec/ts/1/17c9/0x17c9.json")

  test "a differing trace record is superseded only under --pointer-cas; a block object always":
    var o = defaultOptions()
    check not supersedes("d/aztec/ts/1/17c9/0x17c9.json", o)
    check supersedes("d/aztec/block/0xab.json", o)
    o.pointerCas = true
    check supersedes("d/aztec/ts/1/17c9/0x17c9.json", o)
    check supersedes("d/aztec/tx/17c9/0x17c9.json", o)
    o.pointerCas = false
    check not supersedes("d/aztec/tx/17c9/0x17c9.json", o)

  test "a trace record keeps the edge's immutable rule: the header guard is for block objects":
    check immutableCacheProblem("d/aztec/ts/1/17c9/0x17c9.json", "public, max-age=31536000, immutable") == ""

  test "the guard refuses an immutable or long-lived header on a block object, and only there":
    check immutableCacheProblem("d/aztec/block/0xab.json", "public, max-age=31536000, immutable").len > 0
    check immutableCacheProblem("d/aztec/block/0xab.json", "public, s-maxage=86400").len > 0
    check immutableCacheProblem("d/aztec/block/0xab.json", "public, max-age=60").len == 0
    check immutableCacheProblem("d/aztec/block/0xab.json", "").len == 0
    check immutableCacheProblem("d/aztec/tx/ab/0xab.json", "public, max-age=31536000, immutable").len == 0

  test "the publisher's own header for a block object passes the guard (none is set)":
    check immutableCacheProblem("d/aztec/block/0xab.json", cacheControlFor("d/aztec/block/0xab.json")).len == 0
    check cacheControlFor("d/aztec/block/0xab.json") == ""

  test "a full publish writes no Cache-Control rule for any block object":
    let tree = tmp("nocache-tree")
    genGen1(tree, seed)
    let dest = tmp("nocache-store")
    discard publishTree(newLocalObjectStore(dest), tree, defaultOptions())
    let hp = dest / "_headers"
    let rules = if fileExists(hp): readFile(hp) else: ""
    check rules.len > 0
    check ("/d/" & DemoChain & "/block/") notin rules

# ---------------------------------------------------------------------------
# S1-S6: the sitemap index is a merged pointer (Publishing-And-Caching §2.5)
# ---------------------------------------------------------------------------

proc urlset(urls: seq[string]): string =
  result = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n"
  for u in urls: result.add "  <url><loc>" & u & "</loc></url>\n"
  result.add "</urlset>\n"

proc partTree(name: string, parts: openArray[(string, seq[string])]): string =
  result = tmp(name)
  for (k, urls) in parts:
    createDir(parentDir(result / k))
    writeFile(result / k, urlset(urls))

suite "S1-S6 — the sitemap index is merged from the store, never taken from one tree":
  test "a one-chain publish names BOTH chains' parts (S2), each present in the store (S4)":
    let store = newLocalObjectStore(tmp("sm-store-a"))
    store.put("sitemap/aztec/e0.xml", urlset(@["https://blocktracer.org/aztec/block/0x1"]))
    let tree = partTree("sm-tree-a", [("sitemap/aztec-testnet/e0.xml", @["https://blocktracer.org/aztec-testnet/block/0x2"]),
                                      ("sitemap/site.xml", @["https://blocktracer.org/"])])
    for k in ["sitemap/aztec-testnet/e0.xml", "sitemap/site.xml"]: store.put(k, readFile(tree / k))
    var res: PublishResult
    mergeSitemapIndexUnderLease(store, tree, @["sitemap/aztec-testnet/e0.xml", "sitemap/site.xml"], "w", res)
    let (idx, outcome) = store.fetch("sitemap.xml")
    check outcome == foFound
    check "<sitemapindex" in idx
    check sitemapLocs(idx) == @["https://blocktracer.org/sitemap/aztec-testnet/e0.xml",
                                "https://blocktracer.org/sitemap/aztec/e0.xml",
                                "https://blocktracer.org/sitemap/site.xml"]
    check res.sitemapIndexParts == 3 and res.sitemapIndexWritten
    for loc in sitemapLocs(idx):
      check store.fetch(loc["https://blocktracer.org/".len .. ^1]).outcome == foFound

  test "a stale single-urlset sitemap.xml is replaced by the index (S5)":
    let store = newLocalObjectStore(tmp("sm-store-b"))
    store.put("sitemap.xml", urlset(@["https://blocktracer.org/aztec/block/0xold"]))
    let tree = partTree("sm-tree-b", [("sitemap/aztec/lists.xml", @["https://blocktracer.org/aztec"])])
    store.put("sitemap/aztec/lists.xml", readFile(tree / "sitemap/aztec/lists.xml"))
    var res: PublishResult
    mergeSitemapIndexUnderLease(store, tree, @["sitemap/aztec/lists.xml"], "w", res)
    check res.sitemapLegacyReplaced
    check sitemapLocs(store.fetch("sitemap.xml").data) == @["https://blocktracer.org/sitemap/aztec/lists.xml"]

  test "a part the stored index names but the store lost is REFUSED, never dropped (S3)":
    let store = newLocalObjectStore(tmp("sm-store-c"))
    store.put("sitemap.xml", sitemapIndexXml("https://blocktracer.org", @["sitemap/aztec/e0.xml", "sitemap/aztec/e1.xml"]))
    store.put("sitemap/aztec/e0.xml", urlset(@["https://blocktracer.org/aztec/block/0x1"]))
    let tree = partTree("sm-tree-c", [("sitemap/aztec/e0.xml", @["https://blocktracer.org/aztec/block/0x1"])])
    var res: PublishResult
    expect PublishError:
      mergeSitemapIndexUnderLease(store, tree, @["sitemap/aztec/e0.xml"], "w", res)
    check not res.sitemapIndexWritten

  test "a part this publish uploaded but the store does not list is REFUSED (S4)":
    let store = newLocalObjectStore(tmp("sm-store-d"))
    let tree = partTree("sm-tree-d", [("sitemap/aztec/e0.xml", @["https://blocktracer.org/aztec/block/0x1"])])
    var res: PublishResult
    expect PublishError:
      mergeSitemapIndexUnderLease(store, tree, @["sitemap/aztec/e0.xml"], "w", res)

  test "an unchanged index is not rewritten (S6)":
    let store = newLocalObjectStore(tmp("sm-store-e"))
    let tree = partTree("sm-tree-e", [("sitemap/aztec/e0.xml", @["https://blocktracer.org/aztec/block/0x1"])])
    store.put("sitemap/aztec/e0.xml", readFile(tree / "sitemap/aztec/e0.xml"))
    var r1, r2: PublishResult
    mergeSitemapIndexUnderLease(store, tree, @["sitemap/aztec/e0.xml"], "w", r1)
    mergeSitemapIndexUnderLease(store, tree, @["sitemap/aztec/e0.xml"], "w", r2)
    check r1.sitemapIndexWritten and not r2.sitemapIndexWritten

  test "the merge takes the registry lease, and refuses while another writer holds it (S2)":
    let store = newLocalObjectStore(tmp("sm-store-f"))
    let tree = partTree("sm-tree-f", [("sitemap/aztec/e0.xml", @["https://blocktracer.org/aztec/block/0x1"])])
    store.put("sitemap/aztec/e0.xml", readFile(tree / "sitemap/aztec/e0.xml"))
    check store.putIfAbsent(leaseKey(registryLeaseName), "someone-else\n")
    var res: PublishResult
    expect PublishError:
      mergeSitemapIndexUnderLease(store, tree, @["sitemap/aztec/e0.xml"], "w", res)
    check store.fetch("sitemap.xml").outcome == foAbsent

  test "a part over the protocol's 50,000 URLs is refused before anything is written (S1)":
    var urls: seq[string]
    for i in 0 .. 50_000: urls.add "https://blocktracer.org/aztec/block/0x" & $i
    check sitemapPartProblem("sitemap/aztec/e0.xml", urlset(urls)).len > 0
    check sitemapPartProblem("sitemap/aztec/e0.xml", urlset(urls[0 ..< 50_000])).len == 0

  test "a full publish never uploads the tree's own sitemap.xml, and writes the merged index":
    let tree = tmp("sm-full-tree")
    genGen1(tree, seed)
    writeFile(tree / "sitemap.xml", urlset(@["https://blocktracer.org/ONE-TREE-ONLY"]))
    createDir(tree / "sitemap" / "demo")
    writeFile(tree / "sitemap" / "demo" / "lists.xml", urlset(@["https://blocktracer.org/demo"]))
    let dest = tmp("sm-full-store")
    let store = newLocalObjectStore(dest)
    store.put("sitemap/other/e0.xml", urlset(@["https://blocktracer.org/other/block/0x9"]))
    discard publishTree(store, tree, defaultOptions())
    let idx = store.fetch("sitemap.xml").data
    check "ONE-TREE-ONLY" notin idx
    check sitemapLocs(idx) == @["https://blocktracer.org/sitemap/demo/lists.xml",
                                "https://blocktracer.org/sitemap/other/e0.xml"]
    check store.fetch("sitemap/demo/lists.xml").outcome == foFound

  test "a sitemap part is rewritten when it grows (a pointer, not skip-if-present)":
    check strategyOf(classOf("sitemap/aztec/e5.xml")) == stUnconditional
    check strategyOf(classOf("sitemap/site.xml")) == stUnconditional

suite "S1/S7/S8/S9 — limits, a deferred merge, the operator's forget step, short cache":
  test "a part over 50 MB is refused, whatever its URL count (S1)":
    let big = urlset(@["https://blocktracer.org/aztec"]) & repeat(' ', sitemapPartMaxBytes)
    check sitemapPartProblem("sitemap/aztec/lists.xml", big).len > 0
    check "bytes" in sitemapPartProblem("sitemap/aztec/lists.xml", big)

  test "a busy lease DEFERS the merge after the flip: the chain still publishes (S7)":
    let tree = tmp("s7-tree")
    genGen1(tree, seed)
    createDir(tree / "sitemap" / "demo")
    writeFile(tree / "sitemap" / "demo" / "lists.xml", urlset(@["https://blocktracer.org/demo"]))
    let store = newLocalObjectStore(tmp("s7-store"))
    check store.putIfAbsent(leaseKey(registryLeaseName), "someone-else\n")
    let results = publishTree(store, tree, defaultOptions())
    check results.len > 0
    check results.anyIt(it.sitemapIndexDeferred.len > 0)
    check results.allIt(it.publishedGeneration.len > 0)          # the pointer flipped regardless
    check store.fetch("sitemap.xml").outcome == foAbsent           # the index waits for the next tick
    check store.fetch(leaseKey(registryLeaseName)).data == "someone-else\n"   # never taken over

  test "the lease is released after a refused merge (S2), and the next tick merges":
    let store = newLocalObjectStore(tmp("s7b-store"))
    store.put("sitemap.xml", sitemapIndexXml("https://blocktracer.org", @["sitemap/aztec/e0.xml"]))
    let tree = partTree("s7b-tree", [("sitemap/aztec/e1.xml", @["https://blocktracer.org/aztec/block/0x1"])])
    store.put("sitemap/aztec/e1.xml", readFile(tree / "sitemap/aztec/e1.xml"))
    var res: PublishResult
    mergeSitemapIndexAfterFlip(store, tree, @["sitemap/aztec/e1.xml"], "w", res, tries = 1)
    check res.sitemapIndexDeferred.len > 0                         # e0 is named and lost: S3
    check store.fetch(leaseKey(registryLeaseName)).outcome == foAbsent

  test "the operator's FORGET step unblocks a lost part, and is recorded (S8)":
    let store = newLocalObjectStore(tmp("s8-store"))
    store.put("sitemap.xml", sitemapIndexXml("https://blocktracer.org", @["sitemap/aztec/e0.xml", "sitemap/aztec/e1.xml"]))
    let tree = partTree("s8-tree", [("sitemap/aztec/e1.xml", @["https://blocktracer.org/aztec/block/0x1"])])
    store.put("sitemap/aztec/e1.xml", readFile(tree / "sitemap/aztec/e1.xml"))
    forgetSitemapPart(store, "sitemap/aztec/e0.xml", "lost in the 2026-12 bucket incident", "operator")
    let tomb = parseJson(store.fetch("sitemap/_forgotten/sitemap/aztec/e0.xml.json").data)
    check tomb["reason"].getStr == "lost in the 2026-12 bucket incident" and tomb["writer"].getStr == "operator"
    var res: PublishResult
    mergeSitemapIndexUnderLease(store, tree, @["sitemap/aztec/e1.xml"], "w", res)
    check sitemapLocs(store.fetch("sitemap.xml").data) == @["https://blocktracer.org/sitemap/aztec/e1.xml"]

  test "a demoted chain's parts, still stored, are left out once forgotten (S8)":
    let store = newLocalObjectStore(tmp("s8b-store"))
    store.put("sitemap/gone/e0.xml", urlset(@["https://blocktracer.org/gone/block/0x9"]))
    let tree = partTree("s8b-tree", [("sitemap/aztec/e0.xml", @["https://blocktracer.org/aztec/block/0x1"])])
    store.put("sitemap/aztec/e0.xml", readFile(tree / "sitemap/aztec/e0.xml"))
    forgetSitemapPart(store, "sitemap/gone/e0.xml", "chain demoted", "operator")
    var res: PublishResult
    mergeSitemapIndexUnderLease(store, tree, @["sitemap/aztec/e0.xml"], "w", res)
    check sitemapLocs(store.fetch("sitemap.xml").data) == @["https://blocktracer.org/sitemap/aztec/e0.xml"]

  test "forget refuses a key that is not a part, and a missing reason (S8)":
    let store = newLocalObjectStore(tmp("s8c-store"))
    expect PublishError: forgetSitemapPart(store, "d/aztec/current.json", "x", "op")
    expect PublishError: forgetSitemapPart(store, "sitemap/../d/x.xml", "x", "op")
    expect PublishError: forgetSitemapPart(store, "sitemap/aztec/e0.xml", "  ", "op")

  test "sitemap.xml and every part are uploaded with the short, mutable Cache-Control (S9)":
    let tree = tmp("s9-tree")
    genGen1(tree, seed)
    createDir(tree / "sitemap" / "demo")
    writeFile(tree / "sitemap" / "demo" / "lists.xml", urlset(@["https://blocktracer.org/demo"]))
    let dest = tmp("s9-store")
    discard publishTree(newLocalObjectStore(dest), tree, defaultOptions())
    let rules = readFile(dest / "_headers")
    for k in ["/sitemap.xml", "/sitemap/demo/lists.xml"]:
      let i = rules.find(k & "\n")
      check i >= 0
      check rules[i .. min(rules.high, i + 160)].contains("Cache-Control: " & sitemapCacheControl)
    check "immutable" notin sitemapCacheControl

suite "after the merge, cacheControlFor keeps BOTH rules":
  test "block objects: no Cache-Control, and the guard still refuses immutable or over 1 h":
    check cacheControlFor("d/aztec/block/0xab.json") == ""
    check immutableCacheProblem("d/aztec/block/0xab.json", cacheControlFor("d/aztec/block/0xab.json")) == ""
    check immutableCacheProblem("d/aztec/block/0xab.json", "public, max-age=31536000, immutable").len > 0
    check immutableCacheProblem("d/aztec/block/0xab.json", "public, s-maxage=86400").len > 0
  test "sitemaps: the short, mutable Cache-Control, which the block guard does not touch":
    check cacheControlFor("sitemap.xml") == sitemapCacheControl
    check cacheControlFor("sitemap/aztec/e0.xml") == sitemapCacheControl
    check "immutable" notin sitemapCacheControl
    check immutableCacheProblem("sitemap/aztec/e0.xml", cacheControlFor("sitemap/aztec/e0.xml")) == ""

suite "§4 — a mutable object carries its Cache-Control, in the request that writes it":
  # The values are Publishing-And-Caching §4's, spelled out here and not taken from the code.
  const pointerCc = "public, max-age=0, s-maxage=5, stale-while-revalidate=60"
  const sourceCc = "public, max-age=60, s-maxage=60, stale-while-revalidate=3600"
  const shortCc = "public, max-age=300, stale-while-revalidate=86400"
  const pageCc = "public, max-age=60, stale-while-revalidate=600"
  const rows = {
    "d/aztec/current.json": pointerCc, "idx/hash/current.json": pointerCc,
    "idx/aztec/names/current.json": pointerCc, "idx/hash/meta.json": pointerCc,
    "src/aztec/0xab/current.json": sourceCc,
    "d/aztec/labels/ab.json": shortCc, "registry/chains.v1.json": shortCc,
    "sitemap.xml": shortCc, "sitemap/aztec/e0.xml": shortCc,
    "index.html": pageCc, "aztec/index.html": pageCc, "aztec/tx/0xab/debug/index.html": pageCc}
  const noRow = ["d/aztec/tx/ab/0xab.json", "d/aztec/block/0xab.json", "d/aztec/ts/1/ab/0xab.json",
    "d/aztec/g/g1/root.json", "d/aztec/g/g1/addr/ab/0xab.json",
    "d/aztec/g/current.json", "src/aztec/0xab/0xcd.json", "idx/hash/1/d-g1/ab.bin",
    "t/ab/cd/x/trace.ct", "t/ab/cd/x/manifest.json", "t/ab/index.html", "assets/a.js", "_a/0.js",
    "robots.txt", "_leases/aztec.lock", "sitemap", "nothing/of/ours.json", ""]

  test "every mutable row of the table has its value, and a key without a row has none":
    for (key, value) in rows:
      checkpoint key
      check cacheControlFor(key) == value
      check "immutable" notin value
    for key in noRow:
      checkpoint key
      check cacheControlFor(key) == ""

  test "a release asset is kept for a year only when its name carries its content hash":
    for key in ["_a/20204154da48a25b.css", "_a/84dab0ef233bd1bc.js", "_a/89e8aacdf9bc1396/worker.js",
                "_a/89e8aacdf9bc1396/pkg/db_backend.js", "_a/89e8aacdf9bc1396/pkg/db_backend_bg.wasm"]:
      checkpoint key
      check cacheControlFor(key) == "public, max-age=31536000, immutable"
      check strategyOf(classOf(key)) == stKeyExistence
      check not supersedableKey(key)
    # Too short, too long, not hex, upper case, no ending, a hash that is not the name, a path
    # that leads elsewhere, and the addresses whose bytes change with a release.
    for key in ["_a/0.js", "_a/20204154da48a25.css", "_a/20204154da48a25b0.css", "_a/20204154da48a25g.css",
                "_a/20204154DA48A25B.css", "_a/20204154da48a25b", "_a/20204154da48a25b.",
                "_a/app.20204154da48a25b.js", "_a/89e8aacdf9bc139/worker.js",
                "_a/89e8aacdf9bc13960/worker.js", "_a/engine/worker.js", "_a/89e8aacdf9bc1396/",
                "_a/89e8aacdf9bc1396/../worker.js", "_a", "_a/", "x/_a/20204154da48a25b.css",
                "assets/20204154da48a25b.js", "assets/hydrate.js", "replay-engine/worker.js"]:
      checkpoint key
      check cacheControlFor(key) == ""

  test "an address segment is kept for a year only when its name carries its content hash":
    const digest = "0123456789abcdef0123456789abcdef"
    for name in ["1-1-" & digest, "79889-79889-" & digest]:
      checkpoint name
      check cacheControlFor("d/aztec/seg/ab/0xab/" & name & ".json") == "public, max-age=31536000, immutable"
    # An older name, and names that only look like the new form: too short, too long, not hex,
    # and a hash without a range.
    for name in ["1-1", "1-2", "1-1-" & digest[1 .. ^1], "1-1-" & digest & "0",
                 "1-1-" & digest[0 .. ^2] & "g", "1-1-" & digest.toUpperAscii, "1-" & digest]:
      checkpoint name
      check cacheControlFor("d/aztec/seg/ab/0xab/" & name & ".json") == shortCc
    check strategyOf(classOf("d/aztec/seg/ab/0xab/1-1-" & digest & ".json")) == stKeyExistence
    check not supersedableKey("d/aztec/seg/ab/0xab/1-1-" & digest & ".json")

  test "each way to write an object to the bucket names the header in its own request":
    let dir = tmp("cc-aws")
    let log = dir / "calls"
    writeFile(dir / "aws", """#!/usr/bin/env bash
printf '%s\t' "$@" >> """" & log & """"
if [ "$1 $2 $3" = "s3 cp -" ]; then cat > /dev/null; fi
if [ "$1 $2" = "s3 cp" ] && [ "$3" != "-" ]; then (cd "$3" && find . -type f | sort | tr '\n' ' ') >> """" & log & """"; fi
echo >> """" & log & """"
""")
    setFilePermissions(dir / "aws", {fpUserRead, fpUserWrite, fpUserExec})
    let s = newS3ObjectStore("b", awsBin = dir / "aws")
    proc sent(write: proc ()): seq[string] =
      writeFile(log, "")
      write()
      readFile(log).strip(leading = false, chars = {'\n'}).splitLines
    let key = "d/aztec/current.json"
    let wanted = "\t--cache-control\t" & pointerCc & "\t"
    for call in [sent(proc () = s.put(key, "{}")),
                 sent(proc () = discard s.putIfAbsent(key, "{}")),
                 sent(proc () = discard s.putIfMatch(key, "{}", "e"))]:
      check call.len == 1
      check wanted in call[0]
    for call in [sent(proc () = s.put("robots.txt", "x")),
                 sent(proc () = discard s.putIfAbsent("_leases/aztec.lock", "x")),
                 sent(proc () = discard s.putIfMatch("robots.txt", "x", "e"))]:
      check call.len == 1
      check "--cache-control" notin call[0]
    # One batch: each object is in the call that names its own header, or in the one without.
    writeFile(dir / "body", "x")
    var items: seq[BulkItem]
    for k in ["aztec/index.html", "aztec/blocks/index.html", "registry/chains.v1.json",
              "d/aztec/block/0xab.json", "_a/89e8aacdf9bc1396/worker.js"]: items.add BulkItem(key: k, srcPath: dir / "body")
    items.add BulkItem(key: "t/ab/cd/x/manifest.json", srcPath: dir / "body", createOnly: true)
    let calls = sent(proc () = s.putMany(items))
    check calls.len == 5
    for (key, value) in {"./aztec/index.html": pageCc, "./aztec/blocks/index.html": pageCc,
                         "./registry/chains.v1.json": shortCc, "./d/aztec/block/0xab.json": "",
                         "./_a/89e8aacdf9bc1396/worker.js": "public, max-age=31536000, immutable",
                         "t/ab/cd/x/manifest.json": ""}:
      checkpoint key
      let mine = calls.filterIt(key in it)
      check mine.len == 1
      if value.len > 0: check ("\t--cache-control\t" & value & "\t") in mine[0]
      else: check "--cache-control" notin mine[0]

  test "an object that was there already leaves no rule in `_headers`":
    let dir = tmp("cc-there")
    writeFile(dir / "body", "x")
    let s = newLocalObjectStore(dir / "store")
    let key = "t/ab/cd/x/trace.ct"
    let item = @[BulkItem(key: key, srcPath: dir / "body", contentEncoding: "br", createOnly: true)]
    createDir((dir / "store" / key).parentDir)
    writeFile(dir / "store" / key, "older")
    expect CatchableError: s.putMany(item)
    check not fileExists(dir / "store" / "_headers")
    removeFile(dir / "store" / key)
    s.putMany(item)                                    # control: written, so it has its rule
    check ("/" & key & "\n  Content-Encoding: br\n") == readFile(dir / "store" / "_headers")

  test "a publish sends it for the pointer, for a new page and for a page written again":
    let one = tmp("cc-tree1")
    let two = tmp("cc-tree2")
    genGen1(one, seed)
    genGen2(two, seed)
    let dest = tmp("cc-store")
    proc rules(): string = (if fileExists(dest / "_headers"): readFile(dest / "_headers") else: "")
    proc rule(key, value: string): string = "/" & key & "\n  Cache-Control: " & value & "\n"
    discard publishTree(newLocalObjectStore(dest), one, defaultOptions())
    var again = ""                                     # an entity page both trees hold
    for f in walkDirRec(one / DemoChain / "block", relative = true):
      if fileExists(two / DemoChain / "block" / f): again = DemoChain & "/block/" & f.replace('\\', '/')
    check again.endsWith("/index.html")
    check rule("d/" & DemoChain & "/current.json", pointerCc) in rules()
    check rule(again, pageCc) in rules()
    check rule("index.html", pageCc) in rules()
    check ("/d/" & DemoChain & "/block/") notin rules()
    # A page the store already holds is written after the pointer, by another batch.
    removeFile(dest / "_headers")
    var opts = defaultOptions()
    opts.overwritePages = @[again]
    let res = publishTree(newLocalObjectStore(dest), two, opts)[0]
    check again in res.pagesRewritten
    check rule(again, pageCc) in rules()
    check rule("d/" & DemoChain & "/current.json", pointerCc) in rules()
    check rules().count("/" & again & "\n") == 1

suite "SEC-962 — the container scan: no switch without a passing verdict for exactly this generation":
  # Every arm calls `publisher.publishTree` itself (not the stand-in above) with the
  # verdict it builds: `unscannedVerdictJson` gives the well-formed passing document
  # for the tree as it is, and each arm changes the one thing it is about.
  proc verdictFile(name: string, doc: JsonNode): string =
    result = tmp(name) / "verdict.json"
    writeFile(result, pretty(doc) & "\n")

  proc attempt(tree, storeDir: string, opts: PublishOptions):
      tuple[said: string, store: ObjectStore] =
    let store = newLocalObjectStore(storeDir)
    var o = opts
    o.takeLease = false
    try:
      discard publisher.publishTree(store, tree, o)
    except PublishError as e:
      result.said = e.msg
    result.store = store

  proc withVerdict(path: string): PublishOptions =
    result = defaultOptions()
    result.containerScanVerdict = path

  let tree = tmp("scan-tree")
  genGen1(tree, seed)
  var ctKeys: seq[string]
  for p in walkDirRec(tree, relative = true):
    if p.endsWith(".ct"): ctKeys.add p
  let ct = (if ctKeys.len > 0: ctKeys[0] else: "")

  test "vacuity: the generation serves a container, and names generation 1":
    check ctKeys.len > 0
    check parseJson(readFile(tree / "d" / DemoChain / "current.json")){"generation"}.getStr == "1"

  proc failing(name, finding: string): tuple[said: string, store: ObjectStore] =
    var doc = unscannedVerdictJson(tree)
    doc["verdict"] = %"fail"
    doc["findings"] = %*[finding]
    attempt(tree, tmp(name & "-store"), withVerdict(verdictFile(name, doc)))

  test "a container carrying a private-path value (the scan fails it): refused, not switched":
    let finding = DemoChain & ": [private-path] " & ct &
      ": values: a value text matches pattern home-directory"
    let (said, store) = failing("scan-private", finding)
    check "container scan has not passed for generation 1" in said
    check finding in said
    check not readSyncState(store, DemoChain).present

  test "a withheld class's debug data in a container (the scan fails it): refused, not switched":
    let finding = DemoChain & ": [withheld-debug-data] " & ct &
      ": paths: a source path of withheld class 0xab"
    let (said, store) = failing("scan-withheld", finding)
    check finding in said and "did not pass" in said
    check not readSyncState(store, DemoChain).present

  test "an undecodable container (the scan fails it): refused, not switched":
    let finding = DemoChain & ": [container] " & ct & ": container: undecodable: bad magic"
    let (said, store) = failing("scan-undecodable", finding)
    check finding in said
    check not readSyncState(store, DemoChain).present

  test "a private-path value planted in a container AFTER the scan passed: refused, not switched":
    let t = tmp("scan-planted-tree")
    copyDir(tree, t)
    let path = verdictFile("scan-planted", unscannedVerdictJson(t))
    let f = open(t / ct, fmAppend)
    f.write "/home/example-user/project/src/main.nr"
    f.close()
    let (said, store) = attempt(t, tmp("scan-planted-store"), withVerdict(path))
    check ("container " & ct & " differs from the bytes the scan judged") in said
    check not readSyncState(store, DemoChain).present

  test "a container the scan did not judge: refused, not switched":
    var doc = unscannedVerdictJson(tree)
    doc["containers"].delete(ct)
    let (said, store) = attempt(tree, tmp("scan-unjudged-store"),
                                withVerdict(verdictFile("scan-unjudged", doc)))
    check ("container " & ct & ", which this generation serves, was not judged") in said
    check not readSyncState(store, DemoChain).present

  test "a verdict for ANOTHER generation id: refused, not switched":
    var doc = unscannedVerdictJson(tree)
    doc["generations"][DemoChain] = %"0"
    let (said, store) = attempt(tree, tmp("scan-othergen-store"),
                                withVerdict(verdictFile("scan-othergen", doc)))
    check "reached for generation 0 of chain 'demo', not generation 1" in said
    check not readSyncState(store, DemoChain).present

  test "a recent pass is not one: generation 1's verdict does not switch generation 2":
    let storeDir = tmp("scan-recent-store")
    let v1 = verdictFile("scan-recent-v1", unscannedVerdictJson(tree))
    check attempt(tree, storeDir, withVerdict(v1)).said == ""
    let tree2 = tmp("scan-recent-tree2")
    genGen2(tree2, seed)
    let (said, store) = attempt(tree2, storeDir, withVerdict(v1))
    check "reached for generation 1 of chain 'demo', not generation 2" in said
    check readSyncState(store, DemoChain).generation == "1"

  test "a verdict that names no generation of this chain: refused":
    var doc = unscannedVerdictJson(tree)
    doc["generations"] = newJObject()
    let (said, store) = attempt(tree, tmp("scan-nogen-store"),
                                withVerdict(verdictFile("scan-nogen", doc)))
    check "names no generation of chain 'demo'" in said
    check not readSyncState(store, DemoChain).present

  test "MISSING INPUT: no verdict at all refuses, naming the flag":
    let (said, store) = attempt(tree, tmp("scan-none-store"), withVerdict(""))
    check "no container-scan verdict was given (--container-scan-verdict FILE" in said
    check not readSyncState(store, DemoChain).present

  test "MISSING INPUT: an unreadable verdict file refuses, naming it":
    let missing = tmp("scan-gone") / "verdict.json"
    let (said, store) = attempt(tree, tmp("scan-gone-store"), withVerdict(missing))
    check ("the container-scan verdict " & missing & " cannot be read") in said
    check not readSyncState(store, DemoChain).present

  test "MISSING INPUT: a verdict reached without the patterns, or under other ones, refuses":
    var none = unscannedVerdictJson(tree)
    none.delete("privatePathPatternsSha256")
    let a = attempt(tree, tmp("scan-patnone-store"), withVerdict(verdictFile("scan-patnone", none)))
    check "states no private-path patterns" in a.said
    check not readSyncState(a.store, DemoChain).present
    var other = unscannedVerdictJson(tree)
    other["privatePathAllowlistSha256"] = %repeat("0", 64)
    let b = attempt(tree, tmp("scan-allowother-store"),
                    withVerdict(verdictFile("scan-allowother", other)))
    check ("reached under upstream allow-list sha256 " & repeat("0", 64)) in b.said
    check not readSyncState(b.store, DemoChain).present

  test "a verdict from another checker version is refused, naming both":
    var doc = unscannedVerdictJson(tree)
    let mine = doc["checkerVersion"].getStr
    doc["checkerVersion"] = %mine.replace("served-trees/", "served-trees/0")
    let (said, store) = attempt(tree, tmp("scan-otherchecker-store"),
                                withVerdict(verdictFile("scan-otherchecker", doc)))
    check ("the verdict was reached by checker '" & doc["checkerVersion"].getStr & "'") in said
    check ("this publisher accepts only the checker it was built with ('" & mine & "')") in said
    check not readSyncState(store, DemoChain).present

  test "CONTROL: a verdict names exactly the checker this publisher was built with":
    let (patterns, allowlist) = committedScanInputsSha256()
    let want = checkerVersionUnder(patterns, allowlist)
    check unscannedVerdictJson(tree)["checkerVersion"].getStr == want
    check want.startsWith(ServedTreesVersion & "+" & ContainerScanVersion & "+")
    check want.endsWith("+patterns:" & patterns[0 ..< 16] & "+allow:" & allowlist[0 ..< 16] &
      "+display:" & sha256Hex(readFile(currentSourcePath().parentDir.parentDir / "tools" / "chain" /
        "source-display.json"))[0 ..< 16])

  test "a verdict stating pass beside a finding is refused":
    var doc = unscannedVerdictJson(tree)
    doc["findings"] = %*["something"]
    let (said, store) = attempt(tree, tmp("scan-passfind-store"),
                                withVerdict(verdictFile("scan-passfind", doc)))
    check "states pass but does not state an empty `findings` list" in said
    check not readSyncState(store, DemoChain).present

  test "CONTROL: a passing verdict for exactly this generation switches the chain":
    let (said, store) = attempt(tree, tmp("scan-clean-store"),
      withVerdict(verdictFile("scan-clean", unscannedVerdictJson(tree))))
    check said == ""
    check readSyncState(store, DemoChain).generation == "1"

suite "SEC-962 — the container scan runs once per run, before anything is written":
  # The run's scan (`publisher.assertRunScanned`) judges every key the run serves
  # before the first lease, upload, pointer, registry merge or withdrawal. Each arm
  # hands the publisher a FAILING verdict and shows the store is byte-identical
  # afterwards, leases included. The one stand-in beside the header's: a scanner that
  # records what it was asked and what the store held at that moment (`recording`),
  # because the claim is about WHEN and OVER WHAT the publisher calls the scan, not
  # about the scan's rules, which `tools/chain/check-served-trees-selftest.mjs`
  # drives with the real scanner over real containers.
  proc storeSnapshot(dir: string): seq[(string, string)] =
    if not dirExists(dir): return
    for p in walkDirRec(dir, relative = true):
      result.add (p.replace('\\', '/'), readFile(dir / p))
    result.sort()

  proc seededStore(name: string): string =
    ## A store holding one unrelated object, so "unchanged" is not "still empty".
    result = tmp(name)
    createDir result / "keep"
    writeFile(result / "keep" / "me.json", "{\"kept\": true}\n")

  proc failingVerdict(tree, name: string): string =
    var doc = unscannedVerdictJson(tree)
    doc["verdict"] = %"fail"
    doc["findings"] = %*["a planted finding"]
    result = tmp(name) / "verdict.json"
    writeFile(result, pretty(doc) & "\n")

  proc refusedUnchanged(tree, storeDir: string, opts: PublishOptions,
                        one = ""): tuple[said: string, unchanged: bool] =
    let before = storeSnapshot(storeDir)
    let store = newLocalObjectStore(storeDir)
    try:
      if one.len > 0: discard publisher.publishChain(store, tree, one, opts)
      else: discard publisher.publishTree(store, tree, opts)
    except PublishError as e:
      result.said = e.msg
    result.unchanged = storeSnapshot(storeDir) == before

  # A tree whose first chain (by name) switches nothing: `aaa` carries the demo
  # chain's objects and no `current.json`, so its cycle settles every site-level
  # object (`t/**` among them) before `demo`'s cycle reaches its switch.
  let firstNoPtr = tmp("runscan-first-noptr")
  genGen1(firstNoPtr, seed)
  copyDir(firstNoPtr / "d" / DemoChain, firstNoPtr / "d" / "aaa")
  removeFile(firstNoPtr / "d" / "aaa" / "current.json")
  var allCt: seq[string]
  for p in walkDirRec(firstNoPtr, relative = true):
    if p.endsWith(".ct"): allCt.add p.replace('\\', '/')
  allCt.sort()

  test "vacuity: the tree serves containers, and `aaa` sorts first and switches nothing":
    check allCt.len > 0
    check not fileExists(firstNoPtr / "d" / "aaa" / "current.json")
    check "aaa" < DemoChain

  test "a first chain with no current.json: refused, and the store is unchanged, leases included":
    var o = defaultOptions()           # takeLease: a lease would be a write too
    o.containerScanVerdict = failingVerdict(firstNoPtr, "runscan-v1")
    let (said, unchanged) = refusedUnchanged(firstNoPtr, seededStore("runscan-s1"), o)
    check "container scan has not passed for chain 'aaa' (whose tree switches no generation), generation 1 of chain 'demo'" in said
    check "a planted finding" in said
    check unchanged

  test "a run halted before the pointer: refused, and the store is unchanged":
    let tree = tmp("runscan-halt-tree")
    genGen1(tree, seed)
    var o = defaultOptions()
    o.haltBeforePointer = true
    o.containerScanVerdict = failingVerdict(tree, "runscan-v2")
    let (said, unchanged) = refusedUnchanged(tree, seededStore("runscan-s2"), o)
    check "container scan has not passed for generation 1 of chain 'demo'" in said
    check unchanged

  test "a tree whose only chain switches nothing: refused, and the store is unchanged":
    let tree = tmp("runscan-noptr-tree")
    genGen1(tree, seed)
    removeFile(tree / "d" / DemoChain / "current.json")
    var o = defaultOptions()
    o.containerScanVerdict = failingVerdict(tree, "runscan-v3")
    let (said, unchanged) = refusedUnchanged(tree, seededStore("runscan-s3"), o)
    check "container scan has not passed for chain 'demo' (whose tree switches no generation)" in said
    check unchanged

  test "the one-chain publishChain: refused before its cycle writes":
    let tree = tmp("runscan-one-tree")
    genGen1(tree, seed)
    var o = defaultOptions()
    o.haltBeforePointer = true
    o.containerScanVerdict = failingVerdict(tree, "runscan-v4")
    let (said, unchanged) = refusedUnchanged(tree, seededStore("runscan-s4"), o, one = DemoChain)
    check "container scan has not passed for generation 1 of chain 'demo'" in said
    check unchanged

  test "the scanner is called once, over every container the run serves, before any write":
    let storeDir = seededStore("runscan-s5")
    let before = storeSnapshot(storeDir)
    var calls = 0
    var asked: seq[string]
    var storeAtCall: seq[(string, string)]
    let recording: ContainerScanner = proc (s: ObjectStore, t: string,
                                            keys: seq[string],
                                            fromStore: HashSet[string]): ContainerScanReport =
      inc calls
      asked = keys
      storeAtCall = storeSnapshot(storeDir)
    var o = defaultOptions()
    o.containerScanner = recording
    discard publisher.publishTree(newLocalObjectStore(storeDir), firstNoPtr, o)
    check calls == 1
    # Every key the run serves; its containers are every container of the tree.
    let sameKeys = asked.filterIt(it.endsWith(".ct")).sorted == allCt and
      asked.anyIt(it.startsWith("t/") and it.endsWith("/manifest.json"))
    check sameKeys
    let untouched = storeAtCall == before
    check untouched
    check readSyncState(newLocalObjectStore(storeDir), DemoChain).generation == "1"

  test "an object reported as already served is never written, and the first chain's result names it":
    # The origin lost the object between the scan and the upload: the run does not put it back.
    let storeDir = seededStore("runscan-s7")
    let key = allCt[0].parentDir & "/manifest.json"
    var o = defaultOptions()
    o.containerScanner = proc (s: ObjectStore, t: string, keys: seq[string],
                               fromStore: HashSet[string]): ContainerScanReport =
      result.alreadyServed.add (key, "a planted finding")
    let rs = publisher.publishTree(newLocalObjectStore(storeDir), firstNoPtr, o)
    check fileExists(firstNoPtr / key)
    check not fileExists(storeDir / key)
    check fileExists(storeDir / allCt[0])
    check rs.len == 2
    check rs[0].sideFilesAlreadyServed == @[key & ": a planted finding"]
    check rs[1].sideFilesAlreadyServed.len == 0

  test "CONTROL: a passing verdict publishes the same tree, and the store changes":
    let storeDir = seededStore("runscan-s6")
    let before = storeSnapshot(storeDir)
    var o = defaultOptions()
    o.containerScanVerdict = unscannedVerdictFor(firstNoPtr)
    discard publisher.publishTree(newLocalObjectStore(storeDir), firstNoPtr, o)
    check storeSnapshot(storeDir) != before
    check readSyncState(newLocalObjectStore(storeDir), DemoChain).generation == "1"

# ───────────────────────────────────────────────────────────────────────────
# SEC-962: a trace directory is judged as one unit, and the bytes judged are the bytes put.
# ───────────────────────────────────────────────────────────────────────────

proc storeBytesOf(dir: string): seq[(string, string)] =
  ## Every object of a local store with its bytes, sorted: "the store is unchanged".
  if not dirExists(dir): return
  for p in walkDirRec(dir, relative = true):
    result.add (p.replace('\\', '/'), readFile(dir / p))
  result.sort()

proc firstTraceManifest(dir: string): string =
  for p in walkDirRec(dir / "t", relative = true):
    if p.endsWith("manifest.json"): return "t" / p
  ""

suite "SEC-962 — a stored trace object that differs from the tree's refuses the run":
  let tree = tmp("unit-tree")
  genGen1(tree, seed)
  let m = firstTraceManifest(tree)

  proc storeWithStaleManifest(name: string): string =
    ## The tree published, then its trace manifest's stored copy changed in a field the
    ## container hash does not cover (the hash, which the old skip compared, is kept).
    result = tmp(name)
    discard publishTree(newLocalObjectStore(result), tree, defaultOptions())
    var j = parseJson(readFile(result / m))
    j["staleField"] = %"written by another producer"
    writeFile(result / m, $j)

  test "vacuity: the tree serves a trace manifest":
    check m.len > 0

  for refresh in [false, true]:
    test "a stored manifest with different bytes (same container hash) is refused" &
         (if refresh: ", under --refresh too" else: ""):
      let dest = storeWithStaleManifest("unit-store-" & $refresh)
      let before = storeBytesOf(dest)
      var o = defaultOptions()
      o.refreshContent = refresh
      var said = ""
      try: discard publishTree(newLocalObjectStore(dest), tree, o)
      except PublishError as e: said = e.msg
      check ("trace object " & m & ": the origin already holds different bytes") in said
      let unchanged = storeBytesOf(dest) == before
      check unchanged

  test "CONTROL: the same manifest stored with the tree's bytes publishes":
    let dest = tmp("unit-store-same")
    discard publishTree(newLocalObjectStore(dest), tree, defaultOptions())
    let res = publishTree(newLocalObjectStore(dest), tree, defaultOptions())
    check m in res[0].contentSkipped

suite "SEC-962 — the bytes judged are the bytes put":
  test "a tree container and facts object rewritten after the scan are not what is uploaded":
    let tree = tmp("snap-tree")
    genGen1(tree, seed)
    let dest = tmp("snap-store")
    var ct, facts = ""
    for p in walkDirRec(tree, relative = true):
      if ct.len == 0 and p.endsWith("trace.ct"): ct = p
      if facts.len == 0 and p.startsWith("d/" & DemoChain & "/tx/") and p.endsWith(".json"): facts = p
    check ct.len > 0 and facts.len > 0
    let judgedCt = readFile(tree / ct)
    let judgedFacts = readFile(tree / facts)
    var o = defaultOptions()
    var swapped = false
    o.afterScan = proc () =
      # Between the scan and the first write: another process rewrites the tree.
      writeFile(tree / ct, "SWAPPED-AFTER-THE-SCAN")
      writeFile(tree / facts, "{\"swapped\": true}")
      swapped = true
    discard publishTree(newLocalObjectStore(dest), tree, o)
    check swapped
    check readFile(dest / ct) == judgedCt
    check readFile(dest / facts) == judgedFacts

# ───────────────────────────────────────────────────────────────────────────
# SEC-962: a trace object that appears after the read-back is never overwritten.
# ───────────────────────────────────────────────────────────────────────────
#
# THE STAND-IN: `RacingStore` is the real local store with one addition. Just before a
# bulk write, it puts "another writer's" bytes at every trace container the batch is
# about to write, which is the window between the publisher's read-back of the store and
# its put. Nothing else is simulated: the publisher, the listing and the exclusive create
# are the real ones.
type RacingStore = ref object of LocalObjectStore
  raced: seq[string]

method putMany(s: RacingStore, items: seq[BulkItem]) =
  for it in items:
    if it.key.endsWith("/trace.ct") and it.key notin s.raced:
      procCall LocalObjectStore(s).put(it.key, "ANOTHER-WRITER")
      s.raced.add it.key
  procCall putMany(LocalObjectStore(s), items)

suite "SEC-962 — a container that appears after the read-back is refused, never overwritten":
  test "another writer's container between the read-back and the put: refused, kept, no switch":
    let tree = tmp("race-tree")
    genGen1(tree, seed)
    let dest = tmp("race-store")
    let store = RacingStore(root: dest)
    var said = ""
    try: discard publishTree(store, tree, defaultOptions())
    except PublishError as e: said = e.msg
    check store.raced.len > 0
    check "which it did not hold when this run read it back" in said
    for k in store.raced:
      check readFile(dest / k) == "ANOTHER-WRITER"
    check not fileExists(dest / "d" / DemoChain / "current.json")

  test "CONTROL: with no other writer the same tree publishes":
    let tree = tmp("race-tree-ctl")
    genGen1(tree, seed)
    let res = publishTree(newLocalObjectStore(tmp("race-store-ctl")), tree, defaultOptions())
    check res[0].pointerFlipped

# ───────────────────────────────────────────────────────────────────────────
# Issue #149: the pre-flip confirmation compares every bulk-uploaded key.
# Under `--progress` it prints how many keys it compared and what it compared
# for them, and the publish result carries that count for the summary.
# ───────────────────────────────────────────────────────────────────────────

proc captureStderr(body: proc ()): string =
  ## Redirect fd 2 around `body` so a `--progress` line can be asserted.
  stderr.flushFile()
  let path = getTempDir() / "blocktracer-publish-test" / "stderr-capture.txt"
  createDir parentDir(path)
  let fd = posix.open(path.cstring, O_WRONLY or O_CREAT or O_TRUNC, 0o644)
  doAssert fd >= 0
  let saved = dup(STDERR_FILENO)
  doAssert saved >= 0
  doAssert dup2(fd, STDERR_FILENO) >= 0
  try:
    body()
  finally:
    stderr.flushFile()
    discard dup2(saved, STDERR_FILENO)
    discard posix.close(fd)
    discard posix.close(saved)
  readFile(path)

proc confirmedProgressLine(err: string): string =
  for ln in err.splitLines():
    if "confirmed " in ln and " by listing (" in ln:
      return ln
  ""

type
  DroppingStore = ref object of LocalObjectStore
    ## Accepts a write and does not keep it — the bulk-transfer failure a
    ## process exit code cannot see. Same stand-in the rehearsal drill uses.
    dropKey: string

  SizedLocalStore = ref object of LocalObjectStore
    ## `LocalObjectStore.listMeta` reports size -1, so a short object is
    ## invisible to the confirmation. This stand-in lists real file sizes
    ## (and still no MD5), which is what lets the size check fire.

  TruncatingStore = ref object of SizedLocalStore
    ## After a bulk write, shortens one key so the listing reports a size
    ## that does not match the tree.
    shortKey: string

method put(s: DroppingStore, key, data: string) =
  if key == s.dropKey: return
  procCall put(LocalObjectStore(s), key, data)

method listMeta(s: SizedLocalStore, prefix: string): Table[string, StoredMeta] =
  result = initTable[string, StoredMeta]()
  for k in s.list(prefix):
    result[k] = StoredMeta(etag: "", size: getFileSize(s.localPath(k)), md5Known: false)

method putMany(s: TruncatingStore, items: seq[BulkItem]) =
  procCall putMany(LocalObjectStore(s), items)
  if s.shortKey.len == 0:
    for it in items:
      if "/block/" in it.key and it.key.endsWith(".json"):
        s.shortKey = it.key
        break
  if s.shortKey.len > 0 and fileExists(s.localPath(s.shortKey)):
    writeFile(s.localPath(s.shortKey), "x")

proc firstUploadedBlockKey(tree: string): string =
  for p in walkDirRec(tree / "d" / DemoChain / "block"):
    if p.endsWith(".json"):
      return relativePath(p, tree)
  ""

suite "issue 149 — the pre-flip confirmation prints what it compared":
  test "a normal publish prints the confirmation count and records it for the summary":
    let tree = tmp("confirm-print-tree")
    genGen1(tree, seed)
    let dest = tmp("confirm-print-store")
    var opts = defaultOptions()
    opts.progress = true
    var res: seq[PublishResult]
    let err = captureStderr(proc () =
      res = publishTree(newLocalObjectStore(dest), tree, opts))
    check res.len == 1
    check res[0].pointerFlipped
    check res[0].contentUploaded.len > 0
    let line = confirmedProgressLine(err)
    check line.len > 0
    check " by listing (" in line
    # Both sides of N/N: every bulk-uploaded key was compared.
    if line.len > 0:
      let slash = line.find('/')
      check slash > 0
      if slash > 0:
        let before = line[0 ..< slash]
        let nStart = before.rfind(' ')
        check nStart >= 0
        let n = before[nStart + 1 .. ^1]
        let rest = line[slash + 1 .. ^1]
        let uploaded = rest.split(' ')[0]
        check n.len > 0 and n == uploaded
        check parseInt(n) > 0
        # LocalObjectStore lists neither size nor MD5, so the brackets say so.
        check "(presence only)" in line
        # The summary count sits next to content uploaded; the library carries it.
        check res[0].confirmed == parseInt(n)
        check res[0].confirmed > 0

  test "an absent uploaded object still refuses the flip, with the same message":
    let tree = tmp("confirm-absent-tree")
    genGen1(tree, seed)
    let dropKey = firstUploadedBlockKey(tree)
    check dropKey.len > 0
    let dest = tmp("confirm-absent-store")
    let store = DroppingStore(root: dest, dropKey: dropKey)
    createDir dest
    var said = ""
    try: discard publishTree(store, tree, defaultOptions())
    except PublishError as e: said = e.msg
    check "refusing to flip the pointer:" in said
    check "object(s) were uploaded in bulk and the store does not confirm all of them" in said
    check dropKey & " (absent)" in said
    check not fileExists(dest / "d" / DemoChain / "current.json")

  test "a short uploaded object still refuses the flip, with the same message":
    let tree = tmp("confirm-short-tree")
    genGen1(tree, seed)
    let dest = tmp("confirm-short-store")
    let store = TruncatingStore(root: dest)
    createDir dest
    var said = ""
    try: discard publishTree(store, tree, defaultOptions())
    except PublishError as e: said = e.msg
    check store.shortKey.len > 0
    check "refusing to flip the pointer:" in said
    check "object(s) were uploaded in bulk and the store does not confirm all of them" in said
    check store.shortKey & " (size " in said
    check not fileExists(dest / "d" / DemoChain / "current.json")

# ---------------------------------------------------------------------------
# THE ACCEPTED-GENERATIONS RECORD ON THE STORE.
#
# The publisher appends a generation to `d/<chain>/accepted.json` only on the
# validator's receipt for exactly that root's bytes, before its flip, and the flip
# records the record's head. The record is never content: a tree that carries one is
# refused. No mocks: the real generator, publisher, local object store and validator.
# ---------------------------------------------------------------------------

type UnreadableRootStore = ref object of LocalObjectStore
  ## A store that does not answer for one key, through either read.
  silent: string

method fetch(s: UnreadableRootStore, key: string): tuple[data: string, outcome: FetchOutcome] =
  if key == s.silent: ("", foUnreadable) else: procCall fetch(LocalObjectStore(s), key)

method get(s: UnreadableRootStore, key: string): tuple[data: string, ok: bool] =
  if key == s.silent: ("", false) else: procCall get(LocalObjectStore(s), key)

suite "the accepted-generations record on the store":
  let tree1 = tmp("acc-tree1")
  let tree2 = tmp("acc-tree2")
  genGen1(tree1, seed)
  genGen2(tree2, seed)

  proc storeWith(name: string, receipt1, receipt2: bool): (string, ObjectStore) =
    let d = tmp(name)
    let s = newLocalObjectStore(d)
    discard publishTree(s, tree1, (if receipt1: accepting(tree1) else: defaultOptions()))
    discard publishTree(s, tree2, (if receipt2: accepting(tree2) else: defaultOptions()))
    (d, ObjectStore(s))

  proc snapshotOf(dir: string): seq[(string, string)] =
    for p in walkDirRec(dir): result.add (p.relativePath(dir), $secureHash(readFile(p)))
    result.sort()

  proc digestOf(d, gen: string): string = rootDigest(readFile(d / rootPath(DemoChain, gen)))

  template refusal(body: untyped): string =
    ## The message of the `PublishError` `body` raises, or "" when it raises none:
    ## an arm asserts WHICH refusal it got, not only that there was one.
    var msg = ""
    try:
      body
    except PublishError as e:
      msg = e.msg
    msg

  test "control: both generations accepted, the pointer names the head":
    let (d, s) = storeWith("acc-both", true, true)
    let (rec, present, _) = storedAccepted(s, DemoChain)
    check present
    check rec.entries.mapIt(it.generation) == @["1", "2"]
    check rec.entries.allIt(it.validatedUnder == ValidationRules)
    check verifyChain(rec).error.len == 0
    check parseFile(d / "d" / DemoChain / "current.json"){"acceptedHead"}.getStr == rec.head
    let errs = validateTree(d)
    for e in errs: echo "  ERR ", e
    check errs.len == 0

  test "a receipt into a chain published before the record: nothing appended, bootstrap":
    let d = tmp("acc-deferred")
    let s = newLocalObjectStore(d)
    discard publishTree(s, tree1, defaultOptions())
    let res = publishTree(s, tree2, accepting(tree2))
    check res[0].pointerFlipped and res[0].acceptDeferredToBootstrap
    check not fileExists(d / acceptedPath(DemoChain))
    check parseFile(d / "d" / DemoChain / "current.json"){"acceptedHead"} == nil

  test "a root only the store holds: read there, and refused when the store is silent":
    # A tree rendered over a generation the store already holds carries no root of it.
    let (d, _) = storeWith("acc-store-root", true, true)
    let over = tmp("acc-tree-over")
    copyDir(tree2, over)
    let rootKey = rootPath(DemoChain, "2")
    removeFile(over / rootKey)
    # Published under a recorder that the source-display rule does not judge, so that the
    # rule's own gate, which reads the stored root too, is not what refuses here.
    for t in [d, over]:
      let reg = t / "registry" / "chains.v1.json"
      var doc = parseFile(reg)
      doc["chains"][DemoChain]["recorder"]["id"] = %"a-recorder-the-rule-does-not-judge"
      writeFile(reg, doc.pretty & "\n")
    check not chainJudgedBySourceDisplay(over, DemoChain)
    let pointer = d / "d" / DemoChain / "current.json"
    let before = readFile(pointer)
    let head = parseJson(before){"acceptedHead"}.getStr
    check head.len > 0
    let silent = UnreadableRootStore(root: d, silent: rootKey)
    let msg = refusal((discard publishTree(silent, over, accepting(tree2))))
    check "the validation receipt cannot be compared with it" in msg
    if "cannot be compared" notin msg: echo "  got: ", msg
    check readFile(pointer) == before
    # Control: the same tree over the store that answers publishes and keeps the head.
    discard publishTree(newLocalObjectStore(d), over, accepting(tree2))
    check parseFile(pointer){"acceptedHead"}.getStr == head
    # A root neither the tree nor the store holds: nothing is appended, and the head of
    # the record the store has stays on the pointer.
    let (d1, _) = storeWith("acc-no-root", true, false)
    removeFile(d1 / rootKey)
    copyFile(d / "registry" / "chains.v1.json", d1 / "registry" / "chains.v1.json")
    let recordKey = acceptedPath(DemoChain)
    let record = readFile(d1 / recordKey)
    let headOne = storedAccepted(newLocalObjectStore(d1), DemoChain).record.head
    discard publishTree(newLocalObjectStore(d1), over, accepting(tree2))
    check readFile(d1 / recordKey) == record
    check parseFile(d1 / "d" / DemoChain / "current.json"){"acceptedHead"}.getStr == headOne

  test "an accepted root that was changed afterwards fails":
    let (d, _) = storeWith("acc-tampered-root", true, true)
    var root = parseFile(d / rootPath(DemoChain, "1"))
    root["probe"] = %1
    writeFile(d / rootPath(DemoChain, "1"), root.pretty & "\n")
    check validateTree(d).anyIt("root changed after it was accepted" in it)

  test "an entry below the schema floor is not accepted":
    let d = tmp("acc-schema")
    let s = newLocalObjectStore(d)
    discard publishTree(s, tree1, defaultOptions())
    # The writer refuses such an entry itself, so it is written as bytes here, the
    # way a hand edit of the bucket would.
    var bad = AcceptedRecord(chain: DemoChain)
    bad.entries.add bad.nextEntry("1", MinArtifactSchemaVersion - 1, digestOf(d, "1"),
                                  ValidationRules)
    check "below the schema floor" in refusal((discard appendAccepted(s, bad)))
    writeFile(d / acceptedPath(DemoChain), serialize(bad))
    discard publishTree(s, tree2, accepting(tree2))
    check validateTree(d).anyIt("entries[1]" in it and "below the schema floor" in it)

  test "the writer refuses a rewrite, a reorder and a shortening, and re-accepting is a no-op":
    let (_, s) = storeWith("acc-writer", true, true)
    let (rec, _, _) = storedAccepted(s, DemoChain)
    var rewritten = rec
    rewritten.entries[0].rootSha256 = rootDigest("x")
    expect PublishError: discard appendAccepted(s, rewritten)
    var reordered = rec
    reordered.entries = @[rec.entries[1], rec.entries[0]]
    expect PublishError: discard appendAccepted(s, reordered)
    var shortened = rec
    shortened.entries.setLen(1)
    expect PublishError: discard appendAccepted(s, shortened)
    # The same generation with the same digest, schema and rule set: nothing changes.
    let asv = rec.entries[1].artifactSchemaVersion
    let again = acceptGeneration(s, DemoChain, "2", rec.entries[1].rootSha256, asv,
                                 ValidationRules)
    check again.entries == rec.entries
    # With another digest, or under another rule set: refused.
    expect PublishError:
      discard acceptGeneration(s, DemoChain, "2", rootDigest("y"), asv, ValidationRules)
    expect PublishError:
      discard acceptGeneration(s, DemoChain, "2", rec.entries[1].rootSha256, asv,
                               "blocktracer/validation-rules/other")
    check storedAccepted(s, DemoChain).record.entries == rec.entries

  test "the publisher refuses a tree that carries a record, and a receipt for other bytes":
    let t = tmp("acc-tree-with-record")
    copyDir(tree1, t)
    writeFile(t / acceptedPath(DemoChain), "{}")
    let s = newLocalObjectStore(tmp("acc-refuse-store"))
    check "is written only by the publisher" in
      refusal((discard publishTree(s, t, defaultOptions())))
    var opts = accepting(tree1)
    opts.acceptReceipt["generations"][0]["rootSha256"] = %rootDigest("other bytes")
    let s2 = newLocalObjectStore(tmp("acc-refuse-store-2"))
    check "is not the digest of" in refusal((discard publishTree(s2, tree1, opts)))
    check readSyncState(s2, DemoChain).present == false   # nothing flipped
    # A receipt entry that names no rule set, one it does not know, one below the
    # floor, one whose version differs from the root's, and one without a version:
    # each refused by the rule the validator applies, before anything is appended.
    let cases = [
      ("validatedUnder", newJNull(), "lacks an integer artifactSchemaVersion"),
      ("validatedUnder", %"blocktracer/validation-rules/later",
       "a rule set this validator does not know"),
      ("artifactSchemaVersion", %(MinArtifactSchemaVersion - 1), "below the schema floor"),
      ("artifactSchemaVersion", %(MinArtifactSchemaVersion + 1), "and its root declares"),
      ("artifactSchemaVersion", newJNull(), "lacks an integer artifactSchemaVersion")]
    for i, (member, value, phrase) in cases:
      var o = accepting(tree1)
      if value.kind == JNull: o.acceptReceipt["generations"][0].delete(member)
      else: o.acceptReceipt["generations"][0][member] = value
      let s3 = newLocalObjectStore(tmp("acc-refuse-store-r" & $i))
      let msg = refusal((discard publishTree(s3, tree1, o)))
      check phrase in msg
      if phrase notin msg: echo "  case ", i, ": ", msg
      check readSyncState(s3, DemoChain).present == false

  test "a record cut back or removed under the pointer's head is not extended":
    # Truncated to an older prefix: it verifies on its own, and the pointer's head is
    # not among its hashes.
    let (d, s) = storeWith("acc-cut-back", true, true)
    let (rec, _, _) = storedAccepted(s, DemoChain)
    var older = rec
    older.entries.setLen(1)
    writeFile(d / acceptedPath(DemoChain), serialize(older))
    check "cut back or replaced" in refusal((discard appendAccepted(s, rec)))
    # Removed while the pointer still records its head.
    removeFile(d / acceptedPath(DemoChain))
    check "the record was removed" in refusal((discard appendAccepted(s, older)))
    check not fileExists(d / acceptedPath(DemoChain))

  test "an acceptedHead the tree's own current.json carries is not passed through":
    let t = tmp("acc-tree-own-head")
    copyDir(tree1, t)
    var c = parseFile(t / "d" / DemoChain / "current.json")
    c["acceptedHead"] = %rootDigest("a head from nowhere")
    writeFile(t / "d" / DemoChain / "current.json", c.pretty & "\n")
    let d = tmp("acc-own-head-store")
    let s = newLocalObjectStore(d)
    let res = publishTree(s, t, defaultOptions())
    check res[0].pointerFlipped
    check parseFile(d / "d" / DemoChain / "current.json"){"acceptedHead"} == nil

  test "the bootstrap plans the current generation only; --apply writes it; a mismatch is refused":
    let (d, s) = storeWith("acc-boot", false, false)
    let before = snapshotOf(d)
    let plan = planBootstrap(d)
    check snapshotOf(d) == before                          # the plan wrote nothing
    check plan.chains.len == 1
    let cp = plan.chains[0]
    check cp.rows.mapIt(it.generation) == @["2"]           # the current one only
    check cp.rows.allIt(it.passed and it.current)
    check cp.record.entries.len == 1
    check cp.record.entries[0].validatedUnder == ValidationRules
    let lines = render(plan)
    check lines.anyIt("would write entry 0" in it and ValidationRules in it)
    check lines.anyIt("acceptedHead would be: " & cp.head in it)
    var log: seq[string]
    applyBootstrap(s, plan, log)
    check storedAccepted(s, DemoChain).record.entries == cp.record.entries
    check parseFile(d / "d" / DemoChain / "current.json"){"acceptedHead"}.getStr == cp.head
    let errs = validateTree(d)
    for e in errs: echo "  ERR ", e
    check errs.len == 0
    # Applying the same plan again: the record equals it, nothing changes.
    var log2: seq[string]
    applyBootstrap(s, plan, log2)
    check log2.anyIt("already equals the plan" in it)
    # A store whose record differs from the plan is refused: a record holding
    # generation 1 alone, written through the one writer.
    let (d3, s3) = storeWith("acc-boot-mismatch", false, false)
    discard acceptGeneration(s3, DemoChain, "1", digestOf(d3, "1"),
                             MinArtifactSchemaVersion, ValidationRules)
    let plan3 = planBootstrap(d3)
    var log3: seq[string]
    check "differs from the plan" in refusal(applyBootstrap(s3, plan3, log3))

  test "the bootstrap checks the pointer before it writes anything":
    # The pointer moved after the plan: refused, and no record is written.
    block:
      let (d, s) = storeWith("acc-boot-moved", false, false)
      let plan = planBootstrap(d)
      var c = parseFile(d / "d" / DemoChain / "current.json")
      c["generation"] = %"1"
      writeFile(d / "d" / DemoChain / "current.json", c.pretty & "\n")
      var log: seq[string]
      check "re-plan" in refusal(applyBootstrap(s, plan, log))
      check not fileExists(d / acceptedPath(DemoChain))
    # The pointer records a head of a record that was lost: refused, nothing written.
    block:
      let (d, s) = storeWith("acc-boot-lost", false, false)
      let plan = planBootstrap(d)
      var c = parseFile(d / "d" / DemoChain / "current.json")
      c["acceptedHead"] = %rootDigest("the head of a lost record")
      writeFile(d / "d" / DemoChain / "current.json", c.pretty & "\n")
      var log: seq[string]
      check "restore it rather than bootstrap anew" in refusal(applyBootstrap(s, plan, log))
      check not fileExists(d / acceptedPath(DemoChain))

  test "the bootstrap refuses by name a tree with no registry, and the validator names it":
    # A snapshot of the data plane without `registry/` cannot be planned: every
    # generation is judged against the chain's registry row. The plan is a named
    # refusal, never a crash, and writes nothing; the validator reports the missing
    # registry as a finding.
    let (d, _) = storeWith("acc-boot-noregistry", false, false)
    removeDir(d / "registry")
    check not dirExists(d / "registry")
    let before = snapshotOf(d)
    var msg = ""
    try:
      discard planBootstrap(d)
    except PublishError as e:
      msg = e.msg
    check "has no registry/chains.v1.json" in msg
    check snapshotOf(d) == before
    check validateTree(d).anyIt("carries no chain registry" in it)

  test "the bootstrap refuses by name a tree whose chain pointer is missing or unreadable":
    # No chain pointer at all: there is nothing to plan, which is a refusal and not
    # an empty plan.
    let (d, _) = storeWith("acc-boot-nopointer", false, false)
    removeFile(d / "d" / DemoChain / "current.json")
    var msg = ""
    try:
      discard planBootstrap(d)
    except PublishError as e:
      msg = e.msg
    check "current.json" in msg
    # A pointer that is not JSON, or names no generation, is named, not skipped.
    for bad in ["not json", "{}", "[]", "{\"generation\": 7}"]:
      let (d2, _) = storeWith("acc-boot-badpointer", false, false)
      writeFile(d2 / "d" / DemoChain / "current.json", bad)
      var msg2 = ""
      try:
        discard planBootstrap(d2)
      except PublishError as e:
        msg2 = e.msg
      check ("d/" & DemoChain & "/current.json") in msg2
    # A store with no data plane at all is refused by name too.
    let empty = tmp("acc-boot-nodataplane")
    var msg3 = ""
    try:
      discard planBootstrap(empty)
    except PublishError as e:
      msg3 = e.msg
    check "d/" in msg3

  test "an accepted-generations record with an incomplete entry is a finding, not a crash":
    # Every member of an entry is required; one that is absent is reported by the
    # validator against the record, and the plan over the same tree completes.
    let (d, _) = storeWith("acc-incomplete-entry", true, true)
    let rec = parseFile(d / acceptedPath(DemoChain))
    for member in ["prev", "validatedUnder"]:
      var r = rec.copy
      r["entries"][0].delete(member)
      writeFile(d / acceptedPath(DemoChain), r.pretty & "\n")
      check validateTree(d).anyIt(acceptedPath(DemoChain) in it and
                                  "is not an accepted-generations record" in it)
    let plan = planBootstrap(d)
    check plan.chains.len == 1

  test "a generation root that declares no artifactSchemaVersion is refused by the plan and the receipt":
    # The client derives trace addresses under one schema version, and the walk
    # refuses a trace of a generation whose root states another, none included. The
    # plan names such a root and writes no entry for it; the receipt is not issued.
    # Neither may crash on the absent member.
    let (d, _) = storeWith("acc-boot-nofield", false, false)
    var root = parseFile(d / rootPath(DemoChain, "2"))
    root.delete("artifactSchemaVersion")
    writeFile(d / rootPath(DemoChain, "2"), root.pretty & "\n")
    let plan = planBootstrap(d)
    check plan.chains.len == 1
    check plan.chains[0].rows.mapIt(it.generation) == @["2"]
    check not plan.chains[0].rows[0].passed
    check plan.chains[0].rows[0].findings.anyIt("declares no artifactSchemaVersion" in it)
    check plan.chains[0].rows[0].rootSha256.len > 0
    check plan.chains[0].record.entries.len == 0
    let t = tmp("acc-receipt-nofield")
    copyDir(tree2, t)
    var root2 = parseFile(t / rootPath(DemoChain, "2"))
    root2.delete("artifactSchemaVersion")
    writeFile(t / rootPath(DemoChain, "2"), root2.pretty & "\n")
    let r = validateTreeRunWithReceipt(t)
    check r.receipt == nil
    check r.findings.anyIt("no artifactSchemaVersion" in it.message)

# ───────────────────────────────────────────────────────────────────────────
# The publisher behind its own scanner, over real containers.
# ───────────────────────────────────────────────────────────────────────────

suite "the publisher scans a real container and refuses a withheld class's debug information":
  # BOTH HALVES IN ONE. The suites above hand the publisher a verdict they write; here
  # it is given the scanner `blocktracer-publish` gives it (`publishContainerScanner`)
  # and nothing else, over trees the real ingest wrote.
  #
  # THE TWO TREES CARRY THE SAME CONTAINER and differ in one statement of their records.
  # The subject is a committed recording that ran one class, FeeJuice, and nothing else.
  # Where its records state the binding, the class is shown and its names, files and
  # values may be in the container; where they do not, the class is withheld and the
  # container still carries all of it.
  #
  # ONE CLASS ON PURPOSE. Where a shown class ran beside a withheld one, the scan also
  # refuses a source file of the shown class that no step stands in (a file that only
  # names inlined calls), so such a recording could not be the control.
  const Testnet = "aztec-testnet"
  const Tx = "0x20ed5b91fae2fc7e564a062434b305d1c250ecad93da70e8e46e7f124d26185f"
  const FeeJuice = "0x1f85d8b901a87b3fa9b93a44ab569ca2f5eb62412dfd58c894fdfff218be11a4"
  let repoDir = currentSourcePath().parentDir.parentDir
  let chains = repoDir / "client" / "fixtures" / "chain"
  # The digest tool production ingests run; without one every judged class is withheld.
  let digester = nodeDebugDigester(repoDir / "tools" / "chain" / "debug-digest.mjs")

  proc recordOf(list: JsonNode, member: string): JsonNode =
    for n in list.getElems:
      if n{member}.getStr == FeeJuice: return n
    doAssert false, "no record of the class under " & member

  proc captureWith(name: string, stated: bool): string =
    ## The committed `aztec-testnet` capture with `Tx` as its only recording, its class's
    ## records stating the binding or not. The other rows wait for their traces, as
    ## `tests/tstoppedpublish.nim` makes one wait: their containers are not the subject.
    ##
    ## THE BOUND RECORDS ARE COMMITTED ONES. This capture's records of the class predate
    ## the binding, so they are replaced by those of the same class, address and release
    ## in `aztec-testnet-frames`, which state it and carry the release's debug information
    ## and its digest (`tools/chain/bind-pinned-records.mjs`). The published files are the
    ## same in both, and checked to be.
    result = tmp(name)
    copyDir(chains / Testnet, result)
    let frames = chains / "aztec-testnet-frames"
    var artifact, bundle: JsonNode
    for t in parseJson(readFile(frames / "snapshot.json"))["transactions"]:
      for a in t{"artifacts"}.getElems:
        if a{"contractClassId"}.getStr != FeeJuice: continue
        artifact = a.copy
        bundle = recordOf(parseJson(readFile(frames / t["sourceBundles"].getStr))["bundles"],
                          "codeHash").copy
    doAssert artifact{"binding"}.getStr == "pinned-package" and
      bundle{"binding"}.getStr == "pinned-package", "the committed records state no binding"
    if not stated:
      for n in [artifact, bundle]:
        for k in ["binding", "pin"]: n.delete(k)
    var snap = parseJson(readFile(result / "snapshot.json"))
    for t in snap["transactions"]:
      if t["txHash"].getStr == Tx:
        let old = recordOf(t["artifacts"], "contractClassId")
        doAssert old["address"] == artifact["address"] and old["origin"] == artifact["origin"] and
          t["artifacts"].len == 1
        t["artifacts"] = %*[artifact]
        let file = result / t["sourceBundles"].getStr
        var doc = parseJson(readFile(file))
        let sameFiles = recordOf(doc["bundles"], "codeHash")["files"] == bundle["files"]
        doAssert sameFiles and doc["bundles"].len == 1
        doc["bundles"] = %*[bundle]
        writeFile(file, $doc)
      elif t.hasKey("container"):
        for k in ["container", "containerBytes", "containerSha256", "sourcesSha256", "sourceBundles"]:
          if t.hasKey(k): t.delete k
        t["outcome"] = %"trace-pending"
        t["refusalReason"] = %"trace-pending"
        t["reason"] = %"Its trace is recorded and on its way."
    writeFile(result / "snapshot.json", $snap)

  proc ingested(name, snapshotDir, generation: string): string =
    result = tmp(name)
    discard ingestSnapshot(IngestConfig(debugDigest: digester, outDir: result,
                                        snapshotDir: snapshotDir, generation: generation))

  proc containerOf(tree: string): string =
    ## The key of the container published for `Tx`, by the manifest that names both.
    for p in walkDirRec(tree / "t", relative = true):
      if p.extractFilename != "manifest.json": continue
      let m = parseJson(readFile(tree / "t" / p))
      if m{"tx"}.getStr == Tx:
        return "t/" & p.parentDir.replace('\\', '/') & "/" & m{"container"}{"file"}.getStr("trace.ct")

  proc scanning(): PublishOptions =
    ## The options with the real scanner and no verdict of any kind.
    result = defaultOptions()
    result.takeLease = false
    result.containerScanner = publishContainerScanner(publishScanInputs())

  test "a withheld class's debug information in a container: refused by the scan, and the store is unchanged":
    let withheld = ingested("real-scan-withheld", captureWith("real-scan-unstated", false), "g1")
    let container = containerOf(withheld)
    check container.len > 0 and fileExists(withheld / container)
    # The store already serves the chain, so there is a pointer to leave alone. It got
    # there behind the stand-in verdict (see the header), so this case asks the real
    # scanner about the withheld tree alone.
    let storeDir = tmp("real-scan-store")
    discard publishTree(newLocalObjectStore(storeDir), ingested("real-scan-earlier",
      captureWith("real-scan-earlier-capture", true), "g0"))
    check readSyncState(newLocalObjectStore(storeDir), Testnet).generation == "g0"
    let before = storeBytesOf(storeDir)
    check before.len > 0
    var said = ""
    try: discard publisher.publishTree(newLocalObjectStore(storeDir), withheld, scanning())
    except PublishError as e: said = e.msg
    check "the container scan has not passed for generation g1 of chain '" & Testnet & "'" in said
    # The scan's own finding, about this transaction's container, naming a function that
    # ran in the withheld class.
    let finding = container & ": [withheld-debug-data] funcs: a call of a class shown at " &
      "the bytecode level is named 'FeeJuice::public_dispatch'"
    check finding in said
    # Nothing was written: every object is as it was, the pointer included.
    let unchanged = storeBytesOf(storeDir) == before
    check unchanged
    check readSyncState(newLocalObjectStore(storeDir), Testnet).generation == "g0"
    check not fileExists(storeDir / container)

  test "CONTROL: the same container with the class shown is published by the same scanner":
    let shown = ingested("real-scan-shown", captureWith("real-scan-stated", true), "g1")
    let container = containerOf(shown)
    check container.len > 0
    let storeDir = tmp("real-scan-control-store")
    var said = ""
    try: discard publisher.publishTree(newLocalObjectStore(storeDir), shown, scanning())
    except PublishError as e: said = e.msg
    if said.len > 0: echo "  ", said
    check said == ""
    check readSyncState(newLocalObjectStore(storeDir), Testnet).generation == "g1"
    check fileExists(storeDir / container)
    # The container is the withheld tree's, byte for byte: only the records differ.
    let other = ingested("real-scan-same-bytes", captureWith("real-scan-unstated-2", false), "g1")
    let sameBytes = readFile(other / containerOf(other)) == readFile(shown / container)
    check sameBytes
