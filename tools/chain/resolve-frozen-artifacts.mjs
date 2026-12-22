#!/usr/bin/env node
// resolve-frozen-artifacts.mjs — WHAT A CAPTURE WOULD HAVE MEASURED, ASKED AFTERWARDS.
//
// ── WHY THIS EXISTS ───────────────────────────────────────────────────────────────────
//
// Every transaction in `client/fixtures/chain/` reads `declaredRung: 3,
// stepsPositioned: 0` and carries NO `artifacts` key. Read carelessly that is a finding
// about Aztec contracts. It is not: those captures were taken with a runtime that predates
// off-chain artifact resolution, so nothing in them ever asked whether a contract's sources
// could be proved. `artifacts` is absent precisely so that "nobody looked" stays
// distinguishable from "looked and proved nothing" — see `lib/replay.mjs` — but an absent
// key only says WHICH question was not asked, never what its answer would have been.
//
// The obvious way to find out is to capture the transaction again. That is impossible and
// permanently so: `getTxByHash` is a mempool query and the body is hard-deleted at
// finalization (CHAIN-CAPTURE.md §1). Measured 2026-09-01, all eight frozen transactions
// answer `null` there while `getTxEffect` still answers, which is the pruning, not an
// outage.
//
// So the question is asked WITHOUT the transaction. Three facts survive pruning:
//
//   1. the prepared `.ct` container, which interned the address of every contract the
//      execution entered;
//   2. the contract INSTANCE at that address, which the node still serves — instances are
//      world state, not mempool;
//   3. the contract CLASS behind it, likewise, and it is the class that carries
//      `artifactHash` and `packedBytecode`.
//
// Given those three, `resolveContractArtifact` — the EXACT function the replay driver calls,
// imported from the runtime rather than restated here — decides the same way it would have
// decided during the capture.
//
// ── WHAT THIS IS NOT ──────────────────────────────────────────────────────────────────
//
// **IT DOES NOT PRODUCE A RECORDING AND MUST NEVER BE READ AS ONE.** A resolution says an
// artifact is provably this class's; a rung-1 RECORDING additionally requires the step
// stream to have been written against that artifact's debug map, and that needs the
// transaction body. So a `resolved: true` here means "this contract's sources are provable
// and this capture never asked", which is a fact about the corpus. It does not turn the
// frozen container into a source-level one — `ingest.nim` still reads `recording.sourceLevel`
// out of the snapshot and out of nothing else, so no output of this tool can raise it.
//
// **IT NEVER WRITES A SNAPSHOT.** `snapshot.json` and the `ct/` containers are opened
// read-only and always will be: the captures are irreplaceable — the bodies behind them are
// pruned — so the tool that interrogates them may not be able to damage them even by mistake.
//
// THIS PARAGRAPH USED TO READ "IT WRITES NOTHING", AND `--write` IS THE CORRECTION.
// Reporting the answer to a terminal and leaving the published site saying `Not checked` for
// every transaction meant the corpus knew something the product did not. `--write` emits a
// SIDECAR — `artifact-resolution.json`, beside the capture, never inside it — carrying its own
// `measuredAt` and the resolver's own commit, and `ingest.nim` consumes it only where the
// capture recorded no answer of its own and marks every entry `measuredPostHoc`. The
// read-only guarantee above is unchanged, because the freeze is a different file.
//
// A BINDING IS FILLED, NEVER REPLACED. Where a capture's artifact entry states no binding,
// `ingest.nim` may take this sidecar's binding and pin for the class, and only when the
// entry's class id, artifact hash and debug digest equal the capture's, the entry carries
// the runtime's own `admitted: true`, and the current `source-display.json` admits the pin.
// So each entry carries `debugDigest`, `admitted` and `verifiedWith` as the runtime recorded
// them, and `measuredBy.runtimeCommit` names the exact, clean runtime revision: the ingest
// reads a sidecar only from a revision `tools/chain/sidecar-runtimes.json` lists, and
// `--write` refuses a dirty runtime.
//
// ── USAGE ─────────────────────────────────────────────────────────────────────────────
//
//   node --experimental-strip-types tools/chain/resolve-frozen-artifacts.mjs \
//     --runtime <path-to-aztec-avm-runtime> [--snapshot <dir>]... [--json] [--write]
//
// `--runtime` must be a checkout whose `replay/src/artifact_resolution.ts` exists; a runtime
// without it is refused BY NAME rather than reported as "nothing resolved", because those
// two readings are the entire subject of this file.

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
// §5.3's facts this producer states: a bundle's language, a stream's schema token.
import { POSITION_LANGUAGE, POSITION_STREAM_SCHEMA } from './lib/producer-facts.mjs';
// The binding rule for what this tool writes: bundles and positions only for a class the
// runtime calls source level, every record carrying the runtime's binding and pin.
import { artifactEntryOf, bindingFieldsOf, bundlesOf, debugInfoOf, resolvedFieldsOf,
         sidecarRuntimeCommitOf, sourceFilesOf, sourceLevelOf, verifierFor }
  from './lib/frozen-bundles.mjs';
