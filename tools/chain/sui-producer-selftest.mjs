#!/usr/bin/env node
// sui-producer-selftest.mjs — the Sui producer's facts and refusals, watched going red.
//
//   node tools/chain/sui-producer-selftest.mjs
//
// Offline and toolchain-free: no network, no recorder, no `ct-print`. Everything is
// driven from literals shaped exactly as Sui's GraphQL service and `sui replay` 1.81
// write them (field names and nesting copied from a mainnet transaction read on
// 2026-10-20). A TRACED row needs a container, which this repository refuses to commit,
// so traced rows are exercised by `just sui-range` against the network; this suite
// covers what can be decided without one:
//
//   §1  the facts module: roles (sponsored, self-paid, system), the cost vector's signed
//       rebate, the payload, and the declarations a reader must be told
//   §2  the effects comparison a traced row publishes, against a planted mismatch
//   §3  the version-addressed prestate read off the effects
//   §4  the producer end to end over a container-free window: the denominator is every
//       transaction the enumeration saw, and a broken window or a foreign recording is
//       refused rather than published around
//   §5  the endpoint-horizon probe's verdict: a rung that stops being served fails it,
//       and so does a control the endpoint answered
//   §6  the GraphQL transcript: request keys, the tip mark, and a replay that serves what
//       it holds and misses — loudly — what it does not
//   §7  the floor's reason names the execution layer, not the state, and the
//       verification sentence names what a mismatch becomes
//   §8  the union of windows: both windows' history, in any order, and a refusal where
//       the windows disagree
//   §9  package identity from the executed record: every package object in
//       the committed transcripts decoded and re-encoded byte for byte, the decoded facts
//       against what GraphQL reported for five of them, and the packages three real
//       transactions entered, taken from what their traces stepped into
//   §10 source resolution: each entered package's provider, outcome and revision —
//       a system package at the manifest revision of its epoch's protocol, its bytes tied
//       to that protocol's compiled snapshot, an upgraded registered package at the version
//       that ran, an unregistered one `not found` with its reason — and the one fetch path's
//       refusals, that it and git connect only to the address they validated, and that git
//       verifies against a system certificate bundle from a fixed list, never one the
//       caller's environment names
//   §11 source verification: compiled modules against the bytes that ran, per module and per
//       package; a mismatch discards the whole bundle (with a matching bundle in the same run
//       as its control); a flipped chain byte turns a verified module into a mismatch; the
//       build tree is the plan's files and same-commit local dependencies, under two named
//       build profiles: `v6` (bytecode version 6) is tried only after a `default` mismatch,
//       both attempts are kept, the rate is stated both ways and re-derived (a forged figure
//       is caught), and a package `v6` still does not reproduce is classified (compiler era;
//       named address 0x0). The dependency graph is resolved offline before the compiler
//       starts: a dependency missing from the cache refuses the build with the compiler never
//       started, a cached graph is staged with `local` paths only, and the compiler's
//       environment leaves git no transport but `file` (checked with the real git). Its
//       real-compile arms (§11b) run only when SUI_BIN names a `sui` binary, are counted
//       apart, and otherwise report NOT MEASURED
//
// §9's inputs, and why each is what it is. No mock: the package bytes are the committed
// transcripts' own `objectBcs` (what `sui replay` read). The GraphQL side is
// `measurements/sui-package-identity.json`, a reading `sui-package-identity-check.mjs
// --record` took from the mainnet service; it is committed so the comparison runs offline.
// The executed record is `measurements/sui-entered-modules.json`: per transaction, the
// modules its trace's steps landed in, as the served tree produced from these same
// transcripts publishes them (`--record-entered` says how). It is a STAND-IN FOR THE
// TRACE'S FRAMES, because the containers are not committed: read from staging.blocktracer.org
// at the `measuredAt` the fixture states, which served the tree `r2-staging.yml` builds from
// the fixture's `deployedCommit` (the site exposes no build id, so that commit is the staging
// branch's tip at the time; the transcripts, `nix/sui.nix` and the producer are unchanged
// between it and this tree). The producer publishes exactly the path-table entries a step's
// `path_id` names, so the list is the trace's own record passed through, not a second
// judgement — but it is not independent of the trace, and the arms claim only what that
// allows: that `enteredPackages` maps executed module paths to identities the transcript's
// own `objectBcs` holds, and that the count follows the executed record. What it cannot
// show: a module entered only through a native function (it has no step), and a frame's
// `version_id`/`module.address` pair as the recorder writes it (paths carry the storage id
// only). Three inputs are BUILT, each from real
// decoded packages, and the arm says so: a truncated and an extended object (the decoder's
// controls), a module map put out of order, and frames carrying a storage id and a runtime
// id (the record above has storage ids only, so the frame form is exercised on frames
// written from it). No committed transaction entered exactly one package — every traced one
// steps into 0x1 and 0x2 — so the one-package control of the plan is a two-package one.
//
// §10's inputs. The plan and the answers it was made from are
// `measurements/sui-source-plan.json`, written by `sui-source-plan.mjs --record`: the snapshot
// manifest's entries for the protocols used and the ones beside them (and 28–30, around 29,
// which has a snapshot directory and no manifest entry), the full list of protocols the
// manifest holds, the compiled snapshot's per-module SHA-256 for each protocol used, and
// MVR's answers verbatim (reduced to the fields read). Every arm re-plans from those answers
// and the committed transcripts, so it measures `lib/sui-source.mjs` and not the fixture's
// own verdicts. BUILT inputs, each said in its arm: Bridge (0xb) as a package identity, since
// no committed transaction entered it; a registry answer moved to GitLab or given a `..`
// path, since every repository MVR named here is on GitHub; and the fetch-path arms, which
// run `fetchLimited` against a STUB transport and resolver. The stub is justified because
// what those arms test — a redirect not followed, a body cut off mid-stream, an address
// refused before the request, the address the transport is handed — needs a server that
// misbehaves on demand, and the suite is offline; the stub returns standard `Response`
// objects, so `fetchLimited`'s own reading of status, headers and the body stream is what
// runs. The resolver stubs include a REBINDING one (a public answer first, a private one on
// every later call), which is what a DNS name whose answers change can do between a
// check and a connect.
//
// The production transport (`pinnedTransport`) is also run over REAL sockets: two plain-HTTP
// servers this suite starts on loopback, on one port, at 127.0.0.1 and 127.0.0.2. That is not
// a mock: the request goes through Node's HTTP client, the connection's `lookup` and the
// kernel's TCP stack exactly as in production, and which server accepted it is the
// observation. Two seams make it offline, each said where it is used: the client is
// `http.request` on the servers' port rather than `https.request` on 443 (TLS is Node's own,
// unchanged), and the address rule is narrowed to accept 127.0.0.1 alone, so that address
// stands in for the public one a real check passes. The two arms that observe 127.0.0.2 are
// skipped by name on macOS, which has no such address by default (see `secondLoopbackArm`).
// The git arms record the argv and environment a STUB process runner is given, because the
// pin and the trust store under test are arguments and variables; no git runs there.
//
// §11's dependency arms fill the dependency cache with literal packages through the cache's
// own `store` and replace the compiler with a stub that records its argv, its environment and
// the manifests it would read: what is under test is the resolution, the refusal and the
// rewrite BEFORE the compiler, and a real compile is not run by this suite. The pinned fetch
// into the cache runs over the stub git and stub transport described above. The compiler's
// git restriction is checked with the REAL git binary in that environment: an https remote
// is refused by git's own transport check, which happens before any connection, and a
// file:// remote is the control.
//
// Every arm that asserts a refusal or a distinction has a control beside it that takes
// the other branch, so the arm measures the rule and not the fixture
// (spec/Testing/Verification-Harness-Traps.md).

import { execFile as execFileCb } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { graphqlUrlFor, inputVersionsOf } from './lib/sui-graphql.mjs';
import {
  CHAIN_SLUG, IDENTITY, INSTRUCTION_SET, costVectorForRow, executionsForRow, IDENTIFIER_ENCODING, MIN_TRACED_PROTOCOL, payloadForRow, PRESTATE_STRATEGY, reachReasonFor, RECORDER, rolesForRow, VERIFICATION,
} from './lib/sui-producer-facts.mjs';
import { ACQUISITION_FORMAT, effectsFacts, main as produce } from './produce-sui-snapshot.mjs';
import { compareReadings } from './sui-horizon-probe.mjs';
import { mergeWindows } from './merge-sui-windows.mjs';
import { isTipDependent, requestKey, startTranscriptServer } from './sui-graphql-transcript.mjs';
import {
  compareFacts, decodeObjectBcs, encodePackageObject, enteredPackages, linkedDependency,
  normalizeId, packageFacts, packagesFromTranscript,
} from './lib/sui-packages.mjs';
import { ENTERED, READING as IDENTITY_READING, TRANSCRIPTS } from './sui-package-identity-check.mjs';
import {
  CA_BUNDLES, classifyLicence, fetchLimited, fetchPackageFiles, gitBlobId, gitPinArgs, gitTree, isNonPublicAddress, MIN_GIT_VERSION,
  mvrSourcePlan, OUTCOMES, pinnedTransport, republicationFor, systemSourcePlan,
} from './lib/sui-source.mjs';
import { enteredIdentities, PLAN, planFor, replan } from './sui-source-plan.mjs';
import {
  dependencyCache, dependencyEntries, fetchIntoCache, needsImplicit, SYSTEM_DEPENDENCIES,
} from './lib/sui-deps.mjs';
import {
  BUILD_PROFILES, buildPackage, CLASSIFICATIONS, compareModules, COMPILER_NETWORK, compilerNetworkEnv, localDependencyPath,
  NETNS_PREFIX, networkIsolation, NO_ROUTE_PROXY, packageVerdict, PROFILE_ORDER, rederive,
  publishableLog, rederivePackage, suiVersion, verificationRates, verifyBundle, verifyPackage, ZERO_ADDRESS,
} from './lib/sui-verify.mjs';
import {
  checkReading, FIXTURE_DIR, FIXTURE_EXPECTED, fixtureBundle, READING as VERIFY_READING,
} from './sui-source-verify.mjs';

let asserted = 0;
let failed = 0;
const ck = (label, cond) => {
  asserted++;
  if (!cond) { failed++; console.error(`  FAIL  ${label}`); } else console.error(`  ok    ${label}`);
};
const test = (name) => console.error(`\n${name}`);

// Arms a platform cannot run are SKIPPED BY NAME, never silently and never as a pass: each
// prints a SKIP line with its reason, is counted in `skipped` and not in `asserted`, and the
// declared count at the end is `asserted + skipped`. The only such arms are the real-socket
// ones that bind 127.0.0.2, which macOS does not configure on its loopback interface by
// default. `SUI_SELFTEST_PLATFORM` forces the platform, so the skip path can be run on any
// host; the run says when it was forced.
const PLATFORM = process.env.SUI_SELFTEST_PLATFORM || process.platform;
const skips = { count: 0, names: [] };
/** Why `platform` cannot run an arm that binds a second loopback address, or null. */
const secondLoopbackSkip = (platform) => (platform === 'darwin' ? 'darwin: no 127.0.0.2 by default' : null);
/**
 * Run `arm()` (which makes its own `ck` calls), or skip it by name on a platform that has no
 * second loopback address; `tally` receives the skip. Returns whether the arm ran.
 */
async function secondLoopbackArm(name, arm, { platform = PLATFORM, tally = skips, log = console.error } = {}) {
  const why = secondLoopbackSkip(platform);
  if (why === null) { await arm(); return true; }
  tally.count++;
  tally.names.push(name);
  log(`  SKIP  (${why}): ${name}`);
  return false;
}

const A = `0x${'a'.repeat(64)}`;
const B = `0x${'b'.repeat(64)}`;
const ZERO = `0x${'0'.repeat(64)}`;

/** A transaction as `checkpointWithTransactions` returns it. */
const tx = ({ digest, sender = A, gasSponsor = A, status = 'SUCCESS', first } = {}) => ({
  digest,
  kind: 'ProgrammableTransaction',
  sender,
  gasSponsor,
  gasPrice: '750',
  gasBudget: '5000000',
  status,
  lamportVersion: 100,
  executionError: null,
  gasSummary: { computationCost: 1000, storageCost: 2000, storageRebate: 1500,
                nonRefundableStorageFee: 15 },
  effectsJson: {
    status: { success: status === 'SUCCESS' },
    gasUsed: { computationCost: '1000', storageCost: '2000', storageRebate: '1500',
               nonRefundableStorageFee: '15' },
    eventsDigest: 'EvT1',
    lamportVersion: '100',
    changedObjects: [
      { objectId: B, inputState: 'INPUT_OBJECT_STATE_EXISTS', inputVersion: '41' },
      { objectId: A, inputState: 'INPUT_OBJECT_STATE_DOES_NOT_EXIST' },
    ],
    unchangedConsensusObjects: [{ kind: 'READ_ONLY_ROOT', objectId: '0x6', version: '7' }],
    unchangedLoadedRuntimeObjects: [{ objectId: '0xd1', version: '9' }],
  },
  transactionJson: {
    kind: { programmableTransaction: { commands: [first ?? {
      moveCall: { package: B, module: 'pool', function: 'swap' } }] } },
    gasPayment: { owner: gasSponsor },
  },
});

test('§1 the facts module');
{
  const self = rolesForRow(tx({ digest: 'S' }));
  const sponsored = rolesForRow(tx({ digest: 'P', gasSponsor: B }));
  const system = rolesForRow(tx({ digest: 'Z', sender: ZERO, gasSponsor: ZERO }));
  ck('a sponsored transaction publishes sender, sponsor and fee payer as distinct roles',
     JSON.stringify(sponsored) === JSON.stringify([
       { role: 'sender', address: A }, { role: 'sponsor', address: B },
       { role: 'feePayer', address: B }]));
  ck('CONTROL: a self-paid one publishes no sponsor, so the role tracks the transaction',
     JSON.stringify(self) === JSON.stringify([
       { role: 'sender', address: A }, { role: 'feePayer', address: A }]));
  ck('a system transaction (sender and gas owner @0x0) publishes no role at all',
     system.length === 0);

  const cost = costVectorForRow({ computationCost: 1000, storageCost: 2000,
                                  storageRebate: 1500, nonRefundableStorageFee: 15,
                                  gasPrice: 750, gasBudget: 5000000 });
  const byName = Object.fromEntries(cost.map((c) => [c.name, c]));
  ck('the cost vector is four entries, not one',
     JSON.stringify(cost.map((c) => c.name))
       === '["computation","storage","storageRebate","nonRefundableStorageFee"]');
  ck('the storage rebate is its own NEGATIVE entry, not a subtraction left to the reader',
     byName.storageRebate.used === '-1500' && byName.storage.used === '2000');
  ck('CONTROL: a zero rebate is published as 0, not as -0',
     costVectorForRow({ storageRebate: 0 }).find((c) => c.name === 'storageRebate').used === '0');
  ck('computation carries its price and the budget as its limit',
     byName.computation.price === '750' && byName.computation.limit === '5000000');

  ck('the payload of a Move call names the call and its package',
     JSON.stringify(payloadForRow(tx({ digest: 'S' })))
       === JSON.stringify({ raw: '', selector: `${B}::pool::swap`, target: B }));
  ck('CONTROL: a block opening with a non-Move command names the command kind',
     payloadForRow(tx({ digest: 'S', first: { splitCoins: {} } })).selector === 'splitCoins');

  ck('the declarations: slug `sui`, a Move recorder, version-addressed prestate',
     CHAIN_SLUG === 'sui' && RECORDER.id === 'sui-move' && PRESTATE_STRATEGY === 'version-addressed');
  ck('digests are base58 and addresses hex — not base64 (codetracer-pm issue 2026-10-20)',
     IDENTIFIER_ENCODING.transaction === 'base58' && IDENTIFIER_ENCODING.block === 'base58'
     && IDENTIFIER_ENCODING.address === 'hex');
  ck('the traced floor is defined by protocol version 38', MIN_TRACED_PROTOCOL === 38);
  ck('an untraced execution carries its reason, a traced one does not',
     executionsForRow('why')[0].reason === 'why' && !('reason' in executionsForRow(null)[0]));
  ck('--node names resolve to GraphQL services and a URL passes through; garbage is refused',
     graphqlUrlFor('mainnet') === 'https://graphql.mainnet.sui.io/graphql'
     && graphqlUrlFor('https://x.invalid/graphql') === 'https://x.invalid/graphql'
     && (() => { try { graphqlUrlFor('mainnet-ish'); return false; } catch { return true; } })());
}

