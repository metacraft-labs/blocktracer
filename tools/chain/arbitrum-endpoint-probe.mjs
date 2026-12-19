#!/usr/bin/env node
// arbitrum-endpoint-probe.mjs — what the FREE public endpoints of Arbitrum Sepolia (eip155:421614)
// and Arbitrum One (eip155:42161) serve, measured, so that an Arbitrum instance's acquisition is
// a probe result and not an assumption (Recorder-EVM CXP-EVM-1, "Next steps, 2026-12-18" step A;
// Chain-Support-Matrix §3.1 "what a rollup instance must state", §3.2, and §1.4's open Stylus
// question: "a Stylus invocation and a working tracer inside one retention window").
//
// Usage:
//   node tools/chain/arbitrum-endpoint-probe.mjs [--network arbitrum-sepolia|arbitrum-one|all] \
//        [--out tools/chain/measurements/arbitrum-endpoint-capability.json]
//
// It is modelled on evm-endpoint-probe.mjs and measures, per endpoint:
//
//  1. STATE READS BY DEPTH (the floor). At a fixed ladder of blocks down to genesis it asks
//     eth_getBalance, eth_getTransactionCount, eth_getCode, eth_getStorageAt and eth_getProof for
//     one account. A depth is "answered" when the four FLAT reads answered: they are what replay
//     needs. The controls, two-sided as in evm-endpoint-capability.json: where the endpoint also
//     served the proof, it must AGREE with the flat reads (balance, nonce, storage slot, and
//     keccak256(code) == codeHash); and the answered balances must not all be one value. Several
//     free endpoints serve the flat reads at depth and refuse eth_getProof there (thirdweb caps it
//     to the last 10,000 blocks), so the proof control is NOT available at every answered depth.
//     That is reported rather than hidden: the output carries TWO floors, `floor` over the flat
//     reads and `floorProofVerified` over depths where some endpoint's proof agreed, and per depth
//     the endpoints whose proof agreed. Each floor is the shallowest depth no endpoint answered
//     under that rule; if every depth was answered it says "no floor found", never a number.
//
//  2. TRACING: debug_traceTransaction with prestateTracer, with the default (struct-log) tracer,
//     and trace_transaction / trace_block, all on ONE sample transaction chosen once per network
//     (the first contract call at tip-1000 on the reference endpoint), so every endpoint is asked
//     the same question. Each answer is classified served / absent / forbidden / timeout /
//     rate-limited / state-refused / error. Two controls make those classes mean something:
//       - `thisMethodDoesNotExist` must classify `absent`; where it does not (a proxy that answers
//         "not allowed" for everything), an `absent` and a `forbidden` at that endpoint cannot be
//         told apart and `controls.methodAbsentDiscriminates` is false;
//       - a debug_traceTransaction with tracer `thisTracerDoesNotExist` must NOT be served; an
//         endpoint that serves it ignores the tracer parameter, and its tracer readings are void.
//     A served prestateTracer must contain the transaction's sender (it always does on geth/Nitro),
//     and a served default trace must have a non-empty structLogs for a contract call. A served
//     answer that fails its control is listed per arm in `instance.controlFailed`, never dropped.
//     Two more prestateTracer requests bound RETENTION from both ends: one on a contract call
//     from the endpoint's own head (latest-2), asked at once, for a tracer that serves only the
//     newest blocks; and one on a contract call at a fixed deep block (`deepTraceBlock`).
//     A definitive JSON-RPC error is an answer, not a rate limit: only HTTP 429 / -32005 / "rate
//     limit" text, and an error that itself says it is temporary ("Temporary internal error.
//     Please retry", drpc), are retried (with backoff); everything else is recorded as answered.
//     -32005 ("limit exceeded") is a rate limit only when its message names no query limit (a
//     block range, a result count): a range or result cap is a definitive answer.
//     An exhausted plan quota ("You've reached the usage limit", 1rpc) is its own class, not
//     `forbidden`: the method may be offered and the quota spent. An answer that is neither served
//     nor a refusal (error / transient / timeout / transport / rate-limited / quota-exhausted /
//     null) decides nothing, and `instance.undecided` lists those per arm, so an empty `servedBy`
//     list is never read as "refused everywhere" when some endpoint did not answer. Where the
//     unknown-method control does not classify `absent`, `instance.absentOrForbiddenIndistinct`
//     lists that endpoint's absent/forbidden readings as ones whose two classes cannot be told
//     apart. Where it does classify `absent`, an `absent` debug_* answer still means only "this
//     endpoint does not expose it": geth answers a disabled namespace exactly as a missing method.
//
//  3. THE STYLUS TRACER. Nitro registers a native tracer named `stylusTracer`
//     (https://github.com/OffchainLabs/nitro/blob/b72783f5a8cccaf59884d78a1b1c1c0a073fa631/execution/gethexec/stylus_tracer.go,
//     `tracers.DefaultDirectory.Register("stylusTracer", ...)`). Its result is a JSON array of
//     HostioTraceInfo {name, args, outs, startInk, endInk, address?, steps?}. EVM CALL/CREATE frames
//     entered at depth > 0 appear as entries named `evm_*` with nested `steps`; a WASM host call
//     appears under its own name (e.g. `read_args`, `storage_load_bytes32`, `call_contract`, whose
//     `steps` nest the callee). So the HOST-CALL COUNT is the number of entries, at any depth, whose
//     name does not start with `evm_`. Stylus transactions are found without trusting the tracer:
//       - activated programs come from ArbWasm (precompile 0x…71) `ProgramActivated` events,
//         `event ProgramActivated(bytes32 indexed codehash, bytes32 moduleHash, address program,
//         uint256 dataFee, uint16 version)`
//         (https://github.com/OffchainLabs/nitro-precompile-interfaces/blob/f2f0bf3fd5397bbdc7c105fe2d0b5f857b28ffad/ArbWasm.sol);
//         topic0 is keccak256 of that signature, computed below by an in-file keccak whose known
//         vectors are checked at start-up (a wrong hash would make the scan match nothing);
//       - a program is confirmed by its code prefix: 0xeff000 (a CLASSIC program, the compressed
//         WASM itself) or 0xeff002 (a ROOT program, ArbOS >= StylusContractLimit: pointers to
//         0xeff001 fragment contracts that hold the WASM), both deployable programs per
//         IsStylusDeployableProgramPrefix in Nitro's go-ethereum fork
//         (https://github.com/OffchainLabs/go-ethereum/blob/282af63b9086edbad2ec015ab27dfac48b1ac483/core/state/statedb_arbitrum.go,
//         the submodule revision of the Nitro commit above). The control is the depth account
//         (an EVM contract), whose code must carry none of 0xeff000..0xeff002;
//       - an INVOCATION is a log whose emitter is a confirmed program: only the program's own
//         code running can emit a log from its address, so the log proves the WASM executed.
//     The log scans have their own positive control: the reference endpoint must return at least
//     one log for an always-busy query (the depth account's logs in a small recent window), and
//     every scan window that did not answer is listed, so "zero programs" or "zero invocations"
//     can never be read off a scan that did not run. Each endpoint is then asked for the Stylus
//     trace of each invocation; the control is the same call on the ordinary EVM sample, whose
//     host-call count must be 0 (Nitro returns `[]` there, plus `evm_*` frames for its inner
//     calls), and the unknown-tracer control above. A Stylus trace is a positive only with host
//     calls > 0. A negative verdict needs every scan window answered: a gap in the activation
//     or the invocation scan, with no invocation found, reads NOT MEASURED. The probe also asks
//     stylusTracer on the head sample, so "offered at all" is measured without an invocation.
//
//  4. RECEIPT FEE FIELDS: the sample transaction's receipt and block, with every field outside
//     the standard Ethereum set recorded by name and value (gasUsedForL1, l1BlockNumber, …).
//     Control: gasUsedForL1, where present, must not exceed gasUsed.
//
//  5. FINALITY: blocks for tags latest, safe, finalized, pending and earliest (number, hash,
//     l1BlockNumber, timestamp). Control: a nonsense tag must be refused, and finalized <= safe
//     <= latest must hold.
//
// rpc-pacer.mjs is not used: it is a loopback proxy that rewrites and retries refusals, and this
// probe needs each endpoint's raw answer. Pacing is done here instead: one request at a time per
// endpoint with a minimum interval, endpoints of one network probed concurrently (they are
// different providers). Free endpoints only; no API keys. The output names the probe's parent
// commit, whether the probe was committed there, and the probe file's sha256, so the commit
// carrying the probe that produced a measurement is identifiable.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------------------------
// keccak-256 (the Ethereum variant, padding 0x01, not FIPS SHA3's 0x06). Node's OpenSSL build
// offers sha3-256 but not keccak, and this probe has no dependencies. Reference: FIPS 202 §3
// (Keccak-f[1600]) with the original Keccak padding, https://keccak.team/keccak_specs_summary.html
const RC = [0x1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn,
  0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n,
  0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n,
  0x80000001n, 0x8000000080008008n];
