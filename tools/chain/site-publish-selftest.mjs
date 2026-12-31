#!/usr/bin/env node
// site-publish-selftest.mjs — the site path's delta (L2), the re-decided set (§6.2 ⑥), the
// tree audit (L3) and the history backfill, each shown able to fail.
//
// Owners: Chain-Data-Ingestion §4.8 and §6.2 ③⑤⑥; docs/chains/aztec/site-publish.md §3, §9.
//
// The three-row fixture the study asks for: a `node` row, a `store` row and an UNLABELLED
// row. Since the operator cleared the TxFileStore (2026-12-16) all three PUBLISH their trace
// and keep their `bodySource`; the archive mirror holds all three containers, as L1 now
// archives them. The backfill is driven through its CLI against a stub node and a stub body
// store on real HTTP, so the wiring from flags to requests is what is tested, not a function
// with the network removed.
//
// THE MUTATION ARMS ARE REAL SOURCE MUTATIONS (the last test): each copies tools/chain,
// rewrites one needle in the shipped source, and runs this suite against the copy, which
// must go red. A needle that is no longer in the source fails the arm rather than passing
// it, so an arm a later edit made unkillable is reported, not counted.

import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync, statSync, copyFileSync,
  realpathSync, renameSync, symlinkSync, utimesSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { computeDelta, publishDelta, auditTree, readSealedHistory, InputRefused, replacingTooLong } from './site-publish.mjs';
import { archiveNames } from './lib/stated-bytes.mjs';
import { InputFileRefused, digestInputFile, listInputFolder, readInputFile, statInputFile } from './lib/input-files.mjs';
import { openReadRecord, READ_RECORD_FORMAT } from './lib/read-record.mjs';
import { replayTransaction } from './lib/replay.mjs';
import { writeMetaDatV7Stub, STUB_META_AT } from './lib/meta-dat-v7-stub.mjs';
import { BodyRecheckMissing, retainedBodyReader } from './lib/body-recheck.mjs';
import { sealRedecidedSet, readSealedRedecidedSet, RedecidedSetRefused, REDECIDED_FORMAT,
  admitWhenLoadBelow, admissionOpen, parseMaxLoad5, leavePending }
  from './lib/redecided-set.mjs';
import { backfillHistory, HistoryRefused } from './backfill-history.mjs';
import { deletionList, walkTxCursors, v5BlockCursors, DeletionListRefused }
  from './v5-deletion-list.mjs';
import { SNAPSHOT_FORMAT, STATED_FACTS_FORMAT } from './lib/snapshot-format.mjs';
import { CLEARED_BODY_SOURCES } from './lib/refusal.mjs';
import { useMetaDatV7Stub } from './lib/meta-dat-v7-stub.mjs';
// The replaying tools this runs as children refuse to start without a meta.dat 7 converter.
useMetaDatV7Stub();

const here = dirname(fileURLToPath(import.meta.url));
let asserted = 0, failed = 0;
const ck = (label, cond) => {
  asserted++;
  if (cond) console.log(`  ok    ${label}`);
  else { failed++; console.log(`  FAIL  ${label}`); }
};
const bite = (label, cond) => { asserted++; if (cond) console.log(`  bite  ${label}`);
  else { failed++; console.log(`  FAIL  ${label} (the mutation did not bite)`); } };
const test = (name) => console.log(`\n── ${name} ──`);
const throwsAs = (fn, cls) => { try { fn(); return false; } catch (e) { return e instanceof cls; } };
const IN_MUTANT = process.env.SITE_PUBLISH_SELFTEST_MUTANT === '1';

// Resolved: an input's path holds no link, and a host's temporary folder may lie behind one.
const tmp = mkdtempSync(join(realpathSync(tmpdir()), 'site-publish-selftest-'));
const h = (n) => `0x${String(n).padStart(64, '0')}`;
const prov = { kind: 'live-capture', chain: 'aztec-testnet', l1ChainId: '11155111',
               rollupVersion: '679261766', rollupAddress: '0x1f435a7f' };

const block = (n) => ({ number: n, hash: h(1000 + n), archiveRoot: h(2000 + n),
                        parentArchiveRoot: h(2000 + n - 1), transactions: [] });
const traced = (n, tx, extra) => ({ txHash: tx, blockNumber: n, txIndexInBlock: 0,
  revertCode: 0, transactionFee: '0x10', outcome: 'replayed', reason: 'replayed',
  container: `ct/${tx}.ct`, containerBytes: 4, effects: { matched: 3, mismatched: 0 },
  recording: { steps: 9 }, recordedBy: 'abc', refusalReason: undefined, ...extra });

const NODE = h(11), STORE = h(12), UNLAB = h(13), NFIB = h(14), STORE_REFUSED = h(15),
  LATE = h(16), RR = h(17), GHOST = h(18), HTX = h(19);
// `@3`, A PRE-L6 FOLLOWER: it carries a `not-first-in-block` row (NFIB), which `@4` prohibits
// and which a follower grown since before L6 keeps under `@3` (`formatForGrownSnapshot`).
const follower = {
  format: STATED_FACTS_FORMAT, provenance: prov, captures: [],
  blocks: [10, 11, 12, 13].map(block),
  transactions: [
    traced(10, NODE, { bodySource: 'node' }),
    traced(11, STORE, { bodySource: 'store' }),
    traced(11, UNLAB, { txIndexInBlock: 0 }),
    { txHash: NFIB, blockNumber: 11, txIndexInBlock: 1, revertCode: 0, outcome:
      'not-first-in-block', refusalReason: 'not-first-in-block', reason: 'index 1' },
    { txHash: STORE_REFUSED, blockNumber: 12, txIndexInBlock: 0, revertCode: 0,
      // a member NO re-decided set may replace (l1-to-l2-message-unseedable became replaceable
      // by its gated selections, so this row names one that is still not)
      outcome: 'refused', refusalReason: 'artifact-unresolvable', reason: 'r',
      refusal: 'Nope', detail: 'derived from the store body', bodySource: 'store' },
    { txHash: RR, blockNumber: 13, txIndexInBlock: 0, revertCode: 0, outcome: 'refused',
      refusalReason: 'runtime-refused', reason: 'Error', refusal: 'Error',
      detail: 'Error: Value 0x7e23… is greater or equal to field modulus.',
      recordedBy: '238a3a5b' },
  ],
};
const followerBytes = JSON.stringify(follower);
const mirror = join(tmp, 'mirror');
const cap = join(mirror, 'captures', 'aztec-testnet');
mkdirSync(cap, { recursive: true });
for (const tx of [NODE, STORE, UNLAB]) {
  writeFileSync(join(cap, `${tx}.ct`), `CT-${tx}`);
  writeFileSync(join(cap, `${tx}.json`), '{}');
}

test('L2 — the delta publishes every trace, node, store and unlabelled, with its provenance');
{
  const d = computeDelta({ follower, mirrorDir: mirror, instance: 'aztec-testnet' });
  const row = (tx) => d.snapshot.transactions.find((t) => t.txHash === tx) ?? {};
  for (const [label, tx, src] of [['node', NODE, 'node'], ['store', STORE, 'store'],
                                  ['unlabelled', UNLAB, undefined]]) {
    const r = row(tx);
    ck(`the ${label} row keeps its trace`, r.outcome === 'replayed'
       && r.container === `ct/${tx}.ct` && r.effects?.matched === 3 && r.recordedBy === 'abc');
    ck(`…its container comes from the mirror`, d.copies.some(([s]) => s.endsWith(`${tx}.ct`)));
    ck(`…and its bodySource is carried as recorded (${src})`, r.bodySource === src
       && !('refusalReason' in r && r.refusalReason));
  }
  ck('a store-sourced refusal is published as the follower recorded it',
     row(STORE_REFUSED).refusalReason === 'artifact-unresolvable'
     && row(STORE_REFUSED).detail === 'derived from the store body');
  ck('no row anywhere is withheld-no-terms, and the manifest withholds nothing',
     !d.snapshot.transactions.some((t) => t.refusalReason === 'withheld-no-terms')
     && d.manifest.withheld.length === 0);
  ck('a row with no body-derived content is left as it is',
     row(NFIB).refusalReason === 'not-first-in-block');
  ck('nothing is pending, so every block is in', d.manifest.head === 13 && d.manifest.pending === null);
  ck('--slug renames the published chain, and only that',
     computeDelta({ follower, mirrorDir: mirror, instance: 'aztec-testnet', slug: 'aztec' })
       .snapshot.provenance.chain === 'aztec' && d.snapshot.provenance.chain === 'aztec-testnet');
  ck('the follower\'s snapshot is not modified by the delta', JSON.stringify(follower) === followerBytes);
}

test('S5-CONTAINER-BYTES — files that are not the bytes the row names are "not there yet": held, named, counted');
{
  // A row that states its bytes is read from the archive under the keys that name them
  // (`archiveNames`: <tx>.<digest:16>.ct, <tx>.<digest:16>.json), so a replaced trace arrives
  // beside the old one. A container that has not arrived is MISSING; a file there with other
  // bytes, or a container there without its stated sources, is REPLACING. Both are held.
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const [RA, RB, RE, RC, RD] = [31, 32, 35, 33, 34].map(h);
  const row = (t, extra) => traced(12, t, { bodySource: 'store', ...extra });
  const rA = row(RA, { containerSha256: sha(`CT-${RA}`), sourcesSha256: sha(`{"s":"${RA}"}`) });   // both there
  const rB = row(RB, { containerSha256: sha(`CT-NEW-${RB}`) });                                    // not arrived
  const rE = row(RE, { containerSha256: sha(`CT-NEW-${RE}`) });                                    // other bytes under its key
  const rC = row(RC, { containerSha256: sha(`CT-${RC}`), sourcesSha256: sha('{"new":1}') });       // stated sources not there
  const rD = row(RD, { containerSha256: sha(`CT-${RD}`) });                                        // decided with no sources file
  const placed = [];
  const put = (name, bytes) => { writeFileSync(join(cap, name), bytes); placed.push(name); };
  put(archiveNames(rA).ct, `CT-${RA}`); put(archiveNames(rA).sources, `{"s":"${RA}"}`);
  put(`${RB}.ct`, `CT-OLD-${RB}`);                                     // the old name: never read for a digest row
  put(archiveNames(rE).ct, `CT-OTHER-${RE}`);
  put(archiveNames(rC).ct, `CT-${RC}`);
  put(archiveNames(rD).ct, `CT-${RD}`); put(`${RD}.json`, '{"old":1}'); // an old-name sources file: not this row's
  const f = { ...follower, transactions: [...follower.transactions, rA, rB, rE, rC, rD] };
  const d = computeDelta({ follower: f, mirrorDir: mirror, instance: 'aztec-testnet', replacingState: {} });
  const runs = d.manifest.pending?.replacing ?? {};
  ck('other bytes under the row\'s key and a container without its stated sources are held and named as replacing, run 1; a container that has not arrived is not held',
     d.manifest.pending?.fromBlock === 12 && JSON.stringify(runs) === JSON.stringify({ [RC]: 1, [RE]: 1 })
     && d.manifest.pending.missing === 2
     && d.manifest.pending.replacingNote === 'the follower is replacing this trace, the next run should pass');
  ck('…and the rows whose files are their bytes are not among them', !(RA in runs) && !(RD in runs) && !(RB in runs));
  const alone = computeDelta({ follower: { ...follower, transactions: [...follower.transactions, rA, rD] },
    mirrorDir: mirror, instance: 'aztec-testnet' });
  const pub = (t) => alone.snapshot.transactions.find((x) => x.txHash === t);
  ck('CONTROL: alone, the rows whose files match publish their traces, read from the digest keys; the row decided without sources copies none (an old-name file is not its)',
     alone.manifest.pending === null && pub(RA)?.outcome === 'replayed' && pub(RD)?.outcome === 'replayed'
     && alone.copies.some(([s, rel]) => s === join(cap, archiveNames(rA).ct) && rel === `ct/${RA}.ct`)
     && alone.copies.some(([s, rel]) => s === join(cap, archiveNames(rA).sources) && rel === `sources/${RA}.json`)
     && !alone.copies.some(([, rel]) => rel === `sources/${RD}.json`));
  const bare = computeDelta({ follower: { ...follower, transactions: [...follower.transactions, row(RB, {})] },
    mirrorDir: mirror, instance: 'aztec-testnet' });
  ck('a row with neither digest is read under the old names, as before (by presence and size only)',
     bare.manifest.pending === null && bare.snapshot.transactions.some((t) => t.txHash === RB && t.outcome === 'replayed')
     && bare.copies.some(([s]) => s === join(cap, `${RB}.ct`)));
  const third = computeDelta({ follower: f, mirrorDir: mirror, instance: 'aztec-testnet',
    replacingState: { [RE]: { blockHash: null, runs: 2 }, [RC]: { blockHash: null, runs: 1 } } });
  ck('runs count across runs (the state), and the same transaction held in 3 runs in a row is an error (replacingTooLong); one held twice is not yet',
     third.manifest.pending.replacing[RE] === 3 && third.manifest.pending.replacing[RC] === 2
     && replacingTooLong(third.manifest).join() === RE && replacingTooLong(d.manifest).length === 0);
  for (const name of placed) rmSync(join(cap, name));
}

test('the archive holds the container as the uploader makes it (meta.dat 7), and its row is PUBLISHED');
{
  // The live pipeline, end to end at its two joins: the follower's replay (lib/replay.mjs, a stub
  // driver writing a compact container whose stand-in meta.dat is 6), the uploader's step (it
  // runs meta-dat-v7 on its own copy and uploads that copy under the row's key), and the site's
  // delta over the mirror of that archive. The row's digest must name the uploaded bytes.
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const PX = h(61);
  const work = join(tmp, 'pipeline'); mkdirSync(work, { recursive: true });
  const convert = writeMetaDatV7Stub(work);
  const ct6 = Buffer.alloc(64, 0x41);
  Buffer.from([0xc0, 0xde, 0x72, 0xac, 0xe2]).copy(ct6, 0); ct6[5] = 6; ct6[16] = 1; ct6[STUB_META_AT] = 6;
  writeFileSync(join(work, 'ct6.bytes'), ct6);
  const payload = JSON.stringify({ l2BlockNumber: 13, txIndexInBlock: 0, preStateReadAt: 12,
    contractReferenceBlock: 12, rounds: 1, seedSize: 64, instructionsExecuted: 7,
    published: { revertCode: 0 }, replayed: { revertCode: 0 },
    verdict: { reproduced: true, matched: 1, mismatched: 0 }, mismatches: [],
    recording: { bytes: 64, steps: 7, logEvents: 6 }, roots: {}, rootsAnyAgree: true, skipped: [] });
  const driver = join(work, 'driver.sh');
  writeFileSync(driver, `#!/bin/sh\nct=""\nwhile [ "$#" -gt 0 ]; do\n  [ "$1" = "--ct" ] && ct="$2"\n  shift\ndone\n`
    + `cat '${join(work, 'ct6.bytes')}' > "$ct"\ncat <<'JSON'\n${payload}\nJSON\nexit 0\n`, { mode: 0o755 });
  const follow = join(work, 'follower'); mkdirSync(join(follow, 'ct'), { recursive: true });
  const decided = await replayTransaction({ nodeBin: driver, runtime: work, url: 'http://unused', txHash: PX,
    blockNumber: 13, ctPath: join(follow, 'ct', `${PX}.ct`), ctRelative: `ct/${PX}.ct`,
    sourcesPath: join(follow, 'sources', `${PX}.json`), sourcesRelative: `sources/${PX}.json`,
    avm: driver, ctWriter: driver, metaDatV7: convert });
  // THE UPLOADER: a copy, converted, uploaded under the row's key (infra services/blocktracer-ingest)
  const row = traced(13, PX, { bodySource: 'node', blockHash: h(1013), containerSha256: decided.containerSha256,
    containerBytes: decided.containerBytes });
  const upload = join(work, 'upload.ct');
  copyFileSync(join(follow, 'ct', `${PX}.ct`), upload);
  const up = spawnSync(convert, [upload], { encoding: 'utf8' });
  const key = archiveNames(row).ct;
  copyFileSync(upload, join(cap, key));
  const d = computeDelta({ follower: { ...follower, blocks: [...follower.blocks, block(14)],
    transactions: [...follower.transactions, row] }, mirrorDir: mirror, instance: 'aztec-testnet', replacingState: {} });
  const out = d.snapshot.transactions.find((t) => t.txHash === PX);
  ck('a replayed row states the CONVERTED container (meta.dat 7), so the uploader\'s converted copy is its bytes and the site publishes it',
     decided.replayed === true && up.status === 0 && readFileSync(upload)[STUB_META_AT] === 7
     && decided.containerSha256 === sha(readFileSync(upload)) && d.manifest.pending === null
     && out?.outcome === 'replayed' && d.copies.some(([src, rel]) => src === join(cap, key) && rel === `ct/${PX}.ct`));
  rmSync(join(cap, key));
}

