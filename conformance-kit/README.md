# The recorder conformance kit

You are writing a recorder for a chain this project has never run. This kit answers
one question, without you reading our reader, building this repository, or asking us:

> **Does the tree I just wrote validate?**

It is a fixture template you copy and one command you run.

## What is in the box

```text
conformance-kit/
  README.md               this file
  template/
    minimal/              the FLOOR: every required member, nothing else
    complete/             EVERY member, and every availability state a snapshot reaches
    version-ordered/      the floor again, for a chain ordered by ledger VERSION (Aptos)
  contract/               (in a release) the contract as DATA — see "Resolving a rule id"
```

and, in a release, three binaries beside them:

| command | reads | answers |
| ------- | ----- | ------- |
| `blocktracer-conformance` | a **snapshot** tree | all three checks below, in order, one verdict |
| `blocktracer-validate` | a **published** tree | is it well formed against the contract? |
| `blocktracer-client-conformance` | a **published** tree | can a consumer read it end to end? |

`blocktracer-conformance` is the one to run. It ingests your snapshot into a
temporary directory and then runs the other two over what that produced, so the
three checks are chained rather than described:

```sh
blocktracer-conformance --snapshot path/to/my-snapshot
```

It exits `0` when all three are clean, `1` when any refuses, `2` when there is
no snapshot tree at the path you gave — a run with no fixture is **not** a pass —
and `3` when nothing refused but a check could not be run (NOT MEASURED), which is
not a pass either.

It reaches no network, needs no checkout and needs no Nim toolchain: the contract
is compiled into the binary, and every file it opens is under the directory you
named or the directory it publishes into.

### If the containers you publish are stored pre-compressed

A published container may be stored **pre-compressed**, with a `Content-Encoding`
carried as object metadata, so the browser's own transparent decompression is the
only decompressor in the path. Add `--container-encoding br` to publish that way:

```sh
blocktracer-conformance --snapshot path/to/my-snapshot --container-encoding br
```

Three things to know, because each of them will otherwise look like the tool
misbehaving:

- **Your snapshot's container must still be a plain container.** Pre-compression
  is a *publication* step, not a recording one. An already-encoded container in a
  snapshot tree is refused by name (`S5-CONTAINER-NOT-PREENCODED`), because
  compressing it a second time would publish a manifest describing the inner
  stream as the raw container, and the length check cannot see that.
- **`container.bytes` still means the RAW container.** The manifest gains
  `encoding`, `storedBytes` and `storedHash` beside it, which describe the
  **object at rest**. A consumer that negotiates — every browser, and
  `curl --compressed` — compares against `bytes`/`hash` and never learns an
  encoding was involved.
- **A read that does *not* negotiate gets the at-rest bytes, and the kit says so
  distinctly.** It is not a malformed container and the kit will not call it one:
  it names the scheme, gives both byte figures side by side, and says the remedy
  is to negotiate or to decompress. If `brotli` is not on your `PATH` the kit
  still verifies the object at rest exactly — by length and hash — and reports the
  raw-container figures as **NOT MEASURED** with the reason, which is never
  counted as a pass: `blocktracer-conformance` and `blocktracer-validate` exit
  `3` in that case (`0` conforms with every check run, `1` conformance errors,
  `2` a usage error), so a script that acts only on success does not act on it.
  A `brotli` that is on your `PATH` and refuses the bytes is a conformance error
  naming the object, not a gap.

### Where the decompressor is, and why that is not an implementation detail

`blocktracer-client-conformance` reads through the **client SDK**, and the SDK holds
no codec and no subprocess — deliberately, and it is enforced by an import lint
rather than by convention. Its whole read path is one closure whose entire input is
a path, and that closure belongs to the *consumer*.

So the kit supplies the decompressor the way a browser does: in its own transport,
outside the SDK. In a browser that is `Content-Encoding` negotiation; here it is a
read closure that inflates an object whose manifest declares a scheme. Either way
the SDK is handed the raw container and never learns an encoding was involved.

Two consequences worth knowing:

