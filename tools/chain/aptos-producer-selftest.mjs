#!/usr/bin/env node
// aptos-producer-selftest.mjs — the Aptos producer's facts and refusals, watched going red.
//
//   node tools/chain/aptos-producer-selftest.mjs
//
// Offline and toolchain-free: no network (§10's stub upstream is on loopback), no recorder,
// no `ct-print`, no aptos CLI.
// Everything is driven from literals shaped exactly as Aptos's REST API (`/v1/blocks/
// by_height/{h}?with_transactions=true`) and `aptos move replay` write them — field names
// and nesting copied from mainnet block 1,158,421,321 read on 2026-11-03. A row WITH a
// recording needs a container, which this repository refuses to commit, so those rows are
// exercised by `just aptos-capture` from the committed transcript; this suite covers what
// can be decided without one:
//
//   §1  the facts module: the declarations a reader must be told, the cost vector as the
//       chain's product in octas with the refund signed, roles (self-paid, sponsored) and
//       the payload
//   §2  the comparison a recorded row publishes: a clean replay, and the CLI's own
//       mismatch sentence read back into the one fact that differed
//   §3  the recording id the capture hands the recorder: a function of the transaction
//   §4  the producer end to end over a container-free window: rows carry their version,
//       the protocol's own transactions are system transactions and never rows, and a
//       broken window or a foreign recording is refused rather than published around
//   §5  the REST transcript: request keys, the tip mark, and a replay that serves what it
//       holds and misses — loudly — what it does not
//   §6  the floor's reason names the node's pruning, and the verification sentence names
//       what a mismatch becomes
//   §7  the source provider's offline parts: the package registry and source map read
//       from BCS, the compiler versions read from a module, the specification syntax it
//       may change and how, and what a row says for a verified and an unverified module;
//       registry names that are not plain path components refused with nothing written, and
//       the digest of the compiled (spec-blanked) text kept beside the published one, both
//       through `resolveSources` with the compiler stubbed; each manifest form refused by
//       name, each harmless one shown to leave the generated manifest unchanged; and
//       `resolveSources` refusing to run without an explicitly passed compiler. Compiling for
//       real needs the aptos CLI and runs in `just aptos-capture`
//   §8  the endpoint-horizon probe's offline parts (`aptos-horizon-probe.mjs`): its ladder,
//       the classification of an answer (a 410 is "pruned" only with the node's own code),
//       the bounded age search, and the comparison rule with its 5% tolerance — a rung
//       inside the window that stops being served fails by name, a boundary rung does not,
//       the archive has no boundary. The live reading is `just aptos-horizon`
//   §9  the yield windows' selection rule (`lib/aptos-windows.mjs`): the five targets from a
//       fixed head, the exact first-block search, the bracket a pin is held to, the window
//       census; then the committed pin in `yield-method.json` held to the committed
//       evidence (`measurements/aptos-yield-windows.json`), with a one-block shift as the
//       control, and the pin's expectation, which is undeclared rather than copied from
//       another chain's. The live reading is `node tools/chain/aptos-yield-windows.mjs`
//   §10 the fetch phase (`aptos-rest-transcript.mjs` record mode, `lib/aptos-fetch.mjs`)
//       against a STUB upstream on loopback (its header says why): the pacer's rate, a 429
//       retried after growing jittered waits, `retry-after`, 5xx counted apart, another 4xx
//       kept as an answer, the total-wait ceiling failing loudly, a restart served from the
//       cache, the module reads derived from the CLI's state keys (held to the committed
//       capture), the per-window progress file, and the disk floor
//   §11 the producer's own rebuild of a verified module (`lib/aptos-rebuild.mjs`), with the
//       rebuild and the container reader injected: the unmodified directory is accepted with
//       a rebuild record binding what is published; another module's source map, a
//       substituted source file, and either of those with a rewritten report and planted
//       records, are withheld with a reason and no record; a build that did not match, or
//       module bytes that are not the built ones, yield no record; no sandbox means no source.
//       Each accepted module's source map is a tree file the record names by path and SHA-256,
//       a withheld module has none, and the tree check refuses a map missing or changed.
//       A withheld module withholds only itself: its steps are published unpositioned while
//       the row's verified modules keep their positions and bundles; a row whose every
//       module is withheld publishes neither.
//       The deployed bytes are the transcript's read of the module at V−1: a `.mv` that differs
//       from it, or a read the transcript lacks, withholds the module. The tree check ties each
//       source bundle to the record of its own code hash, wants exactly one record per resolved
//       module and refuses a stray map; a transcript body name that is not a digest never
//       reaches the filesystem
//   §11r the same with the real aptos CLI in its bubblewrap sandbox (APTOS_BIN and
//       SUI_SANDBOX_BWRAP), COUNTED APART from the declared total and NOT MEASURED without
//       them; APTOS_SELFTEST_REQUIRE_REBUILD=1 makes their absence a failure
//

// Every arm that asserts a refusal or a distinction has a control beside it that takes
// the other branch, so the arm measures the rule and not the fixture
// (spec/Testing/Verification-Harness-Traps.md).

import { cpSync,
  copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CHAIN_SLUG, IDENTIFIER_ENCODING, IDENTITY, INSTRUCTION_SET, ORDERING, PRESTATE_STRATEGY,
  RECORDER, VERIFICATION, costVectorForRow, effectsFromReplay, payloadForRow, reachReasonFor,
  rolesForRow,
} from './lib/aptos-producer-facts.mjs';
import { derivedRecordingId } from './lib/aptos-rest.mjs';
import { ACQUISITION_FORMAT, REPLAY_MISMATCH, main as produce } from './produce-aptos-snapshot.mjs';
import {
  backoffDelay, bodyPath, createPacer, decodeBody, encodeBody, isTipDependent, requestKey, retryAfterMs,
  startTranscriptServer, storeBody, transcriptFetch,
} from './aptos-rest-transcript.mjs';
import { decodeStateKey, fetchWindow, loadedModules, stateVersionOf } from './lib/aptos-fetch.mjs';
import {
  artifactFromResolution, blankRange, compilationMetadata, compilerErrorLocations, decodePackageRegistry,
  decodeSourceMap, plainName, resolveSources, rewriteSpecStatement, inlineSpecStatements, specRegions,
  writeUnder,
} from './lib/aptos-source.mjs';
import {
  aptosSandbox, captureSources, chainModules, closureFromFile, placeRecords, rebuildRecord, sandboxedCompiler,
  sandboxedRebuild, sourceMapPath, verifyDebugArtifacts,
} from './lib/aptos-rebuild.mjs';
import { checkListings, transcriptModules } from './check-aptos-listings.mjs';
import { checkRebuildRecords } from './check-aptos-rebuild-records.mjs';
import { SANDBOX_FLAGS } from './lib/sandbox.mjs';
import { gzipSync } from 'node:zlib';
import {
  LADDER, TOLERANCE, classifyAnswer, compareReadings, searchBlockAtTime, validateLadder,
} from './aptos-horizon-probe.mjs';
import {
  BLOCKS_PER_WINDOW, FRACTIONS, RECENT_AGE_SECONDS, bracketsTarget, firstBlockAtOrAfter,
  targetTimesUs, transactionClass, windowCensus, windowFrom,
} from './lib/aptos-windows.mjs';

let asserted = 0;
let failed = 0;
const ck = (label, cond) => {
  asserted++;
  if (!cond) { failed++; console.error(`  FAIL  ${label}`); } else console.error(`  ok    ${label}`);
};
const test = (name) => console.error(`\n${name}`);
const sleepMs = (ms) => new Promise((ok) => setTimeout(ok, ms));

const A = `0x${'a'.repeat(64)}`;
const B = `0x${'b'.repeat(64)}`;
const h = (c) => `0x${c.repeat(64)}`;

/** A user transaction as the REST API publishes it inside a block. */
const userTx = ({ version, hash, sender = A, signature = { type: 'ed25519_signature' },
                  success = true, refund = '0', fn = '0x1::aptos_account::transfer' } = {}) => ({
  type: 'user_transaction', version: String(version), hash, success,
  vm_status: success ? 'Executed successfully' : 'Move abort',
  gas_used: '5414', gas_unit_price: '100', max_gas_amount: '20000',
  state_change_hash: h('5'), event_root_hash: h('6'),
  sender, signature,
  payload: { type: 'entry_function_payload', function: fn, type_arguments: [], arguments: [] },
  events: [{ type: '0x1::transaction_fee::FeeStatement',
             data: { storage_fee_refund_octas: refund, total_charge_gas_units: '5414' } }],
});
const sysTx = (type, version, hash) => ({ type, version: String(version), hash, success: true });

test('§1 the facts a reader must be told, stated rather than assumed');
{
  const contract = JSON.parse(readFileSync(new URL('./snapshot-contract.json', import.meta.url), 'utf8'));
  ck('the chain is Aptos mainnet under its CAIP-2 id, APT with 8 decimals, instantly final',
     CHAIN_SLUG === 'aptos-mainnet' && IDENTITY.caip2 === 'aptos:1'
     && IDENTITY.nativeCurrency.symbol === 'APT' && IDENTITY.nativeCurrency.decimals === 8
     && IDENTITY.finality.rule === 'instant' && IDENTITY.family === 'move');
  ck('the block time is the measured ~37 ms, a positive integer',
     Number.isInteger(IDENTITY.blockTimeMs) && IDENTITY.blockTimeMs === 37);
  ck('the format is the registered Aptos dialect of Move, not the bare family',
     INSTRUCTION_SET === 'aptos-move' && RECORDER.id === 'aptos-move');
  ck('the ordering is the ledger version, and the prestate strategy is in §1.4\'s closed set',
     ORDERING === 'globalVersion'
     && contract.prestateStrategies.tokens.includes(PRESTATE_STRATEGY)
     && PRESTATE_STRATEGY === 'version-addressed');
  ck('every identifier kind is hex', Object.values(IDENTIFIER_ENCODING).every((e) => e === 'hex'));

  const c = costVectorForRow(userTx({ version: 1, hash: h('1'), refund: '4400' }));
  ck('the fee is gas used × unit price, in octas, with its limit at that price',
     c[0].name === 'gas' && c[0].used === '541400' && c[0].limit === '2000000'
     && c[0].price === '100' && c[0].unit === 'octa' && c[0].token === 'APT');
  ck('the storage refund the chain\'s FeeStatement states is its own NEGATIVE entry',
     c[1].name === 'storageFeeRefund' && c[1].used === '-4400');
  const noEvent = { ...userTx({ version: 1, hash: h('1') }), events: [] };
  ck('CONTROL: no FeeStatement, or a zero refund, publishes a refund of 0 and no sign',
     costVectorForRow(noEvent)[1].used === '0'
     && costVectorForRow(userTx({ version: 1, hash: h('1'), refund: '0' }))[1].used === '0');
  ck('a fee larger than 2^53 octas is multiplied exactly, as integers',
     costVectorForRow({ gas_used: '9007199254740993', gas_unit_price: '3' })[0].used
       === '27021597764222979');

  const self = rolesForRow(userTx({ version: 1, hash: h('1') }));
  ck('a self-paid transaction names its sender, who is also the fee payer',
     JSON.stringify(self) === JSON.stringify([{ role: 'sender', address: A },
                                              { role: 'feePayer', address: A }]));
  const sponsored = rolesForRow(userTx({ version: 1, hash: h('1'),
    signature: { type: 'fee_payer_signature', fee_payer_address: B } }));
  ck('CONTROL: a fee-payer transaction names the sponsor as the fee payer, not the sender',
     JSON.stringify(sponsored) === JSON.stringify([{ role: 'sender', address: A },
       { role: 'sponsor', address: B }, { role: 'feePayer', address: B }]));

  const p = payloadForRow(userTx({ version: 1, hash: h('1'), fn: '0x75b4::scripts::swap' }));
  ck('an entry function is its selector, and its module address is the target',
     p.selector === '0x75b4::scripts::swap' && p.target === '0x75b4');
  ck('CONTROL: a script payload names its kind and no target',
     JSON.stringify(payloadForRow({ payload: { type: 'script_payload' } }))
       === JSON.stringify({ raw: '', selector: 'script_payload', target: '' }));
}

test('§2 the comparison a recorded row publishes');
{
  const tx = userTx({ version: 7881330395, hash: h('1') });
  const clean = effectsFromReplay(tx, null);
  ck('a clean replay matched all four facts the CLI compares',
     clean.reproduced === true && clean.matched === 4 && clean.mismatched === 0
     && clean.compared.join() === 'status,gasUsed,writeSetHash,eventRootHash');
  const gas = effectsFromReplay(tx, `${REPLAY_MISMATCH}: version:7881330395, gas_used:5415, `
    + 'expected:5414');
  ck('a gas mismatch is the one differing fact, with both readings',
     gas.reproduced === false && gas.mismatched === 1
     && gas.mismatches[0].field === 'gasUsed' && gas.mismatches[0].published === '5414'
     && gas.mismatches[0].replayed === '5415');
  ck('…and the facts before it matched, and the ones after it were NOT compared',
     gas.matched === 1 && gas.compared.join() === 'status,gasUsed');
  const status = effectsFromReplay(tx, `${REPLAY_MISMATCH}: version:7881330395, `
    + 'status:Keep(OutOfGas), auxiliary data:None, expected:Keep(Success)');
  ck('CONTROL: a status mismatch is the first fact, so nothing is reported matched',
     status.matched === 0 && status.mismatches[0].field === 'status'
     && status.mismatches[0].replayed === 'Keep(OutOfGas)');
}

test('§3 the recording id is a function of the transaction');
{
  const one = await derivedRecordingId(1793704220221, h('1'));
  const again = await derivedRecordingId(1793704220221, h('1'));
  ck('the same transaction derives the same id', one === again);
  ck('it is a UUIDv7 whose timestamp is the block\'s millisecond',
     /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(one)
     && one.replace(/-/g, '').slice(0, 12) === (1793704220221).toString(16).padStart(12, '0'));
  ck('CONTROL: another transaction in the same millisecond derives another id',
     one !== await derivedRecordingId(1793704220221, h('2')));
}

test('§4 the producer, end to end, over a container-free window');
{
  const dir = mkdtempSync(join(tmpdir(), 'aptos-producer-selftest-'));
  const block = (height, first, txs) => ({
    block_height: String(height), block_hash: h(String(height % 10)),
    block_timestamp: '1793704220221025', first_version: String(first),
    last_version: String(first + txs.length - 1), transactions: txs,
  });
  const b10 = block(10, 100, [sysTx('block_metadata_transaction', 100, h('a')),
    userTx({ version: 101, hash: h('b') }), userTx({ version: 102, hash: h('c') }),
    sysTx('block_epilogue_transaction', 103, h('d'))]);
  const b11 = block(11, 104, [sysTx('block_metadata_transaction', 104, h('e')),
    sysTx('block_epilogue_transaction', 105, h('f'))]);
  const acquisition = (blocks, { oldest = 5 } = {}) => ({
    format: ACQUISITION_FORMAT, endpoint: 'https://fullnode.example.invalid',
    fetchedAt: '2026-11-03T00:00:00Z', replayRuntime: 'aptos 9.9.9',
    ledger: { chainId: 1, ledgerVersion: '500', oldestLedgerVersion: '50', blockHeight: 20,
              oldestBlockHeight: oldest },
    window: { from: 10, to: 11 }, predecessor: { height: 9, hash: h('9') }, blocks,
  });
  const write = (name, obj) => { const p = join(dir, name); writeFileSync(p, JSON.stringify(obj)); return p; };
  const commit = '1'.repeat(40);
  const run = async (acq, extra = []) => {
    try {
      await produce(['--acquisition', acq, '--replay-root', join(dir, 'replay'),
                     '--recorder-commit', commit, '--out', join(dir, 'tree'), ...extra]);
      return null;
    } catch (e) { return e.message; }
  };
  const bigRec = join(dir, 'rec-101');
  mkdirSync(bigRec, { recursive: true });
  writeFileSync(join(bigRec, 'done.json'), JSON.stringify({ version: '101', hash: h('b'),
    outcome: 'too-large', refusal: 'TRACE-TOO-LARGE', recorderCommit: commit }));

  const good = write('good.json', acquisition([b10, b11]));
  const ok = await run(good, ['--rec', bigRec]);
  ck(`a whole window produces a tree — ${ok ?? 'no refusal'}`, ok === null);
  if (ok === null) {
    const snap = JSON.parse(readFileSync(join(dir, 'tree', 'snapshot.json'), 'utf8'));
    const by = Object.fromEntries(snap.transactions.map((t) => [t.txHash, t]));
    ck('the denominator is the USER transactions: two rows, the protocol\'s four are not rows',
       snap.transactions.length === 2 && snap.counts.transactions === 2
       && snap.counts.accountedFor === 2);
    ck('every row states its ledger version as a decimal string, and the tree says so',
       by[h('b')].version === '101' && by[h('c')].version === '102'
       && snap.provenance.ordering === 'globalVersion');
    ck('the protocol\'s transactions are each block\'s systemTransactions, disjoint from rows',
       JSON.stringify(snap.blocks.map((b) => b.systemTransactions))
         === JSON.stringify([[h('e'), h('f')], [h('a'), h('d')]])
       && snap.blocks[1].transactions.join() === [h('b'), h('c')].join());
    ck('a block with no user transaction is still a block, with an empty row list',
       snap.blocks[0].number === 11 && snap.blocks[0].transactions.length === 0);
    ck('blocks are newest first, each naming the block below it, the first its predecessor',
       JSON.stringify(snap.blocks.map((b) => [b.number, b.parentArchiveRoot]))
         === JSON.stringify([[11, b10.block_hash], [10, h('9')]]));
    ck('the floor is the node\'s oldest block, and its reason names that boundary',
       snap.window.replayableFrom === 5 && snap.provenance.reachReason.includes('height 5')
       && snap.provenance.reachReason.includes('versions from 50'));
    ck('a trace too large to record is refused as no-container-written',
       by[h('b')].outcome === 'refused' && by[h('b')].refusalReason === 'no-container-written'
       && by[h('b')].refusal === 'TRACE-TOO-LARGE');
    ck('CONTROL: the unattempted one is not-attempted, so the two are told apart',
       by[h('c')].outcome === 'not-attempted' && by[h('c')].refusalReason === 'not-attempted');
  }
  const gap = write('gap.json', acquisition([b10, { ...b11, block_height: '12' }]));
  ck('a window that skips a block is refused', /skips from block 10 to 12/.test(await run(gap) ?? ''));
  const torn = write('torn.json', acquisition([b10, { ...b11, first_version: '105' }]));
  ck('a window whose versions are not contiguous is refused',
     /not contiguous/.test(await run(torn) ?? ''));
  const pruned = write('pruned.json', acquisition([b10, b11], { oldest: 11 }));
  ck('a window below the node\'s retention boundary is refused',
     /retention boundary/.test(await run(pruned) ?? ''));
  const foreign = join(dir, 'rec-foreign');
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, 'done.json'), JSON.stringify({ version: '102', hash: h('c'),
    outcome: 'too-large', refusal: 'TRACE-TOO-LARGE', recorderCommit: '2'.repeat(40) }));
  ck('a recording another recorder build made is refused',
     /was recorded by 2{40}/.test(await run(good, ['--rec', foreign]) ?? ''));
  const wrongHash = join(dir, 'rec-wrong');
  mkdirSync(wrongHash, { recursive: true });
  writeFileSync(join(wrongHash, 'done.json'), JSON.stringify({ version: '102', hash: h('9'),
    outcome: 'too-large', refusal: 'TRACE-TOO-LARGE', recorderCommit: commit }));
  ck('a recording whose hash is not the chain\'s for that version is refused',
     /the chain names it/.test(await run(good, ['--rec', wrongHash]) ?? ''));
  rmSync(dir, { recursive: true, force: true });
}

