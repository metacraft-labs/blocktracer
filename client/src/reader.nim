## SDK-CONSUMER: the explorer's presentation projection over @blocktracer/client.
##
## The explorer's view of the data plane — and **only** the view part.
##
## Reading the `/d/**` tree, pinning a generation, resolving a transaction to a
## trace and interpreting `availability` all moved to the Client SDK
## (`blocktracer_client`, M12a) so a third party can do the same things without
## taking the explorer with them
## (the Client SDK specification). What
## is left here is what is genuinely BlockTracer's rather than any consumer's:
## the row and view structs the three M5 pages render, projected from the SDK's
## types.
##
## This module imports **only the SDK facade**. Reaching into
## `blocktracer_client/*` would pin an SDK internal as public ABI, and
## `ci/test/client-sdk-boundary.sh` fails the build when a declared consumer
## does — the mirror of the same rule the Embed SDK enforces one layer down.

import std/[algorithm, sets, strutils, tables]
import blocktracer_client
import blocktracer/chain/source_display  # the one source-display rule (SEC-962)
import ./debugger/live_frame_gate
export live_frame_gate
export TraceAvailability, OutcomeOverall, ExecutionEnding, BlockDetail, Role, Cost
# The read seam itself, so a consumer of THIS module can hand `newDataRoot` a
# transport of its own — a recording wrapper, a synthetic tree, a store that
# refuses everything off the published prefixes. Re-exported rather than
# re-declared: there is one `ObjectStore` type in this product and it is the
# SDK's (Client-SDK.md §1.1), and a second one here would be a second seam for
# an identity to be attached at.
export ObjectStore, ObjectResponse, newObjectStore, localTree, get, getJson,
  enableSingletonJsonCache, enableBlockRefMemo, enableHeightIndexMemo,
       RequestLog, newRequestLog, recordingStore

