# Real Aztec node answers (mainnet)

Public chain data, read on 2026-12-26 from a public Aztec mainnet node, unchanged:

- `103964-header.json`: the result of `node_getBlock [103964]`.
- `103964-with-tx.json`: the result of `node_getBlock [103964, {"includeTransactions": true}]`.

Block 103964 lists 5 transactions. The `transactionFee`s of its five `txEffects` sum exactly to the header's `totalFees`
(0xb878bf3e1c6e806b). `lib/block-answer.mjs` checks this to refuse a transaction list that is too short but not empty,
and `follower-finality-selftest.mjs` runs that check on this block: as answered, and with one transaction removed.
