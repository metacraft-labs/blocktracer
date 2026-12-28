#!/usr/bin/env node
// aptos-rest-transcript.mjs — an Aptos REST endpoint that is a DIRECTORY, and the recorder
// that writes it.
//
// The Aptos twin of `sui-graphql-transcript.mjs` (a concrete duplicate, per ING-7), for the
// same reason: an Aptos capture reads the network four times — `capture-aptos-range.mjs`
// reads blocks and their transactions, `aptos move replay --network <url>` reads the
// transaction and every state value it touches at the version before it, the recorder reads
// each entered module's bytecode at that version, and `lib/aptos-source.mjs` reads each
// entered account's package registry (its published source) there too — and a build that
// must reproduce its output cannot depend on somebody else's uptime. What a committed
// version says cannot change, so the whole REST conversation is committed as INPUT and
// served back.
//
//   record   proxy to `--upstream`, write one file per distinct request
//   replay   serve the directory and nothing else; a request it does not hold is a MISS,
//            answered 599 with a body naming it, and counted
//
//   node tools/chain/aptos-rest-transcript.mjs record --dir D --upstream URL [--port P]
//        [--rate-per-min N] [--max-wait-ms MS]
//   node tools/chain/aptos-rest-transcript.mjs replay --dir D [--port P]
//
// ── THE KEY ───────────────────────────────────────────────────────────────────────────
//
// A request is keyed by its method, its path WITH the query string exactly as sent, its
// `Accept` header (the REST API answers one path in JSON or in BCS, and `aptos move replay`
// asks for BCS) and the SHA-256 of its body (a raw state-value read is a POST whose body is
// the BCS state key). Nothing else is normalised.
//
// ── WHAT A RECORD HOLDS, AND WHY THE BODY IS COMPRESSED ───────────────────────────────
//
// `calls/<hint>.<key>.json`: the request, the status, the response's `content-type` and
// its `x-aptos-*` headers (the REST client reads the chain id and ledger version from them
// and refuses a response without them) except the node's current encryption key, and the
// NAME of the body. Bodies live once each under `bodies/<sha256 of the body>`, gzipped and
// base64-encoded: a block with its transactions is ~70–500 KB of JSON, a module is its
// bytecode in hex beside its whole ABI, and the same module is answered at every version a
// window's transactions read it at. Measured on the committed window: 551 calls, 268
// distinct bodies, 7.5 MB inline and 2.1 MB content-addressed — 0.77 MB of it the framework's
// package registry (its published source, read at each transaction's V−1 and stored once,
// in BCS). Compression is deterministic (no mtime), so a re-recorded identical answer is
// byte-identical.
//
// ── WHAT IS KEPT ──────────────────────────────────────────────────────────────────────
//
// Every answer except a retryable failure. A 404 from a state read at a version is a FACT —
// the resource did not exist then — and the replay depends on hearing it again; any other
// 4xx is likewise the endpoint's answer to that request, recorded as-is. A 429, a 5xx or a
// transport failure is a fact about the run and is never kept: record mode RETRIES it
// (exponential backoff with full jitter, a `retry-after` honoured as a floor, the 429s and
// the 5xx counted apart) until a per-request ceiling on the total wait, after which the
// request FAILS LOUDLY with a 502 and is counted in `stats().failures`. Requests are paced
// by a token bucket (`--rate-per-min`, default 30 — the archive's anonymous budget is
// 40,000 compute units per 300 s), so the client behind the proxy sees a slow answer
// rather than the rate limit.
//
// ── RESUMABLE ─────────────────────────────────────────────────────────────────────────
//
// Every answer is written as it arrives, atomically (a temporary file under `.partial/`,
// renamed into place), so a run killed at any point leaves only whole records. A record
// run started on a directory that already holds answers serves those locally and asks
// the upstream only for what it lacks.
//
// ── WHAT IS NOT IMMUTABLE, AND IS MARKED ──────────────────────────────────────────────
//
// `GET /v1` (ledger info) asks about the TIP. Its answer was true when recorded and is not
// now; it is recorded like any other, and the manifest marks it `tipDependent`. So is every
// response's `x-aptos-ledger-version` header, which no capture reads.

