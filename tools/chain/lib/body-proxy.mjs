// body-proxy.mjs — the seam that makes a SETTLED, HISTORIC transaction replayable.
//
// ── THE ONE THING THAT WAS MISSING ─────────────────────────────────────────────────────
//
// Everything a replay needs from a historic Aztec transaction is served for the whole chain
// except one input, and that one input is not served by the node at all:
//
//   header / effects            `getTxEffect`, `getBlockData` — archival, prune never
//   pre-state witnesses         `getPublicDataWitness`, `getNullifierMembershipWitness` at
//                               the SETTLING BLOCK'S PARENT. The testnet node reports
//                               `oldestHistoricBlockNumber: 1`, so it keeps world-state
//                               history for the entire chain rather than the ~64 checkpoints
//                               the default config implies.
//   contract instance / class   `getContract`, `getContractClass` — world state
//   ── the transaction BODY ──   `getTxByHash`, WHICH IS A MEMPOOL QUERY.
//
// `AztecNodeService.getTxByHash` serves only from the active tx pool and the pool deletes a
// mined transaction when its block is FINALIZED. So the body — the one thing
// `AvmTxHint.fromTx` consumes — is gone about an hour after the transaction lands, while
// everything else about it stays visible forever. That is the whole reason 18,508 of this
// chain's 20,770 transactions were recorded `pruned` by the backfill: not "we could not get
// the state", just "we could not get the body".
//
// `backfill-bodies.mjs` already proved the bodies are retrievable from Aztec's own keyless
// `TxFileStore` — one content-addressed `.bin` per hash, self-verifying because
// `Tx.toBuffer()` serialises `txHash` first. What did not exist was a way to hand one to the
// replay driver. The driver takes `--tx` and calls `getTxByHash`; there is no `--body` flag.
//
// ── WHY A PROXY AND NOT A `--body` FLAG ────────────────────────────────────────────────
//
// A `--body` flag would have to be added to `aztec-avm-runtime`, which is a different
// repository on a different release cadence, and `blocktracer`'s established relationship
// with it is "point `--runtime` at a checkout and drive its CLI" — every chain tool here
// does exactly that and none of them patches it. A proxy keeps that relationship: the driver
// is run UNMODIFIED, told `--url http://127.0.0.1:<port>`, and answers `getTxByHash` from the
// file store while everything else is forwarded to the real endpoint.
//
// It also buys three things a flag could not:
//
//   * ONE CHOKE POINT FOR THE RATE LIMIT. `aztec-testnet.drpc.org` is measured at 12 req/s
//     sustained before it starts refusing, and it answers a throttled request with
//     `retry-after: 2465` — forty-one minutes — across every dRPC host at once. A replay
//     makes ~30 node calls, so a range of 200 transactions is ~6,000 requests that MUST be
//     paced. Pacing inside the driver would need a driver change; pacing here needs none,
//     and it paces every call the driver makes whether or not this file knows about it.
//   * DEDUPLICATION ACROSS TRANSACTIONS. `getNodeInfo`, `getContract`, `getContractClass`
//     and `getBlockData` are asked again for every transaction in a range and the answers are
//     immutable at a historic height. Measured over the sample ranges, caching them removes
//     roughly a third of the requests, which is a third less of the only budget that matters.
//   * A THROTTLE CANNOT BECOME A REFUSAL. If the endpoint starts refusing, the proxy stops
//     and says so, and the caller abandons the range. Without that, every transaction after
//     the limit would record `runtime-refused` — our vocabulary asserting a property of the
//     transaction when the truth is a property of the run. That is the exact failure
//     `backfill-bodies.mjs` keeps `unavailable` apart from `absent` for.
//
// ── WHAT IT REFUSES TO DO ──────────────────────────────────────────────────────────────
//
// It never manufactures a body. A key the store does not hold is answered `null`, which is
// what a node with a pruned body answers, so `fetchSettledTx` raises its own
// `SettledTransactionNotFound` and the row lands on `body-unavailable` — a member of the
// closed set whose stated condition already covers this case in so many words ("the node no
// longer serves the transaction's body AND the file store cannot supply it either"). A 200
// whose leading 32 bytes are not the requested key is a MISS wearing a success and is
// answered `null` as well, counted separately as `mismatched`, because `classify` in
// `backfill-bodies.mjs` is the one implementation of that rule and this file calls it rather
// than restating it.

import { createServer } from 'node:http';
import { WITNESS_METHODS, prunedAnswer, headersAgree, verifyWitness, loadProofKit, absenceProofRequest,
         askedBlock } from './state-proof.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { classify, bareHash, bodyUrl } from '../backfill-bodies.mjs';

/** The wire spelling. Upstream's client is built with `namespaceMethods: 'aztec'`. */
export const TX_BY_HASH = 'aztec_getTxByHash';

/** Methods whose answer at a HISTORIC height cannot change, so one answer serves a range.
 *
 *  `aztec_getBlockNumber` is deliberately absent: the tip moves, and a cached tip would be a
 *  fact about when the proxy started rather than about the chain. Nothing in the `--tx` path
 *  calls it, and if something starts to, it must get the real answer.
 *
 *  The witness reads ARE cacheable by (method, params) — a witness at a named block is a
 *  fixed value — and they are the bulk of the traffic within one transaction's hydration
 *  rounds, which re-ask the same slots as the seed grows. */
const CACHEABLE = new Set([
  'aztec_getNodeInfo',
  'aztec_getBlockData',
  'aztec_getContract',
  'aztec_getContractClass',
  'aztec_getTxEffect',
  'aztec_getPublicDataWitness',
  'aztec_getNullifierMembershipWitness',
]);

/** THE INTERIM CROSS-CHECK (Chain-Data-Ingestion §4.9; off unless `crossCheckUrl` is given).
 *
 *  A replay checks what the node answers against nothing outside that node, so a node that
 *  answers falsely but consistently yields a trace that completes and is wrong. Until the
 *  runtime verifies witnesses itself, a second, independent node is asked the same HISTORIC
 *  question and the two answers must be identical: these are the methods whose answer at a
 *  named height cannot legitimately differ between honest nodes. `aztec_getNodeInfo` is NOT
 *  compared, since its version and ENR differ between honest nodes by design. */
