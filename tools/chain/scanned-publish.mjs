#!/usr/bin/env node
// scanned-publish.mjs — run `blocktracer-publish` behind a container scan of exactly the
// tree it is about to publish (SEC-962).
//
// Static-Site-Architecture §2.1a, "The publish runs the container scan itself":
// `blocktracer-publish` switches a chain only behind a passing scan verdict bound to the
// generation it switches to (`--container-scan-verdict FILE`, written by
// `tools/chain/check-served-trees.mjs --verdict-out FILE`). Every caller in this
// repository that runs the publisher — the followers (`ingest-range.mjs`,
// `eth-ingest-range.mjs`), the proofs (`eth-publish-proof.sh`, `eth-coverage-proof.sh`),
// `scripts/go-live.sh` and the `publish` recipe — runs it through this file, so there is
// one implementation of "scan, then publish with the verdict" and not one per caller.
//
//   node tools/chain/scanned-publish.mjs [--publish-bin BIN] [--live-copy DIR]
//        [--scan-cache DIR] [--scan-only VERDICT] -- <blocktracer-publish arguments>
//
// `--scan-only VERDICT` runs the same scan for the same publisher arguments, writes the
// verdict to VERDICT and runs no publisher: for a caller that must run the publisher
// itself (`eth-publish-proof.sh` traces exactly the publisher's renames) and then passes
// `--container-scan-verdict VERDICT` to it. The scan is the one this file runs.
//
// THE LIVE COPY. The check reads the tree the upload lays over what the origin serves now
// (`--pointer-targets`), and it refuses without one:
//
//  * `--backend local --dest D`: the store IS the origin, a directory, so it is its own
//    live copy, read in place (created empty when it does not exist yet). A chain whose
//    `d/{chain}/current.json` the store does not hold is not served by that origin, which
//    is a fact about the origin and not about a copy of it, so it is checked as a new
//    chain (`check-served-trees.mjs --new-chain`): the upload must build it.
//  * `--backend s3|r2`: the bucket is read through a staged copy of its data plane
//    (`tools/chain/stage-live-data-plane.sh BUCKET ENDPOINT DIR`), passed as
//    `--live-copy DIR`. Without one this REFUSES before anything runs: there is no form
//    that skips the scan. A chain the copy lacks is new only when the publish says so
//    itself (`--chain C --allow-new-chain`); a stage that dropped a chain is not a new
//    chain.
//
// The check's output goes to stderr; the publisher's stdout and stderr pass through
// unchanged, so a caller that parses the publisher's report reads the same lines. The
// verdict lives in a private temporary directory for the length of the publish.
//
// Exit status: the publisher's own (0, or its refusal; 4 is its "re-run" status) when the
// scan passed; otherwise the scan's: 1 when it found something (nothing is published), 2
// when it refused to run or this file's own usage is wrong (nothing is published).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main as checkServedTrees, siteRegistry } from './check-served-trees.mjs';
import { defaultPublishBin, publishBinRefusal } from './lib/publish-bin.mjs';

/**
 * The publisher flags that take a value (`blocktracer_publish.nim` `valueFlags`), and the
 * two removed scan inputs, read only so that `scanArgsFor` can refuse them.
 */
const PUBLISH_VALUE_FLAGS = new Set(['tree', 't', 'backend', 'b', 'dest', 'd', 'bucket', 'endpoint',
  'prefix', 'chain', 'c', 'writer', 'w', 'declared-globals', 'base-generation', 'overwrite-pages',
  'parallelism', 'transfer-concurrency', 'forget-sitemap-part', 'reason', 'drops',
  'container-scan-verdict', 'report', 'private-path-patterns', 'private-path-allowlist']);

/**
 * The publisher's own arguments, read the way it reads them (`--flag value`, `--flag=value`,
 * `--flag:value`): `{values: {flag: value}, flags: Set}`. Only what this file needs is used.
 */
export function readPublishArgs(argv) {
  const values = {};
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-')) continue;
    const body = a.replace(/^--?/, '');
    const m = body.match(/^([^=:]+)[=:](.*)$/);
    if (m) { values[m[1]] = m[2]; continue; }
    if (PUBLISH_VALUE_FLAGS.has(body)) { values[body] = argv[i + 1] ?? ''; i++; } else flags.add(body);
  }
  const v = (long, short) => values[long] ?? (short ? values[short] : undefined);
  return {
    tree: v('tree', 't'), backend: v('backend', 'b') ?? 'local', dest: v('dest', 'd'),
    chain: v('chain', 'c'), allowNewChain: flags.has('allow-new-chain'),
    verdict: v('container-scan-verdict'), drops: v('drops'),
    patterns: v('private-path-patterns'), allowlist: v('private-path-allowlist'),
    forget: v('forget-sitemap-part'),
  };
}

/**
 * The check's arguments for publishing `p` (from `readPublishArgs`), or `{refused}` naming
 * why the scan cannot run. `liveCopy` is the staged copy a bucket publish is checked against.
 */
