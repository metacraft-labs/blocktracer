#!/usr/bin/env node
//
// solana-producer-selftest.mjs — the Solana producer's row facts and its committed inputs,
// asserted. Recorder-Solana CXP-SOL-3.
//
// Offline and toolchain-free: every arm reads the committed window under
// fixtures/chain-inputs/solana-mainnet/ and needs only node. Traced rows need the recorder
// and are exercised by `nix build .#sol-capture-tree` (tools/chain/nix/sol.nix). Every arm
// runs beside a control, so a function returning a constant fails one side.

import assert from 'node:assert/strict';
import { provenanceValueProblems } from './lib/provenance-scan.mjs';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PRESTATE_STRATEGY, VERIFICATION, addressHistoryFor, costVectorForRow, executionsForRow, payloadForRow, reachReasonFor, rolesForRow,
} from './lib/solana-producer-facts.mjs';
import { REFUSAL_REASON_IDS } from './lib/refusal.mjs';
import { CELLS, census } from './lib/solana-corpus-census.mjs';
import { readHistory, writeHistory } from './lib/solana-history-files.mjs';

// The assertion count this suite declares, which `refusal-selftest.mjs` cross-checks
// against its `ci.yml` step. No host configurations, so the base is the total.
const BASE_ARMS = 16;

let passed = 0;
const arm = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

const FIXTURE = new URL('../../fixtures/chain-inputs/solana-mainnet/459262600-459262602/',
  import.meta.url).pathname;
const rows = readdirSync(join(FIXTURE, 'blocks'))
  .flatMap((f) => JSON.parse(readFileSync(join(FIXTURE, 'blocks', f), 'utf8')).transactions);
const nonVote = rows.filter((t) => !t.vote);
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';

arm('the fee, compute units and cost units are three named entries, each the chain\'s figure', () => {
  const t = nonVote.find((x) => x.costUnits !== undefined && x.costUnits !== null);
  const v = costVectorForRow({ fee: t.fee, computeUnitsConsumed: t.computeUnitsConsumed, costUnits: t.costUnits });
  assert.deepEqual(v.map((e) => e.name), ['fee', 'computeUnits', 'costUnits']);
  assert.equal(v[0].used, String(t.fee));
  assert.equal(v[0].unit, 'lamport');
  assert.equal(v[1].used, String(t.computeUnitsConsumed));
  assert.notEqual(v[0].unit, v[1].unit);
  // Control: with no cost units stated, no third entry is invented.
  assert.equal(costVectorForRow({ fee: t.fee, computeUnitsConsumed: t.computeUnitsConsumed }).length, 2);
});

arm('the sender is the fee payer the message names, not a constant', () => {
  const [a, b] = nonVote.filter((x, i, all) => all.findIndex((y) => y.feePayer === x.feePayer) === i);
  assert.deepEqual(rolesForRow(a), [{ role: 'sender', address: a.feePayer }]);
  // Control: a different transaction's payer gives a different sender.
  assert.notEqual(rolesForRow(b)[0].address, rolesForRow(a)[0].address);
  assert.deepEqual(rolesForRow({}), []);
});

arm('the target is the first top-level program that is not ComputeBudget', () => {
  const withBudget = nonVote.find((x) => x.programs[0] === COMPUTE_BUDGET && x.programs.some((p) => p !== COMPUTE_BUDGET));
  assert.equal(payloadForRow(withBudget).target, withBudget.programs.find((p) => p !== COMPUTE_BUDGET));
  // Control: a transaction whose first program is not ComputeBudget targets that one.
  const plain = nonVote.find((x) => x.programs[0] !== COMPUTE_BUDGET);
  assert.equal(payloadForRow(plain).target, plain.programs[0]);
  assert.equal(payloadForRow(plain).selector, '');
});

arm('an untraced row states its reason on its one execution; a traced row leaves it unreasoned', () => {
  assert.deepEqual(executionsForRow('refused'), [{ selector: 'transaction', reason: 'refused' }]);
  assert.deepEqual(executionsForRow(null), [{ selector: 'transaction' }]);
});

