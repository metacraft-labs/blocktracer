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
//     `tools/chain/private-path-allowlist.json`: the exact paths a pinned
//     third-party release carries in its own debug information. A text is excused
//     only when it is an entry of a container's source-path table, EQUALS a listed
//     path byte for byte, and the trace's served transaction facts resolve a class
//     to that pinned release with no other contract positioned
//     (`upstreamExcuse`/`replayExcuse` below; the file's `_comment` states every
//     condition). The excuse is per path: every other text of the same table is
//     judged. In the table's stored bytes only the exact byte range of an excused
//     entry is removed; every other byte, a second copy of a listed path among
//     them, is judged. A missing or malformed file refuses the run.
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
//     serves positions or claims source level; the container its manifest names
//     (whose absence 6a fails for every trace) and every other container in its
//     trace directory decode and
//     hold no source path, no source-level function name and no source view; its
//     `calltrace.json` and `instructions.json` place nothing in source; the facts
//     claim no source level and name no source path (`native.replay.artifacts[].sources`
//     is absent or empty, a listed upstream path included), no refused class's
//     `src/<chain>/<class>/current.json` names a bundle, and none of those objects
//     carries `debug_symbols` or `file_map`. A `bindingRefusal` without
//     `sourceWithheld` fails on its own: the two must agree.
//  6a. EVERY TRACE AND EVERY FACTS OBJECT IS WHERE IT IS KEYED
//     (`traceManifestCheck`, `txFactsLayoutCheck`). Every trace directory `t/**`
//     holds a `manifest.json` stating its `chain` and `tx`, and that pair derives a
//     key (a chain no registry lists, an encoding outside the closed set or a
//     malformed tx fails), so no trace escapes the per-transaction checks; the
//     container it names is in the directory, for every trace; every
//     facts object is named by its tx's key form and
//     sits in the shard that tx derives (the chain's declared transaction encoding
//     over `identifier-encodings.json`, the rule `contract/shards.nim` writes by).
//     A tx is compared in its key form throughout (hex: case-insensitively).
//  7. NO PRIVATE PATH IN THE FACTS (`factsPrivatePathCheck`). Every string of every
//     served facts object, at any depth, is matched against the patterns; only a
//     listed path under the pinned, resolved class's `native.replay.artifacts[i].sources`
//     is excused.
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
/**
 * The helper's sources, relative to this directory: its own two, and the shared
 * derivation of where a transaction is keyed (`shards.nim`, `identifier_encoding.nim`
 * and the table the latter reads at compile time), which it imports rather than this
 * module restating.
 */
const HELPER_SOURCES = ['served_trees_scan.nim', 'served_trees_decode.nim',
  '../../src/blocktracer/contract/shards.nim', '../../src/blocktracer/contract/identifier_encoding.nim',
  'identifier-encodings.json'];
const JOBS_PER_BATCH = 2000;
export const PATTERNS_FILE = join(HERE, 'private-path-patterns.json');
export const PATTERNS_FORMAT = 'blocktracer/private-path-patterns@1';
export const ALLOWLIST_FILE = join(HERE, 'private-path-allowlist.json');
export const ALLOWLIST_FORMAT = 'blocktracer/private-path-allowlist@2';
/**
 * The verdict shape this module caches. Part of the checker version, so a verdict
 * cached in an older shape (without `display`) is never reused.
 */
