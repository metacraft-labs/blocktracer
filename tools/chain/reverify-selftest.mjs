#!/usr/bin/env node
// reverify-selftest.mjs — the daily FULL store-body re-verify, its result record and the read-back
// the site tick stops on (Chain-Data-Ingestion §6.2 ③b), each shown able to fail.
//
// The writer (`site-publish.mjs reverify`, `runReverify`, `reverifyLoader`) runs over real computed
// deltas — one over a REAL sealed history read by the real loader — with a STUB verifier (the real
// verifier's arms are body-recheck-selftest.mjs's, against the pinned runtime). The reader
// (`reverify-report.mjs`) runs as the CLI the tick and a person run, on records the writer wrote
// and on records and paths damaged by hand.
//
// THE MUTATION ARMS ARE REAL SOURCE MUTATIONS (the last test): each copies tools/chain, rewrites
// one needle in the shipped source and runs this suite against the copy, which must go red. A
// needle that is no longer in the source fails its arm. One arm (a full run that passes the
// caller's `previous` through) can only bite where the shared verifier HAS an incremental skip
// path (the tick's SEC-930 rule); on a base without one it is not run, and the suite says so.

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync, statSync,
         linkSync, readdirSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { computeDelta, runReverify, reverifyLoader } from './site-publish.mjs';
import * as bodyRecheck from './lib/body-recheck.mjs';
import { REVERIFY_FORMAT, RecordPathRefused, writeReverifyRecord } from './lib/reverify-record.mjs';
import { STATED_FACTS_FORMAT } from './lib/snapshot-format.mjs';
import { sealRedecidedSet, REDECIDED_FORMAT } from './lib/redecided-set.mjs';
import { userInfo } from 'node:os';

const { retainedBodyReader, verifyStoreBodies } = bodyRecheck;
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
// The tick's incremental skip (SEC-930) lives in the shared verifier where it has landed.
const HAS_SKIP = typeof bodyRecheck.previousVerified === 'function';
const ESC = String.fromCharCode(27);

const tmp = mkdtempSync(join(tmpdir(), 'reverify-selftest-'));
chmodSync(tmp, 0o755);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const h = (n) => `0x${String(n).padStart(64, '0')}`;
const prov = { kind: 'live-capture', chain: 'aztec-testnet', l1ChainId: '11155111',
               rollupVersion: '679261766', rollupAddress: '0x1f435a7f' };
const block = (n) => ({ number: n, hash: h(1000 + n), archiveRoot: h(2000 + n),
                        parentArchiveRoot: h(2000 + n - 1), transactions: [] });
const traced = (n, tx, extra) => ({ txHash: tx, blockNumber: n, txIndexInBlock: 0,
  revertCode: 0, transactionFee: '0x10', outcome: 'replayed', reason: 'replayed',
  container: `ct/${tx}.ct`, containerBytes: 4, effects: { matched: 3, mismatched: 0 },
  recording: { steps: 9 }, recordedBy: 'abc', ...extra });

const NODE = h(11), S1 = h(12), S2 = h(13), H1 = h(9), RR = h(17);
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
const GOOD = { [S1]: Buffer.from('body-1'), [S2]: Buffer.from('body-2'), [H1]: Buffer.from('body-h'), [RR]: Buffer.from('body-rr') };
const verify = async (tx, bytes) => {
  if (!GOOD[tx] || Buffer.compare(Buffer.from(bytes), GOOD[tx]) !== 0) {
    throw Object.assign(new Error('refused'), { outcome: 'hash-recomputation-failed' });
  }
};
verify.pin = { repo: 'stub', rev: 'stub-rev', bodyStoreSha256: 'stub-sha' };
const store = (bodies, log) => async (tx) => { log.push(tx); return bodies[tx] ?? null; };
const newDir = (p) => { const x = join(tmp, `${p}-${Math.random().toString(36).slice(2)}`); mkdirSync(x); chmodSync(x, 0o755); return x; };
const lastOf = (dir) => JSON.parse(readFileSync(join(dir, 'aztec-testnet', 'last.json'), 'utf8'));
const at = (iso) => () => new Date(iso);
const T0 = '2026-12-22T03:00:00.000Z';
const NOW = '2026-12-22T04:00:00Z';
// A follower-only load (start block 10, no sets).
const ld = (gate) => async () => ({ d: d(), gate, fromBlock: 10 });