type
  DataPlaneError* = object of CatchableError
    ## The tree cannot be read as a conformant static site. The exporter turns
    ## this into a failed build rather than a half-rendered page: a page that
    ## silently omits a chain is worse than one that was never published.

  ChainOrigin* = object
    ## ONE CHAIN, READ FROM SOMEWHERE OTHER THAN THIS DEPLOYMENT'S DEFAULT.
    ##
    ## The whole of per-chain data origin, and it is deliberately this small.
    ## A `chain` and a `store`: no URL, no credential, no environment read and
    ## no scheme — the store is an `ObjectStore` the CONSUMER built, so the
    ## Client SDK's rule that a read is a path and nothing else
    ## (`blocktracer_client/store.nim`, "no second seam") is untouched by this
    ## file. Choosing a transport per chain is wiring; it is not a capability
    ## the SDK grew.
    chain*: string
    store*: ObjectStore

  DataRoot* = object
    ## Root of a static tree: the directory that contains `d/`, `idx/`,
    ## `registry/` and `t/` (i.e. the exporter's `dist/`).
    dir*: string
    store*: ObjectStore
      ## THE APPLICATION ORIGIN — where this deployment's own build is served
      ## from, and therefore where `/registry/**` is read.
      ##
      ## Configuration.md §1.1 lists "application, data, artifact and source
      ## origins" as four separate entries of the deployment descriptor, and
      ## this is the first of them. It is a distinction with no observable
      ## consequence in a deployment that publishes its data beside its
      ## application — which is every deployment so far, and stays the default
      ## here — and it is the whole mechanism the moment one environment shows
      ## another's data: the REGISTRY must remain the environment's own, or an
      ## environment would acquire chains simply by being pointed at a tree
      ## that has them.
    dataStore*: ObjectStore
      ## THE DEFAULT DATA ORIGIN — `/d/**`, `/idx/**`, `/src/**` and `/t/**`
      ## for every chain with no entry in `origins`.
      ##
      ## An unset store means "the application origin", which is what
      ## `newDataRoot` produces and what every existing build gets. That is the
      ## zero-config path and it is byte-identical to the behaviour before this
      ## field existed. Setting it is the ONE line that makes an environment
      ## show another's data: `withDataOrigin(productionTree)`.
    origins*: seq[ChainOrigin]
      ## Per-chain overrides, consulted before `dataStore`. Empty in every
      ## build that does not need one, which is the point — "we'll typically
      ## show the production data while using only different software to
      ## display it" is the DEFAULT, and an entry here is the exception for a
      ## chain the default data origin does not carry.
      ##
      ## A seq and not a table: the list is short, enumerable and reviewable,
      ## which is the property Configuration.md §2.3 asks of the set of origins
      ## a build may reach ("the set of reachable origins stays enumerable and
      ## reviewable"). A map keyed by a runtime string would read the same and
      ## be harder to print in a build log.

  ChainInfo* = object
    ## A chain, at the generation this render pinned. `session` carries the pin;
    ## every read below takes it, so one rendered page cannot mix generations.
    session*: ChainSession
    store*: ObjectStore
      ## WHERE THIS CHAIN'S BYTES CAME FROM, resolved ONCE when the chain was
      ## opened and carried for the rest of the render — the same shape, and
      ## for the same reason, as `session`'s generation pin.
      ##
      ## Every read below takes a `ChainInfo` and reads through THIS store, so
      ## one rendered page cannot mix origins any more than it can mix
      ## generations: a transaction's facts, its trace container and its source
      ## bundle all come from the store that answered for `current.json`. The
      ## alternative — re-resolving per read from the root — is exactly how a
      ## page ends up attributing one origin's trace to another origin's
      ## transaction.
    slug*: string
    generation*: string
    traceSelectionVersion*: string
    headHeight*: int
    headHash*: string
    finalizedHeight*: int
    finalizedHash*: string
    blockCount*: int
    txCount*: int
    coverageMode*: string
    stale*: bool
    hasRecorder*: bool
      ## Whether the registry pins a recorder for this chain. `false` is §14's
      ## "Recorder unavailable for the VM" as a fact about the tree rather than
      ## as an inference from an empty Debug column.
    recorderId*, recorderVersion*, recorderBuild*: string
      ## THE CHAIN'S DEFAULT PIN, WHICH IS NOT NECESSARILY THE ONLY RECORDER IT
      ## CARRIES. A chain is followed for days while the recorder is improved,
      ## so it accumulates containers from more than one build; each overlay row
      ## names the one that produced it and the pin is what a row naming none is
      ## addressed under (docs/data-contract.md, "The recorder term is per
      ## container, not per chain").
      ##
      ## So a surface that printed these as "the recorder for this chain" would
      ## be stating a chain-wide fact it does not have. Nothing renders them
      ## today. A page that wants to name the recorder BEHIND A PARTICULAR
      ## TRACE should read it from that trace's manifest, which is the only
      ## place the question has one answer.
    profileName*, traceSchema*: string
    chainProfile*: ChainProfile
      ## WHAT THE REGISTRY ROW DECLARES ABOUT THE CHAIN — its historical reach,
      ## its history floor, its ordering kind, its instruction-set identity.
      ##
      ## Named `chainProfile` and not `profile` because `profileName` above is a
      ## different thing entirely: that is the RECORDING profile the recorder was
      ## pinned to. Two fields called `profile` on one object, meaning the
      ## recorder's settings and the chain's capabilities, is the kind of
      ## collision a reader resolves wrongly once and then trusts.
      ##
      ## Carried from the session, which pinned it; see `ChainSession.profile`
      ## for why it is resolved once per render and not per read.
    provenanceKind*, provenanceLabel*, provenanceDetail*: string
      ## Where this chain's data came from, as the tree states it. Empty
      ## `provenanceKind` means the generation published none, which for this
      ## repository's demo tree is the synthetic case.
    tracesPublished*, tracesAtSourceLevel*: int
      ## Carried from the session; `-1` is "not published", never zero. See
      ## `ChainSession.tracesAtSourceLevel`.

  TourRow* = object
    ## One entry of a chain's capability tour: a small program written to be
    ## read, published with its own recording so that opening it opens THAT
    ## program rather than a fixture standing in for all of them.
    id*: string
      ## Stable across regenerations and across seeds — it names the program,
      ## not its position. It is what a test selects a fixture by and what a
      ## link fragment is built from; the transaction hash is neither.
    title*, summary*: string
    capabilities*: seq[string]
    language*: seq[string]
    tx*: string
    steps*, calls*: int

  BlockRow* = object
    ## One row of the block-list / latest-blocks table.
    hash*: string
    height*: int
    parentHash*: string
    parentIndexed*: bool
      ## Whether this generation indexes the parent at all.
      ##
      ## The oldest block a generation holds has a parent that is a real block
      ## of a real chain and is simply not in this tree — backfill has not
      ## reached it, or never will. Linking to it produces a dead link on a
      ## static site, which is the one failure a published explorer cannot
      ## explain away: it is not §14's "not on this chain", it is a link the
      ## product itself emitted to a page it never wrote.
    txCount*: int

  ExecView* = object
    ## One execution's trace availability, from the TraceSelection overlay.
    selector*: string          ## "" for a single-execution transaction
    availability*: TraceAvailability
    reason*: string
    refusalReason*: string
      ## ING-3's closed-set reason, or `""`. An `absent` execution with no
      ## refusal reason is one the CHAIN never published; one with a reason is
      ## one this pipeline declined. The page renders the two differently, which
      ## it could not do while both were a bare `absent` plus prose.
    bytes*: int
    validationStatus*: string  ## "" when the overlay carries no validation

  SourceCoverage* = enum
    ## WHETHER A TRANSACTION CAN BE DEBUGGED AGAINST SOURCE, and every value
    ## here is a state the published tree can DISTINGUISH rather than a grade
    ## somebody picked.
    ##
    ## ## Where the states come from
    ##
    ## `ingest.nim` republishes, per transaction, the recording's own
    ## `ct.source-provenance` as `native.replay.artifacts` — **one entry per
    ## contract the transaction executed, resolved or not** — each carrying
    ## `resolved`, the `origin` that served the artifact, and a `corroboration`
    ## word.
    ##
    ## OR, where the capture recorded none, the same shape measured AFTER the
    ## fact from `artifact-resolution.json` — every frozen capture in this
    ## repository predates off-chain resolution, and their bodies are pruned, so
    ## the question was asked against the contract classes the node still serves
    ## (CHAIN-CAPTURE.md §6.1a). Those entries carry `measuredPostHoc: true` and
    ## fold identically, because the question and the resolver are the same one.
    ## What they may NOT do is imply the recording can show what resolved — see
    ## `positioned`, which is the field that keeps the two apart. The runtime accepts an artifact only when `computeArtifactHash`
    ## equals the class's `artifactHash`, its `public_dispatch` is byte-equal to
    ## `packedBytecode`, and the class id recomputes; the rung is then measured
    ## per contract over the executed stream and never rounded up.
    ##
    ## So the states below are a fold over that array and nothing else. A
    ## transaction that executed three contracts and resolved one is a real and
    ## common shape — it is the reason the strong state is called *available*
    ## and not *verified* (see `viewutil.sourcesState`).
    ##
    ## ## The two "no answer" states are two answers, not one
    ##
    ## A recording written by the current runtime carries the provenance record
    ## **even when it resolved nothing**, so absence is informative:
    ##
    ##   * `scUnrecorded` — this transaction has no chain-replay record at all.
    ##     No artifact resolution was attempted, because there was nothing to
    ##     attempt it against. Every transaction of the SYNTHETIC demo chain is
    ##     here, and so is every real transaction the pipeline could not replay.
    ##   * `scUnchecked` — replayed, and the recording carries no provenance
    ##     record. That is a capture taken before the runtime could resolve
    ##     artifacts off-chain. Somebody replayed it; nobody looked for source.
    ##
    ## They are collapsed to ONE label in the product (`Not checked`) and kept
    ## apart here, which is the same shape `availabilityNote` uses for `absent`:
    ## a badge may not name a cause it cannot tell, and the cause is stated in
    ## the row's note where there is room for a sentence.
    scUnrecorded = "unrecorded"
    scUnchecked = "unchecked"
    scNoCode = "no-code"
      ## Checked, and this transaction executed no contract code — an empty
      ## record, which is NOT the same object as a missing one. `ingest.nim`
      ## publishes `null` for the second and `[]` for the first precisely so
      ## this line can exist.
    scNone = "none"          ## every executed contract checked, none resolved
    scPartial = "partial"    ## some executed contracts resolved, some did not
    scAll = "all"            ## every executed contract resolved

  SourceCorroboration* = enum
    ## HOW STRONG THE SOURCE CLAIM IS, over the contracts that resolved.
    ##
    ## `artifactHash` is the chain's commitment to the ARTIFACT and it does not
    ## commit to that artifact's `debug_symbols` or its `file_map`. What the
    ## chain proves is that the bytecode which ran is the bytecode in the
    ## artifact; the source TEXT beside it is attested by whoever distributed
    ## it. So this axis is orthogonal to `SourceCoverage` and has to travel with
    ## it: "every contract resolved, on one distributor's unverified word" and
    ## "every contract resolved, two independent distributors agreeing" are
    ## different claims and the page may not spell them the same way.
    scNoClaim = "no-claim"                ## nothing resolved; there is no claim
    scSingleDistributor = "single-distributor"
    scCorroborated = "corroborated"

  SourceCoverageView* = object
    ## The fold, with the numbers it was folded from — because "2 of 3" is the
    ## thing a visitor with a partially-resolvable transaction actually needs,
    ## and a state alone cannot say it.
    state*: SourceCoverage
    contracts*: int          ## executed contracts the recording accounted for
    resolved*: int           ## how many of them resolved an artifact
    corroboration*: SourceCorroboration
    origins*: seq[string]    ## the distinct distributors named, sorted
    withheld*: int
    txWithheld*: string
      ## Why this generation shows none of the transaction's classes at source level
      ## (`TransactionView.sourceWithheld`), or "". Every resolved contract then counts
      ## as withheld and nothing counts as positioned.
      ## How many RESOLVED contracts are shown at the bytecode level anyway, because
      ## the source-display rule withholds their class: where it judges the chain, a
      ## class whose `/src` pointer is absent or names a bundle without an admissible
      ## binding and pin (`txView` passes them, from `withheldClasses`). A tree
      ## written before the rule has no binding in its bundles, so it never gains a
      ## source claim it did not earn.
    positioned*: bool
      ## WHETHER THIS RECORDING CAN SHOW THE SOURCE IT RESOLVED, which is a
      ## SEPARATE QUESTION from whether the source resolved and became a
      ## separate field the moment the two could differ.
      ##
      ## Resolution asks "is this contract's artifact provable against the
      ## chain's commitment to its class". Positioning asks "were this
      ## recording's steps written against that artifact's debug map". The
      ## second needs the transaction body; the first needs only world state,
      ## which outlives it. So a transaction can now be `scAll` — every
      ## executed contract resolved — over a container that positions nothing,
      ## and every real transaction this site publishes today is exactly that
      ## shape: captured by a runtime that never looked, resolved afterwards by
      ## `resolve-frozen-artifacts.mjs` against classes the node still serves.
      ##
      ## Without this field `sourcesNote` would say an artifact resolved and
      ## stop, and a visitor would open the debugger onto a source pane reading
      ## "Stepping continues at instruction level" — the page promising what
      ## the container cannot keep. It is read from the tree's own
      ## `replay.sourceLevel` rather than inferred from the presence of a
      ## resolution, because those are the two things that must not be
      ## conflated.
    postHoc*: bool
      ## Whether the resolution was measured AFTER the capture rather than
      ## during it. Folded from the entries' `measuredPostHoc`, and true only
      ## when EVERY resolved entry carries it — a mixed record makes the
      ## weaker, and therefore honest, claim about the transaction as a whole.
    positionedSteps*, totalSteps*: int
      ## THE COUNT BEHIND `positioned`, kept because a later reader needs to
      ## compare it rather than merely test it.
      ##
      ## `positioned` answers "did this recording position anything". These two
      ## answer "how much, out of how much", which is what lets a per-step
      ## position stream published beside the container be CORROBORATED against
      ## the capture's own measurement instead of being taken on trust — see
      ## `demo_session.withSourcePositions`. Both 0 on a recording older than
      ## the fields, which compares equal to nothing and so admits nothing.

  ArtifactAsking* = enum
    ## WHETHER ANYBODY LOOKED FOR THIS CONTRACT'S ARTIFACT, AND WHAT THEY FOUND.
    ##
    ## "There is no source" is three different sentences and a page that cannot
    ## tell them apart will pick the flattering one. The published tree CAN tell
    ## them apart, which is the whole reason this enum is a fold and not a guess:
    ## `native.replay.artifacts` carries one entry per executed contract,
    ## resolved or not, and an unresolved entry carries `candidatesConsidered`
    ## and `rejected` beside its `reason`.
    aaUnasked = "unasked"
      ## No entry for this address at all. Nobody looked — which is the capture's
      ## own limitation and NOT a statement about what the world publishes.
      ## Every capture taken before off-chain artifact resolution existed is
      ## here, and saying "not published" of one would be an overclaim.
    aaNoCandidate = "no-candidate"
      ## Asked, and there was nothing to test: zero candidate artifacts were
      ## found for the class. "We looked and nothing is published under this
      ## class id", which is a real negative and is not the same as `aaUnasked`.
    aaRejected = "rejected"
      ## Asked, candidates were found, and every one failed the proof — the
      ## artifact hash, the dispatch bytes or the class id did not recompute.
      ## The strongest negative the pipeline can produce.
    aaResolved = "resolved"
      ## An artifact was proved for this contract. Note that this says nothing
      ## about whether the RECORDING positions its steps — see
      ## `SourceCoverageView.positioned` for why those must not be conflated.

  ContractRung* = object
    ## One executed contract, how many steps it ran, and how many it positioned.
    ##
    ## Folded from `native.replay.contractRungs`, which `ingest.nim` republishes
    ## as "the per-contract detail `sourceLevel` was computed from — so a reader
    ## can see WHICH contract held a transaction at rung 3, rather than only that
    ## one did". Until now nothing outside the Raw JSON block read it.
    address*: string
    rung*: int                 ## 1 source text, 2 debug symbols, 3 bytecode only
    steps*, positioned*: int
    asking*: ArtifactAsking
    candidatesConsidered*, candidatesRejected*: int

  ContractCoverageView* = object
    ## WHICH CONTRACT THE UNPOSITIONED STEPS BELONG TO, AND WHY IT HAS NO SOURCE.
    ##
    ## ## The defect this exists to close
    ##
    ## It is the same defect, and the same shape, as the one `ReplayScopeView`
    ## closed one type down. `aztec-testnet-frames/0x0a807e4e…` resolves source
    ## for 86 of its 459 steps, and the Code pane said exactly that: the RATIO,
    ## and not the CAUSE. The cause is true, specific and creditable — a SECOND
    ## contract in the same transaction ran 351 of the 373 unpositioned steps and
    ## positions none of them, because what the node serves for its class is
    ## bytecode plus a commitment to the compiled artifact rather than the
    ## artifact, and off-chain resolution ran for it and matched nothing — and
    ## the only place a visitor could read any of it was `contractRungs[1]`
    ## inside the collapsed "Raw (chain-native)" JSON. That is 81% of the
    ## execution explained nowhere a reader will look.
    ##
    ## ## Why the fold is here
    ##
    ## Beside `sourceCoverage` and `replayScope`, over the same `native`, for the
    ## same §7.1 reason: the Code pane's caption, the metadata row and anything
    ## that ever wants it read ONE derivation and cannot come to disagree.
    ##
    ## ## What it refuses to say
    ##
    ## `has` is false on a transaction with no per-contract record, and the
    ## caption's producer draws nothing at all then. A page that inferred "one
    ## contract, so the shortfall is its own" from an ABSENT array would be
    ## manufacturing the cause it exists to report.
    has*: bool
    contracts*: seq[ContractRung]      ## in published order
    unpositioned*: seq[int]            ## indices with steps > 0, positioned == 0
    partial*: seq[int]                 ## indices with 0 < positioned < steps
    shortfall*: int
      ## The steps no contract positioned, summed over the per-contract records.
      ##
      ## Derived HERE rather than taken from `stepsUnpositioned` so the two can
      ## be compared instead of one standing in for the other: they are written
      ## by the same capture but by different code paths, and a caption that
      ## accounts for the shortfall contract by contract may only claim to
      ## account for it when the arithmetic closes.

  EffectMismatch* = object
    ## One published effect the replay did not reproduce, with both readings.
    field*, published*, replayed*: string

  ReplayScopeView* = object
    ## WHAT THE REPLAY WAS CHECKED AGAINST, AND WHAT IT WAS NOT.
    ##
    ## THE DEFECT THIS EXISTS TO CLOSE. `native.replay` has carried
    ## `rootsAnyAgree: false` and a four-entry `roots` array on every published
    ## Aztec transaction since the chain was first ingested, and the manifest
    ## beside it says `validation.status: "match"`. Both are true and they are
    ## about different things — the oracle is `published-effects`, so "match"
    ## means the replay reproduced the block's published effects, and says
    ## nothing about state-tree roots. But the ONLY place a visitor could read
    ## either was the collapsed "Raw (chain-native)" JSON: outside it the strings
    ## "divergent" and "disagree" occurred three times per page and all three
    ## were inside CSS comments in the inlined stylesheet. A page whose own data
    ## records that four of four state roots differ, and which says so nowhere a
    ## reader will look, is the overclaim this repository exists to prevent —
    ## even though no individual sentence on it is false.
    ##
    ## So the fold is here, beside `sourceCoverage`, over the same `native` and
    ## for the same §7.1 reason: the transaction page, the debugger's banner and
    ## any list row that ever wants it read ONE derivation.
    ##
    ## `has` is false on a transaction with no replay record at all, which is
    ## every untraced row. An absent record and a record saying nothing
    ## disagreed must not read the same way.
    has*: bool
    effectsMatched*, effectsMismatched*: int
    effectsReproduced*: bool
    rootsTotal*, rootsAgreeing*: int
      ## Counted from the array rather than read off `rootsAnyAgree`, which is
      ## one bit and cannot say "one of four". `rootsAnyAgree` is still the
      ## fallback where the array is absent — see the fold.
    differingTrees*: seq[string]
      ## The trees that do not agree, in published order, named so the banner
      ## can say WHICH rather than only HOW MANY.
    mismatches*: seq[EffectMismatch]
      ## The effects that did not reproduce. Empty on a reproducing replay, and
      ## also empty on a capture written before `ingest.nim` republished them —
      ## which is why `effectsMismatched` is carried separately: a count with no
      ## records is "we know two differed and not which", and that is a
      ## different page from "none differed".

  TxRow* = object
    ## One row of the shared transactions table (block detail, tx list).
    hash*: string
    height*: int
    index*: int
    blockHash*: string
      ## §6 column 3 links `height:index` to the block detail, and the block is
      ## addressed by HASH (§2.1: "content is addressed by what it is,
      ## references are addressed by where you look for it"). Carrying the hash
      ## on the row is what lets the link be built without a second read of the
      ## generation's height map per row.
    orderLabel*: string
      ## The row's ordering coordinate spelled the chain's own way
      ## (`entities.orderLabel`): `height:index` for a block chain, the
      ## checkpoint sequence number for a checkpoint chain. What the Block
      ## column prints when there is no block to link, instead of a `0:0`
      ## made of the zero height and index a checkpoint row does not have.
    fromAddr*: string
    toTarget*: string
    methodSel*: string
    outcome*: OutcomeOverall
    outcomeReason*: string
      ## §6 column 10: "Success / reverted, with the revert reason inline when
      ## decodable". The reason travels with the row rather than being fetched
      ## again by the view, so the table and the transaction page cannot
      ## disagree about why something failed.
    cost*: seq[Cost]
      ## §6 column 9's fee, as the VECTOR it is in the schema (§2.3: "Cost is a
      ## VECTOR, never a scalar"). Flattening it to one number here is how a
      ## multi-dimensional chain's fee silently becomes an EVM-shaped one.
    availability*: TraceAvailability   ## the row's headline trace state
    refusalReason*: string
      ## The closed-set member behind an `absent` headline, or `""`.
      ##
      ## THE ROW USED TO DROP IT, AND THAT IS HOW 207 OF 208 ROWS CAME TO SAY
      ## `Not observable` ABOUT ORDINARY PUBLIC TRANSACTIONS. `ExecView` has
      ## carried `refusalReason` since the member was published and the
      ## transaction PAGE renders it; the table row kept only the collapsed
      ## `availability`, so the one surface a visitor scans 208 rows on was the
      ## one surface with no way to tell "we did not look" from "there is
      ## nothing to see". `refusal-reasons.json` already classifies every member
      ## `permanent` or `repairable` — the distinction was published, decoded,
      ## and thrown away one type short of the badge.
      ##
      ## EMPTY WHEN THE HEADLINE'S EXECUTIONS DISAGREE, rather than whichever
      ## sorts first. A transaction whose two absent halves were refused for
      ## different reasons has no single reason, and the badge then claims
      ## nothing about durability instead of claiming one half's answer about
      ## both. Empty is also the right value for a genuinely chain-absent
      ## execution: `S5-REFUSALREASON-FORBIDDEN` forbids the member there, and
      ## `Not observable` is the correct badge for it.
    sources*: SourceCoverageView
      ## §6 column 1's qualifier: whether the Debug action beside it opens a
      ## session that can show source, and for how much of the transaction.
      ##
      ## It rides on the ROW rather than being fetched by the table for the same
      ## reason `outcomeReason` does — the list and the transaction page must not
      ## be able to disagree — and it is derived from `TransactionFacts.native`,
      ## which `txView` has already read. That is what keeps it free: the
      ## manifest, which also carries a per-transaction `execution.sourceLevel`,
      ## is a SECOND object per row, and reading it here would turn a page of 25
      ## rows into 25 extra requests and break `test_explorer_breadth`'s
      ## constant-per-page cost. The facts object is the one already in hand.

  TxView* = object
    ## Everything the transaction-detail view renders.
    chain*, hash*: string
    height*, index*: int
    blockHash*: string
    positionKnown*: bool
      ## Whether `height`, `index` and `blockHash` mean anything: true only for a
      ## chain ordered by block height and index. A chain ordered otherwise (Sui by
      ## checkpoint) has no block position, and its coordinate is `orderKind` /
      ## `orderLabel` instead — never a fabricated height of 0.
    orderKind*: TxOrderKind
    orderLabel*: string
      ## The chain's own ordering coordinate, spelled the chain's own way
      ## (`entities.orderLabel`): "19000000:12", a checkpoint's sequence, …
    outcome*: OutcomeOverall
    outcomeReason*: string
    roles*: seq[Role]
    cost*: seq[Cost]
    payloadRaw*, payloadSelector*, payloadTarget*: string
    executions*: seq[ExecView]
    headline*: TraceAvailability   ## the strongest availability among `executions`
    executionSelectors*: seq[string]
      ## The parts this transaction ran in, from the IMMUTABLE FACTS —
      ## `TransactionFacts.executions[].selector`, which is required and always
      ## populated ("public", "private", …).
      ##
      ## Deliberately NOT read off `executions` above, and the difference is not
      ## cosmetic: that seq is projected from the TraceSelection OVERLAY, and
      ## `ExecView.selector` is documented as `""` for a single-execution
      ## transaction. Deriving §7.2's transaction type from it would therefore
      ## have produced a type for the Aztec private/public split and an em dash
      ## for every other transaction in the tree — nine of the demo's ten and
      ## every single one on both live chains — while looking correct in the one
      ## case a reviewer would think to check.
      ##
      ## Two seqs because they answer two questions. What a transaction IS comes
      ## from the permanent facts; whether its parts can be REPLAYED comes from
      ## a versioned overlay that is rewritten as traces appear.
    canonical*: bool
    finality*: string
    native*: JsonNode
    replay*: ReplayScopeView
      ## What the replay was checked against, and what it was not — the fold
      ## `ReplayScopeView` documents. Over the same `native` as `sources` below
      ## and for the same reason.
    sources*: SourceCoverageView
      ## The same fold as `TxRow.sources`, over the same `native`, produced by
      ## the same proc. §7.1's rule — the metadata is "rendered in two places …
      ## from one source, and the two cannot be allowed to diverge" — applies to
      ## this fact as much as to the rest, and the transaction page, the
      ## debugger's metadata pane and every list row now read one derivation.
    contracts*: ContractCoverageView
      ## WHICH contract the unpositioned steps belong to and why it has no
      ## source — the fold `ContractCoverageView` documents, over the same
      ## `native` as the two fields above and for the same §7.1 reason.
      ##
      ## Not on `TxRow`, deliberately, and the asymmetry with `sources` is the
      ## point: `sources` is a BADGE a list column shows, so it has to ride on
      ## every row. This is a paragraph naming a contract, which no list column
      ## has room for and no list reader has asked for. It is read by the one
      ## surface that owes the explanation, which is the Code pane.

