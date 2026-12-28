#!/usr/bin/env node
// follow-chain.mjs — watch a live Aztec chain's tip and capture a transaction WHILE IT IS
// STILL REPLAYABLE, growing a committed snapshot.
//
// ── WHY A FOLLOWER AND NOT A BIGGER SCAN ───────────────────────────────────────────────
//
// `capture-chain.mjs` enumerates `--depth` blocks below the tip once and replays whatever
// is still replayable at that instant. On testnet that wins, because testnet is busy. On
// mainnet it lost, and the measurement says why — the arrivals are BURSTY, and a scan can
// only win if it happens to run during a burst:
//
//   * The 2026-08-31T07:39Z mainnet scan enumerated 400 blocks and found 20 transactions.
//     EIGHTEEN of them fell inside blocks 66749-66802 — a 53-block span — and then the
//     chain produced nothing at all for 309 blocks. The last two were at 67111 and 67113.
//   * The replayable window at that moment was 67120-67144. The most recent transaction
//     had settled SEVEN BLOCKS below it. Every one of the 20 was already pruned:
//     `bodyRetained: 0`, and the snapshot published zero traces.
//
// An average rate over that series — 20 transactions across 400 blocks, one per 20 blocks,
// one per 25 minutes — is arithmetically true and predicts the wrong thing. It describes a
// chain that would put roughly one transaction inside every replayable window. The real
// chain puts eighteen in one hour and none in the next six. A previous version of this
// site's own explanatory copy made exactly that mistake and had to be replaced; this
// comment is not going to make it again.
//
// ── WHY DURATION AND NOT CADENCE ───────────────────────────────────────────────────────
//
// A 30-second poller was tried and caught zero over an entire session. The instinct is to
// poll faster. That is the wrong fix, and the measurement says so.
//
// Measured on mainnet, 2026-08-31, over blocks 67145-67579 (435 blocks, ~8.7 hours):
//
//     block   67242  67384  67409  67468  67511
//     gap (blocks)  142     25     59     43
//
// Five transactions, all of them first-in-block and therefore replay candidates. The
// inter-arrival gaps are 25 to 142 blocks — 30 minutes to 2.8 HOURS at the measured
// 72-second cadence. The replayable window is `tip - finalized` = 25 blocks ≈ 30 minutes.
//
// So a poll every 60 seconds cannot miss an arrival: the window is thirty times the poll
// interval. What the 30-second poller lacked was not frequency but RUNTIME — it polled for
// less time than a single inter-arrival gap. A follower has to outlive the drought, which
// means it is a process measured in hours, not a step in a pipeline measured in seconds.
// `--deadline` therefore defaults to hours and `--interval` to a minute, and raising the
// interval to five minutes would still not miss one.
//
// ── WHAT REPLAYABILITY ACTUALLY IS ─────────────────────────────────────────────────────
//
// Not arithmetic. `getTxByHash` reads the mempool, which is emptied at finalization;
// `getTxEffect` reads the archive, which is not. The window `finalized+1 .. tip` is where
// a body is EXPECTED to still be served, and this tool uses it to decide where to look —
// but before replaying anything it ASKS `getTxByHash`, because the node's answer is the
// fact and the window is an inference about it. A follower that trusted the arithmetic
// would hand the runtime a transaction whose body had just been pruned and record the
// resulting refusal as if it were a property of the transaction.
//
// This tool NEVER reaches below the finalized tip to manufacture a candidate, and never
// publishes a container the driver did not write. See `lib/replay.mjs` for the verdict
// rule, which is shared with `capture-chain.mjs` rather than restated here.
//
// ── HOW THE SNAPSHOT ACCUMULATES ───────────────────────────────────────────────────────
//
// ONE snapshot per chain, which GROWS. Not one per catch: the explorer renders one chain,
// and several snapshots of it would be several generations of the same blocks that the
// ingest would have to merge anyway.
//
// Growing it makes a single `capturedAt` and a single `window` untrue the moment a second
// session adds a row, so both become per-session facts and the sessions are listed:
//
//   provenance.capturedAt      the MOST RECENT session (what a reader means by "captured")
//   provenance.firstCapturedAt the earliest session
//   captures[]                 every session: its moment, its window, its tool, its yield
//   transactions[].capturedAt  the moment THIS transaction was observed
//   transactions[].capturedWindow  the window that was replayable when it was observed
//
// A transaction's page can then state the moment its own trace was recorded, rather than
// inheriting a chain-level timestamp that is only true of the newest row.
//
// ── USAGE ──────────────────────────────────────────────────────────────────────────────
//
//   node tools/chain/follow-chain.mjs --runtime <aztec-avm-runtime> --node <node>=24 \
//     [--url <rpc>] [--chain <slug>] [--snapshot <dir>] [--interval 60] \
//     [--deadline-min 480] [--until 1] [--log <file>] [--dry-run] \
//     --trusted-node <rpc> --node-trust operator-run|trusted|trusted-public \
//     [--cross-check-url <rpc>]
//
//   --trusted-node / --node-trust   REQUIRED to replay (Chain-Data-Ingestion §4.9): the node a
//                    replay reads state from, declared by configuration, and why it is
//                    acceptable. `--url` must BE that node, or the follower refuses (exit 65)
//                    before polling. `--dry-run` replays nothing and needs neither.
//                    `trusted-public` needs a current entry in trusted-public-nodes.json.
//
//   --cross-check-url  the INTERIM cross-check (Chain-Data-Ingestion §4.9), off by default: a
//                    second, independent node every historic state read is also asked of.
//                    On any difference, or if it cannot be asked, replaying stops for this
//                    run (no row is written for the transaction in flight).
//
//   --until N        stop after N NEW replays land (default 1; 0 = never stop early)
//   --until-complete-blocks N
//                    stop once the snapshot holds N COMPLETE blocks — blocks in which
//                    EVERY transaction the chain published has a reproduced replay. This
//                    is the capture-once target; `--until` counts transactions, which is
//                    a different and weaker thing. Counted over the whole snapshot, so
//                    blocks captured by earlier sessions count toward it.
//   --deadline-min   stop after this many minutes regardless (default 480 = 8h). Checked
//                    between candidates as well as between ticks, so a long tick honours it.
//   --tick-max-candidates N  end a tick after N candidates (default 6; 0 = no count bound)
//   --tick-max-min M         end a tick after M minutes (default 20; 0 = no time bound)
//                    Whichever comes first ends the tick at the next BLOCK BOUNDARY, and the
//                    follower polls again. A candidate the tick did not reach gets no outcome
//                    and is offered again while it is still in the window. See
//                    `lib/follower-tick.mjs` for the defaults' reasoning.
//   --block-budget-s B   the time one block's replays may take together (default 3600)
//   --replay-budget-s S  the time one replay may take (default 1200); past S + 120 s its
//                    process group is stopped and the row is `runtime-budget-exceeded`
//   --dry-run        watch and log, never replay and never write the snapshot
//   --initialise-record-start N   set the record's recorded start ONCE (lib/record-start.mjs): N
//                    must be the lowest block a record holds; a cold start records from N. Without
//                    it, a record that states no recorded start (wiped, or the field deleted) stops
//                    the follower instead of being set again. SINGLE USE: remove it from the unit
//                    once the record states its start (the log's `record-start-initialised`;
//                    for a cold start that is after block N is recorded, which may take more
//                    than one run). A run that still carries it then stops with exit 78
//                    (name 78 in the unit's RestartPreventExitStatus so it does not loop).
//   --lower-record-start N --record-start-reason TEXT   LOWER the record's recorded start to N,
//                    explicitly and logged (lib/record-start.mjs); refused unless the record holds
//                    every block from N up to the current start. A no-op once it has taken effect.
//   --mark-history-complete --genesis-archive-root 0x… --history DIR=SHA256 [--history DIR=SHA256]...
//                    mark the history below the recorded start complete, refused unless each
//                    history's seal is the reviewed SHA256, no two disagree about a block, together
//                    they hold every block from genesis up to the start, and block 1 links to the
//                    genesis archive root; from then on continuity is from genesis.
//   --log <file>     append one JSON object per poll. Written even when nothing is caught,
//                    because "caught nothing" is only an honest claim if the looking is on
//                    the record — an empty result set makes every universal statement
//                    about it vacuously true, so the LOG is the evidence, not the snapshot.

import { mkdir, writeFile, readFile, rename, rm, open } from 'node:fs/promises';
import { assertPublishableProvenance } from './lib/publishable.mjs';
import { resolveNodeRefs } from './lib/redact-node-refs.mjs';
import { crossCheckUrlFromArgv } from './lib/cross-check-url.mjs';
import { existsSync } from 'node:fs';
import { runtimeCommitAt } from './lib/runtime-commit.mjs';
import { appendFileSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';

import { replayTransaction, run, preflightToolchain, completeBlockCount, completeBlockNumbers,
         parseReplayBudgetS, parseBlockBudgetS, BlockBudgets, blockBudgetSpent,
         metaDatV7Problem, ContainerConversionFailed, CONVERTIBLE_COMPACT_THRESHOLD }
  from './lib/replay.mjs';
import { assertRefusalsAreClosed, chainPublishedNoPublicExecution } from './lib/refusal.mjs';
import { startBodyProxy, nodeBodyPublicCalls } from './lib/body-proxy.mjs';
import { storeBasePath } from './backfill-bodies.mjs';
import { recountSnapshot } from './lib/recount.mjs';
import { SNAPSHOT_FORMAT, assertReadableSnapshotFormat, assertStatedFacts,
         assertNoRetiredValues, formatForGrownSnapshot, retiredRows,
         settleHeldFormat, assertNotNeedlesslyHeld }
  from './lib/snapshot-format.mjs';
// §5.3's six facts, stated by the producer that knows them rather than by the reader.
import { RECORDER, PRESTATE_STRATEGY, costVectorForRow, executionsForRow }
  from './lib/producer-facts.mjs';
import { reconcileFinalized, windowBlockCandidates, DeferredCandidates, recordBlocks,
         recordedReplacement, PendingReplacements, trackHeldReplacement, trackOpenReplacement, replayBlockMoved,
         unfitUnrecordedAnswer, heldPauseStep, listedInAnswer }
  from './lib/finality.mjs';
import { heldBase, promoteHeld, discardHeld, discardHeldBlocks, recoverHeld } from './lib/held-containers.mjs';
import { parseTickBound, runBoundedTick } from './lib/follower-tick.mjs';
import { NODE_OPTIONS, optionsProblem } from './lib/known-options.mjs';
import { initialiseRecordStart, requireRecordStart, assertRecordStartKept, keptRecordStart, lowerRecordStart,
  markHistoryComplete, assertInitialiseFlagSpent } from './lib/record-start.mjs';
import { readSealedHistory } from './site-publish.mjs';
import { declaredReplayNode, nodeDeclarationFromArgv, publishableProvenance }
  from './lib/node-trust.mjs';
import { PINNED_NETWORK_CONFIG, readNetworkConfig, storeBases, allowStoreHostsFromArgv }
  from './lib/aztec-network-config.mjs';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);
