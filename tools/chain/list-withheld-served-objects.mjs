#!/usr/bin/env node
// List the ALREADY-SERVED trace objects of newly withheld transactions. READ-ONLY.
//
// Source-Resolution §4.4: a transaction whose executed classes are not pinned to its block shows
// none of them at source level, and the generation that decides so states it as the
// transaction's `sourceWithheld`. Objects served before that stay where they are, because a trace
// is content-addressed and the new generation addresses the transaction's trace elsewhere (its
// display decision is the empty set's). Yet the deploy's served-tree check (check-served-trees.mjs)
// judges every container of the transaction, served or uploaded, at any address. So the first
// deploy after a withholding fails on the old objects until they leave the origin.
//
// This tool names exactly those objects and nothing else. It deletes nothing, writes nothing
// to any origin or tree, and has no verb that could; the only thing it writes is the helper's
// own build and verdict cache. It runs the SAME helper, with the same inputs, as
// check-served-trees.mjs, so the list cannot drift from the rule that fails the deploy:
//
//   node tools/chain/list-withheld-served-objects.mjs --site DIR --pointer-targets DIR \
//        --chain C --tx HASH [--tx HASH …] [--cache DIR] [--drops FILE] [--helper BIN] [--json]
//        [--private-path-patterns FILE] [--private-path-allowlist FILE]
//
// --site is the tree about to be uploaded (it builds the generation that withholds the
// transactions); --pointer-targets is the staged copy of what the origin serves now
// (tools/chain/stage-live-data-plane.sh). A trace directory is listed only when:
//
//   1. the check reports a `withheld-trace` or `withheld-debug-data` finding inside it;
//   2. its manifest names one of the --tx transactions on --chain;
//   3. the staged live copy holds it and the upload does NOT. A directory the upload carries is
//      the new generation's own and is never listed: a finding there is a defect in the upload,
//      reported separately and failing this run.
//
// The --json document also states the trees and the generation it was made for (`stagedIdentity`,
// `uploadIdentity`, `generation`), so the sha256 an operator records covers them: a deploy that
// takes the listing as its excuse is refused unless the trees it reads have those identities.
//
// Output, per transaction: each listed trace directory, the findings that name it, and every
// key the live copy holds under it (the manifest, container, positions and call trace together,
// because a trace directory is one object to a reader). Any other finding of the check is
// printed as NOT COVERED: removing the listed keys will not make the deploy pass while one
// remains. Exit 0 when every finding is covered, 1 when some is not, 2 on bad input.
//
// ALARMS. What the check names and does not refuse, because the origin serves it already, in a
// directory of a --tx transaction that the upload does not carry, is listed too, apart from the
// findings (`alarms` in the --json document): removing it is as much the operator's, and the
// deploy passes without it, so it is no part of an excuse. An alarm anywhere else is in
// `otherAlarms`. Neither changes the exit code.
//
// Removal is the operator's, one delete per listed key, from the runbook that governs it; this
// tool only names the keys.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHelper, liveCopyRefusals, helperArgs, servedGenerationOf, traceDirOf, treeIdentity,
  uploadCarriesTraceDir } from './check-served-trees.mjs';

// The trace-directory rule is the check's own, so the lister and the excuse cannot disagree.
export { traceDirOf };

const WITHHELD_CHECKS = new Set(['withheld-trace', 'withheld-debug-data']);
const TX = /^0x[0-9a-fA-F]{64}$/;

