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
//        [--excuse-listing FILE --excuse-listing-sha256 HEX]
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
//     states it too. Both are read as they will be served: a root or summary that the
//     origin holds already is kept, so it is judged before the upload's copy. A
//     generation rebuilt here is judged by the upload's own copies as well. (A delta
//     over an unmarked base states the marker only when it wrote every shard and every
//     source pointer of that base again.)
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
//     The manifest, position stream, call trace and instruction listing beside a container
//     are matched too, and a file of any other kind in a trace directory, or a link, fails
//     by name; a listed path is excused there only as a stream's `paths` entry or a frame's
//     `path`, under the same conditions. One of these files that the origin already serves
//     and the upload leaves as it is is named as an ALARM and does not fail the check.
//     Where a transaction's or a class's source is withheld, these files hold only the
//     members their writers write (`served_trace_rules`); any other is refused by name.
//     A source bundle that either tree keeps for a withheld class and that cannot be read,
//     or is no bundle whose `sources` carry text, is refused by name too.
//  4. THE TRACES AND THE FACTS (the same helper): every trace directory holds a
//     manifest stating a chain and a tx that derive a key and naming a container the
//     directory holds; every facts object sits at the path its tx derives
//     (`shards.txFactsPath`); and a transaction whose facts withhold its source
//     (`native.replay.sourceWithheld`, or any `artifacts[].bindingRefusal`) shows
//     none anywhere: no bundle, position, source-level claim or source path, no
//     debug data in its own containers, call trace or listing, and no refused
//     class's pointer naming a bundle. Facts whose replay has a form the rule does not
//     know are refused by name.
//
// THE VERDICT THE PUBLISH IS BOUND TO (`--verdict-out FILE`). Static-Site-Architecture
// §2.1a, "The publish runs the container scan itself": `blocktracer-publish` switches a
// chain only behind a passing scan verdict for exactly the generation it switches to
// (`--container-scan-verdict FILE`, `publisher.containerScanVerdictFindings`). This
// check writes that document when it completes, whether it passed or not:
// `{format, verdict: "pass"|"fail", findings, alarms, checkerVersion,
// privatePathPatternsSha256, privatePathAllowlistSha256, generations: {chain: gen},
// containers: {key: "sha256:…"}}` — the generation each checked chain will serve, and
// the digest of every container the scan judged. A refused run (exit 2) writes none,
// and a file already at that path is removed first, so a stale verdict never survives
// a run that could not judge.
//
// THE ONE-DEPLOY EXCUSE (Publishing-And-Caching §7.1). A transaction that a generation newly
// withholds still has the traces it was served before, at their old addresses, and rule 4
// fails them in the live copy. The operator's removal publishes the withholding generation
// first and deletes those traces after, so that one deploy runs with an excuse:
//
//   --excuse-listing FILE         the recorded `list-withheld-served-objects.mjs --json`
//   --excuse-listing-sha256 HEX   the sha256 the operator recorded for exactly those bytes
//
// Both or neither. The listing itself states the trees it was made from: the lister writes
// the staged copy's identity, the upload's identity and the generation the deploy will serve
// INTO the listing, so the recorded sha256 covers them. The run is REFUSED (exit 2) when the
// file's bytes do not hash to the recorded sha256, when the listing is not a complete one (it
// lists something it could not cover, or names a chain this run does not check), when the
// trees this run reads do not have the identities the listing states (each is recomputed here,
// from `--pointer-targets` and `--site`; no identity is taken from the command line), or when
// the generation this run would serve is not the one the listing states. A tree's identity is
// `sha256:` over its sorted keys, one line `KEY\tSHA256-OF-BYTES\n` each (`treeIdentity`,
// also printed by `tree-identity.mjs` and the stage script); a key holding a control
// character has none, so no key can forge another's line. So the excuse can only be used on
// the trees the listing was made from.
//
// A finding is excused only when it is a `withheld-trace` or `withheld-debug-data` finding
// of the listing's chain, its object is EXACTLY one of the listed keys (never a prefix, a
// directory or a transaction), and the upload does not carry that key's trace directory (the
// lister's own rule, `uploadCarriesTraceDir`). Every other finding
// fails the run as before. And every finding the listing records must still be reported: a
// listing that names a finding this run does not see is stale (its keys were deleted, or it
// was made for other trees), and that fails the run. The excuse is therefore usable for one
// deploy only: after the delete it no longer matches, and a deploy that skips the delete
// and runs without it is refused on the same keys. The verdict records the listing's sha256
// and every finding it excused, so a reuse is visible.
//
// Exit 0 when every check passes, 1 on a finding, 2 on a usage error, a refused
// `--pointer-targets`, a refused pattern file, a refused allow-list or a refused excuse.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  const dir = gen ? `d/${chain}/g/${gen}` : null;
  const rebuilt = !!gen && ['summary.json', 'root.json'].some((f) => existsSync(join(site, dir, f)));
  if (!gen) {
    if (cur.state === 'absent') {
      findings.push(`the origin does not serve d/${chain}/current.json and this upload builds no generation of the chain`);
    }
    return { generation: null, rebuilt, findings };
  }
  if (cur.state === 'absent' && !rebuilt) {
    findings.push(`the origin does not serve d/${chain}/current.json and this upload does not build generation ${gen}`);
    return { generation: gen, rebuilt, findings };
  }
  // The generation and every generation its root reads must be marked, as they WILL BE SERVED:
  // an object below /g/ that the origin holds is kept, so it is read there first, and the
  // upload's copy counts only where the origin has none. An upload that rebuilds the generation
  // is held to the same by itself: a marked object the origin kept does not speak for it.
  const upload = async (rel) => {
    const json = readLocal(site, rel);
    if (json === null) return { state: 'absent' };
    return json === undefined ? { state: 'unreachable', why: `${rel}: not JSON` } : { state: 'found', json };
  };
  const either = (first, second) => async (rel) => {
    const a = await first(rel);
    return a.state === 'absent' ? second(rel) : a;
  };
  const views = [[either(read, upload), 'the origin serves', 'the origin']];
  if (rebuilt) views.unshift([either(upload, read), 'this upload builds', 'the upload or the origin']);
  for (const [at, does, where] of views) {
    const root = await at(`${dir}/root.json`);
    const gens = [gen];
    if (root.state !== 'found') {
      findings.push(`${dir}/root.json cannot be read from ${where}${root.why ? `: ${root.why}` : ''}`);
    } else if (!root.json?.maps || typeof root.json.maps !== 'object') {
      findings.push(`${dir}/root.json, from ${where}, has no maps, so the generations it reads are not known`);
    } else {
      for (const g of generationsReadBy(root.json, chain)) if (!gens.includes(g)) gens.push(g);
    }
    for (const g of gens) {
      const rel = `d/${chain}/g/${g}/summary.json`;
      const s = await at(rel);
      if (s.state !== 'found') {
        findings.push(`${rel} cannot be read from ${where}${s.why ? `: ${s.why}` : ''}`);
      } else if (s.json?.sourceDecision !== SOURCE_DECISION_RULE) {
        findings.push(`${does} generation ${gen} of ${chain}`
          + (g === gen ? '' : `, which reads generation ${g},`)
          + ` and ${rel} does not state sourceDecision "${SOURCE_DECISION_RULE}"`
          + (does === 'this upload builds'
            ? ' (a delta over an unmarked base that did not write all its shards and pointers again)'
            : '; re-render it under the rule, as another generation, before this client is deployed'));
      }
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

/** The checks whose findings the one-deploy excuse may cover: rule 4's withheld kinds. */
export const EXCUSABLE_CHECKS = new Set(['withheld-trace', 'withheld-debug-data']);
const SHA256_HEX = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

/** The trace directory (`t/<a>/<b>/<id>`) a tree-relative key lies in, or null. */
export function traceDirOf(rel) {
  const parts = rel.split('/');
  return parts.length >= 5 && parts[0] === 't' ? parts.slice(0, 4).join('/') : null;
}

/**
 * Whether the upload `site` carries the trace directory `key` lies in (or `key` itself when it
 * lies in none). A trace directory is one object to a reader, so a directory the upload carries
 * is the new generation's own: the lister never lists it and the excuse never covers it.
 */
export function uploadCarriesTraceDir(site, key) {
  return existsSync(join(site, traceDirOf(key) ?? key));
}
const IDENTITY = /^sha256:[0-9a-f]{64}$/;

/**
 * A tree's identity: `sha256:` over its sorted tree-relative keys, one line
 * `KEY\tSHA256-OF-BYTES\n` each. Two trees have one identity exactly when they hold the
 * same keys with the same bytes. Anything but a regular file or a directory (a symbolic
 * link, a device) throws: no staged copy or upload holds one, and its bytes are not its own.
 */
export function treeIdentity(root) {
  const lines = [];
  const walk = (rel) => {
    for (const n of readdirSync(rel ? join(root, rel) : root).sort()) {
      const r = rel ? `${rel}/${n}` : n;
      // A name holding a control character (a tab or a newline among them) could write a line
      // that reads as another key's; no tree a deploy serves holds one, so it has no identity.
      if (CONTROL_CHAR.test(n)) throw new Error(`${JSON.stringify(join(root, r))} holds a control character`);
      const st = lstatSync(join(root, r));
      if (st.isDirectory()) walk(r);
      else if (st.isFile()) lines.push(`${r}\t${createHash('sha256').update(readFileSync(join(root, r))).digest('hex')}\n`);
      else throw new Error(`${join(root, r)} is neither a file nor a directory`);
    }
  };
  walk('');
  // Sorted by code unit over the whole key, not per directory level, so the order does not
  // depend on how the walk descends.
  lines.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const h = createHash('sha256');
  for (const l of lines) h.update(l);
  return `sha256:${h.digest('hex')}`;
}

/**
 * Why the trees are not the ones the excuse was recorded for, or `[]`: each recorded
 * identity is recomputed and compared, and any difference refuses the run.
 */
export function identityRefusals({ site, live, stagedIdentity, uploadIdentity }) {
  const out = [];
  for (const [what, dir, want] of [['the staged live copy', live, stagedIdentity], ['the upload', site, uploadIdentity]]) {
    if (!IDENTITY.test(want ?? '')) { out.push(`the recorded identity of ${what} is not sha256:<64 hex>`); continue; }
    let got;
    try { got = treeIdentity(dir); } catch (e) { out.push(`the identity of ${what} cannot be computed: ${e.message}`); continue; }
    if (got !== want) out.push(`${what} (${dir}) has identity ${got}, not the recorded ${want}: it is not the tree the listing was made from`);
  }
  return out;
}

/**
 * The generation a deploy of `site` serves for `chain`, as the check decides it with `live` as
 * the origin (`servedGenerationFindings`): the upload's own pointer's, else the origin's. The
 * lister records it in the listing; under the deploy lock the staged copy is the origin.
 */
export function servedGenerationOf(site, live, chain) {
  const up = readLocal(site, `d/${chain}/current.json`);
  const cur = readLocal(live, `d/${chain}/current.json`);
  const gen = (typeof up?.generation === 'string' && up.generation) || (typeof cur?.generation === 'string' && cur.generation);
  return gen || null;
}

/**
 * Why this run may not use the excuse for the generation it serves, or `null`: the listing
 * was made for the deploy of ONE generation of its chain (`servedGenerationOf`, as the
 * lister read it), and `generations` maps each chain to the generation this run serves.
 */
export function excuseGenerationRefusal(excuse, generations) {
  const serves = generations[excuse.chain];
  if (serves === excuse.generation) return null;
  return `this run serves generation ${serves ?? '(none)'} of ${excuse.chain}, and the excuse `
    + `listing was made for generation ${excuse.generation}`;
}

/**
 * Why the trees this run reads are not the ones the excuse's listing was made from, or `[]`:
 * both identities are recomputed from the trees and compared with the values the LISTING
 * states, which its recorded sha256 covers. Nothing given on the command line takes part.
 */
export function excuseTreeRefusals(excuse, { site, live }) {
  return identityRefusals({ site, live, stagedIdentity: excuse.stagedIdentity, uploadIdentity: excuse.uploadIdentity });
}

/**
 * Read the excuse: the recorded listing at `path`, which must hash to `sha256`. Returns
 * `{ sha256, chain, generation, stagedIdentity, uploadIdentity, keys: Set, findings: Set }`
 * (the trees and generation the listing states, every listed key, and every finding text it
 * records), or throws why it is refused. Exported for the selftest.
 */
export function readExcuse(path, sha256) {
  if (!SHA256_HEX.test(sha256 ?? '')) throw new Error('--excuse-listing-sha256 is not 64 lowercase hex digits');
  let bytes;
  try { bytes = readFileSync(path); } catch (e) { throw new Error(`the excuse listing cannot be read: ${e.message}`); }
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got !== sha256) throw new Error(`the excuse listing hashes to ${got}, not the recorded ${sha256}`);
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('the excuse listing is not JSON'); }
  if (!doc || typeof doc !== 'object' || typeof doc.chain !== 'string' || !doc.chain
      || !doc.listed || typeof doc.listed !== 'object' || Array.isArray(doc.listed) || !Array.isArray(doc.uncovered)) {
    throw new Error('the excuse listing is not a list-withheld-served-objects.mjs --json document');
  }
  for (const f of ['stagedIdentity', 'uploadIdentity']) {
    if (!IDENTITY.test(doc[f] ?? '')) throw new Error(`the excuse listing states no ${f} of the form sha256:<64 hex>`);
  }
  if (typeof doc.generation !== 'string' || !doc.generation) throw new Error('the excuse listing states no generation');
  if (doc.uncovered.length) throw new Error('the excuse listing leaves findings uncovered: the lister did not exit 0, so nothing may be excused');
  const keys = new Set();
  const findings = new Set();
  for (const [tx, dirs] of Object.entries(doc.listed)) {
    if (!Array.isArray(dirs) || dirs.length === 0) throw new Error(`the excuse listing's entry for ${tx} is not a list of trace directories`);
    for (const d of dirs) {
      if (!d || typeof d.dir !== 'string' || !/^t\/[^/]+\/[^/]+\/[^/]+$/.test(d.dir)
          || !Array.isArray(d.keys) || d.keys.length === 0 || !Array.isArray(d.findings) || d.findings.length === 0) {
        throw new Error(`the excuse listing's entry for ${tx} is not a trace directory with keys and findings`);
      }
      for (const k of d.keys) {
        if (typeof k !== 'string' || !k.startsWith(`${d.dir}/`) || CONTROL_CHAR.test(k)
            || k.split('/').some((p) => p === '' || p === '.' || p === '..')) {
          throw new Error(`the excuse listing names key ${JSON.stringify(k)}, which is not a file under ${d.dir}`);
        }
        keys.add(k);
      }
      for (const f of d.findings) {
        if (typeof f !== 'string') throw new Error(`the excuse listing's findings for ${d.dir} are not strings`);
        findings.add(f);
      }
    }
  }
  if (keys.size === 0) throw new Error('the excuse listing lists nothing');
  return { sha256, chain: doc.chain, generation: doc.generation, stagedIdentity: doc.stagedIdentity,
    uploadIdentity: doc.uploadIdentity, keys, findings };
}

