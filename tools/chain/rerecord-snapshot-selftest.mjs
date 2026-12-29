// Does the re-record tool decide? One arm per refusal it owes, plus the base
// case so the others are not vacuous.
//
// THE DRIVER IS A STUB, as in `replay-selftest`'s case 12 and 13: the real one
// needs a node, a network and a wasm, and an arm that cannot run is an arm that
// passes for the wrong reason. Each arm writes a `#!/bin/sh` script that plays
// the part of `replay_settled_transaction.mjs` — writing a container, or not —
// and the tool is driven over a synthetic snapshot directory.

import { mkdtemp, mkdir, writeFile, chmod, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { useMetaDatV7Stub } from './lib/meta-dat-v7-stub.mjs';
// The replaying tools this runs as children refuse to start without a meta.dat 7 converter.
useMetaDatV7Stub();

const HERE = dirname(fileURLToPath(import.meta.url));

// THE DECLARED COUNT. Every arm is offline (the driver is a stub), so this is the total, and
// `ci.yml`'s step for `rerecord-snapshot.mjs --selftest` states the same figure
// (`refusal-selftest.mjs` compares the two). A run that executes a different number of
// assertions fails.
const BASE_ARMS = 33;
const TOOL = join(HERE, 'rerecord-snapshot.mjs');

// THE STAND-IN RUNTIME IS SELF-DESCRIBING. Its revision is read from the runtime directory
// itself — its own git HEAD, or a packaged runtime's `.runtime-commit` stamp — so each arena
// carries a stamp. Before it did, the base case passed only when the OS temp directory
// happened to sit inside some git repository, and then it recorded THAT repository's HEAD;
// with TMPDIR=/tmp it failed.
const STAMP = '5eed0000c0ffee00000000000000000000000001';

/** A scratch git repository with one commit, built with no user or system configuration
 *  (no signing, no hooks) and no inherited GIT_* variables. Returns its HEAD. */
function scratchRepo(dir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });
  const git = (...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env });
  git('init', '-q');
  git('-c', 'user.name=selftest', '-c', 'user.email=selftest@invalid',
      'commit', '-q', '--allow-empty', '--no-verify', '-m', 'outer');
  return git('rev-parse', 'HEAD').stdout.trim();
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

// THE LAST CHILD RUN, so a failed expectation can say WHY. An arm that checks a child's exit
// code or output and fails used to print only `[FAILED] <claim>`, and on a runner that is all
// there was to read: the child's own refusal, which names the cause, went nowhere.
let lastChild = null;
let lastChildShown = null;

function run(args, env = {}) {
  return new Promise((res) => {
    execFile(process.execPath, [TOOL, ...args], { env: { ...process.env, ...env } },
      (err, stdout, stderr) => {
        // A child killed by a signal has `err.code === null` and `err.signal` set; it did NOT
        // exit 0. A spawn failure has a string `err.code` (ENOENT, ERR_CHILD_PROCESS_STDIO_MAXBUFFER).
        const r = {
          code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
          signal: err?.signal ?? null,
          error: err && typeof err.code !== 'number' && !err.signal ? String(err.code ?? err.message) : null,
          stdout, stderr,
        };
        lastChild = r;
        res(r);
      });
  });
}

// WHAT A CHILD'S OUTPUT MAY NOT PUT ON THE TERMINAL AS IT IS, by the display rule: C0 and C1
// controls (a newline stays a line break), the bidirectional controls (U+202A-202E,
// U+2066-2069, U+200E/F, U+061C), the zero-width characters (U+200B-200D, U+2060, U+FEFF),
// the line and paragraph separators (U+2028/9) and the TAG block (U+E0000-E007F). Each is
// shown as an escape, so a reader sees that it was there and nothing reorders or hides text.
const UNSAFE_TO_SHOW = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/** The display rule above, checked before any arm runs: one of each class is escaped, and a
 *  printable non-ASCII letter is not. Returns the problems (empty when it holds). Not an arm:
 *  it guards the diagnostics, so the declared count is unchanged. */
