#!/usr/bin/env node
// redecide-conversion-selftest.mjs — ingest-range's replay when the meta.dat 7 conversion is
// refused, the publisher a re-decide does not need, and the compact threshold it uses when none
// is given (Chain-Data-Ingestion §6.2 ⑥). Offline: no node is reached (the one CLI run points
// at a closed loopback port and stops there), no runtime runs.
//
//   A. A refused conversion leaves the row EXACTLY as it was found: not attempted, with its own
//      reason. Before this, decideRow had cleared the row's judgement (reason included) and
//      returned, so the re-decide's next save() threw UnexplainedAbsence and the run exited 1.
//   B. A re-decide needs no publisher (it writes a set under --out and publishes nothing).
//   C. The default --compact-threshold is one meta-dat-v7 accepts: with 0 ("never compact") the
//      container is version 5, the converter refuses it, and no replayed row is ever traced.
//
// Run: node tools/chain/redecide-conversion-selftest.mjs
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { keepRowAsFound, CONVERTIBLE_COMPACT_THRESHOLD, JUDGEMENT_FIELDS } from './lib/replay.mjs';
import { pendingRedecision } from './lib/redecided-set.mjs';
import { assertRefusalsAreClosed } from './lib/refusal.mjs';

const EXPECTED = 14;
const HERE = dirname(fileURLToPath(import.meta.url));
let asserted = 0, failed = 0;
const ok = (cond, what) => {
  asserted++;
  if (cond) console.log(`  ok    ${what}`);
  else { failed++; console.log(`  FAIL  ${what}`); }
};
const throwsName = (f, name) => { try { f(); return false; } catch (e) { return e?.name === name || e?.constructor?.name === name; } };

// ── A. the row as found ─────────────────────────────────────────────────────────────────────
console.log('A. a refused conversion leaves the row exactly as it was found');
const published = {
  txHash: `0x${'2a'.repeat(32)}`, blockNumber: 116448, txIndexInBlock: 0, revertCode: 0,
  executions: [{ selector: 'public' }], bodyRetained: false, effectVisible: true,
  outcome: 'pruned', refusalReason: 'not-attempted',
  reason: 'The node no longer serves this transaction\'s body.',
};
const row = pendingRedecision(structuredClone(published), 'store-unasked', 'redecide-conversion-selftest');
const original = structuredClone(row);
ok(row.outcome === 'not-attempted' && row.refusalReason === 'not-attempted'
   && (() => { try { assertRefusalsAreClosed([row]); return true; } catch { return false; } })(),
   'CONTROL: the pending row is closed (not attempted, with its reason)');
// What decideRow does before a replay (the same list it uses): its judgement fields go, and a
// later step may add others.
const putBack = keepRowAsFound(row);
for (const k of JUDGEMENT_FIELDS) delete row[k];
row.bodyRetained = true;
ok(throwsName(() => assertRefusalsAreClosed([row]), 'UnexplainedAbsence'),
   'CONTROL: the cleared row, kept as it is, is refused as an unexplained absence (the bug)');
putBack();
ok(isDeepStrictEqual(row, original), 'put back: every key as it was found, and no other');
ok((() => { try { assertRefusalsAreClosed([row]); return true; } catch { return false; } })(),
   '…and the row is closed again, so the set can be saved');
{
  const r2 = structuredClone(original);
  const back = keepRowAsFound(r2);
  r2.redecided.at = 'changed';
  back();
  ok(r2.redecided.at === original.redecided.at, 'put back copies: a nested change after keeping is undone');
}

