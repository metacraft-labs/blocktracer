# BlockTracer workspace commands.
# `just` recipes wrap the nimble tasks so the workspace has one entry point.

# `{{rq}}`: the RunQuota bridge (see runquota.just). Heavy test and build
# commands carry it so concurrent sessions on one host share one budget.
import 'runquota.just'

# Run the conformance + publisher + Client SDK + chain-snapshot + registry
# identifier-encoding test suites, and the SDK's bidirectional import lint.
#
# `tests/tidentifierencoding.nim` is the registry's per-chain identifier-encoding
# declaration (Configuration.md §2.1, §2.2). It is HERE and not under `client/`
# for the same reason the snapshot suite is: it drives both registry producers and
# needs no explorer. Its subject is a member that **shard derivation reads**: the
# encoding is declared as data and `contract/shards.nim` takes it as a parameter,
# so the producers, the validator and the browser derive one way from one
# declaration. Two sites still derive from the string and are later steps — the
# hash index (a published wire format, so a migration plus a compatibility window)
# and the capture tooling (which enumerates the tree the index keys, so it follows
# the index).
#
# It still measures §2.2's additive rule, which did not stop mattering when a
# consumer arrived: a reader built against the schema WITHOUT the member behaves
# identically with it, proven against three controls that change a member the same
# reader does know. It also measures the derivation end to end — the published hex
# layout against the algorithm it replaced, a non-hex chain round-tripping from
# producer to client, and the validator reading the tree's own declaration rather
# than its own opinion. Its last suite asserts the boundary as an EQUALITY between
# an enumerated set of consumers and a swept one, and asserts that the two
# string-deriving sites are unchanged; it used to assert that nothing read the
# member at all, went red when the derivation landed, and was replaced rather than
# widened.
#
# `tests/tchainsnapshot.nim` is the reader's side of the producer seam: what
# `ingestSnapshot` accepts, what it refuses BY NAME, and what it must not crash on.
# It is here rather than under `client/` because it needs no explorer, and it is in
# THIS recipe because the defect it pins was found by running the real follower and
# not by any test: a mainnet capture whose `provenance` carries no `l1ChainId`, which
# the reader read by unguarded `prov["…"]` and raised `KeyError` on. Every committed
# fixture and all eight hand-written provenance literals in
# `client/tests/test_chain_provenance.nim` carry the member, so the whole suite was
# blind to it; the fixture here is the follower's own output, byte for byte.
#
# ── `test-searchboot`, WHICH IS THE ONLY GATE THE BROWSER'S RULES HAVE ─────
#
# `client/searchboot/searchboot.nim` computes the object path a search fetches,
# in a tab. It had NO test of any kind — the bundle-freshness gate checks that
# `search.js` is newer than its sources and the SDK boundary lint checks which
# modules it may import, and neither runs one of its rules — because its
# `importjs` boundary makes it uncompilable on the C backend, so every suite here
# had to skip it. `nim js -r` is how it is testable at all, and it takes seconds.
#
# It reaches this gate through the delegation below, for the reason
# Search-And-Routing.md §5 gives: "two requests to resolve any hash on any chain"
# is only true if the client recomputes the SAME object path the producer wrote,
# and since that path is derived from the chain's declared identifier encoding, a
# browser that could not read the declaration would make §5 false for every
# non-hex chain — silently, and only in a tab.
#
# ── AND EVERY CLIENT SUITE, BY DELEGATION AND NOT BY A SECOND LIST ─────────
#
# THE HOLE THIS CLOSES, AND IT IS THE HOLE THIS CAMPAIGN KEEPS FINDING. This
# recipe used to name THREE client suites — `test-searchboot`,
# `test-debug-route` and `test-chain-provenance` — out of the FIFTEEN that
# `client/Justfile`'s `test:` aggregate runs. The twelve it left out included
# `test-instruction-listing`, which carries the strongest landing assertions in
# the repository: a planted `steps + 7` coordinate asserted CLAMPED across all 31
# instruction-level recordings this tree publishes, per subject. A gate that omits
# its own strongest assertions is worse than a gate that omits weak ones, because
# what it certifies is precisely the part nobody checked.
#
# It had happened twice before by the same mechanism, and the two paragraphs this
# replaces are the evidence: `test-debug-route` was added to this recipe with the
# note "the suite is in `client/Justfile`'s `test:` aggregate and CI runs that
# aggregate, so it was never dark — but it was not in THIS recipe", and
# `test-chain-provenance` was added with the same sentence. Three times is not
# three oversights; it is a membership list maintained in two places, which will
# diverge again as surely as it diverged three times already.
#
# SO THE LIST IS GONE. `cd client && just test` is ONE line that runs whatever
# `client/Justfile` declares, in the order it declares it. A suite added there is
# in the operator's gate the moment it is added, and this file cannot be the
# reason it is dark. That is the only shape that makes "all of them" a property of
# the gate rather than a fact about the last person who edited it.
#
# WHAT THE ORDER COSTS, STATED. `just` runs a recipe's dependencies in the order
# they are listed, and `client/Justfile`'s order puts `test-chain-provenance`
# (~37 min) and `test-debug-route` (~9 min) in the middle rather than at the end,
# so a failure in one of the cheap suites after them is learned late. That is a
# real regression against the fail-fast property this recipe's own comments prize,
# and it is accepted rather than fixed HERE, because fixing it here means
# re-listing the fifteen and reintroducing the divergence this change exists to
# remove. If the order is worth changing, change it in `client/Justfile`, where
# the one list lives.
#
# ── THE SLOW SUITES, WHICH ARE STILL IN. LEAVE THEM IN. ────────────────────
#
# `test-chain-provenance` takes ~37 minutes and is worth it: 141 assertions driven
# through the REAL producers — `generate` and `ingestSnapshot` — over the committed
# corpus. It is the only end-to-end check in this repository that grades what the
# shipping path actually publishes rather than a lookalike built by the test, and
# that is not a theoretical advantage: it is what caught the `captures`
# misattribution, and its suite-16 arm is what keeps a synthetic Noir program from
# rendering under a real transaction's hash.
#
# `test-explorer-breadth` is `-d:release` and walks a synthetic address with a
# hundred thousand transactions from its first page to its last, so it is slow for
# a reason nothing cheaper can replace.
#
# DO NOT REMOVE ANY OF THEM FOR SPEED, and do not re-list a subset here to get
# one. If this recipe needs to be fast for some new purpose, add a `just
# test-quick` that stops ABOVE the `cd client` line and leave this one whole — the
# thing that makes a gate worth having is that nobody had to decide to run the
# expensive part. A fast gate that OMITS the landing assertions is the defect
# above with a friendlier name.
test: recordings-test prepare-recordings
    # WHICH TOOLCHAIN THIS RAN ON, printed FIRST and on purpose. Every suite below
    # is `--hints:off`, so without this line a full log contains no evidence of the
    # compiler that produced it — and the distinction is not academic: an ambient
    # Nim 2.2.4 is on `PATH` outside the devshell while the devshell pins 2.2.10,
    # the two compile different trees, and a green log from the wrong one proves
    # nothing about what ships. `Chain-*` milestone notes define their OK-line
    # totals — the per-assertion lines a Nim `unittest` suite prints — as "counted
    # in a log that also states the compiler version"; before this line that
    # definition named evidence this recipe could not produce, and a verification
    # step nobody can perform is a definition that defeats itself.
    #
    # AND THAT TOKEN IS DESCRIBED RATHER THAN SPELLED, ON PURPOSE. `just` echoes a
    # recipe's comment lines as it runs them, so a comment in this body containing
    # the bracketed OK token VERBATIM adds itself to any total taken by grepping a
    # run's output: the comment written to make the figure verifiable would inflate
    # the figure by one. It happened — this block is the one that did it. The echo
    # goes to stderr rather than stdout, so the inflation appears only when the
    # streams are merged, which is exactly how a `2>&1 | grep -c` measurement is
    # taken. Do not write the literal token anywhere in this recipe.
    #
    # NOT PIPED THROUGH `head`: the pipeline's status would be `head`'s, so a
    # missing or broken `nim` would read as a pass on the one line whose whole job
    # is to say which `nim` this is. The extra banner lines are the cost of that.
    nim --version
    # NO CI JOB RUNS THIS RECIPE. The `contract` job runs `nimble test`, so a Nim
    # suite added below must also be added to blocktracer.nimble's `test` task, or
    # it runs only here. `ci/test/ci-coverage.sh` step 1c fails by name on one
    # that is missing there; four were, and three of them went red unseen.
    {{rq}} nim c -r --hints:off tests/tcontract.nim
    # BLAKE3 against the official vectors, natively and as JavaScript.
    {{rq}} nim c -r --hints:off tests/tblake3.nim
    {{rq}} nim js -r --hints:off tests/tblake3.nim
    # The inline JSON island writer, as a property over random hostile values.
    {{rq}} nim c -r --hints:off tests/tislandescape.nim
    {{rq}} nim c -r --hints:off tests/tpublish.nim
    just test-publish-sigterm
    {{rq}} nim c -r --hints:off tests/tclientsdk.nim
    {{rq}} nim c -r --hints:off tests/tchainsnapshot.nim
    # The mutations that must turn tchainsnapshot's executed-class suite red
    # (Source-Resolution §4.4): the binding rule, its display gate in the ingest, the
    # client and the validator.
    {{rq}} tools/chain/executed-class-gate-mutation-test.sh
    {{rq}} nim c -r --hints:off tests/tidentifierencoding.nim
    {{rq}} nim c -r --hints:off tests/tchainprofile.nim
    # Epoch shards carried forward by path, and the SDK reading through the listing
    # (Static-Site-Architecture §2.1, amended 2026-12-02).
    {{rq}} nim c -r --hints:off tests/tepochshards.nim
    # A delta over a generation written before the class-decision rule (§2.1a), published.
    {{rq}} nim c -r --hints:off tests/tunmarkedbase.nim
    {{rq}} nim c -r --hints:off tests/tscanonce.nim
    # THE TRANSPORT ENCODING OF A PUBLISHED CONTAINER (CCP-6). Its own suite because
    # the property is a RELATION across five modules — the pure policy, the brotli
    # codec, the publication, the producer-side kit and the consumer-side kit — and a
    # per-module suite would have each half agreeing with its own idea of what the
    # other does. That is the shape the campaign behind it spent two weeks undoing,
    # with three byte figures that had become one.
    {{rq}} nim c -r --hints:off tests/tcontainerencoding.nim
    {{rq}} nim c -r --hints:off tests/tservedcontainer.nim
    {{rq}} nim c -r --hints:off tests/tunpackedrecord.nim
    ci/test/client-sdk-boundary.sh
    ci/test/client-sdk-boundary-test.sh
    # ALL FIFTEEN CLIENT SUITES, BY DELEGATION. See the block above this recipe
    # for why this is one line and not fifteen: a membership list kept in two
    # files diverged three separate times, and the third time it cost the gate
    # the strongest landing assertions in the repository.
    cd client && just test

# The gate for the `{{rq}}` bridge itself: three `just test` sessions on one
# RunQuota budget never exceed it and the high-priority one is served first
# (`ci/test/runquota-bridge-test.sh`), then the same run with the bridge
# stripped from the Justfiles, which must fail. Needs a `runquota` with the
# `run` verb and `runquotad` on PATH (or in RUNQUOTA_BIN_DIR).
test-runquota-bridge:
    bash ci/test/runquota-bridge-test.sh --require
    bash ci/test/runquota-bridge-test.sh --require --mutate-drop-bridge

# ── the chain capture tooling's own selftests ──────────────────────────────
#
# Each suite below declares its own assertion count, and `refusal-selftest`
# checks each one against the suite's own CI step and prints their sum. No count
# and no total is kept in this comment, so a branch that adds assertions to a
# suite never edits it. The suites range over the decisions the capture path
# makes that nothing else can check afterwards:
# which outcome a driver run is (`replay-selftest`), whether a snapshot may be
# called frozen (`freeze-snapshot-selftest`), when a supervised watch is
# allowed to stop (`watch-chain-selftest`), which call frames a container's
# event stream folds (`calltrace-fold-selftest`), whether a payload the
# transaction file store returned is the body that was asked for
# (`backfill-bodies-selftest`), WHY a transaction this pipeline did not
# trace was declined (`refusal-selftest`), whether a range ledger's coverage
# is actually contiguous (`coverage-contiguity-selftest`), which encodings a
# chain may DECLARE its identifiers in (`identifier-encoding-selftest`),
# WHAT WAS ACTUALLY PUBLISHED, as a set of keys rather than as a total
# (`object-set-selftest`), whether the SNAPSHOT READER and the document a
# producer writes against name the same members (`snapshot-contract-selftest`),
# whether a prepared tree's RECORDINGS are in a state worth publishing
# (`chain-health-selftest`), and HOW A YIELD FIGURE IS COUNTED — which fraction of a
# chain's transactions actually trace, over which denominator, against which pinned
# windows (`yield-method-selftest`), and WHETHER THE COMMITTED ETHEREUM INPUT SET
# IS THE INPUT SET IT CLAIMS TO BE — every file hashed against its manifest, the
# three independent block answers cross-checked against each other, and the
# replay endpoint held to never reaching a network even when handed one
# (`eth-rpc-transcript-selftest`), and WHETHER A REGENERATED ETHEREUM CONTAINER IS COMPARED IN A FORM
# THAT ERASES THE RECORDER'S INTERNING ORDER AND NOTHING ELSE
# (`eth-regen-check-selftest`).
#
# `snapshot-contract-selftest` IS THE ONE THAT READS A NIM FILE FROM JAVASCRIPT,
# and it is a suite rather than a review because the alternative is a person
# reading `ingest.nim` and `Data-Contract.md` §5 and agreeing with themselves. The
# measured result of that was §5 naming NINE member paths against a reader that
# consumed 117 over 22 containers — so 108 unnamed, 19 of them by unguarded bracket
# access, which RAISES in Nim rather than answering null. Those are the figures of the
# GAP, measured on 2026-09-17 when it closed, and not of the census, which has grown
# since; the suite PRINTS its current size, which is where a current figure belongs.
# One of the 19's siblings,
# `provenance.l1ChainId`, was omitted by this repository's own live follower, so the
# producer wrote a snapshot the reader crashed on.
#
# THE NINE are the member paths §5 stated as REQUIREMENTS — §5.2's six-row table plus
# `provenance.chain`, `reason` and `refusalReason`, which its prose makes mandatory. The
# reading is spelled out because §5 admits three and only one makes 108 follow: §5.2's
# table alone is six (gap 111), and every member §5 mentions at all is twelve (adding
# `container`, `counts.accountedFor` and `outcome`, none of them stated as a requirement).
# `lib/reader-contract.mjs`, `snapshot-contract-selftest.mjs` and `ci.yml` state the same
# reading. It EXTRACTS
# the consumed set from the reader (`lib/reader-contract.mjs` walks the binding
# stack; `std/json` gives a reader exactly two subscripts and the choice between
# them IS the statement of whether a member is required) and compares it to
# `snapshot-contract.json` for equality in BOTH directions. Its §6 mutates each
# side in turn — including the control the milestone names, a member deleted from
# the SPEC — so a green is a measurement rather than a check that has never been
# shown to fail.
#
# `object-set-selftest` GUARDS A BASELINE THAT IS A COUNT, and a count is the one
# statistic a refactor can hold still while changing what it publishes. The
# zero-regression acceptance criterion is 138,287 objects, and its own control
# says a tree with one object renamed has the same count and must fail. So
# `object-set.mjs` publishes two digests beside the count — over the key set,
# and over the key set bound to its
# content — and this suite is where each of them is watched moving: a rename (same
# count, same bytes), a rewrite (same keys), and two objects SWAPPING contents,
# where the count, the byte total and the key set are all three identical and only
# a path-bound digest can see it. It also refuses the empty-set pass in both
# disguises, unaimed and aimed at an empty tree.
#
# `identifier-encoding-selftest` IS THE JAVASCRIPT HALF OF A FILE WHOSE OTHER HALF
# IS NIM, and that is the whole reason it is a suite rather than a comment.
# `tools/chain/identifier-encodings.json` is a closed set (Configuration.md §2.1,
# §2.2, over Search-And-Routing.md §2's shape table) read on the Nim side with
# `staticRead`, so that side fails the BUILD on a malformed file. The JavaScript
# side has no such backstop, and a shared file whose JavaScript side nothing opens
# drifts there undetected, so the JavaScript read happens now, as a test. The file
# also carries, per member, the TWO rules that member's declaration implies —
# `shardKey`, where a path segment's payload starts, and `case`, how case is
# handled — so the set and the behaviour of its members cannot disagree. Each
# field of both rules has a mutation arm here, including the two CROSS-FIELD case
# constraints: a member may not declare that its case carries identity and then
# fold it away, and may not say its display form is its key form beside a key form
# that preserves.
#
# It is a test and NOT a consumer, and that is now settled rather than pending.
# Derivation and case handling are Nim, compiled to both C and the JS backend from
# one source, so the browser needs no JavaScript reader. The capture tooling looked
# like the one site that would — it open-coded the hex shard rule at three sites —
# and it does not: it ENUMERATES the published shard directories rather than
# recomputing them, which needs no reader of the set at all.
#
# ITS BOUNDARY ARM IS AN EQUALITY, SWEPT AND FLOORED, and it is here rather than
# only in `just test` because THIS is the fast gate. It used to assert that nothing
# read the declaration, resting on five named files; a consumer planted one file
# over from two of them passed every arm while that sentence printed. It now walks
# `src/`, `client/` and `tools/` whole, over TWO sweeps — who reads the registry
# member and who reads the case rule — and compares what it finds for EQUALITY
# against enumerated sets of expected consumers, so an unexpected one fails it and
# so does an expected one that stopped.
#
# THE RULE IT SWEEPS WITH IS NO LONGER WRITTEN TWICE. The extensions, the pruned
# directories, the floors and the allowlists are
# `tools/chain/identifier-encoding-boundary.json`, read by this half AND by
# `tests/tidentifierencoding.nim`. They used to be spelled out in both and compared
# to nothing — they agreed because two independently-maintained copies happened to,
# and one divergence (`redist/`) had already been found and fixed by hand. A shared
# rule is still not enough, because that divergence was about what `dist/` MEANS in
# two sweep implementations rather than about the words: so the Nim half also runs
# this one with `--emit-population` and requires the two swept file lists to be
# identical.
#
# The floors are named in that file and the POPULATION is not, on purpose: both
# halves take their population from git — tracked plus untracked-and-not-ignored —
# so it moves with the working tree, and a number pinned in a comment would go
# stale for anyone holding a scratch file. (This one used to say "80 of 101, 100 of
# 122", and was stale by one within a day.) The floors are what stop an emptied
# sweep reading as a green; the asserted set SIZES are what stop an expected list
# growing one entry at a time.
#
# `coverage-contiguity-selftest` was added to a tool that had a `just` recipe,
# NO test and NO caller. It is kept rather than dropped because a planned
# zero-regression check requires contiguity asserted from the ledger rather
# than inferred from a total — so it has a named future consumer, and a tool with a
# named future consumer and no proof of bite is the shape §4 warns about: its
# entire output is `CONTIGUOUS WITH ZERO GAPS: YES` and an exit code, and
# nothing had ever seen it print NO. Its suite drives all five refusal
# conditions the tool enumerates, each against a control that differs in one
# field, matching the standard the contiguity measurement itself was held to
# (five synthetic failing ledgers).
#
# `refusal-selftest` is ING-3's, and it is here for the same reason the body
# verifier is: the refusal path has never fired in a real run. A 400-block mainnet
# backfill exited 0 with "0 divergent, 0 refused", so every universal claim
# about refusals is vacuously true and a suite that only ran the pipeline
# against a live chain would report green having executed none of it. Every
# member of the closed set is reached there, offline, on every run — including
# the one the milestone singles out, `not-first-in-block`, whose production
# count is zero and whose branch is therefore exercised against a synthetic
# index-3 subject rather than waited for.
#
# `backfill-bodies-selftest` guards a source with NO SECOND OPINION. Aztec transaction bodies
# come from one publisher with no failover, and the only thing between it and
# the corpus is that a correct payload serialises its own hash first — so the
# leading 32 bytes are the key that was requested. That check is the whole of
# the trust model, and a check never observed refusing is indistinguishable
# from `return true`. The suite drives a mismatched payload, a truncated one, a
# 404 and a rate limit against a mock store, and asserts they stay FOUR
# different counts: a hole in the corpus, a corpus that lied, and a run that
# could not ask are three different facts.
#
# THERE IS NO TOTAL IN THIS COMMENT, AND THAT IS DELIBERATE. It used to state
# every suite's count and their sum as one hand-summed line. That line went
# stale three times in the same way — the suites DECLARE their own counts and the
# line was a copy — so `refusal-selftest` was made to check it term by term. A
# checked copy no longer drifted, but it was ONE line that every branch adding an
# assertion to any suite had to edit, so any two such branches conflicted on it.
# The line is gone, and nothing was lost with it: what the checker compared it to
# — each suite's own declared count — is still compared, to that suite's own CI
# step (`ci.yml`), which only that suite's branch edits. `refusal-selftest`
# prints the sum on every run, and it fails if a stored total ever reappears here.
# `git log -p -S'counted assertions' -- Justfile` holds the line's history.
#
# THE RECIPE BODY BELOW IS CHECKED, and so is the directory beside it.
# `refusal-selftest` parses these invocation lines and requires them to be its
# suite registry, in this order; a body it cannot parse, or one that parses to
# nothing, is a failure rather than a silent pass. And every
# `tools/chain/*-selftest.{mjs,sh}` must be either in that registry or in its
# short, commented list of suites deliberately run elsewhere — so a suite that is
# never registered, or one dropped from both the registry and this body, is a red
# rather than a test that quietly stopped running. The same suite also sweeps
# every suite-shaped file under `tools/**` and fails on one that no workflow
# step and no recipe runs, unless it is listed as an exception with a reason.
#
# `yield-method-selftest` IS THE ONE WHOSE SUBJECT IS A COMMITTED READING, and it
# was added because the two readings in `tools/chain/measurements/` were read by
# NOTHING. `git grep -l` for either artifact token found only the files
# themselves. A yield figure — what fraction of a chain's transactions actually
# trace — is the number that decides whether a chain ships, which makes it the
# number most exposed to being chosen after the fact, and the two ways of
# choosing it both produce a figure that looks fine: a sample of transactions
# measures the sampler, and a single aggregate hides two windows moving in
# opposite directions. So the method is `tools/chain/yield-method.json` and
# `tools/chain/lib/yield.mjs` applies it, with the outcome partition IMPORTED
# rather than restated — a second classifier is a second place for the
# denominator to drift.
#
# Four things it watches go red, each against the committed data rather than a
# constructed subject. THE DENOMINATOR IS AN ENUMERATION: driven over a real
# capture, cross-checked against that producer's own tally, and refused when a
# reading's `transactions` is its `traced`. TWO WINDOWS MOVED IN OPPOSITE
# DIRECTIONS BY THE SAME AMOUNT leave every total untouched and are caught by
# the per-window arm alone. BOTH DENOMINATORS, with the distinction MEASURED:
# the corpus supplies committed trees on both sides — four where a population
# the chain never published an execution for makes the two differ, four where
# there is none and they are equal — and both sides are floored, so a check that
# merely printed two numbers could not pass. And A RE-RUN'S VERDICT, which has
# FOUR values and not two, because the measured case needs a third: a re-run of
# the five pinned windows read 208 traced where the reading has 211, three
# transactions moved, all three named, and the driver was observed dying on a
# signal after the VM had already simulated them. `reproduced` would be a lie
# about the figure and `not-reproduced` a lie about the producer. The mechanical
# separator is that a re-run's columns are two kinds: what the chain published
# cannot move between two runs over the same absolute range, and what this run
# achieved can — so a moved CHAIN column is `not-reproduced` however well
# attributed, and that arm is planted.
#
# TWO THINGS ABOUT THAT VERDICT WERE MEASURED AS HOLES AND CLOSED, and they are
# named here because the shape recurs. The attribution reconciled against the
# total movement in `traced` ALONE, and `traced` is a SUM over the traced
# columns — so five rows moving from `replayed` to `divergent` left it untouched
# in that window and were accepted as `differs-environmentally` with the note
# "all attributed", five unexplained divergences and all. It now reconciles PER
# WINDOW over every run column, which is the same cancellation the per-window
# rule already refuses one level up. And `bodyUnavailable`/`notAttempted` were in
# neither column list, so a re-run in which the body store served forty fewer
# bodies compared as identical; they are run columns now. Both arms are planted.
# `yield-method.json`'s `chainColumnsNote` records what the chain/run split does
# NOT establish: `privateOnly` — and `withPublicHalf`, derived from it — is
# decided off a body an off-chain store served and the installed decoder parsed,
# so it has moved for the same chain over the same ranges before; and nothing in
# either artifact anchors the chain's IDENTITY, so a reset testnet reads as a
# producer regression. Three of the five chain columns are sound; those two are
# recorded rather than trusted.
#
# AND A FIGURE IS ONE CHAIN'S. Sui and Aptos are both Move, and a figure pooled
# over them is an average neither has. `Y-ONE-CHAIN` refuses a reading keyed by
# no chain, by several, by a family, VM or recorder token the producers
# declare (`move`, `sui-move`), or by a key no producer declares as a chain's. The control pools an accepted Sui reading and an
# accepted Aptos stand-in under a planted `move` pin, and that rule alone
# refuses it; Aptos, with no reading yet, is reported as having no figure.
#
# THEY WERE REFERENCED BY NOTHING. Not by `just test`, not by any CI job, not
# by `ci-coverage.sh` — whose enumeration covers `ci/test/*.sh` and
# `client/Justfile`'s aggregate and reaches nothing under `tools/`. That is the
# same hole `deploy-gates` was created for after `check-assets-selftest.mjs`
# was found dead, and all of them were in it: the only evidence they could go
# red was that someone had once watched them.
#
# All TWELVE are OFFLINE and toolchain-free — plain node plus bash, a mock node
# for the freeze gate, a mock node AND a mock file store for the body verifier,
# recorded driver output for the replay rule, for the
# fold suite an event stream reconstructed from the committed sidecars rather
# than read out of a `.ct` with `ct-print`, for the health sweep a STAND-IN
# reader so the figure that counts opened recordings can be shown non-zero,
# for the yield method the two committed readings and the committed captures,
# and for the encoding suite nothing
# but files already in this repository — so they run
# on a stock runner and are wired into CI's `deploy-gates` job for exactly the
# reason its header gives: a gate that needs the busy Nix runner to prove it
# can fail is a gate that gets skipped.
# Does publish-r2's publish step hand the publisher the flags the inputs asked for?
#
# The `chain` input shipped with its REFRESH/CHAIN_ARG assembly BELOW the dry-run branch,
# so a dry run of a one-chain publish rehearsed the every-chain path and printed an object
# count for a publish nobody had asked for. Nothing offline exercised either state.
#
# It EXECUTES the decision rather than reading it: the flag-assembly fragment is extracted
# by anchors, the `${{ inputs.* }}` expressions are substituted the way GitHub would, and
# the fragment runs under bash with `blocktracer-publish` stubbed to record its argv. What
# is asserted is the argv the publisher would have received. A static check would assert a
# line position, which a comment can satisfy.
#
# `--workflow <path>` aims it at a copy, which is how its redness was demonstrated: over a
# workflow whose assembly is moved back below the branch it refuses by name.
check-publish-flags *ARGS:
    node tools/deploy/check-publish-flags.mjs {{ARGS}}

