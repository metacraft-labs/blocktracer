#!/usr/bin/env node
// Check the trees a deploy will serve, BEFORE the upload (SEC-962).
//
//   node tools/chain/check-served-trees.mjs --site DIR --origin URL|DIR \
//        --pointer-targets DIR [--cache DIR] [--helper BIN] [--timeout-ms N]
//   node tools/chain/check-served-trees.mjs --origin URL|DIR --chain C \
//        --generation G --upload-tree DIR --pointer-targets DIR …
//
// `--site` is the tree this deploy uploads (`--upload-tree` is the same flag by
// another name). `--pointer-targets` is a staged copy of what the origin serves
// now (`$LIVE_ORIGIN` in the publish workflow). `--origin` is the origin itself,
// an `https://` base or a local directory. The check READS these and writes only
// to its cache (`--cache`, default `$XDG_CACHE_HOME/blocktracer/served-trees`); it
// never writes to any origin.
//
// The checks, each failing closed with a finding that names the object:
//
//  1. THE LIVE COPY. `--pointer-targets` is required, must be a directory, and
//     must hold `d/<chain>/current.json` for every chain in the client registry
//     the upload carries (`registry/chains.v*.json`). Without a staged live copy
//     nothing below could see what the origin serves, so nothing is skipped
//     quietly: the check refuses instead.
//  2. EVERY CONTAINER DECODES. Every `*.ct` file in the upload AND in the live
//     copy (all of them, whether or not a manifest names one) is decoded in full
//     with the pinned trace-format library (`served_trees_scan.nim`): every
//     member, every value. An undecodable container, or one carrying a member the
//     decoder does not know, fails. A container whose bytes are not a container
//     is decoded through the encoding its trace's `manifest.json` declares
//     (`container.encoding: "br"`); with no such declaration it fails.
//  3. NO PRIVATE PATH. No text in any container — every string of every member,
//     value, call argument and nested value, and every printable run of every
//     member's stored bytes — matches a private-path pattern. The patterns are
//     data, read at run time from `tools/chain/private-path-patterns.json` (home
//     directories under /home, /Users, C:\Users and /root, Nix or Guix store
//     paths, /build and /nix/var); a missing or malformed file refuses the run. A
//     finding names the pattern and where the text is, never the text.
//  3a. UPSTREAM PATHS. The one exception is data too, read from
//     `tools/chain/private-path-allowlist.json`: exact path prefixes a pinned
//     third-party release carries in its own debug information. A text is excused
//     only when it is an entry of a container's source-path table, starts with an
//     allowed prefix, and the trace's served transaction facts resolve a class to
//     that pinned release (`upstreamExcuse` below; the file's `_comment` states
//     every condition). A missing or malformed file refuses the run.
//  4. UNCHANGED TRACES (N7). A trace directory both trees hold carries
//     byte-identical `positions.json`, `calltrace.json` and `instructions.json`:
//     an unchanged trace address means unchanged objects.
//  5. THE POINTERS PARSE. Every `src/**/current.json` and `d/<chain>/current.json`
//     in either tree, and the origin's `d/<chain>/current.json` for every chain
//     checked, is readable and is a JSON object. Which bundle a pointer may name is
//     not judged here.
//  6. A WITHHELD EXECUTION SHOWS NO SOURCE (`executedClassDisplayCheck`). Every
//     served transaction-facts object `d/<chain>/tx/<shard>/<tx>.json` parses. When
//     its facts withhold source — `native.replay.sourceWithheld` set, or any
//     `native.replay.artifacts[].bindingRefusal` set — then in the same tree no
//     trace of that tx (its manifest's `chain` and `tx`) names a source bundle,
//     serves positions or claims source level, the facts claim no source level,
//     no refused class's `src/<chain>/<class>/current.json` names a bundle, and none
//     of those objects carries `debug_symbols` or `file_map`. A `bindingRefusal`
//     without `sourceWithheld` fails on its own: the two must agree.
//
// THE EXTENSION POINT. Further per-class judgements belong in `CONTAINER_CHECKS`
// below (one entry per judgement over a decoded container) and `PER_CLASS_CHECKS`
// (one entry per judgement over the walked trees); the command line does not change
// when they are added.
//
// THE CACHE. A container's verdict is cached under the sha256 of its stored bytes
// and the checker version (the helper's sources, the pinned library's path and the
// sha256 of the pattern and allow-list files), and reused only when both are equal.
// A verdict records which findings an allow-list entry could excuse; whether it
// does depends on the served facts beside the container, so that is decided on
// every run and never cached.
//
// Exit 0 when every check passes, 1 on a finding, 2 on a usage error.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PROGRESS_EVERY = 50000;
export const UNCHANGED_TRACE_FILES = ['positions.json', 'calltrace.json', 'instructions.json'];
const CTFS_MAGIC = Buffer.from([0xc0, 0xde, 0x72, 0xac, 0xe2]);
const HELPER_SOURCES = ['served_trees_scan.nim', 'served_trees_decode.nim'];
const JOBS_PER_BATCH = 2000;
export const PATTERNS_FILE = join(HERE, 'private-path-patterns.json');
export const PATTERNS_FORMAT = 'blocktracer/private-path-patterns@1';
export const ALLOWLIST_FILE = join(HERE, 'private-path-allowlist.json');
export const ALLOWLIST_FORMAT = 'blocktracer/private-path-allowlist@1';
/** The decoder's section for a source-path-table entry (`at` = "paths: path #N"). */
const PATH_TABLE_SECTION = 'paths';
/** The member that stores the source-path table's texts. */
const PATH_TABLE_MEMBER = 'paths.dat';