export const CROSS_CHECKED = Object.freeze(new Set([
  'aztec_getBlock',
  'aztec_getBlockData',
  'aztec_getContract',
  'aztec_getContractClass',
  'aztec_getTxEffect',
  'aztec_getTxsByHash',
  'aztec_getPublicDataWitness',
  'aztec_getNoteHashMembershipWitness',
  'aztec_getNullifierMembershipWitness',
  'aztec_getLowNullifierMembershipWitness',
  'aztec_getL1ToL2MessageMembershipWitness',
]));

/** AN ALLOW-LIST, NOT A DENY-LIST. While cross-checking, a forwarded method is either compared
 *  (CROSS_CHECKED) or one of these, whose answers legitimately differ between honest nodes and
 *  are not state a replay executes against: node info (checked once at start instead: same
 *  L1 chain, rollup version and rollup address) and the tip number. Any other method is
 *  refused by name, so a runtime that starts asking something new cannot do so unchecked. */
export const CROSS_CHECK_UNCOMPARED = Object.freeze(new Set([
  'aztec_getNodeInfo',
  'aztec_getBlockNumber',
]));

/** One spelling per JSON value: object keys sorted, recursively, so two honest nodes that
 *  serialise the same answer in a different key order compare equal. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Past this, a `Retry-After` is reported rather than slept through — the same cap
 *  `ingest-range.mjs` uses, and for the same reason: this endpoint asks for 2465 seconds and
 *  sleeping that inside a request handler is indistinguishable from a hang. */
const MAX_HONOURED_RETRY_AFTER_MS = 90_000;
const RATE_LIMIT_RE = /too many requests|rate limit|quota/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Load the two upstream classes this file needs, from the RUNTIME's `node_modules`.
 *
 *  BY ABSOLUTE PATH, not by bare specifier. This repository carries no `node_modules` and no
 *  Aztec dependency — `--runtime` is how it reaches one, and `lib/replay.mjs`'s preflight
 *  already imports the runtime's loader exactly this way. A bare `import '@aztec/stdlib'`
 *  would resolve against THIS file's directory and fail, and adding the dependency here would
 *  give the repository a second, independently-versioned copy of a protocol library whose
 *  serialisation must agree byte for byte with the one the driver runs. */
async function loadAztec(runtime) {
  const at = (p) => pathToFileURL(resolve(runtime, 'replay/node_modules', p)).href;
  // `Tx.fromBuffer` reaches `ChonkProof.fromCompressedBytes`, which reaches barretenberg's
  // synchronous singleton. Not initialising it throws `First call
  // BarretenbergSync.initSingleton()` from inside the decode, which reads like a corrupt body
  // and is not one.
  //
  // BOTH SCOPES, v6 FIRST, because the runtime pin moved and this file did not.
  // The v6 rename is a three-way split — protocol packages to `@aztec-labs/*`,
  // cryptography and Noir bindings to `@aztec-foundation/*` — and a v6 runtime
  // carries NO `@aztec/` directory at all. Measured by running the follower
  // against live mainnet with the v6 runtime: the proxy refused to start with
  //
  //   body-store unavailable: Cannot find module
  //   '.../node_modules/@aztec/bb.js/dest/node/index.js'
  //   imported from tools/chain/lib/body-proxy.mjs
  //
  // and its own consequence line — "a body pruned at the node is lost for this
  // run" — is the whole cost: of 21 mainnet transactions seen in that arm, 20
  // were `pruned`, which is exactly the set this store exists to recover.
  //
  // The fallback is kept rather than replaced because `--runtime` may name
  // EITHER pin: `flake.nix` pins a historical v5 runtime for the committed
  // transcripts beside the v6 one the follower uses. `check-chain-compat.mjs`
  // already resolves these same two packages this way; this is that pattern,
  // not a new one.
  const load = async (candidates, what) => {
    let last;
    for (const c of candidates) {
      try { return await import(at(c)); } catch (err) { last = err; }
    }
    throw new Error(`body-proxy: no ${what} in ${runtime}/replay/node_modules — tried `
      + `${candidates.join(', ')}. The runtime pin and this loader disagree about the `
      + `package scope. Last error: ${last?.message ?? last}`);
  };
  const { BarretenbergSync } = await load(
    ['@aztec-foundation/bb.js/dest/node/index.js', '@aztec/bb.js/dest/node/index.js'], 'bb.js');
  await BarretenbergSync.initSingleton();
  const { Tx } = await load(
    ['@aztec-labs/stdlib/dest/tx/index.js', '@aztec/stdlib/dest/tx/index.js'], 'stdlib');
  const { jsonStringify } = await load(
    ['@aztec-labs/foundation/dest/json-rpc/convert.js',
     '@aztec/foundation/dest/json-rpc/convert.js'], 'foundation');
  return { Tx, jsonStringify };
}

/**
 * How many public calls a NODE-SERVED body makes, decided from the body and not from a crash.
 *
 * `inspect` answers this for a body the FILE STORE served, because the proxy decodes those.
 * A body the node still holds never passes through the proxy's decoder: the driver fetches
 * it itself. So a producer that replays node-served bodies had no measurement of the public
 * half, and `follow-chain.mjs` learned "there is none" by reading the driver's TypeError
 * (`looksLikePrivateOnlyCrash`). That label was right on the 2026-12-10 mainnet row
 * 0x24836097… (decoded: `forPublic` undefined, `numberOfPublicCalls()` 0), but it is an
 * inference, and any crash with the same wording on a transaction that DOES have a public
 * half would have been published as private-only.
 *
 * `Tx.schema` is how the driver itself parses this exact `getTxByHash` answer, and
 * `numberOfPublicCalls()` is upstream's guarded accessor, the one `inspect` uses. Loaded once
 * per runtime. The returned function THROWS when the body does not parse; the caller decides
 * what an unparseable body means, which is not "private-only".
 *
 * @param {string} runtime an `aztec-avm-runtime` checkout with `replay/node_modules`
 * @returns {Promise<(json: object) => Promise<number>>}
 */
export async function nodeBodyPublicCalls(runtime) {
  const { Tx } = await loadAztec(runtime);
  return async (json) => (await Tx.schema.parseAsync(json)).numberOfPublicCalls();
}