export function displayEscapeProblems() {
  const must = [0x00, 0x1b, 0x7f, 0x80, 0x9f, 0x09, 0x0d, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
    0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x061c, 0x200b, 0x200c, 0x200d, 0x2060,
    0xfeff, 0x2028, 0x2029, 0xe0000, 0xe0041, 0xe007f];
  const problems = [];
  for (const cp of must) {
    const out = boundedTail(`a${String.fromCodePoint(cp)}b`, { indent: '' });
    if ([...out].some((c) => c.codePointAt(0) === cp)) {
      problems.push(`U+${cp.toString(16).toUpperCase().padStart(4, '0')} is printed as it is`);
    }
  }
  const letter = String.fromCodePoint(0xe9);
  if (boundedTail(`caf${letter}`, { indent: '' }) !== `caf${letter}`) {
    problems.push('CONTROL: a printable non-ASCII letter (U+00E9) was escaped too');
  }
  return problems;
}

/** `text` made safe to print: what `UNSAFE_TO_SHOW` names escaped (a newline stays a line break),
 *  cut to its last `max` characters and `lines` lines, each indented. */
export function boundedTail(text, { max = 4000, lines = 40, indent = '        ' } = {}) {
  const t = String(text ?? '');
  let tail = t.length > max ? t.slice(-max) : t;
  let ls = tail.split('\n');
  if (ls.length && ls[ls.length - 1] === '') ls.pop();
  const cutLines = ls.length > lines;
  if (cutLines) ls = ls.slice(-lines);
  const esc = (l) => l.replace(UNSAFE_TO_SHOW, (c) => {
    const cp = c.codePointAt(0);
    return cp <= 0xff ? `\\x${cp.toString(16).padStart(2, '0')}`
      : `\\u{${cp.toString(16).padStart(4, '0')}}`;
  });
  const head = t.length > max || cutLines ? `${indent}... (${t.length} chars in all; the last shown)\n` : '';
  return ls.length === 0 ? `${indent}(empty)` : head + ls.map((l) => indent + esc(l)).join('\n');
}

/** What the child run `r` did, for a failed expectation about it. */
export function describeChild(r) {
  if (!r) return '      (no child run precedes this check)';
  const how = r.signal ? `killed by signal ${r.signal}` : r.error ? `did not run: ${r.error}` : `exit code ${r.code}`;
  return `      the child run before this check: ${how}\n`
    + `      its stderr:\n${boundedTail(r.stderr)}\n`
    + `      its stdout (tail):\n${boundedTail(r.stdout, { max: 2000, lines: 20 })}`;
}

/** A snapshot dir with one traced transaction and one untraced one. */
async function arena(dir, { version = 3, recording = { bytes: 4096, steps: 7, logEvents: 5 },
                            stamp = STAMP } = {}) {
  await mkdir(join(dir, 'snap', 'ct'), { recursive: true });
  // `dir` is also the runtime (`--runtime`), so this is the runtime's own revision.
  if (stamp !== null) await writeFile(join(dir, '.runtime-commit'), `${stamp}\n`);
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
  // THE BYTES ARE WRITTEN HERE, BY NODE, and the stub only copies them. The stub used to
  // `printf '\xc0\xde...'` its header, and `\x` is not a POSIX printf escape: bash honours it,
  // dash (the /bin/sh of a Debian or Ubuntu runner) does not, so there the stub wrote other
  // bytes, the tool refused them as no CTFS container, and the base case failed.
  // A file the stub `cat`s holds no escape for any shell to read differently.
  const bytesFile = `${stub}.bytes`;
  if (behaviour !== 'nothing') await writeFile(bytesFile, container(version, { profile, size }));
  const sq = (t) => `'${String(t).replace(/'/g, `'\\''`)}'`;
  const writeIt = behaviour === 'nothing' ? '' :
    `ct=""\nwhile [ "$#" -gt 0 ]; do\n  [ "$1" = "--ct" ] && ct="$2"\n  shift\ndone\n`
    + `cat ${sq(bytesFile)} > "$ct"\n`;
  await writeFile(stub, `#!/bin/sh\n${writeIt}cat <<'JSON'\n${payload}\nJSON\nexit 0\n`);
  await chmod(stub, 0o755);
  return stub;
}

