// Store-body rows are published only after the publish step itself verifies their body bytes with
// the replay runtime's own verifier (`txResultFromBody` in aztec-avm-runtime
// replay/tools/body_store.mjs, the runtime this repository pins). Nothing a file claims is trusted:
// the bytes are read back (a producer's retained copy, or a fresh fetch from the store) and checked.
// A row whose bytes cannot be had, or do not verify, refuses the delta by name.
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

/** The pinned runtime: its rev is flake.lock's, its verifier files are named by sha256. */
export const RUNTIME_PIN = Object.freeze(JSON.parse(readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'runtime-pin.json'), 'utf8')));

export class RuntimeNotPinned extends Error {
  constructor(runtime, problems) {
    super(`${runtime} is not the pinned aztec-avm-runtime ${RUNTIME_PIN.repo}@${RUNTIME_PIN.rev}, `
      + `so its verifier is not used: ${problems.join('; ')}`);
    this.name = 'RuntimeNotPinned';
    this.exitCode = 65;
  }
}

/**
 * Check `runtime` against RUNTIME_PIN WITHOUT importing anything from it: each pinned file's
 * sha256, and each imported package's installed version against the pinned lockfile. A runtime
 * before the payload-binding fix, or any other checkout, fails here by name.
 */
export function assertPinnedRuntime(runtime, pin = RUNTIME_PIN) {
  const problems = [];
  for (const [rel, want] of Object.entries(pin.files)) {
    const f = join(runtime, rel);
    if (!existsSync(f)) { problems.push(`${rel} is missing`); continue; }
    const have = createHash('sha256').update(readFileSync(f)).digest('hex');
    if (have !== want) problems.push(`${rel} sha256 ${have}, pinned ${want}`);
  }
  if (!problems.length) {
    const lock = JSON.parse(readFileSync(join(runtime, 'replay/package-lock.json'), 'utf8'));
    for (const p of pin.packages) {
      const want = lock.packages?.[`node_modules/${p}`]?.version;
      const pj = join(runtime, 'replay/node_modules', p, 'package.json');
      const have = existsSync(pj) ? JSON.parse(readFileSync(pj, 'utf8')).version : '(not installed)';
      if (!want || have !== want) problems.push(`${p} is ${have}, the pinned lockfile says ${want ?? '(absent)'}`);
    }
  }
  if (problems.length) throw new RuntimeNotPinned(runtime, problems);
  return { repo: pin.repo, rev: pin.rev, bodyStoreSha256: pin.files['replay/tools/body_store.mjs'] };
}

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

/**
 * The pinned runtime's verifier: `(txHash, bytes) => Promise` that throws on anything but a valid
 * body, with `.pin` naming the runtime it came from. The runtime is checked against RUNTIME_PIN
 * BEFORE anything is imported from it.
 */
export async function loadRuntimeVerifier(runtime, pin = RUNTIME_PIN) {
  const identity = assertPinnedRuntime(runtime, pin);
  const m = await import(pathToFileURL(join(runtime, 'replay/tools/body_store.mjs')).href);
  if (typeof m.txResultFromBody !== 'function') throw new RuntimeNotPinned(runtime, ['exports no txResultFromBody']);
  const verify = (txHash, bytes) => m.txResultFromBody(txHash, bytes);
  verify.pin = identity;
  return verify;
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
 * Verify every store-body row's bytes and return `{ checked, failures }`, each failure the row
 * with `why`, in block order. Nothing is thrown for a row that fails: the publish refuses on
 * any failure (assertStoreBodiesVerify), the full re-verify records them (site-publish.mjs
 * reverify). `verify` is null when no runtime was given: then every store-body row fails, so
 * the default is refusal. Retained bytes are preferred; a row without them is fetched.
 */
export async function verifyStoreBodies(rows, { verify, readRetained = () => null, fetchBody = null, concurrency = 8 } = {}) {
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
  failures.sort((a, b) => a.blockNumber - b.blockNumber);
  return { checked: todo.length, failures };
}

/** Verify every store-body row's bytes; throw BodyRecheckMissing naming each that fails. */
export async function assertStoreBodiesVerify(rows, gate = {}) {
  const { checked, failures } = await verifyStoreBodies(rows, gate);
  if (failures.length) throw new BodyRecheckMissing(failures);
  return checked;
}
