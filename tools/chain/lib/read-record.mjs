// read-record.mjs — WHAT THE SITE PUBLISH READ BEFORE, so that a tick doesn't read the whole
// archive again to find one new trace.
//
// The delta holds every container and sources file to the digest its row or its seal states. The
// record keeps, per file, the digest it had and what the file system said of it then: size, both
// times (nanoseconds), inode and device. A file of which all are the same is not read again.
//
// WHAT THAT DOESN'T SEE is bytes that go bad below the file system: a damaged disk. The daily full
// re-verify is given no record, reads everything, and fails when a file is not the bytes its row
// names; and whoever uses the bytes holds them to their digest again (`chain/raw_container.nim`).
//
// A file changed moments ago is not recorded: a second change within the clock's own step would
// leave its times as they are. The next run reads it once more.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { digestInputFile, statInputFile } from './input-files.mjs';

export const READ_RECORD_FORMAT = 'blocktracer/read-record@1';
const SETTLED_NS = 2_000_000_000n;
const HEX = /^[0-9a-f]{64}$/;
const FACTS = ['size', 'mtime', 'ctime', 'ino', 'dev'];
const same = (a, b) => FACTS.every((k) => typeof a[k] === 'string' && a[k] === b[k]);
const changedAt = (st) => (BigInt(st.mtime) > BigInt(st.ctime) ? BigInt(st.mtime) : BigInt(st.ctime));

/** The reader a run without a record uses: every file is read. */
export const readEverything = Object.freeze({
  digest: (path) => { const d = digestInputFile(path); return d && { sha256: d.sha256, bytes: d.bytes }; },
  listed: false,
});

/**
 * A reader over the record at `path`. A record that is missing, or is none, is an empty one:
 * everything is read, and said so in `problem`.
 */
export function openReadRecord(path, { now = () => BigInt(Date.now()) * 1_000_000n } = {}) {
  let files = {}, problem = null;
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    if (doc?.format !== READ_RECORD_FORMAT || !doc.files || typeof doc.files !== 'object') throw new Error(`is not ${READ_RECORD_FORMAT}`);
    files = doc.files;
  } catch (e) { problem = e.code === 'ENOENT' ? null : `${path} ${e.message}`; }
  const next = {};
  const seen = new Map();
  const count = { read: 0, readBytes: 0, known: 0 };
  return {
    listed: true,
    problem,
    count,
    digest(file) {
      const st = statInputFile(file);
      if (st === null) return null;
      // Asked for twice in one run, it is read once.
      const mine = seen.get(file);
      if (mine && same(mine.stat, st)) return { sha256: mine.sha256, bytes: mine.bytes };
      const was = Object.hasOwn(files, file) ? files[file] : null;
      if (was && HEX.test(was.sha256) && same(was, st)) {
        next[file] = was;
        count.known += 1;
        return { sha256: was.sha256, bytes: Number(st.size) };
      }
      const d = digestInputFile(file);
      if (d === null) return null;
      count.read += 1;
      count.readBytes += d.bytes;
      seen.set(file, d);
      if (now() - changedAt(d.stat) > SETTLED_NS) next[file] = { ...d.stat, sha256: d.sha256 };
      return { sha256: d.sha256, bytes: d.bytes };
    },
    /** Only what this run used stays. Whole or not at all. */
    save() {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ format: READ_RECORD_FORMAT, files: next }) + '\n', { mode: 0o600 });
      renameSync(tmp, path);
    },
  };
}