const VERDICT_SHAPE = 'verdict/2';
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
    if (e.prefixes !== undefined) {
      return { why: `${at} (${e.name}) lists prefixes: format @2 excuses exact paths only (\`paths\`)` };
    }
    if (!Array.isArray(e.paths) || e.paths.length === 0) return { why: `${at} (${e.name}) lists no paths` };
    const seen = new Set();
    for (const p of e.paths) {
      const bad = unlistablePath(p);
      if (bad) return { why: `${at} (${e.name}) has the path ${JSON.stringify(p)}, which ${bad}` };
      if (seen.has(p)) return { why: `${at} (${e.name}) repeats the path ${JSON.stringify(p)}` };
      seen.add(p);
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
    entries.push({ name: e.name, paths: new Set(e.paths), contractClassId: c.contractClassId, origin: c.origin });
  }
  return { entries, digest: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * Why `p` cannot be an allow-listed path, or ''. A listed path is compared byte for
 * byte, so it must be the one spelling of a file: absolute, no `.` or `..` segment,
 * no empty segment, no trailing `/`, no backslash, no percent-escape, no control
 * character. A spelling that could be read as another path is refused rather than
 * normalised, so the list never names a file other than the one it shows.
 */
export function unlistablePath(p) {
  if (typeof p !== 'string' || p === '') return 'is not a non-empty string';
  if (!p.startsWith('/')) return 'is not absolute';
  if (p.endsWith('/')) return 'ends in / (a directory, not a file)';
  if (p.includes('//')) return 'holds an empty segment (//)';
  if (p.includes('\\')) return 'holds a backslash';
  if (p.includes('%')) return 'holds a percent sign (an escape could spell another path)';
  if (/[\x00-\x1f\x7f]/.test(p)) return 'holds a control character';
  if (p.split('/').some((s) => s === '.' || s === '..')) return 'holds a . or .. segment';
  return '';
}

/**
 * The allow-list entry that could excuse `text` as a source-path-table entry: the
 * text EQUALS, byte for byte, one of the entry's listed paths. `null` when none does.
 */
export function allowEntryFor(text, allow) {
  for (const e of allow?.entries ?? []) {
    if (e.paths.has(text)) return e.name;
  }
  return null;
}

/**
 * Each tree's client-registry rows by chain (`chains[<chain>]` of its newest
 * `registry/chains.v*.json`); a tree with no registry is read with the upload's.
 * Returns `rowOf(label, chain)` -> the row, or `undefined` for a chain neither
 * registry lists. The rows are handed to the helper whole: how a row declares its
 * identifiers is the shared derivation's to read (`parseChainIdentifierEncoding`).
 */
export function treeRegistryRows(roots) {
  const byLabel = new Map();
  for (const [label, root] of roots) {
    const reg = registryChains(root);
    if (reg.why) continue;
    byLabel.set(label, readJsonObject(join(root, reg.rel)).json.chains);
  }
  return (label, chain) => {
    const own = byLabel.get(label) ?? byLabel.get('upload');
    return own && Object.hasOwn(own, chain) ? own[chain] : undefined;
  };
}

/**
 * Where the producers key each `(label, chain, tx)` of `wanted`: the helper's
 * `--tx-keys` answer through the shared derivation (`txFactsPath`), as a Map `label\0chain\0tx` -> `{ok, key, factsPath}` or
 * `{ok: false, why}`. A tx whose chain no registry lists is answered `ok: false`
 * here, never keyed by a default.
 */
export function txKeys({ helper, wanted, rowOf, tmpDir }) {
  const out = new Map();
  const jobs = [];
  for (const [k, { label, chain, tx }] of wanted) {
    const row = rowOf(label, chain);
    if (row === undefined) { out.set(k, { ok: false, why: 'no client registry lists the chain, so its transaction encoding is unknown' }); continue; }
    jobs.push({ id: k, chain, row, tx });
  }
  if (jobs.length === 0) return out;
  mkdirSync(tmpDir, { recursive: true });
  const file = join(tmpDir, 'tx-keys.jsonl');
  writeFileSync(file, jobs.map((j) => JSON.stringify(j)).join('\n') + '\n');
  const r = spawnSync(helper, ['--tx-keys', file], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'inherit'] });
  rmSync(file, { force: true });
  for (const line of (r.stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    try { const j = JSON.parse(line); out.set(j.id, j); } catch { /* below */ }
  }
  for (const j of jobs) {
    if (!out.has(j.id)) out.set(j.id, { ok: false, why: `the key derivation returned no answer for it (exit ${r.status})` });
  }
  return out;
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
 * The path-table member's stored bytes are judged with ONLY the exact byte ranges of
 * excusable entries removed (`decoded.pathTable`, the helper's range of each path
 * id's text in `paths.dat`, matched against the run's `offset`): a listed text that
 * sits anywhere else in those bytes, and every byte before, after or between the
 * entries, is judged unchanged. A run without an offset, or a table without ranges,
 * has nothing removed. Nothing outside the path table is ever marked.
 */
export function privatePathCheck(decoded, { patterns, allow }) {
  const out = [];
  const membersHit = new Set();
  const first = (text) => patterns.find((p) => p.re.test(text));
  for (const t of decoded.texts ?? []) {
    const p = first(t.text);
    if (!p) continue;
    const what = `${t.at} holds a private-path-shaped text (pattern ${p.name})`;
    const section = t.at.split(':')[0];
    const entry = section === PATH_TABLE_SECTION ? allowEntryFor(t.text, allow) : null;
    if (entry) {
      out.push({ check: 'private-path', what, excuse: [entry] });
      continue;
    }
    out.push({ check: 'private-path', what });
    membersHit.add(section);
  }
  const ranges = Array.isArray(decoded.pathTable) ? decoded.pathTable : [];
  const rawHit = new Map();   // member -> {name, excuse?}
  for (const r of decoded.raw ?? []) {
    if (rawHit.has(r.member) && !rawHit.get(r.member).excuse) continue;
    const stem = r.member.split('.')[0];
    if (membersHit.has(r.member) || membersHit.has(stem)) continue;
    let rest = r.text;
    const used = new Set();
    if (r.member === PATH_TABLE_MEMBER && Number.isInteger(r.offset)) {
      for (const g of ranges) {
        if (!Array.isArray(g) || g.length !== 2 || !Number.isInteger(g[0]) || !Number.isInteger(g[1])) continue;
        const a = g[0] - r.offset;
        const b = g[1] - r.offset;
        if (a < 0 || b > r.text.length || b <= a) continue;
        const entry = allowEntryFor(r.text.slice(a, b), allow);
        if (!entry) continue;
        used.add(entry);
        // NULs keep every other byte where it was; no pattern continues through one.
        rest = rest.slice(0, a) + '\0'.repeat(b - a) + rest.slice(b);
      }
    }
    // What is left is judged first, so bytes an excused range only abutted (a text
    // that starts where an entry ends) are judged as starting there.
    const q = first(rest);
    if (q) { rawHit.set(r.member, { name: q.name }); continue; }
    const p = used.size === 0 ? null : first(r.text);
    if (!p) continue;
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
 * Why the served facts `replay` (`native.replay` of `factsRel`) cannot carry an
 * upstream excuse for the allow-list entries `es`, or ''. FAIL-CLOSED: every field
 * read here must be present and equal to what the entries state.
 *
 *  - `native.replay.artifacts[]` is a non-empty array of objects, each naming an
 *    `address`; no two entries name one address, and no two name one
 *    `contractClassId` (a duplicate makes "the" class of an address ambiguous);
 *  - for each entry: an artifact whose `contractClassId` equals the entry's, every
 *    such artifact `resolved: true` with an equal `origin`;
 *  - `native.replay.contractRungs[]` is an array of objects naming an `address`, no
 *    two naming one address; EVERY rung whose address is not an artifact of an
 *    entry's class states `positioned: 0`, whether or not its contract is in
 *    `artifacts[]` (a contract that ran with positioned steps and is missing from
 *    `artifacts[]` is not excused by its absence); and every other artifact has
 *    such a rung. So no contract but the pinned one contributed a source position,
 *    and no path-table entry can be another contract's.
 */
export function replayExcuse(replay, factsRel, es) {
  const arts = replay?.artifacts;
  if (!Array.isArray(arts) || arts.length === 0) return `${factsRel} carries no native.replay.artifacts[]`;
  const byAddr = new Map();
  const byClass = new Map();
  for (const [i, a] of arts.entries()) {
    if (!a || typeof a !== 'object' || typeof a.address !== 'string' || !a.address) {
      return `${factsRel} native.replay.artifacts[${i}] names no address`;
    }
    const ak = a.address.toLowerCase();
    if (byAddr.has(ak)) return `${factsRel} native.replay.artifacts[${byAddr.get(ak)}] and [${i}] name one address`;
    byAddr.set(ak, i);
    if (typeof a.contractClassId === 'string' && a.contractClassId) {
      const ck = a.contractClassId.toLowerCase();
      if (byClass.has(ck)) return `${factsRel} native.replay.artifacts[${byClass.get(ck)}] and [${i}] name one contractClassId`;
      byClass.set(ck, i);
    }
  }
  const pinnedAt = new Set();
  for (const e of es) {
    const mine = arts.flatMap((a, i) => (a.contractClassId === e.contractClassId ? [i] : []));
    if (mine.length === 0) return `${factsRel} names no native.replay.artifacts[].contractClassId equal to the entry's class`;
    if (!mine.every((i) => arts[i].resolved === true && arts[i].origin === e.origin)) {
      return `${factsRel} does not resolve that class (resolved: true) to the entry's origin`;
    }
    for (const i of mine) pinnedAt.add(i);
  }
  const rungs = replay.contractRungs;
  if (!Array.isArray(rungs)) return `${factsRel} carries no native.replay.contractRungs[]`;
  const rungAt = new Map();
  for (const [j, r] of rungs.entries()) {
    if (!r || typeof r !== 'object' || typeof r.address !== 'string' || !r.address) {
      return `${factsRel} native.replay.contractRungs[${j}] names no address`;
    }
    const rk = r.address.toLowerCase();
    if (rungAt.has(rk)) return `${factsRel} native.replay.contractRungs[${rungAt.get(rk)}] and [${j}] name one address`;
    rungAt.set(rk, j);
    const i = byAddr.get(rk);
    if (i !== undefined && pinnedAt.has(i)) continue;
    if (r.positioned !== 0) {
      return `${factsRel} native.replay.contractRungs[${j}] does not state positioned: 0 for a contract that is not `
        + (i === undefined ? 'in native.replay.artifacts[]' : 'of the pinned class');
    }
  }
  for (const [i, a] of arts.entries()) {
    if (pinnedAt.has(i)) continue;
    if (!rungAt.has(a.address.toLowerCase())) {
      return `${factsRel} carries another class (native.replay.artifacts[${i}]) with no native.replay.contractRungs[] entry stating positioned: 0`;
    }
  }
  return '';
}

/**
 * Whether the allow-list entries `names` excuse a finding in the container `rel`
 * of the tree `root` (labelled `label`): '' when they do, else why not. FAIL-CLOSED:
 * the trace's `manifest.json` names this container and states `chain` and `tx`; the
 * tree serves exactly one facts object for that tx (`d/<chain>/tx/<shard>/<tx>.json`,
 * matched by the chain's key form of the tx), which parses; and `replayExcuse`
 * finds nothing against its `native.replay`.
 */
export function upstreamExcuse({ root, label, rel, names, allow, facts, ids }) {
  const m = readJsonObject(join(root, dirname(rel), 'manifest.json'));
  if (!m.ok) return `the trace's manifest.json ${m.why}`;
  const declared = m.json.container;
  if (!declared || typeof declared !== 'object' || (declared.file ?? 'trace.ct') !== rel.split('/').pop()) {
    return 'the trace\'s manifest.json does not name this container';
  }
  const { chain, tx } = m.json;
  if (typeof chain !== 'string' || !chain || typeof tx !== 'string' || !tx) return 'the trace\'s manifest.json states no chain and tx';
  const found = facts.get(factsKey(label, chain, ids.txKey(label, chain, tx))) ?? [];
  if (found.length !== 1) return `the tree serves ${found.length} transaction facts object(s) for the trace's tx, not one`;
  const f = readJsonObject(join(root, found[0]));
  if (!f.ok) return `${found[0]} ${f.why}`;
  const es = [];
  for (const name of names) {
    const e = allow.entries.find((x) => x.name === name);
    if (!e) return `the allow-list has no entry ${name}`;
    es.push(e);
  }
  return replayExcuse(f.json.native?.replay, found[0], es);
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
 * The function names an instruction-level recording carries and nothing else: the
 * trace writer's synthetic `<toplevel>` and the AVM's own frames, one per enqueued
 * call (`enqueued-call-<n>`) and one per nested call context (`context<n>`) — the
 * frames `tools/chain/derive-calltrace.mjs` and `fold_rules.mjs` describe as having
 * no source path. Any other name is a source-level function name.
 */
export const REGISTER_FRAME = /^(?:<toplevel>|enqueued-call-\d+|context\d+)$/;
/**
 * The one path an instruction-level recording's path table holds: the transaction's
 * own bytecode pseudo-file, `/<family>/<tx>.avm` (`derive-instructions.mjs` publishes
 * it as `instructions.json`'s `path`). Its tx must be the trace's own.
 */
const INSTRUCTION_PATH = /^\/[A-Za-z0-9_-]+\/(0x[0-9A-Fa-f]+)\.avm$/;
/**
 * Keys that place a step or a frame in source. In a withheld transaction's
 * `calltrace.json` and `instructions.json` any of them carrying a value other than
 * `null` fails (the instruction listing's own top-level `path` excepted, which must
 * be the instruction path).
 */
const SOURCE_KEYS = ['path', 'paths', 'line', 'lines', 'column', 'file', 'files', 'source', 'sources',
  'sourceView', 'sourceViews', 'srcview', 'srcviews', 'sourceText'];

/** Every key path at which `json` carries one of `keys` with a non-null value. */
function deepKeysSet(json, keys, at = '', out = []) {
  if (!json || typeof json !== 'object') return out;
  for (const [k, v] of Object.entries(json)) {
    const here = Array.isArray(json) ? `${at}[${k}]` : (at ? `${at}.${k}` : k);
    if (!Array.isArray(json) && keys.includes(k) && v !== null && v !== undefined) out.push(here);
    deepKeysSet(v, keys, here, out);
  }
  return out;
}

/**
 * A trace directory's manifest is how its container is tied to a chain and a
 * transaction: every one of the checks above that reads served facts for a trace
 * reads them through it. So every trace directory `t/**` in either tree must hold a
 * `manifest.json` that parses and states a non-empty `chain` and `tx`, and that
 * `chain` and `tx` must derive a key (`ids.keyOf`: the chain is in a client registry,
 * its row declares an encoding the shared derivation reads, and the tx is well formed
 * in it). A trace that states neither, or whose tx cannot be keyed, would escape
 * every per-transaction judgement: no facts object could ever be matched to it.
 *
 * And the container the manifest names (`container.file`, default `trace.ct`) must
 * be in the trace directory, whatever the transaction: a deploy that serves a
 * manifest whose container is not there serves a trace whose bytes are missing, and
 * no check can judge bytes that are not there. (A name outside the directory is
 * check 6's finding for a withheld transaction; here it is judged by name only.)
 */
export function traceManifestCheck({ roots, walk, fail, ids }) {
  for (const [dir, labels] of walk.traceDirs) {
    for (const label of labels) {
      const at = `${label}:${dir}/manifest.json`;
      const file = join(roots.get(label), dir, 'manifest.json');
      if (!existsSync(file)) { fail('trace-manifest', at, 'is missing, so the trace is tied to no chain and transaction'); continue; }
      const m = readJsonObject(file);
      if (!m.ok) { fail('trace-manifest', at, `${m.why}, so the trace is tied to no chain and transaction`); continue; }
      let stated = true;
      for (const k of ['chain', 'tx']) {
        if (typeof m.json[k] !== 'string' || m.json[k] === '') {
          fail('trace-manifest', at, `states no ${k}, so no served facts can be judged against the trace`);
          stated = false;
        }
      }
      const c = m.json.container;
      const cfile = c && typeof c === 'object' && c.file !== undefined ? c.file : 'trace.ct';
      if (typeof cfile !== 'string' || cfile === '' || cfile.includes('/') || cfile.includes('\\') || cfile === '.' || cfile === '..') {
        fail('trace-manifest', at, 'names a container outside its trace directory');
      } else if (!existsSync(join(roots.get(label), dir, cfile))) {
        fail('trace-manifest', at, `names the container ${cfile}, which the trace directory does not hold`);
      }
      if (!stated) continue;
      const a = ids.keyOf(label, m.json.chain, m.json.tx);
      if (!a?.ok) {
        fail('trace-manifest', at, `its chain and tx cannot be keyed (${a?.why ?? 'no answer'}), `
          + 'so no served facts can be judged against the trace');
      }
    }
  }
}

/**
 * Every served transaction-facts object sits where the producers write it:
 * `d/<chain>/tx/<shard>/<name>.json`, where `<name>` is the tx in its chain's KEY
 * form and `<shard>` is `shardKeyFor` of it, read through the chain's registry row. A facts object elsewhere
 * is one no reader looks up, and one the per-transaction checks would key wrongly.
 * Both are derived by the helper through `txFactsPath` (`contract/shards.nim`), the
 * function the producers write with.
 */
export function txFactsLayoutCheck({ walk, fail, ids }) {
  for (const { label, rel } of walk.txFactsFiles) {
    const [, chain, , , file] = rel.split('/');
    const a = ids.keyOf(label, chain, file.slice(0, -'.json'.length));
    if (!a?.ok) { fail('tx-facts', `${label}:${rel}`, `where it belongs cannot be derived: ${a?.why ?? 'no answer'}`); continue; }
    if (a.factsPath !== rel) {
      const want = a.factsPath.split('/');
      const have = rel.split('/');
      fail('tx-facts', `${label}:${rel}`, want[4] !== have[4] ? 'is not named by the tx\'s key form'
        : `sits in shard ${have[3]}, and its tx derives shard ${want[3]}`);
    }
  }
}

/**
 * Check 6: a served transaction whose facts withhold source shows none. The facts
 * object is `d/<chain>/tx/<shard>/<tx>.json`; the withholding fields are
 * `native.replay.sourceWithheld` and `native.replay.artifacts[].bindingRefusal`
 * (any value but absent, `false` or `null` sets them). For such a transaction, in
 * the tree that serves the facts:
 *
 *  - a `bindingRefusal` without `sourceWithheld` fails (the two must agree);
 *  - `native.replay.sourceLevel` set fails (a source-level claim);
 *  - every trace whose `manifest.json` states that `chain` and `tx` (the tx compared
 *    in the chain's key form): a non-empty `sourceBundles` fails;
 *    `execution.sourceLevel` set fails; a `positions.json` that does not state
 *    `positioned: 0` with no `paths` fails;
 *  - the facts naming a source path: any `native.replay.artifacts[i].sources` that is
 *    not absent, `null` or empty fails, whatever the path (a listed upstream path,
 *    excused by check 7 elsewhere, is not excused here);
 *  - that trace's OWN container, as decoded, and every other container in its trace
 *    directory, named by the manifest or not: a path-table entry other than the
 *    transaction's instruction path, a function name other than an instruction-level
 *    frame (`REGISTER_FRAME`), or any source view fails, and so does a container that
 *    did not decode (a manifest naming a container the directory does not hold
 *    fails for every trace, in `traceManifestCheck`);
 *  - that trace's `calltrace.json` and `instructions.json`: a frame name other than
 *    an instruction-level frame, or a source-placing key (`SOURCE_KEYS`) with a value
 *    other than `null`, fails (the listing's own `path` must be the instruction
 *    path); either file that does not parse fails;
 *  - each refused class's pointer `src/<chain>/<contractClassId>/current.json`
 *    naming a bundle (`bundle` or `sourceBundleId`) fails;
 *  - the facts, those manifests, positions, call traces and listings, and every
 *    bundle file named above that the tree holds: a `debug_symbols` or `file_map`
 *    key at any depth fails.
 *
 * An unparsable facts object fails, since whether it withholds cannot be read.
 */
export function executedClassDisplayCheck({ roots, walk, fail, ids, decoded }) {
  // Every container of each tree by the trace directory it sits in: the nearest
  // `t/**` trace directory above it, at any depth (a container inside a deeper trace
  // directory is that trace's).
  const byTraceDir = new Map();   // `label\0dir` -> [container rel]
  for (const [crel, labels] of walk.containers) {
    let d = dirname(crel);
    while (d !== '.' && d !== '' && !walk.traceDirs.has(d)) d = dirname(d);
    if (!walk.traceDirs.has(d)) continue;
    for (const label of labels) {
      if (!walk.traceDirs.get(d).has(label)) continue;
      const k = `${label}\0${d}`;
      if (!byTraceDir.has(k)) byTraceDir.set(k, []);
      byTraceDir.get(k).push(crel);
    }
  }
  const containersOf = (label, dir) => byTraceDir.get(`${label}\0${dir}`) ?? [];
  // Every trace, by the (tree, chain, tx) its manifest states, tx in key form.
  const traces = new Map();
  for (const [dir, labels] of walk.traceDirs) {
    for (const label of labels) {
      const m = readJsonObject(join(roots.get(label), dir, 'manifest.json'));
      if (!m.ok || typeof m.json.chain !== 'string' || typeof m.json.tx !== 'string') continue;   // traceManifestCheck
      const k = factsKey(label, m.json.chain, ids.txKey(label, m.json.chain, m.json.tx));
      if (!traces.has(k)) traces.set(k, []);
      traces.get(k).push({ dir, manifest: m.json });
    }
  }
  for (const [key, rels] of walk.txFacts) {
    const [label, chain] = key.split('\0');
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
      const shows = (at, what) => fail('executed-class', at, `${what} for a transaction whose facts withhold source (${why})`);
      const debugIn = (label2, rel2, json) => {
        const k = deepKey(json, DEBUG_KEYS);
        if (k) fail('executed-class', `${label2}:${rel2}`, `carries ${k} for a transaction whose facts withhold source (${object}: ${why})`);
      };
      debugIn(label, rel, f.json);
      // The facts themselves name no source path: every artifact's `sources` is
      // absent, null or empty. A listed upstream path is no exception here.
      for (const [i, a] of arts.entries()) {
        if (!a || typeof a !== 'object' || a.sources === undefined || a.sources === null) continue;
        const n = Array.isArray(a.sources) ? a.sources.length
          : (typeof a.sources === 'object' ? Object.keys(a.sources).length : 1);
        if (n > 0) fail('executed-class', object, `names ${n} source path(s) in native.replay.artifacts[${i}].sources while ${why}`);
      }
      const bundleFile = (bundleRel) => {
        // Only a path inside the tree: no absolute path, no `..` segment.
        if (typeof bundleRel !== 'string' || bundleRel.startsWith('/') || bundleRel.split('/').includes('..')) return;
        if (!existsSync(join(root, bundleRel))) return;
        const b = readJsonObject(join(root, bundleRel));
        if (b.ok) debugIn(label, bundleRel, b.json);
      };
      // The path's tx as the trace's manifest spells it, or in its key form.
      const isInstructionPath = (p, tx) => {
        const m = INSTRUCTION_PATH.exec(p);
        return !!m && typeof tx === 'string' && (m[1] === tx || m[1] === ids.txKey(label, chain, tx));
      };
      for (const { dir, manifest } of traces.get(key) ?? []) {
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
        // The trace's own container, as the scan decoded it, and every other
        // container the trace directory holds, named by the manifest or not.
        const judgeContainer = (crel) => {
          const d = decoded.get(`${label}\0${crel}`);
          const cat = `${label}:${crel}`;
          if (!d) {
            shows(cat, 'was not decoded, so what it shows cannot be judged');
            return;
          }
          const paths = d.paths.filter((p) => !isInstructionPath(p, manifest.tx));
          if (paths.length) shows(cat, `its path table holds ${paths.length} source path(s)`);
          const funcs = d.funcs.filter((n) => !REGISTER_FRAME.test(n));
          if (funcs.length) shows(cat, `its function table holds ${funcs.length} source-level function name(s)`);
          if (d.srcviews > 0) shows(cat, `it carries ${d.srcviews} source view(s)`);
        };
        const cfile = manifest.container && typeof manifest.container === 'object' && manifest.container.file !== undefined
          ? manifest.container.file : 'trace.ct';
        let named = null;
        if (typeof cfile !== 'string' || cfile === '' || cfile.includes('/') || cfile.includes('\\') || cfile === '.' || cfile === '..') {
          shows(at, 'names a container outside its trace directory');
        } else if (existsSync(join(root, dir, cfile))) {
          named = `${dir}/${cfile}`;
          judgeContainer(named);
        }   // a named container the directory lacks fails for every trace (traceManifestCheck)
        for (const crel of containersOf(label, dir)) {
          if (crel !== named) judgeContainer(crel);
        }
        // The call trace and the instruction listing beside it.
        for (const side of ['calltrace.json', 'instructions.json']) {
          const file = join(root, dir, side);
          if (!existsSync(file)) continue;
          const sat = `${label}:${dir}/${side}`;
          const j = readJsonObject(file);
          if (!j.ok) { shows(sat, `${j.why}, so what it shows cannot be read`); continue; }
          debugIn(label, `${dir}/${side}`, j.json);
          const frames = side === 'calltrace.json' && Array.isArray(j.json.frame) ? j.json.frame : [];
          const named = frames.filter((fr) => !(fr && typeof fr === 'object' && typeof fr.name === 'string' && REGISTER_FRAME.test(fr.name)));
          if (named.length) shows(sat, `holds ${named.length} frame(s) with a source-level function name`);
          let keys = deepKeysSet(j.json, SOURCE_KEYS);
          if (side === 'instructions.json' && keys.includes('path')) {
            keys = keys.filter((k) => k !== 'path');
            if (typeof j.json.path !== 'string' || !isInstructionPath(j.json.path, manifest.tx)) {
              shows(sat, 'names a path other than the transaction\'s instruction path');
            }
          }
          if (keys.length) shows(sat, `places ${keys.length} item(s) in source (${keys.slice(0, 3).join(', ')}${keys.length > 3 ? ', …' : ''})`);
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
 * Check 7: no private path in the served transaction facts. Every string of every
 * facts object `d/<chain>/tx/<shard>/<tx>.json` in either tree, keys included and at
 * any depth (`native.replay.artifacts[].sources` among them), is matched against the
 * private-path patterns. The one exception is the allow-list's, per path: a string
 * under `native.replay.artifacts[i].sources` that EQUALS a listed path of an entry
 * whose class `artifacts[i]` resolves (`resolved: true`, equal `contractClassId` and
 * `origin`). A finding names the pattern and the field, never the text. An unparsable
 * facts object is check 6's finding.
 */
export function factsPrivatePathCheck({ roots, walk, fail, patterns, allow }) {
  for (const { label, rel } of walk.txFactsFiles) {
    const f = readJsonObject(join(roots.get(label), rel));
    if (!f.ok) continue;
    const arts = f.json.native?.replay?.artifacts;
    const excusing = (i) => {
      const a = Array.isArray(arts) ? arts[i] : null;
      if (!a || typeof a !== 'object' || a.resolved !== true) return [];
      return (allow?.entries ?? []).filter((e) => a.contractClassId === e.contractClassId && a.origin === e.origin);
    };
    const visit = (v, at, under) => {
      const judge = (text, where) => {
        const p = patterns.find((q) => q.re.test(text));
        if (!p) return;
        if (under !== null && excusing(under).some((e) => e.paths.has(text))) return;
        fail('private-path', `${label}:${rel}`, `${where} holds a private-path-shaped text (pattern ${p.name})`);
      };
      if (typeof v === 'string') { judge(v, at || '(the document)'); return; }
      if (!v || typeof v !== 'object') return;
      for (const [k, x] of Object.entries(v)) {
        const here = Array.isArray(v) ? `${at}[${k}]` : (at ? `${at}.${k}` : k);
        if (!Array.isArray(v)) judge(k, `the key ${here}`);
        // `native.replay.artifacts[i].sources` and below: the only place a listed path may be excused.
        let u = under;
        const m = /^native\.replay\.artifacts\[(\d+)\]\.sources$/.exec(here);
        if (m) u = Number(m[1]);
        visit(x, here, u);
      }
    };
    visit(f.json, '', null);
  }
}

/**
 * Judgements over the walked trees, run after the checks above; each entry is
 * `({ roots, site, live, chains, walk, fail, ids, decoded, patterns, allow }) => void`.
 */
export const PER_CLASS_CHECKS = [traceManifestCheck, txFactsLayoutCheck, executedClassDisplayCheck, factsPrivatePathCheck];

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
  const w = { objects: 0, containers: new Map(), traceDirs: new Map(), pointers: [], txFacts: new Map(), txFactsFiles: [] };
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
          // Keyed later (keyTxFacts) by the tx in its chain's key form; where the
          // file sits is txFactsLayoutCheck's to judge.
          w.txFactsFiles.push({ label, rel: r });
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
function scanContainers({ roots, walk, helper, cacheDir, checkerVersion, ctx, fail, log, decoded }) {
  const stats = { containers: 0, scanned: 0, cacheHits: 0, containerBytes: 0, values: 0, helperPeakRssKiB: 0, excused: 0 };
  const verdictDir = join(cacheDir, 'verdicts');
  const tmpDir = join(cacheDir, 'tmp', `${process.pid}`);
  const pending = [];   // {id, path, object, label, rel, cachePath, containerHash}
  const report = (object, label, rel, v) => {
    if (!v.ok) { fail('container', object, `undecodable: ${v.why}`); return; }
    decoded.set(`${label}\0${rel}`, v.display);
    stats.values += v.values ?? 0;
    for (const f of v.findings) {
      if (Array.isArray(f.excuse)) {
        const why = upstreamExcuse({ root: roots.get(label), label, rel, names: f.excuse, allow: ctx.allow, facts: walk.txFacts, ids: ctx.ids });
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
    // What the container would SHOW, kept for the per-transaction judgements (check 6):
    // its path and function tables and how many source views it carries.
    const sec = (name) => (d.texts ?? []).filter((t) => t.at.split(':')[0] === name).map((t) => t.text);
    const display = { paths: sec('paths'), funcs: sec('funcs'), srcviews: sec('srcviews').length };
    return { ok: true, values: d.values, findings, display };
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
          && cached.json.checkerVersion === checkerVersion && cached.json.verdict
          && (!cached.json.verdict.ok || cached.json.verdict.display)) {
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
    checkerVersion = `${v.stdout.trim()}+${VERDICT_SHAPE}+patterns:${pats.digest.slice(0, 16)}+allow:${allow.digest.slice(0, 16)}`;
  } catch (e) {
    fail('container', '(helper)', `the container check cannot run: ${e.message}`);
  }
  // A transaction id in its chain's KEY form (hex: lower case), so the tx a manifest
  // states and the name of a facts object compare as the producers key them. The
  // helper derives it (`txFactsPath`); without the helper every lookup misses, and
  // the run has already failed on the helper.
  const wanted = new Map();
  const want = (label, chain, tx) => {
    if (typeof chain === 'string' && chain && typeof tx === 'string' && tx) wanted.set(factsKey(label, chain, tx), { label, chain, tx });
  };
  for (const { label, rel } of walk.txFactsFiles) {
    const parts = rel.split('/');
    want(label, parts[1], parts[4].slice(0, -'.json'.length));
  }
  for (const [dir, labels] of walk.traceDirs) {
    for (const label of labels) {
      const m = readJsonObject(join(roots.get(label), dir, 'manifest.json'));
      if (m.ok) want(label, m.json.chain, m.json.tx);
    }
  }
  const keyed = helper ? txKeys({ helper, wanted, rowOf: treeRegistryRows(roots), tmpDir: join(cacheDir, 'tmp', `keys-${process.pid}`) })
    : new Map();
  const ids = {
    keyOf: (label, chain, tx) => keyed.get(factsKey(label, chain, tx)) ?? { ok: false, why: 'the key derivation did not run' },
    txKey: (label, chain, tx) => { const a = keyed.get(factsKey(label, chain, tx)); return a?.ok ? a.key : tx; },
  };
  for (const { label, rel } of walk.txFactsFiles) {
    const parts = rel.split('/');
    const k = factsKey(label, parts[1], ids.txKey(label, parts[1], parts[4].slice(0, -'.json'.length)));
    if (!walk.txFacts.has(k)) walk.txFacts.set(k, []);
    walk.txFacts.get(k).push(rel);
  }

  let stats = null;
  const decoded = new Map();   // `label\0rel` -> what the container shows (`display`)
  if (helper && checkerVersion) {
    stats = scanContainers({ roots, walk, helper, cacheDir, checkerVersion, ctx: { patterns: pats.patterns, allow, ids }, fail, log, decoded });
  }

  // 6 and 7. The per-class judgements (PER_CLASS_CHECKS).
  for (const check of PER_CLASS_CHECKS) {
    check({ roots, site: o.site, live: o.live, chains, walk, fail, ids, decoded, patterns: pats.patterns, allow });
  }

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
