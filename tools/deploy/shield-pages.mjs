#!/usr/bin/env node
// shield-pages.mjs ROOT LIST [--check]: apply `client/src/components/emailshield.nim`'s
// transform to already-rendered pages, in place.
//
// For a tree rendered before the shield existed (the Aztec openings, 2026-12): the `@`
// of every address-shaped run outside <script>/<style> is written as `&#64;`, which is
// exactly what a render with the shield produces, so the patched page is the page a
// fresh render would write. LIST holds one key per line, relative to ROOT.
//   --check   change nothing; print each key that WOULD change, exit 1 if any would.
// Prints a summary line: keys read, changed (or would change), unchanged.
//
// THE SAME RULE AS THE NIM MODULE, line for line, and `client/tests/test_email_shield.nim`
// runs this file on its fixture and requires byte-identical output.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const LOCAL = /[A-Za-z0-9._%+-]/;
const DOMAIN = /[A-Za-z0-9-]/;

function addressShapedAt(s, at) {
  if (at <= 0 || !LOCAL.test(s[at - 1])) return false;
  let i = at + 1, labels = 0;
  for (;;) {
    const start = i;
    while (i < s.length && DOMAIN.test(s[i])) i++;
    if (i === start) return false;
    labels++;
    if (i < s.length && s[i] === '.' && i + 1 < s.length && DOMAIN.test(s[i + 1])) i++;
    else break;
  }
  return labels >= 2;
}

function rawTextEnd(s, lower, start, tag) {
  const close = lower.indexOf(`</${tag}`, start);
  if (close < 0) return s.length;
  const gt = s.indexOf('>', close);
  return gt < 0 ? s.length : gt + 1;
}

/** Works on a latin1 string so every byte stays one code unit: the rule only looks at ASCII.
 *  Jumps between `<` and `@` and copies whole chunks: building the result one character at a
 *  time was ~120x slower on Node 22 (8 ms per 7 KB page), which made a 260k-page tree take hours. */
export function shieldEmailLike(html) {
  const lower = html.toLowerCase();
  const re = /[<@]/g;
  const parts = [];
  let last = 0, m;
  while ((m = re.exec(html)) !== null) {
    const i = m.index;
    if (html[i] === '<') {
      const raw = lower.startsWith('<script', i) ? 'script' : lower.startsWith('<style', i) ? 'style' : '';
      if (raw) re.lastIndex = rawTextEnd(html, lower, i + 1, raw);
      continue;
    }
    if (addressShapedAt(html, i)) { parts.push(html.slice(last, i), '&#64;'); last = i + 1; }
  }
  if (last === 0) return html;
  parts.push(html.slice(last));
  return parts.join('');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [root, list, ...rest] = process.argv.slice(2);
  const check = rest.includes('--check');
  if (!root || !list) { console.error('usage: shield-pages.mjs ROOT LIST [--check]'); process.exit(2); }
  let read = 0, changed = 0;
  for (const key of readFileSync(list, 'utf8').split('\n').filter(Boolean)) {
    const p = join(root, key);
    const before = readFileSync(p, 'latin1');
    read++;
    const after = shieldEmailLike(before);
    if (after === before) continue;
    changed++;
    if (check) { console.log(key); continue; }
    writeFileSync(`${p}.shield-tmp`, after, 'latin1');
    renameSync(`${p}.shield-tmp`, p);
  }
  console.error(`shield-pages: ${read} read, ${changed} ${check ? 'would change' : 'changed'}, ${read - changed} unchanged`);
  process.exit(check && changed ? 1 : 0);
}
