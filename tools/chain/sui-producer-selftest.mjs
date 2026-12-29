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
//       refusals: the egress proxy every transfer leaves through (a UNIX socket in a private
//       directory; CONNECT to the allow-listed hosts on 443 only; every special-purpose
//       address refused; one lookup, and the connection made to the address it checked, under a
//       rebinding resolver too; no credential forwarded; a byte cap and a time cap on each
//       tunnel), a fetch refused where its clients cannot be sandboxed, git's transfers
//       configured with the egress bridge as their only proxy and every other git invocation
//       with no transport at all, that git verifies against a system certificate bundle from a
//       fixed list, never one the caller's environment names, that git's environment is an
//       allowlist (checked with the real git as well), that it refuses the file transport, and
//       that the tree cache's own configuration is rewritten before git reads it
//   §11 source verification: compiled modules against the bytes that ran, per module and per
//       package; a mismatch discards the whole bundle (with a matching bundle in the same run
//       as its control); a flipped chain byte turns a verified module into a mismatch; the
//       build tree is the plan's files and same-commit local dependencies, under two named
//       build profiles: `v6` (bytecode version 6) is tried only after a `default` mismatch,
//       both attempts are kept, the rate is stated both ways and re-derived (a forged figure
//       is caught), and a package `v6` still does not reproduce is classified (compiler era;
//       named address 0x0). The dependency graph is resolved offline before the compiler
//       starts: a dependency missing from the cache refuses the build with the compiler never
//       started, a cached graph is staged with `local` paths only, every TOML spelling of the
//       dependency table is read (and rewritten) or refused, a root `local` path that leaves
//       the repository is refused in each spelling, each cache entry is proved from its commit
//       id (a file edited with its index, or the whole entry rebuilt, is refused), symbolic
//       links and a cache directory others can write are refused, the proof is gathered by
//       real git from a signed commit, a merge commit, an annotated tag object and a tag of a
//       tag (a 40-hex revision may name a tag object), a link or a submodule where a package's
//       files are taken from refuses the package, every git run in a tree cache and every
//       build scratch is in a private directory (a fresh 0700 one under a private TMPDIR or the
//       user's cache directory), a tag is bound by the
//       committed records and refused when it moved, and the compiler's environment leaves git
//       no transport at all (checked with the real git). The compiler is started through
//       bubblewrap with the production argument list, and refused where no sandbox can be
//       made. §11c makes that sandbox for real and observes, from inside, that no connection
//       or name lookup succeeds, that the host's sockets and files are absent, what is
//       writable and what the environment is; §11d makes the fetch clients' sandbox for real and
//       observes that it is a new network namespace holding only `lo`, that no direct connection
//       leaves it while the same exchange through the proxy does, and that the production fetch
//       and git clients read local servers through the proxy and nothing when it refuses. Both
//       need bubblewrap and user namespaces, and are skipped by name as NOT MEASURED elsewhere
//       (§11d's git arms also need a Nix `git`). The real-compile arms (§11b) run only when
//       SUI_BIN names a `sui` binary, are counted apart, and otherwise report NOT MEASURED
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
// The egress proxy (`startEgressProxy`) is also run over REAL sockets: two HTTPS servers this
// suite starts on loopback, on one port, at 127.0.0.1 and 127.0.0.2, presenting a certificate
// made for this suite (fixtures/egress-test/), and plain TCP listeners standing for an origin.
// That is not a mock: the request goes through the fetch child's own client (CONNECT over the
// proxy's UNIX socket, Node's TLS inside the tunnel), the proxy's lookup and the kernel's TCP
// stack exactly as in production, and which server accepted it, and what bytes it received,
// is the observation. Three seams make it offline, each said where it is used: the proxy's
// address rule is narrowed to accept 127.0.0.1 alone, so that address stands in for the
// public one a real check passes; its upstream port is the server's (the CONNECT still names
// 443, and the allow-list is the production one); and the fetch client trusts the suite's CA
// alone. The two arms that observe 127.0.0.2 are skipped by name on macOS, which has no such
// address by default (see `secondLoopbackArm`). The git arms record the argv and environment a
// STUB process runner is given, because the proxy setting and the trust store under test are
// arguments and variables; no git runs there (§11d runs the real git through the proxy).
//
// §11's dependency arms fill the dependency cache through the production fetch
// (`fetchIntoCache`) over a stub git and a stub transport serving two repositories built in
// the suite as real git objects, and replace the compiler with a stub that records its argv,
// its environment and the manifests it would read: what is under test is the resolution, the
// proof, the refusal and the rewrite BEFORE the compiler, and a real compile is not run by
// this suite. The compiler's git restriction is checked with the REAL git binary in that
// environment: an https remote, a file:// remote and a plain path are each refused by git's
// own transport check, which happens before any connection, and the same git with those
// settings removed reading the file:// remote is the control. §11c and §11d run REAL bubblewrap.
//
// Every arm that asserts a refusal or a distinction has a control beside it that takes
// the other branch, so the arm measures the rule and not the fixture
// (spec/Testing/Verification-Harness-Traps.md).

import { execFile as execFileCb, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer as createHttpsServer } from 'node:https';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';

import { graphqlUrlFor, inputVersionsOf } from './lib/sui-graphql.mjs';
import {
  CHAIN_SLUG, IDENTITY, INSTRUCTION_SET, costVectorForRow, executionsForRow, IDENTIFIER_ENCODING, MIN_TRACED_PROTOCOL, payloadForRow, PRESTATE_STRATEGY, reachReasonFor, RECORDER, rolesForRow, VERIFICATION,
} from './lib/sui-producer-facts.mjs';
import {
  ACQUISITION_FORMAT, effectsFacts, main as produce, packageClassIds,
} from './produce-sui-snapshot.mjs';
import { compareReadings } from './sui-horizon-probe.mjs';
import { mergeWindows } from './merge-sui-windows.mjs';
import { isTipDependent, requestKey, startTranscriptServer } from './sui-graphql-transcript.mjs';
import {
  compareFacts, decodeObjectBcs, encodePackageObject, enteredPackages, linkedDependency,
  normalizeId, packageFacts, packagesFromTranscript,
} from './lib/sui-packages.mjs';
import { ENTERED, READING as IDENTITY_READING, TRANSCRIPTS } from './sui-package-identity-check.mjs';
import {
  BARE_CONFIG, CA_BUNDLES, classifyLicence, fetchLimited, fetchPackageFiles, GIT_ENV_KEYS, GIT_LOCAL_ARGS,
  GIT_NO_PROMPT_ENV, GIT_PATH, GIT_PROXY_ARGS, GIT_SAFE_ARGS, gitBlobId, gitBinary, gitObjectId, gitResolveRevision, gitTree, isNonPublicAddress,
  pinnedGit, privateScratch, mvrSourcePlan, OUTCOMES, republicationFor, systemSourcePlan,
} from './lib/sui-source.mjs';
import {
  BRIDGE_PORT, CHILD_SCRIPT, defaultSocketBases, EGRESS_HOSTS, egressArgv, egressSandbox, MAX_SOCKET_PATH, openEgress,
  startEgressProxy,
} from './lib/egress-proxy.mjs';
import { openTunnel, tunnelRequest } from './lib/egress-child.mjs';
import { enteredIdentities, PLAN, planFor, replan } from './sui-source-plan.mjs';
import {
  committedBindings, defaultDependencyCacheDir, dependencyCache, dependencyEntries, ensurePrivateDir, fetchIntoCache,
  needsImplicit, resolveOfflineGraph, SYSTEM_DEPENDENCIES, verifyTreeProof,
} from './lib/sui-deps.mjs';
import {
  ASSUMED_SANDBOX, BUILD_PROFILES, buildPackage, CLASSIFICATIONS, compareModules, COMPILER_NETWORK, compilerNetworkEnv,
  localDependencyPath, NO_ROUTE_PROXY, packageVerdict, pinnedExecutable, PROFILE_ORDER, rederive, publishableLog,
  rederivePackage, runProcess, SANDBOX_FLAGS, sandboxArgv, sandboxIsolation, storeClosure, suiVersion, verificationRates,
  verifyBundle, verifyPackage, ZERO_ADDRESS,
} from './lib/sui-verify.mjs';
import {
  checkReading, FIXTURE_DIR, FIXTURE_EXPECTED, fixtureBundle, planBindingRows, READING as VERIFY_READING, sourceDir, verifyRow,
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
/**
 * The proxy options of an egress session that must never start its proxy: reading them throws,
 * so a session that got as far as starting one fails loudly instead of quietly starting it.
 */
const NO_PROXY_MAY_START = Object.freeze({ get socketBases() { throw new Error('no proxy may be started'); } });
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

// The selftest's own TLS identity (fixtures/egress-test/): a certificate for github.com,
// raw.githubusercontent.com and mainnet.mvr.mystenlabs.com, signed by a CA made for this suite
// alone and trusted only where an arm passes it explicitly (`trustPem`, `caBundles`). The CA's
// key was discarded when the certificate was made, so nothing else can be signed by it; the
// server key is public on purpose and identifies nothing outside these arms.
const EGRESS_FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'egress-test');
const TEST_TLS = { key: readFileSync(join(EGRESS_FIXTURES, 'server-key.pem')),
                   cert: readFileSync(join(EGRESS_FIXTURES, 'server.pem')) };
const TEST_CA_FILE = join(EGRESS_FIXTURES, 'ca.pem');
const TEST_CA = readFileSync(TEST_CA_FILE, 'utf8');

/**
 * The environment of every git this suite runs on the host itself (building fixture
 * repositories, serving them, checking git's own refusals): `extra` over the library's
 * `GIT_NO_PROMPT_ENV` (no terminal prompt, `/bin/false` as the askpass program, no system
 * configuration) and an empty global configuration (`/dev/null`), and nothing of the caller's,
 * so no `SSH_ASKPASS`, credential helper, proxy or `insteadOf` rewrite of the caller's applies
 * (https://git-scm.com/docs/git#_environment_variables). None of these runs transfers over a
 * network; the settings make sure that one that did by mistake could not stop to ask for, or
 * use, a credential.
 */
const hostGitEnv = (extra = {}) => ({ ...GIT_NO_PROMPT_ENV, GIT_CONFIG_GLOBAL: '/dev/null', ...extra });

/**
 * Seams for a git read that must stay local: a resolver and an egress session that both
 * refuse, so an object missing from a fixture cache fails here instead of reaching real DNS or
 * the default egress session.
 */
const refuseDns = async (host) => { throw new Error(`test resolver refused ${host}: this read must stay local`); };
const refusingEgress = Object.freeze({
  git: async () => { throw new Error('test egress refused a git transfer: this read must stay local'); },
  transport: async () => { throw new Error('test egress refused a fetch: this read must stay local'); },
});
const LOCAL_ONLY = Object.freeze({ resolve: refuseDns, egress: refusingEgress });

/**
 * `fetchLimited`'s transport over the proxy `px`, run IN THIS PROCESS by the fetch child's own
 * client (`tunnelRequest`): CONNECT over the proxy's UNIX socket, TLS inside the tunnel, the
 * selftest CA trusted. The sandboxed child runs the same function; the arms that need the
 * sandbox itself are §11d's.
 */