import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export const TRANSCRIPT_FORMAT = 'blocktracer/aptos-rest-transcript@1';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** The request's key, and a short human hint for the file name. */
export function requestKey({ method, path, accept = '', body = Buffer.alloc(0) }) {
  const bodySha = createHash('sha256').update(body).digest('hex');
  const material = JSON.stringify([method.toUpperCase(), path, accept, bodySha]);
  const key = createHash('sha256').update(material).digest('hex').slice(0, 16);
  const segs = path.split('?')[0].split('/').filter(Boolean).filter((s) => s !== 'v1');
  const words = segs.filter((s) => !/^(0x)?[0-9a-f]{8,}$/i.test(s) && !/^\d+$/.test(s));
  const hint = `${method.toLowerCase()}.${words.slice(0, 4).join('.') || 'root'}`
    .replace(/[^\w.-]/g, '').slice(0, 48);
  return { key, hint, bodySha };
}

/** A request about the tip: ledger info, with no version in it. */
export function isTipDependent(path) {
  return /^\/v1\/?(\?.*)?$/.test(path);
}

/** Response headers worth keeping: the body's type and the chain's own `x-aptos-*`. */
export function keptHeaders(headers) {
  const out = {};
  for (const [k, v] of headers) {
    const name = k.toLowerCase();
    // `x-aptos-txn-encryption-key` is the node's CURRENT encryption key, ~330 hex digits on
    // every answer: it says nothing about the version asked for, no reader here needs it,
    // and it was a fifth of a window's transcript.
    if (name === 'x-aptos-txn-encryption-key') continue;
    if (name === 'content-type' || name.startsWith('x-aptos-')) out[name] = v;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Write a body under `bodies/<sha256 of the body>` (gzip, base64) and return the name. */
export function storeBody(dir, buf) {
  const name = createHash('sha256').update(buf).digest('hex');
  const p = join(dir, 'bodies', name);
  mkdirSync(join(dir, 'bodies'), { recursive: true });
  if (!existsSync(p)) writeFileAtomic(dir, p, `${encodeBody(buf)}\n`);
  return name;
}

export function encodeBody(buf) {
  return gzipSync(buf, { level: 9 }).toString('base64');
}
export function decodeBody(text) {
  return gunzipSync(Buffer.from(text.trim(), 'base64'));
}

/** A body's name: the SHA-256 of its bytes, as 64 lower-case hex digits and nothing else. */
const BODY_NAME = /^[0-9a-f]{64}$/;

/**
 * The path of the body a call record names, under `dir`. The name comes from a file in the
 * directory, so it is held to the digest format BEFORE anything is opened: a name that is
 * not exactly a digest (a `../` path, a separator, an empty string, anything else) is refused
 * and never reaches the filesystem.
 */
export function bodyPath(dir, name) {
  if (typeof name !== 'string' || !BODY_NAME.test(name)) {
    throw new Error(`a call record of ${dir} names its body ${JSON.stringify(name)}, which is not a SHA-256 digest`);
  }
  return join(dir, 'bodies', name);
}

function loadDir(dir) {
  const calls = new Map();
  const d = join(dir, 'calls');
  if (!existsSync(d)) return calls;
  for (const f of readdirSync(d)) {
    if (!f.endsWith('.json')) continue;
    const rec = JSON.parse(readFileSync(join(d, f), 'utf8'));
    calls.set(rec.key, rec);
  }
  return calls;
}

/**
 * A `fetch` that answers from the transcript directory `dir` and from nothing else: no socket
 * is opened, so a reader handed it reaches no network by construction. A request the directory
 * does not hold is answered 599, as replay mode answers it. Each body is checked against its
 * name (the SHA-256 of its bytes) before it is served, so a body changed on disk is refused
 * rather than read.
 */
export function transcriptFetch(dir) {
  const calls = loadDir(dir);
  return async (url, { method = 'GET', headers = {}, body } = {}) => {
    const u = new URL(url);
    const path = `${u.pathname}${u.search}`;
    const accept = headers.accept ?? headers.Accept ?? '';
    const { key } = requestKey({ method: method.toUpperCase(), path, accept,
                                 body: body === undefined ? Buffer.alloc(0) : Buffer.from(body) });
    const r = calls.get(key);
    if (!r) {
      return new Response(`transcript MISS: no recorded answer for ${method} ${path}`, { status: 599 });
    }
    const p = bodyPath(dir, r.body);
    const bytes = decodeBody(readFileSync(p, 'utf8'));
    if (createHash('sha256').update(bytes).digest('hex') !== r.body) {
      throw new Error(`${p} does not hold the body its name is the digest of`);
    }
    return new Response(bytes, { status: r.status, headers: r.headers });
  };
}

/**
 * A token-bucket pacer: at most `ratePerMinute` acquisitions per minute on average, and at
 * most `burst` back to back. `acquire()` resolves when a token is available; callers are
 * served in the order they asked. The archive's anonymous budget is 40,000 compute units
 * per 300 s and names no per-request cost, so the default (30 a minute, burst 1) is set
 * below the 33–36 a minute that was measured to draw a 429 about every fifty requests
 * (`measurements/aptos-yield-windows.json`).
 */
export function createPacer({ ratePerMinute = 30, burst = 1, now = Date.now,
                              sleepFn = sleep } = {}) {
  if (!(ratePerMinute > 0)) throw new Error(`ratePerMinute must be positive, got ${ratePerMinute}`);
  if (!(burst >= 1)) throw new Error(`burst must be at least 1, got ${burst}`);
  const perMs = ratePerMinute / 60_000;
  let tokens = burst;
  let at = now();
  let chain = Promise.resolve();
  const take = async () => {
    for (;;) {
      const t = now();
      tokens = Math.min(burst, tokens + (t - at) * perMs);
      at = t;
      if (tokens >= 1) { tokens -= 1; return; }
      await sleepFn(Math.ceil((1 - tokens) / perMs));
    }
  };
  return {
    acquire() {
      const run = chain.then(take);
      chain = run.catch(() => {});
      return run;
    },
  };
}

/**
 * The wait before retry `attempt` (0-based) of one kind of failure: "full jitter"
 * (https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/), a uniform
 * draw from [0, min(capMs, baseMs · 2^attempt)), so that the ceiling grows and two clients
 * that failed together do not retry together. A `retry-after` the server sent is a floor:
 * the wait is never shorter than it.
 */
export function backoffDelay({ attempt, baseMs, capMs, random = Math.random, retryAfterMs = 0 }) {
  const ceiling = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.max(Math.floor(random() * ceiling), retryAfterMs);
}

/** `retry-after` in milliseconds: delta-seconds or an HTTP date (RFC 9110 §10.2.3); else 0. */
export function retryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return 0;
  if (/^\d+$/.test(String(value).trim())) return Number(value) * 1000;
  const t = Date.parse(value);
  return Number.isFinite(t) ? Math.max(0, t - now) : 0;
}

/** Write a file so a reader never sees half of it: a temporary file beside it, renamed. */
export function writeFileAtomic(dir, path, data) {
  const partial = join(dir, '.partial');
  mkdirSync(partial, { recursive: true });
  const tmp = join(partial, `${process.pid}.${randomBytes(6).toString('hex')}`);
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

/** The default retry policy of record mode; see `startTranscriptServer`. */
export const DEFAULT_RETRY = Object.freeze({
  baseMs: 5_000, capMs: 300_000, maxWaitMs: 1_800_000, maxAttempts: 64, backoff: true,
});

/**
 * Start the server; resolves to `{url, close, misses, stats, idle}` once it is listening.
 *
 * Record mode asks the upstream ONE REQUEST AT A TIME, each one first taking a token from
 * the pacer (`ratePerMinute`, `burst`; `pacing: false` turns it off). A 429, a 5xx and a
 * transport failure are retried after `backoffDelay` — each kind with its own attempt
 * count and its own counter — and the retry holds the upstream gate while it waits: the
 * limit is per IP, so when one request is told to wait, every request waits. Each retry
 * takes a pacer token like any other request. A request that has waited `maxWaitMs` in
 * all, or been tried `maxAttempts` times, FAILS LOUDLY: it is answered 502 naming the
 * ceiling, logged, and counted in `stats().failures`, which a driver must check.
 * `retry.backoff: false` retries at once, which exists only so a test can show what the
 * backoff prevents. Any other status is an answer: it is passed through and kept.
 * `sleepFn` is how every wait of the pacer and between retries is made, and `now` is the
 * pacer's clock, so a test can read which waits were asked for instead of timing them.
 */
export async function startTranscriptServer({ mode, dir, upstream = null, port = 0,
                                              ratePerMinute = 30, burst = 1, pacing = true,
                                              retry = {}, random = Math.random, sleepFn = sleep, now = Date.now,
                                              fetchImpl = fetch, log = () => {} }) {
  if (mode !== 'record' && mode !== 'replay') throw new Error('mode must be record or replay');
  if (mode === 'record' && !upstream) throw new Error('record mode needs --upstream');
  const policy = { ...DEFAULT_RETRY, ...retry };
  mkdirSync(join(dir, 'calls'), { recursive: true });
  const calls = loadDir(dir);
  let misses = 0;
  const hits = new Set();
  const stats = { upstreamRequests: 0, rateLimited: 0, serverErrors: 0, transportErrors: 0,
                  failures: 0, waitedMs: 0, waits: [] };
  const pacer = pacing ? createPacer({ ratePerMinute, burst, sleepFn, now }) : null;
  // ONE upstream request at a time: the rate limit is per IP and per window, and a burst
  // that trips it costs a whole window of waiting.
  let gate = Promise.resolve();
  const exclusive = (fn) => {
    const run = gate.then(fn);
    gate = run.catch(() => {});
    return run;
  };
  // A request already on its way upstream is not asked twice. The aptos CLI gives up on a
  // request after a few seconds and the driver runs it again; the rerun's identical read
  // joins the one still waiting instead of spending a second unit of the budget on it.
  const inflight = new Map();
  const askUpstream = (method, path, accept, contentType, body) => exclusive(async () => {
    const attempts = { 429: 0, '5xx': 0, transport: 0 };
    let waited = 0;
    for (let tries = 1; ; tries++) {
      if (pacer) await pacer.acquire();
      let res = null;
      let buf = null;
      let failure = null;
      try {
        stats.upstreamRequests++;
        res = await fetchImpl(`${upstream.replace(/\/$/, '')}${path}`, {
          method,
          headers: { ...(accept ? { accept } : {}),
                     ...(contentType ? { 'content-type': contentType } : {}) },
          body: method === 'GET' || method === 'HEAD' ? undefined : body,
        });
        buf = Buffer.from(await res.arrayBuffer());
      } catch (e) {
        failure = e;
      }
      // A transport failure (reset, TLS, timeout) says nothing about the chain, and
      // passing it through would hand the replay a failed state read, which
      // `aptos move replay` turns into a STORAGE_ERROR and a false divergence — measured on
      // version 7881330401. It is retried like a 5xx.
      const kind = failure ? 'transport'
        : res.status === 429 ? '429' : res.status >= 500 ? '5xx' : null;
      if (kind === null) return { status: res.status, headers: keptHeaders(res.headers), body: buf };
      if (kind === '429') stats.rateLimited++;
      else if (kind === '5xx') stats.serverErrors++;
      else stats.transportErrors++;
      const what = failure ? `transport failure (${failure.message})` : `${res.status}`;
      const floor = res ? retryAfterMs(res.headers.get('retry-after')) : 0;
      const wait = policy.backoff
        ? backoffDelay({ attempt: attempts[kind]++, baseMs: policy.baseMs,
                         capMs: policy.capMs, random, retryAfterMs: floor })
        : 0;
      if (tries >= policy.maxAttempts || waited + wait > policy.maxWaitMs) {
        throw new Error(`GAVE UP on ${method} ${path} after ${tries} attempt(s) and `
          + `${waited} ms of waiting (ceiling ${policy.maxWaitMs} ms, ${policy.maxAttempts} `
          + `attempts); last answer: ${what}`);
      }
      log(`upstream ${what} on ${method} ${path}; waiting ${wait} ms (attempt ${tries})`);
      stats.waits.push({ kind, ms: wait });
      waited += wait;
      stats.waitedMs += wait;
      if (wait > 0) await sleepFn(wait);
    }
  });

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const method = req.method.toUpperCase();
      const path = req.url;
      const accept = req.headers.accept ?? '';
      const { key, hint, bodySha } = requestKey({ method, path, accept, body });
      const send = (status, headers, payload) => {
        res.writeHead(status, headers);
        res.end(payload);
      };
      if (calls.has(key)) {
        hits.add(key);
        const r = calls.get(key);
        send(r.status, r.headers, decodeBody(readFileSync(bodyPath(dir, r.body), 'utf8')));
        return;
      }
      if (mode === 'replay') {
        misses++;
        log(`MISS ${method} ${path} (accept ${accept || '-'}, key ${key})`
          + (body.length > 0 ? ` body ${body.toString('utf8').slice(0, 300)}` : ''));
        send(599, { 'content-type': 'text/plain' }, `transcript MISS: no recorded answer for `
          + `${method} ${path} (accept ${accept || '-'}, key ${key}); replay mode never reaches `
          + 'the network');
        return;
      }
      try {
        let pending = inflight.get(key);
        if (!pending) {
          pending = askUpstream(method, path, accept, req.headers['content-type'], body)
            .then((up) => {
              // KEPT: every answer that is not a retryable failure. A 404 from a state read
              // at a version is a FACT — the resource did not exist then — and so is any
              // other 4xx: it is the endpoint's answer to that request, and the replay must
              // hear it again. A 429 or a 5xx never reaches here (see `askUpstream`).
              const rec = {
                key,
                request: { method, path, accept, bodySha256: bodySha,
                           ...(body.length > 0 ? { body: body.toString('base64') } : {}) },
                tipDependent: isTipDependent(path),
                status: up.status,
                headers: up.headers,
                // CONTENT-ADDRESSED: the body is stored once under its own SHA-256, because
                // the same module is answered at every version a window's transactions read
                // it at.
                body: storeBody(dir, up.body),
              };
              writeFileAtomic(dir, join(dir, 'calls', `${hint}.${key}.json`),
                              `${JSON.stringify(rec)}\n`);
              calls.set(key, rec);
              return up;
            })
            // A FAILURE, counted once per upstream ask however many clients joined it: a
            // GAVE UP, or an answer that could not be kept (a failed write). Either way the
            // client is answered 502 and nothing is kept, so a driver must not treat the
            // reads behind it as complete; `stats().failures` is what it checks.
            .catch((e) => { stats.failures++; throw e; })
            .finally(() => inflight.delete(key));
          inflight.set(key, pending);
        }
        const up = await pending;
        send(up.status, up.headers, up.body);
      } catch (e) {
        log(`upstream FAILED for ${method} ${path}: ${e.message}`);
        send(502, { 'content-type': 'text/plain' }, `upstream failed: ${e.message}`);
      }
    });
  });
  await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((ok) => {
    server.closeAllConnections?.();
    server.close(() => {
      if (mode === 'record') writeManifest(dir, upstream);
      ok({ misses, calls: calls.size, upstreamRequests: stats.upstreamRequests,
           waited429: stats.rateLimited, hits, ...stats });
    });
  });
  // Resolves once no request is on its way upstream.
  const idle = async () => { while (inflight.size > 0) await Promise.allSettled([...inflight.values()]); };
  return { url, close, misses: () => misses, idle,
           stats: () => ({ ...stats, calls: calls.size, inflight: inflight.size }),
           has: (k) => calls.has(k), records: () => [...calls.values()] };
}