test('§5 the REST transcript');
{
  const k = (o) => requestKey({ method: 'GET', path: '/v1/x', ...o }).key;
  ck('one path asked in JSON and in BCS is two requests',
     k({ accept: 'application/json' }) !== k({ accept: 'application/x-bcs' }));
  ck('two raw state reads with different keys in the body are two requests',
     requestKey({ method: 'POST', path: '/v1/experimental/state_values/raw', body: Buffer.from('a') }).key
       !== requestKey({ method: 'POST', path: '/v1/experimental/state_values/raw', body: Buffer.from('b') }).key);
  ck('CONTROL: the same request is the same key', k({ accept: 'a' }) === k({ accept: 'a' }));
  ck('ledger info asks about the tip; a block by height does not',
     isTipDependent('/v1') && isTipDependent('/v1/') && !isTipDependent('/v1/blocks/by_height/1'));
  ck('a body survives the compression it is stored under, byte for byte',
     decodeBody(encodeBody(Buffer.from([0, 1, 2, 255]))).equals(Buffer.from([0, 1, 2, 255])));

  const dir = mkdtempSync(join(tmpdir(), 'aptos-transcript-selftest-'));
  const answer = Buffer.from('{"chain_id":1}');
  let upstreamCalls = 0;
  const fakeUpstream = async () => {
    upstreamCalls++;
    return new Response(answer, { status: 200, headers: { 'content-type': 'application/json',
                                                           'x-aptos-chain-id': '1' } });
  };
  const rec = await startTranscriptServer({ mode: 'record', dir, upstream: 'http://upstream.invalid',
                                            fetchImpl: fakeUpstream, pacing: false });
  await (await fetch(`${rec.url}/v1`, { headers: { accept: 'application/json' } })).text();
  await rec.close();
  const rep = await startTranscriptServer({ mode: 'replay', dir });
  const hit = await fetch(`${rep.url}/v1`, { headers: { accept: 'application/json' } });
  const hitBody = Buffer.from(await hit.arrayBuffer());
  ck('replay serves what was recorded, status, chain header and body',
     hit.status === 200 && hit.headers.get('x-aptos-chain-id') === '1' && hitBody.equals(answer));
  const miss = await fetch(`${rep.url}/v1/blocks/by_height/7`, { headers: { accept: 'application/json' } });
  await miss.text();
  const { misses } = await rep.close();
  ck('CONTROL: a request the transcript does not hold is a counted MISS, never the network',
     miss.status === 599 && misses === 1 && upstreamCalls === 1);
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  ck('the manifest lists the call and marks the tip query',
     manifest.calls === 1 && manifest.tipDependent === 1);
  rmSync(dir, { recursive: true, force: true });
}

test('§6 the sentences the chain page quotes');
{
  const r = reachReasonFor(1133277834, '7735809893');
  ck('the floor\'s reason names the node\'s pruning and both boundaries',
     r.includes('prunes') && r.includes('1133277834') && r.includes('7735809893')
     && r.includes('410'));
  ck('the verification sentence says a mismatch is published as divergent',
     VERIFICATION.includes('aptos move replay') && VERIFICATION.includes('divergent'));
}