test('L2 — the terms gate is an allow-list: a body source that is not cleared is withheld');
{
  // The same traced row, container in the mirror, from an UNLISTED source and (the control)
  // from the cleared store. Only the listed one may publish its trace.
  const UNCLEARED = h(20);
  writeFileSync(join(cap, `${UNCLEARED}.ct`), `CT-${UNCLEARED}`);
  writeFileSync(join(cap, `${UNCLEARED}.json`), '{}');
  const withSource = (src) => ({ ...follower, transactions: [...follower.transactions,
    traced(12, UNCLEARED, { bodySource: src, detail: 'derived from the body' })] });
  const d = computeDelta({ follower: withSource('some-mirror'), mirrorDir: mirror,
    instance: 'aztec-testnet' });
  const r = d.snapshot.transactions.find((t) => t.txHash === UNCLEARED) ?? {};
  ck('a row from an unlisted source is published as withheld-no-terms',
     r.refusalReason === 'withheld-no-terms' && r.outcome === 'pruned'
     && r.bodySource === 'some-mirror');
  ck('…keeping only what the block supplies (no container, recorder or detail)',
     r.container === undefined && r.recordedBy === undefined && r.detail === undefined
     && r.effects === undefined && r.transactionFee === '0x10');
  ck('…its container is not copied', !d.copies.some(([s]) => s.endsWith(`${UNCLEARED}.ct`)));
  ck('…and the manifest lists it as withheld', d.manifest.withheld.join() === UNCLEARED);
  ck('…the cleared rows beside it still publish their traces',
     d.snapshot.transactions.find((t) => t.txHash === STORE)?.outcome === 'replayed');
  const c = computeDelta({ follower: withSource('store'), mirrorDir: mirror,
    instance: 'aztec-testnet' });
  const cr = c.snapshot.transactions.find((t) => t.txHash === UNCLEARED) ?? {};
  ck('CONTROL: the same row from the cleared store publishes its trace',
     cr.outcome === 'replayed' && cr.container === `ct/${UNCLEARED}.ct`
     && c.manifest.withheld.length === 0);
  ck('the allow-list names exactly the node and the Aztec TxFileStore',
     Object.keys(CLEARED_BODY_SOURCES).sort().join() === 'node,store');
}

test('L2 — a trace that has not reached the archive holds nothing back: its transaction is published as trace-pending');
{
  // Two of block 12, not in hash order and one of them listed twice, and one of block 13.
  const [LATE_2, LATE_3] = ['0', 'f'].map((c) => `0x${c.repeat(64)}`);
  const late = (n, h) => traced(n, h, { bodySource: 'store' });
  const f = { ...follower, transactions: [...follower.transactions,
    late(12, LATE), late(12, LATE_2), late(12, LATE), late(13, LATE_3)] };
  const d = computeDelta({ follower: f, mirrorDir: mirror, instance: 'aztec-testnet' });
  const LATES = [LATE, LATE_2, LATE_3];
  const rowOf = (x, tx) => x.snapshot.transactions.find((t) => t.txHash === tx) ?? {};
  ck('nothing is held: the head is the follower\'s, and the manifest counts the three on their way and the oldest block',
     d.manifest.head === 13 && d.manifest.pending === null
     && JSON.stringify(d.manifest.tracesOnTheirWay) === JSON.stringify({ count: 3, oldestBlock: 12, wrongFiles: [] }));
  ck('each is trace-pending in outcome and reason, says the trace is recorded, and names no container',
     LATES.every((x) => { const r = rowOf(d, x); return r.outcome === 'trace-pending'
       && r.refusalReason === 'trace-pending' && /trace is recorded/.test(r.reason)
       && !('container' in r) && !('containerBytes' in r); })
     && !d.copies.some(([, rel]) => LATES.some((x) => rel.includes(x))));
  ck('…and keeps what the finished replay established',
     LATES.every((x) => { const r = rowOf(d, x); return r.effects?.matched === 3 && r.recording?.steps === 9
       && r.recordedBy === 'abc' && r.bodySource === 'store'; }));
  ck('the manifest lists as traced exactly the transactions published with a trace',
     d.manifest.traced.slice().sort().join() === [NODE, STORE, UNLAB].sort().join());
  // The container arrives: the same row is published with its trace.
  for (const x of LATES) writeFileSync(join(cap, `${x}.ct`), `CT-${x}`);
  const at = (base) => computeDelta({ follower: f, mirrorDir: mirror, instance: 'aztec-testnet', base });
  const served = at(d.manifest);
  ck('CONTROL: once the containers are there the same rows publish their traces, and none is on its way',
     LATES.every((x) => rowOf(served, x).outcome === 'replayed' && !rowOf(served, x).refusalReason)
     && served.manifest.tracesOnTheirWay.count === 0 && served.manifest.tracesOnTheirWay.oldestBlock === null
     && LATES.every((x) => served.manifest.traced.includes(x)));
  for (const x of LATES) rmSync(join(cap, `${x}.ct`));
  const still = at(d.manifest);
  ck('one that was published without its trace stays pending below the published head, and holds nothing',
     still.manifest.pending === null && still.manifest.head === 13 && still.manifest.tracesOnTheirWay.count === 3);
  const gone = at(served.manifest);
  ck('a transaction whose trace is already served never goes back to pending: its block is held instead',
     gone.manifest.head === 11 && gone.manifest.pending?.fromBlock === 12 && gone.manifest.pending.missing === 3
     && gone.manifest.tracesOnTheirWay.count === 0 && gone.manifest.changed === false);
  const oldBase = at({ head: 12, generation: 'r000000000000' });
  ck('a base manifest that does not say which traces it serves holds every such row it covers, and none above it',
     oldBase.manifest.pending?.fromBlock === 12 && oldBase.manifest.pending.missing === 2);
  // Only the site publish knows whether a file has arrived, so no input may say so.
  const bad = { txHash: h(61), blockNumber: 12, txIndexInBlock: 0, outcome: 'trace-pending',
    refusalReason: 'trace-pending', reason: 'r' };
  const base = { follower, mirrorDir: mirror, instance: 'aztec-testnet' };
  const refuses = (x) => { try { computeDelta({ ...base, ...x }); return false; } catch (e) {
    return e instanceof InputRefused && /only the site publish writes/.test(e.message); } };
  ck('an input that carries trace-pending is refused: the follower, a history, a re-decided set; and the reason alone is enough',
     refuses({ follower: { ...follower, transactions: [...follower.transactions, bad] } })
     && refuses({ follower: { ...follower, transactions: [...follower.transactions, { ...bad, outcome: 'refused' }] } })
     && refuses({ history: { provenance: prov, blocks: [], transactions: [bad] }, fromBlock: 10 })
     && refuses({ redecided: [{ set: { transactions: [bad] }, dir: 'a-set' }] }));
}

test('L2 — late traces: at most --late-limit per run, oldest first, and new blocks never wait for them');
{
  const [L1, L2, L3, NEW] = [71, 72, 73, 74].map(h);
  const [SRC] = [75].map(h);
  const f = { ...follower, blocks: [...follower.blocks, block(14)], transactions: [...follower.transactions,
    traced(12, L3, { txIndexInBlock: 2 }), traced(12, L2, { txIndexInBlock: 1 }), traced(11, L1, { txIndexInBlock: 5 })] };
  const run = (x) => computeDelta({ follower: f, mirrorDir: mirror, instance: 'aztec-testnet', ...x });
  const outcomes = (d) => [L1, L2, L3].map((x) => d.snapshot.transactions.find((t) => t.txHash === x).outcome).join();
  const first = run({ lateLimit: 2 });
  ck('the fixture: a first publish has the three without their traces, and the limit does not touch it',
     outcomes(first) === 'trace-pending,trace-pending,trace-pending' && first.manifest.lateTraces.added === 0);
  for (const x of [L1, L2, L3, NEW]) writeFileSync(join(cap, `${x}.ct`), `CT-${x}`);
  const second = run({ base: first.manifest, lateLimit: 2 });
  ck('two arrive, the two oldest by block and place; the third stays exactly as it was published',
     outcomes(second) === 'replayed,replayed,trace-pending'
     && JSON.stringify(second.manifest.lateTraces) === JSON.stringify({ added: 2, left: 1, limit: 2 })
     && JSON.stringify(second.snapshot.transactions.find((t) => t.txHash === L3))
        === JSON.stringify(first.snapshot.transactions.find((t) => t.txHash === L3)));
  ck('…and the run publishes, though it has no new block', second.manifest.head === first.manifest.head && second.manifest.changed === true);
  const third = run({ base: second.manifest, lateLimit: 2 });
  ck('the next run adds the third, and the one after it has nothing to publish',
     outcomes(third) === 'replayed,replayed,replayed' && third.manifest.lateTraces.added === 1 && third.manifest.changed === true
     && run({ base: third.manifest, lateLimit: 2 }).manifest.changed === false);
  const withNew = computeDelta({ follower: { ...f, transactions: [...f.transactions, traced(14, NEW)] }, mirrorDir: mirror,
    instance: 'aztec-testnet', base: { ...first.manifest, head: 13 }, lateLimit: 1 });
  ck('a new block and its trace are published beside them, outside the limit',
     withNew.manifest.head === 14 && withNew.snapshot.transactions.find((t) => t.txHash === NEW).outcome === 'replayed'
     && withNew.manifest.lateTraces.added === 1 && withNew.manifest.lateTraces.left === 2);
  ck('without a limit all three are added at once', outcomes(run({ base: first.manifest })) === 'replayed,replayed,replayed');

  // A trace whose stated source file is not there yet: the oldest of all, already published.
  const half = traced(10, SRC, { txIndexInBlock: 1, containerSha256: createHash('sha256').update('CT').digest('hex'),
    sourcesSha256: 'ab'.repeat(32) });
  writeFileSync(join(cap, archiveNames(half).ct), 'CT');
  const waits = computeDelta({ follower: { ...f, transactions: [...f.transactions, half] }, mirrorDir: mirror,
    instance: 'aztec-testnet', base: first.manifest, lateLimit: 2 });
  ck('one whose files are not whole neither stops the site nor uses up the limit, and is named',
     waits.manifest.head === first.manifest.head && waits.manifest.pending === null && outcomes(waits) === 'replayed,replayed,trace-pending'
     && waits.snapshot.transactions.find((t) => t.txHash === SRC).outcome === 'trace-pending'
     && waits.manifest.tracesOnTheirWay.wrongFiles.join() === SRC);
  rmSync(join(cap, archiveNames(half).ct));
  for (const x of [L1, L2, L3, NEW]) rmSync(join(cap, `${x}.ct`));
}

test('L2 — a block that lists a transaction with no row holds back its block and above');
{
  // A reorganisation moved ROWLESS into block 12, which lists it; its row comes with a later
  // follower tick (`reinclusionPending`). The control lists it WITH its row.
  const ROWLESS = `0x${'b'.repeat(64)}`;
  const listing = (withRow) => ({ ...follower,
    blocks: follower.blocks.map((b) => (b.number === 12 ? { ...b, transactions: [ROWLESS] } : b)),
    transactions: withRow ? [...follower.transactions, { txHash: ROWLESS, blockNumber: 12,
      txIndexInBlock: 1, revertCode: 0, outcome: 'not-attempted', refusalReason: 'not-attempted', reason: 'moved' }]
      : follower.transactions });
  const d = computeDelta({ follower: listing(false), mirrorDir: mirror, instance: 'aztec-testnet' });
  ck('the head stops below the listing block, and the manifest names it and the transaction',
     d.manifest.head === 11 && d.manifest.rowless?.fromBlock === 12
     && d.manifest.rowless?.transactions?.join() === ROWLESS && d.manifest.rowless?.missing === 1
     && d.manifest.pending === null);
  ck('…no row is invented for it, and no block or row at or above 12 is published',
     !d.snapshot.transactions.some((t) => t.txHash === ROWLESS)
     && d.snapshot.blocks.every((b) => b.number <= 11)
     && d.snapshot.transactions.every((t) => t.blockNumber <= 11));
  const c = computeDelta({ follower: listing(true), mirrorDir: mirror, instance: 'aztec-testnet' });
  ck('CONTROL: with its row the same block publishes, and nothing is held',
     c.manifest.head === 13 && c.manifest.rowless === null
     && c.snapshot.transactions.some((t) => t.txHash === ROWLESS));
  // Already published (base head 13): holding there would only move the stop to the pack's
  // "head below the published one", so the listing publishes, as a late row does, and is named.
  const p = computeDelta({ follower: listing(false), mirrorDir: mirror, instance: 'aztec-testnet',
    base: { head: 13, generation: 'r000000000000' } });
  ck('…but in a block already published it is not held, and the manifest names it there',
     p.manifest.head === 13 && p.manifest.rowless === null
     && JSON.stringify(p.manifest.rowlessPublished) === JSON.stringify([{ txHash: ROWLESS, block: 12 }]));
  // Its row is still at 13, where it was before the move, and a trace held at 13 cuts that
  // row: block 12 would be published listing a transaction the snapshot does not carry.
  // (Its index in block 13 does not matter here.)
  const cut = { ...listing(false), transactions: [...follower.transactions,
    { txHash: ROWLESS, blockNumber: 13, txIndexInBlock: 1, revertCode: 0, outcome: 'not-attempted',
      refusalReason: 'not-attempted', reason: 'orphaned' }, traced(13, LATE, { bodySource: 'store' })] };
  // Held because the site already serves its trace and the container is gone.
  const k = computeDelta({ follower: cut, mirrorDir: mirror, instance: 'aztec-testnet',
    base: { head: 11, generation: 'r000000000000', traced: [LATE] } });
  ck('…a row cut by a hold above its listing block holds that block too (pending and rowless both named)',
     k.manifest.head === 11 && k.manifest.pending?.fromBlock === 13 && k.manifest.rowless?.fromBlock === 12
     && k.manifest.rowless?.transactions?.join() === ROWLESS);
  const upper = { ...listing(true), blocks: listing(true).blocks.map((b) => (b.number === 12
    ? { ...b, transactions: [`0x${'B'.repeat(64)}`] } : b)) };
  const u = computeDelta({ follower: upper, mirrorDir: mirror, instance: 'aztec-testnet' });
  ck('…and a listing that differs from its row only in letter case is not held',
     u.manifest.head === 13 && u.manifest.rowless === null);
}

test('the runs in a row are kept by the tick (--replacing-state), published or not');
{
  // Real ticks through the CLI, each reading and rewriting the state file. No --base moves between
  // them unless a tick publishes, as in the site tick, whose last manifest moves only on a publish.
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const RS = h(51), RN = h(52);
  // other bytes under the key the held row names; the old bytes under their own key, for the row that frees it
  const RS_HELD = archiveNames({ txHash: RS, containerSha256: sha(`CT-NEW-${RS}`) }).ct, RS_FREE = archiveNames({ txHash: RS, containerSha256: sha(`CT-OLD-${RS}`) }).ct;
  writeFileSync(join(cap, RS_HELD), `CT-OLD-${RS}`); writeFileSync(join(cap, RS_FREE), `CT-OLD-${RS}`);
  const row = (hash) => traced(13, RS, { bodySource: 'node', containerSha256: sha(`CT-NEW-${RS}`), blockHash: hash });
  const snapOf = (name, rows, extraBlocks = []) => {
    const dir = join(tmp, `rs-${name}`); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'snapshot.json'), JSON.stringify({ ...follower,
      blocks: [...follower.blocks, ...extraBlocks.map(block)],
      transactions: [traced(10, NODE, { bodySource: 'node' }), ...rows] }));
    return dir;
  };
  // The last manifests a tick may be given: at head 12 the held snapshots publish nothing.
  const base13 = join(tmp, 'rs-base-13.json'), base12 = join(tmp, 'rs-base-12.json');
  writeFileSync(base13, JSON.stringify({ head: 13, generation: 'r000000000000' }));
  writeFileSync(base12, JSON.stringify({ head: 12, generation: 'r000000000000' }));
  // A state file read without throwing: an arm must go red, never end the suite (a mutant
  // that expects the suite to die on one refusal would otherwise see this arm's ENOENT).
  const stateOf = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
  let tickNo = 0;
  const tick = (snap, state, base = base12) => {
    const out = join(tmp, `rs-out-${++tickNo}`);
    const r = spawnSync(process.execPath, [join(here, 'site-publish.mjs'), 'delta', '--snapshot', snap,
      '--mirror', mirror, '--instance', 'aztec-testnet', '--out', out,
      ...(state ? ['--replacing-state', state] : []), ...(base ? ['--base', base] : [])], { encoding: 'utf8' });
    let m = null; try { m = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { /* none */ }
    return { status: r.status, stderr: r.stderr, m, out };
  };
  const held = snapOf('held', [row(h(1013))]);
  // 1. three unpublished ticks with the same hold
  const st1 = join(tmp, 'rs-state-1.json');
  const t1 = tick(held, st1), t2 = tick(held, st1), t3 = tick(held, st1);
  const mode = existsSync(st1) ? (statSync(st1).mode & 0o777) : -1;
  ck('three unpublished ticks in a row with the same hold: runs 1, 2, 3, and the third is an error (exit 1, named); the file is private',
     t1.status === 0 && t2.status === 0 && t3.status === 1
     && t1.m?.pending?.replacing?.[RS] === 1 && t2.m?.pending?.replacing?.[RS] === 2 && t3.m?.pending?.replacing?.[RS] === 3
     && t1.m?.changed === false && t2.m?.changed === false && t3.m?.changed === false
     && /ERROR: 1 transaction\(s\) held as "the follower is replacing this trace, the next run should pass"/.test(t3.stderr)
     && t3.m?.replacingState === 'kept' && mode === 0o600);
  // 2. released on the second, held again later: 1 again; another replacement of it: 1 again
  const st2 = join(tmp, 'rs-state-2.json');
  const free = snapOf('free', [traced(13, RS, { bodySource: 'node', containerSha256: sha(`CT-OLD-${RS}`), blockHash: h(1013) })]);
  const r1 = tick(held, st2), r2 = tick(free, st2), r3 = tick(held, st2);
  const other = snapOf('other', [row(h(3013))]);
  const r4 = tick(other, st2);
  ck('released on the second tick its entry goes, so held again it starts at 1; a different replacement of the same transaction (its row names another block) starts at 1 too',
     r1.m?.pending?.replacing?.[RS] === 1 && r2.m?.pending === null
     && stateOf(st2)?.entries && r3.m?.pending?.replacing?.[RS] === 1
     && r4.m?.pending?.replacing?.[RS] === 1 && r4.status === 0);
  // 3. a malformed file: named, exit 1, written fresh
  const st3 = join(tmp, 'rs-state-3.json');
  writeFileSync(st3, '{"format":"blocktracer/site-replacing@1","entries":');
  const b1 = tick(held, st3);
  const fresh = stateOf(st3) ?? {};
  ck('a malformed state file is a named error (exit 1), not a silent new start; it is written fresh from this run, and the holds stand',
     b1.status === 1 && /ERROR: the replacing state .* cannot be read as JSON/.test(b1.stderr)
     && /^written fresh: /.test(b1.m?.replacingState ?? '') && fresh.entries?.[RS]?.runs === 1
     && b1.m?.pending?.fromBlock === 13 && tick(held, st3).status === 0);
  // 4. no flag: not kept, never 1
  const n1 = tick(held, null);
  ck('without --replacing-state the count is reported as "not kept", never as 1, and is never the error',
     n1.status === 0 && n1.m?.pending?.replacing?.[RS] === 'not kept' && n1.m?.replacingState === 'not kept');
  // 5. the third tick publishes something else (a new block below the hold): the count goes on
  const st5 = join(tmp, 'rs-state-5.json');
  const lowHold = snapOf('low', [traced(14, RN, { bodySource: 'node', containerSha256: sha('CT-NEW-RN'), blockHash: h(1014) })], [14]);
  const RN_HELD = archiveNames({ txHash: RN, containerSha256: sha('CT-NEW-RN') }).ct;
  writeFileSync(join(cap, RN_HELD), 'CT-OLD-RN');
  const p1 = tick(lowHold, st5, base13), p2 = tick(lowHold, st5, base13), p3 = tick(lowHold, st5, base12);
  ck('two unpublished ticks, then one that publishes block 13 below the hold: the count goes on to 3, an error',
     p1.m?.changed === false && p2.m?.changed === false && p3.m?.changed === true && p3.m?.head === 13
     && p3.m?.pending?.replacing?.[RN] === 3 && p3.status === 1);
  for (const k of [RS_HELD, RS_FREE, RN_HELD]) rmSync(join(cap, k));
}

