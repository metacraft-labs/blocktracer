#!/usr/bin/env node
// Selftest of the served-tree check's ONE-DEPLOY EXCUSE and of the tree identity it is bound to
// (Publishing-And-Caching §7.1), in tools/chain/check-served-trees.mjs.
//
// Every tree here is a real directory and every listing a real file the code reads and hashes;
// nothing the excuse decides is stubbed. The helper's findings are given as the objects it
// prints (`{chain, check, object, what}`), because this file judges what the excuse does with
// findings, not how the helper reaches them: check-served-trees-selftest.mjs runs the excuse end
// to end through the real helper.
//
// THE MUTATIONS. Each mutant is a copy of check-served-trees.mjs with one decision changed,
// written to this run's scratch directory; the arm that decision exists for must turn red on
// it, and the real module must hold. The source is checked byte for byte after every mutant.
//
// Node only. Run: `node tools/chain/served-trees-excuse-selftest.mjs` (in `just sec962-selftest`).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as real from './check-served-trees.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = join(HERE, 'check-served-trees.mjs');
const SOURCE_SHA = createHash('sha256').update(readFileSync(SOURCE)).digest('hex');
const WORK = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'served-trees-excuse-selftest-'));
let n = 0;
const ok = (cond, what) => { assert.ok(cond, what); n += 1; console.log(`  ok      ${what}`); };
const sha = (b) => createHash('sha256').update(b).digest('hex');

const CHAIN = 'aztec';
const TX = `0x${'ab'.repeat(32)}`;
const DIR = 't/aa/bb/aabbccdd';
const KEYS = [`${DIR}/manifest.json`, `${DIR}/positions.json`, `${DIR}/trace.ct`];

/** A tree under WORK with `files` (`{key: bytes}`). */
function tree(name, files) {
  const root = join(WORK, name);
  for (const [k, v] of Object.entries(files)) {
    mkdirSync(dirname(join(root, k)), { recursive: true });
    writeFileSync(join(root, k), v);
  }
  return root;
}
/** A listing document as list-withheld-served-objects.mjs --json writes it, saved to a file. */
function listing(name, { chain = CHAIN, keys = KEYS, findings, uncovered = [] } = {}) {
  const doc = { chain, listed: { [TX]: [{ dir: DIR, keys, findings }] }, uncovered };
  const path = join(WORK, `${name}.json`);
  writeFileSync(path, `${JSON.stringify(doc, null, 1)}\n`);
  return { path, sha256: sha(readFileSync(path)) };
}
const F = (object, check = 'withheld-debug-data', chain = CHAIN) => ({ chain, check, object, what: 'shows debug data' });
const findingsOn = KEYS.slice(0, 2).map((k) => F(k)); // the helper names two of the three keys
const texts = findingsOn.map(real.findingText);

const live = tree('live', { [KEYS[0]]: '{"tx":1}', [KEYS[1]]: '{"steps":[]}', [KEYS[2]]: 'CT', 'd/aztec/current.json': '{}' });
const site = tree('site', { 'd/aztec/current.json': '{"generation":"2"}' });

