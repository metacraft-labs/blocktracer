#!/usr/bin/env node
// remake-redecided-sets-selftest.mjs — the one-time tool that makes a chain's re-decided sets
// anew (remake-redecided-sets.mjs): which of two answers is kept, the conversion and its check,
// a container left out to be recorded again, stop and continue, and where it may write.
//
// The converter and the member check are stand-ins (the real ones need the pinned trace-format
// library): meta-dat-v7's stand-in flips a "version" byte (lib/meta-dat-v7-stub.mjs), and the
// ct-member-diff stand-in compares the two files byte for byte except that byte, printing the
// real tool's line. Each stand-in counts its calls in a file, so the resume arm can see that a
// second run converts nothing it had converted.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, readdirSync, rmSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { chooseRows, remakeSets, outDirProblem, checkRemade, parseLeaveOut, REMADE_SUFFIX } from './remake-redecided-sets.mjs';
import { readSealedRedecidedSet, sealRedecidedSet, REDECIDED_FORMAT } from './lib/redecided-set.mjs';
import { writeMetaDatV7Stub, STUB_META_AT } from './lib/meta-dat-v7-stub.mjs';

let asserted = 0, failed = 0;
const ck = (label, cond) => {
  asserted++;
  if (cond) console.log(`  ok    ${label}`);
  else { failed++; console.log(`  FAIL  ${label}`); }
};
const test = (name) => console.log(`\n── ${name} ──`);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const tx = (n) => '0x' + n.toString(16).padStart(64, '0');
const tmp = mkdtempSync(join(realpathSync(tmpdir()), 'remake-selftest-'));

// ── stand-ins ──
const tools = join(tmp, 'tools'); mkdirSync(tools);
const calls = join(tmp, 'calls'); mkdirSync(calls);
const conv = writeMetaDatV7Stub(tools);
const countingConv = join(tools, 'meta-dat-v7-counting.cjs');
writeFileSync(countingConv, `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(join(calls, 'conv'))}, 'x');
require(${JSON.stringify(conv)});
`);
chmodSync(countingConv, 0o755);
const diff = join(tools, 'ct-member-diff.cjs');
writeFileSync(diff, `#!${process.execPath}
const { readFileSync } = require('node:fs');
const [a, b] = [readFileSync(process.argv[2]), readFileSync(process.argv[3])];
const at = ${STUB_META_AT};
const refuse = (why) => { console.error(process.argv[3] + ': ' + why); process.exit(1); };   // the real tool's refusal form
if (a.length !== b.length) refuse('member count differs');
for (let i = 0; i < a.length; i++) if (i !== at && a[i] !== b[i]) refuse('member x differs');
if (b[at] !== 7) refuse('meta.dat: schema version ' + b[at] + ' is not supported');
console.log('members 9 identical except meta.dat ' + a[at] + ' -> ' + b[at] + '; decoded: 1 paths, 100 steps, 500 values, 3 calls, 0 events');
`);
chmodSync(diff, 0o755);
const failingConv = writeMetaDatV7Stub(tools, { fail: true });

// A container: 64 bytes, its "meta.dat version" at STUB_META_AT. `bad` makes one the converter
// stand-in rewrites but the member check refuses (it stays at 6: the stand-in sees no 6 there).
const container = (seed, ver) => {
  const b = Buffer.alloc(64, seed & 0xff);
  b[STUB_META_AT] = ver;
  return b;
};

function makeSet(chainDir, name, sealedAt, rows) {
  const dir = join(chainDir, 'redecide', name);
  mkdirSync(join(dir, 'ct'), { recursive: true });
  mkdirSync(join(dir, 'sources'), { recursive: true });
  const transactions = rows.map((r) => {
    const t = { txHash: r.tx, blockNumber: r.block, txIndexInBlock: r.index ?? 0, outcome: r.outcome };
    if (r.reason) t.refusalReason = r.reason;
    if (['replayed', 'divergent'].includes(r.outcome)) {
      const b = container(r.seed ?? r.block, r.ver ?? 6);
      writeFileSync(join(dir, `ct/${r.tx}.ct`), b);
      if (r.sources !== false) writeFileSync(join(dir, `sources/${r.tx}.json`), `{"bundles":[${r.block}]}`);
      t.container = `ct/${r.tx}.ct`; t.containerBytes = b.length;
    }
    return t;
  });
  writeFileSync(join(dir, 'snapshot.json'), JSON.stringify({ format: REDECIDED_FORMAT, chain: 'aztec-test',
    runtimeCommit: 'r1', provenance: 'selftest', transactions }, null, 1) + '\n');
  sealRedecidedSet(dir, { sealedAt });
  return dir;
}
const treeSums = (dir) => {
  const out = {};
  const walk = (d, rel) => { for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name), r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(p, r); else out[r] = sha(readFileSync(p));
  } };
  walk(dir, '');
  return JSON.stringify(out);
};