test('§7 the source provider, offline');
{
  // BCS, written by hand: what the REST API answers for `0x1::code::PackageRegistry`.
  const uleb = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return Buffer.from(o); };
  const str = (t) => Buffer.concat([uleb(Buffer.byteLength(t)), Buffer.from(t)]);
  const bytes = (b) => Buffer.concat([uleb(b.length), b]);
  const vec = (xs) => Buffer.concat([uleb(xs.length), ...xs]);
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
  const source = gzipSync(Buffer.from('module 0x5::m { }\n'));
  const registry = Buffer.concat([vec([Buffer.concat([
    str('AptosTrading'), Buffer.from([1]), u64(9), str('1388A0EB'), bytes(gzipSync(Buffer.from('[package]'))),
    vec([Buffer.concat([str('m'), bytes(source), bytes(Buffer.alloc(0)), vec([])]),
         Buffer.concat([str('n'), bytes(Buffer.alloc(0)), bytes(Buffer.alloc(0)), vec([])])]),
    vec([Buffer.concat([Buffer.alloc(31), Buffer.from([1]), str('AptosFramework')])]),
    vec([]),
  ])])]);
  const reg = decodePackageRegistry(registry);
  const pkg = reg.packages[0];
  ck('a package registry reads back: name, upgrade, a module\'s source, an empty one, its deps',
     pkg.name === 'AptosTrading' && pkg.upgradeNumber === '9' && pkg.modules[0].source.equals(source)
     && pkg.modules[1].source.length === 0 && pkg.deps[0].account === `${'0'.repeat(63)}1`
     && pkg.deps[0].packageName === 'AptosFramework');
  let refused = null;
  try { decodePackageRegistry(Buffer.concat([registry, Buffer.from([0])])); } catch (e) { refused = e.message; }
  ck('CONTROL: a registry with a byte left over is refused, not read', /trailing/.test(refused ?? ''));

  // A source map: one function, two pcs, the second in another file (inlined code).
  const loc = (fill, a, b) => Buffer.concat([Buffer.alloc(32, fill), u32(a), u32(b)]);
  const sm = Buffer.concat([loc(1, 0, 40), Buffer.from([1]), Buffer.alloc(32), str('m'), vec([]),
    vec([Buffer.concat([u16(0), loc(1, 20, 23), vec([]), vec([Buffer.concat([str('x'), loc(1, 24, 25)])]),
      vec([]), vec([]), vec([Buffer.concat([u16(0), loc(1, 30, 35)]), Buffer.concat([u16(3), loc(2, 4, 6)])]),
      Buffer.from([0])])]), vec([])]);
  const map = decodeSourceMap(sm);
  const fn = map.functionMap[0][1];
  ck('a source map reads back: the function, its parameter, and each pc\'s file and range',
     map.moduleName[1] === 'm' && fn.parameters[0][0] === 'x' && fn.codeMap.length === 2
     && fn.codeMap[1][0] === 3 && fn.codeMap[1][1].fileHash === '02'.repeat(32)
     && fn.codeMap[0][1].start === 30);

  // A module header carries the Aptos format flag in its version word's top byte.
  const meta = Buffer.concat([str('compilation_metadata'), bytes(Buffer.concat([Buffer.from([0]), str('2.0'), str('2.4')]))]);
  const mv = Buffer.concat([Buffer.from([0xa1, 0x1c, 0xeb, 0x0b]), u32(0x0a00000a), Buffer.alloc(9), meta]);
  const cm = compilationMetadata(mv);
  ck('a module names the compiler and language versions it was built with, and bytecode v10',
     cm.compilerVersion === '2.0' && cm.languageVersion === '2.4' && cm.bytecodeVersion === 10);
  ck('CONTROL: bytes that are not a module name nothing',
     compilationMetadata(Buffer.from('not a module')).bytecodeVersion === null);

  // Specifications: what may be changed, measured on text shaped like the framework's.
  const text = Buffer.from([
    'module 0x1::m {',
    '    fun f(x: u64, v: vector<u64>): u64 {',
    '        let s = b"spec {";            // spec { in a comment',
    '        while (x > 0) { x = x - 1 } spec {',
    '            invariant spec_ok(x, v) && forall i in 0..x: v[i] > 0;',
    '        };',
    '        x',
    '    }',
    '    spec f { pragma opaque; } proof { split x == 0; }',
    '    spec native fun spec_ok(x: u64, v: vector<u64>): bool;',
    '}', ''].join('\n'));
  const regions = specRegions(text);
  ck('three spec constructs: an inline block (interior only), an item with its proof, a native spec fun',
     regions.length === 3 && regions[0].kind === 'inline' && regions[1].kind === 'item'
     && text.subarray(regions[1].start, regions[1].end).toString().endsWith('split x == 0; }')
     && text.subarray(regions[2].start, regions[2].end).toString().endsWith(': bool;'));
  const stmt = inlineSpecStatements(text, regions[0])[0];
  const rewritten = rewriteSpecStatement(text, stmt);
  const after = rewritten.subarray(stmt.start, stmt.end).toString();
  ck('a rejected inline statement is rewritten over the locals it names, at its own length',
     rewritten.length === text.length && /^invariant x==x && v==v *;$/.test(after.replace(/ +;$/, ' ;').replace(/\s+$/, ''))
     && !after.includes('i==i') && rewritten.toString().split('\n').length === text.toString().split('\n').length);
  ck('CONTROL: a statement with no room for its locals is not rewritten',
     rewriteSpecStatement(Buffer.from('invariant f(abc, defg);'), { start: 0, end: 23 }) === null);
  const out = ['warning: unused', '   ┌─ a/sources/w.move:1:1', 'error: no function named `spec_ok`',
    '   ┌─ /x/a/sources/m.move:5:23', 'error[E01]: unexpected', '   ┌─ b.move:7:2'].join('\n');
  const errs = compilerErrorLocations(out);
  ck('the compiler\'s ERRORS are located, and its warnings are not',
     errs.length === 2 && errs[0].file === '/x/a/sources/m.move' && errs[0].line === 5
     && errs[0].column === 23 && errs[1].file === 'b.move');

  // What a row says.
  const ok = artifactFromResolution({ address: h('1'), module: 'coin', codeHash: h('c'),
    outcome: 'verified', package: 'AptosFramework', upgradeNumber: '57',
    build: { compiler: 'aptos', compilerVersion: '2.0', languageVersion: '2.4',
             bytecodeVersion: 10, profile: 'framework-release', specificationsChanged: 3 } }, '99');
  ck('a verified module is resolved, by the chain itself, as an exact match',
     ok.resolved === true && ok.corroboration === 'the chain itself' && ok.contractClassId === h('c')
     && ok.reason.startsWith('Verified, exact match') && ok.reason.includes('ledger version 99'));
  const bad = artifactFromResolution({ address: h('1'), module: 'coin', codeHash: h('c'),
    outcome: 'bytecode-mismatch', reason: 'no build profile reproduces the bytes' }, '99');
  ck('CONTROL: a module whose source compiles to other bytes is not resolved, and says so',
     bad.resolved === false && bad.origin === null && bad.reason.includes('discarded')
     && bad.reason.includes('disassembly'));
  const none = artifactFromResolution({ address: h('2'), module: 'perp', codeHash: h('d'),
    outcome: 'source-not-published', reason: 'published without source' }, '99');
  ck('…and one published without source says no source was published',
     none.resolved === false && none.reason.includes('no source was published'));

  // ── NAMES THAT BECOME PATHS, AND THE COMPILED TEXT'S DIGEST ─────────────────────────
  // `resolveSources` end to end over a registry written here in BCS, with the compiler
  // STUBBED (`runCompiler`): the arms ask what is laid out on disk and what the report says,
  // which is the shipping code's work; the stub stands only for the CLI, which §11r and
  // `just aptos-capture` run for real. Everything is written under one scratch root, so an
  // escape is visible as a file beside the two directories the resolver may write.
  {
    const ACC = 'a'.repeat(64);
    const MV = Buffer.from('the bytes the chain held for m');
    const pkgBytes = ({ name, manifestName = name, manifest, modules, deps = [] }) => Buffer.concat([
      str(name), Buffer.from([1]), u64(1), str('D1GEST'),
      bytes(gzipSync(Buffer.from(manifest ?? `[package]\nname = "${manifestName}"\nversion = "1.0.0"\n`))),
      vec(modules.map(([n, t]) => Buffer.concat([str(n), bytes(gzipSync(Buffer.from(t))), bytes(Buffer.alloc(0)), vec([])]))),
      vec(deps.map((d) => Buffer.concat([Buffer.from(ACC, 'hex'), str(d)]))),
      vec([]),
    ]);
    const scratch = mkdtempSync(join(tmpdir(), 'aptos-names-selftest-'));
    const base = join(scratch, 'root');
    const replayDir = join(base, 'replay');
    const work = join(base, 'work');
    let compiles = 0;
    const failing = async () => { compiles++; const e = new Error('stub compile failed'); e.stdout = ''; e.stderr = 'error: stub'; throw e; };
    const resolveWith = async (pkgs, runCompiler = failing) => {
      rmSync(base, { recursive: true, force: true });
      mkdirSync(join(replayDir, `0x${ACC}`, 'bytecode'), { recursive: true });
      writeFileSync(join(replayDir, `0x${ACC}`, 'bytecode', 'm.mv'), MV);
      compiles = 0;
      const reg = Buffer.concat([vec(pkgs.map(pkgBytes))]);
      const report = await resolveSources({ replayDir, version: '101', base: 'http://registry.invalid',
        aptos: '/nonexistent/aptos', work, cache: new Map(), runCompiler,
        fetchImpl: async () => new Response(reg, { status: 200 }) });
      return report.modules.find((x) => x.module === 'm');
    };
    // Nothing but `replay/` and `work/` under the root, nothing at all beside the root, and
    // nothing in `work/` (the refused package is never laid out).
    const contained = () => readdirSync(base).every((x) => x === 'replay' || x === 'work')
      && readdirSync(scratch).join() === 'root'
      && (!existsSync(work) || readdirSync(work, { recursive: true }).length === 0);
    const refusedName = async (pkgs) => {
      let m;
      try { m = await resolveWith(pkgs); } catch { return false; }
      return m?.outcome === 'unsafe-name' && /^the package is refused: /.test(m.reason) && compiles === 0 && contained();
    };
    const OWN = ['m', 'module 0xaaaa::m {\n    fun f(): u64 { 1 }\n}\n'];
    const badPackages = ['x/../../../escape-pkg', '..', '.hidden', 'a\u0000b', 'a\\b', '', 'p'.repeat(129)];
    const pkgResults = [];
    for (const name of badPackages) pkgResults.push(await refusedName([{ name, modules: [OWN] }]));
    ck(`a package name with a separator, "..", a leading dot, NUL, a backslash, empty or over-long is refused, nothing written (${pkgResults.join()})`,
       pkgResults.every(Boolean) && !existsSync(join(base, 'escape-pkg')));
    ck('a manifest naming its package "../evil" is refused, nothing written',
       await refusedName([{ name: 'Pkg', manifestName: '../evil', modules: [OWN] }]));
    ck('a module named "x/../../../../escape-mod" beside the entered one is refused, nothing written',
       await refusedName([{ name: 'Pkg', modules: [OWN, ['x/../../../../escape-mod', 'module 0xaaaa::e {}\n']] }])
       && !existsSync(join(scratch, 'escape-mod.move')) && !existsSync(join(base, 'escape-mod.move')));
    ck('a dependency named "x/../../../escape-dep" (a package of that name in the registry) is refused, nothing written',
       await refusedName([{ name: 'Pkg', modules: [OWN], deps: ['x/../../../escape-dep'] },
                          { name: 'x/../../../escape-dep', modules: [['d', 'module 0xaaaa::d {}\n']] }])
       && !existsSync(join(base, 'escape-dep')));
    // Every other TOML spelling of the package's name is refused, not read past: the compiler
    // reads each of them and makes a directory of the name.
    const spellings = {
      'a single-quoted value': "[package]\nname = '../../../x'\nversion = '1.0.0'\n",
      'an inline package table': 'package = { name = "../../x", version = "1.0.0" }\n',
      'a quoted key': '[package]\n"name" = "../x"\nversion = "1.0.0"\n',
      'a dotted key': 'package.name = "../x"\npackage.version = "1.0.0"\n',
      'a multi-line string': '[package]\nname = """\n../x"""\nversion = "1.0.0"\n',
    };
    for (const [how, manifest] of Object.entries(spellings)) {
      ck(`a manifest naming its package by ${how} is refused, nothing written`,
         await refusedName([{ name: 'Pkg', manifest, modules: [OWN] }]));
    }
    const plain = await resolveWith([{ name: 'Pkg-1.x_y', manifestName: 'ChosenOnChain', modules: [OWN], deps: ['Dep'] },
                                     { name: 'Dep', modules: [['d', 'module 0xaaaa::d {}\n']] }]);
    const laid = existsSync(work) ? readdirSync(work, { recursive: true }).map(String) : [];
    ck(`CONTROL: plain names are laid out under the workspace and compiled (${plain?.outcome}, ${compiles} compile(s))`,
       plain?.outcome === 'compile-failed' && compiles >= 1 && plainName('Pkg-1.x_y') && plainName('m')
       && laid.some((x) => x.endsWith('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-Pkg-1.x_y/sources/m.move'))
       && readdirSync(base).every((x) => x === 'replay' || x === 'work'));
    const tomlOf = laid.find((x) => x.endsWith('-Pkg-1.x_y/Move.toml'));
    const workspaceToml = tomlOf ? readFileSync(join(work, tomlOf), 'utf8') : '';
    ck('the workspace manifest names the package by the registry\'s validated name, never the manifest\'s own',
       /^name = "Pkg-1\.x_y"$/m.test(workspaceToml) && !workspaceToml.includes('ChosenOnChain'));
    // The write guard itself: a path out of its root as spelled, or through a symbolic link.
    rmSync(base, { recursive: true, force: true });
    mkdirSync(join(base, 'inside'), { recursive: true });
    mkdirSync(join(scratch, 'outside'), { recursive: true });
    symlinkSync(join(scratch, 'outside'), join(base, 'inside', 'link'));
    symlinkSync(join(scratch, 'outside', 'target.move'), join(base, 'inside', 'planted.move'));
    const refusesWrite = (p) => { try { writeUnder(join(base, 'inside'), p, 'x'); return false; } catch (e) { return /refused to write/.test(e.message); } };
    ck('a write out of its root by "..", through a symbolic link leading out, or onto a planted link is refused, and nothing lands outside',
       refusesWrite(join(base, 'inside', '..', 'escaped-dir', 'x.move')) && refusesWrite(join(base, 'inside', 'link', 'escaped'))
       && refusesWrite(join(base, 'inside', 'planted.move'))
       && !existsSync(join(base, 'escaped-dir')) && readdirSync(join(scratch, 'outside')).length === 0);
    ck('a write through a symbolically linked intermediate directory is refused before any directory is made',
       refusesWrite(join(base, 'inside', 'link', 'newdir', 'x.move'))
       && !existsSync(join(scratch, 'outside', 'newdir')) && readdirSync(join(scratch, 'outside')).length === 0);
    writeUnder(join(base, 'inside'), join(base, 'inside', 'a', 'b.move'), 'kept');
    ck('CONTROL: a write under its root lands where it was asked',
       readFileSync(join(base, 'inside', 'a', 'b.move'), 'utf8') === 'kept');

    // THE WORKSPACE MANIFEST IS GENERATED. No dependency the chain's manifest spells, in any
    // spelling, reaches it: only the closure the resolver found, at its own directories.
    // (The write-guard arms above left `outside/` beside the root; `contained` wants none.)
    rmSync(join(scratch, 'outside'), { recursive: true, force: true });
    const DEP_OK = ['d', 'module 0xaaaa::d {}\n'];
    const tomlFor = async (manifest) => {
      const m = await resolveWith([{ name: 'Pkg', manifest, modules: [OWN], deps: ['Dep'] },
                                   { name: 'Dep', modules: [DEP_OK] }]);
      const f = existsSync(work) ? readdirSync(work, { recursive: true }).map(String).find((x) => x.endsWith('-Pkg/Move.toml')) : null;
      return { m, toml: f ? readFileSync(join(work, f), 'utf8') : null };
    };
    const onlyClosure = (t) => t !== null
      && t.slice(t.indexOf('[dependencies]')).trim().split('\n').slice(1).join('\n')
        === `"Dep" = { local = "../0x${ACC}-Dep" }`
      && !/git|github|\.\.\/\.\.\/|evil|subdir|rev/.test(t);
    const depSpellings = {
      'a [dependencies.X] sub-table with a git source': '[package]\nname = "Pkg"\nversion = "1.0.0"\n\n[dependencies.Evil]\ngit = "https://github.example.invalid/evil.git"\nrev = "main"\nsubdir = "x"\n',
      'an inline dependencies table': '[package]\nname = "Pkg"\nversion = "1.0.0"\ndependencies = { Evil = { local = "../../evil" } }\n',
      'a local path out of the workspace': '[package]\nname = "Pkg"\nversion = "1.0.0"\n\n[dependencies]\nEvil = { local = "../../evil" }\n',
      'a git dependency': '[package]\nname = "Pkg"\nversion = "1.0.0"\n\n[dependencies]\nEvil = { git = "https://github.example.invalid/evil.git", rev = "main" }\n',
    };
    for (const [how, manifest] of Object.entries(depSpellings)) {
      const { m, toml } = await tomlFor(manifest);
      ck(`${how} never reaches the workspace manifest: its dependencies are the closure's alone (${m?.outcome})`,
         m?.outcome === 'compile-failed' && onlyClosure(toml));
    }
    ck('a manifest naming an address that is not an identifier ("../a") is refused, nothing written',
       await refusedName([{ name: 'Pkg', manifest: '[package]\nname = "Pkg"\nversion = "1.0.0"\n[addresses]\n"../a" = "0x1"\n', modules: [OWN] }]));
    ck('a manifest giving an address a value that is not a hex address is refused, nothing written',
       await refusedName([{ name: 'Pkg', manifest: '[package]\nname = "Pkg"\nversion = "1.0.0"\n[addresses]\npkg = "../../x"\n', modules: [OWN] }]));
    const ctl = await tomlFor('[package]\nname = "Pkg"\nversion = "1.2.3"\nauthors = []\n\n[addresses]\nstd = "0x1"\npkg = "_"\n\n[dependencies]\nDep = { local = "../dep" }\n');
    ck('CONTROL: the generated manifest carries the package, its version, its addresses (the placeholder assigned) and the closure\'s dependency',
       ctl.m?.outcome === 'compile-failed' && ctl.toml === ['[package]', 'name = "Pkg"', 'version = "1.2.3"', '', '[addresses]',
         'std = "0x1"', `pkg = "0x${ACC}"`, '', '[dependencies]', `"Dep" = { local = "../0x${ACC}-Dep" }`, ''].join('\n'));

    // MORE MANIFEST FORMS, each held on its own. A REFUSED form names its package by a plain
    // value wherever it can, so the only rule that can refuse it is the one the case names.
    const NAME_OK = 'name = "Pkg"\nversion = "1.0.0"\n';
    const refusedForms = {
      '[package] defined twice': '[package]\nversion = "1.0.0"\n[package]\nname = "Pkg"\n',
      'name defined twice': '[package]\nname = "Pkg"\nname = "Pkg"\nversion = "1.0.0"\n',
      'a \\u-escaped name': '[package]\nname = "P\\u006bg"\nversion = "1.0.0"\n',
      'a quoted header ["package"]': `["package"]\n${NAME_OK}`,
      'a lookalike slash U+2215 in the name': '[package]\nname = "a\u2215b"\nversion = "1.0.0"\n',
      'a lookalike slash U+FF0F in the name': '[package]\nname = "a\uff0fb"\nversion = "1.0.0"\n',
      'a lookalike slash U+2044 in the name': '[package]\nname = "a\u2044b"\nversion = "1.0.0"\n',
      'the name "." alone': '[package]\nname = "."\nversion = "1.0.0"\n',
      'the name ".." alone': '[package]\nname = ".."\nversion = "1.0.0"\n',
      'a name with a trailing space': '[package]\nname = "Pkg "\nversion = "1.0.0"\n',
      'a name with a trailing tab': '[package]\nname = "Pkg\t"\nversion = "1.0.0"\n',
      'a name with a NUL': '[package]\nname = "Pk\u0000g"\nversion = "1.0.0"\n',
      'a literal multi-line name': "[package]\nname = '''Pkg'''\nversion = \"1.0.0\"\n",
      'a single-quoted literal name': "[package]\nname = 'Pkg'\nversion = \"1.0.0\"\n",
      'an address name that is not an identifier (9lives)': `[package]\n${NAME_OK}[addresses]\n9lives = "0x1"\n`,
      'an address value carrying a header after a newline': `[package]\n${NAME_OK}[addresses]\npkg = "0x1\\n[dependencies]\\nEvil = { local = \\"/etc\\" }"\n`,
      'an address value carrying a closing quote': `[package]\n${NAME_OK}[addresses]\npkg = "0x1\\" # x"\n`,
      'an inline-table address value': `[package]\n${NAME_OK}[addresses]\npkg = { local = "0x1" }\n`,
      'an addresses key that is not a table': `addresses = "0x1"\n[package]\n${NAME_OK}`,
    };
    for (const [how, manifest] of Object.entries(refusedForms)) {
      ck(`refused, nothing written: ${how}`, await refusedName([{ name: 'Pkg', manifest, modules: [OWN] }]));
    }
    // An ACCEPTED form is harmless: the workspace manifest generated from it is the one a plain
    // manifest gives, and nothing it spells (a dependency, a path, a git source) reaches it.
    const generated = (version = '1.0.0', addresses = []) => ['[package]', 'name = "Pkg"', `version = "${version}"`, '',
      '[addresses]', ...addresses, '', '[dependencies]', `"Dep" = { local = "../0x${ACC}-Dep" }`, ''].join('\n');
    const acceptedForms = [
      ['a [ package ] header with spaces', `[ package ]\n${NAME_OK}`],
      ['CRLF line endings', '[package]\r\nname = "Pkg"\r\nversion = "1.0.0"\r\n\r\n[addresses]\r\nstd = "0x1"\r\n',
       generated('1.0.0', ['std = "0x1"'])],
      ['the name not the first key', '[package]\nversion = "1.0.0"\nauthors = []\nname = "Pkg"\n'],
      ['the name after a [package.x] sub-table', '[package.x]\ny = 1\n\n[package]\nname = "Pkg"\nversion = "1.0.0"\n'],
      ['the "_" placeholder and hex addresses', `[package]\n${NAME_OK}[addresses]\n_own = "_"\nstd = "0x1"\nBig = "0x${'F'.repeat(64)}"\n`,
       generated('1.0.0', [`_own = "0x${ACC}"`, 'std = "0x1"', `Big = "0x${'F'.repeat(64)}"`])],
      ['a [dependencies.X] sub-table with local = "/etc"', `[package]\n${NAME_OK}\n[dependencies.Evil]\nlocal = "/etc"\n`],
      ['a git dependency with subdir = "../.."', `[package]\n${NAME_OK}\n[dependencies]\nEvil = { git = "https://github.example.invalid/evil.git", rev = "main", subdir = "../.." }\n`],
      ['a [dev-dependencies] entry pointing at /etc', `[package]\n${NAME_OK}\n[dev-dependencies]\nEvil = { local = "/etc" }\n`],
      ['a version carrying a TOML injection (falls back to 0.0.0)',
       '[package]\nname = "Pkg"\nversion = "1.0.0\\"\\n[dependencies]\\nEvil = { local = \\"/etc\\" }"\n', generated('0.0.0')],
    ];
    for (const [how, manifest, want = generated()] of acceptedForms) {
      const { m, toml } = await tomlFor(manifest);
      ck(`accepted, the generated manifest unchanged by it: ${how} (${m?.outcome})`,
         m?.outcome === 'compile-failed' && toml === want && !/etc|Evil|git|subdir|\.\.\/\.\./.test(toml));
    }

    // THE LIVE CAPTURE COMPILES ONLY IN THE SANDBOX. Without one it compiles nothing and
    // resolves no source; with one, every compile is started as bubblewrap.
    rmSync(base, { recursive: true, force: true });
    mkdirSync(join(replayDir, `0x${ACC}`, 'bytecode'), { recursive: true });
    writeFileSync(join(replayDir, `0x${ACC}`, 'bytecode', 'm.mv'), MV);
    let asked = 0;
    const regOnce = Buffer.concat([vec([pkgBytes({ name: 'Pkg', modules: [OWN] })])]);
    const capArgs = { replayDir, version: '101', base: 'http://registry.invalid', work, cache: new Map(),
                      fetchImpl: async () => { asked++; return new Response(regOnce, { status: 200 }); } };
    const noBox = await captureSources({ isolation: { refusal: 'no bubblewrap here' }, ...capArgs });
    ck('the live capture without a sandbox resolves no source and compiles nothing: no report, nothing written',
       /cannot be sandboxed \(no bubblewrap here\)/.test(noBox.refusal ?? '') && noBox.report === undefined
       && !existsSync(join(replayDir, 'sources.json')) && !existsSync(work) && asked === 0);
    const started = [];
    const boxed = await captureSources({
      isolation: { kind: 'bwrap', bwrap: '/nonexistent/bwrap', closure: ['/nix/store/x-aptos'], executable: '/nix/store/x-aptos/bin/aptos' },
      runImpl: async (file, args) => { started.push({ file, args }); return { code: 1, stdout: '', stderr: 'error: stub' }; },
      ...capArgs });
    ck(`CONTROL: with a sandbox, every compile of the live capture is started as bubblewrap around the CLI (${started.length})`,
       boxed.report?.modules[0]?.outcome === 'compile-failed' && started.length >= 1
       && started.every((x) => x.file === '/nonexistent/bwrap' && x.args.slice(x.args.indexOf('--') + 1, x.args.indexOf('--') + 4).join(' ')
         === '/nix/store/x-aptos/bin/aptos move compile'));
    const captureCode = readFileSync(new URL('./capture-aptos-range.mjs', import.meta.url), 'utf8')
      .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    ck('the live capture resolves source through captureSources and names no unsandboxed compiler',
       /await captureSources\(\{/.test(captureCode) && !/resolveSources|defaultCompiler|runCompiler/.test(captureCode));

    // NO COMPILER, NO RESOLUTION. `resolveSources` has no default runner: called without one
    // it throws before it reads a registry or writes a file; the control passes one.
    const noCompiler = async (extra) => {
      rmSync(base, { recursive: true, force: true });
      mkdirSync(join(replayDir, `0x${ACC}`, 'bytecode'), { recursive: true });
      writeFileSync(join(replayDir, `0x${ACC}`, 'bytecode', 'm.mv'), MV);
      asked = 0;
      compiles = 0;
      try {
        await resolveSources({ ...capArgs, cache: new Map(), aptos: '/nonexistent/aptos', ...extra });
        return null;
      } catch (e) { return e; }
    };
    const unrun = await noCompiler({});
    const unrunUndef = await noCompiler({ runCompiler: undefined });
    const onlyMv = () => readdirSync(base, { recursive: true }).map(String).sort().join()
      === ['replay', `replay/0x${ACC}`, `replay/0x${ACC}/bytecode`, `replay/0x${ACC}/bytecode/m.mv`].join();
    ck(`resolveSources without a compiler throws, reads no registry and writes nothing (${unrun?.message ?? 'no error'})`,
       /without a compiler/.test(unrun?.message ?? '') && /without a compiler/.test(unrunUndef?.message ?? '')
       && asked === 0 && !existsSync(work) && !existsSync(join(replayDir, 'sources.json')) && onlyMv());
    const withOne = await noCompiler({ runCompiler: failing });
    ck('CONTROL: the same call with a compiler passed reads the registry, compiles and writes its report',
       withOne === null && asked >= 1 && compiles >= 1 && existsSync(join(replayDir, 'sources.json')));

    // THE COMPILED TEXT: a top-level spec item naming an unpublished spec fun is rejected by the
    // (stub) compiler, blanked, and compiled; the module verifies, the published text is what
    // the replay directory holds, and the report gives the compiled text's SHA-256 beside it.
    const published = 'module 0xaaaa::m {\n    fun f(): u64 { 1 }\n    spec f { ensures result == spec_ghost(); }\n}\n';
    const shaHex = (b) => createHash('sha256').update(b).digest('hex');
    const region = specRegions(Buffer.from(published)).find((r) => r.kind === 'item');
    const blanked = blankRange(Buffer.from(published), region.start, region.end);
    const locAt = (hex, a, b2) => Buffer.concat([Buffer.from(hex, 'hex'), u32(a), u32(b2)]);
    const compiler = async ({ args }) => {
      compiles++;
      const pkgDir = args[args.indexOf('--package-dir') + 1];
      const out = args[args.indexOf('--output-dir') + 1];
      const srcPath = join(pkgDir, 'sources', 'm.move');
      const text = readFileSync(srcPath);
      if (text.includes('spec_ghost')) {
        const e = new Error('stub compile failed');
        e.stdout = '';
        e.stderr = `error: no function named \`spec_ghost\`\n   ┌─ ${srcPath}:3:5\n`;
        throw e;
      }
      const h = shaHex(text);
      const smap = Buffer.concat([locAt(h, 0, 20), Buffer.from([1]), Buffer.from(ACC, 'hex'), str('m'), vec([]),
        vec([Buffer.concat([u16(0), locAt(h, 23, 41), vec([]), vec([]), vec([]), vec([]),
          vec([Buffer.concat([u16(0), locAt(h, 38, 39)])]), Buffer.from([0])])]), vec([])]);
      mkdirSync(join(out, 'build', 'Pkg', 'bytecode_modules'), { recursive: true });
      mkdirSync(join(out, 'build', 'Pkg', 'source_maps'), { recursive: true });
      writeFileSync(join(out, 'build', 'Pkg', 'bytecode_modules', 'm.mv'), MV);
      writeFileSync(join(out, 'build', 'Pkg', 'source_maps', 'm.mvsm'), smap);
      return { stdout: '', stderr: '' };
    };
    const vm = await resolveWith([{ name: 'Pkg', modules: [['m', published]] }], compiler);
    const rel = `0x${ACC}/source/m.move`;
    ck(`a blanked file: the report gives the compiled text's SHA-256 beside the published one, which the directory holds (${vm?.outcome})`,
       vm?.outcome === 'verified' && vm.build.specificationsChanged === 1
       && readFileSync(join(replayDir, rel), 'utf8') === published
       && JSON.stringify(vm.compiledFiles) === JSON.stringify({ [rel]: shaHex(blanked) })
       && shaHex(blanked) !== shaHex(Buffer.from(published)));
    const recd = rebuildRecord({ d: vm, files: { [rel]: shaHex(Buffer.from(published)) }, mapSha: '0'.repeat(64),
                                 deployed: shaHex(MV), toolchain: { name: 'aptos', version: 'stub' } });
    const plainRec = rebuildRecord({ d: { ...vm, compiledFiles: { [rel]: shaHex(blanked), 'other/x.move': 'f'.repeat(64) } },
                                     files: {}, mapSha: '0'.repeat(64), deployed: shaHex(MV) });
    ck('…and the record carries it as sourceDigest.compiled for the files it binds, and nothing for a file it does not',
       recd.sourceDigest.files[rel] === shaHex(Buffer.from(published))
       && JSON.stringify(recd.sourceDigest.compiled) === JSON.stringify({ [rel]: shaHex(blanked) })
       && JSON.stringify(plainRec.sourceDigest.compiled) === '{}');
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('§8 the endpoint-horizon probe, offline');
{
  // The ladder.
  ck('the ladder is usable: unique names, ages strictly older, one fixed rung near genesis',
     validateLadder(LADDER).length === 0 && LADDER.at(-1).version === 1_000_000);
  const badLadder = validateLadder([{ name: '1d', ageSeconds: 86400 }, { name: '1d', ageSeconds: 3600 },
                                    { name: 'g', version: 0 }]);
  ck('CONTROL: a ladder with a repeated name, an age out of order and a version 0 is refused, naming each',
     badLadder.length === 3);

  // The answers. The 410 body is mainnet's own, read on 2026-12-18.
  const pruned410 = JSON.stringify({ error_code: 'version_pruned',
    message: 'Ledger version(1000000) has been pruned', oldest_ledger_version: '8407625310',
    oldest_block_height: '1236123481', archival_endpoint: 'https://archive.mainnet.aptoslabs.com/v1' });
  ck('a 200 is served', classifyAnswer(200, '{"type":"0x1::account::Account"}').outcome === 'served');
  const p = classifyAnswer(410, pruned410);
  ck('a 410 version_pruned is pruned, with the node\'s oldest version and the archive it names',
     p.outcome === 'pruned' && p.oldestLedgerVersion === '8407625310'
     && p.archivalEndpoint === 'https://archive.mainnet.aptoslabs.com/v1');
  ck('a 410 block_pruned is pruned', classifyAnswer(410, '{"error_code":"block_pruned"}').outcome === 'pruned');
  ck('CONTROL: a 410 without the node\'s pruning code is an error, never a pruned verdict',
     classifyAnswer(410, '<html>gone</html>').outcome === 'error'
     && classifyAnswer(410, '{"error_code":"something_else"}').outcome === 'error');
  ck('a 404 version_not_found is absent (what the control must be answered)',
     classifyAnswer(404, '{"error_code":"version_not_found"}').outcome === 'absent');
  ck('CONTROL: a 429 is an error, so a rate limit is never read as a verdict',
     classifyAnswer(429, '{"error_code":"rate_limited"}').outcome === 'error');

  // The age search, over a synthetic chain whose block rate quadruples at height 5e8 —
  // interpolation alone is wrong across the knee, so the bound and the bisection step are
  // what is exercised. The chain is a function, not a mock of a server: the search takes a
  // header reader, and this is one.
  const tsAt = (hgt) => (hgt <= 5e8 ? hgt * 1e6 : 5e8 * 1e6 + (hgt - 5e8) * 0.25e6);
  let reads = 0;
  const hdr = async (hgt) => { reads++; return { height: hgt, timestampUs: tsAt(hgt), version: hgt * 3 }; };
  const lo = { height: 1, timestampUs: tsAt(1), version: 3 };
  const hi = { height: 1_200_000_000, timestampUs: tsAt(1_200_000_000), version: 3_600_000_000 };
  let within = true;
  let maxReads = 0;
  for (const target of [1e13, 3e14, 4.99e14, 5.2e14, 6.7e14]) {
    reads = 0;
    const b = await searchBlockAtTime(hdr, lo, hi, target, 600e6);
    within = within && Math.abs(b.timestampUs - target) <= 600e6;
    maxReads = Math.max(maxReads, reads);
  }
  ck(`the age search lands within its tolerance on both sides of a rate change, in at most 16 reads (${maxReads})`,
     within && maxReads <= 16);
  let refusedBound = null;
  try { await searchBlockAtTime(hdr, lo, hi, 4.99e14, 1, 1); } catch (e) { refusedBound = e.message; }
  ck('CONTROL: a search that runs out of reads throws rather than returning a block at the wrong age',
     refusedBound !== null && refusedBound.includes('after 1 reads'));
  let refusedRange = null;
  try { await searchBlockAtTime(hdr, lo, hi, 1e18, 600e6); } catch (e) { refusedRange = e.message; }
  ck('CONTROL: a target outside the known interval is refused', refusedRange?.includes('outside') === true);

  // The comparison. One pruning endpoint (window ≥ 1000 versions) and one archive.
  const ep = () => ({
    name: 'public', url: 'https://n', measuredAt: '2026-12-18T00:00:00Z',
    window: { selfReportedOldest: 9000, consistent: true, lowerBound: 1000, upperBound: 1020,
              prunedAt: 8980, servedAnswer: { outcome: 'served' }, prunedAnswer: { outcome: 'pruned' } },
    control: { refused: true, status: 404 },
    rungs: [{ name: '1d', askedAt: 9900, depth: 100, outcome: 'served' },
            { name: '7d', askedAt: 9300, depth: 700, outcome: 'served' },
            { name: '14d', askedAt: 8600, depth: 1400, outcome: 'pruned', status: 410 }],
  });
  const arc = () => ({
    name: 'archive', url: 'https://a', measuredAt: '2026-12-18T00:00:00Z',
    window: { selfReportedOldest: 0, consistent: true, lowerBound: 10000, upperBound: 10000,
              prunedAt: null, servedAnswer: { outcome: 'served' }, prunedAnswer: null },
    control: { refused: true, status: 404 },
    rungs: [{ name: '7d', askedAt: 9300, depth: 700, outcome: 'served' },
            { name: 'genesis+1M', askedAt: 9, depth: 9991, outcome: 'served' }],
  });
  const reading = (mutate = () => {}) => {
    const r = { endpoints: [ep(), arc()] };
    mutate(r.endpoints[0], r.endpoints[1]);
    return r;
  };
  const base = reading();
  const same = compareReadings(base, reading());
  ck('an unchanged reading holds, with nothing to note', same.problems.length === 0 && same.notes.length === 0);
  const inside = compareReadings(base, reading((e) => { e.rungs[1].outcome = 'pruned'; e.rungs[1].status = 410; }));
  ck('a rung inside the window, served then and pruned now, fails by name: the horizon shrank',
     inside.problems.length === 1 && inside.problems[0].includes('rung 7d') && inside.problems[0].includes('shrank'));
  const boundary = compareReadings(base, reading((e) => {
    e.rungs[1].outcome = 'pruned'; e.rungs[1].status = 410; e.rungs[1].depth = 960;
  }));
  ck('CONTROL: the same flip at a boundary rung (depth now ≥ 95% of the window) is a note, not a failure',
     boundary.problems.length === 0 && boundary.notes.length === 1 && boundary.notes[0].includes('boundary'));
  const shrank = compareReadings(base, reading((e) => { e.window.lowerBound = 900; }));
  ck(`a window that shrank by 10% fails (tolerance ${TOLERANCE * 100}%)`,
     shrank.problems.length === 1 && shrank.problems[0].includes('window shrank'));
  ck('CONTROL: a window that moved by 3% holds — the public horizon moves daily by design',
     compareReadings(base, reading((e) => { e.window.lowerBound = 970; })).problems.length === 0);
  const lost = compareReadings(base, reading((e, a) => {
    a.rungs[1].outcome = 'pruned'; a.rungs[1].status = 410;
  }));
  // 9991 of a 10,000-version window is past the 95% boundary line, as genesis+1M is on the
  // real archive: only the archive's no-boundary rule can fail this rung.
  ck('the archive losing history fails by name, though the rung is as deep as its whole window',
     lost.problems.length === 1 && lost.problems[0].includes('archive: rung genesis+1M'));
  ck('a control answered 200 fails, even with every rung unchanged',
     compareReadings(base, reading((e) => { e.control = { refused: false, status: 200 }; })).problems.length === 1);
  ck('a self-report the endpoint\'s own answers contradict fails',
     compareReadings(base, reading((e) => { e.window.consistent = false; })).problems.length === 1);
  const errored = compareReadings(base, reading((e) => {
    e.rungs[0].outcome = 'error'; e.rungs[0].status = 429;
  }));
  ck('a rung answered with an error fails as not measured, never as served or pruned',
     errored.problems.length === 1 && errored.problems[0].includes('not measured: answered 429'));
  ck('an endpoint the fresh reading lacks fails',
     compareReadings(base, { endpoints: [ep()] }).problems.some((x) => x.includes('archive was not measured')));
  const grew = compareReadings(base, reading((e) => { e.rungs[2].outcome = 'served'; }));
  ck('a rung far past the committed window that is served now fails: the reading under-states reach',
     grew.problems.length === 1 && grew.problems[0].includes('re-record'));
  const grewEdge = compareReadings(base, reading((e) => { e.rungs[2].outcome = 'served'; e.rungs[2].depth = 1050; }));
  ck('CONTROL: the same rung inside the tolerance of the window is a note',
     grewEdge.problems.length === 0 && grewEdge.notes.length === 1);

  // The committed reading itself.
  const committed = JSON.parse(readFileSync(new URL('./measurements/aptos-endpoint-horizon.json',
    import.meta.url), 'utf8'));
  const archive = committed.endpoints.find((x) => x.name === 'archive');
  ck('the committed reading: every endpoint\'s control refused and self-report confirmed, and the '
     + 'archive served every rung',
     committed.endpoints.length === 3 && committed.endpoints.every((x) => x.control.refused && x.window.consistent)
     && archive.rungs.length === LADDER.length && archive.rungs.every((r) => r.outcome === 'served'));
}

test('§9 the yield windows: chosen by a rule, before their contents were read');
{
  // THE TARGETS, from a fixed head. Block 1 of mainnet and the archive's head as read on
  // 2026-12-18; the literals are the rule worked by hand, so a changed constant reddens.
  const G = 1665609760857472;
  const H = 1797604252181431;
  const t = targetTimesUs(G, H);
  const span = H - G;
  ck('five targets from a fixed head: four fractions of the elapsed time, then one day back',
     t.length === 5 && FRACTIONS.length === 4
     && t.map((x) => x.targetUs).join() === [G + Math.floor(0.02 * span), G + Math.floor(0.25 * span),
       G + Math.floor(0.5 * span), G + Math.floor(0.75 * span), H - 86_400_000_000].join()
     && RECENT_AGE_SECONDS === 86_400 && BLOCKS_PER_WINDOW === 10);
  ck('…the first target precedes 2023 and the recent one is one day before the head',
     t[0].targetUs < Date.UTC(2023, 0, 1) * 1000 && H - t[4].targetUs === 86_400e6);
  let young = null;
  try { targetTimesUs(G, G + 86_400e6); } catch (e) { young = e.message; }
  let backwards = null;
  try { targetTimesUs(H, G); } catch (e) { backwards = e.message; }
  ck('CONTROL: a chain one day old (recent target before the last fraction) and a head before '
     + 'genesis are refused, not given windows',
     young?.includes('too young') === true && backwards !== null);

  // THE SEARCH, over the synthetic chain of §8 (block rate quadruples at 5e8). The answer is
  // checked against the chain's own inverse, so "first" is exact, not approximate.
  const tsAt = (hgt) => (hgt <= 5e8 ? hgt * 1e6 : 5e8 * 1e6 + (hgt - 5e8) * 0.25e6);
  const firstAt = (T) => (T <= 5e14 ? Math.ceil(T / 1e6) : 5e8 + Math.ceil((T - 5e14) / 0.25e6));
  let reads = 0;
  const hdr = async (hgt) => { reads++; return { height: hgt, timestampUs: tsAt(hgt) }; };
  const lo = { height: 1, timestampUs: tsAt(1) };
  const hi = { height: 1_200_000_000, timestampUs: tsAt(1_200_000_000) };
  let exact = true;
  let maxReads = 0;
  for (const T of [1.5e13 + 0.5, 3e14 + 0.25, 4.999999e14 + 0.7, 5.2e14 + 0.1, 6.7e14 + 0.3]) {
    reads = 0;
    const r = await firstBlockAtOrAfter(hdr, lo, hi, T);
    exact = exact && r.block.height === firstAt(T) && bracketsTarget(r.predecessor, r.block, T);
    maxReads = Math.max(maxReads, reads);
  }
  ck(`the search finds the exact first block on both sides of a rate change, in at most 64 reads (${maxReads})`,
     exact && maxReads <= 64);
  const onBlock = await firstBlockAtOrAfter(hdr, lo, hi, tsAt(777_000_000));
  const justAfter = await firstBlockAtOrAfter(hdr, lo, hi, tsAt(777_000_000) + 1);
  ck('CONTROL: a target equal to a block\'s timestamp is that block; one microsecond later is the next',
     onBlock.block.height === 777_000_000 && justAfter.block.height === 777_000_001);
  let exhausted = null;
  try { await firstBlockAtOrAfter(hdr, lo, hi, 6.7e14 + 0.3, 2); } catch (e) { exhausted = e.message; }
  ck('CONTROL: a search that runs out of reads throws rather than returning a block that may not be first',
     exhausted?.includes('after 2 reads') === true);
  const s = { height: 101, timestampUs: 1000 };
  const p = { height: 100, timestampUs: 990 };
  ck('the bracket holds for a predecessor before the target and a start at or after it',
     bracketsTarget(p, s, 995) && bracketsTarget(p, s, 1000));
  ck('CONTROL: …and fails for a start one block late, one block early, or with a gap',
     !bracketsTarget(p, s, 990) && !bracketsTarget(p, s, 1001)
     && !bracketsTarget({ height: 99, timestampUs: 990 }, s, 995));
  ck('a window is ten consecutive blocks from its start', windowFrom(500).join() === '500,509');

  // THE CENSUS of a window's blocks.
  const ms = { type: 'multisig_payload',
               transaction_payload: { type: 'entry_function_payload', function: '0xAB::m::f' } };
  const blocks = [{
    first_version: '10', last_version: '15',
    transactions: [
      sysTx('block_metadata_transaction', 10, h('1')),
      userTx({ version: 11, hash: h('2') }),
      userTx({ version: 12, hash: h('3'), fn: '0x1::coin::transfer' }),
      { ...userTx({ version: 13, hash: h('4') }), payload: ms },
      { ...userTx({ version: 14, hash: h('7') }), payload: { type: 'script_payload', code: {} } },
      sysTx('state_checkpoint_transaction', 15, h('8')),
    ],
  }, { first_version: '16', last_version: '17',
       transactions: [sysTx('block_epilogue_transaction', 16, h('9')), sysTx('mystery_transaction', 17, h('a'))] }];
  const c = windowCensus(blocks);
  ck('a census counts every transaction by class, and the payload kinds of the user ones',
     c.transactions === 8 && c.user === 4 && c.system === 3 && c.other === 1
     && c.payloadKinds.entry_function_payload === 2 && c.payloadKinds.multisig_payload === 1
     && c.payloadKinds.script_payload === 1);
  ck('…and the distinct ENTRY modules, a multisig read through and a script naming none',
     c.distinctEntryModules === 3
     && JSON.stringify(Object.keys(c.entryModules)) === '["0x1::aptos_account","0x1::coin","0xab::m"]');
  let gap = null;
  try { windowCensus([{ ...blocks[0], transactions: blocks[0].transactions.slice(0, 5) }]); } catch (e) { gap = e.message; }
  ck('CONTROL: a block holding fewer transactions than its versions span is refused, not counted',
     gap?.includes('span 6 versions and hold 5') === true);
  ck('CONTROL: an unknown transaction type is "other", never silently "system"',
     transactionClass({ type: 'mystery_transaction' }) === 'other'
     && transactionClass({ type: 'validator_transaction' }) === 'system');

  // THE COMMITTED PIN, held to the committed evidence without the network.
  const M = JSON.parse(readFileSync(new URL('./measurements/aptos-yield-windows.json', import.meta.url), 'utf8'));
  const method = JSON.parse(readFileSync(new URL('./yield-method.json', import.meta.url), 'utf8'));
  const pin = method.pinned['aptos-mainnet'];
  const recomputed = targetTimesUs(M.genesis.timestampUs, M.head.timestampUs);
  ck('the measurement recorded the rule\'s own constants, and its targets recompute from its head',
     JSON.stringify(M.rule.fractions) === JSON.stringify(FRACTIONS)
     && M.rule.recentAgeSeconds === RECENT_AGE_SECONDS && M.rule.blocksPerWindow === BLOCKS_PER_WINDOW
     && recomputed.map((x) => x.targetUs).join() === M.windows.map((w) => w.targetUs).join());
  ck('every window starts at the first block at or after its target, by the two recorded headers',
     M.windows.length === 5
     && M.windows.every((w, i) => bracketsTarget(w.predecessor, w.start, recomputed[i].targetUs)
       && w.window.join() === windowFrom(w.start.height).join()));
  const pinIsMeasured = (pn) => pn !== undefined && pn.blocksPerWindow === BLOCKS_PER_WINDOW
    && JSON.stringify(pn.windows) === JSON.stringify(M.windows.map((w) => w.window));
  ck('the pinned windows in yield-method.json are exactly the measured ones', pinIsMeasured(pin));
  ck('CONTROL: a pin whose third window starts one block later is not the measured set',
     !pinIsMeasured({ ...pin, windows: pin.windows.map((w, i) => (i === 2 ? [w[0] + 1, w[1] + 1] : w)) }));
  const shifted = M.windows.map((w, i) => (i === 2 ? { ...w, start: { ...w.start, height: w.start.height + 1 } } : w));
  ck('CONTROL: a pin moved by one block no longer brackets its target',
     !shifted.every((w, i) => bracketsTarget(w.predecessor, w.start, recomputed[i].targetUs)));
  // THE THREE REQUIREMENTS, from the committed horizon reading, not restated.
  const horizon = JSON.parse(readFileSync(new URL('./measurements/aptos-endpoint-horizon.json',
    import.meta.url), 'utf8'));
  const pub = horizon.endpoints.find((x) => x.name === 'public-fullnode');
  const depth = (w) => Number(M.head.ledgerVersion) - Number(w.start.firstVersion);
  const spansRequirements = (ws) => ws.some((w) => w.start.timestampUs < Date.UTC(2023, 0, 1) * 1000)
    && ws.some((w) => depth(w) > pub.window.upperBound)
    && ws.some((w) => depth(w) < pub.window.lowerBound);
  ck(`the set has a window before 2023, one past the public node's window (≥ ${pub.window.upperBound} `
     + 'versions deep) and one inside it', spansRequirements(M.windows));
  ck('CONTROL: without its pre-2023 window, or without its recent one, the set fails the requirements',
     !spansRequirements(M.windows.slice(1)) && !spansRequirements(M.windows.slice(0, 4)));
  const totalsAdd = (doc) => ['transactions', 'user', 'system', 'other'].every((k) =>
    doc.totals[k] === doc.windows.reduce((n, w) => n + w.census[k], 0))
    && doc.windows.every((w) => w.census.transactions === w.census.user + w.census.system + w.census.other);
  ck('the census totals are the sum of the windows, column by column', totalsAdd(M));
  const moved = JSON.parse(JSON.stringify(M));
  moved.windows[1].census.user += 1; moved.windows[1].census.system -= 1;
  ck('CONTROL: one transaction moved from system to user in one window breaks the column sums',
     !totalsAdd(moved));

  // THE EXPECTATION. `Y-EXPECTED-VARIABLE` asks for a prediction declared before the reading,
  // and the method's why says no chain inherits another's answer. The pin first carried
  // Sui's `endpoint-retention`, which against an archive serving every version predicts
  // nothing that is not already measured. So the entry declares none until one is decided,
  // and a declaration copied verbatim from another chain's entry is refused here. A
  // paraphrased copy cannot be told apart mechanically; this arm catches the verbatim one.
  const others = Object.entries(method.pinned).filter(([k]) => k !== 'aptos-mainnet').map(([, v]) => v);
  const ownExpectation = (pn) => (pn.expectationDeclaredInAdvance === false
    ? pn.expectedDominantVariable === null && pn.expectedOn === undefined
      && Array.isArray(pn.expectationNotDeclaredBecause) && pn.expectationNotDeclaredBecause.length > 0
    : method.expectedVariableVocabulary.includes(pn.expectedDominantVariable)
      && typeof pn.expectedOn === 'string' && Array.isArray(pn.expectationReasoning)
      && others.every((o) => o.expectedOn !== pn.expectedOn
        && JSON.stringify(o.expectationReasoning) !== JSON.stringify(pn.expectationReasoning)));
  ck('the pin declares no expectation yet, so Y-EXPECTED-VARIABLE reads NOT MEASURED, not a copy',
     ownExpectation(pin) && pin.expectationDeclaredInAdvance === false);
  const sui = method.pinned.sui;
  ck('CONTROL: Sui\'s declaration copied verbatim, or "not declared" with a variable set, is refused',
     !ownExpectation({ ...pin, expectedDominantVariable: sui.expectedDominantVariable,
                       expectationDeclaredInAdvance: true, expectedOn: sui.expectedOn,
                       expectationReasoning: sui.expectationReasoning })
     && !ownExpectation({ ...pin, expectedDominantVariable: 'endpoint-retention' }));
}

test('§10 the fetch phase: paced, backed off, resumable, and stopped by a disk floor');
{
  // THE STUB UPSTREAM, and why there is one. These arms are about how the record proxy
  // treats a rate-limited endpoint over time: the spacing of its requests, the waits after
  // a 429, a server that answers 5xx, a restart. The archive cannot be made to answer a
  // 429, a 503 or a slow answer on demand, its limit is per IP and shared with every other
  // run on this host, and a test that spent its budget would be a test that stalls the
  // next capture. So the upstream is a real HTTP server on loopback with a SCRIPT: per
  // path, the statuses it answers in turn and how long it takes, and a log of the instant
  // every request arrived, which is what the arms read. The proxy, its pacer, its retries
  // and the fetch driver run unmodified against it.
  const stubUpstream = async (script = {}, now = () => performance.now()) => {
    const arrivals = [];
    const seen = new Map();
    const server = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        arrivals.push({ t: now(), path: req.url, accept: req.headers.accept });
        const n = seen.get(req.url) ?? 0;
        seen.set(req.url, n + 1);
        const route = Object.entries(script).find(([prefix]) => req.url.startsWith(prefix))?.[1];
        const step = typeof route === 'function' ? route(req.url, n, Buffer.concat(chunks))
          : Array.isArray(route) ? route[Math.min(n, route.length - 1)] : null;
        const { status = 200, body = `{"path":${JSON.stringify(req.url)}}`, delayMs = 0,
                headers = {} } = step ?? {};
        if (delayMs) await sleepMs(delayMs);
        res.writeHead(status, { 'content-type': 'application/json', 'x-aptos-chain-id': '1', ...headers });
        res.end(body);
      });
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    return { url: `http://127.0.0.1:${server.address().port}`, arrivals,
             close: () => new Promise((ok) => { server.closeAllConnections(); server.close(ok); }) };
  };
  const gaps = (xs) => xs.slice(1).map((x, i) => x.t - xs[i].t);
  // The waits a server asks for, each of them really waited. That NO wait was asked for is read
  // from this list and not from a clock: how soon an unpaced request arrives says how busy the
  // host is.
  const recordedSleep = () => {
    const asked = [];
    return { asked, sleepFn: (ms) => { asked.push(ms); return sleepMs(ms); } };
  };
  const scratch = () => mkdtempSync(join(tmpdir(), 'aptos-fetch-selftest-'));
  const ask = async (url, path, init = {}) => {
    const r = await fetch(`${url}${path}`, init);
    return { status: r.status, text: await r.text() };
  };

  // ── PACING ──────────────────────────────────────────────────────────────────────────
  // Eight distinct reads fired at once; at 300 a minute the bucket hands out one token per
  // 200 ms. The proxy runs on a clock that only its own waits move, and the stub notes that
  // clock as each read arrives, so the arrivals are exact whatever else the host is doing.
  // (The proxy has one read upstream at a time, so no wait starts while a read is on its way.)
  const paced = async (pacing) => {
    let t = 0;
    let stuck = false;
    const asked = [];
    const up = await stubUpstream({}, () => t);
    const dir = scratch();
    const p = await startTranscriptServer({ mode: 'record', dir, upstream: up.url, pacing, ratePerMinute: 300,
      now: () => (stuck ? t += 60_000 : t), sleepFn: async (ms) => { asked.push(ms); t += ms; } });
    // A pacer that waits by another clock would wait for ever: after 20 s this one runs on.
    const guard = setTimeout(() => { stuck = true; }, 20_000);
    await Promise.all([...Array(8).keys()].map((i) => ask(p.url, `/v1/blocks/by_height/${i}`)));
    clearTimeout(guard);
    await p.close();
    await up.close();
    rmSync(dir, { recursive: true, force: true });
    return { at: up.arrivals.map((a) => a.t).join(), asked };
  };
  // …and by the proxy's own clock and sleep: at 600 a minute the third read has waited twice
  // 100 ms. A lower limit only, taken from before the first read.
  const pacedByOwnClock = async () => {
    const up = await stubUpstream();
    const dir = scratch();
    const p = await startTranscriptServer({ mode: 'record', dir, upstream: up.url, ratePerMinute: 600 });
    const t0 = performance.now();
    await Promise.all([0, 1, 2].map((i) => ask(p.url, `/v1/blocks/by_height/${i}`)));
    const ms = performance.now() - t0;
    await p.close();
    await up.close();
    rmSync(dir, { recursive: true, force: true });
    return ms;
  };
  const on = await paced(true);
  const own = await pacedByOwnClock();
  ck(`the pacer never exceeds its rate: 8 requests at 300/min arrive at ${on.at} ms, and by its own clock `
     + `3 at 600/min take ${own.toFixed(0)} ms (at least 200)`,
     on.at === '0,200,400,600,800,1000,1200,1400' && own >= 195);
  const off = await paced(false);
  ck(`CONTROL: with the pacer off the same requests are sent at once (at ${off.at} ms) and no wait is asked for`,
     off.at === '0,0,0,0,0,0,0,0' && off.asked.length === 0);
  {
    // The bucket itself, on a clock it does not own: burst 3, then one per second.
    let t = 0;
    const slept = [];
    const pc = createPacer({ ratePerMinute: 60, burst: 3, now: () => t,
                             sleepFn: async (ms) => { slept.push(ms); t += ms; } });
    const at = [];
    for (let i = 0; i < 6; i++) { await pc.acquire(); at.push(t); }
    ck('the token bucket allows its burst, then exactly its rate',
       at.join() === '0,0,0,1000,2000,3000');
  }

  // ── BACKOFF ─────────────────────────────────────────────────────────────────────────
  const retried = async (backoff, script, random, { ownSleep = false } = {}) => {
    const up = await stubUpstream(script);
    const dir = scratch();
    const logLines = [];
    const { asked, sleepFn } = recordedSleep();
    const p = await startTranscriptServer({ mode: 'record', dir, upstream: up.url, pacing: false,
      retry: { baseMs: 40, capMs: 2_000, maxWaitMs: 60_000, backoff }, random,
      ...(ownSleep ? {} : { sleepFn }),
      log: (m) => logLines.push(m) });
    const r = await ask(p.url, '/v1/blocks/by_height/5');
    const s = await p.close();
    await up.close();
    const kept = readdirSync(join(dir, 'calls'));
    rmSync(dir, { recursive: true, force: true });
    return { r, s, asked, arrivals: up.arrivals, kept, logLines };
  };
  const four429 = { '/v1/blocks': [{ status: 429 }, { status: 429 }, { status: 429 }, { status: 429 },
                                   { status: 200, body: '{"ok":1}' }] };
  const draws = [0.9, 0.8, 0.9, 0.95];
  let di = 0;
  const b = await retried(true, four429, () => draws[di++ % draws.length]);
  const waits = b.s.waits.map((w) => w.ms);
  const ga = gaps(b.arrivals);
  ck(`a 429 is retried after growing, jittered waits and then succeeds — waits [${waits}] ms, `
     + `${b.s.rateLimited} 429s`,
     b.r.status === 200 && b.r.text === '{"ok":1}' && b.s.rateLimited === 4
     && waits.join() === [36, 64, 144, 304].join() && b.asked.join() === waits.join()
     && ga.every((g, i) => g >= waits[i] - 2) && b.kept.length === 1);
  {
    // Full jitter: each wait is a uniform draw below a ceiling that doubles to the cap.
    const ws = [...Array(12).keys()].map((k) => backoffDelay({ attempt: k, baseMs: 100, capMs: 1_000 }));
    const hi = [...Array(12).keys()].map((k) => backoffDelay({ attempt: k, baseMs: 100, capMs: 1_000,
                                                               random: () => 0.999999 }));
    ck('every wait is below its doubling ceiling, the ceiling stops at the cap, and a '
       + 'retry-after is a floor',
       ws.every((w, k) => w >= 0 && w < Math.min(1_000, 100 * 2 ** k))
       && hi.slice(4).every((w) => w === 999)
       && backoffDelay({ attempt: 0, baseMs: 100, capMs: 1_000, retryAfterMs: 2_000 }) === 2_000
       && retryAfterMs('3') === 3_000 && retryAfterMs(null) === 0);
  }
  const tight = await retried(false, four429, () => 0.9);
  ck(`CONTROL: with backoff off the same four 429s are retried without asking for a wait [${tight.asked}]; `
     + `with it four are asked for [${b.asked}] ms`,
     tight.r.status === 200 && tight.s.rateLimited === 4 && tight.arrivals.length === 5
     && tight.asked.length === 0 && b.asked.length === 4);
  // With the proxy's own sleep. A lower limit only.
  const ra = await retried(true, { '/v1/blocks': [{ status: 429, headers: { 'retry-after': '1' } },
                                                  { status: 200 }] }, () => 0, { ownSleep: true });
  ck(`a retry-after is honoured: the retry came ${gaps(ra.arrivals)[0].toFixed(0)} ms after the 429`,
     ra.r.status === 200 && gaps(ra.arrivals)[0] >= 995);
  const fivexx = await retried(true, { '/v1/blocks': [{ status: 503 }, { status: 502 }, { status: 200 }] },
                               () => 0.5);
  ck('a 5xx is retried the same way and counted apart from the 429s',
     fivexx.r.status === 200 && fivexx.s.serverErrors === 2 && fivexx.s.rateLimited === 0
     && fivexx.arrivals.length === 3 && fivexx.kept.length === 1);
  const four00 = await retried(true, { '/v1/blocks': [{ status: 400, body: '{"error":"bad"}' },
                                                      { status: 200 }] }, () => 0.5);
  ck('CONTROL: any other 4xx is an answer — asked once, passed through and kept',
     four00.r.status === 400 && four00.arrivals.length === 1 && four00.kept.length === 1
     && four00.s.rateLimited === 0 && four00.s.serverErrors === 0);

  // ── THE CEILING ─────────────────────────────────────────────────────────────────────
  const ceiling = async (script) => {
    const up = await stubUpstream(script);
    const dir = scratch();
    const logLines = [];
    const p = await startTranscriptServer({ mode: 'record', dir, upstream: up.url, pacing: false,
      retry: { baseMs: 100, capMs: 100, maxWaitMs: 300 }, random: () => 0.999,
      log: (m) => logLines.push(m) });
    const r = await ask(p.url, '/v1/blocks/by_height/9');
    const s = await p.close();
    await up.close();
    const kept = readdirSync(join(dir, 'calls')).length;
    rmSync(dir, { recursive: true, force: true });
    return { r, s, n: up.arrivals.length, kept, logLines };
  };
  const forever = await ceiling({ '/v1/blocks': [{ status: 429 }] });
  ck(`the total-wait ceiling fails loudly: 502 naming it, a GAVE UP line, ${forever.n} upstream `
     + 'request(s), a counted failure, nothing kept',
     forever.r.status === 502 && /GAVE UP .*ceiling 300 ms/.test(forever.r.text)
     && forever.logLines.some((l) => /FAILED .*GAVE UP/.test(l)) && forever.s.failures === 1
     && forever.n === 4 && forever.kept === 0);
  const recovers = await ceiling({ '/v1/blocks': [{ status: 429 }, { status: 429 }, { status: 200 }] });
  ck('CONTROL: under the same ceiling, an upstream that recovers in time is answered',
     recovers.r.status === 200 && recovers.s.failures === 0 && recovers.kept === 1);

  // ── ONE ASK PER REQUEST, AND ONE PAUSE FOR ALL ──────────────────────────────────────
  // `within` turns a hang into a failed arm rather than a stalled suite.
  const within = (ms, pr) => Promise.race([pr, sleepMs(ms).then(() => 'HUNG')]);
  {
    const up = await stubUpstream({ '/v1/blocks/by_height/7': [{ delayMs: 150 }] });
    const dir = scratch();
    const p = await startTranscriptServer({ mode: 'record', dir, upstream: up.url, pacing: false });
    const [x, y] = await Promise.all([ask(p.url, '/v1/blocks/by_height/7'),
                                      ask(p.url, '/v1/blocks/by_height/7')]);
    const [u, v] = await Promise.all([ask(p.url, '/v1/blocks/by_height/1'),
                                      ask(p.url, '/v1/blocks/by_height/2')]);
    await p.close();
    await up.close();
    rmSync(dir, { recursive: true, force: true });
    const n = (re) => up.arrivals.filter((a) => re.test(a.path)).length;
    ck('two identical reads in flight together are asked upstream once, and both are answered',
       x.status === 200 && x.text === y.text && n(/by_height\/7$/) === 1);
    ck('CONTROL: two different reads in flight together are each asked',
       u.status === 200 && v.status === 200 && n(/by_height\/[12]$/) === 2);
  }
  {
    // Two clients joined to one ask that gives up: neither may hang, the failure is one
    // failure, and nothing is kept — so a restart asks again instead of replaying a 502.
    const up = await stubUpstream({ '/v1/blocks': [{ status: 429 }] });
    const dir = scratch();
    const p = await startTranscriptServer({ mode: 'record', dir, upstream: up.url, pacing: false,
      retry: { baseMs: 100, capMs: 100, maxWaitMs: 300 }, random: () => 0.999 });
    const both = await within(5_000, Promise.all([ask(p.url, '/v1/blocks/by_height/9'),
                                                  ask(p.url, '/v1/blocks/by_height/9')]));
    const s = await p.close();
    await up.close();
    const kept = readdirSync(join(dir, 'calls')).length;
    const up2 = await stubUpstream();
    const p2 = await startTranscriptServer({ mode: 'record', dir, upstream: up2.url, pacing: false });
    const again = await ask(p2.url, '/v1/blocks/by_height/9');
    await p2.close();
    await up2.close();
    rmSync(dir, { recursive: true, force: true });
    ck('when a shared ask gives up, every client joined to it is answered 502 (none hangs), '
       + 'the failure is counted once, and nothing is kept',
       Array.isArray(both) && both.every((r) => r.status === 502 && /GAVE UP/.test(r.text))
       && s.failures === 1 && up.arrivals.length === 4 && kept === 0);
    ck('CONTROL: a restart asks the given-up request again and keeps its answer',
       again.status === 200 && up2.arrivals.length === 1);
  }
  {
    // The limit is per IP: while one request waits out a 429, a different one must not
    // reach the upstream either. With the wait at 399 ms, the second read (asked 50 ms
    // after the first) arrives only after the first's retry.
    const pause = async (first429) => {
      const up = await stubUpstream({ '/v1/blocks/by_height/3': first429
        ? [{ status: 429 }, { status: 200 }] : [{ status: 200 }] });
      const dir = scratch();
      const { asked, sleepFn } = recordedSleep();
      const p = await startTranscriptServer({ mode: 'record', dir, upstream: up.url, pacing: false,
        retry: { baseMs: 400, capMs: 400 }, random: () => 0.999, sleepFn });
      const one = ask(p.url, '/v1/blocks/by_height/3');
      await sleepMs(50);
      const two = ask(p.url, '/v1/blocks/by_height/4');
      await Promise.all([one, two]);
      await p.close();
      await up.close();
      rmSync(dir, { recursive: true, force: true });
      const t4 = up.arrivals.find((a) => a.path.endsWith('/4')).t;
      return { asked, order: up.arrivals.map((a) => a.path.at(-1)).join(''), dt: t4 - up.arrivals[0].t };
    };
    const held = await pause(true);
    ck(`a backoff pauses every request: the other read arrived ${held.dt.toFixed(0)} ms after `
       + `the 429, after its retry (order ${held.order})`, held.order === '334' && held.dt >= 390
       && held.asked.join() === '399');
    const free = await pause(false);
    ck(`CONTROL: with no 429 no wait is asked for and each read is sent once (order ${free.order})`,
       free.order === '34' && free.asked.length === 0);
  }

  // ── RESTART ─────────────────────────────────────────────────────────────────────────
  {
    const dir = scratch();
    const paths = ['/v1/blocks/by_height/1', '/v1/blocks/by_height/2', '/v1/accounts/0x1/module/m'];
    const run = async () => {
      const up = await stubUpstream();
      const p = await startTranscriptServer({ mode: 'record', dir, upstream: up.url, pacing: false });
      const answers = [];
      for (const q of paths) answers.push(await ask(p.url, q));
      await p.close();
      await up.close();
      return { answers, n: up.arrivals.length };
    };
    const first = await run();
    const again = await run();
    ck('CONTROL: a fresh cache asks the upstream for every request', first.n === paths.length);
    ck('a restart on the same directory re-serves it with zero upstream requests, byte for byte',
       again.n === 0 && JSON.stringify(again.answers) === JSON.stringify(first.answers));
    ck('…and every answer was written whole: no partial file is left behind',
       !existsSync(join(dir, '.partial'))
       && readdirSync(join(dir, 'calls')).every((f) => f.endsWith('.json')));
    rmSync(dir, { recursive: true, force: true });
  }

  // ── WHAT THE FETCH PHASE ASKS FOR ────────────────────────────────────────────────────
  {
    // Every module the recorder fetched in the committed capture is a module the CLI's own
    // state reads loaded at the same version: the superset the fetch phase relies on.
    const T = new URL('../../fixtures/chain-inputs/aptos-mainnet/1158421321-1158421323/calls/',
                      import.meta.url);
    const recs = readdirSync(T).map((f) => JSON.parse(readFileSync(new URL(f, T), 'utf8')));
    const versions = recs.filter((r) => /^\/v1\/transactions\?start=/.test(r.request.path))
      .map((r) => /start=(\d+)/.exec(r.request.path)[1]);
    let covered = versions.length > 0;
    let entered = 0;
    for (const v of versions) {
      const loaded = new Set(loadedModules(recs, v)
        .map((m) => `/v1/accounts/0x${m.address}/module/${m.name}?ledger_version=${stateVersionOf(v)}`));
      const fetched = recs.filter((r) => r.request.path.includes('/module/')
        && r.request.path.endsWith(`?ledger_version=${stateVersionOf(v)}`));
      entered += fetched.length;
      covered &&= fetched.every((r) => loaded.has(r.request.path) && r.request.accept === '*/*');
    }
    ck(`the committed capture's ${entered} recorder module reads over ${versions.length} transactions `
       + 'are each a module its state reads loaded, at the same version', covered && entered > 100);
    const resourceKey = recs.map((r) => r.request.body
      && JSON.parse(Buffer.from(r.request.body, 'base64').toString('utf8')).key)
      .filter(Boolean).map(decodeStateKey);
    ck('CONTROL: not every state key is a module — resources and table items decode as "other"',
       resourceKey.some((k) => k.kind === 'other') && resourceKey.some((k) => k.kind === 'code'));
  }

  // ── THE DRIVER: a window end to end, its progress file, and the disk floor ─────────────
  {
    // A mainnet-shaped window of one block: two user transactions between a block
    // metadata and a state checkpoint, served by the stub, and a stand-in for the CLI that
    // makes the one state read a replay of each would: the module `0x1::coin`.
    const coinKey = `00${'0'.repeat(62)}01${(1 + 32 + 1 + 4).toString(16).padStart(2, '0')}00`
      + `${'0'.repeat(62)}01${'04'}${Buffer.from('coin').toString('hex')}`;
    const blk = (h, first, txs) => JSON.stringify({ block_height: String(h), block_hash: h_(h),
      block_timestamp: '1000', first_version: String(first),
      last_version: String(first + txs.length - 1), transactions: txs });
    function h_(n) { return `0x${String(n).padStart(64, '0')}`; }
    const script = {
      '/v1/blocks/by_height/99?': [{ body: blk(99, 10, []) }],
      '/v1/blocks/by_height/100?': [{ body: blk(100, 11, [sysTx('block_metadata_transaction', 11, h('1')),
        userTx({ version: 12, hash: h('2') }), userTx({ version: 13, hash: h('3') }),
        sysTx('state_checkpoint_transaction', 14, h('4'))]) }],
      '/v1/accounts/0x1/resource/': [{ status: 200, body: Buffer.from([0]) }],
      '/v1/accounts/': [{ body: '{"bytecode":"0xa11ceb0b"}' }],
      '/v1/experimental/': [{ body: Buffer.from([1, 2, 3]) }],
      '/v1': [{ body: JSON.stringify({ chain_id: 1, ledger_version: '20', oldest_ledger_version: '0',
                                       block_height: '200', oldest_block_height: '0',
                                       ledger_timestamp: '1' }) }],
    };
    // `exit(version, attempt)` says how the stand-in ends; by default it succeeds.
    const fakeCli = (calls, exit = () => ({ code: 0, log: '' })) => async ({ base, version }) => {
      calls.push(version);
      const attempt = calls.filter((v) => v === version).length;
      const r = await fetch(`${base}/v1/experimental/state_values/raw?ledger_version=${version - 1}`,
        { method: 'POST', headers: { accept: 'application/x-bcs', 'content-type': 'application/json' },
          body: JSON.stringify({ key: coinKey }) });
      await r.arrayBuffer();
      return exit(version, attempt);
    };
    const drive = async (root, freeBytes, cliCalls, exit) => {
      const up = await stubUpstream(script);
      const r = await fetchWindow({ window: [100, 100], root, upstream: up.url, runReplay: fakeCli(cliCalls, exit),
        freeBytes, minFreeBytes: 80e9, proxyOptions: { pacing: false } });
      await up.close();
      return { r, arrivals: up.arrivals };
    };
    ck('a state key naming a module decodes to its address and name',
       JSON.stringify(decodeStateKey(coinKey)) === JSON.stringify({ kind: 'code', address: '0'.repeat(63) + '1',
                                                                    name: 'coin' }));

    const root = scratch();
    const calls1 = [];
    const low = await drive(root, () => 79e9, calls1);
    ck('the disk floor stops the run before any work: 79 GB free under an 80 GB floor, no '
       + 'transaction run and no upstream request',
       low.r.stopped === 'disk-floor' && calls1.length === 0 && low.r.completed === 0
       && low.arrivals.length === 0);
    const calls2 = [];
    const ok = await drive(root, () => 81e9, calls2);
    const modReq = ok.arrivals.filter((x) => x.path.includes('/module/coin'));
    ck('CONTROL: above the floor every user transaction is replayed, and the recorder\'s module '
       + 'read is asked as it will be asked — `*/*`, at V−1',
       ok.r.stopped === null && calls2.join() === '12,13' && ok.r.completed === 2
       && modReq.map((x) => `${x.path} ${x.accept}`).join('|')
         === [11, 12].map((v) => `/v1/accounts/0x${'0'.repeat(63)}1/module/coin?ledger_version=${v} */*`).join('|'));
    const progress = JSON.parse(readFileSync(join(root, '100-100.progress.json'), 'utf8'));
    ck('the progress file names each completed transaction',
       Object.keys(progress.done).join() === '12,13' && progress.done['12'].outcome === 'replayed');
    const calls3 = [];
    const resumed = await drive(root, () => 81e9, calls3);
    ck('a restart skips the completed transactions and reaches no upstream at all',
       calls3.length === 0 && resumed.r.skipped === 2 && resumed.arrivals.length === 0);
    rmSync(root, { recursive: true, force: true });

    // A CLI that gave up on a slow read, in words no pattern knows: its attempt still drew a
    // new answer, so it is run again rather than marked complete with its reads unfinished.
    const root2 = scratch();
    const calls4 = [];
    const flaky = await drive(root2, () => 81e9, calls4,
      (v, attempt) => (attempt === 1 ? { code: 1, log: 'some new wording of a timeout' } : { code: 0, log: '' }));
    ck('a failed attempt that drew new answers is run again, and only then marked complete',
       calls4.join() === '12,12,13,13' && flaky.r.outcomes.replayed === 2);
    rmSync(root2, { recursive: true, force: true });
    const root3 = scratch();
    const calls5 = [];
    const broken = await drive(root3, () => 81e9, calls5, () => ({ code: 1, log: 'unsupported payload' }));
    const p3 = JSON.parse(readFileSync(join(root3, '100-100.progress.json'), 'utf8'));
    ck('CONTROL: a failure that repeats with nothing new to read is recorded as `cli-failed`, '
       + 'once rerun, with its log — not retried forever',
       calls5.join() === '12,12,13,13' && broken.r.outcomes['cli-failed'] === 2
       && /unsupported payload/.test(p3.failures['12']));
    rmSync(root3, { recursive: true, force: true });

    // A recorder read the proxy gave up on: the driver stops, and the transaction is NOT
    // named complete, so a rerun asks for it again. (The CONTROL above, against a healthy
    // upstream, completes the same window.)
    const root4 = scratch();
    const up4 = await stubUpstream({ [`/v1/accounts/0x${'0'.repeat(63)}1/module/`]: [{ status: 429 }],
                                     ...script });
    let thrown = null;
    try {
      await fetchWindow({ window: [100, 100], root: root4, upstream: up4.url, runReplay: fakeCli([]),
        minFreeBytes: 0, proxyOptions: { pacing: false, random: () => 0.999,
                                         retry: { baseMs: 10, capMs: 10, maxWaitMs: 30 } } });
    } catch (e) { thrown = e; }
    await up4.close();
    const p4 = JSON.parse(readFileSync(join(root4, '100-100.progress.json'), 'utf8'));
    ck('a read the proxy gave up on stops the driver, and the transaction is not marked complete',
       thrown !== null && /answered 502|gave up/.test(thrown.message)
       && Object.keys(p4.done).length === 0 && p4.blocksFetched === true);
    rmSync(root4, { recursive: true, force: true });
  }
}

// ── §11 THE PRODUCER'S OWN REBUILD OF A VERIFIED MODULE ─────────────────────────────────
// The replay directory's debug artifacts (a module's source files and its source map) are a
// claim the producer checks rather than publishes: it rebuilds each module the report calls
// verified and publishes the source only where the rebuilt files are byte-equal to the
// directory's. These arms run everywhere: the rebuild is INJECTED (the `rebuild` seam) as a
// pristine copy of the same directory taken before an arm tampers with it, which is exactly
// what a reproducing rebuild yields, with the chain's bytes read by the shipping
// `chainModules` from a REST transcript each arm writes; and the container reader is injected
// because opening a container needs `ct-print` and the recorder. Both stand-ins are justified by what they
// replace: the comparison, the publication and the records are the shipping code. The real
// compiler in its real sandbox is §11r.
test('§11 the producer rebuilds a verified module itself, and publishes only what it reproduced');
{
  const dir = mkdtempSync(join(tmpdir(), 'aptos-rebuild-selftest-'));
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const commit = '1'.repeat(40);
  const ADDR = `0x${'a'.repeat(64)}`;
  const block = { block_height: '10', block_hash: h('7'), block_timestamp: '1793704220221025',
                  first_version: '100', last_version: '102',
                  transactions: [sysTx('block_metadata_transaction', 100, h('a')),
                                 userTx({ version: 101, hash: h('b') }),
                                 sysTx('block_epilogue_transaction', 102, h('d'))] };
  const acqPath = join(dir, 'acq.json');
  writeFileSync(acqPath, JSON.stringify({
    format: ACQUISITION_FORMAT, endpoint: 'https://fullnode.example.invalid',
    fetchedAt: '2026-11-03T00:00:00Z', replayRuntime: 'aptos 9.9.9',
    ledger: { chainId: 1, ledgerVersion: '500', oldestLedgerVersion: '50', blockHeight: 20, oldestBlockHeight: 5 },
    window: { from: 10, to: 10 }, predecessor: { height: 9, hash: h('9') }, blocks: [block] }));
  const rec = join(dir, 'rec-101');
  mkdirSync(join(rec, 'capture'), { recursive: true });
  writeFileSync(join(rec, 'capture', 'trace.ct'), 'a container stands here');
  writeFileSync(join(rec, 'done.json'), JSON.stringify({ version: '101', hash: h('b'), outcome: 'traced',
                                                         recorderCommit: commit }));
  // Two verified modules of one package; each steps twice in its own source.
  const MODS = { m: 'module 0xaaaa::m {\n    fun f(): u64 { 1 }\n}\n',
                 n: 'module 0xaaaa::n {\n    fun g(): u64 { 2 }\n}\n' };
  const mvOf = (name) => Buffer.from(`the bytes the chain held for ${name}`);
  const mapOf = (name) => `${JSON.stringify({ format: 'codetracer/aptos-source-map@1', module_name: [ADDR, name],
    bytecode_sha256: sha(mvOf(name)), definition_location: { file_hash: sha(MODS[name]), start: 0, end: 30 },
    function_map: {}, source_files: { [sha(MODS[name])]: `${ADDR}/source/${name}.move` } })}\n`;
  const entry = (name) => ({ address: ADDR, module: name, codeHash: `0x${sha(mvOf(name))}`, outcome: 'verified',
    package: 'Pkg', upgradeNumber: '3', sourceDigest: 'C0FFEE', reason: 'the published source compiles to the bytes the chain held',
    build: { profile: 'framework-release', experiments: ['optimize-extra=on'], compilerVersion: '2.0',
             languageVersion: '2.4', bytecodeVersion: 10, compiler: 'aptos', specificationsChanged: 0 },
    builtSha256: sha(mvOf(name)), dependencies: [{ name: '0x1::MoveStdlib', digest: 'D1' }],
    sourcePath: `${ADDR}/source/${name}.move`, sourceMapPath: `${ADDR}/source/${name}.json`,
    files: [`${ADDR}/source/${name}.move`] });
  const reportOf = (modules) => ({ format: 'blocktracer/aptos-source-resolution@1', ledgerVersion: '100',
                                   provider: 'test', modules });
  // A replay directory exactly as the capture leaves it for a module it verified.
  const lay = (root) => {
    rmSync(root, { recursive: true, force: true });
    for (const name of Object.keys(MODS)) {
      mkdirSync(join(root, ADDR, 'bytecode'), { recursive: true });
      mkdirSync(join(root, ADDR, 'source'), { recursive: true });
      writeFileSync(join(root, ADDR, 'bytecode', `${name}.mv`), mvOf(name));
      writeFileSync(join(root, ADDR, 'bytecode', `${name}.mv.masm`), `// disassembly of ${name}\n`);
      writeFileSync(join(root, ADDR, 'source', `${name}.move`), MODS[name]);
      writeFileSync(join(root, ADDR, 'source', `${name}.json`), mapOf(name));
    }
    writeFileSync(join(root, 'sources.json'), JSON.stringify(reportOf([entry('m'), entry('n')])));
  };
  const replayRoot = join(dir, 'replay');
  const replayDir = join(replayRoot, '101');
  const pristine = join(dir, 'pristine');
  lay(pristine);
  const container = () => ({
    counts: { steps: 4, calls: 1, io_events: 0, varnames: 0 }, flags: 0, version: 7,
    paths: [`${ADDR}/source/m.move`, `${ADDR}/source/n.move`],
    steps: [0, 0, 1, 1].map((p, i) => ({ step_index: i, path_id: p, line: 2, column: 5 })),
    callEntries: [{ function: 'f', depth: 0, entry_step: 0, exit_step: 3 }],
  });
  const calls = [];
  // A REST transcript holding the chain's answer for each module at ledger version 100 (the
  // version before transaction 101), shaped as the recorder's read records it: the module
  // resource as JSON, its bytes in `bytecode`, keyed with curl's default Accept.
  const transcriptOf = (name, mods) => {
    const t = join(dir, name);
    rmSync(t, { recursive: true, force: true });
    mkdirSync(join(t, 'calls'), { recursive: true });
    for (const [module, bytes] of Object.entries(mods)) {
      const path = `/v1/accounts/${ADDR}/module/${module}?ledger_version=100`;
      const { key, hint, bodySha } = requestKey({ method: 'GET', path, accept: '*/*' });
      const body = storeBody(t, Buffer.from(JSON.stringify({ bytecode: `0x${bytes.toString('hex')}`, abi: { name: module } })));
      writeFileSync(join(t, 'calls', `${hint}.${key}.json`), JSON.stringify({ key,
        request: { method: 'GET', path, accept: '*/*', bodySha256: bodySha }, tipDependent: false, status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' }, body }));
    }
    return t;
  };
  const chainT = transcriptOf('transcript-chain', { m: mvOf('m'), n: mvOf('n') });
  // A rebuild that reproduces the capture: the pristine directory and its own report, and the
  // chain's bytes as `chainModules` reads them from `over.transcript` (the chain's by default).
  const reproducing = (over = {}) => async (a) => {
    calls.push(a);
    const cm = over.noChain ? {}
      : await chainModules({ replayDir: a.replayDir, version: a.version, fetchImpl: transcriptFetch(over.transcript ?? chainT) });
    return { dir: pristine, report: over.report ?? reportOf([entry('m'), entry('n')]),
             toolchain: { name: 'aptos', version: 'aptos 9.5.0' }, chain: cm.chain, withheld: cm.withheld };
  };
  const tree = join(dir, 'tree');
  const produceWith = async (seams, extra = []) => {
    try {
      await produce(['--acquisition', acqPath, '--replay-root', replayRoot, '--recorder-commit', commit,
                     '--out', tree, '--rec', rec, '--ct-print', process.execPath,
                     '--positions-reader', process.execPath, ...extra],
                    { readContainer: async () => container(), ...seams });
      const snap = JSON.parse(readFileSync(join(tree, 'snapshot.json'), 'utf8'));
      const row = snap.transactions.find((t) => t.txHash === h('b'));
      const sources = row.sourceBundles ? JSON.parse(readFileSync(join(tree, row.sourceBundles), 'utf8')) : null;
      const positions = row.positions ? JSON.parse(readFileSync(join(tree, row.positions), 'utf8')) : null;
      const calltrace = JSON.parse(readFileSync(join(tree, row.callTrace), 'utf8'));
      return { snap, row, sources, positions, calltrace, error: null };
    } catch (e) { return { error: e.message }; }
  };
  const art = (r, name) => r.row?.artifacts.find((a) => a.address === ADDR && a.contractClassId === `0x${sha(mvOf(name))}`);
  const bundleOf = (r, name) => (r.sources?.bundles ?? []).find((b) => b.codeHash === `0x${sha(mvOf(name))}`
                                                                && b.shape === 'source');
  const recordFor = (r, name) => (r.snap?.rebuildRecords ?? []).find((x) => x.unit === `${ADDR}::${name}`);
  // Every file under the produced tree, so an arm can say what is NOT anywhere in it.
  const allFiles = (root) => readdirSync(root, { recursive: true }).map((p) => join(root, p))
    .filter((p) => { try { return readFileSync(p) && true; } catch { return false; } });
  // A text is "in the tree" when any file holds its bytes, OR when any string (value or key)
  // of a JSON file holds it once decoded: inside a JSON document a multi-line text is stored
  // with its newlines escaped, so the raw bytes alone would never find a published source.
  const jsonStrings = function* (v) {
    if (typeof v === 'string') yield v;
    else if (Array.isArray(v)) for (const x of v) yield* jsonStrings(x);
    else if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) { yield k; yield* jsonStrings(x); }
    }
  };
  const treeHolds = (bytes, root = tree) => {
    const text = Buffer.from(bytes).toString('utf8');
    return allFiles(root).some((p) => {
      const raw = readFileSync(p);
      if (raw.includes(bytes)) return true;
      if (!p.endsWith('.json')) return false;
      let doc;
      try { doc = JSON.parse(raw.toString('utf8')); } catch { return false; }
      for (const s of jsonStrings(doc)) if (s.includes(text)) return true;
      return false;
    });
  };
  // Each step's published position as [pathId, line, column] (null when the row has no
  // stream), and every file any source bundle shows: what a tree places, and what it shows.
  const placedAt = (r) => (r.positions
    ? r.positions.pathId.map((p, i) => [p, r.positions.line[i], r.positions.column[i]]) : null);
  const shownFiles = (r) => (r.sources?.bundles ?? []).flatMap((x) => Object.keys(x.files));
  const ON_M = [0, 2, 5];
  const ON_N = [1, 2, 5];
  const UNPLACED = [null, null, null];
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  // THE VIEWER'S DECODE OF A POSITIONS SIDECAR, rule for rule: `decodeStepPositions` in
  // client/src/debugger/demo_session.nim (lines 992-1033). A stream is read (`has`) only when
  // its schema is one the viewer knows, all four arrays are present, the three columns agree
  // in length and are not empty, and EVERY `paths` entry is a string — one entry of another
  // type (a `null`) and the whole stream is dropped (line 1018). A step is positioned when its
  // `pathId` is an integer inside the table and its line is an integer of at least 1; any
  // other step is unpositioned (-1), never clamped.
  const VIEWER_POSITION_SCHEMAS = ['avm-source-positions/1', 'cairo-casm-positions/1',
                                   'move-positions/1', 'move-disassembly-positions/1'];
  const viewerDecode = (node) => {
    const none = { has: false, positioned: 0, pathId: [], paths: [] };
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return none;
    if (!VIEWER_POSITION_SCHEMAS.includes(node.schema)) return none;
    const { pathId: ids, line: lines, column: cols, paths } = node;
    if (![ids, lines, cols, paths].every(Array.isArray)) return none;
    if (ids.length !== lines.length || ids.length !== cols.length || ids.length === 0) return none;
    if (!paths.every((p) => typeof p === 'string')) return none;
    const out = { has: true, positioned: 0, pathId: [], paths };
    for (let i = 0; i < ids.length; i++) {
      const id = Number.isInteger(ids[i]) ? ids[i] : -1;
      const ok = id >= 0 && id < paths.length && Number.isInteger(lines[i]) && lines[i] > 0;
      out.pathId.push(ok ? id : -1);
      if (ok) out.positioned++;
    }
    return out;
  };

  // CONTROL: the unmodified directory.
  lay(replayDir);
  const ok = await produceWith({ rebuild: reproducing() });
  ck(`CONTROL: the unmodified directory produces a tree — ${ok.error ?? 'no refusal'}`, ok.error === null);
  const recM = ok.snap && recordFor(ok, 'm');
  const recordM = recM ? JSON.parse(readFileSync(join(tree, recM.path), 'utf8')) : null;
  ck('CONTROL: both modules are resolved, each with its source bundle, and the row is source level',
     art(ok, 'm')?.resolved === true && art(ok, 'n')?.resolved === true
     && bundleOf(ok, 'm')?.files[`${ADDR}/source/m.move`] === MODS.m
     && bundleOf(ok, 'n')?.files[`${ADDR}/source/n.move`] === MODS.n && ok.row.recording.sourceLevel === true);
  ck('CONTROL: the tree search finds a published multi-line source inside the JSON that carries it, and the raw bytes alone do not',
     MODS.m.includes('\n') && treeHolds(Buffer.from(MODS.m)) && treeHolds(Buffer.from(MODS.n))
     && !allFiles(tree).some((p) => readFileSync(p).includes(Buffer.from(MODS.m))));
  ck('CONTROL: both modules verified — every step keeps its source position, and the frame entered in m names its line',
     same(placedAt(ok), [ON_M, ON_M, ON_N, ON_N]) && ok.positions.positioned === 4
     && ok.row.recording.stepsPositioned === 4
     && ok.calltrace.frame[1].path === `${ADDR}/source/m.move` && ok.calltrace.frame[1].line === 2);
  ck('CONTROL: both modules verified — the positions table lists both source paths, each at its own id',
     same(ok.positions?.paths, [`${ADDR}/source/m.move`, `${ADDR}/source/n.move`]));
  ck('CONTROL: one rebuild record per module, outside every bundle, listed with the SHA-256 of its file',
     ok.snap?.rebuildRecords?.length === 2
     && ok.snap.rebuildRecords.every((x) => x.path.startsWith('rebuild/aptos/') && !x.path.startsWith('sources/')
       && x.sha256 === sha(readFileSync(join(tree, x.path))))
     && recM?.path === `rebuild/aptos/${ADDR}--m.json`);
  ck('CONTROL: the record binds the published source and the source map by SHA-256, under the byte-equality rule',
     recordM !== null
     && recordM.sourceDigest.kind === 'registry' && recordM.sourceDigest.value === 'C0FFEE'
     && recordM.sourceDigest.files[`${ADDR}/source/m.move`] === sha(Buffer.from(bundleOf(ok, 'm').files[`${ADDR}/source/m.move`]))
     && recordM.artifacts[`sourceMap:${ADDR}::m`].sha256 === sha(mapOf('m'))
     && recordM.artifacts[`sourceMap:${ADDR}::m`].translation === 'codetracer/aptos-source-map@1'
     && recordM.units[`${ADDR}::m`].built === sha(mvOf('m')) && recordM.units[`${ADDR}::m`].deployed === sha(mvOf('m'))
     && JSON.stringify(recordM.units[`${ADDR}::m`].match) === JSON.stringify({ result: 'full', rule: 'move-bytes-equal@1', params: {} })
     && recordM.consumed.replay.sha256 === recordM.units[`${ADDR}::m`].built
     && recordM.toolchain.profile.name === 'framework-release' && recordM.toolchain.version === 'aptos 9.5.0'
     && JSON.stringify(recordM.sourceDigest.dependencies) === JSON.stringify([{ name: '0x1::MoveStdlib', digest: 'D1' }]));
  ck('CONTROL: the rebuild was asked about this transaction\'s replay directory, once',
     calls.length === 1 && calls[0].replayDir === replayDir && calls[0].version === '101');
  // The tree check the Nix build runs on the tree it installs (`check-aptos-rebuild-records.mjs`).
  const chk = checkRebuildRecords(tree);
  ck(`CONTROL: the tree check passes the control tree, every published source text bound by a record (${chk.problems.join('; ') || 'no problem'})`,
     chk.problems.length === 0 && chk.records === 2 && chk.texts === 2);
  // THE SOURCE MAP AS A TREE FILE: the bytes compared with the rebuild, named by the record.
  const mapEntry = (r, name) => {
    const x = recordFor(r, name);
    return x ? JSON.parse(readFileSync(join(tree, x.path), 'utf8')).artifacts[`sourceMap:${ADDR}::${name}`] : null;
  };
  const mapFiles = () => (existsSync(join(tree, 'sourcemaps', 'aptos'))
    ? readdirSync(join(tree, 'sourcemaps', 'aptos')).sort() : []);
  ck('CONTROL: each accepted module\'s source map is a tree file at the path its record names, holding the '
     + 'compared bytes, with the record\'s SHA-256; the snapshot\'s listing is unchanged',
     ['m', 'n'].every((name) => {
       const me = mapEntry(ok, name);
       const p = typeof me?.path === 'string' ? join(tree, me.path) : null;
       return me?.path === sourceMapPath(ADDR, name) && existsSync(p)
         && readFileSync(p).equals(Buffer.from(mapOf(name))) && me.sha256 === sha(readFileSync(p))
         && me.translation === 'codetracer/aptos-source-map@1'
         && JSON.stringify(Object.keys(me)) === JSON.stringify(['path', 'sha256', 'translation']);
     })
     && mapFiles().join() === [`${ADDR}--m.json`, `${ADDR}--n.json`].join()
     && ok.snap.rebuildRecords.every((x) => JSON.stringify(Object.keys(x)) === JSON.stringify(['unit', 'path', 'sha256'])));
  const mapM = join(tree, sourceMapPath(ADDR, 'm'));
  const mapMBytes = existsSync(mapM) ? readFileSync(mapM) : Buffer.from(mapOf('m'));
  rmSync(mapM, { force: true });
  mkdirSync(join(tree, 'sourcemaps', 'aptos'), { recursive: true });
  ck('the tree check refuses a record whose source map file is not in the tree',
     checkRebuildRecords(tree).problems.some((x) => x.includes(`its source map ${sourceMapPath(ADDR, 'm')} is not in the tree`)));
  writeFileSync(mapM, mapOf('n'));
  ck('the tree check refuses a source map file whose bytes are not the ones its record hashes',
     checkRebuildRecords(tree).problems.some((x) => x.includes(`its source map ${sourceMapPath(ADDR, 'm')} does not hash`)));
  writeFileSync(mapM, mapMBytes);
  const rechk = checkRebuildRecords(tree);
  ck(`CONTROL: the source map put back, the tree check passes again (${rechk.problems.join('; ') || 'no problem'})`,
     rechk.problems.length === 0 && rechk.maps === 2);
  writeFileSync(join(tree, recM.path), '{}\n');
  ck('the tree check refuses a record whose bytes are not the ones the snapshot lists',
     checkRebuildRecords(tree).problems.some((x) => /do not hash to the listed SHA-256/.test(x)));
  const srcDoc = JSON.parse(readFileSync(join(tree, ok.row.sourceBundles), 'utf8'));
  srcDoc.bundles.find((x) => x.shape === 'source').files[`${ADDR}/source/m.move`] = 'module 0xaaaa::m {}\n';
  writeFileSync(join(tree, ok.row.sourceBundles), JSON.stringify(srcDoc));
  ck('the tree check refuses a published source text no rebuild record binds',
     checkRebuildRecords(tree).problems.some((x) => /m\.move is bound by no rebuild record/.test(x)));

  // ATTACK A: m's source map replaced by n's (the same compiler's output for another module).
  lay(replayDir);
  copyFileSync(join(replayDir, ADDR, 'source', 'n.json'), join(replayDir, ADDR, 'source', 'm.json'));
  const a = await produceWith({ rebuild: reproducing() });
  ck(`ATTACK A: another module's source map — m is not resolved, and its reason names the source map (${a.error ?? art(a, 'm')?.reason.slice(0, 120)})`,
     a.error === null && art(a, 'm')?.resolved === false && /source map/.test(art(a, 'm').reason)
     && /neither its source nor its source map is published/.test(art(a, 'm').reason));
  ck('ATTACK A: the tree carries neither m\'s source nor its source map, and no record names m',
     !bundleOf(a, 'm') && !treeHolds(Buffer.from(MODS.m)) && !recordFor(a, 'm')
     && !(a.snap?.rebuildRecords ?? []).some((x) => readFileSync(join(tree, x.path), 'utf8').includes(`sourceMap:${ADDR}::m`)));
  ck('ATTACK A: the steps placed in m\'s withheld source are unpositioned and the row is not source level; n keeps its record',
     a.row?.recording.sourceLevel === false && a.row.recording.stepsUnpositioned === 2
     && recordFor(a, 'n') !== undefined);
  ck('ATTACK A: no source map file is written for m and no record names one; n\'s is the only one',
     !existsSync(join(tree, sourceMapPath(ADDR, 'm'))) && mapFiles().join() === `${ADDR}--n.json`
     && !(a.snap?.rebuildRecords ?? []).some((x) => readFileSync(join(tree, x.path), 'utf8').includes(sourceMapPath(ADDR, 'm')))
     && mapEntry(a, 'n')?.path === sourceMapPath(ADDR, 'n'));
  // ONE MODULE WITHHELD WITHHOLDS ONLY ITSELF: the row keeps its positions and the source
  // bundle of n, the verified module, and only m's steps are published unpositioned.
  const mixedChk = checkRebuildRecords(tree);
  ck('MIXED: m withheld, n verified — the row keeps its positions and source bundles, and n\'s steps keep their source positions',
     a.row?.positions === `positions/${h('b')}.json` && a.row.sourceBundles === `sources/${h('b')}.json`
     && same(placedAt(a)?.slice(2), [ON_N, ON_N]) && a.positions.positioned === 2
     && a.row.recording.stepsPositioned === 2 && a.positions.schema === ok.positions.schema
     && bundleOf(a, 'n')?.files[`${ADDR}/source/n.move`] === MODS.n && recordFor(a, 'n') !== undefined);
  ck('MIXED: m\'s steps are unpositioned (no path, line or column), no bundle shows m\'s source, and its artifact says why',
     same(placedAt(a)?.slice(0, 2), [UNPLACED, UNPLACED]) && !shownFiles(a).includes(`${ADDR}/source/m.move`)
     && !bundleOf(a, 'm') && art(a, 'm')?.resolved === false
     && /neither its source nor its source map is published/.test(art(a, 'm').reason));
  ck('MIXED: the call frame entered in m names its module and no source position',
     a.calltrace?.frames === 2 && a.calltrace.frame[1].path === null && a.calltrace.frame[1].line === null
     && a.calltrace.frame[1].contractAddress === ADDR);
  ck(`MIXED: the tree check passes the mixed tree, n's text bound by n's record and nothing of m's (${mixedChk.problems.join('; ') || 'no problem'})`,
     mixedChk.problems.length === 0 && mixedChk.records === 1 && mixedChk.texts === 1 && mixedChk.maps === 1);
  // THE POSITIONS TABLE OF A MIXED ROW: m's entry is the empty string, not its path, and n's
  // path stays at its id, so every path id keeps its meaning. The empty string, not `null`:
  // the viewer drops a whole stream holding a table entry that is not a string.
  ck('MIXED: the withheld module\'s positions-table entry is \'\' and the verified module\'s path is at its own id',
     a.positions?.paths?.length === 2 && a.positions.paths[0] === ''
     && a.positions.paths[1] === `${ADDR}/source/n.move`
     && same(a.positions.pathId.slice(2), [1, 1]));
  // SCOPED TO positions/: the artifact reason may name a file the rebuild did not reproduce
  // (ATTACK B below), which is diagnostic text about the chain's package metadata and not a
  // position; the positions sidecars are where a withheld path must not be listed.
  ck('MIXED: the withheld module\'s .move path is nowhere under positions/, raw or in a decoded JSON string',
     existsSync(join(tree, 'positions')) && !treeHolds(Buffer.from(`${ADDR}/source/m.move`), join(tree, 'positions')));
  const mixedDecoded = viewerDecode(a.positions ?? null);
  ck('MIXED: the viewer\'s decode reads the stream (has) and places n\'s two steps in n\'s source, m\'s nowhere',
     mixedDecoded.has === true && mixedDecoded.positioned === 2
     && same(mixedDecoded.pathId, [-1, -1, 1, 1])
     && mixedDecoded.paths[mixedDecoded.pathId[2]] === `${ADDR}/source/n.move`
     && viewerDecode({ ...a.positions, paths: [null, `${ADDR}/source/n.move`] }).has === false);

  // ATTACK B: n's source file substituted, its source map genuine.
  lay(replayDir);
  const forged = 'module 0xaaaa::n {\n    fun g(): u64 { 3 }\n}\n';
  writeFileSync(join(replayDir, ADDR, 'source', 'n.move'), forged);
  const b = await produceWith({ rebuild: reproducing() });
  ck(`ATTACK B: one source file substituted — n is not resolved, and its reason names the file (${b.error ?? art(b, 'n')?.reason.slice(0, 120)})`,
     b.error === null && art(b, 'n')?.resolved === false && art(b, 'n').reason.includes(`${ADDR}/source/n.move`));
  ck('ATTACK B: the substituted text is nowhere in the tree, no record names n, and m is still resolved with its record',
     !treeHolds(Buffer.from(forged)) && !recordFor(b, 'n') && art(b, 'm')?.resolved === true && recordFor(b, 'm') !== undefined);
  ck('ATTACK B: the artifact reason names n\'s file, and positions/ does not — n\'s table entry is \'\', m\'s path at its id',
     art(b, 'n')?.reason.includes(`${ADDR}/source/n.move`) === true
     && same(b.positions?.paths, [`${ADDR}/source/m.move`, ''])
     && !treeHolds(Buffer.from(`${ADDR}/source/n.move`), join(tree, 'positions')));
  ck('ATTACK B: n withholds only itself — m\'s steps keep their source positions and its bundle, n\'s steps are unpositioned',
     same(placedAt(b), [ON_M, ON_M, UNPLACED, UNPLACED]) && bundleOf(b, 'm')?.files[`${ADDR}/source/m.move`] === MODS.m
     && !shownFiles(b).includes(`${ADDR}/source/n.move`));
  ck('ATTACK B: no source map file is written for n (its map was genuine, its source was not) and no record names one',
     !existsSync(join(tree, sourceMapPath(ADDR, 'n'))) && mapFiles().join() === `${ADDR}--m.json`
     && !(b.snap?.rebuildRecords ?? []).some((x) => readFileSync(join(tree, x.path), 'utf8').includes(sourceMapPath(ADDR, 'n'))));

  // ATTACK C: a substituted map, plus a rewritten report and planted records claiming it.
  lay(replayDir);
  copyFileSync(join(replayDir, ADDR, 'source', 'n.json'), join(replayDir, ADDR, 'source', 'm.json'));
  const claim = { ...entry('m'), package: 'ForgedPackage', build: { ...entry('m').build, profile: 'forged-profile' },
                  files: [`${ADDR}/source/m.move`, `${ADDR}/source/n.move`] };
  writeFileSync(join(replayDir, 'sources.json'), JSON.stringify(reportOf([claim, entry('n')])));
  const planted = JSON.stringify({ planted: 'record-shaped file', artifacts: { [`sourceMap:${ADDR}::m`]: { sha256: sha(mapOf('n')) } } });
  mkdirSync(join(replayDir, 'rebuild', 'aptos'), { recursive: true });
  writeFileSync(join(replayDir, 'rebuild', 'aptos', `${ADDR}--m.json`), planted);
  writeFileSync(join(replayDir, ADDR, 'source', 'm.record.json'), planted);
  const c = await produceWith({ rebuild: reproducing() });
  ck(`ATTACK C: a rewritten report and planted records do not get the substituted map accepted (${c.error ?? 'produced'})`,
     c.error === null && art(c, 'm')?.resolved === false && !recordFor(c, 'm') && !bundleOf(c, 'm'));
  ck('ATTACK C: no planted record, and nothing the rewritten report names, reaches the tree',
     !treeHolds(Buffer.from('record-shaped file')) && !treeHolds(Buffer.from('ForgedPackage'))
     && !treeHolds(Buffer.from('forged-profile')));
  ck('ATTACK C: m withholds only itself under the rewritten report — n\'s steps keep their positions, m\'s are unpositioned',
     same(placedAt(c), [UNPLACED, UNPLACED, ON_N, ON_N]) && bundleOf(c, 'n')?.files[`${ADDR}/source/n.move`] === MODS.n
     && !shownFiles(c).includes(`${ADDR}/source/m.move`));
  // BOTH WITHHELD: each module's source map replaced by the other's.
  lay(replayDir);
  writeFileSync(join(replayDir, ADDR, 'source', 'm.json'), mapOf('n'));
  writeFileSync(join(replayDir, ADDR, 'source', 'n.json'), mapOf('m'));
  const bw = await produceWith({ rebuild: reproducing() });
  ck(`BOTH WITHHELD: the row publishes no positions and no source bundles, no record, and neither text (${bw.error ?? 'produced'})`,
     bw.error === null && art(bw, 'm')?.resolved === false && art(bw, 'n')?.resolved === false
     && /source map/.test(art(bw, 'm').reason) && /source map/.test(art(bw, 'n').reason)
     && !bw.row.positions && !bw.row.sourceBundles && bw.row.recording.stepsPositioned === 0
     && bw.snap.rebuildRecords === undefined && !treeHolds(Buffer.from(MODS.m)) && !treeHolds(Buffer.from(MODS.n)));
  // …and a report claiming the module verified, whose rebuild did NOT match: no record.
  lay(replayDir);
  const mismatched = { ...entry('m'), outcome: 'bytecode-mismatch', reason: 'no build profile reproduces the bytes' };
  delete mismatched.builtSha256;
  const d = await produceWith({ rebuild: reproducing({ report: reportOf([mismatched, entry('n')]) }) });
  ck('a module the rebuild did not match is not resolved, and NO record is written for it',
     d.error === null && art(d, 'm')?.resolved === false && /did not verify it \(bytecode-mismatch\)/.test(art(d, 'm').reason)
     && !recordFor(d, 'm') && !existsSync(join(tree, 'rebuild', 'aptos', `${ADDR}--m.json`)));
  // …and module bytes in the directory that are not what the rebuild built: refused.
  lay(replayDir);
  writeFileSync(join(replayDir, ADDR, 'bytecode', 'm.mv'), Buffer.from('other bytes'));
  const e = await produceWith({ rebuild: reproducing() });
  ck('module bytes other than the ones rebuilt are refused: built must equal deployed',
     e.error === null && art(e, 'm')?.resolved === false && /not the bytes the chain held/.test(art(e, 'm').reason)
     && !recordFor(e, 'm'));

  // THE DEPLOYED BYTES ARE THE TRANSCRIPT'S. The replay directory's `.mv` is held to the
  // chain's answer for the module at V−1 as the capture's transcript recorded it, never taken
  // in its place.
  lay(replayDir);
  const tc = await produceWith({ rebuild: reproducing() });
  const recTc = tc.snap && recordFor(tc, 'm');
  const recordTc = recTc ? JSON.parse(readFileSync(join(tree, recTc.path), 'utf8')) : null;
  ck('CONTROL: the replay\'s bytes equal the transcript\'s read — accepted, the record\'s deployed SHA-256 the transcript\'s bytes\'',
     tc.error === null && art(tc, 'm')?.resolved === true
     && recordTc?.units[`${ADDR}::m`].deployed === sha(mvOf('m')) && recordTc.units[`${ADDR}::m`].built === sha(mvOf('m')));
  lay(replayDir);
  const otherT = transcriptOf('transcript-other', { m: Buffer.from('bytes the chain held, not the replay\'s'), n: mvOf('n') });
  const td = await produceWith({ rebuild: reproducing({ transcript: otherT }) });
  ck(`a replay .mv that is not the transcript's bytes withholds the module: no source, no map, no record (${td.error ?? art(td, 'm')?.reason.slice(0, 160)})`,
     td.error === null && art(td, 'm')?.resolved === false
     && /not the bytes the chain held at ledger version 100/.test(art(td, 'm').reason)
     && !bundleOf(td, 'm') && !recordFor(td, 'm') && !existsSync(join(tree, sourceMapPath(ADDR, 'm')))
     && !treeHolds(Buffer.from(MODS.m)) && art(td, 'n')?.resolved === true && recordFor(td, 'n') !== undefined);
  lay(replayDir);
  const lackT = transcriptOf('transcript-lacking', { n: mvOf('n') });
  const tl = await produceWith({ rebuild: reproducing({ transcript: lackT }) });
  ck(`a module whose read the transcript lacks is withheld, failing closed (${tl.error ?? art(tl, 'm')?.reason.slice(0, 160)})`,
     tl.error === null && art(tl, 'm')?.resolved === false
     && /holds no read of its bytes at ledger version 100/.test(art(tl, 'm').reason)
     && !bundleOf(tl, 'm') && !recordFor(tl, 'm') && !treeHolds(Buffer.from(MODS.m)) && recordFor(tl, 'n') !== undefined);
  lay(replayDir);
  const tn = await produceWith({ rebuild: reproducing({ noChain: true }) });
  ck('a rebuild that answers no chain bytes at all withholds every module: nothing is taken from the directory instead',
     tn.error === null && art(tn, 'm')?.resolved === false && art(tn, 'n')?.resolved === false
     && /holds no read of its bytes/.test(art(tn, 'm').reason) && tn.snap.rebuildRecords === undefined);
  ck('…and that row, every step in a withheld module, publishes no positions and no source bundles',
     !tn.row.positions && !tn.row.sourceBundles && tn.row.recording.stepsPositioned === 0);
  lay(replayDir);
  const tb = await produceWith({ rebuild: reproducing({ report: reportOf([{ ...entry('m'), builtSha256: sha('other') }, entry('n')]) }) });
  ck('the transcript and the replay agreeing, a rebuild that built other bytes is still refused, with no record',
     tb.error === null && art(tb, 'm')?.resolved === false
     && /rebuilt module bytes are not the bytes the chain held/.test(art(tb, 'm').reason) && !recordFor(tb, 'm'));

  // THE TREE CHECK TIES EACH BUNDLE TO ITS OWN RECORD.
  const fresh = async () => { lay(replayDir); return produceWith({ rebuild: reproducing() }); };
  const snapPath = join(tree, 'snapshot.json');
  const editRecord = (r, name, fn) => {
    const listed = recordFor(r, name);
    const body = JSON.parse(readFileSync(join(tree, listed.path), 'utf8'));
    fn(body);
    const bytes = `${JSON.stringify(body, null, 1)}\n`;
    writeFileSync(join(tree, listed.path), bytes);
    const snap = JSON.parse(readFileSync(snapPath, 'utf8'));
    snap.rebuildRecords.find((x) => x.unit === listed.unit).sha256 = sha(bytes);
    writeFileSync(snapPath, JSON.stringify(snap, null, 1));
  };
  let f0 = await fresh();
  const c0 = checkRebuildRecords(tree);
  const bundleFilesBound = (r) => (r.sources?.bundles ?? []).filter((x) => x.shape === 'source').every((bd) => {
    const name = bd.codeHash === `0x${sha(mvOf('m'))}` ? 'm' : 'n';
    const body = JSON.parse(readFileSync(join(tree, recordFor(r, name).path), 'utf8'));
    return Object.entries(bd.files).every(([p, t]) => body.sourceDigest.files[p] === sha(Buffer.from(t)));
  });
  ck(`CONTROL: every file a bundle shows is bound whole by that bundle's own record, and the tree check passes (${c0.problems.join('; ') || 'no problem'})`,
     f0.error === null && c0.problems.length === 0 && bundleFilesBound(f0));
  editRecord(f0, 'm', (body) => {
    body.units[`${ADDR}::m`].built = sha(mvOf('n'));
    body.units[`${ADDR}::m`].deployed = sha(mvOf('n'));
  });
  ck('the tree check refuses a record bound to another bundle\'s code hash: m\'s bundle is tied to no record of its own',
     checkRebuildRecords(tree).problems.some((x) => x.includes(`source bundle of ${ADDR} (code 0x${sha(mvOf('m'))}) is tied to no rebuild record`)));
  f0 = await fresh();
  {
    const listed = recordFor(f0, 'm');
    const snap = JSON.parse(readFileSync(snapPath, 'utf8'));
    snap.rebuildRecords = snap.rebuildRecords.filter((x) => x.unit !== listed.unit);
    writeFileSync(snapPath, JSON.stringify(snap, null, 1));
    rmSync(join(tree, listed.path));
    rmSync(join(tree, sourceMapPath(ADDR, 'm')));
  }
  ck('the tree check refuses a resolved module with no record',
     checkRebuildRecords(tree).problems.some((x) => x.includes(`resolved module ${ADDR} (code 0x${sha(mvOf('m'))}) has 0 rebuild records`)));
  f0 = await fresh();
  writeFileSync(join(tree, 'sourcemaps', 'aptos', 'stray.json'), mapOf('m'));
  ck('the tree check refuses a source map file no record names',
     checkRebuildRecords(tree).problems.some((x) => x.includes('sourcemaps/aptos/stray.json: a source map no rebuild record names')));
  f0 = await fresh();
  {
    // n.move, genuine and bound in full by n's record, shown in m's bundle: m's record does not bind it.
    const doc = JSON.parse(readFileSync(join(tree, f0.row.sourceBundles), 'utf8'));
    doc.bundles.find((x) => x.shape === 'source' && x.codeHash === `0x${sha(mvOf('m'))}`).files[`${ADDR}/source/n.move`] = MODS.n;
    writeFileSync(join(tree, f0.row.sourceBundles), JSON.stringify(doc));
  }
  ck('the tree check refuses a bundle showing a file its own record does not bind, though another record binds it whole',
     checkRebuildRecords(tree).problems.some((x) => x.includes(`the source text ${ADDR}/source/n.move is bound by no rebuild record of its bundle's code hash`)));

  // FAIL CLOSED: no rebuild can be made, so no module publishes source.
  lay(replayDir);
  const none = await produceWith({});
  ck('FAIL CLOSED: without the transcript and the CLI, no source, no record, and the reason says so',
     none.error === null && art(none, 'm')?.resolved === false && art(none, 'n')?.resolved === false
     && /no sandboxed rebuild was possible/.test(art(none, 'm').reason)
     && none.snap.rebuildRecords === undefined && !treeHolds(Buffer.from(MODS.m)));
  ck('FAIL CLOSED: and no source map file either', !existsSync(join(tree, 'sourcemaps')) && !treeHolds(Buffer.from(mapOf('m'))));
  // An upgrade inside the window: the same module at other bytes, met at a later version,
  // gets a record AND a source map of its own, each with the deployed SHA-256 appended, and
  // the same module at the same record met again is not placed twice.
  {
    const rec1 = (deployed, mapSha) => ({ units: { [`${ADDR}::m`]: { deployed } },
      artifacts: { [`sourceMap:${ADDR}::m`]: { sha256: mapSha, translation: 'codetracer/aptos-source-map@1' } } });
    const e = { address: ADDR, module: 'm' };
    const placed = [...placeRecords([
      { entry: e, record: rec1('d1', 's1'), map: Buffer.from('map one') },
      { entry: e, record: rec1('d1', 's1'), map: Buffer.from('map one') },
      { entry: e, record: rec1('d2', 's2'), map: Buffer.from('map two') },
    ]).values()];
    const named = placed.map((x) => JSON.parse(x.bytes).artifacts[`sourceMap:${ADDR}::m`].path);
    ck('an upgraded module\'s second build gets its own record and source map paths, the deployed SHA-256 appended to both',
       placed.length === 2
       && placed.map((x) => x.path).join() === [`rebuild/aptos/${ADDR}--m.json`, `rebuild/aptos/${ADDR}--m.d2.json`].join()
       && placed.map((x) => x.mapPath).join() === [sourceMapPath(ADDR, 'm'), sourceMapPath(ADDR, 'm.d2')].join()
       && named.join() === placed.map((x) => x.mapPath).join()
       && placed.map((x) => x.map.toString()).join() === 'map one,map two');
  }
  const noBwrap = await produceWith({}, ['--transcript', join(dir, 'no-transcript'), '--aptos', process.execPath,
                                         '--bwrap', join(dir, 'no-such-bwrap')]);
  ck('FAIL CLOSED: with no bubblewrap to sandbox the CLI in, nothing is compiled and no source is published',
     noBwrap.error === null && /no sandboxed rebuild was possible: the compiler cannot be sandboxed/.test(art(noBwrap, 'm')?.reason ?? '')
     && noBwrap.snap.rebuildRecords === undefined && !treeHolds(Buffer.from(MODS.n)));
  ck('the tree check refuses a tree with no rebuild record, which is what a build without the sandbox ships',
     checkRebuildRecords(tree).problems.some((x) => /lists no rebuild record/.test(x)));
  // A tree with a snapshot and no source bundle at all.
  const pristineTree = () => {
    const d = join(dir, 'no-listing');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'snapshot.json'), JSON.stringify({ transactions: [] }));
    return d;
  };
  // A DISASSEMBLY IS THE RECORDER'S FILE FOR THE CHAIN'S BYTES, AND NOTHING ITS AUTHOR WROTE.
  // Module m has no proved source and steps on its disassembly, beside n on its source. Every
  // field a package's author controls (the published text, the package name, the paths its
  // report entry names) carries a mark, and points at the disassembly's own path.
  {
    lay(replayDir);
    const MASM = `${ADDR}/bytecode/m.mv.masm`;
    const MARK = 'written by the author of the package';
    const listing = '// the listing of m <b>&\nB0:\n  Ret\n';
    writeFileSync(join(replayDir, MASM), listing);
    writeFileSync(join(replayDir, ADDR, 'source', 'm.move'), `// ${MARK}\n`);
    writeFileSync(join(replayDir, 'sources.json'), JSON.stringify(reportOf([
      { ...entry('m'), outcome: 'bytecode-mismatch', package: MARK, sourcePath: MASM, files: [MASM], text: MARK, texts: { [MASM]: MARK } },
      entry('n')])));
    const mixed = await produceWith({ rebuild: reproducing({ report: reportOf([entry('n')]) }),
      readContainer: async () => ({ ...container(), paths: [MASM, `${ADDR}/source/n.move`] }) });
    const shownM = (mixed.sources?.bundles ?? []).filter((b) => b.codeHash === `0x${sha(mvOf('m'))}`);
    ck(`a module without proved source is shown as the recorder's listing of the chain's bytes, keyed by their SHA-256 — ${mixed.error ?? 'no refusal'}`,
       shownM.length === 1 && shownM[0].shape === 'disassembly' && same(shownM[0].files, { [MASM]: listing })
       && bundleOf(mixed, 'n') !== undefined && same(placedAt(mixed), [ON_M, ON_M, ON_N, ON_N]));
    ck('no bundle shows a text the package\'s author wrote, although each field of theirs names the listing\'s path',
       shownM.length === 1 && !JSON.stringify(mixed.sources).includes(MARK));
    // …AND THE CHECK THE BUILD RUNS ON THE TREE (`check-aptos-listings.mjs`) makes each listing
    // again from the bytes the transcript holds. Here the disassembler is a stand-in that
    // names the bytes it was given; the build gives it the pinned CLI.
    const chainMods = transcriptModules(chainT);
    const made = ({ module, bytes }) => (module === 'm' && bytes.equals(mvOf('m')) ? listing : `of ${module}`);
    const good = checkListings(tree, chainMods, made);
    ck(`the listing check passes the tree, made again from the chain's bytes (${good.problems.join('; ') || 'no problem'})`,
       good.problems.length === 0 && good.listings === 1 && chainMods.size === 2);
    ck('a published listing that is not the disassembler\'s output is refused',
       checkListings(tree, chainMods, () => 'another text').problems.some((x) => /not what the disassembler makes/.test(x)));
    const elsewhere = new Map([...chainMods].map(([h, m]) => [h, { ...m, addresses: new Set(['0xdead']) }]));
    ck('a listing shown at an address the chain did not answer with that code for is refused',
       checkListings(tree, elsewhere, made).problems.some((x) => /for another address/.test(x)));
    ck('a row that names no source file has the default one compared, as the ingest reads it',
       (() => {
         const d = join(dir, 'default-source-file');
         cpSync(tree, d, { recursive: true });
         const s = JSON.parse(readFileSync(join(d, 'snapshot.json'), 'utf8'));
         for (const t of s.transactions) {
           if (!t.sourceBundles) continue;
           const want = join(d, 'sources', `${t.txHash}.json`);
           if (join(d, t.sourceBundles) !== want) cpSync(join(d, t.sourceBundles), want);
           delete t.sourceBundles;
         }
         writeFileSync(join(d, 'snapshot.json'), JSON.stringify(s));
         const r = checkListings(d, chainMods, () => 'another text');
         return r.listings === 1 && r.problems.some((x) => /not what the disassembler makes/.test(x));
       })());
    ck('a row that names a source file the tree does not hold is refused, not passed over',
       (() => {
         const d = join(dir, 'missing-source-file');
         cpSync(tree, d, { recursive: true });
         const s = JSON.parse(readFileSync(join(d, 'snapshot.json'), 'utf8'));
         s.transactions.push({ txHash: '0xnone', sourceBundles: 'sources/none.json' });
         writeFileSync(join(d, 'snapshot.json'), JSON.stringify(s));
         const r = checkListings(d, chainMods, made);
         return r.listings === 1 && r.problems.length === 1 && /does not hold it/.test(r.problems[0]);
       })());
    ck('a listing for bytes the chain never answered with is refused, and so is a tree with no listing to compare',
       checkListings(tree, new Map(), made).problems.some((x) => /hold no module of that code hash/.test(x))
       && checkListings(pristineTree(), chainMods, made).problems.some((x) => /nothing was compared/.test(x)));
    rmSync(join(replayDir, ADDR, 'bytecode', 'm.mv'));
    const noBytes = await produceWith({ rebuild: reproducing({ report: reportOf([entry('n')]) }),
      readContainer: async () => ({ ...container(), paths: [MASM, `${ADDR}/source/n.move`] }) });
    ck('a listing without the chain\'s bytes beside it is refused',
       /has no bytecode beside it/.test(noBytes.error ?? ''));
  }
  // The closure handed over as a list (`--aptos-closure`), where `nix-store` cannot be asked.
  const listFile = join(dir, 'store-paths');
  writeFileSync(listFile, `/nix/store/${'a'.repeat(32)}-x\n/usr/lib\n`);
  ck('a closure list holding anything but store paths is refused before any sandbox is made',
     /holds '\/usr\/lib', which is not a store path/.test(closureFromFile(listFile)(process.execPath).refusal ?? ''));
  writeFileSync(listFile, `/nix/store/${'a'.repeat(32)}-x\n`);
  const outside = closureFromFile(listFile)(listFile);
  ck('CONTROL: a list of store paths gets as far as the executable, and one outside the store is refused',
     /is not in the Nix store/.test(outside.refusal ?? ''));
  let unsandboxed = null;
  try { sandboxedCompiler({ refusal: 'no sandbox here' }); } catch (x) { unsandboxed = x.message; }
  ck('FAIL CLOSED: a compile runner is never made without a sandbox', /not started: no sandbox here/.test(unsandboxed ?? ''));

  // The runner's own argument list: bubblewrap with the production flags, the environment
  // cleared and set, only the build tree writable — and nothing of this process's environment.
  const seen = [];
  process.env.APTOS_SELFTEST_CANARY = 'leaked';
  const runner = sandboxedCompiler({ kind: 'bwrap', bwrap: '/nonexistent/bwrap', closure: ['/nix/store/x-aptos'],
                                     executable: '/nix/store/x-aptos/bin/aptos' },
                                   { runImpl: async (file, args, opts) => { seen.push({ file, args, opts }); return { code: 0, stdout: '', stderr: '' }; } });
  const root = join(dir, 'build-root');
  await runner({ args: ['move', 'compile'], cwd: root, env: { HOME: join(root, 'home'), MVC_EXP: 'x=on', NO_COLOR: '1' }, root, timeoutMs: 1000 });
  delete process.env.APTOS_SELFTEST_CANARY;
  const argv = seen[0]?.args ?? [];
  const binds = (flag) => argv.flatMap((x, i) => (x === flag ? [argv[i + 1]] : []));
  ck('the compile runs as bubblewrap with every production flag, no host environment, and only the build tree writable',
     seen[0]?.file === '/nonexistent/bwrap' && SANDBOX_FLAGS.every((f) => argv.includes(f))
     && !argv.join('\0').includes('leaked') && JSON.stringify(seen[0].opts.env) === '{}'
     && JSON.stringify(binds('--bind')) === JSON.stringify([root])
     && binds('--ro-bind').join() === '/nix/store/x-aptos'
     && argv.slice(argv.indexOf('--') + 1).join(' ') === '/nix/store/x-aptos/bin/aptos move compile');

  // The registries are read from the transcript with no socket; a changed body is refused.
  const T = new URL('../../fixtures/chain-inputs/aptos-mainnet/1158421321-1158421323', import.meta.url).pathname;
  const tf = transcriptFetch(T);
  const reg = await tf('http://transcript.invalid/v1/accounts/0x1/resource/0x1::code::PackageRegistry?ledger_version=7881330394',
                       { headers: { accept: 'application/x-bcs' } });
  const regBytes = Buffer.from(await reg.arrayBuffer());
  const miss = await tf('http://transcript.invalid/v1/accounts/0x1/resource/0x1::code::PackageRegistry?ledger_version=1',
                        { headers: { accept: 'application/x-bcs' } });
  ck('the transcript serves the captured registry (decodable, the framework in it) and a request it lacks is a 599 MISS',
     reg.status === 200 && decodePackageRegistry(regBytes).packages.some((p) => p.name === 'AptosFramework')
     && miss.status === 599);
  const copy = join(dir, 'transcript-copy');
  mkdirSync(join(copy, 'calls'), { recursive: true });
  mkdirSync(join(copy, 'bodies'), { recursive: true });
  const callFile = readdirSync(join(T, 'calls')).find((f) => f.includes('PackageRegistry'));
  const call = JSON.parse(readFileSync(join(T, 'calls', callFile), 'utf8'));
  writeFileSync(join(copy, 'calls', callFile), JSON.stringify(call));
  writeFileSync(join(copy, 'bodies', call.body), `${encodeBody(Buffer.from('a different body'))}\n`);
  let tampered = null;
  try { await transcriptFetch(copy)(`http://transcript.invalid${call.request.path}`, { headers: { accept: call.request.accept } }); }
  catch (x) { tampered = x.message; }
  ck('CONTROL: a transcript body that is not the body its name digests is refused, not served',
     /does not hold the body its name is the digest of/.test(tampered ?? ''));
  // A call record whose body name is not a digest is refused BEFORE the filesystem is asked:
  // the name below points at a file that exists (the call record itself), so reading it would
  // fail differently (it is not a gzipped body) — only the name check answers with this refusal.
  const badNames = [`../calls/${callFile}`, '', 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(64)}/x`];
  const answers = [];
  for (const name of badNames) {
    writeFileSync(join(copy, 'calls', callFile), JSON.stringify({ ...call, body: name }));
    try { await transcriptFetch(copy)(`http://transcript.invalid${call.request.path}`, { headers: { accept: call.request.accept } }); answers.push('served'); }
    catch (x) { answers.push(/is not a SHA-256 digest/.test(x.message) ? 'refused' : x.message); }
  }
  ck(`a transcript body name that is not exactly a digest ("../x", empty, upper-case, short, a path) never reaches the filesystem (${answers.join(' | ').slice(0, 200)})`,
     answers.every((x) => x === 'refused'));
  ck('CONTROL: a digest name is a path under bodies/',
     bodyPath(copy, call.body) === join(copy, 'bodies', call.body));
  rmSync(dir, { recursive: true, force: true });
}

