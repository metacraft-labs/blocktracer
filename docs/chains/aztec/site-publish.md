# The ingestion service publishes the site: design study, v2

**Status: phase-1 design study, v2, for review. Nothing is implemented, pushed or
deployed.**

- **v1 (2026-12-01)** covers the operator ruling of that day: *the Aztec ingestion
  service publishes to the public site bucket directly, and the private ingest bucket
  is no longer the path to the site.*
- **v2 (2026-12-02)** adds three operator rulings:
  - **(A)** publishing is an incremental render pack, live in minutes;
  - **(B)** the v5 pages are dropped and the whole v6 history is backfilled;
  - **(C)** the architecture is written into the specs.

  It keeps D1, D3, D4 and D5 as accepted, and replaces D2 with §8.
- **Operator decision 2026-12-16:** BlockTracer may fetch from the Aztec TxFileStore
  and publish what it derives from it (Chain-Data-Ingestion §4.8, as amended). §3's
  store-only gate is removed, D3 is amended, §5's generic-`Error` rows are re-decided,
  and §9.2's history rows are replayed.

**Read first:** [`README.md`](README.md) and
[`../../AZTEC-NETWORK-GENERATIONS.md`](../../AZTEC-NETWORK-GENERATIONS.md). The spec
change this study fed is described in §10.

**Revisions read:** blocktracer `agents` `1887abb` and `design/generation-keys`
`4c4dc5e`, infra `live` `6cf71097`, and the specs at `0ae01c86`.

**Live sources, all read-only:** blocktracer.org, the ingest service's metrics, and
`aztec.drpc.org` / `aztec-testnet.drpc.org`, 2026-12-01..02.

## 0. Facts re-checked, and two that changed

| brief said | measured | |
|---|---|---|
| the ingest publish oneshot runs on a 120 s timer, uses `aws s3api` + `meta-dat-v7`, writes `blocktracer-ingest-prod` only, never `blocktracer-publish`, `registry/` or `current.json` | **holds** (`services/blocktracer-ingest/default.nix:372-933`; `publishIntervalSeconds` defaults to 120; no occurrence of `blocktracer-publish`) | |
| the registry guard refuses a one-chain publish | **holds** (`publisher.nim:652`, called before the lease at `:747`) | |
| the site layout is `d/<slug>/g/<gen>/…`, and `current.json` is the one mutable object | **holds for the data plane**. Live: `aztec-testnet` → `rtestnet0001`, head 99,092. The registry lists `aztec, aztec-testnet, aztec-testnet-frames, demo`. The rendered HTML is mutable too (§8) | |
| **the publish timers are STOPPED and nothing was uploaded** | **NO LONGER TRUE.** A later deployment re-armed them, and they were firing when measured (D4) | **for the manager** |
| NotPolling and CaptureBacklog fire often | **holds**, at different rates from the brief's. See §7 | the numbers differ; the conclusion holds |

A unit stop is not durable: a deployment re-activates timers that are `wantedBy
timers.target`. A durable stop is a config change (`enable = false`, D4). With the v5
pin nothing is captured, so what the ingest publish uploads meanwhile is the
**cumulative observation record**:

