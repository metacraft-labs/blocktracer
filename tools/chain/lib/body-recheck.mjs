// Store-body rows are published only after the publish step itself verifies their body bytes with
// the replay runtime's own verifier (`txResultFromBody` in aztec-avm-runtime
// replay/tools/body_store.mjs, the runtime this repository pins). Nothing a file claims is trusted:
// the bytes are read back (a producer's retained copy, or a fresh fetch from the store) and checked.
// A row whose bytes cannot be had, or do not verify, refuses the delta by name.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export class BodyRecheckMissing extends Error {
  constructor(failures) {
    const first = failures.slice(0, 10).map((f) => `${f.txHash} (block ${f.blockNumber}: ${f.why})`).join(', ');
    super(`${failures.length} row(s) decided from a store body did not verify at publish, so the `
      + `delta is refused: ${first}${failures.length > 10 ? ', …' : ''}`);
    this.name = 'BodyRecheckMissing';
    this.exitCode = 65;
    this.rows = failures.map((f) => f.txHash);
  }
}

/** Outcomes a producer records without using a body at all. Decided by the outcome, never by a flag. */
const NO_BODY_OUTCOMES = new Set(['pruned', 'not-attempted']);

/** Rows that were decided from a store body's content. */
export function storeBodyRows(rows) {
  return rows.filter((r) => r?.bodySource === 'store' && !NO_BODY_OUTCOMES.has(r.outcome));
}

/** The pinned runtime's verifier: `(txHash, bytes) => Promise` that throws on anything but a valid body. */
export async function loadRuntimeVerifier(runtime) {
  const path = join(runtime, 'replay/tools/body_store.mjs');
  if (!existsSync(path)) throw new Error(`${runtime} carries no replay/tools/body_store.mjs`);
  const m = await import(pathToFileURL(path).href);
  if (typeof m.txResultFromBody !== 'function') throw new Error(`${path} exports no txResultFromBody`);
  return (txHash, bytes) => m.txResultFromBody(txHash, bytes);
}

/** `<dir>/<txHash>.bin` from the first dir that holds it, or null. */
export function retainedBodyReader(dirs) {
  return (txHash) => {
    for (const d of dirs) {
      const f = join(d, `${txHash.toLowerCase()}.bin`);
      if (existsSync(f)) return new Uint8Array(readFileSync(f));
    }
    return null;
  };
}

/** A store fetch for `base/<path>/txs/<txHash>.bin`: no redirects, bounded, 3 tries on transport. */
export function storeBodyFetcher(base, storePath) {
  return async (txHash) => {
    const url = `${base.replace(/\/+$/, '')}/${storePath}/txs/${txHash.toLowerCase()}.bin`;
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
        if (r.status === 200) return new Uint8Array(await r.arrayBuffer());
        if (r.status !== 429 && r.status < 500) return null;
        throw new Error(`HTTP ${r.status}`);
      } catch (err) {
        if (attempt >= 3) return null;
        await new Promise((res) => setTimeout(res, 2000 * attempt));
      }
    }
  };
}

/**
 * Verify every store-body row's bytes; throw BodyRecheckMissing naming each that fails.
 * `verify` is null when no runtime was given: then every store-body row fails, so the default is
 * refusal. Retained bytes are preferred; a row without them is fetched.
 */
export async function assertStoreBodiesVerify(rows, { verify, readRetained = () => null, fetchBody = null, concurrency = 8 } = {}) {
  const todo = storeBodyRows(rows);
  const failures = [];
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const r = todo[next++];
      if (verify === null || verify === undefined) { failures.push({ ...r, why: 'no verifier (no --runtime)' }); continue; }
      let bytes = readRetained(r.txHash);
      if (bytes === null && fetchBody) bytes = await fetchBody(r.txHash);
      if (bytes === null) { failures.push({ ...r, why: 'body unavailable' }); continue; }
      try { await verify(r.txHash, bytes); }
      catch (err) { failures.push({ ...r, why: err?.outcome ?? err?.name ?? 'refused' }); }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  if (failures.length) throw new BodyRecheckMissing(failures.sort((a, b) => a.blockNumber - b.blockNumber));
  return todo.length;
}
