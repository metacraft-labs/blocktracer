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

import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync, statSync,
         linkSync, readdirSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { computeDelta, runReverify as runReverifyFromRecord, reverifyLoader, GENESIS_BLOCK } from './site-publish.mjs';
import * as bodyRecheck from './lib/body-recheck.mjs';
import { REVERIFY_FORMAT, RecordPathRefused, writeReverifyRecord, readFloorHistory } from './lib/reverify-record.mjs';
import { STATED_FACTS_FORMAT } from './lib/snapshot-format.mjs';
import { sealRedecidedSet, REDECIDED_FORMAT } from './lib/redecided-set.mjs';
import { archiveNames } from './lib/stated-bytes.mjs';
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

const tmp = mkdtempSync(join(realpathSync(tmpdir()), 'reverify-selftest-'));
chmodSync(tmp, 0o755);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const h = (n) => `0x${String(n).padStart(64, '0')}`;
const prov = { kind: 'live-capture', chain: 'aztec-testnet', l1ChainId: '11155111',
               rollupVersion: '679261766', rollupAddress: '0x1f435a7f' };
const block = (n) => ({ number: n, hash: h(1000 + n), archiveRoot: h(2000 + n),
                        parentArchiveRoot: h(2000 + n - 1), totalManaUsed: '0x0', transactions: [] });
// Each block lists the transactions of `rows` in it, and used gas when it lists any: a site whose
// blocks and rows agree, as the full re-verify's transaction-presence check requires.
const fill = (blocks, rows) => blocks.map((b) => {
  const t = rows.filter((r) => r.blockNumber === b.number).map((r) => r.txHash);
  return { ...b, transactions: t, totalManaUsed: t.length ? '0x5' : '0x0' };
});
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
follower.blocks = fill(follower.blocks, follower.transactions);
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

