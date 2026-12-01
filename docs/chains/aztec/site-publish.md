# The ingestion service publishes the site: design study

**Status: phase-1 design study, for review. Nothing is implemented, pushed or
deployed.** Written 2026-12-01 under the operator ruling of the same day: *the Aztec
ingestion service publishes to the public site bucket directly. The private ingest
bucket is no longer the path to the site.* Read [`README.md`](README.md) and
[`generation-keys.md`](generation-keys.md) first. This note assumes both.

Revisions read: blocktracer `agents` `1887abb`, `design/generation-keys` `4c4dc5e`,
infra `live` `6cf71097`, codetracer-pm `latest` `0ae01c86`. Live data was read-only:
blocktracer.org, and high-mem-server's Prometheus.

## 0. Facts re-checked, and two that changed

| brief said | measured 2026-12-01 | |
|---|---|---|
| the ingest publish oneshot is on a 120 s timer, uses `aws s3api` + `meta-dat-v7`, writes `blocktracer-ingest-prod` only, never `blocktracer-publish`/`registry/`/`current.json` | **holds** (`services/blocktracer-ingest/default.nix:372-933`; `publishIntervalSeconds` default 120; 0 occurrences of `blocktracer-publish`) | |
| registry guard refuses a one-chain publish | **holds** (`publisher.nim:652`, called before the lease at `:747`) | |
| store layout is `d/<slug>/g/<gen>/…` with `current.json` as the one mutable object | **holds**. Live: `aztec-testnet` → `rtestnet0001`, head 99,092; registry lists `aztec, aztec-testnet, aztec-testnet-frames, demo` | |
| **publish timers on high-mem-server are STOPPED, 0 files uploaded** | **NO LONGER TRUE.** `node_systemd_unit_state`: both `-publish.timer` units went `active=0` at 2026-11-26 12:20Z and **back to `active=1` at 2026-11-28 ~05:10Z**. They were last triggered 2 minutes before this was measured. The oneshots spent ~1,100 of the last 4,320 minutes activating. | **for the manager** |
| NotPolling 27/week, CaptureBacklog 17/week | 7 d to 2026-12-01 21:00Z: **25** and **3**. 14 d: **59** and **75**. See §7 | numbers differ, conclusion holds |

The timer re-arm is most likely a `switch` re-starting units that are `wantedBy
timers.target`. A `systemctl stop` does not survive that, so the operator's "stopped"
was never durable. With the v5 pin nothing is captured, so what has been uploading
since 11-28 is the **cumulative observation record**: one ~10 MB object per chain
every 120 s, re-keyed as its range widens (the module's own KNOWN DEFECT note,
`default.nix:803`). That goes to the private ingest bucket, not to the site. I have
not touched it. Making a stop durable means `enable = false` on the timer in the host
config, not `systemctl stop`.

## 1. Which unit publishes, with which token, to which bucket

**A new unit, `blocktracer-ingest-<instance>-site.service`.** It is a oneshot on its
own timer, as a third stage after the follower and the ingest publish. It is not a
change to the ingest publish script, for three reasons:

- **The cadences differ.** Each site publish of a grown chain mints a new generation
  and re-uploads the chain's whole-chain maps (`height/0.json`, `blocks/0.json`;
  `ingest-range.mjs:1160-1182` explains why the maps are sealed). At 120 s that is
  720 generations a day. Default: `site.intervalSeconds = 900`, and a tick whose
  covered capture set has not changed since the last success does nothing.
- **The failure domains differ.** A site refusal (registry guard, terms gate, lease)
  must not stop captures reaching the ingest archive, and an archive outage must not
  half-publish the site.
- **The credentials differ** (below).

| | |
|---|---|
| unit | `blocktracer-ingest-<instance>-site.service` + `.timer` (`OnUnitInactiveSec`, like the publish unit), `User=blocktracer`, `After=` the publish unit |
| bucket | the site bucket **`blocktracer`**, declared in `terraform/cloudflare/metacraft-prod` |
| slug | **new option `site.slug`.** The `aztec-mainnet` instance publishes as **`aztec`** and `aztec-testnet` as `aztec-testnet`. The module comment at `default.nix:202` already records that the two vocabularies disagree on mainnet |
| site credential | **new agenix entry `blocktracer-ingest/site-r2-credentials`.** Scope: *Workers R2 Storage Bucket Item Read + Write* (`6a018a9f…`, `2efd5506…`) on `blocktracer` only. Never the account-wide admin pair (`main.tf:206`) |
| ingest credential | unchanged. The site unit uses it read-only to sync `captures/<instance>/` (see §2 step 2) |
| enable | `site.enable`, default **false**. Turned on per instance: testnet first, mainnet after one verified testnet cycle |