- re-keyed as its range widens (`default.nix:803`'s own KNOWN DEFECT note);
- written to the private ingest bucket, not to the site.

## 1. Which unit publishes, with which token, to which bucket

**Unit: a new `blocktracer-ingest-<instance>-site.service`.** It is a oneshot on its
own timer and runs as a third stage, after the follower and the ingest publish. It is
not folded into the ingest publish script, for three reasons:

- **The cadences differ.** The ingest publish runs every 120 s; the site publish
  every `site.intervalSeconds`.
- **The failure domains differ.**
  - A site refusal must not stop archiving.
  - An archive outage must not half-publish the site.
- **The credentials differ.**

| | |
|---|---|
| unit | `…-site.service` + `.timer` (`OnUnitInactiveSec`), `User=blocktracer`, `After=` the publish unit |
| bucket | the site bucket **`blocktracer`**, declared in `terraform/cloudflare/metacraft-prod` |
| slug | new option **`site.slug`**. The `aztec-mainnet` instance publishes as **`aztec`**; `aztec-testnet` as `aztec-testnet` (`default.nix:202` records the vocabulary split) |
| site credential | a new credential of its own, scoped to object read and write on the site bucket `blocktracer` only, never an account-wide one |
| ingest credential | unchanged. The site unit uses it only to read `captures/<instance>/` back |
| controls | `site.enable` (default **false**), `site.fromBlock`, `site.intervalSeconds`, `site.historySnapshot` (§9). Durable stop = `site.enable = false` in config (§10, controls) |

**Two credential files, one identity.** The ruling lets the follower hold site-write.
It does not require merging the tokens. Keeping them separate means site-write can be
revoked without stopping capture.

**The token cannot come from terraform yet.** The terraform provider version in use
cannot mint a bucket-scoped token, so until it can, an operator provisions the token by
hand, and the terraform resource follows the provider upgrade.

## 2. The exact command (one tick)

The tick is the site unit's script in infra, `services/blocktracer-ingest/default.nix`
(the site script: its steps 1–8, the render pack and the publish). This section
restates it; where the two differ, the script is what runs. The delta, the terms audit and the body verification are
`tools/chain/site-publish.mjs` subcommands in `chain-tools`, so they are testable
without network. This is the steady-state tick, after the prerequisites in §8 have
landed.

```sh
CHAIN=${cfg.chain}; SLUG=${site.slug}; STATE=<the site state dir>; BASE=<the base mirror>
WORK="$(mktemp -d "$STATE/tick.XXXXXX")"        # fresh per tick, removed on exit
WRITER="blocktracer-ingest-$SLUG@$(cat /etc/machine-id):$(cat /proc/sys/kernel/random/boot_id):$$:$(cat /proc/sys/kernel/random/uuid)"

# 1. mirror the gated, regenerated containers (ingest credential, read-only)
aws s3 sync "s3://$INGEST_BUCKET/captures/$CHAIN/" "$MIRROR/captures/$CHAIN/" \
    --endpoint-url "$INGEST_ENDPOINT" --exclude '*' --include '*.ct' --include '*.json' --only-show-errors
# 2. the DELTA since the last published generation: the follower's snapshot above
#    site.fromBlock, joined with the sealed history snapshots (§9) and every sealed
#    re-decided set, filtered by the terms gate (§3); containers come ONLY from the
#    mirror. An unchanged delta ends the tick here (success, nothing published), except a
#    `heldBelowPublished` one (below), which ends it with nothing published but is no success.
#    A traced row whose container is not in the mirror is published at once, as
#    `trace-pending`, and a later tick adds the trace; `tracesOnTheirWay` counts them. If the
#    site already serves its trace, the row holds back its block and all above it instead: a
#    published trace never goes back to pending. The manifest's `pending` names the block and
#    the containers, and the tick puts them in its report (`held`), its log and its gauges on
#    every outcome.
#    A block above the published head that lists a transaction whose row is not among the
#    rows kept is held back the same way, with no row invented: `rowless` names the block
#    and the transactions (a reorganisation moved them into a block the follower could not
#    fetch again; their rows come with a later follower tick, or a canonical re-fetch of
#    that block). A listing without a row in a block already published is not held, since
#    the pack refuses a head below the published one: `rowlessPublished` names it. It renders
#    from the facts an earlier publish stored; for a transaction never published, the pack
#    stops, and the tick reports that name.
#    A delta whose head is BELOW the published one (the record stops below a block while a
#    transaction a reorganisation moved into it is replayed there) is unchanged, and
#    `heldBelowPublished` names it (`record-below-published-head`, both heights). The tick
#    ends here with nothing published and puts the hold in its report and gauges, but it is
#    NOT a publish: it leaves the last-publish time as it was, so the stale alert still
#    fires if the wait does not end. The pack's own refusal of a lower head (exit 3) stays
#    behind it as the second line of defence.
node site-publish.mjs delta --snapshot "$SNAP" --mirror "$MIRROR" --instance "$CHAIN" \
    --slug "$SLUG" --from-block "$FROM_BLOCK" --history <each history snapshot> \
    --redecided <each re-decided set> --base "$STATE/last-manifest.json" --out "$WORK/delta" \
    --runtime <the pinned runtime> --store-base "$STORE_BASE" \
    --replacing-state "$STATE/replacing.json" --late-limit "$LATE_LIMIT"
#    `--late-limit`: at most so many traces of transactions already published, oldest first, so
#    that new blocks never wait for a backlog. The others are published without their traces until
#    a later run; `lateTraces` says how many were added and how many are left. The one run after a
#    manifest that does not say which traces are served (`traced`) has no limit.
#    A traced row whose archived files are not the bytes it names never stops the site once its
#    transaction is published without a trace: `tracesOnTheirWay.wrongFiles` names it. Above the
#    published head, and where the trace is served, it is held with its block, as
#    replacing (`pending.replacing`, the follower is replacing that trace). `replacing.json`
#    counts each such hold's runs in a row. It is read and rewritten on every run that decides the
#    holds, published or not, because the last manifest moves only on a publish. The same
#    transaction held for the same block in three runs in a row is an error (exit 1, named). An
#    unreadable state file is an error too, and is written fresh.
# 3. ingest the delta only: new content + the OPEN epoch's map shards + a root that
#    carries every sealed shard forward by path (I1/M1-M4, §8.4); GEN derives from the
#    delta's snapshot, and the tree's pointer must name it
GEN="r$(sha256sum "$WORK/delta/snap/snapshot.json" | cut -c1-12)"
blocktracer-chain-ingest --snapshot "$WORK/delta/snap" --out "$WORK/tree" \
    --generation "$GEN" --scope delta --base "$BASE"
# 4. render the dependency set of this delta, and only that (§8.3), over a VIEW: the
#    base mirror, then the new tree, the store's chain registry and the other chains'
#    pointers. The pack goes to its own new directory, $WORK/pack (static-export
#    refuses an --out that is not empty).
jq -n --arg c "$SLUG" --argjson h "$PREV_HEAD" --argjson f "$PREV_FIN" --arg g "$BASEGEN" \
    '{chain: $c, prevHead: $h, prevFinalized: $f, prevGeneration: $g}' > "$WORK/pack-manifest.json"
static-export --routes-affected-by "$WORK/pack-manifest.json" --data "$WORK/view" \
    --out "$WORK/pack" [--hash-meta "$WORK/idx-meta.json"]
# 5. independent terms audit over the TREE, before any write; exit 65 refuses (§3),
#    then the tick's checks: served trees, verify-bodies, production-on-base,
#    hash-index-base. Any of them refuses the tick.
node site-publish.mjs audit --tree "$WORK/tree" --snapshot "$SNAP" --chain "$SLUG" \
    --history <each history snapshot>
node site-publish.mjs verify-bodies --snapshot "$WORK/delta/snap" \
    --runtime <the pinned runtime> --store-base "$STORE_BASE"
# 6. publish: the pack joins the tree, then content, the pointer by compare-and-set
#    against the base generation, and the declared whole-site keys and pages (§8.5)
mv "$WORK/pack/_pack" "$WORK/pack-meta"
cp -r --remove-destination "$WORK/pack/." "$WORK/tree/"
blocktracer-publish --tree "$WORK/tree" --backend s3 --bucket "$SITE_BUCKET" \
    --endpoint "$SITE_ENDPOINT" --chain "$SLUG" --writer "$WRITER" --recover-own-lease \
    --merge-registry --pointer-cas --base-generation "$BASEGEN" \
    --declared-globals "$WORK/pack-meta/declared-globals.txt" \
    --overwrite-pages "$WORK/pack-meta/pages.txt"
#    then post-publish: the origin serves $GEN, and 20 sampled new pages answer 200
# 7. advance the base mirror and the last manifest to what the store now holds
# 8. trace repair (additive, each copy verified), then the textfile: last success,
#    generation, head, pack size, withheld count, refusal text
```

**D1 (accepted): the containers come back from the ingest bucket.** Two reasons:

- the local spool is pruned once the archive holds a container;
- the spool's copy is `meta.dat` 6, which the engine refuses.

The archive is this unit's input. It is not a hand-off to another publisher.

### 2.1 Lease

`blocktracer-publish` takes `_leases/<slug>.lock` with `putIfAbsent`, and that lock
is never auto-broken (`publisher.nim:264`). A oneshot that is SIGKILLed, OOM-killed
or timed out would wedge the chain for everyone, including CI.

`blocktracer-publish --recover-own-lease` (step 6), once its container scan has
passed and before it takes any lease, deletes the lock **only** when both of these
hold:

- its body starts with `blocktracer-ingest-$SLUG@<this machine-id>:`;
- its boot id is stale, or its pid is not alive.

Only this unit writes that prefix, and systemd never overlaps a oneshot with itself,
so a matching lock can only be this unit's own dead run. The publisher also gains a
SIGTERM handler that releases the lease. A TTL lease is the alternative. It is worse
here: CI's `--refresh` publishes have held a lease for 5+ hours.

### 2.2 The registry merge, and its five constraints

When the store has `registry/chains.v<N>.json`, the publisher merges this tree's
chain into it. It refuses only when the merge would drop a chain, and the merge obeys
five rules:

| # | rule | why |
|---|---|---|
| R1 | Rows for other chains are copied **verbatim** from the store | No writer re-renders another chain's row |
| R2 | A chain absent from the store's registry is refused unless `--allow-new-chain` is passed | Adding a slug is the promotion act (Deployment-And-Operations §6c.3) |
| R3 | The incumbent default `recorder` pin is **kept**, and `recorders` becomes the **union**. The merge refuses a tree row that names no recorder and would be addressed under a different default | The live row pins `sha1:508588d9…` / `l3-29bd9cfd5b…`. Moving the pin re-derives `/t/**` addresses, which `ingest.nim:1683-1697` refuses. **The `--registry-seed`-before-ingest route would therefore refuse the first v6 publish** |
| R4 | The merge is written only while the stored registry is the one it was made from (a compare-and-set, five tries); beaten each time, the publish is refused before the switch | Two followers write one global object, and the per-chain lease does not cover it. Without this the second write silently reverts the first: a lost update, not a drop. It is not a lock, because a holder that was killed would stop the other chain until its own unit published again |
| R5 | A merged publish refuses whole-site keys (`idx/`, `index.html`, `sitemap*`, `robots.txt`, `404.html`, `assets/`, `_a/`) except those the render pack declares (§8.3). The comment at `publisher.nim:603-619` is rewritten | That comment's safety argument ("a tree that passes [the registry guard] is a whole-site tree by construction") stops being true once merging exists |

Two further rules:

- The drop guard runs again after the merge.
- A merged registry that is byte-identical to the stored one is not written.

**Also in this PR:** `publishChain` confirms uploads with `store.listMeta("")`
(`publisher.nim:536`), which lists the **whole bucket** (386,502 objects at the
2026-11-02 publish). Scope it to the prefixes it confirms.

## 3. Store-sourced captures: published, with provenance (decided 2026-12-16)

**The rule now:** a body from the TxFileStore is publishable exactly like one from the
node (Chain-Data-Ingestion §4.8, operator decision 2026-12-16). From 2026-12-02 until
then the site path withheld anything traceable only to the store, in three layers; the
**store-only gate is gone from all three**, and what each layer still checks is below.
The follower still records `bodySource` (`node` | `store`) on every row, and every
layer carries it through as provenance.

**The terms gate is an allow-list of cleared sources.** `CLEARED_BODY_SOURCES`
(`tools/chain/lib/refusal.mjs`) lists the node and the Aztec TxFileStore, each with the
decision that cleared it; a row with no `bodySource` is the node's (recorded before the
field existed). The delta publishes a row whose `bodySource` is any other value as
`withheld-no-terms`, keeping only what the block supplies, and lists it in the manifest's
`withheld`. A new source therefore publishes nothing until it is cleared and listed.

