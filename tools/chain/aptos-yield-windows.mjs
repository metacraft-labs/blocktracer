#!/usr/bin/env node
// aptos-yield-windows.mjs — choose Aptos mainnet's five yield windows by the rule in
// `lib/aptos-windows.mjs`, count what is in them, and measure what reading them costs the
// keyless archive. No replay: this is what has to be known before one is planned.
//
//   node tools/chain/aptos-yield-windows.mjs [--out FILE] [--gap-ms N] [--resume]
//                                           [--phases select,count,rate,replay]
//
// Writes `tools/chain/measurements/aptos-yield-windows.json` by default. Four phases, every
// request against `https://archive.mainnet.aptoslabs.com` unless named otherwise:
//
//   1. SELECT. The archive's head and block 1 give T_H and T₀; the five targets follow from
//      the rule, and each window's first block is found by a bounded search over block
//      headers. The block and its predecessor are recorded, because together they are the
//      evidence that the start is the first block at or after the target, and the
//      self-test holds the pin to them without the network.
//   2. COUNT. Every block of every window with every transaction, the way
//      `capture-aptos-range.mjs` reads them (`lib/aptos-rest.mjs blockWithTransactions`),
//      classified user / system / other with the producer's own `isUserTransaction`
//      cross-checked, and the distinct ENTRY modules (the module of the entry function a
//      payload names; the modules a transaction calls into are known only from a trace).
//   3. RATE, over one window: the window with the most user transactions, because its
//      fetch set is the largest. For each user transaction at version V, what the capture
//      asks of the endpoint before any state read: the transaction (`/transactions?start=V
//      &limit=1`, BCS, as `aptos move replay` asks), its auxiliary info (likewise), and the
//      entry module's bytecode at V−1 (the recorder's module fetch), paced like the
//      capture's recording proxy (600 ms).
//   4. REPLAY READS. The committed transcript of the window `capture-aptos-range.mjs`
//      recorded on 2026-11-03 (`fixtures/chain-inputs/aptos-mainnet/1158421321-1158421323`)
//      holds every request the whole capture made — `aptos move replay`'s raw state reads,
//      the recorder's module fetches, the source provider's package registries — against
//      versions the public fullnodes have since pruned. Each is asked of the archive again
//      and its answer compared with the committed body by SHA-256: that is whether the
//      archive answers the same reads, measured rather than assumed. A CONTROL asks one of
//      them of the public fullnode, which must refuse it as pruned.
//
// Every request is spaced by at least `--gap-ms` (default 300). Every 429 is recorded with
// its `retry-after` and any rate-limit header and waited out (its `retry-after`, else 60 s);
// three in a row, or six in one phase, stop the phase, which is recorded as stopped. The
// file is written after every phase (see `main`).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { blockWithTransactions, ledgerInfo, restGet } from './lib/aptos-rest.mjs';
import { isUserTransaction } from './lib/aptos-producer-facts.mjs';
import {
  BLOCKS_PER_WINDOW, FRACTIONS, RECENT_AGE_SECONDS, bracketsTarget, entryModuleOf,
  firstBlockAtOrAfter, targetTimesUs, transactionClass, windowCensus, windowFrom,
} from './lib/aptos-windows.mjs';
import { decodeBody } from './aptos-rest-transcript.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MEASUREMENT_FORMAT = 'blocktracer/aptos-yield-windows@1';
const ARCHIVE = 'https://archive.mainnet.aptoslabs.com';
const PUBLIC = 'https://fullnode.mainnet.aptoslabs.com';
const TRANSCRIPT = join(HERE, '..', '..', 'fixtures', 'chain-inputs', 'aptos-mainnet',
                        '1158421321-1158421323');
const BCS = 'application/x-bcs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/**
 * A paced fetch that keeps a ledger: every request's status, bytes and latency, and every
 * 429 with the headers that could say why. One instance per phase.
 */