// ── the chain: three sets, the overlaps the rule is about ──
const chain = join(tmp, 'aztec-test'); mkdirSync(chain);
const OLD = '2026-12-10T00:00:00.000Z', MID = '2026-12-15T00:00:00.000Z', NEW = '2026-12-19T00:00:00.000Z';
const A = makeSet(chain, 'set-old', OLD, [
  { tx: tx(1), block: 1, outcome: 'replayed' },                       // later refused it: the old trace stays
  { tx: tx(2), block: 2, outcome: 'divergent' },                      // later refused it: the later row wins
  { tx: tx(3), block: 3, outcome: 'replayed' },                       // later traced it again: the later wins
  { tx: tx(4), block: 4, outcome: 'runtime-refused', reason: 'old-reason' }, // later traced it: the later wins
  { tx: tx(5), block: 5, outcome: 'replayed', ver: 7 },              // only here; already meta.dat 7
  { tx: tx(6), block: 6, outcome: 'replayed', sources: false },       // only here; no sources file
]);
const B = makeSet(chain, 'set-new', NEW, [
  { tx: tx(1), block: 1, outcome: 'runtime-refused', reason: 'later-reason-1' },
  { tx: tx(2), block: 2, outcome: 'runtime-refused', reason: 'later-reason-2' },
  { tx: tx(3), block: 3, outcome: 'replayed', seed: 33 },
  { tx: tx(4), block: 4, outcome: 'replayed', seed: 44 },
  { tx: tx(7), block: 7, outcome: 'replayed' },
]);
const C = makeSet(chain, 'set-mid', MID, [
  { tx: tx(8), block: 8, outcome: 'replayed' },
  { tx: tx(9), block: 9, outcome: 'runtime-refused', reason: 'only-here' },
]);
makeSet(chain, 'hist-sample', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);   // sealed, so only the name leaves it out
const hist = makeSet(chain, 'hist-sample-set', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
// Retained bodies, outside the seal: tx 1 and tx 2 in the old set (tx 2's row is kept from the
// new one, which has no body for it), tx 7 in the new set, and one for a transaction no set holds.
const body = (dir, n, text) => { mkdirSync(join(dir, 'bodies'), { recursive: true }); writeFileSync(join(dir, 'bodies', `${tx(n)}.bin`), text); };
body(A, 1, 'body-1'); body(A, 2, 'body-2'); body(B, 7, 'body-7'); body(A, 99, 'body-99');
writeFileSync(join(A, 'RECHECKED.json'), '{"sec":"selftest"}\n');
const before = [A, B, C, hist].map(treeSums);

test('which answer is kept');
{
  const sets = [A, B, C].map((d) => readSealedRedecidedSet(d));
  const { kept, keptOlder } = chooseRows(sets);
  ck('an earlier "replayed" beats a later row without a trace', kept.get(tx(1)) === 0);
  ck('an earlier "divergent" does NOT beat a later row without a trace', kept.get(tx(2)) === 1);
  ck('a later trace beats an earlier trace', kept.get(tx(3)) === 1);
  ck('a later trace beats an earlier row without one', kept.get(tx(4)) === 1);
  ck('exactly one case where the earlier row stays', keptOlder.length === 1 && keptOlder[0].txHash === tx(1));
  ck('it names both outcomes and the later reason', keptOlder[0].kept.outcome === 'replayed'
    && keptOlder[0].later.outcome === 'runtime-refused' && keptOlder[0].later.reason === 'later-reason-1'
    && keptOlder[0].kept.set === 'set-old' && keptOlder[0].later.set === 'set-new');
  // The order of the arguments decides nothing.
  const rev = chooseRows([C, B, A].map((d) => readSealedRedecidedSet(d)));
  ck('the order of the sets decides nothing', rev.kept.get(tx(1)) === 2 && rev.kept.get(tx(2)) === 1 && rev.kept.get(tx(3)) === 1);
  // Two answers sealed at the same time: refused.
  const chain2 = join(tmp, 'same-time'); mkdirSync(chain2);
  const s1 = makeSet(chain2, 'a', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
  const s2 = makeSet(chain2, 'b', OLD, [{ tx: tx(1), block: 1, outcome: 'runtime-refused', reason: 'r' }]);
  let msg = ''; try { chooseRows([s1, s2].map((d) => readSealedRedecidedSet(d))); } catch (e) { msg = e.message; }
  ck('two answers sealed at the same time are refused', /sealed at the same time/.test(msg));
  // The same transaction at another place: refused.
  const chain3 = join(tmp, 'other-place'); mkdirSync(chain3);
  const p1 = makeSet(chain3, 'a', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
  const p2 = makeSet(chain3, 'b', NEW, [{ tx: tx(1), block: 2, outcome: 'replayed' }]);
  msg = ''; try { chooseRows([p1, p2].map((d) => readSealedRedecidedSet(d))); } catch (e) { msg = e.message; }
  ck('the same transaction at another place is refused', /at another place/.test(msg));
}

test('where it may write');
{
  ck('outside the chain: refused', /not inside the chain/.test(outDirProblem(chain, join(tmp, 'elsewhere'), [A]) ?? ''));
  ck('in history/: refused', /history\//.test(outDirProblem(chain, join(chain, 'history', 'x'), [A]) ?? ''));
  ck('in site/: refused', /site\//.test(outDirProblem(chain, join(chain, 'site'), [A]) ?? ''));
  ck('a new set more than three levels down: refused', /at most 3/.test(outDirProblem(chain, join(chain, 'a', 'b', 'c'), [A]) ?? ''));
  ck('inside an input set: refused', /inside the input set/.test(outDirProblem(chain, join(A, 'x'), [A]) ?? ''));
  ck('redecide-remade/ inside the chain: allowed', outDirProblem(chain, join(chain, 'redecide-remade'), [A, B, C]) === null);
}

let planBytes = -1;
test('--plan writes nothing');
{
  const out = join(chain, 'plan-out');
  const r = await remakeSets({ chainDir: chain, outDir: out, plan: true });
  ck('no folder is written', !existsSync(out));
  ck('hist-sample and hist-sample-set are left out', r.sets.length === 3 && !r.sets.some((l) => l.set.startsWith('hist-')));
  planBytes = r.sets.reduce((n, l) => n + l.bytes, 0);
  ck('it counts the bytes to copy: 7 kept traces, 6 sources files, 3 bodies', planBytes === 7 * 64 + 6 * 15 + 3 * 6);
}

test('the run: one set per input, each transaction in exactly one');
const out = join(chain, 'redecide-remade');
const report = await remakeSets({ chainDir: chain, outDir: out, metaDatV7: countingConv, ctMemberDiff: diff, jobs: 2 });
{
  const made = readdirSync(out).filter((n) => !n.startsWith('.') && n !== 'remake-report.json').sort();
  ck('three new sets, with new names', JSON.stringify(made) === JSON.stringify(['set-mid', 'set-new', 'set-old'].map((n) => n + REMADE_SUFFIX)));
  const all = made.map((n) => readSealedRedecidedSet(join(out, n)));
  ck('every new set reads against its seal', all.length === 3);
  const txs = all.flatMap((s) => s.set.transactions.map((t) => t.txHash));
  ck('each transaction is in exactly one new set', txs.length === new Set(txs).size && txs.length === 9);
  const byTx = Object.fromEntries(all.flatMap((s) => s.set.transactions.map((t) => [t.txHash, { t, set: s }])));
  ck('tx 1 kept from the old set', byTx[tx(1)].set.set.remadeFrom.set === 'set-old');
  ck('tx 2 kept from the new set, untraced', byTx[tx(2)].set.set.remadeFrom.set === 'set-new' && byTx[tx(2)].t.outcome === 'runtime-refused');
  ck('each new set keeps the time of its original seal', all.every((s) => ({ 'set-old': OLD, 'set-new': NEW, 'set-mid': MID })[s.set.remadeFrom.set] === s.set.remadeFrom.sealedAt));
  const t1 = byTx[tx(1)].t;
  const ct1 = readFileSync(join(out, 'set-old' + REMADE_SUFFIX, `ct/${tx(1)}.ct`));
  ck('a traced row states the converted bytes', t1.containerSha256 === sha(ct1) && t1.containerBytes === ct1.length && ct1[STUB_META_AT] === 7);
  ck('... and its sources file', t1.sourcesSha256 === sha(readFileSync(join(out, 'set-old' + REMADE_SUFFIX, `sources/${tx(1)}.json`))));
  ck('a row without a sources file states none', byTx[tx(6)].t.sourcesSha256 === undefined && byTx[tx(6)].t.containerSha256);
  const old = report.sets.find((l) => l.set === 'set-old');
  ck('meta.dat 6 and 7 are counted (set-old: 6 and 7)', old.metaDat6 === 2 && old.metaDat7 === 1);
  ck('rows kept in another set are counted (set-old: 3)', old.rowsInAnotherSet === 3);
  ck('the one case where the earlier row stays is reported', report.keptOlder.length === 1);
  ck('no row is "not-attempted"', !all.some((s) => s.set.transactions.some((t) => t.outcome === 'not-attempted')));
  ck('nothing is left over in ct/ that the seal does not name', all.every((s) =>
    readdirSync(join(s.dir, 'ct')).every((f) => `ct/${f}` in s.seal.files)));
  ck('the report is written beside the sets', existsSync(join(out, 'remake-report.json')));
  ck('--plan counted the bytes the run wrote', report.sets.reduce((n, l) => n + l.bytes, 0) === planBytes);
  const rep = JSON.parse(readFileSync(join(out, 'remake-report.json'), 'utf8'));
  ck('the report says complete', rep.complete === true && !existsSync(join(out, 'remake-report.json.tmp')));
  ck('the report names the original RECHECKED.json by its sha256, and none where there was none',
    rep.sets.find((l) => l.set === 'set-old').recheckedSha256 === sha(readFileSync(join(A, 'RECHECKED.json')))
    && rep.sets.find((l) => l.set === 'set-new').recheckedSha256 === null);
  ck('the report says which originals had no bodies/', rep.sets.find((l) => l.set === 'set-mid').originalHasBodies === false
    && rep.sets.find((l) => l.set === 'set-old').originalHasBodies === true);
  const oldOut = join(out, 'set-old' + REMADE_SUFFIX), newOut = join(out, 'set-new' + REMADE_SUFFIX);
  ck('a kept row\'s body is copied byte for byte', readFileSync(join(oldOut, 'bodies', `${tx(1)}.bin`), 'utf8') === 'body-1'
    && readFileSync(join(newOut, 'bodies', `${tx(7)}.bin`), 'utf8') === 'body-7');
  ck('a body the winning set lacks is taken from another input set', readFileSync(join(newOut, 'bodies', `${tx(2)}.bin`), 'utf8') === 'body-2'
    && !existsSync(join(oldOut, 'bodies', `${tx(2)}.bin`)));
  ck('no body of a row kept elsewhere, nor of a transaction no set holds', !existsSync(join(oldOut, 'bodies', `${tx(99)}.bin`))
    && !readdirSync(out).some((n) => existsSync(join(out, n, 'bodies', `${tx(99)}.bin`))));
  ck('BODIES.SHA256SUMS lists exactly the copied bodies', readFileSync(join(newOut, 'BODIES.SHA256SUMS'), 'utf8')
    === [`${sha(Buffer.from('body-2'))}  bodies/${tx(2)}.bin`, `${sha(Buffer.from('body-7'))}  bodies/${tx(7)}.bin`].sort().join('\n') + '\n');
  ck('the bodies are outside the seal', !Object.keys(readSealedRedecidedSet(newOut).seal.files).some((f) => f.startsWith('bodies/')));
  ck('no RECHECKED.json is copied', !readdirSync(out).some((n) => existsSync(join(out, n, 'RECHECKED.json'))));
  ck('no SEALED.json below .work', !readdirSync(join(out, '.work'), { recursive: true }).some((f) => String(f).endsWith('SEALED.json')));
  ck('the input sets are unchanged, byte for byte', JSON.stringify([A, B, C, hist].map(treeSums)) === JSON.stringify(before));
}

test('stop and continue');
{
  const convBefore = readFileSync(join(calls, 'conv'), 'utf8').length;
  // As if stopped after the conversions, before the seal: snapshot.json and SEALED.json gone.
  const s = join(out, 'set-new' + REMADE_SUFFIX);
  const sealBefore = JSON.parse(readFileSync(join(s, 'SEALED.json'), 'utf8'));
  unlinkSync(join(s, 'SEALED.json')); unlinkSync(join(s, 'snapshot.json'));
  const again = await remakeSets({ chainDir: chain, outDir: out, metaDatV7: countingConv, ctMemberDiff: diff });
  const convAfter = readFileSync(join(calls, 'conv'), 'utf8').length;
  ck('a second run converts nothing it had converted', convAfter === convBefore);
  const sealAfter = JSON.parse(readFileSync(join(s, 'SEALED.json'), 'utf8'));
  ck('the set is sealed again over the same files', JSON.stringify(sealAfter.files) === JSON.stringify(sealBefore.files));
  ck('the two sealed sets are kept as they were, checked again', again.sets.filter((l) => /^already sealed/.test(l.resumed ?? '')).length === 2);
  // A converted file changed since its record: converted again.
  unlinkSync(join(s, 'SEALED.json')); unlinkSync(join(s, 'snapshot.json'));
  const cache = join(out, '.work', readdirSync(join(out, '.work')).find((n) => n.endsWith('-set-new')));
  writeFileSync(join(cache, `${tx(7)}.ct`), Buffer.alloc(64, 1));
  await remakeSets({ chainDir: chain, outDir: out, metaDatV7: countingConv, ctMemberDiff: diff });
  ck('a cached conversion that changed since its record is converted again', readFileSync(join(calls, 'conv'), 'utf8').length === convAfter + 1
    && readFileSync(join(s, `ct/${tx(7)}.ct`))[0] !== 1);
  // A sealed set from ANOTHER seal of the same input is never written over.
  const chain4 = join(tmp, 'other-seal'); mkdirSync(chain4);
  makeSet(chain4, 'x', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
  const o4 = join(chain4, 'remade');
  await remakeSets({ chainDir: chain4, outDir: o4, metaDatV7: conv, ctMemberDiff: diff });
  rmSync(join(chain4, 'redecide', 'x'), { recursive: true });
  makeSet(chain4, 'x', NEW, [{ tx: tx(1), block: 1, outcome: 'replayed', seed: 9 }]);
  writeFileSync(join(o4, 'remake-report.json'), '{"complete":true}\n');   // as if from an earlier run
  let msg = ''; try { await remakeSets({ chainDir: chain4, outDir: o4, metaDatV7: conv, ctMemberDiff: diff }); } catch (e) { msg = e.message; }
  ck(`a set sealed from another seal is refused, not written over (${msg.slice(0, 120)})`, /from another seal/.test(msg));
  ck('a run that stops part way leaves no "complete" report behind', !existsSync(join(o4, 'remake-report.json')));
}

test('refused inputs');
{
  // A set made anew, given as an input.
  let msg = ''; try { await remakeSets({ chainDir: chain, outDir: join(chain, 'again'), dirs: [join(out, 'set-old' + REMADE_SUFFIX)], plan: true }); } catch (e) { msg = e.message; }
  ck('a SET given outside CHAIN/redecide is refused', /not a set directly in/.test(msg));
  msg = ''; try { await remakeSets({ chainDir: chain, outDir: join(chain, 'again'), dirs: [join(chain, 'redecide', 'hist-sample')], plan: true }); } catch (e) { msg = e.message; }
  ck('a sample given as a SET is refused', /is a sample/.test(msg));
  const chain11 = join(tmp, 'named-remade'); mkdirSync(chain11);
  makeSet(chain11, 'x' + REMADE_SUFFIX, OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
  msg = ''; try { await remakeSets({ chainDir: chain11, outDir: join(chain11, 'remade'), plan: true }); } catch (e) { msg = e.message; }
  ck('a set named as made anew is refused as an input', /already a set made anew/.test(msg));
  // The same, renamed so the name does not give it away: refused by its remadeFrom.
  const chain7 = join(tmp, 'renamed'); mkdirSync(join(chain7, 'redecide'), { recursive: true });
  const { cpSync } = await import('node:fs');
  cpSync(join(out, 'set-old' + REMADE_SUFFIX), join(chain7, 'redecide', 'plain'), { recursive: true });
  msg = ''; try { await remakeSets({ chainDir: chain7, outDir: join(chain7, 'remade'), plan: true }); } catch (e) { msg = e.message; }
  ck('a remade set under another name is refused by its remadeFrom', /states remadeFrom/.test(msg));
  // A name too long for the site unit's report.
  const chain8 = join(tmp, 'long'); mkdirSync(chain8);
  makeSet(chain8, 'n'.repeat(125), OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
  msg = ''; try { await remakeSets({ chainDir: chain8, outDir: join(chain8, 'remade'), plan: true }); } catch (e) { msg = e.message; }
  ck('a new name above 128 characters is refused', /longer than 128/.test(msg));
  // A stale complete report goes before a new run writes anything.
  const chain9 = join(tmp, 'stale'); mkdirSync(chain9);
  makeSet(chain9, 's', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
  const o9 = join(chain9, 'remade'); mkdirSync(o9);
  writeFileSync(join(o9, 'remake-report.json'), '{"complete":true}\n');
  msg = ''; try { await remakeSets({ chainDir: chain9, outDir: o9, metaDatV7: failingConv, ctMemberDiff: join(tools, 'absent') }); } catch (e) { msg = e.message; }
  ck('a run refused before it starts leaves the old report alone', /no such tool/.test(msg) && existsSync(join(o9, 'remake-report.json')));
  const r9 = await remakeSets({ chainDir: chain9, outDir: o9, metaDatV7: conv, ctMemberDiff: diff });
  const rep9 = JSON.parse(readFileSync(join(o9, 'remake-report.json'), 'utf8'));
  ck('a new run replaces the old report with its own', rep9.format === 'blocktracer/remake-report@1' && rep9.toRecordAgain.length === 0 && r9.complete === true);
}

test('a tool that does not answer stops the run; only its own refusal leaves a row out');
{
  const mk = (name, body) => { const f = join(tools, name); writeFileSync(f, body); chmodSync(f, 0o755); return f; };
  const cases = [
    ['exits 3', { ctMemberDiff: mk('diff-exit3.cjs', `#!${process.execPath}\nprocess.exit(3);\n`) }, /exited 3/],
    ['killed by a signal', { metaDatV7: mk('conv-killed.cjs', `#!${process.execPath}\nprocess.kill(process.pid, 'SIGKILL');\n`) }, /ended by SIGKILL/],
    ['cannot start', { metaDatV7: mk('conv-noexec.cjs', '#!/nonexistent/interpreter\n') }, /could not run \(ENOENT\)/],
    ['an unhandled exception (a full disk)', { metaDatV7: mk('conv-nospace.cjs', `#!${process.execPath}\nprocess.stderr.write('/x/y.ct: writing\\nError: unhandled exception: No space left on device [IOError]\\n'); process.exit(1);\n`) }, /exited 1/],
    ['killed after writing a refusal line', { metaDatV7: mk('conv-killed-line.cjs', `#!${process.execPath}\nprocess.stderr.write(process.argv[2] + ': not a compact container\\n'); process.kill(process.pid, 'SIGKILL');\n`) }, /ended by SIGKILL/],
    ['one line naming the file, but an unhandled exception', { metaDatV7: mk('conv-unhandled.cjs', `#!${process.execPath}\nprocess.stderr.write(process.argv[2] + ': Error: unhandled exception: No space left on device [IOError]\\n'); process.exit(1);\n`) }, /exited 1/],
    ['a refusal line followed by more', { metaDatV7: mk('conv-twolines.cjs', `#!${process.execPath}\nprocess.stderr.write(process.argv[2] + ': writing\\nsomething else went wrong\\n'); process.exit(1);\n`) }, /exited 1/],
    ['a refusal line for another file', { metaDatV7: mk('conv-otherfile.cjs', `#!${process.execPath}\nprocess.stderr.write('/elsewhere.ct: not a compact container\\n'); process.exit(1);\n`) }, /exited 1/],
    ['exits 0 without confirming 6 -> 7', { ctMemberDiff: mk('diff-vague.cjs', `#!${process.execPath}\nconsole.log('members 9 identical except meta.dat 7 -> 7; decoded: 1 paths, 1 steps, 1 values, 0 calls, 0 events');\n`) }, /did not confirm 6 -> 7/],
  ];
  for (const [label, tools2, why] of cases) {
    const c = join(tmp, `stops-${label.replace(/[^a-z0-9]+/g, '-')}`); mkdirSync(c);
    makeSet(c, 's', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
    const o = join(c, 'remade');
    let err = null;
    try { await remakeSets({ chainDir: c, outDir: o, metaDatV7: conv, ctMemberDiff: diff, ...tools2 }); } catch (e) { err = e; }
    ck(`${label}: the run stops, seals nothing and says not complete`, err?.name === 'ConversionToolFailed' && why.test(err.message)
      && !existsSync(join(o, 's' + REMADE_SUFFIX, 'SEALED.json')) && !existsSync(join(o, 'remake-report.json'))
      && !readdirSync(join(o, '.work'), { recursive: true }).some((f) => String(f).endsWith('.part')));
    const again = await remakeSets({ chainDir: c, outDir: o, metaDatV7: conv, ctMemberDiff: diff });
    ck(`${label}: a rerun with good tools converts the row`, again.complete === true && again.toRecordAgain.length === 0
      && readSealedRedecidedSet(join(o, 's' + REMADE_SUFFIX)).set.transactions.length === 1);
  }
}

test('a set whose provenance is not publishable is refused before any work');
{
  const c = join(tmp, 'unpublishable'); mkdirSync(c);
  makeSet(c, 's', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
  // the seal covers snapshot.json, so the bad provenance is sealed in, as an upstream fault would be
  const d = join(c, 'redecide', 's');
  const snap = JSON.parse(readFileSync(join(d, 'snapshot.json'), 'utf8'));
  snap.provenance = { kind: 'redecided-set', note: 'read from https://node.example.org:8080/rpc' };
  rmSync(join(d, 'SEALED.json')); writeFileSync(join(d, 'snapshot.json'), JSON.stringify(snap));
  sealRedecidedSet(d);
  let msg = ''; try { await remakeSets({ chainDir: c, outDir: join(c, 'remade'), metaDatV7: conv, ctMemberDiff: diff }); } catch (e) { msg = e.message; }
  ck('a URL in an input\'s provenance: refused by name before any conversion, nothing written',
    /provenance is not publishable/.test(msg) && /holds a URL, host or IP address/.test(msg)
    && !existsSync(join(c, 'remade', '.work')) && !existsSync(join(c, 'remade', 's' + REMADE_SUFFIX)));
}

test('after a stop, no worker takes another row');
{
  const c = join(tmp, 'stop-workers'); mkdirSync(c);
  makeSet(c, 's', OLD, [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ tx: tx(n), block: n, outcome: 'replayed' })));
  const count = join(calls, 'stop-workers');
  const f = join(tools, 'conv-fails-first.cjs');
  writeFileSync(f, `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(count)}, 'x');
if (process.argv[2].includes(${JSON.stringify(tx(1))})) process.exit(3);
setTimeout(() => require(${JSON.stringify(conv)}), 300);
`);
  chmodSync(f, 0o755);
  let err = null;
  try { await remakeSets({ chainDir: c, outDir: join(c, 'remade'), metaDatV7: f, ctMemberDiff: diff, jobs: 2 }); } catch (e) { err = e; }
  const n = readFileSync(count, 'utf8').length;
  ck(`after the first tool failure the run takes no new rows (${n} of 8 started)`, err?.name === 'ConversionToolFailed' && n <= 3);
}

test('--check holds a finished OUT to its report and inputs');
{
  const { cpSync } = await import('node:fs');
  const base = join(tmp, 'check-base'); mkdirSync(base);
  makeSet(base, 'a', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }, { tx: tx(2), block: 2, outcome: 'replayed' }]);
  makeSet(base, 'b', NEW, [{ tx: tx(2), block: 2, outcome: 'replayed', seed: 22 }, { tx: tx(3), block: 3, outcome: 'runtime-refused', reason: 'r' }]);
  await remakeSets({ chainDir: base, outDir: join(base, 'remade'), metaDatV7: conv, ctMemberDiff: diff });
  const ok = checkRemade({ chainDir: base, outDir: join(base, 'remade') });
  ck('a finished OUT passes the check', ok.sets === 2 && ok.transactions === 3 && ok.leftOut === 0);
  let n = 0;
  const tamper = (label, fn, why) => {
    const c = join(tmp, `check-${++n}`); cpSync(base, c, { recursive: true });
    fn(c, join(c, 'remade'));
    let msg = ''; try { checkRemade({ chainDir: c, outDir: join(c, 'remade') }); } catch (e) { msg = e.message; }
    ck(`--check refuses ${label}`, why.test(msg));
  };
  const editReport = (o, f) => { const r = JSON.parse(readFileSync(join(o, 'remake-report.json'), 'utf8')); f(r); writeFileSync(join(o, 'remake-report.json'), JSON.stringify(r)); };
  tamper('a report that does not say complete', (c, o) => editReport(o, (r) => { r.complete = false; }), /does not say a complete run/);
  tamper('an input resealed since', (c) => { rmSync(join(c, 'redecide', 'a'), { recursive: true });
    makeSet(c, 'a', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed', seed: 5 }, { tx: tx(2), block: 2, outcome: 'replayed' }]); }, /another seal than the report's/);
  tamper('a new set missing, with its line', (c, o) => { rmSync(join(o, 'a' + REMADE_SUFFIX), { recursive: true });
    editReport(o, (r) => { r.sets = r.sets.filter((l) => l.set !== 'a'); }); }, /in no new set and not on the left-out list/);
  tamper('a transaction both in a new set and on the left-out list', (c, o) => editReport(o, (r) => { r.toRecordAgain = [{ txHash: tx(3) }]; }), /on the left-out list/);
  tamper('a stray body in a new set', (c, o) => { mkdirSync(join(o, 'a' + REMADE_SUFFIX, 'bodies'), { recursive: true });
    writeFileSync(join(o, 'a' + REMADE_SUFFIX, 'bodies', `${tx(7)}.bin`), 'x'); }, /is not a listed body of a kept row/);
  tamper('a folder in OUT the report does not name', (c, o) => mkdirSync(join(o, 'stray')), /not the sets the report names/);
  tamper('a set in redecide/ the report does not name', (c) => makeSet(c, 'late', NEW, [{ tx: tx(9), block: 9, outcome: 'replayed' }]), /not the report's inputs/);
}

test('a container that cannot be converted is left out, to be recorded again');
{
  const chain5 = join(tmp, 'fails'); mkdirSync(chain5);
  const F = makeSet(chain5, 'f', OLD, [
    { tx: tx(1), block: 1, outcome: 'replayed' },
    { tx: tx(2), block: 2, outcome: 'runtime-refused', reason: 'r' },
  ]);
  const o5 = join(chain5, 'remade');
  const r = await remakeSets({ chainDir: chain5, outDir: o5, metaDatV7: failingConv, ctMemberDiff: diff });
  const s = readSealedRedecidedSet(join(o5, 'f' + REMADE_SUFFIX));
  ck('its row is not in the new set', !s.set.transactions.some((t) => t.txHash === tx(1)) && s.set.transactions.length === 1);
  ck('its file is not in the new set', !existsSync(join(o5, 'f' + REMADE_SUFFIX, `ct/${tx(1)}.ct`)));
  ck('it is named with the reason, to be recorded again', r.toRecordAgain.length === 1 && r.toRecordAgain[0].txHash === tx(1)
    && /meta-dat-v7 refused it: not a compact container/.test(r.toRecordAgain[0].reason));
  ck('the new set says so too', s.set.remadeLeftOut.length === 1 && s.set.remadeLeftOut[0].txHash === tx(1));
  // The converter "succeeds" but the member check refuses: the same.
  const chain6 = join(tmp, 'check-fails'); mkdirSync(chain6);
  makeSet(chain6, 'g', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }, { tx: tx(2), block: 2, outcome: 'replayed' }]);
  const liar = join(tools, 'meta-dat-v7-liar.cjs');
  writeFileSync(liar, `#!${process.execPath}
const fs = require('node:fs'); const f = process.argv[2]; const b = fs.readFileSync(f);
b[${STUB_META_AT}] = 7; if (f.includes(${JSON.stringify(tx(1))})) b[0] ^= 0xff; fs.writeFileSync(f, b);
console.log(f + ': meta.dat 6 -> 7');
`);
  chmodSync(liar, 0o755);
  const r6 = await remakeSets({ chainDir: chain6, outDir: join(chain6, 'remade'), metaDatV7: liar, ctMemberDiff: diff });
  ck('a conversion that changed another byte is caught by the member check and left out',
    r6.toRecordAgain.length === 1 && r6.toRecordAgain[0].txHash === tx(1) && /ct-member-diff refused it: member x differs/.test(r6.toRecordAgain[0].reason));
}

test('the rule over three sets, and a later divergent');
{
  const c = join(tmp, 'three'); mkdirSync(c);
  const T1 = '2026-12-01T00:00:00.000Z', T2 = '2026-12-02T00:00:00.000Z', T3 = '2026-12-03T00:00:00.000Z';
  makeSet(c, 'a', T1, [{ tx: tx(1), block: 1, outcome: 'replayed' }, { tx: tx(2), block: 2, outcome: 'replayed' }, { tx: tx(3), block: 3, outcome: 'divergent' }]);
  makeSet(c, 'b', T2, [{ tx: tx(1), block: 1, outcome: 'divergent' }, { tx: tx(2), block: 2, outcome: 'replayed', seed: 22 }, { tx: tx(3), block: 3, outcome: 'replayed' }]);
  makeSet(c, 'd', T3, [{ tx: tx(1), block: 1, outcome: 'runtime-refused', reason: 'r3' }, { tx: tx(2), block: 2, outcome: 'runtime-refused', reason: 'r3' }, { tx: tx(3), block: 3, outcome: 'runtime-refused', reason: 'r3' }]);
  const sets = ['a', 'b', 'd'].map((n) => readSealedRedecidedSet(join(c, 'redecide', n)));
  const { kept, keptOlder } = chooseRows(sets);
  const k1 = keptOlder.find((k) => k.txHash === tx(1));
  ck('old replayed, then divergent, then refused: the old replay stays, and both later rows are named',
    kept.get(tx(1)) === 0 && k1?.passedOver.length === 2 && k1.passedOver[0].outcome === 'runtime-refused' && k1.passedOver[1].outcome === 'divergent');
  ck('two replays and a later refusal: the LATER replay stays', kept.get(tx(2)) === 1 && keptOlder.find((k) => k.txHash === tx(2))?.passedOver.length === 1);
  ck('an earlier divergent never stays: the middle replay does', kept.get(tx(3)) === 1);
  const c2 = join(tmp, 'later-divergent'); mkdirSync(c2);
  makeSet(c2, 'a', T1, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
  makeSet(c2, 'b', T2, [{ tx: tx(1), block: 1, outcome: 'divergent' }]);
  const r2 = chooseRows(['a', 'b'].map((n) => readSealedRedecidedSet(join(c2, 'redecide', n))));
  ck('a later divergent does not beat an earlier replay', r2.kept.get(tx(1)) === 0 && r2.keptOlder[0]?.later.outcome === 'divergent');
}

test('what the review found: a resealed input, changed winners, OUT in redecide/, a link, a stray file');
{
  // 1. A run stops before its seal; the input is then resealed with other bytes for tx 1, no
  //    sources for it, and no tx 2. The next run must use none of the old files.
  const c = join(tmp, 'resealed'); mkdirSync(c);
  makeSet(c, 'a', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }, { tx: tx(2), block: 2, outcome: 'replayed' }]);
  const o = join(c, 'remade');
  await remakeSets({ chainDir: c, outDir: o, metaDatV7: conv, ctMemberDiff: diff });
  const sa = join(o, 'a' + REMADE_SUFFIX);
  unlinkSync(join(sa, 'SEALED.json')); unlinkSync(join(o, 'remake-report.json'));   // as if stopped before the seal
  rmSync(join(c, 'redecide', 'a'), { recursive: true });
  makeSet(c, 'a', NEW, [{ tx: tx(1), block: 1, outcome: 'replayed', seed: 77, sources: false }]);
  const r = await remakeSets({ chainDir: c, outDir: o, metaDatV7: conv, ctMemberDiff: diff });
  const back = readSealedRedecidedSet(sa);
  ck('after a reseal, the container is converted from the new input', readFileSync(join(sa, `ct/${tx(1)}.ct`))[0] === 77);
  ck('... no sources file or digest is left from the old input', !existsSync(join(sa, `sources/${tx(1)}.json`)) && back.set.transactions[0].sourcesSha256 === undefined);
  ck('... and no file of a row the input no longer has', !existsSync(join(sa, `ct/${tx(2)}.ct`)) && !existsSync(join(sa, `sources/${tx(2)}.json`))
    && back.set.transactions.length === 1 && r.complete === true);
  // 2. A later set takes tx 1: the set sealed before holds it, so the run stops and says so.
  makeSet(c, 'b', '2026-12-25T00:00:00.000Z', [{ tx: tx(1), block: 1, outcome: 'replayed', seed: 88 }]);
  let msg = ''; try { await remakeSets({ chainDir: c, outDir: o, metaDatV7: conv, ctMemberDiff: diff }); } catch (e) { msg = e.message; }
  ck('a sealed set from another list of inputs is refused, and no report says complete',
    /another list of input sets|not a set this run makes/.test(msg) && !existsSync(join(o, 'remake-report.json')));
  // The input list changes but set a keeps its row: its sealed new set is not this run's.
  rmSync(join(c, 'redecide', 'b'), { recursive: true }); rmSync(join(o, 'b' + REMADE_SUFFIX), { recursive: true });
  makeSet(c, 'b', '2026-12-25T00:00:00.000Z', [{ tx: tx(9), block: 9, outcome: 'replayed' }]);
  msg = ''; try { await remakeSets({ chainDir: c, outDir: o, metaDatV7: conv, ctMemberDiff: diff }); } catch (e) { msg = e.message; }
  ck('a sealed set whose rows still fit, made from another list of inputs, is refused', /another list of input sets/.test(msg));
  // A set this run does not make, left sealed in OUT: the run does not end complete.
  const c3 = join(tmp, 'stray'); mkdirSync(c3);
  makeSet(c3, 'a', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
  const o3 = join(c3, 'remade'); mkdirSync(join(o3, 'foreign'), { recursive: true });
  msg = ''; try { await remakeSets({ chainDir: c3, outDir: o3, metaDatV7: conv, ctMemberDiff: diff }); } catch (e) { msg = e.message; }
  ck('a folder in OUT that this run does not make stops it before "complete"', /not a set this run makes/.test(msg) && !existsSync(join(o3, 'remake-report.json')));
  rmSync(join(o3, 'foreign'), { recursive: true });
  // 4. A sealed new set is checked again on resume: a stray body is found.
  await remakeSets({ chainDir: c3, outDir: o3, metaDatV7: conv, ctMemberDiff: diff });
  mkdirSync(join(o3, 'a' + REMADE_SUFFIX, 'bodies'), { recursive: true });
  writeFileSync(join(o3, 'a' + REMADE_SUFFIX, 'bodies', `${tx(5)}.bin`), 'stray');
  msg = ''; try { await remakeSets({ chainDir: c3, outDir: o3, metaDatV7: conv, ctMemberDiff: diff }); } catch (e) { msg = e.message; }
  ck('a sealed set is checked again when a later run finds it', /is not a listed body of a kept row/.test(msg));
  // 3. OUT = CHAIN/redecide; a link on the way to OUT.
  ck('OUT = CHAIN/redecide is refused', /the sets' own folder/.test(outDirProblem(c3, join(c3, 'redecide'), [join(c3, 'redecide', 'a')]) ?? ''));
  const { symlinkSync } = await import('node:fs');
  symlinkSync(join(c3, 'redecide', 'a'), join(c3, 'linked'));
  ck('an OUT reached through a link is refused', /symbolic link/.test(outDirProblem(c3, join(c3, 'linked', 'x'), []) ?? '')
    || /inside the input set/.test(outDirProblem(c3, join(c3, 'linked', 'x'), [join(c3, 'redecide', 'a')]) ?? ''));
  ck('... even when it points nowhere near an input', /symbolic link/.test(outDirProblem(c3, join(c3, 'linked'), []) ?? ''));
}

test('--leave-out: exactly the named rows go into no new set');
{
  const c = join(tmp, 'leave-out'); mkdirSync(c);
  // Block 5 was replaced: tx 5 was only in the old block, tx 6 is in the block the chain has now.
  // tx 7 moved from block 7 to 8: one set has it at each. tx 4 is another row that must stay.
  makeSet(c, 'a', OLD, [{ tx: tx(5), block: 5, outcome: 'replayed' }, { tx: tx(6), block: 5, index: 1, outcome: 'replayed' },
    { tx: tx(7), block: 7, outcome: 'replayed' }]);
  makeSet(c, 'b', NEW, [{ tx: tx(5), block: 5, outcome: 'runtime-refused', reason: 'r' }, { tx: tx(7), block: 8, outcome: 'replayed' },
    { tx: tx(4), block: 4, outcome: 'runtime-refused', reason: 'r' }]);
  makeSet(c, 'only', MID, [{ tx: tx(9), block: 9, outcome: 'replayed' }]);
  const o = join(c, 'remade');
  const line = (n, b, why = 'not in its block') => `${tx(n)}\t${b}\t${why}\n`;
  const list = line(5, 5) + line(7, 7) + line(9, 9);
  const run = (leaveOut, extra = {}) => remakeSets({ chainDir: c, outDir: o, metaDatV7: conv, ctMemberDiff: diff, leaveOut, ...extra });
  const refused = async (leaveOut) => { try { await run(leaveOut); return ''; } catch (e) { return e.message; } };
  ck('without the list the two places of tx 7 stop the run', /at another place/.test(await refused(null)));
  for (const [label, text, why] of [
    ['a row that no set holds at that block (tx 6 is at 5, not 6)', list + line(6, 6), /names 1 row\(s\) that no input set holds at that block/],
    ['a transaction that no set holds', list + line(99, 5), /no input set holds/],
    ['a line with no reason', `${tx(5)}\t5\n`, /line 1 is not/],
    ['a repeated line', line(5, 5) + line(5, 5), /twice/],
    ['an empty file', '', /names no row/]]) {
    ck(`${label}: refused, nothing written`, why.test(await refused(text)) && !existsSync(o));
  }
  const p = await run(list, { plan: true });
  ck('--plan names the rows and writes nothing', p.leftOutByList.rows.length === 4 && !existsSync(o));
  const r = await run(list);
  const a = readSealedRedecidedSet(join(o, 'a' + REMADE_SUFFIX)), b = readSealedRedecidedSet(join(o, 'b' + REMADE_SUFFIX));
  const at = (s) => s.set.transactions.map((t) => `${Number(t.txHash)}@${t.blockNumber}`).join();
  ck('the named rows are gone from every set, an older answer does not come back', at(a) === '6@5' && at(b) === '7@8,4@4');
  ck('the other row of the same block stays, with its trace', existsSync(join(a.dir, `ct/${tx(6)}.ct`)) && a.set.transactions[0].outcome === 'replayed');
  ck('no file of a named row is copied', !existsSync(join(a.dir, `ct/${tx(5)}.ct`)) && !existsSync(join(a.dir, `ct/${tx(7)}.ct`)));
  ck('a set with only named rows makes no new set', !existsSync(join(o, 'only' + REMADE_SUFFIX)));
  ck('the report names them apart from the rows to record again', r.toRecordAgain.length === 0 && r.leftOutByList.sha256 === sha(list)
    && r.leftOutByList.rows.length === 4 && r.leftOutByList.rows.every((x) => x.why === 'not in its block'));
  ck('they are not counted as kept in another set', r.sets.every((l) => l.rowsInAnotherSet === 0));
  ck('each new set names its own', a.set.remadeLeftOutByList.length === 2 && b.set.remadeLeftOutByList.length === 1);
  const ok = checkRemade({ chainDir: c, outDir: o, leaveOut: list });
  ck('--check passes with the list', ok.transactions === 3 && ok.leftOut === 0 && ok.leftOutByList === 4);
  const checkSays = (leaveOut) => { try { checkRemade({ chainDir: c, outDir: o, leaveOut }); return ''; } catch (e) { return e.message; } };
  ck('--check refuses another list', /not of this --leave-out file/.test(checkSays(line(5, 5))));
  const again = await run(list);
  ck('a second run with the same list keeps the sealed sets', again.sets.filter((l) => /^already sealed/.test(l.resumed ?? '')).length === 2);
  ck('a second run with another list is refused', /other rows than this run keeps/.test(await refused(list + line(4, 4))));
  ck('... also when only the reason differs', /another --leave-out list/.test(await refused(list.replace('5\tnot', '5\tstill not'))));
  await run(list);
  const f = join(o, 'remake-report.json'), good = readFileSync(f, 'utf8');
  const doc = JSON.parse(good); doc.leftOutByList.rows.pop(); writeFileSync(f, JSON.stringify(doc));
  ck('--check refuses a report that hides a row left out', /in no new set and not on the left-out list/.test(checkSays(list)));
  const other = JSON.parse(good); other.leftOutByList.rows[0].outcome = 'divergent'; writeFileSync(f, JSON.stringify(other));
  ck('--check refuses a report that says something else of a row left out', /not the ones the inputs hold/.test(checkSays(list)));
  writeFileSync(f, good);
  ck('--check without the list is refused when the report has one', /none is given/.test(checkSays(null)));
  ck('a hash in the list may be written in capitals', parseLeaveOut(`0x${'AB'.repeat(32)}\t1\tx`)[0].txHash === `0x${'ab'.repeat(32)}`);
  // THE COMMAND LINE takes the option in each of its three uses.
  const file = join(c, 'list.tsv'); writeFileSync(file, list);
  const cli = (...more) => spawnSync(process.execPath, [join(import.meta.dirname, 'remake-redecided-sets.mjs'), '--chain-dir', c, '--out-dir', o,
    '--meta-dat-v7', conv, '--ct-member-diff', diff, ...more], { encoding: 'utf8' });
  const last = (r) => { try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return {}; } };
  ck('command line: --check with the list passes, without it fails', last(cli('--check', '--leave-out', file)).leftOutByList === 4 && cli('--check').status === 2);
  ck('command line: a run with the list', last(cli('--leave-out', file)).leftOutByList === 4);
  ck('command line: --leave-out without a file is refused', cli('--leave-out').status === 2 && cli('--leave-out', '--plan').status === 2);
  ck('command line: a run and a plan that name no list are refused', cli().status === 2 && cli('--plan').status === 2);
  const empty = join(c, 'none.tsv'); writeFileSync(empty, '');
  const emptied = cli('--check', '--leave-out', empty);
  ck('command line: an emptied list does not pass --check for a report that has one', emptied.status === 1 && /not of this --leave-out file/.test(emptied.stderr));
  const word = cli('--check', '--leave-out', 'none');
  ck('command line: nor does the word none', word.status === 1 && /none is given/.test(word.stderr));
  const oNone = join(tmp, 'leave-out-none'); mkdirSync(oNone);
  makeSet(oNone, 'x', OLD, [{ tx: tx(1), block: 1, outcome: 'replayed' }]);
  const plain = (...more) => spawnSync(process.execPath, [join(import.meta.dirname, 'remake-redecided-sets.mjs'), '--chain-dir', oNone, '--meta-dat-v7', conv,
    '--ct-member-diff', diff, ...more], { encoding: 'utf8', cwd: oNone });
  const none = plain('--out-dir', join(oNone, 'remade'), '--leave-out', 'none', '--plan');
  ck('command line: the word none says that no row is left out', none.status === 0 && last(none).leftOutByList === 0);
  const zero = plain('--out-dir', join(oNone, 'remade'), '--leave-out', empty, '--plan');
  ck('command line: an empty file does not', zero.status === 1 && /names no row/.test(zero.stderr));
  ck('command line: an option in the place of a value, and one dash for two, are refused',
     plain('--leave-out', 'none', '--out-dir', '--plan').status === 2
     && plain('--leave-out', 'none', '--out-dir', join(oNone, 'remade'), '-plan').status === 2 && !existsSync(join(oNone, '--plan')));
  // A row moved to another place in a new set, sealed again: --check compares places, not only hashes.
  const bDir = join(o, 'b' + REMADE_SUFFIX), snapFile = join(bDir, 'snapshot.json'), moved = JSON.parse(readFileSync(snapFile, 'utf8'));
  moved.transactions.find((t) => t.txHash === tx(7)).blockNumber = 7;
  writeFileSync(snapFile, JSON.stringify(moved, null, 1) + '\n'); rmSync(join(bDir, 'SEALED.json')); sealRedecidedSet(bDir);
  ck('--check refuses a row at another place than its input has it', /holds .* at 7\/0, where b does not have it/.test(checkSays(list)));
}

rmSync(tmp, { recursive: true, force: true });
const EXPECTED = 138;
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) { console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`); process.exit(1); }
if (failed) { console.error(`\nFAIL — ${failed} problem(s)`); process.exit(1); }
console.log('OK');