| layer | where | guarantee now |
|---|---|---|
| L1 | ingest publish script (infra, `services/blocktracer-ingest/default.nix`) | Every capture is archived, whatever its `bodySource`; the archived row keeps the field. `withheldFromPublication` is gone from the observation record |
| L2 | `site-publish.mjs delta` | Containers come only from the archive mirror, or from a sealed re-decided set's own directory (§5). A row is published as the follower recorded it, `bodySource` included, when that source is cleared; a row from any other source is published as `withheld-no-terms`. A history row sealed `withheld-no-terms` before the decision is published as `not-attempted` (`historic-range-not-replayed`) until a re-decided set replaces it |
| L3 | `site-publish.mjs audit`, before any write | Every `t/**` container and every traced overlay row of the chain in the **tree** must map to a transaction row in the follower's **own** `snapshot.json`, or in a sealed history the delta joined. Otherwise exit 65 and nothing is published. It still reads a different source from L2: the tree, against the inputs as they lie on disk |

**Proof before shipping:**

- fixture tests with three rows, `node`, `store` and unlabelled: all three now publish
  their trace and keep their `bodySource`, each with a falsifying mutation (re-adding
  the gate withholds the store row; dropping the field loses the provenance);
- L3 with a planted trace for a transaction neither the follower nor the history
  records, refused with exit 65, and its negative control;
- the infra deployment check (`tests/blocktracer-ingest-deployment.nix`) asserts, on both
  renderings of the drain, that no capture is skipped on `bodySource` and that `captured`
  is not filtered on it. It is a source-shape check; the end-to-end proof is the first
  deployed tick archiving the store-sourced captures the old gate left waiting;
- post-publish, `blocktracer_site_traces_total` must equal the captured count above
  the floor.

**History rows (§9).** For transactions before the follower started, the only body
that exists is the store's, and they are now replayed from it (§9.2).

## 4. Spec amendments

**Moved to the spec patch (§10).** v1's snippets are folded into it:

- §4.8/§8.2: the terms gate is enforced on the site path;
- §6.1: the lease sentence;
- §6b.3: one identity, two credential files, the reversal recorded;
- §6c: continuous flips are routine, and these stay human-gated: the opening
  cutover, a new slug, a pin change, generation reclamation, a release and signing.

## 5. First-publish migration: the v6 opening (revised for ruling B)

**Today:**

| slug | generation | network | head |
|---|---|---|---|
| `aztec` | `raztec00001` | v5 mainnet | 102,690 |
| `aztec-testnet` | `rtestnet0001` | v5 testnet | 99,092 |

**The ruling drops the v5 pages and requires the complete v6 history.** So the first
publish is not a follower tick. It is a **one-off, human-decided opening cutover** per
chain:

1. **Backfill** the history from v6 block 1 to the follower's first block (§9) into a
   sealed history snapshot.
2. **Build the opening generation:** history ∪ follower snapshot above
   `site.fromBlock`, filtered (§3), then a full ingest and a **full render** on
   the ingest host.
   - The ingest is NOT given `--render-layer entry-pages`. A root that declares its entry
     pages wants, in the tree that is validated, a page for every transaction, block and
     address of the chain. Every later delta inherits the declaration and holds only the
     pages that changed, so no tick's tree could pass its validation.
   - This is a one-off, run at low priority and throttled.
   - No staging is needed: the data is local.
3. **Rehearse** against `blocktracer-staging`, seeded with production's registry and
   pointers.
4. **Publish** under the lease, with the merge rules R1–R5. The pointer flips from the
   v5 generation to the v6 opening generation.
5. **Delete the v5 pages** from a reviewed deletion list (D10). It is generated from
   the v5 generation's own maps, not from listing the bucket:
   - `/<slug>/block/<v5 hash>` and `/<slug>/tx/<v5 hash>` (`/debug` too);
   - **every** v5 `/<slug>/blocks/from/H` and `/txs/from/H` that the v6 render does
     not rewrite. **Corrected 2026-12-16:** this said "H above the v6 head", on the
     assumption that v6 pages overwrite v5 ones below it. They do not: v5's block
     cursors are head-relative (head − 25k: 99,067 … 17 on testnet), v6's are aligned
     (P2), so no v5 cursor is a v6 cursor, and the transaction cursors depend on
     per-block counts in the same way;
   - v5-only address pages and segments. Protocol-contract addresses such as
     `0x…0003` survive the redeployment and are re-rendered. (Both v5 generations have
     an empty `maps.addr`, so there are none.)

   **Tool:** `tools/chain/v5-deletion-list.mjs` writes the list and deletes nothing.
   Block, transaction and debug pages come from the generation's height and txstate
   maps; block cursors come from the v5 rule; transaction cursors come from walking the
   served "older" links, which must happen **before the flip** (`--txs-cursors-out`, then
   `--txs-cursors` afterwards). Every key in the opening pack's `_pack/pages.txt`
   (`--keep`) is removed from the list, because those pages are overwritten. Measured on
   `rtestnet0001` with an empty `--keep`: 154,904 keys (99,092 block, 25,421 tx,
   25,421 debug, 3,963 block-list and 1,007 tx-list pages); a 25-key sample all 200.

   The v5 **data plane** (`d/<slug>/g/r…0001/**`, `t/**`) is kept and unreferenced;
   reclaiming it is a separate decision. The deletion is the third enumerated
   mechanism of Pipeline-Architecture §6.1, extended in the patch to cover "the
   rendered pages of a retired generation".