/**
 * Start the proxy.
 *
 * @param {object} o
 * @param {string} o.upstreamUrl   the real node, e.g. `https://aztec-testnet.drpc.org`
 * @param {string} o.runtime       an `aztec-avm-runtime` checkout with `replay/node_modules`
 * @param {string} o.storeBase     `txCollectionFileStoreUrls[0]` for this network
 * @param {string} o.storeBasePath `aztec-<l1ChainId>-<rollupVersion>-<rollupAddress>`
 * @param {string} [o.bodyDir]     mirror bodies here, and read them from here on a re-run
 * @param {number} [o.rps]         requests per second to the UPSTREAM. 0 disables pacing.
 * @param {number} [o.attempts]    upstream attempts before giving a batch up
 * @param {number} [o.storeAttempts]  BODY STORE attempts before the run is stopped
 * @param {number} [o.storeTimeoutMs] per-attempt timeout on a body fetch
 * @param {string} [o.crossCheckUrl] a SECOND, independent node: every CROSS_CHECKED call is
 *                                 asked of both, and any difference refuses that call and
 *                                 marks the run (`crossCheckMismatched`). Off when empty.
 * @param {() => number} [o.now]   the clock of the pacing, in ms, and
 * @param {(ms: number) => Promise<void>} [o.sleepFn]  how it waits; a test passes its own
 * @param {(m: string) => void} [o.log]
 */
/** How long the proxy keeps an idle keep-alive socket (see the server below). */
export const PROXY_KEEP_ALIVE_MS = 75_000;

