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

export const URLISH_KEYS = ['endpoint', 'url', 'rpcUrl', 'nodeUrl', 'rpc', 'host', 'baseUrl'];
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
  for (const m of opens) {
    let i = m.at, depth = 1;
    const start = i;
    while (i < b.length && depth > 0) { if (b[i] === '{') depth++; else if (b[i] === '}') depth--; i++; }
    const body = b.slice(start, i - 1);
    // property positions at THIS literal's top level: after `{`, `,` or a line start
    let d = 0, seg = '';
    const props = [];
    for (const ch of body) {
      if (ch === '{' || ch === '[' || ch === '(') d++;
      if (ch === '}' || ch === ']' || ch === ')') d--;
      if (d === 0 && ch === ',') { props.push(seg); seg = ''; } else if (d >= 0) seg += ch;
    }
    props.push(seg);
    let off = start;
    for (const p of props) {
      const k = /^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(p);
      if (k && URLISH_KEYS.includes(k[1]) && !/^\s*\.\.\./.test(p)) {
        hits.push({ line: src.slice(0, off + p.indexOf(k[1])).split('\n').length, key: k[1], opener: m.opener.replace(/\s+/g, ' ') });
      }
      off += p.length + 1;
    }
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

export function scanAll(dir) {
  return producerFiles(dir).flatMap((f) => scanSource(readFileSync(f, 'utf8')).map((h) => ({ file: f, ...h })));
}
