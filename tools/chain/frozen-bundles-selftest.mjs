#!/usr/bin/env node
// Selftest for `lib/frozen-bundles.mjs`: what `resolve-frozen-artifacts.mjs --write` emits
// for one resolution, by binding.
//
// STAND-IN RESOLUTIONS, AND WHY. The tool's real input is `resolveContractArtifact` run
// against a live Aztec node, npm and an explorer; none of those is reachable from a test,
// and the subject here is not the resolver but what this repository writes from its answer.
// So each case is a resolution object of the runtime's own shape (aztec-avm-runtime
// `replay/src/artifact_resolution.ts`: `resolved`, `binding`, `bindingRefusal`, `pin`,
// `artifact.files`), and `isSourceLevel` is either a stand-in with the runtime's rule or
// `undefined`, which is what an old runtime that predates the binding exports.
//
// THE LOADER INTERFACE IS A STAND-IN TOO. `verifierFor` asks the runtime module for
// `artifactLoaders()`, which answers `{ byMajor: Map<major, loader>, unpinnedMajor, absent }`
// (aztec-avm-runtime `replay/tools/artifact_sources.mjs`). The runtime revisions this repository
// pins predate that export, and the one that has it is not pinned yet, so the module is stood in
// for by an object of that documented shape; what is tested is which releases this repository
// reports as unverifiable, not how the runtime loads a stdlib.
//
// `runtimeCommit` and the flake pins are REAL: the trust table `tools/chain/sidecar-runtimes.json`
// is checked against the revisions `flake.lock` records (`lib/sidecar-runtimes.mjs`), and each
// of its checks is shown to find a copy of the table broken in the way it names.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { artifactEntryOf, bindingFieldsOf, bundlesOf, debugInfoOf, resolvedFieldsOf,
         sidecarRuntimeCommitOf, sourceFilesOf, sourceLevelOf, verifierFor }
  from './lib/frozen-bundles.mjs';
import { RUNTIME_INPUTS_WRITING_NO_SIDECAR, SIDECAR_WRITING_INPUTS, isIsoDate, runtimeInputsOf,
         trustTableFindings } from './lib/sidecar-runtimes.mjs';

let n = 0;
const ok = (cond, what) => { assert.ok(cond, what); n += 1; console.log(`  ok      ${what}`); };

const PIN = { name: '@aztec-labs/protocol-contracts', version: '6.0.0',
  integrity: 'sha512-8wcD7vDKr7XxQDGpa1YOJTFioHmcRqQ7C5SNjs+3DWOQ37yqBWakkTJEcUOfTEwHElt5bzRmqKlOXhZFw8GzVA==' };
// The runtime's rule, restated only as the stand-in for the function it exports.
const runtimeIsSourceLevel = (r) => r.resolved && ['rebuilt', 'pinned-package'].includes(r.binding)
  && r.bindingRefusal === null;
const files = new Map([['/src/main.nr', { path: '/src/main.nr', source: 'fn main() {}\n' }]]);
const resolution = (over) => ({
  resolved: true, address: '0x03', contractClassId: '0x1f', corroboration: 'single-distributor',
  agreeingDistributors: ['npm'], reason: 'proved', rejected: [], candidatesConsidered: 1,
  artifact: { origin: 'npm:@aztec-labs/protocol-contracts@6.0.0 FeeJuice', shape: 'snake_case',
    artifactHash: '0xa1', debugDigest: 'dd', files },
  binding: 'pinned-package', bindingRefusal: null, pin: PIN, ...over });

function rowOf(res, isSL) {
  const sourceLevel = sourceLevelOf(res, isSL);
  return { address: res.address, contractClassId: res.contractClassId, artifactHash: '0xa1',
    resolved: res.resolved, origin: res.artifact.origin, corroboration: res.corroboration,
    agreeingDistributors: res.agreeingDistributors, shape: 'snake_case', debugDigest: 'dd',
    candidatesConsidered: 1, rejected: [], reason: res.reason,
    files: sourceFilesOf(res, sourceLevel), sourceLevel, ...bindingFieldsOf(res) };
}