func newDataRoot*(dir: string): DataRoot =
  DataRoot(dir: dir, store: localTree(dir))

func newDataRoot*(dir: string, store: ObjectStore): DataRoot =
  ## A root over an arbitrary transport rather than over a directory.
  ##
  ## The exporter always uses the filesystem one above. This overload exists so
  ## a test can render the very same pages over a `recordingStore` — which is
  ## how "renders from published files only" and "constant per-page cost" are
  ## checked as counts of reads rather than asserted in a comment — and so a
  ## synthetic tree far larger than any fixture can be served from a closure
  ## without being written to disk.
  DataRoot(dir: dir, store: store)

# ── per-chain data origin ──────────────────────────────────────────────────
#
# THE DEFAULT IS THAT THERE IS NO PER-CHAIN ORIGIN, and the default is the
# case that matters. An environment normally differs from another in the
# SOFTWARE that renders the tree, not in the tree — so staging pointing at the
# production data is zero configuration, and this section is what a chain
# production does not carry needs in order to come from somewhere else.
#
# Three properties, each obtained from the shape rather than asserted:
#
#   * IT IS CONSUMER-SIDE. `ObjectStore` is the SDK's, built by whoever
#     composes the root; nothing here reaches the SDK, which still takes one
#     store per call and a path per read.
#   * IT IS ENUMERABLE. The overrides are a seq built at the composition root
#     and printable in a build log. There is no lookup that can invent one.
#   * IT CANNOT BE REACHED FROM A URL OR A PREFERENCE. Nothing in this module
#     reads an environment variable, a query parameter or `localStorage`; a
#     `DataRoot` is constructed by the build (Configuration.md §6.1, "the data
#     source is not a setting").

func hasTransport(s: ObjectStore): bool =
  ## Whether a store was ever given one. A default-constructed `ObjectStore`
  ## has a nil `fetchProc`, and the SDK RAISES on reading one
  ## (`ObjectStoreDefect`) — correctly, since it is a construction error. Here
  ## it is the encoding of "not set", so an unset `dataStore` falls back to the
  ## application origin instead of turning every read into a defect.
  not s.fetchProc.isNil

func withDataOrigin*(r: DataRoot, store: ObjectStore): DataRoot =
  ## `r`, with EVERY unoverridden chain read from `store` instead of from the
  ## application origin. This is the whole of "show the production data with
  ## different software": one call, no per-chain configuration, and the
  ## registry still the environment's own.
  result = r
  result.dataStore = store

func withChainOrigin*(r: DataRoot, chain: string, store: ObjectStore): DataRoot =
  ## `r`, with `chain` read from `store`. Replaces an existing entry for the
  ## same chain rather than shadowing it, so the list stays the enumeration it
  ## claims to be — two entries for one slug would make "which origin serves
  ## X" depend on insertion order.
  result = r
  result.origins = @[]
  for o in r.origins:
    if o.chain != chain: result.origins.add o
  result.origins.add ChainOrigin(chain: chain, store: store)

func storeFor*(r: DataRoot, chain: string): ObjectStore =
  ## The origin this deployment reads `chain` from. Three steps, most specific
  ## first, and the last one is the one almost every chain takes:
  ##
  ##   1. the chain's own override, if the build declared one;
  ##   2. the deployment's default data origin, if the build declared one;
  ##   3. the application origin — i.e. beside the software, which is where
  ##      data has always been and where it stays with no configuration at all.
  for o in r.origins:
    if o.chain == chain: return o.store
  if r.dataStore.hasTransport: return r.dataStore
  r.store

func originName*(r: DataRoot, chain: string): string =
  ## The name of the store serving `chain`, for a build log or a test. Names
  ## are the consumer's own (`local:dist`, `recording:…`); the SDK neither
  ## assigns nor interprets them.
  r.storeFor(chain).name

# ── chains ─────────────────────────────────────────────────────────────────

proc chains*(r: DataRoot): seq[string] =
  ## Chain slugs present in the tree, from the registry — the honest inventory.
  ##
  ## FROM THE APPLICATION ORIGIN, never from a per-chain one, and the asymmetry
  ## is the load-bearing part of §per-chain origins. The registry is the
  ## environment's own statement of what it publishes; a per-chain override
  ## can only ever redirect a chain the registry ALREADY lists. So an
  ## environment cannot acquire a chain by being pointed at a tree that has
  ## one, and production — whose registry lists Aztec only — does not begin
  ## serving a staging-only chain because staging's data happened to share a
  ## store.
  chains(r.store)

proc chainInfo*(r: DataRoot, chain: string): ChainInfo =
  ## Open the chain and PIN its generation — and its origin — for the rest of
  ## this render.
  let store = r.storeFor(chain)
  let opened = openChain(store, chain)
  if opened.outcome != ooOpened:
    raise newException(DataPlaneError,
      "cannot open chain '" & chain & "': " & opened.reason)
  let s = opened.session
  ChainInfo(session: s, store: store, slug: chain, generation: s.generation,
    traceSelectionVersion: s.traceSelectionVersion,
    headHeight: s.head.height, headHash: s.head.hash,
    finalizedHeight: s.finalized.height, finalizedHash: s.finalized.hash,
    blockCount: s.blockCount, txCount: s.txCount,
    coverageMode: s.coverageMode, stale: s.stale,
    hasRecorder: s.hasPin,
    recorderId: s.pin.recorder.id, recorderVersion: s.pin.recorder.version,
    recorderBuild: s.pin.recorder.build,
    profileName: s.pin.profile.name, traceSchema: s.pin.traceSchema,
    chainProfile: s.profile,
    provenanceKind: s.provenanceKind, provenanceLabel: s.provenanceLabel,
    provenanceDetail: s.provenanceDetail,
    tracesPublished: s.tracesPublished,
    tracesAtSourceLevel: s.tracesAtSourceLevel)

# ── blocks ───────────────────────────────────────────────────────────────

proc hasBlock*(r: DataRoot, info: ChainInfo, hash: string): bool =
  ## TAKES A `ChainInfo` AND NOT A BARE SLUG, for the reason `hasTx` below gives
  ## and for one more that is specific to blocks.
  ##
  ## It used to take a slug, on the argument that a block path is
  ## content-addressed and has no shard segment. That is true and it is not the
  ## whole question: the object's NAME is the identifier's key form, so the path
  ## depends on the chain's declared CASE rule even where it depends on no
  ## alphabet. While this took a slug, `/{chain}/block/0xABC…` 404ed on a route
  ## whose `/tx/` and `/address/` siblings resolved — created by the widening of
  ## those two, not inherited.
  info.store.get(blockPath(info.slug, hash,
                           info.session.identifierEncoding)).found

proc hasTx*(r: DataRoot, info: ChainInfo, hash: string): bool =
  ## TAKES A `ChainInfo` AND NOT A BARE SLUG, because the object path is sharded
  ## and the shard depends on how the chain writes its identifiers — which is a
  ## fact about the OPEN chain (`info.session.identifierEncoding`, pinned from the
  ## registry) rather than about its name.
  info.store.get(txFactsPath(info.slug, hash, info.session.identifierEncoding)).found

proc readBlockDetail*(r: DataRoot, info: ChainInfo, hash: string): BlockDetail =
  let b = blockDetail(info.store, info.session, hash)
  if b.outcome != roFound:
    raise newException(DataPlaneError, "block " & hash & ": " & b.reason)
  b.detail

proc blockHashes*(r: DataRoot, info: ChainInfo): seq[string] =
  ## The chain's block hashes, newest first, at the pinned generation.
  for b in blockRefsNewestFirst(info.store, info.session): result.add b.hash

proc highestIndexedHeight*(r: DataRoot, info: ChainInfo): int =
  ## The tallest block this generation indexes, from the height MAP.
  ##
  ## One object per epoch, never one per block: this is what tells a page how
  ## far behind the tip the pipeline is, and a staleness figure that cost a
  ## read per block would be a decoration with a cap on it.
  result = -1
  for b in blockRefsNewestFirst(info.store, info.session):
    if b.height > result: result = b.height

proc canonicalBlockAt*(r: DataRoot, info: ChainInfo, height: int): string =
  ## The hash this generation's height map gives for a height, or `""`.
  ##
  ## §2.1: "Blocks are stored under their **hash**, which is immutable content.
  ## The **height → hash** mapping lives in a separate, mutable epoch file. A
  ## reorg is therefore a change to a small map." Which makes this the one
  ## question a block page has to ask to know whether it is still canonical:
  ## the block object is correct either way, and being orphaned is a property
  ## of the generation that references it, not of the object.
  canonicalHashAtHeight(info.store, info.session, height)