// The tool uses it: the conversion-failed path puts the row back and says so, and the
// re-decide's worker then leaves the set's row alone instead of stamping the work copy.
const SRC = readFileSync(join(HERE, 'ingest-range.mjs'), 'utf8');
const checks = {
  kept: (s) => /async function decideRow\(t, ctx\) \{\n  const \{ proxy \} = ctx;\n  const putBack = keepRowAsFound\(t\);/.test(s),
  putBack: (s) => /if \(decided\.conversionFailed\) \{[\s\S]{0,600}?\n\s*putBack\(\);\n[\s\S]{0,400}?return \{ left: 'container-conversion-failed' \};/.test(s),
  skip: (s) => /if \(r\.stop\) \{ stoppedBy = r\.stop; break; \}\n(?:\s*\/\/[^\n]*\n)*\s*if \(r\.left\) continue;\n(?:\s*\/\/[^\n]*\n)*\s*work\.bodySource = 'store';/.test(s),
  cleared: (s) => s.includes('  for (const k of JUDGEMENT_FIELDS) { // lib/replay.mjs'),
  counted: (s) => /putBack\(\);\n(?:\s*\/\/[^\n]*\n)*\s*ctx\.notConverted\.push\(/.test(s)
    && (s.match(/notConverted: ctx\.notConverted,/g) ?? []).length === 2,
  rewriteSkips: (s) => /if \(t\.refusalReason !== 'not-attempted'\) continue;\n(?:\s*\/\/[^\n]*\n)*\s*if \(unconverted\.has\(t\.txHash\)\) continue;/.test(s),
  noPublisher: (s) => s.includes('publishBinRefusal(publishBin, { publishes: !noPublish && !redecideMode })'),
  defaultThreshold: (s) => s.includes("arg('compact-threshold', process.env.CT_COMPACT_THRESHOLD ?? String(CONVERTIBLE_COMPACT_THRESHOLD))"),
};
const mutants = {
  kept: SRC.replace('  const putBack = keepRowAsFound(t);\n', '  const putBack = () => {};\n'),
  // the conversion branch's own putBack (another branch, a state answer that could not be proven, has its own)
  putBack: SRC.replace(/(if \(decided\.conversionFailed\) \{[\s\S]{0,600}?\n)\s*putBack\(\);\n/, '$1'),
  skip: SRC.replace('      if (r.left) continue;\n', ''),
  cleared: SRC.replace('  for (const k of JUDGEMENT_FIELDS) { // lib/replay.mjs', "  for (const k of ['refusalReason']) {"),
  counted: SRC.replace('    notConverted: ctx.notConverted,\n', ''),
  rewriteSkips: SRC.replace('      if (unconverted.has(t.txHash)) continue;\n', ''),
  noPublisher: SRC.replace('{ publishes: !noPublish && !redecideMode }', '{ publishes: !noPublish }'),
  defaultThreshold: SRC.replace('?? String(CONVERTIBLE_COMPACT_THRESHOLD))', "?? '0')"),
};
ok(checks.kept(SRC) && checks.cleared(SRC) && checks.putBack(SRC) && checks.skip(SRC),
   'ingest-range: decideRow keeps the row first and clears JUDGEMENT_FIELDS; a refused conversion puts it back and returns { left }; the worker skips it before stamping');
ok(checks.counted(SRC) && checks.rewriteSkips(SRC),
   'ingest-range: a row left unconverted is counted (notConverted, in the range and the re-decide summaries), and a stopped range run does not rewrite its sentence as "not reached"');
const FOLLOW = readFileSync(join(HERE, 'follow-chain.mjs'), 'utf8');
const followDefault = (s) => s.includes("arg('compact-threshold', process.env.CT_COMPACT_THRESHOLD ?? String(CONVERTIBLE_COMPACT_THRESHOLD))");
ok(followDefault(FOLLOW) && !followDefault(FOLLOW.replace('?? String(CONVERTIBLE_COMPACT_THRESHOLD))', "?? '0')")),
   'follow-chain, which converts every traced row too, has the same default (and its mutant fails)');
const bad = Object.entries(mutants).filter(([k, m]) => m === SRC || checks[k](m)).map(([k]) => k);
ok(bad.length === 0,
   `MUTANTS: each of the ${Object.keys(mutants).length} changed lines removed or reverted fails its own check${bad.length ? ` — not: ${bad.join(', ')}` : ''}`);

// ── B. no publisher for a re-decide ─────────────────────────────────────────────────────────
console.log('B. a re-decide needs no publisher');
const tmp = mkdtempSync(join(tmpdir(), 'redecide-conv-'));
const conv = join(tmp, 'meta-dat-v7'); writeFileSync(conv, '#!/bin/sh\nexit 1\n'); chmodSync(conv, 0o755);
const NODE = ['--url', 'http://127.0.0.1:9', '--trusted-node', 'http://127.0.0.1:9', '--node-trust', 'operator-run',
              '--meta-dat-v7', conv, '--publish-bin', join(tmp, 'no-publisher')];
const cli = (args) => spawnSync(process.execPath, [join(HERE, 'ingest-range.mjs'), ...args, ...NODE],
  { encoding: 'utf8', timeout: 60_000 });
const re = cli(['--redecide', '--input', join(tmp, 'in'), '--out', join(tmp, 'out')]);
ok(re.status === 2 && !/no publisher/.test(re.stderr) && /getNodeInfo/.test(re.stderr),
   `ingest-range --redecide with no publisher gets past the publisher check and stops at the node (rc ${re.status})`);
const range = cli(['--from', '1', '--to', '2', '--replay', '--state', join(tmp, 'state')]);
ok(range.status === 2 && /no publisher at/.test(range.stderr),
   `CONTROL: a range run that publishes is still refused without a publisher (rc ${range.status})`);
const rangeNoPub = cli(['--from', '1', '--to', '2', '--replay', '--no-publish', '--state', join(tmp, 'state2')]);
ok(!/no publisher/.test(rangeNoPub.stderr) && /getNodeInfo/.test(rangeNoPub.stderr),
   'CONTROL: …and with --no-publish it is not: it too stops at the node');
rmSync(tmp, { recursive: true, force: true });

// ── C. the default compact threshold ────────────────────────────────────────────────────────
console.log('C. the default compact threshold is one the converter accepts');
ok(CONVERTIBLE_COMPACT_THRESHOLD === 1073741824, 'CONVERTIBLE_COMPACT_THRESHOLD is the deployed follower\'s 1 GiB');
ok(checks.noPublisher(SRC) && checks.defaultThreshold(SRC),
   'ingest-range: no publisher for --redecide, and --compact-threshold defaults to CONVERTIBLE_COMPACT_THRESHOLD');

if (asserted !== EXPECTED) { console.log(`FAIL — ${asserted} assertion(s) ran, ${EXPECTED} expected`); process.exit(1); }
if (failed) { console.log(`FAIL — ${failed} assertion(s)`); process.exit(1); }
console.log(`OK — ${asserted}/${EXPECTED}`);
