#!/usr/bin/env node
// Selftest for the follower's re-run of a raced publish (SEC-962).
//
// `blocktracer-publish` exits 4 when it switched the chain and then found that a
// concurrent publish had changed a source pointer it wrote. `ingest-range.mjs` marks the
// range `publishRaced`, and `follow-to-tip.mjs` plans that range again before any new one
// (`racedRange`). Pure: a made-up ledger, no node and no child process.
import { racedRange, EXIT_PUBLISH_RACED, EXIT_CAUGHT_UP } from './follow-to-tip.mjs';
import { useMetaDatV7Stub } from './lib/meta-dat-v7-stub.mjs';
// The replaying tools this runs as children refuse to start without a meta.dat 7 converter.
useMetaDatV7Stub();

let ran = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  ran += 1;
  if (cond) { console.log(`  ok   ${name}`); return; }
  failed += 1;
  console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ''}`);
};

const ledger = { ranges: { '000000001-000000100': {}, '000000101-000000200': { publishRaced: true },
                           '000000201-000000300': { publishRaced: true } } };
const p = racedRange(ledger);
ok('a range marked publishRaced is planned again, the lowest first',
  p && p.kind === 'range' && p.from === 101 && p.to === 200 && p.rerun === true, JSON.stringify(p));
ok('a ledger with no raced range plans nothing here, so the ordinary plan runs',
  racedRange({ ranges: { '000000001-000000100': { publishRaced: false } } }) === null);
ok('an empty ledger plans no re-run', racedRange({}) === null && racedRange(null) === null);
ok('the raced status is 4, distinct from refused, usage and caught-up',
  EXIT_PUBLISH_RACED === 4 && ![0, 1, 2, EXIT_CAUGHT_UP].includes(EXIT_PUBLISH_RACED));

console.log(`\nfollow-to-tip-raced-selftest: ${ran} arm(s), ${failed} failure(s)`);
process.exit(failed === 0 && ran === 4 ? 0 : 1);
