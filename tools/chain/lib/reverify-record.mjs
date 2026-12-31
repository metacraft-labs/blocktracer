// reverify-record.mjs — the result record of the daily FULL store-body re-verify, and the verdict
// a reader takes from it (Chain-Data-Ingestion §6.2 ③b).
//
// One writer: `site-publish.mjs reverify`, which writes a record on EVERY run, whatever its outcome,
// to <dir>/<chain>/runs/<endedAt>.json and then <dir>/<chain>/last.json. Each is written to a
// uniquely named temporary file in the same directory, fsynced, renamed, and the directory fsynced,
// so a reader never sees a partial record. Mode 0644: the record names transactions, blocks, sets by
// basename and the verifier's identity; it carries no credential and no path.
//
// Two readers: `reverify-report.mjs` (a person over ssh), and the site tick, which runs that
// reporter as its first check with what it expects the run to have covered, and refuses to publish
// on anything but GREEN. So the verdict is strict. An INCIDENT is a record that is:
// - missing, unreadable, malformed, or for another chain;
// - reached through a symlink, or a group/other-writable file or directory, anywhere on its path;
// - refused, failed, empty (no store-body row checked), or older than the allowed age;
// - dated in the future;
// - covering other sets or another start block than the reader expects.

import { closeSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync,
         writeSync, chmodSync, readdirSync, constants as fsc } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

export const REVERIFY_FORMAT = 'blocktracer/reverify-result@1';
/** A record lists at most this many refused rows; `refusalCount` is the whole count. */
export const MAX_LISTED_REFUSALS = 20;

/** The closed set of reasons a continuity refusal (exit 67, BlockContinuityRefused) names. */
export const CONTINUITY_REASONS = Object.freeze([
  'no-block', 'bad-height', 'repeated-height', 'below-genesis', 'above-start', 'missing-height',
  'broken-link', 'row-outside', 'record-start-missing', 'start-raised', 'history-uncompleted',
  'floor-absent', 'floor-unreadable', 'floor-exists', 'start-origin-moved', 'lowering-inconsistent',
  'block-transactions-unverifiable', 'block-transactions-missing', 'transaction-row-missing', 'row-not-in-block',
]);
/** A day's timer plus slack: a record older than this is a MISSED run. */
export const DEFAULT_MAX_AGE_HOURS = 26;
/** Clock skew a record may be ahead of the reader by before it counts as dated in the future. */
const FUTURE_SLACK_MS = 5 * 60 * 1000;
const MAX_RECORD_BYTES = 1 << 20;

const CHAIN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TX_RE = /^0x[0-9a-f]{64}$/;
export const SET_RE = /^[A-Za-z0-9._-]{1,128}$/;
const GEN_RE = /^r[0-9a-f]{12}$/;
const IDENT_RE = /^[A-Za-z0-9._/-]{1,128}$/;     // verifier repo, rev, body_store sha256
const WHY_RE = /^[A-Za-z0-9 ._:()/-]{1,80}$/;     // a refusal reason: no control or escape character

export class RecordPathRefused extends Error {
  constructor(msg) { super(msg); this.name = 'RecordPathRefused'; this.exitCode = 74; }
}

export const isChainName = (c) => typeof c === 'string' && CHAIN_RE.test(c);

/** Anything a terminal could take as a control: replaced, so no record can drive the reader's tty. */
export const printable = (s) => String(s).replace(/[^ -~]/g, '?');

/**
 * Why `p` may not be trusted as part of a record path, or null. `kind` is 'dir' or 'file'. A
 * symlink, the wrong kind, or a group/other-writable entry is refused. `stickyOk` (only ABOVE the
 * record root) lets a sticky directory such as /tmp pass, where others cannot replace what is ours.
 * `uid`, when given (from the record root DOWN), is the owner every entry must have: a sticky
 * /tmp lets anyone create a directory, and only its owner says who made it.
 */
