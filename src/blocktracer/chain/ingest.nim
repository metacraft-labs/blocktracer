## Ingest a captured live-chain snapshot into the published static tree.
##
## THE OTHER PRODUCER. `demo/generator.nim` writes a synthetic chain from a seed;
## this module writes a REAL one from `tools/chain/capture-chain.mjs`'s snapshot.
## They emit the same contract shapes into the same tree, and everything
## downstream — the route enumeration, the reader, the five §7.0 views, the
## validator — is shared. That is the design: a second chain is DATA, not a
## second explorer.
##
## WHY A SNAPSHOT AND NOT A LIVE FETCH AT BUILD TIME. The site build is hermetic
## (`nix build` runs the exporter with no network), determinism is a published
## contract that CI diffs a regeneration against, and the chain's replay window is
## about an hour wide — so no build cadence could serve a "currently replayable"
## transaction anyway. What is honest is a recording taken while the transaction
## WAS replayable, published with the moment it was taken. `capture-chain.mjs`'s
## header argues this at length; this module is the consumer of that decision.
##
## THE TWO POPULATIONS, AND WHY BOTH ARE PUBLISHED.
##
## `getTxByHash` prunes at the finalized tip and `getTxEffect` does not, so a
## settled Aztec transaction becomes UNREPLAYABLE WHILE REMAINING VISIBLE. The
## snapshot carries both kinds and so does the tree:
##
##   * `replayed`  -> `taReady`, with a real CodeTracer container published at the
##                    derived `/t/**` path. The debugger opens it.
##   * `divergent` -> `taDivergent`, ALSO with its container. The execution was
##                    recorded completely and steps normally; its effects simply
##                    did not reproduce the block's, and the overlay says which
##                    ones and how many. Filing this as a failure would throw a
##                    real recording away; filing it as `ready` would let the
##                    page present it as evidence of what the chain did.
##   * everything else -> `taAbsent`, carrying the snapshot's own sentence about
##                    why. NOT `taOnDemand`: that state offers a "Generate trace"
##                    button, and for a transaction whose body the network has
##                    destroyed that button could never succeed. Offering it would
##                    be exactly the confident-but-wrong answer this product may
##                    not ship.
##
## THE RUNG IS PUBLISHED AS THE RUNG THE CAPTURE MEASURED, PER TRANSACTION.
##
## THIS PARAGRAPH USED TO READ "RUNG 3 IS PUBLISHED AS RUNG 3" AND TO EXPLAIN IT
## AS A PROPERTY OF THE CHAIN, AND THAT WAS A DOCUMENTATION DEFECT WITH A
## CONSEQUENCE. The half that was true: the AVM's `ContractClassPublic` carries no
## `debug_symbols`, no `file_map` and no source text, so *from the node* a step is
## a program counter and nothing positions it against a line. The half that was
## missing is the qualifier `from the node`. Upstream's own doc comment on
## `artifactHash` says the field exists so a client can "verify that an OFFCHAIN
## FETCHED ARTIFACT matches a registered class" — the chain holds a COMMITMENT to
## the artifact, not the artifact — and `aztec-avm-runtime`'s
## `replay/src/artifact_resolution.ts` now does that fetch and that verification.
## So rung 3 is the ceiling for a contract whose artifact CANNOT BE PROVED
## off-chain, and it was never the ceiling for a chain contract as such. Read
## `replay/src/recording.ts`'s header, which states the scoped version and always
## did; the unqualified version was this file's own and it is corrected here.
##
## WHAT IS PUBLISHED NOW, and it is a measurement per transaction rather than a
## constant: the manifest's `execution.sourceLevel` is TRUE exactly when the
## capture reports `recording.sourceLevel` — which the runtime sets only when
## EVERY contract that transaction executed reached rung 1, i.e. every one of its
## executed steps resolved to a real `(path, line, column)` through an artifact
## proved against the class's `artifactHash`, its `packedBytecode` and its class
## id. When it is true a source bundle is written, keyed by contract class id,
## whose `sources` keys are the exact paths the container interned. When it is
## false — which it still is for every third-party contract in these captures,
## because none has a published or explorer-verified artifact — no bundle is
## written and the debugger's source pane stays on `srcUnverified`, "Stepping
## continues at instruction level".
##
## NEITHER DIRECTION IS ASSUMED. `recording.stepsPositioned` and the per-contract
## `recording.contractRungs` come out of the capture and are republished in the
## tree, so a page that showed source would be showing it over a container that
## measured itself as carrying it.
##
## AND THE CLAIM IS NOT UNIFORMLY STRONG, SO THE TREE SAYS HOW STRONG IT IS.
## `artifactHash` is the chain's commitment to the ARTIFACT; it does not commit
## to that artifact's `debug_symbols` or its `file_map`. What the chain proves is
## therefore that the bytecode which ran is the bytecode in the artifact — the
## source TEXT beside it is attested by whoever distributed the artifact. The
## runtime reports which: `corroborated` when two independent distributors served
## the same debug symbols and file map, `single-distributor` when one did. That
## word is republished per contract under `native.replay.artifacts` and per
## bundle under the bundle's own `debug`, because a source-level claim resting on
## one party's unverified text is a different claim from one two parties agree
## on, and the difference has to be visible in the published tree rather than
## only inside the container.
##
## REFUSE RATHER THAN DEGRADE. If a capture says `sourceLevel: true` and carries
## no bundle for the transaction, this module raises. The alternative — publish
## the manifest with an empty `sourceBundles` — hands the debugger a source pane
## pointed at a file it cannot fetch, and the alternative in the other direction
## — quietly write `sourceLevel: false` — hides a capability the recording
## actually had. Both are answers about source that nobody measured, so neither
## is published.

import std/[json, os, algorithm, sequtils, sets, sha1, strutils, tables, times]
import ../contract/[model, ids, version, identifier_encoding, chain_profile, trace_record]
import ../publish/encoding
import ../publish/folder_listing
import ./raw_container
import ./refusal_reasons
import ./snapshot_format
import ./contract_rules
import ./source_display
import ./rebuild_records
import ./display_decision
import ./bundle_choice
# Re-deriving a class from its pinned release, kept in its own module so the reader
# here spells no anonymous procedure (snapshot-contract-selftest.mjs §8).
import ./rederive
export rederive

const MonthNames = ["January", "February", "March", "April", "May", "June",
                    "July", "August", "September", "October", "November",
                    "December"]

proc readableDate*(iso: string): string =
  ## `2026-09-01T07:13:35.934Z` → `1 September 2026`.
  ##
  ## The banner is read by visitors. An ISO-8601 instant with milliseconds and a
  ## `Z` is a machine's way of writing a date, and it was being printed twice in
  ## one sentence on a paragraph whose whole job is to be understood. The exact
  ## instant is not lost: `summary.json` keeps `capturedAt` verbatim, which is
  ## where a check or a reader who wants the millisecond should read it.
  ##
  ## Anything that does not parse is returned unchanged rather than guessed at —
  ## a date this proc cannot read is a date it must not invent.
  if iso.len < 10: return iso
  try:
    let y = parseInt(iso[0 .. 3])
    let m = parseInt(iso[5 .. 6])
    let d = parseInt(iso[8 .. 9])
    if m < 1 or m > 12 or d < 1 or d > 31: return iso
    result = $d & " " & MonthNames[m - 1] & " " & $y
  except ValueError:
    return iso

proc readableSpan*(firstUnix, lastUnix: int64): string =
  ## The timespan a block record covers, written the way `readableDate` writes a
  ## date: `30 August to 1 September 2026`, or `31 August 2026` when both ends
  ## fall on one day.
  ##
  ## THE SNAPSHOT'S BLOCKS CARRY UNIX SECONDS, NOT ISO, so this is a second entry
  ## point to the same words rather than a second format — a page that wrote the
  ## capture's dates one way and the coverage another would read as two products.
  ##
  ## THE YEAR IS PRINTED ONCE WHEN BOTH ENDS SHARE IT. `30 August 2026 to 1
  ## September 2026` is the same fact said with a redundancy a person does not
  ## write, and this sentence is read by visitors.
  ##
  ## The ends are ordered here rather than trusted from the caller: a block
  ## record is sorted by height, and height is not time on a chain that ever
  ## reorged. A span printed backwards is the shape of wrongness this module has
  ## published before (a negative block distance) and it costs one comparison.
  let lo = utc(fromUnix(min(firstUnix, lastUnix)))
  let hi = utc(fromUnix(max(firstUnix, lastUnix)))
  let loDay = $lo.monthday & " " & MonthNames[ord(lo.month) - 1]
  let hiDay = $hi.monthday & " " & MonthNames[ord(hi.month) - 1]
  if lo.year == hi.year:
    if loDay == hiDay: loDay & " " & $hi.year
    else: loDay & " to " & hiDay & " " & $hi.year
  else:
    loDay & " " & $lo.year & " to " & hiDay & " " & $hi.year

type
  BundleConflictPolicy* = enum
    ## WHAT A CONFLICT BETWEEN THE BUNDLES A RUN OFFERS FOR ONE CLASS DOES
    ## (`bundle_choice`; Trace-Artifacts.md §2.1a). Either way the run settles one
    ## bundle per class by the same rule and names every conflict in
    ## `IngestResult.bundleConflicts`; the policy only says whether the run then
    ## refuses.
    bcpRefuse   ## a fixed capture build (CI, demo captures): the capture is
                ## inconsistent and must be captured again, so nothing is written
    bcpReport   ## a follower tick: a live chain does not stop on it, the chosen
                ## bundle is published and the conflict is reported to be counted

  IngestScope* = enum
    ## HOW MUCH OF A SNAPSHOT BECOMES PAGES. Not a filter and not a cap: the two
    ## values answer two different questions, and a build has to say which one it
    ## is asking.
    ##
    ## `isFull` is the explorer's answer — every block the capture enumerated and
    ## every transaction it saw, including the ones it could not replay, each
    ## carrying the producer's own sentence about why. That is what an explorer
    ## owes a visitor who arrives with a hash: the transaction exists, so the page
    ## exists, and if it cannot be debugged the page says so in words.
    ##
    ## `isCurated` is the DEMO's answer, and it is a different promise: every
    ## transaction on this chain opens a container that steps. It is what the
    ## deployed site publishes today, because the alternative was measured and it
    ## reads badly — the Aztec mainnet capture is 994 blocks and 27 transactions
    ## of which ZERO carry a trace, and a visitor's first click into it lands on
    ## an honest paragraph about the retention horizon. Correct, and not a
    ## product. One transaction per ~37 blocks is a fact about the chain (checked
    ## against an independent indexer, not against our own scan), so breadth here
    ## buys unreplayable rows and nothing else.
    ##
    ## THE HONESTY MACHINERY IS NOT WEAKENED BY THIS AND MUST NOT BE. A curated
    ## build publishes fewer transactions; it does not publish a softer sentence
    ## about any of them. Everything `isFull` says about a pruned or refused
    ## transaction is still said, still tested, and still what this ingest emits
    ## the moment the scope is `isFull` — which is the scope
    ## `test_chain_provenance` grades those states in.
    ## `isCuratedIfWhole` IS THE ANSWER FOR A BUILD THAT CANNOT CHOOSE IN
    ## ADVANCE, and it exists because the two above are a decision about a
    ## CAPTURE being taken by a file that only knows about a DIRECTORY.
    ##
    ## `static_export.nim` runs one scope over every capture in the tree. Under
    ## `isCurated` a capture that has no window in which every transaction opens
    ## does not publish a smaller chain — it FAILS THE WHOLE SITE BUILD, with a
    ## message whose own prescribed remedy ("ingest this capture with
    ## scope=isFull") names an option the site build does not offer. Measured
    ## 2026-10-08 on the Ethereum mainnet capture, which is one block holding 208
    ## transactions of which the replay reached one: `just export` aborted at
    ## `ingest.nim(1390)` and published nothing, including the three chains that
    ## were already fine.
    ##
    ## That is the sentence "a second real chain is a directory, not a code
    ## change" failing by exactly one line, and the line is this enum. A
    ## single-transaction-per-block chain satisfies `isCurated` by accident of
    ## its block shape; a chain whose blocks settle two hundred transactions
    ## cannot, however good its recordings are.
    ##
    ## So this member asks the question the two above assume the answer to: CAN
    ## the curated promise be kept over this capture? It is decided where both
    ## facts already sit — the window, and the outcomes inside it — and the
    ## fallback is `isFull`, which is the remedy the refusal already prescribed.
    ## `IngestResult.scope` reports what was CHOSEN and `scopeFellBack` says
    ## whether a choice was made, so a build log cannot quietly change what a
    ## chain publishes.
    ##
    ## IT IS NOT A SOFTER `isCurated`. Nothing about the published rows changes:
    ## a capture for which the curated promise holds publishes exactly the
    ## curated tree, byte for byte, and one for which it does not publishes
    ## exactly the full tree — including every honest sentence `isFull` has
    ## always written about a transaction it could not replay.
    isFull = "full"
    isCurated = "curated"
    isCuratedIfWhole = "curatedIfWhole"

  IngestConfig* = object
    outDir*: string       ## the tree being written (shared with the demo generator)
    rederive*: Rederiver
      ## How a judged class whose capture offers no bundle is re-derived from its
      ## pinned release (`ownPointerFromServed`). nil means re-derivation is not
      ## available, and every such class is withdrawn: the generation fails closed.
    bundleConflicts*: BundleConflictPolicy
      ## Whether a conflict between the bundles this run's transactions offer for
      ## one class refuses the run (`bcpRefuse`, the zero value: a fixed capture
      ## build) or is reported and the run goes on (`bcpReport`: a follower tick).
      ## The `blocktracer-chain-ingest` CLI, which the follower runs, reports by
      ## default.
    debugDigest*: DebugDigester
      ## How a source bundle's debug digest is recomputed from the debug information it
      ## carries (`bundleDigestWhyNot`). nil means it cannot be, and every bundle offered
      ## for a class the rule judges is withheld: the generation fails closed.
    baseDir*: string
      ## ── DELTA MODE (I1; Publishing-And-Caching §2.5) ──────────────────────────
      ##
      ## "" (the zero value) writes the whole generation, as always. Otherwise this
      ## is a local tree holding everything this chain has already published (the
      ## writer's own mirror of the store), and the ingest writes into `outDir` ONLY
      ## what differs from it:
      ##
      ##   * an object outside `g/` (block, facts, overlay, segment, trace, bundle)
      ##     is written only when `baseDir` lacks it or holds different bytes;
      ##   * a generation-scoped shard (height, block list, txstate, address index)
      ##     identical to the one the base generation's root lists is NOT written —
      ##     the new root lists the base's path for it, under whichever generation
      ##     wrote it. Over a base generation written before the class-decision rule
      ##     (`baseStatesSourceDecision` is false) every shard is written instead, so
      ##     the new root reads nothing of that generation;
      ##   * the root, the summary, the registry and `current.json` are always
      ##     written.
      ##
      ## So a tick writes O(delta + one epoch) files instead of the whole chain, on
      ## a host whose binding resource is disk write bandwidth. The caller merges
      ## `outDir` into `baseDir` after a successful publish.
    snapshotDir*: string  ## a directory holding snapshot.json and ct/
    renderLayer*: JsonNode
      ## ── THE ENTRY-PAGE LAYER THIS GENERATION'S ROOT DECLARES ──────────────────
      ##
      ## Copied into the root's `render` (`GenerationRoot.render`), the declaration a
      ## site build makes when it renders this chain's entry pages
      ## (Rendering-And-Delivery.md §4.2; Static-Site-Architecture.md §2), so a
      ## validator judges those pages against `/d`. nil (the zero value) declares
      ## none, which is a data-only generation.
      ##
      ## A JSON `null` node asks for none explicitly.
      ##
      ## A FULL ingest declares this value. A DELTA ingest (`baseDir`) carries the
      ## base generation's declaration forward unchanged, the way `sourceDecision`
      ## is inherited: nil asks for nothing and inherits, and any other value must
      ## equal the base's (`null` = the base declares none) or the delta is refused.
      ## The layer a chain's pages are judged by changes with a full generation,
      ## never with a tick.
    syntheticSidecars*: bool
      ## ── A TEST-ONLY SWITCH (SEC-962) ─────────────────────────────────────────
      ##
      ## Whether an `artifact-resolution.json` sidecar marked SYNTHETIC
      ## (`measuredBy.synthetic: true`) is read, in place of the trust table's
      ## verdict on the runtime revision it names. The committed sidecars under
      ## `client/fixtures/chain/` carry that mark: they stand in for what a trusted
      ## runtime would answer, and are not evidence of any real chain capture.
      ##
      ## false, the zero value, is the production behaviour: a sidecar that carries
      ## the mark at all is ignored for EVERY transaction, inside or outside the
      ## source-display rule's scope, and reported in `sidecarNotices`.
      ##
      ## true is honoured only by a build that defines `btSyntheticSidecars`, which
      ## only the test targets do (`tests/config.nims`, `client/tests/config.nims`);
      ## any other build refuses the ingest rather than read a synthetic sidecar.
      ## No production entry point sets it (`tests/tchainsnapshot.nim` checks both).
    generation*: string   ## "" => "1"
    scope*: IngestScope   ## see `IngestScope`; the zero value is `isFull`
    packStore*: string
      ## A folder of the caller's in which this reader keeps what it learned of recordings and
      ## packed (`chain/raw_container`); "" keeps nothing.
    containerQuality*: int
      ## The quality a container that is not published yet is packed with. 0, the zero value,
      ## is `BrotliQuality`.
    containerEncoding*: ContainerEncoding
      ## ── HOW `/t/**/trace.ct` IS STORED (CCP-6) ─────────────────────────────
      ##
      ## `ceIdentity`, the zero value, writes the container's own bytes and the
      ## manifest carries no encoding field — byte-identical to every tree this
      ## repository has ever published.
      ##
      ## `ceBrotli` writes the object PRE-COMPRESSED and records
      ## `container.encoding` / `storedBytes` / `storedHash` beside the raw
      ## figures, so the bytes are compressed AT REST and transparent in the
      ## browser rather than one or the other.
      ##
      ## THE DEFAULT IS NOT TIMIDITY AND IT IS THIS CAMPAIGN'S OWN RULE.
      ## `ctfs-container.md` §1c: reader support ships everywhere before any
      ## writer emits it. Storing compressed bytes is correct only once the
      ## delivery layer SERVES the `Content-Encoding` — DEL-1b's work, measured
      ## not to exist today (no `_headers`, `_routes.json`, `_redirects` or
      ## `cloudflare_ruleset` anywhere in this tree or in `infra`; §4.1 item 8
      ## measured `identity` and `--compressed` byte-identical with the same
      ## sha256). Flipping this before that lands would hand compressed bytes to
      ## every existing consumer with nothing telling them so.

  KeptTrace* = object
    tx*, reason*: string

  IngestResult* = object
    chain*: string
    scope*: IngestScope
    blocks*: int
    transactions*: int
    withTrace*: int        ## transactions that got a container (ready + divergent)
    tracesKept*: seq[KeptTrace]
      ## Transactions whose new recording differs from the published one at the same address:
      ## the published trace and its record stay.
    divergent*: int        ## recorded, but the effects did not reproduce
    pruned*: int           ## visible to the node, no longer replayable
    containerBytes*: int   ## total bytes of published containers
    # WHAT THE SNAPSHOT HELD, beside what was published. Equal to the four above
    # under `isFull`; under `isCurated` they are the evidence the published set
    # was chosen out of, and a build log that reported only the published side
    # would be the first place the difference went missing.
    observedBlocks*: int
    observedTransactions*: int
    windowFrom*, windowTo*: int
    rebuildRecords*: seq[RebuildRecordCheck]
      ## The snapshot's `rebuildRecords` entries, each checked against its file's
      ## sha256 (`chain/rebuild_records`). An entry that fails counts as no record;
      ## the capture is published either way.
    scopeFellBack*: bool
      ## Whether `isCuratedIfWhole` CHOSE `isFull` because the curated promise
      ## could not be kept over this capture. False both when the scope was
      ## stated outright and when the probe found the promise holds, which are
      ## two different things that a caller can tell apart by reading `scope` —
      ## what this field adds is "a decision happened here", which is the part a
      ## build log must not be silent about.
    unbundledWithdrawn*: seq[tuple[codeHash, why: string]]
      ## The classes this generation shows from their records, whose capture offers
      ## no source bundle, and whose served bundle it could not name in its own
      ## pointer, each with why: each got a withdrawal (`ownPointerFromServed`).
    withheldForDigest*: seq[tuple[txHash, codeHash, why: string]]
      ## The source bundles a capture or its sidecar offered for a class the rule
      ## judges that were withheld because their debug digest, recomputed by the
      ## shared rule from the debug information they carry, is not every recorded
      ## one (`bundleDigestWhyNot`), each with why. A bundle that states no debug
      ## digest is among them ("the bundle records none"), whatever the capture's
      ## artifact entries or the sidecar state, and so is one whose debug symbols
      ## carry other than exactly one `debug_infos` entry, its why naming
      ## `debug-infos-count`.
    bundleConflicts*: seq[BundleConflict]
      ## Every class whose transactions offered bundles that differ in more than
      ## their provenance text, with the one this run published, the other, a
      ## transaction offering each, and the members that differ
      ## (`bundle_choice.chooseSourceBundle`). Empty when there is none. Under
      ## `bcpRefuse` a non-empty list is a refusal instead.
    sidecarNotices*: seq[string]
      ## What the ingest did NOT take from the capture's `artifact-resolution.json`
      ## sidecar, one line each: a sidecar from a runtime revision
      ## `tools/chain/sidecar-runtimes.json` does not list, a sidecar entry whose
      ## binding disagrees with the one the capture states (the capture's is kept),
      ## and a missing binding the sidecar could not supply (the class keeps the
      ## bytecode-level view). Empty when there is nothing to say. Source-Resolution.md
      ## §4.4.

const
  # THE SLUG IS DATA, NOT A CONSTANT. It comes out of the snapshot's provenance,
  # because a second real chain must be a capture-and-publish job rather than a
  # second producer — which is the property the two-producer split was built for.
  #
  # WHAT USED TO BE FIXED HERE, AND WHY IT NO LONGER IS. This module used to refuse the
  # slug `aztec` outright, on the grounds that the synthetic demo owned it. The hazard it
  # named is real and unchanged — "two chains at one slug would overwrite each other's
  # blocks and make real and generated data indistinguishable in a URL" — but the
  # OWNERSHIP has changed: `aztec` is the Aztec mainnet, served at blocktracer.org/aztec,
  # and the fixture is the one that has to move. Deleting the guard would have thrown away
  # a correct rule along with a stale premise, so it is inverted instead and made general:
  # `assertSlugAvailable` refuses a collision in EITHER direction, and the demo is now the
  # producer most likely to trip it.
  # SIX FACTS USED TO BE SPELLED HERE AND ARE NOW READ, and what is left says
  # why the two that remain are not among them.
  #
  # The recorder's identity, the trace schema it writes, the language a source
  # bundle's positions are in, the cost vector, the prestate strategy and the
  # execution selector were all constants in this block or beside their use. Each
  # was a fact about ONE chain compiled into the consumer of every chain, so a
  # second producer would have had to OVERWRITE them rather than supply them —
  # and two of the six fail silently rather than loudly. Cost is a VECTOR, and a
  # single entry built here with a fixed name, unit and token cannot express a
  # chain with two fee dimensions; what it produces instead is a page that looks
  # right and states the wrong cost. The execution selector was one fixed value
  # at four sites, so a chain whose transactions hold two independently
  # debuggable executions collapsed into one unnamed one. All six now come out of
  # the snapshot, and the reader refuses a snapshot that states none rather than
  # choosing on a producer's behalf.
  #
  # THESE TWO ARE NOT CHAIN FACTS, which is why they stay. `profileName` is the
  # recording PROFILE this build asks for — a property of how we record, not of
  # what we record — and the last is the version of our own TraceSelection overlay
  # layer (§2.3b), which is this tree's publication format and not a chain's.
  # Neither names a chain, a VM, a fee token or a language, and neither would be
  # different for a second chain ingested by this same build.
  profileName = "default"
  # `firstTraceSelection` is what a full ingest writes. A delta never moves it: a record that
  # differs from the published one gets a version of its own (`contract/trace_record`).
  firstTraceSelection = "1"

type
  TxClassRecords = object
    ## One transaction's records of each class it executed, as the source-display
    ## decision reads them, gathered before any transaction is rendered.
    inScope, sidecarUsable: bool
    classDoubt: string
      ## why this transaction binds no class at source level
      ## (`source_display.executedClassDoubt`), or ""
    artifactBindings: Table[string, seq[ClassBinding]]
    bundleBindings: Table[string, ClassBinding]
    postHocBinding: Table[string, ClassBinding]
      ## the classes whose binding came from the sidecar; their bundle says
      ## `measuredPostHoc`
    inheritedBinding: Table[string, ClassBinding]
      ## the classes a sidecar-only transaction took from the capture's own
      ## decision, which its bundle states as the deciding bundle does

  OwnDecision = object
    ## The capture's decision for a class, from a transaction with entries of its own.
    txHash: string
    binding: ClassBinding
    artifactHash, debugDigest: string
    postHoc: bool
      ## whether the deciding transaction's binding was itself supplied by the
      ## sidecar, so its bundle says `measuredPostHoc`
    entry: JsonNode
      ## the deciding transaction's artifact entry for the class, which a bundle
      ## re-derived from its release takes its attestation from

  TraceAt = object
    ## Where a run put a transaction's trace, and the recorder its address names.
    dir, recorder, build: string

  ClassVerdict = object
    ## What one transaction with entries of its own decided for a class: whether it
    ## shows the class at source level, and the binding its records state.
    txHash: string
    shown: bool
    stated: ClassBinding

  SideValues = object
    ## What one sidecar entry of a sidecar-only transaction states.
    cls, artifactHash, debugDigest: string
    admitted: bool

proc fileBelow*(root, rel: string): string =
  ## `rel` below `root`, for every object this module writes or looks up in the base. A tree path
  ## is built from what the capture says (a class id, an address, a hash), so one that is not a
  ## path below the tree is refused here, whichever member it came from.
  if not insideTreePath(rel):
    raise newException(ValueError, "'" & rel & "' is not a path below the tree: the capture " &
      "states an identifier that is not one")
  root / rel

proc sameInBase(cfg: IngestConfig, rel, bytes: string): bool =
  ## Delta mode: does the base tree already hold exactly these bytes at `rel`?
  if cfg.baseDir.len == 0: return false
  let b = cfg.baseDir.fileBelow(rel)
  if not fileExists(b) or getFileSize(b) != bytes.len: return false
  readFile(b) == bytes

proc changesPublished(cfg: IngestConfig, dir: string): seq[string] =
  ## Delta mode: the objects below `dir` that this run wrote and the base holds with other
  ## bytes. (`writeBytes` and `writeJson` skip one that is the same.)
  if cfg.baseDir.len == 0 or not dirExists(cfg.outDir / dir): return
  for f in walkDirRec(cfg.outDir / dir, relative = true):
    if fileExists(cfg.baseDir / dir / f): result.add f
  result.sort()

proc baseTraceRecords(cfg: IngestConfig, chain: string): Table[string, seq[string]] =
  ## Delta mode: every version of its own a record has in the base, by the record's file name
  ## (`txStateKey`), those that no generation lists any more included.
  let dir = cfg.baseDir / traceRecordsDir(chain)
  if cfg.baseDir.len == 0 or not dirExists(dir): return
  for kind, p in walkDir(dir, relative = true):
    if kind != pcDir or not p.startsWith(OwnVersionPrefix): continue
    for f in walkDirRec(dir / p): result.mgetOrPut(f.splitFile.name, @[]).add p
  for versions in result.mvalues: versions.sort()

proc isAlwaysWritten(rel: string): bool =
  ## Generation-scoped objects, pointers and the registry are decided by their own
  ## callers (`writeGenShard`) or always written; only content is base-skipped here.
  "/g/" in rel or rel.endsWith("/current.json") or rel.startsWith("registry/")

proc writeJson(cfg: IngestConfig, rel: string, node: JsonNode) =
  let bytes = node.pretty & "\n"
  if not isAlwaysWritten(rel) and cfg.sameInBase(rel, bytes): return
  let p = cfg.outDir.fileBelow(rel)
  createDir parentDir(p)
  writeFile(p, bytes)

proc writeBytes(cfg: IngestConfig, rel: string, bytes: string) =
  if not isAlwaysWritten(rel) and cfg.sameInBase(rel, bytes): return
  let p = cfg.outDir.fileBelow(rel)
  createDir parentDir(p)
  writeFile(p, bytes)

proc writeAddressSegment(cfg: IngestConfig, chain, address: string, node: JsonNode,
                         enc: ChainIdentifierEncoding): string =
  ## Write one segment and return its path, which its own bytes name.
  let bytes = node.pretty & "\n"
  result = addressSegmentPath(chain, address, node["fromBlock"].getInt,
                              node["toBlock"].getInt, bytes, enc)
  cfg.writeBytes(result, bytes)

proc baseListing*(cfg: IngestConfig, chain: string): Table[string, string] =
  ## Delta mode: generation-relative suffix → the path the BASE generation's root
  ## lists for it (which may itself sit under an older generation). Empty when there
  ## is no base, or the base holds no generation for this chain.
  result = initTable[string, string]()
  if cfg.baseDir.len == 0: return
  let cur = cfg.baseDir / "d" / chain / "current.json"
  if not fileExists(cur): return
  let gen = parseJson(readFile(cur)){"generation"}.getStr
  let rootP = cfg.baseDir / "d" / chain / "g" / gen / "root.json"
  if gen.len == 0 or not fileExists(rootP):
    raise newException(ValueError, "delta ingest: the base names generation '" & gen &
      "' for chain '" & chain & "' and holds no root for it at " & rootP &
      ". A base that cannot say what it published cannot be carried forward from.")
  let maps = parseJson(readFile(rootP)){"maps"}
  if maps == nil: return
  for k in ["height", "blocks", "txstate", "addr"]:
    for p in maps{k}.getElems:
      let suf = genScopedSuffix(p.getStr)
      if suf.len > 0: result[suf] = p.getStr

proc baseTraceSelection*(cfg: IngestConfig, chain: string): string =
  ## Delta mode: the version of the trace records the base's generation of `chain` was
  ## sealed against. The first version when there is no base, or none of this chain.
  result = firstTraceSelection
  if cfg.baseDir.len == 0: return
  let cur = cfg.baseDir / "d" / chain / "current.json"
  if fileExists(cur): result = parseJson(readFile(cur)){"traceSelectionVersion"}.getStr(result)

proc baseJson(cfg: IngestConfig, rel: string): JsonNode =
  ## Delta mode: the object the base holds at `rel`, or nil when it holds none.
  if cfg.baseDir.len == 0 or not fileExists(cfg.baseDir / rel): return nil
  try: result = parseJson(readFile(cfg.baseDir / rel))
  except CatchableError as e:
    raise newException(ValueError, "delta ingest: the base's " & rel & " does not parse: " & e.msg)

proc baseTraceVersions(cfg: IngestConfig, baseShards: Table[string, string]): Table[string, string] =
  ## Delta mode: the transactions whose record has a version of its own in the base's
  ## generation, by state key (`txStateKey`).
  for _, rel in baseShards:
    if "/txstate/" notin rel: continue
    let shard = cfg.baseJson(rel)
    if shard == nil:
      raise newException(ValueError, "delta ingest: the base's generation lists " & rel & " and does not hold it")
    if shard{"states"} != nil:
      for key in shard["states"].keys:
        let own = shard["states"][key]{"traceVersion"}
        if own != nil: result[key] = own.getStr
    elif shard{"traceVersion"} != nil:
      result[rel.splitFile.name] = shard["traceVersion"].getStr

proc baseRenderLayer*(cfg: IngestConfig, chain: string): JsonNode =
  ## Delta mode: the `render` the base tree's current generation of `chain` declares
  ## in its root, or nil when it declares none. nil, too, when there is no base or the
  ## base holds no generation of the chain; a base that names a generation and holds
  ## no root for it has already been refused by `baseListing`.
  if cfg.baseDir.len == 0: return nil
  let cur = cfg.baseDir / "d" / chain / "current.json"
  if not fileExists(cur): return nil
  let gen = parseJson(readFile(cur)){"generation"}.getStr
  if gen.len == 0: return nil
  let rootP = cfg.baseDir / "d" / chain / "g" / gen / "root.json"
  if not fileExists(rootP): return nil
  let render = parseJson(readFile(rootP)){"render"}
  if render == nil or render.kind == JNull: nil else: render

proc effectiveRenderLayer*(cfg: IngestConfig, chain: string): JsonNode =
  ## The `render` this generation's root declares (`IngestConfig.renderLayer`): the
  ## configured value for a full ingest, the base's for a delta.
  let asked = cfg.renderLayer
  if cfg.baseDir.len == 0:
    return (if asked == nil or asked.kind == JNull: nil else: asked)
  let base = baseRenderLayer(cfg, chain)
  if asked == nil: return base
  let want = (if asked.kind == JNull: nil else: asked)
  if want != base:
    raise newException(ValueError, "delta ingest: chain '" & chain &
      "' is asked to declare render " & (if want == nil: "none" else: $want) &
      " but its base declares " &
      (if base == nil: "none" else: $base) & ". A delta carries the base's render " &
      "layer forward; a full generation changes it.")
  base

proc baseStatesSourceDecision*(cfg: IngestConfig, chain: string): bool =
  ## Delta mode: whether the base tree's current generation of `chain` states, in its
  ## `summary.json`, that its source pointers were written under the class-decision
  ## rule (`sourceDecision`, Static-Site-Architecture.md §2.1a). False when the base
  ## holds no generation of the chain, or no summary for it.
  if cfg.baseDir.len == 0: return false
  let cur = cfg.baseDir / "d" / chain / "current.json"
  if not fileExists(cur): return false
  let gen = parseJson(readFile(cur)){"generation"}.getStr
  if gen.len == 0: return false
  let summary = cfg.baseDir / "d" / chain / "g" / gen / "summary.json"
  if not fileExists(summary): return false
  parseJson(readFile(summary)){"sourceDecision"}.getStr == SourceDecisionRule

proc pointersAllWritten*(tree, chain: string, written: HashSet[string]): bool =
  ## Whether `written` (the source pointers this run wrote, by tree path) holds every
  ## source pointer `tree` has for `chain`. What a delta over a generation written before
  ## the class-decision rule has to show, of its base and of the tree it writes, before it
  ## states the rule (Static-Site-Architecture.md §2.1a): a pointer it leaves in place may
  ## predate the rule. A tree without one leaves none.
  ##
  ## EVERY DOUBT IS A POINTER LEFT IN PLACE. "None" is only ever read from a listing that
  ## worked: a folder that cannot be listed, a link, or a file where a folder belongs
  ## answers false, and so does a `current.json` that is not a regular file.
  proc isFolder(path: string): bool = entryKind(path) == ekFolder
  var dir = tree
  try:
    for name in ["src", chain]:
      if name notin entriesOf(dir): return true
      dir = dir / name
      if not isFolder(dir): return false
    for cls in entriesOf(dir):
      if not isFolder(dir / cls): return false
      if "current.json" in entriesOf(dir / cls) and
         ("src/" & chain & "/" & cls & "/current.json" notin written or
          entryKind(dir / cls / "current.json") != ekFile): return false
  except OSError:
    return false
  true

proc writeGenShard(cfg: IngestConfig, listing: Table[string, string],
                   rel: string, node: JsonNode): string =
  ## Write a generation-scoped shard, or — when the base generation lists an
  ## identical one — write nothing and return the base's path for the new root to
  ## list. Either way the return value is what the root lists.
  let bytes = node.pretty & "\n"
  let suf = genScopedSuffix(rel)
  if suf in listing and cfg.sameInBase(listing[suf], bytes):
    return listing[suf]
  let p = cfg.outDir.fileBelow(rel)
  createDir parentDir(p)
  writeFile(p, bytes)
  rel

proc orNull(n: JsonNode): JsonNode =
  ## A missing optional key is JSON null, not a nil pointer.
  ##
  ## `JsonNode{"k"}` returns NIL for an absent key, and a nil node embedded in a
  ## `%*` literal segfaults inside `pretty` — not an exception, a SIGSEGV, from a
  ## stack that names `json.nim` and never mentions the snapshot that was short a
  ## key. Every `{}` below is there because the key is genuinely optional, so the
  ## absence has to have a VALUE. Found by a constructed snapshot in
  ## `test_chain_provenance` suite 8 that omitted `preStateReadAt`; the committed
  ## captures all carry every one of these, which is exactly why nothing had ever
  ## reached it.
  if n.isNil: newJNull() else: n

proc shortHash(s: string): string =
  ## A short, stable label for a hash-like string — used in prose, never as an id.
  if s.len <= 12: s else: s[0 .. 9] & "…"

proc readStated(snapPath, txHash, path, member: string, stated: JsonNode,
                statesContainer: bool, present: var bool, mayBeAbsent = true): string =
  ## S5-CONTAINER-BYTES, THE STRONGER CHECK: read the file at `path` ONCE and return the bytes this
  ## reader then uses, refused unless they are the ones the row names. A row stating `member`
  ## (`containerSha256`, `sourcesSha256`) names its file's exact bytes; a row stating
  ## `containerSha256` and no `sourcesSha256` was decided with no sources file, so finding one is
  ## the same refusal (`stated` is the row's `member`, `statesContainer` whether it states
  ## `containerSha256`; both read at the call, where the contract census sees them). Every byte used is checked against the row THIS reader holds, so a producer
  ## replacing a trace (lib/held-containers.mjs moves a replaced block's replay in after saving the
  ## row that names it) is never read as a mix of two blocks, in any order. A row with neither
  ## member is read as before: by size only (`containerBytes`, below).
  ## `present` says whether the file was there. A file that is absent and may not be
  ## (`mayBeAbsent = false`, a container) raises as reading it always did, unless the row
  ## states its digest, which is then the refusal.
  present = fileExists(path)
  let bytes = if present: readFile(path) else: ""
  var problem = ""
  if stated != nil and stated.kind == JString:
    if not present:
      problem = "states " & member & " " & stated.getStr & " and there is no file at " & path
    else:
      let got = sha256Hex(bytes)
      if got != stated.getStr:
        problem = "states " & member & " " & stated.getStr & " and the file at " & path &
                  " has sha256 " & got
  elif member == "sourcesSha256" and statesContainer and present:
    problem = "states its container's digest and no sources digest (it was decided with no " &
              "sources file), and there is a sources file at " & path
  if problem.len == 0 and not present and not mayBeAbsent:
    discard readFile(path)   # the error reading it always gave
  if problem.len > 0:
    raise newException(ValueError,
      RuleContainerBytes &
      "transaction " & shortHash(txHash) & " of " & snapPath & " " & problem &
      ". The follower is replacing this trace, the next run should pass; the same " &
      "transaction refused in three runs in a row is not that, and is an error. " &
      ruleStatement("S5-CONTAINER-BYTES"))
  bytes

proc servedContainer(cfg: IngestConfig, dir, rawHash: string, rawBytes: int): string =
  ## Delta mode: the stored bytes of the container that the base serves in trace directory
  ## `dir`, when it is this recording under this run's encoding; "" when there is none. A trace
  ## is never written over at its address, so what is published there keeps its bytes, whatever
  ## quality packed it. Its manifest has to describe it: the raw length and hash are this
  ## recording's, the stored ones are the file's.
  if cfg.baseDir.len == 0: return
  let manifest = cfg.baseDir.fileBelow(dir / "manifest.json")
  let file = cfg.baseDir.fileBelow(dir / "trace.ct")
  if not fileExists(manifest) or not fileExists(file): return
  var c: JsonNode
  try: c = parseJson(readFile(manifest)){"container"}
  except CatchableError: return
  if c == nil or c.kind != JObject or c{"file"}.getStr != "trace.ct" or
     c{"encoding"}.getStr != $cfg.containerEncoding or
     c{"hash"}.getStr != rawHash or c{"bytes"}.getInt(-1) != rawBytes: return
  let stored = readFile(file)
  if stored.len == c{"storedBytes"}.getInt(-1) and contentHashSha1(stored) == c{"storedHash"}.getStr:
    result = stored

proc storedContainer(cfg: IngestConfig, dir, txHash: string, raw: var RawContainer): string =
  ## The bytes to store for the recording `raw` of trace directory `dir`: the ones the base
  ## serves, else the ones an earlier run packed, else packed now.
  if cfg.containerEncoding == ceIdentity: return raw.data
  let quality = if cfg.containerQuality > 0: cfg.containerQuality else: BrotliQuality
  result = cfg.servedContainer(dir, raw.hash, raw.bytes)
  if result.len > 0:
    cfg.packStore.dropPacked(raw, cfg.containerEncoding, quality)
    return
  result = cfg.packStore.packed(raw, cfg.containerEncoding, quality)
  if result.len > 0: return
  raw.load()
  let encoded = encodeContainer(raw.data, cfg.containerEncoding, quality)
  if not encoded.ok:
    raise newException(ValueError,
      "cannot publish the container for " & shortHash(txHash) & ": " & encoded.why)
  result = encoded.data
  cfg.packStore.keepPacked(raw, cfg.containerEncoding, quality, result)

proc rawContainer(cfg: IngestConfig, listed: Table[string, ListedContainer],
                  snapPath, txHash, rel, path: string, stated: JsonNode): RawContainer =
  ## The recording of a row, `rel` as the row names it: from `path`, its place in the snapshot
  ## folder, read whole; or from the file the delta lists for it, read only when the pack store
  ## doesn't know it. `path` is put together at the call, where the contract census sees which
  ## member of the row names it.
  if rel notin listed:
    var present = false
    result.data = readStated(snapPath, txHash, path, "containerSha256", stated, true, present,
                             mayBeAbsent = false)
    result.bytes = result.data.len
    result.path = path
    result.hash = contentHashSha1(result.data)
    return
  let c = listed[rel]
  if stated != nil and stated.kind == JString and stated.getStr != c.sha256:
    raise newException(ValueError, RuleContainerBytes & "transaction " & shortHash(txHash) & " of " & snapPath &
      " states containerSha256 " & stated.getStr & " and the file listed for it, " & c.path & ", has sha256 " &
      c.sha256 & ". " & ruleStatement("S5-CONTAINER-BYTES"))
  result = cfg.packStore.knownRaw(c)
  if result.hash.len == 0 or cfg.containerEncoding == ceIdentity:
    result.load()
    if looksLikeContainer(result.data): cfg.packStore.rememberRaw(result)

proc sourceBundleObject(chain, codeHash, provider, language: string,
                        files: seq[tuple[path, content: string]],
                        attestation: JsonNode): JsonNode =
  ## The source bundle object `writeSourceBundleObject` publishes, built by itself so a
  ## bundle re-derived from a release (`ownPointerFromServed`) is built by the same
  ## code and can be compared with a served one byte for byte.
  ##
  ## THE SAME OBJECT SHAPE AS `demo/generator.nim`'s `writeSourceBundle`, and it
  ## is DUPLICATED rather than imported, deliberately. The demo generator is the
  ## synthetic producer; importing it here would put a fixture-shaped module on
  ## the real chain's path and give this module an opinion about `nargo`
  ## versions and vendored tracer commits that it has not measured. The two
  ## producers emit the same CONTRACT, which is the thing that has to agree, and
  ## the validator checks that agreement over both trees.
  ##
  ## WHAT MAKES THE TRACE READABLE. The CTFS container carries no source text
  ## (Trace-Artifacts.md §2.5), so without a bundle whose `sources` keys match
  ## the paths the container interned, every step resolves to a position in a
  ## file the viewer cannot display. The keys here are the driver's, byte for
  ## byte — absolute upstream CI build paths — and nothing in this module
  ## rewrites them.
  ##
  ## THE ONE ORDERING DECISION. `files` is sorted by path before the object is
  ## built, because the bundle is content-addressed by its own pretty-printed
  ## bytes and JSON object order is insertion order. A bundle whose key order
  ## followed whatever the driver happened to emit would give a different id on a
  ## rerun of the same capture, which the determinism check diffs.
  var srcs = newJObject()
  var ordered = files
  ordered.sort(proc (x, y: auto): int = cmp(x.path, y.path))
  for f in ordered:
    srcs[f.path] = %*{"content": f.content}
  # NO `compiler` BLOCK, AND THAT IS THE HONEST SHAPE. The demo generator fills
  # one because it vendored a container it compiled itself and knows the nargo
  # version and tracer commit that produced it. This producer knows neither: the
  # artifact was fetched from a distributor and proved against the chain's
  # `artifactHash`, which commits to the artifact and not to the toolchain that
  # built it. An invented `{"name": "nargo", "version": ""}` would be a field a
  # reader could take for a measurement, so what is published instead is the
  # attestation that WAS measured, under `debug`.
  let bundle = %*{
    "schema": ContractVersion,
    "codeHash": codeHash,
    "chain": chain,
    # `full`: the bundle carries the whole file set the artifact's `file_map`
    # named, which is what makes every position in the recording resolvable.
    "match": "full",
    # WHO SERVED IT, IN ITS OWN WORDS — e.g.
    # `npm:@aztec/protocol-contracts@5.3.0-nightly.20260819 FeeJuice`. This is a
    # provenance string, not a verification claim: see `corroboration` in
    # `debug`, and the paragraph about it in this module's header.
    "provider": provider,
    # THE LANGUAGE IS THE BUNDLE'S OWN AND IS NOT NAMED HERE. It used to be a
    # constant in this module — the language of a contract compiled by one
    # ecosystem's toolchain, asserted over every bundle of every chain — so a
    # bundle and the language it was published under could not be checked against
    # each other, because only one of them existed. It now travels with the
    # bundle that carries the positions the language describes, which is the one
    # place the two cannot disagree.
    #
    # AND AN UNSTATED LANGUAGE IS PUBLISHED UNSTATED. A bundle whose producer
    # names no language publishes none and the manifest beside it claims none
    # (see `bundleLanguages` at the call site). Naming one here on the producer's
    # behalf is the defect this replaces, one indirection further in.
    "language": language,
    "sources": srcs,
    "debug": attestation}
  bundle

proc writeSourceBundleObject(cfg: IngestConfig, chain, codeHash: string,
                             bundle: JsonNode): string =
  ## Publish a bundle object already built (by `sourceBundleObject`, or joined from
  ## several of them by `bundle_choice.joinSourceBundles`) and its pointer, and return
  ## its `sourceBundleId`.
  # `writeJson` emits exactly `pretty & "\n"`, so hashing that string content-
  # addresses the bytes actually published.
  let bundleId = sourceBundleId(bundle)
  # The filename must be the id with ONLY its algorithm tag stripped. A consumer
  # reaching the bundle through a manifest's `sourceBundles` has no pointer to
  # read, so it reconstructs this path from the id alone and may not assume any
  # further shortening (blocktracer_client/paths.nim `shortBundleHash`).
  # The pointer names the bundle by its id AND by this path, and a reader admits it
  # only when the two are one bundle (`source_display.readSourcePointer`), so both
  # are built by the function that reader checks them with.
  let rel = sourceBundleObjectPath(chain, codeHash, bundleId)
  cfg.writeJson(rel, bundle)
  # Only `current.json` ever moves; bundle objects are immutable (§5).
  cfg.writeJson(sourcePointerPath(chain, codeHash),
    %*{"chain": chain, "codeHash": codeHash, "sourceBundleId": bundleId,
       "bundle": rel})
  bundleId

proc bundleDigestWhyNot(cfg: IngestConfig, bundle: JsonNode,
                        recorded: openArray[tuple[where, digest: string]]): string =
  ## THE DEBUG DIGEST OF A BUNDLE THE CAPTURE OR ITS SIDECAR OFFERS, RECOMPUTED
  ## (SEC-962; Source-Resolution.md §4.4). `""` when the digest the shared rule gives
  ## over the bundle's own `debugSymbols.public_dispatch` and `fileMap`, with its
  ## `files` exactly the file map's (`cfg.debugDigest`), is non-empty and equals every
  ## digest the capture and the sidecar record for the class (`recorded`, each with
  ## where it is recorded); otherwise why the bundle is withheld. No stored digest is
  ## trusted: a bundle whose files or debug symbols were altered after the runtime
  ## digested them recomputes to another value, and a digest recorded over other
  ## inputs is a mismatch. A record that states no digest (`digest` empty) never
  ## matches, so a bundle with no digest of its own is withheld. Debug symbols that
  ## carry other than exactly one `debug_infos` entry do not recompute: the tool
  ## refuses them as `debug-infos-count`, as the runtime does.
  if cfg.debugDigest == nil:
    return "its debug digest cannot be recomputed here (no digest tool is configured)"
  let d = cfg.debugDigest(bundle)
  if not d.ok: return "its debug digest cannot be recomputed: " & d.why
  if d.debugDigest.len == 0: return "its debug digest recomputes to nothing"
  for r in recorded:
    if r.digest != d.debugDigest:
      return "its debug digest recomputes to " & d.debugDigest & ", and " & r.where &
        " records " & (if r.digest.len == 0: "none" else: r.digest)
  ""

proc writeSourceWithdrawal(cfg: IngestConfig, chain, codeHash: string) =
  ## Publish the pointer that withdraws a class this run shows at the bytecode level
  ## (`source_display.withdrawalPointer`; docs/data-contract.md, "A source pointer").
  ##
  ## A published object is never deleted, so a pointer an earlier run wrote for the
  ## class, in a delta's base or in an older full generation, stays in the store and
  ## would go on admitting it. Writing this pointer is what replaces it: every reader
  ## takes it as "not admitted" (`source_display.admissionOf`). It is written for
  ## every class the run withholds, not only for one an older pointer is known to
  ## admit, because a full generation cannot see what the store already holds.
  cfg.writeJson(sourcePointerPath(chain, codeHash), withdrawalPointer(chain, codeHash))

type
  BundleWorkKind = enum
    bwAdmitted        ## the bundle may be published for its class
    bwWithheld        ## the class may not be shown, or no record admits a file
    bwWithheldDigest  ## its debug digest does not recompute to every recorded one
  BundleWorkItem = object
    ## One bundle a transaction's capture carries, as the bundle pre-pass read it.
    kind: BundleWorkKind
    codeHash: string
    why: string                                   ## why it was withheld
    bundleId: string                              ## bwAdmitted: the id of this offer
    provider, language: string                    ## bwAdmitted only, and below
    files: seq[tuple[path, content: string]]
    attestation: JsonNode

proc servedBundleId(cfg: IngestConfig, chain, codeHash: string): string =
  ## The bundle the class's pointer names before this run writes it: the tree's own
  ## pointer (a follower's tree keeps the previous tick's), else a delta's base. ""
  ## for no pointer, a withdrawal, or one that cannot be read; `chooseSourceBundle`
  ## then gives no bundle the preference of being published.
  for root in [cfg.outDir, cfg.baseDir]:
    if root.len == 0: continue
    let p = root.fileBelow(sourcePointerPath(chain, codeHash))
    if fileExists(p):
      try:
        return parseJson(readFile(p)){"sourceBundleId"}.getStr
      except CatchableError:
        return ""
  ""

type
  BundleConflictError* = object of ValueError
    ## A fixed capture build refused the conflicts between the bundles its
    ## transactions offer for one class (`IngestConfig.bundleConflicts`).
    conflicts*: seq[BundleConflict]

proc newBundleConflictError(conflicts: seq[BundleConflict], msg: string):
    ref BundleConflictError =
  result = newException(BundleConflictError, msg)
  result.conflicts = conflicts

type
  ServedReuse = object
    ## What a generation writes for a class it judges and shows whose capture offers
    ## no bundle (`ownPointerFromServed`).
    reuse: bool               ## write an admitted pointer naming the served bundle
    sourceBundleId, bundle: string
    why: string               ## otherwise, why a withdrawal is written

proc ownPointerFromServed(cfg: IngestConfig, chain, codeHash: string,
                          decision: OwnDecision): ServedReuse =
  ## THE POINTER A GENERATION WRITES FOR A JUDGED CLASS ITS CAPTURE OFFERS NO BUNDLE
  ## FOR (Static-Site-Architecture.md §2.1a). It never reuses the served pointer and
  ## trusts no digest stored anywhere, in the served store or beside it. It writes its
  ## own pointer naming the bundle the served pointer (a delta's base) names only
  ## when it can re-derive that bundle from first principles, and otherwise a
  ## withdrawal:
  ##
  ## * the decision's binding is `pinned-package`, its pin is EXACTLY a release
  ##   `tools/chain/source-display.json` lists, and its origin names that release and
  ##   the contract artifact;
  ## * the release is fetched and checked against the list's `integrity`, and the
  ##   class's debug digest and every per-file source digest are recomputed from its
  ##   bytes with the shared digest rule (`cfg.rederive`);
  ## * the recomputed debug digest is this generation's decision's (its capture's own
  ##   records);
  ## * the current list admits the served bundle through the one admission function;
  ## * every source file of the served bundle hashes to the recomputed digest for its
  ##   path, and no path is missing or extra (`bundleSourceDigestFindings`);
  ## * the served bundle equals, byte for byte, the bundle this generation builds from
  ##   the re-derived files and its own records (`sourceBundleObject`), binding, pin
  ##   and admission included.
  ##
  ## A full generation has no served pointer to read, and withdraws. A served pointer
  ## that is malformed, or present and unreadable, refuses the capture by name: what
  ## it means cannot be known, so neither pointer may be written.
  if cfg.baseDir.len == 0:
    return ServedReuse(why: "a full generation has no served pointer to read")
  let rel = sourcePointerPath(chain, codeHash)
  let read = fileReader([cfg.baseDir])
  let pr = read(rel)
  if pr.found and pr.error.len > 0:
    raise newException(ValueError, "the served source pointer " & rel &
      " cannot be read: " & pr.error & " (Static-Site-Architecture.md §2.1a)")
  let p = readSourcePointer((if pr.found: pr.node else: nil), chain, codeHash)
  case p.kind
  of pkAbsent: return ServedReuse(why: "no pointer is served for the class")
  of pkWithheld: return ServedReuse(why: "the served pointer withdraws the class")
  of pkRefused:
    raise newException(ValueError, "the served source pointer " & rel &
      " cannot be acted on: " & p.why & " (Static-Site-Architecture.md §2.1a)")
  of pkNames: discard
  # ONLY A `pinned-package` BUNDLE CAN BE RE-DERIVED, from a release the list pins.
  let d = decision.binding
  if d.binding != PinnedPackageBinding or not d.hasPin:
    return ServedReuse(why: "only a pinned-package class can be re-derived, and this " &
                       "generation decided " & describe(d))
  var release: AllowedRelease
  var listed = false
  for r in allowedReleases():
    if r.name == d.pin.name and r.version == d.pin.version and
       r.integrity == d.pin.integrity:
      release = r
      listed = true
  if not listed:
    return ServedReuse(why: "the decision's pin is not a release the list pins")
  let origin = d.origin
  let prefix = "npm:" & release.name & "@" & release.version & " "
  let contract = (if origin.startsWith(prefix): origin[prefix.len .. ^1] else: "")
  if contract.len == 0 or not contract.allCharsInSet(IdentChars):
    return ServedReuse(why: "the decision's origin '" & origin & "' does not name " &
                       "the pinned release and one contract artifact")
  if cfg.rederive == nil:
    return ServedReuse(why: "re-derivation from the pinned release is not available")
  # The release, fetched and checked against the list's integrity.
  let r = cfg.rederive(release, contract)
  if not r.ok:
    return ServedReuse(why: "the class cannot be re-derived: " & r.why)
  # The recomputed debug digest is this generation's own decision's.
  if r.debugDigest.len == 0 or r.debugDigest != decision.debugDigest:
    return ServedReuse(why: "the debug digest recomputed from the release (" &
                       r.debugDigest & ") is not this generation's decision's (" &
                       decision.debugDigest & ")")
  # The current list admits the served bundle, through the one admission function.
  let a = admissionOf(chain, codeHash, true, false, read)
  if a.error.len > 0:
    raise newException(ValueError, "the served source pointer " & rel &
      " cannot be acted on: " & a.error & " (Static-Site-Architecture.md §2.1a)")
  if not a.admitted or a.sourceBundleId != p.sourceBundleId:
    return ServedReuse(why: "the current source-display list does not admit the " &
                       "served bundle: " & a.why)
  let bundlePath = cfg.baseDir / p.bundle
  let served = readFile(bundlePath)
  var servedNode: JsonNode
  try: servedNode = parseJson(served)
  except CatchableError:
    return ServedReuse(why: "the served bundle " & p.bundle & " is not JSON")
  # Every served source file against the digest recomputed for its path.
  let fileFindings = bundleSourceDigestFindings(servedNode, r.fileDigests)
  if fileFindings.len > 0:
    return ServedReuse(why: "the served bundle's source files differ from the " &
                       "release's: " & fileFindings.join("; "))
  # The served bundle, byte for byte, against the one re-derived here.
  let e = (if decision.entry == nil: newJObject() else: decision.entry)
  let distributors = e{"agreeingDistributors"}
  var attestation = %*{
    "artifactHash": orNull(e{"artifactHash"}),
    "debugDigest": r.debugDigest,
    "shape": orNull(e{"shape"}),
    "corroboration": orNull(e{"corroboration"}),
    "agreeingDistributors": (if distributors != nil and distributors.kind == JArray:
                               distributors else: newJArray())}
  attestation["binding"] = %d.binding
  attestation["pin"] = %*{"name": d.pin.name, "version": d.pin.version,
                          "integrity": d.pin.integrity}
  if decision.postHoc: attestation["measuredPostHoc"] = %true
  let rederived = sourceBundleObject(chain, codeHash, origin, r.language, r.files,
                                     attestation).pretty & "\n"
  if rederived != served:
    return ServedReuse(why: "the served bundle is not byte for byte the bundle " &
                       "re-derived from the release")
  ServedReuse(reuse: true, sourceBundleId: p.sourceBundleId, bundle: p.bundle)

proc publishedDecisionId(cfg: IngestConfig, chain: string,
                         edges: openArray[CodeEdge], judged: bool): string =
  ## `displayDecisionId` (Trace-Artifacts.md §2.1a) for a transaction whose code
  ## edges are `edges`, from the `/src` pointers as the tree will serve them (this
  ## run's output, then a delta's base), through the function the client derives
  ## the address with (`display_decision.decisionFromPointers`). A pointer this
  ## run cannot read is refused: the trace's address would be a guess.
  var hashes: seq[string]
  for e in edges: hashes.add e.codeHash
  let d = decisionFromPointers(chain, hashes, judged, false,
                               fileReader([cfg.outDir, cfg.baseDir]))
  if d.error.len > 0:
    raise newException(ValueError,
      "cannot derive the display decision of a trace in chain '" & chain & "': " &
      d.error & " (Trace-Artifacts.md §2.1a)")
  d.id

proc publishedProvenanceKind*(outDir, slug: string): string =
  ## What has already been published under `slug` in this tree, or "" for nothing.
  ##
  ## Read from the generation's own `summary.json` rather than guessed from the slug,
  ## which is the rule the product follows everywhere else: keying on a name survives
  ## exactly until someone renames a chain.
  let cur = outDir / "d" / slug / "current.json"
  if not fileExists(cur): return ""
  let gen = parseJson(readFile(cur)){"generation"}.getStr
  if gen.len == 0: return ""
  let summary = outDir / "d" / slug / "g" / gen / "summary.json"
  if not fileExists(summary): return ""
  parseJson(readFile(summary)){"provenance"}{"kind"}.getStr

proc assertSlugAvailable*(outDir, slug, claimantKind: string) =
  ## Refuse to publish `slug` over a chain another producer already published there.
  ##
  ## THE RULE, NOT THE SLUG. The old form of this guard named `aztec` and protected the
  ## demo; naming a slug made it a statement about one chain that went stale the moment
  ## ownership moved. This one states the invariant instead — one slug, one producer —
  ## so it keeps holding whichever producer is the incumbent.
  ##
  ## Re-publishing the SAME kind over itself is allowed: that is a regeneration, which is
  ## what every build does, and what the determinism check diffs.
  let incumbent = publishedProvenanceKind(outDir, slug)
  if incumbent.len == 0 or incumbent == claimantKind: return
  raise newException(ValueError,
    RuleChainUnique &
    "the slug '" & slug & "' is already published in this tree by a '" & incumbent &
    "' chain (see " & (outDir / "d" / slug / "current.json") & "), and a '" &
    claimantKind & "' chain is claiming it. Two chains at one " &
    "slug would overwrite each other's blocks and make real and generated data " &
    "indistinguishable in a URL. Give one of them a different slug.")

const SurveyBlocks* = 24
  ## How many blocks a curated build publishes for a chain that recorded NOTHING.
  ##
  ## Such a chain still has to appear — it is real, it is being watched, and the
  ## watch is the reason the site will one day have a trace from it — but 994
  ## blocks of it is a block list, not an exhibit. Two dozen is enough for the
  ## list to show the cadence and for the banner's numbers to be checkable
  ## against it on the same page.

type
  CurationWindow* = object
    ## The contiguous block range a curated build publishes.
    lo*, hi*: int
    found*: bool
    why*: string   ## the rule that produced it, in words, for the banner

proc curationWindow*(blockHeights: seq[int];
                     recorded, traceless: seq[int];
                     positioned: seq[int] = @[]): CurationWindow =
  ## The window in which EVERY transaction carries a trace.
  ##
  ## `blockHeights` ascending; `recorded` are the heights of transactions that
  ## produced a container, `traceless` the heights of the ones that did not.
  ##
  ## THE RULE IS AN INVARIANT, NOT A PREFERENCE, and that is why it is computed
  ## rather than configured. "Publish the last N blocks" would have been one line
  ## and would satisfy the request on today's data by luck: the mainnet capture
  ## happens to end in a quiet stretch, so its last 24 blocks happen to hold no
  ## transaction. The moment a transaction settles in that stretch and is not
  ## replayable, an N-block rule publishes it and the promise this whole change
  ## exists to make — every transaction here opens — is silently false. So the
  ## window is DELIMITED BY the traceless transactions rather than sized past
  ## them, and `ingestSnapshot` re-checks the invariant over what it is about to
  ## write rather than trusting this proc to have held it.
  ##
  ## Two shapes, because there are two situations:
  ##
  ##   * SOMETHING WAS RECORDED. The window is the span of the recordings, cut at
  ##     whichever traceless transactions bound it. Where traceless transactions
  ##     split the recordings into several such runs, the run holding the most
  ##     recordings wins, and the NEWEST wins a tie — a demo should be looking at
  ##     the most recent thing the chain let it record.
  ##   * NOTHING WAS RECORDED. There is no span to take, so the window is the
  ##     newest run of blocks that settled no transaction at all, capped at
  ##     `SurveyBlocks`. It publishes real blocks and no transactions, which is
  ##     an honest picture of a chain nothing has been recorded from yet, and it
  ##     satisfies the invariant vacuously rather than by exception.
  result.found = false
  if blockHeights.len == 0: return
  let lowest = blockHeights[0]
  let highest = blockHeights[^1]

  var isTraceless = initTable[int, bool]()
  for h in traceless: isTraceless[h] = true

  if recorded.len > 0:
    # The delimiters around each recording, as a (below, above) pair. Recordings
    # sharing a pair are in the same run.
    var runs = initTable[string, seq[int]]()
    var order: seq[string]
    for h in recorded:
      var below = lowest - 1
      var above = highest + 1
      for t in traceless:
        if t < h and t > below: below = t
        if t > h and t < above: above = t
      let key = $below & ":" & $above
      if key notin runs:
        runs[key] = @[]
        order.add key
      runs[key].add h
    # WHICH RUN, AND THE ORDER OF THE THREE QUESTIONS. `positioned` names the
    # heights whose recording resolves to SOURCE — real (path, line, column) on
    # its steps — and a run holding one wins over a run that does not, however
    # many more recordings that other run has.
    #
    # This is a refinement of "most recordings wins", not a weakening of it. The
    # invariant is untouched: runs are still delimited by the traceless
    # transactions, every transaction in the chosen window still opens a
    # container that steps, and `ingestSnapshot` still re-checks that over what
    # it is about to write. What changes is only WHICH satisfying run is
    # published, and the count was always a proxy for "the richest exhibit"
    # rather than a value in itself.
    #
    # It was measured deciding the wrong way. The 2026-09-02 testnet capture
    # recorded twenty transactions in two runs split by a refusal at 67019:
    # three below it — including 0x20ed5b91…, the only transaction this
    # repository has ever captured from a real chain that positions steps
    # against real Noir — and sixteen above it, every one of them rung 3 over a
    # contract with no published artifact. Sixteen beat three, so the site
    # published the sixteen and dropped the one thing a visitor could open the
    # source of. A demo choosing the larger pile of identical bytecode listings
    # over its only source-level recording is the count being read as the goal.
    var bestKey = ""
    var bestCount = 0
    var bestHi = 0
    var bestSource = false
    var isPositioned = initTable[int, bool]()
    for h in positioned: isPositioned[h] = true
    for key in order:
      let hs = runs[key]
      var hi = hs[0]
      var hasSource = false
      for h in hs:
        hi = max(hi, h)
        if isPositioned.getOrDefault(h, false): hasSource = true
      # Source first; then most recordings; then the newest breaks the tie.
      let better =
        if hasSource != bestSource: hasSource
        elif hs.len != bestCount: hs.len > bestCount
        else: hi > bestHi
      if bestKey.len == 0 or better:
        bestKey = key
        bestCount = hs.len
        bestHi = hi
        bestSource = hasSource
    var lo = bestHi
    for h in runs[bestKey]: lo = min(lo, h)
    result = CurationWindow(lo: lo, hi: bestHi, found: true,
      why: "This chain publishes the blocks its recordings span — blocks " &
           $lo & "–" & $bestHi & " — so that every transaction on it opens a " &
           "container that steps." &
           (if bestSource:
              " This span was chosen over a longer one because a transaction " &
              "in it resolves to source."
            else: ""))
    return

  # NOTHING RECORDED. Every maximal run of consecutive blocks that settled no
  # transaction is a candidate, and the choice between them is SIZE FIRST,
  # recency second.
  #
  # "The newest such run" was the first rule and it is not stable enough to
  # publish: the run above the newest transaction shrinks by one every time the
  # chain settles another, and it was measured doing exactly that — a mainnet
  # transaction arrived in block 67764 and the published window went from 24
  # blocks to 8 between two builds. At one transaction it would be a single
  # block, which is a chain page that looks broken while being correct.
  #
  # So a run of at least `SurveyBlocks` wins over a shorter one however recent,
  # and among those the newest wins; its newest `SurveyBlocks` blocks are what
  # is published. Where no run is that long the newest run is taken whole, which
  # is the honest floor: the alternative is publishing a block that settled a
  # transaction nothing can open, and the size of the page is not worth that.
  var runs: seq[tuple[lo, hi: int]]
  var i = blockHeights.len - 1
  while i >= 0:
    if isTraceless.getOrDefault(blockHeights[i], false):
      dec i
      continue
    let hi = blockHeights[i]
    var lo = hi
    while i - 1 >= 0 and blockHeights[i - 1] == blockHeights[i] - 1 and
          not isTraceless.getOrDefault(blockHeights[i - 1], false):
      dec i
      lo = blockHeights[i]
    runs.add (lo: lo, hi: hi)
    dec i
  if runs.len == 0: return
  # `runs` is newest-first by construction, so the FIRST match on each pass is
  # already the newest one and no tie-break is spelled twice.
  var chosen = runs[0]
  for r in runs:
    if r.hi - r.lo + 1 >= SurveyBlocks:
      chosen = r
      break
  let hi = chosen.hi
  let lo = max(chosen.lo, hi - SurveyBlocks + 1)
  result = CurationWindow(lo: lo, hi: hi, found: true,
    why: "Nothing on this chain has been recorded yet, so there is no span of " &
         "recordings to publish. What is published is a run of blocks that " &
         "settled no transaction at all — blocks " & $lo & "–" & $hi &
         " — which keeps the promise that every transaction here opens, and " &
         "keeps it without publishing a transaction that does not.")

func isStatedRefusal*(t: JsonNode): bool =
  ## A row the capture REFUSED and said why: `outcome` `refused` with the
  ## producer's sentence in `reason`. It publishes no container, and it is not a
  ## row the capture skipped — it is the chain's own boundary, stated.
  t{"outcome"}.getStr == "refused" and t{"reason"}.getStr.len > 0

proc extendOverStatedRefusals*(w: CurationWindow; blockHeights: seq[int];
                               allStated, withRows: seq[int]): CurationWindow =
  ## A curated window, widened over the adjacent blocks whose EVERY transaction
  ## was refused with a stated reason (operator decision, 2026-10-27).
  ##
  ## THE PROMISE CHANGES BY EXACTLY ONE CLAUSE: every transaction on a curated
  ## chain opens a container that steps, OR SAYS WHY IT CANNOT. A refusal with a
  ## sentence is the chain's boundary made visible — Sui's protocol-36 rows say
  ## the execution layer has no trace hooks — and hiding it hid the floor the
  ## Debug control enforces. A row with no sentence (not attempted, pruned) is
  ## still a delimiter: "we did not look" is not a boundary.
  ##
  ## EXTENDED, NEVER RE-CHOSEN. The run is chosen exactly as before, by
  ## `curationWindow`, and only its edges move. Treating stated refusals as
  ## non-delimiters instead was simulated and REJECTED: on `aztec-testnet` it
  ## merged two runs across the refusal at 67019, the merged run won, and the
  ## published window jumped from 63642–63675 to 67010–67055 — every page of the
  ## old window a 404 on a chain production serves. Walking outward cannot move
  ## a window away from where it was, only grow it.
  ##
  ## Blocks with no row are crossed on the way to a stated block and never
  ## form an edge on their own, so a widened window still ends on a block that
  ## settled something. The walk stops at the first block holding any row that
  ## is not a stated refusal, a recording included: a recording beyond the edge
  ## belongs to another run.
  result = w
  if not w.found or blockHeights.len == 0: return
  var stated = initTable[int, bool]()
  for h in allStated: stated[h] = true
  var rows = initTable[int, bool]()
  for h in withRows: rows[h] = true
  let loIdx = blockHeights.find(w.lo)
  let hiIdx = blockHeights.find(w.hi)
  if loIdx < 0 or hiIdx < 0: return
  var i = loIdx - 1
  while i >= 0:
    let h = blockHeights[i]
    if stated.getOrDefault(h, false): result.lo = h
    elif rows.getOrDefault(h, false): break
    dec i
  i = hiIdx + 1
  while i < blockHeights.len:
    let h = blockHeights[i]
    if stated.getOrDefault(h, false): result.hi = h
    elif rows.getOrDefault(h, false): break
    inc i
  if result.lo != w.lo or result.hi != w.hi:
    result.why = w.why & " The span is widened to blocks " & $result.lo &
      "–" & $result.hi & " over the adjacent blocks where every transaction " &
      "was refused with a stated reason, so each of those says why it has no " &
      "trace instead of being left out."

proc objectAt(nodes: seq[JsonNode], i: int): JsonNode =
  ## The `i`th of `nodes` when it is a JSON object, else JSON null: a per-entry record kept beside
  ## a sidecar's entries (`classSource`), read back by the entry's position. A helper rather than
  ## an index expression, so the member census reads no wildcard member here.
  if i >= 0 and i < nodes.len and nodes[i] != nil and nodes[i].kind == JObject: nodes[i]
  else: newJNull()

proc ingestSnapshot*(cfg: IngestConfig): IngestResult =
  ## Read the snapshot and write the real chain's whole generation.
  let snapPath = cfg.snapshotDir / "snapshot.json"
  let listedContainers = readContainerList(cfg.snapshotDir)
  if not fileExists(snapPath):
    raise newException(IOError, RuleSnapshotPresent & "chain snapshot not found: " & snapPath)
  let snap = parseJson(readFile(snapPath))
  # ── THE VERSION GATE, AGAINST AN ENUMERATED SET RATHER THAN ONE LITERAL ────
  #
  # This was `!= "blocktracer/chain-snapshot@1"` against a literal spelled here
  # and at nine other sites. What that could not express is what happened: ING-3
  # made `refusalReason` MANDATORY on every untraced row — `auditRefusals` refuses
  # a snapshot without it, in the write path of every producer — while the token
  # stayed `@1`. The proof it is not an additive change, which is all §3 permits
  # inside one version, is that `tools/chain/migrate-refusal-reasons.mjs` had to be
  # written: the committed `@1` captures could not pass the gate their own
  # producers now run. So `@1` named two incompatible shapes and nothing in an
  # artifact could say which.
  #
  # `@1` IS STILL READ, AND READ WHOLE. §3's rule is that a version the reader
  # does not SUPPORT is refused by name rather than misread, and §5.2's that an
  # unknown token is never partially read. `@1` is enumerated in
  # `tools/chain/snapshot-format.json` and every member of it is consumed here —
  # the one member `@2` adds is the one this reader already treated as optional
  # (see the `rr` block below). Nothing is skipped and nothing is guessed. A token
  # outside the list is refused by name, naming what this build does accept.
  #
  # The difference the token makes is enforced rather than advertised: on `@2` an
  # untraced row without a `refusalReason` raises, naming the row. A version whose
  # only difference the reader does not act on is a label.
  let snapFormat = snap{"format"}.getStr
  if not isReadableSnapshotFormat(snapFormat):
    raise newException(ValueError,
      RuleFormatUnknown &
      "unsupported chain snapshot format '" & snapFormat & "' in " & snapPath &
      "; this build reads " & readableSnapshotFormatList() &
      ". Refused by name rather than read in part — a snapshot half-read against " &
      "the wrong schema publishes a chain that never existed. An older tree is " &
      "brought forward with tools/chain/migrate-refusal-reasons.mjs, then " &
      "tools/chain/migrate-chain-facts.mjs, then " &
      "tools/chain/migrate-retired-values.mjs.")
  let requireRefusalReason = snapshotRequiresRefusalReason(snapFormat)

  # ── §5.3's FACTS: WHAT THE TOKEN PROMISES, AND WHAT THE READER DOES ────────
  #
  # From `@3` on the facts are MANDATORY members (Data-Contract.md §5.2a,
  # CPC-7), so a snapshot short of one broke a promise its own token made, and
  # the refusal says so. On `@1`/`@2` the same absence is refused too — the
  # behaviour this reader has had since the facts were lifted out of it — and
  # that is a decision rather than an oversight (operator ruling 2026-12-19,
  # q-20261219T015711-97a463): the published contract has no "not stated" form
  # for any of the four. A trace address is derived from the recorder and the
  # execution selector, a manifest must carry a `prestateStrategy` from §1.4's
  # closed set, and a transaction's `cost` and `executions` are required
  # published members — so reading an older snapshot without them would mean
  # this reader choosing a value or inventing a published shape, and §5.3
  # forbids the first while §3's additive rule makes the second its own design.
  #
  # So the TOKEN decides only the sentence. Both refusals cite the member and
  # the rule; the `@3` one says the token required it.
  let factsPromised = snapshotRequiresStatedFacts(snapFormat)
  let factClause =
    if factsPromised:
      " " & snapFormat & " requires it (Data-Contract.md §5.2a), so this " &
      "snapshot broke a promise its own token makes."
    else:
      " This snapshot is " & snapFormat & ", which does not require it, and it " &
      "is refused all the same: the published tree has no \"not stated\" form " &
      "for this fact, so nothing could be published in its place without this " &
      "reader choosing a value. A producer that states it should write " &
      currentSnapshotFormat() & "."

  # ── §5.2's REQUIRED MEMBERS, CHECKED BY NAME BEFORE ANYTHING READS THEM ─────
  #
  # Every one of these was reached by an unguarded `snap["…"]` further down, so a
  # snapshot short of one failed with `std/json`'s own `key not found: window` from
  # a stack that names neither this module nor the rule it broke. A refusal has to
  # name the rule it enforces; "raises where it happens to notice" is the state that
  # replaces.
  #
  # The brackets below are LEFT ALONE deliberately: they are the evidence the
  # spec-coverage check reads for "the contract requires this", and replacing them
  # with a guarded accessor would move that evidence into an annotation nobody
  # checks. This block makes the FAILURE legible; the subscript keeps saying what
  # the member is.
  #
  # AND THE POPULATION IS GENERATED, not written out here. It used to be the literal
  # `["provenance", "window", "counts", "blocks", "transactions"]`, which is a second
  # copy of §5.2's required set living one file away from the census that states it —
  # so a member the contract began requiring would be reached by an unguarded
  # subscript further down and fail as `std/json`'s own `key not found:`, from a
  # stack naming neither this module nor the rule. `SnapshotRequired` is that set
  # read out of the census, which is the same treatment the row members already got.
  #
  # The walk BELONGS IN `contract_rules.nim` for the same reason the row walks do:
  # spelled here it would be `snap{member}` over a loop variable, which is a
  # subscript by a name and therefore says "this container is an open map" to the
  # coverage check — one generated guard would have cost the whole top level its
  # member-by-member census. `missingBracketMember` keeps the dynamic subscript on
  # the census side, where the members are data, and leaves the literal subscripts
  # below as the only statement about what this reader consumes.
  block requiredMembers:
    let missing = missingBracketMember(snap, SnapshotRequired, false)
    if missing.len > 0:
      raise newException(ValueError,
        RuleMembersRequired &
        "the snapshot at " & snapPath & " carries no `" & missing & "`. " &
        ruleStatement("S5-MEMBERS-REQUIRED") &
        " Every member of " & snapFormat & "'s required set is named in " &
        "tools/chain/snapshot-contract.json, which is Data-Contract.md §5.2's " &
        "census in machine-readable form.")

  # ── THE TALLY IS A MEASUREMENT OF THE ROWS BESIDE IT ────────────────────────
  #
  # `counts` has been required by §5.2 since it was written and was consumed by
  # NOBODY — the reader never opened it, so its stated purpose, "so a partial
  # ingest is detectable", was served by no one and a stale tally was the detector
  # reading clean on the one condition it detects. It is read here, which is the
  # only place a consumer of the snapshot can check it against the rows it counts.
  #
  # TWO MEMBERS ON EVERY TOKEN AND A THIRD ON `@2`. `blocks` and `transactions` are
  # lengths and every committed snapshot carries them; `accountedFor` names the
  # three-population figure §5.2's table defines and only `@2` producers write it,
  # so requiring it on `@1` would make three frozen captures non-conforming by a
  # paragraph written after they were taken — §3.1's rule 3 applied to this
  # contract rather than to somebody else's.
  let counts = snap{"counts"}
  if counts.kind != JObject:
    raise newException(ValueError,
      RuleCountsPresent &
      "the snapshot at " & snapPath & " carries a `counts` that is not an object. " &
      ruleStatement("S5-COUNTS-PRESENT"))
  block countsCheck:
    let statedBlocks = counts{"blocks"}.getInt(-1)
    let statedTx = counts{"transactions"}.getInt(-1)
    if statedBlocks != snap["blocks"].len or statedTx != snap["transactions"].len:
      raise newException(ValueError,
        RuleCountsRows &
        "the snapshot at " & snapPath & " states counts.blocks=" & $statedBlocks &
        " counts.transactions=" & $statedTx & " over " & $snap["blocks"].len &
        " block(s) and " & $snap["transactions"].len & " transaction(s). " &
        ruleStatement("S5-COUNTS-ROWS") &
        " A tally that is not recomputed is a tally that survives the rows it " &
        "described; derive it on every write rather than merging into it.")
    if requireRefusalReason:
      let accountedFor = counts{"accountedFor"}.getInt(-1)
      if accountedFor != statedTx:
        raise newException(ValueError,
          RuleCountsReconcile &
          "the snapshot at " & snapPath & " states counts.accountedFor=" &
          $accountedFor & " against counts.transactions=" & $statedTx & ". " &
          ruleStatement("S5-COUNTS-RECONCILE") &
          " The traced and untraced tallies are NOT a partition of the rows — a " &
          "transaction the chain never made public is in neither — so the figure " &
          "that reconciles is the one that ranges over all three.")


  # ── AND THE MEMBERS INSIDE THOSE CONTAINERS, GENERATED FROM §5.2b ──────────
  #
  # The loop above covers the five top-level members. Two dozen more are required
  # by the contract and taken by an unguarded subscript below — `blocks[].hash`,
  # `transactions[].outcome`, `recording.steps` — and every one of them used to
  # fail as `std/json`'s own `key not found: hash`, from a stack naming neither
  # this module nor the rule it broke.
  #
  # The check is GENERATED from the census rather than written twice: the same
  # file that says a member is required and unsafely read is the file this pass
  # ranges over, so a member added to §5.2b is checked here without anybody
  # remembering to add a guard. The subscripts stay exactly as they are, because
  # they are what the spec-coverage check reads as the statement that the member
  # is required.
  block windowMembers:
    let missing = missingBracketMember(snap["window"], WindowRequired, false)
    if missing.len > 0:
      raise newException(ValueError,
        RuleRowMembersRequired &
        "the `window` in " & snapPath & " carries no `" & missing & "`. " &
        ruleStatement("S5-ROW-MEMBERS-REQUIRED"))
  for b in snap["blocks"]:
    let missing = missingBracketMember(b, BlockRequired, false)
    if missing.len > 0:
      raise newException(ValueError,
        RuleRowMembersRequired &
        "a block row in " & snapPath & " carries no `" & missing & "`" &
        (if b{"number"} != nil: " (number " & $b{"number"}.getInt & ")" else: "") &
        ". " & ruleStatement("S5-ROW-MEMBERS-REQUIRED"))
  # ── `blocks` IS NEWEST FIRST, WHICH §5.2 HAS SAID SINCE IT WAS WRITTEN ──────
  #
  # …and which nothing enforced until 2026-09-17. §5.2's table says "the
  # enumerated blocks, newest first"; §5.2b's census row for `blocks` said only
  # "the enumerated blocks", the qualifier having been dropped in transcription;
  # and no rule ranged over the order at all. A producer that enumerated its
  # range ascending — which is the order every node API answers in — published a
  # tree whose block list was the reverse of the one the contract promised, and
  # every check in this repository was green on it.
  #
  # NON-STRICT, AND THAT IS DELIBERATE. The comparison is `<=` on the
  # predecessor's height rather than `<`: two entries at one height are a chain
  # with more than one block at a height, which is a reorg artefact a producer is
  # entitled to publish, and refusing it would be this rule deciding a question
  # about somebody else's chain. What it refuses is an ASCENDING pair, which is
  # the one thing "newest first" rules out.
  block blockOrder:
    var prev = high(int)
    for b in snap["blocks"]:
      let n = b["number"].getInt
      if n > prev:
        raise newException(ValueError,
          RuleBlocksOrder &
          "the snapshot at " & snapPath & " enumerates block " & $n &
          " after block " & $prev & ", so `blocks` is not newest first. " &
          ruleStatement("S5-BLOCKS-ORDER"))
      prev = n
  # ── `replaces`: THE BLOCK A PRODUCER SWAPPED OUT AT THIS HEIGHT ──────────────
  #
  # A producer that adopted a reorg names the block it recorded here before; the archive
  # takes another block at a height it holds only under that name, and a rebuild from the
  # archive picks, per height, the block no other replaces. Not published. A block naming
  # itself, or naming something that is not an identifier, would make that choice wrong.
  block blockReplaces:
    for b in snap["blocks"]:
      let rep = b{"replaces"}
      if rep == nil: continue
      if rep.kind != JString or rep.getStr.len == 0 or rep.getStr == b["hash"].getStr:
        raise newException(ValueError,
          RuleBlockReplaces &
          "block " & b["hash"].getStr & " (number " & $b["number"].getInt & ") in " & snapPath &
          " states `replaces` as " & $rep & ", which is not the identifier of another block. " &
          ruleStatement("S5-BLOCK-REPLACES"))
  for t in snap["transactions"]:
    # ── THE OUTCOME IS A CLOSED SET, AND THE FOURTH BUCKET IS WHY ────────────
    #
    # `snapshot-format.json` states three populations and §5.2 calls them
    # "disjoint by construction". The build asserts DISJOINTNESS — an outcome in
    # two populations fails it — and nothing asserted EXHAUSTIVENESS, so a token
    # in none of the three was in no population at all. Every rule that ranges
    # over a population then declines to fire for it, silently, while the rules
    # that range over every row go on firing: measured from outside by a reader
    # who had only §5, a row with `outcome: "no-public-execution"` and no
    # `refusalReason` ingested CLEAN on `@2`, and the SAME row without a
    # `reason` was refused by `S5-REASON-REQUIRED`. Two rules disagreeing about
    # one row.
    #
    # IT IS CHECKED HERE, BEFORE THE ROW-MEMBER PASS, because `traced` below is
    # derived from the outcome: a pass that read an unrecognised token and then
    # decided which members to require of the row has already acted on it.
    let outcomeToken = t{"outcome"}.getStr
    if not isKnownSnapshotOutcome(outcomeToken):
      raise newException(ValueError,
        RuleOutcomeClosed &
        "a transaction row in " & snapPath &
        (if t{"txHash"} != nil: " (" & shortHash(t{"txHash"}.getStr) & ")" else: "") &
        " states outcome '" & outcomeToken &
        "', which is in none of the three populations (" & snapshotOutcomeList() &
        "). " & ruleStatement("S5-OUTCOME-CLOSED") &
        " Decide which of the three statements this row makes and use that " &
        "population's token, or add the token to " &
        "tools/chain/snapshot-format.json's `outcomes` deliberately, in the " &
        "population it belongs to, and say in Data-Contract.md §5.2 what it means.")
    # ── A VALUE THIS TOKEN RETIRED (`@4`, Data-Contract.md §5.2a) ──────────────
    #
    # `@4` is `@3` plus one prohibition: no row carries `outcome` or
    # `refusalReason` `not-first-in-block`. The member was retired because the
    # runtime now replays a transaction at any index of its block, so a `@4`
    # producer that wrote it skipped a transaction it could have replayed and
    # published a durability claim nothing supports. This is the enforcement
    # §3.2 asks of a version: refused, naming the row and the rule. `@1`–`@3`
    # prohibit nothing, so their rows carrying it are read whole and graded by
    # the member's own durability, now `repairable`.
    #
    # Checked here, beside the closed-set test and before anything acts on the
    # row, for that test's reason: a pass that has already decided what the row
    # is has read it.
    # Each member is read by its own literal, so the member census sees both.
    # The policy names one rule for both (S5-NOT-FIRST-IN-BLOCK-RETIRED); a
    # policy naming another would be a rule this reader has no citation for, so
    # `snapshot_format.nim` refuses it at compile time.
    let retiredOutcome = t{"outcome"}.getStr
    let retiredMember = t{"refusalReason"}.getStr
    for (member, field, v) in [("transactions[].outcome", "outcome", retiredOutcome),
                               ("transactions[].refusalReason", "refusalReason",
                                retiredMember)]:
      if v.len == 0: continue
      let retiredBy = snapshotRetiredRule(snapFormat, member, v)
      if retiredBy.len > 0:
        raise newException(ValueError,
          RuleNotFirstInBlockRetired &
          "transaction " &
          (if t{"txHash"} != nil: shortHash(t{"txHash"}.getStr) else: "(no txHash)") &
          (if t{"blockNumber"} != nil: " in block " & $t{"blockNumber"}.getInt else: "") &
          (if t{"txIndexInBlock"} != nil: " at index " & $t{"txIndexInBlock"}.getInt else: "") &
          " of " & snapPath & " carries " & field & " '" & v & "', and this snapshot is " &
          snapFormat & ", which retired it. " &
          ruleStatement("S5-NOT-FIRST-IN-BLOCK-RETIRED") &
          " A producer writing " & snapFormat & " replays the transaction, as it does " &
          "one at index 0, and records the trace or the member the replay names; a " &
          "capture whose rows were written under an older token keeps that token.")
    let traced = isTracedSnapshotOutcome(outcomeToken)
    let missing = missingBracketMember(t, TransactionRequired, traced)
    if missing.len > 0:
      raise newException(ValueError,
        RuleRowMembersRequired &
        "a transaction row in " & snapPath & " carries no `" & missing & "`" &
        (if t{"txHash"} != nil: " (" & shortHash(t{"txHash"}.getStr) & ")" else: "") &
        ". " & ruleStatement("S5-ROW-MEMBERS-REQUIRED"))

  # ── A BLOCK'S SYSTEM TRANSACTIONS: A HOME, AND NEVER A ROW ─────────────────
  #
  # Data-Contract.md §5.2, "One kind of transaction is not a row" (2026-10-22).
  # Flow ends every block with transactions the protocol itself runs, under
  # identifiers that are THE SAME IN EVERY BLOCK. A row, its `/tx/` object and
  # every transaction URL are keyed by identifier, so such a transaction cannot
  # be a row: the second block that settled it would overwrite the first one's
  # page. The Flow producer listed them in `blocks[].systemTransactions` before
  # the contract named the member, and this reader dropped them — tolerated, not
  # specified, and absent from the published tree.
  #
  # So the member is now read, checked here and republished on the block object
  # below. What is checked is what makes it a home rather than a second
  # transaction list: an array of non-empty identifier strings, no identifier
  # twice in one block, and NOTHING SHARED WITH THE ROWS — no identifier that is
  # also in any block's `transactions` or is any row's `txHash`, because a
  # system identifier that is also a row is precisely the overwrite the member
  # exists to prevent. The same identifier in two DIFFERENT blocks is not
  # refused: that repetition is the whole reason the member exists.
  #
  # IT RUNS AFTER THE ROW-MEMBER PASS, because the disjointness half reads every
  # row's `txHash`, and a row without one has already been refused by name
  # above rather than being read here as an empty identifier.
  #
  # NOTHING COUNTS THEM. §5.2 puts them in no denominator — not `counts`, not
  # the summary's counter, not any traced or source-level fraction — and nothing
  # below reads this member except the block object it is published on.
  block systemTransactions:
    var rowIds = initTable[string, string]()   # identifier -> where it is a row
    for b in snap["blocks"]:
      for x in b["transactions"]:
        rowIds[x.getStr] = "a transaction of block " & b["hash"].getStr
    for t in snap["transactions"]:
      if t["txHash"].getStr notin rowIds:
        rowIds[t["txHash"].getStr] = "a transaction row's `txHash`"
    for b in snap["blocks"]:
      let sys = b{"systemTransactions"}
      if sys == nil: continue
      let where = "block " & b["hash"].getStr & " (number " & $b["number"].getInt &
        ") in " & snapPath
      if sys.kind != JArray:
        raise newException(ValueError,
          RuleSystemTransactions & where & " states `systemTransactions` as " &
          $sys & ", which is not an array of identifiers. " &
          ruleStatement("S5-SYSTEM-TRANSACTIONS"))
      var seen = initTable[string, bool]()
      for x in sys:
        if x.kind != JString or x.getStr.len == 0:
          raise newException(ValueError,
            RuleSystemTransactions & where & " lists " & $x &
            " in `systemTransactions`, which is not a non-empty identifier. " &
            ruleStatement("S5-SYSTEM-TRANSACTIONS"))
        let id = x.getStr
        if id in seen:
          raise newException(ValueError,
            RuleSystemTransactions & where & " lists system transaction " & id &
            " twice. " & ruleStatement("S5-SYSTEM-TRANSACTIONS"))
        if id in rowIds:
          raise newException(ValueError,
            RuleSystemTransactions & where & " lists system transaction " & id &
            ", which is also " & rowIds[id] & ", so it would be published as a " &
            "row and as a system transaction at once. " &
            ruleStatement("S5-SYSTEM-TRANSACTIONS"))
        seen[id] = true

  # ADDRESS HISTORY BELOW THE WINDOW (`addressHistory`, S5-ADDRESS-HISTORY-BELOW-WINDOW).
  #
  # Checked whole before anything is written, for the reason the block above is: a
  # refusal half-way through the address loop would leave a tree with some
  # addresses' history and not others'. Each entry must sit below the LOWEST
  # published block, so it can be neither a transaction this window publishes nor
  # one it skipped, and must not be a row. Newest first, because the page's
  # "older" link walks segments in that order. The segment each address gets is
  # BUILT here, where every member is read off the object it belongs to, and kept
  # by address for the writer below, which reads no snapshot member itself.
  var historyByAddress = initTable[string, JsonNode]()
  # EVERY address an `addressHistory` object names, entries or not, in order, for
  # the check after the transaction loop that each one is an address a row pages.
  var historyNamed: seq[string]
  block addressHistory:
    let ah = snap{"addressHistory"}
    if ah == nil: break addressHistory
    if ah.kind != JArray:
      raise newException(ValueError,
        RuleAddressHistory & snapPath & " states `addressHistory` as " & $ah.kind &
        ", which is not an array. " & ruleStatement("S5-ADDRESS-HISTORY-BELOW-WINDOW"))
    var lowest = high(int)
    for b in snap["blocks"]: lowest = min(lowest, b["number"].getInt)
    var rowIds = initTable[string, bool]()
    for t in snap["transactions"]: rowIds[t["txHash"].getStr] = true
    for h in ah:
      let address = h{"address"}.getStr
      let entries = h{"entries"}
      let where = "address " & address & " in " & snapPath
      if address.len == 0 or address in historyNamed or
         entries == nil or entries.kind != JArray:
        raise newException(ValueError,
          RuleAddressHistory & "an `addressHistory` object in " & snapPath &
          " names no address, names one twice, or has no `entries` array (" &
          address & "). " & ruleStatement("S5-ADDRESS-HISTORY-BELOW-WINDOW"))
      historyNamed.add address
      var prev = high(int)
      var seenTx = initTable[string, bool]()
      var lo = high(int)
      var hi = low(int)
      var untraced = newJArray()
      for e in entries:
        let id = e{"txHash"}.getStr
        let n = e{"blockNumber"}.getInt(high(int))
        if id.len == 0 or n >= lowest or id in rowIds or n > prev or id in seenTx:
          raise newException(ValueError,
            RuleAddressHistory & where & " lists " & $e & ": it must be a non-empty " &
            "identifier below block " & $lowest & ", not a row, not listed twice, and " &
            "no newer than the entry before it. " &
            ruleStatement("S5-ADDRESS-HISTORY-BELOW-WINDOW"))
        seenTx[id] = true
        prev = n
        lo = min(lo, n)
        hi = max(hi, n)
        let ts = e{"timestamp"}
        untraced.add %*{"txHash": id, "blockNumber": n,
          "timestamp": (if ts == nil: newJNull() else: ts),
          "failed": e{"failed"}.getBool}
      if untraced.len > 0:
        historyByAddress[address] = %*{"fromBlock": lo, "toBlock": hi,
          "transactions": newJArray(), "untraced": untraced,
          "complete": h{"complete"}.getBool, "limit": h{"limit"}.getInt}

  let gen = if cfg.generation.len > 0: cfg.generation else: "1"
  let prov = snap["provenance"]

  proc provOrNull(key: string): JsonNode =
    ## One provenance member, or an explicit JSON `null` when the capture has none.
    ##
    ## `prov[key]` RAISES `KeyError` on an absent string key and `prov{key}` returns a
    ## **nil** `JsonNode`, which `std/json`'s `toUgly` dereferences without a nil check.
    ## Neither is what a reader should do with an optional member, and the first was
    ## reproduced as a crash on a real mainnet capture — see the summary writer below.
    result = prov{key}
    if result == nil: result = newJNull()

  let chain = prov{"chain"}.getStr
  if chain.len == 0:
    raise newException(ValueError,
      RuleChainNamed &
      "the snapshot at " & snapPath & " names no chain in provenance.chain; " &
      "refusing to guess a slug")

  # ── WHO RECORDED THIS, AND IN WHAT SCHEMA — STATED, NOT ASSUMED ─────────────
  #
  # Both of these were `const`s in this module. They are inputs to
  # `deriveTraceArtifactId`, so every published `/t/**` address commits to them:
  # a reader that supplies them is a reader deciding, for every chain it ever
  # ingests, which recorder produced the containers it is publishing. That is not
  # a default that is merely wrong for a second chain — it is a wrong answer
  # baked into an address, which is the one kind of wrong answer this tree cannot
  # correct later without a migration.
  #
  # ONE GUARD, TWO MEMBERS, AND THE SUBSCRIPTS STAY SAFE. `{}` throughout, with
  # the refusal in front, because a bracket guarded three tokens to its left
  # still reads as "required" to every reader that does not re-derive the guard —
  # and the census records these as required-and-safely-read with the rule that
  # enforces them, which is the shape §5.2b exists to make legible.
  let recNode = prov{"recorder"}
  let recorderId = (if recNode == nil: "" else: recNode{"id"}.getStr)
  let traceSchema = (if recNode == nil: "" else: recNode{"traceSchema"}.getStr)
  if recorderId.len == 0 or traceSchema.len == 0:
    raise newException(ValueError,
      RuleRecorderStated &
      "the snapshot for chain '" & chain & "' at " & snapPath & " states " &
      (if recNode == nil: "no `provenance.recorder` at all"
       elif recorderId.len == 0 and traceSchema.len == 0:
         "a `provenance.recorder` with neither an `id` nor a `traceSchema`"
       elif recorderId.len == 0: "a `provenance.recorder` with no `id`"
       else: "a `provenance.recorder` with no `traceSchema`") & ". " &
      ruleStatement("S5-RECORDER-STATED") &
      " Both are inputs to every published trace address, so one supplied here " &
      "would attribute this chain's containers to whatever recorder this build " &
      "happened to be compiled with." & factClause)

  # ── HOW THE PRESTATE WAS OBTAINED, FROM A CLOSED SET ────────────────────────
  #
  # This was a literal on the manifest writer, ~900 lines below, naming one
  # chain's answer for every chain. It is now the producer's, and it is drawn
  # from Chain-Support-Matrix.md §1.4's closed set rather than accepted as free
  # text: §1.4 states that a producer emitting a value outside that table is a
  # GAP IN THE TABLE and that the remedy is a row there, never a new string in a
  # snapshot. The set is data (`snapshot-contract.json`), read at compile time,
  # so the refusal can name what it would have accepted.
  let prestateStrategy = prov{"prestateStrategy"}.getStr
  if prestateStrategy.len == 0:
    raise newException(ValueError,
      RulePrestateStated &
      "the snapshot for chain '" & chain & "' at " & snapPath &
      " states no `provenance.prestateStrategy`. " &
      ruleStatement("S5-PRESTATE-STATED") &
      " The accepted set is " & prestateStrategyList() & "." & factClause)
  if not isPrestateStrategy(prestateStrategy):
    raise newException(ValueError,
      RulePrestateClosed &
      "the snapshot for chain '" & chain & "' at " & snapPath &
      " states prestateStrategy '" & prestateStrategy &
      "', which is not in the closed set (" &
      prestateStrategyList() & "). " & ruleStatement("S5-PRESTATE-CLOSED") &
      " Add a row to Chain-Support-Matrix.md §1.4 saying what the strategy MEANS, " &
      "and the token to tools/chain/snapshot-contract.json beside it.")

  # ---- what sequences this chain's transactions: DECLARED, never inferred -----
  #
  # Static-Site-Architecture.md §2.3 makes ordering a discriminated union because
  # block height is not universal, and a producer for a chain that orders by
  # something else had no way to say so: every row was built as `blockIndex`. The
  # producer now states it, and the closed set is the kinds this reader can build
  # from what a snapshot carries — `blockIndex` from `blocks[]`, and `checkpoint`,
  # whose sequence number IS the `blocks[].number` a checkpoint-ordered producer
  # writes. Absent means `blockIndex`, which is what every tree published before
  # the member existed was built as, so no existing tree moves.
  #
  # `globalVersion` (Aptos) is the third, and the first whose quantity is NOT a
  # block's: a ledger version numbers TRANSACTIONS, so it cannot be read off
  # `blocks[]` and every row states its own `version` (S5-VERSION-STATED, checked
  # per row below). The row is then published with `id: {kind: "version"}` as
  # well as `order: {kind: "globalVersion"}` — Static-Site-Architecture.md §2.3
  # gives Aptos both, and a version without the hash beside it would be an id no
  # page is keyed by. `blocks[]` keeps meaning blocks: the window, the floor and
  # every block page stay block heights, which a version-ordered chain also has.
  let orderingDecl = prov{"ordering"}
  if orderingDecl != nil and orderingDecl.kind != JString:
    raise newException(ValueError,
      RuleOrderingClosed &
      "the snapshot for chain '" & chain & "' at " & snapPath &
      " states a `provenance.ordering` that is not a string. " &
      ruleStatement("S5-ORDERING-CLOSED"))
  let orderingKind =
    if orderingDecl == nil: tokBlockIndex
    else:
      case orderingDecl.getStr
      of $tokBlockIndex: tokBlockIndex
      of $tokCheckpoint: tokCheckpoint
      of $tokGlobalVersion: tokGlobalVersion
      else:
        raise newException(ValueError,
          RuleOrderingClosed &
          "the snapshot for chain '" & chain & "' at " & snapPath &
          " states ordering '" & orderingDecl.getStr & "', which is not in the " &
          "closed set (" & $tokBlockIndex & ", " & $tokCheckpoint & ", " &
          $tokGlobalVersion & "). " & ruleStatement("S5-ORDERING-CLOSED"))

  # ---- A VERSION-ORDERED ROW STATES ITS VERSION; NO OTHER ROW STATES ONE -----
  #
  # Checked over EVERY row before anything is written, for the reason the
  # row-member pass above is: a refusal half-way through the row loop would leave
  # a tree with some transactions and not others.
  #
  # ONE SHAPE: a decimal string. A ledger version is an unsigned 64-bit integer,
  # and a JSON number above 2^53 is read back as a different integer by every
  # JavaScript consumer of the tree — so the integer shape is REFUSED rather than
  # accepted beside the string, and a string that is not the canonical spelling
  # of one (a sign, a leading zero, a space) is refused with it: two spellings of
  # one version would be two ids for one transaction.
  #
  # AND A ROW OF ANY OTHER ORDERING CARRIES NONE. Nothing would read it — the
  # row is published by height or by checkpoint — so a producer that wrote one
  # would believe it had stated an ordering this reader did not publish.
  var rowVersion = initTable[string, string]()
  for t in snap["transactions"]:
    let v = t{"version"}
    let where = "a transaction row in " & snapPath &
      (if t{"txHash"} != nil: " (" & shortHash(t{"txHash"}.getStr) & ")" else: "")
    if orderingKind != tokGlobalVersion:
      if v != nil:
        raise newException(ValueError,
          RuleVersionStated & where & " states a `version`, and the snapshot's " &
          "ordering is '" & $orderingKind & "', not '" & $tokGlobalVersion & "'. " &
          ruleStatement("S5-VERSION-STATED"))
      continue
    if v == nil or v.kind != JString:
      raise newException(ValueError,
        RuleVersionStated & where &
        (if v == nil: " carries no `version`"
         else: " states `version` as " & $v & ", which is not a decimal string") &
        ", and the snapshot is ordered by '" & $tokGlobalVersion & "'. " &
        ruleStatement("S5-VERSION-STATED"))
    let s = v.getStr
    var canonical = s.len > 0 and s.len <= 20 and s.allCharsInSet({'0'..'9'}) and
                    (s == "0" or s[0] != '0')
    if canonical:
      try: discard parseBiggestUInt(s)
      except ValueError: canonical = false
    if not canonical:
      raise newException(ValueError,
        RuleVersionStated & where & " states `version` '" & s & "', which is " &
        "not the canonical decimal spelling of an unsigned 64-bit integer. " &
        ruleStatement("S5-VERSION-STATED"))
    rowVersion[t["txHash"].getStr] = s

  # ---- how this chain writes its identifiers: ONE decision, both uses --------
  #
  # Built here, at the top, because it is used twice and must not be decided
  # twice: the registry row below PUBLISHES it (`identifierEncodingNode`) and
  # every sharded object path this producer writes DERIVES from it
  # (`shardKeyFor`). One value doing both jobs is what makes it impossible for
  # this producer to declare `hex` and key a path some other way — which is the
  # failure the encoding-as-data seam exists to remove, and the reason the
  # declaration and the derivation are not two variables here.
  #
  # AND EVERY PATH IS BUILT BY THE FUNCTIONS THE CLIENT USES, not by hand. That
  # is the other half of "one decision": handing the same value to `shardKeyFor`
  # and then naming the object with the RAW identifier is two decisions again,
  # and it was measured writing `d/{chain}/tx/0a80/0x0A807E….json` — folded
  # shard, unfolded name — for an uppercase `txHash`. `contract/shards.nim` holds
  # the builders for exactly this reason; see its header.
  #
  # ---- IT IS THE PRODUCER'S DECLARATION NOW, NOT THIS READER'S CONSTANT ------
  #
  # This was `hexIdentifierEncoding()` unconditionally — one hard-coded call, for
  # every chain — and that was §5.6's blocker stated as code: a producer had no
  # member with which to say which encoding its chain uses, so a Tezos capture
  # carrying canonical base58check operation hashes published them lowercased, at
  # addresses that do not exist on the chain. The only repair available to that
  # producer was to fold its own identifiers, which makes the run green and the
  # tree wrong.
  #
  # `provenance.identifierEncoding` is the declaration, and it is ADDITIVE
  # (§3.1): absent means hex, which is what every tree published before the
  # member existed was keyed under. Measured before it was made reachable, so
  # "byte-neutral" is a reading rather than an expectation — 18,039 distinct
  # `0x…` identifiers across all five committed captures, 0 not already
  # lowercase, and 2,928 path segments in a freshly produced tree, 0 not
  # lowercase. On this corpus the fold the encoding selects IS the identity
  # function, which is also why `just byte-identity`'s mutant is the payload
  # composition and not the case rule (that recipe's own header says so).
  #
  # ONE `let`, AND IT IS AN EXPRESSION SO THERE IS NOWHERE TO REASSIGN IT. The
  # declaration and the derivation are one value or they are two decisions, and
  # `tools/chain/snapshot-contract-selftest.mjs` §15 asserts the shape of this
  # binding rather than trusting the sentence above it.
  let identifierEncoding = block:
    let declared = prov{"identifierEncoding"}
    if declared == nil or declared.kind == JNull:
      hexIdentifierEncoding()
    else:
      if declared.kind != JObject:
        raise newException(ValueError,
          RuleIdentifierEncodingClosed &
          "the snapshot for chain '" & chain & "' at " & snapPath &
          " states `provenance.identifierEncoding` as a " & $declared.kind &
          " and §5.6 makes it an object of kind -> encoding. " &
          ruleStatement("S5-IDENTIFIER-ENCODING-CLOSED") &
          " The kinds are: " & identifierKindList() &
          ". The encodings are: " & identifierEncodingList() & ".")
      var byKind: seq[(string, string)]
      for kind, value in declared:
        if not isIdentifierKind(kind):
          raise newException(ValueError,
            RuleIdentifierEncodingClosed &
            "the snapshot for chain '" & chain & "' at " & snapPath &
            " declares identifier kind '" & kind &
            "', which is not a member of the closed set (" &
            identifierKindList() & "). " &
            ruleStatement("S5-IDENTIFIER-ENCODING-CLOSED") &
            " Adding a kind is an amendment to Configuration.md §2.1 and belongs " &
            "in tools/chain/identifier-encodings.json with the path sites it names.")
        if value.kind != JString or not isIdentifierEncoding(value.getStr):
          raise newException(ValueError,
            RuleIdentifierEncodingClosed &
            "the snapshot for chain '" & chain & "' at " & snapPath &
            " declares '" & (if value.kind == JString: value.getStr else: $value.kind) &
            "' for identifier kind '" & kind &
            "', which is not a member of the closed set (" &
            identifierEncodingList() & "). " &
            ruleStatement("S5-IDENTIFIER-ENCODING-CLOSED") &
            " Adding one is an amendment to Search-And-Routing.md §2's shape " &
            "table and belongs in tools/chain/identifier-encodings.json with the " &
            "row it comes from.")
        # ---- DECLARABLE IS NOT THE SAME AS SHARDABLE ------------------------
        #
        # `base64` is a member of the set and cannot be a path segment: its
        # alphabet contains `/`, so about one 44-character TON digest in eight
        # would publish into a nested directory. `contract/shards.nim` already
        # refuses on `pathSafe`, but it refuses at the moment a path is built —
        # partway through a run, per identifier, after the registry row has been
        # decided. A declaration is refused HERE, before anything is written, and
        # both refusals ask `isShardableIdentifierEncoding` rather than each
        # spelling the rule.
        if not isShardableIdentifierEncoding(value.getStr):
          raise newException(ValueError,
            RuleIdentifierEncodingShardable &
            "the snapshot for chain '" & chain & "' at " & snapPath &
            " declares '" & value.getStr & "' for identifier kind '" & kind &
            "'. It is a member of the closed set and it cannot be a shard path " &
            "segment: its alphabet contains a character that is not legal in one. " &
            ruleStatement("S5-IDENTIFIER-ENCODING-SHARDABLE") &
            " The members that CAN key a path are: " &
            shardableIdentifierEncodingList() &
            ". The members that cannot are: " &
            unshardableIdentifierEncodingList() &
            ". Closing this means choosing a path-safe re-encoding, which " &
            "Search-And-Routing.md §2 and §5 do not specify — see the shardKey " &
            "notes in tools/chain/identifier-encodings.json.")
        byKind.add (kind, value.getStr)
      # ---- AND EVERY KIND THIS PRODUCER WRITES A PATH FOR MUST BE THERE -----
      #
      # An omitted kind is legal in the contract — Substrate's `blockIndex`
      # transaction identity is the case that forces it — and `encodingFor`
      # raises on one. That raise would arrive from inside a path builder,
      # halfway through a tree, naming a kind rather than the snapshot. This
      # producer writes a block path, a transaction path and an address path, so
      # a declaration silent about any of the three cannot publish and says so
      # before it starts.
      for kind in [KindBlock, KindTransaction, KindAddress]:
        var found = false
        for (k, _) in byKind:
          if k == kind: found = true
        if not found:
          raise newException(ValueError,
            RuleIdentifierEncodingClosed &
            "the snapshot for chain '" & chain & "' at " & snapPath &
            " declares no identifier encoding for kind '" & kind &
            "'. This producer writes a sharded path for every one of " &
            KindBlock & ", " & KindTransaction & " and " & KindAddress &
            ", so a declaration silent about one of them cannot key a tree. " &
            ruleStatement("S5-IDENTIFIER-ENCODING-CLOSED") &
            " An omitted kind is legal in the contract and means the chain does " &
            "not identify it by an encoded string; it is refused here because " &
            "this reader would then have no path to write.")
      chainIdentifierEncoding(byKind)

  # ---- THE EXECUTABLE FORMAT THIS CHAIN'S PROGRAMS ARE EXECUTED FROM --------
  #
  # `provenance.vm` is the producer's DECLARATION of the format its recordings
  # are written against, and it is the route to the registry row's
  # `vm.instructionSet` that does not run through an instruction listing.
  #
  # WHY THE MEMBER NEEDED A SECOND ROUTE. The only route used to be a listing's
  # own `isa`, harvested further down and lifted to the chain once every listing
  # agreed. That is reachable for a chain compiled to bytecode and UNREACHABLE
  # for one that is not: a runtime that executes a program by walking its
  # abstract syntax tree publishes no `instructions/` sidecar — a step IS a
  # statement — so a chain with a perfectly definite executable format had
  # nowhere to state it, and its row went out short of the member while every
  # row that published a listing carried it. Configuration.md §2.1 now states the definition the
  # member carries: THE EXECUTABLE, FORMALLY DEFINED FORMAT THAT DEFINES HOW A
  # PROGRAM ON THIS CHAIN IS TO BE EXECUTED, of which a bytecode instruction set
  # is the commonest kind and not the only one.
  #
  # IT CANNOT PUBLISH A GUESS, which is the property to keep rather than the
  # route. This reader states no fact about any chain on a producer's behalf
  # (Data-Contract.md §5.3), so an absent member, a member of the wrong shape
  # and an empty token are ONE answer here — nothing was declared — and a
  # capture that declares nothing publishes no `vm` exactly as it did before
  # this route existed (§2.2's additive rule, in the direction that matters).
  #
  # ONE FUNCTION, TWO PLACES IT IS READ. `parseVmIdentity` is what the client's
  # view model and the producer-side validator parse the REGISTRY ROW's `vm`
  # with, and it is what parses the snapshot's declaration here, so the
  # declaration and the row it becomes cannot be understood two ways. That is
  # `identifierEncoding`'s arrangement above and for its reason.
  let declaredVm = parseVmIdentity(prov{"vm"})
  # ── WHETHER THE SOURCE-DISPLAY RULE JUDGES THIS CAPTURE (`chain/source_display`) ──
  #
  # Decided from the data table and nothing named here: the chain slug, the declared
  # instruction set and the recorder. ANY ONE puts the capture in scope, so a capture
  # of a judged chain from a recorder the table does not know is judged too — and
  # refused below, because only the recorders the table lists write the binding
  # records the rule reads. A listing's own `isa` can bring one transaction into
  # scope as well; that is checked per row (`txInScope`).
  let captureInScope = sourceDisplayInScope(chain, recorderId,
    (if declaredVm.stated: @[declaredVm.instructionSet] else: @[]))
  if captureInScope and not sourceDisplayRecorderKnown(recorderId):
    raise newException(ValueError,
      RuleSourceRecorderKnown &
      "the snapshot for chain '" & chain & "' at " & snapPath & " was recorded by '" &
      recorderId & "', and tools/chain/source-display.json judges this capture's " &
      "source display without listing that recorder. " &
      ruleStatement("S5-SOURCE-RECORDER-KNOWN"))
  # WHAT THE CHAIN IS — its CAIP-2 id, name, family, currency, block time and
  # finality rule (`contract/chain_identity.nim`) — by `vm`'s route, with one
  # difference: a malformed member is REFUSED rather than read as silence.
  # `vm` can collapse a bad shape into "nothing declared" because an empty
  # identity selects no table either way; a chain name or a finality rule
  # dropped for its shape would publish a page short of a fact its producer
  # believes it stated, and nobody would hear about it.
  let declaredIdentity =
    if prov != nil and prov.kind == JObject: parseChainIdentity(prov{"identity"})
    else: ChainIdentity()
  if prov != nil and prov.kind == JObject and prov{"identity"} != nil and
      prov{"identity"}.kind != JObject:
    raise newException(ValueError,
      RuleIdentityDeclared &
      "the snapshot for chain '" & chain & "' at " & snapPath &
      " states a `provenance.identity` that is not an object. " &
      ruleStatement("S5-IDENTITY-DECLARED"))
  if declaredIdentity.refusals.len > 0:
    raise newException(ValueError,
      RuleIdentityDeclared &
      "the snapshot for chain '" & chain & "' at " & snapPath & ": " &
      declaredIdentity.refusals.join("; ") & ". " &
      ruleStatement("S5-IDENTITY-DECLARED"))
  # THE FLOOR'S REASON, WHEN THE PRODUCER STATES ONE. The reader's sentence below says what a
  # replaying producer observed — the node served prestate from here and not below. A
  # producer whose history is where its CAPTURE began (`forward-capture`) observed no such
  # thing, and the reader's sentence would tell a visitor a node limit that does not exist.
  # So a producer may state the reason in its own words, and this reader carries them
  # verbatim, as it carries `vm`. Absent, the wrong shape and empty are one answer: none.
  # …AND HOW ITS TRACES ARE CHECKED, in the same words-of-the-producer form. Only the
  # producer knows what it compared each trace against and what it did with one it could
  # not check, so the reader carries the sentence and composes none of it.
  let declaredVerification =
    if prov != nil and prov.kind == JObject: parseVerification(prov{"verification"})
    else: ""
  let declaredReachReason =
    if prov != nil and prov.kind == JObject and prov{"reachReason"} != nil and
        prov{"reachReason"}.kind == JString:
      prov{"reachReason"}.getStr.strip
    else: ""

  # ---- the artifact-resolution SIDECAR, if this capture has one -------------
  #
  # WHAT IT IS FOR. Every transaction in `client/fixtures/chain/` was captured by a runtime
  # that predates off-chain artifact resolution, so its recording carries no
  # `ct.source-provenance` at all and every one of them publishes `Not checked` — "nobody
  # looked". Re-capturing to answer the question is impossible and permanently so: the bodies
  # are pruned at the finalized tip (CHAIN-CAPTURE.md §1). So the question is asked WITHOUT
  # the transaction, against contract instances and classes the node still serves, by
  # `tools/chain/resolve-frozen-artifacts.mjs --write` — which uses the resolver the driver
  # itself calls and writes its answer BESIDE the frozen capture rather than into it.
  #
  # WHAT IT MAY NOT DO, and these are the load-bearing restrictions:
  #
  #   * It may not touch `sourceLevel` or cause a source bundle to be written. A resolution
  #     says an artifact is PROVABLE; a source-level RECORDING additionally requires the step
  #     stream to have been written against that artifact's debug map, which needs the body.
  #     `measuredSourceLevel` below reads the snapshot and only the snapshot.
  #   * It may not override a capture that recorded its own answer. A real
  #     `ct.source-provenance` is the measurement taken at the moment of execution; a
  #     post-hoc one is an answer about the class today. Where both exist the capture wins,
  #     and this is a `notin` test rather than a merge for exactly that reason.
  #   * It may not arrive anonymously. The published entries are marked `measuredPostHoc`
  #     and the tree records when and by which resolver, so a reader is never asked to
  #     believe a capture recorded something it did not.
  var postHoc = initTable[string, JsonNode]()
  var postHocPositions = initTable[string, JsonNode]()
  var postHocExecutedFrom = initTable[string, seq[PostHocClass]]()
  # Each post-hoc entry's `classSource`, or nil: how a class the node no longer served was
  # recomputed from a pinned artifact (Source-Resolution §4.4). Republished verbatim, per entry.
  var postHocClassSource = initTable[string, seq[JsonNode]]()
  var postHocMeasuredAt = ""
  var postHocResolver = ""
  # ── AND ONLY FROM A RUNTIME THIS REPOSITORY NAMES (Source-Resolution §4.4) ──
  #
  # The sidecar names the runtime revision whose resolver answered. Where the
  # source-display rule judges a transaction, the sidecar is read only when that
  # revision is one `tools/chain/sidecar-runtimes.json` lists; otherwise it is
  # ignored for that transaction, and reported. Outside the rule's scope it is read
  # as before.
  var sidecarAccepted = true
  var sidecarNotices: seq[string]
  var withheldForDigest: seq[tuple[txHash, codeHash, why: string]]
  # ── NAMED BY THE SNAPSHOT, WITH THE OLD PATH AS THE CONTRACT'S OWN DEFAULT ──
  #
  # This was `cfg.snapshotDir / "artifact-resolution.json"`, i.e. a SECOND path read by
  # name — which §5.1's "only `snapshot.json` is read by name" said did not exist. The
  # sentence was false and had been for as long as this sidecar has. It is the snapshot's
  # own sidecar rather than a row's (one resolution run answers about contract classes,
  # not about one transaction), so it is the SNAPSHOT that names it; the default below is
  # stated in §5.1 rather than known only here, which is the difference between a default
  # and a convention.
  # ── REBUILD RECORDS, ONLY THROUGH THE LIST THAT NAMES THEM (Source-Resolution §4.0) ──
  #
  # Optional. Each listed file is checked against its sha256 here, once; a file that is
  # missing, outside the snapshot or altered counts as no record and withholds only what
  # it would have licensed. No record file is ever found by walking a directory.
  var rebuildChecks: seq[RebuildRecordCheck]
  let rebuildList = snap{"rebuildRecords"}
  if rebuildList != nil and rebuildList.kind == JArray:
    for e in rebuildList:
      let check = checkRebuildRecord(cfg.snapshotDir, e{"unit"}.getStr,
                                     e{"path"}.getStr, e{"sha256"}.getStr,
                                     e{"artifacts"})
      if check.artifactsDisagree.len > 0:
        raise newException(ValueError,
          RuleRebuildArtifactsAgree &
          "the rebuildRecords entry for unit '" & check.unit & "' in " & snapPath &
          " disagrees with its record: " & check.artifactsDisagree & ". " &
          ruleStatement("S5-REBUILD-ARTIFACTS-AGREE"))
      rebuildChecks.add check
  # A CAPTURE THAT CARRIES THE LIST HAS EVERY SOURCE FILE AND EVERY POSITION JUDGED
  # AGAINST IT, per artifact (`rebuild_records.recordAdmitsText` and
  # `recordAdmitsPositions`). A capture with no list is judged as before.
  let recordsApply = rebuildList != nil and rebuildList.kind == JArray and
                     rebuildList.len > 0
  var sidecarRel = snap{"artifactResolution"}.getStr
  if sidecarRel.len == 0: sidecarRel = DefaultArtifactResolutionPath
  let sidecarPath = cfg.snapshotDir / sidecarRel
  if fileExists(sidecarPath):
    let side = parseJson(readFile(sidecarPath))
    if side{"format"}.getStr != "blocktracer/artifact-resolution@1":
      raise newException(ValueError,
        RuleSidecarFormatUnknown &
        "unsupported artifact-resolution format '" & side{"format"}.getStr &
        "' at " & sidecarPath & "; this build reads blocktracer/artifact-resolution@1")
    # A SIDECAR FROM ANOTHER CHAIN IS A REFUSAL, NOT A SKIP. Applying one silently would
    # attach one chain's resolution answers to another chain's transactions — invisible in
    # the tree, and wrong in the direction that invents evidence.
    if side{"chain"}.getStr != chain:
      raise newException(ValueError,
        RuleSidecarChain &
        sidecarPath & " resolves chain '" & side{"chain"}.getStr & "' but this snapshot is '" &
        chain & "'; refusing to attach one chain's resolution to another's transactions")
    postHocMeasuredAt = side{"measuredAt"}.getStr
    postHocResolver = side{"measuredBy"}{"runtimeCommit"}.getStr
    # A sidecar MAY name the flake input whose runtime wrote it; one that does is read
    # only when the table lists the revision under that input. A member that is
    # present and is not a name is a statement nobody can check, and is not accepted.
    let inputNode = side{"measuredBy"}{"flakeInput"}
    let inputStated = inputNode != nil and inputNode.kind != JNull
    let resolverInput = (if inputStated: inputNode.getStr else: "")
    # ── A SYNTHETIC SIDECAR IS A TEST FIXTURE, NEVER EVIDENCE (SEC-962) ──
    #
    # A sidecar that carries `measuredBy.synthetic` at all — whatever its value —
    # claims to be a stand-in rather than a resolver's answer, so production reads
    # nothing from it: not for a judged transaction, not for one outside the rule's
    # scope, and not its positions. Only a test build, asked by its caller, reads one
    # marked exactly `true`, as if a listed runtime had written it.
    let syntheticNode = side{"measuredBy"}{"synthetic"}
    let syntheticMarked = syntheticNode != nil and syntheticNode.kind != JNull
    when not defined(btSyntheticSidecars):
      if cfg.syntheticSidecars:
        raise newException(ValueError,
          "IngestConfig.syntheticSidecars is set, and this build does not define " &
          "btSyntheticSidecars: only a test build reads a synthetic sidecar")
    let syntheticRead = syntheticMarked and cfg.syntheticSidecars and
                        syntheticNode.kind == JBool and syntheticNode.getBool
    if syntheticMarked:
      sidecarAccepted = syntheticRead
    else:
      sidecarAccepted = sidecarRuntimeAccepted(postHocResolver, resolverInput) and
                        (not inputStated or resolverInput.len > 0)
    if syntheticMarked and not syntheticRead:
      sidecarNotices.add sidecarPath & ": marked synthetic (measuredBy.synthetic = " &
        $syntheticNode & "), a test fixture rather than a resolver's answer; ignored " &
        "for every transaction"
    elif not sidecarAccepted:
      let input = (if not inputStated: ""
                   elif inputNode.kind == JString: " of flake input '" & resolverInput & "'"
                   else: " of flake input " & $inputNode)
      sidecarNotices.add sidecarPath & ": written by runtime '" &
        (if postHocResolver.len == 0: "(none named)" else: postHocResolver) & "'" &
        input & ", which tools/chain/sidecar-runtimes.json does not list; ignored " &
        "for every transaction the source-display rule judges"
    # ── THE ROWS IT ANSWERS ABOUT, WHICH §5.2b MARKS OPTIONAL ────────────────
    #
    # GUARDED, BECAUSE ITERATING A NIL `JsonNode` SEGFAULTS. This was
    # `for e in side{"transactions"}`, and `{}` answers a NIL node for an absent
    # key — `items` then dereferences it and the process DIES. A sidecar that
    # carries only the two members this contract requires of it, which §5.2b says
    # is conforming, killed the reader: not a refusal, not a `KeyError`, a
    # segfault. It is the fourth member of one family — a member the contract
    # marks optional, reached by the one form that cannot survive its absence —
    # after `provenance.l1ChainId` (a `KeyError`), `execSelectors[-1]` (an
    # `IndexDefect`, which is not even catchable) and the position stream's
    # `positioned`/`paths` (a nil stored into `%*` and dereferenced by `toPretty`).
    # A synthetic sidecar production may not read contributes no answer at all.
    var answered: JsonNode = nil
    if not syntheticMarked or syntheticRead: answered = side{"transactions"}
    for e in (if answered != nil and answered.kind == JArray: answered
              else: newJArray()):
      let h = e{"txHash"}.getStr
      let arts = e{"artifacts"}
      # `null` is the tool's own "this run did not finish asking" and stays unanswered here,
      # which lands the row on `Not checked` — the same honest outcome as no sidecar at all.
      if h.len > 0 and arts != nil and arts.kind == JArray:
        postHoc[h] = arts
        # Each entry's `executedClassFrom`, read HERE where the sidecar's entries are walked,
        # for the transaction's executed-class doubt (`source_display.executedClassDoubt`).
        var entries: seq[PostHocClass]
        var classSources: seq[JsonNode]
        for a in arts:
          entries.add (address: a{"address"}.getStr, classId: a{"contractClassId"}.getStr,
                       source: a{"executedClassFrom"}.getStr)
          classSources.add a{"classSource"}
        postHocExecutedFrom[h] = entries
        postHocClassSource[h] = classSources
      # POSITIONS ARE SEPARATE FROM THE RESOLUTION AND ARRIVE SEPARATELY. A resolution can
      # succeed and position nothing (the artifact keys no pc this execution walked), and the
      # tool writes `positions: null` or an `unavailable` reason for that. Only a column set
      # that actually positioned a step is carried forward; the rest is not a lesser answer to
      # the same question, it is an answer to a question with no rows in it.
      let pos = e{"positions"}
      if h.len > 0 and pos != nil and pos.kind == JObject and
         pos{"positioned"}.getInt(0) > 0:
        postHocPositions[h] = pos
  assertSlugAvailable(cfg.outDir, chain, "live-capture")
  let win = snap["window"]
  let finalizedAt = win["finalized"].getInt
  let tipAt = win["tip"].getInt

  # ---- THE CHAIN'S OWN HISTORY BOUNDARY, READ OFF THE CAPTURE ---------------
  #
  # `replayableFrom` is the lowest position the node could serve prestate for
  # when this capture was taken. It is the parameter of Chain-Support-Matrix.md
  # §1.3's floor, and it is the reason the untraced rows below it are untraced —
  # so it is MEASURED here rather than asserted anywhere, and a capture that
  # states none publishes no floor at all.
  #
  # An absent boundary is a valid capture (the conformance templates carry no
  # such member) and is deliberately not an error, for the reason the sidecars
  # are not: refusing the publish would make a capture taken before the member
  # existed unpublishable to buy a page a row it can already do without. The
  # honest answer is the unstated one, and the consumer distinguishes it from a
  # floor of zero.
  let boundaryNode = win{"replayableFrom"}
  let hasBoundary = boundaryNode != nil and boundaryNode.kind == JInt
  let replayableFromAt = (if hasBoundary: boundaryNode.getInt else: 0)

  # The two facts the registry row states that are gathered rather than read:
  # which ordering kinds this ingest actually published, and which instruction
  # sets its listings declare. Both are collected from what is written and
  # asserted to be singular before anything is declared, because a chain-wide
  # claim drawn from a set of more than one would be a claim about whichever
  # member was seen last.
  var orderKinds: set[TxOrderKind]
  var isaTokens: seq[string]

  # ---- WHICH RECORDER PRODUCED WHICH CONTAINER ------------------------------
  #
  # THIS USED TO BE ONE VALUE FOR THE WHOLE SNAPSHOT, AND THAT WAS A PROVENANCE
  # DEFECT WITH A URL ATTACHED TO IT.
  #
  # `traceArtifactId` commits to `recorderBuild` deliberately — ids.nim says why:
  # "changing the recorder must change the URL so a stale artifact cannot outlive
  # a bug fix". Derived from `provenance.runtimeCommit`, that commitment holds
  # only while a chain has been observed by exactly one recorder for its whole
  # life. It has not been. A chain is watched for days by `follow-chain.mjs`, the
  # recorder is improved during those days, and the snapshot then holds
  # containers produced by two different builds. With one value per snapshot the
  # only way to publish the newer container is to move the snapshot's commit —
  # which re-derives the address of every OLDER container and files bytes that
  # `29bd9cf` produced under a build that never ran them. That is precisely the
  # misattribution the artifact id exists to make impossible, arrived at through
  # the id's own front door.
  #
  # THE SNAPSHOT ALREADY KNEW. `follow-chain.mjs` has always written a
  # `captures[]` entry per catch carrying that catch's own `runtimeCommit` and
  # the `yielded[]` transactions it produced. The per-container truth was being
  # recorded and then thrown away one field short of the publisher. So this reads
  # it, and the fallback chain is ordered by how directly each source witnessed
  # the recording:
  #
  #   1. `transactions[].recordedBy` — the row's own statement, which is what a
  #      recorder that ran outside the follower (a re-record, a one-off) has to
  #      be able to say for itself.
  #   2. the `captures[]` entry that yielded this transaction — the follower's
  #      contemporaneous note of which build was running when it caught it.
  #   3. `provenance.runtimeCommit` — the snapshot-wide value, which is the right
  #      answer for the transactions of the initial one-shot scan and the only
  #      answer available for a snapshot written before `captures[]` existed.
  #
  # (3) IS WHY NOTHING MOVES THAT DID NOT ASK TO. When this rule landed, every row
  # of the committed captures resolved to the same commit under it as under the
  # old one — by (2) for the 20 the follower caught, by (3) for the rest — so
  # every derived id was byte-identical. The rule is not merely compatible with
  # the existing tree by luck; (3) is the old behaviour, kept as the floor.
  #
  # ONE ROW HAS SINCE TAKEN (1), and it is the demonstration the rule was built
  # for. `0x20ed5b91…` publishes the container the FRAMES recorder wrote for its
  # execution, so its row names that build in `recordedBy` and its `/t/**` address
  # is derived from it; the other 24 still come out of (2) and (3) and are
  # byte-identical to what they were. That is checked rather than asserted —
  # `tools/dev/dump_recorder_provenance.nim` exists to be diffed across exactly
  # this kind of change, and the diff over that publish is four files added, four
  # removed and two edited, out of 6,307.
  var recordedBy = initTable[string, string]()
  let caps = snap{"captures"}
  if caps != nil and caps.kind == JArray:
    for c in caps:
      let commit = c{"runtimeCommit"}.getStr
      if commit.len == 0: continue
      let yielded = c{"yielded"}
      if yielded == nil or yielded.kind != JArray: continue
      for y in yielded:
        let h = y{"txHash"}.getStr
        if h.len > 0: recordedBy[h] = commit
  for t in snap["transactions"]:
    let own = t{"recordedBy"}.getStr
    if own.len > 0: recordedBy[t["txHash"].getStr] = own

  let snapshotCommit = prov{"runtimeCommit"}.getStr

  # ── THE EXECUTABLE THAT RAN, NOT ONLY THE COMMIT IT WAS BUILT FROM ──────────
  #
  # `recorderBuildHash` is "the hash of the exact recorder artifact"
  # (Trace-Artifacts.md §2.1), and a source commit is not that. The chain
  # recorders link the trace writer statically, at a revision this repository's
  # flake pins. When that pin moved 7b8b587 -> e15374866 (`meta.dat` 6 -> 7,
  # 60700a0), every container from eth, flow, sol and sui changed bytes and no
  # recorder commit moved, so 36 `/t/**` addresses stayed where they were over
  # different bytes. The staging publish refused all 36 as determinism incidents
  # (run 41103424764), which is §2.8a working; the defect was the address.
  #
  # `provenance.recorder.artifact` is the digest of the recorder executable,
  # stated by the producer that ran it. It describes the build behind
  # `runtimeCommit`, so it is folded into that commit's ref only: a row that
  # names a different commit of its own was recorded by some other executable
  # this snapshot says nothing about, and keeps the commit-only form. A snapshot
  # that states no artifact — every committed capture before this field — keeps
  # every address it had.
  let recorderArtifact = (if recNode == nil: "" else: recNode{"artifact"}.getStr)

  proc recorderFor(commit: string): RecorderRef =
    ## The recorder ref for one runtime commit. Pure, so two containers from one
    ## build get one ref and one `/t/**` prefix, and two from different builds
    ## necessarily get two.
    let v = "l3-" & shortHash(commit)
    let artifact = (if commit == snapshotCommit: recorderArtifact else: "")
    RecorderRef(id: recorderId, build: recorderBuildHash(recorderId, v, artifact),
                version: v)

  proc recorderForTx(txHash: string): RecorderRef =
    recorderFor(if txHash in recordedBy: recordedBy[txHash] else: snapshotCommit)

  # TWO COMMITS THAT SHORTEN TO ONE LABEL ARE REFUSED, and this became worth
  # checking on this commit rather than before it. `recorderVersion` has always
  # been `shortHash` — the first ten hex characters — and while a snapshot had
  # exactly one recorder that truncation was a cosmetic choice about a label.
  # It is now the DISCRIMINATOR: `recorderBuildHash` hashes the label, so two
  # builds sharing ten characters would produce one build hash, one `/t/**`
  # prefix, and two containers silently filed as one recorder's work — the exact
  # misattribution this whole change exists to prevent, reintroduced through the
  # naming. It is a ~40-bit coincidence and it costs one table to refuse.
  #
  # SORTED, so the sentence a failure prints is the same on every run. The
  # published bytes cannot depend on this — it only ever raises — but a refusal
  # that names its two commits in table order is a refusal that reproduces
  # differently each time it is investigated.
  var allCommits: seq[string] = @[prov{"runtimeCommit"}.getStr]
  for _, commit in recordedBy: allCommits.add commit
  allCommits.sort()
  var labelOwner = initTable[string, string]()
  for commit in allCommits:
    if commit.len == 0: continue
    let v = "l3-" & shortHash(commit)
    if v in labelOwner and labelOwner[v] != commit:
      raise newException(ValueError,
        RuleRecorderLabelUnique &
        "the snapshot at " & snapPath &
        " names two recorder commits that shorten to the same " &
        "version label '" & v & "': " & labelOwner[v] & " and " & commit &
        ". The label is what `recorderBuildHash` hashes, so publishing both " &
        "would file two builds' containers under one recorder. Lengthen " &
        "`shortHash` rather than picking one of them.")
    labelOwner[v] = commit

  # The chain's DEFAULT pin — see the registry note below for what it now means.
  let rRef = recorderFor(snapshotCommit)
  let pRef = ProfileRef(name: profileName, hash: profileHash(profileName))

  # ---- registry: ADD this chain, never replace the file --------------------
  # The demo generator writes the registry first. A second producer that
  # overwrote it would delete the other chain's recorder pin and turn every one
  # of its transactions into `unsupported` — a data-plane fact invented by a
  # build-order accident. So this reads what is there and adds one key.
  #
  # WHAT `recorder` MEANS NOW, AND IT IS NARROWER THAN IT WAS. It is the chain's
  # DEFAULT — the recorder an overlay row is addressed under when the row names
  # none of its own. Every row this ingest writes for a container DOES name one
  # (see the overlay write), so the default is load-bearing only for rows
  # published before that field existed. It is written from
  # `provenance.runtimeCommit` and nothing else, which is exactly the value the
  # old code used for every container, so a re-ingest of an existing snapshot
  # writes the identical pin.
  #
  # `recorders` IS THE INVENTORY, and it exists so the mixed case is legible from
  # the registry rather than only by walking every overlay row. A chain carrying
  # two builds says so here, in one place, sorted so a regeneration is
  # byte-identical.
  let regRel = "registry" / "chains.v" & $ContractVersion & ".json"
  var reg =
    if fileExists(cfg.outDir / regRel): parseJson(readFile(cfg.outDir / regRel))
    else: %*{"version": ContractVersion, "chains": {}}
  # A DIFFERENT DEFAULT OVER A TREE THAT ALREADY HAS ONE IS REFUSED, and this is
  # the structural half of the fix rather than a belt-and-braces check. Rows
  # published by an older producer carry no recorder and are addressed by this
  # pin alone; moving it re-derives every one of their `/t/**` addresses and
  # leaves the containers stranded at the old ones. There is no version of that
  # which is a smaller problem than refusing, so it refuses, and it names both
  # builds because "the pin changed" without saying from what to what is not a
  # diagnosis.
  let incumbentPin = reg{"chains"}{chain}{"recorder"}{"build"}.getStr
  if incumbentPin.len > 0 and incumbentPin != rRef.build:
    raise newException(ValueError,
      "chain '" & chain & "' is already pinned in " & regRel & " to recorder " &
      "build '" & incumbentPin & "' and this snapshot's provenance would " &
      "re-pin it to '" & rRef.build & "' (runtimeCommit " &
      shortHash(snapshotCommit) & "). Every overlay row that names no recorder " &
      "of its own is addressed under that pin, so moving it re-derives their " &
      "trace addresses and attributes their containers to a build that did not " &
      "produce them. Record the newer recorder per transaction instead — " &
      "`transactions[].recordedBy`, or a `captures[]` entry that yields it.")
  # THE INVENTORY IS FILLED BY THE TRANSACTION LOOP AND THE ROW IS WRITTEN AFTER
  # IT, which is a deliberate reordering. `recorders` claims to list the builds
  # that produced THE CONTAINERS THIS TREE PUBLISHES; computed up here it would
  # instead list the builds named anywhere in the snapshot, including for
  # transactions the curated window drops. Those are two different sets, and only
  # one of them is checkable against the tree it describes.
  var recorderInventory = initTable[string, RecorderRef]()
  # THE DISPLAY DECISION EACH PUBLISHED TRACE WAS ADDRESSED UNDER, with the code
  # edges it was computed from, so the decision can be checked again once every
  # transaction's pointers are written (after the loop below).
  var decisionOfTrace: seq[tuple[tx: string, edges: seq[CodeEdge], id: string]]
  # THE CLASSES THIS RUN HAS PUBLISHED AN ADMITTING POINTER FOR. A later transaction
  # that withholds one of them does not withdraw it: the class has one pointer, and
  # the check after the loop refuses a trace addressed under a decision the final
  # pointers no longer give.
  var admittedThisRun = initTable[string, bool]()
  # THE CLASSES THIS RUN HAS ALREADY WITHDRAWN, so a class withheld by several
  # transactions gets its withdrawal once.
  var withdrawnThisRun = initTable[string, bool]()
  # Withdraw `cls` unless this run admitted it or already withdrew it. Every class
  # the run withholds goes through here, whichever transaction withholds it and
  # whether or not that transaction has a trace (Static-Site-Architecture.md §2.1a:
  # a pointer for every class the pipeline judges).
  proc withdrawClass(cls: string) =
    if cls.len == 0 or admittedThisRun.hasKey(cls) or withdrawnThisRun.hasKey(cls):
      return
    cfg.writeSourceWithdrawal(chain, cls)
    withdrawnThisRun[cls] = true
  # Delta mode's view of what the base generation lists, and the per-epoch
  # transaction states the loop below collects (M1/M2; see `IngestConfig.baseDir`).
  let listedByBase = cfg.baseListing(chain)
  # A generation's root reads no shard of a generation written before the class-decision
  # rule, or it could not state the rule itself (Static-Site-Architecture.md §2.1a). So
  # over such a base there is no shard to carry forward, and every one is written.
  let baseMarked = baseStatesSourceDecision(cfg, chain)
  let baseShards = (if baseMarked: listedByBase else: initTable[string, string]())
  var traceRecords: seq[tuple[tx: string, node: JsonNode, edges: seq[CodeEdge],
                              factsBlock, nowIn: string, trace: TraceAt]]   # written at the end
  var traceRecordAt: Table[string, int]
  # The render layer the root will declare, settled while the base is first read so a
  # delta asked to change it is refused before it writes (`IngestConfig.renderLayer`).
  let renderLayer = effectiveRenderLayer(cfg, chain)
  var txStateByEpoch = initTable[int, JsonNode]()
  var txStateLegacy = initOrderedTable[string, JsonNode]()   # path -> object
  var stateOfTx = initTable[string, JsonNode]()              # hash -> its entry in either form

  # ---- blocks --------------------------------------------------------------
  # Every enumerated block is published, including the empty ones. A block list
  # showing only the blocks that did work would misrepresent this chain: Aztec
  # testnet is mostly empty blocks, and hiding them would turn a ~1-in-11
  # heartbeat into an apparently continuous stream of activity.
  # `time` IS CARRIED ON THE ROW, and it is the only field here that no
  # published file reads. `BlockDetail` has no timestamp — the block list says
  # so in its Age column — so this exists for one consumer: the coverage span in
  # "About this data". It rides on the row rather than being looked up later
  # because the span has to be measured over THE PUBLISHED SET, and the
  # published set is this seq after the curation narrowing below. A second
  # height→time table read afterwards would be a second answer to "which blocks
  # is this about", which is the disagreement the curated/uncurated arms used to
  # institutionalise.
  #
  # `sys` IS THE BLOCK'S SYSTEM TRANSACTIONS, checked above and carried here
  # verbatim and in order so the block object below can publish them. A block
  # whose member is absent carries an empty seq, which the block object omits.
  var blockRows: seq[tuple[hash: string, height: int, parent: string,
                           txs: seq[string], time: int64, sys: seq[string]]]
  var byHeight = initTable[int, string]()
  # ── THE PARENT IS A BLOCK HASH, RESOLVED WITHIN THE CAPTURE ─────────────────
  #
  # `parentArchiveRoot` is "named after another chain" (produce-eth-snapshot.mjs):
  # an Ethereum or Sui producer puts the parent's HASH there, and Aztec puts the
  # parent's ARCHIVE ROOT — which is not any block's hash. Published as
  # `parentHash` verbatim, every Aztec block named a parent no reader could
  # resolve, so every block page on the live site read "the oldest block this
  # generation indexes" and offered no previous-block link (measured: 403 of 403
  # pages of the committed mainnet capture). So an archive root is mapped to the
  # block whose `archiveRoot` it is; a value that already is a block hash, or a
  # parent outside the capture, is kept as it was.
  var hashByArchiveRoot = initTable[string, string]()
  for b in snap["blocks"]:
    let ar = b{"archiveRoot"}.getStr
    if ar.len > 0: hashByArchiveRoot[ar] = b["hash"].getStr
  for b in snap["blocks"]:
    let h = b["number"].getInt
    var txs: seq[string]
    for t in b["transactions"]: txs.add t.getStr
    var sys: seq[string]
    let sysNode = b{"systemTransactions"}
    if sysNode != nil:
      for x in sysNode: sys.add x.getStr
    let parentRef = b["parentArchiveRoot"].getStr
    blockRows.add (b["hash"].getStr, h, hashByArchiveRoot.getOrDefault(parentRef, parentRef), txs,
                   b{"timestamp"}.getBiggestInt, sys)
    byHeight[h] = b["hash"].getStr
  # Ascending by height: the published maps and the block list are ordered by
  # the chain's own ordering, not by the order the capture happened to walk.
  blockRows.sort(proc (x, y: auto): int = cmp(x.height, y.height))

  let observedBlocks = blockRows.len
  # ── THE TALLEST BLOCK THE CAPTURE REACHED, taken BEFORE the curated window
  #    narrows the published set ──────────────────────────────────────────────
  #
  # This is the quantity `summary.stale` is about, and taking it after the
  # narrowing asks a different question with a different answer. A curated tree
  # publishes the window in which every transaction opens a container, which on
  # two of the three Aztec captures ends below the capture's own top block —
  # measured: `aztec` enumerated up to 70,183 and publishes up to 68,231. Those
  # captures DID reach the tip; what is narrower is what we chose to publish, and
  # calling a deliberate publishing choice "Behind tip" would report a product
  # decision as a data problem. Staleness is a property of the CAPTURE: did it
  # reach the chain's tip, or stop below it.
  #
  # `-1` when the capture enumerated nothing, so the comparison below is false
  # rather than reading an empty seq.
  let capturedHead = (if blockRows.len > 0: blockRows[^1].height else: -1)
  var observedTransactions = 0
  for t in snap["transactions"]: inc observedTransactions

  # ---- the curated window --------------------------------------------------
  # See `IngestScope`. `isFull` publishes everything and computes nothing here;
  # `isCurated` narrows the block record FIRST, so every loop below — blocks,
  # transactions, the height and block maps, the address segments, the head
  # pointer — is written over the published set rather than over the enumerated
  # one and then trimmed. A tree trimmed afterwards is a tree with two answers to
  # "what is on this chain" in it.
  var recordedHeights, tracelessHeights, positionedHeights: seq[int]
  for t in snap["transactions"]:
    let o = t["outcome"].getStr
    if o == "replayed" or o == "divergent":
      recordedHeights.add t["blockNumber"].getInt
      # READ OFF THE CAPTURE'S OWN MEASUREMENT and nothing else — the same field
      # `reader.sourcesView` reads, for the same reason. A post-hoc artifact
      # resolution can prove a class's source without the recording having
      # positioned a single step, and a window chosen on that would publish a
      # block whose transaction still opens a bytecode listing.
      if t{"recording"}{"stepsPositioned"}.getInt(0) > 0:
        positionedHeights.add t["blockNumber"].getInt
    else: tracelessHeights.add t["blockNumber"].getInt
  var allHeights: seq[int]
  for b in blockRows: allHeights.add b.height
  # The heights whose every row is a stated refusal, and the heights with any
  # row at all — `extendOverStatedRefusals`'s two inputs.
  var statedHeights, rowHeights: seq[int]
  block:
    var allStated = initTable[int, bool]()
    for t in snap["transactions"]:
      let h = t["blockNumber"].getInt
      allStated[h] = allStated.getOrDefault(h, true) and isStatedRefusal(t)
    for h, v in allStated:
      rowHeights.add h
      if v: statedHeights.add h
  var window = CurationWindow(lo: (if allHeights.len > 0: allHeights[0] else: 0),
                              hi: (if allHeights.len > 0: allHeights[^1] else: 0),
                              found: true, why: "")

  # ── `isCuratedIfWhole`: ASK WHETHER THE CURATED PROMISE CAN BE KEPT ────────
  #
  # Decided HERE and not inside `curationWindow`, for the reason the invariant
  # re-check below gives about itself: the promise is a property of the window
  # AND of the outcomes inside it, and `curationWindow` sees only heights. A
  # capture whose blocks each settle one transaction gets `isCurated`; one whose
  # blocks settle many gets `isFull`, which is the remedy the two refusals below
  # already prescribe in words.
  #
  # THE PROBE IS THE REFUSALS' OWN PREDICATE, run without raising. Writing it as
  # a second rule would be a second answer to "is this capture curatable", and
  # the two would drift the first time either refusal moved — so the same two
  # conditions are asked, in the same order, and the ONLY difference is that
  # this one answers in data.
  #
  # `curationWindow` is therefore called twice on the path that probes, and that
  # is deliberate rather than overlooked: it is a pure function of four seqs
  # called with the same four, so the probe and the binding below cannot come to
  # different answers. Hoisting it would put the window in scope before the
  # scope that decides whether there IS one.
  var scope = cfg.scope
  var scopeFellBack = false
  if cfg.scope == isCuratedIfWhole:
    let probe = extendOverStatedRefusals(
      curationWindow(allHeights, recordedHeights, tracelessHeights,
                     positionedHeights),
      allHeights, statedHeights, rowHeights)
    var whole = probe.found
    if whole:
      for t in snap["transactions"]:
        let h = t["blockNumber"].getInt
        if h < probe.lo or h > probe.hi: continue
        let o = t["outcome"].getStr
        if o != "replayed" and o != "divergent" and not isStatedRefusal(t):
          whole = false
          break
    scope = if whole: isCurated else: isFull
    scopeFellBack = not whole

  if scope == isCurated:
    window = extendOverStatedRefusals(
      curationWindow(allHeights, recordedHeights, tracelessHeights,
                     positionedHeights),
      allHeights, statedHeights, rowHeights)
    if not window.found:
      raise newException(ValueError,
        "a curated ingest of '" & chain & "' found no window in which every " &
        "transaction carries a trace: the capture recorded none, and every " &
        "block it enumerated settled a transaction it could not replay. There " &
        "is nothing here that satisfies the promise a curated build makes. " &
        "Ingest this capture with scope=isFull, which publishes each of those " &
        "transactions with the producer's own sentence about why it has no trace.")
    var kept: seq[typeof(blockRows[0])]
    for b in blockRows:
      if b.height >= window.lo and b.height <= window.hi: kept.add b
    blockRows = kept
    if blockRows.len == 0:
      raise newException(ValueError,
        "the curated window " & $window.lo & "–" & $window.hi & " for '" &
        chain & "' selected no block; refusing to publish an empty chain")

  # THE INVARIANT, RE-CHECKED OVER WHAT IS ABOUT TO BE WRITTEN. `curationWindow`
  # is supposed to guarantee this and the check does not trust it to: a window
  # off by one at either end publishes a transaction that cannot be opened, and
  # that is precisely the thing a curated build promises does not happen. It is
  # cheap and it is at the composition of the two facts — the window and the
  # outcomes — rather than inside the proc that produced only one of them.
  if scope == isCurated:
    for t in snap["transactions"]:
      let h = t["blockNumber"].getInt
      if h < window.lo or h > window.hi: continue
      let o = t["outcome"].getStr
      if o != "replayed" and o != "divergent" and not isStatedRefusal(t):
        raise newException(ValueError,
          "the curated window " & $window.lo & "–" & $window.hi & " for '" &
          chain & "' contains transaction " & shortHash(t["txHash"].getStr) &
          " in block " & $h & " with outcome '" & o & "', which publishes no " &
          "container and states no reason. A curated chain promises every " &
          "transaction on it opens or says why it cannot.")

  # `byHeight` MAPS ONLY PUBLISHED BLOCKS, and it is rebuilt here rather than
  # populated during enumeration. It answers two questions further down — which
  # block a transaction sits in, and which hash the finalized pointer names — and
  # both must be answerable only about blocks this generation actually carries.
  # Built over the enumerated set it would resolve `finalized` to the hash of a
  # block a curated tree does not publish, i.e. a pointer into a 404.
  byHeight.clear()
  for b in blockRows: byHeight[b.height] = b.hash

  # ---- transactions --------------------------------------------------------
  var txCount, withTrace, divergentCount, prunedCount, totalContainerBytes = 0
  # HOW MANY OF THE TRACED ROWS STEP AT SOURCE LEVEL — §1.2's T2 — counted from
  # the same `measuredSourceLevel` each row's manifest publishes, so the chain-wide
  # tally and the per-transaction claim are one measurement read twice. It is what
  # lets a landing page state a tier as a DISTRIBUTION over what was recorded,
  # which §1.2 permits, instead of as a chain-wide badge, which it does not.
  var withSourceLevel = 0
  # REFUSALS ARE COUNTED SEPARATELY FROM PRUNING, because they are opposite facts
  # about the same window and the page must not merge them. A pruned transaction was
  # never replayable when it was reached; a REFUSED one was — its body was still
  # served — and the replay declined. Saying "no transaction inside the window was
  # replayable" over a refusal is false in the direction that matters: it blames the
  # chain for a fault on this side of the wire.
  var refusedCount = 0
  var refusalNames: seq[string]
  # ING-3: PER-REASON REFUSAL COUNTS, ZERO-FILLED OVER THE WHOLE CLOSED SET.
  #
  # `refusedCount` above counts one outcome string. It does not count
  # `not-first-in-block`, which is an outcome three of this repository's four
  # capture tools write, so a snapshot holding one had it in NO count at all.
  # These counters range over the reasons instead, every member present on every
  # summary whether or not it fired — an absent key reads as "this reason does
  # not exist here", where a published zero reads as "this reason exists and has
  # not fired", and only the second makes the first `not-first-in-block: 1` a
  # diff against a line somebody was already looking at.
  var refusalReasonCounts = initTable[string, int]()
  for id in refusalReasonIds(): refusalReasonCounts[id] = 0
  var untracedCount = 0
  var addrTxsByHeight = initTable[string, Table[int, seq[string]]]()
  var addrOrder: seq[string]

  proc participate(address: string, height: int, txHash: string) =
    if address.len == 0: return
    if address notin addrTxsByHeight:
      addrTxsByHeight[address] = initTable[int, seq[string]]()
      addrOrder.add address
    var bh = addrTxsByHeight[address]
    if height notin bh: bh[height] = @[]
    if txHash notin bh[height]: bh[height].add txHash
    addrTxsByHeight[address] = bh

  # ── PASS 1: EVERY TRANSACTION'S CLASS RECORDS, BEFORE ANY IS RENDERED ──────
  #
  # A class's source-display decision is published once, as its `/src` pointer,
  # and that pointer enters the trace address of every transaction that executed
  # the class (Trace-Artifacts.md §2.1a). So the records of every transaction are
  # gathered, checked and supplemented here first, and the capture's own decision
  # for each class is known before any transaction is rendered. A transaction known
  # only through the sidecar then inherits that decision (pass 2), and the render
  # loop below reads the result.
  var txRecords = initTable[string, TxClassRecords]()
  var ownDecision = initTable[string, OwnDecision]()
  # Every judged transaction's decision for each class it has records of, the first
  # one seen per class; any later one that differs refuses the capture.
  var classVerdict = initTable[string, ClassVerdict]()
  var sideOnlyValues = initTable[string, seq[SideValues]]()
  for t in snap["transactions"]:
    let txHash = t["txHash"].getStr
    let height = t["blockNumber"].getInt
    if height < window.lo or height > window.hi: continue
    # THE CAPTURE'S OWN RECORD FIRST, the sidecar only where there is none. `artifactsOf` is
    # the one place that choice is made, so the code edges and the published summary below
    # cannot come to disagree about which array they were built from.
    # ONE SUBSCRIPT, for the reason `capturedLabel` gives below: `t{"artifacts"} != nil`
    # and `t["artifacts"]` in one expression is a safe bracket that reads as a required
    # member, and the member is genuinely optional — a capture taken before the runtime
    # could resolve artifacts carries no such key at all, and telling that from "looked,
    # found nothing" is the whole point of the three-state rule below.
    let artifactsNode = t{"artifacts"}
    let capturedArtifacts =
      if artifactsNode != nil and artifactsNode.kind == JArray: artifactsNode
      else: nil

    # ── ONE SOURCE-DISPLAY DECISION PER CLASS, MADE HERE AND READ EVERYWHERE ──
    #
    # Whether a class's source and debug information may be shown is decided ONCE,
    # from the class's own records, by `source_display.classDecision`, and every
    # surface below reads that answer: the bundle and its `/src` pointer (which ARE
    # the published decision, Static-Site-Architecture.md §2.1a), the position
    # stream, the call frames and the manifest's `sourceLevel`. The transaction
    # object carries none of it. Two surfaces asking two different fields is how a
    # badge came to say one thing while the bundle gate did another.
    #
    # THE RECORDS ARE THE ARTIFACT ENTRIES (`artifactsOf`) AND THE CAPTURE'S SOURCE
    # BUNDLES, and inside the rule's scope they must agree: each states the same
    # binding, pin and origin for its class, or the capture is refused rather than
    # published under either record (`S5-SOURCE-BINDING-AGREE`).
    #
    # IN SCOPE BY THE CAPTURE, OR BY THIS ROW'S OWN LISTING: an instruction listing
    # that states a judged instruction set brings its transaction into scope even
    # when the snapshot declared none.
    var rowListingIsa: seq[string]
    block:
      var insRel0 = t{"instructions"}.getStr
      if insRel0.len == 0: insRel0 = DefaultInstructionsDir / (txHash & ".json")
      let insFile0 = cfg.snapshotDir / insRel0
      if fileExists(insFile0):
        let ins0 = parseJson(readFile(insFile0))
        if ins0 != nil and ins0.kind == JObject and ins0{"isa"}.getStr.len > 0:
          rowListingIsa.add ins0{"isa"}.getStr
    let txInScope = captureInScope or
                    sourceDisplayInScope(chain, recorderId, rowListingIsa)
    # The sidecar is read for this transaction only from a listed runtime revision,
    # where the rule judges it (`sidecarAccepted` above).
    let sidecarUsable = sidecarAccepted or not txInScope
    let postHocAnswer =
      if capturedArtifacts == nil and txHash in postHoc: postHoc[txHash]
      else: nil
    # A statement rather than an expression, so that the member census does not
    # read the scope test as a view onto the sidecar.
    var postHocArtifacts: JsonNode = nil
    if sidecarUsable: postHocArtifacts = postHocAnswer
    let artifactsOf =
      if capturedArtifacts != nil: capturedArtifacts else: postHocArtifacts
    # ── WHETHER THIS TRANSACTION MAY BIND ANY CLASS AT ALL (Source-Resolution §4.4) ──
    #
    # Decided from the row and the sidecar entries this reader read, never from a
    # producer's verdict (`source_display.executedClassDoubt`). A doubted transaction
    # makes no class decision: it is left out of the comparison below and of the
    # capture's own decision, inherits nothing in pass 2 and withdraws nothing, because
    # the class its records name may not be the class it ran. The render loop then
    # shows none of its classes at source level, and its txstate says why.
    var ownClasses: seq[RecordedClass]
    if capturedArtifacts != nil:
      for a in capturedArtifacts:
        ownClasses.add (address: a{"address"}.getStr, classId: a{"contractClassId"}.getStr)
    let classDoubt = executedClassDoubt(txInScope, t{"executedClassUnpinned"}.getBool,
      t{"contractReferenceBlock"}, t{"blockNumber"}, capturedArtifacts != nil,
      ownClasses,
      (if sidecarUsable: postHocExecutedFrom.getOrDefault(txHash) else: @[]),
      sidecarUsable and txHash in postHocPositions)
    if txInScope and not sourceDisplayRecorderKnown(recorderId):
      raise newException(ValueError,
        RuleSourceRecorderKnown &
        "transaction " & txHash & " of the snapshot for chain '" & chain & "' at " &
        snapPath & " states an instruction set tools/chain/source-display.json " &
        "judges, and was recorded by '" & recorderId & "', which that table does " &
        "not list. " & ruleStatement("S5-SOURCE-RECORDER-KNOWN"))
    var srcRel = t{"sourceBundles"}.getStr
    if srcRel.len == 0: srcRel = DefaultSourcesDir / (txHash & ".json")
    let srcPath = cfg.snapshotDir / srcRel
    var artifactBindings = initTable[string, seq[ClassBinding]]()
    var bundleBindings = initTable[string, ClassBinding]()
    # The artifact hash and debug digest each captured bundle states, for the
    # sidecar comparison below.
    var bundleArtifactHash = initTable[string, string]()
    var bundleDebugDigest = initTable[string, string]()
    # The classes whose missing binding the sidecar supplied, with the record they
    # are judged by; their published bundle says `measuredPostHoc`.
    var postHocBinding = initTable[string, ClassBinding]()
    if txInScope:
      if artifactsOf != nil:
        for a in artifactsOf:
          let cls = a{"contractClassId"}.getStr
          if cls.len == 0: continue
          # EVERY MEMBER SPELLED HERE, so the member census sees each subscript.
          let aPin = a{"pin"}
          let aPinIsObject = aPin != nil and aPin.kind == JObject
          artifactBindings.mgetOrPut(cls, @[]).add bindingFromMembers(
            a{"binding"}, a{"bindingRefusal"}, a{"origin"}, a{"resolved"}, aPin,
            (if aPinIsObject: aPin{"name"} else: nil),
            (if aPinIsObject: aPin{"version"} else: nil),
            (if aPinIsObject: aPin{"integrity"} else: nil))
      # A row stating `sourcesSha256` with no file is refused by `readStated`, so it is read then too.
      if fileExists(srcPath) or t{"sourcesSha256"}.getStr.len > 0:
        var srcPresent = false
        let capturedDoc = parseJson(readStated(snapPath, txHash, srcPath, "sourcesSha256", t{"sourcesSha256"}, t{"containerSha256"}.getStr.len > 0, srcPresent))
        let capturedBundles = capturedDoc{"bundles"}
        if capturedBundles != nil and capturedBundles.kind == JArray:
          for b in capturedBundles:
            let cls = b{"codeHash"}.getStr
            if cls.len == 0: continue
            let bPin = b{"pin"}
            let bPinIsObject = bPin != nil and bPin.kind == JObject
            let bb = bindingFromMembers(
              b{"binding"}, b{"bindingRefusal"}, b{"origin"}, nil, bPin,
              (if bPinIsObject: bPin{"name"} else: nil),
              (if bPinIsObject: bPin{"version"} else: nil),
              (if bPinIsObject: bPin{"integrity"} else: nil))
            if cls in bundleBindings and not sameBinding(bundleBindings[cls], bb):
              raise newException(ValueError,
                RuleSourceBindingAgree &
                "two source bundles for class " & cls & " of " & txHash & " in " &
                srcPath & " disagree: " & describe(bundleBindings[cls]) & " against " &
                describe(bb) & ". " & ruleStatement("S5-SOURCE-BINDING-AGREE"))
            bundleBindings[cls] = bb
            if b{"artifactHash"}.getStr.len > 0:
              bundleArtifactHash[cls] = b{"artifactHash"}.getStr
            if b{"debugDigest"}.getStr.len > 0:
              bundleDebugDigest[cls] = b{"debugDigest"}.getStr
      for cls, entries in artifactBindings:
        for e in entries:
          if e.malformed.len > 0 or not sameBinding(e, entries[0]):
            raise newException(ValueError,
              RuleSourceBindingAgree &
              "the artifact entries for class " & cls & " of " & txHash & " in " &
              snapPath & (if e.malformed.len > 0: " are malformed: " & e.malformed
                          else: " disagree: " & describe(entries[0]) & " against " &
                                describe(e)) &
              ". " & ruleStatement("S5-SOURCE-BINDING-AGREE"))
        if cls in bundleBindings and not sameBinding(bundleBindings[cls], entries[0]):
          raise newException(ValueError,
            RuleSourceBindingAgree &
            "the artifact entry and the source bundle for class " & cls & " of " &
            txHash & " disagree: the entry in " & snapPath & " states " &
            describe(entries[0]) & " and the bundle in " & srcPath & " states " &
            describe(bundleBindings[cls]) & ". " &
            ruleStatement("S5-SOURCE-BINDING-AGREE"))
      for cls, bb in bundleBindings:
        if bb.malformed.len > 0:
          raise newException(ValueError,
            RuleSourceBindingAgree &
            "the source bundle for class " & cls & " of " & txHash & " in " &
            srcPath & " is malformed: " & bb.malformed & ". " &
            ruleStatement("S5-SOURCE-BINDING-AGREE"))
      # ── A MISSING BINDING, SUPPLIED BY THE SIDECAR (Source-Resolution §4.4) ──
      #
      # A resolution measured after the capture may fill a binding the capture did
      # not state, and never replace one it did (`sidecarSupplement` states every
      # condition). The capture is the answer recorded as the transaction executed.
      #
      # WHERE THE TRANSACTION'S ENTRIES ARE THE SIDECAR'S OWN (the capture recorded
      # no `artifacts`), there is no capture entry to compare a sidecar entry with:
      # the class can only inherit the decision the capture made from its own entries
      # elsewhere (pass 2).
      if postHocArtifacts != nil:
        # Decided in the inheritance pass below, once every transaction's own
        # records are known: the values each sidecar entry states, in the order of
        # `artifactBindings`' entries.
        var vals: seq[SideValues]
        # The sidecar's own record of this transaction, named directly so the member
        # census reads these subscripts as the sidecar's alone.
        for se in postHoc[txHash]:
          if se == nil or se.kind != JObject: continue
          let cls = se{"contractClassId"}.getStr
          if cls.len == 0: continue
          let sAdm = se{"admitted"}
          vals.add SideValues(cls: cls, artifactHash: se{"artifactHash"}.getStr,
                              debugDigest: se{"debugDigest"}.getStr,
                              admitted: sAdm != nil and sAdm.kind == JBool and sAdm.getBool)
        sideOnlyValues[txHash] = vals
      elif capturedArtifacts != nil and sidecarUsable and txHash in postHoc:
        # Each capture entry meets the sidecar entry for the SAME ADDRESS, so the
        # class id is compared rather than used to find the entry. The sidecar's
        # entries are walked directly (not through a lookup table) so that the
        # member census attributes every subscript below to the sidecar.
        var nth = initTable[string, int]()
        for a in capturedArtifacts:
          let cls = a{"contractClassId"}.getStr
          if cls.len == 0: continue
          let i = nth.getOrDefault(cls)
          nth[cls] = i + 1
          let addr0 = a{"address"}.getStr.toLowerAscii
          for se in postHoc[txHash]:
            if se == nil or se.kind != JObject or
               se{"address"}.getStr.toLowerAscii != addr0: continue
            # EVERY MEMBER SPELLED HERE, so the member census sees each subscript.
            let sPin = se{"pin"}
            let sPinIsObject = sPin != nil and sPin.kind == JObject
            let side = bindingFromMembers(
              se{"binding"}, se{"bindingRefusal"}, se{"origin"}, se{"resolved"}, sPin,
              (if sPinIsObject: sPin{"name"} else: nil),
              (if sPinIsObject: sPin{"version"} else: nil),
              (if sPinIsObject: sPin{"integrity"} else: nil))
            # The values the capture states for the class: its entry's, and its
            # bundle's. An absent one is left out; none at all fills nothing.
            var hashes, digests: seq[string]
            if a{"artifactHash"}.getStr.len > 0: hashes.add a{"artifactHash"}.getStr
            if cls in bundleArtifactHash: hashes.add bundleArtifactHash[cls]
            if a{"debugDigest"}.getStr.len > 0: digests.add a{"debugDigest"}.getStr
            if cls in bundleDebugDigest: digests.add bundleDebugDigest[cls]
            # `admitted` is the runtime's own record; an entry without it is a
            # runtime that recorded no admission, and reads as not admitted.
            let sAdmitted = se{"admitted"}
            let sup = sidecarSupplement(
              artifactBindings[cls][i], cls, hashes, digests, side,
              se{"contractClassId"}.getStr, se{"artifactHash"}.getStr,
              se{"debugDigest"}.getStr,
              sAdmitted != nil and sAdmitted.kind == JBool and sAdmitted.getBool)
            case sup.outcome
            of soFilled:
              artifactBindings[cls][i] = sup.binding
              if cls notin postHocBinding: postHocBinding[cls] = sup.binding
            of soWithheld:
              sidecarNotices.add txHash & " class " & cls & ": binding not supplied: " &
                sup.why
            of soIgnored:
              sidecarNotices.add txHash & " class " & cls & ": sidecar entry ignored: " &
                sup.why
            of soNone: discard
            break
        # THE BUNDLE IS JUDGED BY THE SAME SUPPLIED RECORD, with its own origin.
        for cls, filled in postHocBinding:
          if cls in bundleBindings and statesNoBinding(bundleBindings[cls]):
            var bb = filled
            bb.origin = bundleBindings[cls].origin
            bb.resolved = bundleBindings[cls].resolved
            bundleBindings[cls] = bb
    # ── ONE DECISION PER CLASS PER CAPTURE, FROM THE CAPTURE'S OWN ENTRIES ──
    #
    # Source-Resolution.md §4.4. A class's source pointer is one per class and enters
    # the trace address of every transaction that executed it, so two transactions
    # that decide a class differently (one shows it and another withholds it, or they
    # state different bindings or pins) cannot both be published. The capture is
    # refused by name, whichever transaction comes first; the ingest never picks one.
    # The classes judged are those of the transaction's artifact entries and of its
    # source bundles. Records that withhold a class for the same stated binding are
    # one decision. `origin` is descriptive and is not compared. A binding the sidecar
    # filled into one of this transaction's own entries (above) is its own decision
    # and is compared here; a transaction known only through the sidecar makes none
    # (`capturedArtifacts` is nil) and inherits in pass 2.
    if txInScope and capturedArtifacts != nil and classDoubt.len == 0:
      var judged: seq[string]
      for cls in artifactBindings.keys: judged.add cls
      for cls in bundleBindings.keys:
        if cls notin artifactBindings: judged.add cls
      for cls in judged:
        let entries = artifactBindings.getOrDefault(cls)
        let v = ClassVerdict(
          txHash: txHash,
          shown: classDecision(true, entries, bundleBindings.getOrDefault(cls),
                               cls in bundleBindings),
          stated: (if entries.len > 0: entries[0] else: bundleBindings[cls]))
        if cls notin classVerdict:
          classVerdict[cls] = v
          continue
        let first = classVerdict[cls]
        if first.shown != v.shown or not sameBindingWords(first.stated, v.stated):
          proc says(x: ClassVerdict): string =
            "transaction " & x.txHash &
              (if x.shown: " shows it at source level" else: " withholds it") &
              " with " & describe(x.stated)
          raise newException(ValueError,
            RuleClassDecisionsDisagree &
            "two transactions of the snapshot at " & snapPath & " decide class " &
            cls & " differently: " & says(first) & ", and " & says(v) & ". " &
            ruleStatement("S5-CLASS-DECISIONS-DISAGREE"))
    # THE CAPTURE'S OWN DECISION FOR EACH CLASS, from transactions with entries of
    # their own: the first that shows a class decides it, with the artifact hash and
    # debug digest of its bundle (or of its entry, where it carries no bundle).
    if txInScope and capturedArtifacts != nil and classDoubt.len == 0:
      var entryArtifactHash = initTable[string, string]()
      var entryDebugDigest = initTable[string, string]()
      for a in capturedArtifacts:
        let cls = a{"contractClassId"}.getStr
        if cls.len == 0: continue
        if a{"artifactHash"}.getStr.len > 0: entryArtifactHash[cls] = a{"artifactHash"}.getStr
        if a{"debugDigest"}.getStr.len > 0: entryDebugDigest[cls] = a{"debugDigest"}.getStr
      for cls, entries in artifactBindings:
        if cls in ownDecision: continue
        if not classDecision(true, entries, bundleBindings.getOrDefault(cls),
                             cls in bundleBindings):
          continue
        ownDecision[cls] = OwnDecision(
          txHash: txHash, binding: entries[0],
          artifactHash: bundleArtifactHash.getOrDefault(cls,
                                                        entryArtifactHash.getOrDefault(cls)),
          debugDigest: bundleDebugDigest.getOrDefault(cls,
                                                      entryDebugDigest.getOrDefault(cls)),
          postHoc: cls in postHocBinding,
          entry: (block:
            var found: JsonNode = nil
            for a in capturedArtifacts:
              if found == nil and a.kind == JObject and
                 a{"contractClassId"}.getStr == cls: found = a
            found))
    txRecords[txHash] = TxClassRecords(
      inScope: txInScope, sidecarUsable: sidecarUsable, classDoubt: classDoubt,
      artifactBindings: artifactBindings, bundleBindings: bundleBindings,
      postHocBinding: postHocBinding)

  # ── PASS 2: A TRANSACTION KNOWN ONLY THROUGH THE SIDECAR INHERITS THE DECISION ──
  #
  # Source-Resolution.md §4.4, "One decision per class per capture". Its entries are
  # the sidecar's own, so there is no capture entry to compare them with. A class the
  # capture decided from its own entries elsewhere is taken with THAT decision's
  # binding and pin, when the sidecar entry's artifact hash and debug digest equal
  # the decision's bundle, the entry carries the runtime's `admitted: true` and its
  # binding agrees; otherwise the capture is refused, because one transaction cannot
  # withhold a class whose pointer the capture publishes. A class the capture has not
  # decided takes nothing from the sidecar and stays at the bytecode level.
  for txHash, vals in sideOnlyValues:
    var rec = txRecords[txHash]
    # A doubted transaction takes no decision from the capture: it binds nothing.
    if rec.classDoubt.len > 0: continue
    var nth = initTable[string, int]()
    var inherited = initTable[string, ClassBinding]()
    for v in vals:
      let i = nth.getOrDefault(v.cls)
      nth[v.cls] = i + 1
      if v.cls notin rec.artifactBindings or i >= rec.artifactBindings[v.cls].len:
        continue
      let e = rec.artifactBindings[v.cls][i]
      if v.cls notin ownDecision:
        if not statesNoBinding(e):
          sidecarNotices.add txHash & " class " & v.cls & ": binding not supplied: " &
            "the capture decided no source display for this class from its own " &
            "entries, and a transaction known only through the sidecar cannot decide it"
        rec.artifactBindings[v.cls][i] = unboundCopy(e)
        continue
      let d = ownDecision[v.cls]
      let whyNot = inheritWhyNot(d.binding, d.artifactHash, d.debugDigest, e,
                                 v.artifactHash, v.debugDigest, v.admitted)
      if whyNot.len > 0:
        raise newException(ValueError,
          RuleSidecarDecidedClass &
          "transaction " & txHash & " is known only through the sidecar " &
          sidecarPath & ", and its entry for class " & v.cls & " cannot take the " &
          "decision the capture made for that class at transaction " & d.txHash &
          ": " & whyNot & ". " & ruleStatement("S5-SIDECAR-DECIDED-CLASS"))
      var b = d.binding
      b.origin = e.origin
      b.resolved = e.resolved
      rec.artifactBindings[v.cls][i] = b
      if v.cls notin inherited: inherited[v.cls] = b
    for cls, b in inherited:
      # THE BUNDLE IS THE DECIDING ONE, BYTE FOR BYTE: a bundle is content-addressed
      # and the class has one pointer, so this transaction's copy states exactly what
      # the deciding transaction's states, `measuredPostHoc` included.
      if ownDecision[cls].postHoc: rec.postHocBinding[cls] = b
      else: rec.inheritedBinding[cls] = b
      if cls in rec.bundleBindings and statesNoBinding(rec.bundleBindings[cls]):
        var bb = b
        bb.origin = rec.bundleBindings[cls].origin
        bb.resolved = rec.bundleBindings[cls].resolved
        rec.bundleBindings[cls] = bb
    txRecords[txHash] = rec

  # THE CLASS DECISION FOR ONE TRANSACTION, as one function over its records.
  # Outside the rule's scope every class is shown, as it was before the rule existed.
  proc classShownIn(rec: TxClassRecords, cls: string): bool =
    rec.classDoubt.len == 0 and
      classDecision(rec.inScope, rec.artifactBindings.getOrDefault(cls),
                    rec.bundleBindings.getOrDefault(cls), cls in rec.bundleBindings)


  # ── ONE BUNDLE PER CLASS, CHOSEN BEFORE ANY TRACE IS ADDRESSED ──────────────
  # (Trace-Artifacts.md §2.1a, "One bundle per class")
  #
  # A class has one pointer, and every trace that ran the class is addressed under
  # the bundle it names. The render loop used to write each transaction's own bundle
  # and pointer in turn, so two transactions offering the same class's bundle with
  # different bytes (an Aptos capture states the read version per transaction in the
  # bundle's provenance) moved the pointer under the trace addressed first, and the
  # check after the loop refused the run. So every transaction is read here first,
  # each class's bundle is chosen out of everything offered for it by a rule that
  # does not depend on the order of the transactions (`chooseSourceBundle`: the
  # stronger attestation, then the bundle already published, then the smaller id),
  # and only the chosen bundle is written, once.
  #
  # A CONFLICT (bundles that differ in more than their provenance text) is named in
  # `IngestResult.bundleConflicts`. A fixed capture build refuses it before anything
  # is published (`bcpRefuse`); a follower tick publishes the chosen bundle and goes
  # on (`bcpReport`), because a live chain must not stop on one resolution's answer.
  var offersOf = initTable[string, seq[BundleOffer]]()
  var bundleOf = initTable[string, JsonNode]()        # by bundle id
  # THE TRANSACTIONS THAT WITHHELD THEIR BUNDLE FOR A CLASS, and why, by class.
  var withheldOf = initTable[string, seq[tuple[txHash, why: string]]]()
  # WHAT EACH TRANSACTION OFFERS, as the render loop publishes it: per bundle its class
  # and whether it was admitted or withheld (and why). The files of an admitted bundle
  # are kept once per distinct bundle (`bundleOf`), not per transaction.
  var offersOfTx = initTable[string, seq[BundleWorkItem]]()
  for t in snap["transactions"]:
    let txHash = t["txHash"].getStr
    let height = t["blockNumber"].getInt
    if height < window.lo or height > window.hi: continue
    let outcome = t["outcome"].getStr
    let replayed = outcome == "replayed" or outcome == "divergent"
    if not replayed: continue
    # The same reading as the render loop's, which publishes what is chosen here.
    let measuredSourceLevel = replayed and t{"recording"}{"sourceLevel"}.getBool
    let artifactsNode = t{"artifacts"}
    let capturedArtifacts =
      if artifactsNode != nil and artifactsNode.kind == JArray: artifactsNode
      else: nil
    let rec = txRecords[txHash]
    let txInScope = rec.inScope
    let sidecarUsable = rec.sidecarUsable
    let postHocAnswer =
      if capturedArtifacts == nil and txHash in postHoc: postHoc[txHash]
      else: nil
    var postHocArtifacts: JsonNode = nil
    if sidecarUsable: postHocArtifacts = postHocAnswer
    let artifactsOf =
      if capturedArtifacts != nil: capturedArtifacts else: postHocArtifacts
    var srcRel = t{"sourceBundles"}.getStr
    if srcRel.len == 0: srcRel = DefaultSourcesDir / (txHash & ".json")
    let srcPath = cfg.snapshotDir / srcRel
    let txWithheld = rec.classDoubt
    let postHocBinding = rec.postHocBinding
    let inheritedBinding = rec.inheritedBinding
    let shownClass = proc (cls: string): bool = classShownIn(rec, cls)
    var work: seq[BundleWorkItem]
    # WHETHER THE TRANSACTION HAS POSITIONS TO PUT TEXT BEHIND, decided exactly as the
    # render loop decides it (see the comments there, at the same three names): the
    # sidecar's positions for an undoubted transaction, or the capture's own stream file
    # beside a recording that positioned steps. Only whether a stream exists matters
    # here; the render loop reads and checks it.
    let hasPostHocPositions = sidecarUsable and txWithheld.len == 0 and
                              txHash in postHocPositions
    var posRel = t{"positions"}.getStr
    if posRel.len == 0: posRel = DefaultPositionsDir / (txHash & ".json")
    let capturedPosPath = cfg.snapshotDir / posRel
    let capturedPositions = t{"recording"}{"stepsPositioned"}.getInt(0) > 0 and
                            (fileExists(capturedPosPath) or hasPostHocPositions)
    # A DOUBTED TRANSACTION READS NO BUNDLE: it shows none of its classes, so there is
    # no text to publish and no missing text to refuse.
    if txWithheld.len == 0 and (measuredSourceLevel or hasPostHocPositions or
       (capturedPositions and fileExists(srcPath))):
      # THE REASON IS NAMED, because there are now two ways to get here and they are
      # different facts. A capture that MEASURED source level and shipped no bundle is a
      # broken capture; a post-hoc positioning with no text is a tool that computed
      # coordinates into files it did not carry. Both are refusals and neither is the
      # other's diagnosis.
      let why =
        if measuredSourceLevel:
          "the capture measured " & txHash & " as source level"
        elif capturedPositions:
          "the capture positioned " &
          $t{"recording"}{"stepsPositioned"}.getInt(0) & " step(s) of " & txHash
        else:
          "source positions were computed for " & txHash
      if not fileExists(srcPath):
        raise newException(ValueError,
          RuleBundleRequired &
          why & " and this snapshot carries no source bundle for it (looked for " &
          srcPath & "); refusing to publish positions with no text to put behind " &
          "them, which would put the debugger's source pane on a file it cannot fetch")
      var srcPresent = false
      let srcDoc = parseJson(readStated(snapPath, txHash, srcPath, "sourcesSha256", t{"sourcesSha256"}, t{"containerSha256"}.getStr.len > 0, srcPresent))
      let bundleList = srcDoc{"bundles"}
      if bundleList == nil or bundleList.kind != JArray or bundleList.len == 0:
        raise newException(ValueError,
          RuleBundleRequired &
          why & " and its source bundle file " & srcPath & " carries no bundle; " &
          "refusing to publish positions with no text to put behind them, which " &
          "would put the debugger's source pane on a file it cannot fetch")
      for b in bundleList:
        let codeHash = b{"codeHash"}.getStr
        if codeHash.len == 0:
          raise newException(ValueError,
            RuleBundleKeyed &
            "a source bundle for " & txHash & " in " & srcPath & " names no " &
            "codeHash; a bundle is keyed by contract class id and one " &
            "without a key cannot be reached from a manifest")
        # THE KEYS ARE THE DRIVER'S, BYTE FOR BYTE. They are the absolute
        # upstream CI build paths the .ct container interned, and the whole
        # value of the bundle is that they match what the container asks for.
        # Prettifying them would be a cosmetic change that breaks the only
        # thing the file is for.
        var files: seq[tuple[path, content: string]]
        let fs = b{"files"}
        if fs != nil and fs.kind == JObject:
          for p, c in fs: files.add (path: p, content: c.getStr)
        if files.len == 0:
          raise newException(ValueError,
            RuleBundleNonEmpty &
            "the source bundle for code hash " & codeHash & " of " & txHash &
            " in " & srcPath & " carries no files; refusing to publish an " &
            "empty bundle a manifest would then recommend")
        # WHAT THE CHAIN PROVED AND WHAT IT DID NOT, published beside the
        # text. `artifactHash` is the chain's commitment to the artifact and
        # does NOT cover `debug_symbols` or `file_map`, so `corroboration`
        # names how many independent distributors served the same symbols and
        # map — `corroborated` for two, `single-distributor` for one. A reader
        # who wants to know how much of the source below is attested by the
        # chain and how much by a package registry has it here.
        # ONE SUBSCRIPT, for `capturedLabel`'s reason: `b{"…"} != nil and b["…"].kind`
        # is a safe bracket that reads as a required member to every reader that does
        # not re-derive the guard three tokens to its left, and this member is
        # genuinely optional.
        let distributors = b{"agreeingDistributors"}
        var agreeing = newJArray()
        if distributors != nil and distributors.kind == JArray:
          agreeing = distributors
        let attestation = %*{
          "artifactHash": orNull(b{"artifactHash"}),
          "debugDigest": orNull(b{"debugDigest"}),
          "shape": orNull(b{"shape"}),
          "corroboration": orNull(b{"corroboration"}),
          "agreeingDistributors": agreeing}
        # THE CLASS DECISION (`shownClass`, made once above from the class's
        # records). A class that may not be shown publishes no bundle: it keeps its
        # bytecode-level view, and its `/src` pointer is a withdrawal that names no
        # bundle (written before the display decision below). Checked after the
        # refusals above, so a malformed bundle is still refused by name, and
        # before its language is collected, so the manifest names only the
        # languages of the bundles it points at.
        if not shownClass(codeHash):
          work.add BundleWorkItem(kind: bwWithheld, codeHash: codeHash,
            why: "the class's records do not let this transaction show it")
          continue
        # THE DEBUG DIGEST IS RECOMPUTED, WHERE THE RULE JUDGES THE CLASS. The
        # bundle is shown only when the shared rule over the debug information it
        # carries gives the digest it records, the capture's artifact entries record and,
        # where the sidecar supplied the class's binding, the sidecar's entries record.
        # Otherwise it is withheld like a bundle whose files no record admits, and its
        # class is withdrawn below.
        #
        # THE BUNDLE'S OWN DIGEST IS ALWAYS ONE OF THE RECORDS. An absent or `null`
        # `debugDigest` on the bundle compares as "" and so never matches: the class is
        # withheld, and the reason says the bundle records none. A digest that only the
        # capture's artifact entries or only the sidecar state does not stand in for it,
        # so neither can show a class on its own, even where it matches the recomputation.
        if txInScope:
          var recorded = @[(where: "the bundle", digest: b{"debugDigest"}.getStr)]
          if artifactsOf != nil:
            for a in artifactsOf:
              if a.kind == JObject and a{"contractClassId"}.getStr == codeHash and
                 a{"debugDigest"} != nil and a{"debugDigest"}.kind != JNull:
                recorded.add (where: (if capturedArtifacts != nil: "the capture's artifact entry"
                                      else: "the sidecar's artifact entry"),
                              digest: a{"debugDigest"}.getStr)
          if codeHash in postHocBinding and txHash in postHoc:
            for se in postHoc[txHash]:
              if se != nil and se.kind == JObject and
                 se{"contractClassId"}.getStr == codeHash:
                recorded.add (where: "the sidecar's artifact entry",
                              digest: se{"debugDigest"}.getStr)
          let why = bundleDigestWhyNot(cfg, b, recorded)
          if why.len > 0:
            work.add BundleWorkItem(kind: bwWithheldDigest,
                                             codeHash: codeHash, why: why)
            continue
        # PER FILE, WHERE THE CAPTURE CARRIES REBUILD RECORDS: a text file is published
        # only when a record states its digest; a bundle left with none is withheld. The
        # disassembly of a module's own bytes is not source text and no record speaks of
        # it, so a listing (`isModuleListing`) needs none, where the source-display rule
        # does not judge the transaction.
        if recordsApply:
          let shape = b{"shape"}.getStr
          var admitted: seq[tuple[path, content: string]]
          for f in files:
            if (not txInScope and
                isModuleListing(shape, b{"language"}.getStr, f.path, f.content)) or
               recordAdmitsText(rebuildChecks, f.path, f.content): admitted.add f
          files = admitted
          if files.len == 0:
            work.add BundleWorkItem(kind: bwWithheld, codeHash: codeHash,
              why: "no rebuild record admits any of its files")
            continue
        # THE BINDING AND PIN THIS BUNDLE WAS ADMITTED ON, published with it so the
        # validator judges the published object on its own terms (§4.4 "The
        # validator enforces the generic rule"). `null` where the capture states
        # none, which is every bundle outside the rule's scope.
        if txInScope and codeHash in postHocBinding:
          # SUPPLIED BY THE SIDECAR, and the bundle says so.
          let filled = postHocBinding[codeHash]
          attestation["binding"] = %filled.binding
          attestation["pin"] = %*{"name": filled.pin.name,
                                  "version": filled.pin.version,
                                  "integrity": filled.pin.integrity}
          attestation["measuredPostHoc"] = %true
        elif txInScope and codeHash in inheritedBinding:
          # INHERITED FROM THE CAPTURE'S OWN DECISION for the class (pass 2), and
          # stated as the deciding bundle states it.
          let inh = inheritedBinding[codeHash]
          attestation["binding"] = %inh.binding
          attestation["pin"] = %*{"name": inh.pin.name, "version": inh.pin.version,
                                  "integrity": inh.pin.integrity}
        elif txInScope:
          attestation["binding"] = orNull(b{"binding"})
          attestation["pin"] = orNull(b{"pin"})
        # ADMITTED: offered for the choice (`chooseSourceBundle`), not written.
        work.add BundleWorkItem(kind: bwAdmitted, codeHash: codeHash,
          provider: b{"origin"}.getStr, language: b{"language"}.getStr,
          files: files, attestation: attestation)
    var kept: seq[BundleWorkItem]
    for o in work:
      var k = BundleWorkItem(kind: o.kind, codeHash: o.codeHash, why: o.why)
      if o.kind != bwAdmitted:
        withheldOf.mgetOrPut(o.codeHash, @[]).add (txHash: txHash, why: o.why)
      else:
        let bundle = sourceBundleObject(chain, o.codeHash, o.provider, o.language,
                                        o.files, o.attestation)
        let id = contentHashSha1(bundle.pretty & "\n")
        k.bundleId = id
        # ONE OBJECT AND ONE COPY OF THE FILES PER DISTINCT BUNDLE, however many
        # transactions offer it: a framework class can be offered by thousands.
        if id notin bundleOf: bundleOf[id] = bundle
        offersOf.mgetOrPut(o.codeHash, @[]).add BundleOffer(txHash: txHash,
                                                            bundleId: id, bundle: bundleOf[id])
      kept.add k
    offersOfTx[txHash] = kept
  var chosenBundle = initTable[string, tuple[bundleId, language: string,
                                             files: seq[tuple[path, content: string]]]]()
  var bundleConflicts: seq[BundleConflict]
  var offeredClasses: seq[string]
  for cls in offersOf.keys: offeredClasses.add cls
  offeredClasses.sort()
  # WHICH TRANSACTIONS PUBLISH, FOR A CLASS, A BUNDLE THAT DOES NOT CARRY ALL OF THEIR
  # OWN FILES WITH THEIR OWN TEXT, by "txHash class": their positions were written
  # against files the published bundle may lack, so the render loop judges them.
  var substituted = initTable[string, bool]()
  var chosenObject = initTable[string, JsonNode]()
  for cls in offeredClasses:
    # PARTIAL VIEWS OF THE CLASS ARE JOINED FIRST (`joinSourceBundles`), then one
    # bundle is chosen out of what is left, by the rule that does not look at order.
    let offers = joinSourceBundles(offersOf[cls])
    let choice = chooseSourceBundle(cls, offers, cfg.servedBundleId(chain, cls))
    bundleConflicts.add choice.conflicts
    if cls in withheldOf:
      bundleConflicts.add withheldConflict(choice, cls, offers, withheldOf[cls])
    let o = offers[choice.chosen]
    let chosenSrcs = o.bundle["sources"]
    var files: seq[tuple[path, content: string]]
    for path in chosenSrcs.keys: files.add (path: path, content: chosenSrcs[path]{"content"}.getStr)
    chosenBundle[cls] = (bundleId: o.bundleId, language: o.bundle{"language"}.getStr,
                         files: files)
    chosenObject[cls] = o.bundle
    # Whether a bundle's files are all in the chosen one, with their text, is decided
    # once per distinct bundle id: offers with one id carry the same bytes.
    var covered = initTable[string, bool]()
    for raw in offersOf[cls]:
      if raw.bundleId == o.bundleId: continue
      if raw.bundleId notin covered:
        var all = true
        let rawSrcs = raw.bundle["sources"]
        for path in rawSrcs.keys:
          if chosenSrcs{path} != rawSrcs[path]:
            all = false
            break
        covered[raw.bundleId] = all
      if not covered[raw.bundleId]:
        substituted[raw.txHash & " " & cls] = true
  if bundleConflicts.len > 0 and cfg.bundleConflicts == bcpRefuse:
    # THE MESSAGE IS BOUNDED (`conflictRefusal`), AND THE WHOLE LIST TRAVELS WITH THE
    # EXCEPTION, which the ingest CLI and the site build print in full.
    let msg = conflictRefusal(chain, bundleConflicts)
    raise newBundleConflictError(bundleConflicts, msg)
  # THE BLOCKS ARE WRITTEN ONLY NOW, after both passes above, so a capture they
  # refuse (its records disagree, or its transactions decide a class differently)
  # publishes nothing at all.
  for b in blockRows:
    let bd = BlockDetail(chain: chain, hash: b.hash, height: b.height,
                         parentHash: b.parent, transactions: b.txs,
                         systemTransactions: b.sys)
    cfg.writeJson(blockPath(chain, b.hash, identifierEncoding), bd.toJson)

  # ── A SHOWN CLASS ITS CAPTURE OFFERS NO BUNDLE FOR GETS THIS GENERATION'S OWN
  # POINTER, BEFORE ANY TRACE IS ADDRESSED (Static-Site-Architecture.md §2.1a) ──
  #
  # Every class the generation judges gets a pointer it wrote itself. A class the
  # capture shows from its records but offers no source bundle for would otherwise
  # be served whatever pointer an earlier generation left, so it is decided here,
  # once, from the served pointer and the three conditions `ownPointerFromServed`
  # states: an admitted pointer naming the same served bundle, or a withdrawal. It
  # is decided before the render loop, because every trace that ran the class is
  # addressed under the pointer this writes.
  var offeredBundle = initTable[string, bool]()
  for _, rec in txRecords:
    if rec.inScope and rec.classDoubt.len == 0:
      for cls in rec.bundleBindings.keys: offeredBundle[cls] = true
  var unbundledShown: seq[string]
  var unbundledWithdrawn: seq[tuple[codeHash, why: string]]
  for cls in ownDecision.keys:
    if cls notin offeredBundle: unbundledShown.add cls
  unbundledShown.sort()
  for cls in unbundledShown:
    let r = cfg.ownPointerFromServed(chain, cls, ownDecision[cls])
    if r.reuse:
      cfg.writeJson(sourcePointerPath(chain, cls),
        %*{"chain": chain, "codeHash": cls, "sourceBundleId": r.sourceBundleId,
           "bundle": r.bundle})
      admittedThisRun[cls] = true
    else:
      unbundledWithdrawn.add (cls, r.why)
      withdrawClass(cls)

  # THE CHOSEN BUNDLES ARE WRITTEN NOW, once each, before any trace is addressed
  # (the choice above, made before the blocks were written).
  for cls in offeredClasses:
    let c = chosenBundle[cls]
    let written = cfg.writeSourceBundleObject(chain, cls, chosenObject[cls])
    if written != c.bundleId:
      raise newException(ValueError, "the chosen source bundle of " & cls & " (" &
        c.bundleId & ") was published as " & written & "; refusing to address traces " &
        "under a bundle id the tree does not carry")
    admittedThisRun[cls] = true

  for t in snap["transactions"]:
    let txHash = t["txHash"].getStr
    let height = t["blockNumber"].getInt
    # A transaction outside the published block record has no block to belong to.
    # Under `isFull` the window is the whole record and this excludes nothing.
    if height < window.lo or height > window.hi: continue
    let idx = t["txIndexInBlock"].getInt
    let outcome = t["outcome"].getStr
    # BOTH OUTCOMES THAT PRODUCED A CONTAINER. `divergent` is a complete,
    # steppable recording whose effects did not reproduce the block's — §7.0's
    # second row, and a state this tree can now publish from real data rather
    # than from a fixture. It is emphatically not a failure to record: what
    # failed is the claim that the recording is evidence of what the chain did,
    # and those two are different sentences that the page keeps apart.
    let replayed = outcome == "replayed" or outcome == "divergent"
    let reproduced = outcome == "replayed"
    # The replay is done and its container has not arrived (Data-Contract.md §5.2). The row
    # publishes as absent, with the replay's figures: the transaction object is immutable, so it
    # must already read as it will when the trace is there.
    let traceOnItsWay = outcome == "trace-pending"
    let blockHash = byHeight.getOrDefault(height, "")
    inc txCount

    # -- immutable facts ----------------------------------------------------
    # `revertCode` is the chain's own: 0 succeeded, anything else reverted. The
    # cost is the chain's too. Nothing here is derived from the replay, because
    # these facts are true whether or not anyone ever re-executed the thing.
    let reverted = t["revertCode"].getInt != 0

    # ── WHO ACTED, AND WHAT THEY CALLED ────────────────────────────────────
    #
    # `var roles: seq[Role]` SAT HERE AND NOTHING EVER APPENDED TO IT. It was
    # declared, passed into `TransactionFacts`, and empty on every transaction
    # of every chain this reader has ever published — and beside it
    # `payloadRaw`, `payloadSelector` and `payloadTarget` were three empty
    # string literals. The consequence was visible and was not an error: the
    # shared transactions table's `From`, `To / target` and `Method` columns
    # rendered `tables.nim`'s muted em dash on every row. Measured on the
    # exported Ethereum block before this change: 624 of them, 208 rows × 3
    # columns, on a page whose own purpose is to say who called what.
    #
    # THE DASH WAS NOT A BLANK, IT WAS A CLAIM. `addressCell`'s comment states
    # it: "§2.3: some chains have no sender at all. An em dash is the honest
    # rendering of a role this chain family does not have — it is not a missing
    # value." On Ethereum every transaction is signed by an account the chain
    # names, so the dash was a missing value wearing the sentence that promises
    # it is not one.
    #
    # BOTH ARE READ WITH A SAFE SUBSCRIPT AND ARE OPTIONAL TO §5. A conforming
    # producer may publish neither: the Aztec producers publish no roles today
    # and their rows keep the dash, which on a chain whose fee payer is a
    # contract the capture does not name is the honest answer rather than a gap.
    # So absence may not become a refusal here, and an entry that states no
    # address is DROPPED rather than published — a role with an empty address
    # renders as a link to nowhere, where no role at all renders the dash.
    var roles: seq[Role]
    let rolesNode = t{"roles"}
    if rolesNode != nil and rolesNode.kind == JArray:
      for r in rolesNode:
        if r.kind != JObject: continue
        let address = r{"address"}.getStr
        let role = r{"role"}.getStr
        if address.len == 0 or role.len == 0: continue
        roles.add Role(role: role, address: address)

    # `payload` CARRIES THE THREE MEMBERS `model.nim` ALREADY HAD, and the
    # reader supplies no default for any of them: an absent payload publishes
    # three empty strings, which is what `viewutil`'s `hasHexValue` renders as
    # the honest em dash in the `Selector` and `Raw` metadata rows. A selector
    # this reader invented — a zero, a truncation, a padding of a short
    # calldata — would be a method call that never happened.
    let payloadNode = t{"payload"}
    let payloadRaw = payloadNode{"raw"}.getStr
    let payloadSelector = payloadNode{"selector"}.getStr
    let payloadTarget = payloadNode{"target"}.getStr

    # ── COST IS A VECTOR AND IT IS CARRIED VERBATIM ────────────────────────
    #
    # This used to be ONE entry constructed here, with a name, a unit and a token
    # written out — one chain's single fee dimension asserted over every chain.
    # Static-Site-Architecture.md §2.3 makes cost a vector deliberately, because a
    # scalar produces silently wrong output on a real chain, and a chain with two
    # fee dimensions could not express itself through a fixed one-entry
    # constructor. The failure was not an error: it was a page that looked right
    # and stated the wrong cost.
    #
    # So every field of every entry is the producer's. The reader supplies no
    # name, no unit and no token — not even a default, because a default unit is
    # a unit and it would be read as a measurement. An entry that states no name
    # or no figure is REFUSED rather than completed here: a cost dimension
    # nothing can name is a number on a page with nothing to read it as.
    var costs: seq[Cost]
    # A SAFE READ WITH THE REFUSAL IN FRONT (CPC-7). This was `t["cost"]`, so an
    # absent vector was refused by the GENERATED row-member pass
    # (S5-ROW-MEMBERS-REQUIRED) and never by the rule that is about it. §5.2a
    # asks for the member and ITS rule to be named, so the census now records
    # `cost` as required-and-safely-read, enforced by S5-COST-VECTOR, and the
    # refusal is here.
    let costNode = t{"cost"}
    if costNode == nil:
      raise newException(ValueError,
        RuleCostVector &
        "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
        " states no `cost`. " & ruleStatement("S5-COST-VECTOR") & factClause)
    if costNode.kind != JArray:
      raise newException(ValueError,
        RuleCostVector &
        "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
        " carries a `cost` that is not an array. " &
        ruleStatement("S5-COST-VECTOR"))
    # ── AND AN EMPTY VECTOR IS NOT A CLEAN ONE ──────────────────────────────
    #
    # The loop below is the whole of this rule's force and it RANGES OVER
    # ENTRIES, so a vector with no entries satisfied it vacuously — in the one
    # seam §5.3 argues at length that the reader must supply nothing for. A row
    # with `cost: []` publishes a transaction page stating no cost at all, which
    # is indistinguishable from a producer that forgot to write one, and the
    # reader may not tell them apart because it has no default to fall back on.
    # That is the same argument §5.2 makes about an empty `reason`.
    if costNode.len == 0:
      raise newException(ValueError,
        RuleCostVector &
        "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
        " carries an EMPTY `cost` vector. " & ruleStatement("S5-COST-VECTOR") &
        " A transaction that was genuinely free in every dimension states that " &
        "dimension with a figure of zero; the reader supplies no entry, so an " &
        "empty vector and a forgotten one publish the same page.")
    for c in costNode:
      if c.kind != JObject or c{"name"} == nil or c{"used"} == nil or
         c{"name"}.getStr.len == 0:
        raise newException(ValueError,
          RuleCostVector &
          "a cost entry of transaction " & shortHash(txHash) & " in block " &
          $height & " of " & snapPath & " states " &
          (if c.kind != JObject: "something that is not an object"
           elif c{"name"} == nil or c{"name"}.getStr.len == 0: "no `name`"
           else: "no `used`") & ". " & ruleStatement("S5-COST-VECTOR"))
      costs.add Cost(name: c{"name"}.getStr, used: c{"used"}.getStr,
                     limit: c{"limit"}.getStr, price: c{"price"}.getStr,
                     unit: c{"unit"}.getStr, token: c{"token"}.getStr,
                     refundable: c{"refundable"}.getBool)
    # -- the code edges, from the artifact resolution ------------------------
    # ONE EDGE PER CONTRACT THE TRANSACTION EXECUTED, RESOLVED OR NOT.
    #
    # A code edge is a fact about the transaction — this address ran this
    # contract class, bound at this block — and it is true whether or not anyone
    # managed to fetch source for that class. Filtering to the resolved ones
    # would make `/tx` pages quietly narrower for exactly the contracts nobody
    # has published an artifact for, and it would break the consumer's own
    # lookup: `blocktracer_client/sources.nim`'s `codeHashes` walks these edges
    # to decide which bundles to ask for, so an unresolved contract has to be
    # ASKED about and answered "no bundle published for this code hash" rather
    # than never appearing.
    #
    # This is also why the edges do not depend on `sourceLevel`: they are
    # published for a rung-3 transaction too, and they were simply missing
    # before — the seq was declared and left empty.
    # THE CAPTURE'S OWN RECORD FIRST, the sidecar only where there is none. `artifactsOf` is
    # the one place that choice is made, so the code edges and the published summary below
    # cannot come to disagree about which array they were built from. The class records
    # themselves were gathered and decided for every transaction before this loop (passes
    # 1 and 2 above).
    let artifactsNode = t{"artifacts"}
    let capturedArtifacts =
      if artifactsNode != nil and artifactsNode.kind == JArray: artifactsNode
      else: nil
    let rec = txRecords[txHash]
    let txInScope = rec.inScope
    let sidecarUsable = rec.sidecarUsable
    let postHocAnswer =
      if capturedArtifacts == nil and txHash in postHoc: postHoc[txHash]
      else: nil
    var postHocArtifacts: JsonNode = nil
    if sidecarUsable: postHocArtifacts = postHocAnswer
    let artifactsOf =
      if capturedArtifacts != nil: capturedArtifacts else: postHocArtifacts
    var srcRel = t{"sourceBundles"}.getStr
    if srcRel.len == 0: srcRel = DefaultSourcesDir / (txHash & ".json")
    let srcPath = cfg.snapshotDir / srcRel
    let artifactBindings = rec.artifactBindings
    let bundleBindings = rec.bundleBindings
    let postHocBinding = rec.postHocBinding
    let inheritedBinding = rec.inheritedBinding
    # THE DECISION ITSELF, as one closure over the records above. Outside the
    # rule's scope every class is shown, as it was before the rule existed.
    #
    # PER TRANSACTION AND PER CLASS. A transaction whose executed classes are not
    # pinned (`rec.classDoubt`, Source-Resolution §4.4) shows NO class at source level,
    # whatever each class's own decision is: no bundle, no position, no frame name,
    # path or line, and no admitted pair in its display decision. The class keeps its
    # own decision, and its `/src` pointer, for every other transaction.
    let txWithheld = rec.classDoubt
    let shownClass = proc (cls: string): bool = classShownIn(rec, cls)
    # THE CLASS EACH EXECUTED ADDRESS RAN, for the call frames, which name an
    # address and not a class.
    var classOfAddress = initTable[string, string]()
    var severalClasses = initTable[string, bool]()
    if artifactsOf != nil:
      for a in artifactsOf:
        let addr0 = a{"address"}.getStr.toLowerAscii
        let cls = a{"contractClassId"}.getStr
        if addr0.len > 0 and cls.len > 0:
          if classOfAddress.getOrDefault(addr0, cls) != cls: severalClasses[addr0] = true
          classOfAddress[addr0] = cls
    # AN ADDRESS CAN HOLD SEVERAL CLASSES: a Move account holds many modules, each its
    # own code. A frame's address then does not say which class ran, so it places no
    # step, and the step is judged as one no frame places. In the source-display rule's
    # scope a contract address has one class, and this changes nothing there.
    var stepClassOfAddress = classOfAddress
    if not txInScope:
      for a in severalClasses.keys: stepClassOfAddress.del a
    # WHETHER ANY CLASS THE TRANSACTION EXECUTED IS SHOWN AT THE BYTECODE LEVEL, which
    # keeps the manifest from claiming `sourceLevel` and keeps an unattributed step
    # from keeping a position.
    var anyClassWithheld = false
    for _, cls in classOfAddress:
      if not shownClass(cls): anyClassWithheld = true

    var codeEdges: seq[CodeEdge]
    if artifactsOf != nil:
      for a in artifactsOf:
        let addr0 = a{"address"}.getStr
        let cls = a{"contractClassId"}.getStr
        if addr0.len == 0 and cls.len == 0: continue
        codeEdges.add CodeEdge(address: addr0, codeHash: cls, boundAt: blockHash)
    # ── EVERY CLASS THIS TRANSACTION WITHHOLDS IS WITHDRAWN HERE, TRACE OR NOT ──
    #
    # The class decision above is made for every transaction the rule judges,
    # including one with no trace (not replayed, replay failed, or no container), and
    # a class may appear only in such transactions. Its contract page and class view
    # read the class's `/src` pointer all the same, so a class this transaction
    # shows at the bytecode level is withdrawn here, before any trace's display
    # decision below reads the pointers: the classes its artifact entries name and
    # the classes of the source bundles its capture offers. A class this run has
    # admitted keeps its admitting pointer (`withdrawClass`). A class whose bundle is
    # withheld for its files is known only where the bundle is read, and is
    # withdrawn there.
    # A doubted transaction decides nothing about its classes, so it withdraws none.
    if txInScope and txWithheld.len == 0:
      for e in codeEdges:
        if not shownClass(e.codeHash): withdrawClass(e.codeHash)
      for cls in bundleBindings.keys:
        if not shownClass(cls): withdrawClass(cls)
    # A PER-CONTRACT SUMMARY OF THE RESOLUTION, for republication under
    # `native.replay`. Five fields out of the capture's much larger entries: the
    # rejected candidates and the file lists belong in the capture and in the
    # container's `ct.source-provenance`, not on every transaction page. What is
    # kept is what a reader needs to judge the claim — who it is, which class it
    # ran, whether an artifact was proved for it, where that artifact came from,
    # and how many independent parties agreed on its source text.
    #
    # AND THE ABSENT RECORD IS NULL, NOT THE EMPTY LIST. `ct.source-provenance`
    # is written into every recording the current runtime produces, resolved or
    # not, precisely so that its ABSENCE is never ambiguous — a snapshot with no
    # `artifacts` key is one taken before the runtime could resolve artifacts at
    # all, which is a different fact from a snapshot that looked and found the
    # transaction executed no contract code. This block used to publish `[]` for
    # both and so destroyed, one layer down, exactly the distinction the
    # recording had gone to the trouble of carrying: a consumer could no longer
    # tell "nobody looked" from "looked, nothing to look at", and a badge derived
    # from it would have had to guess. `null` for the first, `[]` for the second.
    #
    # AND A POST-HOC ANSWER SAYS SO, PER ENTRY. `measuredPostHoc` is written on every entry
    # rather than once per transaction because the entries are what a consumer folds and
    # what a reviewer quotes; a flag one level up is a flag that gets separated from the
    # claim it qualifies. It is `false` on a capture's own record, not absent, so the two
    # are distinguishable without knowing which snapshots have sidecars.
    var artifactSummary = newJNull()
    if artifactsOf != nil:
      let isPostHoc = postHocArtifacts != nil
      let classSources =
        if isPostHoc: postHocClassSource.getOrDefault(txHash) else: @[]
      artifactSummary = newJArray()
      var entryIndex = -1
      for a in artifactsOf:
        inc entryIndex
        let entry = %*{
          "address": orNull(a{"address"}),
          "contractClassId": orNull(a{"contractClassId"}),
          "resolved": a{"resolved"}.getBool,
          "origin": orNull(a{"origin"}),
          "corroboration": orNull(a{"corroboration"}),
          # NO DISPLAY DECISION HERE. Whether this class's source may be shown is
          # interpretation, and lives in the class's `/src` pointer and the bundle it
          # names (Static-Site-Architecture.md §2.1a): a transaction object is
          # immutable, so it must read the same whatever is later decided about the
          # class, and it stays byte-identical to what it was before the rule existed.
          "measuredPostHoc": %isPostHoc}
        # A CLASS THE NODE NO LONGER SERVED, recomputed from a pinned artifact: the
        # recomputation's own record (release, artifact, tarball hashes, the read-only
        # install), verbatim. How the class was obtained is a fact of the resolution, not a
        # display decision. The member is written only where there is one, so every other
        # transaction object stays byte-identical to what it was.
        let classSource = objectAt(classSources, entryIndex)
        if classSource.kind == JObject: entry["classSource"] = classSource
        artifactSummary.add entry

    # THE MEASUREMENT, AND IT DEFAULTS TO FALSE.
    #
    # `getBool` on an absent key answers `false`, and that is the direction the
    # default has to fall: an older snapshot — every capture committed before the
    # runtime learned to resolve artifacts off-chain — carries no
    # `recording.sourceLevel` at all, and must not become source-level by the
    # accident of a missing key. The refusal below only fires on a snapshot that
    # said `true` out loud.
    let measuredSourceLevel =
      replayed and t{"recording"}{"sourceLevel"}.getBool

    # ── THE EXECUTION PARTITION IS THE PRODUCER'S LIST, AT EVERY SITE ───────
    #
    # One fixed selector used to be written at four sites in this module: the
    # facts' execution list, the trace-artifact input id it is derived from, the
    # overlay row of a traced transaction and the overlay row of an untraced one.
    # A chain whose transactions hold two independently debuggable executions —
    # one observable, one not — collapsed into a single unnamed one, silently,
    # because nothing downstream could tell a partition of one from a partition
    # the reader had flattened.
    #
    # WHICH EXECUTION THE ROW'S CONTAINER BELONGS TO IS DECIDED BY DATA, NOT BY
    # POSITION. A row carries one container, and an execution entry that states
    # its OWN `reason` is one this capture did not trace — so the entry WITHOUT a
    # reason is the one the container is for. That makes the answer a fact the
    # producer wrote rather than a convention about array order, and it is why two
    # reasonless entries are refused: they would publish one recording as evidence
    # of two executions.
    var executions: seq[Execution]
    var execSelectors: seq[string]
    var execReasons: seq[string]
    # A SAFE READ WITH THE REFUSAL IN FRONT, for `cost`'s reason above: the
    # absence is refused by S5-EXECUTIONS-NAMED, naming the member, rather than by
    # the generated row-member pass.
    let execNode = t{"executions"}
    if execNode == nil:
      raise newException(ValueError,
        RuleExecutionsNamed &
        "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
        " states no `executions`. " & ruleStatement("S5-EXECUTIONS-NAMED") & factClause)
    if execNode.kind != JArray or execNode.len == 0:
      raise newException(ValueError,
        RuleExecutionsNamed &
        "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
        " carries " & (if execNode.kind != JArray: "an `executions` that is not an array"
                       else: "an empty `executions`") & ". " &
        ruleStatement("S5-EXECUTIONS-NAMED"))
    for e in execNode:
      let sel = (if e.kind == JObject: e{"selector"}.getStr else: "")
      if sel.len == 0:
        raise newException(ValueError,
          RuleExecutionsNamed &
          "an execution of transaction " & shortHash(txHash) & " in block " &
          $height & " of " & snapPath & " states no `selector`. " &
          ruleStatement("S5-EXECUTIONS-NAMED"))
      execSelectors.add sel
      execReasons.add e{"reason"}.getStr
      executions.add Execution(selector: sel,
                               executionInputId: demoExecutionInputId(chain, txHash, sel))
    var tracedAt = -1
    for k in 0 ..< execSelectors.len:
      if execReasons[k].len != 0: continue
      if tracedAt >= 0:
        raise newException(ValueError,
          RuleExecutionsOneTraced &
          "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
          " leaves both '" & execSelectors[tracedAt] & "' and '" &
          execSelectors[k] & "' without a `reason` of their own. " &
          ruleStatement("S5-EXECUTIONS-ONE-TRACED"))
      tracedAt = k
    if replayed and tracedAt < 0:
      raise newException(ValueError,
        RuleExecutionsOneTraced &
        "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
        " carries a container and every one of its " & $execSelectors.len &
        " execution(s) states its own `reason`, so nothing names the execution " &
        "the container is a recording of. " &
        ruleStatement("S5-EXECUTIONS-ONE-TRACED"))
    let execInputId =
      if tracedAt >= 0: executions[tracedAt].executionInputId else: ""

    var native = %*{
      "l2BlockNumber": height,
      "txIndexInBlock": idx,
      "revertCode": t["revertCode"],
      "bodyRetainedAtCapture": orNull(t{"bodyRetained"}),
      "effectVisibleAtCapture": orNull(t{"effectVisible"})}
    if replayed or traceOnItsWay:
      # The replay's own measurements, republished verbatim under `native`. They
      # are chain-native truth about this execution and the contract keeps such
      # payloads whole rather than flattening them.
      native["replay"] = %*{
        "instructionsExecuted": orNull(t{"instructionsExecuted"}),
        "hydrationRounds": orNull(t{"hydrationRounds"}),
        "preStateReadAt": orNull(t{"preStateReadAt"}),
        "effectsMatched": orNull(t["effects"]{"matched"}),
        "effectsMismatched": orNull(t["effects"]{"mismatched"}),
        "effectsReproduced": orNull(t["effects"]{"reproduced"}),
        # WHICH EFFECTS DIFFERED, not merely how many — republished verbatim as
        # the capture wrote them, `{field, published, replayed, matches}` apiece.
        #
        # The COUNT was already here and the RECORDS were being dropped in
        # transit, on the one transaction in the corpus that has any: the
        # divergence banner told a reader the replay "disagreed with the chain's
        # own result" while the capture beside it named `transactionFee` and
        # `publicDataWrites[2].value` and gave both readings of each. A banner
        # that cannot say what differed asks a reader to take the disagreement on
        # trust, which is the opposite of what a differential oracle is for.
        #
        # ABSENT IS VALID and is not the same as empty. A capture written before
        # this key still publishes `effectsMismatched`, so "two differed and this
        # tree does not record which" stays distinguishable from "none differed"
        # (`reader.replayScope`, `ssr.debugSessionFor`). `orNull` is what makes
        # the absence a value rather than a nil dereference inside `pretty`.
        "effectMismatches": orNull(t["effects"]{"mismatches"}),
        # THE ROOTS DELIBERATELY DO NOT AGREE, and the divergence travels into
        # the tree rather than being dropped in transit. Replay hydrates only the
        # leaves the execution touched, so the trees it rebuilds are sparse and
        # their roots cannot equal the block's. A published recording whose roots
        # silently matched would be the surprising one.
        "rootsAnyAgree": orNull(t{"rootsAnyAgree"}),
        "roots": orNull(t{"roots"}),
        "declaredRung": orNull(t["recording"]{"declaredRung"}),
        "stepsPositioned": orNull(t["recording"]{"stepsPositioned"}),
        "stepsUnpositioned": orNull(t["recording"]{"stepsUnpositioned"}),
        # HOW MANY VARIABLE NAMES THE RECORDING INTERNS — the figure that stops
        # the Values pane asserting the answer.
        #
        # The pane served "This recording carries no variable names" on a
        # container that interns two, and could not have known better: it had no
        # measurement to read, so the sentence was a constant in a branch. The
        # producer measures it (`ct-print --summary` on the container: `varnames:
        # 2`) and it travels here, so the pane states a number rather than a
        # belief.
        #
        # ABSENT IS VALID AND IS NOT ZERO. Every capture written before the
        # producer published this member has no figure at all, and "this tree
        # does not record how many" must stay distinguishable from "it interns
        # none" — the same argument `effectMismatches` makes four members up.
        # `orNull` is what makes the absence a value instead of a nil deref.
        "varnames": orNull(t["recording"]{"varnames"}),
        # THE SOURCE-LEVEL MEASUREMENT AND WHAT IT RESTS ON, IN THE TREE.
        #
        # `sourceLevel` is the runtime's own AND over every contract the
        # transaction executed, and `contractRungs` is the per-contract detail
        # it was computed from — so a reader can see WHICH contract held a
        # transaction at rung 3, rather than only that one did.
        #
        # `artifacts` carries `corroboration`, and that is the field this block
        # exists for. `artifactHash` commits to the artifact but NOT to its
        # `debug_symbols` or its `file_map`, so the source TEXT is attested by
        # whoever served it. `corroborated` means two independent distributors
        # served the same debug symbols and file map; `single-distributor` means
        # one did, and the source a visitor is reading rests on that one party's
        # unverified word. That difference has to be legible in the published
        # tree and not only inside the container, because the tree is what a
        # page, a check or a reader can look at.
        "sourceLevel": %t{"recording"}{"sourceLevel"}.getBool,
        "contractRungs": orNull(t["recording"]{"contractRungs"}),
        "artifacts": artifactSummary,
        # WHEN THE RESOLUTION WAS MEASURED, AND BY WHAT. Present only where the answer came
        # from the sidecar, so its absence means the capture recorded its own — the same
        # absence-is-informative discipline `artifacts: null` follows one field up.
        #
        # This is what keeps `sourceLevel: false` beside `artifacts[].resolved: true` from
        # reading as a contradiction. It is not one: the artifact is provable TODAY, and the
        # recording was written by a runtime that never asked. Both facts are true, they are
        # about different moments, and the tree now carries the moment.
        "artifactsMeasuredAt":
          (if postHocArtifacts != nil and postHocMeasuredAt.len > 0:
             %postHocMeasuredAt else: newJNull()),
        "artifactsMeasuredByRuntime":
          (if postHocArtifacts != nil and postHocResolver.len > 0:
             %postHocResolver else: newJNull())}

    let facts = TransactionFacts(
      chain: chain,
      id: (if orderingKind == tokGlobalVersion:
             TxId(kind: tikVersion, vVersion: rowVersion[txHash], vHash: txHash)
           else: TxId(kind: tikHash, hash: txHash)),
      order: (if orderingKind == tokCheckpoint:
                TxOrder(kind: tokCheckpoint, cpSeq: $height)
              elif orderingKind == tokGlobalVersion:
                TxOrder(kind: tokGlobalVersion, gvVersion: rowVersion[txHash])
              else:
                TxOrder(kind: tokBlockIndex, obBlock: blockHash, obHeight: height,
                        obIndex: idx)),
      outcome: Outcome(overall: (if reverted: ooReverted else: ooSucceeded),
                       reason: "", parts: @[]),
      roles: roles, cost: costs,
      payloadRaw: payloadRaw, payloadSelector: payloadSelector,
      payloadTarget: payloadTarget,
      logs: @[], codeEdges: codeEdges, executions: executions,
      native: native)
    # WHICH QUANTITY SEQUENCES THIS CHAIN'S TRANSACTIONS, TAKEN FROM THE ROW
    # THIS READER JUST PUBLISHED. Static-Site-Architecture.md §2.3 makes
    # ordering a discriminated union because height is not universal, and a
    # consumer that inferred the kind from whichever row it happened to read
    # first would be inferring a chain-wide fact from one sample. The chain
    # states it, in the registry — and it states the kind it actually wrote,
    # from the same binding, so the declaration and the published rows cannot
    # come to disagree.
    orderKinds.incl facts.order.kind
    # FACTS THAT ARE SERVED ARE NEVER WRITTEN AGAIN: the publisher keeps the stored object, so
    # a tree with other bytes would describe a transaction nobody can read. What a later replay
    # established goes into the trace record instead, further down.
    let factsNode = facts.toJson
    let servedFacts = cfg.baseJson(txFactsPath(chain, txHash, identifierEncoding))
    if servedFacts == nil:
      cfg.writeJson(txFactsPath(chain, txHash, identifierEncoding), factsNode)

    # -- mutable per-generation state ---------------------------------------
    # ONE SHARD PER EPOCH for a chain ordered by block height, so a generation
    # carries an unchanged epoch forward instead of re-minting one object per
    # transaction (Static-Site-Architecture §2.1, amended 2026-12-02). A chain
    # ordered otherwise keeps the per-transaction object.
    let stateNode = %*{"canonical": true,
         "finality": (if height <= finalizedAt: "finalized" else: "pending")}
    # WHETHER THIS TRANSACTION BINDS ANY CLASS AT SOURCE LEVEL, in this generation
    # (Source-Resolution §4.4). It is display state, so it lives here and not in the
    # immutable facts above: a later generation that withholds what an earlier one
    # showed supersedes this object, where a transaction object, once served, is never
    # rewritten. Written for every transaction the rule judges: the reason, or null.
    # A reader in a judged chain takes an absent member as withheld.
    if txInScope:
      stateNode["sourceWithheld"] =
        if txWithheld.len > 0: %txWithheld else: newJNull()
    if facts.order.kind == tokBlockIndex:
      # WHERE THIS GENERATION HOLDS IT. The facts are never rewritten once served, so a
      # transaction that a reorganisation moved to another block would go on naming the
      # first one. The state is where that can change, and a reader takes it from here.
      stateNode["inclusion"] = %*{"block": facts.order.obBlock,
        "height": facts.order.obHeight, "index": facts.order.obIndex}
      let e = epochOf(height)
      if e notin txStateByEpoch: txStateByEpoch[e] = newJObject()
      txStateByEpoch[e][txStateKey(identifierEncoding, txHash)] = stateNode
      stateOfTx[txHash] = stateNode
    else:
      let legacy = %*{"chain": chain, "tx": txHash}
      for k, v in stateNode: legacy[k] = v
      txStateLegacy[txStatePath(chain, gen, txHash, identifierEncoding)] = legacy
      stateOfTx[txHash] = legacy

    # -- the §7.0 overlay ----------------------------------------------------
    var et: ExecTrace
    var traceAt: TraceAt     # where this run put the transaction's trace; `dir` "" when it has none
    # THE ROW'S OWN CLOSED-SET MEMBER, HOISTED TO THE SCOPE THAT PUBLISHES THE
    # OVERLAY. `rr` is bound inside the not-replayed branch, beside the rules
    # that validate it, and that is where it belongs; the overlay rows are built
    # after the branch closes. A replayed row leaves this empty, which is right
    # — `S5-REFUSALREASON-FORBIDDEN`'s sibling rule forbids the member on a
    # traced row — so the one assignment below is also the only way it is ever
    # non-empty.
    var rowRefusal = ""
    if replayed:
      # `let rec = t["recording"]` used to sit here with a `discard rec` 445 lines
      # below and no other use — a binding whose only effect was to make the member
      # look required in a place nothing read it. Every real use of `recording` is
      # spelled at its own site.
      let matched = t["effects"]["matched"].getInt
      let mismatched = t["effects"]["mismatched"].getInt
      # THIS CONTAINER'S OWN RECORDER — resolved per transaction, from the
      # fallback chain documented where `recordedBy` is built. Every use of a
      # recorder below is this one: the id derivation, the manifest, and the
      # overlay row. They must not be able to disagree, which is why there is one
      # binding rather than three lookups.
      let txRRef = recorderForTx(txHash)
      recorderInventory[txRRef.build] = txRRef
      et = ExecTrace(selector: execSelectors[tracedAt],
        availability: (if reproduced: taReady else: taDivergent),
        reason: (if reproduced: ""
                 else: "Re-executing this transaction reproduced " & $matched &
                       " of its " & $(matched + mismatched) & " published " &
                       "effects. The trace is a real recording and steps " &
                       "normally; what it cannot be used for is proving what " &
                       "the chain did."),
        bytes: t["containerBytes"].getInt,
        reconstructed: false, hasValidation: true,
        # The differential oracle here is the chain itself: the replay's effects
        # were compared against the effects the block published. `strength` is
        # the number of effects that matched, so a run that matched nothing
        # cannot present as strongly as one that matched everything.
        validation: ValidationSummary(
          status: (if reproduced: vsMatch else: vsDivergent),
          strength: matched),
        # THE ROW STATES WHAT PRODUCED ITS CONTAINER, and this is the field that
        # lets one chain carry two recorders without either being misfiled. The
        # client derives the address from it (blocktracer_client/trace.nim); the
        # validator checks the address against it. Where it equals the chain pin
        # — which it does for every container in the committed captures — the
        # derived id is unchanged, so publishing it re-addresses nothing.
        hasRecorder: true, recorder: txRRef)
      inc withTrace
      if not reproduced: inc divergentCount
      inc totalContainerBytes, t["containerBytes"].getInt

      # ---- the artifact: manifest + the real container --------------------
      # Its address is derived below, after the source bundles: the display
      # decision is one of its inputs (Trace-Artifacts.md §2.1a).
      var raw = cfg.rawContainer(listedContainers, snapPath, txHash, t["container"].getStr,
                                 cfg.snapshotDir / t["container"].getStr, t{"containerSha256"})
      if raw.bytes == 0:
        raise newException(ValueError,
          RuleContainerNonEmpty &
          "the snapshot's container for " & txHash & " at " &
          (cfg.snapshotDir / t["container"].getStr) &
          " is empty; refusing to publish a manifest naming a zero-byte trace")
      # ── `containerBytes` IS A MEASUREMENT, AND IT WAS CHECKED BY NOBODY ─────
      #
      # The row's figure is republished on the overlay row verbatim — it is the
      # `bytes` a client shows before it fetches — and until 2026-09-17 the only
      # thing that compared it to the file was the PUBLISHED-tree validator, one
      # whole check later, citing no rule because there was none to cite. So a
      # producer whose tally was stale learned about it from a sentence with
      # nothing in it to look up. The container's bytes are in hand on the line
      # above, so this is the place the comparison belongs: §5.2's argument for
      # `counts` one level down, on a row rather than on a snapshot.
      if raw.bytes != t["containerBytes"].getInt:
        raise newException(ValueError,
          RuleContainerBytes &
          "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
          " states containerBytes " & $t["containerBytes"].getInt & " and its container at " &
          raw.path & " is " & $raw.bytes &
          " bytes. " & ruleStatement("S5-CONTAINER-BYTES"))
      # ── DOUBLE ENCODING IS REFUSED, AND THE RULE IS CONDITIONAL (CCP-6) ─────
      #
      # The snapshot's `ct/` holds what the RECORDER wrote, and pre-compression is
      # a PUBLICATION step. Hand this reader an already-encoded object while
      # publication is set to encode and it compresses it a second time, writing a
      # manifest that describes the inner stream as the raw container. The length
      # check above cannot see it: `containerBytes` is measured against the same
      # file, so it agrees.
      #
      # IT IS CONDITIONAL ON THE PUBLICATION ENCODING AND ON NOTHING ELSE, which
      # is what the shipped conformance template forced and is worth recording
      # rather than discovering twice. The first version of this check demanded
      # the CTFS magic unconditionally — and
      # `conformance-kit/template/complete/ct/*.ct` are 229-byte ASCII
      # placeholders with no magic at all, deliberately, so `just conformance`
      # with no argument (the kit checking itself) would have been refused by a
      # rule invented to catch a hazard that does not exist under identity. A
      # snapshot container under identity is whatever the producer wrote; this
      # reader has never claimed otherwise and must not start here.
      #
      # A recording that was not read this time was read by an earlier run, which remembers
      # only what begins like a container (`rawContainer`).
      if cfg.containerEncoding != ceIdentity and raw.data.len > 0 and not looksLikeContainer(raw.data):
        raise newException(ValueError,
          RuleContainerNotPreEncoded &
          "the snapshot's container for " & shortHash(txHash) & " at " &
          (cfg.snapshotDir / t["container"].getStr) &
          " does not begin with the container magic, and this publication is set to store " &
          "containers with Content-Encoding '" & $cfg.containerEncoding & "'. " &
          "Compressing it again would publish a manifest describing the inner stream " &
          "as the raw container, and nothing downstream could tell. A recorder writes a " &
          "CONTAINER here; pre-compression is a publication step. " &
          ruleStatement("S5-CONTAINER-NOT-PREENCODED"))
      # ── THE OBJECT AT REST, WHICH MAY BE THE COMPRESSED ONE (CCP-6) ─────────
      #
      # `raw` stays the RAW container everywhere below: it is what
      # `container.bytes` / `container.hash` describe, what a negotiating consumer
      # holds, and what the format reader parses. `storedCt` is what goes on disk.
      # Two names because they are two facts, and because the campaign that added
      # this spent its first two weeks with "at rest", "on the wire" and "as the
      # loader sees it" sharing one.
      # It is packed further down (`storedContainer`), once the trace's address is known: one
      # that the base serves there is not packed again.

      # ---- the source bundles, when the recording measured itself as source
      # level ---------------------------------------------------------------
      #
      # THE TWO STATES ARE PUBLISHED DIFFERENTLY AND THERE IS NO THIRD.
      #
      #   * `recording.sourceLevel` FALSE — every step in this container is a
      #     bare program counter, or at least one contract's was. `sourceBundles`
      #     stays empty, no bundle is written under `/src` (where the rule judges
      #     the transaction, each class it withholds gets a withdrawal), and the debugger's
      #     source pane stays on `srcUnverified`, "Stepping continues at
      #     instruction level". That is still the answer for every contract with
      #     no published or provable artifact, which is most of them.
      #   * `recording.sourceLevel` TRUE — every contract this transaction
      #     executed reached rung 1 through an artifact proved against its
      #     class's `artifactHash`, its `packedBytecode` and its class id, and
      #     the capture carries the source text those positions point into. One
      #     bundle per contract class is published and named in the manifest.
      #
      # REFUSE RATHER THAN DEGRADE. A manifest claiming source level with no
      # bundle beside it is not a smaller version of the truth — it points the
      # debugger's source pane at a file it cannot fetch, which is the
      # confident-but-wrong answer this product may not ship. Silently
      # downgrading it to `sourceLevel: false` would be just as bad in the other
      # direction: the recording DID position its steps, and a tree that quietly
      # said otherwise would hide a working capability behind a missing file.
      # So both halves of the disagreement raise, in the same style as the
      # zero-byte-container refusal above.
      var bundles = newJObject()
      # HOW MANY BUNDLES THE CAPTURE OFFERED AND THIS READER WITHHELD, because a
      # position stream points into the files of the bundles beside it: when every
      # bundle offered was withheld, the positions are not published either, and the
      # recording is shown at the bytecode level.
      var withheldBundles = 0
      # …and the classes whose bundle that was, for the withdrawal below.
      var withheldBundleClasses: seq[string]
      # THE TEXT OF EVERY FILE OF EVERY BUNDLE ACTUALLY PUBLISHED, by path. A step of
      # the position stream keeps its position only when it names one of these files
      # and lies inside it; every other step is published unpositioned, so no
      # published coordinate names a file the tree does not carry or a line the file
      # does not have (Source-Resolution.md §4: refused, never clamped).
      var publishedFiles = initTable[string, string]()
      # …AND THE SAME FILES BY THE CLASS THEY WERE PUBLISHED FOR, because a step keeps
      # its position only in a file published for the class it ran in: two classes
      # can carry a file under one path (a standard-library file, say), and a
      # withheld class's step must not borrow a shown class's text.
      var filesOfClass = initTable[string, Table[string, string]]()
      # …AND WHICH OF THEM ARE A MODULE'S DISASSEMBLY, which no source map positions.
      var listings = initTable[string, bool]()
      # THE LANGUAGES THIS ROW'S BUNDLES STATE, collected as they are published.
      # The manifest used to name one constant language for every source-level
      # recording of every chain; it now names exactly the distinct languages the
      # bundles it points at carry, so a manifest cannot claim a language no
      # bundle beside it is written in — and a bundle that states none puts
      # nothing here, which is how "the reader names none" is visible in the
      # published object rather than only in this comment.
      var bundleLanguages: seq[string]
      # A BUNDLE IS PUBLISHED FOR A PARTLY-POSITIONED RECORDING TOO, AND THAT IS NEW.
      #
      # It used to be `if measuredSourceLevel`, which is the capture's own all-or-nothing
      # measurement: every executed step of every contract positioned. That gate is right
      # about what it gates — it decides whether the manifest may CLAIM source level — and
      # it was also, by accident, the only way any source text reached the tree. So a
      # recording that positions 86 of its 108 steps published no text at all, and its
      # source pane showed a bytecode listing over a contract whose source is on npm.
      #
      # The two questions are now separate. `measuredSourceLevel` still decides the CLAIM
      # and is still read from the capture and nowhere else. This decides whether there is
      # TEXT to put behind the positions, and the answer is yes exactly when some step has
      # a position to put in it.
      # A doubted transaction takes no positions from the sidecar (Source-Resolution §4.4):
      # they place steps in a class it may not have run.
      let hasPostHocPositions = sidecarUsable and txWithheld.len == 0 and
                                txHash in postHocPositions
      # …AND A THIRD WAY IN, which is the one a LIVE capture takes. The two arms
      # above are "the capture measured every step positioned" and "a post-hoc
      # tool computed positions for a container that recorded none". Neither
      # describes a recording that positioned MOST of its steps while it ran —
      # `sourceLevel` is false, so the first declines, and nothing about it is
      # post-hoc, so the second does not apply. That is exactly the 2026-09-02
      # testnet capture: 86 of 108 steps positioned against a proved FeeJuice
      # artifact, a 32-file Noir bundle sitting in `sources/` beside it, and not
      # one byte of it reaching the tree.
      #
      # Publishing the text is not a claim that every step is positioned. The
      # claim stays where it was — `measuredSourceLevel`, read from the capture
      # — and this only answers "is there text to put behind the positions this
      # recording does have".
      # The row names the file; §5.1's STATED default is the fallback, so a capture
      # written before the row carried the key still resolves. The default comes
      # from `DefaultSourcesDir` — i.e. out of the census — and not from a literal
      # here: a default this reader spells itself is knowledge only this reader has,
      # which is the difference §5.1 draws between a default and a convention. This
      # was `"sources"` open-coded until 2026-09-17, which made §5.1's claim that the
      # reader spells none of them false, and nothing could see it because the two
      # resolve identically. `snapshot-contract-selftest.mjs` §8 now refuses any of
      # the five defaults appearing as a path literal in this file.
      # `srcRel` / `srcPath` were resolved above, beside the class decisions, which
      # read the same file's binding records.
      # …AND A THIRD WAY IN, which is the one a LIVE capture takes. The two arms
      # above are "the capture measured every step positioned" and "a post-hoc
      # tool computed positions for a container that recorded none". Neither
      # describes a recording that positioned MOST of its steps while it ran —
      # `sourceLevel` is false, so the first declines, and nothing about it is
      # post-hoc, so the second does not apply. That is exactly the 2026-09-02
      # testnet capture: 86 of 108 steps positioned against a proved FeeJuice
      # artifact, a 32-file Noir bundle sitting in `sources/` beside it, and not
      # one byte of it reaching the tree.
      #
      # Publishing the text is not a claim that every step is positioned. The
      # claim stays where it was — `measuredSourceLevel`, read from the capture
      # — and this only answers "is there text to put behind the positions this
      # recording does have".
      #
      # IT REQUIRES THE BUNDLE TO EXIST RATHER THAN DEMANDING THAT IT SHOULD,
      # which is the one asymmetry between this arm and the two above it. Those
      # two are entered by a CLAIM — a capture that said "source level", a tool
      # that said "here are coordinates" — and a claim with no text behind it is
      # a producer that is broken, so they refuse. This arm is entered by a
      # MEASUREMENT, and `stepsPositioned > 0` says nothing about whether anyone
      # shipped source: a capture is perfectly entitled to count the steps it
      # placed and publish no bundle, and every such recording rendered a
      # correct instruction-level page before this arm existed and must go on
      # doing so. Raising there would turn a new capability into a new way for
      # an old snapshot to fail its build — which is exactly what it did, on
      # suite 13's fixture, before this line read as it does.
      # ── WHICH PER-STEP POSITION STREAM, RESOLVED BEFORE ANYTHING USES IT ──────
      # Hoisted above the bundle block because the bundle's own gate depends on
      # it: text is published exactly when there are positions to point into it,
      # and that question cannot be answered after the text has been written.
      #
      # The CAPTURE'S OWN STREAM OUTRANKS THE RECONSTRUCTION. A container
      # recorded at rung 2 or better wrote `(path, line)` on every step it could
      # place, while the session was running and against an artifact it had
      # already proved — `derive-positions.mjs` reads that out into
      # `positions/<txHash>.json`. There is nothing post-hoc about it, so where
      # both exist the recorded one wins and `measuredPostHoc` follows the file
      # rather than being hard-coded true as it was when only one producer
      # existed.
      var posSource: JsonNode = nil
      var posIsPostHoc = true
      # THE FILE THE STREAM CAME FROM, carried beside it so a refusal about the
      # stream can name the file a producer has to open. There are two sources and
      # they are different files; a refusal that named neither left a producer
      # grepping for a transaction hash across the tree.
      var posPath = ""
      # The row names the file, as it does for its container and its source bundle;
      # §5.1's default is the fallback, so a capture written before the row carried
      # the key still resolves and its bytes are unchanged.
      var posRel = t{"positions"}.getStr
      if posRel.len == 0: posRel = DefaultPositionsDir / (txHash & ".json")
      let capturedPosPath = cfg.snapshotDir / posRel
      if fileExists(capturedPosPath):
        posSource = parseJson(readFile(capturedPosPath))
        posIsPostHoc = posSource{"measuredPostHoc"}.getBool
        posPath = capturedPosPath
      elif hasPostHocPositions:
        posSource = postHocPositions[txHash]
        posPath = sidecarPath

      # …AND IT REQUIRES A POSITION STREAM, not merely a non-zero count. The
      # count says the RECORDING placed steps; it does not say this tree can
      # show where. A transaction that entered two contracts has no publishable
      # stream at all — `resolve-frozen-artifacts.mjs` refuses to attribute a pc
      # when the step stream does not say which contract executed it — so a
      # count-only gate published a `/src` subtree and a `sourceBundles` entry
      # that nothing could ever point into. Text with no positions behind it is
      # the mirror of the refusal ten lines down, and just as wrong.
      let capturedPositions = t{"recording"}{"stepsPositioned"}.getInt(0) > 0 and
                              posSource != nil
      # THE TRANSACTION'S BUNDLES, AS THE PRE-PASS READ THEM (`offersOfTx`), the one
      # reading each class's bundle was chosen from. Nothing is written here: every admitted class's bundle and pointer were written once,
      # before the first trace was addressed, and this transaction publishes the
      # class's CHOSEN bundle, whichever transaction offered it (Trace-Artifacts.md
      # §2.1a, "One bundle per class"). Its positions point into the chosen files,
      # which are the files the tree carries.
      # WHETHER THIS TRANSACTION PUBLISHES, FOR SOME CLASS, A BUNDLE OTHER THAN ITS
      # OWN (a conflict the run reported): its positions were written against its own
      # files, so they are then judged against the published ones, in or out of scope.
      var bundleSubstituted = false
      for o in offersOfTx.getOrDefault(txHash):
        case o.kind
        of bwWithheld, bwWithheldDigest:
          inc withheldBundles
          withheldBundleClasses.add o.codeHash
          if o.kind == bwWithheldDigest:
            withheldForDigest.add (txHash: txHash, codeHash: o.codeHash, why: o.why)
        of bwAdmitted:
          let c = chosenBundle[o.codeHash]
          if substituted.hasKey(txHash & " " & o.codeHash): bundleSubstituted = true
          for f in c.files:
            publishedFiles[f.path] = f.content
            filesOfClass.mgetOrPut(o.codeHash, initTable[string, string]())[f.path] = f.content
            listings[f.path] = not txInScope and
              isModuleListing(chosenObject[o.codeHash]{"debug"}{"shape"}.getStr, c.language, f.path, f.content)
          if c.language.len > 0 and c.language notin bundleLanguages:
            bundleLanguages.add c.language
          bundles[o.codeHash] = %c.bundleId

      # ---- THE DISPLAY DECISION, AND FROM IT THE ARTIFACT'S ADDRESS ----------
      #
      # The position stream, the call trace and the manifest written below depend
      # on which classes' source may be shown, and every object under `/t/` is
      # immutable, so the decision is an input of `traceArtifactId`
      # (Trace-Artifacts.md §2.1a): a changed decision is a new address, and the
      # objects at the old one are never rewritten.
      #
      # IT IS READ FROM THE PUBLISHED POINTERS, as the client reads it. The client
      # derives the address from the `/src` pointers of the code hashes the
      # transaction object lists, so the producer asks the same question of the
      # same objects (`publishedDecisionId`), now that this transaction's bundles
      # and pointers are written. The publisher uploads every `/t/` object before
      # any `/src` pointer (`publisher.rankOf`), so a pointer never names a
      # decision whose trace objects are not yet there.
      #
      # A CLASS THIS TRANSACTION WITHHOLDS IS WITHDRAWN FIRST, so the decision read
      # below, and every reader's, does not take an older run's pointer for it. A
      # class that is not shown (`shownClass`) was already withdrawn where the
      # transaction's classes were listed, trace or not; what is left here is a class
      # whose bundle was withheld above for its files, and for which this run
      # published no admitting pointer.
      # A class that is shown and whose bundle the capture does not carry got this
      # generation's own pointer before the render loop (`ownPointerFromServed`).
      if txInScope and txWithheld.len == 0:
        for cls in withheldBundleClasses:
          if not bundles.hasKey(cls): withdrawClass(cls)
      # A DOUBTED TRANSACTION ADMITS NO PAIR, so its decision is the empty set's
      # (Trace-Artifacts §2.1a): the client, reading the same txstate, derives the same
      # address and never one computed from a class pointer.
      let decisionEdges =
        if txWithheld.len > 0: newSeq[CodeEdge]() else: codeEdges
      let displayDecisionId = cfg.publishedDecisionId(chain, decisionEdges,
                                                      captureInScope)
      decisionOfTrace.add (tx: txHash, edges: decisionEdges, id: displayDecisionId)
      let tid = deriveTraceArtifactId(execInputId, txRRef.id, txRRef.build,
                                      pRef.hash, traceSchema, displayDecisionId)
      let shards = traceShards(tid)
      let dir = "t" / shards.a / shards.b / tid
      traceAt = TraceAt(dir: dir, recorder: txRRef.id, build: txRRef.build)
      let storedCt = cfg.storedContainer(dir, txHash, raw)
      cfg.writeBytes(dir / "trace.ct", storedCt)


      # ---- the recording's own program counters -----------------------------
      #
      # THE FLOOR OF THE LADDER, PUBLISHED SO A PAGE CAN RENDER IT. Rung 3 means
      # no step resolves to a source line; it does not mean a step has no
      # coordinate. Every step in these containers carries a program counter, an
      # opcode number and a gas reading, and until this object reached the tree
      # the Code pane described that recording in prose and then rendered none of
      # it.
      #
      # DERIVED OFFLINE AND COMMITTED, not read here. Opening a `.ct` needs the
      # container reader, which is not a dependency of this repository and could
      # not be one — the site build is hermetic. So
      # `tools/chain/derive-instructions.mjs` writes `instructions/<tx>.json`
      # beside the snapshot's `ct/`, exactly as `extract-flow.mjs` derives the
      # omniscience fixture from a vendored container, and this copies whatever
      # is there.
      #
      # ITS ABSENCE IS A VALID SNAPSHOT and is deliberately not an error: a
      # capture taken before the derivation existed publishes a manifest, a
      # container and no listing, and the pane falls back to the stated reason it
      # has always shown. Refusing the build would make an old snapshot
      # unpublishable to buy a pane a nicer degraded state.
      # THE DELIVERABLE THIS SIDECAR WAS SINGLED OUT FOR. It was the one path in the
      # tree located by convention and by nothing else; it is now named by the row that
      # owns it, exactly as the container and the source bundle already were, with
      # §5.1's stated default behind it.
      var insRel = t{"instructions"}.getStr
      if insRel.len == 0: insRel = DefaultInstructionsDir / (txHash & ".json")
      let insFile = cfg.snapshotDir / insRel
      if fileExists(insFile):
        let ins = parseJson(readFile(insFile))
        # THE TWO COUNTS MUST AGREE. `execution.steps` is what the manifest
        # publishes and what the toolbar counts to; the listing is rendered
        # against it and its rows ARE those steps. A listing of a different
        # length would put the position marker on the wrong row, and every
        # surface involved would go on reporting success — so this is refused at
        # publish time rather than rendered.
        let declared = t["recording"]["steps"].getInt
        let carried = ins{"steps"}.getInt(-1)
        if carried != declared:
          raise newException(ValueError,
            RuleInstructionsAgree &
            "the instruction listing for " & txHash & " at " & insFile & " holds " & $carried &
            " steps and the recording declares " & $declared &
            "; refusing to publish a listing the position cannot be located in")
        # THE INSTRUCTION SET THIS LISTING DECLARES, CARRIED UP TO THE CHAIN.
        #
        # The listing states the instruction set its opcode numbers are numbers
        # in. A consumer holding a mnemonic table has to know which table
        # applies before it may name anything, and asking each listing one at a
        # time answers only for the recording in front of it. So the identity is
        # gathered here and published on the registry row, where a consumer can
        # select a table before it opens a recording — and the per-recording
        # check that the table PREDICTS this recording's program counters is
        # unaffected and still has to pass. Identity selects; it does not
        # license.
        let isa = ins{"isa"}.getStr
        if isa.len > 0 and isa notin isaTokens: isaTokens.add isa
        cfg.writeJson(dir / "instructions.json", ins)

      # ---- POSITIONS: the source coordinate per step, where one was computed ----
      #
      # A SIBLING OF THE LISTING, AND FOR THE LISTING'S REASONS. `instructions.json`
      # established the shape: a per-step parallel-array sidecar beside the container,
      # derived offline because the site build is hermetic, absent-is-valid, and refused
      # at publish time if its length disagrees with the recording. This is the same
      # object with `pathId`/`line`/`column` instead of `pc`/`op`, and it exists because
      # the coordinate it carries cannot be got any other way: the container's steps were
      # never written against a source map, and the transaction bodies that would let one
      # be re-recorded are pruned.
      #
      # WHAT IT IS NOT. It is not a claim that the recording is source level. It is the
      # result of joining the pcs the container DID carry with a map from an artifact
      # proved against the chain's commitment to the class — `resolve-frozen-artifacts.mjs`
      # does the join with the recorder's own `ContractSourceMap`. `sourceLevel` is
      # untouched by it and stays what the capture measured.
      # THE STREAM IS CHECKED EITHER WAY, so a malformed one is refused by name, and
      # PUBLISHED only when it has text to point into. In the source-display rule's
      # scope that means a published bundle: a capture whose bundles were all
      # withheld, or that carried none, is shown at the bytecode level and publishes
      # no position at all.
      let positionsJudged = txInScope or recordsApply or bundleSubstituted
      # A CLASS IS SHOWN ONLY WHEN ITS BUNDLE WENT OUT ABOVE, because the bundle and
      # its pointer ARE the published decision: one the decision admits whose bundle
      # was not published is as withheld, to a reader, as one it refused.
      var anyClassUnpublished = anyClassWithheld
      if txInScope:
        for _, cls in classOfAddress:
          if not bundles.hasKey(cls): anyClassUnpublished = true
      let positionsWithheld =
        (withheldBundles > 0 and bundles.len == 0) or (positionsJudged and bundles.len == 0)
      # HOW MANY STEPS THE FILTER BELOW TOOK A POSITION FROM, which decides whether the
      # manifest may still claim that every step is at source level.
      var positionsDropped = 0
      if posSource != nil:
        let pos = posSource
        # THE STREAM'S OWN SCHEMA TOKEN, REPUBLISHED RATHER THAN CHOSEN. This was
        # a literal here, and it named a VM — the seventh chain constant in this
        # module, arriving in a `schema` field where nobody was looking for one.
        # The token is a statement about the stream's columns, so the producer
        # that wrote the columns is what states it; a token written here would be
        # this reader asserting one ecosystem's positions format over whatever it
        # was handed. It is refused rather than defaulted, because every producer
        # of a stream in this tree writes it and a default would only ever be
        # reached by a producer that had not thought about it.
        let posSchema = pos{"schema"}.getStr
        if posSchema.len == 0:
          raise newException(ValueError,
            RulePositionsSchema &
            "the source positions for " & txHash & " at " & posPath & " state no `schema`. " &
            ruleStatement("S5-POSITIONS-SCHEMA"))
        let carried = pos{"steps"}.getInt(-1)
        let declared = t["recording"]["steps"].getInt
        # THE SAME REFUSAL THE LISTING MAKES, for the same defect: a position array of a
        # different length puts a source line against the wrong step, and every surface
        # involved would go on reporting success.
        if carried != declared:
          raise newException(ValueError,
            RulePositionsAgree &
            "the source positions for " & txHash & " at " & posPath & " hold " & $carried &
            " steps and the recording declares " & $declared &
            "; refusing to publish positions the steps cannot be located in")
        for col in ["pathId", "line", "column"]:
          let a = pos{col}
          if a == nil or a.kind != JArray or a.len != declared:
            raise newException(ValueError,
              RulePositionsColumns &
              "the source positions for " & txHash & " at " & posPath & " carry a '" & col &
              "' column of " & (if a == nil: "nothing" else: $a.len) &
              " against " & $declared & " steps; a partial column would mark " &
              "rows it was never measured for")
        # IN THE RULE'S SCOPE, A STEP KEEPS ITS POSITION ONLY INSIDE A PUBLISHED FILE
        # (`keepPublishedPositions`): its path must be a file of a bundle published
        # above, and its line and column must lie inside that file. Every other step
        # is published unpositioned, and the `paths` table is rebuilt from the paths a
        # kept step names, so a withheld file's path is not published either. Outside
        # the scope the stream is published as the capture wrote it.
        # `{}`, not `[]`: §5 records the three columns as optional reads, and the loop
        # above has already refused a stream where any of them is absent or short.
        var pathIdCol = pos{"pathId"}
        var lineCol = pos{"line"}
        var columnCol = pos{"column"}
        var pathsCol = orNull(pos{"paths"})
        var positionedCount = orNull(pos{"positioned"})
        if positionsJudged and not positionsWithheld:
          # WITH REBUILD RECORDS, a step keeps its position only in a file whose unit's
          # source map the record names and the tree carries (rule 2), or in a module's
          # disassembly, which no source map positions.
          var positionFiles = publishedFiles
          if recordsApply:
            positionFiles = initTable[string, string]()
            for path, content in publishedFiles:
              if listings.getOrDefault(path) or recordAdmitsPositions(rebuildChecks, path, content):
                positionFiles[path] = content
          # THE CLASS EACH STEP RAN IN, from the recording's own call frames: the
          # deepest frame that names a contract address and spans the step
          # (`source_display.stepClasses`). A step no frame places is judged against
          # every published file only while no executed class is withheld, since
          # then a path cannot belong to a class that may not be shown.
          var spans: seq[FrameSpan]
          var spanRel = t{"callTrace"}.getStr
          if spanRel.len == 0: spanRel = DefaultCallTraceDir / (txHash & ".json")
          let spanFile = cfg.snapshotDir / spanRel
          if fileExists(spanFile):
            let spanDoc = parseJson(readFile(spanFile))
            let spanFrames = spanDoc{"frame"}
            if spanFrames != nil and spanFrames.kind == JArray:
              for fr in spanFrames:
                if fr.kind != JObject: continue
                let fEnd = fr{"endStep"}
                spans.add FrameSpan(step: fr{"step"}.getInt(0),
                  endStep: (if fEnd != nil and fEnd.kind == JInt: fEnd.getInt else: -1),
                  depth: fr{"depth"}.getInt(0),
                  address: fr{"contractAddress"}.getStr)
          let stepClass = stepClasses(spans, declared, stepClassOfAddress)
          var classFiles = initTable[string, Table[string, string]]()
          for cls, files in filesOfClass:
            var admitted = initTable[string, string]()
            for path, content in files:
              if path in positionFiles: admitted[path] = content
            classFiles[cls] = admitted
          let kept = keepClassPositions(pathIdCol, lineCol, columnCol, pos{"paths"},
            classFiles, stepClass,
            (if anyClassUnpublished or withheldBundles > 0: initTable[string, string]()
             else: positionFiles))
          pathIdCol = kept.pathId
          lineCol = kept.line
          columnCol = kept.column
          pathsCol = kept.paths
          positionsDropped = kept.dropped
          if positionedCount.kind == JInt or kept.dropped > 0:
            positionedCount = %kept.kept
        if not positionsWithheld: cfg.writeJson(dir / "positions.json", %*{
          "schema": posSchema,
          "tx": txHash,
          "steps": carried,
          # `orNull`, NOT A BARE `{}`. §5.2b marks `positioned` and `paths` optional,
          # and a `{}` subscript answers a NIL node for an absent key — which `%*`
          # will happily store and `toPretty` then dereferences. So a stream that
          # omitted either member SEGFAULTED the reader: not a refusal, not a
          # KeyError, a dead process. It is the third member of a family this seam
          # has now produced three times — a member the contract marks optional,
          # reached by the one form that cannot survive its absence — and the other
          # two were `provenance.l1ChainId` (a `KeyError`) and `execSelectors[-1]`
          # (an `IndexDefect`, which is not even catchable). The three required
          # columns below are checked for nil directly above, so they cannot be one.
          "positioned": positionedCount,
          # THE ARTIFACT'S RUNG BESIDE THE RECORDING'S, because they differ here and the
          # difference is the whole finding: the artifact maps every pc it keys, and this
          # recording walks 22 the artifact does not key.
          "artifactRung": orNull(pos{"artifactRung"}),
          "measuredPostHoc": posIsPostHoc,
          "measuredAt": (if posIsPostHoc and postHocMeasuredAt.len > 0:
                           %postHocMeasuredAt else: newJNull()),
          "paths": pathsCol,
          # THE THREE REQUIRED COLUMNS, as read above with `[]` (the loop above RAISES
          # when any of the three is absent, not an array, or the wrong length, so none
          # is nil here) and, in the rule's scope, with every step outside a published
          # file nulled.
          # No bare `{}` reaches this `%*` value position, which is the nil-access
          # shape `tools/chain/lib/reader-contract.mjs` bans over `src/**/*.nim`.
          "pathId": pathIdCol,
          "line": lineCol,
          "column": columnCol})

      # ---- CALL FRAMES: what called what ------------------------------------
      #
      # THE THIRD SIDECAR, AND THE ONE THAT CORRECTS A RECORDED MISTAKE.
      # CHAIN-CAPTURE.md §6.6 held that the Call Trace pane is empty on the
      # served page because "the site build is hermetic and cannot depend on
      # codetracer-trace-format-nim". Every clause was true and the conclusion
      # did not follow: the two sidecars ABOVE THIS ONE are also read out of a
      # `.ct` by a reader this build does not have, and they reach the page
      # because the read happens by hand, ahead of the build, and the result is
      # committed. Nobody had pointed that mechanism at the frames.
      #
      # So this is `instructions.json`'s shape a third time — derived offline,
      # absent-is-valid, refused at publish time if it disagrees with the
      # capture — and the build is exactly as hermetic as it was before.
      #
      # THE REFUSAL IS AGAINST `callsOpened`, WHICH IS THE MANIFEST'S OWN
      # NUMBER. `execution.frames` a few lines below is written from that same
      # field, so a stream that disagreed with it would put a pane rendering N
      # rows beside a manifest declaring M — two producers of one answer, which
      # is the defect that put an empty pane next to `frames: 1` in the first
      # place. `<toplevel>` is the synthetic frame the recorder opens to hold
      # the enqueued calls and is not counted by `callsOpened`, hence the + 1.
      var callRel = t{"callTrace"}.getStr
      if callRel.len == 0: callRel = DefaultCallTraceDir / (txHash & ".json")
      let ctFile = cfg.snapshotDir / callRel
      if fileExists(ctFile):
        let cf = parseJson(readFile(ctFile))
        let declaredCalls = t["recording"]{"callsOpened"}.getInt
        let carriedFrames = cf{"frames"}.getInt(-1)
        if carriedFrames != declaredCalls + 1:
          raise newException(ValueError,
            RuleCallTraceAgree &
            "the call trace for " & txHash & " at " & ctFile & " holds " & $carriedFrames &
            " frame(s) and the recording declares callsOpened=" &
            $declaredCalls & "; refusing to publish a call trace the " &
            "manifest's own frame count contradicts")
        let arr = cf{"frame"}
        if arr == nil or arr.kind != JArray or arr.len != carriedFrames:
          raise newException(ValueError,
            RuleCallTraceFrames &
            "the call trace for " & txHash & " at " & ctFile & " declares " & $carriedFrames &
            " frame(s) and carries " &
            (if arr == nil: "no" else: $arr.len) & " of them")
        # THE FOLD MARKS ARE REFUSED ON THE SAME TERMS AS THE FRAME COUNT, and
        # for the same reason: the pane is about to tell a reader how much of
        # the trace is behind a closed triangle, and that number is the ONE
        # thing on the row they cannot check by looking.
        #
        # `avm-call-frames/1` carries none of these fields, and that stays
        # valid — the twenty-seven snapshots captured before folding existed
        # publish exactly as they did. What is refused is a stream that carries
        # them and contradicts itself.
        var markedFolded = 0
        var markedSteps = 0
        for f in arr:
          if f{"foldedBy"}.getStr("").len == 0: continue
          markedFolded.inc
          markedSteps += f{"hiddenSteps"}.getInt(0)
          # A CLOSED ROW WITH NOTHING BEHIND IT IS THE DEFECT THIS CATCHES.
          # Folding is a claim that there is something inside; a frame marked
          # folded while claiming zero descendants puts a disclosure triangle on
          # an empty subtree, and the reader opens it and nothing happens.
          if f{"hiddenDescendants"}.getInt(0) <= 0:
            raise newException(ValueError,
              RuleCallTraceFoldNonEmpty &
              "the call trace for " & txHash & " at " & ctFile & " marks frame '" &
              f{"name"}.getStr & "' folded while claiming " &
              $f{"hiddenDescendants"}.getInt(0) & " descendant(s); refusing to " &
              "publish a closed row with nothing behind it")
        let declaredFolded = cf{"foldedFrames"}.getInt(0)
        let declaredSteps = cf{"foldedSteps"}.getInt(0)
        if markedFolded != declaredFolded or markedSteps != declaredSteps:
          raise newException(ValueError,
            RuleCallTraceFoldTally &
            "the call trace for " & txHash & " at " & ctFile & " declares foldedFrames=" &
            $declaredFolded & " foldedSteps=" & $declaredSteps &
            " and its frames carry " & $markedFolded & " / " & $markedSteps &
            "; refusing to publish a summary the rows contradict")
        # The steps behind every triangle cannot exceed the steps the recording
        # has. The fold points never nest — the derivation folds the outermost
        # match and stops descending — so this is a sum, not a union, and an
        # overrun means either the marks or the step count is wrong.
        let recSteps = t["recording"]["steps"].getInt
        if markedSteps > recSteps:
          raise newException(ValueError,
            RuleCallTraceFoldBound &
            "the call trace for " & txHash & " at " & ctFile & " folds " & $markedSteps &
            " step(s) out of a recording that has " & $recSteps)
        # IN THE RULE'S SCOPE, A FRAME OF A CLASS THAT MAY NOT BE SHOWN keeps only
        # what the recording measured (`source_display.stripDebugFromFrame`). Checked after the
        # refusals above, which judge the capture as it was written. A frame naming
        # an address no artifact entry resolves to a class is treated as such a
        # class: an unknown class is not a shown one.
        #
        # WHAT A STRIPPED FRAME KEEPS is what the recording itself measured: its depth,
        # its step range and its contract address. Its name becomes
        # `BytecodeFrameName`, its path and line `null`, its arguments empty, and its
        # fold marks are cleared, because which frames are folded is decided from their
        # paths; `foldedFrames` / `foldedSteps` are then recomputed from the marks that
        # remain, so the summary and the rows still agree (`S5-CALLTRACE-FOLD-TALLY`). A
        # frame that names no path, no line and no arguments, under a name the recorder
        # writes itself (`recorderFrameNames` in `tools/chain/source-display.json`: the
        # top-level, enqueued-call and context frames), carries nothing from debug
        # information and is left alone.
        #
        # `add` REPLACES an object member in `std/json`; it is used rather than `[]=`
        # because a `[]` on the left reads, to the member census, as a required read.
        if txInScope:
          var strippedFrames = 0
          for f in arr:
            if f.kind != JObject: continue
            # FROM DEBUG INFORMATION when the frame names a path, a line or
            # arguments, or a NAME the recorder does not write itself: a function
            # name with no path or line still came from the class's debug symbols
            # (`source_display.frameFromDebug`).
            if not frameFromDebug(f{"name"}, f{"path"}, f{"line"}, f{"args"}): continue
            # SHOWN means PUBLISHED: the class's bundle, and so its pointer, went
            # out above. A class the decision admits whose bundle was not published
            # (no sources file, or every file withheld by its rebuild record) has no
            # pointer, and a reader shows it at the bytecode level.
            let frameClass =
              classOfAddress.getOrDefault(f{"contractAddress"}.getStr.toLowerAscii)
            if frameClass.len > 0 and shownClass(frameClass) and
               bundles.hasKey(frameClass): continue
            # The same reduction as `source_display.stripDebugFromFrame`, which the
            # client applies to an older tree; spelled out here so the member census
            # sees each member this reader touches.
            f.add("name", %BytecodeFrameName)
            f.add("path", newJNull())
            f.add("line", newJNull())
            if f{"args"} != nil: f.add("args", newJArray())
            if f{"foldedBy"} != nil: f.add("foldedBy", newJNull())
            if f{"foldWhy"} != nil: f.add("foldWhy", newJNull())
            if f{"hiddenDescendants"} != nil: f.add("hiddenDescendants", %0)
            if f{"hiddenSteps"} != nil: f.add("hiddenSteps", %0)
            inc strippedFrames
          if strippedFrames > 0: retallyFolds(cf)
        cfg.writeJson(dir / "calltrace.json", cf)

      # THE MANIFEST'S CLAIM IS THE CAPTURE'S MEASUREMENT, LESS WHAT WAS WITHHELD. In
      # the source-display rule's scope a recording is published at source level only
      # when the capture measured it so, no bundle was withheld, at least one was
      # published, and no step lost its position to the filter above: a manifest that
      # said `sourceLevel: true` beside a withheld bundle would send the source pane
      # to text the tree does not carry.
      let publishedSourceLevel =
        measuredSourceLevel and
        (not txInScope or
         (bundles.len > 0 and withheldBundles == 0 and positionsDropped == 0 and
          not anyClassUnpublished)) and
        (not recordsApply or
         (bundles.len > 0 and withheldBundles == 0 and positionsDropped == 0))
      if publishedSourceLevel: inc withSourceLevel
      let manifest = TraceManifest(
        schema: ContractVersion, traceArtifactId: tid,
        executionInputId: execInputId, chain: chain, tx: txHash,
        recorder: txRRef, profile: pRef,
        # EMPTY IS THE HONEST ANSWER FOR A RUNG-3 RECORDING, and it is empty by
        # construction rather than by decision: `bundles` is only ever filled on
        # the branch above, which cannot be taken unless a bundle file with
        # contents was found for a recording that either measured `sourceLevel`
        # true or POSITIONED SOME OF ITS STEPS. (That comment said "measured
        # `sourceLevel` true" alone and had gone stale: the third arm — a live
        # capture that placed 86 of 108 steps — was added to the gate above and
        # not to this sentence, which is why `languages` below was still keyed on
        # the wrong one of the two.)
        sourceBundles: bundles,
        # `bytes`/`hash` are the RAW container — what the loader sees. The three
        # stored-* fields are the object at rest and are OMITTED under identity,
        # so this manifest is byte-identical to the one this line wrote before
        # CCP-6 unless pre-compression was asked for. See `ContainerRef`.
        container: ContainerRef(
          file: "trace.ct", bytes: raw.bytes,
          blockSize: 4096, hash: raw.hash,
          encoding: (if cfg.containerEncoding == ceIdentity: ""
                     else: $cfg.containerEncoding),
          storedBytes: (if cfg.containerEncoding == ceIdentity: 0 else: storedCt.len),
          storedHash: (if cfg.containerEncoding == ceIdentity: ""
                       else: contentHashSha1(storedCt))),
        execution: ExecutionSummary(
          steps: t["recording"]["steps"].getInt,
          frames: t["recording"]{"callsOpened"}.getInt,
          truncated: false,
          # THE MEASUREMENT, NOT A CONSTANT. This used to be a literal `false`
          # with a comment calling rung 3 the ceiling for a chain contract; that
          # was true only of what is reachable FROM THE NODE (see the module
          # header). What is published now is what the capture measured: true
          # exactly when every contract the transaction executed reached rung 1,
          # and the source pane is held on the instruction-level floor in every
          # other case.
          sourceLevel: publishedSourceLevel,
          # THE LANGUAGES THE BUNDLES THIS MANIFEST POINTS AT CARRY — exactly
          # that set, which is what `Data-Contract.md` §5.3 requires of the
          # field, and nothing else.
          #
          # It was `if measuredSourceLevel: bundleLanguages else: @[]`, and the
          # gate was the wrong one. `measuredSourceLevel` is the capture's
          # all-or-nothing bit — every executed step of every contract
          # positioned — which no real chain capture sets; `bundleLanguages` is
          # collected above as the bundles are WRITTEN, so it is non-empty
          # exactly when this manifest names a bundle. The two came apart the
          # moment a partly-positioned recording was allowed to publish its
          # text: `sourceBundles` named a 32-file Noir bundle whose own
          # `language` is `"noir"`, and the manifest three lines below it
          # declared `languages: []`. A manifest that points at a bundle and
          # denies knowing what language it is written in is the field saying
          # the opposite of its own evidence.
          #
          # THE EMPTY DIRECTION IS UNCHANGED AND STILL REACHABLE, which is what
          # keeps this from being a blanket claim: a recording with no bundle
          # publishes `[]` because `bundleLanguages` is empty, and a bundle whose
          # producer states no language contributes nothing to it (see
          # `bundleLanguages` at its accumulation site). So "the reader names
          # none" is still visible in the published object.
          languages: bundleLanguages),
        validation: ValidationSummary(
          status: (if reproduced: vsMatch else: vsDivergent),
          strength: matched),
        validationOracle: "published-effects",
        # The producer's, from §1.4's closed set, checked where it was read.
        prestateStrategy: prestateStrategy)
      cfg.writeJson(dir / "manifest.json", manifest.toJson)
    else:
      # Not replayed. The snapshot wrote the sentence; it is published verbatim
      # so the page states the measured reason rather than a generic one.
      inc untracedCount
      if outcome == "pruned": inc prunedCount
      if outcome == "refused":
        inc refusedCount
        let rn = t{"refusal"}.getStr
        if rn.len > 0 and rn notin refusalNames: refusalNames.add rn

      # ── ING-3: the closed-set reason, validated and carried ──────────────
      #
      # THE ONE FIELD THAT MAKES A REFUSAL DISTINGUISHABLE FROM AN ABSENCE.
      # Every untraced row published before this reached the page as
      # `availability: "absent"` with a sentence, and `absent` is what the
      # Aztec private half is published as too — so "the chain never made this
      # execution public" and "we declined this execution, and here is why"
      # were one statement wearing one word. The machine-readable name the
      # capture recorded was counted here and then thrown away.
      #
      # A REASON OUTSIDE THE SET RAISES rather than being carried or dropped.
      # Dropping it would republish the old ambiguity silently on exactly the
      # rows where something new had happened; carrying it would make the set
      # open at its last hop. `refusal_reasons.nim` reads the same file the
      # producer wrote the row against, so the two cannot disagree about
      # membership without the build saying so.
      let rr = t{"refusalReason"}.getStr
      rowRefusal = rr
      # ── `@2` REQUIRES THE MEMBER; `@1` LEFT IT OPTIONAL ──────────────────
      #
      # THIS IS WHAT THE FORMAT BUMP MEANS, and it is checked here because this is
      # the reader. `auditRefusals` has required the member on the producer side
      # since ING-3 — which is what made the token's `@1` a false claim about
      # every committed capture — and this side went on accepting its absence. So
      # the two halves of the seam disagreed about whether the field was
      # mandatory, and the artifact's own version token said nothing either way.
      #
      # A chain-absent row (`private-only`) must carry NO id on either version:
      # the closed set is a set of things WE did, and "the chain never published
      # this execution" is not one of them. `auditRefusals` enforces the same
      # asymmetry on the producer side, and the populations come from the same
      # file both sides read, so the two cannot drift about which rows this
      # applies to.
      if requireRefusalReason and rr.len == 0 and isUntracedSnapshotOutcome(outcome):
        raise newException(ValueError,
          RuleRefusalReasonRequired &
          "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
          " has untraced outcome '" & outcome & "' and carries no refusalReason. " &
          snapFormat & " requires one on every untraced row — that requirement is " &
          "the whole difference between it and blocktracer/chain-snapshot@1, and " &
          "'absent with no explanation' is indistinguishable from a failed fetch. " &
          "Either the producer must classify this row through classifyRefusal, or " &
          "the snapshot is a blocktracer/chain-snapshot@1 wearing a newer token — " &
          "bring it forward with tools/chain/migrate-refusal-reasons.mjs rather " &
          "than relabelling it.")
      # ── AND THE OTHER DIRECTION, WHICH NOTHING ENFORCED ────────────────────
      #
      # §5.2: "Both directions are refused: a member on a chain-absent row, and a
      # missing sentence on one." Only the first half of the first direction was
      # ever checked here — a `private-only` row carrying `body-unavailable` was
      # counted into the published per-reason tally as though this pipeline had
      # declined an execution the chain never published. The closed set is a set of
      # things WE did; giving a chain-absent row one publishes a repairable fault
      # of ours in place of a permanent property of the chain.
      if rr.len > 0 and isChainAbsentSnapshotOutcome(outcome):
        raise newException(ValueError,
          RuleRefusalReasonForbidden &
          "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
          " has chain-absent outcome '" & outcome & "' and carries refusalReason '" &
          rr & "'. " & ruleStatement("S5-REFUSALREASON-FORBIDDEN"))
      if rr.len > 0:
        if not isRefusalReason(rr):
          raise newException(ValueError,
            RuleRefusalReasonClosed &
            "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
            " carries refusalReason '" & rr & "', which is not in the closed " &
            "set (" & refusalReasonList() & "). A reason outside the set is a " &
            "failure of this pipeline, not a free-text fallback: add it to " &
            "tools/chain/refusal-reasons.json deliberately, with the condition " &
            "that produces it, or fix the producer that invented it.")
        refusalReasonCounts[rr] = refusalReasonCounts.getOrDefault(rr) + 1
      # THE REASON IS NOT OPTIONAL. `blocktracer_client/decode.nim` refuses an
      # overlay whose `absent` execution carries no reason, and the validator
      # refuses it at publish time — both deliberately, because "absent with no
      # explanation" is indistinguishable from a failed fetch. This side refuses
      # it too, which it did not: the sentence that used to be here said a row
      # the capture left without words "gets words here", and that was the defect
      # rather than the design.
      # THE SENTENCE IS THE PRODUCER'S AND IS NOT INVENTED HERE.
      #
      # This block used to substitute "This transaction was not re-executed for this
      # snapshot (outcome: X), so no trace was recorded for it." for an absent
      # `reason`, and then — two lines later — raise on an empty one. The raise was
      # DEAD: the substitution had already made `why` non-empty, so the refusal
      # §5.2 states ("an empty reason is refused rather than published") could not
      # fire, and the reader published a generic sentence over the producer's
      # silence while the spec said it refused. Two behaviours in adjacent lines,
      # one of them unreachable.
      #
      # It refuses now, on every token, and the corpus pays nothing for it:
      # measured over all six committed snapshots, 948 of 948 untraced and
      # chain-absent rows carry a `reason`, so not one artifact moves.
      let why = t{"reason"}.getStr
      if why.len == 0:
        raise newException(ValueError,
          RuleReasonRequired &
          "transaction " & shortHash(txHash) & " in block " & $height & " of " & snapPath &
          " has outcome '" & outcome & "' and carries no `reason`. " &
          ruleStatement("S5-REASON-REQUIRED") &
          " A generic sentence written here would be this pipeline's words over " &
          "the producer's silence, and 'absent with no explanation' is " &
          "indistinguishable from a failed fetch.")
      # ── AN UNTRACED ROW MAY NAME NO CONTAINER-BEARING EXECUTION AT ALL ────
      #
      # `tracedAt` is -1 when EVERY execution states its own `reason`. On a
      # traced row that is refused above, because S5-EXECUTIONS-ONE-TRACED says
      # a row carrying a container must leave exactly one entry reasonless. On
      # an UNTRACED row it is contract-valid and says something true: §5.2b
      # marks `executions[].reason` optional, the rule constrains only the
      # traced case, and a row with no container has no execution its container
      # belongs to. A producer is entitled to write it.
      #
      # So THERE IS NO `et` TO BUILD, and the rule stated below the loop needs
      # no special case to cover it: with `tracedAt` at -1 no `k` equals it, so
      # every entry is an "other" entry and publishes as `absent` with THAT
      # PRODUCER'S OWN sentence — Static-Site-Architecture.md §2.3a's
      # vocabulary, not a new state, and not a selector the reader named.
      #
      # This line used to run unconditionally and index `execSelectors[-1]`,
      # which raises IndexDefect. A Defect is not a CatchableError: it escapes
      # every `except CatchableError` between here and the CLI and TERMINATES
      # the process, so a contract-valid snapshot killed the reader instead of
      # being refused by name — or, as here, published.
      #
      # WHAT THIS DELIBERATELY DOES NOT DO is spread the row's own `reason` or
      # its `refusalReason` across the rows. Both are statements about the ROW,
      # and the mapping from a row fact onto an execution row is the entry the
      # producer left reasonless; where the producer named none, deciding that
      # the row's refusal is true of each execution separately would be the
      # reader making a claim the producer did not. Every entry already carries
      # the producer's own sentence, so nothing is left unexplained, and the
      # per-reason tally is unaffected because it is counted once per row where
      # the member is validated, above.
      if tracedAt >= 0:
        et = ExecTrace(selector: execSelectors[tracedAt], availability: taAbsent,
          reason: why, refusalReason: rr, bytes: 0, reconstructed: false,
          hasValidation: false, validation: ValidationSummary())

    # ── THE OVERLAY CARRIES ONE ROW PER EXECUTION THE PRODUCER NAMED ────────
    #
    # `et` above is the row for the execution the container belongs to — the one
    # entry without a `reason` of its own. Every OTHER entry is an execution this
    # capture did not trace and said why, so it publishes as `absent` with the
    # producer's own sentence, which is Static-Site-Architecture.md §2.3a's
    # vocabulary and not a new state.
    #
    # An UNTRACED row may leave no entry reasonless at all, and then `tracedAt`
    # is -1, no `k` matches it, and every row comes from the producer's own
    # `execSelectors[k]` / `execReasons[k]` — the all-absent overlay. See the
    # guard on `et` above for why that shape is contract-valid.
    #
    # THE ONE-EXECUTION SHAPE IS PRESERVED EXACTLY. §2.3b's overlay admits two
    # shapes — `singleTrace` for a transaction with one execution and `executions`
    # for one with several — and both have been contract-valid since the overlay
    # existed. A row with one execution therefore publishes the object it always
    # published, byte for byte; the list shape appears only where the producer
    # named more than one, which is the difference between carrying a producer's
    # list and always emitting more than one row.
    # ── AND THE ROW'S OWN MEMBER REACHES ITS ONLY EXECUTION ─────────────────
    #
    # SPREADING A ROW FACT ACROSS N EXECUTIONS IS A CLAIM THE PRODUCER DID NOT
    # MAKE; ATTRIBUTING IT TO THE ROW'S ONLY ONE IS THE SAME SENTENCE. The
    # paragraph above is right that a reader must not decide the row's refusal
    # is separately true of each of several executions. Where the producer named
    # exactly ONE, there is nothing to decide: "this row was refused for reason
    # R" and "this execution was refused for reason R" are the same statement
    # about the same thing, and withholding the member does not make the reader
    # more careful — it makes the one surface that needs it blind.
    #
    # MEASURED, BECAUSE THIS IS THE WHOLE OF THE DEFECT. The Ethereum producer
    # states its sentence ON its single execution, which leaves no entry
    # reasonless and puts `tracedAt` at -1 — contract-valid, and the branch
    # above therefore built no `et`. So all 207 untraced rows of the published
    # block reached the client with `availability: "absent"`, a reason, and NO
    # `refusalReason`: the member was in the snapshot, validated against the
    # closed set, counted in `counts.refusals["not-attempted"] = 207`, and then
    # dropped in transit one hop before the badge that needed it. The page said
    # `Not observable` 207 times about ordinary public transactions whose bodies
    # are in the committed input set, because the only evidence that it was
    # merely not attempted never left this proc.
    #
    # THE GUARD IS `execSelectors.len == 1`, not the outcome. A multi-execution
    # row keeps the old discipline exactly: `own` is empty, nothing is spread,
    # and `absenceKind` reads empty as "claim nothing about durability". A
    # chain-absent row also keeps it, for free — `S5-REFUSALREASON-FORBIDDEN`
    # means `rr` is empty there, so an Aztec private half still publishes no
    # member and is still worded `Not observable`, which for it is true.
    let ownRefusal =
      (if execSelectors.len == 1 and tracedAt < 0: rowRefusal else: "")
    var etRows: seq[ExecTrace]
    for k in 0 ..< execSelectors.len:
      if k == tracedAt: etRows.add et
      else: etRows.add ExecTrace(selector: execSelectors[k], availability: taAbsent,
        reason: execReasons[k], refusalReason: ownRefusal, bytes: 0,
        reconstructed: false,
        hasValidation: false, validation: ValidationSummary())
    let overlay =
      if etRows.len == 1:
        TraceSelection(chain: chain, tx: txHash, executions: @[],
                       hasSingle: true, singleTrace: etRows[0])
      else:
        TraceSelection(chain: chain, tx: txHash, executions: etRows,
                       hasSingle: false)
    let recordNode = overlay.toJson
    if servedFacts != nil: recordNode.addReplay(servedFacts, factsNode)
    let record = (tx: txHash, node: recordNode,
                  edges: (if txWithheld.len > 0: newSeq[CodeEdge]() else: codeEdges),
                  factsBlock: servedBlock(servedFacts), nowIn: blockHash, trace: traceAt)
    if txHash in traceRecordAt: traceRecords[traceRecordAt[txHash]] = record  # the last row wins
    else:
      traceRecordAt[txHash] = traceRecords.len
      traceRecords.add record

    for r in roles: participate(r.address, height, txHash)
    # THE TARGET PARTICIPATES TOO. The transactions table links `To / target` to
    # the target's address page, and with roles alone that page was never
    # written: the first Ethereum build published 60 links to addresses with no
    # page, the USDT contract (the transfer's own target) among them, and
    # `check-assets` A1 refused the tree. A creation states no target, and
    # `participate` drops the empty string.
    participate(payloadTarget, height, txHash)

  # EVERY HISTORY ADDRESS IS ONE A ROW PAGES (S5-ADDRESS-HISTORY-BELOW-WINDOW).
  # Checked here because the rows' addresses are only known once the loop above
  # has walked them, and before `current.json` moves, so a refusal publishes
  # nothing. Compared by exact spelling: a history address spelled differently
  # from the rows (an EIP-55 mixed-case one against lowercase rows on a hex
  # chain) would otherwise lose its history without a word.
  for address in historyNamed:
    if address notin addrTxsByHeight:
      raise newException(ValueError,
        RuleAddressHistory & "`addressHistory` in " & snapPath & " names address " &
        address & ", which no row of the published window pages, so its history " &
        "would have no page. " & ruleStatement("S5-ADDRESS-HISTORY-BELOW-WINDOW"))

  # ---- registry row, now that the published set is known -------------------
  # See the block above where `reg` was read and the incumbent pin checked. The
  # WRITE waits until here because `recorders` describes the containers this
  # ingest actually published, and that set is not known until the loop that
  # publishes them has run.
  #
  # THE DEFAULT PIN IS IN THE INVENTORY WHETHER OR NOT A CONTAINER USED IT. A
  # chain whose every container names a newer recorder still addresses its
  # older, recorder-less rows under the default, so a list that dropped it would
  # be describing a smaller tree than the one on disk.
  recorderInventory[rRef.build] = rRef
  var inventoryBuilds: seq[string]
  for b in recorderInventory.keys: inventoryBuilds.add b
  inventoryBuilds.sort()
  var recordersNode = newJArray()
  for b in inventoryBuilds:
    let r = recorderInventory[b]
    recordersNode.add %*{"id": r.id, "build": r.build, "version": r.version}
  # `identifierEncoding` IS PUBLISHED HERE AND IS THE SAME VALUE THIS PRODUCER
  # DERIVED ITS SHARD PATHS FROM — see `let identifierEncoding` at the top of
  # this proc, which says why it is one variable and not two.
  #
  # It states which encoding this chain writes its identifiers in, per kind of
  # identifier, drawn from a closed set — `contract/identifier_encoding.nim`,
  # over the shared `tools/chain/identifier-encodings.json`. Configuration.md
  # §2.1 is the schema and §2.2 the additive rule that makes writing it safe.
  #
  # WHAT A CONSUMER DOES WITH IT. Shard derivation takes it: the validator reads
  # this row back and recomputes the paths below from it, and the client pins it
  # on its session and recomputes the same paths in a browser, which is what
  # makes Search-And-Routing.md §5's "two requests to resolve any hash on any
  # chain" true for a chain that is not hex.
  #
  # TWO SITES STILL DERIVE FROM THE STRING AND ARE LATER STEPS. The hash index
  # (`contract/hashshard.nim`) parses hex pairs and lowercases unconditionally,
  # and it is a published self-describing wire format — so widening it is a
  # migration of every published shard plus a compatibility window
  # (Publishing-And-Caching.md §6.1, §6.2) and must land on its own. The capture
  # tooling filters published directory entries on a literal `0x`; it enumerates
  # the tree the index keys, so it follows the index.
  #
  # `hex` is MEASURED for this chain, not assumed — see `hexIdentifierEncoding`.
  let row = %*{
    "recorder": {"id": rRef.id, "build": rRef.build, "version": rRef.version},
    "recorders": recordersNode,
    "profile": {"name": pRef.name, "hash": pRef.hash},
    "traceSchema": traceSchema,
    "identifierEncoding": identifierEncoding.identifierEncodingNode()}

  # ---- THE CHAIN PROFILE, BESIDE THE ENCODING AND FOR ITS REASONS -----------
  #
  # Three more per-chain facts that consumers ask for and that this producer is
  # the only thing in a position to state: where this chain's prestate boundary
  # is and what KIND of boundary it is (Chain-Support-Matrix.md §1.3), which
  # quantity sequences its transactions (Static-Site-Architecture.md §2.3's
  # ordering union), and which executable format its recordings are written
  # against. All three sit here rather than in `snapshot.json` because all three
  # are facts about the CHAIN and not about a row: §5.2b's census of a
  # transaction row has nowhere to put them, and a row that carried them would
  # be restating one chain-wide answer once per transaction.
  #
  # EVERY ONE IS MEASURED FROM THIS CAPTURE. The boundary is the window's own
  # `replayableFrom`; its kind follows from whether that boundary coincides with
  # the node's moving finalized pointer (`reachFromWindow` states the rule); the
  # ordering kind is the kind of the rows this run published, collected as they
  # were written; the executable format is the one the capture DECLARED in
  # `provenance.vm`, or, where it declared none, the one the listings published
  # above agree on. Nothing here is keyed by a chain name and nothing is a
  # constant — the reader states no fact about any chain on a producer's behalf
  # (Data-Contract.md §5.3). A DECLARATION IS NOT AN EXCEPTION TO THAT: the
  # producer stated it, this reader only carries it, and a capture that states
  # nothing publishes nothing.
  #
  # ALL THREE ARE ADDITIVE (Configuration.md §2.2). A capture short of the
  # inputs publishes a row short of the member, and a consumer built before the
  # member existed reads a row carrying it and answers identically.
  var profile = ChainProfile(reach: reachFromWindow(hasBoundary,
                                                    replayableFromAt, finalizedAt),
                             verification: declaredVerification)
  if hasBoundary:
    profile.floor = ChainHistoryFloor(stated: true, height: replayableFromAt,
      # The producer's own words, and they state the MEASUREMENT rather than a
      # cause: what this capture observed is that the node served prestate from
      # here and not below, which is what a visitor meeting the refusal needs to
      # know. Why the node draws the line there is a fact about the node.
      reason:
        if declaredReachReason.len > 0: declaredReachReason
        else: "prestate was obtainable from " & $replayableFromAt &
          " upward when this generation was captured, and not below it")
  # ONE KIND, OR NOTHING IS DECLARED. A chain that published rows of two
  # ordering kinds has no single answer to "which quantity sequences this
  # chain", and declaring whichever was seen last would be exactly the inference
  # from one sample the declaration exists to remove. An ingest that published no
  # row at all has nothing to declare either.
  for k in TxOrderKind:
    if orderKinds == {k}:
      profile.ordering = ChainOrdering(state: dsDeclared, kind: k, token: $k)
  # THE INSTRUCTION SET HAS TWO ROUTES NOW, AND THE DECLARATION WINS.
  #
  # `provenance.vm` is a statement about the CHAIN, which is what this member
  # is. A listing's `isa` is a statement about one RECORDING, lifted to the
  # chain only because every listing agreed — so where a producer has declared
  # the chain's format, that declaration is the better-typed of the two answers
  # and the listings are the fallback.
  #
  # AND WHERE BOTH ARE PRESENT AND THEY DISAGREE, PUBLISHING THE DECLARATION IS
  # WHAT MAKES THE DISAGREEMENT LOUD. The validator reads this row back out of
  # the tree it is validating and reports a listing whose `isa` contradicts it,
  # naming both tokens. Declaring nothing instead would silence that check
  # rather than satisfy it: it only fires on a row that declares something, so a
  # contradiction would publish a tree with no `vm` and no finding either.
  #
  # …AND THE ONE-OR-NOTHING RULE IS UNCHANGED FOR THE LISTINGS, for its own
  # reason: two listings that disagree leave the chain with no single identity,
  # and a table selected by the wrong one would name the wrong instructions
  # confidently. A capture that declares no format and publishes no listing
  # declares nothing at all, which is the honest answer and not a default.
  profile.identity = declaredIdentity
  if declaredVm.stated:
    profile.vm = declaredVm
  elif isaTokens.len == 1:
    profile.vm = ChainVmIdentity(stated: true, instructionSet: isaTokens[0])

  # EVERY TRACE IS AT THE ADDRESS ITS POINTERS GIVE, as a reader will derive it. A
  # trace is addressed under the display decision its transaction's `/src` pointers
  # stated when it was written. Two things can move that answer before the tree is
  # read: a later transaction of the same capture publishing a different bundle for
  # one of its classes, and the registry row this ingest now writes, whose recorder
  # and instruction set decide whether the source-display rule judges the chain for
  # every reader. So every decision is computed again here, from the final pointers
  # and under the published row's scope, and a trace whose address would not be
  # found is refused before the chain's pointer moves (Trace-Artifacts.md §2.1a).
  let publishedJudged = sourceDisplayInScope(chain, rRef.id,
    (if profile.vm.stated: @[profile.vm.instructionSet] else: @[]))
  for d in decisionOfTrace:
    let now = cfg.publishedDecisionId(chain, d.edges, publishedJudged)
    if now != d.id:
      raise newException(ValueError,
        "the trace of transaction " & d.tx & " in " & snapPath & " was addressed " &
        "under display decision " & d.id & ", and the published source pointers " &
        "and registry row now give " & now & ": either a later transaction of this " &
        "capture published a different source bundle for one of its classes, or " &
        "the chain's published instruction set brings it under the source-display " &
        "rule the capture did not declare. Its trace would not be found at the " &
        "address a reader derives (Trace-Artifacts.md §2.1a).")
  row.mergeChainProfile(profile)
  reg["chains"][chain] = row
  cfg.writeJson(regRel, reg)

  # ---- the trace records ---------------------------------------------------
  # Written here, after the last source pointer and before the state entries, which name the
  # version of a record that has one of its own (Static-Site-Architecture §2.3b).
  #
  # `sourceDecision` IS THE DECISION THE TRANSACTION'S PAGES WERE RENDERED UNDER, so a class
  # that gets another bundle, or loses its own, changes the record of every transaction that
  # ran it, and those pages are written again. No reader decides by it: they read the pointers.
  let tsv = cfg.baseTraceSelection(chain)
  let noClass = deriveDisplayDecisionId(newSeq[DisplayDecisionPair]())
  let ownVersions = cfg.baseTraceVersions(listedByBase)
  var decisions = initTable[string, string]()
  var tracesKept: seq[KeptTrace]
  var ownInBase: Table[string, seq[string]]
  var ownInBaseRead = false
  proc sourceDecisionOf(edges: seq[CodeEdge]): string =
    ## As a record states it: "" when no source is admitted.
    var key = ""
    for e in edges: key.add e.codeHash & "\n"
    if key.len == 0: return ""
    if key notin decisions:
      decisions[key] = cfg.publishedDecisionId(chain, edges, publishedJudged)
    if decisions[key] != noClass: result = decisions[key]
  proc publishedRecord(tx: string, trace: TraceAt, decision: string): tuple[version: string, node: JsonNode] =
    ## The base's record of the trace it holds at `trace`; `node` is nil when none fits. The
    ## one its generation reads comes first, then every other: a transaction that left the
    ## chain and came back is in no list, and a source decision can go back to an older one.
    let key = txStateKey(identifierEncoding, tx)
    let withheld = tx in stateOfTx and stateOfTx[tx]{"sourceWithheld"}.getStr.len > 0
    proc at(version: string): JsonNode =
      ## The record at `version` when it fits, and when a reader, who takes the contracts from
      ## that record, comes to the same source decision and so to the same address.
      let node = cfg.baseJson(traceSelectionPath(chain, version, tx, identifierEncoding))
      if not fitsTrace(node, trace.recorder, trace.build, decision): return nil
      var edges: seq[CodeEdge]
      if not withheld:
        let facts = cfg.baseJson(txFactsPath(chain, tx, identifierEncoding)).withReplay(node)
        for e in facts{"codeEdges"}.getElems: edges.add CodeEdge(codeHash: e{"codeHash"}.getStr)
      if sourceDecisionOf(edges) == decision: result = node
    for version in deduplicate(@[ownVersions.getOrDefault(key, tsv), tsv]):
      result = (version, at(version))
      if result.node != nil: return
    if not ownInBaseRead:
      ownInBase = cfg.baseTraceRecords(chain)
      ownInBaseRead = true
    for version in ownInBase.getOrDefault(key):
      result = (version, at(version))
      if result.node != nil: return
  for r in traceRecords:
    let decision = sourceDecisionOf(r.edges)
    if decision.len > 0: r.node["sourceDecision"] = %decision
    # A TRANSACTION CAN BE RECORDED AGAIN WITH OTHER BYTES, in another block after a
    # reorganisation above all. The address of a trace names the transaction, its recorder and
    # the source decision, not the block, and a published object is never rewritten: the
    # publisher would refuse this run and every later one. So for each such transaction, for
    # whatever reason, the published trace stays, with the record that belongs to it
    # (Static-Site-Architecture §2.3b), and the result names it. Where the base holds no
    # record that fits, nothing is kept: the publisher refuses, as it does without a base.
    var recordedIn = r.nowIn
    if r.trace.dir.len > 0 and cfg.baseDir.len > 0 and dirExists(cfg.baseDir / r.trace.dir):
      let published = publishedRecord(r.tx, r.trace, decision)
      if published.node != nil:
        let was = recordedBlock(published.node, r.factsBlock)
        let changed = cfg.changesPublished(r.trace.dir)
        if changed.len > 0:
          if r.tx notin stateOfTx:
            raise newException(ValueError, "transaction " & r.tx & " has a published trace and no state " &
              "entry that could name its record")
          removeDir(cfg.outDir / r.trace.dir)
          if published.version != tsv: stateOfTx[r.tx]["traceVersion"] = %published.version
          tracesKept.add KeptTrace(tx: r.tx, reason: (
            if "trace.ct" notin changed: "the same recording, with other files beside it: " & changed.join(", ")
            elif was.len == 0: "recorded again with other bytes, in a block the facts do not name"
            elif was != r.nowIn: "recorded again in another block, with other bytes"
            else: "recorded again in the same block, with other bytes"))
          continue
        recordedIn = was           # the same bytes: the published recording
    r.node.addRecordedBlock(r.factsBlock, recordedIn)
    let bytes = r.node.pretty & "\n"
    let state = stateOfTx.getOrDefault(r.tx)
    var version = ownVersions.getOrDefault(txStateKey(identifierEncoding, r.tx), tsv)
    let rel = traceSelectionPath(chain, version, r.tx, identifierEncoding)
    # A PUBLISHED RECORD IS NEVER REWRITTEN. The base holds every record it ever published,
    # those of transactions a reorganisation has taken away in the meantime included. And a
    # record that adds to the facts always has its own version, so a reader of the state
    # entries alone knows which facts are not the whole of it (`ownTraceVersions`).
    let changed = cfg.baseDir.len > 0 and fileExists(cfg.baseDir / rel) and not cfg.sameInBase(rel, bytes)
    if changed or (version == tsv and addsReplay(r.node)): version = ownVersionOf(bytes)
    if version != tsv:
      if state == nil:
        raise newException(ValueError, "transaction " & r.tx & " has a trace record and no state " &
          "entry that could name its version")
      state["traceVersion"] = %version
    cfg.writeBytes(traceSelectionPath(chain, version, r.tx, identifierEncoding), bytes)

  # ---- address history -----------------------------------------------------
  addrOrder.sort()
  var addrRels: seq[string]
  for address in addrOrder:
    var heights: seq[int]
    for h in addrTxsByHeight[address].keys: heights.add h
    heights.sort(SortOrder.Descending)
    var segRels: seq[string]
    for h in heights:
      segRels.add cfg.writeAddressSegment(chain, address,
        %*{"chain": chain, "address": address, "fromBlock": h, "toBlock": h,
           "transactions": addrTxsByHeight[address][h]}, identifierEncoding)
    # THE CHAIN'S OWN HISTORY BELOW THE WINDOW, when the producer carried it
    # (`addressHistory`, §5.3). One segment, listed LAST because it is the
    # oldest, holding no `transactions` — none of these has a container here —
    # and the entries as `untraced`, so the page can say what they are rather
    # than render them as rows that open nothing. Absent: nothing changes.
    if address in historyByAddress:
      let seg = historyByAddress[address]
      var obj = %*{"chain": chain, "address": address}
      for k, v in seg: obj[k] = v
      segRels.add cfg.writeAddressSegment(chain, address, obj, identifierEncoding)
    let rel = addressIndexPath(chain, gen, address, identifierEncoding)
    var segArray = newJArray()
    for s in segRels: segArray.add %s
    # Carried forward while the address is untouched (M4): the root lists the
    # base's path when the index is byte-identical.
    addrRels.add cfg.writeGenShard(baseShards, rel,
      %*{"chain": chain, "address": address, "segments": segArray})

  # ---- generation-scoped derived maps --------------------------------------
  # PER EPOCH OF `EpochBlocks` HEIGHTS (M1), each carried forward by path when
  # identical to the base generation's. Readers iterate `maps.height` and
  # `maps.blocks`, so how many shards there are is not a reader-visible change.
  var heightRels, blocksRels: seq[string]
  var byEpoch = initOrderedTable[int, seq[int]]()     # epoch -> indices into blockRows
  for i, b in blockRows: byEpoch.mgetOrPut(epochOf(b.height), @[]).add i
  for e, idxs in byEpoch:
    var heightsNode = newJObject()
    var hashes: seq[string]
    for i in idxs:
      heightsNode[$blockRows[i].height] = %blockRows[i].hash
      hashes.add blockRows[i].hash
    heightRels.add cfg.writeGenShard(baseShards, heightShardPath(chain, gen, e),
      %*{"chain": chain, "epoch": e, "heights": heightsNode})
    blocksRels.add cfg.writeGenShard(baseShards, blockIndexShardPath(chain, gen, e),
      %*{"chain": chain, "epoch": e, "blocks": hashes})

  # THE SAME FILTER AS THE WRITE LOOP, and it has to be: this list names the
  # txstate objects the generation root points at, and a name here for a file the
  # transaction loop skipped is a root that points at nothing. The loop filled
  # `txStateByEpoch` only for rows inside the window, so every shard written here
  # holds exactly the rows it wrote.
  var txstateRels: seq[string]
  for rel, node in txStateLegacy:
    cfg.writeJson(rel, node)
    txstateRels.add rel
  var stateEpochs: seq[int]
  for e in txStateByEpoch.keys: stateEpochs.add e
  stateEpochs.sort()
  for e in stateEpochs:
    txstateRels.add cfg.writeGenShard(baseShards, txStateShardPath(chain, gen, e),
      %*{"chain": chain, "epoch": e, "states": txStateByEpoch[e]})

  # ---- summary, carrying the provenance ------------------------------------
  # THE PROVENANCE IS PUBLISHED DATA, not a template decision. Every page of this
  # chain renders its banner from here, so "is what I am looking at real?" is
  # answered by the tree rather than by which template happened to be used.
  # THE ARRIVAL-DENSITY NUMBERS ARE STILL MEASURED, AND THEY ARE NO LONGER PROSE.
  #
  # `longestRunWithoutTx` and `mostRecentTxBlock` below were computed for a
  # sentence the banner used to carry, and the reason they are measured rather
  # than averaged is worth keeping where they are: the obvious thing to publish
  # is a RATE — "one transaction per N blocks against an M-block window" — and it
  # would have been wrong on the first mainnet capture in the confident
  # direction. That capture found 20 transactions in 400 blocks, which as a rate
  # predicts roughly one catch per 25-block window; it caught none, because the
  # arrivals are BURSTY (18 of the 20 inside a 53-block span, then nothing for
  # 309 blocks). They stay in `summary.json`, where a consumer that wants them
  # can read them without a page having to narrate them.
  var txHeights: seq[int]
  for t in snap["transactions"]: txHeights.add t["blockNumber"].getInt
  txHeights.sort()
  let mostRecentTxBlock = if txHeights.len > 0: txHeights[^1] else: 0
  var largestGap = 0
  for i in 1 ..< txHeights.len:
    largestGap = max(largestGap, txHeights[i] - txHeights[i - 1])

  # HOW FAR THE NEWEST TRANSACTION SAT FROM THE WINDOW IT MISSED — and the arithmetic
  # only means that when it is actually below it.
  #

  # The label a reader sees on the banner and on the home page's chain strip.
  # The capture supplies it; this is a fallback for a snapshot that named none,
  # and it deliberately does NOT try to prettify the slug beyond saying the data
  # is real — an invented display name is a claim nobody measured.
  #
  # READ ONCE, WITH THE SAFE SUBSCRIPT, and that is not a style preference. This was
  # `if prov{"label"}.getStr.len > 0: prov["label"].getStr`, which cannot raise — but it
  # spells an unguarded `prov["label"]` in the source, and the spec-coverage check
  # (`tools/chain/snapshot-contract-selftest.mjs`) reads the ACCESS FORM as the statement
  # of whether a member is required, because that is what it means to `std/json`. A
  # bracket that is safe only because of a test three tokens to its left is a bracket that
  # says "required" to every reader, human or mechanical, that does not re-derive the
  # guard. One binding says the true thing once.
  let capturedLabel = prov{"label"}.getStr
  let provLabel =
    if capturedLabel.len > 0: capturedLabel
    else: "Real chain data"

  let summaryRel = "d" / chain / "g" / gen / "summary.json"

  # ── WHAT THIS DATA IS, IN THREE FACTS AND NOTHING ELSE ─────────────────────
  #
  # A user read the previous version and asked for exactly this: say the data is
  # real, say it is limited to a preliminary export, and cite the timespan that
  # is covered. The word in the request was "just" — a section to SHRINK, not to
  # rewrite at the same length — so what follows is one pair of short sentences
  # and no arms.
  #
  # WHAT WENT, AND WHERE IT WENT INSTEAD. Four generated paragraphs: a capture
  # date, a per-outcome middle clause (how many were re-run, or how many the
  # runtime refused "because of a fault on our side", or that none was reached in
  # time), a curated clause naming the published window and the watch it was
  # chosen out of, and a pruning sentence naming the finalized boundary. Every
  # one of them was true. None of them is what a visitor arrives asking, and the
  # last three restate — with different numbers — what the block list, the
  # transaction list and each transaction's own page already say at the point the
  # reader meets them. The facts stay published beside this in `summary.json`
  # (`capturedAt`, `tracesPublished`, `publishedWindow`, `observedBlocks`,
  # `observedTransactions`, `finalizedAtCapture`, `longestRunWithoutTx`), which is
  # where a consumer that wants them should read them.
  #
  # THERE IS NO SCOPE BRANCH AND NO OUTCOME BRANCH ANY MORE. A reader's question
  # is the same whichever way this build was configured, and the two arms this
  # module used to carry are the mechanism by which a page came to describe a
  # chain in numbers that disagreed with the counts above them. One expression
  # over the published set answers for every scope: a curated build states a
  # narrower span than a full one because it publishes less, not because a second
  # arm was written to say so.
  #
  # WHAT "REAL" IS ALLOWED TO MEAN HERE. Taken from the live network — that, and
  # deliberately not a word more. It does not claim the export is complete (it is
  # not: this says so), and it does not claim a transaction can be read against
  # its sources.
  #
  # THE PARENTHETICAL THAT USED TO JUSTIFY THE SECOND HALF IS NOW FALSE, and it
  # is removed rather than edited: it read "it cannot: every published recording
  # is at instruction level". One is not. Testnet 0x20ed5b91… positions 86 of its
  # 108 steps against a proved FeeJuice artifact and opens on real Noir
  # (CHAIN-CAPTURE.md §6.5). The RULE is unchanged and is if anything better
  # founded now — silence here is right precisely because source is the exception
  # and not the rule, so a banner sentence about it would generalise one
  # transaction to a chain. What changed is that the silence can no longer be
  # defended by saying there is nothing to be silent about. Where a transaction
  # does resolve, the place that says so is that transaction's own row and its
  # own page, which is where a reader meets the claim they can check.
  #
  # A sentence that implied either would be the confident-but-wrong answer this
  # site exists to avoid. The chain's own name is not repeated because the label
  # beside this — `provLabel`, "Real Aztec mainnet data" — is always rendered
  # with it: the chip on a list page, the `Data` row on a transaction and in the
  # debugger, and the prefix of this very paragraph on the chain overview.
  #
  # THE SPAN IS THE PUBLISHED SLICE'S, MEASURED OVER `blockRows`. `capturedAt` is
  # one instant at one end of a watch and was the only date this section used to
  # carry, which told a reader when the reading stopped and nothing about what
  # period the data covers. The ends come from the timestamps the blocks
  # themselves carry, so the sentence and the `Blocks` stat above it are two
  # views of ONE set rather than two facts about two.
  #
  # THIS WAS `snap["blocks"]` FOR ONE COMMIT AND IT WAS THE WRONG SET. The
  # reasoning for it — the subject of "preliminary export" is the export, so
  # quote the export's own ends — is coherent and it loses to the reader:
  # "covered" is covered by what is in front of them. On `/aztec` that is 170
  # blocks, and a span belonging to the 1563 the snapshot enumerated overstates
  # it nearly tenfold while naming days the reader cannot browse to. "Preliminary
  # export" already says this is a slice; the dates have to say WHICH slice or
  # they say nothing anyone can act on.
  #
  # It is also, more seriously, the disagreement this whole change deleted,
  # re-entering through the back door. The curated and uncurated arms existed
  # because a claim about the published set is false of the enumerated set and
  # the reverse, and that is exactly what a span over the enumerated set printed
  # above a count of the curated one is. `curationWindow` narrows to a contiguous
  # height range and `blockRows` is narrowed to it in place, so measuring the
  # rows costs nothing and cannot drift from what the page lists.
  #
  # AND IT IS MEASURED UNCONDITIONALLY, WITH NO SCOPE TEST. Under `isFull` the
  # narrowing is a no-op and these rows ARE the enumerated set, so one expression
  # gives both answers. A `if cfg.scope == isCurated` here to pick which set to
  # measure would be a third arm of precisely the kind just removed.
  #
  # min/max over the rows rather than the first and last of them: `blockRows` is
  # sorted by HEIGHT, and height is not time on a chain that ever reorged.
  var firstBlockAt, lastBlockAt = int64(0)
  for b in blockRows:
    if b.time <= 0: continue
    if firstBlockAt == 0 or b.time < firstBlockAt: firstBlockAt = b.time
    if b.time > lastBlockAt: lastBlockAt = b.time
  # A snapshot whose blocks carry no readable time gets no span rather than an
  # invented one — the same rule `readableDate` follows for a date it cannot
  # parse. The claim that survives is the one that needs no clock.
  # The counts as JSON, in the shared file's order so two summaries line up in a
  # diff, and zero-filled because `refusalReasonCounts` was seeded from the whole
  # set before the loop ran.
  proc refusalReasonsJsonCounts(t: Table[string, int]): JsonNode =
    result = newJObject()
    for id in refusalReasonIds(): result[id] = %t.getOrDefault(id, 0)
  var refusalTotal = 0
  for id in refusalReasonIds(): refusalTotal += refusalReasonCounts.getOrDefault(id, 0)

  let provDetail =
    if lastBlockAt > 0:
      "Blocks and transactions taken from the live network. This is a " &
      "preliminary export covering " & readableSpan(firstBlockAt, lastBlockAt) & "."
    else:
      "Blocks and transactions taken from the live network. This is a " &
      "preliminary export."

  var summaryNode = %*{
    "chain": chain, "generation": gen,
    "counters": {"blocks": blockRows.len, "transactions": txCount},
    "coverageMode": "selective",
    # ── STALENESS IS MEASURED NOW, AND IT USED TO BE THE LITERAL `false` ────
    #
    # `pages/chains.nim` renders this as a GREEN `At tip` badge when false and
    # an amber `Behind tip` when true, so the literal published "At tip" about
    # every chain this reader has ever produced, for ever, whatever it held.
    #
    # It was false on the page the moment a second chain arrived. Measured on
    # the Ethereum mainnet capture: the published head is block 26,083,328 and
    # the node's own tip at capture was 26,147,203 — the export is 63,875
    # blocks behind the tip the capture ITSELF observed, and the chain list
    # said `At tip` in green two columns from a provenance sentence reading
    # "a preliminary export covering 29 September 2026". Two adjacent facts on
    # one page, disagreeing, with the confident one wrong.
    #
    # THE EVIDENCE WAS ALREADY IN THIS OBJECT. `tipAtCapture` is published
    # forty lines down from here, off the same `tipAt` binding this now reads;
    # the honest answer was derivable from a sibling field of the very literal
    # that denied it. Nothing needed to be captured, asked for or added.
    #
    # THE HEAD IS THE CAPTURE'S, NOT THE PUBLISHED SET'S, and the difference is
    # not academic — see `capturedHead` for why, and for the measurement that
    # made it so. Taking it after the curated window narrows the set reported
    # `Behind tip` for `aztec` and `aztec-testnet`, two captures that reached
    # the tip and simply publish less than they enumerated.
    #
    # MEASURED BLAST RADIUS, both ways, over the four chains this tree
    # publishes: `aztec` 70183 vs tip 70183, `aztec-testnet` 67058 vs 67058 and
    # `aztec-testnet-frames` 69361 vs 69361 all stay `At tip`; the synthetic
    # demo chain is not produced by this reader and does not move either. The
    # one chain that flips is `ethereum-mainnet` — enumerated head 26,083,328
    # against a node tip of 26,147,203 — which is the chain the claim was false
    # about. The first attempt at this line compared the PUBLISHED head and
    # flipped three of the four; the export is what caught it.
    "stale": capturedHead >= 0 and capturedHead < tipAt,
    "provenance": {
      "kind": "live-capture",
      "label": provLabel,
      # ── FOUR SAFE ACCESSORS, AND THE REASON IS A REPRODUCED CRASH ──────────
      #
      # These were four unguarded `prov["…"]`. In Nim's `std/json`, `JsonNode.[]`
      # with an absent string key RAISES `KeyError` — it does not return null —
      # so all four were mandatory members of a shape whose own spec
      # (Data-Contract.md §5.2) names none of them.
      #
      # Reproduced 2026-09-12 against the snapshot the real follower wrote
      # against Aztec MAINNET (`blocktracer-follow-chain`, node 5.2.0, 403
      # blocks, `<build-dir>/bt-ingest/accidental-400block`):
      #
      #     blocktracer-chain-ingest --snapshot … --out …
      #     { "ok": false, "error": "key not found: l1ChainId",
      #       "errorType": "KeyError" }   exit 1
      #
      # AND THE PRODUCER DOES WRITE THE KEY, which is what made this invisible.
      # `follow-chain.mjs` and `ingest-range.mjs` both set `l1ChainId:
      # nodeInfo.l1ChainId` — and `JSON.stringify` DROPS a key whose value is
      # `undefined`, so a node whose `getNodeInfo` omits the field produces a
      # snapshot with no such member while the producer source says otherwise.
      # In the same object literal `rollupAddress` carries `?? ''` and
      # `l1ChainId`, `nodeVersion` and `rollupVersion` did not, so it is a
      # node-response asymmetry rather than a network one. The producers now
      # carry the fallback too; this side stops the reader being the place a
      # missing optional member becomes a crash.
      #
      # The committed testnet fixtures all carry `l1ChainId: 11155111`, so the
      # whole test suite and every fixture were blind to it — the mainnet path
      # was the only one that omitted it. `tests/tchainsnapshot.nim` now drives
      # the captured mainnet snapshot through `ingestSnapshot`.
      #
      # `provOrNull` AND NOT A BARE `prov{"…"}`, which would trade a KeyError for a
      # segfault. `prov{key}` returns a **nil** `JsonNode` for an absent key, and
      # `std/json`'s `toUgly` dispatches on `node.kind` with no nil guard — so a
      # nil child crashes at serialisation instead of at the read. `provOrNull`
      # turns absence into an explicit JSON `null`, which is the honest answer:
      # the capture did not record it. The safe-subscript idiom itself is the
      # file's own — `prov{"label"}`, `prov{"runtimeCommit"}`, `snap{"format"}`.
      # NO "endpoint": the node URL is never published (Chain-Data-Ingestion §4.9); a capture
      # may still carry one, and it stops here. The node is published as `replayNode` on rows.
      "capturedAt": provOrNull("capturedAt"),
      "nodeVersion": provOrNull("nodeVersion"),
      "l1ChainId": provOrNull("l1ChainId"),
      "tipAtCapture": tipAt,
      "finalizedAtCapture": finalizedAt,
      "replayableWindowBlocks": win["blocks"],
      "tracesPublished": withTrace,
      "tracesAtSourceLevel": withSourceLevel,
      "mostRecentTxBlock": mostRecentTxBlock,
      "longestRunWithoutTx": largestGap,
      # THE SCOPE AND ITS TWO RANGES, AS DATA. `detail` says all of this in
      # prose because a banner has to read as a sentence, but a consumer that
      # wanted the numbers would otherwise have to parse that sentence — and
      # `test_explorer_breadth`'s scanners already demonstrate what happens when
      # a check has to read prose to learn a fact. The published set and the set
      # it was chosen out of are both here, so "is this chain curated, and out of
      # what" is answered by the tree.
      # THE SCOPE WRITTEN HERE IS THE ONE THAT WAS APPLIED, never the one that
      # was asked for. Under `isCuratedIfWhole` those differ, and a tree that
      # published every transaction while declaring `curatedIfWhole` would be a
      # tree whose own statement about itself needed a second lookup to
      # interpret. `curatedIfWhole` is a BUILD's instruction and never a
      # published value; `scopeFellBack` on the result is where a build log
      # learns a choice was made.
      "scope": $scope,
      "publishedWindow": {"from": window.lo, "to": window.hi},
      "observedBlocks": observedBlocks,
      "observedTransactions": observedTransactions,
      "detail": provDetail},
    # ── ING-3: THE PER-REASON REFUSAL COUNTS, AS AN OPERATIONAL MEASUREMENT ──
    #
    # PUBLISHED, not merely computed. The milestone's deliverable is that "a
    # reason whose count moves from zero is visible without anyone looking for
    # it", and the previous state of this file is the argument for it: the
    # ingest counted refusals into `refusedCount` and their type names into
    # `refusalNames`, and then wrote NEITHER anywhere — both were dead the
    # moment the loop ended, so the only operational statement about a refusal
    # was whatever prose the capture had written into the row.
    #
    # Every member on every summary, including the zeros. `untraced` and
    # `accountedFor` are here so the figures can be RECONCILED against
    # `counters.transactions`: a count that does not add up is the shape the
    # original defect had, and it went unnoticed because nothing ever added it
    # up.
    "refusals": {
      "byReason": refusalReasonsJsonCounts(refusalReasonCounts),
      "total": refusalTotal,
      "untraced": untracedCount,
      "traced": withTrace,
      "accountedFor": withTrace + untracedCount,
      "transactions": txCount,
      # The runtime error classes seen behind `runtime-refused` and its four
      # named siblings, deduplicated. OURS is the closed set above; this is
      # THEIRS, kept as evidence so a reader can tell which of eighty-four
      # classes produced a row without opening the snapshot.
      "runtimeClassesSeen": %refusalNames}}
  # ── WHICH RULE WROTE THIS GENERATION'S SOURCE POINTERS (Static-Site-Architecture
  # §2.1a) ──
  #
  # Every pointer this run wrote under `/src` was written under the class-decision
  # rule, so a full generation says so, and so does a delta over a generation that
  # does. Over one that does not, the base's pointers may predate the rule. The delta
  # then says so only when it wrote every one of them again, which a base without any
  # leaves nothing of; otherwise it stays silent and the publisher does not switch to it.
  var pointersWritten = initHashSet[string]()
  for classes in [admittedThisRun, withdrawnThisRun]:
    for cls in classes.keys: pointersWritten.incl sourcePointerPath(chain, cls)
  if cfg.baseDir.len == 0 or baseMarked or
     (pointersAllWritten(cfg.baseDir, chain, pointersWritten) and
      pointersAllWritten(cfg.outDir, chain, pointersWritten)):
    summaryNode["sourceDecision"] = %SourceDecisionRule
  cfg.writeJson(summaryRel, summaryNode)

  let root = GenerationRoot(contractVersion: ContractVersion, chain: chain,
    generation: gen, traceSelectionVersion: tsv,
    artifactSchemaVersion: ArtifactSchemaVersion, summaryPath: summaryRel,
    heightPaths: heightRels, blockIndexPaths: blocksRels,
    addrPaths: addrRels, txstatePaths: txstateRels, idx: nil,
    render: renderLayer)
  cfg.writeJson("d" / chain / "g" / gen / "root.json", root.toJson)

  # The one mutable object. `finalized` is the node's own finalized tip at
  # capture, not the tallest block we happen to hold.
  let headB = blockRows[^1]
  var finalizedHash = byHeight.getOrDefault(finalizedAt, "")
  var finalizedHeight = finalizedAt
  if finalizedHash.len == 0:
    # THE FINALIZED TIP CAN MISS THE ENUMERATED SET IN EITHER DIRECTION, AND THE
    # TWO ARE NOT THE SAME MISTAKE. Below the range is the narrow-recent-window
    # case this branch was written for. ABOVE the range is what a whole-history
    # pass produces: enumerating 75,971 blocks takes an hour, the chain finalizes
    # more blocks while it runs, and the run then publishes a finalized tip
    # taller than any block it holds.
    #
    # Measured, on a genesis-to-tip pass: covered 1..75,971, node finalized at
    # 75,979, and this branch published `finalized: {height: 1}` — the OLDEST
    # block in the chain named as the finalized tip, eight blocks of drift turned
    # into a pointer that is wrong by the entire length of the chain.
    #
    # So resolve to the tallest block this generation actually carries that is
    # not above the node's finalized tip, and only fall back to the oldest when
    # every block it holds is above it.
    var i = blockRows.len - 1
    while i >= 0 and blockRows[i].height > finalizedAt: dec i
    if i < 0: i = 0
    finalizedHeight = blockRows[i].height
    finalizedHash = blockRows[i].hash
  cfg.writeJson("d" / chain / "current.json", %*{
    "chain": chain, "generation": gen, "traceSelectionVersion": tsv,
    "head": {"height": headB.height, "hash": headB.hash},
    "finalized": {"height": finalizedHeight, "hash": finalizedHash}})

  IngestResult(chain: chain, scope: scope, scopeFellBack: scopeFellBack,
               blocks: blockRows.len, transactions: txCount,
               withTrace: withTrace, tracesKept: tracesKept, divergent: divergentCount,
               pruned: prunedCount, containerBytes: totalContainerBytes,
               observedBlocks: observedBlocks,
               observedTransactions: observedTransactions,
               windowFrom: window.lo, windowTo: window.hi,
               rebuildRecords: rebuildChecks,
               sidecarNotices: sidecarNotices,
               unbundledWithdrawn: unbundledWithdrawn,
               withheldForDigest: withheldForDigest,
               bundleConflicts: bundleConflicts)