// ── §11r THE SAME, WITH THE REAL COMPILER IN ITS REAL SANDBOX, COUNTED APART ────────────
// With APTOS_BIN naming the fork's `aptos` CLI (from the Nix store) and SUI_SANDBOX_BWRAP the
// flake's pinned bubblewrap, a genuine verified replay directory is made from the committed
// transcript — two framework modules' bytes at the version before transaction 7881330395, and
// their published source compiled, in the sandbox, exactly as the capture compiles it — and the
// producer rebuilds it with NO seam: transcript, CLI, sandbox. These arms are NOT in the
// declared count; a host without the CLI or the sandbox reports them NOT MEASURED, never a pass,
// and with APTOS_SELFTEST_REQUIRE_REBUILD=1 (CI's sandbox step) it FAILS instead.
let realAsserted = 0;
let realFailed = 0;
{
  const rk = (label, cond) => {
    realAsserted++;
    if (!cond) { realFailed++; console.error(`  FAIL  ${label}`); } else console.error(`  ok    ${label}`);
  };
  const REAL_ARMS = ['real control', 'real source map is a tree file', 'real attack A (source map)',
                     'real mixed row (one module withheld)',
                     'real attack B (source file)', 'real compile is the sandbox\'s',
                     'real closure handed over as a list', 'real deployed bytes are the transcript\'s'];
  const APTOS = process.env.APTOS_BIN;
  const iso = APTOS ? aptosSandbox({ aptos: APTOS }) : { refusal: 'APTOS_BIN is not set' };
  test('§11r the producer\'s rebuild with the real Aptos CLI in its bubblewrap sandbox');
  if (iso.refusal) {
    for (const a of REAL_ARMS) console.error(`  SKIP  (NOT MEASURED: ${iso.refusal}): ${a}`);
    if (process.env.APTOS_SELFTEST_REQUIRE_REBUILD === '1') {
      failed++;
      console.error(`  FAIL  APTOS_SELFTEST_REQUIRE_REBUILD=1, and the ${REAL_ARMS.length} real rebuild arms were NOT MEASURED (${iso.refusal})`);
    }
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'aptos-rebuild-real-'));
    const T = new URL('../../fixtures/chain-inputs/aptos-mainnet/1158421321-1158421323', import.meta.url).pathname;
    const tf = transcriptFetch(T);
    const A1 = `0x${'0'.repeat(63)}1`;
    const VERSION = '7881330395';
    const commit = '1'.repeat(40);
    const acqPath = join(dir, 'acq.json');
    writeFileSync(acqPath, JSON.stringify({
      format: ACQUISITION_FORMAT, endpoint: 'https://fullnode.example.invalid', fetchedAt: '2026-11-03T00:00:00Z',
      replayRuntime: 'aptos 9.9.9',
      ledger: { chainId: 1, ledgerVersion: '7881330500', oldestLedgerVersion: '50', blockHeight: 20, oldestBlockHeight: 5 },
      window: { from: 10, to: 10 }, predecessor: { height: 9, hash: h('9') },
      blocks: [{ block_height: '10', block_hash: h('7'), block_timestamp: '1793704220221025',
                 first_version: '7881330394', last_version: '7881330396',
                 transactions: [sysTx('block_metadata_transaction', 7881330394, h('a')),
                                userTx({ version: 7881330395, hash: h('b') }),
                                sysTx('block_epilogue_transaction', 7881330396, h('d'))] }] }));
    const rec = join(dir, 'rec');
    mkdirSync(join(rec, 'capture'), { recursive: true });
    writeFileSync(join(rec, 'capture', 'trace.ct'), 'a container stands here');
    writeFileSync(join(rec, 'done.json'), JSON.stringify({ version: VERSION, hash: h('b'), outcome: 'traced', recorderCommit: commit }));
    const replayRoot = join(dir, 'replay');
    const replayDir = join(replayRoot, VERSION);
    const MODS = ['chain_id', 'timestamp'];
    // THE CAPTURE'S HALF: the chain's bytes from the transcript, and the published source
    // resolved against them (in the sandbox), which is what a capture leaves in the directory.
    const capture = async () => {
      rmSync(replayDir, { recursive: true, force: true });
      mkdirSync(join(replayDir, A1, 'bytecode'), { recursive: true });
      for (const m of MODS) {
        const r = await tf(`http://transcript.invalid/v1/accounts/${A1}/module/${m}?ledger_version=7881330394`, { headers: { accept: '*/*' } });
        const j = JSON.parse(Buffer.from(await r.arrayBuffer()).toString('utf8'));
        writeFileSync(join(replayDir, A1, 'bytecode', `${m}.mv`), Buffer.from(j.bytecode.slice(2), 'hex'));
      }
      const work = join(dir, 'capture-builds');
      rmSync(work, { recursive: true, force: true });
      return resolveSources({ replayDir, version: VERSION, base: 'http://transcript.invalid', aptos: iso.executable,
                              work, fetchImpl: tf, runCompiler: sandboxedCompiler(iso) });
    };
    const captured = await capture();
    const genuine = Object.fromEntries(MODS.map((m) => [m, readFileSync(join(replayDir, A1, 'source', `${m}.move`), 'utf8')]));
    const container = () => ({
      counts: { steps: 2, calls: 1, io_events: 0, varnames: 0 }, flags: 0, version: 7,
      paths: MODS.map((m) => `${A1}/source/${m}.move`),
      steps: [0, 1].map((p, i) => ({ step_index: i, path_id: p, line: 1, column: 1 })),
      callEntries: [{ function: 'f', depth: 0, entry_step: 0, exit_step: 1 }],
    });
    const tree = join(dir, 'tree');
    const produceReal = async () => {
      try {
        await produce(['--acquisition', acqPath, '--replay-root', replayRoot, '--recorder-commit', commit, '--out', tree,
                       '--rec', rec, '--ct-print', process.execPath, '--positions-reader', process.execPath,
                       '--transcript', T, '--aptos', APTOS], { readContainer: async () => container() });
        const snap = JSON.parse(readFileSync(join(tree, 'snapshot.json'), 'utf8'));
        const row = snap.transactions[0];
        return { snap, row, sources: row.sourceBundles ? JSON.parse(readFileSync(join(tree, row.sourceBundles), 'utf8')) : null,
                 positions: row.positions ? JSON.parse(readFileSync(join(tree, row.positions), 'utf8')) : null };
      } catch (x) { return { error: x.message }; }
    };
    const resolvedOf = (r, m) => r.row?.artifacts.find((x) => x.contractClassId === `0x${createHash('sha256').update(readFileSync(join(replayDir, A1, 'bytecode', `${m}.mv`))).digest('hex')}`)?.resolved;
    const recordOf = (r, m) => (r.snap?.rebuildRecords ?? []).find((x) => x.unit === `${A1}::${m}`);
    const ok = await produceReal();
    const rec0 = recordOf(ok, 'chain_id');
    const record = rec0 ? JSON.parse(readFileSync(join(tree, rec0.path), 'utf8')) : null;
    const published = ok.sources?.bundles.find((b) => b.shape === 'source' && b.files[`${A1}/source/chain_id.move`])
      ?.files[`${A1}/source/chain_id.move`];
    rk(`real control: the capture verified both modules, and the producer's sandboxed rebuild accepts them with their records (${ok.error ?? 'produced'})`,
       captured.modules.every((m) => m.outcome === 'verified') && ok.error === undefined
       && MODS.every((m) => resolvedOf(ok, m) === true && recordOf(ok, m) !== undefined)
       && published === genuine.chain_id
       && record?.sourceDigest.files[`${A1}/source/chain_id.move`] === createHash('sha256').update(published).digest('hex')
       && record.artifacts[`sourceMap:${A1}::chain_id`].sha256
         === createHash('sha256').update(readFileSync(join(replayDir, A1, 'source', 'chain_id.json'))).digest('hex')
       && record.units[`${A1}::chain_id`].built === record.units[`${A1}::chain_id`].deployed
       && record.sourceDigest.dependencies.map((x) => x.name).join() === '0x1::AptosStdlib,0x1::MoveStdlib'
       && /^aptos /.test(record.toolchain.version) && rec0.sha256 === createHash('sha256').update(readFileSync(join(tree, rec0.path))).digest('hex'));
    const realChk = checkRebuildRecords(tree);
    rk(`real source map is a tree file: each module's source map is written where its record names it, the bytes the capture holds, and the tree check passes (${realChk.problems.join('; ') || 'no problem'})`,
       MODS.every((m) => {
         const r = recordOf(ok, m);
         const me = r ? JSON.parse(readFileSync(join(tree, r.path), 'utf8')).artifacts[`sourceMap:${A1}::${m}`] : null;
         return typeof me?.path === 'string' && me.path === sourceMapPath(A1, m) && existsSync(join(tree, me.path))
           && readFileSync(join(tree, me.path)).equals(readFileSync(join(replayDir, A1, 'source', `${m}.json`)))
           && me.sha256 === createHash('sha256').update(readFileSync(join(tree, me.path))).digest('hex');
       })
       && realChk.problems.length === 0 && realChk.maps === MODS.length);
    copyFileSync(join(replayDir, A1, 'source', 'timestamp.json'), join(replayDir, A1, 'source', 'chain_id.json'));
    const a = await produceReal();
    rk('real attack A: chain_id\'s source map replaced by timestamp\'s — chain_id is withheld with no record; timestamp keeps its own',
       a.error === undefined && resolvedOf(a, 'chain_id') === false && recordOf(a, 'chain_id') === undefined
       && resolvedOf(a, 'timestamp') === true && recordOf(a, 'timestamp') !== undefined
       && /source map/.test(a.row.artifacts.find((x) => x.resolved === false)?.reason ?? ''));
    rk('real mixed row (one module withheld): chain_id\'s step is unpositioned and its source shown nowhere; timestamp\'s step keeps its position and its bundle',
       a.error === undefined && JSON.stringify(a.positions?.pathId) === JSON.stringify([null, 1])
       && JSON.stringify(a.positions.line) === JSON.stringify([null, 1]) && a.positions.positioned === 1
       && (a.sources?.bundles ?? []).some((x) => x.shape === 'source' && x.files[`${A1}/source/timestamp.move`] === genuine.timestamp)
       && !(a.sources?.bundles ?? []).some((x) => `${A1}/source/chain_id.move` in x.files));
    await capture();
    writeFileSync(join(replayDir, A1, 'source', 'timestamp.move'), `${genuine.timestamp}// an appended line\n`);
    const b = await produceReal();
    rk('real attack B: timestamp\'s source file substituted — timestamp is withheld with no record; chain_id is accepted',
       b.error === undefined && resolvedOf(b, 'timestamp') === false && recordOf(b, 'timestamp') === undefined
       && resolvedOf(b, 'chain_id') === true && recordOf(b, 'chain_id') !== undefined
       && !readdirSync(tree, { recursive: true }).some((p) => { try { return readFileSync(join(tree, p), 'utf8').includes('an appended line'); } catch { return false; } }));
    // The compile is the sandbox's: the same rebuild with the CLI's closure taken out of the
    // sandbox cannot start the CLI, so nothing verifies.
    await capture();
    const starved = await verifyDebugArtifacts({ replayDir, version: VERSION, report: JSON.parse(readFileSync(join(replayDir, 'sources.json'), 'utf8')),
      rebuild: sandboxedRebuild({ transcript: T, isolation: { ...iso, closure: [] } }) });
    rk('real compile is the sandbox\'s: with the CLI\'s own closure not bound, the rebuild verifies nothing',
       starved.accepted.size === 0 && starved.refused.size === MODS.length);
    // The closure as the Nix build hands it over: a list file in place of asking nix-store.
    const listFile = join(dir, 'store-paths');
    writeFileSync(listFile, `${iso.closure.join('\n')}\n`);
    const listed = aptosSandbox({ aptos: APTOS, closureFile: listFile });
    const viaList = listed.refusal ? null : await verifyDebugArtifacts({ replayDir, version: VERSION,
      report: JSON.parse(readFileSync(join(replayDir, 'sources.json'), 'utf8')),
      rebuild: sandboxedRebuild({ transcript: T, isolation: listed }) });
    rk(`real closure handed over as a list: the same sandbox is made from it and the rebuild accepts both modules (${listed.refusal ?? 'made'})`,
       viaList !== null && JSON.stringify(listed.closure) === JSON.stringify(iso.closure)
       && viaList.accepted.size === MODS.length && viaList.refused.size === 0);
    // The deployed bytes are the transcript's: chain_id's `.mv` replaced by timestamp's (real
    // module bytes, not the chain's for chain_id) is withheld, though the rest of its
    // directory is genuine; timestamp, untouched, keeps its record.
    await capture();
    copyFileSync(join(replayDir, A1, 'bytecode', 'timestamp.mv'), join(replayDir, A1, 'bytecode', 'chain_id.mv'));
    const swapped = await verifyDebugArtifacts({ replayDir, version: VERSION,
      report: JSON.parse(readFileSync(join(replayDir, 'sources.json'), 'utf8')),
      rebuild: sandboxedRebuild({ transcript: T, isolation: iso }) });
    rk(`real deployed bytes are the transcript's: a .mv other than the chain's read at V-1 is withheld (${swapped.refused.get(`${A1}::chain_id`) ?? 'accepted'})`,
       /not the bytes the chain held at ledger version 7881330394/.test(swapped.refused.get(`${A1}::chain_id`) ?? '')
       && swapped.accepted.has(`${A1}::timestamp`) && !swapped.accepted.has(`${A1}::chain_id`));
    rmSync(dir, { recursive: true, force: true });
  }
  if (realFailed) failed += realFailed;
  console.error(`real rebuild arms: ${iso.refusal ? 'NOT MEASURED' : `${realAsserted} run, ${realFailed} failed`} `
    + '(counted apart from the declared total)');
}


// The count is a LITERAL because `refusal-selftest.mjs` reads it out of this line and
// cross-checks it against the Justfile header and ci.yml.
if (asserted !== 260) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED 260 — a case was added, removed or skipped.`);
  failed++;
} else {
  console.error(`assertion count: ${asserted} (as declared)`);
}
if (failed) { console.error(`FAIL — ${failed} problem(s)`); process.exit(1); }
console.error('self-test: PASS');
