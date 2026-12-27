## One source bundle per class per run: which of the bundles a run's transactions
## offer for a class is published, and which differences between them are
## conflicts (Trace-Artifacts.md §2.1a, "One bundle per class").
##
## WHY THERE IS A CHOICE AT ALL. A class has one `/src/{chain}/{codeHash}/current.json`
## pointer, and the trace of every transaction that ran the class is addressed
## under the bundle that pointer names (`displayDecisionId` is an input of
## `traceArtifactId`). Several transactions of one run can carry a bundle for the
## same class, and their bundle objects need not be byte-identical: a capture
## states its provenance per transaction (an Aptos capture names the read
## version the module was fetched at), and a resolution can come out
## corroborated in one transaction and single-distributor in another when a
## distributor did not answer once. Publishing each transaction's bundle in turn
## moves the pointer under traces already addressed, so the run must settle ONE
## bundle per class before any trace is addressed.
##
## THE RULE, in order, and independent of the order of the transactions:
##
## 1. the stronger attestation wins: `corroborated` before `single-distributor`
##    before anything else (`attestationStrength`);
## 2. between equals, the bundle already published for the class wins, when it is
##    among those offered. A tick processes the old transactions again, so the
##    published bundle is offered whenever nothing changed; without this rule a new
##    transaction could change the choice, and every trace of the class would be
##    written and uploaded again under another address. A published bundle that is
##    not offered gets no preference;
## 3. then the smaller bundle id, which is a hash of the bundle's bytes.
##
## WHAT A CONFLICT IS. Two offered bundles that differ in anything but `provider`
## (the distributor's own words about where the files came from, which is
## provenance text and carries per-transaction detail). Files, language, or any
## member of the `debug` attestation differing is a conflict, named with the
## fields that differ, so that it can be counted and alarmed on. So is a class
## whose bundle one transaction admits and another withholds (its debug digest does
## not recompute there, say): every trace of the class is addressed under the one
## pointer, so the withholding transaction's trace is addressed under the admitted
## bundle while it shows none of its text (`withheldConflict`). Whether a
## conflict refuses the run is the caller's policy, not this module's: a fixed
## capture build refuses, and a follower tick publishes the chosen bundle and
## reports the conflict (`ingest.IngestConfig.bundleConflicts`).
##
## Kept apart from `ingest.nim` so the publisher of a live chain can call the same
## function across ticks. It reads no file and writes none.

import std/[algorithm, json, tables]

type
  BundleOffer* = object
    ## One transaction's bundle for a class, as it would be published.
    txHash*: string
    bundleId*: string    ## the id of `bundle`'s published bytes (`sha1:…` / `sha256:…`)
    bundle*: JsonNode    ## the published bundle object (`ingest.sourceBundleObject`)

  BundleConflict* = object
    ## A bundle offered for a class that differs from the chosen one in more than
    ## its provenance text.
    codeHash*: string
    chosenTx*, chosenBundleId*: string    ## the smallest txHash offering the chosen bundle
    otherTx*, otherBundleId*: string      ## the smallest txHash offering the other one
    otherTxHashes*: seq[string]           ## every transaction that offered the other one, sorted
    differs*: seq[string]                 ## the members that differ, e.g. `debug.corroboration`,
                                          ## or `withheld` when the other withheld the bundle
    withheldWhy*: string                  ## why `otherTx` withheld it; "" for a bundle offered

  BundleChoice* = object
    chosen*: int                          ## index into the offers; -1 when none was offered
    chosenTx*: string                     ## the smallest txHash offering the chosen bundle
    conflicts*: seq[BundleConflict]       ## sorted by `otherBundleId`

proc attestationStrength*(bundle: JsonNode): int =
  ## How strongly the bundle's attestation is corroborated: 2 for `corroborated`
  ## (two independent distributors served the same symbols and file map), 1 for
  ## `single-distributor`, 0 for any other or no statement.
  case bundle{"debug"}{"corroboration"}.getStr
  of "corroborated": 2
  of "single-distributor": 1
  else: 0

proc bundleDifferences*(a, b: JsonNode): seq[string] =
  ## The members in which two bundle objects differ, `provider` excepted, with each
  ## member of `debug` named on its own (`debug.<member>`). Sorted; empty when the
  ## two differ at most in their provenance text.
  var keys: seq[string]
  for o in [a, b]:
    if o != nil and o.kind == JObject:
      for k in o.keys:
        if k notin keys: keys.add k
  for k in keys:
    if k == "provider": continue
    let x = a{k}
    let y = b{k}
    if k == "debug" and x != nil and y != nil and x.kind == JObject and y.kind == JObject:
      var sub: seq[string]
      for o in [x, y]:
        for s in o.keys:
          if s notin sub: sub.add s
      for s in sub:
        if x{s} != y{s}: result.add "debug." & s
    elif x != y:
      result.add k
  result.sort()

