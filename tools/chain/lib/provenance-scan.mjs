// provenance-scan.mjs: find every place a tools/chain producer could put a node URL or host into
// PROVENANCE (published: snapshot.json, the chain summary, the R2 observation record). Used by
// node-trust-selftest to scan ALL producers, discovered, not a hard-coded list (Chain-Data-
// Ingestion §4.9: no node URL or host is ever published).
//
// Static, by design: every object literal written to provenance (`provenance: {`,
// `provenance = {`, `provenance.x = {`, `provenance.x.push({`) is brace-matched, comments and
// string contents are blanked, and a URL-ish KEY at a property position (keyed or shorthand) is
// reported.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// A key NAMING a URL, host or node: matched at the END of the key, any case (`rpcUrl`,
// `accessNode`, `accountProviders`, `baseURI`), so `endpointControl` (a measurement) and
// `rollupAddress` (a contract) are not.
export const URLISH_RE = /(url|uri|endpoint|host|hostname|rpc|providers?|server|gateway|accessnode|origin|domain)s?$/i;

// THE ONLY EXEMPTIONS, each by FILE and EXACT PATH, never by key name: a public third-party data
// source a producer must attribute (Data-Contract, snapshot.provenance; the terms table
// sol-source-terms.json requires it). Anything else URL-ish beside it is still reported.
export const EXEMPT = Object.freeze([
  { file: 'produce-sol-snapshot.mjs', path: 'provenance.accountProviders' },
]);
const OPENERS = /\bprovenance\s*[:=]\s*\{|\bprovenance(?:\??\.\w+)+\.push\(\s*\{/g;

/** The source with comments, string/template contents and REGEX LITERALS replaced by spaces
 *  (positions kept). A regex literal is recognised where an expression may start (after an
 *  operator, an opening bracket, a comma or semicolon, or `return` / `typeof` / …): without
 *  that, a quote inside `/(['"])/` opened a phantom string that blanked the rest of the file. */
function blank(src) {
  let out = '', i = 0;
  const regexMayStart = () => {
    let j = out.length - 1;
    while (j >= 0 && /\s/.test(out[j])) j--;
    if (j < 0) return true;
    if (/[(,=:[!&|?{};+\-*%<>~^]/.test(out[j])) return true;
    const word = /([A-Za-z_$][\w$]*)$/.exec(out.slice(0, j + 1));
    return !!word && ['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await'].includes(word[1]);
  };
  const keep = (ch) => (ch === '\n' ? '\n' : ' ');
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { while (i < src.length && src[i] !== '\n') { out += ' '; i++; } continue; }
    if (c === '/' && d === '*') { while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += keep(src[i]); i++; } out += '  '; i += 2; continue; }
    if (c === '/' && regexMayStart()) {
      out += '/'; i++;
      let inClass = false;
      while (i < src.length && src[i] !== '\n' && (inClass || src[i] !== '/')) {
        if (src[i] === '\\') { out += '  '; i += 2; continue; }
        if (src[i] === '[') inClass = true; else if (src[i] === ']') inClass = false;
        out += ' '; i++;
      }
      if (src[i] === '/') { out += '/'; i++; }
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      out += c; i++;
      // a '…' or "…" string ENDS at a newline (JS cannot continue one there), so a quote the
      // blanker mistook for a string start (e.g. in a regex after `)`) hides one line at most
      while (i < src.length && src[i] !== c && !(c !== '`' && src[i] === '\n')) { if (src[i] === '\\') { out += '  '; i += 2; continue; } out += keep(src[i]); i++; }
      if (src[i] === c) { out += c; i++; }
      continue;
    }
    out += c; i++;
  }
  return out;
}

/** Every URL-ish key written into provenance in one source: [{line, key, path}].
 *
 * Every way a member gets there is read: an object literal assigned or pushed to provenance
 * (`provenance: {`, `x.provenance = {`, `p.rerecordings.push({`), recursively, with QUOTED keys
 * (`'endpoint':`, `"url":`) and the object literals inside a SPREAD (`...{ url }`,
 * `...(c ? { host } : {})`); a member ASSIGNMENT (`snap.provenance.endpoint = u`,
 * `snap.provenance['url'] = u`); the object literals passed to `Object.assign(…provenance…, …)`;
 * and every artifact-resolution sidecar object. */
const SIDECAR = /format\s*:\s*(?:['"]blocktracer\/artifact-resolution@\d+['"]|ARTIFACT_RESOLUTION_FORMAT)/g;
// member chain after `provenance`, in the comment- and string-blanked source: `.x` or `['…']`
const MEMBER = String.raw`(?:\??\.[A-Za-z_$][\w$]*|\[\s*['"][^'"\n]*['"]\s*\])`;
const ASSIGN = new RegExp(String.raw`\bprovenance((?:${MEMBER})+)\s*=(?![=>])`, 'g');
const OBJ_ASSIGN = /\bObject\.assign\(\s*[\w$.?]*\bprovenance\b[\w$.?[\]'" ]*,/g;

export function scanSource(src) {
  const b = blank(src);
  const hits = [];
  const lineAt = (i) => src.slice(0, i).split('\n').length;
  const closeOf = (open) => { // index of the brace closing the `{` at `open`
    let i = open + 1, d = 1;
    while (i < b.length && d > 0) { if (b[i] === '{') d++; else if (b[i] === '}') d--; i++; }
    return i - 1;
  };
  // member names of a chain like `.rerecordings['url']`, read from the ORIGINAL source
  const members = (from, to) => [...src.slice(from, to).matchAll(/\.([A-Za-z_$][\w$]*)|\[\s*['"]([^'"\n]*)['"]\s*\]/g)]
    .map((m) => m[1] ?? m[2]);
  const report = (key, at, path) => { if (URLISH_RE.test(key)) hits.push({ line: lineAt(at), key, path }); };

  // every TOP-LEVEL `{…}` inside [from, to): the object literals of a spread or an argument list
  const literalsIn = (from, to) => {
    const out = [];
    for (let i = from; i < to; i++) if (b[i] === '{') { const c = closeOf(i); out.push([i, c]); i = c; }
    return out;
  };

  const walk = (start, end, path) => { // the literal's body is b[start, end)
    let d = 0, segStart = start;
    const segs = [];
    for (let i = start; i <= end; i++) {
      const ch = b[i];
      if (i === end || (d === 0 && ch === ',')) { segs.push([segStart, i]); segStart = i + 1; continue; }
      if (ch === '{' || ch === '[' || ch === '(') d++;
      if (ch === '}' || ch === ']' || ch === ')') d--;
    }
    for (const [s0, s1] of segs) {
      const seg = b.slice(s0, s1);
      const lead = seg.search(/\S/);
      if (lead < 0) continue;
      if (seg.startsWith('...', lead)) { // a spread: walk the object literals it spreads, same path
        for (const [o, c] of literalsIn(s0 + lead + 3, s1)) walk(o + 1, c, path);
        continue;
      }
      let key, after;
      const q = b[s0 + lead];
      if (q === "'" || q === '"') { // a QUOTED key, read from the original source
        const close = b.indexOf(q, s0 + lead + 1);
        key = src.slice(s0 + lead + 1, close);
        after = close + 1;
      } else {
        const k = /^[A-Za-z_$][\w$]*/.exec(seg.slice(lead));
        if (!k) continue;
        key = k[0];
        after = s0 + lead + key.length;
      }
      const colon = /^\s*:/.exec(b.slice(after, s1));
      if (!colon && !/^\s*$/.test(b.slice(after, s1)) && !/^\s*\(/.test(b.slice(after, s1))) continue;
      const kp = `${path}.${key}`;
      report(key, s0 + lead, kp);
      if (colon) { // recurse into an object literal value, or the object literals of an array value
        const v0 = after + colon[0].length;
        const vm = /^\s*(\[\s*)?\{/.exec(b.slice(v0, s1));
        if (vm) { const o = v0 + vm[0].length - 1; walk(o + 1, closeOf(o), vm[1] ? `${kp}[]` : kp); }
      }
    }
  };

  // 1. object literals written to provenance, and artifact-resolution sidecars
  for (const m of b.matchAll(OPENERS)) {
    const o = m.index + m[0].length - 1;
    const root = /push\(/.test(m[0]) ? `${m[0].replace(/\.push\(.*$/s, '').replace(/^.*?(provenance)/s, '$1')}[]`
      : m[0].replace(/\s*[:=]\s*\{$/s, '').replace(/^.*?(provenance)/s, '$1');
    walk(o + 1, closeOf(o), root.replace(/\s+/g, ''));
  }
  for (const m of src.matchAll(SIDECAR)) {
    if (b.slice(m.index, m.index + 6) !== 'format') continue; // inside a comment or string
    let i = m.index - 1, depth = 0;
    while (i >= 0) { if (b[i] === '}') depth++; else if (b[i] === '{') { if (depth === 0) break; depth--; } i--; }
    if (i >= 0) walk(i + 1, closeOf(i), 'artifact-resolution');
  }
  // 2. a member ASSIGNED: the last member named is the key; an object literal value is walked
  for (const m of b.matchAll(ASSIGN)) {
    const chainFrom = m.index + 'provenance'.length;
    const names = members(chainFrom, chainFrom + m[1].length);
    const path = ['provenance', ...names].join('.');
    report(names[names.length - 1], m.index, path);
    const v = /^\s*\{/.exec(b.slice(m.index + m[0].length));
    if (v) { const o = m.index + m[0].length + v[0].length - 1; walk(o + 1, closeOf(o), path); }
  }
  // 3. Object.assign(<…provenance…>, {…}, …): every literal argument, at the target's path
  for (const m of b.matchAll(OBJ_ASSIGN)) {
    const pv = b.indexOf('provenance', m.index) + 'provenance'.length;
    const path = ['provenance', ...members(pv, m.index + m[0].length - 1)].join('.');
    let d = 1, i = m.index + m[0].length;
    while (i < b.length && d > 0) { if (b[i] === '(') d++; else if (b[i] === ')') d--; i++; }
    for (const [o, c] of literalsIn(m.index + m[0].length, i - 1)) walk(o + 1, c, path);
  }
  return hits;
}

/** Every producer module under tools/chain (and lib/), selftests excluded. */
export function producerFiles(dir) {
  const out = [];
  for (const sub of ['.', 'lib']) {
    for (const f of readdirSync(join(dir, sub))) {
      if (f.endsWith('.mjs') && !f.includes('selftest') && f !== 'provenance-scan.mjs') out.push(join(dir, sub, f));
    }
  }
  return out.sort();
}

/** Every hit in every producer, minus the EXEMPT (file, exact path) pairs. */
export function scanAll(dir) {
  return producerFiles(dir).flatMap((f) => scanSource(readFileSync(f, 'utf8')).map((h) => ({ file: f, ...h })))
    .filter((h) => !EXEMPT.some((e) => h.file.endsWith(`/${e.file}`) && h.path === e.path));
}

const VALUE_RE = /[a-z][a-z0-9+.-]*:\/\/|\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|org|net|io|dev|xyz|app|cloud|network|tech|co|ai|internal|local|lan|arpa)\b|\b\d{1,3}(?:\.\d{1,3}){3}\b/i;
// THE ONLY VALUE EXEMPTIONS, each by CHAIN, EXACT PATH and the exact VALUES it allows
// (Data-Contract, snapshot.provenance: attributed public sources may be named, nodes never):
//   - Solana `provenance.accountProviders[n]`: a public data source, and ONLY one the committed
//     terms table (sol-source-terms.json) lists, so the attribution cannot name anything else;
//   - Starknet `provenance.executor`: the executor's build string may name its package registry
//     `crates.io` and no other host.
const SOL_TERMS = Object.keys(JSON.parse(readFileSync(new URL('../sol-source-terms.json', import.meta.url), 'utf8')).sources ?? {});
const HOSTLIKE = new RegExp(VALUE_RE.source, 'gi');
export const EXEMPT_VALUE_PATHS = Object.freeze([
  { chain: /^solana(-|$)/, path: /^provenance\.accountProviders\[\d+\]$/, allows: (v) => SOL_TERMS.includes(v) },
  { chain: /^starknet(-|$)/, path: /^provenance\.executor$/,
    allows: (v) => !/:\/\//.test(v) && (v.match(HOSTLIKE) ?? []).every((h) => h.toLowerCase() === 'crates.io') },
]);

/** VALUE check on a produced snapshot: every string under provenance that holds a URL, host or
 *  IP, by exact path, except an EXEMPT attribution path for that chain. Empty = publishable. */
export function provenanceValueProblems(snapshot) {
  const chain = String(snapshot?.provenance?.chain ?? '');
  const out = [];
  const walk = (v, path) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    else if (typeof v === 'string' && VALUE_RE.test(v)
      && !EXEMPT_VALUE_PATHS.some((e) => e.chain.test(chain) && e.path.test(path) && e.allows(v))) out.push(path);
  };
  walk(snapshot?.provenance, 'provenance');
  return out;
}

// ── which tools WRITE a snapshot ─────────────────────────────────────────────────────────────
// A tool is a CANDIDATE writer when its code (comments removed) names `snapshot.json` or the
// snapshot format (lib/snapshot-format.mjs, SNAPSHOT_FORMAT, assertWritableSnapshot) AND it
// writes, renames or copies any file (fs.writeFile*, appendFile*, rename*, copyFile*, cpSync,
// createWriteStream, or a writeJson / atomic-write helper). Every candidate calls
// assertPublishableProvenance, unless it is listed here with the reason it never writes a
// snapshot.
export const NOT_SNAPSHOT_WRITERS = Object.freeze({
  'capture-eth-range.mjs': 'writes its run log and done marker; reads snapshots only',
  'chain-health.mjs': 'writes its health report (--out); reads snapshots only',
  'check-aptos-listings.mjs': 'writes one module\'s bytes into its own temporary directory to disassemble them; reads snapshots only',
  'derive-calltrace.mjs': 'writes <snapshot>/calltrace/<tx>.json sidecars, which carry no provenance',
  'derive-instructions.mjs': 'writes <snapshot>/instructions/<tx>.json sidecars, which carry no provenance',
  'derive-positions.mjs': 'writes <snapshot>/positions/<tx>.json sidecars, which carry no provenance',
  'eth-yield-reading.mjs': 'writes its yield reading (--out); reads snapshots only',
  'sui-yield-reading.mjs': 'writes its yield reading (--out); reads snapshots only',
  'lib/redecided-set.mjs': 'writes a re-decided set\'s SEALED.json; never a snapshot',
  'make-readable-container.mjs': 'writes a container (.ct); reads snapshots only',
  'resolve-frozen-artifacts.mjs': 'writes source sidecars and artifact-resolution.json, whose literals the static scan reads',
  'produce-eth-snapshot-control.mjs': 'a CHECKER\'s control: writes mutated copies into its own temporary work directory, never a published tree',
});
const WRITE_CALL = /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|renameSync|rename|copyFile(?:Sync)?|cpSync|writeJson|writeFileAtomic|atomicWrite\w*|createWriteStream)\s*\(/;
const SNAPSHOT_SIGNAL = /snapshot\.json|snapshot-format\.mjs|\bSNAPSHOT_FORMAT\b|\bassertWritableSnapshot\b/;

/** Candidate snapshot writers that do not call the gate and are not listed: [{file}] (relative). */
export function ungatedSnapshotWriters(dir) {
  const out = [];
  for (const f of producerFiles(dir)) {
    const rel = f.slice(dir.length + 1);
    if (rel === 'lib/publishable.mjs' || rel === 'lib/snapshot-format.mjs') continue;
    const code = blank(readFileSync(f, 'utf8')).replace(/(['"`])\s*\1/g, '');
    const src = readFileSync(f, 'utf8');
    const named = SNAPSHOT_SIGNAL.test(src.split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n'));
    if (!named || !WRITE_CALL.test(code)) continue;
    if (/assertPublishableProvenance\(/.test(code) || Object.hasOwn(NOT_SNAPSHOT_WRITERS, rel)) continue;
    out.push(rel);
  }
  return out;
}