proc nextBlockHash*(r: DataRoot, info: ChainInfo, height: int): string =
  ## The canonical block one height above — §5.2's "next", absent at the head.
  canonicalBlockAt(r, info, height + 1)

proc blocks*(r: DataRoot, info: ChainInfo): seq[BlockRow] =
  let w = blockWalk(info.store, info.session)
  for b in w.refs:
    let d = readBlockDetail(r, info, b.hash)
    result.add BlockRow(hash: d.hash, height: d.height,
                        parentHash: d.parentHash,
                        parentIndexed: d.parentHash in w.hashes,
                        txCount: d.transactions.len)

const
  BlockPageSize* = 25
    ## §5.1: the block list is "sorted descending from head, paginated by
    ## walking backwards — cursor is a block number, so pagination needs no
    ## server". This is the page size that cursor advances by.
  TxPageSize* = 25
    ## §4's "latest transactions" and §6's list. Blocks are taken whole, so a
    ## page may exceed this by the size of the block that crossed it: splitting
    ## a block across two pages would make the cursor — a block number —
    ## ambiguous about which half it meant.

type
  BlockPage* = object
    ## One page of the block list, plus the cursor that continues it.
    rows*: seq[BlockRow]
    hasMore*: bool
    nextFrom*: int
      ## The height the NEXT page starts at, walking backwards. Meaningful only
      ## when `hasMore`.

  TxPage* = object
    rows*: seq[TxRow]
    hasMore*: bool
    nextFrom*: int
    fromHeight*, toHeight*: int   ## the block range this page actually covers

proc latestBlocks*(r: DataRoot, info: ChainInfo, n: int): seq[BlockRow] =
  ## The newest `n` blocks, by count — for the chain overview, which is rewritten
  ## on every publish and so is not on the list pages' grid.
  let w = blockWalk(info.store, info.session)
  for b in w.refs:
    if result.len >= n: break
    let d = readBlockDetail(r, info, b.hash)
    result.add BlockRow(hash: d.hash, height: d.height, parentHash: d.parentHash,
                        parentIndexed: d.parentHash in w.hashes,
                        txCount: d.transactions.len)

func gridTop*(height, size: int): int =
  ## The top height of the grid cell holding `height`.
  (height div size) * size + size - 1

proc gridRange(refs: seq[BlockRef], fromHeight, size: int): tuple[lo, top: int] =
  ## The heights a list page covers: from the head down to its cell's bottom for
  ## the first page (`fromHeight < 0`), else exactly the cell `fromHeight` is in.
  let top = if fromHeight >= 0: fromHeight
            elif refs.len > 0: refs[0].height
            else: -1
  (lo: (max(top, 0) div size) * size, top: top)

proc blocksFrom*(r: DataRoot, info: ChainInfo, fromHeight: int,
                 size = BlockPageSize): BlockPage =
  ## One page of blocks, walking backwards from `fromHeight` inclusive.
  ##
  ## `fromHeight < 0` means "from the head", which is what `/{chain}/blocks`
  ## asks for. Only the page's own block details are read — the ordering comes
  ## from the generation's height map, which is one object per epoch — so the
  ## cost of page N does not grow with N.
  ##
  ## ── ALIGNED CURSORS (Rendering-And-Delivery §4.4, amended 2026-12-03) ──
  ##
  ## Every page but the first covers ONE GRID CELL of heights,
  ## `[k*size, k*size + size - 1]`, and is addressed by the cell's top, so
  ## `/blocks/from/H` always has `H mod size == size - 1` and its content is
  ## fixed once the chain has passed it. The first page runs from the head down
  ## to the bottom of the head's cell. A cell with no indexed block is never
  ## linked: `nextFrom` is the top of the next lower cell that has one.
  # O(page), not O(chain): the walk is built once per generation (`blockWalk`),
  # the cell is found by binary search, and a parent is a set lookup.
  let w = blockWalk(info.store, info.session)
  let range = gridRange(w.refs, fromHeight, size)
  for i in w.firstAtOrBelow(range.top) ..< w.refs.len:
    let b = w.refs[i]
    if b.height < range.lo:
      result.hasMore = true
      result.nextFrom = gridTop(b.height, size)
      break
    let d = readBlockDetail(r, info, b.hash)
    result.rows.add BlockRow(hash: d.hash, height: d.height,
                             parentHash: d.parentHash,
                             parentIndexed: d.parentHash in w.hashes,
                             txCount: d.transactions.len)

# ── transactions ─────────────────────────────────────────────────────────

proc sourceCoverage*(native: JsonNode,
                     withheldClasses: openArray[string] = [],
                     txWithheld = ""): SourceCoverageView =
  ## Fold `native.replay.artifacts` — the recording's `ct.source-provenance`, as
  ## `ingest.nim` republishes it — into the one state a page may claim.
  ##
  ## ## Every branch here is a distinction the TREE makes
  ##
  ## Nothing is inferred from a chain's name, a slug, a language tag or the
  ## presence of a source bundle. The published array is the evidence and the
  ## fold is total over it, so a transaction that gains a resolved contract on
  ## the next capture moves state on its own.
  ##
  ## ## Why the strong state is not rounded up
  ##
  ## `resolved == contracts` is required for `scAll`, and `contracts` counts
  ## EVERY contract the transaction executed — `ingest.nim`'s code edges and
  ## this array are published for unresolved contracts too, deliberately, "so
  ## an unresolved contract has to be ASKED about and answered". A fold that
  ## filtered to the resolved entries first would find every transaction
  ## complete, which is the confident-and-wrong answer this product may not
  ## ship.
  ##
  ## ## Corroboration is ANDed, never averaged
  ##
  ## One contract served by a single distributor makes the whole transaction's
  ## source claim rest on that one party's unverified word, because a visitor
  ## stepping through it cannot tell which lines came from which artifact. So a
  ## single `single-distributor` — or a resolved entry with no corroboration
  ## word at all — pulls the transaction down to `scSingleDistributor`.
  result.corroboration = scNoClaim
  result.txWithheld = txWithheld
  if native.isNil or native.kind != JObject: return
  let replay = native{"replay"}
  if replay.isNil or replay.kind != JObject: return
  # From here on the transaction HAS a replay record, so "nobody looked" and
  # "looked and found nothing" are separable.
  # WHETHER THE CONTAINER POSITIONS ITS STEPS, read from the tree and not inferred.
  #
  # `stepsPositioned` IS THE SIGNAL, AND `sourceLevel` IS ONLY THE FALLBACK. The two answer
  # different questions: `sourceLevel` is true when EVERY contract reached rung 1, and the
  # badge's question is "will this visitor see any source at all". A transaction that
  # resolved one contract of two can position that one's steps and no others — a real
  # `scPartial` that genuinely shows source — and reading `sourceLevel` alone would call it
  # unpositioned and refuse to say so.
  #
  # Neither can be inferred from a resolution. `ingest.nim` writes both out of the capture
  # and out of nothing else, so a post-hoc artifact answer cannot raise either, which is what
  # keeps "the artifact is provable" and "this recording shows it" apart. See `positioned`.
  #
  # The fallback direction is the safe one: where the key is absent the recording is older
  # than the field, and claiming it positions nothing understates rather than over-promises.
  let sp = replay{"stepsPositioned"}
  result.positioned =
    if sp != nil and sp.kind == JInt: sp.getInt > 0
    else: replay{"sourceLevel"}.getBool
  if sp != nil and sp.kind == JInt:
    result.positionedSteps = sp.getInt
    let su = replay{"stepsUnpositioned"}
    result.totalSteps =
      sp.getInt + (if su != nil and su.kind == JInt: su.getInt else: 0)
  # A WITHHELD TRANSACTION POSITIONS NOTHING HERE, whatever the recording measured:
  # its positions are not published for this generation (Source-Resolution §4.4).
  if txWithheld.len > 0:
    result.positioned = false
    result.positionedSteps = 0
  let artifacts = replay{"artifacts"}
  if artifacts.isNil or artifacts.kind != JArray:
    result.state = scUnchecked
    return
  result.state = scNoCode
  result.contracts = artifacts.len
  if artifacts.len == 0: return
  var everyResolvedIsCorroborated = true
  var everyResolvedIsPostHoc = true
  for a in artifacts:
    if not a{"resolved"}.getBool: continue
    inc result.resolved
    if txWithheld.len > 0 or a{"contractClassId"}.getStr in withheldClasses:
      inc result.withheld
    if not a{"measuredPostHoc"}.getBool: everyResolvedIsPostHoc = false
    let origin = a{"origin"}.getStr
    if origin.len > 0 and origin notin result.origins:
      result.origins.add origin
    if a{"corroboration"}.getStr != $scCorroborated:
      everyResolvedIsCorroborated = false
  sort(result.origins)
  result.state =
    if result.resolved == 0: scNone
    elif result.resolved == result.contracts: scAll
    else: scPartial
  if result.resolved > 0:
    result.corroboration =
      if everyResolvedIsCorroborated: scCorroborated else: scSingleDistributor
    result.postHoc = everyResolvedIsPostHoc

proc contractCoverage*(native: JsonNode, txWithheld = ""): ContractCoverageView =
  ## Join `native.replay.contractRungs` with `native.replay.artifacts`, per
  ## contract, into WHICH contract the unpositioned steps belong to and WHY it
  ## has none — the fold `ContractCoverageView` documents.
  ##
  ## ## The join is on the address and nothing else
  ##
  ## Both arrays are published per executed contract and both carry `address`,
  ## but they are written by different halves of the runtime — `contractRungs`
  ## by the recorder measuring its own stream, `artifacts` by the resolver — and
  ## neither is required to be ordered like the other or to be the same length.
  ## Joining by INDEX would silently attribute one contract's resolution attempt
  ## to another, which on a two-contract transaction is a 50% chance of naming
  ## the wrong contract as the unpublished one. A rung with no matching artifact
  ## entry is `aaUnasked`, which is the honest answer and is a DIFFERENT answer
  ## from "not published".
  ##
  ## ## Every distinction here is one the tree makes
  ##
  ## Nothing is inferred from the chain's name, the contract's address or the
  ## rung number. `aaNoCandidate` and `aaRejected` are separated by
  ## `candidatesConsidered`, which the resolver publishes because the difference
  ## matters: zero candidates means nothing is published for the class, and a
  ## rejected candidate means something is published and could not be proved to
  ## be this class. Both are "looked for"; only one is "and found something".
  if native.isNil or native.kind != JObject: return
  let replay = native{"replay"}
  if replay.isNil or replay.kind != JObject: return
  let rungs = replay{"contractRungs"}
  if rungs.isNil or rungs.kind != JArray or rungs.len == 0: return
  let artifacts = replay{"artifacts"}
  result.has = true
  for r in rungs:
    if r.isNil or r.kind != JObject: continue
    var c = ContractRung(
      address: r{"address"}.getStr,
      rung: r{"rung"}.getInt(0),
      steps: r{"steps"}.getInt(0),
      # A withheld transaction positions nothing in this generation.
      positioned: (if txWithheld.len > 0: 0 else: r{"positioned"}.getInt(0)),
      asking: aaUnasked)
    if artifacts != nil and artifacts.kind == JArray:
      for a in artifacts:
        if a.isNil or a.kind != JObject: continue
        if a{"address"}.getStr != c.address or c.address.len == 0: continue
        if a{"resolved"}.getBool:
          c.asking = aaResolved
        else:
          c.candidatesConsidered = a{"candidatesConsidered"}.getInt(0)
          let rej = a{"rejected"}
          c.candidatesRejected =
            if rej != nil and rej.kind == JArray: rej.len else: 0
          # ZERO CANDIDATES IS THE SEPARATE ANSWER, and it is the one this
          # corpus actually produces. `rejected: []` beside
          # `candidatesConsidered: 0` says the resolver ran and found nothing to
          # test; the same empty `rejected` beside a non-zero count would say
          # candidates were tested and the tree does not record which failed, so
          # the COUNT is what the branch turns on and the list is only detail.
          c.asking =
            if c.candidatesConsidered > 0: aaRejected else: aaNoCandidate
        break
    let i = result.contracts.len
    result.contracts.add c
    if c.steps > c.positioned:
      result.shortfall += c.steps - c.positioned
      if c.positioned == 0: result.unpositioned.add i
      else: result.partial.add i

