#!/usr/bin/env node
// reword-sources.mjs ROOT LIST [--check]: bring already-rendered pages to the CURRENT wording of
// `client/src/viewutil.nim` sourcesNote, in place (SEC-962).
//
// For a tree rendered before the wording changed (the Aztec openings, 2026-12), the patched page
// is byte-for-byte the page a fresh render writes: `client/tests/test_chain_provenance.nim` feeds
// the previous wording through this file and requires the current sourcesNote back.
// LIST holds one key per line, relative to ROOT.
//   --check   change nothing; print each key that WOULD change, exit 1 if any would.
// Refuses (exit 65), naming the key, if a page still holds a previous sentence this rule does not
// recognise, so a page is never left half-reworded. Prints keys read, changed, unchanged.
//
// EVERY PAGE STAYS INSIDE ROOT. Before anything is written, a key is refused (65, nothing written)
// if it is absolute, has a `..` segment, names a symlink or passes through a symlinked directory,
// or does not resolve under ROOT's real path. Each page is written to `<page>.reword-tmp`, created
// exclusively (a leftover temp file is removed first, never followed), then renamed over the page.
// A crash between pages leaves some reworded and some not: the rule is idempotent, so re-running
// converges, and --check lists what remains.
import { readFileSync, writeFileSync, renameSync, realpathSync, lstatSync, unlinkSync } from 'node:fs';
import { join, isAbsolute, sep } from 'node:path';

// A: the "sources shown" arm. Exact bytes.
export const A_OLD = 'It matches the code that ran on the chain.';
export const A_NEW = 'The bytecode, artifact hash and class ID match the chain; the source text and '
  + 'debug information shown here are not checked against it.';
// B: the "published, not positioned" arm. The publisher list between the two fixed parts is copied
// verbatim, whatever its escaping (it can hold `&#64;`, from the e-mail shield).
const B_OLD = /has been published and matches what ran on the chain((?: \(from [^)<>"]*\))?), but this transaction was recorded before that could be checked,/g;
const B_NEW = 'has been published$1. Its bytecode, artifact hash and class ID match the chain; its '
  + 'source text and debug information are not checked against it. This transaction was recorded '
  + 'before its source was resolved,';
const LEFTOVER = ['matches the code that ran on the chain', 'matches what ran on the chain'];

export function rewordSources(html) {
  return html.split(A_OLD).join(A_NEW).replace(B_OLD, B_NEW);
}
export function leftover(html) { return LEFTOVER.filter((s) => html.includes(s)); }

if (import.meta.url === `file://${process.argv[1]}`) {
  const [root, list, ...rest] = process.argv.slice(2);
  const check = rest.includes('--check');
  if (!root || !list) { console.error('usage: reword-sources.mjs ROOT LIST [--check]'); process.exit(2); }
  // Two passes: every page is checked before any is written, so a refusal leaves the tree untouched.
  const refuse = (key, why) => { console.error(`reword-sources: REFUSED: ${key}: ${why}; nothing written`); process.exit(65); };
  const rootReal = realpathSync(root);
  const pageOf = (key) => {
    if (isAbsolute(key)) refuse(key, 'an absolute key');
    const segs = key.split('/');
    if (segs.includes('..')) refuse(key, 'a ".." segment');
    let p = rootReal;
    for (const seg of segs) {
      if (seg === '' || seg === '.') refuse(key, 'an empty or "." segment');
      p = join(p, seg);
      let st;
      try { st = lstatSync(p); } catch { refuse(key, `${p} does not exist`); }
      if (st.isSymbolicLink()) refuse(key, `${p} is a symlink`);
    }
    if (!realpathSync(p).startsWith(rootReal + sep)) refuse(key, 'it resolves outside ROOT');
    return p;
  };
  const keys = readFileSync(list, 'utf8').split('\n').filter(Boolean);
  const pages = new Map(keys.map((key) => [key, pageOf(key)]));
  const changing = [];
  for (const key of keys) {
    const before = readFileSync(pages.get(key), 'latin1');
    const after = rewordSources(before);
    const left = leftover(after);
    if (left.length) { console.error(`reword-sources: REFUSED: ${key} still holds "${left[0]}" in a shape this rule does not know; nothing written`); process.exit(65); }
    if (after !== before) changing.push(key);
  }
  const read = keys.length, changed = changing.length;
  for (const key of changing) {
    if (check) { console.log(key); continue; }
    const p = pages.get(key), tmp = `${p}.reword-tmp`;
    try { lstatSync(tmp); unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }   // removes a link, never follows it
    writeFileSync(tmp, rewordSources(readFileSync(p, 'latin1')), { encoding: 'latin1', flag: 'wx' });
    renameSync(tmp, p);
  }
  console.error(`reword-sources: ${read} read, ${changed} ${check ? 'would change' : 'changed'}, ${read - changed} unchanged`);
  process.exit(check && changed ? 1 : 0);
}