/**
 * Whether `regex` keeps to the portable subset the pattern file's `_comment` states
 * (JavaScript `u` RegExp and PCRE read it alike): every group is `(` or `(?:`, and
 * every escape is a literal punctuation character or `\xHH`. Returns why not, or ''.
 */
export function nonPortable(regex) {
  for (let i = 0; i < regex.length; i++) {
    const c = regex[i];
    if (c === '(' && regex[i + 1] === '?' && regex[i + 2] !== ':') {
      return `a group modifier at offset ${i} (only "(?:" is portable)`;
    }
    if (c === '\\') {
      const e = regex[i + 1];
      if (e === 'x' && /^[0-9A-Fa-f]{2}$/.test(regex.slice(i + 2, i + 4))) { i += 3; continue; }
      if (e !== undefined && '\\/[](){}|^$*+?.-'.includes(e)) { i += 1; continue; }
      return `the escape \\${e ?? ''} at offset ${i} (only escaped punctuation and \\xHH are portable)`;
    }
  }
  return '';
}

/**
 * The private-path patterns, read and checked: `{patterns: [{name, regex, re,
 * description}], digest}` or `{why}`. The file is the ONE definition; nothing here
 * adds to it.
 */
export function loadPatterns(file = PATTERNS_FILE) {
  let bytes;
  try { bytes = readFileSync(file); } catch (e) { return { why: `${file} cannot be read (${e.code ?? e.message})` }; }
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch (e) { return { why: `${file} does not parse as JSON (${e.message})` }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { why: `${file} is not a JSON object` };
  if (doc.format !== PATTERNS_FORMAT) return { why: `${file} states format ${JSON.stringify(doc.format)}, not ${PATTERNS_FORMAT}` };
  if (!Array.isArray(doc.patterns) || doc.patterns.length === 0) return { why: `${file} lists no patterns` };
  const names = new Set();
  const patterns = [];
  for (const [i, p] of doc.patterns.entries()) {
    const at = `${file} patterns[${i}]`;
    if (!p || typeof p !== 'object') return { why: `${at} is not an object` };
    for (const k of ['name', 'regex', 'description']) {
      if (typeof p[k] !== 'string' || p[k].trim() === '') return { why: `${at} has no ${k}` };
    }
    if (names.has(p.name)) return { why: `${at} repeats the name ${p.name}` };
    names.add(p.name);
    const np = nonPortable(p.regex);
    if (np) return { why: `${at} (${p.name}) leaves the portable subset: ${np}` };
    let re;
    try { re = new RegExp(p.regex, 'u'); } catch (e) { return { why: `${at} (${p.name}) does not compile: ${e.message}` }; }
    if (re.test('')) return { why: `${at} (${p.name}) matches the empty text` };
    patterns.push({ name: p.name, regex: p.regex, re, description: p.description });
  }
  return { patterns, digest: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * The upstream allow-list, read and checked: `{entries, digest}` or `{why}`. The
 * file is the ONE definition of what may be excused; nothing here adds to it.
 */
export function loadAllowlist(file = ALLOWLIST_FILE) {
  let bytes;
  try { bytes = readFileSync(file); } catch (e) { return { why: `${file} cannot be read (${e.code ?? e.message})` }; }
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch (e) { return { why: `${file} does not parse as JSON (${e.message})` }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { why: `${file} is not a JSON object` };
  if (doc.format !== ALLOWLIST_FORMAT) return { why: `${file} states format ${JSON.stringify(doc.format)}, not ${ALLOWLIST_FORMAT}` };
  if (!Array.isArray(doc.entries) || doc.entries.length === 0) return { why: `${file} lists no entries` };
  const str = (v) => typeof v === 'string' && v.trim() !== '';
  const names = new Set();
  const entries = [];
  for (const [i, e] of doc.entries.entries()) {
    const at = `${file} entries[${i}]`;
    if (!e || typeof e !== 'object') return { why: `${at} is not an object` };
    if (!str(e.name)) return { why: `${at} has no name` };
    if (names.has(e.name)) return { why: `${at} repeats the name ${e.name}` };
    names.add(e.name);
    if (!Array.isArray(e.prefixes) || e.prefixes.length === 0) return { why: `${at} (${e.name}) lists no prefixes` };
    for (const p of e.prefixes) {
      // Absolute, at least two segments deep, and ending at a segment boundary, so
      // a startsWith comparison cannot excuse a path that only extends a segment.
      if (typeof p !== 'string' || !/^\/[^/\0]+\/[^/\0]+\/(?:[^/\0]+\/)*$/.test(p)) {
        return { why: `${at} (${e.name}) has the prefix ${JSON.stringify(p)}, which is not an absolute path of two or more segments ending in /` };
      }
    }
    const r = e.release;
    if (!r || !str(r.package) || !str(r.version) || typeof r.tarball !== 'string' || !r.tarball.startsWith('https://')
      || typeof r.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(r.integrity)) {
      return { why: `${at} (${e.name}) does not cite its release by package, version, https tarball and sha512 integrity` };
    }
    if (!str(e.artifact)) return { why: `${at} (${e.name}) names no artifact` };
    const c = e.class;
    if (!c || typeof c.contractClassId !== 'string' || !/^0x[0-9a-f]{64}$/.test(c.contractClassId) || !str(c.origin)) {
      return { why: `${at} (${e.name}) names no class by contractClassId (0x and 64 lower-case hex digits) and origin` };
    }
    entries.push({ name: e.name, prefixes: [...e.prefixes], contractClassId: c.contractClassId, origin: c.origin });
  }
  return { entries, digest: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * The allow-list entry that could excuse `text` as a source-path-table entry: the
 * text STARTS with one of the entry's prefixes and what follows the prefix matches
 * no private-path pattern. `null` when none does.
 */
export function allowEntryFor(text, allow, patterns) {
  for (const e of allow?.entries ?? []) {
    for (const prefix of e.prefixes) {
      if (text.startsWith(prefix) && !patterns.some((p) => p.re.test(text.slice(prefix.length)))) return e.name;
    }
  }
  return null;
}

/**
 * The private-path judgement over one decoded container: every decoded text, then
 * the printable runs of each member's stored bytes (a member already found to carry
 * one through its decoded texts is not reported again through its bytes). A finding
 * names the pattern and the place, never the text.
 *
 * A source-path-table entry an allow-list entry could excuse (`allowEntryFor`) is
 * still a finding, marked `excuse: [entry names]`: whether it is excused depends on
 * the served facts beside the container, which `upstreamExcuse` decides per run.
 * The path-table member's stored bytes are judged with those texts removed; nothing
 * outside the path table is ever marked.
 */
export function privatePathCheck(decoded, { patterns, allow }) {
  const out = [];
  const membersHit = new Set();
  const excusable = new Map();   // text -> allow-list entry name
  const first = (text) => patterns.find((p) => p.re.test(text));
  for (const t of decoded.texts ?? []) {
    const p = first(t.text);
    if (!p) continue;
    const what = `${t.at} holds a private-path-shaped text (pattern ${p.name})`;
    const section = t.at.split(':')[0];
    const entry = section === PATH_TABLE_SECTION ? allowEntryFor(t.text, allow, patterns) : null;
    if (entry) {
      excusable.set(t.text, entry);
      out.push({ check: 'private-path', what, excuse: [entry] });
      continue;
    }
    out.push({ check: 'private-path', what });
    membersHit.add(section);
  }
  // Longest first, so a text that contains a shorter excusable text is removed whole.
  const removable = [...excusable.keys()].sort((a, b) => b.length - a.length);
  const rawHit = new Map();   // member -> {name, excuse?}
  for (const r of decoded.raw ?? []) {
    if (rawHit.has(r.member) && !rawHit.get(r.member).excuse) continue;
    const stem = r.member.split('.')[0];
    if (membersHit.has(r.member) || membersHit.has(stem)) continue;
    const p = first(r.text);
    if (!p) continue;
    let rest = r.text;
    const used = new Set();
    if (r.member === PATH_TABLE_MEMBER) {
      for (const x of removable) {
        if (rest.includes(x)) { used.add(excusable.get(x)); rest = rest.split(x).join('\0'); }
      }
    }
    const q = first(rest);
    if (q || used.size === 0) { rawHit.set(r.member, { name: (q ?? p).name }); continue; }
    const prior = rawHit.get(r.member);
    rawHit.set(r.member, { name: p.name, excuse: [...new Set([...(prior?.excuse ?? []), ...used])].sort() });
  }
  for (const [member, h] of rawHit) {
    out.push({ check: 'private-path', what: `${member}: stored bytes hold a private-path-shaped text (pattern ${h.name})`,
      ...(h.excuse ? { excuse: h.excuse } : {}) });
  }
  return out;
}

/** The served transaction-facts objects of each tree, by `label\0chain\0tx`. */
function factsKey(label, chain, tx) { return `${label}\0${chain}\0${tx}`; }

/**
 * Whether the allow-list entries `names` excuse a finding in the container `rel`
 * of the tree `root` (labelled `label`): '' when they do, else why not. FAIL-CLOSED:
 * every field read here must be present and equal to what the entry states.
 *
 *  - the trace's `manifest.json` names this container and states `chain` and `tx`;
 *  - exactly one served facts object `d/<chain>/tx/<shard>/<tx>.json` in the same
 *    tree, which parses;
 *  - its `native.replay.artifacts[]` holds an entry whose `contractClassId` equals
 *    the allow-list entry's, with `resolved: true` and an equal `origin`;
 *  - every other `native.replay.artifacts[]` entry has a `native.replay.contractRungs[]`
 *    entry for its `address` stating `positioned: 0`: no other class of the
 *    transaction contributed a source position, so no path-table entry is its.
 */
export function upstreamExcuse({ root, label, rel, names, allow, facts }) {
  const m = readJsonObject(join(root, dirname(rel), 'manifest.json'));
  if (!m.ok) return `the trace's manifest.json ${m.why}`;
  const declared = m.json.container;
  if (!declared || typeof declared !== 'object' || (declared.file ?? 'trace.ct') !== rel.split('/').pop()) {
    return 'the trace\'s manifest.json does not name this container';
  }
  const { chain, tx } = m.json;
  if (typeof chain !== 'string' || !chain || typeof tx !== 'string' || !tx) return 'the trace\'s manifest.json states no chain and tx';
  const found = facts.get(factsKey(label, chain, tx)) ?? facts.get(factsKey(label, chain, tx.toLowerCase())) ?? [];
  if (found.length !== 1) return `the tree serves ${found.length} transaction facts object(s) for the trace's tx, not one`;
  const f = readJsonObject(join(root, found[0]));
  if (!f.ok) return `${found[0]} ${f.why}`;
  const replay = f.json.native?.replay;
  const arts = replay?.artifacts;
  if (!Array.isArray(arts) || arts.length === 0) return `${found[0]} carries no native.replay.artifacts[]`;
  for (const name of names) {
    const e = allow.entries.find((x) => x.name === name);
    if (!e) return `the allow-list has no entry ${name}`;
    const mine = arts.filter((a) => a && typeof a === 'object' && a.contractClassId === e.contractClassId);
    if (mine.length === 0) return `${found[0]} names no native.replay.artifacts[].contractClassId equal to the entry's class`;
    if (!mine.every((a) => a.resolved === true && a.origin === e.origin)) {
      return `${found[0]} does not resolve that class (resolved: true) to the entry's origin`;
    }
    const others = arts.filter((a) => !(a && typeof a === 'object' && a.contractClassId === e.contractClassId));
    if (others.length === 0) continue;
    const rungs = replay.contractRungs;
    if (!Array.isArray(rungs)) return `${found[0]} carries other classes and no native.replay.contractRungs[]`;
    for (const o of others) {
      const rung = o && typeof o.address === 'string' ? rungs.find((r) => r && r.address === o.address) : null;
      if (!rung || rung.positioned !== 0) {
        return `${found[0]} carries another class whose native.replay.contractRungs[] entry does not state positioned: 0`;
      }
    }
  }
  return '';
}

/**
 * The judgements every decoded container receives, in order. Each is
 * `(decoded, ctx) => [{check, what}]`; `ctx` carries the loaded patterns. A per-class
 * judgement is added here.
 */
export const CONTAINER_CHECKS = [privatePathCheck];

/** Whether a withholding field is set: present, and neither `false` nor `null`. */
const isSet = (v) => v !== undefined && v !== null && v !== false;

/** The first key path at which `json` carries one of `keys`, at any depth, or ''. */
function deepKey(json, keys, at = '') {
  if (!json || typeof json !== 'object') return '';
  for (const [k, v] of Object.entries(json)) {
    const here = Array.isArray(json) ? `${at}[${k}]` : (at ? `${at}.${k}` : k);
    if (!Array.isArray(json) && keys.includes(k)) return here;
    const below = deepKey(v, keys, here);
    if (below) return below;
  }
  return '';
}
const DEBUG_KEYS = ['debug_symbols', 'file_map'];

/**
 * Check 6: a served transaction whose facts withhold source shows none. The facts
 * object is `d/<chain>/tx/<shard>/<tx>.json`; the withholding fields are
 * `native.replay.sourceWithheld` and `native.replay.artifacts[].bindingRefusal`
 * (any value but absent, `false` or `null` sets them). For such a transaction, in
 * the tree that serves the facts:
 *
 *  - a `bindingRefusal` without `sourceWithheld` fails (the two must agree);
 *  - `native.replay.sourceLevel` set fails (a source-level claim);
 *  - every trace whose `manifest.json` states that `chain` and `tx`: a non-empty
 *    `sourceBundles` fails; `execution.sourceLevel` set fails; a `positions.json`
 *    that does not state `positioned: 0` with no `paths` fails;
 *  - each refused class's pointer `src/<chain>/<contractClassId>/current.json`
 *    naming a bundle (`bundle` or `sourceBundleId`) fails;
 *  - the facts, those manifests and positions, and every bundle file named above
 *    that the tree holds: a `debug_symbols` or `file_map` key at any depth fails.
 *
 * An unparsable facts object fails, since whether it withholds cannot be read.
 */
export function executedClassDisplayCheck({ roots, walk, fail }) {
  // Every trace, by the (tree, chain, tx) its manifest states.
  const traces = new Map();
  for (const [dir, labels] of walk.traceDirs) {
    for (const label of labels) {
      const m = readJsonObject(join(roots.get(label), dir, 'manifest.json'));
      if (!m.ok || typeof m.json.chain !== 'string' || typeof m.json.tx !== 'string') continue;
      const k = factsKey(label, m.json.chain, m.json.tx);
      if (!traces.has(k)) traces.set(k, []);
      traces.get(k).push({ dir, manifest: m.json });
    }
  }
  for (const [key, rels] of walk.txFacts) {
    const [label, chain, tx] = key.split('\0');
    const root = roots.get(label);
    for (const rel of rels) {
      const object = `${label}:${rel}`;
      const f = readJsonObject(join(root, rel));
      if (!f.ok) {
        fail('executed-class', object, `${f.why}, so whether it withholds the transaction's source cannot be read`);
        continue;
      }
      const replay = f.json.native?.replay;
      if (!replay || typeof replay !== 'object') continue;
      const arts = Array.isArray(replay.artifacts) ? replay.artifacts : [];
      const refusedAt = arts.flatMap((a, i) => (a && typeof a === 'object' && isSet(a.bindingRefusal) ? [i] : []));
      const withheld = isSet(replay.sourceWithheld);
      if (!withheld && refusedAt.length === 0) continue;
      const why = withheld ? 'native.replay.sourceWithheld is set'
        : `native.replay.artifacts[${refusedAt[0]}].bindingRefusal is set`;
      if (!withheld) {
        fail('executed-class', object, `native.replay.artifacts[${refusedAt.join(', ')}].bindingRefusal is set `
          + 'and native.replay.sourceWithheld is not');
      }
      if (isSet(replay.sourceLevel)) fail('executed-class', object, `claims native.replay.sourceLevel while ${why}`);
      const debugIn = (label2, rel2, json) => {
        const k = deepKey(json, DEBUG_KEYS);
        if (k) fail('executed-class', `${label2}:${rel2}`, `carries ${k} for a transaction whose facts withhold source (${object}: ${why})`);
      };
      debugIn(label, rel, f.json);
      const bundleFile = (bundleRel) => {
        // Only a path inside the tree: no absolute path, no `..` segment.
        if (typeof bundleRel !== 'string' || bundleRel.startsWith('/') || bundleRel.split('/').includes('..')) return;
        if (!existsSync(join(root, bundleRel))) return;
        const b = readJsonObject(join(root, bundleRel));
        if (b.ok) debugIn(label, bundleRel, b.json);
      };
      const mine = traces.get(key) ?? traces.get(factsKey(label, chain, tx.toLowerCase())) ?? [];
      for (const { dir, manifest } of mine) {
        const at = `${label}:${dir}/manifest.json`;
        const sb = manifest.sourceBundles;
        if (sb && typeof sb === 'object' && Object.keys(sb).length > 0) {
          fail('executed-class', at, `names ${Object.keys(sb).length} source bundle(s) for a transaction whose facts withhold source (${why})`);
          for (const [codeHash, id] of Object.entries(sb)) {
            if (typeof id === 'string') bundleFile(`src/${chain}/${codeHash}/${id.slice(id.indexOf(':') + 1)}.json`);
          }
        }
        if (isSet(manifest.execution?.sourceLevel)) {
          fail('executed-class', at, `claims execution.sourceLevel for a transaction whose facts withhold source (${why})`);
        }
        debugIn(label, `${dir}/manifest.json`, manifest);
        const pos = join(root, dir, 'positions.json');
        if (existsSync(pos)) {
          const p = readJsonObject(pos);
          const none = p.ok && p.json.positioned === 0 && (!Array.isArray(p.json.paths) || p.json.paths.length === 0);
          if (!none) fail('executed-class', `${label}:${dir}/positions.json`, `serves source positions for a transaction whose facts withhold source (${why})`);
          if (p.ok) debugIn(label, `${dir}/positions.json`, p.json);
        }
      }
      for (const i of refusedAt) {
        const cls = arts[i].contractClassId;
        if (typeof cls !== 'string' || !cls || cls.includes('/')) continue;
        const ptrRel = `src/${chain}/${cls}/current.json`;
        if (!existsSync(join(root, ptrRel))) continue;
        const ptr = readJsonObject(join(root, ptrRel));
        if (!ptr.ok) continue;   // check 5 reports an unparsable pointer
        if (isSet(ptr.json.bundle) || isSet(ptr.json.sourceBundleId)) {
          fail('executed-class', `${label}:${ptrRel}`, `names a source bundle for a class whose binding the transaction refuses (${object})`);
        }
        bundleFile(ptr.json.bundle);
      }
    }
  }
}

/**
 * Judgements over the walked trees, run after the checks above; each entry is
 * `({ roots, site, live, chains, walk, fail }) => void`.
 */
export const PER_CLASS_CHECKS = [executedClassDisplayCheck];

/**
 * A reader over an origin: an `https://…` base or a local directory. Each answer is
 * `{state: 'found', json}`, `{state: 'absent'}` or `{state: 'unreachable', why}`.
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

/** `{ok: true, json}` when `file` reads and parses as a JSON object, else `{ok: false, why}`. */
export function readJsonObject(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { return { ok: false, why: `cannot be read (${e.code ?? e.message})` }; }
  let json;
  try { json = JSON.parse(text); } catch (e) { return { ok: false, why: `does not parse as JSON (${e.message})` }; }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, why: 'is not a JSON object' };
  return { ok: true, json };
}

/** The chains of the upload's client registry (`registry/chains.v*.json`), or `{why}`. */
export function registryChains(site) {
  const dir = join(site, 'registry');
  let names = [];
  try { names = readdirSync(dir).filter((n) => /^chains\.v\d+\.json$/.test(n)).sort(); } catch { /* below */ }
  if (names.length === 0) return { why: 'the upload carries no registry/chains.v*.json, so the client\'s chains are unknown' };
  const rel = `registry/${names[names.length - 1]}`;
  const r = readJsonObject(join(site, rel));
  if (!r.ok) return { why: `${rel} ${r.why}` };
  const chains = r.json.chains;
  if (!chains || typeof chains !== 'object' || Array.isArray(chains) || Object.keys(chains).length === 0) {
    return { why: `${rel} lists no chains` };
  }
  return { rel, chains: Object.keys(chains).sort() };
}

/**
 * Every file under each root, once: the containers, the trace directories, the
 * pointers. Prints a progress line every PROGRESS_EVERY objects.
 */
export function walkTrees(roots, { log = (s) => console.error(s) } = {}) {
  const w = { objects: 0, containers: new Map(), traceDirs: new Map(), pointers: [], txFacts: new Map() };
  const started = Date.now();
  const visit = (root, label) => {
    const stack = [''];
    while (stack.length) {
      const rel = stack.pop();
      let entries;
      try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch (e) {
        w.pointers.push({ label, rel: rel || '.', unreadableDir: e.code ?? e.message });
        continue;
      }
      for (const e of entries) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) { stack.push(r); continue; }
        w.objects += 1;
        if (w.objects % PROGRESS_EVERY === 0) {
          log(`check-served-trees: ${w.objects} objects walked, ${w.containers.size} containers, `
            + `${w.traceDirs.size} trace directories, ${Date.now() - started} ms`);
        }
        if (r.endsWith('.ct')) {
          if (!w.containers.has(r)) w.containers.set(r, []);
          w.containers.get(r).push(label);
        }
        const parts = r.split('/');
        if (parts[0] === 't' && (e.name === 'manifest.json' || e.name === 'trace.ct')) {
          const d = parts.slice(0, -1).join('/');
          if (!w.traceDirs.has(d)) w.traceDirs.set(d, new Set());
          w.traceDirs.get(d).add(label);
        }
        if (parts[0] === 'd' && parts[2] === 'tx' && parts.length === 5 && e.name.endsWith('.json')) {
          const k = factsKey(label, parts[1], e.name.slice(0, -'.json'.length));
          if (!w.txFacts.has(k)) w.txFacts.set(k, []);
          w.txFacts.get(k).push(r);
        }
        if ((parts[0] === 'src' && e.name === 'current.json')
          || (parts[0] === 'd' && parts.length === 3 && e.name === 'current.json')) {
          w.pointers.push({ label, rel: r });
        }
      }
    }
  };
  for (const [label, root] of roots) visit(root, label);
  return w;
}

/** The checker version: the helper's own, which names its sources and the library. */
function helperSourceDigest() {
  const h = createHash('sha256');
  for (const f of HELPER_SOURCES) { h.update(f); h.update(readFileSync(join(HERE, f))); }
  return h;
}

/**
 * The helper binary: `--helper`, else `$BT_SERVED_TREES_HELPER`, else built from
 * this directory against `$CT_TRACE_FORMAT_NIM_SRC` into the cache, keyed by its
 * sources and the library path.
 */
export function resolveHelper({ helper, cacheDir }) {
  if (helper) return helper;
  if (process.env.BT_SERVED_TREES_HELPER) return process.env.BT_SERVED_TREES_HELPER;
  const lib = process.env.CT_TRACE_FORMAT_NIM_SRC;
  if (!lib) {
    throw new Error('CT_TRACE_FORMAT_NIM_SRC is not set: run this inside the dev shell '
      + '(nix develop .#ci --command …) or pass --helper');
  }
  const h = helperSourceDigest();
  h.update(lib);
  h.update(process.env.CT_NIM_EXTRA_PATHS ?? '');
  const key = h.digest('hex').slice(0, 24);
  const bin = join(cacheDir, 'helper', key, 'served-trees-scan');
  if (existsSync(bin)) return bin;
  mkdirSync(dirname(bin), { recursive: true });
  const paths = [`-p:${lib}/src`,
    ...(process.env.CT_NIM_EXTRA_PATHS ?? '').split(':').filter(Boolean).map((p) => `-p:${p}`)];
  const r = spawnSync('nim', ['c', '--hints:off', '-d:release', ...paths, `-d:TraceFormatSrc=${lib}`,
    `--nimcache:${join(cacheDir, 'helper', key, 'nimcache')}`, `-o:${bin}`,
    join(HERE, 'served_trees_scan.nim')], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0 || !existsSync(bin)) throw new Error(`building the served-trees helper failed (exit ${r.status})`);
  return bin;
}

function parseArgs(argv) {
  const o = { chains: [] };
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
      case '--helper': o.helper = take(i); i++; break;
      case '--timeout-ms': {
        o.timeoutMs = Number(take(i)); i++;
        if (!Number.isInteger(o.timeoutMs) || o.timeoutMs <= 0) throw new Error('--timeout-ms needs a positive integer');
        break;
      }
      default: throw new Error(`unknown argument ${a}`);
    }
  }
  if (!o.site) throw new Error('--site DIR (or --upload-tree DIR) is required');
  if (!o.origin) throw new Error('--origin URL|DIR is required');
  if (!o.live) {
    throw new Error('--pointer-targets DIR is required: a staged copy of what the origin serves now '
      + '(the trees it holds are checked too, so the check does not run without it)');
  }
  if (o.generation && o.chains.length !== 1) throw new Error('--generation needs exactly one --chain');
  for (const [flag, dir] of [['--site', o.site], ['--pointer-targets', o.live]]) {
    let st = null;
    try { st = statSync(dir); } catch { /* below */ }
    if (!st || !st.isDirectory()) throw new Error(`${flag} ${dir} is not a directory`);
  }
  return o;
}

/** The raw container bytes of `rel` in `root`, or `{why}`. */
function rawContainer(root, rel) {
  const stored = readFileSync(join(root, rel));
  if (stored.subarray(0, CTFS_MAGIC.length).equals(CTFS_MAGIC)) return { stored, raw: null };
  const manifest = join(root, dirname(rel), 'manifest.json');
  const m = existsSync(manifest) ? readJsonObject(manifest) : { ok: false };
  const declared = m.ok ? m.json.container : null;
  const named = declared && typeof declared === 'object' && (declared.file ?? 'trace.ct') === rel.split('/').pop();
  if (named && declared.encoding === 'br') {
    try { return { stored, raw: brotliDecompressSync(stored) }; } catch (e) {
      return { stored, why: `the manifest declares encoding "br" and the bytes do not decompress (${e.message})` };
    }
  }
  if (named && declared.encoding !== undefined && declared.encoding !== '' && declared.encoding !== 'identity') {
    return { stored, why: `the manifest declares encoding "${declared.encoding}", which this check does not decode` };
  }
  return { stored, why: 'the bytes are not a CTFS container and no manifest declares an encoding for them' };
}

/** Decode and judge every container; `fail(check, object, what)` per finding. */
function scanContainers({ roots, walk, helper, cacheDir, checkerVersion, ctx, fail, log }) {
  const stats = { containers: 0, scanned: 0, cacheHits: 0, containerBytes: 0, values: 0, helperPeakRssKiB: 0, excused: 0 };
  const verdictDir = join(cacheDir, 'verdicts');
  const tmpDir = join(cacheDir, 'tmp', `${process.pid}`);
  const pending = [];   // {id, path, object, label, rel, cachePath, containerHash}
  const report = (object, label, rel, v) => {
    if (!v.ok) { fail('container', object, `undecodable: ${v.why}`); return; }
    stats.values += v.values ?? 0;
    for (const f of v.findings) {
      if (Array.isArray(f.excuse)) {
        const why = upstreamExcuse({ root: roots.get(label), label, rel, names: f.excuse, allow: ctx.allow, facts: walk.txFacts });
        if (!why) { stats.excused += 1; continue; }
        fail(f.check, object, `${f.what}; the allow-listed upstream prefix (${f.excuse.join(', ')}) is not excused here: ${why}`);
        continue;
      }
      fail(f.check, object, f.what);
    }
  };
  // The verdict on one decoded container: what the helper reported, judged.
  const judge = (d) => {
    if (!d.ok) return { ok: false, why: d.why };
    const findings = [];
    for (const check of CONTAINER_CHECKS) findings.push(...check(d, ctx));
    return { ok: true, values: d.values, findings };
  };
  const flush = () => {
    if (pending.length === 0) return;
    const jobs = join(tmpDir, 'jobs.jsonl');
    writeFileSync(jobs, pending.map((p) => JSON.stringify({ id: p.id, path: p.path })).join('\n') + '\n');
    const r = spawnSync(helper, ['--jobs', jobs], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'inherit'] });
    const byId = new Map();
    let done = null;
    for (const line of (r.stdout ?? '').split('\n')) {
      if (!line.trim()) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (j.done !== undefined) done = j; else byId.set(j.id, j);
    }
    if (r.status !== 0 || !done) {
      fail('container', '(helper)', `the container scan did not complete (exit ${r.status}${r.signal ? `, ${r.signal}` : ''})`);
    }
    if (done) stats.helperPeakRssKiB = Math.max(stats.helperPeakRssKiB, done.peakRssKiB ?? 0);
    for (const p of pending) {
      const d = byId.get(p.id);
      if (!d) { fail('container', p.object, 'the scan returned no verdict for it'); continue; }
      const v = judge(d);
      stats.scanned += 1;
      report(p.object, p.label, p.rel, v);
      mkdirSync(dirname(p.cachePath), { recursive: true });
      const tmp = `${p.cachePath}.tmp.${process.pid}`;
      writeFileSync(tmp, JSON.stringify({ containerHash: p.containerHash, checkerVersion, verdict: v }));
      renameSync(tmp, p.cachePath);
    }
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(tmpDir, { recursive: true });
    pending.length = 0;
  };
  mkdirSync(tmpDir, { recursive: true });
  let seen = 0;
  for (const [rel, labels] of walk.containers) {
    for (const label of labels) {
      const root = roots.get(label);
      const object = `${label}:${rel}`;
      stats.containers += 1;
      seen += 1;
      if (seen % PROGRESS_EVERY === 0) log(`check-served-trees: ${seen} containers read`);
      let c;
      try { c = rawContainer(root, rel); } catch (e) {
        fail('container', object, `cannot be read (${e.code ?? e.message})`);
        continue;
      }
      stats.containerBytes += c.stored.length;
      if (c.why) { fail('container', object, `undecodable: ${c.why}`); continue; }
      const containerHash = `sha256:${createHash('sha256').update(c.stored).digest('hex')}`;
      const key = createHash('sha256').update(`${containerHash}\n${checkerVersion}`).digest('hex');
      const cachePath = join(verdictDir, key.slice(0, 2), `${key}.json`);
      if (existsSync(cachePath)) {
        const cached = readJsonObject(cachePath);
        if (cached.ok && cached.json.containerHash === containerHash
          && cached.json.checkerVersion === checkerVersion && cached.json.verdict) {
          stats.cacheHits += 1;
          report(object, label, rel, cached.json.verdict);
          continue;
        }
      }
      let path = join(root, rel);
      if (c.raw) {
        path = join(tmpDir, `${pending.length}.ct`);
        writeFileSync(path, c.raw);
      }
      pending.push({ id: String(pending.length), path, object, label, rel, cachePath, containerHash });
      if (pending.length >= JOBS_PER_BATCH) flush();
    }
  }
  flush();
  rmSync(join(cacheDir, 'tmp', `${process.pid}`), { recursive: true, force: true });
  return stats;
}

