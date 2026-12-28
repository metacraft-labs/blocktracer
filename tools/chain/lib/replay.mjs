// replay.mjs — the ONE implementation of "did this transaction replay, and may the
// recording be used as evidence".
//
// WHY THIS IS A MODULE AND NOT TWO COPIES. `capture-chain.mjs` (the one-shot scan) and
// `follow-chain.mjs` (the follower) both have to decide the same three-way question, and
// the answer is subtle enough that a second spelling of it would drift. This repository
// has already paid for a restatable condition once: `costLabel` guarded the cost join and
// `txMetadataRows` spelled the same join a second time without the guard, and ten of
// twelve reviewers filed the dangling separator that produced. The finding recorded then
// applies here verbatim — "what was wrong was never the condition, it was that the
// condition was restatable at all".
//
// THE RULE, stated once:
//
//   1. A NON-ZERO EXIT IS NOT THE SAME QUESTION AS "DID IT REPLAY". The driver exits 1
//      when the replay's effects do not reproduce the block's — and still completes the
//      execution, still writes the container, and still prints its full report on stdout.
//      So the REPORT decides, and the exit code is consulted only when there is no report.
//      Reading the exit code alone once filed a transaction that matched 11 of 13 effects
//      as `refusal: unknown` with a truncated line of stderr for a reason.
//
//   2. NO REPORT ⇒ REFUSAL, by name. The runtime names its refusals; the row keeps the
//      name, so the snapshot says which transaction could not be replayed and why rather
//      than silently omitting it.
//
//   3. A REPORT WITH NO CONTAINER ON DISK IS A REFUSAL, not a replay. The driver claimed
//      success and wrote nothing; publishing a row that points at a missing container
//      would be worse than saying so.
//
//   4. REPRODUCED OR NOT, THE RECORDING IS REAL AND IT STEPS. The distinction the explorer
//      needs is not "did this work" but "may this be used as evidence of what the chain
//      did", and those are different answers. A divergent trace is a correct recording of
//      an execution that disagreed with the block: a thing worth showing, and a thing that
//      must never be shown silently. It is `divergent` — which the client renders as
//      `taDivergent` behind a non-dismissible banner — and it is NOT a refusal.
//
// What this module will never do is manufacture a verdict. There is no path here that
// produces `replayed` without a driver report whose own `verdict.reproduced` is true, and
// no path that publishes a container the driver did not write.

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { redactNodeRefs } from './redact-node-refs.mjs';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { containerVersion } from './producer-runtime.mjs';
import { RECORDER } from './producer-facts.mjs';
import { classifyRefusal, storeWasAskedAndSaidNoBody, refuseSettledNotFoundStoreNotAsked } from './refusal.mjs';

/** THE REPLAY'S TIME BUDGET, in whole seconds: passed to the driver as `--budget-s`.
 *
 *  1200 s because the slowest replay measured that still converged took 902 s (aztec mainnet,
 *  2026-12-19: rows at blocks 89,250-89,321, 22 hydration rounds each, 317-902 s). Every
 *  measured converging replay fits with about 30% to spare, and the worst case the runtime's
 *  round bound allows (64 rounds at up to 30 s, about 32 min) is cut to 20. The runtime refuses
 *  over budget by name (`ReplayBudgetExceeded`, aztec-avm-runtime `replay/src/replay_budget.ts`). */
export const DEFAULT_REPLAY_BUDGET_S = 1200;
/** Parse `--replay-budget-s` (whole seconds; `undefined` or `''` means the default). Throws a
 *  RangeError naming the problem, because a typo must not silently mean "the default" or "no
 *  budget". Shared by every tool that takes the flag, so they cannot disagree on what is valid. */
export function parseReplayBudgetS(raw) {
  if (raw === undefined || raw === '') return DEFAULT_REPLAY_BUDGET_S;
  const s = String(raw);
  if (!/^[0-9]+$/.test(s) || Number(s) <= 0 || !Number.isSafeInteger(Number(s) * 1000)) {
    throw new RangeError(`--replay-budget-s must be a positive whole number of seconds, got [${s}]. `
      + `The default is ${DEFAULT_REPLAY_BUDGET_S} s, the slowest measured converging replay `
      + `(902 s) with margin; a replay still running at budget + ${REPLAY_KILL_GRACE_S} s is stopped.`);
  }
  return Number(s);
}

/** THE BUDGET OF ONE BLOCK, in whole seconds. A block's transactions are replayed one after
 *  another, each within its own budget, so without this a block of N slow transactions would
 *  hold the pipeline for N x (budget + grace). 3600 s is three full per-transaction budgets: a
 *  block whose transactions all converge as slowly as the slowest measured (902 s) still fits
 *  three of them, and no block holds the pipeline for more than about an hour. */
export const DEFAULT_BLOCK_BUDGET_S = 3600;

/** Parse `--block-budget-s` as `parseReplayBudgetS` parses `--replay-budget-s`. */
export function parseBlockBudgetS(raw) {
  if (raw === undefined || raw === '') return DEFAULT_BLOCK_BUDGET_S;
  const s = String(raw);
  if (!/^[0-9]+$/.test(s) || Number(s) <= 0 || !Number.isSafeInteger(Number(s) * 1000)) {
    throw new RangeError(`--block-budget-s must be a positive whole number of seconds, got [${s}]. `
      + `The default is ${DEFAULT_BLOCK_BUDGET_S} s.`);
  }
  return Number(s);
}

/**
 * PER-BLOCK TIME, shared by every replay of one block. `budgetFor(block, perTxS)` is the
 * budget the next replay of that block may have: its own budget, or what is left of the
 * block's if that is less, or 0 when the block's is spent (the caller then files
 * `blockBudgetSpent` instead of replaying). `spend(block, ms)` records a replay's wall time.
 * `now` is injectable for a selftest.
 */
export class BlockBudgets {
  constructor(blockBudgetS = DEFAULT_BLOCK_BUDGET_S) {
    this.blockBudgetMs = blockBudgetS * 1000;
    this.spentMs = new Map();
  }
  remainingMs(block) {
    return this.blockBudgetMs - (this.spentMs.get(block) ?? 0);
  }
  budgetFor(block, perTxS) {
    const left = this.remainingMs(block);
    if (left < 1000) return 0;
    return Math.min(perTxS, Math.floor(left / 1000));
  }
  spend(block, ms) {
    this.spentMs.set(block, (this.spentMs.get(block) ?? 0) + Math.max(0, ms));
  }
}

/** The row of a transaction whose BLOCK's budget was spent before its replay started. The
 *  same member as a replay that ran out of time (`runtime-budget-exceeded`, repairable): the
 *  budget is a property of the run, and `--select budget-exceeded` retries it. */
export function blockBudgetSpent(blockNumber, blockBudgetS) {
  return {
    replayed: false,
    outcome: 'refused',
    refusal: 'ReplayBudgetExceeded',
    ...classifyRefusal({
      condition: 'replay-budget-exhausted',
      narrative: `This transaction was not replayed within the time budget: block `
        + `${blockNumber}'s budget of ${blockBudgetS} s was spent on the transactions before it, `
        + `so its replay did not start. Nothing here says the transaction cannot be `
        + `re-executed; a later pass with a larger budget may trace it. No trace was recorded `
        + `for it.`,
      where: 'lib/replay.mjs blockBudgetSpent',
    }),
    detail: `block ${blockNumber}'s budget of ${blockBudgetS} s was spent before this replay started`,
  };
}

/** How long past the budget `run` waits before it STOPS the driver itself. The runtime checks
 *  its budget between steps and cannot interrupt a round in flight (simulation is synchronous,
 *  6-30 s a round), and a driver too old to know `--budget-s` never checks at all. 120 s covers
 *  four of the slowest rounds; past it, the process group is killed. */
export const REPLAY_KILL_GRACE_S = 120;
/** SIGTERM first, so a driver can exit cleanly; SIGKILL to the whole group this long after. */
export const TERM_TO_KILL_MS = 10_000;
/** The most stdout `run` keeps. The driver's stdout is its JSON report, kilobytes in practice
 *  (source text goes to a file, never the report); past this the report cannot be trusted
 *  whole, so the run is stopped and the overflow is named. */
export const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
/** The most stderr `run` keeps: the LAST this many bytes, because a refusal's name and message
 *  are printed at the end. The dropped head is replaced by a marker that says how much went. */
export const MAX_STDERR_BYTES = 8 * 1024 * 1024;

// ── THE PARENT'S DEATH TAKES ITS DRIVERS WITH IT ───────────────────────────────────────
//
// `run` starts each child as the leader of its OWN process group (below), which is what lets a
// stop reach the whole group. The price is that a terminal's ^C, or `kill <pid>` of this
// process, no longer reaches the child: it is in another group. So every live group is
// registered here, and this process kills them all with SIGKILL when it is told to stop
// (SIGINT, SIGTERM, SIGHUP) or exits for any reason, a crash included (Node emits 'exit' on an
// uncaught exception as on a normal exit). A signal is then re-raised with the default action,
// so the process ends by the signal as it would have without the handler, unless the program
// has its own handler for it, which then decides. SIGKILL of this process cannot be caught;
// under systemd the unit's cgroup is killed whole, so a service is covered there.
const liveGroups = new Set();
let parentHandlersInstalled = false;
const PARENT_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
function killLiveGroups() {
  for (const pid of liveGroups) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ESRCH: already gone */ }
  }
}
function installParentHandlers() {
  if (parentHandlersInstalled) return;
  parentHandlersInstalled = true;
  process.on('exit', killLiveGroups);
  for (const sig of PARENT_SIGNALS) {
    process.once(sig, () => {
      killLiveGroups();
      // Ours was the only listener (`once` has removed it): end by the signal, as the default
      // action would have. Otherwise the program's own handler is in charge of exiting.
      if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
    });
  }
}