const REPORT = join(here, 'reverify-report.mjs');
const reportAt = (dir, nowIso, ...extra) => spawnSync(process.execPath,
  ['--input-type=module', '-e', `import { report } from ${JSON.stringify(`file://${REPORT}`)};
     process.exit(report(process.argv.slice(1), { now: Date.parse(${JSON.stringify(nowIso)}) }));`,
   '--', '--dir', dir, ...extra], { encoding: 'utf8' });
const reportCli = (dir, ...extra) => spawnSync(process.execPath, [REPORT, '--dir', dir, ...extra], { encoding: 'utf8' });
const T = ['--chain', 'aztec-testnet'];

test('the full run: every store body is re-read, and the record is GREEN only when all verify');
{
  const dir = newDir('rec');
  const fetched = [];
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0),
    load: async () => ({ d: d(), gate: { verify, fetchBody: store(GOOD, fetched) }, historyDirs: ['/x/history/h-1'], redecidedDirs: [], fromBlock: 10 }) });
  ck('CONTROL: all store bodies verify -> exit 0, no refusal, a verifier, the start block and the whole range recorded',
     rec.exitCode === 0 && rec.refusalCount === 0 && rec.storeBodyRows === 2 && rec.verifier.rev === 'stub-rev'
     && rec.fromBlock === 10 && rec.range?.fromBlock === 10 && rec.range?.toBlock === 12 && rec.sets.history[0] === 'h-1');
  ck('every store-body row with no retained copy is FETCHED (the node row is not)',
     fetched.length === 2 && fetched.includes(S1) && fetched.includes(S2));
  ck('the record names the generation the snapshot derives, and the format',
     /^r[0-9a-f]{12}$/.test(lastOf(dir).generation) && lastOf(dir).format === REVERIFY_FORMAT);
  let r = reportAt(dir, NOW, ...T);
  ck('CONTROL: the reporter says GREEN and exits 0 on it', r.status === 0 && /^aztec-testnet GREEN /m.test(r.stdout));
  await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at('2026-12-23T03:00:00.000Z'),
    load: ld({ verify, fetchBody: store(GOOD, fetched) }) });
  ck('a second run fetches every body again (no earlier run excuses a row)', fetched.length === 4);
  ck('each run leaves a dated copy, and no temporary file',
     readdirSync(join(dir, 'aztec-testnet', 'runs')).filter((f) => f.endsWith('.json')).length === 2
     && !readdirSync(join(dir, 'aztec-testnet')).some((f) => f.endsWith('.tmp'))
     && !readdirSync(join(dir, 'aztec-testnet', 'runs')).some((f) => f.endsWith('.tmp')));
  const bodies = newDir('bodies');
  writeFileSync(join(bodies, `${S1}.bin`), GOOD[S2]);
  const f2 = [];
  const bad = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: ld({ verify, readRetained: retainedBodyReader([bodies]), fetchBody: store(GOOD, f2) }) });
  ck('C1: a retained copy that differs from the store is a refusal (retained-copy-differs), and the store IS fetched',
     bad.exitCode === 65 && bad.refusalCount === 1 && bad.refusals[0].txHash === S1 && bad.refusals[0].why === 'retained-copy-differs' && f2.includes(S1));
  const same = newDir('bodies');
  writeFileSync(join(same, `${S1}.bin`), GOOD[S1]);
  const f3 = [];
  const ok = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: ld({ verify, readRetained: retainedBodyReader([same]), fetchBody: store(GOOD, f3) }) });
  ck('C1: a retained copy EQUAL to the store passes, and the store is still fetched (the copy never stands in)',
     ok.exitCode === 0 && f3.includes(S1) && f3.includes(S2));
  const gone2 = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: ld({ verify, readRetained: retainedBodyReader([same]), fetchBody: store({ [S2]: GOOD[S2] }, []) }) });
  ck('C1: a body the store does not serve is a refusal even with a good retained copy',
     gone2.exitCode === 65 && gone2.refusals[0].txHash === S1 && gone2.refusals[0].why === 'body unavailable');
}

test('a refusal is recorded by name, and the reporter flags it (INCIDENT, exit 1)');
{
  const dir = newDir('rec');
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0),
    load: ld({ verify, fetchBody: store({ [S1]: GOOD[S1], [S2]: GOOD[S1] }, []) }) });
  ck('a body that does not verify: exit 65, refusalCount 1, the row named with block and reason',
     rec.exitCode === 65 && rec.refusalCount === 1 && rec.refusals[0].txHash === S2
     && rec.refusals[0].blockNumber === 12 && rec.refusals[0].why === 'hash-recomputation-failed');
  const r = reportAt(dir, NOW, ...T);
  ck('the reporter: INCIDENT REFUSED, the row listed, exit 1',
     r.status === 1 && /^aztec-testnet INCIDENT REFUSED,FAILED /m.test(r.stdout) && r.stdout.includes(`refused ${S2} block 12`));
  const gone = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: ld({ verify, fetchBody: store({ [S1]: GOOD[S1] }, []) }) });
  ck('a body the store no longer serves is a refusal (body unavailable)',
     gone.exitCode === 65 && gone.refusals[0].txHash === S2 && gone.refusals[0].why === 'body unavailable');
}

test('a run that fails is recorded (non-zero exit), and the reporter flags it');
{
  const dir = newDir('rec');
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0),
    load: async () => { throw new TypeError('boom'); } });
  ck('a crash in the run still writes a record: exit 1, the error named, nothing verified',
     rec.exitCode === 1 && rec.error === 'TypeError' && lastOf(dir).exitCode === 1);
  const r = reportAt(dir, NOW, ...T);
  ck('the reporter: INCIDENT FAILED, exit 1', r.status === 1 && /INCIDENT FAILED /.test(r.stdout) && !/REFUSED/.test(r.stdout));
  const nov = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0), load: ld({ verify: null }) });
  ck('no verifier is a failed run (exit 2), never a green one', nov.exitCode === 2 && nov.refusalCount === 0);
}

test('the reporter fails on a MISSED run, and on a missing or unparseable record — not only a stale one');
{
  const dir = newDir('rec');
  await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0), load: ld({ verify, fetchBody: store(GOOD, []) }) });
  let r = reportAt(dir, '2026-12-23T04:59:00Z', ...T);
  ck('CONTROL: 25 h 59 min after the run it is still GREEN', r.status === 0);
  r = reportAt(dir, '2026-12-23T05:01:00Z', ...T);
  ck('26 h after the run: INCIDENT MISSED, exit 1', r.status === 1 && /INCIDENT MISSED /.test(r.stdout));
  r = reportAt(dir, '2026-12-22T01:00:00Z', ...T);
  ck('a record dated in the future: INCIDENT FUTURE, exit 1', r.status === 1 && /INCIDENT FUTURE/.test(r.stdout));
  r = reportAt(dir, NOW, ...T, '--chain', 'aztec-mainnet');
  ck('a chain with no record at all: INCIDENT MISSING, exit 1 (the other chain still GREEN)',
     r.status === 1 && /^aztec-mainnet INCIDENT MISSING/m.test(r.stdout) && /^aztec-testnet GREEN/m.test(r.stdout));
  r = reportCli(newDir('empty'), ...T);
  ck('the CLI on an empty directory: MISSING, exit 1', r.status === 1 && /INCIDENT MISSING/.test(r.stdout));
  const last = join(dir, 'aztec-testnet', 'last.json');
  const good = readFileSync(last, 'utf8');
  writeFileSync(last, good.slice(0, Math.floor(good.length / 2)));
  r = reportAt(dir, NOW, ...T);
  ck('a truncated (half-written) record: INCIDENT UNREADABLE, exit 1', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  writeFileSync(last, '');
  r = reportAt(dir, NOW, ...T);
  ck('an empty record: INCIDENT UNREADABLE, exit 1', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  const j = JSON.parse(good);
  writeFileSync(last, JSON.stringify({ ...j, chain: 'aztec-mainnet' }));
  r = reportAt(dir, NOW, ...T);
  ck('a record for another chain: INCIDENT MALFORMED, exit 1', r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout));
  writeFileSync(last, JSON.stringify({ ...j, refusalCount: 3 }));
  r = reportAt(dir, NOW, ...T);
  ck('exit 0 claimed with refusals: INCIDENT MALFORMED, exit 1', r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout));
  writeFileSync(last, JSON.stringify({ ...j, exitCode: 0, verifier: null }));
  r = reportAt(dir, NOW, ...T);
  ck('exit 0 claimed with no verifier: INCIDENT MALFORMED, exit 1', r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout));
  writeFileSync(last, JSON.stringify({ ...j, storeBodyRows: 0 }));
  r = reportAt(dir, NOW, ...T);
  ck('a GREEN-looking record that checked 0 store-body rows: INCIDENT EMPTY, exit 1', r.status === 1 && /INCIDENT EMPTY/.test(r.stdout));
  r = reportCli(dir, ...T, '--max-age-hours', '48');
  ck('--max-age-hours above 26 is refused (exit 2): the tick cannot widen the window', r.status === 2);
  r = reportCli(dir);
  ck('no --chain is refused (exit 2), never an empty GREEN', r.status === 2);
}

test('COVERAGE: a run over a REAL sealed history; the reporter fails when it covered other sets, another start, or nothing');
{
  // A REAL sealed history below block 10 (blocks 8-9, one store-body row H1), sealed as
  // backfill-history seals it and read by the real loader. Its bodies/ holds H1's GOOD bytes:
  // bodies/ is not part of the seal, so the full run must not read it and must fetch H1.
  const histDir = join(newDir('hist'), 'history-8-9');
  mkdirSync(join(histDir, 'bodies'), { recursive: true });
  const histSnap = JSON.stringify({ format: STATED_FACTS_FORMAT, provenance: prov, captures: [], blocks: [8, 9].map(block),
    transactions: [{ txHash: H1, blockNumber: 9, txIndexInBlock: 0, revertCode: 0, outcome: 'refused',
      refusalReason: 'artifact-unresolvable', reason: 'r', refusal: 'Nope', detail: 'from the store body', bodySource: 'store' }] });
  writeFileSync(join(histDir, 'snapshot.json'), histSnap);
  writeFileSync(join(histDir, 'SEALED.json'), JSON.stringify({ sha256: sha(histSnap) }));
  // A TAMPERED copy in the history's bodies/: never read, so the run stays green on the store's bytes.
  writeFileSync(join(histDir, 'bodies', `${H1}.bin`), Buffer.from('tampered-history-copy'));
  const snapDir = newDir('snap');
  writeFileSync(join(snapDir, 'snapshot.json'), JSON.stringify(follower));
  const real = (fetched, extra = []) => {
    const load0 = reverifyLoader(['--snapshot', snapDir, '--mirror', mirror, '--instance', 'aztec-testnet', '--from-block', '10', ...extra]);
    return async () => { const x = await load0(); return { ...x, gate: { ...x.gate, verify, fetchBody: store(GOOD, fetched) } }; };
  };
  const dir = newDir('rec');
  const fetched = [];
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0), load: real(fetched, ['--history', histDir]) });
  ck('CONTROL: the real loader over a sealed history: exit 0, 3 store-body rows, blocks 8-12, the set named',
     rec.exitCode === 0 && rec.storeBodyRows === 3 && rec.range?.fromBlock === 8 && rec.range?.toBlock === 12
     && rec.sets.history.length === 1 && rec.sets.history[0] === 'history-8-9' && rec.fromBlock === 10);
  ck('a history body is FETCHED, and a TAMPERED copy in <history>/bodies/ is never read (not sealed, not compared)', fetched.includes(H1) && rec.exitCode === 0);
  const exp = ['--expect-from-block', '10', '--expect-history', 'history-8-9'];
  let r = reportAt(dir, NOW, ...T, ...exp);
  ck('CONTROL: the reporter, expecting exactly that set and start: GREEN, coverage checked',
     r.status === 0 && /GREEN .*coverage=checked/.test(r.stdout));
  r = reportAt(dir, NOW, ...T, '--expect-from-block', '10');
  ck('the tick publishes NO history but the run covered one: INCIDENT COVERAGE', r.status === 1 && /INCIDENT COVERAGE/.test(r.stdout));
  r = reportAt(dir, NOW, ...T, '--expect-from-block', '11', '--expect-history', 'history-8-9');
  ck('another start block than the tick\'s: INCIDENT COVERAGE', r.status === 1 && /INCIDENT COVERAGE/.test(r.stdout));
  r = reportAt(dir, NOW, ...T, ...exp, '--expect-min-rows', '4');
  ck('fewer store-body rows than expected: INCIDENT COVERAGE', r.status === 1 && /INCIDENT COVERAGE/.test(r.stdout));
  const dir2 = newDir('rec');
  await runReverify({ chain: 'aztec-testnet', recordDir: dir2, now: at(T0), load: real([]) });
  r = reportAt(dir2, NOW, ...T, ...exp);
  ck('a run WITHOUT the history the tick publishes: INCIDENT COVERAGE (it is green on its own)',
     r.status === 1 && /INCIDENT COVERAGE/.test(r.stdout) && reportAt(dir2, NOW, ...T).status === 0);
  const nodeOnly = { ...follower, transactions: [traced(10, NODE, { bodySource: 'node' })] };
  const z = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: async () => ({ d: computeDelta({ follower: nodeOnly, mirrorDir: mirror, instance: 'aztec-testnet' }), gate: { verify }, fromBlock: 10 }) });
  ck('the writer: a run that checked NO store-body row is a failed run (exit 66), never green', z.exitCode === 66 && z.storeBodyRows === 0);
  r = reportCli(dir, ...T, '--expect-history', 'history-8-9');
  ck('--expect-history without --expect-from-block is refused (exit 2)', r.status === 2);
}

test('a full run passes previous:null EXPLICITLY: it re-reads a body an incremental run would skip');
{
  // The incremental rule's record of a previous verified run: { txHash: { row, body } }, the row
  // digest over the canonical row as published (e772d887's canonicalJson/rowDigest).
  const canon = (v) => Array.isArray(v) ? `[${v.map(canon).join(',')}]`
    : v !== null && typeof v === 'object'
      ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`
      : JSON.stringify(v);
  const rows = d().snapshot.transactions;
  const row1 = rows.find((t) => t.txHash === S1);
  const previous = { [S1]: { row: sha(canon(row1)), body: sha(GOOD[S1]) } };
  const viaShared = [];
  await verifyStoreBodies(rows, { verify, fetchBody: store(GOOD, viaShared), previous });
  if (HAS_SKIP) ck('CONTROL (incremental base): the shared verifier, given that record, SKIPS the row', !viaShared.includes(S1));
  else ck('CONTROL (this base has no incremental skip): the shared verifier fetches the row', viaShared.includes(S1));
  const fetched = [];
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: ld({ verify, fetchBody: store(GOOD, fetched), previous }) });
  ck('the full run, handed the same record in its gate, still FETCHES and verifies that row',
     fetched.includes(S1) && rec.storeBodyRows === 2 && rec.exitCode === 0);
}

