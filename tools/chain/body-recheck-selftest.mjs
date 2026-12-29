#!/usr/bin/env node
// body-recheck-selftest: the publish gate (lib/body-recheck.mjs) against the REAL verifier, the
// pinned runtime's `txResultFromBody`. A stub verifier is used by site-publish-selftest for the
// wiring; here the subject is the verifier's verdict on real bytes.
//
//   node tools/chain/body-recheck-selftest.mjs --runtime <pinned runtime> --stale-runtime <older runtime>
//
// --runtime is the runtime flake.lock pins (chain-runtime); --stale-runtime is one from before the
// payload-binding fix (aztec-avm-runtime 83f7d041), e.g. chain-runtime-historical, which the gate
// must refuse by name before importing anything from it.
//
// The genuine body is stdlib's own transaction mock (public calls, teardown, bound calldata), built
// in the runtime's node_modules, so the suite needs no network: the store fetch is a stub on loopback.
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createServer } from 'node:http';
import { pathToFileURL, fileURLToPath } from 'node:url';

import { assertStoreBodiesVerify, loadRuntimeVerifier, retainedBodyReader, storeBodyFetcher,
  BodyRecheckMissing, RUNTIME_PIN, RuntimeNotPinned, assertPinnedRuntime } from './lib/body-recheck.mjs';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const runtime = resolve(arg('runtime', process.env.AVM_RUNTIME ?? ''));
const stale = arg('stale-runtime', '') ? resolve(arg('stale-runtime', '')) : '';
if (!runtime || !existsSync(join(runtime, 'replay/tools/body_store.mjs')) || !stale || !existsSync(stale)) {
  console.error('body-recheck-selftest: --runtime <pinned runtime, with replay/node_modules> and '
    + '--stale-runtime <a runtime from before 83f7d041> are both required.');
  process.exit(2);
}

let asserted = 0;
let failed = 0;
const test = (n) => console.error(`\n── ${n} ──`);
const ck = (label, cond) => {
  asserted++;
  if (!cond) { failed++; console.error(`  FAIL  ${label}`); } else console.error(`  ok    ${label}`);
};

// ── the genuine body ────────────────────────────────────────────────────────────────────────
const at = (p) => pathToFileURL(resolve(runtime, 'replay/node_modules', p)).href;
const { BarretenbergSync } = await import(at('@aztec-foundation/bb.js/dest/node/index.js'));
await BarretenbergSync.initSingleton();
// stdlib's own transaction mock, with public calls and calldata: the runtime's committed fixture
// is a v5 transcript that the v6 stdlib this gate runs does not decode.
const { mockTx } = await import(at('@aztec-labs/stdlib/dest/tests/mocks.js'));
const { Tx } = await import(at('@aztec-labs/stdlib/dest/tx/index.js'));
const { Fr } = await import(at('@aztec-labs/foundation/dest/curves/bn254/index.js'));
const subject = await mockTx(7, { numberOfNonRevertiblePublicCallRequests: 1,
  numberOfRevertiblePublicCallRequests: 1, hasPublicTeardownCallRequest: true });
const GENUINE = subject.txHash.toString().toLowerCase();
const bytes = Buffer.from(subject.toBuffer());
const OTHER = `0x${'ab'.repeat(32)}`;
const row = (txHash) => ({ txHash, blockNumber: 7, bodySource: 'store', outcome: 'replayed' });

