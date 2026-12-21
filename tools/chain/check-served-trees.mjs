#!/usr/bin/env node
// Check the trees a new client will serve, BEFORE the upload (SEC-962).
//
// Static-Site-Architecture.md §2.1a, "A client is not shipped ahead of the pointers
// it reads": before a publish ships a client that applies the class-decision rule,
// it checks the generation each chain in the client's registry currently serves,
// through that origin's `/d/{chain}/current.json`. Source-Resolution.md §4.4,
// "Blocktracer's current list decides": every published `/t/**/trace.ct` is scanned
// against the current decision on every deploy.
//
//   node tools/chain/check-served-trees.mjs --site DIR --origin URL|DIR \
//        --pointer-targets DIR [--cache DIR] [--drops FILE] [--helper BIN]
//        [--private-path-patterns FILE] [--private-path-allowlist FILE]
//        [--verdict-out FILE] [--new-chain C]...
//   node tools/chain/check-served-trees.mjs --origin URL|DIR --chain C \
//        --generation G --upload-tree DIR --pointer-targets DIR …
//
// The first form checks every chain in the registry of the tree about to be
// uploaded (`--site`); the second checks one chain, whose generation `G` this
// upload makes current. `--upload-tree` is `--site` by another name. It reads the
// origin and two local directories and WRITES NOTHING to any origin.
//
// `--pointer-targets` IS REQUIRED, on every deploy. It is a staged copy of what the
// origin serves now (`tools/chain/stage-live-data-plane.sh`), and the drop rule, the
// pointer check over the origin as the upload leaves it and the unchanged-trace check
// all read it. There is no form that checks the upload alone: the check refuses, by
// name and with exit 2, when the flag is missing, when the directory does not exist,
// and when it lacks `d/{chain}/current.json` for any chain in the client's registry,
// because a directory without the pointers the origin serves is not a staged live copy
// and every rule that reads it would pass against absence.
//
// `--new-chain C` (repeatable) is the one exception, for the first publish of a chain:
// the live copy need not hold `d/C/current.json`, and in exchange the origin must answer
// that it does not serve C (a finding otherwise: an origin that serves C has a pointer a
// live copy without it lost) and the upload must build C's generation (rule 1 below).
// `tools/chain/scanned-publish.mjs` passes it for a chain the local store a publish writes
// into does not serve, and for a bucket publish's `--chain C --allow-new-chain`.
//
// For each chain:
//
//  1. THE SERVED GENERATION. The origin's `d/{chain}/current.json` must be
//     readable; an origin that does not answer, or answers with something that is
//     not a pointer, fails the check. A chain the origin does not serve yet passes
//     only when this upload builds it.
//  2. THE MARKER. The generation the chain will serve must be REBUILT BY THIS
//     UPLOAD (the upload carries its `summary.json`) or STATE THE MARKER
//     (`summary.json` `sourceDecision: "class-decision@1"`). A generation carries
//     the marker for real only when every generation its root reads shards from
//     states it too: a delta inherits the marker only from a marked base. A
//     generation rebuilt here counts only when its own summary states the marker,
//     because a delta rebuilt over an unmarked base carries that base's pointers
//     forward unread.
//  3. THE TREES (`src/blocktracer_served_trees.nim`, built against the pinned
//     trace-format library): the deploy-time pointer check over the origin as the
//     upload leaves it, the drop rule against `tools/chain/source-display-drops.json`,
//     a full decode and scan of every container of a judged chain in the site and in
//     `--pointer-targets` (a copy of what the origin serves now), and byte equality
//     of `positions.json`, `calltrace.json` and `instructions.json` for a trace
//     address both trees hold. A value text is private-path-shaped when a pattern of
//     `tools/chain/private-path-patterns.json` (or `--private-path-patterns FILE`)
//     matches it; the helper reads that file at run time and refuses the run, with
//     exit 2, when it is missing or malformed. Every text of every container is
//     matched, and so is every string of every served transaction-facts object.
//     The one exception is the upstream allow-list's,
//     `tools/chain/private-path-allowlist.json` (or `--private-path-allowlist
//     FILE`): the exact paths a pinned third-party release carries in its own debug
//     information, excused per path, only in a container's path table (or a facts
//     object's `native.replay.artifacts[i].sources`), only when the served facts
//     resolve the class to that release with no other contract positioned, and
//     never for a class the current decision withholds. The helper reads that file
//     too, and refuses the run when it is missing or malformed.
//  4. THE TRACES AND THE FACTS (the same helper): every trace directory holds a
//     manifest stating a chain and a tx that derive a key and naming a container the
//     directory holds; every facts object sits at the path its tx derives
//     (`shards.txFactsPath`); and a transaction whose facts withhold its source
//     (`native.replay.sourceWithheld`, or any `artifacts[].bindingRefusal`) shows
//     none anywhere: no bundle, position, source-level claim or source path, no
//     debug data in its own containers, call trace or listing, and no refused
//     class's pointer naming a bundle.
//
// THE VERDICT THE PUBLISH IS BOUND TO (`--verdict-out FILE`). Static-Site-Architecture
// §2.1a, "The publish runs the container scan itself": `blocktracer-publish` switches a
// chain only behind a passing scan verdict for exactly the generation it switches to
// (`--container-scan-verdict FILE`, `publisher.containerScanVerdictFindings`). This
// check writes that document when it completes, whether it passed or not:
// `{format, verdict: "pass"|"fail", findings, checkerVersion,
// privatePathPatternsSha256, privatePathAllowlistSha256, generations: {chain: gen},
// containers: {key: "sha256:…"}}` — the generation each checked chain will serve, and
// the digest of every container the scan judged. A refused run (exit 2) writes none,
// and a file already at that path is removed first, so a stale verdict never survives
// a run that could not judge.
//
// Exit 0 when every check passes, 1 on a finding, 2 on a usage error, a refused
// `--pointer-targets`, a refused pattern file or a refused allow-list.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOURCE_DECISION_RULE = 'class-decision@1';
/** The verdict document's format, `publisher.ContainerScanVerdictFormat`. */
export const CONTAINER_SCAN_VERDICT_FORMAT = 'blocktracer/container-scan-verdict@1';
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');