function meteredFetch(gapMs, phase) {
  let last = 0;
  let consecutive429 = 0;
  let t0phase = null;
  const log = { phase, gapMs, requests: 0, byStatus: {}, bytes: 0, latencyMs: [],
                rateLimited: [], rateHeadersSeen: {}, startedAt: null, endedAt: null,
                stoppedOnSustained429: false, firstRateLimitedAtRequest: null,
                // [ms since the phase's first request, status], one per request: the shape
                // of the limit, which a total alone cannot show.
                trace: [] };
  const f = async (url, init = {}) => {
    for (let attempt = 0; ; attempt++) {
      const wait = last + gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      log.startedAt ??= new Date(last).toISOString();
      t0phase ??= last;
      log.requests++;
      const t0 = Date.now();
      const res = await fetch(url, init);
      const buf = Buffer.from(await res.arrayBuffer());
      log.latencyMs.push(Date.now() - t0);
      log.bytes += buf.length;
      log.byStatus[res.status] = (log.byStatus[res.status] ?? 0) + 1;
      log.trace.push([last - t0phase, res.status]);
      log.endedAt = new Date().toISOString();
      for (const [k, v] of res.headers) {
        if (/rate|retry|quota|limit/i.test(k)) log.rateHeadersSeen[k] = v;
      }
      if (res.status !== 429) {
        consecutive429 = 0;
        return new Response(buf, { status: res.status, headers: res.headers });
      }
      consecutive429++;
      log.firstRateLimitedAtRequest ??= log.requests;
      const headers = Object.fromEntries([...res.headers].filter(([k]) => /rate|retry|quota|limit/i.test(k)));
      log.rateLimited.push({ at: new Date().toISOString(), url: url.replace(/^https:\/\/[^/]+/, ''),
                             headers, body: buf.toString('utf8').slice(0, 300) });
      console.error(`${phase}: 429 at request ${log.requests} `
        + `(${Math.round((last - t0phase) / 1000)} s in): ${JSON.stringify(headers)} `
        + `${buf.toString('utf8').slice(0, 200)}`);
      // SUSTAINED: three in a row, or six in the phase. The phase stops there; the run is
      // not a load test.
      if (consecutive429 >= 3 || log.rateLimited.length >= 6) {
        log.stoppedOnSustained429 = true;
        throw new Error(`${phase}: sustained 429s (${consecutive429} in a row, `
          + `${log.rateLimited.length} in the phase); stopping`);
      }
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 60_000);
    }
  };
  const summary = () => {
    const l = [...log.latencyMs].sort((a, b) => a - b);
    const wallMs = log.startedAt ? Date.parse(log.endedAt) - Date.parse(log.startedAt) : 0;
    return { ...log, latencyMs: undefined,
             latency: l.length ? { p50: l[Math.floor(l.length / 2)], p90: l[Math.floor(l.length * 0.9)],
                                   max: l.at(-1) } : null,
             wallSeconds: Math.round(wallMs / 100) / 10,
             requestsPerMinute: wallMs > 0 ? Math.round((log.requests / wallMs) * 600000) / 10 : null };
  };
  return { fetchImpl: f, summary };
}

const header = async (base, h, opts) => {
  const b = await restGet(base, `/blocks/by_height/${h}?with_transactions=false`, opts);
  return { height: Number(b.block_height), timestampUs: Number(b.block_timestamp),
           firstVersion: b.first_version, lastVersion: b.last_version, hash: b.block_hash };
};

async function select(gapMs) {
  const m = meteredFetch(gapMs, 'select');
  const opts = { fetchImpl: m.fetchImpl, retries: 0 };
  const info = await ledgerInfo(ARCHIVE, opts);
  const head = await header(ARCHIVE, info.blockHeight, opts);
  const first = await header(ARCHIVE, 1, opts);
  const targets = targetTimesUs(first.timestampUs, head.timestampUs);
  const windows = [];
  let lo = first;
  for (const t of targets) {
    const { block, predecessor, reads } = await firstBlockAtOrAfter(
      (h) => header(ARCHIVE, h, opts), lo, head, t.targetUs);
    if (!bracketsTarget(predecessor, block, t.targetUs)) throw new Error(`${t.name}: no bracket`);
    windows.push({ name: t.name, targetUs: t.targetUs, target: new Date(t.targetUs / 1000).toISOString(),
                   window: windowFrom(block.height), start: block, predecessor, searchReads: reads });
    lo = block;
  }
  return {
    head: { blockHeight: head.height, timestampUs: head.timestampUs, ledgerVersion: info.ledgerVersion,
            at: new Date(head.timestampUs / 1000).toISOString() },
    genesis: { blockHeight: 1, timestampUs: first.timestampUs, at: new Date(first.timestampUs / 1000).toISOString() },
    windows, requests: m.summary(),
  };
}

