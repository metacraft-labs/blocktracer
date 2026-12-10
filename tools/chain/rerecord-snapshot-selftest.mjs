// Does the re-record tool decide? One arm per refusal it owes, plus the base
// case so the others are not vacuous.
//
// THE DRIVER IS A STUB, as in `replay-selftest`'s case 12 and 13: the real one
// needs a node, a network and a wasm, and an arm that cannot run is an arm that
// passes for the wrong reason. Each arm writes a `#!/bin/sh` script that plays
// the part of `replay_settled_transaction.mjs` — writing a container, or not —
// and the tool is driven over a synthetic snapshot directory.
//
// THE RUNTIME IS A REAL GIT CHECKOUT, because the tool reads its revision with
// `git rev-parse HEAD` and refuses a runtime it cannot read one from: that
// revision becomes each re-recorded row's `recordedBy`, and every container's
// `/t/**` address derives from it. The refusal arrived two days after this suite
// was written, every arena here passed a plain directory, and the suite failed its
// first assertion and crashed on its fifth with nothing running it to notice
// (#112). The arenas now get a one-commit checkout, and the refusal has an arm of
// its own.
//
// Run it as `node tools/chain/rerecord-snapshot-selftest.mjs` — what
// `just chain-selftest` and CI's `deploy-gates` job do — or through the tool's
// own `--selftest`. Both run the same `selftest()`.

import { mkdtemp, mkdir, writeFile, chmod, readFile, rm } from 'node:fs/promises';
import { mkdirSync, realpathSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, 'rerecord-snapshot.mjs');

// THE COUNT THIS SUITE DECLARES, in the spelling `refusal-selftest.mjs` reads: it
// compares this line against `chain-selftest`'s header and this suite's `ci.yml`
// step. The tally at the end refuses a run that executed any other number, so an
// arm lost to a crash or an early return is a failure rather than a shorter green.
const BASE_ARMS = 31;

// EVERY `GIT_*` VARIABLE IS DROPPED from what the arenas' git and the tool see. A
// suite run from a git hook inherits `GIT_DIR`, which would point the tool's
// `rev-parse` at the ENCLOSING repository — and point `runtimeCheckout`'s
// `update-ref HEAD` at it too, moving that repository's HEAD.
function hermeticEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !k.startsWith('GIT_')));
  return { ...env, ...extra };
}

/** A one-commit git checkout at `dir`, built from plumbing so no user config,
 *  hook or signing key takes part; returns the commit the tool should read. */