6. **Enable** `site.enable` for the chain, and incremental ticks take over.

**The hash index at the opening (decided 2026-12-16): rebuilt, not layered.** The
global hash index (`/idx/hash/…`, Search-And-Routing §5) still carries the v5
generation's entries for the slug, and the pages they resolve to are deleted in step 5.
A delta layer over them would answer prefix searches with v5 hashes whose pages are gone.
So the opening rewrites the index's base shards: every other chain's entries kept as
stored, this slug's replaced by the v6 generation's, and `meta.json` with no deltas for
this slug. **Tool:** `static-export --rebuild-hash-index <slug> --data <view>
--hash-store <mirror of the store's idx/hash/> --out <dir>`. It reads every stored entry
(the base and every delta layer) and refuses a shard the descriptor names but the mirror
lacks. It drops the slug's stored entries, adds the slug's entries from the same route
set the opening render uses, and writes through the release's own index writer. Every
key it wrote is listed in `<dir>/_hashidx/keys.txt`, to pass to `blocktracer-publish`'s
`--declared-globals` and `--overwrite-pages`. The base shards are overwritten, as a
release overwrites them. Tested in `client/tests/test_render_pack.nim`: the output is
byte-identical to a release over the same content, and the release's own index is
unchanged by the refactor.

**Do not use it, and do not make a whole-site release, on a site that a cache serves, until the
base shards have a directory of their own per rebuild.** Both write `/idx/hash/<format>/<prefix>.bin`
again under the same name, and the edge keeps those for a year, while the new `meta.json`, which
names no layers any more, arrives within seconds. A search would then read old base shards and
miss every entry that was only in a layer. Whoever has to do it anyway purges `/idx/hash/`
at the edge right after the publish. An ordinary tick never rewrites a base shard.

**Repair: the stored `idx/hash/meta.json` does not parse.** Every chain's tick then refuses
with `hash-index-base` and publishes nothing. Each chain's base mirror still holds the
descriptor of its own last publish, which names all of that chain's layers.

1. Pause the site ticks of all chains, and keep a copy of the damaged object.
2. Copy `base/idx/hash/meta.json` from the site state of two chains to `own.json` and
   `other.json`. This must print `true` (the same base index in both). If not, stop:
   ```
   jq -n '[inputs | del(.deltas, .versions[]?.deltas)] | .[0] == .[1]' own.json other.json
   ```
3. Take the second chain's layers from its own copy (`$c` is its slug). A third chain is
   joined to the result in the same way. With one chain, `own.json` is the result.
   ```
   jq -s --arg c "$OTHER_SLUG" '
     def from($x): .deltas = ((.deltas // [] | map(select(.chain != $c)))
                              + ($x.deltas // [] | map(select(.chain == $c))));
     .[1] as $o | .[0] | from($o)
     | if .versions then .versions |= map(.version as $v
         | from($o.versions[] | select(.version == $v))) else . end' own.json other.json > meta.json
   ```
4. With the site's store credential, write `meta.json` to `idx/hash/meta.json`, content type
   `application/json`, with the cache header that `cache_policy.nim` gives this key.
5. End the pauses. For each chain,
   `node tools/chain/search-served.mjs --origin <site> --chain <slug> --manifest <its last-manifest.json> --wait 90`
   must exit 0 with nothing in `missing`, and the report of
   the next tick that publishes must show `hash-index-base: pass`.

**Preconditions for step 2:**

- the `refusalName` fix (generic `Error` is not a name), which is not on `agents`;
- `site.fromBlock` = **the follower's first block**: 69,224 testnet, 60,302 mainnet, read
  from each `snapshot.json` on 2026-12-16. It is the seam: history is 1..fromBlock−1 (§9)
  and the follower supplies fromBlock onwards, so any later value leaves a hole that
  ruling B forbids and the delta refuses (§9.1);
- the follower's own holes filled before the step-2 render: testnet 75,210–75,211 and
  mainnet 73,248, each by `backfill-history.mjs` over those heights into its own sealed
  directory, passed to the delta as a further `--history`;
- **three read-only checks on the host:**
  - (a) one rollup identity in `snapshot.json` above the floor; the testnet instance
    read *mainnet* until 2026-11-13;
  - (b) every captured row there carries `recordedBy` (R3);
  - (c) `provenance.runtimeCommit` against the store's `l3-29bd9cfd5b`.

**The generic-`Error` rows (re-decided; amended 2026-12-16).** About 36.6k rows are
`runtime-refused` with a generic `Error`: 24,969 testnet and 11,184 mainnet decode errors
from runtime `238a3a5b`, plus 298 and 149 ENOENT path faults from `abd5aade` before infra
`293df42f`. The morning's decision published them as they stand; with the store cleared
they are **re-decided** instead (Chain-Data-Ingestion §6.2 ⑥). `ingest-range.mjs
--redecide` replays exactly those transactions on the current runtime (`abd5aade`), with
bodies from the store and prestate from the public node's
`getPublicDataWitness(parentBlock, …)`, and writes a **sealed re-decided set**. The site
delta (`--redecided DIR`) takes each of its rows in place of the follower's row for the
same transaction, and refuses the whole set if any row it would replace is not
`runtime-refused`. The follower's live `snapshot.json` is never rewritten. **Open first,
re-run after** (operator decision, 2026-12-16): until its set is joined, a row waiting for
re-decision (first in block, `runtime-refused`, a generic error class) is published by the
delta as `not-attempted`, with the re-decide run's own placeholder sentence, its old verdict
kept under `redecided.from`, and no top-level `refusal` or `detail`; the manifest counts
these rows as `awaitingRedecision`. A row whose runtime named its refusal keeps its verdict.
This needs no flag. Run: testnet first, after a measured concurrency trial.

**The trial, measured 2026-12-16 on the ingest host** (testnet, runtime `abd5aade`,
`--replay-rps 4`, with the host heavily loaded by other work):

| workers (CPU quota) | rows | wall | tx/min | median replay | upstream calls/s | 429s |
|---|---|---|---|---|---|---|
| 1 | 3 | 160 s | 1.1 | 50 s | 0.31 | 0 |
| 4 (400%) | 32 | 506 s | 3.8 | 77 s | 0.96 | 0 |
| 8 (800%) | 64 | 813 s | 4.7 | 102 s | 1.31 | 0 |

