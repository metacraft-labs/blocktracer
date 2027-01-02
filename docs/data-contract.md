# The BlockTracer Data Contract — in-repo representation (M5b)

This document records **how** this repository encodes the versioned data contract
and **why**. The authoritative *definitions* live in the private BlockTracer specifications; this file
does not restate them, per the milestone-hygiene rule that a milestone references
specs rather than acts as one.

- Static-tree schema: the static-site architecture specification,
  §2 (object tree), §2.3 (the normative transaction schema), §2.3a (trace
  availability), §2.3b (the four-layer split), §2.9 (the Object-Class Registry).
- Trace-manifest schema: the trace-artifact specification,
  §3 (layout), §4 (manifest).
- The seam itself: the data-contract specification.

## The single contract version

One identifier, `ContractVersion = 1` (`src/blocktracer/contract/version.nim`),
governed by the additive-only schema rule. It is carried by:

- the static tree in **`root.json`** → field `contractVersion`, and
- every trace **`manifest.json`** → field `schema`.

The validator and (eventually) the site-generator **refuse** a version they do not
support rather than misreading it. `ArtifactSchemaVersion` is a separate, narrower
version that feeds only the `traceArtifactId` derivation (Trace-Artifacts §2.1).

## The representation chosen: typed Nim structs + an independent validator

We encode the contract as **concrete Nim object types**
(`src/blocktracer/contract/model.nim`), and separately ship a **structural
conformance validator** (`src/blocktracer/validator.nim`) that checks raw JSON.

Why this, and not (say) JSON Schema alongside the types:

1. **One source of truth.** The Object-Class Registry (Static-Site-Architecture
   §2.9) exists precisely because *restatements drift*. A second machine schema
   would be a second source of truth to keep in lock-step. Nim object **variants**
   are the natural, exact encoding of the spec's discriminated unions — "flatten a
   natively-meaningful fact and you fail here" becomes a type error.
2. **House language.** The ecosystem is Nim (isonim, codetracer-nim, the
   recorders); both the demo producer (M5c) and the real producer (M6/M7/M10) are
   Nim. A typed representation is directly reusable by both.
3. **Producer-independence is provable.** The validator reads **raw JSON**, so it
   does not require a tree to have passed through these types. The test suite
   validates BOTH a demo-generated Aztec tree AND a hand-built EVM tree with
   different discriminated-union values through the same validator with no
   producer-specific branch — which is the whole of what "the contract names no
   producer" means.

The trade-off: consumers in other languages do not get a ready-made JSON Schema.
If a non-Nim consumer appears, generating JSON Schema *from* these types (one
direction, one source) is the additive way to add it without a second truth.

## What the validator checks

`validateTree(root)` walks from each chain's `current.json` and asserts:

- `root.json` / `manifest.json` carry the supported contract version;
- the discriminated-union transaction schema — every union carries its `kind`
  (§2.3);
- `availability: absent` / `unsupported` carry a **reason**, never a failed fetch
  (§2.3a);
- the **four-layer split** — immutable `TransactionFacts` must NOT carry
  `trace` / `validation` / `finality` / `canonical` (§2.3b);
- generation-root and index shape (§2);
- manifest fields, `container.bytes` == real file size, `container.hash` matches
  the bytes, and the **derived** `traceArtifactId` matches the artifact's path
  (§4, §2.1);
- **walkability** — every reference reachable from `current.json` resolves; a
  dangling reference is an error.
- **the tree's files as an uploader sees them**: a symbolic link anywhere in the tree
  is refused (the publisher uploads regular files and skips a link, so the walk does
  not follow one); an HTML file other than an `index.html` and the root
  `404.html` is refused, and `404.html` carries no island; of a static host's control
  files at the root (`_headers`, `_redirects`, `_routes.json`, `_worker.js`), only
  `_headers` is accepted, and only as rules that name a file the tree
  holds, in printable ASCII with no encoded character, and set `Content-Encoding` to an encoding this build implements, or
  `Cache-Control` to exactly the value the cache policy gives that key;
- the **optional render + `/idx/**` layers** the generation root enumerates: when
  `root.render` is present, every walked entity has an HTML entry page whose inlined
  `#bt-data` matches the `/d` data plane and whose robots policy is correct; when
  `root.idx` is present, every walked hash resolves in the global hash index and the
  name shards decode, place their terms correctly and carry provenance (§ D4–D6).

**Scope.** The validator's verdict covers exactly the checks listed above: the data
plane reached from each chain's `current.json`, every published `/src` bundle, the
entry pages those checks name, and the tree's files as listed. It does not judge a
data-plane object that nothing it walks reaches, nor an `index.html` at a path no walked
entity has, nor the content of a non-HTML asset
(a script, a style sheet, an image) beyond the file rules above. Data read from
`--pointer-targets` is judged as it stood when it was staged, not as it is served
later. A claim that a deploy path validated its upload states it in these terms, as
the checks above, and not as "every file".

