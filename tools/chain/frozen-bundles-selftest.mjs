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
import assert from 'node:assert/strict';
import { artifactEntryOf, bindingFieldsOf, bundlesOf, sourceFilesOf, sourceLevelOf }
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

console.log(`\nassertion count: ${n}`);
assert.equal(n, 19);
console.log('PASS');
