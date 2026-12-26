#!/usr/bin/env node
// Selftest for `bind-pinned-records.mjs` (SEC-962).
//
// THE COMMITTED RECORDS ARE THE TOOL'S OUTPUT. The bound class of each capture in `BOUND` is
// unbound in a temporary copy (its `binding`, `pin`, `debugSymbols` and `fileMap` removed and
// its digest set to the one its capture recorded), and the tool is run over the copy against
// the pinned release tarball. Both files must then equal the committed bytes: a committed
// record that the tool would not write, by hand or by an older tool, fails here. A second run
// writes nothing, and `--check` on the committed capture answers 0.
//
// Refusals, each with nothing written: a different expected digest; a bundle whose source
// text differs from the release by one character; a release the source-display list does not
// name; a record carrying a binding refusal; a tarball that is not the pinned one (integrity);
// a snapshot whose provenance is not publishable (the write-time gate every snapshot writer runs).
//
// Mutant: the tool with its expected-digest comparison removed writes the copy under a wrong
// `--expect-digest` (the arm goes red).
//
// The tarball is $BT_PROTOCOL_CONTRACTS_53_TGZ, the flake's fixed-output fetch that
// `nix develop` exports; without it the suite FAILS (it is never skipped). Offline.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
const TOOL = join(HERE, 'bind-pinned-records.mjs');
let n = 0;
const ok = (cond, what, detail = '') => {
  if (!cond && detail) console.log(detail);
  assert.ok(cond, what);
  n += 1;
  console.log(`  ok      ${what}`);
};

/** Each committed bound class: its capture, transaction, address, digest, and the digest the
 *  capture recorded by the earlier rule before it was bound. */
export const BOUND = [
  { capture: 'client/fixtures/chain/aztec-testnet-frames',
    tx: '0x0a807e4e9909fc66ceeb52e4192406077a06ce378ab9e00717555fbd41b50592',
    address: '0x0000000000000000000000000000000000000000000000000000000000000003',
    digest: '9c4f1c54b0c47d7223369d093bd8971107a4947d9e7f0c5b2cb262426eb6ab35',
    recorded: 'f87f9cc0f91809b2a0a607484a65ed5de9aa9ee44d83a1b510eb5a9013228e2a' },
];

const tarball = process.env.BT_PROTOCOL_CONTRACTS_53_TGZ;
ok(Boolean(tarball) && existsSync(tarball),
  '$BT_PROTOCOL_CONTRACTS_53_TGZ names the pinned release tarball (run inside `nix develop`; never skipped)');

const fmt = (text) => (text.startsWith('{\n  ') ? 2 : 1);
const rewrite = (path, edit) => {
  const text = readFileSync(path, 'utf8');
  const v = JSON.parse(text);
  edit(v);
  writeFileSync(path, `${JSON.stringify(v, null, fmt(text))}\n`);
};
const run = (args, tool = TOOL) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', timeout: 300_000 });