proc replayScope*(native: JsonNode): ReplayScopeView =
  ## Fold `native.replay` into what the replay was and was not checked against.
  ##
  ## Total over the published record, and every branch is a distinction the TREE
  ## makes: nothing here is inferred from a chain's name or from the manifest's
  ## one-word `validation.status`.
  ##
  ## ## Why the roots are COUNTED and not read off `rootsAnyAgree`
  ##
  ## `rootsAnyAgree` is one bit. "None of four agree" and "one of four agrees"
  ## are different pages — the first says the replay rebuilt a different world,
  ## the second says it rebuilt part of the same one — and a bit cannot tell
  ## them apart. The array is the evidence, `agrees` is per entry, and the count
  ## is the fold. The bit is kept only as the FALLBACK for a capture written
  ## before the array existed, and there it can say `rootsTotal = 0`, which
  ## compares equal to nothing and so claims nothing.
  if native.isNil or native.kind != JObject: return
  let replay = native{"replay"}
  if replay.isNil or replay.kind != JObject: return
  result.has = true
  result.effectsMatched = replay{"effectsMatched"}.getInt(0)
  result.effectsMismatched = replay{"effectsMismatched"}.getInt(0)
  result.effectsReproduced = replay{"effectsReproduced"}.getBool
  let roots = replay{"roots"}
  if roots != nil and roots.kind == JArray:
    for e in roots:
      if e.kind != JObject: continue
      inc result.rootsTotal
      if e{"agrees"}.getBool: inc result.rootsAgreeing
      else:
        let tree = e{"tree"}.getStr
        if tree.len > 0: result.differingTrees.add tree
  let mm = replay{"effectMismatches"}
  if mm != nil and mm.kind == JArray:
    for e in mm:
      if e.kind != JObject: continue
      let f = e{"field"}.getStr
      if f.len == 0: continue
      result.mismatches.add EffectMismatch(field: f,
        published: e{"published"}.getStr, replayed: e{"replayed"}.getStr)

const TxSourceWithheldReason* =
  "this transaction's record does not pin the class each contract ran at its block, " &
  "so its source is shown at the bytecode level"
  ## The source pane's reason for a transaction whose txstate withholds its source.

proc withheldClasses*(info: ChainInfo, hashes: openArray[string]): seq[string] =
  ## The classes among `hashes` that the source-display rule shows at the bytecode
  ## level: where it judges the chain, every class whose `/src` pointer is absent or
  ## names a bundle without an admissible binding (`classSourceWhyNot`). Empty
  ## where the rule does not judge the chain.
  if not sourceDisplayJudges(info.session): return
  let synthetic = syntheticGeneration(info.session)
  for h in hashes:
    if h.len > 0 and h notin result and
       classSourceWhyNot(info.store, info.slug, h, synthetic).len > 0:
      result.add h

proc txView*(r: DataRoot, info: ChainInfo, hash: string): TxView =
  ## The transaction-detail projection. The SDK assembles the three data-plane
  ## layers; this maps them onto the fields the page shows.
  let tr = transaction(info.store, info.session, hash)
  if tr.outcome != roFound:
    raise newException(DataPlaneError, "transaction " & hash & ": " & tr.reason)
  let v = tr.view
  let pos = blockPosition(v)
  result.chain = v.facts.chain
  result.hash = hash
  result.height = pos.height
  result.index = pos.index
  result.blockHash = pos.blockHash
  result.positionKnown = pos.known
  result.orderKind = v.facts.order.kind
  result.orderLabel = orderLabel(v)
  result.outcome = v.facts.outcome.overall
  result.outcomeReason = v.facts.outcome.reason
  result.roles = v.facts.roles
  result.cost = v.facts.cost
  result.payloadRaw = v.facts.payloadRaw
  result.payloadSelector = v.facts.payloadSelector
  result.payloadTarget = v.facts.payloadTarget
  result.native = v.facts.native
  # WHICH RESOLVED CLASSES ARE SHOWN AT THE BYTECODE LEVEL is read from their `/src`
  # pointers (`withheldClasses`), never from the transaction object, which carries
  # no display decision (Static-Site-Architecture.md §2.1a).
  # …and a transaction whose txstate withholds its source shows none of them
  # (`TransactionView.sourceWithheld`, Source-Resolution §4.4).
  result.sources = sourceCoverage(v.facts.native,
                                  withheldClasses(info, codeHashes(v.facts)),
                                  v.sourceWithheld)
  # The same fold, over the same object, for the same §7.1 reason — see
  # `ReplayScopeView`. Read here rather than by the page so the transaction
  # page, the debugger's banner and any list row cannot come to disagree about
  # what the replay was checked against.
  result.replay = replayScope(v.facts.native)
  # …and the third fold over the same object, for the third time for the same
  # reason: the Code pane's cause caption may not re-derive from the JSON what
  # the ratio beside it was derived from here.
  result.contracts = contractCoverage(v.facts.native, v.sourceWithheld)
  result.canonical = v.canonical
  result.finality = v.finality
  for e in v.execTraces:
    result.executions.add ExecView(
      selector: e.selector, availability: e.availability, reason: e.reason,
      refusalReason: e.refusalReason, bytes: e.bytes,
      validationStatus: (if e.hasValidation: $e.validation.status else: ""))
  for e in v.facts.executions:
    result.executionSelectors.add e.selector
  result.headline = headlineAvailability(v)

func headlineRefusal*(v: TxView): string =
  ## The closed-set member behind `v.headline`, or `""` when there is no single
  ## answer.
  ##
  ## ONE PLACE, because two surfaces need it and a second copy of the agreement
  ## rule is a second rule. The explorer's table row words its badge from this,
  ## and the debugger session words the sentence it serves instead of a session
  ## from it; §7.1's rule that the transaction page and the session say one
  ## thing about one transaction applies to the durability of the absence as
  ## much as to the reason for it, and it cannot hold if each derives its own.
  ##
  ## EMPTY ON DISAGREEMENT. Only the executions that actually produced the
  ## headline are consulted — a transaction whose public half is `absent` and
  ## whose private half is also `absent` for a different member has no single
  ## member, and `absenceKind` reads empty as "claim nothing about durability".
  ## Returning the first would state one half's answer about both.
  var seen: seq[string]
  for e in v.executions:
    if e.availability == v.headline: seen.add e.refusalReason
  if seen.len == 0: return ""
  for s in seen:
    if s != seen[0]: return ""
  seen[0]

proc txVersion*(r: DataRoot, info: ChainInfo, hash: string): string =
  ## The ledger version a published transaction states as its identity
  ## (`id: {kind: "version", version, hash}`, Static-Site-Architecture.md §2.3), or ""
  ## when its identity is of another kind or the transaction cannot be read. The
  ## exporter's version index is built from this, so it carries exactly what the
  ## published row says.
  let tr = transaction(info.store, info.session, hash)
  if tr.outcome != roFound: return ""
  let id = tr.view.facts.id
  if id.kind == tikVersion: id.vVersion else: ""

proc txRow*(r: DataRoot, info: ChainInfo, hash: string): TxRow =
  let v = txView(r, info, hash)
  result = TxRow(
    hash: hash, height: v.height, index: v.index, blockHash: v.blockHash,
    orderLabel: v.orderLabel, outcome: v.outcome, outcomeReason: v.outcomeReason, cost: v.cost,
    methodSel: v.payloadSelector, toTarget: v.payloadTarget,
    availability: v.headline, sources: v.sources)
  result.refusalReason = headlineRefusal(v)
  for role in v.roles:
    if role.role in ["feePayer", "signer", "initiator", "sender"]:
      result.fromAddr = role.address
      break
  if result.fromAddr.len == 0 and v.roles.len > 0:
    result.fromAddr = v.roles[0].address

proc latestTxs*(r: DataRoot, info: ChainInfo, n: int): seq[TxRow] =
  ## The newest transactions, whole blocks at a time until at least `n` — the
  ## overview's count-based view, for the reason `latestBlocks` gives.
  for b in blockRefsNewestFirst(info.store, info.session):
    if result.len >= n: break
    for h in readBlockDetail(r, info, b.hash).transactions:
      result.add txRow(r, info, h)

proc txsFrom*(r: DataRoot, info: ChainInfo, fromHeight: int,
              size = TxPageSize): TxPage =
  ## One page of transactions, in block order, walking backwards from
  ## `fromHeight` inclusive. Blocks are taken whole — see `TxPageSize`.
  ##
  ## ── ALIGNED TO THE BLOCK GRID (Rendering-And-Delivery §4.4) ────────────
  ##
  ## The same cells `blocksFrom` uses, so the cursor stays a block number
  ## (Static-Site-Architecture §2.2) and a sealed page never changes: a page
  ## holds EVERY transaction of the blocks in its cell, so its length varies,
  ## bounded by `size` blocks times the chain's per-block maximum (225 on Aztec
  ## mainnet). A cell whose blocks carry no transaction is never linked —
  ## `nextFrom` skips to the top of the next lower cell that has one — so a
  ## quiet stretch costs no empty pages.
  result.fromHeight = -1
  result.toHeight = -1
  let w = blockWalk(info.store, info.session)   # see `blocksFrom`
  let range = gridRange(w.refs, fromHeight, size)
  for i in w.firstAtOrBelow(range.top) ..< w.refs.len:
    let b = w.refs[i]
    let d = readBlockDetail(r, info, b.hash)
    if b.height < range.lo:
      if d.transactions.len > 0:
        result.hasMore = true
        result.nextFrom = gridTop(b.height, size)
        break
      continue
    if result.toHeight < 0: result.toHeight = d.height
    result.fromHeight = d.height
    for h in d.transactions:
      result.rows.add txRow(r, info, h)

# ── the trace behind a transaction, and the source behind the trace ────────
#
# Debugger-Integration.md §2's first two lines: "resolve trace status from the
# transaction's data" and "attach a BlockSource". The debug route needs the
# resolved artifact — where the container is, how big it is, what the manifest
# says the execution contains — plus the source bundle the manifest recommends,
# because Trace-Artifacts.md §2.5 is emphatic that the container carries
# positions and interned paths and NO SOURCE TEXT. A viewer handed only
# `trace.ct` steps correctly through code it cannot display.
#
# Resolution order is NOT re-decided here. `resolveSourceBundle` owns it
# (manifest recommendation first, then the chain-wide `current.json` pointer),
# which is the same function `viewmodel/source_bundle_vm.nim` delegates to and
# for the same stated reason: a second copy of the order is a second thing to
# keep in sync.