proc chooseSourceBundle*(codeHash: string, offers: openArray[BundleOffer],
                         publishedBundleId = ""): BundleChoice =
  ## The bundle a run publishes for `codeHash` out of `offers`, by the rule in this
  ## module's header, and every conflict among the offers. `publishedBundleId` is
  ## the bundle the class's served pointer names ("" for none, or a withdrawal).
  ##
  ## The result depends on the SET of offers only: any order of `offers` gives the
  ## same choice and the same conflicts.
  result.chosen = -1
  for i, o in offers:
    if result.chosen < 0:
      result.chosen = i
      continue
    let c = offers[result.chosen]
    let so = attestationStrength(o.bundle)
    let sc = attestationStrength(c.bundle)
    if so != sc:
      if so > sc: result.chosen = i
      continue
    let po = publishedBundleId.len > 0 and o.bundleId == publishedBundleId
    let pc = publishedBundleId.len > 0 and c.bundleId == publishedBundleId
    if po != pc:
      if po: result.chosen = i
      continue
    if o.bundleId < c.bundleId: result.chosen = i
  if result.chosen < 0: return
  let chosen = offers[result.chosen]
  # The transaction named for each distinct bundle is the smallest that offers it,
  # so the names do not depend on the order either.
  var chosenTx = chosen.txHash
  var firstOf = initTable[string, int]()
  var txsOf = initTable[string, seq[string]]()
  for i, o in offers:
    if o.bundleId == chosen.bundleId:
      if o.txHash < chosenTx: chosenTx = o.txHash
      continue
    txsOf.mgetOrPut(o.bundleId, @[]).add o.txHash
    if o.bundleId notin firstOf or o.txHash < offers[firstOf[o.bundleId]].txHash:
      firstOf[o.bundleId] = i
  var others: seq[string]
  for id in firstOf.keys: others.add id
  others.sort()
  result.chosenTx = chosenTx
  for id in others:
    let o = offers[firstOf[id]]
    let d = bundleDifferences(chosen.bundle, o.bundle)
    if d.len == 0: continue
    result.conflicts.add BundleConflict(codeHash: codeHash, chosenTx: chosenTx,
      chosenBundleId: chosen.bundleId, otherTx: o.txHash, otherBundleId: id,
      otherTxHashes: sorted(txsOf[id]), differs: d)

proc withheldConflict*(choice: BundleChoice, codeHash: string,
                       offers: openArray[BundleOffer],
                       withheld: openArray[tuple[txHash, why: string]]): BundleConflict =
  ## The conflict between the bundle chosen for `codeHash` and the transactions that
  ## withheld their bundle for it (`withheld`, at least one), named by the smallest
  ## withholding txHash and its reason.
  doAssert choice.chosen >= 0 and withheld.len > 0
  var txs: seq[string]
  var first = 0
  for i, w in withheld:
    if w.txHash notin txs: txs.add w.txHash
    if w.txHash < withheld[first].txHash: first = i
  BundleConflict(codeHash: codeHash, chosenTx: choice.chosenTx,
    chosenBundleId: offers[choice.chosen].bundleId, otherTx: withheld[first].txHash,
    otherBundleId: "", otherTxHashes: sorted(txs), differs: @["withheld"],
    withheldWhy: withheld[first].why)

proc `%`*(c: BundleConflict): JsonNode =
  result = %*{"codeHash": c.codeHash, "chosenTx": c.chosenTx,
     "chosenBundleId": c.chosenBundleId, "otherTx": c.otherTx,
     "otherBundleId": c.otherBundleId, "otherTransactions": c.otherTxHashes.len,
     "differs": c.differs}
  if c.withheldWhy.len > 0: result["withheldWhy"] = %c.withheldWhy

proc conflictReport*(conflicts: openArray[BundleConflict], named = 5): JsonNode =
  ## The run report's `bundleConflicts` member, also when there are none:
  ## `classes` (how many classes have a conflict), `transactions` (how many distinct
  ## transactions offered a bundle that differs from their class's chosen one) and
  ## `named` (the first `named` conflicts, each with the members that differ).
  var classes = initTable[string, bool]()
  var txs = initTable[string, bool]()
  var list = newJArray()
  for c in conflicts:
    classes[c.codeHash] = true
    for t in c.otherTxHashes: txs[t] = true
    if list.len < named: list.add %c
  %*{"classes": classes.len, "transactions": txs.len, "named": list}
