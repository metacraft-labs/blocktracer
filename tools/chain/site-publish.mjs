#!/usr/bin/env node
// site-publish.mjs — the two steps of a continuous site-publish tick that are not the
// ingest, the render or the upload: the DELTA (what the site may publish this tick) and the
// AUDIT (does the built tree publish anything it must not).
//
// Owners: Chain-Data-Ingestion §6.2 ③ and §4.8; Publishing-And-Caching §2.5. The design
// study is docs/chains/aztec/site-publish.md §2–§3.
//
// ── THE TERMS RULE, ON THE SITE PATH ────────────────────────────────────────────────────
//
// Chain-Data-Ingestion §4.8: no artifact traceable ONLY to the keyless TxFileStore may be
// published until the operator answers the terms question. The follower records which
// source served each body as `bodySource` (`node` | `store`); an absent field counts as the
// store. The rule is enforced in three layers that do not trust each other:
//
//   L1  the ingest publish script never archives a non-`node` container (infra);
//   L2  `delta` takes containers ONLY from the L1-gated archive mirror, and rewrites every
//       row whose content derives from a non-`node` body as `withheld-no-terms`, keeping
//       only what the node's BLOCK supplies;
//   L3  `audit` reads the BUILT TREE and the follower's OWN snapshot — a different source
//       from L1 and L2 — and refuses (exit 65) if any published trace or traced row maps to
//       a transaction that is not `bodySource: node` there.
//
// ── usage ───────────────────────────────────────────────────────────────────────────────
//
//   node tools/chain/site-publish.mjs delta --snapshot SNAPDIR --mirror DIR --instance I
//        --out DIR [--history HISTDIR]... [--from-block N] [--base MANIFEST] [--slug S]
//   node tools/chain/site-publish.mjs audit --tree DIR --snapshot SNAPDIR --chain SLUG
//
// `delta` writes OUT/snap/{snapshot.json, ct/, sources/} — a snapshot `blocktracer-chain-
// ingest` reads — and OUT/manifest.json, which says what is new relative to --base (the
// manifest of the last published tick), what was withheld, and what is pending because its
// container has not reached the archive yet.
//
// Exit codes: 0 ok; 2 usage; 65 the terms audit refused (EX_DATAERR); 66 an input refused.

import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, readdirSync,
         statSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';

import { withholdNoTerms, assertRefusalsAreClosed, TRACED_OUTCOMES } from './lib/refusal.mjs';
import { assertReadableSnapshotFormat, SNAPSHOT_FORMAT, requiresRefusalReason }
  from './lib/snapshot-format.mjs';
import { recountSnapshot } from './lib/recount.mjs';