const tunnelTransport = (px) => async (u, { method = 'GET', headers = {}, body } = {}) => {
  const r = await tunnelRequest(px.socketPath, { url: u.href, method, headers, trustPem: TEST_CA,
    body: body === undefined ? undefined : Buffer.from(body).toString('base64') });
  const h = new Headers();
  for (const [k, v] of r.headers) h.append(k, v);
  return new Response(Readable.toWeb(r.body), { status: r.status, headers: h });
};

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
  ck('digests are base58 and addresses hex — not base64',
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
  ck('the address rule refuses 64:ff9b:1::/48 (local-use IPv4/IPv6 translation, RFC 8215) whatever IPv4 address it '
     + 'carries; CONTROL: the edge just outside and the global 64:ff9b::/96 with a public IPv4 address are accepted',
     allRefused(['64:ff9b:1::', '64:ff9b:1::8.8.8.8', '64:ff9b:1:ffff:ffff:ffff:ffff:ffff'])
     && noneRefused(['64:ff9b:2::', '64:ff9b::8.8.8.8']));
  ck('the address rule refuses 100::/64 (discard)', allRefused(['100::', '100::ffff:ffff:ffff:ffff']));
  ck('the address rule refuses 100:0:0:1::/64 (dummy IPv6 prefix, RFC 9780); CONTROL: the edge just outside and a '
     + 'public address are accepted',
     allRefused(['100:0:0:1::', '100:0:0:1:ffff:ffff:ffff:ffff']) && noneRefused(['100:0:0:2::', '2606:50c0::1']));
  ck('the address rule refuses 2001::/23 (IETF protocol assignments)', allRefused(['2001::1', '2001:1ff:ffff::1'])
     && await refused(() => fetchLimited(raw, { resolve: async () => [{ address: '2001::1', family: 6 }] }), /non-public/));
  ck('the address rule refuses 2001:db8::/32 (documentation)', allRefused(['2001:db8::', '2001:db8:ffff::1']));
  ck('the address rule refuses 3fff::/20 (documentation, RFC 9637); CONTROL: the edge just outside and a public '
     + 'address are accepted',
     allRefused(['3fff::', '3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff'])
     && await refused(() => fetchLimited(raw, { resolve: async () => [{ address: '3fff::1', family: 6 }] }), /non-public/)
     && noneRefused(['3fff:1000::', '2606:50c0::1']));
  ck('the address rule refuses 5f00::/16 (SRv6 SIDs, RFC 9602); CONTROL: the edges just outside and a public '
     + 'address are accepted',
     allRefused(['5f00::', '5f00:ffff:ffff:ffff:ffff:ffff:ffff:ffff']) && noneRefused(['5eff:ffff::1', '5f01::', '2606:50c0::1']));
  ck('the address rule judges 2002::/16 (6to4) by its IPv4 address: 127.0.0.1 and 192.168.1.1 refused; CONTROL: 8.8.8.8 accepted',
     allRefused(['2002:7f00:1::', '2002:c0a8:101::1']) && noneRefused(['2002:808:808::1']));
  ck('the address rule reads any IPv6 spelling: expanded loopback, an IPv4-mapped address in hex, a zone id, '
     + 'and a non-address are refused',
     allRefused(['0:0:0:0:0:0:0:1', '0000::0001', '::ffff:7f00:1', '0:0:0:0:0:ffff:a00:1', 'fe80::1%eth0', 'not-an-ip']));
  ck('CONTROL: public addresses next to every range are accepted (IPv4 and IPv6, the edges just outside)',
     noneRefused(['8.8.8.8', '185.199.108.133', '140.82.112.3', '100.63.255.255', '100.128.0.0', '172.32.0.1',
                  '192.0.3.0', '192.88.98.255', '198.20.0.0', '198.51.101.0', '203.0.114.0', '223.255.255.255',
                  '2606:50c0::1', '2001:200::1', '2001:db9::1', '::ffff:8.8.8.8', '::ffff:808:808', '100:0:0:2::1',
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

  // The egress proxy over real sockets (see the header): two HTTPS servers on one port, A on
  // 127.0.0.1 and B on 127.0.0.2, presenting the selftest certificate. `fetchLimited` reaches
  // them only through a tunnel the proxy opens: its transport is the fetch child's own client
  // (`tunnelRequest`, run here in-process, as the sandboxed child runs it), which speaks CONNECT
  // over the proxy's UNIX socket and TLS inside the tunnel. The proxy's address rule is
  // narrowed to accept A's address alone, so A stands in for the public address the check
  // passes, and its upstream port is the servers' (the CONNECT still names 443); the proxy's
  // resolver answers A first and B afterwards. Only A may ever see the request. B is started
  // only where the platform has 127.0.0.2; the two arms that observe B are skipped by name
  // elsewhere, and the two that need only A run everywhere.
  const hits = { a: [], b: [] };
  const listen = (host, port, tag) => new Promise((ok, bad) => {
    const srv = createHttpsServer(TEST_TLS, (req, res) => {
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
  const onlyA = (a) => a === '127.0.0.1';
  const proxyWith = (opts) => startEgressProxy({ addressAllowed: onlyA, upstreamPort: port, log: () => {}, ...opts });
  try {
    // A failure is a red arm, not a crash: a proxy that connected somewhere else fails here.
    const attempt = (px, opts = {}) => fetchLimited(raw, { resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      addressAllowed: onlyA, transport: tunnelTransport(px), ...opts })
      .catch((e) => Buffer.from(`error: ${e.cause?.message ?? e.message}`));
    await secondLoopbackArm('over a real socket, a rebinding answer does not move the proxy\'s connection', async () => {
      const rbLocal = rebinding([{ address: '127.0.0.1', family: 4 }], [{ address: '127.0.0.2', family: 4 }]);
      const px = await proxyWith({ resolve: rbLocal });
      const gotRb = await attempt(px);
      await px.close();
      ck('over a real socket, a rebinding answer does not move the proxy\'s connection: the validated address '
         + `served it, the rebound one saw nothing — A ${hits.a.length}, B ${hits.b.length}, body `
         + `'${gotRb.toString()}', Host '${hits.a[0]}', ${rbLocal.calls} proxy lookup(s)`,
         gotRb.toString() === 'A' && hits.a.length === 1 && hits.b.length === 0
         && hits.a[0] === 'raw.githubusercontent.com' && rbLocal.calls === 1
         && px.tunnels.length === 1 && px.tunnels[0].address === '127.0.0.1');
    });
    await secondLoopbackArm('CONTROL: a stable resolver fetches through the same proxy, from the validated address', async () => {
      const [a0, b0] = [hits.a.length, hits.b.length];
      const px = await proxyWith({ resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
      const gotStable = await attempt(px);
      await px.close();
      ck('CONTROL: a stable resolver fetches through the same proxy, from the validated address',
         gotStable.toString() === 'A' && hits.a.length === a0 + 1 && hits.b.length === b0);
    });
    const px = await proxyWith({ resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
    ck('over a real socket and through the proxy, a redirect is refused and a body past the limit is cut off while it streams',
       await refused(() => fetchLimited(raw.replace('Move.toml', 'redirect'), {
         resolve: async () => [{ address: '127.0.0.1', family: 4 }], addressAllowed: onlyA, transport: tunnelTransport(px) }), /redirects/)
       && await refused(() => fetchLimited(raw.replace('Move.toml', 'large'), { maxBytes: 12,
         resolve: async () => [{ address: '127.0.0.1', family: 4 }], addressAllowed: onlyA, transport: tunnelTransport(px) }),
       /while streaming/));
    // TLS inside the tunnel is verified by the client: the same server is refused when the
    // selftest CA is not the one trusted (Node's own roots then decide, and they do not hold it).
    const hitsBefore = hits.a.length;
    const untrusted = await tunnelRequest(px.socketPath, { url: raw }).then(() => 'accepted', (e) => e.code ?? e.message);
    ck(`the fetch client verifies the server's certificate inside the tunnel: without the selftest CA trusted, the same `
       + `server is refused (${untrusted}) and serves nothing`,
       /CERT|certificate|UNABLE_TO|SELF_SIGNED/i.test(untrusted) && hits.a.length === hitsBefore);
    await px.close();
    // The caller's own check is narrowed to pass, so the refusal is the PROXY's.
    const before = hits.a.length;
    const strict = await startEgressProxy({ upstreamPort: port, log: () => {},
                                            resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
    const strictGot = await attempt(strict);
    await strict.close();
    ck('under the production address rule the PROXY refuses a loopback answer and no connection is made '
       + `(the caller's own check narrowed to pass) — '${strictGot.toString()}'`,
       /egress proxy refused CONNECT raw\.githubusercontent\.com:443.*non-public/.test(strictGot.toString())
       && hits.a.length === before && strict.tunnels.length === 0
       && strict.refusals.length === 1 && /non-public/.test(strict.refusals[0].reason));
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

  // git: every invocation that reaches the network is checked against a validated address of
  // github.com first and is configured with the egress bridge as its only proxy; every other
  // invocation has every transport refused. A stub process runner records the argv git would
  // be run with (no git runs and nothing leaves the host); the argv IS what is under test.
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
  const localCalls = () => gitCalls.filter((a) => !(a.includes('ls-remote') || a.includes('fetch')));
  // The value git uses for a key given more than once with `-c` is the last one.
  const lastOf = (a, key) => a.filter((x) => x.startsWith(`${key}=`)).pop();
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
    ck('gitTree runs ls-remote and fetch inside its own bare cache, each with the egress bridge as the proxy git '
       + `uses (${JSON.stringify(net.map((a) => lastOf(a, 'http.proxy')))}, after GIT_SAFE's empty one) and no address `
       + `pin, github.com checked once (rebinding resolver: ${gitRb.calls} resolution(s)), in the cache: ${net.map(inCache)}`,
       t.commit === 'c'.repeat(40) && net.length === 2 && gitRb.calls === 1
       && net.every((a) => lastOf(a, 'http.proxy') === `http.proxy=http://127.0.0.1:${BRIDGE_PORT}`
                           && a.indexOf('http.proxy=') < a.indexOf(lastOf(a, 'http.proxy'))
                           && !a.some((x) => x.startsWith('http.curloptResolve='))
                           && a.includes('http.sslVerify=true') && a.includes('http.followRedirects=false')
                           && inCache(a))
       && JSON.stringify(GIT_PROXY_ARGS) === JSON.stringify(['-c', `http.proxy=http://127.0.0.1:${BRIDGE_PORT}`]));
    gitCalls.length = 0;
    ck('gitTree is refused, and git reaches no network, when github.com resolves to a private address',
       await refused(() => gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache,
                                     runImpl: fakeGit('2.54.0'), resolve: async () => [{ address: '10.1.2.3', family: 4 }] }),
                     /non-public/)
       && networkCalls().length === 0);
    // Every invocation that does not transfer has https refused too (`GIT_LOCAL_ARGS`, after
    // GIT_SAFE), so it has no transport at all; REAL git refuses an https remote under it, by
    // its own transport check, before it connects. The remote is the discard port on this
    // host's loopback, so even a git that did not refuse would reach nothing off the host.
    gitCalls.length = 0;
    await gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache,
                    runImpl: fakeGit('2.54.0'), resolve: async () => [{ address: '140.82.112.3', family: 4 }] });
    const gLocal = pinnedGit({});
    const httpsLocal = await gLocal(['ls-remote', 'https://127.0.0.1:9/o/r']).then(() => 'read', (e) => String(e.stderr ?? e.message));
    gLocal.dispose();
    ck('every git invocation that does not transfer carries protocol.https.allow=never after GIT_SAFE, and real git '
       + `refuses an https remote under it before connecting — '${httpsLocal.trim().split('\n').pop()}'; CONTROL: the `
       + 'transfers (ls-remote, fetch) do not carry it',
       localCalls().length > 0 && localCalls().every((a) => lastOf(a, 'protocol.https.allow') === 'protocol.https.allow=never')
       && networkCalls().length === 2
       && networkCalls().every((a) => lastOf(a, 'protocol.https.allow') === 'protocol.https.allow=always')
       && JSON.stringify(GIT_LOCAL_ARGS) === JSON.stringify(['-c', 'protocol.https.allow=never'])
       && /transport 'https' not allowed/.test(httpsLocal));
    // Fail closed: the production runner (no process seam) with an egress session whose sandbox
    // cannot be made refuses the transfer; no proxy is started and no git transfers.
    const noSandbox = openEgress({ proxy: NO_PROXY_MAY_START, sandbox: { platform: 'darwin' } });
    const gitNoSandbox = await gitResolveRevision({ owner: 'o', repo: 'r', revision: 'v1', cacheDir: gitCache,
      resolve: async () => [{ address: '140.82.112.3', family: 4 }], egress: noSandbox })
      .then((c) => `resolved ${c}`, (e) => e.message);
    ck('a git transfer through the production runner is REFUSED where the fetch clients cannot be sandboxed '
       + `(here: darwin), before any git transfer or proxy starts — '${gitNoSandbox}'`,
       /^fetch refused: the fetch clients cannot be sandboxed on darwin.*no other way out/.test(gitNoSandbox)
       && noSandbox.proxy() === null);

    // The trust store: the caller's CA variables never reach git, and the bundle git verifies
    // against is the first of the fixed list that exists. The stub records the environment
    // git is handed (`opts.env`) beside its argv.
    const envCalls = [];
    // The scratch global configuration is read while git runs: it is removed when the read ends.
    const configNow = (env) => { try { return readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8'); } catch { return null; } };
    const envGit = (exists) => async (args, opts) => {
      envCalls.push({ args, env: opts?.env ?? null, globalConfig: opts?.env ? configNow(opts.env) : null });
      return fakeGit('2.54.0')(args);
    };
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
    ck('CONTROL: the environment the arm above read is the one git is given — the allowlist, with '
       + 'git\'s own LANG=C over the caller\'s C.UTF-8 and a scratch global configuration that is empty '
       + 'while git runs, and whose scratch HOME is removed when gitTree returns',
       envCalls.every((c) => Object.keys(c.env).sort().join() === [...GIT_ENV_KEYS].sort().join()
                             && c.env.LANG === 'C' && c.env.PATH === GIT_PATH
                             && c.env.GIT_CONFIG_GLOBAL !== '/dev/null' && c.globalConfig === ''
                             && c.env.GIT_CONFIG_GLOBAL.startsWith(`${c.env.HOME}/`) && !existsSync(c.env.HOME)));
    // The allowlist: nothing of a polluted caller environment reaches git — the loader's
    // variables, git's exec path, object store, alternates, replace refs and repository.
    const POLLUTED = { ...CALLER, LD_PRELOAD: '/home/u/x.so', LD_LIBRARY_PATH: '/home/u/lib', GIT_EXEC_PATH: '/home/u/ge',
      GIT_OBJECT_DIRECTORY: '/home/u/objs', GIT_ALTERNATE_OBJECT_DIRECTORIES: '/home/u/alt', GIT_REPLACE_REF_BASE: 'refs/x/',
      GIT_DIR: '/home/u/r.git', GIT_SSH_COMMAND: 'x', GIT_CONFIG_PARAMETERS: "'http.sslverify'='false'", BASH_ENV: '/home/u/b' };
    envCalls.length = 0;
    await gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache, runImpl: envGit(),
                    resolve: async () => [{ address: '140.82.112.3', family: 4 }], baseEnv: POLLUTED,
                    exists: onlyBundle('/etc/ssl/certs/ca-certificates.crt') });
    ck('a polluted caller environment (LD_PRELOAD, LD_LIBRARY_PATH, GIT_EXEC_PATH, GIT_OBJECT_DIRECTORY, '
       + 'GIT_ALTERNATE_OBJECT_DIRECTORIES, GIT_REPLACE_REF_BASE, GIT_DIR, GIT_SSH_COMMAND, '
       + 'GIT_CONFIG_PARAMETERS, BASH_ENV) reaches no git invocation: each is handed exactly the allowlist, '
       + `with GIT_NO_REPLACE_OBJECTS=1 — ${envCalls.length} invocation(s)`,
       envCalls.length > 0 && envCalls.every((c) => Object.keys(POLLUTED).every((k) => k === 'PATH' || k === 'LANG' || !(k in c.env))
         && c.env.PATH === GIT_PATH && c.env.GIT_NO_REPLACE_OBJECTS === '1'
         && Object.keys(c.env).every((k) => GIT_ENV_KEYS.includes(k))));
    // The same with the REAL git: an alias that runs `env` prints the environment git itself
    // passes on, so what reaches git is observed rather than inferred from its argv.
    const realEnv = await (async () => {
      const g = pinnedGit({ baseEnv: POLLUTED });
      try {
        const { stdout } = await g(['-c', 'alias.show-env=!env', 'show-env']);
        return { lines: String(stdout).split('\n').filter(Boolean) };
      } catch (e) { return { error: e.message }; } finally { g.dispose(); }
    })();
    const realKeys = (realEnv.lines ?? []).map((l) => l.split('=')[0]);
    ck('real git, run through pinnedGit from that polluted environment, passes none of its values on (its `env` '
       + `alias lists ${realKeys.length} variable(s)${realEnv.error ? `; ${realEnv.error}` : ''}); `
       + 'CONTROL: the allowlisted LANG=C and GIT_NO_REPLACE_OBJECTS=1 are in the same list',
       // By value: git sets some of these names itself for what it runs (GIT_EXEC_PATH to its own
       // exec path, GIT_CONFIG_PARAMETERS from its -c options), and a host may preload its own
       // tracing library; what must not appear is the caller's value.
       realKeys.length > 0 && Object.entries(POLLUTED).every(([k, v]) => !realEnv.lines.includes(`${k}=${v}`))
       && realEnv.lines.includes('LANG=C') && realEnv.lines.includes('GIT_NO_REPLACE_OBJECTS=1')
       // git puts its own exec path ahead of the PATH it was given, for what it runs.
       && realEnv.lines.some((l) => l === `PATH=${GIT_PATH}` || (l.startsWith('PATH=') && l.endsWith(`:${GIT_PATH}`))));
    // No prompt and no credential: every environment the library hands git sets
    // GIT_TERMINAL_PROMPT=0, GIT_ASKPASS=/bin/false and GIT_CONFIG_NOSYSTEM=1 and carries no
    // SSH_ASKPASS, whatever the caller's says; and real git, run through pinnedGit from such a
    // caller, asked for a credential (`git credential fill`, which reads nothing from the
    // network) answers none: the askpass program is /bin/false and terminal prompts are off.
    const ASKING = { ...POLLUTED, GIT_TERMINAL_PROMPT: '1', GIT_ASKPASS: '/home/u/askpass', SSH_ASKPASS: '/home/u/ssh-askpass',
                     GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_GLOBAL: '/home/u/gitconfig' };
    envCalls.length = 0;
    await gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache, runImpl: envGit(),
                    resolve: async () => [{ address: '140.82.112.3', family: 4 }], baseEnv: ASKING,
                    exists: onlyBundle('/etc/ssl/certs/ca-certificates.crt') });
    const credential = await (async () => {
      const g = pinnedGit({ baseEnv: ASKING });
      try {
        await g(['-c', 'alias.ask=!printf \'protocol=https\\nhost=example.invalid\\n\\n\' | git credential fill', 'ask']);
        return 'a credential was answered';
      } catch (e) { return String(e.stderr ?? e.message); } finally { g.dispose(); }
    })();
    ck('every git environment the library builds refuses to prompt or read the caller\'s configuration — '
       + 'GIT_TERMINAL_PROMPT=0, GIT_ASKPASS=/bin/false, GIT_CONFIG_NOSYSTEM=1, an empty scratch global configuration '
       + `and no SSH_ASKPASS, over a caller that sets each otherwise (${envCalls.length} invocation(s)); real git asked for `
       + `a credential through pinnedGit answers none ('${credential.trim().split('\n').join(' / ')}')`,
       envCalls.length > 0 && envCalls.every((c) => c.env.GIT_TERMINAL_PROMPT === '0' && c.env.GIT_ASKPASS === '/bin/false'
         && c.env.GIT_CONFIG_NOSYSTEM === '1' && !('SSH_ASKPASS' in c.env) && c.globalConfig === ''
         && c.env.GIT_CONFIG_GLOBAL.startsWith(`${c.env.HOME}/`))
       && JSON.stringify(GIT_NO_PROMPT_ENV) === JSON.stringify({ GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false', GIT_CONFIG_NOSYSTEM: '1' })
       && /terminal prompts disabled/.test(credential) && /'\/bin\/false'/.test(credential) && !/\/home\/u\//.test(credential));
    // The same for the git this suite runs on the host itself (`hostGitEnv`).
    const hostCredential = (() => {
      try {
        execFileSync('git', ['credential', 'fill'], { input: 'protocol=https\nhost=example.invalid\n\n', timeout: 30_000,
          env: hostGitEnv({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: gitCache }), stdio: ['pipe', 'pipe', 'pipe'] });
        return 'a credential was answered';
      } catch (e) { return String(e.stderr ?? e.message); }
    })();
    const hostEnv = hostGitEnv({ PATH: '/x' });
    ck('every git this suite runs on the host has the same settings (hostGitEnv: GIT_TERMINAL_PROMPT=0, '
       + 'GIT_ASKPASS=/bin/false, GIT_CONFIG_NOSYSTEM=1, GIT_CONFIG_GLOBAL=/dev/null, no SSH_ASKPASS), and real git '
       + `under it asked for a credential answers none ('${hostCredential.trim().split('\n').join(' / ')}')`,
       hostEnv.GIT_TERMINAL_PROMPT === '0' && hostEnv.GIT_ASKPASS === '/bin/false' && hostEnv.GIT_CONFIG_NOSYSTEM === '1'
       && hostEnv.GIT_CONFIG_GLOBAL === '/dev/null' && !('SSH_ASKPASS' in hostEnv)
       && /terminal prompts disabled/.test(hostCredential) && /'\/bin\/false'/.test(hostCredential));
    // git's file transport is refused for the module's own git, by its own transport check.
    const fileBare = join(gitCache, 'file-remote.git');
    const g2 = pinnedGit({});
    await g2(['init', '-q', '--bare', fileBare]);
    const fileRemote = await g2(['ls-remote', `file://${fileBare}`]).then(() => 'read', (e) => String(e.stderr ?? e.message));
    const fileAllowed = await g2(['-c', 'protocol.file.allow=always', 'ls-remote', `file://${fileBare}`])
      .then(() => 'read', (e) => String(e.stderr ?? e.message));
    g2.dispose();
    ck(`every git invocation carries protocol.allow=never, protocol.file.allow=never and only https allowed, and `
       + `real git refuses a file:// remote under them — '${fileRemote.trim().split('\n').pop()}'; CONTROL: the same `
       + `git with the file transport re-allowed on its command line reads it (${fileAllowed === 'read' ? 'read' : fileAllowed.trim()})`,
       GIT_SAFE_ARGS.includes('protocol.allow=never') && GIT_SAFE_ARGS.includes('protocol.file.allow=never')
       && GIT_SAFE_ARGS.filter((x) => /^protocol\.[a-z]+\.allow=always$/.test(x)).join() === 'protocol.https.allow=always'
       && /transport 'file' not allowed/.test(fileRemote) && fileAllowed === 'read');
    // The bare cache's own configuration is rewritten before git reads it, so a setting planted
    // there (a trust store, a URL rewrite) and an alternates file are gone.
    const planted = join(gitCache, 'git', 'o__r.git');
    writeFileSync(join(planted, 'config'), '[http]\n\tsslCAInfo = /home/u/caller.pem\n[url "https://example.com/"]\n\tinsteadOf = https://github.com/\n');
    mkdirSync(join(planted, 'objects', 'info'), { recursive: true });
    writeFileSync(join(planted, 'objects', 'info', 'alternates'), '/home/u/objs\n');
    await gitTree({ owner: 'o', repo: 'r', revision: 'v1', path: 'p', cacheDir: gitCache, runImpl: fakeGit('2.54.0'),
                    resolve: async () => [{ address: '140.82.112.3', family: 4 }] });
    ck('a bare cache whose config was edited (a CA file, a URL rewrite) and given an alternates file is '
       + 'rewritten to the configuration this module writes, and the alternates file removed, before git runs',
       readFileSync(join(planted, 'config'), 'utf8') === BARE_CONFIG
       && !existsSync(join(planted, 'objects', 'info', 'alternates')));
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

  // ── The egress proxy itself, over real sockets ─────────────────────────────────────
  // Each arm drives `startEgressProxy` with a raw client on its UNIX socket (`connectRaw`, or
  // the fetch child's `openTunnel`), and a plain TCP listener on the host's loopback stands for
  // the origin, so what the proxy forwards and to where is observed, not inferred. The seams
  // are the production defaults except where an arm names one: the address rule is narrowed to
  // accept 127.0.0.1 (`onlyLoop`) so the listener can stand for a public address, and the
  // upstream port is the listener's. The allow-list and port 443 are always the production
  // ones (`EGRESS_HOSTS`).
  {
    // A parent for the socket directory that this arm opens up to others: short, so what is
    // refused there is the permission and not the length, and fresh (`mkdtemp`, under /tmp).
    const openBase = mkdtempSync(join(realpathSync('/tmp'), 'sui-egress-open-'));
    const origin = { conns: 0, got: [], mode: 'echo', size: 0 };
    const originSrv = createNetServer((sock) => {
      origin.conns++;
      const mine = [];
      origin.got.push(mine);
      sock.on('error', () => {});
      sock.on('data', (c) => {
        mine.push(c);
        if (origin.mode === 'echo') sock.write(c);
        if (origin.mode === 'flood') sock.end(Buffer.alloc(origin.size, 0x41));
      });
    });
    await new Promise((ok) => originSrv.listen(0, '127.0.0.1', ok));
    const oPort = originSrv.address().port;
    const loop = async () => [{ address: '127.0.0.1', family: 4 }];
    const onlyLoop = (a) => a === '127.0.0.1';
    const proxyAt = (opts = {}) => startEgressProxy({ upstreamPort: oPort, log: () => {}, ...opts });
    // A raw CONNECT: the request head (and any bytes after it) written as given, everything the
    // proxy sends back collected until it closes, or until `ms` passes.
    const connectRaw = (px, head, { after = '', ms = 1500 } = {}) => new Promise((ok) => {
      const c = netConnect(px.socketPath);
      const chunks = [];
      const t0 = Date.now();
      const done = () => { clearTimeout(timer); c.destroy(); ok({ text: Buffer.concat(chunks).toString('latin1'), ms: Date.now() - t0 }); };
      const timer = setTimeout(done, ms);
      c.on('data', (x) => chunks.push(x));
      c.on('close', done);
      c.on('error', done);
      c.on('connect', () => c.write(`${head}\r\n\r\n${after}`));
    });
    try {
      // The production defaults: the socket's directory is the proxy's own, made fresh under the
      // temporary directory (or /tmp, when the path would not fit there) and removed by close().
      const px0 = await proxyAt();
      const st = lstatSync(px0.dir);
      const sockSt = lstatSync(px0.socketPath);
      const bases = defaultSocketBases().map((b) => realpathSync(b));
      await px0.close();
      const removed = !existsSync(px0.dir);
      // A parent others can write to without the sticky bit is refused (they could rename the
      // directory and put their own in its place), and nothing is left in it; CONTROL: the same
      // parent at 0700 is used.
      chmodSync(openBase, 0o777);
      const openRefused = await startEgressProxy({ socketBases: [openBase], log: () => {} })
        .then(async (p) => { await p.close(); return 'accepted'; }, (e) => e.message);
      const openLeft = readdirSync(openBase).length;
      chmodSync(openBase, 0o700);
      const pxClosed = await startEgressProxy({ socketBases: [openBase], log: () => {} });
      const closedUsed = dirname(pxClosed.dir) === realpathSync(openBase);
      await pxClosed.close();
      ck(`the proxy listens on a UNIX socket only, \`egress.sock\` in a fresh directory of its own (${px0.socketPath}, `
         + `${Buffer.byteLength(px0.socketPath)} bytes, within ${MAX_SOCKET_PATH}: dir 0700 and this user's, socket 0600) `
         + 'under the temporary directory or /tmp, never a TCP port, and close() removes that directory; it refuses to make '
         + `it in a parent others can write to without the sticky bit (0777: '${openRefused}'); CONTROL: the same parent `
         + 'at 0700 is used',
         sockSt.isSocket() && st.isDirectory() && !st.isSymbolicLink() && st.uid === process.getuid()
         && (st.mode & 0o777) === 0o700 && (sockSt.mode & 0o777) === 0o600
         && px0.socketPath === join(px0.dir, 'egress.sock') && /^egress-[A-Za-z0-9]{6}$/.test(basename(px0.dir))
         && bases.includes(dirname(px0.dir)) && Buffer.byteLength(px0.socketPath) <= MAX_SOCKET_PATH && MAX_SOCKET_PATH === 103
         && removed && /without the sticky bit/.test(openRefused) && openLeft === 0 && closedUsed);

      // Cleanup must never hide the error that started it. Three starts that fail, or stop,
      // AFTER the socket directory is made. These arms need a non-root uid: root ignores the
      // permission bits, so nothing would fail.
      //
      // First, an umask that masks every permission bit: `mkdtemp` makes the directory 0000 and
      // listening in it fails (EACCES). The caller must see that listen failure, and the
      // (empty) directory must still be removed.
      const umaskBase = mkdtempSync(join(realpathSync('/tmp'), 'sui-egress-umask-'));
      const umaskLog = [];
      const umask0 = process.umask(0o777);
      let umaskErr;
      try {
        umaskErr = await startEgressProxy({ socketBases: [umaskBase], log: (l) => umaskLog.push(l) })
          .then(async (p) => { await p.close(); return 'accepted'; }, (e) => e);
      } finally {
        process.umask(umask0);
      }
      const umaskLeft = readdirSync(umaskBase);
      ck(`under umask 0777 a start that fails after its directory is made rejects with the ORIGINAL error (${
        umaskErr?.syscall ?? '-'} ${umaskErr?.code ?? umaskErr}: '${umaskErr?.message ?? umaskErr}'), not the cleanup's, `
         + `and the directory is still removed (${umaskLeft.length} left, ${umaskLog.length} cleanup line(s) logged)`,
         process.getuid() !== 0 && umaskErr instanceof Error && umaskErr.syscall === 'listen' && umaskErr.code === 'EACCES'
         && umaskErr.cleanupError === undefined && umaskLeft.length === 0 && umaskLog.length === 0);

      // Then a start that fails once the socket exists in a directory left 0000 (the selftest's
      // `afterListen` hook closes the directory and throws): it cannot be emptied until it is
      // opened back up. The caller must see the hook's error, with the directory removed.
      const forced = new Error('forced failure after listen');
      let hookDir = null;
      const afterErr = await startEgressProxy({ socketBases: [umaskBase], log: (l) => umaskLog.push(l),
        afterListen: ({ dir }) => { hookDir = dir; chmodSync(dir, 0o000); throw forced; } })
        .then(async (p) => { await p.close(); return 'accepted'; }, (e) => e);
      const afterLeft = readdirSync(umaskBase);
      ck(`a start that fails after listening, its socket directory left 0000, rejects with the ORIGINAL error ('${
        afterErr?.message ?? afterErr}'), not the cleanup's, and the directory is still removed (${afterLeft.length} left)`,
         afterErr === forced && afterErr.cleanupError === undefined && hookDir !== null && !existsSync(hookDir)
         && afterLeft.length === 0 && umaskLog.length === 0);

      // And close() of a running proxy whose directory was made 0500 meanwhile: the socket in
      // it cannot be unlinked until the directory is opened back up. close() must resolve (an
      // error thrown from the server's close callback would end the whole process) and the
      // directory must be removed.
      const pxShut = await startEgressProxy({ socketBases: [umaskBase], log: (l) => umaskLog.push(l) });
      chmodSync(pxShut.dir, 0o500);
      const shut = await pxShut.close().then(() => 'resolved', (e) => `rejected: ${e.message}`);
      const shutLeft = readdirSync(umaskBase);
      ck(`close() of a proxy whose socket directory was made 0500 while it ran ${shut} and removes the directory `
         + `(${shutLeft.length} left, ${umaskLog.length} cleanup line(s) logged)`,
         shut === 'resolved' && !existsSync(pxShut.dir) && shutLeft.length === 0 && umaskLog.length === 0);
      for (const d of readdirSync(umaskBase)) { try { chmodSync(join(umaskBase, d), 0o700); } catch { /* reported above */ } }
      rmSync(umaskBase, { recursive: true, force: true });

      let lookups = 0;
      const counting = async () => { lookups++; return loop(); };
      const pxList = await proxyAt({ resolve: counting, addressAllowed: onlyLoop });
      const offList = await connectRaw(pxList, 'CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443');
      const ipHost = await connectRaw(pxList, 'CONNECT 127.0.0.1:443 HTTP/1.1');
      ck('the proxy refuses a host off the allow-list (evil.example) and an address literal (127.0.0.1), with 403, the '
         + `reason and a log record, and never resolves or connects — '${offList.text.split('\r\n')[1]}'`,
         /^HTTP\/1\.1 403 /.test(offList.text) && /x-egress-refusal: host 'evil\.example' is not on the allow-list/.test(offList.text)
         && /^HTTP\/1\.1 403 /.test(ipHost.text) && lookups === 0 && origin.conns === 0
         && pxList.refusals.length === 2 && pxList.refusals[0].authority === 'evil.example:443');
      const onList = await connectRaw(pxList, 'CONNECT github.com:443 HTTP/1.1', { after: 'ping' });
      ck(`CONTROL: an allow-listed host on 443 is tunnelled to the address checked (200, the origin echoes '${
        onList.text.split('\r\n\r\n')[1] ?? ''}')`,
         /^HTTP\/1\.1 200 /.test(onList.text) && onList.text.endsWith('ping') && lookups === 1 && origin.conns === 1
         && EGRESS_HOSTS.join() === 'raw.githubusercontent.com,mainnet.mvr.mystenlabs.com,github.com');
      const badPort = await connectRaw(pxList, 'CONNECT github.com:22 HTTP/1.1');
      const notConnect = await connectRaw(pxList, 'GET http://github.com/ HTTP/1.1\r\nHost: github.com');
      ck('the proxy refuses a port that is not 443 and a request that is not CONNECT (a plain GET), connecting nowhere',
         /^HTTP\/1\.1 403 .*\r\nx-egress-refusal: port 22 is not 443/s.test(badPort.text)
         && /^HTTP\/1\.1 403 .*not a CONNECT/s.test(notConnect.text) && origin.conns === 1);
      await pxList.close();

      // Every special-purpose range, as the only answer, under the production address rule.
      const SPECIAL = ['127.0.0.1', '10.1.2.3', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
                       '192.0.2.7', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', 'ff02::1'];
      const pxProd = await proxyAt({ resolve: async () => [{ address: SPECIAL[pxProd.refusals.length], family: 0 }] });
      const specials = [];
      for (const a of SPECIAL) specials.push([a, (await connectRaw(pxProd, 'CONNECT raw.githubusercontent.com:443 HTTP/1.1')).text]);
      await pxProd.close();
      ck(`under the production rule the proxy refuses every special-purpose answer (${SPECIAL.join(', ')}: loopback, `
         + 'RFC 1918, the metadata address, link-local, CGN, this-network, documentation, ULA, IPv4-mapped, NAT64, multicast), '
         + 'each 403 non-public, and connects to none',
         specials.every(([, t]) => /^HTTP\/1\.1 403 .*non-public/s.test(t)) && pxProd.tunnels.length === 0
         && pxProd.refusals.length === SPECIAL.length && origin.conns === 1);

      // Rebinding: the first answer passes the rule and every later one is private. The proxy
      // asks once and connects to that first answer; and an answer with a private address
      // beside an allowed one is refused whole.
      const rbProxy = rebinding([{ address: '127.0.0.1', family: 4 }], [{ address: '10.0.0.7', family: 4 }]);
      const pxRb = await proxyAt({ resolve: rbProxy, addressAllowed: onlyLoop });
      const rbGot = await connectRaw(pxRb, 'CONNECT github.com:443 HTTP/1.1', { after: 'ping' });
      const pxMixed = await proxyAt({ resolve: async () => [{ address: '127.0.0.1', family: 4 }, { address: '169.254.169.254', family: 4 }],
                                      addressAllowed: onlyLoop });
      const mixed = await connectRaw(pxMixed, 'CONNECT github.com:443 HTTP/1.1');
      ck(`a rebinding resolver (allowed, then 10.0.0.7) is asked ONCE by the proxy, which connects to the address it checked `
         + `(${rbProxy.calls} lookup(s), tunnel to ${pxRb.tunnels.map((x) => x.address)}); an answer holding 169.254.169.254 `
         + 'beside an allowed address is refused whole',
         rbProxy.calls === 1 && /^HTTP\/1\.1 200 /.test(rbGot.text) && rbGot.text.endsWith('ping')
         && pxRb.tunnels.length === 1 && pxRb.tunnels[0].address === '127.0.0.1'
         && /^HTTP\/1\.1 403 .*non-public/s.test(mixed.text) && pxMixed.tunnels.length === 0);
      await pxRb.close();
      await pxMixed.close();

      // No credential is forwarded: the CONNECT request's headers stay with the proxy, and the
      // origin receives exactly the bytes the client sent through the tunnel.
      const pxCred = await proxyAt({ resolve: loop, addressAllowed: onlyLoop });
      const before = origin.got.length;
      await connectRaw(pxCred, 'CONNECT github.com:443 HTTP/1.1\r\nProxy-Authorization: Basic dXNlcjpzZWNyZXQ=\r\n'
        + 'Authorization: Bearer token-1', { after: 'ping' });
      const seenByOrigin = Buffer.concat(origin.got[before] ?? []).toString('latin1');
      ck(`the CONNECT request's headers, a Proxy-Authorization and an Authorization among them, are not forwarded: the `
         + `origin received exactly the tunnelled bytes ('${seenByOrigin}')`,
         origin.got.length === before + 1 && seenByOrigin === 'ping');
      await pxCred.close();

      // The byte cap, on the tunnelled bytes of both directions together.
      const pxCap = await proxyAt({ resolve: loop, addressAllowed: onlyLoop, maxTunnelBytes: 1000 });
      origin.mode = 'flood'; origin.size = 5000;
      const flood = await connectRaw(pxCap, 'CONNECT github.com:443 HTTP/1.1', { after: 'x' });
      origin.size = 900;
      const under = await connectRaw(pxCap, 'CONNECT github.com:443 HTTP/1.1', { after: 'x' });
      origin.mode = 'echo';
      const body = (r) => r.text.split('\r\n\r\n').slice(1).join('\r\n\r\n');
      ck(`the proxy cuts a tunnel off when its bytes pass the cap (1000; the origin sent 5000, the client got ${
        body(flood).length}), and logs the cut`,
         body(flood).length < 1000 && pxCap.cuts.length === 1 && /byte cap/.test(pxCap.cuts[0].reason));
      ck(`CONTROL: a transfer under the cap (900 bytes) is tunnelled whole (${body(under).length}) and not cut`,
         body(under).length === 900 && pxCap.cuts.length === 1);
      await pxCap.close();

      // The time cap, from the moment the connection was accepted.
      const pxSlow = await proxyAt({ resolve: loop, addressAllowed: onlyLoop, tunnelTimeoutMs: 300 });
      origin.mode = 'silent';
      const idle = await connectRaw(pxSlow, 'CONNECT github.com:443 HTTP/1.1', { after: 'x', ms: 3000 });
      const mute = await new Promise((ok) => {
        const c = netConnect(pxSlow.socketPath);
        const t0 = Date.now();
        let text = '';
        c.on('data', (x) => { text += x; });
        c.on('close', () => ok({ text, ms: Date.now() - t0 }));
        setTimeout(() => c.destroy(), 3000);
      });
      origin.mode = 'echo';
      ck(`the proxy cuts a tunnel off at its time cap (300 ms: closed after ${idle.ms} ms) and refuses a client that sends `
         + `no CONNECT before it (${mute.ms} ms, '${mute.text.split('\r\n')[0]}'), logging both`,
         /^HTTP\/1\.1 200 /.test(idle.text) && idle.ms >= 250 && idle.ms < 2500 && mute.ms >= 250 && mute.ms < 2500
         && /^HTTP\/1\.1 403 /.test(mute.text) && pxSlow.cuts.some((x) => /time cap/.test(x.reason))
         && pxSlow.refusals.some((x) => /no CONNECT request before the deadline/.test(x.reason)));
      const pxFast = await proxyAt({ resolve: loop, addressAllowed: onlyLoop, tunnelTimeoutMs: 5000 });
      const quick = await openTunnel(pxFast.socketPath, 'github.com');
      const echoed = await new Promise((ok) => { quick.once('data', (x) => ok(String(x))); quick.write('pong'); });
      quick.destroy();
      ck(`CONTROL: under a longer cap the same exchange completes through the fetch child's own tunnel client ('${echoed}') and is not cut`,
         echoed === 'pong' && pxFast.cuts.length === 0);
      await pxFast.close();
      await pxSlow.close();

      // Fail closed: wherever the sandbox cannot be made, `fetchLimited` through an egress session
      // is refused before any proxy starts or any connection is made — never fetched directly.
      const fetchVia = (sandbox) => {
        const eg = openEgress({ proxy: NO_PROXY_MAY_START, sandbox });
        return fetchLimited(raw, { resolve: publicDns, transport: eg.transport })
          .then(() => ({ message: 'fetched', eg }), (e) => ({ message: e.message, eg }));
      };
      const conns0 = origin.conns;
      const closed = await Promise.all([
        fetchVia({ platform: 'darwin' }),
        fetchVia({ platform: 'linux', bwrap: null }),
        fetchVia({ platform: 'linux', bwrap: 'bwrap' }),
        fetchVia({ platform: 'linux', bwrap: '/bin/sh', node: '/bin/sh', closureOf: () => ({ refusal: "'/bin/sh' is not in the Nix store" }) }),
        fetchVia({ platform: 'linux', bwrap: '/bin/sh', closureOf: () => ({ closure: [], executable: '/x' }),
                   probe: async () => 'setting up uid map: Permission denied' }),
      ]);
      ck('fail closed: with no Linux, no bubblewrap named, bubblewrap by a relative name, a node outside the Nix store, or '
         + 'namespaces bubblewrap cannot make, the fetch is REFUSED with the reason and no proxy or connection is made — '
         + JSON.stringify(closed.map((c) => c.message.replace(/^fetch refused: the fetch clients cannot be sandboxed/, '…'))),
         closed.every((c) => /^fetch refused: the fetch clients cannot be sandboxed/.test(c.message) && c.eg.proxy() === null)
         && /on darwin/.test(closed[0].message) && /not named/.test(closed[1].message)
         && /not an absolute path/.test(closed[2].message) && /not in the Nix store/.test(closed[3].message)
         && /could not make the namespaces.*Permission denied/.test(closed[4].message) && origin.conns === conns0);
    } finally {
      await new Promise((ok) => originSrv.close(ok));
      rmSync(openBase, { recursive: true, force: true });
    }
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

  // The environment a sandboxed command is given: bubblewrap clears its own (`--clearenv`)
  // and sets each variable with `--setenv NAME VALUE`, so that is where it is read from.
  const envOf = (args) => {
    const env = {};
    const end = args.indexOf('--');
    for (let i = 0; i < (end < 0 ? args.length : end); i++) if (args[i] === '--setenv') { env[args[i + 1]] = args[i + 2]; i += 2; }
    return env;
  };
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
      calls.push({ file, args, dir, env: envOf(args), depToml: existsSync(dep) ? readFileSync(dep, 'utf8') : null });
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
  // The cache is filled through the production path, `fetchIntoCache` (gitTree with its tree
  // proof, then fetchPackageFiles), over a STUB git and a STUB transport that serve two small
  // repositories built here as real git objects (`fakeRepo`): blobs, trees and a commit whose
  // ids are their SHA-1s, so the proof the cache keeps is checked exactly as a real one is.
  // The stubs are justified because the suite is offline; what they serve is git's own object
  // format. The framework revision is the test repository's commit (`SYS`), because the
  // pinned framework commit's objects cannot be made here. The compiler is a stub that records
  // its argv, its environment (bubblewrap's `--setenv` pairs), the git configuration it was
  // pointed at and every manifest in the build directory when it is started.
  const fakeRepo = (files, salt = '') => {
    const objects = new Map();
    const treeIds = new Map();
    const put = (type, raw) => { const id = gitObjectId(type, raw); objects.set(id, { type, raw }); return id; };
    const build = (prefix) => {
      const names = new Map();
      for (const [p, text] of Object.entries(files)) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const slash = rest.indexOf('/');
        if (slash < 0) names.set(rest, { mode: '100644', id: put('blob', Buffer.from(text)) });
        else if (!names.has(rest.slice(0, slash))) {
          names.set(rest.slice(0, slash), { mode: '40000', id: build(`${prefix}${rest.slice(0, slash)}/`) });
        }
      }
      const raw = Buffer.concat([...names].sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([n, e]) => Buffer.concat([Buffer.from(`${e.mode} ${n}\0`), Buffer.from(e.id, 'hex')])));
      const id = put('tree', raw);
      treeIds.set(prefix.replace(/\/$/, ''), id);
      return id;
    };
    const root = build('');
    const commit = put('commit', Buffer.from(`tree ${root}\nauthor t <t@example.com> 0 +0000\n`
      + `committer t <t@example.com> 0 +0000\n\nfixture${salt}\n`));
    return { files, objects, commit, root, treeAt: (dir) => treeIds.get(dir) };
  };
  const repos = new Map(); // commit -> fakeRepo
  const allObjects = () => new Map([...repos.values()].flatMap((r) => [...r.objects]));
  const tags = new Map(); // `owner/repo@tag` -> commit
  const repoGit = async (args, opts = {}) => {
    let k = 0;
    while (args[k] === '-c' || args[k] === '-C') k += 2;
    const verb = args[k];
    const rest = args.slice(k + 1);
    const objs = allObjects();
    const bad = () => { throw Object.assign(new Error('missing'), { stderr: '' }); };
    if (verb === '--version') return { stdout: 'git version 2.54.0\n' };
    if (verb === 'init' || verb === 'fetch') return { stdout: '' };
    if (verb === 'ls-remote') {
      const url = rest[0].replace('https://github.com/', '');
      const t = /^refs\/tags\/(.*)$/.exec(rest[1])[1];
      const c = tags.get(`${url}@${t}`);
      return { stdout: c ? `${c}\trefs/tags/${t}\n` : '' };
    }
    if (verb === 'cat-file' && rest[0] === '-e') return repos.has(rest[1].replace('^{commit}', '')) ? { stdout: '' } : bad();
    if (verb === 'cat-file' && rest[0] === '-t') return objs.has(rest[1]) ? { stdout: `${objs.get(rest[1]).type}\n` } : bad();
    if (verb === 'cat-file') {
      const o = objs.get(rest[1]);
      if (o === undefined || o.type !== rest[0]) bad();
      return { stdout: opts.encoding === 'buffer' ? o.raw : o.raw.toString('latin1') };
    }
    const repoOf = (c) => repos.get(c) ?? bad();
    if (verb === 'rev-parse') {
      const [c, sub] = rest[0].endsWith('^{tree}') ? [rest[0].slice(0, -7), ''] : rest[0].split(':');
      return { stdout: `${repoOf(c).treeAt(sub)}\n` };
    }
    if (verb === 'ls-tree') {
      const recursive = rest.includes('-r');
      const c = rest.find((x) => /^[0-9a-f]{40}$/.test(x));
      const r = repoOf(c);
      const prefix = rest.includes('--') ? (rest[rest.indexOf('--') + 1] ?? '') : '';
      const rows = Object.entries(r.files)
        .filter(([p]) => (recursive ? p.startsWith(prefix) : !p.includes('/')))
        .map(([p, t]) => `100644 blob ${gitBlobId(Buffer.from(t))}\t${p}`);
      return { stdout: `${rows.join('\0')}\0` };
    }
    return { stdout: '' };
  };
  const publicDns = async () => [{ address: '185.199.108.133', family: 4 }];
  // raw.githubusercontent.com/<owner>/<repo>/<commit>/<path>, served from the repository's files.
  const serveRepos = (alter = (p, t) => t) => async (u) => {
    const m = /^\/[^/]+\/[^/]+\/([0-9a-f]{40})\/(.*)$/.exec(u.pathname);
    const r = m && repos.get(m[1]);
    const p = m && decodeURIComponent(m[2]);
    return r && Object.hasOwn(r.files, p) ? new Response(alter(p, r.files[p])) : new Response('', { status: 404 });
  };

  const C_LIB_FILES = { 'Move.toml': '[package]\nname = "Lib"\n\n[dependencies]\n\n[addresses]\nlib = "0x5"\n',
                        'sources/lib.move': 'module lib::lib;\n', 'tests/lib_tests.move': 'module lib::t;\n' };
  const libRepo = fakeRepo(C_LIB_FILES);
  repos.set(libRepo.commit, libRepo);
  const C_LIB = libRepo.commit;
  tags.set('acme/lib@v1.0.0', C_LIB);
  const STD = 'crates/sui-framework/packages/move-stdlib';
  const FW = 'crates/sui-framework/packages/sui-framework';
  const suiRepo = fakeRepo({
    [`${STD}/Move.toml`]: '[package]\nname = "MoveStdlib"\n\n[addresses]\nstd = "0x1"\n',
    [`${STD}/sources/vector.move`]: 'module std::vector;\n',
    [`${STD}/sources/nested/option.move`]: 'module std::option;\n',
    [`${FW}/Move.toml`]: '[package]\nname = "Sui"\n\n[dependencies]\nMoveStdlib = { local = "../move-stdlib" }\n\n[addresses]\nsui = "0x2"\n',
    [`${FW}/sources/object.move`]: 'module sui::object;\n',
  });
  repos.set(suiRepo.commit, suiRepo);
  const SYS = { ...SYSTEM_DEPENDENCIES, revision: suiRepo.commit };
  const LIB_BINDING = () => new Map([['https://github.com/acme/lib@v1.0.0', C_LIB]]);
  const fillCache = async (dir, { lib = true, stdlib = true } = {}) => {
    const c = dependencyCache(dir);
    const gitCacheDir = mkdtempSync(join(scratch, 'bare-'));
    const put = (repository, commit, subdir) => fetchIntoCache({ cache: c, repository, commit, subdir, gitCacheDir,
      runImpl: repoGit, resolve: publicDns, transport: serveRepos() });
    const stored = [];
    if (lib) stored.push(await put('https://github.com/acme/lib', C_LIB, ''));
    if (stdlib) stored.push(await put(SYS.repository, SYS.revision, STD));
    stored.push(await put(SYS.repository, SYS.revision, FW));
    if (!stored.every(Boolean)) throw new Error('the fixture cache was not filled');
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
    const runImpl = async (file, args) => {
      const dir = args[args.indexOf('--path') + 1];
      const work = join(dir, '..', '..', '..');
      const env = envOf(args);
      calls.push({ file, args, env, gitconfig: readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8'),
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
  const offline = async ({ bundle = appBundle(), cacheDir, compilerVersion = SYS.compiler, fetchDependency,
                           bindings = LIB_BINDING(), resolveRevision } = {}) => {
    const st = offlineStub();
    // A throw is reported as a red arm by the arms below, not as a crash of the suite.
    const v = await verifyBundle({ bundle, chainModules: std25, sui: '/nonexistent/sui', scratch,
                                   runImpl: st.runImpl, depCache: cacheDir, compilerVersion, systemDependencies: SYS,
                                   bindings, ...(resolveRevision ? { resolveRevision } : {}),
                                   ...(fetchDependency ? { fetchDependency } : {}) })
      .catch((e) => ({ outcome: 'threw', build: { ran: 'threw', reason: e.message }, dependencies: {} }));
    return { v, calls: st.calls };
  };
  const refusedBefore = (r) => r.calls.length === 0 && r.v.build.ran === false && r.v.outcome === 'build-failed';
  // The reason a build was refused, or what happened instead (so a label never throws).
  const why = (r) => String(r.v.build?.reason ?? `the compiler was started ${r.calls.length} time(s)`);
  const refusal = (r) => why(r).split('refused: ').pop();

  const fullDir = mkdtempSync(join(scratch, 'deps-full-'));
  await fillCache(fullDir);
  const full = await offline({ cacheDir: fullDir });
  const c0 = full.calls[0];
  const rootStaged = c0?.manifests['tree/packages/app/Move.toml'] ?? '';
  const res = full.v.dependencies?.resolved ?? [];
  const byNode = (sub) => res.find((r) => r.subdir === sub);
  ck('CONTROL: a fully cached graph is staged offline and the compiler is started once: the git '
     + 'dependency is a `local` path (override kept), the framework the compiler would add is '
     + 'named by local paths, no staged manifest names `git =`, and the resolved set records '
     + `repository, revision, commit, subdir, the proved tree id and the tag's binding — ${res.length} node(s)`,
     full.calls.length === 1 && full.v.outcome === 'verified'
     && rootStaged.includes(`Lib = { local = "../../../deps/acme__lib/${C_LIB}", override = true }`)
     && rootStaged.includes(`Sui = { local = "../../../deps/MystenLabs__sui/${SYS.revision}/${FW}" }`)
     && rootStaged.includes(`MoveStdlib = { local = "../../../deps/MystenLabs__sui/${SYS.revision}/${STD}" }`)
     && Object.values(c0.manifests).every((t) => !/\bgit\s*=/.test(t))
     && res.length === 3
     && byNode('')?.repository === 'https://github.com/acme/lib' && byNode('').revision === 'v1.0.0'
     && byNode('').commit === C_LIB && byNode('').treeId === libRepo.root && byNode('').binding === 'committed record'
     && byNode(STD)?.commit === SYS.revision && byNode(STD).treeId === suiRepo.treeAt(STD) && byNode(STD).files === 3
     && byNode(STD).via.some((x) => /MoveStdlib \(local\)/.test(x))
     && byNode(STD).via.some((x) => /MoveStdlib \(implicit\)/.test(x)));
  const allowedKeys = new Set(['PATH', 'HOME', 'MOVE_HOME', 'TMPDIR', 'GIT_TERMINAL_PROMPT', 'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_GLOBAL', 'GIT_ALLOW_PROTOCOL', 'http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY',
    'ALL_PROXY', 'no_proxy', 'NO_PROXY']);
  ck('the compiler\'s environment is set in full and forbids every git transport: GIT_ALLOW_PROTOCOL '
     + 'empty, a global git configuration in its scratch HOME with protocol.allow=never and no exception, '
     + 'no system configuration, every proxy variable at a port nothing listens on, PATH the compiler\'s '
     + `own directory, TMPDIR the sandbox's /tmp, and no variable of the caller's — ${Object.keys(c0?.env ?? {}).length} variable(s)`,
     c0 !== undefined && c0.env.GIT_ALLOW_PROTOCOL === '' && c0.env.GIT_CONFIG_NOSYSTEM === '1'
     && c0.env.GIT_CONFIG_GLOBAL === join(c0.env.HOME, '.gitconfig')
     && c0.gitconfig === '[protocol]\n\tallow = never\n[credential]\n\thelper =\n'
     && ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']
       .every((k) => c0.env[k] === NO_ROUTE_PROXY) && c0.env.NO_PROXY === ''
     && c0.env.PATH === '/nonexistent' && c0.env.TMPDIR === '/tmp'
     && Object.keys(c0.env).every((k) => allowedKeys.has(k))
     && JSON.stringify(full.v.build.network) === JSON.stringify({ ...COMPILER_NETWORK, isolation: 'bwrap' }));
  // Real git under exactly that environment: an https remote and a file remote are both refused
  // by git's own transport check, before any connection.
  const gitHome = mkdtempSync(join(scratch, 'git-home-'));
  const gitEnvOffline = hostGitEnv({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: gitHome, ...compilerNetworkEnv(gitHome) });
  const realGit = (args, env = gitEnvOffline) => new Promise((ok) => execFileCb('git', args, { env, timeout: 30_000 },
    (err, stdout, stderr) => ok({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) })));
  const https = await realGit(['ls-remote', 'https://github.com/MystenLabs/sui.git']);
  const bare = join(gitHome, 'local.git');
  await new Promise((ok) => execFileCb('git', ['init', '-q', '--bare', bare], { env: gitEnvOffline }, ok));
  const fileT = await realGit(['ls-remote', `file://${bare}`]);
  const plainT = await realGit(['ls-remote', bare]);
  ck(`real git in the compiler's environment refuses an https remote (exit ${https.code}, `
     + `'${https.stderr.trim().split('\n').pop()}'), a file:// remote and a plain path, each before connecting`,
     https.code !== 0 && /transport 'https' not allowed/.test(https.stderr)
     && fileT.code !== 0 && /transport 'file' not allowed/.test(fileT.stderr)
     && plainT.code !== 0 && /transport 'file' not allowed/.test(plainT.stderr));
  const { GIT_ALLOW_PROTOCOL: _drop, ...noAllowList } = gitEnvOffline;
  writeFileSync(join(gitHome, 'open.gitconfig'), '[protocol]\n\tallow = always\n');
  const openFile = await realGit(['ls-remote', `file://${bare}`], { ...noAllowList, GIT_CONFIG_GLOBAL: join(gitHome, 'open.gitconfig') });
  ck(`CONTROL: the same git, with the transport settings removed, reads that file:// remote — exit ${openFile.code}`,
     openFile.code === 0 && openFile.stderr === '');

  const noLibDir = mkdtempSync(join(scratch, 'deps-nolib-'));
  await fillCache(noLibDir, { lib: false });
  const noLib = await offline({ cacheDir: noLibDir });
  ck('a git dependency missing from the cache is refused before any compile: the compiler is never '
     + `started and the missing dependency is named — ${noLib.v.build.reason}`,
     refusedBefore(noLib) && noLib.v.dependencies.missing.length === 1
     && noLib.v.dependencies.missing[0].repository === 'https://github.com/acme/lib'
     && noLib.v.dependencies.missing[0].revision === 'v1.0.0'
     && /not in the cache: https:\/\/github\.com\/acme\/lib@v1\.0\.0:\./.test(noLib.v.build.reason));
  const noStdDir = mkdtempSync(join(scratch, 'deps-nostd-'));
  await fillCache(noStdDir, { stdlib: false });
  const noStd = await verifyBundle({ bundle: memBundle('p', { 'Move.toml':
      '[package]\nname = "App"\nimplicit-dependencies = false\n\n[dependencies]\n'
      + `Sui = { git = "https://github.com/MystenLabs/sui.git", rev = "${SYS.revision}", subdir = "${FW}" }\n` }),
    chainModules: std25, sui: '/nonexistent/sui', scratch, runImpl: offlineStub().runImpl, depCache: noStdDir, systemDependencies: SYS });
  ck('a `local` dependency of a cached git dependency (Sui\'s ../move-stdlib) is looked up in the same '
     + 'repository and commit, and absent from the cache it is refused before any compile',
     noStd.build.ran === false && noStd.dependencies.missing.length === 1
     && noStd.dependencies.missing[0].subdir === STD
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
     refusedBefore(otherSui) && /known for sui 1\.81\.1-e04cf9aa915c, not for 'sui 1\.82\.0-0000000'/.test(otherSui.v.build.reason));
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
     refusedBuilds.every(refusedBefore)
     && /field the rewrite does not carry/.test(refusedBuilds[0].v.build.reason)
     && /no rev is not pinned/.test(refusedBuilds[1].v.build.reason)
     && /dev-dependency T is a git dependency/.test(refusedBuilds[2].v.build.reason)
     && /field\(s\) digest, which the rewrite does not carry/.test(refusedBuilds[3].v.build.reason));

  // EVERY spelling of the dependency table, read as TOML (toml.io §keys, §table, §inline-table).
  // A spelling the rewrite can carry is checked and rewritten like the plain one; one it cannot
  // is refused. Neither is passed over.
  const libLine = 'Lib = { git = "https://github.com/acme/lib.git", rev = "v1.0.0", override = true }';
  // A top-level key comes before the first header (after it, it would belong to that table).
  const noImplicit = (deps) => `${deps}\n[package]\nname = "App"\nedition = "2024"\nimplicit-dependencies = false\n\n[addresses]\napp = "0x0"\n`;
  const spellings = {
    spaced: appToml.replace('[dependencies]', '[ dependencies ]'),
    quoted: appToml.replace('[dependencies]', '[ "dependencies" ]'),
    inline: noImplicit(`dependencies = { ${libLine} }\n`),
    dotted: noImplicit(`dependencies.${libLine}\n`),
  };
  const spelled = Object.fromEntries(await Promise.all(Object.entries(spellings)
    .map(async ([k, t]) => [k, await offline({ bundle: appBundle(t), cacheDir: fullDir })])));
  const stagedOf = (r) => r.calls[0]?.manifests['tree/packages/app/Move.toml'] ?? '';
  ck('a header with inner spaces or quotes, a top-level inline table and a top-level dotted key are each '
     + 'the dependency table: its git dependency is resolved through the cache and rewritten to a local '
     + 'path (the framework added under the headers), and no staged manifest names `git =`',
     Object.values(spelled).every((r) => r.calls.length === 1 && r.v.outcome === 'verified'
       && stagedOf(r).includes(`{ local = "../../../deps/acme__lib/${C_LIB}", override = true }`)
       && !/\bgit\s*=/.test(stagedOf(r)))
     && stagedOf(spelled.spaced).includes('[ dependencies ]\nMoveStdlib = { local = ')
     && stagedOf(spelled.inline).includes(`dependencies = { Lib = { local = "../../../deps/acme__lib/${C_LIB}", override = true } }`)
     && stagedOf(spelled.dotted).includes(`dependencies.Lib = { local = "../../../deps/acme__lib/${C_LIB}", override = true }\n`));
  // The same spellings carrying a root `local` path that leaves the repository: checked like the
  // plain one, so refused before the compiler starts; CONTROL: the plain spelling too.
  const outside = 'X = { local = "../../../../etc" }';
  const escapes = await Promise.all([
    `[package]\nname = "App"\nimplicit-dependencies = false\n\n[dependencies]\n${outside}\n`,
    `[package]\nname = "App"\nimplicit-dependencies = false\n\n[ dependencies ]\n${outside}\n`,
    `dependencies = { ${outside} }\n[package]\nname = "App"\nimplicit-dependencies = false\n`,
    `dependencies.${outside}\n[package]\nname = "App"\nimplicit-dependencies = false\n`,
  ].map((t) => offline({ bundle: appBundle(t), cacheDir: fullDir })));
  ck('a root `local` path that leaves the repository is refused before any compile in each spelling — '
     + 'the plain header, a spaced header, a top-level inline table and a top-level dotted key — '
     + `with the path named: ${escapes.map((r) => (r.v.dependencies?.unresolved?.[0]?.local ?? r.v.build.reason)).join(' | ')}`,
     escapes.every((r) => refusedBefore(r) && /X \(\.\.\/\.\.\/\.\.\/\.\.\/etc\)/.test(r.v.build.reason)
       && /leaves the repository/.test(r.v.dependencies?.unresolved?.[0]?.reason ?? '')));
  const hiddenDeps = await Promise.all([
    `dependencies.Evil = { git = "https://example.com/e.git", rev = "v1" }\n${appToml}`,
    `${appToml}\n[[dependencies]]\nname = "Evil"\n`.replace('[dependencies]\nLib', '[x]\nLib'),
    appToml.replace('[addresses]', 'Evil.git = "https://example.com/e.git"\n[addresses]'),
    appToml.replace(libLine, '[dependencies.Lib]\ngit = "https://github.com/acme/lib.git"\nrev = "v1.0.0"'),
    appToml.replace('[package]', '[package]\nname = "Twice"'),
  ].map((t) => offline({ bundle: appBundle(t), cacheDir: fullDir })));
  ck('spellings the rewrite cannot carry are each refused before any compile: a top-level dotted key '
     + 'beside a [dependencies] header (TOML defines that table twice), an array of tables, a dotted key '
     + 'inside the table, a [dependencies.Name] sub-table, and a manifest that is not TOML (a key given twice)',
     hiddenDeps.every(refusedBefore)
     && /not TOML this reader accepts \(line \d+: the table \[dependencies\] is defined twice\)/.test(hiddenDeps[0].v.build.reason)
     && /\[\[dependencies\]\] is an array of tables/.test(hiddenDeps[1].v.build.reason)
     && /Evil is written as dotted keys/.test(hiddenDeps[2].v.build.reason)
     && /Lib is written as a table header \(\[dependencies\.Lib\]\)/.test(hiddenDeps[3].v.build.reason)
     && /the key 'name' is defined twice/.test(hiddenDeps[4].v.build.reason));

  // ── The cache proves itself from the commit id, and nothing else ─────────────────────
  const tamper = async (edit) => {
    const dir = mkdtempSync(join(scratch, 'deps-tamper-'));
    await fillCache(dir);
    edit(dir);
    return offline({ cacheDir: dir });
  };
  const indexPath = (dir) => join(dir, 'acme__lib', 'index', C_LIB, `${encodeURIComponent('.')}.json`);
  const libFile = (dir) => join(dir, 'acme__lib', 'tree', C_LIB, 'sources', 'lib.move');
  const forgedSrc = 'module lib::forged;\n';
  const consistent = await tamper((dir) => {
    writeFileSync(libFile(dir), forgedSrc);
    const ix = JSON.parse(readFileSync(indexPath(dir), 'utf8'));
    const f = ix.files.find((x) => x.path === 'sources/lib.move');
    Object.assign(f, { size: forgedSrc.length, sha256: createHash('sha256').update(forgedSrc).digest('hex'), blobId: gitBlobId(Buffer.from(forgedSrc)) });
    writeFileSync(indexPath(dir), JSON.stringify(ix));
  });
  const reproved = await tamper((dir) => {
    // Every object rebuilt around the forged file: new blob, trees and commit, all consistent
    // with each other — but not with the commit id the manifest's tag is bound to.
    const alt = fakeRepo({ ...C_LIB_FILES, 'sources/lib.move': forgedSrc }, '-forgedSrc');
    writeFileSync(libFile(dir), forgedSrc);
    const ix = JSON.parse(readFileSync(indexPath(dir), 'utf8'));
    ix.objects = { commit: alt.objects.get(alt.commit).raw.toString('base64'),
                   trees: Object.fromEntries([...alt.objects].filter(([, o]) => o.type === 'tree').map(([id, o]) => [id, o.raw.toString('base64')])) };
    writeFileSync(indexPath(dir), JSON.stringify(ix));
  });
  const treesOnly = await tamper((dir) => {
    const alt = fakeRepo({ ...C_LIB_FILES, 'sources/lib.move': forgedSrc }, '-forgedSrc');
    writeFileSync(libFile(dir), forgedSrc);
    const ix = JSON.parse(readFileSync(indexPath(dir), 'utf8'));
    ix.objects.trees = Object.fromEntries([...alt.objects].filter(([, o]) => o.type === 'tree').map(([id, o]) => [id, o.raw.toString('base64')]));
    writeFileSync(indexPath(dir), JSON.stringify(ix));
  });
  const treeSwap = await tamper((dir) => {
    // The root tree's entry keeps its id but holds the forged tree's content.
    const alt = fakeRepo({ ...C_LIB_FILES, 'sources/lib.move': forgedSrc }, '-forged');
    writeFileSync(libFile(dir), forgedSrc);
    const ix = JSON.parse(readFileSync(indexPath(dir), 'utf8'));
    ix.objects.trees[libRepo.root] = alt.objects.get(alt.root).raw.toString('base64');
    for (const [id, o] of alt.objects) if (o.type === 'tree') ix.objects.trees[id] = o.raw.toString('base64');
    writeFileSync(indexPath(dir), JSON.stringify(ix));
  });
  ck('a cached file changed together with its index entry (size, SHA-256, blob id) is refused before any '
     + 'compile, because the blob id is read from the proved tree; so is the whole entry rebuilt around '
     + 'it (new blob, trees and commit object, consistent with each other), because the commit object no '
     + 'longer hashes to the commit id, and new trees under the old commit object — '
     + `${[consistent, reproved, treesOnly, treeSwap].map(refusal).join(' | ')}; and a tree replaced under its own id `
     + '(listing the forged blob) is refused because the tree no longer hashes to that id',
     [consistent, reproved, treesOnly, treeSwap].every(refusedBefore)
     && /sources\/lib\.move is not the blob [0-9a-f]{40} its proved tree names/.test(why(consistent))
     && /the cached commit object is not commit/.test(why(reproved))
     && /the tree proof lacks tree/.test(why(treesOnly))
     && new RegExp(`the cached tree ${libRepo.root} is not that tree`).test(why(treeSwap)));
  const dropped2 = await tamper((dir) => {
    const ix = JSON.parse(readFileSync(indexPath(dir), 'utf8'));
    ix.files = ix.files.filter((x) => x.path !== 'sources/lib.move');
    writeFileSync(indexPath(dir), JSON.stringify(ix));
    rmSync(libFile(dir));
  });
  ck('a source file removed from the cache and from its index is still asked for, because the file list '
     + `is the proved tree's, and the entry is refused — ${refusal(dropped2)}`,
     refusedBefore(dropped2) && /sources\/lib\.move is not in the cache/.test(why(dropped2)));
  // Symbolic links: a cached file, a directory inside the cache, and the cache path itself.
  const linkFile = await tamper((dir) => {
    const elsewhere = join(scratch, `same-bytes-${process.pid}.move`);
    writeFileSync(elsewhere, C_LIB_FILES['sources/lib.move']);
    rmSync(libFile(dir));
    symlinkSync(elsewhere, libFile(dir));
  });
  const linkDir = await tamper((dir) => {
    const srcDir = join(dir, 'acme__lib', 'tree', C_LIB, 'sources');
    const copy = mkdtempSync(join(scratch, 'sources-copy-'));
    writeFileSync(join(copy, 'lib.move'), C_LIB_FILES['sources/lib.move']);
    rmSync(srcDir, { recursive: true });
    symlinkSync(copy, srcDir);
  });
  const linkedRoot = join(scratch, `cache-link-${process.pid}`);
  symlinkSync(fullDir, linkedRoot);
  const linkRoot = await offline({ cacheDir: linkedRoot });
  ck('a symbolic link is refused wherever it is: a cached file replaced by a link to the very same bytes, '
     + 'a cached directory replaced by a link to a copy, and a cache path that is a link to a good cache — '
     + `${[linkFile, linkDir, linkRoot].map((r) => (why(r).match(/(\S+) is a symbolic link/) ?? [why(r)])[0].split('/').slice(-2).join('/')).join(' | ')}`,
     [linkFile, linkDir, linkRoot].every((r) => refusedBefore(r) && /is a symbolic link/.test(why(r))));
  ck('CONTROL: the same good cache by its own path builds (the full-cache arm above), and so does the '
     + 'tampered-then-restored cache below',
     full.calls.length === 1 && full.v.outcome === 'verified');
  // The cache directory must be the user's own and writable by nobody else.
  const groupDir = mkdtempSync(join(scratch, 'deps-group-'));
  await fillCache(groupDir);
  chmodSync(groupDir, 0o770);
  const groupW = await offline({ cacheDir: groupDir });
  chmodSync(groupDir, 0o700);
  const groupOk = await offline({ cacheDir: groupDir });
  const notMine = (() => { try { ensurePrivateDir(groupDir, { uid: (process.getuid?.() ?? 0) + 1 }); return 'accepted'; } catch (e) { return e.message; } })();
  ck(`a group-writable cache directory is refused before any compile (${refusal(groupW)}), `
     + `and one owned by another uid is refused (${notMine.split('/').pop()}); CONTROL: the same directory at 0700 builds`,
     refusedBefore(groupW) && /writable by its group or by others \(mode 770\)/.test(why(groupW))
     && /is not owned by this user|is owned by another user/.test(notMine)
     && groupOk.calls.length === 1 && groupOk.v.outcome === 'verified');
  const defDir = defaultDependencyCacheDir({ HOME: '/home/u' });
  const xdgDir = defaultDependencyCacheDir({ HOME: '/home/u', XDG_CACHE_HOME: '/home/u/.xdg' });
  const fresh = join(mkdtempSync(join(scratch, 'fresh-')), 'a', 'b');
  ensurePrivateDir(fresh);
  ck(`the default cache is per user and never under /tmp (${defDir}; with XDG_CACHE_HOME ${xdgDir}), `
     + 'and the directories it creates are mode 0700',
     defDir === '/home/u/.cache/blocktracer/sui-deps' && xdgDir === '/home/u/.xdg/blocktracer/sui-deps'
     && (statSync(fresh).mode & 0o777) === 0o700 && (statSync(dirname(fresh)).mode & 0o777) === 0o700);

  // A named revision: bound by the committed record, asked again of github.com when fetching
  // is allowed, and refused when the two differ.
  const OTHER = 'f'.repeat(40);
  const [moved, agreed, noBinding, liveOnly] = await Promise.all([
    offline({ cacheDir: fullDir, resolveRevision: async () => OTHER }),
    offline({ cacheDir: fullDir, resolveRevision: async () => C_LIB }),
    offline({ cacheDir: fullDir, bindings: new Map() }),
    offline({ cacheDir: fullDir, bindings: new Map(), resolveRevision: async () => C_LIB }),
  ]);
  ck('a tag that now names another commit than its committed binding is refused before any compile, '
     + `with both commits named — ${why(moved).split('; ').find((x) => /now names/.test(x))?.split(': ').pop() ?? why(moved)}`,
     refusedBefore(moved) && new RegExp(`v1\\.0\\.0 now names commit ${OTHER}, but the committed record binds it to ${C_LIB}`).test(why(moved)));
  ck('CONTROL: a tag whose live answer agrees with the committed binding builds (binding recorded as '
     + 'both); with no committed binding it builds from the live answer alone; with neither it is refused, '
     + 'and the cache is never asked what a tag names',
     agreed.calls.length === 1 && agreed.v.dependencies.resolved.find((r) => r.subdir === '')?.binding === 'committed record, resolved now'
     && liveOnly.calls.length === 1 && liveOnly.v.dependencies.resolved.find((r) => r.subdir === '')?.binding === 'resolved now'
     && refusedBefore(noBinding) && /no committed binding/.test(why(noBinding)));
  const conflict = (() => { try { committedBindings([{ repository: 'https://github.com/acme/lib', revision: 'v1', commit: C_LIB },
    { repository: 'https://github.com/acme/lib.git', revision: 'v1', commit: OTHER }]); return 'accepted'; } catch (e) { return e.message; } })();
  const planB = committedBindings(planBindingRows(JSON.parse(readFileSync(PLAN, 'utf8'))));
  ck(`two committed records that bind one tag to two commits are refused (${conflict.split(' (')[0]}); the `
     + `committed plan binds ${planB.size} named revision(s), CetusProtocol/move-stl@mainnet-v1.3.0 among them`,
     /bind https:\/\/github\.com\/acme\/lib@v1 to two commits/.test(conflict)
     && planB.get('https://github.com/CetusProtocol/move-stl@mainnet-v1.3.0') === '0681fec63a310ae753d03a06f7c05d3e2925bb09');

  // The pinned fetch into the cache: by commit id, through the stub git and transport above.
  const fetchedDir = mkdtempSync(join(scratch, 'deps-fetched-'));
  const fc = dependencyCache(fetchedDir);
  const stored = await fetchIntoCache({ cache: fc, repository: 'https://github.com/acme/lib.git', commit: C_LIB,
    subdir: '', gitCacheDir: mkdtempSync(join(scratch, 'bare-')), runImpl: repoGit, resolve: publicDns, transport: serveRepos() });
  const back = fc.lookup('https://github.com/acme/lib', C_LIB, '');
  const stdBack = (await fillCache(mkdtempSync(join(scratch, 'deps-std-')))).lookup(SYS.repository, SYS.revision, STD);
  ck('a dependency fetched through the pinned path lands in the cache with its tree proof and is read '
     + 'back offline, its file list the proved tree\'s (Move.toml and sources/**.move, nested ones '
     + 'included, tests/ not), each file blob for blob',
     stored === true && back?.commit === C_LIB && back.treeId === libRepo.root
     && back.files.map((f) => f.path).join() === 'Move.toml,sources/lib.move'
     && back.files.every((f) => back.read(f.path)?.toString() === C_LIB_FILES[f.path])
     && stdBack?.files.map((f) => f.path).join() === 'Move.toml,sources/nested/option.move,sources/vector.move');
  const badDir = mkdtempSync(join(scratch, 'deps-bad-'));
  const bc = dependencyCache(badDir);
  const badFetch = await fetchIntoCache({ cache: bc, repository: 'https://github.com/acme/lib', commit: C_LIB,
    subdir: '', gitCacheDir: mkdtempSync(join(scratch, 'bare-')), runImpl: repoGit, resolve: publicDns,
    transport: serveRepos((p, t) => (p === 'sources/lib.move' ? forgedSrc : t)) }).then(() => 'stored', (e) => e.message);
  const byTag = await fetchIntoCache({ cache: bc, repository: 'https://github.com/acme/lib', commit: 'v1.0.0',
    subdir: '', gitCacheDir: mkdtempSync(join(scratch, 'bare-')), runImpl: repoGit, resolve: publicDns,
    transport: serveRepos() }).then(() => 'stored', (e) => e.message);
  ck(`CONTROL: a served file that is not the blob its tree names never enters the cache (${badFetch}), and a `
     + `fetch is by commit id only (${byTag})`,
     /not the blob/.test(badFetch) && bc.lookup('https://github.com/acme/lib', C_LIB, '') === null
     && /fetched by commit id/.test(byTag));
  const forgedObject = await gitTree({ owner: 'acme', repo: 'lib', revision: C_LIB, path: '', proof: true,
    cacheDir: mkdtempSync(join(scratch, 'bare-')), resolve: publicDns,
    runImpl: async (args, opts) => (args.includes('cat-file') && args.includes('tree')
      ? { stdout: Buffer.from('100644 x\0' + 'a'.repeat(20)) } : repoGit(args, opts)) }).then(() => 'accepted', (e) => e.message);
  ck(`gitTree checks every object of the proof against its id as it reads it — ${forgedObject.split(': ').pop()}`,
     /the tree object [0-9a-f]{40} is not that object/.test(forgedObject));

  {
  // ── Raw objects of every shape a pinned revision can name, from REAL git ─────────────
  // A scratch repository is built here with git itself (`git hash-object -w`, `git mktree`,
  // `git commit-tree`), offline, in the bare tree cache `gitTree` reads, so the proof is
  // gathered by the production runner (`pinnedGit` over the real git binary) from objects in
  // git's own format: a signed commit (a multi-line `gpgsig` header and an `encoding`
  // header), a merge commit (two parents), an annotated tag object naming the signed
  // commit, and a tag of a tag naming the merge. A 40-hex revision may be either kind of
  // object: git checks a tag id out to the commit it names.
  const realGit = (cwd, args, input) => execFileSync('git', args, {
    cwd, input, env: hostGitEnv({ PATH: process.env.PATH ?? '', HOME: cwd }),
  }).toString('latin1').trim();
  const realCache = mkdtempSync(join(scratch, 'real-git-'));
  const realBare = join(realCache, 'git', 'acme__fw.git');
  mkdirSync(realBare, { recursive: true, mode: 0o700 });
  realGit(realBare, ['init', '-q', '--bare']);
  const RF = { 'Move.toml': '[package]\nname = "Fw"\nimplicit-dependencies = false\n\n[addresses]\nfw = "0x7"\n', 'sources/fw.move': 'module fw::fw;\n',
               'sources/deep/inner.move': 'module fw::inner;\n' };
  const blobOf = (text) => realGit(realBare, ['hash-object', '-w', '--stdin'], Buffer.from(text));
  const mktree = (rows) => realGit(realBare, ['mktree'], `${rows.map(([mode, type, id, name]) => `${mode} ${type} ${id}\t${name}`).join('\n')}\n`);
  const deepT = mktree([['100644', 'blob', blobOf(RF['sources/deep/inner.move']), 'inner.move']]);
  const srcT = mktree([['040000', 'tree', deepT, 'deep'], ['100644', 'blob', blobOf(RF['sources/fw.move']), 'fw.move']]);
  const pkgT = mktree([['100644', 'blob', blobOf(RF['Move.toml']), 'Move.toml'], ['040000', 'tree', srcT, 'sources']]);
  const rootT = mktree([['040000', 'tree', pkgT, 'pkg']]);
  const commitEnv = { GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_AUTHOR_DATE: '1700000000 +0000',
                      GIT_COMMITTER_NAME: 'C', GIT_COMMITTER_EMAIL: 'c@example.com', GIT_COMMITTER_DATE: '1700000000 +0000' };
  const commitTree = (tree, parents, msg) => execFileSync('git', ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', msg],
    { cwd: realBare, env: hostGitEnv({ PATH: process.env.PATH ?? '', HOME: realBare, ...commitEnv }) })
    .toString().trim();
  const base = commitTree(rootT, [], 'base');
  const side = commitTree(rootT, [base], 'side');
  const signed = realGit(realBare, ['hash-object', '-t', 'commit', '-w', '--stdin'], Buffer.concat([Buffer.from(
    `tree ${rootT}\nparent ${base}\nauthor A <a@example.com> 1700000000 +0000\ncommitter C <c@example.com> 1700000000 +0000\n`
    + 'encoding ISO-8859-1\n'
    + 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n iHUEABYKAB0WIQRm9Yc1Ua7xkX3hY8bXq2s0wJq0EwUCZ0AAAAAACgkQ1qrbNMCa\n'
    + ' tBN0hAD/ZmFrZSBzaWduYXR1cmUgYnl0ZXMgZm9yIGEgZml4dHVyZQ==\n =Ab3d\n -----END PGP SIGNATURE-----\n\n', 'latin1'),
    Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])]));
  const merge = commitTree(rootT, [signed, side], 'merge');
  const tagObj = (object, type, name) => realGit(realBare, ['hash-object', '-t', 'tag', '-w', '--stdin'],
    Buffer.from(`object ${object}\ntype ${type}\ntag ${name}\ntagger T <t@example.com> 1700000000 +0000\n\nrelease ${name}\n`));
  const tagSigned = tagObj(signed, 'commit', 'v1');
  const tagMerge = tagObj(merge, 'commit', 'v2');
  const tagTag = tagObj(tagMerge, 'tag', 'v2-again');
  const proveReal = async (rev) => {
    try {
      const t = await gitTree({ owner: 'acme', repo: 'fw', revision: rev, path: 'pkg', cacheDir: realCache, proof: true,
                                ...LOCAL_ONLY });
      const p = verifyTreeProof({ commit: rev, subdir: 'pkg', objects: t.proof });
      return { t, p, files: p.files.map((f) => f.path).join() };
    } catch (e) { return { error: e.message }; }
  };
  const realCases = [['signed commit', signed, signed, 0], ['merge commit', merge, merge, 0],
                     ['tag of the signed commit', tagSigned, signed, 1], ['tag of a tag of the merge', tagTag, merge, 2]];
  // One after another: the cases share one bare cache, and `bareCache` re-initialises it
  // (`git init`, a fresh config) before each read, which two concurrent reads would race on.
  const inOrder = async (xs, f) => { const out = []; for (const x of xs) out.push(await f(x)); return out; };
  const proved = await inOrder(realCases, ([, rev]) => proveReal(rev));
  ck('a tree proof gathered by real git from a signed commit (multi-line gpgsig, encoding header), a merge commit, '
     + 'an annotated tag object and a tag of a tag is proved from the 40-hex revision alone, each to the commit it '
     + `names — ${realCases.map(([n], i) => `${n}: ${proved[i].error ?? `${proved[i].t.proof.tags.length} tag(s), ${proved[i].files}`}`).join('; ')}`,
     proved.every((r, i) => r.error === undefined && r.t.commitObject === realCases[i][2] && r.p.commitObject === realCases[i][2]
       && r.t.proof.tags.length === realCases[i][3] && r.p.treeId === pkgT
       && r.files === 'Move.toml,sources/deep/inner.move,sources/fw.move'));
  // Without a gathered proof (the arm above failed) the edits below have nothing to edit.
  const tagProof = proved[2].t?.proof ?? { commit: '', tags: [''], trees: {} };
  const noTags = (() => { try { verifyTreeProof({ commit: tagSigned, subdir: 'pkg', objects: { ...tagProof, tags: [] } }); return 'accepted'; } catch (e) { return e.message; } })();
  const altTag = (() => {
    const raw = Buffer.from(tagProof.tags[0], 'base64').toString('latin1').replace('release v1', 'release v9');
    try { verifyTreeProof({ commit: tagSigned, subdir: 'pkg', objects: { ...tagProof, tags: [Buffer.from(raw, 'latin1').toString('base64')] } }); return 'accepted'; } catch (e) { return e.message; }
  })();
  const wrongCommit = (() => { try { verifyTreeProof({ commit: tagSigned, subdir: 'pkg', objects: { ...tagProof, commit: proved[1].t.proof.commit } }); return 'accepted'; } catch (e) { return e.message; } })();
  ck(`ANTI-VACUITY: the tag revision's proof is refused without its tag object (${noTags}), with the tag object `
     + `edited (${altTag}), and with another commit object behind the tag (${wrongCommit})`,
     /commit object is not commit/.test(noTags) && /tag object is not tag/.test(altTag) && /commit object is not commit/.test(wrongCommit));
  // Through the fetch into the cache: the files are fetched at the commit the tag names.
  const asked = [];
  const realServe = async (u) => {
    asked.push(u.pathname);
    const m = /^\/acme\/fw\/([0-9a-f]{40})\/pkg\/(.*)$/.exec(u.pathname);
    const p = m && decodeURIComponent(m[2]);
    return m && m[1] === signed && Object.hasOwn(RF, p) ? new Response(RF[p]) : new Response('', { status: 404 });
  };
  const tagCache = dependencyCache(mkdtempSync(join(scratch, 'deps-tag-')));
  const tagStored = await fetchIntoCache({ cache: tagCache, repository: 'https://github.com/acme/fw', commit: tagSigned, subdir: 'pkg',
    gitCacheDir: realCache, resolve: publicDns, transport: realServe, egress: refusingEgress }).then((x) => x, (e) => e.message);
  const tagHit = tagCache.lookup('https://github.com/acme/fw', tagSigned, 'pkg');
  // And through the graph a build resolves: the reading's resolved row names the tag's id as
  // its commit (the manifest's revision) and the commit that tag reaches as `commitObject`.
  const tagRoot = mkdtempSync(join(scratch, 'tag-root-'));
  writeFileSync(join(tagRoot, 'Move.toml'), '[package]\nname = "Root"\nimplicit-dependencies = false\n\n[dependencies]\n'
    + `Fw = { git = "https://github.com/acme/fw", rev = "${tagSigned}", subdir = "pkg" }\n`);
  const tagGraph = await resolveOfflineGraph({ packages: [{ dir: tagRoot, label: 'root' }], work: mkdtempSync(join(scratch, 'tag-work-')),
    cache: tagCache, compilerVersion: SYS.compiler }).catch((e) => ({ ok: false, reason: e.message }));
  const tagRow = tagGraph.resolved?.[0];
  ck(`a dependency pinned to an annotated tag's id is fetched into the cache at the commit the tag names `
     + `(${asked.length} file(s), each URL at ${signed.slice(0, 8)}) and read back proved, under the id the manifest named, `
     + `with the commit it reaches recorded (${String(tagHit?.commitObject).slice(0, 8)}; in the resolved row: `
     + `${tagRow ? `commit ${tagRow.commit.slice(0, 8)}, commitObject ${String(tagRow.commitObject).slice(0, 8)}` : tagGraph.reason})`,
     tagStored === true && asked.length === 3 && asked.every((p) => p.includes(`/${signed}/`))
     && tagHit?.commit === tagSigned && tagHit.commitObject === signed && tagHit.files.length === 3 && !tagHit.refused
     && tagGraph.ok === true && tagGraph.resolved.length === 1 && tagRow.commit === tagSigned && tagRow.commitObject === signed);

  // fetchIntoCache hands the egress session it is given to both halves: the file fetches go
  // through its `transport`, and a tree the bare cache lacks is transferred through its `git`
  // (refused by this one), so no default egress session is needed and none is reached.
  const viaEgress = [];
  const recordingEgress = {
    git: async (file, args) => { viaEgress.push(`git ${args.includes('fetch') ? 'fetch' : args.find((a) => !a.startsWith('-'))}`);
      throw new Error('recording egress refused the git transfer'); },
    transport: async (u) => { viaEgress.push(`fetch ${u.pathname}`); return realServe(u); },
  };
  const egressStored = await fetchIntoCache({ cache: dependencyCache(mkdtempSync(join(scratch, 'deps-egress-'))),
    repository: 'https://github.com/acme/fw', commit: signed, subdir: 'pkg', gitCacheDir: realCache, resolve: publicDns,
    egress: recordingEgress }).then((x) => x, (e) => e.message);
  const storedFetches = viaEgress.splice(0);
  const egressMissing = await fetchIntoCache({ cache: dependencyCache(mkdtempSync(join(scratch, 'deps-egress-'))),
    repository: 'https://github.com/acme/fw', commit: 'e'.repeat(40), subdir: 'pkg',
    gitCacheDir: mkdtempSync(join(scratch, 'bare-egress-')), resolve: publicDns, egress: recordingEgress })
    .then((x) => String(x), (e) => e.message);
  ck('fetchIntoCache takes an egress session and uses it for both halves: a cached tree\'s files are fetched through '
     + `its transport (${storedFetches.length} fetch(es), ${egressStored === true ? 'stored' : egressStored}), and a tree `
     + `missing from the bare cache is transferred through its git (${viaEgress.join(', ') || 'not reached'}: '${egressMissing}')`,
     egressStored === true && storedFetches.length === 3 && storedFetches.every((x) => x.startsWith(`fetch /acme/fw/${signed}/pkg/`))
     && viaEgress.length === 1 && viaEgress[0] === 'git fetch' && /recording egress refused the git transfer/.test(egressMissing));
  // A local read of the fixture cache that misses stops at its own seams: an object the
  // cache lacks is refused by the refusing resolver, before any DNS lookup or egress.
  const absent = await gitTree({ owner: 'acme', repo: 'fw', revision: 'd'.repeat(40), path: 'pkg', cacheDir: realCache,
                                 proof: true, ...LOCAL_ONLY }).then(() => 'read', (e) => e.message);
  ck(`a fixture read whose commit is missing from the cache is refused by the test resolver, never looked up ('${absent}')`,
     /test resolver refused github\.com: this read must stay local/.test(absent));

  // ── A link or a submodule where a package's files are taken from refuses the package ──
  const linkBlob = blobOf('../../elsewhere.move');
  const withSrc = (rows) => {
    const s2 = mktree([['100644', 'blob', blobOf(RF['sources/fw.move']), 'fw.move'], ...rows]);
    const p2 = mktree([['100644', 'blob', blobOf(RF['Move.toml']), 'Move.toml'], ['040000', 'tree', s2, 'sources'],
                       ['120000', 'blob', linkBlob, 'README.link']]);
    return commitTree(mktree([['040000', 'tree', p2, 'pkg']]), [], 'variant');
  };
  const linkC = withSrc([['120000', 'blob', linkBlob, 'link.move']]);
  const subC = withSrc([['160000', 'commit', base, 'vendored']]);
  const okC = withSrc([]);
  const linkTomlC = commitTree(mktree([['040000', 'tree', mktree([['120000', 'blob', linkBlob, 'Move.toml'],
    ['040000', 'tree', srcT, 'sources']]), 'pkg']]), [], 'toml-link');
  const fetchVariant = (c) => fetchIntoCache({ cache: dependencyCache(mkdtempSync(join(scratch, 'deps-var-'))),
    repository: 'https://github.com/acme/fw', commit: c, subdir: 'pkg', gitCacheDir: realCache, resolve: publicDns,
    egress: refusingEgress, transport: async (u) => { const m = /\/pkg\/(.*)$/.exec(u.pathname); const p = m && decodeURIComponent(m[1]);
      return Object.hasOwn(RF, p) ? new Response(RF[p]) : new Response('', { status: 404 }); } })
    .then((x) => (x === true ? 'stored' : String(x)), (e) => e.message);
  const proofOf = async (c) => {
    const t = await gitTree({ owner: 'acme', repo: 'fw', revision: c, path: 'pkg', cacheDir: realCache, proof: true,
                              ...LOCAL_ONLY });
    try { verifyTreeProof({ commit: c, subdir: 'pkg', objects: t.proof }); return 'proved'; } catch (e) { return e.message; }
  };
  const [fLink, fSub, fToml, fOk] = await inOrder([linkC, subC, linkTomlC, okC], fetchVariant);
  const [pLink, pSub, pToml, pOk] = await inOrder([linkC, subC, linkTomlC, okC], proofOf);
  ck('a symbolic link under sources/, a submodule under sources/ and a Move.toml that is a link each REFUSE the '
     + `package, both in the fetch (${[fLink, fSub, fToml].map((x) => x.split('refused: ').pop().split(';')[0]).join(' / ')}) `
     + `and in the tree proof (${[pLink, pSub, pToml].map((x) => (x.split(': ')[1] ?? x).split(';')[0]).join(' / ')}); CONTROL: a `
     + `link elsewhere in the package directory is not taken and refuses nothing (${fOk}, ${pOk})`,
     /pkg\/sources\/link\.move is a symbolic link/.test(fLink) && /pkg\/sources\/vendored is a submodule/.test(fSub)
     && /pkg\/Move\.toml is a symbolic link/.test(fToml)
     && /sources\/link\.move is a symbolic link/.test(pLink) && /sources\/vendored is a submodule/.test(pSub)
     && /Move\.toml is a symbolic link/.test(pToml) && fOk === 'stored' && pOk === 'proved');

  // ── Every git run in a tree cache runs in a private directory ─────────────────────────
  const lookupCalls = [];
  const lsGit = async (args) => {
    lookupCalls.push(args.filter((a) => !a.startsWith('-') && !a.includes('=')).slice(0, 1).join());
    if (args.includes('--version')) return { stdout: 'git version 2.54.0\n' };
    if (args.includes('ls-remote')) return { stdout: `${C_LIB}\trefs/tags/v1.0.0\n` };
    return { stdout: '' };
  };
  const resolveIn = (cacheDir) => gitResolveRevision({ owner: 'acme', repo: 'lib', revision: 'v1.0.0', cacheDir, runImpl: lsGit,
    resolve: publicDns, exists: () => true }).then((x) => x, (e) => e.message);
  const openDir = mkdtempSync(join(scratch, 'git-open-'));
  chmodSync(openDir, 0o775);
  const linkedDir = join(scratch, 'git-linked');
  symlinkSync(mkdtempSync(join(scratch, 'git-target-')), linkedDir);
  const before = lookupCalls.length;
  const [rOpen, rLinked] = [await resolveIn(openDir), await resolveIn(linkedDir)];
  const refusedCalls = lookupCalls.slice(before);
  const rOk = await resolveIn(mkdtempSync(join(scratch, 'git-ok-')));
  const treeOpen = await gitTree({ owner: 'acme', repo: 'lib', revision: C_LIB, path: '', cacheDir: openDir, runImpl: repoGit,
    resolve: publicDns }).then(() => 'read', (e) => e.message);
  const tail = (m) => m.split(': ').slice(-1)[0].split(scratch).join('<scratch>');
  ck(`a revision lookup refuses a tree cache others can write to (${tail(rOpen)}) and one reached through `
     + `a symbolic link (${tail(rLinked)}) before git runs in it (git started ${refusedCalls.length} time(s)); so does a `
     + `tree read (${tail(treeOpen)}); CONTROL: a private cache resolves the tag (${rOk === C_LIB ? 'its commit' : rOk})`,
     /writable by its group or by others/.test(rOpen) && /is a symbolic link/.test(rLinked)
     && refusedCalls.length === 0 && /writable by its group or by others/.test(treeOpen) && rOk === C_LIB);

  // ── The build scratch: fresh, private, removed ────────────────────────────────────────
  const xdg = join(mkdtempSync(join(scratch, 'xdg-')), 'cache');
  const groupTmp = mkdtempSync(join(scratch, 'tmp-group-'));
  chmodSync(groupTmp, 0o775);
  const privTmp = mkdtempSync(join(scratch, 'tmp-priv-'));
  const homeOnly = mkdtempSync(join(scratch, 'home-'));
  const placed = [['the shared /tmp', { TMPDIR: '/tmp', XDG_CACHE_HOME: xdg }], ['a group-writable TMPDIR', { TMPDIR: groupTmp, XDG_CACHE_HOME: xdg }],
                  ['a private TMPDIR', { TMPDIR: privTmp, XDG_CACHE_HOME: xdg }], ['no TMPDIR and no XDG_CACHE_HOME', { HOME: homeOnly }]]
    .map(([n, env]) => {
      try { const d = privateScratch('sui-build', { env }); const st = statSync(d); rmSync(d, { recursive: true }); return { n, d, st }; } catch (e) {
        return { n, d: `refused: ${e.message}`, st: { mode: 0, uid: -1 } };
      }
    });
  const want = [join(xdg, 'blocktracer', 'sui-build'), join(xdg, 'blocktracer', 'sui-build'), privTmp, join(homeOnly, '.cache', 'blocktracer', 'sui-build')];
  const linkXdg = join(scratch, 'xdg-link');
  symlinkSync(xdg, linkXdg);
  const viaLink = (() => { try { privateScratch('sui-build', { env: { XDG_CACHE_HOME: linkXdg } }); return 'accepted'; } catch (e) { return e.message; } })();
  const hereNow = privateScratch('sui-build');
  rmSync(hereNow, { recursive: true });
  ck(`a build scratch is a fresh 0700 directory of the user's, under TMPDIR only when TMPDIR is private: `
     + `${placed.map((x) => `${x.n} -> ${dirname(x.d).replace(scratch, '<scratch>')}`).join('; ')}; a cache path through a `
     + `symbolic link is refused (${viaLink.split(' ').slice(-6).join(' ')}); this run's own: ${dirname(hereNow)}`,
     placed.every((x, i) => dirname(x.d) === want[i] && /\/sui-build-[^/]+$/.test(x.d) && (x.st.mode & 0o777) === 0o700
       && x.st.uid === process.getuid?.()) && /is a symbolic link/.test(viaLink)
     && (process.env.TMPDIR ? true : dirname(hereNow).endsWith('/blocktracer/sui-build')));
  const scratchRefusal = async (dir) => verifyBundle({ bundle: memBundle('p', { 'Move.toml': toml('MoveStdlib') }), chainModules: std25,
    sui: '/nonexistent/sui', scratch: dir, runImpl: stub(std25).runImpl }).then((v) => v.outcome, (e) => e.message);
  const linkScratch = join(scratch, 'scratch-link');
  symlinkSync(mkdtempSync(join(scratch, 'scratch-target-')), linkScratch);
  const [sGroup, sLink, sOk] = [await scratchRefusal(groupTmp), await scratchRefusal(linkScratch), await scratchRefusal(privTmp)];
  ck(`a build refuses a scratch directory others can write to (${sGroup.split(' is ').pop()}) or one that is a symbolic link `
     + `(${sLink.split(' is ').pop()}); CONTROL: a private one builds (${sOk})`,
     /writable by its group or by others/.test(sGroup) && /a symbolic link/.test(sLink) && sOk === 'verified');
  // verifyRow, the per-package entry of sui-source-verify.mjs, builds in a fresh private
  // scratch and removes it. TMPDIR is pointed at a group-writable directory for the call, so
  // the scratch must land under XDG_CACHE_HOME instead.
  const rowCache = mkdtempSync(join(scratch, 'row-cache-'));
  const rowSource = { repository: 'https://github.com/acme/lib', commit: C_LIB, path: '' };
  const rowToml = toml('MoveStdlib');
  mkdirSync(sourceDir(rowCache, rowSource), { recursive: true });
  writeFileSync(join(sourceDir(rowCache, rowSource), 'Move.toml'), rowToml);
  const rowStub = stub(std25);
  const savedEnv = { TMPDIR: process.env.TMPDIR, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.TMPDIR = groupTmp;
  process.env.XDG_CACHE_HOME = xdg;
  let rowResult;
  try {
    rowResult = await verifyRow({ row: { storageId: '0x1', originalId: '0x1', version: 25, system: true, provider: 'framework-snapshot',
      source: rowSource, files: [{ path: 'Move.toml', size: rowToml.length, sha256: createHash('sha256').update(rowToml).digest('hex') }] },
      plan: { packages: [] }, chainModules: std25, cache: rowCache, sui: '/nonexistent/sui', runImpl: rowStub.runImpl,
      depCache: mkdtempSync(join(scratch, 'row-deps-')), compilerVersion: SYS.compiler });
  } catch (e) {
    rowResult = { error: e.message };
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  const rowDir = rowStub.calls[0]?.dir ?? '';
  const rowScratch = rowDir.split('/build-')[0];
  ck(`sui-source-verify's per-package build runs in a fresh private scratch — with a group-writable TMPDIR, under `
     + `${rowResult.error ?? dirname(rowScratch).replace(scratch, '<scratch>')} — and removes it afterwards (${existsSync(rowScratch) ? 'still there' : 'gone'})`,
     rowResult?.classification === 'verified' && dirname(rowScratch) === join(xdg, 'blocktracer', 'sui-build')
     && /\/sui-build-[^/]+$/.test(rowScratch) && !existsSync(rowScratch));
  }

  // The profiles are named, recorded, and exactly two.
  const suiAt = (c) => c.args.indexOf('/nonexistent/sui');
  ck('the build runs under a named profile, recorded: `default`, whose argv names the mainnet '
     + 'environment and nothing else, and `v6`, which is `default`\'s argv plus '
     + 'MOVE_BYTECODE_VERSION=6 and nothing else — no third profile',
     Object.keys(BUILD_PROFILES).join() === 'default,v6' && PROFILE_ORDER.join() === 'default,v6'
     && same.calls[0].args.slice(suiAt(same.calls[0]) + 1, suiAt(same.calls[0]) + 3).join(' ') === 'move build'
     && same.calls[0].args.slice(-2).join(' ') === '--build-env mainnet'
     && same.v.build.argv.join(' ') === 'sui move build --path <package> --build-env mainnet'
     && JSON.stringify(BUILD_PROFILES.v6.args) === JSON.stringify(BUILD_PROFILES.default.args)
     && JSON.stringify(BUILD_PROFILES.default.env) === '{}'
     && JSON.stringify(BUILD_PROFILES.v6.env) === '{"MOVE_BYTECODE_VERSION":"6"}');
  // The compiler is started through bubblewrap, and nowhere else.
  const sa = same.calls[0]?.args ?? [];
  const binds = (flag) => sa.flatMap((x, i) => (x === flag ? [sa[i + 1]] : []));
  const sep2 = sa.indexOf('--');
  ck('the compiler is started through bubblewrap with every namespace new, no nested user namespace, '
     + 'no capability, a new session and a cleared environment; the compiler is the first word after `--`; '
     + 'the build directory is bound read-only and only the package, HOME and MOVE_HOME read-write, over a '
     + `fresh /tmp, /proc and /dev — ro ${binds('--ro-bind').length}, rw ${binds('--bind').length}; the build records the sandbox`,
     same.calls.length === 1 && same.calls[0].file === ASSUMED_SANDBOX.bwrap
     && JSON.stringify(sa.slice(0, SANDBOX_FLAGS.length)) === JSON.stringify(SANDBOX_FLAGS)
     && ['--unshare-all', '--disable-userns', '--clearenv', '--new-session', '--die-with-parent'].every((f) => sa.includes(f))
     && sa[sep2 + 1] === '/nonexistent/sui' && sa.slice(sep2 + 2, sep2 + 4).join(' ') === 'move build'
     && binds('--ro-bind').length === 1 && binds('--ro-bind')[0] === dirname(dirname(same.calls[0].dir))
     && binds('--bind').length === 3 && binds('--bind')[0] === same.calls[0].dir
     && binds('--bind').slice(1).every((p) => /\/(home|move-home)$/.test(p))
     && sa.join(' ').includes('--proc /proc --dev /dev --tmpfs /tmp')
     && sa.indexOf('--tmpfs') < sa.indexOf('--ro-bind')
     && !sa.some((x) => x === '/etc' || x === '/run' || x === '/home' || x === '/nix/store' || x === '/')
     && same.v.build.network?.isolation === 'bwrap');
  // The compiler outside the Nix store is a script made here, under the scratch directory: a
  // fixed system path such as /bin/sh is inside the Nix store on NixOS.
  const outsideStoreSui = join(mkdtempSync(join(scratch, 'outside-store-')), 'sui');
  writeFileSync(outsideStoreSui, '#!/bin/sh\nexit 0\n');
  chmodSync(outsideStoreSui, 0o755);
  const isoRefusals = [
    sandboxIsolation({ sui: '/nonexistent/sui', platform: 'darwin' }),
    sandboxIsolation({ sui: '/nonexistent/sui', platform: 'linux', bwrap: null }),
    sandboxIsolation({ sui: '/nonexistent/sui', platform: 'linux', bwrap: 'bwrap' }),
    sandboxIsolation({ sui: '/nonexistent/sui', platform: 'linux', bwrap: '/bin/sh', closureOf: () => ({ closure: [], executable: '/x' }),
                       probe: () => 'setting up uid map: Permission denied' }),
    sandboxIsolation({ sui: outsideStoreSui, platform: 'linux', bwrap: '/bin/sh' }),
  ];
  const isoRefused = await Promise.all(isoRefusals.map(async (isolation) => {
    const s = stub(std25);
    const v = await verifyBundle({ bundle: memBundle('p', { 'Move.toml': toml('MoveStdlib') }), chainModules: std25,
                                   sui: '/nonexistent/sui', scratch, runImpl: s.runImpl, isolation });
    return { v, calls: s.calls };
  }));
  ck('the build is refused before the compiler starts, with the reason, as build-failed, on a platform '
     + 'without namespaces (darwin), with bubblewrap unnamed or named by a bare word (no PATH lookup), '
     + 'where bubblewrap cannot make the namespaces, and for a compiler outside the Nix store; buildPackage '
     + `itself refuses one too — ${isoRefusals.map((r) => r.refusal.split(': ').pop()).join(' | ')}`,
     isoRefused.every((r) => r.calls.length === 0 && r.v.build.ran === false && r.v.outcome !== 'verified')
     && /on darwin/.test(isoRefusals[0].refusal) && /bubblewrap .* is not named/.test(isoRefusals[1].refusal)
     && /'bwrap' is not an absolute path/.test(isoRefusals[2].refusal)
     && /could not make the sandbox on this host \(setting up uid map/.test(isoRefusals[3].refusal)
     && /not in the Nix store/.test(isoRefusals[4].refusal)
     && await buildPackage({ sui: 'x', packageDir: scratch, home: scratch, moveHome: scratch,
                             runImpl: async () => { throw new Error('ran'); },
                             isolation: sandboxIsolation({ platform: 'darwin' }) })
       .then(() => false, (e) => /compiler was not started/.test(e.message)));
  const writable = join(scratch, 'writable-bwrap');
  writeFileSync(writable, '#!/bin/sh\n', { mode: 0o755 });
  const pinned = [pinnedExecutable(writable, 'b'), pinnedExecutable('/bin/sh', 'b')];
  ck('bubblewrap is accepted only by an absolute path nobody but root can change: a file the user can '
     + `write is refused (${pinned[0].refusal?.split(' is ').pop()}); CONTROL: a root-owned system file in a root-owned `
     + 'directory is accepted, by its real path',
     /neither in the Nix store nor a root-owned file/.test(pinned[0].refusal ?? '')
     && pinned[1].path === realpathSync('/bin/sh'));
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
      calls.push({ args, env: envOf(args) });
      const { emit, code = 0 } = byEnv(envOf(args));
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
  // The compiler's own argv: what follows bubblewrap's `--` (the environment is before it).
  const argvOf = (c) => c.args.slice(c.args.indexOf('--') + 1).map((a, i, all) => (all[i - 1] === '--path' ? '<package>' : a)).join(' ');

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

// ── §11c THE SANDBOX, FOR REAL ─────────────────────────────────────────────────────────
// bubblewrap itself, with the production argument list (`sandboxArgv`, `SANDBOX_FLAGS`) and a
// production closure (`storeClosure`), runs a small probe in place of the compiler: a Node from
// the Nix store (this process's `node` when it is one, else `SUI_SANDBOX_PROBE_NODE`), bound
// by its own runtime closure exactly as the compiler is bound by its. No stub: the
// observations are the kernel's answers inside the namespaces. Each arm has its control run
// OUTSIDE the sandbox by the same probe. Nothing reaches the network: the TCP target is a
// listener this suite opens on the host's loopback, the outside name lookup is `localhost`
// (the host's own files), and the two network probes that could leave the host (a TEST-NET-1
// address, github.com) run only inside, where there is no route. Where bubblewrap, a Nix
// `node` or user namespaces are unavailable, every arm is SKIPPED BY NAME as NOT MEASURED —
// and with SUI_SELFTEST_REQUIRE_SANDBOX=1 (CI's sandbox step) the run then FAILS instead.
test('§11c the compiler\'s sandbox, made by bubblewrap for real');
{
  const prereq = (() => {
    if (PLATFORM !== 'linux') return { skip: `NOT MEASURED on ${PLATFORM}: bubblewrap needs Linux namespaces` };
    const b = pinnedExecutable(process.env.SUI_SANDBOX_BWRAP, 'bubblewrap (SUI_SANDBOX_BWRAP)');
    if (b.refusal) return { skip: `NOT MEASURED: ${b.refusal}` };
    const node = [process.execPath, process.env.SUI_SANDBOX_PROBE_NODE]
      .find((p) => { try { return p && realpathSync(p).startsWith('/nix/store/'); } catch { return false; } });
    if (node === undefined) return { skip: 'NOT MEASURED: no node from the Nix store to probe with (SUI_SANDBOX_PROBE_NODE)' };
    const c = storeClosure(node);
    if (c.refusal) return { skip: `NOT MEASURED: ${c.refusal}` };
    try {
      execFileSync(b.path, sandboxArgv({ closure: c.closure, env: { PATH: dirname(c.executable) }, argv: [c.executable, '-e', '0'] }),
        { env: {}, stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 });
    } catch (e) { return { skip: `NOT MEASURED: bubblewrap cannot make the namespaces here (${String(e.stderr ?? e.message).trim().split('\n').pop()})` }; }
    return { bwrap: b.path, closure: c.closure, node: c.executable };
  })();
  const ARMS = ['network', 'names', 'filesystem', 'writes', 'environment'];
  if (prereq.skip) {
    for (const a of ARMS) { skips.count++; skips.names.push(`sandbox ${a}`); console.error(`  SKIP  (${prereq.skip}): sandbox ${a}`); }
    // A run that exists to measure these arms (CI's sandbox step sets this) fails rather than
    // reporting them skipped: an arm that was not measured is never a pass there.
    if (process.env.SUI_SELFTEST_REQUIRE_SANDBOX === '1') {
      failed++;
      console.error(`  FAIL  SUI_SELFTEST_REQUIRE_SANDBOX=1, and the ${ARMS.length} sandbox arms were NOT MEASURED (${prereq.skip})`);
    }
  } else {
    const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'sui-sandbox-selftest-'));
    const rwDir = join(work, 'package');
    const roDir = join(work, 'deps');
    mkdirSync(rwDir); mkdirSync(roDir);
    const probe = join(roDir, 'probe.mjs');
    writeFileSync(probe, `import net from 'node:net'; import dns from 'node:dns'; import fs from 'node:fs';
const [where, port, rwDir, roDir, repo] = process.argv.slice(2);
const connect = (host, p) => new Promise((ok) => { const s = net.connect({ host, port: p, timeout: 3000 });
  s.on('connect', () => { s.destroy(); ok('connected'); }); s.on('error', (e) => ok(e.code)); s.on('timeout', () => { s.destroy(); ok('timeout'); }); });
const lookup = (name) => new Promise((ok) => dns.lookup(name, (e, a) => ok(e ? e.code : 'resolved ' + a)));
const out = { loopback: await connect('127.0.0.1', Number(port)), localhost: await lookup('localhost') };
if (where === 'inside') { out.testnet = await connect('192.0.2.1', 443); out.github = await lookup('github.com'); }
out.visible = Object.fromEntries(['/run', '/run/systemd/resolve', '/run/systemd/resolve/io.systemd.Resolve', '/var/run/nscd/socket',
  '/run/dbus/system_bus_socket', '/var/run/docker.sock', '/nix/var/nix/daemon-socket/socket', '/etc', '/usr', '/var', '/tmp/.X11-unix', repo]
  .map((p) => [p, fs.existsSync(p)]));
out.home = fs.existsSync('/home') ? fs.readdirSync('/home') : null;
out.var = fs.existsSync('/var') ? fs.readdirSync('/var') : null;
out.nixStore = fs.existsSync('/nix/store') ? fs.readdirSync('/nix/store').length : 0;
out.tmp = fs.readdirSync('/tmp');
try { fs.writeFileSync(rwDir + '/written-' + where, 'x'); out.rw = 'written'; } catch (e) { out.rw = e.code; }
try { fs.writeFileSync(roDir + '/written-' + where, 'x'); out.ro = 'written'; } catch (e) { out.ro = e.code; }
out.env = Object.keys(process.env).sort();
out.preloadVisible = process.env.LD_PRELOAD ? process.env.LD_PRELOAD.split(/[: ]/).filter(Boolean).some((p) => fs.existsSync(p)) : false;
process.stdout.write(JSON.stringify(out));
`);
    const listener = createNetServer((sock) => sock.destroy());
    await new Promise((ok) => listener.listen(0, '127.0.0.1', ok));
    const port = String(listener.address().port);
    const repoDir = dirname(fileURLToPath(import.meta.url));
    const env = { PATH: dirname(prereq.node), HOME: rwDir, TMPDIR: '/tmp' };
    const runIt = (file, args, opts) => runProcess(file, args, { cwd: work, timeoutMs: 60_000, ...opts });
    // One canary only in what bubblewrap is handed, one in this process's own environment too.
    process.env.SUI_SELFTEST_CANARY_2 = 'reached';
    const inside = await runIt(prereq.bwrap, sandboxArgv({ closure: prereq.closure, ro: [work], rw: [rwDir], env, cwd: work,
      argv: [prereq.node, probe, 'inside', port, rwDir, roDir, repoDir] }),
    { env: { ...process.env, SUI_SELFTEST_CANARY: 'reached' } });
    delete process.env.SUI_SELFTEST_CANARY_2;
    const outsideRun = await runIt(prereq.node, [probe, 'outside', port, rwDir, roDir, repoDir], { env: { PATH: dirname(prereq.node) } });
    listener.close();
    const parse = (r) => { try { return JSON.parse(r.stdout); } catch { return { error: `${r.code}: ${r.stderr.trim().split('\n').pop()}` }; } };
    const i = parse(inside);
    const o = parse(outsideRun);
    ck(`sandbox network: inside, a TCP connect to a listener on the host's loopback fails (${i.loopback}) and so `
       + `does one to a TEST-NET-1 address (${i.testnet}); CONTROL: outside, the same probe reaches that listener (${o.loopback})`,
       i.loopback !== undefined && i.loopback !== 'connected' && i.testnet !== undefined && i.testnet !== 'connected'
       && o.loopback === 'connected');
    ck(`sandbox names: inside, a lookup of github.com fails (${i.github}) and so does localhost (${i.localhost}), as `
       + `\`getent hosts\` would (the same getaddrinfo); CONTROL: outside, localhost resolves (${o.localhost})`,
       typeof i.github === 'string' && !i.github.startsWith('resolved') && typeof i.localhost === 'string'
       && !i.localhost.startsWith('resolved') && String(o.localhost).startsWith('resolved'));
    // The build directory is bound at its own path, so the directories on that path exist
    // inside, each holding only the next step down: /home or /tmp (their listings are checked
    // below), or /var when the host's TMPDIR is under /var/tmp. /var is the ONLY one of the
    // twelve probed paths that may then exist, and only with its listing that one step: /run,
    // /etc, /usr, /nix/var, the sockets and this repository must be absent wherever the build
    // directory is, so a TMPDIR under /run (say /run/user/<uid>) fails this arm rather than
    // excusing /run.
    const onPath = (p) => work === p || work.startsWith(`${p}/`);
    const below = (top) => (onPath(top) ? [work.slice(top.length + 1).split('/')[0]] : []);
    const hidden = Object.keys(i.visible ?? {});
    const allowed = hidden.filter((p) => p === '/var' && onPath(p));
    const absent = hidden.filter((p) => !allowed.includes(p));
    const seenOutside = hidden.filter((p) => o.visible?.[p]);
    const notMeasured = hidden.filter((p) => !o.visible?.[p]);
    ck('sandbox filesystem: inside, none of /run, systemd-resolved\'s socket, nscd, D-Bus, docker, the Nix daemon '
       + 'socket, /etc, /usr, /var, X11 or this repository exists (but a directory on the path down to the build '
       + `directory, /var only: ${allowed.length ? `/var holding ${JSON.stringify(i.var)}` : 'none'}), /home holds only that path (${JSON.stringify(i.home)}), `
       + `/tmp is empty but for it (${JSON.stringify(i.tmp)}) and /nix/store holds the closure alone (${i.nixStore} of `
       + `${prereq.closure.length} paths); CONTROL: outside, ${seenOutside.length} of them exist `
       + `(NOT MEASURED, absent on this host as well: ${notMeasured.join(', ') || 'none'})`,
       hidden.length === 12 && absent.length === 12 - allowed.length && absent.every((p) => i.visible[p] === false)
       && (allowed.length === 0 || JSON.stringify(i.var) === JSON.stringify(below('/var')))
       && JSON.stringify(i.home ?? []) === JSON.stringify(below('/home'))
       && Array.isArray(i.tmp) && JSON.stringify(i.tmp) === JSON.stringify(below('/tmp'))
       && i.nixStore === prereq.closure.length
       && o.visible?.['/etc'] === true && o.visible?.[repoDir] === true && o.visible?.['/nix/var/nix/daemon-socket/socket'] !== undefined);
    ck(`sandbox writes: inside, the read-write package directory takes a file (${i.rw}, and it is there outside: `
       + `${existsSync(join(rwDir, 'written-inside'))}) and the read-only build directory refuses one (${i.ro}); `
       + `CONTROL: outside, the same read-only directory takes it (${o.ro})`,
       i.rw === 'written' && existsSync(join(rwDir, 'written-inside')) && i.ro === 'EROFS' && o.ro === 'written');
    // bubblewrap sets PWD itself (to the --chdir directory). A host that traces every exec by
    // preloading a library re-adds that library's two variables to each new process, bwrap's
    // child included; they are named here, accepted only with this process's own values, and
    // the library they name is not inside the sandbox, so nothing is preloaded there.
    const HOST_TRACING = ['LD_PRELOAD', 'AH_CMDTRACE_SOCKET'];
    const want = [...Object.keys(env), 'PWD'].sort();
    const extra = (i.env ?? []).filter((k) => !want.includes(k));
    ck(`sandbox environment: inside, the environment is the one set plus bwrap's PWD (${JSON.stringify(want)}`
       + `${extra.length ? `, and this host's exec tracing: ${extra.join(', ')}, its library not visible inside: ${!i.preloadVisible}` : ''}); `
       + 'two variables of the caller\'s handed to bubblewrap (SUI_SELFTEST_CANARY, SUI_SELFTEST_CANARY_2) do not reach it',
       Array.isArray(i.env) && want.every((k) => i.env.includes(k))
       && extra.every((k) => HOST_TRACING.includes(k) && process.env[k] !== undefined) && i.preloadVisible === false
       && !i.env.includes('SUI_SELFTEST_CANARY') && !i.env.includes('SUI_SELFTEST_CANARY_2'));
    rmSync(work, { recursive: true, force: true });
  }
}

// ── §11d THE FETCH CLIENTS' SANDBOX, FOR REAL ──────────────────────────────────────────
// bubblewrap itself, with the production argument list of the egress clients (`egressArgv`,
// `egressSandbox`, `openEgress`), a Node from the Nix store and, for the git arms, the git on
// PATH when it is a Nix store path (each bound by its own runtime closure, as in production).
// No stub: the probe's observations are the kernel's answers inside the namespaces, and the
// fetch and git arms run the production clients through the production proxy to servers this
// suite starts on the host's loopback — an HTTPS server presenting the selftest certificate,
// and git's own smart-HTTP server (`git http-backend`, https://git-scm.com/docs/git-http-backend)
// behind it — with the proxy's seams set as §10's proxy arms set them (address rule narrowed to
// 127.0.0.1, upstream port the server's). Nothing leaves the host. Skipped by name as NOT
// MEASURED where bubblewrap, user namespaces or a Nix `node` are unavailable (the git arms also
// without a Nix `git`), and with SUI_SELFTEST_REQUIRE_SANDBOX=1 such a run FAILS instead.
// What §11e needs of §11d's sandbox: the options to make it with, or why it cannot be made.
let sandboxForDeepTmp = null;
test('§11d the fetch clients\' sandbox: no route out but the egress proxy, made by bubblewrap for real');
{
  const prereq = (() => {
    if (PLATFORM !== 'linux') return { skip: `NOT MEASURED on ${PLATFORM}: bubblewrap needs Linux namespaces` };
    const b = pinnedExecutable(process.env.SUI_SANDBOX_BWRAP, 'bubblewrap (SUI_SANDBOX_BWRAP)');
    if (b.refusal) return { skip: `NOT MEASURED: ${b.refusal}` };
    const node = [process.execPath, process.env.SUI_SANDBOX_PROBE_NODE]
      .find((p) => { try { return p && realpathSync(p).startsWith('/nix/store/'); } catch { return false; } });
    if (node === undefined) return { skip: 'NOT MEASURED: no node from the Nix store to run the clients with (SUI_SANDBOX_PROBE_NODE)' };
    let git = null;
    try { git = realpathSync(gitBinary()).startsWith('/nix/store/') ? gitBinary() : null; } catch { git = null; }
    return { bwrap: b.path, node, git };
  })();
  const sandboxOpts = prereq.skip ? null : { bwrap: prereq.bwrap, node: prereq.node };
  const sb = sandboxOpts ? await egressSandbox(sandboxOpts) : null;
  const skipWhy = prereq.skip ?? (sb.refusal ? `NOT MEASURED: ${sb.refusal}` : null);
  sandboxForDeepTmp = skipWhy ? { skip: skipWhy } : { sandboxOpts };
  const ARMS = ['egress sandbox network namespace', 'egress sandbox route', 'egress sandbox fetch', 'egress sandbox fetch refused',
                'egress sandbox git', 'egress sandbox git refused'];
  const GIT_ARMS = ARMS.slice(4);
  const skipArms = (names, why) => {
    for (const a of names) { skips.count++; skips.names.push(a); console.error(`  SKIP  (${why}): ${a}`); }
    if (process.env.SUI_SELFTEST_REQUIRE_SANDBOX === '1') {
      failed++;
      console.error(`  FAIL  SUI_SELFTEST_REQUIRE_SANDBOX=1, and ${names.length} egress sandbox arm(s) were NOT MEASURED (${why})`);
    }
  };
  if (skipWhy) {
    skipArms(ARMS, skipWhy);
  } else {
    const probeDir = privateScratch('sui-egress-probe-selftest');
    const FILE_URL = 'https://raw.githubusercontent.com/o/r/0000000000000000000000000000000000000000/Move.toml';
    const onlyLoop = (a) => a === '127.0.0.1';
    const loop = async () => [{ address: '127.0.0.1', family: 4 }];
    const echo = createNetServer((sock) => { sock.on('error', () => {}); sock.on('data', (c) => sock.write(c)); });
    await new Promise((ok) => echo.listen(0, '127.0.0.1', ok));
    const echoPort = echo.address().port;
    const httpsHits = [];
    const site = createHttpsServer(TEST_TLS, (req, res) => { httpsHits.push(req.headers.host); res.end('SITE'); });
    await new Promise((ok) => site.listen(0, '127.0.0.1', ok));
    try {
      // The probe: the network namespace it is in, the interfaces it has, a direct TCP connect
      // to the host's echo listener and to TEST-NET-1, and the same exchange through the proxy
      // with the fetch child's own tunnel client (bound in by `egressArgv`).
      const probe = join(probeDir, 'probe.mjs');
      writeFileSync(probe, `import net from 'node:net'; import os from 'node:os'; import fs from 'node:fs';
const [where, port, socketPath, child] = process.argv.slice(2);
const connect = (host, p) => new Promise((ok) => { const s = net.connect({ host, port: p, timeout: 3000 });
  s.on('connect', () => { s.destroy(); ok('connected'); }); s.on('error', (e) => ok(e.code)); s.on('timeout', () => { s.destroy(); ok('timeout'); }); });
const out = { netns: fs.readlinkSync('/proc/self/ns/net'), interfaces: Object.keys(os.networkInterfaces()).sort(),
              direct: await connect('127.0.0.1', Number(port)) };
if (where === 'inside') {
  out.testnet = await connect('192.0.2.1', 443);
  const { openTunnel } = await import(child);
  out.viaProxy = await openTunnel(socketPath, 'github.com').then((t) => new Promise((ok) => {
    t.once('data', (d) => { t.destroy(); ok(String(d)); }); t.write('ping'); }), (e) => 'error: ' + e.message);
}
process.stdout.write(JSON.stringify(out));
`);
      const pxProbe = await startEgressProxy({ resolve: loop, addressAllowed: onlyLoop, upstreamPort: echoPort, log: () => {} });
      const runNode = (file, args) => runProcess(file, args, { env: {}, timeoutMs: 60_000 });
      const inside = await runNode(sb.bwrap, egressArgv({ closure: sb.closure, socketDir: pxProbe.dir, ro: [probeDir],
        argv: [sb.node, probe, 'inside', String(echoPort), pxProbe.socketPath, CHILD_SCRIPT] }));
      const outside = await runNode(sb.node, [probe, 'outside', String(echoPort), pxProbe.socketPath, CHILD_SCRIPT]);
      await pxProbe.close();
      const parse = (r) => { try { return JSON.parse(r.stdout); } catch { return { error: `${r.code}: ${r.stderr.trim().split('\n').pop()}` }; } };
      const i = parse(inside);
      const o = parse(outside);
      const hostNs = readlinkSync('/proc/self/ns/net');
      ck(`egress sandbox network namespace (ANTI-VACUITY): inside, the clients run in a NEW network namespace (${i.netns} `
         + `vs this process's ${hostNs}) whose only interface is ${JSON.stringify(i.interfaces)}; CONTROL: the same probe outside `
         + `is in this process's (${o.netns}, ${JSON.stringify(o.interfaces)})`,
         typeof i.netns === 'string' && /^net:\[\d+\]$/.test(i.netns) && i.netns !== hostNs
         && JSON.stringify(i.interfaces) === '["lo"]' && o.netns === hostNs);
      ck(`egress sandbox route: inside, a direct TCP connect to a listener the host reaches fails (${i.direct}) and so does one to `
         + `TEST-NET-1 (${i.testnet}); NEGATIVE CONTROL: the same exchange through the proxy's socket reaches that listener `
         + `('${i.viaProxy}'), as the direct connect does outside (${o.direct})`,
         i.direct !== undefined && i.direct !== 'connected' && i.testnet !== undefined && i.testnet !== 'connected'
         && i.viaProxy === 'ping' && o.direct === 'connected' && pxProbe.tunnels.length === 1);

      // The production fetch client in the sandbox, through the proxy, to the HTTPS server.
      const egressFor = (proxy) => openEgress({ sandbox: sandboxOpts, trustPem: TEST_CA,
        proxy: { upstreamPort: site.address().port, log: () => {}, ...proxy } });
      const egOk = egressFor({ resolve: loop, addressAllowed: onlyLoop });
      const fetched = await fetchLimited(FILE_URL, { resolve: loop, addressAllowed: onlyLoop, transport: egOk.transport })
        .then((b) => b.toString(), (e) => `error: ${e.message}`);
      const okTunnels = (await egOk.proxy()).tunnels.map((x) => `${x.host}->${x.address} ${x.bytes}B`);
      await egOk.close();
      ck(`egress sandbox fetch: fetchLimited through the sandboxed Node client and the proxy reads the HTTPS server ('${fetched}', `
         + `Host '${httpsHits[0]}'), over the one tunnel the proxy opened (${okTunnels.join(', ')})`,
         fetched === 'SITE' && httpsHits.length === 1 && httpsHits[0] === 'raw.githubusercontent.com' && okTunnels.length === 1);
      const egNo = egressFor({ resolve: loop });
      const refusedFetch = await fetchLimited(FILE_URL, { resolve: loop, addressAllowed: onlyLoop, transport: egNo.transport })
        .then((b) => `fetched ${b}`, (e) => e.message);
      const noPx = await egNo.proxy();
      await egNo.close();
      ck(`egress sandbox fetch refused: the same fetch with the proxy under the production address rule fails ('${refusedFetch}') `
         + 'and the server sees no request: the client has no other way to it',
         /egress proxy refused CONNECT raw\.githubusercontent\.com:443.*non-public/.test(refusedFetch)
         && httpsHits.length === 1 && noPx.tunnels.length === 0 && noPx.refusals.length === 1);

      // git in the sandbox, through the bridge and the proxy, to git's own smart-HTTP server.
      if (prereq.git === null) {
        skipArms(GIT_ARMS, 'NOT MEASURED: the git on PATH is not a Nix store path, so its closure cannot be bound');
      } else {
        const gitRoot = privateScratch('sui-egress-gitsrv-selftest');
        const gEnv = hostGitEnv({ PATH: process.env.PATH ?? '', HOME: gitRoot,
                       GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_AUTHOR_DATE: '1700000000 +0000',
                       GIT_COMMITTER_NAME: 'C', GIT_COMMITTER_EMAIL: 'c@example.com', GIT_COMMITTER_DATE: '1700000000 +0000' });
        const hg = (args, input) => execFileSync(prereq.git, args, { env: gEnv, input }).toString('latin1').trim();
        const srvRepo = join(gitRoot, 'acme', 'pkg');
        mkdirSync(srvRepo, { recursive: true });
        hg(['init', '-q', '--bare', srvRepo]);
        hg(['-C', srvRepo, 'config', 'uploadpack.allowFilter', 'true']);
        hg(['-C', srvRepo, 'config', 'uploadpack.allowAnySHA1InWant', 'true']);
        const blob = hg(['-C', srvRepo, 'hash-object', '-w', '--stdin'], '[package]\nname = "P"\n');
        const pkgTree = hg(['-C', srvRepo, 'mktree'], `100644 blob ${blob}\tMove.toml\n`);
        const rootTree = hg(['-C', srvRepo, 'mktree'], `040000 tree ${pkgTree}\tpkg\n`);
        const commit = hg(['-C', srvRepo, 'commit-tree', rootTree, '-m', 'p']);
        hg(['-C', srvRepo, 'tag', 'v1', commit]);
        const backend = join(hg(['--exec-path']), 'git-http-backend');
        const gitHits = [];
        const gitSrv = createHttpsServer(TEST_TLS, (req, res) => {
          const u = new URL(req.url, 'https://github.com');
          gitHits.push(`${req.method} ${u.pathname}`);
          const cgi = execFileCb(backend, [], { encoding: 'buffer', maxBuffer: 64 << 20, env: hostGitEnv({
            GIT_PROJECT_ROOT: gitRoot, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1),
            REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] ?? '', REMOTE_ADDR: '127.0.0.1',
            HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '', GIT_PROTOCOL: req.headers['git-protocol'] ?? '',
            HOME: gitRoot }) }, (err, stdout) => {
            const at = stdout.indexOf('\r\n\r\n');
            if (err || at < 0) { res.writeHead(500); res.end(); return; }
            let status = 200;
            for (const line of stdout.subarray(0, at).toString('latin1').split('\r\n')) {
              const k = line.slice(0, line.indexOf(':'));
              const v = line.slice(line.indexOf(':') + 1).trim();
              if (/^status$/i.test(k)) status = parseInt(v, 10); else res.setHeader(k, v);
            }
            res.writeHead(status);
            res.end(stdout.subarray(at + 4));
          });
          req.pipe(cgi.stdin);
        });
        await new Promise((ok) => gitSrv.listen(0, '127.0.0.1', ok));
        const gitCacheDir = privateScratch('sui-egress-gitcache-selftest');
        const gitEgress = (proxy) => openEgress({ sandbox: sandboxOpts,
          proxy: { upstreamPort: gitSrv.address().port, log: () => {}, ...proxy } });
        try {
          const egGit = gitEgress({ resolve: loop, addressAllowed: onlyLoop });
          const tree = await gitTree({ owner: 'acme', repo: 'pkg', revision: 'v1', path: 'pkg', cacheDir: gitCacheDir,
            resolve: loop, addressAllowed: onlyLoop, caBundles: [TEST_CA_FILE], egress: egGit })
            .catch((e) => ({ error: e.message }));
          const gitTunnels = (await egGit.proxy())?.tunnels ?? [];
          await egGit.close();
          ck(`egress sandbox git: gitTree's ls-remote and tree fetch run in the sandbox and reach git's server through the bridge `
             + `and the proxy (${gitTunnels.length} tunnel(s), server saw ${JSON.stringify(gitHits)}), answering the tag's commit `
             + `and the package's tree (${tree.error ?? `${tree.commit?.slice(0, 12)}, ${tree.entries?.map((e) => e.path)}`})`,
             tree.commit === commit && JSON.stringify(tree.entries?.map((e) => [e.path, e.blobId])) === JSON.stringify([['pkg/Move.toml', blob]])
             && gitTunnels.length >= 2 && gitTunnels.every((x) => x.host === 'github.com' && x.address === '127.0.0.1')
             && gitHits.some((h) => h === 'GET /acme/pkg/info/refs') && gitHits.some((h) => h === 'POST /acme/pkg/git-upload-pack'));
          const hits0 = gitHits.length;
          const egGitNo = gitEgress({ resolve: loop });
          const noTree = await gitResolveRevision({ owner: 'acme', repo: 'pkg', revision: 'v1', cacheDir: gitCacheDir,
            resolve: loop, addressAllowed: onlyLoop, caBundles: [TEST_CA_FILE], egress: egGitNo })
            .then((c) => `resolved ${c}`, (e) => String(e.stderr ?? e.message).trim().split('\n').pop());
          const noGitPx = await egGitNo.proxy();
          await egGitNo.close();
          ck(`egress sandbox git refused: the same listing with the proxy under the production address rule fails ('${noTree}') `
             + 'and git\'s server sees no request',
             !noTree.startsWith('resolved') && gitHits.length === hits0 && noGitPx.tunnels.length === 0
             && noGitPx.refusals.length >= 1 && noGitPx.refusals.every((x) => /non-public/.test(x.reason)));
        } finally {
          await new Promise((ok) => gitSrv.close(ok));
          for (const d of [gitRoot, gitCacheDir]) rmSync(d, { recursive: true, force: true });
        }
      }
    } finally {
      await new Promise((ok) => echo.close(ok));
      await new Promise((ok) => site.close(ok));
      rmSync(probeDir, { recursive: true, force: true });
    }
  }
}

// ── §11e A DEEP TEMPORARY DIRECTORY, COUNTED APART ──────────────────────────────────────
// A UNIX socket path holds at most `MAX_SOCKET_PATH` (103) bytes on every platform the tooling
// runs on. The proxy's socket used to sit under TMPDIR, so a deep TMPDIR — a self-hosted CI
// runner's RUNNER_TEMP, a nested scratch directory on a developer's machine — left no room for
// it and every fetch was refused. These arms set TMPDIR and RUNNER_TEMP to a private directory
// whose path alone leaves no room, and run the production proxy with no socket seam, then the
// sandboxed fetch client through it as §11d does. The sandboxed arm is skipped by name as NOT
// MEASURED where §11d's arms are (and counted, as theirs are), and FAILS the suite then under
// SUI_SELFTEST_REQUIRE_SANDBOX=1.
test('§11e a deep temporary directory: the egress proxy\'s socket path stays within the limit');
{
  const bytes = (p) => Buffer.byteLength(String(p));
  const top = privateScratch('sui-egress-deep-tmp-selftest');
  let deep = top;
  while (bytes(join(deep, 'egress-XXXXXX', 'egress.sock')) <= MAX_SOCKET_PATH + 8) deep = join(deep, 'a-deep-temporary-directory');
  mkdirSync(deep, { recursive: true, mode: 0o700 });
  const underDeep = join(realpathSync(deep), 'egress-XXXXXX', 'egress.sock');
  const saved = { TMPDIR: process.env.TMPDIR, RUNNER_TEMP: process.env.RUNNER_TEMP };
  const loop = async () => [{ address: '127.0.0.1', family: 4 }];
  const onlyLoop = (a) => a === '127.0.0.1';
  const echo = createNetServer((sock) => { sock.on('error', () => {}); sock.on('data', (c) => sock.write(c)); });
  await new Promise((ok) => echo.listen(0, '127.0.0.1', ok));
  const site = createHttpsServer(TEST_TLS, (req, res) => res.end('SITE'));
  await new Promise((ok) => site.listen(0, '127.0.0.1', ok));
  try {
    process.env.TMPDIR = deep;
    process.env.RUNNER_TEMP = deep;
    ck(`ANTI-VACUITY: TMPDIR and RUNNER_TEMP name a private directory of ${bytes(deep)} bytes, under which the socket `
       + `would be ${bytes(underDeep)} bytes, over the ${MAX_SOCKET_PATH} a UNIX socket path may hold`,
       tmpdir() === deep && bytes(underDeep) > MAX_SOCKET_PATH);

    // The production proxy, no socket seam: where does it put the socket, and does it work?
    const made = await (async () => {
      const px = await startEgressProxy({ resolve: loop, addressAllowed: onlyLoop, upstreamPort: echo.address().port, log: () => {} });
      const st = lstatSync(px.dir);
      const sockSt = lstatSync(px.socketPath);
      const echoed = await openTunnel(px.socketPath, 'github.com').then((t) => new Promise((ok) => {
        t.once('data', (d) => { t.destroy(); ok(String(d)); }); t.write('ping'); }), (e) => `error: ${e.message}`);
      await px.close();
      return { px, st, sockSt, echoed, removed: !existsSync(px.dir) };
    })().catch((e) => ({ error: e.message }));
    ck(`with TMPDIR deep, the proxy makes its socket where it fits (${made.px?.socketPath ?? made.error}, `
       + `${bytes(made.px?.socketPath ?? '')} bytes), in a fresh directory under /tmp (0700, this user's; socket 0600); a `
       + `tunnel through it reaches the origin ('${made.echoed}'), and close() removes the directory`,
       made.error === undefined && bytes(made.px.socketPath) <= MAX_SOCKET_PATH
       && dirname(made.px.dir) === realpathSync('/tmp') && !made.px.socketPath.startsWith(deep)
       && made.st.isDirectory() && !made.st.isSymbolicLink() && made.st.uid === process.getuid()
       && (made.st.mode & 0o777) === 0o700 && made.sockSt.isSocket() && (made.sockSt.mode & 0o777) === 0o600
       && made.echoed === 'ping' && made.removed);

    // The sandboxed fetch client, through that proxy, as §11d's fetch arm runs it.
    const sbx = sandboxForDeepTmp ?? { skip: 'NOT MEASURED: §11d did not run' };
    if (sbx.skip) {
      const arm = 'egress sandbox fetch with a deep TMPDIR';
      skips.count++;
      skips.names.push(arm);
      console.error(`  SKIP  (${sbx.skip}): ${arm}`);
      if (process.env.SUI_SELFTEST_REQUIRE_SANDBOX === '1') {
        failed++;
        console.error(`  FAIL  SUI_SELFTEST_REQUIRE_SANDBOX=1, and the arm '${arm}' was NOT MEASURED`);
      }
    } else {
      const eg = openEgress({ sandbox: sbx.sandboxOpts, trustPem: TEST_CA,
        proxy: { upstreamPort: site.address().port, resolve: loop, addressAllowed: onlyLoop, log: () => {} } });
      const fileUrl = 'https://raw.githubusercontent.com/o/r/0000000000000000000000000000000000000000/Move.toml';
      const fetched = await fetchLimited(fileUrl, { resolve: loop, addressAllowed: onlyLoop, transport: eg.transport })
        .then((b) => b.toString(), (e) => `error: ${e.message}`);
      const px = await eg.proxy()?.catch((e) => ({ error: e.message }));
      await eg.close().catch(() => {});
      ck(`with TMPDIR deep, the sandboxed fetch client reads the HTTPS server through the proxy's socket, bound into the `
         + `sandbox at ${px?.socketPath ?? px?.error} ('${fetched}'), and the socket's directory is removed after`,
         fetched === 'SITE' && typeof px?.socketPath === 'string' && bytes(px.socketPath) <= MAX_SOCKET_PATH
         && !existsSync(px.dir));
    }

    // Only the deep directory to choose from: a clear refusal naming the path and its length.
    const tooDeep = await startEgressProxy({ socketBases: [deep], log: () => {} })
      .then(async (p) => { await p.close(); return 'accepted'; }, (e) => e);
    const msg = tooDeep instanceof Error ? tooDeep.message : String(tooDeep);
    ck(`with only a directory too deep to hold the socket, starting the proxy is REFUSED with an error naming the socket `
       + `path and its length, never truncated and never a crash, and nothing is made there — '${msg}'`,
       tooDeep instanceof Error && msg.startsWith('egress proxy refused: ') && msg.includes(`'${underDeep}', ${bytes(underDeep)} bytes`)
       && msg.includes(`holds at most ${MAX_SOCKET_PATH} bytes`) && readdirSync(deep).length === 0);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise((ok) => echo.close(ok));
    await new Promise((ok) => site.close(ok));
    rmSync(top, { recursive: true, force: true });
  }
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

test('§12 a package is keyed by the digest of its modules, not by its storage id');
{
  // The system packages are upgraded IN PLACE: one storage id, another module set. A
  // capture spanning an upgrade holds two texts of one module under one id, and every
  // trace of a class is addressed under the one bundle its id names, so the id has to
  // follow the code. Built inputs: the file records `sui replay` paths produce.
  const P = '0x0000000000000000000000000000000000000000000000000000000000000002';
  const v1 = [{ path: `${P}/bytecode/coin.mvb`, package: P, text: 'coin v1' },
              { path: `${P}/bytecode/clock.mvb`, package: P, text: 'clock' },
              { path: 'transaction.mvb', package: null, text: null }];
  const v2 = v1.map((f) => (f.path.endsWith('coin.mvb') ? { ...f, text: 'coin v2' } : f));
  const a = packageClassIds(v1).get(P);
  ck('one storage id with another module text is another class id (an in-place upgrade)',
     /^0x[0-9a-f]{64}$/.test(a) && a !== packageClassIds(v2).get(P));
  ck('CONTROL: the same modules in another order are the same class id',
     a === packageClassIds([...v1].reverse()).get(P));
  ck('the textless fallback belongs to no package and gets no class id',
     packageClassIds(v1).size === 1);
}

// The count is a LITERAL because `refusal-selftest.mjs` reads it out of this line and
// cross-checks it against the Justfile header and ci.yml. Arms skipped by name on this
// platform are added to what ran, never counted as passes.
const skipped = skips.count;
if (asserted + skipped !== 247) {
  console.error(`ASSERTION COUNT IS ${asserted} run + ${skipped} skipped, EXPECTED 247 — a case was added, `
    + 'removed or skipped without its name.');
  failed++;
} else {
  console.error(`assertion count: ${asserted} run + ${skipped} skipped = ${asserted + skipped} (as declared)`
    + `${skipped ? ` — skipped on ${PLATFORM}: ${skips.names.join('; ')}` : ''}`);
}
if (failed) { console.error(`FAIL — ${failed} problem(s)`); process.exit(1); }
console.error(skipped ? `self-test: PASS, ${skipped} arm(s) SKIPPED on ${PLATFORM} (not passes)` : 'self-test: PASS');
