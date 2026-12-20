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
const OPENERS = /provenance\s*[:=]\s*\{|provenance(?:\.\w+)+\s*=\s*\{|provenance(?:\.\w+)+\.push\(\s*\{/g;

/** The source with comments and string/template contents replaced by spaces (positions kept). */
function blank(src) {
  let out = '', i = 0;
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { while (i < src.length && src[i] !== '\n') { out += ' '; i++; } continue; }
    if (c === '/' && d === '*') { while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; } out += '  '; i += 2; continue; }
    if (c === "'" || c === '"' || c === '`') {
      out += c; i++;
      while (i < src.length && src[i] !== c) { if (src[i] === '\\') { out += '  '; i += 2; continue; } out += src[i] === '\n' ? '\n' : ' '; i++; }
      out += c; i++; continue;
    }
    out += c; i++;
  }
  return out;
}

/** Every URL-ish key written into provenance in one source: [{line, key, opener}]. */
const SIDECAR = /format\s*:\s*(?:['"]blocktracer\/artifact-resolution@\d+['"]|ARTIFACT_RESOLUTION_FORMAT)/g;

export function scanSource(src) {
  const b = blank(src);
  const hits = [];
  // the literals to scan: provenance objects, and every artifact-resolution sidecar object (its
  // enclosing `{`, found by walking back from its `format:` key in the comment-free source)
  const opens = [...b.matchAll(OPENERS)].map((m) => ({ at: m.index + m[0].length, opener: m[0] }));
  for (const m of src.matchAll(SIDECAR)) {
    let i = m.index - 1, depth = 0;
    while (i >= 0) { if (b[i] === '}') depth++; else if (b[i] === '{') { if (depth === 0) break; depth--; } i--; }
    if (i >= 0) opens.push({ at: i + 1, opener: 'artifact-resolution sidecar' });
  }
  const walk = (start, end, path) => {
    // property segments at THIS literal's top level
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
      if (/^\s*\.\.\./.test(seg)) continue;
      const k = /^\s*([A-Za-z_$][\w$]*)\s*(:|$)/.exec(seg);
      if (!k) continue;
      const at = s0 + seg.indexOf(k[1]);
      const kp = `${path}.${k[1]}`;
      if (URLISH_RE.test(k[1])) hits.push({ line: src.slice(0, at).split('\n').length, key: k[1], path: kp });
      if (k[2] === ':') {
        // recurse into an object literal value, or the object literals of an array value
        const v0 = s0 + k.index + k[0].length;
        const vm = /^\s*(\[\s*)?\{/.exec(b.slice(v0, s1));
        if (vm) {
          let i = v0 + vm[0].length, dd = 1;
          const inner = i;
          while (i < s1 && dd > 0) { if (b[i] === '{') dd++; else if (b[i] === '}') dd--; i++; }
          walk(inner, i - 1, vm[1] ? `${kp}[]` : kp);
        }
      }
    }
  };
  for (const m of opens) {
    let i = m.at, depth = 1;
    while (i < b.length && depth > 0) { if (b[i] === '{') depth++; else if (b[i] === '}') depth--; i++; }
    const root = /push\(/.test(m.opener) ? `${m.opener.replace(/\.push\(.*$/, '').replace(/^.*?(provenance)/, '$1')}[]`
      : m.opener === 'artifact-resolution sidecar' ? 'artifact-resolution'
      : m.opener.replace(/\s*[:=]\s*\{$/, '').replace(/^.*?(provenance)/, '$1');
    walk(m.at, i - 1, root);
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
const EXEMPT_VALUE_PATHS = Object.freeze([
  { chain: /^solana(-|$)/, path: /^provenance\.accountProviders\[\d+\]$/ },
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
      && !EXEMPT_VALUE_PATHS.some((e) => e.chain.test(chain) && e.path.test(path))) out.push(path);
  };
  walk(snapshot?.provenance, 'provenance');
  return out;
}