**Two credential files, not one, even though one identity now holds both.** The
ruling removes the rule that the follower must not hold site-write. It does not
require merging the tokens. Keeping them separate means revoking site-write does not
stop capture archiving, and that is the property §6b.3 cared about.

**The token cannot come from terraform yet.** The landing order in the brief has
"token in terraform". `blocktracer-prod/main.tf:173-221` records why that is
**blocked on CS-M9**: provider `~> 4.52` has only the user-level `cloudflare_api_token`
(apply failed with 9109, run 36994530430), and `cloudflare_account_api_token` needs
provider v5. Until then the token is minted by hand per
`docs/runbooks/Cloudflare-Resource-Lifecycle.runbook.md` (operator, not an agent) and
encrypted into agenix, exactly as the ingest token was. The terraform resource
follows CS-M9 and goes under `terraform-sensitive/`.

## 2. The exact command

The site unit's script, in order. Steps 2–5 belong in a blocktracer tool
(`tools/chain/site-publish.mjs`, shipped in `chain-tools`), not in a Nix shell
string, so they can be tested against fixtures with no network.

```sh
SLUG=${site.slug}          # aztec | aztec-testnet
INST=${cfg.chain}          # aztec-mainnet | aztec-testnet  (ingest-bucket prefix)
WRITER="blocktracer-ingest-$SLUG@$(cat /etc/machine-id):$(cat /proc/sys/kernel/random/boot_id):$$:$(cat /proc/sys/kernel/random/uuid)"

# 1. recover OUR OWN stale site lease, never anyone else's (§2.1)
# 2. mirror the gated, v7-regenerated containers (ingest credential, read-only use)
aws s3 sync "s3://blocktracer-ingest-prod/captures/$INST/" "$STATE/site-mirror/captures/$INST/" \
    --endpoint-url "$R2" --exclude '*' --include '*.ct' --include '*.json' --only-show-errors
# 3. build the site snapshot from the follower's OWN snapshot (complete block enumeration),
#    filtered (§3), floored at site.fromBlock (§5), containers taken ONLY from the mirror
node site-publish.mjs snapshot --snapshot "$SNAP" --mirror "$STATE/site-mirror" \
    --instance "$INST" --slug "$SLUG" --from-block "${site.fromBlock}" --out "$WORK/snap"
# 4. ingest into a fresh tree; generation = digest of the covered set, the existing
#    ingest-range.mjs `generationFor` rule (r + 12 hex), so an unchanged set is a no-op
blocktracer-chain-ingest --snapshot "$WORK/snap" --out "$WORK/tree" --generation "$GEN" --scope full
# 5. independent terms audit over the TREE, not the snapshot (§3); exit 65 on any hit
node site-publish.mjs audit --tree "$WORK/tree" --snapshot "$SNAP"
# 6. publish ONE chain; the registry merge is the publisher's (§2.2)
blocktracer-publish --tree "$WORK/tree" --backend s3 --bucket blocktracer \
    --endpoint "$R2" --chain "$SLUG" --writer "$WRITER"
# 7. textfile: last success time, generation, head, withheld count, refusal text on failure
```

The containers come from the ingest bucket mirror rather than the local spool for two
reasons. The spool is **pruned** once the ingest bucket holds a container
(`pruneUploaded`, default true), so it never holds the whole corpus. And the spool's
copy is **`meta.dat` 6**, which the shipped engine refuses: only the uploaded copy was
regenerated by `meta-dat-v7`. The ingest bucket is still the capture archive, but
nothing hands off through it to a separate publisher. This unit is the publisher.
**Decision D1 for review:** whether this reading of "no longer the path to the site"
is the operator's. The alternative is to set `pruneUploaded = false`, regenerate v7
locally, and never read the ingest bucket. That costs ~260 MB/day of local disk and
duplicates the v7 step.