// The executed class of each address, never the current one (Source-Resolution §4.4).
import { executedClassIdFor, classAnswerIsTheClass, executedClassDoubt } from './lib/executed-class.mjs';
import { runtimeCommitAt } from './lib/runtime-commit.mjs';
import { recomputeClasses, socketRecomputer, recomputedClassProblem, RecomputeFailed } from './lib/recompute-client.mjs';

const argv = process.argv.slice(2);
// --endpoint <chain>=<url>, repeatable: the node to re-ask for each chain (§4.9: a snapshot no
// longer names its own).
const endpointFor = (chain) => {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--endpoint') continue;
    const v = argv[i + 1] ?? '';
    const eq = v.indexOf('=');
    if (eq > 0 && v.slice(0, eq) === chain) return v.slice(eq + 1);
  }
  return undefined;
};
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};
const args = (name) => argv.flatMap((a, i) => (a === `--${name}` ? [argv[i + 1]] : []))
  .filter(Boolean);
const asJson = argv.includes('--json');
// `--write` emits the SIDECAR, and the word sidecar is the whole design.
//
// `snapshot.json` is not opened for writing here and must never be: §6's freeze is
// irreplaceable, the bodies behind it are pruned, and a tool that could damage it by mistake
// is a tool that eventually does. So the answer lands BESIDE the capture, in
// `artifact-resolution.json`, carrying its own provenance — when it was measured, by which
// resolver, and against which runtime — precisely so that a consumer can tell a post-hoc
// answer from one the capture itself recorded. `ingest.nim` reads it under exactly that
// distinction and republishes it marked; it may not become a recording, and §6.1's rule that
// a resolution is not a recording is enforced there rather than assumed here.
const asWrite = argv.includes('--write');
const die = (m) => { console.error(`resolve-frozen-artifacts: ${m}`); process.exit(2); };

// --recompute-socket <path>: THE CLASS RECOMPUTATION, for a class the node no longer serves
// (Source-Resolution §4.4, "where the class comes from"). The class is asked of the recomputation
// unit over its socket (`lib/recompute-client.mjs`, `socketRecomputer`); the unit runs the
// runtime's release recomputer with fixed arguments, and this process never starts it itself.
// Without the option a class the node does not serve stays unanswered, as before, and its
// transaction is written `artifacts: null`: until a host runs the unit, such a class is withheld.
for (const retired of ['recompute-unit', 'recompute-dir']) {
  if (argv.includes(`--${retired}`)) {
    die(`--${retired} is retired: the recomputation unit is reached over its socket, `
      + '--recompute-socket <path>, and no file is shared with it');
  }
}
// The option is parsed strictly: a path missing, given as `--recompute-socket=<path>`, or given
// twice is refused, because the generic parser would read each of those as "no recomputer", and a
// run meant to recompute would then quietly withhold every class it was meant to answer.
if (argv.some((a) => a.startsWith('--recompute-socket='))) {
  die('--recompute-socket takes its path as the next argument; the `=` form is not read');
}
if (argv.filter((a) => a === '--recompute-socket').length > 1) die('--recompute-socket is given more than once');
{
  const i = argv.indexOf('--recompute-socket');
  if (i >= 0 && (argv[i + 1] === undefined || argv[i + 1].startsWith('--'))) {
    die('--recompute-socket needs a socket path');
  }
}
const recomputeSocket = arg('recompute-socket');
const recomputer = recomputeSocket === undefined ? null
  : socketRecomputer({ socketPath: recomputeSocket });
/** executed class id -> the unit's answer, so each class is recomputed once per run. */
const recomputed = new Map();
async function recomputedClass(classId) {
  const id = classId.toLowerCase();
  if (!recomputed.has(id)) {
    try {
      recomputed.set(id, (await recomputeClasses([id], recomputer)).get(id));
    } catch (e) {
      // THE RUN STOPS. A recomputation that failed as a whole (no recomputer, a wrong exit, a
      // malformed answer) has not answered, and writing on would publish its classes as ones the
      // node does not serve, which is a different fact.
      if (e instanceof RecomputeFailed) die(`recomputing ${id}: ${e.message}`);
      throw e;
    }
  }
  return recomputed.get(id);
}

