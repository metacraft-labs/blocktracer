// reverify-record.mjs — the result record of the daily FULL store-body re-verify, and the verdict
// a reader takes from it (Chain-Data-Ingestion §6.2 ③b).
//
// One writer: `site-publish.mjs reverify`, which writes a record on EVERY run, whatever its outcome,
// to <dir>/<chain>/runs/<endedAt>.json and then <dir>/<chain>/last.json, each to a temporary file
// in the same directory and then renamed, so a reader never sees a partial record. Mode 0644: the
// record names transactions, blocks, sets by basename and the verifier's identity; it carries no
// credential and no path.
//
// Two readers: `reverify-report.mjs` (a person over ssh), and the site tick, which runs that
// reporter as its first check and refuses to publish on anything but GREEN. So the verdict is
// strict: a record that is missing, unreadable, malformed, for another chain, refused, failed,
// older than the allowed age or dated in the future is an INCIDENT.

import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync,
         writeSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

export const REVERIFY_FORMAT = 'blocktracer/reverify-result@1';
/** A record lists at most this many refused rows; `refusalCount` is the whole count. */
export const MAX_LISTED_REFUSALS = 20;
/** A day's timer plus slack: a record older than this is a MISSED run. */
export const DEFAULT_MAX_AGE_HOURS = 26;
/** Clock skew a record may be ahead of the reader by before it counts as dated in the future. */
const FUTURE_SLACK_MS = 5 * 60 * 1000;
const MAX_RECORD_BYTES = 1 << 20;

const CHAIN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TX_RE = /^0x[0-9a-f]{64}$/;
const SET_RE = /^[A-Za-z0-9._-]{1,128}$/;

export class RecordDirRefused extends Error {
  constructor(msg) { super(msg); this.name = 'RecordDirRefused'; this.exitCode = 74; }
}

export const isChainName = (c) => typeof c === 'string' && CHAIN_RE.test(c);

/** `2026-12-22T03:10:00.000Z` -> `2026-12-22T03-10-00.000Z`: a file name with no colon. */
const datedName = (iso) => `${iso.replace(/:/g, '-')}.json`;

function writeAtomic(dir, name, text) {
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  const fd = openSync(tmp, 'wx', 0o644);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  chmodSync(tmp, 0o644); // the unit's umask must not narrow it: the reader is another account
  renameSync(tmp, join(dir, name));
}

/**
 * Write `record` as <dir>/<chain>/runs/<endedAt>.json, then as <dir>/<chain>/last.json, each
 * atomically. The chain directory must not be a symlink.
 */
export function writeReverifyRecord(dir, record) {
  if (!isChainName(record.chain)) throw new RecordDirRefused(`chain name ${JSON.stringify(record.chain)} is not [a-z0-9-]`);
  const chainDir = join(dir, record.chain);
  mkdirSync(join(chainDir, 'runs'), { recursive: true, mode: 0o755 });
  for (const d of [chainDir, join(chainDir, 'runs')]) {
    const st = lstatSync(d);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new RecordDirRefused(`${d} is not a plain directory`);
  }
  const text = JSON.stringify(record, null, 1) + '\n';
  writeAtomic(join(chainDir, 'runs'), datedName(record.endedAt), text);
  writeAtomic(chainDir, 'last.json', text);
  return join(chainDir, 'last.json');
}

const isInt = (x) => Number.isSafeInteger(x) && x >= 0;
const isIso = (x) => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(x)
  && Number.isFinite(Date.parse(x));

