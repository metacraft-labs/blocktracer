#!/usr/bin/env node
// reverify-selftest.mjs — the daily FULL store-body re-verify, its result record and the read-back
// the site tick stops on (Chain-Data-Ingestion §6.2 ③b), each shown able to fail.
//
// The writer (`site-publish.mjs reverify`, `runReverify`) runs over a real computed delta with a
// STUB verifier (the real verifier's arms are body-recheck-selftest.mjs's, against the pinned
// runtime). The reader (`reverify-report.mjs`) runs as the CLI the tick and a person run, on
// records the writer wrote and on records damaged by hand.
//
// THE MUTATION ARMS ARE REAL SOURCE MUTATIONS (the last test): each copies tools/chain, rewrites
// one needle in the shipped source and runs this suite against the copy, which must go red. A
// needle that is no longer in the source fails its arm.

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync, statSync,
         linkSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { computeDelta, runReverify } from './site-publish.mjs';
import { retainedBodyReader } from './lib/body-recheck.mjs';
import { REVERIFY_FORMAT } from './lib/reverify-record.mjs';
import { STATED_FACTS_FORMAT } from './lib/snapshot-format.mjs';

const here = dirname(fileURLToPath(import.meta.url));
let asserted = 0, failed = 0;
const ck = (label, cond) => {
  asserted++;
  if (cond) console.log(`  ok    ${label}`);
  else { failed++; console.log(`  FAIL  ${label}`); }
};
const bite = (label, cond) => { asserted++; if (cond) console.log(`  bite  ${label}`);
  else { failed++; console.log(`  FAIL  ${label} (the mutation did not bite)`); } };
const test = (name) => console.log(`\n── ${name} ──`);
const IN_MUTANT = process.env.REVERIFY_SELFTEST_MUTANT === '1';

const tmp = mkdtempSync(join(tmpdir(), 'reverify-selftest-'));
const h = (n) => `0x${String(n).padStart(64, '0')}`;
const prov = { kind: 'live-capture', chain: 'aztec-testnet', l1ChainId: '11155111',
               rollupVersion: '679261766', rollupAddress: '0x1f435a7f' };
const block = (n) => ({ number: n, hash: h(1000 + n), archiveRoot: h(2000 + n),
                        parentArchiveRoot: h(2000 + n - 1), transactions: [] });
const traced = (n, tx, extra) => ({ txHash: tx, blockNumber: n, txIndexInBlock: 0,
  revertCode: 0, transactionFee: '0x10', outcome: 'replayed', reason: 'replayed',
  container: `ct/${tx}.ct`, containerBytes: 4, effects: { matched: 3, mismatched: 0 },
  recording: { steps: 9 }, recordedBy: 'abc', ...extra });

const NODE = h(11), S1 = h(12), S2 = h(13);
const follower = {
  format: STATED_FACTS_FORMAT, provenance: prov, captures: [],
  blocks: [10, 11, 12].map(block),
  transactions: [traced(10, NODE, { bodySource: 'node' }), traced(11, S1, { bodySource: 'store' }),
                 traced(12, S2, { bodySource: 'store' })],
};
const mirror = join(tmp, 'mirror');
mkdirSync(join(mirror, 'captures', 'aztec-testnet'), { recursive: true });
for (const tx of [NODE, S1, S2]) {
  writeFileSync(join(mirror, 'captures', 'aztec-testnet', `${tx}.ct`), `CT-${tx}`);
  writeFileSync(join(mirror, 'captures', 'aztec-testnet', `${tx}.json`), '{}');
}
const d = () => computeDelta({ follower, mirrorDir: mirror, instance: 'aztec-testnet' });