console.log('a pinned-package class is written at source level, with its pin');
{
  const row = rowOf(resolution({}), runtimeIsSourceLevel);
  const b = bundlesOf([row], 'noir');
  ok(b.length === 1, 'one bundle');
  ok(b[0].binding === 'pinned-package', 'the bundle carries the binding');
  ok(JSON.stringify(b[0].pin) === JSON.stringify(PIN), 'the bundle carries the pin unchanged');
  const e = artifactEntryOf(row);
  ok(e.binding === 'pinned-package' && e.bindingRefusal === null
     && JSON.stringify(e.pin) === JSON.stringify(PIN), 'the artifact entry carries the same');
}

console.log('an unbound class, or one with a refusal, gets no files and no bundle');
for (const over of [{ binding: 'unbound', pin: null },
                    { binding: 'unbound', bindingRefusal: 'debug-conflict', pin: null },
                    { binding: 'pinned-package', bindingRefusal: 'debug-conflict' }]) {
  const row = rowOf(resolution(over), runtimeIsSourceLevel);
  ok(row.files === null, `${JSON.stringify(over)}: no source files`);
  ok(bundlesOf([row], 'noir').length === 0, `${JSON.stringify(over)}: no bundle`);
  ok(artifactEntryOf(row).binding === over.binding, `${JSON.stringify(over)}: entry states it`);
}

console.log('a runtime with no binding (no isSourceLevel export) is bytecode-only');
{
  const old = resolution({ binding: undefined, bindingRefusal: undefined, pin: undefined });
  const row = rowOf(old, undefined);
  ok(row.sourceLevel === false, 'not source level');
  ok(row.files === null && bundlesOf([row], 'noir').length === 0, 'no files, no bundle');
  const e = artifactEntryOf(row);
  ok(e.binding === null && e.pin === null, 'its entry states no binding and no pin');
  // Even a resolution that claims pinned-package is not trusted without the runtime's answer.
  ok(sourceLevelOf(resolution({}), undefined) === false, 'a claim alone is not source level');
}

console.log('an unresolved class states nothing');
{
  ok(sourceLevelOf({ resolved: false }, runtimeIsSourceLevel) === false, 'not source level');
  const f = bindingFieldsOf({ resolved: false, binding: 'pinned-package' });
  ok(f.binding === null && f.pin === null, 'no binding is copied from an unresolved answer');
}

console.log('the runtime\'s admission and verifying stdlib are copied into the sidecar entry');
{
  const VW = { name: '@aztec-labs/stdlib', version: '6.0.0', integrity: 'sha512-x' };
  const row = rowOf(resolution({ admitted: true, verifiedWith: VW }), runtimeIsSourceLevel);
  const e = artifactEntryOf(row);
  ok(e.admitted === true, 'admitted: true is copied');
  ok(JSON.stringify(e.verifiedWith) === JSON.stringify(VW), 'verifiedWith is copied unchanged');
  ok(e.debugDigest === 'dd', 'the entry carries the debug digest the ingest compares');
  const b = bundlesOf([row], 'noir');
  ok(b[0].admitted === true && JSON.stringify(b[0].verifiedWith) === JSON.stringify(VW),
     'the bundle carries the same');
  ok(artifactEntryOf(rowOf(resolution({ admitted: false }), runtimeIsSourceLevel)).admitted === false,
     'admitted: false is copied as false');
  // A runtime that records no admission: null, which the ingest reads as not admitted.
  const old = artifactEntryOf(rowOf(resolution({}), runtimeIsSourceLevel));
  ok(old.admitted === null && old.verifiedWith === null, 'no admission recorded: null, not true');
  ok(bindingFieldsOf(resolution({ admitted: 'yes' })).admitted === null,
     'an admission that is not a boolean is not copied');
  ok(bindingFieldsOf(resolution({ verifiedWith: { name: 'x', version: '1.0.0', integrity: 's',
                                                  extra: 1 } })).verifiedWith.extra === undefined,
     'verifiedWith is copied as its three members only');
}

console.log('a resolution with its debug information removed is read without throwing');
{
  // The shape a runtime returns for a class that is not admitted: no files, no debugInfo.
  const stripped = resolution({ binding: 'pinned-package', admitted: false,
    artifact: { origin: 'npm:x@1.0.0 C', shape: 'snake_case', artifactHash: '0xa1',
                debugDigest: 'dd' } });
  const f = resolvedFieldsOf(stripped);
  ok(f.sourceFiles === 0 && f.debugDigest === 'dd' && f.origin === 'npm:x@1.0.0 C',
     'no file set reads as zero files, and the other members survive');
  ok(resolvedFieldsOf(resolution({ artifact: undefined })).sourceFiles === 0,
     'a resolution with no artifact object reads as zero files');
  ok(resolvedFieldsOf(resolution({})).sourceFiles === 1, 'CONTROL: a file set is counted');
}

