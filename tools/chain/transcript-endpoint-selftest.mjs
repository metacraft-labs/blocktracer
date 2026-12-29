#!/usr/bin/env node
// Selftest for `transcript-endpoint.mjs` (SEC-962): the committed node transcripts, served on
// loopback, answer exactly what the node recorded and nothing else.
//
// Over the committed aztec-testnet transcripts (fixtures/chain-inputs/aztec/1821665230):
//   * every recorded call, asked over HTTP, comes back with the recorded result;
//   * the same method with other params, and a method the node never answered (the
//     `node_` spelling of a recorded `aztec_` one), answer -32004 and no result;
//   * a batch answers each member;
//   * the server listens on 127.0.0.1 only.
// Refused at load, nothing served: two transcripts answering one request differently; two
// rollups in one directory; a transcript in another format.
// Mutant: matching on the method alone (params ignored) answers a request the node never
// saw, and the "other params" arm goes red.
//
// Offline: the only socket is the loopback one this suite opens. No mocks: the transcripts
// are the committed files and the requests go over a real HTTP connection.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { answer, loadTranscripts, NOT_RECORDED, serve } from './transcript-endpoint.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = join(HERE, '..', '..', 'fixtures', 'chain-inputs', 'aztec', '1821665230');
let n = 0;
const ok = (cond, what) => { assert.ok(cond, what); n += 1; console.log(`  ok      ${what}`); };

const post = async (url, body) => (await fetch(url, { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

const table = loadTranscripts(DIR);
const files = readdirSync(DIR).filter((f) => f.endsWith('.json'));
ok(table.files === files.length && table.files >= 30 && table.rollupVersion === 1821665230,
  `the committed transcripts load: ${table.files} files, one rollup`);

const { server, url } = await serve(table, { log: () => {} });
try {
  ok(server.address().address === '127.0.0.1', 'it listens on 127.0.0.1 only');
  let calls = 0; let same = 0;
  for (const f of files) {
    for (const c of JSON.parse(readFileSync(join(DIR, f), 'utf8')).calls) {
      calls += 1;
      const r = await post(url, { jsonrpc: '2.0', id: calls, method: c.method, params: c.params });
      if (r.id === calls && !r.error && isDeepStrictEqual(r.result, c.result)) same += 1;
    }
  }
  ok(calls > 500 && same === calls, `every recorded call is answered with its recorded result (${same}/${calls})`);
  const gc = table.answers.get('aztec_getContract')[0];
  const other = await post(url, { jsonrpc: '2.0', id: 1, method: 'aztec_getContract', params: [gc.params[0], gc.params[1] + 1] });
  ok(other.error?.code === NOT_RECORDED && !('result' in other),
    'the same method with params the node was never asked answers -32004 and no result');
  const renamed = await post(url, { jsonrpc: '2.0', id: 2, method: 'node_getContract', params: gc.params });
  ok(renamed.error?.code === NOT_RECORDED, 'a method the node never answered (node_ for aztec_) answers -32004');
  const batch = await post(url, [{ jsonrpc: '2.0', id: 3, method: 'aztec_getContract', params: gc.params },
    { jsonrpc: '2.0', id: 4, method: 'nope', params: [] }]);
  ok(Array.isArray(batch) && isDeepStrictEqual(batch[0].result, gc.result) && batch[1].error?.code === NOT_RECORDED,
    'a batch answers each member');
} finally {
  server.close();
}

const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'transcript-endpoint-'));
try {
  const copy = (name, edit) => {
    const d = join(work, name);
    mkdirSync(d);
    for (const f of files.slice(0, 2)) copyFileSync(join(DIR, f), join(d, f));
    edit(d);
    return d;
  };
  const refused = (d, why) => { try { loadTranscripts(d); return false; } catch (e) { return why.test(e.message); } };
  const twoWays = copy('conflict', (d) => {
    const f = files[0];
    const t = JSON.parse(readFileSync(join(DIR, f), 'utf8'));
    t.calls[0].result = { changed: true };
    writeFileSync(join(d, 'zz-conflict.json'), JSON.stringify(t));
  });
  ok(refused(twoWays, /answered differently/), 'REFUSED at load: two transcripts answering one request differently');
  const rollups = copy('rollups', (d) => {
    const t = JSON.parse(readFileSync(join(DIR, files[0]), 'utf8'));
    t.provenance.rollupVersion = 1;
    writeFileSync(join(d, 'zz-other-rollup.json'), JSON.stringify(t));
  });
  ok(refused(rollups, /rollup/), 'REFUSED at load: two rollups in one directory');
  const format = copy('format', (d) => {
    const t = JSON.parse(readFileSync(join(DIR, files[0]), 'utf8'));
    t.format = 'something-else/1';
    writeFileSync(join(d, 'zz-format.json'), JSON.stringify(t));
  });
  ok(refused(format, /format/), 'REFUSED at load: a transcript in another format');
} finally {
  rmSync(work, { recursive: true, force: true });
}

// MUTANT: match on the method alone.
{
  const loose = (tbl, req) => {
    const hit = (tbl.answers.get(req?.method) ?? [])[0];
    return hit ? { jsonrpc: '2.0', id: req.id, result: hit.result } : answer(tbl, req);
  };
  const gc = table.answers.get('aztec_getContract')[0];
  const r = loose(table, { id: 1, method: 'aztec_getContract', params: [gc.params[0], gc.params[1] + 1] });
  ok(!(r.error?.code === NOT_RECORDED), 'MUTANT: matching on the method alone answers a request the node never saw (the arm goes red)');
}

console.log(`\nassertion count: ${n}`);
assert.equal(n, 10);
console.log('PASS');