test('the record path: no symlink and nothing group/other-writable anywhere on it (writer and reader)');
{
  const greenAt = async (dir) => runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0), load: ld({ verify, fetchBody: store(GOOD, []) }) });
  const forged = newDir('forged');
  await greenAt(forged);
  let dir = newDir('rec');
  symlinkSync(join(forged, 'aztec-testnet'), join(dir, 'aztec-testnet'));
  let r = reportAt(dir, NOW, ...T);
  ck('a symlinked chain directory (to a GREEN record): INCIDENT UNREADABLE', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  const before = readdirSync(join(forged, 'aztec-testnet', 'runs')).length;
  let threw = null;
  try { await greenAt(dir); } catch (e) { threw = e; }
  ck('the writer refuses a symlinked chain directory BEFORE writing anything through it',
     threw instanceof RecordPathRefused && readdirSync(join(forged, 'aztec-testnet', 'runs')).length === before);
  const linkRoot = join(tmp, `root-link-${Math.random().toString(36).slice(2)}`);
  symlinkSync(forged, linkRoot);
  r = reportAt(linkRoot, NOW, ...T);
  ck('a symlinked record root: INCIDENT UNREADABLE', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  const linkParent = join(tmp, `parent-link-${Math.random().toString(36).slice(2)}`);
  symlinkSync(dirname(forged), linkParent);
  r = reportAt(join(linkParent, basename(forged)), NOW, ...T);
  ck('a record root under a symlinked PARENT directory: INCIDENT UNREADABLE', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  dir = newDir('rec');
  await greenAt(dir);
  chmodSync(join(dir, 'aztec-testnet', 'last.json'), 0o666);
  r = reportAt(dir, NOW, ...T);
  ck('a group/other-writable record (0666): INCIDENT UNREADABLE', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  {
    const last = join(dir, 'aztec-testnet', 'last.json');
    const real = join(forged, 'aztec-testnet', 'last.json');
    const keep = readFileSync(last);
    rmSync(last);
    symlinkSync(real, last);
    const rs = reportAt(dir, NOW, ...T);
    ck('N6: last.json as a symlink to a GREEN record is never followed (O_NOFOLLOW): INCIDENT UNREADABLE',
       rs.status === 1 && /INCIDENT UNREADABLE/.test(rs.stdout) && /a symlink/.test(rs.stdout));
    rmSync(last);
    writeFileSync(last, keep);
  }
  chmodSync(join(dir, 'aztec-testnet', 'last.json'), 0o644);
  chmodSync(join(dir, 'aztec-testnet'), 0o777);
  r = reportAt(dir, NOW, ...T);
  ck('a group/other-writable chain directory (0777): INCIDENT UNREADABLE', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  threw = null;
  try { await greenAt(dir); } catch (e) { threw = e; }
  ck('the writer refuses a group/other-writable chain directory', threw instanceof RecordPathRefused);
  chmodSync(join(dir, 'aztec-testnet'), 0o755);
  chmodSync(dir, 0o775);
  r = reportAt(dir, NOW, ...T);
  ck('a group-writable record root (0775): INCIDENT UNREADABLE', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  chmodSync(dir, 0o755);
  r = reportAt(dir, NOW, ...T);
  ck('CONTROL: the same record with its modes restored is GREEN', r.status === 0);
  // N1: a sticky directory is tolerated only ABOVE the record root, and from the root down every
  // entry must be the record owner's.
  chmodSync(dir, 0o1777);
  r = reportAt(dir, NOW, ...T);
  ck('a STICKY world-writable record root (a planted /tmp-style root): INCIDENT UNREADABLE', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout));
  threw = null;
  try { await greenAt(dir); } catch (e) { threw = e; }
  ck('the writer refuses a sticky record root', threw instanceof RecordPathRefused);
  chmodSync(dir, 0o755);
  const stickyParent = newDir('sticky');
  chmodSync(stickyParent, 0o1777);
  const under = join(stickyParent, 'records');
  mkdirSync(under); chmodSync(under, 0o755);
  await greenAt(under);
  ck('CONTROL: a sticky directory ABOVE an owned, non-writable record root is accepted (GREEN)', reportAt(under, NOW, ...T).status === 0);
  r = reportAt(dir, NOW, ...T, '--record-owner', String(process.getuid() + 1));
  ck('a record root owned by another uid than --record-owner: INCIDENT UNREADABLE, on the ROOT itself',
     r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && r.stdout.includes(`${dir} is owned by uid`));
  // The review's M-a and M-f: a record root that is NOT the running user's (here `/`, root's, 0755 or
  // 0555, not sticky) with no chain directory under it, so ONLY the root's owner check can fire.
  const rootOwned = '/';
  if (process.getuid() === 0) console.log('  note  running as root: the next two arms use / and cannot show a foreign owner');
  r = reportCli(rootOwned, ...T);
  ck('M-a: with NO --record-owner, a root not owned by the running user is INCIDENT UNREADABLE (the default owner check is on)',
     process.getuid() === 0 || (r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /owned by uid 0/.test(r.stdout)));
  r = reportCli(rootOwned, ...T, '--record-owner', userInfo().username);
  ck('M-f: --record-owner = the running user over a root another uid owns, no chain dir: INCIDENT UNREADABLE',
     process.getuid() === 0 || (r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /owned by uid 0/.test(r.stdout)));
  r = reportCli(dir, ...T, '--record-owner', 'no-such-user-xyz');
  ck('M-b: an unknown --record-owner name is refused (exit 2), never "no owner check"', r.status === 2);
  ck('CONTROL: --record-owner as this uid: GREEN', reportAt(dir, NOW, ...T, '--record-owner', String(process.getuid())).status === 0);
  ck('CONTROL: --record-owner as this user NAME: GREEN', reportAt(dir, NOW, ...T, '--record-owner', userInfo().username).status === 0);
}

test('a full run refuses a verifier that SKIPPED a row, and records it');
{
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0), load: ld({ verify, fetchBody: store(GOOD, []) }),
    verifyRows: async () => ({ checked: 2, skipped: 1, failures: [] }) });
  ck('skipped 1: a failed run (exit 66), never green', rec.exitCode === 66 && rec.error === 'ReverifyRefused');
}

test('a REAL sealed re-decided set through the real loader; and the start block is the one given');
{
  const follower2 = { ...follower, blocks: [10, 11, 12, 13].map(block), transactions: [...follower.transactions,
    { txHash: RR, blockNumber: 13, txIndexInBlock: 0, revertCode: 0, outcome: 'refused', refusalReason: 'runtime-refused',
      reason: 'Error', refusal: 'Error', detail: 'Error: x', recordedBy: '238a3a5b' }] };
  const snap2 = newDir('snap2');
  writeFileSync(join(snap2, 'snapshot.json'), JSON.stringify(follower2));
  const setDir = join(newDir('sets'), 'redecided-13-13');
  mkdirSync(join(setDir, 'ct'), { recursive: true });
  writeFileSync(join(setDir, 'ct', `${RR}.ct`), `SET-${RR}`);
  writeFileSync(join(setDir, 'snapshot.json'), JSON.stringify({ format: REDECIDED_FORMAT, chain: 'aztec-testnet', provenance: prov,
    runtimeCommit: 'abd5aade', transactions: [traced(13, RR, { bodySource: 'store', recordedBy: 'abd5aade', redecided: { from: 'runtime-refused' } })] }));
  sealRedecidedSet(setDir);
  const fetched = [];
  const load0 = reverifyLoader(['--snapshot', snap2, '--mirror', mirror, '--instance', 'aztec-testnet', '--from-block', '10', '--redecided', setDir]);
  const dir = newDir('rec');
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0),
    load: async () => { const x = await load0(); return { ...x, gate: { ...x.gate, verify, fetchBody: store(GOOD, fetched) } }; } });
  ck('the set\'s row is verified with the follower\'s: exit 0, 3 store-body rows, the set named, its body fetched',
     rec.exitCode === 0 && rec.storeBodyRows === 3 && rec.sets.redecided.join() === 'redecided-13-13' && fetched.includes(RR));
  ck('CONTROL: the reporter expecting exactly that re-decided set: GREEN',
     reportAt(dir, NOW, ...T, '--expect-from-block', '10', '--expect-redecided', 'redecided-13-13').status === 0);
  const r = reportAt(dir, NOW, ...T, '--expect-from-block', '10');
  ck('the tick publishing NO re-decided set while the run covered one: INCIDENT COVERAGE', r.status === 1 && /INCIDENT COVERAGE/.test(r.stdout));
  const load1 = reverifyLoader(['--snapshot', snap2, '--mirror', mirror, '--instance', 'aztec-testnet', '--from-block', '11']);
  const r11 = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: async () => { const x = await load1(); return { ...x, gate: { ...x.gate, verify, fetchBody: store(GOOD, []) } }; } });
  ck('the real loader records the start block it was GIVEN (11), not a constant', r11.fromBlock === 11);
}

