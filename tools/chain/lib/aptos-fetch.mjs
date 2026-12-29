// aptos-fetch.mjs — the FETCH phase of an Aptos capture: every REST answer a capture of a
// window will ask for, recorded into a transcript ahead of the replay, paced and resumable.
//
// WHY A SEPARATE PHASE. The archive (`https://archive.mainnet.aptoslabs.com`) is anonymous
// and rate-limited: 40,000 compute units per 300 s, answered with a 429 that carries no
// `retry-after`, measured at one about every fifty requests at 33–36 a minute
// (`measurements/aptos-yield-windows.json`). A capture of the five pinned windows asks it
// about 24,000 things. So the network-bound part runs on its own, slowly and unattended,
// and the replay that follows runs from the transcript with `--transcript DIR`, offline:
// it never sees the network or a 429.
//
// WHAT HAS TO BE ASKED, AND HOW IT IS FOUND. A capture of a window reads, through one
// REST base: the ledger info, the block below the window and every block in it
// (`capture-aptos-range.mjs`); every state value `aptos move replay` reads at V−1; each
// module the trace ENTERED, as JSON at V−1 (the recorder's own fetch, by curl, so with
// `Accept: */*`); and the package registry of each entered module's account and of its
// packages' dependencies, in BCS at V−1 (`lib/aptos-source.mjs`). The state reads are
// known only by running the CLI, and the CLI's tracing is what makes a trace hundreds of
// megabytes, so this phase runs `aptos move replay` WITHOUT `--trace` through the record
// proxy. The modules a trace enters are known only from the trace; every one of them was
// LOADED, and every module the VM loads is a state read of an access path whose path is
// `Code(ModuleId)`. So the modules are read back out of the state keys the CLI asked
// for — a superset of the entered ones (by about a fifth on the committed window) — and
// asked for exactly as the recorder will ask for them, as are their accounts' registries.
// A read the traced replay makes and this phase did not is a counted MISS there, never a
// silent network read.
//
// RESUMABLE. The proxy writes every answer as it arrives and serves what it holds; a
// progress file per window (`<root>/<from>-<to>.progress.json`) names each user
// transaction whose reads are complete, and a restart skips them. Before each transaction
// the free space under `freePath` is read, and the run stops cleanly below the floor.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { blockHeader, blockWithTransactions, ledgerInfo } from './aptos-rest.mjs';
import { isUserTransaction } from './aptos-producer-facts.mjs';
import { normalizeAddress, packageRegistryAt } from './aptos-source.mjs';
import { startTranscriptServer, writeFileAtomic } from '../aptos-rest-transcript.mjs';
import { REPLAY_MISMATCH } from '../produce-aptos-snapshot.mjs';

export const PROGRESS_FORMAT = 'blocktracer/aptos-fetch-progress@1';
export const ARCHIVE = 'https://archive.mainnet.aptoslabs.com';

/**
 * A replay that failed for a reason the run has and the chain does not: the CLI's REST
 * client gave up on a request while the proxy was still pacing or backing off. Rerun, and
 * the transcript serves everything the last attempt completed.
 */
export const TRANSIENT_CLI = /error sending request for url \(http:\/\/127\.0\.0\.1[^)]*\): (?:operation timed out|error sending request|connection closed)|Per anonymous IP rate limit exceeded/;

/** The state version a transaction at `version` read: the ledger after V−1. */
export const stateVersionOf = (version) => (BigInt(version) - 1n).toString();

function uleb(buf, at) {
  let v = 0;
  let shift = 0;
  for (;;) {
    if (at >= buf.length) throw new Error('state key: truncated ULEB128');
    const b = buf[at++];
    v += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [v, at];
    shift += 7;
    if (shift > 28) throw new Error('state key: ULEB128 too long');
  }
}

/**
 * A BCS `StateKey` (aptos-types `StateKeyInner`) read far enough to say whether it names a
 * module: `AccessPath { address: [u8; 32], path: Vec<u8> }` (tag 0) whose `path` is BCS
 * `Path::Code(ModuleId { address, name })` (tag 0). Anything else is `{ kind: 'other' }`.
 */
export function decodeStateKey(hex) {
  const buf = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  if (buf.length < 34 || buf[0] !== 0) return { kind: 'other' };
  const [len, p] = uleb(buf, 33);
  if (p + len !== buf.length) throw new Error('state key: access path length disagrees');
  const path = buf.subarray(p);
  if (path[0] !== 0) return { kind: 'other' };
  if (path.length < 34) throw new Error('state key: truncated module id');
  const address = path.subarray(1, 33).toString('hex');
  const [n, q] = uleb(path, 33);
  if (q + n !== path.length) throw new Error('state key: module name length disagrees');
  return { kind: 'code', address, name: path.subarray(q).toString('utf8') };
}