/** The generations a generation root reads shards from, by the `d/{chain}/g/{gen}/` paths it lists. */
export function generationsReadBy(root, chain) {
  const gens = new Set();
  const prefix = `d/${chain}/g/`;
  const walk = (v) => {
    if (typeof v === 'string') {
      const i = v.indexOf(prefix);
      if (i >= 0) {
        const g = v.slice(i + prefix.length).split('/')[0];
        if (g) gens.add(g);
      }
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(root);
  return [...gens].sort();
}

/**
 * A reader over an origin: an `https://…` base or a local directory. Each answer is
 * `{state: 'found', json}`, `{state: 'absent'}` (the origin answered 404, or the
 * directory holds no such file) or `{state: 'unreachable', why}`.
 */
export function originReader(origin, { timeoutMs = 30000, fetchImpl = globalThis.fetch } = {}) {
  if (/^https?:\/\//.test(origin)) {
    const base = origin.replace(/\/+$/, '');
    return async (rel) => {
      let res;
      try {
        res = await fetchImpl(`${base}/${rel}`, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
      } catch (e) {
        return { state: 'unreachable', why: `${rel}: ${e.message}` };
      }
      if (res.status === 404) return { state: 'absent' };
      if (!res.ok) return { state: 'unreachable', why: `${rel}: HTTP ${res.status}` };
      try { return { state: 'found', json: JSON.parse(await res.text()) }; } catch (e) {
        return { state: 'unreachable', why: `${rel}: not JSON (${e.message})` };
      }
    };
  }
  return async (rel) => {
    const p = join(origin, rel);
    if (!existsSync(p)) return { state: 'absent' };
    try { return { state: 'found', json: JSON.parse(readFileSync(p, 'utf8')) }; } catch (e) {
      return { state: 'unreachable', why: `${rel}: ${e.message}` };
    }
  };
}

const readLocal = (dir, rel) => {
  const p = join(dir, rel);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return undefined; }
};

/**
 * Why `live` is not a staged live copy for `chains`, or `[]`: it must be a directory, and hold
 * `d/{chain}/current.json` for every chain the client being deployed reads.
 */
export function liveCopyRefusals(live, chains, newChains = []) {
  if (!existsSync(live) || !statSync(live).isDirectory()) {
    return [`--pointer-targets ${live} does not exist; stage the live data plane first`];
  }
  const missing = chains.filter((c) => !newChains.includes(c)
    && !existsSync(join(live, 'd', c, 'current.json')));
  return missing.length === 0 ? [] : [`--pointer-targets ${live} is not a staged live copy: it holds `
    + `no d/{chain}/current.json for ${missing.join(', ')}`];
}

/** The site's chain registry (`registry/chains.v*.json`), or null. */
export function siteRegistry(site) {
  const dir = join(site, 'registry');
  if (!existsSync(dir)) return null;
  const f = readdirSync(dir).find((n) => /^chains\.v\d+\.json$/.test(n));
  return f ? readLocal(dir, f) : null;
}

/**
 * Rules 1 and 2 for one chain: which generation it will serve, and whether that
 * generation is rebuilt here or carries the marker. Returns `{generation, rebuilt,
 * findings}`; `findings` are strings.
 */
export async function servedGenerationFindings({ chain, site, read, generation = null }) {
  const findings = [];
  const upCur = readLocal(site, `d/${chain}/current.json`);
  if (upCur === undefined) findings.push(`the upload's d/${chain}/current.json is not JSON`);
  const cur = await read(`d/${chain}/current.json`);
  if (cur.state === 'unreachable') {
    findings.push(`the origin's d/${chain}/current.json is unreachable: ${cur.why}`);
  }
  let gen = generation ?? (upCur?.generation || null);
  if (!gen && cur.state === 'found') gen = cur.json?.generation ?? null;
  if (cur.state === 'found' && (typeof cur.json?.generation !== 'string' || !cur.json.generation)) {
    findings.push(`the origin's d/${chain}/current.json names no generation`);
  }
  const rebuilt = !!gen && existsSync(join(site, `d/${chain}/g/${gen}/summary.json`));
  if (!gen) {
    if (cur.state === 'absent') {
      findings.push(`the origin does not serve d/${chain}/current.json and this upload builds no generation of the chain`);
    }
    return { generation: null, rebuilt, findings };
  }
  if (rebuilt) {
    const s = readLocal(site, `d/${chain}/g/${gen}/summary.json`);
    if (s?.sourceDecision !== SOURCE_DECISION_RULE) {
      findings.push(`generation ${gen} of ${chain} is built by this upload and its summary.json `
        + `does not state sourceDecision "${SOURCE_DECISION_RULE}" (a delta over an unmarked base)`);
    }
    return { generation: gen, rebuilt, findings };
  }
  if (cur.state === 'absent') {
    findings.push(`the origin does not serve d/${chain}/current.json and this upload does not build generation ${gen}`);
    return { generation: gen, rebuilt, findings };
  }
  // Served, not rebuilt: the generation and every generation its root reads must be marked.
  const rootRes = await read(`d/${chain}/g/${gen}/root.json`);
  const chainGens = [gen];
  if (rootRes.state !== 'found') {
    findings.push(`d/${chain}/g/${gen}/root.json cannot be read from the origin`
      + (rootRes.why ? `: ${rootRes.why}` : ''));
  } else {
    for (const g of generationsReadBy(rootRes.json, chain)) if (!chainGens.includes(g)) chainGens.push(g);
  }
  for (const g of chainGens) {
    const s = await read(`d/${chain}/g/${g}/summary.json`);
    if (s.state !== 'found') {
      findings.push(`d/${chain}/g/${g}/summary.json cannot be read from the origin`
        + (s.why ? `: ${s.why}` : ''));
    } else if (s.json?.sourceDecision !== SOURCE_DECISION_RULE) {
      findings.push(`the origin serves generation ${gen} of ${chain}`
        + (g === gen ? '' : `, which reads generation ${g},`)
        + ` and d/${chain}/g/${g}/summary.json does not state sourceDecision "${SOURCE_DECISION_RULE}";`
        + ' re-render it under the rule before this client is deployed');
    }
  }
  return { generation: gen, rebuilt, findings };
}

/** The Nim sources the helper is built from, for its cache key. */
function helperSources() {
  const out = [];
  const walk = (d) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith('.nim') || n.endsWith('.json')) out.push(p);
    }
  };
  walk(join(REPO, 'src', 'blocktracer'));
  out.push(join(REPO, 'src', 'blocktracer_served_trees.nim'));
  for (const f of ['source-display.json', 'sidecar-runtimes.json', 'identifier-encodings.json']) out.push(join(HERE, f));
  return out;
}