const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const M64 = (1n << 64n) - 1n;
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64);
function keccakF(s) {
  for (let r = 0; r < 24; r++) {
    const C = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let x = 0; x < 5; x++) {
      const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) s[x + y] ^= D;
    }
    const B = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x + 5 * y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + 5 * y] = B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & M64 & B[((x + 2) % 5) + 5 * y]);
    s[0] ^= RC[r];
  }
}
export function keccak256(bytes) {
  const rate = 136;
  const p = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
  p.set(bytes);
  p[bytes.length] ^= 0x01;
  p[p.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let o = 0; o < p.length; o += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let v = 0n;
      for (let b = 7; b >= 0; b--) v = (v << 8n) | BigInt(p[o + i * 8 + b]);
      s[i] ^= v;
    }
    keccakF(s);
  }
  let h = '0x';
  for (let i = 0; i < 4; i++) { let v = s[i]; for (let b = 0; b < 8; b++) { h += Number(v & 0xffn).toString(16).padStart(2, '0'); v >>= 8n; } }
  return h;
}
const hexBytes = (h) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));
const keccakText = (t) => keccak256(new TextEncoder().encode(t));
// Known vectors: an implementation that fails them must not be allowed to compute a topic.
const KECCAK_VECTORS = [
  ['', '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'],
  ['Transfer(address,address,uint256)', '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'],
];

// ---------------------------------------------------------------------------------------------
// What is asked, per network. Everything below is fixed except the blocks expressed relative to
// the reference endpoint's tip, which are resolved ONCE and then asked of every endpoint.
const ARBWASM = '0x0000000000000000000000000000000000000071';
const PROGRAM_ACTIVATED_SIG = 'ProgramActivated(bytes32,bytes32,address,uint256,uint16)';
// Deployable Stylus program prefixes, from Nitro's go-ethereum fork (see the header): a CLASSIC
// program carries the compressed WASM itself; a ROOT program (ArbOS >= StylusContractLimit) is a
// short list of pointers to 0xeff001 FRAGMENT contracts that hold the WASM in pieces. Both run as
// WASM when called; a fragment is never called. Any of the three marks code as not-EVM.
const STYLUS_CLASSIC_PREFIX = '0xeff000';
const STYLUS_ROOT_PREFIX = '0xeff002';
const STYLUS_ANY_PREFIX = /^0xeff00[0-2]/;
const stylusKind = (prefix) => (prefix === STYLUS_CLASSIC_PREFIX ? 'classic' : prefix === STYLUS_ROOT_PREFIX ? 'root' : null);

const NETWORKS = {
  'arbitrum-sepolia': {
    chainId: 421614,
    // Wrapped ETH on Arbitrum Sepolia: an EVM contract whose balance moves with every wrap.
    account: '0x980B62Da83eFf3D4576C647993b0c1D7faf17c73',
    depths: [1, 1_000_000, 10_000_000, 50_000_000, 100_000_000, 200_000_000, 300_000_000,
      'tip-1000000', 'tip-100000', 'tip-10000', 'tip-1000'],
    deepTraceBlock: 200_000_000,
    reference: 'https://sepolia-rollup.arbitrum.io/rpc',
    logSpan: 10_000_000,
    endpoints: [
      'https://sepolia-rollup.arbitrum.io/rpc',
      'https://arbitrum-sepolia-rpc.publicnode.com',
      'https://arbitrum-sepolia.drpc.org',
      'https://421614.rpc.thirdweb.com',
      'https://api.zan.top/arb-sepolia',
      'https://arbitrum-sepolia.gateway.tenderly.co',
      'https://1rpc.io/arb-sepolia',
      'https://arbitrum-sepolia.public.blastapi.io',
      'https://arbitrum-sepolia.blockpi.network/v1/rpc/public',
      'https://endpoints.omniatech.io/v1/arbitrum/sepolia/public',
    ],
  },
  'arbitrum-one': {
    chainId: 42161,
    // Wrapped ETH on Arbitrum One (behind a proxy; the account's own balance is what is read).
    account: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    // Nitro's genesis on Arbitrum One is block 22,207,817; blocks below it are Arbitrum Classic,
    // which a Nitro node serves only by forwarding to a Classic node. 22207816/22207818 bracket it.
    depths: [1, 22_207_816, 22_207_818, 50_000_000, 100_000_000, 200_000_000, 300_000_000,
      400_000_000, 500_000_000, 'tip-1000000', 'tip-100000', 'tip-10000', 'tip-1000'],
    deepTraceBlock: 400_000_000,
    reference: 'https://arb1.arbitrum.io/rpc',
    logSpan: 10_000_000,
    endpoints: [
      'https://arb1.arbitrum.io/rpc',
      'https://arbitrum-one-rpc.publicnode.com',
      'https://arbitrum.drpc.org',
      'https://42161.rpc.thirdweb.com',
      'https://1rpc.io/arb',
      'https://arb-pokt.nodies.app',
      'https://api.zan.top/arb-one',
      'https://arbitrum.gateway.tenderly.co',
      'https://arbitrum-one.public.blastapi.io',
      'https://arbitrum.meowrpc.com',
      'https://arbitrum.llamarpc.com',
      'https://rpc.ankr.com/arbitrum',
      'https://arbitrum.blockpi.network/v1/rpc/public',
    ],
  },
};
const MAX_PROGRAMS = 50; // newest activated programs whose logs are searched
const MAX_STYLUS_TXS = 3; // invocations traced per network
const MIN_INTERVAL_MS = 400;
const TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------------------------
// Transport and classification.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => `0x${n.toString(16)}`;
const lastCall = new Map();