test('nothing a record or a path holds reaches the terminal as a control character');
{
  const dir = newDir('rec');
  await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0), load: ld({ verify, fetchBody: store(GOOD, []) }) });
  const last = join(dir, 'aztec-testnet', 'last.json');
  const j = JSON.parse(readFileSync(last, 'utf8'));
  writeFileSync(last, JSON.stringify({ ...j, exitCode: 65, refusalCount: 1,
    refusals: [{ txHash: S1, blockNumber: 11, why: `x${ESC}]0;owned${ESC}\\` }] }));
  let r = reportAt(dir, NOW, ...T);
  ck('a refusal reason carrying an escape sequence: INCIDENT MALFORMED, and no ESC printed',
     r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout) && !r.stdout.includes(ESC));
  writeFileSync(last, JSON.stringify({ ...j, generation: `r${ESC}[2J` }));
  r = reportAt(dir, NOW, ...T);
  ck('a generation carrying an escape sequence: INCIDENT MALFORMED, and no ESC printed',
     r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout) && !r.stdout.includes(ESC));
  const evil = join(tmp, `dir${ESC}[31m-${Math.random().toString(36).slice(2)}`);
  mkdirSync(evil); chmodSync(evil, 0o755);
  r = reportAt(evil, NOW, ...T);
  ck('a record directory whose NAME carries an escape: reported (MISSING) with no ESC printed',
     r.status === 1 && /INCIDENT MISSING/.test(r.stdout) && !r.stdout.includes(ESC));
  const verifyEsc = async (tx, bytes) => { if (tx === S2) throw Object.assign(new Error('x'), { outcome: `bad${ESC}[0m` }); return verify(tx, bytes); };
  verifyEsc.pin = verify.pin;
  const d2 = newDir('rec');
  await runReverify({ chain: 'aztec-testnet', recordDir: d2, now: at(T0), load: ld({ verify: verifyEsc, fetchBody: store(GOOD, []) }) });
  r = reportAt(d2, NOW, ...T);
  ck('the writer cleans a verifier reason carrying an escape: the record is REFUSED (well formed), no ESC',
     r.status === 1 && /INCIDENT REFUSED/.test(r.stdout) && !r.stdout.includes(ESC) && !readFileSync(join(d2, 'aztec-testnet', 'last.json'), 'utf8').includes(ESC));
}

