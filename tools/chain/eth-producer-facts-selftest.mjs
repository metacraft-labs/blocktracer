#!/usr/bin/env node
//
// eth-producer-facts-selftest.mjs — the EVM instance set and each instance's identity,
// asserted.
//
//   node tools/chain/eth-producer-facts-selftest.mjs
//
// Recorder-EVM CXP-EVM-1's declared set is a CLOSED table, `EVM_INSTANCES` in
// `lib/eth-producer-facts.mjs`, and both EVM tools refuse an endpoint whose chain id is not
// in it. Chain-Support-Matrix.md §3.1 lists the set (Ethereum Mainnet, Ethereum Sepolia,
// Arbitrum Sepolia as of 2026-12-18) and says what a rollup instance must state that
// Ethereum does not. This suite holds the table to both, and every arm carries a control
// in the same run, so a table or a predicate that answered a constant fails one side.
//
// Offline and toolchain-free: it imports the facts module and reads two committed JSON
// files. No mocks: every value checked is the module's own.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { EVM_INSTANCES, evmInstanceFor } from './lib/eth-producer-facts.mjs';
import { DECLARED_CHAIN_KEYS, NOT_A_CHAIN } from './lib/yield.mjs';

// The assertion count this suite declares, which `refusal-selftest.mjs` cross-checks
// against the `chain-selftest` header. No host configurations, so the base is the total.
const BASE_ARMS = 9;

let passed = 0;
const arm = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const FINALITY_RULES = JSON.parse(read('./finality-rules.json')).rules.map((r) => r.id);

// The declared set, as Chain-Support-Matrix.md §3.1 lists it on 2026-12-18. A row added to
// the table without the spec moving (or the other way round) is a red here.
const DECLARED = ['1', '11155111', '421614'];
// The two L1 instances, whose 12,000 ms is the beacon chain's SECONDS_PER_SLOT — the one
// protocol-constant block time admitted, because a slot is a fixed clock (the facts
// module's `identity` comment says why). Every other instance states a measured figure.
const BEACON_L1S = ['1', '11155111'];
const BEACON_SLOT_MS = 12000;
// Nitro's sequencer emits at most one block per 250 ms, so 250 is a protocol figure too: a
// rollup row that stated exactly it would be quoting the floor, not measuring the spacing.
const NITRO_FLOOR_MS = 250;

/** The rows whose block time is a protocol constant without the spec admitting one. */
const protocolConstantBlockTimes = (instances) => Object.entries(instances)
  .filter(([id, i]) => (i.identity.blockTimeMs === BEACON_SLOT_MS && !BEACON_L1S.includes(id))
                       || i.identity.blockTimeMs === NITRO_FLOOR_MS)
  .map(([id]) => id);

arm('the declared set is exactly §3.1\'s three instances', () => {
  assert.deepEqual(Object.keys(EVM_INSTANCES).sort(), [...DECLARED].sort());
  assert.ok(Object.isFrozen(EVM_INSTANCES), 'the table is closed, not merely unextended');
});

arm('Arbitrum Sepolia resolves to its own row, with §4\'s `arb-sep` as its pinned key', () => {
  const arb = evmInstanceFor(421614);
  assert.ok(arb, 'chain id 421614 is a declared instance');
  assert.equal(arb.name, 'Arbitrum Sepolia');
  assert.equal(arb.slug, 'arbitrum-sepolia');
  assert.equal(arb.pinned, 'arb-sep');
  assert.deepEqual({ ...arb.identity, nativeCurrency: { ...arb.identity.nativeCurrency },
                     finality: { ...arb.identity.finality } },
                   { caip2: 'eip155:421614', name: 'Arbitrum Sepolia', family: 'evm',
                     nativeCurrency: { symbol: 'ETH', decimals: 18 },
                     blockTimeMs: arb.identity.blockTimeMs,
                     finality: { rule: 'settlement' } });
  // CONTROL: the number and the string spelling of the id are the same row, and the two
  // L1 rows are different rows — the lookup is by id, not a constant.
  assert.equal(evmInstanceFor('421614'), arb);
  assert.notEqual(evmInstanceFor(11155111), arb);
  assert.notEqual(evmInstanceFor(1), arb);
});

arm('control: an undeclared chain id is still refused, Arbitrum One included', () => {
  // 42161 is Arbitrum One, which §3.1 says is NOT in the set; 42170 is Nova; 10 is OP
  // Mainnet; 17000 is Holesky. The rest are ids a sloppy lookup would admit.
  for (const id of [42161, 42170, 10, 17000, 0, -1, 421613, '421614 ', '0x66eee',
                    'constructor', 'toString', '__proto__', 'hasOwnProperty', undefined, null]) {
    assert.equal(evmInstanceFor(id), null, `chain id ${String(id)} is refused`);
  }
});

arm('every row\'s identity is EVM, in ETH, and names its own chain id in CAIP-2', () => {
  for (const [id, i] of Object.entries(EVM_INSTANCES)) {
    assert.equal(i.identity.caip2, `eip155:${id}`, `row ${id}`);
    assert.equal(i.identity.family, 'evm', `row ${id}`);
    assert.deepEqual({ ...i.identity.nativeCurrency }, { symbol: 'ETH', decimals: 18 });
    assert.ok(Object.isFrozen(i) && Object.isFrozen(i.identity)
              && Object.isFrozen(i.identity.nativeCurrency) && Object.isFrozen(i.identity.finality),
              `row ${id} is frozen all the way down`);
  }
  // CONTROL: the CAIP-2 comparison is not vacuous — a row keyed by one id and naming
  // another would fail it.
  assert.notEqual(EVM_INSTANCES[421614].identity.caip2, `eip155:${11155111}`);
});