export async function main(argv = process.argv.slice(2),
  { fetchImpl, log = (s) => console.error(s), patternsFile = PATTERNS_FILE, allowlistFile = ALLOWLIST_FILE } = {}) {
  const t0 = Date.now();
  let o;
  try { o = parseArgs(argv); } catch (e) {
    log(`check-served-trees: ${e.message}`);
    return 2;
  }
  const pats = loadPatterns(patternsFile);
  if (pats.why) {
    log(`check-served-trees: the private-path patterns cannot be used, so the run is refused: ${pats.why}`);
    return 2;
  }
  const allow = loadAllowlist(allowlistFile);
  if (allow.why) {
    log(`check-served-trees: the upstream allow-list cannot be used, so the run is refused: ${allow.why}`);
    return 2;
  }
  const findings = [];
  const fail = (check, object, what) => findings.push(`[${check}] ${object}: ${what}`);
  const roots = new Map([['upload', resolve(o.site)], ['live', resolve(o.live)]]);

  // 1. The client registry, and the live copy's pointer for every chain in it.
  const reg = registryChains(o.site);
  if (reg.why) fail('registry', 'upload:registry', reg.why);
  const registered = reg.chains ?? [];
  for (const c of o.chains) if (reg.chains && !registered.includes(c)) fail('registry', `upload:${reg.rel}`, `has no chain ${c}`);
  for (const c of registered) {
    if (!existsSync(join(o.live, 'd', c, 'current.json'))) {
      fail('pointer-targets', `live:d/${c}/current.json`, 'is missing: --pointer-targets is not a staged copy '
        + 'of the live origin for every chain the client registry lists');
    }
  }
  const chains = o.chains.length ? o.chains : registered;
  if (o.generation) log(`check-served-trees: ${chains[0]}: this upload makes generation ${o.generation} current`);

  // 5 (origin half). The origin's pointer for every chain checked.
  const read = originReader(o.origin, { timeoutMs: o.timeoutMs ?? 30000, fetchImpl });
  for (const c of chains) {
    const cur = await read(`d/${c}/current.json`);
    if (cur.state === 'unreachable') fail('pointer', `origin:d/${c}/current.json`, `unreadable: ${cur.why}`);
    else if (cur.state === 'found' && (!cur.json || typeof cur.json !== 'object' || Array.isArray(cur.json))) {
      fail('pointer', `origin:d/${c}/current.json`, 'is not a JSON object');
    } else if (cur.state === 'absent' && !existsSync(join(o.site, 'd', c, 'current.json'))) {
      fail('pointer', `origin:d/${c}/current.json`, 'is not served and this upload does not carry one');
    }
  }

  // Walk both trees once.
  const walk = walkTrees(roots, { log });

  // 5 (tree half). Every served pointer parses.
  for (const p of walk.pointers) {
    if (p.unreadableDir) { fail('pointer', `${p.label}:${p.rel}`, `directory cannot be read (${p.unreadableDir})`); continue; }
    const r = readJsonObject(join(roots.get(p.label), p.rel));
    if (!r.ok) fail('pointer', `${p.label}:${p.rel}`, r.why);
  }

  // 4. Unchanged traces (N7).
  let sharedTraces = 0;
  for (const [d, labels] of walk.traceDirs) {
    if (!(labels.has('upload') && labels.has('live'))) continue;
    sharedTraces += 1;
    for (const f of UNCHANGED_TRACE_FILES) {
      const a = join(roots.get('upload'), d, f);
      const b = join(roots.get('live'), d, f);
      const ina = existsSync(a);
      const inb = existsSync(b);
      if (ina !== inb) {
        fail('unchanged-trace', `${d}/${f}`, `present in ${ina ? 'the upload' : 'the live copy'} only`);
      } else if (ina && !readFileSync(a).equals(readFileSync(b))) {
        fail('unchanged-trace', `${d}/${f}`, 'differs between the upload and the live copy at the same trace address');
      }
    }
  }

  // 2 and 3. Every container, decoded and judged.
  const cacheDir = resolve(o.cache ?? join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? '.', '.cache'),
    'blocktracer', 'served-trees'));
  let helper = null;
  let checkerVersion = null;
  try {
    helper = resolveHelper({ helper: o.helper, cacheDir });
    const v = spawnSync(helper, ['--checker-version'], { encoding: 'utf8' });
    if (v.status !== 0 || !v.stdout.trim()) throw new Error(`${helper} --checker-version exited ${v.status}`);
    checkerVersion = `${v.stdout.trim()}+patterns:${pats.digest.slice(0, 16)}+allow:${allow.digest.slice(0, 16)}`;
  } catch (e) {
    fail('container', '(helper)', `the container check cannot run: ${e.message}`);
  }
  let stats = null;
  if (helper && checkerVersion) {
    stats = scanContainers({ roots, walk, helper, cacheDir, checkerVersion, ctx: { patterns: pats.patterns, allow }, fail, log });
  }

  // 6. The per-class judgements (PER_CLASS_CHECKS).
  for (const check of PER_CLASS_CHECKS) check({ roots, site: o.site, live: o.live, chains, walk, fail });

  const peakKiB = process.resourceUsage().maxRSS;
  log(`check-served-trees: ${pats.patterns.length} private-path patterns (sha256 ${pats.digest.slice(0, 16)}), `
    + `${allow.entries.length} allow-list entr${allow.entries.length === 1 ? 'y' : 'ies'} (sha256 ${allow.digest.slice(0, 16)}), `
    + `${chains.length} chain(s) [${chains.join(', ')}], ${walk.objects} objects, `
    + `${walk.pointers.length} pointers, ${sharedTraces} trace(s) in both trees`
    + (stats ? `, ${stats.containers} containers (${stats.scanned} decoded, ${stats.cacheHits} from cache, `
      + `${stats.containerBytes} bytes stored, ${stats.values} values decoded, ${stats.excused} upstream path finding(s) excused), `
      + `checker ${checkerVersion}` : '')
    + `, ${Date.now() - t0} ms, peak RSS ${peakKiB} KiB (helper ${stats?.helperPeakRssKiB ?? 0} KiB)`);
  if (findings.length) {
    log(`check-served-trees: FAIL, ${findings.length} finding(s):`);
    for (const f of findings) log(`  ${f}`);
    return 1;
  }
  log('check-served-trees: PASS');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