test('both holds in one tick: a trace being replaced and a block listing a transaction with no row');
{
  // Block 13 has a traced row whose archived container is still the replaced block's (the row names
  // other bytes); block 12 lists a transaction whose row has not come. Each hold stays in force and
  // keeps its own members and counts; the head stops below the lower of the two.
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const RX = h(41), NOROW = `0x${'c'.repeat(64)}`;
  const RX_KEY = archiveNames({ txHash: RX, containerSha256: sha(`CT-NEW-${RX}`) }).ct;
  writeFileSync(join(cap, RX_KEY), `CT-OLD-${RX}`);
  const both = { ...follower,
    blocks: follower.blocks.map((b) => (b.number === 12 ? { ...b, transactions: [NOROW] } : b)),
    transactions: [...follower.transactions,
      traced(13, RX, { bodySource: 'store', containerSha256: sha(`CT-NEW-${RX}`) })] };
  const d = computeDelta({ follower: both, mirrorDir: mirror, instance: 'aztec-testnet',
    base: { head: 11, generation: 'r000000000000' }, replacingState: { [RX]: { blockHash: null, runs: 1 } } });
  const m = d.manifest;
  ck('both are named with their members and counts (replacing run 2 from the state; rowless at 12), the head is 11, nothing at or above 12 is published, and the tick is unchanged-but-not-held-below',
     m.head === 11 && m.pending?.fromBlock === 13 && JSON.stringify(m.pending.replacing) === JSON.stringify({ [RX]: 2 })
     && m.pending.replacingNote === 'the follower is replacing this trace, the next run should pass'
     && m.pending.missing === 1 && m.rowless?.fromBlock === 12 && m.rowless.transactions.join() === NOROW
     && m.rowless.missing === 1 && m.heldBelowPublished === null && m.changed === false
     && d.snapshot.blocks.every((b) => b.number <= 11) && d.snapshot.transactions.every((t) => t.blockNumber <= 11));
  rmSync(join(cap, RX_KEY));
}

test('L2 — a record whose head is below the published one is held by name, and publishes nothing');
{
  // The record stops below block 13 (a transaction a reorg moved into it is replayed there).
  const lower = { ...follower, blocks: follower.blocks.filter((b) => b.number <= 12),
    transactions: follower.transactions.filter((t) => t.blockNumber <= 12) };
  const at = (fol, head) => computeDelta({ follower: fol, mirrorDir: mirror, instance: 'aztec-testnet',
    base: { head, generation: 'r000000000000' } }).manifest;
  const d = at(lower, 13);
  ck('below the published head: unchanged, and named record-below-published-head with both heights',
     d.changed === false && d.heldBelowPublished?.reason === 'record-below-published-head'
     && d.heldBelowPublished?.head === 12 && d.heldBelowPublished?.publishedHead === 13);
  const same = at(lower, 12), above = at(follower, 12);
  ck('CONTROL: at the published head nothing is held, and above it the delta is changed',
     same.changed === false && same.heldBelowPublished === null
     && above.changed === true && above.heldBelowPublished === null);
}

test('ONE ROW PER TRANSACTION: duplicates from overlapping histories are resolved by rule');
{
  const D74 = h(30), D5 = h(31), DEC = h(32), SEAM = h(33);
  const na = (tx, n) => ({ txHash: tx, blockNumber: n, txIndexInBlock: 0, revertCode: 0, outcome: 'not-attempted',
    refusalReason: 'not-attempted', reason: 'the history pass has not reached it' });
  const nfib = (tx, n) => ({ txHash: tx, blockNumber: n, txIndexInBlock: 1, revertCode: 0, outcome: 'not-first-in-block',
    refusalReason: 'not-first-in-block', reason: 'index 1' });
  const refused = (tx, n) => ({ txHash: tx, blockNumber: n, txIndexInBlock: 0, revertCode: 0, outcome: 'refused',
    refusalReason: 'runtime-refused', refusal: 'ModuleRefusedReplay', reason: 'r' });
  const hist = (txs) => ({ format: SNAPSHOT_FORMAT, provenance: { ...prov, kind: 'history-backfill' },
    blocks: [7, 8, 9, 10].map(block), transactions: txs });
  // the 74-shape: one transaction in TWO overlapping histories, `not-attempted` in both
  const a = hist([na(D74, 8), na(D5, 9), na(DEC, 9)]);
  const b = hist([na(D74, 8), nfib(D5, 9), refused(DEC, 9)]);
  const d = computeDelta({ follower, history: [a, b], mirrorDir: mirror, instance: 'aztec-testnet',
                          fromBlock: 10, base: { head: 11 } });
  const rowsOf = (tx) => d.snapshot.transactions.filter((t) => t.txHash === tx);
  ck('a transaction in two overlapping histories (the 74-shape, `not-attempted` twice) publishes ONE row',
     rowsOf(D74).length === 1 && rowsOf(D74)[0].refusalReason === 'not-attempted');
  ck('…a `not-first-in-block` row beats a `not-attempted` one for the same transaction (the 5-shape)',
     rowsOf(D5).length === 1 && rowsOf(D5)[0].refusalReason === 'not-first-in-block');
  ck('…a DECIDED refusal beats `not-attempted`, whichever history holds it',
     rowsOf(DEC).length === 1 && rowsOf(DEC)[0].refusalReason === 'runtime-refused');
  ck('…and the manifest names each resolution, with what was kept and what was dropped',
     d.manifest.duplicateRowsResolved.map((x) => x.txHash).sort().join() === [D74, D5, DEC].sort().join()
     && d.manifest.duplicateRowsResolved.find((x) => x.txHash === DEC).kept.refusalReason === 'runtime-refused');
  // AT THE SEAM: the follower's row beats a history's of the same standing
  const { oneRowPerTransaction } = await import('./site-publish.mjs');
  const fRow = { ...na(SEAM, 11), reason: 'follower' }, hRow = { ...na(SEAM, 11), reason: 'history' };
  const side = new Map([[fRow, 'follower'], [hRow, 'history']]);
  const seam = oneRowPerTransaction([hRow, fRow], (r) => side.get(r));
  ck('at the seam the follower\'s row beats a history\'s row of the same standing',
     seam.rows.length === 1 && seam.rows[0].reason === 'follower');
  // NO RULE: two different rows of equal standing from one side are refused, naming both
  const two = [refused(SEAM, 11), { ...refused(SEAM, 11), refusal: 'NodeUnreachable' }];
  let msg = '';
  try { oneRowPerTransaction(two, () => 'history'); } catch (e) { msg = e.message; }
  ck('two DIFFERENT rows of equal standing from one side are refused, naming the transaction',
     msg.includes(SEAM) && /no rule says which/.test(msg));
}

test('the history join: one rollup, one hash per height, base-relative newness');
{
  const history = { format: SNAPSHOT_FORMAT, provenance: { ...prov, kind: 'history-backfill' },
    blocks: [7, 8, 9, 10].map(block), transactions: [] };
  const d = computeDelta({ follower, history, mirrorDir: mirror, instance: 'aztec-testnet',
                          fromBlock: 10, base: { head: 11 } });
  ck('blocks below fromBlock come from history, the rest from the follower',
     d.snapshot.blocks.map((b) => b.number).join() === '13,12,11,10,9,8,7');
  ck('newness is relative to the base head', d.manifest.newBlocks.join() === '12,13');
  ck('a history from another rollup is refused', throwsAs(() => computeDelta({ follower,
    history: { ...history, provenance: { ...prov, rollupAddress: '0xe37a2663' } },
    mirrorDir: mirror, instance: 'aztec-testnet', fromBlock: 10 }), InputRefused));
  const forked = { ...history, blocks: history.blocks.map((b) => b.number === 10
    ? { ...b, hash: h(9999) } : b) };
  ck('a history that disagrees with the follower about a block is refused',
     throwsAs(() => computeDelta({ follower, history: forked, mirrorDir: mirror,
       instance: 'aztec-testnet', fromBlock: 0 }), InputRefused));
}

test('§9.1 — the published range is one chain: seam, holes and forks are refused');
{
  const hist = (nums, edit = (b) => b) => ({ format: SNAPSHOT_FORMAT,
    provenance: { ...prov, kind: 'history-backfill' }, blocks: nums.map(block).map(edit),
    transactions: [] });
  const run = (f, history, fromBlock) => () => computeDelta({ follower: f, history,
    mirrorDir: mirror, instance: 'aztec-testnet', fromBlock });
  // CONTROL: history 7..9 meets the follower at 10, every link holds.
  ck('CONTROL: a history that ends at fromBlock − 1 and links to it is accepted',
     !throwsAs(run(follower, hist([7, 8, 9]), 10), InputRefused));
  ck('a history that stops short of the seam (a gap at 9) is refused',
     throwsAs(run(follower, hist([7, 8]), 10), InputRefused));
  ck('a history whose last block is not the follower\'s parent is refused',
     throwsAs(run(follower, hist([7, 8, 9], (b) => b.number === 9
       ? { ...b, archiveRoot: h(7777) } : b), 10), InputRefused));
  const holed = { ...follower, blocks: follower.blocks.filter((b) => b.number !== 11),
    transactions: follower.transactions.filter((t) => t.blockNumber !== 11) };
  ck('a hole inside the follower\'s own range is refused',
     throwsAs(run(holed, null, 0), InputRefused));
  const filled = computeDelta({ follower: holed, history: [hist([7, 8, 9]), hist([11])],
    mirrorDir: mirror, instance: 'aztec-testnet', fromBlock: 10 });
  ck('…and a second sealed history over the hole fills it, so the range is whole',
     filled.snapshot.blocks.map((b) => b.number).join() === '13,12,11,10,9,8,7');
  ck('a block that cannot be linked (no archive roots) is refused, not waved through',
     throwsAs(run(follower, hist([7, 8, 9], (b) => b.number === 9
       ? { ...b, archiveRoot: undefined } : b), 10), InputRefused));
  bite('mutation: a check over block NUMBERS alone passes the broken seam above',
       ((bs) => bs.every((b, i) => i === 0 || b.number === bs[i - 1].number + 1))(
         [7, 8, 9, 10].map(block).map((b) => b.number === 9 ? { ...b, archiveRoot: h(7777) } : b)));
}

test('D10 — the v5 deletion list: every rendered page of the retired generation, minus v6');
{
  const S = 'aztec-testnet', G = 'rtestnet0001';
  const hashOf = (n) => `0x${n.toString(16).padStart(64, 'a')}`;
  const TX = [hashOf(9001), hashOf(9002), hashOf(9003)];
  const store = (over = {}) => {
    const heights = {}; for (let n = 1; n <= 60; n++) heights[n] = hashOf(n);
    const files = {
      [`/d/${S}/g/${G}/root.json`]: { chain: S, generation: G, maps: { height:
        [`d/${S}/g/${G}/height/0.json`], addr: [], txstate: TX.map((t) =>
          `d/${S}/g/${G}/txstate/${t.slice(2, 6)}/${t}.json`) } },
      [`/d/${S}/g/${G}/summary.json`]: { counters: { blocks: 60, transactions: 3 } },
      [`/d/${S}/g/${G}/height/0.json`]: { heights },
      ...over,
    };
    return async (p) => files[p] ?? null;
  };
  const keep = [`${S}/block/${hashOf(60)}/index.html`, `${S}/txs/from/40/index.html`];
  const ok = await deletionList({ getJson: store(), slug: S, generation: G,
    txCursors: [40, 12], keep });
  ck('CONTROL: 60 block pages, 3 tx + 3 debug pages, 2 block cursors and 2 tx cursors, '
     + 'minus the 2 pages v6 overwrites',
     ok.summary.total === 59 + 3 + 3 + 2 + 1 && ok.summary.overwrittenByV6 === 2);
  ck('…the block cursors follow the v5 rule (head − 25k, down to ≥ 1)',
     v5BlockCursors(60).join() === '35,10' && v5BlockCursors(99092)[0] === 99067
       && v5BlockCursors(99092).at(-1) === 17);
  ck('…a page the v6 render overwrites is not in the list',
     !ok.keys.includes(keep[0]) && !ok.keys.includes(keep[1]));
  ck('…and the keys are page objects, sorted', ok.keys.every((k) => k.endsWith('/index.html'))
     && ok.keys.join() === [...ok.keys].sort().join());
  const refused = async (over, extra = {}) => {
    try { await deletionList({ getJson: store(over), slug: S, generation: G,
      txCursors: [40, 12], keep, ...extra }); return false; }
    catch (e) { return e instanceof DeletionListRefused; }
  };
  ck('a generation with address maps is refused, not half-listed',
     await refused({ [`/d/${S}/g/${G}/root.json`]: { chain: S, generation: G,
       maps: { height: [], addr: ['x'], txstate: [] } } }));
  ck('a root that names another generation is refused',
     await refused({ [`/d/${S}/g/${G}/root.json`]: { chain: S, generation: 'r2', maps: {} } }));
  const gap = {}; for (let n = 1; n <= 60; n++) if (n !== 30) gap[n] = hashOf(n);
  ck('a height map with a hole is refused',
     await refused({ [`/d/${S}/g/${G}/height/0.json`]: { heights: gap } }));
  ck('counts that disagree with the summary are refused',
     await refused({ [`/d/${S}/g/${G}/summary.json`]: { counters: { blocks: 60, transactions: 4 } } }));
  ck('tx cursors that do not strictly decrease are refused', await refused({}, { txCursors: [12, 40] }));
  const pages = { [`/${S}/txs/`]: `<a href="/${S}/txs/from/40">older</a>`,
    [`/${S}/txs/from/40`]: `<a href="/${S}/txs/from/12">older</a><a href="/${S}/txs/">newer</a>`,
    [`/${S}/txs/from/12`]: `<a href="/${S}/txs/from/40">newer</a>` };
  ck('the walk follows the older links to the end',
     (await walkTxCursors(async (p) => pages[p] ?? null, S)).join() === '40,12');
  let broke = false;
  try { await walkTxCursors(async (p) => (p.endsWith('/12') ? null : pages[p]), S); }
  catch (e) { broke = e instanceof DeletionListRefused; }
  ck('a walk that meets an unserved page is refused', broke);
  bite('mutation: ignoring --keep would list a page the v6 render overwrites',
       (await deletionList({ getJson: store(), slug: S, generation: G, txCursors: [40, 12],
         keep: [] })).keys.includes(keep[0]));
}