test('§2 the effects comparison');
{
  const published = tx({ digest: 'S' }).effectsJson;
  const replayed = { V2: { status: 'Success', events_digest: 'EvT1', lamport_version: 100,
    gas_used: { computationCost: '1000', storageCost: '2000', storageRebate: '1500',
                nonRefundableStorageFee: '15' } } };
  const same = effectsFacts(published, replayed);
  ck('a faithful replay reproduces all seven facts',
     same.reproduced && same.matched === 7 && same.mismatched === 0);
  const off = effectsFacts(published, { V2: { ...replayed.V2,
    gas_used: { ...replayed.V2.gas_used, computationCost: '1001' } } });
  ck('CONTROL: one gas figure off by one is a divergence that names the field',
     !off.reproduced && off.mismatched === 1 && off.mismatches[0].field === 'computationCost');
  const failure = effectsFacts({ ...published, status: { success: false } },
    { V2: { ...replayed.V2, status: { Failure: { error: 'InsufficientCoinBalance' } } } });
  ck('an on-chain failure that replays as a failure matches on status',
     failure.mismatches.every((m) => m.field !== 'status'));
  const missing = effectsFacts(published, {});
  ck('a replay with no effects is seven mismatches, not seven vacuous matches',
     missing.mismatched === 7 && !missing.reproduced);
}

test('§3 the version-addressed prestate');
{
  const iv = inputVersionsOf(tx({ digest: 'S' }).effectsJson);
  ck('every input version the effects name, with how it was read',
     JSON.stringify(iv) === JSON.stringify([
       { objectId: B, version: '41', read: 'changed' },
       { objectId: '0x6', version: '7', read: 'consensus-read-only' },
       { objectId: '0xd1', version: '9', read: 'runtime-loaded' }]));
  ck('CONTROL: an object the transaction CREATED has no input version and is not listed',
     !iv.some((x) => x.objectId === A));
}

test('§4 the producer, end to end, over a container-free window');
{
  const dir = mkdtempSync(join(tmpdir(), 'sui-producer-selftest-'));
  const cp = (seq, prev, digests) => ({
    sequenceNumber: seq, digest: `CP${seq}`, previousCheckpointDigest: prev,
    timestamp: '2026-10-20T00:00:00Z', networkTotalTransactions: 1, epoch: 1286,
    protocolVersion: 138, transactions: digests.map((d) => tx({ digest: d })),
  });
  const acquisition = (checkpoints) => ({
    format: ACQUISITION_FORMAT, node: 'mainnet', endpoint: 'https://graphql.example.invalid',
    fetchedAt: '2026-10-20T00:00:00Z', replayRuntime: 'sui 1.81.1',
    tip: { sequenceNumber: 20, timestamp: '2026-10-20T00:00:01Z' },
    tracedFloor: { checkpoint: 3, epoch: 1, protocolVersion: 38, previousProtocolVersion: 36,
                   minProtocol: 38 },
    window: { from: 10, to: 11 }, checkpoints,
  });
  const write = (name, obj) => {
    const p = join(dir, name);
    writeFileSync(p, JSON.stringify(obj));
    return p;
  };
  const commit = '1'.repeat(40);
  const run = async (acq, extra = []) => {
    try {
      await produce(['--acquisition', acq, '--replay-root', join(dir, 'replay'),
                     '--recorder-commit', commit, '--out', join(dir, 'tree'), ...extra]);
      return null;
    } catch (e) { return e.message; }
  };
  const good = write('good.json', acquisition([cp(10, 'CP9', ['d1', 'd2']), cp(11, 'CP10', ['d3', 'd4'])]));

  const refusedRec = join(dir, 'rec-d2');
  mkdirSync(refusedRec, { recursive: true });
  writeFileSync(join(refusedRec, 'done.json'), JSON.stringify({ digest: 'd2',
    outcome: 'no-trace-events', recorderCommit: commit }));

  const crashedRec = join(dir, 'rec-d3');
  mkdirSync(crashedRec, { recursive: true });
  writeFileSync(join(crashedRec, 'done.json'), JSON.stringify({ digest: 'd3',
    outcome: 'replay-crashed', refusal: 'SUI-REPLAY-STACK-OVERFLOW', recorderCommit: commit }));

  const bigRec = join(dir, 'rec-d1');
  mkdirSync(bigRec, { recursive: true });
  writeFileSync(join(bigRec, 'done.json'), JSON.stringify({ digest: 'd1',
    outcome: 'too-large', refusal: 'TRACE-TOO-LARGE', recorderCommit: commit }));

  const ok = await run(good, ['--rec', refusedRec, '--rec', crashedRec, '--rec', bigRec]);
  ck(`a whole window with one refused recording produces a tree — ${ok ?? 'no refusal'}`, ok === null);
  if (ok === null) {
    const snap = JSON.parse(readFileSync(join(dir, 'tree', 'snapshot.json'), 'utf8'));
    const by = Object.fromEntries(snap.transactions.map((t) => [t.txHash, t]));
    ck('the denominator is the enumeration: four rows for four transactions',
       snap.transactions.length === 4 && snap.counts.transactions === 4
       && snap.counts.accountedFor === 4);
    ck('the refused recording is runtime-refused with the recorder\'s class beside it',
       by.d2.outcome === 'refused' && by.d2.refusalReason === 'runtime-refused'
       && by.d2.refusal === 'NO-TRACE-EVENTS');
    ck('a replay whose tracer crashed stays in the denominator, refused with the crash named',
       by.d3.outcome === 'refused' && by.d3.refusalReason === 'runtime-refused'
       && by.d3.refusal === 'SUI-REPLAY-STACK-OVERFLOW');
    ck('a trace too large to record is refused as no-container-written, the size named',
       by.d1.outcome === 'refused' && by.d1.refusalReason === 'no-container-written'
       && by.d1.refusal === 'TRACE-TOO-LARGE');
    ck('CONTROL: an unattempted transaction is not-attempted, so the refusals are told apart',
       by.d4.outcome === 'not-attempted' && by.d4.refusalReason === 'not-attempted');
    ck('checkpoints are blocks, newest first, with digests and predecessor digests',
       JSON.stringify(snap.blocks.map((b) => [b.number, b.hash, b.parentArchiveRoot]))
         === JSON.stringify([[11, 'CP11', 'CP10'], [10, 'CP10', 'CP9']]));
    ck('the provenance declares the encoding, the strategy and the ordering it cannot yet publish',
       snap.provenance.identifierEncoding.transaction === 'base58'
       && snap.provenance.prestateStrategy === 'version-addressed'
       && snap.provenance.ordering === 'checkpoint');
    ck('the window floor is the measured traced floor, not a constant',
       snap.window.replayableFrom === 3 && snap.window.tip === 20);
  }

  const gap = write('gap.json', acquisition([cp(10, 'CP9', ['d1']), cp(12, 'CP11', ['d3'])]));
  const gapMsg = await run(gap);
  ck(`a window with a missing checkpoint is refused — ${gapMsg}`,
     gapMsg !== null && gapMsg.includes('skips from checkpoint 10 to 12'));
  const broken = write('broken.json', acquisition([cp(10, 'CP9', ['d1']), cp(11, 'CPX', ['d3'])]));
  const brokenMsg = await run(broken);
  ck(`a checkpoint whose predecessor digest does not chain is refused — ${brokenMsg}`,
     brokenMsg !== null && brokenMsg.includes('as its predecessor'));

  const foreign = join(dir, 'rec-foreign');
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, 'done.json'), JSON.stringify({ digest: 'd1',
    outcome: 'no-trace-events', recorderCommit: '2'.repeat(40) }));
  const foreignMsg = await run(good, ['--rec', foreign]);
  ck(`a recording made by another recorder build is refused — ${foreignMsg}`,
     foreignMsg !== null && foreignMsg.includes('was recorded by'));
  const outside = join(dir, 'rec-outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'done.json'), JSON.stringify({ digest: 'elsewhere',
    outcome: 'no-trace-events', recorderCommit: commit }));
  const outsideMsg = await run(good, ['--rec', outside]);
  ck(`a recording of a transaction outside the window is refused — ${outsideMsg}`,
     outsideMsg !== null && outsideMsg.includes('is in no checkpoint'));
  rmSync(dir, { recursive: true, force: true });
}

test('§5 the endpoint-horizon verdict');
{
  const reading = (served, answeredNull = true) => ({
    measuredAt: '2026-10-20T00:00:00Z',
    control: { answeredNull },
    rungs: [{ name: 'near-tip', checkpoint: 100, served: true },
            { name: 'june-2023', checkpoint: 5, served }],
  });
  ck('an unchanged reading holds', compareReadings(reading(true), reading(true)).length === 0);
  const moved = compareReadings(reading(true), reading(false));
  ck('a rung served before and not now fails, naming the rung — the horizon moved',
     moved.length === 1 && moved[0].includes('june-2023') && moved[0].includes('moved'));
  ck('CONTROL: a control the endpoint answered with an object fails even with every rung '
     + 'served, so "served" is never an endpoint that answers everything',
     compareReadings(reading(true), reading(true, false)).length === 1);
}

test('§6 the GraphQL transcript');
{
  const q = 'query($seq: UInt53!) { checkpoint(sequenceNumber: $seq) { digest } }';
  const a = requestKey({ query: q, variables: { seq: 5, after: null } });
  const b = requestKey({ query: `  ${q.replace(/ /g, '   ')} `, variables: { after: null, seq: 5 } });
  ck('a key ignores whitespace and variable order', a.key === b.key);
  ck('CONTROL: a different variable is a different key',
     a.key !== requestKey({ query: q, variables: { seq: 6, after: null } }).key);
  ck('a query about the tip is marked, a sequenced one is not',
     isTipDependent({ query: '{ checkpoint { sequenceNumber } }' }) && !isTipDependent({ query: q }));

  const dir = mkdtempSync(join(tmpdir(), 'sui-transcript-selftest-'));
  const answer = { data: { checkpoint: { digest: 'CP5' } } };
  const upstream = async () => ({ status: 200, text: async () => JSON.stringify(answer) });
  const rec = await startTranscriptServer({ mode: 'record', dir, upstream: 'http://up.invalid',
                                            fetchImpl: upstream });
  const ask = async (url, variables) => (await fetch(url, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: q, variables }) })).json();
  await ask(rec.url, { seq: 5 });
  await rec.close();
  const rep = await startTranscriptServer({ mode: 'replay', dir });
  const hit = await ask(rep.url, { seq: 5 });
  const miss = await ask(rep.url, { seq: 6 });
  const { misses } = await rep.close();
  ck('replay serves the recorded answer verbatim, with no upstream',
     JSON.stringify(hit) === JSON.stringify(answer));
  ck('CONTROL: an unrecorded request is a MISS, answered with an error and counted',
     misses === 1 && /transcript MISS/.test(miss.errors?.[0]?.message ?? ''));
  rmSync(dir, { recursive: true, force: true });
}

test('§7 the producer\'s own reach and verification sentences');
{
  const r = reachReasonFor(28845373, 1000000);
  ck('the reason names the floor checkpoint and the traced protocol, and the measured horizon',
     r.includes('checkpoint 28845373') && r.includes(`protocol version ${MIN_TRACED_PROTOCOL}`)
     && r.includes('checkpoint 1000000'));
  ck('CONTROL: with no horizon reading it states no depth, and never the generic prestate cause',
     !/\d{5,}/.test(reachReasonFor(28845373, null).split('GraphQL service')[1])
     && !/prestate was obtainable/.test(r));
  ck('the declared format names Sui\'s Move dialect, not a bare family or an executor',
     INSTRUCTION_SET === 'sui-move');
  ck('verification names the compared effects and what a mismatch becomes',
     /events digest/.test(VERIFICATION) && /published as divergent/.test(VERIFICATION));
  const finalityRules = JSON.parse(readFileSync(
    new URL('./finality-rules.json', import.meta.url), 'utf8')).rules.map((r) => r.id);
  ck('the declared finality rule is a member of the closed set the ingest refuses outside of',
     finalityRules.includes(IDENTITY.finality.rule));
  ck('the CAIP-2 id is in the sui namespace and CAIP-2\'s grammar, so a wallet can parse it',
     /^sui:[-_a-zA-Z0-9]{1,32}$/.test(IDENTITY.caip2) && IDENTITY.nativeCurrency.decimals === 9);
}

test('§8 the union of separately captured windows');
{
  const win = (from, to, extra = {}) => ({
    format: 'blocktracer/chain-snapshot@2',
    provenance: { chain: 'sui', runtimeCommit: 'c0ffee', capturedAt: '2026-10-22T00:00:00.000Z',
                  ...extra.provenance },
    window: { tip: 100, finalized: 100, replayableFrom: 50, replayableTo: 100, blocks: 51 },
    blocks: Array.from({ length: to - from + 1 }, (_, i) => ({
      number: from + i, hash: extra.hashOf?.(from + i) ?? `cp${from + i}`, transactions: [`t${from + i}`] })),
    transactions: Array.from({ length: to - from + 1 }, (_, i) => ({
      txHash: `t${from + i}`, blockNumber: from + i, txIndexInBlock: 0, outcome: 'replayed',
      container: `ct/t${from + i}.ct`, positions: `positions/t${from + i}.json` })),
    captures: [{ window: { from, to } }],
  });
  const a = { dir: '/a', snap: win(40, 41) };
  const b = { dir: '/b', snap: win(90, 90) };
  const ab = mergeWindows([a, b]);
  ck('the union holds both windows\' checkpoints, rows and artifacts, and names the windows',
     ab.merged.blocks.map((x) => x.number).join() === '90,41,40'
     && ab.merged.transactions.length === 3 && ab.artifacts.length === 6
     && JSON.stringify(ab.merged.provenance.mergedWindows)
        === JSON.stringify([{ from: 40, to: 41 }, { from: 90, to: 90 }]));
  ck('the union is the same whichever order the windows are given in',
     JSON.stringify(mergeWindows([b, a])) === JSON.stringify(ab));
  const threw = (f) => { try { f(); return false; } catch (e) { return e.refusal === true; } };
  ck('CONTROL: windows written by different recorder builds are refused, not merged',
     threw(() => mergeWindows([a, { dir: '/c', snap: win(90, 90, { provenance: { runtimeCommit: 'beef' } }) }])));
  ck('CONTROL: a checkpoint the two windows describe differently is refused',
     threw(() => mergeWindows([a, { dir: '/d', snap: win(41, 41, { hashOf: () => 'other' }) }])));
  ck('CONTROL: windows declaring different identities are refused, not merged',
     threw(() => mergeWindows([a, { dir: '/e', snap: win(90, 90, { provenance: { identity: { name: 'x' } } }) }])));
}

