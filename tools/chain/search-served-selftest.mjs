#!/usr/bin/env node
// search-served-selftest.mjs: search-served.mjs against a real HTTP server on the loopback.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { partsFor, searchServed } from './search-served.mjs';

const TOOL = join(dirname(fileURLToPath(import.meta.url)), 'search-served.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'search-served-'));
let asserted = 0; let failed = 0;
const ck = (name, ok, got = '') => {
  asserted += 1; if (!ok) failed += 1;
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok ? '' : ` ${JSON.stringify(got)}`}`);
};

/** A format-1 part (src/blocktracer/contract/hashshard.nim). */
const part = (chain, kind, ...hashes) => {
  const head = Buffer.alloc(12); head.write('BThx'); head.set([1, 2, 32, 1], 4); head.writeUInt32LE(hashes.length, 8);
  return Buffer.concat([head, Buffer.from([chain.length]), Buffer.from(chain),
    ...hashes.map((h) => Buffer.concat([Buffer.from(h.slice(2), 'hex'), Buffer.from([0, kind])]))]);
};
const OLD = `0x03${'11'.repeat(31)}`; const NEW = `0x03${'22'.repeat(30)}20`; const LATE = `0x07${'33'.repeat(31)}`;
const descriptor = (...deltas) => ({ indexVersion: '1', prefixLen: 2, shards: ['03'], deltas });
const layer = (dir, ...shards) => ({ dir, chain: 'aztec', entryCount: shards.length, shards });

let files; let asked; let onMeta = () => {};
const server = createServer((q, r) => {
  asked.push(q.url); if (q.url === '/idx/hash/meta.json') onMeta();
  const body = files[q.url]; if (body === 'SILENT') return; r.writeHead(body ? 200 : 404); r.end(body ?? 'none');
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;
const run = (newTransactions, wait = '0', args = null) => new Promise((done) => {
  asked = [];
  writeFileSync(join(tmp, 'manifest.json'), JSON.stringify({ newTransactions }));
  const p = spawn(process.execPath, [TOOL, ...(args ?? ['--origin', origin, '--chain', 'aztec', '--manifest', join(tmp, 'manifest.json'), '--wait', wait])]);
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('close', (rc) => done({ rc, out, json: out ? JSON.parse(out) : null }));
});
const site = (meta, parts) => { files = { '/idx/hash/meta.json': JSON.stringify(meta), ...parts }; };
const BASE = { '/idx/hash/1/03.bin': part('aztec', 1, OLD) };
const FIRST = { '/idx/hash/1/d-1/03.bin': part('aztec', 1, NEW), '/idx/hash/1/d-1/07.bin': part('aztec', 1, LATE) };

site(descriptor(layer('d-1', '03', '07')), { ...BASE, ...FIRST });
let r = await run([NEW, LATE]);
ck('new transactions in a layer are found, one that ends in the digit 0 included', r.rc === 0 && r.json.found === 2, r);
ck('it asks for the addresses a browser asks for, with nothing added', asked.every((u) => !u.includes('?')) && asked.includes('/idx/hash/1/d-1/03.bin'), asked);
site(descriptor(), { ...BASE, ...FIRST });
r = await run([NEW]);
ck('a descriptor from before the publish is red, although the parts are there', r.rc === 1 && /none of the 1 part/.test(r.json.missing[0].why), r);
r = await run([LATE]);
ck('... and so is a prefix that it does not name at all', r.rc === 1 && /none of the 0 part/.test(r.json.missing[0].why), r);
let n = 0; onMeta = () => { n += 1; if (n === 2) files['/idx/hash/meta.json'] = JSON.stringify(descriptor(layer('d-1', '03'))); };
r = await run([NEW], '20'); onMeta = () => {};
ck('a descriptor that is old for a moment is asked again and then green', r.rc === 0 && n === 2, { r, n });
site(descriptor(layer('d-1', '03')), BASE);
r = await run([NEW]);
ck('a part that is named and not served is red, by name', r.rc === 1 && /d-1\/03\.bin answers 404/.test(r.json.missing[0].why), r);
site(descriptor(layer('d-1', '03')), { ...BASE, '/idx/hash/1/d-1/03.bin': 'not a part' });
r = await run([NEW]);
ck('a part that is not one is red', r.rc === 1 && /not-a-shard/.test(r.json.missing[0].why), r);
site(descriptor(layer('d-1', '03')), { ...BASE, '/idx/hash/1/d-1/03.bin': part('aztec-testnet', 1, NEW) });
ck('the hash on another chain does not count', (await run([NEW])).rc === 1);
site(descriptor(layer('d-1', '03')), { ...BASE, '/idx/hash/1/d-1/03.bin': part('aztec', 2, NEW) });
ck('nor does a block of the same hash', (await run([NEW])).rc === 1);
site(descriptor(layer('d-1', '03')), { '/idx/hash/1/d-1/03.bin': part('aztec', 1, NEW) });
ck('a part that fails does not hide a hit in another one', (await run([NEW])).rc === 0);
site(descriptor(layer('d-1', '03')), { ...BASE, '/idx/hash/1/d-1/03.bin': 'SILENT' });
asked = [];
r = await searchServed({ origin, chain: 'aztec', hashes: [NEW], waitMs: 0, requestMs: 200 });
ck('a server that never answers is red, and does not hold the check', /d-1\/03\.bin: the request failed/.test(r.missing[0]?.why), r);
files = {};
r = await run([NEW]);
ck('no descriptor is red', r.rc === 1 && /meta\.json answers 404/.test(r.json.missing[0].why), r);
r = await run([]);
ck('without a new transaction it is green, says 0, and asks for nothing', r.rc === 0 && r.json.asked === 0 && asked.length === 0, r);
ck('a missing manifest and an origin with a path are usage errors',
  (await run([], '0', ['--origin', origin, '--chain', 'aztec', '--manifest', join(tmp, 'none.json')])).rc === 2
  && (await run([], '0', ['--origin', `${origin}/x`, '--chain', 'aztec', '--manifest', join(tmp, 'manifest.json')])).rc === 2);
ck('the preferred format is the one that is read, at its own prefix length',
  partsFor({ indexVersion: '1', prefixLen: 2, shards: ['03'], preferredVersion: '2', versions: [{ version: '2', prefixLen: 3, shards: [], deltas: [layer('d-9', '032')] }] }, NEW)
    .join() === '/idx/hash/2/d-9/032.bin');
server.closeAllConnections(); server.close();
rmSync(tmp, { recursive: true, force: true });
const EXPECTED = 15;
console.log(`\nassertion count: ${asserted}`);
if (asserted !== EXPECTED) { console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`); process.exit(1); }
if (failed) { console.error(`FAIL: ${failed} problem(s)`); process.exit(1); }
console.log('OK');