test('⑥ a sealed re-decided set replaces exactly its rows, and only rows it may replace');
const histFor = (txs = []) => ({ format: SNAPSHOT_FORMAT,
  provenance: { ...prov, kind: 'history-backfill' }, blocks: [7, 8, 9].map(block),
  transactions: txs });
const histWithheld = { txHash: HTX, blockNumber: 9, txIndexInBlock: 0, revertCode: 0,
  transactionFee: '0x2', outcome: 'pruned', bodyRetained: false, bodySource: 'store',
  storeOutcome: 'verified', refusalReason: 'withheld-no-terms', reason: 'no terms' };
let setN = 0;
/** A sealed set holding `rows`; a traced row gets a container in the set's own ct/. */
const makeSet = (rows) => {
  const dir = join(tmp, `set-${setN++}`);
  mkdirSync(join(dir, 'ct'), { recursive: true });
  for (const r of rows) {
    if (r.outcome === 'replayed') writeFileSync(join(dir, 'ct', `${r.txHash}.ct`), `SET-${r.txHash}`);
  }
  writeFileSync(join(dir, 'snapshot.json'), JSON.stringify({ format: REDECIDED_FORMAT,
    chain: 'aztec-testnet', provenance: prov, runtimeCommit: 'abd5aade', transactions: rows }));
  sealRedecidedSet(dir);
  return dir;
};
const redecidedRow = (n, tx, extra = {}) => traced(n, tx, { bodySource: 'store',
  recordedBy: 'abd5aade', redecided: { from: 'runtime-refused' }, ...extra });
{
  const setDir = makeSet([redecidedRow(13, RR)]);
  const set = readSealedRedecidedSet(setDir);
  const d = computeDelta({ follower, redecided: [set], mirrorDir: mirror, instance: 'aztec-testnet' });
  const r = d.snapshot.transactions.find((t) => t.txHash === RR);
  ck('the runtime-refused row is replaced by the re-decided trace', r.outcome === 'replayed'
     && r.recordedBy === 'abd5aade' && r.refusalReason === undefined && r.bodySource === 'store');
  ck('…its container comes from the set\'s own sealed directory',
     d.copies.some(([src, rel]) => src === join(setDir, 'ct', `${RR}.ct`) && rel === `ct/${RR}.ct`));
  ck('…the manifest names exactly that row', d.manifest.redecided.join() === RR);
  ck('…every other row is the follower\'s', d.snapshot.transactions.length
     === follower.transactions.length
     && d.snapshot.transactions.find((t) => t.txHash === NODE).recordedBy === 'abc');
  ck('…and the follower\'s live snapshot is untouched', JSON.stringify(follower) === followerBytes);

  // The limit covers a set's traces of published transactions too.
  const [OLD1, OLD2] = [76, 77].map(h);
  const notYet = (n, tx) => ({ ...follower.transactions.find((t) => t.txHash === RR), txHash: tx, blockNumber: n, txIndexInBlock: 7 });
  const g = { ...follower, transactions: [...follower.transactions, notYet(11, OLD1), notYet(12, OLD2)] };
  const lateSet = readSealedRedecidedSet(makeSet([redecidedRow(12, OLD2, { txIndexInBlock: 7 }), redecidedRow(11, OLD1, { txIndexInBlock: 7 })]));
  const was = computeDelta({ follower: g, mirrorDir: mirror, instance: 'aztec-testnet' });
  const one = computeDelta({ follower: g, redecided: [lateSet], mirrorDir: mirror, instance: 'aztec-testnet', base: was.manifest, lateLimit: 1 });
  const at = (x, tx) => x.snapshot.transactions.find((t) => t.txHash === tx);
  ck('a set\'s late traces beyond the limit leave their rows as published, and the manifest does not count them as replaced',
     at(one, OLD1).outcome === 'replayed' && JSON.stringify(at(one, OLD2)) === JSON.stringify(at(was, OLD2))
     && one.manifest.redecided.join() === OLD1 && one.manifest.lateTraces.left === 1 && !one.copies.some(([, rel]) => rel.includes(OLD2)));

  const refuses = (rows, extra = {}) => throwsAs(() => computeDelta({ follower,
    redecided: [readSealedRedecidedSet(makeSet(rows))], mirrorDir: mirror,
    instance: 'aztec-testnet', ...extra }), RedecidedSetRefused);
  ck('a set row over a TRACED follower row refuses the whole set',
     refuses([redecidedRow(13, RR), redecidedRow(10, NODE)]));
  ck('a set row over a non-runtime-refused refusal refuses the whole set',
     refuses([redecidedRow(12, STORE_REFUSED)]));
  ck('a set row at another block than the follower\'s refuses the set',
     refuses([redecidedRow(12, RR)]));
  ck('a set row that matches no published row refuses the set',
     refuses([redecidedRow(13, GHOST)]));
  ck('one transaction in two sets refuses', throwsAs(() => computeDelta({ follower,
    redecided: [set, readSealedRedecidedSet(makeSet([redecidedRow(13, RR)]))],
    mirrorDir: mirror, instance: 'aztec-testnet' }), RedecidedSetRefused));

  const sx = computeDelta({ follower, redecided: [readSealedRedecidedSet(makeSet([
    redecidedRow(13, RR, { bodySource: 'some-mirror' })]))], mirrorDir: mirror,
    instance: 'aztec-testnet' });
  const sr = sx.snapshot.transactions.find((t) => t.txHash === RR) ?? {};
  ck('a re-decided row from an unlisted source is withheld, not traced',
     sr.refusalReason === 'withheld-no-terms' && sr.container === undefined
     && !sx.copies.some(([s]) => s.endsWith(`${RR}.ct`)) && sx.manifest.withheld.join() === RR);

  // HISTORY: a row sealed withheld-no-terms before the store was cleared.
  const hist = histFor([histWithheld]);
  const dh = computeDelta({ follower, history: hist, mirrorDir: mirror,
    instance: 'aztec-testnet', fromBlock: 10 });
  const hr = dh.snapshot.transactions.find((t) => t.txHash === HTX);
  ck('a history row sealed withheld-no-terms publishes as not-attempted, store-held',
     hr.refusalReason === 'not-attempted' && hr.outcome === 'not-attempted'
     && hr.bodySource === 'store' && hr.storeOutcome === 'verified');
  ck('…and the sealed history object itself is not edited', hist.transactions[0].refusalReason
     === 'withheld-no-terms');
  const dhr = computeDelta({ follower, history: hist, mirrorDir: mirror,
    instance: 'aztec-testnet', fromBlock: 10,
    redecided: [readSealedRedecidedSet(makeSet([redecidedRow(9, HTX)]))] });
  ck('a re-decided set replaces a withheld history row with its trace',
     dhr.snapshot.transactions.find((t) => t.txHash === HTX).outcome === 'replayed'
     && dhr.manifest.redecided.join() === HTX);

  // L6 (Chain-Data-Ingestion §6.2 ⑥, as amended): `not-first-in-block` is replaceable from
  // the follower AND from a sealed history, and the delta takes the set's row in its place.
  // A refusal here is the failure being tested, so it is caught and reported as one rather
  // than ending the suite before it can say which arm went red.
  const deltaOrNull = (args) => { try { return computeDelta(args); } catch { return null; } };
  const nfibSet = makeSet([redecidedRow(11, NFIB, { txIndexInBlock: 1,
    redecided: { from: 'not-first-in-block' } })]);
  const dn = deltaOrNull({ follower, redecided: [readSealedRedecidedSet(nfibSet)],
    mirrorDir: mirror, instance: 'aztec-testnet' });
  const nr = dn?.snapshot.transactions.find((t) => t.txHash === NFIB);
  ck('L6: a follower `not-first-in-block` row is replaced by the re-decided trace',
     nr?.outcome === 'replayed' && nr.refusalReason === undefined && nr.txIndexInBlock === 1
     && dn.manifest.redecided.join() === NFIB);
  // THE EXIT FROM THE TRANSITIONAL `@3` HOLD: that set replaced the follower's only legacy
  // row, so the joined snapshot carries none and is written at `@4`; without the set it keeps
  // the row and stays `@3`, which is the control.
  const dHeld = deltaOrNull({ follower, mirrorDir: mirror, instance: 'aztec-testnet' });
  ck('L6 hold: the join is `@4` once a set has replaced the last legacy row, `@3` before',
     dn?.snapshot.format === SNAPSHOT_FORMAT && dHeld?.snapshot.format === STATED_FACTS_FORMAT);
  const HNFIB = h(31);
  const histNfib = histFor([{ txHash: HNFIB, blockNumber: 9, txIndexInBlock: 1, revertCode: 0,
    transactionFee: '0x2', outcome: 'not-first-in-block', refusalReason: 'not-first-in-block',
    reason: 'index 1' }]);
  histNfib.format = STATED_FACTS_FORMAT;
  const dhn = deltaOrNull({ follower, history: histNfib, mirrorDir: mirror,
    instance: 'aztec-testnet', fromBlock: 10,
    redecided: [readSealedRedecidedSet(makeSet([redecidedRow(9, HNFIB, { txIndexInBlock: 1 })]))] });
  ck('L6: …and so is a sealed history\'s `not-first-in-block` row',
     dhn?.snapshot.transactions.find((t) => t.txHash === HNFIB)?.outcome === 'replayed'
     && dhn.manifest.redecided.join() === HNFIB);
  // AND THE JOIN'S TOKEN. A post-L6 follower is `@4`; joined with that pre-L6 history its
  // output carries a row `@4` prohibits, so the delta keeps `@3`, which the reader reads
  // whole. Without the history's row it is `@4`, which is the control.
  const f4 = { ...follower, format: SNAPSHOT_FORMAT,
    transactions: follower.transactions.filter((t) => t.txHash !== NFIB) };
  const j3 = deltaOrNull({ follower: f4, history: histNfib, mirrorDir: mirror,
    instance: 'aztec-testnet', fromBlock: 10 });
  const j4 = deltaOrNull({ follower: f4, history: histFor([]), mirrorDir: mirror,
    instance: 'aztec-testnet', fromBlock: 10 });
  ck('L6: a `@4` follower joined with a history carrying `not-first-in-block` publishes '
     + 'under `@3`, and under `@4` without it',
     j3?.snapshot.format === STATED_FACTS_FORMAT
     && j3.snapshot.transactions.some((t) => t.refusalReason === 'not-first-in-block')
     && j4?.snapshot.format === SNAPSHOT_FORMAT);

  // THE SEAL.
  const tamper = makeSet([redecidedRow(13, RR)]);
  writeFileSync(join(tamper, 'ct', `${RR}.ct`), 'SWAPPED');
  ck('a container changed after sealing is refused',
     throwsAs(() => readSealedRedecidedSet(tamper), RedecidedSetRefused));
  const extra = makeSet([redecidedRow(13, RR)]);
  writeFileSync(join(extra, 'ct', `${GHOST}.ct`), 'SMUGGLED');
  ck('a file the seal does not cover is refused',
     throwsAs(() => readSealedRedecidedSet(extra), RedecidedSetRefused));
  const edited = makeSet([redecidedRow(13, RR)]);
  writeFileSync(join(edited, 'snapshot.json'), readFileSync(join(edited, 'snapshot.json'), 'utf8') + ' ');
  ck('rows changed after sealing are refused',
     throwsAs(() => readSealedRedecidedSet(edited), RedecidedSetRefused));
  const openDir = join(tmp, 'set-open');
  mkdirSync(openDir, { recursive: true });
  writeFileSync(join(openDir, 'snapshot.json'), JSON.stringify({ format: REDECIDED_FORMAT,
    transactions: [{ ...follower.transactions[5], outcome: 'not-attempted',
                     refusalReason: 'not-attempted' }] }));
  ck('a set with a row still not-attempted cannot be sealed',
     throwsAs(() => sealRedecidedSet(openDir), RedecidedSetRefused));
  ck('an unsealed set is refused by the reader',
     throwsAs(() => readSealedRedecidedSet(openDir), RedecidedSetRefused));
}

test('an input is a plain file below plain folders, and what is copied is what was read (lib/input-files.mjs)');
{
  // A follower with no store-body row, so a delta over it is written without a verifier.
  const plain = { ...follower, transactions: follower.transactions.filter((t) => t.txHash === NODE || t.txHash === RR) };
  const nodeRow = redecidedRow(13, RR, { bodySource: 'node' });
  /** Read a set, let `change` alter its folder, then write the delta: what became of it. */
  const written = async (change) => {
    const dir = makeSet([nodeRow]);
    const d = computeDelta({ follower: plain, redecided: [readSealedRedecidedSet(dir)], mirrorDir: mirror, instance: 'aztec-testnet' });
    change(dir);
    const out = mkdtempSync(join(tmp, 'plain-'));
    let error = null;
    try { await publishDelta(out, d, {}); } catch (e) { error = e; }
    const ct = join(out, 'snap', 'ct', `${RR}.ct`);
    return { error, copied: existsSync(ct) ? readFileSync(ct, 'utf8') : null, wrote: existsSync(join(out, 'manifest.json')) };
  };
  // Each link leads to the SAME bytes: only the form of the path can be what is refused.
  const linkTo = (p) => { const to = join(mkdtempSync(join(tmp, 'moved-')), 'it'); renameSync(p, to); symlinkSync(to, p); };
  const refusedPlain = (r, cls) => r.error instanceof cls && r.copied === null && !r.wrote;
  const same = await written(() => {});
  ck('CONTROL: an unchanged set\'s container is copied', same.error === null && same.copied === `SET-${RR}` && same.wrote);
  ck('a container that became a link after the set was read is not copied, and nothing is written',
     refusedPlain(await written((dir) => linkTo(join(dir, 'ct', `${RR}.ct`))), InputFileRefused));
  ck('…nor one whose folder became a link', refusedPlain(await written((dir) => linkTo(join(dir, 'ct'))), InputFileRefused));
  ck('…nor one below a set folder that became a link', refusedPlain(await written((dir) => linkTo(dir)), InputFileRefused));
  ck('…nor one with other bytes than were read',
     refusedPlain(await written((dir) => writeFileSync(join(dir, 'ct', `${RR}.ct`), 'OTHER')), InputRefused));
  ck('…nor one that is gone', refusedPlain(await written((dir) => rmSync(join(dir, 'ct', `${RR}.ct`))), InputRefused));

  // THE READERS: a set, a history, a retained body, each with one part of its path a link.
  const set = (part) => { const dir = makeSet([nodeRow]); linkTo(join(dir, part)); return () => readSealedRedecidedSet(dir); };
  ck('a set with a linked container, container folder, snapshot or seal is refused',
     [`ct/${RR}.ct`, 'ct', 'snapshot.json', 'SEALED.json'].every((part) => throwsAs(set(part), InputFileRefused)));
  const sealedHistory = () => {
    const dir = mkdtempSync(join(tmp, 'plain-history-')), text = JSON.stringify(histFor());
    writeFileSync(join(dir, 'snapshot.json'), text);
    writeFileSync(join(dir, 'SEALED.json'), JSON.stringify({ sha256: createHash('sha256').update(text).digest('hex') }));
    return dir;
  };
  const history = (part) => { const dir = sealedHistory(); linkTo(join(dir, part)); return () => readSealedHistory(dir); };
  ck('a history is read, and one with a linked snapshot, seal or folder is refused',
     readSealedHistory(sealedHistory()).snap.blocks.length === 3
     && ['snapshot.json', 'SEALED.json', ''].every((part) => throwsAs(history(part), InputFileRefused)));
  const bodies = mkdtempSync(join(tmp, 'plain-bodies-'));
  writeFileSync(join(bodies, `${RR}.bin`), 'BODY');
  const body = () => retainedBodyReader([bodies])(RR);
  const before = Buffer.from(body()).toString();
  linkTo(join(bodies, `${RR}.bin`));
  ck('a retained body is read, and a linked one is refused', before === 'BODY' && throwsAs(body, InputFileRefused));
  ck('what is not there is absent, and a folder is not a file', readInputFile(join(tmp, 'no', 'such')) === null
     && listInputFolder(join(tmp, 'no-such')).length === 0 && throwsAs(() => readInputFile(bodies), InputFileRefused));
  const pipe = join(tmp, 'plain-pipe');
  ck('a pipe is refused, without waiting for its other end', spawnSync('mkfifo', [pipe]).status === 0
     && throwsAs(() => readInputFile(pipe), InputFileRefused));

  // ONE ROW, ONE SET OF FILES: the follower holds the transaction a second time, higher up, with a
  // file in the archive. The set's row is the one kept, so only the set's file is copied.
  {
    const again = traced(14, RR, { bodySource: 'node' });
    writeFileSync(join(cap, `${RR}.ct`), 'ARCHIVED');
    const f = { ...plain, blocks: [...plain.blocks, block(14)], transactions: [...plain.transactions, again] };
    const dir = makeSet([nodeRow]);
    const d = computeDelta({ follower: f, redecided: [readSealedRedecidedSet(dir)], mirrorDir: mirror, instance: 'aztec-testnet' });
    rmSync(join(cap, `${RR}.ct`));
    const kept = d.snapshot.transactions.filter((t) => t.txHash === RR);
    ck('a transaction with two rows has the files of the row that is kept', kept.length === 1 && kept[0].blockNumber === 13
       && d.copies.filter(([, rel]) => rel === `ct/${RR}.ct`).map(([src]) => src).join() === join(dir, 'ct', `${RR}.ct`));
  }

  // WHAT BECOMES A FILE'S NAME.
  const row = plain.transactions[0];
  const odd = (f) => throwsAs(() => computeDelta({ follower: f, mirrorDir: mirror, instance: 'aztec-testnet' }), InputRefused);
  const oddRow = (extra) => odd({ ...plain, transactions: [{ ...row, ...extra }, ...plain.transactions.slice(1)] });
  ck('CONTROL: rows that name files beside the snapshot are taken',
     !oddRow({ sourceBundles: `sources/${NODE}.json`, positions: `positions/${NODE}.json` }) && !odd(plain));
  ck('a row that names a file anywhere else is refused, whichever member names it',
     ['container', 'sourceBundles', 'positions', 'instructions', 'callTrace'].every((m) =>
       ['../x.json', 'sources/../../x.json', '/x.json', 'sources//x.json', 7].every((v) => oddRow({ [m]: v })))
     && odd({ ...plain, artifactResolution: '../x.json' }));
  ck('a stated sha256 that is not one is refused', ['containerSha256', 'sourcesSha256'].every((m) =>
    ['/../../x.json', 'ab', 7].every((v) => oddRow({ [m]: v }))) && !oddRow({ containerSha256: 'a'.repeat(64) }));
  ck('a transaction or block hash that is not a hash is refused', oddRow({ txHash: `${NODE}/../x` })
     && odd({ ...plain, blocks: [{ ...plain.blocks[0], hash: '../x' }, ...plain.blocks.slice(1)] }));
}