test('§9 package identity from the executed record');
{
  const W1 = '28845372-28845373';
  const W2 = '336000001';
  const threw = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };
  // Every object read, decoded, and every package re-encoded to the exact bytes it came from.
  const reads = { packages: 0, identical: 0, notPackages: 0 };
  let aPackage = null;
  let aMoveObject = null;
  for (const w of [W1, W2]) {
    const dir = join(TRANSCRIPTS, w, 'calls');
    for (const f of readdirSync(dir).sort()) {
      for (const o of JSON.parse(readFileSync(join(dir, f), 'utf8')).response?.data?.multiGetObjects ?? []) {
        if (o?.objectBcs == null) continue;
        const raw = Buffer.from(o.objectBcs, 'base64');
        const p = decodeObjectBcs(raw);
        if (p.kind !== 'package') { reads.notPackages++; aMoveObject ??= raw; continue; }
        reads.packages++;
        if (encodePackageObject(p).equals(raw)) reads.identical++;
        if (normalizeId(o.address) === normalizeId('0x2')) aPackage ??= raw;
      }
    }
  }
  ck(`every package object the transcripts hold decodes and re-encodes to its own bytes — `
     + `${reads.identical} of ${reads.packages}`, reads.packages === 65 && reads.identical === 65);
  ck('CONTROL: the Move objects beside them are "not a package", not a refusal and not a '
     + `package — ${reads.notPackages}`, reads.notPackages === 125
     && decodeObjectBcs(aMoveObject).kind === 'not-a-package');
  ck('CONTROL: the same package one byte short is refused (built: the 0x2 read, truncated)',
     threw(() => decodeObjectBcs(aPackage.subarray(0, aPackage.length - 1)), /past the end/));
  ck('CONTROL: the same package with one byte appended is refused (built)',
     threw(() => decodeObjectBcs(Buffer.concat([aPackage, Buffer.from([0])])), /trailing/));
  const swapped = decodeObjectBcs(aPackage);
  [swapped.modules[0], swapped.modules[1]] = [swapped.modules[1], swapped.modules[0]];
  ck('CONTROL: a module map out of canonical order is refused, as Sui\'s decoder refuses it (built)',
     threw(() => decodeObjectBcs(encodePackageObject(swapped)), /strictly increasing/));

  // The decoder against a second reader: GraphQL's facts for five of these packages.
  const reading = JSON.parse(readFileSync(IDENTITY_READING, 'utf8'));
  const pk = { [W1]: packagesFromTranscript(join(TRANSCRIPTS, W1)),
               [W2]: packagesFromTranscript(join(TRANSCRIPTS, W2)) };
  const at = (w, id, v) => (pk[w].get(normalizeId(id)) ?? []).find((p) => p.version === v);
  const agree = reading.packages.map((r) => compareFacts(
    packageFacts(at(r.window, r.reported.storageId, r.reported.version)), r.reported));
  ck(`the decoded identity equals GraphQL's — modules, bytes, version, original id, linkage, `
     + `type origins — for all ${reading.packages.length}, a system and an upgraded one among them`,
     reading.packages.length === 5 && agree.every((d) => d.length === 0)
     && reading.packages.some((r) => r.reported.storageId === normalizeId('0x2'))
     && reading.packages.some((r) => r.reported.originalId !== r.reported.storageId));
  const flipped = packageFacts(at(W1, '0x2', 18));
  const victim = flipped.modules[3];
  const tampered = at(W1, '0x2', 18).modules.find((m) => m.name === victim.name).bytes;
  const copy = Buffer.from(tampered); copy[copy.length - 1] ^= 1;
  victim.sha256 = createHash('sha256').update(copy).digest('hex');
  const caught = compareFacts(flipped, reading.packages.find((r) => r.reported.version === 18).reported);
  ck(`CONTROL: one module byte flipped disagrees with GraphQL, naming the module — ${caught}`,
     caught.length === 1 && caught[0] === `module ${victim.name}: bytes differ`);

  // Entered packages, from the executed record.
  const entered = JSON.parse(readFileSync(ENTERED, 'utf8')).transactions;
  // A refusal here is reported by the arm that asked, not thrown through the suite.
  const ids = (digest) => {
    const t = entered.find((x) => x.digest === digest);
    try { return enteredPackages(t.steppedModules, pk[t.window]); } catch (e) {
      console.error(`        ${digest}: ${e.message}`);
      return [];
    }
  };
  const short = (ps) => ps.map((p) => `${p.storageId}@${p.version}`).sort();
  const three = ids('7kNEFFsobc3oH824ZVH3LSg4UXwrdryugq4xDX69MxHH');
  ck(`a transaction that entered three packages yields three identities (7kNEFFso…: `
     + `0x1, 0x2, 0x9f6d…) — ${three.length}`,
     JSON.stringify(short(three)) === JSON.stringify([normalizeId('0x1') + '@25',
       normalizeId('0x2') + '@60',
       '0x9f6de0f9c1333cecfafed4fd51ecf445d237a6295bd6ae88754821c8f8189789@1']));
  const two = ids('GG3hLxMhGMyTFNPGYcydRHFFc5oxEe77VJgimhJoppAQ');
  ck(`CONTROL: one that entered only the system packages yields two (GG3hLxMh…) — ${two.length}`,
     JSON.stringify(short(two)) === JSON.stringify([normalizeId('0x1') + '@25',
                                                    normalizeId('0x2') + '@60']));
  const nine = ids('9oiUKpnpedmGr5WRHsEMptJjGsqsuzYjLpZjZjZqXyL4');
  const entryCalls = new Set(['0xa5b1b7a4cc8a765b422f41b8cfbc43553574f5731abdfa038df8d3cce09efec9']);
  ck(`the set comes from the execution, not the entry call: 9oiUKpnp…'s commands call one `
     + `package and it entered ${nine.length}`,
     nine.length === 6 && nine.filter((p) => entryCalls.has(p.storageId)).length === 1);

  // Every traced transaction's executed record, not three picked ones: every module it
  // stepped into is one the transcript fetched (`enteredPackages` refuses a package the
  // transcript holds no object for, and a module the package does not contain).
  const all = new Map();
  const counts = [];
  let modulesStepped = 0;
  let untraced = 0;
  let unresolved = 0;
  for (const t of entered) {
    if (t.steppedModules.length === 0) { untraced++; continue; }
    modulesStepped += t.steppedModules.length;
    let ps;
    try { ps = enteredPackages(t.steppedModules, pk[t.window]); } catch (e) {
      console.error(`        ${t.digest}: ${e.message}`);
      unresolved++;
      continue;
    }
    counts.push({ n: ps.length, sys: ps.filter((p) => ['0x1', '0x2'].map(normalizeId)
      .includes(p.storageId)).length });
    for (const p of ps) all.set(`${p.storageId}@${p.version}`, p);
  }
  const ent = [...all.values()];
  const kinds = { system: ent.filter((p) => p.system).length,
                  upgraded: ent.filter((p) => !p.system && p.originalId !== p.storageId).length,
                  atOne: ent.filter((p) => !p.system && p.version === 1).length };
  ck(`every module ${counts.length} traced transactions stepped into (${modulesStepped}) is a `
     + `module of a package the transcript fetched — ${ent.length} packages: ${kinds.system} `
     + `system, ${kinds.upgraded} upgraded, ${kinds.atOne} at version 1`,
     unresolved === 0 && counts.length === 23 && untraced === 2 && modulesStepped === 376
     && ent.length === 26 && kinds.system === 4 && kinds.upgraded === 9 && kinds.atOne === 13);
  // DeepBook (0xdee9@16, module clob): a real package and module, which the other window's
  // transcript fetched and this one's never did.
  const elsewhere = normalizeId('0xdee9');
  ck('CONTROL: a module path into a package the transcript never fetched is refused (built: '
     + 'GG3hLxMh\'s record plus 0xdee9::clob, which only the other window fetched)',
     !pk[W2].has(elsewhere) && pk[W1].has(elsewhere)
     && threw(() => enteredPackages([...entered.find((x) => x.digest.startsWith('GG3h'))
       .steppedModules, `${elsewhere}/bytecode/clob.mvb`], pk[W2]), /holds no package object/));
  // Why the plan's one-package control is a two-package one: asserted, not only stated.
  ck(`every traced transaction enters both 0x1 and 0x2, so none enters exactly one package — `
     + `fewest ${Math.min(...counts.map((c) => c.n))}`,
     counts.length === 23 && counts.every((c) => c.sys === 2 && c.n >= 2)
     && Math.min(...counts.map((c) => c.n)) === 2);
  const only2 = enteredPackages(entered.find((x) => x.digest.startsWith('GG3h')).steppedModules
    .filter((m) => m.startsWith(normalizeId('0x2'))), pk[W2]);
  ck('CONTROL: the same count over GG3hLxMh\'s record with its 0x1 steps removed is one, so two is '
     + `the record's and not a floor of the function (built) — ${only2.length}`,
     only2.length === 1 && only2[0].storageId === normalizeId('0x2'));

  // Upgrades: the storage id that ran, its original id, and the linkage that names it.
  const upgraded = ids('3kksHv67Hcx8sJsdMRRXUCT6B7m3wg4ELS7dWbbi5LA6')
    .find((p) => p.storageId.startsWith('0x04e20ddf'));
  const ORIGINAL = '0x8d97f1cd6ac663735be08d1d2b6d02a159e711586461306ce60a2b7a6a565a9e';
  ck('an upgraded package entered (3kksHv67…, 0x04e2…@2) carries original id ≠ storage id',
     upgraded?.version === 2 && upgraded.originalId === ORIGINAL
     && upgraded.storageId !== upgraded.originalId);
  const linker = nine.find((p) => p.storageId.startsWith('0xa5b1'));
  const link = linker === undefined ? null : linkedDependency(linker, ORIGINAL);
  ck('the linkage table of a package entered beside it resolves the original id to the storage '
     + 'id that ran (9oiUKpnp…: 0xa5b1…@9 links 0x8d97… at 0x04e2…@2, which it entered)',
     link?.storageId === upgraded?.storageId && link.version === 2
     && nine.some((p) => p.storageId === link.storageId));
  const byOriginal = at(W1, ORIGINAL, 1);
  const differing = byOriginal.modules.filter((m) => (upgraded?.modules ?? [])
    .find((u) => u.name === m.name)?.sha256 !== m.sha256).length;
  ck(`CONTROL: keying by the original id — the frame's module address — resolves version 1, `
     + `whose bytes are not the bytes that ran (${differing} module(s) differ)`,
     byOriginal.version === 1 && differing > 0);

  // The frame form: storage id in `version_id`, runtime id in `module.address` (built from
  // 3kksHv67's executed modules and the decoded original id).
  const runIn = at(W1, '0x04e20ddf36af412a4096f9014f4a565af9e812db9a05cc40254846cf6ed0ad91', 2);
  const mod = runIn.modules[0].name;
  const frame = { module: { address: ORIGINAL, name: mod }, version_id: runIn.storageId };
  const resolved = (() => { try { return enteredPackages([frame], pk[W1])[0]; } catch (e) { return e.message; } })();
  ck(`a frame resolves by its version_id to the version that ran${resolved === runIn ? '' : ` — ${resolved}`}`,
     resolved === runIn && runIn.originalId === ORIGINAL);
  ck('CONTROL: a frame with no version_id is refused, never resolved by its module address',
     threw(() => enteredPackages([{ module: frame.module }], pk[W1]), /carries no version_id/));
  ck('CONTROL: a frame whose runtime id is not the package\'s original id is refused',
     threw(() => enteredPackages([{ ...frame, module: { address: runIn.storageId, name: mod } }],
                                 pk[W1]), /whose original id is/));
  ck('CONTROL: a module the package does not contain is refused, not counted',
     threw(() => enteredPackages([`${runIn.storageId}/bytecode/no_such_module.mvb`], pk[W1]),
           /does not contain/));
  // A system package at two versions: the union of both windows holds 0x2@18 and 0x2@60.
  const both = new Map(pk[W2]);
  both.set(normalizeId('0x2'), [...pk[W1].get(normalizeId('0x2')), ...pk[W2].get(normalizeId('0x2'))]);
  const sys = [`${normalizeId('0x2')}/bytecode/tx_context.mvb`];
  ck('CONTROL: a system package held at two versions is refused unless the version is named, '
     + 'and named it resolves that one (built: both windows\' 0x2)',
     threw(() => enteredPackages(sys, both), /say which one/)
     && enteredPackages(sys, both, { versionOf: () => 60 })[0].version === 60);
}