/** The modules a transaction loaded: the `Code` state keys read at its state version. */
export function loadedModules(records, version) {
  const want = `/v1/experimental/state_values/raw?ledger_version=${stateVersionOf(version)}`;
  const out = new Map();
  for (const r of records) {
    if (r.request.path !== want || !r.request.body) continue;
    const { key } = JSON.parse(Buffer.from(r.request.body, 'base64').toString('utf8'));
    const k = decodeStateKey(key);
    if (k.kind === 'code') out.set(`${k.address}::${k.name}`, { address: k.address, name: k.name });
  }
  return [...out.values()].sort((a, b) => (`${a.address}::${a.name}` < `${b.address}::${b.name}` ? -1 : 1));
}

/**
 * Ask, through `base`, what the recorder and the source provider will ask for a
 * transaction that loaded `modules`: each module's JSON at V−1, as the recorder's curl
 * asks it (`/v1/accounts/0x<64 hex>/module/<name>?ledger_version=V−1`, curl's default `Accept`), and
 * the package registry of each module's account and, through the dependencies of every
 * package holding one of them, of every account those reach — by the source provider's
 * own `packageRegistryAt`, so the request is the one it makes. Returns the counts.
 */
export async function prefetchForRecorder({ base, version, modules, fetchImpl = fetch }) {
  const sv = stateVersionOf(version);
  let moduleReads = 0;
  for (const m of modules) {
    const url = `${base}/v1/accounts/0x${normalizeAddress(m.address)}/module/${m.name}`
      + `?ledger_version=${sv}`;
    const res = await fetchImpl(url, { headers: { accept: '*/*' } });
    await res.arrayBuffer();
    // 404 is an answer and is kept; the proxy answers 502 only when it gave up.
    if (res.status >= 500) throw new Error(`GET ${url} answered ${res.status}`);
    moduleReads++;
  }
  const registries = new Map();
  const registryOf = async (account) => {
    const a = normalizeAddress(account);
    if (!registries.has(a)) {
      registries.set(a, await packageRegistryAt(base, a, sv, { fetchImpl, retries: 0 }));
    }
    return registries.get(a);
  };
  const seen = new Set();
  const visit = async (account, pkg) => {
    const id = `${normalizeAddress(account)}::${pkg.name}`;
    if (seen.has(id)) return;
    seen.add(id);
    for (const dep of pkg.deps) {
      const reg = await registryOf(dep.account);
      const q = reg?.packages.find((x) => x.name === dep.packageName);
      if (q) await visit(dep.account, q);
    }
  };
  for (const account of [...new Set(modules.map((m) => normalizeAddress(m.address)))]) {
    const reg = await registryOf(account);
    const names = new Set(modules.filter((m) => normalizeAddress(m.address) === account)
      .map((m) => m.name));
    for (const pkg of reg?.packages ?? []) {
      if (pkg.modules.some((x) => names.has(x.name))) await visit(account, pkg);
    }
  }
  return { moduleReads, registryReads: registries.size };
}