const runtime = arg('runtime', process.env.AZTEC_RUNTIME);
if (!runtime) die('--runtime <path-to-aztec-avm-runtime> is required. This repository carries '
  + 'no resolver and will not restate one: a second spelling of the proof would be a rule that '
  + 'can disagree with the one the driver actually uses.');
for (const f of ['replay/src/artifact_resolution.ts', 'replay/tools/artifact_sources.mjs',
                 'ct-host/src/source_map.ts']) {
  if (!existsSync(join(runtime, f))) {
    die(`${runtime} has no ${f}. This runtime CANNOT resolve artifacts, which is a different `
      + 'fact from "it resolved none" and must not be reported as one. Point --runtime at a '
      + 'checkout that carries the resolver.');
  }
}

// `isSourceLevel` is the runtime's own answer to "may this class's debug information be used";
// a runtime that predates the binding has none, and every class is then bytecode-level
// (`lib/frozen-bundles.mjs` `sourceLevelOf`).
const { resolveContractArtifact, isSourceLevel } =
  await import(pathToFileURL(join(runtime, 'replay/src/artifact_resolution.ts')).href);
const runtimeSources =
  await import(pathToFileURL(join(runtime, 'replay/tools/artifact_sources.mjs')).href);
const { liveChainProviders } = runtimeSources;
// WHAT VERIFIES A CANDIDATE: the runtime's per-major loaders where it exports them, and its one
// `artifactCrypto` otherwise. A release on blocktracer's source-display list that it cannot verify
// is reported by name, here and in `--json`, because its classes then come back unresolved and
// that must not read as "nothing resolved" (`lib/frozen-bundles.mjs` `verifierFor`).
const sourceDisplay = JSON.parse(readFileSync(
  new URL('./source-display.json', import.meta.url), 'utf8'));
const { verifier, unverifiable } = await verifierFor(runtimeSources, sourceDisplay.releases);
for (const u of unverifiable) {
  console.error(`resolve-frozen-artifacts: this runtime cannot verify release ${u.release}: `
    + `${u.why}. Its classes are reported unresolved.`);
}
// THE POSITIONING HALF, AND IT IS THE SAME CLASS THE RECORDER USES.
//
// `recording.ts:429` positions a step with `source.map.positionFor(step.pc)` and nothing else.
// This imports that class rather than restating the lookup, for the reason `--runtime` exists at
// all: a second spelling of the join is a rule that can disagree with the one the driver applies.
const { ContractSourceMap, rungFor } =
  await import(pathToFileURL(join(runtime, 'ct-host/src/source_map.ts')).href);

/** Which Aztecscan deployment a captured chain slug names. The resolver refuses an unknown
 *  chain rather than guessing a base URL, and so does this. */
const SCAN_CHAIN = { aztec: 'aztec-mainnet', 'aztec-testnet': 'aztec-testnet' };

let rpcId = 0;
async function rpc(url, method, params) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  if (!r.ok) throw new Error(`${method}: HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message ?? JSON.stringify(j.error)}`);
  return j.result;
}

/**
 * Every contract address a container interned.
 *
 * A CTFS container stores them as CBOR text strings, and an Aztec address is the only
 * `0x` + 64 lowercase hex string it carries apart from the recording's own `sourcePath`
 * (`/aztec/<txHash>.avm`), which the caller excludes by name. Scanning for the SHAPE rather
 * than parsing CBOR is deliberate: this repository has no CTFS reader, cannot take one as a
 * dependency (the site build is hermetic), and a shape scan that over-matches is safe here —
 * a spurious address is answered "no contract instance" by the node and reported as such,
 * whereas a missed one would silently shrink the set every claim below quantifies over.
 */
function addressesIn(containerPath, txHash) {
  const text = readFileSync(containerPath).toString('latin1');
  return [...new Set([...text.matchAll(/0x[0-9a-f]{64}/g)].map((m) => m[0]))]
    .filter((a) => a !== txHash);
}

const snapshotDirs = args('snapshot');
if (snapshotDirs.length === 0) {
  const root = resolvePath(new URL('../..', import.meta.url).pathname);
  const fixtures = join(root, 'client', 'fixtures', 'chain');
  if (!existsSync(fixtures)) die(`no --snapshot given and ${fixtures} does not exist`);
  for (const name of readdirSync(fixtures).sort()) {
    if (existsSync(join(fixtures, name, 'snapshot.json'))) snapshotDirs.push(join(fixtures, name));
  }
}
if (snapshotDirs.length === 0) die('no snapshot directories to read');