test('§10 source resolution: provider, outcome and revision per package entered');
{
  const plan = JSON.parse(readFileSync(PLAN, 'utf8'));
  const { entries } = enteredIdentities();
  const entry = (id, v) => entries.find((e) => e.pkg.storageId === normalizeId(id) && e.pkg.version === v);
  const S1 = entry('0x1', 4); const S2 = entry('0x2', 18);
  const S3 = entry('0x1', 25); const S4 = entry('0x2', 60);
  const rev = (p) => plan.snapshot.entries[String(p)]?.git_revision;

  // System packages: the protocol comes from the transaction's checkpoint, the revision from
  // the manifest entry for exactly that protocol.
  const sys = [S1, S2, S3, S4].map((e) => ({ e, p: planFor(e, plan) }));
  ck(`a system package maps to the manifest revision of its epoch's protocol — 0x1@4 and 0x2@18 `
     + `ran under ${[...S1.protocols]} (${rev(38)?.slice(0, 8)}), 0x1@25 and 0x2@60 under `
     + `${[...S3.protocols]} (${rev(138)?.slice(0, 8)})`,
     sys.every(({ e, p }) => p.outcome === 'located' && p.provider === 'framework-snapshot'
       && p.protocolVersion === [...e.protocols][0] && p.source.revision === rev(p.protocolVersion))
     && [...S1.protocols][0] === 38 && [...S2.protocols][0] === 38
     && [...S3.protocols][0] === 138 && [...S4.protocols][0] === 138
     && sys[0].p.source.path === 'crates/sui-framework/packages/move-stdlib'
     && sys[1].p.source.path === 'crates/sui-framework/packages/sui-framework');
  const adjacent = [37, 39, 137, 139].map((p) => systemSourcePlan(S1.pkg, p, plan.snapshot.entries));
  ck('CONTROL: the adjacent protocols (37, 39, 137, 139) map the same package to other revisions',
     adjacent.every((a) => a.found) && new Set([rev(38), rev(138), ...adjacent.map((a) => a.source.revision)]).size === 6);

  // The snapshot pre-check: the chain's bytes for the version that ran equal the compiled
  // snapshot of the protocol, module for module, before anything is compiled.
  ck('the chain\'s module bytes equal the framework snapshot\'s for the protocol, for all four '
     + `system packages entered (${sys.map(({ p }) => p.snapshotCheck?.modules).join(' + ')} modules)`,
     sys.every(({ p }) => p.snapshotCheck?.equal === true)
     && sys.map(({ p }) => p.snapshotCheck.modules).join() === '11,50,22,68');
  const crossed = planFor({ ...S1, protocols: new Set([138]) }, plan);
  ck(`CONTROL: 0x1@4 against protocol 138's snapshot is the version-mismatch outcome, naming the `
     + `modules — ${crossed.outcome}, ${crossed.differences?.length} difference(s)`,
     crossed.outcome === 'snapshot-bytes-differ' && crossed.found === false
     && crossed.reason === OUTCOMES['snapshot-bytes-differ'].reason
     && crossed.differences.includes('module vector: bytes differ'));

  // Protocol 29: a snapshot directory, and no manifest entry.
  const missing = systemSourcePlan(S1.pkg, 29, plan.snapshot.entries);
  ck('a protocol with no manifest entry (29: a snapshot directory, no entry) is `no-manifest-entry`, '
     + 'naming the nearest lower protocol rather than taking its revision',
     !plan.snapshot.protocols.includes(29) && plan.snapshot.snapshotDirectories.includes(29)
     && missing.outcome === 'no-manifest-entry' && missing.found === false
     && missing.nearestLowerProtocol === 28 && missing.source === undefined);
  ck('CONTROL: protocol 28, which has an entry, is located',
     plan.snapshot.protocols.includes(28) && systemSourcePlan(S1.pkg, 28, plan.snapshot.entries).found);
  const bridge = { storageId: normalizeId('0xb'), version: 1, system: true, modules: [] };
  ck('a system package the protocol\'s entry does not list is `not-in-manifest` (built: Bridge, 0xb, '
     + 'at protocol 38, before Bridge existed)',
     systemSourcePlan(bridge, 38, plan.snapshot.entries).outcome === 'not-in-manifest');
  ck('CONTROL: Bridge at protocol 138 is listed, and located',
     systemSourcePlan(bridge, 138, plan.snapshot.entries).source?.path === 'crates/sui-framework/packages/bridge');

  // The Move Registry: the version that ran, never the latest.
  const others = entries.filter((e) => !e.pkg.system).map((e) => ({ e, p: planFor(e, plan) }));
  const deep = others.find(({ e }) => e.pkg.storageId.startsWith('0xcaf6ba05'));
  ck(`an MVR-registered upgraded package resolves the revision of the version that ran — `
     + `${deep?.p.registryName}@${deep?.e.pkg.version}: ${deep?.p.source?.revision}`,
     deep.e.pkg.version === 2 && deep.e.pkg.originalId !== deep.e.pkg.storageId
     && deep.p.outcome === 'located' && deep.p.source.revision === 'v2.0.0'
     && deep.p.source.repository === 'https://github.com/MystenLabs/deepbookv3');
  const upgradedLocated = others.filter(({ e, p }) => p.found && e.pkg.version > 1);
  const latestDiffers = upgradedLocated.filter(({ p }) => {
    const l = plan.mvr.latest[p.registryName];
    return l.version !== undefined && l.git_info?.tag !== p.source.revision;
  });
  const onLatest = mvrSourcePlan(deep.e.pkg, { name: deep.p.registryName,
                                               atVersion: plan.mvr.latest['@deepbook/core'] });
  ck(`CONTROL: the latest answer differs for ${latestDiffers.length} of ${upgradedLocated.length} `
     + 'upgraded located packages (deepbook v9, clmm v16, move-stl v6; integer-mate is still at the '
     + 'version that ran), and given in place of the version that ran it is refused, not used',
     latestDiffers.length === 3 && upgradedLocated.length === 4
     && plan.mvr.latest['@deepbook/core'].git_info.tag === 'v9.0.0'
     && onLatest.outcome === 'registry-version-mismatch' && onLatest.source === undefined);

  const unregistered = others.filter(({ p }) => p.outcome === 'not-registered');
  ck(`an unregistered package is not found, with its reason — ${unregistered.length} of `
     + `${others.length}, among them the upgraded 0x04e2…@2`,
     unregistered.length === 11 && others.length === 22
     && unregistered.every(({ p }) => p.found === false
       && p.reason === 'not found: not registered in the Move Registry')
     && unregistered.some(({ e }) => e.pkg.storageId.startsWith('0x04e20ddf')));
  ck('CONTROL: a registered package is not `not-registered`: the reverse resolution decides, '
     + 'not the package\'s shape (0xcaf6…@2, upgraded like 0x04e2…@2)',
     deep.p.outcome !== 'not-registered' && plan.mvr.reverse[deep.e.pkg.storageId] === '@deepbook/core'
     && plan.mvr.reverse[normalizeId('0x04e20ddf36af412a4096f9014f4a565af9e812db9a05cc40254846cf6ed0ad91')] === undefined);
  const noGit = others.filter(({ p }) => p.outcome === 'no-git-info');
  ck(`a registered package with no git_info for the version that ran is not found, with that reason `
     + `— ${noGit.length}`, noGit.length === 7 && noGit.every(({ p }) => !p.found && p.registryName));
  const withGit = { ...plan.mvr.answers['@aftermath/ifixed-v2/1'],
                    git_info: plan.mvr.answers['@deepbook/core/2'].git_info };
  ck('CONTROL: the same registered package with a git_info is located (built: @aftermath/ifixed-v2@1 '
     + 'given deepbook\'s git_info), so the missing field is what decides',
     mvrSourcePlan(entry('0x4b4703a7581781d74a4c7b0fb0836b2a67f34f1a377fb81aab6f5cad29d78760', 1).pkg,
                   { name: '@aftermath/ifixed-v2', atVersion: withGit }).found);

  // Only GitHub is fetched, and an answer cannot point the fetch elsewhere.
  const answer = (repository_url, path = 'packages/deepbook') => ({
    ...plan.mvr.answers['@deepbook/core/2'], git_info: { repository_url, path, tag: 'v2.0.0' } });
  const gitlab = mvrSourcePlan(deep.e.pkg, { name: '@deepbook/core', atVersion: answer('https://gitlab.com/MystenLabs/deepbookv3') });
  ck('a non-GitHub host is refused: "repository host not supported" (built: the deepbook answer moved to GitLab)',
     gitlab.outcome === 'host-not-supported' && gitlab.found === false
     && gitlab.reason.includes('repository host not supported'));
  ck('CONTROL: the same answer on github.com is located',
     mvrSourcePlan(deep.e.pkg, { name: '@deepbook/core', atVersion: answer('https://github.com/MystenLabs/deepbookv3.git') }).found);
  ck('a traversal in the path or the repository is refused, not fetched (built: `../..`, `github.com/x/..`)',
     mvrSourcePlan(deep.e.pkg, { name: '@deepbook/core', atVersion: answer('https://github.com/MystenLabs/deepbookv3', '../../etc') }).outcome === 'unsafe-location'
     && mvrSourcePlan(deep.e.pkg, { name: '@deepbook/core', atVersion: answer('https://github.com/MystenLabs/..') }).outcome === 'unsafe-location');

  // The version check on its own: the registry's answer names the storage id that ran (so the
  // address check passes) and another version. Built, because MVR answered consistently here;
  // without this arm the address check masks a removed version check (the latest-answer
  // control above differs in both fields).
  const v2 = plan.mvr.answers['@deepbook/core/2'];
  const wrongVersion = mvrSourcePlan(deep.e.pkg, { name: '@deepbook/core', atVersion: { ...v2, version: 9 } });
  ck('an answer with the right package address and another version is refused (built: deepbook\'s '
     + 'v2 answer relabelled version 9)',
     normalizeId(v2.package_address) === deep.e.pkg.storageId
     && wrongVersion.outcome === 'registry-version-mismatch' && wrongVersion.source === undefined
     && wrongVersion.answered.version === 9);
  ck('CONTROL: the same answer with the version that ran is located',
     mvrSourcePlan(deep.e.pkg, { name: '@deepbook/core', atVersion: { ...v2 } }).outcome === 'located');
  // And the address check on its own, the other way round: the version that ran, and the
  // package's ORIGINAL id (another storage id of the same package) as the address.
  const wrongAddress = mvrSourcePlan(deep.e.pkg, { name: '@deepbook/core',
                                                   atVersion: { ...v2, package_address: deep.e.pkg.originalId } });
  ck('an answer with the version that ran and another package address is refused (built: deepbook\'s '
     + 'v2 answer naming its original id)',
     deep.e.pkg.originalId !== deep.e.pkg.storageId && Number(v2.version) === deep.e.pkg.version
     && wrongAddress.outcome === 'registry-version-mismatch' && wrongAddress.source === undefined);

  // A registry name goes into a request path, so it must be in MVR's grammar.
  const badName = mvrSourcePlan(deep.e.pkg, { name: '@deepbook/../../v1/x', atVersion: v2 });
  ck('a registry name outside MVR\'s grammar is refused before it is used (built: `@deepbook/../../v1/x`)',
     badName.outcome === 'unsafe-location' && /not a Move Registry name/.test(badName.detail));
  ck('CONTROL: every name MVR actually answered here is in the grammar, and plans past the check',
     Object.values(plan.mvr.reverse).every((n) => mvrSourcePlan(deep.e.pkg, { name: n, atVersion: null })
       .outcome === 'registry-version-mismatch'));

  // The one fetch path, against a stub transport (see the header).
  const publicDns = async () => [{ address: '185.199.108.133', family: 4 }];
  const stream = (chunks) => new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(x); c.close(); } });
  const serve = (res) => async () => res;
  const refused = async (f, re) => { try { await f(); return false; } catch (e) { return re.test(e.message); } };
  const raw = 'https://raw.githubusercontent.com/o/r/0000000000000000000000000000000000000000/Move.toml';
  ck('fetchLimited refuses http:, a host off the allow-list and a host resolving to a private address',
     await refused(() => fetchLimited(raw.replace('https:', 'http:'), { resolve: publicDns }), /not https/)
     && await refused(() => fetchLimited('https://gitlab.com/x', { resolve: publicDns }), /allow-list/)
     && await refused(() => fetchLimited(raw, { resolve: async () => [{ address: '169.254.169.254' }] }), /non-public/));
  // The address rule, range by range: each arm refuses the range's first and last address
  // (or an address inside it), and the forms that carry an IPv4 address are judged by it,
  // with a public embedded address as the control beside the private one.
  const allRefused = (xs) => xs.every((x) => isNonPublicAddress(x));
  const noneRefused = (xs) => xs.every((x) => !isNonPublicAddress(x));
  ck('the address rule refuses 192.0.2.0/24 (documentation)', allRefused(['192.0.2.0', '192.0.2.255'])
     && await refused(() => fetchLimited(raw, { resolve: async () => [{ address: '192.0.2.1', family: 4 }] }), /non-public/));
  ck('the address rule refuses 192.88.99.0/24 (6to4 relay anycast)', allRefused(['192.88.99.0', '192.88.99.255']));
  ck('the address rule refuses 198.51.100.0/24 (documentation)', allRefused(['198.51.100.0', '198.51.100.255']));
  ck('the address rule refuses 203.0.113.0/24 (documentation)', allRefused(['203.0.113.0', '203.0.113.255']));
  ck('the address rule judges 64:ff9b::/96 by its IPv4 address: 127.0.0.1 and 10.0.0.1 refused; CONTROL: 8.8.8.8 accepted',
     allRefused(['64:ff9b::7f00:1', '64:ff9b::10.0.0.1']) && noneRefused(['64:ff9b::8.8.8.8', '64:ff9b::808:808']));
  ck('the address rule refuses 100::/64 (discard)', allRefused(['100::', '100::ffff:ffff:ffff:ffff']));
  ck('the address rule refuses 2001::/23 (IETF protocol assignments)', allRefused(['2001::1', '2001:1ff:ffff::1'])
     && await refused(() => fetchLimited(raw, { resolve: async () => [{ address: '2001::1', family: 6 }] }), /non-public/));
  ck('the address rule refuses 2001:db8::/32 (documentation)', allRefused(['2001:db8::', '2001:db8:ffff::1']));
  ck('the address rule judges 2002::/16 (6to4) by its IPv4 address: 127.0.0.1 and 192.168.1.1 refused; CONTROL: 8.8.8.8 accepted',
     allRefused(['2002:7f00:1::', '2002:c0a8:101::1']) && noneRefused(['2002:808:808::1']));
  ck('the address rule reads any IPv6 spelling: expanded loopback, an IPv4-mapped address in hex, a zone id, '
     + 'and a non-address are refused',
     allRefused(['0:0:0:0:0:0:0:1', '0000::0001', '::ffff:7f00:1', '0:0:0:0:0:ffff:a00:1', 'fe80::1%eth0', 'not-an-ip']));
  ck('CONTROL: public addresses next to every range are accepted (IPv4 and IPv6, the edges just outside)',
     noneRefused(['8.8.8.8', '185.199.108.133', '140.82.112.3', '100.63.255.255', '100.128.0.0', '172.32.0.1',
                  '192.0.3.0', '192.88.98.255', '198.20.0.0', '198.51.101.0', '203.0.114.0', '223.255.255.255',
                  '2606:50c0::1', '2001:200::1', '2001:db9::1', '::ffff:8.8.8.8', '::ffff:808:808', '100:0:0:1::1',
                  'ff::1', '2a00:1450::1'])
     && (await fetchLimited(raw, { resolve: async () => [{ address: '2606:50c0::1', family: 6 }],
                                   transport: serve(new Response('x')) })).toString() === 'x');
  ck('fetchLimited refuses a redirect instead of following it',
     await refused(() => fetchLimited(raw, { resolve: publicDns,
       transport: serve(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } })) }), /redirects/));
  ck('fetchLimited cuts a body off while it streams, past the limit, with no length declared',
     await refused(() => fetchLimited(raw, { maxBytes: 10, resolve: publicDns,
       transport: serve(new Response(stream([new Uint8Array(6), new Uint8Array(6)]))) }), /while streaming/));
  const ok = await fetchLimited(raw, { maxBytes: 12, resolve: publicDns,
    transport: serve(new Response(stream([new Uint8Array(6), new Uint8Array(6)]))) });
  ck('CONTROL: the same body at the limit is returned whole', ok.length === 12);

  // Every fetched file is bound to the blob id its tree names (stub transport, as above).
  const toml = Buffer.from('[package]\nname = "p"\n');
  const tree = [{ path: 'p/Move.toml', mode: '100644', blobId: gitBlobId(toml) }];
  const pkgFetch = (served) => fetchPackageFiles({ owner: 'o', repo: 'r', commit: '0'.repeat(40), path: 'p',
    entries: tree, resolve: publicDns, transport: serve(new Response(served)) });
  ck('a served file whose bytes are not the blob its tree names is refused',
     await refused(() => pkgFetch(Buffer.from('[package]\nname = "q"\n')), /not the blob/));
  const bound = await pkgFetch(toml);
  ck('CONTROL: the blob\'s own bytes are accepted', bound.files.length === 1 && bound.files[0].path === 'Move.toml');

  // The address a fetch connects to is the address it checked. A resolver that answers a
  // public address first and a private one on every later call is what a rebinding DNS name
  // does between a check and a connect; `fetchLimited` must ask once and hand the transport
  // the first answer.
  const rebinding = (first, later) => {
    const r = async () => { r.calls++; return r.calls === 1 ? first : later; };
    r.calls = 0;
    return r;
  };
  const seen = [];
  const recording = async (u, { address }) => { seen.push(address); return new Response('x'); };
  const rb = rebinding([{ address: '185.199.108.133', family: 4 }], [{ address: '127.0.0.1', family: 4 }]);
  await fetchLimited(raw, { resolve: rb, transport: recording });
  ck('fetchLimited resolves its host once and connects to the address it validated (rebinding '
     + `resolver: public, then 127.0.0.1) — ${rb.calls} resolution(s), transport given ${seen.join(', ')}`,
     rb.calls === 1 && seen.length === 1 && seen[0] === '185.199.108.133');
  seen.length = 0;
  ck('an answer holding a private address beside a public one is refused before any connection '
     + '(10.0.0.7, 169.254.169.254)',
     await refused(() => fetchLimited(raw, { transport: recording, resolve: async () => [
       { address: '185.199.108.133', family: 4 }, { address: '10.0.0.7', family: 4 }] }), /non-public/)
     && await refused(() => fetchLimited(raw, { transport: recording, resolve: async () => [
       { address: '185.199.108.133', family: 4 }, { address: '169.254.169.254', family: 4 }] }), /non-public/)
     && seen.length === 0);

  // The production transport over real sockets (see the header): two loopback servers on one
  // port, A on 127.0.0.1 and B on 127.0.0.2. The address rule is narrowed to accept A's
  // address alone, so A stands in for the public address the check passes; the resolver
  // answers A first and B afterwards. Only A may ever see the request. B is started only where
  // the platform has 127.0.0.2; the two arms that observe B are skipped by name elsewhere, and
  // the two that need only A run everywhere.
  const hits = { a: [], b: [] };
  const listen = (host, port, tag) => new Promise((ok, bad) => {
    const srv = createHttpServer((req, res) => {
      hits[tag].push(req.headers.host);
      if (req.url.endsWith('/redirect')) { res.writeHead(302, { location: 'http://127.0.0.2/' }); res.end(); return; }
      if (req.url.endsWith('/large')) { res.write(Buffer.alloc(8)); res.end(Buffer.alloc(8)); return; }
      res.end(tag.toUpperCase());
    });
    srv.once('error', bad);
    srv.listen(port, host, () => ok(srv));
  });
  if (PLATFORM !== process.platform) console.error(`  (platform forced to ${PLATFORM} by SUI_SELFTEST_PLATFORM)`);
  const srvA = await listen('127.0.0.1', 0, 'a');
  const port = srvA.address().port;
  const srvB = secondLoopbackSkip(PLATFORM) === null ? await listen('127.0.0.2', port, 'b') : null;
  try {
    const local = pinnedTransport({ request: httpRequest, port });
    const onlyA = (a) => a === '127.0.0.1';
    // A failure is a red arm, not a crash: a transport that connected somewhere else fails here.
    const attempt = (opts) => fetchLimited(raw, opts).catch((e) => Buffer.from(`error: ${e.cause?.message ?? e.message}`));
    await secondLoopbackArm('over a real socket, a rebinding answer does not move the connection', async () => {
      const rbLocal = rebinding([{ address: '127.0.0.1', family: 4 }], [{ address: '127.0.0.2', family: 4 }]);
      const gotRb = await attempt({ resolve: rbLocal, addressAllowed: onlyA, transport: local });
      ck('over a real socket, a rebinding answer does not move the connection: the validated address '
         + `served it, the rebound one saw nothing — A ${hits.a.length}, B ${hits.b.length}, body `
         + `'${gotRb.toString()}', Host '${hits.a[0]}'`,
         gotRb.toString() === 'A' && hits.a.length === 1 && hits.b.length === 0
         && hits.a[0] === `raw.githubusercontent.com:${port}` && rbLocal.calls === 1);
    });
    await secondLoopbackArm('CONTROL: a stable resolver fetches through the same transport, from the validated address', async () => {
      const [a0, b0] = [hits.a.length, hits.b.length];
      const gotStable = await attempt({ resolve: async () => [{ address: '127.0.0.1', family: 4 }],
                                        addressAllowed: onlyA, transport: local });
      ck('CONTROL: a stable resolver fetches through the same transport, from the validated address',
         gotStable.toString() === 'A' && hits.a.length === a0 + 1 && hits.b.length === b0);
    });
    ck('over a real socket, a redirect is refused and a body past the limit is cut off while it streams',
       await refused(() => fetchLimited(raw.replace('Move.toml', 'redirect'), {
         resolve: async () => [{ address: '127.0.0.1', family: 4 }], addressAllowed: onlyA, transport: local }), /redirects/)
       && await refused(() => fetchLimited(raw.replace('Move.toml', 'large'), { maxBytes: 12,
         resolve: async () => [{ address: '127.0.0.1', family: 4 }], addressAllowed: onlyA, transport: local }), /while streaming/));
    const before = hits.a.length;
    ck('under the production address rule a loopback answer is refused and no connection is made',
       await refused(() => fetchLimited(raw, { resolve: async () => [{ address: '127.0.0.1', family: 4 }],
                                               transport: local }), /non-public/)
       && hits.a.length === before);
  } finally {
    await new Promise((ok) => srvA.close(ok));
    if (srvB) await new Promise((ok) => srvB.close(ok));
  }

  // The skip rule itself, with the platform forced through the seam and a tally of its own (so
  // the suite's count is untouched): darwin skips the arm by name, prints it, and never runs
  // it; linux runs it and records no skip.
  {
    const tally = { count: 0, names: [] };
    const lines = [];
    let ran = 0;
    const darwin = await secondLoopbackArm('arm X', async () => { ran++; }, { platform: 'darwin', tally, log: (l) => lines.push(l) });
    ck('on darwin an arm that binds 127.0.0.2 is skipped BY NAME: it does not run, it is counted as a '
       + `skip and not as an assertion, and a SKIP line names it — ${JSON.stringify(lines)}`,
       darwin === false && ran === 0 && tally.count === 1 && tally.names.join() === 'arm X'
       && lines.length === 1 && lines[0] === '  SKIP  (darwin: no 127.0.0.2 by default): arm X');
    const linux = await secondLoopbackArm('arm X', async () => { ran++; }, { platform: 'linux', tally, log: (l) => lines.push(l) });
    ck('CONTROL: on linux the same arm runs and nothing is skipped or printed',
       linux === true && ran === 1 && tally.count === 1 && lines.length === 1);
  }

  // git: every invocation that reaches the network carries the pin for a validated address
  // of github.com. A stub process runner records the argv git would be run with (no git runs
  // and nothing leaves the host); the argv IS what is under test.
  const gitCalls = [];
  const fakeGit = (version) => async (args) => {
    gitCalls.push(args);
    if (args.includes('--version')) return { stdout: `git version ${version}\n` };
    if (args.includes('ls-remote')) return { stdout: `${'c'.repeat(40)}\trefs/tags/v1\n` };
    if (args.includes('cat-file')) throw Object.assign(new Error('missing'), { stderr: '' });
    if (args.includes('ls-tree')) return { stdout: `100644 blob ${'b'.repeat(40)}\tp/Move.toml\0` };
    return { stdout: '' };
  };
  const networkCalls = () => gitCalls.filter((a) => a.includes('ls-remote') || a.includes('fetch'));
  const pinOf = (a) => a.filter((x) => x.startsWith('http.curloptResolve='));
  const gitCache = mkdtempSync(join(tmpdir(), 'sui-git-pin-selftest-'));
  try {
    const gitRb = rebinding([{ address: '140.82.112.3', family: 4 }], [{ address: '127.0.0.1', family: 4 }]);
    const t = await gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache,
                              runImpl: fakeGit('2.54.0'), resolve: gitRb });
    const net = networkCalls();
    // `-C <bare cache>` ahead of the verb: run in the caller's directory, git would also read
    // that repository's configuration, whose `url.*.insteadOf` can name another host.
    const inCache = (a) => { const i = a.indexOf('-C'); return i >= 0 && a[i + 1].startsWith(gitCache)
      && i < a.findIndex((x) => x === 'ls-remote' || x === 'fetch'); };
    ck('gitTree runs ls-remote and fetch inside its own bare cache, with github.com:443 pinned to the '
       + `address it validated, resolving once (rebinding resolver) — ${net.length} network call(s), pins `
       + `${JSON.stringify(net.map(pinOf))}, ${gitRb.calls} resolution(s), in the cache: ${net.map(inCache)}`,
       t.commit === 'c'.repeat(40) && net.length === 2 && gitRb.calls === 1
       && net.every((a) => JSON.stringify(pinOf(a)) === '["http.curloptResolve=github.com:443:140.82.112.3"]'
                           && a.includes('http.sslVerify=true') && a.includes('http.followRedirects=false')
                           && inCache(a)));
    gitCalls.length = 0;
    ck('gitTree is refused, and git reaches no network, when github.com resolves to a private address',
       await refused(() => gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache,
                                     runImpl: fakeGit('2.54.0'), resolve: async () => [{ address: '10.1.2.3', family: 4 }] }),
                     /non-public/)
       && networkCalls().length === 0);
    gitCalls.length = 0;
    const old = await refused(() => gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache,
      runImpl: fakeGit('2.36.6'), resolve: async () => [{ address: '140.82.112.3', family: 4 }] }), /older than 2\.37\.0/);
    const oldNet = networkCalls().length;
    gitCalls.length = 0;
    const atMin = await gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache,
      runImpl: fakeGit('2.37.0'), resolve: async () => [{ address: '140.82.112.3', family: 4 }] });
    ck('a git older than 2.37 is refused before any network call; CONTROL: 2.37.0 runs',
       old && oldNet === 0 && atMin.commit === 'c'.repeat(40) && networkCalls().length === 2
       && MIN_GIT_VERSION.join('.') === '2.37.0');
    ck('the git pin brackets an IPv6 address and refuses anything that is not an address',
       gitPinArgs('2606:50c0::1')[1] === 'http.curloptResolve=github.com:443:[2606:50c0::1]'
       && (() => { try { gitPinArgs('evil.example'); return false; } catch { return true; } })());

    // The trust store: the caller's CA variables never reach git, and the bundle git verifies
    // against is the first of the fixed list that exists. The stub records the environment
    // git is handed (`opts.env`) beside its argv.
    const envCalls = [];
    const envGit = (exists) => async (args, opts) => { envCalls.push({ args, env: opts?.env ?? null }); return fakeGit('2.54.0')(args); };
    const CALLER = { PATH: '/usr/bin', LANG: 'C.UTF-8', GIT_SSL_CAINFO: '/home/u/caller.pem',
                     GIT_SSL_CAPATH: '/home/u/cas', SSL_CERT_FILE: '/home/u/caller.pem', SSL_CERT_DIR: '/home/u/cas',
                     NIX_SSL_CERT_FILE: '/home/u/caller.pem', CURL_CA_BUNDLE: '/home/u/caller.pem' };
    const CA_VARS = ['GIT_SSL_CAINFO', 'GIT_SSL_CAPATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NIX_SSL_CERT_FILE', 'CURL_CA_BUNDLE'];
    const onlyBundle = (want) => (p) => p === want || p === '/home/u/caller.pem';
    await gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache, runImpl: envGit(),
                    resolve: async () => [{ address: '140.82.112.3', family: 4 }], baseEnv: CALLER,
                    exists: onlyBundle('/etc/ssl/certs/ca-certificates.crt') });
    const netEnv = envCalls.filter((c) => c.args.includes('ls-remote') || c.args.includes('fetch'));
    const caOf = (a) => a.filter((x) => x.startsWith('http.sslCAInfo='));
    ck('the caller\'s CA variables (GIT_SSL_CAINFO, GIT_SSL_CAPATH, SSL_CERT_FILE, SSL_CERT_DIR, '
       + 'NIX_SSL_CERT_FILE, CURL_CA_BUNDLE) are in no environment git is given, and every network '
       + `call names the system bundle instead — ${JSON.stringify(netEnv.map((c) => caOf(c.args)))}`,
       envCalls.length > 0 && envCalls.every((c) => c.env !== null && CA_VARS.every((k) => !(k in c.env)))
       && netEnv.length === 2
       && netEnv.every((c) => JSON.stringify(caOf(c.args)) === '["http.sslCAInfo=/etc/ssl/certs/ca-certificates.crt"]'));
    ck('CONTROL: a variable of the caller\'s that selects no trust store (LANG) does reach git, so the '
       + 'arm above reads the environment git is actually given',
       envCalls.every((c) => c.env.LANG === 'C.UTF-8' && c.env.GIT_CONFIG_GLOBAL === '/dev/null'));
    envCalls.length = 0;
    await gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache, runImpl: envGit(),
                    resolve: async () => [{ address: '140.82.112.3', family: 4 }], baseEnv: CALLER,
                    exists: onlyBundle('/etc/pki/tls/certs/ca-bundle.crt') });
    ck('the bundle is the first of the fixed list that exists (here the second, /etc/pki/…), and a '
       + 'path the caller named is never chosen although it exists',
       CA_BUNDLES[1] === '/etc/pki/tls/certs/ca-bundle.crt'
       && envCalls.filter((c) => c.args.includes('ls-remote') || c.args.includes('fetch'))
         .every((c) => JSON.stringify(caOf(c.args)) === '["http.sslCAInfo=/etc/pki/tls/certs/ca-bundle.crt"]')
       && !envCalls.some((c) => c.args.some((x) => x.includes('caller.pem'))));
    envCalls.length = 0;
    ck('with no bundle from the fixed list on the host, gitTree is refused before any network call',
       await refused(() => gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache,
         runImpl: envGit(), resolve: async () => [{ address: '140.82.112.3', family: 4 }], baseEnv: CALLER,
         exists: (p) => p === '/home/u/caller.pem' }), /no system certificate bundle/)
       && !envCalls.some((c) => c.args.includes('ls-remote') || c.args.includes('fetch')));
  } finally {
    rmSync(gitCache, { recursive: true, force: true });
  }

  // Republication: a repository with no licence file is republished only once a build proves it.
  const cetus = plan.licences['CetusProtocol/cetus-contracts@f7f62b49b74cf4da948c325f210638d73cdefac7'];
  ck('a repository with no licence file is `only-if-proved-by-build` (cetus-contracts), as is an '
     + 'unrecognised text',
     cetus.file === null && cetus.republication === 'only-if-proved-by-build'
     && republicationFor(cetus) === 'only-if-proved-by-build'
     && republicationFor(classifyLicence('All rights reserved.')) === 'only-if-proved-by-build');
  ck('CONTROL: an MIT repository is `licence-permits` (move-stl), recorded and re-derived',
     Object.entries(plan.licences).every(([, l]) => l.republication === republicationFor(l))
     && republicationFor(plan.licences['CetusProtocol/move-stl@0681fec63a310ae753d03a06f7c05d3e2925bb09'])
       === 'licence-permits');

  // The recorded plan re-derives from its answers; a planted revision does not.
  ck(`the committed plan re-derives from the recorded answers and the transcripts (${plan.packages.length} packages)`,
     replan(plan).length === 0 && plan.packages.length === 26);
  const planted = JSON.parse(JSON.stringify(plan));
  planted.packages.find((r) => r.storageId.startsWith('0xcaf6ba05')).source.revision = 'v9.0.0';
  ck('CONTROL: a plan whose deepbook row names the latest revision is caught',
     replan(planted).some((d) => d.includes('revision v2.0.0, recorded v9.0.0')));
}

