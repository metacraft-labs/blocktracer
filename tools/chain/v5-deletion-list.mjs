#!/usr/bin/env node
// v5-deletion-list.mjs — D10: the rendered pages of a retired generation, as a reviewed
// list of object keys to delete at the opening cutover (docs/chains/aztec/site-publish.md
// §5 step 5; Pipeline-Architecture §6.1's third deletion mechanism).
//
// It writes a LIST and deletes nothing. The operator reviews the list once at step 7, then
// deletes exactly those keys.
//
// ── WHERE EACH KEY COMES FROM ─────────────────────────────────────────────────────────────
//
//   block/<hash>          every hash in the generation's height maps (maps.height)
//   tx/<hash>, …/debug    every transaction the generation's txstate map names
//   blocks/from/<c>       the v5 cursor rule: head − 25k, k ≥ 1, down to the last c ≥ 1
//                         (measured on rtestnet0001: 99,067 … 17). Head-relative, so none of
//                         them is an aligned v6 cursor, and none is overwritten by the v6
//                         render, however far below the v6 head it sits
//   txs/from/<h>          WALKED: the v5 transaction list's "older" links, from
//                         /<slug>/txs/. A transaction page takes whole blocks, so its
//                         cursors depend on per-block transaction counts, which the maps do
//                         not carry. The walk runs only while the store still SERVES the
//                         retired generation, and its result is saved (--txs-cursors-out) so
//                         the list can be regenerated after the flip from that file.
//
// Then every key the v6 opening render writes is REMOVED from the list (--keep, the pack's
// `_pack/pages.txt`): those pages are overwritten, not deleted. Address pages: the v5
// generations have an empty `maps.addr`; a generation with one is refused rather than
// half-listed.
//
// usage:
//   node tools/chain/v5-deletion-list.mjs --origin https://blocktracer.org --slug aztec-testnet
//        --generation rtestnet0001 --keep PAGES.txt --out LIST.txt
//        [--txs-cursors FILE | --txs-cursors-out FILE]
//
// Exit codes: 0 written; 2 usage; 66 an input refused (nothing written).

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';

export class DeletionListRefused extends Error {
  constructor(msg) { super(msg); this.name = 'DeletionListRefused'; this.exitCode = 66; }
}

const BLOCK_PAGE_SIZE = 25;
const pageKey = (route) => `${route.replace(/^\/+|\/+$/g, '')}/index.html`;

/** The v5 block-list cursors below the head page: head − 25k for k ≥ 1, while ≥ 1. */
export function v5BlockCursors(head) {
  const out = [];
  for (let c = head - BLOCK_PAGE_SIZE; c >= 1; c -= BLOCK_PAGE_SIZE) out.push(c);
  return out;
}

/**
 * Walk the served transaction list's "older" links from /<slug>/txs/. `getText(path)`
 * resolves to the page's HTML, or null on a 404. Refuses a cursor that does not strictly
 * decrease (a loop) and a list that ends without reaching the oldest page.
 */
export async function walkTxCursors(getText, slug, { maxPages = 100000 } = {}) {
  const re = new RegExp(`href="/${slug}/txs/from/(\\d+)/?"`, 'g');
  const cursors = [];
  let path = `/${slug}/txs/`;
  let last = Infinity;
  for (let i = 0; i < maxPages; i++) {
    const html = await getText(path);
    if (html == null) throw new DeletionListRefused(`${path} is not served; the walk needs `
      + `the retired generation to still be the served one`);
    const next = [...html.matchAll(re)].map((m) => Number(m[1])).filter((n) => n < last);
    if (next.length === 0) return cursors;
    const c = Math.max(...next);
    cursors.push(c);
    last = c;
    path = `/${slug}/txs/from/${c}`;
  }
  throw new DeletionListRefused(`the transaction list did not end within ${maxPages} pages`);
}

/**
 * The list. `getJson(path)` reads the store (null on 404); `txCursors` is the walk's result.
 * Returns { keys, summary }.
 */