export async function selftest() {
  const shown = displayEscapeProblems();
  if (shown.length) {
    console.error(`rerecord-snapshot-selftest: the child-output display rule does not hold: ${shown.join('; ')}`);
    return 1;
  }
  // EVERY SCRATCH DIRECTORY THIS SUITE MAKES IS REMOVED, by the exact path it was given, in the
  // `finally` below — so an arm that throws leaves nothing in the OS temp directory either. The
  // tool's own staging directory is not one of these: the one path that keeps it (`--dry-run`)
  // is pointed at an arena through TMPDIR, so removing the arena removes it.
  const made = [];
  const scratch = async (prefix) => {
    const d = await mkdtemp(join(tmpdir(), prefix));
    made.push(d);
    return d;
  };
  let pass = 0, fail = 0;
  const ck = (claim, ok) => {
    if (ok) { pass++; console.log(`  [OK]     ${claim}`); }
    else {
      fail++;
      console.log(`  [FAILED] ${claim}`);
      // Once per child run: the following failures about the same run point back to it.
      if (lastChild !== lastChildShown) { console.log(describeChild(lastChild)); lastChildShown = lastChild; }
      else if (lastChild) console.log('      (the same child run as the failure above)');
    }
  };

  const common = async (d, stub, extra = [], env = {}) => run([
    '--dir', join(d, 'snap'), '--runtime', d, '--avm', stub, '--ct-writer', stub,
    '--node', stub, '--url', 'http://127.0.0.1:1', ...extra,
    // The stub driver never asks the node, but every re-record must declare it (§4.9).
    '--trusted-node', 'http://127.0.0.1:1', '--node-trust', 'operator-run',
  ], env);

  try {
    // ── base case: it re-records, installs, and says what moved ──────────────
    {
      const d = await scratch('rr-base-');
      await arena(d);
      const stub = await stubDriver(d, 'write');
      const r = await common(d, stub, ['--compact-threshold', '100000']);
      ck('a clean re-record exits 0', r.code === 0);
      ck('…and installs the new container', existsSync(join(d, 'snap', 'ct', '0xaa.ct')));
      const snap = JSON.parse(await readFile(join(d, 'snap', 'snapshot.json'), 'utf8'));
      ck('…and the row\'s recording block is the producer\'s new one',
         snap.transactions[0].recording.bytes === 2048);
      ck('…and a provenance entry records that these bytes are not the capture\'s',
         Array.isArray(snap.provenance.rerecordings) && snap.provenance.rerecordings.length === 1);
      ck('…naming the container versions it produced',
         JSON.stringify(snap.provenance.rerecordings[0].containerVersions) === '{"v6":1}');
      ck('…and the threshold it was asked for',
         snap.provenance.rerecordings[0].compactThreshold === 100000);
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
      ck('the re-recorded row names the runtime\'s OWN revision, read from its stamp',
         snap.transactions[0].recordedBy === STAMP
           && snap.provenance.rerecordings[0].runtimeCommit === STAMP);
    }

    // ── a runtime INSIDE another repository is not that repository ──────────
    //
    // `git rev-parse HEAD` in a directory that is not a repository walks up and answers, exit 0,
    // with the HEAD of whatever repository encloses it. Here the enclosing one is a scratch
    // repository with a commit of its own, so the wrong answer is a real commit id.
    {
      const outer = await scratch('rr-outer-');
      const outerHead = scratchRepo(outer);
      const d = join(outer, 'runtime');
      await arena(d, { stamp: null });
      const stub = await stubDriver(d, 'write');
      const r = await common(d, stub);
      ck('a runtime with no stamp NESTED inside another repository is REFUSED, naming it',
         r.code === 2 && /sits inside the repository/.test(r.stderr));
      const snap = JSON.parse(await readFile(join(d, 'snap', 'snapshot.json'), 'utf8'));
      ck('…and the enclosing HEAD is reported nowhere, and nothing was installed',
         /^[0-9a-f]{40}$/.test(outerHead) && !(r.stdout + r.stderr).includes(outerHead)
           && snap.provenance.rerecordings === undefined);
      await writeFile(join(d, '.runtime-commit'), `${STAMP}\n`);
      const r2 = await common(d, stub);
      const snap2 = JSON.parse(await readFile(join(d, 'snap', 'snapshot.json'), 'utf8'));
      ck('…and with its stamp the same nested runtime re-records',
         r2.code === 0);
      ck('…under its STAMP, not the enclosing repository\'s HEAD',
         snap2.transactions[0].recordedBy === STAMP && STAMP !== outerHead
           && !r2.stdout.includes(outerHead));
    }

    // ── a driver that writes nothing installs nothing ────────────────────────
    {
      const d = await scratch('rr-none-');
      await arena(d);
      const stub = await stubDriver(d, 'nothing');
      const r = await common(d, stub);
      ck('a subject that did not re-record exits 1', r.code === 1);
      const snap = JSON.parse(await readFile(join(d, 'snap', 'snapshot.json'), 'utf8'));
      ck('…and NOTHING was written: the snapshot is untouched',
         snap.provenance.rerecordings === undefined && snap.transactions[0].recording.logEvents === 5);
      ck('…and the refusal says why a partial corpus is not an option',
         /half at one container version/.test(r.stderr));
    }

    // ── a chain fact that moved is a moved SUBJECT, not a format change ──────
    {
      const d = await scratch('rr-moved-');
      await arena(d);
      const stub = await stubDriver(d, 'write', { revertCode: 1 });
      const r = await common(d, stub);
      ck('a replay that disagrees about a chain fact is REFUSED', r.code === 1);
      ck('…and the conflicting field is named with both values',
         /CHAIN FACT MOVED: revertCode snapshot=0 replay=1/.test(r.stdout));
      const snap = JSON.parse(await readFile(join(d, 'snap', 'snapshot.json'), 'utf8'));
      ck('…and nothing was installed', snap.provenance.rerecordings === undefined);
    }

    // ── --dry-run writes nothing, and says so ────────────────────────────────
    {
      const d = await scratch('rr-dry-');
      await arena(d);
      const stub = await stubDriver(d, 'write');
      // THE DRY RUN KEEPS ITS STAGING DIRECTORY, and says where: that is its contract, since the
      // re-recorded containers are what a reader inspects. So the tool's TMPDIR is this arena.
      const r = await common(d, stub, ['--dry-run'], { TMPDIR: d });
      ck('--dry-run exits 0', r.code === 0);
      ck('…and installs nothing', /NOT installed/.test(r.stdout));
      const staged = /re-recorded into (\S+) and NOT installed/.exec(r.stdout)?.[1];
      ck('…and the staging directory it names holds the re-recorded container, inside its TMPDIR',
         staged !== undefined && dirname(staged) === d && existsSync(join(staged, '0xaa.ct')));
      const snap = JSON.parse(await readFile(join(d, 'snap', 'snapshot.json'), 'utf8'));
      ck('…and the snapshot is untouched', snap.provenance.rerecordings === undefined);
    }

    // ── a snapshot with no traced transaction is a refusal, not a no-op ──────
    {
      const d = await scratch('rr-empty-');
      await mkdir(join(d, 'snap'), { recursive: true });
      await writeFile(join(d, 'snap', 'snapshot.json'), `${JSON.stringify({
        provenance: { endpoint: 'http://node.invalid' },
        transactions: [{ txHash: '0xcc', blockNumber: 1 }],
      })}\n`);
      const stub = await stubDriver(d, 'write');
      const r = await common(d, stub);
      ck('a snapshot naming no container is REFUSED rather than reported clean',
         r.code === 2 && /names no transaction carrying a container/.test(r.stderr));
    }

    {
      // S5-CONTAINER-BYTES, the stronger check: the row names its files' bytes. A re-record
      // installs the container only, so it restates containerSha256 and never sourcesSha256.
      // (Read from the source: this suite runs INSIDE rerecord-snapshot.mjs, which cannot be imported here.)
      const src = await readFile(join(HERE, 'rerecord-snapshot.mjs'), 'utf8');
      const facts = /const CAPTURE_FACTS = new Set\(\[([\s\S]*?)\]\);/.exec(src)?.[1] ?? '';
      const listed = [...facts.replace(/\/\/[^\n]*/g, '').matchAll(/'([A-Za-z0-9]+)'/g)].map((m) => m[1]);
      ck('a re-record restates the digest of the container it installs and keeps the sources file\'s (it installs none)',
         listed.includes('sourcesSha256') && !listed.includes('containerSha256') && listed.includes('container'));
    }

  } finally {
    for (const d of made) await rm(d, { recursive: true, force: true });
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} of ${pass + fail} assertion(s)`);
  if (pass + fail !== BASE_ARMS) {
    console.error(`rerecord-snapshot-selftest: ${pass + fail} assertion(s) ran and ${BASE_ARMS} are declared`);
    return 1;
  }
  return fail === 0 ? 0 : 1;
}
