// Store-body rows are published only after the publish step itself verifies their body bytes with
// the replay runtime's own verifier (`txResultFromBody` in aztec-avm-runtime
// replay/tools/body_store.mjs, the runtime this repository pins). Nothing a file claims is trusted:
// the bytes are read back (a producer's retained copy, or a fresh fetch from the store) and checked.
// A row whose bytes cannot be had, or do not verify, refuses the delta by name.
import { existsSync, readFileSync } from 'node:fs';
import { readInputFile } from './input-files.mjs';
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
      const bytes = readInputFile(join(d, `${txHash.toLowerCase()}.bin`));
      if (bytes !== null) return new Uint8Array(bytes);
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
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** JSON with object keys sorted at every level, so a row's digest does not depend on key order. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}
/** The digest of a row as published: a changed outcome, fee or any other field is a changed row. */
export const rowDigest = (row) => sha256(canonicalJson(row));

/**
 * The previous verified run's set, `{ txHash: { row, body } }`, or null. It is usable ONLY when
 * that run's verifier is THIS verifier (same runtime rev and body_store.mjs sha256); anything
 * missing, malformed or from another verifier is no set at all, and every row is verified.
 */
export function previousVerified(bodyVerifier, pin) {
  if (!pin || !bodyVerifier || typeof bodyVerifier !== 'object') return null;
  if (bodyVerifier.rev !== pin.rev || bodyVerifier.bodyStoreSha256 !== pin.bodyStoreSha256) return null;
  const rows = bodyVerifier.rows;
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return null;
  return rows;
}

/**
 * The rule `verifyStoreBodies` applies when the caller passes `previous` (the tick does; the full
 * re-verify passes null and skips nothing):
 *
 * INCREMENTAL, ONLY AGAINST THE SAME VERIFIER: with `previous` (from previousVerified), a row is
 * skipped only when the previous run recorded it with the SAME row digest and, where its bytes are
 * retained here, the SAME body sha256. A retained body whose bytes differ is verified again; a row
 * that changed in any field is verified again; a row the previous run did not record is verified.
 * A row with no retained bytes is skipped on its row digest alone: it is byte-for-byte the row the
 * previous run verified against the body it fetched then.
 * Returns { checked, skipped, record, failures }, `record` being this run's set for the next run.
 */
export async function verifyStoreBodies(rows, { verify, readRetained = () => null, fetchBody = null, concurrency = 8, previous = null } = {}) {
  const todo = storeBodyRows(rows);
  const failures = [];
  const record = {};
  let next = 0, checked = 0, skipped = 0;
  const worker = async () => {
    while (next < todo.length) {
      const r = todo[next++];
      if (verify === null || verify === undefined) { failures.push({ ...r, why: 'no verifier (no --runtime)' }); continue; }
      const digest = rowDigest(r);
      const prev = previous?.[r.txHash];
      const known = prev && prev.row === digest;
      let bytes = readRetained(r.txHash);
      if (known && bytes === null) { record[r.txHash] = prev; skipped++; continue; }
      if (known && bytes !== null && sha256(bytes) === prev.body) { record[r.txHash] = prev; skipped++; continue; }
      if (bytes === null && fetchBody) bytes = await fetchBody(r.txHash);
      if (bytes === null) { failures.push({ ...r, why: 'body unavailable' }); continue; }
      try { await verify(r.txHash, bytes); record[r.txHash] = { row: digest, body: sha256(bytes) }; checked++; }
      catch (err) { failures.push({ ...r, why: err?.outcome ?? err?.name ?? 'refused' }); }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  failures.sort((a, b) => a.blockNumber - b.blockNumber);
  return { checked: todo.length - skipped, skipped, record, failures };
}

/** Verify every store-body row's bytes; throw BodyRecheckMissing naming each that fails. */
export async function assertStoreBodiesVerify(rows, gate = {}) {
  const { checked, skipped, record, failures } = await verifyStoreBodies(rows, gate);
  if (failures.length) throw new BodyRecheckMissing(failures);
  return { checked, skipped, record };
}