/** Run a command to completion, capturing both streams. Never rejects: the caller's
 *  decision is made from the streams, and a spawn failure is reported as an empty
 *  report with a non-zero code, which rule 2 turns into a named refusal.
 *
 *  `spawnFailed` IS A SEPARATE ANSWER FROM `code`, and it is separate because the two
 *  were indistinguishable and a gate was built on the confusion. "The binary ran and
 *  rejected its arguments" and "the binary is not there" both arrived here as a
 *  non-zero `code` — `-1` for the second, but nothing downstream could tell `-1` from a
 *  real exit status — so `preflightToolchain`'s interpreter gate was satisfied by
 *  ENOENT, which is not the condition it names. Its own selftest then passed on NixOS
 *  by pointing at `/bin/false`, a path that does not exist there. The field carries the
 *  libuv message (`spawn /x ENOENT`, `EACCES`, …); it is `''` when the child ran.
 *
 *  THE BOUNDS (all optional, so a caller that passes none gets the old behaviour apart from the
 *  output caps): `timeoutMs` stops the child's whole process group (SIGTERM, then SIGKILL after
 *  `termToKillMs`) and sets `timedOut`; stdout past `maxStdoutBytes` stops it too and sets
 *  `outTruncated`; stderr keeps its last `maxStderrBytes` and counts the rest in
 *  `errDroppedBytes`. Unbounded buffering of a child's output is the same class of defect as an
 *  unbounded run, so the caps apply whether or not a timeout is given. */
export function run(cmd, args, cwd, {
  timeoutMs = 0, termToKillMs = TERM_TO_KILL_MS,
  maxStdoutBytes = MAX_STDOUT_BYTES, maxStderrBytes = MAX_STDERR_BYTES,
} = {}) {
  return new Promise((res) => {
    // ── ITS OWN PROCESS GROUP, SO A STOP REACHES EVERYTHING IT STARTED ─────────────────
    //
    // The driver is not one process: the runtime's crash guard runs it as a child, and the
    // driver starts `bb` and other helpers. Killing only the PID we spawned would leave those
    // running, holding CPU, memory and our stdout pipe. `detached: true` makes the child the
    // leader of a new process group, and every stop below signals the GROUP (`-pid`).
    // Stopping the service still stops it: systemd kills the unit's whole cgroup, which does
    // not depend on process groups.
    installParentHandlers();
    const p = spawn(cmd, args, { cwd, env: { ...process.env }, detached: true });
    if (Number.isInteger(p.pid)) liveGroups.add(p.pid);
    const outChunks = [];
    let outBytes = 0;
    let outTruncated = false;
    const errChunks = [];
    let errBytes = 0;
    let errDroppedBytes = 0;
    let timedOut = false;
    let settled = false;
    const timers = [];
    const killGroup = (sig) => {
      if (!Number.isInteger(p.pid)) return;
      try { process.kill(-p.pid, sig); } catch { /* ESRCH: the group is already gone */ }
    };
    const stop = () => {
      killGroup('SIGTERM');
      timers.push(setTimeout(() => {
        killGroup('SIGKILL');
        // AND THE CALLER IS NEVER HELD. If something still keeps our pipes open after the
        // group's SIGKILL (a process that left the group), `close` would never come; the
        // streams are dropped and the run is answered anyway, marked as stopped.
        timers.push(setTimeout(() => {
          p.stdout.destroy();
          p.stderr.destroy();
          finish({ code: null, signal: 'SIGKILL', spawnFailed: '' });
        }, termToKillMs));
      }, termToKillMs));
    };
    if (timeoutMs > 0) {
      timers.push(setTimeout(() => { timedOut = true; stop(); }, timeoutMs));
    }
    p.stdout.on('data', (d) => {
      if (outTruncated) return;
      if (outBytes + d.length > maxStdoutBytes) {
        // A REPORT THIS LARGE IS NOT A REPORT. Keeping a prefix would hand `decideOutcome` a
        // truncated JSON document; the run is stopped instead and the overflow is named.
        outTruncated = true;
        stop();
        return;
      }
      outChunks.push(d);
      outBytes += d.length;
    });
    p.stderr.on('data', (d) => {
      // THE TAIL IS KEPT: the refusal's `Name: message` line is printed last.
      errChunks.push(d);
      errBytes += d.length;
      while (errBytes > maxStderrBytes && errChunks.length > 0) {
        const over = errBytes - maxStderrBytes;
        if (errChunks[0].length <= over) {
          errBytes -= errChunks[0].length;
          errDroppedBytes += errChunks.shift().length;
        } else {
          errChunks[0] = errChunks[0].subarray(over);
          errBytes -= over;
          errDroppedBytes += over;
        }
      }
    });
    const finish = (fields, errSuffix = '') => {
      if (settled) return;
      settled = true;
      liveGroups.delete(p.pid);
      for (const t of timers) clearTimeout(t);
      const err = (errDroppedBytes > 0
        ? `[run(): the first ${errDroppedBytes} byte(s) of stderr were dropped; the last ${errBytes} are kept]\n`
        : '') + Buffer.concat(errChunks).toString('utf8') + errSuffix;
      res({ out: Buffer.concat(outChunks).toString('utf8'), err, timedOut,
            timeoutMs: timeoutMs > 0 ? timeoutMs : null, outTruncated, errDroppedBytes, ...fields });
    };
    p.on('error', (e) => finish({ code: -1, signal: null, spawnFailed: e.message },
                                `\nspawn: ${e.message}`));
    // ── WHEN THE DRIVER EXITS, ANYTHING IT LEFT BEHIND GOES TOO ────────────────────────
    //
    // A grandchild that outlives the driver keeps our stdout pipe open, so `close` would not
    // arrive until the timeout and a finished replay would be filed as one that ran out of
    // time. The group is killed on `exit`, which is what lets `close` arrive. Our group's id
    // cannot be reused while a member is alive, and once the group is empty the signal is
    // ESRCH and ignored.
    p.on('exit', () => killGroup('SIGKILL'));
    // `signal` IS THE SECOND ARGUMENT AND IT USED TO BE DROPPED, which is how a SIGSEGV
    // became `refusal: "unknown"`. On a signal death Node reports `code === null` and the
    // signal name here, so without it the row carries no exit status at all: 7 of 13
    // transactions in one measured window were filed as unnamed refusals when the exit
    // status named every one of them. See `decideOutcome` rule 2a.
    p.on('close', (code, signal) => finish({ code, signal, spawnFailed: '' }));
  });
}

/** The refusal name, extracted from the driver's stderr.
 *
 *  Exported because the selftest asserts against it directly: a refusal whose name is
 *  `unknown` when the runtime did name it is the failure mode this whole path exists to
 *  prevent, and it is only visible if the extraction is testable on its own.
 *
 *  WAS A SUFFIX ALLOWLIST, AND THE ALLOWLIST WAS THE BUG. The previous rule accepted a
 *  name only if it ended in `Error`, `Unavailable`, `NotFound`, `Unsupported`,
 *  `Regression` or `Exceeded` — six suffixes, each of which had been added when a
 *  particular class was seen to fail. Measured against the 92 error classes the replay
 *  runtime actually defines, that rule classified 43 and returned `unknown` for the other
 *  FORTY-NINE, including `AvmTrap`, `HydrationDidNotConverge`, `RecordingPassDiverged`,
 *  `TxSimAppLogicRevert`, `TxSimTeardownRevert` and `WasiProcExit` — every one of them a
 *  plausible verdict on a live public transaction. Two mainnet catches on 2026-08-31
 *  (0x09a4747d at 67798, 0x2dd44ab6 at 67802) were filed as `refusal: "unknown"` by it.
 *
 *  THIS PARAGRAPH USED TO END "and both bodies have since pruned, so what refused them is
 *  now unknowable", AND THAT IS FALSE. Re-measured 2026-09-10: the mainnet transaction at
 *  67798 answers 200 from the keyless `TxFileStore` and self-verifies against its own key,
 *  as does every other body sampled from that frozen capture — 12 of 12, including the
 *  two the capture recorded as `replayed`, four it recorded as `refused` and six it
 *  recorded as `pruned`. The node's pruning was measured correctly and the conclusion drawn
 *  from it was not: `getTxByHash` returning `null` means THE NODE does not serve the body,
 *  and the network still publishes it. Both refusals are re-askable through
 *  `lib/body-proxy.mjs`; see CHAIN-CAPTURE.md §1.2.
 *
 *  The case for recognising a name by shape is untouched by that — a rule that can only
 *  name what has already cost something is still the wrong rule.
 *
 *  A list of the endings seen so far can only ever name the refusals that have already
 *  cost something. The name is therefore recognised BY SHAPE instead: Node prints an
 *  uncaught throw as `Name: message` on a line of its own, and an error class is a
 *  PascalCase identifier. Anything shaped that way is a name, whatever it ends in, so a
 *  class the runtime gains tomorrow is classified without this file being edited. */
const NAMED_LINE = /^\s*([A-Z][A-Za-z0-9_]{2,}):\s+\S/;

/** Node echoes the throwing SOURCE LINE above the message, and an object literal in it
 *  (`  Foo: bar,`) is shaped like a message. Source echoes end in an opener or a comma,
 *  or carry an arrow; messages do not. */