/** A helper finding as the check and the lister both print it. */
export const findingText = (f) => `[${f.check}] ${f.object}: ${f.what}`;

/**
 * Split the helper's findings by the excuse: `{ excused, kept, stale }`. A finding is excused
 * only when it is of an excusable check, of the listing's chain, its object is EXACTLY a
 * listed key, and the upload does not carry that key's trace directory. `stale` is every finding the listing
 * records that the helper did not report. Pure over its inputs; exported for the selftest.
 */
export function applyExcuse(findings, excuse, { site }) {
  const excused = [];
  const kept = [];
  for (const f of findings) {
    const exact = excuse.keys.has(f.object);
    if (EXCUSABLE_CHECKS.has(f.check) && f.chain === excuse.chain && exact
        && !uploadCarriesTraceDir(site, f.object)) excused.push(f);
    else kept.push(f);
  }
  const reported = new Set(findings.map(findingText));
  const stale = [...excuse.findings].filter((t) => !reported.has(t)).sort();
  return { excused, kept, stale };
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
      case '--excuse-listing': o.excuseListing = take(i); i++; break;
      case '--excuse-listing-sha256': o.excuseSha256 = take(i); i++; break;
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
  if ((o.excuseListing === undefined) !== (o.excuseSha256 === undefined)) {
    throw new Error('--excuse-listing and --excuse-listing-sha256 are given together or not at all');
  }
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
  // THE EXCUSE, before anything is judged: a listing that is not the recorded one, or trees
  // that are not the ones it was made from, refuse the run.
  let excuse = null;
  if (o.excuseListing !== undefined) {
    const why = [];
    try { excuse = readExcuse(o.excuseListing, o.excuseSha256); } catch (e) { why.push(e.message); }
    if (excuse && !chains.includes(excuse.chain)) why.push(`the excuse listing is for chain ${excuse.chain}, which this run does not check`);
    if (excuse) why.push(...excuseTreeRefusals(excuse, { site: o.site, live: o.live }));
    if (why.length) {
      for (const r of why) console.error(`check-served-trees: REFUSED: ${r}`);
      return 2;
    }
  }
  let excusedFindings = [];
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
  // The excuse is for the deploy of the generation its listing states, and no other.
  const wrongGeneration = excuse ? excuseGenerationRefusal(excuse, generations) : null;
  if (wrongGeneration) {
    console.error(`check-served-trees: REFUSED: ${wrongGeneration}`);
    return 2;
  }
  const cacheDir = o.cache ?? join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? '/tmp', '.cache'),
    'blocktracer', 'served-trees');
  let helper;
  try { helper = resolveHelper({ helper: o.helper, cacheDir }); } catch (e) {
    fail('', `the tree check cannot run: ${e.message}`);
  }
  let stats = null;
  let judged = null;
  let alarms = [];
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
      let treeFindings = out.findings;
      if (excuse) {
        const e = applyExcuse(out.findings, excuse, { site: o.site });
        treeFindings = e.kept;
        excusedFindings = e.excused.map((f) => `${f.chain}: ${findingText(f)}`);
        for (const t of e.stale) {
          fail(excuse.chain, `the excuse listing records "${t}", which this check does not report: the listing is stale or reused`);
        }
      }
      for (const f of treeFindings) fail(f.chain, findingText(f));
      if (r.status === 1 && out.findings.length === 0) fail('', 'the tree check failed and named no finding');
      // Side files the origin already serves and this upload leaves as they are: named, and
      // not a reason to refuse (the refusal would not take them away).
      alarms = out.alreadyServed ?? [];
      for (const f of alarms) {
        console.error(`check-served-trees: ALARM, already served and left as it is: ${f.chain}: ${findingText(f)}`);
      }
      stats = out.stats;
      judged = out;
    }
  }
  if (excuse) {
    console.error(`check-served-trees: EXCUSED ${excusedFindings.length} finding(s) by the listing with sha256 `
      + `${excuse.sha256}, for this deploy only`);
    for (const f of excusedFindings) console.error(`  excused  ${f}`);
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
      // Named above and not refused: how many there are, so a passing verdict shows them.
      alarms: alarms.length,
      checkerVersion: stats?.checkerVersion ?? '',
      privatePathPatternsSha256: judged?.privatePathPatternsSha256 ?? '',
      privatePathAllowlistSha256: judged?.privatePathAllowlistSha256 ?? '',
      generations,
      containers: judged?.servedContainers ?? {},
    };
    // The excuse this verdict was reached under, so a second use of one listing is visible.
    if (excuse) {
      verdict.excuse = { listingSha256: excuse.sha256, stagedIdentity: excuse.stagedIdentity,
        uploadIdentity: excuse.uploadIdentity, generation: excuse.generation, excused: excusedFindings };
    }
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