Each replay makes about 15–17 node calls and is CPU-bound (about one core for its whole
duration), so the public RPC is not the limit: 8 workers used 1.3 calls/s against the
~12 req/s budget. The host's CPU is: doubling the workers raised throughput by a quarter.
Of the 99 decode-error rows, 65 replayed, 15 are `private-only`, 16
`l1-to-l2-message-unseedable`, 2 `runtime-refused` (`NodeUnreachable`) and 1
`ModuleRefusedReplay`; none is a generic `Error`. 4 ENOENT rows: 1 replayed, 3
`private-only`. The followers' polling held its baseline (poll gap p50 73–79 s; longest
poll-or-heartbeat silence 89 s against 191 s in the six hours before), and
`BlockTracerIngestNotPolling` did not fire. **At the measured 4.7 tx/min the full batch is
about 90 h testnet (25,267 rows) and 40 h mainnet (11,333 rows)**, not the 37 h / 19 h
estimated from an uncontended median.

**Generation keys.** Because the v5 pages are dropped, generation-keys.md's
proposals 2–4 are **no longer a prerequisite** for the render. Its proposal 1, a
token derived from rollup identity, still conflicts with sealed maps; M1–M3 below
change what a generation costs. Identity belongs in `current.json.rollup`, and that
also strengthens the pointer CAS in §8.5. Proposed as a follow-up, not a blocker.

## 6. Order of landing

```
0. the specs: the spec change (§10)
1. blocktracer PR-1 → agents
     publisher: R1–R5, listMeta scoping, SIGTERM lease release, --pointer-cas
     site-publish.mjs (delta, audit) + `withheld-no-terms` (D3)
     refusalName generic-Error fix; follow-chain heartbeat (§7)
     backfill-history.mjs (§9)
2. blocktracer PR-2 → agents: DATA CONTRACT (needs Client SDK + conformance)
     M1 epoch-sharded height/blocks maps, carried forward by path
     M2 txstate and M4 address index no longer re-minted per generation
     I1 `blocktracer-chain-ingest --scope delta --base`
3. blocktracer PR-3 → agents: RENDER
     P1 head-independent block pages; P2 aligned list cursors
     S1 sitemap index + per-epoch sitemaps; S2 hash-index delta layer
     static_export --routes-affected-by, routesAffectedBy, full-render diff test
4. promotions agents → dev → live. The runtime-pin promotion
   (agents-to-dev-2026-11-29) does not wait for any of this
5. operator: provision the site token by hand (terraform cannot mint it yet)
   infra PR → live: site unit + controls, atomic textfile, alert changes (§7), flake bump
6. deploy; run the history backfill on the host (§9); rehearse the opening on staging
7. OPENING CUTOVER per chain (human): publish, delete v5 pages (D10). testnet first
8. site.enable → incremental ticks. aztec after one verified testnet cycle
```

**The opening cutover (step 7) needs only PR-1**, plus the old full render path for
its one-off render. PR-2 and PR-3 are what make step 8 take minutes instead of hours
(§8). Without them a tick re-mints O(chain) objects, which is not viable at any useful
cadence.

## 7. The two alerts: what they measure, why they fired, what to do

The OBS-AREQ7 budget is **3 critical and 10 warning episodes per week**. Both alerts
exceeded it over the two weeks measured, from the alert history and the metrics.

### BlockTracerIngestNotPolling (critical): fix the measurement; keep it critical

**It measures** the age of the newest `"event":"poll"` line: `> 600 s for 10 m`.

**What fired:**

- **A state-directory outage:** two long episodes. These are true positives, split in
  two by one missing sample.
- **Many short flaps,** on both chains.
  - These are real poll gaps of 20–40 minutes.
  - The cause: `follow-chain.mjs:538` writes `poll` **once per loop iteration,
    before** the serial replay and the block backfill. A long tick looks like a
    dead follower.

**Do:**

- Follow-chain emits `heartbeat` events, one per replayed candidate and one per 100
  backfilled blocks.
- The collector exports the newest of `poll` and `heartbeat` as
  `…_last_activity_timestamp_seconds`, and the rule reads that.
- Keep it critical: tuning past ~20 minutes would eat the 30-minute replay window.
- Before the fix lands, attribute the remaining mainnet gaps from `follow.jsonl`.

### BlockTracerIngestCaptureBacklog (warning): it measures the wrong thing; replace it

**It measures** `observed − publish markers > 0 for 30 m` (`default.nix:982-985`).
Three defects stack:

1. **It counts every terminal non-capture**: refused, pruned, not-first-in-block,
   private-only and withheld rows. On a healthy follower it therefore only grows, and
   the measured count never went down.
2. **Stopped publish timers write no markers.**
3. **The episodes are an artifact.** Every boundary is a single missing sample, each
   followed by a pending restart, while `up` stayed 1. The
   collector writes with `install` straight onto the `.prom` file
   (`default.nix:1014`), so a scrape can catch it absent or partial.

**Do:**

- Redefine the backlog as "in the replay window with no outcome yet".
- Add `blocktracer_site_unpublished_captures` and a **`BlockTracerSitePublishStale`**
  warning: no successful site tick for 3 × `site.intervalSeconds` while that count is
  above 0. It covers both pack and pointer failures.
- Write the textfile to a temp file in the same directory, then `mv -f`.
- A tick that ends unchanged because the delta is `heldBelowPublished` does not count as a
  successful site tick for that alert: it leaves the last-publish time as it was. It sets
  `blocktracer_site_held_below_published` to 1, and every tick that is not held sets it
  back to 0. The two heights are never labels (a label per block would be a new series per
  block): they are the values of gauges of their own, or appear only in the report.

## 8. Rendering: from hours to minutes (ruling A; replaces D2)

### 8.1 What render-over-live does now, and where the time goes

`publish-r2.yml` with `render-over-live: true` runs three phases. **Each one is
O(everything).**

| phase | what it does | measured |
|---|---|---|
| **stage** | `aws s3 sync` of the **whole bucket's data plane** to the runner: 882,642 objects, 14 GB, mean under 17 KB | **79 min**; 240 min in another run; 3.2 h before a 503 in a third. Latency-bound: 39.5 objects/s at the CLI's default 10 concurrent requests, ~250 ms each (`publish-r2.yml:470-530`) |
| **render** | `static_export.nim` enumerates **every route of every chain** (`ssr.staticRoutes`: both list cursors walked to exhaustion, one `readBlockDetail` per block, one segment listing per address), then renders each one | **97 min** for 288,046–357,000 pages. Enumeration alone ran 106+ min in another run before the ceiling (`ssr.nim:828-850`) |
| **upload** | `blocktracer-publish --refresh` over the whole tree: 386,502 objects | **still running after 5 h** |

**Is it a full re-render of every page? Yes,** with no notion of a delta. **Do the
sealed maps cause the render-over-live time? No.** They are about 20 MB per chain of
the 14 GB staged. They are the **per-publish** cost: every continuous publish mints a
new generation, and a generation holds all of these:

| object, per generation (live v5) | `aztec-testnet` (99,092 blocks, 25,421 txs) | `aztec` (102,690 blocks) |
|---|---|---|
| `height/0.json` (one epoch: the whole chain) | 8.2 MB | 8.5 MB |
| `blocks/0.json` | 7.3 MB | 7.6 MB |
| `root.json` (lists **every** txstate path) | 3.2 MB | 7.1 MB |
| `txstate/**` (**one object per transaction**, 157 B each) | 25,421 objects | — |