const looksLikeSource = (l) => /=>|[,({]\s*$/.test(l);

/** ── THE SHAPE RULE OVER-CORRECTED, AND THESE ARE WHAT IT LET THROUGH ────────────────
 *
 *  JavaScript's own built-in classes are PascalCase too, so `Error: boom` matched the shape
 *  and was accepted as a NAMED refusal. Measured on the deployed service on 2026-11-27:
 *  3,488 of 4,258 rows carried `refusal: "Error"` under `runtime-refused`, so a page read
 *  "the replay runtime refused with Error". A built-in says something threw; it does not
 *  say which condition. These are therefore NOT names: `refusalName` skips them, and
 *  `decideOutcome` files a stderr that offers only these as `runtime-threw-unnamed`. */
export const GENERIC_ERROR_CLASSES = Object.freeze([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError',
  'URIError', 'AggregateError', 'InternalError',
]);

function namedLines(stderr) {
  const out = [];
  for (const raw of String(stderr ?? '').split('\n')) {
    const line = raw.trimEnd();
    if (looksLikeSource(line)) continue;
    const m = line.match(NAMED_LINE);
    if (!m) continue;
    // `(node:123) ExperimentalWarning: ...` is excluded by the leading `(`, but a bare
    // warning line would not be, and a warning is not a refusal.
    if (/Warning$/.test(m[1])) continue;
    out.push(m[1]);
  }
  return out;
}

export function refusalName(stderr) {
  return namedLines(stderr).find((n) => !GENERIC_ERROR_CLASSES.includes(n)) ?? 'unknown';
}

/** The first built-in class the stderr threw, or null. Consulted only when `refusalName`
 *  found no name, so a domain class always wins over a generic one. */
export function genericThrowClass(stderr) {
  return namedLines(stderr).find((n) => GENERIC_ERROR_CLASSES.includes(n)) ?? null;
}

/** The informative part of a refusal's stderr.
 *
 *  WAS `split('\n').slice(-3)`, AND THAT WAS BACKWARDS. A Node stack trace ends with the
 *  interpreter's own banner, so the last three lines of a real refusal were
 *  `"}  Node.js v24.19.0"` — which is what the first two mainnet catches recorded, in a
 *  field whose entire job is to say what went wrong. The refusal NAME survived, so the
 *  row was not wrong, merely useless at the moment it was most needed.
 *
 *  The message is at the TOP of a thrown error's output, not the bottom. This anchors on
 *  the named line and keeps it plus what follows, and falls back to the leading
 *  non-empty lines rather than the trailing ones.
 *
 *  AND THE FALLBACK WAS STILL BLIND, for a reason the swing from `-3` to `+3` did not
 *  touch. The fallback runs exactly when the name is `unknown` — the one case where the
 *  detail is the only thing left that could explain the loss — and it takes the first
 *  three non-noise lines. The replay driver opens EVERY run with exactly three lines that
 *  are not noise by the old rule:
 *
 *      (node:42017) ExperimentalWarning: WASI is an experimental feature ...
 *      (Use `node --trace-warnings ...` to show where the warning was created)
 *      replay: 0x… via https://aztec.drpc.org
 *
 *  Three lines of preamble against a three-line budget, so the fallback could never reach
 *  the error, whatever it was. That is not a near miss: it is the field being structurally
 *  incapable of its job. Both mainnet transactions that recorded `refusal: "unknown"`
 *  recorded precisely this preamble as their `detail`, and the string is identical for
 *  both because it contains nothing about either.
 *
 *  So the preamble is noise, and so are the source-location echo, the caret and the
 *  echoed `throw` line that Node prints above a message. The `replay:` filter is
 *  deliberately narrow — it matches the driver's three known progress forms and not the
 *  early-exit lines like `replay: no first-in-block transaction …`, which ARE diagnoses. */
export function refusalDetail(stderr, name) {
  const lines = String(stderr ?? '').split('\n').map((l) => l.trimEnd());
  const isNoise = (l) =>
    l.trim().length === 0 ||
    /^Node\.js v\d/.test(l.trim()) ||
    /^\s*at\s/.test(l) ||
    /^[{}\s]*$/.test(l) ||
    /^\s*\^+\s*$/.test(l) ||            // the caret under a source echo
    /^\(node:\d+\)/.test(l) ||          // (node:42017) ExperimentalWarning: …
    /^\(Use `node/.test(l) ||           // its continuation line
    /^file:\/\//.test(l) ||             // the source-location echo above a message
    /^\s*throw new /.test(l) ||         // the echoed throwing line
    /^replay: (0x|round |tip |refusal-facts )/.test(l); // the driver's own progress chatter and its refusal facts
  // The MESSAGE line, not the first line that happens to contain the name. Node echoes the
  // throwing source line above the message — `    throw new AvmToolchainRegression(` — so a
  // plain `includes` anchors on the code that raised rather than on what it said. The
  // message is the line where the name is followed by a colon at the start of the line.
  const named = new RegExp(`^${name}\\b\\s*:`);
  let start = name && name !== 'unknown'
    ? lines.findIndex((l) => named.test(l.trim()))
    : -1;
  if (start < 0 && name && name !== 'unknown') {
    start = lines.findIndex((l) => l.includes(name) && !/\bthrow\b|\bnew\b/.test(l));
  }
  const picked = [];
  if (start >= 0) {
    for (let i = start; i < lines.length && picked.length < 3; i++) {
      if (!isNoise(lines[i])) picked.push(lines[i].trim());
    }
  }
  if (picked.length === 0) {
    for (const l of lines) {
      if (picked.length >= 3) break;
      if (!isNoise(l)) picked.push(l.trim());
    }
  }
  // PUBLISHED as the row's `detail`: no URL or host of the node may survive (§4.9).
  return redactNodeRefs(picked.join(' ')).slice(0, 400);
}

/** How many blocks in this snapshot are COMPLETE — every transaction the chain put in the
 *  block has a reproduced replay.
 *
 *  WHY THIS AND NOT A COUNT OF REPLAYS. The demo's bar is a whole block that steps, not a
 *  transaction that steps: a block page showing three transactions of which one has a trace
 *  is an overclaim of exactly the kind this campaign exists to prevent. Counting replays
 *  would reach a target of "3" on three transactions drawn from three different half-covered
 *  blocks, and every one of those blocks would render incomplete.
 *
 *  IT MEASURES AGAINST THE CHAIN'S OWN LIST. `block.transactions` is written from the
 *  node's `txEffects` for that block — every transaction the chain put in it, including the
 *  ones this tool declined to attempt (`not-first-in-block`, `pruned`). So a block only
 *  counts when nothing in it is unaccounted for. A definition that instead ranged over the
 *  transactions the follower CHOSE would be satisfied by choosing fewer, which is the
 *  vacuity trap in another costume.
 *
 *  `divergent` does not count. A divergent recording is real and worth showing, but it did
 *  not reproduce the block, and "every transaction in this block replays" would be false. */
export function completeBlockCount(snap) {
  const outcome = new Map((snap?.transactions ?? []).map((t) => [t.txHash, t.outcome]));
  let n = 0;
  for (const b of snap?.blocks ?? []) {
    const hashes = b?.transactions ?? [];
    if (hashes.length === 0) continue;            // an empty block is not a captured block
    if (hashes.every((h) => outcome.get(h) === 'replayed')) n++;
  }
  return n;
}

/** The complete blocks themselves, newest first — for a log line that names what it has. */
export function completeBlockNumbers(snap) {
  const outcome = new Map((snap?.transactions ?? []).map((t) => [t.txHash, t.outcome]));
  return (snap?.blocks ?? [])
    .filter((b) => (b?.transactions ?? []).length > 0
      && b.transactions.every((h) => outcome.get(h) === 'replayed'))
    .map((b) => b.number)
    .sort((a, b) => b - a);
}

/** Prove the replay toolchain works BEFORE starting to wait for a rare event.
 *
 *  WHY THIS EXISTS, and it is the most expensive lesson this tool has taught. The follower
 *  caught two live mainnet transactions on 2026-08-31 — 67648 and 67650, inside the window
 *  with 30 and 32 blocks of headroom, bodies retained, exactly what it was built to do —
 *  and refused both with `AvmToolchainRegression`, because `--avm` pointed at
 *  `vm2wasm/avm.wasm`. That is M6's early spike artefact: it OWNS its memory, and this host
 *  is for `--import-memory` modules, so the runtime named the refusal and declined. The
 *  configuration was wrong from the first minute of the watch.
 *
 *  A catch is RARE and UNREPEATABLE. Mainnet transactions arrive 25 to 142 blocks apart and
 *  the body prunes about thirty minutes after it lands, so a misconfiguration discovered at
 *  catch time does not cost a retry — it costs the transaction, permanently. Everything a
 *  watch can check about itself, it must check before it starts watching.
 *
 *  IT ASKS THE RUNTIME RATHER THAN RESTATING ITS RULE. The memory-import gate belongs to
 *  `node-host`'s loader and lives there; a second copy in this repository would be a rule
 *  that could drift out of agreement with the one that actually decides. So the preflight
 *  imports `compileAvm` and calls it. If the loader ever gains a condition, this gains it
 *  too, for free.
 */
/** The file whose ABSENCE means this runtime cannot resolve artifacts at all. */
export const RESOLVER_PATH = 'replay/src/artifact_resolution.ts';

/** Can this runtime checkout resolve an off-chain artifact?
 *
 *  THE FAILURE THIS EXISTS TO STOP IS THE ONE THAT ALREADY HAPPENED, and it left no trace
 *  at the moment it happened. The eight transactions frozen into `client/fixtures/chain/`
 *  were captured against runtime `86c36ad`, which predates artifact resolution. That runtime
 *  replays PERFECTLY: it hydrates, it reproduces the block's effects, it writes a container
 *  that steps. What it cannot do is look for source — so every one of those captures reads
 *  `declaredRung: 3` with no `artifacts` key, and for a year that looked like a finding about
 *  Aztec contracts. It was not. Measured afterwards with a runtime that CAN resolve, one of
 *  those eight contracts resolves outright (FeeJuice at `0x…03`).
 *
 *  THE SENTENCE THAT FOLLOWED — "and its transaction can never be re-recorded because the
 *  body pruned about half an hour after it landed" — IS WITHDRAWN. Re-measured 2026-09-10:
 *  the keyless `TxFileStore` still serves every one of those bodies (12 of 12 sampled from
 *  that capture, all self-verifying). The node's pruning is real; the network is not the
 *  node. So this misconfiguration costs a run to REDO rather than a transaction, and the
 *  question is answerable by re-capture through `lib/body-proxy.mjs` — CHAIN-CAPTURE §1.2.
 *
 *  THE GUARD STAYS, AND IS NOT WEAKENED BY THAT. Its whole subject is that a stale runtime
 *  succeeds QUIETLY: it writes a container that steps and records rung 3 with no `artifacts`
 *  key, indistinguishable afterwards from a chain whose contracts have no source. Nothing
 *  about the body being re-fetchable makes that visible at the time, and a capture nobody
 *  knows is wrong does not get redone.
 *
 *  So the cost of this misconfiguration is a corpus that asserts something false and does
 *  not look wrong — the same shape as the bad `--avm` path that `preflightToolchain` exists
 *  for, and worse, because a bad `--avm` path REFUSES loudly while a stale runtime succeeds
 *  quietly.
 *
 *  `86c36ad` is not an old tag somebody would have to go looking for: it is what a sibling
 *  `aztec-avm-runtime` checkout that has not been pulled still has on `dev`, 64 commits behind
 *  its own `origin/dev`. The default state of a stale working copy is the dangerous one.
 *
 *  A PATH TEST AND NOT A COMMIT TEST, deliberately. Pinning a commit would go stale the first
 *  time the runtime moved and would then refuse runtimes that are fine; asking whether the
 *  capability's own module is present asks the question that actually matters and keeps being
 *  right as the runtime develops. It is the same choice `refusalName` made when it stopped
 *  being a suffix allowlist. */
export function resolverPresence(runtime) {
  const path = resolve(runtime ?? '', RESOLVER_PATH);
  if (existsSync(path)) return { ok: true, path };
  return {
    ok: false,
    path,
    problem:
      `this runtime cannot resolve contract artifacts: ${path} does not exist. It will replay `
      + `and write containers exactly as normal, and every transaction it captures will record `
      + `rung 3 with NO artifacts array — indistinguishable, afterwards, from a chain whose `
      + `contracts have no published source. A capture is unrepeatable (a body prunes ~30 `
      + `minutes after it lands), so this is refused rather than warned about. Remedy: pull the `
      + `runtime checkout — a working copy left behind on 86c36ad is exactly this state.`,
  };
}

export async function preflightToolchain({ nodeBin, runtime, avm, ctWriter }) {
  const problems = [];
  for (const [what, p] of [['avm', avm], ['ct-writer', ctWriter]]) {
    if (!existsSync(p)) problems.push(`${what} path does not exist: ${p}`);
  }
  // ASKED BEFORE THE MODULE GATE, because it is the cheaper question and because a runtime that
  // cannot resolve is a wrong capture rather than a failed one — the operator must see it first.
  const resolver = resolverPresence(runtime);
  if (!resolver.ok) problems.push(resolver.problem);
  if (problems.length) return { ok: false, problems };

  const loader = resolve(runtime, 'node-host/src/loader.ts');
  if (!existsSync(loader)) {
    // Not fatal: a runtime layout this tool does not recognise should not stop a watch that
    // might still work. It is reported, so a refusal later is not a surprise.
    return { ok: true, problems: [], note: `no ${loader} — module gate not pre-checked` };
  }
  const script =
    `import(${JSON.stringify('file://' + loader)}).then(async (L) => {` +
    `try { const c = await L.compileAvm(${JSON.stringify(avm)});` +
    ` console.log('PREFLIGHT_OK ' + c.declaredImports.length); }` +
    ` catch (e) { console.log('PREFLIGHT_REFUSED ' + e.constructor.name + ' :: ' +` +
    ` String(e.message).split('\\n')[0]); } })` +
    `.catch((e) => console.log('PREFLIGHT_UNAVAILABLE ' + String(e.message).split('\\n')[0]));`;
  const r = await run(nodeBin, ['--experimental-wasm-exnref', '-e', script], runtime);
  const out = `${r.out}`.trim();
  const line = out.split('\n').find((l) => l.startsWith('PREFLIGHT_')) ?? '';
  if (line.startsWith('PREFLIGHT_OK')) {
    return { ok: true, problems: [], note: `avm module accepted (${line.split(' ')[1]} imports)` };
  }
  if (line.startsWith('PREFLIGHT_REFUSED')) {
    return { ok: false, problems: [`the replay runtime refuses this --avm module: ` +
      line.slice('PREFLIGHT_REFUSED '.length)] };
  }
  // ── THE PROBE ITSELF DID NOT RUN, AND THAT SPLITS IN TWO ──────────────────
  //
  // This used to be one arm — "reported, never fatal" — on the reasoning that a
  // runtime layout this tool does not recognise should not stop a watch that
  // might still work. That reasoning is right about the LAYOUT and wrong about
  // the INTERPRETER, and collapsing the two let the gate pass the one condition
  // it exists to refuse.
  //
  // Measured, 2026-09-09, testnet: `nodeBin` was node 20.20.1, which has no
  // `--experimental-wasm-exnref`. The probe exited non-zero with
  //
  //     /opt/homebrew/…/node: bad option: --experimental-wasm-exnref
  //
  // on stderr and NOTHING on stdout, so no `PREFLIGHT_` line appeared, so this
  // arm returned `ok: true` with a note, and the watch started. It then caught
  // FIVE live transactions inside the replayable window in its first poll —
  // 0x10deef16, 0x0cd97d0d, 0x05a9f295, 0x02941f6a and one more — spawned the
  // driver with the same binary and the same flag for each, got the same "bad
  // option" back in 12 milliseconds, and recorded all five as
  // `refused / unknown`. Five bodies that were still there are now pruned. That
  // is precisely the loss this function's own header describes: "A watch that
  // cannot replay is worse than no watch: it consumes the rare event it was
  // built to catch and produces a refusal."
  //
  // The split is not a heuristic about the message. `replayTransaction` spawns
  // `nodeBin` with `--experimental-wasm-exnref` too, so a probe whose
  // INTERPRETER refused to start is a direct measurement that every replay this
  // watch makes will refuse to start as well. A probe that started and then
  // failed to find or import a module is the layout case, and stays a note.
  //
  // ── AND THE SPLIT IS ITSELF IN TWO, BECAUSE `code !== 0` WAS TWO FACTS ────
  //
  // `run` reports a spawn failure as `code: -1`, so "node 20 rejected the flag"
  // and "there is no such file" reached this branch identically and got node
  // 20's diagnosis — "`--experimental-wasm-exnref` needs Node 22 or newer" — for
  // a `--node` that was a typo, a stale nix store path or an unset variable.
  // That is the misdiagnosis class this repository has now paid for three times
  // (`putIfAbsent`'s 412 substring, `costLabel`'s restated join, the suffix
  // allowlist): a remedy naming the one cause that is not true.
  //
  // It is also what let this gate's own selftest pass while testing nothing. The
  // negative arm pointed `nodeBin` at `/bin/false`, which does not exist on
  // NixOS — `/bin` holds only `sh` — so the arm was satisfied by ENOENT rather
  // than by the behaviour it names, and nothing could tell the difference.
  // Both refuse, because a `--node` that cannot be executed cannot replay
  // either; they refuse with DIFFERENT WORDS, which is what makes the arm that
  // asserts the flag diagnosis fail when it is pointed at an absent binary.
  if (r.spawnFailed) {
    return { ok: false, problems: [
      `this \`--node\` could not be executed at all: spawning \`${nodeBin}\` failed ` +
      `with "${r.spawnFailed}". Nothing was measured about the replay driver — the ` +
      `interpreter never started — and every replay this watch makes spawns that same ` +
      `path, so the watch would catch transactions inside the replayable window and ` +
      `record each one as \`refused\`, consuming bodies that prune within the hour. ` +
      `Check the path itself before checking its version: pass \`--node\` an ` +
      `executable that exists.`] };
  }
  if (r.code !== 0) {
    const said = `${r.err ?? ''}`.trim().split('\n')[0] || out.slice(0, 200) || `exit ${r.code}`;
    return { ok: false, problems: [
      `this \`--node\` cannot run the replay driver: \`${nodeBin} ` +
      `--experimental-wasm-exnref\` exited ${r.code} with "${said}". Every replay ` +
      `this watch makes spawns that same binary with that same flag, so the watch ` +
      `would catch transactions inside the replayable window and record each one as ` +
      `\`refused\` — consuming bodies that prune within the hour. ` +
      `\`--experimental-wasm-exnref\` needs Node 22 or newer; pass \`--node\` a ` +
      `binary that has it.`] };
  }
  return { ok: true, problems: [],
           note: `module gate not pre-checked (${line || out.slice(0, 160) || 'no output'})` };
}

/** Decide the outcome from what the driver produced.
 *
 *  Split out from the spawning so it can be driven with recorded driver output — the
 *  selftest exercises every branch of rules 1-4 without a node, a chain or an AVM, which
 *  is the only way each arm can be shown to redden on its own.
 *
 *  @param {object}  r              `{ code, out, err }` from `run`
 *  @param {string}  ctPath         where the container was asked for
 *  @param {boolean} containerOnDisk whether it is actually there
 *  @param {number}  containerBytes  its size, measured (0 when absent)
 */
/** '' when the CTFS container at `file` is the version `label` names (`ctfs/v<N>`, N the
 *  header's version byte); otherwise why not. The label is a term of every trace address. */
export function containerLabelProblem(file, label) {
  const v = containerVersion(file);
  if (`ctfs/v${v}` === label) return '';
  return `a CTFS v${v} container, and this producer labels its traces ${label}. The label is a `
    + 'term of every trace address; label the producer from the container header '
    + '(lib/producer-facts.mjs RECORDER).';
}

/**
 * Whether a replay's facts record the executed class of every contract, pinned to the block the
 * transaction settled in: `contractReferenceBlock` equals `l2BlockNumber`, and `artifacts` is a
 * NON-EMPTY list whose every entry names a `contractClassId` (Chain-Data-Ingestion §2). Also the test
 * `chain-health.mjs` applies to a published row (`blockNumber` there), so a row the producer
 * forgot to flag is still found.
 */
export function executedClassesPinned(row) {
  const block = row?.l2BlockNumber ?? row?.blockNumber;
  // NON-EMPTY: a traced row executed contract code, so an empty list records no class at all (and
  // `every` over it would pass vacuously).
  return Array.isArray(row?.artifacts) && row.artifacts.length > 0
    && Number.isInteger(block) && row.contractReferenceBlock === block
    && row.artifacts.every((a) => typeof a?.contractClassId === 'string' && a.contractClassId !== '');
}

/** `ev.storeOutcome`: the keyless file store's answer for this transaction's key when the run
 *  asked it (follow-chain, ingest-range); absent when it did not. It decides whether a runtime
 *  `SettledTransactionNotFound` is `body-unavailable` (asked, no body) or `not-attempted`. */
/** The stderr line in which the driver states a refusal's facts (aztec-avm-runtime
 *  `replay/tools/capture_outputs.mjs` `REFUSAL_FACTS_PREFIX`). */
export const REFUSAL_FACTS_PREFIX = 'replay: refusal-facts ';

/**
 * A REFUSED ROW'S RESOLVED CONTRACTS (Chain-Data-Ingestion §2): from the driver's refusal-facts
 * line, `[{ address, contractClassId, originalContractClassId, resolvedAsOf }]`, or `null`. Kept only
 * when every contract was resolved as of the facts' own settling block: anything else is not the
 * executed class and is not recorded. A runtime that predates the line, or a refusal before the
 * contracts were resolved, prints none, and the row then has no `contracts`.
 */
export function contractsFromRefusalFacts(stderr, expected = {}) {
  // THE FACTS MUST BE THIS ROW'S: the transaction it replayed, at the block it settled in. A line
  // naming another transaction, or a stale one from an earlier block, is recorded as nothing, as is
  // any line when the caller cannot say which row it is deciding.
  if (typeof expected.txHash !== 'string' || !Number.isInteger(expected.blockNumber)) return null;
  const line = String(stderr ?? '').split('\n').filter((l) => l.startsWith(REFUSAL_FACTS_PREFIX)).at(-1);
  if (line === undefined) return null;
  let facts;
  try { facts = JSON.parse(line.slice(REFUSAL_FACTS_PREFIX.length)); } catch { return null; }
  const block = facts?.l2BlockNumber;
  if (facts?.format !== 'aztec-avm-runtime/refusal-facts@1' || !Number.isInteger(block)
    || !Array.isArray(facts.contracts) || facts.contracts.length === 0) return null;
  if (String(facts.txHash ?? '').toLowerCase() !== expected.txHash.toLowerCase()
    || block !== expected.blockNumber) return null;
  const ok = facts.contracts.every((c) => typeof c?.address === 'string' && typeof c?.contractClassId === 'string'
    && c.contractClassId !== '' && c.resolvedAsOf === block);
  if (!ok) return null;
  return facts.contracts.map((c) => ({ address: c.address, contractClassId: c.contractClassId,
    originalContractClassId: c.originalContractClassId ?? null, resolvedAsOf: c.resolvedAsOf }));
}

/**
 * {@link decideOutcomeUnrecorded}, and on a REFUSED row the contracts the replay resolved before it
 * refused, when the driver stated them pinned to the settling block and for THIS row
 * (`ev.txHash`, `ev.blockNumber`; {@link contractsFromRefusalFacts}).
 */
export function decideOutcome(r, ctPath, containerOnDisk, containerBytes, ev = {}) {
  const row = decideOutcomeUnrecorded(r, ctPath, containerOnDisk, containerBytes, ev);
  if (row?.outcome !== 'refused') return row;
  const contracts = contractsFromRefusalFacts(r?.err, { txHash: ev.txHash, blockNumber: ev.blockNumber });
  return contracts === null ? row : { ...row, contracts };
}

function decideOutcomeUnrecorded(r, ctPath, containerOnDisk, containerBytes, ev = {}) {
  // ── RULE 0: A RUN THAT WAS STOPPED HAS NO VERDICT ─────────────────────────────────────
  //
  // Before rule 1, because whatever a stopped run printed is not its report: a driver killed
  // mid-write can leave a container on disk and a document that happens to parse, and
  // reading either as an outcome could publish a trace of an execution that never finished.
  //
  // (a) THE HARD STOP. `run` killed the driver's process group at budget + grace
  //     (`replayTransaction`). NOT `runtime-crashed`, though the process died by a signal:
  //     we killed it, for time, and the row says so. `runtime-budget-exceeded` is
  //     repairable: a later pass with a larger budget, or on a faster host, may trace it.
  if (r.timedOut) {
    const s = Number.isFinite(r.timeoutMs) ? Math.round(r.timeoutMs / 1000) : null;
    return {
      replayed: false,
      outcome: 'refused',
      refusal: 'ReplayBudgetExceeded',
      ...classifyRefusal({
        condition: 'replay-budget-exhausted',
        narrative: `This transaction was not replayed within the time budget: the replay was `
          + `still running ${s === null ? 'when its time ran out' : `after ${s} s`} and was `
          + `stopped. Nothing here says the transaction cannot be re-executed; a later pass `
          + `with a larger budget may trace it. No trace was recorded for it.`,
        where: 'lib/replay.mjs decideOutcome rule 0a',
      }),
      detail: `stopped by run() after ${s === null ? 'its timeout' : `${s} s`}`
        + (r.signal ? ` (${r.signal})` : ''),
    };
  }
  // (b) A REPORT TOO LARGE TO BE ONE. `run` stopped the driver when its stdout passed the
  //     cap, so there is no whole report to decide from. The driver misbehaved; it did not
  //     decline, which is `runtime-crashed`'s condition.
  if (r.outTruncated) {
    return {
      replayed: false,
      outcome: 'refused',
      refusal: 'stdout-over-cap',
      ...classifyRefusal({
        condition: 'driver-died-without-declining',
        narrative: `The replay runtime did not decline this transaction: it wrote more output `
          + `than a report can be, so it was stopped and no report could be read. Nothing `
          + `here says the transaction cannot be re-executed. No trace was recorded for it.`,
        where: 'lib/replay.mjs decideOutcome rule 0b',
      }),
      detail: `the driver's stdout passed run()'s cap and the run was stopped`,
    };
  }

  // Rule 1: the report decides.
  let facts = null;
  try { facts = JSON.parse(r.out); } catch { /* fall through to rule 2 */ }

  // Rule 2: no report ⇒ a named refusal.
  if (facts === null || typeof facts !== 'object' || facts.verdict == null) {
    const why = refusalName(r.err);

    // ── RULE 2a: THE EXIT STATUS NAMES WHAT THE STDERR DID NOT ─────────────────────────
    //
    // This rule did not exist, and `r.code` was read by nothing in this function. A driver
    // killed by a signal prints no `Name: message` line — there is no throw to print — so
    // `refusalName` answered `unknown` and the row was published as `runtime-refused`,
    // which asserts the runtime DECLINED BY NAME. It had not: it had died.
    //
    // MEASURED 2026-11-26 on aztec-testnet blocks 69,233-69,252. Seven of thirteen
    // transactions were filed `runtime-refused` / `refusal: "unknown"`, every one with
    // `bodyRetained: true`, `revertCode: 0` and the same published shape as the six that
    // replayed. Running the driver directly on block 69,236's
    // 0x0a0f4e7cbaaf04c7fb6eb4ddbfb8922cd0c2dd6ebe1d84470763a905eeee0da1 exited 139 —
    // SIGSEGV — with 0 bytes of stdout, 7,472 of stderr and no classifiable line in it.
    // The cause was never unknowable; two values that name it were being discarded.
    //
    // IT RUNS ONLY WHEN THE STDERR SAID NOTHING, deliberately. A runtime that DID name its
    // refusal and then exited non-zero is still a named refusal, and that name is the
    // better evidence — so a found name always wins and this rule is the fallback, not an
    // override.
    //
    // AND THE RUNTIME'S CRASH GUARD IS THE SAME DEATH, REPORTED BY A SURVIVOR. From
    // aztec-avm-runtime 6c28eb93 the driver runs as a child of
    // `replay/tools/runtime_crash_guard.mjs`. When that child dies by a signal, the guard
    // prints `RuntimeCrashed: the replay driver was killed by SIGSEGV (signal 11) …` and
    // exits 128 + signo. So this function sees code 139, no signal and a NAME. A found
    // name would skip this rule and publish `runtime-refused`, which is the very
    // claim this rule exists to stop. The guard's name is therefore read as what it
    // reports, and the signal it names is the evidence, exactly as when Node hands
    // the signal over directly.
    // ── RULE 2c: IT THREW, AND WHAT IT THREW IS NOT A NAME ────────────────────────────
    //
    // Before 2a, because 2a would read "no name and a non-zero exit" as a crash, and a
    // process that threw and exited did not die. A signal still means a crash, so a
    // signalled run is left to 2a whatever its stderr says.
    const generic = why === 'unknown' && !r.signal ? genericThrowClass(r.err) : null;
    if (generic !== null) {
      return {
        replayed: false,
        outcome: 'refused',
        refusal: generic,
        ...classifyRefusal({
          condition: 'runtime-threw-generic-class',
          narrative: `The replay runtime threw a generic ${generic} while re-executing this `
            + `transaction, without naming the condition that stopped it. Nothing here says `
            + `the transaction cannot be re-executed; it says this runtime failed on it `
            + `without explaining why. No trace was recorded for it.`,
          where: 'lib/replay.mjs decideOutcome rule 2c',
        }),
        detail: refusalDetail(r.err, generic),
      };
    }

    const guardSignal = why === 'RuntimeCrashed'
      ? (String(r.err ?? '').match(/^RuntimeCrashed: .*?\bkilled by (SIG[A-Z0-9]+)\b/m)?.[1] ?? null)
      : null;
    if (why === 'RuntimeCrashed'
        || (why === 'unknown' && (r.signal || (Number.isInteger(r.code) && r.code !== 0)))) {
      const named = guardSignal ?? (r.signal ? String(r.signal)
        : why === 'RuntimeCrashed' ? `RuntimeCrashed, exit ${r.code}` : `exit ${r.code}`);
      return {
        replayed: false,
        outcome: 'refused',
        // The evidence slot carries the exit status in place of a class name, which is the
        // evidence there is. `refusal: "unknown"` was the absence of this string.
        refusal: named,
        ...classifyRefusal({
          condition: 'driver-died-without-declining',
          narrative: `The replay runtime did not decline this transaction — it DIED while `
            + `replaying it, with ${named}, having written no report and named no error `
            + `class. Nothing here says the transaction cannot be re-executed: it says this `
            + `runtime crashed on it, and a runtime that did not would trace it.`,
          where: 'lib/replay.mjs decideOutcome rule 2a',
        }),
        detail: refusalDetail(r.err, named),
      };
    }

    // ── RULE 2b: A NAMED REFUSAL WHOSE CONDITION THE PAGE MUST STATE ───────────────────
    //
    // aztec-avm-runtime abd5aade (#26) declines a transaction whose execution read the
    // L1->L2 message tree: the runtime cannot hold the message, so the replay would
    // revert where the chain did not. Before #26 these rows were published as DIVERGENT
    // TRACES (43 of 276 attempted aztec-testnet transactions on 2026-11-26). The generic
    // sentence below, "the replay runtime refused with <class>", would make a reader
    // decode a class name to learn that the transaction consumed a message and that
    // nothing is wrong with it. So, as rule 2a does for a crash, this row says what
    // happened, and names the leaf the runtime read.
    // ── RULE 2d: THE RUNTIME STOPPED ITSELF FOR TIME ────────────────────────────────────
    //
    // aztec-avm-runtime `replay/src/replay_budget.ts`: the replay checks its wall-clock
    // budget (`--budget-s`) between steps and, over it, throws `ReplayBudgetExceeded` with
    // no outcome. The same member as rule 0a, reached by the runtime's own name rather than
    // by our kill, and the sentence carries the figures the runtime printed.
    if (why === 'ReplayBudgetExceeded') {
      const m = String(r.err ?? '').match(
        /^ReplayBudgetExceeded: .*?not replayed within the time budget: ([0-9]+) s elapsed of ([0-9]+) s after ([0-9]+) hydration round/m);
      const figures = m === null ? ''
        : ` (${m[1]} s of a ${m[2]} s budget, after ${m[3]} hydration round(s))`;
      return {
        replayed: false,
        outcome: 'refused',
        refusal: why,
        ...classifyRefusal({
          condition: 'runtime-named-refusal',
          runtimeClass: why,
          narrative: `This transaction was not replayed within the time budget${figures}. The `
            + `replay stopped itself rather than report an execution that had not finished. `
            + `Nothing here says the transaction cannot be re-executed; a later pass with a `
            + `larger budget may trace it. No trace was recorded for it.`,
          where: 'lib/replay.mjs decideOutcome rule 2d',
        }),
        detail: refusalDetail(r.err, why),
      };
    }
    // A READ THE NODE DID NOT CONFIRM (aztec-avm-runtime l1_to_l2_message_seed.ts). The runtime
    // knew the hash the transaction tested and asked the node for it at the settling block;
    // the node did not place it at the tested leaf. Same member as the class below, its own
    // sentence: here the replay could have held the message and the chain did not confirm it.
    if (why === 'L1ToL2MessageNotConfirmed') {
      const m = String(r.err ?? '')
        .match(/^L1ToL2MessageNotConfirmed: .*?checked L1->L2 message (0x[0-9a-f]+) at leaf index ([0-9]+), and ([^.]*)\./m);
      const what = m === null ? 'an L1→L2 message'
        : `L1→L2 message ${m[1]} at leaf ${m[2]}`;
      const because = m === null ? '' : ` (${m[3]})`;
      return {
        replayed: false,
        outcome: 'refused',
        refusal: why,
        ...classifyRefusal({
          condition: 'runtime-named-refusal',
          runtimeClass: why,
          narrative: `This transaction tested ${what}. The replay asked the chain's node for `
            + `that message at the block it settled in, and the node did not confirm it there`
            + `${because}. The runtime declined rather than answer "absent": a message that does `
            + `not exist and a message it read wrongly look the same to the node, and only one of `
            + `them is a statement about the transaction. The chain's execution stands. No trace `
            + `was recorded for it.`,
          where: 'lib/replay.mjs decideOutcome rule 2b',
        }),
        detail: refusalDetail(r.err, why),
      };
    }
    if (why === 'L1ToL2MessageReadUnanswerable') {
      const leaf = String(r.err ?? '')
        .match(/^L1ToL2MessageReadUnanswerable: .*?\bat leaf index ([0-9][0-9, ]*[0-9]|[0-9])/m)?.[1];
      const where = leaf === undefined ? 'the L1→L2 message tree'
        : `leaf ${leaf} of the L1→L2 message tree`;
      return {
        replayed: false,
        outcome: 'refused',
        refusal: why,
        ...classifyRefusal({
          condition: 'runtime-named-refusal',
          runtimeClass: why,
          narrative: `This transaction consumes an L1→L2 message: its execution read `
            + `${where}. The replay cannot hold that message, so the runtime declined `
            + `rather than replay against a tree without it, where the message would read `
            + `as absent and the replay would revert where the chain did not. This is not a `
            + `statement about the transaction: the chain's execution stands, and what is `
            + `missing is the message on our side. A runtime that can obtain it would trace `
            + `this transaction. No trace was recorded for it.`,
          where: 'lib/replay.mjs decideOutcome rule 2b',
        }),
        detail: refusalDetail(r.err, why),
      };
    }

    // ── RULE 2b, L6: THE INTRA-BLOCK OVERLAY'S TWO REFUSALS ─────────────────────────────
    //
    // aztec-avm-runtime 0afa496b replays a transaction at any index k of its block against
    // the parent state plus the effects of transactions 0..k-1 (the intra-block overlay,
    // Chain-Data-Ingestion §3.1). It refuses by name in two new cases, each of which the
    // generic sentence below would leave for the reader to decode:
    //
    //   IntraBlockOverlayInconsistent  the block body disagreed with the node at one of the
    //                                  block's boundary checks, so the overlay would seed
    //                                  values the transaction never saw;
    //   NoteHashReadUnanswerable       the execution read a note-hash leaf the replay cannot
    //                                  place, so the read would answer "absent" off an
    //                                  empty tree.
    //
    // Both reach `runtime-refused` through REASON_FOR_RUNTIME_CLASS (lib/refusal.mjs), with
    // the class kept as evidence, and each row says which case it is.
    if (why === 'IntraBlockOverlayInconsistent') {
      const m = String(r.err ?? '')
        .match(/^IntraBlockOverlayInconsistent: .*?failed ([0-9]+) consistency check\(s\) \(([^)]*)\)/m);
      const checks = m === null ? 'a consistency check' : `${m[1]} consistency check(s) (${m[2]})`;
      return {
        replayed: false,
        outcome: 'refused',
        refusal: why,
        ...classifyRefusal({
          condition: 'runtime-named-refusal',
          runtimeClass: why,
          narrative: `The replay builds the state this transaction saw from the published `
            + `effects of the transactions before it in its block, and checks that view `
            + `against the chain's node at the block's two boundaries. The view failed `
            + `${checks}, so the runtime declined rather than replay against values the `
            + `transaction may never have seen. The chain's execution stands; what disagreed `
            + `is the replay's reconstruction. No trace was recorded for it.`,
          where: 'lib/replay.mjs decideOutcome rule 2b (L6)',
        }),
        detail: refusalDetail(r.err, why),
      };
    }
    // The NARROWED class: since L6 the runtime raises it only when the block body the
    // overlay is built from was not available to the run (its message ends the clause with
    // "the body is not available: <reason>."). The node serves block bodies, so the row is
    // repairable, and the sentence says that rather than "refused with <class>".
    if (why === 'IntraBlockPredecessorsUnavailable') {
      const said = String(r.err ?? '');
      const pos = said.match(/^IntraBlockPredecessorsUnavailable: .*?is at index ([0-9]+) of block ([0-9]+)/m);
      const cause = said.match(/^IntraBlockPredecessorsUnavailable: .*?the body is not available: (.*?)\. REFUSING/m)?.[1];
      const at = pos === null ? 'This transaction' : `This transaction, at index ${pos[1]} of block ${pos[2]},`;
      return {
        replayed: false,
        outcome: 'refused',
        refusal: why,
        ...classifyRefusal({
          condition: 'runtime-named-refusal',
          runtimeClass: why,
          narrative: `${at} saw its block's parent state plus the effects of the transactions `
            + `before it, and the replay builds that view from the block body. The body was `
            + `not available to this run${cause === undefined ? '' : ` (${cause})`}, so the `
            + `runtime declined (${why}) rather than replay against the parent state alone. The node `
            + `serves block bodies, so a later run can replay it. No trace was recorded for it.`,
          where: 'lib/replay.mjs decideOutcome rule 2b (L6)',
        }),
        detail: refusalDetail(r.err, why),
      };
    }
    if (why === 'NoteHashReadUnanswerable') {
      const said = String(r.err ?? '');
      const leaf = said
        .match(/^NoteHashReadUnanswerable: .*?\bat leaf index ([0-9][0-9, ]*[0-9]|[0-9])/m)?.[1];
      const where = leaf === undefined ? 'the note-hash tree' : `leaf ${leaf} of the note-hash tree`;
      // The runtime names a leaf it could place from the block body but this AVM host cannot
      // seed ("this AVM host cannot place a note-hash leaf"). That is a different gap from a
      // leaf nothing in the block placed, and the page should say which.
      const placeable = /this AVM host cannot place a note-hash leaf/.test(said);
      return {
        replayed: false,
        outcome: 'refused',
        refusal: why,
        ...classifyRefusal({
          condition: 'runtime-named-refusal',
          runtimeClass: why,
          narrative: `This transaction's execution read ${where}. `
            + (placeable
              ? 'An earlier transaction in the same block put that note hash there, and the '
                + 'replay knows its value, but this replay host cannot place a note-hash leaf. '
              : 'The replay cannot place that leaf: the tree is append-only and no node '
                + 'method serves a note hash by index. ')
            + `So the runtime declined rather than answer the read "absent" off an empty `
            + `tree. The chain's execution stands; what is missing is the leaf on our side. `
            + `No trace was recorded for it.`,
          where: 'lib/replay.mjs decideOutcome rule 2b (L6)',
        }),
        detail: refusalDetail(r.err, why),
      };
    }

    // SettledTransactionNotFound is the NODE's answer. Unless this run asked the store and
    // it held no body (`ev.storeOutcome`), the run did not look: `pruned` / `not-attempted`.
    if (why === 'SettledTransactionNotFound' && !storeWasAskedAndSaidNoBody({ storeOutcome: ev.storeOutcome })) {
      return { replayed: false, ...refuseSettledNotFoundStoreNotAsked({ where: 'lib/replay.mjs decideOutcome rule 2' }),
               detail: refusalDetail(r.err, why) };
    }
    // ING-3: the runtime's class name is EVIDENCE and stays in `refusal`; the published
    // reason is a member of the closed set in `lib/refusal.mjs`, chosen from that class.
    // Four classes resolve to one of the milestone's named reasons and the rest to
    // `runtime-refused`, which is a member with its own count and not a fallback.
    return {
      replayed: false,
      outcome: 'refused',
      refusal: why,
      ...classifyRefusal({
        condition: 'runtime-named-refusal',
        runtimeClass: why,
        storeOutcome: ev.storeOutcome,
        narrative: why === 'SettledTransactionNotFound'
          ? 'The node no longer serves this transaction\'s body (the replay runtime was told the '
            + 'settled transaction does not exist), and the keyless transaction file store was '
            + `asked for it and answered ${ev.storeOutcome}, so nothing serves it: it can no `
            + 'longer be re-executed and no trace was recorded for it.'
          : `This transaction could not be re-executed: the replay runtime refused `
            + `with ${why}. No trace was recorded for it.`,
        where: 'lib/replay.mjs decideOutcome rule 2',
      }),
      detail: refusalDetail(r.err, why),
    };
  }

  // Rule 3: a report that points at a container which is not there is a refusal.
  if (!containerOnDisk) {
    return {
      replayed: false,
      outcome: 'refused',
      refusal: 'no-container-written',
      ...classifyRefusal({
        condition: 'driver-wrote-no-container',
        narrative: `The replay runtime reported a completed execution and wrote no container, `
          + `so there is nothing to step. No trace was recorded for it.`,
        where: 'lib/replay.mjs decideOutcome rule 3',
      }),
      detail: 'the driver reported success and wrote no container',
    };
  }

  // Rule 4: reproduced or not, the recording is real. `reproduced` is read from the
  // driver's own verdict and is never inferred from the absence of mismatches — a run
  // that compared nothing would otherwise present as a clean reproduction.
  const kind = facts.verdict.reproduced === true ? 'replayed' : 'divergent';
  // THE EXECUTED CLASSES MUST BE RECORDED, PINNED TO THIS BLOCK (Chain-Data-Ingestion §2). The
  // driver resolves each contract as of the settling block and says so in
  // `contractReferenceBlock`; `artifacts[].contractClassId` is then the class each address ran.
  // A row whose record fails either is flagged, keeps its trace, and is bound at bytecode level
  // only downstream (Source-Resolution §4.4).
  const pinned = executedClassesPinned(facts);
  return {
    replayed: true,
    outcome: kind,
    kind,
    container: ctPath,
    containerBytes,
    l2BlockNumber: facts.l2BlockNumber,
    txIndexInBlock: facts.txIndexInBlock,
    preStateReadAt: facts.preStateReadAt,
    contractReferenceBlock: facts.contractReferenceBlock,
    hydrationRounds: facts.rounds,
    seedSize: facts.seedSize,
    instructionsExecuted: facts.instructionsExecuted,
    publishedRevertCode: facts.published?.revertCode,
    replayedRevertCode: facts.replayed?.revertCode,
    // The effect comparison, whole. `reproduced` alone would hide a run that matched
    // nothing because it compared nothing.
    effects: {
      reproduced: facts.verdict.reproduced === true,
      matched: facts.verdict.matched,
      mismatched: facts.verdict.mismatched,
      mismatches: facts.mismatches ?? [],
    },
    // THE RECORDING'S OWN ACCOUNT OF ITS FIDELITY, COPIED THROUGH UNTOUCHED.
    //
    // THIS COMMENT USED TO SAY "`declaredRung: 3` is the ceiling a chain contract can
    // reach", and that sentence was wrong in one word. `ContractClassPublic` really does
    // carry no debug_symbols, no file_map and no source text — so rung 3 is the ceiling
    // reachable FROM THE NODE — but upstream's `artifactHash` exists precisely so a client
    // can verify an artifact fetched from somewhere else, and the runtime's
    // `replay/src/artifact_resolution.ts` does that: it proves a candidate artifact against
    // the class's `artifactHash`, byte-compares its public bytecode against the class's
    // `packedBytecode`, and recomputes the class id from both. A contract whose artifact is
    // proved that way records at rung 1 with real Noir positions.
    //
    // So `declaredRung`, `sourceLevel` and `contractRungs` are the runtime's measurements
    // and nothing here decides them. `stepsPositioned` remains what keeps the claim honest
    // in both directions: a page must not render source over a container whose steps are
    // unpositioned, and must not withhold it from one whose steps are.
    recording: facts.recording,
    // THE RESOLUTION ITSELF, INCLUDING EVERY REJECTION. "we did not look" and "we looked
    // and proved nothing" are different sentences for a transaction page to say, and a
    // snapshot that recorded only the successes could not tell them apart. `ingest.nim`
    // also builds this transaction's code edges from here, which is why UNRESOLVED entries
    // are kept: a code edge is a fact about what the transaction executed, not about
    // whether source was found for it.
    //
    // AND THE THIRD SENTENCE IS `null`, WHICH `?? []` USED TO DESTROY HERE. There are three
    // states, not two: an ARRAY WITH ENTRIES ("we looked, and here is what each contract
    // answered"), an EMPTY ARRAY ("we looked, and the transaction executed no contract"),
    // and NO ARRAY AT ALL ("the runtime that produced this report cannot resolve artifacts,
    // so nobody looked"). `?? []` folded the third onto the second and made a capture taken
    // with a pre-resolution runtime assert, in the committed fixture, that it had looked.
    //
    // `ingest.nim` already keeps the distinction one layer down — its `artifactSummary` is
    // `null` for an absent key and `[]` for an empty one, with a paragraph explaining why —
    // so the defect was that THIS side could never hand it the first case. The eight frozen
    // captures of 2026-09-01 are exactly that shape: their runtime (86c36ad) predates
    // `artifacts`, they carry no key, and a re-capture through the old rule would have
    // written `[]` over them. Measured retroactively, one of those eight (testnet
    // 0x12525d6d…, FeeJuice class 0x1f85d8b9…) resolves, so `[]` would have been false as
    // well as ambiguous.
    //
    // `Array.isArray` and not `!== undefined`: a report carrying `artifacts: null` is making
    // the same statement as one carrying no key, and both mean "no resolution was performed".
    artifacts: Array.isArray(facts.artifacts) ? facts.artifacts : null,
    ...(pinned ? {} : { executedClassUnpinned: true }),
    // The roots deliberately do not agree, and the divergence travels with the recording:
    // replay hydrates only the leaves the execution touched, so the trees it rebuilds are
    // sparse and their roots cannot equal the block's. Dropping this in transit would turn
    // a known, explained difference into an unexplained one.
    roots: facts.roots,
    rootsAnyAgree: facts.rootsAnyAgree,
    skipped: facts.skipped ?? [],
  };
}

