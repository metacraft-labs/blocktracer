// stated-bytes.mjs — S5-CONTAINER-BYTES, THE STRONGER CHECK, for the readers written in JavaScript.
//
// A row that states `containerSha256` names its container's exact bytes, and one that states
// `sourcesSha256` its sources file's; a row stating `containerSha256` and no `sourcesSha256` was
// decided with no sources file. A reader checks the bytes it USES against the row it holds, and a
// mismatch means "not there yet": the follower is replacing this trace (lib/held-containers.mjs
// moves a replaced block's replay in after the save that names it), and the next run should pass.
// A row with neither member is checked by size alone, as before. The Nim reader's twin is
// `readStated` in src/blocktracer/chain/ingest.nim.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** The bytes at `path`, or null when there is no file. */
export function readIfThere(path) {
  return existsSync(path) ? readFileSync(path) : null;
}

/** Why the bytes are not the row's (a sentence), or null. `ct`/`sources`: the bytes read, or null for no file. */
export function statedBytesProblem(row, ct, sources) {
  const digest = (bytes) => (bytes == null ? null : { sha256: sha256(bytes) });
  return statedDigestProblem(row, digest(ct), digest(sources));
}

/** The same over digests (`{ sha256 }`, or null for a file that is not there), however they were got. */
export function statedDigestProblem(row, ct, sources) {
  if (typeof row?.containerSha256 === 'string') {
    if (ct == null) return `states containerSha256 ${row.containerSha256} and there is no container`;
    if (ct.sha256 !== row.containerSha256) return `states containerSha256 ${row.containerSha256} and the container has sha256 ${ct.sha256}`;
  }
  if (typeof row?.sourcesSha256 === 'string') {
    if (sources == null) return `states sourcesSha256 ${row.sourcesSha256} and there is no sources file`;
    if (sources.sha256 !== row.sourcesSha256) return `states sourcesSha256 ${row.sourcesSha256} and the sources file has sha256 ${sources.sha256}`;
  } else if (typeof row?.containerSha256 === 'string' && sources != null) {
    return 'states its container\'s digest and no sources digest (it was decided with no sources file), and there is a sources file';
  }
  return null;
}

/** How many hex digits of a digest or block hash name an archive key. */
export const KEY_DIGITS = 16;
const keyPart = (hex) => String(hex).replace(/^0x/, '').slice(0, KEY_DIGITS).toLowerCase();

/**
 * THE ARCHIVE'S NAMES FOR A ROW'S FILES (the uploader, infra services/blocktracer-ingest). A row
 * that states its container's bytes has them under keys that name those bytes, so a replaced
 * trace arrives beside the old one and nothing is overwritten:
 *   container  captures/<chain>/<tx>.<containerSha256:16>.ct
 *   sources    captures/<chain>/<tx>.<sourcesSha256:16>.json (none when the row states none)
 *   row        captures/<chain>/<tx>.<blockHash:16>.<containerSha256:16>.tx.json
 * The full digest is still compared wherever the bytes are read (`statedBytesProblem`). A row
 * stating neither digest keeps the old names, `<tx>.ct`, `<tx>.json` and `<tx>.tx.json`.
 * Returns the names relative to `captures/<chain>/`; `sources` null when there is none to read.
 */
export function archiveNames(row) {
  const tx = row.txHash;
  if (typeof row?.containerSha256 !== 'string') {
    return { ct: `${tx}.ct`, sources: `${tx}.json`, row: `${tx}.tx.json` };
  }
  const c = keyPart(row.containerSha256);
  return {
    ct: `${tx}.${c}.ct`,
    sources: typeof row.sourcesSha256 === 'string' ? `${tx}.${keyPart(row.sourcesSha256)}.json` : null,
    row: typeof row.blockHash === 'string' ? `${tx}.${keyPart(row.blockHash)}.${c}.tx.json` : null,
  };
}

/** What a refusal or hold says about it. */
export const REPLACING_NOTE = 'the follower is replacing this trace, the next run should pass';
/** A hold for the same transaction in this many runs in a row is an error, not a replacement. */
export const REPLACING_RUNS_ERROR = 3;

// ── THE RUNS IN A ROW, KEPT BY THE SITE TICK ─────────────────────────────────────────────────
//
// `site-publish.mjs delta --replacing-state FILE`. The tick's last manifest moves only when it
// publishes, so a count taken from it stops at 1 on every tick that publishes nothing, and a hold
// that never ends would never become the error. This file is read and rewritten on EVERY run that
// gets as far as deciding the holds, published or not, and left as it is by one that fails before.
// An entry is a transaction held as replacing, with the block hash of its row: held again, its
// count goes up by one; no longer held, it goes; another replacement of the same transaction (its
// row names another block) starts again at 1. The holds themselves never depend on this file.
export const REPLACING_STATE_FORMAT = 'blocktracer/site-replacing@1';
/** What the count is when the run was given no state file: never a number. */
export const REPLACING_NOT_KEPT = 'not kept';

/**
 * The state at `path`: `{ entries, problem }`. No file is a first run (`entries` empty, no
 * problem). A file that cannot be read or is not this format is `problem` (a sentence) with
 * `entries` empty: the caller names it as an error and writes the file fresh, so one bad file
 * does not stop the site for good.
 */
export function readReplacingState(path) {
  if (!existsSync(path)) return { entries: {}, problem: null };
  let doc;
  try { doc = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { return { entries: {}, problem: `${path} cannot be read as JSON (${String(e?.code ?? e?.name ?? 'error')})` }; }
  const entries = doc?.entries;
  if (doc?.format !== REPLACING_STATE_FORMAT || !entries || typeof entries !== 'object' || Array.isArray(entries)) {
    return { entries: {}, problem: `${path} is not a ${REPLACING_STATE_FORMAT} file` };
  }
  for (const [tx, e] of Object.entries(entries)) {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(tx) || !e || !(e.blockHash === null || typeof e.blockHash === 'string')
        || !Number.isSafeInteger(e.runs) || e.runs < 1) {
      return { entries: {}, problem: `${path} has an entry that is not {blockHash, runs}` };
    }
  }
  return { entries, problem: null };
}

/**
 * This run's counts. `held`: `[{ tx, blockHash }]`, the transactions held as replacing now.
 * `entries`: the state read, or null when no state file was given. Returns `{ runs, entries }`:
 * `runs` `{tx: n}` for the manifest (`{tx: 'not kept'}` without a state file), `entries` the state
 * to write (only what is held now).
 */
export function replacingCounts(held, entries) {
  const runs = {}, next = {};
  for (const { tx, blockHash } of [...held].sort((a, b) => (a.tx < b.tx ? -1 : a.tx > b.tx ? 1 : 0))) {
    if (tx in runs) continue;
    if (entries === null) { runs[tx] = REPLACING_NOT_KEPT; continue; }
    const before = entries[tx];
    const n = before && before.blockHash === blockHash ? before.runs + 1 : 1;
    runs[tx] = n;
    next[tx] = { blockHash, runs: n };
  }
  return { runs, entries: entries === null ? null : next };
}

/** Write the state atomically (a temporary file beside it, then rename), readable by its owner only. */
export function writeReplacingState(path, entries) {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ format: REPLACING_STATE_FORMAT, entries }, null, 1) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}
