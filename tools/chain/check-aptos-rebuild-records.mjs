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
//   * a published source text is not bound, by its SHA-256 and path, in some record.
//
// Exit 0 with a one-line summary, 1 with every problem found.

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** The problems of the tree at `root` (empty when it passes), and what it counted. */
export function checkRebuildRecords(root) {
  const problems = [];
  const snap = JSON.parse(readFileSync(join(root, 'snapshot.json'), 'utf8'));
  const list = Array.isArray(snap.rebuildRecords) ? snap.rebuildRecords : [];
  if (list.length === 0) problems.push('the snapshot lists no rebuild record, so no module of it was rebuilt');
  const bound = new Map();   // path -> set of sha256 a record binds it to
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
    for (const [path, digest] of Object.entries(r.sourceDigest?.files ?? {})) {
      if (!bound.has(path)) bound.set(path, new Set());
      bound.get(path).add(digest);
    }
  }
  let texts = 0;
  for (const row of snap.transactions ?? []) {
    if (!row.sourceBundles) continue;
    const doc = JSON.parse(readFileSync(join(root, row.sourceBundles), 'utf8'));
    for (const b of doc.bundles ?? []) {
      if (b.shape !== 'source') continue;
      for (const [path, text] of Object.entries(b.files ?? {})) {
        texts++;
        if (!bound.get(path)?.has(sha256(Buffer.from(text, 'utf8')))) {
          problems.push(`${row.sourceBundles}: the source text ${path} is bound by no rebuild record`);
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