test('a row WAITING for re-decision publishes as not-attempted, not as its old verdict (§6.2 ⑥)');
{
  // The follower as it lies on testnet: the generic-Error row is first in block, and a
  // runtime-refused row whose runtime NAMED its refusal sits beside it as the control.
  const NAMED = h(20);
  const fw = { ...follower, blocks: [10, 11, 12, 13, 14].map(block),
    transactions: [...follower.transactions.map((t) => (t.txHash === RR
      ? { ...t, firstInBlock: true } : t)),
    { txHash: NAMED, blockNumber: 14, txIndexInBlock: 0, firstInBlock: true, revertCode: 0,
      outcome: 'refused', refusalReason: 'runtime-refused', reason: 'HydrationDidNotConverge',
      refusal: 'HydrationDidNotConverge', detail: 'named by the runtime',
      recordedBy: 'abd5aade' }] };
  const inRR = fw.transactions.find((t) => t.txHash === RR);
  ck('vacuity: the input row IS runtime-refused (Error), first in block',
     inRR.refusalReason === 'runtime-refused' && inRR.refusal === 'Error' && inRR.firstInBlock);
  const d = computeDelta({ follower: fw, mirrorDir: mirror, instance: 'aztec-testnet' });
  const r = d.snapshot.transactions.find((t) => t.txHash === RR);
  ck('the waiting row publishes not-attempted, and the reason says it is being re-decided',
     r.outcome === 'not-attempted' && r.refusalReason === 'not-attempted'
     && /being re-decided/.test(r.reason));
  ck('…without the old verdict\'s words at the top level (no refusal, no detail)',
     r.refusal === undefined && r.detail === undefined && r.recordedBy === undefined);
  ck('…which it keeps, whole, under redecided.from',
     r.redecided?.select === 'generic-error' && r.redecided.from.refusalReason
     === 'runtime-refused' && r.redecided.from.refusal === 'Error'
     && r.redecided.from.recordedBy === '238a3a5b');
  ck('…and the manifest counts it as awaiting re-decision', d.manifest.awaitingRedecision === 1);
  const n = d.snapshot.transactions.find((t) => t.txHash === NAMED);
  ck('control: a runtime-refused row the runtime NAMED keeps its verdict',
     n.outcome === 'refused' && n.refusalReason === 'runtime-refused'
     && n.refusal === 'HydrationDidNotConverge');
  const ds = computeDelta({ follower: fw, mirrorDir: mirror, instance: 'aztec-testnet',
    redecided: [readSealedRedecidedSet(makeSet([redecidedRow(13, RR)]))] });
  ck('a later tick joining its sealed set replaces the waiting row with the answer',
     ds.snapshot.transactions.find((t) => t.txHash === RR).outcome === 'replayed'
     && ds.manifest.redecided.join() === RR && ds.manifest.awaitingRedecision === 0);
  ck('…and the follower\'s live snapshot is untouched', JSON.stringify(follower) === followerBytes
     && fw.transactions.find((t) => t.txHash === RR).refusal === 'Error');

  // --leave-pending: a row the runtime refused by a class a later runtime can answer (L6 / L7)
  // is left OUT of the sealed set, so the follower row keeps waiting and stays answerable.
  const lpDir = join(tmp, 'set-left-pending');
  mkdirSync(join(lpDir, 'ct'), { recursive: true });
  writeFileSync(join(lpDir, 'snapshot.json'), JSON.stringify({ format: REDECIDED_FORMAT,
    chain: 'aztec-testnet', provenance: prov, runtimeCommit: '7022c3d4', transactions: [],
    leftPending: [{ txHash: RR, blockNumber: 13, txIndexInBlock: 0,
      refusal: 'L1ToL2MessageReadUnanswerable', refusalReason: 'l1-to-l2-message-unseedable' }] }));
  sealRedecidedSet(lpDir);
  const dl = computeDelta({ follower: fw, mirrorDir: mirror, instance: 'aztec-testnet',
    redecided: [readSealedRedecidedSet(lpDir)] });
  const lr = dl.snapshot.transactions.find((t) => t.txHash === RR);
  ck('a set that left a row pending is accepted, and the row still publishes as awaiting re-decision',
     lr.outcome === 'not-attempted' && dl.manifest.awaitingRedecision === 1
     && dl.manifest.redecided.length === 0);
  const dk = computeDelta({ follower: fw, mirrorDir: mirror, instance: 'aztec-testnet',
    redecided: [readSealedRedecidedSet(makeSet([redecidedRow(13, RR, { outcome: 'refused',
      refusalReason: 'l1-to-l2-message-unseedable', refusal: 'L1ToL2MessageReadUnanswerable',
      reason: 'r', container: undefined, containerBytes: undefined })]))] });
  ck('control: the same refused row SEALED in a set is locked in as refused (no longer awaiting)',
     dk.snapshot.transactions.find((t) => t.txHash === RR).outcome === 'refused'
     && dk.manifest.awaitingRedecision === 0);
}

test('--leave-pending: rows refused by a named class are left out of the set, and recorded');
{
  const rows = [
    { txHash: h(31), blockNumber: 40, txIndexInBlock: 0, outcome: 'refused',
      refusal: 'L1ToL2MessageReadUnanswerable', refusalReason: 'l1-to-l2-message-unseedable',
      redecided: { runtimeCommit: '7022c3d4' } },
    { txHash: h(32), blockNumber: 41, txIndexInBlock: 0, outcome: 'refused',
      refusal: 'IntraBlockPredecessorsUnavailable', refusalReason: 'not-first-in-block' },
    { txHash: h(33), blockNumber: 42, txIndexInBlock: 0, outcome: 'replayed' },
    { txHash: h(34), blockNumber: 43, txIndexInBlock: 0, outcome: 'refused',
      refusal: 'ModuleRefusedReplay', refusalReason: 'runtime-refused' },
  ];
  const { kept, left } = leavePending(rows,
    ['IntraBlockPredecessorsUnavailable', 'L1ToL2MessageReadUnanswerable']);
  ck('the L6 and L7 refusals are left out; the trace and the other refusal are kept',
     kept.map((t) => t.txHash).join() === [h(33), h(34)].join()
     && left.map((t) => t.txHash).join() === [h(31), h(32)].join());
  ck('…each left-out row is recorded with its class, reason and runtime',
     left[0].refusal === 'L1ToL2MessageReadUnanswerable' && left[0].runtimeCommit === '7022c3d4'
     && left[1].refusalReason === 'not-first-in-block');
  ck('control: with no classes named, every row is kept', leavePending(rows, []).kept.length === 4
     && leavePending(rows, []).left.length === 0);
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ingest-range.mjs'), 'utf8');
  ck('ingest-range applies it before sealing and keeps the record under the seal',
     src.includes('const { kept, left } = leavePending(set.transactions, leavePendingClasses);')
     && src.indexOf('leavePending(set.transactions') < src.indexOf('const seal = sealRedecidedSet(out);'));
}

test('--max-load5: a re-decide worker starts a row only while load5 is below the bound');
{
  const seq = (...v) => { let i = 0; return () => [0, v[Math.min(i++, v.length - 1)], 0]; };
  const slept = [];
  const sleep = async (ms) => { slept.push(ms); };
  ck('load5 above the bound: the worker waits until it falls below',
     await admitWhenLoadBelow(20, { loadavg: seq(25, 21, 20, 19), sleep, pollMs: 5 }) === 3
     && slept.length === 3);
  ck('load5 below the bound: admitted at once',
     await admitWhenLoadBelow(20, { loadavg: seq(13), sleep }) === 0);
  ck('no bound (0): never waits, whatever the load',
     await admitWhenLoadBelow(0, { loadavg: seq(999), sleep }) === 0);
  ck('a stopped run stops waiting', await admitWhenLoadBelow(20,
    { loadavg: seq(99), sleep, stop: () => slept.length >= 5 }) === 2);
  ck('vacuity: the real os.loadavg is read (an unreachable bound admits at once)',
     await admitWhenLoadBelow(Number.MAX_VALUE) === 0);
}

test('--admit-for: a re-decide run starts rows only inside its admission window');
{
  ck('inside the window a row may start', admissionOpen(1000, 999));
  ck('at the deadline the window is closed (no row starts at or after it)',
     !admissionOpen(1000, 1000) && !admissionOpen(1000, 5000));
  ck('no --admit-for (Infinity): the window never closes', admissionOpen(Infinity, Number.MAX_VALUE));
  // The run wires the window into BOTH places a worker can start a row from: the load wait
  // gives up when the window closes, and the admission check refuses the next row.
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ingest-range.mjs'), 'utf8');
  ck('ingest-range stops the load wait when the window closes, and refuses the next row',
     src.includes("stop: () => stoppedBy !== null || !admissionOpen(admitUntil)")
     && src.includes("if (!admissionOpen(admitUntil)) { stoppedBy ??= 'admission-window-closed'; break; }"));
  ck('ingest-range saves every decided row as it is decided',
     /decided\+\+;\n(?:\s*\/\/[^\n]*\n)*\s*save\(\);/.test(src));
}

test('--max-load5: a value that is not a non-negative number is refused, not read as NaN');
{
  const refused = (v) => { try { parseMaxLoad5(v); return false; } catch (e) { return e instanceof RangeError; } };
  ck('abc, -1, NaN, Infinity, 1e3, "" and "20x" are refused',
     ['abc', '-1', 'NaN', 'Infinity', '1e3', '', '20x'].every(refused));
  ck('CONTROL: 0, 20 and 2.5 are read as numbers', parseMaxLoad5('0') === 0
     && parseMaxLoad5('20') === 20 && parseMaxLoad5('2.5') === 2.5);
  const cli = (v) => spawnSync(process.execPath, [join(here, 'ingest-range.mjs'), '--redecide',
    '--max-load5', v], { encoding: 'utf8', timeout: 60_000 });
  const bad = cli('abc');
  ck('ingest-range --redecide --max-load5 abc exits 2 naming the flag',
     bad.status === 2 && /--max-load5 must be a non-negative number/.test(bad.stderr));
  const good = cli('20');
  ck('CONTROL: --max-load5 20 passes the parse (it stops later, on the missing --input)',
     !/--max-load5 must/.test(good.stderr) && /usage: --redecide/.test(good.stderr));
}

test('a store-body row is published only after its bytes verify at publish');
{
  // A STUB verifier, standing in for the runtime's `txResultFromBody`: it admits exactly the bytes
  // GOOD[txHash]. The real verifier's own arms (a body for another transaction, a forged label,
  // trailing bytes) are in body-recheck-selftest.mjs, against the pinned runtime.
  const GOOD = { [STORE]: Buffer.from('genuine-store'), [STORE_REFUSED]: Buffer.from('genuine-refused') };
  const verify = async (tx, bytes) => {
    if (!GOOD[tx] || Buffer.compare(Buffer.from(bytes), GOOD[tx]) !== 0) {
      throw Object.assign(new Error('refused'), { outcome: 'hash-recomputation-failed' });
    }
  };
  verify.pin = { repo: 'stub', rev: 'stub-rev', bodyStoreSha256: 'stub-sha' };
  const bodies = (files) => {
    const d = join(tmp, `bodies-${Math.random().toString(36).slice(2)}`);
    mkdirSync(d, { recursive: true });
    for (const [tx, b] of Object.entries(files)) writeFileSync(join(d, `${tx}.bin`), b);
    return retainedBodyReader([d]);
  };
  const outDir = () => join(tmp, `out-${Math.random().toString(36).slice(2)}`);
  const refusal = async (d, gate) => {
    const out = outDir();
    let e = null;
    try { await publishDelta(out, d, gate); } catch (x) { e = x; }
    return { e, wrote: existsSync(out) };
  };
  const storeOnly = { ...follower, transactions: [traced(10, NODE, { bodySource: 'node' }), traced(11, STORE, { bodySource: 'store' })] };
  const dStore = computeDelta({ follower: storeOnly, mirrorDir: mirror, instance: 'aztec-testnet' });

  let r = await refusal(dStore, { verify: null });
  ck('with no verifier the store row is refused by name and NOTHING is written',
     r.e instanceof BodyRecheckMissing && r.e.message.includes(STORE) && !r.e.message.includes(NODE) && !r.wrote);
  const dNode = computeDelta({ follower: { ...follower, transactions: [traced(10, NODE, { bodySource: 'node' })] },
                               mirrorDir: mirror, instance: 'aztec-testnet' });
  let out = outDir();
  await publishDelta(out, dNode, { verify: null });
  ck('CONTROL: a node-body row is published with no verifier and no body',
     existsSync(join(out, 'snap', 'snapshot.json')));
  out = outDir();
  await publishDelta(out, dStore, { verify, readRetained: bodies({ [STORE]: GOOD[STORE] }) });
  ck('CONTROL: a retained body that verifies publishes the row',
     JSON.parse(readFileSync(join(out, 'snap', 'snapshot.json'), 'utf8')).transactions.some((t) => t.txHash === STORE));
  ck('the delta records which verifier decided (its pin), in manifest.bodyVerifier',
     JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).bodyVerifier?.rev === 'stub-rev');
  r = await refusal(dStore, { verify, readRetained: bodies({ [STORE]: GOOD[STORE_REFUSED] }) });
  ck('a retained body that is another transaction\'s is refused, and nothing is written',
     r.e instanceof BodyRecheckMissing && r.e.message.includes('hash-recomputation-failed') && !r.wrote);
  r = await refusal(dStore, { verify, readRetained: bodies({}) });
  ck('a row with no body to read and no store to fetch from is refused as unavailable',
     r.e instanceof BodyRecheckMissing && r.e.message.includes('body unavailable'));
  out = outDir();
  const fetched = [];
  await publishDelta(out, dStore, { verify, readRetained: bodies({}),
    fetchBody: async (tx) => { fetched.push(tx); return GOOD[tx] ?? null; } });
  ck('CONTROL: without a retained copy the body is fetched, verified, and the row published',
     fetched.length === 1 && fetched[0] === STORE && existsSync(join(out, 'snap', 'snapshot.json')));
  r = await refusal(dStore, { verify, readRetained: bodies({ [STORE]: GOOD[STORE_REFUSED] }),
    fetchBody: async (tx) => GOOD[tx] });
  ck('a retained copy that fails is NOT rescued by a good fetch: the retained bytes are what was used',
     r.e instanceof BodyRecheckMissing);
  // The exemption is by OUTCOME, never by the row's own `bodyRetained` flag.
  const flagged = { ...follower, transactions: [traced(11, STORE, { bodySource: 'store', bodyRetained: false })] };
  r = await refusal(computeDelta({ follower: flagged, mirrorDir: mirror, instance: 'aztec-testnet' }), { verify: null });
  ck('a replayed store row flagged bodyRetained:false is still verified (the flag exempts nothing)',
     r.e instanceof BodyRecheckMissing && r.e.message.includes(STORE));
  const prunedStore = { ...follower, transactions: [traced(10, NODE, { bodySource: 'node' }),
    { txHash: STORE, blockNumber: 11, txIndexInBlock: 0, revertCode: 0, outcome: 'pruned',
      reason: 'p', refusalReason: 'not-attempted', bodyRetained: false, bodySource: 'store' }] };
  out = outDir();
  await publishDelta(out, computeDelta({ follower: prunedStore, mirrorDir: mirror, instance: 'aztec-testnet' }), { verify: null });
  ck('CONTROL: a pruned store row (no body was used) needs no body', existsSync(join(out, 'snap', 'snapshot.json')));

  // The CLI: a hand-written marker carrying the formerly accepted checker id is REFUSED, not honoured.
  const snapDir = join(tmp, 'gate-follower');
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(join(snapDir, 'snapshot.json'), JSON.stringify(storeOnly));
  const marker = join(tmp, 'gate-marker.json');
  writeFileSync(marker, JSON.stringify({ checker: 'bd259cb3d1a78805e359df199e089ebdb2824e5c5dbf030968aca5f2d2cc31e2',
    at: '2026-12-19T00:00:00Z', basis: 'refetch', rows: { [STORE]: { verdict: 'MATCH' } } }));
  const cliOut = join(tmp, 'gate-cli-out');
  const cli = (...extra) => spawnSync(process.execPath, [join(here, 'site-publish.mjs'), 'delta',
    '--snapshot', snapDir, '--mirror', mirror, '--instance', 'aztec-testnet', '--out', cliOut, ...extra],
    { encoding: 'utf8' });
  let c = cli('--recheck', marker);
  ck('CLI: a self-written MATCH marker with the accepted checker id is refused (exit 2), nothing written',
     c.status === 2 && c.stderr.includes('--recheck is not accepted') && !existsSync(cliOut));
  c = cli();
  ck('CLI: with no --runtime the store row refuses the delta by name (exit 65), nothing written',
     c.status === 65 && c.stderr.includes(STORE) && !existsSync(cliOut));
  c = cli('--store-base', 'http://127.0.0.1:9/');
  ck('CLI: a --store-base off the store allow-list is refused (exit 2)',
     c.status === 2 && c.stderr.includes('allow-list') && !existsSync(cliOut));
}