/** `aptos move replay` without `--trace`, logged; resolves to `{ code, log }`. */
export function aptosReplayRunner(aptos, workRoot) {
  return ({ base, version }) => new Promise((done, fail) => {
    const cwd = join(workRoot, 'fetch', String(version));
    mkdirSync(cwd, { recursive: true });
    const child = spawn(aptos, ['move', 'replay', '--network', base, '--txn-id', String(version)],
                        { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => chunks.push(d));
    child.on('error', fail);
    child.on('close', (code) => {
      const log = Buffer.concat(chunks);
      writeFileSync(join(cwd, 'run.log'), log);
      done({ code, log: log.toString('utf8') });
    });
  });
}

/** Free bytes available to this user on the filesystem holding `path`. */
export const freeBytesAt = (path) => () => {
  const s = statfsSync(path);
  return s.bavail * s.bsize;
};

function readProgress(path, window, upstream) {
  if (existsSync(path)) {
    const p = JSON.parse(readFileSync(path, 'utf8'));
    if (p.format !== PROGRESS_FORMAT || p.window.join('-') !== window.join('-')) {
      throw new Error(`${path} is not the progress of window ${window.join('-')}`);
    }
    return p;
  }
  return { format: PROGRESS_FORMAT, window, upstream, blocksFetched: false, done: {} };
}

/**
 * Fetch one window into `<root>/<from>-<to>/` through a record proxy to `upstream`.
 *
 *   runReplay      ({base, version}) → {code, log}: the CLI, or a test's stand-in
 *   freeBytes      () → bytes free; read before each transaction
 *   minFreeBytes   the floor: below it the run stops cleanly (`stopped: 'disk-floor'`)
 *   noReplay       read the ledger and the blocks only
 *   maxStalled     consecutive transient CLI failures with no new answer before giving up
 *   proxyOptions   passed to `startTranscriptServer` (pacing, retry policy)
 */
export async function fetchWindow({ window, root, upstream, runReplay = null,
                                    freeBytes = () => Infinity, minFreeBytes = 0,
                                    noReplay = false, maxStalled = 3, proxyOptions = {},
                                    log = () => {} }) {
  const [lo, hi] = window;
  const dir = join(root, `${lo}-${hi}`);
  const progressPath = join(root, `${lo}-${hi}.progress.json`);
  mkdirSync(dir, { recursive: true });
  const progress = readProgress(progressPath, window, upstream);
  const result = { window, stopped: null, completed: 0, skipped: 0, user: 0, outcomes: {} };
  // The floor is read before ANY work too, so a run that cannot start now (exit 75 in the
  // CLI) does not first spend upstream budget on the ledger and the blocks.
  const freeAtStart = freeBytes();
  if (freeAtStart < minFreeBytes) {
    log(`NOT STARTING window ${lo}-${hi}: ${freeAtStart} bytes free, below the floor of `
      + `${minFreeBytes}; rerun to continue`);
    result.stopped = 'disk-floor';
    return result;
  }
  const save = () => writeFileAtomic(dir, progressPath, `${JSON.stringify(progress, null, 1)}\n`);
  const proxy = await startTranscriptServer({ mode: 'record', dir, upstream, log, ...proxyOptions });
  const base = proxy.url;
  try {
    const opts = { retries: 0 };
    const ledger = await ledgerInfo(base, opts);
    if (lo > hi || hi > ledger.blockHeight || lo < ledger.oldestBlockHeight) {
      throw new Error(`window ${lo}..${hi} is not inside ${ledger.oldestBlockHeight}..${ledger.blockHeight}`);
    }
    await blockHeader(base, lo - 1, opts);
    const blocks = [];
    for (let h = lo; h <= hi; h++) blocks.push(await blockWithTransactions(base, h, opts));
    progress.blocksFetched = true;
    save();
    const user = blocks.flatMap((b) => b.transactions.filter(isUserTransaction));
    result.user = user.length;
    if (noReplay) return result;
    if (!runReplay) throw new Error('fetchWindow needs runReplay unless noReplay');
    for (const tx of user) {
      const version = String(tx.version);
      if (progress.done[version]) { result.skipped++; continue; }
      const free = freeBytes();
      if (free < minFreeBytes) {
        log(`STOPPING before version ${version}: ${free} bytes free, below the floor of `
          + `${minFreeBytes}; rerun to continue`);
        result.stopped = 'disk-floor';
        return result;
      }
      let outcome = null;
      let stalled = 0;
      for (let attempt = 1; outcome === null; attempt++) {
        const before = proxy.stats();
        const { code, log: out } = await runReplay({ base, version });
        // The CLI may have given up on reads the proxy is still waiting for; they finish
        // and are kept before the next attempt is judged against them.
        await proxy.idle();
        const after = proxy.stats();
        if (after.failures > before.failures) {
          throw new Error(`version ${version}: the proxy gave up on an upstream request (see `
            + 'its GAVE UP line); stopping rather than recording a replay that read a failure');
        }
        if (code === 0) outcome = 'replayed';
        else if (out.includes(REPLAY_MISMATCH)) outcome = 'divergent';
        else if (after.calls > before.calls || TRANSIENT_CLI.test(out)) {
          // A failed attempt that still drew new answers, or that names a timeout against
          // the proxy, may have failed only because a read was slow: run it again, and the
          // transcript serves everything it reached. Judged by GROWTH as well as by the
          // message, so a timeout worded differently from `TRANSIENT_CLI` still cannot mark
          // a transaction complete while its reads are not.
          stalled = after.calls > before.calls ? 0 : stalled + 1;
          if (stalled >= maxStalled) {
            throw new Error(`version ${version}: ${stalled} attempt(s) in a row timed out without `
              + 'a new answer; the upstream is not answering');
          }
          log(`version ${version}: attempt ${attempt} failed (exit ${code}) with `
            + `${after.calls - before.calls} new answer(s); running it again`);
        } else {
          // The same failure from a transcript that answered every read: not a fact about
          // the run, and the traced replay will fail the same way and judge it. Its reads
          // are as complete as the CLI gets.
          outcome = 'cli-failed';
          progress.failures = { ...(progress.failures ?? {}),
                                [version]: `exit ${code}: ${out.slice(-600)}` };
        }
      }
      const modules = loadedModules(proxy.records(), version);
      const pre = await prefetchForRecorder({ base, version, modules });
      await proxy.idle();
      if (proxy.stats().failures > 0) {
        throw new Error(`version ${version}: the proxy gave up on an upstream request`);
      }
      progress.done[version] = { outcome, modulesLoaded: modules.length, ...pre,
                                 at: new Date().toISOString() };
      save();
      result.completed++;
      result.outcomes[outcome] = (result.outcomes[outcome] ?? 0) + 1;
      log(`version ${version}: ${outcome}; ${modules.length} module(s) loaded, `
        + `${pre.registryReads} registr(ies); ${proxy.stats().calls} answer(s) held`);
    }
    return result;
  } finally {
    const s = await proxy.close();
    result.proxy = { calls: s.calls, upstreamRequests: s.upstreamRequests,
                     rateLimited: s.rateLimited, serverErrors: s.serverErrors,
                     transportErrors: s.transportErrors, failures: s.failures,
                     waitedMs: s.waitedMs };
  }
}