# Does every workflow that uploads a site tree run `validate` over that tree first?
#
# Reads publish-r2-site.yml, deploy-cloudflare-pages.yml, r2-staging.yml and
# publish-r2.yml and asserts, per upload job: one step named "Validate the tree about
# to be uploaded (blocktracer_validate)" runs `just validate-release <dir>` over the
# directory the upload step reads, unconditionally, before every upload step, with
# nothing between it and the upload except steps on a read-only allow-list; the
# validate step passes `--pointer-targets` only in publish-r2.yml's render-over-live
# branch; and, in every workflow, `--pointer-targets "$LIVE_ORIGIN"` is an argument
# of the validator's own command line or of check-served-trees.mjs and of no other
# command (the Pages deploy may give the latter its own directory instead); and,
# where the publisher uploads (publish-r2-site.yml, r2-staging.yml, publish-r2.yml),
# the validate step writes the validation receipt and every publisher command reads
# that same receipt. Each workflow is then mutated in memory, and every mutation must
# be refused by the rule it breaks; publish-r2.yml's validate step must also carry its
# own timeout of at most 180 minutes. It checks where the validator runs, not what it
# judges. CI runs it in `deploy-gates`.
check-validate-before-upload:
    node tools/deploy/check-validate-before-upload.mjs

# Nothing the site points at is missing — the gate INCREMENTAL-PUBLISH.md §5 names as
# the prerequisite for the first incremental publish, "not after".
#
# The mirror of `check-recordings-named`: that one asks whether every recording is OFFERED
# by a page, this one asks whether everything a page or the index POINTS AT exists. Three
# rules: every hash the index resolves has a page, and so does every version a chain's
# ledger-version index resolves; every entity link any page draws has a page; and each
# index agrees with its own `meta.json`, which is the comparison that catches
# a half-uploaded index — the one state in which the first rule passes over a subject set
# the publish silently shrank.
#
# `--routes <file>` confines the second rule to the set a partial publish rewrote, which is
# how §5 states it. `--live-origin` is for a render-over-live tree, where the neighbour a
# page names lives in the staged bucket and not in the tree.
#
# Measured over this repository's built tree AS OF 2026-11-02: 288 index entries over 87
# shards resolve, and 288 distinct targets drawn by 381 pages over 1,480 links resolve.
#
# THOSE NUMBERS DESCRIBE A TREE, NOT A COMMIT, and the default `client/dist` can predate
# its own source without saying so. `tools/journeys/run.mjs` refuses exactly that — "a
# journey run over a tree of unknown origin is a true sentence about an artefact nobody
# chose, and reads exactly like a clean sweep" — and this recipe does NOT, because in CI
# it runs over a `site/` built in the same job where staleness cannot arise. Running it
# locally against a stale `client/dist` gives a true answer about the wrong bytes; rebuild
# with `cd client && just export-hydrated` first if the answer is meant to be about HEAD.
check-no-stale-neighbours DIR="client/dist" *ARGS:
    node tools/deploy/check-no-stale-neighbours.mjs --dir {{DIR}} {{ARGS}}

# Thirty-seven arms; nine require a PASS, including a hash whose last nibble is a real
# zero — the false positive that reported 13 stale neighbours over 288 clean entries during
# development — and a stale neighbour that sits OUTSIDE the `--routes` set. Fifteen are
# the ledger-version index (`idx/{chain}/version/`), one fixture per shape a version takes:
# one digit, both sides of a bucket edge, neighbours sharing a bucket, two versions above
# 2^53 that a Number would merge, and the u64 maximum.
#
# FOUR OF THE PASSING ARMS ARE IDENTIFIER SHAPES RATHER THAN HASHES: a zero-padded
# address, a 63-digit Starknet felt, a one-digit Aptos address, and a two-version index.
# Every HASH-index fixture here was a full-width 32-byte hash until 2026-11-07, and two
# separate format-1 defects shipped green behind that — a shape with no fixture cannot
# fail, which is also why the version arms above are one per shape. The two-version arms
# exist because `meta.json` describes v1 at its top level and later versions in a
# `versions` array, so a per-version figure read from the top level compares v1's count
# against v2's shards.
check-no-stale-neighbours-selftest:
    node tools/deploy/check-no-stale-neighbours-selftest.mjs

# The published hash index's shard format, read in one place.
#
# `hashshard.nim` writes TWO formats, tagged per shard, and they differ in the header AND
# in the per-entry width -- so a reader that knows only format 1 does not FAIL on a
# format-2 shard, it returns confident nonsense. Journey 22 used to carry exactly such a
# reader inline and now imports this module, so the arms that pinned that duplication are
# replaced by the invariant they protected: nothing outside this module and the Nim
# producer names the format's magic, which a new hand-rolled decoder cannot avoid doing.
#
# Fifteen arms, every shard built byte by byte from the layout rather than read out of
# `client/dist`, which is a build output and not committed.
#
# Five of them are the identifier shapes this suite had no fixture for, and they are here
# because format 1 does NOT store whole bytes only: `hexUnits` appends a trailing `0`
# NIBBLE to an odd identifier before whole zero BYTES pad it to width, so the identifier
# is any prefix whose remainder is all `0` characters. Starknet publishes 63-digit felts
# and Aptos publishes `0x1`. One arm keeps BOTH readings of a full-width hash ending in a
# zero nibble, because it is byte-identical to a padded 63-digit identifier and that
# ambiguity is real rather than a defect to assert away.
hash-shard-selftest:
    node tools/deploy/lib/hash-shard-selftest.mjs

# The deploy gate for the registry incident, runnable over any built tree
# rather than extracted from `publish-r2.yml` — which is where it lived first,
# and a reviewer said so.
#
# It asserts two things a tree can get wrong independently. R1: every
# transaction whose TraceSelection overlay says `availability: ready` has a
# debug page whose `data-trace` names a container. R2: every container a page
# names RESOLVES. On a `render-over-live` publish the containers are the LIVE
# bucket's and the tree holds none of them, so pass `--live-origin` pointing at
# the staged copy; without one, R2 is the only check anywhere that looks at a
# container named by a divergent row, since `check-assets.mjs` A1 stops
# counting those references when `--require-traces` is absent.
#
# It exits 1 over an empty subject set rather than reporting success over
# nothing, which is `tools/journeys/README.md` rule 3.
check-recordings-named DIR="client/dist" *ARGS:
    node tools/deploy/check-recordings-named.mjs --dir {{DIR}} {{ARGS}}

# Eleven arms; three assert the gate above stays GREEN on a tree that carries
# no containers at all.
check-recordings-named-selftest:
    node tools/deploy/check-recordings-named-selftest.mjs

# Is the chain we are following still the chain we can decode?
#
# Between 2026-09-04 and 2026-11-03 nothing was traced on any Aztec chain and no check
# said so. aztec-testnet restarted onto a new rollup and moved its transaction
# serialisation; `aztec-avm-runtime`'s own `ProtocolVersionMismatch` refusal and
# `pins.json`'s `live_chain` declaration both exist for exactly that event, and neither
# spoke, because the only thing that would have run them is a replay and a replay is what
# had stopped working. This is the probe that does not depend on the broken path.
#
# A PASS NEEDS BOTH HALVES: the node's own identity against `chain-identity.json`, and one
# of that node's transactions parsed by the installed decoder. A matching rollup address is
# necessary and not sufficient -- a chain can keep its deployment and move its
# serialisation underneath it. Without `--runtime` there is no decoder, so the run reports
# `decode-not-attempted` and exits non-zero unless `--identity-only` says that was the
# intent.
#
# It needs the network, so it is not in `deploy-gates`; `check-chain-compat-selftest` is
# the offline half and that one is wired into CI.
check-chain-compat *ARGS:
    node tools/chain/check-chain-compat.mjs {{ARGS}}

# Eighteen arms over a fake node, a fake file store and injected decoders -- no chain, no
# AVM, no network. Five of them require a PASS, because a probe that reddened on a healthy
# chain would be switched off and then the silence returns with it nominally in place.
check-chain-compat-selftest:
    node tools/chain/check-chain-compat-selftest.mjs

# ── The publish-safety selftests, outside `chain-selftest` ─────────────────
#
# Re-deriving a class from its pinned release (the shared digest rule against the
# runtime's vector, the integrity check, the tar reader; its arm over the real
# release runs when BT_PROTOCOL_CONTRACTS_53_TGZ names the tarball), the sidecar
# runtime trust table, the follower re-running a raced publish, and the check of
# the trees a new client will serve (check-served-trees.mjs builds its helper and
# its fixture writer against $CT_TRACE_FORMAT_NIM_SRC, so it needs the dev shell).
# Every workflow and script running `blocktracer-publish` runs the in-repo build with no
# flag that relaxes the scan (offline, node only).
# They are kept out of `chain-selftest` because that recipe's membership and
# counts are mirrored in the CI workflow. CI runs this recipe as its own step in
# the `contract` job instead.
# `prepare-recordings` first, as its sibling recipes that read the generated recordings do:
# synthetic-sidecar-production-selftest ingests client/fixtures/chain/aztec, whose
# containers are generated, so a clean checkout needs them made before this runs.
publish-safety-selftest: prepare-recordings
    node tools/chain/release-rederive-selftest.mjs
    node tools/chain/frozen-bundles-selftest.mjs
    node tools/chain/follow-to-tip-raced-selftest.mjs
    node tools/chain/check-served-trees-selftest.mjs
    node tools/chain/served-trees-excuse-selftest.mjs
    node tools/chain/scratch-attestation-guard-selftest.mjs
    node tools/chain/publish-invocations-selftest.mjs
    python3 -I tools/chain/registry-tree-gate-selftest.py
    node tools/chain/chain-data-host-selftest.mjs
    node tools/chain/synthetic-sidecar-production-selftest.mjs
    node tools/chain/bind-pinned-records-selftest.mjs
    node tools/chain/transcript-endpoint-selftest.mjs

# Re-resolve the committed Aztec captures' contract classes against the node's own
# committed answers (fixtures/chain-inputs/aztec/<rollup>/), served on loopback inside a
# network namespace with no route out, by the pinned capture runtime (`.#chain-runtime`)
# with the pinned release set it is packaged with. `just resolve-from-transcripts
# --json` reports; add `--write` to write the captures' `artifact-resolution.json` sidecars.
resolve-from-transcripts *ARGS:
    #!/usr/bin/env bash
    set -euo pipefail
    runtime="$(nix build --no-link --print-out-paths .#chain-runtime)"
    AZTEC_PINNED_RELEASE_FETCHES="$(nix eval --raw .#chain-runtime.captureEnv.AZTEC_PINNED_RELEASE_FETCHES)"
    export AZTEC_PINNED_RELEASE_FETCHES
    tools/chain/resolve-from-transcripts.sh "$runtime" {{ARGS}}

# The publisher's container scan over a whole built site: every container, trace
# directory and facts object of TREE, with an empty store, as a whole-site deploy serves it.
# `packages.default` runs the same scan over its own output. `just scan-site result`.
scan-site tree="result":
    #!/usr/bin/env bash
    set -euo pipefail
    w=$(mktemp -d); trap 'rm -rf "$w"' EXIT
    nim c --hints:off --warnings:off -d:release --nimcache:"$w/nimcache" -o:"$w/scan-site" src/blocktracer_scan_site.nim
    "$w/scan-site" --tree "{{tree}}"

# The replay-node declaration (Chain-Data-Ingestion §4.9): offline. Also a row of
# `chain-selftest`; this recipe runs it alone.
node-trust-selftest:
    node tools/chain/node-trust-selftest.mjs

# The body proxy's interim cross-check (Chain-Data-Ingestion §4.9): offline, two local nodes.
# Also a row of `chain-selftest`; this recipe runs it alone.
body-proxy-crosscheck-selftest:
    node tools/chain/body-proxy-crosscheck-selftest.mjs

# The re-record tool's refusals (`rerecord-snapshot-selftest.mjs`, a module the tool imports
# under `--selftest`): offline, with a stub driver. Also a row of `chain-selftest`, invoked
# the same way; this recipe runs it alone.
rerecord-snapshot-selftest:
    node tools/chain/rerecord-snapshot.mjs --selftest