/**
 * Delete every call file whose request was not asked in a run, and rewrite the manifest.
 * A record run keeps every answer it was given, including those of attempts that were
 * retried; a replay of the finished capture asks for exactly what the tree needs, and that
 * is the set worth committing. Returns how many files were removed.
 */
export function pruneTranscript(dir, hits) {
  const d = join(dir, 'calls');
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  let removed = 0;
  for (const f of readdirSync(d)) {
    if (!f.endsWith('.json')) continue;
    const rec = JSON.parse(readFileSync(join(d, f), 'utf8'));
    if (!hits.has(rec.key)) { rmSync(join(d, f)); removed++; }
  }
  // …and every body no remaining call names.
  const named = new Set(readdirSync(d).filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(d, f), 'utf8')).body));
  const b = join(dir, 'bodies');
  for (const f of existsSync(b) ? readdirSync(b) : []) if (!named.has(f)) rmSync(join(b, f));
  writeManifest(dir, manifest.upstream);
  return removed;
}

/** `manifest.json`: every call file with its sha256, and which ones ask about the tip. */
export function writeManifest(dir, upstream) {
  const d = join(dir, 'calls');
  const rows = readdirSync(d).filter((f) => f.endsWith('.json')).sort().map((f) => {
    const bytes = readFileSync(join(d, f));
    const rec = JSON.parse(bytes.toString('utf8'));
    return { file: `calls/${f}`, sha256: createHash('sha256').update(bytes).digest('hex'),
             tipDependent: rec.tipDependent === true };
  });
  // Bodies are named by the SHA-256 of their decoded bytes, so each verifies itself; the
  // manifest counts them rather than hashing them twice.
  const b = join(dir, 'bodies');
  const bodies = existsSync(b) ? readdirSync(b).length : 0;
  writeFileAtomic(dir, join(dir, 'manifest.json'), `${JSON.stringify({ format: TRANSCRIPT_FORMAT,
    upstream, calls: rows.length, bodies,
    tipDependent: rows.filter((r) => r.tipDependent).length, files: rows }, null, 1)}\n`);
  rmSync(join(dir, '.partial'), { recursive: true, force: true });
}

async function main(argv) {
  const [mode, ...rest] = argv;
  const get = (n) => { const i = rest.indexOf(`--${n}`); return i === -1 ? undefined : rest[i + 1]; };
  const dir = get('dir');
  if (!dir) {
    console.error('usage: record|replay --dir D [--upstream URL] [--port P] [--rate-per-min N] '
      + '[--max-wait-ms MS]');
    process.exit(2);
  }
  const srv = await startTranscriptServer({ mode, dir, upstream: get('upstream'),
    port: Number(get('port') ?? 0), ratePerMinute: Number(get('rate-per-min') ?? 30),
    retry: get('max-wait-ms') ? { maxWaitMs: Number(get('max-wait-ms')) } : {},
    log: (m) => console.error(m) });
  console.log(`listening ${srv.url}`);
  const stop = async () => {
    const { misses, calls } = await srv.close();
    console.error(`${mode}: ${calls} call(s) in the transcript, ${misses} miss(es)`);
    process.exit(misses > 0 ? 1 : 0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1]?.endsWith('aptos-rest-transcript.mjs')) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
}