console.log('a tree\'s identity is its keys and their bytes');
{
  const a = real.treeIdentity(live);
  ok(/^sha256:[0-9a-f]{64}$/.test(a) && a === real.treeIdentity(live), 'the identity is sha256:<64 hex> and repeatable');
  const copy = tree('live-copy', { [KEYS[2]]: 'CT', [KEYS[1]]: '{"steps":[]}', [KEYS[0]]: '{"tx":1}', 'd/aztec/current.json': '{}' });
  ok(real.treeIdentity(copy) === a, 'the same keys and bytes, written in another order, have the same identity');
  writeFileSync(join(copy, KEYS[2]), 'CU');
  ok(real.treeIdentity(copy) !== a, 'one changed byte changes the identity');
  writeFileSync(join(copy, KEYS[2]), 'CT');
  rmSync(join(copy, KEYS[1]));
  ok(real.treeIdentity(copy) !== a, 'a deleted key changes the identity');
  const moved = tree('live-moved', { [KEYS[0]]: '{"tx":1}', [KEYS[1]]: '{"steps":[]}', [`${DIR}/trace2.ct`]: 'CT', 'd/aztec/current.json': '{}' });
  ok(real.treeIdentity(moved) !== a, 'the same bytes under another key change the identity');
  const linked = tree('live-linked', { 'x.json': '{}' });
  symlinkSync('/etc/hostname', join(linked, 'y.json'));
  ok((() => { try { real.treeIdentity(linked); return false; } catch { return true; } })(),
     'a tree holding a symbolic link has no identity: the check refuses it');
  const want = { site, live, stagedIdentity: a, uploadIdentity: real.treeIdentity(site) };
  ok(real.identityRefusals(want).length === 0, 'CONTROL: the recorded trees, unchanged, are accepted');
  const other = real.identityRefusals({ ...want, live: copy });
  ok(other.length === 1 && /staged live copy .* not the recorded/.test(other[0]), 'a staged copy that is not the recorded one is refused');
  ok(real.identityRefusals({ ...want, uploadIdentity: `sha256:${'0'.repeat(64)}` }).some((r) => /the upload .* not the recorded/.test(r)),
     'an upload that is not the recorded one is refused');
  ok(real.identityRefusals({ ...want, stagedIdentity: 'abc' }).some((r) => /not sha256:<64 hex>/.test(r)),
     'a malformed recorded identity is refused');
}

console.log('the excuse is the recorded listing, by its sha256');
{
  const l = listing('good', { findings: texts });
  const e = real.readExcuse(l.path, l.sha256);
  ok(e.chain === CHAIN && e.keys.size === 3 && e.findings.size === 2 && e.sha256 === l.sha256,
     'CONTROL: the recorded listing, with its sha256, is read');
  const refused = (p, s) => { try { real.readExcuse(p, s); return ''; } catch (x) { return x.message; } };
  ok(/hashes to .* not the recorded/.test(refused(l.path, sha('other bytes'))), 'a wrong sha256 is refused');
  ok(/64 lowercase hex/.test(refused(l.path, l.sha256.toUpperCase())), 'a sha256 not in lowercase hex is refused');
  const edited = join(WORK, 'edited.json');
  writeFileSync(edited, readFileSync(l.path, 'utf8').replace('"aztec"', '"aztec" '));
  ok(/hashes to/.test(refused(edited, l.sha256)), 'the recorded sha256 on edited bytes (one space) is refused');
  const unc = listing('uncovered', { findings: texts, uncovered: [{ finding: 'x', why: 'y' }] });
  ok(/leaves findings uncovered/.test(refused(unc.path, unc.sha256)), 'a listing the lister did not exit 0 on is refused');
  const outside = listing('outside', { findings: texts, keys: [...KEYS, 't/aa/bb/other/trace.ct'] });
  ok(/not a file under/.test(refused(outside.path, outside.sha256)), 'a listed key outside its trace directory is refused');
  const dotdot = listing('dotdot', { findings: texts, keys: [`${DIR}/../other/trace.ct`] });
  ok(/not a file under/.test(refused(dotdot.path, dotdot.sha256)), 'a listed key with a .. segment is refused');
}