/**
 * The helper binary: `--helper`, else `$BT_SERVED_TREES_HELPER`, else built from this
 * checkout against `$CT_TRACE_FORMAT_NIM_SRC` into the cache, keyed by its sources.
 */
export function resolveHelper({ helper, cacheDir }) {
  if (helper) return helper;
  if (process.env.BT_SERVED_TREES_HELPER) return process.env.BT_SERVED_TREES_HELPER;
  const lib = process.env.CT_TRACE_FORMAT_NIM_SRC;
  if (!lib) throw new Error('CT_TRACE_FORMAT_NIM_SRC is not set: run this inside the dev shell '
    + '(nix develop .#ci --command …) or pass --helper');
  if (!existsSync(join(REPO, 'src', 'blocktracer_served_trees.nim'))) {
    throw new Error('this copy of tools/chain carries no repository sources to build the helper from; pass --helper');
  }
  const h = createHash('sha256');
  h.update(lib);
  h.update(process.env.CT_NIM_EXTRA_PATHS ?? '');
  for (const f of helperSources()) { h.update(f.slice(REPO.length)); h.update(readFileSync(f)); }
  const key = h.digest('hex').slice(0, 24);
  const bin = join(cacheDir, 'helper', key, 'blocktracer-served-trees');
  if (existsSync(bin)) return bin;
  mkdirSync(dirname(bin), { recursive: true });
  const paths = [`-p:${lib}/src`, ...(process.env.CT_NIM_EXTRA_PATHS ?? '').split(':').filter(Boolean).map((p) => `-p:${p}`)];
  const r = spawnSync('nim', ['c', '--hints:off', '-d:release', ...paths, `-d:TraceFormatSrc=${lib}`,
    `--nimcache:${join(cacheDir, 'helper', key, 'nimcache')}`, `-o:${bin}`,
    join(REPO, 'src', 'blocktracer_served_trees.nim')], { cwd: REPO, stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0 || !existsSync(bin)) throw new Error(`building the served-trees helper failed (exit ${r.status})`);
  return bin;
}

/**
 * The helper's argument list for one check: the ONE place it is spelled, so every tool
 * that runs the helper (this check, list-withheld-served-objects.mjs) judges the trees
 * exactly as the deploy does. `drops`, `patterns` and `allowlist` default to the
 * committed data files beside this script.
 */
export function helperArgs({ site, live, chains, cacheDir, drops, patterns, allowlist }) {
  const args = ['--site', site, '--cache', join(cacheDir, 'verdicts'),
    '--drops', drops ?? join(HERE, 'source-display-drops.json'),
    '--private-path-patterns', patterns ?? join(HERE, 'private-path-patterns.json'),
    '--private-path-allowlist', allowlist ?? join(HERE, 'private-path-allowlist.json'),
    '--pointer-targets', live];
  for (const c of chains) args.push('--chain', c);
  return args;
}

function parseArgs(argv) {
  const o = { chains: [], newChains: [] };
  const take = (i) => { if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--site': case '--upload-tree': o.site = take(i); i++; break;
      case '--origin': o.origin = take(i); i++; break;
      case '--pointer-targets': o.live = take(i); i++; break;
      case '--chain': o.chains.push(take(i)); i++; break;
      case '--generation': o.generation = take(i); i++; break;
      case '--cache': o.cache = take(i); i++; break;
      case '--drops': o.drops = take(i); i++; break;
      case '--helper': o.helper = take(i); i++; break;
      case '--private-path-patterns': o.patterns = take(i); i++; break;
      case '--private-path-allowlist': o.allowlist = take(i); i++; break;
      case '--timeout-ms': o.timeoutMs = Number(take(i)); i++; break;
      case '--verdict-out': o.verdictOut = take(i); i++; break;
      case '--new-chain': o.newChains.push(take(i)); i++; break;
      default: throw new Error(`unknown argument ${a}`);
    }
  }
  if (!o.site) throw new Error('--site DIR (or --upload-tree DIR) is required');
  if (!o.origin) throw new Error('--origin URL|DIR is required');
  if (!o.live) {
    throw new Error('--pointer-targets DIR is required: every deploy is checked against a staged '
      + 'copy of what the origin serves now (tools/chain/stage-live-data-plane.sh)');
  }
  if (o.generation && o.chains.length !== 1) throw new Error('--generation needs exactly one --chain');
  return o;
}

