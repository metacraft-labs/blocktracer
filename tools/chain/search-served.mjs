#!/usr/bin/env node
// search-served.mjs: does a visitor's search find what was just published?
//
//   node tools/chain/search-served.mjs --origin https://blocktracer.org --chain aztec
//        --manifest <delta manifest.json> [--wait 120]
//
// It takes up to three of the manifest's `newTransactions` and looks each up the way the browser
// does (client/searchboot): `/idx/hash/meta.json`, then the parts that it names for the hash's
// prefix, at the very addresses a browser asks for. No query is added to them: a cache in front
// of the origin that keeps an old descriptor is what this is for. Until --wait seconds have
// passed it asks again, because the descriptor may be old for as long as its cache header says.
//
// It tests the index that is served, not the browser's own reader: that one is tested by
// client/tests/test_searchboot.nim. It sees the edge nearest to it; another may hold an older copy.
//
// Read-only; no credential. Prints one JSON line.
// Exit codes: 0 all found, or the manifest names no new transaction; 1 not found; 2 usage.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseHashShard } from '../deploy/lib/hash-shard.mjs';

const KIND_TX = 1;
const MAX_LOOKUPS = 3;
const RETRY_MS = 5000;
const REQUEST_MS = 15000;

/** The parts a browser asks for a hash: the base's, then each layer's (`shardPaths`). */
export function partsFor(meta, hash) {
  const v = (meta.preferredVersion && Array.isArray(meta.versions)
    && meta.versions.find((x) => x?.version === meta.preferredVersion)) || meta;
  const prefix = hash.toLowerCase().replace(/^0x/, '').slice(0, v.prefixLen ?? meta.prefixLen);
  const dir = `/idx/hash/${v.version ?? v.indexVersion ?? '1'}`;
  return [...((v.shards ?? []).includes(prefix) ? [`${dir}/${prefix}.bin`] : []),
    ...(v.deltas ?? []).filter((d) => (d.shards ?? []).includes(prefix)).map((d) => `${dir}/${d.dir}/${prefix}.bin`)];
}

/** `null` when the index resolves `hash` to a transaction of `chain`, else why it does not. */
export async function lookUp(origin, chain, hash, requestMs = REQUEST_MS) {
  const get = (url) => fetch(url, { signal: AbortSignal.timeout(requestMs) });
  const m = await get(`${origin}/idx/hash/meta.json`);
  if (!m.ok) return `meta.json answers ${m.status}`;
  const meta = await m.json();
  const parts = partsFor(meta, hash);
  let broken = null; // as in the browser, a part that fails does not hide a hit in another one
  for (const path of parts) {
    let shard;
    try {
      const r = await get(`${origin}${path}`);
      if (!r.ok) { broken ??= `${path} answers ${r.status}`; continue; }
      shard = parseHashShard(new Uint8Array(await r.arrayBuffer()));
    } catch (e) { broken ??= `${path}: the request failed: ${e.message}`; continue; }
    if (shard.error) { broken ??= `${path}: ${shard.error}`; continue; }
    if (shard.entries.some((e) => e.chain === chain && e.kind === KIND_TX
      && e.candidates.includes(hash.toLowerCase()))) return null;
  }
  return broken ?? `none of the ${parts.length} part(s) that meta.json names for it holds it`;
}

export async function searchServed({ origin, chain, hashes, waitMs, retryMs = RETRY_MS, requestMs = REQUEST_MS }) {
  const t0 = Date.now();
  let missing = [...hashes.slice(0, Math.ceil(MAX_LOOKUPS / 2)), ...hashes.slice(-Math.floor(MAX_LOOKUPS / 2))];
  missing = [...new Set(missing)].map((hash) => ({ hash, why: '' }));
  const asked = missing.length;
  for (;;) {
    const still = [];
    for (const { hash } of missing) {
      const why = await lookUp(origin, chain, hash, requestMs).catch((e) => `the request failed: ${e.message}`);
      if (why !== null) still.push({ hash, why });
    }
    missing = still;
    const seconds = Math.round((Date.now() - t0) / 1000);
    if (missing.length === 0 || Date.now() - t0 + retryMs > waitMs) return { chain, asked, found: asked - missing.length, missing, seconds };
    await new Promise((done) => setTimeout(done, retryMs));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
  const [origin, chain, manifest, wait] = [arg('--origin'), arg('--chain'), arg('--manifest'), arg('--wait') ?? '120'];
  let hashes;
  try { hashes = JSON.parse(readFileSync(manifest, 'utf8')).newTransactions; } catch { /* said below */ }
  if (!/^https?:\/\/[^/]+$/.test(origin ?? '') || !chain || !Array.isArray(hashes) || !/^\d{1,4}$/.test(wait)) {
    console.error('usage: search-served.mjs --origin https://HOST --chain SLUG --manifest FILE (with newTransactions) [--wait SECONDS]');
    process.exit(2);
  }
  const result = await searchServed({ origin, chain, hashes, waitMs: Number(wait) * 1000 });
  console.log(JSON.stringify(result));
  process.exit(result.missing.length ? 1 : 0);
}