- `--no-negotiate` reads the at-rest bytes deliberately. That is the control — it is
  what an un-negotiating consumer of your published tree will see — and the report
  tells it apart from a malformed container.
- With no `brotli` on `PATH`, the kit passes the at-rest bytes through, verifies them
  exactly against `storedBytes`/`storedHash`, and reports the raw figures as NOT
  MEASURED. A partial verdict with a named gap, never a pass.

## The three phases, because the order is not the one you expect

The command prints this legend before it runs, and it is here too because the
ordering has misled a recorder team already:

| phase | reads | stops at | names |
| ----- | ----- | -------- | ----- |
| `[1/3] snapshot` | **your snapshot**, through the reader | the **first** refusal | the §5.2c rule **and** the path |
| `[2/3] producer` | the tree `[1/3]` **published** | nothing — collects every finding | the path |
| `[3/3] consumer` | the same published tree, through the client SDK | nothing — collects every finding | the path |

Two consequences, both of which look like the tool misbehaving and are not:

- **A green `[1/3]` is not a green tree.** It means your snapshot was
  *ingestible*. `[1/3] snapshot OK` followed by `[2/3] producer REFUSED` is the
  normal shape of a first run.
- **The error count can go UP as you fix things.** Phase 1 stops at its first
  refusal — it is the reader, and a reader that carried on would be reading a
  tree it had already refused — while phases 2 and 3 report everything they find.
  So one error becoming twenty-four means you got *further*, and the twenty-four
  were always there.

## What a failure tells you

*Invalid tree* is not a report anyone can act on; this is:

```text
[1/3] snapshot   REFUSED
REFUSED (Data-Contract.md §5):
  rule: S5-COUNTS-ROWS (§5.2)
  path: /home/you/my-snapshot/snapshot.json
  said: [§5.2 S5-COUNTS-ROWS] the snapshot at /home/you/my-snapshot/snapshot.json
        states counts.blocks=26 counts.transactions=9 over 26 block(s) and 8
        transaction(s). `counts.blocks` and `counts.transactions` are measurements
        of the rows beside them and must equal their lengths…
```

**Every refusal names the path of the offending file. Only `[1/3]` names a
rule**, and the reason is not an omission: §5.2c's rules are the rules of the
*snapshot* contract, which is what phase 1 enforces. Phases 2 and 3 enforce the
*published-tree* contract, which §5.2c does not state rules for, so they say so
in place of a rule id rather than inventing one. `Data-Contract.md` §5.5 carries
the same sentence.

## Resolving a rule id

The rule id is the key you grep §5 for — and you should not need §5 to resolve
it. A release ships the contract as data beside the binaries:

```text
contract/snapshot-contract.json   every rule id, its section, and the sentence it
                                  enforces; the member census; the closed set of
                                  prestate strategies
contract/snapshot-format.json     the readable `format` tokens, what each requires,
                                  and the closed set of `outcome` tokens in the
                                  three populations they partition
contract/refusal-reasons.json     the closed set of `refusalReason` members, each
                                  with its durability and the condition it means
contract/identifier-encodings.json  the closed set of identifier ENCODINGS a chain
                                  may declare, and per member the shard-key rule and
                                  the case rule that token implies — including which
                                  members can key a path at all
contract/finality-rules.json      the closed set a chain's declared
                                  `provenance.identity.finality.rule` is drawn from
```

These are the *same files* the binary reads — they are compiled into it — so they
cannot disagree with the verdict you just got. They are copied in as well because
compiled in is not the same as travelling with you: a recipient holding
`S5-COUNTS-ROWS` and no checkout previously had nothing to look it up in.

## The template, and how to read it

`minimal/` and `complete/` are not two examples of the same thing. They are the two
ends of the contract. Between them every member you **may leave out** appears present in one tree
and absent in the other — which is how you learn, without reading §5.2b line by line,
which those are. The **56** members the contract requires of every container appear in
both, because a tree short of one of them is not a conforming tree and could not be
shipped here as an example of one. (The census is 208 members: 56 required
everywhere, 7 required on some rows and not others — `container` on a traced row,
`refusalReason` on an untraced one, `version` on a version-ordered snapshot's — and
145 optional. The 152 that are not required everywhere are the ones shown both ways.)

