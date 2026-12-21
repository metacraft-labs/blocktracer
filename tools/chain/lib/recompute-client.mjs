// recompute-client.mjs — ASKING THE CLASS RECOMPUTATION UNIT FOR A CLASS THE NODE NO LONGER SERVES.
//
// Source-Resolution §4.4, "where the class comes from": the class an artifact is checked against is
// the one the transaction executed, from the node, or BY RECOMPUTATION FROM A PINNED ARTIFACT when
// the node no longer serves it (a contract upgrade makes `getContractClass(<old id>)` answer
// nothing while a frozen capture still names the old id). The recomputation is the runtime's, not
// this repository's, and it runs in its own unit with fixed arguments: the release runtime
// (`packages.aztec-recomputer-runtime`) started as
//
//   <release>/bin/recompute-node --experimental-strip-types \
//     <release>/replay/tools/recompute_executed_classes.mjs
//
// THE REQUESTS ARE DATA, never arguments or environment: one JSON object per line on the tool's
// stdin, `{"executedClassId": "0x<64 hex>"}`. THE EXECUTED CLASS ID IS THE CALLER'S, taken by the
// rule in `executed-class.mjs` (the row's own block-pinned record, or a block-pinned query), and
// never the contract's current class; the tool cannot tell the difference, so this side owns it.
//
// THE ANSWERS ARE CHECKED WHOLE (format `aztec-avm-runtime/recomputed-class@1`): exit 0, exactly one
// line per request, in order, each naming the id it was asked for. A recomputed class must carry
// the id asked for and name the read-only store install it ran on with its NAR hash; a refusal must
// say why. Anything else — another exit, another line count, a line out of order or out of format —
// refuses the WHOLE batch, because a tool that answered something unexpected has not answered
// what was asked (the tool's header: "a caller MUST treat any exit other than 0, or a number of
// answer lines other than the number of requests, as failure"). Exit 3 is "no recomputer", which
// is not "no artifact matches", and is refused with the tool's own reason.
//
// HOW THE UNIT IS REACHED. In production a caller (resolve-frozen-artifacts, for a class the node no
// longer serves) never starts node itself: it writes the batch
// to `<dir>/requests.jsonl`, starts the oneshot unit, which reads that file as its stdin and writes
// `<dir>/answers.jsonl` as its stdout, and reads the tool's exit status from the unit
// (`unitRecomputer`). The directory is one per unit and shared by every caller, so a caller holds
// `flock(1)` on `<dir>/lock` from writing its batch to reading its answers. Tests run the same fixed command directly on a built release
// (`commandRecomputerForTests`); nothing outside the selftest may call that.
import { spawn as spawnAsync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const RECOMPUTED_CLASS_FORMAT = 'aztec-avm-runtime/recomputed-class@1';
/** The tool's own bounds on one batch (`recompute_executed_classes.mjs`); larger sets are split. */
export const MAX_REQUESTS = 256;
export const MAX_LINE_BYTES = 512;
/** The script inside the release output, relative to it. */
export const RECOMPUTE_TOOL = 'replay/tools/recompute_executed_classes.mjs';
/** The files the unit reads as its stdin and writes as its stdout, inside its directory. */
export const REQUESTS_FILE = 'requests.jsonl';
export const ANSWERS_FILE = 'answers.jsonl';
/** The lock every caller holds, inside the unit's directory, from writing a batch to reading its answers. */
export const LOCK_FILE = 'lock';

const FIELD = /^0x[0-9a-f]{64}$/;
const SRI = /^sha256-[A-Za-z0-9+/]+=*$/;

/** The recomputation failed as a whole: nothing it answered may be used. */
export class RecomputeFailed extends Error {
  constructor(message) { super(message); this.name = 'RecomputeFailed'; }
}

/** The fixed command, for a release output at `release`. No argument comes from anywhere else. */
export function recomputeArgv(release) {
  return [join(release, 'bin', 'recompute-node'), '--experimental-strip-types', join(release, RECOMPUTE_TOOL)];
}

/**
 * The batches for `ids` (executed class ids): each id checked and lower-cased, duplicates asked
 * once, at most MAX_REQUESTS per batch. Returns `[{ids, text}]`.
 */
export function requestBatches(ids) {
  const unique = [];
  const seen = new Set();
  for (const raw of ids) {
    const id = String(raw ?? '').toLowerCase();
    if (!FIELD.test(id)) throw new RecomputeFailed(`${JSON.stringify(raw)} is not an executed class id (0x and 64 hex digits)`);
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const batches = [];
  for (let i = 0; i < unique.length; i += MAX_REQUESTS) {
    const batch = unique.slice(i, i + MAX_REQUESTS);
    batches.push({ ids: batch, text: batch.map((id) => `${JSON.stringify({ executedClassId: id })}\n`).join('') });
  }
  return batches;
}

/** Why `a` is not an answer the tool may give for `id`, or null. */
function answerProblem(a, id) {
  if (a === null || typeof a !== 'object' || Array.isArray(a)) return 'is not an object';
  if (a.format !== RECOMPUTED_CLASS_FORMAT) return `has format ${JSON.stringify(a.format)}, not ${RECOMPUTED_CLASS_FORMAT}`;
  if (a.executedClassId !== id) return `answers ${JSON.stringify(a.executedClassId)}, not the ${id} asked in its place`;
  if (a.ok === false) {
    return typeof a.reason === 'string' && a.reason.length > 0 ? null : 'refuses without a reason';
  }
  if (a.ok !== true) return 'is neither ok nor refused';
  const c = a.contractClass;
  if (c === null || typeof c !== 'object') return 'carries no contractClass';
  if (String(c.id).toLowerCase() !== id) return `recomputed class ${JSON.stringify(c.id)}, not the executed ${id}`;
  for (const k of ['artifactHash', 'privateFunctionsRoot']) {
    if (!FIELD.test(String(c[k] ?? '').toLowerCase())) return `carries no ${k}`;
  }
  if (typeof c.packedBytecode !== 'string' || c.packedBytecode.length === 0) return 'carries no packedBytecode';
  const s = a.classSource;
  if (s?.kind !== 'recomputed') return 'does not say the class was recomputed';
  if (typeof s.install?.storePath !== 'string' || !s.install.storePath.startsWith('/nix/store/')
      || !SRI.test(s.install.narHash ?? '')) {
    return 'names no read-only store install with its NAR hash';
  }
  return null;
}

/**
 * The answers of one run of the tool for the batch `ids`, given its exit `status` and `stdout`:
 * a Map from id to `{contractClass, classSource}` or `{refused, attempts}`. Throws RecomputeFailed,
 * naming the cause, unless the run answered every request in order and in format.
 */
export function readAnswers(ids, { status, stdout, stderr = '' }) {
  const text = String(stdout ?? '');
  if (status === 3) {
    let why = 'no recomputer';
    try { why = JSON.parse(text.trim().split('\n')[0]).unavailable ?? why; } catch { /* the reason is optional */ }
    throw new RecomputeFailed(`the recomputation unit has no recomputer: ${why}`);
  }
  if (status !== 0) {
    throw new RecomputeFailed(`the recomputation unit exited ${status ?? '(no status)'}`
      + `${String(stderr).trim() ? `: ${String(stderr).trim().split('\n').slice(-3).join(' | ')}` : ''}`);
  }
  const lines = text === '' ? [] : (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
  if (lines.length !== ids.length) {
    throw new RecomputeFailed(`the recomputation unit answered ${lines.length} line(s) for ${ids.length} request(s)`);
  }
  const out = new Map();
  for (const [i, line] of lines.entries()) {
    let a;
    try { a = JSON.parse(line); } catch { throw new RecomputeFailed(`answer ${i + 1} is not JSON`); }
    const problem = answerProblem(a, ids[i]);
    if (problem !== null) throw new RecomputeFailed(`answer ${i + 1} ${problem}`);
    out.set(ids[i], a.ok
      ? { contractClass: a.contractClass, classSource: a.classSource }
      : { refused: a.reason, attempts: Array.isArray(a.attempts) ? a.attempts : [] });
  }
  return out;
}

/**
 * Recompute every class in `ids` through `runner` (one of the two below), batch by batch.
 * Resolves to the Map `readAnswers` gives, over all of them; rejects with RecomputeFailed.
 */
export async function recomputeClasses(ids, runner) {
  const all = new Map();
  for (const { ids: batch, text } of requestBatches(ids)) {
    for (const [id, a] of readAnswers(batch, await runner(text))) all.set(id, a);
  }
  return all;
}

/**
 * Hold an exclusive `flock(1)` on `lockPath` until the returned `release` is called: a child
 * `flock` takes the lock and then waits on its stdin, so the lock goes when we release it or when
 * this process dies, never later. Waits at most `waitSeconds`, then rejects with RecomputeFailed.
 */
export function holdLock(lockPath, { flock = 'flock', waitSeconds = 900, spawn = spawnAsync } = {}) {
  return new Promise((resolve, reject) => {
    // The path is flock's own argument, never part of the fixed shell text.
    const child = spawn(flock, ['--exclusive', '--wait', String(waitSeconds), lockPath,
      'sh', '-c', 'echo locked; exec cat >/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', held = false;
    const release = () => new Promise((done) => {
      if (child.exitCode !== null || child.signalCode !== null) return done();
      child.once('close', () => done());
      child.stdin.end();
    });
    child.stdout.on('data', (d) => {
      out += d;
      if (!held && out.startsWith('locked\n')) { held = true; resolve(release); }
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { if (!held) reject(new RecomputeFailed(`${flock} ${lockPath}: ${e.message}`)); });
    child.on('close', (code) => {
      if (!held) reject(new RecomputeFailed(`${flock} did not take ${lockPath} (exit ${code}): ${err.trim()}`));
    });
  });
}

/**
 * The production runner: the oneshot `unit`, whose stdin is `<dir>/requests.jsonl` and whose
 * stdout is `<dir>/answers.jsonl`. Under the directory's lock (`holdLock`, so two callers never
 * share the two files), the batch is written, any previous answers removed (so a unit that never
 * ran cannot be read as one that answered), the unit started (`systemctl start` returns when a
 * oneshot has finished), and the tool's own exit status read back from the unit.
 *
 * A `systemctl start` that fails is a failure IN ITS OWN RIGHT, whatever the unit then reports:
 * when the unit fails before it executes the tool, `ExecMainStatus` is still the PREVIOUS run's,
 * so reading it would misreport a stale exit status (a stale 3 as "no recomputer") as this run's.
 * The tool's own refusals end the unit non-zero too, so every one of them is refused here, naming
 * the status the unit reports only as what it reports.
 */
export function unitRecomputer({ unit, dir, systemctl = 'systemctl', spawn = spawnSync,
                                 flock = 'flock', lockWaitSeconds = 900, lock = holdLock }) {
  if (!/^[A-Za-z0-9:_.@-]+\.service$/.test(unit ?? '')) {
    throw new RecomputeFailed(`${JSON.stringify(unit)} is not a service unit name`);
  }
  return async (text) => {
    const release = await lock(join(dir, LOCK_FILE), { flock, waitSeconds: lockWaitSeconds });
    try {
      const answers = join(dir, ANSWERS_FILE);
      rmSync(answers, { force: true });
      writeFileSync(join(dir, REQUESTS_FILE), text);
      const started = spawn(systemctl, ['start', unit], { encoding: 'utf8' });
      if (started.error) throw new RecomputeFailed(`${systemctl} start ${unit}: ${started.error.message}`);
      const shown = spawn(systemctl, ['show', '--property=ExecMainStatus', '--value', unit], { encoding: 'utf8' });
      const reported = String(shown.stdout ?? '').trim();
      if (started.status !== 0) {
        // What this run's tool wrote, if anything (the previous answers were removed above), is
        // quoted only so the refusal says why; it is never read as an answer.
        const said = existsSync(answers) ? readFileSync(answers, 'utf8').split('\n')[0].slice(0, MAX_LINE_BYTES) : '';
        throw new RecomputeFailed(`${systemctl} start ${unit} exited ${started.status ?? '(no status)'}`
          + ` (the unit reports ExecMainStatus ${reported || '(none)'}, which may be a previous run's):`
          + ` ${String(started.stderr ?? '').trim()}${said ? ` — the tool wrote: ${said}` : ''}`);
      }
      const status = Number.parseInt(reported, 10);
      if (shown.status !== 0 || !Number.isInteger(status)) {
        throw new RecomputeFailed(`${systemctl} show ${unit} gave no exit status`);
      }
      return { status, stdout: existsSync(answers) ? readFileSync(answers, 'utf8') : '',
               stderr: String(started.stderr ?? '') };
    } finally {
      await release();
    }
  };
}

/**
 * TESTS ONLY: the same fixed command, run directly on the release output at `release` with an
 * empty environment. The recomputation is run from its own unit in production (Source-Resolution
 * §4.4); `recompute-client-selftest.mjs` guards that nothing outside it calls this.
 */
export function commandRecomputerForTests(release) {
  const [cmd, ...args] = recomputeArgv(release);
  return async (text) => {
    const r = spawnSync(cmd, args, { input: text, encoding: 'utf8', env: {}, maxBuffer: 256 << 20 });
    if (r.error) throw new RecomputeFailed(`${cmd}: ${r.error.message}`);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
}