/** How many bundles a driver-written source file actually carries.
 *
 *  Read back rather than assumed. `ingest.nim` refuses a row that claims source level with
 *  no bundle to open, and that refusal is only worth having if this side never names a file
 *  it did not measure — an absent file, an empty `bundles` array and an unparseable file are
 *  all "nothing to name", and none of them may become a path in a committed snapshot. */
async function sourceBundleCount(path) {
  if (!path || !existsSync(path)) return 0;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    return Array.isArray(parsed.bundles) ? parsed.bundles.length : 0;
  } catch {
    return 0;
  }
}

/** The meta.dat 7 converter (`--meta-dat-v7 PATH`, else `CT_META_DAT_V7`, the development
 *  shell's), or why there is none: a producer that replays refuses to start without it, because
 *  every row it would trace states the bytes of a converted container (`convertToMetaDat7`). */
export function metaDatV7Problem(path) {
  if (typeof path !== 'string' || path === '') {
    return 'no meta.dat 7 converter: give --meta-dat-v7 PATH (tools/chain/meta_dat_v7.nim, '
      + '`meta-dat-v7`) or CT_META_DAT_V7. A traced row states its container\'s bytes after the '
      + 'conversion, so a replay is not started without it.';
  }
  if (!existsSync(path)) return `the meta.dat 7 converter ${path} does not exist`;
  return null;
}

