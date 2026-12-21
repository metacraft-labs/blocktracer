// recompute-socket.mjs — THE RECOMPUTATION UNIT'S WIRE PROTOCOL AND SOCKET CHECK, PARAMETERISED.
//
// The client (`recompute-client.mjs`) is the only production importer, and it binds every
// parameter here to its production value: the real `lstat`, uid 0 as the only owner it trusts, and
// a real connection. The one other importer is the selftest's support module
// (`../test-support/recompute-socket.mjs`), which the selftest alone imports; the selftest checks
// both facts. Nothing here reads the environment or argv. The protocol and the requirements are
// described in the client's header.
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';

// Characters a terminal acts on rather than shows: every C0 control, DEL, every C1 control, the
// line and paragraph separators (U+2028/9), and the bidirectional controls (U+061C, U+200E/F,
// U+202A-202E, U+2066-2069, see Unicode UAX #9, https://www.unicode.org/reports/tr9/), plus the
// backslash, so that an escape cannot be typed.
const UNPRINTABLE = /[\\\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

/**
 * `text` with every character a terminal would act on shown instead: `\xNN` up to U+00FF,
 * `\u{NNNN}` above it, and a backslash doubled. Refusal messages carry text the unit chose (the
 * tool's stderr, its reasons, a line it sent), and they are printed to a terminal.
 */
export function printable(text) {
  return String(text).replace(UNPRINTABLE, (c) => {
    if (c === '\\') return '\\\\';
    const n = c.codePointAt(0);
    return n <= 0xff ? `\\x${n.toString(16).padStart(2, '0')}` : `\\u{${n.toString(16)}}`;
  });
}

/**
 * `value` quoted for a message that is made printable afterwards: a string between double quotes
 * as it is, so `printable` escapes each control in it once (JSON.stringify would escape some
 * first, and those would then show with a doubled backslash), anything else as JSON.
 */
export function quoted(value) {
  return typeof value === 'string' ? `"${value}"` : String(JSON.stringify(value));
}

/**
 * The recomputation failed as a whole: nothing it answered may be used. Its message is made
 * printable here, once, because every message may carry text the unit chose.
 */
export class RecomputeFailed extends Error {
  constructor(message) { super(printable(message)); this.name = 'RecomputeFailed'; }
}

/** The wire protocol's two framing lines (see the header). */
export const REQUEST_HEADER = '#blocktracer-recompute-request/1';
export const STATUS_PREFIX = '#blocktracer-recompute-status/1';
/** The tool's stderr kept in the status line: at most this many bytes, base64 (684 characters). */
export const MAX_REASON_BYTES = 512;
const STATUS_LINE = /^#blocktracer-recompute-status\/1 nonce=([0-9a-f]{64}) exit=(\d{1,3}) bytes=(\d{1,12}) sha256=([0-9a-f]{64}) reason=([A-Za-z0-9+/]{0,684}={0,2})$/;

/**
 * The status line of one reply, checked against what came before it: `{ status, body }`, or a
 * RecomputeFailed naming the first thing that does not hold. `reply` is the whole reply (a Buffer).
 */
export function readReply(reply, nonce) {
  if (reply.length === 0 || reply[reply.length - 1] !== 0x0a) {
    throw new RecomputeFailed('the recomputation unit\'s reply has no status line (it does not end in a line)');
  }
  const start = reply.lastIndexOf(0x0a, reply.length - 2) + 1;
  const line = reply.subarray(start, reply.length - 1).toString('latin1');
  const body = reply.subarray(0, start);
  const m = STATUS_LINE.exec(line);
  if (m === null) {
    throw new RecomputeFailed(`the recomputation unit's reply has no status line: its last line is not a status line `
      + `(${quoted(line.slice(0, 80))}), so whatever came after the status is not accepted either`);
  }
  const status = { nonce: m[1], exit: Number(m[2]), bytes: Number(m[3]), sha256: m[4], reason: m[5] };
  if (status.nonce !== nonce) {
    throw new RecomputeFailed('the recomputation unit\'s status line names another nonce than this connection\'s: '
      + 'it is not the unit\'s account of this batch');
  }
  if (status.bytes !== body.length) {
    throw new RecomputeFailed(`the status line counts ${status.bytes} bytes before it, the reply has ${body.length}`);
  }
  const digest = createHash('sha256').update(body).digest('hex');
  if (status.sha256 !== digest) {
    throw new RecomputeFailed('the status line\'s sha256 is not that of the bytes before it');
  }
  return { status: status.exit, body, reason: Buffer.from(status.reason, 'base64').toString('utf8') };
}

/**
 * WHAT THE CLIENT REQUIRES OF THE SOCKET PATH, which is the only identity the unit has: Node cannot
 * ask a Unix socket for its peer's credentials (no SO_PEERCRED), and whoever is listening on the
 * path reads the batch and the nonce and writes the reply. So the path must be one only root can
 * have placed: absolute and normalised; every directory on it a directory (not a symbolic link),
 * owned by root, and writable by neither group nor other; the leaf a socket (not a link), owned by
 * root, mode exactly 0660. Each component is read with `lstat`, so no link is followed.
 *
 * Returns `{problems, leaf}`: every requirement that does not hold, and the leaf's `{dev, ino}` for
 * the second look after connecting. `lstat` and `trustedUid` (a uid counted as root) are
 * parameters so the selftest, which can create nothing root-owned, can run this check; the client
 * binds them to `lstatSync` and 0, and only the test-support module passes anything else.
 */
export function pathProblemsWith(socketPath, { lstat, trustedUid }) {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || resolvePath(socketPath) !== socketPath
      || socketPath === '/') {
    return { problems: [`${JSON.stringify(socketPath)} is not an absolute, normalised socket path`], leaf: null };
  }
  const owners = new Set([0, trustedUid]);
  const problems = [];
  const parts = socketPath.split('/').slice(1);
  const dirs = ['/'];
  for (const part of parts.slice(0, -1)) dirs.push(join(dirs.at(-1), part));
  const look = (path) => {
    try { return lstat(path); } catch (e) { problems.push(`${path}: ${e.code ?? e.message}`); return null; }
  };
  const mode = (st) => (st.mode & 0o7777).toString(8).padStart(4, '0');
  for (const dir of dirs) {
    const st = look(dir);
    if (st === null) continue;
    if (!st.isDirectory()) problems.push(`${dir} is ${st.isSymbolicLink() ? 'a symbolic link' : 'not a directory'}`);
    if (!owners.has(st.uid)) problems.push(`${dir} is owned by uid ${st.uid}, not root`);
    if (st.mode & 0o022) problems.push(`${dir} is group- or other-writable (mode ${mode(st)})`);
  }
  const leaf = look(socketPath);
  if (leaf === null) return { problems, leaf: null };
  if (!leaf.isSocket()) problems.push(`${socketPath} is not a socket${leaf.isSymbolicLink() ? ' (a symbolic link)' : ''}`);
  if (!owners.has(leaf.uid)) problems.push(`${socketPath} is owned by uid ${leaf.uid}, not root`);
  if ((leaf.mode & 0o7777) !== 0o660) problems.push(`${socketPath} has mode ${mode(leaf)}, not 0660`);
  return { problems, leaf: { dev: leaf.dev, ino: leaf.ino } };
}

