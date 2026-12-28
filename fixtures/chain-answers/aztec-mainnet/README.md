# Real Aztec node answers (mainnet)

Public chain data, read on 2026-12-26 from a public Aztec mainnet node, unchanged:

- `103964-header.json`: the result of `node_getBlock [103964]`.
- `103964-with-tx.json`: the result of `node_getBlock [103964, {"includeTransactions": true}]`.

Block 103964 lists 5 transactions. The `transactionFee`s of its five `txEffects` sum exactly to the header's `totalFees`
(0xb878bf3e1c6e806b). `lib/block-answer.mjs` checks this to refuse a transaction list that is too short but not empty,
and `follower-finality-selftest.mjs` runs that check on this block: as answered, and with one transaction removed.

`60301-witnesses.json`: state answers at block 60301, read on 2026-12-27, unchanged. They come from two public
mainnet nodes: the declared replay node (the header, and four witnesses with real roots and paths) and the second
node, which keeps only its last blocks of world state (its "pruned" error, `prunedError`). The four witnesses are:
- `publicData`: a slot's own leaf.
- `publicDataZeroValue`: slot 7, whose own leaf holds value 0.
- `nullifier`: a nullifier's own leaf.
- `lowNullifier`: the low leaf of a nullifier that is not yet in the tree.
- `publicDataTrueLowLeaf`: the low leaf of a slot that is not in the tree (its leaf's slot is smaller, and its next
  slot is larger).
- `noteHashAt107000`: block 107000's header, with the witness of the note hash its one transaction added, asked at
  that block. Blocks 60100-60310 add no note hash.

Each witness's path leads to its tree's root in `header`. `pruned-second-node-selftest.mjs` checks this, and also
that a changed value, path or header does not lead there.