export class InputRefused extends Error {
  constructor(msg) { super(msg); this.name = 'InputRefused'; this.exitCode = 66; }
}
export class TermsAuditFailed extends Error {
  constructor(problems) {
    super(`${problems.length} published artifact(s) are not traceable to a node-served `
      + `body, and Chain-Data-Ingestion §4.8 forbids publishing them:\n  `
      + problems.slice(0, 20).join('\n  ')
      + (problems.length > 20 ? `\n  … and ${problems.length - 20} more` : ''));
    this.name = 'TermsAuditFailed';
    this.problems = problems;
    this.exitCode = 65;
  }
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** Only `node` is outside the gate. An absent field is the store (§4.8 via §8.2: an
 *  unanswered provenance question resolves to "no"). */
export const isNodeSourced = (row) => row?.bodySource === 'node';

/** Does this row carry anything DERIVED FROM ITS BODY? A traced row does (container,
 *  effects, recording), and so does a refusal the runtime raised while replaying the body.
 *  A row that never had a body — not first in block, pruned before anyone asked — has
 *  nothing to withhold, whatever its `bodySource` says. */
export function carriesBodyDerivedContent(row) {
  if (TRACED_OUTCOMES.includes(row?.outcome)) return true;
  return row?.container != null || row?.effects != null || row?.recording != null
    || row?.refusal != null;
}

/** The sealed history snapshot (backfill-history.mjs) must be the one that was sealed. */
export function readSealedHistory(dir) {
  const snapPath = join(dir, 'snapshot.json');
  const sealPath = join(dir, 'SEALED.json');
  if (!existsSync(sealPath)) {
    throw new InputRefused(`${dir} has no SEALED.json: a history snapshot is joined only `
      + `once backfill-history.mjs has finished and sealed it`);
  }
  const bytes = readFileSync(snapPath, 'utf8');
  const seal = readJson(sealPath);
  if (seal.sha256 !== sha256(bytes)) {
    throw new InputRefused(`${snapPath} does not match its seal (sha256 ${seal.sha256}); `
      + `a sealed history is never edited, only re-made`);
  }
  return { snap: JSON.parse(bytes), seal };
}

function rollupOf(snap) {
  const p = snap?.provenance ?? {};
  return { l1ChainId: String(p.l1ChainId ?? ''), rollupVersion: String(p.rollupVersion ?? ''),
           rollupAddress: String(p.rollupAddress ?? '').toLowerCase() };
}

/** One rollup per site chain. A field either side does not state is not compared. */
export function assertSameRollup(a, b, what) {
  const ra = rollupOf(a), rb = rollupOf(b);
  for (const k of Object.keys(ra)) {
    if (ra[k] && rb[k] && ra[k] !== rb[k]) {
      throw new InputRefused(`${what}: ${k} ${ra[k]} vs ${rb[k]}. Two rollups are never `
        + `published under one site chain; a new rollup is a new generation's opening `
        + `(Chain-Data-Ingestion §6.2 ⑤)`);
    }
  }
}

/**
 * THE PUBLISHED RANGE IS ONE CHAIN, OR NOTHING IS PUBLISHED (§9.1).
 *
 * Every height from the lowest published block to the head is present, and each block's
 * `parentArchiveRoot` is the `archiveRoot` of the block below it. That covers the history/
 * follower seam (`parent(fromBlock) = archive(fromBlock − 1)`), a hole inside either side,
 * and a history spliced from another fork. A block missing either root cannot be linked, and
 * is refused rather than waved through: an unchecked link is how a broken seam would pass.
 */
export function assertContiguous(blocks) {
  const nums = [...blocks.keys()].sort((a, b) => a - b);
  if (nums.length === 0) return;
  const missing = [];
  for (let n = nums[0]; n <= nums[nums.length - 1] && missing.length < 10; n++) {
    if (!blocks.has(n)) missing.push(n);
  }
  if (missing.length) {
    throw new InputRefused(`the published range ${nums[0]}..${nums[nums.length - 1]} is not `
      + `contiguous: no block at ${missing.join(', ')}${missing.length === 10 ? ', …' : ''}. `
      + `Fill the hole with a sealed history (backfill-history.mjs over those heights, `
      + `passed as another --history) before publishing`);
  }
  for (let i = 1; i < nums.length; i++) {
    const b = blocks.get(nums[i]), p = blocks.get(nums[i - 1]);
    if (!b.parentArchiveRoot || !p.archiveRoot) {
      throw new InputRefused(`block ${b.number}: cannot check its link to block ${p.number} `
        + `(parentArchiveRoot ${b.parentArchiveRoot ?? 'absent'}, archiveRoot `
        + `${p.archiveRoot ?? 'absent'})`);
    }
    if (b.parentArchiveRoot !== p.archiveRoot) {
      throw new InputRefused(`block ${b.number}'s parentArchiveRoot ${b.parentArchiveRoot} is `
        + `not block ${p.number}'s archiveRoot ${p.archiveRoot}: the range is not one chain`);
    }
  }
}

/**
 * The DELTA. Pure over its inputs except for reading containers from the mirror.
 *
 * `history` is one sealed history snapshot, or a list of them. Each contributes the blocks
 * below `fromBlock` AND the blocks the follower does not hold: a follower that missed a
 * height (a restart, a poll that skipped it) is filled from a sealed backfill of that
 * height, never by editing the follower's live snapshot. Where both hold a height, their
 * hashes must agree.
 *
 * @returns {{snapshot: object, copies: Array<[string,string]>, manifest: object}}
 */
export function computeDelta({ follower, history = null, mirrorDir, instance,
                               fromBlock = 0, base = null, slug = '' }) {
  const histories = (Array.isArray(history) ? history : history ? [history] : []);
  for (const hs of histories) assertSameRollup(hs, follower, 'history and follower disagree');

  const blocks = new Map();
  const historyTo = fromBlock - 1;
  const followerHeights = new Set((follower.blocks ?? []).map((b) => b.number));
  // Heights each history supplies, and the history blocks by height for the overlap check.
  // A Map, not `blocks.find` per follower block: 69k history x 46k follower blocks was a
  // quadratic scan.
  const fromHistory = new Set();
  const historyBlock = new Map();
  for (const hs of histories) {
    for (const b of hs.blocks ?? []) {
      const prior = historyBlock.get(b.number);
      if (prior && prior.hash !== b.hash) {
        throw new InputRefused(`block ${b.number}: two histories disagree (${prior.hash} vs `
          + `${b.hash})`);
      }
      historyBlock.set(b.number, b);
      if (b.number < fromBlock || !followerHeights.has(b.number)) {
        blocks.set(b.number, b);
        fromHistory.add(b.number);
      }
    }
  }
  for (const b of follower.blocks ?? []) {
    if (b.number < fromBlock) continue;
    const h = historyBlock.get(b.number);
    if (h && h.hash !== b.hash) {
      throw new InputRefused(`block ${b.number}: history has ${h.hash}, follower has `
        + `${b.hash}`);
    }
    blocks.set(b.number, b);
  }

  // Containers come ONLY from the archive mirror (L2). A node-sourced traced row whose
  // container is not there yet is PENDING: the archive publish has not drained it. The
  // tick then publishes only up to the block below the first pending one, so a listing
  // never shows a transaction whose trace arrives a tick later as untraced.
  const capDir = join(mirrorDir, 'captures', instance);
  const rows = [];
  const copies = [];
  const withheld = [];
  let firstPending = Infinity;
  for (const hs of histories) {
    for (const t of hs.transactions ?? []) {
      if (fromHistory.has(t.blockNumber)) rows.push(t);
    }
  }
  for (const t0 of follower.transactions ?? []) {
    if (t0.blockNumber < fromBlock) continue;
    // A height the follower does not hold a block for is the history's, rows included.
    if (fromHistory.has(t0.blockNumber)) continue;
    if (!isNodeSourced(t0) && carriesBodyDerivedContent(t0)) {
      rows.push(withholdNoTerms(t0, { where: 'site-publish.mjs delta' }));
      withheld.push(t0.txHash);
      continue;
    }
    if (TRACED_OUTCOMES.includes(t0.outcome)) {
      const ct = join(capDir, `${t0.txHash}.ct`);
      if (!existsSync(ct)) { firstPending = Math.min(firstPending, t0.blockNumber); }
      const t = { ...t0, container: `ct/${t0.txHash}.ct`, containerBytes: existsSync(ct)
        ? statSync(ct).size : t0.containerBytes };
      copies.push([ct, t.container]);
      const src = join(capDir, `${t0.txHash}.json`);
      if (existsSync(src)) copies.push([src, `sources/${t0.txHash}.json`]);
      rows.push(t);
      continue;
    }
    rows.push(t0);
  }

  const readyTo = firstPending === Infinity
    ? Math.max(-1, ...blocks.keys()) : firstPending - 1;
  const keptBlocks = [...blocks.values()].filter((b) => b.number <= readyTo)
    .sort((a, b) => b.number - a.number);
  assertContiguous(new Map(keptBlocks.map((b) => [b.number, b])));
  const keptRows = rows.filter((t) => t.blockNumber <= readyTo);
  const keptHashes = new Set(keptRows.map((t) => t.txHash));
  const keptCopies = copies.filter(([, rel]) => {
    const h = rel.replace(/^(ct|sources)\//, '').replace(/\.(ct|json)$/, '');
    return keptHashes.has(h);
  });

  // THE FOLLOWER'S FORMAT, not the current one: stamping `@2` over an `@1` file whose old
  // rows carry no `refusalReason` would claim a guarantee the rows do not meet.
  const snapshot = {
    ...follower,
    format: follower.format ?? SNAPSHOT_FORMAT,
    // THE SITE SLUG, when it differs from the follower's instance name: the
    // ingest names the published chain after `provenance.chain`, and the
    // follower for `aztec-mainnet` publishes the site's `aztec`.
    provenance: { ...follower.provenance, ...(slug ? { chain: slug } : {}),
      firstCapturedAt: histories[0]?.provenance?.capturedAt ?? follower.provenance?.firstCapturedAt },
    blocks: keptBlocks,
    transactions: keptRows,
  };
  recountSnapshot(snapshot);
  if (requiresRefusalReason(snapshot.format)) assertRefusalsAreClosed(snapshot.transactions);

  const head = keptBlocks.length ? keptBlocks[0].number : -1;
  const baseHead = base?.head ?? -1;
  const manifest = {
    format: 'blocktracer/site-delta@1',
    instance,
    fromBlock,
    historyTo: histories.length ? historyTo : null,
    head,
    headHash: keptBlocks[0]?.hash ?? null,
    base: base ? { head: baseHead, generation: base.generation ?? null } : null,
    blocks: keptBlocks.length,
    transactions: keptRows.length,
    newBlocks: keptBlocks.filter((b) => b.number > baseHead).map((b) => b.number).sort((a, b) => a - b),
    newTransactions: keptRows.filter((t) => t.blockNumber > baseHead).map((t) => t.txHash),
    withheld: withheld.filter((h) => keptHashes.has(h)),
    pending: firstPending === Infinity ? null
      : { fromBlock: firstPending, note: 'a node-sourced trace has not reached the archive' },
    changed: head !== baseHead,
  };
  return { snapshot, copies: keptCopies, manifest };
}

function writeDelta(outDir, { snapshot, copies, manifest }) {
  const snapDir = join(outDir, 'snap');
  mkdirSync(join(snapDir, 'ct'), { recursive: true });
  mkdirSync(join(snapDir, 'sources'), { recursive: true });
  for (const [src, rel] of copies) {
    if (existsSync(src)) copyFileSync(src, join(snapDir, rel));
  }
  const tmp = join(snapDir, 'snapshot.json.tmp');
  writeFileSync(tmp, JSON.stringify(snapshot, null, 1) + '\n');
  renameSync(tmp, join(snapDir, 'snapshot.json'));
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

// ── the AUDIT (L3) ─────────────────────────────────────────────────────────────────────

function* walkFiles(dir) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walkFiles(p);
    else yield p;
  }
}

function hasTracedExecution(n) {
  if (Array.isArray(n)) return n.some(hasTracedExecution);
  if (n && typeof n === 'object') {
    if (n.availability === 'ready' || n.availability === 'divergent') return true;
    return Object.values(n).some(hasTracedExecution);
  }
  return false;
}

/**
 * Every trace manifest under `t/**` that belongs to `chain`, and every traced overlay row
 * under `d/<chain>/`, must name a transaction the follower's own snapshot records as
 * `bodySource: node`. Returns the problems; empty means the tree may be published.
 */
export function auditTree({ treeDir, follower, chain }) {
  const nodeRows = new Set((follower.transactions ?? [])
    .filter(isNodeSourced).map((t) => String(t.txHash).toLowerCase()));
  const problems = [];
  let manifests = 0, tracedRows = 0;
  for (const p of walkFiles(join(treeDir, 't'))) {
    if (!p.endsWith('/manifest.json')) continue;
    const m = readJson(p);
    if (m.chain !== chain) continue;
    manifests++;
    if (!nodeRows.has(String(m.tx).toLowerCase())) {
      problems.push(`${p.slice(treeDir.length + 1)}: trace of ${m.tx}, which is not a `
        + `node-sourced row in the follower's snapshot`);
    }
  }
  for (const p of walkFiles(join(treeDir, 'd', chain))) {
    if (!p.endsWith('.json')) continue;
    const raw = readFileSync(p, 'utf8');
    if (!raw.includes('"availability"')) continue;
    const j = JSON.parse(raw);
    if (!hasTracedExecution(j) || typeof j.tx !== 'string') continue;
    tracedRows++;
    if (!nodeRows.has(j.tx.toLowerCase())) {
      problems.push(`${p.slice(treeDir.length + 1)}: traced row for ${j.tx}, which is not `
        + `a node-sourced row in the follower's snapshot`);
    }
  }
  return { problems, manifests, tracedRows, nodeSourced: nodeRows.size };
}

// ── the CLI ────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { (o._ ??= []).push(a); continue; }
    const k = a.slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) o[k] = argv[++i];
    else o[k] = true;
  }
  return o;
}