const verify = await loadRuntimeVerifier(runtime);
const tmp = mkdtempSync(join(tmpdir(), 'body-recheck-selftest-'));
const retained = (files) => {
  const d = join(tmp, `b-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d);
  for (const [tx, b] of Object.entries(files)) writeFileSync(join(d, `${tx}.bin`), b);
  return retainedBodyReader([d]);
};
const outcome = async (rows, gate) => {
  try { await assertStoreBodiesVerify(rows, gate); return 'admitted'; } catch (e) {
    return e instanceof BodyRecheckMissing ? e.message : `threw ${e}`;
  }
};

test('only the pinned runtime is used');
{
  const here = dirname(fileURLToPath(import.meta.url));
  const lockRev = JSON.parse(readFileSync(join(here, '../../flake.lock'), 'utf8')).nodes['aztec-avm-runtime'].locked.rev;
  ck(`the pin is flake.lock's aztec-avm-runtime rev (${lockRev})`, RUNTIME_PIN.rev === lockRev);
  ck('vacuity: the pinned runtime is admitted and its identity recorded',
     verify.pin?.rev === RUNTIME_PIN.rev && verify.pin?.bodyStoreSha256 === RUNTIME_PIN.files['replay/tools/body_store.mjs']);
  const refused = async (dir) => { try { await loadRuntimeVerifier(dir); return null; } catch (e) { return e; } };
  const e1 = await refused(stale);
  ck('a runtime from before the payload-binding fix is refused by name, before any import',
     e1 instanceof RuntimeNotPinned && e1.message.includes('replay/tools/body_store.mjs') && e1.message.includes(RUNTIME_PIN.rev));
  // A copy of the pinned runtime's verifier files with ONE byte of body_store.mjs changed.
  const fake = join(tmp, 'fake-runtime');
  mkdirSync(join(fake, 'replay/tools'), { recursive: true });
  const bs = readFileSync(join(runtime, 'replay/tools/body_store.mjs'));
  writeFileSync(join(fake, 'replay/tools/body_store.mjs'), Buffer.concat([bs, Buffer.from('\n')]));
  writeFileSync(join(fake, 'replay/package-lock.json'), readFileSync(join(runtime, 'replay/package-lock.json')));
  const e2 = await refused(fake);
  ck('a verifier one byte different from the pinned one is refused, naming the file and both digests',
     e2 instanceof RuntimeNotPinned && e2.message.includes(RUNTIME_PIN.files['replay/tools/body_store.mjs']));
  // The pinned files, but an imported package at a version the pinned lockfile does not name.
  writeFileSync(join(fake, 'replay/tools/body_store.mjs'), bs);
  for (const p of RUNTIME_PIN.packages) {
    mkdirSync(join(fake, 'replay/node_modules', p), { recursive: true });
    writeFileSync(join(fake, 'replay/node_modules', p, 'package.json'), readFileSync(join(runtime, 'replay/node_modules', p, 'package.json')));
  }
  let e3 = null; try { assertPinnedRuntime(fake); } catch (e) { e3 = e; }
  const pj = join(fake, 'replay/node_modules', RUNTIME_PIN.packages[2], 'package.json');
  writeFileSync(pj, JSON.stringify({ ...JSON.parse(readFileSync(pj, 'utf8')), version: '0.0.1' }));
  let e4 = null; try { assertPinnedRuntime(fake); } catch (e) { e4 = e; }
  ck('an installed package at a version the pinned lockfile does not name is refused (control: the right versions pass)',
     e3 === null && e4 instanceof RuntimeNotPinned && e4.message.includes(RUNTIME_PIN.packages[2]));
}

test('the pinned verifier, on retained bytes');
{
  ck('vacuity: the genuine body verifies, so its row is admitted',
     await outcome([row(GENUINE)], { verify, readRetained: retained({ [GENUINE]: bytes }) }) === 'admitted');
  const other = await outcome([row(OTHER)], { verify, readRetained: retained({ [OTHER]: bytes }) });
  ck('a genuine body of a DIFFERENT transaction is refused (mismatched)', other.includes(OTHER) && other.includes('mismatched'));
  const relabelled = Buffer.concat([Buffer.from(OTHER.slice(2), 'hex'), bytes.subarray(32)]);
  const rl = await outcome([row(OTHER)], { verify, readRetained: retained({ [OTHER]: relabelled }) });
  ck('the same body RELABELLED with the row\'s hash is refused (its hash is recomputed)',
     rl.includes(OTHER) && rl.includes('hash-recomputation-failed'));
  const tr = await outcome([row(GENUINE)], { verify, readRetained: retained({ [GENUINE]: Buffer.concat([bytes, Buffer.from([0])]) }) });
  ck('the genuine body with ONE trailing byte is refused (trailing-bytes)', tr.includes('trailing-bytes'));
  const tc = await outcome([row(GENUINE)], { verify, readRetained: retained({ [GENUINE]: bytes.subarray(0, 20) }) });
  ck('a truncated body is refused (truncated)', tc.includes('truncated'));
  // Same transaction, one calldata VALUE changed: its hash does not cover the values, only the
  // calldata hash its call request names, so only the calldata binding can catch this.
  const tampered = Tx.fromBuffer(bytes);
  const v = tampered.publicFunctionCalldata[0].values;
  v[0] = v[0].add(new Fr(1n));
  const tb = Buffer.from(tampered.toBuffer());
  const cu = await outcome([row(GENUINE)], { verify, readRetained: retained({ [GENUINE]: tb }) });
  ck('the genuine transaction with one calldata value changed is refused (calldata-unbound)',
     Buffer.compare(tb, bytes) !== 0 && cu.includes('calldata-unbound'));
}

test('the pinned verifier, on bytes fetched from a store');
{
  const served = [];
  const server = createServer((req, res) => {
    served.push(req.url);
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(bytes);                                  // the genuine body, whatever is asked for
  });
  const base = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
  const fetchBody = storeBodyFetcher(base, 'aztec-1-2-0xabc');
  ck('CONTROL: the genuine body fetched for its own hash is admitted',
     await outcome([row(GENUINE)], { verify, fetchBody }) === 'admitted'
     && served.at(-1) === `/aztec-1-2-0xabc/txs/${GENUINE}.bin`);
  const f = await outcome([row(OTHER)], { verify, fetchBody });
  ck('a store answering another transaction\'s genuine body is refused', f.includes(OTHER) && f.includes('mismatched'));
  await new Promise((r) => server.close(r));
}

const EXPECTED = 13;
if (asserted !== EXPECTED) {
  failed++;
  console.error(`\nASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
} else console.error(`\nassertion count: ${asserted} (as declared)`);
console.error(failed ? `FAIL — ${failed}` : 'OK');
process.exit(failed ? 1 : 0);