### 2.1 Lease

`blocktracer-publish` takes `_leases/<slug>.lock` on the **site** bucket with
`putIfAbsent`. That lease is **not auto-broken** (`publisher.nim:264`, by design). A
oneshot that is SIGKILLed, OOM-killed, or hits `TimeoutStartSec` while publishing
leaves the lock behind. After that, every later tick and the CI `publish-r2.yml` run
are refused for that chain until a human deletes it. This is a different lease from
the ingest bucket's TTL'd `_leases/<chain>` (Chain-Data-Ingestion.md §6.1).

Proposal: step 1 deletes the lock **only if** its body starts with
`blocktracer-ingest-$SLUG@<this machine-id>:` **and** its boot id is not the current
boot, or its pid is not a live process. Only this unit on this host writes that
prefix, and systemd never overlaps a oneshot with itself, so a lock matching both
conditions can only be this unit's own dead run. A lock held by CI or by a live run is
never touched. The publisher also gains a SIGTERM handler that releases the lease, so
a systemd timeout does not reach step 1 at all. **Alternative:** a TTL and heartbeat
in the publisher's lease. It needs a TTL above the longest legitimate holder, and CI's
`--refresh` publish has run for 5+ hours (`publish-r2.yml`, the `chain` input), so the
host-scoped recovery is the smaller change.

### 2.2 The publisher fix: merge the store's registry, with five constraints

The proposal in the brief: when the store has `registry/chains.v<N>.json`, use it as
the default seed, merge this tree's chain into it, and refuse only if the merge would
drop a chain. That is right, but it is not sufficient. Reading `publisher.nim` and
`ingest.nim` against production's registry shows five more things it must do.

| # | rule | why |
|---|---|---|
| R1 | Rows for chains **not** in this publish are copied **verbatim** from the store | Two writers must never re-render another chain's row |
| R2 | A chain in the tree that the store's registry **does not list** is refused unless `--allow-new-chain` | Adding a slug to production's registry *is* the promotion act (Deployment-And-Operations §6c.3). A continuous publisher must not be able to promote by accident |
| R3 | The incumbent default pin `recorder` is **kept**; `recorders` is the **union**. Refuse if any tree row that names no recorder of its own would be addressed under a different default | The live `aztec-testnet` row pins `build sha1:508588d9…`, `version l3-29bd9cfd5b…`. The v6 follower's runtime is a different build. Replacing the row moves the pin and re-derives every pre-`recordedBy` row's `/t/**` address, which is the hazard `ingest.nim:1683-1697` refuses by name. **If the merge is done by seeding before ingest (the `ingest-range.mjs --registry-seed` route), `ingest.nim` will refuse the first v6 publish for exactly this reason.** Merging at publish time with R3 avoids that without moving the pin |
| R4 | Read-merge-write is serialised: hold `_leases/registry.lock` (the existing `putIfAbsent` primitive) from the read to the write | Two followers (`aztec`, `aztec-testnet`) publish into one global object. The per-chain lease does not cover it, so without this the second writer silently reverts the first one's row. That is a lost update, not a dropped chain, and the drop guard cannot see it |
| R5 | A merged publish refuses any whole-site key in the tree (`idx/`, `index.html`, `sitemap.xml`, `robots.txt`, `404.html`, `assets/`, `_a/`), and the comment at `publisher.nim:603-619` is rewritten | That comment says whole-site objects are safe *because* "a tree that passes [the registry guard] is a whole-site tree by construction. A single-chain tree cannot reach this point at all." The merge makes that false. A chain-ingest tree carries none of these keys today (the measured run wrote 2 pointers: registry and `current.json`), so this is a guard on a property, not a behaviour change |

Also: the existing drop guard runs again **after** the merge, as a check on the
merge. A merged registry that is byte-identical to the stored one is not written.

**Cost to fix in the same PR:** `publishChain` confirms uploads with
`store.listMeta("")` (`publisher.nim:536`), which lists the **whole bucket**:
386,502 objects at the 2026-11-02 parity publish. At a 15-minute cadence that is
~390 list calls per tick per chain, plus however long they take. Scope it to the
prefixes of the confirmed keys.