/** The resolver checkout's own commit, recorded into the sidecar (without `--write`).
 *
 * `provenance.runtimeCommit` already says which runtime CAPTURED a snapshot; a post-hoc
 * answer needs the same fact about the runtime that ANSWERED, because the two differ by
 * construction — that difference is the entire reason this tool exists — and a sidecar that
 * did not name its own resolver could not be re-derived or disputed later. Unknown is
 * written as `null` rather than omitted: a missing key reads as "not recorded", and this
 * file's whole subject is that absence and measurement must stay apart. */
function runtimeCommitOf(dir) {
  // Its OWN HEAD or its `.runtime-commit` stamp, never the HEAD of a repository the
  // resolver merely sits inside (`lib/runtime-commit.mjs`).
  return runtimeCommitAt(dir) || null;
}
// WITH `--write`, THE SIDECAR MUST NAME ONE EXACT RUNTIME REVISION. `ingest.nim` reads it only
// from a revision `tools/chain/sidecar-runtimes.json` lists, so a dirty runtime, or one that
// cannot name its commit, is refused here before anything is resolved. The runtime's own
// `runtime_identity.mjs` answers where it has one (a packaged runtime states its commit in
// `AZTEC_AVM_RUNTIME_COMMIT`); otherwise git is asked the same two questions.
async function runtimeIdentityOf(dir) {
  const own = join(dir, 'replay/tools/runtime_identity.mjs');
  if (existsSync(own)) {
    const { runtimeIdentity } = await import(pathToFileURL(own).href);
    if (typeof runtimeIdentity === 'function') return runtimeIdentity();
  }
  const commit = runtimeCommitOf(dir);
  if (commit === null) return { commit: null, dirty: null };
  try {
    const status = execFileSync('git', ['-C', dir, 'status', '--porcelain'],
                                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return { commit, dirty: status.trim() !== '' };
  } catch { return { commit, dirty: null }; }
}
let resolverCommit = runtimeCommitOf(runtime);
if (asWrite) {
  try { resolverCommit = sidecarRuntimeCommitOf(await runtimeIdentityOf(runtime)); }
  catch (e) { die(`refusing to write a sidecar: ${e.message}`); }
}

const rows = [];
let transactions = 0, contracts = 0, resolved = 0;

for (const dir of snapshotDirs) {
  const snap = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8'));
  const chain = snap.provenance?.chain ?? '';
  // A snapshot no longer names its node (no node URL is published, §4.9), so the node to
  // re-ask is given per chain: --endpoint <chain>=<url>. An older snapshot's own is a fallback.
  const url = endpointFor(chain) ?? snap.provenance?.endpoint;
  if (!url) die(`${dir}: no --endpoint ${chain || '<chain>'}=<url> was given and the snapshot names none, so its chain cannot be re-asked`);
  const scanChain = SCAN_CHAIN[chain];
  if (scanChain === undefined) {
    die(`${dir}: no Aztecscan deployment is known for chain '${chain}'. Refusing to guess: a `
      + 'wrong base URL answers 404 for every class, which is indistinguishable from an '
      + 'explorer that holds nothing.');
  }
  const providers = liveChainProviders({ chain: scanChain });
  /** Every transaction this run actually opened, with the address list it interned — kept
   *  so the sidecar can distinguish "answered" from "not reached". A transaction whose
   *  container interned NO address produces no rows at all, and would otherwise vanish from
   *  the grouping and be published as the empty record `[]`, i.e. as "checked, executed no
   *  contract code". That is a different and stronger claim than this run can make. */
  const considered = [];

  for (const t of snap.transactions) {
    if (t.outcome !== 'replayed' && t.outcome !== 'divergent') continue;
    const ct = join(dir, t.container ?? '');
    if (!t.container || !existsSync(ct)) {
      die(`${dir}: ${t.txHash} is ${t.outcome} and its container ${t.container} is missing. `
        + 'A transaction whose container cannot be opened has no address list, and skipping it '
        + 'would shrink the set silently.');
    }
    transactions++;
    const addresses = addressesIn(ct, t.txHash);
    considered.push({ txHash: t.txHash, blockNumber: t.blockNumber, addresses, row: t });
    // The published step stream for this transaction, if the capture derived one. It carries the
    // AVM byte offset per step — the exact key `brillig_locations` uses — which is what makes the
    // positioning below a join over published data rather than a re-execution.
    const insPath = join(dir, 'instructions', `${t.txHash}.json`);
    const listing = existsSync(insPath)
      ? JSON.parse(readFileSync(insPath, 'utf8'))
      : null;
    for (const address of addresses) {
      // THE EXECUTED CLASS, NOT THE CURRENT ONE (lib/executed-class.mjs): the row's own
      // block-pinned record, else a query pinned to the row's block, else a named refusal. An
      // unpinned `aztec_getContract([address])` answers an upgraded contract's LATER class.
      // THE `aztec_` NAMESPACE. A 5.x node serves its API as `aztec_<method>`, the namespace
      // upstream's `createAztecNodeClient` uses and the one the committed capture-time
      // transcripts (fixtures/chain-inputs/aztec/) record; `node_<method>` is not answered there.
      const executed = await executedClassIdFor(t, address,
        (a, block) => rpc(url, 'aztec_getContract', [a, block]));
      if ('refused' in executed) {
        rows.push({ chain, txHash: t.txHash, blockNumber: t.blockNumber, address,
                    refusal: executed.refused, note: executed.detail });
        continue;
      }
      const classId = executed.classId;
      let cc = await rpc(url, 'aztec_getContractClass', [classId]);
      // Where the class came from, when the node did not serve it: the recomputation's own
      // record (release, artifact, tarball hashes, the read-only install). Null for a node answer.
      let classSource = null;
      if (!cc && recomputer !== null) {
        const got = await recomputedClass(classId);
        if ('refused' in got) {
          rows.push({ chain, txHash: t.txHash, blockNumber: t.blockNumber, address, classId,
                      executedClassFrom: executed.from,
                      note: 'the node serves no class for this instance, and recomputing it from a '
                        + `pinned artifact was refused: ${got.refused}` });
          continue;
        }
        // THE CLASS-ID COMMITMENT, before the class is used at all: the id is derived from the
        // answer's own parts with this runtime's functions and must be the executed id, so an
        // answer cannot pair that id with an artifact of its choosing. (The node-answer check
        // below reads the node's registration block, which a recomputed class has none of.)
        const problem = await recomputedClassProblem(classId, got, verifier);
        if (problem !== null) {
          rows.push({ chain, txHash: t.txHash, blockNumber: t.blockNumber, address, classId,
                      executedClassFrom: executed.from,
                      note: 'the node serves no class for this instance, and the recomputed class was '
                        + `refused: ${problem}` });
          continue;
        }
        cc = got.contractClass;
        classSource = got.classSource;
      }
      if (!cc) {
        rows.push({ chain, txHash: t.txHash, blockNumber: t.blockNumber, address, classId,
                    executedClassFrom: executed.from,
                    note: 'the node serves no class for this instance' });
        continue;
      }
      if (classSource === null && !classAnswerIsTheClass(cc, classId, t.blockNumber)) {
        rows.push({ chain, txHash: t.txHash, blockNumber: t.blockNumber, address, classId,
                    executedClassFrom: executed.from,
                    note: `the node answered getContractClass(${classId}) with class ${cc.id}, `
                      + `registered at block ${cc.l2BlockNumber}: not the class executed at block ${t.blockNumber}, refused` });
        continue;
      }
      const packedBytecode = Buffer.isBuffer(cc.packedBytecode)
        ? cc.packedBytecode.toString('base64')
        : cc.packedBytecode?.type === 'Buffer'
          ? Buffer.from(cc.packedBytecode.data).toString('base64')
          : String(cc.packedBytecode);
      const like = {
        id: String(cc.id ?? classId),
        artifactHash: String(cc.artifactHash),
        privateFunctionsRoot: String(cc.privateFunctionsRoot),
        packedBytecode,
      };
      const res = await resolveContractArtifact(address, like, providers, verifier);
      contracts++;
      if (res.resolved) resolved++;
      // WHETHER THIS CLASS'S DEBUG INFORMATION MAY BE USED AT ALL, as the runtime says. A
      // class that is not source level is positioned against nothing and publishes no text.
      const sourceLevel = sourceLevelOf(res, isSourceLevel);

      // ── THE POSITIONING JOIN ─────────────────────────────────────────────────────────────
      //
      // A resolution says the artifact is provably this class's. It does NOT say the recording
      // shows source — that needs each step's pc carried through the artifact's map. The pcs
      // survive (they are in the container and republished in `instructions/`), the map is in
      // the artifact, so the join is computable now, for a transaction whose body is gone.
      //
      // ONE CONTRACT ONLY, and this is a refusal rather than a best effort. `instructions.json`
      // publishes `pc` per step and NOT which contract executed it, so on a transaction that
      // entered two contracts there is no way to say which map a pc belongs to. Positioning it
      // against whichever artifact happens to have resolved would attribute lines from one
      // contract's source to another's steps — a wrong answer that looks exactly like a right
      // one. Every transaction in this corpus enters exactly one contract; a future one that
      // does not gets `positions: null` and the reason, rather than a guess.
      let positions = null;
      if (sourceLevel && listing !== null) {
        if (addresses.length !== 1) {
          positions = { unavailable: `this transaction entered ${addresses.length} contracts and `
            + 'the published step stream does not say which contract executed each step, so a pc '
            + 'cannot be attributed to a map' };
        } else if (!Array.isArray(listing.pc)) {
          positions = { unavailable: 'the published step stream carries no pc column' };
        } else {
          const a = res.artifact;
          const paths = [];
          const map = new ContractSourceMap(a.debugInfo, a.bytecode.length, a.files,
            (p) => { paths.push(p); return paths.length - 1; });
          const pathId = [], line = [], column = [];
          let positioned = 0;
          for (const pc of listing.pc) {
            const at = map.positionFor(pc);
            if (at === null || at === undefined) { pathId.push(null); line.push(null); column.push(null); continue; }
            positioned += 1;
            pathId.push(at.pathId); line.push(at.line); column.push(at.column ?? null);
          }
          positions = {
            steps: listing.pc.length,
            positioned,
            // The artifact's own verdict beside the recording's outcome, because they differ and
            // the difference is the finding: the ARTIFACT is rung 1, and this RECORDING is not,
            // and neither number explains the other on its own.
            artifactRung: rungFor(a.debugInfo, a.bytecode.length, a.files).rung,
            paths,
            pathId,
            line,
            column,
          };
        }
      }

      rows.push({
        chain, txHash: t.txHash, blockNumber: t.blockNumber, address,
        contractClassId: like.id,
        // Where the executed class id came from: the capture's own block-pinned record, or a
        // node query pinned to this block (lib/executed-class.mjs).
        executedClassFrom: executed.from,
        classSource,
        artifactHash: like.artifactHash,
        packedBytecodeBytes: Buffer.from(packedBytecode, 'base64').length,
        // WHAT THE CAPTURE RECORDED, beside what the resolver now says. Both, always: the
        // point of the tool is the gap between them, and a report carrying only the second
        // could not show one.
        capturedDeclaredRung: t.recording?.declaredRung ?? null,
        capturedStepsPositioned: t.recording?.stepsPositioned ?? null,
        capturedArtifacts: Array.isArray(t.artifacts) ? t.artifacts.length : null,
        resolved: res.resolved === true,
        candidatesConsidered: res.candidatesConsidered ?? null,
        rejected: res.rejected.map((r) => ({ origin: r.origin, fault: r.fault })),
        // Read optionally: a resolution that is not source level carries no file set
        // (`lib/frozen-bundles.mjs` `resolvedFieldsOf`).
        origin: resolvedFieldsOf(res).origin,
        corroboration: res.resolved ? res.corroboration : null,
        agreeingDistributors: res.resolved ? res.agreeingDistributors : null,
        sourceFiles: resolvedFieldsOf(res).sourceFiles,
        reason: res.reason,
        positions,
        // The TEXT, carried on the row so `--write` can emit a bundle without resolving twice.
        // Not printed by the human report and not put in `--json`: it is ~270 KB per artifact.
        files: sourceFilesOf(res, sourceLevel),
        // And the debug information the bundle's digest is recomputed from (same reason).
        ...debugInfoOf(res, sourceLevel),
        sourceLevel,
        ...bindingFieldsOf(res),
        shape: resolvedFieldsOf(res).shape,
        debugDigest: resolvedFieldsOf(res).debugDigest,
      });
    }
  }

  if (!asWrite) continue;

  // ── THE SIDECAR ────────────────────────────────────────────────────────────────────────
  //
  // One record per transaction this run OPENED, and a transaction is written with an
  // `artifacts` array only when the run answered for EVERY address its container interned.
  // Anything less is written `artifacts: null` with the reason, which is the same `null` the
  // capture path uses for "nobody looked" and lands the row on `Not checked` — the honest
  // outcome for a question this run did not finish asking.
  //
  // The alternative, publishing the addresses that did answer, is the exact defect
  // `test_chain_provenance`'s "the numerator and denominator are the transaction's, not the
  // resolved set's" exists to catch: a two-contract transaction that answered for one would
  // be published as 1/1 and read as complete. The denominator has to be the transaction's or
  // the fold is measuring a set nobody chose.
  const byTx = new Map();
  for (const r of rows) {
    if (r.chain !== chain) continue;
    if (!byTx.has(r.txHash)) byTx.set(r.txHash, []);
    byTx.get(r.txHash).push(r);
  }
  const txOut = [];
  let wrote = 0, withheld = 0, sourcesWritten = 0, sourceWithheld = 0;
  for (const c of considered) {
    const got = byTx.get(c.txHash) ?? [];
    const answered = got.filter((r) => !r.note);
    const complete = c.addresses.length > 0 && answered.length === c.addresses.length;
    if (!complete) {
      withheld++;
      const why = c.addresses.length === 0
        ? 'this container interned no contract address, so there was nothing to resolve '
          + 'against and this run cannot say the transaction executed no contract code'
        : `${answered.length} of ${c.addresses.length} interned address(es) answered; the `
          + 'rest have no contract instance or no class the node will serve, so the '
          + 'transaction\'s denominator is unknown';
      txOut.push({ txHash: c.txHash, blockNumber: c.blockNumber, artifacts: null, reason: why });
      continue;
    }
    wrote++;
    // A ROW WHOSE EXECUTED CLASSES ARE NOT RECORDED BINDS NOTHING AT SOURCE LEVEL (§4.4): every
    // entry says so, and no source bundle and no positions are written for it (withheld: a doubt gates display).
    const doubt = executedClassDoubt(c.row, answered);
    if (doubt !== null) sourceWithheld++;
    // ── THE SOURCE BUNDLE, WRITTEN ONLY WHERE A STEP ACTUALLY LANDS IN IT ──────────────────
    //
    // `sources/<txHash>.json` is the shape `ingest.nim` already reads. It is emitted only when
    // this transaction has at least one positioned step: text with nothing pointing into it is
    // a source pane a visitor can open onto a file no step ever reaches, which reads as source
    // support the recording has not got.
    //
    // `sourceLevel` is written FALSE and it is not a placeholder. It means what the capture
    // means by it — every executed step of every contract positioned — and 86 of 108 is not
    // that. The field stays honest and `ingest.nim` keeps its own refusal keyed to it; what
    // this file adds is a bundle for a recording that is PARTLY positioned, which is a state
    // the corpus had no way to express before.
    // A ROW WHOSE EXECUTED CLASSES ARE NOT RECORDED binds nothing at source level (§4.4), so no
    // positions are written for it, whatever its classes' sources would otherwise allow.
    const positioning = doubt !== null ? []
      : answered.map((r) => r.positions).filter((p) => p && p.positioned > 0);
    // Positions exist only for a source-level class (`sourceLevel` above), so a
    // transaction with positions has a bundle to put behind them.
    if (asWrite && positioning.length > 0) {
      // ONLY SOURCE-LEVEL CLASSES, each with its binding and pin (`lib/frozen-bundles.mjs`).
      // §5.3: each bundle states the language its positions are written in.
      const bundles = bundlesOf(answered, POSITION_LANGUAGE);
      const srcDir = join(dir, 'sources');
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, `${c.txHash}.json`),
        JSON.stringify({ txHash: c.txHash, sourceLevel: false, bundles }, null, 1) + '\n');
      sourcesWritten++;
    }
    txOut.push({
      txHash: c.txHash,
      blockNumber: c.blockNumber,
      // Per-step source coordinates, or `null` where none were computed. Consumed by
      // `ingest.nim`, which republishes them beside the container as `positions.json`.
      // The stream states its own `schema`, exactly as a captured one does: the reader
      // republishes the token and names none itself, so both sources of a position
      // stream in this tree have to say what shape they wrote.
      positions: positioning.length === 1
        ? { schema: POSITION_STREAM_SCHEMA, ...positioning[0] }
        : (positioning.length === 0 ? null
           : { unavailable: 'more than one contract positioned steps and the published step '
               + 'stream does not say which executed each one' }),
      // Each entry carries the runtime's binding and pin (`lib/frozen-bundles.mjs`), and
      // keeps `candidatesConsidered` and `rejected`: `candidatesConsidered: 0` with an empty
      // `rejected` means both providers were asked and neither offered a candidate, which is
      // a measurement — a provider that threw would appear as a rejection.
      artifacts: answered.map(artifactEntryOf),
    });
  }
  const out = {
    format: 'blocktracer/artifact-resolution@1',
    // WHAT THIS IS, in the file, because the file will be read by someone who has not read
    // §6. A resolution is not a recording; nothing here may be folded into one.
    note: 'Off-chain artifact resolution measured AFTER the capture, against contract '
      + 'instances and classes the node still serves (world state survives the mempool '
      + 'pruning that destroyed these transaction bodies). It says whether a contract\'s '
      + 'artifact is provable, NOT that this recording positioned its steps against one — '
      + 'that needs the body and is permanently unavailable for these transactions.',
    chain,
    measuredAt: new Date().toISOString(),
    measuredBy: {
      tool: 'tools/chain/resolve-frozen-artifacts.mjs',
      resolver: 'replay/src/artifact_resolution.ts',
      runtimeCommit: resolverCommit,
    },
    // The snapshot's own provenance, restated so the gap this file exists to close is
    // legible from inside it: the capture ran a runtime that could not resolve, this run
    // used one that can, and those are two different commits.
    capturedWithRuntimeCommit: snap.provenance?.runtimeCommit ?? null,
    snapshotFrozenAt: snap.provenance?.frozenAt ?? null,
    // NO `endpoint`: no node URL or host is ever published (Chain-Data-Ingestion §4.9).
    counts: {
      transactionsConsidered: considered.length,
      transactionsWithSourceBundle: sourcesWritten,
      transactionsSourceWithheld: sourceWithheld,
      stepsPositioned: txOut.reduce((n, t) => n + (t.positions?.positioned ?? 0), 0),
      stepsTotal: txOut.reduce((n, t) => n + (t.positions?.steps ?? 0), 0),
      transactionsAnswered: wrote,
      transactionsWithheld: withheld,
      contracts: txOut.reduce((n, t) => n + (t.artifacts?.length ?? 0), 0),
      resolved: txOut.reduce(
        (n, t) => n + (t.artifacts ?? []).filter((a) => a.resolved).length, 0),
    },
    transactions: txOut,
  };
  const dest = join(dir, 'artifact-resolution.json');
  writeFileSync(dest, JSON.stringify(out, null, 1) + '\n');
  console.error(`resolve-frozen-artifacts: wrote ${dest} — ${wrote} answered, `
    + `${withheld} withheld, ${out.counts.resolved}/${out.counts.contracts} resolved, `
    + `${out.counts.stepsPositioned}/${out.counts.stepsTotal} steps positioned, `
    + `${sourcesWritten} source bundle(s)`);
}