test('the record is written atomically, mode 0644 whatever the umask');
{
  const dir = newDir('rec');
  const run = (iso) => runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(iso), load: ld({ verify, fetchBody: store(GOOD, []) }) });
  const old = process.umask(0o077);
  try { await run(T0); } finally { process.umask(old); }
  const last = join(dir, 'aztec-testnet', 'last.json');
  ck('last.json is mode 0644 and its directory 0755 under umask 077 (the reader is another account)',
     (statSync(last).mode & 0o777) === 0o644 && (statSync(join(dir, 'aztec-testnet')).mode & 0o777) === 0o755);
  // A hard link to the old record keeps the OLD bytes only if the new record REPLACED the name
  // (rename); an in-place write would change the linked inode too.
  const probe = join(tmp, 'probe-link.json');
  linkSync(last, probe);
  await run('2026-12-22T09:00:00.000Z');
  ck('a new record replaces last.json by rename: the old inode is untouched',
     JSON.parse(readFileSync(probe, 'utf8')).endedAt === T0 && lastOf(dir).endedAt === '2026-12-22T09:00:00.000Z');
  const rec = lastOf(dir);
  writeReverifyRecord(dir, { ...rec, endedAt: '2026-12-22T10:00:00.000Z' });
  writeReverifyRecord(dir, { ...rec, endedAt: '2026-12-22T10:00:01.000Z' });
  ck('repeated writes in one process succeed (unique temporary names), leaving no temporary file',
     lastOf(dir).endedAt === '2026-12-22T10:00:01.000Z' && !readdirSync(join(dir, 'aztec-testnet')).some((f) => f.endsWith('.tmp')));
}

