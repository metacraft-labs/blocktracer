## The reader's side of the snapshot seam: what it accepts, what it refuses, and
## what it must not crash on.
##
## ## Why this suite exists and why it is a separate one
##
## Every other test of `ingestSnapshot` in this tree drives a snapshot that was
## written BY THIS TREE — the committed testnet captures, or a `%*` literal in
## `client/tests/test_chain_provenance.nim`. That is the right way to test what
## the reader does with a conforming tree, and it is structurally unable to catch
## the thing that actually broke: a snapshot the REAL producer wrote against a
## DIFFERENT NODE, whose `provenance` therefore has a different set of members.
##
## Measured 2026-09-11. `blocktracer-follow-chain` was run against Aztec MAINNET
## (`https://aztec.drpc.org`, node 5.2.0) and produced a snapshot whose
## `provenance` carries `kind`, `chain`, `label`, `endpoint`, `firstCapturedAt`,
## `capturedAt`, `nodeVersion` and `runtimeCommit` — and **no `l1ChainId`**. The
## reader read four provenance members by unguarded `prov["…"]`, which raises
## `KeyError` in Nim's `std/json` rather than returning null, so:
##
##     blocktracer-chain-ingest --snapshot … --out …
##     { "ok": false, "error": "key not found: l1ChainId",
##       "errorType": "KeyError" }   exit 1
##
## Both committed testnet fixtures carry `l1ChainId: 11155111` and all eight
## sites in `test_chain_provenance.nim` hand-write it, so the whole suite and the
## whole corpus were blind to it. The producer side was blind too, and for a
## reason worth stating: it DOES write the key — `l1ChainId: nodeInfo.l1ChainId`
## — and `JSON.stringify` DROPS a key whose value is `undefined`. In the same
## object literal `rollupAddress` carried `?? ''` and the three beside it did
## not, so it is a node-response asymmetry and not a network one.
##
## ## NO MOCKS, and that is the point rather than a preference
##
## Per the workspace policy every mock must be justified in the header: there are
## none here to justify. The subject is `ingestSnapshot` itself, driven over a
## snapshot no test wrote, onto a real temporary directory, with the real
## `std/json` parser and the real registry. A mock provenance object would have
## been written by whoever was thinking about the reader, which is exactly the
## population of shapes the defect was not in. The fixture is committed as the
## follower produced it — 403 blocks, 9 transactions, 0 traces, 0 captures,
## `blocktracer/chain-snapshot@1`, no `refusalReason` anywhere — because a
## reduction is a thing somebody chose and the value of this input is that nobody
## chose it.
##
## ONE MECHANICAL ADDITION HAS BEEN MADE TO IT, and the file beside it records
## exactly what: `HELD-AT-V1.md`. §5.3's chain facts are stated by a producer now
## and the reader refuses a snapshot that states none, and two of them are written
## into the chain's registry row on every ingest — including one with no traced
## transaction, which is what this capture is. So `provenance.recorder`,
## `provenance.prestateStrategy` and each row's `cost` and `executions` were added
## from the module the live producers import, and nothing else was. The property
## this fixture exists for — `provenance` carrying **no `l1ChainId`** — is asserted
## by the first test below BEFORE anything else, so a repair of it cannot pass
## here unnoticed.
##
## It doubles as the `@1` compatibility subject. It is a genuine pre-ING-3
## capture: its nine untraced rows carry no `refusalReason` at all, so it is the
## evidence that `blocktracer/chain-snapshot@1` is still READ rather than merely
## listed, and that the reader's `@2` enforcement does not reach back over it.

import std/[unittest, os, osproc, json, strutils, sequtils, algorithm, sha1, tables, strtabs, streams]

import ../src/blocktracer/chain/ingest
import ../src/blocktracer/chain/snapshot_format
import ../src/blocktracer/chain/contract_rules
import ../src/blocktracer/chain/source_display
import ../src/blocktracer/chain/rebuild_records
import ../src/blocktracer/contract/container_encoding
# The CODEC, for the one rule whose subject is an already-encoded container.
import ../src/blocktracer/publish/encoding
import ../src/blocktracer/validator
# `shardKeyFor` — the overlay's object path is derived the way the contract derives it,
# WITH THE ENCODING NAMED (`"hex"`), which is what these trees declare, rather than a
# shard layout written out here. A test that spelled the shard itself would pass while
# the producer keyed somewhere else.
import ../src/blocktracer/contract/ids
import ../src/blocktracer/contract/trace_record
# The CONSUMER side of the seam, because the control below is about all three
# checks rather than about the reader alone.
import ../src/blocktracer_client/store
import ../src/blocktracer_client/conformance
# The served tree, as the Client SDK reads it: the source pane's own resolution
# (`resolveDisplayedSourceBundle`) and the producers' shared decision function.
import ../src/blocktracer_client/sources
import ../src/blocktracer_client/[entities, session, trace]
import ../src/blocktracer/contract/model
import ../src/blocktracer/contract/entrypage
import ../src/blocktracer/chain/display_decision
import ../src/blocktracer/chain/bundle_choice

let
  fixtureRoot = currentSourcePath().parentDir / "fixtures" / "chain-snapshots"
  liveMainnet = fixtureRoot / "aztec-mainnet-live"

doAssert fileExists(liveMainnet / "snapshot.json"),
  "tests/fixtures/chain-snapshots/aztec-mainnet-live/snapshot.json is missing. This suite " &
  "REFUSES rather than skips: its whole subject is a shape no other fixture in this tree " &
  "has, so a skipped run is a green that means nothing."

var asserted = 0
template ck(condition: untyped) =
  inc asserted
  check condition
template expectCount(expected: int) =
  if asserted != expected:
    checkpoint("assertion count is " & $asserted & ", expected " & $expected)
  check asserted == expected

# THE PINNED RELEASE THE DELTA CASES RE-DERIVE FeeJuice FROM; see the suite "a judged
# class its capture offers no bundle for" below for why it is the real release and how
# it is found.
const Release53 = AllowedRelease(name: "@aztec/protocol-contracts",
  version: "5.3.0-nightly.20260819",
  integrity: "sha512-K7nhMmz4AmyXVFFV/9J6p0lhXbAX5WZR6N+9raCPYpx8CRdEFwFRxCBLfrcIkWvj0DeMRmVCG3MLsbHm5Ow0vg==")
let rederiveTool = currentSourcePath().parentDir.parentDir / "tools" / "chain" /
                   "rederive-class.mjs"

const Release53Var = "BT_PROTOCOL_CONTRACTS_53_TGZ"
  ## Where the release tarball comes from, and the only place: the flake's fixed-output
  ## fetch of it, which `nix develop` exports under this name.

let tarball53 = releaseTarballFromEnv(Release53Var, Release53.name & "@" & Release53.version)
proc realRederiver(): Rederiver =
  ## Re-derives the pinned release from its local tarball and never fetches: any other
  ## release is `ok: false` without the tool being started.
  nodeRederiver(rederiveTool, proc (r: AllowedRelease): string =
    (if r.name == Release53.name and r.version == Release53.version: tarball53 else: ""))

let feeJuice53 = realRederiver()(Release53, "FeeJuice")
doAssert feeJuice53.ok, "the 5.3.0-nightly protocol contracts release could not be " &
  "re-derived from $" & Release53Var & " (" & feeJuice53.why & "). This suite REFUSES " &
  "rather than skips."

# THE DEBUG DIGEST EVERY BUNDLE A CAPTURE OFFERS IS RECOMPUTED FROM (SEC-962): the shared
# rule, run by the tool the ingest runs in production. Every ingest below is given it; a
# case about its absence passes `debugDigest: nil` itself.
let debugDigestTool = currentSourcePath().parentDir.parentDir / "tools" / "chain" /
                      "debug-digest.mjs"
let testDigester = nodeDebugDigester(debugDigestTool)

proc ruleIdsIn(text: string): seq[string] =
  ## Every §5 rule id this text cites, in the order the contract states them.
  ##
  ## ONE PREDICATE, USED BY BOTH THE ASSERTION AND ITS CONTROL. "A failure names
  ## the rule" and "a clean run names none" are the two directions of one
  ## question, and writing them as two pieces of code lets the control agree with
  ## itself while the rule is broken.
  for id in contractRuleIds():
    if ("[" in text) and ((" " & id & "]") in text): result.add id

proc tempOut(tag: string): string =
  result = getTempDir() / ("bt-chainsnap-" & tag & "-" & $getCurrentProcessId())
  removeDir result
  createDir result

proc writeSnapshot(dir: string, doc: JsonNode) =
  ## Write a constructed snapshot, with §5.2's tally DERIVED from the rows beside
  ## it rather than written out at each site.
  ##
  ## `counts` is required and the reader now checks it against those rows
  ## (`S5-COUNTS-ROWS`, `S5-COUNTS-RECONCILE`) — a tally that is not recomputed is
  ## a tally that survives the rows it described, which is the detector reading
  ## clean on the one condition it detects. Deriving it here is the same rule
  ## `tools/chain/lib/recount.mjs` applies on the producer side; a fixture that
  ## needs a WRONG tally states one explicitly after calling this.
  createDir dir
  var d = doc
  if d{"counts"} == nil or d["counts"].len == 0:
    var counts = %*{"blocks": d{"blocks"}.len, "transactions": d{"transactions"}.len}
    if d{"format"}.getStr == "blocktracer/chain-snapshot@2":
      counts["accountedFor"] = %d{"transactions"}.len
    d["counts"] = counts
  writeFile(dir / "snapshot.json", pretty(d, 1))

# ───────────────────────────────────────────────────────────────────────────
suite "the live mainnet capture the reader used to raise KeyError on":
  asserted = 0

  test "the fixture really is the shape the defect needed — otherwise this is vacuous":
    let snap = parseJson(readFile(liveMainnet / "snapshot.json"))
    let prov = snap["provenance"]
    # THE THREE PROPERTIES THAT MAKE IT THE SUBJECT. If a later edit supplies
    # `l1ChainId`, the reproduction below stops reproducing anything and this
    # arm says so instead of passing quietly.
    ck "l1ChainId" notin prov
    ck "nodeVersion" in prov          # so the arm is about ONE absent member
    ck snap["format"].getStr == "blocktracer/chain-snapshot@1"
    ck snap["provenance"]["chain"].getStr == "aztec-mainnet"
    ck snap["blocks"].len == 403
    ck snap["transactions"].len == 9
    # A genuine pre-ING-3 capture: not one untraced row carries a member.
    var withReason = 0
    for t in snap["transactions"]:
      if t{"refusalReason"}.getStr.len > 0: inc withReason
    ck withReason == 0

  test "ingestSnapshot no longer raises on it, and publishes the whole capture":
    let outDir = tempOut("mainnet")
    defer: removeDir outDir
    # NOT `expect nothing` — the raise this replaces was a `KeyError` from inside
    # `std/json`, and a bare `try` that swallowed it would make the arm pass on a
    # reader that still crashed differently. The result is asserted instead.
    let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: liveMainnet,
                                          generation: "1", scope: isFull))
    ck ing.chain == "aztec-mainnet"
    ck ing.blocks == 403
    ck ing.transactions == 9
    ck ing.withTrace == 0
    ck ing.pruned == 9
    ck fileExists(outDir / "d" / "aztec-mainnet" / "g" / "1" / "summary.json")

  test "the absent member is published as null, not invented and not dropped":
    let outDir = tempOut("mainnet-summary")
    defer: removeDir outDir
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: liveMainnet,
                                        generation: "1", scope: isFull))
    let summary = parseJson(readFile(
      outDir / "d" / "aztec-mainnet" / "g" / "1" / "summary.json"))
    let prov = summary["provenance"]
    # A NULL AND NOT AN ABSENCE. `prov{key}` returns a nil `JsonNode` for a
    # missing key and `std/json`'s `toUgly` dereferences it without a nil check,
    # so the naive fix trades a KeyError for a segfault. An explicit null says
    # "the capture did not record it"; a vanished key says nothing at all.
    ck "l1ChainId" in prov
    ck prov["l1ChainId"].kind == JNull
    # …and the three beside it, which the capture DID record, travel through.
    ck prov["nodeVersion"].getStr == "5.2.0"
    # The capture carries an endpoint; the published summary must NOT (§4.9: no node URL is
    # ever published).
    ck not prov.hasKey("endpoint")
    ck prov["capturedAt"].getStr.len > 0

  expectCount(18)

# ───────────────────────────────────────────────────────────────────────────
suite "the format token is a gate, and it says which shape it is gating":
  asserted = 0

  test "the policy both languages read":
    ck currentSnapshotFormat() == "blocktracer/chain-snapshot@4"
    ck isReadableSnapshotFormat("blocktracer/chain-snapshot@1")
    ck isReadableSnapshotFormat("blocktracer/chain-snapshot@2")
    ck isReadableSnapshotFormat("blocktracer/chain-snapshot@3")
    ck isReadableSnapshotFormat("blocktracer/chain-snapshot@4")
    ck not isReadableSnapshotFormat("blocktracer/chain-snapshot@5")
    ck not isReadableSnapshotFormat("")
    # CPC-7: `@3` is `@2` plus §5.3's stated facts, and only `@3` PROMISES them.
    ck snapshotRequiresStatedFacts("blocktracer/chain-snapshot@3")
    ck not snapshotRequiresStatedFacts("blocktracer/chain-snapshot@2")
    ck not snapshotRequiresStatedFacts("blocktracer/chain-snapshot@1")
    ck snapshotRequiresRefusalReason("blocktracer/chain-snapshot@3")
    # L6: `@4` is `@3`'s members plus one prohibition, so it promises the same.
    ck snapshotRequiresStatedFacts("blocktracer/chain-snapshot@4")
    ck snapshotRequiresRefusalReason("blocktracer/chain-snapshot@4")
    # THE WHOLE CONTENT OF THE BUMP. ING-3 made `refusalReason` mandatory on
    # every untraced row — `auditRefusals` refuses a snapshot without it, in the
    # write path of every producer — while the token stayed `@1` and this reader
    # went on treating the member as optional. So the two halves of the seam
    # disagreed about whether the field was required and the artifact's own
    # version token said nothing either way.
    ck snapshotRequiresRefusalReason("blocktracer/chain-snapshot@2")
    ck not snapshotRequiresRefusalReason("blocktracer/chain-snapshot@1")
    # The three populations, which the mandatory-member gate ranges over.
    ck isUntracedSnapshotOutcome("pruned")
    ck isUntracedSnapshotOutcome("not-attempted")
    ck isChainAbsentSnapshotOutcome("private-only")
    ck not isUntracedSnapshotOutcome("private-only")
    ck isTracedSnapshotOutcome("replayed")
    ck not isUntracedSnapshotOutcome("replayed")

  test "an unknown token is refused BY NAME and nothing is read":
    # §3: "the site-generator and the conformance validator refuse a version they
    # do not support rather than misreading it." §5.2: refused by name "rather
    # than attempting a partial read".
    let dir = tempOut("bad-format")
    defer: removeDir dir
    writeSnapshot(dir, %*{
      "format": "blocktracer/chain-snapshot@99",
      "provenance": {"kind": "live-capture", "chain": "aztec-testnet"},
      "window": {"tip": 10, "finalized": 5, "blocks": 5},
      "counts": {}, "blocks": [], "transactions": [],
    })
    let outDir = tempOut("bad-format-out")
    defer: removeDir outDir
    var said = ""
    try:
      discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                          generation: "1", scope: isFull))
    except ValueError as e:
      said = e.msg
    ck said.len > 0
    ck "blocktracer/chain-snapshot@99" in said        # named
    ck "blocktracer/chain-snapshot@2" in said         # and what IS accepted
    ck "migrate-refusal-reasons" in said              # and the way forward
    # NOTHING WAS WRITTEN. "Refused rather than partially read" is a claim about
    # the tree, so it is checked against the tree.
    ck not dirExists(outDir / "d")

  test "`@2` REQUIRES the member on an untraced row, and `@1` does not":
    # The same rows under the two tokens. This is the difference the bump names,
    # and asserting it in both directions is what stops the token being a label:
    # a reader that accepted both identically would leave `@1` meaning two things
    # exactly as before.
    proc snapWith(format: string): JsonNode =
      %*{
        "format": format,
        # §5.3's facts, which a producer states and the reader no longer supplies.
        # They are written out here rather than imported from anywhere, because
        # this snapshot is playing the part of a producer and a producer that got
        # them from the reader's own module would be the constant coming back.
        "provenance": {"kind": "live-capture", "chain": "aztec-testnet",
                       "label": "t", "endpoint": "http://x", "capturedAt": "2026-09-12",
                       "nodeVersion": "5.2.0", "runtimeCommit": "deadbeefdeadbeef",
                       "recorder": {"id": "aztec-avm", "traceSchema": "some-schema/1"},
                       "prestateStrategy": "hydrated-from-node"},
        "window": {"tip": 12, "finalized": 10, "replayableFrom": 11,
                   "replayableTo": 12, "blocks": 2},
        "counts": {},
        "blocks": [
          {"number": 11, "hash": "0xb11", "time": 1788000000, "transactions": ["0xaa"],
           "archiveRoot": "0xa11", "parentArchiveRoot": "0xa10"},
        ],
        "transactions": [
          # UNTRACED AND CARRYING NO `refusalReason`. Exactly the shape every
          # pre-ING-3 capture has, and exactly what `@2` forbids.
          {"txHash": "0xaa", "blockNumber": 11, "txIndexInBlock": 0, "revertCode": 0,
           "transactionFee": "0x1",
           "cost": [{"name": "fee", "used": "0x1", "unit": "u", "token": "T"}],
           "executions": [{"selector": "only"}],
           "bodyRetained": false, "effectVisible": true,
           "firstInBlock": true, "outcome": "pruned",
           "reason": "The node no longer serves this transaction's body."},
        ],
      }

    # `@1`: read, and read WHOLE. The member is optional there, which is the
    # behaviour that let the pre-ING-3 corpus be published at all.
    block:
      let dir = tempOut("v1-ok")
      defer: removeDir dir
      let outDir = tempOut("v1-ok-out")
      defer: removeDir outDir
      writeSnapshot(dir, snapWith("blocktracer/chain-snapshot@1"))
      let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                            generation: "1", scope: isFull))
      ck ing.transactions == 1
      ck ing.pruned == 1
      # READ WHOLE, not skipped: the row reached the published tree with its own
      # sentence. §5.2 forbids a partial read, and "we accepted the token and
      # dropped the rows" would be one.
      let overlay = parseJson(readFile(outDir / "d" / "aztec-testnet" / "ts" / "1" /
                                       shardKeyFor("hex", "0xaa") / "0xaa.json"))
      ck overlay["trace"]["availability"].getStr == "absent"
      ck "no longer serves" in overlay["trace"]["reason"].getStr
      ck overlay["trace"]{"refusalReason"}.getStr.len == 0

    # `@2`: the same rows are REFUSED, naming the row and the requirement.
    block:
      let dir = tempOut("v2-bad")
      defer: removeDir dir
      let outDir = tempOut("v2-bad-out")
      defer: removeDir outDir
      writeSnapshot(dir, snapWith("blocktracer/chain-snapshot@2"))
      var said = ""
      try:
        discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                            generation: "1", scope: isFull))
      except ValueError as e:
        said = e.msg
      ck said.len > 0
      ck "carries no refusalReason" in said
      ck "blocktracer/chain-snapshot@2" in said
      ck "migrate-refusal-reasons" in said

    # AND `@2` ACCEPTS THE SAME ROWS WITH THE MEMBER, which is the control. A
    # gate that refused everything would satisfy the arm above and be useless.
    block:
      let dir = tempOut("v2-ok")
      defer: removeDir dir
      let outDir = tempOut("v2-ok-out")
      defer: removeDir outDir
      let doc = snapWith("blocktracer/chain-snapshot@2")
      doc["transactions"][0]["refusalReason"] = %"body-unavailable"
      writeSnapshot(dir, doc)
      let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                            generation: "1", scope: isFull))
      ck ing.transactions == 1
      ck ing.pruned == 1
      let summary = parseJson(readFile(
        outDir / "d" / "aztec-testnet" / "g" / "1" / "summary.json"))
      ck summary["refusals"]["byReason"]["body-unavailable"].getInt == 1

    # …and a CHAIN-ABSENT row must carry no member on `@2` either, which is the
    # other half of the asymmetry: the closed set is a set of things WE did.
    block:
      let dir = tempOut("v2-private")
      defer: removeDir dir
      let outDir = tempOut("v2-private-out")
      defer: removeDir outDir
      let doc = snapWith("blocktracer/chain-snapshot@2")
      doc["transactions"][0]["outcome"] = %"private-only"
      doc["transactions"][0]["reason"] =
        %"This transaction has no public execution to trace."
      writeSnapshot(dir, doc)
      let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                            generation: "1", scope: isFull))
      ck ing.transactions == 1
      let overlay = parseJson(readFile(outDir / "d" / "aztec-testnet" / "ts" / "1" /
                                       shardKeyFor("hex", "0xaa") / "0xaa.json"))
      ck overlay["trace"]["availability"].getStr == "absent"
      ck overlay["trace"]{"refusalReason"}.getStr.len == 0

  # 38 → 41 (L6): `@4` is readable and `@5` is the first token that is not (+1),
  # and `@4` promises the stated facts and `refusalReason` (+2).
  expectCount(41)

# ───────────────────────────────────────────────────────────────────────────
suite "the committed captures declare the token whose members they carry":
  asserted = 0

  test "every capture under client/fixtures/chain/ is the current token, or held, and meets it":
    let chainFixtures = currentSourcePath().parentDir.parentDir /
                        "client" / "fixtures" / "chain"
    var checked = 0
    for kind, path in walkDir(chainFixtures):
      if kind != pcDir: continue
      let p = path / "snapshot.json"
      if not fileExists(p): continue
      inc checked
      let snap = parseJson(readFile(p))
      let fmt = snap["format"].getStr
      ck isReadableSnapshotFormat(fmt)
      # THE CURRENT TOKEN, unless a row carries a value it retired (L6): such a
      # capture is HELD at the newest token that allows it, because §5.2a never
      # rewrites an older snapshot. So the hold-out is checked by its CONTENT —
      # a capture held at `@3` with no retired row would be a migration not run.
      var retiredHere = 0
      for t in snap["transactions"]:
        for (member, field) in [("transactions[].outcome", "outcome"),
                                ("transactions[].refusalReason", "refusalReason")]:
          if snapshotRetiredRule(currentSnapshotFormat(), member,
                                 t{field}.getStr).len > 0:
            inc retiredHere
      ck (fmt == currentSnapshotFormat()) == (retiredHere == 0)
      if fmt != currentSnapshotFormat():
        ck fmt == "blocktracer/chain-snapshot@3"
      # AND IT MEETS WHAT IT CLAIMS. A tree that claimed `@2` while carrying a
      # row `@2` forbids would be the same ambiguity `@1` had, one version on.
      var missing = 0
      var absentWithId = 0
      for t in snap["transactions"]:
        let outcome = t{"outcome"}.getStr
        if isUntracedSnapshotOutcome(outcome) and t{"refusalReason"}.getStr.len == 0:
          inc missing
        if isChainAbsentSnapshotOutcome(outcome) and "refusalReason" in t:
          inc absentWithId
      ck missing == 0
      ck absentWithId == 0
      # `counts.accountedFor` is the figure that has to equal `transactions`:
      # the four outcome lines are not a partition and never were.
      ck snap["counts"]["accountedFor"].getInt == snap["transactions"].len
      # AND `@3`'s OWN PROMISE (CPC-7): §5.3's four facts, every one present —
      # the same absence tests the reader refuses on, so a capture stamped `@3`
      # over a row with no `cost` fails here by count rather than at ingest.
      ck snapshotRequiresStatedFacts(fmt)
      var factsMissing = 0
      let prov = snap{"provenance"}
      let rec = (if prov == nil: nil else: prov{"recorder"})
      if rec == nil or rec{"id"}.getStr.len == 0 or rec{"traceSchema"}.getStr.len == 0:
        inc factsMissing
      if prov == nil or prov{"prestateStrategy"}.getStr.len == 0: inc factsMissing
      for t in snap["transactions"]:
        if t{"cost"} == nil: inc factsMissing
        let ex = t{"executions"}
        if ex == nil or ex.kind != JArray or ex.len == 0: inc factsMissing
      ck factsMissing == 0
    ck checked == 3

  # 22 → 23 (L6): the one capture held at `@3` by its content adds the check that
  # it is held at `@3` and nowhere else.
  expectCount(23)

# ═══════════════════════════════════════════════════════════════════════════════
#  A REFUSAL NAMES THE RULE IN §5 IT ENFORCES — one snapshot per rule, and the
#  same snapshot repaired.
# ═══════════════════════════════════════════════════════════════════════════════
#
# WHY EVERY RULE GETS ITS OWN SUBJECT. The reader used to refuse a non-conforming
# snapshot wherever it happened to notice: a sentence about the symptom, with
# nothing in it a producer could look up. `Data-Contract.md` §5's rules now carry
# identifiers (`tools/chain/snapshot-contract.json`), the reader cites them, and
# what makes that a property of the TREE rather than of a comment is one subject
# per rule, each violating exactly that rule and no other.
#
# AND THE REPAIRED CONTROL, WHICH IS THE HALF THAT MAKES IT AN ATTRIBUTION. A
# fixture can be refused for being malformed in general — a missing directory, a
# temp path, a truncated file — and the refusal would still name whichever rule
# the reader reached first. So each case is staged TWICE from the same pristine
# capture: once with its single violation, which must be refused CITING ITS OWN
# RULE, and once without it, which must ingest. The difference between the two is
# one edit, so the citation is attributable to that edit.
#
# THE SUBJECT IS A REAL COMMITTED CAPTURE, not a constructed one. `aztec-testnet-
# frames` is 26 blocks, 8 transactions, six containers, and it carries all four
# row-named sidecar kinds — instruction listings, position streams, call traces
# and a source bundle — so the §5.4 rules have real bytes to be violated in
# rather than a literal written by whoever was thinking about the rule.
#
# NO MOCKS. Everything below drives the real `ingestSnapshot` over a real capture
# on a real temporary directory; the only synthesis is the single edit each case
# makes, which is the subject.

let framesCapture = currentSourcePath().parentDir.parentDir /
                    "client" / "fixtures" / "chain" / "aztec-testnet-frames"

doAssert fileExists(framesCapture / "snapshot.json"),
  "client/fixtures/chain/aztec-testnet-frames is missing; every rule case below " &
  "would have no subject, so this refuses rather than skips"

proc copyCapture(dest: string) =
  removeDir dest
  createDir dest
  for kind, path in walkDir(framesCapture):
    let name = path.extractFilename
    if kind == pcDir: copyDir(path, dest / name)
    elif kind == pcFile: copyFile(path, dest / name)
  # THE CASES START FROM A CLASS WHOSE RECORDS STATE NO BINDING. The committed capture's
  # FeeJuice records are bound (`tools/chain/bind-pinned-records.mjs`: the pinned
  # release's binding and pin, and its debug information re-derived from the release),
  # so the copy removes `binding` and `pin` from them, which is the capture as the runtime
  # that recorded it wrote it; each case then states what it tests. The committed,
  # bound capture is ingested as it is by its own case ("the committed capture, bound
  # to the pinned release, is shown").
  #
  # THE FeeJuice BUNDLE CARRIES ITS DEBUG INFORMATION, as a bundle the current runtime
  # writes does (aztec-avm-runtime `SourceBundle.debugSymbols` / `fileMap`), and every
  # record states the digest the shared rule gives over it. Re-derived here from the
  # release, independently of the tool that bound the committed records, so a case
  # that shows the class is about the rule it tests and not about the digest.
  const feeJuiceClass = "0x1f85d8b901a87b3fa9b93a44ab569ca2f5eb62412dfd58c894fdfff218be11a4"
  for kind, sp in walkDir(dest / "sources"):
    if kind != pcFile or not sp.endsWith(".json"): continue
    var doc = parseJson(readFile(sp))
    var touched = false
    for b in doc{"bundles"}.getElems:
      if b{"codeHash"}.getStr == feeJuiceClass:
        for k in ["binding", "pin"]:
          if b.hasKey(k): b.delete(k)
        b["debugSymbols"] = feeJuice53.debugSymbols.copy
        b["fileMap"] = feeJuice53.fileMap.copy
        b["debugDigest"] = %feeJuice53.debugDigest
        touched = true
    if touched: writeFile(sp, $doc)
  let snapPath = dest / "snapshot.json"
  var snap = parseJson(readFile(snapPath))
  for t in snap["transactions"]:
    if t{"artifacts"} == nil or t["artifacts"].kind != JArray: continue
    for a in t["artifacts"]:
      if a{"contractClassId"}.getStr == feeJuiceClass and a.hasKey("debugDigest"):
        for k in ["binding", "pin"]:
          if a.hasKey(k): a.delete(k)
        a["debugDigest"] = %feeJuice53.debugDigest
  writeFile(snapPath, pretty(snap, 1))

proc firstOutcome(doc: JsonNode, want: string): JsonNode =
  for t in doc["transactions"]:
    if t["outcome"].getStr == want: return t
  nil

const PositionedTx =
  "0x0a807e4e9909fc66ceeb52e4192406077a06ce378ab9e00717555fbd41b50592"
  ## The one row in this capture with a position stream and a source bundle, so
  ## the §5.4 source and position rules have a subject that reaches them.
const SidecarOnlyTx =
  "0x0843f42e2d1624f2b0566c73e16a88265e645a7957282ce228b91bd20b07f9cf"
  ## A second replayed row, whose own artifact entries a case removes so that it is
  ## known only through the artifact-resolution sidecar.

# THE BINDING RECORDS THE SOURCE-DISPLAY RULE READS (tools/chain/source-display.json),
# for the cases below that need the committed capture's FeeJuice class SHOWN: the
# capture was written by a runtime that states no binding, so as committed it is
# shown at the bytecode level. The records written are the shape the runtime that
# states them writes (aztec-avm-runtime `replay/src/artifact_resolution.ts`
# `sourceBundlesFor`, and the `--json` report of `replay_settled_transaction.mjs`),
# and the two pins are the ones the table records from the pinned runtimes' lockfiles.
const
  ShownClass = "0x1f85d8b901a87b3fa9b93a44ab569ca2f5eb62412dfd58c894fdfff218be11a4"
  ShownChain = "aztec-testnet-frames"
  ShownAddress = "0x0000000000000000000000000000000000000000000000000000000000000003"
  Origin53 = "npm:@aztec/protocol-contracts@5.3.0-nightly.20260819 FeeJuice"
  Origin60 = "npm:@aztec-labs/protocol-contracts@6.0.0 FeeJuice"

proc pinJson(name, version, integrity: string): JsonNode =
  %*{"name": name, "version": version, "integrity": integrity}

let Pin53 = pinJson("@aztec/protocol-contracts", "5.3.0-nightly.20260819",
  "sha512-K7nhMmz4AmyXVFFV/9J6p0lhXbAX5WZR6N+9raCPYpx8CRdEFwFRxCBLfrcIkWvj0DeMRmVCG3MLsbHm5Ow0vg==")
let Pin60 = pinJson("@aztec-labs/protocol-contracts", "6.0.0",
  "sha512-8wcD7vDKr7XxQDGpa1YOJTFioHmcRqQ7C5SNjs+3DWOQ37yqBWakkTJEcUOfTEwHElt5bzRmqKlOXhZFw8GzVA==")

proc setRecord(n: JsonNode, binding: string, pin: JsonNode, origin: string,
               refusal = "") =
  ## One record's binding members; an empty `binding` and a nil `pin` remove them.
  if binding.len > 0: n["binding"] = %binding
  elif n.hasKey("binding"): n.delete("binding")
  if pin != nil: n["pin"] = pin.copy
  elif n.hasKey("pin"): n.delete("pin")
  n["origin"] = %origin
  if refusal.len > 0: n["bindingRefusal"] = %refusal
  elif n.hasKey("bindingRefusal"): n.delete("bindingRefusal")

proc editBundle(dir: string, edit: proc (b: JsonNode)) =
  let sp = dir / "sources" / (PositionedTx & ".json")
  var doc = parseJson(readFile(sp))
  for b in doc["bundles"]:
    if b{"codeHash"}.getStr == ShownClass: edit(b)
  writeFile(sp, $doc)

proc editArtifact(dir: string, edit: proc (a: JsonNode)) =
  let snapPath = dir / "snapshot.json"
  var snap = parseJson(readFile(snapPath))
  for t in snap["transactions"]:
    if t{"txHash"}.getStr != PositionedTx: continue
    for a in t["artifacts"]:
      if a{"contractClassId"}.getStr == ShownClass: edit(a)
  writeFile(snapPath, pretty(snap, 1))

proc bindBoth(dir: string, binding: string, pin: JsonNode, origin: string,
              refusal = "") =
  ## The same binding on the artifact entry and on the bundle, as the runtime writes it.
  editBundle(dir, proc (b: JsonNode) = setRecord(b, binding, pin, origin))
  editArtifact(dir, proc (a: JsonNode) =
    setRecord(a, binding, pin, origin, refusal)
    a["bindingRefusal"] = (if refusal.len > 0: %refusal else: newJNull()))
  if refusal.len > 0:
    editBundle(dir, proc (b: JsonNode) = b["bindingRefusal"] = %refusal)

proc bindPinned(dir: string) = bindBoth(dir, "pinned-package", Pin53, Origin53)

proc violate(id, dir: string): string =
  ## Apply EXACTLY ONE violation of rule `id` to a pristine copy of the capture,
  ## and return the snapshot-relative path of the file that now carries it.
  ##
  ## THE PATH IS RETURNED BY THE PERTURBATION ITSELF rather than looked up in a
  ## table beside it. "The refusal names the offending path" is only checkable
  ## against the file the violation was actually written into, and a second list
  ## saying where each rule's subject lives is a second document that goes stale
  ## the first time a case moves — the same failure the case list above is an
  ## equality to prevent, one level down.
  let sp = dir / "snapshot.json"
  var doc = parseJson(readFile(sp))
  var wrote = true
  result = "snapshot.json"
  case id
  of "S5-SNAPSHOT-PRESENT":
    removeFile sp
    wrote = false
  of "S5-FORMAT-UNKNOWN":
    # `@5`, the first token this build does NOT read. It was `@3` until CPC-7
    # made `@3` readable and `@4` until L6 made `@4` readable; a planted token
    # that the reader came to accept would turn this arm into a measurement of
    # nothing.
    doc["format"] = %"blocktracer/chain-snapshot@5"
  of "S5-CHAIN-NAMED":
    doc["provenance"].delete("chain")
  of "S5-CHAIN-UNIQUE":
    wrote = false                      # staged in the output tree, not the input
    result = ""                        # …so the offending path is not in this tree
  of "S5-MEMBERS-REQUIRED":
    doc.delete("window")
  of "S5-ROW-MEMBERS-REQUIRED":
    # A required member INSIDE a row, which used to fail as `std/json`'s own
    # `key not found: hash` from a stack naming neither the reader nor the rule.
    doc["blocks"][0].delete("hash")
  of "S5-COUNTS-PRESENT":
    doc["counts"] = newJArray()
  of "S5-COUNTS-ROWS":
    doc["counts"]["transactions"] = %(doc["transactions"].len + 1)
  of "S5-COUNTS-RECONCILE":
    doc["counts"]["accountedFor"] = %(doc["transactions"].len + 1)
  of "S5-BLOCKS-ORDER":
    # THE FIRST TWO ENTRIES SWAPPED, which is one ascending pair and nothing
    # else. Reversing the array would also be a violation and would be a much
    # bigger edit — every pair ascending — and "one edit" is what makes the
    # citation attributable. The heights are untouched, so the counts still
    # reconcile and the block bodies are still the ones the rows name.
    var swapped = newJArray()
    swapped.add doc["blocks"][1]
    swapped.add doc["blocks"][0]
    for i in 2 ..< doc["blocks"].len: swapped.add doc["blocks"][i]
    doc["blocks"] = swapped
  of "S5-BLOCK-REPLACES":
    # THE NEWEST BLOCK NAMES ITSELF as the block it replaced: the one value the member may
    # never hold, and the only edit.
    doc["blocks"][0]["replaces"] = doc["blocks"][0]["hash"]
  of "S5-CONTAINER-BYTES":
    # A FIGURE THAT IS WRONG RATHER THAN ABSENT. `containerBytes` is required of
    # a traced row and taken by an unguarded subscript, so deleting it reaches
    # the generated row-member rule; what this rule owns is a figure that does
    # not measure the file beside it. `+ 1` rather than a round number, so the
    # subject cannot pass by coincidence on a container that happens to be that
    # size.
    let row = firstOutcome(doc, "replayed")
    row["containerBytes"] = %(row["containerBytes"].getInt + 1)
  of "S5-OUTCOME-CLOSED":
    # THE FOURTH BUCKET, PLANTED. `no-public-execution` is the token a recorder
    # team reached for from outside — a chain-independent name for the fact
    # `private-only` names in Aztec's vocabulary — and it is the token that
    # ingested clean before this rule existed. It is used here deliberately:
    # the subject is the exact string that was measured getting through.
    firstOutcome(doc, "private-only")["outcome"] = %"no-public-execution"
  of "S5-RECORDER-LABEL-UNIQUE":
    doc["provenance"]["runtimeCommit"] = %"0123456789aaaaaa"
    firstOutcome(doc, "replayed")["recordedBy"] = %"0123456789bbbbbb"
  of "S5-CONTAINER-NONEMPTY":
    result = firstOutcome(doc, "replayed")["container"].getStr
    writeFile(dir / result, "")
    wrote = false
  of "S5-CONTAINER-NOT-PREENCODED":
    # ALREADY ENCODED, which is only a violation when publication will encode —
    # see `encodingFor` below. The row's `containerBytes` moves WITH the file,
    # because this rule's whole point is that the length check agrees and cannot
    # see the condition; leaving the old figure would reach `S5-CONTAINER-BYTES`
    # instead and the citation below would be about a different rule.
    let rel = firstOutcome(doc, "replayed")["container"].getStr
    let enc = encodeContainer(readFile(dir / rel), ceBrotli)
    doAssert enc.ok,
      "S5-CONTAINER-NOT-PREENCODED needs a brotli encoder to build its subject, and " &
      "this suite REFUSES rather than skipping: " & enc.why
    writeFile(dir / rel, enc.data)
    firstOutcome(doc, "replayed")["containerBytes"] = %enc.data.len
    result = rel
  of "S5-REASON-REQUIRED":
    firstOutcome(doc, "private-only").delete("reason")
  of "S5-REFUSALREASON-REQUIRED":
    # An UNTRACED row with no member, which is the whole content of the `@1`→`@2`
    # bump. This capture has none of its own, so one chain-absent row is moved
    # into the untraced population and nothing else is touched.
    firstOutcome(doc, "private-only")["outcome"] = %"pruned"
  of "S5-REFUSALREASON-CLOSED":
    let row = firstOutcome(doc, "private-only")
    row["outcome"] = %"pruned"
    row["refusalReason"] = %"the-body-was-eaten-by-a-dog"
  of "S5-REFUSALREASON-FORBIDDEN":
    firstOutcome(doc, "private-only")["refusalReason"] = %"body-unavailable"
  of "S5-NOT-FIRST-IN-BLOCK-RETIRED":
    # L6: the capture is `@4`, which prohibits the retired member, and one row is
    # given it as both its outcome and its member — the row a pre-L6 producer
    # wrote for an index > 0 transaction. The reader refuses it before any other
    # rule reads the row.
    let row = firstOutcome(doc, "private-only")
    row["outcome"] = %"not-first-in-block"
    row["refusalReason"] = %"not-first-in-block"
  of "S5-BUNDLE-REQUIRED":
    # THE BUNDLE FILE IS EMPTIED RATHER THAN DELETED, and the difference is the
    # rule's own reachability. Deleting it does NOT reach this refusal: the arm is
    # entered by a CLAIM (the capture measured source level, or a tool computed
    # coordinates) or by a MEASUREMENT (the recording positioned steps AND a bundle
    # is there), and this capture's positioned row measures `sourceLevel: false` —
    # so with the file gone the reader correctly publishes an instruction-level page
    # and refuses nothing. Measured: removing the file produces no refusal at all.
    # A bundle that is PRESENT and carries nothing is the violation §5.4 names.
    let p = dir / "sources" / (PositionedTx & ".json")
    var b = parseJson(readFile(p))
    b["bundles"] = newJArray()
    writeFile(p, $b)
    result = relativePath(p, dir)
    wrote = false
  of "S5-BUNDLE-KEYED":
    let p = dir / "sources" / (PositionedTx & ".json")
    var b = parseJson(readFile(p))
    b["bundles"][0].delete("codeHash")
    writeFile(p, $b)
    result = relativePath(p, dir)
    wrote = false
  of "S5-BUNDLE-NONEMPTY":
    let p = dir / "sources" / (PositionedTx & ".json")
    var b = parseJson(readFile(p))
    b["bundles"][0]["files"] = newJObject()
    writeFile(p, $b)
    result = relativePath(p, dir)
    wrote = false
  of "S5-INSTRUCTIONS-AGREE":
    let p = dir / "instructions" / (PositionedTx & ".json")
    var n = parseJson(readFile(p))
    n["steps"] = %(n["steps"].getInt - 1)
    writeFile(p, $n)
    result = relativePath(p, dir)
    wrote = false
  of "S5-POSITIONS-AGREE":
    let p = dir / "positions" / (PositionedTx & ".json")
    var n = parseJson(readFile(p))
    n["steps"] = %(n["steps"].getInt - 1)
    writeFile(p, $n)
    result = relativePath(p, dir)
    wrote = false
  of "S5-POSITIONS-COLUMNS":
    let p = dir / "positions" / (PositionedTx & ".json")
    var n = parseJson(readFile(p))
    var shorter = newJArray()
    for i in 1 ..< n["line"].len: shorter.add n["line"][i]
    n["line"] = shorter
    writeFile(p, $n)
    result = relativePath(p, dir)
    wrote = false
  of "S5-CALLTRACE-AGREE":
    let p = dir / "calltrace" / (PositionedTx & ".json")
    var n = parseJson(readFile(p))
    n["frames"] = %(n["frames"].getInt + 1)
    writeFile(p, $n)
    result = relativePath(p, dir)
    wrote = false
  of "S5-CALLTRACE-FRAMES":
    # `frames` still equals `callsOpened + 1`, so the rule above is satisfied and
    # this one is the only one broken: the stream declares frames it does not carry.
    let p = dir / "calltrace" / (PositionedTx & ".json")
    var n = parseJson(readFile(p))
    var shorter = newJArray()
    for i in 1 ..< n["frame"].len: shorter.add n["frame"][i]
    n["frame"] = shorter
    writeFile(p, $n)
    result = relativePath(p, dir)
    wrote = false
  of "S5-CALLTRACE-FOLD-NONEMPTY":
    let p = dir / "calltrace" / (PositionedTx & ".json")
    var n = parseJson(readFile(p))
    n["frame"][0]["foldedBy"] = %"a rule that closed an empty subtree"
    writeFile(p, $n)
    result = relativePath(p, dir)
    wrote = false
  of "S5-CALLTRACE-FOLD-TALLY":
    let p = dir / "calltrace" / (PositionedTx & ".json")
    var n = parseJson(readFile(p))
    n["foldedFrames"] = %0
    writeFile(p, $n)
    result = relativePath(p, dir)
    wrote = false
  of "S5-CALLTRACE-FOLD-BOUND":
    # The tally stays TRUE of the rows — only the bound is broken, so the rule
    # above cannot be the one that fires.
    let p = dir / "calltrace" / (PositionedTx & ".json")
    var n = parseJson(readFile(p))
    var steps = 0
    for f in n["frame"]:
      if f{"foldedBy"}.getStr("").len == 0: continue
      f["hiddenSteps"] = %5000
      steps += 5000
    n["foldedSteps"] = %steps
    writeFile(p, $n)
    result = relativePath(p, dir)
    wrote = false
  of "S5-SIDECAR-FORMAT-UNKNOWN":
    result = "artifact-resolution.json"
    writeFile(dir / result, $(%*{
      "format": "blocktracer/artifact-resolution@9",
      "chain": "aztec-testnet-frames", "transactions": []}))
    wrote = false
  of "S5-SIDECAR-DECIDED-CLASS":
    # The positioned transaction shows FeeJuice from its own entries; a second
    # transaction, known only through the sidecar, states another debug digest for it.
    result = "artifact-resolution.json"
    writeFile(dir / "snapshot.json", pretty(doc, 1))
    bindPinned(dir)
    var snap2 = parseJson(readFile(dir / "snapshot.json"))
    var fee = newJNull()
    for t in snap2["transactions"]:
      if t{"txHash"}.getStr == PositionedTx:
        for a in t["artifacts"]:
          if a{"contractClassId"}.getStr == ShownClass: fee = a.copy
    for t in snap2["transactions"]:
      if t{"txHash"}.getStr == SidecarOnlyTx: t.delete("artifacts")
    writeFile(dir / "snapshot.json", pretty(snap2, 1))
    fee["debugDigest"] = %("9".repeat(64))
    fee["admitted"] = %true
    fee["executedClassFrom"] = %"node-at-block"
    writeFile(dir / result, pretty(%*{
      "format": "blocktracer/artifact-resolution@1", "chain": ShownChain,
      "measuredBy": {"runtimeCommit": "44341aef94c6822ddf298ab9ab5eb399b05c7210"},
      "transactions": [{"txHash": SidecarOnlyTx, "artifacts": [fee]}]}, 1))
    doc = parseJson(readFile(dir / "snapshot.json"))
    wrote = false
  of "S5-SIDECAR-CHAIN":
    result = "artifact-resolution.json"
    writeFile(dir / result, $(%*{
      "format": "blocktracer/artifact-resolution@1",
      "chain": "some-other-chain", "transactions": []}))
    wrote = false
  of "S5-RECORDER-STATED":
    doc["provenance"].delete("recorder")
  of "S5-PRESTATE-STATED":
    doc["provenance"].delete("prestateStrategy")
  of "S5-PRESTATE-CLOSED":
    # PRESENT AND UNLISTED, which is the shape §1.4's rule is about: a producer
    # emitting a value outside the table is a gap in the table, not a producer
    # using a free-text field. Deleting the member would reach the rule above.
    doc["provenance"]["prestateStrategy"] = %"a-strategy-no-table-lists"
  of "S5-ORDERING-CLOSED":
    # PRESENT AND OUTSIDE THE SET. An ABSENT member means `blockIndex`, which is
    # what every tree published before the member existed was built as, so
    # deleting it reaches no rule at all. A value this reader cannot build is the
    # case the rule exists for: built as a height, it would publish the silently
    # wrong ordering Static-Site-Architecture.md §2.3 makes ordering a union to
    # prevent.
    doc["provenance"]["ordering"] = %"an-ordering-no-reader-builds"
  of "S5-IDENTITY-DECLARED":
    # PRESENT AND OUTSIDE THE SET. An ABSENT member states no identity and the
    # row carries none, so deleting it reaches no rule at all. A finality rule
    # no table lists is the case the rule exists for.
    doc["provenance"]["identity"] = %*{"finality": {"rule": "a-rule-no-table-lists"}}
  of "S5-VERSION-STATED":
    # A VERSION-ORDERED SNAPSHOT WHOSE ROWS STATE NO VERSION. The ordering is
    # in the set, so S5-ORDERING-CLOSED is satisfied and this rule is the only
    # one broken: built anyway, every row would be published with an id and an
    # order whose version is nothing.
    doc["provenance"]["ordering"] = %"globalVersion"
  of "S5-COST-VECTOR":
    # MALFORMED RATHER THAN ABSENT. Since CPC-7 an absent `cost` is ALSO this
    # rule's (a safe read with the refusal in front, no longer the generated
    # row-member pass), and the absent shape is driven on its own in the
    # "§5.3's facts" suite below; this arm keeps the ENTRY that names no
    # dimension, which is the part of the rule that is not about presence.
    firstOutcome(doc, "replayed")["cost"] = %*[{"used": "0x1", "unit": "u"}]
  of "S5-EXECUTIONS-NAMED":
    # Present and EMPTY: a row that holds no execution at all names none, and the
    # reader will not supply one. The ABSENT member reaches this rule too since
    # CPC-7, and is driven in the "§5.3's facts" suite below.
    firstOutcome(doc, "replayed")["executions"] = newJArray()
  of "S5-EXECUTIONS-ONE-TRACED":
    # Two executions and NEITHER carries a reason of its own, so nothing says
    # which of them the row's single container is a recording of.
    firstOutcome(doc, "replayed")["executions"] =
      %*[{"selector": "one"}, {"selector": "two"}]
  of "S5-IDENTIFIER-ENCODING-CLOSED":
    # PRESENT AND OUTSIDE THE SET, which is the shape §5.6's rule is about. An
    # ABSENT member is the §3.1 compatibility case and means `hex`, so deleting
    # it reaches no rule at all — the reader publishes exactly what it always did.
    doc["provenance"]["identifierEncoding"] =
      %*{"block": "hex", "transaction": "base32", "address": "hex"}
  of "S5-IDENTIFIER-ENCODING-SHARDABLE":
    # DECLARABLE AND NOT SHARDABLE, which is the OTHER §5.6 refusal and the
    # reason it is a rule of its own: `base64` IS a member of the closed set, so
    # the rule above has nothing to say about it. Its alphabet contains `/`.
    doc["provenance"]["identifierEncoding"] =
      %*{"block": "hex", "transaction": "base64", "address": "hex"}
  of "S5-SYSTEM-TRANSACTIONS":
    # A SYSTEM IDENTIFIER THAT IS ALSO A ROW, which is the overwrite the member
    # exists to prevent: §5.2 puts a transaction in `systemTransactions` exactly
    # because its identifier cannot key a `/tx/` object, so one listed there
    # AND published as a row is two statements about one page. The NEWEST block
    # is the subject, and the row named is the one that block already settles,
    # so the only thing this edit changes is the member it adds.
    let blk = doc["blocks"][0]
    blk["systemTransactions"] = %[blk["transactions"][0]]
  of "S5-ADDRESS-HISTORY-BELOW-WINDOW":
    # AN ENTRY INSIDE THE WINDOW, the shape the rule exists for: it would be a
    # transaction the address page lists twice, or one the window skipped.
    var lowest = high(int)
    for b in doc["blocks"]: lowest = min(lowest, b["number"].getInt)
    doc["addressHistory"] = %*[{"address": "0x" & "ab".repeat(20), "entries": [
      {"txHash": "0x" & "91".repeat(32), "blockNumber": lowest}]}]
  of "S5-CLASS-DECISIONS-DISAGREE":
    # The positioned transaction shows FeeJuice from its own entries; a transaction
    # without a trace lists FeeJuice with the committed entry, which states no
    # binding and so withholds it.
    var unbound = newJNull()
    for t in doc["transactions"]:
      if t{"txHash"}.getStr == PositionedTx:
        for a in t["artifacts"]:
          if a{"contractClassId"}.getStr == ShownClass: unbound = a.copy
    writeFile(dir / "snapshot.json", pretty(doc, 1))
    bindPinned(dir)
    doc = parseJson(readFile(dir / "snapshot.json"))
    for t in doc["transactions"]:
      if t{"outcome"}.getStr notin ["replayed", "divergent"]:
        t["artifacts"] = %*[unbound]
        # Recorded at its own block: the rule judges it, and it decides the class.
        t["contractReferenceBlock"] = t["blockNumber"]
        break
  of "S5-SOURCE-RECORDER-KNOWN":
    # A recorder tools/chain/source-display.json does not list, on a chain it judges.
    doc["provenance"]["recorder"]["id"] = %"another-recorder"
  of "S5-REBUILD-ARTIFACTS-AGREE":
    # An entry that names a source map with a digest its record file does not state.
    createDir dir / "rebuild"
    let body = $(%*{"artifacts": {"sourceMap:a::m": {"sha256": "11".repeat(32)}}})
    writeFile(dir / "rebuild" / "a--m.json", body)
    doc["rebuildRecords"] = %*[{"unit": "a::m", "path": "rebuild/a--m.json",
                                "sha256": sha256Hex(body),
                                "artifacts": {"sourceMap:a::m": {"path": "sourcemaps/a--m.json",
                                                                 "sha256": "22".repeat(32)}}}]
  of "S5-SOURCE-BINDING-AGREE":
    # The artifact entry states a binding the source bundle beside it does not.
    for t in doc["transactions"]:
      if t["txHash"].getStr != PositionedTx: continue
      for a in t["artifacts"]:
        if a{"resolved"}.getBool: a["binding"] = %"pinned-package"
  of "S5-POSITIONS-SCHEMA":
    let p = dir / "positions" / (PositionedTx & ".json")
    var n = parseJson(readFile(p))
    n.delete("schema")
    writeFile(p, $n)
    result = relativePath(p, dir)
    wrote = false
  else:
    doAssert false, "no violation is written for rule " & id
  if wrote: writeFile(sp, pretty(doc, 1))

proc prepareTree(id, outDir: string) =
  ## The one rule whose violation lives in the OUTPUT tree rather than the input:
  ## a slug this tree already publishes under another producer's kind.
  if id != "S5-CHAIN-UNIQUE": return
  let gen = outDir / "d" / "aztec-testnet-frames" / "g" / "1"
  createDir gen
  writeFile(outDir / "d" / "aztec-testnet-frames" / "current.json",
            $(%*{"chain": "aztec-testnet-frames", "generation": "1"}))
  writeFile(gen / "summary.json", $(%*{"provenance": {"kind": "demo"}}))

proc encodingFor(id: string): ContainerEncoding =
  ## ONE RULE IS CONDITIONAL ON THE PUBLICATION ENCODING, so its subject cannot be
  ## reached under the config every other case uses.
  ##
  ## `S5-CONTAINER-NOT-PREENCODED` says an already-encoded snapshot container is refused
  ## WHEN publication will pre-compress it, and only then — the shipped conformance
  ## template's magic-free ASCII placeholders are why (CCP-6 finding 4). Driving it under
  ## identity would reach no refusal at all, and driving every OTHER rule under `br`
  ## would change what forty cases publish in order to reach one.
  ##
  ## The same value is used for the violation AND for the repaired control below, so "one
  ## edit is the whole difference" stays true of this case as it is of the rest.
  if id == "S5-CONTAINER-NOT-PREENCODED": ceBrotli else: ceIdentity

const RuleCases = [
  "S5-SNAPSHOT-PRESENT", "S5-FORMAT-UNKNOWN", "S5-CHAIN-NAMED", "S5-CHAIN-UNIQUE",
  "S5-MEMBERS-REQUIRED", "S5-ROW-MEMBERS-REQUIRED", "S5-COUNTS-PRESENT", "S5-COUNTS-ROWS", "S5-COUNTS-RECONCILE",
  "S5-BLOCKS-ORDER", "S5-BLOCK-REPLACES",
  "S5-RECORDER-LABEL-UNIQUE", "S5-CONTAINER-NONEMPTY", "S5-CONTAINER-NOT-PREENCODED",
  "S5-CONTAINER-BYTES", "S5-REASON-REQUIRED",
  "S5-REFUSALREASON-REQUIRED", "S5-REFUSALREASON-CLOSED", "S5-REFUSALREASON-FORBIDDEN",
  "S5-NOT-FIRST-IN-BLOCK-RETIRED",
  "S5-OUTCOME-CLOSED",
  "S5-BUNDLE-REQUIRED", "S5-BUNDLE-KEYED", "S5-BUNDLE-NONEMPTY",
  "S5-SOURCE-RECORDER-KNOWN", "S5-SOURCE-BINDING-AGREE", "S5-REBUILD-ARTIFACTS-AGREE",
  "S5-INSTRUCTIONS-AGREE", "S5-POSITIONS-AGREE", "S5-POSITIONS-COLUMNS",
  "S5-CALLTRACE-AGREE", "S5-CALLTRACE-FRAMES", "S5-CALLTRACE-FOLD-NONEMPTY",
  "S5-CALLTRACE-FOLD-TALLY", "S5-CALLTRACE-FOLD-BOUND",
  "S5-SIDECAR-FORMAT-UNKNOWN", "S5-SIDECAR-CHAIN", "S5-SIDECAR-DECIDED-CLASS",
  "S5-CLASS-DECISIONS-DISAGREE",
  "S5-RECORDER-STATED", "S5-PRESTATE-STATED", "S5-PRESTATE-CLOSED",
  "S5-ORDERING-CLOSED", "S5-VERSION-STATED", "S5-IDENTITY-DECLARED",
  "S5-COST-VECTOR", "S5-EXECUTIONS-NAMED", "S5-EXECUTIONS-ONE-TRACED",
  "S5-POSITIONS-SCHEMA",
  "S5-IDENTIFIER-ENCODING-CLOSED", "S5-IDENTIFIER-ENCODING-SHARDABLE",
  "S5-SYSTEM-TRANSACTIONS", "S5-ADDRESS-HISTORY-BELOW-WINDOW",
]

suite "a refusal names the §5 rule it enforces, and the repaired snapshot ingests":
  asserted = 0

  test "the case list is the rule table — no rule is stated without a subject":
    # THE POPULATION, ASSERTED AS AN EQUALITY. A list of cases maintained beside a
    # table of rules is two documents; a rule added to the table and not here would
    # be a rule with no subject, and every claim about it below would be vacuous.
    let stated = contractRuleIds()
    var missing, extra: seq[string]
    for id in stated:
      if id notin RuleCases: missing.add id
    for id in RuleCases:
      if id notin stated: extra.add id
    if missing.len > 0: checkpoint("rules with no case: " & missing.join(", "))
    if extra.len > 0: checkpoint("cases naming no rule: " & extra.join(", "))
    ck missing.len == 0
    ck extra.len == 0
    ck stated.len == RuleCases.len
    ck stated.len >= 28

  test "each violation is refused CITING ITS OWN RULE AND NAMING THE OFFENDING PATH":
    # `Invalid tree` is not a report a recorder team can act on, and neither is a
    # rule id on its own: a producer holding a tree of files needs to know WHICH
    # FILE to open. Both halves are asserted here, per rule, and the path is the
    # one the perturbation returned — so a refusal that named some other file in
    # the tree would fail this rather than satisfy it.
    for id in RuleCases:
      let want = cite(id)
      # ── the violation ─────────────────────────────────────────────────────
      let badIn = tempOut("rule-in-" & id.toLowerAscii)
      let badOut = tempOut("rule-out-" & id.toLowerAscii)
      copyCapture(badIn)
      let where = violate(id, badIn)
      prepareTree(id, badOut)
      var said = ""
      try:
        discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: badOut, snapshotDir: badIn,
                                            generation: "1", scope: isFull,
                                            containerEncoding: encodingFor(id)))
      except CatchableError as e:
        said = e.msg
      if want notin said:
        checkpoint(id & ": expected a refusal citing " & want & ", got: " &
                   (if said.len == 0: "(no refusal at all)" else: said))
      ck want in said
      # ── …AND THE PATH ─────────────────────────────────────────────────────
      # One rule's subject is not in the snapshot tree at all: a slug already
      # published by another producer is a fact about the OUTPUT tree, so that is
      # the file its refusal has to name.
      let wantPath =
        if where.len == 0: badOut / "d" / "aztec-testnet-frames" / "current.json"
        else: badIn / where
      if wantPath notin said:
        checkpoint(id & ": the refusal names no path, or not " & wantPath &
                   ", got: " & said)
      ck wantPath in said
      removeDir badIn
      removeDir badOut

      # ── the same snapshot, repaired ───────────────────────────────────────
      # One edit is the whole difference between this and the case above, so the
      # citation is attributable to the rule rather than to the fixture.
      let okIn = tempOut("rule-ok-in-" & id.toLowerAscii)
      let okOut = tempOut("rule-ok-out-" & id.toLowerAscii)
      copyCapture(okIn)
      var published = false
      var why = ""
      try:
        discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: okOut, snapshotDir: okIn,
                                            generation: "1", scope: isFull,
                                            containerEncoding: encodingFor(id)))
        published = true
      except CatchableError as e:
        why = e.msg
      if not published: checkpoint(id & ": the repaired snapshot did not ingest: " & why)
      ck published
      removeDir okIn
      removeDir okOut

  test "CONTROL: a conforming tree produces NO rule id at all, from any of the three checks":
    # Without this the arm above is satisfied by a harness that prints every rule
    # every time. The predicate is `ruleIdsIn`, which is the SAME function the arm
    # above uses — two copies of one predicate let a control agree with itself
    # while the rule is broken.
    let okIn = tempOut("clean-in")
    let okOut = tempOut("clean-out")
    defer:
      removeDir okIn
      removeDir okOut
    copyCapture(okIn)
    var said = ""
    try:
      discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: okOut, snapshotDir: okIn,
                                          generation: "1", scope: isFull))
    except CatchableError as e:
      said = e.msg
    # every word the three checks say about this tree, in one string
    var everything = said
    for e in validateTree(okOut): everything.add " " & e
    let report = consumerConformance(localTree(okOut))
    for e in report.errors: everything.add " " & e
    let ids = ruleIdsIn(everything)
    if ids.len > 0: checkpoint("a conforming tree named: " & ids.join(", "))
    ck ids.len == 0
    ck said.len == 0
    ck report.ok
    # ANTI-VACUITY: the same predicate over a refusal finds exactly one id, so the
    # zero above is a measurement rather than a predicate that never matches.
    ck ruleIdsIn(cite("S5-COUNTS-ROWS") & "anything at all") == @["S5-COUNTS-ROWS"]

  test "a citation is a lookup, not decoration — the id resolves to §5's own sentence":
    for id in RuleCases:
      ck ruleStatement(id).len > 0
    # …and the prefix carries the section a reader opens, not only the id.
    ck cite("S5-FORMAT-UNKNOWN").startsWith("[§5.2 S5-FORMAT-UNKNOWN]")
    ck cite("S5-BUNDLE-REQUIRED").startsWith("[§5.4 S5-BUNDLE-REQUIRED]")
    ck cite("S5-REFUSALREASON-REQUIRED").startsWith("[§5.2a S5-REFUSALREASON-REQUIRED]")

  # 151 → 163: three rules added (S5-BLOCKS-ORDER, S5-CONTAINER-BYTES,
  # S5-OUTCOME-CLOSED), and each rule contributes exactly FOUR assertions — the
  # citation, the path, the repaired control, and the `ruleStatement` lookup in
  # the last test. 3 × 4 = 12. The case-list test's own arms are three regardless
  # of how many rules there are, which is why it is an equality rather than a
  # count.
  #
  # 171 → 175: ONE rule added (S5-CONTAINER-NOT-PREENCODED, CCP-6), and the same
  # arithmetic applies — 1 × 4 = 4.
  #
  # 175 → 179: ONE rule added (S5-ORDERING-CLOSED, `db3ab3a`), 1 × 4 = 4. That
  # commit added the rule to `tools/chain/snapshot-contract.json` and not to
  # `RuleCases`, so the equality above went red on `agents` and stayed red
  # unseen: this suite ran in no CI job until the `contract` job's `nimble test`
  # was made to run it.
  #
  # 179 → 183: ONE rule added (S5-SYSTEM-TRANSACTIONS, 2026-10-22), 1 × 4 = 4.
  # 183 → 187: ONE rule added (S5-ADDRESS-HISTORY-BELOW-WINDOW, 2026-10-23,
  # Recorder-Solana spine need (f)), 1 × 4 = 4.
  # 187 → 191: ONE rule added (S5-IDENTITY-DECLARED, 2026-11-03, the registry's
  # identity members), 1 × 4 = 4.
  # 191 → 195: ONE rule added (S5-VERSION-STATED, 2026-11-03, Aptos's
  # `globalVersion` ordering), 1 × 4 = 4.
  # 195 → 199: ONE rule added (S5-NOT-FIRST-IN-BLOCK-RETIRED, 2026-12-19,
  # L6, intra-block replay), 1 × 4 = 4.
  # 199 → 211: THREE rules added (S5-SOURCE-RECORDER-KNOWN, S5-SOURCE-BINDING-AGREE,
  # S5-REBUILD-ARTIFACTS-AGREE, SEC-962), 3 × 4 = 12.
  # 211 → 215: ONE rule added (S5-SIDECAR-DECIDED-CLASS, SEC-962), 1 × 4 = 4.
  # 215 → 219: ONE rule added (S5-CLASS-DECISIONS-DISAGREE, SEC-962), 1 × 4 = 4.
  # 219 → 223: ONE rule added (S5-BLOCK-REPLACES, a reorg's swapped block), 1 × 4 = 4.
  expectCount(223)

# ═══════════════════════════════════════════════════════════════════════════════
#  THE VERSION REFUSAL IS THE SAME STATEMENT IN BOTH HALVES OF THE CONTRACT
# ═══════════════════════════════════════════════════════════════════════════════
#
# §3.1 rule 1 governs BOTH halves of this seam and was implemented in only one of
# them. The producer half — `snapshot.json`'s `format` token — has always refused
# an unknown token by name and written nothing. The published half did not: the
# validator recorded "unsupported contract version N" as ONE FINDING and then
# went on walking the generation, checking every object in it against a schema
# they were not written to. That is the best-effort parse rule 1 forbids, wearing
# a report.
#
# So both halves are driven here, over the same capture, with the same two
# claims: the refusal NAMES what it found and what the build accepts, and NOTHING
# BEYOND IT IS READ OR WRITTEN. Each has the control rule 1 needs — the same
# subject at a supported version doing its whole job — because a reader that
# refused everything would satisfy the first half of every arm.
#
# NO MOCKS: the real `ingestSnapshot` and the real `validateTree`, over a real
# committed capture and the tree it produces.

suite "an unknown version is refused by name in both halves, and nothing is read":
  asserted = 0

  test "the producer half: a `@5` token is refused by name and writes NO object":
    # `@5`, not `@4`: L6 made `@4` readable (as CPC-7 did `@3`), so `@4` is now
    # the CONTROL below and the first unknown token is the next one.
    let dir = tempOut("v4-in")
    defer: removeDir dir
    copyCapture(dir)
    var doc = parseJson(readFile(dir / "snapshot.json"))
    doc["format"] = %"blocktracer/chain-snapshot@5"
    writeFile(dir / "snapshot.json", pretty(doc, 1))

    let outDir = tempOut("v4-out")
    defer: removeDir outDir
    var said = ""
    try:
      discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                          generation: "1", scope: isFull))
    except ValueError as e:
      said = e.msg
    ck said.len > 0
    ck "blocktracer/chain-snapshot@5" in said            # what it found
    ck "blocktracer/chain-snapshot@1" in said            # …and what it accepts
    ck "blocktracer/chain-snapshot@2" in said
    ck "blocktracer/chain-snapshot@3" in said
    ck "blocktracer/chain-snapshot@4" in said
    ck cite("S5-FORMAT-UNKNOWN") in said                 # …and the rule
    # NOT ONE OBJECT. "Refused rather than partially read" is a claim about the
    # tree, so it is counted against the tree rather than inferred from the raise.
    var written = 0
    for _ in walkDirRec(outDir): inc written
    ck written == 0

  test "…and the CONTROL: the same capture at a supported token writes its whole generation":
    # Without this the arm above is satisfied by a reader that refuses everything.
    # The capture is committed at `@4` since L6 moved it there (it carries no
    # retired value), so this is also the arm that shows `@4` READABLE rather than
    # merely listed — asserted on the copy, so a capture that drifted back to `@3`
    # cannot pass it.
    let dir = tempOut("v3-in")
    defer: removeDir dir
    copyCapture(dir)
    ck parseJson(readFile(dir / "snapshot.json"))["format"].getStr ==
         "blocktracer/chain-snapshot@4"
    let outDir = tempOut("v3-out")
    defer: removeDir outDir
    let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                          generation: "1", scope: isFull))
    ck ing.chain == "aztec-testnet-frames"
    ck ing.blocks == 26
    ck ing.transactions == 8
    ck ing.withTrace == 6
    # MEASURED, not guessed: this capture publishes 76 objects, and the figure is
    # stated as an equality so a producer change that silently published fewer
    # would fail here rather than passing a floor. It was 83 until 2026-12-03, when
    # the 8 per-transaction txstate objects became ONE per-epoch shard
    # (Static-Site-Architecture §2.1, amended 2026-12-02): 83 - 8 + 1.
    var written = 0
    for _ in walkDirRec(outDir): inc written
    # 73 since SEC-962: the committed capture states no binding, so its FeeJuice
    # bundle (the object and its `current.json`) and its positions are withheld.
    # 77 since every class the capture withholds is withdrawn by a pointer of its
    # own (FeeJuice and the three unresolved classes its traces ran).
    ck written == 77
    # The whole generation, not a fragment of one.
    let g = outDir / "d" / "aztec-testnet-frames" / "g" / "1"
    ck fileExists(g / "root.json")
    ck fileExists(g / "summary.json")
    # Per epoch now, so named by the epoch the capture's heights fall in; the root
    # lists them, and each listed shard exists.
    let maps = parseJson(readFile(g / "root.json"))["maps"]
    ck maps["height"].len > 0 and maps["height"].getElems.allIt(fileExists(outDir / it.getStr))
    ck maps["blocks"].len > 0 and maps["blocks"].getElems.allIt(fileExists(outDir / it.getStr))
    ck fileExists(outDir / "d" / "aztec-testnet-frames" / "current.json")
    ck fileExists(outDir / "registry" / "chains.v1.json")

  test "the published half: an unsupported contractVersion is refused and the generation is NOT walked":
    let dir = tempOut("pub-in")
    defer: removeDir dir
    copyCapture(dir)
    let outDir = tempOut("pub-out")
    defer: removeDir outDir
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))
    let rp = outDir / "d" / "aztec-testnet-frames" / "g" / "1" / "root.json"
    let genPrefix = "d/aztec-testnet-frames/g/1/"

    # ── A SECOND DEFECT, PLANTED INSIDE THE GENERATION, AS THE POSITIVE CONTROL ──
    #
    # "No other finding names a path under this generation" is satisfied by a
    # validator that walks nothing at all, and also by one pointed at the wrong
    # directory. So the tree is given a defect the walk can only find by GOING IN —
    # the generation's summary object removed, which `checkGeneration` loads from
    # `root.json`'s own `maps` — and that finding is required to appear while the
    # version is supported. The same tree with the version moved must then report the
    # version and NOT that finding: the walk stopped before it could look.
    removeFile(outDir / "d" / "aztec-testnet-frames" / "g" / "1" / "summary.json")
    let before = validateTree(outDir)
    var beforeInGen: seq[string]
    for e in before:
      if genPrefix in e: beforeInGen.add e
    if beforeInGen.len == 0:
      checkpoint("the planted defect produced no finding under " & genPrefix &
                 "; every claim below would be vacuous. errors: " & before.join(" | "))
    ck beforeInGen.len > 0
    ck anyIt(beforeInGen, "summary.json" in it)

    var root = parseJson(readFile(rp))
    root["contractVersion"] = %99
    writeFile(rp, root.pretty & "\n")
    let after = validateTree(outDir)

    var refusal = ""
    var otherInGen: seq[string]
    for e in after:
      if "unsupported contract version" in e: refusal = e
      elif genPrefix in e: otherInGen.add e
    ck refusal.len > 0
    ck "99" in refusal                                   # what it found
    ck "validator supports 1" in refusal                 # …and what it accepts
    ck "§3.1 rule 1" in refusal                          # …and the rule
    # NOTHING ELSE IN THAT GENERATION WAS READ — including the defect the walk DID
    # find one line up. This is the published half's equivalent of "no object
    # written", and it is the half the validator did not have: it used to record the
    # version error and keep walking.
    if otherInGen.len > 0: checkpoint("still walked: " & otherInGen.join(" | "))
    ck otherInGen.len == 0

  # 26 → 27 (L6): the refusal also names `@4` among the tokens it accepts.
  expectCount(27)

# ═══════════════════════════════════════════════════════════════════════════════
#  PRODUCER-INTERNAL STATE IS OUTSIDE THE CONTRACT
# ═══════════════════════════════════════════════════════════════════════════════
#
# §5.4: "A producer's own bookkeeping — cursors, coverage ledgers, range
# directories, leases — is outside this contract. It is how a producer arranges to
# produce a snapshot, not part of one, and the reader must never learn to read it."
#
# THE CLAIM IS ABOUT BEHAVIOUR, SO IT IS MEASURED AS BEHAVIOUR. The static half is
# in `tools/chain/snapshot-contract-selftest.mjs` §5, which sweeps every
# snapshot-relative path the reader resolves and requires none of them to be one of
# these names. That is necessary and not sufficient: it cannot see a read built
# from an expression the walk does not resolve. So the same claim is made here
# against the tree: a full ingest with the bookkeeping PRESENT and a full ingest
# with it ABSENT must produce byte-identical output.
#
# AND THE CONTROL IS THE HALF THAT MAKES IT SAY ANYTHING. "The output does not
# change when files are removed" is also true of a reader that reads nothing at
# all, and of a comparison that is looking at the wrong directory. So the same run
# with the SNAPSHOT'S OWN sidecars removed must DIFFER — which is what
# distinguishes "reads nothing outside the snapshot" from "reads nothing".
#
# WHAT IS PLANTED IS WHAT `ingest-range.mjs` ACTUALLY WRITES: a
# `blocktracer/coverage-ledger@1` at `coverage.json` and a per-range directory
# under `ranges/`, plus a cursor and a lease. The names come from
# `tools/chain/snapshot-contract.json`'s `producerInternal` block, so the two
# halves of this check range over one list rather than two.
#
# NO MOCKS. The subject is the real `ingestSnapshot` over a real committed
# capture; the planted bookkeeping is real producer output in shape and is the
# thing the reader must ignore.

proc treeDigest(dir: string): seq[string] =
  ## `<relative path>\t<length>\t<content hash>` per object, sorted. A path that
  ## MOVED and an object whose BYTES moved both show up, which a count cannot say.
  for path in walkDirRec(dir):
    let bytes = readFile(path)
    result.add path.relativePath(dir) & "\t" & $bytes.len & "\t" & $secureHash(bytes)
  result.sort()

proc plantProducerState(dir: string) =
  ## The bookkeeping `tools/chain/ingest-range.mjs` leaves beside a capture.
  writeFile(dir / "coverage.json", $(%*{
    "format": "blocktracer/coverage-ledger@1",
    "chain": "aztec-testnet-frames",
    "liveGeneration": "1",
    "lastPublishedCodeVersion": {"commit": "0123456789abcdef"},
    "ranges": {
      "000000100-000000199": {
        "from": 100, "to": 199, "blocks": 100,
        "codeVersion": {"commit": "0123456789abcdef"},
        "ingestedAt": "2026-09-01T00:00:00.000Z",
        "publishedAt": "2026-09-01T00:05:00.000Z",
        "visibleInGeneration": "1"}}}))
  createDir(dir / "ranges" / "000000100-000000199")
  # A range's own snapshot — the refreshable unit, and a whole second snapshot
  # sitting inside the directory the reader is pointed at. If any reader path
  # walked directories rather than reading rows, this is what it would find.
  writeFile(dir / "ranges" / "000000100-000000199" / "snapshot.json", $(%*{
    "format": "blocktracer/chain-snapshot@2",
    "provenance": {"kind": "live-capture", "chain": "aztec-testnet-frames"},
    "window": {"tip": 199, "finalized": 190, "blocks": 9},
    "counts": {"blocks": 0, "transactions": 0, "accountedFor": 0},
    "blocks": [], "transactions": []}))
  createDir(dir / "ranges" / "000000100-000000199" / "ct")
  writeFile(dir / "ranges" / "000000100-000000199" / "ct" / "0xdead.ct", "not a container")
  writeFile(dir / "cursor.json", $(%*{"height": 199, "at": "2026-09-01T00:00:00.000Z"}))
  writeFile(dir / "lease", "held-by 12345 until 2026-09-01T00:30:00.000Z\n")

suite "no reader path touches the producer's own bookkeeping":
  asserted = 0

  test "a full ingest is byte-identical with the coverage ledger and ranges present":
    let withState = tempOut("pi-with")
    defer: removeDir withState
    let without = tempOut("pi-without")
    defer: removeDir without
    copyCapture(withState)
    copyCapture(without)
    plantProducerState(withState)

    # ANTI-VACUITY: the planting must have planted something, and the two inputs
    # must actually differ. A comparison between two identical inputs is a
    # comparison about nothing.
    ck fileExists(withState / "coverage.json")
    ck dirExists(withState / "ranges" / "000000100-000000199")
    ck fileExists(withState / "cursor.json")
    ck fileExists(withState / "lease")
    ck treeDigest(withState) != treeDigest(without)
    ck treeDigest(withState).len == treeDigest(without).len + 5

    let outWith = tempOut("pi-with-out")
    defer: removeDir outWith
    let outWithout = tempOut("pi-without-out")
    defer: removeDir outWithout
    let a = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outWith, snapshotDir: withState,
                                        generation: "1", scope: isFull))
    let b = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outWithout, snapshotDir: without,
                                        generation: "1", scope: isFull))
    ck a.blocks == b.blocks
    ck a.transactions == b.transactions
    ck a.withTrace == b.withTrace

    let da = treeDigest(outWith)
    let db = treeDigest(outWithout)
    # THE MEASUREMENT. Stated as an equality over the object set bound to its
    # content, not as a count: two objects swapping contents have the same count.
    # 76 since the txstate objects became per-epoch shards (see the arm above), and
    # 73 since SEC-962 withholds the committed capture's unbound FeeJuice source, and
    # 77 since each of the four classes it withholds is withdrawn by a pointer.
    ck da.len == 77
    ck db.len == 77
    var differing = 0
    for line in da:
      if line notin db: inc differing
    for line in db:
      if line notin da: inc differing
    if differing > 0:
      checkpoint("differing: " & $differing & " of " & $da.len)
    ck differing == 0

  test "…and the CONTROL: the snapshot's OWN sidecars removed makes it differ":
    # Without this the arm above is satisfied by a reader that reads nothing, and
    # by a comparison pointed at the wrong directory.
    let full = tempOut("pi-ctl-full")
    defer: removeDir full
    let stripped = tempOut("pi-ctl-stripped")
    defer: removeDir stripped
    copyCapture(full)
    copyCapture(stripped)
    # Both sidecars whose ABSENCE is a valid snapshot — §5.4 says so of the
    # instruction listing, and the call trace follows its shape. The source bundle
    # and the position stream are deliberately left in place: removing the bundle
    # under a positioned recording is a REFUSAL (S5-BUNDLE-REQUIRED), and a run
    # that raised would prove nothing about what it reads.
    removeDir(stripped / "instructions")
    removeDir(stripped / "calltrace")
    ck dirExists(full / "instructions")
    ck not dirExists(stripped / "instructions")

    let outFull = tempOut("pi-ctl-full-out")
    defer: removeDir outFull
    let outStripped = tempOut("pi-ctl-stripped-out")
    defer: removeDir outStripped
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outFull, snapshotDir: full,
                                        generation: "1", scope: isFull))
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outStripped, snapshotDir: stripped,
                                        generation: "1", scope: isFull))
    let df = treeDigest(outFull)
    let ds = treeDigest(outStripped)
    var differing = 0
    for line in df:
      if line notin ds: inc differing
    for line in ds:
      if line notin df: inc differing
    # THE CLAIM IS ABOUT OBJECTS, SO STATE IT OVER OBJECTS AND NOT OVER A LINE
    # COUNT. `differing == N` has to be edited by hand every time a legitimate
    # object joins the difference — and a number a human lowers by hand is
    # exactly the place a deleted test hides. The three questions the control is
    # really asking are separable, and each of them is a rule:
    proc pathOf(line: string): string = line.split('\t')[0]
    let ps = ds.mapIt(it.pathOf)
    let pf = df.mapIt(it.pathOf)
    var lost: seq[string] = @[]      # published by the full tree, not by the stripped one
    var changed: seq[string] = @[]   # same path on both sides, different bytes
    for line in df:
      let p = line.pathOf
      if p notin ps: lost.add p
      elif line notin ds: changed.add p
    let gained = ps.filterIt(it notin pf)   # stripping cannot ADD an object
    checkpoint("control differing: " & $differing & "  lost: " & $lost.len &
               "  gained: " & $gained.len & "  changed: " & $changed)
    ck gained.len == 0
    # Six containers, each losing its `instructions.json` and its `calltrace.json`.
    ck lost.len == 12
    ck lost.allIt(it.endsWith("instructions.json") or it.endsWith("calltrace.json"))
    ck df.len == ds.len + 12
    # Everything else that differs is an object present on BOTH sides whose
    # CONTENT the stripping moved, and only a DERIVED aggregate under `registry/`
    # is allowed to do that: a per-block or per-transaction object is written
    # from the producer's own bytes and cannot move because a sidecar went away.
    # Today that set is `registry/chains.v1.json` — with no listings published,
    # the ingest declares no `vm` for the chain. Another aggregate may join
    # without an edit here; a per-object change may not.
    ck changed.allIt(it.startsWith("registry/"))
    # And the control must actually fire, which is the whole reason it exists.
    ck differing > 0

  expectCount(20)

# ═══════════════════════════════════════════════════════════════════════════════
#  THE COST VECTOR IS THE PRODUCER'S, AND IT IS A VECTOR
# ═══════════════════════════════════════════════════════════════════════════════
#
# `Static-Site-Architecture.md` §2.3 makes cost a VECTOR deliberately, because a
# scalar produces silently wrong output on a real chain. The reader used to build
# exactly one entry, with a name, a unit and a token written into its own source,
# so a chain with two fee dimensions could not express itself and the failure was
# not an error — it was a page that looked right and stated the wrong cost.
#
# TWO ARMS, AND THE SECOND IS THE ONE THAT MAKES THE FIRST MEAN ANYTHING. The
# widening arm drives a row with TWO entries carrying different units and tokens
# and requires both to reach the published object byte-equal to what the producer
# wrote. The CONTROL drives a committed capture whose rows carry ONE entry, in the
# same run, and requires exactly that one to publish unchanged — so the assertion
# distinguishes "carries the producer's vector" from "emits whatever it likes".
#
# NO MOCKS, and the one constructed input is justified rather than assumed. The
# widening arm's snapshot is constructed because no chain in this tree HAS two fee
# dimensions — a second dimension cannot be taken from a capture that has none —
# and it is driven through the real `ingestSnapshot` onto a real directory, with
# the real JSON parser. The control's subject is a real committed capture.

proc twoDimensionSnapshot(): JsonNode =
  ## An untraced row whose producer states TWO cost dimensions. Untraced because a
  ## traced row needs a real container, and the cost vector is published from the
  ## immutable facts either way — this keeps the subject to the one member.
  %*{
    "format": "blocktracer/chain-snapshot@2",
    "provenance": {"kind": "live-capture", "chain": "two-dimension-chain",
                   "recorder": {"id": "a-recorder", "traceSchema": "a-schema/1"},
                   "prestateStrategy": "version-addressed",
                   "runtimeCommit": "abcdef0123456789"},
    "window": {"tip": 12, "finalized": 10, "blocks": 2},
    "counts": {},
    "blocks": [
      {"number": 11, "hash": "0xb11", "transactions": ["0xaa"],
       "parentArchiveRoot": "0xa10"},
    ],
    "transactions": [
      {"txHash": "0xaa", "blockNumber": 11, "txIndexInBlock": 0, "revertCode": 0,
       "outcome": "pruned", "refusalReason": "body-unavailable",
       "reason": "The node no longer serves this transaction's body.",
       "executions": [{"selector": "sole"}],
       # TWO DIMENSIONS, with different names, units and tokens, and one of them
       # refundable — the shape no fixed one-entry constructor can produce.
       "cost": [
         {"name": "computation", "used": "21000", "limit": "30000", "price": "7",
          "unit": "weight", "token": "ALPHA", "refundable": true},
         {"name": "storage", "used": "512", "limit": "", "price": "3",
          "unit": "byte", "token": "BETA", "refundable": false},
       ]},
    ],
  }

suite "a two-dimension cost vector survives intact, and the one-dimension case does not move":
  asserted = 0

  test "both entries publish, byte-equal to what the producer wrote":
    let dir = tempOut("cost2-in")
    defer: removeDir dir
    let outDir = tempOut("cost2-out")
    defer: removeDir outDir
    let doc = twoDimensionSnapshot()
    writeSnapshot(dir, doc)
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))
    let facts = parseJson(readFile(outDir / "d" / "two-dimension-chain" / "tx" /
                                   shardKeyFor("hex", "0xaa") / "0xaa.json"))
    let published = facts["cost"]
    ck published.len == 2
    # EVERY FIELD OF EVERY ENTRY, compared against the snapshot's own object. Not
    # a spot check on the name: the defect this replaces supplied the unit and the
    # token, so those are exactly the fields that have to be shown travelling.
    let wanted = doc["transactions"][0]["cost"]
    var mismatched: seq[string]
    for i in 0 ..< wanted.len:
      for field in ["name", "used", "limit", "price", "unit", "token"]:
        if published[i]{field}.getStr != wanted[i]{field}.getStr:
          mismatched.add $i & "." & field & ": published '" &
                         published[i]{field}.getStr & "' vs stated '" &
                         wanted[i]{field}.getStr & "'"
      if published[i]{"refundable"}.getBool != wanted[i]{"refundable"}.getBool:
        mismatched.add $i & ".refundable"
    if mismatched.len > 0: checkpoint(mismatched.join("; "))
    ck mismatched.len == 0
    # …and the ORDER is the producer's too. A reader that sorted the vector would
    # pass every field comparison above and still tell a different story about
    # which dimension dominates.
    ck published[0]["name"].getStr == "computation"
    ck published[1]["name"].getStr == "storage"
    # …and nothing the producer did not state appears. `units` or `tokens` the
    # reader invented would be additions, not mismatches, so they are counted.
    ck published[0].len == wanted[0].len

  test "CONTROL: the committed capture's single entry publishes unchanged":
    # THE OTHER HALF, IN THE SAME RUN. If the widening had moved the existing case
    # — an added entry, a renamed field, a unit filled in — the arm above would
    # still pass. This drives the real capture and requires exactly the vector its
    # rows carry, one entry, with the producer's own name, unit and token.
    let dir = tempOut("cost1-in")
    defer: removeDir dir
    let outDir = tempOut("cost1-out")
    defer: removeDir outDir
    copyCapture(dir)
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))
    let snap = parseJson(readFile(dir / "snapshot.json"))
    var rows = 0
    var wrong: seq[string]
    for t in snap["transactions"]:
      let h = t["txHash"].getStr
      let facts = parseJson(readFile(outDir / "d" / "aztec-testnet-frames" / "tx" /
                                     shardKeyFor("hex", h) / (h & ".json")))
      inc rows
      let stated = t["cost"]
      let got = facts["cost"]
      if got.len != stated.len: wrong.add h & ": " & $got.len & " entries"
      elif got != stated: wrong.add h & ": entries differ"
    if wrong.len > 0: checkpoint(wrong.join("; "))
    ck rows == 8
    ck wrong.len == 0
    # AND THE SINGLE ENTRY IS REALLY SINGLE, so "unchanged" is a claim about a
    # one-entry vector rather than about two lists that happen to be equal.
    ck snap["transactions"][0]["cost"].len == 1

  test "the reader supplies no unit and no token where the producer states none":
    # The sharp end of "verbatim": a producer that states a figure and no unit
    # must publish no unit. A default here is a measurement a page would print.
    let dir = tempOut("cost-bare-in")
    defer: removeDir dir
    let outDir = tempOut("cost-bare-out")
    defer: removeDir outDir
    var doc = twoDimensionSnapshot()
    doc["transactions"][0]["cost"] = %*[{"name": "fee", "used": "9"}]
    writeSnapshot(dir, doc)
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))
    let facts = parseJson(readFile(outDir / "d" / "two-dimension-chain" / "tx" /
                                   shardKeyFor("hex", "0xaa") / "0xaa.json"))
    ck facts["cost"].len == 1
    ck facts["cost"][0]["name"].getStr == "fee"
    ck facts["cost"][0]["used"].getStr == "9"
    ck facts["cost"][0]["unit"].getStr == ""
    ck facts["cost"][0]["token"].getStr == ""
    ck facts["cost"][0]["refundable"].getBool == false

  expectCount(14)

# ═══════════════════════════════════════════════════════════════════════════════
#  A NON-DEFAULT EXECUTION PARTITION IS NOT COLLAPSED
# ═══════════════════════════════════════════════════════════════════════════════
#
# One fixed selector used to be written at four sites in the reader, so a chain
# whose transactions hold two independently debuggable executions collapsed into a
# single unnamed one. Nothing downstream could tell a partition of one from a
# partition the reader had flattened, because both looked identical.
#
# THE SUBJECT IS A REAL CAPTURE WITH ITS ROW'S `executions` EDITED, which is the
# smallest possible difference: the container, the recording, the effects and the
# sidecars are all the capture's own, and the only thing that changed is the list
# the producer states. The CONTROL is the same capture unedited, in the same run,
# publishing exactly one — so the assertion distinguishes "carries the producer's
# list" from "always emits more than one".

suite "a non-default execution partition publishes both selectors":
  asserted = 0

  test "a row stating two executions publishes both, and only the traced one carries bytes":
    let dir = tempOut("exec2-in")
    defer: removeDir dir
    let outDir = tempOut("exec2-out")
    defer: removeDir outDir
    copyCapture(dir)
    var doc = parseJson(readFile(dir / "snapshot.json"))
    let row = firstOutcome(doc, "replayed")
    let h = row["txHash"].getStr
    # The producer's list: one execution this capture traced (no reason of its
    # own, so the row's container is a recording of it) and one it could not (its
    # own sentence, which is the producer's words and not the reader's).
    row["executions"] = %*[
      {"selector": "public"},
      {"selector": "private",
       "reason": "This half executes off-chain; only its proof is published."}]
    writeFile(dir / "snapshot.json", pretty(doc, 1))
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))

    # ── the immutable facts carry both selectors, with distinct input ids ──
    let facts = parseJson(readFile(outDir / "d" / "aztec-testnet-frames" / "tx" /
                                   shardKeyFor("hex", h) / (h & ".json")))
    ck facts["executions"].len == 2
    ck facts["executions"][0]["selector"].getStr == "public"
    ck facts["executions"][1]["selector"].getStr == "private"
    # DISTINCT, because the trace URL is derived from this id: two executions
    # sharing one would address one artifact from two rows.
    ck facts["executions"][0]["executionInputId"].getStr !=
       facts["executions"][1]["executionInputId"].getStr

    # ── and the overlay publishes one row per execution ────────────────────
    let overlay = parseJson(readFile(outDir / "d" / "aztec-testnet-frames" / "ts" /
                                     "1" / shardKeyFor("hex", h) / (h & ".json")))
    ck overlay{"executions"} != nil
    ck overlay["executions"].len == 2
    # THE ROW SHAPE IS `executions`, NOT `trace`. A reader that published the list
    # AND kept the single-trace member would satisfy the count above while telling
    # a consumer two different things about the same transaction.
    ck overlay{"trace"} == nil
    ck overlay["executions"][0]["selector"].getStr == "public"
    ck overlay["executions"][1]["selector"].getStr == "private"
    # The traced one carries the verdict and the bytes; the other carries the
    # producer's sentence and no bytes at all.
    ck overlay["executions"][0]["availability"].getStr == "ready"
    ck overlay["executions"][0]["bytes"].getInt > 0
    ck overlay["executions"][1]["availability"].getStr == "absent"
    # `bytes` is OMITTED rather than written as zero on a row with no container
    # (`ExecTrace.toJson`), so the absence is the assertion: a `0` here would be
    # this test asserting a key the contract deliberately does not write.
    ck overlay["executions"][1]{"bytes"} == nil
    ck "executes off-chain" in overlay["executions"][1]["reason"].getStr

  test "CONTROL: a single-execution snapshot still publishes exactly one":
    # THE HALF THAT MAKES THE ARM ABOVE AN ASSERTION ABOUT THE PRODUCER'S LIST.
    # Without it, a reader that always emitted two rows would pass everything
    # above. The same capture, unedited, must publish one selector per
    # transaction, in the single-trace shape it has always published.
    let dir = tempOut("exec1-in")
    defer: removeDir dir
    let outDir = tempOut("exec1-out")
    defer: removeDir outDir
    copyCapture(dir)
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))
    let snap = parseJson(readFile(dir / "snapshot.json"))
    var rows = 0
    var listShaped = 0
    var wrongSelector: seq[string]
    for t in snap["transactions"]:
      let h = t["txHash"].getStr
      inc rows
      let overlay = parseJson(readFile(outDir / "d" / "aztec-testnet-frames" / "ts" /
                                       "1" / shardKeyFor("hex", h) / (h & ".json")))
      if overlay{"executions"} != nil: inc listShaped
      let stated = t["executions"]
      if stated.len != 1: wrongSelector.add h & ": states " & $stated.len
      elif overlay{"trace"} == nil or
           overlay["trace"]["selector"].getStr != stated[0]["selector"].getStr:
        wrongSelector.add h & ": overlay selector is not the producer's"
      let facts = parseJson(readFile(outDir / "d" / "aztec-testnet-frames" / "tx" /
                                     shardKeyFor("hex", h) / (h & ".json")))
      if facts["executions"].len != 1:
        wrongSelector.add h & ": facts carry " & $facts["executions"].len
    if wrongSelector.len > 0: checkpoint(wrongSelector.join("; "))
    ck rows == 8
    ck listShaped == 0
    ck wrongSelector.len == 0

  test "the selector a row's overlay carries is the producer's, not a fixed one":
    # RENAMED RATHER THAN ADDED, which is the other direction and the one a count
    # cannot see: a reader still writing a fixed selector would publish one row
    # here too, and it would be the wrong row.
    let dir = tempOut("exec-renamed-in")
    defer: removeDir dir
    let outDir = tempOut("exec-renamed-out")
    defer: removeDir outDir
    copyCapture(dir)
    var doc = parseJson(readFile(dir / "snapshot.json"))
    for t in doc["transactions"]:
      t["executions"] = %*[{"selector": "settlement"}]
    writeFile(dir / "snapshot.json", pretty(doc, 1))
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))
    let snap = parseJson(readFile(dir / "snapshot.json"))
    var named = 0
    for t in snap["transactions"]:
      let h = t["txHash"].getStr
      let overlay = parseJson(readFile(outDir / "d" / "aztec-testnet-frames" / "ts" /
                                       "1" / shardKeyFor("hex", h) / (h & ".json")))
      if overlay["trace"]["selector"].getStr == "settlement": inc named
    ck named == 8

  # ── THE UNTRACED SIDE OF THE SAME FEATURE, WHICH WAS NOT TESTED ──────────
  #
  # The three arms above all plant their executions on a `replayed` row, so the
  # reader's UNTRACED overlay path — a second `ExecTrace` construction, 600
  # lines further down — was never driven with a producer's list at all.
  #
  # It crashed. §5.2b marks `executions[].reason` optional and
  # S5-EXECUTIONS-ONE-TRACED constrains only the traced case ("a traced row
  # must leave exactly one"), so an untraced row whose every execution states
  # its own reason is a snapshot a producer is entitled to write. The reader
  # indexed `execSelectors[-1]` on it and raised IndexDefect, which is NOT a
  # CatchableError: it escapes every `except CatchableError` above it and
  # terminates the process, so the failure mode was not even a refusal.
  #
  # Both arms drive the real `ingestSnapshot` over the real capture with one
  # row edited, exactly like the arms above, and both are RED without the fix —
  # measured, not assumed.

  test "an untraced row whose executions all state a reason publishes an all-absent overlay":
    let dir = tempOut("exec-untraced-in")
    defer: removeDir dir
    let outDir = tempOut("exec-untraced-out")
    defer: removeDir outDir
    copyCapture(dir)
    var doc = parseJson(readFile(dir / "snapshot.json"))
    let row = firstOutcome(doc, "private-only")
    ck row != nil
    let h = row["txHash"].getStr
    # TWO executions, BOTH with a reason of their own. Nothing here names the
    # execution a container belongs to, and nothing has to: the row carries no
    # container.
    row["executions"] = %*[
      {"selector": "public",
       "reason": "This transaction has no public execution to trace."},
      {"selector": "private",
       "reason": "This half executes off-chain; only its proof is published."}]
    writeFile(dir / "snapshot.json", pretty(doc, 1))
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))

    let overlay = parseJson(readFile(outDir / "d" / "aztec-testnet-frames" / "ts" /
                                     "1" / shardKeyFor("hex", h) / (h & ".json")))
    ck overlay{"executions"} != nil
    ck overlay{"trace"} == nil
    ck overlay["executions"].len == 2
    # THE SELECTORS ARE THE PRODUCER'S, in the producer's order. A reader that
    # synthesised one here would be naming an execution nobody declared.
    ck overlay["executions"][0]["selector"].getStr == "public"
    ck overlay["executions"][1]["selector"].getStr == "private"
    # EVERY row is absent, and EVERY row carries ITS OWN producer's sentence —
    # not the row's `reason` copied onto both, which would publish one
    # statement as evidence about two executions.
    ck overlay["executions"][0]["availability"].getStr == "absent"
    ck overlay["executions"][1]["availability"].getStr == "absent"
    ck "no public execution" in overlay["executions"][0]["reason"].getStr
    ck "executes off-chain" in overlay["executions"][1]["reason"].getStr
    ck overlay["executions"][0]["reason"].getStr !=
       overlay["executions"][1]["reason"].getStr
    # No container on either side, so no bytes and no verdict on either side.
    ck overlay["executions"][0]{"bytes"} == nil
    ck overlay["executions"][1]{"bytes"} == nil
    ck overlay["executions"][0]{"validation"} == nil
    # And the facts carry both, with distinct input ids, exactly as the traced
    # arm requires — the partition is a property of the row, not of whether
    # this capture managed to record it.
    let facts = parseJson(readFile(outDir / "d" / "aztec-testnet-frames" / "tx" /
                                   shardKeyFor("hex", h) / (h & ".json")))
    ck facts["executions"].len == 2
    ck facts["executions"][0]["executionInputId"].getStr !=
       facts["executions"][1]["executionInputId"].getStr

  test "the same shape with ONE reasoned execution keeps the single-trace object":
    # THE OTHER INDEX. The two-execution shape raised `index -1 not in 0 .. 1`
    # and this one raises `index -1 not in 0 .. 0`; they are the same defect but
    # they are not the same arm, because a fix that special-cased a list would
    # leave this one crashing. It is also the shape closest to the corpus — one
    # execution, one row — so it is the one that pins that §2.3b's single-trace
    # object still appears where the producer named exactly one execution.
    let dir = tempOut("exec-untraced1-in")
    defer: removeDir dir
    let outDir = tempOut("exec-untraced1-out")
    defer: removeDir outDir
    copyCapture(dir)
    var doc = parseJson(readFile(dir / "snapshot.json"))
    let row = firstOutcome(doc, "private-only")
    let h = row["txHash"].getStr
    row["executions"] = %*[
      {"selector": "private",
       "reason": "This half executes off-chain; only its proof is published."}]
    writeFile(dir / "snapshot.json", pretty(doc, 1))
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))
    let overlay = parseJson(readFile(outDir / "d" / "aztec-testnet-frames" / "ts" /
                                     "1" / shardKeyFor("hex", h) / (h & ".json")))
    ck overlay{"executions"} == nil
    ck overlay{"trace"} != nil
    ck overlay["trace"]["selector"].getStr == "private"
    ck overlay["trace"]["availability"].getStr == "absent"
    # THE EXECUTION'S OWN SENTENCE, not the row's. The row states "This
    # transaction has no public execution to trace."; the execution states
    # something else, and the execution is what this row is about.
    ck "executes off-chain" in overlay["trace"]["reason"].getStr

  expectCount(39)

# ═══════════════════════════════════════════════════════════════════════════════
#  THE SHIPPED CONFORMANCE TEMPLATE, DRIVEN THROUGH ALL THREE CHECKS
# ═══════════════════════════════════════════════════════════════════════════════
#
# `conformance-kit/template/` is what a recorder for a chain nobody here has run
# copies. Its claim is that a tree built from it ingests, validates and can be
# read end to end by a consumer — and a template that claimed that and did not
# would be worse than none, because a producer would spend their time looking for
# their own mistake.
#
# So the template is a SUBJECT here, not documentation: every tree it ships is
# driven through the real `ingestSnapshot`, the real `validateTree` and the real
# `consumerConformance`, and the population is the directory rather than a list —
# a tree added to the template that nothing exercises is the same silent gap this
# whole seam exists to close.
#
# NO MOCKS. Three real entry points, real files, a real temporary directory.

let templateRoot = currentSourcePath().parentDir.parentDir /
                   "conformance-kit" / "template"

proc templateTrees(): seq[string] =
  ## Every tree the kit ships, found by walking the directory rather than listed.
  if not dirExists(templateRoot): return
  for kind, path in walkDir(templateRoot):
    if kind == pcDir and fileExists(path / "snapshot.json"): result.add path
  result.sort()

doAssert templateTrees().len >= 2,
  "conformance-kit/template ships fewer than two snapshot trees. This suite " &
  "REFUSES rather than skips: every arm below is a statement about the shipped " &
  "template, and an empty population makes all of them vacuously true."

proc availabilitiesOf(outDir, chain: string): seq[string] =
  ## Every `availability` the published overlays carry, in BOTH overlay shapes.
  ##
  ## §2.3b admits two — `trace` for a transaction with one execution, `executions`
  ## for one with several — and a sweep that knew only the first would report the
  ## all-absent list overlay as no availability at all, which is the exact shape
  ## this template was built to carry.
  for path in walkDirRec(outDir / "d" / chain / "ts"):
    if not path.endsWith(".json"): continue
    let o = parseJson(readFile(path))
    if o{"trace"} != nil: result.add o["trace"]{"availability"}.getStr
    # GUARDED: `for e in o{"executions"}` iterates a NIL node on the single-trace
    # shape, and `items` on a nil `JsonNode` segfaults. That is the same defect
    # this suite found in the reader, hit here while writing the sweep for it.
    let ex = o{"executions"}
    if ex != nil and ex.kind == JArray:
      for e in ex: result.add e{"availability"}.getStr
  result.sort()

suite "the shipped conformance template passes all three checks, and every state it expresses is accepted":
  asserted = 0

  test "every template tree ingests, validates, and a consumer can read it":
    for tree in templateTrees():
      let outDir = tempOut("tmpl-" & tree.extractFilename)
      defer: removeDir outDir
      var refused = ""
      var chain = ""
      try:
        chain = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: tree,
                                            generation: "1", scope: isFull)).chain
      except CatchableError as e:
        refused = e.msg
      if refused.len > 0: checkpoint(tree & " was refused: " & refused)
      ck refused.len == 0
      # CHECK 2 — the producer-side validator, the same call `blocktracer-validate`
      # has wrapped since M5b.
      let errs = validateTree(outDir)
      if errs.len > 0: checkpoint(tree & " producer-side: " & errs.join("; "))
      ck errs.len == 0
      # CHECK 3 — the consumer-side report, the same call
      # `blocktracer-client-conformance` wraps.
      let report = consumerConformance(localTree(outDir), chain)
      if not report.ok: checkpoint(tree & " consumer-side: " & report.errors.join("; "))
      ck report.ok
      # ANTI-VACUITY. Both checks report what they found wrong, so a walk that
      # reached nothing reports nothing wrong. The floors are what make the two
      # `len == 0` above measurements rather than the absence of work.
      ck report.blocksChecked >= 1
      ck report.transactionsChecked >= 1

  test "CONTROL: one required member deleted from the PUBLISHED tree fails both existing checks":
    # The two checks above read a PUBLISHED tree, so the control that shows them
    # biting has to be at that level. A required member deleted from the SNAPSHOT
    # is refused one step earlier — by the reader, naming its rule — and the arm
    # for that is the rule table above; it would prove nothing about these two,
    # because with the ingest refused there is no tree for them to read.
    let tree = templateRoot / "complete"
    let outDir = tempOut("tmpl-ctl")
    defer: removeDir outDir
    let chain = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: tree,
                                            generation: "1", scope: isFull)).chain
    ck validateTree(outDir).len == 0                  # green before the edit
    ck consumerConformance(localTree(outDir), chain).ok
    # `traceArtifactId` is a required member of every published trace manifest, and
    # it is the one both checks reach independently: the validator requires the
    # field, and the consumer DERIVES the address and compares it to the manifest's
    # own claim. Deleting it is one edit that both must notice.
    var edited = 0
    for path in walkDirRec(outDir / "t"):
      if not path.endsWith("manifest.json"): continue
      var m = parseJson(readFile(path))
      if m{"traceArtifactId"} == nil: continue
      m.delete("traceArtifactId")
      writeFile(path, pretty(m, 1))
      inc edited
      break
    ck edited == 1                                     # the perturbation landed
    let afterProducer = validateTree(outDir)
    let afterConsumer = consumerConformance(localTree(outDir), chain)
    if afterProducer.len == 0: checkpoint("the producer-side validator did not notice")
    if afterConsumer.ok: checkpoint("the consumer-side report did not notice")
    ck afterProducer.len > 0
    ck not afterConsumer.ok

  test "every availability state the snapshot seam reaches is published, and accepted":
    # Trace-Artifacts.md §6's vocabulary has FIVE states. A snapshot reaches three
    # of them and the template carries all three: a recording that reproduced the
    # block's effects (`ready`), one that did not (`divergent`), and an execution
    # with no recording at all (`absent`) — in both of its kinds, one this pipeline
    # declined and one the chain never published.
    let outDir = tempOut("tmpl-avail")
    defer: removeDir outDir
    let chain = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir,
                                            snapshotDir: templateRoot / "complete",
                                            generation: "1", scope: isFull)).chain
    let seen = availabilitiesOf(outDir, chain).deduplicate.sorted
    checkpoint("the template publishes: " & seen.join(", "))
    ck seen == @["absent", "divergent", "ready"]
    # …AND THE CONSUMER ACCEPTS EVERY ONE. `checkTrace` has a branch per state and
    # errs in most of them, so "accepted" is a claim about the report rather than
    # about the enum.
    let report = consumerConformance(localTree(outDir), chain)
    ck report.ok
    ck report.tracesResolved == 7          # six rows, one of which names two executions
    ck report.tracesReplayable == 3        # the two `ready` and the one `divergent`

    # ── THE TWO STATES A SNAPSHOT CANNOT REACH, MEASURED RATHER THAN DESCRIBED ──
    #
    # `onDemand` offers a "Generate trace" button and `unsupported` says no recorder
    # exists for this VM. Both are decisions of the PUBLISHER, and neither is a fact
    # a capture carries: the reader constructs neither, anywhere, and the template
    # therefore cannot express them. That is a gap in what a snapshot can say, and
    # it is asserted here so it stays measured — a template that claimed the whole
    # vocabulary would be claiming coverage it does not have.
    let root = currentSourcePath().parentDir.parentDir
    let readerSrc = root / "src" / "blocktracer" / "chain" / "ingest.nim"
    let enumSrc = root / "src" / "blocktracer_client" / "entities.nim"
    # PER TOKEN, NOT OVER BOTH AT ONCE, and the difference is the whole arm. This
    # was one `mentions >= 1` over the two tokens combined, and only ONE of them is
    # mentioned in the reader at all — so half of the anti-vacuity check was
    # satisfied by the other half, and a typo in either token would have gone on
    # reporting "the reader never constructs it" forever.
    var constructions, mentions: array[2, int]
    const Tokens = ["taOnDemand", "taUnsupported"]
    for line in lines(readerSrc):
      for i, token in Tokens:
        if token notin line: continue
        inc mentions[i]
        if not line.strip.startsWith("#"): inc constructions[i]
    for i, token in Tokens:
      checkpoint(token & ": " & $mentions[i] & " mention(s), " &
                 $constructions[i] & " construction(s) in the reader")
      ck constructions[i] == 0             # the reader never builds this state
    # AND THE VACUITY IS STATED RATHER THAN PAPERED OVER. `taOnDemand` is mentioned
    # in the reader — in a comment — so its zero is a measurement about a token the
    # scan demonstrably sees. `taUnsupported` is mentioned NOWHERE in the reader, so
    # its zero is a statement about an absence and is indistinguishable, on its own,
    # from a misspelled token name. The arm below is what distinguishes them: both
    # tokens are real values of the availability enum, read out of the file that
    # declares it, so a typo fails here rather than passing above.
    ck mentions[0] >= 1                    # taOnDemand: the scan sees this token
    ck mentions[1] == 0                    # taUnsupported: VACUOUS, and said so
    let enumText = readFile(enumSrc)
    for token in Tokens:
      ck token in enumText                 # …and neither token is a typo

  test "a sidecar carrying only its required members ingests, rather than killing the reader":
    # THE DEFECT THIS TEMPLATE FOUND. §5.2b marks `artifact-resolution.transactions`
    # OPTIONAL, and the reader reached it with `for e in side{"transactions"}` —
    # `{}` answers a nil node for an absent key and `items` on a nil `JsonNode`
    # SEGFAULTS. So a sidecar carrying only the two members the contract requires
    # of it killed the process: not a refusal, not a catchable error.
    let dir = tempOut("sidecar-bare-in")
    let outDir = tempOut("sidecar-bare-out")
    defer:
      removeDir dir
      removeDir outDir
    copyDir(templateRoot / "complete", dir)
    let sidecar = dir / "resolution" / "artifacts.json"
    var side = parseJson(readFile(sidecar))
    side.delete("transactions")
    side.delete("measuredAt")
    side.delete("measuredBy")
    writeFile(sidecar, pretty(side, 1))
    ck parseJson(readFile(sidecar)).len == 2       # the perturbation landed: format + chain
    var refused = ""
    try:
      discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                          generation: "1", scope: isFull))
    except CatchableError as e:
      refused = e.msg
    if refused.len > 0: checkpoint("refused: " & refused)
    ck refused.len == 0

  test "a generation root that omits a `maps` member is WALKED, not crashed on":
    # `for p in maps{"height"}` iterated a NIL `JsonNode` when the member was
    # absent, and `items` on a nil node does not raise — it SEGFAULTS. So a
    # published tree short of one optional array KILLED the producer-side
    # validator this kit ships, rather than being walked or reported. Measured
    # against the shipped binary before the repair: exit 139, no finding, no
    # output.
    #
    # An absent array and an empty one say the same thing here, and a producer
    # legitimately writes either — a generation with no height epochs, a chain
    # with no address lists, a block that settled no transaction. So the repair
    # reads it as empty rather than inventing a finding.
    #
    # This arm can only observe the REPAIRED behaviour: against the unrepaired
    # validator the whole test binary dies and reports nothing at all, which is
    # itself the loudest possible regression signal.
    let outDir = tempOut("maps-absent")
    defer: removeDir outDir
    let chain = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir,
                                            snapshotDir: templateRoot / "complete",
                                            generation: "1", scope: isFull)).chain
    ck validateTree(outDir).len == 0
    let rootPath = outDir / "d" / chain / "g" / "1" / "root.json"
    var root = parseJson(readFile(rootPath))
    ck root["maps"]{"height"} != nil          # the perturbation has something to take
    root["maps"].delete("height")
    writeFile(rootPath, pretty(root, 1))
    ck parseJson(readFile(rootPath))["maps"]{"height"} == nil   # …and it landed
    ck validateTree(outDir).len == 0          # it RETURNS, which is the whole claim
  test "CONTROL: an absent execution with no stated reason is rejected":
    # The pair that proves the vocabulary is CHECKED and not merely stored. `absent`
    # is data with a reason, never a failed fetch — so the one shape that must not
    # pass is an absence with nothing said about it.
    let outDir = tempOut("tmpl-noreason")
    defer: removeDir outDir
    let chain = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir,
                                            snapshotDir: templateRoot / "complete",
                                            generation: "1", scope: isFull)).chain
    ck consumerConformance(localTree(outDir), chain).ok    # green before the edit
    var stripped = 0
    for path in walkDirRec(outDir / "d" / chain / "ts"):
      if not path.endsWith(".json"): continue
      var o = parseJson(readFile(path))
      if o{"trace"} == nil: continue
      if o["trace"]{"availability"}.getStr != "absent": continue
      o["trace"]["reason"] = %""
      writeFile(path, pretty(o, 1))
      inc stripped
      break
    ck stripped == 1                                       # the perturbation landed
    var rejected = false
    var how = ""
    try:
      let after = consumerConformance(localTree(outDir), chain)
      rejected = not after.ok
      how = after.errors.join("; ")
    except CatchableError as e:
      rejected = true                                      # the decoder refused it
      how = e.msg
    if not rejected: checkpoint("a reasonless `absent` execution was accepted")
    checkpoint("rejected as: " & how)
    ck rejected

  test "a version-ordered tree publishes its rows by VERSION, and a height-ordered one by hash":
    # Static-Site-Architecture.md §2.3 gives Aptos `id: {kind: "version"}` and
    # `order: {kind: "globalVersion"}`, and `version-ordered/` is the template's
    # one tree that declares it. The facts object is what every page and the
    # client read, so the claim is measured there: every published row of that
    # tree carries the version union in BOTH members, with one version in both.
    proc factsOf(outDir, chain: string): seq[JsonNode] =
      for path in walkDirRec(outDir / "d" / chain / "tx"):
        if path.endsWith(".json"): result.add parseJson(readFile(path))
    let vOut = tempOut("tmpl-version-ordered")
    defer: removeDir vOut
    let vChain = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: vOut,
                                             snapshotDir: templateRoot / "version-ordered",
                                             generation: "1", scope: isFull)).chain
    let vFacts = factsOf(vOut, vChain)
    ck vFacts.len >= 1
    ck vFacts.allIt(it["id"]["kind"].getStr == "version" and
                    it["id"]["version"].getStr.len > 0 and
                    it["id"]["hash"].getStr.len > 0)
    ck vFacts.allIt(it["order"]["kind"].getStr == "globalVersion" and
                    it["order"]["version"].getStr == it["id"]["version"].getStr)
    # CONTROL: the complete tree declares `blockIndex`, and its rows keep the
    # hash union — so the arm above is about the declaration and not about the
    # reader writing `version` everywhere.
    let hOut = tempOut("tmpl-hash-ordered")
    defer: removeDir hOut
    let hChain = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: hOut,
                                             snapshotDir: templateRoot / "complete",
                                             generation: "1", scope: isFull)).chain
    let hFacts = factsOf(hOut, hChain)
    ck hFacts.len >= 1
    ck hFacts.allIt(it["id"]["kind"].getStr == "hash" and
                    it["order"]["kind"].getStr == "blockIndex")

  # 34 → 44: a third template tree (`version-ordered/`, 2026-11-03) adds the
  # five per-tree assertions of the first test, and the arm above adds five.
  expectCount(44)

suite "the summary's tier tally is the manifests' own sourceLevel, counted":

  test "tracesAtSourceLevel equals the published manifests that say sourceLevel":
    # The landing page states a debug tier from this figure, so it has to be
    # the same measurement the per-transaction manifests carry and not a second
    # derivation of it. The count below is taken from the PUBLISHED manifests,
    # after the ingest wrote them, which is a reading independent of the
    # counter inside `ingestSnapshot`.
    asserted = 0
    let outDir = tempOut("tier-tally")
    defer: removeDir outDir
    let snapDir = currentSourcePath().parentDir.parentDir /
                  "client" / "fixtures" / "chain" / "aztec-testnet-frames"
    let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: snapDir,
                                          generation: "1", scope: isFull))
    let prov = parseJson(readFile(
      outDir / "d" / ing.chain / "g" / "1" / "summary.json"))["provenance"]
    var manifests, atSource = 0
    for path in walkDirRec(outDir / "t"):
      if not path.endsWith("manifest.json"): continue
      inc manifests
      if parseJson(readFile(path)){"execution"}{"sourceLevel"}.getBool:
        inc atSource
    ck ing.withTrace > 0                       # the subject has recordings at all
    ck manifests == ing.withTrace              # one manifest per recording
    ck prov["tracesPublished"].getInt == ing.withTrace
    ck prov.hasKey("tracesAtSourceLevel")      # present, not defaulted by a reader
    ck prov["tracesAtSourceLevel"].getInt == atSource
    ck prov["tracesAtSourceLevel"].getInt <= prov["tracesPublished"].getInt
    checkpoint("aztec-testnet-frames: " & $atSource & " of " & $manifests &
               " recordings at source level")
  expectCount(6)

  test "CONTROL: one row flipped to sourceLevel moves the tally by exactly one":
    # Every committed capture records `sourceLevel: false` on every row, so the
    # arm above would also pass on a counter that always wrote 0. This flips the
    # one row that carries a source bundle — the precondition §5.4 puts on a
    # source-level claim — and asks for 1.
    asserted = 0
    let dir = tempOut("tier-flip")
    defer: removeDir dir
    let outDir = tempOut("tier-flip-out")
    defer: removeDir outDir
    copyCapture(dir)
    var doc = parseJson(readFile(dir / "snapshot.json"))
    var flipped = 0
    for t in doc["transactions"]:
      if t["txHash"].getStr == PositionedTx:
        t["recording"]["sourceLevel"] = %true
        # A source-level claim needs every class the row executed to be shown, so
        # the second context's class, which resolved nothing, is dropped from the
        # records: a row that claims source level while one of its classes resolved
        # nothing is published at the bytecode level.
        var kept = newJArray()
        for a in t["artifacts"]:
          if a{"contractClassId"}.getStr == ShownClass: kept.add a
        t["artifacts"] = kept
        inc flipped
    ck flipped == 1                            # the perturbation landed
    writeFile(dir / "snapshot.json", pretty(doc, 1))
    # A source-level claim stands only for a class the source-display rule shows.
    bindPinned(dir)
    let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                          generation: "1", scope: isFull))
    let prov = parseJson(readFile(
      outDir / "d" / ing.chain / "g" / "1" / "summary.json"))["provenance"]
    ck prov["tracesAtSourceLevel"].getInt == 1
    ck prov["tracesPublished"].getInt == ing.withTrace
  expectCount(3)

suite "a transaction's target gets an address history, like its roles":

  test "a payload target is published as an address the To column can link to":
    # The transactions table links `To / target` to `/{chain}/address/{target}`.
    # Before the target participated, the first Ethereum build linked 60 times to
    # address pages that did not exist. CONTROL: the same capture without the
    # payload publishes no object for that address, so the arm sees the addition.
    asserted = 0
    let target = "0x" & "5e".repeat(32)
    proc publishedPathsNaming(addTarget: bool): int =
      let dir = tempOut("target-" & $addTarget)
      defer: removeDir dir
      let outDir = tempOut("target-out-" & $addTarget)
      defer: removeDir outDir
      copyCapture(dir)
      var doc = parseJson(readFile(dir / "snapshot.json"))
      if addTarget:
        doc["transactions"][0]["payload"] = %*{"target": target}
      writeFile(dir / "snapshot.json", pretty(doc, 1))
      discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                          generation: "1", scope: isFull))
      for path in walkDirRec(outDir / "d"):
        if target in path and path.endsWith(".json"): inc result
    ck publishedPathsNaming(false) == 0      # the control: no such address yet
    ck publishedPathsNaming(true) > 0        # the target has an address object
  expectCount(2)

# ═══════════════════════════════════════════════════════════════════════════════
#  A BLOCK'S SYSTEM TRANSACTIONS HAVE A HOME: published on the block, counted
#  nowhere, and refused wherever they would be rows
# ═══════════════════════════════════════════════════════════════════════════════
#
# Data-Contract.md §5.2, "One kind of transaction is not a row" (2026-10-22). Flow
# ends every block with protocol transactions whose identifiers are THE SAME IN
# EVERY BLOCK, and `transactions[]` rows, `/tx/` objects and every transaction URL
# are keyed by identifier — so they cannot be rows. The Flow producer listed them
# in `blocks[].systemTransactions` before the contract named that member, and the
# reader dropped them: tolerated, not specified, and absent from the published
# tree, which is the "field that has no home" Static-Site-Architecture.md §2.3
# calls a schema gap.
#
# So this suite asserts the four things the paragraph says, each against the
# shipping reader over the real committed frames capture:
#
#   * the published block object carries the member VERBATIM AND IN ORDER, and the
#     ids may repeat from block to block — that repetition is the whole reason the
#     member exists, so a reader that refused it would refuse Flow;
#   * a block that settled none publishes NO member, so every tree published
#     before it existed regenerates byte-identically (asserted as bytes, over
#     every block object, against the pristine capture's tree);
#   * nothing COUNTS them — the ingest's transaction total, the summary's counter
#     and each block's own transaction list are the pristine capture's;
#   * every shape §5.2 rules out is refused citing S5-SYSTEM-TRANSACTIONS and
#     naming the block and the identifier, beside a control that ingests.
#
# NO MOCKS: the real `ingestSnapshot` over a real committed capture, the edit to
# `systemTransactions` being the only synthesis.

const
  SysA = "0x" & repeat("a9", 32)
  SysB = "0x" & repeat("34", 32)
    ## Two identifiers in the shape Flow's are (`a9caece2…`, `3408f8b1…`) and
    ## in this capture's hex encoding, and deliberately NOT Flow's real ids:
    ## the subject is the member's shape, and a real Flow id in an Aztec capture
    ## would be a fact about neither chain.

proc publishedBlocks(outDir: string): seq[(string, string)] =
  ## Every published block object as (file name, bytes), sorted. Read off disk
  ## rather than through any reader, so the comparison is independent of the
  ## code under test.
  for path in walkDirRec(outDir / "d"):
    if "/block/" in path and path.endsWith(".json"):
      result.add (path.extractFilename, readFile(path))
  result.sort()

proc ingestWith(tag: string, edit: proc (doc: JsonNode)): (string, IngestResult) =
  ## The frames capture with one edit to its snapshot, ingested into a fresh
  ## tree. Returns the tree and the result; the caller removes the tree.
  let dir = tempOut("sys-in-" & tag)
  defer: removeDir dir
  let outDir = tempOut("sys-out-" & tag)
  copyCapture(dir)
  var doc = parseJson(readFile(dir / "snapshot.json"))
  edit(doc)
  writeFile(dir / "snapshot.json", pretty(doc, 1))
  let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))
  (outDir, ing)

proc dropFromBlocks(doc: JsonNode, id: string) =
  ## Remove `id` from every block's `transactions`, leaving its row in place.
  for b in doc["blocks"]:
    var kept = newJArray()
    for x in b["transactions"]:
      if x.getStr != id: kept.add x
    b["transactions"] = kept

proc refusalFor(tag: string, edit: proc (doc: JsonNode)): string =
  ## The refusal an edited frames capture draws, or "" if it ingests.
  try:
    let (outDir, _) = ingestWith(tag, edit)
    removeDir outDir
  except CatchableError as e:
    result = e.msg

suite "a block's system transactions are published on the block, counted nowhere, and never rows":
  asserted = 0

  test "every block carries the member verbatim and in order, though its ids repeat":
    let (pristine, base) = ingestWith("none", proc (doc: JsonNode) = discard)
    defer: removeDir pristine
    let (tree, ing) = ingestWith("all", proc (doc: JsonNode) =
      for b in doc["blocks"]: b["systemTransactions"] = %[SysA, SysB])
    defer: removeDir tree
    let blocks = publishedBlocks(tree)
    ck blocks.len == 26                      # every block, so the arm is not vacuous
    var carried, inOrder, txListsKept = 0
    let before = publishedBlocks(pristine)
    for i, (name, bytes) in blocks:
      let n = parseJson(bytes)
      if n{"systemTransactions"} != nil: inc carried
      if n{"systemTransactions"} == %[SysA, SysB]: inc inOrder
      if n["transactions"] == parseJson(before[i][1])["transactions"]: inc txListsKept
    ck carried == 26
    ck inOrder == 26
    ck txListsKept == 26
    # COUNTED NOWHERE. Fifty-two system transactions were added, and the totals
    # are the pristine capture's to the transaction.
    ck ing.transactions == base.transactions
    ck ing.transactions == 8
    let sumBase = parseJson(readFile(pristine / "d" / base.chain / "g" / "1" / "summary.json"))
    let sumNow = parseJson(readFile(tree / "d" / ing.chain / "g" / "1" / "summary.json"))
    ck sumNow["counters"]["transactions"] == sumBase["counters"]["transactions"]

  test "a block that settled none publishes no member, byte for byte":
    # An absent member and an empty array say the same thing, and both must
    # publish what every tree before the member published: nothing.
    let (pristine, _) = ingestWith("none2", proc (doc: JsonNode) = discard)
    defer: removeDir pristine
    let (emptied, _) = ingestWith("empty", proc (doc: JsonNode) =
      for b in doc["blocks"]: b["systemTransactions"] = newJArray())
    defer: removeDir emptied
    let before = publishedBlocks(pristine)
    ck before.len == 26
    ck publishedBlocks(emptied) == before
    var named = 0
    for (_, bytes) in before:
      if "systemTransactions" in bytes: inc named
    ck named == 0
    # …and ONE block carrying the member changes that block's object and no other.
    let (one, _) = ingestWith("one", proc (doc: JsonNode) =
      doc["blocks"][3]["systemTransactions"] = %[SysB, SysA])
    defer: removeDir one
    let after = publishedBlocks(one)
    var changed = 0
    for i in 0 ..< after.len:
      if after[i] != before[i]:
        inc changed
        ck parseJson(after[i][1])["systemTransactions"] == %[SysB, SysA]
    ck changed == 1

  test "each shape §5.2 rules out is refused by name, naming the block and the identifier":
    let want = cite("S5-SYSTEM-TRANSACTIONS")
    # The subjects, read off the committed capture rather than chosen: block 1 is
    # the one edited, block 0 settles the transaction it borrows, and the LAST
    # row is one block 1 does not settle — so "a row's txHash" and "another
    # block's transaction" are two different identifiers.
    let pristine = parseJson(readFile(framesCapture / "snapshot.json"))
    let blockHash = pristine["blocks"][1]["hash"].getStr
    let otherBlockTx = pristine["blocks"][0]["transactions"][0].getStr
    let rowId = pristine["transactions"][^1]["txHash"].getStr
    doAssert blockHash.len > 0 and rowId.len > 0 and otherBlockTx.len > 0
    doAssert otherBlockTx notin pristine["blocks"][1]["transactions"].getElems.mapIt(it.getStr)
    # Each case: (what it is, the edit, a string the refusal must name).
    let cases: seq[(string, proc (doc: JsonNode), string)] = @[
      ("not an array",
       proc (doc: JsonNode) = doc["blocks"][1]["systemTransactions"] = %SysA, blockHash),
      ("an element that is not a string",
       proc (doc: JsonNode) = doc["blocks"][1]["systemTransactions"] = %[%SysA, %7], blockHash),
      ("an empty identifier",
       proc (doc: JsonNode) = doc["blocks"][1]["systemTransactions"] = %[SysA, ""], blockHash),
      ("one identifier twice in one block",
       proc (doc: JsonNode) = doc["blocks"][1]["systemTransactions"] = %[SysA, SysB, SysA], SysA),
      ("an identifier ANOTHER block settles as a transaction",
       proc (doc: JsonNode) = doc["blocks"][1]["systemTransactions"] = %[otherBlockTx], otherBlockTx),
      # A ROW THAT NO BLOCK LISTS. In the committed capture every row's txHash is
      # also in some block's `transactions`, so listing `rowId` as it stands is
      # refused by the block half of the check and leaves the `txHash` half
      # unexercised: a reader that consulted only the blocks would pass. The edit
      # therefore takes the row out of every block's list first (the third
      # control below shows that alone ingests), so only the row can match.
      ("an identifier that is ONLY a row's txHash",
       proc (doc: JsonNode) =
         dropFromBlocks(doc, rowId)
         doc["blocks"][1]["systemTransactions"] = %[rowId], rowId),
    ]
    for (what, edit, names) in cases:
      let said = refusalFor("bad-" & what.replace(" ", "-"), edit)
      if want notin said or blockHash notin said or names notin said:
        checkpoint(what & ": got " & (if said.len == 0: "(no refusal at all)" else: said))
      ck want in said
      ck blockHash in said
      ck names in said
    # CONTROL: the same block with two distinct, unshared identifiers ingests —
    # and so does the SAME identifier in two different blocks, which is Flow.
    ck refusalFor("ok-one", proc (doc: JsonNode) =
      doc["blocks"][1]["systemTransactions"] = %[SysA, SysB]) == ""
    ck refusalFor("ok-two", proc (doc: JsonNode) =
      doc["blocks"][1]["systemTransactions"] = %[SysA]
      doc["blocks"][2]["systemTransactions"] = %[SysA]) == ""
    # …and the row taken out of every block's list, with no system member, ingests,
    # so the ONLY-a-row case above is refused by the rule and not by the removal.
    ck refusalFor("ok-unlisted-row", proc (doc: JsonNode) =
      dropFromBlocks(doc, rowId)) == ""

  test "assertion count":
    #   1 + 3 + 3 — 26 blocks, each carrying, in order, its own transactions kept;
    #               and three totals that did not move
    #   3 + 2     — empty = absent byte for byte, named nowhere; one block's edit
    #               changes that block (asserted once) and no other
    #   6 × 3 + 3 — six refusals, each citing, naming the block and the id; three
    #               controls
    expectCount(1 + 3 + 3 + 3 + 2 + 6 * 3 + 3)

# ── ADDRESS HISTORY BELOW THE WINDOW (`addressHistory`, §5.2) ───────────────────
#
# Spine need (f) of Recorder-Solana: a chain whose node serves an address's history
# with no index (Solana's `getSignaturesForAddress`) lets the producer carry it, and
# the reader publishes it as ONE more segment of that address's history, the oldest,
# whose entries are listed as `untraced` and open nothing. The frames capture pages
# no address, so each edit first gives its newest row a sender.

const HistAddr = "0x" & "ab".repeat(20)
const HistOther = "0x" & "cd".repeat(20)
const HistA = "0x" & "91".repeat(32)
const HistB = "0x" & "92".repeat(32)

proc lowestBlock(doc: JsonNode): int =
  result = high(int)
  for b in doc["blocks"]: result = min(result, b["number"].getInt)

proc withSender(doc: JsonNode) =
  doc["transactions"][0]["roles"] = %*[{"role": "sender", "address": HistAddr}]

proc historyOf(doc: JsonNode, address: string, entries: JsonNode): JsonNode =
  %*{"address": address, "complete": false, "limit": 2, "entries": entries}

proc twoBelow(doc: JsonNode): JsonNode =
  let lo = lowestBlock(doc)
  %*[{"txHash": HistA, "blockNumber": lo - 1, "timestamp": 5, "failed": false},
     {"txHash": HistB, "blockNumber": lo - 2, "timestamp": nil, "failed": true}]

proc addressIndexOf(outDir, address: string): JsonNode =
  ## The address index naming `address`, read off disk, or nil.
  for path in walkDirRec(outDir / "d"):
    if "/addr/" in path and path.endsWith(".json"):
      let n = parseJson(readFile(path))
      if n{"address"}.getStr == address: return n

suite "an address's chain history below the window is its oldest segment, and opens nothing":
  asserted = 0

  test "the history is one more segment, listed last, its entries untraced":
    let (plain, _) = ingestWith("hist-none", proc (doc: JsonNode) = withSender(doc))
    defer: removeDir plain
    let (tree, _) = ingestWith("hist-two", proc (doc: JsonNode) =
      withSender(doc)
      doc["addressHistory"] = %[historyOf(doc, HistAddr, twoBelow(doc))])
    defer: removeDir tree
    let before = addressIndexOf(plain, HistAddr)
    let after = addressIndexOf(tree, HistAddr)
    ck not before.isNil and not after.isNil
    ck after["segments"].len == before["segments"].len + 1
    # The window's segments are untouched and come first; the history is last.
    for i in 0 ..< before["segments"].len:
      ck after["segments"][i] == before["segments"][i]
    let lo = lowestBlock(parseJson(readFile(framesCapture / "snapshot.json")))
    let last = after["segments"][^1].getStr
    ck addressSegmentName(last).blocks == $(lo - 2) & "-" & $(lo - 1)
    ck addressSegmentName(last).digest == sha256Hex(readFile(tree / last))[0 ..< 32]
    let seg = parseJson(readFile(tree / last))
    ck seg["transactions"].len == 0
    ck seg["untraced"].len == 2
    ck seg["untraced"][0]["txHash"].getStr == HistA
    ck seg["untraced"][1]["failed"].getBool
    ck seg["untraced"][1]["timestamp"].kind == JNull
    ck not seg["complete"].getBool and seg["limit"].getInt == 2

  test "each shape §5.2 rules out is refused by name, naming the address":
    let want = cite("S5-ADDRESS-HISTORY-BELOW-WINDOW")
    let pristine = parseJson(readFile(framesCapture / "snapshot.json"))
    let lo = lowestBlock(pristine)
    let rowId = pristine["transactions"][^1]["txHash"].getStr
    let cases: seq[(string, proc (doc: JsonNode), string)] = @[
      ("an entry in the lowest published block",
       proc (doc: JsonNode) =
         withSender(doc)
         doc["addressHistory"] = %[historyOf(doc, HistAddr,
           %*[{"txHash": HistA, "blockNumber": lo}])], HistAddr),
      ("an entry that is a row",
       proc (doc: JsonNode) =
         withSender(doc)
         doc["addressHistory"] = %[historyOf(doc, HistAddr,
           %*[{"txHash": rowId, "blockNumber": lo - 1}])], HistAddr),
      ("entries oldest first",
       proc (doc: JsonNode) =
         withSender(doc)
         doc["addressHistory"] = %[historyOf(doc, HistAddr,
           %*[{"txHash": HistB, "blockNumber": lo - 2},
              {"txHash": HistA, "blockNumber": lo - 1}])], HistAddr),
      ("one address twice",
       proc (doc: JsonNode) =
         withSender(doc)
         doc["addressHistory"] = %[historyOf(doc, HistAddr, twoBelow(doc)),
                                   historyOf(doc, HistAddr, twoBelow(doc))], HistAddr),
      ("not an array",
       proc (doc: JsonNode) =
         doc["addressHistory"] = historyOf(doc, HistAddr, twoBelow(doc)), "not an array"),
      # bt-evm's review: an address no row pages lost its history silently.
      ("an address no row pages",
       proc (doc: JsonNode) =
         withSender(doc)
         doc["addressHistory"] = %[historyOf(doc, HistOther, twoBelow(doc))], HistOther),
      # …and the SAME address in another spelling (EIP-55 against lowercase).
      ("the paged address in another spelling",
       proc (doc: JsonNode) =
         withSender(doc)
         doc["addressHistory"] = %[historyOf(doc, HistAddr.toUpperAscii.replace("0X", "0x"),
                                             twoBelow(doc))], "0xABAB"),
      # A duplicate AFTER an object with no entries, which a check keyed by the
      # segments built missed.
      ("one address twice, the first with no entries",
       proc (doc: JsonNode) =
         withSender(doc)
         doc["addressHistory"] = %[historyOf(doc, HistAddr, newJArray()),
                                   historyOf(doc, HistAddr, twoBelow(doc))], HistAddr),
      ("one entry twice for one address",
       proc (doc: JsonNode) =
         withSender(doc)
         let lo = lowestBlock(doc)
         doc["addressHistory"] = %[historyOf(doc, HistAddr,
           %*[{"txHash": HistA, "blockNumber": lo - 1},
              {"txHash": HistA, "blockNumber": lo - 2}])], HistA),
    ]
    for (what, edit, names) in cases:
      let said = refusalFor("hist-bad-" & what.replace(" ", "-"), edit)
      if want notin said or names notin said:
        checkpoint(what & ": got " & (if said.len == 0: "(no refusal at all)" else: said))
      ck want in said
      ck names in said
    # CONTROLS: the well-formed history ingests, and so does a paged address
    # whose object has no entries (it is named once and publishes no segment).
    ck refusalFor("hist-ok", proc (doc: JsonNode) =
      withSender(doc)
      doc["addressHistory"] = %[historyOf(doc, HistAddr, twoBelow(doc))]) == ""
    ck refusalFor("hist-ok-empty", proc (doc: JsonNode) =
      withSender(doc)
      doc["addressHistory"] = %[historyOf(doc, HistAddr, newJArray())]) == ""

  test "assertion count":
    #   1 + 1 + 1 + 2 + 6 — both indexes; one more segment; the window's one
    #               segment unchanged; the range and the hash in its name; the
    #               segment's six facts
    #               (`complete` and `limit` asserted together)
    #   9 × 2 + 2 — nine refusals, each citing and naming; two controls
    expectCount(1 + 1 + 1 + 2 + 6 + 9 * 2 + 2)

# ───────────────────────────────────────────────────────────────────────────
proc traceIdsByTx(outDir: string): Table[string, string] =
  ## {tx -> traceArtifactId} for every published manifest, read off disk.
  for path in walkDirRec(outDir / "t"):
    if path.extractFilename != "manifest.json": continue
    let m = parseJson(readFile(path))
    result[m["tx"].getStr] = m["traceArtifactId"].getStr

suite "the recorder executable's digest is part of the trace address":
  # 2026-10-30, staging run 41103424764: the trace writer the chain recorders link
  # moved `meta.dat` 6 -> 7 under unchanged recorder commits, and 36 containers
  # changed bytes at unchanged `/t/**` addresses. The publisher refused all of them
  # as determinism incidents. `provenance.recorder.artifact` names the executable,
  # so a change linked into it moves the address; an absent one moves nothing.
  #
  # The frames capture's rows all name the build that re-recorded them in
  # `recordedBy`, which is not its `runtimeCommit`. The chain producers this field
  # is for write one commit to both, so `ownRecorder` makes this capture that
  # shape before anything is measured: every traced row recorded by the default.
  asserted = 0
  const A = "sha256:" & repeat('a', 64)
  const B = "sha256:" & repeat('b', 64)

  proc ownRecorder(doc: JsonNode) =
    doc["provenance"]["runtimeCommit"] = %firstOutcome(doc, "replayed")["recordedBy"].getStr

  proc withArtifact(artifact: string): proc (doc: JsonNode) =
    result = proc (doc: JsonNode) =
      ownRecorder(doc)
      if artifact.len > 0: doc["provenance"]["recorder"]["artifact"] = %artifact

  test "a stated artifact moves every address, and one digest is one address":
    let (outBase, _) = ingestWith("artifact-none", withArtifact(""))
    defer: removeDir outBase
    let (outA, _) = ingestWith("artifact-a", withArtifact(A))
    defer: removeDir outA
    let (outB, _) = ingestWith("artifact-b", withArtifact(B))
    defer: removeDir outB
    let (outAgain, _) = ingestWith("artifact-a-again", withArtifact(A))
    defer: removeDir outAgain
    let base = traceIdsByTx(outBase)
    let a = traceIdsByTx(outA)
    let b = traceIdsByTx(outB)
    ck base.len > 0 and base.len == a.len and a.len == b.len
    ck toSeq(base.keys).allIt(it in a and base[it] != a[it])   # the digest moved them
    ck toSeq(a.keys).allIt(it in b and a[it] != b[it])         # …and it is the digest
    ck traceIdsByTx(outAgain) == a                             # one digest, one address

  test "a row that names another build of its own keeps the commit-only address":
    # The digest describes the executable behind `runtimeCommit` and nothing else,
    # so a row recorded by some other build is addressed as it always was.
    const Other = "fedcba9876543210fedcba9876543210fedcba98"
    var subject = ""
    proc foreign(artifact: string): proc (doc: JsonNode) =
      result = proc (doc: JsonNode) =
        withArtifact(artifact)(doc)
        let row = firstOutcome(doc, "replayed")
        subject = row["txHash"].getStr
        row["recordedBy"] = %Other
    let (outPlain, _) = ingestWith("foreign-plain", foreign(""))
    defer: removeDir outPlain
    let (outA, _) = ingestWith("foreign-a", foreign(A))
    defer: removeDir outA
    let plain = traceIdsByTx(outPlain)
    let a = traceIdsByTx(outA)
    ck subject.len > 0 and subject in plain and subject in a
    ck plain[subject] == a[subject]
    ck toSeq(plain.keys).anyIt(it != subject and plain[it] != a[it])   # CONTROL

  test "assertion count":
    expectCount(4 + 3)

# ───────────────────────────────────────────────────────────────────────────
suite "an Aztec block's parent is a BLOCK HASH, resolved within the capture":
  asserted = 0
  # `parentArchiveRoot` holds Aztec's parent ARCHIVE ROOT (Ethereum's and Sui's
  # producers put the parent hash there). Published verbatim it named no block,
  # and every block page of the live site read "the oldest block this generation
  # indexes" — 403 of 403 pages of this capture.
  let outDir = tempOut("parents")
  discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: liveMainnet,
                                      generation: "1", scope: isFull))
  let snap = parseJson(readFile(liveMainnet / "snapshot.json"))
  var hashAt = initTable[int, string]()
  for b in snap["blocks"]: hashAt[b["number"].getInt] = b["hash"].getStr
  let lowest = toSeq(hashAt.keys).min

  test "every block but the oldest names the block below it as its parent":
    var linked, oldest = 0
    for h, hash in hashAt:
      let d = parseJson(readFile(outDir / "d" / "aztec-mainnet" / "block" / hash & ".json"))
      if h == lowest:
        inc oldest
        # Its parent is outside the capture: nothing to resolve it to, so the
        # producer's own value is kept rather than invented.
        ck d["parentHash"].getStr == snap["blocks"].getElems.filterIt(
             it["number"].getInt == h)[0]["parentArchiveRoot"].getStr
      else:
        if d["parentHash"].getStr == hashAt[h - 1]: inc linked
    ck oldest == 1
    ck linked == hashAt.len - 1

  test "MUTATION BITE: the raw field names no block in the capture":
    var resolvable = 0
    for b in snap["blocks"]:
      if b["parentArchiveRoot"].getStr in toSeq(hashAt.values): inc resolvable
    ck resolvable == 0

  test "assertion count":
    expectCount(4)
  removeDir outDir

# ───────────────────────────────────────────────────────────────────────────
# §5.3's STATED FACTS — CPC-7.
#
# Data-Contract.md §5.2a: from `blocktracer/chain-snapshot@3` on, the four facts
# a producer states — `provenance.recorder` (`id`, `traceSchema`),
# `provenance.prestateStrategy`, `transactions[].cost` and
# `transactions[].executions` — are MANDATORY members, and a `@3` short of one
# is refused naming the member and its rule.
#
# `@1` AND `@2` SHORT OF ONE ARE REFUSED TOO, and these arms pin that. It is the
# reader's behaviour since the facts were lifted out of it, kept by the
# operator's ruling of 2026-12-19 (q-20261219T015711-97a463): the published
# contract has no "not stated" form for any of the four — a trace address is
# derived from the recorder and the execution selector, a manifest must carry a
# `prestateStrategy` from §1.4's closed set, and a transaction's `cost` and
# `executions` are required published members — so reading an older snapshot
# without them would mean this reader choosing a value or inventing a published
# shape. §5.2a's earlier "read, and publishes them as not stated" awaits a
# separate design; when it lands, the `@1`/`@2` arms below are the ones that change,
# and they are written to fail loudly when they do.
#
# WHAT "NOTHING IS PUBLISHED" MEANS HERE, measured rather than asserted. The two
# provenance facts are refused before the reader writes anything, so the output
# tree is EMPTY. The two row facts are refused inside the transaction loop,
# after block objects have been written into the output directory — so those
# arms assert what makes a generation visible is absent: no `root.json`, no
# `current.json`, no summary. A publisher reads neither a tree without a root
# nor a chain without a pointer.
#
# NO MOCKS: the real `ingestSnapshot` over a copy of the committed
# `aztec-testnet-frames` capture, with exactly one member removed per arm.

type FactDrop = object
  member: string      ## what the refusal must name
  rule: string        ## the rule id it must cite
  rowFact: bool       ## refused inside the row loop (true) or before any write

const FactDrops = [
  FactDrop(member: "provenance.recorder", rule: "S5-RECORDER-STATED"),
  FactDrop(member: "provenance.recorder.id", rule: "S5-RECORDER-STATED"),
  FactDrop(member: "provenance.recorder.traceSchema", rule: "S5-RECORDER-STATED"),
  FactDrop(member: "provenance.prestateStrategy", rule: "S5-PRESTATE-STATED"),
  FactDrop(member: "transactions[].cost", rule: "S5-COST-VECTOR", rowFact: true),
  FactDrop(member: "transactions[].executions", rule: "S5-EXECUTIONS-NAMED",
           rowFact: true),
  # THE UNTRACED HALF OF THE ROW FACTS. A row with no container still names its
  # executions — its trace-selection row is keyed by the selector — so the
  # refusal is not a property of traced rows only.
  FactDrop(member: "transactions[].executions (chain-absent row)",
           rule: "S5-EXECUTIONS-NAMED", rowFact: true)]

proc dropFact(doc: JsonNode, d: FactDrop): string =
  ## Remove exactly one fact; return the text the refusal must contain to have
  ## NAMED it (the member as the reader's sentence spells it).
  case d.member
  of "provenance.recorder":
    doc["provenance"].delete("recorder")
    "no `provenance.recorder` at all"
  of "provenance.recorder.id":
    doc["provenance"]["recorder"].delete("id")
    "a `provenance.recorder` with no `id`"
  of "provenance.recorder.traceSchema":
    doc["provenance"]["recorder"].delete("traceSchema")
    "a `provenance.recorder` with no `traceSchema`"
  of "provenance.prestateStrategy":
    doc["provenance"].delete("prestateStrategy")
    "states no `provenance.prestateStrategy`"
  of "transactions[].cost":
    firstOutcome(doc, "replayed").delete("cost")
    "states no `cost`"
  of "transactions[].executions":
    firstOutcome(doc, "replayed").delete("executions")
    "states no `executions`"
  else:
    firstOutcome(doc, "private-only").delete("executions")
    "states no `executions`"

proc ingestFacts(tag, format: string, d: FactDrop, drop: bool):
    tuple[said, outDir: string, ing: IngestResult] =
  let dir = tempOut("facts-in-" & tag)
  copyCapture(dir)
  var doc = parseJson(readFile(dir / "snapshot.json"))
  doc["format"] = %format
  let named = (if drop: dropFact(doc, d) else: "")
  writeFile(dir / "snapshot.json", pretty(doc, 1))
  result.outDir = tempOut("facts-out-" & tag)
  try:
    result.ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: result.outDir, snapshotDir: dir,
                                             generation: "1", scope: isFull))
  except ValueError as e:
    result.said = e.msg
  if drop and named notin result.said:
    checkpoint(d.member & " on " & format & ": the refusal does not name the member (" &
               named & "); got: " & result.said)
    result.said = ""                   # so the arm's `named` check below fails
  removeDir dir

proc sealed(outDir: string): bool =
  ## Did the run make a generation VISIBLE — the chain's pointer, a generation
  ## root or its summary? Matched by PATH, not by file name: a source bundle has
  ## a `current.json` of its own (`sources/<codeHash>/current.json`), written as
  ## each bundle is, and it makes no generation visible.
  for rel in walkDirRec(outDir, relative = true):
    let parts = rel.split(DirSep)
    if parts.len == 3 and parts[0] == "d" and parts[2] == "current.json": return true
    if parts.len == 5 and parts[0] == "d" and parts[2] == "g" and
       parts[4] in ["root.json", "summary.json"]: return true
  false

proc objectCount(outDir: string): int =
  for _ in walkDirRec(outDir): inc result

suite "§5.3's facts: required by name on @3, and @1/@2 short of one is refused too (CPC-7)":
  asserted = 0

  # `@1` too, and not only `@2`: §5.2a's held-out `@1` subjects are read with
  # `refusalReason` optional, and that relaxation must not reach the facts.
  for format in ["blocktracer/chain-snapshot@3", "blocktracer/chain-snapshot@2",
                 "blocktracer/chain-snapshot@1"]:
    let promised = format.endsWith("@3")
    for d in FactDrops:
      test format & " missing " & d.member & " is refused naming it and " & d.rule:
        let tag = $format[^1] & "-" & d.member.multiReplace(("[]", ""), (".", "-"),
                                                            (" ", "-"), ("(", ""), (")", ""))
        let r = ingestFacts(tag, format, d, drop = true)
        defer: removeDir r.outDir
        ck r.said.len > 0                              # refused, and named the member
        ck ruleIdsIn(r.said) == @[d.rule]              # …citing its own rule, only
        # …and saying which kind of refusal it is. `@3` broke a promise its own
        # token made; `@2` never made one and is refused because nothing could be
        # published in the fact's place without this reader choosing it.
        if promised:
          ck (format & " requires it (Data-Contract.md §5.2a)") in r.said
        else:
          ck (format & ", which does not require it") in r.said
        # NOTHING VISIBLE, measured — see the suite header for why the row facts
        # are held to "no root, no pointer, no summary" rather than to zero files.
        ck not sealed(r.outDir)
        if not d.rowFact: ck objectCount(r.outDir) == 0

    test format & " CONTROL: the same capture with every fact present is read whole":
      let r = ingestFacts($format[^1] & "-control", format, FactDrops[0], drop = false)
      defer: removeDir r.outDir
      ck r.said.len == 0
      ck r.ing.transactions == 8
      ck r.ing.withTrace == 6
      ck sealed(r.outDir)
      # AND IT PUBLISHES THE FACTS IT STATES, verbatim — the producer's values,
      # not ones this reader holds. Read back from the published objects.
      let snap = parseJson(readFile(framesCapture / "snapshot.json"))
      let reg = parseJson(readFile(r.outDir / "registry" / "chains.v1.json"))
      let row = reg["chains"]["aztec-testnet-frames"]
      ck row["recorder"]["id"].getStr == snap["provenance"]["recorder"]["id"].getStr
      ck row["traceSchema"].getStr == snap["provenance"]["recorder"]["traceSchema"].getStr
      var manifests, stated = 0
      var costs, selectors = 0
      for path in walkDirRec(r.outDir):
        if path.extractFilename == "manifest.json":
          inc manifests
          if parseJson(readFile(path))["prestateStrategy"].getStr ==
             snap["provenance"]["prestateStrategy"].getStr: inc stated
        elif "/tx/" in path and path.endsWith(".json"):
          let f = parseJson(readFile(path))
          let h = f["id"]["hash"].getStr
          for t in snap["transactions"]:
            if t["txHash"].getStr != h: continue
            if f["cost"] == t["cost"]: inc costs
            if f["executions"].len == t["executions"].len and
               f["executions"][0]["selector"] == t["executions"][0]["selector"]:
              inc selectors
      ck manifests == 6
      ck stated == manifests
      ck costs == 8
      ck selectors == 8

  # 3 formats × (7 drops × 5 checks, minus the 3 row drops' zero-object check)
  # + 3 controls × 10.
  expectCount(3 * (7 * 5 - 3) + 3 * 10)

# ───────────────────────────────────────────────────────────────────────────
# `@4` RETIRES `not-first-in-block` — L6, intra-block replay.
#
# Data-Contract.md §5.2a: `blocktracer/chain-snapshot@4` is `@3` plus ONE
# PROHIBITION. No row carries `outcome` or `refusalReason` `not-first-in-block`,
# because the runtime now replays a transaction at any index of its block, and a
# `@4` row carrying either is refused naming the row and
# S5-NOT-FIRST-IN-BLOCK-RETIRED. `@1`–`@3` rows carrying it are read WHOLE: the
# outcome stays in the untraced population, the member stays in the closed set,
# and the row reaches the published tree as it was written. Its durability is now
# `repairable` (refusal-reasons.json), which is what makes a page grade it as
# awaiting re-decision rather than as permanent.
#
# The subject is the same constructed two-row snapshot under every token: one
# edit, the `format` line, separates the refusal from the read. Each `@4` arm
# moves the retired value into ONE member at a time, so the refusal is shown to
# fire on either member alone and not only on the pair.
#
# NO MOCKS: the real `ingestSnapshot` over a real temporary directory.

proc retiredSubject(format: string, outcome = "not-first-in-block",
                    refusalReason = "not-first-in-block"): JsonNode =
  %*{
    "format": format,
    "provenance": {"kind": "live-capture", "chain": "aztec-testnet",
                   "label": "t", "endpoint": "http://x", "capturedAt": "2026-12-19",
                   "nodeVersion": "5.2.0", "runtimeCommit": "deadbeefdeadbeef",
                   "recorder": {"id": "aztec-avm", "traceSchema": "some-schema/1"},
                   "prestateStrategy": "hydrated-from-node"},
    "window": {"tip": 12, "finalized": 10, "replayableFrom": 11,
               "replayableTo": 12, "blocks": 2},
    # Stated, not derived: `@2`–`@4` reconcile `accountedFor` against the rows,
    # and `writeSnapshot` derives it for `@2` only.
    "counts": {"blocks": 1, "transactions": 2, "accountedFor": 2},
    "blocks": [
      {"number": 11, "hash": "0xb11", "time": 1788000000,
       "transactions": ["0xaa", "0xab"],
       "archiveRoot": "0xa11", "parentArchiveRoot": "0xa10"},
    ],
    "transactions": [
      {"txHash": "0xaa", "blockNumber": 11, "txIndexInBlock": 0, "revertCode": 0,
       "transactionFee": "0x1",
       "cost": [{"name": "fee", "used": "0x1", "unit": "u", "token": "T"}],
       "executions": [{"selector": "only"}],
       "bodyRetained": false, "effectVisible": true, "firstInBlock": true,
       "outcome": "not-attempted", "refusalReason": "not-attempted",
       "reason": "This run did not reach it."},
      # The row a pre-L6 producer wrote for an index > 0 transaction.
      {"txHash": "0xab", "blockNumber": 11, "txIndexInBlock": 1, "revertCode": 0,
       "transactionFee": "0x1",
       "cost": [{"name": "fee", "used": "0x1", "unit": "u", "token": "T"}],
       "executions": [{"selector": "only"}],
       "bodyRetained": false, "effectVisible": true, "firstInBlock": false,
       "outcome": outcome, "refusalReason": refusalReason,
       "reason": "Recorded by a producer that did not apply the predecessors' effects."},
    ],
  }

proc ingestRetired(tag: string, doc: JsonNode): tuple[said, outDir: string, ok: bool] =
  let dir = tempOut("nfib-" & tag)
  defer: removeDir dir
  result.outDir = tempOut("nfib-" & tag & "-out")
  writeSnapshot(dir, doc)
  try:
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: result.outDir, snapshotDir: dir,
                                        generation: "1", scope: isFull))
    result.ok = true
  except CatchableError as e:
    result.said = e.msg

suite "`@4` refuses a `not-first-in-block` row by name; `@1`–`@3` read it whole (L6)":
  asserted = 0

  test "the policy: `@4` retires the value in both members, and no older token does":
    const R = "S5-NOT-FIRST-IN-BLOCK-RETIRED"
    ck snapshotRetiredRule("blocktracer/chain-snapshot@4", "transactions[].outcome",
                           "not-first-in-block") == R
    ck snapshotRetiredRule("blocktracer/chain-snapshot@4", "transactions[].refusalReason",
                           "not-first-in-block") == R
    for older in ["blocktracer/chain-snapshot@1", "blocktracer/chain-snapshot@2",
                  "blocktracer/chain-snapshot@3"]:
      ck snapshotRetiredRule(older, "transactions[].outcome", "not-first-in-block") == ""
    # The outcome stays an outcome, untraced, so older tokens can read it.
    ck isUntracedSnapshotOutcome("not-first-in-block")
    # ANTI-VACUITY: `@4` retires that value and nothing else in these members.
    ck snapshotRetiredRule("blocktracer/chain-snapshot@4", "transactions[].outcome",
                           "not-attempted") == ""

  for (tag, outcome, member, field) in [
      ("both", "not-first-in-block", "not-first-in-block", "outcome"),
      ("outcome-only", "not-first-in-block", "not-attempted", "outcome"),
      ("member-only", "not-attempted", "not-first-in-block", "refusalReason")]:
    test "`@4` with the retired value in " & tag & " is refused, naming the row and the rule":
      let r = ingestRetired("v4-" & tag,
                            retiredSubject("blocktracer/chain-snapshot@4", outcome, member))
      defer: removeDir r.outDir
      ck not r.ok
      ck ruleIdsIn(r.said) == @["S5-NOT-FIRST-IN-BLOCK-RETIRED"]   # its own rule only
      ck "0xab" in r.said and "in block 11" in r.said and "at index 1" in r.said
      ck ("carries " & field & " 'not-first-in-block'") in r.said
      # NOTHING WAS WRITTEN: the refusal is in the reader's pre-pass, before any
      # object of the generation exists.
      var written = 0
      for _ in walkDirRec(r.outDir): inc written
      ck written == 0

  for format in ["blocktracer/chain-snapshot@3", "blocktracer/chain-snapshot@2",
                 "blocktracer/chain-snapshot@1"]:
    test format & " CONTROL: the same rows are read WHOLE, the retired row as written":
      let r = ingestRetired("v" & $format[^1], retiredSubject(format))
      defer: removeDir r.outDir
      if not r.ok: checkpoint(format & " refused: " & r.said)
      ck r.ok
      let overlay = parseJson(readFile(r.outDir / "d" / "aztec-testnet" / "ts" / "1" /
                                       shardKeyFor("hex", "0xab") / "0xab.json"))
      ck overlay["trace"]["availability"].getStr == "absent"
      ck overlay["trace"]{"refusalReason"}.getStr == "not-first-in-block"

  test "the committed capture that carries the member stays at `@3` and is read whole":
    # `client/fixtures/chain/aztec-testnet` holds four `not-first-in-block` rows
    # and is HELD AT `@3` BY ITS CONTENT (tools/chain/migrate-retired-values.mjs):
    # §5.2a never rewrites an older snapshot, so it is the real-capture subject
    # for "an `@3` row carrying it is read whole".
    let fix = currentSourcePath().parentDir.parentDir / "client" / "fixtures" / "chain" /
              "aztec-testnet"
    let snap = parseJson(readFile(fix / "snapshot.json"))
    ck snap["format"].getStr == "blocktracer/chain-snapshot@3"
    var nfib = 0
    for t in snap["transactions"]:
      if t{"outcome"}.getStr == "not-first-in-block": inc nfib
    ck nfib == 4
    # …and READ WHOLE: the real reader over the real capture, every row published.
    let outDir = tempOut("nfib-held-out")
    defer: removeDir outDir
    let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: fix,
                                          generation: "1", scope: isFull))
    ck ing.transactions == snap["transactions"].len

  # 1 policy test × 7, 3 refusal arms × 5, 3 controls × 3, the held capture × 3.
  expectCount(7 + 3 * 5 + 3 * 3 + 3)


# ───────────────────────────────────────────────────────────────────────────
# SOURCE IS SHOWN ONLY FOR A CLASS WHOSE RECORDS STATE A LISTED PINNED RELEASE
# (tools/chain/source-display.json, Source-Resolution.md §4.4).
#
# A chain binds the bytecode it ran, and a resolved artifact is proved against that
# bytecode, its artifact hash and its class id. Until a rebuild can tie its source text
# and debug information to the code, they are shown
# only for a class whose artifact entry AND source bundle both state
# `binding: "pinned-package"` with a pin `{name, version, integrity}` that is exactly
# one release the table lists. The provider string is descriptive: it must name the
# pinned release, and alone it admits nothing.
#
# THE SUBJECT IS THE COMMITTED `aztec-testnet-frames` CAPTURE, whose one positioned
# transaction carries the 32 real FeeJuice files. That capture was written by a
# runtime that states no binding, so AS COMMITTED it is shown at the bytecode level;
# each case below edits only the records the rule reads (binding, pin, origin), or
# one sidecar where the case is about that sidecar.
#
# NO MOCKS: the real `ingestSnapshot` and the real validator, over the real capture,
# on a real temporary directory. The binding records a case writes are the shape the
# runtime that states them writes (aztec-avm-runtime `replay/src/artifact_resolution.ts`
# `sourceBundlesFor` and the `--json` report of `replay_settled_transaction.mjs`), and
# the two pins are the ones `tools/chain/source-display.json` records from the pinned
# runtimes' lockfiles.


type ShownRun = object
  ok: bool
  said: string
  outDir: string
  notices: seq[string]   ## `IngestResult.sidecarNotices`
  digestWithheld: seq[tuple[txHash, codeHash, why: string]]
    ## `IngestResult.withheldForDigest`
  kept: seq[string]      ## the transactions of `IngestResult.tracesKept`
  inBase: bool           ## `deltaOverPointer`: the base holds the trace where its pointer says

proc ingestWith(tag: string, edit: proc (dir: string), synthetic = false): ShownRun =
  ## `synthetic` is `IngestConfig.syntheticSidecars`: false is what production does.
  let inDir = tempOut("shown-in-" & tag)
  result.outDir = tempOut("shown-out-" & tag)
  copyCapture(inDir)
  edit(inDir)
  try:
    let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: result.outDir, snapshotDir: inDir,
                                          generation: "1", scope: isFull,
                                          syntheticSidecars: synthetic))
    result.notices = ing.sidecarNotices
    result.digestWithheld = ing.withheldForDigest
    result.ok = true
  except CatchableError as e:
    result.said = e.msg
  removeDir inDir

proc shownBundleDir(outDir: string): string = outDir / "src" / ShownChain / ShownClass

proc bundlePublished(classDir: string): bool =
  ## Whether a class's `/src` directory holds a bundle object, not only its pointer.
  if not dirExists(classDir): return false
  for f in walkDir(classDir):
    if f.kind == pcFile and f.path.extractFilename != "current.json": return true
  false

proc withdrawn(classDir: string): bool =
  ## Whether a class's pointer withdraws it: `{"chain", "codeHash", "withheld": true}`
  ## and nothing else (docs/data-contract.md, "A source pointer").
  let p = classDir / "current.json"
  if not fileExists(p): return false
  let cur = parseJson(readFile(p))
  cur.kind == JObject and cur.len == 3 and cur{"withheld"} == %true and
    cur{"codeHash"}.getStr == classDir.extractFilename and
    cur{"chain"}.getStr == classDir.parentDir.extractFilename

proc shownManifest(outDir: string): tuple[m: JsonNode, dir: string] =
  for path in walkDirRec(outDir / "t"):
    if path.extractFilename != "manifest.json": continue
    let m = parseJson(readFile(path))
    if m{"tx"}.getStr == PositionedTx: return (m, path.parentDir)
  (nil, "")

proc shownTxPath(outDir: string): string =
  for path in walkDirRec(outDir / "d" / ShownChain / "tx"):
    if path.extractFilename == PositionedTx & ".json": return path
  ""

proc shownArtifact(outDir: string): JsonNode =
  let p = shownTxPath(outDir)
  if p.len == 0: return nil
  let arts = parseJson(readFile(p)){"native"}{"replay"}{"artifacts"}
  if arts == nil or arts.kind != JArray: return nil
  for a in arts:
    if a{"contractClassId"}.getStr == ShownClass: return a
  nil

proc sourceFindings(outDir: string): seq[string] =
  ## Every validator finding about this chain's source display: the bundle objects,
  ## the decision, and the positions and frames beside the manifest.
  for f in validateTreeFindings(outDir):
    if ("src/" & ShownChain & "/") in f.context or ShownClass in f.message or
       "positions.json" in f.context or "calltrace.json" in f.context or
       "sourceLevel" in f.message:
      result.add f.errorLine

proc frameText(mdir: string): string =
  if fileExists(mdir / "calltrace.json"): readFile(mdir / "calltrace.json") else: ""

template expectShown(r: ShownRun, shown: bool) =
  if not r.ok: checkpoint("refused: " & r.said)
  ck r.ok
  # A withheld class publishes no bundle, and its pointer withdraws it.
  ck bundlePublished(shownBundleDir(r.outDir)) == shown and
     withdrawn(shownBundleDir(r.outDir)) == not shown
  let (m, mdir) = shownManifest(r.outDir)
  ck m != nil and m["sourceBundles"].hasKey(ShownClass) == shown
  ck m != nil and fileExists(mdir / "positions.json") == shown
  # The manifest names only the languages of the bundles it points at.
  ck m != nil and (m["execution"]["languages"].len > 0) == shown
  # The call frames carry the class's function names only when it is shown.
  ck ("FeeJuice::public_dispatch" in frameText(mdir)) == shown
  ck (BytecodeFrameName in frameText(mdir)) == not shown
  let a = shownArtifact(r.outDir)
  # The class still resolved at the bytecode level either way.
  ck a != nil and a{"resolved"}.getBool
  # THE DECISION IS THE POINTER (Static-Site-Architecture.md §2.1a): the transaction
  # object carries no display decision, shown or not.
  ck a != nil and not a.hasKey("sourceShown") and not a.hasKey("binding") and
     not a.hasKey("pin")

suite "source is shown only for a class whose records state a listed pinned release":
  asserted = 0

  test "CONTROL: pinned-package with the 5.3.0-nightly pin is shown, and the tree validates":
    let r = ingestWith("ok53", proc (d: string) = bindPinned(d))
    defer: removeDir r.outDir
    expectShown(r, true)
    let found = sourceFindings(r.outDir)
    if found.len > 0: checkpoint(found.join("\n"))
    ck found.len == 0

  test "CONTROL: pinned-package with the 6.0.0 pin is shown, and the tree validates":
    let r = ingestWith("ok60", proc (d: string) =
      bindBoth(d, "pinned-package", Pin60, Origin60))
    defer: removeDir r.outDir
    expectShown(r, true)
    ck sourceFindings(r.outDir).len == 0

  test "the capture as its runtime wrote it, which states no binding, is shown at the bytecode level":
    let r = ingestWith("asis", proc (d: string) = discard)
    defer: removeDir r.outDir
    expectShown(r, false)
    ck sourceFindings(r.outDir).len == 0

  test "the committed capture, bound to the pinned release, is shown":
    # As committed, with no edit: `tools/chain/bind-pinned-records.mjs` stated the
    # pinned binding and pin on its FeeJuice records, with the debug information
    # re-derived from the release, so the class is admitted by the ordinary decision.
    let inDir = tempOut("shown-in-committed")
    var r = ShownRun(ok: true, outDir: tempOut("shown-out-committed"))
    copyDir(framesCapture, inDir)
    defer:
      removeDir inDir
      removeDir r.outDir
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: r.outDir,
                                        snapshotDir: inDir, generation: "1", scope: isFull))
    expectShown(r, true)
    ck sourceFindings(r.outDir).len == 0

  # THE CASES THAT MUST NOT BE SHOWN. Each states its records consistently on both
  # sides, so the capture ingests and the class decision alone withholds it.
  let withheldCases: seq[tuple[name, binding: string, pin: JsonNode, origin, refusal: string]] = @[
    ("the SAME provider string with binding unbound", "unbound", nil, Origin53, ""),
    ("the same provider string and no binding at all", "", nil, Origin53, ""),
    ("pinned-package with no pin", "pinned-package", nil, Origin53, ""),
    ("pinned-package with a debug-conflict refusal", "pinned-package", Pin53, Origin53,
     "debug-conflict"),
    ("rebuilt, with no rebuild record", "rebuilt", Pin53, Origin53, ""),
    ("a version the table does not list",
     "pinned-package", pinJson("@aztec/protocol-contracts", "5.2.0", Pin53["integrity"].getStr),
     "npm:@aztec/protocol-contracts@5.2.0 FeeJuice", ""),
    ("a listed version with a different integrity",
     "pinned-package", pinJson("@aztec/protocol-contracts", "5.3.0-nightly.20260819",
       "sha512-" & "A".repeat(86) & "=="), Origin53, ""),
    ("an integrity that is not one full sha512 (truncated)",
     "pinned-package", pinJson("@aztec/protocol-contracts", "5.3.0-nightly.20260819",
       Pin53["integrity"].getStr[0 ..< 60]), Origin53, ""),
    ("an integrity that is a sha384",
     "pinned-package", pinJson("@aztec/protocol-contracts", "5.3.0-nightly.20260819",
       "sha384-" & "A".repeat(64)), Origin53, ""),
    ("a package the table does not list",
     "pinned-package", pinJson("@someone/protocol-contracts", "5.3.0-nightly.20260819",
       Pin53["integrity"].getStr), "npm:@someone/protocol-contracts@5.3.0-nightly.20260819 FeeJuice", ""),
    ("a listed pin whose origin names another release", "pinned-package", Pin53, Origin60, ""),
    ("a listed pin whose origin is an explorer's", "pinned-package", Pin53,
     "aztecscan:https://api.testnet.aztecscan.xyz/l2/artifacts/0x1a57 FeeJuice", ""),
  ]
  for c in withheldCases:
    let cc = c
    test cc.name & " is shown at the bytecode level":
      let r = ingestWith("no", proc (d: string) =
        bindBoth(d, cc.binding, cc.pin, cc.origin, cc.refusal))
      defer: removeDir r.outDir
      expectShown(r, false)

  test "assertion count":
    # `expectShown` is 9 assertions. 2 controls x (9 + the validator's 1), the
    # unbound capture's 9 + 1, the committed (bound) capture's 9 + 1, and 12 withheld
    # cases x 9.
    expectCount(2 * 10 + 10 + 10 + 12 * 9)

# ───────────────────────────────────────────────────────────────────────────
# A RESOLUTION MEASURED AFTERWARDS MAY FILL A MISSING BINDING, NEVER REPLACE ONE
# (Source-Resolution.md §4.4).
#
# The committed `aztec-testnet-frames` capture states no binding for FeeJuice, so as
# committed the class is shown at the bytecode level. Each case writes the capture an
# `artifact-resolution.json` sidecar, the file `resolve-frozen-artifacts.mjs --write`
# emits, with one entry for FeeJuice's address in the shape that tool writes, and
# changes one thing about it.
#
# THE CAPTURE WINS WHERE IT STATES A BINDING. The capture is the answer recorded as
# the transaction executed; a later answer that could override it could also take a
# correct page down. So a sidecar entry that disagrees with a binding the capture
# states is ignored and reported, in both directions.
#
# NO MOCKS: the real `ingestSnapshot` and the real validator over the real capture.

const
  PinnedRuntime = "44341aef94c6822ddf298ab9ab5eb399b05c7210"
    ## flake.lock's `aztec-avm-runtime` revision, listed in tools/chain/sidecar-runtimes.json
  UnlistedRuntime = "1111111111111111111111111111111111111111"
  FixtureSidecarRuntime = "29bd9cfd5b01ea45d9d35ab82c24d1da683dd061"
    ## The revision the committed client/fixtures/chain/aztec* sidecars name. Those
    ## sidecars are marked synthetic (client/fixtures/chain/README.md).

proc capturedEntry(dir: string): JsonNode =
  let snap = parseJson(readFile(dir / "snapshot.json"))
  for t in snap["transactions"]:
    if t{"txHash"}.getStr != PositionedTx: continue
    for a in t["artifacts"]:
      if a{"contractClassId"}.getStr == ShownClass: return a
  nil

proc sidecarEntry(dir: string): JsonNode =
  ## FeeJuice as a runtime that states its binding and admission resolves it now: the
  ## capture's own class id, artifact hash and debug digest, the 5.3.0-nightly pin.
  let a = capturedEntry(dir)
  %*{"address": ShownAddress, "contractClassId": ShownClass,
     "artifactHash": a["artifactHash"], "debugDigest": a["debugDigest"],
     "resolved": true, "origin": Origin53, "corroboration": "single-distributor",
     "binding": "pinned-package", "bindingRefusal": nil, "pin": Pin53,
     "admitted": true,
     # The current resolver states where the executed class id came from; one that
     # states nothing binds nothing (Source-Resolution §4.4).
     "executedClassFrom": "capture",
     "verifiedWith": {"name": "@aztec/stdlib", "version": "5.3.0-nightly.20260819",
                      "integrity": "sha512-" & "B".repeat(86) & "=="}}

proc writeSidecar(dir: string, entry: JsonNode, runtime = PinnedRuntime) =
  writeFile(dir / "artifact-resolution.json", pretty(%*{
    "format": "blocktracer/artifact-resolution@1",
    "chain": ShownChain,
    "measuredAt": "2026-12-19T00:00:00.000Z",
    "measuredBy": {"tool": "tools/chain/resolve-frozen-artifacts.mjs",
                   "runtimeCommit": runtime},
    "transactions": [{"txHash": PositionedTx, "artifacts": [entry]}]}, 1))

proc withSidecar(edit: proc (e: JsonNode), runtime = PinnedRuntime): proc (d: string) =
  result = proc (d: string) =
    let e = sidecarEntry(d)
    edit(e)
    writeSidecar(d, e, runtime)

proc postHocBundle(outDir: string): JsonNode =
  let p = shownBundleDir(outDir) / "current.json"
  if not fileExists(p): return nil
  parseJson(readFile(outDir / parseJson(readFile(p))["bundle"].getStr))

proc noticeSays(r: ShownRun, words: string): bool =
  for n in r.notices:
    if ShownClass in n and words in n: return true
  false

suite "a sidecar may fill a missing binding, never replace one":
  asserted = 0

  test "CONTROL: a sidecar whose class, artifact hash and debug digest match fills it":
    let r = ingestWith("ph-ok", withSidecar(proc (e: JsonNode) = discard))
    defer: removeDir r.outDir
    expectShown(r, true)
    let b = postHocBundle(r.outDir)
    # The bundle states the supplied binding and pin, and says it was measured afterwards.
    ck b != nil and b["debug"]{"measuredPostHoc"}.getBool
    ck b != nil and b["debug"]{"binding"}.getStr == "pinned-package" and
       b["debug"]{"pin"} == Pin53
    ck r.notices.len == 0
    let found = sourceFindings(r.outDir)
    if found.len > 0: checkpoint(found.join("\n"))
    ck found.len == 0

  test "CONTROL: the artifact hash and digest are taken from the bundle where the entry has none":
    let r = ingestWith("ph-bundle", proc (d: string) =
      let e = sidecarEntry(d)
      editArtifact(d, proc (a: JsonNode) =
        a.delete("artifactHash")
        a.delete("debugDigest"))
      writeSidecar(d, e))
    defer: removeDir r.outDir
    expectShown(r, true)

  # EACH EQUALITY, BROKEN ALONE. Dropping any one comparison from `sidecarSupplement`
  # turns its case shown.
  let mismatches: seq[tuple[name, member, words: string]] = @[
    ("another class id at the same address", "contractClassId", "is for class"),
    ("another artifact hash", "artifactHash", "artifact hash"),
    ("another debug digest", "debugDigest", "debug digest"),
  ]
  for m in mismatches:
    let mm = m
    test "a sidecar entry with " & mm.name & " is withheld and reported":
      let r = ingestWith("ph-mm", withSidecar(proc (e: JsonNode) =
        e[mm.member] = %("0x" & "9".repeat(64))))
      defer: removeDir r.outDir
      if mm.member == "contractClassId":
        # Another CLASS is not a doubt about FeeJuice's artifact but about which class
        # the transaction ran (Source-Resolution §4.4): the transaction binds no class
        # and its generation state says so, and it decides nothing about FeeJuice, so
        # FeeJuice is neither published nor withdrawn on its word.
        if not r.ok: checkpoint("refused: " & r.said)
        ck r.ok
        ck not bundlePublished(shownBundleDir(r.outDir)) and
           not withdrawn(shownBundleDir(r.outDir))
        let (m, mdir) = shownManifest(r.outDir)
        ck m != nil and not m["sourceBundles"].hasKey(ShownClass)
        ck m != nil and not fileExists(mdir / "positions.json")
        ck m != nil and m["execution"]["languages"].len == 0
        ck "FeeJuice::public_dispatch" notin frameText(mdir)
        ck BytecodeFrameName in frameText(mdir)
        let a = shownArtifact(r.outDir)
        ck a != nil and a{"resolved"}.getBool
        ck a != nil and not a.hasKey("sourceShown") and not a.hasKey("binding")
        var stated = ""
        for p in walkDirRec(r.outDir / "d" / ShownChain / "g"):
          if "/txstate/" in p:
            let st = parseJson(readFile(p)){"states"}
            if st != nil:
              for k, v in st:
                if k.toLowerAscii == PositionedTx.toLowerAscii: stated = v{"sourceWithheld"}.getStr
        ck stated == ExecutedClassUnpinned
      else:
        expectShown(r, false)
        ck noticeSays(r, "binding not supplied") and noticeSays(r, mm.words)

  test "a capture that states no artifact hash or digest anywhere takes no binding":
    let r = ingestWith("ph-none", proc (d: string) =
      let e = sidecarEntry(d)
      editArtifact(d, proc (a: JsonNode) =
        a.delete("artifactHash")
        a.delete("debugDigest"))
      editBundle(d, proc (b: JsonNode) =
        b.delete("artifactHash")
        b.delete("debugDigest"))
      writeSidecar(d, e))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck noticeSays(r, "states no artifact hash")

  test "a sidecar entry that records no admission reads as not admitted":
    let r = ingestWith("ph-noadm", withSidecar(proc (e: JsonNode) = e.delete("admitted")))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck noticeSays(r, "did not record the class as admitted")

  test "a sidecar entry whose runtime did not admit the class is withheld":
    let r = ingestWith("ph-adm-no", withSidecar(proc (e: JsonNode) = e["admitted"] = %false))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck noticeSays(r, "did not record the class as admitted")

  test "a sidecar admitted by its runtime but not by the current list is withheld":
    let r = ingestWith("ph-list", withSidecar(proc (e: JsonNode) =
      e["pin"] = pinJson("@aztec/protocol-contracts", "5.3.0-nightly.20260819",
                         "sha512-" & "A".repeat(86) & "==")))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck noticeSays(r, "current source-display list does not admit it")

  test "a sidecar from a runtime revision that is not listed is ignored and reported":
    let r = ingestWith("ph-rt", withSidecar(proc (e: JsonNode) = discard, UnlistedRuntime))
    defer: removeDir r.outDir
    expectShown(r, false)
    var said = false
    for n in r.notices:
      if UnlistedRuntime in n and "does not list" in n: said = true
    ck said
    ck sidecarRuntimeAccepted(PinnedRuntime) and not sidecarRuntimeAccepted("") and
       not sidecarRuntimeAccepted(UnlistedRuntime)

  test "a sidecar from the runtime revision that wrote the committed fixtures' sidecars is ignored":
    # 29bd9cfd wrote client/fixtures/chain/aztec*/artifact-resolution.json. It is not a
    # flake pin and the trust table allow-lists nothing, so its sidecars are not read.
    let r = ingestWith("ph-rt-fixture", withSidecar(proc (e: JsonNode) = discard,
                                                    FixtureSidecarRuntime))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck r.notices.anyIt(FixtureSidecarRuntime in it and "does not list" in it)
    ck not sidecarRuntimeAccepted(FixtureSidecarRuntime)

  test "a sidecar that names its flake input is read only under that input":
    proc naming(input: JsonNode): proc (d: string) =
      result = proc (d: string) =
        writeSidecar(d, sidecarEntry(d))
        var side = parseJson(readFile(d / "artifact-resolution.json"))
        side["measuredBy"]["flakeInput"] = input
        writeFile(d / "artifact-resolution.json", pretty(side, 1))
    block:
      let r = ingestWith("ph-in-ok", naming(%"aztec-avm-runtime"))
      defer: removeDir r.outDir
      expectShown(r, true)
    for (tag, input) in [("ph-in-hist", %"aztec-avm-runtime-historical"),
                         ("ph-in-empty", %""), ("ph-in-num", %5)]:
      let r = ingestWith(tag, naming(input))
      try:
        expectShown(r, false)
        ck r.notices.anyIt(PinnedRuntime in it and "flake input" in it and
                           "does not list" in it)
      finally:
        removeDir r.outDir
    ck sidecarRuntimeAccepted(PinnedRuntime, "aztec-avm-runtime")
    ck not sidecarRuntimeAccepted(PinnedRuntime, "aztec-avm-runtime-historical")

  test "the trust table is refused when an entry breaks its shape, case by case":
    let review = %*{"by": "security review",
                    "record": [{"id": "r", "date": "2026-12-20"}]}
    proc table(pinned, allowListed: JsonNode): string =
      $(%*{"format": SidecarRuntimesFormat, "pinned": pinned, "allowListed": allowListed})
    proc entry(rev: string, extra: JsonNode = nil): JsonNode =
      result = %*{"flakeInput": "aztec-avm-runtime", "rev": rev, "review": review}
      if extra != nil:
        for k, v in extra: result[k] = v
    proc refusal(text: string): string =
      try:
        discard parseSidecarRuntimes(text)
      except ValueError as e:
        return e.msg
      ""
    let A = "a".repeat(40)
    let B = "b".repeat(40)
    # CONTROL: a pinned entry and an allow-listed one with its reason.
    let good = parseSidecarRuntimes(table(%[entry(A)], %[entry(B, %*{"reason": "why"})]))
    ck good.len == 2 and good[0].pinned and not good[1].pinned and
       sidecarRuntimeAccepted(B, "", good) and not sidecarRuntimeAccepted(A, "x", good)
    ck "format" in refusal($(%*{"format": "blocktracer/sidecar-runtimes@2",
                                "pinned": [entry(A)], "allowListed": []}))
    ck "reason" in refusal(table(%[entry(A)], %[entry(B)]))
    ck "reason" in refusal(table(%[entry(A)], %[entry(B, %*{"reason": ""})]))
    var noReview = entry(A)
    noReview.delete("review")
    ck "review" in refusal(table(%[noReview], %[]))
    block:
      var partial = entry(A)
      partial["review"] = review.copy
      partial["review"]["by"] = %""
      ck "`by`" in refusal(table(%[partial], %[]))
    # Every review record carries its own id and its own ISO date.
    let dated = %*{"id": "r", "date": "2026-12-19"}
    for bad in [newJArray(), %["r"], %"r",
                %*[{"id": "r", "date": "2026-12-19"}, {"id": "s"}],
                %*[{"id": "", "date": "2026-12-19"}],
                %*[{"date": "2026-12-19"}],
                %*[{"id": "r", "date": ""}],
                %*[{"id": "r", "date": 20261219}],
                %*[{"id": "r", "date": "19.12.2026"}],
                %*[{"id": "r", "date": "2026-02-30"}],
                %*[{"id": "r", "date": "2026-12-19T00:00:00Z"}]]:
      var partial = entry(A)
      partial["review"] = review.copy
      partial["review"]["record"] = bad
      ck "`record`" in refusal(table(%[partial], %[]))
    block:
      # CONTROL: two records, each dated by itself, are read.
      var two = entry(A)
      two["review"] = review.copy
      two["review"]["record"] = %[dated, %*{"id": "s", "date": "2024-02-29"}]
      ck refusal(table(%[two], %[])) == ""
    ck isIsoDate("2026-12-19") and isIsoDate("2024-02-29") and
       not isIsoDate("2026-02-29") and not isIsoDate("2026-1-09") and
       not isIsoDate("2026-13-01")
    ck "both pinned and allow-listed" in
       refusal(table(%[entry(A)], %[entry(A, %*{"reason": "why"})]))
    ck "flakeInput" in refusal(table(%[entry(A, %*{"flakeInput": ""})], %[]))
    ck "`rev`" in refusal(table(%[entry("ABC")], %[]))
    ck "lists no runtime revision" in refusal(table(%[], %[]))

    # A record may carry `bound`, the commit its review section binds: exactly 40
    # lowercase hex. Any other member of a record is refused.
    block:
      var withBound = entry(A)
      withBound["review"] = review.copy
      withBound["review"]["record"] = %*[{"id": "r", "date": "2026-12-20",
                                          "bound": "c".repeat(40)}, dated]
      ck refusal(table(%[withBound], %[])) == ""
    for bad in [%"C".repeat(40), %"c".repeat(39), %"c".repeat(41), %"", %"g".repeat(40),
                %1]:
      var partial = entry(A)
      partial["review"] = review.copy
      partial["review"]["record"] = %*[{"id": "r", "date": "2026-12-20", "bound": bad}]
      ck "`bound`" in refusal(table(%[partial], %[]))
    block:
      var extra = entry(A)
      extra["review"] = review.copy
      extra["review"]["record"] = %*[{"id": "r", "date": "2026-12-20", "commit": "c"}]
      ck "carries `commit`" in refusal(table(%[extra], %[]))

  test "the capture's binding wins over a sidecar that would withhold it":
    # The capture states the listed pin; the sidecar says unbound. The page stays up.
    let r = ingestWith("ph-wins-up", proc (d: string) =
      bindPinned(d)
      let e = sidecarEntry(d)
      setRecord(e, "unbound", nil, Origin53)
      writeSidecar(d, e))
    defer: removeDir r.outDir
    expectShown(r, true)
    ck noticeSays(r, "sidecar entry ignored")
    let b = postHocBundle(r.outDir)
    ck b != nil and not b["debug"].hasKey("measuredPostHoc") and b["debug"]{"pin"} == Pin53

  test "the capture's binding wins over a sidecar that would show it":
    # The capture states `unbound`; the sidecar states the listed pin, admitted.
    let r = ingestWith("ph-wins-down", proc (d: string) =
      bindBoth(d, "unbound", nil, Origin53)
      writeSidecar(d, sidecarEntry(d)))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck noticeSays(r, "sidecar entry ignored")

  test "(ii) a sidecar-only transaction takes no binding for a class the capture did not decide":
    # The transaction's entries are then the sidecar's own, and no transaction with
    # entries of its own shows FeeJuice: nothing is filled, the class stays at the
    # bytecode level, and no pointer is published for it.
    let r = ingestWith("ph-noentry", proc (d: string) =
      let e = sidecarEntry(d)
      var snap = parseJson(readFile(d / "snapshot.json"))
      for t in snap["transactions"]:
        if t{"txHash"}.getStr == PositionedTx: t.delete("artifacts")
      writeFile(d / "snapshot.json", pretty(snap, 1))
      editBundle(d, proc (b: JsonNode) = setRecord(b, "pinned-package", Pin53, Origin53))
      writeSidecar(d, e))
    defer: removeDir r.outDir
    if not r.ok: checkpoint("refused: " & r.said)
    ck r.ok
    ck not bundlePublished(shownBundleDir(r.outDir)) and withdrawn(shownBundleDir(r.outDir))
    ck noticeSays(r, "decided no source display for this class")
    let a = shownArtifact(r.outDir)
    ck a != nil and a{"measuredPostHoc"}.getBool

  # ── ONE DECISION PER CLASS PER CAPTURE (Source-Resolution.md §4.4) ──
  #
  # The positioned transaction shows FeeJuice from its own entries. A second
  # transaction, known only through the sidecar, executed FeeJuice too: its trace
  # address carries the class's pointer, so it takes the capture's decision or the
  # capture is refused.
  proc sideOnlyCase(edit: proc (e: JsonNode)): proc (d: string) =
    result = proc (d: string) =
      bindPinned(d)
      let e = sidecarEntry(d)
      # Known only through the sidecar: its class came from a query at its block.
      e["executedClassFrom"] = %"node-at-block"
      edit(e)
      var snap = parseJson(readFile(d / "snapshot.json"))
      for t in snap["transactions"]:
        if t{"txHash"}.getStr == SidecarOnlyTx: t.delete("artifacts")
      writeFile(d / "snapshot.json", pretty(snap, 1))
      writeFile(d / "artifact-resolution.json", pretty(%*{
        "format": "blocktracer/artifact-resolution@1", "chain": ShownChain,
        "measuredAt": "2026-12-19T00:00:00.000Z",
        "measuredBy": {"runtimeCommit": PinnedRuntime},
        "transactions": [{"txHash": SidecarOnlyTx, "artifacts": [e]}]}, 1))

  proc sideOnlyTxPath(outDir: string): string =
    for path in walkDirRec(outDir / "d" / ShownChain / "tx"):
      if path.extractFilename == SidecarOnlyTx & ".json": return path
    ""

  test "(i) a sidecar-only transaction inherits the capture's decision, and the addresses agree":
    let r = ingestWith("ph-inherit", sideOnlyCase(proc (e: JsonNode) = discard))
    defer: removeDir r.outDir
    # The ingest refuses a trace addressed under a decision the published pointers
    # do not give, so a completed ingest is the agreement of the decision ids.
    expectShown(r, true)
    ck r.notices.len == 0
    let p = sideOnlyTxPath(r.outDir)
    ck p.len > 0
    var cls = ""
    if p.len > 0:
      for a in parseJson(readFile(p)){"native"}{"replay"}{"artifacts"}:
        cls = a{"contractClassId"}.getStr
    ck cls == ShownClass
    ck sourceFindings(r.outDir).len == 0

  test "(iii) a sidecar-only entry with another debug digest for a decided class refuses the capture":
    let r = ingestWith("ph-decided-digest", sideOnlyCase(proc (e: JsonNode) =
      e["debugDigest"] = %("9".repeat(64))))
    defer: removeDir r.outDir
    ck not r.ok
    ck cite("S5-SIDECAR-DECIDED-CLASS") in r.said and "debug digest" in r.said and
       SidecarOnlyTx in r.said

  test "(iii) …and so does one that records no admission":
    let r = ingestWith("ph-decided-adm", sideOnlyCase(proc (e: JsonNode) =
      e.delete("admitted")))
    defer: removeDir r.outDir
    ck not r.ok
    ck cite("S5-SIDECAR-DECIDED-CLASS") in r.said and "admitted" in r.said

  test "assertion count":
    # The inheritance arms: (i) 9 + 4; (iii) 2 + 2.
    # expectShown is 9. Two controls: (9 + 4) and 9; three mismatches x 10; no hash
    # anywhere 10; no admission 10; not admitted 10; not listed 10; unlisted runtime
    # 9 + 2; capture wins up 9 + 2; capture wins down 10; no entries 4.
    # The fixtures' runtime: 9 + 2. A named input: 9, then 3 x (9 + 1), then 2. The
    # table's shape: 1 + 1 + 2 + 1 + 1 (`by`) + 11 (records, each with its own id
    # and ISO date) + 1 (two dated records) + 1 (`isIsoDate`) + 1 + 1 + 1 + 1, then
    # `bound`: 1 accepted + 6 refused + 1 unknown member.
    expectCount(13 + 9 + 3 * 10 + 10 + 10 + 10 + 10 + 11 + 11 + 10 + 4 + 13 + 2 + 2 +
                11 + (9 + 3 * 10 + 2) + 23 + 8)

# ───────────────────────────────────────────────────────────────────────────
# A SYNTHETIC SIDECAR IS READ ONLY BY A TEST BUILD THAT ASKS (SEC-962).
#
# The committed `client/fixtures/chain/aztec*/artifact-resolution.json` sidecars were
# written by a runtime revision the trust table does not list, and cannot be
# re-resolved: the resolver asks a live node, and these fixtures stay offline. They are
# marked `measuredBy.synthetic: true` instead (client/fixtures/chain/README.md). The
# ingest reads a sidecar carrying that member only when `IngestConfig.syntheticSidecars`
# asks it to, and only in a build that defines `btSyntheticSidecars`; production reads
# nothing from one, in or out of the source-display rule's scope.
#
# MUTANTS THIS SUITE KILLS: the ingest ignoring the switch (reading a synthetic sidecar
# in production) reddens the first two arms; one that refuses a synthetic sidecar only
# where the rule judges reddens the out-of-scope arm; one that reads any value of the
# mark reddens "only `true`"; and a production entry point that sets the switch or
# defines the symbol reddens the last arm.
#
# NO MOCKS: the real `ingestSnapshot` over a copy of the committed capture.
# ───────────────────────────────────────────────────────────────────────────

proc markSynthetic(mark: JsonNode): proc (d: string) =
  ## The pinned runtime's sidecar for FeeJuice (shown when read), with the mark set.
  result = proc (d: string) =
    writeSidecar(d, sidecarEntry(d))
    var side = parseJson(readFile(d / "artifact-resolution.json"))
    side["measuredBy"]["synthetic"] = mark
    writeFile(d / "artifact-resolution.json", pretty(side, 1))

proc treeMentions(outDir, needle: string): bool =
  if dirExists(outDir):
    for p in walkDirRec(outDir):
      if p.endsWith(".json") and needle in readFile(p): return true
  false

suite "a synthetic sidecar is read only by a test build that asks":
  asserted = 0

  test "production ignores a synthetic sidecar, even one naming the pinned runtime":
    let r = ingestWith("syn-prod", markSynthetic(%true))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck r.notices.anyIt("marked synthetic" in it and "ignored for every transaction" in it)
    ck not treeMentions(r.outDir, "2026-12-19T00:00:00.000Z")

  test "CONTROL: a test build that asks reads it, whatever runtime it names":
    for (tag, runtime) in [("syn-test-pin", PinnedRuntime),
                           ("syn-test-fix", FixtureSidecarRuntime),
                           ("syn-test-none", UnlistedRuntime)]:
      let r = ingestWith(tag, proc (d: string) =
        writeSidecar(d, sidecarEntry(d), runtime)
        var side = parseJson(readFile(d / "artifact-resolution.json"))
        side["measuredBy"]["synthetic"] = %true
        writeFile(d / "artifact-resolution.json", pretty(side, 1)), synthetic = true)
      try:
        expectShown(r, true)
        let b = postHocBundle(r.outDir)
        ck b != nil and b["debug"]{"measuredPostHoc"}.getBool
        ck r.notices.len == 0
      finally:
        removeDir r.outDir

  test "CONTROL: an unmarked sidecar is judged by the trust table, switch or not":
    let r = ingestWith("syn-unmarked", withSidecar(proc (e: JsonNode) = discard,
                                                   UnlistedRuntime), synthetic = true)
    defer: removeDir r.outDir
    expectShown(r, false)
    ck r.notices.anyIt(UnlistedRuntime in it and "does not list" in it)

  test "only `true` is a mark a test build reads; any other value is still a mark":
    for (tag, mark) in [("syn-false", %false), ("syn-str", %"yes"), ("syn-num", %1),
                        ("syn-obj", %*{"fixture": true})]:
      let r = ingestWith(tag, markSynthetic(mark), synthetic = true)
      try:
        expectShown(r, false)
        ck r.notices.anyIt("marked synthetic" in it)
      finally:
        removeDir r.outDir

  test "outside the rule's scope, production still reads nothing from it":
    # The capture renamed out of the rule's scope (as F1's control does), the
    # positioned transaction's own entries removed so the sidecar's answer is the
    # only one: an unmarked sidecar is then read and republished (control), a
    # synthetic one is not.
    proc outOfScope(mark: JsonNode): proc (d: string) =
      result = proc (d: string) =
        let e = sidecarEntry(d)
        var snap = parseJson(readFile(d / "snapshot.json"))
        snap["provenance"]["recorder"]["id"] = %"another-recorder"
        snap["provenance"]["chain"] = %"plain-test-chain"
        for t in snap["transactions"]:
          if t{"txHash"}.getStr == PositionedTx: t.delete("artifacts")
        writeFile(d / "snapshot.json", pretty(snap, 1))
        for f in walkDir(d / "instructions"):
          var ins = parseJson(readFile(f.path))
          if ins.hasKey("isa"): ins.delete("isa")
          writeFile(f.path, $ins)
        writeSidecar(d, e, UnlistedRuntime)
        var side = parseJson(readFile(d / "artifact-resolution.json"))
        side["chain"] = %"plain-test-chain"
        if mark != nil: side["measuredBy"]["synthetic"] = mark
        writeFile(d / "artifact-resolution.json", pretty(side, 1))
    block:
      let r = ingestWith("syn-out-ctl", outOfScope(nil))
      defer: removeDir r.outDir
      if not r.ok: checkpoint(r.said)
      ck r.ok and treeMentions(r.outDir, "2026-12-19T00:00:00.000Z")
    block:
      let r = ingestWith("syn-out", outOfScope(%true))
      defer: removeDir r.outDir
      if not r.ok: checkpoint(r.said)
      ck r.ok and not treeMentions(r.outDir, "2026-12-19T00:00:00.000Z")
      ck r.notices.anyIt("marked synthetic" in it)

  test "the committed fixture sidecars carry the mark, and production ignores them":
    let repoRoot = currentSourcePath().parentDir.parentDir
    for rel in ["client/fixtures/chain/aztec", "client/fixtures/chain/aztec-testnet"]:
      let side = parseJson(readFile(repoRoot / rel / "artifact-resolution.json"))
      ck side["measuredBy"]{"synthetic"} == %true
      ck not sidecarRuntimeAccepted(side["measuredBy"]{"runtimeCommit"}.getStr)
      let outDir = tempOut("syn-committed-" & rel.extractFilename)
      defer: removeDir outDir
      let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir,
                                            snapshotDir: repoRoot / rel,
                                            generation: "1", scope: isFull))
      ck ing.sidecarNotices.anyIt("marked synthetic" in it)

  test "no production entry point sets the switch or defines the symbol":
    # The test targets define `btSyntheticSidecars` (tests/config.nims,
    # client/tests/config.nims); the ingest refuses the switch in any build that does
    # not. So no source outside the test trees may name either, but the ingest itself.
    let repoRoot = currentSourcePath().parentDir.parentDir
    var offenders: seq[string]
    for root in ["src", "client/src", "tools", "client/hydrate"]:
      if not dirExists(repoRoot / root): continue
      for p in walkDirRec(repoRoot / root):
        if "node_modules" in p: continue
        # A selftest is a test, not an entry point: the one that builds the production
        # ingest names the define to prove it absent (`-u:btSyntheticSidecars`).
        if p.endsWith("-selftest.mjs"): continue
        let ext = p.splitFile.ext
        if ext notin [".nim", ".nims", ".cfg", ".nix", ".sh", ".mjs", ".js"]: continue
        let text = readFile(p)
        if ("syntheticSidecars" in text or "btSyntheticSidecars" in text) and
           not p.endsWith("src/blocktracer/chain/ingest.nim"):
          offenders.add relativePath(p, repoRoot)
    for f in ["flake.nix", "config.nims", "blocktracer.nimble", "Justfile",
              "client/Justfile", "client/nim.cfg"]:
      if fileExists(repoRoot / f) and "btSyntheticSidecars" in readFile(repoRoot / f):
        offenders.add f
    if offenders.len > 0: checkpoint(offenders.join("\n"))
    ck offenders.len == 0
    ck "btSyntheticSidecars" in readFile(repoRoot / "tests/config.nims") and
       "btSyntheticSidecars" in readFile(repoRoot / "client/tests/config.nims")
    let ingest = readFile(repoRoot / "src/blocktracer/chain/ingest.nim")
    ck "when not defined(btSyntheticSidecars):" in ingest

  test "assertion count":
    # production: 9 + 2; read: 3 x (9 + 2); unmarked: 9 + 1; other values: 4 x (9 + 1);
    # out of scope: 1 + 2; committed: 2 x 3; sources: 3.
    expectCount(11 + 33 + 10 + 40 + 3 + 6 + 3)

# ───────────────────────────────────────────────────────────────────────────
# A BUNDLE THE CAPTURE OFFERS IS SHOWN ONLY WHEN ITS DEBUG DIGEST RECOMPUTES (SEC-962;
# Source-Resolution.md §4.4).
#
# The digest the capture, its bundle and its sidecar record is a claim. The ingest
# recomputes it by the shared rule (the runtime's `debugDigestOf`, held to its vector by
# `tools/chain/release-rederive-selftest.mjs`) over the debug information the bundle
# carries, checks its files are exactly that debug information's file map, and
# withholds the bundle unless the result is every recorded digest. Each case breaks one
# thing in a copy of the committed capture with the class bound to the listed release.
# No mocks: the real ingest and the digest tool the CLI runs.
# ───────────────────────────────────────────────────────────────────────────

suite "a bundle is shown only when its debug digest recomputes to every recorded one":
  asserted = 0

  proc withheldFor(r: ShownRun, needle: string): bool =
    if r.digestWithheld.len == 0: checkpoint("nothing was withheld for its digest")
    for w in r.digestWithheld:
      checkpoint(w.why)
      if w.codeHash == ShownClass and needle in w.why: return true
    false

  test "CONTROL: the bundle's own debug information recomputes to every recorded digest":
    let r = ingestWith("dd3-ok", proc (d: string) = bindPinned(d))
    defer: removeDir r.outDir
    expectShown(r, true)
    ck r.digestWithheld.len == 0

  test "a tampered source file is withheld":
    let r = ingestWith("dd3-file", proc (d: string) =
      bindPinned(d)
      editBundle(d, proc (b: JsonNode) =
        for path, c in b["files"]:
          b["files"][path] = %(c.getStr & "\n// tampered")
          break))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, "differs from the bundle's fileMap source")

  test "a tampered source file, its file map tampered to match, is withheld by the digest":
    let r = ingestWith("dd3-both", proc (d: string) =
      bindPinned(d)
      editBundle(d, proc (b: JsonNode) =
        for id, f in b["fileMap"]:
          let path = f["path"].getStr
          f["source"] = %(f["source"].getStr & "\n// tampered")
          b["files"][path] = f["source"]
          break))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, "and the bundle records")

  test "a tampered debug symbol is withheld":
    let r = ingestWith("dd3-sym", proc (d: string) =
      bindPinned(d)
      editBundle(d, proc (b: JsonNode) =
        var sym = b["debugSymbols"]["public_dispatch"].getStr
        let i = sym.len div 2
        sym[i] = (if sym[i] == 'A': 'B' else: 'A')
        b["debugSymbols"]["public_dispatch"] = %sym))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, "debug digest")

  test "a capture entry recording another digest is withheld":
    let r = ingestWith("dd3-entry", proc (d: string) =
      bindPinned(d)
      editArtifact(d, proc (a: JsonNode) = a["debugDigest"] = %("0".repeat(64))))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, "the capture's artifact entry records " & "0".repeat(64))

  test "a bundle that carries no debug information is withheld":
    let r = ingestWith("dd3-none", proc (d: string) =
      bindPinned(d)
      editBundle(d, proc (b: JsonNode) = b.delete("debugSymbols")))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, "carries no debugSymbols.public_dispatch")

  test "with no digest tool the bundle is withheld (fail-closed)":
    let inDir = tempOut("dd3-nil-in")
    var r = ShownRun(outDir: tempOut("dd3-nil-out"))
    copyCapture(inDir)
    bindPinned(inDir)
    try:
      let ing = ingestSnapshot(IngestConfig(debugDigest: nil, outDir: r.outDir,
        snapshotDir: inDir, generation: "1", scope: isFull))
      r.notices = ing.sidecarNotices
      r.digestWithheld = ing.withheldForDigest
      r.ok = true
    except CatchableError as e:
      r.said = e.msg
    removeDir inDir
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, "no digest tool is configured")

  # MORE THAN ONE, OR NO, `debug_infos` ENTRY IS REFUSED BY NAME. The runtime refuses such
  # debug symbols as `debug-infos-count`: the digest reads entry 0, so a second entry is
  # bytes no digest covers. Re-encoded here with node's raw DEFLATE, as the runtime stores
  # them, keeping entry 0 exactly, so only the count differs from the shown control.
  proc withDebugInfoCount(sym: string, count: int): string =
    const script = "import {inflateRawSync, deflateRawSync} from 'node:zlib';" &
      "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{" &
      "const d=JSON.parse(inflateRawSync(Buffer.from(s.trim(),'base64')).toString('utf8'));" &
      "d.debug_infos=Array(Number(process.argv[1])).fill(d.debug_infos[0]);" &
      "process.stdout.write(deflateRawSync(Buffer.from(JSON.stringify(d),'utf8')).toString('base64'));});"
    let (output, code) = execCmdEx("node --input-type=module -e " & quoteShell(script) &
                                   " " & $count, input = sym)
    doAssert code == 0, "re-encoding the debug symbols failed: " & output
    output

  for (count, tag) in [(2, "dd3-two"), (0, "dd3-zero")]:
    let n = count
    test "debug symbols carrying " & $n & " debug_infos entries are withheld as debug-infos-count":
      let r = ingestWith(tag, proc (d: string) =
        bindPinned(d)
        editBundle(d, proc (b: JsonNode) =
          b["debugSymbols"]["public_dispatch"] =
            %withDebugInfoCount(b["debugSymbols"]["public_dispatch"].getStr, n)))
      defer: removeDir r.outDir
      expectShown(r, false)
      ck withheldFor(r, "debug-infos-count")

  # A BUNDLE THAT STATES NO DEBUG DIGEST IS WITHHELD, WHATEVER ELSE STATES ONE. The
  # bundle's own digest is always one of the records, and an absent or `null` one
  # compares as "" and never matches, so the reason names the bundle. A digest only the
  # capture's artifact entry states, or only the sidecar states, does not stand in for
  # it: each arm below states the digest the recomputation gives, and is withheld.
  const BundleNone = "and the bundle records none"

  proc sidecarOnlyRun(tag: string, sideDigest: string): ShownRun =
    ingestWith(tag, proc (d: string) =
      bindPinned(d)
      let e = sidecarEntry(d)
      if sideDigest.len > 0: e["debugDigest"] = %sideDigest
      doAssert e["debugDigest"].getStr ==
        (if sideDigest.len > 0: sideDigest else: feeJuice53.debugDigest)
      editArtifact(d, proc (a: JsonNode) = a.delete("debugDigest"))
      editBundle(d, proc (b: JsonNode) = b.delete("debugDigest"))
      writeSidecar(d, e))

  test "a digest only the sidecar states, matching the recomputation, is withheld":
    let r = sidecarOnlyRun("dd3-side", "")
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, BundleNone)

  test "a digest only the sidecar states, differing from the recomputation, is withheld":
    let r = sidecarOnlyRun("dd3-side-bad", "0".repeat(64))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, BundleNone)

  proc captureOnlyRun(tag: string, bundleDigest: proc (b: JsonNode)): ShownRun =
    ingestWith(tag, proc (d: string) =
      bindPinned(d)
      doAssert capturedEntry(d)["debugDigest"].getStr == feeJuice53.debugDigest
      editBundle(d, bundleDigest))

  test "no bundle digest, the capture's artifact entry stating the matching one, is withheld":
    let r = captureOnlyRun("dd3-capture", proc (b: JsonNode) = b.delete("debugDigest"))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, BundleNone)

  test "a null bundle digest, the capture's artifact entry stating the matching one, is withheld":
    let r = captureOnlyRun("dd3-capture-null",
                           proc (b: JsonNode) = b["debugDigest"] = newJNull())
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, BundleNone)

  test "a class no record states a debug digest for is withheld":
    let r = ingestWith("dd3-nodigest", proc (d: string) =
      bindPinned(d)
      editArtifact(d, proc (a: JsonNode) = a.delete("debugDigest"))
      editBundle(d, proc (b: JsonNode) = b.delete("debugDigest")))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, BundleNone)

  test "a digest over other inputs is a mismatch even where the sidecar states the right one":
    # The capture states the 6.0.0 FeeJuice digest, computed over other debug information;
    # the sidecar states the one these symbols give. The capture's statement is compared,
    # so the class is withheld.
    const OtherInputs = "1a8cf8dfa8476a71f975be6cab069543f240b23d2edee7d9c29c533724d587b7"
    let r = ingestWith("dd3-other", proc (d: string) =
      bindPinned(d)
      let e = sidecarEntry(d)
      editArtifact(d, proc (a: JsonNode) = a["debugDigest"] = %OtherInputs)
      editBundle(d, proc (b: JsonNode) = b["debugDigest"] = %OtherInputs)
      writeSidecar(d, e))
    defer: removeDir r.outDir
    expectShown(r, false)
    ck withheldFor(r, "records " & OtherInputs)

  test "the real 5.3.0 FeeJuice release recomputes to the shared rule's digest":
    ck feeJuice53.debugDigest ==
      "9c4f1c54b0c47d7223369d093bd8971107a4947d9e7f0c5b2cb262426eb6ab35"

  test "assertion count":
    # Fifteen cases, each expectShown (9) and one more; the release digest, one.
    expectCount(15 * 10 + 1)

suite "the class decision is one decision: scope, agreement, positions, frames, manifest":
  asserted = 0

  test "F1: a judged chain's capture from a recorder the table does not list is refused":
    let r = ingestWith("rec", proc (d: string) =
      bindPinned(d)
      var snap = parseJson(readFile(d / "snapshot.json"))
      snap["provenance"]["recorder"]["id"] = %"another-recorder"
      writeFile(d / "snapshot.json", pretty(snap, 1)))
    defer: removeDir r.outDir
    ck not r.ok
    ck cite("S5-SOURCE-RECORDER-KNOWN") in r.said
    ck not dirExists(r.outDir / "src")

  test "F1: the chain slug alone judges a capture, with no instruction set stated anywhere":
    # The capture states no `vm` and its listings no `isa`, and its recorder is not
    # listed, so only the `aztec` chain prefix can bring it into scope; without that
    # arm it would publish FeeJuice's source past a recorder the table does not know.
    let r = ingestWith("recslug", proc (d: string) =
      bindPinned(d)
      var snap = parseJson(readFile(d / "snapshot.json"))
      snap["provenance"]["recorder"]["id"] = %"another-recorder"
      writeFile(d / "snapshot.json", pretty(snap, 1))
      for f in walkDir(d / "instructions"):
        var ins = parseJson(readFile(f.path))
        if ins.hasKey("isa"): ins.delete("isa")
        writeFile(f.path, $ins))
    defer: removeDir r.outDir
    ck not r.ok
    ck cite("S5-SOURCE-RECORDER-KNOWN") in r.said

  test "F1: an unknown recorder on another slug is still judged by its listings' instruction set":
    let r = ingestWith("recisa", proc (d: string) =
      bindPinned(d)
      var snap = parseJson(readFile(d / "snapshot.json"))
      snap["provenance"]["recorder"]["id"] = %"another-recorder"
      snap["provenance"]["chain"] = %"plain-test-chain"
      writeFile(d / "snapshot.json", pretty(snap, 1)))
    defer: removeDir r.outDir
    ck not r.ok
    ck cite("S5-SOURCE-RECORDER-KNOWN") in r.said

  test "F1 CONTROL: with nothing that names a judged chain, the rule does not apply":
    let r = ingestWith("recout", proc (d: string) =
      var snap = parseJson(readFile(d / "snapshot.json"))
      snap["provenance"]["recorder"]["id"] = %"another-recorder"
      snap["provenance"]["chain"] = %"plain-test-chain"
      writeFile(d / "snapshot.json", pretty(snap, 1))
      for f in walkDir(d / "instructions"):
        var ins = parseJson(readFile(f.path))
        if ins.hasKey("isa"): ins.delete("isa")
        writeFile(f.path, $ins))
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    ck r.ok
    # Outside the scope the committed capture's bundle is published as before.
    ck dirExists(r.outDir / "src" / "plain-test-chain" / ShownClass)

  for side in ["bundle", "entry"]:
    let s0 = side
    for what in ["binding", "pin", "origin"]:
      let w = what
      test "(b) the artifact entry and the bundle disagreeing on " & w & " (" & s0 &
           " edited) is refused":
        let r = ingestWith("agree", proc (d: string) =
          bindPinned(d)
          let edit = proc (n: JsonNode) =
            case w
            of "binding": n["binding"] = %"unbound"
            of "pin": n["pin"] = Pin60.copy
            else: n["origin"] = %(Origin53 & "X")
          if s0 == "bundle": editBundle(d, edit) else: editArtifact(d, edit))
        defer: removeDir r.outDir
        ck not r.ok
        ck cite("S5-SOURCE-BINDING-AGREE") in r.said

  test "(b) a malformed pin is refused, not read as none":
    let r = ingestWith("malformed", proc (d: string) =
      bindPinned(d)
      editBundle(d, proc (b: JsonNode) = b["pin"] = %"sha512-xyz")
      editArtifact(d, proc (a: JsonNode) = a["pin"] = %"sha512-xyz"))
    defer: removeDir r.outDir
    ck not r.ok
    ck cite("S5-SOURCE-BINDING-AGREE") in r.said

  test "F2: positions with no sources file publish no positions (bound or not)":
    for bound in [true, false]:
      let b0 = bound
      let r = ingestWith("nosrc", proc (d: string) =
        if b0: bindPinned(d)
        removeFile d / "sources" / (PositionedTx & ".json"))
      defer: removeDir r.outDir
      if not r.ok: checkpoint(r.said)
      ck r.ok
      let (m, mdir) = shownManifest(r.outDir)
      ck m != nil and not fileExists(mdir / "positions.json")
      ck m != nil and m["sourceBundles"].len == 0
      ck sourceFindings(r.outDir).len == 0

  test "F2: a step outside its file is published unpositioned, never clamped":
    var outOfRange: seq[int]
    let r = ingestWith("bounds", proc (d: string) =
      bindPinned(d)
      let pp = d / "positions" / (PositionedTx & ".json")
      var pos = parseJson(readFile(pp))
      var n = 0
      for i in 0 ..< pos["pathId"].len:
        if pos["pathId"][i].kind != JInt: continue
        if n == 0: pos["line"].elems[i] = %99999
        elif n == 1: pos["column"].elems[i] = %99999
        elif n == 2: pos["line"].elems[i] = %0
        else: break
        outOfRange.add i
        inc n
      writeFile(pp, $pos))
    defer: removeDir r.outDir
    ck r.ok
    let (m, mdir) = shownManifest(r.outDir)
    ck outOfRange.len == 3
    ck fileExists(mdir / "positions.json")
    if fileExists(mdir / "positions.json"):
      let pos = parseJson(readFile(mdir / "positions.json"))
      for i in outOfRange:
        ck pos["pathId"][i].kind == JNull and pos["line"][i].kind == JNull
      # Every other step the capture placed keeps its place.
      ck pos["positioned"].getInt == 86 - 3
    ck m != nil and not m["execution"]["sourceLevel"].getBool
    ck sourceFindings(r.outDir).len == 0

  test "MIXED: a published file's steps keep their positions; a withheld file's do not":
    # A second class whose bundle is withheld (unbound), with one of its files placed by
    # three steps of the stream. FeeJuice is bound and published.
    const Other = "0x" & "22".repeat(32)
    const OtherAddress = "0x" & "33".repeat(32)
    const OtherPath = "/build/other/src/main.nr"
    var moved: seq[int]
    let r = ingestWith("mixed", proc (d: string) =
      bindPinned(d)
      let sp = d / "sources" / (PositionedTx & ".json")
      var doc = parseJson(readFile(sp))
      doc["bundles"].add %*{"codeHash": Other, "origin": "aztecscan Other",
                            "binding": "unbound",
                            "files": {OtherPath: "fn main() {\n  x\n}\n"},
                            "language": "noir"}
      writeFile(sp, $doc)
      var snap = parseJson(readFile(d / "snapshot.json"))
      for t in snap["transactions"]:
        if t{"txHash"}.getStr != PositionedTx: continue
        t["artifacts"].add %*{"address": OtherAddress, "contractClassId": Other,
                              "resolved": true, "origin": "aztecscan Other",
                              "binding": "unbound", "bindingRefusal": nil, "pin": nil}
      writeFile(d / "snapshot.json", pretty(snap, 1))
      let pp = d / "positions" / (PositionedTx & ".json")
      var pos = parseJson(readFile(pp))
      pos["paths"].add %OtherPath
      let otherId = pos["paths"].len - 1
      for i in 0 ..< pos["pathId"].len:
        if pos["pathId"][i].kind == JNull and moved.len < 3:
          pos["pathId"].elems[i] = %otherId
          pos["line"].elems[i] = %1
          pos["column"].elems[i] = %1
          moved.add i
      pos["positioned"] = %(pos["positioned"].getInt + moved.len)
      writeFile(pp, $pos))
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    ck r.ok
    ck dirExists(shownBundleDir(r.outDir))
    ck not bundlePublished(r.outDir / "src" / ShownChain / Other) and
       withdrawn(r.outDir / "src" / ShownChain / Other)
    let (m, mdir) = shownManifest(r.outDir)
    ck m != nil and m["sourceBundles"].hasKey(ShownClass)
    ck m != nil and not m["sourceBundles"].hasKey(Other)
    ck fileExists(mdir / "positions.json")
    if fileExists(mdir / "positions.json"):
      let pos = parseJson(readFile(mdir / "positions.json"))
      # THE MUTANT THAT NULLS EVERY STEP DIES HERE: FeeJuice's 86 steps keep theirs.
      ck pos["positioned"].getInt == 86
      ck pos["pathId"].getElems.countIt(it.kind == JInt) == 86
      for i in moved: ck pos["pathId"][i].kind == JNull
      # F4: the withheld file's path is not published at all.
      ck OtherPath notin $pos["paths"]
      ck pos["pathId"].len == pos["steps"].getInt
    # F5: a withheld bundle means the manifest does not claim source level.
    ck m != nil and not m["execution"]["sourceLevel"].getBool
    ck sourceFindings(r.outDir).len == 0

  test "F5: a capture that measured source level claims it only while nothing is withheld":
    for bound in [true, false]:
      let b0 = bound
      let r = ingestWith("sl", proc (d: string) =
        if b0: bindPinned(d)
        var snap = parseJson(readFile(d / "snapshot.json"))
        for t in snap["transactions"]:
          if t{"txHash"}.getStr != PositionedTx: continue
          t["recording"]["sourceLevel"] = %true
          # Only FeeJuice ran, as far as the records say: the second context's class,
          # which resolved nothing, would itself withhold the claim.
          var kept = newJArray()
          for a in t["artifacts"]:
            if a{"contractClassId"}.getStr == ShownClass: kept.add a
          t["artifacts"] = kept
        writeFile(d / "snapshot.json", pretty(snap, 1)))
      defer: removeDir r.outDir
      if not r.ok: checkpoint(r.said)
      ck r.ok
      let (m, _) = shownManifest(r.outDir)
      ck m != nil and m["execution"]["sourceLevel"].getBool == b0
      ck sourceFindings(r.outDir).len == 0

  test "(a) the call frames of a class that is not shown carry no debug-derived name, path or line":
    let r = ingestWith("frames", proc (d: string) = discard)
    defer: removeDir r.outDir
    let (m, mdir) = shownManifest(r.outDir)
    ck fileExists(mdir / "calltrace.json")
    let cf = parseJson(readFile(mdir / "calltrace.json"))
    var stripped = 0
    var folded = 0
    for f in cf["frame"]:
      if f{"foldedBy"}.getStr("").len > 0: inc folded
      if f{"contractAddress"}.getStr == ShownAddress and f{"name"}.getStr == BytecodeFrameName:
        inc stripped
        ck f["path"].kind == JNull and f["line"].kind == JNull
    ck stripped > 0
    # The frame count, which the manifest also states, is unchanged, and the fold
    # summary agrees with the rows that remain.
    ck cf["frame"].len == cf["frames"].getInt
    ck m != nil and cf["frames"].getInt == m["execution"]["frames"].getInt + 1
    ck cf["foldedFrames"].getInt == folded
    ck "/fee_juice_contract/" notin $cf
    ck sourceFindings(r.outDir).len == 0

  test "an unresolved class the transaction also executed withholds the sourceLevel claim":
    let r = ingestWith("sl-other", proc (d: string) =
      bindPinned(d)
      var snap = parseJson(readFile(d / "snapshot.json"))
      for t in snap["transactions"]:
        if t{"txHash"}.getStr == PositionedTx: t["recording"]["sourceLevel"] = %true
      writeFile(d / "snapshot.json", pretty(snap, 1)))
    defer: removeDir r.outDir
    ck r.ok
    let (m, _) = shownManifest(r.outDir)
    ck m != nil and not m["execution"]["sourceLevel"].getBool
    ck sourceFindings(r.outDir).len == 0

  test "a withheld class's step at a path a shown class publishes loses its position":
    # Step 200 ran in the second context (class 0x18e7…, which resolved nothing). It
    # is placed at `std/cmp.nr`, which FeeJuice's bundle publishes; keyed by path
    # alone it would keep that position and mark FeeJuice's text.
    let r = ingestWith("poscls", proc (d: string) =
      bindPinned(d)
      let pp = d / "positions" / (PositionedTx & ".json")
      var pos = parseJson(readFile(pp))
      var cmpId = -1
      for i, q in pos["paths"].getElems:
        if q.getStr == "std/cmp.nr": cmpId = i
      doAssert cmpId >= 0
      pos["pathId"].elems[200] = %cmpId
      pos["line"].elems[200] = %1
      pos["column"].elems[200] = %1
      pos["positioned"] = %(pos["positioned"].getInt + 1)
      writeFile(pp, $pos))
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    ck r.ok
    let (_, mdir) = shownManifest(r.outDir)
    let pos = parseJson(readFile(mdir / "positions.json"))
    ck pos["pathId"][200].kind == JNull
    # FeeJuice's own 86 steps keep theirs.
    ck pos["positioned"].getInt == 86
    ck sourceFindings(r.outDir).len == 0

  test "(a) a frame with a debug-derived NAME and no path or line is stripped too":
    let r = ingestWith("fname", proc (d: string) =
      let cp = d / "calltrace" / (PositionedTx & ".json")
      var cf = parseJson(readFile(cp))
      for f in cf["frame"]:
        if f{"name"}.getStr == "FeeJuice::public_dispatch":
          f["path"] = newJNull()
          f["line"] = newJNull()
      writeFile(cp, $cf))
    defer: removeDir r.outDir
    ck r.ok
    let (_, mdir) = shownManifest(r.outDir)
    ck "FeeJuice::public_dispatch" notin frameText(mdir)
    ck sourceFindings(r.outDir).len == 0

  test "assertion count":
    # F1 3 + 2 + 2; (b) 6 disagreements x 2 + the malformed pin's 2; F2 without a
    # sources file 2 x 4; out of range 6 + 3 steps; the mixed row 12 + 3 moved steps;
    # F5 2 x 3; (a) 7 + one per stripped frame, and the committed capture's FeeJuice
    # execution opens 44 frames that name a path or a line.
    # The three cases after it: the unresolved class 3, the class-keyed position 4,
    # the name-only frame 3.
    expectCount(9 + (6 * 2 + 2) + 2 * 4 + (6 + 3) + (12 + 3) + 2 * 3 + (7 + 44) +
                3 + 4 + 3)

suite "the validator judges every published source object against the decision":
  asserted = 0

  proc boundTree(tag: string): string =
    let r = ingestWith(tag, proc (d: string) = bindPinned(d))
    doAssert r.ok, r.said
    r.outDir

  proc publishedBundlePath(outDir: string): string =
    let cur = parseJson(readFile(shownBundleDir(outDir) / "current.json"))
    outDir / cur["bundle"].getStr

  test "F6: an older bundle object no manifest points at is still judged":
    let outDir = boundTree("v-old")
    defer: removeDir outDir
    ck sourceFindings(outDir).len == 0
    var b = parseJson(readFile(publishedBundlePath(outDir)))
    b["provider"] = %"aztecscan FeeJuice"
    b["debug"].delete("binding")
    b["debug"].delete("pin")
    writeFile(shownBundleDir(outDir) / "0000older.json", b.pretty & "\n")
    let found = sourceFindings(outDir)
    if found.len == 0: checkpoint("the validator accepted it")
    ck found.anyIt("0000older.json" in it)

  test "(c) a published bundle whose pin is not listed is refused":
    let outDir = boundTree("v-pin")
    defer: removeDir outDir
    let p = publishedBundlePath(outDir)
    var b = parseJson(readFile(p))
    b["debug"]["pin"]["integrity"] = %("sha512-" & "B".repeat(86) & "==")
    writeFile(p, b.pretty & "\n")
    ck sourceFindings(outDir).len > 0

  test "(b) a bundle recommended for a class whose pointer is absent is refused":
    let outDir = boundTree("v-nopointer")
    defer: removeDir outDir
    removeFile shownBundleDir(outDir) / "current.json"
    let found = sourceFindings(outDir)
    if found.len == 0: checkpoint("the validator accepted it")
    ck found.anyIt("current.json" in it and ShownClass in it)

  test "(b) the decision is read from the pointer alone, never from the transaction object":
    # A transaction object that states a display decision is not read: marking the
    # class withheld there changes nothing, and marking it shown on an unbound tree
    # admits nothing.
    let outDir = boundTree("v-txonly")
    defer: removeDir outDir
    let tp = shownTxPath(outDir)
    var tx = parseJson(readFile(tp))
    for a in tx["native"]["replay"]["artifacts"]:
      if a{"contractClassId"}.getStr == ShownClass:
        a["sourceShown"] = %false
        a["binding"] = %"unbound"
    writeFile(tp, tx.pretty & "\n")
    let found = sourceFindings(outDir)
    if found.len > 0: checkpoint(found.join("\n"))
    ck found.len == 0
    # …and a pointer whose bundle states no binding withholds the class whatever the
    # transaction object says.
    let cur = parseJson(readFile(shownBundleDir(outDir) / "current.json"))
    var b = parseJson(readFile(outDir / cur["bundle"].getStr))
    b["debug"].delete("binding")
    writeFile(outDir / cur["bundle"].getStr, b.pretty & "\n")
    for a in tx["native"]["replay"]["artifacts"]:
      if a{"contractClassId"}.getStr == ShownClass:
        a["sourceShown"] = %true
        a["binding"] = %"pinned-package"
    writeFile(tp, tx.pretty & "\n")
    # The withheld class changes the display decision its pointer gives, so the
    # trace written for the earlier decision is not at the address a reader now
    # derives (Trace-Artifacts.md §2.1a): the finding names that address.
    ck sourceFindings(outDir).anyIt("no trace is published at" in it)

  test "sourceLevel is claimed only while nothing the transaction executed is withheld":
    let r = ingestWith("v-sl", proc (d: string) =
      bindPinned(d)
      var snap = parseJson(readFile(d / "snapshot.json"))
      for t in snap["transactions"]:
        if t{"txHash"}.getStr != PositionedTx: continue
        t["recording"]["sourceLevel"] = %true
        # Only FeeJuice ran, as far as the records say: the second context's class is
        # dropped, so the ingest may claim source level.
        var kept = newJArray()
        for a in t["artifacts"]:
          if a{"contractClassId"}.getStr == ShownClass: kept.add a
        t["artifacts"] = kept
      writeFile(d / "snapshot.json", pretty(snap, 1)))
    defer: removeDir r.outDir
    doAssert r.ok, r.said
    let (m, _) = shownManifest(r.outDir)
    ck m != nil and m["execution"]["sourceLevel"].getBool
    ck sourceFindings(r.outDir).len == 0
    # The transaction executed a second class with no pointer: the claim is refused.
    let tp = shownTxPath(r.outDir)
    var tx = parseJson(readFile(tp))
    tx["codeEdges"].add %*{"address": "0x" & "44".repeat(32),
                           "codeHash": "0x" & "55".repeat(32), "boundAt": "0x00"}
    writeFile(tp, tx.pretty & "\n")
    ck sourceFindings(r.outDir).anyIt("claims sourceLevel although class" in it)

  test "F2: a published position outside the published text is refused":
    let outDir = boundTree("v-pos")
    defer: removeDir outDir
    let (_, mdir) = shownManifest(outDir)
    var pos = parseJson(readFile(mdir / "positions.json"))
    for i in 0 ..< pos["line"].len:
      if pos["line"][i].kind == JInt:
        pos["line"].elems[i] = %99999
        break
    writeFile(mdir / "positions.json", pos.pretty & "\n")
    ck sourceFindings(outDir).anyIt("positions.json" in it)

  test "F2: a published stream with a short column is a finding, not a crash":
    let outDir = boundTree("v-short")
    defer: removeDir outDir
    let (_, mdir) = shownManifest(outDir)
    var pos = parseJson(readFile(mdir / "positions.json"))
    pos["column"].elems.setLen(pos["column"].len - 1)
    writeFile(mdir / "positions.json", pos.pretty & "\n")
    ck sourceFindings(outDir).anyIt("positions.json" in it)

  test "(a) a published frame with a debug-derived NAME alone, for a class not shown, is refused":
    let r = ingestWith("v-fname", proc (d: string) = discard)
    defer: removeDir r.outDir
    let (_, mdir) = shownManifest(r.outDir)
    ck sourceFindings(r.outDir).len == 0
    var cf = parseJson(readFile(mdir / "calltrace.json"))
    for f in cf["frame"]:
      if f{"name"}.getStr == BytecodeFrameName:
        f["name"] = %"FeeJuice::public_dispatch"
        break
    writeFile(mdir / "calltrace.json", cf.pretty & "\n")
    ck sourceFindings(r.outDir).anyIt("calltrace.json" in it)

  test "a withheld class's step at a path a shown class publishes is refused its position":
    # The second context (steps 108 on) ran class 0x18e7…, which resolved nothing and
    # has no pointer. One of its steps is placed at `std/cmp.nr`, a file FeeJuice's
    # bundle publishes: keyed by path alone the step would keep that position.
    let outDir = boundTree("v-poscls")
    defer: removeDir outDir
    ck sourceFindings(outDir).len == 0
    let (_, mdir) = shownManifest(outDir)
    var pos = parseJson(readFile(mdir / "positions.json"))
    var cmpId = -1
    for i, p in pos["paths"].getElems:
      if p.getStr == "std/cmp.nr": cmpId = i
    ck cmpId >= 0
    pos["pathId"].elems[200] = %cmpId
    pos["line"].elems[200] = %1
    pos["column"].elems[200] = %1
    writeFile(mdir / "positions.json", pos.pretty & "\n")
    ck sourceFindings(outDir).anyIt("positions.json" in it and "class each step" in it)

  test "(a) a published frame with a path for a class not shown is refused":
    let r = ingestWith("v-frames", proc (d: string) = discard)
    defer: removeDir r.outDir
    let (_, mdir) = shownManifest(r.outDir)
    var cf = parseJson(readFile(mdir / "calltrace.json"))
    for f in cf["frame"]:
      if f{"name"}.getStr == BytecodeFrameName:
        f["path"] = %"/fee_juice_contract/src/main.nr"
        break
    writeFile(mdir / "calltrace.json", cf.pretty & "\n")
    ck sourceFindings(r.outDir).anyIt("calltrace.json" in it)

  test "a live tree that declares itself synthetic is still refused a non-pinned bundle":
    let outDir = boundTree("v-syn")
    defer: removeDir outDir
    let p = publishedBundlePath(outDir)
    let original = readFile(p)
    var b = parseJson(original)
    b["provider"] = %"aztecscan FeeJuice"
    writeFile(p, b.pretty & "\n")
    var edited = 0
    for path in walkDirRec(outDir / "d" / ShownChain / "g"):
      if path.extractFilename != "summary.json": continue
      var s = parseJson(readFile(path))
      s["provenance"]["kind"] = %"synthetic"
      writeFile(path, s.pretty & "\n")
      inc edited
    ck edited > 0
    ck sourceFindings(outDir).len > 0
    # THE DEMO PROVIDER'S NAME ALONE EXEMPTS NOTHING: a bundle that names it and
    # carries debug information is still judged.
    b["provider"] = %SyntheticFixtureProvider
    writeFile(p, b.pretty & "\n")
    ck sourceFindings(outDir).anyIt("src/" & ShownChain in it)
    # CONTROL: the demo generator's exact shape on that synthetic generation is exempt:
    # its provider, a `nargo` compiler block and an empty `debug`. The bundle is
    # edited in place, so its bytes no longer hash to the id its pointer names, which
    # is refused by its own rule (SEC-962), and the trace's address moves with the
    # decision; those two findings are the edit's, not the shape's, and are set aside.
    b["debug"] = newJObject()
    b["compiler"] = %*{"name": "nargo", "version": "1.0.0"}
    writeFile(p, b.pretty & "\n")
    let exempt = sourceFindings(outDir).filterIt("src/" & ShownChain in it and
      "not to its sourceBundleId" notin it and "no trace is published at" notin it)
    if exempt.len > 0: checkpoint(exempt.join("\n"))
    ck exempt.len == 0
    # …AND THE EXEMPTION COVERS THE BUNDLE, NOT THE TRANSACTION: a synthetic
    # generation's frames and positions are still judged against the decision. The
    # bundle as published is put back first, so the trace is at the address the
    # validator derives and its positions are reached.
    writeFile(p, original)
    let (_, mdir) = shownManifest(outDir)
    var pos = parseJson(readFile(mdir / "positions.json"))
    var cmpId = -1
    for i, q in pos["paths"].getElems:
      if q.getStr == "std/cmp.nr": cmpId = i
    pos["pathId"].elems[200] = %cmpId
    pos["line"].elems[200] = %1
    pos["column"].elems[200] = %1
    writeFile(mdir / "positions.json", pos.pretty & "\n")
    ck sourceFindings(outDir).anyIt("positions.json" in it)

  test "assertion count":
    # F6 2, (c) 1, absent pointer 1, pointer-only 2, sourceLevel 3, frame name 2,
    # position by class 3, short column / out of range 1 + 1, frame path 1, synthetic 5.
    expectCount(2 + 1 + 1 + 2 + 3 + 1 + 1 + 2 + 3 + 1 + 5)

suite "source_display and rebuild_records on their own":
  asserted = 0

  test "originNames admits one exact version and at most one identifier":
    for p in ["npm:@aztec/protocol-contracts@5.3.0-nightly.20260819",
              "npm:@aztec/protocol-contracts@5.3.0-nightly.20260819 FeeJuice",
              "npm:@aztec/protocol-contracts@5.3.0-nightly.20260819 Auth_Registry2"]:
      ck originNames(p, "@aztec/protocol-contracts", "5.3.0-nightly.20260819")
    for p in ["npm:@aztec/protocol-contracts@5.3.0-nightly.20260819 FeeJuice extra",
              "npm:@aztec/protocol-contracts@5.3.0-nightly.20260819  FeeJuice",
              "npm:@aztec/protocol-contracts@5.3.0-nightly.20260819 ",
              "npm:@aztec/protocol-contracts@5.3.0-nightly.20260819 Fee-Juice",
              "npm:@aztec/protocol-contracts@5.3.0-nightly.202608191",
              "npm:@aztec/protocol-contracts@5.3.0-nightly.20260819\tFeeJuice",
              "NPM:@aztec/protocol-contracts@5.3.0-nightly.20260819",
              "x npm:@aztec/protocol-contracts@5.3.0-nightly.20260819",
              "npm:@aztec/protocol-contracts-fork@5.3.0-nightly.20260819"]:
      checkpoint(p)
      ck not originNames(p, "@aztec/protocol-contracts", "5.3.0-nightly.20260819")
    ck not originNames("npm:@x/y@^1.0.0", "@x/y", "^1.0.0")

  test "isExactVersion and isFullSha512Integrity":
    for v in ["5.3.0", "5.0.0-rc.2+build.7", "0.0.1"]: ck isExactVersion(v)
    for v in ["05.3.0", "5.3", "5.3.0.1", "5.3.0-", "5.3.0-01", "5.3.0+", "*", "^5.3.0",
              "latest", ""]:
      ck not isExactVersion(v)
    ck isFullSha512Integrity(Pin53["integrity"].getStr)
    ck not isFullSha512Integrity(Pin53["integrity"].getStr[0 ..< 90])
    ck not isFullSha512Integrity("sha512-" & "A".repeat(86) & "=A")
    ck not isFullSha512Integrity("sha512-" & "A".repeat(85) & "!==")

  test "the table lists the two releases the pinned runtimes' lockfiles record":
    let rels = allowedReleases()
    ck rels.len == 2
    ck rels.anyIt(it.name == "@aztec/protocol-contracts" and
                  it.version == "5.3.0-nightly.20260819" and
                  it.integrity == Pin53["integrity"].getStr)
    ck rels.anyIt(it.name == "@aztec-labs/protocol-contracts" and it.version == "6.0.0" and
                  it.integrity == Pin60["integrity"].getStr)

  test "source text is shown only for the packages reviewed for it":
    # A new RELEASE of these packages moves the test above. Another PACKAGE is a decision of
    # its own and is reviewed before it is listed (Threat-Model §8.8a).
    for rel in allowedReleases():
      checkpoint(rel.name & " is not a package reviewed for source display")
      ck rel.name in ["@aztec/protocol-contracts", "@aztec-labs/protocol-contracts"]

  test "sha256 matches the FIPS 180-4 vectors":
    ck sha256Hex("") == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    ck sha256Hex("abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    ck sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq") ==
       "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    ck sha256Hex("a".repeat(1_000)) ==
       "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3"

  test "a rebuild record is read only through its list, and only when its digest matches":
    let d = tempOut("rebuild")
    defer: removeDir d
    createDir d / "rebuild" / "x"
    let body = """{"units": {}}"""
    writeFile(d / "rebuild" / "x" / "good.json", body)
    writeFile(d / "rebuild" / "x" / "unlisted.json", body)
    writeFile(d / "outside.json", body)
    let list = %*[
      {"unit": "a::m", "path": "rebuild/x/good.json", "sha256": sha256Hex(body)},
      {"unit": "a::n", "path": "rebuild/x/good.json", "sha256": sha256Hex(body & " ")},
      {"unit": "a::o", "path": "rebuild/x/missing.json", "sha256": sha256Hex(body)},
      {"unit": "a::p", "path": "../outside.json", "sha256": sha256Hex(body)},
      {"unit": "", "path": "rebuild/x/good.json", "sha256": sha256Hex(body)}]
    let got = readRebuildRecords(d / "rebuild" / "..", list)
    ck got.len == 5
    ck got[0].ok and got[0].record != nil
    ck not got[1].ok and "sha256" in got[1].why
    ck not got[2].ok
    ck not got[3].ok and "inside" in got[3].why
    ck not got[4].ok
    ck not got.anyIt("unlisted" in it.path)
    ck readRebuildRecords(d, nil).len == 0

  test "an empty or null `paths` slot is an unpositioned slot, never a reason to drop the stream":
    # A producer may leave a slot of the `paths` table empty (`""`) or `null` for a
    # module whose source it withholds, with no step pointing at it. The filter keeps
    # every other step's position, publishes no such slot, and a step that does point
    # at one is unpositioned on its own.
    let paths = %*["", nil, "a.nr"]
    let files = {"a.nr": "fn a() {}\n"}.toTable
    let one = keepPublishedPositions(%*[2, nil, 2], %*[1, nil, 1], %*[1, nil, 2], paths, files)
    ck one.kept == 2 and one.dropped == 0
    ck one.paths == %*["a.nr"]
    let both = keepPublishedPositions(%*[0, 1, 2], %*[1, 1, 1], %*[1, 1, 1], paths, files)
    ck both.kept == 1 and both.dropped == 2
    ck both.pathId[2] == %0 and both.pathId[0].kind == JNull and both.pathId[1].kind == JNull
    # …and the class-keyed filter reads the slots the same way.
    let byClass = keepClassPositions(%*[0, 1, 2], %*[1, 1, 1], %*[1, 1, 1], paths,
                                     {"c": files}.toTable, ["c", "c", "c"],
                                     initTable[string, string]())
    ck byClass.kept == 1 and byClass.dropped == 2 and byClass.paths == %*["a.nr"]

  test "assertion count":
    expectCount((3 + 9 + 1) + (3 + 10 + 4) + 3 + 2 + 4 + 8 + 5)

# ───────────────────────────────────────────────────────────────────────────
# REBUILD RECORDS LICENSE PER ARTIFACT, NEVER PER UNIT (chain/rebuild_records,
# Source-Resolution.md §4.0). A capture that carries `rebuildRecords` has each source
# file shown only when a record states its digest, and each step positioned only when
# the record's source map is a file the tree carries with the stated digest.
#
# THE SUBJECT IS THE COMMITTED CAPTURE, bound (so the source-display rule shows it),
# with one record written for its FeeJuice files. The rule is generic: the record
# shape is §4.0's, and the unit name is the Move form (`<addr>::<module>`) the Aptos
# producer writes, because no committed Move capture carries records yet. No mocks:
# the real ingest over a real copy.

proc addRecord(dir: string, map = "present", badFile = "", entryDigest = "") =
  ## One rebuild record for every FeeJuice file, its source map, and the list entry.
  ## `map`: "present", "absent" (named, not in the tree), "altered" (in the tree,
  ## other bytes) or "other-unit" (in the tree and hash-matching, but listed under
  ## another unit's `sourceMap:` key). `badFile`: a path whose recorded digest is wrong.
  let unit = "0x1::fee_juice"
  let sp = dir / "sources" / (PositionedTx & ".json")
  var digests = newJObject()
  for b in parseJson(readFile(sp))["bundles"]:
    for p, c in b["files"]:
      digests[p] = %(if p == badFile: "00".repeat(32) else: sha256Hex(c.getStr))
  let mapBody = $(%*{"format": "example-source-map/1", "unit": unit})
  createDir dir / "sourcemaps"
  if map in ["present", "other-unit"]:
    writeFile(dir / "sourcemaps" / "0x1--fee_juice.json", mapBody)
  elif map == "altered": writeFile(dir / "sourcemaps" / "0x1--fee_juice.json", mapBody & " ")
  let key = "sourceMap:" & (if map == "other-unit": "0x2::other" else: unit)
  let record = %*{"sourceDigest": {"kind": "registry", "value": "x", "files": digests,
                                   "dependencies": []},
                  "units": {unit: {"match": {"result": "full", "rule": "move-bytes-equal@1"}}},
                  "artifacts": {key: {"sha256": sha256Hex(mapBody),
                                      "translation": "codetracer/aptos-source-map@1"}}}
  createDir dir / "rebuild"
  let body = record.pretty & "\n"
  writeFile(dir / "rebuild" / "0x1--fee_juice.json", body)
  var snap = parseJson(readFile(dir / "snapshot.json"))
  snap["rebuildRecords"] = %*[{"unit": unit, "path": "rebuild/0x1--fee_juice.json",
    "sha256": sha256Hex(body),
    "artifacts": {key: {"path": "sourcemaps/0x1--fee_juice.json",
      "sha256": (if entryDigest.len > 0: entryDigest else: sha256Hex(mapBody))}}}]
  writeFile(dir / "snapshot.json", pretty(snap, 1))

proc positionedIn(mdir: string): int =
  if not fileExists(mdir / "positions.json"): return -1
  parseJson(readFile(mdir / "positions.json"))["pathId"].getElems.countIt(it.kind == JInt)

suite "rebuild records license each artifact, never the whole unit":
  asserted = 0

  test "a record with its source map present: text and positions are shown":
    let r = ingestWith("rr-ok", proc (d: string) = bindPinned(d); addRecord(d))
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    ck r.ok
    ck dirExists(shownBundleDir(r.outDir))
    let (_, mdir) = shownManifest(r.outDir)
    ck positionedIn(mdir) == 86

  for map in ["absent", "altered", "other-unit"]:
    let m0 = map
    test "the source map " & m0 & ": the text is shown and no step is positioned":
      let r = ingestWith("rr-" & m0, proc (d: string) = bindPinned(d); addRecord(d, map = m0))
      defer: removeDir r.outDir
      ck r.ok
      ck dirExists(shownBundleDir(r.outDir))
      let (m, mdir) = shownManifest(r.outDir)
      ck positionedIn(mdir) <= 0
      ck m != nil and not m["execution"]["sourceLevel"].getBool

  test "one file whose digest the record does not state is withheld alone":
    const Bad = "/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/fee_juice_contract/src/main.nr"
    let r = ingestWith("rr-file", proc (d: string) = bindPinned(d); addRecord(d, badFile = Bad))
    defer: removeDir r.outDir
    ck r.ok
    let cur = parseJson(readFile(shownBundleDir(r.outDir) / "current.json"))
    let b = parseJson(readFile(r.outDir / cur["bundle"].getStr))
    ck not b["sources"].hasKey(Bad)
    ck b["sources"].len == 31
    let (_, mdir) = shownManifest(r.outDir)
    let pos = parseJson(readFile(mdir / "positions.json"))
    ck Bad notin $pos["paths"]
    ck positionedIn(mdir) > 0 and positionedIn(mdir) < 86

  test "an entry whose source-map digest differs from its record's is refused":
    let r = ingestWith("rr-agree", proc (d: string) =
      bindPinned(d); addRecord(d, entryDigest = "ab".repeat(32)))
    defer: removeDir r.outDir
    ck not r.ok
    ck cite("S5-REBUILD-ARTIFACTS-AGREE") in r.said

  test "a record whose file does not hash to its entry licenses nothing":
    let r = ingestWith("rr-sha", proc (d: string) =
      bindPinned(d); addRecord(d)
      var snap = parseJson(readFile(d / "snapshot.json"))
      snap["rebuildRecords"][0]["sha256"] = %("cd".repeat(32))
      writeFile(d / "snapshot.json", pretty(snap, 1)))
    defer: removeDir r.outDir
    ck r.ok
    ck not bundlePublished(shownBundleDir(r.outDir)) and withdrawn(shownBundleDir(r.outDir))

  test "assertion count":
    expectCount(3 + 3 * 4 + 5 + 2 + 2)


# ───────────────────────────────────────────────────────────────────────────
# A MOVE CAPTURE IN ITS PRODUCER'S OWN FORM KEEPS EVERY STEP ON ITS DOCUMENT.
#
# `produce-aptos-snapshot.mjs` lists a rebuild record as exactly `{unit, path, sha256}`
# and names the source map in the record; its bundles are published sources for the
# modules it proved and disassemblies for the rest; and one account holds many modules,
# so one address runs several classes. The suite above writes its record by hand with
# the entry naming the map, at one class per address, and saw none of the three.
#
# The capture is the shipped conformance template with ONE row rewritten to that form.

const
  MoveTx = "0x" & "a1".repeat(32)
  MoveAt = "0x" & "0".repeat(63) & "1"
  MoveM = MoveAt & "/source/m.move"
  MoveN = MoveAt & "/source/n.move"
  MoveK = MoveAt & "/bytecode/k.mv.masm"
  MoveListing = "// Bytecode version v10\nmodule 0x1::k\n  ret\n"
  MoveSteps = [MoveM, MoveN, MoveK, MoveM]     ## the file each step is on

proc moveCapture(dir: string, mapOf = "present", kShape = "disassembly",
                 kPath = MoveK, kText = MoveListing, kRecorded = false) =
  ## `mapOf`: whether module m's source map is "present", "absent" or "altered".
  ## `kRecorded`: whether m's record states the digest of k's file too.
  copyDir(templateRoot / "complete", dir)
  let texts = {MoveM: "module m {\n  fun a() {}\n}\n",
               MoveN: "module n {\n  fun b() {}\n}\n",
               kPath: kText}.toTable
  # n is compiled with a function of m inlined, so n's bundle and record carry m's file.
  let modules = [(name: "m", hash: "0x" & "c1".repeat(32), shape: "source", files: @[MoveM]),
                 (name: "n", hash: "0x" & "c2".repeat(32), shape: "source", files: @[MoveN, MoveM]),
                 (name: "k", hash: "0x" & "c3".repeat(32), shape: kShape, files: @[kPath])]
  var artifacts = newJArray()
  var bundles = newJArray()
  var records = newJArray()
  createDir dir / "rebuild" / "aptos"
  createDir dir / "sourcemaps" / "aptos"
  for m in modules:
    artifacts.add %*{"address": MoveAt, "contractClassId": m.hash, "resolved": m.name != "k"}
    var files = newJObject()
    var digests = newJObject()
    for f in m.files:
      files[f] = %texts[f]
      digests[f] = %sha256Hex(texts[f])
    bundles.add %*{"address": MoveAt, "codeHash": m.hash, "files": files, "shape": m.shape,
                   "origin": "the chain", "corroboration": "single-distributor",
                   "language": (if m.shape == "source": "move" else: "move-disassembly")}
    if m.name == "k": continue
    if kRecorded and m.name == "m": digests[kPath] = %sha256Hex(kText)
    let unit = MoveAt & "::" & m.name
    let file = MoveAt & "--" & m.name & ".json"
    let map = $(%*{"unit": unit})
    if m.name != "m" or mapOf != "absent":
      writeFile(dir / "sourcemaps" / "aptos" / file,
                (if m.name == "m" and mapOf == "altered": map & " " else: map))
    let body = pretty(%*{
      "sourceDigest": {"kind": "registry", "value": "x", "files": digests, "dependencies": []},
      "units": {unit: {"match": {"result": "full", "rule": "move-bytes-equal@1"}}},
      "artifacts": {"sourceMap:" & unit: {"path": "sourcemaps/aptos/" & file,
        "sha256": sha256Hex(map), "translation": "codetracer/aptos-source-map@1"}}}) & "\n"
    writeFile(dir / "rebuild" / "aptos" / file, body)
    records.add %*{"unit": unit, "path": "rebuild/aptos/" & file, "sha256": sha256Hex(body)}
  var snap = parseJson(readFile(dir / "snapshot.json"))
  snap["rebuildRecords"] = records
  for t in snap["transactions"]:
    if t["txHash"].getStr != MoveTx: continue
    t["artifacts"] = artifacts
    let text = pretty(%*{"txHash": MoveTx, "bundles": bundles})
    writeFile(dir / t["sourceBundles"].getStr, text)
    t["sourcesSha256"] = %sha256Hex(text)
    writeFile(dir / t["positions"].getStr, pretty(%*{"schema": "move-positions/1",
      "tx": MoveTx, "steps": 4, "positioned": 4, "measuredPostHoc": false,
      "paths": [MoveM, MoveN, kPath], "pathId": [0, 1, 2, 0], "line": [2, 2, 2, 1],
      "column": [3, 3, 3, 1]}))
    # As the producer writes it: the transaction's own frame, which `callsOpened` (2 in
    # the template) does not count, then one frame for each call.
    writeFile(dir / t["callTrace"].getStr, pretty(%*{"frames": 3, "frame": [
      {"name": "<transaction>", "depth": 0, "step": 0, "endStep": nil, "path": nil,
       "line": nil, "args": [], "contractAddress": nil},
      {"name": "<toplevel>", "depth": 1, "step": 0, "endStep": 3, "path": MoveM, "line": 2,
       "args": [], "contractAddress": MoveAt},
      {"name": "0x1::n::b", "depth": 2, "step": 1, "endStep": 1, "path": MoveN, "line": 2,
       "args": [], "contractAddress": MoveAt}]}))
  writeFile(dir / "snapshot.json", pretty(snap, 1))

proc moveRun(tag: string, edit: proc (dir: string)): tuple[steps: seq[string], bundles: int,
                                                           errs: seq[string]] =
  ## The file each published step is on ("" when it has none), how many bundles the
  ## manifest recommends, and what the producer-side validator says of the tree.
  let inDir = tempOut("move-in-" & tag)
  let outDir = tempOut("move-out-" & tag)
  defer:
    removeDir inDir
    removeDir outDir
  edit(inDir)
  discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir,
                                      snapshotDir: inDir, generation: "1", scope: isFull))
  result.errs = validateTree(outDir)
  for f in walkDirRec(outDir / "t"):
    if f.extractFilename != "manifest.json": continue
    let m = parseJson(readFile(f))
    if m["tx"].getStr != MoveTx: continue
    result.bundles = m["sourceBundles"].len
    let pf = f.parentDir / "positions.json"
    if not fileExists(pf): continue
    let pos = parseJson(readFile(pf))
    for id in pos["pathId"]:
      result.steps.add(if id.kind == JInt: pos["paths"][id.getInt].getStr else: "")

suite "a Move capture in its producer's form keeps every step on its document":
  asserted = 0

  test "every step keeps its file, source and disassembly, at one address":
    let r = moveRun("ok", proc (d: string) = moveCapture(d))
    if r.errs.len > 0: checkpoint(r.errs.join("; "))
    ck r.errs.len == 0
    ck r.bundles == 3
    ck r.steps == @MoveSteps

  for how in ["absent", "altered"]:
    let how0 = how
    test "module m's source map " & how0 & ": the steps on a file only it positions are held back":
      # n's own map is intact and names m's file too (inlined code), so that file stays
      # licensed; only a module whose every record lost its map loses its positions.
      let r = moveRun("map-" & how0, proc (d: string) =
        moveCapture(d, mapOf = how0)
        # Take m's file out of n's record, so m's own record is the only one that has it.
        let p = d / "rebuild" / "aptos" / (MoveAt & "--n.json")
        var rec = parseJson(readFile(p))
        rec["sourceDigest"]["files"].delete(MoveM)
        writeFile(p, pretty(rec) & "\n")
        var snap = parseJson(readFile(d / "snapshot.json"))
        for e in snap["rebuildRecords"]:
          if e["path"].getStr.endsWith("--n.json"): e["sha256"] = %sha256Hex(readFile(p))
        writeFile(d / "snapshot.json", pretty(snap, 1)))
      ck r.bundles == 3
      ck r.steps == @["", MoveN, MoveK, ""]

  test "a source text that calls itself a disassembly is held back":
    let r = moveRun("lie", proc (d: string) =
      moveCapture(d, kPath = MoveAt & "/source/k.move"))
    ck r.bundles == 2
    ck r.steps == @["", "", "", ""]

  test "a file at a disassembly's path in a bundle that is not one is held back":
    let r = moveRun("shape", proc (d: string) = moveCapture(d, kShape = "source"))
    ck r.bundles == 2
    ck r.steps == @["", "", "", ""]

  test "a source text under a listing's label and path is held back":
    let r = moveRun("label", proc (d: string) =
      moveCapture(d, kText = "module 0x1::k {\n  fun c() {}\n}\n"))
    ck r.bundles == 2
    ck r.steps == @["", "", "", ""]

  test "a source text at a listing's path that a record states is shown, and no step is on it without a map":
    let r = moveRun("rule2", proc (d: string) =
      moveCapture(d, mapOf = "absent", kShape = "source", kRecorded = true))
    ck r.bundles == 3
    ck r.steps == @[MoveM, MoveN, "", MoveM]

  test "the map of one build of a module positions nothing in the text of another":
    let r = moveRun("upgrade", proc (d: string) =
      moveCapture(d, mapOf = "absent")
      # n's record, whose map is intact, states ANOTHER digest for m's file.
      let p = d / "rebuild" / "aptos" / (MoveAt & "--n.json")
      var rec = parseJson(readFile(p))
      rec["sourceDigest"]["files"][MoveM] = %sha256Hex("module m, the build before\n")
      writeFile(p, pretty(rec) & "\n")
      var snap = parseJson(readFile(d / "snapshot.json"))
      for e in snap["rebuildRecords"]:
        if e["path"].getStr.endsWith("--n.json"): e["sha256"] = %sha256Hex(readFile(p))
      writeFile(d / "snapshot.json", pretty(snap, 1)))
    ck r.bundles == 3
    ck r.steps == @["", MoveN, MoveK, ""]

  test "isModuleListing: the recorder's listing and nothing near it":
    const D = "disassembly"
    const L = "move-disassembly"
    ck isModuleListing(D, L, MoveK, MoveListing)
    ck isModuleListing(D, L, "0x1/bytecode/a$b.mv.masm", "// Bytecode version v7\nmodule 0x01::a$b\n")
    ck not isModuleListing("source", L, MoveK, MoveListing)
    ck not isModuleListing(D, "move", MoveK, MoveListing)
    for p in ["0x1/source/k.move", "0x1/bytecode/k.move", "bytecode/k.mv.masm", "0x2/bytecode/k.mv.masm",
              "0x1/bytecode/j.mv.masm", "0x1/bytecode/x/k.mv.masm", "0x1/bytecode/.mv.masm",
              "0x/bytecode/k.mv.masm", "1/bytecode/k.mv.masm", "/0x1/bytecode/k.mv.masm", ""]:
      checkpoint(p)
      ck not isModuleListing(D, L, p, MoveListing)
    for text in ["", "module 0x1::k\n", "// Bytecode version v\nmodule 0x1::k\n",
                 "// Bytecode version v10\nmodule 0x2::k\n", "// Bytecode version v10\nmodule 0x1::k {\n"]:
      checkpoint(text)
      ck not isModuleListing(D, L, MoveK, text)

  test "assertion count":
    expectCount(3 + 2 * 2 + 2 + 2 + 2 + 2 + 2 + 4 + 11 + 5)


# ───────────────────────────────────────────────────────────────────────────
# A TRANSACTION OBJECT CARRIES NO DISPLAY DECISION, SO RE-INGESTING A CAPTURE LEAVES
# EVERY ONE OF THEM BYTE-IDENTICAL (Static-Site-Architecture.md §2.1a, §2.9).
#
# `/d/<chain>/tx/**` is immutable and permanent, and whether a class's source may be
# shown is interpretation, which lives in the class's `/src` pointer. So the objects
# the current ingest writes for the committed captures must be exactly the bytes the
# ingest wrote before the decision existed. `tests/fixtures/tx-byte-identity.json`
# records those bytes by digest, as measured from blocktracer 50d0c5d3's
# `blocktracer-chain-ingest` over the same captures; it is a recorded measurement of
# the earlier build's output, not a stand-in for anything this suite runs. The ingest
# here is the real one, over the real captures, with the CLI's defaults
# (generation "1", full scope, brotli containers).
#
# Both directions of the decision are covered: each capture as committed (every class
# withheld, since it states no binding) and the positioned capture with FeeJuice bound
# (shown). Neither may move a transaction byte.

let txIdentity = parseJson(readFile(currentSourcePath().parentDir / "fixtures" /
                                    "tx-byte-identity.json"))

proc txObjectsDigest(outDir: string): tuple[files: int, digest: string] =
  ## The recorded form: sha256 over `<sha256>  <path>\n` lines for every
  ## `d/<chain>/tx/**/*.json`, sorted by path.
  var lines: seq[tuple[path, line: string]]
  if dirExists(outDir / "d"):
    for path in walkDirRec(outDir / "d"):
      let rel = relativePath(path, outDir).replace('\\', '/')
      let parts = rel.split('/')
      if parts.len < 4 or parts[0] != "d" or parts[2] != "tx" or
         not rel.endsWith(".json"): continue
      let text = readFile(path)
      lines.add (rel, sha256Hex(text) & "  " & rel & "\n")
  lines.sort(proc (a, b: auto): int = cmp(a.path, b.path))
  var all = ""
  for l in lines: all.add l.line
  (lines.len, sha256Hex(all))

proc ingestCaptureAt(capture, outDir: string, synthetic = false) =
  discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, snapshotDir: capture,
                                      generation: "1", scope: isFull,
                                      containerEncoding: ceBrotli,
                                      syntheticSidecars: synthetic))

proc summaryOf(outDir, chain: string): JsonNode =
  let cur = parseJson(readFile(outDir / "d" / chain / "current.json"))
  parseJson(readFile(outDir / "d" / chain / "g" / cur["generation"].getStr /
                     "summary.json"))

suite "transaction objects carry no display decision: re-ingest is byte-identical":
  asserted = 0
  let repoRoot = currentSourcePath().parentDir.parentDir

  test "the recorded captures are the four this suite ingests":
    ck txIdentity["captures"].len == 4

  # THE RECORDED BYTES INCLUDE THE SIDECARS' ANSWERS. Two of the captures carry an
  # `artifact-resolution.json` marked synthetic (SEC-962; client/fixtures/chain/README.md),
  # so as committed a production ingest ignores it and reports that; the recorded bytes
  # are then compared over an ingest asked to read synthetic sidecars
  # (`IngestConfig.syntheticSidecars`), which republishes the revision the sidecar names
  # exactly as the recording build did. No copy and no edit of the capture.
  var synthetic = 0
  for rel, want in txIdentity["captures"]:
    let rel0 = rel
    let want0 = want
    test "as recorded: " & rel0:
      let outDir = tempOut("txid-" & rel0.replace('/', '_'))
      defer: removeDir outDir
      let capture = repoRoot / rel0
      let side = capture / "artifact-resolution.json"
      let marked = fileExists(side) and
                   parseJson(readFile(side)){"measuredBy"}{"synthetic"} == %true
      if marked:
        inc synthetic
        let asIs = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir & "-asis",
                                               snapshotDir: capture, generation: "1",
                                               scope: isFull))
        removeDir outDir & "-asis"
        ck asIs.sidecarNotices.anyIt("marked synthetic" in it)
        ck not sidecarRuntimeAccepted(
             parseJson(readFile(side)){"measuredBy"}{"runtimeCommit"}.getStr)
      ingestCaptureAt(capture, outDir, synthetic = marked)
      let got = txObjectsDigest(outDir)
      ck got.files == want0["files"].getInt
      ck got.digest == want0["digest"].getStr

  test "with FeeJuice bound and shown, the transaction objects are the same bytes":
    let inDir = tempOut("txid-bound-in")
    let outDir = tempOut("txid-bound-out")
    defer:
      removeDir inDir
      removeDir outDir
    copyCapture(inDir)
    bindPinned(inDir)
    ingestCaptureAt(inDir, outDir)
    # Shown: the pointer is published, which is where the decision went.
    ck fileExists(shownBundleDir(outDir) / "current.json")
    let want = txIdentity["captures"]["client/fixtures/chain/aztec-testnet-frames"]
    let got = txObjectsDigest(outDir)
    ck got.files == want["files"].getInt
    ck got.digest == want["digest"].getStr

  test "a transaction whose trace is on its way has the bytes it will have with the trace":
    # The object is immutable, and it is first published before the trace arrives
    # (Data-Contract.md §5.2, `trace-pending`). The members taken off are the ones
    # `tools/chain/site-publish.mjs` takes off (`traceOnItsWay`).
    let inDir = tempOut("txid-pending-in")
    let outDir = tempOut("txid-pending-out")
    defer:
      removeDir inDir
      removeDir outDir
    copyCapture(inDir)
    let snapPath = inDir / "snapshot.json"
    var snap = parseJson(readFile(snapPath))
    var pending = 0
    for t in snap["transactions"]:
      if t["outcome"].getStr notin ["replayed", "divergent"]: continue
      inc pending
      for k in ["container", "containerBytes", "containerSha256", "sourcesSha256",
                "sourceBundles"]:
        if t.hasKey(k): t.delete(k)
      t["outcome"] = %"trace-pending"
      t["refusalReason"] = %"trace-pending"
      t["reason"] = %"recorded, on its way"
    ck pending > 0
    writeFile(snapPath, pretty(snap, 1))
    ingestCaptureAt(inDir, outDir)
    let want = txIdentity["captures"]["client/fixtures/chain/aztec-testnet-frames"]
    let got = txObjectsDigest(outDir)
    ck got.files == want["files"].getInt
    ck got.digest == want["digest"].getStr
    # Nothing under `/t/`, and the generation says why.
    ck not dirExists(outDir / "t")
    let sum = summaryOf(outDir, ShownChain)
    ck sum["refusals"]["byReason"]["trace-pending"].getInt == pending
    ck sum["refusals"]["traced"].getInt == 0
    ck sum["refusals"]["accountedFor"].getInt == sum["refusals"]["transactions"].getInt

  test "assertion count":
    ck synthetic == 2
    expectCount(1 + 4 * 2 + 2 * 2 + 3 + 7 + 1)

# ───────────────────────────────────────────────────────────────────────────
# THE GENERATION STATES WHICH RULE WROTE ITS POINTERS (Static-Site-Architecture.md
# §2.1a): `summary.json` carries `sourceDecision: "class-decision@1"` on a full
# generation, on a delta over a generation that carries it, and on a delta over one that
# does not when the delta wrote every source pointer of the base again. The real ingest
# over the committed capture, which writes pointers of its own; a base without the marker
# is that same tree with the member removed, which is what a tree written before the rule
# looks like. What such a delta publishes is `tests/tunmarkedbase.nim`'s.

suite "summary.json states the source-decision rule, and a delta inherits it":
  asserted = 0

  test "a full ingest states the rule":
    let outDir = tempOut("marker-full")
    defer: removeDir outDir
    ingestCaptureAt(framesCapture, outDir)
    ck summaryOf(outDir, ShownChain){"sourceDecision"}.getStr == SourceDecisionRule

  test "a delta states it over a base that does, or whose pointers it all wrote again; else not":
    # A class no row of the capture ran: the run writes no pointer for it.
    let other = sourcePointerPath(ShownChain, "0x" & "5a".repeat(32))
    for (b0, foreign) in [(true, false), (true, true), (false, false), (false, true)]:
      let baseDir = tempOut("marker-base-" & $b0 & $foreign)
      let outDir = tempOut("marker-delta-" & $b0 & $foreign)
      defer:
        removeDir baseDir
        removeDir outDir
      ingestCaptureAt(framesCapture, baseDir)
      if not b0:
        let cur = parseJson(readFile(baseDir / "d" / ShownChain / "current.json"))
        let sp = baseDir / "d" / ShownChain / "g" / cur["generation"].getStr /
                 "summary.json"
        var sm = parseJson(readFile(sp))
        sm.delete("sourceDecision")
        writeFile(sp, sm.pretty & "\n")
      if foreign:
        createDir (baseDir / other).parentDir
        writeFile(baseDir / other, withdrawalPointer(ShownChain, "0x" & "5a".repeat(32)).pretty & "\n")
      discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, baseDir: baseDir,
                                          snapshotDir: framesCapture,
                                          generation: "2", scope: isFull,
                                          containerEncoding: ceBrotli))
      let sm = summaryOf(outDir, ShownChain)
      # Not vacuous: the base holds pointers of its own, which the run writes again.
      var own = 0
      for _, cls in walkDir(baseDir / "src" / ShownChain, relative = true):
        if fileExists(outDir / sourcePointerPath(ShownChain, cls)): inc own
      ck own > 0
      ck not fileExists(outDir / other)
      ck sm{"sourceDecision"}.getStr == (if b0 or not foreign: SourceDecisionRule else: "")

  test "assertion count":
    expectCount(1 + 4 * 3)

# ───────────────────────────────────────────────────────────────────────────
# THE ROOT DECLARES THE ENTRY-PAGE LAYER IT IS RENDERED WITH (Rendering-And-Delivery.md
# §4.2; `IngestConfig.renderLayer`): a full ingest declares the configured layer, a
# delta carries its base's forward unchanged (as `sourceDecision` is inherited), and
# a delta asked to change it is refused before it writes anything. The real ingest
# over the committed capture.

proc rootOf(outDir, chain: string): JsonNode =
  let cur = parseJson(readFile(outDir / "d" / chain / "current.json"))
  parseJson(readFile(outDir / "d" / chain / "g" / cur["generation"].getStr /
                     "root.json"))

proc ingestWithRender(capture, outDir, baseDir, generation: string,
                      render: JsonNode) =
  discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir,
                                      baseDir: baseDir, snapshotDir: capture,
                                      generation: generation, scope: isFull,
                                      containerEncoding: ceBrotli,
                                      renderLayer: render))

suite "the generation root declares its render layer, and a delta inherits it":
  asserted = 0
  let layer = %*{"home": "index.html", "entryPages": true}

  test "a full ingest declares the configured layer, and none when it is nil or null":
    for (asked, want) in [(layer, layer), (JsonNode(nil), JsonNode(nil)),
                          (newJNull(), JsonNode(nil))]:
      let outDir = tempOut("render-full")
      defer: removeDir outDir
      ingestWithRender(framesCapture, outDir, "", "1", asked)
      let r = rootOf(outDir, ShownChain)
      ck r.hasKey("render") == (want != nil)
      if want != nil: ck r["render"] == want

  test "a delta with no request carries the base's layer forward, or its absence":
    for baseDeclares in [true, false]:
      let b0 = baseDeclares
      let baseDir = tempOut("render-base-" & $b0)
      let outDir = tempOut("render-delta-" & $b0)
      defer:
        removeDir baseDir
        removeDir outDir
      ingestWithRender(framesCapture, baseDir, "", "1",
                       (if b0: layer else: JsonNode(nil)))
      ingestWithRender(framesCapture, outDir, baseDir, "2", nil)
      let r = rootOf(outDir, ShownChain)
      ck r["generation"].getStr == "2"          # it IS the delta's root that is read
      ck r.hasKey("render") == b0
      if b0: ck r["render"] == layer

  test "a delta asked for the base's own layer is accepted":
    let baseDir = tempOut("render-same-base")
    let outDir = tempOut("render-same-delta")
    defer:
      removeDir baseDir
      removeDir outDir
    ingestWithRender(framesCapture, baseDir, "", "1", layer)
    ingestWithRender(framesCapture, outDir, baseDir, "2", layer)
    ck rootOf(outDir, ShownChain)["render"] == layer

  test "a delta asked to change the layer is refused, and writes nothing":
    for (baseLayer, asked) in [(JsonNode(nil), layer), (layer, newJNull()),
                               (layer, %*{"home": "index.html", "entryPages": false})]:
      let baseDir = tempOut("render-change-base")
      let outDir = tempOut("render-change-delta")
      defer:
        removeDir baseDir
        removeDir outDir
      ingestWithRender(framesCapture, baseDir, "", "1", baseLayer)
      var refused = ""
      try: ingestWithRender(framesCapture, outDir, baseDir, "2", asked)
      except ValueError as e: refused = e.msg
      ck "carries the base's render layer forward" in refused
      var written = 0
      for _ in walkDirRec(outDir): inc written
      ck written == 0

  test "the ingest command declares no layer unless asked: an unset flag on a full ingest is none":
    # `blocktracer-chain-ingest --render-layer`. A data-only publish runs the command
    # with no site build, so its root must not declare entry pages it never renders.
    # The site exporter asks for the layer itself.
    let unsetFull = renderLayerFlag("", isDelta = false)
    ck unsetFull != nil and unsetFull.kind == JNull
    ck renderLayerFlag("", isDelta = true) == nil
    ck renderLayerFlag("entry-pages", isDelta = false) == entryPagesRender()
    ck renderLayerFlag("none", isDelta = false).kind == JNull

  test "assertion count":
    expectCount(2 + 1 + 1 + 3 + 2 + 1 + 3 * 2 + 4)

# ───────────────────────────────────────────────────────────────────────────
# THE DISPLAY DECISION IS AN INPUT OF THE TRACE'S ADDRESS (Trace-Artifacts.md §2.1a).
#
# The position stream, the call trace and the manifest under `/t/` depend on which
# classes' source may be shown, and every `/t/` object is immutable, so the ingest
# addresses a trace under the decision its classes' `/src` pointers state. The same
# decision gives the same address and the same bytes; a changed decision gives a new
# address and leaves the objects at the old one as they were. The transaction objects
# carry neither the decision nor the address, so they do not change with it.
#
# NO MOCKS: the real ingest over the committed capture, on real directories. FeeJuice
# is withheld as committed and shown once `bindPinned` states its pinned release.

proc filesUnder(root, sub: string): Table[string, string] =
  ## Every file under `root/sub`, by its path relative to `root`, with its bytes.
  if not dirExists(root / sub): return
  for p in walkDirRec(root / sub):
    result[relativePath(p, root)] = readFile(p)

proc dirOf(outDir, tx: string): string =
  ## The `/t/` directory, relative to `outDir`, of `tx`'s manifest.
  for path in walkDirRec(outDir / "t"):
    if path.extractFilename != "manifest.json": continue
    if parseJson(readFile(path)){"tx"}.getStr == tx:
      return relativePath(path.parentDir, outDir)
  ""

suite "the display decision addresses the trace: same decision, same bytes; new decision, new path":
  asserted = 0

  test "the trace is addressed under the decision the published pointers give":
    let r = ingestWith("dd-addr", proc (d: string) = bindPinned(d))
    defer: removeDir r.outDir
    ck r.ok
    let cur = parseJson(readFile(shownBundleDir(r.outDir) / "current.json"))
    let (m, _) = shownManifest(r.outDir)
    # FeeJuice is admitted and the second class the transaction ran is not, so the
    # decision is the one pair (it is also the second shared vector's class).
    let decision = deriveDisplayDecisionId(
      [(codeHash: ShownClass, sourceBundleId: cur["sourceBundleId"].getStr)])
    let reg = parseJson(readFile(r.outDir / "registry" / "chains.v1.json"))
    let row = reg["chains"][ShownChain]
    ck m["traceArtifactId"].getStr == deriveTraceArtifactId(
      m["executionInputId"].getStr, m["recorder"]["id"].getStr,
      m["recorder"]["build"].getStr, row["profile"]["hash"].getStr,
      row["traceSchema"].getStr, decision)
    ck validateTree(r.outDir).len == 0

  test "the same decision gives the same address, and two ingests write identical /t/ trees":
    let a = ingestWith("dd-same-a", proc (d: string) = bindPinned(d))
    let b = ingestWith("dd-same-b", proc (d: string) = bindPinned(d))
    defer:
      removeDir a.outDir
      removeDir b.outDir
    ck a.ok and b.ok
    ck dirOf(a.outDir, PositionedTx) == dirOf(b.outDir, PositionedTx)
    ck filesUnder(a.outDir, "t") == filesUnder(b.outDir, "t")

  test "a changed decision is a new path, and the old path's objects are untouched":
    # The class withheld (as committed), then admitted, ingested into ONE tree: the
    # second run writes its trace under the new decision's address and does not
    # touch a byte under the old one.
    let withheld = ingestWith("dd-moved", proc (d: string) = discard)
    defer: removeDir withheld.outDir
    ck withheld.ok
    let oldDir = dirOf(withheld.outDir, PositionedTx)
    ck oldDir.len > 0
    let before = filesUnder(withheld.outDir, oldDir)
    let txBefore = readFile(shownTxPath(withheld.outDir))
    let inDir = tempOut("dd-moved-in")
    defer: removeDir inDir
    copyCapture(inDir)
    bindPinned(inDir)
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: withheld.outDir, snapshotDir: inDir,
                                        generation: "2", scope: isFull))
    # Both traces of the transaction are in the tree now.
    var dirs: seq[string]
    for path in walkDirRec(withheld.outDir / "t"):
      if path.extractFilename == "manifest.json" and
         parseJson(readFile(path)){"tx"}.getStr == PositionedTx:
        dirs.add relativePath(path.parentDir, withheld.outDir)
    ck dirs.len == 2
    ck oldDir in dirs
    ck filesUnder(withheld.outDir, oldDir) == before
    var moved = ""
    for d in dirs:
      if d != oldDir: moved = d
    ck moved.len > 0 and filesUnder(withheld.outDir, moved) != before
    # The transaction object is the same bytes under either decision.
    ck readFile(shownTxPath(withheld.outDir)) == txBefore

  test "assertion count":
    expectCount(3 + 3 + 7)

# ───────────────────────────────────────────────────────────────────────────
# A CLASS A RUN WITHHOLDS IS WITHDRAWN FROM THE SERVED TREE (SEC-962).
#
# A published object is never deleted, so a `/src` pointer an earlier run wrote stays
# in the store until something replaces it. A class this run shows at the bytecode
# level therefore gets a pointer that says so, `{"chain", "codeHash", "withheld":
# true}` (docs/data-contract.md, "A source pointer"), and every reader takes it as
# "not admitted". Both ways a tree is written are covered: a delta over a base that
# admits the class, and a full generation written over the tree in which an earlier
# full generation admitted it. The served tree is the base with the delta laid over
# it, the way the caller merges them after a publish.
#
# NO MOCKS: the real ingest over the committed capture, the real validator, and the
# Client SDK's own `localTree` store over the served tree.

const SecondClass = "0x18e71511d56a60456b0e17c109e4227faa28ab4d2fd1799361fe47fa2ea6d32b"
  ## The other class the positioned transaction ran. It is unresolved, so it is never
  ## admitted.

proc ingestInto(capture, outDir, baseDir, generation: string,
                synthetic = false): IngestResult =
  ## `synthetic` is `IngestConfig.syntheticSidecars`: false is what production does.
  ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: outDir, baseDir: baseDir, snapshotDir: capture,
                              generation: generation, scope: isFull,
                              syntheticSidecars: synthetic))

proc boundCaptureAt(tag: string): string =
  result = tempOut(tag)
  copyCapture(result)
  bindPinned(result)

proc unboundCaptureAt(tag: string): string =
  ## The capture as its runtime wrote it, stating no binding (`copyCapture`): the
  ## committed capture states one, so a run that must withhold the class ingests this.
  result = tempOut(tag)
  copyCapture(result)

proc servedOver(base, delta, tag: string): string =
  ## The tree a reader is served after `delta` is published over `base`.
  result = tempOut(tag)
  removeDir result
  copyDir(base, result)
  for p in walkDirRec(delta):
    let rel = relativePath(p, delta)
    createDir parentDir(result / rel)
    copyFile(p, result / rel)

proc servedPointer(root: string): JsonNode =
  parseJson(readFile(root / "src" / ShownChain / ShownClass / "current.json"))

proc servedShowsSource(root: string): bool =
  ## Whether the Client SDK, over the served tree, reaches a bundle for the class.
  let r = resolveDisplayedSourceBundle(localTree(root), ShownChain, TraceManifest(),
                                       false, ShownClass, judged = true,
                                       syntheticGeneration = false)
  r.origin == bsPointer

proc servedDecision(root: string): DisplayDecision =
  decisionFromPointers(ShownChain, [ShownClass, SecondClass], true, false,
                       fileReader([root]))

proc traceIdUnder(root, decisionId: string): string =
  ## The address of the positioned transaction's trace under `decisionId`, from any
  ## manifest of it in `root` (every input but the decision is the same in each).
  let reg = parseJson(readFile(root / "registry" / "chains.v1.json"))["chains"][ShownChain]
  for path in walkDirRec(root / "t"):
    if path.extractFilename != "manifest.json": continue
    let m = parseJson(readFile(path))
    if m{"tx"}.getStr != PositionedTx: continue
    return deriveTraceArtifactId(m["executionInputId"].getStr, m["recorder"]["id"].getStr,
      m["recorder"]["build"].getStr, reg["profile"]["hash"].getStr,
      reg["traceSchema"].getStr, decisionId)
  ""

proc manifestAt(root, tid: string): JsonNode =
  let sh = traceShards(tid)
  let p = root / "t" / sh.a / sh.b / tid / "manifest.json"
  if fileExists(p): parseJson(readFile(p)) else: nil

proc servedRecordPath(root: string): string =
  ## The trace record the positioned transaction's state entry names.
  let gen = parseJson(readFile(root / "d" / ShownChain / "current.json"))["generation"].getStr
  let doc = parseJson(readFile(root / "d" / ShownChain / "g" / gen / "root.json"))
  for p in doc["maps"]["txstate"]:
    let st = parseJson(readFile(root / p.getStr))["states"]{PositionedTx}
    if st != nil:
      return traceSelectionPath(ShownChain, traceVersionOf(st, doc["traceSelectionVersion"].getStr),
                                PositionedTx, hexIdentifierEncoding())

proc servedRecord(root: string): JsonNode = parseJson(readFile(root / servedRecordPath(root)))

template expectWithdrawn(served: string, admittedId: string) =
  # THE POINTER says the class is not shown, and names no bundle.
  let cur = servedPointer(served)
  ck cur == %*{"chain": ShownChain, "codeHash": ShownClass, "withheld": true}
  # THE SOURCE PANE reaches no bundle for it.
  ck not servedShowsSource(served)
  # THE DECISION admits nothing, and the trace is at the address that decision
  # gives, never at the one the stale admission would give.
  let d = servedDecision(served)
  ck d.error.len == 0 and d.pairs.len == 0
  let now = manifestAt(served, traceIdUnder(served, d.id))
  ck now != nil and not now["sourceBundles"].hasKey(ShownClass)
  let stale = deriveDisplayDecisionId([(codeHash: ShownClass, sourceBundleId: admittedId)])
  ck d.id != stale
  # The tree validates as served.
  let found = validateTree(served)
  if found.len > 0: checkpoint(found.join("\n"))
  ck found.len == 0

suite "a class a later run withholds is withdrawn from the served tree":
  asserted = 0

  test "CONTROL: a later full run that still admits the class keeps its pointer":
    let bound = boundCaptureAt("wd-ctl-in")
    let outDir = tempOut("wd-ctl-out")
    defer:
      removeDir bound
      removeDir outDir
    discard ingestInto(bound, outDir, "", "1")
    let admitted = servedPointer(outDir)["sourceBundleId"].getStr
    discard ingestInto(bound, outDir, "", "2")
    ck servedPointer(outDir)["sourceBundleId"].getStr == admitted
    ck servedShowsSource(outDir)
    ck servedDecision(outDir).pairs == @[(codeHash: ShownClass, sourceBundleId: admitted)]

  test "FULL: a later full generation that withholds the class withdraws it":
    let bound = boundCaptureAt("wd-full-in")
    let outDir = tempOut("wd-full-out")
    defer:
      removeDir bound
      removeDir outDir
    discard ingestInto(bound, outDir, "", "1")
    ck servedShowsSource(outDir)
    let admitted = servedPointer(outDir)["sourceBundleId"].getStr
    # The same capture stating no binding: the class is withheld.
    let unbound = unboundCaptureAt("wd-full-unbound")
    defer: removeDir unbound
    discard ingestInto(unbound, outDir, "", "2")
    expectWithdrawn(outDir, admitted)

  test "DELTA: a delta that withholds a class its base admits withdraws it":
    let bound = boundCaptureAt("wd-delta-in")
    let base = tempOut("wd-delta-base")
    let delta = tempOut("wd-delta-out")
    defer:
      removeDir bound
      removeDir base
      removeDir delta
    discard ingestInto(bound, base, "", "1")
    let admitted = servedPointer(base)["sourceBundleId"].getStr
    let unbound = unboundCaptureAt("wd-delta-unbound")
    defer: removeDir unbound
    discard ingestInto(unbound, delta, base, "2")
    # The delta itself carries the withdrawal: the base is not edited in place.
    ck servedPointer(base)["sourceBundleId"].getStr == admitted
    ck servedPointer(delta) == %*{"chain": ShownChain, "codeHash": ShownClass,
                                  "withheld": true}
    let served = servedOver(base, delta, "wd-delta-served")
    defer: removeDir served
    expectWithdrawn(served, admitted)
    # The delta's own trace was addressed under the withdrawal while it was written.
    ck manifestAt(delta, traceIdUnder(served, deriveDisplayDecisionId([]))) != nil
    # PAGES FOLLOW THE CHANGED DECISION: the record of the transaction that ran the class
    # stated it, the new one states none, and so its pages are written again (`ssr.nim`).
    ck servedRecord(base)["sourceDecision"].getStr == servedDecision(base).id
    ck servedRecord(served){"sourceDecision"} == nil
    ck servedRecord(served) != servedRecord(base)

  test "DELTA: another bundle for the class changes the record of the transaction that ran it":
    # The base as it was published while the class had another bundle.
    let bound = boundCaptureAt("wd-other-in")
    let base = tempOut("wd-other-base")
    let delta = tempOut("wd-other-out")
    defer:
      removeDir bound
      removeDir base
      removeDir delta
    discard ingestInto(bound, base, "", "1")
    let rel = servedRecordPath(base)
    var was = servedRecord(base)
    was["sourceDecision"] = %deriveDisplayDecisionId([(codeHash: ShownClass, sourceBundleId: "ab".repeat(32))])
    writeFile(base / rel, was.pretty & "\n")
    discard ingestInto(bound, delta, base, "2")
    let served = servedOver(base, delta, "wd-other-served")
    defer: removeDir served
    ck servedRecordPath(served) != rel
    ck servedRecord(served)["sourceDecision"].getStr == servedDecision(served).id
    # CONTROL: once more under the same bundle, nothing of the layer is written.
    let same = tempOut("wd-other-same")
    defer: removeDir same
    discard ingestInto(bound, same, served, "3")
    ck not dirExists(same / "d" / ShownChain / "ts")

  test "a class the run never admitted is withdrawn too, so no older pointer can stand":
    let outDir = tempOut("wd-never")
    defer: removeDir outDir
    discard ingestInto(framesCapture, outDir, "", "1")
    ck parseJson(readFile(outDir / "src" / ShownChain / SecondClass / "current.json")) ==
       %*{"chain": ShownChain, "codeHash": SecondClass, "withheld": true}

  test "assertion count":
    expectCount(3 + (1 + 6) + (2 + 6 + 1 + 3) + 3 + 1)

# ───────────────────────────────────────────────────────────────────────────
# A CLASS IS WITHDRAWN WHEREVER THE RUN WITHHOLDS IT, NOT ONLY IN A TRACED
# TRANSACTION (SEC-962).
#
# The ingest judges every class of every transaction the rule covers, and a
# transaction with no trace still lists its classes, which the contract page and the
# class view look up through their `/src` pointers. So a class that this run shows
# at the bytecode level, and that appears only in a transaction without a trace,
# must still replace an older admitting pointer with a withdrawal. The capture below
# moves the class's artifact entry from the traced transaction to a transaction the
# runtime did not replay, and drops the traced transaction's bundle and position
# stream, so the class appears in no trace at all.
#
# NO MOCKS: the real ingest over an edited copy of the committed capture, the real
# validator, and the Client SDK's `localTree` store over the served tree.

proc untracedRow(snap: JsonNode): JsonNode =
  ## The first transaction of the capture that has no trace.
  for t in snap["transactions"]:
    if t{"outcome"}.getStr notin ["replayed", "divergent"]: return t
  doAssert false, "the committed capture has no transaction without a trace"

proc shownEntryOf(snap: JsonNode): JsonNode =
  for t in snap["transactions"]:
    if t{"txHash"}.getStr != PositionedTx: continue
    for a in t["artifacts"]:
      if a{"contractClassId"}.getStr == ShownClass: return a.copy
  doAssert false, "the committed capture's traced row names no FeeJuice entry"

proc addToUntraced(dir: string, entry: JsonNode) =
  ## Give the capture's first untraced transaction `entry` as an artifact entry, with
  ## its executed classes pinned to its own block (`contractReferenceBlock`), as a
  ## producer that records them writes it: a row that does not pin them decides
  ## nothing about its classes (Source-Resolution §4.4).
  let snapPath = dir / "snapshot.json"
  var snap = parseJson(readFile(snapPath))
  let row = untracedRow(snap)
  if not row.hasKey("artifacts") or row["artifacts"].kind != JArray:
    row["artifacts"] = newJArray()
  row["artifacts"].add entry
  row["contractReferenceBlock"] = row["blockNumber"]
  writeFile(snapPath, pretty(snap, 1))

proc untracedOnlyCapture(tag: string): string =
  ## The committed capture, in which the class appears only in a transaction with no
  ## trace. It states no binding, so the class is withheld.
  result = tempOut(tag)
  copyCapture(result)
  let snapPath = result / "snapshot.json"
  var snap = parseJson(readFile(snapPath))
  let entry = shownEntryOf(snap)
  for t in snap["transactions"]:
    if t{"txHash"}.getStr != PositionedTx: continue
    var kept = newJArray()
    for a in t["artifacts"]:
      if a{"contractClassId"}.getStr != ShownClass: kept.add a
    t["artifacts"] = kept
  writeFile(snapPath, pretty(snap, 1))
  removeFile result / "sources" / (PositionedTx & ".json")
  removeFile result / "positions" / (PositionedTx & ".json")
  addToUntraced(result, entry)

proc untracedTxHash(): string =
  untracedRow(parseJson(readFile(framesCapture / "snapshot.json")))["txHash"].getStr

proc listsClass(root, txHash, cls: string): bool =
  ## Whether the published transaction object for `txHash` in `root` lists `cls`
  ## among its code edges, which is what the contract page and class view follow.
  var found = 0
  for p in walkDirRec(root / "d" / ShownChain):
    if not p.endsWith(".json"): continue
    let n = parseJson(readFile(p))
    if n.kind != JObject or n{"codeEdges"} == nil or
       txHash.toLowerAscii notin ($n{"id"}).toLowerAscii: continue
    inc found
    for e in n["codeEdges"]:
      if e{"codeHash"}.getStr == cls: return true
  doAssert found > 0, "no published transaction object for " & txHash
  false

proc tracesName(root, cls: string): bool =
  ## Whether any published trace manifest in `root` lists `cls` among its code edges
  ## or its bundles.
  for p in walkDirRec(root / "t"):
    if p.extractFilename == "manifest.json" and cls in readFile(p): return true
  false

proc pointerFiles(root, cls: string): seq[string] =
  ## Every object under the class's `/src` directory.
  let d = root / "src" / ShownChain / cls
  if dirExists(d):
    for p in walkDirRec(d): result.add relativePath(p, d)

template expectWithdrawnUntraced(served: string) =
  # THE POINTER withdraws the class and names no bundle.
  ck servedPointer(served) == %*{"chain": ShownChain, "codeHash": ShownClass,
                                 "withheld": true}
  # THE CLASS VIEW and THE SOURCE PANE reach no bundle for it.
  ck classSourceWhyNot(localTree(served), ShownChain, ShownClass, false).len > 0
  ck not servedShowsSource(served)
  # THE DECISION over the class admits nothing.
  let d = decisionFromPointers(ShownChain, [ShownClass], true, false,
                               fileReader([served]))
  ck d.error.len == 0 and d.pairs.len == 0
  # The tree validates as served.
  let found = validateTree(served)
  if found.len > 0: checkpoint(found.join("\n"))
  ck found.len == 0

suite "a class withheld only in transactions without a trace is withdrawn too":
  asserted = 0

  test "CONTROL: the edited capture lists the class only in a transaction without a trace":
    let capture = untracedOnlyCapture("wu-ctl-in")
    let outDir = tempOut("wu-ctl-out")
    defer:
      removeDir capture
      removeDir outDir
    discard ingestInto(capture, outDir, "", "1")
    ck listsClass(outDir, untracedTxHash(), ShownClass)
    ck not tracesName(outDir, ShownClass)

  test "FULL: a later full generation withholding the class in an untraced transaction withdraws it":
    let bound = boundCaptureAt("wu-full-bound")
    let capture = untracedOnlyCapture("wu-full-in")
    let outDir = tempOut("wu-full-out")
    defer:
      removeDir bound
      removeDir capture
      removeDir outDir
    discard ingestInto(bound, outDir, "", "1")
    ck servedShowsSource(outDir)
    discard ingestInto(capture, outDir, "", "2")
    expectWithdrawnUntraced(outDir)

  test "DELTA: a delta withholding the class in an untraced transaction withdraws its base's pointer":
    let bound = boundCaptureAt("wu-delta-bound")
    let capture = untracedOnlyCapture("wu-delta-in")
    let base = tempOut("wu-delta-base")
    let delta = tempOut("wu-delta-out")
    defer:
      removeDir bound
      removeDir capture
      removeDir base
      removeDir delta
    discard ingestInto(bound, base, "", "1")
    let admitted = servedPointer(base)["sourceBundleId"].getStr
    discard ingestInto(capture, delta, base, "2")
    # The delta carries the withdrawal; the base is not edited in place.
    ck servedPointer(base)["sourceBundleId"].getStr == admitted
    ck servedPointer(delta) == %*{"chain": ShownChain, "codeHash": ShownClass,
                                  "withheld": true}
    let served = servedOver(base, delta, "wu-delta-served")
    defer: removeDir served
    expectWithdrawnUntraced(served)

  test "a class withheld in a traced and an untraced transaction gets one withdrawal":
    let capture = tempOut("wu-both-in")
    let outDir = tempOut("wu-both-out")
    defer:
      removeDir capture
      removeDir outDir
    copyCapture(capture)
    addToUntraced(capture, shownEntryOf(parseJson(readFile(capture / "snapshot.json"))))
    discard ingestInto(capture, outDir, "", "1")
    ck pointerFiles(outDir, ShownClass) == @["current.json"]
    expectWithdrawnUntraced(outDir)

  test "a traced transaction that admits the class and an untraced one that withholds it refuse the capture":
    # The traced transaction admits the class; a later transaction without a trace
    # lists it with no binding. The two decide the class differently, so the capture
    # is refused by name and nothing is published (Source-Resolution.md §4.4).
    let capture = boundCaptureAt("wu-mixed-in")
    let outDir = tempOut("wu-mixed-out")
    defer:
      removeDir capture
      removeDir outDir
    # The entry as the capture's runtime wrote it, with no binding.
    let unboundDir = unboundCaptureAt("wu-mixed-unbound")
    defer: removeDir unboundDir
    let unbound = shownEntryOf(parseJson(readFile(unboundDir / "snapshot.json")))
    addToUntraced(capture, unbound)
    var said = ""
    try:
      discard ingestInto(capture, outDir, "", "1")
    except CatchableError as e:
      said = e.msg
    ck cite("S5-CLASS-DECISIONS-DISAGREE") in said
    ck PositionedTx in said and untracedTxHash() in said and ShownClass in said
    var written = 0
    for _ in walkDirRec(outDir): inc written
    ck written == 0

  test "assertion count":
    expectCount(2 + (1 + 5) + (2 + 5) + (1 + 5) + 3)

# ───────────────────────────────────────────────────────────────────────────
# TWO TRANSACTIONS OF ONE CAPTURE THAT DECIDE A CLASS DIFFERENTLY REFUSE IT (SEC-962).
#
# Source-Resolution.md §4.4, "One decision per class per capture". A class's source
# pointer is one per class and enters the trace address of every transaction that
# executed it, so two transactions whose own records decide the class differently
# (one shows it and another withholds it, or they state different bindings or pins)
# refuse the capture by name, in either order, before anything is published. The
# ingest never picks one. The cases below give the capture's first transaction
# without a trace an artifact entry for the class, beside the traced transaction's.
#
# NO MOCKS: the real ingest over an edited copy of the committed capture.

proc untracedEntry(binding: string, pin: JsonNode, origin: string): JsonNode =
  ## The traced transaction's committed FeeJuice entry, with the given binding.
  result = shownEntryOf(parseJson(readFile(framesCapture / "snapshot.json")))
  setRecord(result, binding, pin, origin)
  result["bindingRefusal"] = newJNull()
  # The digest every copy of the capture records (`copyCapture`).
  if result.hasKey("debugDigest"): result["debugDigest"] = %feeJuice53.debugDigest

proc decisionsRun(tag: string, traced: proc (d: string),
                  untraced: JsonNode): tuple[said: string, written: int] =
  ## Ingest the capture with `traced` applied to its traced transaction's records and
  ## `untraced` added to its first transaction without a trace. Returns the refusal
  ## ("" when it ingests) and how many files the run wrote.
  let capture = tempOut(tag & "-in")
  let outDir = tempOut(tag & "-out")
  defer:
    removeDir capture
    removeDir outDir
  copyCapture(capture)
  traced(capture)
  addToUntraced(capture, untraced)
  try:
    discard ingestInto(capture, outDir, "", "1")
  except CatchableError as e:
    result.said = e.msg
  for _ in walkDirRec(outDir): inc result.written

template expectRefused(run: tuple[said: string, written: int],
                       firstShown, secondShown: bool) =
  ## The capture is refused by the rule's name, naming the class and both
  ## transactions in snapshot order, and wrote nothing. A template, so that each
  ## check fails the test that calls it.
  let r = run
  if cite("S5-CLASS-DECISIONS-DISAGREE") notin r.said:
    checkpoint("expected a refusal, got: " & (if r.said.len == 0: "(none)" else: r.said))
  ck cite("S5-CLASS-DECISIONS-DISAGREE") in r.said
  ck ShownClass in r.said
  let first = "transaction " & PositionedTx &
              (if firstShown: " shows it" else: " withholds it")
  let second = "transaction " & untracedTxHash() &
               (if secondShown: " shows it" else: " withholds it")
  let i = r.said.find(first)
  let j = r.said.find(second)
  ck i >= 0 and j > i
  ck r.written == 0

suite "two transactions that decide a class differently refuse the capture":
  asserted = 0

  test "CONTROL: the traced transaction comes before the untraced one in the capture":
    let snap = parseJson(readFile(framesCapture / "snapshot.json"))
    var order: seq[string]
    for t in snap["transactions"]: order.add t{"txHash"}.getStr
    ck order.find(PositionedTx) >= 0 and order.find(PositionedTx) < order.find(untracedTxHash())

  test "admits, then withholds: refused":
    expectRefused(decisionsRun("cd-admit-withhold", bindPinned,
                               untracedEntry("", nil, Origin53)), true, false)

  test "withholds, then admits: refused":
    expectRefused(decisionsRun("cd-withhold-admit", proc (d: string) = discard,
                               untracedEntry("pinned-package", Pin53, Origin53)),
                  false, true)

  test "two withholding transactions that state different bindings: refused":
    expectRefused(decisionsRun("cd-bindings",
                               proc (d: string) = bindBoth(d, "unbound", nil, Origin53),
                               untracedEntry("rebuilt", nil, Origin53)), false, false)

  test "two admitting transactions that state different pins: refused":
    expectRefused(decisionsRun("cd-pins", bindPinned,
                               untracedEntry("pinned-package", Pin60, Origin60)), true, true)

  # A SIDECAR-FILLED ENTRY IS ONE OF THE CAPTURE'S OWN DECISIONS (Source-Resolution.md
  # §4.4): the untraced transaction's own entry states no binding, and the sidecar
  # fills it. The traced transaction states the 5.3.0-nightly pin.
  proc filledUntraced(pin: JsonNode, origin: string): proc (d: string) =
    result = proc (d: string) =
      bindPinned(d)
      let e = sidecarEntry(d)
      e["pin"] = pin.copy
      e["origin"] = %origin
      writeFile(d / "artifact-resolution.json", pretty(%*{
        "format": "blocktracer/artifact-resolution@1", "chain": ShownChain,
        "measuredAt": "2026-12-19T00:00:00.000Z",
        "measuredBy": {"runtimeCommit": PinnedRuntime},
        "transactions": [{"txHash": untracedTxHash(), "artifacts": [e]}]}, 1))

  test "a stated pin and a sidecar-filled different pin in another transaction's own entry: refused":
    expectRefused(decisionsRun("cd-filled-pin", filledUntraced(Pin60, Origin60),
                               untracedEntry("", nil, Origin60)), true, true)

  test "CONTROL: the sidecar fills the same pin in another transaction's own entry: ingests, shown":
    # Without the fill the untraced entry would withhold the class and be refused, so
    # this ingesting is the fill counting as that transaction's own decision.
    let r = decisionsRun("cd-filled-same", filledUntraced(Pin53, Origin53),
                         untracedEntry("", nil, Origin53))
    if r.said.len > 0: checkpoint("refused: " & r.said)
    ck r.said.len == 0

  test "CONTROL: the same decision in two transactions ingests, with one admitting pointer":
    let capture = boundCaptureAt("cd-same-in")
    let outDir = tempOut("cd-same-out")
    defer:
      removeDir capture
      removeDir outDir
    addToUntraced(capture, untracedEntry("pinned-package", Pin53, Origin53))
    var said = ""
    try:
      discard ingestInto(capture, outDir, "", "1")
    except CatchableError as e:
      said = e.msg
    if said.len > 0: checkpoint("refused: " & said)
    ck said.len == 0
    let cur = servedPointer(outDir)
    ck cur{"withheld"} == nil and cur{"sourceBundleId"}.getStr.len > 0
    ck servedShowsSource(outDir)
    let found = validateTree(outDir)
    if found.len > 0: checkpoint(found.join("\n"))
    ck found.len == 0

  test "assertion count":
    expectCount(1 + 5 * 4 + 1 + 4)

# ───────────────────────────────────────────────────────────────────────────
# A POINTER ADMITS ONLY WHEN IT NAMES ONE BUNDLE BY BOTH ITS ID AND ITS PATH
# (SEC-962).
#
# A source pointer names its bundle twice: `sourceBundleId`, which enters the trace's
# address, and `bundle`, the object a reader opens. Every reader decides through one
# function (`source_display.admissionOf`), which admits only a pointer that states
# both and whose path is the one the id gives. A pointer that states one of them, or
# two that name different bundles, admits nothing; the ingest and the validator
# refuse it by name.
#
# The ingest reads a pointer it did not write itself for a class it shows and whose
# bundle the capture does not carry, so the delta case below binds the class and
# drops the capture's position stream and source bundle, and the base holds the
# pointer under test.


proc restateInSharedRule(d: string) =
  ## FeeJuice's records state the release's re-derived digest and files.
  let sp = d / "sources" / (PositionedTx & ".json")
  if fileExists(sp):
    editBundle(d, proc (b: JsonNode) =
      b["debugDigest"] = %feeJuice53.debugDigest
      var fs = newJObject()
      for f in feeJuice53.files: fs[f.path] = %f.content
      b["files"] = fs)
  var snap = parseJson(readFile(d / "snapshot.json"))
  for t in snap["transactions"]:
    if t{"artifacts"} == nil or t["artifacts"].kind != JArray: continue
    for a in t["artifacts"]:
      if a{"contractClassId"}.getStr == ShownClass:
        a["debugDigest"] = %feeJuice53.debugDigest
  writeFile(d / "snapshot.json", pretty(snap, 1))

proc unbundledBoundCapture(tag: string): string =
  ## The capture with the class bound and no source bundle or position stream for
  ## its transaction: the class is shown, and the ingest takes its pointer as found.
  result = boundCaptureAt(tag)
  removeFile result / "sources" / (PositionedTx & ".json")
  removeFile result / "positions" / (PositionedTx & ".json")

proc deltaOverPointer(tag: string, edit: proc (cur: JsonNode)): ShownRun =
  ## A delta over a base whose pointer for the class `edit` has changed.
  let bound = boundCaptureAt(tag & "-bound")
  let base = tempOut(tag & "-base")
  let capture = unbundledBoundCapture(tag & "-in")
  # The served bundle is re-derivable from its release, so the delta reads the base's
  # pointer on the path that may name it (`ownPointerFromServed`).
  restateInSharedRule(bound)
  restateInSharedRule(capture)
  result.outDir = tempOut(tag & "-out")
  defer:
    removeDir bound
    removeDir base
    removeDir capture
  discard ingestInto(bound, base, "", "1")
  let p = base / "src" / ShownChain / ShownClass / "current.json"
  var cur = parseJson(readFile(p))
  result.inBase = manifestAt(base, traceIdUnder(base, deriveDisplayDecisionId(
    [(codeHash: ShownClass, sourceBundleId: cur["sourceBundleId"].getStr)]))) != nil
  edit(cur)
  writeFile(p, cur.pretty & "\n")
  try:
    result.kept = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: result.outDir, baseDir: base,
      snapshotDir: capture, generation: "2", scope: isFull,
      rederive: realRederiver())).tracesKept.mapIt(it.tx)
    result.ok = true
  except CatchableError as e:
    result.said = e.msg

const PointerRel = "src/" & ShownChain & "/" & ShownClass & "/current.json"

suite "a pointer admits only when it names one bundle by both its id and its path":
  asserted = 0

  test "CONTROL: the base's pointer, as written, is taken and enters the address":
    # The capture's recording has no positions, so it differs from the published one. Under the
    # pointer's bundle both have one address, and the published trace is kept; under any other
    # decision the new one would have an address of its own.
    let r = deltaOverPointer("pa-ctl", proc (cur: JsonNode) = discard)
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    ck r.ok
    ck r.inBase and r.kept == @[PositionedTx]
    ck shownManifest(r.outDir).m == nil

  test "the ingest refuses a pointer that names no sourceBundleId":
    let r = deltaOverPointer("pa-noid", proc (cur: JsonNode) = cur.delete("sourceBundleId"))
    defer: removeDir r.outDir
    ck not r.ok
    ck PointerRel in r.said and "sourceBundleId" in r.said

  test "the ingest refuses a pointer that names no bundle path":
    let r = deltaOverPointer("pa-nopath", proc (cur: JsonNode) = cur.delete("bundle"))
    defer: removeDir r.outDir
    ck not r.ok
    ck PointerRel in r.said and "bundle" in r.said

  test "the ingest refuses a pointer whose id and path name two different bundles":
    let r = deltaOverPointer("pa-two", proc (cur: JsonNode) =
      cur["bundle"] = %("src/" & ShownChain & "/" & ShownClass & "/" &
                        repeat("0", 40) & ".json"))
    defer: removeDir r.outDir
    ck not r.ok
    ck PointerRel in r.said and "different" in r.said

  test "the ingest refuses a withdrawal that also names a bundle":
    let r = deltaOverPointer("pa-both", proc (cur: JsonNode) = cur["withheld"] = %true)
    defer: removeDir r.outDir
    ck not r.ok
    ck PointerRel in r.said and "withheld" in r.said

  proc validatorOver(tag: string, edit: proc (cur: JsonNode)): seq[string] =
    let r = ingestWith(tag, proc (d: string) = bindPinned(d))
    doAssert r.ok, r.said
    defer: removeDir r.outDir
    let p = shownBundleDir(r.outDir) / "current.json"
    var cur = parseJson(readFile(p))
    edit(cur)
    writeFile(p, cur.pretty & "\n")
    sourceFindings(r.outDir)

  test "the validator refuses each of them by name":
    for (tag, edit, words) in [
        ("pv-noid", proc (cur: JsonNode) = cur.delete("sourceBundleId"), "sourceBundleId"),
        ("pv-nopath", proc (cur: JsonNode) = cur.delete("bundle"), "bundle"),
        ("pv-two", proc (cur: JsonNode) =
           cur["bundle"] = %("src/" & ShownChain & "/" & ShownClass & "/" &
                             repeat("0", 40) & ".json"), "different"),
        ("pv-both", proc (cur: JsonNode) = cur["withheld"] = %true, "withheld")]:
      let found = validatorOver(tag, edit)
      if not found.anyIt(PointerRel in it and words in it): checkpoint(found.join("\n"))
      ck found.anyIt(PointerRel in it and words in it)

  # `withheld` IS EXACTLY JSON `true`. A withdrawal whose member is a string, a
  # number, an object, `false` or `null` states nothing a reader can act on, and the
  # ingest and the validator refuse it by name.
  let notTrue = [("str", %"true"), ("one", %1), ("obj", newJObject()),
                 ("false", %false), ("null", newJNull())]
  proc asWithdrawal(w: JsonNode): proc (cur: JsonNode) =
    result = proc (cur: JsonNode) =
      cur.delete("sourceBundleId")
      cur.delete("bundle")
      cur["withheld"] = w

  test "the ingest refuses a withdrawal whose `withheld` is not exactly true":
    for (tag, w) in notTrue:
      let r = deltaOverPointer("pw-" & tag, asWithdrawal(w))
      try:
        if r.ok: checkpoint(tag & " ingested")
        ck not r.ok and PointerRel in r.said and "`withheld` is not `true`" in r.said
      finally:
        removeDir r.outDir

  test "CONTROL: the ingest takes a withdrawal whose `withheld` is true":
    let r = deltaOverPointer("pw-true", asWithdrawal(%true))
    defer: removeDir r.outDir
    if not r.ok: checkpoint("refused: " & r.said)
    ck r.ok
    # The withdrawn class is out of the address: nothing is kept, the trace has another one.
    let (m, _) = shownManifest(r.outDir)
    ck r.kept.len == 0 and m != nil and m["traceArtifactId"].getStr == traceIdUnder(r.outDir,
      deriveDisplayDecisionId(newSeq[DisplayDecisionPair]()))

  test "the validator refuses a withdrawal whose `withheld` is not exactly true":
    for (tag, w) in notTrue:
      let found = validatorOver("pvw-" & tag, asWithdrawal(w))
      if not found.anyIt(PointerRel in it and "`withheld` is not `true`" in it):
        checkpoint(tag & ": " & found.join("\n"))
      ck found.anyIt(PointerRel in it and "`withheld` is not `true`" in it)

  test "CONTROL: the validator accepts the pointer as written":
    let found = validatorOver("pv-ctl", proc (cur: JsonNode) = discard)
    if found.len > 0: checkpoint(found.join("\n"))
    ck found.len == 0

  test "the one reading of a pointer, case by case":
    const C = "chain-x"
    const K = "0x" & repeat("1f", 32)
    let id = "sha1:" & repeat("ab", 20)
    let path = sourceBundleObjectPath(C, K, id)
    let other = sourceBundleObjectPath(C, K, "sha1:" & repeat("cd", 20))
    ck readSourcePointer(nil, C, K).kind == pkAbsent
    ck readSourcePointer(withdrawalPointer(C, K), C, K).kind == pkWithheld
    let named = readSourcePointer(%*{"chain": C, "codeHash": K, "sourceBundleId": id,
                                     "bundle": path}, C, K)
    ck named.kind == pkNames and named.sourceBundleId == id and named.bundle == path
    for bad in [%*{"sourceBundleId": id}, %*{"bundle": path},
                %*{"sourceBundleId": id, "bundle": other},
                %*{"sourceBundleId": id, "bundle": path, "withheld": true},
                %*{"withheld": false},
                %*{"codeHash": "0x" & repeat("2e", 32), "sourceBundleId": id, "bundle": path},
                %*{"sourceBundleId": "sha1:../" & repeat("ab", 20), "bundle": path}]:
      ck readSourcePointer(bad, C, K).kind == pkRefused
    for (_, w) in notTrue:
      ck readSourcePointer(%*{"chain": C, "codeHash": K, "withheld": w}, C, K).kind ==
         pkRefused

  test "assertion count":
    expectCount(3 + 2 + 2 + 2 + 2 + 5 + 2 + 5 + 4 + 1 + 10 + 5)

# ───────────────────────────────────────────────────────────────────────────
# THE CLASSES A GENERATION JUDGES ARE EXACTLY THE SPEC'S LIST (Static-Site-Architecture.md
# §2.1a, "The classes a generation judges"; SEC-962).
#
# A generation judges every class whose code ran in an in-scope transaction it
# publishes, whether or not the transaction has a trace: the classes its artifact
# entries name (the capture's own, or the sidecar's where the capture recorded none and
# the sidecar is read) and the classes of the source bundles its capture offers. It
# writes its own pointer for each, admitted or withdrawn, and none for any other
# class. Each case lists that set from the capture's own files and compares it with
# the pointers the real ingest wrote: no class missing, none extra.
#
# The captures: the frames capture as committed and bound; the two frozen captures
# with their sidecar read (a copy whose sidecar names the pinned runtime, see the
# byte-identity suite) and as committed (the sidecar ignored); and the live mainnet
# capture.

proc publishedTxHashes(outDir, chain: string): seq[string] =
  if dirExists(outDir / "d" / chain / "tx"):
    for p in walkDirRec(outDir / "d" / chain / "tx"):
      if p.endsWith(".json"): result.add p.extractFilename.changeFileExt("")

proc specJudgedClasses(capture, outDir: string, synthetic = false): seq[string] =
  ## The spec's list, read from the capture's files: for each transaction the
  ## generation published that may bind its classes at all (Source-Resolution §4.4,
  ## re-derived here from the row and its sidecar entries), its artifact entries'
  ## classes and its source bundles'. A doubted transaction judges no class. The
  ## sidecar counts when a listed runtime wrote it, or, with `synthetic` (the ingest
  ## was asked to read synthetic sidecars), when it is marked synthetic `true`.
  let snap = parseJson(readFile(capture / "snapshot.json"))
  let chain = snap["provenance"]["chain"].getStr
  let published = publishedTxHashes(outDir, chain)
  var side = initTable[string, JsonNode]()
  var sidePositions: seq[string]
  let sidePath = capture / "artifact-resolution.json"
  if fileExists(sidePath):
    let sd = parseJson(readFile(sidePath))
    let mark = sd{"measuredBy"}{"synthetic"}
    let read =
      if mark != nil and mark.kind != JNull: synthetic and mark == %true
      else: sidecarRuntimeAccepted(sd{"measuredBy"}{"runtimeCommit"}.getStr)
    if read and sd{"transactions"} != nil and sd["transactions"].kind == JArray:
      for e in sd["transactions"]:
        if e{"artifacts"} != nil and e["artifacts"].kind == JArray:
          side[e{"txHash"}.getStr] = e["artifacts"]
        if e{"positions"} != nil and e["positions"].kind != JNull:
          sidePositions.add e{"txHash"}.getStr
  for t in snap["transactions"]:
    let h = t{"txHash"}.getStr
    if h notin published: continue
    var ownIds: seq[RecordedClass]
    var entries: seq[PostHocClass]
    let own = t{"artifacts"}
    if own != nil and own.kind == JArray:
      for a in own: ownIds.add (address: a{"address"}.getStr, classId: a{"contractClassId"}.getStr)
    if h in side:
      for a in side[h]:
        entries.add (address: a{"address"}.getStr, classId: a{"contractClassId"}.getStr,
                     source: a{"executedClassFrom"}.getStr)
    if executedClassDoubt(true, t{"executedClassUnpinned"}.getBool,
        t{"contractReferenceBlock"}, t{"blockNumber"}, own != nil and own.kind == JArray,
        ownIds, entries, h in sidePositions).len > 0:
      continue
    var arts = t{"artifacts"}
    if (arts == nil or arts.kind != JArray) and h in side: arts = side[h]
    if arts != nil and arts.kind == JArray:
      for a in arts:
        let cls = a{"contractClassId"}.getStr
        if cls.len > 0 and cls notin result: result.add cls
    var rel = t{"sourceBundles"}.getStr
    if rel.len == 0: rel = "sources" / (h & ".json")
    if fileExists(capture / rel):
      let doc = parseJson(readFile(capture / rel))
      if doc{"bundles"} != nil and doc["bundles"].kind == JArray:
        for b in doc["bundles"]:
          let cls = b{"codeHash"}.getStr
          if cls.len > 0 and cls notin result: result.add cls
  result.sort()

proc pointedClasses(outDir, chain: string): seq[string] =
  ## The classes this generation wrote a pointer for.
  if dirExists(outDir / "src" / chain):
    for kind, d in walkDir(outDir / "src" / chain):
      if kind == pcDir and fileExists(d / "current.json"):
        result.add d.extractFilename
  result.sort()

suite "a generation judges exactly the classes whose code ran in its transactions":
  asserted = 0
  let repoRoot = currentSourcePath().parentDir.parentDir

  proc judgedSets(name, capture: string, synthetic = false): tuple[want, got: seq[string]] =
    let outDir = tempOut("judged-" & name)
    defer: removeDir outDir
    discard ingestInto(capture, outDir, "", "1", synthetic)
    let chain = parseJson(readFile(capture / "snapshot.json"))["provenance"]["chain"].getStr
    result.want = specJudgedClasses(capture, outDir, synthetic)
    result.got = pointedClasses(outDir, chain)
    if result.got != result.want:
      checkpoint(name & ": missing " & $result.want.filterIt(it notin result.got) &
                 ", extra " & $result.got.filterIt(it notin result.want))

  template judgedCase(name, capture: string, nonEmpty = true, synthetic = false) =
    let (want, got) = judgedSets(name, capture, synthetic)
    ck (want.len > 0) == nonEmpty
    ck got == want

  test "the frames capture, as committed":
    judgedCase("frames", framesCapture)

  test "the frames capture, bound":
    let c = boundCaptureAt("judged-bound-in")
    defer: removeDir c
    judgedCase("frames-bound", c)

  test "the frames capture, bound, offering no source bundle for the shown class":
    let c = unbundledBoundCapture("judged-unbundled-in")
    defer: removeDir c
    judgedCase("frames-unbundled", c)

  # With its synthetic sidecar ignored, as production does, the testnet capture still
  # judges the classes its own rows and bundles name; the mainnet capture's rows name
  # none. Read (the ingest asked to read synthetic sidecars), each judges its sidecar's
  # classes as well.
  for (rel, ownClasses) in [("client/fixtures/chain/aztec-testnet", true),
                            ("client/fixtures/chain/aztec", false)]:
    let rel0 = rel
    let own0 = ownClasses
    test "the frozen capture " & rel0 & ", as committed (its sidecar ignored)":
      judgedCase(rel0.extractFilename, repoRoot / rel0, nonEmpty = own0)

    test "the frozen capture " & rel0 & ", its synthetic sidecar read":
      # As committed, its entries predate `executedClassFrom`: a transaction they cover
      # binds only where its own pinned record names the same classes, and the
      # mainnet capture's rows carry no record, so it judges no class.
      judgedCase(rel0.extractFilename & "-side", repoRoot / rel0, nonEmpty = own0,
                 synthetic = true)
      # Stating the block-pinned source on every entry judges the classes they name.
      let c = tempOut("judged-side-" & rel0.extractFilename)
      removeDir c
      copyDir(repoRoot / rel0, c)
      defer: removeDir c
      var sd = parseJson(readFile(c / "artifact-resolution.json"))
      for e in sd["transactions"]:
        if e{"artifacts"} != nil and e["artifacts"].kind == JArray:
          for a in e["artifacts"]: a["executedClassFrom"] = %"node-at-block"
      writeFile(c / "artifact-resolution.json", $sd)
      judgedCase(rel0.extractFilename & "-side-pinned", c, synthetic = true)

  test "the live mainnet capture (no artifact entries, no bundles: no class)":
    judgedCase("live", liveMainnet, nonEmpty = false)

  test "assertion count":
    expectCount(10 * 2)

# ───────────────────────────────────────────────────────────────────────────
# A JUDGED CLASS ITS CAPTURE OFFERS NO BUNDLE FOR GETS THE GENERATION'S OWN POINTER,
# NAMING THE SERVED BUNDLE ONLY WHEN IT RE-DERIVES IT FROM THE PINNED RELEASE
# (Static-Site-Architecture.md §2.1a; SEC-962).
#
# The bound capture shows FeeJuice; `unbundledBoundCapture` drops its source bundle
# and positions, so the delta shows the class and offers no bundle. The base serves
# an admitted pointer for it. The delta names that bundle in its own pointer only when
# it re-derives it from `@aztec/protocol-contracts@5.3.0-nightly.20260819`, the release
# the class's pin names: tarball integrity, debug digest, per-file digests, admission
# and byte equality. Each guard is broken alone, and each case asserts the guard's own
# reason, so a guard that stops looking is caught even where a later one withdraws.
#
# THE RELEASE IS THE REAL ONE. Its integrity is the one tools/chain/source-display.json
# lists, so no stand-in tarball could pass the integrity check; the cases read it from
# BT_PROTOCOL_CONTRACTS_53_TGZ, which the flake's fixed-output fetch of it sets in every
# dev shell, and from nowhere else: no store scan, no registry fetch. Without it the
# suite fails rather than skips, and says to run inside `nix develop`.
#
# THE BASE IS RE-STATED IN THE SHARED DIGEST RULE. The committed capture's records carry
# the debug digest an older runtime computed, so for the case where every guard holds the
# capture's FeeJuice records are edited to state the digest and files re-derived from the
# release (the base bundle, the delta's artifact entries); nothing else changes.

type UnbundledRun = object
  outDir, base: string
  ok: bool
  said: string
  ing: IngestResult

proc rewriteBaseBundle(base: string, edit: proc (b: JsonNode)) =
  ## Edit the base's FeeJuice bundle, write it under the id its new bytes hash to,
  ## and point the base's pointer at it.
  let pp = base / "src" / ShownChain / ShownClass / "current.json"
  var cur = parseJson(readFile(pp))
  var b = parseJson(readFile(base / cur["bundle"].getStr))
  edit(b)
  let text = b.pretty & "\n"
  let id = contentHashSha1(text)
  let rel = sourceBundleObjectPath(ShownChain, ShownClass, id)
  writeFile(base / rel, text)
  cur["sourceBundleId"] = %id
  cur["bundle"] = %rel
  writeFile(pp, cur.pretty & "\n")

proc unbundledOver(tag: string, editBase: proc (base: string), full = false,
                   rederive: Rederiver = realRederiver(),
                   editDelta: proc (d: string) = nil): UnbundledRun =
  let bound = boundCaptureAt(tag & "-bound")
  let capture = unbundledBoundCapture(tag & "-in")
  restateInSharedRule(bound)
  restateInSharedRule(capture)
  if editDelta != nil: editDelta(capture)
  result.base = (if full: "" else: tempOut(tag & "-base"))
  result.outDir = tempOut(tag & "-out")
  defer:
    removeDir bound
    removeDir capture
  if not full:
    discard ingestInto(bound, result.base, "", "1")
    if editBase != nil: editBase(result.base)
  try:
    result.ing = ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: result.outDir, baseDir: result.base,
      snapshotDir: capture, generation: (if full: "1" else: "2"), scope: isFull,
      rederive: rederive))
    result.ok = true
  except CatchableError as e:
    result.said = e.msg

proc cleanup(r: UnbundledRun) =
  removeDir r.outDir
  if r.base.len > 0: removeDir r.base

proc withdrawnFor(r: UnbundledRun, words: string): bool =
  if not r.ing.unbundledWithdrawn.anyIt(it.codeHash == ShownClass and words in it.why):
    checkpoint("withdrawn for: " & $r.ing.unbundledWithdrawn)
  r.ing.unbundledWithdrawn.anyIt(it.codeHash == ShownClass and words in it.why)

template expectWithdrawn(r: UnbundledRun, words: string) =
  if not r.ok: checkpoint("refused: " & r.said)
  ck r.ok
  ck withdrawn(shownBundleDir(r.outDir))
  ck r.withdrawnFor(words)

suite "a judged class its capture offers no bundle for: re-derived from its release, or withdrawn":
  asserted = 0

  test "every guard holds: the delta writes its own pointer naming the base's bundle":
    let r = unbundledOver("ub-ok", nil)
    defer: cleanup(r)
    if not r.ok: checkpoint("refused: " & r.said)
    ck r.ok
    let own = shownBundleDir(r.outDir) / "current.json"
    ck fileExists(own)
    let basePtr = servedPointer(r.base)
    ck fileExists(own) and parseJson(readFile(own)) == basePtr and
       basePtr{"withheld"} == nil
    ck r.ing.unbundledWithdrawn.len == 0

  test "a full generation, which has no served pointer, withdraws":
    let r = unbundledOver("ub-full", nil, full = true)
    defer: cleanup(r)
    expectWithdrawn(r, "full generation")

  test "re-derivation unavailable: withdrawal, never reuse":
    let r = unbundledOver("ub-none", nil, rederive = nil)
    defer: cleanup(r)
    expectWithdrawn(r, "not available")

  test "the release fetch fails: withdrawal, never reuse":
    let offline = proc (r: AllowedRelease, c: string): Rederived =
      Rederived(why: "the release could not be fetched: offline")
    let r = unbundledOver("ub-offline", nil, rederive = offline)
    defer: cleanup(r)
    expectWithdrawn(r, "could not be fetched")

  test "(integrity) a tarball whose bytes are not the release's: withdrawal":
    let dir = tempOut("ub-tgz")
    defer: removeDir dir
    let tampered = dir / "tampered.tgz"
    var bytes = readFile(tarball53)
    bytes[bytes.len div 2] = char(ord(bytes[bytes.len div 2]) xor 1)
    writeFile(tampered, bytes)
    let wrong = nodeRederiver(rederiveTool, proc (r: AllowedRelease): string = tampered)
    let r = unbundledOver("ub-integrity", nil, rederive = wrong)
    defer: cleanup(r)
    expectWithdrawn(r, "integrity")

  test "(debug digest) the release's digest is not this generation's decision's: withdrawal":
    let r = unbundledOver("ub-digest", nil, editDelta = proc (d: string) =
      var snap = parseJson(readFile(d / "snapshot.json"))
      for t in snap["transactions"]:
        if t{"artifacts"} == nil or t["artifacts"].kind != JArray: continue
        for a in t["artifacts"]:
          if a{"contractClassId"}.getStr == ShownClass: a["debugDigest"] = %repeat("0", 64)
      writeFile(d / "snapshot.json", pretty(snap, 1)))
    defer: cleanup(r)
    expectWithdrawn(r, "debug digest recomputed from the release")

  test "(admission) a served bundle the admission function does not admit: withdrawal":
    let r = unbundledOver("ub-adm", proc (base: string) =
      rewriteBaseBundle(base, proc (b: JsonNode) =
        b["codeHash"] = %("0x" & repeat("2e", 32))))
    defer: cleanup(r)
    expectWithdrawn(r, "does not admit")

  test "(per-file digests) a served source file that is not the release's: withdrawal":
    let r = unbundledOver("ub-file", proc (base: string) =
      rewriteBaseBundle(base, proc (b: JsonNode) =
        for path, f in b["sources"]:
          f["content"] = %(f["content"].getStr & "\n// altered")
          break))
    defer: cleanup(r)
    expectWithdrawn(r, "source files differ from the release's")

  test "(byte equality) a served bundle that differs outside its files: withdrawal":
    let r = unbundledOver("ub-bytes", proc (base: string) =
      rewriteBaseBundle(base, proc (b: JsonNode) =
        b["debug"]["corroboration"] = %"corroborated"))
    defer: cleanup(r)
    expectWithdrawn(r, "byte for byte")

  test "(byte equality) a served bundle stating another listed pin: withdrawal":
    let r = unbundledOver("ub-pin", proc (base: string) =
      rewriteBaseBundle(base, proc (b: JsonNode) =
        b["provider"] = %Origin60
        b["debug"]["pin"] = Pin60.copy))
    defer: cleanup(r)
    expectWithdrawn(r, "byte for byte")

  test "a served bundle whose bytes do not hash to its id: withdrawal, by name":
    # The bundle at the path the pointer names is replaced; the pointer still names the
    # old id. The admission function hashes the bytes (SEC-962), so it admits nothing.
    let r = unbundledOver("ub-idbytes", proc (base: string) =
      let cur = servedPointer(base)
      let path = base / cur["bundle"].getStr
      writeFile(path, readFile(path) & " "))
    defer: cleanup(r)
    expectWithdrawn(r, "not to its sourceBundleId")

  # THE PRODUCTION WIRING (SEC-962): the packaged ingest is run with
  # `--rederive-tool … --rederive-releases <the runtime's pinned-release set>`
  # (`ingestRederiver`), so a delta re-derives offline from the set the follower exports
  # as AZTEC_PINNED_RELEASE_FETCHES; without the tool the class is withdrawn. The set is
  # laid out here as `nix/pinned-release-fetches.nix` writes it, from the same pinned
  # tarball this suite reads.
  proc pinnedSet(tag: string, integrity = Release53.integrity): string =
    result = tempOut(tag)
    let entry = result / "@aztec+protocol-contracts@5.3.0-nightly.20260819"
    createDir entry
    copyFile(tarball53, entry / "release.tgz")
    writeFile(entry / "pin.json", $(%*{"integrity": integrity, "name": Release53.name,
      "resolved": "https://example.invalid/protocol-contracts.tgz", "version": Release53.version}))

  test "the ingest's re-derivation from the pinned-release set: re-derived offline":
    let dir = pinnedSet("ub-set")
    defer: removeDir dir
    ck pinnedReleaseTarballs(dir)(Release53) ==
       dir / "@aztec+protocol-contracts@5.3.0-nightly.20260819" / "release.tgz"
    let r = unbundledOver("ub-set-ok", nil, rederive = ingestRederiver(rederiveTool, dir))
    defer: cleanup(r)
    if not r.ok: checkpoint("refused: " & r.said)
    ck r.ok
    let own = shownBundleDir(r.outDir) / "current.json"
    ck fileExists(own) and parseJson(readFile(own)) == servedPointer(r.base)
    ck r.ing.unbundledWithdrawn.len == 0

  test "the ingest given no re-derive tool withdraws, set or no set":
    let dir = pinnedSet("ub-set-notool")
    defer: removeDir dir
    ck ingestRederiver("", dir) == nil
    let r = unbundledOver("ub-set-notool", nil, rederive = ingestRederiver("", dir))
    defer: cleanup(r)
    expectWithdrawn(r, "not available")

  test "a set whose pin.json names other bytes, or that lacks the release, is not used":
    let wrongPin = pinnedSet("ub-set-wrongpin", integrity = "sha512-" & "A".repeat(86) & "==")
    let empty = tempOut("ub-set-empty")
    createDir empty
    defer:
      removeDir wrongPin
      removeDir empty
    ck pinnedReleaseTarballs(wrongPin)(Release53) == ""
    ck pinnedReleaseTarballs(empty)(Release53) == ""
    let r = unbundledOver("ub-set-wrong", nil, rederive = ingestRederiver(rederiveTool, wrongPin))
    defer: cleanup(r)
    expectWithdrawn(r, "fetching is off")

  test "assertion count":
    expectCount(4 + 9 * 3 + 3 + 4 + 4 + 5)

# THE RELEASE TARBALL COMES FROM ITS VARIABLE ALONE (SEC-962). The flake fetches it by a
# fixed-output derivation and every dev shell exports it as BT_PROTOCOL_CONTRACTS_53_TGZ;
# a run without it fails, naming the variable and `nix develop`, and nothing here may
# look in the Nix store or ask the registry instead.
suite "the pinned release tarball is read from its variable, and from nowhere else":
  test "a run of this suite without the variable FAILS, naming it (not a skip)":
    # This binary, started again without the variable. It stops at `tarball53`, before
    # any test runs, so it cannot recurse.
    var env = newStringTable(modeCaseSensitive)
    for k, v in envPairs():
      if k != Release53Var: env[k] = v
    let p = startProcess(getAppFilename(), env = env,
                         options = {poStdErrToStdOut})
    let said = p.outputStream.readAll()
    let code = p.waitForExit()
    p.close()
    if code == 0: checkpoint(said)
    check code != 0
    check ("$" & Release53Var & " is not set") in said
    check "nix develop" in said
    check "[OK]" notin said and "[SKIPPED]" notin said

  test "a variable naming no file is refused by name":
    let saved = getEnv(Release53Var)
    defer: putEnv(Release53Var, saved)
    putEnv(Release53Var, tempOut("no-tarball") / "absent.tgz")
    expect ValueError:
      discard releaseTarballFromEnv(Release53Var, "the release")
    try: discard releaseTarballFromEnv(Release53Var, "the release")
    except ValueError as e:
      check ("$" & Release53Var) in e.msg and "not a file" in e.msg

  test "with fetching off, a release with no local tarball is refused and nothing is started":
    # The tool path does not exist: had the rederiver started node on it, the answer
    # would be that the tool exited non-zero, not that fetching is off.
    let r = nodeRederiver("/nonexistent/rederive-class.mjs",
      proc (r: AllowedRelease): string = "")(Release53, "FeeJuice")
    check not r.ok
    check "fetching is off" in r.why

  test "no test or selftest walks the Nix store or asks the registry for a release":
    # The tests read the pinned release from the variable alone. A scan of the store
    # for the tarball, or the registry URL, in any test or selftest source would bring
    # back the lookup this suite exists to forbid. The allow-list's own citation (data)
    # and the production re-derive tool (it fetches only when the ingest asks) are
    # not test sources and are not scanned.
    let root = currentSourcePath().parentDir.parentDir
    var scanned = 0
    var offenders: seq[string]
    for dir in [root / "tests", root / "client" / "tests", root / "tools" / "chain"]:
      for f in walkDirRec(dir):
        let base = f.extractFilename
        let isTest = (dir.endsWith("tests") and f.endsWith(".nim")) or
                     base.endsWith("-selftest.mjs")
        if not isTest: continue
        inc scanned
        let src = readFile(f)
        if "registry.npm" & "js.org" in src: offenders.add f.relativePath(root) & ": the registry URL"
        if "walkDir(\"/nix/" & "store\"" in src: offenders.add f.relativePath(root) & ": a store scan"
    check scanned > 20
    if offenders.len > 0: checkpoint(offenders.join("\n"))
    check offenders.len == 0


# ── A TRANSACTION WHOSE EXECUTED CLASSES ARE NOT PINNED BINDS NO CLASS ──────────────
#
# Source-Resolution.md §4.4, "The executed class". A transaction whose records do not
# pin each class it ran to its own block (`contractReferenceBlock` absent or not its
# block, an entry naming no class, a producer flag, or a sidecar entry that does not say
# its class came from the capture or from a query at that block) shows NONE of its
# classes at source level, whatever each class's own decision is. The gate is per
# transaction and per class: the class keeps its decision, and its `/src` pointer, for
# every other transaction.
#
# WHERE IT IS PUBLISHED: the generation's txstate (`sourceWithheld`), not the facts. A
# transaction object is immutable and a publisher never rewrites one it has served, so
# a withholding written there would never reach a transaction already served; a new
# generation's txstate supersedes the old one. Each case reads it back the way the
# client does (the SDK's `transaction`, `displayDecisionFor` and `resolveTraces` over
# the served tree), so "the client honours it" is measured, not assumed.
#
# NO MOCKS: the real ingest over the committed capture, the real validator, and the
# Client SDK over the tree on disk. Mutations: tools/chain/executed-class-gate-mutation.sh.

const OtherFeeJuiceTx = SidecarOnlyTx
  ## A second replayed row, made to run FeeJuice too in the per-(transaction, class)
  ## case: the same class shown for one transaction and withheld for the other.

proc editRow(dir, tx: string, edit: proc (r: JsonNode)) =
  let p = dir / "snapshot.json"
  var snap = parseJson(readFile(p))
  for t in snap["transactions"]:
    if t{"txHash"}.getStr == tx: edit(t)
  writeFile(p, pretty(snap, 1))

proc gateRun(tag: string, edit: proc (dir: string)): ShownRun =
  ## The capture with FeeJuice bound to its listed pin (so it is shown), then `edit`.
  ingestWith(tag, proc (d: string) =
    bindPinned(d)
    edit(d))

proc clientView(outDir, tx: string): tuple[store: ObjectStore, s: ChainSession,
                                           v: TransactionView] =
  ## The transaction as the Client SDK assembles it over the served tree.
  let store = localTree(outDir)
  let o = openChain(store, ShownChain)
  doAssert o.outcome == ooOpened, "the served tree does not open: " & $o.outcome
  let tr = transaction(store, o.session, tx)
  doAssert tr.outcome == roFound, "no transaction " & tx
  (store, o.session, tr.view)

proc readyTrace(c: tuple[store: ObjectStore, s: ChainSession, v: TransactionView]):
    ResolvedTrace =
  ## The trace the client derives for the transaction, at the address its decision gives,
  ## or a default one (no manifest path) when no published trace is there: the cases
  ## then fail on it rather than abort the run.
  for t in resolveTraces(c.store, c.s, c.v, probeOnDemand = false):
    if t.kind in {trkReady, trkDivergent}: return t
  checkpoint("the client derives no published trace for " & c.v.hash)

proc fileIn(outDir, rel: string): string =
  if rel.len > 0 and fileExists(outDir / rel): readFile(outDir / rel) else: ""

proc manifestIn(outDir: string, t: ResolvedTrace): JsonNode =
  let text = fileIn(outDir, t.manifestPath)
  if text.len > 0: parseJson(text) else: %*{"sourceBundles": {"missing": "manifest"},
                                            "execution": {"sourceLevel": true}}

template expectTxWithheld(r: ShownRun, tx: string) =
  ## `tx` is withheld for its executed classes, by the txstate, and every surface a
  ## client reaches for it is at the bytecode level; the tree validates.
  if not r.ok: checkpoint("refused: " & r.said)
  ck r.ok
  let c = clientView(r.outDir, tx)
  ck c.v.sourceWithheld == ExecutedClassUnpinned
  # The facts still name the classes it ran (they are immutable), and the client binds
  # none of them: no class pointer is read for this transaction.
  ck codeHashes(c.v.facts).len > 0
  ck displayedCodeHashes(c.v).len == 0
  # Its decision admits nothing, and its trace is published at that address.
  let d = displayDecisionFor(c.store, c.s, c.v)
  ck d.error.len == 0 and d.pairs.len == 0
  let t = readyTrace(c)
  ck t.manifestPath.len > 0 and t.displayDecisionId == d.id
  let m = manifestIn(r.outDir, t)
  ck m{"sourceBundles"}.len == 0 and not m["execution"]["sourceLevel"].getBool
  ck fileIn(r.outDir, t.positionsPath).len == 0
  ck "FeeJuice::public_dispatch" notin fileIn(r.outDir, t.calltracePath)
  let found = validateTree(r.outDir)
  if found.len > 0: checkpoint(found.join("\n"))
  ck found.len == 0

suite "a transaction whose executed classes are not pinned binds no class":
  asserted = 0

  test "CONTROL: pinned rows state null, the positioned transaction shows FeeJuice":
    let r = gateRun("eg-control", proc (d: string) = discard)
    defer: removeDir r.outDir
    ck r.ok
    let c = clientView(r.outDir, PositionedTx)
    ck c.v.sourceWithheld == ""
    ck ShownClass in displayedCodeHashes(c.v)
    let d = displayDecisionFor(c.store, c.s, c.v)
    ck d.error.len == 0 and d.pairs.len == 1
    let t = readyTrace(c)
    ck t.displayDecisionId == d.id
    ck fileIn(r.outDir, t.positionsPath).len > 0
    ck "FeeJuice::public_dispatch" in fileIn(r.outDir, t.calltracePath)
    # EVERY judged transaction states it, in its epoch shard: null here. The judged
    # ones are the traced ones; an untraced row has no recorder for the rule to judge.
    let snap = parseJson(readFile(framesCapture / "snapshot.json"))
    var stated, traced = 0
    for row in snap["transactions"]:
      if row{"container"} == nil or row["container"].kind == JNull: continue
      inc traced
      let w = servedSourceWithheld(fileReader([r.outDir]), ShownChain,
        row["txHash"].getStr, row["blockNumber"].getInt, parseChainIdentifierEncoding(
          parseJson(readFile(r.outDir / "registry" / "chains.v1.json"))["chains"][ShownChain]))
      if w == "": inc stated
    ck traced == 6 and stated == traced
    ck validateTree(r.outDir).len == 0

  test "a row that does not state contractReferenceBlock is withheld (missing is doubt)":
    let r = gateRun("eg-nocrb", proc (d: string) =
      editRow(d, PositionedTx, proc (t: JsonNode) = t.delete("contractReferenceBlock")))
    defer: removeDir r.outDir
    expectTxWithheld(r, PositionedTx)

  test "a row whose contractReferenceBlock is not its block is withheld":
    let r = gateRun("eg-crb", proc (d: string) =
      editRow(d, PositionedTx, proc (t: JsonNode) =
        t["contractReferenceBlock"] = %(t["blockNumber"].getInt - 1)))
    defer: removeDir r.outDir
    expectTxWithheld(r, PositionedTx)

  test "a row its producer flagged executedClassUnpinned is withheld":
    let r = gateRun("eg-flag", proc (d: string) =
      editRow(d, PositionedTx, proc (t: JsonNode) = t["executedClassUnpinned"] = %true))
    defer: removeDir r.outDir
    expectTxWithheld(r, PositionedTx)

  test "a row with an entry naming no class is withheld":
    let r = gateRun("eg-noclass", proc (d: string) =
      editRow(d, PositionedTx, proc (t: JsonNode) =
        for a in t["artifacts"]:
          if a{"contractClassId"}.getStr == SecondClass: a.delete("contractClassId")))
    defer: removeDir r.outDir
    expectTxWithheld(r, PositionedTx)

  test "a sidecar entry that names no executed-class source (an older resolver) is withheld":
    # The row carries no record of its own, so the entry is all there is.
    let r = gateRun("eg-side-from", proc (d: string) =
      withSidecar(proc (e: JsonNode) = e.delete("executedClassFrom"))(d)
      editRow(d, PositionedTx, proc (t: JsonNode) = t.delete("artifacts")))
    defer: removeDir r.outDir
    expectTxWithheld(r, PositionedTx)

  test "CONTROL: an entry repeating the row's own pinned record needs no source of its own":
    let r = gateRun("eg-side-repeat", withSidecar(proc (e: JsonNode) =
      e.delete("executedClassFrom")))
    defer: removeDir r.outDir
    let c = clientView(r.outDir, PositionedTx)
    ck c.v.sourceWithheld == "" and ShownClass in displayedCodeHashes(c.v)

  test "a sidecar entry naming another class than the row's own pinned record is withheld, whatever its source says":
    let r = gateRun("eg-side-contradicts", withSidecar(proc (e: JsonNode) =
      e["contractClassId"] = %("0x" & "17".repeat(32))
      e["executedClassFrom"] = %"node-at-block"))
    defer: removeDir r.outDir
    expectTxWithheld(r, PositionedTx)

  test "sidecar positions beside no sidecar entry are withheld, even over a pinned record":
    let r = gateRun("eg-side-pos", proc (d: string) =
      var pos = parseJson(readFile(d / "positions" / (PositionedTx & ".json")))
      writeFile(d / "artifact-resolution.json", pretty(%*{
        "format": "blocktracer/artifact-resolution@1", "chain": ShownChain,
        "measuredAt": "2026-12-19T00:00:00.000Z",
        "measuredBy": {"runtimeCommit": PinnedRuntime},
        "transactions": [{"txHash": PositionedTx, "artifacts": [], "positions": pos}]}, 1)))
    defer: removeDir r.outDir
    expectTxWithheld(r, PositionedTx)

  test "PER TRANSACTION AND CLASS: FeeJuice is shown for one transaction and withheld for another":
    # The second transaction runs FeeJuice too, with the same pinned records, and does
    # not pin its executed classes. The capture is not refused for deciding FeeJuice two
    # ways (a doubted transaction decides nothing), FeeJuice's pointer admits it, and
    # the second transaction still shows none of it.
    let r = gateRun("eg-pertx", proc (d: string) =
      let fee = capturedEntry(d).copy
      editRow(d, OtherFeeJuiceTx, proc (t: JsonNode) =
        t["artifacts"].add fee
        t.delete("contractReferenceBlock")))
    defer: removeDir r.outDir
    expectTxWithheld(r, OtherFeeJuiceTx)
    # The class pointer admits FeeJuice: a client that fell back to it would show source.
    ck servedShowsSource(r.outDir)
    ck ShownClass in codeHashes(clientView(r.outDir, OtherFeeJuiceTx).v.facts)
    # …and no address is bound to a class on the withheld transaction's word.
    for e in boundCodeEdges(clientView(r.outDir, OtherFeeJuiceTx).v): ck e.codeHash == ""
    let shown = clientView(r.outDir, PositionedTx)
    ck shown.v.sourceWithheld == "" and ShownClass in displayedCodeHashes(shown.v)
    ck fileIn(r.outDir, readyTrace(shown).positionsPath).len > 0

  test "the validator refuses a tree whose source objects disagree with the txstate":
    let r = gateRun("eg-validator", proc (d: string) = discard)
    defer: removeDir r.outDir
    ck validateTree(r.outDir).len == 0
    # Withhold the positioned transaction in its shard and leave its trace as it was:
    # what a producer that skipped the gate would publish.
    var shardPath = ""
    for p in walkDirRec(r.outDir / "d" / ShownChain / "g"):
      if "/txstate/" in p and PositionedTx in readFile(p): shardPath = p
    ck shardPath.len > 0
    var shard = parseJson(readFile(shardPath))
    for k, st in shard["states"]:
      if k.toLowerAscii == PositionedTx.toLowerAscii:
        st["sourceWithheld"] = %ExecutedClassUnpinned
    writeFile(shardPath, $shard)
    # The trace was published under the classes' decision, so the address the
    # withholding derives (the empty set's) holds nothing: refused, saying why.
    let withheldErrs = validateTree(r.outDir).join("\n")
    ck "withholds its source" in withheldErrs
    ck "the display decision" in withheldErrs and "no trace is published at" in withheldErrs
    # An absent member is a finding too, and reads as withheld.
    for k, st in shard["states"]:
      if k.toLowerAscii == PositionedTx.toLowerAscii: st.delete("sourceWithheld")
    writeFile(shardPath, $shard)
    ck "does not state sourceWithheld" in validateTree(r.outDir).join("\n")

  test "SUPERSEDED: a later generation withholds what an earlier one showed":
    # Generation 1 shows FeeJuice for the positioned transaction; generation 2 of the
    # same capture, without its contractReferenceBlock, is published over it. The
    # transaction object is byte-identical in both (it cannot carry the withholding),
    # the old trace objects stay at their old address, and the client now derives the
    # empty decision from generation 2's txstate and reaches none of them.
    let served = tempOut("eg-super")
    defer: removeDir served
    let first = boundCaptureAt("eg-super-1")
    defer: removeDir first
    discard ingestInto(first, served, "", "1")
    let before = clientView(served, PositionedTx)
    let oldTrace = readyTrace(before)
    ck fileIn(served, oldTrace.positionsPath).len > 0
    let factsBefore = readFile(served / txFactsPath(ShownChain, PositionedTx,
                                                    before.s.identifierEncoding))
    let second = boundCaptureAt("eg-super-2")
    defer: removeDir second
    editRow(second, PositionedTx, proc (t: JsonNode) = t.delete("contractReferenceBlock"))
    discard ingestInto(second, served, "", "2")
    let after = clientView(served, PositionedTx)
    ck readFile(served / txFactsPath(ShownChain, PositionedTx,
                                     after.s.identifierEncoding)) == factsBefore
    ck after.v.sourceWithheld == ExecutedClassUnpinned
    let newTrace = readyTrace(after)
    ck newTrace.traceArtifactId != oldTrace.traceArtifactId
    ck fileIn(served, newTrace.positionsPath).len == 0
    ck "FeeJuice::public_dispatch" notin fileIn(served, newTrace.calltracePath)
    # The old objects are still there, unreachable through the client.
    ck fileIn(served, oldTrace.positionsPath).len > 0

  test "a recomputed class's classSource is republished verbatim, and only where there is one":
    # The row has no record of its own; the sidecar's entry names its class from a query
    # pinned to its block, and the class itself was recomputed from a pinned artifact.
    let recomputed = %*{"kind": "recomputed", "classId": ShownClass, "artifact": "FeeJuice",
      "artifactRelease": "example-contracts@1.0.0",
      "install": {"storePath": "/nix/store/00000000000000000000000000000000-example-node-modules",
                  "narHash": "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}}
    let r = gateRun("eg-classsource", proc (d: string) =
      withSidecar(proc (e: JsonNode) =
        e["executedClassFrom"] = %"node-at-block"
        e["classSource"] = recomputed)(d)
      editRow(d, PositionedTx, proc (t: JsonNode) = t.delete("artifacts")))
    defer: removeDir r.outDir
    ck r.ok
    let enc = parseChainIdentifierEncoding(
      parseJson(readFile(r.outDir / "registry" / "chains.v1.json"))["chains"][ShownChain])
    proc sourcesIn(n: JsonNode, acc: var seq[JsonNode]) =
      case n.kind
      of JObject:
        for k, v in n:
          if k == "classSource": acc.add v else: sourcesIn(v, acc)
      of JArray:
        for v in n: sourcesIn(v, acc)
      else: discard
    var found: seq[JsonNode]
    sourcesIn(parseJson(readFile(r.outDir / txFactsPath(ShownChain, PositionedTx, enc))), found)
    ck found.len == 1 and found[0] == recomputed
    # Every other transaction object carries no such member.
    ck "classSource" notin readFile(r.outDir / txFactsPath(ShownChain, SidecarOnlyTx, enc))
    # A recomputed class binds like any other: the row is not withheld for it.
    ck clientView(r.outDir, PositionedTx).v.sourceWithheld == ""
    ck validateTree(r.outDir).len == 0

  test "assertion count":
    # Measured: every ck of the nine cases above, the template's included.
    expectCount(113)

# ── S5-CONTAINER-BYTES, THE STRONGER CHECK: A ROW THAT NAMES ITS FILES' BYTES ──────────
#
# A follower replacing a block's trace saves the row first and moves the files after
# (tools/chain/lib/held-containers.mjs). A reader in between, or one holding the row from
# before the save, could put one block's container beside another's sources under the same
# names. A row stating `containerSha256` (and `sourcesSha256`, or by its absence no sources
# file) names those bytes, and the reader checks the bytes it USES against the row it holds:
# a mismatch is refused under S5-CONTAINER-BYTES, saying the next run should pass. The
# subject is `PositionedTx`, the row with a source bundle AND positions, so both places the
# reader reads its sources are reached. Wrong digests are STATED rather than bytes changed,
# so no other check on the container can refuse first.
proc ingestOr(dir, tag: string): string =
  let o = tempOut(tag)
  try:
    discard ingestSnapshot(IngestConfig(debugDigest: testDigester, outDir: o, snapshotDir: dir,
                                        generation: "1", scope: isFull,
                                        containerEncoding: ceIdentity))
  except CatchableError as e:
    result = e.msg
  removeDir o

proc stateDigests(dir: string, ct, src: string, dropSources = false) =
  ## Put digests on `PositionedTx`'s row: "" means the true one, anything else is stated as is.
  let snapPath = dir / "snapshot.json"
  var snap = parseJson(readFile(snapPath))
  for t in snap["transactions"]:
    if t{"txHash"}.getStr != PositionedTx: continue
    let srcRel = (if t{"sourceBundles"}.getStr.len > 0: t{"sourceBundles"}.getStr
                  else: "sources" / (PositionedTx & ".json"))
    t["containerSha256"] = %(if ct.len > 0: ct else: sha256Hex(readFile(dir / t["container"].getStr)))
    if not dropSources:
      t["sourcesSha256"] = %(if src.len > 0: src else: sha256Hex(readFile(dir / srcRel)))
  writeFile(snapPath, pretty(snap, 1))

suite "S5-CONTAINER-BYTES: a row that names its files' bytes is read only with those bytes":
  asserted = 0
  const Other = "0000000000000000000000000000000000000000000000000000000000000000"
  const Replacing = "The follower is replacing this trace, the next run should pass"

  test "CONTROL: the true digests of both files ingest":
    let d = tempOut("digest-ok")
    copyCapture(d)
    stateDigests(d, "", "")
    let said = ingestOr(d, "digest-ok-out")
    if said.len > 0: checkpoint("refused: " & said)
    ck said.len == 0
    removeDir d

  test "another container under the row's name is refused, citing the rule, the path and the replacement":
    let d = tempOut("digest-ct")
    copyCapture(d)
    stateDigests(d, Other, "")
    let said = ingestOr(d, "digest-ct-out")
    ck cite("S5-CONTAINER-BYTES") in said
    ck ("states containerSha256 " & Other) in said
    ck Replacing in said
    removeDir d

  test "ORDER A: the right container beside another block's sources is refused (the sources are checked too)":
    let d = tempOut("digest-src")
    copyCapture(d)
    stateDigests(d, "", Other)
    let said = ingestOr(d, "digest-src-out")
    ck cite("S5-CONTAINER-BYTES") in said
    ck ("states sourcesSha256 " & Other) in said
    removeDir d

  test "a row decided with no sources file (containerSha256, no sourcesSha256) refuses a sources file it finds":
    let d = tempOut("digest-nosrc")
    copyCapture(d)
    stateDigests(d, "", "", dropSources = true)
    let said = ingestOr(d, "digest-nosrc-out")
    ck cite("S5-CONTAINER-BYTES") in said
    ck "and no sources digest" in said
    removeDir d

  test "assertion count":
    expectCount(8)

# ── ONE BUNDLE PER CLASS PER RUN (Trace-Artifacts.md §2.1a, "One bundle per class") ──
#
# NO MOCKS: the real `ingestSnapshot` and the real validator, over the committed
# aztec-testnet capture, on a real temporary directory. That capture has two
# transactions that ran FeeJuice and carry byte-identical bundles for it, but a
# position stream for only one of them, so only one ever reached the bundle block.
# The other recorded the same 108 steps with 86 positioned, so it is given that
# stream: both transactions then offer FeeJuice's bundle, which is the case a real
# run meets whenever two transactions share a class. The chain is taken out of the
# source-display rule's scope, as Aptos and Starknet are, so that the cases are about
# the choice and not about bindings; the suite after this one drives the same choice
# through the judged path (bindings, recomputed digests, the positions filter).
const
  TwoTxA = "0x12525d6d2a629f908a9d68aade391624eda2bfe38866d00c06233be7810e795f"
  TwoTxB = "0x20ed5b91fae2fc7e564a062434b305d1c250ecad93da70e8e46e7f124d26185f"
  TwoTxClass = "0x1f85d8b901a87b3fa9b93a44ab569ca2f5eb62412dfd58c894fdfff218be11a4"
  TwoTxChain = "plain-test-chain"
let testnetCapture = currentSourcePath().parentDir.parentDir / "client" / "fixtures" /
                     "chain" / "aztec-testnet"

proc copyTwoTxCapture(dest: string) =
  removeDir dest
  copyDir(testnetCapture, dest)
  var pos = parseJson(readFile(dest / "positions" / (TwoTxB & ".json")))
  pos["tx"] = %TwoTxA
  writeFile(dest / "positions" / (TwoTxA & ".json"), $pos)
  var snap = parseJson(readFile(dest / "snapshot.json"))
  snap["provenance"]["recorder"]["id"] = %"another-recorder"
  snap["provenance"]["chain"] = %TwoTxChain
  writeFile(dest / "snapshot.json", pretty(snap, 1))
  # The capture's artifact-resolution sidecar names the chain it resolved, and a
  # sidecar for another chain is refused (S5-SIDECAR-CHAIN), so it is renamed with it.
  let sidecar = dest / "artifact-resolution.json"
  if fileExists(sidecar):
    var sc = parseJson(readFile(sidecar))
    sc["chain"] = %TwoTxChain
    writeFile(sidecar, pretty(sc, 1))
  for f in walkDir(dest / "instructions"):
    var ins = parseJson(readFile(f.path))
    if ins.hasKey("isa"): ins.delete("isa")
    writeFile(f.path, $ins)

proc editTxBundle(dir, tx: string, edit: proc (b: JsonNode)) =
  let sp = dir / "sources" / (tx & ".json")
  var doc = parseJson(readFile(sp))
  for b in doc["bundles"]:
    if b{"codeHash"}.getStr == TwoTxClass: edit(b)
  writeFile(sp, $doc)

type TwoTxRun = object
  ok: bool
  said: string
  outDir: string
  conflicts: seq[BundleConflict]

proc ingestTwoTx(tag: string, edit: proc (dir: string), policy: BundleConflictPolicy,
                 outDir = "", generation = "1"): TwoTxRun =
  let inDir = tempOut("twotx-in-" & tag)
  result.outDir = (if outDir.len > 0: outDir else: tempOut("twotx-out-" & tag))
  copyTwoTxCapture(inDir)
  edit(inDir)
  try:
    let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester,
                                          outDir: result.outDir, snapshotDir: inDir,
                                          generation: generation, scope: isFull,
                                          bundleConflicts: policy))
    result.conflicts = ing.bundleConflicts
    result.ok = true
  except CatchableError as e:
    result.said = e.msg
  removeDir inDir

proc twoTxPointer(outDir: string): string =
  ## The bundle id the class's pointer names, or "".
  let p = outDir / sourcePointerPath(TwoTxChain, TwoTxClass)
  if not fileExists(p): return ""
  parseJson(readFile(p)){"sourceBundleId"}.getStr

proc twoTxManifestBundle(outDir, tx: string): string =
  ## The bundle id the transaction's trace manifest names for the class, or "".
  if not dirExists(outDir / "t"): return ""
  for path in walkDirRec(outDir / "t"):
    if path.extractFilename != "manifest.json": continue
    let m = parseJson(readFile(path))
    if m{"tx"}.getStr == tx: return m{"sourceBundles"}{TwoTxClass}.getStr
  ""

proc twoTxBundleObjects(outDir: string): int =
  ## How many bundle objects the class's `/src` directory holds.
  let d = outDir / "src" / TwoTxChain / TwoTxClass
  if not dirExists(d): return 0
  for f in walkDirRec(d):
    if f.extractFilename != "current.json": inc result

proc twoTxFindings(outDir: string): seq[string] =
  for f in validateTreeFindings(outDir):
    if TwoTxChain in f.context or TwoTxClass in f.message: result.add f.errorLine

template expectBothUnder(r: TwoTxRun, id: string) =
  ## Both transactions' traces were addressed under, and name, the one published bundle.
  check id.len > 0
  check twoTxPointer(r.outDir) == id
  check twoTxManifestBundle(r.outDir, TwoTxA) == id
  check twoTxManifestBundle(r.outDir, TwoTxB) == id
  check fileExists(r.outDir / sourceBundleObjectPath(TwoTxChain, TwoTxClass, id))
  let findings = twoTxFindings(r.outDir)
  if findings.len > 0: checkpoint(findings.join("\n"))
  check findings.len == 0

proc corroborate(b: JsonNode) =
  b["corroboration"] = %"corroborated"

suite "every object of a tree lies below the tree":
  test "a path that leaves its root is refused, and one below it is the plain join":
    check fileBelow("/tree", "src/c/0x1/current.json") == "/tree" / "src/c/0x1/current.json"
    for rel in ["", "/x.json", "../x.json", "src/c/../../../x/current.json"]:
      expect ValueError: discard fileBelow("/tree", rel)
      check "is not a path below the tree" in fileReader(["/tree"])(rel).error

  test "a capture whose class id is a path out of the tree is refused, and writes nothing there":
    # The class is renamed in every file of the capture, so that nothing disagrees about it.
    const Odd = "../../../outside-the-tree"
    let parent = tempOut("below-the-tree")
    removeDir parent
    proc rename(dir: string) =
      for f in walkDirRec(dir):
        if not f.endsWith(".json"): continue
        let was = readFile(f)
        if TwoTxClass in was: writeFile(f, was.replace(TwoTxClass, Odd))
    let r = ingestTwoTx("below", rename, bcpRefuse, outDir = parent / "tree")
    if not r.ok: checkpoint("refused: " & r.said)
    check not r.ok
    check "is not a path below the tree" in r.said
    check Odd in r.said
    check not dirExists(parent / "outside-the-tree")
    removeDir parent

suite "one bundle per class per run, chosen by a rule the order of the transactions does not change":

  test "CONTROL: the two transactions really both offer the class's bundle":
    let r = ingestTwoTx("control", proc (d: string) = discard, bcpRefuse)
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    check r.ok
    check r.conflicts.len == 0
    check twoTxBundleObjects(r.outDir) == 1
    expectBothUnder(r, twoTxPointer(r.outDir))

  test "bundles that differ only in their per-transaction provenance text are one bundle, and no conflict":
    # The Aptos case: the capture's `origin` names the read version per transaction.
    # Before one bundle per class, each transaction rewrote the pointer and the check
    # after the loop refused the first trace's address. A fixed build accepts it.
    let r = ingestTwoTx("origin", proc (d: string) =
      editTxBundle(d, TwoTxA, proc (b: JsonNode) =
        b["origin"] = %(b["origin"].getStr & " on 7881330394"))
      editTxBundle(d, TwoTxB, proc (b: JsonNode) =
        b["origin"] = %(b["origin"].getStr & " on 7881330401")), bcpRefuse)
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    check r.ok
    check r.conflicts.len == 0
    check twoTxBundleObjects(r.outDir) == 1
    expectBothUnder(r, twoTxPointer(r.outDir))

  test "corroborated in one transaction and single-distributor in the other: the corroborated one, in both orders":
    var chosen: seq[string]
    for corroboratedTx in [TwoTxA, TwoTxB]:
      let c = corroboratedTx
      let other = (if c == TwoTxA: TwoTxB else: TwoTxA)
      let r = ingestTwoTx("corr-" & c[2..7], proc (d: string) =
        editTxBundle(d, c, corroborate), bcpReport)
      defer: removeDir r.outDir
      if not r.ok: checkpoint(r.said)
      check r.ok
      # Named, with exactly the member that differs and both transactions.
      check r.conflicts.len == 1
      if r.conflicts.len == 1:
        let k = r.conflicts[0]
        check k.codeHash == TwoTxClass
        check k.differs == @["debug.corroboration"]
        check k.chosenTx == c and k.otherTx == other
        check k.otherTxHashes == @[other]
        expectBothUnder(r, k.chosenBundleId)
        let obj = parseJson(readFile(r.outDir /
          sourceBundleObjectPath(TwoTxChain, TwoTxClass, k.chosenBundleId)))
        check obj["debug"]["corroboration"].getStr == "corroborated"
        chosen.add k.chosenBundleId
    check chosen.len == 2 and chosen[0] == chosen[1]

  test "a fixed capture build refuses the same conflict, naming it, and publishes nothing":
    let r = ingestTwoTx("corr-refuse", proc (d: string) =
      editTxBundle(d, TwoTxA, corroborate), bcpRefuse)
    defer: removeDir r.outDir
    check not r.ok
    check TwoTxClass in r.said
    check TwoTxA in r.said and TwoTxB in r.said
    check "debug.corroboration" in r.said
    check not dirExists(r.outDir / "src")
    check not dirExists(r.outDir / "t")
    check not dirExists(r.outDir / "d")

  test "a real conflict in a follower-style run: the tick ends well, the conflict is named, both traces open under the chosen bundle":
    # Another text for one file in one transaction, the same paths. Equal attestation,
    # nothing published: the smaller id wins, whichever transaction offered it.
    var chosen: seq[string]
    for alteredTx in [TwoTxA, TwoTxB]:
      let a = alteredTx
      let r = ingestTwoTx("files-" & a[2..7], proc (d: string) =
        editTxBundle(d, a, proc (b: JsonNode) =
          var first = ""
          for p, _ in b["files"]:
            first = p
            break
          b["files"][first] = %(b["files"][first].getStr & "\n// another text\n")),
        bcpReport)
      defer: removeDir r.outDir
      if not r.ok: checkpoint(r.said)
      check r.ok
      check r.conflicts.len == 1
      if r.conflicts.len == 1:
        let k = r.conflicts[0]
        check k.differs == @["sources"]
        check k.chosenBundleId < k.otherBundleId
        check sorted(@[k.chosenTx, k.otherTx]) == sorted(@[TwoTxA, TwoTxB])
        check twoTxBundleObjects(r.outDir) == 1
        expectBothUnder(r, k.chosenBundleId)
        chosen.add k.chosenBundleId
    # Altering A or B gives the same two bundles, so the same one is chosen in both
    # orders, although a different transaction offers it each time.
    check chosen.len == 2 and chosen[0] == chosen[1]

  test "between equals the bundle already published wins, and a fresh tree takes the smaller id":
    proc altered(b: JsonNode) =
      b["origin"] = %(b["origin"].getStr & " (altered)")
      var first = ""
      for p, _ in b["files"]:
        first = p
        break
      b["files"][first] = %(b["files"][first].getStr & "\n// another text\n")
    let probe = ingestTwoTx("pub-probe", proc (d: string) =
      editTxBundle(d, TwoTxB, altered), bcpReport)
    defer: removeDir probe.outDir
    check probe.ok and probe.conflicts.len == 1
    if probe.conflicts.len == 1:
      let smaller = probe.conflicts[0].chosenBundleId
      let larger = probe.conflicts[0].otherBundleId
      check smaller < larger
      # The tick before: both transactions offer the LARGER bundle, which is published.
      let largerIsAltered = probe.conflicts[0].otherTx == TwoTxB
      let tree = tempOut("twotx-pub-tree")
      defer: removeDir tree
      let before = ingestTwoTx("pub-before", proc (d: string) =
        if largerIsAltered:
          editTxBundle(d, TwoTxA, altered)
          editTxBundle(d, TwoTxB, altered), bcpRefuse, outDir = tree)
      check before.ok and before.conflicts.len == 0
      check twoTxPointer(tree) == larger
      # This tick: the two bundles again. The published one is offered, so it stays.
      let after = ingestTwoTx("pub-after", proc (d: string) =
        editTxBundle(d, TwoTxB, altered), bcpReport, outDir = tree, generation = "2")
      if not after.ok: checkpoint(after.said)
      check after.ok
      check after.conflicts.len == 1
      if after.conflicts.len == 1:
        check after.conflicts[0].chosenBundleId == larger
      expectBothUnder(after, larger)

  test "the choice itself: strength, then published, then the smaller id, in every order":
    proc offer(tx, id, corroboration: string): BundleOffer =
      BundleOffer(txHash: tx, bundleId: id, bundle: %*{"provider": tx,
        "sources": {"a": {"content": id}}, "debug": {"corroboration": corroboration}})
    let offers = @[offer("0x03", "sha1:cc", "single-distributor"),
                   offer("0x01", "sha1:aa", "single-distributor"),
                   offer("0x02", "sha1:bb", "corroborated"),
                   offer("0x04", "sha1:bb", "corroborated")]
    var idx = @[0, 1, 2, 3]
    var seen = 0
    while true:
      var perm: seq[BundleOffer]
      for i in idx: perm.add offers[i]
      let c = chooseSourceBundle("cls", perm)
      check perm[c.chosen].bundleId == "sha1:bb"
      check c.conflicts.len == 2
      check c.conflicts.mapIt(it.otherBundleId) == @["sha1:aa", "sha1:cc"]
      check c.conflicts.allIt(it.chosenTx == "0x02")
      check c.conflicts[0].differs == @["debug.corroboration", "sources"]
      # Published, among equals: aa against cc, both single-distributor.
      let eq = @[offers[0], offers[1]]
      check eq[chooseSourceBundle("cls", eq, "sha1:cc").chosen].bundleId == "sha1:cc"
      check eq[chooseSourceBundle("cls", eq, "").chosen].bundleId == "sha1:aa"
      # A published bundle that is not offered gets no preference, and the stronger
      # attestation beats the published one.
      check perm[chooseSourceBundle("cls", perm, "sha1:zz").chosen].bundleId == "sha1:bb"
      check perm[chooseSourceBundle("cls", perm, "sha1:cc").chosen].bundleId == "sha1:bb"
      inc seen
      if not idx.nextPermutation(): break
    check seen == 24
    # Provenance text alone is no conflict.
    let same = @[offer("0x01", "sha1:aa", "corroborated"),
                 BundleOffer(txHash: "0x02", bundleId: "sha1:ab", bundle: %*{"provider": "other",
                   "sources": {"a": {"content": "sha1:aa"}}, "debug": {"corroboration": "corroborated"}})]
    check chooseSourceBundle("cls", same).conflicts.len == 0
    check conflictReport([]) == %*{"classes": 0, "transactions": 0, "named": []}

proc positionsOutside(outDir, tx, bundleId: string): tuple[positioned, outside: int] =
  ## How many steps of the transaction's published position stream are positioned,
  ## and how many of those name a path the published bundle does not carry.
  let obj = parseJson(readFile(outDir / sourceBundleObjectPath(TwoTxChain, TwoTxClass,
                                                               bundleId)))
  for path in walkDirRec(outDir / "t"):
    if path.extractFilename != "manifest.json": continue
    if parseJson(readFile(path)){"tx"}.getStr != tx: continue
    let pp = path.parentDir / "positions.json"
    if not fileExists(pp): return
    let pos = parseJson(readFile(pp))
    for i in 0 ..< pos["pathId"].len:
      let id = pos["pathId"][i]
      if id.kind != JInt: continue
      inc result.positioned
      if not obj["sources"].hasKey(pos["paths"][id.getInt].getStr): inc result.outside

suite "a conflict that renames a file: no published position names a file the tree does not carry":

  test "the losing transaction's steps in the renamed file are published unpositioned":
    # A renames the file most of the positioned steps are in, in its bundle AND in its
    # own position stream, and its bundle is the corroborated one, so it is chosen. B's
    # stream still names the old path, which the published bundle no longer carries.
    var renamed = ""
    let r = ingestTwoTx("rename", proc (d: string) =
      let pp = d / "positions" / (TwoTxA & ".json")
      var pos = parseJson(readFile(pp))
      var first = -1
      for i in 0 ..< pos["pathId"].len:
        if pos["pathId"][i].kind == JInt:
          first = pos["pathId"][i].getInt
          break
      let old = pos["paths"][first].getStr
      renamed = old
      pos["paths"].elems[first] = %(old & ".renamed")
      writeFile(pp, $pos)
      editTxBundle(d, TwoTxA, proc (b: JsonNode) =
        let text = b["files"][old]
        b["files"].delete(old)
        b["files"][old & ".renamed"] = text
        corroborate(b)), bcpReport)
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    check r.ok
    check renamed.len > 0
    check r.conflicts.len == 1
    if r.conflicts.len == 1:
      let k = r.conflicts[0]
      check k.chosenTx == TwoTxA
      check "sources" in k.differs
      let a = positionsOutside(r.outDir, TwoTxA, k.chosenBundleId)
      let b = positionsOutside(r.outDir, TwoTxB, k.chosenBundleId)
      # ANTI-VACUITY: both streams were published, and A's keeps its positions.
      check a.positioned > 0
      check a.outside == 0
      check b.outside == 0
      # …and B really lost the renamed file's steps: fewer positioned than A.
      check b.positioned < a.positioned

  test "two different losing bundles of one class: each is judged on its own, the covered one first":
    # Whether a losing bundle's files are all in the chosen one is decided once per
    # distinct bundle id and remembered. This case has two DIFFERENT losing bundles
    # for the class and the covered one comes first, so a verdict remembered under
    # any key coarser than the bundle id gives the second bundle the first one's
    # answer. The fixture has two transactions that run the class, not three, so B's
    # sources carry both bundles: X, all of whose files the chosen bundle has with
    # their text (A's files without the renamed one, corroborated, so it joins A), and
    # then B's own bundle with the old path, which the chosen bundle does not carry.
    # `otherText` gives X one file with another text, for the control below.
    var renamed = ""
    proc twoLosers(d: string, otherText: bool) =
      let pp = d / "positions" / (TwoTxA & ".json")
      var pos = parseJson(readFile(pp))
      var first = -1
      for i in 0 ..< pos["pathId"].len:
        if pos["pathId"][i].kind == JInt:
          first = pos["pathId"][i].getInt
          break
      let old = pos["paths"][first].getStr
      renamed = old
      pos["paths"].elems[first] = %(old & ".renamed")
      writeFile(pp, $pos)
      editTxBundle(d, TwoTxA, proc (b: JsonNode) =
        let text = b["files"][old]
        b["files"].delete(old)
        b["files"][old & ".renamed"] = text
        corroborate(b))
      # X goes in FRONT of B's own bundle, so it is the first of the two compared.
      let sp = d / "sources" / (TwoTxB & ".json")
      var doc = parseJson(readFile(sp))
      var own = -1
      for i in 0 ..< doc["bundles"].len:
        if doc["bundles"][i]{"codeHash"}.getStr == TwoTxClass: own = i
      doAssert own >= 0
      let x = doc["bundles"][own].copy
      x["files"].delete(old)
      if otherText:
        for path in toSeq(x["files"].keys):
          x["files"][path] = %"another text\n"
          break
      corroborate(x)
      doc["bundles"].elems.insert(x, own)
      writeFile(sp, $doc)
    # CONTROL: X really is offered. With another text in one file it is a conflict of its
    # own beside B's bundle; an X dropped on the way would leave one.
    let c = ingestTwoTx("two-losers-control", proc (d: string) = twoLosers(d, true), bcpReport)
    defer: removeDir c.outDir
    if not c.ok: checkpoint(c.said)
    check c.ok
    check c.conflicts.len == 2
    let r = ingestTwoTx("two-losers", proc (d: string) = twoLosers(d, false), bcpReport)
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    check r.ok
    check renamed.len > 0
    # ONE conflict, B's own bundle against the chosen one: X joined A and is no conflict.
    check r.conflicts.len == 1
    if r.conflicts.len == 1:
      let k = r.conflicts[0]
      check k.chosenTx == TwoTxA
      let a = positionsOutside(r.outDir, TwoTxA, k.chosenBundleId)
      let b = positionsOutside(r.outDir, TwoTxB, k.chosenBundleId)
      check a.positioned > 0
      check a.outside == 0
      # B's steps in the old path are judged and lose their position. A verdict
      # remembered from X would leave them positioned on a file the tree lacks.
      check b.outside == 0
      check b.positioned < a.positioned

# ── THE SAME CHOICE ON THE JUDGED PATH ───────────────────────────────────────────
#
# The two transactions as above, left in the rule's scope (chain `aztec-testnet`),
# with FeeJuice's records bound to the pinned release on both, its debug information
# re-derived from the release (as `copyCapture` does for the frames capture), and the
# second transaction given the first's artifact entries, which it ran the same class
# under. No mock: the real digest tool recomputes every bundle's digest.
proc copyTwoTxCaptureJudged(dest: string) =
  removeDir dest
  copyDir(testnetCapture, dest)
  var pos = parseJson(readFile(dest / "positions" / (TwoTxB & ".json")))
  pos["tx"] = %TwoTxA
  writeFile(dest / "positions" / (TwoTxA & ".json"), $pos)
  var snap = parseJson(readFile(dest / "snapshot.json"))
  var entries: JsonNode = nil
  for t in snap["transactions"]:
    if t{"txHash"}.getStr == TwoTxB: entries = t["artifacts"].copy
  doAssert entries != nil and entries.len > 0
  for t in snap["transactions"]:
    let h = t{"txHash"}.getStr
    if h == TwoTxA: t["artifacts"] = entries.copy
    if h == TwoTxA or h == TwoTxB:
      for a in t["artifacts"]:
        if a{"contractClassId"}.getStr == TwoTxClass:
          setRecord(a, "pinned-package", Pin53, Origin53)
          a["bindingRefusal"] = newJNull()
          a["debugDigest"] = %feeJuice53.debugDigest
  writeFile(dest / "snapshot.json", pretty(snap, 1))
  for tx in [TwoTxA, TwoTxB]:
    editTxBundle(dest, tx, proc (b: JsonNode) =
      setRecord(b, "pinned-package", Pin53, Origin53)
      b["debugSymbols"] = feeJuice53.debugSymbols.copy
      b["fileMap"] = feeJuice53.fileMap.copy
      b["debugDigest"] = %feeJuice53.debugDigest)

const JudgedChain = "aztec-testnet"

proc ingestTwoTxJudged(tag: string, edit: proc (dir: string),
                       policy: BundleConflictPolicy): TwoTxRun =
  let inDir = tempOut("twotxj-in-" & tag)
  result.outDir = tempOut("twotxj-out-" & tag)
  copyTwoTxCaptureJudged(inDir)
  edit(inDir)
  try:
    let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester,
                                          outDir: result.outDir, snapshotDir: inDir,
                                          generation: "1", scope: isFull,
                                          bundleConflicts: policy))
    result.conflicts = ing.bundleConflicts
    result.ok = true
  except CatchableError as e:
    result.said = e.msg
  removeDir inDir

proc judgedPointer(outDir: string): string =
  let p = outDir / sourcePointerPath(JudgedChain, TwoTxClass)
  if not fileExists(p): return ""
  parseJson(readFile(p)){"sourceBundleId"}.getStr

proc judgedFindings(outDir: string): seq[string] =
  for f in validateTreeFindings(outDir):
    if ("src/" & JudgedChain & "/") in f.context or TwoTxClass in f.message or
       "positions.json" in f.context: result.add f.errorLine

suite "one bundle per class on the judged path: bound records, recomputed digests":

  test "CONTROL: both transactions bound and admitted, one bundle, both traces under it":
    let r = ingestTwoTxJudged("control", proc (d: string) = discard, bcpRefuse)
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    check r.ok
    check r.conflicts.len == 0
    let id = judgedPointer(r.outDir)
    check id.len > 0
    check twoTxManifestBundle(r.outDir, TwoTxA) == id
    check twoTxManifestBundle(r.outDir, TwoTxB) == id
    let obj = parseJson(readFile(r.outDir / sourceBundleObjectPath(JudgedChain, TwoTxClass, id)))
    check obj["debug"]["binding"].getStr == "pinned-package"
    let findings = judgedFindings(r.outDir)
    if findings.len > 0: checkpoint(findings.join("\n"))
    check findings.len == 0

  test "corroborated in one transaction, single-distributor in the other, both orders":
    for c in [TwoTxA, TwoTxB]:
      let c0 = c
      let r = ingestTwoTxJudged("corr-" & c0[2..7], proc (d: string) =
        editTxBundle(d, c0, corroborate), bcpReport)
      defer: removeDir r.outDir
      if not r.ok: checkpoint(r.said)
      check r.ok
      check r.conflicts.len == 1
      if r.conflicts.len == 1:
        check r.conflicts[0].differs == @["debug.corroboration"]
        check r.conflicts[0].chosenTx == c0
        check judgedPointer(r.outDir) == r.conflicts[0].chosenBundleId
        check twoTxManifestBundle(r.outDir, TwoTxA) == r.conflicts[0].chosenBundleId
        check twoTxManifestBundle(r.outDir, TwoTxB) == r.conflicts[0].chosenBundleId
      let findings = judgedFindings(r.outDir)
      if findings.len > 0: checkpoint(findings.join("\n"))
      check findings.len == 0

  test "admitted in one transaction and withheld for its digest in the other is a named conflict":
    # B's bundle records another debug digest, so B withholds it; A admits it. Every
    # trace of the class is addressed under the one pointer, so B's trace is addressed
    # under A's bundle while B shows none of its text: named, never silent.
    let wrong = "sha256:" & "0".repeat(64)
    let follower = ingestTwoTxJudged("withheld", proc (d: string) =
      editTxBundle(d, TwoTxB, proc (b: JsonNode) = b["debugDigest"] = %wrong), bcpReport)
    defer: removeDir follower.outDir
    if not follower.ok: checkpoint(follower.said)
    check follower.ok
    check follower.conflicts.len == 1
    if follower.conflicts.len == 1:
      let k = follower.conflicts[0]
      check k.differs == @["withheld"]
      check k.chosenTx == TwoTxA and k.otherTx == TwoTxB
      check k.otherBundleId.len == 0 and k.withheldWhy.len > 0
      check judgedPointer(follower.outDir) == k.chosenBundleId
      check twoTxManifestBundle(follower.outDir, TwoTxA) == k.chosenBundleId
      check twoTxManifestBundle(follower.outDir, TwoTxB) == ""
    # …and B's trace, addressed under A's bundle with none of its text, is a tree the
    # validator accepts.
    let findings = judgedFindings(follower.outDir)
    if findings.len > 0: checkpoint(findings.join("\n"))
    check findings.len == 0
    let fixed = ingestTwoTxJudged("withheld-refuse", proc (d: string) =
      editTxBundle(d, TwoTxB, proc (b: JsonNode) = b["debugDigest"] = %wrong), bcpRefuse)
    defer: removeDir fixed.outDir
    check not fixed.ok
    check "withholds its bundle" in fixed.said and TwoTxB in fixed.said
    check not dirExists(fixed.outDir / "src")
    check not dirExists(fixed.outDir / "t")
    check not dirExists(fixed.outDir / "d")

# ── PARTIAL VIEWS OF ONE CLASS ARE JOINED (the Sui producer's shape) ───────────────
#
# The Sui producer publishes, per transaction, only the modules of a package that the
# transaction stepped into, so two transactions that ran one package offer different
# file SETS that agree on every file they share. A fixed site build refused that as a
# conflict, and its refusal printed as an empty message. Here each of the two
# transactions drops a different file that no step of its stream lands in: neither
# offers the whole package, and the run must publish the union, as one bundle, with
# no conflict and no position lost.
proc unsteppedPaths(dir: string): seq[string] =
  ## The bundle's files no step of the (shared) position stream names.
  let pos = parseJson(readFile(dir / "positions" / (TwoTxB & ".json")))
  var stepped: seq[string]
  for p in pos["paths"]: stepped.add p.getStr
  let doc = parseJson(readFile(dir / "sources" / (TwoTxB & ".json")))
  for b in doc["bundles"]:
    if b{"codeHash"}.getStr == TwoTxClass:
      for p, _ in b["files"]:
        if p notin stepped: result.add p
  result.sort()

suite "partial views of one class are joined into one bundle, and a fixed build accepts them":

  test "each transaction offers a different part of the class: the union is published, no conflict":
    var allFiles = 0
    var dropped: seq[string]
    let control = ingestTwoTx("join-control", proc (d: string) = discard, bcpRefuse)
    defer: removeDir control.outDir
    check control.ok
    let controlId = twoTxPointer(control.outDir)
    let r = ingestTwoTx("join", proc (d: string) =
      let spare = unsteppedPaths(d)
      doAssert spare.len >= 2, "the fixture needs two files no step lands in"
      dropped = spare[0 .. 1]
      editTxBundle(d, TwoTxA, proc (b: JsonNode) =
        allFiles = b["files"].len
        b["files"].delete(dropped[0]))
      editTxBundle(d, TwoTxB, proc (b: JsonNode) = b["files"].delete(dropped[1])),
      bcpRefuse)
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    check r.ok
    check r.conflicts.len == 0
    check twoTxBundleObjects(r.outDir) == 1
    let id = twoTxPointer(r.outDir)
    expectBothUnder(r, id)
    # The union: every file of the class, both dropped files included — the same
    # bundle the control run published from two whole offers.
    let obj = parseJson(readFile(r.outDir / sourceBundleObjectPath(TwoTxChain, TwoTxClass, id)))
    check allFiles > 0 and obj["sources"].len == allFiles
    check dropped.len == 2 and obj["sources"].hasKey(dropped[0]) and obj["sources"].hasKey(dropped[1])
    check id == controlId
    # No position lost: both transactions keep as many as in the control run.
    for tx in [TwoTxA, TwoTxB]:
      let now = positionsOutside(r.outDir, tx, id)
      let before = positionsOutside(control.outDir, tx, controlId)
      check now.positioned > 0 and now.positioned == before.positioned
      check now.outside == 0

suite "the join and the refusal on their own":

  test "joinSourceBundles: union of agreeing parts, in every order; a path with two texts stays apart":
    proc part(tx: string, files: openArray[(string, string)], prov = "p"): BundleOffer =
      var srcs = newJObject()
      for (p, t) in files: srcs[p] = %*{"content": t}
      let b = %*{"schema": 1, "provider": prov & tx, "sources": srcs,
                 "debug": {"corroboration": "single-distributor"}}
      BundleOffer(txHash: tx, bundleId: sourceBundleId(b), bundle: b)
    let offers = @[part("0x01", [("a", "A"), ("b", "B")]),
                   part("0x02", [("b", "B"), ("c", "C")]),
                   part("0x03", [("a", "A")])]
    var idx = @[0, 1, 2]
    var ids: seq[string]
    while true:
      var perm: seq[BundleOffer]
      for i in idx: perm.add offers[i]
      let j = joinSourceBundles(perm)
      check j.len == 3
      check j.allIt(it.bundleId == j[0].bundleId)
      check j[0].bundle["sources"].len == 3
      check toSeq(j[0].bundle["sources"].keys) == @["a", "b", "c"]
      check j.mapIt(it.txHash) == perm.mapIt(it.txHash)
      ids.add j[0].bundleId
      if not idx.nextPermutation(): break
    check ids.len == 6 and ids.allIt(it == ids[0])
    # The joined bundle is then the one choice, with no conflict.
    check chooseSourceBundle("cls", joinSourceBundles(offers)).conflicts.len == 0
    # An offer repeated under its own id (many transactions, one bundle) is compared
    # once and changes nothing: the same union, and every repeat gets it.
    # Each repeat is another transaction's, as in a capture.
    proc by(tx: string, o: BundleOffer): BundleOffer =
      BundleOffer(txHash: tx, bundleId: o.bundleId, bundle: o.bundle)
    let repeated = @[offers[0], by("0x04", offers[0]), offers[1],
                     by("0x05", offers[1]), offers[2]]
    let jr = joinSourceBundles(repeated)
    check jr.len == 5 and jr.allIt(it.bundleId == joinSourceBundles(offers)[0].bundleId)
    # …and a clash is still found when its two sides are each repeated.
    let (sideA, sideX) = (part("0x01", [("a", "A")]), part("0x02", [("a", "X")]))
    let clashRep = @[sideA, by("0x03", sideA), sideX, by("0x04", sideX)]
    check joinSourceBundles(clashRep).mapIt(it.bundleId).deduplicate.len == 2
    # Two DIFFERENT bundles of one transaction are both compared: what is remembered is
    # the bundle, never the transaction that offered it.
    let oneTxJoin = joinSourceBundles(@[by("0x09", offers[0]), by("0x09", offers[1])])
    check toSeq(oneTxJoin[0].bundle["sources"].keys) == @["a", "b", "c"]
    # A path with two texts: nothing joins, and the choice names the conflict.
    let clash = @[part("0x01", [("a", "A")]), part("0x02", [("a", "X"), ("c", "C")])]
    let jc = joinSourceBundles(clash)
    check jc[0].bundleId == clash[0].bundleId and jc[1].bundleId == clash[1].bundleId
    check chooseSourceBundle("cls", jc).conflicts.len == 1
    # Another member differing (the attestation): not joined either.
    var strong = part("0x02", [("c", "C")])
    strong.bundle["debug"]["corroboration"] = %"corroborated"
    strong.bundleId = sourceBundleId(strong.bundle)
    let js = joinSourceBundles(@[part("0x01", [("a", "A")]), strong])
    check js[0].bundle["sources"].len == 1 and js[1].bundle["sources"].len == 1

  test "conflictRefusal stays inside the printer's buffer, names the counts and points to the list":
    var many: seq[BundleConflict]
    for i in 0 ..< 60:
      many.add BundleConflict(codeHash: "0x" & ($i).align(64, '0'),
        chosenTx: "0x" & "a".repeat(64), chosenBundleId: "sha1:" & "1".repeat(40),
        otherTx: "0x" & "b".repeat(64), otherBundleId: "sha1:" & "2".repeat(40),
        otherTxHashes: @["0x" & "b".repeat(64)], differs: @["sources"])
    let msg = conflictRefusal("sui-mainnet", many)
    check msg.len > 0 and msg.len <= MaxRefusalBytes
    check msg.startsWith("chain 'sui-mainnet': 60 conflict(s)")
    check "60 class(es)" in msg
    check "First: class 0x" in msg
    check "more)." in msg
    check "whole list" in msg
    # One conflict fits whole, with nothing "more".
    let one = conflictRefusal("c", many[0 .. 0])
    check conflictLine(many[0]) in one and "more)" notin one

# ── ONE ADDRESS, TWO VERSIONS OF ITS CODE (a package upgraded in place) ────────────
#
# Sui upgrades its system packages in place: one address names other module texts
# after an upgrade, and the real Sui capture holds both texts of one module, from two
# checkpoints. The producer keys each package by the digest of its modules, so the two
# versions are two classes at one address. Here the second transaction ran another
# version of the class: its bundle and its artifact entry carry another class id, and
# one stepped file has another text. Nothing is joined or chosen between them: a fixed
# build accepts it, and each trace opens with its own text.
suite "one address, two versions of its code: two classes, each trace with its own text":

  test "two checkpoints, one path, two texts: both traces open, each with the text that ran":
    const Upgraded = "0x" & "ab".repeat(32)
    var path = ""
    let r = ingestTwoTx("versions", proc (d: string) =
      let pos = parseJson(readFile(d / "positions" / (TwoTxB & ".json")))
      for i in 0 ..< pos["pathId"].len:
        if pos["pathId"][i].kind == JInt:
          path = pos["paths"][pos["pathId"][i].getInt].getStr
          break
      let sp = d / "sources" / (TwoTxB & ".json")
      var doc = parseJson(readFile(sp))
      for b in doc["bundles"]:
        if b{"codeHash"}.getStr == TwoTxClass:
          b["codeHash"] = %Upgraded
          b["files"][path] = %(b["files"][path].getStr & "\n// the upgraded version\n")
      writeFile(sp, $doc)
      var snap = parseJson(readFile(d / "snapshot.json"))
      for t in snap["transactions"]:
        if t{"txHash"}.getStr != TwoTxB: continue
        for a in t["artifacts"]:
          if a{"contractClassId"}.getStr == TwoTxClass: a["contractClassId"] = %Upgraded
      writeFile(d / "snapshot.json", pretty(snap, 1)), bcpRefuse)
    defer: removeDir r.outDir
    if not r.ok: checkpoint(r.said)
    check r.ok
    check path.len > 0
    check r.conflicts.len == 0
    # Two classes, one bundle each, each pointer naming its own.
    let idOld = twoTxPointer(r.outDir)
    let pUp = r.outDir / sourcePointerPath(TwoTxChain, Upgraded)
    check fileExists(pUp)
    let idUp = (if fileExists(pUp): parseJson(readFile(pUp)){"sourceBundleId"}.getStr else: "")
    check idOld.len > 0 and idUp.len > 0 and idOld != idUp
    check twoTxManifestBundle(r.outDir, TwoTxA) == idOld
    var bNames = ""
    for p in walkDirRec(r.outDir / "t"):
      if p.extractFilename != "manifest.json": continue
      let m = parseJson(readFile(p))
      if m{"tx"}.getStr == TwoTxB: bNames = m{"sourceBundles"}{Upgraded}.getStr
    check bNames == idUp
    # Each bundle carries the text that ran.
    let oldObj = parseJson(readFile(r.outDir / sourceBundleObjectPath(TwoTxChain, TwoTxClass, idOld)))
    let upObj = parseJson(readFile(r.outDir / sourceBundleObjectPath(TwoTxChain, Upgraded, idUp)))
    check "the upgraded version" notin oldObj["sources"][path]["content"].getStr
    check "the upgraded version" in upObj["sources"][path]["content"].getStr
    # Both keep their positions.
    check positionsOutside(r.outDir, TwoTxA, idOld).positioned > 0
    let findings = twoTxFindings(r.outDir)
    if findings.len > 0: checkpoint(findings.join("\n"))
    check findings.len == 0