chain-selftest:
    node tools/chain/replay-selftest.mjs
    node tools/chain/check-chain-compat-selftest.mjs
    node tools/chain/freeze-snapshot-selftest.mjs
    bash tools/chain/watch-chain-selftest.sh
    node tools/chain/calltrace-fold-selftest.mjs
    node tools/chain/backfill-bodies-selftest.mjs
    node tools/chain/aztec-network-config-selftest.mjs
    node tools/chain/refusal-selftest.mjs
    node tools/chain/coverage-contiguity-selftest.mjs
    node tools/chain/identifier-encoding-selftest.mjs
    node tools/chain/object-set-selftest.mjs
    node tools/chain/snapshot-contract-selftest.mjs
    node tools/chain/chain-health-selftest.mjs
    node tools/chain/yield-method-selftest.mjs
    # The real Git census checks the empty committed recording population.
    # Disposable Git-index headers and explicit non-empty comparison inputs
    # exercise every detector without a recorder or container reader.
    # With CT_FIXTURE_PRINT, extra integration arms prepare and read a genuine
    # recording plus a corrupted version copy; these are counted separately.
    node tools/chain/ct-corpus-census-selftest.mjs
    # Offline and toolchain-free like the rest: the committed input set under
    # fixtures/chain-inputs/ is read off disk, and the twenty mechanism arms
    # stand up `http.Server`s in-process rather than reaching an endpoint. It
    # does NOT run the capture — that needs the recorder binary from the
    # codetracer-evm-recorder sibling, which is why `just eth-capture` is a
    # separate recipe and not an arm here.
    node tools/chain/eth-rpc-transcript-selftest.mjs
    # Offline and toolchain-free: the two decoded variants are inlined, so no
    # container and no `ct-print`. The comparison over real containers is
    # `just eth-regen-check`, which needs the recorder.
    node tools/chain/eth-regen-check-selftest.mjs
    # Offline and toolchain-free: the Flow producer's role and cost facts, read
    # from the committed block listing and transcript under
    # fixtures/chain-inputs/flow-mainnet/, each arm beside its control.
    node tools/chain/flow-producer-facts-selftest.mjs
    # Offline and toolchain-free: the Flow conformance fixture's four awkward
    # cases, each shown to be its case from the committed transcripts beside a
    # control. What the producer publishes for them is `just flow-awkward-cases`,
    # which needs the recorder.
    node tools/chain/flow-awkward-cases-selftest.mjs
    # Offline and toolchain-free: the era expectation judged by fitting yield
    # against a step at declared boundaries and against a trend with depth, shown
    # to report a refutation on a fabricated smooth decline.
    node tools/chain/era-analysis-selftest.mjs
    # Offline and toolchain-free: the Sui producer's facts, its effects
    # comparison and its refusals, driven from literals shaped as Sui's GraphQL
    # service and `sui replay` write them. Traced rows need a container and are
    # exercised by `just sui-range`.
    node tools/chain/sui-producer-selftest.mjs
    # Offline and toolchain-free: the Starknet producer's facts (three-dimension cost
    # vector and fee, the roles each transaction type has, the multicall payload) and
    # the producer over container-free captures — a refused era published as
    # refusals, and every input it cannot publish honestly refused. Traced rows need
    # a container and are exercised by `just starknet-capture`.
    node tools/chain/starknet-producer-selftest.mjs
    # Offline and toolchain-free: the Solana producer's facts (fee / compute-unit /
    # cost-unit vector, fee-payer sender, ComputeBudget-skipping target), the committed
    # window's content-addressed inputs refusing a tampered object, the prestate token
    # in §1.4's set, and the prestate-unavailable rows being exactly the transactions
    # the capture lacked accounts for. Traced rows need the recorder and are exercised
    # by `nix build .#sol-capture-tree`.
    node tools/chain/solana-producer-selftest.mjs
    # Chain-Delivery DEL-7's two verification entries. Offline; both read the tree and
    # `tools/chain/ingestion-classification.json` and change nothing.
    #   test_every_abstraction_has_two_consumers — counts each export of
    #   lib/producer-runtime.mjs by the producers' own import statements, and drives a
    #   control that removes one consumer and watches the count fall below the floor. It
    #   also runs all five producers with no arguments and reads their real exit codes.
    node tools/chain/abstraction-consumers-selftest.mjs
    #   test_the_classification_can_be_wrong — judges the classification against the code
    #   in four directions, with a mis-classified component driven through each one.
    node tools/chain/classification-selftest.mjs
    # Offline and toolchain-free: the Aptos producer's facts (the fee as gas used ×
    # unit price in octas with the storage refund signed, the sponsored fee payer, the
    # entry-function payload), the CLI's own mismatch sentence read back into the one
    # fact that differed, rows carrying their ledger version with the protocol's
    # transactions as system transactions, and the REST transcript; and the endpoint-
    # horizon probe's ladder, answer classification, age search and tolerance rule; and
    # the producer's own rebuild of a verified module, with the rebuild injected: a
    # substituted source map or source file is withheld, a rewritten report or a planted
    # record does not get it accepted, and each accepted module gets a rebuild record. Rows
    # with a recording need a container and are exercised by `just aptos-capture`; the
    # rebuild with the real CLI in its sandbox is counted apart (APTOS_BIN).
    node tools/chain/aptos-producer-selftest.mjs
    # Offline and toolchain-free: Recorder-Solana CXP-SOL-5's accounting (four populations,
    # divergent and unchecked counted against the yield, T2 read from the listings) and
    # its prediction classifier, each driven with a control. The measurement it judges is
    # `tools/chain/measurements/sol-depth-yield.json`, taken live by `capture-sol-window.mjs --depth`.
    node tools/chain/sol-depth-yield-selftest.mjs
    # Offline and toolchain-free: the ingest-to-site join's REFUSALS. Every arm
    # removes exactly one published member from a complete bucket mirror and
    # asserts the tool refuses by name, because a bucket missing a member must
    # not yield a snapshot with a plausible value invented in its place.
    node tools/chain/snapshot-from-ingest-selftest.mjs
    # Offline and toolchain-free: the tip-follower's arithmetic and its two
    # refusals. No node, no ledger on disk and no child process — `planRange` and
    # `checkIdentity` were separated from the side effects so a restarted chain
    # can be driven over made-up numbers, which is the one case that must never
    # publish and the one case a live endpoint cannot be asked to produce.
    node tools/chain/follow-to-tip-selftest.mjs
    # Offline (stub HTTP on loopback): the site path's terms gate — the delta withholds
    # every row derived from a non-node body, the audit refuses a tree that publishes
    # one — and the history backfill's named rows, seal and refusals.
    node tools/chain/site-publish-selftest.mjs
    # Offline: the daily FULL store-body re-verify (Chain-Data-Ingestion §6.2 ③b) — every
    # store body re-read with no earlier run excusing a row, a result record written atomically
    # on every outcome, and the read-back the site tick stops on (a refusal, a failed or missed
    # run, a missing or unparseable record, a run that covered other sets or nothing, a
    # group/other-writable or symlinked record path). Every source mutant must redden it.
    node tools/chain/reverify-selftest.mjs
    # Offline, stand-in converter and member check: the one-time remake of a chain's sealed
    # re-decided sets (§6.2 ⑥) — which of two answers is kept (the later seal, unless only an
    # earlier one is a matching trace), each container converted and checked or its row left
    # out to be recorded again, stop and continue, and where the new sets may be written.
    node tools/chain/remake-redecided-sets-selftest.mjs
    # Offline, a server on the loopback: a search that misses a newly published transaction is noticed.
    node tools/chain/search-served-selftest.mjs
    # Offline, a counter on the loopback: a tool that writes or publishes refuses a misspelt option.
    node tools/chain/known-options-selftest.mjs
    # Offline, no node and no runtime: ingest-range's re-decide leaves a row whose container
    # could not be converted exactly as it was, needs no publisher, and compacts by default (§6.2 ⑥).
    node tools/chain/redecide-conversion-selftest.mjs
    # Offline: the follower re-checks its block record at finality and replaces a block a
    # reorg replaced, with its rows re-decided (lib/finality.mjs), and bounds each tick so a
    # burst cannot hold off the next poll (lib/follower-tick.mjs).
    node tools/chain/follower-finality-selftest.mjs
    # Offline and toolchain-free: Recorder-EVM CXP-EVM-1's declared instance set and
    # each instance's identity (CAIP-2, currency, block time, finality), each arm beside
    # its control — an undeclared id refused, a planted protocol-constant block time on
    # the rollup caught.
    node tools/chain/eth-producer-facts-selftest.mjs
    # Offline: a replay refuses unless its node is declared operator-run, trusted or trusted-public,
    # end to end through every producer that replays, each refusal beside its control.
    node tools/chain/node-trust-selftest.mjs
    # Offline, two local nodes and a stub runtime: the body proxy's interim
    # cross-check asks a second node, refuses on any difference, and fails closed.
    node tools/chain/body-proxy-crosscheck-selftest.mjs
    # Offline, with a stub driver: the re-record tool's refusals. The suite is a
    # module the tool imports, so it runs through the tool's own `--selftest`.
    node tools/chain/rerecord-snapshot.mjs --selftest

# ── RECORD the one container a current reader can open ─────────────────────
#
# `fixtures/chain-health/readable-container/ct/*.ct` is NOT committed. It is
# produced from the sibling `codetracer-trace-format-nim`'s own fixture
# generator, so it follows that writer rather than lagging it, and
# `chain-health-selftest.mjs` runs this itself before probing the reader — this
# recipe is the same act by hand, for `just conformance
# fixtures/chain-health/readable-container` on a fresh checkout.
#
# `metacraft-dev-guidelines/policies/repo-requirements.md` §4.3 is the policy:
# `*.ct` is committed in `codetracer-example-recordings` and nowhere else,
# because a derived artefact committed beside its producer is a clock. This one
# went off — 151,552 bytes of container-version-4 CTFS that no reader at the
# 2026-10 revision opens, which took all 31 reader-dependent arms out of
# service. The tree's OTHER files stay committed and were measured to be
# unchanged by the writer move; `MAKING.md` carries that table.
#
# THREE EXIT CODES, because two would hide the one that matters: 0 recorded,
# 2 the sibling is not checked out (SKIP, and the state CI is in), 1 it IS
# checked out and would not produce a container (FAIL — a break, not an absence).
readable-container:
    node tools/chain/make-readable-container.mjs

# ── is the recording layer healthy? ────────────────────────────────────────
#
# `just chain-health <snapshot-dir>` sweeps one prepared tree;
# `just chain-health-corpus` sweeps every snapshot tree in this repository and
# rewrites `tools/chain/measurements/chain-health.json`. Both print a
# `blocktracer/chain-health@1` artifact on stdout and a short verdict on stderr.
#
# WHY IT IS NOT PART OF `just conformance`. Conformance is a statement about a
# tree's SHAPE and it is the right shape of statement: a tree either satisfies
# the contract or it does not, and the answer is a verdict. This is a statement
# about the tree's CONTENTS — how many of its recordings reach source level, how
# many of its recordings can be pinned to a build — and the answer is a set of
# figures that get better or worse. Folding a gradient into a gate produces
# either a gate nobody can pass or a threshold nobody can defend.
#
# IT REPORTS WHAT IT DID NOT MEASURE AS LOUDLY AS WHAT IT DID. `containersOpened`
# is 0 unless `--container-reader` names a program, and a finding that could not
# be answered is printed under NOT MEASURED rather than folded into the health
# verdict.
#
# ── OPENING THE CONTAINERS, AND WHAT IT FINDS ──────────────────────────────
#
#     just prepare-recordings
#     just chain-health-corpus --container-reader "$CT_FIXTURE_PRINT"
#
# THE FLAG NAMES THE PROGRAM AND NOT A MODE. The reader's modes are a fact about
# the reader's own interface, so they live in `tools/chain/health-checks.json`
# under `containerReader.probes`; a mode flag in the caller's argv is refused by
# name, because `--meta-json --events <path>` leaves the reader printing one
# shape and the tool parsing another while every other clause looks right.
#
# The development shell supplies the fixture reader as `CT_FIXTURE_PRINT`: the
# `ct-print` of the flake's `codetracer-trace-format-nim` input, which reads
# `meta.dat` 7 — what preparation produces since 2026-10-28 (it was a separately
# pinned schema-6 reader until then). Select the reader explicitly for the
# population being measured.
#
# HISTORICAL MEASUREMENT BEFORE THE GENERATED FIXTURE CONVERSION. Measured 2026-09-28 with a
# reader built from a current checkout: of the 46 containers named by a committed
# snapshot row, 45 are REFUSED and the one that opens is
# `fixtures/chain-health/readable-container`, which this repository added for the
# purpose because nothing else here could be opened at all. Of the 45: 42 because
# they declare `meta.dat` schema version 3
# and the reader accepts [4, 5], refusing 3 BY NAME rather than decoding it under
# a rule that would put every source position one line high; and 3 because they
# are the shipped conformance template's 229-byte ASCII placeholders, which carry
# no container magic at all. Every finding therefore names the CONTAINER'S
# declared version as the defect, keeps the reader's own sentence as the
# evidence, and carries the reader's build id — its own sha256, because the
# reader states no version of its own and two of its builds refuse the same
# container with different exit statuses.
#
# RE-MEASURED 2026-10-04 (CRR-4). The three figures above — 46 named, 45 refused,
# 1 opened, and the 42 / 3 split of the 45 — all still hold exactly, and the
# schema census the tool reports is `{3: 42, unstated: 4}`. Two sentences do NOT:
#
#   * `the reader accepts [4, 5]` is stale. It reads `meta.dat` schema 6 ONLY, and
#     container version 5 only, as of the 2026-10 trace-format revision. The
#     refusal is still BY NAME and still for the one-line-high reason; the set it
#     is a refusal against moved.
#   * `which this repository added for the purpose` is stale in the other
#     direction. That subject's container was committed, and on 2026-10-01 the
#     writer moved past it, so from then until this re-measurement the figure was
#     46 named, 46 REFUSED, 0 opened — and all 31 reader-dependent arms of
#     `chain-health-selftest.mjs` did not run. The container is no longer
#     committed: `tools/chain/make-readable-container.mjs` RECORDS it, at test
#     time, from the sibling writer's own fixture generator. `just
#     readable-container` is the same act by hand. That is why 1 opens again, and
#     it is why 1 will keep opening the next time the writer moves.
#
# The schema skew is reported PER CONSUMER and never as one verdict, because the
# two consumers of these containers accept disjoint sets: the pinned reader above
# accepts schema 6 (it accepted [4, 5] when this paragraph was written) and the
# replay engine this repository ships to a visitor — pinned by sha256 in
# `client/hydrate/engine-pin.txt` — accepts [3]. So the same corpus is unreadable
# to one and readable to the other, and picking which one matters is not a
# decision a sweep gets to make. (SUPERSEDED FIGURES, the rule stands: the
# shipped engine accepted [6] from 2026-10-12 and accepts [7] since 2026-10-28 —
# `tools/chain/health-checks.json` `shipped-engine` is where the set is kept.)
#
# ── WHAT AN OPENED CONTAINER IS COMPARED AGAINST ───────────────────────────
#
# Five more questions are answered once a recording opens, and every one of them
# is in the hole the contract cannot reach. `snapshot-contract.json`'s member
# census declares the container OPAQUE — its entry has zero members — so every
# `S5-*-AGREE` rule compares a DERIVED FILE to the producer's claim and takes the
# claim as the truth. A producer that mis-measured its own recording and derived
# every sidecar from the mis-measurement conforms in every direction.
#
# Three compare the container's own counts to the row's claim, one finding per
# claim member so a drifting second copy of a number can be told from the first:
# the step count, the call count (where the container holds the claim PLUS the
# synthetic top-level frame — a relation two producers here state, not an
# arithmetic convenience), and `recording.events`, which is measurably a second
# copy of the step count: 42 of 42 committed rows carrying both have them equal.
#
# Two compare the container to what is published beside it: every source path the
# recording INTERNED must be a file in the bundle (`S5-BUNDLE-REQUIRED` asks for a
# bundle to be present and says nothing about what is in it), and the positions
# sidecar's coordinates must be the container's VALUE BY VALUE. Only the counts
# are checked anywhere else — `S5-POSITIONS-AGREE` and `S5-POSITIONS-COLUMNS` are
# both about length — and a full-length stream with the wrong values puts the
# caret on lines the execution never touched exactly as badly as a short one.
# That is also the likeliest way to get it wrong: one producer here deliberately
# re-indexes the container's path ids, and an off-by-one in that remap produces a
# correctly-counted stream in which every step points at the wrong file.
#
# One needs no container at all, which is why it has a population over the real
# corpus where its siblings do not: a bundle's declared `language` against the
# extensions of its own files, against the extensions the positions stream names,
# and that stream's schema token against the closed set of tokens this repository
# writes. `S5-POSITIONS-SCHEMA` refuses a stream that states NO token and
# republishes whatever it is handed, so a token nothing defines passes it.
#
# THE ONE SUBJECT THESE HAVE is `fixtures/chain-health/readable-container` — the
# only recording here a current reader can open. Its MAKING.md states what it is,
# what it is NOT, and every command that produced it. Read that before quoting
# anything these five checks report.
#
# ── THE RATCHET, AND WHY A THRESHOLD COULD NOT BE ONE ──────────────────────
#
# One more finding needs no container and no reader: has any chain published FEWER
# source-level recordings than the committed reading says it had?
#
# The source-absence check is a THRESHOLD AT ZERO, measured rather than read off
# its own description: driven over one chain at 40 of 40, 20 of 40, 5 of 40 and 1
# of 40 source-level rows it stays GREEN, and reddens only at 0 of 40. So a chain
# that went from forty source-level recordings to one is silent in the one check
# aimed at the operator's primary symptom. A threshold cannot fix that, because
# there is no defensible absolute number — the right count for a chain is whatever
# it has already reached. What CAN be stated is that it must not go backwards, and
# the committed reading is where the previous position is recorded. Same shape as
# the object-set baseline and the byte-identity manifest.
#
# The baseline is read by DEFAULT, because a ratchet nobody remembers to pass a
# flag for is a ratchet that never fires. `--no-baseline` says so deliberately and
# makes the check report NOT RUN with that as its reason, which is the difference
# between a check that was switched off and a check that passed. A `--baseline`
# naming a file that cannot be read is REFUSED rather than replaced by the
# default: a typo must not quietly switch off the one check that watches a chain
# going backwards. A RISE is not a finding — refreshing the reading is a separate
# reviewable act.
#
# THE EXIT CODE IS THE VERDICT AND THE CORPUS RECIPE CURRENTLY EXITS 1, which is
# the tool working rather than the recipe failing: 0 is nothing found, 1 is at
# least one finding about the recordings, 3 is only findings about what could not
# be measured, 2 is usage. The committed reading is written before the exit, so
# `just chain-health-corpus` refreshes the measurement and then reports what it
# found. Six of the seven findings it reports today are the source-level absence
# the tool was written to put a number on.
#
# Offline: it reads snapshot trees, reaches no network, and writes nothing unless
# asked. `--out` is what the corpus recipe passes.
chain-health SNAPSHOT *ARGS:
    node tools/chain/chain-health.mjs {{SNAPSHOT}} {{ARGS}}

# ── THE REFRESH CANNOT LOWER THE FLOOR IT JUST RATCHETED AGAINST ───────────
#
# This recipe writes the committed reading AND that same file is the default
# baseline the source ratchet reads. So the sequence inside one command is: read
# the old reading, ratchet against it, report any slip, overwrite the file. A run
# in which a chain went BACKWARDS would therefore report the slip and then move
# the floor down to where it slipped to, in the same command, with nothing to
# stop it. That is a record of drift where a check against drift was — the exact
# substitution `client/hydrate/engine-pin.txt` exists because of, and which that
# file says went unnoticed "for as long as it existed".
#
# So the write is REFUSED BY NAME, exit 5, naming every chain and both figures.
# Lowering a floor deliberately stays possible and costs a sentence:
#
#     just chain-health-corpus --accept-ratchet-slip "why this is right"
#
# The reason is required, is checked for being a sentence rather than a word, and
# is WRITTEN INTO the reading under `ratchetSlipAccepted` together with every
# figure it lowered. A bare flag would be a flag somebody adds to a recipe once
# and never removes, and then the ratchet is gone with no trace of when; a reason
# in the file justifies the lowered floor in the reviewable diff instead of in
# somebody's shell history.
#
# A RISE NEEDS NOTHING. A reading whose floors are below the tree is rewritten
# freely and the new floors are higher — a ratchet that refused every write would
# be a ratchet nobody could advance, which is the same uselessness from the other
# side.
chain-health-corpus *ARGS:
    node tools/chain/chain-health.mjs --corpus \
      --out tools/chain/measurements/chain-health.json {{ARGS}}

# ── does the committed reading still describe this tree? ────────────────────
#
# `just chain-health-check` sweeps the corpus and asserts the roll-up against
# `tools/chain/measurements/chain-health.json` — the reading
# `just chain-health-corpus` writes. Exit 4 means the reading no longer describes
# the tree; that is a different failure from an unhealthy tree and has its own
# status so the two cannot be confused.
#
# WHEN A READING IS BEING ASSERTED, THE READING'S VERDICT IS THE EXIT STATUS. The
# findings are printed and not folded in, because this repository's corpus carries
# real ones — 45 containers no current reader can open is the measurement the tool
# exists to report — so a gate that also failed on those would be permanently red
# and nobody would run it. Hiding them would be worse, so the count is on the
# verdict line and `just chain-health-corpus` is where they ARE the verdict.
#
# THE FLAG IS `--expect` AND NOT `--check`, because `--check <id>` already selects
# which findings to run and one word meaning two things on one command line is a
# defect waiting for a hurried reader. `tools/chain/object-set.mjs` calls the same
# operation `--expect` too, which is the closer precedent.
#
# THREE DIRECTIONS, and the difference is load-bearing. Figures about the TREE are
# compared for EQUALITY, so a change in either direction lands in a reviewable
# diff. Figures that measure how far the recording layer has got are FLOORS — the
# right number of source-level recordings for a chain is whatever it has already
# reached, so a rise is not a failure and a check that reddened on improvement
# would have stasis as its only stable state. And figures that exist only when a
# container reader was named are compared ONLY between like and like: the
# committed reading is taken WITHOUT one, deliberately, so a host that has no
# `ct-print` can still run this gate.
#
# IT FAILS ON AN EMPTY CORPUS, and that is the control worth knowing about. Every
# equality over a reading with no snapshots is satisfied; every floor against a
# zero baseline is satisfied; so a checker pointed at nothing prints that the
# reading still describes the tree, having compared nothing at all. Both sides are
# floored — the reading and the run each need a minimum number of trees and rows —
# and a side below its floor is a FAILURE with the figure quoted. A glob that
# expanded to nothing is refused by name rather than by printing the flags again.
chain-health-check *ARGS:
    node tools/chain/chain-health.mjs --corpus --quiet \
      --expect tools/chain/measurements/chain-health.json {{ARGS}} > /dev/null

# ── the committed `.ct` corpus, by population and by producer ──────────────
#
# `chain-health-check` above covers the chain SNAPSHOT directories, selected by
# `corpusSnapshotDirs()`. It does not cover `fixtures/trace/`, which carries no
# `snapshot.json` — measured, not assumed: the ten containers there were
# re-recorded from container version 4 to version 5 and `chain-health-check`
# reported "unchanged from it", correctly, because they are not its subject.
#
# WHY THIS IS A GATE AND NOT A PARAGRAPH. The committed `.ct` corpus has been
# censused by hand three times and the hand census was wrong twice — once on the
# population (a `find` counted generated copies under `client/dist/` as
# "committed", giving 78 where there are 55 tracked paths) and once on the
# PRODUCER (all 52 containers were described as chain recordings needing a node
# and a replay driver, when ten are `nargo trace` recordings of local Noir
# packages whose sources are vendored beside them and whose re-record command is
# committed). Grouping by producer is what makes that split visible, and the
# producer is the field that decides the remedy.
#
# `tools/chain/ct-corpus.json` declares the populations, their producers and the
# remedy for each. `tools/chain/measurements/ct-corpus.json` is the committed
# READING. A corpus change is allowed; a corpus change that leaves the reading
# stale is a red gate naming every delta.
#
# The historical 55 paths are now generated from `tools/fixtures/recordings.json`;
# the committed population must stay zero. This Git-index census remains an
# independent gate against accidentally committing a prepared recording. Real
# readability is checked against the generated inventory by `engine-opens`.
ct-corpus-check *ARGS:
    node tools/chain/ct-corpus-census.mjs \
      --expect tools/chain/measurements/ct-corpus.json {{ARGS}}