function loadFollower(dir) {
  const p = join(dir, 'snapshot.json');
  const s = readJson(p);
  assertReadableSnapshotFormat(s.format, p);
  return s;
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  const a = parseArgs(rest);
  if (cmd === 'delta') {
    if (!a.snapshot || !a.mirror || !a.instance || !a.out) {
      console.error('usage: delta --snapshot DIR --mirror DIR --instance I --out DIR '
        + '[--history DIR]... [--from-block N] [--base MANIFEST]');
      return 2;
    }
    const follower = loadFollower(a.snapshot);
    // REPEATABLE: the history below the follower, then any sealed fill of its holes.
    const historyDirs = rest.flatMap((x, i) => (x === '--history' && i + 1 < rest.length
      ? [rest[i + 1]] : []));
    const history = historyDirs.length
      ? historyDirs.map((dir) => readSealedHistory(dir).snap) : null;
    const base = a.base && existsSync(a.base) ? readJson(a.base) : null;
    const d = computeDelta({ follower, history, mirrorDir: a.mirror, instance: a.instance,
                             fromBlock: Number(a['from-block'] ?? 0), base,
                             slug: typeof a.slug === 'string' ? a.slug : '' });
    writeDelta(a.out, d);
    console.log(JSON.stringify({ ...d.manifest, newTransactions: d.manifest.newTransactions.length,
                                 newBlocks: d.manifest.newBlocks.length }));
    return 0;
  }
  if (cmd === 'audit') {
    if (!a.tree || !a.snapshot || !a.chain) {
      console.error('usage: audit --tree DIR --snapshot SNAPDIR --chain SLUG');
      return 2;
    }
    const r = auditTree({ treeDir: a.tree, follower: loadFollower(a.snapshot), chain: a.chain });
    console.log(JSON.stringify({ manifests: r.manifests, tracedRows: r.tracedRows,
                                 nodeSourced: r.nodeSourced, problems: r.problems.length }));
    if (r.problems.length) throw new TermsAuditFailed(r.problems);
    return 0;
  }
  console.error('usage: site-publish.mjs delta|audit …');
  return 2;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(`site-publish: ${e.name}: ${e.message}`);
    process.exit(e.exitCode ?? 1);
  }
}