/** THE `--compact-threshold` A REPLAY USES WHEN NONE IS GIVEN, in raw bytes: a CEILING under
 *  which the container is written compact (version 6). `meta-dat-v7` converts only a compact
 *  container, and every traced row is converted, so a threshold of 0 ("never compact") makes
 *  every replay's container unconvertible and no row is ever traced. 1 GiB is the value the
 *  deployed follower is given (infra services/blocktracer-ingest `compactThreshold`), measured
 *  there on a live testnet replay of 31,950 steps: compact at 6,590,206 B, converted, opened. */
export const CONVERTIBLE_COMPACT_THRESHOLD = 1073741824;

/** THE FIELDS OF A ROW THAT ARE A JUDGEMENT (ours), which a re-run clears before it decides the
 *  row again; every other field is an observation from the chain and is never touched. */
export const JUDGEMENT_FIELDS = Object.freeze(['refusal', 'refusalReason', 'reason', 'detail',
  'storeOutcome', 'storeReason', 'container', 'containerBytes', 'containerSha256', 'sourcesSha256',
  'sourceBundles', 'effects', 'recording', 'artifacts',
  'skipped', 'roots', 'rootsAnyAgree', 'publicCalls', 'replayNode', 'stateCheck']);

/** Keep `t` as it is now; the returned function puts it back exactly, every key as it was and
 *  no other. A replay whose container could not be converted DECIDED NOTHING, so the row it
 *  started from (its outcome and its reason) is what stays: not a row with its judgement
 *  cleared and no reason, which `assertRefusalsAreClosed` refuses as an unexplained absence. */