## 3. Excluding filestore-sourced captures, and proving it

The constraint (Chain-Data-Ingestion.md §4.8 / §8.2): *no artifact traceable only to
the TxFileStore may be published.* The follower records which source answered on each
row as `bodySource` (`node` | `store`; absent on rows from older builds).

| layer | where | what it guarantees |
|---|---|---|
| L1, exists | ingest publish script, `default.nix:597-640` | A capture with `bodySource != "node"` (absent counts as store) is never uploaded to the ingest bucket. Its row (`tx.json`) is not uploaded either. It is listed in the observation record's `withheldFromPublication` |
| L2, new | `site-publish.mjs snapshot` | **Containers are taken only from the L1-gated mirror.** A row whose `bodySource != "node"` keeps only the fields the **node's block** supplies (`txHash`, `blockNumber`, `txIndexInBlock`, `revertCode`, `transactionFee`), and gets the named outcome **`withheld-no-terms`** (D3 below). Everything that comes from replaying the body (container, recording, executions, cost, artifacts, refusal detail) is dropped |
| L3, new | `site-publish.mjs audit`, step 5, **before** the publisher runs | Walks the built **tree**. Every `t/**` container and every overlay row with a trace must map to a txHash whose row in the follower's own `snapshot.json` has `bodySource == "node"`. Any other result → exit 65, nothing published, alert. It reads the follower's snapshot and not the mirror, so a defect in L1 cannot vouch for itself |

**Proof that it holds, before it ships:**

1. Fixture tests for `site-publish.mjs`: a snapshot with one `node`, one `store` and
   one unlabelled captured row, and a mirror that also (wrongly) holds the `store`
   container. Asserts: the tree holds exactly one trace, the other two rows are
   `withheld-no-terms`, and an audit over a hand-planted `store` container exits 65.
2. The infra deployment check (`checks.blocktracer-ingest-deployment`) gains the same
   three-row fixture end to end through a local-backend publish.
3. Post-publish, step 7 exports `blocktracer_site_withheld_total{chain}` and
   `blocktracer_site_traces_total{chain}`. The second must equal the number of node-sourced
   captured rows at or above the floor. A mismatch is a finding, not noise.

What is *not* gated, and why: the transaction's hash, its block membership, revert code
and fee come from block enumeration (`node_getBlock`), not from the body. Under §4.8 they
are not "derived from these bodies". The site can therefore show that the transaction
exists and why it has no trace.

**D3 for review:** `withheld-no-terms` is a twelfth member of the closed refusal set
(`lib/refusal.mjs`, currently eleven), with page wording along the lines of "BlockTracer
holds this transaction's body only from a source that publishes no terms, so nothing
derived from it is published. This is not a statement about the transaction."
Dropping the rows instead is not viable: the block row lists their hashes, and a block
whose transactions silently vanish is the misleading page the project keeps refusing.

## 4. Spec amendments (text to land in codetracer-pm)

### Chain-Data-Ingestion.md §4.8, append after "…no artifact traceable only to this source may be published."

> **Amended 2026-12-01 (operator ruling): the rule is unchanged, and it is now
> enforced on the site path.** The Aztec ingestion service publishes to the public
> site bucket directly. The ingest bucket is its capture archive and no longer the
> hand-off to a separate publisher. The terms gate therefore runs on the site path,
> in two places that do not trust each other. Captures are taken only from the gated
> archive (a body the node did not serve is never archived). The built site tree is
> then audited against the follower's own `bodySource` record before any write, and
> one hit refuses the whole publish. An absent `bodySource` is treated as the store.
> Transactions withheld under this rule still appear, with the named outcome
> `withheld-no-terms`, because their hash, block and revert code come from the node's
> block and not from the body.

### Chain-Data-Ingestion.md §8.2, append

> A source's answers bind **every** publishing path, including an ingestion service
> that publishes directly (§4.8, amended 2026-12-01). Moving the publish step does not
> move the gate's obligation, so the gate must sit on the path that writes the public
> store.

### Chain-Data-Ingestion.md §6.1, replace the last sentence

