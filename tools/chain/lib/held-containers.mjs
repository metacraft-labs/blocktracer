// held-containers.mjs — WHERE A REPLAY FOR A REPLACED BLOCK WRITES UNTIL THE SWAP IS INSTALLED.
//
// A follower row names its container and sources by transaction hash (`ct/<tx>.ct`,
// `sources/<tx>.json`; site-publish.mjs copies them under those names). A transaction listed by
// a replaced block above finality (lib/finality.mjs `PendingReplacements`) is replayed on the NEW
// block while the record still holds the OLD block and the old row, which names the same two
// paths. Written in place, that replay would silently change the container of a row the record
// keeps, and if the swap is then dropped the old row would point at a trace of another block's
// state. So it writes here, `<snapshot>/.held/<new block hash>/{ct,sources}/`, and:
//   - when the swap is installed, the record is SAVED FIRST and then each file is moved to its
//     place (`promoteHeld`);
//   - when the swap is dropped, its files are removed (`discardHeld`);
//   - at start, what a stop left behind is finished (`recoverHeld`): a transaction whose row in the
//     saved record names that block hash is installed, any other is removed; a move that failed
//     while running is tried again after the follower's next save.
// Nothing should ever publish, copy or archive from `.held/`: it holds replays of blocks the
// record does not hold.
// The save comes first so that a stop between the two leaves a record whose new rows `recoverHeld`
// completes, never an old row whose container was replaced.
import { mkdir, rename, rm, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const HASH = /^0x[0-9a-f]{1,64}$/;
const TX = /^0x[0-9a-fA-F]{1,64}$/;   // a file name, never a path
const MARK = '.replacing';

// SOURCES FIRST, THE CONTAINER LAST: a move that stops half-way leaves the new sources beside the
// old container, never the new container beside old sources.
const relsOf = (txHash) => [`sources/${txHash}.json`, `ct/${txHash}.ct`];

/** The folder a replay of `txHash` for block `blockHash` writes into while that block is held;
 *  created, with one MARKER per file (`<file>.replacing`) written BEFORE the replay: "this
 *  transaction's file in place is to be replaced by this block's". A replay that writes no
 *  sources file leaves only the marker, and installing it then removes the replaced block's
 *  sources, which a reader takes by default even for a row naming none. */
export async function heldBase(snapDir, blockHash, txHash) {
  if (!HASH.test(String(blockHash))) throw new Error(`heldBase: not a block hash: ${blockHash}`);
  if (!TX.test(String(txHash))) throw new Error(`heldBase: not a transaction hash: ${txHash}`);
  const base = join(snapDir, '.held', blockHash);
  await mkdir(join(base, 'ct'), { recursive: true });
  await mkdir(join(base, 'sources'), { recursive: true });
  // Nothing an earlier replay of this transaction for this block left (one whose row was never
  // written) may be taken for this replay's.
  for (const rel of relsOf(txHash)) { await rm(join(base, rel), { force: true }); await rm(join(base, rel + MARK), { force: true }); }
  for (const rel of relsOf(txHash)) await writeFile(join(base, rel + MARK), '');
  return base;
}

// ONE FILE IN PLACE, in an order a stop can be finished from by running this again (`recoverHeld`):
//   a held file: its marker goes FIRST, then the file moves in. Stopped between: no marker, a held
//     file, which the next run moves in.
//   no held file, a marker: the file in place (the replaced block's) goes FIRST, then the marker.
//     Stopped between: the marker again, and the removal again (nothing to remove).
//   neither: done. So a moved file is never removed.
async function installOne(snapDir, base, rel, renameFile) {
  if (existsSync(join(base, rel))) {
    await rm(join(base, rel + MARK), { force: true });
    await renameFile(join(base, rel), join(snapDir, rel));
  } else if (existsSync(join(base, rel + MARK))) {
    await rm(join(snapDir, rel), { force: true });
    await rm(join(base, rel + MARK), { force: true });
  }
}

/** After the record holding `rows` (installed rows of held blocks) was SAVED: put their files in
 *  place. Returns the rows whose move failed; the running follower tries them again after its
 *  next save, and a start finishes them (`recoverHeld`). A failure is logged, never thrown: the
 *  record is already saved.
 *  `snap`, the record as saved: a file moves in only while the record's row for its transaction
 *  still names its block. A move retried after a later change of that row (a reorg dropped it, and
 *  a replay in place wrote another) would put the old block's file over the new one, so such held
 *  files are removed instead. */
export async function promoteHeld(snapDir, rows, log = () => {}, { renameFile = rename, snap = null } = {}) {
  const failed = [];
  for (const r of rows) {
    if (!HASH.test(String(r.blockHash)) || !TX.test(String(r.txHash))) continue;
    const base = join(snapDir, '.held', r.blockHash);
    try {
      if (snap && !(snap.transactions ?? []).some((t) => t.txHash === r.txHash && t.blockHash === r.blockHash)) {
        await discardHeld(snapDir, [r], { dropEmptyAfter: false });
        log({ event: 'held-container-stale', tx: r.txHash, block: r.blockNumber, hash: r.blockHash,
              consequence: 'the record no longer names this block for it; its held files are removed, not moved' });
        continue;
      }
      for (const rel of relsOf(r.txHash)) await installOne(snapDir, base, rel, renameFile);
      log({ event: 'held-container-installed', tx: r.txHash, block: r.blockNumber, hash: r.blockHash });
    } catch (e) {
      failed.push(r);
      log({ event: 'held-container-move-failed', tx: r.txHash, block: r.blockNumber, hash: r.blockHash,
            error: String(e?.code ?? e?.message ?? e).slice(0, 80),
            consequence: 'the record names the new row; its files are moved after the next save, or at start' });
    }
  }
  try { await dropEmpty(snapDir); }
  catch (e) { log({ event: 'held-folder-cleanup-failed', error: String(e?.code ?? e?.message ?? e).slice(0, 80) }); }
  return failed;
}

/** Remove held rows' files and markers; the files in place are untouched. */
export async function discardHeld(snapDir, rows, { dropEmptyAfter = true } = {}) {
  for (const r of rows) {
    if (!HASH.test(String(r.blockHash)) || !TX.test(String(r.txHash))) continue;
    const base = join(snapDir, '.held', r.blockHash);
    for (const rel of relsOf(r.txHash)) {
      await rm(join(base, rel), { force: true });
      await rm(join(base, rel + MARK), { force: true });
    }
  }
  if (dropEmptyAfter) await dropEmpty(snapDir);
}

/** A dropped swap: remove each block's WHOLE `.held/<hash>/`, whatever wrote into it: a replay
 *  that ended without a row (a cross-check stop in flight, a block that moved) leaves files no row
 *  names, and a later start must not install them under a row that came to name that hash. */
export async function discardHeldBlocks(snapDir, hashes) {
  for (const h of hashes) {
    if (!HASH.test(String(h))) continue;
    await rm(join(snapDir, '.held', h), { recursive: true, force: true });
  }
  await dropEmpty(snapDir);
}

/** At start: finish what a stop left in `.held/` against the SAVED record `snap`: a transaction
 *  whose row there names that block hash is installed (`installOne`), any other is removed. */
export async function recoverHeld(snapDir, snap, log = () => {}) {
  const root = join(snapDir, '.held');
  if (!existsSync(root)) return { promoted: 0, removed: 0 };
  let promoted = 0, removed = 0;
  for (const hash of await readdir(root)) {
    if (!HASH.test(hash)) continue;
    const txs = new Set();
    for (const dir of ['ct', 'sources']) {
      const d = join(root, hash, dir);
      if (!existsSync(d)) continue;
      for (const f of await readdir(d)) txs.add(f.replace(MARK, '').replace(/\.(ct|json)$/, ''));
    }
    for (const tx of txs) {
      if (!TX.test(tx)) continue;
      const installed = (snap.transactions ?? []).some((t) => t.txHash === tx && t.blockHash === hash);
      if (installed) {
        for (const rel of relsOf(tx)) await installOne(snapDir, join(root, hash), rel, rename);
        promoted++;
      } else {
        await discardHeld(snapDir, [{ txHash: tx, blockHash: hash }]);
        removed++;
      }
    }
  }
  await dropEmpty(snapDir);
  if (promoted || removed) {
    log({ event: 'held-containers-recovered', promoted, removed,
          consequence: 'a stop had left replays of a replaced block in .held/; installed ones finished in place, the rest removed' });
  }
  return { promoted, removed };
}

async function dropEmpty(snapDir) {
  const root = join(snapDir, '.held');
  if (!existsSync(root)) return;
  for (const hash of await readdir(root)) {
    const base = join(root, hash);
    const left = (await Promise.all(['ct', 'sources'].map(async (d) => existsSync(join(base, d)) ? (await readdir(join(base, d))).length : 0)))
      .reduce((a, b) => a + b, 0);
    if (!left) await rm(base, { recursive: true, force: true });
  }
  if (!(await readdir(root)).length) await rm(root, { recursive: true, force: true });
}