console.log('the sidecar names one exact, clean runtime revision, or is not written');
{
  const C = '44341aef94c6822ddf298ab9ab5eb399b05c7210';
  ok(sidecarRuntimeCommitOf({ commit: C, dirty: false }) === C, 'a clean commit is recorded');
  ok(assert.throws(() => sidecarRuntimeCommitOf({ commit: C, dirty: true }),
                   /uncommitted changes/) === undefined, 'a dirty runtime is refused');
  ok(assert.throws(() => sidecarRuntimeCommitOf({ commit: null, dirty: null })) === undefined,
     'a runtime that cannot name its commit is refused');
  ok(assert.throws(() => sidecarRuntimeCommitOf({ commit: 'abc123', dirty: false })) === undefined,
     'a short commit is refused');
  ok(assert.throws(() => sidecarRuntimeCommitOf({ commit: C })) === undefined,
     'an identity that does not say whether it is dirty is refused');
}

console.log('the sidecar runtime trust table is reviewed, and pins exactly the sidecar-writing inputs');
{
  const table = JSON.parse(readFileSync(new URL('./sidecar-runtimes.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../../flake.lock', import.meta.url), 'utf8'));
  const inputs = Object.keys(runtimeInputsOf(lock));
  ok(inputs.length >= 2, `flake.lock pins the runtime through ${inputs.length} inputs`);
  const real = trustTableFindings(table, lock);
  ok(real.length === 0, `the committed table keeps every rule${real.length
    ? `: ${real.map((f) => `${f.check}: ${f.what}`).join('; ')}` : ''}`);
  // Until the repository has a CODEOWNERS (in any of the three places GitHub reads one), no
  // review is enforced on this file, so it may allow-list nothing beyond the flake pins.
  const codeowners = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']
    .some((p) => existsSync(new URL(`../../${p}`, import.meta.url)));
  ok(codeowners || table.allowListed.length === 0,
     'nothing is allow-listed while the repository has no CODEOWNERS');
  // Each check, against a copy broken in exactly the way it names. A copy that breaks one rule
  // must be found by that check and by no other, so a check that stops looking turns this red.
  const C = table.pinned[0].rev;
  const W = SIDECAR_WRITING_INPUTS[0];
  const review = { by: 'security review', record: [{ id: 'test record', date: '2026-12-20' }] };
  const allow = (over = {}) => ({ flakeInput: W, rev: 'a'.repeat(40), reason: 'a test reason',
                                  review, ...over });
  const broken = (edit) => { const t = structuredClone(table); edit(t); return trustTableFindings(t, lock); };
  const onlyBy = (fs, check) => fs.length > 0 && fs.every((f) => f.check === check);
  ok(onlyBy(broken((t) => { t.allowListed = [allow({ reason: '' })]; }), 'reason'),
     'an allow-listed entry with an empty reason is refused');
  ok(onlyBy(broken((t) => { t.allowListed = [allow({ reason: undefined })]; }), 'reason'),
     'an allow-listed entry with no reason is refused');
  ok(onlyBy(broken((t) => { delete t.pinned[0].review; }), 'review'),
     'a pinned entry with no review is refused');
  ok(onlyBy(broken((t) => { t.allowListed = [allow({ review: undefined })]; }), 'review'),
     'an allow-listed entry with no review is refused');
  ok(onlyBy(broken((t) => { t.pinned[0].review = { ...review, by: '' }; }), 'review'),
     'a review with an empty `by` is refused');
  // Every review record carries its own id and its own ISO date; none is dated by another.
  const rec = (over = {}) => ({ id: 'x', date: '2026-12-19', ...over });
  for (const [what, record] of [
    ['an empty record list', []],
    ['a record list with an empty id', [rec(), rec({ id: '' })]],
    ['a record with no id', [rec({ id: undefined })]],
    ['a record without a date', [rec(), rec({ date: undefined })]],
    ['a record with an empty date', [rec({ date: '' })]],
    ['a record with a date that is not ISO', [rec({ date: '19.12.2026' })]],
    ['a record with a date that names no day', [rec({ date: '2026-02-30' })]],
    ['a record with a date and a time', [rec({ date: '2026-12-19T00:00:00Z' })]],
    ['a record that is a bare id string', ['x']],
    ['a record list that is a bare string', 'x'],
    ['no record', undefined]]) {
    ok(onlyBy(broken((t) => { t.pinned[0].review = { ...review, record }; }), 'review'),
       `a review with ${what} is refused`);
  }
  // A record may carry `bound`, the commit its review section binds: exactly 40 lowercase hex.
  // Any other member of a record is refused.
  for (const [what, record] of [
    ['a `bound` in upper case', [rec({ bound: 'C'.repeat(40) })]],
    ['a `bound` one digit short', [rec({ bound: 'c'.repeat(39) })]],
    ['a `bound` one digit long', [rec({ bound: 'c'.repeat(41) })]],
    ['an empty `bound`', [rec({ bound: '' })]],
    ['a `bound` that is not hex', [rec({ bound: 'g'.repeat(40) })]],
    ['a `bound` that is a number', [rec({ bound: 1 })]],
    ['a member other than id, date and bound', [rec({ commit: 'c'.repeat(40) })]]]) {
    ok(onlyBy(broken((t) => { t.pinned[0].review = { ...review, record }; }), 'review'),
       `a review with ${what} is refused`);
  }
  ok(broken((t) => { t.pinned[0].review = { ...review, record: [rec({ bound: 'c'.repeat(40) }), rec({ id: 'y' })] }; })
       .length === 0,
     'CONTROL: a record with a 40-hex `bound` beside one without is accepted');
  ok(isIsoDate('2026-12-19') && isIsoDate('2024-02-29') && !isIsoDate('2026-02-29')
     && !isIsoDate('2026-1-09') && !isIsoDate(20261219),
     'CONTROL: the ISO date rule accepts real days and refuses the rest');
  ok(broken((t) => { t.pinned[0].review = { ...review, record: [rec(), rec({ id: 'y', date: '2026-12-20' })] }; })
       .length === 0,
     'CONTROL: two records, each with its own id and date, are accepted');
  const records = table.pinned[0].review.record;
  ok(table.pinned.every((e) => e.review.record.length >= 2),
     'the pinned entry cites both the pin review and the range audit');
  ok(records.every((r) => typeof r.id === 'string' && r.id.length > 0 && isIsoDate(r.date))
       && new Set(records.map((r) => r.id)).size === records.length,
     'each committed record names itself once and carries its own date');
  {
    // The pin review's record binds the commit its section names; the other record is {id, date}.
    const bound = records.filter((r) => 'bound' in r);
    ok(bound.length === 1 && bound[0] === records[0]
         && /^[0-9a-f]{40}$/.test(bound[0].bound),
       'the committed pin record carries the commit its section binds, and only it does');
    ok(records.slice(1).every((r) => Object.keys(r).sort().join() === 'date,id'),
       'the committed range-audit record carries {id, date} only');
  }
  ok(table.pinned.every((e) => !('date' in e.review)),
     'no review carries a date shared across its records');
  ok(JSON.stringify(table.pinned[0].conditions) === JSON.stringify(['live conditions: (a) a per-request '
       + 'replay budget before any on-demand replay; (b) the trusted-node rule (spec §4.9) met before '
       + 'live takes f12b2495+']),
     'the pinned entry carries the range audit\'s conditions verbatim');
  for (const [what, conditions] of [['an empty list', []], ['an empty string', ['']], ['a bare string', 'x']]) {
    ok(onlyBy(broken((t) => { t.pinned[0].conditions = conditions; }), 'conditions'),
       `conditions given as ${what} are refused`);
  }
  ok(broken((t) => { delete t.pinned[0].conditions; }).length === 0,
     'CONTROL: an entry without conditions is accepted');
  ok(onlyBy(broken((t) => { t.allowListed = [allow({ rev: C })]; }), 'both-lists'),
     'a revision both pinned and allow-listed is refused');
  const historical = RUNTIME_INPUTS_WRITING_NO_SIDECAR[0];
  const histRev = runtimeInputsOf(lock)[historical];
  ok(onlyBy(broken((t) => { t.pinned.push({ flakeInput: historical, rev: histRev, review }); }),
            'pinned-writes-no-sidecar'),
     `a pinned entry for ${historical}, which writes no sidecar, is refused`);
  ok(onlyBy(broken((t) => { t.pinned[0].rev = 'b'.repeat(40); }), 'pinned-equals-lock'),
     'a pinned revision that is not the one flake.lock records is refused');
  ok(onlyBy(broken((t) => { t.pinned = []; }), 'pinned-equals-lock'),
     'a sidecar-writing input missing from pinned is refused');
  const lockPlus = structuredClone(lock);
  lockPlus.nodes['runtime-x'] = structuredClone(lock.nodes[lock.nodes.root.inputs[W]]);
  lockPlus.nodes.root.inputs['runtime-x'] = 'runtime-x';
  ok(onlyBy(trustTableFindings(table, lockPlus), 'input-classified'),
     'a runtime input nobody classified is refused');
  ok(onlyBy(broken((t) => { t.format = 'blocktracer/sidecar-runtimes@2'; }), 'format'),
     'the previous format is refused');
  ok(onlyBy(broken((t) => { t.allowListed = [allow({ flakeInput: '' })]; }), 'entry'),
     'an entry that names no flake input is refused');
  ok(broken((t) => { t.allowListed = [allow()]; }).length === 0,
     'CONTROL: a complete allow-listed entry is accepted');
}