export function keepRowAsFound(t) {
  const asFound = structuredClone(t);
  return () => {
    for (const k of Object.keys(t)) delete t[k];
    Object.assign(t, structuredClone(asFound));
    return t;
  };
}

/** A conversion that did not happen: the replay is NOT a traced row. Its caller writes no row
 *  and drops the container, and the transaction is offered again, like any replay that ended
 *  without one (`event: 'container-conversion-failed'`). */
export class ContainerConversionFailed extends Error {
  constructor(where, why) {
    super(`${where}: the meta.dat 7 conversion failed, so this replay is not stated as a trace: ${why}`);
    this.name = 'ContainerConversionFailed';
  }
}

/** Convert the container at `ctPath` to `meta.dat` 7 in place with `tool`
 *  (tools/chain/meta_dat_v7.nim, `meta-dat-v7 FILE`, which leaves one already at 7 as it is).
 *  Throws ContainerConversionFailed when the tool does not finish cleanly. */
export async function convertToMetaDat7(tool, ctPath, where = ctPath) {
  const c = await run(tool, [ctPath], undefined, { timeoutMs: 300_000 });
  if (c.spawnFailed || c.code !== 0) {
    const said = String(c.err ?? '').trim().split('\n').slice(-1)[0] ?? '';
    throw new ContainerConversionFailed(where, c.spawnFailed
      ? `${tool} could not be started (${c.spawnFailed})`
      : `${tool} exited ${c.code ?? c.signal}${said ? `: ${said.slice(0, 300)}` : ''}`);
  }
}