async function rawCall(url, method, params) {
  const wait = (lastCall.get(url) ?? 0) + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall.set(url, Date.now());
  try {
    const res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = null; }
    return { http: res.status, body, text: body ? undefined : text.slice(0, 200) };
  } catch (err) {
    return { http: null, transport: err.name === 'TimeoutError' ? 'timeout' : String(err.cause?.code ?? err.message).slice(0, 120) };
  }
}

const errText = (r) => String(r.body?.error?.message ?? r.text ?? '');
// -32005 is EIP-1474's generic "limit exceeded", which providers use both for request-rate
// throttling and for DEFINITIVE query limits (a block range, a result count, a response size).
// Only the first is retried; a -32005 that names a query limit is an answer.
const DEFINITIVE_LIMIT = /block range|range (is )?(too|limit)|results|response size|are allowed|exceeds? limit|max(imum)? (block|range)|logs/i;
const isRateLimit = (r) => r.http === 429 || /rate.?limit|too many requests|throttl/i.test(errText(r))
  || (r.body?.error?.code === -32005 && !DEFINITIVE_LIMIT.test(errText(r)));
// An error that says of itself that it is temporary. Measured: drpc answers
// debug_traceTransaction on Arbitrum Sepolia with HTTP 500 "Temporary internal error. Please
// retry" (2026-12-18). Retried like a rate limit; if it persists it is `transient`, undecided.
const isTransient = (r) => !!r.body?.error && /please retry|temporar(y|ily) (internal )?(error|unavailable)/i.test(errText(r));

// Retries rate limits and self-declared temporary errors only (3s, 9s, 27s); every other answer
// is final.
async function call(url, method, params) {
  let r;
  for (let attempt = 0; attempt < 4; attempt++) {
    r = await rawCall(url, method, params);
    if (!isRateLimit(r) && !isTransient(r)) break;
    if (attempt < 3) await sleep(3000 * 3 ** attempt);
  }
  return r;
}

// "is limited to a 10,000 range" is thirdweb's eth_getProof depth cap: a plan policy, not state
// the node lacks.
const FORBIDDEN = /not allowed|free plan|paid plan|upgrade|unregistered|personal token|api ?key|apikey|only core evm|not available on this plan|possible values for tracer param|tracer object with 'tracer' param is required|whitelist|unauthori[sz]ed|forbidden|premium|is limited to an? [\d,]+ range/i;
// "state recreation l2 gas depth limit exceeded" is Nitro refusing to re-execute far enough back
// to rebuild pruned state (zan.top on Arbitrum One, 2026-12-18).
const STATE_REFUSED = /missing trie node|unknown state|first available state|pruned|historical state|state (is )?not available|state.*unavailable|state recreation|header not found|before.*genesis|classic/i;
// A spent plan quota. Checked before FORBIDDEN, whose "upgrade" its upsell text also matches.
const QUOTA = /usage limit|quota (exceeded|exhausted|reached)|daily (request )?limit/i;

// One answer -> one class. The order matters: a policy refusal can carry -32601 or -32602.
function classify(r) {
  if (r.transport) return r.transport === 'timeout' ? 'timeout' : 'transport';
  const e = r.body?.error;
  const msg = String(e?.message ?? r.text ?? '');
  if (isRateLimit(r)) return 'rate-limited';
  if (isTransient(r)) return 'transient';
  if (e && QUOTA.test(msg)) return 'quota-exhausted';
  // drpc answers a slow request with HTTP 408 "Request timeout on the free plan": that is the
  // request timing out, not the method being refused, whatever the upsell text says.
  if (r.http === 408 || (e && /request timeout|timed? ?out/i.test(msg))) return 'timeout';
  if (r.http === 401 || r.http === 403 || (e && FORBIDDEN.test(msg))) return 'forbidden';
  if (e && (e.code === -32601 || /does not exist|invalid method|method not found|method .*not available$/i.test(msg))) return 'absent';
  if (e && STATE_REFUSED.test(msg)) return 'state-refused';
  if (e || !r.body) return 'error';
  if (r.body.result === null || r.body.result === undefined) return 'null';
  return 'served';
}
// An answer in one of these classes neither served nor refused: it decides nothing.
const UNDECIDED_CLASSES = new Set(['error', 'transient', 'timeout', 'transport', 'rate-limited', 'quota-exhausted', 'null']);
const answer = (r) => {
  const cls = classify(r);
  const out = { class: cls };
  if (r.http !== 200 && r.http !== null) out.http = r.http;
  if (r.transport) out.transport = r.transport;
  const e = r.body?.error;
  if (e) out.error = { code: e.code ?? null, message: String(e.message).slice(0, 200) };
  else if (r.text) out.error = { code: null, message: r.text };
  return out;
};

// ---------------------------------------------------------------------------------------------
// Stylus host-trace analysis (shape from stylus_tracer.go, cited in the header).
function countHostios(entries) {
  // OnEnter leaves the name EMPTY for an EVM frame type it does not list (CALLCODE, for one),
  // so an unnamed entry is an EVM frame, not a host call; it is counted apart, never as a host
  // call, so it cannot manufacture a positive or fail the EVM control.
  let host = 0; let evm = 0; let unnamed = 0; const names = [];
  const walk = (list) => {
    if (!Array.isArray(list)) return;
    for (const e of list) {
      const name = typeof e?.name === 'string' ? e.name : '';
      if (name === '') unnamed++;
      else if (name.startsWith('evm_')) evm++;
      else { host++; if (names.length < 12) names.push(name); }
      walk(e?.steps);
    }
  };
  walk(entries);
  return { hostCalls: host, evmFrames: evm, unnamedFrames: unnamed, firstHostCalls: names };
}

// ---------------------------------------------------------------------------------------------
// Per-network shared questions: the resolved depth ladder, the sample transaction, and the
// Stylus transactions. Resolved on the reference endpoint so every endpoint is asked the same.
async function resolveTip(net) {
  const r = await call(net.reference, 'eth_blockNumber', []);
  if (classify(r) !== 'served') throw new Error(`reference ${net.reference} gave no tip: ${JSON.stringify(answer(r))}`);
  return parseInt(r.body.result, 16);
}

async function firstContractCall(url, from, limit) {
  for (let b = from; b < from + limit; b++) {
    const r = await call(url, 'eth_getBlockByNumber', [hex(b), true]);
    if (classify(r) !== 'served') continue;
    // Arbitrum's own transaction types are 0x64..0x6a (deposits, retryables, ArbOS internal);
    // the sample is an ordinary signed contract call.
    const tx = r.body.result.transactions.find((t) => t.to && t.input.length > 10 && parseInt(t.type, 16) < 0x60);
    if (tx) return { block: b, hash: tx.hash, from: tx.from.toLowerCase(), to: tx.to.toLowerCase() };
  }
  return null;
}

// An endpoint's own statement of its eth_getLogs block-range cap, if the refusal carries one.
// Measured spellings: "only 100000 are allowed" (Nitro, address arrays), "exceed maximum block
// range: 50000" (publicnode), "limited to a 10,000 range" (thirdweb).
function statedRangeCap(r) {
  const m = String(r.body?.error?.message ?? '').match(/only ([\d,]+) are allowed|maximum block range:? ([\d,]+)|limited to a ([\d,]+) range/i);
  return m ? Number((m[1] ?? m[2] ?? m[3]).replace(/,/g, '')) : null;
}