console.log('a release the runtime cannot verify is named, never resolved silently');
{
  const releases = [{ name: '@aztec/protocol-contracts', version: '5.3.0-nightly.20260819' },
                    { name: '@aztec-labs/protocol-contracts', version: '6.0.0' }];
  const crypto = { kind: 'bare' };
  // The stand-in for the runtime's `artifactLoaders` (see the header).
  const withLoaders = (majors, absent = {}) => ({ artifactCrypto: crypto,
    artifactLoaders: async () => ({ byMajor: new Map(majors.map((m) => [m, { m }])),
                                    unpinnedMajor: 6, absent }) });
  const both = await verifierFor(withLoaders([5, 6]), releases);
  ok(both.unverifiable.length === 0 && both.verifier.byMajor instanceof Map,
     'loaders for both majors: the loaders are used, nothing is unverifiable');
  const six = await verifierFor(withLoaders([6], { 5: 'orchestration/ is not installed' }), releases);
  ok(six.unverifiable.length === 1 && six.unverifiable[0].release.endsWith('5.3.0-nightly.20260819')
     && six.unverifiable[0].why.includes('orchestration/ is not installed'),
     'a missing 5.x loader names the release and the runtime\'s reason');
  const bare = await verifierFor({ artifactCrypto: crypto }, releases);
  ok(bare.verifier === crypto && bare.unverifiable.length === releases.length,
     'a runtime with one verifier keeps it, and every listed release is named');
  await assert.rejects(() => verifierFor({}, releases));
  ok(true, 'a runtime with neither is refused');
}