test('a tick verifies only the store-body rows the previous verified run did not (SEC-930)');
{
  // S1, S2: follower rows whose bodies are retained here. H: a history row with no retained body
  // (fetched). A stub verifier COUNTS its calls; `ALT` is a second body it accepts for S1.
  const S1 = h(41), S2 = h(42), H = h(43), NEWR = h(44);
  for (const tx of [S1, S2, H, NEWR]) {           // their traces are in the archive mirror
    writeFileSync(join(cap, `${tx}.ct`), `CT-${tx}`);
    writeFileSync(join(cap, `${tx}.json`), '{}');
  }
  const OK = { [S1]: Buffer.from('s1'), [S2]: Buffer.from('s2'), [H]: Buffer.from('hh'), [NEWR]: Buffer.from('nn') };
  const ALT = Buffer.from('s1-alt');
  let calls = 0;
  const mkVerify = (pin) => { const v = async (tx, bytes) => { calls++;
    const b = Buffer.from(bytes);
    if (!(Buffer.compare(b, OK[tx] ?? Buffer.alloc(0)) === 0 || (tx === S1 && Buffer.compare(b, ALT) === 0))) {
      throw Object.assign(new Error('refused'), { outcome: 'hash-recomputation-failed' });
    }
  }; v.pin = pin; return v; };
  const PIN = { repo: 'stub', rev: 'stub-rev', bodyStoreSha256: 'stub-sha' };
  const retained = (files) => {
    const d = join(tmp, `inc-${Math.random().toString(36).slice(2)}`); mkdirSync(d, { recursive: true });
    for (const [tx, b] of Object.entries(files)) writeFileSync(join(d, `${tx}.bin`), b);
    return retainedBodyReader([d]);
  };
  const fetchBody = async (tx) => OK[tx] ?? null;
  const rowsOf = (extra = [], s2 = {}) => ({ ...follower, transactions: [
    traced(10, S1, { bodySource: 'store' }), traced(11, S2, { bodySource: 'store', ...s2 }),
    traced(12, H, { bodySource: 'store' }), ...extra] });
  const deltaOf = (f) => computeDelta({ follower: f, mirrorDir: mirror, instance: 'aztec-testnet' });
  const tick = async (f, { pin = PIN, previous = null, files = { [S1]: OK[S1], [S2]: OK[S2] } } = {}) => {
    calls = 0;
    const out = join(tmp, `inc-out-${Math.random().toString(36).slice(2)}`);
    const d = deltaOf(f);
    // A throw is returned, not raised, so a broken rule reddens arms rather than ending the suite.
    try {
      const res = await publishDelta(out, d, { verify: mkVerify(pin), readRetained: retained(files), fetchBody,
        previousBodyVerifier: previous });
      return { res, calls, bv: JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).bodyVerifier };
    } catch (err) { return { err, calls, res: {}, bv: { rows: {} } }; }
  };
  const first = await tick(rowsOf());
  ck('a missing manifest verifies every store-body row (3), and records them', !first.err && first.calls === 3
     && Object.keys(first.bv.rows).length === 3 && first.bv.rev === 'stub-rev' && /^r[0-9a-f]{12}$/.test(first.bv.generation));
  const again = await tick(rowsOf(), { previous: first.bv });
  ck('unchanged rows are skipped on an exact (row, body) match: 0 verified, 3 skipped',
     again.calls === 0 && again.res.skipped === 3 && Object.keys(again.bv.rows).length === 3);
  const added = await tick(rowsOf([traced(13, NEWR, { bodySource: 'store' })]), { previous: first.bv });
  ck('a NEW row is verified, and only it', added.calls === 1 && added.res.checked === 1 && added.bv.rows[NEWR]);
  const changedBody = await tick(rowsOf(), { previous: first.bv, files: { [S1]: ALT, [S2]: OK[S2] } });
  ck('a retained body whose bytes changed is verified again, not trusted',
     changedBody.calls === 1 && changedBody.bv.rows[S1].body !== first.bv.rows[S1].body);
  const changedRow = await tick(rowsOf([], { transactionFee: '0x99' }), { previous: first.bv });
  ck('a row that changed in any field is verified again', changedRow.calls === 1 && changedRow.bv.rows[S2].row !== first.bv.rows[S2].row);
  const newPin = await tick(rowsOf(), { previous: first.bv, pin: { ...PIN, bodyStoreSha256: 'other-sha' } });
  ck('a different runtime pin verifies every row again', newPin.calls === 3 && newPin.res.skipped === 0);
  const malformed = await tick(rowsOf(), { previous: { rows: first.bv.rows } });
  ck('a manifest with no verifier identity is no set at all: every row verified', malformed.calls === 3);
  const e = (await tick(rowsOf(), { previous: first.bv, files: { [S1]: Buffer.from('forged'), [S2]: OK[S2] } })).err;
  ck('a tampered retained body of an already-verified row still refuses, by name',
     e instanceof BodyRecheckMissing && e.message.includes(S1) && e.exitCode === 65);
}

test('L3 — the audit reads the TREE against the snapshots as they lie on disk');
{
  const tree = join(tmp, 'tree');
  const put = (rel, obj) => { mkdirSync(dirname(join(tree, rel)), { recursive: true });
    writeFileSync(join(tree, rel), JSON.stringify(obj)); };
  put('t/aa/bb/one/manifest.json', { chain: 'aztec-testnet', tx: NODE });
  put('t/aa/bb/two/manifest.json', { chain: 'aztec-testnet', tx: STORE });
  put(`d/aztec-testnet/ts/1/0000/${UNLAB}.json`,
      { chain: 'aztec-testnet', tx: UNLAB, trace: { availability: 'divergent' } });
  put(`d/aztec-testnet/ts/1/0000/${NFIB}.json`,
      { chain: 'aztec-testnet', tx: NFIB, trace: { availability: 'absent' } });
  put('t/cc/dd/other/manifest.json', { chain: 'aztec', tx: GHOST });   // another chain
  const clean = auditTree({ treeDir: tree, follower, chain: 'aztec-testnet' });
  ck('negative control: node, store and unlabelled traces the follower records all pass',
     clean.problems.length === 0 && clean.manifests === 2 && clean.tracedRows === 1);

  put('t/ee/ff/hist/manifest.json', { chain: 'aztec-testnet', tx: HTX });
  const hist = histFor([histWithheld]);
  ck('a history trace is refused when no history is given',
     auditTree({ treeDir: tree, follower, chain: 'aztec-testnet' }).problems.length === 1);
  ck('CONTROL: …and passes against the sealed history that records it',
     auditTree({ treeDir: tree, follower, histories: [hist], chain: 'aztec-testnet' })
       .problems.length === 0);

  put('t/ee/ff/ghost/manifest.json', { chain: 'aztec-testnet', tx: GHOST });
  put(`d/aztec-testnet/ts/1/0000/${GHOST}.json`,
      { chain: 'aztec-testnet', tx: GHOST, trace: { availability: 'ready' } });
  const dirty = auditTree({ treeDir: tree, follower, histories: [hist], chain: 'aztec-testnet' });
  ck('a planted trace and traced row for an unrecorded transaction are both found',
     dirty.problems.length === 2 && dirty.problems.every((p) => p.includes(GHOST)));

  const snapDir = join(tmp, 'follower');
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(join(snapDir, 'snapshot.json'), JSON.stringify(follower));
  const histDir = join(tmp, 'hist-sealed');
  mkdirSync(histDir, { recursive: true });
  const hb = JSON.stringify(hist);
  writeFileSync(join(histDir, 'snapshot.json'), hb);
  writeFileSync(join(histDir, 'SEALED.json'), JSON.stringify({
    sha256: (await import('node:crypto')).createHash('sha256').update(hb).digest('hex') }));
  const r = spawnSync(process.execPath, [join(here, 'site-publish.mjs'), 'audit',
    '--tree', tree, '--snapshot', snapDir, '--history', histDir, '--chain', 'aztec-testnet'],
    { encoding: 'utf8' });
  ck('the CLI refuses that tree with exit 65 and names the rule', r.status === 65
     && /Chain-Data-Ingestion §6\.2 ③/.test(r.stderr) && r.stderr.includes(GHOST)
     && !r.stderr.includes(HTX));
}

// ── the history backfill, through its CLI, against stub HTTP ────────────────────────────