// A word this tool does not know is refused before anything is read, asked or written.
{
  const why = optionsProblem(argv, {
    values: [
      'url', 'chain', 'label', 'snapshot', 'runtime', 'cross-check-url', 'network', 'config',
      'allow-store-host', 'body-store', 'replay-rps', 'avm', 'ct-writer', 'compact-threshold',
      'replay-budget-s', 'block-budget-s', 'meta-dat-v7', 'node', 'interval', 'deadline-min',
      'tick-max-candidates', 'tick-max-min', 'until', 'until-complete-blocks', 'log',
      'initialise-record-start', 'lower-record-start', 'record-start-reason', 'history',
      'genesis-archive-root',
      ...NODE_OPTIONS,
    ],
    switches: ['dry-run', 'no-body-store', 'mark-history-complete'],
    equals: ['cross-check-url'],
  });
  if (why) { console.error(`follow-chain: ${why}`); process.exit(2); }
}

const url = arg('url', 'https://aztec.drpc.org');
const chain = arg('chain', url.includes('testnet') ? 'aztec-testnet' : 'aztec-mainnet');
const label = arg('label', chain === 'aztec-testnet' ? 'Real Aztec testnet data'
  : 'Real Aztec mainnet data');
const snapDir = resolve(arg('snapshot', `client/fixtures/chain/${chain}`));
const runtime = arg('runtime');
// The interim cross-check (Chain-Data-Ingestion §4.9): a second, independent node every
// historic state read is also asked of. Off when empty.
// Parsed strictly (lib/cross-check-url.mjs): any doubt refuses, exit 2, before anything runs.
let crossCheckUrl = '';
try { crossCheckUrl = crossCheckUrlFromArgv(argv, url); }
catch (e) { console.error(`follow-chain: ${e.message}`); process.exit(e.exitCode ?? 2); }

// ── WHERE A BODY COMES FROM WHEN THE NODE NO LONGER HAS ONE ────────────────────────
//
// `getTxByHash` is a MEMPOOL QUERY and the pool drops a transaction when its block
// finalizes, so the tip loop has always been racing a horizon measured in tens of
// minutes: a window missed — the process restarted, the runtime was being rebuilt, a
// burst arrived faster than one replay at a time could consume it — was missed
// permanently, and `body-gone` is the event that recorded the loss.
//
// It need not be permanent. Bodies upload to Aztec's keyless `TxFileStore` on GOSSIP
// ARRIVAL, which puts the store AHEAD of the replay window rather than behind it, and
// `lib/body-proxy.mjs` already knows how to serve one to an unmodified replay driver —
// that is how the historic backfill replays transactions whose bodies pruned months
// ago. The tip loop simply never used it.
//
// Measured against the live testnet store on 2026-11-03, over blocks 17340..17380 at
// tip 17380: 6 of 6 sampled bodies verified under the CURRENT rollup path
// (`aztec-11155111-679261766-0x1f435a7f…`), both negative controls 404, and the
// rejection proof held — one byte flipped inside the key reads `mismatched`, a payload
// truncated to 31 bytes reads `truncated`. So the store serves the tip, not merely
// history.
//
// ── WHAT THAT MEASUREMENT DOES NOT SAY, AND WHAT BLOCKS RECOVERY TODAY ────────────
//
// `backfill-bodies.mjs` applies `classify` and nothing else, so its "6 of 6 verified"
// establishes that the bytes are RETRIEVABLE and SELF-VERIFYING — the leading 32 bytes
// are the key — and says nothing about whether they can be DECODED. The proxy decodes,
// and against the `aztec-avm-runtime` checkout at 4c727bf it cannot:
//
//   store      102,103 bytes, 200, leading 32 bytes == the requested key
//   classify   verified
//   decode     Tx.fromBuffer -> Error: Value 0xc0ea27fcdba81d7c000...
//   outcome    truncated — the proxy's deliberate name for "a 200 that is not a body
//              THIS protocol version can parse", chosen over `body-unavailable`
//              precisely so a decoder-version problem is not published as a permanent
//              property of the transaction
//
// So the wiring below is live and correct, and it recovers nothing yet: every body the
// store serves for rollup 679261766 is refused at the decode. That is a PIN problem,
// not a corpus problem, and it is visible in the log as `storeOutcome: "truncated"`
// rather than as silence — which is the whole reason the store's answer is now on the
// `body-gone` event. When the runtime pin can parse these bodies, recovery begins with
// no further change here.
//
// DERIVED, NEVER PASTED. The base URL comes from `txCollectionFileStoreUrls` in the PINNED
// copy of `AztecProtocol/networks`' `network_config.json` (lib/aztec-network-config.mjs:
// a vendored file at a recorded commit, hosts allow-listed); the path segment beneath it is
// computed from THIS node's own `node_getNodeInfo`, so the store location cannot drift
// onto a deployment the hashes did not come from.
const network = arg('network', chain === 'aztec-testnet' ? 'testnet' : 'mainnet');
const configRef = arg('config', PINNED_NETWORK_CONFIG);
const allowStoreHosts = allowStoreHostsFromArgv(argv);
const bodyStore = arg('body-store', '');
const noBodyStore = flag('no-body-store');
// A cross-check with no body store has no proxy to run in: refuse at once, before any request.
if (crossCheckUrl && noBodyStore && !flag('dry-run')) {
  console.error('follow-chain: refusing to replay: --cross-check-url was given with --no-body-store, so the body '
    + 'proxy that performs the cross-check is not running and replays would be unchecked '
    + '(Chain-Data-Ingestion §4.9)');
  process.exit(2);
}
const replayRps = Math.max(1, Number(arg('replay-rps', 6)));
const avm = arg('avm', process.env.AVM_WASM_PATH);
const ctWriter = arg('ct-writer', process.env.CT_WRITER_WASM_PATH);

// ── `--compact-threshold`, the one lever CCP-6 made reachable ──────────────
//
// `ctfs-container.md` §1e's threshold is a CEILING IN RAW BYTES. A container at
// or below it is written at container version 6 with profile byte 1; one above
// it is written full, at version 5. ZERO means "never compact". It is NOT the
// default: every traced row's container is converted to meta.dat 7, and
// meta-dat-v7 refuses a version-5 container. The default is the deployed
// follower's 1 GiB (lib/replay.mjs CONVERTIBLE_COMPACT_THRESHOLD).
//
// It is read here and forwarded unconditionally rather than only when set —
// see `lib/replay.mjs` for why an option exercised only on request is an option
// whose absence is found by the one run that needs it.
const compactThreshold = (() => {
  const raw = arg('compact-threshold', process.env.CT_COMPACT_THRESHOLD ?? String(CONVERTIBLE_COMPACT_THRESHOLD));
  if (!/^[0-9]+$/.test(String(raw))) {
    die(`--compact-threshold must be a non-negative integer of raw bytes, got [${raw}]. ` +
        'It is a CEILING: 0 means never compact, and a value below a container\'s own ' +
        'raw size asks for nothing.');
  }
  return String(raw);
})();

// ── `--replay-budget-s`, THE TIME A REPLAY MAY TAKE ───────────────────────────
//
// Forwarded to every replay as the runtime's `--budget-s`, and `run` stops the
// driver's process group at budget + `REPLAY_KILL_GRACE_S`. Over it the row is
// `runtime-budget-exceeded` (repairable), never a trace. Default 1200 s: see
// `DEFAULT_REPLAY_BUDGET_S` in lib/replay.mjs for the 902 s measurement behind it.
// Replays run one after another here, so without it one slow transaction holds
// every transaction behind it.
const replayBudgetS = (() => {
  try {
    return parseReplayBudgetS(arg('replay-budget-s', ''));
  } catch (e) {
    die(e.message);
  }
})();

// ── `--meta-dat-v7`, THE CONVERTER EVERY TRACED ROW'S BYTES COME FROM ─────────
// The container is converted before its digest is stated (lib/replay.mjs convertToMetaDat7), so
// the archive's copy, which the uploader converts again and leaves as it is, is the row's. Asked
// with the other required paths, after every flag's own value: see `missing` below.
const metaDatV7 = arg('meta-dat-v7', process.env.CT_META_DAT_V7 ?? '');

// ── `--block-budget-s`, THE TIME ONE BLOCK'S REPLAYS MAY TAKE TOGETHER ─────────
//
// Each replay's budget is its own or what is left of its block's, whichever is less, and a
// transaction whose block's budget is spent before it starts is filed
// `runtime-budget-exceeded` without a replay. Default 3600 s: `DEFAULT_BLOCK_BUDGET_S`.
const blockBudgetS = (() => {
  try {
    return parseBlockBudgetS(arg('block-budget-s', ''));
  } catch (e) {
    die(e.message);
  }
})();
const blockBudgets = new BlockBudgets(blockBudgetS);

const nodeBin = arg('node', process.execPath);
const intervalS = Number(arg('interval', 60));
const deadlineMin = Number(arg('deadline-min', 480));
// ── `--tick-max-candidates` / `--tick-max-min`, HOW LONG ONE TICK MAY RUN ─────────────────
//
// A tick replays the window's candidates serially, and nothing bounded it: a burst of 202
// candidates at ~3.5 min each ran ten hours without a poll. Each bound ends the tick at the
// next block boundary; `lib/follower-tick.mjs` holds the rule and the defaults' reasoning.
const tickBound = (() => {
  try {
    return parseTickBound({ maxCandidates: arg('tick-max-candidates', undefined),
                            maxMin: arg('tick-max-min', undefined) });
  } catch (e) {
    die(e.message);
  }
})();
const until = Number(arg('until', 1));
// THE DEMO'S ACTUAL BAR: whole blocks that step, not transactions that step. See
// `completeBlockCount` in lib/replay.mjs for why the two are different targets.
const untilComplete = Number(arg('until-complete-blocks', 0));
const logPath = arg('log', '');
const dryRun = flag('dry-run');

// A FUNCTION DECLARATION, SO IT IS HOISTED. It was `const die = (m) => ...` here, below the
// argument parsing that calls it, so a bad `--compact-threshold` died with "ReferenceError: Cannot
// access 'die' before initialization" instead of the sentence it was meant to print.
function die(m) { console.error(`follow-chain: ${m}`); process.exit(2); }