/** THE FILES' EXACT BYTES on a traced row (Data-Contract S5-CONTAINER-BYTES, the stronger check):
 *  `containerSha256` of the container, and `sourcesSha256` of the sources file whenever one is
 *  there (a reader reads `sources/<tx>.json` by default even for a row naming none; with no file,
 *  no member, which a reader takes as "there is none"). A reader finding other bytes refuses them
 *  as it refuses another size (src/blocktracer/chain/ingest.nim `readStated`, lib/stated-bytes.mjs):
 *  the follower moves a replaced block's replay in after the save that names it
 *  (lib/held-containers.mjs), and this makes a read in between a refusal, not a mix. */
export function fileDigests(ct, sources) {
  const out = {};
  if (ct) out.containerSha256 = createHash('sha256').update(ct).digest('hex');
  if (sources) out.sourcesSha256 = createHash('sha256').update(sources).digest('hex');
  return out;
}

/** Replay one settled transaction and decide its outcome.
 *
 *  `ctRelative` is what the row will carry (e.g. `ct/0xabc….ct`); `ctPath` is where the
 *  driver is told to write. The two are separate because the snapshot is committed and
 *  must not carry an absolute path from whoever ran the capture. `sourcesPath` /
 *  `sourcesRelative` are the same split for the source bundle the runtime resolved
 *  off-chain, and it is asked for on EVERY replay: whether a transaction reaches source
 *  level depends on whether every contract it executed had a provable artifact, which is
 *  not knowable before the replay has run. */