One optional member is never yours to set to a value: the artifact-resolution
sidecar's `measuredBy.synthetic`. `complete/` shows it as `null`, which is what a
resolver's answer states, the same as leaving it out. Any other value marks the
sidecar as a synthetic test fixture, and a production ingest reads nothing from it.

**`minimal/`** is the floor: one block, one untraced transaction, every member the
contract requires and not one more. No sidecars, no `captures`, no
`artifactResolution`. If your producer can write this, it can publish.

**`version-ordered/`** is `minimal/` for a chain whose transactions are sequenced by
a ledger version rather than by a block height — Aptos. It declares
`provenance.ordering: "globalVersion"`, and so every row states its `version`, as a
DECIMAL STRING (`"9007199254740993"`, which is 2^53 + 1: a JSON number would be read
back as a different integer). The rows are published with
`id: {kind: "version", version, hash}` and `order: {kind: "globalVersion", version}`.
A row without one, a version written as a number, or a `version` on a snapshot of
any other ordering is refused by rule `S5-VERSION-STATED`. It also declares
`provenance.identity`, which the other two trees leave out, so that member is shown
both ways. `blocks[]`, the window and
the floor stay block heights: a version-ordered chain has blocks too.

**`complete/`** carries everything. Six transactions, chosen so that each is a shape
the contract treats differently:

| row | `outcome` | what it demonstrates | published `availability` |
| --- | --------- | -------------------- | ------------------------ |
| 1 | `replayed` | a container, all four row-named sidecar kinds **named explicitly** at non-default paths, every optional member of a row | `ready` |
| 2 | `replayed` | the same, with the sidecars found through §5.1's **defaults** — the row names none of them — and every container carrying only its required members | `ready` |
| 3 | `divergent` | a real recording whose effects did not reproduce the block's | `divergent` |
| 4 | `refused` | **this pipeline declined it**, with a machine-readable `refusalReason` from the closed set | `absent`, with a cause |
| 5 | `not-attempted` | every execution states its **own** reason, so the row leaves none for a container to belong to | `absent` on **every** execution — the list-shaped overlay |
| 6 | `private-only` | **the chain published no such execution**: a sentence and *no* `refusalReason`, because the closed set is a set of things *we* did | `absent`, no cause |

Rows 4, 5 and 6 are the point of the template rather than decoration. "This
execution was declined, and here is why", "every execution was declined, each with
its own sentence" and "the chain never made this execution public" are three
different statements, and a recorder that can only express the first has a page
that lies about the other two.

A few shapes look odd on purpose:

- the second call trace's single frame is `{}`. Every member of a call frame is
  optional, and a template that never showed that would leave you guessing;
- the second source bundle, the second cost entry and the second `artifacts` entry
  each carry a **different** subset of their container's optional members, so no
  member is shown only one way;
- the `artifacts` entries and the source bundles come in threes: the first states a
  `binding` and a full `pin`, the second a `pin` of `{}`, and the third no pin at all,
  because a `pin`'s own three members have to be shown absent too. The pin is an
  example value: `example-chain` is not a chain the source-display rule
  (`tools/chain/source-display.json`) judges, so it decides nothing here;
- `rebuildRecords` names one intact record, with its source map under `sourcemaps/`,
  and two entries that each lack members. Those two count as no record, which is what
  a record the reader cannot check means. Because the capture carries records, every
  source file and every position is judged against them, so the record states the
  digest of each source file;
- the three trees use different chain slugs, because a slug another
  producer already published is refused rather than resolved (`S5-CHAIN-UNIQUE`).
  **That rule cannot fire inside this kit, and saying so is part of teaching it.**
  Each run publishes into an empty directory of its own — a `--out` you name must
  be empty or absent, and the temporary one is cleared — so there is never a
  second producer's tree beside yours for a slug to collide with. The rule is
  about the site this tree is eventually published into. What the slugs
  demonstrate here is the *shape* a conforming producer writes, not a refusal you
  can reproduce with the kit.