The `traceArtifactId` is *derived* (not stored in the overlay), exactly as the
browser derives it: `H(executionInputId ‖ recorder ‖ profile ‖ traceSchema ‖
displayDecisionId)`. `executionInputId` comes from the immutable facts
(`executions[].executionInputId`), the profile and `traceSchema` from
`/registry/chains.v1.json`, and `displayDecisionId` from the
`/src/{chain}/{codeHash}/current.json` pointers of the code hashes the transaction
lists — so the validator finds each artifact with **no lookup**, the same property
the client relies on.

### The accepted-generations record

`d/<chain>/accepted.json` lists, per chain, the generations that validated in full,
and the rule set each was validated under. It sits beside `current.json`: it is
per-chain state about that chain's generations, it is under `d/`, which every reader
and every staged copy of the live data already carries, and it is outside
`g/<gen>/`, which holds a generation's immutable objects.

```json
{ "format": "blocktracer/accepted-generations/v1", "chain": "<chain>",
  "entries": [ { "generation": "<gen>", "artifactSchemaVersion": 3,
                 "rootSha256": "sha256:<hex>",
                 "validatedUnder": "blocktracer/validation-rules/tree-v1",
                 "prev": "sha256:<hex>" } ] }
```

`rootSha256` is SHA-256 over the exact published bytes of
`d/<chain>/g/<gen>/root.json`. It binds the root's bytes only: the root carries no
digests of the maps and objects below it, so an object under an accepted root that is
changed later is not detected by the record. `validatedUnder` names the validator's
rule set (`ValidationRules` in `src/blocktracer/contract/accepted.nim`). `tree-v1` is
the data-plane walk of the generation the chain pointer names: its root, every map and
every object they reach, and the chain's published source bundles. It does not include
rules that judge an entry page against the data plane, so an entry made under it says
nothing about the pages rendered from that generation. The checks of an uploaded
tree's own files judge an upload, not a generation, and are not part of it either. A
validator with more rules names a new rule set, and can tell the entries made without
them. The entries form a hash chain (`src/blocktracer/contract/accepted.nim`):

```
genesis(chain) = "sha256:" ‖ hex(SHA-256("blocktracer/accepted-generations/v1\n" ‖ chain ‖ "\n"))
entryHash(e)   = "sha256:" ‖ hex(SHA-256("blocktracer/accepted-entry/v1\n" ‖ chain ‖ "\n" ‖
                   e.generation ‖ "\n" ‖ e.artifactSchemaVersion ‖ "\n" ‖ e.rootSha256 ‖ "\n" ‖
                   e.validatedUnder ‖ "\n" ‖ e.prev ‖ "\n"))
```

The first entry's `prev` is `genesis(chain)`, each later one's is the previous entry's
hash, and the head is the last entry's hash. `current.json` records the head as
`acceptedHead`. The validator recomputes the chain and refuses a record whose links do
not hold (an entry changed, removed or reordered), an `acceptedHead` that is no entry's
hash (a truncated record, or a head from another record), a record with no
`acceptedHead` or an `acceptedHead` with no record, a listed root that is missing,
hashes differently or declares another schema version, a listed schema below the
floor (the `artifactSchemaVersion` the client derives trace addresses under), and an
entry made under a rule set it does not know. It does not judge pages against the
record.

Only the publisher writes the record, through one append-only writer
(`publisher.appendAccepted`): it reads the stored record, requires it to be an exact
prefix of what it writes and to still hold the head the stored `current.json`
records (so a record cut back to an older prefix is refused, not extended), and
writes by compare-and-set. An entry is judged by the same rule before it is written
and when the validator reads it (`accepted.entryWhyNot`), so the writer never appends
one the validator would refuse. It appends a generation only
on the validator's receipt for it (`blocktracer-validate PATH --receipt FILE`, written
only on exit 0, naming each chain's validated generation, its root digest, its schema
version and the rule set), passed as `blocktracer-publish --accept-receipt FILE`, and
only when the receipt's digest is the digest of the root it publishes. A tree that
carries an `accepted.json` of its own is refused: the record is never content. (The
Cloudflare Pages upload does not go through the publisher; its tree is built from the
commit by the site package, which writes no record.) The pointer records only the head
the run established; an `acceptedHead` in the tree's own `current.json` is not passed
through. The write order is: every content object, then the record's new entry, then
the deploy-time checks of the served tree, then `current.json` naming the new
generation and the record's head. A publish that those checks refuse leaves its
generation in the record: the entry says the generation passed validation, and it
did. A publish that stops
between the last two leaves the record one entry ahead of the pointer's head; the
validator accepts that state, and the next run's append of the same generation
changes nothing. A publish without a receipt appends nothing and carries the stored
head into its flip.

The receipt is a file the validate step writes and the publish step reads in the
same CI job; it is not signed. That an entry was made "on a passing receipt" is
therefore the CI procedure's guarantee, not a cryptographic one: whoever holds the
store's write credential can write a record.