# Apply `ctfs-container.md` §1e to the tracked `.ct` corpus: convert a container
# to the COMPACT profile when its raw members fit under the threshold, and leave
# it full when they do not.
#
# THE THRESHOLD IS AN ARGUMENT AND HAS NO DEFAULT, because it is a publishing
# policy and not a tool's opinion. 1048576 is what this repository applies, and
# it is not a number anyone here chose: §1e RECOMMENDS 1 MiB of raw bytes, as a
# judgement with its reasoning recorded, and every container in this corpus is
# far under it (the largest raw total is `zk_shields` at 731,774 B).
#
# IT IS A RESIDENCY BOUND, NOT A SIZE BOUND. §1e is normative that the threshold
# is measured in RAW bytes "because the compact profile is for a container that
# is RESIDENT before its first query, and residency is a property of logical
# size". It says nothing about bytes at rest or bytes on the wire, and §1e's own
# closing paragraph warns that "conflating any two of them is how a size
# argument goes wrong" — which is the mistake a 100000 ceiling here made for a
# day, picked by comparing at-rest sizes.
#
#   just ct-compact-check 1048576    # report, write nothing
#   just ct-compact 1048576          # apply, then `just ct-corpus-read`
# `$CT_TRACE_FORMAT_NIM_SRC` and `$CT_NIM_EXTRA_PATHS` come from the dev shell —
# see `flake.nix`, where the revision is the one the shipped writer is built
# from, so this tool and that writer cannot drift apart.
ct-compact threshold: prepare-recordings (_compact-build)
    ./.compact-container --threshold {{threshold}} $(node tools/fixtures/list-recordings.mjs)

ct-compact-check threshold: prepare-recordings (_compact-build)
    ./.compact-container --threshold {{threshold}} --check $(node tools/fixtures/list-recordings.mjs)

_compact-build:
    #!/usr/bin/env bash
    set -euo pipefail
    : "${CT_TRACE_FORMAT_NIM_SRC:?run this inside the dev shell: nix develop .#ci --command just …}"
    paths=(-p:"$CT_TRACE_FORMAT_NIM_SRC/src")
    IFS=: read -ra extra <<< "${CT_NIM_EXTRA_PATHS:-}"
    for p in "${extra[@]}"; do [ -n "$p" ] && paths+=(-p:"$p"); done
    nim c --hints:off -d:release "${paths[@]}" \
      -o:.compact-container tools/chain/compact_container.nim

# Regenerate `meta.dat` schema-6 containers as schema 7, verified by a full
# decode (tools/chain/meta_dat_v7.nim says why that is a regeneration and not a
# guess). SINCE 2026-10-28 PREPARATION DOES THIS ITSELF: the engine pinned in
# client/hydrate/engine-pin.txt reads schema 7 only, both fixture producers
# write 6, and `prepare-recordings.mjs` runs `$CT_META_DAT_V7` (built by the
# flake against the `codetracer-trace-format-nim` input, which reads 7) after
# each producer. This recipe runs the same binary over the prepared corpus, so
# it reports "already meta.dat 7" for each container; it is for checking that,
# or a container from elsewhere. Writes in place; deterministic. `--check`
# reports without writing.
#   just ct-meta-dat-v7 --check
ct-meta-dat-v7 *ARGS: prepare-recordings
    "${CT_META_DAT_V7:?run this inside the dev shell: nix develop .#ci --command just …}" \
      {{ARGS}} $(node tools/fixtures/list-recordings.mjs --containers)

# Re-read the census into the committed reading. Run this deliberately, after a
# corpus change, and say in the commit WHY each delta moved.
ct-corpus-read:
    node tools/chain/ct-corpus-census.mjs --json > tools/chain/measurements/ct-corpus.json

# Does the census gate decide? One perturbation per field, plus a base case so
# the others are not vacuous.
ct-corpus-selftest:
    node tools/chain/ct-corpus-census.mjs --selftest

# ── §5's member census, as the spec's own tables ───────────────────────────
#
# `tools/chain/snapshot-contract.json` is Data-Contract.md §5 in machine-readable
# form: every container the reader opens, every member it consumes, whether the
# CONTRACT requires it, and which subscript the reader reaches it with. It is what
# `snapshot-contract-selftest.mjs` checks `ingest.nim` against, and what
# `contract_rules.nim` reads at compile time so a refusal cannot cite a rule the
# contract does not state.
#
# This prints §5.2b's and §5.4's markdown tables from it. The spec still has to read
# as prose, so its tables are RENDERED rather than typed beside the census — one
# command, pasted in, so the two copies are a transcription with a reproducible
# source. It is NOT a gate and cannot be: the check runs in CI, where
# `codetracer-specs` is not checked out, so nothing holds the spec's copy to this
# one. That residual is recorded in §5.2b itself rather than papered over.
#
# Writes to stdout and touches nothing.
snapshot-contract-tables:
    node tools/chain/render-snapshot-contract.mjs

# ── reading a published tree as a SET of objects ───────────────────────────
#
# `just object-set <tree-dir>` prints `blocktracer/published-object-set@1`: the
# count, the byte total, a per-class breakdown and two digests. It is how the
# zero-regression baseline is taken and how a later tree is compared
# against it (`--expect tools/chain/measurements/published-object-set.json`).
# It reads one directory, reaches no network and writes nothing unless asked.
object-set TREE *ARGS:
    node tools/chain/object-set.mjs {{TREE}} {{ARGS}}

# ── bringing a pre-ING-3 capture into the closed set ───────────────────────
#
# The committed captures were written before `refusalReason` existed and the
# gate that now runs in every producer's write path would refuse to re-save
# them. The cheap fix would be a legacy exemption in the gate; the exempt set
# would be 929 rows, which is most of the untraced transactions this repository
# has ever published, and a gate with an exemption that large is not a gate.
# So the snapshots move instead. `--check` reports and writes nothing.
#
# ── THREE SUBJECTS ARE HELD AT `@1` AND THE TOOL REFUSES TO PROMOTE THEM ───
#
# `@1` is not only a legacy token, it is a SHAPE THE READER HAS TO BE TESTED
# AGAINST: Data-Contract.md §3.1 rule 2 obliges a reader that accepts a token
# to consume every member that token defines, and the only way to check that
# obligation is to hold an artifact in that shape and read it. This repository
# has exactly three, and a glob run over the corpus would promote all three in
# one command — it did, in a review rehearsal — leaving the reader's `@1` path
# with no population at all.
#
# They are named in `HELD_OUT_AT_V1` in the tool, each says so in its own
# `_comment` or in a `HELD-AT-V1.md` beside it, and `refusal-selftest` asserts
# both halves. `--include-held-out` is the deliberate override, for the day
# `@1` support is actually retired.
migrate-refusal-reasons *PATHS='client/fixtures/chain/*/snapshot.json':
    node tools/chain/migrate-refusal-reasons.mjs {{PATHS}}

# ── the index-0 constraint, re-taken rather than quoted ────────────────────
#
# The pipeline refuses every transaction that is not first in its block, and the
# standing justification for that costing nothing is a SENTENCE — "a sample of
# sixty-one mainnet transactions were all at index 0" — with no date, no stated
# range and no way to check it. This recipe re-takes the measurement against a
# live node and writes it where a reader can see when it was last taken.
#
# NOT IN `chain-selftest`, deliberately: it needs a node, and a suite that needs
# a network is a suite that gets skipped. The committed result at
# `tools/chain/measurements/tx-index-distribution.json` is what the offline
# suite asserts against, so the CHECK runs everywhere and only the MEASUREMENT
# needs the chain.
scan-tx-index URL='https://aztec-testnet.drpc.org' DEPTH='4000':
    node tools/chain/scan-tx-index.mjs --url {{URL}} --depth {{DEPTH}} \
      --control-sample 40 --quiet \
      --out tools/chain/measurements/tx-index-distribution.json

# ── what a frozen capture would have measured ──────────────────────────────
#
# Every transaction in `client/fixtures/chain/` reads `declaredRung: 3` and
# carries NO `artifacts` key, because its runtime predates off-chain artifact
# resolution. That is an absence of measurement and not a measured ceiling, and
# the difference cannot be settled by re-capturing: all eight bodies are pruned
# (CHAIN-CAPTURE.md §1), permanently.
#
# So it is settled without the transaction — from the container's interned
# addresses plus the instance and class the node still serves — by the resolver
# the driver itself uses. READ-ONLY over the freeze. See CHAIN-CAPTURE.md §6.1,
# including the paragraph on what a `resolved: true` here does NOT mean.
#
# Needs a runtime checkout carrying `replay/src/artifact_resolution.ts`, and
# reaches the chain, npm and a block explorer — so it is by hand and in no
# build, the same standing as `chain-instructions`.
#
#     just chain-frozen-artifacts ../aztec-avm-runtime
chain-frozen-artifacts runtime:
    node --experimental-strip-types tools/chain/resolve-frozen-artifacts.mjs \
      --runtime {{runtime}}

# ── the chain captures' instruction streams ────────────────────────────────
#
# Derive `instructions/<tx>.json` beside a committed capture's containers: the
# per-step program counter, opcode number and gas reading the recording carries.
# `ingest.nim` publishes whatever is there and the Code pane renders it as an
# instruction listing, which is the honest floor for a recording no source
# resolved for.
#
# This sidecar derivation remains an explicit authoring command. Preparation
# supplies the original recordings and the development shell supplies their
# compatible reader. The generated containers stay ignored; the JSON sidecars
# remain committed inputs. A snapshot without a sidecar is still valid.
#
# THIS COMMENT USED TO SAY THE DEPENDENCY "CANNOT BE ONE — the site build is
# hermetic", and that overstatement is worth correcting where it stood, because
# it was cited. `CHAIN-CAPTURE.md` §6.6 rested the empty Call Trace pane on it
# and concluded the frames could only ever be listed by a live session.
#
# `nix build` REALLY IS HERMETIC — sandboxed, no network — and that is not what
# was wrong. What was wrong was reasoning from it to what the SITE MAY CONTAIN.
# This derivation does not run in the build at all: it runs here, by hand, and
# commits a JSON file that is then an ordinary source input. The containers are
# independently generated from immutable inputs. Hermeticity constrains what the build may
# REACH FOR; it says nothing about what a committed input may hold.
#
# The deploy makes the same distinction and states it: the workflow adds the
# replay engine to the staged site by `curl` AFTER `nix build`, precisely
# because the build cannot reach the network
# (`.github/workflows/deploy-cloudflare-pages.yml`, `fetch-engine.sh`). So the
# line between "the build is sealed" and "the product may only contain what the
# build could compute" was already drawn correctly elsewhere in this repository,
# and only §6.6 crossed it.
#
# `chain-calltrace` below uses the same explicit sidecar authoring process.
#
#     CT_PRINT=../codetracer-trace-format-nim/ct-print just chain-instructions
chain-instructions: prepare-recordings
    #!/usr/bin/env bash
    set -euo pipefail
    for d in client/fixtures/chain/*/; do
      [ -f "$d/snapshot.json" ] || continue
      CT_PRINT="${CT_PRINT:-${CT_FIXTURE_PRINT:?enter the development shell}}" node tools/chain/derive-instructions.mjs "$d"
    done

# ── ingest ONE NAMED RANGE of historic blocks, end to end ───────────────────
#
# The unit an incremental-coverage pipeline is made of: fetch a range from the
# archive, ingest it into the published tree shape, upload it, and write down
# that it is covered and at what code version. Idempotent — a second run over a
# range uploads zero content objects.
#
# `blocktracer-chain-ingest` is a NEW binary and it exists because there was no
# way to run the real-chain producer over a range. `ingest.nim` had two callers:
# `static_export.nim`, which runs it at `isCurated` inside a whole-site build,
# and a diff harness. Neither takes a range and neither reports what it produced.
#
# THE DEFAULT BACKEND IS LOCAL AND THE DEFAULT STORE IS A DIRECTORY. Pointing
# `--backend s3` at a production bucket is an operator action with a production
# credential (DEPLOY.md §3); a local S3-compatible endpoint — `minio server`,
# `rclone serve s3` — is what this is developed against, and the object-store
# probe below is how that endpoint is shown to behave like R2 before anything
# is aimed at R2.
#
#     just chain-range 74000 74099
#     just chain-range 74100 74399 --backend s3 --bucket b --endpoint http://127.0.0.1:9099
chain-range from to *ARGS:
    nim c --hints:off -d:release -o:blocktracer-chain-ingest src/blocktracer_chain_ingest.nim
    nim c --hints:off -d:release -o:blocktracer-publish src/blocktracer_publish.nim
    node tools/chain/ingest-range.mjs --from {{from}} --to {{to}} \
      --ingest-bin ./blocktracer-chain-ingest --publish-bin ./blocktracer-publish {{ARGS}}

# ── the same range, with traces ─────────────────────────────────────────────
#
# `chain-range` produces metadata; this produces metadata AND containers, by
# giving the replay driver a body the node no longer serves. See
# `tools/chain/lib/body-proxy.mjs` for why that is a proxy and not a flag.
#
# THE FOUR PATHS ARE OPERATOR-SET AND NONE OF THEM HAS A DEFAULT WORTH GUESSING.
# This repository carries no AVM, no ct-writer and no Node with
# `--experimental-wasm-exnref`; `preflightToolchain` refuses before a single
# transaction is attempted rather than letting a run record hundreds of false
# refusals, which is what a wrong `--node` cost this campaign on 2026-09-09.
#
# RESUMABLE, and that is the point of it on a rate-limited endpoint. Re-running
# the same range never redoes a traced transaction, so a run cut short by a ban
# is continued by repeating the command — and if you were banned, GO SILENT
# FIRST. The measured cost of a `retry-after` on this endpoint is 41 minutes and
# polling it makes that longer.
#
# THE NODE MUST BE DECLARED (Chain-Data-Ingestion §4.9): a replay reads state from
# `--url` and checks it against nothing else, so pass `--trusted-node <that url>
# --node-trust operator-run|trusted|trusted-public` in ARGS, or the replay session refuses.
#
#     just chain-replay-range 45000 45199 \
#       ../aztec-avm-runtime /path/to/node /path/to/avm.wasm /path/to/aztec_ct_writer.wasm \
#       --url https://our-node.example --trusted-node https://our-node.example --node-trust operator-run
chain-replay-range from to runtime node avm ctwriter *ARGS:
    nim c --hints:off -d:release -o:blocktracer-chain-ingest src/blocktracer_chain_ingest.nim
    nim c --hints:off -d:release -o:blocktracer-publish src/blocktracer_publish.nim
    node tools/chain/ingest-range.mjs --from {{from}} --to {{to}} \
      --replay --runtime {{runtime}} --node {{node}} \
      --avm {{avm}} --ct-writer {{ctwriter}} \
      --rps 5 --replay-rps 5 --batch-headers 50 \
      --ingest-bin ./blocktracer-chain-ingest --publish-bin ./blocktracer-publish {{ARGS}}

# ── the seam's own suite ────────────────────────────────────────────────────
#
# NOT IN `chain-selftest`, and the reason is that recipe's own header: everything
# in it is offline AND toolchain-free, so it runs on a stock CI runner. This one
# is offline — the store and the node are two `http.Server`s it starts itself —
# but it is not toolchain-free, because the thing under test decodes Aztec's wire
# format and that serialisation lives in `aztec-avm-runtime`'s `node_modules`.
# Putting it in the stock suite would make the stock suite need a checkout, which
# is how a suite starts getting skipped.
#
# IT TAKES THE HISTORICAL RUNTIME. Its subject body is built from the runtime's own
# `replay/fixtures/testnet_replay_tx.json`, a recording from a 5.2.0 node, so the bytes
# are in the v5 wire format. A v6 stdlib (`.#chain-runtime`) cannot read them — its
# BlockHeader reads v5 bytes four bytes off — so the suite compares the fixture's
# `nodeVersion` with the runtime stdlib's version and refuses a different major version
# with exit 2 before it parses anything. A runtime that ships a v6 recording passes it
# unchanged.
#
#     just body-proxy-selftest "$(nix build .#chain-runtime-historical --no-link --print-out-paths)"
body-proxy-selftest runtime:
    node tools/chain/body-proxy-selftest.mjs --runtime {{runtime}}

# A cross-check whose second node has pruned the block (Chain-Data-Ingestion §4.9 limit 4):
# real mainnet witnesses proven against the real header with the runtime's own hashers, lies
# and real differences stop, an unprovable answer defers only its replay. Needs the v6 runtime:
#
#     just pruned-second-node-selftest "$(nix build .#chain-runtime --no-link --print-out-paths)"
pruned-second-node-selftest runtime:
    node tools/chain/pruned-second-node-selftest.mjs --runtime {{runtime}}

# The publish gate against the REAL verifier (`txResultFromBody` in the runtime). Not in
# `chain-selftest` for the reason above: it needs the runtime's `replay/node_modules`.
#
#     just body-recheck-selftest "$(nix build .#chain-runtime --no-link --print-out-paths)" \
#       "$(nix build .#chain-runtime-historical --no-link --print-out-paths)"
body-recheck-selftest runtime stale:
    node tools/chain/body-recheck-selftest.mjs --runtime {{runtime}} --stale-runtime {{stale}}

# The class recomputation for real: build the release runtime this repository pins
# (`packages.aztec-recomputer-runtime`) and recompute FeeJuice's executed class through the
# recomputation client, with the unit's fixed command (tools/chain/recompute-client-real.mjs).
recompute-client-real:
    #!/usr/bin/env bash
    set -euo pipefail
    rel="$(nix build .#aztec-recomputer-runtime --no-link --print-out-paths)"
    node tools/chain/recompute-client-real.mjs "$rel"

# After moving the aztec-avm-runtime pin in flake.nix/flake.lock: rewrite lib/runtime-pin.json from
# the runtime the flake now builds, then commit it WITH the pin move (body-recheck-selftest fails
# while the two disagree).
runtime-pin-update:
    #!/usr/bin/env bash
    set -euo pipefail
    rt="$(nix build .#chain-runtime --no-link --print-out-paths)"
    rev="$(jq -r '.nodes["aztec-avm-runtime"].locked.rev' flake.lock)"
    p=tools/chain/lib/runtime-pin.json
    jq --arg rev "$rev" \
       --arg bs "$(sha256sum "$rt/replay/tools/body_store.mjs" | cut -d' ' -f1)" \
       --arg pl "$(sha256sum "$rt/replay/package-lock.json" | cut -d' ' -f1)" \
       '.rev = $rev | .files["replay/tools/body_store.mjs"] = $bs | .files["replay/package-lock.json"] = $pl' "$p" > "$p.tmp"
    mv "$p.tmp" "$p"; git diff --stat -- "$p"

# ── is a range ledger's coverage actually contiguous ────────────────────────
#
# Reads one `coverage.json` written by `ingest-range.mjs` (under its `--state`
# dir) and answers the two separate claims a "contiguous" ledger makes: that the
# ranges tile the span, and that every height inside them was actually SERVED. A
# check of only the first calls a range contiguous while the node declined half
# of it.
#
# It is a recipe rather than a loose script so it is reachable by name. It came
# from a measurement scratch tree (`.probe/`) whose other fourteen scripts were
# dropped with it: six only hammered a shared public endpoint at concurrency 24,
# seven could not run at all without a gitignored `node_modules` symlink, and
# their durable output is already committed under `tools/chain/measurements/`.
# This one is pure, argv-parameterised and reaches no network, so it survived —
# with its gitignored default ledger path replaced by a required argument.
#
#     just coverage-contiguity .chain-state/aztec-testnet/coverage.json 1 75969
coverage-contiguity ledger *SPAN:
    node tools/chain/coverage-contiguity.mjs {{ledger}} {{SPAN}}

# ── does an S3-compatible endpoint behave the way the publisher assumes ─────
#
# Drives every `ObjectStore` method against a real endpoint and prints what each
# one did. It is not part of `just test` — that suite is credential-free by
# design — and it is the check that would have caught the defect it was written
# for: `putIfAbsent` piped its body into `aws s3api put-object --body /dev/stdin`,
# which the CLI rejects during argument parsing because a pipe is not seekable,
# so the only conditional-create in the system returned false on every call and
# `publishTree` reported an EMPTY bucket as "locked by another publisher".
#
#     minio server /tmp/s3 --address 127.0.0.1:9099 &
#     AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
#       just objectstore-probe my-bucket http://127.0.0.1:9099
objectstore-probe bucket endpoint prefix="":
    nim c --hints:off -d:release --path:src -o:objectstore-probe tools/dev/objectstore_probe.nim
    ./objectstore-probe {{bucket}} {{endpoint}} {{prefix}}

# ── is all the data actually on the published instance ─────────────────────
#
# `blocktracer-validate` answers "is this TREE well-formed" about a directory on
# the machine that produced it, and it walks every object. Nobody has ever asked
# the question of PRODUCTION, and nobody could: the tree to walk is 882,639
# objects. This asks it in a bounded number of requests, read-only, and exits
# non-zero naming which of its eight checks found what.
#
# The design and the sampling argument are in
# `src/blocktracer/verify/audit.nim`'s header. In one line: the pointers are
# checked exhaustively, the RANGE LEDGER against the published height map is
# exhaustive too and costs two objects, and only "does the store hold the object
# this height names" is sampled — deterministically at every range boundary plus
# the floor and the tip, then spread over the span, with the run printing the
# omission rate that sample detects at 99% confidence.
#
# IT CANNOT WRITE. `verify/source.nim` has no write operation,
# `tests/tverifypublished.nim` asserts `not compiles(s.put(…))`, and
# `ci/test/verify-published-readonly.sh` refuses a write call being added.
# Pointing it at production is an operator action with an operator credential
# (DEPLOY.md §3) — but unlike `--backend s3` on the publisher, it is a safe one.
#
#     just verify-published --url https://blocktracer.org --tree ./tree \
#       --ledger .chain-state/aztec-mainnet/coverage.json --allow-unrunnable CENSUS
verify-published *ARGS:
    nim c --hints:off -d:release --path:src -o:blocktracer-verify-published \
      src/blocktracer_verify_published.nim
    ./blocktracer-verify-published {{ARGS}}

# The suite, including the nine deliberately-broken trees the verifier must
# refuse. Runs offline: an in-process HTTP fixture on 127.0.0.1 provides the one
# backend that can answer the cache-header question and impersonate a host that
# answers 200 for every path.
verify-published-selftest: prepare-recordings
    nim c -r --hints:off --path:src tests/tverifypublished.nim
    bash ci/test/verify-published-readonly.sh
    bash ci/test/verify-published-readonly-test.sh

# ── has the transcribed cache contract drifted from the spec ───────────────
#
# `tools/verify/cache-policy.json` is a transcription of Static-Site-Architecture
# §2.9 (normative) and Publishing-And-Caching §4. This recomputes the sha256 of
# both sections against a `codetracer-specs` checkout and reports what moved.
#
# NOT A CI STEP, AND IT REFUSES RATHER THAN PASSING WHEN IT CANNOT LOOK: CI does
# not check out `codetracer-specs` (the same limitation `snapshot-contract-tables`
# above records), and a guard that exits 0 on an absent subject is the empty-set
# pass in disguise. Absent checkout ⇒ exit 2.
#
#     just cache-policy-drift
#     just cache-policy-drift --specs ../codetracer-specs --ref origin/latest
cache-policy-drift *ARGS:
    node tools/verify/cache-policy-drift.mjs {{ARGS}}

# ── the chain captures' call frames ─────────────────────────────────────────
#
# Derive `calltrace/<tx>.json` beside a committed capture's containers: the
# frames the recording opened, their nesting, the step each began at and the
# arguments the recorder wrote on the call.
#
# WHY IT EXISTS. The Call Trace pane served a paragraph on every real chain
# transaction — "they are listed once the session is live" — while the manifest
# beside it published `execution.frames: 1`. The frames were in the containers
# the whole time; what was missing was a derivation, not a capability. See
# `chain-instructions` above for the correction to the reasoning that had this
# recorded as impossible.
#
# SAME STANDING AS `chain-instructions`: an explicit sidecar authoring command
# using the prepared recordings and the development shell's reader. A
# snapshot with no `calltrace/` is a VALID tree — `ingest.nim` publishes
# whatever is there and the pane falls back to the note it always showed.
#
#     CT_PRINT=../codetracer-trace-format-nim/ct-print just chain-calltrace
chain-calltrace: prepare-recordings
    #!/usr/bin/env bash
    set -euo pipefail
    for d in client/fixtures/chain/*/; do
      [ -f "$d/snapshot.json" ] || continue
      CT_PRINT="${CT_PRINT:-${CT_FIXTURE_PRINT:?enter the development shell}}" node tools/chain/derive-calltrace.mjs "$d"
    done