type
  TraceViewOutcome* = enum
    tvReplayable = "replayable"     ## a container exists to open
    tvPending = "pending"           ## derivable, not published (on demand)
    tvNone = "none"                 ## absent, unsupported, or unresolvable

  TraceView* = object
    ## What the debug route needs about one execution's trace.
    outcome*: TraceViewOutcome
    availability*: TraceAvailability
    reason*: string
    selector*: string
    containerPath*: string
    containerBytes*: int
    contentHash*: string
      ## `traceContentHash` of the artifact this resolution recommends
      ## (Trace-Artifacts.md §2.8). The debug page carries it so a browser can
      ## check an incoming deep link's content witness against the trace it is
      ## actually about to open (Debugger-Integration §6.0). Empty until the
      ## manifest is in hand — the address proves the inputs and nothing about
      ## the bytes — and an empty one resolves as "unverifiable", never as
      ## "matches".
    steps*, frames*: int
    truncated*: bool
    sourceLevel*: bool
    reconstructed*: bool
    ending*: ExecutionEnding
      ## How the RECORDING ended, which is not how the transaction ended — see
      ## `contract/model.ExecutionEnding`. `eeUnstated` on every trace whose
      ## manifest does not say, which is every real-chain one today.
    languages*: seq[string]
    validationStatus*: string
    validationOracle*: string
      ## WHICH DIFFERENTIAL ORACLE PRODUCED `validationStatus`, published in the
      ## manifest and until now read by nobody on the session path.
      ##
      ## It is the difference between "the replay was checked" and "the replay
      ## was checked against THIS". `published-effects` means the replay's
      ## effects were compared against the effects the block published — a
      ## narrow, real claim — and it is the claim a page must show beside a
      ## `match`, because a reader who is told only "match" will read it as the
      ## broad one. The same manifest records four state-tree roots that do not
      ## agree; both are true, and only one of them was reaching the page.
    sourceBundle*: JsonNode        ## the recommended bundle's raw node, or nil
    sourceBundleReason*: string    ## why there is none
    sourceBundles*: seq[JsonNode]
      ## EVERY bundle the transaction's row names, in the row's code-hash order,
      ## each resolved and checked exactly as `sourceBundle` is. The first code
      ## hash's bundle, when it loaded, is the first element, so a one-contract
      ## transaction reads the same bundle through either field.
      ##
      ## `sourceBundle` alone was the first code hash's, and a transaction that
      ## entered more than one module had a document on the page for that module
      ## only: an Aptos transfer enters 16, a Decibel order 45. Its steps in the
      ## other modules' files had no document to stand on. A bundle that does
      ## not load, or is filed under another code hash, is left out and
      ## does not stop the others (Source-Resolution.md §4, §7: the boundary
      ## between what resolved and what did not is per contract).
    instructions*: JsonNode
      ## The recording's per-step program counters, or nil.
      ##
      ## The FLOOR of the fidelity ladder, carried beside the rung above it
      ## rather than instead of it. Both are resolved on every trace view and
      ## the pane decides: a transaction whose artifact resolved renders source,
      ## one whose did not renders instructions, and `nil` here is the third
      ## state — an instruction-level recording whose stream this tree does not
      ## publish, which renders the stated reason and nothing else, as it always
      ## did.
    positions*: JsonNode
      ## The recording's per-step SOURCE positions (`avm-source-positions/1`),
      ## or nil.
      ##
      ## THE RUNG BETWEEN THE OTHER TWO, and the reason this field exists at all
      ## is that `sourceLevel` could not express it. `sourceLevel` is one bit
      ## about the whole recording — every step positioned, or not — so a
      ## recording that positions most of its steps and not all of them
      ## published its bundle, published this object, and then rendered a
      ## bytecode listing, because the only question the pane knew how to ask
      ## was the bit. That is the shape of an overclaim inverted: the tree held
      ## real source at real lines and the page declined to show any of it.
      ##
      ## Carried on every trace view beside `instructions`, and the pane decides
      ## between the three in `ssr.debugSessionFor`: positions win over a
      ## listing, a listing wins over a paragraph. Nil here is not a failure —
      ## it is every capture taken before an artifact could be resolved.
    callFrames*: JsonNode
      ## The frames the recording opened (`avm-call-frames/1`, `/2` or `/3`), or nil.
      ##
      ## `/2` adds the fold marks — `foldedBy`, `foldWhy`, `hiddenDescendants`,
      ## `hiddenSteps` — which say which subtrees the pane starts with CLOSED and
      ## how much is behind each. Additive: a `/1` sidecar carries none of them
      ## and renders exactly as it always did, because their absence reads as
      ## "nothing is folded", which is the truth about a two-frame AVM-context
      ## recording. Nothing here validates the version; the pane's producer
      ## defaults every one of the four.
      ##
      ## NOT A FOURTH RUNG OF THE LADDER ABOVE. The three fields around it all
      ## answer "how well is a STEP placed", and they compete for one pane. This
      ## competes with nothing: it feeds the Call Trace, which is a different
      ## pane asking a different question, and it is resolved for a source-level
      ## and an instruction-level recording alike.
      ##
      ## Nil is a valid tree and renders the pane's standing note, exactly as a
      ## nil `instructions` does.
    liveFrameGate*: LiveFrameGate
      ## Which steps ran in a class whose source may be shown, for the panes the
      ## replay engine draws once the page hydrates (`live_frame_gate`). Set by
      ## `gateTraceView` from the same frames and the same class decision as
      ## `callFrames`; ungated where no withheld class carries debug-derived data.

type ClassRecords = enum
  crUnresolved   ## the records say the class resolved to no artifact
  crResolved     ## the records say it resolved
  crUnreadable   ## the records needed to say either are missing or malformed

proc classRecordsOf(info: ChainInfo, facts: TransactionFacts,
                    cls: string): ClassRecords =
  ## What the published records say about whether `cls` RESOLVED, read from the
  ## same two objects the source-display decision reads:
  ##
  ## * the transaction's `native.replay.artifacts` entries (`ingest.nim` writes
  ##   `contractClassId`, `resolved` — a bool — `origin`, `corroboration`,
  ##   `address`, `measuredPostHoc`). An entry for `cls` with `resolved: true` is
  ##   a resolved class; `resolved: false` an unresolved one. A missing or
  ##   non-array list (`null` is "nobody looked"), no entry for `cls`, or a
  ##   `resolved` that is not a bool cannot be read.
  ## * the class's `/src/<chain>/<codeHash>/current.json` pointer. A published
  ##   pointer that names a bundle names one the ingest wrote for the class, which
  ##   carries its `attestation.debugDigest` and `attestation.binding`: the class
  ##   resolved, whatever its binding is. A WITHDRAWAL (`pkWithheld`) names no
  ##   bundle and says only that the class is shown at the bytecode level, which
  ##   a class is whether or not it resolved, so it says nothing either way and
  ##   the artifact records decide. Any other published pointer, including one
  ##   that is malformed, reads as resolved. A pointer the store fails to read
  ##   cannot be read.
  ##
  ## This answer only decides whether the page is GATED. It never makes a class
  ## shown: which classes are withheld is `withheldClasses`, from the pointer and
  ## its bundle alone, and a withdrawal withholds its class whatever the records
  ## say. Unresolved is the only answer that lets a withheld class leave the page
  ## ungated, so every doubt reads as `crUnreadable` or `crResolved`.
  let pointer = info.store.getJson(sourceBundlePointerPath(info.slug, cls))
  if pointer.error.len > 0: return crUnreadable
  if pointer.found and
     readSourcePointer(pointer.node, info.slug, cls).kind != pkWithheld:
    return crResolved
  let replay = facts.native{"replay"}
  let arts = (if replay != nil and replay.kind == JObject: replay{"artifacts"}
              else: nil)
  if arts == nil or arts.kind != JArray: return crUnreadable
  var seen = false
  for a in arts:
    if a.kind != JObject or a{"contractClassId"}.getStr != cls: continue
    let r = a{"resolved"}
    if r == nil or r.kind != JBool: return crUnreadable
    if r.getBool: return crResolved
    seen = true
  if seen: crUnresolved else: crUnreadable

proc gateTraceView*(info: ChainInfo, v: TransactionView, t: var TraceView) =
  ## THE DEBUG-DERIVED HALF OF A TRACE VIEW, THROUGH THE SAME DECISION AS ITS
  ## BUNDLES. The bundles were already resolved through the rule; the positions and
  ## the call frames are trace objects, written before anything was decided about a
  ## class, so a tree written before the rule still carries a withheld class's
  ## function names, paths, lines and positions. Where the rule judges the chain:
  ##
  ## * a call frame that carries anything from debug information
  ##   (`source_display.frameFromDebug`) keeps only what the recording measured
  ##   unless its class may be shown: its name becomes `BytecodeFrameName`, its
  ##   path, line, arguments and fold marks are cleared;
  ## * a step keeps its position only in a file of a bundle shown for the class it
  ##   ran in (`keepClassPositions`);
  ## * with no bundle shown, the positions are dropped and the manifest's
  ##   `sourceLevel` claim is not honoured, and with any class withheld that claim
  ##   is not honoured either, so the pane falls to the instruction listing.
  ##
  ## A frame or a step no recorded contract address places is treated as shown only
  ## while the transaction executed at least one class and none is withheld.
  ##
  ## The classes are this generation's (`boundCodeEdges`): a transaction whose txstate
  ## withholds its source binds none, so every frame is stripped and every position
  ## dropped, whatever the class pointers admit.
  if not sourceDisplayJudges(info.session): return
  var classOf = initTable[string, string]()
  var hashes: seq[string]
  # An edge with an address and no class: the transaction ran a contract whose class
  # the records do not give.
  var unmapped = false
  for e in boundCodeEdges(v):
    if e.codeHash.len == 0:
      if e.address.len > 0: unmapped = true
      continue
    if e.address.len > 0: classOf[e.address.toLowerAscii] = e.codeHash
    if e.codeHash notin hashes: hashes.add e.codeHash
  let withheld = withheldClasses(info, hashes)
  # A frame no recorded address places is shown only while some executed class is
  # shown and none is withheld: with no code edge at all, nothing is shown.
  proc shownClass(cls: string): bool =
    if cls.len == 0: hashes.len > 0 and withheld.len == 0 else: cls notin withheld
  # THE FRAMES, on a copy: the view's node is the store's cached object.
  var spans: seq[FrameSpan]
  if t.callFrames != nil and t.callFrames.kind == JObject:
    t.callFrames = t.callFrames.copy
    let arr = t.callFrames{"frame"}
    if arr != nil and arr.kind == JArray:
      for f in arr:
        if f.kind != JObject: continue
        let e = f{"endStep"}
        spans.add FrameSpan(step: f{"step"}.getInt(0),
          endStep: (if e != nil and e.kind == JInt: e.getInt else: -1),
          depth: f{"depth"}.getInt(0), address: f{"contractAddress"}.getStr)
        if not frameFromDebug(f{"name"}, f{"path"}, f{"line"}, f{"args"}): continue
        let cls = classOf.getOrDefault(f{"contractAddress"}.getStr.toLowerAscii)
        if shownClass(cls): continue
        stripDebugFromFrame(f)
      retallyFolds(t.callFrames)
  # THE SAME DECISION, FOR THE ENGINE'S PANES. The engine reads the container,
  # whatever the tree publishes beside it, so the page is gated by the decision
  # and the class records, not by what the published call trace carries. It is
  # gated when a withheld class (`shownClass` false) RESOLVED, or when its
  # records cannot be read (`classRecordsOf`), and when no executed class is
  # known at all (with no code edge, `shownClass` shows nothing).
  #
  # A withheld class that resolved to NO artifact leaves the page ungated, and
  # that is safe: it contributes no debug-derived data to the container. The
  # runtime writes Noir names, files and lines only from the source map of a
  # class that is bound and admitted, and older recorders took names only from a
  # resolved class's source map; the deploy-time container scan checks the same.
  #
  # The call-trace rows carry no contract address, so the gate lists the steps
  # whose class is shown, attributed from these frames exactly as the positions
  # below are and judged by the same `shownClass`; with no frames, no step is
  # attributed and none is shown.
  # A frame at an address no code edge names ran a contract whose class the
  # records do not give: unknown, so the page is gated and its steps (attributed
  # to no class) are not shown. So did a code edge that names no class, whether or
  # not a frame says when it ran.
  for sp in spans:
    if sp.address.len > 0 and sp.address.toLowerAscii notin classOf:
      unmapped = true
  var gatedByRecords = hashes.len == 0 or unmapped
  for cls in withheld:
    if classRecordsOf(info, v.facts, cls) != crUnresolved:
      gatedByRecords = true
      break
  if gatedByRecords:
    var steps = t.steps
    for s in spans: steps = max(steps, max(s.step, s.endStep))
    let pid = (if t.positions != nil and t.positions.kind == JObject:
                 t.positions{"pathId"} else: nil)
    if pid != nil and pid.kind == JArray: steps = max(steps, pid.len)
    proc liveShown(cls: string): bool =
      if cls.len == 0 and unmapped: false else: shownClass(cls)
    t.liveFrameGate = liveFrameGateFor(stepClasses(spans, steps, classOf),
                                       liveShown)
  if t.sourceBundles.len == 0:
    t.positions = nil
    t.sourceLevel = false
    return
  if withheld.len > 0: t.sourceLevel = false
  # THE POSITIONS, keyed by the class each step ran in.
  if t.positions != nil and t.positions.kind == JObject:
    let pos = t.positions
    let pid = pos{"pathId"}
    let pln = pos{"line"}
    let pcol = pos{"column"}
    if pid == nil or pid.kind != JArray or pln == nil or pln.kind != JArray or
       pcol == nil or pcol.kind != JArray or pln.len != pid.len or pcol.len != pid.len:
      t.positions = nil
    else:
      var filesOf = initTable[string, Table[string, string]]()
      var allFiles = initTable[string, string]()
      for b in t.sourceBundles:
        let cls = b{"codeHash"}.getStr
        let srcs = b{"sources"}
        if cls.len == 0 or srcs == nil or srcs.kind != JObject: continue
        for path, entry in srcs:
          let content = entry{"content"}.getStr
          filesOf.mgetOrPut(cls, initTable[string, string]())[path] = content
          allFiles[path] = content
      let kept = keepClassPositions(pid, pln, pcol, pos{"paths"}, filesOf,
        stepClasses(spans, pid.len, classOf),
        (if withheld.len > 0: initTable[string, string]() else: allFiles))
      if kept.dropped > 0:
        let gated = pos.copy
        gated["pathId"] = kept.pathId
        gated["line"] = kept.line
        gated["column"] = kept.column
        gated["paths"] = kept.paths
        if gated{"positioned"} != nil: gated["positioned"] = %kept.kept
        t.positions = gated
        t.sourceLevel = false