The client SDK computes the txstate path from the **current generation**
(`entities.nim:247`). So every generation must re-PUT every transaction's txstate.

At v6 mainnet's projected size with history (§9: ~74k blocks, ~95k txs), one publish
is ~23 MB of maps plus ~95k PUTs. At a 15-minute cadence that is ~9M PUTs a day, about
$41 a day per chain at R2's list price, before any render.

### 8.2 What one new block can change: the dependency set

Read from the page code. These are the routes a delta ΔB (new blocks), ΔT (new txs)
and ΔF (blocks newly finalized) can change:

| route | changes when | today | after the fix |
|---|---|---|---|
| `/<slug>/block/<h>`, `/<slug>/tx/<t>`, `/<slug>/tx/<t>/debug` for h ∈ ΔB, t ∈ ΔT | new | — | rendered once |
| **every** `/<slug>/block/<h>` | **every publish**: the page prints `"Height X of <head>"` and the generation token (`blockview.nim:40-80`) | O(chain) | **P1:** drop head and generation from the page. The page then changes only on finality (ΔF) and on gaining its child link (the previous head only) |
| the pages of a block that replaced another at its height, of the block below it, and of the replaced block; their transactions; the list pages they fall in | the block at that height, found by comparing the height maps of the previous and the new generation | — | O(replaced blocks); none in most publishes. A new head below the published one is refused |
| **every** route of the chain | the root states another `artifactSchemaVersion` than the root before it: every trace address moved | O(chain) | once for each new version |
| `/<slug>/tx/<t>` for t in a ΔF block | its finality badge | — | ΔF's transactions |
| `/<slug>/blocks/from/H`, `/<slug>/txs/from/H` | **the whole cursor chain re-anchors** unless the head moves by a multiple of 25: page 1 is head…head-24, so its `nextFrom` moves with the head (`reader.nim:785-806`) | O(chain/25) | **P2: aligned cursors.** Page 1 is head…the next multiple of 25, and every `from/H` page has H ≡ 24 (mod 25), so its content is fixed. Per publish: page 1 plus at most ⌈ΔB/25⌉ newly sealed pages |
| `/<slug>`, `/<slug>/blocks`, `/<slug>/txs`, `/`, `/chains`, `/about` | head, counts, reach and summary figures | 6 pages | 6 pages, **and** `/`, `/chains` need the *other* chains' summaries (§8.3) |
| `/<slug>/address/<a>` (+ `/code`, and each segment page the publish adds or whose content changes) for a touched by ΔT | address history | per address | per address touched |
| `sitemap.xml` | **one global object: 288,187 URLs, 37 MB**, which is also nearly 6× the protocol's 50,000-URL limit per file | 1 × 37 MB | **S1:** a sitemap index plus per-chain, per-epoch sitemaps. Sealed epochs are immutable; per publish the open epoch's file and the index change |
| `idx/hash/**` (global hash search) | new hashes; shards are version-addressed and immutable (Search-And-Routing §5) | full rebuild | **S2:** a delta layer. `idx/hash/meta.json` lists the base version plus the layers, and `searchboot` reads both. Each publish takes its chain's smaller layers into its own, so a few layers stay (`addIndexLayer`). A layer's directory is named by its content, so no stored part is rewritten |

**The predicted set is proven, not trusted.** A new test renders **all** routes for a
fixture generation G and for G+1 (G plus some blocks, txs and a finality move) and
diffs the bytes. It then asserts:

- every route that changed or appeared is in `routesAffectedBy(Δ)`;
- every route in `routesAffectedBy(Δ)` exists.

The test runs in CI on fixtures. A weekly full render on production data repeats it
as a drift audit. This is the gate that makes "old pages stay the same" a measured
property, which the operator's sentence requires.

### 8.3 Can `static_export.nim` render a subset? Yes, with three additions

`renderRoute(root, path)` is per route and pure over a `DataRoot`
(`static_export.nim:1008`). Only the driver is whole-site. The three additions:

1. **`--routes-affected-by <manifest>`.** Skip `staticRoutes` and render exactly
   `ssr.routesAffectedBy(Δ)`, the function from §8.2, which lives beside
   `staticRoutes` so the two cannot drift. Write no global file except those the pack
   declares (open-epoch sitemap, index, hash-index delta).
2. **A local `DataRoot` with no staging.** It is this chain's delta tree, plus the
   chain's sealed objects that the pages read: map shards, block and tx facts for
   neighbours and the previous head. These come from a host-local cache of what this
   unit already published, since it is the only writer.
3. **Peer summaries.** `/` and `/chains` read every chain. The unit keeps
   `$STATE/site/peers/<chain>/{current,root,summary}` for the other chains, re-fetched
   only when that chain's `current.json` ETag changes. Generations are immutable, so
   this is a cache, not a mirror.

**The pack per tick, estimated** for mainnet at today's rate (~1,994 blocks and
~2,550 txs a day), every 15 minutes:

| | count |
|---|---|
| ΔB | ~21 blocks |
| ΔT | ~27 transactions |
| new pages | ~75 |
| finality re-renders | ~37 blocks plus their transactions |
| list and overview pages | ~10 |
| touched addresses | not measured (D-open) |
| map shards, sitemap, hash delta, root, pointer | ~8 objects |
| **total** | **~250–400 objects, under 2 MB** |

At the measured 39.5 objects/s that is **~10 s of upload**. Render and delta ingest
are seconds at the full export's measured ~49 pages/s. **Publish-to-visible latency
becomes the timer interval plus under a minute.** With PR-2/3 in, the interval can
drop to 300 s.

### 8.4 The sealed maps: shard and append, keep them sealed

| | change | contract impact |
|---|---|---|
| **M1** | `height/<e>.json` and `blocks/<e>.json` per **epoch of 1,000 blocks** (~85 KB each). A sealed epoch is immutable, and a new generation's `root.json` lists it **by its original path**, which may sit under an earlier generation's prefix | **None for readers**: `blockRefsNewestFirst` already iterates `root.maps.height` (`entities.nim:156`). **To verify:** that `blocktracer-validate` and conformance accept a cross-generation path |
| **M2** | txstate stops being re-minted. Either finalized transactions' txstate moves to a generation-independent key, or it moves into per-epoch shards listed in `root.maps.txstate` | **Client SDK + conformance** (`entities.nim:247` builds the path from the generation) |
| **M3** | `root.json` lists shards, not ~95k paths | follows from M2 |
| **M4** | the address index (`addressIndexPath(chain, gen, address)`) is gen-scoped in the same way | same as M2 |
| **I1** | `blocktracer-chain-ingest --scope delta --base <last root>` writes content for Δ plus the open epoch's shards, and nothing else | Without it each tick rewrites the whole local tree, ~1M files at v6 size, on the ingest host |

A generation therefore still changes exactly when content changes, and a publish now
costs O(Δ + one epoch).