// Scan [lo, hi] downward in spans; returns logs plus the windows that did not answer. A refusal
// that states a smaller range cap narrows the span and asks the same window again; any other
// refusal is recorded as an unanswered window, never as "no logs".
async function scanLogs(url, filter, lo, hi, span, stop) {
  const logs = []; const unanswered = []; let windows = 0;
  for (let top = hi; top >= lo;) {
    const bottom = Math.max(lo, top - span + 1);
    windows++;
    const r = await call(url, 'eth_getLogs', [{ ...filter, fromBlock: hex(bottom), toBlock: hex(top) }]);
    if (classify(r) !== 'served' || !Array.isArray(r.body.result)) {
      const cap = statedRangeCap(r);
      if (cap && cap < span) { span = cap; continue; }
      // too many logs in the window (Nitro: "logs matched by query exceeds limit of 10000"):
      // halve the window and ask again, down to 1,000 blocks
      if (/exceeds limit|too many results|response size/i.test(String(r.body?.error?.message ?? '')) && span > 1000) {
        span = Math.max(1000, Math.floor(span / 2)); continue;
      }
      unanswered.push({ from: bottom, to: top, ...answer(r) });
    } else {
      logs.push(...r.body.result);
      if (stop?.(logs)) break;
    }
    top = bottom - 1;
  }
  return { logs, windows, finalSpan: span, unanswered };
}

async function discoverStylus(net, tip, topic) {
  const url = net.reference;
  const out = { endpoint: url, programActivatedTopic: topic };
  // Positive control for eth_getLogs itself: the depth account (WETH) must have emitted at least
  // one log in [tip-20000, tip-1000]. Asked through scanLogs, so a "too many logs" refusal
  // (Arbitrum One: 19,000 blocks of WETH logs exceed Nitro's 10,000-log cap) narrows the window
  // instead of failing, and a window that is merely quiet (Arbitrum Sepolia: 0 WETH logs in 200
  // blocks, measured 2026-12-18) is not mistaken for a broken method. Both measured 2026-12-18.
  const ctl = await scanLogs(url, { address: net.account }, tip - 20_000, tip - 1000, 19_001, (logs) => logs.length > 0);
  out.getLogsControl = { query: `logs of ${net.account} in [tip-20000, tip-1000], top down until one is found`,
    logs: ctl.logs.length, windows: ctl.windows, unanswered: ctl.unanswered };
  out.getLogsControl.passes = (out.getLogsControl.logs ?? 0) > 0;

  const act = await scanLogs(url, { address: ARBWASM, topics: [topic] }, 0, tip, net.logSpan,
    (logs) => new Set(logs.map((l) => `0x${l.data.slice(2 + 64 + 24, 2 + 128)}`)).size >= MAX_PROGRAMS);
  out.activationScan = { windows: act.windows, unanswered: act.unanswered, events: act.logs.length };
  // newest first, distinct programs
  const programs = [];
  for (const l of [...act.logs].sort((a, b) => parseInt(b.blockNumber, 16) - parseInt(a.blockNumber, 16))) {
    const program = `0x${l.data.slice(2 + 64 + 24, 2 + 128)}`.toLowerCase();
    if (programs.some((p) => p.program === program)) continue;
    programs.push({ program, codehash: l.topics[1], version: parseInt(l.data.slice(2 + 192), 16),
      activatedAt: parseInt(l.blockNumber, 16), activationTx: l.transactionHash });
    if (programs.length >= MAX_PROGRAMS) break;
  }
  // Confirm each by its code prefix; the EVM control (the depth account) must not carry it.
  for (const p of programs) {
    const c = await call(url, 'eth_getCode', [p.program, 'latest']);
    p.codePrefix = classify(c) === 'served' ? c.body.result.slice(0, 8) : null;
    p.codeBytes = classify(c) === 'served' ? (c.body.result.length - 2) / 2 : null;
    p.kind = stylusKind(p.codePrefix);
    p.wasm = p.kind !== null;
  }
  const evmCtl = await call(url, 'eth_getCode', [net.account, 'latest']);
  out.codePrefixControl = { account: net.account,
    prefix: classify(evmCtl) === 'served' ? evmCtl.body.result.slice(0, 8) : answer(evmCtl) };
  out.codePrefixControl.passes = typeof out.codePrefixControl.prefix === 'string'
    && out.codePrefixControl.prefix.length > 2 && !STYLUS_ANY_PREFIX.test(out.codePrefixControl.prefix);
  const confirmed = programs.filter((p) => p.wasm);
  out.programs = { found: programs.length, confirmedWasm: confirmed.length,
    confirmedClassic: confirmed.filter((p) => p.kind === 'classic').length,
    confirmedRoot: confirmed.filter((p) => p.kind === 'root').length,
    newestActivation: programs[0]?.activatedAt ?? null, oldestScanned: programs.at(-1)?.activatedAt ?? null,
    list: programs };

  // Invocations: logs emitted by confirmed programs. Scanned ONE program per request, newest
  // program first: Nitro caps an address-ARRAY filter at 100,000 blocks but a single address at
  // 10,000,000 (measured on arb1.arbitrum.io, 2026-12-18), so one address at a time is ~100x fewer
  // requests. Each program is scanned from its activation to the tip, top down, and only its
  // newest log is kept; the scan stops after MAX_STYLUS_TXS programs have produced one.
  out.invocationScan = null;
  out.stylusTxs = [];
  if (confirmed.length) {
    const perProgram = [];
    for (const p of confirmed) {
      const inv = await scanLogs(url, { address: p.program }, p.activatedAt, tip, net.logSpan, (logs) => logs.length > 0);
      const newest = [...inv.logs].sort((a, b) => parseInt(b.blockNumber, 16) - parseInt(a.blockNumber, 16))[0];
      perProgram.push({ program: p.program, range: [p.activatedAt, tip], windows: inv.windows,
        unanswered: inv.unanswered, logsInFirstHitWindow: inv.logs.length, newestLog: newest?.transactionHash ?? null });
      if (newest) {
        const tx = await call(url, 'eth_getTransactionByHash', [newest.transactionHash]);
        const t = classify(tx) === 'served' ? tx.body.result : null;
        out.stylusTxs.push({ hash: newest.transactionHash, block: parseInt(newest.blockNumber, 16), program: p.program,
          programKind: p.kind,
          evidence: `log emitted by a program whose code carries the Stylus ${p.kind} prefix`,
          txTo: t?.to?.toLowerCase() ?? null, from: t?.from?.toLowerCase() ?? null,
          callsProgramDirectly: t ? t.to?.toLowerCase() === p.program : null });
        if (out.stylusTxs.length >= MAX_STYLUS_TXS) break;
      }
    }
    out.invocationScan = { programsScanned: perProgram.length, perProgram,
      unanswered: perProgram.flatMap((r) => r.unanswered.map((u) => ({ program: r.program, ...u }))) };
  }
  // A scan with unanswered windows that found nothing is NOT a negative: it did not look.
  const invGaps = out.invocationScan?.unanswered.length ?? 0;
  // A positive needs no complete scan; every negative does. A gap in the ACTIVATION scan with no
  // invocation found is NOT MEASURED even when some programs were decoded: the unanswered window
  // may hold newer programs, so "the newest N" would not be the newest.
  out.verdict = !out.getLogsControl.passes ? 'NOT MEASURED: eth_getLogs control failed'
    : !out.codePrefixControl.passes ? 'NOT MEASURED: code-prefix control failed'
      : out.stylusTxs.length ? `${out.stylusTxs.length} Stylus invocation(s) found among the newest ${confirmed.length} confirmed programs`
        : act.unanswered.length ? `NOT MEASURED: ${act.unanswered.length} activation-scan window(s) unanswered and no invocation found`
          : !confirmed.length ? `no confirmed Stylus program found (${programs.length} activation events decoded, none with a ${STYLUS_CLASSIC_PREFIX} or ${STYLUS_ROOT_PREFIX} code prefix)`
            : invGaps ? `NOT MEASURED: ${invGaps} invocation-scan window(s) unanswered and no invocation found in the rest`
              : `no Stylus invocation found: none of the newest ${confirmed.length} confirmed programs (activated ${programs.at(-1).activatedAt}..${programs[0].activatedAt}) emitted a log between its activation and the tip; older programs and log-less invocations were not searched`;
  return out;
}