> ~~These are leases on the ingest bucket, separate from the site publisher's lease and
> credentials.~~ These are leases on the ingest bucket. Since 2026-12-01 the same
> service also publishes to the site bucket, under the site publisher's own
> `_leases/<slug>.lock` and with a separate site credential. A run may recover its own
> stale site lease, and never another writer's.

### Deployment-And-Operations.md §6b.3, append

> **Amended 2026-12-01 (operator ruling), reversing the two-identity reading of this
> section.** For Aztec, the continuous publisher *is* the ingestion service, and its
> host identity holds site-bucket write as well as ingest-bucket write. That reverses
> the separation of the ingestor's and the publisher's credentials recorded here and in
> `terraform/cloudflare/blocktracer-prod` ("revoking one must not stop the other"),
> which was decided knowingly. What still holds: the credential is **bucket-item
> read/write on exactly the two buckets** (never the account-wide R2 admin
> permissions), with **no zone rights, no Pages deploy, no signing key** (§6.2: the
> signing key never lives on a host with storage write). The two buckets keep **two
> credential files**, so site write can be revoked without stopping capture. Accepted
> risk: compromise of the ingestion host can now rewrite the public data plane. The
> v1 trust model (§6.2) already places publishing credentials in the trusted base,
> and this widens the set of hosts that hold one from CI to CI plus high-mem-server.

### Deployment-And-Operations.md §6c, insert after the environments table

> **Continuous data publishes are routine operation, not a cutover (amended
> 2026-12-01).** For a chain *already in production's registry*, the ingestion
> service's scheduled publish flips `d/<slug>/current.json` without a human decision.
> Each flip is one generation of new data, guarded by the publisher: content before
> the pointer, a refusal on an unreadable pointer, the registry merge rules, the terms
> audit, and the lease. **These stay human-gated, because they are still cutovers:**
> adding a slug to the registry (§6c.3; the publisher refuses it without
> `--allow-new-chain`), changing a chain's default recorder pin, retiring or replacing
> a generation by hand, a release (site bundle, rendered pages, `_a/`), and signing
> the registry. **Rollback** is a human flipping `current.json` back to an earlier
> generation, and that human must first disable the chain's site timer in the host
> config, or the next tick flips it forward again.

`publish-r2.yml`'s header ("every merge is a production cutover … keeps the decision
where §6c puts it: with a human") stays true for CI. It gains one sentence pointing at
this amendment.

## 5. First-publish migration

**Today:** `aztec` → `raztec00001` (v5 mainnet, head 102,690); `aztec-testnet` →
`rtestnet0001` (v5, rollupVersion 1821665230 / `0xd73a91bd…`, head 99,092). The
follower's `snapshot.json` already holds **thousands of rows refused by the stale v5
pin** (4,043 transactions at 2026-11-27; 3,488 of them carry `refusal: "Error"`).

**What the first site publish does.** Measured in README § "The PUBLISH half": it
resumes from the v5 pointer, writes a **new** generation covering only the v6 range,
and flips the pointer to it. The v5 generation's objects stay in the store, still
fetchable. The head goes **down** (99,092 → ~7x,xxx), the inversion
generation-keys.md's consequence 1 describes. No `replace-chain-row`.

**What has to be true before it runs:**

1. **`site.fromBlock` = the first block the follower polled after the deploy that
   carries the fixed runtime.** It is pinned in the host config, not computed. Rows
   below it stay in the ingest record and never reach the site, because every one of
   them is a statement about our stale pin and not about the transaction.
2. **The `refusalName` fix** (README: generic `Error`/`TypeError`/… must not count as
   a name). It is not on `agents` yet. Without it, every generic throw after the deploy
   renders on the site as a named reason.
3. **Three checks, read-only, on the host or a copy of it:**
   (a) the follower's `snapshot.json` holds one rollup identity at or above
   `fromBlock`. Before 2026-11-13 the testnet instance read **mainnet** under the
   testnet name (`default.nix:178`), so this must be checked, not assumed;
   (b) every captured row at or above `fromBlock` carries `recordedBy`, which R3 relies on;
   (c) `provenance.runtimeCommit` against the store's `l3-29bd9cfd5b`, which tells
   whether R3 is exercised on the first run.
4. **A rehearsal against `blocktracer-staging`** (it exists in `metacraft-prod`), seeded
   with production's `registry/chains.v1.json` and `d/<slug>/current.json`. The last
   rehearsal that seeded only the pointer read as clean and was not.