arm('the committed inputs unpack to bundles matching the digest packed beside each', () => {
  const work = mkdtempSync(join(tmpdir(), 'sol-fixture-'));
  try {
    const tool = new URL('./sol-fixture.mjs', import.meta.url).pathname;
    execFileSync(process.execPath, [tool, 'unpack', '--fixture', FIXTURE, '--out', join(work, 'ok')]);
    assert.ok(readdirSync(join(work, 'ok', 'bundles')).length > 0);
    // Control: one byte of one stored object changed, and unpack refuses.
    const fx = join(work, 'fx');
    cpSync(FIXTURE, fx, { recursive: true });
    const obj = readdirSync(join(fx, 'objects'))[0];
    const p = join(fx, 'objects', obj);
    const o = JSON.parse(readFileSync(p, 'utf8'));
    if (Array.isArray(o)) o.push(null); else o.lamports = (o.lamports ?? 0) + 1;
    writeFileSync(p, JSON.stringify(o));
    assert.throws(() => execFileSync(process.execPath, [tool, 'unpack', '--fixture', fx, '--out', join(work, 'bad')],
      { stdio: 'pipe' }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

arm('the prestate token is `forward-capture`, and the contract\'s closed set holds it', () => {
  // Until 2026-10-22 this arm asserted the OPPOSITE — that the token was outside the set —
  // so that it would go red the day §1.4 gained the row and force this file and sol.nix's
  // place in produced-captures to be revisited. It went red that day and was turned round.
  const contract = JSON.parse(readFileSync(new URL('./snapshot-contract.json', import.meta.url), 'utf8'));
  assert.equal(PRESTATE_STRATEGY, 'forward-capture');
  assert.equal(contract.prestateStrategies.tokens.includes(PRESTATE_STRATEGY), true);
  // Control: the set is a closed set and not a free-text field — a token no §1.4 row
  // states is not in it.
  assert.equal(contract.prestateStrategies.tokens.includes('balances-only'), false);
});

arm('the floor reason names the capture start, and the verification sentence names the refusal', () => {
  // Both are optional contract members the reader publishes verbatim (§5.3). A node-limit
  // sentence would misstate a forward capture, and a policy without its refusal would
  // read as a promise every transaction is traced.
  const contract = JSON.parse(readFileSync(new URL('./snapshot-contract.json', import.meta.url), 'utf8'));
  const text = JSON.stringify(contract);
  assert.ok(text.includes('"reachReason"') && text.includes('"verification"'));
  assert.match(reachReasonFor(459262600, 459262600), /^this capture began reading account state at slot 459262600\b/);
  // A later published slice names where it publishes from AND where the capture began.
  const slice = reachReasonFor(459262600, 459262601);
  assert.match(slice, /publishes from slot 459262601\b.*began reading account state at slot 459262600\b/);
  assert.match(VERIFICATION, /refused, never guessed/);
});

arm('address history is the committed answer below the window, refusing what would misstate it', () => {
  // Spine need (f). The committed answer must pass as it stands, and each refusal bites.
  const answer = JSON.parse(readFileSync(join(FIXTURE, 'history', '459262601-459262601.json'), 'utf8'));
  const rowHashes = new Set(JSON.parse(readFileSync(join(FIXTURE, 'blocks', '459262601.json'), 'utf8'))
    .transactions.map((r) => r.signature));
  const paged = new Set(Object.keys(answer.addresses));
  const kept = addressHistoryFor(answer, rowHashes, paged, 459262601);
  assert.equal(kept.length, paged.size);
  assert.ok(kept.every((a) => a.entries.every((e) => e.blockNumber < 459262601)));
  const [addr] = [...paged];
  const one = (entries) => ({ addresses: { [addr]: { ...answer.addresses[addr], entries } } });
  const e0 = answer.addresses[addr].entries[0];
  assert.throws(() => addressHistoryFor(one([{ ...e0, blockNumber: 459262601 }]), rowHashes, paged, 459262601), /not below/);
  assert.throws(() => addressHistoryFor(one([{ ...e0, txHash: [...rowHashes][0] }]), rowHashes, paged, 459262601), /already a published row/);
  assert.throws(() => addressHistoryFor(one([{ ...e0, blockNumber: 5 }, e0]), rowHashes, paged, 459262601), /newest first/);
  // An address without a page gets no history: history never creates a page.
  assert.deepEqual(addressHistoryFor(one([e0]), rowHashes, new Set(), 459262601), []);
});


// ── the producer itself, over the committed window ──────────────────────────────────────
//
// Run with a STUB ct-print that fails loudly if invoked: the unpacked inputs carry replay
// bundles and no container, so every row the recorder traced arrives as
// `no-container-written` and the stub must never run. That keeps these two arms offline
// and node-only, and a producer that started reading a container here would turn them red
// rather than quietly needing a toolchain.
function produce(mutateResults, mutateBlocks, { mutateCapture, extraArgs = [], toolDir } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'sol-produce-'));
  // `toolDir`: a COPY of tools/chain to run instead (the terms table is pinned beside the module)
  const tool = (name) => (toolDir ? join(toolDir, name) : new URL(`./${name}`, import.meta.url).pathname);
  execFileSync(process.execPath, [tool('sol-fixture.mjs'), 'unpack', '--fixture', FIXTURE, '--out', join(work, 'cap')]);
  const stub = join(work, 'ct-print');
  writeFileSync(stub, '#!/bin/sh\necho "ct-print stub invoked" >&2\nexit 99\n', { mode: 0o755 });
  if (mutateResults) {
    const p = join(work, 'cap', 'results.jsonl');
    writeFileSync(p, mutateResults(readFileSync(p, 'utf8')));
  }
  if (mutateBlocks) {
    const p = join(work, 'cap', 'blocks.jsonl');
    writeFileSync(p, mutateBlocks(readFileSync(p, 'utf8')));
  }
  if (mutateCapture) {
    const p = join(work, 'cap', 'capture.json');
    writeFileSync(p, JSON.stringify(mutateCapture(JSON.parse(readFileSync(p, 'utf8')))));
  }
  try {
    execFileSync(process.execPath, [tool('produce-sol-snapshot.mjs'), '--capture', join(work, 'cap'),
      '--ct-print', stub, '--recorder-commit', 'c3ca118c312661ae51a68afcccaa49376fdc91dd',
      '--from', '459262600', '--to', '459262602', '--out', join(work, 'snap'),
      ...extraArgs.map((a) => (typeof a === 'function' ? a(work) : a))], { stdio: 'pipe' });
    return { ok: true, snapshot: JSON.parse(readFileSync(join(work, 'snap', 'snapshot.json'), 'utf8')),
             capture: JSON.parse(readFileSync(join(work, 'cap', 'capture.json'), 'utf8')) };
  } catch (e) {
    return { ok: false, stderr: String(e.stderr ?? '') + String(e.stdout ?? '') };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
const produced = produce(null);

arm('test_an_unchecked_trace_is_not_published: one `unchecked` verdict refuses the whole tree', () => {
  // CXP-SOL-3. The check is mandatory on Solana and the contract has no `unchecked` value,
  // so the producer refuses rather than publishing the trace or a reason it did not have.
  let flipped = 0;
  const refused = produce((text) => text.split('\n').map((l) => {
    if (flipped === 0 && l.includes('"status":"match"')) { flipped++; return l.replace('"status":"match"', '"status":"unchecked"'); }
    return l;
  }).join('\n'));
  assert.equal(flipped, 1);
  assert.equal(refused.ok, false);
  assert.match(refused.stderr, /unchecked/);
  assert.doesNotMatch(refused.stderr, /ct-print stub invoked/);
  // Control: the same capture with its `match` verdicts publishes, so the refusal is the verdict's.
  assert.equal(produced.ok, true, produced.stderr);
});

arm('test_a_mostly_refused_window_still_enumerates_completely: a row per transaction the chain lists', () => {
  // CXP-SOL-3. The window is mostly refused (no recorder here, no carried prestate for most),
  // and still every transaction of every slot's getBlock is a row with a reason. The count
  // is the CHAIN's — the committed block listings, votes included — never the tree's own.
  const chainCount = rows.length;
  const s = produced.snapshot;
  assert.ok(chainCount > 0);
  assert.equal(s.transactions.length, chainCount);
  assert.equal(s.counts.accountedFor, chainCount);
  const untraced = s.transactions.filter((t) => t.outcome !== 'replayed');
  assert.ok(untraced.length / chainCount > 0.9, `${untraced.length} of ${chainCount} untraced`);
  assert.ok(untraced.every((t) => REFUSAL_REASON_IDS.includes(t.refusalReason)),
    'every untraced row carries a reason from the closed set');
  assert.deepEqual(new Set(s.transactions.map((t) => t.txHash)), new Set(rows.map((t) => t.signature)));
  // Control: a capture that lost one transaction still produces a self-consistent tree
  // (its own tally closes), and the CHAIN's count is what exposes the shortfall.
  const short = produce(null, (text) => text.split('\n').map((l, i) => {
    if (i !== 0 || !l) return l;
    const b = JSON.parse(l);
    b.transactions = b.transactions.slice(1);
    return JSON.stringify(b);
  }).join('\n'));
  assert.equal(short.ok, true, short.stderr);
  assert.equal(short.snapshot.counts.accountedFor, short.snapshot.transactions.length);
  assert.equal(short.snapshot.transactions.length, chainCount - 1);
});

arm('a window\'s address history in parts reads back as the one answer, and a bad part set is refused', () => {
  // A wide window's history is over the 1024 KB file ceiling, so it is committed as parts.
  const committedHistory = JSON.parse(readFileSync(join(FIXTURE, 'history', '459262601-459262601.json'), 'utf8'));
  const work = mkdtempSync(join(tmpdir(), 'sol-history-'));
  try {
    const names = writeHistory(work, committedHistory, 200 * 1024);
    assert.ok(names.length > 1, `${names.length} part(s)`);
    for (const n of names) assert.ok(statSync(join(work, n)).size < 1024 * 1024, n);
    const back = readHistory(work, 459262601, 459262601);
    assert.deepEqual(back.addresses, committedHistory.addresses);
    assert.equal(back.rpc, committedHistory.rpc);
    // Refused: an address in two parts, and a part missing from the set.
    const p2 = join(work, names[1]);
    const doc = JSON.parse(readFileSync(p2, 'utf8'));
    const first = JSON.parse(readFileSync(join(work, names[0]), 'utf8'));
    const dup = Object.keys(first.addresses)[0];
    writeFileSync(p2, JSON.stringify({ ...doc, addresses: { ...doc.addresses, [dup]: first.addresses[dup] } }));
    assert.throws(() => readHistory(work, 459262601, 459262601), /also in an earlier part/);
    rmSync(p2);
    assert.throws(() => readHistory(work, 459262601, 459262601), /part file\(s\) are present/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

arm('test_an_unresolved_terms_answer_blocks_publication_not_ingestion', () => {
  // CXP-SOL-1, Chain-Support-Matrix.md §1.1. A capture that read accounts from a source
  // with no recorded terms is still a readable capture, but nothing derived from it is
  // published, and the refusal names the source.
  const PAID = 'https://paid-archive.invalid';
  const withPaid = (c) => ({ ...c, providers: { ...c.providers,
    accounts: [...c.providers.accounts, { url: PAID, perCall: 100, calls: 3, failed: 0 }] } });
  const refused = produce(null, null, { mutateCapture: withPaid });
  assert.equal(refused.ok, false);
  assert.match(refused.stderr, /terms-unresolved/);
  assert.ok(refused.stderr.includes(PAID), refused.stderr);
  assert.doesNotMatch(refused.stderr, /ct-print stub invoked/);
  // Control: the SAME capture publishes once that source's terms are recorded, so the
  // refusal is the terms' and not the capture's.
  const terms = JSON.parse(readFileSync(new URL('./sol-source-terms.json', import.meta.url), 'utf8'));
  // The table is PINNED: --source-terms naming any other file is refused, by name, before
  // anything is published.
  const elsewhere = produce(null, null, { mutateCapture: withPaid, extraArgs: ['--source-terms', (work) => {
    const p = join(work, 'terms.json');
    writeFileSync(p, JSON.stringify({ ...terms, sources: { ...terms.sources, [PAID]: 'selftest: terms permit republication' } }));
    return p;
  }] });
  assert.equal(elsewhere.ok, false);
  assert.match(elsewhere.stderr, /is not the committed terms table/);
  assert.doesNotMatch(elsewhere.stderr, /ct-print stub invoked/);
  // ...and naming the committed table itself is accepted (the flag is pinned, not removed)
  const committedPath = new URL('./sol-source-terms.json', import.meta.url).pathname;
  assert.equal(produce(null, null, { extraArgs: ['--source-terms', committedPath] }).ok, true);
  // Control: a COPY of the tool whose own committed table records the paid source publishes
  // the same capture, so the refusal above is the terms' and not the capture's.
  const copy = mkdtempSync(join(tmpdir(), 'sol-tools-'));
  cpSync(new URL('.', import.meta.url).pathname, copy, { recursive: true });
  writeFileSync(join(copy, 'sol-source-terms.json'),
    JSON.stringify({ ...terms, sources: { ...terms.sources, [PAID]: 'selftest: terms permit republication' } }));
  const allowed = produce(null, null, { mutateCapture: withPaid, toolDir: copy });
  rmSync(copy, { recursive: true, force: true });
  assert.equal(allowed.ok, true, allowed.stderr);
  assert.equal(allowed.snapshot.transactions.length, produced.snapshot.transactions.length);
  // the REAL producer output publishes no URL or host in provenance except the attributed
  // public data sources at their exact path (Data-Contract, snapshot.provenance)
  assert.ok(produced.snapshot.provenance.accountProviders.length > 0, 'the attribution is exercised');
  assert.deepEqual(provenanceValueProblems(produced.snapshot), []);
  // And the committed table holds exactly the sources the committed capture read.
  assert.deepEqual(Object.keys(terms.sources).sort(),
    // the blocks source is read from the CAPTURE: provenance no longer names the node (§4.9)
    [...new Set([produced.capture.providers?.blocks, ...produced.snapshot.provenance.accountProviders])].sort());
});

// ── the divergence corpus, per cell (CXP-SOL-4) ─────────────────────────────────────────
function pinnedBundles() {
  const work = mkdtempSync(join(tmpdir(), 'sol-census-'));
  try {
    execFileSync(process.execPath, [new URL('./sol-fixture.mjs', import.meta.url).pathname,
      'unpack', '--fixture', FIXTURE, '--out', join(work, 'cap')]);
    const dir = join(work, 'cap', 'bundles');
    return readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
const bundles = pinnedBundles();

arm('the committed corpus census is the census of the pinned bundles, every cell named', () => {
  const committed = JSON.parse(readFileSync(new URL('./measurements/sol-corpus-census.json', import.meta.url), 'utf8'));
  const fresh = census(bundles);
  const { _comment, ...stated } = committed;
  assert.deepEqual(stated, fresh, 'measurements/sol-corpus-census.json has drifted from the pinned bundles');
  // Every cell is present — the two era cells plus one per CELLS row — and an
  // uncovered one carries its reason rather than being dropped.
  assert.equal(fresh.cells.length, CELLS.length + 2);
  assert.equal(fresh.covered + fresh.uncovered, fresh.cells.length);
  assert.ok(fresh.cells.every((c) => c.covered > 0 || (typeof c.uncovered === 'string' && c.uncovered.length > 0)));
  assert.ok(fresh.uncovered > 0, 'the pinned corpus is known to leave cells uncovered; a census reporting none is wrong');
});

arm('a cell loses its coverage when the bundles that reach it are removed', () => {
  // Control: the census is computed from the bundles, not stated. Remove every bundle
  // that invokes a native program and that cell, covered above, reads uncovered.
  const cell = '4.4 builtin: a native program invoked';
  assert.ok(census(bundles).cells.find((c) => c.cell === cell).covered > 0);
  const NATIVE = 'NativeLoader1111111111111111111111111111111';
  const without = bundles.filter((b) => !b.accounts.some((a) => a.executable && a.owner === NATIVE
    && (b.transactions[0].meta.logMessages ?? []).some((l) => l.startsWith(`Program ${a.pubkey} invoke`))));
  assert.ok(without.length < bundles.length && without.length > 0);
  const after = census(without).cells.find((c) => c.cell === cell);
  assert.equal(after.covered, 0);
  assert.match(after.uncovered, /no pinned fixture/);
});
arm('a precompile is placed by the accounts the transaction carries, not by its logs', () => {
  // A precompile runs without writing an `invoke` log. A census that looked only at the
  // logs left a pinned Ed25519 transaction (recorder e97a9c8) out of this cell.
  const cell = '4.4 precompile: a signature-verify precompile invoked';
  const ED25519 = 'Ed25519SigVerify111111111111111111111111111';
  const base = bundles[0];
  assert.ok(!(base.transactions[0].meta.logMessages ?? []).some((l) => l.includes(ED25519)));
  const withIt = { ...base, accounts: [...base.accounts, { pubkey: ED25519, owner: 'NativeLoader1111111111111111111111111111111', executable: true, lamports: 1, data: '' }] };
  assert.equal(census([withIt]).cells.find((c) => c.cell === cell).covered, 1);
  // Control: the same bundle without that account reads uncovered.
  assert.equal(census([base]).cells.find((c) => c.cell === cell).covered, 0);
});

// ── the prestate route, per transaction (CXP-SOL-3) ─────────────────────────────────────
//
// Two sides, from two sources. The HELD side is not the producer's input: it is the pinned
// replay bundle, which exists only for a transaction the replay executed, and the account
// keys that transaction's own wire message names, decoded here independently of the
// producer. The LACKING side is the producer's input: the capture's results.jsonl, whose
// missingState lists the accounts it lacked (capture-sol-window.mjs writes that list from the
// same text as the reason). So for a lacking transaction the arm checks that the producer
// carries the capture's record through to the row unchanged; it cannot check the record
// against the wire, because the capture keeps no wire message for a transaction it did not
// replay.

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const base58 = (bytes) => {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0'));
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
  return s;
};
// Solana's compact-u16 ("shortvec") length prefix: 7 bits per byte, high bit = more.
// https://solana.com/docs/core/transactions#compact-array-format
const shortvec = (buf, at) => {
  let value = 0;
  for (let i = 0, shift = 0; ; i++, shift += 7) {
    const b = buf[at + i];
    if (b === undefined || i > 2) throw new Error(`malformed shortvec at byte ${at}`);
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [value, at + i + 1];
  }
};
/**
 * A transaction's wire bytes, split into its first signature and every account key it
 * names: the message's static keys, then the addresses its lookup tables loaded, which the
 * wire names only by table and the metadata states. Two layouts occur in the pinned bundles.
 *
 *   * Legacy and v0 (https://solana.com/docs/core/transactions): a shortvec of 64-byte
 *     signatures, then the message: a version prefix byte (high bit set) for v0, the
 *     three-byte header, and a shortvec of 32-byte keys.
 *   * A message that STARTS with the byte 0x81 (19 of the 60 pinned bundles): the version
 *     byte, the three-byte header, a 4-byte configuration mask, the 32-byte blockhash, a
 *     one-byte instruction count, a one-byte key count and the keys; the signatures come
 *     last, 64 bytes each, as many as the header's first byte requires. This layout was read
 *     off these bundles, not from a published document, so the arm checks every decode
 *     against three facts stated elsewhere: the signature, the fee payer, and the number of
 *     balances the metadata lists.
 *
 * Anything else is refused rather than guessed at.
 */
function decodeWire(tx) {
  const buf = Buffer.from(tx.wire, 'base64');
  let at;
  let count;
  let signature;
  if (buf[0] === 0x81) {
    const signers = buf[1];
    signature = base58(buf.subarray(buf.length - 64 * signers, buf.length - 64 * (signers - 1)));
    at = 1 + 3 + 4 + 32 + 1;
    count = buf[at];
    at += 1;
  } else if ((buf[0] & 0x80) === 0) {
    let signatures;
    [signatures, at] = shortvec(buf, 0);
    signature = base58(buf.subarray(at, at + 64));
    at += 64 * signatures;
    if (buf[at] & 0x80) {
      if (buf[at] !== 0x80) throw new Error(`${tx.signature}: message version byte ${buf[at]} is not v0`);
      at += 1;
    }
    at += 3;
    [count, at] = shortvec(buf, at);
  } else {
    throw new Error(`${tx.signature}: wire starts with byte ${buf[0]}, a layout this decoder does not know`);
  }
  if (!(count > 0) || at + 32 * count > buf.length) throw new Error(`${tx.signature}: wire too short for ${count} keys`);
  const keys = Array.from({ length: count }, (_, i) => base58(buf.subarray(at + 32 * i, at + 32 * (i + 1))));
  return { signature,
    keys: [...keys, ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])] };
}
const accountKeysNamedBy = (tx) => decodeWire(tx).keys;

/**
 * What is wrong with a snapshot's `prestate-unavailable` rows, against the capture's own
 * record of what it lacked (`missingState`, written beside each refusal) and the pinned
 * bundles of what it held. Empty when the rows are EXACTLY the transactions naming an
 * account the capture did not hold, each naming those accounts, and no held one is among them.
 */
function prestateRouteProblems(snapshot, resultsText, heldBundles) {
  const problems = [];
  const results = new Map(resultsText.split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .filter((r) => r.op === 'tx').map((r) => [r.signature, r]));
  const lacked = new Map([...results].filter(([, r]) => !r.executed && (r.missingState ?? []).length > 0));
  const rowsByHash = new Map(snapshot.transactions.map((t) => [t.txHash, t]));
  const flagged = new Set(snapshot.transactions.filter((t) => t.refusalReason === 'prestate-unavailable').map((t) => t.txHash));
  const held = new Map(heldBundles.map((b) => [b.transactions[0].signature, b]));
  for (const sig of lacked.keys()) {
    if (!flagged.has(sig)) problems.push(`${sig}: the capture lacked ${lacked.get(sig).missingState.length} account(s), and its row is ${rowsByHash.get(sig)?.refusalReason ?? rowsByHash.get(sig)?.outcome ?? 'absent'}`);
  }
  for (const sig of flagged) {
    const r = lacked.get(sig);
    if (!r) { problems.push(`${sig}: refused as prestate-unavailable, and the capture recorded no account it lacked`); continue; }
    const wanted = r.missingState.map((m) => m.k).sort();
    const named = (/\(([^()]*)\)\.$/.exec(rowsByHash.get(sig).reason ?? '')?.[1] ?? '').split(', ').filter(Boolean).sort();
    if (JSON.stringify(named) !== JSON.stringify(wanted)) problems.push(`${sig}: its reason names [${named}], and the capture lacked [${wanted}]`);
    const heldThere = held.has(sig) ? new Set(held.get(sig).accounts.map((a) => a.pubkey)) : new Set();
    const contradicted = wanted.filter((k) => heldThere.has(k) || r.missingState.find((m) => m.k === k).state === 'held');
    if (contradicted.length > 0) problems.push(`${sig}: refused for want of [${contradicted}], which the capture held`);
  }
  for (const [sig, b] of held) {
    if (flagged.has(sig)) problems.push(`${sig}: refused as prestate-unavailable, and the capture replayed it from a pinned bundle`);
    const have = new Set(b.accounts.map((a) => a.pubkey));
    const absent = accountKeysNamedBy(b.transactions[0]).filter((k) => !have.has(k));
    if (absent.length > 0) problems.push(`${sig}: its bundle does not hold [${absent}], which its message names`);
  }
  return problems;
}

arm('test_the_prestate_route_is_readable_per_transaction: the prestate-unavailable rows are exactly the transactions naming an account the capture did not hold', () => {
  const resultsText = readFileSync(join(FIXTURE, 'results.jsonl'), 'utf8');
  const s = produced.snapshot;
  // Every row is under the snapshot's one route.
  assert.equal(s.provenance.prestateStrategy, PRESTATE_STRATEGY);
  const listed = new Map(rows.map((t) => [t.signature, t]));
  // Every pinned bundle is one of this window's rows, so all of them are the held side.
  const inWindow = bundles;
  for (const b of inWindow) assert.ok(listed.has(b.transactions[0].signature), b.transactions[0].signature);
  const flagged = s.transactions.filter((t) => t.refusalReason === 'prestate-unavailable');
  // Not vacuous: the window has both kinds.
  assert.ok(flagged.length > 0 && inWindow.length > 0, `${flagged.length} refused, ${inWindow.length} held`);
  // The decoder reads the wire it is given, checked against facts stated elsewhere: the
  // signature it finds is the transaction's; its first key is the fee payer the block
  // listing states; it finds one key per balance the metadata lists and as many keys as the
  // listing counts; and the layout it chose agrees with the version the listing states
  // (0x81 for version 1, otherwise legacy or 0).
  for (const b of inWindow) {
    const tx = b.transactions[0];
    const row = listed.get(tx.signature);
    const { signature, keys } = decodeWire(tx);
    assert.equal(signature, tx.signature);
    assert.equal(keys[0], row.feePayer, tx.signature);
    assert.equal(keys.length, tx.meta.preBalances.length, tx.signature);
    assert.equal(keys.length, row.accounts, tx.signature);
    assert.equal(Buffer.from(tx.wire, 'base64')[0] === 0x81, String(row.version) === '1', tx.signature);
  }
  // Both layouts the window's bundles carry are exercised: legacy and 0x81. The window
  // replayed no v0 transaction, so the decoder's v0 branch and its loaded-address append
  // are not exercised here.
  const v1 = inWindow.filter((b) => Buffer.from(b.transactions[0].wire, 'base64')[0] === 0x81).length;
  assert.ok(v1 > 0 && v1 < inWindow.length, `${v1} of ${inWindow.length} in the 0x81 layout`);
  assert.deepEqual(prestateRouteProblems(s, resultsText, inWindow), []);

  // CONTROL: a transaction whose accounts the capture held is not refused for its prestate;
  // it reaches the trace step, which here stops only at the absent container (the stub
  // ct-print never runs). Its tracing is exercised by `nix build .#sol-capture-tree`.
  const heldTx = inWindow[0].transactions[0].signature;
  const heldRow = s.transactions.find((t) => t.txHash === heldTx);
  assert.equal(heldRow.refusalReason, 'no-container-written');
  assert.match(heldRow.reason, /verdict `match`/);

  // The check bites in each direction. (1) A HELD transaction reported as lacking one of
  // the accounts its own bundle holds.
  const heldKey = inWindow[0].accounts.find((a) => !a.executable).pubkey;
  const lie = (text) => text.split('\n').map((l) => {
    if (!l.includes(heldTx)) return l;
    const { verdict, trace, invocations, computeUnitsConsumed, fee, ...r } = JSON.parse(l);
    return JSON.stringify({ ...r, executed: false,
      reason: `prestate-unavailable: the replay holds no state for 1 account(s): ${heldKey}`,
      missingState: [{ k: heldKey, state: 'unseen', readAt: null }] });
  }).join('\n');
  const misheld = produce(lie);
  assert.equal(misheld.ok, true, misheld.stderr);
  assert.deepEqual(prestateRouteProblems(misheld.snapshot, lie(resultsText), inWindow),
    [`${heldTx}: refused for want of [${heldKey}], which the capture held`,
      `${heldTx}: refused as prestate-unavailable, and the capture replayed it from a pinned bundle`]);
  // (1b) The same held transaction reported as lacking an account its bundle does NOT hold
  // and its message does not name: only the bundle's existence contradicts the refusal.
  const strangerKey = '11111111111111111111111111111112';
  assert.ok(!inWindow[0].accounts.some((a) => a.pubkey === strangerKey) && !accountKeysNamedBy(inWindow[0].transactions[0]).includes(strangerKey));
  const lie2 = (text) => lie(text).split('\n').map((l) => (l.includes(heldTx) ? l.split(heldKey).join(strangerKey) : l)).join('\n');
  const misheld2 = produce(lie2);
  assert.equal(misheld2.ok, true, misheld2.stderr);
  assert.deepEqual(prestateRouteProblems(misheld2.snapshot, lie2(resultsText), inWindow),
    [`${heldTx}: refused as prestate-unavailable, and the capture replayed it from a pinned bundle`]);
  // (2) A transaction the capture lacked accounts for, refused for another reason.
  const lackedTx = flagged[0].txHash;
  const relabel = (text) => text.split('\n').map((l) => (l.includes(lackedTx)
    ? l.replace('"reason":"prestate-unavailable:', '"reason":"selftest-relabelled:') : l)).join('\n');
  const relabelled = produce(relabel);
  assert.equal(relabelled.ok, true, relabelled.stderr);
  const p2 = prestateRouteProblems(relabelled.snapshot, relabel(resultsText), inWindow);
  assert.equal(p2.length, 1, p2.join('\n'));
  assert.match(p2[0], new RegExp(`^${lackedTx}: the capture lacked \\d+ account\\(s\\), and its row is runtime-refused$`));
  // (3) A refusal whose reason names other accounts than the ones the capture lacked.
  const truncated = { ...s, transactions: s.transactions.map((t) => (t.txHash === lackedTx
    ? { ...t, reason: t.reason.replace(/\(([^,()]*), [^()]*\)\.$/, '($1).') } : t)) };
  assert.notEqual(truncated.transactions.find((t) => t.txHash === lackedTx).reason, flagged[0].reason);
  assert.match(prestateRouteProblems(truncated, resultsText, inWindow)[0], new RegExp(`^${lackedTx}: its reason names`));
});
if (passed !== BASE_ARMS) {
  console.error(`FAIL — ${passed} of ${BASE_ARMS} declared arm(s) ran`);
  process.exit(1);
}
console.log(`\nPASS — ${passed} arm(s)`);