// ---------------------------------------------------------------------------------------------
const STD_RECEIPT = new Set(['blockHash', 'blockNumber', 'contractAddress', 'cumulativeGasUsed',
  'effectiveGasPrice', 'from', 'gasUsed', 'logs', 'logsBloom', 'status', 'to', 'transactionHash',
  'transactionIndex', 'type', 'root', 'blobGasUsed', 'blobGasPrice']);
const STD_BLOCK = new Set(['baseFeePerGas', 'difficulty', 'extraData', 'gasLimit', 'gasUsed', 'hash',
  'logsBloom', 'miner', 'mixHash', 'nonce', 'number', 'parentHash', 'receiptsRoot', 'sha3Uncles',
  'size', 'stateRoot', 'timestamp', 'totalDifficulty', 'transactions', 'transactionsRoot', 'uncles',
  'withdrawals', 'withdrawalsRoot', 'blobGasUsed', 'excessBlobGas', 'parentBeaconBlockRoot', 'requestsHash']);

async function probeEndpoint(url, net, q) {
  const out = { url };
  const cid = await call(url, 'eth_chainId', []);
  out.chainId = classify(cid) === 'served' ? parseInt(cid.body.result, 16) : answer(cid);
  if (typeof out.chainId !== 'number') { out.reachable = false; return out; }
  out.reachable = true;
  out.chainIdMatches = out.chainId === net.chainId;
  if (!out.chainIdMatches) return out;
  const cv = await call(url, 'web3_clientVersion', []);
  out.clientVersion = classify(cv) === 'served' ? cv.body.result : answer(cv);

  // Controls.
  const ctl = await call(url, 'thisMethodDoesNotExist', []);
  out.controls = { unknownMethod: answer(ctl) };
  out.controls.methodAbsentDiscriminates = out.controls.unknownMethod.class === 'absent';

  // 5. Finality.
  out.finality = {};
  for (const tag of ['latest', 'safe', 'finalized', 'pending', 'earliest', 'thisTagDoesNotExist']) {
    const b = await call(url, 'eth_getBlockByNumber', [tag, false]);
    out.finality[tag] = classify(b) === 'served'
      ? { number: parseInt(b.body.result.number, 16), hash: b.body.result.hash,
        l1BlockNumber: b.body.result.l1BlockNumber ? parseInt(b.body.result.l1BlockNumber, 16) : null,
        timestamp: parseInt(b.body.result.timestamp, 16) }
      : answer(b);
  }
  const n = (t) => out.finality[t]?.number;
  out.finality.checks = {
    // served (no class) = false; a JSON-RPC error that is not a rate limit, timeout or transport
    // failure = true; anything else did not answer the question and says so
    bogusTagRefused: (() => {
      const b = out.finality.thisTagDoesNotExist;
      if (b.class === undefined || b.class === 'null') return false;
      if (UNDECIDED_CLASSES.has(b.class) && b.class !== 'error') return `undecided: ${b.class}`;
      return b.error?.code !== null && b.error?.code !== undefined ? true : `undecided: ${b.class} without a JSON-RPC error`;
    })(),
    ordered: [n('finalized'), n('safe'), n('latest')].every((x) => typeof x === 'number')
      ? n('finalized') <= n('safe') && n('safe') <= n('latest') : 'not all three tags answered',
    latestMinusSafe: typeof n('safe') === 'number' ? n('latest') - n('safe') : null,
    latestMinusFinalized: typeof n('finalized') === 'number' ? n('latest') - n('finalized') : null,
    secondsLatestMinusFinalized: typeof n('finalized') === 'number'
      ? out.finality.latest.timestamp - out.finality.finalized.timestamp : null,
  };

  // 1. State reads by depth.
  out.depths = [];
  for (const d of q.depths) {
    const tag = hex(d);
    const rs = {
      balance: await call(url, 'eth_getBalance', [net.account, tag]),
      nonce: await call(url, 'eth_getTransactionCount', [net.account, tag]),
      code: await call(url, 'eth_getCode', [net.account, tag]),
      storage: await call(url, 'eth_getStorageAt', [net.account, '0x0', tag]),
      proof: await call(url, 'eth_getProof', [net.account, ['0x0'], tag]),
    };
    const row = { block: d, reads: Object.fromEntries(Object.entries(rs).map(([k, r]) => [k, classify(r)])) };
    // The four flat reads are what replay needs, so they decide "answered". The proof is the
    // cross-check: where it is served it must agree; where it is not, agreement is unmeasured.
    const flat = ['balance', 'nonce', 'code', 'storage'];
    if (flat.every((k) => classify(rs[k]) === 'served')) {
      row.balance = rs.balance.body.result;
      row.nonce = rs.nonce.body.result;
      row.codeBytes = (rs.code.body.result.length - 2) / 2;
      row.storage0 = rs.storage.body.result;
      if (classify(rs.proof) === 'served') {
        const pf = rs.proof.body.result;
        row.proofNodes = pf.accountProof?.length ?? null;
        row.proofAgrees = BigInt(pf.balance) === BigInt(row.balance) && BigInt(pf.nonce) === BigInt(row.nonce)
          && pf.codeHash?.toLowerCase() === keccak256(hexBytes(rs.code.body.result))
          && BigInt(pf.storageProof?.[0]?.value ?? '0x0') === BigInt(row.storage0);
      } else {
        row.proofAgrees = null;
        row.proofRefused = answer(rs.proof);
      }
    } else {
      const bad = Object.entries(rs).find(([k, r]) => flat.includes(k) && classify(r) !== 'served');
      row.refused = { read: bad[0], ...answer(bad[1]) };
    }
    out.depths.push(row);
  }
  const answered = out.depths.filter((r) => !r.refused);
  out.archive = {
    answered: answered.map((r) => r.block),
    refused: out.depths.filter((r) => r.refused).map((r) => ({ block: r.block, read: r.refused.read, class: r.refused.class })),
    // true if the proof agreed at every answered depth where one was served (listed in
    // proofServedAt); null if no proof was served at any answered depth
    proofAgreesAtEveryAnsweredDepth: answered.some((r) => r.proofAgrees !== null)
      ? answered.every((r) => r.proofAgrees !== false) : null,
    proofServedAt: answered.filter((r) => r.proofAgrees !== null).map((r) => r.block),
    distinctBalances: new Set(answered.map((r) => r.balance)).size,
  };
  // the depth readings must not all be one value, or "answered" could be a constant
  out.archive.balanceControlPasses = out.archive.distinctBalances > 1;

  // 2. Tracing on the shared sample.
  const s = q.sample;
  const tr = {};
  const pre = await call(url, 'debug_traceTransaction', [s.hash, { tracer: 'prestateTracer' }]);
  tr.prestateTracer = answer(pre);
  if (tr.prestateTracer.class === 'served') {
    const keys = Object.keys(pre.body.result).map((k) => k.toLowerCase());
    tr.prestateTracer.accounts = keys.length;
    tr.prestateTracer.containsSender = keys.includes(s.from);
  }
  const def = await call(url, 'debug_traceTransaction', [s.hash, { disableStorage: true, disableMemory: true, disableStack: true }]);
  tr.defaultTracer = answer(def);
  if (tr.defaultTracer.class === 'served') {
    tr.defaultTracer.structLogs = def.body.result.structLogs?.length ?? null;
    tr.defaultTracer.gas = def.body.result.gas ?? null;
    tr.defaultTracer.failed = def.body.result.failed ?? null;
  }
  const bogus = await call(url, 'debug_traceTransaction', [s.hash, { tracer: 'thisTracerDoesNotExist' }]);
  tr.unknownTracerControl = answer(bogus);
  tr.unknownTracerControl.passes = tr.unknownTracerControl.class !== 'served';
  const sty = await call(url, 'debug_traceTransaction', [s.hash, { tracer: 'stylusTracer' }]);
  tr.stylusTracerOnEvmSample = answer(sty);
  if (tr.stylusTracerOnEvmSample.class === 'served') Object.assign(tr.stylusTracerOnEvmSample, countHostios(sty.body.result));
  const tt = await call(url, 'trace_transaction', [s.hash]);
  tr.traceTransaction = answer(tt);
  if (tr.traceTransaction.class === 'served') tr.traceTransaction.frames = Array.isArray(tt.body.result) ? tt.body.result.length : null;
  const tb = await call(url, 'trace_block', [hex(s.block)]);
  tr.traceBlock = answer(tb);
  if (tr.traceBlock.class === 'served') tr.traceBlock.frames = Array.isArray(tb.body.result) ? tb.body.result.length : null;
  // Retention at the head: a contract call from the endpoint's OWN latest-2 block, asked at once.
  // The shared sample is ~1000 blocks (minutes) old by the time an endpoint is asked; a tracer
  // that serves only the last few blocks answers here and refuses there (drpc on Arbitrum One
  // served prestateTracer on a head transaction during reconnaissance, 2026-12-18).
  const bn = await call(url, 'eth_blockNumber', []);
  const head = classify(bn) === 'served' ? await firstContractCall(url, parseInt(bn.body.result, 16) - 2, 3) : null;
  if (head) {
    const hp = await call(url, 'debug_traceTransaction', [head.hash, { tracer: 'prestateTracer' }]);
    tr.prestateTracerAtHead = { block: head.block, tx: head.hash, ...answer(hp) };
    if (tr.prestateTracerAtHead.class === 'served') tr.prestateTracerAtHead.containsSender = Object.keys(hp.body.result).map((k) => k.toLowerCase()).includes(head.from);
    const hs = await call(url, 'debug_traceTransaction', [head.hash, { tracer: 'stylusTracer' }]);
    tr.stylusTracerAtHead = { block: head.block, tx: head.hash, ...answer(hs) };
    if (tr.stylusTracerAtHead.class === 'served') Object.assign(tr.stylusTracerAtHead, countHostios(hs.body.result));
  } else tr.prestateTracerAtHead = { class: 'not asked: no contract call found in the endpoint\'s latest blocks' };
  if (q.deepSample) {
    const dp = await call(url, 'debug_traceTransaction', [q.deepSample.hash, { tracer: 'prestateTracer' }]);
    tr.prestateTracerDeep = { block: q.deepSample.block, tx: q.deepSample.hash, ...answer(dp) };
    if (tr.prestateTracerDeep.class === 'served') tr.prestateTracerDeep.containsSender = Object.keys(dp.body.result).map((k) => k.toLowerCase()).includes(q.deepSample.from);
  }
  out.tracing = tr;

  // 3. Stylus host traces.
  out.stylus = [];
  for (const st of q.stylusTxs) {
    const r = await call(url, 'debug_traceTransaction', [st.hash, { tracer: 'stylusTracer' }]);
    const row = { tx: st.hash, block: st.block, ...answer(r) };
    if (row.class === 'served') Object.assign(row, countHostios(r.body.result));
    const p = await call(url, 'debug_traceTransaction', [st.hash, { tracer: 'prestateTracer' }]);
    row.prestateTracer = classify(p);
    out.stylus.push(row);
  }

  // 4. Receipt fee fields.
  const rc = await call(url, 'eth_getTransactionReceipt', [s.hash]);
  const blk = await call(url, 'eth_getBlockByNumber', [hex(s.block), false]);
  out.fees = { tx: s.hash, receipt: classify(rc) };
  if (out.fees.receipt === 'served') {
    const x = rc.body.result;
    out.fees.nonStandardReceiptFields = Object.fromEntries(Object.keys(x).filter((k) => !STD_RECEIPT.has(k)).map((k) => [k, x[k]]));
    out.fees.gasUsed = x.gasUsed;
    out.fees.effectiveGasPrice = x.effectiveGasPrice;
    if (x.gasUsedForL1 !== undefined) {
      out.fees.l1GasNotAboveTotal = BigInt(x.gasUsedForL1) <= BigInt(x.gasUsed);
      out.fees.l1ComponentWei = (BigInt(x.gasUsedForL1) * BigInt(x.effectiveGasPrice)).toString();
      out.fees.l2ComponentWei = ((BigInt(x.gasUsed) - BigInt(x.gasUsedForL1)) * BigInt(x.effectiveGasPrice)).toString();
    }
  } else out.fees.receiptAnswer = answer(rc);
  out.fees.block = classify(blk);
  if (out.fees.block === 'served') {
    const b = blk.body.result;
    out.fees.nonStandardBlockFields = Object.fromEntries(Object.keys(b).filter((k) => !STD_BLOCK.has(k)).map((k) => [k, b[k]]));
  }
  return out;
}

