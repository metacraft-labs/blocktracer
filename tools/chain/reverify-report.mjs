#!/usr/bin/env node
// reverify-report.mjs — the read-back of the daily FULL store-body re-verify
// (Chain-Data-Ingestion §6.2 ③b). Read-only; no root, no credential.
//
//   node tools/chain/reverify-report.mjs --dir /var/lib/blocktracer-reverify
//        --chain aztec-mainnet [--chain aztec-testnet]... [--max-age-hours 26]
//
// One line per chain: GREEN, or INCIDENT with every flag (lib/reverify-record.mjs judgeRecord):
// MISSING, UNREADABLE, MALFORMED, REFUSED, FAILED, MISSED (older than --max-age-hours), FUTURE.
// A person runs it over ssh; the site tick runs it for its own chain as its first check and
// refuses to publish unless it exits 0.
//
// Exit codes: 0 every chain GREEN; 1 an INCIDENT on any chain; 2 usage.

import { judgeRecord, DEFAULT_MAX_AGE_HOURS, isChainName } from './lib/reverify-record.mjs';

export function report(argv, { now = Date.now(), log = console.log } = {}) {
  let dir = null; const chains = []; let maxAgeHours = DEFAULT_MAX_AGE_HOURS;
  for (let i = 0; i < argv.length; i++) {
    const [k, v] = [argv[i], argv[i + 1]];
    if (k === '--dir' && v) { dir = v; i++; }
    else if (k === '--chain' && v) { chains.push(v); i++; }
    else if (k === '--max-age-hours' && v) { maxAgeHours = Number(v); i++; }
    else { log(`reverify-report: unknown argument ${JSON.stringify(k)}`); return 2; }
  }
  if (!dir || !chains.length || !chains.every(isChainName)
      || !(Number.isFinite(maxAgeHours) && maxAgeHours > 0 && maxAgeHours <= DEFAULT_MAX_AGE_HOURS)) {
    log('usage: reverify-report.mjs --dir DIR --chain CHAIN [--chain CHAIN]... '
      + `[--max-age-hours H (0 < H <= ${DEFAULT_MAX_AGE_HOURS})]`);
    return 2;
  }
  let incident = false;
  for (const chain of chains) {
    const v = judgeRecord(dir, chain, { now, maxAgeHours });
    const r = v.record;
    const facts = r ? [`ended=${r.endedAt}`, `age=${((now - Date.parse(r.endedAt)) / 3.6e6).toFixed(1)}h`,
      `exit=${r.exitCode}`, `generation=${r.generation}`,
      `blocks=${r.range ? `${r.range.fromBlock}-${r.range.toBlock}` : 'none'}`,
      `sets=${r.sets.history.length}h+${r.sets.redecided.length}r`,
      `storeBodyRows=${r.storeBodyRows}`, `refused=${r.refusalCount}`,
      `verifier=${r.verifier?.rev ?? 'none'}`] : [];
    if (v.green) { log(`${chain} GREEN ${facts.join(' ')}`); continue; }
    incident = true;
    log(`${chain} INCIDENT ${v.flags.join(',')} ${facts.join(' ')}`.trimEnd());
    for (const d of v.detail) log(`  ${d}`);
    for (const x of r?.refusals ?? []) log(`  refused ${x.txHash} block ${x.blockNumber}: ${x.why}`);
    if (r && r.refusalCount > r.refusals.length) log(`  … and ${r.refusalCount - r.refusals.length} more`);
  }
  return incident ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { process.exit(report(process.argv.slice(2))); }
  catch (e) { console.log(`reverify-report: INCIDENT ${e?.name}: ${e?.message}`); process.exit(1); }
}
