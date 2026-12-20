# blocktracer — AGENTS.md

[blocktracer.org](https://blocktracer.org) — a block/transaction explorer. The
browsable web front-end is an **isonim** static site living in **`client/`**;
the repo root holds the Nim CLI tools that generate, validate, and publish the
trace/chain data the site renders.

**Two Justfiles — mind which one:**
- **Repo root `Justfile`** — data-pipeline tasks (`just test`, `demo-gen`,
  `validate`, `demo`, `publish`, `build`) over root `src/` (`blocktracer_*.nim`).
- **`client/Justfile`** — the isonim site. Run its targets as
  **`cd client && just …`**. Everything in §3–§5 below refers to this one.

## 1. Purpose & how it ships

**To change site content and ship it, follow
[`metacraft-dev-guidelines/policies/managing-web-site-content.md`](../metacraft-dev-guidelines/policies/managing-web-site-content.md).**
Edit `client/src/`, test locally (§4), open a PR to the target branch, and merge.
**Merging auto-deploys — there is no manual deploy step.**

Branch → Cloudflare Pages project (one project per env; see
`.github/workflows/deploy.yml`). This publishes the **demo / static explorer**;
CI builds hermetically via `nix build .#default` and deploys with
flake-pinned `wrangler pages deploy`:

| Branch | Pages project | Preview alias |
|--------|---------------|---------------|
| `live` | `blocktracer` | — (production) |
| `staging` | — (served from R2 at `staging.blocktracer.org` by `r2-staging.yml`; the `blocktracer-staging` Pages deploy was retired 2026-10-25) | — |
| `dev` | — (served from R2 at `dev.blocktracer.org`, bucket `blocktracer-dev`, by `deploy.yml` → `publish-r2-site.yml`; the `blocktracer-dev` Pages deploy was retired 2026-12-03, when the site passed Pages' 20,000-file cap) | — |
| same-repo PR | — (R2 at `preview.blocktracer.org`, bucket `blocktracer-preview`: ONE slot every PR shares; `/build-id.txt` names the PR and commit it shows. Fork PRs do not publish) | — |

**blocktracer.org is the `blocktracer` Pages project in the table above** — the
apex is a custom domain on it, added out-of-band, and the `live` branch is its
production branch. To promote production, fast-forward `live`; there is no other
lever and no credential to obtain.

> **SUPERSEDED IN PART — MEASURED 2026-10-14.** The paragraph above is this
> file's own answer to "what serves blocktracer.org", and the byte check it
> prescribes two paragraphs down now answers DIVERGENT:
>
> ```
> blocktracer.org        110d053644f26ec6f0da5c11a08cc519e2b87c54cd19bfdc6da142835f8354cd
> blocktracer.pages.dev  13703f6e1ae21e439825bb831d2251303de25a6ac8227dcc86fe401791ac4392
> ```
>
> Divergent means two producers — so the apex is **no longer** the `blocktracer`
> Pages project. The paragraph below, which says the R2 path "was never built",
> is stale in every one of its four clauses: `publish-r2.yml` exists on `agents`
> and has published end to end (run 38504065692), and the repository holds
> `R2_ACCESS_KEY_ID`, `R2_BUCKET`, `R2_ENDPOINT` and `R2_SECRET_ACCESS_KEY`, all
> set 2026-10-12.
>
> **WHAT SERVES IT IS NOW WRITTEN DOWN** — `docs/PRODUCTION-DATA-PLANE.md`,
> measured against the apex on 2026-10-27: the `blocktracer` R2 bucket, written
> only by `publish-r2.yml`. That file also records which generation each chain
> serves and what the bucket still holds beside it.
>
> What has NOT changed is `live`'s staleness and the fact that nothing here
> records the binding. `origin/live` is **251 commits behind `agents`** and
> carries none of `client/src/assets/ct-icons/` (0 of 9 paths), which is why
> `blocktracer.pages.dev` 404s those icons — while `blocktracer-dev.pages.dev`,
> built from a current branch, serves them 200. The Pages table above is still
> right about the projects; it is wrong about the apex.
>
> **AND THE APEX STILL 404s THE ICONS, WHICH IS NOT EXPLAINED BY EITHER.**
> Measured against the bucket the publisher writes to, with exact-key
> `head-object` rather than a parsed listing: all sixteen `assets/` keys present,
> every tree byte count equal to the bucket's, each icon `image/svg+xml`, all
> nine written `2026-10-13T10:19:10+00:00` — the same second as
> `assets/settings.js` and `_a/0c49ff0f45fccc3a.css`, both of which the apex
> serves 200. The apex's 404 body is Cloudflare R2's own Not Found page,
> byte-identical to a fabricated path's. Its ETags for `/assets/search.js`,
> `/assets/fonts/SpaceGrotesk-Bold.woff2` and `/_a/0c49ff0f45fccc3a.css` each
> match that bucket's exactly, with a deliberately wrong expectation reporting
> DIFFER as the control — so the apex IS serving that bucket.
>
> Eliminated by measurement: the publisher (the objects are there), a second
> bucket (target and live bucket names compared equal in-workflow, printing
> neither), key truncation (`head-object` takes the key as an argument), object
> size and type, and path depth (`/<chain>/tx/<hash>/debug` is four segments and
> serves 200). What is left is the binding between the hostname and the bucket,
> which `infra`'s `terraform/cloudflare/metacraft-prod/` declares it does NOT
> manage — `r2_custom_domains = {}` and `r2_managed_domains = {}`, with the
> recorded reason that provider v5 has no import support for either.
>
> **CORRECTION — the sentence that stood here was read off a stale tree.** It
> said infra's "six adopted `r2_buckets` do not include `blocktracer`". On
> `origin/live` they are seven and `blocktracer` is among them; the six came
> from a local checkout 33 commits behind, and `live`'s own tip at the time was
> *"Merge pull request #1849 from metacraft-labs/feat/blocktracer-r2-publisher-secrets"*.
> So the BUCKET is adopted and only the DOMAIN is unmanaged. Quoting a tree
> without fetching it first is the mistake, and it is the second time in this
> campaign.
>
> **AND HERE IS THE TEST THAT SETTLES WHICH ORIGIN SERVES THE APEX**, because
> three measurements above only establish that it serves that bucket's bytes —
> and identical bytes give identical content-derived ETags from ANY origin, so
> the ETag match was weaker evidence than it read as. `infra`'s own cache
> ruleset records that Cloudflare Pages "answers EVERY 200 with `cache-control:
> public, max-age=0, must-revalidate`". Measured 2026-10-14:
>
> | origin | `cache-control` | `accept-ranges` |
> |---|---|---|
> | `blocktracer.org` | **absent** | **bytes** |
> | `blocktracer.pages.dev` | `public, max-age=0, must-revalidate` | — |
> | `blocktracer-dev.pages.dev` | `public, max-age=0, must-revalidate` | — |
>
> Both Pages origins still answer as infra recorded, so the instrument is
> unchanged; the apex answers neither way and carries the range support an R2
> object has. That is the discriminator to use — not an ETag, and not a body
> hash alone.
>
> So: an agent cannot settle the 404 from the repository, and should not try for
> a fourth time. It needs someone with the Cloudflare account open;
> `metacraft-labs/infra#1883` carries the measurement to that root. Until then
> `tools/deploy/check-design-parity.mjs --origin https://blocktracer.org` reports
> FAIL on the `url()` arm for a reason that is NOT a publishing defect, and that
> sentence is the one to read before chasing it.

[`DEPLOY.md`](./DEPLOY.md) describes an **R2 delta-publisher path that was never
built.** None of its four steps were carried out: `data.json` declares no
`blocktracer` R2 bucket, `r2_custom_domains` is empty, the repository holds no
`R2_*` secret, and no publishing workflow has existed on any branch. Read it as a
plan, never as a description of production. The claim that it *is* production
stood in this file, in both deploy workflows and in DEPLOY.md's own opening for
long enough to make "what serves blocktracer.org" unanswerable to several
readers; the byte check that settles it is one command:

```sh
# identical => one store, i.e. Pages; divergent => two producers
curl -s https://blocktracer.org/ | shasum -a 256
curl -s https://blocktracer.pages.dev/ | shasum -a 256
```

**If a deploy is starved by the runner pool, it re-enqueues itself.**
`eph-linux-x64` is shared across the org and deploys routinely queue behind it,
which is silent: production keeps serving the previous commit and nothing goes
red. `.github/workflows/deploy-requeue.yml` watches every finished `Deploy` run
and re-runs the ones the *infrastructure* killed. It will **not** retry a
`failure` (that is this repository's own content, and a retry would hide it),
and it will **not** retry a `cancelled` run whose commit is no longer its
branch's tip (that cancel was a `cancel-in-progress` supersede, and re-running
it would publish the older commit over the newer one). The bound is GitHub's
`run_attempt`; at 5 it opens an issue and goes red instead of retrying again.
The policy is a pure function in `tools/ci/requeue-decide.mjs` with a 14-arm
selftest in the `deploy-gates` CI job. Kill switch: set the
`DEPLOY_REQUEUE_DISABLED` repository variable.

## 1a. `@blocktracer/client` — the Client SDK (M12a)

The chain-aware read layer lives in **`src/blocktracer_client.nim`** (the
facade) plus `src/blocktracer_client/**` (private). It reads the published
`/d/**` tree, pins a generation, resolves a transaction to a trace, parses and
emits debug deep links, and resolves source bundles per code hash. Spec:
`Client-SDK.md`, in the private spec checkout configured for your workspace.

**Two layers, one direction.** The Client SDK depends on the CodeTracer **Embed
SDK** (`codetracer_embed`, in the `codetracer` repo) and never the reverse. The
dependency lives in exactly one module, `src/blocktracer_client_embed.nim`,
which converts a `ResolvedTrace` into the Embed SDK's `TraceSource`. Everything
else compiles with no debugger on the Nim path at all — that is the layering,
not a comment about it.

| Rule | Enforced by |
|------|-------------|
| A consumer imports only `blocktracer_client` (or `blocktracer_client_embed`) | `ci/test/client-sdk-boundary.sh` |
| The SDK reaches no renderer, no producer, no socket, no identity | same |
| The Embed SDK contains no chain concept and never imports this package | same, `--embed-root` / `$CODETRACER_SRC` |
| Every rule above actually bites | `ci/test/client-sdk-boundary-test.sh` (synthetic trees with deliberate violations) |

`client/` is a **declared consumer** (`client/.sdk-consumer`): `client/src/reader.nim`
is now a presentation projection over the SDK, not a second reader.

| Command | What it does |
|---------|--------------|
| `just sdk-test` | `tests/tclientsdk.nim` — the consumer-side conformance suite (no Embed SDK needed) |
| `just sdk-boundary` | the bidirectional import lint plus its own self-test |
| `just sdk-test-embed` | `tests/tembedhandoff.nim` against the real Embed SDK; needs `$CODETRACER_SRC` or a `../codetracer` checkout — pinned commit is the organisation's CodeTracer pin, printed by `ci/codetracer-ref.sh` |
| `just debug-panes` | `tests/tdebugpanes.nim` — the debug route's five pane renderers over the Embed SDK's OWN `EditorVM`/`CalltraceVM`/`StateVM`/`EventLogVM`/`DebugControlsVM`, driven through `MockBackendService`. Needs the Embed SDK |
| `just noir-engine-dap` | **The engine seam.** CodeTracer's Noir DAP tests — `noir_flow_dap_test.rs`, `origin_noir_dap_test.rs` and the `noir-space-ship` GUI journey — ported to `tests/e2e/noir_engine_dap.nim` and run against the PUBLISHED wasm32 replay engine in a Node worker, over `fixtures/trace/noir_space_ship/zk_shields.ct`, through the same `WorkerBackendService` `client/hydrate/` drives. The only lane here that opens a real replay session. Every check names an artefact (a position, a frame count, a value, a loop iteration) and never a `success: true` — Verification-Harness-Traps §2's worked example is this exact protocol. Positions are cross-checked against `client/fixtures/demo-session/flow.json`, which `ct-print` derived from the same container bytes, so the engine is measured against the container's own reading of itself. **rc 124 = a request the engine never answered**, which is not a slow test but a dropped one |
| `just noir-engine-dap-test` | its self-test: each mutation arm verified to redden the check written for it (a kill by a different check is a MISS), plus `expect-observed` — the control a suite whose deliverable is failures needs, proving every red check goes green on the engine's own values and is not stuck red |
| `just layout-vendor` | BOTH vendored copies of CodeTracer modules — `headless_app/layout_model.nim` + `common/contributed_pane_id.nim` (the pane arrangement and its id grammar) and `viewmodel/viewmodels/flow_layout.nim` + `ui/flow_loop_math.nim` (the Omniscience layout arithmetic) — still hash to their manifests and still agree with upstream on every observable, plus the self-tests that drive every failure path. **BOTH manifests' commits must EQUAL the CodeTracer pin** (the organisation's `pins/codetracer.json`, read through flake.nix's `metacraft-github-actions` input and printed by `ci/codetracer-ref.sh`), and both checks assert it, because part B of each compares the copy against `$CODETRACER_SRC` — which IS that pin. A manifest pinned anywhere else makes part B unanswerable: it reddens on every SDK bump whether or not the module moved. That was the live state of the layout-model gate until 2026-09-17, when it was pinned to the module's own mainline (`eb1776ea`) and was a blocking step of the `viewmodels` job, i.e. red by construction |

**`just noir-engine-dap` and `just noir-engine-dap-test` RUN NOWHERE IN CI, on
purpose, and that is written down.** They are recorded in
`ci/test/ci-coverage.known-dark.txt` with what wiring them would cost. The
reason is in the lane's own commit — *"Ten checks are red and one request is
never answered, so the lane exits 124. Nothing is fixed here. Every finding is
in the engine, which is a published artifact from another repository."* A gate
that is red by design against today's engine, wired as an ordinary step, turns a
truthful diagnostic into a permanently-failing job, and a job that is always red
is one everybody learns to ignore.

That register is **not an exemption list** — it says these gates SHOULD run and
nothing runs them — and `ci/test/ci-coverage.sh` fails on it in both directions:
an entry whose gate becomes reachable, or stops existing, fails by name and
demands the line be deleted. So when the engine findings are fixed upstream, the
entry cannot quietly outlive them.

**Only one kind of darkness may be recorded there**, and the guard enforces it:
a capability the gate needs must genuinely not exist yet, and the entry must
NAME it in a `MISSING CAPABILITY:` line. A gate that could run and that nobody
wired is not a dark gate — it is an unwired one, and it does not land. Write the
job. An entry without that line fails `ci-coverage.sh` by name.

**The register's third entry is `fixtures/trace/tour/check-corpus.sh`, and the
way it was found is the point.** Until 2026-09-04 the guard enumerated
`ci/test/*.sh` and nothing else, so a gate anywhere else was not uncovered — it
was **not a subject**, and no amount of darkness could produce a finding. The
scan now covers `ci/test/` plus every **test-shaped** file in the tree
(`*-test.sh`, `*-selftest.sh`, `check-*.sh`), and asserts it still reaches
outside that one directory, so the universe cannot be quietly narrowed back.
The corpus checker is a both-directions known-failure register over the Noir
tour that **fails when a pinned defect starts passing**; it passes today where
`nargo` and `ct-print` exist, and it is dark because neither is on a runner.
**If you write a gate, name it test-shaped** — that is what makes it visible to
the guard rather than invisible to it.

**`ci-coverage.sh` step 5 reads `ci-coverage-clock.yml`'s ref list against
`deploy.yml`'s branches.** Steps 3 and 4 only ask whether `ci.yml` *fires* on a
branch, which on a saturated pool is not the same as the branch getting an
answer — a push run is routinely evicted before it places a job. The clock is
what makes a mainline verdict exist, so a branch this repository publishes and
the clock does not name has no lane to a verdict at all. That is not
hypothetical: it was the live state for `staging` and `live`, and nothing
reported it.

## 1b. `client/hydrate/` — the debug route's live session

The debug route ships a **second compilation**: `nim js` over
`client/hydrate/hydrate.nim`, with the Embed SDK on the Nim path, producing the
bundle `pages/debug.nim` defers. It is the only build in this repository that
links a debugger — **everything under `client/src` still compiles with none**,
which is the §1a layering and is what keeps `static_export.nim` hermetic.

| Path | Role |
|------|------|
| `client/hydrate/hydrate.nim` | the entry point: reads the served DOM, runs §14.2's capability ladder, drives the worker, re-renders panes on every stop |
| `client/hydrate/session_project.nim` | the ONE projection from CodeTracer's five ViewModels onto the pane types. `tests/tdebugpanes.nim` imports it, so `just debug-panes` drives the shipping code rather than a lookalike |
| `client/hydrate/engine_transport.nim` | the browser half of the transport — `new Worker`, `load-trace`, clipboard, `history.replaceState`. `WorkerBackendService` deliberately owns none of this |
| `client/hydrate/build.sh` | the build. Exit 3 = no Embed SDK found, which is a **valid** outcome: no bundle, no `<script>`, and the page this route has always served |

| Command | What it does |
|---------|--------------|
| `cd client && just hydrate` | build the bundle → `client/hydrate/hydrate.js` |
| `cd client && just export-hydrated` | build the bundle, then export with `-d:hydrationBundle=/assets/hydrate.js` |
| `cd client && just replay-engine` | copy the published `worker.js` + `pkg/` into `dist/replay-engine/` (§5.1's "copy to own origin"; `new Worker` requires same-origin) |
| `cd client && just preview-live` | all three, then serve — a genuinely live session on :8080 |

**`replay_engine.HydrationBundle` is empty by default**, and that default is
Page-Descriptions §7.0's guarantee made structural: a build that cannot produce
the bundle emits no `<script>` and serves exactly today's page. Never make the
page carry a script tag for a file the build might not have written —
`installHydrationBundle` fails the build rather than shipping one.

**The two engine assets are not vendored and not in `dist` by default.** A
deploy either copies them to its own origin (`just replay-engine`) or points
`-d:replayEngineBase` at an origin that already serves them. With neither,
hydration reports that it could not start and the served page stands.

**Not vendored is not unpinned.** The copy is made by
`client/hydrate/fetch-engine.sh` against `client/hydrate/engine-pin.txt`, which
names each file's sha256 and byte count and — for the two that the publisher
serves under content-addressed names — the exact immutable URL. The fetch
ASSERTS those, file by file, and refuses rather than writing anything else. It
did not until 2026-09-05, and the cost of that was measured: two agents an hour
apart received `e63dd40a…`/18,117,700 and `22acb8e1…`/18,117,658 bytes, both
correctly, and a like-for-like comparison was lost. `ReplayEngineWasmBytes` in
`client/src/debugger/replay_engine.nim` is the pinned wasm's byte count and
nothing else; `tools/deploy/engine-pin-selftest.mjs` asserts they agree.

Moving to a new engine is `just engine-pin-update`, a diff, and a commit — not
a re-run.

### The artefact you photograph is not the artefact the visitor loads

`cd client && just export` writes `client/dist` and it contains **zero
JavaScript**. `flake.nix`'s `packages.default` — which is what
`.github/workflows/deploy-cloudflare-pages.yml` builds and uploads — runs the
same exporter with `-d:hydrationBundle=/assets/hydrate.js`. `debugLayout` emits
that `<script>`; `pageLayout` does not. So **every `debugger*` route and every
transaction serving a session diverge between the two builds**, and the
explorer's other routes do not.

This has already produced two defects in the review record, and neither was
carelessness. A `Supply sources` reason string shipped saying "this route ships
no client script" — true of `client/dist`, false of the deployed site. A
reviewer nearly filed a P1 on an engine-loading state that only the capture
build shows. Both authors were reasoning correctly about the artefact in front
of them, and it was the wrong artefact.

    just capture-hydration-divergence        # which views diverge, and what the
                                             # bundle adds that nothing draws

H1 decides the per-view answer from the two built trees and writes
`tools/capture/hydration-divergence.json`; `render-brief.mjs` and
`review-prompt.mjs` render it into every view's block through
`tools/capture/lib/provenance.mjs`, so a reviewer is told which build is in
front of them. H2 asserts that every class the shipped bundle adds has a rule in
the stylesheet those pages load, resolved the way a browser does: the page's
inline `<style>`, and the targets of its `<link rel="stylesheet">` read from the
same built tree (a whole-site export links `/_a/<hash>.css`). It is NOT RUN only
when no built page carries either, and a linked target the tree does not hold
FAILS. `tools/capture/check-hydration-divergence-selftest.mjs` drives each of
those arms. (Until 2026-12-07 it read only an inline `<style>`, so it reported
NOT RUN on every linked-stylesheet tree.) `.copybtn`, `.copied` and
`.copyfailed`, which it first found undrawn (`reviews/QUEUED-DECISIONS.md` Q23),
are drawn by `styles.nim`. The one class it excuses, `.lm_tab_busy`, is listed
in `UNSTYLED_BY_DESIGN` with the attribute the bundle would put it on
(`data-ct-panel-content="Calltrace"`), and H2 FAILS if any page in either built
tree carries that attribute, so the excuse cannot outlive its reason.

**Before writing a sentence, a comment or a finding that names a build-dependent
mechanism, check which build you mean.** An explanation naming a mechanism is a
claim about an artefact.

## 1b-i. The instruction listing — the Code pane's floor

A chain recording is **rung 3**: no step resolves to a source line, because
nothing resolved the contract's compiled artifact. That does not mean a step has
no coordinate. Every step in these containers carries a **program counter**, an
**opcode number** and a **gas reading**, and until `instruction_listing.nim` none
of it reached a page — the pane described an instruction-level recording in prose
and then rendered no instructions.

| Path | Role |
|------|------|
| `tools/chain/derive-instructions.mjs` | lifts the per-step stream out of a `.ct` into `<snapshot>/instructions/<tx>.json`. Needs `ct-print` and is **run by hand**, exactly like `client/fixtures/demo-session/extract-flow.mjs` — the BUILD does not open a container, because this read happens ahead of it and the output is committed. (This row used to say the build "is hermetic and cannot open a container". The build indeed does not; "cannot" was an overstatement that got cited as a reason a pane had to stay empty — see CHAIN-CAPTURE.md §6.6.) `just chain-instructions` |
| `tools/chain/derive-calltrace.mjs` | lifts the recording's CALL FRAMES out of a `.ct` into `<snapshot>/calltrace/<tx>.json` — names, nesting, the step each opened at, the arguments the recorder wrote. Same standing as the row above: needs `ct-print`, **run by hand**, output committed, absent is a valid tree. Refuses a stream whose frame count is not the capture's `recording.callsOpened` + 1. `just chain-calltrace` |
| `src/blocktracer/chain/ingest.nim` | publishes whatever it finds as `instructions.json`, `positions.json` and `calltrace.json` beside `trace.ct`, refusing a listing whose step count — or a call trace whose frame count — disagrees with the manifest's |
| `client/src/debugger/avm_opcodes.nim` | the opcode table, with each instruction's encoded LENGTH — and `explainsProgramCounters`, which is why a mnemonic may be shown at all |
| `client/src/debugger/instruction_listing.nim` | the stream → `SourceLine` rows, so `renderSource` draws them and every mark it already knows how to draw composes by construction |

**The names are earned per recording, never asserted.** A mnemonic is an
interpretation of a number against a version of the instruction set. The table
predicts something falsifiable instead: for two consecutive steps that did not
branch, `pc[i+1] - pc[i]` must equal the first instruction's encoded length. All
2026 non-branching transitions across the eight chain containers published when
this was measured match, with zero mismatches — re-run it rather than reading the
figure as current — and a recording the table cannot explain renders `opcode 39`
rather than a guess, and says why.

**A snapshot with no `instructions/` is a valid tree.** The pane falls back to
the stated reason it has always shown. Same shape as `client/hydrate/build.sh`
exit 3.

**A recording can be at TWO fidelities at once, and then the pane holds both.**
`aztec-testnet-frames/0x0a807e4e…` runs 459 steps across two contracts: one
positions 86 of its 108 steps, the other positions none of its 351. The ladder in
`ssr.debugSessionFor` used to be a *contest* — a bundle beat positions beat a
listing, winner took the pane — so that page was 32 Noir documents and no
listing, and **at 373 of 459 ticks there was no row of any kind to be stopped
at.** `Source-Resolution.md` §7 asks for the opposite: "Source-level stepping
where sources exist, instruction-level elsewhere, with the boundary visible in
the source pane rather than silent."

Four things make it a union, and they have to move together:

* `derive-instructions.mjs` publishes a listing for such a container — a real
  counter at `path_id == 0`, `NoProgramCounter` (`-1`) at the rest, schema
  **`avm-instructions/2`**. It still refuses a container that positions *every*
  step: that one has no counters at all. Everything that does arithmetic on a
  counter skips the sentinel, `explainsProgramCounters` above all — one sentinel
  differenced against a real counter is one mismatch, and one mismatch withdraws
  the mnemonics from the whole recording.
* `demo_session.withListingBesideSource` appends the listing to a pane already
  showing source, and refuses any listing that does not *partition* the steps
  with the positions sidecar.
* `renderSource` decides what a document IS from `path == ListingPath`, per
  panel, not from the pane's availability — and draws `.srcrung`, the header that
  says which rung the position is on and rewrites itself when a step crosses the
  boundary (`Debugger-Integration.md` §5's visible transition).
* `session_project.projectEditor` re-decodes the island at the listing and
  `rrTicks` when the engine's position resolves to no published document. Row *n*
  is tick *n*, so that join is the identity.

`tools/journeys/lib/corpus.mjs`'s `hasSource` reads the pane's own `data-path`
list for the same reason: a page holding both kinds of document is not "no
source", and the old `!class="src instr"` marker said it was. Journey 27 judges
the whole of it in a browser; `test_instruction_listing.nim` suite 7 grades the
two halves the browser cannot separate.

**Do not write that the chain publishes no source.** `ContractClassPublic`
carries `artifactHash` precisely so a client can verify an artifact fetched
**off-chain**, and verified artifacts resolve — fidelity is a per-transaction
answer, not a constant of the chain. The user-facing copy says what is true of
*this recording*, and `test_chain_provenance` asserts the retired clause is
absent from every transaction page.

## 1c. The demo chain's capability tour

`/demo` is not a ledger anyone can look anything up in — it is generated from a
fixed seed and badged **Synthetic demo data** on every page. What it is FOR is
answering "what can this debugger show me?", and until 2026-09-01 it answered
badly: one recording (`noir_space_ship` / `zk_shields`) stood behind all ten of
its transactions, so opening any of them opened the same program.

The corpus is **`fixtures/trace/tour/`** — one small Noir program per
capability, each with its own `.ct` container generated by the pinned `nargo trace`, and a
`manifest.json` saying what each demonstrates and what its recording must
contain. **`manifest.json`'s `programs[]` is the set** — read it there rather
than from a count in prose; it grew from eight to nine when `limits` landed. Read its
[README](./fixtures/trace/tour/README.md) before touching it.

| | |
|---|---|
| Publish | `generate` reads `DemoConfig.tourDir` and emits one transaction per program in **block 90**, each with its OWN container bytes and its OWN source bundle |
| Index | `d/{chain}/g/{gen}/tour.json`, read by `reader.tour` and rendered by `pages/chain.nim` above both tables. A chain with no `tour.json` renders no tour — real chains never have one |
| Prepare | `just prepare-recordings` records the original programs before tests and builds. The pinned fixture recorder takes explicit recording identities and logical working directories, so separate invocations produce identical bytes. Containers are ignored, not committed |
| Check | `cd client && just test-capability-tour` |

Three rules that are load-bearing rather than stylistic:

- **Block 90, below the M5c tree's 100–102.** `tools/capture/lib/entities.mjs`
  walks newest block first and pins every debugger view by what the trace IS.
  A `ready` transaction above 102 would take `readyTx` from the
  transaction the review corpus is recorded against. The tour ADDS subjects; it
  moves none. Same argument that put txF–txJ at the end of block 100.
- **The tour's fee payers and contracts are keyed `500 + i`**, disjoint from
  everything else, so no existing address history gains a segment and
  `pagedAddress` / `contractWithSource` keep their subjects.
- **`demo_session.nim`'s replay describes ONE program.** Its position, call
  frames, values and event stream are `zk_shields`, and `withPublishedSources`
  now checks whether the bundle that won is that program's — a tour page would
  otherwise render `triangular` in the Code pane and `iterate_asteroids` in the
  Call Trace beside it. Where it is not, the three replay panes say the detail
  needs the engine and the controls report no position. **This is the tour's
  known gap on the static route**: the source is the program's own, the replay
  is nobody's until hydration runs.

## 1d. Covering a real chain a range at a time

The published layout is content-addressed, so **any range of blocks can be
fetched, ingested and uploaded on its own and re-done later**. That is what makes
"eventually full coverage" a plan rather than a hope, and the command that does
one range is `tools/chain/ingest-range.mjs` (`just chain-range FROM TO`): fetch
the range from the archive into its own snapshot, ingest the union of every
covered range into the tree, publish the delta, and record the range in a
coverage ledger with the code version that produced it.

| | |
|---|---|
| Range operation | `just chain-range 74000 74099` — fetch, ingest, publish, ledger. Re-running a range uploads **zero** content objects |
| Producer CLI | `src/blocktracer_chain_ingest.nim` (`blocktracer-chain-ingest`) — the first CLI over `chain/ingest.nim`; `static_export.nim` runs the same code at `isCurated` inside a site build, this runs it at `isFull` over a named range and prints the counts as JSON |
| Ledger | `<state>/coverage.json` — per range: heights requested vs **served**, transactions by outcome, the snapshot's content digest, the code version, and which generation made it visible. Plus the merged spans, the gaps, and the total blocks covered |
| Refresh | re-run with `--refetch`; the publisher is given `--refresh` automatically when the producing code version has moved since the last publish |
| Local S3 | develop against `minio server` / `rclone serve s3` and check the endpoint with `just objectstore-probe BUCKET ENDPOINT`. **Never point `--backend s3` at production** — that is an operator action with an operator credential (DEPLOY.md §3) |

**Range keys are zero-padded to nine digits, and that is load-bearing.** Bucket
and directory listings are lexicographic, so `100000-…` sorts before `74000-…`
and an unpadded ledger would report its newest ranges as its oldest from the day
a chain crosses 99999. Measured on 2026-09-09: Aztec testnet was at block 75270
and produces one about every 69 seconds, which puts that crossing ~20 days out.

**Two things the incremental model needed that it did not have**, both found by
running it rather than by reading it:

- **A generation is sealed at its path, so a growing chain needs a new
  generation id.** `d/{chain}/g/{gen}/**` is `ocGenMap`/`ocGenRoot`, whose
  strategy is present ⇒ skip, while `current.json` is a pointer rewritten every
  cycle. Publish two ranges at generation `1` and the store ends holding every
  block object, a `current.json` naming the newer head, and a height map that
  still lists only the older range — the pointer advertises a head the
  generation it points at cannot resolve. `ingest-range.mjs` derives the
  generation from a digest of the covered set, so it changes exactly when the
  covered set changes and an unchanged re-run stays a no-op.
- **`--refresh`, or a corrected object never lands.**
  `d/{chain}/block/{hash}.json` is keyed by the BLOCK and filled with this
  producer's rendering of it. Fix a field and the key does not move, so
  key-existence skips it — not late, never. `--refresh` re-reads and supersedes
  changed bytes, and deliberately does **not** extend to `/t/**`, where differing
  bytes under a fixed input are a determinism incident and must stay refused.

### The bulk ranks are batched; the three primitives are not

The S3 backend spawned **one `aws` process per object**, and every object cost
either one invocation (present ⇒ skip) or two (a HEAD then a PUT). Measured
against a local MinIO on 2026-09-09, that price is a constant and it is the whole
of the wall clock: **0.313 s per `aws` invocation**, 0.312–0.314 across three
runs of very different sizes. There is no bandwidth in the number — the whole
1693-object tree is 831,705 bytes, an average of 491 bytes an object.

`listMeta` and `putMany` (`objectstore.nim`) are the two bulk answers, and
`publishChain` uses them for the content ranks only:

| | one `aws` process per… | |
|---|---|---|
| `listMeta` | prefix | one paginated `list-objects-v2` replaces one `head-object` per key. Also *more* consistent: N interleaved HEADs observe N moments of the store, one listing observes one — and it is taken under the lease |
| `putMany` | rank | hardlinks the tree's own files into a staging directory shaped like the key space and hands it to `aws s3 cp --recursive`. Hardlinks, so staging copies no bytes |

**`cp --recursive`, never `s3 sync`.** Sync brings its own size/mtime comparison,
which is *not* the input-addressed compare the publisher just made; layering the
two means neither is the one that decides. The staging directory holds exactly
what the publisher chose to write, and `cp` writes all of it unconditionally.

**Flushed at every rank boundary, so §2.2's ordering is untouched.** Batching
*within* a rank cannot reorder anything; batching *across* one would let a
manifest precede its container or a generation root seal maps that are not there
yet. There are ~11 ranks, so the bound is ~11 transfers per chain, not 11.

**What deliberately stayed one object at a time**, because these are the
properties the storage model rests on rather than the volume it carries:

- the `putIfAbsent` **lease** — the mutual-exclusion primitive between publishers;
- the **`stContentHash` compare** on `/t/**` — this is the determinism check, not
  a skip optimisation, and answering it from a listing's ETag would replace the
  byte comparison with a digest of it. (The historic ranges contain none of these
  at all: `ingest-range.mjs` never replays, so `tracesPublished` is 0.)
- **`current.json`**, last of all — the one write whose order is the visibility
  contract. The other pointers (rank 90) USED to be here too; since 2026-12-05
  they go up as one batch at their rank, which still lands them after every lower
  rank and before the flip — the only order §2.2 asks of them.

**`--refresh` compares ETags, and calibrates rather than assuming.** A listing
already carries an ETag which for a single-part PUT is the object's MD5, so the
"did these bytes move" question is usually free. Whether that holds is *measured*
per run against the one object whose exact bytes the process knows — the lease it
just wrote. The failure is one-sided: a store whose ETag is not an MD5 (SSE-KMS,
or a multipart `<hex>-<parts>`) only makes `--refresh` re-upload something that
did not need it, and can never report a changed object as unchanged.
`LocalObjectStore` reports no ETags at all, so `tests/tpublish.nim` exercises the
GET-per-object fallback on every run.

**The pointer flip is gated on the store confirming the batch.** A bulk transfer
moves many objects under one exit code, so before `current.json` moves, one
listing re-reads every key `putMany` was given and checks presence, size, and —
when ETags are MD5s — content digest. Without that the flip would be advertising
a generation on the strength of a process's exit status, which is the shape of
the defect that put a pointer at head 74399 over a height map stopping at 74099.

Measured, publishing the cumulative testnet tree into a fresh local MinIO
(`--backend s3`, no R2 bucket, no credential):

| cycle | tree objects | before | after | |
|---|---|---|---|---|
| 74000–74099 | 157 | 98.6 s | 4.3 s | 23× |
| 74000–74399 | 877 | 507.0 s | 5.5 s | 92× |
| 74000–74999 | 1693 | 833.8 s | 5.9 s | 141× |
| re-publish, unchanged | 1693 | 528.1 s | 3.2 s | 165× |
| `--refresh`, unchanged | 1693 | 1057.2 s | 3.1 s | 341× |

The `--refresh` row is where the ETag compare shows: the old path paid a HEAD
*and* a GET for all 1691 objects (3382 invocations × 0.313 s = 1058 s, which is
the measurement to a tenth of a second), and the new one pays one listing.

Both publishers were run over the same three trees into two buckets, and the
buckets came out **identical — same 1875 keys, same ETag, same size for every
one** — which is the check that batching did not change a single skip decision.
Uploaded/skipped/refreshed counts matched at every stage.

### …and a whole SITE is not a delta (Publishing-And-Caching §2.6)

The table above is a chain delta: ~1,700 objects in a few dozen directories. A
deploy publishes the whole site — 21,165 objects on 2026-12-04, nearly all of them
one `index.html` per directory — and `listingPrefixes`' rule ("a directory with
fewer than 8 keys is listed key by key") turned that into **28,553 single-key
listings, one `aws` process each, before the first upload**. Run 47370444679
(promotion #123, the first R2 dev/preview publish) sat in Publish for 3 h 49 min,
printing nothing, until a promotion cancelled it.

| | what changed |
|---|---|
| listing | at most 64 prefixes per chain: above that, coarsened to the deepest directory depth that fits, never past depth 1 and never `""`. 28,553 → 186 on that tree. A delta under the budget lists exactly what it did |
| concurrency | `listMetaMany` / `getMany` run up to `--parallelism` (16) `aws` processes at once, each writing to a FILE (a pipe nobody drains blocks its writer at 64 KiB); a listing that fails raises rather than reading as an empty store |
| site-level keys | settled once per run: the first chain's cycle uploads/compares `t/**`, `idx/**` and the site's pages, and the other ten don't ask again (they used to re-read all 384 `/t/**` objects each) |
| transfer | the bulk `cp` runs with `max_concurrent_requests = 64` and `multipart_threshold = 64MB`, through a temporary `AWS_CONFIG_FILE`; a profile that already has an `s3 =` block is left alone |
| visibility | each phase on stderr; the workflow's Publish step has its own 30-minute timeout |

Measured on arch against a local MinIO, the real 21,165-file tree, invoked as the
workflow invokes it (`--refresh`), counting every `aws` process through a wrapper:

| run | before | after |
|---|---|---|
| first publish, empty bucket | stopped at 15 min: 1,508 processes (1,425 single-key listings), 2,381 of 21,165 objects in the bucket, ~0.6 s a process | 184 s, 724 processes |
| re-publish, unchanged | — | 104 s, 829 processes (384 of them the `/t/**` byte compares) |

The bucket the new publisher wrote was compared with the tree: **all 21,165 keys,
every size, every ETag equal to the file's MD5**, nothing missing, nothing extra.

## 2. isonim architecture

**isonim** is a cross-platform reactive UI framework for Nim (signals / effects /
memos, no virtual DOM; SolidJS-inspired). This site uses only the **server-side
HTML string** path (`renderToString`) to statically export pages. Framework
overview: [`../isonim/README.md`](../isonim/README.md).

Layout under **`client/src/`**:

| Path | Role |
|------|------|
| `ssr.nim` | **Route table** (`staticRoutes`) + `renderRoute` dispatcher; `SiteDomain = "https://blocktracer.org"` for canonical URLs |
| `static_export.nim` | Export entry (`just export` compiles & runs it → `dist/`) |
| `reader.nim`, `viewutil.nim` | Chain-data loading + view helpers. `viewutil.txMetadataRows` is the ONE producer of the transaction's facts — the tx page's overview grid and the debugger's metadata pane both render it (§7.1: "from one source", and they "cannot be allowed to diverge") |
| `emailshield.nim` | Renderer-free post-processor over rendered HTML: `shieldEmailLike` writes the `@` of every address-shaped run as `&#64;` so an edge email obfuscator has nothing to rewrite. Not a view, so it sits outside `components/` |
| `pages/*.nim` | `home`, `chains`, `chain`, `blocklist`, `blockview`, `txs`, `tx`, `debug`, `address`, `code`, `search`, `settings`, `about`, `notfound` |
| `components/*.nim` | `layout` (both shells), `styles`, `debugger_css`, `nav`, `footer`, `tables` (the shared `<TransactionsTable>`), `pager` (the cursor pager — §2.2 rules out ordinal pages, so there are no page numbers anywhere), `degraded` (the ONE `case` over `ChainDegradation` in the explorer: §14's treatments, rendered from the enum `viewmodel/chain_degradation.nim` resolves), `debugger` (the pane renderers + the LayoutNode walk) |
| `debugger/*.nim` | The debug route's renderer-free layer: `session_layout.nim` (BlockTracer's OWN arrangement, `blockTracerReplayLayout()` — the debug route walks THIS, not CodeTracer's `defaultReplayLayout()`), `session_view.nim` (what a pane renders), `source_document.nim` (the static source renderer's input), `demo_session.nim` (the static tree's producer), `flow_view.nim` (**omniscience** — recorded values placed against the source), `demo_flow.nim` (the static tree's flow window, extracted from the REAL `zk_shields.ct` by `client/fixtures/demo-session/extract-flow.mjs`) |
| `debugger/vendor/**` | ONE vendor tree, shaped like CodeTracer's `src/`, holding four byte-verbatim copies under two manifests: `frontend/headless_app/layout_model.nim` + `common/contributed_pane_id.nim` (`layout_model.vendor.json`) and `frontend/viewmodel/viewmodels/flow_layout.nim` + `frontend/ui/flow_loop_math.nim` (`flow_layout.vendor.json`). The directory MIRRORS upstream's depth so every copy stays byte-identical — the alternative is editing one import path, and a copy with one edit in it is a copy whose hash can no longer be compared to anything. Guarded by `just layout-vendor`. **They are copies because `client/src` compiles with NO CodeTracer source on the Nim path at all** — measured 2026-09-17: with `CODETRACER_SRC` unset, `cd client && just export` renders all 348 pages and both `nim js` bundles. That is what makes `client/hydrate/build.sh` exit 3 a *valid* outcome rather than a broken build. Availability was never the constraint: `flake.nix` has carried a pinned CodeTracer source since hydration landed (since 2026-11-24 the organisation's CodeTracer pin, through the `metacraft-github-actions` input) |
| `design_system/tokens.nim` | Design-system tokens |

**Route table** (`client/src/ssr.nim`) — routes are **data-derived** (one per
chain / block / tx), not a fixed page list:

```
/                                   → home
/chains                             → the registry-generated capability inventory
/about, /settings, /search          → static content, preferences, resolution
/<chain>                            → chain overview      (e.g. /aztec)
/<chain>/blocks                     → block list          (page 1)
/<chain>/blocks/from/<height>       → block list          (cursor page)
/<chain>/block/<hash>               → block detail
/<chain>/txs                        → transactions list   (page 1)
/<chain>/txs/from/<height>          → transactions list   (cursor page)
/<chain>/tx/<hash>                  → transaction detail — the session where a trace is published (§7.0)
/<chain>/tx/<hash>/debug            → the full-viewport debugging session (M8a/M8b)
/<chain>/address/<addr>             → address history     (newest segment)
/<chain>/address/<addr>/seg/<a>-<b> → address history     (one block-range segment)
/<chain>/address/<addr>/code        → verified source browser
404.html                            → §14's "not on this chain", the same bytes `renderRoute` returns
```

**Pagination is by CURSOR, never by ordinal page.** Static-Site-Architecture.md
§2.2 rules out ordinal pages in BOTH directions, so a page's identity in the URL
is the same thing the object's identity is: a block number for the two lists, a
block RANGE for address history. There is no `?page=`, no `?offset=` and no page
number in any pager. `components/pager.nim` states why.

**Crawl class is a function of the route** (`ssr.routeClass`, SEO-And-Crawl-Budget
§5–§6), and `isSitemapRoute` reads the same answer — so a route cannot carry one
class in its `<meta robots>` and be treated as another by the sitemap. `/search`
and `/settings` are N2 and every cursor page is a pagination variant; neither is
submitted.

The debug route is the **product register**: `components/layout.debugLayout`
sets `<html data-register="debugger">` and drops the nav and the footer, and the
token layer keys density and default theme off that one attribute. Its pane
arrangement is **BlockTracer's own** — `renderLayout` walks
`session_layout.blockTracerReplayLayout()`, mapping `weight` to a flex-fraction
class and `stack` to `:target` tabs, so the whole session is navigable with
scripting off.

**It is NOT `defaultReplayLayout()`, and that sentence stood here long enough to
be believed.** CodeTracer's default is the desktop's: controls as a full-width
band above everything, Editor/State/Event Log, four panes plus a stack.
BlockTracer's is one row of four panes with the controls in the identity bar and
Call Trace / Event Log as one tabbed region — `session_layout.nim` writes down
each of the three decisions and why. `defaultReplayLayout()` is called in
exactly two places in this repository, both tests, and one of them
(`test_debug_route.nim`) asserts the two arrangements DIFFER. The distinction is
load-bearing whenever the vendored model moves: a change to upstream's default
is not a change to what this site arranges.

`staticRoutes` enumerates the concrete URLs to pre-render from the chain data;
`renderRoute` dispatches by pattern (unknown → 404). **To add a page kind, add a
pattern to both `staticRoutes` enumeration and `renderRoute`.**

Reference guides (the isonim-docs SSG is a sibling consumer of isonim; these
cover routing, live components, theming, and the API/library reference model):
[getting-started](../isonim-docs/site/content/getting-started.md),
[components](../isonim-docs/site/content/components.md),
[routing](../isonim-docs/site/content/routing.md),
[api-reference](../isonim-docs/site/content/api-reference.md),
[library-reference](../isonim-docs/site/content/library-reference.md),
[theming](../isonim-docs/site/content/theming.md).

## 3. Idiomatic DSL

Pages are `proc(data): string` whose body is a single `ui:` block. Because
routes are data-driven, pages take typed chain data as parameters and use plain
Nim `for`/`if` **inside** the `ui:` block. Reserved-word attributes are
backtick-escaped (`` `method` ``, `` `type` ``).

```nim
import isonim/dsl/ui, isonim/ssr/escape

proc homePage*(infos: seq[ChainInfo]): string =
  ui:
    section(class = "sec hero"):
      tdiv(class = "inner"):
        h1(class = "display"):
          text "Step "
          span(class = "accent"):
            text "backwards"
          text " through any transaction."
        form(class = "search", action = "/search", `method` = "get"):
          input(name = "q", placeholder = "Paste a block, tx hash, or address")
          button(class = "btn primary", `type` = "submit"):
            text "Search"
```

Do:
- Use `tdiv` for `<div>`; attributes as keyword args; backtick-escape Nim
  reserved words used as attribute names (`` `method` ``, `` `type` ``).
- Emit text with `text "..."` (auto-escaped); splice rendered children/CSS with
  `raw`. Drive lists/conditionals with ordinary Nim `for`/`if` in the block.
- Assemble the page shell CSS in `layout.nim` from
  `emitTokensCss() & fontFaceCss & globalCss`.

Don't:
- Don't hand-concatenate HTML or hardcode design values — use `tables.nim`
  helpers and `design_system/tokens.nim`.
- **Don't write a raw colour, a raw pixel value, a brand primitive, an inline
  `style=` attribute, or a hand-built HTML fragment in a page or component.**
  Layer 2 sees semantic `var(--bt-*)` tokens and utility classes and nothing
  else. This is checked: `node tools/design/check-tokens.mjs` (a step of the
  `visual-design` CI job) fails on any of them — A1 colours, A2 lengths, A3
  primitives, **A5 inline styles**, **A7 hand-built markup** — and
  `check-tokens-selftest.mjs` proves it by planting each violation in the real
  source and restoring it byte-identically.
- "Raw colour" includes the **CSS system colours** (`ButtonFace`, `Canvas`,
  `CanvasText`, `LinkText`, `Field`, `Highlight`, `GrayText`, `AccentColor`,
  and the rest of the CSS Color 4 set). `ButtonFace` is not a footnote: it is
  the value that made the primary action measure 1.04:1, because `.btn` set no
  `background` and the user agent supplied one.
- Every string literal in a Layer 2 file is scanned, not only the ones that
  look like CSS. A colour inside a `raw "<span style=…>"` fragment and a colour
  in a bare attribute value (`meta(name = "theme-color", content = "#4f46e5")`)
  both fail. So do the ways of writing the same value that a text search misses:
  a CSS identifier escape (`\42 uttonFace`), a Nim numeric escape
  (`"\x42uttonFace"`), a value split across a `&` concatenation, `@IMPORT` in
  another case, and the whole of CSS Color 4 and CSS Values 4 — `hwb()`,
  `color()`, `100dvh`, `20cqw`.
- **A Layer 2 view lives in `client/src/components/` or `client/src/pages/`.**
  A `.nim` anywhere else under `client/src` that imports the isonim DSL or
  carries a stylesheet fails A0, because the two-directory scan cannot see it
  and every other rule would then report a clean pass over a subset.
- Three things the checker knowingly does NOT catch, listed so nobody assumes
  otherwise: a value built at run time from non-literal parts; a value routed
  through a `const` in a module outside those two directories; and — in the
  other direction — a single-word capitalised label such as `text "Menu"` or
  `text "Orange"`, which fails A1 as a colour. Long prose is safe; a one-word
  label that happens to be a colour name is not.
- **Cite a review finding as `ledger@<revision>:<id>`** — e.g.
  `ledger@2026-08-28.3:tx-detail/wide/light/L1/8`. A round that replaces its
  predecessor reuses the ids, so an unversioned `L1/1` silently comes to mean a
  different finding; check B4 fails on a citation that no longer resolves.

### The design tokens (VD.2)

One source of truth: **`client/src/design_system/web.tokens.json`**, the *web
lineage* of the CodeTracer design system. `tokens.nim` emits it as `--bt-*`
custom properties — `:root` (light + theme-independent), a
`prefers-color-scheme: dark` block, both `[data-theme]` overrides, and
`[data-register="debugger"]`; `check-tokens.mjs` reads the same file, so the
emitter and the linter cannot drift.

Every leaf is either **`bkToken`** (a `{ref}` into the pinned
`codetracer-design-system` brand/alias/mapped JSON) or **`bkLiteral`** (a value
no lineage supplies), and a `bkLiteral` MUST name a row in
`docs/DESIGN-DIVERGENCES-WEB.md` — `tokens.nim` raises at BUILD time if it does
not, so an untracked literal never reaches a page.

The primitive `--ct-*` ramp is deliberately no longer emitted. A brand
primitive in a view is therefore undefined as well as forbidden.

Adding a design value:

1. Add the token to `web.tokens.json`, as a `{ref}` if the brand has one.
2. If it is a literal, add `$extensions: {"bt.divergence": "D-nn"}` and the
   matching row in `docs/DESIGN-DIVERGENCES-WEB.md`.
3. `node tools/design/check-tokens.mjs --write-bindings` to refresh §4's table.
4. `just design-verify`.
- Don't push untrusted strings through `raw`.

## 4. Local testing & iteration

Exact `client/Justfile` targets (run from `client/`; verified):

| Command | What it does |
|---------|--------------|
| `cd client && just test` | every `test-*` target in `client/Justfile` — **fifteen** of them. Read the `test:` line there rather than this cell, which listed four of them and then said "of the ten". The repository root's `just test` now DELEGATES to this recipe rather than naming a subset: it used to name three of the fifteen, and the twelve it omitted included `test-instruction-listing`, which carries the strongest landing assertions here. A membership list kept in two files diverged three separate times, so there is now one list and it is the `test:` line in `client/Justfile` |
| `cd client && just test-instruction-listing` | `tests/test_instruction_listing.nim` — the Code pane's honest floor, over the generated captures through the real producers. A recording no source resolved for renders the program counters it carries; the mnemonics are earned per recording (the opcode table must reproduce that recording's own program counters or the rows show numbers); exactly one row is marked and it is the step the toolbar counts; no branch glyph and no lexer reaches a listing; a source-level session is untouched; and the island a hydrated session re-renders from carries the whole listing rather than the served window |
| `cd client && just test-explorer-breadth` | `tests/test_explorer_breadth.nim` — M9's three verifications (renders from published files only, pointer objects are not cached across navigations, address history pages with constant per-page cost) plus the two product rules over EVERY rendered page. Built `-d:release`: one case walks a synthetic address of 100,000 transactions from its first page to its last |
| `cd client && just test-debug-route` | `tests/test_debug_route.nim` — M8a/M8b: the route, the arrangement against `LayoutNode`, the source renderer's stable line ids, §7.0's availability-decides-the-landing rule, and the stored crawl-surface baseline. No debugger on the Nim path |
| `cd client && just export` | Compiles + runs `src/static_export.nim` → writes `dist/` |
| `cd client && just preview` | Runs `export`, then serves `dist/` at **http://localhost:8080** |
| `cd client && just clean` | Removes `dist/ nimcache` + built test/export binaries |

### Journey conformance — the layer that judges what a visitor sees

Everything above asserts one component's contract over rendered *markup*. The
**journey layer** (`tools/journeys/`, run from the repository root) asserts spec
sentences — *"a visitor who opens X sees Y"* — by loading the artefact CI
deploys in a real browser. It exists because four user-visible defects passed
every gate in this repository, and none of those gates ever stated an
end-to-end claim.

| Command | What it does |
|---------|--------------|
| `just journeys-engine` | once: fetch the replay engine into `client/.replay-engine-cache` (NOT into `dist/`, which the exporter removes) |
| `just journeys-build` | `export-hydrated`, then run every journey |
| `just journeys-deployed` | the same over `nix build .#default` — byte-for-byte what the deploy uploads |
| `just journeys-selftest` | one mutation per ARM in real product source, each aimed at one named assertion — `ARMS` in `tools/journeys/selftest.mjs` is the set (this cell said "four" while there were dozens) |

CI: the **`journeys`** job in `.github/workflows/ci.yml`.

Three rules a new journey must obey — the full list is
[`tools/journeys/README.md`](./tools/journeys/README.md):

- **Never name a fixture.** No journey may name a file, a line, a step, a chain
  or a transaction. Subjects are selected by a property read off the exported
  tree; expectations are relations between two things the page reports. The
  `Nargo.toml` defect survived 115 cases because the fixture supplied the
  position they asserted back.
- **Assert what is RENDERED.** The source pane holds every file at once and
  hides all but one with CSS, so `.srcline` counts lines that *exist*. Go
  through `checkVisibility`, as `lib/probe.mjs` does.
- **Declare the assertion count.** A journey exports `assertions`, and the
  runner fails on a mismatch in either direction — an early return reports
  fewer passes, not a failure, unless the count is checked.

**`just export` vs `just export-hydrated` is not a detail.** The two disagree
about the debug route: the served frame marks the execution position and the
hydration bundle currently does not. `packages.default` ships the bundle, so the
journeys refuse a non-hydrated tree with exit 2 rather than judging a product no
visitor is served.

`ledger.json` records the journeys currently RED, with evidence and an owner.
It fails in **both** directions — a ledgered journey that goes green fails the
run, so an entry cannot outlive its defect.

`just preview` is a plain static server (rebuild + refresh — **no hot reload**).
isonim's framework dev server offers websocket live-reload (see
[dev-server.md](../isonim-docs/site/content/dev-server.md)) but this repo's
Justfile does not wire it up.

## 5. The isonim editor

**Not present.** There is no `client/src/editor/`, no `EditorWorkspace`, and no
`editor` target in either Justfile. (The sibling isonim sites
`metacraft-web-site` and `reprobuild-web-site` ship a read-only editor workspace
and are the model to follow if one is added here.)

## 6. The chain path is developed on `high-mem-server`

Everything under `tools/chain/` — the follower, its nix packaging, and the
`infra` service that makes it resident — is developed **on `high-mem-server`**,
because an agent there has the production deployment in reach and can move
between a manual run and the service. The full argument, with every figure
sourced and dated, is
[`docs/High-Mem-Server-Development.md`](./docs/High-Mem-Server-Development.md).
This section is the part you must not skip.

**Why not the laptop.** `flake.nix` exposes five chain packages
(`chain-tools`, `chain-runtime`, `aztec-ct-writer-wasm`, `chain-follower`,
`chain-follower-nodejs`) and they were first built cold on `x86_64-linux` on
2026-09-08 — 115 derivations, 2 min 02 s — gated by `ci.yml`'s
`chain-follower-linux` job. `avm.wasm` is pinned by content in
`infra/services/blocktracer-ingest/avm-wasm.json`
(sha256 `41af520a…b905a7`, 1,565,773 bytes) because, as the `.nix` beside it
puts it, *"every actual value it ever held was a file in somebody's home
directory. That is the reason the follower had only ever run on one
workstation."* The laptop is still that workstation: the historic-replay
toolchain there is an `avm.wasm` out of a browser-capture cache, a
`ct_writer.wasm` from an agent worktree because the main runtime checkout's
build has no `ct_source_step` export, a second runtime worktree, and a
hand-installed Node — the system one is 20.20.1 and rejects
`--experimental-wasm-exnref` outright.

**Setup.** Repos at `/home/zahary/metacraft/<repo>`, `direnv allow` once each;
run things as
`direnv exec /home/zahary/metacraft/<repo> bash -lc '…'` with the repo path
spelled out. **Heavy build and capture work goes in `/build`** — the
`zroot/root/build` dataset, `sync=disabled`, owned `zahary:users`. Never
`$HOME`, never `/var`.

**Three hazards, and they are the reason this section exists.**

1. **The pull-agent restarts what you stop.** `high-mem-server` is an
   auto-deploy target (`mcl-deploy-agent` is on for every Linux
   `type == "server"` host) and the follower unit is
   `wantedBy = multi-user.target`, so a merge to infra's `live` re-activates it
   mid-manual-run and says nothing. **`systemctl mask` for the duration of a
   manual run, and unmask afterwards** — a `stop` does not survive an
   activation. `infra/AGENTS.md`'s Guardrails state the same hazard from the
   other side. (The module is not yet bound to this host on `origin/live`; the
   hazard arrives with the binding, which is the work.)
2. **The R2 lease does not protect you from yourself.** The single-writer lease
   is `_leases/<chain>`, taken with `If-None-Match: *`, holder =
   **`/etc/machine-id`**, TTL 900 s. A manual publish on the same host presents
   the *same* holder as the service, so both see `HOLDER == LEASE_ID` and
   **both proceed** — it guards against a second host, not a second process.
   Losing it is exit 75, which is in `SuccessExitStatus`, so contention never
   colours the unit red. The follower itself has **no lease, no cursor and no
   lock at all**.
3. **Disk write bandwidth is the binding resource, and cgroup I/O control
   cannot save you.** Six QLC SSDs in RAID5 sustain **~78 MB/s** of ZFS writes
   past their SLC cache; beyond that txg sync reaches ~38 s against a 5 s
   timeout, `zroot` is `/` with `failmode=wait`, every disk-touching process
   parks in D state, PID 1 stops petting the watchdog and the iDRAC hard-resets
   — **four such resets across 2026-08-18/20**. cgroup-v2 `io` weights are
   ineffective on ZFS (writes buffer in ARC and are issued later by ZFS taskqs
   outside the originating cgroup), and the CPU policy runs *against* you:
   agent sessions sit in `user.slice` at CPUWeight **1000** against the CI
   runners' `builds.slice` at **20**. **A cold Nix build on this host is the
   single most likely cause of the next watchdog reset.**

**Blast radius, because it is wider than a dev host's has any right to be.**
This is the Prometheus/Grafana/Loki host for the fleet; it runs `atticd` and the
nginx that publishes the signed deployment manifests, so if that stalls
**nothing reaches this or any other host, including a fix for the storm**; it
hosts 14 `eph-linux-x64` GARM slots, up to 8 ephemeral Windows VMs and the
static `win-ci-vm-001`; and `zroot` is a single non-redundant vdev currently
carrying 15 permanent data errors. **Do not restart GARM or `incusd` to
"unstick" a queue** — `infra/docs/CI-Runner-Fleet-Status.md` §5 says so
explicitly: running jobs are lost and the queue is unchanged.

**The security posture, recorded rather than argued.** The agent runs as
`zahary`, who is in `super-admins`, so it can decrypt every service secret in
the tree — including the R2 credential — and reaches `incus`/`virsh` without
sudo and GARM through a `super-admins`-scoped passwordless `garm-admin` wrapper.
`Deployment-And-Operations.md` §6c, in the private spec checkout configured for
your workspace, says agents never hold production credentials; this host is a
deliberate, operator-approved exception, written down so a future reader knows
it was chosen and not overlooked.

## 7. Private repositories in CI — the mechanism, and why nothing here uses it

**Added 2026-10-01.** Recorded because the absence looks like an oversight and
is not, and because an agent that hits a `Repository not found` here will
otherwise rediscover the whole thing from a stale PR's logs, as I did.

### Nothing this repository fetches is private

Measured 2026-10-01 — all eight flake inputs answer `"private": false`:

```
metacraft-labs/aztec-avm-runtime      metacraft-labs/isonim
metacraft-labs/codetracer             metacraft-labs/nim-everywhere
metacraft-labs/codetracer-design-system   NixOS/nixpkgs
metacraft-labs/codetracer-trace-format    numtide/flake-utils
```

CI clones no sibling, checks out no submodule, and references no app token.
The one private repo anywhere near this tree is
`metacraft-labs/tree-sitter-nim`, reachable only through **codetracer's**
`.gitmodules`, and `flake.nix` pins that input `submodules=0` precisely so it
is never fetched — with the measurement that nothing here reads anything under
`libs/`, and the built site differs in one file of 932.

So the app-token plumbing below is **deliberately not wired into any job**.
Adding it would make six currently-passing jobs depend on a GitHub App
installation for no present benefit, and a missing or mis-scoped installation
would fail them.

### If that stops being true

The mechanism is the one codetracer uses, and the two secrets it needs
(`CI_TOKEN_PROVIDER_APP_ID`, `CI_TOKEN_PROVIDER_PRIVATE_KEY`) are **already
provisioned on this repository** — unused, which is why they are easy to miss.

```yaml
- id: app-token
  uses: actions/create-github-app-token@v1
  with:
    app-id: ${{ secrets.CI_TOKEN_PROVIDER_APP_ID }}
    private-key: ${{ secrets.CI_TOKEN_PROVIDER_PRIVATE_KEY }}

- uses: actions/checkout@v4
  with:
    submodules: recursive              # only if you actually need them
    token: ${{ steps.app-token.outputs.token }}
```

Note `secrets.` for the app id here. codetracer reads it from `vars.`; on this
repository it is a secret, and `vars.CI_TOKEN_PROVIDER_APP_ID` is empty, which
fails as an unhelpful "app id not provided".

For a **nix** fetch of a private input — the case that would arise if the
codetracer pin ever went back to `submodules=1` — the token has to reach nix,
not just git. codetracer's GitLab CI does this, and the Actions equivalent is:

```yaml
- run: |
    mkdir -p ~/.config/nix
    echo "access-tokens = github.com=${{ steps.app-token.outputs.token }}" >> ~/.config/nix/nix.conf
```

`git config --global url."https://x-access-token:$TOKEN@github.com/".insteadOf`
covers the `git@github.com:`, `ssh://git@github.com/` and `https://github.com/`
forms, and is what codetracer uses for submodule URLs that are not HTTPS.

### What NOT to conclude from a red check

A `tree-sitter-nim` "Repository not found" in a CI log is almost certainly a
**stale** result from a branch that predates `3a405f9` (*"flake: stop fetching
codetracer's submodules, one of which is a private repo"*). `gh pr checks`
reports the last verdict a branch produced, not a current one — PRs #22 and #23
carried such results from 2026-09-28 and were closed as superseded on
2026-10-01. Check the result's date and whether the branch contains `3a405f9`
before treating it as a live blocker.