function parseArgs(argv) {
  const o = { txs: [], json: false };
  const take = (i) => { if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--site': case '--upload-tree': o.site = take(i); i++; break;
      case '--pointer-targets': o.live = take(i); i++; break;
      case '--chain': o.chain = take(i); i++; break;
      case '--tx': o.txs.push(take(i)); i++; break;
      case '--cache': o.cache = take(i); i++; break;
      case '--drops': o.drops = take(i); i++; break;
      case '--private-path-patterns': o.patterns = take(i); i++; break;
      case '--private-path-allowlist': o.allowlist = take(i); i++; break;
      case '--helper': o.helper = take(i); i++; break;
      case '--json': o.json = true; break;
      default: throw new Error(`unknown argument ${a}`);
    }
  }
  if (!o.site) throw new Error('--site DIR is required: the tree about to be uploaded');
  if (!o.live) throw new Error('--pointer-targets DIR is required: the staged copy of what the origin serves');
  if (!o.chain) throw new Error('--chain C is required');
  if (o.txs.length === 0) throw new Error('at least one --tx HASH is required');
  for (const t of o.txs) if (!TX.test(t)) throw new Error(`--tx ${t} is not a 0x-prefixed 32-byte hash`);
  return o;
}

/** Every file under `root/dir`, as tree-relative keys, sorted. */
function keysUnder(root, dir) {
  const out = [];
  const walk = (rel) => {
    for (const n of readdirSync(join(root, rel)).sort()) {
      const r = `${rel}/${n}`;
      if (statSync(join(root, r)).isDirectory()) walk(r); else out.push(r);
    }
  };
  if (existsSync(join(root, dir))) walk(dir);
  return out;
}

function manifestOf(root, dir) {
  try { return JSON.parse(readFileSync(join(root, dir, 'manifest.json'), 'utf8')); } catch { return null; }
}

/**
 * The listing, from the helper's findings: `{ listed: Map<tx, [{dir, findings, keys}]>,
 * uncovered: [finding] }`. Pure over its inputs; exported for the selftest. `checks` are the
 * checks whose findings may be listed, or null for all (the alarms).
 */
export function listFromFindings(findings, { site, live, chain, txs, checks = WITHHELD_CHECKS }) {
  const wanted = new Set(txs.map((t) => t.toLowerCase()));
  const byDir = new Map();
  const uncovered = [];
  for (const f of findings) {
    const dir = !checks || checks.has(f.check) ? traceDirOf(f.object) : null;
    if (dir === null) { uncovered.push({ ...f, why: 'not a withheld-trace finding' }); continue; }
    if (uploadCarriesTraceDir(site, dir)) { // the upload's own
      uncovered.push({ ...f, why: 'the upload itself carries this trace directory' });
      continue;
    }
    if (!existsSync(join(live, dir))) {
      uncovered.push({ ...f, why: 'the staged live copy does not hold this trace directory' });
      continue;
    }
    const m = manifestOf(live, dir);
    const tx = typeof m?.tx === 'string' ? m.tx.toLowerCase() : '';
    if (m?.chain !== chain || !wanted.has(tx)) {
      uncovered.push({ ...f, why: `its manifest names ${m?.chain ?? '?'}/${tx || '?'}, not one of the named transactions` });
      continue;
    }
    if (!byDir.has(dir)) byDir.set(dir, { tx, dir, findings: [] });
    byDir.get(dir).findings.push(f);
  }
  const listed = new Map();
  for (const e of [...byDir.values()].sort((a, b) => (a.dir < b.dir ? -1 : 1))) {
    e.keys = keysUnder(live, e.dir);
    if (!listed.has(e.tx)) listed.set(e.tx, []);
    listed.get(e.tx).push(e);
  }
  return { listed, uncovered };
}