# ── the Noir-frame fixture, and its two derivations ─────────────────────────
#
# `client/fixtures/noir-frames/` now uses the same genuine replay as the matching
# testnet transaction. Its immutable input includes the actual historical state
# witnesses. The former reconstruction helper remains separately available for
# explicitly synthetic experiments; this recipe must preserve the real fixture.
# Preparation uses the development shell's pinned runtime, writer and reader.
#
# BOTH DERIVATIONS ARE COMMITTED and both are asserted. `calltrace/` is the
# default view and `calltrace-unfolded/` is the same container with the policy
# turned off — a default that cannot be turned off is not a default, and the two
# carrying the same forty-six frames is what makes "folded, not elided" a
# measurement rather than a claim.
#
#     just noir-frames-fixture
noir-frames-fixture:
    #!/usr/bin/env bash
    set -euo pipefail
    out=client/fixtures/noir-frames
    node tools/fixtures/prepare-recordings.mjs --producer aztec --force
    export CT_PRINT="${CT_PRINT:-${CT_FIXTURE_PRINT:?enter the development shell}}"
    node tools/chain/derive-calltrace.mjs "$out"
    rm -rf "$out/calltrace-unfolded"
    tmp="$(mktemp -d)"
    cp "$out/snapshot.json" "$tmp/"; cp -r "$out/ct" "$tmp/"
    node tools/chain/derive-calltrace.mjs --no-fold "$tmp"
    mv "$tmp/calltrace" "$out/calltrace-unfolded"
    rm -rf "$tmp"
    node tools/chain/calltrace-fold-selftest.mjs

# ── @blocktracer/client — the Client SDK (M12a) ─────────────────────────────
# The chain-aware layer above the CodeTracer Embed SDK.

# The consumer-side conformance suite. Deliberately needs NO debugger on the
# Nim path: that the chain half compiles without one is the layering.
sdk-test: prepare-recordings
    nim c -r --hints:off tests/tclientsdk.nim

# The bidirectional import lint (Client-SDK.md §1.1), plus its own self-test —
# every rule driven against a synthetic tree carrying a deliberate violation.
# Pass CODETRACER_SRC (or keep a ../codetracer checkout) to scan the REAL Embed
# SDK for chain concepts as well.
sdk-boundary:
    ci/test/client-sdk-boundary.sh
    ci/test/client-sdk-boundary-test.sh

# The handoff: compile and run tests/tembedhandoff.nim against the real Embed
# SDK, so "a TraceSource the Embed SDK accepts" is checked by the Embed SDK.
# Needs CODETRACER_SRC or a ../codetracer checkout (ci/codetracer-ref.sh).
sdk-test-embed: prepare-recordings
    ci/test/embed-handoff-test.sh --require

# ── BlockTracer's own ViewModel layer (M12) ─────────────────────────────────
# Front-End-Architecture.md §3's table. The Tier-1 half runs with no debugger
# on the Nim path (`cd client && just test-viewmodels`); this is the other
# half — the degraded-state seam, compiled against the real Embed SDK, so the
# wire spellings the panes parse cannot drift from the ones this layer emits.
viewmodel-seam: prepare-recordings
    ci/test/viewmodel-seam-test.sh --require

# ── The debug route (M8a/M8b) ──────────────────────────────────────────────
# The hermetic half — the route, the arrangement, the pane renderers, the
# source renderer, §7.0's landing rule — is `cd client && just test-debug-route`
# and needs no debugger on the Nim path. These two are the halves that do.

# The five panes rendered over the Embed SDK's OWN five ViewModels, driven
# through MockBackendService. Needs CODETRACER_SRC or a ../codetracer checkout.
debug-panes: prepare-recordings
    ci/test/debug-panes-test.sh --require

# The VENDORED copies of CodeTracer modules: their bytes still hash to their
# manifests, and they still agree with upstream on every observable. Each
# self-test drives every failure path, so neither check is one nobody has seen
# say no.
#
# Two manifests over ONE vendor tree, `client/src/debugger/vendor/`, which
# mirrors CodeTracer's `src/` so every copy stays byte-identical to upstream
# rather than needing an edited import path:
#
#   * `headless_app/layout_model.nim` + `common/contributed_pane_id.nim` — the
#     pane arrangement and the contributed-pane grammar it imports.
#   * `viewmodel/viewmodels/flow_layout.nim` + `ui/flow_loop_math.nim` — the
#     Omniscience layout arithmetic.
#
# BOTH manifests are pinned to the CodeTracer pin (`ci/codetracer-ref.sh`), and both
# checks assert it. That is not decoration: part B of each check compares the
# copy against `$CODETRACER_SRC`, which IS that pin, so a manifest naming any
# other commit asks a question with no passable answer. The layout model was
# pinned to its own module's mainline until 2026-09-17 and its gate was red by
# construction on every SDK bump for exactly that reason — see the header of
# `ci/test/layout-model-vendor.sh`.
#
# For the flow arithmetic the pin carries a second meaning: the static export
# and the hydration bundle place inline values with this one arithmetic, and
# two commits would be two versions of it laying out one page.
layout-vendor:
    ci/test/layout-model-vendor.sh --require
    ci/test/layout-model-vendor-test.sh
    ci/test/flow-layout-vendor.sh --require
    ci/test/flow-layout-vendor-test.sh

# The vendored CodeTracer COMPONENT STYLESHEETS — the six `.styl` files that
# draw a CodeTracer window, and the reason the debugger stopped looking like a
# different product.
#
# A THIRD manifest over the same vendor tree, and it is here rather than in
# `layout-vendor` because what it protects is different in kind. Those two
# protect a COMPUTATION: where a pane goes, where a label goes. This protects
# the RULES — the tab strip, the connectors, the panel surface, the splitters,
# the buttons, the rows, the empty states. `client/src/design_system/
# ct_styl.nim` compiles these bytes into the stylesheet the site serves, so a
# local edit here is a fork of the product's appearance that no screenshot
# review would attribute to the right cause.
#
# Part B is a BYTE comparison, unlike the two above, and the script's header
# argues why at length: there is no observable short of the compiled CSS, the
# comparison is against a FIXED commit rather than a moving checkout so it has
# no false positive, and upstream's comments are where the reason for a rule
# lives — a copy whose prose has drifted compiles the same and has stopped
# being traceable, which was the whole point.
#
# The self-test drives all six failure paths plus the control, for the reason
# every gate here has one: a check whose failure path has never run is a check
# nobody has reason to believe.
ct-styles-vendor:
    ci/test/ct-styles-vendor.sh --require
    ci/test/ct-styles-vendor-test.sh

# CAN EVERY SHELL THAT RUNS THE EXPORTER ACTUALLY RUN IT?
#
# `nim` implies `brotli`: a shell providing nim can build and run
# `static_export`, and since CCP-6 that refuses without the `brotli` binary.
# Checked over each shell's REALISED inputs, because `devShells.default` names
# neither package and has both through `inputsFrom`.
#
# The self-test drives the four verdicts the gate can reach — pass, a named
# failure, DID NOT RUN over an empty subject, and a visible SKIP — because a
# gate whose failure path has never run is a gate nobody has reason to believe.
devshell-exporter-deps:
    ci/test/devshell-exporter-deps.sh
    ci/test/devshell-exporter-deps-test.sh

# THE CONVERSE OF `Dropped`: can a rule the port KEPT match anything?
#
# `ct-styles-vendor` above proves the INPUT is still upstream's bytes.
# `cd client && just test-ct-components-css` proves the OUTPUT is still a port
# of them, and one of its arms proves every rule the port DROPS is dropped on
# purpose with a reason. NOTHING PROVED THE OTHER DIRECTION, and three defects
# came out of that gap — two of them reported as fixed:
#
#   * `.component-container`, CodeTracer's panel surface, vendored, scoped and
#     served while nothing in the renderer emitted it;
#   * the nine vendored CodeTracer icons, whose `url()`s were fixed from a path
#     this site never published while ZERO of their selectors is emitted
#     anywhere;
#   * `.separate-bar` and `.dropdown-list`, each given a colour binding while
#     matching zero elements.
#
# `client/src/components/ct_css_reach.txt` is the register that answers it, and
# the gate is two halves that read the same bytes: the Nim suite asserts the
# register ACCOUNTS FOR every selector the port emits, and this asserts the
# register is TRUE OF THE EXPORTED SITE. Neither is the gate alone.
#
# The self-test runs FIRST and is the reason to believe the gate: fifteen arms,
# including the three mutations this defect class calls for with a control
# beside each, and five arms on the ways a checker of this shape passes while
# measuring nothing. A green gate whose detectors are dead is precisely the
# failure mode a gate written for "nobody checked the converse" must not have.
ct-css-reachable:
    ci/test/ct-css-reachable-test.sh
    ci/test/ct-css-reachable.sh

# ── The Noir corpus (fixtures/trace/tour) ───────────────────────────────────
# Two sets: `programs` are recordable and are the capability tour the demo chain
# publishes; `toolchainPrograms` exercise the toolchain and cannot produce a
# servable recording. See fixtures/trace/tour/README.md.

# Both sets, checked against what the toolchain actually does — including the
# KNOWN FAILURES, which report loudly when they start passing rather than
# asserting that a broken thing stays broken.
corpus-check args="": prepare-noir-recordings
    fixtures/trace/tour/check-corpus.sh {{args}}

# Proof that the known-failure mechanism decides in BOTH directions: an entry
# that stops holding must FAIL the run, the same observation without the flag
# must PASS, and the real corpus must pass so neither arm is vacuous.
corpus-selftest:
    fixtures/trace/tour/check-corpus.sh --selftest

# Regenerate the complete Noir fixture population through the canonical producer.
corpus-record args="":
    fixtures/trace/tour/record.sh {{args}}

# The tour's coverage of the Noir LANGUAGE, enumerated from the compiler's own
# AST enums rather than from a sample of programs. Every form is either
# demonstrated or carries an explicit reason; a form with neither fails.
corpus-coverage:
    node tools/noir-coverage.mjs

# Regenerate docs/NOIR-COVERAGE.md from the same source of truth.
corpus-coverage-doc:
    node tools/noir-coverage.mjs --markdown

# ── The engine seam (the Noir DAP port) ────────────────────────────────────
# CodeTracer's Noir DAP tests — `noir_flow_dap_test.rs`, `origin_noir_dap_test.rs`
# and the `noir-space-ship` GUI journey — over the engine BlockTracer actually
# ships and the container it actually vendors.
#
# This is the ONE lane in the repository that drives a real replay session: the
# Embed SDK's own `WorkerBackendService` against the published wasm32 engine in
# a Node worker, over `fixtures/trace/noir_space_ship/zk_shields.ct`. Every
# check names an artefact — a stepped position, a frame count, a variable's
# value, a loop iteration — and never a `success: true`.
#
# It needs the Embed SDK ($CODETRACER_SRC or ../codetracer) and an engine
# ($REPLAY_ENGINE_DIR, else client/dist/replay-engine, else it fetches the
# published one). It FAILS rather than skips when either is missing.
#
# **rc 124 means a request the engine never answered.** Not a slow test, not a
# broken one: a dropped request, which is what a pane spinning forever looks
# like from this side.
noir-engine-dap: prepare-recordings
    ci/test/noir-engine-dap.sh

# The self-test: every rule above driven against a deliberately broken input,
# each arm asserting that the check written FOR it is the one that reddens —
# plus the control that matters for a suite whose deliverable is failures, that
# each red check goes green on the engine's own reported values and so is not
# stuck red.
noir-engine-dap-test: prepare-recordings
    ci/test/noir-engine-dap-test.sh

# Generate a demo static tree into ./demo-site.
demo-gen out="demo-site" seed="blocktracer-demo-0": prepare-recordings
    nim c -r --hints:off src/blocktracer_demo_gen.nim --out:{{out}} --seed:{{seed}}

# Validate a static tree against the contract. ARGS go to the validator, e.g.
# `--pointer-targets DIR` (read src/blocktracer_validate.nim's header). Each
# argument reaches it as one word, whatever spaces it holds (`positional-arguments`,
# `"$@"`): `{{args}}` would be re-split by the shell.
[positional-arguments]
validate dir="demo-site" *args:
    nim c -r --hints:off src/blocktracer_validate.nim "$@"

# The same check, with the validator built `-d:release`: the deploy workflows run it
# over the site directory before uploading it. It judges the data plane reached from
# each chain pointer and the tree's own files (links, stray HTML, host control
# files); its scope is stated in docs/data-contract.md. Any non-zero exit
# refuses the tree: 1 conformance errors, 2 usage, 3 a check that could not be run
# (NOT MEASURED). It runs the same program over the same arguments as `validate`
# and differs only in the compiler flag.
[positional-arguments]
validate-release dir *args:
    nim c -r --hints:off -d:release src/blocktracer_validate.nim "$@"

# The one-time accepted-generations bootstrap (docs/data-contract.md, "Bootstrapping the
# accepted-generations record"). With only `--tree <snapshot>` it PLANS and writes
# nothing; `--apply --log FILE --backend …` writes through the publisher's writer.
accept-generations *args:
    nim c -r --hints:off -d:release src/blocktracer_accept_generations.nim {{args}}

# Generate a demo tree and validate it (the M5c end-to-end check).
demo: (demo-gen) (validate)

# ── the publish rehearsal: coverage, not volume ─────────────────────────────
#
# `validate` above asks whether a tree is WELL FORMED and `client-conformance`
# whether a consumer can READ it. Neither asks whether PUBLISHING it works,
# which is a property of the tree and the store together, and which was until
# now measured by publishing the whole thing and watching.
#
# That does not scale. Aztec is the first chain and a small one; a dress
# rehearsal of a large chain's tree is not something anybody runs before a
# deploy. And "run a smaller one" fails for a reason that was MEASURED on
# 2026-09-28: a 290-object rehearsal passed and a 460,589-object one then found
# a data-loss defect — because the small one had ONE CHAIN, and one chain cannot
# overwrite another's registry row. The defect needed cardinality 2, not scale.
#
# So `--mode partial` and `--mode full` are both checked against the same
# coverage contract, and BOTH can fail it. An unexercised object class, a
# missing cardinality, a conditional reached on one side only, or an invariant
# proven in the refusing direction but not the accepting one is a REFUSAL, not
# a percentage.
#
# This recipe runs the gate over the demo tree with the known-findings register,
# which fails in both directions (see `tools/rehearse/known-findings.json`).
rehearse mode="partial": (demo-gen)
    nim c --hints:off -d:release --path:src -o:blocktracer-rehearse src/blocktracer_rehearse.nim
    ./blocktracer-rehearse --tree demo-site --mode {{mode}} \
        --known-findings tools/rehearse/known-findings.json

# The same drill over any corpus, with NO register — `--tree` is repeatable, and
# two chains arriving as two producer trees is the shape the registry defect
# needs, so a real two-tree corpus makes the cross-chain invariant non-vacuous
# where a derived second chain leaves part of it vacuous (see
# `src/blocktracer/rehearse/corpus.nim`).
#
#     just rehearse-tree --tree client/dist             # the bytes about to ship
#     just rehearse-tree --tree a --tree b --mode full  # two real producer trees
#
# No register: an entry there is evidence about a specific measurement over a
# specific corpus, and applying it to a different one would excuse a finding
# nobody has looked at.
rehearse-tree *ARGS:
    nim c --hints:off -d:release --path:src -o:blocktracer-rehearse src/blocktracer_rehearse.nim
    ./blocktracer-rehearse {{ARGS}}

# Does the coverage gate BITE? Asserts both ends: a healthy corpus reaches every
# cell (a gate that can never be green gets turned off) and each deliberately
# broken corpus is refused by name.
rehearse-selftest:
    nim c -r --hints:off --path:src tests/trehearse.nim

# Report what a CONSUMER could not do with a published tree (the other end of M5b's
# seam). `validate` above asks whether the tree is well formed; this asks whether the
# client SDK can render it end to end without knowing who produced it.
client-conformance dir="demo-site":
    nim c -r --hints:off src/blocktracer_client_conformance.nim {{dir}}

# ── the recorder conformance kit ────────────────────────────────────────────
#
# One command over a `blocktracer/chain-snapshot@…` tree: ingest it, then run the
# producer-side validator and the consumer-side conformance report over what that
# produced. Three checks, none of which restates a rule — each is an existing entry
# point, and the §5 rules are `tools/chain/snapshot-contract.json`, read by the
# reader at compile time.
#
# The default subject is the shipped template, so `just conformance` with no
# argument is the kit checking itself.
conformance dir="conformance-kit/template/complete": prepare-template
    nim c -r --hints:off src/blocktracer_conformance.nim --snapshot {{dir}}

# Build the kit as a RELEASED ARTIFACT: the three binaries, the template and the
# README, in one directory that carries no path back to this checkout.
#
# THIS IS WHAT A RECORDER TEAM GETS, and the three things they must not need are
# a Nim toolchain, a repository checkout and a network. The binaries are built
# HERE, by us — both existing checks are BlockTracer code, so BlockTracer has to be
# built by somebody — and `-d:release` is what makes the result a shipped artifact
# rather than a debug build of a working tree.
#
# `ci/test/conformance-kit-sandbox.sh` is the arm that proves the negatives, by
# running this artifact somewhere they all hold — 19 checks, of which the last
# six are the FOURTH absence: no specification either. A refusal taken inside
# the sandbox has its rule id resolved against `contract/snapshot-contract.json`
# as shipped, which is what a recipient with a tarball and no checkout does.
#
# IT DOES NOT REBUILD ITS SUBJECT, and that is worth knowing before quoting a
# local result. `just conformance-kit-sandbox` runs the script against whatever
# `conformance-kit-release/` currently holds — a gitignored directory that may
# have been staged at another commit — so a local green is a statement about that
# directory and not about this ref. CI runs `just conformance-kit-release`
# immediately before the script, every time, which is what makes the CI arm a
# gate; run the pair locally too if the result is going to be quoted.
#
# STAGING OUTSIDE THE CHECKOUT IS AN OPERATOR PROCEDURE, not a gate: it needs the
# toolchain and a full `-d:release` build of three binaries, so putting it in the
# sandbox script would double that script's cost for a property one command
# demonstrates. `just conformance-kit-release /some/abs/path` is that command, and
# it was measured rc 0 on 2026-09-17 into a directory outside this repository.
#
# `out` MAY BE ANYWHERE, AND UNTIL 2026-09-17 IT COULD NOT BE. Every path here was
# built as `$(pwd)/{{out}}`, so an absolute argument produced `/repo//tmp/kit` and
# a relative one could only land inside the checkout — which means there was no
# invocation of this recipe that staged the artifact OUTSIDE the repository, while
# the artifact's whole claim is that it needs no checkout. `realpath -m` resolves
# either spelling to one absolute path (`-m` because the directory does not exist
# yet), and the `rm -rf` that follows is why the resolution has to happen before
# anything is deleted rather than inside a `cp`.
#
# THE CONTRACT TRAVELS WITH IT. The README told a recorder team that a rule id
# could be resolved against `tools/chain/snapshot-contract.json` "in the
# blocktracer repository" — the one thing the kit exists so that they do not have.
# "Compiled into the binary" is true and is not the same as "travelling with you":
# a recipient holding `S5-COUNTS-ROWS` had no file to look it up in, and
# `prestateStrategy`'s closed set lived in a spec document the release omits. The
# four data files the reader itself reads are copied in beside the binaries.
#
# `identifier-encodings.json` joined them when Data-Contract.md §5.6's declaration
# became reachable: the README now tells a recorder to pick an encoding token out
# of a closed set, and a closed set named in a README that does not travel with
# the README is a set the recipient cannot read.
#
# `finality-rules.json` joined them for the same reason when `provenance.identity`
# became declarable: its `finality.rule` is drawn from that closed set.
conformance-kit-release out="conformance-kit-release": prepare-template
    #!/usr/bin/env bash
    set -euo pipefail
    out="$(realpath -m '{{out}}')"
    rm -rf "$out"
    mkdir -p "$out/bin" "$out/contract"
    nim c -d:release --hints:off --out:"$out/bin/blocktracer-conformance" src/blocktracer_conformance.nim
    nim c -d:release --hints:off --out:"$out/bin/blocktracer-validate" src/blocktracer_validate.nim
    nim c -d:release --hints:off --out:"$out/bin/blocktracer-client-conformance" src/blocktracer_client_conformance.nim
    cp -r conformance-kit/template "$out/template"
    cp conformance-kit/README.md "$out/README.md"
    cp tools/chain/snapshot-contract.json "$out/contract/snapshot-contract.json"
    cp tools/chain/snapshot-format.json "$out/contract/snapshot-format.json"
    cp tools/chain/refusal-reasons.json "$out/contract/refusal-reasons.json"
    cp tools/chain/identifier-encodings.json "$out/contract/identifier-encodings.json"
    cp tools/chain/finality-rules.json "$out/contract/finality-rules.json"
    echo "conformance kit staged in $out/ — run $out/bin/blocktracer-conformance --snapshot $out/template/complete"