**A trace record that changes** costs O(1) objects too. `/d/<slug>/ts/<v>/**` is immutable, so a
row decided again (its trace was made, or withdrawn) gets a record under a version of its own,
which the transaction's state entry names (`traceVersion`, Static-Site-Architecture §2.3b). The
layer's version, which the root names, does not move. The render pack compares the records and
writes the changed transactions' pages again.
A full ingest has no base and starts at version 1 again, so it must not be published over a
chain whose store holds that version with other records.

### 8.5 How a render never rolls the pointer back

1. **One writer per slug.**
   - The site unit holds `_leases/<slug>.lock` for the whole tick.
   - CI's full render takes the same lease and **never flips** a follower-owned
     slug's pointer: for those slugs it publishes with `--halt-before-pointer` (and
     that must be verified to leave the registry alone too).
2. **The pointer is a compare-and-set.**
   - At tick start the unit reads `current.json` and its ETag, and refuses unless the
     stored generation is the one its `--base` came from.
   - The flip is `put-object --if-match <ETag>`, which is the primitive the ingest
     lease already uses on R2 (`default.nix:432,463`).
   - Anyone else's flip in between makes this tick fail, not overwrite.
3. **Mutable pages carry their head** (`<meta name="bt-head" content="<slug>:<H>">`).
   Before overwriting one of the ~10 list and overview pages, the uploader reads the
   stored copy and **skips** it if the stored head is above the pack's. A stale CI
   render can therefore never replace a newer `/blocks`.
4. **Order:**
   1. immutable content: data, new pages, sealed shards;
   2. the pointer (CAS);
   3. mutable pages (guarded).

   An abort at any point leaves either unreferenced content or a pointer ahead of
   its listings. The next tick re-renders the listings.
5. **Client releases.** The follower renders with the client in the blocktracer
   revision infra pins. A client change is promotion → infra bump (the follower now
   renders new pages with the new client) → a CI full re-render under the lease to
   bring old pages along. `/_a/<hash>.css` is content-addressed and retained, so
   mixed-version pages each load their own stylesheet.

### 8.6 Finality (D9)

Aztec's finalized height lags the tip by **37 blocks on mainnet and 127 on testnet**
(measured 2026-12-02). That is ~27 min and ~81 min at the measured block times.

- **Publishing only finalized blocks** would remove the finality re-renders, but adds
  that lag, which breaks "minutes" on testnet.
- **Recommendation:** publish to the tip, and re-render ΔF (bounded by the window).
  A block pruned before finality keeps its hash-keyed page, re-rendered once as
  orphaned.

## 9. The v6 history backfill (ruling B)

### 9.1 Where each chain starts, measured

| | mainnet `aztec` | testnet `aztec-testnet` |
|---|---|---|
| rollup (`node_getNodeInfo`, node 6.1.0) | `0xe37a2663…` / 2070860440 | `0x1f435a7f…` / 679261766 |
| block 1 | **2026-10-26 09:52:35Z**, after the 08:00 UTC canonical floor | **2026-10-22 13:24:12Z**, the current rollup's genesis after the rc.3 reset |
| tip / finalized, 2026-12-02 ~12:30Z | 73,991 / 73,954 | 92,090 / 91,963 |
| block rate | ~1,994/day (43 s) | ~2,248/day (38 s) |

**Measured 2026-12-16** from each follower's `snapshot.json`: the first blocks are
**69,224** (testnet) and **60,302** (mainnet), so the history ranges are 1..69,223 and
1..60,301. The followers' own ranges have holes, testnet 75,210–75,211 and mainnet
73,248, which a sealed backfill of those heights fills (below).