console.log('a source-level bundle carries the debug information its digest is recomputed from');
{
  const raw = { debugSymbols: { public_dispatch: 'AA==' }, fileMap: { 0: { path: '/src/main.nr', source: 'fn main() {}\n' } } };
  const res = resolution({ artifact: { ...resolution({}).artifact, rawDebugSymbols: raw.debugSymbols,
    rawFileMap: raw.fileMap } });
  const info = debugInfoOf(res, true);
  ok(info.debugSymbols === raw.debugSymbols && info.fileMap === raw.fileMap,
     'a source-level resolution\'s debug symbols and file map, as stored');
  ok(debugInfoOf(res, false).debugSymbols === null && debugInfoOf(resolution({}), true).fileMap === null,
     'none for a class that is not source level, or a runtime that carries none');
  const b = bundlesOf([{ ...rowOf(res, runtimeIsSourceLevel), ...info }], 'noir');
  ok(b.length === 1 && b[0].debugSymbols === raw.debugSymbols && b[0].fileMap === raw.fileMap,
     'the bundle carries them');
  ok(!('debugSymbols' in bundlesOf([rowOf(resolution({}), runtimeIsSourceLevel)], 'noir')[0]),
     'a row without them writes a bundle without them (which the ingest withholds)');
}

console.log(`\nassertion count: ${n}`);
assert.equal(n, 19 + 8 + 3 + 5 + 37 + 10 + 4 + 4);
console.log('PASS');