test('§11 source verification: compiled modules against the bytes that ran');
{
  // The bytes that ran are the committed transcripts' own (0x1@25 and 0x1@4, both decoded
  // by `sui-packages.mjs`). The compiler is replaced by a STUB in these arms: a process seam
  // that writes chosen module bytes where `sui move build` writes its output. That is
  // justified because what is tested here is everything AROUND the compiler — the
  // comparison, the per-package precedence, the rule that a mismatch discards the whole
  // bundle, the staging of the plan's files and local dependencies — and a real compile of
  // the framework needs its sources from the network. The real compiler is exercised below
  // (counted apart) when SUI_BIN names one.
  const chainOf = (id, v) => enteredIdentities().entries
    .find((e) => e.pkg.storageId === normalizeId(id) && e.pkg.version === v).pkg.modules
    .map((m) => ({ name: m.name, bytes: m.bytes }));
  const std25 = chainOf('0x1', 25);
  const std4 = chainOf('0x1', 4);
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'sui-verify-selftest-'));

  // A plan-shaped bundle written from literals, and a stub compiler that "builds" `emit`.
  const toml = (name, deps = '') => Buffer.from(`[package]\nname = "${name}"\n${deps}`);
  const memBundle = (path, files) => {
    const byPath = new Map(Object.entries(files).map(([p, b]) => [p, Buffer.from(b)]));
    return { path, read: (p) => byPath.get(p) ?? null,
             files: [...byPath].map(([p, b]) => ({ path: p, size: b.length,
               sha256: createHash('sha256').update(b).digest('hex') })) };
  };
  const stub = (emit, code = 0) => {
    const calls = [];
    const runImpl = async (file, args) => {
      const dir = args[args.indexOf('--path') + 1];
      const dep = join(dir, '..', 'move-stdlib', 'Move.toml');
      calls.push({ file, args, dir, depToml: existsSync(dep) ? readFileSync(dep, 'utf8') : null });
      const name = /name = "([^"]+)"/.exec(readFileSync(join(dir, 'Move.toml'), 'utf8'))[1];
      const out = join(dir, 'build', name, 'bytecode_modules');
      mkdirSync(join(out, 'dependencies', 'Dep'), { recursive: true });
      for (const m of emit) writeFileSync(join(out, `${m.name}.mv`), m.bytes);
      writeFileSync(join(out, 'dependencies', 'Dep', 'not_root.mv'), Buffer.from([1]));
      return { code, signal: null, stdout: '', stderr: code ? 'error[E01001]: planted' : '' };
    };
    return { runImpl, calls };
  };
  const verify = (emit, extra = {}) => {
    const s = stub(emit, extra.code ?? 0);
    return verifyBundle({ bundle: extra.bundle ?? memBundle('p', { 'Move.toml': toml('MoveStdlib') }),
                          chainModules: extra.chain ?? std25, sui: '/nonexistent/sui',
                          scratch, runImpl: s.runImpl, resolveLocal: extra.resolveLocal })
      .then((v) => ({ v, calls: s.calls }));
  };

  // The control: the bytes that ran, "compiled" back. Every module verified, bundle kept.
  const same = await verify(std25);
  ck(`a build whose modules equal the bytes that ran verifies every module and keeps the bundle — `
     + `0x1@25, ${same.v.counts.byteEqual}/${same.v.counts.onChain}, root modules only (the `
     + 'dependency directory is not compared)',
     same.v.outcome === 'verified' && same.v.bundle === 'verified' && same.v.counts.byteEqual === 22
     && same.v.counts.built === 22 && same.v.modules.every((m) => m.displayable === true)
     && same.calls.length === 1 && same.v.profile === 'default');

  // Anti-vacuity: the same build against chain bytes with ONE byte changed.
  const at = 100;
  const mutated = std25.map((m, i) => (i === 3
    ? { name: m.name, bytes: Buffer.from(m.bytes.map((x, j) => (j === at ? x ^ 0x01 : x))) } : m));
  const flipped = await verify(std25, { chain: mutated });
  const hit = flipped.v.modules.find((m) => m.name === std25[3].name);
  ck(`ANTI-VACUITY: one byte of one chain module flipped (${std25[3].name}, offset ${at}) turns that `
     + 'verified module into a mismatch at that offset, and the package into a discarded mismatch',
     hit.outcome === 'mismatch' && hit.firstDifference === at && flipped.v.outcome === 'mismatch'
     && flipped.v.bundle === 'discarded' && flipped.v.counts.byteEqual === 21);

  // test_a_module_bytes_mismatch_discards_the_bundle, with a matching bundle in the same run.
  const swapped = std25.map((m) => (m.name === 'vector' ? std4.find((x) => x.name === 'vector') : m));
  const [matching, mismatching] = await Promise.all([verify(std25), verify(swapped)]);
  const vec = mismatching.v.modules.find((m) => m.name === 'vector');
  ck('test_a_module_bytes_mismatch_discards_the_bundle: a build whose `vector` is 0x1@4\'s, against '
     + `0x1@25, is a mismatch and its WHOLE bundle is discarded — the ${mismatching.v.counts.byteEqual} `
     + 'modules whose own bytes matched are not displayable either',
     vec.outcome === 'mismatch' && mismatching.v.outcome === 'mismatch'
     && mismatching.v.bundle === 'discarded' && mismatching.v.counts.byteEqual === 21
     && mismatching.v.modules.every((m) => m.displayable === false));
  ck('CONTROL (same run): the matching bundle beside it is verified and displayable',
     matching.v.outcome === 'verified' && matching.v.modules.every((m) => m.displayable === true));

  // Missing on either side, and the precedence between outcomes.
  const lacking = await verify(std25.slice(1));
  const extra = await verify([...std25, { name: 'planted', bytes: std25[0].bytes }]);
  ck(`a module the build did not produce is \`missing-in-build\` (${std25[0].name}), and one the `
     + 'package that ran does not have is `missing-on-chain` (planted); both discard the bundle',
     lacking.v.outcome === 'missing-in-build' && lacking.v.bundle === 'discarded'
     && lacking.v.modules.find((m) => m.name === std25[0].name).outcome === 'missing-in-build'
     && extra.v.outcome === 'missing-on-chain' && extra.v.bundle === 'discarded'
     && extra.v.modules.find((m) => m.name === 'planted').outcome === 'missing-on-chain');
  const both = packageVerdict(compareModules(std25, swapped.slice(1)));
  ck('a mismatch outranks a missing module in the package outcome; the module rows keep both',
     both.outcome === 'mismatch' && both.counts.missingInBuild === 1 && both.counts.mismatch === 1);

  // A failed build, and a tree that cannot be staged: nothing to compare, nothing shown.
  const failedBuild = await verify([], { code: 1 });
  ck('a compiler that exits non-zero with no output is `build-failed` for every module that ran, '
     + 'and its log is kept',
     failedBuild.v.outcome === 'build-failed' && failedBuild.v.counts.onChain === 22
     && failedBuild.v.modules.every((m) => m.outcome === 'build-failed' && !m.displayable)
     && /planted/.test(failedBuild.v.build.log));
  const depToml = toml('Sui', '[dependencies]\nMoveStdlib = { local = "../move-stdlib" }\n');
  const sui = memBundle('crates/fw/sui', { 'Move.toml': depToml, 'sources/a.move': 'module 0x2::a;' });
  const noDep = await verify(std25, { bundle: sui });
  ck('a `local` dependency nothing supplies is `build-failed` naming it, and the compiler is not run',
     noDep.v.outcome === 'build-failed' && noDep.calls.length === 0
     && /MoveStdlib \(\.\.\/move-stdlib\)/.test(noDep.v.build.reason)
     && noDep.v.dependencies.unresolved[0].path === 'crates/fw/move-stdlib');
  const asked = [];
  const withDep = await verify(std25, { bundle: sui, resolveLocal: async (p) => {
    asked.push(p);
    return p === 'crates/fw/move-stdlib' ? memBundle(p, { 'Move.toml': toml('MoveStdlib') }) : null;
  } });
  ck('CONTROL: supplied from the same repository and commit, it is staged at its relative path '
     + '(../move-stdlib beside the package) and the build runs',
     withDep.v.outcome === 'verified' && asked.join() === 'crates/fw/move-stdlib'
     && withDep.calls[0]?.depToml === toml('MoveStdlib').toString()
     && withDep.v.dependencies.local[0].name === 'MoveStdlib');
  const altered = { ...memBundle('p', { 'Move.toml': toml('MoveStdlib') }) };
  altered.read = () => toml('Other');
  const notPlan = await verify(std25, { bundle: altered });
  ck('a source file whose bytes are not the ones the plan recorded is refused before any compile',
     notPlan.v.outcome === 'build-failed' && notPlan.calls.length === 0
     && /not the ones the plan recorded/.test(notPlan.v.build.reason));
  ck('a `local` dependency that leaves the repository is refused; one inside it resolves',
     (() => { try { localDependencyPath('a', '../../x'); return false; } catch { return true; } })()
     && localDependencyPath('crates/fw/sui', '../move-stdlib') === 'crates/fw/move-stdlib');

  // ── The dependency graph, resolved offline before the compiler starts ────────────────
  // The cache is filled with literal packages through its own `store`, exactly as
  // `fetchIntoCache` fills it, and the compiler is a stub that records its argv, its
  // environment, the git configuration it was pointed at and every manifest in the build
  // directory when it is started.
  const depCacheDir = mkdtempSync(join(scratch, 'deps-'));
  const blobFile = (path, text) => {
    const bytes = Buffer.from(text);
    return { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
             blobId: gitBlobId(bytes), bytes };
  };
  const C_LIB = '1'.repeat(40);
  const SYS = SYSTEM_DEPENDENCIES;
  const fillCache = (dir, { lib = true, stdlib = true } = {}) => {
    const c = dependencyCache(dir);
    if (lib) {
      c.store('https://github.com/acme/lib', 'v1.0.0', { commit: C_LIB, treeId: 'a'.repeat(40), files: [
        blobFile('Move.toml', '[package]\nname = "Lib"\n\n[dependencies]\n\n[addresses]\nlib = "0x5"\n'),
        blobFile('sources/lib.move', 'module lib::lib;\n')] }, '');
    }
    if (stdlib) {
      c.store(SYS.repository, SYS.revision, { commit: SYS.revision, treeId: 'b'.repeat(40), files: [
        blobFile('Move.toml', '[package]\nname = "MoveStdlib"\n\n[addresses]\nstd = "0x1"\n'),
        blobFile('sources/vector.move', 'module std::vector;\n')] }, SYS.packages[0].subdir);
    }
    c.store(SYS.repository, SYS.revision, { commit: SYS.revision, treeId: 'c'.repeat(40), files: [
      blobFile('Move.toml', '[package]\nname = "Sui"\n\n[dependencies]\nMoveStdlib = { local = "../move-stdlib" }\n\n[addresses]\nsui = "0x2"\n'),
      blobFile('sources/object.move', 'module sui::object;\n')] }, SYS.packages[1].subdir);
    return c;
  };
  const appToml = '[package]\nname = "App"\nedition = "2024"\n\n[dependencies]\n'
    + 'Lib = { git = "https://github.com/acme/lib.git", rev = "v1.0.0", override = true }\n\n[addresses]\napp = "0x0"\n';
  const appBundle = (text = appToml) => memBundle('packages/app', { 'Move.toml': text, 'sources/app.move': 'module app::app;\n' });
  const walkTomls = (dir, base = dir, out = {}) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'home' && e.name !== 'move-home' && e.name !== 'build') walkTomls(p, base, out); }
      else if (e.name === 'Move.toml') out[p.slice(base.length + 1)] = readFileSync(p, 'utf8');
    }
    return out;
  };
  const offlineStub = () => {
    const calls = [];
    const runImpl = async (file, args, opts) => {
      const dir = args[args.indexOf('--path') + 1];
      const work = join(dir, '..', '..', '..');
      calls.push({ args, env: { ...opts.env }, gitconfig: readFileSync(opts.env.GIT_CONFIG_GLOBAL, 'utf8'),
                   manifests: walkTomls(work), libSource: (() => {
                     const p = join(work, 'deps', 'acme__lib', C_LIB, 'sources', 'lib.move');
                     return existsSync(p) ? readFileSync(p, 'utf8') : null; })() });
      const out = join(dir, 'build', 'App', 'bytecode_modules');
      mkdirSync(out, { recursive: true });
      for (const m of std25) writeFileSync(join(out, `${m.name}.mv`), m.bytes);
      return { code: 0, signal: null, stdout: '', stderr: '' };
    };
    return { runImpl, calls };
  };
  const offline = async ({ bundle = appBundle(), cacheDir, compilerVersion = SYS.compiler, fetchDependency } = {}) => {
    const st = offlineStub();
    // A throw is reported as a red arm by the arms below, not as a crash of the suite.
    const v = await verifyBundle({ bundle, chainModules: std25, sui: '/nonexistent/sui', scratch,
                                   runImpl: st.runImpl, depCache: cacheDir, compilerVersion,
                                   ...(fetchDependency ? { fetchDependency } : {}) })
      .catch((e) => ({ outcome: 'threw', build: { ran: 'threw', reason: e.message }, dependencies: {} }));
    return { v, calls: st.calls };
  };

  const fullDir = mkdtempSync(join(scratch, 'deps-full-'));
  fillCache(fullDir);
  const full = await offline({ cacheDir: fullDir });
  const c0 = full.calls[0];
  const rootStaged = c0?.manifests['tree/packages/app/Move.toml'] ?? '';
  const res = full.v.dependencies?.resolved ?? [];
  const byNode = (sub) => res.find((r) => r.subdir === sub);
  ck('CONTROL: a fully cached graph is staged offline and the compiler is started once: the git '
     + 'dependency is a `local` path (override kept), the framework the compiler would add is '
     + 'named by local paths, no staged manifest names `git =`, and the resolved set records '
     + `repository, revision, commit, subdir and tree id — ${res.length} node(s)`,
     full.calls.length === 1 && full.v.outcome === 'verified'
     && rootStaged.includes(`Lib = { local = "../../../deps/acme__lib/${C_LIB}", override = true }`)
     && rootStaged.includes(`Sui = { local = "../../../deps/MystenLabs__sui/${SYS.revision}/crates/sui-framework/packages/sui-framework" }`)
     && rootStaged.includes(`MoveStdlib = { local = "../../../deps/MystenLabs__sui/${SYS.revision}/crates/sui-framework/packages/move-stdlib" }`)
     && Object.values(c0.manifests).every((t) => !/\bgit\s*=/.test(t))
     && res.length === 3
     && byNode('')?.repository === 'https://github.com/acme/lib' && byNode('').revision === 'v1.0.0'
     && byNode('').commit === C_LIB && byNode('').treeId === 'a'.repeat(40)
     && byNode(SYS.packages[0].subdir)?.commit === SYS.revision && byNode(SYS.packages[0].subdir).treeId === 'b'.repeat(40)
     && byNode(SYS.packages[0].subdir).via.some((x) => /MoveStdlib \(local\)/.test(x))
     && byNode(SYS.packages[0].subdir).via.some((x) => /MoveStdlib \(implicit\)/.test(x)));
  const allowedKeys = new Set(['PATH', 'HOME', 'MOVE_HOME', 'TMPDIR', 'GIT_TERMINAL_PROMPT', 'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_GLOBAL', 'GIT_ALLOW_PROTOCOL', 'http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY',
    'ALL_PROXY', 'no_proxy', 'NO_PROXY']);
  ck('the compiler\'s environment forbids network git: GIT_ALLOW_PROTOCOL=file, a global git '
     + 'configuration in its scratch HOME with protocol.allow=never and only file allowed, no system '
     + 'configuration, every proxy variable at a port nothing listens on, and no variable of the '
     + `caller's — ${Object.keys(c0?.env ?? {}).length} variable(s)`,
     c0 !== undefined && c0.env.GIT_ALLOW_PROTOCOL === 'file' && c0.env.GIT_CONFIG_NOSYSTEM === '1'
     && c0.env.GIT_CONFIG_GLOBAL === join(c0.env.HOME, '.gitconfig')
     && /\[protocol\]\n\tallow = never\n\[protocol "file"\]\n\tallow = always/.test(c0.gitconfig)
     && ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']
       .every((k) => c0.env[k] === NO_ROUTE_PROXY) && c0.env.NO_PROXY === ''
     && Object.keys(c0.env).every((k) => allowedKeys.has(k))
     && JSON.stringify(full.v.build.network) === JSON.stringify({ ...COMPILER_NETWORK, isolation: 'netns' }));
  // Real git under exactly that environment: an https remote is refused by git itself, before
  // any connection (the message is git's transport check, not a network error), and a file
  // remote is read.
  const gitHome = mkdtempSync(join(scratch, 'git-home-'));
  const gitEnvOffline = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: gitHome, ...compilerNetworkEnv(gitHome) };
  const realGit = (args) => new Promise((ok) => execFileCb('git', args, { env: gitEnvOffline, timeout: 30_000 },
    (err, stdout, stderr) => ok({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) })));
  const https = await realGit(['ls-remote', 'https://github.com/MystenLabs/sui.git']);
  ck(`real git in the compiler's environment refuses an https remote before connecting — exit ${https.code}, `
     + `'${https.stderr.trim().split('\n').pop()}'`,
     https.code !== 0 && /transport 'https' not allowed/.test(https.stderr));
  const bare = join(gitHome, 'local.git');
  await new Promise((ok) => execFileCb('git', ['init', '-q', '--bare', bare], { env: gitEnvOffline }, ok));
  const file = await realGit(['ls-remote', `file://${bare}`]);
  ck(`CONTROL: the same git in the same environment reads a file:// remote — exit ${file.code}`,
     file.code === 0 && file.stderr === '');

  const noLibDir = mkdtempSync(join(scratch, 'deps-nolib-'));
  fillCache(noLibDir, { lib: false });
  const noLib = await offline({ cacheDir: noLibDir });
  ck('a git dependency missing from the cache is refused before any compile: the compiler is never '
     + `started and the missing dependency is named — ${noLib.v.build.reason}`,
     noLib.calls.length === 0 && noLib.v.outcome === 'build-failed' && noLib.v.build.ran === false
     && noLib.v.dependencies.missing.length === 1
     && noLib.v.dependencies.missing[0].repository === 'https://github.com/acme/lib'
     && noLib.v.dependencies.missing[0].revision === 'v1.0.0'
     && /not in the cache: https:\/\/github\.com\/acme\/lib@v1\.0\.0:\./.test(noLib.v.build.reason));
  const noStdDir = mkdtempSync(join(scratch, 'deps-nostd-'));
  fillCache(noStdDir, { stdlib: false });
  const noStd = await verifyBundle({ bundle: memBundle('p', { 'Move.toml':
      '[package]\nname = "App"\nimplicit-dependencies = false\n\n[dependencies]\n'
      + `Sui = { git = "https://github.com/MystenLabs/sui.git", rev = "${SYS.revision}", subdir = "${SYS.packages[1].subdir}" }\n` }),
    chainModules: std25, sui: '/nonexistent/sui', scratch, runImpl: offlineStub().runImpl, depCache: noStdDir });
  ck('a `local` dependency of a cached git dependency (Sui\'s ../move-stdlib) is looked up in the same '
     + 'repository and commit, and absent from the cache it is refused before any compile',
     noStd.build.ran === false && noStd.dependencies.missing.length === 1
     && noStd.dependencies.missing[0].subdir === SYS.packages[0].subdir
     && noStd.dependencies.missing[0].revision === SYS.revision && /MoveStdlib \(local\)/.test(noStd.dependencies.missing[0].via));
  const implicitOf = (t) => needsImplicit(dependencyEntries(t));
  ck('the implicit framework is added to a package that declares no framework dependency, and CONTROL: '
     + 'not to one that declares Sui, sets implicit-dependencies = false, or is itself a framework package',
     implicitOf('[package]\nname = "A"\n[dependencies]\n') === true
     && implicitOf('[package]\nname = "A"\n[dependencies]\nSui = { local = "../s" }\n') === false
     && implicitOf('[package]\nname = "A"\nimplicit-dependencies = false\n') === false
     && implicitOf('[package]\nname = "MoveStdlib"\n') === false);
  const otherSui = await offline({ cacheDir: fullDir, compilerVersion: 'sui 1.82.0-0000000' });
  ck('the implicit framework is refused for a compiler other than the one its revision was read '
     + `for, before any compile — ${otherSui.v.build.reason}`,
     otherSui.calls.length === 0 && otherSui.v.build.ran === false
     && /known for sui 1\.81\.1-e04cf9aa915c, not for 'sui 1\.82\.0-0000000'/.test(otherSui.v.build.reason));
  // The rewrite changes the dependency lines and nothing else, and the dependency's files are
  // the cache's bytes.
  const origLines = appToml.split('\n');
  const stagedLines = rootStaged.split('\n');
  const changed = stagedLines.filter((l) => !origLines.includes(l));
  const dropped = origLines.filter((l) => !stagedLines.includes(l));
  const rw = full.v.dependencies?.rewritten?.find((r) => r.package === 'App');
  ck('the rewrite changes only dependency lines — the git line replaced, the two framework lines '
     + 'added, every other line kept in order — and a dependency\'s sources are staged byte for byte',
     dropped.length === 1 && dropped[0].startsWith('Lib = { git =') && changed.length === 3
     && changed.every((l) => /^(Lib|Sui|MoveStdlib) = \{ local = "/.test(l))
     && JSON.stringify(stagedLines.filter((l) => origLines.includes(l))) === JSON.stringify(origLines.filter((l) => l !== dropped[0]))
     && c0.libSource === 'module lib::lib;\n'
     && rw?.replaced.join() === 'Lib' && rw.added.join() === 'MoveStdlib,Sui'
     && rw.originalSha256 === createHash('sha256').update(appToml).digest('hex'));
  const refusedBuilds = await Promise.all([
    appToml.replace('override = true', 'addr_subst = { "a" = "0x1" }'),
    appToml.replace(', rev = "v1.0.0"', ''),
    `${appToml}\n[dev-dependencies]\nT = { git = "https://github.com/acme/t.git", rev = "v1" }\n`,
    appToml.replace('override = true', 'digest = "abc"'),
  ].map((t) => offline({ bundle: appBundle(t), cacheDir: fullDir })));
  ck('a dependency field the rewrite would not carry (a nested addr_subst table, an unknown `digest` '
     + 'key), a git dependency with no rev, and a git dev-dependency are each refused before any compile',
     refusedBuilds.every((r) => r.calls.length === 0 && r.v.build.ran === false)
     && /field the rewrite does not carry/.test(refusedBuilds[0].v.build.reason)
     && /no rev is not pinned/.test(refusedBuilds[1].v.build.reason)
     && /dev-dependency T is a git dependency/.test(refusedBuilds[2].v.build.reason)
     && /field\(s\) digest, which the rewrite does not carry/.test(refusedBuilds[3].v.build.reason));
  // TOML reaches a dependency table through spellings a line reader could pass over; each is
  // refused, so the compiler never sees a dependency the rewrite did not (toml.io §keys, §table).
  const hiddenDeps = await Promise.all([
    `dependencies.Evil = { git = "https://example.com/e.git", rev = "v1" }\n${appToml}`,
    appToml.replace('[dependencies]', '["dependencies"]'),
    `${appToml}\n[[dependencies]]\nname = "Evil"\n`,
    appToml.replace('[addresses]', 'Evil.git = "https://example.com/e.git"\n[addresses]'),
  ].map((t) => offline({ bundle: appBundle(t), cacheDir: fullDir })));
  const spaced = await offline({ bundle: appBundle(appToml.replace('[dependencies]', '[ dependencies ]')), cacheDir: fullDir });
  ck('a dependency spelled as a dotted key (top level, or `Name.git` in the table), a quoted header '
     + 'and an array of tables are each refused before any compile; CONTROL: a header with inner '
     + 'spaces is the same table and builds',
     hiddenDeps.every((r) => r.calls.length === 0 && r.v.build.ran === false)
     && /'dependencies\.Evil' is dotted or quoted/.test(hiddenDeps[0].v.build.reason)
     && /header \["dependencies"\] names a dependency table/.test(hiddenDeps[1].v.build.reason)
     && /header \[\[dependencies\]\] names a dependency table/.test(hiddenDeps[2].v.build.reason)
     && /'Evil\.git' is dotted or quoted/.test(hiddenDeps[3].v.build.reason)
     && spaced.calls.length === 1 && spaced.v.build.ran === true);
  const redirDir = mkdtempSync(join(scratch, 'deps-redir-'));
  fillCache(redirDir);
  const revFile = join(redirDir, 'acme__lib', 'revisions.json');
  // A path that still lands on the real entry once joined, so only the commit-id check stops it.
  writeFileSync(revFile, JSON.stringify({ 'v1.0.0': `x/../${C_LIB}` }));
  const redirected = await offline({ cacheDir: redirDir });
  ck('a cache whose revision map names anything but a commit id is not followed (the entry is '
     + 'missing and the build refused before any compile)',
     redirected.calls.length === 0 && redirected.v.build.ran === false
     && redirected.v.dependencies.missing.some((m) => m.repository === 'https://github.com/acme/lib'));
  const tamperDir = mkdtempSync(join(scratch, 'deps-tamper-'));
  fillCache(tamperDir);
  writeFileSync(join(tamperDir, 'acme__lib', 'tree', C_LIB, 'sources', 'lib.move'), 'module lib::other;\n');
  const tampered = await offline({ cacheDir: tamperDir });
  ck('a cached file whose bytes are no longer the blob its tree named reads as absent, and the build '
     + 'is refused before any compile',
     tampered.calls.length === 0 && tampered.v.build.ran === false
     && tampered.v.dependencies.missing.some((m) => m.repository === 'https://github.com/acme/lib'));

  // The pinned fetch into the cache: `fetchIntoCache` over a stub git (the tree listing, with
  // the blob ids of the served bytes) and a stub transport (see §10), so nothing leaves the host.
  const served = { 'Move.toml': '[package]\nname = "Lib"\nimplicit-dependencies = false\n',
                   'Move.lock': '# lock\n', 'sources/lib.move': 'module lib::lib;\n' };
  const listing = Object.entries(served).map(([p, t]) => `100644 blob ${gitBlobId(Buffer.from(t))}\t${p}`).join('\0');
  const treeGit = async (args) => {
    if (args.includes('--version')) return { stdout: 'git version 2.54.0\n' };
    if (args.includes('ls-remote')) return { stdout: `${C_LIB}\trefs/tags/v1.0.0\n` };
    if (args.includes('cat-file')) throw Object.assign(new Error('missing'), { stderr: '' });
    if (args.includes('ls-tree')) return { stdout: `${listing}\0` };
    if (args.includes('rev-parse')) return { stdout: `${'d'.repeat(40)}\n` };
    return { stdout: '' };
  };
  const publicDns = async () => [{ address: '185.199.108.133', family: 4 }];
  const serveBy = (body) => async (u) => new Response(body(decodeURIComponent(u.pathname.split(`/${C_LIB}/`)[1])));
  const fetchedDir = mkdtempSync(join(scratch, 'deps-fetched-'));
  const fc = dependencyCache(fetchedDir);
  const stored = await fetchIntoCache({ cache: fc, repository: 'https://github.com/acme/lib.git', revision: 'v1.0.0',
    subdir: '', gitCacheDir: join(fetchedDir, 'bare'), runImpl: treeGit, resolve: publicDns,
    transport: serveBy((p) => served[p]) });
  const back = fc.lookup('https://github.com/acme/lib', 'v1.0.0', '');
  ck('a dependency fetched through the pinned path lands in the cache with its lock file and tree '
     + 'id, keyed by revision and commit, and is read back offline blob for blob',
     stored === true && back?.commit === C_LIB && back.treeId === 'd'.repeat(40)
     && back.files.map((f) => f.path).join() === 'Move.toml,Move.lock,sources/lib.move'
     && back.files.every((f) => back.read(f.path)?.toString() === served[f.path]));
  const badDir = mkdtempSync(join(scratch, 'deps-bad-'));
  const bc = dependencyCache(badDir);
  const badFetch = await fetchIntoCache({ cache: bc, repository: 'https://github.com/acme/lib', revision: 'v1.0.0',
    subdir: '', gitCacheDir: join(badDir, 'bare'), runImpl: treeGit, resolve: publicDns,
    transport: serveBy((p) => (p === 'sources/lib.move' ? 'module lib::other;\n' : served[p])) }).then(() => 'stored', (e) => e.message);
  ck(`CONTROL: a served file that is not the blob its tree names never enters the cache — ${badFetch}`,
     /not the blob/.test(badFetch) && bc.lookup('https://github.com/acme/lib', 'v1.0.0', '') === null);

  // The profiles are named, recorded, and exactly two.
  ck('the build runs under a named profile, recorded: `default`, whose argv names the mainnet '
     + 'environment and nothing else, and `v6`, which is `default`\'s argv plus '
     + 'MOVE_BYTECODE_VERSION=6 and nothing else — no third profile',
     Object.keys(BUILD_PROFILES).join() === 'default,v6' && PROFILE_ORDER.join() === 'default,v6'
     && same.calls[0].args.slice(NETNS_PREFIX.length, NETNS_PREFIX.length + 2).join(' ') === 'move build'
     && same.calls[0].args.slice(-2).join(' ') === '--build-env mainnet'
     && same.v.build.argv.join(' ') === 'sui move build --path <package> --build-env mainnet'
     && JSON.stringify(BUILD_PROFILES.v6.args) === JSON.stringify(BUILD_PROFILES.default.args)
     && JSON.stringify(BUILD_PROFILES.default.env) === '{}'
     && JSON.stringify(BUILD_PROFILES.v6.env) === '{"MOVE_BYTECODE_VERSION":"6"}');
  // The compiler is started in a network namespace of its own, and nowhere else.
  ck('the compiler is started through `unshare --user --map-root-user --net --` (a new user and '
     + 'network namespace, no root), with the compiler binary as the first word after it, and the '
     + 'build records the isolation',
     same.calls.length === 1 && same.calls[0].file === 'unshare'
     && same.calls[0].args.slice(0, NETNS_PREFIX.length).join(' ') === '--user --map-root-user --net -- /nonexistent/sui'
     && same.v.build.network?.isolation === 'netns');
  const isoRefused = await Promise.all([
    networkIsolation({ platform: 'linux', probe: () => false }),
    networkIsolation({ platform: 'darwin', probe: () => true }),
  ].map(async (isolation) => {
    const s = stub(std25);
    const v = await verifyBundle({ bundle: memBundle('p', { 'Move.toml': toml('MoveStdlib') }), chainModules: std25,
                                   sui: '/nonexistent/sui', scratch, runImpl: s.runImpl, isolation });
    return { v, calls: s.calls };
  }));
  ck('a host that cannot create the namespace (the probe fails), and a platform without one (darwin), '
     + 'refuse the build before the compiler starts, with the reason, as build-failed; buildPackage '
     + 'itself refuses one too',
     isoRefused.every((r) => r.calls.length === 0 && r.v.build.ran === false
                             && /without network access/.test(r.v.build.reason) && r.v.outcome !== 'verified')
     && /on darwin/.test(isoRefused[1].v.build.reason) && /failed: this host/.test(isoRefused[0].v.build.reason)
     && await buildPackage({ sui: 'x', packageDir: scratch, home: scratch, moveHome: scratch,
                             runImpl: async () => { throw new Error('ran'); },
                             isolation: networkIsolation({ platform: 'darwin' }) })
       .then(() => false, (e) => /compiler was not started/.test(e.message)));
  ck('CONTROL: an unnamed profile is refused, not built',
     await verifyBundle({ bundle: memBundle('p', { 'Move.toml': toml('MoveStdlib') }), chainModules: std25,
                          sui: 'x', scratch, profile: 'O3' }).then(() => false, (e) => /not a build profile/.test(e.message)));

  // ── The second profile, `v6`: tried only after a `default` mismatch ──────────────────
  // A stub that answers per profile: `byEnv(env)` returns the modules (and exit code) the
  // "compiler" writes for that environment, and every call's environment is kept.
  const stubByEnv = (byEnv) => {
    const calls = [];
    const runImpl = async (file, args, opts) => {
      const dir = args[args.indexOf('--path') + 1];
      calls.push({ args, env: { ...opts.env } });
      const { emit, code = 0 } = byEnv(opts.env);
      const name = /name = "([^"]+)"/.exec(readFileSync(join(dir, 'Move.toml'), 'utf8'))[1];
      const out = join(dir, 'build', name, 'bytecode_modules');
      mkdirSync(out, { recursive: true });
      for (const m of emit) writeFileSync(join(out, `${m.name}.mv`), m.bytes);
      return { code, signal: null, stdout: '', stderr: code ? 'error[E01001]: planted' : '' };
    };
    return { runImpl, calls };
  };
  const vp = async (byEnv, chain = std25) => {
    const s = stubByEnv(byEnv);
    const r = await verifyPackage({ bundle: memBundle('p', { 'Move.toml': toml('MoveStdlib') }), chainModules: chain,
                                    sui: '/nonexistent/sui', scratch, runImpl: s.runImpl });
    return { r, calls: s.calls };
  };
  const isV6 = (env) => env.MOVE_BYTECODE_VERSION === '6';
  // Byte 4 is the low byte of the version word after the magic (a1 1c eb 0b); the chain's
  // 0x1@4 modules are version 6, so this makes the bytes a version-7 compiler would start with.
  const asVersion = (mods, v) => mods.map((m) => { const b = Buffer.from(m.bytes); b[4] = v; return { name: m.name, bytes: b }; });
  // Version-6 bytes that are not the chain's: two modules' bytes exchanged, so each still
  // decodes (and names version 6) and neither is the module that ran under its name.
  const crossed = (mods) => mods.map((m, i) => (i < 2 ? { name: m.name, bytes: mods[1 - i].bytes } : m));
  const argvOf = (c) => c.args.map((a, i) => (c.args[i - 1] === '--path' ? '<package>' : a)).join(' ');

  const v6Ctl = await vp(() => ({ emit: std25 }));
  ck('CONTROL: a package `default` verifies is compiled once — `v6` is not tried — and records '
     + 'one attempt, matched by `default`, classified `verified`',
     v6Ctl.calls.length === 1 && v6Ctl.r.attempts.length === 1 && v6Ctl.r.matchedProfile === 'default'
     && v6Ctl.r.classification === 'verified' && v6Ctl.r.bundle === 'verified'
     && v6Ctl.calls[0].env.MOVE_BYTECODE_VERSION === undefined);
  const v6Hit = await vp((env) => ({ emit: isV6(env) ? std25 : swapped }));
  ck('after a `default` mismatch, `v6` is tried second with MOVE_BYTECODE_VERSION=6 and the same '
     + 'argv; the `default` mismatch stays in the result as attempt 1 (bundle discarded), and the '
     + 'package is matched by `v6`, classified `verified-v6`, its bundle kept',
     v6Hit.calls.length === 2 && v6Hit.calls[0].env.MOVE_BYTECODE_VERSION === undefined
     && v6Hit.calls[1].env.MOVE_BYTECODE_VERSION === '6'
     && argvOf(v6Hit.calls[0]) === argvOf(v6Hit.calls[1])
     && v6Hit.r.attempts.map((a) => `${a.profile}:${a.outcome}:${a.bundle}`).join()
       === 'default:mismatch:discarded,v6:verified:verified'
     && v6Hit.r.matchedProfile === 'v6' && v6Hit.r.classification === 'verified-v6'
     && v6Hit.r.bundle === 'verified' && v6Hit.r.attempts[1].build.env.MOVE_BYTECODE_VERSION === '6');
  const [v6Failed, v6Lacking] = await Promise.all([
    vp(() => ({ emit: [], code: 1 })), vp(() => ({ emit: std25.slice(1) }))]);
  ck('`v6` is not tried after a `default` build that failed or a module missing from the build — '
     + 'only a mismatch is what a version word explains — and both are `not-reproduced`',
     v6Failed.calls.length === 1 && v6Failed.r.attempts.length === 1 && v6Failed.r.classification === 'not-reproduced'
     && v6Lacking.calls.length === 1 && v6Lacking.r.attempts[0].outcome === 'missing-in-build'
     && v6Lacking.r.classification === 'not-reproduced' && v6Lacking.r.bundle === 'discarded');

  // Compiler era: the chain's 0x1@4 is version 6. `default` writes version 7; `v6` writes 6
  // and the bytes still differ (two modules exchanged), which is the classification's whole rule.
  const era = await vp((env) => ({ emit: isV6(env) ? crossed(std4) : asVersion(std4, 7) }), std4);
  ck(`COMPILER ERA: \`default\` writes version 7 against the chain's 6 (a mismatch from byte 4); `
     + '`v6` writes version 6 and the modules still differ — recorded as '
     + `\`${era.r.classification}\`, both attempts kept, bundle ${era.r.bundle}`,
     era.r.attempts.length === 2 && era.r.attempts[0].outcome === 'mismatch'
     && era.r.attempts[0].modules.every((m) => m.firstDifference === 4 && m.binaryVersion?.built === 7)
     && JSON.stringify(era.r.attempts[0].build.binaryVersions) === '[7]'
     && era.r.attempts[1].outcome === 'mismatch' && JSON.stringify(era.r.attempts[1].build.binaryVersions) === '[6]'
     && era.r.attempts[1].modules.every((m) => m.binaryVersion === undefined)
     && era.r.classification === 'not-reproduced-compiler-era' && era.r.matchedProfile === null
     && era.r.bundle === 'discarded');
  const eraCtl = await vp(() => ({ emit: asVersion(std4, 7) }), std4);
  ck('CONTROL: a `v6` build that still writes version 7 is NOT the compiler era (the setting did not '
     + `take): \`${eraCtl.r.classification}\``,
     eraCtl.r.attempts.length === 2 && JSON.stringify(eraCtl.r.attempts[1].build.binaryVersions) === '[7]'
     && eraCtl.r.classification === 'not-reproduced');

  // Named address 0x0: deepbook@2's modules as they ran, with their self address rewritten to
  // 0x0 — what a Move.toml binding the package's own name to "0x0" compiles to.
  const deepbook = enteredIdentities().entries.find((e) => e.pkg.storageId.startsWith('0xcaf6ba05')
    && e.pkg.version === 2).pkg;
  const dbChain = deepbook.modules.map((m) => ({ name: m.name, bytes: m.bytes }));
  const selfBytes = Buffer.from(deepbook.storageId === deepbook.originalId ? deepbook.storageId.slice(2)
    : deepbook.originalId.slice(2), 'hex');
  const atZero = (mods) => mods.map((m) => {
    const b = Buffer.from(m.bytes);
    for (let i = b.indexOf(selfBytes); i >= 0; i = b.indexOf(selfBytes, i + 32)) b.fill(0, i, i + 32);
    return { name: m.name, bytes: b };
  });
  const zero = await vp((env) => ({ emit: isV6(env) ? atZero(dbChain) : asVersion(atZero(dbChain), 7) }), dbChain);
  ck(`NAMED ADDRESS 0x0: deepbook@2 built at self address 0x0 under both profiles (\`v6\` writing `
     + `version 6) is \`${zero.r.classification}\`, ahead of the compiler era — no compiler setting `
     + 'changes a self address',
     zero.r.attempts.length === 2 && JSON.stringify(zero.r.attempts[1].build.binaryVersions) === '[6]'
     && zero.r.attempts[1].modules.some((m) => m.selfAddress?.built === ZERO_ADDRESS)
     && zero.r.classification === 'not-reproduced-named-address-0x0' && zero.r.bundle === 'discarded');

  // The rate, both ways, over these four: `default` verifies 1, `default` or `v6` verifies 2.
  const four = [v6Ctl.r, v6Hit.r, era.r, zero.r];
  const rates4 = verificationRates(four, 3);
  ck('the verification rate is stated both ways — default only 1/4 located (1/7 entered), '
     + `default or v6 2/4 (2/7) — got ${JSON.stringify(rates4)}`,
     JSON.stringify(rates4) === JSON.stringify({ defaultOnly: { verified: 1, located: 4, entered: 7 },
                                                 defaultOrV6: { verified: 2, located: 4, entered: 7 } }));
  ck('a package result re-derives offline from its attempts: the order tried, each attempt from its '
     + 'hashes, the profile that matched and the classification',
     four.every((r) => rederivePackage(r).length === 0)
     && Object.keys(CLASSIFICATIONS).includes(era.r.classification));
  const v6AfterOk = JSON.parse(JSON.stringify(v6Ctl.r));
  v6AfterOk.attempts.push({ ...JSON.parse(JSON.stringify(v6Ctl.r.attempts[0])), profile: 'v6' });
  v6AfterOk.matchedProfile = 'default';
  ck('CONTROL: a recorded `v6` attempt after a `default` that verified is caught (v6 runs only after a mismatch)',
     rederivePackage(v6AfterOk).some((d) => /ran after a verified; it runs only after a mismatch/.test(d)));
  const relabelled = JSON.parse(JSON.stringify(era.r));
  relabelled.classification = 'not-reproduced';
  const promoted = JSON.parse(JSON.stringify(v6Hit.r));
  promoted.matchedProfile = 'default'; promoted.classification = 'verified';
  ck('CONTROL: a classification rewritten (compiler era → not-reproduced), and a `v6` match '
     + 'relabelled as `default`, are each caught by the attempts',
     rederivePackage(relabelled).some((d) => /classification: recorded not-reproduced, its attempts say not-reproduced-compiler-era/.test(d))
     && rederivePackage(promoted).some((d) => /matchedProfile: recorded default, its attempts say v6/.test(d)));

  // A recorded verdict re-derives from its hashes; a planted one does not.
  const recorded = { ...mismatching.v };
  ck('a recorded package verdict re-derives from its module hashes alone',
     rederive(recorded).length === 0 && rederive({ ...same.v }).length === 0);
  const lie = JSON.parse(JSON.stringify(mismatching.v));
  lie.modules.find((m) => m.name === 'vector').outcome = 'verified';
  lie.outcome = 'verified'; lie.bundle = 'verified';
  ck('CONTROL: a recorded mismatch rewritten to `verified` is caught by its own hashes',
     rederive(lie).some((d) => /vector: recorded verified, its hashes say mismatch/.test(d)));

  // The committed reading is consistent with the plan and the transcripts: every chain hash
  // is the transcript's, every verdict re-derives from its hashes, every source is the plan's.
  const reading = existsSync(VERIFY_READING) ? JSON.parse(readFileSync(VERIFY_READING, 'utf8')) : null;
  const planNow = JSON.parse(readFileSync(PLAN, 'utf8'));
  const problems = reading === null ? ['no committed reading'] : checkReading(reading, planNow);
  ck(`the committed verification reading re-derives from the transcripts and the plan `
     + `(${reading?.packages.length ?? 0} package(s); ${problems.length} problem(s)`
     + `${problems.length ? `: ${problems[0]}` : ''})`, reading !== null && problems.length === 0);
  const forged = reading === null ? null : JSON.parse(JSON.stringify(reading));
  const forgedRow = forged?.packages.find((p) => p.attempts[0].modules.some((m) => m.chainSha256));
  if (forgedRow) forgedRow.attempts[0].modules.find((m) => m.chainSha256).chainSha256 = '0'.repeat(64);
  ck('CONTROL: a reading whose recorded chain hash is not the transcript\'s is caught',
     forged !== null && checkReading(forged, planNow).some((d) => /recorded chain bytes are not the transcript's/.test(d)));
  // Both rates are in the committed reading, and the offline check re-derives each.
  const r0 = reading?.rates;
  ck(`the committed reading states the rate both ways — default only ${r0?.defaultOnly?.verified}/`
     + `${r0?.defaultOnly?.located}, default or v6 ${r0?.defaultOrV6?.verified}/${r0?.defaultOrV6?.located} — `
     + 'and both equal what its attempts give',
     reading !== null && JSON.stringify(r0)
       === JSON.stringify(verificationRates(reading.packages, reading.notLocated.length)));
  const forgeRate = (way) => {
    const f = JSON.parse(JSON.stringify(reading));
    f.rates[way].verified += 1;
    return checkReading(f, planNow);
  };
  ck('CONTROL: a reading whose `default only` rate is raised by one is caught',
     reading !== null && forgeRate('defaultOnly').some((d) => /^rate defaultOnly\.verified: recorded/.test(d)));
  ck('CONTROL: a reading whose `default or v6` rate is raised by one is caught',
     reading !== null && forgeRate('defaultOrV6').some((d) => /^rate defaultOrV6\.verified: recorded/.test(d)));
  const subset = reading === null ? null : JSON.parse(JSON.stringify(reading));
  if (subset) { subset.packages.pop(); subset.notLocated.pop(); subset.rates = verificationRates(subset.packages, subset.notLocated.length); }
  ck('CONTROL: a reading whose rates are consistent but taken over a subset (a located package '
     + 'dropped, a not-located row dropped) is caught: the denominators are the plan\'s',
     subset !== null && checkReading(subset, planNow).some((d) => /located in the plan, not in the reading/.test(d))
     && checkReading(subset, planNow).some((d) => /not-located packages are not the plan's/.test(d)));
  const leakyWith = (log) => {
    const f = JSON.parse(JSON.stringify(reading));
    f.packages[0].attempts[0].build.log = log;
    return checkReading(f, planNow);
  };
  ck('CONTROL: a reading whose build log carries a host path mid-line (a failed command line), a '
     + 'cgroup path, the throwaway client key\'s recovery phrase (by its label or by its bracketed '
     + '12-word shape) or an encoded private key, is caught — and a log scrubbed by '
     + '`publishableLog` is not',
     reading !== null
     && leakyWith('Command failed: /home/someone/bin/sui move build').some((d) => /contains a host path/.test(d))
     && leakyWith('  secret recovery phrase : [a b c]').some((d) => /recovery phrase/.test(d))
     && leakyWith(`[${'abandon '.repeat(11)}about]`).some((d) => /key material/.test(d))
     && leakyWith(`exported ${'suiprivkey1'}qq0000`).some((d) => /key material/.test(d))
     && leakyWith('memory.peak of user.slice/user-1000.slice/x').some((d) => /cgroup path/.test(d))
     && leakyWith(publishableLog('Command failed: /home/someone/bin/sui move build\n'
       + '  secret recovery phrase : [a b c]\nCreated "/w/x/home/.sui/client.yaml"',
     { work: '/w/x', sui: '/home/someone/bin/sui' })).length === 0);
  rmSync(scratch, { recursive: true, force: true });
}

// ── REAL-COMPILE ARMS, COUNTED APART ───────────────────────────────────────────────────
// With SUI_BIN naming a `sui` binary, the two-module fixture under fixtures/sui-verify/ is
// compiled for real and compared with the bytes recorded for that compiler. These arms are
// NOT in the declared count: a host without the binary reports them NOT MEASURED, which is
// never a pass. The fixture has no dependencies at all, so the compile needs no network.
let realAsserted = 0;
let realFailed = 0;
{
  test('§11b real compile (SUI_BIN)');
  const rk = (label, cond) => {
    realAsserted++;
    if (!cond) { realFailed++; console.error(`  FAIL  ${label}`); } else console.error(`  ok    ${label}`);
  };
  const SUI = process.env.SUI_BIN;
  if (!SUI) {
    console.error('  NOT MEASURED — SUI_BIN is not set, so no real compile ran (4 arms)');
  } else {
    const expected = JSON.parse(readFileSync(FIXTURE_EXPECTED, 'utf8'));
    const version = await suiVersion(SUI);
    const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'sui-verify-real-'));
    const chain = expected.modules.map((m) => ({ name: m.name, bytes: Buffer.from(m.base64, 'base64') }));
    rk(`the binary is the compiler the fixture was recorded with (${version} vs ${expected.compiler})`,
       version === expected.compiler);
    const [good, bad] = await Promise.all([
      verifyBundle({ bundle: fixtureBundle(join(FIXTURE_DIR, 'tiny')), chainModules: chain, sui: SUI, scratch }),
      verifyBundle({ bundle: fixtureBundle(join(FIXTURE_DIR, 'tiny-altered')), chainModules: chain, sui: SUI, scratch }),
    ]);
    rk(`a real compile of the fixture reproduces the recorded bytes: ${good.counts.byteEqual}/`
       + `${good.counts.onChain} verified, bundle ${good.bundle}`,
       good.outcome === 'verified' && good.counts.byteEqual === chain.length && chain.length === 2);
    rk('test_a_module_bytes_mismatch_discards_the_bundle (real compile, same run): one constant '
       + `changed in \`answer\` is a mismatch and discards the bundle, \`arith\` included — `
       + `${bad.outcome}, ${bad.counts.byteEqual} byte-equal, bundle ${bad.bundle}`,
       bad.outcome === 'mismatch' && bad.bundle === 'discarded'
       && bad.modules.find((m) => m.name === 'answer').outcome === 'mismatch'
       && bad.modules.find((m) => m.name === 'arith').outcome === 'verified'
       && bad.modules.every((m) => m.displayable === false));
    const oneByte = chain.map((m, i) => (i === 0
      ? { name: m.name, bytes: Buffer.from(m.bytes.map((x, j) => (j === m.bytes.length - 1 ? x ^ 0x80 : x))) } : m));
    const flippedReal = await verifyBundle({ bundle: fixtureBundle(join(FIXTURE_DIR, 'tiny')),
                                             chainModules: oneByte, sui: SUI, scratch });
    rk('ANTI-VACUITY (real compile): the same compile against the recorded bytes with their last '
       + 'byte flipped is a mismatch',
       flippedReal.outcome === 'mismatch' && flippedReal.bundle === 'discarded');
    rmSync(scratch, { recursive: true, force: true });
  }
  if (realFailed) failed += realFailed;
  console.error(`real-compile arms: ${SUI ? `${realAsserted} run, ${realFailed} failed` : 'NOT MEASURED'} `
    + '(counted apart from the declared total)');
}

// The count is a LITERAL because `refusal-selftest.mjs` reads it out of this line and
// cross-checks it against the Justfile header and ci.yml. Arms skipped by name on this
// platform are added to what ran, never counted as passes.
const skipped = skips.count;
if (asserted + skipped !== 182) {
  console.error(`ASSERTION COUNT IS ${asserted} run + ${skipped} skipped, EXPECTED 182 — a case was added, `
    + 'removed or skipped without its name.');
  failed++;
} else {
  console.error(`assertion count: ${asserted} run + ${skipped} skipped = ${asserted + skipped} (as declared)`
    + `${skipped ? ` — skipped on ${PLATFORM}: ${skips.names.join('; ')}` : ''}`);
}
if (failed) { console.error(`FAIL — ${failed} problem(s)`); process.exit(1); }
console.error(skipped ? `self-test: PASS, ${skipped} arm(s) SKIPPED on ${PLATFORM} (not passes)` : 'self-test: PASS');
