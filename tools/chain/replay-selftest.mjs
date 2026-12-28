#!/usr/bin/env node
// replay-selftest.mjs — proof that the verdict rule in `lib/replay.mjs` bites.
//
//   node tools/chain/replay-selftest.mjs
//
// WHY THIS EXISTS AND WHY IT DOES NOT TALK TO A CHAIN.
//
// The follower's headline claim — "it never publishes a container the driver did not
// reproduce, and it never files a divergence as a refusal" — is a UNIVERSAL statement over
// the transactions it caught. Verification-Harness-Traps §4: universal quantification over
// an empty set is a pass, and it is the cheapest false green in the harness. While the
// follower has caught nothing, every such claim about it is vacuously true, and a suite
// that only ran the follower against a live node would report green for exactly that
// reason on a chain that produces a transaction every two hours.
//
// So the verdict rule is driven here with RECORDED DRIVER OUTPUT instead: every branch is
// reachable without a node, an AVM or a chain, and every branch is reached on every run.
// The set of outcomes is knowable, so its SIZE is asserted rather than its non-emptiness
// (§4b: an "at least one" control was satisfied by one member of three).
//
// Each case carries a CONTROL arm and a MUTATION arm, and every mutation is checked to
// redden the assertion written for it (§4a: the pairing is the control — a negative
// assertion with no positive twin running through the same code path has nothing to fail).

import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { containerLabelProblem } from './lib/replay.mjs';
import { RECORDER } from './lib/producer-facts.mjs';
import { readFileSync as _rfs } from 'node:fs';
import { decideOutcome, refusalName, refusalDetail, completeBlockCount, genericThrowClass,
         completeBlockNumbers, preflightToolchain, resolverPresence, RESOLVER_PATH,
         replayTransaction, run, parseReplayBudgetS, DEFAULT_REPLAY_BUDGET_S,
         REPLAY_KILL_GRACE_S, BlockBudgets, blockBudgetSpent, parseBlockBudgetS,
         DEFAULT_BLOCK_BUDGET_S, fileDigests, ContainerConversionFailed, metaDatV7Problem }
  from './lib/replay.mjs';
import { writeMetaDatV7Stub, STUB_META_AT } from './lib/meta-dat-v7-stub.mjs';
import { REDECIDABLE } from './lib/redecided-set.mjs';
import { socketRecomputerForTests, socketPathProblemsForTests } from './test-support/recompute-socket.mjs';
import { requestBatches, readAnswers, socketRecomputer, socketPathProblems, recomputedClassProblem, RecomputeFailed, printable,
         RECOMPUTED_CLASS_FORMAT, MAX_REQUESTS } from './lib/recompute-client.mjs';

let asserted = 0;
let failed = 0;
const ck = (label, cond) => {
  asserted++;
  if (!cond) { failed++; console.error(`  FAIL  ${label}`); }
  else console.error(`  ok    ${label}`);
};
/** A mutation arm is only evidence if it REDDENS. `bite` asserts the mutated input
 *  produces the wrong answer, which is what proves the control arm was measuring
 *  something rather than agreeing with everything. */
const bite = (label, cond) => {
  asserted++;
  if (!cond) { failed++; console.error(`  FAIL  MUTATION DID NOT BITE  ${label}`); }
  else console.error(`  bite  ${label}`);
};
const expectCount = (expected) => {
  if (asserted !== expected) {
    failed++;
    console.error(`\nASSERTION COUNT IS ${asserted}, EXPECTED ${expected} — a case was `
      + `added, removed or silently skipped.`);
  } else {
    console.error(`\nassertion count: ${asserted} (as declared)`);
  }
};

// ── recorded driver output ────────────────────────────────────────────────────────────
// Shaped exactly as `replay_settled_transaction.mjs --json` prints it. Trimmed to the
// fields `decideOutcome` reads, plus the ones it copies through.

const reproducedReport = {
  l2BlockNumber: 63675, txIndexInBlock: 0, preStateReadAt: 63674,
  contractReferenceBlock: 63674, rounds: 3, seedSize: 4096,
  instructionsExecuted: 128_311,
  published: { revertCode: 0 }, replayed: { revertCode: 0 },
  verdict: { reproduced: true, matched: 13, mismatched: 0 },
  mismatches: [],
  recording: { steps: 41_233, declaredRung: 3, stepsPositioned: 0 },
  roots: { noteHash: '0xaa', nullifier: '0xbb' }, rootsAnyAgree: false, skipped: [],
};

const divergentReport = {
  ...reproducedReport,
  verdict: { reproduced: false, matched: 11, mismatched: 2 },
  mismatches: [{ kind: 'transactionFee' }, { kind: 'publicDataWrite' }],
};

// A run that COMPARED NOTHING. `reproduced` is false and `matched` is 0, which is the
// shape `effects.reproduced` alone would hide.
const comparedNothingReport = {
  ...reproducedReport,
  verdict: { reproduced: false, matched: 0, mismatched: 0 },
  mismatches: [],
};