// The fixtures' follower record starts at block 10: where a load states no recorded start, the
// arms below run with that one (history uncovered). The RECORDED START arms run
// `runReverifyFromRecord` itself, with the start each one states.
const START10 = { block: 10, setAt: T0, setFrom: 'existing-record', history: 'uncovered', lowered: [] };
// The floor is initialised for a record directory that holds no floor yet, as the explicit
// first-run operation does; the RECORDED START arms decide it themselves.
const runReverify = (o) => runReverifyFromRecord({ ...o,
  initialiseFloor: o.initialiseFloor ?? readFloorHistory(o.recordDir, o.chain).state === 'absent', load: async () => {
  const x = await o.load();
  return { ...x, recordStart: x.recordStart ?? START10 };
} });
const REPORT = join(here, 'reverify-report.mjs');
const reportAt = (dir, nowIso, ...extra) => spawnSync(process.execPath,
  ['--input-type=module', '-e', `import { report } from ${JSON.stringify(`file://${REPORT}`)};
     process.exit(report(process.argv.slice(1), { now: Date.parse(${JSON.stringify(nowIso)}) }));`,
   '--', '--dir', dir, ...extra], { encoding: 'utf8' });
const reportCli = (dir, ...extra) => spawnSync(process.execPath, [REPORT, '--dir', dir, ...extra], { encoding: 'utf8' });
const T = ['--chain', 'aztec-testnet'];
// What a run wrote to stderr (runReverify names a refusal's message there), with its result.
const withStderr = async (fn) => {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => { lines.push(a.join(' ')); };
  try { return { result: await fn(), stderr: lines.join('\n') }; } finally { console.error = orig; }
};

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
  const { result: nov, stderr: novErr } = await withStderr(() => runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0), load: ld({ verify: null }) }));
  ck('no verifier is a failed run (exit 2) for that reason, never a green one',
     nov.exitCode === 2 && nov.refusalCount === 0 && nov.error === 'ReverifyRefused' && /no verifier \(--runtime\)/.test(novErr));
}

test('the reporter fails on a MISSED run, and on a missing or unparseable record — not only a stale one');
{
  const dir = newDir('rec');
  await runReverify({ chain: 'aztec-testnet', recordDir: dir, now: at(T0), load: ld({ verify, fetchBody: store(GOOD, []) }) });
  let r = reportAt(dir, '2026-12-23T04:59:00Z', ...T);
  ck('CONTROL: 25 h 59 min after the run it is still GREEN', r.status === 0);
  r = reportAt(dir, '2026-12-23T05:01:00Z', ...T);
  ck('26 h after the run: INCIDENT MISSED, exit 1, for that reason', r.status === 1 && /INCIDENT MISSED /.test(r.stdout) && /no run in 26 h/.test(r.stdout));
  r = reportAt(dir, '2026-12-22T01:00:00Z', ...T);
  ck('a record dated in the future: INCIDENT FUTURE, exit 1, for that reason', r.status === 1 && /INCIDENT FUTURE/.test(r.stdout) && /after now/.test(r.stdout));
  r = reportAt(dir, NOW, ...T, '--chain', 'aztec-mainnet');
  ck('a chain with no record at all: INCIDENT MISSING, exit 1 (the other chain still GREEN)',
     r.status === 1 && /^aztec-mainnet INCIDENT MISSING/m.test(r.stdout) && /^aztec-testnet GREEN/m.test(r.stdout));
  r = reportCli(newDir('empty'), ...T);
  ck('the CLI on an empty directory: MISSING, exit 1', r.status === 1 && /INCIDENT MISSING/.test(r.stdout));
  const last = join(dir, 'aztec-testnet', 'last.json');
  const good = readFileSync(last, 'utf8');
  writeFileSync(last, good.slice(0, Math.floor(good.length / 2)));
  r = reportAt(dir, NOW, ...T);
  ck('a truncated (half-written) record: INCIDENT UNREADABLE, exit 1, because it does not parse', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /last\.json: SyntaxError/.test(r.stdout));
  writeFileSync(last, '');
  r = reportAt(dir, NOW, ...T);
  ck('an empty record: INCIDENT UNREADABLE, exit 1, because it does not parse', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /last\.json: SyntaxError/.test(r.stdout));
  const j = JSON.parse(good);
  writeFileSync(last, JSON.stringify({ ...j, chain: 'aztec-mainnet' }));
  r = reportAt(dir, NOW, ...T);
  ck('a record for another chain: INCIDENT MALFORMED, exit 1, for that reason', r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout) && /names another chain than aztec-testnet/.test(r.stdout));
  writeFileSync(last, JSON.stringify({ ...j, refusalCount: 3 }));
  r = reportAt(dir, NOW, ...T);
  ck('exit 0 claimed with refusals: INCIDENT MALFORMED, exit 1, for that reason', r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout) && /exitCode 0 with refusals/.test(r.stdout));
  writeFileSync(last, JSON.stringify({ ...j, exitCode: 0, verifier: null }));
  r = reportAt(dir, NOW, ...T);
  ck('exit 0 claimed with no verifier: INCIDENT MALFORMED, exit 1, for that reason', r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout) && /exitCode 0 with no verifier/.test(r.stdout));
  writeFileSync(last, JSON.stringify({ ...j, storeBodyRows: 0 }));
  r = reportAt(dir, NOW, ...T);
  ck('a GREEN-looking record that checked 0 store-body rows: INCIDENT EMPTY, exit 1', r.status === 1 && /INCIDENT EMPTY/.test(r.stdout));
  r = reportCli(dir, ...T, '--max-age-hours', '48');
  ck('--max-age-hours above 26 is refused (exit 2), by the usage naming its bound: the tick cannot widen the window',
     r.status === 2 && /--max-age-hours H \(0 < H <= 26\)/.test(r.stdout));
  r = reportCli(dir);
  ck('no --chain is refused (exit 2) by the usage, never an empty GREEN', r.status === 2 && /^usage: reverify-report\.mjs --dir DIR --chain CHAIN/m.test(r.stdout));
}

test('COVERAGE: a run over a REAL sealed history; the reporter fails when it covered other sets, another start, or nothing');
{
  // A REAL sealed history below block 10 (blocks 8-9, one store-body row H1), sealed as
  // backfill-history seals it and read by the real loader. Its bodies/ holds H1's GOOD bytes:
  // bodies/ is not part of the seal, so the full run must not read it and must fetch H1.
  const histDir = join(newDir('hist'), 'history-8-9');
  mkdirSync(join(histDir, 'bodies'), { recursive: true });
  const histSnap = JSON.stringify({ format: STATED_FACTS_FORMAT, provenance: prov, captures: [], blocks: [block(8), { ...block(9), transactions: [H1], totalManaUsed: '0x5' }],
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
  ck('the tick publishes NO history but the run covered one: INCIDENT COVERAGE, naming the sets', r.status === 1 && /INCIDENT COVERAGE/.test(r.stdout) && /history sets \[history-8-9\], expected \[\]/.test(r.stdout));
  r = reportAt(dir, NOW, ...T, '--expect-from-block', '11', '--expect-history', 'history-8-9');
  ck('another start block than the tick\'s: INCIDENT COVERAGE, naming the start blocks', r.status === 1 && /INCIDENT COVERAGE/.test(r.stdout) && /start block 10, expected 11/.test(r.stdout));
  r = reportAt(dir, NOW, ...T, ...exp, '--expect-min-rows', '4');
  ck('fewer store-body rows than expected: INCIDENT COVERAGE, naming the counts', r.status === 1 && /INCIDENT COVERAGE/.test(r.stdout) && /3 store-body rows, expected at least 4/.test(r.stdout));
  const dir2 = newDir('rec');
  await runReverify({ chain: 'aztec-testnet', recordDir: dir2, now: at(T0), load: real([]) });
  r = reportAt(dir2, NOW, ...T, ...exp);
  ck('a run WITHOUT the history the tick publishes: INCIDENT COVERAGE (it is green on its own)',
     r.status === 1 && /INCIDENT COVERAGE/.test(r.stdout) && /history sets \[\], expected \[history-8-9\]/.test(r.stdout)
     && reportAt(dir2, NOW, ...T).status === 0);
  const nodeOnlyRows = [traced(10, NODE, { bodySource: 'node' })];
  const nodeOnly = { ...follower, blocks: fill(follower.blocks, nodeOnlyRows), transactions: nodeOnlyRows };
  const z = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: async () => ({ d: computeDelta({ follower: nodeOnly, mirrorDir: mirror, instance: 'aztec-testnet' }), gate: { verify }, fromBlock: 10 }) });
  ck('the writer: a run that checked NO store-body row is a failed run (exit 66), never green', z.exitCode === 66 && z.storeBodyRows === 0);
  r = reportCli(dir, ...T, '--expect-history', 'history-8-9');
  ck('--expect-history without --expect-from-block is refused (exit 2), the usage naming the rule', r.status === 2 && /the --expect-\* flags need --expect-from-block/.test(r.stdout));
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
  ck('a symlinked chain directory (to a GREEN record): INCIDENT UNREADABLE, because it is a symlink', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /aztec-testnet is a symlink/.test(r.stdout));
  const before = readdirSync(join(forged, 'aztec-testnet', 'runs')).length;
  let threw = null;
  try { await greenAt(dir); } catch (e) { threw = e; }
  ck('the writer refuses a symlinked chain directory BEFORE writing anything through it',
     threw instanceof RecordPathRefused && /is a symlink/.test(threw.message) && readdirSync(join(forged, 'aztec-testnet', 'runs')).length === before);
  const linkRoot = join(tmp, `root-link-${Math.random().toString(36).slice(2)}`);
  symlinkSync(forged, linkRoot);
  r = reportAt(linkRoot, NOW, ...T);
  ck('a symlinked record root: INCIDENT UNREADABLE, because it is a symlink', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /is a symlink/.test(r.stdout));
  const linkParent = join(tmp, `parent-link-${Math.random().toString(36).slice(2)}`);
  symlinkSync(dirname(forged), linkParent);
  r = reportAt(join(linkParent, basename(forged)), NOW, ...T);
  ck('a record root under a symlinked PARENT directory: INCIDENT UNREADABLE, because the parent is a symlink', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /parent-link-[a-z0-9]+ is a symlink/.test(r.stdout));
  dir = newDir('rec');
  await greenAt(dir);
  chmodSync(join(dir, 'aztec-testnet', 'last.json'), 0o666);
  r = reportAt(dir, NOW, ...T);
  ck('a group/other-writable record (0666): INCIDENT UNREADABLE, for that reason', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /last\.json is group- or other-writable \(mode 666\)/.test(r.stdout));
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
  ck('a group/other-writable chain directory (0777): INCIDENT UNREADABLE, for that reason', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /aztec-testnet is group- or other-writable \(mode 777\)/.test(r.stdout));
  threw = null;
  try { await greenAt(dir); } catch (e) { threw = e; }
  ck('the writer refuses a group/other-writable chain directory, for that reason', threw instanceof RecordPathRefused && /group- or other-writable \(mode 777\)/.test(threw.message));
  chmodSync(join(dir, 'aztec-testnet'), 0o755);
  chmodSync(dir, 0o775);
  r = reportAt(dir, NOW, ...T);
  ck('a group-writable record root (0775): INCIDENT UNREADABLE, for that reason', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /group- or other-writable \(mode 775\)/.test(r.stdout));
  chmodSync(dir, 0o755);
  r = reportAt(dir, NOW, ...T);
  ck('CONTROL: the same record with its modes restored is GREEN', r.status === 0);
  // N1: a sticky directory is tolerated only ABOVE the record root, and from the root down every
  // entry must be the record owner's.
  chmodSync(dir, 0o1777);
  r = reportAt(dir, NOW, ...T);
  ck('a STICKY world-writable record root (a planted /tmp-style root): INCIDENT UNREADABLE, for that reason', r.status === 1 && /INCIDENT UNREADABLE/.test(r.stdout) && /group- or other-writable \(mode 1777\)/.test(r.stdout));
  threw = null;
  try { await greenAt(dir); } catch (e) { threw = e; }
  ck('the writer refuses a sticky record root, for that reason', threw instanceof RecordPathRefused && /mode 1777/.test(threw.message));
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
  ck('M-b: an unknown --record-owner name is refused (exit 2), naming the flag, never "no owner check"', r.status === 2 && /unknown or invalid argument "--record-owner"/.test(r.stdout));
  ck('CONTROL: --record-owner as this uid: GREEN', reportAt(dir, NOW, ...T, '--record-owner', String(process.getuid())).status === 0);
  ck('CONTROL: --record-owner as this user NAME: GREEN', reportAt(dir, NOW, ...T, '--record-owner', userInfo().username).status === 0);
}

test('a full run refuses a verifier that SKIPPED a row, and records it');
{
  const { result: rec, stderr } = await withStderr(() => runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0), load: ld({ verify, fetchBody: store(GOOD, []) }),
    verifyRows: async () => ({ checked: 2, skipped: 1, failures: [] }) }));
  ck('skipped 1: a failed run (exit 66) for that reason, never green', rec.exitCode === 66 && rec.error === 'ReverifyRefused' && /the verifier skipped 1 row/.test(stderr));
}

test('a file of the archive that is not the bytes its row names fails the run, which would else cover a shorter site');
{
  const dir = newDir('archive'), snap = newDir('snap-archive');
  const cap = join(dir, 'captures', 'aztec-testnet');
  mkdirSync(cap, { recursive: true });
  const { sourceBundles, ...row12 } = follower.transactions[2];
  const stated = { ...row12, containerSha256: sha(`CT-${S2}`), containerBytes: 69 };
  const f = { ...follower, transactions: [follower.transactions[0], follower.transactions[1], stated] };
  writeFileSync(join(snap, 'snapshot.json'), JSON.stringify(f));
  for (const tx of [NODE, S1]) writeFileSync(join(cap, `${tx}.ct`), `CT-${tx}`);
  const file = join(cap, archiveNames(stated).ct);
  const load = reverifyLoader(['--snapshot', snap, '--mirror', dir, '--instance', 'aztec-testnet', '--from-block', '10']);
  const run = async (between = () => {}) => {
    const rec = newDir('rec');
    const r = await withStderr(() => runReverify({ chain: 'aztec-testnet', recordDir: rec, now: at(T0),
      load: async () => { const reading = load(); between(); const x = await reading; return { ...x, gate: { ...x.gate, verify, fetchBody: store(GOOD, []) } }; } }));
    return { ...r, report: reportAt(rec, NOW, ...T, '--expect-from-block', '10') };
  };
  writeFileSync(file, `CT-${S2}`);
  const good = await run();
  ck('CONTROL: with the bytes the row names the run covers block 12 and is GREEN', good.result.exitCode === 0 && good.result.range.toBlock === 12 && good.report.status === 0);
  writeFileSync(file, `CX-${S2}`);
  const bad = await run();
  ck('two bytes changed: the run fails (66), names the transaction, and the reporter flags it', bad.result.exitCode === 66
     && bad.stderr.includes(S2) && bad.report.status === 1 && /INCIDENT FAILED/.test(bad.report.stdout));
  // The loader reads once before it first waits, so this stands between its two readings.
  const mended = await run(() => writeFileSync(file, `CT-${S2}`));
  ck('a file that was just being replaced is read once more, and the run covers all', mended.result.exitCode === 0 && mended.result.range.toBlock === 12);
  ck('the record and the reporter count the files that no digest covers, and never as checked', JSON.stringify(good.result.traceFiles) === '{"checked":1,"noDigest":2}'
     && / traceFiles=1 checked, 2 NOT CHECKED \(no digest\) /.test(good.report.stdout));
  // One of those two with other bytes: the run can't tell, and that is what the count says.
  writeFileSync(join(cap, `${S1}.ct`), `CX-${S1}`);
  const blind = await run();
  ck('…other bytes in such a file pass, with the same count', blind.result.exitCode === 0 && blind.result.traceFiles.noDigest === 2);
  writeFileSync(join(cap, `${S1}.ct`), `CT-${S1}`);
  rmSync(file);
  const gone = await run();
  ck('a file that is not there yet is no such failure: its row waits, as in a tick', gone.result.exitCode === 0);
}

test('a REAL sealed re-decided set through the real loader; and the start block is the one given');
{
  const rows2 = [...follower.transactions,
    { txHash: RR, blockNumber: 13, txIndexInBlock: 0, revertCode: 0, outcome: 'refused', refusalReason: 'runtime-refused',
      reason: 'Error', refusal: 'Error', detail: 'Error: x', recordedBy: '238a3a5b' }];
  const follower2 = { ...follower, blocks: fill([10, 11, 12, 13].map(block), rows2), transactions: rows2 };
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
     rec.exitCode === 0 && rec.storeBodyRows === 3 && rec.sets.redecided.join() === 'redecided-13-13' && fetched.includes(RR)
     && rec.traceFiles.checked === 1 && rec.traceFiles.noDigest === 3);
  ck('CONTROL: the reporter expecting exactly that re-decided set: GREEN',
     reportAt(dir, NOW, ...T, '--expect-from-block', '10', '--expect-redecided', 'redecided-13-13').status === 0);
  const r = reportAt(dir, NOW, ...T, '--expect-from-block', '10');
  ck('the tick publishing NO re-decided set while the run covered one: INCIDENT COVERAGE, naming the sets', r.status === 1 && /INCIDENT COVERAGE/.test(r.stdout) && /re-decided sets \[redecided-13-13\], expected \[\]/.test(r.stdout));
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
  ck('a refusal reason carrying an escape sequence: INCIDENT MALFORMED for that reason, and no ESC printed',
     r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout) && /refusals is not a list of \{txHash, blockNumber, why\} with a plain reason/.test(r.stdout)
     && !r.stdout.includes(ESC));
  writeFileSync(last, JSON.stringify({ ...j, generation: `r${ESC}[2J` }));
  r = reportAt(dir, NOW, ...T);
  ck('a generation carrying an escape sequence: INCIDENT MALFORMED for that reason, and no ESC printed',
     r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout) && /generation is not r<12 hex> or null/.test(r.stdout) && !r.stdout.includes(ESC));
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
     c.status === 2 && /no verifier \(--runtime\)/.test(c.stderr) && lastOf(dir).exitCode === 2 && reportCli(dir, ...T).status === 1);
  dir = newDir('rec');
  c = cli(...T, '--record', dir, '--refused-input', 'unsafe input path');
  ck('--refused-input (the unit script stopped before the run) is RECORDED as a failed run (exit 66)',
     c.status === 66 && /refused its inputs before the run: unsafe input path/.test(c.stderr) && lastOf(dir).exitCode === 66 && reportCli(dir, ...T).status === 1);
  dir = newDir('rec');
  c = cli(...T, '--record', dir, ...inputs, '--bodies', join(tmp, 'extra-bodies'));
  ck('--bodies is refused (exit 2) and recorded: no extra body directory can stand in for the store',
     c.status === 2 && c.stderr.includes('--bodies is not accepted') && lastOf(dir).exitCode === 2);
  dir = newDir('rec');
  c = cli(...T, '--record', dir, ...inputs, '--read-record', join(tmp, 'read.json'));
  ck('--read-record is refused (exit 2) and recorded: this run reads every file itself',
     c.status === 2 && c.stderr.includes('--read-record is not accepted') && lastOf(dir).exitCode === 2);
  dir = newDir('rec');
  c = cli('--chain', '../x', '--record', dir, ...inputs);
  ck('a chain name that is not [a-z0-9-] is refused (exit 2) by the usage, and nothing is written', c.status === 2 && /usage: reverify --chain CHAIN/.test(c.stderr) && !existsSync(join(dir, '..', 'x')));
}

test('a block missing below the head, found while the REAL loader builds the site: exit 67 missing-height, as the run\'s own check records it');
{
  // The follower record lacks block 11 (and its row): the delta refuses it while the inputs are
  // built, before the run's own continuity check is reached. Recorded the same way: 67, its reason.
  const holed = { ...follower, blocks: follower.blocks.filter((b) => b.number !== 11),
                  transactions: follower.transactions.filter((t) => t.blockNumber !== 11) };
  const snapDir = newDir('snap-holed');
  writeFileSync(join(snapDir, 'snapshot.json'), JSON.stringify(holed));
  const load0 = reverifyLoader(['--snapshot', snapDir, '--mirror', mirror, '--instance', 'aztec-testnet', '--from-block', '10']);
  const rec = await runReverify({ chain: 'aztec-testnet', recordDir: newDir('rec'), now: at(T0),
    load: async () => { const x = await load0(); return { ...x, gate: { ...x.gate, verify, fetchBody: store(GOOD, []) } }; } });
  ck('the real loader over a follower record missing block 11: exit 67, BlockContinuityRefused, missing-height (not the delta\'s exit 66)',
     rec.exitCode === 67 && rec.error === 'BlockContinuityRefused' && rec.errorReason === 'missing-height');
}

test('RECORDED START: continuity from the follower record\'s start; never raised; genesis once the history is complete');
{
  const RS = (block, extra = {}) => ({ block, setAt: T0, setFrom: 'existing-record', history: 'uncovered', lowered: [], ...extra });
  const DONE = { history: 'complete', historyCompleteAt: T0, historySets: ['history-1'], genesisArchiveRoot: h(2000) };
  // A load over `blocks`, one store-body row in the lowest block, stating `recordStart`.
  const site = (blocks, recordStart, extraRows = []) => {
    const low = Math.min(...blocks.map((b) => b.number));
    const rows = [traced(low, S1, { bodySource: 'store' }), ...extraRows];
    return { blocks: fill(blocks, rows), recordStart, rows };
  };
  // `init` is the explicit first-run floor initialisation: by default, only for a directory that
  // holds no floor yet; the FLOOR arms pass it themselves.
  const run = async (s, dir = newDir('rec'), init = undefined) => {
    const asked = [];
    const rec = await runReverifyFromRecord({ chain: 'aztec-testnet', recordDir: dir, now: at(T0),
      initialiseFloor: init ?? readFloorHistory(dir, 'aztec-testnet').state === 'absent',
      load: async () => ({ d: { snapshot: { blocks: s.blocks, transactions: s.rows } },
        gate: { verify, fetchBody: store(GOOD, asked) }, fromBlock: 1, recordStart: s.recordStart }) });
    return { rec, asked, dir };
  };
  // A refusal FOR ITS STATED REASON: exit 67, the class, the reason code, and no body read.
  const refused = (r, reason) => r.rec.exitCode === 67 && r.rec.error === 'BlockContinuityRefused'
    && r.rec.errorReason === reason && r.asked.length === 0;
  const bl = (...ns) => ns.map(block);
  ck('the shipped genesis is block 1', GENESIS_BLOCK === 1);
  const ok = await run(site(bl(5, 6, 7), RS(5)));
  ck('CONTROL: start 5, blocks 5..7 linked: exit 0, its body checked; the record says start 5, continuity from 5, history below uncovered',
     ok.rec.exitCode === 0 && ok.asked.join() === S1 && ok.rec.recordStart === 5 && ok.rec.continuityFrom === 5
     && ok.rec.historyBelow === 'uncovered');
  ck('…and the reporter prints it GREEN with start=5 continuityFrom=5 historyBelowStart=uncovered', (() => {
    const r = reportAt(ok.dir, NOW, ...T);
    return r.status === 0 && /GREEN .*start=5 continuityFrom=5 historyBelowStart=uncovered/.test(r.stdout);
  })());
  ck('CONTROL: a partial history below the start (3..7, start 5) is fine', (await run(site(bl(3, 4, 5, 6, 7), RS(5)))).rec.exitCode === 0);
  const miss = await run(site(bl(5, 6, 8), RS(5)));
  ck('a block missing below the head (7 of 5..8): exit 67 BlockContinuityRefused missing-height, and no body is read', refused(miss, 'missing-height'));
  ck('…and the reporter reads that record as an INCIDENT (FAILED, exit 67)', (() => {
    const r = reportAt(miss.dir, NOW, ...T);
    return r.status === 1 && /INCIDENT FAILED/.test(r.stdout) && /exit 67 \(BlockContinuityRefused: missing-height\)/.test(r.stdout);
  })());
  ck('a site that starts above the recorded start (6..8, start 5): exit 67 above-start', refused(await run(site(bl(6, 7, 8), RS(5))), 'above-start'));
  ck('a site that holds a block below genesis (0..3): exit 67 below-genesis', refused(await run(site(bl(0, 1, 2, 3), RS(1))), 'below-genesis'));
  const broken = bl(5, 6, 7); broken[2] = { ...broken[2], parentArchiveRoot: h(9999) };
  ck('a block that does not link to the one below it: exit 67 broken-link', refused(await run(site(broken, RS(5))), 'broken-link'));
  ck('a height that appears twice: exit 67 repeated-height', refused(await run(site(bl(5, 6, 6, 7), RS(5))), 'repeated-height'));
  ck('a transaction row in a block the site does not hold: exit 67 row-outside',
     refused(await run(site(bl(5, 6, 7), RS(5), [traced(7, S2, { bodySource: 'store', blockNumber: 9 })])), 'row-outside'));
  // TRANSACTION PRESENCE, per block.
  const withBlocks = (s, edit) => ({ ...s, blocks: s.blocks.map(edit) });
  ck('a block that used gas and lists no transaction: exit 67 block-transactions-missing',
     refused(await run(withBlocks(site(bl(5, 6, 7), RS(5)), (b) => (b.number === 5 ? { ...b, transactions: [] } : b))), 'block-transactions-missing'));
  ck('a block listing a transaction with no row: exit 67 transaction-row-missing',
     refused(await run(withBlocks(site(bl(5, 6, 7), RS(5)), (b) => (b.number === 6 ? { ...b, transactions: [h(77)], totalManaUsed: '0x5' } : b))), 'transaction-row-missing'));
  ck('a row its block does not list: exit 67 row-not-in-block',
     refused(await run(withBlocks(site(bl(5, 6, 7), RS(5), [traced(6, h(78), { bodySource: 'node' }), traced(6, h(79), { bodySource: 'node' })]),
       (b) => (b.number === 6 ? { ...b, transactions: [h(78)] } : b))), 'row-not-in-block'));
  ck('a block that states no totalManaUsed: exit 67 block-transactions-unverifiable',
     refused(await run(withBlocks(site(bl(5, 6, 7), RS(5)), (b) => (b.number === 7 ? { ...b, totalManaUsed: undefined } : b))), 'block-transactions-unverifiable'));
  ck('a follower record that states no recorded start: exit 67 record-start-missing', refused(await run(site(bl(5, 6, 7), null)), 'record-start-missing'));
  ck('a malformed recorded start (history "partial"): exit 67 record-start-missing', refused(await run(site(bl(5, 6, 7), RS(5, { history: 'partial' }))), 'record-start-missing'));
  ck('history COMPLETE requires genesis: start 5 complete over 5..7: exit 67 above-start', refused(await run(site(bl(5, 6, 7), RS(5, DONE))), 'above-start'));
  const full = await run(site(bl(1, 2, 3, 4, 5, 6, 7), RS(5, DONE)));
  ck('…and over 1..7: exit 0, continuity from 1, history below complete',
     full.rec.exitCode === 0 && full.rec.continuityFrom === 1 && full.rec.historyBelow === 'complete');
  // THE FLOOR: one record directory across runs.
  const dir = newDir('rec');
  const r1 = await run(site(bl(5, 6, 7), RS(5)), dir);
  const r2 = await run(site(bl(6, 7, 8), RS(6)), dir);
  ck('a record whose start moved (5 -> 6, a new origin): exit 67 start-origin-moved, and the record keeps the floor 5',
     r1.rec.exitCode === 0 && r1.rec.floorInitialised === true && r1.rec.recordStartOrigin === 5
     && refused(r2, 'start-origin-moved') && r2.rec.recordStart === 5 && r2.rec.recordStartOrigin === 5);
  const r3 = await run(site(bl(6, 7, 8), RS(6)), dir);
  ck('…and the next run at 6 is refused again (the floor holds across runs)', refused(r3, 'start-origin-moved') && r3.rec.recordStart === 5);
  const r4 = await run(site(bl(4, 5, 6, 7), RS(4, { lowered: [{ from: 5, to: 4, at: T0, reason: 'r' }] })), dir);
  ck('a LOWERED start (5 -> 4, logged) is accepted, origin 5 kept, and the floor follows it down',
     r4.rec.exitCode === 0 && r4.rec.recordStart === 4 && r4.rec.recordStartOrigin === 5 && r4.rec.floorInitialised === false);
  const r5 = await run(site(bl(5, 6, 7), RS(5)), dir);
  ck('…then back at 5 with no lowering logged: exit 67 start-raised (never raised past the floor 4)', refused(r5, 'start-raised'));
  ck('a lowering not logged as one chain (5 -> 4 logged, start 3): exit 67 lowering-inconsistent',
     refused(await run(site(bl(3, 4, 5, 6, 7), RS(3, { lowered: [{ from: 5, to: 4, at: T0, reason: 'r' }] })), dir), 'lowering-inconsistent'));
  ck('a start lowered with nothing logged (origin 4 against the floor\'s 5): exit 67 start-origin-moved',
     refused(await run(site(bl(4, 5, 6, 7), RS(4)), dir), 'start-origin-moved'));
  // THE FLOOR FAILS CLOSED.
  ck('an ABSENT floor without the initialisation: exit 67 floor-absent', refused(await run(site(bl(5, 6, 7), RS(5)), newDir('rec'), false), 'floor-absent'));
  ck('the initialisation over a floor that exists: exit 67 floor-exists', refused(await run(site(bl(4, 5, 6, 7), RS(4, { lowered: [{ from: 5, to: 4, at: T0, reason: 'r' }] })), dir, true), 'floor-exists'));
  const fromRuns = newDir('rec');
  await run(site(bl(5, 6, 7), RS(5)), fromRuns, true);
  rmSync(join(fromRuns, 'aztec-testnet', 'last.json'));
  ck('the floor comes from runs/ too: last.json removed, a moved start is still refused (start-origin-moved), not initialised',
     refused(await run(site(bl(6, 7, 8), RS(6)), fromRuns, false), 'start-origin-moved'));
  const gone = newDir('rec');
  await run(site(bl(5, 6, 7), RS(5)), gone, true);
  rmSync(join(gone, 'aztec-testnet'), { recursive: true, force: true });
  ck('every record removed: exit 67 floor-absent (only the explicit initialisation may establish it again)',
     refused(await run(site(bl(6, 7, 8), RS(6)), gone, false), 'floor-absent'));
  const unparse = newDir('rec');
  await run(site(bl(5, 6, 7), RS(5)), unparse, true);
  writeFileSync(join(unparse, 'aztec-testnet', 'runs', '2026-12-01T00-00-00.000Z.json'), '{not json', { mode: 0o644 });
  ck('a run record that does not parse: exit 67 floor-unreadable', refused(await run(site(bl(5, 6, 7), RS(5)), unparse, false), 'floor-unreadable'));
  const linked = newDir('rec');
  await run(site(bl(5, 6, 7), RS(5)), linked, true);
  symlinkSync(join(linked, 'aztec-testnet', 'last.json'), join(linked, 'aztec-testnet', 'runs', '2026-12-01T00-00-00.000Z.json'));
  ck('a symlinked run record: exit 67 floor-unreadable', refused(await run(site(bl(5, 6, 7), RS(5)), linked, false), 'floor-unreadable'));
  const odd = newDir('rec');
  await run(site(bl(5, 6, 7), RS(5)), odd, true);
  writeFileSync(join(odd, 'aztec-testnet', 'runs', 'notes.txt'), 'x', { mode: 0o644 });
  ck('a file in runs/ that is not a run record\'s name: exit 67 floor-unreadable', refused(await run(site(bl(5, 6, 7), RS(5)), odd, false), 'floor-unreadable'));
  const d2 = newDir('rec');
  const c1 = await run(site(bl(1, 2, 3), RS(2, DONE)), d2);
  const c2 = await run(site(bl(1, 2, 3), RS(2)), d2);
  ck('history complete, then not: exit 67, and the record keeps historyBelow complete',
     c1.rec.exitCode === 0 && refused(c2, 'history-uncompleted') && c2.rec.historyBelow === 'complete');
  ck('the reporter takes a GREEN record with no recordStart as MALFORMED', (() => {
    const d3 = newDir('rec');
    writeReverifyRecord(d3, { ...ok.rec, recordStart: null });
    const r = reportAt(d3, NOW, ...T);
    return r.status === 1 && /INCIDENT MALFORMED/.test(r.stdout);
  })());
}

const MUTANTS = [
  ['a file that no digest covers is counted as checked',
   'site-publish.mjs', "typeof t0.containerSha256 === 'string' ? 'row' : 'none'", "'row'"],
  ['the reporter keeps quiet about the files it could not check',
   'reverify-report.mjs', ' ${r.traceFiles.noDigest} NOT CHECKED (no digest)`', '`'],
  ['the full run accepts a read record',
   'site-publish.mjs', "'--bodies', '--read-record']", "'--bodies']"],
  ['a file that was just being replaced is not read once more',
   'site-publish.mjs', 'if (!inputs.error && archiveFilesReplaced(inputs.d).length) inputs', 'if (false) inputs'],
  ['the full run passes over a file that is not the bytes its row names',
   'site-publish.mjs', '    if (other.length) {\n      throw new ReverifyRefused(', '    if (false) {\n      throw new ReverifyRefused('],
  ['the reporter ignores a refusal (a stale-only check)',
   'lib/reverify-record.mjs', "  if (r.refusalCount > 0) flag('REFUSED',", "  if (false) flag('REFUSED',"],
  ['the reporter ignores a non-zero exit (a stale-only check)',
   'lib/reverify-record.mjs', "  if (r.exitCode !== 0) flag('FAILED',", "  if (false) flag('FAILED',"],
  ['the reporter never flags a MISSED run',
   'lib/reverify-record.mjs', '  else if (now - ended > maxAgeHours * 3600 * 1000)', '  else if (false)'],
  ['the full run skips its continuity check',
   'site-publish.mjs', '    assertBlockContinuity(d.snapshot, rec.continuityFrom);\n', ''],
  ['the continuity check accepts a site that starts above the recorded start',
   'site-publish.mjs', '  if (low > from) {', '  if (false) {'],
  ['the continuity check accepts a block below genesis',
   'site-publish.mjs', '  if (low < GENESIS_BLOCK) {', '  if (false) {'],
  ['the continuity check ignores a missing height',
   'site-publish.mjs', '  for (let n = low; n <= top && missing.length < 10; n++) if (!byNumber.has(n)) missing.push(n);', ''],
  ['the full run accepts a recorded start that moved up',
   'site-publish.mjs', '      if (recordStart.block > floor.lowest) {', '      if (false) {'],
  ['the floor is not carried into a refused run',
   'site-publish.mjs', '    rec.recordStart = floor.lowest;\n', ''],
  ['the full run accepts a history that was complete and no longer is',
   'site-publish.mjs', "      if (floor.complete && recordStart.history !== 'complete') {", '      if (false) {'],
  ['the floor reader follows a symlinked record',
   'lib/reverify-record.mjs', '  try { fd = openSync(f, fsc.O_NOFOLLOW | fsc.O_RDONLY); } catch (e) {', '  try { fd = openSync(f, fsc.O_RDONLY); } catch (e) {'],
  ['the floor is read from last.json only, not runs/',
   'lib/reverify-record.mjs', '  if (!rp) {\n    for (const name of readdirSync(runs).sort()) {', '  if (false) {\n    for (const name of readdirSync(runs).sort()) {'],
  ['an absent floor passes without the initialisation',
   'site-publish.mjs', '      if (!initialiseFloor) {', '      if (false) {'],
  ['an unreadable floor is not refused',
   'site-publish.mjs', "    if (floor.state === 'unreadable') {", '    if (false) {'],
  ['the initialisation is accepted over an existing floor',
   'site-publish.mjs', '      if (initialiseFloor) {', '      if (false) {'],
  ['the original start is not compared with the floor',
   'site-publish.mjs', '      if (origin !== floor.origin) {', '      if (false) {'],
  ['the lowerings are not checked as one chain',
   'site-publish.mjs', '      if (x.from !== from || (last && x.to !== recordStart.block)) {', '      if (false) {'],
  ['continuity runs from the start even when the history below is complete',
   'lib/record-start.mjs', "export const continuityFrom = (rs) => (rs.history === 'complete' ? GENESIS_BLOCK : rs.block);",
   'export const continuityFrom = (rs) => rs.block;'],
  ['the continuity check skips the link check',
   'site-publish.mjs', '    if (!b.parentArchiveRoot || !prev.archiveRoot || b.parentArchiveRoot !== prev.archiveRoot) {\n      throw new BlockContinuityRefused(\'broken-link\'',
   '    if (false) {\n      throw new BlockContinuityRefused(\'broken-link\''],
  ['the continuity check accepts a repeated height',
   'site-publish.mjs', "    if (byNumber.has(b.number)) throw new BlockContinuityRefused('repeated-height',", "    if (false) throw new BlockContinuityRefused('repeated-height',"],
  ['the continuity check accepts a row outside the held blocks',
   'site-publish.mjs', '    if (!byNumber.has(t?.blockNumber)) {', '    if (false) {'],
  ['a continuity refusal from the delta is recorded as its exit 66, not as continuity',
   'site-publish.mjs', '    const e = e0 instanceof InputRefused && e0.continuityReason\n', '    const e = false && e0.continuityReason\n'],
  ['the presence check accepts a gas-using block that lists nothing',
   'site-publish.mjs', "    if (!/^0x0*$|^0$/.test(String(b.totalManaUsed)) && listed.size === 0) {", '    if (false) {'],
  ['the presence check accepts a listed transaction with no row',
   'site-publish.mjs', '      if (!rows.has(x)) {', '      if (false) {'],
  ['the presence check accepts a row its block does not list',
   'site-publish.mjs', '      if (!listed.has(x)) {', '      if (false) {'],
  ['the presence check accepts a block that states no totalManaUsed',
   'site-publish.mjs', '    if (b.totalManaUsed === undefined || b.totalManaUsed === null || !Array.isArray(b.transactions)) {', '    if (false) {'],
  ['the full run accepts a follower record with no recorded start',
   'site-publish.mjs', '    if (rsProblems.length) {', '    if (false) {'],
  ['the reporter takes a green record with no recordStart as well formed',
   'lib/reverify-record.mjs', '    if (r.recordStart == null || r.historyBelow == null || r.continuityFrom == null || r.recordStartOrigin == null) {', '    if (false) {'],
  ['the reporter accepts a record for another chain',
   'lib/reverify-record.mjs', '  if (r.chain !== chain) p.push(', '  if (false) p.push('],
  ['the reporter accepts exit 0 with refusals',
   'lib/reverify-record.mjs', "    if (r.refusalCount !== 0) p.push('exitCode 0 with refusals');", '    if (false) p.push();'],
  ['the reporter accepts exit 0 with no verifier',
   'lib/reverify-record.mjs', "    if (r.verifier === null) p.push('exitCode 0 with no verifier');", '    if (false) p.push();'],
  ['the reporter never flags a FUTURE record',
   'lib/reverify-record.mjs', "  if (ended > now + FUTURE_SLACK_MS) flag('FUTURE',", "  if (false) flag('FUTURE',"],
  ['the reporter accepts --max-age-hours above 26',
   'reverify-report.mjs', ' && maxAgeHours <= DEFAULT_MAX_AGE_HOURS)', ')'],
  ['the reporter accepts the --expect-* flags without --expect-from-block',
   'reverify-report.mjs', '      || (expectsSets && fromBlock === null) || (fromBlock !== null', '      || (fromBlock !== null'],
  ['the writer accepts a chain name that is not [a-z0-9-]',
   'site-publish.mjs', "    if (!isChainName(a.chain) || typeof a.record !== 'string') {", "    if (typeof a.record !== 'string') {"],
  ['--refused-input is not recorded as a failed run',
   'site-publish.mjs', "    if (typeof a['refused-input'] === 'string') {", '    if (false) {'],
  ['the reporter does not judge the record file it opened (mode, owner, size)',
   'lib/reverify-record.mjs', "      if (why) { flag('UNREADABLE', `${f} is ${why}`); return out; }", '      if (false) { return out; }'],
  ['the reporter accepts a generation that is not r<12 hex>',
   'lib/reverify-record.mjs', '  if (r.generation !== null && !(typeof r.generation', '  if (false && !(typeof r.generation'],
  ['the reporter takes a missing record as green',
   'lib/reverify-record.mjs', "    if (why === 'ENOENT') { flag('MISSING', `${p}: ENOENT`); return out; }",
   "    if (why === 'ENOENT') { out.green = true; return out; }"],
  ['the reporter takes an unparseable record as green',
   'lib/reverify-record.mjs', "catch (e) { flag('UNREADABLE', `${f}: ${e.name}`); return out; }",
   'catch (e) { out.green = true; return out; }'],
  ['a refused run exits 0',
   'site-publish.mjs', '    rec.exitCode = failures.length ? 65 : checked === 0 ? 66 : 0;', '    rec.exitCode = checked === 0 ? 66 : 0;'],
  ['the full run honours --base',
   'site-publish.mjs', "    for (const f of ['--base', '--recheck', '--out', '--bodies', '--read-record']) {", "    for (const f of ['--recheck', '--out', '--bodies', '--read-record']) {"],
  ['the full run accepts --bodies',
   'site-publish.mjs', "    for (const f of ['--base', '--recheck', '--out', '--bodies', '--read-record']) {", "    for (const f of ['--base', '--recheck', '--out', '--read-record']) {"],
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
const BASE_ARMS = 117;
const EXPECTED = BASE_ARMS + (IN_MUTANT ? 0 : MUTANTS.length);
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
  process.exit(1);
}
if (failed) { console.error(`\nFAIL — ${failed} problem(s)`); process.exit(1); }
console.log('OK');