# Prove the released artifact needs no toolchain, no checkout and no network.
conformance-kit-sandbox:
    ci/test/conformance-kit-sandbox.sh

# ── Ethereum mainnet: container + chain data -> a §5 snapshot tree ──────────
#
# `tools/chain/produce-eth-snapshot.mjs` is the SECOND chain-snapshot producer in
# this repository and it shares no abstraction with the first. The Aztec
# producers are `capture-chain.mjs` and `follow-chain.mjs`; this is Ethereum
# mainnet's, written concretely and duplicatively on purpose — Chain-Delivery
# DEL-7 is the milestone allowed to extract a seam from the two, once there are
# two real consumers to measure one against (ING-7's two-consumer rule).
#
# IT TAKES A CAPTURE, AND THE CAPTURE IS NOW REPRODUCIBLE FROM COMMITTED INPUTS
# — see `just eth-capture` below, which is the recipe to reach for. This one is
# the bare producer: it takes a capture directory somebody already has and turns
# it into a tree, with no opinion about where the capture came from.
#
#     # 1. the capture, offline, from the committed input set
#     just eth-capture <recorder-binary> <recorder-commit>
#
#     # 2. or the bare producer over a capture of your own
#     just eth-snapshot <tx> <capture-dir> <run.log> <recorder-commit> <out-dir>
#
#     # 3. verify, from the RELEASED kit rather than from this repository's suite
#     just conformance-kit-release /abs/path/to/kit
#     /abs/path/to/kit/bin/blocktracer-conformance --snapshot <out-dir>
#     just eth-snapshot-control <out-dir> /abs/path/to/kit
#
# `--dry-run` prints the counts, the window and the archive-floor probe without
# writing anything, which is the cheap way to see what a run would publish.
eth-snapshot TX CAPTURE LOG COMMIT OUT *ARGS:
    node tools/chain/produce-eth-snapshot.mjs \
      --tx {{TX}} --capture {{CAPTURE}} --recorder-log {{LOG}} \
      --recorder-commit {{COMMIT}} --out {{OUT}} {{ARGS}}

# ── and the control that makes a green conformance run a VERDICT ────────────
#
# `blocktracer-conformance` printing `VERDICT: this tree conforms` is evidence
# about the tree only if the same command, on the same tree, with ONE member
# changed, refuses AND names the §5 rule that member belongs to. This runs the
# released kit over the tree and then over the same tree one member at a time.
#
# NOT IN `chain-selftest`, deliberately, and for the reason that recipe's own
# header gives about everything in it: every suite there is offline and
# toolchain-free over files already in this repository. This one needs a CAPTURE
# and a RELEASED KIT (gitignored), so wiring it in would buy a suite that reports
# SKIP forever. It is three-state instead: rc 0 every arm held, rc 1 an arm did
# not, rc 2 a subject is missing and NOTHING WAS MEASURED.
#
# THE REASON THE CAPTURE IS A PRECONDITION HAS CHANGED, and the sentence that
# used to be here is corrected rather than left standing. It said the capture was
# "not committable — the `.ct` ban", which was true of the CONTAINER and is still
# true of it. But the capture is no longer unavailable offline: its INPUTS are
# committed under `fixtures/chain-inputs/ethereum-mainnet/`, and `just
# eth-capture` produces the container and the tree from them in about nine
# seconds with no route off the host. What keeps this out of `chain-selftest` is
# now the RECORDER BINARY — a Rust build in the `codetracer-evm-recorder` sibling,
# which this repository does not build. The obstacle is the toolchain, not the
# chain data.
eth-snapshot-control SNAPSHOT KIT *ARGS:
    node tools/chain/produce-eth-snapshot-control.mjs \
      --snapshot {{SNAPSHOT}} --kit {{KIT}} {{ARGS}}

# THE ONE TRANSACTION THE COMMITTED INPUT SET DESCRIBES: a USDT transfer at
# mainnet block 26,083,328 index 8, hardfork PRAGUE, reached by replaying the 8
# preceding transactions in its block. Named once, here, because three recipes
# key a fixtures path from it and a second spelling would point one of them at a
# directory that does not exist.
ETH_CAPTURE_TX := "0xf6998cac9f5d2843729743b866bdc4b09bd119774bbec5e56f69f8819f2b71aa"

# ── the Ethereum capture, from COMMITTED INPUTS, with no network at all ─────
#
# `fixtures/chain-inputs/ethereum-mainnet/<tx>/` is the whole JSON-RPC
# conversation the capture reads: 472 answers, every one of them a fact about a
# finalised mainnet block. `tools/chain/eth-rpc-transcript.mjs --replay` serves
# them from a loopback port and SERVES NOTHING ELSE — there is no fall-through to
# the network, because replay mode never constructs an upstream client — so the
# capture below runs to completion in a namespace with no route off the host.
#
# WHY INPUTS AND NOT THE RECORDING. The `.ct` ban refuses a committed container
# and is right to: a recording pins a recorder version nothing tracks, and
# `fixtures/chain-health/readable-container` measured the cost of the other
# choice (regenerating it moved `containerBytes` 151,552 -> 77,824 across two
# container versions while not one checked fact moved). A transaction body, a
# block header and the account/storage/code state a replay reads cannot churn,
# because the chain they describe cannot change. So the inputs are committed and
# the container is produced.
#
# WHAT IT STILL NEEDS, and what therefore keeps it out of `chain-selftest`: the
# recorder BINARY, which is a Rust build in the `codetracer-evm-recorder`
# sibling and is not in this repository. The chain data is no longer the
# obstacle; the toolchain is.
# `nix build .#evm-recorder` builds that binary from this flake's pins (the writer
# at the last `meta.dat`-6 revision), and `nix build .#eth-capture-tree` runs this
# whole capture in the sandbox. `packages.site-staging` publishes the result.
#
# The container is NOT byte-identical between two runs over the same inputs, and
# that is a property of the RECORDER rather than of the inputs — measured over
# eight offline runs from this one transcript. Two mechanisms: a UUIDv7 recording
# id (every run differs) and the emission order of two storage variables within a
# step (a per-process coin flip). Decoded through `ct-print --full` the eight runs
# produce exactly two outputs, and both of them also occur online, so the
# transcript reproduces the live capture up to the recorder's own nondeterminism.
#
# `COMMIT` IS REQUIRED AND IS NOT DERIVED, which is deliberate. It is the commit
# of the checkout that BUILT the binary in `RECORDER`, it is published into every
# row's `runtimeCommit`, and NOTHING HERE CAN READ IT OFF THE BINARY —
# `codetracer-evm-recorder --version` answers `0.1.0` and no commit. A default of
# `git -C ../codetracer-evm-recorder rev-parse HEAD` would be right only when the
# binary came from that one checkout at its current HEAD, and silently wrong — not
# absent, WRONG — for a binary built in a worktree or before a pull. A figure
# published into provenance has to be stated by whoever knows it.
eth-capture RECORDER COMMIT TX=ETH_CAPTURE_TX OUT=".eth-capture/tree" *ARGS:
    node tools/chain/eth-rpc-transcript.mjs \
      --replay --transcript fixtures/chain-inputs/ethereum-mainnet/{{TX}} -- \
      bash tools/chain/eth-capture.sh \
        --recorder {{RECORDER}} --recorder-commit {{COMMIT}} \
        --tx {{TX}} --out {{OUT}} \
        --transcript fixtures/chain-inputs/ethereum-mainnet/{{TX}} {{ARGS}}

# ── does a held Ethereum container still record what the inputs produce? ────
#
# Regenerates the container from the committed inputs (`just eth-capture`, no
# network) and compares it with HELD through `tools/chain/eth-regen-check.mjs`:
# decoded by `ct-print --full`, canonicalised to erase the recorder's per-process
# interning order and nothing else. rc 0 SAME, 1 DIFFERENT (with the first path
# that differs), 2 a container the reader refuses, which is not a verdict.
#
# This is the check DEL-5 (2026-10-20) names as the condition for exempting a
# committed Ethereum container from `ban-added-ct-recordings`: the ban's reason is
# that a recording pins a recorder version nothing tracks, and this tracks it.
# HELD must live outside `.eth-capture/`, which `eth-capture` deletes first.
# Needs the recorder binary and `ct-print` (`$CT_PRINT`), so it is in no gate;
# its canonical form is graded offline by `eth-regen-check-selftest`.
eth-regen-check RECORDER COMMIT HELD TX=ETH_CAPTURE_TX:
    just eth-capture {{RECORDER}} {{COMMIT}} {{TX}} .eth-capture/tree
    node tools/chain/eth-regen-check.mjs {{HELD}} .eth-capture/tree/ct/{{TX}}.ct

# Re-record the committed input set against a live archive endpoint.
#
# THE ONE RECIPE HERE THAT NEEDS THE NETWORK, and the only one that should. It
# proxies the same capture to a real endpoint and writes every distinct answer
# into the fixtures tree, so `just eth-capture` can replay it forever after.
# ~3 minutes against a free public archive; the offline replay of the same
# conversation takes ~9 seconds.
#
# Re-record only for a reason you can state: the inputs are immutable facts, so a
# re-record over the SAME transaction should move only `recordedAt`, the two
# tip-dependent answers (`eth_blockNumber`, `eth_getBlockByNumber ['finalized']`)
# and the endpoint-identity ones. A re-record that moves an `immutable` answer is
# a finding about the endpoint, not a refresh.
eth-inputs-record RECORDER COMMIT TX=ETH_CAPTURE_TX UPSTREAM="https://eth.drpc.org" *ARGS:
    node tools/chain/eth-rpc-transcript.mjs \
      --record --upstream {{UPSTREAM}} \
      --out fixtures/chain-inputs/ethereum-mainnet/{{TX}} -- \
      bash tools/chain/eth-capture.sh \
        --recorder {{RECORDER}} --recorder-commit {{COMMIT}} \
        --tx {{TX}} --out .eth-capture/tree {{ARGS}}

# Hash every committed input against its manifest and report the ledger.
#
# Offline, toolchain-free, and in `chain-selftest` through
# `eth-rpc-transcript-selftest.mjs`, which runs this check over the real tree as
# well as over planted defects.
eth-inputs-verify TX=ETH_CAPTURE_TX:
    node tools/chain/eth-rpc-transcript.mjs \
      --verify --transcript fixtures/chain-inputs/ethereum-mainnet/{{TX}}

# ── the Ethereum RANGE capture: the tool a developer runs by hand ───────────
#
# `just eth-capture` records ONE named transaction from committed inputs. This
# records a RANGE, live, which is the development half of the ingestion
# pipeline: ask for blocks, look at what came out, ask again after a change.
#
#     just eth-range <recorder> <commit> --from 26157000 --to 26157002
#     just eth-range <recorder> <commit> --depth 3 --max 4
#     just eth-range <recorder> <commit> --depth 3 --plan     # cost, record nothing
#
# `--out` defaults to `.eth-range/tree` and NOT into `client/fixtures/chain/`.
# The Aztec capture defaults into the committed fixture tree; for Ethereum that
# path is refused by `ban-added-ct-recordings`, so defaulting there would make
# the first run fail for a reason unrelated to what the tool does.
#
# `--depth N` means the N blocks ending at the FINALIZED head, not at the tip —
# the one place this interface departs from `capture-chain.mjs`'s. Aztec counts
# below the tip because bodies are PRUNED below finalized; Ethereum's archive
# serves any depth, and what a block above finalized can still do is REORG OUT.
# `--from`/`--to` is not clamped: a height an operator names is a height they
# meant, and the run prints how far above finalized it reached.
#
# NOT in any gate, and that is deliberate: it needs the network and the recorder
# binary, so wiring it into `chain-selftest` would buy a suite that reports SKIP
# forever — the same reason `eth-snapshot-control` is out. The gated, offline
# half of this path is `just eth-capture`.
#
# COMMIT IS REQUIRED AND IS NOT DERIVED, for the reason `eth-capture`'s header
# gives: it is published into every row's `runtimeCommit`, the binary cannot be
# asked for it, and a default read off a sibling checkout's HEAD is silently
# WRONG — not absent — for a binary built in a worktree or before a pull.
eth-range RECORDER COMMIT *ARGS:
    node tools/chain/capture-eth-range.mjs \
      --recorder {{RECORDER}} --recorder-commit {{COMMIT}} {{ARGS}}

# ── Starknet mainnet: one block, re-run in StarkWare's own executor ───────────
#
# Records one block with `codetracer-cairo-onchain trace-block` (codetracer-cairo-
# recorder's `onchain/`: blockifier over cairo-vm, every step one executed CASM
# instruction) from a committed RPC TRANSCRIPT — no network — and turns the capture
# into a §5 tree with tools/chain/produce-starknet-snapshot.mjs. The transcript the
# recorder repository commits as its own test fixture is the default subject:
#
#   just starknet-capture ../codetracer-cairo-recorder/onchain/target/release/codetracer-cairo-onchain \
#     $(git -C ../codetracer-cairo-recorder rev-parse HEAD)
#
# Then `just conformance .starknet-capture/tree`. NOT in any gate, for `eth-range`'s
# reason: it needs the recorder binary. Its offline half is
# `starknet-producer-selftest.mjs` in `chain-selftest`.
starknet-capture RECORDER COMMIT TRANSCRIPT="../codetracer-cairo-recorder/onchain/tests/fixtures/mainnet-16664301" OUT=".starknet-capture/tree" *ARGS:
    bash tools/chain/starknet-capture.sh --recorder {{RECORDER}} --recorder-commit {{COMMIT}} \
      --transcript {{TRANSCRIPT}} --out {{OUT}} {{ARGS}}

# Trace a window of SUI checkpoints into one snapshot tree (Recorder-Move
# CXP-MOVE-1/2). The twin of `eth-range`: tools/chain/capture-sui-range.mjs reads
# the window over Sui's GraphQL service, measures the tracing floor (the first
# checkpoint at protocol 38, the first execution layer with trace hooks), records
# up to `--max` transactions through `codetracer-move-recorder replay` — which
# runs `sui replay --trace`, fetching exactly the object versions each
# transaction names — and runs tools/chain/produce-sui-snapshot.mjs over the lot.
#
#   just sui-range ../codetracer-move-recorder/target/release/codetracer-move-recorder \
#     $(git -C ../codetracer-move-recorder rev-parse HEAD) --depth 200 --max 6
#
# `sui` must be on PATH or given with `--sui`, built with the `tracing` feature
# (the official release binaries are). Output defaults to .sui-range/ (ignored).
# NOT in any gate, for `eth-range`'s reason: it needs the network and the
# recorder. Its offline half is `sui-producer-selftest.mjs` in `chain-selftest`.
# COMMIT is required and not derived, for `eth-capture`'s reason.
sui-range RECORDER COMMIT *ARGS:
    node tools/chain/capture-sui-range.mjs \
      --recorder {{RECORDER}} --recorder-commit {{COMMIT}} {{ARGS}}

# The same capture with NO network, over Sui's committed windows: each is captured from
# its own GraphQL transcript (fixtures/chain-inputs/sui-mainnet/<window>), served on
# loopback, and the published tree is their UNION (tools/chain/merge-sui-windows.mjs), as
# a chain's history accumulates by ranges. 28,845,372..28,845,373 straddles the traced
# floor — two transactions at protocol 36 are refused, three at 38 are traced — and
# 336,000,001 is the modern era. Recording ids are derived and clock readings pinned, so
# the tree is byte-identical run to run. Needs the recorder and a `sui` with `tracing`.
sui-capture RECORDER COMMIT OUT=".sui-capture/tree" *ARGS:
    #!/usr/bin/env bash
    set -euo pipefail
    trees=()
    for w in 28845372-28845373 336000001-336000001; do
      from="${w%-*}"; to="${w#*-}"
      dir=fixtures/chain-inputs/sui-mainnet/$w; [ -d "$dir" ] || dir=fixtures/chain-inputs/sui-mainnet/$from
      node tools/chain/capture-sui-range.mjs \
        --transcript "$dir" --from "$from" --to "$to" --max 1000 \
        --fixed-time 2026-10-22T00:00:00.000Z \
        --work ".sui-capture/work-$w" --out ".sui-capture/w-$w" \
        --recorder {{RECORDER}} --recorder-commit {{COMMIT}} \
        --positions-reader {{RECORDER}} {{ARGS}}
      trees+=(--tree ".sui-capture/w-$w")
    done
    node tools/chain/merge-sui-windows.mjs "${trees[@]}" --out {{OUT}}

# Trace a window of APTOS blocks into one snapshot tree (Recorder-Move CXP-MOVE-7).
# The twin of `sui-range`: tools/chain/capture-aptos-range.mjs reads the window over
# the Aptos REST API, records each user transaction through `codetracer-move-recorder
# aptos-replay` — which runs `aptos move replay --trace` from the CodeTracer fork
# (metacraft-labs/aptos-core, branch codetracer/value-tracing-aptos-node-v1.49.8, the
# value tracer on mainnet's aptos-node v1.49.8), reading every state
# value at the version before the transaction — and runs
# tools/chain/produce-aptos-snapshot.mjs over the lot. `--record DIR` writes the REST
# conversation as a transcript, waiting out the public node's rate limit.
#
# THE TRANSCRIPT IS RECORDED BY DEFAULT. The producer publishes a module's verified source
# only after rebuilding it itself from the package registries the capture read, which it
# takes from the run's transcript; a run with no transcript publishes no source. So unless
# ARGS names `--transcript` or `--record` itself (the two exclude each other), the recipe
# adds `--record .aptos-range/run-<UTC time>-<pid>/transcript`, a directory created fresh
# for this run (the creation fails rather than reuse one) and never shared with another.
#
#   just aptos-range ../codetracer-move-recorder/target/release/codetracer-move-recorder \
#     $(git -C ../codetracer-move-recorder rev-parse HEAD) PATH/TO/aptos --from H --to H
#
# NOT in any gate: it needs the network, the recorder and the fork's CLI. Its offline
# half is `aptos-producer-selftest.mjs` in `chain-selftest`.
aptos-range RECORDER COMMIT APTOS *ARGS:
    #!/usr/bin/env bash
    set -euo pipefail
    record=()
    case " {{ARGS}} " in
      *" --transcript "*|*" --record "*) ;;
      *)
        run=".aptos-range/run-$(date -u +%Y%m%dT%H%M%SZ)-$$"
        mkdir -p .aptos-range
        mkdir "$run"
        mkdir "$run/transcript"
        record=(--record "$run/transcript")
        ;;
    esac
    node tools/chain/capture-aptos-range.mjs --recorder {{RECORDER}} --recorder-commit {{COMMIT}} \
      --positions-reader {{RECORDER}} --aptos {{APTOS}} "${record[@]}" {{ARGS}}

# The same capture with NO network, from the committed REST transcript of mainnet blocks
# 1,158,421,321..1,158,421,323 (fixtures/chain-inputs/aptos-mainnet/), served on loopback:
# a request it does not hold fails the run. Recording ids are derived from each
# transaction and the clock pinned, so the tree is byte-identical run to run. Needs the
# recorder, the fork's `aptos` CLI and `ct-print`, given by path. The same tree is also
# a Nix derivation, `nix build .#aptos-capture-tree` (tools/chain/nix/aptos.nix), which
# packages all three and builds byte-identical to this recipe's output. That derivation
# is in `produced-captures` on x86_64-linux and in the `journeys-aptos` CI job (flake.nix
# says why); this recipe is for a machine that already has the tools.
aptos-capture RECORDER COMMIT APTOS OUT=".aptos-capture/tree" *ARGS:
    node tools/chain/capture-aptos-range.mjs \
      --transcript fixtures/chain-inputs/aptos-mainnet/1158421321-1158421323 \
      --from 1158421321 --to 1158421323 --max 1000 --fixed-time 2026-11-03T00:00:00.000Z \
      --work .aptos-capture/work --out {{OUT}} \
      --recorder {{RECORDER}} --recorder-commit {{COMMIT}} --positions-reader {{RECORDER}} \
      --aptos {{APTOS}} {{ARGS}}