async function count(windows, gapMs) {
  const m = meteredFetch(gapMs, 'count');
  const opts = { fetchImpl: m.fetchImpl, retries: 0 };
  const out = [];
  const users = new Map();
  for (const w of windows) {
    const blocks = [];
    for (let h = w.window[0]; h <= w.window[1]; h++) blocks.push(await blockWithTransactions(ARCHIVE, h, opts));
    const census = windowCensus(blocks);
    const user = blocks.flatMap((b) => b.transactions.filter((tx) => transactionClass(tx) === 'user'));
    // The producer's own predicate, which decides what becomes a row, must agree.
    const producerUser = blocks.reduce((n, b) => n + b.transactions.filter(isUserTransaction).length, 0);
    if (producerUser !== census.user) throw new Error(`window ${w.window}: classes disagree`);
    users.set(w.name, user.map((tx) => ({ version: tx.version, module: entryModuleOf(tx) })));
    out.push({ name: w.name, window: w.window,
               timeRange: [new Date(Number(blocks[0].block_timestamp) / 1000).toISOString(),
                           new Date(Number(blocks.at(-1).block_timestamp) / 1000).toISOString()],
               ...census });
  }
  return { windows: out, users, requests: m.summary() };
}

/** The capture's per-transaction fetches over one window, before any state read. */
async function rate(name, users, gapMs) {
  const m = meteredFetch(gapMs, 'rate');
  const asked = { transaction: 0, auxiliaryInfo: 0, entryModule: 0 };
  const answered = {};
  let error = null;
  try {
    for (const { version, module } of users) {
      const v = BigInt(version);
      const paths = [[`/v1/transactions?start=${v}&limit=1`, 'transaction'],
                     [`/v1/transactions/auxiliary_info?start_version=${v}&limit=1`, 'auxiliaryInfo']];
      if (module) {
        const [addr, mod] = module.split('::');
        paths.push([`/v1/accounts/${addr}/module/${mod}?ledger_version=${v - 1n}`, 'entryModule']);
      }
      for (const [p, kind] of paths) {
        const res = await m.fetchImpl(`${ARCHIVE}${p}`, { headers: { accept: BCS } });
        asked[kind]++;
        answered[`${kind} ${res.status}`] = (answered[`${kind} ${res.status}`] ?? 0) + 1;
      }
    }
  } catch (e) { error = e.message; }
  return { window: name, userTransactions: users.length, asked, answered, error, requests: m.summary() };
}

/** The committed capture's every request, asked of the archive and compared by body. */
async function replayReads(gapMs) {
  const m = meteredFetch(gapMs, 'replay-reads');
  const all = readdirSync(join(TRANSCRIPT, 'calls')).sort()
    .map((f) => JSON.parse(readFileSync(join(TRANSCRIPT, 'calls', f), 'utf8')));
  // `GET /v1` asks about the tip, so its committed answer is not one the archive can repeat.
  const calls = all.filter((c) => !c.tipDependent);
  const kindOf = (p) => (p.startsWith('/v1/experimental/state_values/raw') ? 'stateValue'
    : /\/module\//.test(p) ? 'module' : /\/resource\//.test(p) ? 'resource'
    : p.startsWith('/v1/transactions/auxiliary_info') ? 'auxiliaryInfo'
    : p.startsWith('/v1/transactions') ? 'transaction' : p.startsWith('/v1/blocks') ? 'block'
    : p.startsWith('/v1/accounts/') ? 'account' : 'other');
  const tally = {};
  const mismatches = [];
  let error = null;
  let controlCall = null;
  try {
    for (const c of calls) {
      const { method, path, accept, body } = c.request;
      const init = { method, headers: { ...(accept ? { accept } : {}),
                                        ...(body ? { 'content-type': 'application/json' } : {}) },
                     ...(body ? { body: Buffer.from(body, 'base64') } : {}) };
      const res = await m.fetchImpl(`${ARCHIVE}${path}`, init);
      const buf = Buffer.from(await res.arrayBuffer());
      const sha = createHash('sha256').update(buf).digest('hex');
      const kind = kindOf(path);
      const t = (tally[kind] ??= { asked: 0, sameStatusAndBody: 0, differs: 0 });
      t.asked++;
      if (res.status === c.status && sha === c.body) t.sameStatusAndBody++;
      else {
        t.differs++;
        if (mismatches.length < 20) {
          mismatches.push({ path, committedStatus: c.status, archiveStatus: res.status,
                            committedBodySha256: c.body, archiveBodySha256: sha,
                            sizes: [decodeBody(readFileSync(join(TRANSCRIPT, 'bodies', c.body), 'utf8')).length,
                                    buf.length] });
        }
      }
      if (!controlCall && kind === 'stateValue' && res.status === 200) controlCall = c;
    }
  } catch (e) { error = e.message; }
  // THE CONTROL: the same read of the public fullnode, which pruned these versions.
  let control = null;
  if (controlCall) {
    const { method, path, accept, body } = controlCall.request;
    await sleep(gapMs);
    const res = await fetch(`${PUBLIC}${path}`, { method, headers: { accept, 'content-type': 'application/json' },
                                                   body: Buffer.from(body, 'base64') });
    const text = await res.text();
    let code = null;
    try { code = JSON.parse(text).error_code ?? null; } catch { /* BCS or not JSON */ }
    control = { endpoint: PUBLIC, path, status: res.status, errorCode: code,
                refusedAsPruned: res.status === 410 && code === 'version_pruned' };
  }
  const total = Object.values(tally).reduce((a, t) => ({ asked: a.asked + t.asked,
    same: a.same + t.sameStatusAndBody, differs: a.differs + t.differs }), { asked: 0, same: 0, differs: 0 });
  return { transcript: 'fixtures/chain-inputs/aptos-mainnet/1158421321-1158421323',
           committedCalls: all.length, askedExcludingTipDependent: calls.length,
           byKind: tally, total, mismatches, control, error, requests: m.summary() };
}