export function scanArgsFor(p, { liveCopy = '', verdictOut, cache }) {
  // The publisher's scan reads only the committed patterns and allow-list, and refuses
  // these options by name; so does this file, before anything runs.
  for (const [flag, v] of [['--private-path-patterns', p.patterns], ['--private-path-allowlist', p.allowlist]]) {
    if (v !== undefined) {
      return { refused: `${flag} was removed: the container scan reads only the committed `
        + 'tools/chain/private-path-patterns.json and private-path-allowlist.json' };
    }
  }
  if (p.verdict) {
    return { refused: 'the publisher arguments already name a --container-scan-verdict; this '
      + 'file produces the verdict for the tree it publishes and passes no other' };
  }
  if (!p.tree || !existsSync(p.tree)) return { refused: '--tree must name the tree to publish' };
  let live;
  const newChains = [];
  if (p.backend === 'local') {
    if (!p.dest) return { refused: 'a local publish needs --dest DIR' };
    if (liveCopy && resolve(liveCopy) !== resolve(p.dest)) {
      return { refused: `--live-copy ${liveCopy} is not the local store ${p.dest}, which is its own live copy` };
    }
    live = p.dest;
    mkdirSync(live, { recursive: true });
    const reg = siteRegistry(p.tree);
    const chains = reg && reg.chains && typeof reg.chains === 'object' ? Object.keys(reg.chains) : [];
    for (const c of chains.sort()) {
      if (!existsSync(join(live, 'd', c, 'current.json'))) newChains.push(c);
    }
  } else if (p.backend === 's3' || p.backend === 'r2') {
    if (!liveCopy) {
      return { refused: `a ${p.backend} publish is checked against a staged copy of the bucket's `
        + 'data plane, and none was given: stage one with tools/chain/stage-live-data-plane.sh '
        + 'BUCKET ENDPOINT DIR and pass --live-copy DIR. The scan is never skipped.' };
    }
    live = liveCopy;
    if (p.chain && p.allowNewChain) newChains.push(p.chain);
  } else {
    return { refused: `unknown --backend '${p.backend}'` };
  }
  const args = ['--site', p.tree, '--origin', live, '--pointer-targets', live,
    '--verdict-out', verdictOut, '--cache', cache];
  if (p.chain) args.push('--chain', p.chain);
  for (const c of newChains) args.push('--new-chain', c);
  // The publish judges the verdict against the files it is given; the scan reads the same ones.
  if (p.drops) args.push('--drops', p.drops);
  return { args };
}

/**
 * Scan the tree `publishArgv` publishes, then run `publishBin` with the verdict. Returns the
 * exit status (see the header). `check` is check-served-trees' `main`.
 */
export async function scannedPublish({ publishBin, publishArgv, liveCopy = '', cache, scanOnly = '',
                                       check = checkServedTrees, log = (m) => console.error(m) }) {
  const p = readPublishArgs(publishArgv);
  // `--forget-sitemap-part` switches no chain and reads no tree: nothing to scan.
  if (p.forget) {
    return spawnSync(publishBin, publishArgv, { stdio: 'inherit' }).status ?? 2;
  }
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'scanned-publish-'));
  try {
    const verdictOut = scanOnly || join(dir, 'container-scan-verdict.json');
    const s = scanArgsFor(p, { liveCopy, verdictOut,
      cache: cache ?? join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? tmpdir(), '.cache'),
        'blocktracer', 'served-trees') });
    if (s.refused) {
      log(`scanned-publish: REFUSED: ${s.refused}`);
      return 2;
    }
    const code = await check(s.args);
    if (code !== 0) {
      log(`scanned-publish: the container scan of ${p.tree} did not pass (exit ${code}); nothing was published`);
      return code === 2 ? 2 : 1;
    }
    if (scanOnly) return 0;
    const r = spawnSync(publishBin, [...publishArgv, '--container-scan-verdict', verdictOut], { stdio: 'inherit' });
    if (r.error) {
      log(`scanned-publish: could not run '${publishBin}': ${r.error.message}`);
      return 2;
    }
    return r.status ?? 2;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The command line: `[--publish-bin BIN] [--live-copy DIR] [--scan-cache DIR] [--scan-only V] -- ARGS…`. */
export function parseCli(argv) {
  const sep = argv.indexOf('--');
  if (sep < 0) throw new Error('the publisher arguments follow `--`');
  const own = argv.slice(0, sep);
  const o = { publishBin: defaultPublishBin(), liveCopy: '', cache: undefined, scanOnly: '',
             publishArgv: argv.slice(sep + 1) };
  for (let i = 0; i < own.length; i++) {
    const take = () => { if (i + 1 >= own.length) throw new Error(`${own[i]} needs a value`); return own[++i]; };
    switch (own[i]) {
      case '--publish-bin': o.publishBin = take(); break;
      case '--live-copy': o.liveCopy = take(); break;
      case '--scan-cache': o.cache = take(); break;
      case '--scan-only': o.scanOnly = take(); break;
      default: throw new Error(`unknown argument ${own[i]}`);
    }
  }
  return o;
}

/** The argv a caller spawns `node` with to publish through this file. */
export function scannedPublishArgv({ publishBin, liveCopy = '', publishArgv }) {
  const argv = [fileURLToPath(import.meta.url), '--publish-bin', publishBin];
  if (liveCopy) argv.push('--live-copy', liveCopy);
  return [...argv, '--', ...publishArgv];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let o;
  try { o = parseCli(process.argv.slice(2)); } catch (e) {
    console.error(`scanned-publish: ${e.message}\nusage: scanned-publish.mjs [--publish-bin BIN] `
      + '[--live-copy DIR] [--scan-cache DIR] [--scan-only VERDICT] -- <blocktracer-publish arguments>');
    process.exit(2);
  }
  // Before the scan runs: a missing in-repo publisher (lib/publish-bin.mjs).
  const noPublisher = publishBinRefusal(o.publishBin, { publishes: !o.scanOnly });
  if (noPublisher) { console.error(`scanned-publish: REFUSED: ${noPublisher}`); process.exit(2); }
  process.exitCode = await scannedPublish(o);
}
