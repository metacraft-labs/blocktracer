#!/usr/bin/env node
// transcript-endpoint.mjs — an Aztec node's committed answers, served on loopback (SEC-962).
//
//   node tools/chain/transcript-endpoint.mjs --transcripts fixtures/chain-inputs/aztec/<rollup> \
//     [--port 0] [--ready-file FILE]
//
// Each file under `--transcripts` is a `replay-settled-transaction-fixture/1` capture-time node
// transcript (`replay/tools/replay_settled_transaction.mjs --capture` in aztec-avm-runtime): the
// JSON-RPC calls the replay made of the node while the transaction was still served, each with
// the node's own `result`. This serves exactly those answers as a JSON-RPC endpoint on
// 127.0.0.1, so a tool that asks a node — `resolve-frozen-artifacts.mjs`, asking
// `aztec_getContract(address, settlingBlock)` and `aztec_getContractClass(classId)` — can be run
// against what the node said at capture time, with no network.
//
// IT ANSWERS ONLY WHAT WAS RECORDED. A request is answered when some transcript recorded the
// same method with deep-equal params; anything else is the JSON-RPC error -32004 "not in the
// committed transcripts", never a guess and never a nearby answer. Two transcripts that recorded
// different answers to the same request are refused at start, since the endpoint could not say
// which the node meant. Every transcript must name the same rollup version (one endpoint per
// chain), and every request is logged to stderr with whether it was answered.
//
// It listens on 127.0.0.1 only. `--port 0` (the default) takes a free port; the chosen URL is
// printed on stdout as one line, and also written to `--ready-file` when given, once listening.
//
// Re-resolving the sidecar-only transactions against it, network-less (the command is also the
// `resolve-from-transcripts` recipe in the Justfile):
//
//   unshare -rn sh -c 'ip link set lo up; …two endpoints…; node --experimental-strip-types \
//     tools/chain/resolve-frozen-artifacts.mjs --runtime <packages.chain-runtime> \
//     --endpoint aztec-testnet=<url> --endpoint aztec=<url> --snapshot … --write'
//
// tools/chain/transcript-endpoint-selftest.mjs is its test.

import { createServer } from 'node:http';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const TRANSCRIPT_FORMAT = 'replay-settled-transaction-fixture/1';
export const NOT_RECORDED = -32004;

/**
 * The answer table of the transcripts in `dir`: `{ rollupVersion, files, answers }`, where
 * `answers` maps a method to a list of `{params, result, from}`. Throws on a malformed
 * transcript, a second rollup, or two different answers to one request.
 */
export function loadTranscripts(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  if (files.length === 0) throw new Error(`${dir} holds no transcripts`);
  const answers = new Map();
  let rollupVersion;
  for (const f of files) {
    const t = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    if (t.format !== TRANSCRIPT_FORMAT) throw new Error(`${f}: format '${t.format}', not ${TRANSCRIPT_FORMAT}`);
    const rv = t.provenance?.rollupVersion;
    if (rollupVersion === undefined) rollupVersion = rv;
    if (rv !== rollupVersion) throw new Error(`${f}: rollup ${rv}, but ${files[0]} is rollup ${rollupVersion}`);
    if (!Array.isArray(t.calls)) throw new Error(`${f}: no calls`);
    for (const c of t.calls) {
      if (typeof c?.method !== 'string' || !Array.isArray(c.params) || !Object.hasOwn(c, 'result')) {
        throw new Error(`${f}: a call without method, params and result`);
      }
      const list = answers.get(c.method) ?? [];
      const same = list.find((a) => isDeepStrictEqual(a.params, c.params));
      if (same && !isDeepStrictEqual(same.result, c.result)) {
        throw new Error(`${c.method}(${JSON.stringify(c.params)}) is answered differently by ${same.from} and ${f}`);
      }
      if (!same) list.push({ params: c.params, result: c.result, from: f });
      answers.set(c.method, list);
    }
  }
  return { rollupVersion, files: files.length, answers };
}

/** The JSON-RPC response to one request object. */
export function answer(table, req) {
  const id = req?.id ?? null;
  const hit = (table.answers.get(req?.method) ?? [])
    .find((a) => isDeepStrictEqual(a.params, Array.isArray(req?.params) ? req.params : []));
  if (!hit) {
    return { jsonrpc: '2.0', id,
      error: { code: NOT_RECORDED, message: `${req?.method}(${JSON.stringify(req?.params ?? [])}) is not in the committed transcripts` } };
  }
  return { jsonrpc: '2.0', id, result: hit.result };
}

/** Serve `table` on 127.0.0.1:`port`. Resolves to `{server, url}` once listening. */
export function serve(table, { port = 0, log = (m) => console.error(m) } = {}) {
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(body); } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }));
        return;
      }
      const one = (r) => {
        const a = answer(table, r);
        log(`transcript-endpoint: ${r?.method} ${a.error ? 'NOT RECORDED' : 'answered'}`);
        return a;
      };
      const out = Array.isArray(parsed) ? parsed.map(one) : one(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ok({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
  const dir = arg('transcripts');
  if (!dir) {
    console.error('usage: transcript-endpoint.mjs --transcripts DIR [--port N] [--ready-file FILE]');
    process.exit(2);
  }
  let table;
  try { table = loadTranscripts(dir); } catch (e) {
    console.error(`transcript-endpoint: REFUSED: ${e.message}`);
    process.exit(1);
  }
  const { url } = await serve(table, { port: Number(arg('port', '0')) });
  console.error(`transcript-endpoint: ${table.files} transcript(s) of rollup ${table.rollupVersion} on ${url}`);
  process.stdout.write(`${url}\n`);
  const ready = arg('ready-file');
  if (ready) writeFileSync(ready, `${url}\n`);
}