/**
 * What the phases' ledgers say about the anonymous limit, derived from them and from the
 * committed transcript, never typed: the limit the 429 body states, whether any header
 * announced it, the throughput each phase sustained under it (successful requests over the
 * phase's wall time, 429 waits included), the capture's requests per user transaction (the
 * transcript's distinct calls over the transactions it replayed), and what that makes a
 * capture of every user transaction in the five windows at the slower sustained rate.
 */
export function rateLimitSummary(doc, transcriptCalls) {
  const phases = [doc.requests?.select, doc.requests?.count, doc.rateLimit?.requests,
                  doc.replayReads?.requests].filter(Boolean);
  const bodies = phases.flatMap((p) => p.rateLimited.map((r) => r.body));
  const limitStated = bodies.map((b) => /Limit: ([^.]+)\./.exec(b)?.[1]).find(Boolean) ?? null;
  const sustained = Object.fromEntries(phases.map((p) => {
    const ok = p.requests - (p.byStatus['429'] ?? 0);
    return [p.phase, { succeeded: ok, rateLimited: p.byStatus['429'] ?? 0, wallSeconds: p.wallSeconds,
                       succeededPerMinute: p.wallSeconds > 0 ? Math.round((ok / p.wallSeconds) * 600) / 10 : null }];
  }));
  const replayed = transcriptCalls.filter((c) => /^\/v1\/transactions\?start=/.test(c.request.path)).length;
  const perUserTx = replayed > 0 ? Math.round((transcriptCalls.length / replayed) * 10) / 10 : null;
  const users = doc.totals?.user ?? null;
  const slowest = Math.min(...['rate', 'replay-reads'].map((k) => sustained[k]?.succeededPerMinute)
    .filter((x) => typeof x === 'number'));
  const fetches = perUserTx !== null && users !== null ? Math.round(perUserTx * users) : null;
  return {
    limitStated,
    announcedByHeaders: phases.some((p) => Object.keys(p.rateHeadersSeen ?? {}).length > 0),
    retryAfterSent: phases.some((p) => p.rateLimited.some((r) => 'retry-after' in (r.headers ?? {}))),
    sustained,
    capturePerUserTransaction: { requests: perUserTx, fromTranscriptCalls: transcriptCalls.length,
                                 userTransactionsReplayed: replayed },
    fiveWindowCapture: { userTransactions: users, requests: fetches,
                         atSucceededPerMinute: Number.isFinite(slowest) ? slowest : null,
                         hours: fetches !== null && Number.isFinite(slowest)
                           ? Math.round((fetches / slowest / 60) * 10) / 10 : null },
  };
}

/**
 * Run the phases in order, WRITING THE FILE AFTER EACH ONE. With `--resume` a phase whose
 * result the file already holds is not run again: the windows are pinned against the head
 * read by the first SELECT, so re-selecting later would choose different windows, and a
 * phase stopped by the endpoint's rate limit is finished by a later run, not by waiting.
 * A phase that stopped is recorded with its error and re-run on `--resume`.
 */