const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'bind-pinned-records-'));
try {
  for (const b of BOUND) {
    const committed = join(REPO, b.capture);
    const snap = JSON.parse(readFileSync(join(committed, 'snapshot.json'), 'utf8'));
    const srcRel = snap.transactions.find((t) => t.txHash === b.tx).sourceBundles;
    /** A fresh copy of the capture's two files with the class unbound, as its capture wrote it. */
    const unbound = (name) => {
      const dir = join(work, name);
      cpSync(join(committed, 'snapshot.json'), join(dir, 'snapshot.json'));
      cpSync(join(committed, srcRel), join(dir, srcRel));
      const strip = (rec) => {
        if (rec?.address !== b.address) return;
        for (const k of ['binding', 'pin', 'debugSymbols', 'fileMap']) delete rec[k];
        rec.debugDigest = b.recorded;
      };
      rewrite(join(dir, 'snapshot.json'), (s) => s.transactions.find((t) => t.txHash === b.tx).artifacts.forEach(strip));
      rewrite(join(dir, srcRel), (s) => s.bundles.forEach(strip));
      return dir;
    };
    const args = (dir, digest = b.digest) => ['--capture', dir, '--tx', b.tx, '--address', b.address,
      '--tarball', tarball, '--expect-digest', digest];
    const same = (dir) => ['snapshot.json', srcRel].every((f) =>
      readFileSync(join(dir, f)).equals(readFileSync(join(committed, f))));

    ok(run([...args(committed), '--check']).status === 0, `${b.capture}: --check on the committed capture changes nothing`);

    const d1 = unbound('regen');
    ok(!same(d1), `CONTROL: ${b.capture}'s unbound copy differs from the committed files`);
    const r1 = run(args(d1));
    ok(r1.status === 0 && same(d1), `${b.capture}: the tool over the unbound copy writes the committed bytes, both files`, r1.stderr);
    const r1b = run(args(d1));
    ok(r1b.status === 0 && /0 file\(s\) written/.test(r1b.stderr) && same(d1), `${b.capture}: a second run writes nothing`);

    const before = (dir) => ['snapshot.json', srcRel].map((f) => readFileSync(join(dir, f), 'utf8'));
    const refuses = (name, mutate, argsOf, what, why) => {
      const d = unbound(name);
      if (mutate) mutate(d);
      const pre = before(d);
      const r = run(argsOf(d));
      ok(r.status === 1 && why.test(r.stderr) && JSON.stringify(before(d)) === JSON.stringify(pre),
        `REFUSED, nothing written: ${what}`, r.stderr);
    };
    refuses('wrong-digest', null, (d) => args(d, 'ab'.repeat(32)), 'a different expected digest', /not the expected/);
    refuses('edited-source', (d) => rewrite(join(d, srcRel), (s) => {
      const bb = s.bundles.find((x) => x.address === b.address);
      const f = Object.keys(bb.files)[0];
      bb.files[f] = `${bb.files[f]} `;
    }), (d) => args(d), 'a bundle whose source text differs from the release', /byte for byte/);
    refuses('unlisted-release', (d) => {
      const swap = (rec) => { if (rec?.address === b.address) rec.origin = rec.origin.replace('5.3.0-nightly.20260819', '5.3.0-nightly.20260820'); };
      rewrite(join(d, 'snapshot.json'), (s) => s.transactions.find((t) => t.txHash === b.tx).artifacts.forEach(swap));
    }, (d) => args(d), 'a release the source-display list does not name', /is not a release/);
    refuses('binding-refusal', (d) => rewrite(join(d, srcRel), (s) => {
      s.bundles.find((x) => x.address === b.address).bindingRefusal = 'debug-conflict';
    }), (d) => args(d), 'a record carrying a binding refusal', /binding refusal/);
    refuses('unpublishable-provenance', (d) => rewrite(join(d, 'snapshot.json'), (sn) => {
      sn.provenance.replayNode = 'http://10.0.0.5:8080/rpc';
    }), (d) => args(d), 'a snapshot whose provenance names a node (the §4.9 write-time gate)', /not publishable/);
    refuses('foreign-tarball', (d) => writeFileSync(join(d, 'other.tgz'), Buffer.from('not the release')),
      (d) => [...args(d).slice(0, 7), join(d, 'other.tgz'), '--expect-digest', b.digest],
      'a tarball that does not match the pin\'s integrity', /integrity/);

    // THE ROW'S SOURCES DIGEST: restated from the bytes written when the row states one, and a
    // row whose stated digest is not its file's is refused with nothing written.
    {
      const sha = (t) => createHash('sha256').update(t).digest('hex');
      const statesIt = (d, digest) => rewrite(join(d, 'snapshot.json'), (sn) => {
        sn.transactions.find((t) => t.txHash === b.tx).sourcesSha256 = digest ?? sha(readFileSync(join(d, srcRel)));
      });
      const d = unbound('restate');
      statesIt(d);
      const r = run(args(d));
      const rowNow = JSON.parse(readFileSync(join(d, 'snapshot.json'), 'utf8')).transactions.find((t) => t.txHash === b.tx);
      ok(r.status === 0 && rowNow.sourcesSha256 === sha(readFileSync(join(d, srcRel)))
         && readFileSync(join(d, srcRel)).equals(readFileSync(join(committed, srcRel))),
        `${b.capture}: a row stating sourcesSha256 has it restated from the sources file the tool wrote`, r.stderr);
      refuses('stale-sources-digest', (dd) => statesIt(dd, 'cd'.repeat(32)), (dd) => args(dd),
        'a row whose stated sourcesSha256 is not its sources file\'s', /states sourcesSha256 (cd){32} and /);
    }

    // MUTANT: the expected-digest comparison removed.
    const mutTool = join(HERE, `.bind-pinned-records-mutant-${process.pid}.mjs`);
    const src = readFileSync(TOOL, 'utf8');
    const cut = src.replace('if (r.debugDigest !== expectDigest) {', 'if (false) {')
      .replace('if (!again.ok || again.debugDigest !== expectDigest) {', 'if (!again.ok) {');
    assert.notEqual(cut, src, 'the mutation has a target');
    writeFileSync(mutTool, cut);
    try {
      const d = unbound('mutant');
      const r = run(args(d, 'ab'.repeat(32)), mutTool);
      ok(r.status === 0,
        'MUTANT: without the digest comparison the tool binds the class under a wrong expected digest (the refusal arm goes red)', r.stderr);
    } finally {
      rmSync(mutTool, { force: true });
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(`\nassertion count: ${n}`);
assert.equal(n, 1 + BOUND.length * 11 + 2);   // + the sourcesSha256 restate and its refusal, once
console.log('PASS');
