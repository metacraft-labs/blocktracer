#!/usr/bin/env node
// Selftest for `lib/release-rederive.mjs`: re-deriving a class from the release that pins it.
//
// THE DIGEST RULE IS CHECKED AGAINST THE RUNTIME'S OWN VECTOR, vendored at
// `tools/chain/fixtures/debug-digest-vector.json` (aztec-avm-runtime
// verification/fixtures/debug-digest-vector.json at 5fca321): every synthetic case's preimage
// and digest must come out exactly. The vector also states the digest of FeeJuice in each real
// release; that arm runs when the release tarball is given (`--release-tarball PATH`, or the
// BT_PROTOCOL_CONTRACTS_53_TGZ variable) and FAILS otherwise (it is never skipped).
//
// STAND-IN RELEASES, AND WHY. A release is fetched from the npm registry, which no test may
// reach. The cases build a tarball here from the vector's synthetic artifact and compute its
// sha512 integrity from its bytes, so the integrity check, the tar reader and the digest run
// over real bytes; the fetch is the injected function `rederiveFromRelease` takes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { deflateRawSync, gzipSync, inflateRawSync } from 'node:zlib';
import { bundleDebugDigestOf, debugDigestOf, filesOfTgz, integrityMatches, rederiveFromRelease }
  from './lib/release-rederive.mjs';

/** The FeeJuice debug digest of @aztec/protocol-contracts@5.3.0-nightly.20260819, by the shared
 * rule over the verified release, written out so a vector edit cannot move it silently. */
const FEEJUICE_53_DIGEST = '9c4f1c54b0c47d7223369d093bd8971107a4947d9e7f0c5b2cb262426eb6ab35';

let n = 0;
const ok = (cond, what) => { assert.ok(cond, what); n += 1; console.log(`  ok      ${what}`); };
const vector = JSON.parse(readFileSync(new URL('./fixtures/debug-digest-vector.json', import.meta.url), 'utf8'));
const integrityOf = (b) => 'sha512-' + createHash('sha512').update(b).digest('base64');