**The generation the v6 data opens.** The token is the existing digest rule
(`r` + 12 hex of the covered set, `ingest-range.mjs:1179`). The measured run produced
`rdcae5fbfae57`, and every publish that adds blocks opens another one. This
**conflicts with generation-keys.md proposal 1** (a token derived from rollup
identity). Sealed maps need a new token whenever the content changes, so an
identity-only token cannot work. Proposal: keep digest tokens, and carry identity in
`current.json` (`rollup: {address, version}`, proposal 2) and in the registry's
`generations[]` (proposal 3). generation-keys.md should be amended to say so.

**Do generation keys have to come first? Not for publishing. Yes for the next render.**
- *Data plane:* no. With R3 the first publish neither moves the pin nor needs
  `replace-chain-row`, and the v5 objects are untouched.
- **The site is static, so publishing alone changes nothing a visitor sees.**
  `https://blocktracer.org/aztec-testnet/` is 38,902 bytes of pre-rendered HTML with
  `99092` baked in and no script that reads `current.json`. A v6 transaction URL is a
  real 404 until a render runs (`static_export.nim`, via `publish-r2.yml`
  `render-over-live`, measured at 79 + 97 minutes plus the upload). The follower makes
  the data current, and pages appear only after a render. **D2 for review:** whether
  rendering stays a manual CI act or becomes scheduled.
- *Render:* **the first render after the flip renders only v6.** The v5 pages for
  102,690 + 99,092 blocks drop off the site, though their objects stay in the store. To
  keep them, generation-keys proposals 2–4 and the generation-explicit route must land
  before that render. If the operator accepts losing them from the rendered site, they
  need not.
- **CI must stop flipping follower-owned pointers.** `render-over-live` stages the data
  plane at T0 and publishes hours later, so publishing `d/<slug>/current.json` from
  that stage would roll the pointer back past every follower publish in between. For
  follower-owned slugs CI publishes pages only (`--chain <slug> --halt-before-pointer`,
  which must be verified to leave the registry alone too). The other option is a
  publisher guard against a pointer regression within one rollup identity, which needs
  `current.json.rollup` from generation-keys.

**Mainnet** follows testnet, as `aztec`, after one verified testnet cycle. Mainnet's
v6 capture rate has not been measured.

## 6. Order of landing

The brief's order, with what this study adds:

```
0. codetracer-pm: spec amendments §4 (lands first; infra and blocktracer comments cite them)
1. blocktracer PR → agents:
     publisher registry merge R1–R5 + listMeta scoping + SIGTERM lease release
     tools/chain/site-publish.mjs (snapshot, audit) + fixtures; `withheld-no-terms` member (D3)
     refusalName generic-Error fix
     follow-chain heartbeat event (§7)
2. promotion agents → dev → live. This is a SECOND promotion: agents-to-dev-2026-11-29
   (runtime pin) is already being cut and must not wait for this
3. operator: mint the site token by hand into agenix (terraform is blocked on CS-M9);
   infra PR → live: site unit (site.enable=false, site.slug, site.fromBlock,
   site.intervalSeconds), atomic textfile, alert changes (§7), flake bump to the new live
4. deploy (pull-based) → rehearse against blocktracer-staging → operator sets
   site.enable for aztec-testnet → one verified cycle → aztec
5. (before the next render) generation keys, or an explicit decision to drop v5 pages
```