export function main(argv = process.argv.slice(2)) {
  let o;
  try { o = parseArgs(argv); } catch (e) {
    console.error(`list-withheld-served-objects: ${e.message}`);
    return 2;
  }
  const refused = liveCopyRefusals(o.live, [o.chain]);
  if (refused.length) {
    for (const r of refused) console.error(`list-withheld-served-objects: REFUSED: ${r}`);
    return 2;
  }
  const cacheDir = o.cache ?? join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? '/tmp', '.cache'),
    'blocktracer', 'served-trees');
  let helper;
  try { helper = resolveHelper({ helper: o.helper, cacheDir }); } catch (e) {
    console.error(`list-withheld-served-objects: ${e.message}`);
    return 2;
  }
  // The arguments check-served-trees.mjs gives the helper, from the one builder both use.
  const args = helperArgs({ site: o.site, live: o.live, chains: [o.chain], cacheDir,
    drops: o.drops, patterns: o.patterns, allowlist: o.allowlist });
  const r = spawnSync(helper, args, { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* reported below */ }
  if (!out || (r.status !== 0 && r.status !== 1)) {
    console.error(`list-withheld-served-objects: the tree check did not complete (exit ${r.status})`);
    return 2;
  }
  const { listed, uncovered } = listFromFindings(out.findings, { site: o.site, live: o.live, chain: o.chain, txs: o.txs });
  // Kept apart: a listing used as an excuse states only what the check refuses.
  const alarms = listFromFindings(out.alreadyServed ?? [],
    { site: o.site, live: o.live, chain: o.chain, txs: o.txs, checks: null });
  // THE TREES AND THE GENERATION THE LISTING WAS MADE FOR, inside it, so the sha256 the operator
  // records covers them: a deploy that uses the listing as its excuse recomputes both identities
  // from the trees it reads and is refused unless they are these (check-served-trees.mjs).
  let stagedIdentity;
  let uploadIdentity;
  try {
    stagedIdentity = treeIdentity(o.live);
    uploadIdentity = treeIdentity(o.site);
  } catch (e) {
    console.error(`list-withheld-served-objects: a tree has no identity: ${e.message}`);
    return 2;
  }
  const generation = servedGenerationOf(o.site, o.live, o.chain);
  if (!generation) {
    console.error(`list-withheld-served-objects: neither tree names a generation of ${o.chain}`);
    return 2;
  }
  if (o.json) {
    console.log(JSON.stringify({ chain: o.chain, generation, stagedIdentity, uploadIdentity,
      listed: Object.fromEntries([...listed].map(([tx, dirs]) => [tx, dirs.map((d) => ({
        dir: d.dir, keys: d.keys, findings: d.findings.map((f) => `[${f.check}] ${f.object}: ${f.what}`) }))])),
      uncovered: uncovered.map((f) => ({ finding: `[${f.check}] ${f.object}: ${f.what}`, why: f.why })),
      alarms: Object.fromEntries([...alarms.listed].map(([tx, dirs]) => [tx, dirs.map((d) => ({
        dir: d.dir, keys: d.keys, alarms: d.findings.map((f) => `[${f.check}] ${f.object}: ${f.what}`) }))])),
      otherAlarms: alarms.uncovered.map((f) => ({ alarm: `[${f.check}] ${f.object}: ${f.what}`, why: f.why })) }, null, 1));
  } else {
    for (const tx of o.txs.map((t) => t.toLowerCase())) {
      const dirs = listed.get(tx) ?? [];
      console.log(`${o.chain} ${tx}: ${dirs.length} served trace director${dirs.length === 1 ? 'y' : 'ies'}`);
      for (const d of dirs) {
        for (const f of d.findings) console.log(`  finding  [${f.check}] ${f.object}: ${f.what}`);
        for (const k of d.keys) console.log(`  key      ${k}`);
      }
      for (const d of alarms.listed.get(tx) ?? []) {
        for (const f of d.findings) console.log(`  alarm    [${f.check}] ${f.object}: ${f.what}`);
        if (dirs.some((x) => x.dir === d.dir)) continue;   // its keys are above
        for (const k of d.keys) console.log(`  key      ${k}`);
      }
    }
    for (const f of alarms.uncovered) console.log(`ALARM NOT LISTED  [${f.check}] ${f.object}: ${f.what} (${f.why})`);
    for (const f of uncovered) console.log(`NOT COVERED  [${f.check}] ${f.object}: ${f.what} (${f.why})`);
  }
  return uncovered.length ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main();