if (asJson) {
  console.log(JSON.stringify({ transactions, contracts, resolved,
                               unresolved: contracts - resolved, unverifiable,
                               // The debug information is carried for --write only.
                               rows: rows.map(({ debugSymbols, fileMap, ...r }) => r) }, null, 1));
} else {
  for (const r of rows) {
    if (r.note) { console.log(`  ${r.chain} ${r.txHash} ${r.address} — ${r.note}`); continue; }
    console.log(`  ${r.chain} block ${r.blockNumber} tx ${r.txHash}`);
    console.log(`    contract ${r.address}`);
    console.log(`    class    ${r.contractClassId}`);
    console.log(`    artifactHash ${r.artifactHash}  packedBytecode ${r.packedBytecodeBytes} bytes`);
    console.log(`    CAPTURED: declaredRung=${r.capturedDeclaredRung} `
      + `stepsPositioned=${r.capturedStepsPositioned} artifacts=`
      + `${r.capturedArtifacts === null ? 'ABSENT (nobody looked)' : r.capturedArtifacts}`);
    console.log(`    RESOLVED NOW: ${r.resolved ? `YES via ${r.origin} (${r.corroboration}, `
      + `${r.sourceFiles} source file(s))` : `no — ${r.candidatesConsidered} candidate(s), `
      + `${r.rejected.length} rejected`}`);
    for (const x of r.rejected) console.log(`      rejected: ${x.origin} -> ${x.fault}`);
  }
  // §4b: the size before any property of the set. A universal claim over an empty set is
  // vacuously true, and this is the tool most likely to be handed one.
  console.log(`\n${transactions} transaction(s) with a container; ${contracts} contract(s) `
    + `interrogated; ${resolved} resolved, ${contracts - resolved} not.`);
  if (contracts === 0) {
    console.log('NOTHING WAS INTERROGATED. Read no conclusion out of this run: an empty set '
      + 'satisfies every statement anyone might make about it.');
    process.exit(1);
  }
}