function entryProblem(p, kind, { stickyOk = false, uid = null, owners = null } = {}) {
  let st;
  try { st = lstatSync(p); } catch (e) { return e.code === 'ENOENT' ? 'ENOENT' : `${p}: ${e.code ?? e.name}`; }
  if (st.isSymbolicLink()) return `${p} is a symlink`;
  if (kind === 'dir' ? !st.isDirectory() : !st.isFile()) return `${p} is not a ${kind === 'dir' ? 'directory' : 'regular file'}`;
  const sticky = stickyOk && kind === 'dir' && (st.mode & 0o1000);
  if ((st.mode & 0o022) && !sticky) return `${p} is group- or other-writable (mode ${(st.mode & 0o7777).toString(8)})`;
  if (uid !== null && st.uid !== uid) return `${p} is owned by uid ${st.uid}, not ${uid}`;
  if (owners !== null && !owners.includes(st.uid)) return `${p} is owned by uid ${st.uid}, neither root nor the record owner`;
  return null;
}

/**
 * The record root is a real directory owned by `uid` and writable by nobody else (never sticky);
 * every ancestor above it is a real directory not writable by others unless sticky. Each is
 * lstat'ed, so a symlink ANYWHERE on the path (the root, or any parent) is refused by name.
 */
function ancestorProblem(dir, uid) {
  const root = resolve(dir);
  for (let p = root; ; p = dirname(p)) {
    // Above the root: sticky allowed, and owned by root or by the record owner (N6).
    const why = p === root ? entryProblem(p, 'dir', { stickyOk: false, uid })
      : entryProblem(p, 'dir', { stickyOk: true, owners: [0, uid] });
    if (why) return why === 'ENOENT' ? `${p}: ENOENT` : why;
    if (dirname(p) === p) return null;
  }
}

/** A --record-owner value: a uid, or a user name looked up in /etc/passwd. null when unknown. */
export function ownerUid(spec) {
  if (/^\d{1,10}$/.test(String(spec))) return Number(spec);
  try {
    for (const line of readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const f = line.split(':');
      if (f[0] === spec && /^\d+$/.test(f[2] ?? '')) return Number(f[2]);
    }
  } catch { /* no passwd: unknown */ }
  return null;
}

function writeAtomic(dir, name, text) {
  const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmp, 'wx', 0o644);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  chmodSync(tmp, 0o644); // the unit's umask must not narrow it: the reader is another account
  renameSync(tmp, join(dir, name));
  const dfd = openSync(dir, 'r');
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}

/** `dir` exists as a trusted directory owned by `uid` (created 0755 when absent); refused otherwise. */
function trustedDir(dir, uid) {
  let why = entryProblem(dir, 'dir', { uid });
  if (why === 'ENOENT') { mkdirSync(dir, { mode: 0o755 }); chmodSync(dir, 0o755); why = entryProblem(dir, 'dir', { uid }); }
  if (why) throw new RecordPathRefused(why);
}

/** One record file read the way the reporter reads last.json: O_NOFOLLOW, judged on the open
 *  file (a regular file, owned by `uid`, not group/other-writable, not oversized), then parsed.
 *  Returns `{ record }`, or `{ why }` naming what could not be trusted. */