/**
 * One connection to the unit's socket per batch (see the wire protocol in the client's header),
 * with every dependency passed in: the client binds them for production (`socketRecomputer`). Resolves to `{status, stdout, stderr}` as `readAnswers` takes it; rejects with
 * RecomputeFailed when the socket cannot be reached, the unit does not answer within
 * `timeoutSeconds`, the reply is longer than `maxBytes`, or its status line does not hold.
 */
export function socketRunnerWith({ socketPath, timeoutSeconds, maxBytes, connect, lstat, trustedUid }) {
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath)) {
    throw new RecomputeFailed(`${JSON.stringify(socketPath)} is not an absolute socket path`);
  }
  return (text) => new Promise((resolve, reject) => {
    // The path is checked before EVERY connection, and nothing is sent unless it holds.
    const { problems, leaf: before } = pathProblemsWith(socketPath, { lstat, trustedUid });
    if (problems.length > 0) {
      reject(new RecomputeFailed(`the recomputation socket ${socketPath} is not one only root can have `
        + `placed: ${problems.join('; ')}`));
      return;
    }
    const nonce = randomBytes(32).toString('hex');
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(new RecomputeFailed(message));
    };
    const sock = connect({ path: socketPath });
    const timer = setTimeout(() => fail(`the recomputation unit at ${socketPath} did not answer within `
      + `${timeoutSeconds} s`), timeoutSeconds * 1000);
    sock.on('error', (e) => fail(`cannot reach the recomputation unit at ${socketPath}: ${e.code ?? e.message}`));
    sock.on('data', (d) => {
      size += d.length;
      if (size > maxBytes) return fail(`the recomputation unit answered more than ${maxBytes} bytes`);
      chunks.push(d);
    });
    sock.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const { status, body, reason } = readReply(Buffer.concat(chunks), nonce);
        resolve({ status, stdout: body.toString('utf8'), stderr: reason });
      } catch (e) {
        reject(e);
      }
    });
    sock.on('connect', () => {
      // The second look: the path still names the inode that was checked, so the socket was not
      // swapped between the check and the connection.
      let again;
      try { again = lstat(socketPath); } catch (e) { return fail(`the recomputation socket ${socketPath} is gone: ${e.code ?? e.message}`); }
      if (again.dev !== before.dev || again.ino !== before.ino) {
        return fail(`the recomputation socket ${socketPath} was replaced between the check and the connection`);
      }
      // The header, then the batch, then a half-close: the tool reads its stdin to the end.
      sock.end(`${REQUEST_HEADER} nonce=${nonce}\n${text}`);
    });
  });
}
