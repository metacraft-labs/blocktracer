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
// THE STAGE SCRIPT'S IDENTITY WRITE. tools/chain/stage-live-data-plane.sh writes the staged
// copy's identity to $GITHUB_ENV, which a deploy job reads line by line. Its arms run the real
// script with two stand-ins on PATH: an `aws` that stages a fixed file per prefix (no test may
// reach a bucket), and, where an arm needs a value no real tree yields, a `node` that prints
// that value in place of tree-identity.mjs. Everything the script does with the value is real.
//
// Node only. Run: `node tools/chain/served-trees-excuse-selftest.mjs` (in `just publish-safety-selftest`).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
// By default it states the trees `live` and `site` below and the generation `site` serves, as
// the lister writes them.
function listing(name, { chain = CHAIN, keys = KEYS, findings, uncovered = [], generation = '2',
  stagedIdentity = real.treeIdentity(live), uploadIdentity = real.treeIdentity(site), drop = [] } = {}) {
  const doc = { chain, generation, stagedIdentity, uploadIdentity, listed: { [TX]: [{ dir: DIR, keys, findings }] }, uncovered };
  for (const f of drop) delete doc[f];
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

console.log('the listing states its trees, and the check recomputes them from the trees it reads');
{
  const e = real.readExcuse(...Object.values(listing('trees', { findings: texts })));
  ok(e.stagedIdentity === real.treeIdentity(live) && e.uploadIdentity === real.treeIdentity(site) && e.generation === '2',
     'the listing\'s sha256 covers the staged identity, the upload identity and the generation it states');
  ok(real.excuseTreeRefusals(e, { site, live }).length === 0, 'CONTROL: the trees the listing states are accepted');
  // A skipped delete, then a NEXT deploy: other trees, whose identities anyone can compute on the spot.
  const live2 = tree('live-next', { [KEYS[0]]: '{"tx":1}', [KEYS[1]]: '{"steps":[]}', [KEYS[2]]: 'CT', 'd/aztec/current.json': '{"generation":"2"}' });
  const site2 = tree('site-next', { 'd/aztec/current.json': '{"generation":"3"}' });
  const next = real.excuseTreeRefusals(e, { site: site2, live: live2 });
  ok(next.length === 2 && next.every((r) => /not the recorded/.test(r)),
     'the same listing on changed trees is REFUSED, however their identities were computed: it serves one deploy');
  const refused = (l) => { try { real.readExcuse(l.path, l.sha256); return ''; } catch (x) { return x.message; } };
  for (const f of ['stagedIdentity', 'uploadIdentity', 'generation']) {
    ok(refused(listing(`no-${f}`, { findings: texts, drop: [f] })) !== '', `a listing that states no ${f} is refused`);
  }
  ok(/stagedIdentity of the form/.test(refused(listing('bad-id', { findings: texts, stagedIdentity: 'sha256:xyz' }))),
     'a listing whose stated identity is malformed is refused');
}

console.log('a key holding a control character has no identity, so no key forges another\'s line');
{
  const shaB = sha('B');
  // One file whose NAME spells two lines, against two files whose lines those are.
  const forged = tree('forged', { [`a\t${shaB}\nb`]: 'C' });
  const honest = tree('honest', { a: 'B', b: 'C' });
  ok((() => { try { real.treeIdentity(forged); return false; } catch (x) { return /control character/.test(x.message); } })(),
     'a tree whose key holds a tab and a newline has no identity');
  ok((() => { try { real.treeIdentity(tree('cr', { 'x\ry': '1' })); return false; } catch { return true; } })()
     && (() => { try { real.treeIdentity(tree('esc', { 'x\u001by': '1' })); return false; } catch { return true; } })()
     && (() => { try { real.treeIdentity(tree('del', { 'x\u007fy': '1' })); return false; } catch { return true; } })(),
     'nor does one whose key holds a carriage return, an escape or a DEL');
  const ctl = listing('ctl-key', { findings: texts, keys: [`${DIR}/a\tb`] });
  ok((() => { try { real.readExcuse(ctl.path, ctl.sha256); return false; } catch (x) { return /not a file under/.test(x.message); } })(),
     'a listing that names a key with a control character is refused');
  globalThis.__forged = { forged, honest };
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
  // The lister's rule is per trace DIRECTORY: one the upload carries is the new generation's own.
  const sameDir = tree('site-same-dir', { 'd/aztec/current.json': '{}', [`${DIR}/other.json`]: '{}' });
  const d = real.applyExcuse(findingsOn, e, { site: sameDir });
  ok(d.excused.length === 0 && d.kept.length === 2,
     'a listed key whose trace directory the upload carries (another file in it) is never excused');
  const lister = readFileSync(join(HERE, 'list-withheld-served-objects.mjs'), 'utf8');
  ok(/if \(uploadCarriesTraceDir\(site, dir\)\) \{ \/\/ the upload's own/.test(lister)
     && /uploadCarriesTraceDir \} from '\.\/check-served-trees\.mjs'/.test(lister),
     'the lister applies the same function, imported from the check');
  const extra = [...findingsOn, F('t/cc/dd/ccdd0000/trace.ct')];
  const x = real.applyExcuse(extra, e, { site });
  ok(x.excused.length === 2 && x.kept.length === 1 && x.kept[0].object.startsWith('t/cc/'),
     'an uncovered finding beside the excused ones still stands');
  const after = real.applyExcuse([], e, { site });
  ok(after.stale.length === 2 && after.excused.length === 0,
     'the same listing after the delete is STALE: a reuse is a finding, not a silent pass');
}

console.log('the stage script writes the identity to GITHUB_ENV only in its one shape');
const fakeBin = join(WORK, 'fake-bin');
mkdirSync(fakeBin, { recursive: true });
writeFileSync(join(fakeBin, 'aws'), `#!/usr/bin/env bash
dest="$4"; prefix="\${3##*/}"
mkdir -p "$dest" && echo x > "$dest/one-\${prefix}.json"
`, { mode: 0o755 });
const nodeBin = join(WORK, 'fake-node-bin');
mkdirSync(nodeBin, { recursive: true });
writeFileSync(join(nodeBin, 'node'), '#!/usr/bin/env bash\nprintf %s "$FAKE_IDENTITY"\n', { mode: 0o755 });
let stageN = 0;
/** Run `script` (the real stage script unless given) and return its exit and GITHUB_ENV's text. */
function stage({ script = join(HERE, 'stage-live-data-plane.sh'), fakeIdentity, dest = join(WORK, `staged-${stageN}`), cwd = WORK,
  bucket = 'live-bucket', endpoint = 'https://r2.invalid' } = {}) {
  const env = join(WORK, `github-env-${stageN++}`);
  writeFileSync(env, '');
  const path = [fakeBin, ...(fakeIdentity === undefined ? [] : [nodeBin]), process.env.PATH].join(':');
  const r = spawnSync('bash', [script, bucket, endpoint, dest], { encoding: 'utf8', cwd,
    env: { ...process.env, PATH: path, AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'secret',
      GITHUB_ENV: env, FAKE_IDENTITY: fakeIdentity ?? '' } });
  return { code: r.status, env: readFileSync(env, 'utf8'), dest, err: r.stderr, out: `${r.stdout}${r.stderr}` };
}
const HEX = 'ab'.repeat(32);
{
  const r = stage();
  ok(r.code === 0 && r.env === `LIVE_ORIGIN=${r.dest}\nLIVE_ORIGIN_IDENTITY=${real.treeIdentity(r.dest)}\n`,
     'CONTROL: a real stage writes LIVE_ORIGIN and the copy\'s own identity, one line each, and nothing else');
  const nl = stage({ fakeIdentity: `sha256:${HEX}\nEVIL=1` });
  ok(nl.code === 1 && nl.env === '' && /not sha256:<64 hex digits>/.test(nl.err),
     'an identity carrying a newline is refused, and nothing is written to GITHUB_ENV');
  for (const [what, v] of [['63 digits', `sha256:${HEX.slice(1)}`], ['65 digits', `sha256:${HEX}a`],
    ['upper case', `sha256:${HEX.toUpperCase()}`], ['no prefix', HEX], ['a trailing space', `sha256:${HEX} `],
    ['empty', '']]) {
    const r2 = stage({ fakeIdentity: v });
    ok(r2.code === 1 && r2.env === '', `an identity of another shape (${what}) is refused, and nothing is written`);
  }
  const good = stage({ fakeIdentity: `sha256:${HEX}` });
  ok(good.code === 0 && good.env.endsWith(`\nLIVE_ORIGIN_IDENTITY=sha256:${HEX}\n`),
     'CONTROL: a value of the one shape is written as given');
  // MUTATION identity-shape-unchecked: a copy of the script, beside a copy of the tool it runs,
  // without the shape check writes the injected line, which the newline arm refuses.
  const src = readFileSync(join(HERE, 'stage-live-data-plane.sh'), 'utf8');
  const site = 'if ! [[ "$identity" =~ $identity_shape ]]; then';
  assert.equal(src.split(site).length - 1, 1, 'mutation identity-shape-unchecked: its site is not exactly once');
  const mdir = join(WORK, 'mutant-stage');
  mkdirSync(mdir, { recursive: true });
  writeFileSync(join(mdir, 'stage-live-data-plane.sh'), src.replace(site, 'if false; then'));
  const m = stage({ script: join(mdir, 'stage-live-data-plane.sh'), fakeIdentity: `sha256:${HEX}\nEVIL=1` });
  ok(m.code === 0 && m.env.split('\n').includes('EVIL=1'),
     'MUTATION identity-shape-unchecked: without the check a newline in the value sets another variable, which the arm refuses');
  // BUCKET and ENDPOINT are held to one shape each, and a refusal never prints the raw value.
  const INJECT = '::error::injected';
  for (const [what, args] of [
    ['a bucket with a newline', { bucket: `live-bucket\n${INJECT}` }],
    ['a bucket with a slash', { bucket: 'live/bucket' }], ['an s3: bucket', { bucket: 's3:live' }],
    ['an upper-case bucket', { bucket: 'Live-bucket' }], ['a two-letter bucket', { bucket: 'ab' }],
    ['a bucket ending in -', { bucket: 'live-' }],
    ['an endpoint with a newline', { endpoint: `https://r2.invalid\n${INJECT}` }],
    ['an http endpoint', { endpoint: 'http://r2.invalid' }], ['an endpoint with a path', { endpoint: 'https://r2.invalid/x' }],
    ['an endpoint with a port', { endpoint: 'https://r2.invalid:443' }], ['an endpoint with credentials', { endpoint: 'https://u:p@r2.invalid' }],
    ['a one-label endpoint', { endpoint: 'https://localhost' }]]) {
    const r = stage(args);
    ok(r.code === 2 && r.env === '' && !r.out.includes(INJECT) && !r.out.includes('live/bucket') && !r.out.includes('r2.invalid/x'),
       `${what} is refused before anything runs, and the refusal does not print it`);
  }
  const cf = stage({ bucket: 'blocktracer-staging', endpoint: 'https://0123abcd.r2.cloudflarestorage.com' });
  ok(cf.code === 0, 'CONTROL: a real bucket name and an R2 account endpoint are accepted');
  {
    const sites = ['if ! [[ "$bucket" =~ $bucket_shape ]]; then', 'if ! [[ "$endpoint" =~ $endpoint_shape ]]; then'];
    for (const x of sites) assert.equal(src.split(x).length - 1, 1, `mutation bucket-endpoint-unchecked: ${x} is not exactly once`);
    const bdir = join(WORK, 'mutant-bucket');
    mkdirSync(bdir, { recursive: true });
    writeFileSync(join(bdir, 'stage-live-data-plane.sh'), sites.reduce((t, x) => t.replace(x, 'if false; then'), src));
    cpSync(join(HERE, 'tree-identity.mjs'), join(bdir, 'tree-identity.mjs'));
    cpSync(join(HERE, 'check-served-trees.mjs'), join(bdir, 'check-served-trees.mjs'));
    const mb = stage({ script: join(bdir, 'stage-live-data-plane.sh'), bucket: `live-bucket\n${INJECT}` });
    ok(mb.out.includes(INJECT),
       'MUTATION bucket-endpoint-unchecked: without the checks the raw value reaches the log, which the arms refuse');
  }
  // DEST is written there too, so it is held to a plain path the same way.
  for (const [what, d, code] of [['a newline', join(WORK, 'x\nEVIL=1'), 2], ['a carriage return', join(WORK, 'x\rEVIL=1'), 2],
    ['a tab', join(WORK, 'x\tEVIL=1'), 2], ['a space', join(WORK, 'a b'), 2], ['an equals sign', join(WORK, 'a=b'), 2],
    ['a dollar sign', join(WORK, 'a$b'), 2], ['a leading dash', '-x', 2], ['a NUL-free control character', join(WORK, 'a\x1bb'), 2]]) {
    const r = stage({ dest: d });
    ok(r.code === code && r.env === '' && !readdirSync(WORK).some((n) => n.includes('EVIL')),
       `a DEST with ${what} is refused before anything is staged, and GITHUB_ENV stays empty`);
  }
  const rel = stage({ dest: 'staged-relative.dir_1/x-y' });
  // The script writes the absolute path it staged into, so the check before the write is on that.
  ok(rel.code === 0 && rel.env.startsWith(`LIVE_ORIGIN=${join(WORK, 'staged-relative.dir_1/x-y')}\n`),
     'CONTROL: a relative plain path is staged, and its absolute path is written');
  // A RELATIVE DEST IS RESOLVED AGAINST THE WORKING DIRECTORY, which is not held to the shape:
  // the resolved path is refused before anything is synced, and no message prints it.
  const INJECTED = '::error::injected';
  const weird = join(WORK, `w ${INJECTED}`);
  mkdirSync(weird, { recursive: true });
  const wr = stage({ dest: 'staged-here', cwd: weird });
  ok(wr.code === 1 && wr.env === '' && !existsSync(join(weird, 'staged-here', 'd', 'one-d.json'))
     && !wr.out.includes(INJECTED) && /DEST resolves to a path that is not plain/.test(wr.err),
     'a relative DEST under a working directory outside the shape is refused once resolved, before any sync, and never printed');
  // MUTATION dest-recheck-late: without the check on the resolved path the sync runs into it
  // (the check before the write still refuses, later, after the bucket was read).
  {
    const site = 'if ! [[ "$dest" =~ $dest_shape ]]; then\n  echo "stage-live-data-plane: DEST resolves';
    assert.equal(src.split(site).length - 1, 1, 'mutation dest-recheck-late: its site is not exactly once');
    const rdir = join(WORK, 'mutant-recheck');
    mkdirSync(rdir, { recursive: true });
    writeFileSync(join(rdir, 'stage-live-data-plane.sh'),
      src.replace(site, 'if false; then\n  echo "stage-live-data-plane: DEST resolves'));
    cpSync(join(HERE, 'tree-identity.mjs'), join(rdir, 'tree-identity.mjs'));
    cpSync(join(HERE, 'check-served-trees.mjs'), join(rdir, 'check-served-trees.mjs'));
    const weird2 = join(WORK, `w2 ${INJECTED}`);
    mkdirSync(weird2, { recursive: true });
    stage({ script: join(rdir, 'stage-live-data-plane.sh'), dest: 'staged-here', cwd: weird2 });
    ok(existsSync(join(weird2, 'staged-here', 'd', 'one-d.json')),
       'MUTATION dest-recheck-late: without the check on the resolved path the sync writes into it, which the arm refuses');
  }
  // MUTATION dest-shape-unchecked: every check taken out, a newline in DEST sets another variable.
  const both = src.split('if ! [[ "$dest" =~ $dest_shape ]]; then').length - 1;
  assert.equal(both, 3, 'mutation dest-shape-unchecked: its three sites are not in the source');
  const ddir = join(WORK, 'mutant-dest');
  mkdirSync(ddir, { recursive: true });
  writeFileSync(join(ddir, 'stage-live-data-plane.sh'), src.replaceAll('if ! [[ "$dest" =~ $dest_shape ]]; then', 'if false; then'));
  cpSync(join(HERE, 'tree-identity.mjs'), join(ddir, 'tree-identity.mjs'));
  cpSync(join(HERE, 'check-served-trees.mjs'), join(ddir, 'check-served-trees.mjs'));
  const md = stage({ script: join(ddir, 'stage-live-data-plane.sh'), dest: join(WORK, 'm\nEVIL=1') });
  ok(md.code === 0 && md.env.split('\n').includes('EVIL=1'),
     'MUTATION dest-shape-unchecked: without the check a newline in DEST sets another variable, which the arms refuse');
  const body = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  ok(!/GITHUB_OUTPUT|GITHUB_PATH|curl|wget/.test(body)
     && (body.match(/>>\s*"\$GITHUB_ENV"/g) ?? []).length === 2 && !/echo[^\n]*>>\s*"\$GITHUB_ENV"/.test(body),
     'the script writes GITHUB_ENV in exactly two places, both through printf, and no GITHUB_OUTPUT, GITHUB_PATH or other network call');
}

console.log('the excuse is for the deploy of the one generation its listing states');
{
  const g = (gen) => (gen === undefined ? '{}' : JSON.stringify({ generation: gen }));
  const at = (name, up, cur) => ({ s: tree(`gen-site-${name}`, up === null ? { 'x.json': '{}' } : { 'd/aztec/current.json': g(up) }),
    l: tree(`gen-live-${name}`, cur === null ? { 'x.json': '{}' } : { 'd/aztec/current.json': g(cur) }) });
  const both = at('both', '3', '2');
  ok(real.servedGenerationOf(both.s, both.l, CHAIN) === '3', 'the generation is the upload\'s, when the upload carries the chain\'s pointer');
  const liveOnly = at('live', null, '2');
  ok(real.servedGenerationOf(liveOnly.s, liveOnly.l, CHAIN) === '2', 'otherwise the live copy\'s: the generation the deploy keeps serving');
  const none = at('none', null, null);
  ok(real.servedGenerationOf(none.s, none.l, CHAIN) === null, 'with neither, there is none (the lister then refuses to write a listing)');
  const odd = at('odd', 3, '');
  ok(real.servedGenerationOf(odd.s, odd.l, CHAIN) === null, 'a generation that is not a non-empty string is none');
  const e = real.readExcuse(...Object.values(listing('gen', { findings: texts })));
  ok(real.excuseGenerationRefusal(e, { [CHAIN]: '2' }) === null, 'CONTROL: the generation the listing states is accepted');
  const other = real.excuseGenerationRefusal(e, { [CHAIN]: '3' });
  ok(/serves generation 3 of aztec, and the excuse listing was made for generation 2/.test(other ?? ''),
     'a deploy of another generation is refused, naming both');
  ok(/serves generation \(none\)/.test(real.excuseGenerationRefusal(e, {}) ?? ''), 'a run that serves no generation of the chain is refused');
  ok(real.excuseGenerationRefusal(e, { other: '2' }) !== null, 'the listing\'s generation of ANOTHER chain does not count');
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
  const m = await mutant('generation-unchecked', '  if (serves === excuse.generation) return null;', '  return null;');
  const e = real.readExcuse(...Object.values(listing('gen-m', { findings: texts })));
  ok(real.excuseGenerationRefusal(e, { [CHAIN]: '3' }) !== null && m.excuseGenerationRefusal(e, { [CHAIN]: '3' }) === null,
     'MUTATION generation-unchecked: a deploy of another generation passes, which the arm refuses');
}
{
  const m = await mutant('identity-from-cli',
    'return identityRefusals({ site, live, stagedIdentity: excuse.stagedIdentity, uploadIdentity: excuse.uploadIdentity });',
    'return identityRefusals({ site, live, stagedIdentity: treeIdentity(live), uploadIdentity: treeIdentity(site) });');
  const e = real.readExcuse(...Object.values(listing('cli-m', { findings: texts })));
  const other = { site: tree('site-cli-m', { 'd/aztec/current.json': '{"generation":"9"}' }), live: tree('live-cli-m', { 'x.json': '{}' }) };
  ok(real.excuseTreeRefusals(e, other).length === 2 && m.excuseTreeRefusals(e, other).length === 0,
     'MUTATION identity-from-cli: identities computed from the trees being judged pass any trees, which the arm refuses');
}
{
  const m = await mutant('control-chars-allowed',
    '      if (CONTROL_CHAR.test(n)) throw new Error(`${JSON.stringify(join(root, r))} holds a control character`);', '');
  const { forged, honest } = globalThis.__forged;
  ok((() => { try { real.treeIdentity(forged); return false; } catch { return true; } })()
     && m.treeIdentity(forged) === m.treeIdentity(honest),
     'MUTATION control-chars-allowed: a key spelling two lines gives another tree\'s identity, which the arm refuses');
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
