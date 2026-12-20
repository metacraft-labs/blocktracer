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
// `runtimeCommit` and the flake pins are REAL: the list `tools/chain/sidecar-runtimes.json`
// is compared with the revisions `flake.lock` records.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { artifactEntryOf, bindingFieldsOf, bundlesOf, resolvedFieldsOf,
         sidecarRuntimeCommitOf, sourceFilesOf, sourceLevelOf, verifierFor }
  from './lib/frozen-bundles.mjs';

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
  const C = 'c53f4ee4417c9eca3534b754cd821435a52a179f';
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

console.log('the runtime revisions a sidecar is accepted from include exactly the flake pins');
{
  const list = JSON.parse(readFileSync(new URL('./sidecar-runtimes.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../../flake.lock', import.meta.url), 'utf8'));
  const inputs = Object.keys(lock.nodes.root.inputs)
    .filter((k) => lock.nodes[lock.nodes.root.inputs[k]]?.locked?.repo === 'aztec-avm-runtime');
  ok(inputs.length >= 2, `flake.lock pins the runtime through ${inputs.length} inputs`);
  const fromLock = inputs.map((k) => `${k}=${lock.nodes[lock.nodes.root.inputs[k]].locked.rev}`).sort();
  const listed = list.pinned.map((p) => `${p.flakeInput}=${p.commit}`).sort();
  ok(JSON.stringify(fromLock) === JSON.stringify(listed),
     `sidecar-runtimes.json \`pinned\` equals flake.lock (${fromLock.join(', ')})`);
  ok(list.allowListed.every((a) => /^[0-9a-f]{40}$/.test(a.commit) && a.reason?.length > 0),
     'every allow-listed revision is one full commit with a reason');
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

console.log(`\nassertion count: ${n}`);
assert.equal(n, 19 + 8 + 3 + 5 + 3 + 4);
console.log('PASS');