// EVERY REQUIRED PATH THAT IS MISSING IS NAMED AT ONCE, one line each, so a person who starts
// the follower bare reads the whole list and not one item per attempt.
const missing = [];
if (!dryRun) {
  for (const [what, p, need] of [
    ['runtime', runtime, '--runtime <path-to-aztec-avm-runtime> is required. This repository carries no AVM.'],
    ['avm', avm, '--avm <avm.wasm> (or $AVM_WASM_PATH) is required. It must be the --import-memory build.'],
    ['ct-writer', ctWriter, '--ct-writer <aztec_ct_writer.wasm> (or $CT_WRITER_WASM_PATH) is required.']]) {
    if (!p) missing.push(need);
    else if (!existsSync(p)) missing.push(`${what} path does not exist: ${p}`);
  }
}
{ const why = metaDatV7Problem(metaDatV7); if (why) missing.push(why); }
if (missing.length > 0) die(missing.join('\nfollow-chain: '));

let REPLAY_NODE = null; // the declared node (§4.9); null for a dry run, which replays nothing
if (!dryRun) {
  // Every replay reads state from `url` and checks it against nothing else (§4.9): refuse,
  // before any request, unless that node is the declared one.
  try { REPLAY_NODE = declaredReplayNode({ url, chain, crossCheckUrl, ...nodeDeclarationFromArgv(argv) }); }
  catch (e) { console.error(`follow-chain: ${e.message}`); process.exit(e.exitCode ?? 65); }
  await resolveNodeRefs(); // the declared node's addresses, replaced literally in every detail (B3)
}

let rpcId = 0;
async function rpc(method, params = []) {
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
    if (!r.ok) return { __err: `HTTP ${r.status}` };
    const j = await r.json();
    if (j.error) return { __err: j.error.message ?? JSON.stringify(j.error) };
    return j.result;
  } catch (e) {
    // A transient network fault must not end an eight-hour watch. It is logged and the
    // poll is retried; the alternative is a follower that dies at hour three and reports
    // "caught nothing" for a reason that has nothing to do with the chain.
    return { __err: `fetch: ${e.message}` };
  }
}

const log = (obj) => {
  const line = JSON.stringify({ at: new Date().toISOString(), ...obj });
  console.error(`follow-chain: ${line}`);
  if (logPath) { try { appendFileSync(logPath, line + '\n'); } catch { /* logging must not kill the watch */ } }
};

// ── THE HEARTBEAT: alive INSIDE a long tick (Chain-Data-Ingestion §6.2 ①) ─────────────
//
// `poll` is written once per tick, BEFORE the serial replay, so a tick that replays a full
// window — minutes per candidate — emits nothing for longer than the NotPolling alert's
// ten minutes, and the alert fired 59 times in 14 days on a follower that was working. A
// `heartbeat` per replayed candidate and per 100 backfilled blocks is the record that the
// process is alive between polls; the alert keys on `poll` OR `heartbeat`. It carries no
// tip, because it did not read one: a heartbeat says alive, not up to date.
const heartbeat = (phase, extra = {}) => log({ event: 'heartbeat', phase, ...extra });

// ── the snapshot, loaded or started ──────────────────────────────────────────────────
// Rows the loaded file already carried with a value `current` prohibits. Only these may carry
// one when the snapshot is saved; see `loadSnapshot` and `saveSnapshot`.
const legacyRetired = new Set();

async function loadSnapshot() {
  const p = join(snapDir, 'snapshot.json');
  if (existsSync(p)) {
    const existing = JSON.parse(await readFile(p, 'utf8'));
    // ── A SNAPSHOT THIS TOOL GROWS IS CHECKED BEFORE IT IS GROWN ──────────────────────
    //
    // It was read and appended to with no version test at all: the only gate was
    // `ingest.nim`'s, hours later and one tool downstream, by which point rows written
    // against the wrong assumption are in a committed file. A grower is as much a reader
    // as the ingest is, so it refuses a token it does not know BY NAME here
    // (Data-Contract.md §3, §5.2) rather than merging into it.
    assertReadableSnapshotFormat(existing.format, p);
    // AND IT WRITES `refusalReason` ON EVERY UNTRACED ROW IT ADDS — `assertRefusalsAreClosed`
    // in `saveSnapshot` is the gate — so what it hands back is a `@2` snapshot whatever it
    // was handed. Stamping the token here is how the promotion is stated rather than
    // implied: the file now meets `@2`'s requirement, so it says `@2`. An `@1` file whose
    // EXISTING rows do not carry the member is the migration's job, not this tool's — and
    // `assertRefusalsAreClosed` refuses the save, naming the rows, rather than stamping a
    // token over rows that do not meet it.
    //
    // `@4` (L6) IS STAMPED ONLY OVER A FILE WHOSE ROWS IT ALLOWS. `@4` prohibits
    // `not-first-in-block`, and a follower snapshot grown since before L6 holds such rows.
    // They are not rewritten: Chain-Data-Ingestion §6.2 ⑥ replaces them through a re-decided
    // set and never edits the live snapshot. So that file keeps the newest token that allows
    // them (`@3`), whose requirements this follower still meets, and every row this follower
    // ADDS is held to `@4`'s prohibition in `saveSnapshot` all the same.
    existing.format = formatForGrownSnapshot(existing);
    if (existing.format !== SNAPSHOT_FORMAT) {
      const kept = retiredRows(existing, SNAPSHOT_FORMAT);
      log({ event: 'snapshot-format', format: existing.format, current: SNAPSHOT_FORMAT,
            retiredRows: kept.length,
            why: `${kept.length} row(s) written before L6 carry a value ${SNAPSHOT_FORMAT} `
              + `prohibits; they await re-decision (§6.2 ⑥) and are not rewritten here` });
    }
    for (const h of retiredRows(existing, SNAPSHOT_FORMAT)) legacyRetired.add(h.txHash);
    return existing;
  }
  // `@2` for a snapshot this tool STARTS: every untraced row it writes carries a
  // `refusalReason` by construction, because `classifyRefusal` is the only way it can
  // produce one and `assertRefusalsAreClosed` runs in `saveSnapshot`.
  return {
    format: SNAPSHOT_FORMAT,
    // §5.3: who recorded this and in what schema, and how the prestate was obtained.
    // These were `const`s in the READER until they moved here, which is where they were
    // always facts — every published trace address is derived from the first two.
    // NO `endpoint`: the node URL is never published (it rode into snapshot.json, the chain
    // summary and the R2 observation record). The replay node is published as its kind, label and decision.
    provenance: { kind: 'live-capture', chain, label,
                  // §4.9: the node replays read state from, and why it is acceptable.
                  ...(dryRun ? {} : { replayNode: REPLAY_NODE.provenance }),
                  recorder: { ...RECORDER }, prestateStrategy: PRESTATE_STRATEGY },
    captures: [],
    window: null,
    counts: {},
    blocks: [],
    transactions: [],
  };
}

/** Write the snapshot atomically. A follower is killed by whoever is running it, and a
 *  half-written committed fixture would be a corrupt data plane rather than a missed
 *  capture. */
// THE RECORDED START AS LAST SET OR EXPLICITLY CHANGED (lib/record-start.mjs). Every save checks
// the record still states it: nothing changes the start silently.
let keptStart = 'null';
// A COLD START's first block, from --initialise-record-start N; null otherwise.
let coldStartFrom = null;

async function saveSnapshot(s) {
  assertPublishableProvenance(s, 'tools/chain/follow-chain.mjs'); // §4.9, the write-time gate
  // The recorded start as kept (lib/record-start.mjs), checked before anything is written too.
  assertRecordStartKept(s, keptStart);
  // ING-3's GATE, and it is here rather than in `recount` on purpose: this is the moment
  // the claim becomes a committed file. `assertRefusalsAreClosed` throws
  // `UnexplainedAbsence` naming every transaction that is untraced with no reason from the
  // closed set, or carries a reason outside it. A follower that would write such a snapshot
  // dies instead — an unexplained absence is a defect, not an outcome, and the one thing
  // that must never happen is that it is published and nobody notices.
  assertRefusalsAreClosed(s.transactions);
  // CPC-7's gate, beside ING-3's and for its reason: `loadSnapshot` stamps the current
  // token over a snapshot it grows, and from `@3` on that token promises §5.3's facts. A
  // grown file that lacks one — an older capture this follower did not write — is refused
  // here, naming each, rather than written under a token whose promise it breaks.
  assertStatedFacts(s, join(snapDir, 'snapshot.json'));
  // L6's gate (Data-Contract.md §5.2a, S5-NOT-FIRST-IN-BLOCK-RETIRED). Under the file's own
  // token, and then for every row this follower ADDED under `current`: a grown file that
  // kept `@3` for its pre-L6 rows does not let a new `not-first-in-block` row through.
  //
  // AND THE `@3` HOLD IS RE-DECIDED AT EVERY SAVE, not only at load: a reorg can drop the
  // last legacy row (lib/finality.mjs), and from then on the file is written at `@4`.
  settleHeldFormat(s);
  assertNoRetiredValues(s, join(snapDir, 'snapshot.json'));
  assertNotNeedlesslyHeld(s, join(snapDir, 'snapshot.json'));
  assertNoRetiredValues({ format: SNAPSHOT_FORMAT,
                          transactions: s.transactions.filter((t) => !legacyRetired.has(t.txHash)) },
                        `${join(snapDir, 'snapshot.json')} (rows this follower wrote)`);
  const p = join(snapDir, 'snapshot.json');
  const tmp = `${p}.tmp`;
  await writeFile(tmp, JSON.stringify(s, null, 1) + '\n');
  // ON DISK BEFORE ANYTHING MOVES (lib/held-containers.mjs moves a replaced block's files in
  // after this returns): the file is synced before its rename and the folder after it, so a power
  // loss cannot leave an old record beside the new block's files.
  await syncPath(tmp, 'r+');
  await rename(tmp, p);
  await syncPath(snapDir, 'r');
}

async function syncPath(path, flags) {
  const fh = await open(path, flags);
  try { await fh.sync(); } finally { await fh.close(); }
}