// Receipt fee fields over every ordinary transaction (up to 6) in the sample block and over the
// Stylus transactions, on the reference endpoint: one sample can carry a zero L1 component, so
// the L1 field's presence and its values are recorded over several.
async function sampleFees(url, block, extraTxs) {
  const b = await call(url, 'eth_getBlockByNumber', [hex(block), true]);
  const txs = classify(b) === 'served'
    ? b.body.result.transactions.filter((t) => parseInt(t.type, 16) < 0x60).slice(0, 6).map((t) => t.hash) : [];
  const rows = [];
  for (const h of [...txs, ...extraTxs]) {
    const r = await call(url, 'eth_getTransactionReceipt', [h]);
    if (classify(r) !== 'served') { rows.push({ tx: h, ...answer(r) }); continue; }
    const x = r.body.result;
    rows.push({ tx: h, block: parseInt(x.blockNumber, 16), type: x.type, gasUsed: parseInt(x.gasUsed, 16),
      gasUsedForL1: x.gasUsedForL1 !== undefined ? parseInt(x.gasUsedForL1, 16) : 'absent',
      l1BlockNumber: x.l1BlockNumber !== undefined ? parseInt(x.l1BlockNumber, 16) : 'absent',
      effectiveGasPrice: parseInt(x.effectiveGasPrice, 16),
      nonStandardFields: Object.keys(x).filter((k) => !STD_RECEIPT.has(k)) });
  }
  const served = rows.filter((r) => r.gasUsed !== undefined);
  return { endpoint: url, rows,
    gasUsedForL1PresentOnAll: served.length > 0 && served.every((r) => r.gasUsedForL1 !== 'absent'),
    nonZeroL1Component: served.filter((r) => typeof r.gasUsedForL1 === 'number' && r.gasUsedForL1 > 0).length,
    l1NotAboveTotalOnAll: served.every((r) => r.gasUsedForL1 === 'absent' || r.gasUsedForL1 <= r.gasUsed) };
}