const REFUSAL_STDERR =
  'reading block 63675\n  IntraBlockPredecessorsUnavailable: replaying tx 1 needs the '
  + 'state after tx 0 and the node does not serve it\n';

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'bt-replay-selftest-'));
  // Every replay states its container after the meta.dat 7 conversion; a stand-in converter, in a
  // folder of its own that lives to the end (`dir` is removed after case 11, and later cases convert).
  const convDir = await mkdtemp(join(tmpdir(), 'bt-replay-conv-'));
  const CONV = writeMetaDatV7Stub(convDir);
  const ctPath = join(dir, 'present.ct');
  await writeFile(ctPath, Buffer.alloc(188_416, 7));
  const REL = 'ct/0xdeadbeef.ct';
  const outcomes = [];

  const decide = (r, onDisk = true, bytes = 188_416) =>
    decideOutcome(r, REL, onDisk, bytes);

  // ── CASE 1 — a reproduced run is `replayed`, and it publishes its container ─────────
  console.error('\ncase 1 — a reproduced run is `replayed` and publishes its container');
  {
    const d = decide({ code: 0, out: JSON.stringify(reproducedReport), err: '' });
    outcomes.push(d.outcome);
    ck('control: outcome is `replayed`', d.outcome === 'replayed');
    ck('control: it is marked replayed', d.replayed === true);
    ck('control: the container is published', d.container === REL);
    ck('control: effects.reproduced is true', d.effects.reproduced === true);
    ck('control: the whole comparison travels, not just the verdict',
       d.effects.matched === 13 && d.effects.mismatched === 0);
    ck('control: the recording facts travel', d.recording.steps === 41_233
       && d.recording.declaredRung === 3);
    ck('control: the disagreeing roots travel rather than being dropped',
       d.rootsAnyAgree === false && d.roots.noteHash === '0xaa');

    // MUTATION: the driver did not reproduce. The SAME report, one boolean moved.
    const m = decide({ code: 1, out: JSON.stringify(divergentReport), err: '' });
    bite('mutation: a non-reproduced report is NOT `replayed`', m.outcome !== 'replayed');
  }

  // ── CASE 2 — a divergence is `divergent`, NOT a refusal, and it keeps its container ─
  // The positive twin of case 3's "a refusal publishes nothing": both run through
  // `decideOutcome`, so a rule that started refusing everything would redden case 2 and a
  // rule that started publishing everything would redden case 3.
  console.error('\ncase 2 — a divergence is a recording, not a refusal');
  {
    const d = decide({ code: 1, out: JSON.stringify(divergentReport), err: '' });
    outcomes.push(d.outcome);
    ck('control: outcome is `divergent`', d.outcome === 'divergent');
    ck('control: it is NOT a refusal', d.outcome !== 'refused' && d.refusal === undefined);
    ck('control: it IS marked replayed — the recording is real and it steps',
       d.replayed === true);
    ck('control: the container is published', d.container === REL);
    ck('control: effects.reproduced is false', d.effects.reproduced === false);
    ck('control: the mismatches travel so the page can name them',
       d.effects.mismatches.length === 2);

    // MUTATION: the driver reported, and wrote nothing. A report pointing at a container
    // that is not there must become a refusal rather than a row naming a missing file.
    const m = decide({ code: 1, out: JSON.stringify(divergentReport), err: '' }, false, 0);
    bite('mutation: no container on disk turns the same report into a refusal',
         m.outcome === 'refused' && m.refusal === 'no-container-written');
    bite('mutation: and it publishes no container', m.container === undefined);
  }

  // ── CASE 3 — no report is a refusal, BY NAME ───────────────────────────────────────
  console.error('\ncase 3 — no report is a refusal, and it keeps the runtime\'s name');
  {
    const d = decide({ code: 1, out: 'not json at all', err: REFUSAL_STDERR }, false, 0);
    outcomes.push(d.outcome);
    ck('control: outcome is `refused`', d.outcome === 'refused');
    ck('control: the refusal keeps the runtime\'s own name',
       d.refusal === 'IntraBlockPredecessorsUnavailable');
    ck('control: it is not marked replayed', d.replayed === false);
    ck('control: it publishes NO container', d.container === undefined);
    ck('control: the reason names the refusal so a page can state it',
       d.reason.includes('IntraBlockPredecessorsUnavailable'));

    // MUTATION: strip the name out of stderr. The refusal must degrade — which proves the
    // extraction is load-bearing rather than decorative.
    //
    // THE SUBJECT OF THIS ARM CHANGED ON 2026-11-26 AND THE ARM IS CORRECTED, NOT DELETED.
    // It read `m.refusal === 'unknown'` and stopped biting when rule 2a landed, because an
    // unnamed stderr with a non-zero EXIT no longer degrades to `unknown` — it degrades to
    // the exit status, which is the whole point of that rule. A mutation that survives
    // usually means the subject no longer has the broken thing, and that is the case here:
    // `unknown` is simply not reachable any more on this input. So the arm now asserts the
    // degradation that IS the contract.
    const m = decide({ code: 1, out: 'not json', err: 'something went wrong\n' }, false, 0);
    bite('mutation: an unnamed stderr degrades the refusal away from the runtime\'s name',
         m.refusal !== 'IntraBlockPredecessorsUnavailable' && m.refusal === 'exit 1');
    // AND `unknown` IS STILL REACHABLE, on the one input that earns it: a driver that
    // exited CLEANLY and wrote no report named nothing and did not die either, so there is
    // no exit status to name it with. Without this arm, rule 2a could have swallowed
    // `unknown` entirely and the suite would read the same.
    const q = decide({ code: 0, out: 'not json', err: 'something went wrong\n' }, false, 0);
    ck('…and a CLEAN exit with no report is still `unknown`, the one case that earns it',
       q.refusal === 'unknown' && q.refusalReason === 'runtime-refused');
    // THE NEW MEMBER, through the same function: a signal death is not a refusal by name.
    const sig = decide({ code: null, signal: 'SIGSEGV', out: '', err: 'Simulating...\n' },
                       false, 0);
    ck('a driver killed by a signal is `runtime-crashed`, naming the signal',
       sig.refusalReason === 'runtime-crashed' && sig.refusal === 'SIGSEGV');
    ck('…and its reason says the runtime DIED rather than declined',
       /DIED while/.test(sig.reason) && sig.reason.includes('SIGSEGV'));
    // THE CRASH GUARD'S OWN LINE: the same death, reported by a process that survived it.
    // From aztec-avm-runtime 6c28eb93 (#25), `replay/tools/runtime_crash_guard.mjs` is the
    // driver's first import. It runs the driver as a child, and when that child dies by a
    // signal it prints a `RuntimeCrashed:` line and exits with 128 + signo itself. So the
    // row arrives with code 139, NO signal and a NAME on stderr, and a found name skips
    // rule 2a. Unhandled, it publishes as `runtime-refused` with
    // `refusal: "RuntimeCrashed"`, which says the runtime declined: the same false
    // two-clause claim rule 2a exists to stop, and here it would cover every crash. The
    // stderr is the guard's text verbatim, behind the child's own opening line.
    const GUARD_STDERR = 'Simulating... (mem: N/A)\n'
      + 'RuntimeCrashed: the replay driver was killed by SIGSEGV (signal 11) before it '
      + 'reported or named a refusal. The transaction was not declined by the runtime; the '
      + 'process running it died, and a runtime that did not crash would replay it.\n'
      + "{ kind: 'runtime-crashed', signal: 'SIGSEGV', exitStatus: 139 }\n";
    const guarded = decide({ code: 139, signal: null, out: '', err: GUARD_STDERR }, false, 0);
    ck('the crash guard\'s `RuntimeCrashed` line is `runtime-crashed`, not a named refusal',
       guarded.refusalReason === 'runtime-crashed');
    ck('…its evidence is the signal the guard names, as for a signal death seen directly',
       guarded.refusal === 'SIGSEGV');
    ck('…and its reason says the runtime DIED rather than declined',
       /DIED while/.test(guarded.reason) && guarded.reason.includes('SIGSEGV'));
    // AND THE FOUND NAME STILL WINS over the exit status, so rule 2a is a fallback and not
    // an override — a runtime that named its refusal and then exited non-zero keeps its
    // class name, which is the better evidence.
    const namedAndFailed = decide({ code: 139, signal: null, out: 'not json',
                                    err: 'AvmTrap: halted\n' }, false, 0);
    ck('a named refusal with a non-zero exit keeps the NAME, not the exit status',
       namedAndFailed.refusal === 'AvmTrap'
       && namedAndFailed.refusalReason === 'runtime-refused');
    // THE RUNTIME'S L1->L2 REFUSAL, from aztec-avm-runtime abd5aade (#26). A transaction
    // that consumes an L1->L2 message reads the message tree, which the runtime cannot seed,
    // so the replay would revert where the chain did not. Before #26 that was published as
    // a DIVERGENT TRACE: 43 of 276 attempted aztec-testnet transactions on 2026-11-26,
    // revertCode 0 on chain, 1 in the replay, 1 of 21 effects matching. The runtime now
    // declines by name, and the name must reach its own member and a sentence that says
    // what happened. The generic "the replay runtime refused with <class>" would hide that
    // the chain's transaction SUCCEEDED and that only the message is missing. The stderr is
    // the runtime's text verbatim, from a live run on 0x1a6bad63… (block 70,520).
    const L1_TO_L2_STDERR = 'replay: round 5 — 11 quer(y|ies) reported, 0 leaf/leaves seeded, 2 skipped\n'
      + 'file:///runtime/replay/src/replay_execution.ts:475\n'
      + '        throw new L1ToL2MessageReadUnanswerable(settled.txHash, settled.l2BlockNumber, l1ToL2Reads);\n'
      + '              ^\n\n'
      + 'L1ToL2MessageReadUnanswerable: transaction 0x1a6bad634ce717dff304f440939fb5383d336bb585599ed70f1e6c9942ebe296 '
      + '(block 70520) read the L1->L2 message tree at leaf index 6970 (L1TOL2MSGEXISTS). Route 3 cannot '
      + 'seed that tree: it is append-only, a leaf at index i needs the i leaves before it, and no '
      + 'permitted node method serves a message by index. The resident tree is empty, so the read '
      + 'would answer "absent" whatever the chain held, and a message the transaction consumed would '
      + 'make the replay revert where the chain did not. REFUSING rather than reporting that replay.\n'
      + '    at replaySettledTransaction (file:///runtime/replay/src/replay_execution.ts:475:15)\n'
      + "  kind: 'replay-l1-to-l2-message-read-unanswerable',\n";
    const l1 = decide({ code: 1, signal: null, out: '', err: L1_TO_L2_STDERR }, false, 0);
    ck('the runtime\'s `L1ToL2MessageReadUnanswerable` is `l1-to-l2-message-unseedable`, '
       + 'not `runtime-refused`', l1.refusalReason === 'l1-to-l2-message-unseedable');
    ck('…the class name stays on the row as evidence', l1.refusal === 'L1ToL2MessageReadUnanswerable');
    ck('…its reason names the L1->L2 message and the leaf index the runtime read',
       /L1→L2 message/.test(l1.reason) && l1.reason.includes('6970'));
    ck('…and says the chain\'s transaction is not in question, instead of the generic '
       + '"refused with <class>"',
       !/refused with/.test(l1.reason) && /not a statement about the transaction/.test(l1.reason));
    // And the extractor itself, directly — a positive twin for the negative above.
    ck('refusalName finds a named refusal', refusalName(REFUSAL_STDERR)
       === 'IntraBlockPredecessorsUnavailable');
    ck('refusalName reports `unknown` rather than throwing on unnamed output',
       refusalName('no name here') === 'unknown');
  }

  // ── CASE 4 — THE EXIT-CODE TRAP ────────────────────────────────────────────────────
  // The regression this rule was written for: the driver exits 1 on a divergence AND
  // still prints its report. Deciding by exit code filed a transaction that matched 11
  // of 13 effects as `refusal: unknown`. This case pins that the report wins.
  console.error('\ncase 4 — a non-zero exit with a report is still a replay');
  {
    const d = decide({ code: 1, out: JSON.stringify(divergentReport), err: 'exit 1\n' });
    ck('control: exit 1 + a report is a REPLAY, not a refusal',
       d.replayed === true && d.outcome === 'divergent');
    ck('control: it did not pick up a refusal name from the stderr',
       d.refusal === undefined);

    // The mutation is the OLD RULE, evaluated over the same input, asserted to give the
    // wrong answer — the shape `test_chain_provenance.nim`'s MUTATION BITE arms use.
    const byExitCode = ({ code }) => (code === 0 ? 'replayed' : 'refused');
    bite('mutation: deciding by exit code calls this same run a refusal',
         byExitCode({ code: 1 }) === 'refused' && d.outcome !== 'refused');

    // And the other direction: exit 0 with no report is still a refusal, so the rule is
    // not merely "ignore the exit code when it is 1".
    const z = decide({ code: 0, out: '', err: 'Nothing: quiet failure\n' }, false, 0);
    ck('control: exit 0 with NO report is still a refusal', z.outcome === 'refused');
  }

  // ── CASE 5 — `reproduced` is READ, never inferred from an empty mismatch list ───────
  console.error('\ncase 5 — a run that compared nothing is not a clean reproduction');
  {
    const d = decide({ code: 1, out: JSON.stringify(comparedNothingReport), err: '' });
    outcomes.push(d.outcome);
    ck('control: zero mismatches does NOT make it `replayed`', d.outcome === 'divergent');
    ck('control: the zero match count is visible rather than hidden',
       d.effects.matched === 0 && d.effects.mismatched === 0);

    // MUTATION: infer the verdict from the mismatch list, as a careless reading would.
    const inferred = (rep) => (rep.mismatches.length === 0 ? 'replayed' : 'divergent');
    bite('mutation: inferring from the mismatch list calls this a reproduction',
         inferred(comparedNothingReport) === 'replayed' && d.outcome === 'divergent');

    // Positive twin: a genuinely reproduced report ALSO has an empty mismatch list, so
    // the two are only tellable apart by reading `verdict.reproduced`. Without this arm
    // the assertion above could be satisfied by a rule that called everything divergent.
    const good = decide({ code: 0, out: JSON.stringify(reproducedReport), err: '' });
    ck('twin: the same empty mismatch list with reproduced=true IS `replayed`',
       good.outcome === 'replayed');
  }

  // ── CASE 6 — a malformed report is a refusal, not a crash ──────────────────────────
  console.error('\ncase 6 — a report with no verdict is a refusal, not an exception');
  {
    const d = decide({ code: 0, out: JSON.stringify({ hello: 'world' }), err: 'Weird: x\n' },
                     false, 0);
    outcomes.push(d.outcome);
    ck('control: a JSON object with no verdict is a refusal', d.outcome === 'refused');
    ck('control: it publishes no container', d.container === undefined);
  }

  // ── the outcome set, by SIZE ───────────────────────────────────────────────────────
  // §4b: assert the size when the size is knowable. Five cases pushed an outcome and the
  // three legal values must all be present — a rule that collapsed to one answer would
  // still satisfy "every outcome is one of the three".
  console.error('\nthe outcome set');
  {
    const distinct = [...new Set(outcomes)].sort();
    ck('every branch was reached: 5 outcomes recorded', outcomes.length === 5);
    ck('all three legal outcomes occur, none collapsed away',
       distinct.length === 3
       && distinct.join(',') === 'divergent,refused,replayed');
    ck('no outcome outside the three the ingest switches on',
       outcomes.every((o) => ['replayed', 'divergent', 'refused'].includes(o)));
  }

  // ── the container invariant, stated as the follower's headline claim ───────────────
  // The claim is universal, so it is stated over a set whose size is asserted first —
  // otherwise it is the empty-set pass trap 4 is about.
  console.error('\nthe headline invariant');
  {
    const table = [
      decide({ code: 0, out: JSON.stringify(reproducedReport), err: '' }),
      decide({ code: 1, out: JSON.stringify(divergentReport), err: '' }),
      decide({ code: 1, out: 'nope', err: REFUSAL_STDERR }, false, 0),
      decide({ code: 1, out: JSON.stringify(divergentReport), err: '' }, false, 0),
    ];
    ck('the invariant is asserted over a NON-EMPTY set of known size', table.length === 4);
    const published = table.filter((d) => d.container !== undefined);
    ck('exactly two of the four publish a container', published.length === 2);
    ck('every published container came from a driver that WROTE one',
       published.every((d) => d.replayed === true));
    ck('no refusal publishes a container',
       table.filter((d) => d.outcome === 'refused').every((d) => d.container === undefined));
    ck('and the refusals are a non-empty set, so the line above is not vacuous',
       table.filter((d) => d.outcome === 'refused').length === 2);
  }

  // ── CASE 7 — a refusal's DETAIL carries the message, not the Node banner ───────────
  // The two mainnet catches of 2026-08-31 recorded `detail: "}  Node.js v24.19.0"` because
  // the extraction took the LAST three lines of a stack trace. The name survived, so the
  // row was not wrong — it was useless in the one field that explains the loss.
  console.error('\ncase 7 — a refusal detail says what went wrong');
  {
    // Shaped as node really prints an uncaught throw: message first, frames, then banner.
    const realStderr = [
      'file:///rt/node-host/src/loader.ts:110',
      '    throw new AvmToolchainRegression(',
      '          ^',
      '',
      'AvmToolchainRegression: /rt/vm2wasm/avm.wasm imports no memory. This host is for',
      '--import-memory modules, which is how barretenberg links every wasm artefact.',
      '    at compileAvm (file:///rt/node-host/src/loader.ts:110:11)',
      '    at async main (file:///rt/replay/tools/replay_settled_transaction.mjs:88:3)',
      '',
      'Node.js v24.19.0',
      '',
    ].join('\n');

    const d = decide({ code: 1, out: 'not json', err: realStderr }, false, 0);
    ck('control: the refusal is named', d.refusal === 'AvmToolchainRegression');
    ck('control: the detail names the module that was refused',
       d.detail.includes('imports no memory'));
    ck('control: the detail does NOT end at the Node banner',
       !d.detail.includes('Node.js v24'));
    ck('control: the detail carries no stack frames', !d.detail.includes('    at '));
    ck('control: the detail is non-empty', d.detail.length > 20);

    // MUTATION BITE: the pre-fix extraction over the SAME stderr, asserted to reproduce
    // exactly the useless string that shipped.
    const oldWay = realStderr.trim().split('\n').slice(-3).join(' ').slice(0, 400);
    bite('mutation: the old last-three-lines rule yields the Node banner',
         oldWay.includes('Node.js v24') && !oldWay.includes('imports no memory'));

    // A positive twin for "no frames": stderr that is ONLY frames still yields something
    // rather than an empty field, so the negative above cannot be met by returning "".
    const onlyFrames = '    at a (x.ts:1:1)\n    at b (y.ts:2:2)\nNode.js v24.19.0\n';
    ck('twin: an all-noise stderr still yields a (possibly empty) string, never a throw',
       typeof refusalDetail(onlyFrames, 'unknown') === 'string');
    ck('refusalDetail prefers the named line when there is one',
       refusalDetail(realStderr, 'AvmToolchainRegression').startsWith('AvmToolchainRegression:'));
  }

  // ── CASE 8 — A REFUSAL NAME IS A SHAPE, NOT A MEMBERSHIP ───────────────────────────
  //
  // Both halves of this case are driven by the same recorded artefact: the stderr of a
  // REAL mainnet replay, captured on 2026-09-01 from tx 0x2a1cd76f at block 68048 while
  // its body was still served. Nothing here is invented.
  //
  // The defects it pins cost two mainnet transactions. 0x09a4747d (block 67798) and
  // 0x2dd44ab6 (block 67802) were caught inside the window with their bodies retained,
  // ran 5.7s and 6.6s — deep into public execution — and were filed as
  // `refusal: "unknown"` with a `detail` that was three lines of Node preamble. Both have
  // since pruned. What refused them cannot now be recovered, which is the whole cost.
  console.error('\ncase 8 — the refusal name is recognised by shape, and the detail '
    + 'outlives the preamble');
  {
    // Names the SUFFIX ALLOWLIST dropped. Every one is a class the replay runtime really
    // defines; none ends in Error/Unavailable/NotFound/Unsupported/Regression/Exceeded.
    const dropped = [
      'AvmTrap', 'AvmRevertReason', 'AvmInstancePoisoned', 'HydrationDidNotConverge',
      'RecordingPassDiverged', 'TxSimAppLogicRevert', 'TxSimTeardownRevert',
      'TxSimRevertibleInsertionsRevert', 'WasiProcExit', 'ModuleRefusedReplay',
      'NodeUnreachable', 'ProtocolVersionMismatch',
    ];
    const named = (n) => refusalName(`${n}: it went wrong in a way this class describes\n`);
    const classified = dropped.filter((n) => named(n) === n);
    // The SIZE is asserted, not "at least one": the set is knowable, and an "at least one"
    // control has already been satisfied by one member of three in this harness before.
    ck(`control: all ${dropped.length} names the old allowlist dropped are classified now`,
       classified.length === dropped.length && dropped.length === 12);

    // MUTATION: the pre-fix rule, applied to the same twelve. It must classify NONE of
    // them — that is what makes the control above a measurement rather than a tautology.
    const OLD_NAME_RULE =
      /^\s*([A-Z][A-Za-z]+(?:Error|Unavailable|NotFound|Unsupported|Regression|Exceeded)):?.*$/m;
    const oldNamed = dropped.filter((n) => {
      const m = `${n}: it went wrong in a way this class describes\n`.match(OLD_NAME_RULE);
      return m && m[1] === n;
    });
    bite('mutation: the old suffix allowlist classified none of those twelve',
         oldNamed.length === 0);

    // A six-suffix name still has to work: the fix widened the rule and must not have
    // moved it. `AvmToolchainRegression` is the name the preflight exists for.
    ck('control: a name the old rule DID accept is still accepted',
       refusalName('  AvmToolchainRegression: imports no memory\n')
         === 'AvmToolchainRegression');

    // The recorded mainnet stderr, verbatim except for the home directory in its paths,
    // which is a placeholder: the parser keys on the `file://` and `at ` prefixes, not on
    // what the path holds.
    const MAINNET_TYPEERROR_STDERR = [
      '(node:87500) ExperimentalWarning: WASI is an experimental feature and might change at any time',
      '(Use `node --trace-warnings ...` to show where the warning was created)',
      'replay: 0x2a1cd76f262f23a4bb7609f7cb1b5b4b967256c73da9c7bae6dc386003ba2d6e via https://aztec.drpc.org',
      'file:///Users/<user>/aztec-avm-runtime/replay/node_modules/@aztec/stdlib/dest/avm/avm.js:558',
      '            noteHashes: tx.data.forPublic.nonRevertibleAccumulatedData.noteHashes.filter((x)=>!x.isZero()),',
      '                                          ^',
      '',
      "TypeError: Cannot read properties of undefined (reading 'nonRevertibleAccumulatedData')",
      '    at AvmTxHint.fromTx (file:///Users/<user>/aztec-avm-runtime/replay/node_modules/@aztec/stdlib/dest/avm/avm.js:558:43)',
      '    at encodeWith (file:///Users/<user>/aztec-avm-runtime/replay/src/replay_inputs.ts:116:15)',
      '',
      'Node.js v24.19.0',
      '',
    ].join('\n');

    // A BUILT-IN IS NOT A NAME (2026-12-03). This control used to require 'TypeError'
    // here, which is the over-correction: 3,488 deployed rows carried `refusal: "Error"`
    // as a named refusal. The class is still found — as the generic throw it is.
    ck('control: the recorded mainnet TypeError is NOT accepted as a refusal name',
       refusalName(MAINNET_TYPEERROR_STDERR) === 'unknown');
    const n8 = genericThrowClass(MAINNET_TYPEERROR_STDERR);
    ck('control: …it is found as the generic class it is', n8 === 'TypeError');
    ck('control: the detail is the message the runtime printed',
       refusalDetail(MAINNET_TYPEERROR_STDERR, n8)
         .includes("Cannot read properties of undefined (reading 'nonRevertibleAccumulatedData')"));

    // ── THE FALLBACK PATH, which is the one that actually lost the two transactions ──
    //
    // `refusalDetail` only falls back when the name is `unknown`, so a fixture whose name
    // IS classified never exercises it — the case above runs the anchored path and would
    // stay green with the old noise rule. The loss happened on the other path, so it has
    // to be driven with a refusal that is genuinely unnamed. The driver's own early-exit
    // diagnoses are lowercase and therefore unnamed by construction, which is exactly the
    // shape: a real message, no class, three lines of preamble in front of it.
    const UNNAMED_STDERR = [
      '(node:87500) ExperimentalWarning: WASI is an experimental feature and might change at any time',
      '(Use `node --trace-warnings ...` to show where the warning was created)',
      'replay: 0x2a1cd76f262f23a4bb7609f7cb1b5b4b967256c73da9c7bae6dc386003ba2d6e via https://aztec.drpc.org',
      'replay: no first-in-block transaction with a retained body above the finalized tip',
      '',
    ].join('\n');

    ck('control: a genuinely unnamed refusal is still reported as `unknown`',
       refusalName(UNNAMED_STDERR) === 'unknown');
    const dFall = refusalDetail(UNNAMED_STDERR, 'unknown');
    ck('control: the fallback reaches the diagnosis PAST the three-line preamble',
       dFall.includes('no first-in-block transaction with a retained body'));
    ck('control: and carries none of the preamble it had to step over',
       !dFall.includes('ExperimentalWarning') && !dFall.includes('trace-warnings')
         && !dFall.includes('via https://'));

    // MUTATION: the pre-fix NOISE rule over the same stderr. It must reproduce exactly the
    // useless shape the two lost transactions recorded — all preamble, no diagnosis —
    // which is what proves the three controls above are measuring the repair.
    const oldIsNoise = (l) =>
      l.trim().length === 0 || /^Node\.js v\d/.test(l.trim())
      || /^\s*at\s/.test(l) || /^[{}\s]*$/.test(l);
    const oldPicked = [];
    for (const l of UNNAMED_STDERR.split('\n').map((l) => l.trimEnd())) {
      if (oldPicked.length >= 3) break;
      if (!oldIsNoise(l)) oldPicked.push(l.trim());
    }
    const oldDetail = oldPicked.join(' ').slice(0, 400);
    bite('mutation: the old noise rule spends its whole budget on preamble and drops the diagnosis',
         oldDetail.includes('ExperimentalWarning')
           && !oldDetail.includes('no first-in-block transaction'));

    // A warning is not a refusal, and a source echo shaped like a message is not a name.
    ck('control: a bare Node warning line is not taken as a refusal name',
       refusalName('(node:1) ExperimentalWarning: WASI is experimental\n') === 'unknown');
    ck('twin: a source echo `Foo: bar,` is skipped and the real message below it wins',
       refusalName('    Foo: bar,\nAvmTrap: the trap fired\n') === 'AvmTrap');
  }

  // ── CASE 9 — A BLOCK IS COMPLETE OR IT IS NOT ──────────────────────────────────────
  //
  // The capture target is 2-3 COMPLETE blocks per network — blocks in which every
  // transaction the chain published has a reproduced replay — and not 2-3 transactions.
  // The two targets are satisfiable by different snapshots, and the difference is an
  // overclaim: a block page that lists three transactions and can step one of them.
  console.error('\ncase 9 — completeness is counted over the chain\'s list, not ours');
  {
    const snap = {
      blocks: [
        { number: 300, transactions: ['0xa'] },                 // 1/1 replayed  -> complete
        { number: 299, transactions: ['0xb', '0xc', '0xd'] },   // 3/3 replayed  -> complete
        { number: 298, transactions: ['0xe', '0xf', '0xg'] },   // 1/3 replayed  -> NOT
        { number: 297, transactions: [] },                      // empty         -> NOT
        { number: 296, transactions: ['0xh'] },                 // divergent     -> NOT
        { number: 295, transactions: ['0xi', '0xj'] },          // one not-first -> NOT
      ],
      transactions: [
        { txHash: '0xa', outcome: 'replayed' },
        { txHash: '0xb', outcome: 'replayed' },
        { txHash: '0xc', outcome: 'replayed' },
        { txHash: '0xd', outcome: 'replayed' },
        { txHash: '0xe', outcome: 'replayed' },
        { txHash: '0xf', outcome: 'refused' },
        { txHash: '0xg', outcome: 'pruned' },
        { txHash: '0xh', outcome: 'divergent' },
        { txHash: '0xi', outcome: 'replayed' },
        { txHash: '0xj', outcome: 'not-first-in-block' },
      ],
    };

    ck('control: exactly two blocks are complete', completeBlockCount(snap) === 2);
    ck('control: and they are named, newest first',
       JSON.stringify(completeBlockNumbers(snap)) === JSON.stringify([300, 299]));
    ck('control: a block with 1 of 3 replayed is NOT complete',
       !completeBlockNumbers(snap).includes(298));
    ck('control: an empty block is not a captured block',
       !completeBlockNumbers(snap).includes(297));
    ck('control: a divergent recording does not complete its block',
       !completeBlockNumbers(snap).includes(296));
    ck('control: a `not-first-in-block` sibling leaves its block incomplete',
       !completeBlockNumbers(snap).includes(295));

    // MUTATION: the target as a COUNT OF REPLAYS, over the same snapshot. It reports 6 —
    // enough to declare "3 blocks captured" twice over — while completeness reports 2.
    // That gap is the overclaim the bar exists to prevent, and it is why the stop
    // condition counts blocks.
    const replayCount = snap.transactions.filter((t) => t.outcome === 'replayed').length;
    bite('mutation: counting replays reports 6 where completeness reports 2',
         replayCount === 6 && completeBlockCount(snap) === 2);

    // A snapshot whose replays are spread one-per-block across half-covered blocks would
    // satisfy a replay count of 3 with ZERO complete blocks. The strongest form of the trap.
    const spread = {
      blocks: [
        { number: 10, transactions: ['0x1', '0x2'] },
        { number: 11, transactions: ['0x3', '0x4'] },
        { number: 12, transactions: ['0x5', '0x6'] },
      ],
      transactions: [
        { txHash: '0x1', outcome: 'replayed' }, { txHash: '0x2', outcome: 'pruned' },
        { txHash: '0x3', outcome: 'replayed' }, { txHash: '0x4', outcome: 'pruned' },
        { txHash: '0x5', outcome: 'replayed' }, { txHash: '0x6', outcome: 'pruned' },
      ],
    };
    bite('mutation: three replays across three half-covered blocks is ZERO complete blocks',
         spread.transactions.filter((t) => t.outcome === 'replayed').length === 3
           && completeBlockCount(spread) === 0);
  }

  // ── CASE 10 — "NOBODY LOOKED" IS NOT "WE LOOKED AND FOUND NOTHING" ─────────────────
  //
  // `artifacts` has THREE states and the rule used to have two. An array with entries is
  // "we looked, and here is what each contract answered"; an empty array is "we looked,
  // and the transaction executed no contract"; and NO ARRAY is "the runtime that produced
  // this report cannot resolve artifacts at all, so nobody looked". `?? []` folded the
  // third onto the second.
  //
  // This is not hypothetical. The eight transactions frozen into this repository on
  // 2026-09-01 were captured with runtime 86c36ad, which predates `artifacts`, so their
  // driver reports carry no such key. Under the old rule a capture would have written
  // `artifacts: []` beside them — a committed fixture asserting that a resolution had been
  // performed and had found no contract, for a transaction that executed one. Measured
  // afterwards against the same resolver, one of those eight (testnet 0x12525d6d…,
  // FeeJuice class 0x1f85d8b9…) RESOLVES, so the `[]` would have been false and not merely
  // imprecise.
  console.error('\ncase 10 — three states for `artifacts`, and `null` is one of them');
  {
    const resolvedEntry = {
      address: '0x0000000000000000000000000000000000000000000000000000000000000003',
      contractClassId: '0x1f85d8b901a87b3fa9b93a44ab569ca2f5eb62412dfd58c894fdfff218be11a4',
      resolved: true, origin: 'npm:@aztec/protocol-contracts@5.3.0-nightly.20260819 FeeJuice',
      corroboration: 'single-distributor', sourceFiles: 32, rejected: [],
    };
    const rejectedEntry = {
      address: '0x2a9a1d0e8f1974267536abefa565e7a7351f92ddbe95ec13c57c79b70664f7c8',
      contractClassId: '0x2b6749411979b61926b6f8836c3a1a28c39e9c0c3fb3322ed6e776f2f02cb6dc',
      resolved: false, candidatesConsidered: 1,
      rejected: [{ origin: 'npm:@aztec/protocol-contracts@5.0.0-rc.2 FeeJuice',
                   fault: 'artifact-hash-mismatch' }],
    };

    // (a) a report that looked and proved something copies the whole array through.
    const dLooked = decide({ code: 0, err: '',
      out: JSON.stringify({ ...reproducedReport, artifacts: [resolvedEntry, rejectedEntry] }) });
    ck('control: a populated resolution travels whole', Array.isArray(dLooked.artifacts)
       && dLooked.artifacts.length === 2);
    ck('control: and the REJECTION travels with it — a rejection with a reason is a result',
       dLooked.artifacts[1].resolved === false
         && dLooked.artifacts[1].rejected[0].fault === 'artifact-hash-mismatch');

    // (b) a report that looked and had nothing to look at stays the EMPTY ARRAY.
    const dEmpty = decide({ code: 0, err: '',
      out: JSON.stringify({ ...reproducedReport, artifacts: [] }) });
    ck('control: "we looked and the transaction executed no contract" stays `[]`',
       Array.isArray(dEmpty.artifacts) && dEmpty.artifacts.length === 0);

    // (c) a report from a runtime that cannot resolve at all is `null`, not `[]`.
    //     `reproducedReport` carries no `artifacts` key, which is the shape of every
    //     driver report the frozen captures were taken from.
    const dNever = decide({ code: 0, out: JSON.stringify(reproducedReport), err: '' });
    ck('control: an absent `artifacts` key becomes `null` — nobody looked',
       dNever.artifacts === null);
    ck('twin: an explicit `artifacts: null` is the same statement and stays null',
       decide({ code: 0, err: '',
                out: JSON.stringify({ ...reproducedReport, artifacts: null }) })
         .artifacts === null);

    // The three states are DISTINGUISHABLE, which is the whole claim. Asserted as one
    // proposition so it cannot pass by two of the three happening to agree.
    ck('control: the three states are three different values',
       dLooked.artifacts !== null && dEmpty.artifacts !== null
         && dNever.artifacts === null && dEmpty.artifacts.length !== dLooked.artifacts.length);

    // MUTATION: the pre-fix rule, over the SAME report. It must produce `[]` for the
    // never-looked case — indistinguishable from (b) — which is what proves (c) measures
    // the repair rather than agreeing with everything.
    const oldRule = (facts) => facts.artifacts ?? [];
    const oldNever = oldRule(reproducedReport);
    bite('mutation: `?? []` makes "nobody looked" identical to "looked, nothing to look at"',
         Array.isArray(oldNever) && oldNever.length === 0
           && JSON.stringify(oldNever) === JSON.stringify(dEmpty.artifacts));
    // And it must NOT bite on the populated case, or the mutation would be proving that
    // the old rule was broken everywhere rather than in exactly this one state.
    bite('mutation: …and only there — `?? []` is correct for a report that DID resolve',
         JSON.stringify(oldRule({ ...reproducedReport, artifacts: [resolvedEntry] }))
           === JSON.stringify([resolvedEntry]));
  }

  // ── CASE 11 — A RUNTIME THAT CANNOT RESOLVE IS REFUSED BEFORE IT CAPTURES ──────────
  //
  // The `--avm` lesson, applied to the failure that came after it. A bad `--avm` path
  // REFUSES: the run dies, the operator sees it, the transaction is lost but the reason is on
  // the screen. A runtime that predates artifact resolution does something worse — it replays
  // perfectly, reproduces the block's effects, writes a container that steps, and records
  // rung 3 with no `artifacts` key. Nothing looks wrong at any point. The eight transactions
  // frozen into this repository are that capture, and one of the eight contracts (FeeJuice at
  // 0x…03) resolves outright when asked with a runtime that can ask.
  //
  // A capture is unrepeatable, so this is REFUSED and not warned about, and the test is a
  // fixture-directory test rather than a mock because the rule is "does this file exist".
  console.error('\ncase 11 — a runtime with no resolver is refused before a watch starts');
  {
    const good = join(dir, 'runtime-good');
    const stale = join(dir, 'runtime-stale');
    await mkdir(join(good, 'replay', 'src'), { recursive: true });
    await writeFile(join(good, 'replay', 'src', 'artifact_resolution.ts'), '// present\n');
    // The stale runtime is a COMPLETE checkout apart from the one module — it has the replay
    // directory and the loader, exactly like 86c36ad. A test whose "stale" case was an empty
    // directory would pass against a rule that merely checked the runtime path existed.
    await mkdir(join(stale, 'replay', 'src'), { recursive: true });
    await writeFile(join(stale, 'replay', 'src', 'settled_transaction.ts'), '// replays fine\n');
    await mkdir(join(stale, 'node-host', 'src'), { recursive: true });
    await writeFile(join(stale, 'node-host', 'src', 'loader.ts'), '// loads fine\n');

    const okR = resolverPresence(good);
    ck('control: a runtime carrying artifact_resolution.ts is accepted', okR.ok === true);
    ck('control: and it names the path it looked at', okR.path.endsWith(RESOLVER_PATH));

    const badR = resolverPresence(stale);
    ck('control: a runtime WITHOUT it is refused', badR.ok === false);
    ck('control: and the refusal says the capture would look normal, not broken',
       /rung 3 with NO artifacts array/.test(badR.problem)
         && /replay and write containers exactly as normal/.test(badR.problem));
    ck('control: …and names the remedy and the commit that is this state',
       /86c36ad/.test(badR.problem) && /pull the runtime checkout/.test(badR.problem));

    // The preflight FAILS on it, which is the thing a watch consults. Driven with avm and
    // ct-writer paths that DO exist, so the only reason it can fail is the resolver.
    const pf = await preflightToolchain({
      nodeBin: process.execPath, runtime: stale, avm: ctPath, ctWriter: ctPath,
    });
    ck('control: preflightToolchain refuses that runtime', pf.ok === false);
    ck('control: …for the resolver, not for a missing wasm',
       pf.problems.length === 1 && /cannot resolve contract artifacts/.test(pf.problems[0]));

    // MUTATION: the pre-fix preflight over the SAME inputs — paths exist, so it had nothing to
    // object to and would have started the watch. That is the silent success this case closes.
    const oldPreflightWouldPass =
      existsSync(ctPath) && existsSync(ctPath) && existsSync(stale);
    bite('mutation: the old path-existence preflight passes the stale runtime and starts a watch',
         oldPreflightWouldPass === true && pf.ok === false);
    // And it must NOT refuse a good runtime, or the gate would be refusing everything.
    const pfGood = await preflightToolchain({
      nodeBin: process.execPath, runtime: good, avm: ctPath, ctWriter: ctPath,
    });
    bite('mutation: …and the same gate still ACCEPTS a runtime that can resolve',
         pfGood.ok === true);
  }

  // ── CASE 12 — A `--node` THAT CANNOT RUN THE DRIVER IS REFUSED, NOT NOTED ─────────
  //
  // Case 11 closed the runtime half of the preflight. This closes the interpreter half,
  // and it is closed because it was measured open: on 2026-09-09 a testnet watch was
  // started with node 20.20.1, whose binary has no `--experimental-wasm-exnref`. The
  // preflight's module probe spawns exactly `nodeBin --experimental-wasm-exnref -e …`;
  // node printed `bad option` to stderr, exited non-zero, and wrote nothing to stdout.
  // No `PREFLIGHT_` line appeared, and the "the probe itself could not run" arm returned
  // `ok: true` with a note. The watch started, caught five live transactions in its first
  // poll, and recorded every one of them `refused / unknown` in twelve milliseconds each.
  //
  // The distinction the fix rests on is not the wording of the error. It is that
  // `replayTransaction` spawns THE SAME BINARY WITH THE SAME FLAG, so a probe whose
  // interpreter refused to start has already measured every replay this watch will make.
  // A probe that STARTED and then could not import a module is the layout case that arm
  // was written for, and both directions are asserted here — a gate that refuses
  // everything is not a gate.
  //
  // ── THE INTERPRETERS ARE WRITTEN HERE, NOT NAMED ON THE SYSTEM ───────────────────
  //
  // This case used to drive `nodeBin: '/bin/false'` and `nodeBin: '/usr/bin/true'`, and
  // neither path exists on NixOS: `/usr/bin` holds only `env` and `/bin` only `sh`. So
  //
  //   * the POSITIVE arm — "an interpreter that runs but says nothing is a NOTE" —
  //     simply FAILED, because `/usr/bin/true` could not be spawned; and
  //   * the NEGATIVE arm PASSED FOR THE WRONG REASON. It asserts that a `--node` which
  //     exits non-zero on the driver flags is refused, and `/bin/false` was refused
  //     because it did not exist. The gate under test read `r.code !== 0`, which `run`
  //     also returns for a spawn failure, so the arm was satisfied by ENOENT and could
  //     never have distinguished the behaviour it names from an absent path.
  //
  // Two stub interpreters are written into this case's own temp directory instead: a
  // `#!/bin/sh` script that exits 1 and one that exits 0. `/bin/sh` is the one
  // interpreter POSIX guarantees, both stubs are REAL FILES that genuinely spawn, and
  // the exit status is the behaviour being tested rather than an accident of the host.
  //
  // The third input is an absent path, and it is what proves the negative arm is no
  // longer ENOENT-satisfiable: `preflightToolchain` refuses it too — a `--node` that
  // cannot be executed cannot replay — but with the SPAWN diagnosis and not the flag
  // one. Point the arm below at `absentNode` instead of `exitsOne` and its
  // `--experimental-wasm-exnref` assertion fails. That is the whole difference between
  // this gate and the one it replaces.
  console.error('\ncase 12 — a --node that cannot run the driver is refused before a watch starts');
  {
    const rt = join(dir, 'runtime-loaderful');
    await mkdir(join(rt, 'replay', 'src'), { recursive: true });
    await writeFile(join(rt, 'replay', 'src', 'artifact_resolution.ts'), '// present\n');
    // THE LOADER MUST EXIST or the preflight returns early on the layout note and never
    // reaches the probe — which is how a test of this arm can pass while testing nothing.
    await mkdir(join(rt, 'node-host', 'src'), { recursive: true });
    await writeFile(join(rt, 'node-host', 'src', 'loader.ts'), '// loads fine\n');

    const exitsOne = join(dir, 'stub-node-exits-1');
    const exitsZero = join(dir, 'stub-node-exits-0');
    const absentNode = join(dir, 'stub-node-that-does-not-exist');
    await writeFile(exitsOne, '#!/bin/sh\n# rejects its arguments the way node 20 rejects\n'
      + '# --experimental-wasm-exnref: says nothing on stdout and exits non-zero.\n'
      + 'echo "bad option: --experimental-wasm-exnref" >&2\nexit 1\n');
    await writeFile(exitsZero, '#!/bin/sh\n# runs, succeeds, and prints no PREFLIGHT_ line.\n'
      + 'exit 0\n');
    await chmod(exitsOne, 0o755);
    await chmod(exitsZero, 0o755);
    ck('the two stub interpreters EXIST, so neither arm below can be an ENOENT',
       existsSync(exitsOne) && existsSync(exitsZero) && !existsSync(absentNode));

    // An interpreter that rejects its arguments: exits non-zero, says something on
    // stderr, prints no PREFLIGHT_ line. The shape of node 20 meeting the exnref flag.
    const pfBadNode = await preflightToolchain({
      nodeBin: exitsOne, runtime: rt, avm: ctPath, ctWriter: ctPath,
    });
    ck('a --node that exits non-zero on the driver flags is REFUSED',
       pfBadNode.ok === false && pfBadNode.problems.length === 1);
    ck('…and the refusal names the flag and what the watch would do instead',
       /--experimental-wasm-exnref/.test(pfBadNode.problems[0])
         && /record each one as/.test(pfBadNode.problems[0]));
    ck('…and it names the binary it tried, so the remedy is a path and not a guess',
       pfBadNode.problems[0].includes(exitsOne));
    ck('…and it reports the EXIT STATUS it observed, which is only knowable because the '
       + 'interpreter ran', /exited 1 with/.test(pfBadNode.problems[0]));

    // MUTATION: the pre-fix arm over the same inputs returned ok:true with a note, which
    // is the silent success that burned five catches.
    bite('mutation: the old "never fatal" arm would have started this watch',
         pfBadNode.ok === false);

    // ── THE PROOF THAT THE ARM ABOVE IS NOT SATISFIABLE BY ENOENT ─────────────────
    //
    // The same call with a path that is not there. It is still a refusal, and it must
    // be: a `--node` that cannot be executed cannot replay. But it is refused as a
    // SPAWN failure, so the two assertions the arm above makes about the flag and the
    // exit status are both FALSE here — which is exactly what "the negative arm is
    // measuring the behaviour and not the path" means.
    const pfAbsentNode = await preflightToolchain({
      nodeBin: absentNode, runtime: rt, avm: ctPath, ctWriter: ctPath,
    });
    ck('a --node that does not exist is also refused, and says so in the path\'s own terms',
       pfAbsentNode.ok === false && pfAbsentNode.problems.length === 1
         && /could not be executed at all/.test(pfAbsentNode.problems[0])
         && /ENOENT/.test(pfAbsentNode.problems[0]));
    bite('mutation: pointing the negative arm at an ABSENT binary fails its flag and '
         + 'exit-status assertions — so the arm measures behaviour, not ENOENT',
         !/--experimental-wasm-exnref/.test(pfAbsentNode.problems[0])
           && !/exited 1 with/.test(pfAbsentNode.problems[0]));
    bite('mutation: …and the converse — the ran-and-refused arm never claims a spawn '
         + 'failure, so the two diagnoses cannot be swapped',
         !/could not be executed at all/.test(pfBadNode.problems[0]));

    // The other direction. An interpreter that RUNS and simply produces no PREFLIGHT_
    // line — a runtime whose loader this tool cannot import — stays a note, because a
    // layout it does not recognise is not a measurement that replay will fail.
    const pfQuietNode = await preflightToolchain({
      nodeBin: exitsZero, runtime: rt, avm: ctPath, ctWriter: ctPath,
    });
    ck('an interpreter that runs but says nothing is a NOTE, not a refusal',
       pfQuietNode.ok === true && pfQuietNode.problems.length === 0);
    ck('…and the note says the gate was not checked rather than claiming it passed',
       /module gate not pre-checked/.test(pfQuietNode.note ?? ''));
  }

  await rm(dir, { recursive: true, force: true });
  ck('the temp container was cleaned up', !existsSync(ctPath));

  // 98: 12 cases (7+1, 6+2, 5+1+2, 3+1, 3+1, 2, 7+1, 8+2, 6+2, 6+2, 7+2, 8+3) = 89, plus
  // 3 outcome-set, 5 invariant, 1 cleanup. Declared rather than derived, so adding a case
  // without updating this number is a failure — which is the whole point of counting.
  //
  // 93 before case 12's interpreter stubs, whose arm was 5+1. +5: the two stubs are
  // asserted to EXIST (an arm whose input is an ENOENT is the defect this replaces), the
  // flag refusal is asserted to report the exit status it observed, and the absent-binary
  // input is driven through the same call three ways — refused in the path's own terms,
  // NOT carrying the flag diagnosis, and the converse. The last two are what make the
  // negative arm unsatisfiable by ENOENT rather than merely differently-worded.
  // ── case 13 — the compact threshold reaches the driver, always ──────────────────
  //
  // CCP-6 made `ctfs-container.md` §1e's compact profile reachable from the production
  // driver; CCP-7 made this repository build a writer that has the lever at all. The
  // thing between them is one argv entry, and nothing asserted it.
  //
  // IT IS PASSED EVEN WHEN ZERO, which is the property worth a test. An option forwarded
  // only when someone asks for it is an option whose absence is discovered by the one
  // run that needs it — and that run is a re-record of a whole corpus. A driver too old
  // to know the flag must fail on the FIRST transaction, not write the corpus in the
  // wrong profile and report success.
  //
  // THE DRIVER IS A STUB THAT PRINTS ITS ARGV, for the reason case 12 writes its own
  // interpreters: the real one needs a node, a network and a wasm, and an arm that
  // cannot run is an arm that passes for the wrong reason. `nodeBin` here is a
  // `#!/bin/sh` script that writes `"$@"` to a file, so what is asserted is exactly the
  // argument vector `replayTransaction` built.
  console.error('\ncase 13 — --compact-threshold is forwarded to the driver, zero included');
  {
    const rt13 = join(dir, 'runtime-argv');
    await mkdir(rt13, { recursive: true });
    const argvFile = join(dir, 'argv.txt');
    const stubNode = join(dir, 'stub-node-prints-argv');
    await writeFile(stubNode,
      '#!/bin/sh\n# Writes its argument vector, one per line, and succeeds.\n'
      + `for a in "$@"; do echo "$a"; done > ${argvFile}\nexit 0\n`);
    await chmod(stubNode, 0o755);
    ck('the argv stub EXISTS, so neither arm below can be an ENOENT',
       existsSync(stubNode));

    const drive = async (opts) => {
      await replayTransaction({
        nodeBin: stubNode, runtime: rt13, url: 'http://unused', txHash: '0xdead',
        ctPath: join(dir, 'unwritten.ct'), ctRelative: 'ct/0xdead.ct',
        sourcesPath: join(dir, 'unwritten.json'), sourcesRelative: 'sources/0xdead.json',
        avm: stubNode, ctWriter: stubNode, metaDatV7: CONV, ...opts,
      });
      return (await readFile(argvFile, 'utf8')).split('\n');
    };

    const dflt = await drive({});
    ck('the flag is present with NO threshold given', dflt.includes('--compact-threshold'));
    ck('…and its value is 0, which §1e reads as never compact',
       dflt[dflt.indexOf('--compact-threshold') + 1] === '0');

    const asked = await drive({ compactThreshold: 100000 });
    ck('a caller-supplied threshold arrives verbatim',
       asked[asked.indexOf('--compact-threshold') + 1] === '100000');

    // MUTATION: forwarding it only when non-zero is the shape this case refuses. The
    // default run would then carry no flag at all, and an old driver would be found by
    // the re-record rather than by this arm.
    bite('mutation: a conditional forward would drop the flag from the default run',
         dflt.includes('--compact-threshold'));

    // AND THE REST OF THE VECTOR IS UNCHANGED, so this case cannot pass by having
    // rewritten the invocation. The driver path and `--json` are the two ends of it.
    ck('the driver is still the one the runtime ships',
       dflt.includes('replay/tools/replay_settled_transaction.mjs'));
    ck('…and the vector still ends in --json', dflt.filter((x) => x).at(-1) === '--json');
  }

  // 98 before case 13. +7: the stub exists, the flag is present by default, its default
  // value is 0, a supplied value arrives verbatim, the conditional-forward mutation is
  // refused, and the two controls that the rest of the vector did not move.
  // 109 before the crash guard's arms. +3: its line is `runtime-crashed`, its evidence
  // is the signal, and its reason says the driver died.
  // 112 before the L1->L2 refusal's arms. +4: its member, its evidence, the index in its
  // reason, and a reason that is not the generic one.
  // ── case 14: `Error: boom` is not a named refusal (docs/chains/aztec/README.md) ─────
  {
    const boom = decideOutcome({ code: 1, out: '', err: 'Error: boom\n    at x (y.js:1:1)\n' },
                               'ct/e.ct', false, 0);
    ck('a bare `Error: boom` is `runtime-threw-unnamed`, not `runtime-refused`',
       boom.refusalReason === 'runtime-threw-unnamed' && boom.refusal === 'Error');
    ck('…and its reason does not claim the runtime refused by name',
       !/refused with Error/.test(boom.reason));
    const mixed = decideOutcome({ code: 1, out: '',
      err: 'Error: wrapper\nSettlingBlockUnavailable: block 7 not served\n' }, 'ct/f.ct', false, 0);
    ck('a domain class beside a generic one still wins', mixed.refusalReason === 'prestate-unavailable');
    const sig = decideOutcome({ code: null, signal: 'SIGSEGV', out: '', err: 'Error: boom\n' },
                              'ct/g.ct', false, 0);
    ck('a signalled run that printed `Error:` is still a crash', sig.refusalReason === 'runtime-crashed');
    // MUTATION: the old shape rule, with no built-in exclusion, names `Error`.
    bite('mutation: the unrestricted shape rule accepts `Error` as a name',
         /^\s*([A-Z][A-Za-z0-9_]{2,}):\s+\S/.exec('Error: boom')?.[1] === 'Error');
  }

  // ── case 15: THE TIME BUDGET, decided and enforced ─────────────────────────────────
  //
  // A replay is bounded in rounds by the runtime and, until this case, in nothing else: one
  // slow transaction held the serial follower for as long as it ran. The budget has two
  // layers and both are driven here. The runtime stops itself by name (rule 2d), and
  // `run` stops the driver's whole PROCESS GROUP at budget + grace (rule 0a). Whichever
  // fires, the row is `runtime-budget-exceeded` (repairable), never a trace and never a
  // crash. The process arms use real processes, `/bin/sh` and `sleep`, because what is
  // asserted is that nothing the driver started outlives the stop, and only a real
  // grandchild can show that.
  console.error('\ncase 15 — the time budget: decided, and enforced on the whole process group');
  {
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    // How Node prints an uncaught throw: the `Name: message` line, then the stack.
    const nodeThrow = (name, msg) => `${name}: ${msg}\n    at replay (driver.mjs:1:1)\n`;
    const settle = () => new Promise((r) => setTimeout(r, 300));

    // 15a. DECIDED: our hard stop is the budget member, even though the driver died by a
    //      signal, and even when what it left behind looks like a report and a container.
    const killed = decideOutcome({ code: null, signal: 'SIGTERM', out: '', err: 'round 7\n',
                                   timedOut: true, timeoutMs: 1_320_000 }, 'ct/t.ct', false, 0);
    ck('a run stopped by the hard stop is `runtime-budget-exceeded`, not `runtime-crashed`',
       killed.refusalReason === 'runtime-budget-exceeded' && killed.refusal === 'ReplayBudgetExceeded');
    ck('…its reason states the time and that a later pass may trace it',
       /not replayed within the time budget/.test(killed.reason) && /1320 s/.test(killed.reason)
       && /larger budget/.test(killed.reason));
    const halfWritten = decideOutcome({ code: null, signal: 'SIGKILL', timedOut: true,
                                        timeoutMs: 1_320_000, out: JSON.stringify(reproducedReport),
                                        err: '' }, 'ct/h.ct', true, 4096);
    ck('a stopped run is refused even with a report that parses and a container on disk',
       halfWritten.replayed === false && halfWritten.refusalReason === 'runtime-budget-exceeded');
    // MUTATION: without rule 0a the same input is read by rule 1 as a REPRODUCED TRACE.
    bite('mutation: dropping rule 0a would publish the stopped run as a trace',
         decideOutcome({ ...{ code: null, signal: 'SIGKILL', out: JSON.stringify(reproducedReport),
                              err: '' } }, 'ct/h.ct', true, 4096).replayed === true);
    // The runtime's own refusal, with its message verbatim (aztec-avm-runtime
    // `ReplayBudgetExceeded`, `replay/src/historical_state.ts`).
    const named = decideOutcome({ code: 1, out: '', err: nodeThrow('ReplayBudgetExceeded',
      '0xabc was not replayed within the time budget: 1204 s elapsed of 1200 s after 19 '
      + 'hydration round(s), noticed after the simulation of round 20 (1150 s of CPU). No '
      + 'outcome is reported from a run that was stopped.') }, 'ct/n.ct', false, 0);
    ck('the runtime\'s `ReplayBudgetExceeded` is `runtime-budget-exceeded`, its class kept',
       named.refusalReason === 'runtime-budget-exceeded' && named.refusal === 'ReplayBudgetExceeded');
    ck('…and its reason carries the runtime\'s figures',
       /1204 s of a 1200 s budget, after 19 hydration round/.test(named.reason));
    const overflow = decideOutcome({ code: null, signal: 'SIGTERM', out: '{"verdict":', err: '',
                                     outTruncated: true }, 'ct/o.ct', true, 10);
    ck('a report over the stdout cap is `runtime-crashed`, never decided from its prefix',
       overflow.replayed === false && overflow.refusalReason === 'runtime-crashed');
    ck('the member is REPAIRABLE on the follower side: a re-decided set may retry it',
       REDECIDABLE.follower.includes('runtime-budget-exceeded'));

    // 15b. THE FLAG: the default and its measurement, and what is refused.
    ck('the default budget is 1200 s (the slowest measured converging replay took 902 s)',
       DEFAULT_REPLAY_BUDGET_S === 1200 && parseReplayBudgetS('') === 1200
       && parseReplayBudgetS(undefined) === 1200 && DEFAULT_REPLAY_BUDGET_S >= 902);
    ck('a budget that is not a positive whole number is refused',
       ['0', '-1', '1.5', 'abc', ' 60', '1e3'].every((b) => {
         try { parseReplayBudgetS(b); return false; } catch (e) { return e instanceof RangeError; }
       }) && parseReplayBudgetS('300') === 300);

    // 15c. ENFORCED ON THE WHOLE GROUP. The child starts a grandchild that IGNORES SIGTERM
    //      (an ignored signal is inherited across exec), prints its pid and waits. Only the
    //      SIGKILL to the group can stop the grandchild.
    const t0 = Date.now();
    const stopped = await run('/bin/sh', ['-c', 'trap "" TERM; sleep 300 & echo $!; wait'], dir,
                              { timeoutMs: 400, termToKillMs: 300 });
    const grandchild = Number(stopped.out.trim());
    await settle();
    ck('a run past its timeout is stopped and says so', stopped.timedOut === true
       && Date.now() - t0 < 10_000);
    ck('…and the grandchild it started, which ignores SIGTERM, did not outlive it',
       Number.isInteger(grandchild) && grandchild > 1 && !alive(grandchild));
    // CONTROL: a child that finishes in time is not marked, and its output is whole.
    const quick = await run('/bin/sh', ['-c', 'echo report; echo said >&2'], dir, { timeoutMs: 30_000 });
    ck('control: a run that finishes in time is not marked stopped, and its output is whole',
       quick.timedOut === false && quick.code === 0 && quick.out === 'report\n'
       && quick.err === 'said\n');
    // A DRIVER THAT EXITS LEAVING A GRANDCHILD ON ITS STDOUT: `close` would wait for the
    // grandchild, and a finished replay would be filed as out of time. The group is killed on
    // exit, so the run ends promptly, unmarked.
    const t1 = Date.now();
    const leftover = await run('/bin/sh', ['-c', 'sleep 300 & echo $!'], dir, { timeoutMs: 30_000 });
    const orphan = Number(leftover.out.trim());
    await settle();
    ck('a driver that exits leaving a grandchild on its stdout ends promptly, not timed out',
       leftover.timedOut === false && Date.now() - t1 < 10_000);
    ck('…and the grandchild it left is gone', Number.isInteger(orphan) && !alive(orphan));

    // 15d. THE OUTPUT CAPS. Unbounded buffering is the same class of defect as an unbounded
    //      run, so both streams are capped whether or not a timeout is given.
    const big = await run('/bin/sh', ['-c', 'head -c 3000000 /dev/zero; sleep 300'], dir,
                          { maxStdoutBytes: 1_000_000, termToKillMs: 300, timeoutMs: 20_000 });
    ck('stdout past its cap stops the run and is marked, keeping no more than the cap',
       big.outTruncated === true && big.timedOut === false && big.out.length <= 1_000_000);
    const noisy = await run('/bin/sh', ['-c', 'head -c 3000000 /dev/zero | tr "\\0" x >&2; '
                            + 'echo >&2; echo "ReplayBudgetExceeded: the last line" >&2'], dir,
                            { maxStderrBytes: 1_000_000 });
    ck('stderr keeps its TAIL under the cap, so the refusal line printed last survives',
       noisy.err.trimEnd().endsWith('ReplayBudgetExceeded: the last line')
       && noisy.errDroppedBytes > 0 && noisy.err.length <= 1_000_200
       && /^\[run\(\): the first [0-9]+ byte\(s\) of stderr were dropped/.test(noisy.err));

    // 15e. THE BUDGET IS FORWARDED, and the hard stop is wired to it. The stub driver writes
    //      its argv and then sleeps past a 1 s budget with no grace.
    const rt15 = join(dir, 'runtime-budget');
    await mkdir(rt15, { recursive: true });
    const argv15 = join(dir, 'argv15.txt');
    const slowNode = join(dir, 'stub-node-sleeps');
    await writeFile(slowNode, '#!/bin/sh\n'
      + `for a in "$@"; do echo "$a"; done > ${argv15}\nsleep 300 & wait\n`);
    await chmod(slowNode, 0o755);
    const t2 = Date.now();
    const slow = await replayTransaction({
      nodeBin: slowNode, runtime: rt15, url: 'http://unused', txHash: '0xbeef',
      ctPath: join(dir, 'unwritten15.ct'), ctRelative: 'ct/0xbeef.ct',
      avm: slowNode, ctWriter: slowNode, budgetS: 1, killGraceS: 0, metaDatV7: CONV,
    });
    const sent = (await readFile(argv15, 'utf8')).split('\n');
    ck('the budget is forwarded as --budget-s', sent[sent.indexOf('--budget-s') + 1] === '1');
    ck('…and a driver that never stops itself is stopped at budget + grace and filed for time',
       slow.refusalReason === 'runtime-budget-exceeded' && Date.now() - t2 < 20_000);
    const dfltArgv = sent; // the default is checked by value below, not by a second slow run
    void dfltArgv;
    ck('the default budget sent with no budget given is DEFAULT_REPLAY_BUDGET_S',
       (await (async () => {
         const quickNode = join(dir, 'stub-node-quick');
         await writeFile(quickNode, `#!/bin/sh\nfor a in "$@"; do echo "$a"; done > ${argv15}\nexit 0\n`);
         await chmod(quickNode, 0o755);
         await replayTransaction({ nodeBin: quickNode, runtime: rt15, url: 'http://unused',
           txHash: '0xbeef', ctPath: join(dir, 'unwritten15b.ct'), avm: quickNode, ctWriter: quickNode, metaDatV7: CONV });
         const a = (await readFile(argv15, 'utf8')).split('\n');
         return a[a.indexOf('--budget-s') + 1] === String(DEFAULT_REPLAY_BUDGET_S);
       })()) && REPLAY_KILL_GRACE_S === 120);
  }

  // ── case 16: A BAD ARGUMENT IS REFUSED WITH ITS SENTENCE, NOT A ReferenceError ───────────
  //
  // `follow-chain.mjs` declared `const die` BELOW the argument parsing that calls it, and
  // `ingest-range.mjs` never declared `die` at all, so a bad `--compact-threshold` died with
  // "Cannot access 'die' before initialization" / "die is not defined" instead of the sentence
  // naming the flag. Both now declare `die` as a hoisted function. The tools are run for real,
  // with nothing but the bad argument: the refusal comes before any network or file access.
  console.error('\ncase 16 — a bad argument is refused with its sentence, not a ReferenceError');
  {
    const chainDir = dirname(fileURLToPath(import.meta.url));
    const runTool = (file, args) => spawnSync(process.execPath, [join(chainDir, file), ...args],
      { encoding: 'utf8', timeout: 60_000, cwd: chainDir, env: { ...process.env, CT_META_DAT_V7: '' } });
    for (const tool of ['follow-chain', 'ingest-range']) {
      for (const [flag, value] of [['--compact-threshold', 'abc'], ['--replay-budget-s', '0']]) {
        const r = runTool(`${tool}.mjs`, [flag, value]);
        ck(`${tool} ${flag} ${value}: exit 2 with its own sentence, no ReferenceError`,
           r.status === 2 && r.stderr.startsWith(`${tool}: ${flag} must be`)
           && !/ReferenceError/.test(r.stderr));
      }
    }
    // MUTATION: the old declaration, restored in a copy beside the original (so its relative
    // imports resolve), dies with the ReferenceError this case exists to keep out.
    const src = await readFile(join(chainDir, 'follow-chain.mjs'), 'utf8');
    const hoisted = "function die(m) { console.error(`follow-chain: ${m}`); process.exit(2); }";
    const copy = join(chainDir, `.follow-chain-tdz-${process.pid}.mjs`);
    try {
      await writeFile(copy, src.replace(hoisted,
        "const die = (m) => { console.error(`follow-chain: ${m}`); process.exit(2); };"));
      const old = runTool(`.follow-chain-tdz-${process.pid}.mjs`, ['--compact-threshold', 'abc']);
      bite('mutation: `const die` below its first caller dies with a ReferenceError',
           src.includes(hoisted) && /ReferenceError: Cannot access 'die' before initialization/.test(old.stderr));
    } finally {
      await rm(copy, { force: true });
    }
  }

  // ── case 17: THE PARENT'S DEATH TAKES ITS DRIVERS WITH IT ───────────────────────────────
  //
  // `run` puts each driver in its own process group so a stop reaches everything it started;
  // the price is that a signal to THIS process no longer reaches them. So `run` kills every
  // live group when its process is told to stop or dies. Driven with REAL signals: a parent
  // Node process runs a driver through `run`, the driver leaves a sleeping grandchild that
  // writes its pid, and the parent is then sent SIGTERM, sent SIGINT, or crashes.
  console.error('\ncase 17 — the parent\'s SIGTERM, SIGINT or crash kills its drivers\' groups');
  {
    const chainDir = dirname(fileURLToPath(import.meta.url));
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const waitFor = async (pred, ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (await pred()) return true; await new Promise((r) => setTimeout(r, 50)); }
      return false;
    };
    const parentRun = async (lib, how) => {
      const pidFile = join(dir, `gc-${how}-${Date.now()}.pid`);
      const script = join(dir, `parent-${how}-${Date.now()}.mjs`);
      await writeFile(script,
        `import { run } from ${JSON.stringify(lib)};\n`
        + (how === 'crash'
          ? `setTimeout(() => { throw new Error('the parent crashed'); }, 400);\n` : '')
        + `await run('/bin/sh', ['-c', 'sleep 300 & echo $! > ${pidFile}; wait'], ${JSON.stringify(dir)});\n`);
      const { spawn } = await import('node:child_process');
      const parent = spawn(process.execPath, [script], { stdio: ['ignore', 'ignore', 'pipe'] });
      const exited = new Promise((r) => parent.on('exit', (code, signal) => r({ code, signal })));
      await waitFor(async () => existsSync(pidFile) && (await readFile(pidFile, 'utf8')).trim() !== '', 10_000);
      const gc = Number((await readFile(pidFile, 'utf8')).trim());
      if (how !== 'crash') parent.kill(how);
      const end = await exited;
      const gone = await waitFor(() => !alive(gc), 3_000);
      return { gc, end, gone };
    };
    const lib = join(chainDir, 'lib', 'replay.mjs');
    for (const sig of ['SIGTERM', 'SIGINT']) {
      const r = await parentRun(lib, sig);
      ck(`${sig} to the parent: the driver's grandchild is killed, and the parent ends by ${sig}`,
         Number.isInteger(r.gc) && r.gone && r.end.signal === sig);
    }
    const crashed = await parentRun(lib, 'crash');
    ck('a parent that CRASHES (uncaught exception) still kills the driver\'s grandchild',
       Number.isInteger(crashed.gc) && crashed.gone && crashed.end.code === 1);
    // MUTATION: the handlers disabled, in a copy beside the original so its imports resolve.
    const src = await readFile(lib, 'utf8');
    const install = '  if (parentHandlersInstalled) return;\n';
    const mutLib = join(chainDir, 'lib', `.replay-nohandlers-${process.pid}.mjs`);
    try {
      await writeFile(mutLib, src.replace(install, '  return;\n'));
      const r = await parentRun(mutLib, 'SIGTERM');
      bite('mutation: without the handlers the grandchild OUTLIVES its SIGTERMed parent',
           src.includes(install) && Number.isInteger(r.gc) && !r.gone);
      if (Number.isInteger(r.gc) && alive(r.gc)) process.kill(r.gc, 'SIGKILL');
    } finally {
      await rm(mutLib, { force: true });
    }
  }

  // ── case 18: A BLOCK'S REPLAYS SHARE ONE BUDGET ─────────────────────────────────────────
  //
  // Each replay is bounded by its own budget, and a block's transactions are replayed one after
  // another, so N slow transactions held the pipeline for N x (budget + grace). `BlockBudgets`
  // gives each replay its own budget or what is left of its block's, whichever is less, and none
  // once the block's is spent; the transaction is then filed `runtime-budget-exceeded`, without
  // a replay, and is selectable for re-decision like any other over-budget row.
  console.error('\ncase 18 — a block\'s replays share one budget');
  {
    const b = new BlockBudgets(3000);
    ck('a fresh block gives a replay its full own budget', b.budgetFor(7, 1200) === 1200);
    b.spend(7, 1_000_000); b.spend(7, 1_000_000);
    ck('…then only what is left of the block\'s (3000 s - 2000 s spent = 1000 s)',
       b.budgetFor(7, 1200) === 1000);
    b.spend(7, 999_500);
    ck('…and none once less than a second is left', b.budgetFor(7, 1200) === 0);
    ck('…while another block is untouched by it', b.budgetFor(8, 1200) === 1200);
    const row = blockBudgetSpent(7, 3000);
    ck('a transaction whose block\'s budget is spent is `runtime-budget-exceeded`, not replayed, '
       + 'and says which block\'s budget ran out',
       row.replayed === false && row.outcome === 'refused'
       && row.refusalReason === 'runtime-budget-exceeded' && /block 7's budget of 3000 s/.test(row.reason));
    ck('the default block budget is 3600 s, and a bad value is refused',
       DEFAULT_BLOCK_BUDGET_S === 3600 && parseBlockBudgetS('') === 3600
       && ['0', 'x', '1.5'].every((v) => { try { parseBlockBudgetS(v); return false; } catch { return true; } }));
    // WIRED, in both producers: the replay is given the block's share, and its time is spent.
    const chainDir = dirname(fileURLToPath(import.meta.url));
    const fc = await readFile(join(chainDir, 'follow-chain.mjs'), 'utf8');
    const ir = await readFile(join(chainDir, 'ingest-range.mjs'), 'utf8');
    ck('the follower and ingest-range give each replay its block\'s share and spend its time',
       /blockBudgets\.budgetFor\(c\.blockNumber, replayBudgetS\)/.test(fc) && /budgetS: txBudgetS/.test(fc)
       && /blockBudgets\.spend\(c\.blockNumber/.test(fc) && /blockBudgetSpent\(c\.blockNumber/.test(fc)
       && /ctx\.blocks\.budgetFor\(t\.blockNumber, replayBudgetS\)/.test(ir) && /budgetS: txBudgetS/.test(ir)
       && /ctx\.blocks\.spend\(t\.blockNumber/.test(ir) && /blockBudgetSpent\(t\.blockNumber/.test(ir));
    // THE SPEND COMES BEFORE ANY EARLY EXIT THAT FOLLOWS THE REPLAY. A replay discarded for a
    // cross-check disagreement (`cross-check-stop`) still ran, so its time must count against its
    // block; spent after the exit, it would not. Asserted on the follower's own text, with
    // the mutation that swaps the two.
    const spendFirst = (text) => {
      const spend = text.indexOf('blockBudgets.spend(c.blockNumber');
      // The discard AFTER the replay, named by its own consequence (the loop head logs the same
      // event before a replay, which is not the one in question).
      const stop = text.indexOf('the replay in flight is discarded');
      return spend !== -1 && stop !== -1 && spend < stop;
    };
    ck('the follower spends a replay\'s time on its block BEFORE the cross-check may discard the replay',
       spendFirst(fc));
    const spendLine = fc.split('\n').find((l) => l.includes('blockBudgets.spend(c.blockNumber')) + '\n';
    const without = fc.replace(spendLine, '');
    // The discard ends the candidate's turn with `return` since the follower's tick is bounded
    // (lib/follower-tick.mjs runs each candidate as a call); it was a loop `continue` before.
    const after = without.indexOf('        return;\n      }\n', without.indexOf('the replay in flight is discarded'))
      + '        return;\n      }\n'.length;
    const swapped = without.slice(0, after) + spendLine + without.slice(after);
    bite('mutation: the spend moved after the cross-check discard fails that check',
         swapped !== fc && !spendFirst(swapped));
    // MUTATION: a tracker that ignores what the block has spent hands out full budgets forever.
    const ignoring = new (class extends BlockBudgets { budgetFor(_b, perTxS) { return perTxS; } })(3000);
    ignoring.spend(7, 5_000_000);
    bite('mutation: ignoring the block\'s spent time gives a spent block a full budget again',
         ignoring.budgetFor(7, 1200) === 1200 && b.budgetFor(7, 1200) === 0);
  }

  // 116 before case 14. +1: the TypeError control split in two. +5: case 14.
  // 122 before case 15. +20: the time budget (decided 8 incl. 1 mutation, the flag 2, the
  // process group 5, the caps 2, forwarding and the hard stop 3).
  // 142 before case 16. +5: four bad-argument runs and the mutation that restores the TDZ.
  // 147 before case 17. +4: SIGTERM, SIGINT and a crash of the parent, and the mutation.
  // 151 before case 18. +8: the block budget's tracker (4), its row, its flag, the wiring in
  // both producers, and the mutation. +2: the spend precedes the cross-check discard, and its
  // mutation.
  // 161 before case 19. +5: the trace-schema label is the container header's version. +1: the
  // data publish path merges the registry.
  {
    const d = await mkdtemp(join(tmpdir(), 'ctfs-label-'));
    const v6 = join(d, 'v6.ct'), v4 = join(d, 'v4.ct');
    await writeFile(v6, Buffer.from([0xc0, 0xde, 0x72, 0xac, 0, 6, 0, 0]));
    await writeFile(v4, Buffer.from([0xc0, 0xde, 0x72, 0xac, 0, 4, 0, 0]));
    ck('label: a CTFS v6 container under ctfs/v6 passes', containerLabelProblem(v6, 'ctfs/v6') === '');
    const why = containerLabelProblem(v4, 'ctfs/v6');
    ck('label: a CTFS v4 container under ctfs/v6 is refused, naming both', /v4 container/.test(why) && /ctfs\/v6/.test(why));
    ck('label: the Aztec producer labels its traces ctfs/v6, the version its containers are',
       RECORDER.traceSchema === 'ctfs/v6');
    // ONE SOURCE: the committed Aztec fixtures (what a whole-site publish writes into the
    // registry) and the live producer must state the same schema; they had drifted to v6/v4.
    const fx = JSON.parse(_rfs(new URL('../../client/fixtures/chain/aztec/snapshot.json', import.meta.url), 'utf8'));
    ck('label: the committed Aztec fixture states the producer\'s schema', fx.provenance.recorder.traceSchema === RECORDER.traceSchema);
    // MUTATION: a check that compared nothing would pass the v4 container too
    const vacuous = (f, l) => '';
    bite('mutation: a check that never refuses passes the v4 container', vacuous(v4, 'ctfs/v6') === '' && why !== '');
    await rm(d, { recursive: true, force: true });
  }
  {
    // (c) the data publish path MERGES the registry row: without it the registry rides along
    // as a skip-if-present object and never moves after its first write.
    const src = _rfs(new URL('./ingest-range.mjs', import.meta.url), 'utf8');
    ck('the data publish path (ingest-range) publishes with --merge-registry',
       /const pargs = \[[^\]]*'--merge-registry'\]/.test(src));
  }
  {
    // THE EXECUTED CLASS OF AN ADDRESS (lib/executed-class.mjs, Source-Resolution §4.4): the row's
    // own block-pinned record, else a query pinned to the row's block, else a named refusal. Never
    // an unpinned query, whose answer for an upgraded contract is its LATER class.
    const { executedClassIdFor, classAnswerIsTheClass, EXECUTED_CLASS_UNKNOWN } = await import('./lib/executed-class.mjs');
    const A3 = '0x' + '0'.repeat(63) + '3';
    const OLD = '0x1f85d8b901a87b3fa9b93a44ab569ca2f5eb62412dfd58c894fdfff218be11a4';
    const NEW = '0x1fa4d16b00000000000000000000000000000000000000000000000000000000';
    const asked = [];
    const node = (answer) => async (address, block) => { asked.push([address, block]); return answer(block); };
    const row = (ref) => ({ blockNumber: 63670, contractReferenceBlock: ref,
      artifacts: [{ address: A3, contractClassId: OLD, resolved: true }] });
    asked.length = 0;
    const own = await executedClassIdFor(row(63670), A3, node(() => ({ currentContractClassId: NEW })));
    ck('the row\'s own record pinned to its block is the executed class, and the node is not asked',
       own.classId === OLD && own.from === 'capture' && asked.length === 0);
    asked.length = 0;
    const latest = await executedClassIdFor(row('latest'), A3,
      node((block) => ({ currentContractClassId: block === 63670 ? OLD : NEW })));
    ck('a record resolved as of \'latest\' is not used: the node is asked AT THE ROW\'S BLOCK, never unpinned',
       latest.classId === OLD && latest.from === 'node-at-block'
       && asked.length === 1 && asked[0][1] === 63670);
    const pruned = await executedClassIdFor(row('latest'), A3, async () => { throw new Error('block 63670 not found'); });
    ck('a node that no longer holds the block REFUSES the class as executed-class-unknown, naming the block',
       pruned.refused === EXECUTED_CLASS_UNKNOWN && /63670/.test(pruned.detail));
    ck('a getContractClass answer naming another class is refused; the asked one is accepted',
       !classAnswerIsTheClass({ id: NEW }, OLD) && classAnswerIsTheClass({ id: OLD.toUpperCase().replace('0X', '0x') }, OLD)
       && !classAnswerIsTheClass(null, OLD));
    ck('a class answer registered AFTER the row\'s block is refused; at or before it, accepted',
       !classAnswerIsTheClass({ id: OLD, l2BlockNumber: 63671 }, OLD, 63670)
       && classAnswerIsTheClass({ id: OLD, l2BlockNumber: 63670 }, OLD, 63670)
       && classAnswerIsTheClass({ id: OLD, l2BlockNumber: 0 }, OLD, 63670));
    // MUTATION: drop the block-pin condition, and the 'latest' record would be taken as executed.
    const src = _rfs(new URL('./lib/executed-class.mjs', import.meta.url), 'utf8');
    const needle = '\n    && row.contractReferenceBlock === block;';
    const md = await mkdtemp(join(tmpdir(), 'execclass-'));
    const mp = join(md, 'executed-class.mjs');
    await writeFile(mp, src.replace(needle, ';'));
    const mutant = await import(new URL(`file://${mp}`).href);
    const mres = await mutant.executedClassIdFor({ ...row('latest'), artifacts: [{ address: A3, contractClassId: NEW }] }, A3,
      node(() => ({ currentContractClassId: OLD })));
    bite('mutation: without the block-pin condition a \'latest\' record is taken as the executed class',
       src.split(needle).length === 2 && mres.classId === NEW && mres.from === 'capture');
    // THE BINDING RULE (Source-Resolution §4.4): a row whose executed classes are not
    // recorded binds nothing at source level, whatever its entries claim.
    const { executedClassDoubt, EXECUTED_CLASS_UNPINNED: UNPINNED } = await import('./lib/executed-class.mjs');
    const entry = (from) => ({ address: A3, contractClassId: OLD, executedClassFrom: from });
    const bare = { blockNumber: 63670, contractReferenceBlock: 63670 };
    ck('a pinned row (its own record, or none and block-pinned entries) binds; a flagged row, an unpinned '
       + 'record, an empty record and an entry naming no accepted source each refuse as executed-class-unpinned',
       executedClassDoubt(row(63670), [entry('capture')]) === null
       && executedClassDoubt(bare, [entry('node-at-block')]) === null
       && executedClassDoubt({ ...row(63670), executedClassUnpinned: true }, [entry('capture')]) === UNPINNED
       && executedClassDoubt(row('latest'), [entry('node-at-block')]) === UNPINNED
       && executedClassDoubt({ ...row(63670), artifacts: [] }, []) === UNPINNED
       && executedClassDoubt(bare, [entry(undefined)]) === UNPINNED
       && executedClassDoubt(bare, [entry('node-latest')]) === UNPINNED);
    ck('missing is doubt: a record without contractReferenceBlock, a row with neither a record nor an entry, '
       + 'and positions offered beside no entry each refuse; a row with no record binds on pinned entries',
       executedClassDoubt({ blockNumber: 63670, artifacts: [{ address: A3, contractClassId: OLD }] },
                          [entry('capture')]) === UNPINNED
       && executedClassDoubt({ blockNumber: 63670 }, []) === UNPINNED
       && executedClassDoubt(row(63670), [], true) === UNPINNED
       && executedClassDoubt(row(63670), [], false) === null
       && executedClassDoubt({ blockNumber: 63670 }, [entry('node-at-block')]) === null);
    const contradicting = { address: A3, contractClassId: NEW, executedClassFrom: 'node-at-block' };
    ck('over a pinned record an entry needs no source of its own when it repeats the record, and '
       + 'refuses when it names another class for the address, whatever source it states',
       executedClassDoubt(row(63670), [entry(undefined)]) === null
       && executedClassDoubt(row(63670), [contradicting]) === UNPINNED
       && executedClassDoubt(row(63670), [{ ...entry('capture'), address: `0x${'9'.repeat(64)}` }]) === UNPINNED);
    const aneedle = '    return list.every(agrees) ? null : EXECUTED_CLASS_UNPINNED;\n';
    const ap = join(md, 'executed-class-agree.mjs');
    await writeFile(ap, src.replace(aneedle, '    return null;\n'));
    const amutant = await import(new URL(`file://${ap}`).href);
    bite('mutation: without the agreement check an entry contradicting the pinned record binds',
       src.split(aneedle).length === 2 && amutant.executedClassDoubt(row(63670), [contradicting]) === null);
    const dneedle = "        || !PINNED_EXECUTED_CLASS_SOURCES.includes(e?.executedClassFrom)) return EXECUTED_CLASS_UNPINNED;\n";
    const dp = join(md, 'executed-class-doubt.mjs');
    await writeFile(dp, src.replace(dneedle, ') return EXECUTED_CLASS_UNPINNED;\n'));
    const dmutant = await import(new URL(`file://${dp}`).href);
    bite('mutation: without the entry check a resolution measured with the CURRENT class binds at source level',
       src.split(dneedle).length === 2 && dmutant.executedClassDoubt(bare, [entry(undefined)]) === null);
    await rm(md, { recursive: true, force: true });
  }
  {
    // THE EXECUTED CLASSES, RECORDED AND PINNED (Chain-Data-Ingestion §2): a traced row whose
    // report does not pin them to its block, or names no class for a contract, is flagged
    // `executedClassUnpinned` and keeps its trace.
    const { executedClassesPinned } = await import('./lib/replay.mjs');
    const ARTS = [{ address: '0x' + '0'.repeat(63) + '3', contractClassId: '0x1f85', resolved: true }];
    const report = (over) => ({ ...reproducedReport, l2BlockNumber: 63670, contractReferenceBlock: 63670, artifacts: ARTS, ...over });
    const run = (over) => decide({ code: 0, out: JSON.stringify(report(over)), err: '' });
    const good = run({});
    ck('a report pinned to its block with a class per contract is traced and NOT flagged',
       good.outcome === 'replayed' && good.executedClassUnpinned === undefined);
    const latest = run({ contractReferenceBlock: 'latest' });
    const none = run({ artifacts: undefined });
    const noClass = run({ artifacts: [{ address: ARTS[0].address, resolved: false }] });
    ck('a \'latest\' reference, no artifacts, or an entry with no class: each traced AND flagged',
       [latest, none, noClass].every((d) => d.outcome === 'replayed' && d.container === REL && d.executedClassUnpinned === true));
    const empty = run({ artifacts: [] });
    ck('an EMPTY artifacts list records no class: traced AND flagged, not vacuously pinned',
       empty.outcome === 'replayed' && empty.executedClassUnpinned === true
       && executedClassesPinned({ l2BlockNumber: 63670, contractReferenceBlock: 63670, artifacts: [] }) === false);
    const src = _rfs(new URL('./lib/replay.mjs', import.meta.url), 'utf8');
    const needle = ' && row.contractReferenceBlock === block';
    const md = await mkdtemp(join(tmpdir(), 'pinned-'));
    const mp = join(md, 'pinned.mjs');
    const fn = src.slice(src.indexOf('export function executedClassesPinned'), src.indexOf('\n}\n', src.indexOf('export function executedClassesPinned')) + 3);
    await writeFile(mp, fn.replace(needle, ''));
    const mutant = (await import(new URL(`file://${mp}`).href)).executedClassesPinned;
    bite('mutation: without the block comparison a \'latest\' row reads as pinned',
       fn.split(needle).length === 2 && mutant({ l2BlockNumber: 63670, contractReferenceBlock: 'latest', artifacts: ARTS }) === true
       && executedClassesPinned({ l2BlockNumber: 63670, contractReferenceBlock: 'latest', artifacts: ARTS }) === false);
    await rm(md, { recursive: true, force: true });
  }
  {
    // A REFUSED ROW'S RESOLVED CONTRACTS (Chain-Data-Ingestion §2): from the driver's refusal-facts
    // line, kept only when every contract was resolved as of the settling block.
    const { contractsFromRefusalFacts } = await import('./lib/replay.mjs');
    const C = { address: '0x' + '0'.repeat(63) + '3', contractClassId: '0x1f85', originalContractClassId: '0x1f85', resolvedAsOf: 63675 };
    const factsLine = (over = {}, contracts = [C]) => 'replay: refusal-facts ' + JSON.stringify({
      format: 'aztec-avm-runtime/refusal-facts@1', txHash: '0x45', l2BlockNumber: 63675, contracts, ...over });
    const ROW = { txHash: '0x45', blockNumber: 63675 };
    const refused = (extra, row = ROW) => decideOutcome({ code: 1, out: '', err: factsLine(...extra) + '\n' + REFUSAL_STDERR },
      REL, true, 188_416, { ...row });
    const with_ = refused([]);
    ck('a refusal with the facts line keeps its name and detail, and gains contracts[] pinned to the block',
       with_.outcome === 'refused' && with_.refusal === 'IntraBlockPredecessorsUnavailable'
       && JSON.stringify(with_.contracts) === JSON.stringify([C]) && !/refusal-facts/.test(with_.detail ?? ''));
    const without = decideOutcome({ code: 1, out: '', err: REFUSAL_STDERR }, REL, true, 188_416, { ...ROW });
    ck('a refusal without the line (an older runtime, or before resolution) has NO contracts member',
       without.outcome === 'refused' && !('contracts' in without));
    const latest = refused([{}, [{ ...C, resolvedAsOf: 'latest' }]]);
    ck('facts resolved as of anything but the settling block are not recorded',
       latest.outcome === 'refused' && !('contracts' in latest));
    const other = refused([{ txHash: '0x46' }]);
    const stale = refused([{ l2BlockNumber: 63600 }, [{ ...C, resolvedAsOf: 63600 }]]);
    const unknownRow = decideOutcome({ code: 1, out: '', err: factsLine() + '\n' + REFUSAL_STDERR }, REL, true, 188_416, {});
    ck('the facts must be THIS row\'s: another transaction\'s line, a stale line from an earlier block, or a row '
       + 'the caller cannot name records nothing',
       [other, stale, unknownRow].every((d) => d.outcome === 'refused' && !('contracts' in d)));
    const srcA = _rfs(new URL('./lib/replay.mjs', import.meta.url), 'utf8');
    const idNeedle = "  if (String(facts.txHash ?? '').toLowerCase() !== expected.txHash.toLowerCase()\n    || block !== expected.blockNumber) return null;\n";
    const fnA = srcA.slice(srcA.indexOf('export function contractsFromRefusalFacts'), srcA.indexOf('\n}\n', srcA.indexOf('export function contractsFromRefusalFacts')) + 3);
    const mdA = await mkdtemp(join(tmpdir(), 'factsid-'));
    await writeFile(join(mdA, 'f.mjs'), "const REFUSAL_FACTS_PREFIX = 'replay: refusal-facts ';\n" + fnA.replace(idNeedle, ''));
    const mutantA = (await import(new URL(`file://${join(mdA, 'f.mjs')}`).href)).contractsFromRefusalFacts;
    bite('mutation: without the row check another transaction\'s facts are recorded on this row',
       fnA.split(idNeedle).length === 2 && Array.isArray(mutantA(factsLine({ txHash: '0x46' }), ROW))
       && contractsFromRefusalFacts(factsLine({ txHash: '0x46' }), ROW) === null);
    await rm(mdA, { recursive: true, force: true });
    const src = _rfs(new URL('./lib/replay.mjs', import.meta.url), 'utf8');
    const needle = '\n    && c.contractClassId !== \'\' && c.resolvedAsOf === block);';
    const fn = src.slice(src.indexOf('export function contractsFromRefusalFacts'), src.indexOf('\n}\n', src.indexOf('export function contractsFromRefusalFacts')) + 3);
    const md = await mkdtemp(join(tmpdir(), 'facts-'));
    const mp = join(md, 'facts.mjs');
    await writeFile(mp, "const REFUSAL_FACTS_PREFIX = 'replay: refusal-facts ';\n" + fn.replace(needle, ');'));
    const mutant = (await import(new URL(`file://${mp}`).href)).contractsFromRefusalFacts;
    bite('mutation: without the settling-block check a \'latest\' resolution is recorded as executed',
       fn.split(needle).length === 2 && Array.isArray(mutant(factsLine({}, [{ ...C, resolvedAsOf: 'latest' }]), ROW))
       && contractsFromRefusalFacts(factsLine({}, [{ ...C, resolvedAsOf: 'latest' }]), ROW) === null);
    await rm(md, { recursive: true, force: true });
  }
  {
    // ── THE CLASS RECOMPUTATION CLIENT (lib/recompute-client.mjs) ─────────────────────────────
    // Source-Resolution §4.4: a class the node no longer serves is recomputed by the runtime's
    // release recomputer, in its own unit, and the resolver reads the answers back. The answers
    // are checked WHOLE: one per request, in order, each the class asked for, a recomputed one
    // naming its read-only install. The real recomputation is `just recompute-client-real`.
    const f = (n) => `0x${n.toString(16).padStart(64, '0')}`;
    const A = f(0xa), B = f(0xb);
    const good = (id) => ({ format: RECOMPUTED_CLASS_FORMAT, executedClassId: id, ok: true,
      contractClass: { id, artifactHash: f(1), privateFunctionsRoot: f(2), packedBytecode: 'AAEC' },
      classSource: { kind: 'recomputed', artifact: 'X',
        install: { storePath: '/nix/store/aaaa-node-modules', narHash: 'sha256-AAAA=' } } });
    const refused = (id) => ({ format: RECOMPUTED_CLASS_FORMAT, executedClassId: id, ok: false,
      reason: 'no pinned artifact recomputes it', attempts: [] });
    const out = (...as) => as.map((a) => `${typeof a === 'string' ? a : JSON.stringify(a)}\n`).join('');
    const failsWith = (fn, re) => {
      try { fn(); return false; } catch (e) { return e instanceof RecomputeFailed && re.test(e.message); }
    };
    const batches = requestBatches([A.toUpperCase().replace('0X', '0x'), A, ...Array.from({ length: MAX_REQUESTS }, (_, i) => f(0x100 + i))]);
    ck('recomputation requests: ids are lower-cased and asked once, at most 256 per batch, one '
       + '{executedClassId} object per line, and a malformed id is refused before anything is asked',
       batches.length === 2 && batches[0].ids.length === MAX_REQUESTS && batches[1].ids.length === 1
       && batches[0].ids[0] === A && batches[0].text.split('\n')[0] === JSON.stringify({ executedClassId: A })
       && failsWith(() => requestBatches(['0x12']), /not an executed class id/));
    const got = readAnswers([A, B], { status: 0, stdout: out(good(A), refused(B)) });
    ck('recomputation answers: a recomputed class and a refusal are read in order, by id',
       got.get(A).classSource.kind === 'recomputed' && got.get(A).contractClass.id === A
       && got.get(B).refused === 'no pinned artifact recomputes it');
    ck('…and the WHOLE batch is refused for: exit 3 (no recomputer, with its reason), any other '
       + 'non-zero exit, fewer or more lines than requests, a line out of order, non-JSON, another format',
       failsWith(() => readAnswers([A], { status: 3, stdout: out({ format: RECOMPUTED_CLASS_FORMAT, ok: false, unavailable: 'no pin' }) }), /no recomputer: no pin/)
       && failsWith(() => readAnswers([A], { status: 2, stdout: '', stderr: 'refused' }), /exited 2: refused/)
       && failsWith(() => readAnswers([A, B], { status: 0, stdout: out(good(A)) }), /1 line\(s\) for 2/)
       && failsWith(() => readAnswers([A], { status: 0, stdout: out(good(A), good(A)) }), /2 line\(s\) for 1/)
       && failsWith(() => readAnswers([A, B], { status: 0, stdout: out(good(B), good(A)) }), /answer 1 answers/)
       && failsWith(() => readAnswers([A], { status: 0, stdout: out('{') }), /not JSON/)
       && failsWith(() => readAnswers([A], { status: 0, stdout: out({ ...good(A), format: 'x@1' }) }), /has format/));
    const wrongClass = good(A); wrongClass.contractClass = { ...wrongClass.contractClass, id: B };
    const noInstall = good(A); noInstall.classSource = { kind: 'recomputed' };
    const homeInstall = good(A); homeInstall.classSource = { kind: 'recomputed', install: { storePath: '/home/x/node_modules', narHash: 'sha256-AAAA=' } };
    const bare = refused(A); delete bare.reason;
    ck('…and for a recomputed class that is not the executed one, one naming no read-only store '
       + 'install with its NAR hash, or a refusal without a reason',
       failsWith(() => readAnswers([A], { status: 0, stdout: out(wrongClass) }), /not the executed/)
       && failsWith(() => readAnswers([A], { status: 0, stdout: out(noInstall) }), /no read-only store install/)
       && failsWith(() => readAnswers([A], { status: 0, stdout: out(homeInstall) }), /no read-only store install/)
       && failsWith(() => readAnswers([A], { status: 0, stdout: out(bare) }), /without a reason/));
    // THE SOCKET RUNNER, against a stand-in for the unit's wrapper on a REAL Unix socket. Why a
    // stand-in: the wrapper is systemd's socket-activated unit, which only a VM can run; the
    // deployment's own VM test drives this same client against the real one. The stand-in speaks the wire protocol exactly: it reads the request header line, then
    // the batch to EOF, and answers with the batch's answers and the framed status line. Each
    // `mode` breaks one part of that, and the client must refuse every break.
    const net = await import('node:net');
    const { createHash } = await import('node:crypto');
    const sdir = await mkdtemp(join(tmpdir(), 'recompute-socket-'));
    const sha = (b) => createHash('sha256').update(b).digest('hex');
    // THE PATH CHECK, MADE TO HOLD FOR THE STAND-IN. Production requires every component of the
    // socket path to be root's; a selftest can create nothing root-owned, so these arms run the
    // real check with two test-only inputs: the selftest's own uid counts as root, and the
    // directories ABOVE the stand-in's private directory (here /tmp, which is 1777) are reported
    // as root's 0755. The private directory and the socket itself are checked as they really are.
    const { lstatSync } = await import('node:fs');
    const aboveSdir = (path) => path === '/' || sdir.startsWith(`${path}/`);
    const trusted = {
      trustedUid: process.getuid(),
      lstat: (path) => (aboveSdir(path)
        ? { isSymbolicLink: () => false, isDirectory: () => true, isSocket: () => false, uid: 0, mode: 0o40755, dev: 1, ino: 1 }
        : lstatSync(path)),
    };
    const seen = [];
    const standIn = (mode, answers) => {
      const path = join(sdir, `${mode}.sock`);
      // Half-open, as the unit's socket is: the caller's half-close ends the batch, not the reply.
      const conns = new Set();
      const server = net.createServer({ allowHalfOpen: true }, (c) => {
        conns.add(c);
        c.on('close', () => conns.delete(c));
        // A caller that refuses after connecting (the swapped inode) hangs up before the reply is
        // written; that EPIPE is the caller's refusal, which the arm itself checks, not a failure.
        c.on('error', () => {});
        const chunks = [];
        c.on('data', (d) => chunks.push(d));
        c.on('end', () => {
          const got = Buffer.concat(chunks);
          const nl = got.indexOf(10);
          const header = got.subarray(0, nl).toString('latin1');
          const batch = got.subarray(nl + 1).toString('utf8');
          seen.push({ mode, header, batch });
          const nonce = (/^#blocktracer-recompute-request\/1 nonce=([0-9a-f]{64})$/.exec(header) ?? [])[1];
          const body = Buffer.from(answers, 'utf8');
          const exit = mode === 'exit3' ? 3 : mode === 'exit2' ? 2 : 0;
          // The tool's stderr travels as `reason=` (base64 of its last 512 bytes); exit2's says why.
          const why = mode === 'exit2' ? Buffer.from('batch refused: line 1 is over-long').toString('base64')
            : mode === 'longReason' ? 'A'.repeat(1000) : '';
          const status = (n, b, h) => `#blocktracer-recompute-status/1 nonce=${n} exit=${exit} bytes=${b} sha256=${h} reason=${why}\n`;
          if (mode === 'slow') return;                       // never answers
          if (mode === 'noStatus') return c.end(body);
          if (mode === 'wrongNonce') return c.end(Buffer.concat([body, Buffer.from(status('0'.repeat(64), body.length, sha(body)))]));
          if (mode === 'wrongBytes') return c.end(Buffer.concat([body, Buffer.from(status(nonce, body.length + 1, sha(body)))]));
          if (mode === 'wrongSha') return c.end(Buffer.concat([body, Buffer.from(status(nonce, body.length, '0'.repeat(64)))]));
          if (mode === 'trailing') return c.end(Buffer.concat([body, Buffer.from(status(nonce, body.length, sha(body))), Buffer.from('{}\n')]));
          // GENUINE FORGERIES: the tool's own output ends in a status line it made up, with the
          // right count and hash of the answers before it. It never saw the nonce, so its line has
          // none (forgedNoNonce) or a guessed one (forgedGuess), and the wrapper died before writing
          // its own. In forgedInside the wrapper did not die: its real status line counts the
          // forged one as output, so the frame holds and the forged line reaches the answers.
          const forged = (n) => Buffer.from((n === null
            ? `#blocktracer-recompute-status/1 exit=0 bytes=${body.length} sha256=${sha(body)} reason=\n`
            : status(n, body.length, sha(body))));
          if (mode === 'forgedNoNonce') return c.end(Buffer.concat([body, forged(null)]));
          if (mode === 'forgedGuess') return c.end(Buffer.concat([body, forged('f'.repeat(64))]));
          if (mode === 'forgedInside') {
            const output = Buffer.concat([body, forged('f'.repeat(64))]);
            return c.end(Buffer.concat([output, Buffer.from(status(nonce, output.length, sha(output)))]));
          }
          if (mode === 'huge') return c.end(Buffer.alloc(4096, 0x41));
          return c.end(Buffer.concat([body, Buffer.from(status(nonce, body.length, sha(body)))]));
        });
      });
      // close() also ends the connections it left open (the `slow` one never answers).
      const close = () => new Promise((r) => { for (const c of conns) c.destroy(); server.close(r); });
      return new Promise((res) => server.listen(path, async () => { await chmod(path, 0o660); res({ path, close }); }));
    };
    const tryRun = async (opts, text) => {
      try { return { r: await socketRecomputerForTests({ ...trusted, ...opts })(text) }; } catch (e) { return { e }; }
    };
    const okSrv = await standIn('good', out(good(A)));
    const run1 = await socketRecomputerForTests({ socketPath: okSrv.path , ...trusted })(out({ executedClassId: A }));
    const s1 = seen.at(-1);
    ck('the socket runner sends a request header with a fresh 32-byte nonce, then the batch, and '
       + 'reads the answers back under a status line that names that nonce',
       /^#blocktracer-recompute-request\/1 nonce=[0-9a-f]{64}$/.test(s1.header)
       && s1.batch === out({ executedClassId: A }) && run1.status === 0
       && readAnswers([A], run1).get(A).contractClass.id === A);
    await socketRecomputerForTests({ socketPath: okSrv.path , ...trusted })(out({ executedClassId: A }));
    ck('…and the nonce is fresh for every connection', seen.at(-1).header !== s1.header);
    await okSrv.close();
    const refusedBy = {};
    for (const mode of ['noStatus', 'wrongNonce', 'wrongBytes', 'wrongSha', 'trailing', 'forgedNoNonce',
                        'forgedGuess', 'longReason']) {
      const srv = await standIn(mode, out(good(A)));
      const { r, e } = await tryRun({ socketPath: srv.path }, out({ executedClassId: A }));
      refusedBy[mode] = r === undefined && e instanceof RecomputeFailed ? e.message : `accepted ${JSON.stringify(r)}`;
      await srv.close();
    }
    ck('…a reply with no status line, another connection\'s nonce, a wrong byte count or hash, '
       + 'anything after the status, or a status line the tool forged is refused as a whole',
       /no status line|not a status line/.test(refusedBy.noStatus)
       && /nonce/.test(refusedBy.wrongNonce) && /bytes/.test(refusedBy.wrongBytes)
       && /sha256/.test(refusedBy.wrongSha) && /not a status line|after the status/.test(refusedBy.trailing)
       && /not a status line/.test(refusedBy.forgedNoNonce) && /nonce/.test(refusedBy.forgedGuess)
       && /not a status line/.test(refusedBy.longReason));
    const insideSrv = await standIn('forgedInside', out(good(A)));
    const inside = await socketRecomputerForTests({ socketPath: insideSrv.path, ...trusted })(out({ executedClassId: A }));
    await insideSrv.close();
    ck('…and a status line the tool forged INSIDE its output, under the real one, is output: the '
       + 'batch is refused for answering 2 lines to 1 request, never read as the status',
       inside.status === 0 && failsWith(() => readAnswers([A], inside), /answered 2 line\(s\) for 1/));
    const exit3 = await standIn('exit3', `${JSON.stringify({ ok: false, unavailable: 'none here' })}\n`);
    const r3 = await socketRecomputerForTests({ socketPath: exit3.path , ...trusted })(out({ executedClassId: A }));
    await exit3.close();
    const exit2 = await standIn('exit2', '');
    const r2 = await socketRecomputerForTests({ socketPath: exit2.path , ...trusted })(out({ executedClassId: A }));
    await exit2.close();
    ck('…the tool\'s own exit status travels in the status line: 3 is refused as "no recomputer" '
       + 'with its reason, 2 as an exit other than 0 with the tool\'s stderr reason (a reason over '
       + 'its bound is no status line at all)',
       r3.status === 3 && failsWith(() => readAnswers([A], r3), /no recomputer: none here/)
       && r2.status === 2 && failsWith(() => readAnswers([A], r2), /exited 2: batch refused: line 1 is over-long/));
    // UNIT-SUPPLIED TEXT IS ESCAPED BEFORE IT CAN REACH A TERMINAL. The reason (the tool's stderr)
    // is bounded and framed, but its bytes are the tool's: every refusal message is escaped where it
    // is made (`RecomputeFailed`), so no C0 or C1 control, DEL, or bidi control reaches stderr raw.
    const hostile = ['\x00', '\x07', '\x08', '\x0a', '\x0d', '\x1b', '\x1b]0;x\x07', '\x7f', '\x80', '\x85', '\x9b', '\x9f',
      '\u061c', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069', '\u2028', '\u2029'];
    const controls = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
    const hostileMsgs = hostile.map((h) => {
      const reason = `stand-in: ${h}end`;
      try { readAnswers([A], { status: 2, stdout: '', stderr: reason }); return 'accepted'; } catch (e) { return e.message; }
    });
    ck('…the tool\'s reason reaches the refusal escaped: no C0 or C1 control, DEL, line or paragraph separator or bidi control in '
       + 'it is raw (each is shown as \\xNN or \\u{NNNN}), a backslash is doubled, and plain text is kept',
       hostileMsgs.every((m) => m !== 'accepted' && !controls.test(m) && /stand-in: .*end/.test(m))
       && hostileMsgs[5].includes('\\x1b') && hostileMsgs[19].includes('\\u{202e}')
       && printable('a\\b ok') === 'a\\\\b ok' && printable('plain: text, 0x1f') === 'plain: text, 0x1f');
    // The same for the two other places unit text goes: a class the tool refuses (its reason ends up
    // in the row's note) and the class-id refusal, which quotes the answer's own fields.
    const refusedReason = readAnswers([A], { status: 0, stderr: '',
      stdout: JSON.stringify({ format: 'aztec-avm-runtime/recomputed-class@1', ok: false, executedClassId: A,
                               reason: 'none \x1b[2J\u202e here' }) + '\n' }).get(A).refused;
    const quoted = await recomputedClassProblem(A, { classSource: { classId: '0x\x1b]0;x\x07\u2066' } }, null);
    ck('…and so does a refused class\'s reason and a class-id refusal that quotes the answer\'s fields, each control escaped once',
       !controls.test(refusedReason) && refusedReason.includes('\\x1b[2J\\u{202e}')
       && typeof quoted === 'string' && !controls.test(quoted)
       && quoted.includes('"0x\\x1b]0;x\\x07\\u{2066}"') && !quoted.includes('\\\\'));
    const slow = await standIn('slow', '');
    const t0 = Date.now();
    const { e: slowE } = await tryRun({ socketPath: slow.path, timeoutSeconds: 1 }, out({ executedClassId: A }));
    await slow.close();
    const huge = await standIn('huge', '');
    const { e: hugeE } = await tryRun({ socketPath: huge.path, maxBytes: 1024 }, out({ executedClassId: A }));
    await huge.close();
    const { e: noSock } = await tryRun({ socketPath: join(sdir, 'absent.sock') }, out({ executedClassId: A }));
    ck('…a unit that does not answer in time, one that answers more than the bound, and a socket '
       + 'that is not there are each refused',
       slowE instanceof RecomputeFailed && /did not answer within 1 s/.test(slowE.message) && Date.now() - t0 < 5000
       && hugeE instanceof RecomputeFailed && /more than 1024 bytes/.test(hugeE.message)
       && noSock instanceof RecomputeFailed && /absent\.sock: ENOENT/.test(noSock.message));
    // THE SOCKET'S IDENTITY IS ITS PATH. Node has no SO_PEERCRED, so before it connects the
    // client requires every directory on the path to be root's, not a link, and not writable by
    // group or other, and the leaf to be a root-owned socket of mode 0660. Each requirement is
    // checked twice: on the REAL filesystem, where the defect is one among several (nothing here
    // is root's), and on a table where it is the ONLY defect, so a mutant without that one check
    // accepts the table.
    // The user-owned directory: the selftest's own, or, run as root (whose directories the check
    // trusts), one handed to an unprivileged uid, so the arm tests the same refusal either way.
    const me = process.getuid();
    const stranger = me === 0 ? 65534 : me;
    const fsd = await mkdtemp(join(tmpdir(), 'recompute-path-'));
    if (me === 0) { const { chown } = await import('node:fs/promises'); await chown(fsd, stranger, stranger); }
    await mkdir(join(fsd, 'gw')); await chmod(join(fsd, 'gw'), 0o770);
    await mkdir(join(fsd, 'd')); await chmod(join(fsd, 'd'), 0o755);
    const { symlink } = await import('node:fs/promises');
    await symlink(join(fsd, 'd'), join(fsd, 'link'));
    await writeFile(join(fsd, 'd', 'file.sock'), '');
    const realSock = await new Promise((res) => { const srv = net.createServer(); srv.listen(join(fsd, 'd', 'x.sock'), () => res(srv)); });
    const realProblems = (p) => socketPathProblems(p).problems.join(' | ');
    const realUser = realProblems(join(fsd, 'd', 'x.sock'));
    const realGw = realProblems(join(fsd, 'gw', 'x.sock'));
    const realLink = realProblems(join(fsd, 'link', 'x.sock'));
    const realFile = realProblems(join(fsd, 'd', 'file.sock'));
    await new Promise((r) => realSock.close(r));
    await rm(fsd, { recursive: true, force: true });
    ck('the socket path is refused on the real filesystem for a directory a user owns, a '
       + 'group-writable directory, a symbolic link on the way, and a leaf that is not a socket',
       realUser.includes(`${fsd} is owned by uid ${stranger}, not root`)
       && realGw.includes(`${join(fsd, 'gw')} is group- or other-writable`)
       && realLink.includes(`${join(fsd, 'link')} is a symbolic link`)
       && realFile.includes(`${join(fsd, 'd', 'file.sock')} is not a socket`));
    const node = (kind, uid, mode, ino = 7) => ({
      isSymbolicLink: () => kind === 'link', isDirectory: () => kind === 'dir', isSocket: () => kind === 'sock',
      uid, mode: { dir: 0o40000, sock: 0o140000, file: 0o100000, link: 0o120000 }[kind] | mode, dev: 1, ino });
    const goodTable = () => ({ '/': node('dir', 0, 0o755), '/run': node('dir', 0, 0o755),
      '/run/brc': node('dir', 0, 0o755), '/run/brc/x.sock': node('sock', 0, 0o660) });
    const onTable = (table) => (p) => { if (!(p in table)) { const e = new Error(p); e.code = 'ENOENT'; throw e; } return table[p]; };
    const defects = {
      userDir: (t) => { t['/run/brc'] = node('dir', 1000, 0o755); },
      groupWritable: (t) => { t['/run/brc'] = node('dir', 0, 0o775); },
      otherWritable: (t) => { t['/run'] = node('dir', 0, 0o757); },
      // A real link's own mode is 0777; here it is 0755 so that its TYPE is the only defect.
      linkOnTheWay: (t) => { t['/run/brc'] = node('link', 0, 0o755); },
      notASocket: (t) => { t['/run/brc/x.sock'] = node('file', 0, 0o660); },
      userSocket: (t) => { t['/run/brc/x.sock'] = node('sock', 1000, 0o660); },
      openSocket: (t) => { t['/run/brc/x.sock'] = node('sock', 0, 0o666); },
    };
    // The table arms run the client's check with only `lstat` replaced: root stays the one owner.
    const pathForTests = (p, o) => socketPathProblemsForTests(p, { trustedUid: 0, ...o });
    const tableProblems = (check, defect) => {
      const t = goodTable(); if (defect) defects[defect](t);
      return check('/run/brc/x.sock', { lstat: onTable(t) }).problems;
    };
    ck('…and on a table where it is the only defect: a root-owned 0755 path to a root-owned 0660 '
       + 'socket passes, and each single defect (also another\'s socket, or a mode that opens it to '
       + 'others) is refused with exactly one problem',
       tableProblems(pathForTests, null).length === 0
       && Object.keys(defects).every((d) => tableProblems(pathForTests, d).length === 1));
    ck('…and a path that is not normalised is refused (a `..` could leave the checked directories)',
       pathForTests('/run/brc/../x.sock', { lstat: onTable(goodTable()) }).problems.length === 1);
    // THE SAME SOCKET AFTER CONNECTING: a path swapped between the check and the connection is
    // refused. Here the second look at the leaf reports another inode.
    let looks = 0;
    const swapped = { ...trusted, lstat: (p) => {
      const st = trusted.lstat(p);
      if (!p.endsWith('.sock')) return st;
      looks += 1;
      return looks === 1 ? st : { ...st, isSocket: () => true, isSymbolicLink: () => false,
        isDirectory: () => false, uid: st.uid, mode: st.mode, dev: st.dev, ino: st.ino + 1 };
    } };
    const swapSrv = await standIn('good', out(good(A)));
    const { e: swapE } = await tryRun({ socketPath: swapSrv.path, ...swapped }, out({ executedClassId: A }));
    // Run as root, the stand-ins' directory is handed to an unprivileged uid for this look, so the
    // refusal is the same one a user's directory gets, whoever runs the selftest.
    const { chown: chownTo } = await import('node:fs/promises');
    const owner = process.getuid();
    if (owner === 0) await chownTo(sdir, 65534, 65534);
    const { e: untrustedE } = await tryRun({ socketPath: swapSrv.path, trustedUid: 0, lstat: lstatSync }, out({ executedClassId: A }));
    if (owner === 0) await chownTo(sdir, 0, 0);
    const sentBefore = seen.length;
    await swapSrv.close();
    ck('…the socket is looked at again once connected, and one that is not the inode checked is '
       + 'refused; a real stand-in under a user\'s directory is refused before anything is sent',
       swapE instanceof RecomputeFailed && /replaced/.test(swapE.message)
       && untrustedE instanceof RecomputeFailed && /not root/.test(untrustedE.message)
       && seen.length === sentBefore);
    ck('…and a socket path that is not absolute is refused before connecting',
       failsWith(() => socketRecomputer({ socketPath: 'relative.sock' }), /absolute/));
    // THE CLASS ID IS RECOMPUTED FROM THE ANSWER'S OWN PARTS before a recomputed class is used:
    // a reply that names the executed id over parts of its choosing would otherwise pair that id
    // with any artifact. The check takes the runtime's per-major loaders (`verifierFor`); here they
    // are a stand-in whose class id is a sha256 over the parts, because what is under test is that
    // the client derives the id and refuses a mismatch, not upstream's hash, which the runtime's
    // own resolution tests and the real resolver run with.
    const standInCrypto = {
      frFromHexString: (h) => h.toLowerCase(),
      computePublicBytecodeCommitment: async (bytes) => ({ toString: () => `0x${sha(bytes)}` }),
      computeContractClassId: async ({ artifactHash, privateFunctionsRoot, publicBytecodeCommitment }) =>
        ({ toString: () => `0x${sha(`${artifactHash}|${privateFunctionsRoot}|${publicBytecodeCommitment}`)}` }),
    };
    const verifier = { byMajor: new Map([[5, { crypto: standInCrypto }]]) };
    const parts = { artifactHash: `0x${'a'.repeat(64)}`, privateFunctionsRoot: `0x${'b'.repeat(64)}`, packedBytecode: 'AAEC' };
    const commits = `0x${sha(`${parts.artifactHash}|${parts.privateFunctionsRoot}|0x${sha(Buffer.from('AAEC', 'base64'))}`)}`;
    const recomputed = (over = {}, source = {}) => ({
      contractClass: { id: commits, ...parts, ...over },
      classSource: { kind: 'recomputed', classId: commits, artifactRelease: '@aztec/protocol-contracts@5.3.0-nightly.20260819',
                     artifact: 'FeeJuice', install: { storePath: '/nix/store/x', narHash: 'sha256-AAAA=' }, ...source },
    });
    const problemOf = (f, ans, v = verifier) => f(commits, ans, v);
    const verdicts = {
      honest: await problemOf(recomputedClassProblem, recomputed()),
      otherArtifact: await problemOf(recomputedClassProblem, recomputed({ artifactHash: `0x${'c'.repeat(64)}` })),
      otherBytecode: await problemOf(recomputedClassProblem, recomputed({ packedBytecode: 'AAED' })),
      otherRecord: await problemOf(recomputedClassProblem, recomputed({}, { classId: `0x${'d'.repeat(64)}` })),
      noLoader: await problemOf(recomputedClassProblem, recomputed({}, { artifactRelease: '@aztec/protocol-contracts@7.0.0' })),
      noVersion: await problemOf(recomputedClassProblem, recomputed({}, { artifactRelease: 'protocol-contracts' })),
    };
    ck('a recomputed class is used only when its own parts hash to the executed class id: an '
       + 'answer pairing that id with another artifact hash or other bytecode is refused',
       verdicts.honest === null && /hash to class 0x[0-9a-f]{64}, not the executed/.test(verdicts.otherArtifact ?? '')
       && /not the executed/.test(verdicts.otherBytecode ?? ''));
    ck('…and so is one whose record names another class, one recomputed under a release this runtime '
       + 'has no loader for, and one whose record names no release version',
       /record names class/.test(verdicts.otherRecord ?? '') && /no loader for major version 7/.test(verdicts.noLoader ?? '')
       && /names no release version/.test(verdicts.noVersion ?? ''));
    // THE RESOLVER asks the commitment of every recomputed class, with the runtime's verifier, and
    // its row for a refused one says so.
    const resolverSrcAll = _rfs(new URL('./resolve-frozen-artifacts.mjs', import.meta.url), 'utf8')
      .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    ck('the resolver checks every recomputed class\'s commitment with the runtime\'s verifier before using it',
       /await recomputedClassProblem\(classId, got, verifier\)/.test(resolverSrcAll)
       && resolverSrcAll.indexOf('recomputedClassProblem(classId') < resolverSrcAll.indexOf('cc = got.contractClass;'));
    // ONLY THE DEFINITION AND THE REAL CHECK NAME THE DIRECT RUNNER: production asks the unit.
    const codeLines = (p) => _rfs(new URL(p, import.meta.url), 'utf8').split('\n')
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
    const named = spawnSync('git', ['grep', '-l', 'commandRecomputerForTests', '--', 'tools', 'src'],
      { encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)) }).stdout.trim().split('\n')
      .filter((p) => p && p !== 'tools/chain/replay-selftest.mjs'
        && codeLines(`../../${p}`).some((l) => l.includes('commandRecomputerForTests')));
    ck('the direct command is named in code by its definition and the real check alone',
       JSON.stringify(named.sort()) === JSON.stringify(['tools/chain/lib/recompute-client.mjs', 'tools/chain/recompute-client-real.mjs']));
    // THE RESOLVER reaches the recomputation only through the socket runner, and the retired
    // file-based options are refused by name rather than silently ignored.
    const resolverSrc = codeLines('./resolve-frozen-artifacts.mjs').join('\n');
    const retired = spawnSync(process.execPath, [fileURLToPath(new URL('./resolve-frozen-artifacts.mjs', import.meta.url)),
      '--recompute-unit', 'bt-recompute.service'], { encoding: 'utf8' });
    ck('the resolver reaches the recomputation only through the socket runner, and the retired '
       + '--recompute-unit is refused naming --recompute-socket',
       /socketRecomputer\(/.test(resolverSrc) && !/commandRecomputerForTests|unitRecomputer/.test(resolverSrc)
       && retired.status === 2 && /--recompute-socket/.test(retired.stderr));
    const resolverWith = (...a) => spawnSync(process.execPath,
      [fileURLToPath(new URL('./resolve-frozen-artifacts.mjs', import.meta.url)), ...a], { encoding: 'utf8' });
    const noPath = resolverWith('--recompute-socket');
    const flagged = resolverWith('--recompute-socket', '--json');
    const eq = resolverWith('--recompute-socket=/run/blocktracer-recompute/x.sock');
    const twice = resolverWith('--recompute-socket', '/run/a.sock', '--recompute-socket', '/run/b.sock');
    ck('…and --recompute-socket with no path, followed by another option, spelled with `=`, or '
       + 'given twice is refused loudly, never read as "no recomputer"',
       [noPath, flagged, eq, twice].every((r) => r.status === 2 && /--recompute-socket/.test(r.stderr))
       && /needs a socket path/.test(noPath.stderr) && /needs a socket path/.test(flagged.stderr)
       && /`=`/.test(eq.stderr) && /more than once/.test(twice.stderr));
    // THE TEST-ONLY INPUTS ARE UNREACHABLE IN PRODUCTION. `trustedUid` and `lstat` loosen the
    // path check for the selftest. They are parameters of the socket core only; the client binds
    // them to root and the real `lstat`, and only the test-support module passes anything else.
    // Checked over the code, comments removed:
    //   * the resolver calls `socketRecomputer` exactly once, with exactly `{ socketPath }`;
    //   * the socket core is imported by the client and the test-support module alone, and the
    //     test-support module by this selftest alone;
    //   * none of the three reads the environment or argv;
    //   * and `socketRecomputer` itself refuses any option but a path and its two bounds.
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
    const codeOf = (text) => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    const importers = (name) => spawnSync('git', ['grep', '-l', name, '--', 'tools', 'src'], { encoding: 'utf8', cwd: repoRoot })
      .stdout.trim().split('\n').filter((f) => f && new RegExp(`from '[^']*${name.replace(/[.]/g, '\\.')}'`).test(codeOf(_rfs(join(repoRoot, f), 'utf8')))).sort();
    const resolverCode = codeOf(_rfs(new URL('./resolve-frozen-artifacts.mjs', import.meta.url), 'utf8'));
    const inputsCode = ['./lib/recompute-client.mjs', './lib/recompute-socket.mjs', './test-support/recompute-socket.mjs']
      .map((rel) => codeOf(_rfs(new URL(rel, import.meta.url), 'utf8'))).join('\n');
    const unreachable = (resolver, inputs, coreBy, supportBy) =>
      [...resolver.matchAll(/socketRecomputer\(([^)]*)\)/g)].map((m) => m[1].trim()).join('|') === '{ socketPath: recomputeSocket }'
      && !/trustedUid|lstat|recompute-socket\.mjs|test-support/.test(resolver)
      && !/process\.(env|argv)/.test(inputs)
      && JSON.stringify(coreBy) === JSON.stringify(['tools/chain/lib/recompute-client.mjs', 'tools/chain/test-support/recompute-socket.mjs'])
      && JSON.stringify(supportBy) === JSON.stringify(['tools/chain/replay-selftest.mjs']);
    const coreBy = importers('lib/recompute-socket.mjs').concat(importers('./recompute-socket.mjs')).filter((f, i, a) => a.indexOf(f) === i).sort();
    const supportBy = importers('test-support/recompute-socket.mjs');
    let extraRefused = '';
    try { socketRecomputer({ socketPath: '/run/x.sock', trustedUid: process.getuid() }); } catch (e) { extraRefused = e.message; }
    ck('the path check\'s test-only inputs are unreachable in production: the resolver passes a path '
       + 'alone, only the client and the test-support module import the socket core, only this '
       + 'selftest imports the test-support module, none reads the environment or argv, and '
       + 'socketRecomputer refuses a trustedUid',
       unreachable(resolverCode, inputsCode, coreBy, supportBy) && /refusing trustedUid/.test(extraRefused));
    bite('mutation: a resolver that takes trustedUid from its environment, or imports the test-support '
       + 'module, or a client that reads the environment, each fails that check',
       !unreachable(resolverCode.replace('socketRecomputer({ socketPath: recomputeSocket })',
         'socketRecomputer({ socketPath: recomputeSocket, trustedUid: Number(process.env.BT_UID) })'), inputsCode, coreBy, supportBy)
       && !unreachable(resolverCode, inputsCode, coreBy, [...supportBy, 'tools/chain/resolve-frozen-artifacts.mjs'].sort())
       && !unreachable(resolverCode, `${inputsCode}\nconst u = process.env.BT_UID;`, coreBy, supportBy));
    // A mutant is a copy of the ONE module that holds the needle (the client, or the socket core
    // it imports), written beside the original so its relative imports resolve, and removed after.
    const mutable = ['./lib/recompute-client.mjs', './lib/recompute-socket.mjs']
      .map((rel) => ({ path: fileURLToPath(new URL(rel, import.meta.url)) }))
      .map((f) => ({ ...f, src: _rfs(f.path, 'utf8') }));
    let mutants = 0;
    const mutantOf = async (needle, replacement) => {
      const holders = mutable.filter((f) => f.src.split(needle).length === 2);
      if (holders.length !== 1 || mutable.some((f) => f !== holders[0] && f.src.includes(needle))) return null;
      const mp = join(dirname(holders[0].path), `.mutant-${process.pid}-${++mutants}.mjs`);
      await writeFile(mp, holders[0].src.replace(needle, replacement));
      try {
        const m = await import(new URL(`file://${mp}`).href);
        return { m, done: () => rm(mp, { force: true }) };
      } catch (e) { await rm(mp, { force: true }); throw e; }
    };
    // A mutated socket core, run as the client runs it but with the test inputs.
    const runWith = (m, opts) => m.socketRunnerWith({ timeoutSeconds: 900, maxBytes: 256 << 20,
      connect: net.createConnection, lstat: lstatSync, trustedUid: 0, ...opts });
    const accepts = (m, ids, r) => { try { m.readAnswers(ids, r); return true; } catch { return false; } };
    const m1 = await mutantOf('  if (lines.length !== ids.length) {', '  if (false) {');
    bite('mutation: without the line count a batch answering 1 of 2 requests is read',
       m1 !== null && accepts(m1.m, [A, B], { status: 0, stdout: out(good(A)) }));
    await m1?.done();
    const m2 = await mutantOf("  if (String(c.id).toLowerCase() !== id) return", '  if (false) return');
    bite('mutation: without the class check another class is read as the executed one',
       m2 !== null && accepts(m2.m, [A], { status: 0, stdout: out(wrongClass) }));
    await m2?.done();
    const m3 = await mutantOf("    return 'names no read-only store install with its NAR hash';", '    ;');
    bite('mutation: without the install check a recomputation on no read-only install is read',
       m3 !== null && accepts(m3.m, [A], { status: 0, stdout: out(homeInstall) }));
    await m3?.done();
    // The socket runner's three checks of the status line, each removed in turn.
    const socketAccepts = async (m, mode) => {
      const srv = await standIn(mode, out(good(A)));
      try { await runWith(m, { socketPath: srv.path, ...trusted })(out({ executedClassId: A })); return true; }
      catch { return false; } finally { await srv.close(); }
    };
    const m4 = await mutantOf('  if (status.nonce !== nonce) {', '  if (false) {');
    bite('mutation: without the nonce check a status line the tool forged is read',
       m4 !== null && await socketAccepts(m4.m, 'forgedGuess'));
    await m4?.done();
    const m5 = await mutantOf('  if (status.bytes !== body.length) {', '  if (false) {');
    bite('mutation: without the byte count a status line over other bytes is read',
       m5 !== null && await socketAccepts(m5.m, 'wrongBytes'));
    await m5?.done();
    const m6 = await mutantOf('  if (status.sha256 !== digest) {', '  if (false) {');
    bite('mutation: without the hash a status line over other content is read',
       m6 !== null && await socketAccepts(m6.m, 'wrongSha'));
    await m6?.done();
    // The path checks, each removed in turn: the table with that one defect is then accepted.
    for (const [needle, defect, what] of [
      ["    if (!owners.has(st.uid)) problems.push(", 'userDir', 'a directory another user owns'],
      ["    if (st.mode & 0o022) problems.push(", 'groupWritable', 'a group-writable directory'],
      ["    if (!st.isDirectory()) problems.push(", 'linkOnTheWay', 'a symbolic link on the way'],
      ["  if (!leaf.isSocket()) problems.push(", 'notASocket', 'a leaf that is not a socket'],
    ]) {
      const mp = await mutantOf(needle, `${needle.replace(/\S.*$/, '')}if (false) problems.push(`);
      bite(`mutation: without the check, ${what} is accepted`,
        mp !== null && tableProblems((p, o) => mp.m.pathProblemsWith(p, { trustedUid: 0, ...o }), defect).length === 0);
      await mp?.done();
    }
    const m8 = await mutantOf('  if (String(derived).toLowerCase() !== id) {', '  if (false) {');
    bite('mutation: without the class-id commitment an answer pairing the executed id with another artifact is used',
       m8 !== null && await problemOf(m8.m.recomputedClassProblem, recomputed({ artifactHash: `0x${'c'.repeat(64)}` })) === null);
    await m8?.done();
    const m9 = await mutantOf("        resolve({ status, stdout: body.toString('utf8'), stderr: reason });",
      "        resolve({ status, stdout: body.toString('utf8'), stderr: '' });");
    let reasonLost = false;
    if (m9 !== null) {
      const srv = await standIn('exit2', '');
      const r = await runWith(m9.m, { socketPath: srv.path, ...trusted })(out({ executedClassId: A }));
      await srv.close();
      reasonLost = !failsWith(() => readAnswers([A], r), /over-long/);
      await m9.done();
    }
    bite('mutation: without the reason the tool\'s stderr is lost from the refusal', reasonLost);
    // The resolver's `=` refusal removed: a copy beside the original (its imports are relative),
    // removed again whatever happens.
    const resolverPath = fileURLToPath(new URL('./resolve-frozen-artifacts.mjs', import.meta.url));
    const resolverText = _rfs(resolverPath, 'utf8');
    const eqNeedle = "if (argv.some((a) => a.startsWith('--recompute-socket='))) {";
    let eqIgnored = false;
    if (resolverText.split(eqNeedle).length === 2) {
      const mpath = join(dirname(resolverPath), `.mutant-resolve-${process.pid}.mjs`);
      try {
        await writeFile(mpath, resolverText.replace(eqNeedle, 'if (false) {'));
        const r = spawnSync(process.execPath, [mpath, '--recompute-socket=/run/blocktracer-recompute/x.sock'], { encoding: 'utf8' });
        eqIgnored = !/--recompute-socket/.test(r.stderr);
      } finally { await rm(mpath, { force: true }); }
    }
    bite('mutation: without the `=` refusal the resolver runs on as if no recomputer were named', eqIgnored);
    const m10 = await mutantOf('  if (extra.length > 0) {', '  if (false) {');
    let extraTaken = false;
    if (m10 !== null) {
      try { m10.m.socketRecomputer({ socketPath: '/run/x.sock', trustedUid: process.getuid() }); extraTaken = true; } catch { /* refused */ }
      await m10.done();
    }
    bite('mutation: without the option check socketRecomputer takes a trustedUid', extraTaken);
    const m11 = await mutantOf('  constructor(message) { super(printable(message)); this.name = \'RecomputeFailed\'; }',
      '  constructor(message) { super(message); this.name = \'RecomputeFailed\'; }');
    let rawEsc = false;
    if (m11 !== null) {
      try { throw new m11.m.RecomputeFailed('stand-in: \x1b]0;x\x07 \u202e'); } catch (e) { rawEsc = controls.test(e.message); }
      await m11.done();
    }
    bite('mutation: without the escaping a control sequence from the tool reaches the terminal raw', rawEsc);
    const m7 = await mutantOf('      if (again.dev !== before.dev || again.ino !== before.ino) {', '      if (false) {');
    let swapAccepted = false;
    if (m7 !== null) {
      looks = 0;
      const srv = await standIn('good', out(good(A)));
      try { await runWith(m7.m, { socketPath: srv.path, ...swapped })(out({ executedClassId: A })); swapAccepted = true; } catch { /* refused */ }
      await srv.close();
      await m7.done();
    }
    bite('mutation: without the second look a socket swapped after the check is used', swapAccepted);
    await rm(sdir, { recursive: true, force: true });
  }
  // 229 before the source scan. +2: no tools/chain text file holds a raw bidi, separator or C1
  // character, and a planted one is found.
  {
    // NO SOURCE HIDES WHAT IT SAYS. A raw bidirectional control (U+202A-202E, U+2066-2069,
    // U+200E/F, U+061C), a line or paragraph separator (U+2028/9) or a C1 control in a source
    // file can make a reviewer's display of a line differ from what runs (the "Trojan Source"
    // attack, CVE-2021-42574, https://trojansource.codes/). Every such character in every TEXT
    // file under tools/chain, tracked or not, must be written as an escape. A BINARY file (a NUL
    // in its first 8 KiB, or the gzip magic) is not text and is not scanned; each one is NAMED in
    // the result below, so an exclusion is never silent. The set is spelled by code point here,
    // so this file stays free of the characters too.
    const repoTop = fileURLToPath(new URL('../..', import.meta.url));
    const hidden = new RegExp('[\\u0080-\\u009f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]', 'gu');
    const isBinary = (b) => b.subarray(0, 8192).includes(0) || (b[0] === 0x1f && b[1] === 0x8b);
    const scan = () => {
      const files = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', 'tools/chain'],
        { encoding: 'utf8', cwd: repoTop }).stdout.split('\n').filter((f) => f && existsSync(join(repoTop, f)));
      const text = [], binary = [], found = [];
      for (const f of files) {
        const bytes = _rfs(join(repoTop, f));
        if (isBinary(bytes)) { binary.push(f); continue; }
        text.push(f);
        bytes.toString('utf8').split('\n').forEach((line, i) => {
          for (const m of line.matchAll(hidden)) found.push(`${f}:${i + 1} U+${m[0].codePointAt(0).toString(16).padStart(4, '0')}`);
        });
      }
      return { text, binary, found };
    };
    const now = scan();
    console.error(`  source scan: ${now.text.length} text files, binary files not scanned: `
      + `${now.binary.length === 0 ? 'none' : now.binary.join(', ')}`);
    if (now.found.length > 0) console.error(`  raw characters: ${now.found.join(', ')}`);
    ck(`no tools/chain text file holds a raw bidi control, line or paragraph separator or C1 control `
       + `(${now.text.length} text files scanned, this one among them; binary, named above: ${now.binary.length})`,
       now.found.length === 0 && now.text.length > 100 && now.text.includes('tools/chain/replay-selftest.mjs'));
    const plantName = `tools/chain/lib/.plant-${process.pid}.mjs`;
    let caught = false;
    try {
      await writeFile(join(repoTop, plantName), `export const x = 'a${String.fromCodePoint(0x202e)}b';\n`);
      caught = scan().found.includes(`${plantName}:1 U+202e`);
    } finally { await rm(join(repoTop, plantName), { force: true }); }
    bite('mutation: an untracked source with a raw U+202E planted in it is found', caught);
  }
  console.error('\ncase 20 — a traced row names its files\' exact bytes (S5-CONTAINER-BYTES)');
  {
    const { createHash } = await import('node:crypto');
    const sha = (b) => createHash('sha256').update(b).digest('hex');
    const both = fileDigests(Buffer.from('CT'), Buffer.from('{"bundles":[]}'));
    ck('the container and the sources file each get the sha256 of their bytes',
       both.containerSha256 === sha('CT') && both.sourcesSha256 === sha('{"bundles":[]}'));
    const noSrc = fileDigests(Buffer.from('CT'), null);
    ck('with no sources file there is no sourcesSha256 (a reader then takes any sources file as not the row\'s)',
       noSrc.containerSha256 === sha('CT') && !('sourcesSha256' in noSrc));
    const src = await readFile(new URL('./lib/replay.mjs', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('export async function replayTransaction'));
    ck('replayTransaction states them on every traced row, from the bytes it measured containerBytes from',
       /let ctBuf = onDisk \? await readFile\(ctPath\) : null;\s*const bytes = ctBuf \? ctBuf\.length : 0;/.test(body)
       && /if \(onDisk && decided\.replayed\) \{\s*await convertToMetaDat7\(metaDatV7, ctPath, ctRelative \?\? ctPath\);\s*ctBuf = await readFile\(ctPath\);\s*decided\.containerBytes = ctBuf\.length;\s*\}/.test(body)
       && /if \(decided\.replayed\) \{[\s\S]{0,900}Object\.assign\(decided, fileDigests\(ctBuf, sourcesPath && existsSync\(sourcesPath\) \? await readFile\(sourcesPath\) : null\)\);/.test(body));
  }
  console.error('\ncase 21 — the container is converted to meta.dat 7 before it is stated');
  {
    const { createHash } = await import('node:crypto');
    const sha = (b) => createHash('sha256').update(b).digest('hex');
    const ct6 = Buffer.alloc(64, 0x41);
    Buffer.from([0xc0, 0xde, 0x72, 0xac, 0xe2]).copy(ct6, 0); ct6[5] = 6; ct6[16] = 1; ct6[STUB_META_AT] = 6;
    await writeFile(join(dir, 'ct21.bytes'), ct6);
    const payload = JSON.stringify({ l2BlockNumber: 13, txIndexInBlock: 0, preStateReadAt: 12,
      contractReferenceBlock: 12, rounds: 1, seedSize: 64, instructionsExecuted: 7,
      published: { revertCode: 0 }, replayed: { revertCode: 0 },
      verdict: { reproduced: true, matched: 1, mismatched: 0 }, mismatches: [],
      recording: { bytes: 64, steps: 7, logEvents: 6 }, roots: {}, rootsAnyAgree: true, skipped: [] });
    const drv = join(dir, 'stub-driver-21');
    await writeFile(drv, `#!/bin/sh\nct=""\nwhile [ "$#" -gt 0 ]; do\n  [ "$1" = "--ct" ] && ct="$2"\n  shift\ndone\n`
      + `cat '${join(dir, 'ct21.bytes')}' > "$ct"\ncat <<'JSON'\n${payload}\nJSON\nexit 0\n`);
    await chmod(drv, 0o755);
    const replay = (tag, metaDatV7) => replayTransaction({ nodeBin: drv, runtime: dir, url: 'http://unused',
      txHash: '0x21', blockNumber: 13, ctPath: join(dir, `ct21-${tag}.ct`), ctRelative: 'ct/0x21.ct',
      sourcesPath: join(dir, `src21-${tag}.json`), sourcesRelative: 'sources/0x21.json', avm: drv, ctWriter: drv, metaDatV7 });
    const ok = await replay('ok', CONV);
    const onDisk = await readFile(join(dir, 'ct21-ok.ct'));
    ck('a traced row states the converted container: the file is meta.dat 7 and the digest and size are of those bytes',
       ok.replayed === true && onDisk[STUB_META_AT] === 7 && ok.containerSha256 === sha(onDisk)
       && ok.containerSha256 !== sha(ct6) && ok.containerBytes === onDisk.length);
    let missing = null;
    try { await replay('none', undefined); } catch (e) { missing = e; }
    ck('with no converter a replay is not started: replayTransaction refuses (RangeError), the driver is never run',
       missing instanceof RangeError && /metaDatV7/.test(missing.message) && !existsSync(join(dir, 'ct21-none.ct')));
    let failedConv = null;
    try { await replay('fails', writeMetaDatV7Stub(dir, { fail: true })); } catch (e) { failedConv = e; }
    ck('a conversion that fails is ContainerConversionFailed, naming the tool and its words, never a traced row',
       failedConv instanceof ContainerConversionFailed && /exited 1/.test(failedConv.message)
       && /not a compact container/.test(failedConv.message));
    ck('the start-up check names the converter when none is given, and accepts one that exists',
       /--meta-dat-v7/.test(metaDatV7Problem('') ?? '') && /does not exist/.test(metaDatV7Problem(join(dir, 'nope')) ?? '')
       && metaDatV7Problem(CONV) === null);
    // THE CLIs REFUSE TO START without it (exit 2, the sentence): run for real, no node asked.
    const here = dirname(fileURLToPath(import.meta.url));
    const fc = spawnSync(process.execPath, [join(here, 'follow-chain.mjs'), '--runtime', dir, '--avm', drv, '--ct-writer', drv,
      '--url', 'http://127.0.0.1:9', '--snapshot', join(dir, 'fc21')], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
    ck('follow-chain refuses to start with no converter (exit 2, naming --meta-dat-v7)',
       fc.status === 2 && /no meta\.dat 7 converter: give --meta-dat-v7/.test(fc.stderr));
    // STARTED BARE, IT NAMES THE WHOLE LIST: a person learns every missing argument from one attempt.
    const bare = spawnSync(process.execPath, [join(here, 'follow-chain.mjs')],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
    ck('follow-chain started with no arguments names every missing one at once (exit 2)',
       bare.status === 2 && ['--runtime <', '--avm <avm.wasm>', '--ct-writer <', '--meta-dat-v7 PATH']
         .every((x) => bare.stderr.includes(x)));
  }
  await rm(convDir, { recursive: true, force: true });
  expectCount(240);
  if (failed) {
    console.error(`\nFAIL — ${failed} problem(s)`);
    return 1;
  }
  console.error('\nPASS — the verdict rule bites on every arm');
  return 0;
}

// A RUN THAT NEVER REACHES ITS VERDICT FAILS. If main() never settles (an awaited promise nothing
// will settle), Node exits when its event loop is empty, with code 0 and no verdict printed, and a
// caller would read that as a pass. This default stands until main() returns its own code.
process.exitCode = 3;
main().then((c) => process.exit(c)).catch((e) => {
  console.error(`replay-selftest: ${e.stack ?? e.message}`);
  process.exit(2);
});