/** A gzipped ustar archive of `entries` ([path, Buffer]); a pax header when `pax` names one. */
function tgz(entries, pax = null) {
  const blocks = [];
  const header = (name, size, type) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0, 'utf8');
    h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(size.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write(type, 156);
    h.write('ustar\0', 257); h.write('00', 263);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return h;
  };
  const pad = (b) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
  for (const [path, body] of entries) {
    if (pax === path) {
      const rec = ` path=${path}\n`;
      const line = Buffer.from(`${rec.length + String(rec.length + 2).length}${rec}`);
      blocks.push(header('PaxHeader', line.length, 'x'), pad(line));
      blocks.push(header('short-name', body.length, '0'), pad(body));
    } else {
      blocks.push(header(path, body.length, '0'), pad(body));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

console.log('the shared digest rule reproduces every case of the runtime\'s vector');
for (const c of vector.cases) {
  const { preimage, digest } = debugDigestOf(c.debugSymbols.public_dispatch, c.fileMap);
  ok(preimage === c.expected.preimage, `${c.name}: the preimage is the vector's`);
  ok(digest === c.expected.debugDigest, `${c.name}: the digest is the vector's`);
}

console.log('integrity is the sha512 of the bytes, nothing else');
{
  const b = Buffer.from('release bytes');
  ok(integrityMatches(b, integrityOf(b)), 'the bytes match their own integrity');
  ok(!integrityMatches(Buffer.from('release bytez'), integrityOf(b)), 'other bytes do not');
  ok(!integrityMatches(b, 'sha256-' + createHash('sha256').update(b).digest('base64')),
     'an integrity of another algorithm is not accepted');
}

console.log('the tar reader');
{
  const files = filesOfTgz(tgz([['package/a.txt', Buffer.from('A')],
                                ['package/artifacts/' + 'x'.repeat(120) + '.json', Buffer.from('L')]],
                               'package/artifacts/' + 'x'.repeat(120) + '.json'));
  ok(files.get('package/a.txt')?.toString() === 'A', 'a plain entry is read');
  ok(files.get('package/artifacts/' + 'x'.repeat(120) + '.json')?.toString() === 'L',
     'a pax header names the entry after it');
  ok(assert.throws(() => filesOfTgz(Buffer.from('not gzip'))) === undefined, 'a non-archive throws');
}

console.log('re-deriving a class from a release');
{
  const c = vector.cases[vector.cases.length - 1];
  const artifact = { name: 'Synthetic', noir_version: '1.0.0', file_map: c.fileMap,
                     functions: [{ name: 'public_dispatch', debug_symbols: c.debugSymbols.public_dispatch }] };
  const bytes = tgz([['package/artifacts/Synthetic.json', Buffer.from(JSON.stringify(artifact))]]);
  const release = { name: '@test/contracts', version: '1.0.0', integrity: integrityOf(bytes) };
  const r = await rederiveFromRelease(release, 'Synthetic', async () => bytes);
  ok(r.ok && r.debugDigest === c.expected.debugDigest, 'the digest is recomputed from the release bytes');
  ok(r.ok && r.language === 'noir', 'a Noir artifact is a Noir bundle');
  const paths = Object.values(c.fileMap).map((f) => f.path).sort();
  ok(r.ok && JSON.stringify(Object.keys(r.files).sort()) === JSON.stringify(paths),
     'every file of the file map, and no other');
  ok(r.ok && Object.entries(r.files).every(([p, s]) =>
       r.fileDigests[p] === createHash('sha256').update(s, 'utf8').digest('hex')),
     'every file\'s digest is the sha256 of its source');
  const tampered = Buffer.from(bytes); tampered[tampered.length - 9] ^= 1;
  const t = await rederiveFromRelease(release, 'Synthetic', async () => tampered);
  ok(!t.ok && /integrity/.test(t.why), 'bytes that do not match the integrity are refused');
  const f = await rederiveFromRelease(release, 'Synthetic', async () => { throw new Error('offline'); });
  ok(!f.ok && /could not be fetched/.test(f.why), 'a fetch that fails is refused, and nothing is trusted instead');
  const m = await rederiveFromRelease(release, 'Missing', async () => bytes);
  ok(!m.ok && /holds no artifacts\/Missing\.json/.test(m.why), 'a contract the release lacks is refused');
  const bad = await rederiveFromRelease(release, '../x', async () => bytes);
  ok(!bad.ok, 'a contract name that is not a name is refused');
}

console.log('a bundle\'s debug digest, recomputed from the debug information it carries');
{
  const c = vector.cases[0];
  const files = Object.fromEntries(Object.values(c.fileMap).map((f) => [f.path, f.source]));
  const bundle = (over = {}) => ({ debugSymbols: c.debugSymbols, fileMap: c.fileMap, files, ...over });
  const good = bundleDebugDigestOf(bundle());
  ok(good.ok && good.debugDigest === c.expected.debugDigest,
     'a bundle carrying the vector\'s debug information recomputes to the vector\'s digest');
  const [p0] = Object.keys(files);
  ok(!bundleDebugDigestOf(bundle({ files: { ...files, [p0]: `${files[p0]}x` } })).ok,
     'a published file that differs from the file map is refused');
  ok(!bundleDebugDigestOf(bundle({ files: { ...files, '/extra.nr': 'x' } })).ok,
     'a published file the file map does not name is refused');
  const fm = structuredClone(c.fileMap);
  const id0 = Object.keys(fm)[0];
  fm[id0].source += 'x';
  const both = bundleDebugDigestOf(bundle({ fileMap: fm,
    files: { ...files, [fm[id0].path]: fm[id0].source } }));
  ok(both.ok && both.debugDigest !== c.expected.debugDigest,
     'a file tampered in both the files and the file map recomputes to another digest');
  ok(!bundleDebugDigestOf(bundle({ debugSymbols: undefined })).ok,
     'a bundle that carries no debug symbols is refused');
}

console.log('debug symbols with other than exactly one debug_infos entry are refused by name');
{
  // The runtime refuses such an artifact as `debug-infos-count`; the digest reads entry 0
  // only, so a second entry would be bytes no digest covers, and none is no debug info.
  const c = vector.cases[0];
  const files = Object.fromEntries(Object.values(c.fileMap).map((f) => [f.path, f.source]));
  const decoded = JSON.parse(inflateRawSync(Buffer.from(c.debugSymbols.public_dispatch, 'base64')).toString('utf8'));
  const withInfos = (infos) => deflateRawSync(Buffer.from(JSON.stringify({ ...decoded, debug_infos: infos }), 'utf8')).toString('base64');
  const two = withInfos([decoded.debug_infos[0], decoded.debug_infos[0]]);
  const none = withInfos([]);
  const throwsCount = (sym) => { try { debugDigestOf(sym, c.fileMap); return false; } catch (e) { return e.message.includes('debug-infos-count'); } };
  ok(throwsCount(two), 'the digest refuses two debug_infos entries, naming debug-infos-count');
  ok(throwsCount(none), 'the digest refuses zero debug_infos entries, naming debug-infos-count');
  const b2 = bundleDebugDigestOf({ debugSymbols: { public_dispatch: two }, fileMap: c.fileMap, files });
  ok(!b2.ok && b2.why.includes('debug-infos-count'), 'a bundle with two debug_infos entries is refused by name');
  const b0 = bundleDebugDigestOf({ debugSymbols: { public_dispatch: none }, fileMap: c.fileMap, files });
  ok(!b0.ok && b0.why.includes('debug-infos-count'), 'a bundle with no debug_infos entry is refused by name');
  const artifact = { name: 'Synthetic', file_map: c.fileMap,
                     functions: [{ name: 'public_dispatch', debug_symbols: two }] };
  const bytes = tgz([['package/artifacts/Synthetic.json', Buffer.from(JSON.stringify(artifact))]]);
  const release = { name: '@example/synthetic', version: '1.0.0', integrity: integrityOf(bytes) };
  const r = await rederiveFromRelease(release, 'Synthetic', async () => bytes);
  ok(!r.ok && r.why.includes('debug-infos-count'), 'a release whose artifact carries two debug_infos entries is refused by name');
}

console.log('the real release, by the vector\'s numbers');
{
  const argi = process.argv.indexOf('--release-tarball');
  const path = argi >= 0 ? process.argv[argi + 1] : process.env.BT_PROTOCOL_CONTRACTS_53_TGZ;
  if (path && existsSync(path)) {
    const release = { name: '@aztec/protocol-contracts', version: '5.3.0-nightly.20260819',
      integrity: 'sha512-K7nhMmz4AmyXVFFV/9J6p0lhXbAX5WZR6N+9raCPYpx8CRdEFwFRxCBLfrcIkWvj0DeMRmVCG3MLsbHm5Ow0vg==' };
    const r = await rederiveFromRelease(release, 'FeeJuice', async () => readFileSync(path));
    const want = vector.realReleases[`${release.name}@${release.version}`].debugDigest;
    ok(want === FEEJUICE_53_DIGEST && r.ok && r.debugDigest === want,
       `FeeJuice in ${release.version} recomputes to the vector's digest, ${FEEJUICE_53_DIGEST}`);
  } else {
    ok(false, '$BT_PROTOCOL_CONTRACTS_53_TGZ is not set or names no file: it names the pinned '
      + 'release tarball, which the flake fetches by a fixed-output derivation and `nix develop` '
      + 'exports; run this selftest inside `nix develop` (it is never skipped)');
  }
}

console.log(`\nassertion count: ${n}`);
const base = vector.cases.length * 2 + 3 + 3 + 8 + 5 + 5;
assert.ok(n === base + 1, `assertion count ${n}`);
console.log('PASS');