const TX = { s: h(21), n1: h(22), n2: h(23), node: h(24), gone: h(25), outage: h(26) };
const chainTxs = { 2: [TX.s, TX.n1, TX.n2], 4: [TX.node], 5: [TX.gone], 6: [TX.outage] };
let rollupAddress = '0x1f435a7f';
let nodeInfoCalls = 0;
let flipAfter = Infinity;
// Blocks whose transaction list the stub answers EMPTY although their header used gas.
const emptyListFor = new Set();
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url.startsWith('/store/')) {
      const tx = `0x${req.url.match(/0x([0-9a-f]+)\.bin$/)[1]}`;
      // TX.n1 is at index 1 of block 2: since L6 a store-held body at ANY index is listed
      // and sealed `not-attempted`, as TX.s at index 0 is.
      if (tx === TX.s || tx === TX.n1) {
        res.writeHead(206); res.end(Buffer.from(tx.slice(2), 'hex')); return;
      }
      if (tx === TX.outage) { res.writeHead(503); res.end(); return; }
      res.writeHead(404); res.end(); return;
    }
    const { id, method, params } = JSON.parse(body);
    let result = null;
    if (method === 'node_getNodeInfo') {
      if (++nodeInfoCalls > flipAfter) rollupAddress = '0xe37a2663';
      result = { l1ChainId: 11155111, rollupVersion: 679261766, nodeVersion: 'stub',
                 l1ContractAddresses: { rollupAddress } };
    } else if (method === 'node_getBlock') {
      const n = params[0];
      const txs = chainTxs[n] ?? [];
      result = { hash: h(1000 + n), archive: { root: h(2000 + n) },
        header: { totalManaUsed: txs.length ? '0x5' : '0x0', lastArchive: { root: h(2000 + n - 1) },
          globalVariables: { blockNumber: n, timestamp: 1700000000 + n, coinbase: '0x0',
                             gasFees: { feePerL2Gas: '0x1' } } } };
      if (params[1]?.includeTransactions) {
        result.body = { txEffects: emptyListFor.has(n) ? []
          : txs.map((t) => ({ txHash: t, revertCode: 0, transactionFee: '0x2' })) };
      }
    } else if (method === 'node_getTxByHash') {
      result = params[0] === TX.node ? { txHash: TX.node } : null;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const runCli = (out, extra = []) => new Promise((resolve) => {
  const p = spawn(process.execPath, [join(here, 'backfill-history.mjs'), '--url', `${base}/rpc`,
    '--store-base', `${base}/store`, '--out', out, '--from', '1', '--to', '6',
    '--checkpoint', '2', '--chain', 'aztec-testnet', ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
  let so = '', se = '';
  p.stdout.on('data', (c) => { so += c; });
  p.stderr.on('data', (c) => { se += c; });
  p.on('close', (code) => resolve({ code, so, se }));
});

test('⑤ the history backfill lists every transaction as a named row, and seals');
{
  const out = join(tmp, 'history');
  const r = await runCli(out, ['--expect-rollup', '0x1F435A7F']);
  let rep = {};
  try { rep = JSON.parse(r.so); } catch { /* reported below */ }
  ck(`the CLI exits 0 and seals (${r.code})`, r.code === 0 && rep.sealed === true);
  ck('every block, contiguous', rep.blocks === 6 && rep.contiguous === true);
  const m = rep.members ?? {};
  // L6 (Chain-Data-Ingestion §6.2 ⑤, as amended): block 2's index-1 and index-2
  // transactions take the same rows an index-0 one does — `not-first-in-block` is retired.
  ck(`each historic transaction is a named member: ${JSON.stringify(m)}`,
     m['not-first-in-block'] === undefined && m['withheld-no-terms'] === undefined
     && m['not-attempted'] === 3 && m['body-unavailable'] === 2
     && m['body-source-unreachable'] === 1);
  ck('the store was asked for every body the node no longer serves, at every index',
     rep.storeCalls === 5);
  const { snap } = readSealedHistory(out);
  ck('the sealed snapshot reads back through the delta\'s own check', snap.blocks.length === 6);
  const w = snap.transactions.find((t) => t.txHash === TX.s);
  ck('the store-held body is not-attempted, store-sourced, and replayable',
     w.refusalReason === 'not-attempted' && w.outcome === 'not-attempted'
     && w.bodySource === 'store' && w.storeOutcome === 'verified' && w.container === undefined
     && /can be re-executed/.test(w.reason));
  const k1 = snap.transactions.find((t) => t.txHash === TX.n1);
  ck('…and so is one at index 1, sealed for ⑥ to decide, its sentence naming its index',
     k1.txIndexInBlock === 1 && k1.refusalReason === 'not-attempted'
     && k1.outcome === 'not-attempted' && k1.bodySource === 'store'
     && /at index 1 of block 2/.test(k1.reason));
  ck('a heartbeat per checkpoint is logged', (r.se.match(/"event":"heartbeat"/g) ?? []).length === 3);
  writeFileSync(join(out, 'snapshot.json'), readFileSync(join(out, 'snapshot.json'), 'utf8') + ' ');
  ck('an edited sealed history is refused by the delta', throwsAs(() => readSealedHistory(out), InputRefused));
  const again = await runCli(out);
  ck('a sealed directory is never extended', again.code !== 0 && /already sealed/.test(again.se));
}

test('⑤ the history backfill never records a block that used gas with no transaction');
{
  emptyListFor.add(2);
  const out = join(tmp, 'history-empty-list');
  const r = await runCli(out);
  emptyListFor.clear();
  ck('block 2 (which used gas) answered with an empty list: the CLI refuses, naming block 2 and that reason, and seals nothing',
     r.code !== 0 && /block 2: a block that used gas .* answered with no transaction/.test(r.se)
     && !existsSync(join(out, 'SEALED.json')));
}

test('the block backfill never records a block that used gas with no transaction');
{
  // A snapshot of blocks 1..3 from the history backfill, then backfill-blocks over 4..6 with
  // block 4's transaction list answered empty although it used gas.
  const seed = join(tmp, 'blocks-seed');
  await new Promise((resolve) => {
    const p = spawn(process.execPath, [join(here, 'backfill-history.mjs'), '--url', `${base}/rpc`,
      '--store-base', `${base}/store`, '--out', seed, '--from', '1', '--to', '3', '--chain', 'aztec-testnet'],
    { stdio: 'ignore' });
    p.on('close', resolve);
  });
  const dir = join(tmp, 'blocks-repair');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'snapshot.json'), readFileSync(join(seed, 'snapshot.json')));
  emptyListFor.add(4);
  // ASYNC: the stub node answers from this process, so a synchronous spawn would starve it.
  const r = await new Promise((resolve) => {
    const p = spawn(process.execPath, [join(here, 'backfill-blocks.mjs'), '--snapshot', dir, '--from', '4', '--to', '6',
      '--url', `${base}/rpc`, '--checkpoint', '1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', (c) => { stderr += c; });
    p.on('close', (status) => resolve({ status, stderr }));
  });
  emptyListFor.clear();
  const after = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8'));
  const nums = after.blocks.map((b) => b.number);
  ck(`block 4 (which used gas) answered with an empty list: the run stops there (exit 75), naming it, and records neither 4 nor anything above it (exit ${r.status}${r.status === 75 ? '' : `: ${String(r.stderr).split('\n').filter((l) => /Error|refus|usage/i.test(l)).slice(0, 3).join(' | ').slice(0, 400)}`})`,
     r.status === 75 && /stopped at block 4: a block that used gas/.test(r.stderr)
     && !nums.includes(4) && !nums.includes(5) && !nums.includes(6) && nums.includes(3));
}

test('the block backfill BELOW the record: a stop leaves the blocks the record held above it, and says so');
{
  // A record of 1..6 with 4 and 5 missing (the repair this tool exists for), then backfill-blocks over
  // 4..5 with block 4's list answered empty: 6 was already held, so the hole stays below it.
  const seed = join(tmp, 'blocks-seed-below');
  await new Promise((resolve) => {
    const p = spawn(process.execPath, [join(here, 'backfill-history.mjs'), '--url', `${base}/rpc`,
      '--store-base', `${base}/store`, '--out', seed, '--from', '1', '--to', '6', '--chain', 'aztec-testnet'],
    { stdio: 'ignore' });
    p.on('close', resolve);
  });
  const s = JSON.parse(readFileSync(join(seed, 'snapshot.json'), 'utf8'));
  s.blocks = s.blocks.filter((b) => b.number !== 4 && b.number !== 5);
  s.transactions = s.transactions.filter((t) => t.blockNumber !== 4 && t.blockNumber !== 5);
  const dir = join(tmp, 'blocks-repair-below');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(s));
  emptyListFor.add(4);
  const r = await new Promise((resolve) => {
    const p = spawn(process.execPath, [join(here, 'backfill-blocks.mjs'), '--snapshot', dir, '--from', '4', '--to', '5',
      '--url', `${base}/rpc`, '--checkpoint', '1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '', stdout = '';
    p.stderr.on('data', (c) => { stderr += c; });
    p.stdout.on('data', (c) => { stdout += c; });
    p.on('close', (status) => resolve({ status, stderr, stdout }));
  });
  emptyListFor.clear();
  const nums = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8')).blocks.map((b) => b.number);
  let rep = {};
  try { rep = JSON.parse(r.stdout); } catch { /* reported below */ }
  ck(`below the record, stopped at block 4: exit 75, block 6 still held above the hole, the run SAYS the record holds it and lists the gap (exit ${r.status})`,
     r.status === 75 && nums.includes(6) && !nums.includes(4) && !nums.includes(5)
     && /the record already holds 1 block\(s\) above it \(from 6\), so it has a hole from block 4/.test(r.stderr)
     && !/nothing at or above it was recorded/.test(r.stderr)
     && rep.contiguous === false && JSON.stringify(rep.gaps) === JSON.stringify([[3, 6]]));
}

test('⑤ a reorged follower block is replaced by a canonical re-fetch, never by an edit');
{
  // The follower recorded block 12 above finality; a reorg replaced it, so its block 13
  // does not link. The node's canonical 12 is what `block()` builds.
  const orphan = { ...block(12), hash: h(5512), archiveRoot: h(5612) };
  const ORPHAN_TX = h(77);
  const reorged = { ...follower, blocks: [10, 11, 13].map(block).concat([orphan]),
    transactions: [...follower.transactions.filter((t) => t.blockNumber !== 12),
      { txHash: ORPHAN_TX, blockNumber: 12, txIndexInBlock: 1, revertCode: 0,
        outcome: 'not-first-in-block', refusalReason: 'not-first-in-block', reason: 'i1' }] };
  ck('CONTROL: the follower with a reorged block is refused (13 does not link to 12)',
     throwsAs(() => computeDelta({ follower: reorged, mirrorDir: mirror,
       instance: 'aztec-testnet' }), InputRefused));
  const plain = { format: SNAPSHOT_FORMAT, provenance: { ...prov, kind: 'history-backfill' },
    blocks: [block(12)], transactions: [] };
  ck('an ordinary history at that height is refused: it disagrees with the follower',
     throwsAs(() => computeDelta({ follower: reorged, history: [plain], mirrorDir: mirror,
       instance: 'aztec-testnet' }), InputRefused));
  // The re-fetch, through the CLI against the stub node: heights mode, sealed.
  const out = join(tmp, 'canonical');
  writeFileSync(join(tmp, 'heights.txt'), '12\n');
  const r = await runCli(out, ['--heights', join(tmp, 'heights.txt')]);
  let rep = {};
  try { rep = JSON.parse(r.so); } catch { /* reported below */ }
  const seal = existsSync(join(out, 'SEALED.json'))
    ? JSON.parse(readFileSync(join(out, 'SEALED.json'), 'utf8')) : {};
  ck(`--heights re-fetches exactly the named heights and seals (${r.code})`,
     r.code === 0 && rep.sealed === true && rep.blocks === 1 && seal.heights?.join() === '12');
  const { snap: canon } = readSealedHistory(out);
  ck('…as a canonical-refetch snapshot', canon.provenance.kind === 'canonical-refetch');
  let d = { snapshot: { blocks: [], transactions: [] }, manifest: { superseded: [] } };
  try {
    d = computeDelta({ follower: reorged, history: [canon], mirrorDir: mirror,
      instance: 'aztec-testnet' });
  } catch (e) { console.log(`  (delta refused: ${e.message})`); }
  const b12 = d.snapshot.blocks.find((b) => b.number === 12);
  ck('the delta publishes the canonical block, and the range is one chain',
     b12?.hash === h(1012) && d.manifest.superseded.join() === '12');
  ck('…with the canonical block\'s rows, not the orphan\'s',
     !d.snapshot.transactions.some((t) => t.txHash === ORPHAN_TX)
       && d.snapshot.transactions.filter((t) => t.blockNumber === 12).length
          === canon.transactions.length);
  ck('the follower\'s snapshot object is not edited', reorged.blocks.some((b) => b.hash === h(5512)));
}

test('⑤ a node whose rollup changes mid-run seals nothing');
{
  const out = join(tmp, 'history-flip');
  nodeInfoCalls = 0; flipAfter = 2; rollupAddress = '0x1f435a7f';
  const r = await runCli(out);
  ck('the run fails and names the change', r.code !== 0 && /rollup changed/.test(r.se));
  ck('…and writes no seal', !existsSync(join(out, 'SEALED.json')));
  flipAfter = Infinity; rollupAddress = '0x1f435a7f';
  const r2 = await runCli(join(tmp, 'history-wrong'), ['--expect-rollup', '0xe37a2663']);
  ck('a node serving another rollup than expected is refused at the start', r2.code !== 0
     && /not the expected/.test(r2.se));
}

test('⑤ an interrupted backfill resumes without re-fetching what it saved');
{
  const out = join(tmp, 'history-resume');
  const rpc = async (m, p) => {
    const r = await fetch(`${base}/rpc`, { method: 'POST', body: JSON.stringify({ id: 1, method: m, params: p }) });
    return (await r.json()).result;
  };
  const fetchBody = async () => ({ status: 404, bytes: null });
  let die = 5;
  const failing = async (m, p) => { if (m === 'node_getBlock' && p[0] === die) throw new Error('cut'); return rpc(m, p); };
  let threw = false;
  try { await backfillHistory({ rpc: failing, fetchBody, outDir: out, from: 1, to: 6,
                                concurrency: 1, checkpoint: 2 }); }
  catch { threw = true; }
  const saved = JSON.parse(readFileSync(join(out, 'snapshot.json'), 'utf8')).blocks.length;
  ck('the interruption leaves the checkpointed blocks on disk', threw && saved === 4);
  const rep = await backfillHistory({ rpc, fetchBody, outDir: out, from: 1, to: 6,
                                      concurrency: 1, checkpoint: 2 });
  ck(`the resume fetches only the rest and seals (${rep.rpcCalls} calls)`,
     rep.sealed && rep.blocks === 6 && rep.rpcCalls <= 2 + 2 * 2 + 2);
  bite('mutation: a backfill that ignored the saved blocks would make more calls',
       rep.rpcCalls < 2 + 6 + 4);
}

test('a read record: what was read before is not read again, and the containers are listed, not copied');
{
  const sha = (x) => createHash('sha256').update(x).digest('hex');
  const dir = join(tmp, 'read-record');
  const mir = join(dir, 'mirror'), cap = join(mir, 'captures', 'aztec-testnet');
  mkdirSync(cap, { recursive: true });
  const [M1, M2] = [901, 902].map(h);
  // The record leaves out what changed moments ago, and a file's ctime can't be set: so its clock is a day ahead.
  const ahead = { now: () => BigInt(Date.now() + 86_400_000) * 1_000_000n };
  const put = (path, bytes) => { writeFileSync(path, bytes); utimesSync(path, 1_700_000_000, 1_700_000_000); };
  const row = (n, tx) => traced(n, tx, { containerSha256: sha(`CT-${tx}`), containerBytes: 69, bodySource: 'node' });
  for (const tx of [M1, M2]) put(join(cap, archiveNames(row(10, tx)).ct), `CT-${tx}`);
  const plain = { ...follower, transactions: [row(10, M1), row(11, M2), traced(12, RR, { outcome: 'refused',
    refusalReason: 'runtime-refused', refusal: 'Error', container: undefined, containerBytes: undefined })] };
  const setDir = makeSet([redecidedRow(12, RR)]);
  const at = join(dir, 'record.json');
  const run = (reader) => computeDelta({ follower: plain, redecided: [readSealedRedecidedSet(setDir, reader)],
    mirrorDir: mir, instance: 'aztec-testnet', ...(reader ? { reader } : {}) });
  const kept = (clock = ahead) => { const r = openReadRecord(at, clock); const d = run(r); r.save(); return { r, d }; };

  const full = run();
  const first = kept(), again = kept();
  ck('the first run reads every file, and says how much', first.r.count.read === 3 && first.r.count.known === 0
     && first.r.count.readBytes === 2 * 69 + 70);
  ck('the next one reads none', again.r.count.read === 0 && again.r.count.known === 3);
  ck('the delta is the same with a record, with a filled one, and without', [first.d, again.d].every((d) =>
     JSON.stringify([d.snapshot, d.manifest, d.copies]) === JSON.stringify([full.snapshot, full.manifest, full.copies])));

  const ct1 = join(cap, archiveNames(row(10, M1)).ct);
  put(ct1, `CX-${M1}`);                                       // in place, of the same length, and its mtime put back
  const changed = openReadRecord(at);
  const held = run(changed);
  ck('a file rewritten in place, of the same length and with its old mtime, is read again, and its row is held',
     changed.count.read === 1 && held.manifest.pending?.fromBlock === 10);
  put(ct1, `CT-${M1}`);
  for (const [what, spoil] of [['size', (st) => ({ ...st, size: '1' })], ['mtime', (st) => ({ ...st, mtime: '1' })], ['ctime', (st) => ({ ...st, ctime: '1' })],
    ['no ctime', ({ ctime, ...st }) => st],
    ['inode', (st) => ({ ...st, ino: '1' })], ['device', (st) => ({ ...st, dev: '999999' })], ['digest', (st) => ({ ...st, sha256: 'x' })]]) {
    kept();
    const doc = JSON.parse(readFileSync(at, 'utf8'));
    doc.files[ct1] = spoil(doc.files[ct1]);
    writeFileSync(at, JSON.stringify(doc));
    const r = openReadRecord(at); run(r);
    ck(`an entry with ${what.startsWith('no ') ? what : `another ${what}`} is no entry: the file is read`, r.count.read === 1 && r.count.known === 2);
  }
  kept();
  rmSync(at);
  const fresh = kept({}), fresher = kept({});                 // the real clock: all three were changed just now
  ck('a file changed moments ago is read, and read again by the next run', fresh.r.count.read === 3 && fresher.r.count.read === 3);
  for (const [what, bytes] of [['cut off', '{"format'], ['of another format', '{"format":"x","files":{}}']]) {
    writeFileSync(at, bytes);
    const r = openReadRecord(at); run(r);
    ck(`a record that is ${what} is an empty one, and that is said`, r.count.read === 3 && r.problem !== null);
  }
  kept();
  writeFileSync(join(setDir, 'ct', `${RR}.ct`), `SEY-${RR}`);
  ck('a sealed file that changed after it was recorded refuses the set', throwsAs(() => run(openReadRecord(at)), RedecidedSetRefused));
  put(join(setDir, 'ct', `${RR}.ct`), `SET-${RR}`);
  const elsewhere = join(dir, 'elsewhere.ct'); renameSync(ct1, elsewhere); symlinkSync(elsewhere, ct1);
  ck('a link is refused although the record knows the name', throwsAs(() => run(openReadRecord(at)), InputFileRefused));
  rmSync(ct1); renameSync(elsewhere, ct1);
  const gone = `${ct1}.gone`; renameSync(ct1, gone);
  const g = run(openReadRecord(at));
  ck('a file that is gone is missing, recorded or not', g.snapshot.transactions.find((t) => t.txHash === M1)?.outcome === 'trace-pending');
  renameSync(gone, ct1);
  const twice = openReadRecord(join(dir, 'none.json'));
  ck('a file asked for twice in one run is read once', twice.digest(ct1).sha256 === twice.digest(ct1).sha256 && twice.count.read === 1);
  ck('a file is said by the descriptor that was read', statInputFile(ct1).size === '69'
     && digestInputFile(ct1).sha256 === sha(`CT-${M1}`) && digestInputFile(`${ct1}.none`) === null && statInputFile(`${ct1}.none`) === null);

  // What the ingest is handed.
  const out = (name) => join(dir, name);
  const d = kept().d;
  // The set's row says its body came from the store; this test is about files, so both runs are given none to check.
  const nodeRows = { ...d, snapshot: { ...d.snapshot, transactions: d.snapshot.transactions.map((t) => ({ ...t, bodySource: 'node' })) } };
  await publishDelta(out('copied'), nodeRows, { verify: null });
  await publishDelta(out('listed'), nodeRows, { verify: null }, { listContainers: true });
  const list = JSON.parse(readFileSync(join(out('listed'), 'snap', 'containers.json'), 'utf8'));
  const names = [M1, M2, RR].map((tx) => `ct/${tx}.ct`).sort();
  ck('CONTROL: without a list every container is copied, and there is no list', listInputFolder(join(out('copied'), 'snap', 'ct')).map((f) => `ct/${f}`).join() === names.join()
     && !existsSync(join(out('copied'), 'snap', 'containers.json')));
  ck('with one none is copied', listInputFolder(join(out('listed'), 'snap', 'ct')).length === 0);
  ck('the list names for each the file it lies in, its sha256 and its length', list.format === 'blocktracer/snapshot-containers@1'
     && Object.keys(list.containers).sort().join() === names.join()
     && names.every((n) => { const b = readFileSync(join(out('copied'), 'snap', n)); const c = list.containers[n];
       return c.sha256 === sha(b) && c.bytes === b.length && readFileSync(c.path).equals(b); }));
  ck('the snapshot is the same either way', readFileSync(join(out('copied'), 'snap', 'snapshot.json')).equals(readFileSync(join(out('listed'), 'snap', 'snapshot.json'))));
}

// ── falsifying mutations: the SHIPPED SOURCE, rewritten one needle at a time ─────────────
//
// Each arm copies tools/chain, applies one rewrite to a real file, and runs this suite against
// the copy with SITE_PUBLISH_SELFTEST_MUTANT=1 (which skips this section). The suite must go
// red. The needle is checked to be present exactly once BEFORE the rewrite, so an arm that a
// later edit moved fails loudly instead of being silently unkillable.
const MUTANTS = [
  ['a block that lists a transaction with no row is published (held back no more)',
   'site-publish.mjs', '        if (b.number > baseHead) first = Math.min(first, b.number);\n', ''],
  ['a listing without a row is held even in a block already published',
   'site-publish.mjs', '        if (b.number > baseHead) first = Math.min(first, b.number);',
   '        first = Math.min(first, b.number);'],
  ['a row cut by a hold above its listing block counts as present',
   'site-publish.mjs', 'if (at !== undefined && at <= readyTo) continue;', 'if (at !== undefined) continue;'],
  ['a trace that has not arrived holds its block back again',
   'site-publish.mjs', '(ctFile === null || deferred.has(t0.txHash)', '(deferred.has(t0.txHash)'],
  ['a trace that is already served goes back to pending',
   'site-publish.mjs', 'if (!traceIsServed(t0) && (ctFile === null', 'if ((ctFile === null'],
  ['the limit of late traces is not kept',
   'site-publish.mjs', 'if (left > 0) left -= 1; else deferred.add(t.txHash);', 'left -= 1;'],
  ['late traces are taken in the order of the snapshot',
   'site-publish.mjs', '.sort((x, y) => x.blockNumber - y.blockNumber || x.txIndexInBlock - y.txIndexInBlock)', ''],
  ['a run that only adds traces publishes nothing',
   'site-publish.mjs', '(head !== baseHead || lateAdded > 0)', '(head !== baseHead)'],
  ['a published transaction whose trace files are not whole stops the site',
   'site-publish.mjs', ' || (stale && t0.blockNumber <= baseHead)', ''],
  ['a trace whose files are not whole uses up the limit',
   'site-publish.mjs', 'if (left > 0 && statedDigestProblem(row,', 'if (false && statedDigestProblem(row,'],
  ['a recorded file is trusted whatever the file system says of it now',
   'lib/read-record.mjs', 'if (was && HEX.test(was.sha256) && same(was, st)) {', 'if (was && HEX.test(was.sha256)) {'],
  ['a recorded file is trusted though it is another inode',
   'lib/read-record.mjs', "'ctime', 'ino', 'dev']", "'ctime', 'dev']"],
  ['a recorded file is trusted by the time a program can set',
   'lib/read-record.mjs', "'mtime', 'ctime', 'ino'", "'mtime', 'ino'"],
  ['a file changed moments ago is recorded',
   'lib/read-record.mjs', 'if (now() - changedAt(d.stat) > SETTLED_NS) next[file]', 'next[file]'],
  ['a container is listed with the digest of another',
   'site-publish.mjs', 'listed[rel] = { path: resolve(src), sha256: was, bytes: length };', "listed[rel] = { path: resolve(src), sha256: copies[0][2], bytes: length };"],
  ['a set\'s traces are not limited',
   'site-publish.mjs', '    if (deferred.has(t.txHash)) return null;   // checked', '    if (false) return null;   // checked'],
  ['a pending row loses the figures of the finished replay',
   'site-publish.mjs', "'sourcesSha256', 'sourceBundles'])", "'sourcesSha256', 'sourceBundles', 'effects', 'recording'])"],
  ['a pending row still names its container',
   'site-publish.mjs', "for (const k of ['container', 'containerBytes',", "for (const k of ['containerBytes',"],
  ['an input may say trace-pending',
   'site-publish.mjs', '  if (t) {\n    throw new InputRefused(`${what} carries', '  if (false) {\n    throw new InputRefused(`${what} carries'],
  ['a listing is matched to its row by exact letter case',
   'site-publish.mjs', 'const key = String(tx).toLowerCase();', 'const key = String(tx);'],
  ['a head below the published one is published as changed (held no more)',
   'site-publish.mjs', '(head !== baseHead || lateAdded > 0) && heldBelowPublished === null,', '(head !== baseHead || lateAdded > 0),'],
  ['the runs in a row come from the state file the tick keeps, not from the last published manifest',
   'site-publish.mjs', '        replacing: counts.runs,',
   '        replacing: Object.fromEntries(replacing.map((r) => [r.tx, (Number(base?.pending?.replacing?.[r.tx]) || 0) + 1])),'],
  ['S5-CONTAINER-BYTES at the site: a file that is not the bytes the row names is published as its trace',
   'site-publish.mjs', '      if (ctFile === null || stale) {', '      if (ctFile === null) {'],
  ['ONE ROW PER TRANSACTION removed: overlapping histories publish a transaction twice',
   'site-publish.mjs', '  rows.length = 0; rows.push(...unique.rows);', '  void unique;'],
  ['SEC-930 tick: a recorded row is trusted whatever its retained bytes now are',
   'lib/body-recheck.mjs', 'if (known && bytes !== null && sha256(bytes) === prev.body)', 'if (known && bytes !== null)'],
  ['SEC-930 tick: a recorded row is trusted even when the row changed',
   'lib/body-recheck.mjs', 'const known = prev && prev.row === digest;', 'const known = !!prev;'],
  ['SEC-930 tick: every row is trusted once any manifest exists (a new row skipped)',
   'lib/body-recheck.mjs', 'const known = prev && prev.row === digest;', 'const known = previous !== null;'],
  ['SEC-930 tick: NO manifest is read as "everything was verified" (an unretained row skipped)',
   'lib/body-recheck.mjs', 'if (known && bytes === null) {', 'if ((known || previous === null) && bytes === null) {'],
  ['SEC-930 tick: a manifest from another verifier (or none named) is accepted',
   'lib/body-recheck.mjs', '  if (bodyVerifier.rev !== pin.rev || bodyVerifier.bodyStoreSha256 !== pin.bodyStoreSha256) return null;\n', ''],
  ['the store-only gate, re-added: a store or unlabelled trace is withheld again',
   'site-publish.mjs', `    const r = redecide(t0, 'follower');`,
   `    if (t0.bodySource !== 'node' && TRACED_OUTCOMES.includes(t0.outcome)) { rows.push({ txHash: t0.txHash, blockNumber: t0.blockNumber, txIndexInBlock: t0.txIndexInBlock, revertCode: t0.revertCode, outcome: 'pruned', bodySource: t0.bodySource ?? 'store', refusalReason: 'withheld-no-terms', reason: 'no terms' }); continue; }\n    const r = redecide(t0, 'follower');`],
  ['the gate on UNLABELLED rows only (an absent bodySource read as the store)',
   'site-publish.mjs', `    const r = redecide(t0, 'follower');`,
   `    if (t0.bodySource === undefined && TRACED_OUTCOMES.includes(t0.outcome)) { rows.push({ txHash: t0.txHash, blockNumber: t0.blockNumber, txIndexInBlock: t0.txIndexInBlock, revertCode: t0.revertCode, outcome: 'pruned', refusalReason: 'withheld-no-terms', reason: 'no terms' }); continue; }\n    const r = redecide(t0, 'follower');`],
  ['the admission window never closes',
   'lib/redecided-set.mjs', 'export const admissionOpen = (admitUntilMs, nowMs = Date.now()) => nowMs < admitUntilMs;',
   'export const admissionOpen = (admitUntilMs, nowMs = Date.now()) => true;'],
  ['ingest-range ignores the admission window when admitting a row',
   'ingest-range.mjs', "      if (!admissionOpen(admitUntil)) { stoppedBy ??= 'admission-window-closed'; break; }\n", ''],
  ['ingest-range saves only once a minute again',
   'ingest-range.mjs', '      save();\n      if (Date.now() - lastProgress > 60_000)', '      if (Date.now() - lastProgress > 60_000)'],
  ['the terms gate lets every source through (no allow-list)',
   'lib/refusal.mjs', `export const isClearedBodySource = (source) => source === undefined || source === null`,
   `export const isClearedBodySource = (source) => true || source === undefined || source === null`],
  ['the delta skips the terms gate on follower rows',
   'site-publish.mjs', `    const w = termsGate(t0);\n    if (w) { rows.push(w); continue; }`, ''],
  ['the delta skips the terms gate on re-decided rows',
   'site-publish.mjs', `    const w = termsGate(row);\n    if (w) { rows.push(w); return; }`, ''],
  ['--leave-pending leaves nothing out',
   'lib/redecided-set.mjs', "    if (names.size && t.outcome === 'refused' && names.has(t.refusal)) {",
   "    if (false && names.size && t.outcome === 'refused' && names.has(t.refusal)) {"],
  ['ingest-range seals without applying --leave-pending',
   'ingest-range.mjs', '    const { kept, left } = leavePending(set.transactions, leavePendingClasses);',
   '    const { kept, left } = { kept: set.transactions, left: [] };'],
  ['the delta drops bodySource from a published trace (provenance lost)',
   'site-publish.mjs', 'const t = { ...t0, container:', 'const t = { ...t0, bodySource: undefined, container:'],
  ['a re-decided set may replace ANY row',
   'lib/redecided-set.mjs',
   '  return !TRACED_OUTCOMES.includes(row?.outcome) && allowed.includes(row?.refusalReason);',
   '  return true;'],
  ['a re-decided row at another block is accepted',
   'site-publish.mjs',
   '    if (r.row.blockNumber !== t.blockNumber || r.row.txIndexInBlock !== t.txIndexInBlock) {',
   '    if (false) {'],
  ['a re-decided row that matches nothing is ignored',
   'site-publish.mjs', '  if (replacement.size) {', '  if (false) {'],
  ['the audit accepts a trace of an unrecorded transaction',
   'site-publish.mjs', '    if (!recorded.has(String(m.tx).toLowerCase())) {', '    if (false) {'],
  ['the audit ignores the sealed histories',
   'site-publish.mjs', 'for (const s of [follower, ...histories])', 'for (const s of [follower])'],
  ['a history row sealed withheld-no-terms is published as it stands',
   'site-publish.mjs', `  if (t?.refusalReason !== 'withheld-no-terms') return t;`, '  return t;'],
  ['the seal does not cover container bytes',
   'lib/redecided-set.mjs',
   '    if (files[rel].sha256 !== seal.files[rel]) {', '    if (false) {'],
  ['an input file may be a link',
   'lib/input-files.mjs', 'const FILE = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;', 'const FILE = C.O_RDONLY | C.O_NONBLOCK;'],
  ['an input\'s folder may be a link',
   'lib/input-files.mjs', 'const FOLDER = C.O_DIRECTORY | C.O_NOFOLLOW;', 'const FOLDER = C.O_DIRECTORY;'],
  ['a set\'s file is copied without comparing it with what was read',
   'site-publish.mjs', '    if (was !== undefined && (bytes === null || sha256(bytes) !== was)) {', '    if (false) {'],
  ['a row may name any file',
   'site-publish.mjs', '    for (const m of FILE_MEMBERS) named(r, m, r.txHash);\n', ''],
  ['a stated sha256 may be anything',
   'site-publish.mjs', '      if (r[m] != null && !isDigest(r[m]))', '      if (false)'],
  ['a dropped row still brings its files',
   'site-publish.mjs', '  const keptCopies = keptRows.flatMap((t) => copiesOf.get(t) ?? []);', '  const keptCopies = [...copiesOf.values()].flat();'],
  ['a canonical re-fetch is treated as an ordinary history (no supersede)',
   'site-publish.mjs', `    const isCanon = hs.provenance?.kind === 'canonical-refetch';`,
   '    const isCanon = false;'],
  ['the history backfill withholds a store-held body again',
   'lib/refusal.mjs',
   `      condition: 'historic-range-not-replayed',\n      where: where ?? 'lib/refusal.mjs historicStoreBodyNotReplayed',`,
   `      condition: 'body-only-from-no-terms-source',\n      where: where ?? 'lib/refusal.mjs historicStoreBodyNotReplayed',`],
  ['a row waiting for re-decision publishes its old runtime-refused verdict',
   'site-publish.mjs', '    if (awaitsRedecision(t0)) {', '    if (false) {'],
  ['the waiting placeholder keeps the old verdict\'s refusal and detail',
   'lib/redecided-set.mjs', '  delete row.refusal; delete row.detail;\n', ''],
  ['every runtime-refused row is taken as waiting, a named refusal included',
   'lib/redecided-set.mjs', '      && GENERIC_ERROR_CLASSES.includes(t.refusal),', ','],
  // L6 (Chain-Data-Ingestion §6.2 ⑤ and ⑥, as amended; Data-Contract §5.2a).
  ['L6: a follower `not-first-in-block` row is not replaceable',
   'lib/redecided-set.mjs', "  follower: Object.freeze(['runtime-refused', 'runtime-budget-exceeded', 'not-first-in-block',\n    'not-attempted', 'l1-to-l2-message-unseedable']),",
   "  follower: Object.freeze(['runtime-refused', 'runtime-budget-exceeded',\n    'not-attempted', 'l1-to-l2-message-unseedable']),"],
  ['L6: a history `not-first-in-block` row is not replaceable',
   'lib/redecided-set.mjs',
   "  history: Object.freeze(['not-attempted', 'withheld-no-terms', 'runtime-budget-exceeded',\n    'not-first-in-block', 'l1-to-l2-message-unseedable']),",
   "  history: Object.freeze(['not-attempted', 'withheld-no-terms', 'runtime-budget-exceeded',\n    'l1-to-l2-message-unseedable']),"],
  ['the history backfill records a gas-using block from an empty transaction list',
   'backfill-history.mjs', '        if (tp) throw new HistoryRefused(`block ${n}: ${tp}`);', ''],
  ['the block backfill records a gas-using block from an empty transaction list',
   'backfill-blocks.mjs', '    if (tp) { stoppedAt = { block: n, why: tp }; break; }', ''],
  ['L6: the delta stamps the follower\'s `@4` over joined rows it prohibits',
   'site-publish.mjs', '    format: joinedFormat,', '    format: followerFormat,'],
  ['L6: the history backfill seals an index > 0 row `not-first-in-block` again',
   'backfill-history.mjs', "    const byHash = await call('node_getTxByHash', [eff.txHash]);",
   "    if (i !== 0) return { ...base, outcome: 'not-first-in-block', refusalReason: "
     + "'not-first-in-block', reason: 'index > 0' };\n"
     + "    const byHash = await call('node_getTxByHash', [eff.txHash]);"],
  // TWO MUTANTS FOR THE HOLD, because it has two defences. With the settle removed the
  // WRITER GATE refuses the delta outright (the fifth element: the suite must die on that
  // refusal, which is the "production cannot drift" property); with the gate removed too,
  // the exit arm itself must go red.
  ['L6 hold: without the settle, the writer gate refuses a needless `@3` join',
   'site-publish.mjs', '  settleHeldFormat(snapshot);\n', '',
   /carries no row blocktracer\/chain-snapshot@4 prohibits/],
  ['L6 hold: without the settle or the gate, the join keeps `@3` after its last legacy row',
   'site-publish.mjs',
   "  settleHeldFormat(snapshot);\n  recountSnapshot(snapshot);\n  if (requiresRefusalReason(snapshot.format)) assertRefusalsAreClosed(snapshot.transactions);\n  assertWritableSnapshot(snapshot, 'site-publish.mjs delta');",
   "  recountSnapshot(snapshot);\n  if (requiresRefusalReason(snapshot.format)) assertRefusalsAreClosed(snapshot.transactions);"],
  ['--max-load5 admits a worker whatever the load',
   'lib/redecided-set.mjs', '  for (let load5 = loadavg()[1]; load5 >= maxLoad5 && !stop(); load5 = loadavg()[1]) {',
   '  for (let load5 = 0; false; ) {'],
  ['--max-load5 reads the 1-minute load, not the 5-minute one',
   'lib/redecided-set.mjs', '  for (let load5 = loadavg()[1]; load5 >= maxLoad5 && !stop(); load5 = loadavg()[1]) {',
   '  for (let load5 = loadavg()[0]; load5 >= maxLoad5 && !stop(); load5 = loadavg()[0]) {'],
];
if (!IN_MUTANT) {
  test('falsifying mutations: each rewrite of the shipped source reddens this suite');
  for (const [label, file, needle, repl, refusal] of MUTANTS) {
    const root = mkdtempSync(join(tmpdir(), 'site-publish-mutant-'));
    const chainCopy = join(root, 'tools', 'chain');
    cpSync(here, chainCopy, { recursive: true });
    const f = join(chainCopy, file);
    const src = readFileSync(f, 'utf8');
    const hits = src.split(needle).length - 1;
    if (hits !== 1) {
      bite(`${label} — NEEDLE FOUND ${hits} TIMES in ${file}; the arm is not testing anything`, false);
      rmSync(root, { recursive: true, force: true });
      continue;
    }
    writeFileSync(f, src.replace(needle, repl));
    const r = spawnSync(process.execPath, [join(chainCopy, 'site-publish-selftest.mjs')],
      { encoding: 'utf8', env: { ...process.env, SITE_PUBLISH_SELFTEST_MUTANT: '1' } });
    const reds = (r.stdout.match(/^ {2}FAIL /gm) ?? []).length;
    // A mutant with an expected REFUSAL bites when the suite dies on exactly that refusal;
    // every other mutant must redden at least one arm.
    if (refusal) {
      bite(`${label} (refused: ${refusal.test(r.stderr)})`, r.status !== 0 && refusal.test(r.stderr));
    } else {
      bite(`${label} (${reds} arm(s) red)`, r.status !== 0 && reds > 0);
    }
    rmSync(root, { recursive: true, force: true });
  }
}

server.close();
rmSync(tmp, { recursive: true, force: true });
// Behaviour arms plus one per source mutation (MUTANTS). A mutant run counts the behaviour arms only.
// +11 for L6: +4 behaviour arms (an index-1 history row sealed `not-attempted`; a
// follower and a history `not-first-in-block` row each replaced by a re-decided set; the
// join keeps `@3` for a row `@4` prohibits) and +4 source mutations, one per new rule.
// and, for the L6 `@3` hold, the join's `@3` -> `@4` exit with its control (+1), and two mutants
// (+2): the settle removed (the writer gate must refuse) and settle and gate removed (the exit
// arm must redden).
// +7 for ONE ROW PER TRANSACTION: 6 behaviour arms (the 74- and 5-shaped duplicates, decided over
// not-attempted, the manifest, the seam, the no-rule refusal) and 1 source mutant.
// +13 for the SEC-930 tick's incremental re-verify (8 behaviour arms, 5 source mutants).
// +4 for a block recorded only from answers for it: 2 behaviour arms (the history backfill and the
// block backfill each refuse an empty transaction list for a block that used gas), 2 source mutants.
// +1 for the block backfill run BELOW the record: a stop leaves the blocks held above it, and the
// run says so instead of claiming nothing above it was recorded.
// +10 for a block that lists a transaction with no row: 6 behaviour arms (held, nothing invented,
// its control, not held in a published block, a row cut by a hold above, letter case), 4 mutants.
// +3 for a head below the published one: 2 behaviour arms (held by name, its control), 1 mutant.
// +6 for files that are not the row's bytes, held as replacing: 5 behaviour arms, 1 mutant.
// +1 for both holds in one tick: a replacing trace and a block listing a transaction with no row.
// +6 for the runs kept by the tick (--replacing-state): 5 behaviour arms, 1 mutant (today's --base count).
// +1 for the uploader's converted container, whose row is published.
// +12 for a trace that has not arrived (`trace-pending`): 7 behaviour arms, 5 mutants.
// +14 for the limit of late traces: 8 behaviour arms, 6 mutants.
// +22 for inputs that are plain files below plain folders: 16 behaviour arms, 6 mutants.
// +28 for a record of what was read: 23 behaviour arms, 5 mutants.
const BASE_ARMS = 298;
const EXPECTED = BASE_ARMS - (IN_MUTANT ? MUTANTS.length : 0);
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
  process.exit(1);
}
if (failed) { console.error(`\nFAIL — ${failed} problem(s)`); process.exit(1); }
console.log('OK');
