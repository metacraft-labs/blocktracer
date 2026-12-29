#!/usr/bin/env node
// check-aptos-rebuild-records.mjs — does an Aptos snapshot tree show source only beside the
// producer's own rebuild records?
//
//   node tools/chain/check-aptos-rebuild-records.mjs TREE
//
// The Aptos producer publishes a module's source only after rebuilding it in its sandbox and
// finding the capture's files byte-equal to the rebuilt ones, and it writes one rebuild record
// per such module (`lib/aptos-rebuild.mjs`). Where the sandbox cannot be made it fails closed:
// it publishes no source and no record, and nothing about the tree looks broken. A build that
// silently stopped handing the producer its sandbox would therefore ship a tree with no source
// and no error. This check is what makes that loud. `nix build .#aptos-capture-tree` runs it on
// the tree it installs, and it fails, naming why, when:
//
//   * the snapshot lists no rebuild record at all;
//   * a listed record is missing, lies outside `rebuild/aptos/`, or its bytes do not hash to
//     the SHA-256 the snapshot lists for it;
//   * a record's unit is not a full byte-equality match of built and deployed bytes;
//   * a record names no source map for its unit, or names one that is not a file under
//     `sourcemaps/aptos/` in the tree, or whose bytes do not hash to the SHA-256 the record
//     gives for it;
//   * a file under `sourcemaps/aptos/` is named by no record (a stray map);
//   * a source bundle is tied to no record of its own: one whose unit is at the bundle's
//     address and whose `deployed` SHA-256 is the bundle's code hash, and which binds EVERY
//     text the bundle shows, whole, by path and SHA-256 of all its bytes in its own
//     `sourceDigest.files` (a text bound only by some other record does not count);
//   * a module a row calls resolved has not exactly one record (its address, and its code
//     hash as the record's `deployed`).
//
// Exit 0 with a one-line summary, 1 with every problem found.

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** The problems of the tree at `root` (empty when it passes), and what it counted. */
export function checkRebuildRecords(root) {
  const problems = [];
  const snap = JSON.parse(readFileSync(join(root, 'snapshot.json'), 'utf8'));
  const list = Array.isArray(snap.rebuildRecords) ? snap.rebuildRecords : [];
  if (list.length === 0) problems.push('the snapshot lists no rebuild record, so no module of it was rebuilt');
  const records = [];   // { address, deployed, files } of every record that hashed as listed
  const mapPaths = new Set();
  let maps = 0;
  for (const e of list) {
    const where = `record ${e?.path} (${e?.unit})`;
    if (typeof e?.path !== 'string' || !/^rebuild\/aptos\/[^/]+\.json$/.test(e.path)) {
      problems.push(`${where}: not a path under rebuild/aptos/`);
      continue;
    }
    const p = join(root, e.path);
    if (!existsSync(p)) { problems.push(`${where}: the file is not in the tree`); continue; }
    const bytes = readFileSync(p);
    if (sha256(bytes) !== e.sha256) { problems.push(`${where}: its bytes do not hash to the listed SHA-256`); continue; }
    const r = JSON.parse(bytes.toString('utf8'));
    const u = r.units?.[e.unit];
    if (!u || u.match?.result !== 'full' || u.match?.rule !== 'move-bytes-equal@1' || u.built !== u.deployed) {
      problems.push(`${where}: its unit is not a full byte-equality match of built and deployed bytes`);
    }
    // The source map the producer compared with its rebuild, as a file of the tree.
    const map = r.artifacts?.[`sourceMap:${e.unit}`];
    if (typeof map?.path !== 'string' || !/^sourcemaps\/aptos\/[^/]+\.json$/.test(map.path)) {
      problems.push(`${where}: it names no source map under sourcemaps/aptos/`);
    } else {
      let mapBytes = null;
      try { if (lstatSync(join(root, map.path)).isFile()) mapBytes = readFileSync(join(root, map.path)); } catch { /* absent */ }
      if (mapBytes === null) problems.push(`${where}: its source map ${map.path} is not in the tree`);
      else if (sha256(mapBytes) !== map.sha256) {
        problems.push(`${where}: its source map ${map.path} does not hash to the SHA-256 the record gives`);
      } else maps++;
    }
    if (typeof map?.path === 'string') mapPaths.add(map.path);
    records.push({ path: e.path, address: String(e.unit ?? '').split('::')[0], deployed: u?.deployed,
                   files: r.sourceDigest?.files ?? {} });
  }
  // A map file no record names is not the producer's: the producer writes one per record.
  const mapDir = join(root, 'sourcemaps', 'aptos');
  if (existsSync(mapDir)) {
    for (const f of readdirSync(mapDir, { recursive: true }).map(String).sort()) {
      const rel = `sourcemaps/aptos/${f.split('\\').join('/')}`;
      if (!mapPaths.has(rel) && !lstatSync(join(root, rel)).isDirectory()) {
        problems.push(`${rel}: a source map no rebuild record names`);
      }
    }
  }
  const strip = (h) => String(h ?? '').replace(/^0x/, '');
  const ownRecords = (address, codeHash) => records.filter((x) => x.address === address
    && typeof x.deployed === 'string' && x.deployed === strip(codeHash));
  let texts = 0;
  for (const row of snap.transactions ?? []) {
    // Every module the row calls resolved stands on exactly one record.
    for (const a of row.artifacts ?? []) {
      if (a?.resolved !== true) continue;
      const n = ownRecords(a.address, a.contractClassId).length;
      if (n !== 1) {
        problems.push(`${row.txHash}: the resolved module ${a.address} (code ${a.contractClassId}) has ${n} `
          + 'rebuild records; it must have exactly one');
      }
    }
    if (!row.sourceBundles) continue;
    const doc = JSON.parse(readFileSync(join(root, row.sourceBundles), 'utf8'));
    for (const b of doc.bundles ?? []) {
      if (b.shape !== 'source') continue;
      const shown = Object.entries(b.files ?? {});
      texts += shown.length;
      // The bundle is held to the records of ITS code hash, and one of them must bind every
      // text it shows, whole: a text another module's record binds does not count.
      const own = ownRecords(b.address, b.codeHash);
      const binds = (x) => shown.every(([path, text]) => typeof text === 'string'
        && x.files[path] === sha256(Buffer.from(text, 'utf8')));
      if (own.length === 0) {
        problems.push(`${row.sourceBundles}: the source bundle of ${b.address} (code ${b.codeHash}) is tied to no `
          + 'rebuild record of its code hash');
        for (const [path] of shown) {
          problems.push(`${row.sourceBundles}: the source text ${path} is bound by no rebuild record of its bundle's `
            + `code hash (${b.codeHash})`);
        }
      } else if (!own.some(binds)) {
        const loose = shown.filter(([path, text]) => !own.some((x) => typeof text === 'string'
          && x.files[path] === sha256(Buffer.from(text, 'utf8')))).map(([path]) => path);
        for (const path of loose.length > 0 ? loose : shown.map(([p]) => p)) {
          problems.push(`${row.sourceBundles}: the source text ${path} is bound by no rebuild record of its bundle's `
            + `code hash (${b.codeHash})`);
        }
      }
    }
  }
  return { problems, records: list.length, texts, maps };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2];
  if (!root) { console.error('usage: check-aptos-rebuild-records.mjs TREE'); process.exit(2); }
  const { problems, records, texts, maps } = checkRebuildRecords(resolve(root));
  if (problems.length > 0) {
    for (const p of problems) console.error(`check-aptos-rebuild-records: ${p}`);
    process.exit(1);
  }
  console.log(`check-aptos-rebuild-records: ${records} rebuild record(s), each with its source map (${maps}), `
    + `${texts} published source text(s), each bound`);
}