async function main(argv) {
  const flag = (n, d) => { const i = argv.indexOf(`--${n}`); return i === -1 ? d : argv[i + 1]; };
  const out = resolve(flag('out', join(HERE, 'measurements', 'aptos-yield-windows.json')));
  const gapMs = Number(flag('gap-ms', '300'));
  if (!(gapMs >= 300)) throw new Error('--gap-ms must be at least 300');
  const only = flag('phases', 'select,count,rate,replay').split(',');
  const doc = argv.includes('--resume') && existsSync(out)
    ? JSON.parse(readFileSync(out, 'utf8'))
    : {
      format: MEASUREMENT_FORMAT,
      chain: 'aptos-mainnet',
      endpoint: `${ARCHIVE}/v1`,
      rule: {
        module: 'tools/chain/lib/aptos-windows.mjs',
        fractions: FRACTIONS, recentAgeSeconds: RECENT_AGE_SECONDS, blocksPerWindow: BLOCKS_PER_WINDOW,
        statement: 'T0 = block 1\'s timestamp, T_H = the archive head\'s; targets T0 + f(T_H - T0) '
          + 'for each fraction and T_H - 1 day; each window starts at the first block whose '
          + 'timestamp is at or after its target and runs for blocksPerWindow blocks',
      },
      phasesMeasuredAt: {},
      requests: {},
    };
  if (doc.format !== MEASUREMENT_FORMAT) throw new Error(`${out} is not ${MEASUREMENT_FORMAT}`);
  const save = (phase) => {
    doc.phasesMeasuredAt[phase] = new Date().toISOString();
    writeFileSync(out, `${JSON.stringify(doc, null, 1)}\n`);
    console.error(`${phase}: wrote ${out}`);
  };

  if (only.includes('select') && !doc.windows) {
    const sel = await select(gapMs);
    Object.assign(doc, { head: sel.head, genesis: sel.genesis, windows: sel.windows });
    doc.requests.select = sel.requests;
    save('select');
  }
  console.error(`windows: ${doc.windows.map((w) => `${w.name} ${w.window.join('-')} (${w.target})`).join('; ')}`);

  if (only.includes('count') && !doc.windows[0].census) {
    const cnt = await count(doc.windows, gapMs);
    doc.windows.forEach((w, i) => {
      w.census = cnt.windows[i];
      // The user transactions, by version with their entry module: what a capture of the
      // window attempts, kept so a later phase or step needs no second enumeration.
      w.userTransactions = cnt.users.get(w.name).map((u) => [String(u.version), u.module]);
    });
    doc.totals = ['transactions', 'user', 'system', 'other'].reduce(
      (a, k) => ({ ...a, [k]: cnt.windows.reduce((n, w) => n + w[k], 0) }), {});
    doc.requests.count = cnt.requests;
    save('count');
  }
  for (const w of doc.windows) {
    const c = w.census;
    console.error(`${w.name} ${w.window.join('-')}: ${c.transactions} txs, ${c.user} user, `
      + `${c.system} system, ${c.other} other, ${c.distinctEntryModules} entry modules`);
  }

  if (only.includes('rate') && (!doc.rateLimit || doc.rateLimit.error)) {
    const biggest = [...doc.windows].sort((a, b) => b.census.user - a.census.user
      || a.window[0] - b.window[0])[0];
    const users = biggest.userTransactions.map(([version, module]) => ({ version, module }));
    doc.rateLimit = await rate(biggest.name, users, Math.max(gapMs, 600));
    save('rate');
    console.error(`rate: ${JSON.stringify(doc.rateLimit.requests.byStatus)} in `
      + `${doc.rateLimit.requests.wallSeconds}s${doc.rateLimit.error ? `; ${doc.rateLimit.error}` : ''}`);
  }
  if (only.includes('replay') && (!doc.replayReads || doc.replayReads.error)) {
    doc.replayReads = await replayReads(gapMs);
    save('replay');
    console.error(`replay reads: ${JSON.stringify(doc.replayReads.total)}; control `
      + `${JSON.stringify(doc.replayReads.control)}${doc.replayReads.error ? `; ${doc.replayReads.error}` : ''}`);
  }
  const transcriptCalls = readdirSync(join(TRANSCRIPT, 'calls'))
    .map((f) => JSON.parse(readFileSync(join(TRANSCRIPT, 'calls', f), 'utf8')));
  doc.rateLimitSummary = rateLimitSummary(doc, transcriptCalls);
  save('summary');
  console.error(`summary: ${JSON.stringify(doc.rateLimitSummary)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`aptos-yield-windows.mjs: ${e.stack ?? e.message}`);
    process.exit(1);
  });
}