export async function main(argv = process.argv.slice(2), { fetchImpl } = {}) {
  let o;
  try { o = parseArgs(argv); } catch (e) {
    console.error(`check-served-trees: ${e.message}`);
    return 2;
  }
  // A verdict left at the path by an earlier run must not outlive this one.
  if (o.verdictOut) rmSync(o.verdictOut, { force: true });
  const findings = [];
  const fail = (chain, what) => findings.push(`${chain ? `${chain}: ` : ''}${what}`);
  const generations = {};
  const reg = siteRegistry(o.site);
  const registered = reg && reg.chains && typeof reg.chains === 'object' ? Object.keys(reg.chains).sort() : null;
  if (!registered) fail('', `the upload carries no readable registry/chains.v*.json, so the client's chains are unknown`);
  const chains = o.chains.length ? o.chains : (registered ?? []);
  // Every chain the client reads, not only the ones this run checks: the client serves them all.
  const refused = liveCopyRefusals(o.live, [...new Set([...(registered ?? []), ...o.chains])].sort(),
    o.newChains);
  if (refused.length) {
    for (const r of refused) console.error(`check-served-trees: REFUSED: ${r}`);
    return 2;
  }
  for (const c of o.chains) if (registered && !registered.includes(c)) fail(c, 'is not in the client registry');
  for (const c of o.newChains) if (registered && !registered.includes(c)) fail(c, 'is named new and is not in the client registry');
  // The allow-list's shape is checked by the helper, which is what reads it.
  const drops = o.drops ?? join(HERE, 'source-display-drops.json');
  const read = originReader(o.origin, { timeoutMs: o.timeoutMs ?? 30000, fetchImpl });
  // A NEW CHAIN: the live copy may lack its pointer only because the origin serves none (and,
  // for a chain this run checks, because this upload builds it, below). An origin that
  // serves it fails: a live copy without that pointer is not a copy of the origin.
  for (const c of [...new Set(o.newChains)].sort()) {
    const cur = await read(`d/${c}/current.json`);
    if (cur.state !== 'absent') {
      fail(c, `is named new, and the origin's d/${c}/current.json is ${cur.state === 'found'
        ? 'served' : `unreadable (${cur.why})`}: a live copy without that pointer is not a copy of the origin`);
    }
  }
  for (const chain of chains) {
    const r = await servedGenerationFindings({ chain, site: o.site, read, generation: o.generation ?? null });
    for (const f of r.findings) fail(chain, f);
    if (o.newChains.includes(chain) && !r.rebuilt) fail(chain, 'is named new, and this upload builds no generation of it');
    if (r.generation) generations[chain] = r.generation;
    console.error(`check-served-trees: ${chain}: serves generation ${r.generation ?? '(none)'}`
      + `${r.rebuilt ? ', rebuilt by this upload' : ''}`);
  }
  const cacheDir = o.cache ?? join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? '/tmp', '.cache'),
    'blocktracer', 'served-trees');
  let helper;
  try { helper = resolveHelper({ helper: o.helper, cacheDir }); } catch (e) {
    fail('', `the tree check cannot run: ${e.message}`);
  }
  let stats = null;
  let judged = null;
  if (helper && chains.length) {
    const args = helperArgs({ site: o.site, live: o.live, chains, cacheDir, drops,
      patterns: o.patterns, allowlist: o.allowlist });
    const r = spawnSync(helper, args, { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'inherit'] });
    // Exit 2 is the helper refusing to run (its reason is on stderr, inherited): a
    // refused pattern file or allow-list refuses the whole check, as a refused live
    // copy does.
    if (r.status === 2) {
      console.error('check-served-trees: REFUSED: the tree check refused to run (see above)');
      return 2;
    }
    let out = null;
    try { out = JSON.parse(r.stdout); } catch { /* reported below */ }
    if (!out || (r.status !== 0 && r.status !== 1)) {
      fail('', `the tree check did not complete (exit ${r.status}${r.signal ? `, ${r.signal}` : ''})`);
    } else {
      for (const f of out.findings) fail(f.chain, `[${f.check}] ${f.object}: ${f.what}`);
      if (r.status === 1 && out.findings.length === 0) fail('', 'the tree check failed and named no finding');
      stats = out.stats;
      judged = out;
    }
  }
  if (stats) {
    console.error(`check-served-trees: ${stats.objects} objects, ${stats.containers} containers `
      + `(${stats.scanned} decoded, ${stats.cacheHits} from cache), ${stats.containerBytes} container bytes, `
      + `${Math.round(stats.scanMicros / 1000)} ms decoding, ${stats.excused ?? 0} upstream path finding(s) excused, `
      + `peak ${stats.peakRssKiB} KiB, checker ${stats.checkerVersion}`);
  }
  if (o.verdictOut) {
    const verdict = {
      format: CONTAINER_SCAN_VERDICT_FORMAT,
      verdict: findings.length === 0 ? 'pass' : 'fail',
      findings,
      checkerVersion: stats?.checkerVersion ?? '',
      privatePathPatternsSha256: judged?.privatePathPatternsSha256 ?? '',
      privatePathAllowlistSha256: judged?.privatePathAllowlistSha256 ?? '',
      generations,
      containers: judged?.servedContainers ?? {},
    };
    const tmp = `${o.verdictOut}.tmp.${process.pid}`;
    try {
      writeFileSync(tmp, `${JSON.stringify(verdict, null, 1)}\n`);
      renameSync(tmp, o.verdictOut);
    } catch (e) {
      console.error(`check-served-trees: the verdict cannot be written to ${o.verdictOut}: ${e.message}`);
      return 1;
    }
  }
  if (findings.length) {
    console.error(`check-served-trees: FAIL, ${findings.length} finding(s):`);
    for (const f of findings) console.error(`  ${f}`);
    return 1;
  }
  console.error(`check-served-trees: PASS (${chains.length} chain(s))`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