// THE TALLY IS `lib/recount.mjs`'s. This file carried its own copy, `ingest-range.mjs`
// carried a second and `backfill-blocks.mjs` a third, and they had drifted: THIS one had no
// `privateOnly` line, so its `accountedFor` omitted every chain-absent row and could not
// equal `transactions` on a snapshot holding one — which is precisely the reconciliation
// the comment it replaced said it was there to make. Three spellings of one measurement is
// three answers to "is this ingest partial".
const recount = recountSnapshot;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await mkdir(join(snapDir, 'ct'), { recursive: true });
  await mkdir(join(snapDir, 'sources'), { recursive: true });
  const snap = await loadSnapshot();

  // ── THE RECORDED START (lib/record-start.mjs) ──────────────────────────────────────────────
  // Set ONCE, by the explicit, logged --initialise-record-start N: for a record that holds blocks,
  // N must be its lowest block; for a cold start, the follower records from N. A record that
  // states none, because it lost the field or was wiped, is never set again: the follower stops
  // and says so. Changed afterwards only by --lower-record-start N --record-start-reason TEXT and
  // by --mark-history-complete with the sealed --history directories. --initialise-record-start
  // is SINGLE USE: once the record states a start, a run that still carries it stops and says
  // to remove it, so it cannot restart a wiped record by itself. --lower-record-start and
  // --mark-history-complete left in place are no-ops once they have taken effect.
  {
    const initArg = arg('initialise-record-start', undefined);
    let changed = false;
    if (snap.recordStart === undefined && dryRun) {
      log({ event: 'record-start-absent', consequence: '--dry-run writes no record, so none is set' });
    } else if (snap.recordStart === undefined) {
      if (initArg === undefined) {
        die('the record states no recorded start (a wiped record, or a deleted field). It is never set again by '
          + 'itself; the operator sets it once with --initialise-record-start N');
      }
      if (snap.blocks.length) {
        const set = initialiseRecordStart(snap, Number(initArg), { setFrom: 'existing-record' });
        log({ event: 'record-start-initialised', block: set.block, setFrom: set.setFrom, history: set.history });
        changed = true;
      } else {
        coldStartFrom = Number(initArg);
        if (!Number.isSafeInteger(coldStartFrom) || coldStartFrom < 1) die(`--initialise-record-start ${initArg} is not a block number`);
        log({ event: 'record-start-pending', block: coldStartFrom, setFrom: 'cold-start' });
      }
    } else {
      requireRecordStart(snap);
      // SINGLE USE: the start is set, so the flag must be gone from the unit (lib/record-start.mjs).
      // Exit 78 (EX_CONFIG), its own code, so a unit can name it in RestartPreventExitStatus and
      // stop restarting until the operator has removed the flag, instead of looping on it.
      try { assertInitialiseFlagSpent(snap, initArg); } catch (e) { console.error(`follow-chain: ${e.message}`); process.exit(78); }
    }
    const lowerTo = arg('lower-record-start', undefined);
    if (lowerTo !== undefined && snap.recordStart && Number(lowerTo) !== snap.recordStart.block) {
      const e = lowerRecordStart(snap, Number(lowerTo), { reason: arg('record-start-reason', '') });
      log({ event: 'record-start-lowered', ...e });
      changed = true;
    }
    if (flag('mark-history-complete') && snap.recordStart && snap.recordStart.history !== 'complete') {
      // Each as DIR=SHA256: the seal the operator reviewed, which the history's own seal must equal.
      const specs = argv.flatMap((a, i) => (a === '--history' && i + 1 < argv.length ? [argv[i + 1]] : []));
      const histories = specs.map((spec) => {
        const at = spec.lastIndexOf('=');
        const dir = at > 0 ? spec.slice(0, at) : spec;
        const { snap: hs, seal } = readSealedHistory(dir);
        return { name: basename(dir), snap: hs, sealSha256: seal?.sha256, expectedSha256: at > 0 ? spec.slice(at + 1) : null };
      });
      const rs = markHistoryComplete(snap, histories, { genesisArchiveRoot: arg('genesis-archive-root', null) });
      log({ event: 'record-start-history-complete', block: rs.block, historySets: rs.historySets,
            historySeals: rs.historySeals, genesisArchiveRoot: rs.genesisArchiveRoot });
      changed = true;
    }
    keptStart = keptRecordStart(snap);
    if (changed && !dryRun) await saveSnapshot(snap);
  }

  const nodeInfo = await rpc('node_getNodeInfo');
  if (nodeInfo?.__err) die(`the node refused getNodeInfo: ${nodeInfo.__err}`);

  // ── PREFLIGHT, before a single poll ──────────────────────────────────────────────
  //
  // A watch that cannot replay is worse than no watch: it consumes the rare event it was
  // built to catch and produces a refusal. Two live mainnet transactions were lost exactly
  // that way before this existed. So the toolchain proves itself first, and a bad module is
  // a startup failure measured in seconds rather than a discovery made hours later on a
  // transaction that will never come back.
  if (!dryRun) {
    const pf = await preflightToolchain({ nodeBin, runtime, avm, ctWriter });
    if (!pf.ok) {
      for (const p of pf.problems) log({ event: 'preflight-failed', problem: p });
      die(`preflight failed; refusing to start a watch that cannot replay:\n  ` +
          pf.problems.join('\n  '));
    }
    log({ event: 'preflight-ok', note: pf.note ?? '' });
  }

  // Resolved once, at start, and not per catch: it is a fact about the driver this
  // process will use for every replay it makes, and re-reading it mid-watch would let a
  // snapshot claim two recorder versions for one session.
  //
  // AND IT FALLS BACK TO A FILE, because a PACKAGED runtime has no `.git`: it writes its
  // pinned revision to `.runtime-commit`. A real checkout always wins over a stamp that could
  // be stale. And git is trusted only for a runtime that IS its own repository: a runtime
  // directory that merely sits inside another repository would otherwise report THAT
  // repository's HEAD, with exit 0 (`lib/runtime-commit.mjs`). '' when neither source holds.
  const runtimeCommit = dryRun ? '' : runtimeCommitAt(runtime);

  const stopReached = () =>
    (until > 0 && caught >= until)
    || (untilComplete > 0 && completeBlockCount(snap) >= untilComplete);

  // ── THE SECOND BODY SOURCE, RESOLVED ONCE AND FAIL-SOFT ──────────────────────────
  //
  // FAIL-SOFT IS THE POINT, and it is not timidity. `lib/body-proxy.mjs`'s own header
  // records what the alternative cost: a single 503 from the store's one host, treated
  // as an answer, filed a key for the rest of a run, and the caller turned that into
  // `body-unavailable` — durability PERMANENT — on rows whose bodies the store still
  // served. A follower that REFUSED TO START because somebody else's host was down
  // would be the same mistake at a larger scale: the node path works without the
  // store, and losing a body is strictly better than losing the window.
  //
  // So every failure below logs a named event and leaves the loop on its node-only
  // behaviour, which is exactly what this tool did before this source existed.
  let proxy = null;
  let replayUrl = url;
  if (!dryRun && runtime && !noBodyStore) {
    let base = bodyStore;
    let why = '';
    if (!base) {
      try {
        // A refused host throws here and leaves the follower node-only: fail closed.
        base = storeBases(await readNetworkConfig(configRef), network, { allowHosts: allowStoreHosts })[0] ?? '';
        if (!base) why = `${configRef} declares no txCollectionFileStoreUrls for ${network}`;
      } catch (e) {
        why = `could not use ${configRef}: ${e.message}`;
      }
    }
    let basePath = '';
    if (base && !why) {
      try { basePath = storeBasePath(nodeInfo); }
      catch (e) { why = `could not derive the store path from node_getNodeInfo: ${e.message}`; }
    }
    if (base && basePath) {
      try {
        proxy = await startBodyProxy({
          upstreamUrl: url, runtime, storeBase: base, storeBasePath: basePath,
          bodyDir: join(snapDir, 'bodies'), rps: replayRps, crossCheckUrl,
          log: (m) => log({ event: 'body-proxy', message: m }),
        });
        replayUrl = proxy.url;
        log({ event: 'body-store', state: 'ready', store: `${base}/${basePath}/txs/`,
              proxy: proxy.url, network, derivedFrom: 'node_getNodeInfo',
              rollupVersion: nodeInfo.rollupVersion ?? null });
      } catch (e) {
        why = `the proxy would not start: ${e.message}`;
      }
    }
    if (!proxy) {
      // NOT a warning to be skimmed past. Every `body-gone` for the rest of this run is
      // a transaction this follower could have recovered and did not, and the reason is
      // on this line.
      log({ event: 'body-store', state: 'unavailable', reason: why || 'not resolved',
            consequence: 'a body pruned at the node is lost for this run, as before' });
    }
  } else if (!noBodyStore && !dryRun && !runtime) {
    log({ event: 'body-store', state: 'not-applicable',
          reason: 'no --runtime, so nothing is replayed and no body is needed' });
  }

  // THE CROSS-CHECK FAILS CLOSED. It lives in the body proxy; a run that asked for it and has
  // no proxy (it would not start, or --no-body-store) would replay unchecked, so it refuses.
  if (crossCheckUrl && !dryRun && !proxy) {
    console.error('follow-chain: refusing to replay: --cross-check-url was given but the body proxy that '
      + 'performs the cross-check is not running (it did not start, or --no-body-store), so replays would be '
      + 'unchecked (Chain-Data-Ingestion §4.9)');
    process.exit(2);
  }

  const startedAt = Date.now();
  const deadline = startedAt + deadlineMin * 60_000;
  // What a stop left between a save and a move of a replaced block's replays is finished first.
  if (!dryRun) await recoverHeld(snapDir, snap, log);
  const seen = new Set(snap.transactions.map((t) => t.txHash));
  const knownBlocks = new Map(snap.blocks.map((b) => [b.number, b]));
  let heldReplacement = null;   // lib/finality.mjs trackHeldReplacement
  const installedHeld = [];     // lib/held-containers.mjs promoteHeld: rows whose files wait for a move
  // A HELD GROUP THAT A CANDIDATE COULD NOT COMPLETE: `{ tx, block, hash, sincePoll }`. Later polls
  // ask that candidate's body first; while it is still not to be had, the group gets no turn and
  // the rest of the window does (PendingReplacements `pause`), and it is shown on the poll event.
  let heldBlocker = null;
  // A replacement open but not complete, across polls (lib/finality.mjs `trackOpenReplacement`).
  let openReplacement = null;
  // Whether a replay of `txHash` could be had now: the node keeps the body, or the store holds it
  // verified and is not throttled; and no cross-check stop is in force. Asks, writes nothing.
  const bodyObtainable = async (txHash) => {
    if (proxy && (proxy.crossCheckMismatched || proxy.crossCheckUnreachable)) return { obtainable: false, outcome: 'cross-check-stop' };
    const byHash = await rpc('node_getTxByHash', [txHash]);
    if (byHash && !byHash.__err) return { obtainable: true, outcome: 'node' };
    if (!proxy) return { obtainable: false, outcome: 'no-store' };
    if (proxy.storeThrottled) return { obtainable: false, outcome: 'store-throttled' };
    const ans = await proxy.inspect(txHash);
    return { obtainable: ans.outcome === 'verified', outcome: `store-${ans.outcome}` };
  };
  let caught = 0;
  let polls = 0;
  let bodiesFromStore = 0;
  /** The store's own tallies, named apart from the node's. A run that recovered nothing
   *  still reports zeros, because "this source was up and was never needed" and "this
   *  source was never asked" are different facts and a missing key states neither. */
  // THE BODY'S SHAPE, read before a replay is spent on it. See `decideFromShape` below.
  // Without a runtime nothing is replayed, so nothing needs it. A loader that fails leaves
  // the follower replaying every body and filing whatever the driver does as what it is.
  let publicCallsOf = null;
  if (!dryRun && runtime) {
    try { publicCallsOf = await nodeBodyPublicCalls(runtime); }
    catch (e) { log({ event: 'body-shape', state: 'unavailable', why: e.message,
                      consequence: 'no transaction is decided private-only this run' }); }
  }

  const bodyStoreStats = () => (proxy ? {
    bodyStore: {
      recovered: bodiesFromStore,
      served: proxy.stats.bodiesServed,
      fromDisk: proxy.stats.bodiesFromDisk,
      outcomes: proxy.stats.bodyOutcomes,
      storeFaults: proxy.stats.storeFaults,
      storeRetries: proxy.stats.storeRetries,
      storeThrottled: proxy.stats.storeThrottled,
    },
  } : { bodyStore: null });

  log({ event: 'start', chain, url, nodeVersion: nodeInfo.nodeVersion,
        knownTransactions: seen.size, knownBlocks: knownBlocks.size,
        intervalS, deadlineMin, until, untilComplete, dryRun,
        tickMaxCandidates: tickBound.maxCandidates, tickMaxMin: tickBound.maxMin,
        completeBlocks: completeBlockCount(snap),
        completeBlockNumbers: completeBlockNumbers(snap) });

  // Already there. A watch that would exit on its first predicate check must say so before
  // it polls, not look like a watch that ran and found nothing.
  if (stopReached()) {
    log({ event: 'done', reason: 'target-already-met', caught: 0, polls: 0,
          completeBlocks: completeBlockCount(snap),
          completeBlockNumbers: completeBlockNumbers(snap) });
    return 0;
  }

  // ── A DEAD ENDPOINT MUST NOT READ AS A QUIET CHAIN ──────────────────────────────
  //
  // `docs/BlockTracer-Chain-Ingestion.proposal.md` 6.1 states the risk ING-1 accepted
  // when it chose a public endpoint over a self-hosted node: this arm "has no retry, no
  // backoff and no circuit breaker" on its only source, so "a dead endpoint produces an
  // arm-length loop of `poll-error` lines and exits 1, which a naive supervisor treats
  // as 'this arm caught nothing'". Both conditions returned the SAME exit code and the
  // same shape of journal, and under the infra module the unit is `Restart = always`, so
  // an unreachable endpoint became an endless restart cycle whose logs look exactly like
  // a chain with nothing replayable in its window.
  //
  // The threshold mirrors `backfill-bodies.mjs`'s `STOP_AFTER_CONSECUTIVE_UNAVAILABLE`,
  // which is the same judgement about the same provider: a run of failures that does not
  // clear is the endpoint asking us to stop, not a transient to grind through. It is
  // CONSECUTIVE, and a single good poll resets it, because an arm that ran for hours over
  // an endpoint with occasional 5xx did its job and must not be failed for it.
  //
  // What this does NOT do is change what a healthy empty window reports: `caught === 0`
  // against a live endpoint still exits 1, which is what `BlockTracerIngestNotPolling`
  // and the arm's own `done` reason are read against.
  const POLL_FAILURES_BEFORE_GIVING_UP = 12;
  let consecutivePollFailures = 0;
  let unreachable = null;

  // THE CANDIDATES A BOUNDED TICK LEFT (lib/finality.mjs `DeferredCandidates`). The block
  // record stops below the oldest of them, so the backfill writes no row for one and claims no
  // progress past it; the next poll offers it again while it is in the window. In memory only:
  // a deferred block is not in the record, so a restart simply lists it again.
  const deferred = new DeferredCandidates();

  // THE DECLARATION CAN END WHILE THIS RUN GOES ON (§4.9: an entry is removed, or its last day passes). Asked
  // before each poll and before each replay; what was replayed until then is saved.
  let nodeRefused = null;
  while (Date.now() < deadline) {
    nodeRefused = REPLAY_NODE?.refusedNow() ?? null;
    if (nodeRefused) break;
    polls++;
    const tickStartedAt = Date.now();
    const tip = await rpc('node_getBlockNumber');
    const finalized = await rpc('node_getBlockNumber', ['finalized']);
    if (tip?.__err || finalized?.__err) {
      consecutivePollFailures++;
      log({ event: 'poll-error', tip, finalized, consecutive: consecutivePollFailures,
            givingUpAt: POLL_FAILURES_BEFORE_GIVING_UP });
      if (consecutivePollFailures >= POLL_FAILURES_BEFORE_GIVING_UP) {
        unreachable = `${consecutivePollFailures} consecutive polls of ${url} failed to `
          + `return a tip. That is the endpoint being unreachable, not a window with `
          + `nothing in it, and the two used to exit the same way.`;
        break;
      }
      await sleep(intervalS * 1000);
      continue;
    }
    // A good poll clears it: the breaker is about a SUSTAINED outage.
    consecutivePollFailures = 0;

    // ── 1. the replayable window, newest first ──────────────────────────────────────
    // Newest first because the oldest block in the window is the one about to finalize:
    // if two are waiting, the one with the least time left is NOT the one to take, since
    // it may prune mid-replay. The newest has the full window ahead of it.
    const candidates = [];
    // The lowest unrecorded height whose answer was unfit this poll: the record stays below it.
    let unfitLow = Infinity;
    // A RECORDED BLOCK THE NODE HAS REPLACED, ABOVE FINALITY (lib/finality.mjs
    // `PendingReplacements`): found here, swapped in place once its rows are complete.
    const pending = new PendingReplacements();
    for (let n = tip; n > finalized; n--) {
      const head = await rpc('node_getBlock', [n]);
      if (!head || head.__err) { if (!knownBlocks.has(n)) unfitLow = Math.min(unfitLow, n); continue; }
      const mana = String(head.header.totalManaUsed);
      const empty = /^0x0*$/.test(mana);
      const full = empty ? null : await rpc('node_getBlock', [n, { includeTransactions: true }]);
      const rep = recordedReplacement(knownBlocks, n, head, full);
      if (rep) {
        pending.open(rep, { snap, seen });
        log({ event: 'window-reorg-found', block: n, was: rep.was, now: rep.now, txs: rep.row.transactions.length });
      }
      if (unfitUnrecordedAnswer({ knownBlocks, n, head, full })) unfitLow = Math.min(unfitLow, n);
      // A REPLAY THE REORG MOVED, AND THE NEW BLOCK DOES NOT LIST: no longer deferred here.
      for (const tx of deferred.notListed(n, listedInAnswer(n, head, full))) {
        log({ event: 'deferred-not-listed', tx, block: n,
              consequence: 'the block at this height no longer lists it; it no longer holds the record below it' });
      }
      if (empty) continue;
      // EVERY TRANSACTION OF THE BLOCK, IN INDEX ORDER (L6, intra-block replay). This
      // skipped index > 0 as `not-first-in-block`, because the runtime could replay only the
      // first transaction against the parent state. The runtime now builds the state
      // transaction k saw from the parent state and the published effects of 0..k-1 (the
      // intra-block overlay, Chain-Data-Ingestion §3.1) and refuses by name where it cannot,
      // so every transaction is sent to it. Index order within the block is kept: blocks
      // stay newest first for the window's reason above, and the candidates of one block
      // stay together and in the order the body lists them. The selection is
      // `lib/finality.mjs windowCandidates`, so a selftest can drive it.
      // Only from answers fit to be believed, and at a recorded height only the recorded block's or
      // the opened replacement's (lib/finality.mjs `windowBlockCandidates`).
      candidates.push(...windowBlockCandidates({ knownBlocks, n, head, full, seen, opened: pending.has(n) }));
    }

    // A replaced block that needs no replay (it is empty, or every row is already from it) is
    // installed now; one that does goes first in the tick, so the swap completes in it.
    // `unsaved`: a change the per-replay save did not write because a replacement was held.
    // `installedHeld`: rows of installed swaps whose held files go in place after the next save; a
    // move that failed stays in it (it lives across polls) and is tried again after the next save.
    // The candidate that held a group back last time, asked first: its body back, it goes first in
    // the group; still gone, the group waits this poll. A group that is no longer pending (installed,
    // finalized, or replaced again) ends the hold.
    heldBlocker = await heldPauseStep({ blocker: heldBlocker, pending, obtainable: bodyObtainable, polls, log });
    const early = pending.installComplete(snap, { seen, knownBlocks, log, quietRefusal: Boolean(heldReplacement) });
    let unsaved = Boolean(early);
    if (early) installedHeld.push(...early.flatMap((r) => r.rows));
    // A swap that would not link is held across polls, and shown on every poll until it ends.
    heldReplacement = trackHeldReplacement(heldReplacement, pending.refused, tip, log);
    openReplacement = trackOpenReplacement(openReplacement, pending.refused ? null : pending, tip, log);
    const replayable = pending.orderFirst(candidates);
    log({ event: 'poll', n: polls, tip, finalized, windowBlocks: tip - finalized,
          inWindow: candidates.length, candidates: replayable.length,
          recordGap: snap.recordGap?.block ?? null,
          replacementHeld: heldReplacement
            ? { blocks: heldReplacement.blocks, brokenAt: heldReplacement.brokenAt, forBlocks: heldReplacement.forBlocks } : null,
          replacementPaused: pending.paused ?? null,
          replacementOpen: openReplacement ? { blocks: openReplacement.blocks, forBlocks: openReplacement.forBlocks } : null,
          caught, completeBlocks: completeBlockCount(snap),
          elapsedMin: Math.round((Date.now() - startedAt) / 60000) });

    // ── 2. take one, and ASK whether its body is still there ────────────────────────
    //
    // BOUNDED (lib/follower-tick.mjs): after `--tick-max-candidates` candidates or
    // `--tick-max-min` minutes, whichever comes first, the tick ends at the next block
    // boundary and the follower polls again; the run deadline is checked between candidates.
    // `offer` is one candidate's turn: `return` goes on to the next, `'stop'` ends the run.
    // Candidates whose block moved around their replay: deferred after the tick, so the record
    // stops below them and the backfill writes them no late row while they are in the window.
    const movedThisTick = [];
    const unprovableThisTick = [];   // replays with a state answer that could not be proven: deferred, with that reason
    const offer = async (c) => {
      // ONE ROW PER TRANSACTION: a candidate listed twice in one poll (a torn view: a replaced block
      // and a recorded one both listing it) is replayed once; and a candidate a row of the record
      // already names is never replayed in place, where its files are that row's.
      if (seen.has(c.txHash)) return 'skip';
      if (!pending.has(c.blockNumber) && snap.transactions.some((t) => t.txHash === c.txHash)) {
        log({ event: 'candidate-has-row', tx: c.txHash, block: c.blockNumber,
              consequence: 'not replayed in place: a row of the record names its files' });
        return 'skip';
      }
      // THE CROSS-CHECK STOPPED REPLAYING FOR THIS RUN. Two nodes disagreed (or the second
      // could not be asked), so no answer either gives is trusted until a person looks.
      // Observation continues; a later run replays what this one did not.
      if (proxy && (proxy.crossCheckMismatched || proxy.crossCheckUnreachable)) {
        log({ event: 'cross-check-stop', tx: c.txHash,
              state: proxy.crossCheckMismatched ? 'mismatch' : 'unreachable',
              first: proxy.stats.crossCheck.firstMismatch,
              consequence: 'not replayed this run; no row written for it' });
        return;
      }
      // The declaration ended: no further replay. The candidate is deferred, so the record stops
      // below it, and the run ends after this tick's save.
      if (REPLAY_NODE?.refusedNow()) { movedThisTick.push(c); return 'stop'; }
      const byHash = await rpc('node_getTxByHash', [c.txHash]);
      const bodyRetained = !!byHash && !byHash.__err;
      let bodySource = 'node';
      let storeOutcome = null;
      let storePublicCalls = null;
      if (!bodyRetained) {
        // Inside the window by arithmetic and pruned in fact — at THE NODE. That is an
        // observation about the node's mempool and it is not, by itself, a statement
        // about the transaction: the store may hold the body, and if it does the replay
        // proceeds through the proxy with the driver none the wiser.
        if (!proxy) {
          log({ event: 'body-gone', tx: c.txHash, block: c.blockNumber,
                askedStore: false, reason: 'no body store resolved for this run' });
          return;
        }
        // THE STORE'S OWN ANSWER, before a process is spent on it. `inspect` decodes the
        // body once and caches it, so the replay a moment later pays nothing for this.
        const ans = await proxy.inspect(c.txHash);
        storeOutcome = ans.outcome;
        storePublicCalls = ans.publicCalls;
        if (ans.outcome !== 'verified') {
          // NOT recorded as permanent here. `absent` is the store saying it holds no
          // such body; `unavailable` is the store being unreachable, which says nothing
          // about the transaction at all — `lib/refusal.mjs` keeps those apart and the
          // guard on `refuseBodyUnavailable` refuses to let a run that only watched the
          // node assert a permanence it did not check. This loop writes no row for
          // either, exactly as it wrote none before; what has changed is that the
          // reason is now the STORE's answer and not an assumption.
          log({ event: 'body-gone', tx: c.txHash, block: c.blockNumber,
                askedStore: true, storeOutcome: ans.outcome, storeReason: ans.reason });
          return;
        }
        if (proxy.storeThrottled) {
          // The store has refused past the honoured wait. Every later transaction would
          // read `unavailable` for a reason that is a property of this run, so the run
          // stops asking rather than filing a queue of them.
          log({ event: 'body-store', state: 'throttled', tx: c.txHash,
                consequence: 'no further bodies are sought from the store this run' });
          return;
        }
        bodySource = 'store';
        bodiesFromStore += 1;
        log({ event: 'body-recovered', tx: c.txHash, block: c.blockNumber,
              storeOutcome: ans.outcome, publicCalls: ans.publicCalls,
              note: 'the node had pruned this body; the file store served it' });
      }
      log({ event: 'catch', tx: c.txHash, block: c.blockNumber, tip, finalized,
            blocksOfHeadroom: c.blockNumber - finalized });
      if (dryRun) { seen.add(c.txHash); return; }

      // THE BLOCK AROUND THE REPLAY (lib/finality.mjs `replayBlockMoved`): read directly before, and
      // again directly after, so the row names the block its replay ran on, not the poll's.
      const blockBefore = await rpc('node_getBlock', [c.blockNumber]);
      const capturedAt = new Date().toISOString();
      // A REPLAY FOR A REPLACED BLOCK STILL HELD writes beside the record, not over the container
      // of the old block's row the record keeps (lib/held-containers.mjs); moved in after the save
      // that installs it, removed if the swap is dropped.
      const writeBase = pending.has(c.blockNumber) ? await heldBase(snapDir, c.blockHash, c.txHash) : snapDir;
      const ctRel = `ct/${c.txHash}.ct`;
      // The source bundle sits beside the container in the snapshot and is asked for on
      // every replay. `replayTransaction` names it in the row only when the driver actually
      // wrote bundles into it — see `sourceBundleCount` there.
      const srcRel = `sources/${c.txHash}.json`;
      // IN PLACE, NOTHING OLD UNDER THESE NAMES: a row dropped earlier (another block's) left its
      // files, and a replay that writes no sources would have the old file named on its row. No row
      // of the record names them (this transaction has none), so they go.
      if (writeBase === snapDir) {
        await rm(join(snapDir, ctRel), { force: true });
        await rm(join(snapDir, srcRel), { force: true });
      }
      // ── A PRIVATE-ONLY TRANSACTION IS DECIDED FROM ITS BODY, BEFORE ANY REPLAY ─────────
      //
      // This producer used to replay first and reclassify the crash: upstream reads
      // `data.forPublic.nonRevertibleAccumulatedData`, `forPublic` is `undefined` when there
      // is no public half, and `looksLikePrivateOnlyCrash(decided)` turned that TypeError into
      // `private-only`, keeping `refusal` and `detail` on the row as "evidence". That is an
      // inference from an exception, and it has two costs. Any TypeError with the same
      // wording on a transaction that DOES have a public half is silently published as "the
      // chain never published this execution". And the private-only row carries a refusal
      // class and a crash message that are not about it.
      //
      // MEASURED 2026-12-10: mainnet 0x24836097… (block 85566), filed by the production
      // follower as private-only with `refusal: "TypeError"` and that detail. Its body,
      // decoded with the pinned runtime: `forPublic` undefined, `numberOfPublicCalls()` 0.
      // The label was right and the reasoning was not.
      //
      // So the count is read from the body: the store's answer when the store served it
      // (`inspect` decodes it), the node's `getTxByHash` answer otherwise. Zero is
      // `private-only` with no replay, no `refusal` and no `detail`. A body this producer
      // cannot read the shape of is REPLAYED, and whatever the driver does is filed as what
      // it is, a crash included. `ingest-range.mjs` has decided it this way all along.
      let publicCalls = null;
      if (bodySource === 'store') publicCalls = storePublicCalls ?? null;
      else if (publicCallsOf) {
        try { publicCalls = await publicCallsOf(byHash); }
        catch (e) {
          log({ event: 'body-shape', state: 'unreadable', tx: c.txHash, block: c.blockNumber,
                why: `${e?.constructor?.name ?? 'Error'}: ${String(e?.message ?? e).split('\n')[0]}`,
                consequence: 'replayed; its outcome is whatever the driver does' });
        }
      }
      // THE BLOCK'S BUDGET (`--block-budget-s`): this replay gets its own budget or what is
      // left of its block's, whichever is less, and none at all once the block's is spent.
      const txBudgetS = publicCalls === 0 ? 0 : blockBudgets.budgetFor(c.blockNumber, replayBudgetS);
      const replayStarted = Date.now();
      // ITS OWN PATH ON THE PROXY, one per replay: its state answers are counted for it alone.
      const session = proxy ? proxy.replaySession(c.txHash) : null;
      const decided = publicCalls === 0
        ? { replayed: false, publicCalls: 0,
            ...chainPublishedNoPublicExecution({ blockNumber: c.blockNumber }) }
        : txBudgetS === 0
        ? blockBudgetSpent(c.blockNumber, blockBudgetS)
        : await replayTransaction({
            // THROUGH THE PROXY when one is up: it answers `getTxByHash` from the file store
            // and forwards everything else, so a body the node has pruned is transparent to
            // the driver — and the proxy is also the one choke point pacing the endpoint,
            // which `aztec-testnet.drpc.org` makes necessary at 12 req/s sustained.
            // the session above: its own path, so its state answers are counted for it alone
            nodeBin, runtime, url: session ? session.url : replayUrl, txHash: c.txHash, blockNumber: c.blockNumber,
            // the store's answer for this key, when this run asked it: what decides whether a
            // runtime SettledTransactionNotFound is body-unavailable or not-attempted
            storeOutcome: storeOutcome ?? undefined,
            ctPath: join(writeBase, ctRel), ctRelative: ctRel,
            sourcesPath: join(writeBase, srcRel), sourcesRelative: srcRel,
            avm, ctWriter, compactThreshold, budgetS: txBudgetS, metaDatV7,
          }).catch((e) => {
            if (!(e instanceof ContainerConversionFailed)) throw e;
            return { conversionFailed: e.message };
          });
      // THE BLOCK'S TIME IS SPENT FIRST, before anything below can `continue`: a replay discarded
      // for a cross-check disagreement still ran, and its time counts against its block's budget.
      if (publicCalls !== 0 && txBudgetS !== 0) blockBudgets.spend(c.blockNumber, Date.now() - replayStarted);
      // A disagreement that arrived DURING this replay is not this transaction's outcome:
      // the proxy refused a call, and the driver's death on it says nothing about the
      // transaction. Write no row; the loop head above stops further replays this run.
      if (proxy && (proxy.crossCheckMismatched || proxy.crossCheckUnreachable)) {
        log({ event: 'cross-check-stop', tx: c.txHash,
              state: proxy.crossCheckMismatched ? 'mismatch' : 'unreachable',
              first: proxy.stats.crossCheck.firstMismatch,
              consequence: 'the replay in flight is discarded; no row written for it' });
        // its files go too (no row names them; held ones go with their block at the tick's end)
        if (writeBase === snapDir) {
          await rm(join(snapDir, ctRel), { force: true });
          await rm(join(snapDir, srcRel), { force: true });
        }
        return;
      }
      // A STATE ANSWER THAT COULD NOT BE PROVEN (the second node had pruned the block and the
      // first node's answer carried no proof: Chain-Data-Ingestion §4.9 limit 4) DECIDES NOTHING:
      // no row, its files go, and it is DEFERRED like a replay whose block moved, so the follower
      // goes on with the next one and never stands still at it. (A contradiction stops above.)
      const account = session ? session.take() : { compared: 0, proven: 0, unprovable: [] };
      if (account.unprovable.length) {
        log({ event: 'state-unprovable', tx: c.txHash, block: c.blockNumber, unprovable: account.unprovable,
              consequence: 'no row written; the replay\'s files are dropped, and it is deferred' });
        if (writeBase === snapDir) {
          await rm(join(snapDir, ctRel), { force: true });
          await rm(join(snapDir, srcRel), { force: true });
        } else {
          await discardHeld(snapDir, [{ txHash: c.txHash, blockHash: c.blockHash }], { dropEmptyAfter: false });
        }
        unprovableThisTick.push(c);
        return;
      }
      // A CONVERSION THAT FAILED IS NO ROW: the container is dropped and the transaction is
      // offered again, like any replay that ended without one.
      if (decided.conversionFailed) {
        log({ event: 'container-conversion-failed', tx: c.txHash, block: c.blockNumber, why: decided.conversionFailed,
              consequence: 'no row written; the replay\'s files are dropped, and it is offered again' });
        await rm(join(writeBase, ctRel), { force: true });
        await rm(join(writeBase, srcRel), { force: true });
        return;
      }
      const moved = replayBlockMoved(c, blockBefore, await rpc('node_getBlock', [c.blockNumber]), decided);
      if (moved) {
        log({ event: 'replay-block-moved', tx: c.txHash, ...moved,
              consequence: 'no row written; the replay\'s files are dropped, and the window offers it again' });
        if (writeBase === snapDir) {
          await rm(join(snapDir, ctRel), { force: true });
          await rm(join(snapDir, srcRel), { force: true });
        } else {
          await discardHeld(snapDir, [{ txHash: c.txHash, blockHash: c.blockHash }], { dropEmptyAfter: false });
        }
        movedThisTick.push(c);
        return;
      }

      const row = {
        txHash: c.txHash,
        blockNumber: c.blockNumber,
        txIndexInBlock: c.txIndexInBlock,
        revertCode: c.revertCode,
        transactionFee: c.transactionFee,
        // §5.3's cost VECTOR and execution partition. `transactionFee` stays beside the
        // vector because it is the receipt's own field name and this snapshot records what
        // the node said, not only what the published page needs.
        cost: costVectorForRow(c.transactionFee),
        executions: executionsForRow(),
        bodyRetained,
        // WHICH SOURCE SERVED THE BODY THIS ROW WAS REPLAYED FROM. `bodyRetained` used
        // to be the constant `true` here because the loop could not reach this line any
        // other way; now it can, and a row that says `true` when the node had pruned the
        // body would misreport the one fact that makes the recovery visible.
        bodySource,
        ...(storeOutcome ? { storeOutcome } : {}),
        effectVisible: true,
        // Every index reaches this line since L6, so the field is the transaction's own.
        firstInBlock: c.txIndexInBlock === 0,
        // The block this replay ran on (read around it, above); the row is kept only where the
        // record holds that block.
        blockHash: c.blockHash,
        capturedAt,
        capturedWindow: { tip, finalized, replayableFrom: finalized + 1, replayableTo: tip },
        // WHICH BUILD RECORDED THIS CONTAINER, stamped on the row that carries it.
        //
        // A follow runs for days and the recorder is improved during those days, so a
        // snapshot accumulates containers from more than one build. `provenance.runtimeCommit`
        // is ONE value for the whole file and cannot say that; used as the answer it makes
        // publishing a container from a newer build require moving the snapshot's commit,
        // which re-derives the `/t/**` address of every container an older build produced
        // and files their bytes under a build that never ran them. `ingest.nim` derives
        // `recorderVersion` from this field first for exactly that reason — grep
        // `recordedBy` there for the full fallback chain.
        recordedBy: runtimeCommit,
        // PER ROW (§4.9): the node this row was replayed against, never a URL.
        replayNode: REPLAY_NODE.provenance,
        // HOW ITS STATE WAS CHECKED, only with a second node and only when it read state.
        ...(proxy?.stats.crossCheck.url && account.compared + account.proven > 0
          ? { stateCheck: account.proven === 0 ? 'compared' : account.compared === 0 ? 'proven' : 'mixed' } : {}),
        ...decided,
        // the candidate's height and index, as numbers, over any the driver reported (checked equal above)
        blockNumber: c.blockNumber,
        txIndexInBlock: c.txIndexInBlock,
      };
      // A row for a replaced block is held until that block is complete, then installed with it.
      // Its `captures` entry is held with it: a replay whose row is dropped yielded nothing.
      const capture = {
        capturedAt,
        by: 'tools/chain/follow-chain.mjs',
        window: { tip, finalized, replayableFrom: finalized + 1, replayableTo: tip,
                  blocks: tip - finalized },
        nodeVersion: nodeInfo.nodeVersion,
        runtimeCommit,
        yielded: [{ txHash: c.txHash, outcome: decided.outcome }],
      };
      if (pending.takesRow(row)) pending.addRow(row, capture);
      else { snap.transactions.push(row); (snap.captures ??= []).push(capture); }
      seen.add(c.txHash);
      const installed = pending.installComplete(snap, { seen, knownBlocks, log, quietRefusal: Boolean(heldReplacement) });
      if (installed) installedHeld.push(...installed.flatMap((r) => r.rows));
      unsaved = true;

      // `firstCapturedAt` is pinned BEFORE `capturedAt` is overwritten, and falls back to
      // the value being replaced rather than to the new one: the snapshot being grown was
      // captured by the one-shot scan, whose `capturedAt` is the earliest moment this
      // chain was looked at and is the honest lower bound for "captured over".
      const priorCapturedAt = snap.provenance?.capturedAt;
      // The grown snapshot's provenance is PUBLISHABLE: an `endpoint` an earlier build wrote
      // is dropped here, and this run's replay node is stated without its URL.
      snap.provenance = {
        ...publishableProvenance(snap.provenance),
        kind: 'live-capture',
        chain, label,
        ...(dryRun ? {} : { replayNode: REPLAY_NODE.provenance }),
        capturedAt,
        firstCapturedAt: snap.provenance?.firstCapturedAt ?? priorCapturedAt ?? capturedAt,
        // §5.3's two, RESTATED ON THE GROW PATH and not only on the start path.
        //
        // This literal spreads the provenance of a snapshot that was already on disk, so
        // it carried these forward only when the tool that wrote that snapshot stated
        // them. A follower pointed at a snapshot from an earlier build therefore grew it
        // into one the reader refuses — the same hole `ingest-range.mjs` had, one file
        // over, and `lib/producer-scan.mjs` R3 is what named it. The values are this
        // producer's own either way, so restating them is a no-op on a snapshot this tool
        // started: a key present in the spread keeps its position and takes the new value,
        // which is the same value.
        recorder: { ...RECORDER },
        prestateStrategy: PRESTATE_STRATEGY,
        // ── FOUR FALLBACKS, BECAUSE `JSON.stringify` DROPS `undefined` ──────────
        //
        // `rollupAddress` already had `?? ''` and the three beside it did not, and the
        // asymmetry published a snapshot the reader crashed on. `JSON.stringify` OMITS a
        // key whose value is `undefined`, so a node whose `getNodeInfo` answer lacks a
        // field writes a snapshot with no such member while this source says it writes
        // one — and `ingest.nim` read four of these by unguarded bracket access, which
        // raises `KeyError` in Nim's `std/json`.
        //
        // Measured 2026-09-11: the real follower against Aztec MAINNET
        // (`https://aztec.drpc.org`, node 5.2.0) produced `provenance` with `kind`,
        // `chain`, `label`, `endpoint`, `firstCapturedAt`, `capturedAt`, `nodeVersion`
        // and `runtimeCommit` — and no `l1ChainId`, `rollupVersion` or `rollupAddress`.
        // The committed testnet fixtures all carry `l1ChainId: 11155111`, so the
        // asymmetry was mainnet-only and invisible to every fixture and every test.
        //
        // `''` RATHER THAN OMITTING THE KEY, deliberately. An absent member says
        // "this producer does not write this"; an empty one says "this node did not
        // answer it", which is the fact. The reader is fixed too — an optional member
        // must not be a crash on either side of the seam — but a producer that writes
        // the shape it documents is the half that keeps the seam checkable.
        nodeVersion: nodeInfo.nodeVersion ?? '',
        l1ChainId: nodeInfo.l1ChainId ?? '',
        rollupVersion: nodeInfo.rollupVersion ?? '',
        rollupAddress: nodeInfo.l1ContractAddresses?.rollupAddress ?? '',
        // `runtimeCommit` IS PINNED TO THE FIRST BUILD THAT WROTE THIS SNAPSHOT, and it
        // is pinned the same way and for the same reason as `firstCapturedAt` above.
        //
        // IT USED TO BE OVERWRITTEN ON EVERY CATCH, and that was a provenance defect one
        // recorder upgrade away from firing. `ingest.nim` reads this as the FALLBACK for a
        // container that names no recorder of its own — the transactions of the initial
        // one-shot scan, and every row written before `recordedBy` existed. Moving it
        // re-derives their `/t/**` addresses under a build that did not record them, which
        // is precisely what `traceArtifactId`'s commitment to `recorderBuild` exists to
        // prevent. So the fallback stays where it was and the moving value is stated per
        // container by `recordedBy` above, and per catch by `captures[].runtimeCommit`.
        //
        // `latestRuntimeCommit` keeps the thing the old assignment was actually useful for
        // — "which build was running most recently" — without it being load-bearing for
        // any address.
        runtimeCommit: snap.provenance?.runtimeCommit ?? runtimeCommit,
        latestRuntimeCommit: runtimeCommit,
        tool: 'tools/chain/follow-chain.mjs',
      };
      snap.window = { tip, finalized, replayableFrom: finalized + 1, replayableTo: tip,
                      blocks: tip - finalized };

      // `detail` IS THE ONLY FIELD THAT SAYS WHY, AND IT USED TO BE DROPPED HERE.
      //
      // `decideOutcome` fills `detail` from the runtime's stderr (`refusalDetail`, bounded
      // to three informative lines and 400 chars) precisely so a refusal can be read
      // without the runtime in front of you. The row written to the snapshot got it via
      // `...decided` below, but THIS LINE — the journal, and `follow.jsonl` — named only
      // `refusal`, which is the runtime's class name.
      //
      // Measured on high-mem-server's aztec-testnet follower, 2026-11-16: of 2,553 refused
      // rows, 2,533 were `refusal: "Error"` — a bare JS Error, the least informative name
      // a class can have. `journalctl -u blocktracer-ingest` therefore said "Error" 2,533
      // times and nothing else, and diagnosing it meant parsing a 13 MB snapshot off the
      // host. The detail those rows carried names the fault in one line:
      //
      //   Error: Value 0x…1a19 is greater or equal to field modulus.
      //
      // A value a reader has to go somewhere else to reach is a value this log does not
      // have. `?? null` is explicit because `JSON.stringify` drops `undefined`, so a
      // reproduced replay would otherwise have no `detail` KEY at all and a consumer
      // reading the field would not be able to tell that from a refusal that failed to
      // explain itself.
      log({ event: 'replayed', tx: c.txHash, outcome: decided.outcome,
            completeBlocks: completeBlockCount(snap),
            effects: decided.effects
              ? `${decided.effects.matched}/${decided.effects.matched + decided.effects.mismatched}`
              : null,
            steps: decided.recording?.steps, refusal: decided.refusal,
            detail: decided.detail ?? null });

      if (decided.replayed) caught++;
      recount(snap);
      // NOTHING HALF DONE IS SAVED: while a replaced block is held, the old one stays recorded.
      if (pending.size === 0) { await saveSnapshot(snap); unsaved = false; installedHeld.push(...await promoteHeld(snapDir, installedHeld.splice(0), log, { snap })); }
      heartbeat('replayed', { tx: c.txHash });
      if (stopReached()) return 'stop';
    };
    // ONE CANDIDATE OF A HELD GROUP THAT ENDS WITHOUT A ROW (its body gone, the store throttled, a
    // cross-check stop, its block moved) means the group cannot complete this tick: no more of it is
    // replayed, and later polls ask that candidate first (`heldBlocker` above).
    let groupStalled = false;
    const offerOne = async (c) => {
      const held = pending.has(c.blockNumber);
      if (held && groupStalled) return 'skip';
      const r = await offer(c);
      if (held && !seen.has(c.txHash) && !groupStalled) {
        groupStalled = true;
        heldBlocker = { tx: c.txHash, block: c.blockNumber, hash: c.blockHash, sincePoll: polls };
        log({ event: 'held-replay-paused', tx: c.txHash, block: c.blockNumber,
              consequence: 'no more of this replaced group is replayed this tick; later polls ask this candidate first' });
      }
      return r;
    };
    const tick = await runBoundedTick(replayable, offerOne, {
      startedAt: tickStartedAt, deadline,
      maxCandidates: tickBound.maxCandidates, maxMs: tickBound.maxMs,
      // The replaced blocks are one unit: the bound never ends a tick between two of them.
      together: (a, b) => a.blockNumber === b.blockNumber || (pending.has(a.blockNumber) && pending.has(b.blockNumber)),
    });
    // A replaced block the tick did not complete: its held rows go, the old block stays recorded.
    // Every pending block's whole `.held/<hash>/` goes with it, whatever wrote there.
    const droppedHashes = pending.heldHashes();
    pending.discardIncomplete({ seen, log });
    // What the tick changed while a replacement was held (rows of other blocks, an install with no
    // replay), saved now that nothing is held, BEFORE anything is removed: a removal that fails
    // must not cost the rows this tick replayed. Then the installed swaps' held files go in place.
    if (unsaved && !dryRun) {
      recount(snap);
      await saveSnapshot(snap);
    }
    // The dropped groups' held folders: no row names them. A removal that fails is said and left;
    // the next replay into that folder clears it first (`heldBase`), and a restart's recovery
    // (`recoverHeld`) settles what is left.
    if (!dryRun) {
      try { await discardHeldBlocks(snapDir, droppedHashes); }
      catch (e) {
        log({ event: 'held-discard-failed', blocks: droppedHashes, why: String(e?.message ?? e).split('\n')[0],
              consequence: 'the rows are saved; the held files stay until the next replay there or a restart clears them' });
      }
    }
    // After the tick's saves: every move still waiting (one that failed earlier included).
    if (!dryRun && installedHeld.length) installedHeld.push(...await promoteHeld(snapDir, installedHeld.splice(0), log, { snap }));
    // What the tick reached is no longer deferred, whatever it decided for it.
    deferred.reached(replayable.slice(0, tick.done));
    deferred.defer(movedThisTick);
    deferred.defer(unprovableThisTick, 'state-unprovable');
    if (tick.left.length) {
      // NO OUTCOME FOR WHAT THE TICK DID NOT REACH: deferred, so the record stops below it and
      // the backfill writes no row for it; the next poll offers it again while it is in the
      // window.
      deferred.defer(tick.left);
      if (tick.reason !== 'stop') {
        log({ event: 'tick-bounded', reason: tick.reason,
              candidatesDone: tick.done, candidatesLeft: tick.left.length,
              blocksLeft: new Set(tick.left.map((c) => c.blockNumber)).size,
              elapsedS: Math.round(tick.elapsedMs / 1000), tip, finalized,
              tickMaxCandidates: tickBound.maxCandidates, tickMaxMin: tickBound.maxMin });
      }
    }

    // ── 3. backfill the block record so the chain stays contiguous ──────────────────
    // The explorer renders a block list; a snapshot with a hole in it would render one
    // too. Cheap when caught up (a block a minute), one larger catch-up on first run.
    if (!dryRun) {
      // FROM THE RECORD'S HEAD + 1, or, on a cold start, from the block the operator named
      // (--initialise-record-start N). Never from a cap below the tip: a start the follower
      // picked by itself would be a recorded start nobody set.
      const known = snap.blocks.map((b) => b.number);
      if (!known.length && coldStartFrom === null) {
        die('the record holds no block and no cold-start block was named (--initialise-record-start N)');
      }
      const highest = known.length ? Math.max(...known) : coldStartFrom - 1;
      const from = highest + 1;
      // THE RECORD STOPS BELOW THE OLDEST BLOCK A BOUNDED TICK LEFT IN THE WINDOW
      // (lib/finality.mjs `DeferredCandidates.ceiling`). The record's head is this follower's
      // progress, read by everything downstream, and a cut-short tick must not claim a block
      // it did not complete. The tip when nothing is deferred, as before.
      const recordTo = Math.min(deferred.ceiling(tip, finalized), unfitLow - 1);
      const gapBefore = JSON.stringify(snap.recordGap ?? null);
      const { added, gap } = await recordBlocks(snap, {
        from, to: recordTo,
        getBlock: (n, full) => rpc('node_getBlock', full ? [n, { includeTransactions: true }] : [n]),
        seen, knownBlocks, deferred, heartbeat, log, finalized,
      });
      // THE RECORD HOLDS EVERY BLOCK BELOW ITS HEAD. A block the node would not answer for stops
      // the backfill there, by name (lib/finality.mjs `recordBlocks`); the next tick resumes at it.
      if (gap) {
        log({ event: 'record-gap', block: gap.block, reason: gap.reason, attempts: gap.attempts,
              firstAt: gap.firstAt, error: gap.error,
              consequence: 'the record stops below this block; the next tick resumes at it' });
      }
      const gapChanged = JSON.stringify(snap.recordGap ?? null) !== gapBefore;
      // A COLD START sets the recorded start once its first block (N) is recorded.
      if (snap.recordStart === undefined && coldStartFrom !== null && snap.blocks.length) {
        const set = initialiseRecordStart(snap, coldStartFrom, { setFrom: 'cold-start' });
        keptStart = keptRecordStart(snap);
        log({ event: 'record-start-initialised', block: set.block, setFrom: set.setFrom, history: set.history });
      }
      // ── 3b. RE-CHECK WHAT HAS FINALIZED SINCE THE LAST TICK (lib/finality.mjs) ──────
      // The record above reaches the proposed tip (or the block below the oldest one a
      // bounded tick left), and a reorg or a pruned epoch can replace
      // a block there. Each newly finalized height is compared with the node; a replaced
      // block is swapped for the canonical one and its rows re-decided.
      const rec = await reconcileFinalized(snap, {
        finalized,
        getBlock: (n, full) => rpc('node_getBlock', full ? [n, { includeTransactions: true }] : [n]),
        seen, log,
      });
      for (const r of rec.replaced) {
        knownBlocks.set(r.number, snap.blocks.find((b) => b.number === r.number));
      }
      if (added || rec.replaced.length) {
        snap.blocks.sort((a, b) => b.number - a.number);
        // EXTENDING THE BLOCK RECORD IS ALSO A CAPTURE, so the moment and the window move
        // with it. Updating these only on a catch left the snapshot claiming it was read
        // at 07:39 while carrying blocks the follower had just fetched at 16:49 — and the
        // published sentence "the replay window was blocks A–B at that moment" then
        // described a window nine hours stale. `firstCapturedAt` is pinned to the moment
        // BEFORE this watch started, which is what makes the accumulated phrasing in
        // `ingest.nim` say something true about both ends.
        snap.provenance = {
          ...snap.provenance,
          firstCapturedAt: snap.provenance?.firstCapturedAt
            ?? snap.provenance?.capturedAt ?? new Date().toISOString(),
          capturedAt: new Date().toISOString(),
          nodeVersion: nodeInfo.nodeVersion,
          runtimeCommit: snap.provenance?.runtimeCommit ?? runtimeCommit,
        };
        snap.window = { tip, finalized, replayableFrom: finalized + 1, replayableTo: tip,
                        blocks: tip - finalized };
        recount(snap);
        await saveSnapshot(snap);
        // `highest` is the RECORD's head, which a bounded tick holds below a block it left;
        // the polled tip is on the `poll` event.
        log({ event: 'backfill', added, highest: snap.blocks[0]?.number ?? null,
              ...(recordTo < tip ? { heldBelowTip: tip - recordTo } : {}) });
      } else if (gapChanged) {
        // The gap is on the record even when no block was added: it is what the head waits on.
        await saveSnapshot(snap);
      }
    }

    if (stopReached()) {
      log({ event: 'done', reason: 'until-reached', caught, polls,
            bodiesFromStore, completeBlocks: completeBlockCount(snap),
            completeBlockNumbers: completeBlockNumbers(snap),
            ...bodyStoreStats() });
      await proxy?.close();
      return 0;
    }
    await sleep(intervalS * 1000);
  }

  // The code a start with the same declaration exits with, so a supervisor sees one reason.
  if (nodeRefused) {
    console.error(`follow-chain: ${nodeRefused}`);
    log({ event: 'done', reason: 'replay-node-refused', caught, polls,
          bodiesFromStore, completeBlocks: completeBlockCount(snap),
          completeBlockNumbers: completeBlockNumbers(snap),
          ...bodyStoreStats(),
          elapsedMin: Math.round((Date.now() - startedAt) / 60000) });
    await proxy?.close();
    return 65;
  }

  // THE BREAKER GETS ITS OWN REASON AND ITS OWN EXIT CODE, which is the whole point:
  // `deadline` means the arm watched a reachable chain and its time ran out, and
  // `endpoint-unreachable` means it never got an answer. 69 is sysexits' EX_UNAVAILABLE,
  // so a supervisor or a reader can separate the two without parsing the journal.
  if (unreachable) {
    log({ event: 'done', reason: 'endpoint-unreachable', detail: unreachable,
          url, caught, polls, consecutivePollFailures,
          bodiesFromStore, completeBlocks: completeBlockCount(snap),
          completeBlockNumbers: completeBlockNumbers(snap),
          ...bodyStoreStats(),
          elapsedMin: Math.round((Date.now() - startedAt) / 60000) });
    await proxy?.close();
    return 69;
  }

  log({ event: 'done', reason: 'deadline', caught, polls,
        bodiesFromStore, completeBlocks: completeBlockCount(snap),
        completeBlockNumbers: completeBlockNumbers(snap),
        ...bodyStoreStats(),
        elapsedMin: Math.round((Date.now() - startedAt) / 60000) });
  // THE SUMMARY IS THE EVIDENCE, and it is on the `done` event rather than only in the
  // per-transaction lines, because a run of hours is read by its last line. `recount.mjs`
  // counts `bodyRetained` over the committed rows and will now report fewer than
  // `tracesPublished` whenever this source did its job — which is the correct reading and
  // would otherwise look like a contradiction to anyone who had not seen these numbers.
  await proxy?.close();
  return caught > 0 ? 0 : 1;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error(`follow-chain: ${e.stack ?? e.message}`);
  process.exit(2);
});