/** The problems with a parsed record's SHAPE, or [] when it is well formed. */
export function recordProblems(r, chain) {
  const p = [];
  if (r === null || typeof r !== 'object' || Array.isArray(r)) return ['not a JSON object'];
  if (r.format !== REVERIFY_FORMAT) p.push(`format is ${JSON.stringify(r.format)}, not ${REVERIFY_FORMAT}`);
  if (r.chain !== chain) p.push(`names chain ${JSON.stringify(r.chain)}, not ${chain}`);
  if (!isIso(r.startedAt)) p.push('startedAt is not an ISO UTC time');
  if (!isIso(r.endedAt)) p.push('endedAt is not an ISO UTC time');
  if (isIso(r.startedAt) && isIso(r.endedAt) && Date.parse(r.startedAt) > Date.parse(r.endedAt)) p.push('startedAt is after endedAt');
  if (!Number.isSafeInteger(r.exitCode) || r.exitCode < 0 || r.exitCode > 255) p.push('exitCode is not 0..255');
  if (!isInt(r.storeBodyRows)) p.push('storeBodyRows is not a count');
  if (!isInt(r.refusalCount)) p.push('refusalCount is not a count');
  if (!Array.isArray(r.refusals) || r.refusals.length > MAX_LISTED_REFUSALS
      || r.refusals.some((x) => !x || !TX_RE.test(x.txHash ?? '') || !isInt(x.blockNumber) || typeof x.why !== 'string')) {
    p.push('refusals is not a list of {txHash, blockNumber, why}');
  } else if (isInt(r.refusalCount) && r.refusals.length !== Math.min(r.refusalCount, MAX_LISTED_REFUSALS)) {
    p.push('refusals does not list the first refusalCount rows');
  }
  if (r.range !== null && !(r.range && isInt(r.range.fromBlock) && isInt(r.range.toBlock) && r.range.fromBlock <= r.range.toBlock)) {
    p.push('range is not {fromBlock <= toBlock} or null');
  }
  if (!r.sets || !Array.isArray(r.sets.history) || !Array.isArray(r.sets.redecided)
      || [...(r.sets?.history ?? []), ...(r.sets?.redecided ?? [])].some((s) => typeof s !== 'string' || !SET_RE.test(s))) {
    p.push('sets is not {history: [name], redecided: [name]}');
  }
  if (r.error !== null && (typeof r.error !== 'string' || !/^[A-Za-z0-9_]{1,64}$/.test(r.error))) p.push('error is not a name or null');
  // A GREEN run must have covered something, with a verifier, and refused nothing.
  if (r.exitCode === 0) {
    if (r.refusalCount !== 0) p.push('exitCode 0 with refusals');
    if (r.error !== null) p.push('exitCode 0 with an error');
    if (r.range === null) p.push('exitCode 0 over no range');
    if (!r.verifier || typeof r.verifier.rev !== 'string') p.push('exitCode 0 with no verifier');
  }
  return p;
}

/**
 * The verdict on <dir>/<chain>/last.json at `now`: { chain, green, flags: [..], record }.
 * flags: MISSING, UNREADABLE, MALFORMED, REFUSED, FAILED, MISSED, FUTURE. GREEN iff no flag.
 */
export function judgeRecord(dir, chain, { now = Date.now(), maxAgeHours = DEFAULT_MAX_AGE_HOURS } = {}) {
  const out = { chain, green: false, flags: [], record: null, detail: [] };
  const flag = (f, d) => { out.flags.push(f); if (d) out.detail.push(d); };
  if (!isChainName(chain)) { flag('MALFORMED', `chain name ${JSON.stringify(chain)} is not [a-z0-9-]`); return out; }
  const f = join(dir, chain, 'last.json');
  let st;
  try { st = lstatSync(f); } catch (e) {
    flag(e.code === 'ENOENT' ? 'MISSING' : 'UNREADABLE', `${f}: ${e.code ?? e.name}`);
    return out;
  }
  if (!st.isFile()) { flag('UNREADABLE', `${f} is not a regular file`); return out; }
  if (st.size > MAX_RECORD_BYTES) { flag('UNREADABLE', `${f} is ${st.size} bytes`); return out; }
  let r;
  try { r = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { flag('UNREADABLE', `${f}: ${e.name}`); return out; }
  const problems = recordProblems(r, chain);
  if (problems.length) { flag('MALFORMED', problems.join('; ')); return out; }
  out.record = r;
  if (r.refusalCount > 0) flag('REFUSED', `${r.refusalCount} store-body row(s) did not verify`);
  if (r.exitCode !== 0) flag('FAILED', `exit ${r.exitCode}${r.error ? ` (${r.error})` : ''}`);
  const ended = Date.parse(r.endedAt);
  if (ended > now + FUTURE_SLACK_MS) flag('FUTURE', `ended ${r.endedAt}, after now`);
  else if (now - ended > maxAgeHours * 3600 * 1000) flag('MISSED', `no run in ${maxAgeHours} h; last ended ${r.endedAt}`);
  out.green = out.flags.length === 0;
  return out;
}