function runtimeCheckout(dir) {
  const env = hermeticEnv({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'rerecord-selftest', GIT_AUTHOR_EMAIL: 'rerecord-selftest@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'rerecord-selftest', GIT_COMMITTER_EMAIL: 'rerecord-selftest@example.invalid',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  });
  const git = (args, input) => execFileSync('git', ['-C', dir, ...args],
    { env, input, encoding: 'utf8' }).trim();
  mkdirSync(dir, { recursive: true });
  git(['init', '-q']);
  const tree = git(['mktree'], '');
  const commit = git(['commit-tree', '--no-gpg-sign', '-m', 'stand-in runtime', tree]);
  git(['update-ref', 'HEAD', commit]);
  return commit;
}

const CTFS = Buffer.from([0xc0, 0xde, 0x72, 0xac, 0xe2]);
/** A container whose header says what we want it to say. */
function container(version, { profile = null, size = 4096 } = {}) {
  const b = Buffer.alloc(size, 0x41);
  CTFS.copy(b, 0);
  b[5] = version;
  if (profile !== null) b[16] = profile;
  return b;
}

function run(args, env = {}) {
  return new Promise((res) => {
    execFile(process.execPath, [TOOL, ...args], { env: hermeticEnv(env) },
      (err, stdout, stderr) => res({ code: err?.code ?? 0, stdout, stderr }));
  });
}

/** A snapshot dir with one traced transaction and one untraced one, and a
 *  runtime checkout at `<dir>/runtime`. Returns that checkout's commit. */
async function arena(dir, { version = 3, recording = { bytes: 4096, steps: 7, logEvents: 5 } } = {}) {
  const runtimeCommit = runtimeCheckout(join(dir, 'runtime'));
  await mkdir(join(dir, 'snap', 'ct'), { recursive: true });
  await writeFile(join(dir, 'snap', 'ct', '0xaa.ct'), container(version));
  // ONE SPACE, as the real snapshots are written. `JSON.stringify(_, null, 2)`
  // on the aztec snapshot reformatted all 41,191 lines around three changed
  // numbers, so the indent is part of what this tool must preserve.
  await writeFile(join(dir, 'snap', 'snapshot.json'), `${JSON.stringify({
    format: 'test/v1',
    provenance: { kind: 'live-capture', endpoint: 'http://node.invalid' },
    transactions: [
      // `containerBytes` IS ON THE ROW, not inside `recording`, and it is the
      // field that broke the build: `ingest.nim`'s §5.2 S5-CONTAINER-BYTES
      // asserts it equals the container's size on disk, and the first version
      // of this tool refreshed `recording` and left it at the old figure.
      { txHash: '0xaa', blockNumber: 10, txIndexInBlock: 0, revertCode: 0,
        container: 'ct/0xaa.ct', containerBytes: 4096,
        instructionsExecuted: 1, recording },
      { txHash: '0xbb', blockNumber: 11, txIndexInBlock: 0, revertCode: 0 },
    ],
  }, null, 1)}\n`);
  return runtimeCommit;
}

/**
 * A stub driver. `behaviour` decides what it does with `--ct`:
 *   'write'   write a container of `version`/`profile` and print a JSON report
 *   'nothing' print a report and write no file
 *   'moved'   write, but report a different revertCode than the snapshot's
 */
async function stubDriver(dir, behaviour, { version = 6, profile = 1, size = 2048,
                                            recording = {}, revertCode = 0 } = {}) {
  const stub = join(dir, `stub-${behaviour}`);
  // SHAPED AS THE DRIVER PRINTS IT, not as `decideOutcome` returns it. The two
  // differ — `replayed` is `{ revertCode }` on the wire and a boolean on the
  // decided row — and a stub written to the second shape made every arm here
  // report REFUSED while the container it wrote was perfectly good.
  const payload = JSON.stringify({
    l2BlockNumber: 10, txIndexInBlock: 0, preStateReadAt: 9,
    contractReferenceBlock: 9, rounds: 1, seedSize: 4096, instructionsExecuted: 7,
    published: { revertCode }, replayed: { revertCode },
    verdict: { reproduced: true, matched: 1, mismatched: 0 },
    mismatches: [],
    recording: {
      bytes: size, steps: 7, logEvents: 6,
      // A field the snapshot's recording block does not have and no list in the
      // tool anticipates — long enough that it must print as a SHAPE.
      contractRungs: [{ address: '0xfeed', rung: 3, reason: 'x'.repeat(200) }],
      ...recording,
    },
    roots: {}, rootsAnyAgree: true, skipped: [],
  });
  // OCTAL, NOT `\x`. POSIX `printf` defines `\ddd` and no `\xHH`, and dash — the
  // `/bin/sh` of Debian and Ubuntu, CI's runner included — prints `\xc0` as four
  // literal characters. Under bash the stub worked; under dash its "container" had
  // no magic, ran 51 bytes long and was read as not-a-container.
  const hdr = [...container(version, { profile, size: 17 })].slice(0, 17)
    .map((b) => `\\${b.toString(8).padStart(3, '0')}`).join('');
  const writeIt = behaviour === 'nothing' ? '' :
    // `printf` the 17-byte header then pad with A's to `size`.
    `ct=""\nwhile [ "$#" -gt 0 ]; do\n  [ "$1" = "--ct" ] && ct="$2"\n  shift\ndone\n`
    + `printf '${hdr}' > "$ct"\n`
    + `i=17\nwhile [ "$i" -lt ${size} ]; do printf 'A' >> "$ct"; i=$((i+1)); done\n`;
  await writeFile(stub, `#!/bin/sh\n${writeIt}cat <<'JSON'\n${payload}\nJSON\nexit 0\n`);
  await chmod(stub, 0o755);
  return stub;
}

export async function selftest() {
  const dir = await mkdtemp(join(tmpdir(), 'rerecord-arena-'));
  let pass = 0, fail = 0;
  const ck = (claim, ok) => {
    if (ok) { pass++; console.log(`  [OK]     ${claim}`); }
    else { fail++; console.log(`  [FAILED] ${claim}`); }
  };

  const common = async (d, stub, extra = [], { runtime = join(d, 'runtime'), env = {} } = {}) => run([
    '--dir', join(d, 'snap'), '--runtime', runtime, '--avm', stub, '--ct-writer', stub,
    '--node', stub, '--url', 'http://node.invalid', ...extra,
  ], env);

  // ── base case: it re-records, installs, and says what moved ──────────────
  {
    const d = await mkdtemp(join(tmpdir(), 'rr-base-'));
    const runtimeCommit = await arena(d);
    const stub = await stubDriver(d, 'write');
    const r = await common(d, stub, ['--compact-threshold', '100000']);
    ck('a clean re-record exits 0', r.code === 0);
    // THE BYTES, NOT THE PATH. `arena` writes a 4096-byte version-3 container at
    // this path before the tool runs, so a check that the file EXISTS passed while
    // the tool refused and installed nothing — which is what it did here.
    const installed = await readFile(join(d, 'snap', 'ct', '0xaa.ct'));
    ck('…and installs the new container — the driver\'s 2048 bytes at version 6',
       installed.length === 2048 && installed[5] === 6);
    const snap = JSON.parse(await readFile(join(d, 'snap', 'snapshot.json'), 'utf8'));
    ck('…and the row\'s recording block is the producer\'s new one',
       snap.transactions[0].recording.bytes === 2048);
    ck('…and a provenance entry records that these bytes are not the capture\'s',
       Array.isArray(snap.provenance.rerecordings) && snap.provenance.rerecordings.length === 1);
    ck('…naming the container versions it produced',
       JSON.stringify(snap.provenance.rerecordings?.[0]?.containerVersions) === '{"v6":1}');
    ck('…and the threshold it was asked for',
       snap.provenance.rerecordings?.[0]?.compactThreshold === 100000);
    // THE RECORDER IDENTITY, read from the checkout. Every re-recorded container's
    // `/t/**` address derives from it, so these are the two writes that keep new
    // bytes from being filed under the previous recorder's address.
    ck('…and the runtime that produced them, as the checkout\'s own revision',
       snap.provenance.rerecordings?.[0]?.runtimeCommit === runtimeCommit);
    ck('…and the re-recorded row names that runtime, while the untraced row says nothing',
       snap.transactions[0].recordedBy === runtimeCommit
         && !Object.prototype.hasOwnProperty.call(snap.transactions[1], 'recordedBy'));
    const text = await readFile(join(d, 'snap', 'snapshot.json'), 'utf8');
    ck('the file keeps ITS OWN indentation, so the diff is the change and not a reformat',
       /^\{\n "format"/.test(text));
    ck('the CHANGED recording field is printed by name, not absorbed',
       /recording\.logEvents: 5 -> 6/.test(r.stdout));
    ck('the version move is printed on both sides',
       /was 4096 B, container 3/.test(r.stdout) && /now 2048 B, container 6 profile 1/.test(r.stdout));
    ck('containerBytes — a ROW field, not a recording one — is refreshed',
       snap.transactions[0].containerBytes === 2048);
    ck('…and the row-level move is printed by name',
       /containerBytes: 4096 -> 2048/.test(r.stdout));
    ck('…and so is another row field the driver re-measured',
       snap.transactions[0].instructionsExecuted === 7
         && /instructionsExecuted: 1 -> 7/.test(r.stdout));
    // THE CAPTURE FACTS ARE NOT OVERWRITTEN. `blockNumber` is a fact about the
    // chain; a re-record that rewrote it with this run's circumstances would
    // make the refusal above unreachable.
    ck('a CAPTURE fact is left alone', snap.transactions[0].blockNumber === 10);
    ck('a field the row does NOT have is not invented',
       !Object.prototype.hasOwnProperty.call(snap.transactions[0], 'seedSize'));
    ck('a field NO list anticipated is reported too, by its shape when it is long',
       /recording\.contractRungs: undefined -> \[1 entry, \d+ B\]/.test(r.stdout));
    ck('THE CONTROL: the untraced transaction is not a subject',
       /1 traced transaction\(s\)/.test(r.stdout));
    await rm(d, { recursive: true, force: true });
  }

  // ── a driver that writes nothing installs nothing ────────────────────────
  {
    const d = await mkdtemp(join(tmpdir(), 'rr-none-'));
    await arena(d);
    const stub = await stubDriver(d, 'nothing');
    const r = await common(d, stub);
    ck('a subject that did not re-record exits 1', r.code === 1);
    const snap = JSON.parse(await readFile(join(d, 'snap', 'snapshot.json'), 'utf8'));
    ck('…and NOTHING was written: the snapshot is untouched',
       snap.provenance.rerecordings === undefined && snap.transactions[0].recording.logEvents === 5);
    ck('…and the refusal says why a partial corpus is not an option',
       /half at one container version/.test(r.stderr));
    await rm(d, { recursive: true, force: true });
  }

  // ── a chain fact that moved is a moved SUBJECT, not a format change ──────
  {
    const d = await mkdtemp(join(tmpdir(), 'rr-moved-'));
    await arena(d);
    const stub = await stubDriver(d, 'write', { revertCode: 1 });
    const r = await common(d, stub);
    ck('a replay that disagrees about a chain fact is REFUSED', r.code === 1);
    ck('…and the conflicting field is named with both values',
       /CHAIN FACT MOVED: revertCode snapshot=0 replay=1/.test(r.stdout));
    const snap = JSON.parse(await readFile(join(d, 'snap', 'snapshot.json'), 'utf8'));
    ck('…and nothing was installed', snap.provenance.rerecordings === undefined);
    await rm(d, { recursive: true, force: true });
  }

  // ── --dry-run writes nothing, and says so ────────────────────────────────
  {
    const d = await mkdtemp(join(tmpdir(), 'rr-dry-'));
    await arena(d);
    const stub = await stubDriver(d, 'write');
    const r = await common(d, stub, ['--dry-run']);
    ck('--dry-run exits 0', r.code === 0);
    ck('…and installs nothing', /NOT installed/.test(r.stdout));
    const snap = JSON.parse(await readFile(join(d, 'snap', 'snapshot.json'), 'utf8'));
    ck('…and the snapshot is untouched', snap.provenance.rerecordings === undefined);
    await rm(d, { recursive: true, force: true });
  }

  // ── a runtime whose revision cannot be read is a refusal, not a guess ────
  {
    const d = await mkdtemp(join(tmpdir(), 'rr-norev-'));
    await arena(d);
    const snapBefore = await readFile(join(d, 'snap', 'snapshot.json'), 'utf8');
    const plain = join(d, 'not-a-checkout');
    await mkdir(plain);
    const stub = await stubDriver(d, 'write');
    // The ceiling stops git's upward search at the arena, so a temporary
    // directory that happens to sit inside a checkout cannot lend this runtime
    // that checkout's revision.
    const r = await common(d, stub, [], { runtime: plain, env: { GIT_CEILING_DIRECTORIES: d } });
    ck('a runtime that is not a git checkout is REFUSED, naming the revision it could not read',
       r.code === 2 && /cannot read the runtime's revision/.test(r.stderr));
    const ct = await readFile(join(d, 'snap', 'ct', '0xaa.ct'));
    ck('…and the capture\'s container is still there, byte for byte the arena\'s',
       ct.length === 4096 && ct[5] === 3);
    ck('…and the snapshot is untouched, to the byte',
       await readFile(join(d, 'snap', 'snapshot.json'), 'utf8') === snapBefore);
    await rm(d, { recursive: true, force: true });
  }

  // ── a snapshot with no traced transaction is a refusal, not a no-op ──────
  {
    const d = await mkdtemp(join(tmpdir(), 'rr-empty-'));
    // A readable runtime, so the snapshot is the only thing this arm gets wrong.
    runtimeCheckout(join(d, 'runtime'));
    await mkdir(join(d, 'snap'), { recursive: true });
    await writeFile(join(d, 'snap', 'snapshot.json'), `${JSON.stringify({
      provenance: { endpoint: 'http://node.invalid' },
      transactions: [{ txHash: '0xcc', blockNumber: 1 }],
    })}\n`);
    const stub = await stubDriver(d, 'write');
    const r = await common(d, stub);
    ck('a snapshot naming no container is REFUSED rather than reported clean',
       r.code === 2 && /names no transaction carrying a container/.test(r.stderr));
    await rm(d, { recursive: true, force: true });
  }

  await rm(dir, { recursive: true, force: true });
  const ran = pass + fail;
  if (ran !== BASE_ARMS) {
    fail++;
    console.log(`  [FAILED] ${ran} assertion(s) ran and BASE_ARMS declares ${BASE_ARMS} — `
      + 'an arm was added, removed or skipped; reconcile the declaration with the code');
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} of ${ran} assertion(s) (declared ${BASE_ARMS})`);
  return fail === 0 ? 0 : 1;
}

// `node <this file>` RUNS THE SUITE. Until it did, the file only exported
// `selftest`, so that command defined a function, ran no arm and exited 0 — a
// green with nothing behind it. `rerecord-snapshot.mjs --selftest` imports the
// function, so its `argv[1]` is the tool and nothing runs twice. Both sides go
// through `realpathSync` because the entry module's URL has its symlinks
// resolved and `argv[1]` does not: a checkout reached through a symlink must not
// fall back into that silent exit 0.
const invokedDirectly = (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) process.exit(await selftest());