A node only serves its canonical rollup's blocks. So **v6 history is heights
1..(follower's first block − 1)**, and the backfill asserts the rollup identity at
its first and last block. The follower's first blocks are not measured here: read
them from each `snapshot.json` (expected ~49k testnet, ~62k mainnet, from the start
dates). The estimates below take the whole range 1..tip, as the upper bound.

### 9.2 What each historic transaction becomes (amended 2026-12-16)

The bodies are pruned from the node, but the store holds them and may now be
published from (§3), so **a first-in-block historic transaction is replayed** from the
store's body against the node's state at its parent block, as the follower replays
one. The backfill and the replay are two passes: `backfill-history.mjs` lists and
seals, and `ingest-range.mjs --redecide` over the sealed history writes a re-decided
set (§5).

| condition | after the backfill | after the re-decide |
|---|---|---|
| index > 0 | `not-first-in-block` (`transaction-index-is-not-zero`) | unchanged |
| index 0, body in the TxFileStore (one HEAD) | `not-attempted` (`historic-range-not-replayed`). A history sealed before the decision says `withheld-no-terms` (`node-pruned-store-has-no-terms`); the delta publishes it as `not-attempted` | **a trace** (`replayed` / `divergent`), or the member the replay names (`runtime-refused`, `artifact-unresolvable`, …); `prestate-unavailable` if the node does not serve the parent block's state |
| index 0, store does not hold it | `body-unavailable` (`node-pruned-and-store-does-not-hold-it`) | unchanged |
| store unreachable | `body-source-unreachable` | asked again |

**How far back the public node answers prestate, measured 2026-12-16 from a development host.**
`node_getPublicDataWitness(h, 0x1)` answers at **every height back to block 1 on both
chains** (`aztec-testnet.drpc.org`, tip 115,912; `aztec.drpc.org`, tip 92,932):
heights 1, 2, 3, 100, 5,000, 20,000, 40,000 and 60,000 each answered, the answer
changes with the height (so the height is honoured, not ignored), 8 repeats at one
height agree byte for byte, and a height past the tip is refused (`Unknown block`,
code 26). So **no historic first-in-block row is `prestate-unavailable` by depth**:
the whole of history 1..69,223 testnet and 1..60,301 mainnet is replayable, subject to
the replay itself. The member is still assigned per row, from what the replay meets.

**Replayed, not only probed.** `ingest-range.mjs --redecide --select history-undecided`
over a sealed 4-row sample per chain (store bodies, the public node, runtime `abd5aade`):
testnet blocks 158, 4,950, 9,788 and 27,494 all replayed with every effect matched,
reading prestate at 157, 4,949, 9,787 and 27,493; mainnet blocks 5,015, 20,011 and
58,000 replayed the same way, and 40,000 is `runtime-refused` (`HydrationDidNotConverge`,
a member the mainnet follower also records), not a depth limit.

The block fields (hash, parent, transactions, revert code, fee) come from
`node_getBlock`, which is archival and never pruned.

**Tool: `backfill-history.mjs`, the successor to `backfill-blocks.mjs`.** It keeps
that tool's two rules:

- never touch an existing row;
- checkpoint every 100 blocks.

It adds:

- the identity assertion;
- the store HEAD;
- the members above;
- a coverage ledger;
- 4-way concurrency with adaptive backoff on 429;
- a **separate, sealed history snapshot** (`site.historySnapshot`).

The history must not be merged into the follower's live `snapshot.json`, which is
rewritten in full on every catch (10.6 MB today; over 100 MB with history). The site
delta joins the two, and refuses on an identity mismatch or a broken seam:
`parent(first follower block)` must equal `hash(last history block)`. Precisely, as
`assertContiguous` in `site-publish.mjs` checks it: the published range has every height
from its lowest block to its head, and each block's `parentArchiveRoot` is the
`archiveRoot` of the block below. That one rule covers the seam, a hole on either side and
a spliced fork. `--history` repeats: the history below the follower, then a sealed backfill
of each hole in the follower's own range, never an edit to its live snapshot.

### 9.3 Size, time and cost

**Measured inputs:**

- a 200-block even sample per chain;
- 30 sequential calls per endpoint;
- the live v5 objects as the per-page size model.

| | mainnet | testnet |
|---|---|---|
| blocks (1..tip) | 73,991 | 92,090 |
| tx per block (sample) / blocks with ≥1 tx | 1.28 / 60% (max 9) | 0.70 / 64% (max 3) |
| **transactions, estimated** (arrivals are bursty, so ±30%) | **~94,700** | **~64,500** |
| RPC calls (`node_getBlock` header for every block; the full call only when mana > 0) | ~118k | ~151k |
| RPC latency, sequential | 252 ms | 187 ms |
| **RPC time**, at 4-way (the sample ran 4-way with 0 errors) | **~2.1 h** (8.3 h sequential) | **~2.0 h** (7.8 h sequential) |
| RPC transfer | ~0.7 GB (9.3 KB/block) | ~0.4 GB (4.0 KB/block) |
| TxFileStore HEADs (index-0 transactions) | ~44k | ~59k |
| RPC cost | public drpc endpoint, no key, no paid tier: ~270k calls in total at ≤ 4 in flight. **No paid credits** | |
| site objects (block: page 6.5 KB + object 0.24 KB; tx: page 8.4 + debug 5.9 + facts 1.05 + txstate 0.16 KB; list pages every 25 blocks at ~16 KB) | **~580k objects, ~2.1 GB** | **~480k objects, ~1.75 GB** |
| one-off render at the measured ~49 pages/s, on the host, no staging | ~85 min | ~70 min |
| upload at the measured 39.5 objects/s (32-way untested) | ~4.1 h | ~3.4 h |
| R2, at list price | ~1.06M PUTs ≈ $4.8 one-off; ~3.9 GB ≈ $0.06/month | |

**Not measured:** address pages (the v5 root's `maps.addr` is empty, so there is no
model) and per-transaction overlay objects. Both add to the object count, not the
order of magnitude. Steady state afterwards is ~2,000–2,250 blocks and ~1,570–2,550
transactions a day per chain, carried by the §8 ticks.

## 10. Spec text (ruling C)

**Landed 2026-12-03** as spec commit `2c358d097`. Landing it moved
Deployment-And-Operations line numbers, so it also re-points three citations in the
Chain-Expansion plan.

**No existing spec owns the operated pipeline end to end.** Pipeline-Architecture
owns the abstract stages ①–③, and each operated piece has a natural owner. So the
patch **extends the owners**. Chain-Data-Ingestion §6.2 is the single end-to-end
description, and it links to each owner's normative rules:

| file | change |
|---|---|
| `Chain-Data-Ingestion.md` | **new §6.2 "The continuous pipeline, as operated":** follower (poll, replay, closed refusal set, heartbeat), ingest archive and its purpose, site publish unit, render pack, history backfill, alerts and their meaning, operator controls. Plus §4.8 and §8.2 notes and the §6.1 lease sentence |
| `Publishing-And-Caching.md` | **new §2.5 "The continuous site publisher":** lease and own-lease recovery, registry merge R1–R5, delta generation, pointer CAS, guarded mutable pages. §2.4 cadence gets a pointer to it |
| `Rendering-And-Delivery.md` | **new §4.4 "Incremental pre-render":** the dependency set, page invariants (head-independent pages, aligned cursors), the pack, the full-render diff gate, the release coupling, sitemap sharding |
| `Static-Site-Architecture.md` | §2.1 note: epoch-sharded maps carried forward by path; txstate and the address index not re-minted per generation |
| `Pipeline-Architecture.md` | §6 and §6.1: listing pages are enumerated mutable references; the third deletion mechanism covers a retired generation's rendered pages |
| `Deployment-And-Operations.md` | §6b.3 and §6c amendments (from v1) |

**Sections it supersedes:**

| superseded | by |
|---|---|
| Chain-Data-Ingestion §6.1, last sentence ("separate from the site publisher's lease and credentials") | §6.1 as amended + §6.2 |
| Deployment-And-Operations §6b.3, the two-identity separation as applied to Aztec, and `blocktracer-prod/main.tf:197-199`'s "two tokens … revoking one must not stop the other" | §6b.3 as amended (one identity, two credential files) |
| Deployment-And-Operations §6c's "production … human-gated" for continuous `current.json` flips of a promoted chain | §6c as amended |
| `publish-r2.yml` header: "a publish flips `current.json` … with a human", for follower-owned slugs | §6c as amended; CI keeps the rule for its own slugs |
| Pipeline-Architecture §6, "the only objects that change are a small, enumerated set of pointers", which is silent on rendered list pages | §6 as amended |
| Static-Site-Architecture §2.1's single-epoch maps in practice (`height/0.json` only) | §2.1 note (M1) |
| generation-keys.md proposals 2–4 as a prerequisite to the render | §5 of this study (v5 pages are dropped) |
| v1 of this study's D2 and §4 snippets | §8 and the patch |

## Decisions for the reviewer

| | question | recommendation |
|---|---|---|
| D1 | read gated containers back from the ingest bucket | **accepted** |
| D3 | `withheld-no-terms` as a twelfth refusal member, also for history | **accepted** (extended to §9). **Amended 2026-12-16:** the member stays in the closed set, but no Aztec row is published under it: the store is cleared (§3), and history rows sealed with it publish as `not-attempted` until re-decided (§9.2) |
| D4 | durable timer stops (`enable = false`, not `systemctl stop`) | **accepted** |
| D5 | `site.fromBlock` = the follower's first block (69,224 testnet, 60,302 mainnet), pinned by hand. **Amended 2026-12-16:** v1 said "the first post-deploy poll", which predates ruling B; with history 1..first−1 (§9) the seam is the follower's first block | **accepted** |
| D6 | P1 and P2: head-independent block pages and aligned list cursors (client change) | yes. Without them every tick re-renders O(chain) pages |
| D7 | M2 and M4: txstate and the address index carried forward instead of re-minted (data-contract change) | yes. Without it every tick re-PUTs O(transactions) objects |
| D8 | S1 and S2: sitemap index and hash-index delta layer | yes. S1 also fixes a live protocol violation |
| D9 | publish to the tip and re-render on finality, vs publish finalized only | publish to the tip |
| D10 | v5 pages deleted from a list generated from the v5 maps, reviewed by a human once, at the opening cutover | yes. v5 data objects are kept, unreferenced |
| D-open | address-page volume (history and per tick) | measure in the staging rehearsal |