# The Aptos journey set (tools/journeys/aptos/) over a site that publishes Aptos and Sui:
# a ledger version typed into search reaches its transaction, and the Sui rows beside it
# are the hash-identity control; and every step of an Aptos recording is on a document of
# its debug page, Move source or disassembly, served and hydrated, with Sui's all-
# disassembly recording as the control. CI runs the same set over `nix build .#site-aptos`
# (the `journeys-aptos` job). This recipe takes the Aptos tree by local path instead, so it
# also runs where the fork's CLI does not build: `just aptos-capture` writes
# .aptos-capture/tree, which goes stale silently, so on x86_64-linux prefer
# `nix build .#aptos-capture-tree` and pass its result. It is placed into `default` with
# Sui's produced tree.
# NOT in any CI job, for the same reason.
journeys-aptos APTOS_TREE=".aptos-capture/tree":
    #!/usr/bin/env bash
    set -euo pipefail
    tree="$(realpath {{APTOS_TREE}})"
    test -s "$tree/snapshot.json"
    {{rq}} nix build --impure -o .journey-site-aptos-result --expr "
      let f = builtins.getFlake (toString ./.); s = builtins.currentSystem; in
      f.packages.\${s}.default.overrideAttrs (old: {
        name = \"blocktracer-site-aptos\";
        postPatch = (old.postPatch or \"\") + ''
          cp -r \${builtins.path { path = $tree; name = \"aptos-mainnet-capture\"; }} client/fixtures/chain/aptos-mainnet
          cp -r \${f.packages.\${s}.sui-capture-tree} client/fixtures/chain/sui-mainnet
          chmod -R u+w client/fixtures/chain
        '';
      })"
    rm -rf .journey-site-aptos && mkdir -p .journey-site-aptos
    cp -R .journey-site-aptos-result/. .journey-site-aptos/
    chmod -R u+w .journey-site-aptos
    ./client/hydrate/fetch-engine.sh client/.replay-engine-cache
    nix run .#capture-env -- node tools/journeys/run.mjs --set aptos --dist .journey-site-aptos

# Is the Sui endpoint still serving the object versions it served when the
# committed reading was taken? tools/chain/sui-horizon-probe.mjs asks, on a fixed
# ladder of depths, for the exact versions transactions there consumed, with a
# control that must answer null; exit 1 names a rung the endpoint stopped
# serving. `--record` re-takes tools/chain/measurements/sui-endpoint-horizon.json.
# Needs the network, so it is not in `chain-selftest`; its verdict logic is.
sui-horizon *ARGS:
    node tools/chain/sui-horizon-probe.mjs {{ARGS}}

# How far back does each Aptos REST endpoint (the public fullnode, the public API host,
# the keyless archive) serve the state a replay reads at V−1, and is that still what the
# committed reading says? tools/chain/aptos-horizon-probe.mjs maps a ladder of ages
# (1 h … 2 y, and version 1,000,000) to versions against the archive, asks each endpoint
# for state there, brackets each endpoint's self-reported oldest version, and requires a
# version past the head to be refused. Exit 1 names a rung inside the window that stopped
# being served, or a window that shrank by more than 5%. `--record` re-takes
# tools/chain/measurements/aptos-endpoint-horizon.json. Needs the network (~80 paced
# requests), so it is not in `chain-selftest`; its verdict logic is.
aptos-horizon *ARGS:
    node tools/chain/aptos-horizon-probe.mjs {{ARGS}}

# Aptos mainnet's five yield windows: chosen by the rule in tools/chain/lib/aptos-windows.mjs
# (four fractions of the chain's elapsed time and one day back, ten blocks each), counted
# against the keyless archive (user / system / other transactions and the distinct entry
# modules), and the archive's anonymous rate limit read over one window's fetch set and
# over the committed capture transcript's replay reads. Writes
# tools/chain/measurements/aptos-yield-windows.json after every phase; `--resume` finishes a
# phase a rate limit stopped without re-selecting the windows. Needs the network, so it is
# not in `chain-selftest`; the selection rule and the committed pin are
# (`aptos-producer-selftest.mjs` §9).
aptos-yield-windows *ARGS:
    node tools/chain/aptos-yield-windows.mjs {{ARGS}}

# Publish a generated tree into a local object-store directory (M8 delta publisher).
# Idempotent + resumable: re-run to upload only new objects and flip current.json.
# SIGTERM releases the publisher's held lease (Publishing-And-Caching §2.5),
# against a stand-in `aws` that names the moment the lease is held and blocks
# after it, with SIGKILL as the negative control. `--mutants` also builds two
# publisher variants and checks that each check bites on its own line (no
# SIGTERM handler; a store that never grants the lease; a lease put without
# `--if-none-match`). Builds the CLI and a demo tree into a temp dir.
test-publish-sigterm:
    #!/usr/bin/env bash
    set -euo pipefail
    w=$(mktemp -d); trap 'rm -rf "$w"' EXIT
    {{rq}} nim c --hints:off --warnings:off -o:"$w/blocktracer-publish" src/blocktracer_publish.nim
    {{rq}} nim c -r --hints:off --warnings:off -o:"$w/gen" src/blocktracer_demo_gen.nim --out:"$w/tree" --seed:sigterm >/dev/null
    # It compiles two variants of the publisher itself.
    {{rq}} tests/publish-sigterm-selftest.sh --mutants "$w/blocktracer-publish" "$w/tree"

# Behind the container scan of the tree over the store (`tools/chain/scanned-publish.mjs`):
# the publisher switches no chain without that scan's passing verdict.
publish tree="demo-site" dest="published":
    nim c --hints:off -o:blocktracer-publish src/blocktracer_publish.nim
    node tools/chain/scanned-publish.mjs --publish-bin ./blocktracer-publish -- \
      --tree {{tree}} --backend local --dest {{dest}}

# ── does the Ethereum range capture reach an object store, and do the four ──
#    properties a deployed follower rests on hold for it?
#
# The ingestion pipeline is follower -> recorder -> snapshot producer -> publisher
# -> bucket. `just eth-range` is the first three; this measures the fourth over
# its output, and the first question about the fourth was not what needs building
# but whether it already accepts what the third produces. MEASURED on the
# 26157390-26157392 capture: it does, unchanged — `blocktracer-chain-ingest` turns
# the snapshot tree into the published layout and `blocktracer-publish` reconciles
# that against a store. No publisher, object-store or producer change was needed.
#
# WHAT IT PROVES, each over the real Ethereum tree: the tree publishes whole; the
# same tree again uploads ZERO and moves no byte; one object removed comes back
# and ONLY it; an object whose bytes changed under an unchanged key is skipped by
# the default cycle (the documented key-existence behaviour, stated as a control)
# and moved by `--refresh`, alone; §2.2's write order with the visibility flip
# LAST, read out of the kernel's rename record and armed by a mutant that moves
# the flip first; one writer per chain, with a second concurrent publisher refused
# by name while the lease is held and admitted once it is released.
#
# CREDENTIAL-FREE, AND IT MUST STAY THAT WAY. The backend is a local directory,
# whose `putIfAbsent` is a genuine `O_CREAT|O_EXCL` — so the lease it proves is
# the real one. Production buckets are operator-held and `publish-r2.yml` is
# `workflow_dispatch`-only because §6c keeps the pointer flip with a human.
#
# NOT IN ANY GATE, for `eth-range`'s own reason: its subject is a live capture
# that needs the network and the recorder binary, so a gate over it would report
# SKIP forever. An ABSENT subject is exit 2 here rather than exit 0 — a run with
# nothing to measure would otherwise report five properties proved over nothing.
#
#     just eth-range <recorder> <commit> --from 26157390 --to 26157392
#     just eth-publish-proof
#     just eth-publish-proof --snapshot .eth-range/tree --keep
eth-publish-proof *ARGS:
    bash tools/chain/eth-publish-proof.sh {{ARGS}}

# ── does publishing RANGE AFTER RANGE into one store keep every height listed? ──
#
# `eth-publish-proof` proves one cycle. A deployed follower publishes range after
# range into one store, and that COMPOSITION lost coverage silently. MEASURED on
# the two real adjacent ranges 26157390-92 and 26157393-95: ingested separately
# at generation "1" and published into one store, the second cycle exited 0,
# flipped the pointer to head 26157395, and SKIPPED exactly four objects — the
# whole-chain singletons `g/1/height/0.json`, `g/1/blocks/0.json`,
# `g/1/summary.json` and `g/1/root.json`, which are `ocGenMap`/`ocGenRoot` and so
# key-existence: present implies skip. The height map still held only the first
# range. Three heights were unlisted and nothing failed.
#
# THERE ARE TWO SHAPES AND THEY DIFFER IN DETECTABILITY, which is the finding
# worth more than the fix:
#
#   * same generation, singletons collide -> `verify-published` fails POINTER,
#     because the pointer leads its own height map.
#   * a fresh generation per range, each mapping only its own heights -> POINTER
#     **PASSES**. The maps are self-consistent and the store has quietly dropped
#     every earlier range from the index. The only check that sees it is LEDGER,
#     and LEDGER is UNRUNNABLE without a coverage ledger — so before this work
#     that shape had no detector at all. A detector that cannot run is
#     indistinguishable from a detector that passes.
#
# So `eth-ingest-range.mjs` files each captured range in a coverage ledger,
# ingests the UNION over everything filed, and derives the generation id from
# what the generation contains. The ledger is also what makes LEDGER runnable.
# `--no-merge` keeps both shapes reproducible, as Aztec's `ingest-range.mjs`
# does for the same reason.
#
# NOT IN ANY GATE, for `eth-publish-proof`'s reason: the subjects are live
# captures needing the network and the recorder binary. An ABSENT subject is
# exit 2, never exit 0. Arm 5 (overlap) needs a third capture and SKIPS loudly
# without one rather than claiming anything about overlap.
#
#     just eth-range <recorder> <commit> --from 26157390 --to 26157392
#     mv .eth-range/tree .eth-range/tree-A
#     just eth-range <recorder> <commit> --from 26157393 --to 26157395
#     just eth-coverage-proof --a .eth-range/tree-A --b .eth-range/tree
eth-coverage-proof *ARGS:
    bash tools/chain/eth-coverage-proof.sh {{ARGS}}

# ── Visual-design capture harness (VD.0) ────────────────────────────────────
# Screenshots of every named view at every viewport in both themes. See
# tools/capture/README.md. `capture` with no arguments is a FULL REGENERATION
# and cleans screenshots/ first, so a renamed view leaves no stale image.

# Install the pinned Playwright package and its browser (once).
#
# `npm ci` and not `npm install`: the lockfile pins the exact version, and that
# version must equal the one the pinned Nix environment's browser bundle was
# built for (`nix run .#capture-env -- --print-pin | grep playwright`). A skewed
# pair usually WORKS and silently changes the pixels, which is why
# lib/pinned-env.mjs refuses it rather than hashing it.
#
# The browser download is for HOST runs only. Inside the pinned environment the
# browsers come from the store, so the download is skipped there.
capture-setup:
    cd tools/capture && npm ci --no-audit --no-fund && npx playwright install chromium

# Capture. Pass targeting flags through, e.g.
#   just capture "--view tx-detail --size wide --theme dark"
capture args="":
    node tools/capture/capture.mjs {{args}}

# Print the named view list, the viewport set, the theme axis and the canary.
capture-list:
    node tools/capture/capture.mjs --list

# verify_capture_covers_named_view_list, verify_full_regen_removes_stale_images
# and verify_corpus_subject_drift_is_detected — the last one being the check that
# every PNG is a photograph of the subject its view still resolves to. The first
# three assertions are about names; that one is about content, and it is the only
# thing that notices a chain rename moving every image's subject while the view
# list, the file list and the chain coverage all stay green.
capture-coverage:
    node tools/capture/check-coverage.mjs

# verify_no_badge_is_clipped_out_of_its_own_cell.
#
# The assertion `check-coverage` cannot make. E proves every published chain is
# the SUBJECT of a ready view; it says nothing about whether the page can be
# READ, and on 2026-09-05 that gap shipped a provenance label cut at
# `live Noir call f` — the debugger register's only claim to be showing real
# network data — with every gate in the tree green.
#
# It walks the BUILT REGISTRY rather than `views.mjs`, so it reaches the real
# chains' transaction pages, which no captured image shows: every `tx-detail--*`
# view resolves through the synthetic chain. Two controls run first and the
# sweep is not believed unless both hold — exit 2 means the instrument failed,
# which is a different verdict from exit 1, a page defect.
capture-legibility:
    node tools/capture/check-badge-legibility.mjs

# verify_copy_result_is_shown_without_colour_alone.
#
# The assertion H2 cannot make. H2 asks whether the stylesheet has a RULE for
# every class the bundle adds; `stylesheetDrawsClass` is one regex, so `.copied{}`
# — a rule drawing nothing — turns it green. This asks what the rule DRAWS: that
# both copy results render, differ from the un-clicked control, differ from each
# other, and stay distinct with colour removed, in both themes.
#
# `bindCopy` promises "The result is SHOWN, both ways … a copy control that
# silently failed would be the affordance-that-lies defect wearing a tick", and
# until 2026-09-06 nothing drew either class, so neither result was shown.
capture-copy-affordance:
    node tools/capture/check-copy-affordance.mjs

# verify_canary_capture_is_byte_identical — ADVISORY on a host; use
# `just capture-canary-pinned` for a tier-1 verdict.
capture-canary:
    node tools/capture/check-canary.mjs

# What the pinned capture environment fixes, and its content-hash id. Two
# hashes are comparable only if two runs print the same id.
capture-env-pin:
    nix run .#capture-env -- --print-pin

# The tier-1 determinism canary, in the pinned capture environment
# (tools/capture/capture-env.nix — browser build, fontconfig set and renderer
# flags fixed; no daemon, no VM).
#
# ON DARWIN THIS IS STILL ADVISORY. The pinned Chromium rasterises through the
# host's CoreGraphics/CoreText stack, which no derivation can pin, so the
# harness refuses to call it a tier-1 verdict however pinned the inputs are.
# Linux is where a tier-1 verdict is producible, and CI is the environment that
# has to reproduce itself.
capture-canary-pinned args="":
    nix run .#capture-env -- node tools/capture/check-canary.mjs --no-build {{args}}

# Full regeneration in the pinned capture environment.
capture-pinned args="":
    nix run .#capture-env -- node tools/capture/capture.mjs --no-build {{args}}

# All four VD.0 verifications in the pinned capture environment.
capture-selftest-pinned:
    nix run .#capture-env -- node tools/capture/selftest.mjs

# The gate a baseline comparison must pass before it may be believed.
capture-gate:
    node tools/capture/require-deterministic.mjs

# ── Journey conformance (spec claims, judged in a browser) ──────────────────
# Each journey is a sentence from the spec — "a visitor who opens X sees Y" —
# asserted by loading the artefact CI deploys in a real browser. See
# tools/journeys/README.md for what is and is not claimed.
#
# These are NOT `just test`: that recipe is the Nim suites over rendered markup,
# which run in seconds and need no browser. These need a built site, a browser
# and — for the journeys that drive a live session — the 18 MB replay engine.

# NOT into client/dist: the exporter removes that directory and writes it again,
# so an engine staged inside it is destroyed by the next export.

# Fetch the PINNED replay engine into client/.replay-engine-cache, once (18 MB).
journeys-engine:
    ./client/hydrate/fetch-engine.sh client/.replay-engine-cache

# ── the engine pin ─────────────────────────────────────────────────────────
#
# The engine is the one artefact this repository consumes and does not build,
# from an origin that always serves its publisher's latest deployment. It used
# to be taken unpinned: two agents an hour apart on 2026-09-04 received
# different engines (`e63dd40a…`/18,117,700 and `22acb8e1…`/18,117,658 bytes)
# and lost a like-for-like comparison to it, and the sha256 block that would
# have caught it was RECORDING the hashes rather than checking them.
#
# `client/hydrate/engine-pin.txt` now names the bytes; `fetch-engine.sh`
# asserts them; and these two recipes are the check and the deliberate bump.

# Does the pin bite? Nine refusals over a synthetic origin, plus the three
# places that describe the engine (pin, Nim constant, deploy workflow) agreeing.
# Offline — a gate that needs the publisher to be up gets skipped.
engine-pin-check:
    node tools/deploy/engine-pin-selftest.mjs

# ── existence checked as freshness ─────────────────────────────────────────
#
# One mechanism, 10 reuse-decision sites in this repository. A guard tests that
# a built artefact is THERE and the decision made on the answer is that it is
# THIS SOURCE'S. Every one of them carried a remedy — "build it first", "run
# without --no-build first" — naming the exact condition an existence test
# cannot detect.
#
# THAT NUMBER IS NOW CHECKED, and it needed to be: it said EIGHT while
# `build-freshness-selftest.mjs`'s `SITES` held ten, having been re-measured on
# 2026-09-05 (the register before that said fifteen across both repos and the
# tree said otherwise) and never moved again as sites were added. It is the same
# copy-goes-stale failure the `chain-selftest` header above once had, in a second
# comment, and it was found the same way — by reading the tool instead of the
# sentence. The suite now parses this line and compares it to its own list, so a
# site added there without moving this number is a red rather than a drift.

# Does the freshness question decide, and is it asked at every reuse decision?
build-freshness-selftest:
    node tools/capture/build-freshness-selftest.mjs

# Move the pin to the engine the publisher is serving NOW, and print the diff.
# Deliberately manual: a pin a script updates on its own is the unpinned state
# wearing a file. Review the diff, reconcile ReplayEngineWasmBytes, commit both.
engine-pin-update:
    ./client/hydrate/update-engine-pin.sh

# Run the journeys over an already-built site (client/dist).
journeys *ARGS:
    node tools/journeys/run.mjs {{ARGS}}

# `export-hydrated`, not `export`: the two disagree about the debug route, and
# the deployed one is the one that ships the hydration bundle.

# Build the deployed shape, then run every journey over it.
journeys-build: journeys-engine
    cd client && just export-hydrated
    node tools/journeys/run.mjs

# Slower than `journeys-build` and the stronger claim: it removes every question
# about which flags the local build used. This is what CI runs.

# The journeys over `nix build .#default` — byte-for-byte what the deploy uploads.
journeys-deployed:
    #!/usr/bin/env bash
    set -euo pipefail
    {{rq}} nix build .#default
    rm -rf .journey-site && mkdir -p .journey-site
    cp -R result/. .journey-site/
    chmod -R u+w .journey-site
    # INTO THE CACHE, and let the runner stage from there — which is what the
    # `journeys` CI job already does, and what `lib/engine.mjs` is written for.
    # Fetching straight into `.journey-site/replay-engine` made this the only
    # path that could present `stageEngine` with two complete-but-different
    # engines (a fetched one in the tree, an older one in the cache), which it
    # now REFUSES rather than silently picking between. One fetch, one cache,
    # one engine, and `--engine-cache` stays the only way to name a different one.
    ./client/hydrate/fetch-engine.sh client/.replay-engine-cache
    node tools/journeys/run.mjs --dist .journey-site

# Each mutation is restored byte-for-byte, and the assertion is proved green
# again afterwards — otherwise a mutation that failed to apply scores a kill.

# Do the journeys bite? One mutation per arm, each aimed at one named assertion.
journeys-selftest:
    node tools/journeys/selftest.mjs

# One SHARD of it, for a runner with a wall-clock box. 62 arms is ~115 minutes
# and `the-timeline-can-be-dragged` alone is ~45 of them; a run under an agent's
# background task was killed at ~60 minutes on arm 47 of 62 with no verdict.
# `--arm` cannot answer that — it selects by name, and a name is not a budget.
#
#   just journeys-selftest-shard 1 4     # …and 2 4, 3 4, 4 4, in any order
#   just journeys-selftest-combine 4
#
# A SHARD IS NOT A RUN. Its verdict is about the arms it holds; `combine` is
# where the suite's claim is made, and it refuses unless the shards cover the
# arm list exactly.
journeys-selftest-shard I OF:
    node tools/journeys/selftest.mjs --shard {{I}}/{{OF}}

# ONE verdict over the shard journals. Fails unless every arm was run exactly
# once and killed; a shard that never ran is reported by name as DID NOT RUN,
# because "three of four shards passed" is not a claim about this suite.
journeys-selftest-combine OF:
    node tools/journeys/selftest.mjs --combine {{OF}}

# Does the selftest SAY when it did not run? It has been observed dying part-way
# through its arm list with no RESULT line, and a stall producing no verdict
# reads to a human exactly like a suite nobody bothered to run. Machinery that
# reports an ending is only exercised by an ending, so an ordinary run covers
# none of it: this produces four real ones — an unmatched filter, SIGTERM
# mid-arm, SIGKILL mid-arm, and a throw — and demands each name itself. It also
# proves the SIGTERM path puts the mutated file back, which a `finally` cannot.
journeys-selftest-verdict:
    bash tools/journeys/selftest-verdict-test.sh

# Does a NEVER RAN say WHY the journey stopped, and not only WHERE? The verdict
# has two causes with opposite remedies — a mutation that reached further than
# its target, or a gesture that timed out in a phase the mutation cannot reach —
# and `run.mjs` already records a thrown journey's STACK as that assertion's
# detail. `logMissDiagnosis` printed the assertion NAMES and dropped the
# details, so the two readings arrived identically and PR #105's shard 4 cost a
# reconstruction from the journal, the arm's replacement text and the enclosing
# proc's scope to establish what one stack line says. Pure node: no browser, no
# build, no corpus.
journeys-selftest-diagnosis:
    node tools/journeys/selftest-diagnosis-test.mjs

# All four VD.0 verifications, end to end. The settle suite is named here so
# a missed load wait is checked even when the capture regeneration never starts.
capture-selftest:
    node tools/capture/settle-selftest.mjs
    node tools/capture/selftest.mjs

# ── Review brief and the quality gate (VD.1) ────────────────────────────────
# The brief's §4 is generated from tools/capture/expectations.mjs; the gate is
# evaluated over reviews/ledger.json. See tools/visual-review-brief.md.

# Regenerate the brief's per-view expected-elements section.
review-brief:
    node tools/capture/render-brief.mjs

# verify_brief_has_expectation_block_per_view
review-check-brief:
    node tools/capture/check-brief.mjs

# verify_corpus_names_the_build_it_photographs (H1) and
# verify_hydration_adds_no_class_the_page_cannot_draw (H2).
#
# The campaign photographs `client/dist` — `just export`, zero JavaScript — and
# the deployed site is `flake.nix`'s `packages.default`, which exports the same
# routes with `-d:hydrationBundle`. `debugLayout` emits that script, so every
# `debugger*` view and `tx-detail--session` are captures of a build no visitor
# is served. That is a gap in the INSTRUMENT, and until VD.11 nothing a reviewer
# read said which build was in front of them: one shipped reason string
# misattributed its own cause to it and one P1 was nearly filed on it.
#
# H1 decides the per-view answer from the two built trees and `render-brief.mjs`
# renders it into every block, so the brief's claim is measured. H2 is the
# assertion the campaign could not make before: a class the shipped bundle adds
# and the inlined stylesheet cannot draw is invisible to every capture and every
# reviewer, which is the affordance-that-lies defect with a build boundary
# hiding it.
#
# NO VERDICT rather than PASS without both trees — `just capture ""` builds them.
capture-hydration-divergence:
    node tools/capture/check-hydration-divergence.mjs

# Re-measure and rewrite the committed map. Read the diff: a view moving between
# arms means a route started or stopped serving a session.
capture-hydration-divergence-write:
    node tools/capture/check-hydration-divergence.mjs --write

# Emit the sub-agent prompts for one captured image, e.g.
#   just review-prompt "--view tx-detail --size wide --theme light --all"
review-prompt args="":
    node tools/capture/review-prompt.mjs {{args}}

# Merge reviewer reports into reviews/ledger.json. The ONLY way an entry gets
# into the ledger: a hand-written one is how VD.1's reviewer defeated the
# determinism gate, and the ledger is the gate's evidence. Each report is the
# ```json block brief §10 Part 2 defines.
#
#   just review-ingest "--dir reviews/rounds/vd5-round3 --gate-scope debugger/wide/dark"
#
# It also establishes the one thing gate.mjs cannot: that all six reviewers of
# a triple looked at the SAME bytes (G2's "the exact image"), by recording each
# capture's sha256 and refusing a set that disagrees.
review-ingest args="":
    node tools/capture/ingest-review.mjs {{args}}

# Does every ledger entry still match the report it was built from?
#
# `imageSha256` establishes that six reviewers looked at the same pixels;
# nothing established that the LEDGER still matches the round file it claims to
# have been built from — and that gap is not hypothetical. A reviewer agent that
# stalled and was relaunched finished 68 minutes later and rewrote its round
# file after the ingest had run, leaving a committed ledger entry and a file on
# disk that disagreed while every check in the pipeline stayed green: the gate
# re-hashes the IMAGE, and ingest had already finished.
#
# Reports NO VERDICT rather than PASS over a ledger with nothing to check.
#
# Pass a round directory to ALSO check the other direction — that every report
# FILE in it parses and reached the ledger:
#
#   just review-verify reviews/rounds/vd9-r1
#
# The two are different questions and the second one is not implied by the
# first. `--verify` walks the LEDGER, so a report that was never ingested leaves
# nothing to iterate over and the round looks complete from that side while a
# reviewer's judgement is missing from the evidence the gate decides over. In
# vd9-r1 a report was written with its json fence opened and never closed;
# ingest refused it, correctly and loudly, and had that refusal scrolled past,
# every remaining check would have been green over a five-lens "six-lens" triple.
# It is the file-existence-is-not-completion hazard once more, one step later.
review-verify round="":
    node tools/capture/ingest-review.mjs {{ if round == "" { "--verify" } else { "--verify-round " + round } }}

# Proof that the ingest refuses — one case per rule, plus a base case that must
# be ACCEPTED so the file cannot pass by rejecting everything.
review-ingest-selftest:
    node tools/capture/ingest-selftest.mjs

# verify_gate_definition_is_machine_checkable — the gate over the findings ledger.
review-gate args="":
    node tools/capture/gate.mjs {{args}}

# The ledger schema and the five gate conditions.
review-gate-explain:
    node tools/capture/gate.mjs --explain

# Proof that the gate decides: every condition independently blocks.
review-gate-selftest:
    node tools/capture/gate-selftest.mjs

# verify_deliberate_break_is_detected — list, run, or grade a recorded round.
review-break args="--list":
    node tools/capture/break-check.mjs {{args}}

# All three VD.1 verifications, end to end.
review-selftest:
    node tools/capture/review-selftest.mjs

# ── Foundations pass (VD.2) ─────────────────────────────────────────────────
# The web-lineage token layer lives in client/src/design_system/web.tokens.json
# and is emitted by tokens.nim. See docs/DESIGN-DIVERGENCES-WEB.md.

# verify_no_raw_values_in_views, plus the Design-System.md §4.1 divergence rule.
# --require-built turns the shipped-CSS cross-check from NOT RUN into a failure,
# so the local run is strictly stronger than CI's bare-Node one.
design-check:
    node tools/design/check-tokens.mjs --require-built

# The same checks without a build — exactly what the visual-design CI job runs.
design-check-bare:
    node tools/design/check-tokens.mjs

# What each check decides, and why the allowlist is what it is.
design-explain:
    node tools/design/check-tokens.mjs --explain

# Regenerate the implemented-binding table in the divergence document.
design-bindings:
    node tools/design/check-tokens.mjs --write-bindings

# What each STALE `ledger@<revision>:<id>` citation points at, then and now.
#
# B4 NOW CALLS THIS (Q21). It used to assert revision CURRENCY as a proxy for
# "this citation still means what the comment says", which never missed a
# meaning change and fired on every citation at every ingest regardless of what
# the round touched — three consecutive rounds turned the same five tx-detail
# sites red while re-reviewing debugger triples, all SAFE-RESTAMP every time.
# `tools/design/lib/citation-meaning.mjs` is the shared half; B4 fails only on
# MEANING-CHANGED, on an id that has left the ledger, and on a revision not in
# history.
#
# This command stays, and is still the thing to run when B4 is red: it prints
# the two texts side by side so the reader can see WHAT changed rather than
# being told THAT something did.
#
# Prints the finding as it stood at the cited revision beside the finding at
# that id now, and classifies each site SAFE-RESTAMP or MEANING-CHANGED.
design-citations:
    node tools/design/citation-evidence.mjs

# Proof that the token lint DECIDES: every rule driven against the real product
# source carrying one deliberate violation, restored byte-identically after.
design-selftest:
    node tools/design/check-tokens-selftest.mjs

# verify_the_arrangement_did_not_move — the element-geometry diff between two
# BUILT TREES, for the operator's standing constraint on every finish pass:
# "The special arrangement on the blockexplorer page stays (i.e. the top bar,
# the transaction details panel, etc)."
#
# It looks at no pixels — a finish pass is allowed to change every one of them.
# It compares the page-absolute box of every structural element, the count of
# each, and the document's own tag-plus-class sequence, and prints what differs.
#
# It takes TWO trees, which is why it is not a CI gate and is not in
# `design-verify`: CI has one. Build the comparison tree first —
#
#   git stash push -- client/src/components/styles.nim
#   (cd client && just export) && cp -R client/dist /tmp/dist-before
#   git stash pop && (cd client && just export)
#   just design-arrangement /tmp/dist-before client/dist
#
# exit 0 nothing moved · 1 something did · 2 the check could not run.
design-arrangement BEFORE AFTER="client/dist":
    node tools/capture/check-arrangement.mjs {{BEFORE}} {{AFTER}}

# verify_foundations_round_reaches_bar — the gate narrowed to the foundations
# criteria, with the FULL gate reported alongside it and never in place of it.
review-gate-foundations args="":
    node tools/capture/gate.mjs --foundations {{args}}

# Every VD.2 design check, including the ones that need a build. Run
# `cd client && just export` first — `design-check` passes --require-built and
# fails, rather than skipping, when there is no dist/ to cross-check.
design-verify: design-selftest design-check

# Live-reload dev server for the IsoNim client site. Runs the client's real
# static exporter, serves client/dist/, and reloads every open tab on any edit
# under client/src or src/ (the shared contract + demo generator). Delegates to
# the client workspace so paths resolve from there. `just dev [PORT] [HOST]`.
dev *ARGS:
    cd client && just dev {{ARGS}}

# Build the CLI binaries.
build:
    nim c --hints:off -d:release -o:blocktracer-demo-gen src/blocktracer_demo_gen.nim
    nim c --hints:off -d:release -o:blocktracer-validate src/blocktracer_validate.nim
    nim c --hints:off -d:release -o:blocktracer-publish src/blocktracer_publish.nim

# ── is the PUBLISHED KEY LAYOUT unchanged? ─────────────────────────────────
#
# `just byte-identity <ref>` builds both producers from `<ref>` AND from the
# working tree, runs both over the same six committed captures, manifests every
# published object with sha256, and reports the object count and the
# differing-line count per tree and in total.
#
# IT TAKES A REF BECAUSE THE CLAIM IS ABOUT TWO BUILDS. "Every shard path this
# project has published is still addressable" (Publishing-And-Caching.md §6.1,
# §6.2) cannot be asserted by any test in this repository: a test compiled from
# one tree can only see one of the two producers the claim compares. There is no
# default ref, because a default of HEAD would compare the working tree to itself
# whenever the change under review was already committed, and report zero for
# that reason.
#
# WHY IT IS A RECIPE NOW. It was an operator procedure, and every reviewer
# re-invented it from nothing — two trees, six captures, sha256 manifests, mutant
# controls. The last one recorded that rebuilding it consumed most of the review.
#
# `just byte-identity-mutant <ref>` ADDS THE CONTROL, and the control is not
# optional evidence: this diff has reported zero on every run it has ever had,
# and a comparison that always reports zero is indistinguishable from one that
# cannot fail. The mutant builds a third pair from a COPY of the working tree
# with one field of `tools/chain/identifier-encodings.json` changed — `hex`'s
# `stripPrefix`, emptied — and REQUIRES the differing-line count to be non-zero.
# Nothing is mutated in this repository, so an interrupted run cannot leave it
# modified.
#
# THE MUTANT IS NOT THE `case` RULE, AND THAT IS THE MEASUREMENT'S CONTENT
# RATHER THAN A GAP IN IT. Every identifier in every committed capture is already
# lowercase, so no mutation of the case rule can move a byte: measured, a mutant
# of `identifierKeyForm` moves NOTHING at all, while the `stripPrefix` mutant
# above moves 6,157 manifest lines and stops the demo producer dead. This diff is
# live for the payload composition and SILENT ABOUT CASE BY CONSTRUCTION, which is
# why the evidence for per-encoding case handling is
# `tests/tidentifierencoding.nim` plus two compile-time refusals and not this.
#
# A DIFFERING LINE IS NOT AN OBJECT. An object whose PATH moved contributes two
# lines (the old path leaves, the new one arrives) and an object whose BYTES moved
# contributes two as well; only a tree the mutant could not publish at all
# contributes one per object. So the mutant's 6,157 lines over 11,043 objects are
# roughly 2,900 moved objects plus the 309 of a demo tree that refused. The line
# count is what is reported because it is what `diff` can be held to without the
# recipe interpreting it.
#
# IT DOES NOT COVER §5's GLOBAL HASH INDEX, AND THE RUN SAYS SO ON EVERY RUN.
# The set this zero is a zero over is "what the two PRODUCERS write". The global
# index is written by `buildGlobalHashIndex` in `client/src/static_export.nim`
# during the SITE EXPORT, which this recipe does not run — so the headline
# artifact of the per-shape widening sits outside its own zero. Measured at
# a145e68 and re-measured unchanged against the merged `dev` 4db3414: 51 of
# 11,043 objects are index objects, ALL under `idx/hash/1/` and ALL in the demo
# tree, 0 in format 2, and there is NO `idx/hash/meta.json` in any tree. The recipe now prints that census as a SCOPE block before its verdict
# rather than leaving it to a reader to discover, because a note goes stale and a
# count taken on the run does not. Closing the gap needs the exporter built and
# run on both sides, which roughly doubles a recipe that is already two release
# builds; it is an open operator question rather than a silent omission.
#
# It never contacts a chain. Both producers read committed captures off disk; the
# live follower is neither built nor run, and running it would write into
# `client/fixtures/chain/` — which is the thing being compared.
#
# Heavy: two full release builds of both producers plus twelve publishes. The
# work directory defaults to `/build/byte-identity`; override with
# `BYTE_IDENTITY_WORK` or `--work`.
byte-identity REF:
    tools/chain/byte-identity.sh --ref {{REF}}

byte-identity-mutant REF:
    tools/chain/byte-identity.sh --ref {{REF}} --mutant

# CPC-7's verification, RE-BASED across the `@2` -> `@3` snapshot-token bump: the BEFORE
# build reads each capture as REF committed it (the pre-bump build refuses `@3` and writes
# nothing), after proving the two inputs differ in `format` alone, and the mutant control
# runs. REF must be a PRE-bump commit (it writes `@2`); the script refuses otherwise, and
# refuses by name on any missing tool or generated container. Heavy, like the two above:
# run it on a capable host, at the next full re-run of the producers.
byte-identity-cpc7 REF:
    tools/chain/byte-identity-cpc7.sh --ref {{REF}}

# ── Flow mainnet (Chain-Delivery DEL-6) ─────────────────────────────────────────
#
# The committed block's transcripts -> a §5 tree, with the recorder, the replay
# helper and `ct-print` the flake builds (tools/chain/nix/flow.nix), and no
# network: the helper re-executes each transaction with the network's FVM against
# the registers its transcript recorded. The commit published into every row is
# read from flake.lock, which is what pinned the recorder these builds came from.
# The same capture runs inside the build as `.#flow-capture-tree`, and
# `nix build --rebuild .#flow-capture-tree` checks that it is byte-reproducible.
flow-capture BLOCK="168391034" OUT=".flow-capture/tree":
    #!/usr/bin/env bash
    set -euo pipefail
    recorder=$({{rq}} nix build .#flow-recorder --no-link --print-out-paths)
    helper=$({{rq}} nix build .#cadence-replay-helper --no-link --print-out-paths)
    ct_print=$({{rq}} nix build .#flow-ct-print --no-link --print-out-paths)
    commit=$(jq -r '.nodes["codetracer-flow-recorder"].locked.rev' flake.lock)
    CT_PRINT="$ct_print/bin/ct-print" bash tools/chain/flow-capture.sh \
      --recorder "$recorder/bin/codetracer-flow-recorder" \
      --helper "$helper/bin/cadence-replay-helper" \
      --recorder-commit "$commit" \
      --inputs fixtures/chain-inputs/flow-mainnet/{{BLOCK}} \
      --out {{OUT}} --work .flow-capture/work

# Recorder-Flow CXP-FLOW-4's conformance fixture: the blocks
# fixtures/chain-inputs/flow-mainnet/awkward-cases.json names, each captured from its
# committed transcripts for only the case and control transactions, and
# tools/chain/flow-awkward-cases-check.mjs over the trees — in the build, with no
# network. The trees land in OUT, one directory per block, for
# `just conformance OUT/<height>`.
flow-awkward-cases OUT=".flow-awkward-cases":
    {{rq}} nix build .#flow-awkward-cases --out-link {{OUT}} -L

# ── the RESIDENT follower: ING-1's deployed daemon, runnable locally over a range ──
#
# `just eth-range` captures a range somebody asked for. This is the loop that asks:
# it observes the chain, derives what it still owes from the PUBLISHED output, captures
# up to its tick capacity, files and publishes each span through `eth-ingest-range`, and
# writes an observation — including a measured zero — on every tick.
#
# RUNNABLE LOCALLY TODAY AND RESIDENT UNCHANGED. The same binary and the same flags; a
# deployment differs only in `--backend s3 --bucket`, `--ticks 0` (the default) and a
# supervisor. During development, bound it: `--floor/--ceiling` name the window,
# `--ticks` the budget, `--heads` replays a recorded head transcript instead of the node.
#
# IT HOLDS NO CREDENTIAL. Every store read and the SLI write go through
# `blocktracer-follower-state`, and the publish through `blocktracer-publish` — both take
# `--backend`, so the follower never speaks S3 itself.
#
# NOT in any gate, for `eth-range`'s reason: it needs the network and the recorder binary,
# so a gate over it would report SKIP forever. The gated, offline half is
# `just eth-follower-proof`'s transcript-driven arms.
#
#     just eth-follow <recorder> <commit> --dest .eth-store --ticks 5 --tick-capacity 2
eth-follow RECORDER COMMIT *ARGS:
    nim c --hints:off -d:release --path:src -o:.eth-follower/bin/blocktracer-follower-state \
      src/blocktracer_follower_state.nim
    nim c --hints:off -d:release --path:src -o:.eth-follower/bin/blocktracer-chain-ingest \
      src/blocktracer_chain_ingest.nim
    nim c --hints:off -d:release --path:src -o:.eth-follower/bin/blocktracer-publish \
      src/blocktracer_publish.nim
    node tools/chain/follow-eth-chain.mjs \
      --recorder {{RECORDER}} --recorder-commit {{COMMIT}} \
      --state-bin .eth-follower/bin/blocktracer-follower-state \
      --ingest-bin .eth-follower/bin/blocktracer-chain-ingest \
      --publish-bin .eth-follower/bin/blocktracer-publish {{ARGS}}

# ── does the resident follower do the six things ING-1 asks of it? ──
#
# `eth-publish-proof` proves ONE publish cycle; `eth-coverage-proof` proves range after
# range into one store. Both describe a run somebody started. A DAEMON has properties a run
# does not: it must survive a kill, it must not drop a burst, it must say something during
# a drought, and its lag must be readable by somebody who is not watching its terminal.
#
# THE BURST IS THE CHAIN'S, NOT THE HARNESS'S, and that is the finding that sizes the
# design. Recorded on 2026-10-14 against `https://eth.drpc.org` by the follower's own
# `--record-heads`, 44 ticks at 30 seconds, committed as
# `tools/chain/measurements/eth-head-transcript-2026-10-14.json`: ETHEREUM'S FINALIZED HEAD
# ADVANCES ONE EPOCH AT A TIME. It stood still for twelve ticks and then moved +32 in one,
# then +32 again at tick 25 and +32 again at tick 38, while the tip crept 26,189,168 ->
# 26,189,276. So a follower whose tick capacity is under thirty-two meets an undrainable
# burst every six and a half minutes on the ordinary chain, and 40 of the 44 ticks observed
# a window and found NOTHING. Average-rate reasoning predicts neither.
#
# Only the burst arm's CONTROL is constructed — "the same total spread evenly across ticks",
# which a chain does not offer on request — and it carries `synthetic: true`, which the
# follower prints on every run so a measurement cannot quietly be over a made-up chain.
#
# Arms 2, 6 and the roster arms need only the transcript. Arms 1, 3, 4, 5, 7, 8, 9 and 11
# capture REAL blocks and need the network and the recorder; an ABSENT subject is exit 2,
# never exit 0.
#
# 83 checks, 0 failures, measured 2026-10-14 over the window 26,189,100-26,189,105 and
# 11,446 published objects. The default endpoint is free and rate-limits: a 429 leaves the
# span OWED and a later tick retries it, which is the designed behaviour and is REPORTED in
# the result block whether or not any arm went red. Pass --url <paid endpoint> to take the
# endpoint out as a variable.
#
#     just eth-follower-proof
#     just eth-follower-proof --span 4 --capacity 2 --keep
eth-follower-proof *ARGS:
    bash tools/chain/eth-follower-proof.sh {{ARGS}}

# Prepare the complete historical fixture population with pinned real producers.
# The index check catches old recordings an additions-only hook cannot see.
# The canary needs the same pinned NARGO and CT_COMPACT_CONTAINER as preparation;
# `packages.fixture-recordings` already runs it before recording.
prepare-recordings:
    node tools/fixtures/check-recordings-policy.mjs
    node tools/fixtures/recorder-env-canary-selftest.mjs
    node tools/fixtures/prepare-recordings.mjs

recordings-test:
    node tools/fixtures/check-recordings-policy-selftest.mjs
    node tools/fixtures/prepare-recordings-selftest.mjs
    node tools/fixtures/check-recordings-wiring.mjs --selftest
    node tools/fixtures/check-recordings-wiring.mjs

# The stored-encoding answer comes from the manifest beside a container.
# Offline and node only.
stored-encoding-selftest:
    node tools/lib/stored-encoding-selftest.mjs

prepare-template:
    node tools/fixtures/template-placeholders.mjs

prepare-noir-recordings:
    node tools/fixtures/prepare-recordings.mjs --producer noir