The runtime-pin promotion (step 2's predecessor) can deploy alone. With the ingest
timers running (they are, §0), captures accumulate in the archive and are published to
the site later, from `site.fromBlock`.

## 7. The two alerts: what they measure, why they fired, what to do

OBS-AREQ7 budget: **3 critical / 10 warning episodes a week**. Measured with
`scripts/alert-history --window 14d --json` (2026-11-17 to 2026-12-01 21:00Z) and
`query_range` on the underlying series.

### BlockTracerIngestNotPolling (critical): 59 episodes in 14 days. Fix the measurement, keep critical

**Measures** `time() - blocktracer_ingest_last_poll_timestamp_seconds > 600` for 10 m:
the age of the newest `"event":"poll"` line.

**Why it fired.**
- **The /build outage** (2026-11-24 02:23 → 11-26 12:10, testnet). It shows as **2
  episodes, 1,709 + 1,850 minutes**, and they are true positives. One outage counts as
  two because a single missing sample re-arms `for:` (see Backlog).
- **The other ~57 are 1–21 minute flaps** (testnet 11-18..23: 33; both chains, mostly mainnet,
  since 11-26: 24). They are real poll gaps of 20–40 minutes: for example, poll
  age 26 minutes at 2026-11-22 03:00Z. The cause is in `follow-chain.mjs:538`: the
  `poll` line is written **once per loop iteration, before** the serial replay of
  every candidate and the block-completeness backfill that follows it. A tick that
  works longer than ~20 minutes reads as a dead follower. The rule measures "time since
  the last tick *started*", not liveness.

**Do:** fix. Not tune, because raising the threshold past ~20 minutes eats the
30-minute replayable window the rule exists to protect. Not demote, because the /build
outage was a correct page that sat for 2.5 days. Concretely: follow-chain emits a
`heartbeat` event per replayed candidate and per 100 backfilled blocks. The collector
exports `blocktracer_ingest_last_activity_timestamp_seconds` = newest of poll or
heartbeat, and the rule reads that. Severity stays critical. The 11-26/27 mainnet
episodes should be attributed from `follow.jsonl` (replay or backfill) before the fix
lands. That has not been done here.

### BlockTracerIngestCaptureBacklog (warning): 75 episodes in 14 days. It measures the wrong thing; replace it

**Measures** `blocktracer_ingest_capture_backlog > 0` for 30 m, where the gauge is
`observed − publish markers` (`default.nix:982-985`).

**Why it fired.** Three defects stack:
1. **It counts every terminal non-capture as backlog.** Refused, pruned,
   not-first-in-block, private-only and withheld rows never get a marker, so on a
   healthy follower the gauge only grows. Measured: 18,440 → 19,488 over 12 hours on
   2026-11-21, never once lower. It is now 26,122 (testnet) and 10,627 (mainnet). The
   condition has been continuously true since the gauge existed.
2. **With the publish timers stopped (11-26 → 11-28) no markers are written at all**,
   so the gauge equals `observed`.
3. **The episode count is an artifact.** Because (1) holds continuously, every episode
   boundary is a **missing sample**. On 2026-11-21 00:00–12:00 there were 45 missing
   samples, and each one is followed by `ALERTS{alertstate="pending"}` restarting
   (00:09 → pending 00:11, 00:42 → 00:44, …) while `up` stayed 1 throughout. The
   collector writes with `install -m 0644 "$OUT" <textfile>` (`default.nix:1014`), a
   non-atomic replace, so a scrape sometimes reads the file absent or partial. The
   same defect is what splits the NotPolling outage into two.

**Do:** replace, and fix the writer.
- `blocktracer_ingest_capture_backlog` := rows **in the replayable window with no
  outcome yet**: the queue ING-1 means. Rule unchanged (`> 0 for 30m`, warning).
- New `blocktracer_site_unpublished_captures` (node-sourced captures not yet in a
  successful site generation) and **`BlockTracerSitePublishStale`** (warning): no
  successful site publish for 3 × `site.intervalSeconds` while that gauge is > 0.
  After the ruling, a stalled site publish is the outage visitors would notice. It must
  not hide inside a capture alert, as "timers stopped" did here.
- The collector writes to a temp file **in the textfile directory** and `mv -f`s it
  (atomic rename). This removes the episode inflation on every rule in the file.

## Decisions for the reviewer

| | question | recommendation |
|---|---|---|
| D1 | Does "the ingest bucket is no longer the path" allow the site unit to read gated containers back from it? | Yes: it is the gated v7 archive, and the local spool is pruned and v6 |
| D2 | Rendering: stays a manual CI act, or becomes scheduled? | Manual for now. Decide generation keys first (§5) |
| D3 | `withheld-no-terms` as a twelfth refusal member | Yes |
| D4 | Do the operator's timer stops need to survive a switch? | Yes: `enable = false` in config, not `systemctl stop` (§0) |
| D5 | First-publish floor `site.fromBlock` | The first post-deploy poll, pinned by hand |