test('the CLI: a full run refuses --base, and records the refusal');
{
  const snapDir = join(tmp, 'cli-follower');
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(join(snapDir, 'snapshot.json'), JSON.stringify(follower));
  const cli = (...args) => spawnSync(process.execPath, [join(here, 'site-publish.mjs'), 'reverify', ...args], { encoding: 'utf8' });
  const inputs = ['--snapshot', snapDir, '--mirror', mirror, '--instance', 'aztec-testnet'];
  let dir = newDir('rec');
  let c = cli(...T, '--record', dir, ...inputs, '--base', join(tmp, 'm.json'));
  ck('--base is refused (exit 2) and the refusal is RECORDED as a failed run',
     c.status === 2 && c.stderr.includes('--base is not accepted') && lastOf(dir).exitCode === 2);
  dir = newDir('rec');
  c = cli(...T, '--record', dir, ...inputs);
  ck('with no --runtime the run fails (exit 2) and is recorded, never green',
     c.status === 2 && lastOf(dir).exitCode === 2 && reportCli(dir, ...T).status === 1);
  dir = newDir('rec');
  c = cli(...T, '--record', dir, '--refused-input', 'unsafe input path');
  ck('--refused-input (the unit script stopped before the run) is RECORDED as a failed run (exit 66)',
     c.status === 66 && lastOf(dir).exitCode === 66 && reportCli(dir, ...T).status === 1);
  dir = newDir('rec');
  c = cli(...T, '--record', dir, ...inputs, '--bodies', join(tmp, 'extra-bodies'));
  ck('--bodies is refused (exit 2) and recorded: no extra body directory can stand in for the store',
     c.status === 2 && c.stderr.includes('--bodies is not accepted') && lastOf(dir).exitCode === 2);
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
   'lib/reverify-record.mjs', "    if (why === 'ENOENT') { flag('MISSING', `${p}: ENOENT`); return out; }",
   "    if (why === 'ENOENT') { out.green = true; return out; }"],
  ['the reporter takes an unparseable record as green',
   'lib/reverify-record.mjs', "catch (e) { flag('UNREADABLE', `${f}: ${e.name}`); return out; }",
   'catch (e) { out.green = true; return out; }'],
  ['a refused run exits 0',
   'site-publish.mjs', '    rec.exitCode = failures.length ? 65 : checked === 0 ? 66 : 0;', '    rec.exitCode = checked === 0 ? 66 : 0;'],
  ['the full run honours --base',
   'site-publish.mjs', "    for (const f of ['--base', '--recheck', '--out', '--bodies']) {", "    for (const f of ['--recheck', '--out', '--bodies']) {"],
  ['the full run accepts --bodies',
   'site-publish.mjs', "    for (const f of ['--base', '--recheck', '--out', '--bodies']) {", "    for (const f of ['--base', '--recheck', '--out']) {"],
  ['a sticky record root is accepted (N1)',
   'lib/reverify-record.mjs', "p === root ? entryProblem(p, 'dir', { stickyOk: false, uid })", "p === root ? entryProblem(p, 'dir', { stickyOk: true, uid })"],
  ['no owner check from the record root down (N1)',
   'lib/reverify-record.mjs', '  if (uid !== null && st.uid !== uid) return', '  if (false) return'],
  ['a verifier that skipped rows is accepted',
   'site-publish.mjs', '    if (skipped !== 0) throw', '    if (false) throw'],
  ['C1: a retained copy that differs from the store is accepted',
   'site-publish.mjs', '      if (kept !== null && Buffer.compare(', '      if (false && Buffer.compare('],
  ['C1: a retained copy stands in for the store',
   'site-publish.mjs', '{ verify: againstStore, readRetained: () => null,', '{ verify: againstStore, readRetained: retained,'],
  ['N6: the record is opened following a symlink',
   'lib/reverify-record.mjs', 'fsc.O_RDONLY | fsc.O_NOFOLLOW', 'fsc.O_RDONLY'],
  // The review's N7 list.
  ['M-a: the reporter\'s default owner check is off',
   'reverify-report.mjs', '  let uid = process.getuid();', '  let uid = null;'],
  ['M-b: an unknown --record-owner means no owner check',
   'reverify-report.mjs', "&& v && ownerUid(v) !== null) { uid = ownerUid(v);", "&& v) { uid = ownerUid(v);"],
  ['M-f: the record root\'s owner is not checked',
   'lib/reverify-record.mjs', "p === root ? entryProblem(p, 'dir', { stickyOk: false, uid })", "p === root ? entryProblem(p, 'dir', { stickyOk: false })"],
  ['the start block is a constant (N3)',
   'site-publish.mjs', "return { ...inputs, fromBlock: Number(a['from-block'] ?? 0),", 'return { ...inputs, fromBlock: 10,'],
  ['the record is written in place, not by rename',
   'lib/reverify-record.mjs', '  renameSync(tmp, join(dir, name));\n',
   "  writeSync(openSync(join(dir, name), 'w'), readFileSync(tmp)); renameSync(tmp, `${tmp}.gone`);\n"],
  ['the record keeps the unit\'s umask',
   'lib/reverify-record.mjs', '  chmodSync(tmp, 0o644);', '  void chmodSync;'],
  // F1: coverage.
  ['the reporter does not check coverage',
   'lib/reverify-record.mjs', '  if (expect) {', '  if (false) {'],
  ['the reporter takes a 0-row GREEN as green',
   'lib/reverify-record.mjs', "  if (r.exitCode === 0 && r.storeBodyRows === 0) flag('EMPTY',", "  if (false) flag('EMPTY',"],
  ['the writer calls a 0-row run green',
   'site-publish.mjs', '    rec.exitCode = failures.length ? 65 : checked === 0 ? 66 : 0;', '    rec.exitCode = failures.length ? 65 : 0;'],
  // F3: the record path.
  ['the path check allows group/other-writable entries',
   'lib/reverify-record.mjs', '  if ((st.mode & 0o022) && !sticky)', '  if (false)'],
  ['the path check looks at the record root only, not its parents',
   'lib/reverify-record.mjs', '    if (dirname(p) === p) return null;', '    return null;'],
  // F4: what reaches the terminal.
  ['the reporter prints record and path text raw',
   'reverify-report.mjs', '  const say = (s) => log(printable(s));', '  const say = (s) => log(s);'],
  ['a refusal reason is not checked for control characters',
   'lib/reverify-record.mjs', " || typeof x.why !== 'string' || !WHY_RE.test(x.why))", " || typeof x.why !== 'string')"],
  // F5: history bodies are always fetched.
  ['the full run reads an unsealed <history>/bodies/',
   'site-publish.mjs', '{ historyBodies: false }', '{ historyBodies: true }'],
];
// ACCEPTED, NOT RUN (the review's N7): each needs a SECOND uid to own a directory below the record
// root, which an unprivileged test cannot create. Mitigated: the root itself must be owned by the
// record owner and writable by nobody else, so no other account can create anything under it.
//   M-c lib/reverify-record.mjs  the chain directory checked without `uid` (entryProblem(p, kind))
//   M-d lib/reverify-record.mjs  the writer's chain directory checked without `uid` (trustedDir(chainDir, null))
//   M-e lib/reverify-record.mjs  the chain directory allowed to be sticky ({ uid, stickyOk: true })
//   (and the record file's own owner check is also covered by the fstat check, which M-a/M-f exercise)
const ACCEPTED_MUTANTS = ['M-c', 'M-d', 'M-e'];
// F2: only where the shared verifier has an incremental skip path can this arm bite.
if (HAS_SKIP) {
  MUTANTS.push(['the full run passes the caller\'s previous through to the shared verifier',
    'site-publish.mjs', '      { verify: againstStore, readRetained: () => null, fetchBody, concurrency, previous: null });', '      gate);']);
}
if (!IN_MUTANT) {
  test('falsifying mutations: each rewrite of the shipped source reddens this suite');
  if (!HAS_SKIP) console.log('  note  the previous:null arm is not run: this base\'s shared verifier has no incremental skip path');
  console.log(`  note  accepted, not run (each needs a second uid): ${ACCEPTED_MUTANTS.join(', ')}`);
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
// Behaviour arms; plus one per source mutation, the previous:null mutant only where it can bite.
const BASE_ARMS = 75;
const EXPECTED = BASE_ARMS + (IN_MUTANT ? 0 : MUTANTS.length);
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
  process.exit(1);
}
if (failed) { console.error(`\nFAIL — ${failed} problem(s)`); process.exit(1); }
console.log('OK');
