#!/usr/bin/env node
// reverify-report.mjs — the read-back of the daily FULL store-body re-verify
// (Chain-Data-Ingestion §6.2 ③b). Read-only; no root, no credential.
//
//   node tools/chain/reverify-report.mjs --dir /var/lib/blocktracer-reverify
//        --chain aztec-mainnet [--chain aztec-testnet]... [--max-age-hours 26] [--record-owner USER|UID]
//        [--expect-from-block N [--expect-history NAME]... [--expect-redecided NAME]...
//         [--expect-min-rows N]]
//
// One line per chain: GREEN, or INCIDENT with every flag (lib/reverify-record.mjs judgeRecord):
// MISSING, UNREADABLE, MALFORMED, REFUSED, FAILED, EMPTY, MISSED (older than --max-age-hours),
// FUTURE, COVERAGE. A person runs it over ssh. The site tick runs it for its own chain as its first
// check, with --expect-from-block and the sets it is about to publish, and refuses to publish
// unless it exits 0: a run that covered other sets or another start block is an incident.
// With --expect-from-block the sets are compared EXACTLY (no --expect-history means "none").
// Every printed line is plain ASCII: nothing a record holds can drive the terminal.
// --record-owner names the account that writes the records (default: the running one): the record
// root and everything below it must be owned by it, and none of it may be sticky or writable by
// group or others.
//
// Exit codes: 0 every chain GREEN; 1 an INCIDENT on any chain; 2 usage.

import { judgeRecord, DEFAULT_MAX_AGE_HOURS, isChainName, printable, SET_RE, ownerUid }
  from './lib/reverify-record.mjs';

const isCount = (v) => /^\d{1,12}$/.test(v ?? '');

export function report(argv, { now = Date.now(), log = console.log } = {}) {
  const say = (s) => log(printable(s));
  let dir = null; const chains = []; let maxAgeHours = DEFAULT_MAX_AGE_HOURS;
  let fromBlock = null, minRows = null; const history = [], redecided = [];
  let uid = process.getuid();
  for (let i = 0; i < argv.length; i++) {
    const [k, v] = [argv[i], argv[i + 1]];
    if (k === '--dir' && v) { dir = v; i++; }
    else if (k === '--chain' && v) { chains.push(v); i++; }
    else if (k === '--max-age-hours' && v) { maxAgeHours = Number(v); i++; }
    else if (k === '--record-owner' && v && ownerUid(v) !== null) { uid = ownerUid(v); i++; }
    else if (k === '--expect-from-block' && isCount(v)) { fromBlock = Number(v); i++; }
    else if (k === '--expect-min-rows' && isCount(v)) { minRows = Number(v); i++; }
    else if (k === '--expect-history' && SET_RE.test(v ?? '')) { history.push(v); i++; }
    else if (k === '--expect-redecided' && SET_RE.test(v ?? '')) { redecided.push(v); i++; }
    else { say(`reverify-report: unknown or invalid argument ${JSON.stringify(k)}`); return 2; }
  }
  const expectsSets = history.length || redecided.length || minRows !== null;
  if (!dir || !chains.length || !chains.every(isChainName)
      || !(Number.isFinite(maxAgeHours) && maxAgeHours > 0 && maxAgeHours <= DEFAULT_MAX_AGE_HOURS)
      || (expectsSets && fromBlock === null) || (fromBlock !== null && chains.length !== 1)) {
    say('usage: reverify-report.mjs --dir DIR --chain CHAIN [--chain CHAIN]... '
      + `[--max-age-hours H (0 < H <= ${DEFAULT_MAX_AGE_HOURS})] [--record-owner USER|UID] `
      + '[--expect-from-block N [--expect-history NAME]... [--expect-redecided NAME]... [--expect-min-rows N]] '
      + '(the --expect-* flags need --expect-from-block and exactly one --chain)');
    return 2;
  }
  const expect = fromBlock === null ? null : { fromBlock, history, redecided, minRows: minRows ?? 1 };
  let incident = false;
  for (const chain of chains) {
    const v = judgeRecord(dir, chain, { now, maxAgeHours, expect, uid });
    const r = v.record;
    const facts = r ? [`ended=${r.endedAt}`, `age=${((now - Date.parse(r.endedAt)) / 3.6e6).toFixed(1)}h`,
      `exit=${r.exitCode}`, `generation=${r.generation ?? 'none'}`, `fromBlock=${r.fromBlock ?? 'none'}`,
      `blocks=${r.range ? `${r.range.fromBlock}-${r.range.toBlock}` : 'none'}`,
      `sets=${r.sets.history.length}h+${r.sets.redecided.length}r`,
      r.traceFiles ? `traceFiles=${r.traceFiles.checked} checked, ${r.traceFiles.noDigest} NOT CHECKED (no digest)` : 'traceFiles=not counted',
      `storeBodyRows=${r.storeBodyRows}`, `refused=${r.refusalCount}`,
      `verifier=${r.verifier?.rev ?? 'none'}`, expect ? 'coverage=checked' : 'coverage=unchecked',
      `start=${r.recordStart ?? 'none'}`, `continuityFrom=${r.continuityFrom ?? 'none'}`,
      `historyBelowStart=${r.historyBelow ?? 'none'}`] : [];
    if (v.green) { say(`${chain} GREEN ${facts.join(' ')}`); continue; }
    incident = true;
    say(`${chain} INCIDENT ${v.flags.join(',')} ${facts.join(' ')}`.trimEnd());
    for (const d of v.detail) say(`  ${d}`);
    for (const x of r?.refusals ?? []) say(`  refused ${x.txHash} block ${x.blockNumber}: ${x.why}`);
    if (r && r.refusalCount > r.refusals.length) say(`  ... and ${r.refusalCount - r.refusals.length} more`);
  }
  return incident ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { process.exit(report(process.argv.slice(2))); }
  catch (e) { console.log(printable(`reverify-report: INCIDENT ${e?.name}: ${e?.message}`)); process.exit(1); }
}