function readOwnedRecord(f, uid) {
  let fd;
  try { fd = openSync(f, fsc.O_NOFOLLOW | fsc.O_RDONLY); } catch (e) {
    return { why: `${f}: ${e.code === 'ELOOP' ? 'a symlink' : (e.code ?? e.name)}` };
  }
  let text;
  try {
    const st = fstatSync(fd);
    const why = !st.isFile() ? 'not a regular file'
      : (st.mode & 0o022) ? `group- or other-writable (mode ${(st.mode & 0o7777).toString(8)})`
        : st.uid !== uid ? `owned by uid ${st.uid}, not ${uid}`
          : st.size > MAX_RECORD_BYTES ? `over ${MAX_RECORD_BYTES} bytes` : null;
    if (why) return { why: `${f} is ${why}` };
    text = readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
  try { return { record: JSON.parse(text) }; } catch (e) { return { why: `${f}: ${e.name}` }; }
}

/** A dated run record's file name, as `datedName` writes it. */
const RUN_NAME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(\.\d{1,3})?Z\.json$/;
/** A temporary file an interrupted `writeAtomic` left behind: never renamed, so never a record. */
const TMP_NAME_RE = /^\.[A-Za-z0-9._-]+\.\d+\.[0-9a-f]{12}\.tmp$/;

/**
 * THE FLOOR (lib/record-start.mjs), from EVERY record this unit wrote for `chain`: last.json and
 * runs/*.json, each read with the reporter's trust. It fails closed:
 *   { state: 'absent' }           no record states a recorded start: the record root, the chain
 *                                 directory or both last.json and runs/ are absent, or no record
 *                                 carries the field. Only an explicit, logged initialisation may
 *                                 establish a floor then.
 *   { state: 'unreadable', why }  any entry that cannot be trusted, parsed, or is for another
 *                                 chain or format, or states the floor fields malformed.
 *   { state: 'ok', origin, lowest, complete, records }
 *       origin    the HIGHEST original recorded start any record states (recordStartOrigin, or
 *                 recordStart where a record predates the origin field): the start is set once
 *                 and only lowered, so every original start is the same, and the max is it.
 *       lowest    the lowest recordStart any record states: a start is never raised past it.
 *       complete  whether any record states historyBelow 'complete'.
 */
export function readFloorHistory(dir, chain, { uid = process.getuid() } = {}) {
  if (!isChainName(chain)) return { state: 'unreadable', why: 'the chain name is not [a-z0-9-]' };
  const root = resolve(dir);
  const anc = ancestorProblem(root, uid);
  if (anc) return anc === `${root}: ENOENT` ? { state: 'absent' } : { state: 'unreadable', why: anc };
  const chainDir = join(root, chain);
  const cd = entryProblem(chainDir, 'dir', { uid });
  if (cd === 'ENOENT') return { state: 'absent' };
  if (cd) return { state: 'unreadable', why: cd };
  const files = [];
  const last = join(chainDir, 'last.json');
  const lp = entryProblem(last, 'file', { uid });
  if (lp && lp !== 'ENOENT') return { state: 'unreadable', why: lp };
  if (!lp) files.push(last);
  const runs = join(chainDir, 'runs');
  const rp = entryProblem(runs, 'dir', { uid });
  if (rp && rp !== 'ENOENT') return { state: 'unreadable', why: rp };
  if (!rp) {
    for (const name of readdirSync(runs).sort()) {
      if (TMP_NAME_RE.test(name)) continue;
      if (!RUN_NAME_RE.test(name)) return { state: 'unreadable', why: `${join(runs, name)} is not a run record's name` };
      files.push(join(runs, name));
    }
  }
  const records = [];
  let origin = null, lowest = null, complete = false;
  for (const f of files) {
    const { record: r, why } = readOwnedRecord(f, uid);
    if (why) return { state: 'unreadable', why };
    if (!r || typeof r !== 'object' || r.format !== REVERIFY_FORMAT || r.chain !== chain) {
      return { state: 'unreadable', why: `${f} is not a ${REVERIFY_FORMAT} record for ${chain}` };
    }
    const isStart = (x) => Number.isSafeInteger(x) && x >= 1;
    for (const k of ['recordStart', 'recordStartOrigin']) {
      if (r[k] != null && !isStart(r[k])) return { state: 'unreadable', why: `${f}: ${k} is not a block number` };
    }
    if (r.historyBelow != null && !['uncovered', 'complete'].includes(r.historyBelow)) {
      return { state: 'unreadable', why: `${f}: historyBelow is not uncovered or complete` };
    }
    records.push(f);
    const o = r.recordStartOrigin ?? r.recordStart;
    if (isStart(o) && (origin === null || o > origin)) origin = o;
    if (isStart(r.recordStart) && (lowest === null || r.recordStart < lowest)) lowest = r.recordStart;
    if (r.historyBelow === 'complete') complete = true;
  }
  if (origin === null) return { state: 'absent' };
  return { state: 'ok', origin, lowest: lowest ?? origin, complete, records };
}

/** `2026-12-22T03:10:00.000Z` -> `2026-12-22T03-10-00.000Z`: a file name with no colon. */
const datedName = (iso) => `${iso.replace(/:/g, '-')}.json`;

/**
 * Write `record` as <dir>/<chain>/runs/<endedAt>.json, then as <dir>/<chain>/last.json, each
 * atomically. Every directory on the path is checked BEFORE anything is created under it.
 */
export function writeReverifyRecord(dir, record, { uid = process.getuid() } = {}) {
  if (!isChainName(record.chain)) throw new RecordPathRefused(`chain name ${JSON.stringify(record.chain)} is not [a-z0-9-]`);
  const why = ancestorProblem(dir, uid);
  if (why) throw new RecordPathRefused(why);
  const chainDir = join(dir, record.chain);
  trustedDir(chainDir, uid);
  trustedDir(join(chainDir, 'runs'), uid);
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
  if (r.format !== REVERIFY_FORMAT) p.push(`format is not ${REVERIFY_FORMAT}`);
  if (r.chain !== chain) p.push(`names another chain than ${chain}`);
  if (!isIso(r.startedAt)) p.push('startedAt is not an ISO UTC time');
  if (!isIso(r.endedAt)) p.push('endedAt is not an ISO UTC time');
  if (isIso(r.startedAt) && isIso(r.endedAt) && Date.parse(r.startedAt) > Date.parse(r.endedAt)) p.push('startedAt is after endedAt');
  if (!Number.isSafeInteger(r.exitCode) || r.exitCode < 0 || r.exitCode > 255) p.push('exitCode is not 0..255');
  if (!isInt(r.storeBodyRows)) p.push('storeBodyRows is not a count');
  if (!isInt(r.refusalCount)) p.push('refusalCount is not a count');
  // Absent in a record from before it was counted.
  if (r.traceFiles != null && !(isInt(r.traceFiles.checked) && isInt(r.traceFiles.noDigest))) p.push('traceFiles are not two counts');
  if (r.fromBlock !== null && !isInt(r.fromBlock)) p.push('fromBlock is not a block number or null');
  if (r.generation !== null && !(typeof r.generation === 'string' && GEN_RE.test(r.generation))) p.push('generation is not r<12 hex> or null');
  if (r.verifier !== null && !(r.verifier && ['repo', 'rev', 'bodyStoreSha256'].every((k) => typeof r.verifier[k] === 'string' && IDENT_RE.test(r.verifier[k])))) {
    p.push('verifier is not {repo, rev, bodyStoreSha256} of [A-Za-z0-9._/-] or null');
  }
  if (!Array.isArray(r.refusals) || r.refusals.length > MAX_LISTED_REFUSALS
      || r.refusals.some((x) => !x || !TX_RE.test(x.txHash ?? '') || !isInt(x.blockNumber) || typeof x.why !== 'string' || !WHY_RE.test(x.why))) {
    p.push('refusals is not a list of {txHash, blockNumber, why} with a plain reason');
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
  // THE RECORDED START (lib/record-start.mjs): what continuity ran from, and whether the history
  // below the start is covered. A reader shows `historyBelow: 'uncovered'` as "not covered yet".
  if (r.recordStart != null && !(Number.isSafeInteger(r.recordStart) && r.recordStart >= 1)) p.push('recordStart is not a block number or null');
  if (r.historyBelow != null && !['uncovered', 'complete'].includes(r.historyBelow)) p.push('historyBelow is not uncovered, complete or null');
  if (r.continuityFrom != null && !(Number.isSafeInteger(r.continuityFrom) && r.continuityFrom >= 1)) p.push('continuityFrom is not a block number or null');
  if (r.recordStartOrigin != null && !(Number.isSafeInteger(r.recordStartOrigin) && r.recordStartOrigin >= 1)) p.push('recordStartOrigin is not a block number or null');
  if (r.floorInitialised != null && typeof r.floorInitialised !== 'boolean') p.push('floorInitialised is not a boolean or null');
  if (r.errorReason != null && !CONTINUITY_REASONS.includes(r.errorReason)) p.push('errorReason is not a continuity reason or null');
  if (r.errorReason != null && r.error !== 'BlockContinuityRefused') p.push('errorReason without a BlockContinuityRefused error');
  // A GREEN run must have covered something, with a verifier, and refused nothing.
  if (r.exitCode === 0) {
    if (r.refusalCount !== 0) p.push('exitCode 0 with refusals');
    if (r.error !== null) p.push('exitCode 0 with an error');
    if (r.range === null) p.push('exitCode 0 over no range');
    if (r.fromBlock === null) p.push('exitCode 0 with no fromBlock');
    if (r.generation === null) p.push('exitCode 0 with no generation');
    if (r.verifier === null) p.push('exitCode 0 with no verifier');
    if (r.recordStart == null || r.historyBelow == null || r.continuityFrom == null || r.recordStartOrigin == null) {
      p.push('exitCode 0 with no recordStart, recordStartOrigin, historyBelow or continuityFrom');
    }
  }
  return p;
}

const sameMultiset = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/**
 * The verdict on <dir>/<chain>/last.json at `now`: { chain, green, flags, detail, record }.
 * flags: MISSING, UNREADABLE, MALFORMED, REFUSED, FAILED, EMPTY, MISSED, FUTURE, COVERAGE.
 * GREEN iff no flag. `expect`, when given, is what the run must have covered:
 * { fromBlock, history: [name], redecided: [name], minRows } — the sets compared EXACTLY.
 */
export function judgeRecord(dir, chain, { now = Date.now(), maxAgeHours = DEFAULT_MAX_AGE_HOURS, expect = null, uid = process.getuid() } = {}) {
  const out = { chain, green: false, flags: [], record: null, detail: [] };
  const flag = (f, d) => { out.flags.push(f); if (d) out.detail.push(d); };
  if (!isChainName(chain)) { flag('MALFORMED', 'the chain name is not [a-z0-9-]'); return out; }
  const anc = ancestorProblem(dir, uid);
  if (anc) { flag('UNREADABLE', anc); return out; }
  const chainDir = join(dir, chain);
  const f = join(chainDir, 'last.json');
  for (const [p, kind] of [[chainDir, 'dir']]) {
    const why = entryProblem(p, kind, { uid });
    if (why === 'ENOENT') { flag('MISSING', `${p}: ENOENT`); return out; }
    if (why) { flag('UNREADABLE', why); return out; }
  }
  // THE RECORD ITSELF is opened with O_NOFOLLOW and judged on the OPEN file (fstat), so what is
  // checked is exactly what is read: no symlink, a regular file, the record owner's, not
  // group/other-writable, not oversized (N6).
  let text;
  {
    let fd;
    try { fd = openSync(f, fsc.O_RDONLY | fsc.O_NOFOLLOW); } catch (e) {
      flag(e.code === 'ENOENT' ? 'MISSING' : 'UNREADABLE', `${f}: ${e.code === 'ELOOP' ? 'a symlink' : (e.code ?? e.name)}`);
      return out;
    }
    try {
      const st = fstatSync(fd);
      const why = !st.isFile() ? 'not a regular file'
        : (st.mode & 0o022) ? `group- or other-writable (mode ${(st.mode & 0o7777).toString(8)})`
          : st.uid !== uid ? `owned by uid ${st.uid}, not ${uid}`
            : st.size > MAX_RECORD_BYTES ? `over ${MAX_RECORD_BYTES} bytes` : null;
      if (why) { flag('UNREADABLE', `${f} is ${why}`); return out; }
      text = readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  }
  let r;
  try { r = JSON.parse(text); } catch (e) { flag('UNREADABLE', `${f}: ${e.name}`); return out; }
  const problems = recordProblems(r, chain);
  if (problems.length) { flag('MALFORMED', problems.join('; ')); return out; }
  out.record = r;
  if (r.refusalCount > 0) flag('REFUSED', `${r.refusalCount} store-body row(s) did not verify`);
  if (r.exitCode !== 0) flag('FAILED', `exit ${r.exitCode}${r.error ? ` (${r.error}${r.errorReason ? `: ${r.errorReason}` : ''})` : ''}`);
  if (r.exitCode === 0 && r.storeBodyRows === 0) flag('EMPTY', 'the run checked no store-body row');
  const ended = Date.parse(r.endedAt);
  if (ended > now + FUTURE_SLACK_MS) flag('FUTURE', `ended ${r.endedAt}, after now`);
  else if (now - ended > maxAgeHours * 3600 * 1000) flag('MISSED', `no run in ${maxAgeHours} h; last ended ${r.endedAt}`);
  if (expect) {
    const miss = [];
    if (r.fromBlock !== expect.fromBlock) miss.push(`start block ${r.fromBlock}, expected ${expect.fromBlock}`);
    if (!sameMultiset(r.sets.history, expect.history)) miss.push(`history sets [${r.sets.history}], expected [${expect.history}]`);
    if (!sameMultiset(r.sets.redecided, expect.redecided)) miss.push(`re-decided sets [${r.sets.redecided}], expected [${expect.redecided}]`);
    if (r.storeBodyRows < (expect.minRows ?? 1)) miss.push(`${r.storeBodyRows} store-body rows, expected at least ${expect.minRows ?? 1}`);
    if (miss.length) flag('COVERAGE', `the run did not cover what is published: ${miss.join('; ')}`);
  }
  out.green = out.flags.length === 0;
  return out;
}
