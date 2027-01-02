// input-files.mjs — THE FILES ANOTHER ACCOUNT HANDS OVER, for the site publish.
//
// The site publish reads the follower's snapshot, sealed histories and re-decided sets, which are
// another account's. Such an input is a PLAIN FILE BELOW PLAIN FOLDERS: no part of its path is a
// link, and it is a regular file. It is opened one folder at a time, each one inside the folder
// opened before it, and read through that one descriptor. So the file that was checked is the file
// that is read, whatever happens to the names meanwhile. A caller that uses a file twice compares the
// second reading with the first (`sha256` in site-publish.mjs's copies).
//
// An input that is there and cannot be opened is refused, never taken as absent. A hard link is the
// file itself; the kernel lets an account make one only to a file it may write
// (`fs.protected_hardlinks`).
import { createHash } from 'node:crypto';
import { openSync, closeSync, fstatSync, readFileSync, readSync, readdirSync, existsSync, constants as C } from 'node:fs';
import { resolve } from 'node:path';

export class InputFileRefused extends Error {
  constructor(msg) { super(msg); this.name = 'InputFileRefused'; this.exitCode = 66; }
}

// O_PATH (node does not name it): a folder on the way needs to be passable, not listable.
const O_PATH = 0o10000000;
const FOLDER = C.O_DIRECTORY | C.O_NOFOLLOW;
// O_NONBLOCK: opening a pipe must not wait for its other end.
const FILE = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;

/** The descriptor of `path`, or null when something on the way is not there. */
function openPlain(path, flags) {
  const full = resolve(path);
  // Elsewhere than on Linux no path leads into an opened folder, so only the last name is held to
  // the rule there: those are people's own runs, over their own files.
  if (process.platform !== 'linux') {
    try { return openSync(full, flags); } catch (e) { return absentOrRefused(e, full); }
  }
  const names = full.split('/').filter(Boolean);
  let fd = openSync('/', O_PATH | C.O_DIRECTORY);
  try {
    for (let i = 0; i < names.length; i++) {
      let next;
      try {
        next = openSync(`/proc/self/fd/${fd}/${names[i]}`, i === names.length - 1 ? flags : O_PATH | FOLDER);
      } catch (e) { return absentOrRefused(e, `/${names.slice(0, i + 1).join('/')}`); }
      closeSync(fd);
      fd = next;
    }
    const opened = fd;
    fd = null;
    return opened;
  } finally { if (fd !== null) closeSync(fd); }
}

function absentOrRefused(e, at) {
  if (e.code === 'ENOENT') {
    // Without /proc nothing could be opened, and an input must not look absent for that.
    if (process.platform === 'linux' && !existsSync('/proc/self/fd')) throw new InputFileRefused('/proc is not there, so no input can be opened');
    return null;
  }
  if (e.code === 'ELOOP' || e.code === 'ENOTDIR') throw new InputFileRefused(`${at} is a link, or is not a folder: an input is a plain file below plain folders`);
  throw new InputFileRefused(`${at} cannot be opened (${e.code ?? e.name})`);
}

/** The bytes of the input `path`, or null when it is not there. */
export function readInputFile(path) {
  const fd = openPlain(path, FILE);
  if (fd === null) return null;
  try {
    if (!fstatSync(fd).isFile()) throw new InputFileRefused(`${path} is not a regular file`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

// `mtime` is what a program can set, `ctime` is the file system's own: the last change of bytes, owner, rights or links.
const told = (st) => ({ size: String(st.size), mtime: String(st.mtimeNs), ctime: String(st.ctimeNs), ino: String(st.ino), dev: String(st.dev) });

/** What the file system says of the input `path` (size, mtime, ctime, ino, dev, as text), or null when it is not there. */
export function statInputFile(path) {
  const fd = openPlain(path, FILE);
  if (fd === null) return null;
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) throw new InputFileRefused(`${path} is not a regular file`);
    return told(st);
  } finally { closeSync(fd); }
}

const CHUNK = Buffer.allocUnsafe(1 << 20);

/** The sha256 and length of the input `path`, read once, and what the file system said of the very
 *  file that was read; null when it is not there. A file that changes while it is read is refused. */
export function digestInputFile(path) {
  const fd = openPlain(path, FILE);
  if (fd === null) return null;
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new InputFileRefused(`${path} is not a regular file`);
    const h = createHash('sha256');
    let bytes = 0;
    for (let n; (n = readSync(fd, CHUNK, 0, CHUNK.length, null)) > 0;) { h.update(CHUNK.subarray(0, n)); bytes += n; }
    const stat = told(before);
    const after = told(fstatSync(fd, { bigint: true }));
    if (JSON.stringify(stat) !== JSON.stringify(after) || String(bytes) !== stat.size) {
      throw new InputFileRefused(`${path} changed while it was read`);
    }
    return { sha256: h.digest('hex'), bytes, stat };
  } finally { closeSync(fd); }
}

/** The same, for an input that must be there. */
export function needInputFile(path) {
  const bytes = readInputFile(path);
  if (bytes === null) throw new InputFileRefused(`${path} is not there`);
  return bytes;
}

/** The names in the input folder `path`, sorted; none when it is not there. */
export function listInputFolder(path) {
  const fd = openPlain(path, C.O_RDONLY | FOLDER);
  if (fd === null) return [];
  try { return readdirSync(process.platform === 'linux' ? `/proc/self/fd/${fd}` : path).sort(); } finally { closeSync(fd); }
}