export async function deletionList({ getJson, slug, generation, txCursors, keep = [] }) {
  const g = `d/${slug}/g/${generation}`;
  const root = await getJson(`/${g}/root.json`);
  if (!root) throw new DeletionListRefused(`/${g}/root.json is not in the store`);
  if (root.generation !== generation || root.chain !== slug) {
    throw new DeletionListRefused(`/${g}/root.json names ${root.chain}/${root.generation}`);
  }
  const maps = root.maps ?? {};
  if ((maps.addr ?? []).length > 0) {
    throw new DeletionListRefused(`${generation} has ${maps.addr.length} address map(s); this `
      + `generator lists no address pages, so it refuses rather than leave them behind`);
  }
  const summary = await getJson(`/${g}/summary.json`);
  const nBlocks = summary?.counters?.blocks, nTx = summary?.counters?.transactions;
  if (!Number.isInteger(nBlocks) || !Number.isInteger(nTx)) {
    throw new DeletionListRefused(`/${g}/summary.json carries no block and transaction counters`);
  }

  const heights = new Map();
  for (const rel of maps.height ?? []) {
    const m = await getJson(`/${rel}`);
    if (!m?.heights) throw new DeletionListRefused(`/${rel} is not a height map`);
    for (const [h, hash] of Object.entries(m.heights)) heights.set(Number(h), hash);
  }
  const head = Math.max(0, ...heights.keys());
  for (let h = 1; h <= head; h++) {
    if (!heights.has(h)) throw new DeletionListRefused(`the height maps have no block ${h}`);
  }
  if (heights.size !== nBlocks) {
    throw new DeletionListRefused(`the height maps hold ${heights.size} blocks; the summary `
      + `says ${nBlocks}`);
  }
  const txs = (maps.txstate ?? []).map((rel) => /\/(0x[0-9a-f]+)\.json$/.exec(rel)?.[1]);
  if (txs.some((t) => !t) || new Set(txs).size !== txs.length || txs.length !== nTx) {
    throw new DeletionListRefused(`the txstate map names ${txs.length} transactions; the `
      + `summary says ${nTx}`);
  }
  if (!Array.isArray(txCursors) || txCursors.some((c, i) => !Number.isInteger(c)
      || (i > 0 && c >= txCursors[i - 1]))) {
    throw new DeletionListRefused('the transaction-list cursors are missing or not strictly '
      + 'decreasing');
  }

  const classes = { block: [], tx: [], debug: [], blocksFrom: [], txsFrom: [] };
  for (const hash of heights.values()) classes.block.push(pageKey(`/${slug}/block/${hash}`));
  for (const t of txs) {
    classes.tx.push(pageKey(`/${slug}/tx/${t}`));
    classes.debug.push(pageKey(`/${slug}/tx/${t}/debug`));
  }
  for (const c of v5BlockCursors(head)) classes.blocksFrom.push(pageKey(`/${slug}/blocks/from/${c}`));
  for (const c of txCursors) classes.txsFrom.push(pageKey(`/${slug}/txs/from/${c}`));

  const kept = new Set(keep.map((k) => k.trim()).filter(Boolean));
  const keys = [];
  const counts = {};
  let overwritten = 0;
  for (const [cls, list] of Object.entries(classes)) {
    counts[cls] = 0;
    for (const k of list) {
      if (kept.has(k)) { overwritten++; continue; }
      keys.push(k);
      counts[cls]++;
    }
  }
  keys.sort();
  return {
    keys,
    summary: { format: 'blocktracer/v5-deletion-list@1', slug, generation, head,
      blocks: nBlocks, transactions: nTx, txsCursors: txCursors.length, delete: counts,
      total: keys.length, overwrittenByV6: overwritten,
      sha256: createHash('sha256').update(keys.join('\n') + '\n').digest('hex') },
  };
}

async function cli(argv) {
  const arg = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
  const origin = arg('origin'), slug = arg('slug'), generation = arg('generation'),
    keepFile = arg('keep'), out = arg('out');
  if (!origin || !slug || !generation || !keepFile || !out) {
    console.error('usage: --origin URL --slug S --generation G --keep PAGES.txt --out LIST.txt '
      + '[--txs-cursors FILE | --txs-cursors-out FILE]');
    return 2;
  }
  const get = async (path) => {
    for (let a = 0; ; a++) {
      const r = await fetch(origin.replace(/\/+$/, '') + path);
      if (r.status === 404) return null;
      if (r.ok) return r.text();
      if (a >= 5) throw new Error(`GET ${path}: HTTP ${r.status}`);
      await new Promise((res) => setTimeout(res, 1000 * 2 ** a));
    }
  };
  const getJson = async (p) => { const t = await get(p); return t == null ? null : JSON.parse(t); };
  let txCursors;
  if (arg('txs-cursors')) {
    txCursors = JSON.parse(readFileSync(arg('txs-cursors'), 'utf8')).cursors;
  } else {
    const served = await getJson(`/d/${slug}/current.json`);
    if (served?.generation !== generation) {
      throw new DeletionListRefused(`the store serves ${served?.generation} for ${slug}, not `
        + `${generation}: walk the transaction list before the flip, or pass --txs-cursors`);
    }
    txCursors = await walkTxCursors(get, slug);
    if (arg('txs-cursors-out')) {
      writeFileSync(arg('txs-cursors-out'), JSON.stringify({ slug, generation,
        walkedAt: new Date().toISOString(), cursors: txCursors }, null, 1) + '\n');
    }
  }
  const { keys, summary } = await deletionList({ getJson, slug, generation, txCursors,
    keep: readFileSync(keepFile, 'utf8').split('\n') });
  writeFileSync(`${out}.tmp`, keys.join('\n') + '\n');
  renameSync(`${out}.tmp`, out);
  console.log(JSON.stringify(summary, null, 2));
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  cli(process.argv.slice(2)).then((c) => process.exit(c), (e) => {
    console.error(`v5-deletion-list: ${e.name}: ${e.message}`);
    process.exit(e.exitCode ?? 1);
  });
}