console.log('it excuses exactly the listed keys, and nothing else');
{
  const e = real.readExcuse(...Object.values(listing('exact', { findings: texts })));
  const r = real.applyExcuse(findingsOn, e, { site });
  ok(r.excused.length === 2 && r.kept.length === 0 && r.stale.length === 0,
     'an exact-key excuse covers the findings it lists, and none is stale');
  const prefixOnly = real.readExcuse(...Object.values(listing('prefix', { findings: [real.findingText(F(`${DIR}/x`))], keys: [`${DIR}/x`] })));
  const p = real.applyExcuse(findingsOn, prefixOnly, { site });
  ok(p.excused.length === 0 && p.kept.length === 2, 'a listing whose key only shares the trace directory excuses nothing');
  const otherKey = real.readExcuse(...Object.values(listing('other', { findings: texts, keys: [KEYS[2]] })));
  ok(real.applyExcuse(findingsOn, otherKey, { site }).kept.length === 2, 'a finding on a key the listing does not name is kept');
  const wrongCheck = [F(KEYS[0], 'private-path')];
  ok(real.applyExcuse(wrongCheck, e, { site }).kept.length === 1, 'a finding of another check on a listed key is kept');
  ok(real.applyExcuse([F(KEYS[0], 'withheld-trace', 'other-chain')], e, { site }).kept.length === 1,
     'a finding of another chain on a listed key is kept');
  const carrying = tree('site-carrying', { 'd/aztec/current.json': '{}', [KEYS[0]]: '{"tx":1}' });
  ok(real.applyExcuse(findingsOn, e, { site: carrying }).kept.some((f) => f.object === KEYS[0]),
     'a listed key the upload itself carries is never excused');
  const extra = [...findingsOn, F('t/cc/dd/ccdd0000/trace.ct')];
  const x = real.applyExcuse(extra, e, { site });
  ok(x.excused.length === 2 && x.kept.length === 1 && x.kept[0].object.startsWith('t/cc/'),
     'an uncovered finding beside the excused ones still stands');
  const after = real.applyExcuse([], e, { site });
  ok(after.stale.length === 2 && after.excused.length === 0,
     'the same listing after the delete is STALE: a reuse is a finding, not a silent pass');
}

console.log('the mutations: each arm turns red when its decision is taken out');
async function mutant(name, from, to) {
  const src = readFileSync(SOURCE, 'utf8');
  assert.equal(src.split(from).length - 1, 1, `mutation ${name}: its site is not exactly once in the source`);
  const path = join(WORK, `mutant-${name}.mjs`);
  writeFileSync(path, src.replace(from, to));
  const m = await import(path);
  assert.equal(sha(readFileSync(SOURCE)), SOURCE_SHA, 'the source is unchanged by a mutant');
  return m;
}
{
  const m = await mutant('prefix-match', 'const exact = excuse.keys.has(f.object);',
    'const exact = [...excuse.keys].some((k) => f.object.startsWith(k.split(\'/\').slice(0, 4).join(\'/\')));');
  const prefixOnly = real.readExcuse(...Object.values(listing('prefix-m', { findings: [real.findingText(F(`${DIR}/x`))], keys: [`${DIR}/x`] })));
  ok(real.applyExcuse(findingsOn, prefixOnly, { site }).excused.length === 0
     && m.applyExcuse(findingsOn, prefixOnly, { site }).excused.length === 2,
     'MUTATION prefix-match: a prefix-matching excuse covers keys it does not list, which the arm refuses');
}
{
  const m = await mutant('ignore-sha', '  if (got !== sha256) throw', '  if (false) throw');
  const l = listing('ignore', { findings: texts });
  const read = (mod) => { try { mod.readExcuse(l.path, sha('other bytes')); return true; } catch { return false; } };
  ok(!read(real) && read(m), 'MUTATION ignore-sha: a listing read without its sha256 bound is accepted, which the arm refuses');
}
{
  const m = await mutant('identity-unchecked', '    if (got !== want) out.push(', '    if (false) out.push(');
  const other = tree('live-other', { 'd/aztec/current.json': '{"x":1}' });
  const args = { site, live: other, stagedIdentity: real.treeIdentity(live), uploadIdentity: real.treeIdentity(site) };
  ok(real.identityRefusals(args).length === 1 && m.identityRefusals(args).length === 0,
     'MUTATION identity-unchecked: a staged copy other than the recorded one passes, which the arm refuses');
}
{
  const m = await mutant('stale-ignored', '  const stale = [...excuse.findings].filter((t) => !reported.has(t)).sort();',
    '  const stale = [];');
  const e = real.readExcuse(...Object.values(listing('stale-m', { findings: texts })));
  ok(real.applyExcuse([], e, { site }).stale.length === 2 && m.applyExcuse([], e, { site }).stale.length === 0,
     'MUTATION stale-ignored: a reused listing passes silently, which the arm refuses');
}

rmSync(WORK, { recursive: true, force: true });
console.log(`served-trees-excuse-selftest: ${n} ok`);