// The stub verifier admits exactly GOOD[txHash].
const GOOD = { [S1]: Buffer.from('body-1'), [S2]: Buffer.from('body-2') };
const verify = async (tx, bytes) => {
  if (!GOOD[tx] || Buffer.compare(Buffer.from(bytes), GOOD[tx]) !== 0) {
    throw Object.assign(new Error('refused'), { outcome: 'hash-recomputation-failed' });
  }
};
verify.pin = { repo: 'stub', rev: 'stub-rev', bodyStoreSha256: 'stub-sha' };
const store = (bodies, log) => async (tx) => { log.push(tx); return bodies[tx] ?? null; };
const newDir = (p) => { const x = join(tmp, `${p}-${Math.random().toString(36).slice(2)}`); mkdirSync(x); return x; };
const lastOf = (dir) => JSON.parse(readFileSync(join(dir, 'aztec-testnet', 'last.json'), 'utf8'));
const at = (iso) => () => new Date(iso);
const T0 = '2026-12-22T03:00:00.000Z';

const REPORT = join(here, 'reverify-report.mjs');
const reportAt = (dir, nowIso, ...extra) => spawnSync(process.execPath,
  ['--input-type=module', '-e', `import { report } from ${JSON.stringify(`file://${REPORT}`)};
     process.exit(report(process.argv.slice(1), { now: Date.parse(${JSON.stringify(nowIso)}) }));`,
   '--', '--dir', dir, ...extra], { encoding: 'utf8' });
const reportCli = (dir, ...extra) => spawnSync(process.execPath, [REPORT, '--dir', dir, ...extra], { encoding: 'utf8' });

test('the full run: every store body is re-read, and the record is GREEN only when all verify');
{
  const dir = newDir('rec');
  const fetched = [];
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0),
    load: async () => ({ d: d(), gate: { verify, fetchBody: store(GOOD, fetched) }, historyDirs: ['/x/history/h-1'], redecidedDirs: [] }) });
  ck('CONTROL: all store bodies verify -> exit 0, no refusal, a verifier and the whole range recorded',
     rec.exitCode === 0 && rec.refusalCount === 0 && rec.storeBodyRows === 2 && rec.verifier.rev === 'stub-rev'
     && rec.range?.fromBlock === 10 && rec.range?.toBlock === 12 && rec.sets.history[0] === 'h-1');
  ck('every store-body row with no retained copy is FETCHED (the node row is not)',
     fetched.length === 2 && fetched.includes(S1) && fetched.includes(S2));
  ck('the record names the generation the snapshot derives, and the format',
     /^r[0-9a-f]{12}$/.test(lastOf(dir).generation) && lastOf(dir).format === REVERIFY_FORMAT);
  let r = reportAt(dir, '2026-12-22T04:00:00Z', '--chain', 'aztec-testnet');
  ck('CONTROL: the reporter says GREEN and exits 0 on it', r.status === 0 && /^aztec-testnet GREEN /m.test(r.stdout));
  // A second run re-reads everything again: nothing an earlier run did excuses a row.
  await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at('2026-12-23T03:00:00.000Z'),
    load: async () => ({ d: d(), gate: { verify, fetchBody: store(GOOD, fetched) } }) });
  ck('a second run fetches every body again (no earlier run excuses a row)', fetched.length === 4);
  ck('each run leaves a dated copy, and no temporary file',
     readdirSync(join(dir, 'aztec-testnet', 'runs')).filter((f) => f.endsWith('.json')).length === 2
     && !readdirSync(join(dir, 'aztec-testnet')).some((f) => f.endsWith('.tmp'))
     && !readdirSync(join(dir, 'aztec-testnet', 'runs')).some((f) => f.endsWith('.tmp')));
  // Retained bytes are used when held, and a retained copy that fails is a refusal.
  const bodies = newDir('bodies');
  writeFileSync(join(bodies, `${S1}.bin`), GOOD[S2]);
  const f2 = [];
  const bad = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: async () => ({ d: d(), gate: { verify, readRetained: retainedBodyReader([bodies]), fetchBody: store(GOOD, f2) } }) });
  ck('a retained body that does not verify is a refusal, not rescued by a fetch',
     bad.exitCode === 65 && bad.refusalCount === 1 && bad.refusals[0].txHash === S1 && !f2.includes(S1));
}

test('a refusal is recorded by name, and the reporter flags it (INCIDENT, exit 1)');
{
  const dir = newDir('rec');
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0),
    load: async () => ({ d: d(), gate: { verify, fetchBody: store({ [S1]: GOOD[S1], [S2]: GOOD[S1] }, []) } }) });
  ck('a body that does not verify: exit 65, refusalCount 1, the row named with block and reason',
     rec.exitCode === 65 && rec.refusalCount === 1 && rec.refusals[0].txHash === S2
     && rec.refusals[0].blockNumber === 12 && rec.refusals[0].why === 'hash-recomputation-failed');
  const r = reportAt(dir, '2026-12-22T04:00:00Z', '--chain', 'aztec-testnet');
  ck('the reporter: INCIDENT REFUSED, the row listed, exit 1',
     r.status === 1 && /^aztec-testnet INCIDENT REFUSED,FAILED /m.test(r.stdout) && r.stdout.includes(`refused ${S2} block 12`));
  const gone = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: async () => ({ d: d(), gate: { verify, fetchBody: store({ [S1]: GOOD[S1] }, []) } }) });
  ck('a body the store no longer serves is a refusal (body unavailable)',
     gone.exitCode === 65 && gone.refusals[0].txHash === S2 && gone.refusals[0].why === 'body unavailable');
}

test('a run that fails is recorded (non-zero exit), and the reporter flags it');
{
  const dir = newDir('rec');
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0),
    load: async () => { throw Object.assign(new TypeError('boom'), {}); } });
  ck('a crash in the run still writes a record: exit 1, the error named, nothing verified',
     rec.exitCode === 1 && rec.error === 'TypeError' && lastOf(dir).exitCode === 1);
  const r = reportAt(dir, '2026-12-22T04:00:00Z', '--chain', 'aztec-testnet');
  ck('the reporter: INCIDENT FAILED, exit 1', r.status === 1 && /INCIDENT FAILED /.test(r.stdout) && !/REFUSED/.test(r.stdout));
  const nov = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: async () => ({ d: d(), gate: { verify: null } }) });
  ck('no verifier is a failed run (exit 2), never a green one', nov.exitCode === 2 && nov.refusalCount === 0);
}

test('the reporter fails on a MISSED run, and on a missing or unparseable record — not only a stale one');
{
  const dir = newDir('rec');
  await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0),
    load: async () => ({ d: d(), gate: { verify, fetchBody: store(GOOD, []) } }) });
  let r = reportAt(dir, '2026-12-23T04:59:00Z', '--chain', 'aztec-testnet');
  ck('CONTROL: 25 h 59 min after the run it is still GREEN', r.status === 0);
  r = reportAt(dir, '2026-12-23T05:01:00Z', '--chain', 'aztec-testnet');
  ck('26 h after the run: INCIDENT MISSED, exit 1', r.status === 1 && /INCIDENT MISSED /.test(r.stdout));
  r = reportAt(dir, '2026-12-22T01:00:00Z', '--chain', 'aztec-testnet');
  ck('a record dated in the future: INCIDENT FUTURE, exit 1', r.status === 1 && /INCIDENT FUTURE/.test(r.stdout));
  r = reportAt(dir, '2026-12-22T04:00:00Z', '--chain', 'aztec-testnet', '--chain', 'aztec-mainnet');
  ck('a chain with no record at all: INCIDENT MISSING, exit 1 (the other chain still GREEN)',
     r.status === 1 && /^aztec-mainnet INCIDENT MISSING/m.test(r.stdout) && /^aztec-testnet GREEN/m.test(r.stdout));
  r = reportCli(newDir('empty'), '--chain', 'aztec-testnet');
  ck('the CLI on an empty directory: MISSING, exit 1', r.status === 1 && /INCIDENT MISSING/.test(r.stdout));
  const last = join(dir, 'aztec-testnet', 'last.json');
  const good = readFileSync(last, 'utf8');
  writeFileSync(last, good.slice(0, Math.floor(good.length / 2)));
  r = reportAt(dir, '2026-12-22T04:00:00Z', '--chain', 'aztec-testnet');
  ck('a truncated (half-written) record: INCIDENT UNREADABLE, exit 1', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  writeFileSync(last, '');
  r = reportAt(dir, '2026-12-22T04:00:00Z', '--chain', 'aztec-testnet');
  ck('an empty record: INCIDENT UNREADABLE, exit 1', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  const j = JSON.parse(good);
  writeFileSync(last, JSON.stringify({ ...j, chain: 'aztec-mainnet' }));
  r = reportAt(dir, '2026-12-22T04:00:00Z', '--chain', 'aztec-testnet');
  ck('a record for another chain: INCIDENT MALFORMED, exit 1', r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout));
  writeFileSync(last, JSON.stringify({ ...j, refusalCount: 3 }));
  r = reportAt(dir, '2026-12-22T04:00:00Z', '--chain', 'aztec-testnet');
  ck('exit 0 claimed with refusals: INCIDENT MALFORMED, exit 1', r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout));
  writeFileSync(last, JSON.stringify({ ...j, exitCode: 0, verifier: null }));
  r = reportAt(dir, '2026-12-22T04:00:00Z', '--chain', 'aztec-testnet');
  ck('exit 0 claimed with no verifier: INCIDENT MALFORMED, exit 1', r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout));
  rmSync(last);
  writeFileSync(join(tmp, 'elsewhere.json'), good);
  symlinkSync(join(tmp, 'elsewhere.json'), last);
  r = reportAt(dir, '2026-12-22T04:00:00Z', '--chain', 'aztec-testnet');
  ck('a symlinked record is not followed: INCIDENT UNREADABLE, exit 1', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  r = reportCli(dir, '--chain', 'aztec-testnet', '--max-age-hours', '48');
  ck('--max-age-hours above 26 is refused (exit 2): the tick cannot widen the window', r.status === 2);
  r = reportCli(dir);
  ck('no --chain is refused (exit 2), never an empty GREEN', r.status === 2);
}

test('the record is written atomically, mode 0644 whatever the umask');
{
  const dir = newDir('rec');
  const run = (iso) => runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(iso),
    load: async () => ({ d: d(), gate: { verify, fetchBody: store(GOOD, []) } }) });
  const old = process.umask(0o077);
  try { await run(T0); } finally { process.umask(old); }
  const last = join(dir, 'aztec-testnet', 'last.json');
  ck('last.json is mode 0644 under umask 077 (the reader is another account)', (statSync(last).mode & 0o777) === 0o644);
  // A hard link to the old record keeps the OLD bytes only if the new record REPLACED the name
  // (rename); an in-place write would change the linked inode too.
  const probe = join(tmp, 'probe-link.json');
  linkSync(last, probe);
  await run('2026-12-22T09:00:00.000Z');
  ck('a new record replaces last.json by rename: the old inode is untouched',
     JSON.parse(readFileSync(probe, 'utf8')).endedAt === T0 && lastOf(dir).endedAt === '2026-12-22T09:00:00.000Z');
}

test('the CLI: a full run refuses --base, and records the refusal');
{
  const snapDir = join(tmp, 'cli-follower');
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(join(snapDir, 'snapshot.json'), JSON.stringify(follower));
  const cli = (...args) => spawnSync(process.execPath, [join(here, 'site-publish.mjs'), 'reverify', ...args], { encoding: 'utf8' });
  const inputs = ['--snapshot', snapDir, '--mirror', mirror, '--instance', 'aztec-testnet'];
  let dir = newDir('rec');
  let c = cli('--chain', 'aztec-testnet', '--record', dir, ...inputs, '--base', join(tmp, 'm.json'));
  ck('--base is refused (exit 2) and the refusal is RECORDED as a failed run',
     c.status === 2 && c.stderr.includes('--base is not accepted') && lastOf(dir).exitCode === 2);
  dir = newDir('rec');
  c = cli('--chain', 'aztec-testnet', '--record', dir, ...inputs);
  ck('with no --runtime the run fails (exit 2) and is recorded, never green',
     c.status === 2 && lastOf(dir).exitCode === 2 && reportCli(dir, '--chain', 'aztec-testnet').status === 1);
  dir = newDir('rec');
  c = cli('--chain', 'aztec-testnet', '--record', dir, '--refused-input', 'unsafe input path');
  ck('--refused-input (the unit script stopped before the run) is RECORDED as a failed run (exit 66)',
     c.status === 66 && lastOf(dir).exitCode === 66 && reportCli(dir, '--chain', 'aztec-testnet').status === 1);
  dir = newDir('rec');
  c = cli('--chain', '../x', '--record', dir, ...inputs);
  ck('a chain name that is not [a-z0-9-] is refused (exit 2) and nothing is written', c.status === 2 && !existsSync(join(dir, '..', 'x')));
}

const MUTANTS = [
  ['the reporter ignores a refusal (a stale-only check)',
   'lib/reverify-record.mjs', "  if (r.refusalCount > 0) flag('REFUSED',", "  if (false) flag('REFUSED',"],
  ['the reporter ignores a non-zero exit (a stale-only check)',
   'lib/reverify-record.mjs', "  if (r.exitCode !== 0) flag('FAILED',", "  if (false) flag('FAILED',"],
  ['the reporter never flags a MISSED run',
   'lib/reverify-record.mjs', '  else if (now - ended > maxAgeHours * 3600 * 1000)', '  else if (false)'],
  ['the reporter takes a missing record as green',
   'lib/reverify-record.mjs', "    flag(e.code === 'ENOENT' ? 'MISSING' : 'UNREADABLE', `${f}: ${e.code ?? e.name}`);\n    return out;",
   "    out.green = true;\n    return out;"],
  ['the reporter takes an unparseable record as green',
   'lib/reverify-record.mjs', "catch (e) { flag('UNREADABLE', `${f}: ${e.name}`); return out; }",
   'catch (e) { out.green = true; return out; }'],
  ['the reporter follows a symlinked record',
   'lib/reverify-record.mjs', "  if (!st.isFile()) { flag('UNREADABLE', `${f} is not a regular file`); return out; }\n", ''],
  ['a refused run exits 0',
   'site-publish.mjs', '    rec.exitCode = failures.length ? 65 : 0;', '    rec.exitCode = 0;'],
  ['the full run honours --base',
   'site-publish.mjs', "      for (const f of ['--base', '--recheck', '--out']) {", "      for (const f of ['--recheck', '--out']) {"],
  ['the record is written in place, not by rename',
   'lib/reverify-record.mjs', '  renameSync(tmp, join(dir, name));\n',
   "  writeSync(openSync(join(dir, name), 'w'), readFileSync(tmp)); renameSync(tmp, `${tmp}.gone`);\n"],
  ['the record keeps the unit\'s umask',
   'lib/reverify-record.mjs', '  chmodSync(tmp, 0o644);', '  void chmodSync;'],
];
if (!IN_MUTANT) {
  test('falsifying mutations: each rewrite of the shipped source reddens this suite');
  for (const [label, file, needle, repl] of MUTANTS) {
    const root = mkdtempSync(join(tmpdir(), 'reverify-mutant-'));
    const chainCopy = join(root, 'tools', 'chain');
    cpSync(here, chainCopy, { recursive: true });
    const f = join(chainCopy, file);
    const src = readFileSync(f, 'utf8');
    const hits = src.split(needle).length - 1;
    if (hits !== 1) {
      bite(`${label} — NEEDLE FOUND ${hits} TIMES in ${file}; the arm is not testing anything`, false);
      rmSync(root, { recursive: true, force: true });
      continue;
    }
    writeFileSync(f, src.replace(needle, repl));
    const r = spawnSync(process.execPath, [join(chainCopy, 'reverify-selftest.mjs')],
      { encoding: 'utf8', env: { ...process.env, REVERIFY_SELFTEST_MUTANT: '1' } });
    const reds = (r.stdout.match(/^ {2}FAIL /gm) ?? []).length;
    bite(`${label} (${reds} arm(s) red)`, r.status !== 0 && reds > 0);
    rmSync(root, { recursive: true, force: true });
  }
}

rmSync(tmp, { recursive: true, force: true });
const BASE_ARMS = 42;
const EXPECTED = BASE_ARMS - (IN_MUTANT ? MUTANTS.length : 0);
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
  process.exit(1);
}
if (failed) { console.error(`\nFAIL — ${failed} problem(s)`); process.exit(1); }
console.log('OK');