arm('finality is a member of the closed set: `settlement` on the rollup, `checkpoint` on the L1s', () => {
  for (const [id, i] of Object.entries(EVM_INSTANCES)) {
    assert.ok(FINALITY_RULES.includes(i.identity.finality.rule),
              `row ${id}'s rule ${i.identity.finality.rule} is in finality-rules.json`);
  }
  assert.equal(EVM_INSTANCES[421614].identity.finality.rule, 'settlement');
  for (const id of BEACON_L1S) assert.equal(EVM_INSTANCES[id].identity.finality.rule, 'checkpoint');
  // CONTROL: the set is not so wide that anything passes — a rule outside it is refused
  // by the same membership test.
  assert.ok(!FINALITY_RULES.includes('sequencer') && !FINALITY_RULES.includes(''));
});

arm('no row states a protocol-constant block time the spec does not admit', () => {
  assert.deepEqual(protocolConstantBlockTimes(EVM_INSTANCES), []);
  for (const id of BEACON_L1S) assert.equal(EVM_INSTANCES[id].identity.blockTimeMs, BEACON_SLOT_MS);
  const arb = EVM_INSTANCES[421614].identity.blockTimeMs;
  assert.ok(Number.isInteger(arb) && arb > NITRO_FLOOR_MS && arb < BEACON_SLOT_MS,
            `Arbitrum Sepolia's measured ${arb} ms lies above Nitro's floor and below a slot`);
  // CONTROL: the predicate fires on each planted defect — the rollup given a beacon slot,
  // the rollup given Nitro's floor — and stays quiet on an L1's slot.
  const plant = (ms) => ({ ...EVM_INSTANCES,
                           421614: { ...EVM_INSTANCES[421614],
                                     identity: { ...EVM_INSTANCES[421614].identity, blockTimeMs: ms } } });
  assert.deepEqual(protocolConstantBlockTimes(plant(BEACON_SLOT_MS)), ['421614']);
  assert.deepEqual(protocolConstantBlockTimes(plant(NITRO_FLOOR_MS)), ['421614']);
});

arm('slugs and pinned keys are each one chain, distinct, and declared to the yield method', () => {
  const rows = Object.values(EVM_INSTANCES);
  const slugs = rows.map((i) => i.slug);
  const pins = rows.map((i) => i.pinned);
  assert.equal(new Set(slugs).size, slugs.length, 'slugs are distinct');
  assert.equal(new Set(pins).size, pins.length, 'pinned keys are distinct');
  for (const t of [...slugs, ...pins]) assert.match(t, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  for (const p of pins) {
    assert.ok(DECLARED_CHAIN_KEYS.includes(p), `${p} is a declared chain key`);
    assert.ok(!NOT_A_CHAIN.includes(p), `${p} is not a family, VM or recorder token`);
  }
  // CONTROL: a key no producer declares is not in the set, so the inclusion is not vacuous.
  assert.ok(!DECLARED_CHAIN_KEYS.includes('arb1'));
});

arm('a declared instance with no pinned windows cannot file a yield reading', () => {
  // CXP-EVM-5 pins windows and an expectation BEFORE any reading. A row in this table is
  // not that pin: Arbitrum Sepolia was declared on 2026-12-18 with no `arb-sep` entry in
  // yield-method.json, and the reading tool must refuse it rather than read unpinned
  // windows. Asserted on the tool's own guard, so it holds before and after the pin lands.
  const src = read('./eth-yield-reading.mjs');
  const guard = /const pinned = method\.pinned\[pinnedKey\];\s*if \(!instance \|\| !pinned\) \{/;
  assert.match(src, guard);
  // The guard's two halves are reachable from this table: every pinned key names a row.
  const pinned = JSON.parse(read('./yield-method.json')).pinned;
  const rowKeys = Object.values(EVM_INSTANCES).map((i) => i.pinned);
  for (const id of BEACON_L1S) {
    assert.ok(Object.prototype.hasOwnProperty.call(pinned, EVM_INSTANCES[id].pinned),
              `the L1 row ${id} is pinned`);
  }
  // CONTROL: the guard pattern is false on the source with the `!pinned` half removed,
  // which is the one edit that would let an unpinned instance through.
  assert.doesNotMatch(src.replace('if (!instance || !pinned) {', 'if (!instance) {'), guard);
  assert.ok(rowKeys.includes('arb-sep'));
});

arm('both EVM tools gate on the table, so a refused id is refused before any capture', () => {
  const gate = /if \(!(?:evmInstanceFor\(chainId\)|instance)\) \{\s*throw refuse\(/;
  for (const f of ['./capture-eth-range.mjs', './produce-eth-snapshot.mjs']) {
    const src = read(f);
    assert.match(src, /evmInstanceFor\(chainId\)/, `${f} looks the chain id up`);
    assert.match(src, gate, `${f} refuses when the lookup is null`);
    // CONTROL: the same pattern is false on the source with the refusal removed.
    assert.doesNotMatch(src.replace(gate, 'if (false) { void ('), gate);
  }
});

if (passed !== BASE_ARMS) {
  console.error(`eth-producer-facts-selftest: ${passed} arm(s) ran and ${BASE_ARMS} are declared`);
  process.exit(1);
}
console.log(`eth-producer-facts-selftest: ${passed} passed`);