export async function replayTransaction({
  nodeBin, runtime, url, txHash, ctPath, ctRelative, sourcesPath, sourcesRelative,
  avm, ctWriter, compactThreshold = 0, bodyStore = '', storeOutcome, metaDatV7,
  // The block the transaction settled in, so refusal facts are recorded only for this row.
  blockNumber,
  budgetS = DEFAULT_REPLAY_BUDGET_S, killGraceS = REPLAY_KILL_GRACE_S,
}) {
  if (typeof metaDatV7 !== 'string' || metaDatV7 === '') {
    throw new RangeError('replayTransaction: metaDatV7 (the meta.dat 7 converter) is required: a '
      + 'container is stated, digest and all, only after it is converted (convertToMetaDat7)');
  }
  if (!Number.isSafeInteger(budgetS) || budgetS <= 0 || !Number.isSafeInteger(killGraceS) || killGraceS < 0) {
    throw new RangeError(`replayTransaction: budgetS must be a positive whole number of seconds `
      + `and killGraceS a non-negative one, got ${budgetS} and ${killGraceS}`);
  }
  const r = await run(nodeBin, [
    '--experimental-wasm-exnref',
    'replay/tools/replay_settled_transaction.mjs',
    '--url', url,
    '--tx', txHash,
    '--module', resolve(avm),
    '--ct', ctPath,
    '--ct-writer', resolve(ctWriter),
    // ── CCP-6/7's COMPACT PROFILE, PASSED UNCONDITIONALLY ──────────────────
    //
    // `ctfs-container.md` §1e's threshold is a CEILING IN RAW BYTES: a
    // container whose raw size is at or below it is written at container
    // version 6 with profile byte 1, and one above it is written full, at
    // version 5. Zero therefore means "never compact", which is the default
    // here and leaves every container byte-identical to one written before
    // this argument existed.
    //
    // PASSED EVEN WHEN ZERO, and that is deliberate rather than tidy: the
    // runtime's own driver takes the same position, because an option
    // exercised only when someone asks for it is an option whose absence is
    // discovered by the one run that needs it. A driver too old to know the
    // flag fails HERE, on the first transaction, instead of silently writing a
    // corpus in the wrong profile.
    //
    // Measured 2026-10-14 on the module this repository builds: threshold
    // 1,000 over a 73,728-byte container gives version 5; threshold 100,000
    // over the same input gives 2,174 bytes at version 6, profile 1. The two
    // arms either side of the container's own size are what make the ceiling
    // reading a measurement rather than a reading of the spec.
    '--compact-threshold', String(compactThreshold),
    // ── `--body-store`, AND IT IS PASSED ONLY WHEN ASKED ───────────────────
    //
    // The ONE call with a horizon is `getTxByHash`: a node serves a body out of
    // its active pool for about an hour and then answers null. `--body-store
    // auto` answers that one call from Aztec's published `TxFileStore` instead,
    // reading the base from the network config, and leaves every other call on
    // the node. Measured by the runtime on mainnet: a transaction settled
    // 50,163 blocks behind the tip replayed exactly, reproducing the corpus's
    // own frozen row.
    //
    // THE ASYMMETRY WITH `--compact-threshold` ABOVE IS DELIBERATE. The
    // threshold has a meaningful zero — "never compact" — so it can be sent on
    // every run and an old driver fails on the first transaction. A body store
    // has no off value: there is no string that means "ask the node", and an
    // empty one would be a malformed argument. So it is sent only when a caller
    // asks, and a driver too old to know it fails on the run that asks.
    ...(bodyStore ? ['--body-store', String(bodyStore)] : []),
    ...(sourcesPath ? ['--sources', sourcesPath] : []),
    // ── THE TIME BUDGET, IN TWO LAYERS ──────────────────────────────────────
    //
    // `--budget-s` asks the runtime to stop itself (rule 2d); it checks between steps, so it
    // can overrun by one round. The `timeoutMs` below is the hard stop around it, at budget +
    // grace (rule 0a): it bounds the round in flight, a hung node call, and a driver too old
    // to know the flag (such a driver ignores an argument it does not read, so sending it is
    // safe). Either way the row is `runtime-budget-exceeded`, never a trace.
    '--budget-s', String(budgetS),
    '--json',
  ], runtime, { timeoutMs: (budgetS + killGraceS) * 1000 });

  const onDisk = existsSync(ctPath);
  let ctBuf = onDisk ? await readFile(ctPath) : null;
  const bytes = ctBuf ? ctBuf.length : 0;
  const decided = decideOutcome(r, ctRelative ?? ctPath, onDisk, bytes, { storeOutcome, txHash, blockNumber });
  // THE ARCHIVE'S BYTES ARE THE ROW'S: the container is converted to `meta.dat` 7 HERE, before its
  // label, size and digest are taken, because the engine the site pins reads 7 only and the
  // uploader converts whatever it is given. A container already at 7 is left as it is, so the
  // uploader then uploads exactly these bytes and the digest below names what the site serves.
  if (onDisk && decided.replayed) {
    await convertToMetaDat7(metaDatV7, ctPath, ctRelative ?? ctPath);
    ctBuf = await readFile(ctPath);
    decided.containerBytes = ctBuf.length;
  }
  // THE LABEL IS THE BYTES: a container this recorder wrote must be the CTFS version the
  // producer publishes it under (`RECORDER.traceSchema`), because that string is a term of the
  // trace's address. A mismatch is a stale label, and every trace under it would be published
  // where no page looks — refused here, naming both, before anything is written downstream.
  if (onDisk && decided.replayed) {
    const problem = containerLabelProblem(ctPath, RECORDER.traceSchema);
    if (problem) throw new Error(`replayTransaction: ${ctRelative ?? ctPath}: ${problem}`);
  }
  if (decided.replayed) {
    decided.container = ctRelative ?? ctPath;
    // THE CONTAINER'S EXACT BYTES (Data-Contract S5-CONTAINER-BYTES, the stronger check): a reader
    // that finds another file at `container` refuses it, as it refuses one of another size. The
    // follower moves a replaced block's replay in after the save that names it
    // (lib/held-containers.mjs); this is what makes a read in between a refusal, not a mix.
    Object.assign(decided, fileDigests(ctBuf, sourcesPath && existsSync(sourcesPath) ? await readFile(sourcesPath) : null));
    // Absent rather than empty when there is nothing: an absent key reads as "this capture
    // resolved no source", where `""` would read as "there is a file and it is nowhere".
    if (await sourceBundleCount(sourcesPath) > 0) {
      decided.sourceBundles = sourcesRelative ?? sourcesPath;
    }
  }
  return decided;
}