proc traceView*(r: DataRoot, info: ChainInfo, hash: string;
                selector = ""): TraceView =
  ## Resolve the execution a Debug affordance would open, and the source
  ## bundle that makes its positions legible.
  ##
  ## With no selector this follows `bestTrace` — "the strongest first, so a
  ## transaction whose private half is absent and whose public half is ready
  ## opens the public half". That is the behaviour §7.1's private/public split
  ## needs: the route lands in the half that can be debugged, and the metadata
  ## pane still states that the other half is structurally absent.
  let tr = transaction(info.store, info.session, hash)
  if tr.outcome != roFound:
    raise newException(DataPlaneError, "transaction " & hash & ": " & tr.reason)
  let traces = resolveTraces(info.store, info.session, tr.view,
                             probeOnDemand = false)
  var idx = -1
  if selector.len > 0:
    for i, t in traces:
      if t.selector == selector: idx = i
  else:
    idx = bestTrace(traces)
  if idx < 0:
    # No frames were read, so nothing was decided about any step: the strict gate.
    return TraceView(outcome: tvNone, liveFrameGate: LiveFrameGate(gated: true),
      reason: "no execution to open for " & hash &
              (if selector.len > 0: " (selector '" & selector & "')" else: ""))

  let t = traces[idx]
  result.selector = t.selector
  result.availability = t.availability
  result.reason = t.reason
  # ONLY A CONTAINER WHOSE MANIFEST IS AT THE DERIVED ADDRESS. The address is a
  # function of the display decision (`trace.resolveExec`), and it is derived
  # before anything is fetched. Where no readable manifest is there, the page
  # names no container: the engine is never pointed at an address that holds
  # nothing, and no other address is offered in its place.
  result.containerPath = (if t.hasManifest: t.containerPath else: "")
  result.containerBytes = containerBytes(t)
  result.contentHash = contentHash(t)
  result.reconstructed = t.reconstructed
  result.outcome =
    if isReplayable(t): tvReplayable
    elif t.kind == trkOnDemand: tvPending
    else: tvNone
  if t.hasValidation: result.validationStatus = $t.validation.status
  if t.hasManifest: result.validationOracle = t.manifest.validationOracle

  # ONLY FOR A TRACE THERE IS SOMETHING TO OPEN. An `absent` or `on-demand`
  # resolution derives no artifact address, so asking would be a request built
  # from an empty id — and §2.3a's rule that a terminal state fetches nothing
  # is the reason `resolveExec` returns before deriving one.
  if isReplayable(t) and t.instructionsPath.len > 0:
    let ins = info.store.getJson(t.instructionsPath)
    if ins.found and ins.error.len == 0: result.instructions = ins.node
  # Fetched on the same terms as the listing above and never in place of it:
  # both are resolved, and `debugSessionFor` picks. A tree that publishes
  # positions almost always publishes instructions too, and the pane that ends
  # up with source simply leaves the listing unread.
  if isReplayable(t) and t.positionsPath.len > 0:
    let pos = info.store.getJson(t.positionsPath)
    if pos.found and pos.error.len == 0: result.positions = pos.node
  # The frames, on the same terms and independently of whichever of the two
  # above won the Code pane. A source-level recording and an instruction-level
  # one both have a call structure, so this is never the loser of a contest.
  if isReplayable(t) and t.calltracePath.len > 0:
    let ct = info.store.getJson(t.calltracePath)
    if ct.found and ct.error.len == 0: result.callFrames = ct.node
  if t.hasManifest:
    result.steps = t.manifest.execution.steps
    result.frames = t.manifest.execution.frames
    result.truncated = t.manifest.execution.truncated
    result.sourceLevel = t.manifest.execution.sourceLevel
    result.ending = t.manifest.execution.ending
    result.languages = t.manifest.execution.languages

  # The source bundle the manifest recommends for EVERY code hash the
  # transaction executed (Source-Resolution.md §6: "resolve sources for every
  # code hash the execution actually entered"). Each is resolved through the
  # same order — the manifest's recommendation, then the chain's pointer — and
  # checked the same way. `sourceBundle` and its reason keep describing the
  # FIRST code hash, as they always did; `sourceBundles` is the whole set.
  # This generation's classes (`displayedCodeHashes`): none for a withheld transaction.
  let hashes = displayedCodeHashes(tr.view)
  if tr.view.sourceWithheld.len > 0:
    result.sourceBundleReason = TxSourceWithheldReason
    gateTraceView(info, tr.view, result)
    return
  if hashes.len == 0:
    result.sourceBundleReason = "this transaction executed no contract code"
    # No class to show, so the positions, the frames and the claim go through the
    # same gate as every other trace view.
    gateTraceView(info, tr.view, result)
    return
  # EVERY BUNDLE ONLY WHERE THE POSITIONS CAN PLACE A STEP IN IT. A Move position
  # stream (`move-positions/1`, `move-disassembly-positions/1`) names each step's
  # module file, so a document for every module is what lets the pane follow the
  # session across modules. Every other stream positions steps in the first code
  # hash's document only, so further bundles would be pages of text no step can
  # mark — and on Starknet they tripled two debug pages (24.9 and 32.7 MB to 86.1
  # and 65.6 MB), past Cloudflare Pages' 25 MiB file limit and the journey visit
  # budget (#102, #103). Those chains keep the one bundle they always had.
  let everyBundle = result.positions != nil and
    result.positions.kind == JObject and
    result.positions{"schema"}.getStr in ["move-positions/1",
                                          "move-disassembly-positions/1"]
  for i, h in hashes:
    if i > 0 and not everyBundle: break
    # THROUGH THE SOURCE-DISPLAY RULE (`resolveDisplayedSourceBundle`): where it
    # judges the chain, the class's pointer and its bundle decide, and a withheld
    # class resolves to no bundle at all.
    let reference = resolveDisplayedSourceBundle(info.store, info.session, t.manifest,
                                                 t.hasManifest, h)
    if reference.origin == bsNone:
      if i == 0: result.sourceBundleReason = reference.reason
      continue
    let fetched = fetchSourceBundle(info.store, reference)
    case fetched.outcome
    of boLoaded:
      let raw = info.store.getJson(reference.path)
      if raw.found and raw.error.len == 0:
        result.sourceBundles.add raw.node
        if i == 0: result.sourceBundle = raw.node
      elif i == 0:
        result.sourceBundleReason = raw.error
    else:
      # `boMismatched` in particular is REFUSED, never displayed: a bundle filed
      # under a different code hash would attribute source to code that never
      # ran (Source-Resolution.md §4).
      if i == 0: result.sourceBundleReason = fetched.reason
  gateTraceView(info, tr.view, result)

# ── the chain registry, as the /chains capability inventory ────────────────
#
# Page-Descriptions §3: "This page must be generated from the registry, never
# hand-maintained, so it cannot drift from reality." So every column below is
# read from a published object — the registry row for the recorder pin, the
# sealed generation's summary for coverage and freshness — and there is no
# literal chain name, tier or note anywhere in the view that renders it.

type
  ChainRow* = object
    ## One row of `/chains`. `opened = false` is a real row, not a skipped one:
    ## a chain the registry publishes and whose pointer cannot be resolved is
    ## exactly the case a capability inventory exists to disclose.
    slug*: string
    opened*: bool
    reason*: string
    info*: ChainInfo

proc chainRows*(r: DataRoot): seq[ChainRow] =
  for slug in chains(r):
    let opened = openChain(r.storeFor(slug), slug)
    if opened.outcome != ooOpened:
      result.add ChainRow(slug: slug, opened: false, reason: opened.reason)
    else:
      result.add ChainRow(slug: slug, opened: true, info: chainInfo(r, slug))

# ── labels: names, keyed outside the generation (§2.1a) ────────────────────

type
  LabelRow* = object
    ## One entry of `/d/{chain}/labels/{shard}.json` — a NAME for an address,
    ## with the provenance that ranks it (Search-And-Routing §6.2).
    id*, kind*, name*, symbol*, provenance*: string

proc labels*(r: DataRoot, chain: string): seq[LabelRow] =
  ## Every published label for a chain, in published order.
  ##
  ## Labels are deliberately outside the generation (§2.1a: "cosmetic naming
  ## cannot make a page incorrect, only less annotated"), so this read does not
  ## take a `ChainInfo` and a missing shard is silence rather than an error.
  var shard = 0
  while true:
    let res = r.storeFor(chain).getJson("d/" & chain & "/labels/" & $shard & ".json")
    if not res.found: break
    if res.error.len == 0 and not res.node.isNil and res.node.kind == JObject and
       res.node.hasKey("labels") and res.node["labels"].kind == JArray:
      for l in res.node["labels"]:
        result.add LabelRow(
          id: l{"id"}.getStr, kind: l{"kind"}.getStr, name: l{"name"}.getStr,
          symbol: l{"symbol"}.getStr, provenance: l{"provenance"}.getStr)
    inc shard

proc labelFor*(rows: seq[LabelRow], id: string): LabelRow =
  for l in rows:
    if l.id == id: return l

# ── the capability tour ────────────────────────────────────────────────────

proc tour*(r: DataRoot, info: ChainInfo): seq[TourRow] =
  ## The chain's capability tour, in the order the generation published it.
  ##
  ## Read from the pinned generation and not from a compiled-in copy of
  ## `fixtures/trace/tour/manifest.json`, for the reason every other read on a
  ## rendered page is: a tour whose transaction hashes came from somewhere other
  ## than the tree would go on rendering links after the tree stopped publishing
  ## them, and each dead link would be a session that does not open.
  ##
  ## A chain with no `tour.json` has no tour — an empty result, not an error.
  ## Every chain but the demo one is in that case and always will be: a tour is
  ## a claim about programs someone wrote to be read, and a captured chain has
  ## none.
  let res = info.store.getJson(
    "d/" & info.slug & "/g/" & info.generation & "/tour.json")
  if not res.found or res.error.len > 0 or res.node.isNil or
     res.node.kind != JObject or not res.node.hasKey("programs"):
    return
  for p in res.node["programs"]:
    var row = TourRow(
      id: p{"id"}.getStr, title: p{"title"}.getStr,
      summary: p{"summary"}.getStr, tx: p{"tx"}.getStr,
      steps: p{"steps"}.getInt, calls: p{"calls"}.getInt)
    if p.hasKey("capabilities") and p["capabilities"].kind == JArray:
      for c in p["capabilities"]: row.capabilities.add c.getStr
    if p.hasKey("language") and p["language"].kind == JArray:
      for l in p["language"]: row.language.add l.getStr
    # A row without a transaction is a row whose link goes nowhere. Drop it
    # rather than render a control that cannot be used.
    if row.id.len > 0 and row.tx.len > 0:
      result.add row

# ── address history: block-range segments, never ordinal pages (§2.2) ──────

type
  UntracedEntry* = object
    ## One transaction the CHAIN recorded for this address below the window,
    ## which this tree holds no container for (§5.2 `addressHistory`).
    txHash*: string
    blockNumber*: int
    timestamp*: int     ## 0 when the chain recorded none
    failed*: bool

  AddressSegmentRow* = object
    ## One immutable block-range page of an address's history.
    path*: string
    fromBlock*, toBlock*: int
    transactions*: seq[string]
    untraced*: seq[UntracedEntry]
      ## The chain's own history below the window, on the oldest segment only.
      ## Empty on every other segment and on every chain whose producer
      ## carries none.
    complete*: bool     ## on an untraced segment: nothing older exists
    limit*: int         ## on an untraced segment: how many entries were asked for
    loaded*: bool
      ## `false` when the generation listed the segment and the object did not
      ## resolve. The row is still returned: dropping it would make the page
      ## silently shorter and make "older" step over a gap nobody was told
      ## about.

  AddressView* = object
    ## What `/{chain}/address/{address}` renders, at ONE segment.
    ##
    ## Deliberately not "the address's transactions": §2.2 stores history as
    ## segments keyed by block range precisely so that a page costs one segment
    ## rather than a whole history, and a projection that flattened them would
    ## put the cap back that the storage layout exists to remove.
    address*: string
    indexed*: bool
    reason*: string
    segmentPaths*: seq[string]   ## in the generation's display order, newest first
    index*: int                  ## which segment this view is positioned on, -1 for none
    segment*: AddressSegmentRow
    historyComplete*: bool
      ## Whether the list reaches back to the address's FIRST transaction. True
      ## only when the tree says so: the oldest segment is the chain's own history
      ## with `complete` set (§5.2 `addressHistory`), or the export's blocks run
      ## unbroken from block 0. Otherwise the list is the transactions this export
      ## recorded, and §5.2 reads a tree with no `addressHistory` as "the window
      ## only". A page that called that list "complete history" made a claim the tree
      ## did not support. Starknet is the case that made it visible: its nodes
      ## answer no per-address query at all.
    coveredBlocks*, coveredFrom*, coveredTo*: int
      ## When `historyComplete` is false: how many blocks this export holds, and
      ## its lowest and highest. The blocks may be several disjoint windows, so
      ## the count is stated with the bounds rather than implied by them. Zero
      ## when the history is complete, or when no block is published.

