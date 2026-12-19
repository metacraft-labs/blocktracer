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
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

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
  const keys = readFileSync(list, 'utf8').split('\n').filter(Boolean);
  const changing = [];
  for (const key of keys) {
    const before = readFileSync(join(root, key), 'latin1');
    const after = rewordSources(before);
    const left = leftover(after);
    if (left.length) { console.error(`reword-sources: REFUSED: ${key} still holds "${left[0]}" in a shape this rule does not know; nothing written`); process.exit(65); }
    if (after !== before) changing.push(key);
  }
  const read = keys.length, changed = changing.length;
  for (const key of changing) {
    if (check) { console.log(key); continue; }
    const p = join(root, key);
    writeFileSync(`${p}.reword-tmp`, rewordSources(readFileSync(p, 'latin1')), 'latin1');
    renameSync(`${p}.reword-tmp`, p);
  }
  console.error(`reword-sources: ${read} read, ${changed} ${check ? 'would change' : 'changed'}, ${read - changed} unchanged`);
  process.exit(check && changed ? 1 : 0);
}