### Bootstrapping the accepted-generations record

A store published before the record existed holds generations that nothing has
accepted, and the publisher does not write the first record of such a chain: a
receipt for it appends nothing until the bootstrap has run.
`blocktracer-accept-generations` writes the first entry, once:

0. **Obtain a local snapshot of the store.** The plan reads a directory, never the
   store. Either:

   - with a credential that can only READ the bucket, copy the whole bucket except
     its `_leases/` prefix into a local directory, for example
     `aws s3 sync "s3://<bucket>" "<snapshot>" --exclude '_leases/*' --endpoint-url <endpoint>`.
     The pages are needed too: a generation whose root declares a render layer is
     validated with its entry pages;
   - or, for `--plan` only, a copy fetched over public HTTPS from the site. Such a
     copy holds only the objects reachable by URL from what the site lists, so it
     cannot show an object nothing links to; a plan made from it is a preview, and
     the plan that is reviewed before `--apply` is made from the read-only staging
     above.

   `--apply` always reads and writes the store itself, through the publisher's object
   store, and checks every root it writes against the store's bytes.
1. **Plan** (the default, read-only; it writes nothing anywhere). Over that
   snapshot:

   ```
   blocktracer-accept-generations --tree <snapshot>
   ```

   For each chain it validates the generation `current.json` names in full with the
   validator, that chain alone (another chain's findings do not fail it), and prints the result, the exact entry (with its hash) it would write
   when the generation passed, and the `acceptedHead` `current.json` would get. Older
   generations are not planned.
2. **Review.** The plan output is reviewed before anything is written.
3. **Apply.** Against the store, with the same snapshot:

   ```
   blocktracer-accept-generations --tree <snapshot> --apply --log <run-log> \
     --backend s3 --bucket <bucket> --endpoint <endpoint>
   ```

   It recomputes the plan and, before writing anything, refuses when a store root is
   not the bytes the plan validated, when the store's pointer has moved, or when the
   pointer already records an `acceptedHead` the plan does not produce (a record
   existed and was lost: it is restored, not bootstrapped anew). Then it writes the entries of the generations
   that passed through the publisher's append-only writer, then `current.json`'s
   `acceptedHead` by compare-and-set, and records everything in the run log, which is
   kept. It refuses when a record already exists unless that record equals the plan,
   so it cannot rewrite one. Where the store's write credential is held by an
   operator, the operator runs this same step.

### The display decision is part of the address

The objects beside a trace container (its manifest, position stream and call
trace) depend on which contract classes' source may be shown, and every object
under `/t/` is immutable. So which classes are shown is an input of the address
(from `artifactSchemaVersion` 2 on), computed by `deriveDisplayDecisionId` in
`contract/ids.nim`:

```
displayDecisionId = "sha256:" ‖ lowercase-hex(SHA-256(UTF-8(
    "blocktracer/display-decision/v1\n"
    for each shown class, sorted bytewise by codeHash then sourceBundleId:
        codeHash ‖ "\t" ‖ sourceBundleId ‖ "\n")))
```

`sourceBundleId` is the id the class's pointer names. With no class shown the
preimage is the prefix alone. A changed decision is a new address; the objects at
the old one are never rewritten, and a reader whose derived address answers 404
shows the transaction without its trace rather than trying another address. The
publisher uploads every `/t/` object before any `/src` pointer, so a pointer never
names a decision whose trace is not there yet. The shared test vectors are in
`tests/fixtures/display-decision-vectors.json`.

### A source pointer

`/src/{chain}/{codeHash}/current.json` is the one object that moves for a contract
class, and it has exactly two shapes. Every reader decides through one function,
`admissionOf` in `src/blocktracer/chain/source_display.nim`: the ingest, the
validator, the Client SDK's source pane and the display decision above.

- **A pointer that names a bundle** names it twice, and both names must be one
  bundle:

  ```json
  {"chain": "<chain>", "codeHash": "<codeHash>",
   "sourceBundleId": "<algorithm>:<lowercase hex>",
   "bundle": "src/<chain>/<codeHash>/<hex after the algorithm tag>.json"}
  ```

  `sourceBundleId` enters the trace's address; `bundle` is the object a reader
  opens. `bundle` must be exactly the path `sourceBundleId` gives. Where the
  source-display rule judges the chain, the class is shown only when that bundle
  also states an admissible binding and pin.
- **A withdrawal** says the class is shown at the bytecode level and names no
  bundle:

  ```json
  {"chain": "<chain>", "codeHash": "<codeHash>", "withheld": true}
  ```

  A published object is never deleted, so a pointer an earlier run wrote (in a
  delta's base, or in an older full generation) stays in the store until a later
  one replaces it. Where the rule judges a transaction, the ingest therefore writes
  a withdrawal for every class the transaction ran that it does not show, whether or
  not the transaction has a trace, unless the same run published an admitting
  pointer for that class. A class withheld by several transactions gets one
  withdrawal.

An absent pointer and a withdrawal admit nothing. Any other pointer admits nothing
either, and is refused by name by the ingest and the validator: one that states only
one of `sourceBundleId` and `bundle`, one whose two name different bundles, a
withdrawal that also names a bundle, a `withheld` that is not `true`, and a `chain`
or `codeHash` other than the pointer's own path.

**A class the generation judges always gets a pointer the generation wrote.** A
class its records show and whose capture offers no source bundle is the one case
that needs a rule of its own. A full generation withdraws it. A delta writes its
own pointer naming the bundle its base serves only when it re-derives that bundle
from first principles: the class's binding is `pinned-package`, its pin is exactly
a release `tools/chain/source-display.json` lists, that release's tarball matches
the list's `integrity`, the class's debug digest recomputed from it
(`tools/chain/lib/release-rederive.mjs`) is the one the capture's records state,
the admission function admits the served bundle, every served source file hashes
to the release's, and the served bundle equals the one re-derived, byte for byte.
Anything else is a withdrawal. No digest stored in the served store is trusted.
The ingest re-derives only when given `--rederive-tool`; without it every such
class is withdrawn. With `--rederive-releases DIR` it reads each release from a
pinned-release set (per release, `release.tgz` and the `pin.json` naming it) and
never from the registry; a release the set does not hold is not re-derived. The
packaged ingest (`packages.site-publisher`) always runs with the packaged tool and
the capture runtime's own pinned-release set, so production re-derives offline.

**The publish withdraws what the current list no longer admits, then checks, then
switches conditionally.** A class the generation does not judge keeps the pointer
already served, unless the admission function no longer admits that pointer's
bundle: the publish then writes a withdrawal for it. The publish then reads every
`/src/{chain}/*/current.json` the origin serves and fails on a malformed pointer,
on an admitted pointer the admission function does not admit, and on a judged
class served a pointer other than the one the generation wrote. The switch of
`/d/{chain}/current.json` is a compare-and-swap against the value that check read
(S3 and R2 `If-Match` / `If-None-Match`; a local directory's `O_EXCL` compare),
and an origin that cannot do one is refused before anything is written. After the
switch the publish reads back every source pointer it wrote. If one differs, a
concurrent publish raced it: a withdrawal it wrote is written again, and the
publish fails naming the class and both pointers, with `blocktracer-publish` exit
status 4. `tools/chain/ingest-range.mjs` marks the range `publishRaced`, and the
next `follow-to-tip.mjs` tick runs that range again before any new one.

### The recorder term is per container, not per chain

**The address commits to `recorderBuild` on purpose** — "changing the recorder
must change the URL so a stale artifact cannot outlive a bug fix"
(`contract/ids.nim`). Read from a single per-chain pin, that commitment holds only
while a chain has been observed by exactly one recorder for its whole life, and a
real chain has not been: it is followed for days while the recorder is improved,
so it accumulates containers from more than one build. With one pin per chain the
only way to publish a container from a newer build is to re-pin the chain — which
re-derives the address of every container the older build produced and files their
bytes under a build that never ran them. That is the exact misattribution the
artifact id exists to prevent, reached through the id's own front door. It is also
**invisible**: pages resolve by transaction hash and keep working, the ids stay
content-derived, and producer and validator go on agreeing because both read the
same wrong pin.

So the recorder is stated **per execution row of the TraceSelection overlay**:

```jsonc
// /d/{chain}/ts/{v}/{h0h1}/{txHash}.json
{ "chain": "…", "tx": "0x…",
  "trace": {
    "availability": "ready",
    "bytes": 188416,
    "validation": { "status": "match", "strength": 7 },
    // OPTIONAL. Present => this row's address is derived under THIS recorder.
    // Absent  => derived under the chain's registry pin, which is what every
    //            row published before this field existed means.
    "recorder": { "id": "aztec-avm", "build": "sha1:…", "version": "l3-…" }
  } }
```

Still **no `artifactId` in the overlay** — the address remains derived, never
carried. What may now be carried is one of its *inputs*, and the difference is
load-bearing: a published id would make the overlay authoritative over the
derivation and end content-addressing, whereas a published input leaves the
derivation where it is and only corrects where one of its terms is read from.

`profile` and `traceSchema` stay chain-scoped. They describe what a chain's
producer publishes rather than what any one run recorded, and both producers hold
them constant.

**The registry row keeps `recorder` as the chain's default** — what a row naming
no recorder of its own is addressed under — and gains `recorders[]`, the inventory
of builds that produced the containers actually published for that chain. Both
producers may leave `recorders` out; a chain with one recorder is fully described
without it.

**Consumers.** All three derivation sites take the row's recorder when it names
one and the chain pin otherwise: `blocktracer_client/trace.nim` (`resolveExec`),
`blocktracer/validator.nim` (`checkExecTrace`), and `blocktracer/chain/ingest.nim`
on the producing side. The validator additionally checks that the overlay and the
manifest at the derived address name the **same** recorder — they are two files
written on separate paths and they are the two ends of one derivation.

**Backward compatibility is total in both directions.** A consumer that finds no
`recorder` on a row behaves exactly as it did; a producer that writes the chain's
own pin there derives the identical id. That is what makes this additive over an
already-published tree rather than a migration of it.

## Deliberately NOT built in this slice

These are later milestones. They are left as clean gaps, not stubs that pretend to
work:

- **The IsoNim explorer UI / browser replay** (M5, M9, M0, M1). Nothing here
  renders a page or opens a trace in a browser.
- **The publisher / CDN delivery** (M8). The generator writes a *local* tree that
  is a valid publishing input (`current.json`, sealed generation root, immutable
  objects); it does not upload, compute deltas, or set cache headers.
- **Real ingestion and real replay** (M6, M7, M10). The demo generator is a *fake*
  extractor/trace-gen behind the same seam.
- **On-demand trace generation.** `availability: onDemand` is emitted and the
  client can compute the artifact URL, but nothing here records a trace in
  response to a request.
- **BLAKE3 for every id.** `traceArtifactId` is BLAKE3 from `artifactSchemaVersion` 3 on
  (Trace-Artifacts §2.1). `executionInputId`, the recorder build and the profile hash are
  still SHA-1 and say so (`sha1:…`). The contract treats them as opaque, so replacing them is
  a producer change, not a contract change; it moves the trace addresses again.

## Resolved contract decisions (M5b/M5c review, 2026-08-27)

The three points the implementation had flagged were adjudicated against the spec
during the M5b/M5c review. All three resolve in favour of the shapes this slice
already emits; they are recorded here as decisions with citations, not open guesses.

### D1 — Multi-execution overlay: one per-`txHash` file, singular `trace` *or* `executions[]`

**Decision.** The TraceSelection overlay is one file per transaction,
`/d/{chain}/ts/{v}/{h0h1}/{txHash}.json`. A single-execution transaction carries a
singular `trace` object; a transaction with several independently-debuggable
executions (the Aztec private/public split) carries an `executions[]` array whose
elements name their `selector`. The sub-execution selector lives in the **identifier**
(it is folded into `executionInputId`, Trace-Artifacts §2.0), **not** in the overlay
path.

**Spec basis.** The overlay path is fixed as per-`txHash` by Static-Site-Architecture
§2.3b and the Object-Class Registry §2.9 — both enumerate
`/d/{chain}/ts/{v}/{h0h1}/{txHash}.json`, with no per-selector path — so the
alternative `…/{txHash}/{selector}.json` is **rejected**: it would contradict the
normative path table. Trace-Artifacts §6 shows the singular `trace` object as the
overlay's contents for the ordinary case; Trace-Artifacts §2.2 says a transaction with
several independently-debuggable executions has an identifier that "includes the
sub-execution selector and the transaction page **lists the executions**." The
`executions[]` array inside the one per-`txHash` file is the direct encoding of "lists
the executions"; the singular `trace` is the direct encoding of §6. Supporting both is
therefore required by the spec, not a hedge — a validator accepting only one shape
would reject one of the two normative examples.

### D2 — `executionInputId` placement: immutable facts, nested under `executions[]`

**Decision.** `executionInputId` lives in the immutable `TransactionFacts`, nested per
execution as `executions[].executionInputId`.

**Spec basis.** Static-Site-Architecture §2.3b is explicit: "`executionInputId` is a
pure function of consensus data and belongs in the immutable facts," and its derivation
box lists it as coming "from TransactionFacts, immutable." Trace-Artifacts §2.1
concurs: "a transaction's data object carries it." Nesting it *under* `executions[]`
(rather than one top-level field) is not merely defensible but **necessary**: a
transaction with several executions (Aztec private/public) has one `executionInputId`
per execution, which a single top-level field could not represent. §2.2's "lists the
executions" confirms the per-execution granularity.

### D3 — `root.json` field names (`maps`, `traceSelectionVersion`, `artifactSchemaVersion`)

**Decision.** The generation root nests its derived-map references under a `maps`
object (`summary`, `height`, `blocks`, `addr`, `txstate`), alongside
`contractVersion`, `chain`, `generation` and `traceSelectionVersion`, and
`artifactSchemaVersion`, the trace-address schema its traces were written under
(see "The accepted-generations record").

**Spec basis / limits.** The spec fixes the root's *role* — "snapshot root: every
derived map below" (Static-Site-Architecture §2, path table) — and names the concept
`traceSelectionVersion` carries: "the generation root records the TraceSelection
version it was sealed against" (§2.3b). It does **not** pin the root object's exact
JSON field names. `traceSelectionVersion` is taken verbatim from that §2.3b sentence;
`maps` is a container for "every derived map below," chosen so a crawler reaches the
whole generation from one object. This is the most defensible reading of a genuinely
silent point; if the real pipeline (M7) needs different names, that is an additive
contract change under the Publishing-And-Caching §6.1 rule, not a re-interpretation.

**The version of the trace addresses.** `artifactSchemaVersion` (a number, optional) states the
version that this generation's trace addresses were derived with (Trace-Artifacts §2.1). A root
without it is from before version 3. When the next generation states another version than the
one before it, every page of the chain is rendered again once.

**The version's form.** A chain starts at `1`, and a reader treats the version as an opaque
path segment. Records of new transactions join it; none in it is rewritten.

**One transaction's record can have a version of its own** (§2.3b). Its state entry then
carries `traceVersion`, and its record is read under that version instead of the root's:
`c-` and 32 hex digits of the SHA-256 of the record's bytes. Such a record can also carry
`replay` and `codeEdges`, which a reader takes in place of `native.replay` and `codeEdges` of
the transaction's facts (`src/blocktracer/contract/trace_record.nim`, `withReplay`). Any record
can carry `sourceDecision`, the display decision its pages were rendered under, and
`recordedIn`, the hash of the block its trace was recorded in when the facts name another one.

## `/idx/**` and entry-page decisions (M5c completion, 2026-08-27)

M5c was accepted `in-progress` precisely because the `/idx/**` search indices and the
pre-rendered HTML entry pages were missing. They are now built. The spec fixes their
*logical content*, sharding keys and URL structure but does not pin every byte or
field; the readings below are the most defensible ones and are cited. The on-wire
formats live in one place each — `src/blocktracer/contract/searchidx.nim` (the two
`.bin` codecs) and `src/blocktracer/contract/entrypage.nim` (the inlined-data island)
— so producer and validator cannot drift (§2.9).

### Where a transaction is now: `inclusion` in its generation state

For a chain ordered by block, each entry of a `txstate` shard carries
`inclusion: {block, height, index}`: the block that holds the transaction in this
generation. The facts under `/d/{chain}/tx/**` are never rewritten once served, so after a
reorganisation their `order` can name the block that held it before. A reader takes the
position from the state, and from the facts only when the state has no `inclusion`. The
state is in the shard of the epoch of its own `inclusion`; a reader that finds none in the
epoch of the facts looks in the other listed shards, the nearest first.

### D4 — The global hash index `/idx/hash/{version}/{prefix}.bin`

**Decision.** A binary shard per occupied prefix. The shard key is the leading
`prefixLen` characters of the identifier's **payload, in its own alphabet** — which for
hex is the 0x-stripped, lowercased hash, byte-for-byte what it has always been
(`prefixLen = 2` for the demo). The index keys per identifier **shape**, not per chain:
§5's path carries no chain segment, so a client resolving a bare query cannot read a
chain's declared encoding, but it can read the query's shape, and a shape is derivable
from the string alone.

**And one query can have two shapes with two payloads, so the client fetches two shards.**
This is Search-And-Routing §5.6 and it is stated here because it is the only part of the
index's key rule a reader of this document could get wrong: the shard key is a function of
the *payload*, not of the string, and §2's rows do not partition the strings. `addr1` +
38 `q`s is 43 characters — inside base58's 43–44 band, written entirely in base58's
alphabet — and also a bech32 string whose data part begins after the last `1`. The two
payloads are the whole string and the 38 characters, so the two shards are `addr` and
`qqqq`, and a client that picked one would report an object that is right there as absent.
`indexProbesOf` returns one probe per distinct payload and every one is fetched; measured
over the closed set as declared, that is at most two, so a lookup costs at most three
requests and an unambiguous one still costs two.

**Two published formats**, both self-describing, both little-endian, both starting
`BThx` + a format byte:

- **Format 1** — `prefixLen`, stored-hash width, a chain dictionary, then entries sorted
  by hash bytes, each `[hash][chainIdx u8][kind u8]`. Everything in it is hex by
  construction; there is no encoding tag. This is unchanged and is still written.
- **Format 2** — `prefixLen`, stored-key width, a chain dictionary **and an encoding
  dictionary**, then entries sorted by key form, each
  `[keyForm][chainIdx u8][encodingIdx u8][kind u8]`. The stored value is the
  identifier's **key form as characters**, NUL-padded, not decoded bytes: decoding is the
  one thing a client that does not know the chain cannot do, and an entry must be able to
  name a route, which a payload cannot (bech32's payload drops its human-readable part).

A shard's format follows its **contents** — all-hex is format 1 — and the two live at
different `{version}` path segments, published alongside each other per
Publishing-And-Caching §6.1. `/idx/hash/2/` is written only when a non-hex entry exists,
so a hex-only deployment publishes exactly what it published before. See
Search-And-Routing §5.5.

A hash claimed by several `(chain, kind)` pairs gets one entry each. The demo stores the
**full** hash for an exact, collision-free answer; the production builder truncates to
the arithmetically-chosen width.

**Spec basis.** Search-And-Routing §5: the path `/idx/hash/{version}/{prefix}.bin`,
"sharded by a leading slice of the hash," "an **exact map** from hash to `(chain,
entity kind)`," "immutable and version-addressed," and §5.1's per-`(chain, kind)`
collision entries are all encoded directly. §5.3's "~8 bytes an entry — a truncated
hash plus a chain and kind" motivates the chain dictionary (one byte per entry for the
chain) and is why truncation is a builder policy, not a contract fact — so storing the
full hash in the demo is a conformant, stricter choice. The spec says shard depth
"should be recomputed rather than fixed" (§5.3); `prefixLen` is therefore **recorded
in the generation root** (see D6) rather than hard-coded into the path, which is the
one point §5 leaves implicit and which a client must know to compute the shard path.
Depth is stated **per published version** rather than once, because §5.3's arithmetic
assumes a character carries fixed key space and it does not across alphabets: two hex
characters select one of 256 shards, two base58 characters one of 3,364. The descriptor
publishes per-encoding entry counts beside it so that recomputation can be run rather
than estimated.

### D5 — Name shards `/idx/{chain}/names/{shard}.bin` + `meta.json`

**Decision.** `meta.json` (JSON, as the §2 path table shows) records `indexVersion`,
`chain`, `hashFunction` (`sha1-low32`), `shardBits`, `shardCount`, `entryCount`,
`termCount` and the shard path list. A term is normalised (lowercased, whitespace
collapsed) and its hash's low `shardBits` bits select the shard (`shardBits = 1` for
the demo → two shards). A shard `.bin` (magic `BTnx`) maps each term to postings of
`(kind, id, displayName, provenance, weight)`. The demo's corpus is a small **curated
label set** it also publishes at `/d/{chain}/labels/0.json`, plus the chain's own
route — because the demo has no verified-contract pipeline to draw names from.

**Spec basis.** Search-And-Routing §6: the two paths, "`meta.json` — shard count, hash
function, entry count," "terms are normalised, hashed, and the low bits select a
shard," and "each shard maps term → postings of `(kind, id, displayName, weight)`" are
encoded verbatim. §6 lists exactly what is indexed — "verified contract names, token
names and symbols, curated labels … and the site's own routes" and **not**
transactions/blocks/addresses without names — which is why the corpus is labels + the
chain route, not the entities (those are resolved by §3–§5). §6.2 requires "every name
carries its provenance" and "curated labels outrank self-declared names," so each
posting carries `provenance` and the weight reflects it (the §8 `curatedProvenance`
term). The exact byte layout is unspecified; the simple self-describing encoding here
is a faithful demo stand-in for the packed production format, swappable behind the
`searchidx.nim` seam.

### D6 — Entry pages, and the root's enumeration of the render + idx layers

**Decision.** Each entity gets a pre-rendered HTML file at its route
(`/{chain}/tx/{txHash}/index.html`, `…/block/{blockHash}/…`, `…/address/{address}/…`,
and `/index.html` for home). Every page carries `<title>`, `<meta description>`,
`<link rel="canonical">`, a `<meta robots>` policy, a semantic `<main>` summary, and
the entity's data **inlined** in a `<script type="application/json" id="bt-data">`
island with `<`, `>`, `&` escaped. Ordinary entities are `noindex,follow` (class N1);
the home page is `index,follow` (class I0). The sealed generation root **enumerates
these optional layers**: `root.render` (present ⇒ entry pages required and complete)
and `root.idx` (present ⇒ the search indices required, with `hash.prefixLen`/`version`
and the `names` meta path). A tree that omits both is still a valid data plane.

**Spec basis.** Static-Site-Architecture §2 fixes the routes
(`/{chain}/tx/{txHash}` etc. — "entry page — metadata + inlined data") and §3.1/§4 the
"one request to first paint … the entity's data is inlined into its own entry page …
a materialised view of one of them, not a second source of truth." Rendering-And-
Delivery §4.2 fixes the page's contents (the metadata block and the escaped
`#bt-data` island); the validator's "inlined data == /d object" check enforces the
"materialised view, not a second source of truth" property directly. SEO-And-Crawl-
Budget §5 fixes the robots classes: N1 "ordinary transactions, blocks and addresses →
`noindex,follow`," I0 "home, docs, chains → `index,follow`" — and note that `noindex`
"governs `<meta robots>`, not whether the page exists," which is why every N1 entity is
still fully pre-rendered. Enumerating the layers in the root follows the §2.9 registry,
where `/idx/**` is marked "in root" and entry pages are `release`-class route objects;
making the root name them is the additive, defensible way to let one sealed object
describe a whole generation's layers, consistent with D3's `maps` reasoning. The
`index.html` clean-URL convention (a directory index per route) is the standard static-
host mapping of the extensionless spec routes and is future-compatible with the
`/{chain}/tx/{hash}/debug` sub-route (Page-Descriptions §1).

### D7 — Real `noir_space_ship` traces: vendored, with source published separately

**Decision.** The demo generator packages a **real CTFS container recorded by
`nargo trace`** from `fixtures/trace/noir_space_ship/sources` (recorder pin
`/nix/store/ps7kg504y4hw4jns6c6ccsy5jfmmq71s-Noir`, nargo `1.0.0-beta.26`;
container version 5 / `meta.dat` schema 6). It is **checked into the
repository** at `fixtures/trace/noir_space_ship/zk_shields.ct` and copied verbatim
into every published `ready`/`divergent` artifact, rather than recorded at
generation time. The Noir sources are published as content-addressed **source
bundles** at `/src/{chain}/{codeHash}/{bundleHash}.json` with a `current.json`
pointer, and each manifest's `sourceBundles` names the bundle it recommends.

**"Each manifest" is true of the demo tree and not of the published tree, and the split is
measured rather than assumed.** Counted over `client/dist` (`just export`): **25 trace
manifests exist and 17 of them declare a `sourceBundles` entry** — all 15 demo manifests,
plus 2 of the 10 chain-capture manifests (one on `aztec-testnet`, one on
`aztec-testnet-frames`; `aztec`'s two declare none). The remaining 8 declare an EMPTY
`sourceBundles`, which is the honest answer for a recording whose contract class published
no debug information, not a missing edge. The two directions the seam has to keep true both
hold at that split: **0 dangling** — every one of the 17 entries resolves to a published
`/src/{chain}/{codeHash}/{bundleHash}.json` — and **0 orphans** — all 17 bundle objects on
disk are named by a manifest. A figure that said all 25 declare one would be reporting the
demo subtree as the whole tree.

**Why vendored rather than regenerated.** `nargo trace` is **not byte-deterministic**:
two runs of the same program at the same commit differ in exactly 20 bytes, a UUIDv7
recording id stamped into the container's `CTMD` (meta.dat) block. The rest of the
container — the whole trace body, all 1315 steps and 80 calls — is byte-identical,
and the embedded `workdir` string additionally varies with where the recorder ran.
M5c requires that the same seed produce byte-identical `.ct` containers so the demo
tree is a usable regression fixture, and a generator that shelled out to `nargo trace`
could not satisfy that. Checking the bytes in is what makes the requirement
achievable; re-recording is a deliberate act, documented in
`fixtures/trace/noir_space_ship/README.md`.

**Why source is a separate object.** `ct-print --full` reports `source_views: []`
for this container: CTFS interns *path names* and line/column positions but carries
**no source text**. A viewer given only `trace.ct` can step and show variables but
cannot show code — which would pass every manifest check and still fail as a demo.
Trace-Artifacts §2.5 and Source-Resolution §5 already specify the right shape
(source referenced, not embedded; one bundle per code hash, immutable, with a moving
`current.json` pointer), so the generator publishes that rather than inlining source
into the artifact directory. The bundle's `sources` keys are exactly the paths the
container interns (`src/main.nr`, `src/shield.nr`), which is what lets a step's
position resolve to a line of code. `std/lib.nr` is the Noir standard library and is
legitimately absent.

**Bundle filenames carry the full hash.** The object is named
`{sourceBundleId with only its algorithm tag stripped}.json`. A consumer reaching a
bundle through a manifest's `sourceBundles` has no pointer to read and must
reconstruct the path from the id alone; `blocktracer_client/paths.nim`'s
`shortBundleHash` therefore strips the `sha1:`/`blake3:` tag **and nothing else**.
Truncating the hash in the filename would publish a bundle that only the
`current.json` route could ever find.

**What the packaged trace contains** (`ct-print --summary`, verbatim): 1315 steps,
81 calls, 1315 values, 70 IO events, 3 paths, 7 functions, 6 types, 22 varnames;
102400 bytes (100 KiB).

**RE-RECORDED at the 2026-10 trace-format revision**, because the previous
container was at container version 4 / `meta.dat` schema 3 and the current reader
refused it outright (`meta.dat: schema version 3 is not supported; this reader
reads version 6 only`). `steps`, `values`, IO events, `paths` and `varnames` did
not move. `calls` and `functions` each read one higher than the program's own
count because the 2026-10 writer wraps every recording in a synthetic
`<toplevel>` frame at depth 0 whose only child is `main` — so the maximum call
depth is 3 for the program and 4 as the reader reports it. `types` fell 8 -> 6
(the writer stopped interning unnamed placeholder entries; no type name was
lost) and the byte size fell with the writer's layout.

Commit `906af2f42d` ("record compound assignments
and while/loop bodies") is load-bearing for this program: `shield.nr` drives its
simulation through `remaining_shield -= damage` inside a `for` loop, and the
container records 1105 observations of `remaining_shield` over 21 distinct values
with 28 adjacent transitions, so the fix is observable in the bytes rather than
merely claimed. (The previous reading said "29 distinct transitions" without
saying which it counted; all three figures are given so the next reader need not
guess.)