proc addressSegmentPaths*(r: DataRoot, info: ChainInfo,
                          address: string): tuple[found: bool, reason: string,
                                                  paths: seq[string]] =
  ## The generation's segment list for an address. ONE read, whatever the
  ## length of the history.
  let res = info.store.getJson(addressIndexPathFor(info.session, address))
  if not res.found:
    return (false,
      address & " has no history in generation " & info.generation &
      " of " & info.slug, @[])
  if res.error.len > 0 or res.node.isNil or res.node.kind != JObject:
    return (false,
      (if res.error.len > 0: res.error else: "address index is not an object"),
      @[])
  var paths: seq[string]
  if res.node.hasKey("segments") and res.node["segments"].kind == JArray:
    for p in res.node["segments"]:
      if p.kind == JString and p.getStr.len > 0: paths.add p.getStr
  (true, "", paths)

proc readAddressSegment*(info: ChainInfo, path: string): AddressSegmentRow =
  ## One segment object, read from the chain's own origin.
  ##
  ## TAKES THE `ChainInfo` AND NOT THE `DataRoot`, and the change is the reason
  ## the parameter is a different TYPE rather than a renamed one: a segment
  ## path is chain-scoped (`d/{chain}/seg/…`) while a `DataRoot` is not, so the
  ## old shape read a chain's object through whatever store the root defaulted
  ## to. That was invisible while there was one store and is a wrong-origin
  ## read the moment there are two. Changing the type forces every call site to
  ## name the chain it is reading for; a defaulted overload would have kept the
  ## bug reachable and spelled the same.
  result.path = path
  let res = info.store.getJson(path)
  if not res.found or res.error.len > 0 or res.node.isNil or
     res.node.kind != JObject:
    return
  result.loaded = true
  result.fromBlock = res.node{"fromBlock"}.getInt
  result.toBlock = res.node{"toBlock"}.getInt
  if res.node.hasKey("transactions") and res.node["transactions"].kind == JArray:
    for t in res.node["transactions"]:
      if t.kind == JString: result.transactions.add t.getStr
  if res.node.hasKey("untraced") and res.node["untraced"].kind == JArray:
    for e in res.node["untraced"]:
      if e.kind != JObject or e{"txHash"}.getStr.len == 0: continue
      result.untraced.add UntracedEntry(txHash: e{"txHash"}.getStr,
        blockNumber: e{"blockNumber"}.getInt, timestamp: e{"timestamp"}.getInt,
        failed: e{"failed"}.getBool)
    result.complete = res.node{"complete"}.getBool
    result.limit = res.node{"limit"}.getInt

func segmentIdOf*(path: string): string =
  ## The cursor a segment's published PATH carries, its block range, read out of the
  ## path rather than recomputed from the object — so a page link cannot name a range
  ## the generation did not list. The content hash in the name is not part of it: the
  ## page of a range keeps its URL when the range's content changes.
  addressSegmentName(path).blocks

func segmentId*(row: AddressSegmentRow): string =
  ## The cursor a paged URL carries: the block range itself.
  ##
  ## §2.2 rules out ordinal pages, so the page's identity in the URL is the
  ## same thing the object's identity is — a range of block numbers — and
  ## `?page=3` never exists to go stale when backfill discovers older history.
  $row.fromBlock & "-" & $row.toBlock

proc addressView*(r: DataRoot, info: ChainInfo, address: string;
                  segmentId = ""): AddressView =
  ## The address page at one segment: the newest by default, or the one whose
  ## block range the URL names.
  result.address = address
  result.index = -1
  let listed = addressSegmentPaths(r, info, address)
  result.indexed = listed.found
  result.reason = listed.reason
  result.segmentPaths = listed.paths
  if not listed.found or listed.paths.len == 0: return
  var want = 0
  if segmentId.len > 0:
    want = -1
    for i, p in listed.paths:
      # The cursor is read out of the published path rather than re-derived.
      if segmentIdOf(p) == segmentId: want = i; break
    if want < 0:
      result.indexed = false
      result.reason = "no segment " & segmentId & " in " & address &
                      "'s history at generation " & info.generation
      return
  result.index = want
  # One segment read, for the one page being rendered. The naive shape — load
  # every segment, then show one page of it — makes per-page cost grow with the
  # length of the history, which is what `e2e_address_history_pagination_has_no_cap`
  # measures at depths 0, 1, 2500 and 4999 over a hundred thousand transactions.
  # That shape was briefly here as a deliberate mutation to prove the test bites;
  # it bit, and this is the implementation.
  result.segment = readAddressSegment(info, listed.paths[want])
  # THE LIST'S SCOPE, which the page must state and must not round up.
  #
  # NO EXTRA SEGMENT READ ON A WINDOW-ONLY TREE, which is what
  # `e2e_address_history_pagination_has_no_cap` holds this page to: ONE segment
  # per page. The first version read the oldest segment on every page to look for
  # `complete`; that test caught it as two segment reads per page, and as one
  # page (the oldest) cheaper than the rest. The height map is read instead. It is
  # one object per epoch, constant in the depth of the address's history. Only a
  # segment whose range lies BELOW the window can be the chain's own history
  # (S5-ADDRESS-HISTORY-BELOW-WINDOW), so the oldest segment is read only when its
  # path, which states its range, puts it there.
  var lo = high(int)
  var hi = -1
  var n = 0
  for b in blockRefsNewestFirst(info.store, info.session):
    inc n
    lo = min(lo, b.height)
    hi = max(hi, b.height)
  if n > 0 and lo == 0 and n == hi - lo + 1:
    result.historyComplete = true
    return
  var top = -1
  for part in segmentIdOf(listed.paths[^1]).split('-'):
    try: top = max(top, parseInt(part))
    except ValueError: discard
  # `n > 0`: with no published block there is no window for a segment to lie below.
  if n > 0 and top >= 0 and top < lo:
    let oldest = if want == listed.paths.high: result.segment
                 else: readAddressSegment(info, listed.paths[^1])
    if oldest.complete:
      result.historyComplete = true
      return
  if n > 0:
    result.coveredBlocks = n
    result.coveredFrom = lo
    result.coveredTo = hi

proc addressRows*(r: DataRoot, info: ChainInfo, v: AddressView): seq[TxRow] =
  ## The transactions of the segment this view is positioned on.
  if v.index < 0: return
  for h in v.segment.transactions:
    if info.store.get(txFactsPath(info.slug, h,
                              info.session.identifierEncoding)).found:
      result.add txRow(r, info, h)

proc codeHashesAt*(r: DataRoot, info: ChainInfo, address: string,
                   rows: seq[TxRow]): seq[string] =
  ## The code hashes bound to THIS address by the transactions on this page.
  ##
  ## Filtered by address rather than taking every hash a transaction touched:
  ## a transaction that also called three other contracts would otherwise make
  ## this address look verified because somebody else's code is
  ## (`viewmodel/address_vm.codeHashesFor`, same rule, same reason).
  for row in rows:
    let tr = transaction(info.store, info.session, row.hash)
    if tr.outcome != roFound: continue
    # This generation's bindings: a withheld transaction binds no address to a class.
    for e in boundCodeEdges(tr.view):
      if e.address == address and e.codeHash.len > 0 and e.codeHash notin result:
        result.add e.codeHash

# ── verified source, by code hash (Source-Resolution.md §5) ────────────────

type
  SourceFile* = object
    path*, content*: string

  SourceBundleView* = object
    ## `/{chain}/address/{address}/code`'s subject. `resolved = false` is §14's
    ## "No verified source" row, and it carries the reason rather than an empty
    ## file tree.
    codeHash*: string
    resolved*: bool
    reason*: string
    origin*: string          ## which resolution route found it
    sourceBundleId*: string
    path*: string
    match*: string
    provider*, language*: string
    compilerName*, compilerVersion*: string
    files*: seq[SourceFile]

proc sourceBundleAt*(r: DataRoot, info: ChainInfo, codeHash: string): SourceBundleView =
  ## Resolve a code hash to its best published bundle.
  ##
  ## Through the pointer (`/src/{chain}/{codeHash}/current.json`) rather than
  ## through a manifest: this page is about the code at an address, and an
  ## address is not an execution — there may be no trace to carry a
  ## recommendation. `resolveDisplayedSourceBundle` owns the order and the
  ## source-display rule, and is given no manifest, which is the same function
  ## `traceView` calls with one: where the rule judges the chain, a class whose
  ## pointer is absent or names a bundle without an admissible binding has no
  ## source on this page either.
  let chain = info.slug
  result.codeHash = codeHash
  let reference = resolveDisplayedSourceBundle(info.store, info.session, TraceManifest(),
                                               false, codeHash)
  result.origin = $reference.origin
  result.sourceBundleId = reference.sourceBundleId
  result.path = reference.path
  if reference.origin == bsNone:
    result.reason = reference.reason
    return
  let fetched = fetchSourceBundle(info.store, reference)
  if fetched.outcome != boLoaded:
    # `boMismatched` in particular is REFUSED rather than displayed: a bundle
    # filed under a different code hash would attribute source to code that
    # never ran (Source-Resolution.md §4).
    result.reason = fetched.reason
    return
  result.resolved = true
  result.match = $fetched.bundle.match
  result.provider = fetched.bundle.provider
  result.language = fetched.bundle.language
  result.compilerName = fetched.bundle.compilerName
  result.compilerVersion = fetched.bundle.compilerVersion
  if not fetched.bundle.sources.isNil and fetched.bundle.sources.kind == JObject:
    var paths: seq[string]
    for p, _ in fetched.bundle.sources: paths.add p
    paths.sort()
    for p in paths:
      result.files.add SourceFile(path: p,
        content: fetched.bundle.sources[p]{"content"}.getStr)

proc deploymentsOf*(r: DataRoot, info: ChainInfo, codeHash: string): seq[string] =
  ## Every address in this generation's address index that is bound to the same
  ## code hash — §10's "Deployments: other addresses sharing this code hash".
  ##
  ## Walked from the sealed root's `addr` map, which is the published
  ## enumeration of the generation's addresses, so this is a read of the data
  ## plane and not a directory listing.
  for rel in info.session.root.addrPaths:
    let res = info.store.getJson(rel)
    if not res.found or res.error.len > 0 or res.node.isNil: continue
    if res.node.kind != JObject: continue
    let address = res.node{"address"}.getStr
    if address.len == 0 or address in result: continue
    var segs: seq[string]
    if res.node.hasKey("segments") and res.node["segments"].kind == JArray:
      for p in res.node["segments"]:
        if p.kind == JString: segs.add p.getStr
    if segs.len == 0: continue
    # The newest segment is enough to decide whether this address carries the
    # code hash: a code edge binds an address to code, and the binding is on
    # every transaction that ran it.
    let seg = readAddressSegment(info, segs[0])
    for h in seg.transactions:
      let tr = transaction(info.store, info.session, h)
      if tr.outcome != roFound: continue
      for e in boundCodeEdges(tr.view):
        if e.address == address and e.codeHash == codeHash:
          result.add address
          break
    if address in result: continue

proc addressesInGeneration*(r: DataRoot, info: ChainInfo): seq[string] =
  ## Every address the sealed generation indexes, in the root's own order.
  for rel in info.session.root.addrPaths:
    let res = info.store.getJson(rel)
    if not res.found or res.error.len > 0 or res.node.isNil: continue
    if res.node.kind != JObject: continue
    let address = res.node{"address"}.getStr
    if address.len > 0 and address notin result: result.add address