const SERVED_PREDICATES = {
  prestateTracer: (e) => e.tracing?.prestateTracer?.class === 'served' && e.tracing.prestateTracer.containsSender && e.tracing.unknownTracerControl.passes,
  prestateTracerAtHeadOnly: (e) => e.tracing?.prestateTracerAtHead?.class === 'served' && e.tracing.prestateTracerAtHead.containsSender
    && e.tracing?.prestateTracer?.class !== 'served',
  prestateTracerDeep: (e) => e.tracing?.prestateTracerDeep?.class === 'served' && e.tracing.prestateTracerDeep.containsSender && e.tracing.unknownTracerControl.passes,
  defaultTracer: (e) => e.tracing?.defaultTracer?.class === 'served' && (e.tracing.defaultTracer.structLogs ?? 0) > 0,
  traceTransaction: (e) => e.tracing?.traceTransaction?.class === 'served',
  traceBlock: (e) => e.tracing?.traceBlock?.class === 'served',
  // host traces: at least one Stylus tx with host calls > 0, AND the EVM control served with 0
  stylusHostTraces: (e) => (e.stylus ?? []).some((r) => r.class === 'served' && r.hostCalls > 0)
    && e.tracing?.stylusTracerOnEvmSample?.class === 'served' && e.tracing.stylusTracerOnEvmSample.hostCalls === 0
    && e.tracing.unknownTracerControl.passes,
};

async function probeNetwork(name) {
  const net = NETWORKS[name];
  const tip = await resolveTip(net);
  const depths = net.depths.map((d) => (typeof d === 'number' ? d : tip - Number(d.slice(4))));
  const sample = await firstContractCall(net.reference, tip - 1000, 50);
  if (!sample) throw new Error(`${name}: no contract call in [tip-1000, tip-950] on ${net.reference}`);
  const deepSample = await firstContractCall(net.reference, net.deepTraceBlock, 50);
  const topic = keccakText(PROGRAM_ACTIVATED_SIG);
  console.error(`${name}: tip ${tip}, sample ${sample.hash}@${sample.block}; discovering Stylus programs…`);
  const discovery = await discoverStylus(net, tip, topic);
  console.error(`${name}: ${discovery.verdict}`);
  const q = { depths, sample, deepSample, stylusTxs: discovery.stylusTxs };
  const feeSamples = await sampleFees(net.reference, sample.block, discovery.stylusTxs.map((t) => t.hash));
  const endpoints = await Promise.all(net.endpoints.map((u) => probeEndpoint(u, net, q).catch((err) => ({ url: u, probeError: err.message }))));

  const live = endpoints.filter((e) => e.chainIdMatches);
  const servedBy = (d) => live.filter((e) => e.archive?.answered.includes(d)).map((e) => e.url);
  // depths where some endpoint served a proof AND it agreed with its flat reads
  const proofAgreedBy = (d) => live.filter((e) => e.depths.some((r) => r.block === d && r.proofAgrees === true)).map((e) => e.url);
  const floorText = (unanswered) => (unanswered.length === 0
    ? 'no floor found: every probed depth answered by at least one endpoint'
    : `shallowest probed depth no endpoint answered: ${Math.max(...unanswered)} (answered above it: ${depths.filter((d) => d > Math.max(...unanswered)).join(', ') || 'none'})`);
  const summary = { };
  for (const [k, pred] of Object.entries(SERVED_PREDICATES)) summary[k] = live.filter(pred).map((e) => e.url);
  // Per tracing arm, the endpoints whose answer neither served nor refused: an empty servedBy
  // list means "refused everywhere" only where this list is empty too.
  const undecided = {};
  for (const arm of ['prestateTracer', 'prestateTracerAtHead', 'prestateTracerDeep', 'defaultTracer', 'stylusTracerOnEvmSample', 'stylusTracerAtHead', 'traceTransaction', 'traceBlock']) {
    undecided[arm] = live.filter((e) => UNDECIDED_CLASSES.has(e.tracing?.[arm]?.class))
      .map((e) => ({ url: e.url, class: e.tracing[arm].class, message: e.tracing[arm].error?.message ?? null }));
  }
  undecided.stylusInvocations = live.flatMap((e) => (e.stylus ?? []).filter((r) => UNDECIDED_CLASSES.has(r.class))
    .map((r) => ({ url: e.url, tx: r.tx, class: r.class, message: r.error?.message ?? null })));
  // Per arm, the endpoints that SERVED but whose answer failed its control. They are in neither
  // servedBy nor undecided, so without this list an empty servedBy would read as "refused".
  const ctlFail = (arm, ok) => live.filter((e) => e.tracing?.[arm]?.class === 'served' && !ok(e.tracing[arm], e))
    .map((e) => ({ url: e.url, answer: e.tracing[arm] }));
  const tracerHonoured = (e) => e.tracing?.unknownTracerControl?.passes === true;
  const controlFailed = {
    prestateTracer: ctlFail('prestateTracer', (a, e) => a.containsSender && tracerHonoured(e)),
    prestateTracerAtHead: ctlFail('prestateTracerAtHead', (a, e) => a.containsSender && tracerHonoured(e)),
    prestateTracerDeep: ctlFail('prestateTracerDeep', (a, e) => a.containsSender && tracerHonoured(e)),
    defaultTracer: ctlFail('defaultTracer', (a) => (a.structLogs ?? 0) > 0),
    stylusTracerOnEvmSample: ctlFail('stylusTracerOnEvmSample', (a, e) => a.hostCalls === 0 && tracerHonoured(e)),
    // the head sample may or may not be a Stylus call, so only the unknown-tracer control applies
    stylusTracerAtHead: ctlFail('stylusTracerAtHead', (_a, e) => tracerHonoured(e)),
    // served on an invocation the logs prove entered WASM, yet no host call: contradicts the log
    stylusInvocations: live.flatMap((e) => (e.stylus ?? []).filter((r) => r.class === 'served' && !(r.hostCalls > 0))
      .map((r) => ({ url: e.url, tx: r.tx, hostCalls: r.hostCalls }))),
  };
  // Where the unknown-method control did not classify `absent`, an `absent` and a `forbidden`
  // answer at that endpoint cannot be told apart; those readings are listed, not interpreted.
  const absentOrForbiddenIndistinct = live.filter((e) => !e.controls.methodAbsentDiscriminates).map((e) => ({
    url: e.url, control: e.controls.unknownMethod.class,
    readings: Object.fromEntries(Object.entries(e.tracing ?? {}).filter(([, a]) => a?.class === 'absent' || a?.class === 'forbidden').map(([k, a]) => [k, a.class])),
  }));
  // Whether an endpoint offers the tracer at all, independent of finding an invocation: any
  // stylusTracer request it served (on the EVM sample, at its head, or on an invocation). An
  // endpoint that also serves the unknown tracer ignores the tracer parameter, so its "served"
  // says nothing about stylusTracer; it is excluded here and listed in controlFailed instead.
  const stylusTracerOffered = live.filter((e) => tracerHonoured(e) && (e.tracing?.stylusTracerOnEvmSample?.class === 'served'
    || e.tracing?.stylusTracerAtHead?.class === 'served' || (e.stylus ?? []).some((r) => r.class === 'served'))).map((e) => e.url);
  const stylusUndecided = undecided.stylusTracerOnEvmSample.length + undecided.stylusTracerAtHead.length + undecided.stylusInvocations.length;
  return {
    chain: name, chainId: net.chainId, caip2: `eip155:${net.chainId}`,
    tipAtProbe: tip, account: net.account, depthsAsked: depths, sample, deepSample, stylusDiscovery: discovery, feeSamples,
    endpoints,
    instance: {
      // over the four flat reads
      floor: floorText(depths.filter((d) => servedBy(d).length === 0)),
      // over depths where at least one endpoint's eth_getProof agreed with its flat reads
      floorProofVerified: floorText(depths.filter((d) => proofAgreedBy(d).length === 0)),
      // cross-endpoint control: every endpoint that answered a depth must report the same balance
      perDepth: depths.map((d) => {
        const vals = live.flatMap((e) => e.depths.filter((r) => r.block === d && !r.refused).map((r) => r.balance));
        return { block: d, answeredBy: servedBy(d), proofAgreedBy: proofAgreedBy(d),
          distinctBalancesAcrossEndpoints: new Set(vals).size,
          endpointsAgree: vals.length < 2 ? 'fewer than two endpoints answered' : new Set(vals).size === 1 };
      }),
      // every probed depth answered and no served proof disagreed; proofVerifiedDepths says at how
      // many of them a proof was served and agreed (0 = the proof control never ran there)
      archiveSources: live.filter((e) => e.archive.answered.length === depths.length && e.archive.proofAgreesAtEveryAnsweredDepth !== false
        && e.archive.balanceControlPasses).map((e) => ({ url: e.url, proofVerifiedDepths: e.archive.proofServedAt.length, of: depths.length })),
      servedBy: summary,
      undecided,
      controlFailed,
      absentOrForbiddenIndistinct,
      stylusTracerOffered,
      stylusHostTraceVerdict: (!discovery.stylusTxs.length
        ? `NOT MEASURED on any endpoint: ${discovery.verdict}`
        : summary.stylusHostTraces.length ? `served by ${summary.stylusHostTraces.join(', ')}`
          : 'no free endpoint served a Stylus host trace for the found invocations')
        + `; stylusTracer served on any request by: ${stylusTracerOffered.join(', ') || 'none'}`
        + (stylusUndecided ? `; ${stylusUndecided} stylusTracer answer(s) undecided (see undecided)` : ''),
    },
  };
}

