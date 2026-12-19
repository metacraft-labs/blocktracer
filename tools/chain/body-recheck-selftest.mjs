#!/usr/bin/env node
// body-recheck-selftest: the publish gate (lib/body-recheck.mjs) against the REAL verifier, the
// pinned runtime's `txResultFromBody`. A stub verifier is used by site-publish-selftest for the
// wiring; here the subject is the verifier's verdict on real bytes.
//
//   node tools/chain/body-recheck-selftest.mjs --runtime <path-to-aztec-avm-runtime>
//
// The genuine body is stdlib's own transaction mock (public calls, teardown, bound calldata), built
// in the runtime's node_modules, so the suite needs no network: the store fetch is a stub on loopback.
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

import { assertStoreBodiesVerify, loadRuntimeVerifier, retainedBodyReader, storeBodyFetcher,
  BodyRecheckMissing } from './lib/body-recheck.mjs';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const runtime = resolve(arg('runtime', process.env.AVM_RUNTIME ?? ''));
if (!runtime || !existsSync(join(runtime, 'replay/tools/body_store.mjs'))) {
  console.error('body-recheck-selftest: --runtime <path-to-aztec-avm-runtime> is required (with '
    + 'replay/node_modules installed): the verifier under test lives there.');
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

const EXPECTED = 8;
if (asserted !== EXPECTED) {
  failed++;
  console.error(`\nASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
} else console.error(`\nassertion count: ${asserted} (as declared)`);
console.error(failed ? `FAIL — ${failed}` : 'OK');
process.exit(failed ? 1 : 0);
