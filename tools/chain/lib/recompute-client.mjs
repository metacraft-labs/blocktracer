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
// HOW THE UNIT IS REACHED: A UNIX SOCKET, AND NOTHING ELSE SHARED. In production a caller
// (resolve-frozen-artifacts, for a class the node no longer serves) never starts node itself and
// needs no right over any systemd unit: it CONNECTS to the unit's socket (`socketRecomputer`), one
// connection per batch, and shares no file with it.
//
// WHAT THIS CLIENT REQUIRES OF THE OTHER END, and checks, since it cannot ask a Unix socket who is
// listening (Node has no SO_PEERCRED):
//   * the socket path is one only root can have placed (`socketPathProblems`): every directory on
//     it root's and writable by neither group nor other, no symbolic link on the way, the leaf a
//     root-owned socket of mode 0660. It is checked before every connection and the leaf looked
//     at again once connected;
//   * the reply is framed as the wire protocol below says, with this connection's nonce;
//   * a recomputed class commits to the executed id: the id derived from its own parts with the
//     runtime's functions is the executed id (`recomputedClassProblem`).
// Who sets the socket up, and how the unit behind it is sandboxed, is the deployment's; this file
// does not assume it, it refuses whatever does not meet the requirements above.
//
// THE WIRE PROTOCOL (version 1), one connection per batch:
//   caller -> unit   `#blocktracer-recompute-request/1 nonce=<64 hex>\n`, then the batch (the
//                    tool's stdin, one JSON request per line), then end of stream (a half-close).
//   unit -> caller   the tool's stdout, byte for byte, then exactly one line
//                    `#blocktracer-recompute-status/1 nonce=<the same> exit=<n> bytes=<n> sha256=<64 hex> reason=<base64>\n`
//                    and end of stream. `reason` is the base64 of at most the last 512 bytes of the
//                    tool's stderr (possibly empty), kept so a failure says why.
// The unit is required to read the header line itself and hand the tool only what follows, so the
// tool never sees the nonce, and to write the status line after the tool exits: the tool's exit
// status, and the byte count and sha256 of exactly the bytes before it. The tool's own output
// contract is unchanged. A status line is accepted only as the LAST line, only with this
// connection's nonce, and only when the count and the hash match what came before it, so neither
// a line the tool printed nor a reply cut short can pass as the unit's account.
//
// Tests run the same fixed command directly on a built release (`commandRecomputerForTests`);
// nothing outside the selftest may call that.
import { spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { RecomputeFailed, printable, readReply, pathProblemsWith, socketRunnerWith, REQUEST_HEADER,
         STATUS_PREFIX, MAX_REASON_BYTES } from './recompute-socket.mjs';

export { RecomputeFailed, printable, readReply, REQUEST_HEADER, STATUS_PREFIX, MAX_REASON_BYTES };

export const RECOMPUTED_CLASS_FORMAT = 'aztec-avm-runtime/recomputed-class@1';
/** The tool's own bounds on one batch (`recompute_executed_classes.mjs`); larger sets are split. */
export const MAX_REQUESTS = 256;
export const MAX_LINE_BYTES = 512;
/** The script inside the release output, relative to it. */
export const RECOMPUTE_TOOL = 'replay/tools/recompute_executed_classes.mjs';
const FIELD = /^0x[0-9a-f]{64}$/;
const SRI = /^sha256-[A-Za-z0-9+/]+=*$/;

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
      : { refused: printable(a.reason), attempts: Array.isArray(a.attempts) ? a.attempts : [] });
  }
  return out;
}

/**
 * WHY A RECOMPUTED CLASS DOES NOT COMMIT TO THE EXECUTED CLASS ID, or null. An answer is checked to
 * NAME the id asked for (`readAnswers`), but naming it proves nothing: whoever answers could pair
 * the executed id with an artifact hash and bytecode of its choosing, and every later check (the
 * artifact against the class) would then bind the source display to that artifact. So the id is
 * derived here from the answer's own parts, with the runtime's own functions for the release the
 * class was recomputed from (`verifier` as `verifierFor` returns it, its per-major loaders):
 * `computeContractClassId({artifactHash, privateFunctionsRoot,
 * computePublicBytecodeCommitment(packedBytecode)})` must be the executed id. A release this runtime
 * has no loader for is refused, never checked with another major's functions. The reason quotes
 * the answer's own fields, so it is returned printable (`printable`), like every refusal message.
 */
export async function recomputedClassProblem(executedId, answer, verifier) {
  const problem = await classIdProblem(executedId, answer, verifier);
  return problem === null ? null : printable(problem);
}

async function classIdProblem(executedId, answer, verifier) {
  const id = String(executedId ?? '').toLowerCase();
  const c = answer?.contractClass;
  const s = answer?.classSource;
  if (String(s?.classId ?? '').toLowerCase() !== id) {
    return `its record names class ${JSON.stringify(s?.classId)}, not the executed ${id}`;
  }
  const release = String(s?.artifactRelease ?? '');
  const at = release.lastIndexOf('@');
  const major = at > 0 ? /^(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(release.slice(at + 1))?.[1] : undefined;
  if (major === undefined) return `its record names no release version (${JSON.stringify(release)})`;
  const k = verifier?.byMajor instanceof Map ? verifier.byMajor.get(Number(major))?.crypto : undefined;
  if (!k) return `this runtime has no loader for major version ${major} to derive its id with`;
  let derived;
  try {
    const publicBytecodeCommitment = await k.computePublicBytecodeCommitment(Buffer.from(String(c.packedBytecode), 'base64'));
    derived = String(await k.computeContractClassId({
      artifactHash: k.frFromHexString(String(c.artifactHash)),
      privateFunctionsRoot: k.frFromHexString(String(c.privateFunctionsRoot)),
      publicBytecodeCommitment,
    }));
  } catch (e) {
    return `its parts could not be hashed: ${String(e?.message ?? e).slice(0, 200)}`;
  }
  if (String(derived).toLowerCase() !== id) {
    return `its parts hash to class ${derived}, not the executed ${id}`;
  }
  return null;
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
 * The socket path's problems as the client judges them (`pathProblemsWith`, with the real `lstat`
 * and root as the only trusted owner): `{problems, leaf}`.
 */
export function socketPathProblems(socketPath) {
  return pathProblemsWith(socketPath, { lstat: lstatSync, trustedUid: 0 });
}

/** The options `socketRecomputer` takes. Any other is refused, never ignored. */
const SOCKET_OPTIONS = ['socketPath', 'timeoutSeconds', 'maxBytes'];

/**
 * The production runner: one connection to the unit's socket per batch, with the path checked
 * against root alone, through the real `lstat`, over a real connection. Resolves to
 * `{status, stdout, stderr}` as `readAnswers` takes it; rejects with RecomputeFailed when the path
 * does not meet the requirements, the socket cannot be reached, the unit does not answer within
 * `timeoutSeconds`, the reply is longer than `maxBytes`, or its status line does not hold.
 */
export function socketRecomputer(options) {
  const extra = Object.keys(options ?? {}).filter((k) => !SOCKET_OPTIONS.includes(k));
  if (extra.length > 0) {
    throw new RecomputeFailed(`socketRecomputer takes ${SOCKET_OPTIONS.join(', ')}; refusing ${extra.join(', ')}`);
  }
  const { socketPath, timeoutSeconds = 900, maxBytes = 256 << 20 } = options;
  return socketRunnerWith({ socketPath, timeoutSeconds, maxBytes, connect: createConnection,
                            lstat: lstatSync, trustedUid: 0 });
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