export async function startBodyProxy({
  upstreamUrl, runtime, storeBase, storeBasePath, bodyDir = '',
  rps = 6, attempts = 6, storeAttempts = 4, storeTimeoutMs = 30_000, log = () => {},
  crossCheckUrl = '', fetchTimeoutMs = 30_000, now = Date.now, sleepFn = sleep,
}) {
  const { Tx, jsonStringify } = await loadAztec(runtime);
  if (bodyDir) mkdirSync(bodyDir, { recursive: true });

  const minGapMs = rps > 0 ? 1000 / rps : 0;
  let lastCallAt = 0;

  const stats = {
    upstreamBatches: 0, upstreamCalls: 0, upstreamFaults: 0,
    rateLimited: 0, backoffMs: 0, retryAfterMs: 0,
    cacheHits: 0, cacheMisses: 0,
    bodiesServed: 0, bodiesFromDisk: 0, bodyBytes: 0,
    bodyOutcomes: { verified: 0, absent: 0, mismatched: 0, truncated: 0, unavailable: 0 },
    // Set when the endpoint refuses past the honoured wait. THE RUN IS OVER at that point:
    // see the header on why this must not become a per-transaction refusal.
    throttled: false, throttledAt: null, throttledRetryAfterMs: 0,
    // ── THE SAME DISCIPLINE FOR THE BODY STORE, WHICH HAD NONE ──────────────────────────
    //
    // The node path above has pacing, attempts, backoff, a `Retry-After` cap and a
    // run-ending flag. The store path had a bare `await fetch(url)` — no timeout, no
    // retry, no backoff, no `Retry-After`, and its negative answer was cached
    // unconditionally, so ONE 503 filed that key for the rest of the run. The caller
    // then turned `unavailable` into `body-unavailable`, durability PERMANENT, and the
    // run exited 0: an outage on somebody else's single-source host published "this
    // transaction can never be re-executed" onto rows whose bodies it still serves.
    storeAttempts: 0, storeRetries: 0, storeBackoffMs: 0, storeFaults: 0,
    storeRateLimited: 0, storeTimeouts: 0,
    storeThrottled: false, storeThrottledAt: null, storeThrottledRetryAfterMs: 0,
    // The interim cross-check. `mismatched` and `unreachable` end the run, like `throttled`:
    // a node that disagrees with an independent one is not to be trusted for the rest of it,
    // and a second node that cannot be asked leaves the answer unchecked.
    crossCheck: { url: crossCheckUrl || null, batches: 0, calls: 0, compared: 0,
                  mismatches: 0, firstMismatch: null, mismatched: false, unreachable: false,
                  refusedMethods: [],
                  // A SECOND NODE THAT HAS PRUNED THE BLOCK (Chain-Data-Ingestion §4.9 limit 4,
                  // lib/state-proof.mjs): the first node's witness used only when it proves
                  // itself against a header both nodes gave. `proven` such answers, `pruned`
                  // "pruned" answers recognised, `unprovable` answers that carried no proof (their
                  // transaction is deferred, never decided on them), `headers` headers compared.
                  pruned: 0, proven: 0, unprovable: 0, headers: 0 },
  };

  const answers = new Map();      // `${method} ${JSON.stringify(params)}` -> result
  const answeredHow = new Map();  // the same key -> 'compared' | 'proven' (cross-checked answers only)
  // PER REPLAY, by the token in the path it posts to (`<url>/r/<token>`, the caller's txHash):
  // how its state answers were checked, and the ones that could not be proven.
  const byToken = new Map();      // token -> { compared, proven, unprovable: [{method, params, why}] }
  const tokenStats = (tok) => {
    if (!byToken.has(tok)) byToken.set(tok, { compared: 0, proven: 0, unprovable: [] });
    return byToken.get(tok);
  };
  let kitPromise = null;          // the runtime's proof classes, loaded on the first "pruned"
  const headerAt = new Map();     // block -> Promise<{ header } | { contradiction|unreachable: why }>
  async function commonHeader(block) {
    if (!headerAt.has(block)) {
      headerAt.set(block, (async () => {
        const rq = [{ jsonrpc: '2.0', id: 1, method: 'aztec_getBlock', params: [block] }];
        const [p, c] = [await postUpstream(rq), await postUpstream(rq, crossCheckUrl)];
        const one = (g) => (g.throttled || g.transport || g.exhausted ? null
          : (Array.isArray(g.response) ? g.response[0] : g.response));
        const [a, b] = [one(p), one(c)];
        if (!a?.result?.header || !b?.result?.header) {
          return { unreachable: `the header of block ${block} could not be had from both nodes` };
        }
        stats.crossCheck.headers++;
        // THE HEADER OF THE BLOCK ASKED, by its own number, before it is compared.
        if (Number(a.result.header?.globalVariables?.blockNumber) !== block) {
          return { contradiction: `the first node's header for block ${block} names block ${a.result.header?.globalVariables?.blockNumber}` };
        }
        return headersAgree(a.result.header, b.result.header, canonicalJson)
          ? { header: a.result.header }
          : { contradiction: `the two nodes gave different headers for block ${block}` };
      })());
    }
    return headerAt.get(block);
  }

  // THE SECOND NODE IS ON THE SAME NETWORK, checked before anything is served: the same L1
  // chain, rollup version and rollup address. A second node on another network would agree on
  // nothing and stop every run; one on a forked deployment could agree on the wrong chain.
  const bodies = new Map();       // bare hash -> { outcome, json|null }
  const inflight = new Map();     // bare hash -> Promise, so one hash is fetched once

  // ── the body half ────────────────────────────────────────────────────────────────────

  async function fetchBodyBytes(hash) {
    const cached = bodyDir ? join(bodyDir, `0x${bareHash(hash)}.bin`) : '';
    if (cached && existsSync(cached)) {
      const bytes = readFileSync(cached);
      // RE-VERIFIED ON READ, not trusted because we wrote it. A mirror is a corpus like any
      // other and the leading-32-bytes rule is the only reason a single untrusted source is
      // usable at all; skipping it for the local copy would relax exactly the guarantee.
      const c = classify(hash, 200, bytes);
      stats.bodiesFromDisk++;
      return { ...c, bytes: c.outcome === 'verified' ? bytes : null };
    }
    const url = bodyUrl(storeBase, storeBasePath, hash);
    // ── ASKED PROPERLY, AND A 404 IS ASKED ONLY ONCE ──────────────────────────────────
    //
    // `classify` decides WHAT an answer was; the loop below decides whether the store
    // has answered at all. The two are different questions and only the second is worth
    // retrying: a 404 is an answer (the store does not hold the key) and re-asking it is
    // a wasted request against a single-source host, while a 503, a 429, a TLS error or
    // a hang is the store declining to answer and is the one case where asking again is
    // the whole remedy.
    //
    // `AbortSignal.timeout` is the part that was most missing: with no timeout at all, a
    // store that accepted the connection and then stalled hung the proxy's request
    // handler — and the handler is what the replay driver is blocked on, so the whole
    // range stops with no diagnosis. The node path's own comment says a wait long enough
    // to look like a hang must be reported rather than slept through; this is that rule
    // applied to the other half of the seam.
    let status = 0;
    let bytes = null;
    let timedOut = false;
    let lastTransport = '';
    for (let attempt = 0; attempt < storeAttempts; attempt++) {
      stats.storeAttempts++;
      status = 0;
      bytes = null;
      timedOut = false;
      let retryAfterMs = 0;
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(storeTimeoutMs), redirect: 'error' });
        status = r.status;
        if (status === 200) bytes = Buffer.from(await r.arrayBuffer());
        if (status === 429 || status === 503) {
          const ra = Number(r.headers.get('retry-after'));
          if (Number.isFinite(ra) && ra > 0) retryAfterMs = ra * 1000;
        }
      } catch (e) {
        status = 0;
        timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
        if (timedOut) stats.storeTimeouts++;
        lastTransport = `${e?.name ?? 'Error'}: ${String(e?.message ?? e).split('\n')[0]}`;
      }
      // An ANSWER — 200 or 404 — ends the asking, whatever `classify` then makes of it.
      if (status === 200 || status === 404) break;
      if (status === 429) stats.storeRateLimited++;
      else stats.storeFaults++;
      // `Retry-After` IS HONOURED, UP TO THE SAME CAP THE NODE PATH USES, and past it the
      // run is over rather than asleep. A store that asks for forty-one minutes inside a
      // request handler is indistinguishable from a hang, and the caller has to be able
      // to stop the range instead of recording an outage against every remaining row.
      if (retryAfterMs > MAX_HONOURED_RETRY_AFTER_MS) {
        stats.storeThrottled = true;
        stats.storeThrottledAt = new Date().toISOString();
        stats.storeThrottledRetryAfterMs = retryAfterMs;
        log(`body store asked for ${Math.round(retryAfterMs / 1000)}s — stopping`);
        break;
      }
      if (attempt === storeAttempts - 1) {
        // Out of attempts while the store was refusing to answer. The run ends for the
        // same reason the node path's does: every remaining key would meet the same host.
        stats.storeThrottled = true;
        stats.storeThrottledAt = new Date().toISOString();
        log(`body store did not answer in ${storeAttempts} attempt(s) — stopping`);
        break;
      }
      const backoff = retryAfterMs > 0
        ? retryAfterMs
        : Math.min(30_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
      stats.storeRetries++;
      stats.storeBackoffMs += backoff;
      await sleep(backoff);
    }
    const c = timedOut && status === 0
      // `classify(…, 0, null)` says "could not be reached", which is right and says
      // nothing about WHY. A timeout is worth naming: it is the failure a mirror fixes
      // and the one an operator can act on by raising `--store-timeout`.
      ? { outcome: 'unavailable',
          reason: `The file store did not answer within ${storeTimeoutMs} ms for this key `
            + `(${storeAttempts} attempt(s); last: ${lastTransport}). Nothing is known `
            + `about whether it holds the body. This is a fact about the run, not about `
            + `the corpus.` }
      : classify(hash, status, bytes);
    if (c.outcome === 'verified') {
      stats.bodyBytes += bytes.length;
      if (cached) writeFileSync(cached, bytes);
      return { ...c, bytes };
    }
    return { ...c, bytes: null };
  }

  /** The wire value for `getTxByHash`, or `null`. Decoded and re-encoded ONCE per hash. */
  async function bodyAnswer(hash) {
    const key = bareHash(hash);
    if (bodies.has(key)) return bodies.get(key);
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      const got = await fetchBodyBytes(hash);
      stats.bodyOutcomes[got.outcome] = (stats.bodyOutcomes[got.outcome] ?? 0) + 1;
      let entry = { outcome: got.outcome, reason: got.reason, json: null };
      if (got.bytes) {
        // THE DECODE IS ITS OWN FAILURE MODE AND IT IS NOT A MISSING BODY. A payload whose
        // first 32 bytes are the key and whose remainder this protocol version cannot parse
        // is a real thing — a body written by a different serialisation — and answering
        // `null` for it would file it as `body-unavailable`, which is false. It is counted as
        // `truncated`, the store outcome that already means "a 200 that is not a body".
        try {
          const tx = Tx.fromBuffer(got.bytes);
          entry = {
            outcome: 'verified',
            reason: got.reason,
            // HOW MANY PUBLIC CALLS THIS TRANSACTION MAKES, measured here because this is
            // where the body is already decoded and nowhere else in the pipeline has one.
            //
            // A transaction with zero has no public execution at all — its private half ran
            // in a wallet and only its effects were published — and there is nothing to
            // replay. Without this the driver is spawned anyway and CRASHES on it:
            // upstream's `getPublicCallRequestsWithCalldata()` reads
            // `data.forPublic.nonRevertibleAccumulatedData` and `forPublic` is `undefined`,
            // so the pipeline learns "there was no public half" by interpreting a
            // `TypeError`. That is not a measurement, and `decideOutcome` correctly files an
            // unrecognised crash as a repairable runtime refusal — a false claim about a
            // permanent property of the chain.
            //
            // `numberOfPublicCalls()` is upstream's own accessor and it is the guarded one:
            // `numberOfPublicCallRequests()` tests `forPublic` before every read, which is
            // exactly what the crashing accessor does not do. So this asks upstream rather
            // than restating a rule about a field, and it costs one method call on an object
            // this function had already built.
            publicCalls: tx.numberOfPublicCalls(),
            // `withoutProof()` — AND IT IS WHAT THE NODE ITSELF SERVES, not a convenience.
            //
            // The file store keeps the transaction as it was submitted, chonk proof and all.
            // A node does not: EVERY `getTxByHash` answer captured from a live Aztec node in
            // this campaign carries `chonkProof: "AAAAAA=="` — the four-zero-byte empty
            // sentinel `ChonkProof.fromBuffer` short-circuits on — across all four committed
            // fixtures. So serving the proof would make this proxy's answer a DIFFERENT shape
            // from the one the driver has ever been given, and it breaks it outright: the
            // driver parses the reply with `Tx.schema`, whose `ChonkProof` branch reaches
            // `fromCompressedBytes` -> `BarretenbergSync.getSingleton()`, and the driver never
            // initialises that singleton. Measured: the first historic replay attempted
            // through this seam died with "First call BarretenbergSync.initSingleton()" while
            // decoding a body the store had served correctly.
            //
            // NOTHING IS LOST BY DROPPING IT. `Tx.computeTxHash` is over `data` alone, and
            // `Tx.schema` re-derives the hash through `Tx.create`, so the transaction the
            // driver receives still hashes to the key that was requested — which is asserted,
            // not assumed, by `bodySelftest`. The replay consumes `data` and
            // `publicFunctionCalldata`; `AvmTxHint.fromTx` never reads the proof. And this
            // pipeline does not verify proofs: it re-executes a settled transaction and
            // compares the effects it produces against the ones the chain published, which is
            // a stronger check than the proof would give it and is the only one it claims.
            json: JSON.parse(jsonStringify(tx.withoutProof())),
          };
          stats.bodiesServed++;
        } catch (e) {
          stats.bodyOutcomes.verified--;
          stats.bodyOutcomes.truncated++;
          entry = {
            outcome: 'truncated',
            reason: `The store returned ${got.bytes.length} bytes whose leading 32 are the key `
              + `that was requested, and Tx.fromBuffer could not decode the rest: `
              + `${e?.constructor?.name ?? 'Error'}: ${String(e?.message ?? e).split('\n')[0]}`,
            json: null,
          };
        }
      }
      // ── `unavailable` IS NOT CACHED, AND EVERY OTHER ANSWER IS ──────────────────────
      //
      // This cached unconditionally, so ONE outage answer stuck to a key for the rest of
      // the run — and the driver asks `getTxByHash` more than once per transaction, so a
      // single 503 during hydration decided the row. `verified`, `absent`, `mismatched`
      // and `truncated` are all statements about the CORPUS and are stable, so caching
      // them is the deduplication this proxy exists for. `unavailable` is a statement
      // about the RUN, and caching a statement about the run makes it permanent — which
      // is the same fold, one layer down, that the caller's `body-unavailable` routing
      // was making.
      //
      // It is bounded rather than unbounded: `storeThrottled` ends the range, so the
      // number of re-asks is at most the attempts spent before the flag is set.
      if (entry.outcome !== 'unavailable') bodies.set(key, entry);
      inflight.delete(key);
      return entry;
    })();
    inflight.set(key, p);
    return p;
  }

  // ── the forwarding half ──────────────────────────────────────────────────────────────

  /** POST a batch upstream, paced, with the throttle discipline. Returns the parsed array
   *  and the response headers, or `{ throttled: true }`. */
  const pace = new Map();          // target url -> last reserved slot
  async function postUpstream(requests, target = upstreamUrl) {
    // THE SLOT IS RESERVED BEFORE THE WAIT, NOT AFTER IT. Read-wait-then-write let every
    // caller arriving during one wait compute the same slot and fire together, so N
    // concurrent replays (`ingest-range.mjs --redecide --concurrency N`) sent N batches per
    // gap instead of one. Reserving synchronously makes the pace a property of the proxy,
    // whatever the number of clients behind it.
    if (minGapMs > 0) {
      const slot = Math.max(now(), (target === upstreamUrl ? lastCallAt : (pace.get(target) ?? 0)) + minGapMs);
      if (target === upstreamUrl) lastCallAt = slot; else pace.set(target, slot);
      const wait = slot - now();
      if (wait > 0) await sleepFn(wait);
    }
    if (target === upstreamUrl) {
      stats.upstreamBatches++;
      stats.upstreamCalls += requests.length;
    } else {
      stats.crossCheck.batches++;
      stats.crossCheck.calls += requests.length;
    }
    let sawThrottle = false;
    for (let attempt = 0; attempt < attempts; attempt++) {
      let limited = false;
      let retryAfterMs = 0;
      try {
        const r = await fetch(target, {
          signal: AbortSignal.timeout(fetchTimeoutMs),
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(requests),
        });
        if (r.status === 429) {
          limited = true;
          const ra = Number(r.headers.get('retry-after'));
          if (Number.isFinite(ra) && ra > 0) retryAfterMs = ra * 1000;
        } else if (!r.ok) {
          stats.upstreamFaults++;
          await sleep(250 * (attempt + 1));
          continue;
        } else {
          const text = await r.text();
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            stats.upstreamFaults++;
            await sleep(250 * (attempt + 1));
            continue;
          }
          // The endpoint also delivers its limit inside a 200, as a JSON-RPC error.
          const errs = (Array.isArray(parsed) ? parsed : [parsed])
            .map((x) => x?.error?.message).filter(Boolean);
          if (errs.some((m) => RATE_LIMIT_RE.test(m))) {
            limited = true;
          } else {
            return { response: parsed, headers: r.headers };
          }
        }
      } catch {
        stats.upstreamFaults++;
        if (attempt === attempts - 1) return { transport: true };
        await sleep(250 * (attempt + 1));
        continue;
      }
      if (limited) {
        stats.rateLimited++;
        sawThrottle = true;
        if (retryAfterMs > MAX_HONOURED_RETRY_AFTER_MS) {
          // Only the PRIMARY node's throttle is `stats.throttled`; the cross-check node's
          // is reported by the caller as `crossCheck.unreachable`.
          if (target === upstreamUrl) {
            stats.retryAfterMs = Math.max(stats.retryAfterMs, retryAfterMs);
            stats.throttled = true;
            stats.throttledAt = new Date().toISOString();
            stats.throttledRetryAfterMs = retryAfterMs;
          }
          log(`${target === upstreamUrl ? 'endpoint' : 'cross-check node'} asked for ${Math.round(retryAfterMs / 1000)}s — stopping`);
          return { throttled: true };
        }
        const backoff = retryAfterMs > 0
          ? retryAfterMs
          : Math.min(60_000, 1000 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
        stats.backoffMs += backoff;
        await sleep(backoff);
      }
    }
    if (sawThrottle) {
      if (target === upstreamUrl) {
        stats.throttled = true;
        stats.throttledAt = new Date().toISOString();
      }
      log(`${target === upstreamUrl ? 'endpoint' : 'cross-check node'}: out of attempts while rate limited — stopping`);
      return { throttled: true };
    }
    return { exhausted: true };
  }

  // ── the server ───────────────────────────────────────────────────────────────────────

  if (crossCheckUrl) {
    const info = async (target) => {
      const got = await postUpstream([{ jsonrpc: '2.0', id: 1, method: 'aztec_getNodeInfo', params: [] }], target);
      const a = Array.isArray(got.response) ? got.response[0] : got.response;
      return a?.result ?? null;
    };
    const [p, c] = [await info(upstreamUrl), await info(crossCheckUrl)];
    if (!p || !c) {
      throw new Error(`body-proxy: cross-check refused at start: ${!p ? upstreamUrl : crossCheckUrl} did not answer node_getNodeInfo`);
    }
    const id = (x) => [String(x.l1ChainId), String(x.rollupVersion),
      String(x.l1ContractAddresses?.rollupAddress ?? '').toLowerCase()];
    const [ip, ic] = [id(p), id(c)];
    if (ip.join() !== ic.join() || ip.includes('') || ip.includes('undefined')) {
      throw new Error(`body-proxy: cross-check refused at start: the two nodes are not on one network `
        + `(l1ChainId/rollupVersion/rollupAddress ${ip.join('/')} vs ${ic.join('/')})`);
    }
    log(`cross-check: ${crossCheckUrl} is on the same network (l1ChainId ${ip[0]}, rollupVersion ${ip[1]})`);
  }

  const server = createServer((req, res) => {
    const token = /^\/r\/([0-9A-Za-z_-]{1,80})$/.exec(String(req.url ?? ''))?.[1] ?? '';
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null,
          error: { code: -32700, message: 'proxy: body is not JSON' } }));
        return;
      }
      // Upstream's client always batches, so the body is an array. A single object is handled
      // anyway rather than refused: this proxy's contract is "a JSON-RPC endpoint", and a
      // shape assumption that happens to hold today is not a contract.
      const wasArray = Array.isArray(parsed);
      const requests = wasArray ? parsed : [parsed];

      const out = new Array(requests.length);
      const forward = [];
      const forwardAt = [];

      for (const [i, rq] of requests.entries()) {
        const key = `${rq?.method} ${JSON.stringify(rq?.params ?? [])}`;
        if (rq?.method === TX_BY_HASH) {
          const hash = String(rq?.params?.[0] ?? '');
          // eslint-disable-next-line no-await-in-loop
          const entry = await bodyAnswer(hash);
          out[i] = { jsonrpc: '2.0', id: rq.id, result: entry.json };
          continue;
        }
        if (CACHEABLE.has(rq?.method) && answers.has(key)) {
          stats.cacheHits++;
          if (token && answeredHow.has(key) && WITNESS_METHODS.has(rq.method)) tokenStats(token)[answeredHow.get(key)]++;
          out[i] = { jsonrpc: '2.0', id: rq.id, result: answers.get(key) };
          continue;
        }
        if (crossCheckUrl && !CROSS_CHECKED.has(rq?.method) && !CROSS_CHECK_UNCOMPARED.has(rq?.method)) {
          // Not on the allow-list: answering it would be an answer nobody checked.
          stats.crossCheck.unreachable = true;
          stats.crossCheck.refusedMethods.push(String(rq?.method));
          out[i] = { jsonrpc: '2.0', id: rq?.id ?? null, error: { code: -32601,
            message: `proxy: ${rq?.method} is not on the cross-check allow-list, so it is refused while cross-checking` } };
          continue;
        }
        if (crossCheckUrl && forward.some((f) => JSON.stringify(f.id) === JSON.stringify(rq?.id))) {
          // Two requests with one id cannot be told apart in the answers: refuse the later one.
          out[i] = { jsonrpc: '2.0', id: rq?.id ?? null, error: { code: -32600,
            message: 'proxy: duplicate request id in one batch, refused while cross-checking' } };
          stats.crossCheck.unreachable = true;
          continue;
        }
        if (CACHEABLE.has(rq?.method)) stats.cacheMisses++;
        forward.push(rq);
        forwardAt.push(i);
      }

      let headers = null;
      if (forward.length > 0) {
        const got = await postUpstream(forward);
        if (got.throttled || got.transport || got.exhausted) {
          const message = got.throttled
            ? `proxy: the endpoint is rate-limiting this client`
            : 'proxy: the endpoint could not be reached';
          for (const [k, at] of forwardAt.entries()) {
            out[at] = { jsonrpc: '2.0', id: forward[k].id,
                        error: { code: -32000, message } };
          }
        } else {
          headers = got.headers;
          const list = Array.isArray(got.response) ? got.response : [got.response];
          // ANSWERS ARE MATCHED BY REQUEST ID, never by position: a node may legally reorder a
          // batch, and a positional match would compare (or serve) one call's answer as another's.
          const byId = (arr) => {
            const m = new Map();
            for (const a of Array.isArray(arr) ? arr : [arr]) if (a && a.id !== undefined) m.set(JSON.stringify(a.id), a);
            return m;
          };
          const primary = byId(list);
          // THE CROSS-CHECK, when on: the CROSS_CHECKED calls of this batch are asked of the
          // second node too, and an answer is used (and cached) only when both agree.
          const disagrees = new Map();     // k -> refusal message
          const how = new Map();           // k -> 'compared' | 'proven'
          const unprovable = new Set();    // k: no proof, its transaction deferred
          const checkAt = crossCheckUrl
            ? [...forward.keys()].filter((k) => CROSS_CHECKED.has(forward[k].method)) : [];
          if (checkAt.length > 0) {
            const second = await postUpstream(checkAt.map((k) => forward[k]), crossCheckUrl);
            const secondById = second.throttled || second.transport || second.exhausted ? null
              : byId(second.response);
            for (const k of checkAt) {
              const key = JSON.stringify(forward[k].id);
              const a = primary.get(key);
              const b = secondById?.get(key);
              if (!b) {
                stats.crossCheck.unreachable = true;
                disagrees.set(k, `proxy: cross-check node could not be asked for ${forward[k].method}`);
                continue;
              }
              const same = Object.prototype.hasOwnProperty.call(a ?? {}, 'result')
                && Object.prototype.hasOwnProperty.call(b, 'result')
                && canonicalJson(a.result) === canonicalJson(b.result);
              if (same) {
                stats.crossCheck.compared++;
                how.set(k, 'compared');
                continue;
              }
              // THE SECOND NODE HAS PRUNED THIS BLOCK: recognised strictly, and then the first
              // node's answer must prove itself (lib/state-proof.mjs). A contradiction stops the
              // run as a mismatch does; an answer without a proof defers its transaction.
              const pruned = prunedAnswer(forward[k].method, forward[k].params, b);
              if (pruned) {
                stats.crossCheck.pruned++;
                // eslint-disable-next-line no-await-in-loop
                const verdict = await proveFirstAnswer(forward[k], a, pruned.block);
                if (verdict.ok) {
                  stats.crossCheck.proven++;
                  how.set(k, 'proven');
                  if (verdict.result !== undefined) primary.set(key, { ...a, result: verdict.result });
                  continue;
                }
                if (verdict.unreachable) {
                  stats.crossCheck.unreachable = true;
                  disagrees.set(k, `proxy: ${verdict.why}`);
                  continue;
                }
                if (!verdict.contradiction && !token) {
                  // NO REPLAY TO DEFER: a request not on a replay's own path cannot be put to its
                  // transaction, and one that went on would decide a row on a refused answer. So it
                  // stops the run, as an answer that could not be checked does.
                  stats.crossCheck.unreachable = true;
                  stats.crossCheck.unprovable++;
                  disagrees.set(k, `proxy: state unprovable, and the request names no replay: ${verdict.why}`);
                  log(`state UNPROVABLE on a request with no replay path: ${forward[k].method} — stopping`);
                  continue;
                }
                if (!verdict.contradiction) {
                  stats.crossCheck.unprovable++;
                  unprovable.add(k);
                  if (token) tokenStats(token).unprovable.push({ method: forward[k].method, params: forward[k].params ?? [], why: verdict.why });
                  disagrees.set(k, `proxy: state unprovable: ${verdict.why}`);
                  log(`state UNPROVABLE (the second node has pruned block ${pruned.block}): ${forward[k].method} `
                    + `${JSON.stringify(forward[k].params ?? [])}: ${verdict.why}${token ? ` — ${token} is deferred` : ''}`);
                  continue;
                }
                stats.crossCheck.compared++;
                stats.crossCheck.mismatches++;
                stats.crossCheck.mismatched = true;
                stats.crossCheck.firstMismatch ??= {
                  method: forward[k].method, params: forward[k].params ?? [], at: new Date().toISOString(),
                  why: verdict.why,
                };
                disagrees.set(k, `proxy: state proof failed on ${forward[k].method}: ${verdict.why}`);
                log(`state proof FAILED: ${forward[k].method} ${JSON.stringify(forward[k].params ?? [])}: ${verdict.why} — stopping`);
                continue;
              }
              stats.crossCheck.compared++;
              {
                stats.crossCheck.mismatches++;
                stats.crossCheck.mismatched = true;
                stats.crossCheck.firstMismatch ??= {
                  method: forward[k].method, params: forward[k].params ?? [], at: new Date().toISOString(),
                };
                disagrees.set(k, `proxy: cross-check mismatch on ${forward[k].method}: two nodes answered differently`);
                log(`cross-check MISMATCH: ${forward[k].method} ${JSON.stringify(forward[k].params ?? [])}`
                  + ` answered differently by ${upstreamUrl} and ${crossCheckUrl} — stopping`);
              }
            }
          }
          for (const [k, at] of forwardAt.entries()) {
            const answer = disagrees.has(k)
              ? { jsonrpc: '2.0', id: forward[k].id, error: { code: -32000, message: disagrees.get(k) } }
              : (primary.get(JSON.stringify(forward[k].id)) ?? { jsonrpc: '2.0', id: forward[k].id,
                  error: { code: -32000, message: 'proxy: upstream returned no answer for this request id' } });
            out[at] = answer;
            // PER REPLAY, ONLY ITS STATE (the witnesses): how its state was checked, not its headers.
            if (token && how.has(k) && WITNESS_METHODS.has(forward[k].method)) tokenStats(token)[how.get(k)]++;
            if (CACHEABLE.has(forward[k].method) && !disagrees.has(k)
                && Object.prototype.hasOwnProperty.call(answer, 'result')) {
              const ck = `${forward[k].method} ${JSON.stringify(forward[k].params ?? [])}`;
              answers.set(ck, answer.result);
              if (how.has(k)) answeredHow.set(ck, how.get(k));
            }
          }
        }
      }

      // THE VERSION HEADERS ARE FORWARDED, NOT INVENTED. `createReplayNodeClient` reads
      // `x-aztec-*` off every response and upstream's `getVersioningResponseHandler` compares
      // them to the pin. A proxy that dropped them would make every reply pass the version
      // check in silence — upstream skips a field whose header is absent — so a protocol
      // mismatch would be invisible for exactly the replays this seam exists to enable.
      const outHeaders = { 'content-type': 'application/json' };
      if (headers) {
        for (const [k, v] of headers.entries()) {
          if (k.toLowerCase().startsWith('x-aztec-')) outHeaders[k] = v;
        }
      }
      res.writeHead(200, outHeaders);
      res.end(JSON.stringify(wasArray ? out : out[0]));
    });
  });

  /**
   * The first node's answer `a` to witness request `rq` at `block`, when the second node has
   * pruned that block: does it prove itself? Returns `{ ok, result? }` (result: the answer to
   * serve, when it is not `a.result` itself), or `{ unreachable, why }`, `{ contradiction, why }`
   * or `{ why }` (unprovable).
   */
  async function proveFirstAnswer(rq, a, block) {
    if (!a || !Object.prototype.hasOwnProperty.call(a, 'result')) {
      return { why: `the first node gave no answer to ${rq.method} (${a?.error?.message ?? 'none'})` };
    }
    const h = await commonHeader(block);
    if (h.unreachable) return { unreachable: true, why: h.unreachable };
    if (h.contradiction) return { contradiction: true, why: h.contradiction };
    kitPromise ??= loadProofKit(runtime);
    let kit;
    try { kit = await kitPromise; } catch (e) { return { unreachable: true, why: `the proof classes could not be loaded: ${e.message}` }; }
    const v = await verifyWitness(kit, rq.method, rq.params, a.result, h.header);
    if (v.ok) return { ok: true };
    if (v.contradiction) return { contradiction: true, why: v.why };
    // A NULLIFIER SAID TO BE ABSENT is proven absent by its low leaf, asked of the first node.
    if (rq.method === 'aztec_getNullifierMembershipWitness' && a.result === null) {
      const got = await postUpstream([absenceProofRequest(rq.params, 1)]);
      const low = got.throttled || got.transport || got.exhausted ? null
        : (Array.isArray(got.response) ? got.response[0] : got.response);
      if (!low || !Object.prototype.hasOwnProperty.call(low, 'result')) {
        return { why: 'a nullifier said to be absent, and its low leaf could not be had from the first node' };
      }
      const lv = await verifyWitness(kit, 'aztec_getLowNullifierMembershipWitness', rq.params, low.result, h.header);
      if (lv.ok) return { ok: true, result: null };
      return lv.contradiction ? { contradiction: true, why: `absence: ${lv.why}` } : { why: `absence: ${lv.why}` };
    }
    return { why: v.why };
  }

  let replaySeq = 0;
  function takeReplayOf(token) {
    const t = String(token).replace(/[^0-9A-Za-z_-]/g, '').slice(0, 80);
    const got = byToken.get(t) ?? { compared: 0, proven: 0, unprovable: [] };
    byToken.delete(t);
    return got;
  }

  // KEEP-ALIVE OUTLIVES A REPLAY'S IDLE GAP. With Node's default (5 s) the runtime's fetch
  // client (undici, which honours the `Keep-Alive: timeout=5` hint) kept idle sockets ~4 s,
  // while a replay is quiet 6-30 s between rounds simulating; on a loaded host the client
  // reused a socket the proxy was closing, and the row died as NodeUnreachable with
  // "read ECONNRESET" or "other side closed" (20 of 157 mainnet rows on gpu-server-002,
  // 2026-12-19, all from 127.0.0.1, none from the endpoint). headersTimeout must exceed it.
  server.keepAliveTimeout = PROXY_KEEP_ALIVE_MS;
  server.headersTimeout = PROXY_KEEP_ALIVE_MS + 5_000;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  log(`serving ${url} -> ${upstreamUrl}${crossCheckUrl ? `, cross-checked against ${crossCheckUrl}` : ''} (bodies from ${storeBase}/${storeBasePath}/txs/)`);

  return {
    url,
    stats,
    /** Whether the endpoint has refused past the honoured wait. The caller MUST stop. */
    get throttled() { return stats.throttled; },
    /** The same, for the BODY STORE. Separate because the two are different hosts with
     *  different owners, and "the node is rate-limiting us" and "the body source is down"
     *  call for different waits — and because a caller that could not tell them apart
     *  would report one outage as the other. The caller MUST stop on either. */
    get storeThrottled() { return stats.storeThrottled; },
    /** The interim cross-check (off without `crossCheckUrl`): two independent nodes answered a
     *  historic question differently. Neither is trusted for the rest of the run, so the
     *  caller MUST stop, leaving the rows it did not finish repairable. */
    get crossCheckMismatched() { return stats.crossCheck.mismatched; },
    /** The cross-check node could not be asked, so an answer went unchecked: the caller MUST
     *  stop on this too. */
    get crossCheckUnreachable() { return stats.crossCheck.unreachable; },
    /** The URL one replay posts to, so its state answers are counted for it (`takeReplay`). */
    replayUrl: (token) => `${url}/r/${String(token).replace(/[^0-9A-Za-z_-]/g, '').slice(0, 80)}`,
    /** A path of its own for ONE replay, even of a transaction replayed twice at once: `url` to
     *  give the replay, `take()` for its account (`takeReplay`) once it has ended. */
    replaySession: (txHash) => {
      const token = `${String(txHash).replace(/[^0-9A-Za-z]/g, '').slice(0, 66)}-${++replaySeq}`;
      return { token, url: `${url}/r/${token}`, take: () => takeReplayOf(token) };
    },
    /** One replay's account, removed as it is read: how many of its state answers were compared
     *  with the second node or proven against a common header, and those that could not be
     *  proven. A replay with any unprovable answer decided nothing: its caller defers it. */
    takeReplay: (token) => takeReplayOf(token),
    /**
     * What the store says about one transaction, WITHOUT the driver being spawned.
     *
     * The caller uses this to decide before it spends anything: a body the store does not
     * hold and a transaction with no public execution are both answerable from here, and
     * both would otherwise cost a process, ~15 node calls and — for the second — a crash
     * that has to be interpreted. The body is decoded once either way and cached, so asking
     * costs nothing that the replay would not have spent a moment later.
     *
     * @returns {Promise<{outcome: string, reason: string, publicCalls: number|null}>}
     */
    inspect: async (hash) => {
      const e = await bodyAnswer(hash);
      return { outcome: e.outcome, reason: e.reason, publicCalls: e.publicCalls ?? null };
    },
    close: () => new Promise((r) => server.close(r)),
  };
}