## The template cannot quietly fall behind the contract

The completeness of the template is not maintained by hand. `§11` of
`tools/chain/snapshot-contract-selftest.mjs` walks these trees against the census
itself and fails when

- a member §5 names is exercised by no tree,
- a member a conforming tree may omit is never shown absent,
- or a member appears in a tree that the census does not name.

So a member added to the contract that the template does not exercise turns
something red, and each of those three arms is shown able to fail by a planted
control in the same suite.

## What a snapshot cannot say

`Trace-Artifacts.md` §6 has **five** availability states. A snapshot
reaches **three** of them — `ready`, `divergent` and `absent` — and the template
carries all three. The other two, `onDemand` and `unsupported`, are decisions of the
*publisher* rather than facts a capture carries: `onDemand` offers a "Generate
trace" button, and `unsupported` says no recorder exists for this VM. The reader
constructs neither, and `tests/tchainsnapshot.nim` asserts that it does not, so this
is a measured gap rather than a claim about coverage.

## Before you write identifiers: say which encoding your chain uses

**`provenance.identifierEncoding` is where you say it**, and if you leave it out
your tree is read as `hex` — which folds case. If your chain's identifiers are
case-significant — base58, base58check, base64url or SS58, which is Solana, Sui,
TON, Cardano, Tezos and Cosmos — a tree that declares nothing is keyed by a
*lowercased* form of what you wrote, and `[2/3]` refuses it by name.

**Do not lowercase your identifiers to make that go away.** It makes the run
green and produces a tree whose transaction hashes do not exist on your chain.
Declare the encoding instead:

```json
"provenance": {
  "identifierEncoding": { "block": "base58", "transaction": "base58", "address": "base58" }
}
```

Three things to know before you write one. It is **per kind**, and all three of
`block`, `transaction` and `address` must be there, because the reader writes a
sharded path for each of them. The tokens come from the closed set in
`contract/identifier-encodings.json` beside this file — a token outside it is
refused naming the set rather than read as `hex`. And **`base64` is declarable
and cannot key a path**: its alphabet contains `/`, so a fraction of identifiers
would publish into a nested directory, and the reader refuses a tree that
declares it rather than doing that. If your chain is one of those, say so before
you start — choosing a path-safe re-encoding is our decision to make, not yours
to work around.

## Say what your chain is: `provenance.identity`

Your chain's page is titled with its slug and says nothing about what the chain is
unless you declare it. `provenance.identity` is where you do, and every member is
optional — declare what you know and leave out the rest:

```json
"provenance": {
  "identity": {
    "caip2": "sui:mainnet",
    "name": "Sui Mainnet",
    "family": "move",
    "nativeCurrency": { "symbol": "SUI", "decimals": 9 },
    "blockTimeMs": 243,
    "finality": { "rule": "instant" }
  }
}
```

`caip2` is a CAIP-2 chain id (`namespace:reference`). `family` is one lowercase
token. `nativeCurrency` states its symbol and decimals together. `blockTimeMs` is the
chain's nominal cadence in milliseconds, and the same in every window you capture.
`finality.rule` comes from the closed set in `contract/finality-rules.json` beside this
file. A member in any other shape is refused by rule `S5-IDENTITY-DECLARED`, naming
the member, rather than published as you wrote it.

## The two documents this file names

`Data-Contract.md` and `Trace-Artifacts.md` are BlockTracer's specifications. They are
named here, not linked: this README travels inside a released artifact, and a relative
link out of it resolves only in a checkout that has both repositories side by side —
which is exactly the checkout this kit exists so that you do not need. What travels
with you instead is the `contract/` directory beside these binaries — the same three
data files the binary reads — so a rule id, a `format` token, an `outcome` token, a
`refusalReason` and a `prestateStrategy` all resolve without the prose. Ask us for the
documents if you want the arguments behind them.

## If the kit is wrong

The questions you had to ask that §5 did not answer are §5 amendments, not tribal
knowledge. Say which section you were reading and what you could not decide.
