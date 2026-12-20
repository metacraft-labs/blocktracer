#!/usr/bin/env node
// migrate-retired-values.mjs — bring a committed `@3` capture forward to `@4`, where it can be.
//
//   node tools/chain/migrate-retired-values.mjs [--write | --check] [<snapshot-dir> …]
//
// ── WHAT `@4` ASKS, AND WHAT THIS TOOL CHECKS ─────────────────────────────────────────
//
// `blocktracer/chain-snapshot@4` is `@3` plus ONE PROHIBITION (Data-Contract.md §5.2a,
// L6, intra-block replay): no row carries `outcome` or `refusalReason`
// `not-first-in-block`, the member retired once the runtime replays a transaction at any
// index of its block. So an `@3` capture meets `@4` exactly when none of its rows carries a
// value `@4` prohibits, and this tool stamps `@4` over such a file and over nothing else.
// The check is `snapshot-format.mjs retiredRows`, the producers' own gate, so a file this
// tool promotes is one every `@4` writer would also have written.
//
// ── WHAT IT DOES NOT DO ───────────────────────────────────────────────────────────────
//
//   * IT NEVER REWRITES A ROW. A capture whose rows carry `not-first-in-block` is HELD AT
//     `@3` BY ITS CONTENT, and that is §5.2a's rule, not this tool's choice: "`@1`, `@2` and
//     `@3` stay readable and are read whole … no older snapshot or sealed history is
//     rewritten", and such a row is replaced only by a ⑥ re-decided set. Re-deciding a row
//     here would invent an outcome nobody replayed. Such a file is reported and is not a
//     problem: the run exits 0.
//   * IT PROMOTES FROM `@3` ONLY. `@4` is `@3`'s members plus the prohibition, and this
//     tool checks only the prohibition; an `@1`/`@2` file's next step is
//     `migrate-refusal-reasons.mjs` or `migrate-chain-facts.mjs`, and a held-out `@1`
//     subject is never promoted by any tool (§5.2a).
//   * IT CHANGES THE `format` LINE AND NOTHING ELSE. The token is replaced in the file's
//     own text rather than by re-serialising it, so a 40,000-line capture keeps every other
//     byte and the diff is the one line that matters. A file whose text does not hold the
//     token exactly once is refused rather than guessed at.
//
// Dry by default. `--check` exits 1 when any file would change, for a gate; `--write` writes.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { assertPublishableProvenance } from './lib/publishable.mjs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SNAPSHOT_FORMAT, STATED_FACTS_FORMAT, assertReadableSnapshotFormat, retiredRows,
         assertWritableSnapshot }
  from './lib/snapshot-format.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The committed captures at `@3` when `@4` was introduced: the ones CPC-7 moved to `@3`. */
const DEFAULT_DIRS = Object.freeze([
  'client/fixtures/chain/aztec',
  'client/fixtures/chain/aztec-testnet',
  'client/fixtures/chain/aztec-testnet-frames',
  'conformance-kit/template/complete',
  'conformance-kit/template/minimal',
  'conformance-kit/template/version-ordered',
  'fixtures/chain-health/readable-container',
]);

const argv = process.argv.slice(2);
const write = argv.includes('--write');
const check = argv.includes('--check');
const dirs = argv.filter((a) => !a.startsWith('--'));
// `resolve`, so an absolute directory names itself and a relative one is the repository's.
const targets = (dirs.length ? dirs : DEFAULT_DIRS).map((d) => resolve(root, d));

let wouldChange = 0, heldByContent = 0, already = 0, problems = 0;
const say = (s) => console.error(s);

for (const dir of targets) {
  const rel = relative(root, dir) || '.';
  const p = join(dir, 'snapshot.json');
  if (!existsSync(p)) { problems++; say(`PROBLEM  ${rel}/snapshot.json does not exist`); continue; }
  let text, snap;
  try { text = readFileSync(p, 'utf8'); snap = JSON.parse(text); } catch (e) {
    problems++; say(`PROBLEM  ${rel}/snapshot.json did not parse: ${e.message}`); continue;
  }
  try { assertReadableSnapshotFormat(snap.format, p); } catch (e) {
    problems++; say(`PROBLEM  ${e.message}`); continue;
  }
  if (snap.format === SNAPSHOT_FORMAT) { already++; say(`${rel}: already ${SNAPSHOT_FORMAT}`); continue; }
  if (snap.format !== STATED_FACTS_FORMAT) {
    say(`${rel}: LEFT AT ${snap.format} — only ${STATED_FACTS_FORMAT} is promoted here`);
    continue;
  }
  const hits = retiredRows(snap, SNAPSHOT_FORMAT);
  if (hits.length > 0) {
    heldByContent++;
    say(`${rel}: HELD AT ${snap.format} BY ITS CONTENT — ${hits.length} row value(s) carry `
      + `${[...new Set(hits.map((h) => h.value))].join(', ')}, which ${SNAPSHOT_FORMAT} `
      + `prohibits (first: ${hits[0].txHash}, block ${hits[0].blockNumber}, index `
      + `${hits[0].txIndexInBlock}). Read whole under ${snap.format} and replaced only by a `
      + `re-decided set; never rewritten (Data-Contract.md §5.2a).`);
    continue;
  }
  const quoted = JSON.stringify(STATED_FACTS_FORMAT);
  const at = text.split(`"format": ${quoted}`).length - 1;
  if (at !== 1) {
    problems++;
    say(`PROBLEM  ${rel}/snapshot.json holds \`"format": ${quoted}\` ${at} time(s), not once; `
      + 'refused rather than re-serialised');
    continue;
  }
  // The writer gates over what this tool is about to write: `@4`, no retired value.
  assertWritableSnapshot({ ...snap, format: SNAPSHOT_FORMAT }, p);
  wouldChange++;
  say(`${rel}: ${STATED_FACTS_FORMAT} -> ${SNAPSHOT_FORMAT} — no row carries a retired value`);
  // §4.9, the write-time gate, over the PARSED result: this tool rewrites one token of the
  // text in place, so the two legacy members the gate would drop stay as they were; anything
  // else URL-ish is refused.
  assertPublishableProvenance(JSON.parse(text), 'tools/chain/migrate-retired-values.mjs');
  if (write) {
    writeFileSync(p, text.replace(`"format": ${quoted}`,
                                  `"format": ${JSON.stringify(SNAPSHOT_FORMAT)}`));
  }
}

say(`\n${wouldChange} ${write ? 'promoted' : 'would be promoted'}, ${heldByContent} held at `
  + `${STATED_FACTS_FORMAT} by content, ${already} already ${SNAPSHOT_FORMAT}, ${problems} problem(s)`);
process.exit(problems > 0 ? 2 : (check && wouldChange > 0 ? 1 : 0));