async function main() {
  for (const [msg, want] of KECCAK_VECTORS) {
    if (keccakText(msg) !== want) { console.error(`keccak self-check failed on ${JSON.stringify(msg)}`); return 1; }
  }
  const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
  const which = arg('network', 'all');
  const outFile = arg('out', 'tools/chain/measurements/arbitrum-endpoint-capability.json');
  const names = which === 'all' ? Object.keys(NETWORKS) : [which];
  if (names.some((n) => !NETWORKS[n])) { console.error(`unknown --network ${which}`); return 2; }
  const self = fileURLToPath(import.meta.url);
  let parent = null; let committed = null;
  const dir = fileURLToPath(new URL('.', import.meta.url));
  try {
    parent = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    // committed = the probe's bytes equal HEAD's copy of it (no staged or unstaged change, tracked)
    const changed = execFileSync('git', ['-C', dir, 'status', '--porcelain', '--', self], { encoding: 'utf8' }).trim();
    committed = changed === '';
  } catch { /* not a checkout */ }
  const networks = [];
  for (const n of names) networks.push(await probeNetwork(n));
  const doc = {
    format: 'blocktracer/arbitrum-endpoint-probe@1',
    measuredAt: new Date().toISOString(),
    measuredBy: 'tools/chain/arbitrum-endpoint-probe.mjs',
    probe: { parentCommit: parent, sha256: createHash('sha256').update(readFileSync(self)).digest('hex'), committedAtParent: committed,
      note: committed ? 'the probe file was committed at parentCommit when this ran'
        : 'the probe file was not committed at parentCommit when this ran; the commit carrying a file with this sha256 is the probe that produced it' },
    networks,
  };
  writeFileSync(outFile, `${JSON.stringify(doc, null, 1)}\n`);
  console.log(`wrote ${outFile}`);
  for (const nw of networks) {
    console.log(`${nw.chain} (tip ${nw.tipAtProbe}): floor: ${nw.instance.floor}`);
    console.log(`  proof-verified floor: ${nw.instance.floorProofVerified}`);
    console.log(`  stylus: ${nw.stylusDiscovery.verdict}; host traces: ${nw.instance.stylusHostTraceVerdict}`);
    for (const e of nw.endpoints) {
      if (!e.chainIdMatches) { console.log(`  ${e.url}: ${e.probeError ?? (e.reachable ? `wrong chain ${e.chainId}` : `unreachable ${JSON.stringify(e.chainId)}`)}`); continue; }
      const t = e.tracing;
      console.log(`  ${e.url}: depths ${e.archive.answered.length}/${nw.depthsAsked.length} proofAgrees ${e.archive.proofAgreesAtEveryAnsweredDepth}; `
        + `prestate ${t.prestateTracer.class} (head ${t.prestateTracerAtHead.class}) default ${t.defaultTracer.class} stylus(evm) ${t.stylusTracerOnEvmSample.class} `
        + `trace_tx ${t.traceTransaction.class} trace_block ${t.traceBlock.class} bogusTracer ${t.unknownTracerControl.class} `
        + `control ${e.controls.unknownMethod.class}; stylus txs [${e.stylus.map((r) => `${r.class}${r.hostCalls !== undefined ? `:${r.hostCalls}` : ''}`).join(' ')}]`);
    }
  }
  return 0;
}

// Run only as a program: importing this module (for keccak256) must not start a network probe
// that overwrites the committed measurement.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((rc) => process.exit(rc), (err) => { console.error(`arbitrum-endpoint-probe: ${err.stack}`); process.exit(1); });
}
