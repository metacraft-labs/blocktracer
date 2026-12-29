#!/usr/bin/env node
// follower-finality-selftest.mjs — the follower re-checks its block record at finality and
// replaces a block a reorg replaced (lib/finality.mjs), and bounds each tick so a burst cannot
// hold off the next poll (lib/follower-tick.mjs). Host-independent: the node is a function
// over a canonical chain the test owns, and the tick arms run in fake time.

import { reconcileFinalized } from './lib/finality.mjs';
import { useMetaDatV7Stub } from './lib/meta-dat-v7-stub.mjs';
// The replaying tools this runs as children refuse to start without a meta.dat 7 converter.
useMetaDatV7Stub();

let asserted = 0, failed = 0;
const ck = (label, cond) => {
  asserted++;
  if (cond) console.log(`  ok    ${label}`);
  else { failed++; console.log(`  FAIL  ${label}`); }
};
const test = (name) => console.log(`\n── ${name} ──`);
// A block that THROWS (on code without the export it drives, as in a red run) prints why and counts its
// remaining arms as FAIL, so a red run shows every arm and the count still matches.
const guarded = async (arms, fn) => {
  const before = asserted;
  try { await fn(); } catch (e) {
    console.log(`  (this block threw: ${String(e?.message ?? e).split('\n')[0]})`);
    while (asserted - before < arms) ck('(not reached: the block threw)', false);
  }
};

const h = (s) => `0x${String(s).padStart(64, '0')}`;
/** A chain: block n's archive is `a<fork><n>`, its parent link the archive below it. */
function chain(n0, n1, fork, forkFrom = Infinity) {
  const out = new Map();
  for (let n = n0; n <= n1; n++) {
    const f = n >= forkFrom ? fork : 'c';
    const pf = n - 1 >= forkFrom ? fork : 'c';
    out.set(n, { hash: h(`${f}${n}`), archive: { root: h(`a${f}${n}`) },
      header: { totalManaUsed: '0x0', lastArchive: { root: h(`a${pf}${n - 1}`) },
        globalVariables: { blockNumber: n, timestamp: 1700000000 + n, coinbase: '0x0',
                           gasFees: { feePerL2Gas: '0x1' } } },
      txs: [] });
  }
  return out;
}
/** Give block n of `c` the transactions `txs` (mana > 0). */
const withTxs = (c, n, txs) => { const b = c.get(n); b.txs = txs; b.header.totalManaUsed = '0x5'; };
const recordOf = (c) => [...c.entries()].map(([n, b]) => ({ number: n, hash: b.hash,
  archiveRoot: b.archive.root, parentArchiveRoot: b.header.lastArchive.root,
  transactions: [...b.txs] }));
function node(canon) {
  const calls = [];
  const getBlock = async (n, full) => {
    calls.push([n, full]);
    const b = canon.get(n);
    if (!b) return null;
    const ans = { hash: b.hash, archive: b.archive, header: b.header };
    if (full) ans.body = { txEffects: b.txs.map((t) => ({ txHash: t, revertCode: 0, transactionFee: '0x2' })) };
    return ans;
  };
  return { getBlock, calls };
}
const traced = (tx, n, i = 0) => ({ txHash: tx, blockNumber: n, txIndexInBlock: i,
  outcome: 'replayed', reason: 'replayed', container: `ct/${tx}.ct` });
const linksHold = (blocks) => {
  const m = new Map(blocks.map((b) => [b.number, b]));
  for (const b of blocks) {
    const p = m.get(b.number - 1);
    if (p && b.parentArchiveRoot !== p.archiveRoot) return false;
  }
  return true;
};

test('CONTROL: a record that matches the node changes nothing');
{
  const canon = chain(1, 10, 'x');
  const snap = { blocks: recordOf(canon), transactions: [], finalityCheckedTo: 4 };
  const { getBlock, calls } = node(canon);
  const r = await reconcileFinalized(snap, { finalized: 8, getBlock, seen: new Set() });
  ck('the heights finalized since the last check are checked, once each',
     r.checked === 4 && calls.map(([n]) => n).join() === '5,6,7,8');
  ck('nothing is replaced, and the check advances to the finalized height',
     r.replaced.length === 0 && snap.finalityCheckedTo === 8);
}

test('a reorg replayed: block 6 was replaced after the follower recorded it');
{
  const canon = chain(1, 10, 'x');
  withTxs(canon, 6, [h('NEW0'), h('NEW1')]);
  const recorded = chain(1, 10, 'o', 6);       // the follower saw a fork from 6 on…
  const rec = recordOf(recorded).map((b) => (b.number >= 7 ? recordOf(canon)[b.number - 1] : b));
  rec[5].transactions = [h('ORPHAN')];          // …and replayed its block 6's only transaction
  const snap = { blocks: rec, transactions: [traced(h('ORPHAN'), 6)], finalityCheckedTo: 4 };
  const seen = new Set([h('ORPHAN')]);
  ck('CONTROL: the record does not link at 7 before the re-check', !linksHold(snap.blocks));
  const { getBlock } = node(canon);
  const r = await reconcileFinalized(snap, { finalized: 8, getBlock, seen });
  const b6 = snap.blocks.find((b) => b.number === 6);
  ck('block 6 is replaced by the canonical block', r.replaced.length === 1
     && r.replaced[0].number === 6 && b6.hash === canon.get(6).hash);
  ck('the record now links from 1 to 10', linksHold(snap.blocks));
  ck('the orphan\'s row is dropped, its trace with it',
     !snap.transactions.some((t) => t.txHash === h('ORPHAN'))
     && r.droppedRows[0]?.outcome === 'replayed');
  ck('…and forgotten, so the follower can catch it again where it was re-included',
     !seen.has(h('ORPHAN')));
  const added = snap.transactions.filter((t) => t.blockNumber === 6);
  // Since L6 the index-1 row is the same row an index-0 one is: the runtime replays any
  // index, so a transaction the follower did not reach is the run not reaching it, and
  // `not-first-in-block` is retired (`blocktracer/chain-snapshot@4` prohibits it).
  ck('the canonical block\'s transactions get rows, with the reasons the backfill writes',
     added.length === 2 && added[0].firstInBlock === true && added[1].txIndexInBlock === 1
     && added[1].firstInBlock === false
     && added[0].refusalReason === 'not-attempted' && added[1].refusalReason === 'not-attempted'
     && added[0].outcome === added[1].outcome);
  ck('…and no row it writes carries the retired `not-first-in-block`, at any index',
     !snap.transactions.some((t) => t.outcome === 'not-first-in-block'
                                    || t.refusalReason === 'not-first-in-block'));
  ck('the canonical block lists its transactions', b6.transactions.join() === [h('NEW0'), h('NEW1')].join());
}

test('a pruned epoch: a run of orphaned blocks, all replaced');
{
  const canon = chain(1, 40, 'x');
  const rec = recordOf(chain(1, 40, 'o', 10)).map((b) => (b.number > 33 ? recordOf(canon)[b.number - 1] : b));
  // the fork rejoins at 34, so the canonical 34 links to the canonical 33
  const snap = { blocks: rec, transactions: [], finalityCheckedTo: 9 };
  const { getBlock } = node(canon);
  const r = await reconcileFinalized(snap, { finalized: 40, getBlock, seen: new Set() });
  ck('all 24 orphaned heights (10–33) are replaced', r.replaced.length === 24
     && r.replaced[0].number === 10 && r.replaced.at(-1).number === 33);
  ck('…and the record links end to end', linksHold(snap.blocks));
}

test('an unanswered height stops the walk there, and the next tick resumes it');
{
  const canon = chain(1, 10, 'x');
  const snap = { blocks: recordOf(chain(1, 10, 'o', 7)), transactions: [], finalityCheckedTo: 4 };
  let down = true;
  const { getBlock: inner } = node(canon);
  const getBlock = async (n, full) => (down && n === 7 ? { __err: 'timeout' } : inner(n, full));
  const r1 = await reconcileFinalized(snap, { finalized: 9, getBlock, seen: new Set() });
  ck('the walk stops at the height the node did not answer', r1.stoppedAt === 7
     && snap.finalityCheckedTo === 6);
  down = false;
  const r2 = await reconcileFinalized(snap, { finalized: 9, getBlock, seen: new Set() });
  ck('the next call resumes at that height and replaces 7–9', r2.replaced.map((x) => x.number).join() === '7,8,9'
     && snap.finalityCheckedTo === 9);
}

test('a snapshot that predates the field starts at the finalized height, asking nothing');
{
  const snap = { blocks: recordOf(chain(1, 10, 'x')), transactions: [] };
  const { getBlock, calls } = node(chain(1, 10, 'x'));
  const r = await reconcileFinalized(snap, { finalized: 7, getBlock, seen: new Set() });
  ck('it records the finalized height and makes no call', r.initialized === true
     && snap.finalityCheckedTo === 7 && calls.length === 0);
}

/** The case pass two exists for: T was replayed in orphaned block 6, and the canonical chain
 *  holds it at `at` instead. `recordedAbove` says the record already holds that block (the tip
 *  loop recorded it while T was still "seen", so it wrote no row). */
function reinclusion({ at, finalized, recordedTo = 10 }) {
  const T = h('T');
  const canon = chain(1, 12, 'x');
  withTxs(canon, at, [T]);
  withTxs(canon, 6, [h('NEW0')]);
  const recorded = recordOf(chain(1, recordedTo, 'o', 5))
    .map((b) => (b.number >= 7 || (at === 5 ? false : b.number === 5) ? recordOf(canon)[b.number - 1] : b));
  recorded[5].transactions = [T];                 // the orphaned 6 held T, and T was replayed there
  if (at === 5) recorded[4].transactions = [];    // the orphaned 5 did not hold it
  const snap = { blocks: recorded, transactions: [traced(T, 6)], finalityCheckedTo: 4 };
  return { T, canon, snap, seen: new Set([T]) };
}
const rowsOf = (snap, t) => snap.transactions.filter((x) => x.txHash === t);

test('re-included LOWER: T orphaned at 6, canonical at 5, both re-checked in one walk');
{
  const { T, canon, snap, seen } = reinclusion({ at: 5, finalized: 8 });
  const was6 = snap.blocks.find((b) => b.number === 6)?.hash;
  const r = await reconcileFinalized(snap, { finalized: 8, getBlock: node(canon).getBlock, seen });
  const rows = rowsOf(snap, T);
  ck('T keeps exactly one row, at its canonical height 5', rows.length === 1 && rows[0].blockNumber === 5);
  const now6 = snap.blocks.find((b) => b.number === 6);
  ck('the canonical block swapped in at 6 names the one it replaced (`replaces`, S5-BLOCK-REPLACES); a block the pass kept names none',
     typeof was6 === 'string' && now6?.hash !== was6 && now6?.replaces === was6
     && snap.blocks.filter((b) => b.number !== 6 && b.number !== 5).every((b) => !('replaces' in b)));
  ck('…recorded as re-included, and seen again', r.reincluded.some((x) => x.txHash === T && x.block === 5)
     && seen.has(T));
}

test('re-included in a block the record already holds, above finality (9)');
{
  const { T, canon, snap, seen } = reinclusion({ at: 9, finalized: 8 });
  const r = await reconcileFinalized(snap, { finalized: 8, getBlock: node(canon).getBlock, seen });
  const rows = rowsOf(snap, T);
  ck('T gets its row at 9, where the record places it', rows.length === 1 && rows[0].blockNumber === 9
     && rows[0].txIndexInBlock === 0);
  ck('CONTROL: the orphaned 6 still loses its row (it is dropped, not moved in place)',
     r.droppedRows.some((d) => d.txHash === T));
}

test('a re-inclusion whose block cannot be fetched is kept and finished next tick');
{
  const { T, canon, snap, seen } = reinclusion({ at: 9, finalized: 8 });
  const { getBlock: inner } = node(canon);
  let down = true;
  const getBlock = async (n, full) => (down && n === 9 ? { __err: 'timeout' } : inner(n, full));
  await reconcileFinalized(snap, { finalized: 8, getBlock, seen });
  ck('no row yet, and T is pending', rowsOf(snap, T).length === 0
     && (snap.reinclusionPending ?? []).join() === T);
  down = false;
  const r2 = await reconcileFinalized(snap, { finalized: 8, getBlock, seen });
  ck('the next call (nothing new finalized) writes it and clears the pending list',
     rowsOf(snap, T).length === 1 && r2.reincluded.length === 1 && snap.reinclusionPending === undefined);
}

test('CONTROL: a transaction no recorded block lists stays forgotten for the backfill');
{
  const { T, canon, snap, seen } = reinclusion({ at: 11, finalized: 8, recordedTo: 10 });
  const r = await reconcileFinalized(snap, { finalized: 8, getBlock: node(canon).getBlock, seen });
  ck('no row and nothing pending: block 11 is not recorded yet, so the backfill will write it',
     rowsOf(snap, T).length === 0 && !seen.has(T) && r.reinclusionPending.length === 0);
}

test('mutation: lib/finality.mjs without pass two loses the re-included transaction');
{
  const { readFileSync, writeFileSync, rmSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const lib = fileURLToPath(new URL('./lib/finality.mjs', import.meta.url));
  const needle = 'await rowReincluded(snap, report, { getBlock, seen, log, fetchedThisPass });';
  const src = readFileSync(lib, 'utf8');
  const mutant = lib.replace(/finality\.mjs$/, `.finality-mutant2-${process.pid}.mjs`);
  let lost = false;
  if (src.split(needle).length === 2) {
    writeFileSync(mutant, src.replace(needle, ''));
    try {
      const m = await import(mutant);
      const { T, canon, snap, seen } = reinclusion({ at: 5, finalized: 8 });
      await m.reconcileFinalized(snap, { finalized: 8, getBlock: node(canon).getBlock, seen });
      lost = rowsOf(snap, T).length === 0;
    } finally { rmSync(mutant, { force: true }); }
  }
  ck('the mutant leaves T with no row (so the arms above bite)', lost);
}

test('mutation: lib/finality.mjs with its hash comparison disabled keeps the orphan');
{
  // The SHIPPED SOURCE, one needle rewritten, imported from beside the original so its
  // relative imports resolve. The needle must occur exactly once, or the arm tests nothing.
  const { readFileSync, writeFileSync, rmSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const lib = fileURLToPath(new URL('./lib/finality.mjs', import.meta.url));
  const needle = 'if (head.hash === snap.blocks[at].hash)';
  const src = readFileSync(lib, 'utf8');
  const mutant = lib.replace(/finality\.mjs$/, `.finality-mutant-${process.pid}.mjs`);
  let kept = false;
  if (src.split(needle).length === 2) {
    writeFileSync(mutant, src.replace(needle, 'if (true)'));
    try {
      const m = await import(mutant);
      const canon = chain(1, 10, 'x');
      const snap = { blocks: recordOf(chain(1, 10, 'o', 6)), transactions: [], finalityCheckedTo: 4 };
      const r = await m.reconcileFinalized(snap, { finalized: 10, getBlock: node(canon).getBlock, seen: new Set() });
      kept = r.replaced.length === 0 && snap.blocks.some((b) => b.hash !== canon.get(b.number).hash);
    } finally { rmSync(mutant, { force: true }); }
  }
  ck('the mutant replaces nothing and the orphaned blocks stay (so the arms above bite)', kept);
}

// ══ THE BOUNDED TICK (lib/follower-tick.mjs) ═════════════════════════════════════════════
//
// A burst once put 202 candidates in one window at ~3.5 min each, and the follower replayed
// all of them before it polled again: ten hours, ~860 blocks behind. The arms below run the
// follower's tick over a stub chain in FAKE time, through the same library calls
// `follow-chain.mjs` makes (the source arms at the end pin that it makes them): poll, list the
// window newest first (`windowCandidates`), offer the candidates (`runBoundedTick`), defer what
// the tick left (`DeferredCandidates`), and extend the record no further than its ceiling
// (`recordBlocks`). The runtime is a stub that only advances the clock: what is under test is
// WHEN the follower polls and what it records, not what a replay decides.

/** A chain that grows one block every `blockMs` of fake time from `tip0`, `lag` blocks deep. */
function burstChain({ tip0, lag = 25, blockMs = 72_000, txs }) {
  const tipAt = (t) => tip0 + Math.floor(t / blockMs);
  const getBlock = async (n, full) => {
    const list = txs.get(n) ?? [];
    const ans = { hash: h(`b${n}`), archive: { root: h(`a${n}`) },
      header: { totalManaUsed: list.length ? '0x5' : '0x0', lastArchive: { root: h(`a${n - 1}`) },
        globalVariables: { blockNumber: n, timestamp: 1700000000 + n, coinbase: '0x0', gasFees: { feePerL2Gas: '0x1' } } } };
    if (full) ans.body = { txEffects: list.map((t) => ({ txHash: t, revertCode: 0, transactionFee: '0x2' })) };
    return ans;
  };
  return { tipAt, lag, getBlock };
}

/**
 * The follower's loop, in fake time: what `follow-chain.mjs main()` does per tick, with the
 * stub runtime costing `costMs` per candidate. `lib` is the module set (a mutant may replace
 * one). Returns everything a test may ask of the run.
 */
async function follow({ chainOf, costMs, intervalMs = 60_000, deadlineMs, bound, recordedTo, lib }) {
  const { runBoundedTick, windowCandidates, DeferredCandidates, recordBlocks } = lib;
  let t = 0;
  const now = () => t;
  const snap = { blocks: [], transactions: [] };
  for (let n = recordedTo - 2; n <= recordedTo; n++) snap.blocks.push({ number: n, hash: h(`b${n}`), transactions: [] });
  const knownBlocks = new Map(snap.blocks.map((b) => [b.number, b]));
  const seen = new Set();
  const deferred = new DeferredCandidates();
  const ticks = [];
  while (now() < deadlineMs) {
    const tickStartedAt = now();
    const tip = chainOf.tipAt(now());
    const finalized = tip - chainOf.lag;
    const candidates = [];
    for (let n = tip; n > finalized; n--) {
      candidates.push(...windowCandidates(n, await chainOf.getBlock(n, true), seen));
    }
    const offered = [];
    const tick = await runBoundedTick(candidates, async (c) => {
      offered.push(c);
      t += costMs;                                            // the stub runtime's replay
      snap.transactions.push({ ...traced(c.txHash, c.blockNumber, c.txIndexInBlock) });
      seen.add(c.txHash);
    }, { now, startedAt: tickStartedAt, deadline: deadlineMs,
         maxCandidates: bound.maxCandidates, maxMs: bound.maxMs });
    deferred.reached(candidates.slice(0, tick.done));
    deferred.defer(tick.left);
    const highest = Math.max(...snap.blocks.map((b) => b.number));
    const to = deferred.ceiling(tip, finalized);
    const rec = await recordBlocks(snap, { from: highest + 1, to, getBlock: chainOf.getBlock,
                                           seen, knownBlocks, deferred });
    ticks.push({ at: tickStartedAt, tip, finalized, offered, tick, recordHead: rec.head,
                 rowsAfter: new Set(snap.transactions.map((x) => x.txHash)) });
    if (tick.reason === 'deadline') break;
    t += intervalMs;
  }
  return { ticks, snap, deferred };
}

const libs = {
  ...(await import('./lib/finality.mjs')),
  ...(await import('./lib/follower-tick.mjs')),
};
const MIN = 60_000;
/** The production burst, scaled: 25 window blocks of 8 transactions, 3.5 min a candidate. */
function productionBurst() {
  const txs = new Map();
  for (let n = 101; n <= 125; n++) txs.set(n, Array.from({ length: 8 }, (_, i) => h(`B${n}-${i}`)));
  txs.set(140, [h('NEW')]);                  // reaches the tip 18 min into the first tick
  return { chainOf: burstChain({ tip0: 125, txs }), txs };
}
const burstOf = (txs) => [...txs.entries()].filter(([n]) => n <= 125).flatMap(([, l]) => l);
const defaults = libs.parseTickBound({});

test('tick bound: the defaults, and the flags refuse what they cannot read');
{
  ck('defaults: 6 candidates or 20 minutes; "0" disables a bound',
     defaults.maxCandidates === 6 && defaults.maxMs === 20 * MIN
     && libs.parseTickBound({ maxCandidates: '0', maxMin: '0' }).maxMs === 0);
  const refused = (v) => { try { libs.parseTickBound(v); return false; } catch { return true; } };
  ck('a negative, fractional or non-numeric bound is refused',
     refused({ maxCandidates: '-1' }) && refused({ maxMin: '1.5' }) && refused({ maxCandidates: 'abc' }));
}

test('BURST: the follower polls again after the bound, at a block boundary, and sees the new tip');
{
  const { chainOf, txs } = productionBurst();
  const r = await follow({ chainOf, costMs: 3.5 * MIN, deadlineMs: 480 * MIN, bound: defaults,
                           recordedTo: 100, lib: libs });
  const [t1, t2] = r.ticks;
  ck('the first tick is cut by the count bound and the follower polls again',
     t1.tick.reason === 'candidates' && r.ticks.length >= 2);
  ck('BLOCK BOUNDARY: the bound (6) is reached inside block 125, so the tick finishes it (8)',
     t1.tick.done === 8 && t1.offered.every((c) => c.blockNumber === 125)
     && t1.tick.left[0].blockNumber === 124);
  ck('the second poll comes before the old batch is done (8 of 200 offered, not 200)',
     t1.offered.length === 8 && burstOf(txs).length === 200);
  ck('the block that reached the tip during the first tick is the second tick\'s first candidate',
     t2?.offered[0]?.txHash === h('NEW') && t2.offered[0].blockNumber === 140);
  const tickOf = new Map();
  let split = false, order = true;
  r.ticks.forEach((tk, k) => {
    for (const c of tk.offered) {
      if (tickOf.has(c.blockNumber) && tickOf.get(c.blockNumber) !== k) split = true;
      tickOf.set(c.blockNumber, k);
    }
    for (let i = 1; i < tk.offered.length; i++) {
      const [a, b] = [tk.offered[i - 1], tk.offered[i]];
      if (b.blockNumber > a.blockNumber
          || (b.blockNumber === a.blockNumber && b.txIndexInBlock !== a.txIndexInBlock + 1)) order = false;
    }
  });
  ck('no block\'s transactions are split across ticks', !split);
  ck('every tick offers blocks newest first and each block\'s transactions in index order', order);
  const late = r.snap.transactions.filter((x) => x.observedAt);
  ck('the old batch the chain finalized meanwhile gets one row each, saying it was in the window '
     + 'and no tick reached it before it finalized',
     burstOf(txs).every((x) => r.snap.transactions.filter((y) => y.txHash === x).length === 1)
     && late.length === 192 && late.every((x) => x.narrative?.includes(libs.DEFERRED_OBSERVED_AS)
       || JSON.stringify(x).includes('its block finalized before a tick reached it')));
}

test('PROGRESS: after a cut-short tick no progress figure passes the last complete block');
{
  // Slow enough that the cut candidates are still in the window next tick.
  const txs = new Map();
  for (let n = 121; n <= 125; n++) txs.set(n, Array.from({ length: 4 }, (_, i) => h(`P${n}-${i}`)));
  const chainOf = burstChain({ tip0: 125, txs });
  const r = await follow({ chainOf, costMs: 10_000, deadlineMs: 30 * MIN, recordedTo: 100,
                           bound: { maxCandidates: 6, maxMs: 0 }, lib: libs });
  const [t1, t2, t3] = r.ticks;
  ck('the first tick completes blocks 125 and 124 and leaves 123..121',
     t1?.tick.reason === 'candidates' && t1.tick.done === 8 && t1.tick.left.length === 12);
  ck('the record\'s head stops at 120, below the oldest block the tick left — not at its tip '
     + `(${t1.tip})`, t1.recordHead === 120);
  ck('…and no candidate it left has a row, so none is marked as having an outcome',
     t1.tick.left.every((c) => !t1.rowsAfter.has(c.txHash)));
  const left1 = new Set(t1.tick.left.map((c) => c.txHash));
  const again = [...(t2?.offered ?? []), ...(t3?.offered ?? [])].filter((c) => left1.has(c.txHash));
  ck('the next ticks offer every candidate the first one left, once each, still in the window',
     again.length === 12 && new Set(again.map((c) => c.txHash)).size === 12
     && again.every((c) => c.blockNumber > t2?.finalized));
  ck('when the last deferred block completes, the record reaches the tip, and each transaction '
     + 'holds exactly one row, its replay',
     t3?.tick.left.length === 0 && t3?.recordHead === t3.tip
     && [...txs.values()].flat().every((x) => r.snap.transactions.filter((y) => y.txHash === x).length === 1
       && r.snap.transactions.find((y) => y.txHash === x).outcome === 'replayed'));
}

test('DEADLINE: the run deadline is honoured between candidates, inside a tick');
{
  const { chainOf } = productionBurst();
  const r = await follow({ chainOf, costMs: 3.5 * MIN, deadlineMs: 10 * MIN, recordedTo: 100,
                           bound: { maxCandidates: 0, maxMs: 0 }, lib: libs });
  const [t1] = r.ticks;
  ck('with no tick bound, the deadline stops the tick after 3 candidates (0, 3.5, 7 min), '
     + 'inside block 125: the deadline ends the run, so it may',
     r.ticks.length === 1 && t1.tick.reason === 'deadline' && t1.tick.done === 3
     && t1.tick.left[0].blockNumber === 125);
  ck('…and what it left has no row, and the record did not move', t1.recordHead === 100
     && t1.tick.left.every((c) => !t1.rowsAfter.has(c.txHash)));
}

let mutantSeq = 0;
/** Import the shipped `lib/<file>` with one needle rewritten (it must occur exactly once). */
async function mutantOf(file, needle, replacement, use) {
  // A NAME OF ITS OWN: an ES module is cached by URL, and the arms above import their own
  // `finality.mjs` mutants, so a shared name would hand this arm a different mutant.
  const { readFileSync, writeFileSync, rmSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const lib = fileURLToPath(new URL(`./lib/${file}`, import.meta.url));
  const src = readFileSync(lib, 'utf8');
  if (src.split(needle).length !== 2) return null;
  mutantSeq += 1;   // and one per CALL: two mutants of one file would otherwise share a URL
  const mutant = lib.replace(/[^/]+$/, `.${file.replace(/\.mjs$/, '')}-tick-mutant-${process.pid}-${mutantSeq}.mjs`);
  writeFileSync(mutant, src.replace(needle, replacement));
  try { return await use({ ...libs, ...(await import(mutant)) }); }
  finally { rmSync(mutant, { force: true }); }
}

test('mutation: lib/follower-tick.mjs without its in-loop bound replays the burst unbroken');
{
  const red = await mutantOf('follower-tick.mjs',
    "if (maxCandidates > 0 && counted >= maxCandidates) return result('candidates', i + 1);\n"
      + "      if (maxMs > 0 && now() - t0 >= maxMs) return result('time', i + 1);", '',
    async (m) => {
      const { chainOf } = productionBurst();
      const r = await follow({ chainOf, costMs: 3.5 * MIN, deadlineMs: 480 * MIN, bound: defaults,
                               recordedTo: 100, lib: m });
      // The BURST arm's two claims, read off the mutant's run.
      return r.ticks.length === 1 && r.ticks[0].tick.done > 100
        && !r.ticks.some((tk) => tk.offered.some((c) => c.txHash === h('NEW')));
    });
  ck('the mutant polls once, never offers the new tip block, and runs until the deadline', red === true);
}

test('mutation: a ceiling that returns the tip lets the record claim the tick\'s tip');
{
  const red = await mutantOf('finality.mjs',
    'return low === Infinity ? tip : Math.min(tip, low - 1);', 'return tip;',
    async (m) => {
      const txs = new Map();
      for (let n = 121; n <= 125; n++) txs.set(n, Array.from({ length: 4 }, (_, i) => h(`P${n}-${i}`)));
      const r = await follow({ chainOf: burstChain({ tip0: 125, txs }), costMs: 10_000,
                               deadlineMs: 30 * MIN, recordedTo: 100,
                               bound: { maxCandidates: 6, maxMs: 0 }, lib: m });
      const t1 = r.ticks[0];
      return t1.recordHead === t1.tip && t1.tick.left.some((c) => t1.rowsAfter.has(c.txHash));
    });
  ck('the mutant moves the head to the tip and gives the cut candidates rows (so the PROGRESS '
     + 'arm bites)', red === true);
}

test('follow-chain.mjs drives its candidates through the bounded tick');
{
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8')
    .replace(/^[ \t]*\/\/.*$/gm, '');
  ck('it has no unbounded `for (const c of replayable)` and calls `runBoundedTick` with the '
     + 'run deadline and both bounds',
     !/for \(const c of replayable\)/.test(code)
     && /runBoundedTick\(replayable, offerOne, \{[\s\S]{0,120}deadline,[\s\S]{0,120}maxCandidates: tickBound\.maxCandidates, maxMs: tickBound\.maxMs/.test(code));
  ck('it defers what the tick left, records no further than the ceiling, and logs the cut',
     /deferred\.defer\(tick\.left\)/.test(code)
     && /const recordTo = Math\.min\(deferred\.ceiling\(tip, finalized\), unfitLow - 1\);/.test(code)
     && /recordBlocks\(snap, \{\s*from, to: recordTo,/.test(code)
     && /event: 'tick-bounded'[\s\S]{0,80}candidatesDone: tick\.done, candidatesLeft: tick\.left\.length/.test(code));
}

test('follow-chain.mjs end to end (--dry-run, stub node): the cut is on the record');
{
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const txs = new Map([[8, [h('E8a'), h('E8b')]], [9, [h('E9a'), h('E9b')]], [10, [h('E10a'), h('E10b')]]]);
  const c = burstChain({ tip0: 10, lag: 3, txs });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (b) => { body += b; });
    req.on('end', async () => {
      const { id, method, params = [] } = JSON.parse(body);
      let result = null;
      if (method === 'node_getNodeInfo') result = { nodeVersion: 'stub' };
      else if (method === 'node_getBlockNumber') result = params[0] === 'finalized' ? 7 : 10;
      else if (method === 'node_getBlock') result = await c.getBlock(params[0], !!params[1]);
      else if (method === 'node_getTxByHash') result = { txHash: params[0] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'follower-tick-e2e-'));
  const run = (extra) => new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('./follow-chain.mjs', import.meta.url).pathname,
      '--dry-run', '--url', url, '--chain', 'aztec-testnet', '--snapshot', join(dir, 'snap'),
      '--log', join(dir, 'follow.jsonl'), '--interval', '0', '--until', '0', ...extra],
    { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (b) => { err += b; });
    const kill = setTimeout(() => p.kill('SIGKILL'), 30000);
    p.on('exit', (code) => { clearTimeout(kill); resolve({ code, err }); });
  });
  try {
    const bad = await run(['--tick-max-candidates', 'abc', '--deadline-min', '0']);
    ck('an unreadable --tick-max-candidates refuses, exit 2, naming the flag',
       bad.code === 2 && /--tick-max-candidates must be a non-negative whole number/.test(bad.err));
    await run(['--tick-max-candidates', '1', '--deadline-min', '0.02']);
    const events = (await readFile(join(dir, 'follow.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    const cut = events.find((e) => e.event === 'tick-bounded');
    const catches = events.filter((e) => e.event === 'catch').map((e) => e.block);
    ck('the first tick is cut at block 10\'s boundary (2 done, 4 left) and logged as such, and '
       + 'the next poll offers block 9 then 8',
       cut?.reason === 'candidates' && cut.candidatesDone === 2 && cut.candidatesLeft === 4
       && catches.join() === '10,10,9,9,8,8'
       && events.filter((e) => e.event === 'poll').length >= 3);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// ── THE RECORD HOLDS EVERY BLOCK BELOW ITS HEAD, OR STOPS WITH A NAMED GAP ───────────────────
// `recordBlocks` over a node that will not answer for one block. Each tick is what
// `follow-chain.mjs` does (the source arm below pins it): `from` is the highest recorded block + 1.

/** A node over blocks 100..110, one transaction in each of 102..110. `fail` maps
 *  `${n}:${full ? 'body' : 'header'}` to how many more answers fail (Infinity: all of them). */
function gapNode(errText = 'stub: the node did not answer') {
  const canon = chain(100, 110, 'c');
  for (let n = 102; n <= 110; n++) withTxs(canon, n, [h(`G${n}`)]);
  const inner = node(canon);
  const fail = new Map();
  const getBlock = async (n, full) => {
    const k = `${n}:${full ? 'body' : 'header'}`;
    const left = fail.get(k) ?? 0;
    if (left > 0) { fail.set(k, left - 1); return { __err: errText }; }
    return inner.getBlock(n, full);
  };
  return { canon, getBlock, fail };
}
/** Two-tick runs over `gapNode`, with `lib` (a mutant may replace it). */
async function gapRun({ lib, before = () => {}, between = () => {}, attempts = 3, errText }) {
  const nd = gapNode(errText);
  const snap = { blocks: recordOf(new Map([...nd.canon].filter(([n]) => n <= 101))), transactions: [] };
  const knownBlocks = new Map(snap.blocks.map((b) => [b.number, b]));
  const seen = new Set();
  const deferred = new lib.DeferredCandidates();
  const sleeps = [];
  let clock = Date.parse('2026-12-22T00:00:00Z');
  const tick = async (to) => {
    clock += 60_000;
    const highest = Math.max(...snap.blocks.map((b) => b.number));
    return lib.recordBlocks(snap, { from: highest + 1, to, getBlock: nd.getBlock, seen, knownBlocks,
      deferred, attempts, retryMs: 2000, sleep: async (ms) => { sleeps.push(ms); },
      now: () => new Date(clock) });
  };
  before(nd);
  const t1 = await tick(108);
  const gap1 = snap.recordGap ? { ...snap.recordGap } : null;
  const nums1 = new Set(snap.blocks.map((b) => b.number));
  between(nd);
  const t2 = await tick(110);
  const nums = new Set(snap.blocks.map((b) => b.number));
  const contiguousTo = (top) => { for (let n = 100; n <= top; n++) if (!nums.has(n)) return false; return true; };
  return { t1, t2, gap1, gap2: snap.recordGap ?? null, snap, nums, nums1, sleeps,
           contiguous: contiguousTo(t2.head ?? 100), linked: linksHold(snap.blocks),
           row: (n) => snap.transactions.some((t) => t.txHash === h(`G${n}`)),
           block: (n) => snap.blocks.find((b) => b.number === n) };
}

test('CONTROL: every block answers, so the record reaches each tick\'s end with no gap');
{
  const r = await gapRun({ lib: libs });
  ck('tick 1 reaches 108 and tick 2 reaches 110, contiguous and linked, with no gap and no retry',
     r.t1.head === 108 && r.t2.head === 110 && r.t1.gap === null && r.t2.gap === null
     && r.gap1 === null && r.gap2 === null && r.contiguous && r.linked && r.sleeps.length === 0);
  ck('every transaction of 102..110 has a row', [102, 103, 104, 105, 106, 107, 108, 109, 110].every(r.row));
}

test('a block whose header the node never answers stops the record below it, by name');
{
  const r = await gapRun({ lib: libs,
    before: (nd) => nd.fail.set('105:header', 3), between: () => {} });
  ck('tick 1: the head stays at 104; nothing at or above 105 is recorded',
     r.t1.head === 104 && r.t1.gap?.block === 105 && [102, 103, 104].every((n) => r.nums1.has(n))
     && ![105, 106, 107, 108].some((n) => r.nums1.has(n)));
  ck('tick 1: the gap names block 105, block-header-unanswered, after 3 tries, with the node\'s error',
     r.gap1?.block === 105 && r.gap1.reason === 'block-header-unanswered' && r.gap1.attempts === 3
     && /did not answer/.test(r.gap1.error) && r.gap1.firstAt === r.gap1.lastAt);
  ck('tick 1: two pauses between the three tries (2 s, then 4 s)', r.sleeps.join() === '2000,4000');
  ck('tick 2: it resumes at 105 and reaches 110; the gap is cleared',
     r.t2.head === 110 && r.t2.gap === null && r.gap2 === null && r.nums.has(105));
  ck('tick 2: the record is contiguous from 100 and linked, and 105\'s transaction has a row',
     r.contiguous && r.linked && r.row(105) && r.block(105)?.transactions.join() === h('G105'));
}

test('a block whose transaction list the node never answers is not recorded as empty');
{
  const r = await gapRun({ lib: libs, before: (nd) => nd.fail.set('105:body', 3) });
  ck('tick 1: the head stays at 104 and the gap names block 105, block-transactions-unanswered',
     r.t1.head === 104 && r.gap1?.block === 105 && r.gap1.reason === 'block-transactions-unanswered');
  ck('tick 2: block 105 is recorded with its transaction, and the transaction has a row',
     r.t2.head === 110 && r.block(105)?.transactions.join() === h('G105') && r.row(105) && r.contiguous);
}

test('a node that blips is ridden out within the tick: no gap');
{
  const r = await gapRun({ lib: libs, before: (nd) => { nd.fail.set('105:header', 1); nd.fail.set('106:body', 2); } });
  ck('tick 1 reaches 108 with no gap, after one retry for 105 and two for 106',
     r.t1.head === 108 && r.gap1 === null && r.sleeps.join() === '2000,2000,4000' && r.row(105) && r.row(106));
}

test('a gap that persists holds the record across ticks and keeps its first moment');
{
  const r = await gapRun({ lib: libs, before: (nd) => nd.fail.set('105:header', Infinity) });
  ck('tick 2: still at 104, the same gap, its attempts summed (6) and firstAt kept',
     r.t2.head === 104 && r.gap2?.block === 105 && r.gap2.attempts === 6
     && r.gap2.firstAt === r.gap1.firstAt && r.gap2.lastAt > r.gap1.lastAt && !r.nums.has(105));
}

test('fetchBlock counts a thrown call and a bodiless full answer as no answer');
{
  const thrown = await libs.fetchBlock(async () => { throw new TypeError('socket hang up'); }, 7, false,
                                       { attempts: 2, sleep: async () => {} });
  const head7 = { hash: h(1), header: { totalManaUsed: '0x5', globalVariables: { blockNumber: 7 } } };
  const bodiless = await libs.fetchBlock(async () => ({ hash: h(1), header: { globalVariables: { blockNumber: 7 } } }), 7, true,
                                         { attempts: 1, sleep: async () => {}, head: head7 });
  ck('a throw is retried and named; a full answer with no transaction list is no answer',
     thrown.answer === null && thrown.attempts === 2 && /TypeError: socket hang up/.test(thrown.error)
     && bodiless.answer === null && /without a transaction list/.test(bodiless.error));
}

test('mutation: stepping over an unanswered header turns the arms red');
{
  const red = await mutantOf('finality.mjs',
    'if (!got.answer) { gap = noteRecordGap(snap, n, RECORD_GAP_REASONS.header, got, now); break; }',
    'if (!got.answer) continue;',
    async (m) => {
      const r = await gapRun({ lib: m, before: (nd) => nd.fail.set('105:header', 3) });
      return r.t1.head === 108 && r.gap1 === null && !r.nums.has(105) && !r.contiguous && !r.row(105);
    });
  ck('the mutant\'s head passes 105, 105 is never recorded, and its transaction has no row', red === true);
}

test('mutation: stepping over an unanswered transaction list turns the arms red');
{
  const red = await mutantOf('finality.mjs',
    'if (!body.answer) { gap = noteRecordGap(snap, n, RECORD_GAP_REASONS.body, body, now); break; }',
    'if (!body.answer) continue;',
    async (m) => {
      const r = await gapRun({ lib: m, before: (nd) => nd.fail.set('105:body', 3) });
      return r.t1.head === 108 && r.gap1 === null && !r.nums.has(105) && !r.row(105);
    });
  ck('the mutant\'s head passes 105 and 105\'s transaction has no row', red === true);
}

test('follow-chain.mjs resumes at the gap and logs it');
{
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8')
    .replace(/^[ \t]*\/\/.*$/gm, '');
  ck('`from` is the highest recorded block + 1, the gap is logged as record-gap, and a gap-only '
     + 'change is saved',
     /const highest = known\.length \? Math\.max\(\.\.\.known\) : coldStartFrom - 1;/.test(code)
     && /const from = highest \+ 1;/.test(code)
     && /const \{ added, gap \} = await recordBlocks\(snap, \{/.test(code)
     && /event: 'record-gap', block: gap\.block, reason: gap\.reason/.test(code)
     && /\} else if \(gapChanged\) \{\s*await saveSnapshot\(snap\);/.test(code));
}

// ── A BLOCK IS RECORDED ONLY FROM ANSWERS FOR IT (lib/block-answer.mjs) ────────────────────────
const ba = await import('./lib/block-answer.mjs');
const hd = (n, mana = '0x5', hash = h(`b${n}`)) => ({ hash, archive: { root: h(`a${n}`) },
  header: { totalManaUsed: mana, lastArchive: { root: h(`a${n - 1}`) }, globalVariables: { blockNumber: n } } });
const fl = (n, txs, hash = h(`b${n}`)) => ({ ...hd(n, '0x5', hash), body: { txEffects: txs.map((t) => ({ txHash: t })) } });

test('an answer is recorded as block n only when it is FOR block n and consistent with its header');
{
  ck('CONTROL: a header for 7, and its transaction list for 7 with the same hash, are accepted',
     ba.headerAnswerProblem(7, hd(7)) === null && ba.transactionsAnswerProblem(7, hd(7), fl(7, [h('T')])) === null
     && ba.transactionsAnswerProblem(7, hd(7, '0x0'), { ...hd(7, '0x0'), body: { txEffects: [] } }) === null);
  ck('a header for block 8 asked as 7 is refused for that reason', /for block 8, not 7/.test(ba.headerAnswerProblem(7, hd(8)) ?? ''));
  ck('a header with no hash, and one with no totalManaUsed, are refused for those reasons',
     /without a block hash/.test(ba.headerAnswerProblem(7, { ...hd(7), hash: '' }) ?? '')
     && /without totalManaUsed/.test(ba.headerAnswerProblem(7, { ...hd(7), header: { ...hd(7).header, totalManaUsed: undefined } }) ?? ''));
  ck('a transaction list for another block hash is refused for that reason', /for block hash/.test(ba.transactionsAnswerProblem(7, hd(7), fl(7, [h('T')], h('other'))) ?? ''));
  ck('a transaction list for another block number is refused for that reason', /for block 8, not 7/.test(ba.transactionsAnswerProblem(7, hd(7), { ...fl(8, [h('T')]), hash: h('b7') }) ?? ''));
  ck('an EMPTY transaction list for a block that used gas is refused for that reason', /used gas .* no transaction/.test(ba.transactionsAnswerProblem(7, hd(7), fl(7, [])) ?? ''));
  ck('a list entry without a txHash is refused for that reason', /without a txHash/.test(ba.transactionsAnswerProblem(7, hd(7), { ...fl(7, []), body: { txEffects: [{}] } }) ?? ''));
}

test('a transaction list too short, but not empty, is refused: its fees do not sum to the header\'s totalFees');
{
  // The header states totalFees (as the node's block header does), the sum of its transactions' fees.
  const fd = (n, total) => ({ ...hd(n), header: { ...hd(n).header, totalFees: total } });
  const fx = (n, fees, head) => ({ ...head, body: { txEffects: fees.map((f, i) => ({ txHash: h(`F${i}`), transactionFee: f })) } });
  const head = fd(7, '0x6');
  ck('CONTROL: the whole list (fees 1, 2 and 3) summing to totalFees 6 is accepted, and a header without totalFees is checked as before',
     ba.transactionsAnswerProblem(7, head, fx(7, ['0x1', '0x2', '0x3'], head)) === null
     && ba.transactionsAnswerProblem(7, hd(7), fl(7, [h('T')])) === null);
  ck('a list one transaction short (2 of 3, fees 1 and 2) is refused for that reason',
     /a transaction list of 2 whose fees sum to 3, not the header's totalFees 6: a transaction is missing or extra/
       .test(ba.transactionsAnswerProblem(7, head, fx(7, ['0x1', '0x2'], head)) ?? ''));
  ck('an entry with no readable fee, under a header that states totalFees, is refused for that reason',
     /without a readable transactionFee/.test(ba.transactionsAnswerProblem(7, head, fx(7, ['0x1', undefined, '0x3'], head)) ?? '')
     && /totalFees 0xz is not a number/.test(ba.transactionsAnswerProblem(7, fd(7, '0xz'), fx(7, ['0x1'], fd(7, '0xz'))) ?? ''));
  const short = await mutantOf('block-answer.mjs', '    if (sum !== total) {', '    if (false) {',
    async (m) => m.transactionsAnswerProblem(7, head, fx(7, ['0x1', '0x2'], head)));
  ck('mutation: without the sum check the short list is accepted (so the arms above bite)', short === null);
}

test('the follower\'s backfill never records a gas-using block empty, nor another block\'s answer');
{
  const emptyList = await gapRun({ lib: libs, before: (nd) => {
    const g = nd.getBlock; nd.getBlock = async (n, full) => (n === 105 && full ? { ...(await g(n, full)), body: { txEffects: [] } } : g(n, full));
  } });
  ck('an empty list for 105 (which used gas): the record stops at 104, gap block-transactions-unanswered naming the reason, never an empty 105',
     emptyList.t1.head === 104 && emptyList.gap1?.reason === 'block-transactions-unanswered' && /used gas/.test(emptyList.gap1.error)
     && !emptyList.nums1.has(105));
  const wrong = await gapRun({ lib: libs, before: (nd) => {
    const g = nd.getBlock; nd.getBlock = async (n, full) => (n === 105 && !full ? g(106, false) : g(n, full));
  } });
  ck('block 106\'s header answered for 105: the record stops at 104, gap block-header-unanswered naming it',
     wrong.t1.head === 104 && wrong.gap1?.reason === 'block-header-unanswered' && /for block 106, not 105/.test(wrong.gap1.error));
  const other = await gapRun({ lib: libs, before: (nd) => {
    const g = nd.getBlock; nd.getBlock = async (n, full) => (n === 105 && full ? { ...(await g(n, full)), hash: h('forked105') } : g(n, full));
  } });
  ck('a transaction list for another hash of 105: the record stops at 104, naming it',
     other.t1.head === 104 && other.gap1?.reason === 'block-transactions-unanswered' && /for block hash/.test(other.gap1.error));
}

test('the finality re-check never replaces a block from a transaction list that is not its own');
{
  const canon = chain(1, 10, 'f', 6);              // forked from 6: the record holds the 'c' chain
  const recorded = chain(1, 10, 'c');
  withTxs(recorded, 6, [h('OLD6')]);
  withTxs(canon, 6, [h('NEW6')]);
  const run6 = async (lib, answer) => {
    const snap = { blocks: recordOf(recorded), transactions: [traced(h('OLD6'), 6)], finalityCheckedTo: 5 };
    const seen = new Set([h('OLD6')]);
    const inner = node(canon);
    const getBlock = async (n, full) => (n === 6 && full ? answer(await inner.getBlock(n, full)) : inner.getBlock(n, full));
    const rep = await lib.reconcileFinalized(snap, { finalized: 7, getBlock, seen });
    return { rep, snap, kept: snap.transactions.some((t) => t.txHash === h('OLD6')) };
  };
  const noList = await run6(libs, (a) => ({ ...a, body: undefined }));
  ck('a replacement answered with NO transaction list: nothing replaced, the old row kept, asked again (stopped at 6)',
     noList.rep.replaced.length === 0 && noList.kept && noList.rep.stoppedAt === 6);
  const forked = await run6(libs, (a) => ({ ...a, hash: h('elsewhere') }));
  ck('a replacement answered with another block\'s list: nothing replaced, the old row kept', forked.rep.replaced.length === 0 && forked.kept);
  const good = await run6(libs, (a) => a);
  ck('CONTROL: its own list replaces block 6 and re-decides its rows', good.rep.replaced.some((r) => r.number === 6) && !good.kept);
  const red = await mutantOf('finality.mjs',
    'if (!isEmptyBlock(head) && transactionsAnswerProblem(n, head, full)) { report.stoppedAt = n; break; }',
    'if (!isEmptyBlock(head) && (!full || full.__err)) { report.stoppedAt = n; break; }',
    async (m) => { const r = await run6(m, (a) => ({ ...a, body: undefined })); return r.rep.replaced.some((x) => x.number === 6) && !r.kept; });
  ck('mutation: with the old presence-only check, a list-less answer replaces block 6 and drops its row', red === true);
}

test('mutation: each block-answer check, removed, turns its arm red');
{
  const gas = await mutantOf('block-answer.mjs', '  if (!usedNoGas(head) && effects.length === 0) {', '  if (false) {',
    async (m) => m.transactionsAnswerProblem(7, hd(7), fl(7, [])) === null);
  ck('without the gas check an empty list for a gas-using block is accepted', gas === true);
  const hash = await mutantOf('block-answer.mjs', '  if (full.hash !== head.hash) return', '  if (false) return',
    async (m) => m.transactionsAnswerProblem(7, hd(7), fl(7, [h('T')], h('other'))) === null);
  ck('without the hash check another block\'s list is accepted', hash === true);
  const num = await mutantOf('block-answer.mjs', '  if (Number(gv.blockNumber) !== n) return', '  if (false) return',
    async (m) => m.headerAnswerProblem(7, hd(8)) === null);
  ck('without the block-number check another block\'s header is accepted', num === true);
}

// A NODE'S OWN ERROR TEXT IS STORED (`snap.recordGap.error`, the `record-gap` event) and a
// snapshot is published, so it reaches neither with the node's host, address or URL in it
// (Chain-Data-Ingestion §4.9; lib/block-answer.mjs `plain`).
test('a node\'s error text is stored with no host, address or URL in it');
{
  const nodeErr = 'fetch: connect ECONNREFUSED 10.9.8.7:8545 (https://rpc-7.node.example.net/v1) via aztec-node-b:8080';
  const leaks = (s) => /10\.9\.8|example\.net|https:|aztec-node-b/.test(String(s ?? ''));
  const hr = ba.headerAnswerProblem(7, { __err: nodeErr });
  const tr = ba.transactionsAnswerProblem(7, hd(7), { __err: nodeErr });
  ck('the header and the transaction reasons keep what failed (ECONNREFUSED) and drop every host, address and URL',
     /ECONNREFUSED/.test(hr) && /ECONNREFUSED/.test(tr) && !leaks(hr) && !leaks(tr) && /<host>|<url>/.test(hr));
  // An address that straddles the 200-character cut: cut first, and `10.9.8.` is left, which no
  // pattern recognises as an address any more.
  const longErr = `${'x'.repeat(192)} 10.9.8.7:8545 refused`;
  ck('an address across the length cut leaves no fragment of itself (redacted, then cut)',
     !leaks(ba.headerAnswerProblem(7, { __err: longErr })));
  // …and across the redaction's own input cap: a long URL shrinks to `<url>` and would pull a
  // fragment cut at the cap back under the length limit.
  const capErr = `fetch: http://${'a'.repeat(1980)} 10.9.8.7:8545 refused`;   // the cap (2000) falls inside the address
  ck('an address across the redaction\'s input cap leaves no fragment of itself either',
     !/10\.9|8545/.test(ba.headerAnswerProblem(7, { __err: capErr })));
  ck('a host with a non-ASCII letter is redacted whole, not left as a one-label fragment',
     ['rpc.nöde-secret.example.net/v1 refused', 'dial nöde-01:8545 refused'].every((e) => {
       const r = ba.headerAnswerProblem(7, { __err: e });
       return /<host>/.test(r) && !/n.de|secret|example/.test(r);
     }));
  const r = await gapRun({ lib: libs, errText: nodeErr, before: (nd) => nd.fail.set('105:header', 3) });
  ck('the stored gap (snap.recordGap) and the gap the record-gap event logs name block 105 and its reason, '
     + 'and no host, address or URL',
     r.gap1?.block === 105 && r.gap1.reason === 'block-header-unanswered' && /ECONNREFUSED/.test(r.gap1.error)
     && !leaks(r.gap1.error) && r.t1.gap?.block === 105 && !leaks(r.t1.gap.error) && !leaks(JSON.stringify(r.snap)));
  const PLAIN = String.raw`redactNodeRefs(bounded(String(s)).replace(/[^\x20-\x7e]/g, '-')).slice(0, 200)`;
  const unredacted = await mutantOf('block-answer.mjs', PLAIN, String.raw`bounded(String(s)).replace(/[^\x20-\x7e]/g, '-').slice(0, 200)`,
    async (m) => leaks(m.headerAnswerProblem(7, { __err: nodeErr })));
  ck('mutation: without the redaction the reason names the node (so the arms above bite)', unredacted === true);
  const cutFirst = await mutantOf('block-answer.mjs', PLAIN, String.raw`redactNodeRefs(bounded(String(s)).replace(/[^\x20-\x7e]/g, '-').slice(0, 200))`,
    async (m) => leaks(m.headerAnswerProblem(7, { __err: longErr })));
  ck('mutation: cut before the redaction, and a fragment of the address is left', cutFirst === true);
  const capCut = await mutantOf('block-answer.mjs', String.raw`t.slice(0, REDACT_CAP).replace(/\S*$/, '')`, 't.slice(0, REDACT_CAP)',
    async (m) => /10\.9/.test(m.headerAnswerProblem(7, { __err: capErr })));
  ck('mutation: a cap cut that keeps the token it lands in leaves a fragment of the address', capCut === true);
  const qMark = await mutantOf('block-answer.mjs', String.raw`.replace(/[^\x20-\x7e]/g, '-')`, String.raw`.replace(/[^\x20-\x7e]/g, '?')`,
    async (m) => /n\?/.test(m.headerAnswerProblem(7, { __err: 'dial nöde-01:8545 refused' })));
  ck('mutation: a non-ASCII letter made `?` splits the host and leaves a fragment of it', qMark === true);
  // A REASON IS NEVER EMPTY: '' reads as "no problem", and the error would be accepted as an answer.
  const oneToken = 'z'.repeat(2500);
  const fb = await libs.fetchBlock(async () => ({ __err: oneToken }), 7, false, { attempts: 1, sleep: async () => {} });
  ck('a single-token node error longer than the cap is still refused, and keeps its own (hard-cut) text',
     fb.answer === null && /^z{20}/.test(fb.error ?? '') && /^z{20}/.test(ba.headerAnswerProblem(7, { __err: oneToken }) ?? ''));
  ck('an error that redacts to nothing is refused as an unreadable node error, never accepted',
     ba.headerAnswerProblem(7, { __err: '   ' }) === 'an unreadable node error'
     && ba.transactionsAnswerProblem(7, hd(7), { __err: ' ' }) === 'an unreadable node error');
  const noFallback = await mutantOf('block-answer.mjs', 'return atToken.trim() ? atToken : t.slice(0, REDACT_CAP);', 'return atToken;',
    async (m) => m.headerAnswerProblem(7, { __err: oneToken }) === 'an unreadable node error');
  ck('mutation: without the hard-cut fallback a long single-token error loses its own text', noFallback === true);
  const noGuard = await mutantOf('block-answer.mjs', ".slice(0, 200).trim()\n  || 'an unreadable node error';", '.slice(0, 200).trim();',
    async (m) => m.headerAnswerProblem(7, { __err: '   ' }) === '');
  ck('mutation: without the never-empty guard an empty reason is read as "no problem"', noGuard === true);
}

// ── THE RECORDED START (lib/record-start.mjs): set once, never changed silently, never raised ───
const rsLib = await import('./lib/record-start.mjs');
const T0RS = () => new Date('2026-12-22T00:00:00Z');
const rsRecord = (lo, hi) => ({ blocks: recordOf(chain(lo, hi, 'c')), transactions: [] });

// A RecordStartRefused FOR ITS STATED REASON: the class AND a message matching `why`.
const refusedRS = (f, why) => { try { f(); return false; } catch (e) { return e?.name === 'RecordStartRefused' && why.test(e.message); } };

test('the recorded start is set ONCE, only by the explicit initialisation, and never again');
{
  const snap = rsRecord(100, 105);
  const set = rsLib.initialiseRecordStart(snap, 100, { now: T0RS });
  ck('an existing record, initialised at its lowest block 100: existing-record, history uncovered',
     set.block === 100 && set.setFrom === 'existing-record' && set.history === 'uncovered'
     && rsLib.recordStartProblems(snap.recordStart).length === 0);
  ck('a second initialisation is refused for that reason (already states one)',
     refusedRS(() => rsLib.initialiseRecordStart(snap, 100), /already states a recorded start/));
  ck('an initialisation at a block other than the record\'s lowest (101) is refused for that reason',
     refusedRS(() => rsLib.initialiseRecordStart(rsRecord(100, 105), 101), /lowest block is 100, not 101/));
  ck('an initialisation of a record with no block is refused for that reason',
     refusedRS(() => rsLib.initialiseRecordStart({ blocks: [], transactions: [] }, 7), /holds no block yet/));
  const cold = rsRecord(7, 9);
  const c = rsLib.initialiseRecordStart(cold, 7, { now: T0RS, setFrom: 'cold-start' });
  ck('a cold start whose record begins at the named block 7: set, cold-start', c.block === 7 && c.setFrom === 'cold-start');
  ck('a record that lost the field (a wipe, or a deleted field) is REFUSED, not set again',
     refusedRS(() => rsLib.requireRecordStart({ blocks: recordOf(chain(100, 105, 'c')), transactions: [] }), /never set again/));
  ck('a malformed recordStart on the record is refused for that reason',
     refusedRS(() => rsLib.requireRecordStart({ blocks: [], recordStart: { block: 'x' } }), /recordStart is malformed/));
}

test('nothing changes the recorded start silently');
{
  const snap = rsRecord(100, 105);
  rsLib.initialiseRecordStart(snap, 100, { now: T0RS });
  const kept = rsLib.keptRecordStart(snap);
  ck('CONTROL: unchanged passes', !refusedRS(() => rsLib.assertRecordStartKept(snap, kept), /./));
  snap.recordStart.block = 101;
  ck('a silent RAISE (100 -> 101) is refused for that reason', refusedRS(() => rsLib.assertRecordStartKept(snap, kept), /changed without an explicit operation/));
  snap.recordStart.block = 99;
  ck('a silent LOWER (100 -> 99) is refused too, for that reason', refusedRS(() => rsLib.assertRecordStartKept(snap, kept), /changed without an explicit operation/));
}

test('lowering is explicit: a reason, a lower block, and the record holding every block between');
{
  const mk = () => { const s = rsRecord(100, 105); rsLib.initialiseRecordStart(s, 100, { now: T0RS }); return s; };
  // HELD: the record also holds 98..99, so the held-blocks check passes and only the guard under
  // test can refuse; each refusal is asserted for its own reason.
  const held = () => { const s = mk(); s.blocks.push(...recordOf(chain(98, 99, 'c'))); return s; };
  ck('no reason, over HELD blocks 98..99: refused for that reason',
     refusedRS(() => rsLib.lowerRecordStart(held(), 98, { reason: ' ' }), /needs a reason/));
  ck('not below the start (100, 101): refused for that reason; it is never raised',
     refusedRS(() => rsLib.lowerRecordStart(held(), 100, { reason: 'r' }), /is not below the recorded start 100; it is never raised/)
     && refusedRS(() => rsLib.lowerRecordStart(held(), 101, { reason: 'r' }), /is not below the recorded start 100; it is never raised/));
  ck('below genesis (0): refused for that reason', refusedRS(() => rsLib.lowerRecordStart(held(), 0, { reason: 'r' }), /is not a block number >= 1/));
  ck('blocks 98..99 not held: refused for that reason', refusedRS(() => rsLib.lowerRecordStart(mk(), 98, { reason: 'r' }), /does not hold blocks 98, 99/));
  const s = mk();
  s.blocks.push(...recordOf(chain(98, 99, 'c')));
  const e = rsLib.lowerRecordStart(s, 98, { reason: 'imported 98..99', now: T0RS });
  ck('with 98..99 held: lowered to 98, the entry logged in lowered[], and the new value is what is kept',
     s.recordStart.block === 98 && e.from === 100 && e.to === 98 && s.recordStart.lowered.length === 1
     && rsLib.recordStartProblems(s.recordStart).length === 0
     && !refusedRS(() => rsLib.assertRecordStartKept(s, rsLib.keptRecordStart(s)), /./));
}

test('the history below the start is marked complete only over REVIEWED seals that agree, reach genesis and link to its root');
{
  const canon = chain(1, 105, 'c');
  const G = canon.get(1).header.lastArchive.root;                       // block 1's parent: the genesis root
  const S = (lo, hi) => `${String(lo).padStart(32, '0')}${String(hi).padStart(32, '0')}`;
  const hist = (lo, hi, extra = {}) => ({ name: `h-${lo}-${hi}`, sealSha256: S(lo, hi), expectedSha256: S(lo, hi),
    snap: { blocks: recordOf(new Map([...canon].filter(([n]) => n >= lo && n <= hi))) }, ...extra });
  const mk = () => { const s = { blocks: recordOf(new Map([...canon].filter(([n]) => n >= 100))), transactions: [] };
                     rsLib.initialiseRecordStart(s, 100, { now: T0RS }); return s; };
  const mark = (hs, root = G) => rsLib.markHistoryComplete(mk(), hs, { now: T0RS, genesisArchiveRoot: root });
  ck('no history: refused for that reason', refusedRS(() => mark([]), /needs at least one sealed --history/));
  ck('no genesis archive root given: refused for that reason',
     refusedRS(() => rsLib.markHistoryComplete(mk(), [hist(1, 99)], { now: T0RS }), /needs the chain's genesis archive root/));
  ck('a history with no reviewed seal given: refused for that reason', refusedRS(() => mark([hist(1, 99, { expectedSha256: null })]), /no reviewed seal sha256/));
  ck('a history whose seal is not the reviewed one: refused for that reason',
     refusedRS(() => mark([hist(1, 99, { expectedSha256: 'f'.repeat(64) })]), /is not the reviewed/));
  const fork50 = hist(40, 60); fork50.snap.blocks = fork50.snap.blocks.map((b) => (b.number === 50 ? { ...b, hash: h('fork50') } : b));
  ck('two histories that disagree about block 50: refused for that reason (never the first one taken)',
     refusedRS(() => mark([hist(1, 60), fork50, hist(61, 99)]), /disagree about block 50/));
  ck('histories missing block 50: refused for that reason', refusedRS(() => mark([hist(1, 49), hist(51, 99)]), /do not hold blocks 50/));
  const forked = hist(1, 99); forked.snap.blocks = forked.snap.blocks.map((b) => (b.number === 99 ? { ...b, archiveRoot: h('fork99') } : b));
  ck('a history whose block 99 does not link to the start block 100: refused for that reason', refusedRS(() => mark([forked]), /block 100 does not link/));
  ck('block 1 not linked to the stated genesis root: refused for that reason', refusedRS(() => mark([hist(1, 99)], h('ee')), /does not link to the genesis archive root/));
  const s = mk();
  rsLib.markHistoryComplete(s, [hist(1, 60), hist(55, 99)], { now: T0RS, genesisArchiveRoot: G });
  ck('1..60 + 55..99 (agreeing overlap), reviewed, linked to 100 and to genesis: complete, the sets, seals and root recorded, continuity from genesis',
     s.recordStart.history === 'complete' && s.recordStart.historySets.join() === 'h-1-60,h-55-99'
     && s.recordStart.historySeals.join() === `${S(1, 60)},${S(55, 99)}` && s.recordStart.genesisArchiveRoot === G
     && rsLib.continuityFrom(s.recordStart) === 1 && rsLib.recordStartProblems(s.recordStart).length === 0);
}

test('a history that holds the start block too must hold the SAME block as the record');
{
  const canon = chain(1, 105, 'c');
  const G = canon.get(1).header.lastArchive.root;
  const S = '9'.repeat(64);
  const hist100 = (hash100) => ({ name: 'h-1-100', sealSha256: S, expectedSha256: S,
    snap: { blocks: recordOf(new Map([...canon].filter(([n]) => n <= 100)))
      .map((b) => (b.number === 100 && hash100 ? { ...b, hash: hash100 } : b)) } });
  const mk = () => { const s = { blocks: recordOf(new Map([...canon].filter(([n]) => n >= 100))), transactions: [] };
                     rsLib.initialiseRecordStart(s, 100, { now: T0RS }); return s; };
  ck('a history whose block 100 (the start) has another hash than the record\'s, all links intact: refused for that reason, naming it',
     refusedRS(() => rsLib.markHistoryComplete(mk(), [hist100(h('other100'))], { now: T0RS, genesisArchiveRoot: G }),
               /history h-1-100 disagrees with the record about the start block 100/));
  const ok100 = mk();
  rsLib.markHistoryComplete(ok100, [hist100(null)], { now: T0RS, genesisArchiveRoot: G });
  ck('CONTROL: a history holding the same block 100 as the record is accepted: complete', ok100.recordStart.history === 'complete');
  const kept = await mutantOf('record-start.mjs', '  if (theirs && !same(theirs, start)) {', '  if (false) {', async (m) => {
    const s = { blocks: recordOf(new Map([...canon].filter(([n]) => n >= 100))), transactions: [] };
    m.initialiseRecordStart(s, 100, { now: T0RS });
    try { m.markHistoryComplete(s, [hist100(h('other100'))], { now: T0RS, genesisArchiveRoot: G }); return s.recordStart.history; }
    catch { return 'refused'; }
  });
  ck('mutation: without the comparison the disagreeing history marks the record complete (so the arms above bite)', kept === 'complete');
}

test('mutation: the recorded start\'s guards, each removed, turn an arm red');
{
  const reinit = await mutantOf('record-start.mjs', '  if (snap.recordStart !== undefined) {\n    throw new RecordStartRefused(`the record already states',
    '  if (false) {\n    throw new RecordStartRefused(`the record already states', async (m) => {
      const s = rsRecord(100, 105); m.initialiseRecordStart(s, 100, { now: T0RS });
      try { m.initialiseRecordStart(s, 100); return true; } catch { return false; }
    });
  ck('without the once-only check a record\'s start is initialised again', reinit === true);
  const notLowest = await mutantOf('record-start.mjs', '  if (low !== n) throw new RecordStartRefused(', '  if (false) throw new RecordStartRefused(', async (m) => {
    try { const s = rsRecord(100, 105); m.initialiseRecordStart(s, 101); return s.recordStart.block === 101; } catch { return false; }
  });
  ck('without the lowest-block check a start is initialised above the record\'s lowest block', notLowest === true);
  const absent = await mutantOf('record-start.mjs', '  if (snap.recordStart === undefined) {\n    throw new RecordStartRefused(\'the record states no recorded start',
    '  if (false) {\n    throw new RecordStartRefused(\'the record states no recorded start', async (m) => {
      // The arm asserts the REASON: with the refusal removed, the record is refused for another
      // one (malformed), or not at all; either way the arm's assertion no longer holds.
      try { m.requireRecordStart({ blocks: recordOf(chain(100, 105, 'c')) }); return true; } catch (e) { return !/never set again/.test(e.message); }
    });
  ck('without the absent-start refusal a wiped record is no longer refused for that reason', absent === true);
  const silent = await mutantOf('record-start.mjs', '  if (now !== kept) {', '  if (false) {', async (m) => {
    const s = rsRecord(100, 105); m.initialiseRecordStart(s, 100, { now: T0RS }); const kept = m.keptRecordStart(s);
    s.recordStart.block = 101;
    try { m.assertRecordStartKept(s, kept); return true; } catch { return false; }
  });
  ck('without the kept-start comparison a silent raise is saved', silent === true);
  const lowered = await mutantOf('record-start.mjs',
    '  for (let n = to; n < rs.block && missing.length < 10; n++) if (!held.has(n)) missing.push(n);', '', async (m) => {
      const s = rsRecord(100, 105); m.initialiseRecordStart(s, 100, { now: T0RS });
      try { m.lowerRecordStart(s, 98, { reason: 'r' }); return s.recordStart.block === 98; } catch { return false; }
    });
  ck('without the held-blocks check the start is lowered over blocks the record does not hold', lowered === true);
  const linked = await mutantOf('record-start.mjs',
    '    if (!b.parentArchiveRoot || !prev.archiveRoot || b.parentArchiveRoot !== prev.archiveRoot) {\n      throw new RecordStartRefused(`block ${n} does not link',
    '    if (false) {\n      throw new RecordStartRefused(`block ${n} does not link', async (m) => {
      const canon = chain(1, 105, 'c');
      const s = { blocks: recordOf(new Map([...canon].filter(([n]) => n >= 100))), transactions: [] };
      m.initialiseRecordStart(s, 100, { now: T0RS });
      const hs = { name: 'f', snap: { blocks: recordOf(new Map([...canon].filter(([n]) => n < 100))).map((b) => (b.number === 99 ? { ...b, archiveRoot: h('fork99') } : b)) } };
      const G = canon.get(1).header.lastArchive.root;
      hs.sealSha256 = hs.expectedSha256 = 'a'.repeat(64);
      try { m.markHistoryComplete(s, [hs], { now: T0RS, genesisArchiveRoot: G }); return s.recordStart.history === 'complete'; } catch { return false; }
    });
  ck('without the link check a forked history marks the start complete', linked === true);
  const markWith = async (needle, repl, edit) => mutantOf('record-start.mjs', needle, repl, async (m) => {
    const canon = chain(1, 105, 'c');
    const G = canon.get(1).header.lastArchive.root;
    const s = { blocks: recordOf(new Map([...canon].filter(([n]) => n >= 100))), transactions: [] };
    m.initialiseRecordStart(s, 100, { now: T0RS });
    const hs = [{ name: 'a', sealSha256: 'a'.repeat(64), expectedSha256: 'a'.repeat(64),
                  snap: { blocks: recordOf(new Map([...canon].filter(([n]) => n < 100))) } }];
    const opts = { now: T0RS, genesisArchiveRoot: G };
    edit(hs, opts);
    try { m.markHistoryComplete(s, hs, opts); return s.recordStart.history === 'complete'; } catch { return false; }
  });
  ck('without the reviewed-seal check a history whose seal was never reviewed marks the start complete',
     (await markWith('    if (x.sealSha256 !== x.expectedSha256) {', '    if (false) {', (hs) => { hs[0].expectedSha256 = 'b'.repeat(64); })) === true);
  ck('without the disagreement check the first of two conflicting histories is taken',
     (await markWith('      if (prior && !same(prior, b)) {', '      if (false) {', (hs) => {
       hs.push({ ...hs[0], name: 'b', snap: { blocks: hs[0].snap.blocks.map((b) => (b.number === 50 ? { ...b, hash: h('x50') } : b)) } });
     })) === true);
  // Each lowering guard, removed: the arm asserting its reason no longer holds (the call passes,
  // or is refused for another reason).
  const lowerGuard = async (needle, to, reason, why) => mutantOf('record-start.mjs', needle, needle.replace(/^(\s*)if \((.*)\) (?=throw)/, '$1if (false) '), async (m) => {
    const s = rsRecord(100, 105); m.initialiseRecordStart(s, 100, { now: T0RS }); s.blocks.push(...recordOf(chain(98, 99, 'c')));
    try { m.lowerRecordStart(s, to, { reason }); return true; } catch (e) { return !why.test(e.message); }
  });
  ck('without the reason check the start is lowered with no reason',
     (await lowerGuard("  if (typeof reason !== 'string' || !reason.trim()) throw", 98, ' ', /needs a reason/)) === true);
  ck('without the not-below check a "lowering" to the start itself is no longer refused for that reason',
     (await lowerGuard('  if (!(to < rs.block)) throw', 100, 'r', /is not below the recorded start/)) === true);
  ck('without the block-number check a lowering to 0 is no longer refused for that reason',
     (await lowerGuard('  if (!isBlock(to)) throw', 0, 'r', /is not a block number/)) === true);
  ck('without the histories\' missing-block check, histories missing block 50 are no longer refused for that reason',
     (await mutantOf('record-start.mjs', '  for (let n = GENESIS_BLOCK; n < rs.block && missing.length < 10; n++) if (!byNumber.has(n)) missing.push(n);', '', async (m) => {
       const canon = chain(1, 105, 'c');
       const s = { blocks: recordOf(new Map([...canon].filter(([n]) => n >= 100))), transactions: [] };
       m.initialiseRecordStart(s, 100, { now: T0RS });
       const hs = [{ name: 'a', sealSha256: 'a'.repeat(64), expectedSha256: 'a'.repeat(64),
                     snap: { blocks: recordOf(new Map([...canon].filter(([n]) => n < 100 && n !== 50))) } }];
       try { m.markHistoryComplete(s, hs, { now: T0RS, genesisArchiveRoot: canon.get(1).header.lastArchive.root }); return true; }
       catch (e) { return !/do not hold blocks 50/.test(e.message); }
     })) === true);
  ck('without the genesis-root check block 1 need not link to the genesis root',
     (await markWith('  if (first.parentArchiveRoot !== genesisArchiveRoot) {', '  if (false) {', (hs, opts) => { opts.genesisArchiveRoot = h('ee'); })) === true);
}

test('follow-chain.mjs sets the start only by --initialise-record-start, refuses a record without one, and changes it only by flag');
{
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  ck('saveSnapshot checks the kept start first; a record with no start dies without the flag; the flag initialises an existing record or names a cold start; lowering and marking come only from their flags',
     /async function saveSnapshot\(s\) \{\s*assertPublishableProvenance\(s, [^\n]*\n\s*assertRecordStartKept\(s, keptStart\);/.test(code)
     && /const initArg = arg\('initialise-record-start', undefined\);/.test(code)
     && /if \(initArg === undefined\) \{\s*die\('the record states no recorded start/.test(code)
     && /initialiseRecordStart\(snap, Number\(initArg\), \{ setFrom: 'existing-record' \}\)/.test(code)
     && /initialiseRecordStart\(snap, coldStartFrom, \{ setFrom: 'cold-start' \}\)/.test(code)
     && /requireRecordStart\(snap\);/.test(code)
     && /const from = highest \+ 1;/.test(code) && !/ensureRecordStart/.test(code)
     && /arg\('lower-record-start', undefined\)/.test(code) && /lowerRecordStart\(snap, Number\(lowerTo\), \{ reason: arg\('record-start-reason', ''\) \}\)/.test(code)
     && /flag\('mark-history-complete'\)/.test(code) && /markHistoryComplete\(snap, histories, \{ genesisArchiveRoot: arg\('genesis-archive-root', null\) \}\)/.test(code)
     && (code.match(/keptStart = keptRecordStart\(snap\);/g) ?? []).length === 2);
}

// ── --initialise-record-start IS SINGLE USE ─────────────────────────────────────────────────────
// Left in the unit after its first run, the flag was a no-op only until the record was wiped:
// then it started a new record from N by itself. A run that still carries it once the record
// states a start is refused, whatever N it names, so the operator removes it after its first use.
test('--initialise-record-start is single use: a run that still carries it once the start is set is refused');
{
  const set = () => { const s = rsRecord(100, 105); rsLib.initialiseRecordStart(s, 100, { now: T0RS }); return s; };
  ck('the flag naming the SAME block as the set start (what used to be a no-op) is refused: single use, remove it',
     refusedRS(() => rsLib.assertInitialiseFlagSpent(set(), '100'), /is single use, and this record's start was set already \(block 100\): remove the flag from the unit/));
  ck('the flag naming another block is refused for the same reason',
     refusedRS(() => rsLib.assertInitialiseFlagSpent(set(), '97'), /is single use, .*remove the flag from the unit/));
  ck('CONTROL: no flag on a record with a start passes, and the flag on a record with no start passes (it is the initialisation)',
     !refusedRS(() => rsLib.assertInitialiseFlagSpent(set(), undefined), /./)
     && !refusedRS(() => rsLib.assertInitialiseFlagSpent(rsRecord(100, 105), '100'), /./));
  const left = await mutantOf('record-start.mjs', '  if (initArg === undefined || snap.recordStart === undefined) return;',
    '  return;', async (m) => { try { m.assertInitialiseFlagSpent(set(), '100'); return true; } catch { return false; } });
  ck('mutation: without the check a left-over flag on a set record passes (so the arms above bite)', left === true);
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  ck('follow-chain.mjs refuses the left-over flag right after requireRecordStart, with its own exit 78, and the old no-op comparison is gone',
     /requireRecordStart\(snap\);\s*try \{ assertInitialiseFlagSpent\(snap, initArg\); \} catch \(e\) \{ console\.error\(`follow-chain: \$\{e\.message\}`\); process\.exit\(78\); \}/.test(code)
     && !/it is set once`\)/.test(code));
}

// ── THE LOWERING'S REASON IS PUBLISHED, SO IT IS REDACTED ──────────────────────────────────────
test('--record-start-reason is stored redacted: no host, address or URL, and none cut in half');
{
  const lowerWith = (reason, lib = rsLib) => {
    const s = rsRecord(100, 105); lib.initialiseRecordStart(s, 100, { now: T0RS });
    s.blocks.push(...recordOf(chain(98, 99, 'c')));
    return lib.lowerRecordStart(s, 98, { reason, now: T0RS }).reason;
  };
  const named = lowerWith('imported 98..99 from node-07.example.org:8545, 10.9.8.7:8080 and https://rpc.example.net/v1');
  ck(`a reason naming a host:port, an address and a URL is stored with none of them (stored: ${named})`,
     !/node-07|example|10\.9\.8\.7|rpc\./.test(named) && /<host>/.test(named) && /<url>/.test(named) && /^imported 98\.\.99 from /.test(named));
  const straddle = lowerWith(`${'a'.repeat(190)} node-07.example.org:8545 was the source`);
  ck('a host that straddles the 200-character cut is redacted before the cut, not left half there',
     !/node-0|node-07\.ex/.test(straddle) && straddle.length <= 200);
  ck('CONTROL: a plain reason is stored as given', lowerWith('imported 98..99 from the sealed history') === 'imported 98..99 from the sealed history');
  const raw = await mutantOf('record-start.mjs', 'reason: redactedReason(reason.trim()) };', 'reason: plain(reason.trim()) };',
    async (m) => lowerWith('imported 98..99 from node-07.example.org:8545', m));
  ck('mutation: without the redaction the stored reason names the node (so the arms above bite)', /node-07\.example\.org/.test(raw ?? ''));
}

// ── A ROW SAVED FOR A PROPOSED BLOCK THAT A REORG REPLACED BEFORE ITS HEIGHT WAS RECORDED ──────
// The follower writes a transaction's row while the block is still PROPOSED (follow-chain.mjs,
// the replay loop), and records that height later in the tick (`recordBlocks`). If a reorg
// replaces the block in between, the backfill records the NEW block. Unless it drops the rows
// naming that height that the new block does not list, and re-places a transaction whose row
// names another height, every re-verify then refuses the record (row-not-in-block,
// transaction-row-missing) and the site stops publishing until somebody repairs it by hand.
// The arms run the backfill as the follower does and then the very check re-verify applies
// (site-publish.mjs `assertBlockContinuity`) over the record.
const { assertBlockContinuity } = await import('./site-publish.mjs');
/** Blocks 100..104 recorded (no transactions). Rows the follower wrote while 105..107 were
 *  PROPOSED: K (index 0) and P (index 1) of the old 105, R of the old 106, U of the old 107. The
 *  canonical 105 lists K, Q and R (R moved down from 106; P left; Q is new), 106 lists P, 107 U. */
function staleRowCase({ rLowRecorded = false } = {}) {
  const canon = chain(100, 107, 'c');
  withTxs(canon, 105, [h('K'), h('Q'), h('R')]);
  withTxs(canon, 106, [h('P')]);
  withTxs(canon, 107, [h('U')]);
  if (rLowRecorded) withTxs(canon, 104, [h('R')]);
  // Recorded as the backfill records them (`blockRow`, with totalManaUsed), so the continuity
  // check reads them as it reads the follower's own record.
  const recorded = (n) => ({ ...libs.blockRow(n, canon.get(n)), transactions: [...canon.get(n).txs] });
  const snap = { blocks: [100, 101, 102, 103, 104].map(recorded),
                 transactions: [traced(h('K'), 105, 0), traced(h('P'), 105, 1), traced(h('U'), 107, 0),
                                ...(rLowRecorded ? [traced(h('R'), 104, 0)] : [traced(h('R'), 106, 0)])] };
  const knownBlocks = new Map(snap.blocks.map((b) => [b.number, b]));
  const seen = new Set(snap.transactions.map((t) => t.txHash));
  return { nd: node(canon), snap, knownBlocks, seen };
}
async function staleRowRun(lib, opts) {
  const c = staleRowCase(opts);
  const logged = [];
  // No `finalized`: every moved row is placed late. The window case has its own arms below.
  const rec = (from, to) => lib.recordBlocks(c.snap, { from, to, getBlock: c.nd.getBlock, seen: c.seen,
    knownBlocks: c.knownBlocks, deferred: new lib.DeferredCandidates(), log: (e) => logged.push(e) });
  const t1 = await rec(105, 105);
  const upTo = (top) => ({ blocks: c.snap.blocks.filter((b) => b.number <= top),
                           transactions: c.snap.transactions.filter((t) => t.blockNumber <= top) });
  const why = (top) => { try { assertBlockContinuity(upTo(top), 100); return 'holds'; } catch (e) { return e?.reason ?? String(e); } };
  const after105 = why(105);
  const rows1 = new Map([h('K'), h('P'), h('Q'), h('R'), h('U')].map((t) => [t, rowsOf(c.snap, t)]));
  const seenP1 = c.seen.has(h('P'));
  const t2 = await rec(106, 107);
  return { c, t1, t2, logged, after105, after107: why(107), rows1, seenP1 };
}

test('a row saved for block 105, then a different 105 recorded: the record still passes re-verify\'s check');
{
  const r = await staleRowRun(libs);
  const [K, P, Q, R, U] = [h('K'), h('P'), h('Q'), h('R'), h('U')];
  ck('the row for P, which the recorded 105 does not list, is dropped, and P may be placed again',
     r.rows1.get(P).length === 0 && r.seenP1 === false);
  ck('R, whose row named 106, has exactly one row, in 105 at its index there, placed late with a reason that says a reorg moved it',
     r.rows1.get(R).length === 1 && r.rows1.get(R)[0].blockNumber === 105 && r.rows1.get(R)[0].txIndexInBlock === 2
     && r.rows1.get(R)[0].outcome !== 'replayed' && r.rows1.get(R)[0].reason.includes(libs.REORGED_OBSERVED_AS)
     && !r.rows1.get(R)[0].reason.includes('already below the replayable window'));
  ck('CONTROL: K, listed by the recorded 105 at the index of its row, keeps its replayed row; Q gets a row in 105',
     r.rows1.get(K).length === 1 && r.rows1.get(K)[0].outcome === 'replayed' && r.rows1.get(K)[0].container === `ct/${K}.ct`
     && r.rows1.get(Q).length === 1 && r.rows1.get(Q)[0].blockNumber === 105);
  ck('CONTROL: the row for U, at the still unrecorded 107, is not touched by recording 105',
     r.rows1.get(U).length === 1 && r.rows1.get(U)[0].blockNumber === 107 && r.rows1.get(U)[0].outcome === 'replayed');
  ck(`the record 100..105 passes the continuity check re-verify applies (it says: ${r.after105})`, r.after105 === 'holds');
  ck('the backfill reports and logs what it dropped and re-placed, by transaction and height',
     JSON.stringify(r.t1.droppedRows) === JSON.stringify([{ txHash: P, blockNumber: 105, why: 'not-listed' }])
     && JSON.stringify(r.t1.replacedRows) === JSON.stringify([{ txHash: R, from: 106, to: 105 }])
     && r.logged.some((e) => e.event === 'record-row-dropped' && e.tx === P && e.block === 105)
     && r.logged.some((e) => e.event === 'record-row-replaced' && e.tx === R && e.from === 106 && e.block === 105));
  ck(`P, recorded later in 106, gets its row there, and U keeps its own; 100..107 passes the check (it says: ${r.after107})`,
     rowsOf(r.c.snap, P).length === 1 && rowsOf(r.c.snap, P)[0].blockNumber === 106
     && rowsOf(r.c.snap, U).length === 1 && rowsOf(r.c.snap, U)[0].outcome === 'replayed' && r.after107 === 'holds');
}

test('CONTROL: a row at another height that a RECORDED block lists is left to the finality re-check');
{
  const r = await staleRowRun(libs, { rLowRecorded: true });
  const R = h('R');
  ck('R\'s row stays in the recorded 104 that lists it; the backfill writes no second row and moves nothing',
     r.rows1.get(R).length === 1 && r.rows1.get(R)[0].blockNumber === 104 && r.rows1.get(R)[0].outcome === 'replayed'
     && (r.t1.replacedRows ?? []).length === 0);
}

test('mutation: without the drop, or without the re-place, re-verify refuses the record');
{
  const noDrop = await mutantOf('finality.mjs', '        if (why) {\n          droppedRows.push(',
    '        if (false) {\n          droppedRows.push(', (m) => staleRowRun(m));
  ck('without the drop the record 100..105 is refused for row-not-in-block (so the arms above bite)',
     noDrop?.after105 === 'row-not-in-block');
  const noMove = await mutantOf('finality.mjs', 'if (at && at.blockNumber !== n && !listedBy(at.blockNumber, eff.txHash)) {',
    'if (false) {', (m) => staleRowRun(m));
  ck('without the re-place the record 100..105 is refused for transaction-row-missing (so the arms above bite)',
     noMove?.after105 === 'transaction-row-missing');
}

test('a transaction a reorg moved into a block still IN THE WINDOW is replayed there, never written off');
{
  // The same case with finalized 100: 105 is in the window. R (moved down from 106) must not get a
  // late row; it is deferred, the record stops below 105, and the next poll replays it in 105.
  const run = async (lib) => {
    const c = staleRowCase();
    const deferred = new lib.DeferredCandidates();
    const rec = (from, to) => lib.recordBlocks(c.snap, { from, to, getBlock: c.nd.getBlock, seen: c.seen,
      knownBlocks: c.knownBlocks, deferred, finalized: 100 });
    const t1 = await rec(105, 107);
    const head1 = Math.max(...c.snap.blocks.map((b) => b.number));
    const r1 = rowsOf(c.snap, h('R'));
    const cont = (top) => { try { assertBlockContinuity({ blocks: c.snap.blocks.filter((b) => b.number <= top),
      transactions: c.snap.transactions.filter((t) => t.blockNumber <= top) }, 100); return 'holds'; } catch (e) { return e?.reason ?? String(e); } };
    const after1 = cont(head1);
    // THE NEXT POLL, as follow-chain makes it: the window lists R in 105 (it is not seen), the tick
    // replays it there, and the backfill then records 105 from the ceiling the deferral held down.
    const listedAgain = lib.windowCandidates(105, await c.nd.getBlock(105, true), c.seen).map((x) => x.txHash);
    c.snap.transactions.push(traced(h('R'), 105, 2)); c.seen.add(h('R')); deferred.reached([{ txHash: h('R') }]);
    const t2 = await rec(head1 + 1, deferred.ceiling(107, 100));
    return { t1, head1, r1, after1, deferred, listedAgain, t2, c, after2: cont(105) };
  };
  const r = await run(libs);
  const R = h('R');
  ck(`with 105 in the window the record stops below it (head ${r.head1}), R gets no late row and is deferred at 105, and 100..104 passes the check (${r.after1})`,
     r.head1 === 104 && r.r1.length === 0 && JSON.stringify(r.t1.deferredByReorg) === JSON.stringify([{ txHash: R, blockNumber: 105 }])
     && r.after1 === 'holds');
  ck('the next poll lists R in 105 again, and once it is replayed there 105 is recorded with R\'s REPLAYED row; 100..105 passes the check',
     r.listedAgain.includes(R) && rowsOf(r.c.snap, R).length === 1 && rowsOf(r.c.snap, R)[0].outcome === 'replayed'
     && rowsOf(r.c.snap, R)[0].blockNumber === 105 && r.c.knownBlocks.has(105) && r.after2 === 'holds');
  const noDefer = await mutantOf('finality.mjs', 'if (moved.length && deferred && Number.isInteger(finalized) && n > finalized) {',
    'if (false) {', (m) => run(m));
  ck('mutation: without the deferral R is written off with a late row while 105 is in the window (so the arms above bite)',
     noDefer?.head1 === 107 && noDefer?.r1.length === 1 && noDefer?.r1[0].outcome !== 'replayed');
}

test('a row kept for block n must be AT ITS INDEX in the recorded n');
{
  // K's row was written at index 0 of the old 105; the recorded 105 lists Q first, then K.
  const canon = chain(100, 105, 'c');
  withTxs(canon, 105, [h('Q'), h('K')]);
  const recorded = (n) => ({ ...libs.blockRow(n, canon.get(n)), transactions: [...canon.get(n).txs] });
  const snap = { blocks: [100, 101, 102, 103, 104].map(recorded), transactions: [traced(h('K'), 105, 0)] };
  const seen = new Set([h('K')]);
  const t = await libs.recordBlocks(snap, { from: 105, to: 105, getBlock: node(canon).getBlock, seen,
    knownBlocks: new Map(snap.blocks.map((b) => [b.number, b])), deferred: new libs.DeferredCandidates() });
  const k = rowsOf(snap, h('K'));
  ck('K\'s replayed row at index 0 is dropped as other-index, and K is placed again at index 1',
     JSON.stringify(t.droppedRows) === JSON.stringify([{ txHash: h('K'), blockNumber: 105, why: 'other-index' }])
     && k.length === 1 && k[0].txIndexInBlock === 1 && k[0].outcome !== 'replayed');
}

test('follow-chain.mjs passes its log and the finalized tip to the backfill');
{
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  ck('the follower\'s recordBlocks call passes `log` and `finalized`, so a moved row is logged and replayed while in the window',
     /recordBlocks\(snap, \{\s*from, to: recordTo,[\s\S]{0,200}?\n\s*seen, knownBlocks, deferred, heartbeat, log, finalized,\s*\}\)/.test(code));
}

test('a replay a reorg moved, that the new block does not list, no longer holds the record below its height');
{
  const fin = await import('./lib/finality.mjs');
  const d = new fin.DeferredCandidates();
  const M = h('MOVED'), K = h('KEPT');
  d.defer([{ txHash: M, blockNumber: 106 }, { txHash: K, blockNumber: 106 }]);
  const before = d.ceiling(110, 100);
  const unfit = d.notListed(106, null);
  const released = d.notListed(106, new Set([K]));
  ck('the block at its height listing it no longer: released (and only it), and the ceiling is no longer held by it; an unfit answer releases nothing',
     before === 105 && unfit.length === 0 && released.join() === M && d.has(K) && !d.has(M) && d.ceiling(110, 100) === 105
     && d.notListed(106, new Set()).join() === K && d.ceiling(110, 100) === 110);
  const hd = (n, mana = '0x1') => ({ hash: h(`B${n}`), header: { globalVariables: { blockNumber: n }, totalManaUsed: mana } });
  ck('listedInAnswer: an empty block lists nothing, a missing header is unfit (null)',
     fin.listedInAnswer(7, hd(7, '0x0'), null)?.size === 0 && fin.listedInAnswer(7, null, null) === null);
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  ck('follow-chain asks, for every window height with an answer, which deferred candidates it no longer lists',
     /for \(const tx of deferred\.notListed\(n, listedInAnswer\(n, head, full\)\)\)/.test(code)
     && code.indexOf('deferred.notListed(n,') < code.indexOf('candidates.push(...windowBlockCandidates('));
}

test('the rows a tick replayed are saved before a dropped group\'s held folder is removed, and a failed removal ends nothing');
{
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  const save = code.indexOf('if (unsaved && !dryRun) {');
  const discard = code.indexOf('try { await discardHeldBlocks(snapDir, droppedHashes); }');
  ck('the save of `unsaved` comes first, and the removal is inside try, said as held-discard-failed',
     save > 0 && discard > save && /catch \(e\) \{\s*log\(\{ event: 'held-discard-failed'/.test(code.slice(discard))
     && !/\n\s*if \(!dryRun\) await discardHeldBlocks\(/.test(code));
}

// 23 → 24 (L6): the backfilled canonical rows carry no retired `not-first-in-block`.
// 24 → 46: the bounded tick (lib/follower-tick.mjs) — the flags, a burst in fake time (re-poll,
// block boundary, the new tip seen first, order kept), progress held below a block a tick
// left, the run deadline inside a tick, two source mutants, follow-chain's wiring by source,
// and the cut on its own log end to end.
// 46 → 61: the record holds every block below its head, or stops with a named gap — a control,
// an unanswered header and an unanswered transaction list (each held, named, then resumed), a
// blip ridden out, a persisting gap, fetchBlock's own answers, two source mutants and
// follow-chain's resume-and-log wiring by source.
// 61 → 80: the recorded start (lib/record-start.mjs) — set once, never changed silently, lowered
// only explicitly over held blocks, marked complete only over linked histories to genesis, three
// source mutants and follow-chain's wiring by source.
// 80 → 87: the recorded start is set only by the explicit initialisation, never again (a wiped
// record or a deleted field is refused), each refusal asserted for its reason, three more mutants.
// 87 → 104: a block is recorded only from answers FOR it, consistent with its header
// (lib/block-answer.mjs): seven unit arms, three backfill arms (an empty list for a gas-using
// block, another block's header, another hash's list), the finality re-check never replacing a
// block from a list that is not its own (two arms, a control, a mutant), three block-answer mutants.
// 112 → 116: four more source mutants (the lowering's reason, not-below and block-number checks,
// and the histories' missing-block check), and every RecordStartRefused asserted for its reason.
// 104 → 112: marking the history complete needs REVIEWED seals that agree, reaching genesis and
// linking to its stated root: five more refusals asserted for their reasons, three more mutants.
test('totalFees on a REAL block with several transactions (mainnet 103964, public chain data)');
await guarded(2, async () => {
  // fixtures/chain-answers/aztec-mainnet: the node's two answers for block 103964, unchanged. A
  // mismatch here would stop the follower for good on every busy block, so the rule is checked on
  // real answers, not only on the stub chain's.
  const { readFileSync } = await import('node:fs');
  const fx = (f) => JSON.parse(readFileSync(new URL(`../../fixtures/chain-answers/aztec-mainnet/${f}`, import.meta.url), 'utf8'));
  const head = fx('103964-header.json'), full = fx('103964-with-tx.json');
  const n = 103964;
  ck('the real header and its five-transaction list are accepted as block 103964 (their fees sum to totalFees)',
     full.body.txEffects.length === 5 && ba.headerAnswerProblem(n, head) === null && ba.transactionsAnswerProblem(n, head, full) === null);
  const short = { ...full, body: { ...full.body, txEffects: full.body.txEffects.slice(1) } };
  ck('the same list with one transaction removed is refused, for the fee sum',
     /fees sum to .* not the header's totalFees/.test(ba.transactionsAnswerProblem(n, head, short) ?? ''));
});

// ── A REORG OF A HEIGHT ALREADY RECORDED, STILL ABOVE FINALITY (the window) ───────────────────
// The record reaches the proposed tip, so a reorg can replace a block the record already holds,
// above the finalized tip. The finality re-check only reaches it once it has finalized (a lag of
// up to 33 blocks seen on 2026-12-16), and meanwhile the window replays the NEW block's
// transactions: their rows name a height whose recorded block does not list them, and every
// re-verify refuses the record (row-not-in-block) until then.
//
// THE SHAPE (lib/finality.mjs `PendingReplacements`): the record's head never moves back (the site
// refuses a lower head with prevGeneration, f0119af0), so the block is SWAPPED IN PLACE, and only
// once every transaction it lists has its row: until then the new block's rows are held aside, the
// old block and its rows stay as recorded, and the tick does not save in between. Its candidates go
// first in the tick, so they complete together. Then the swap: the new block at the same height,
// the old block's rows it does not list (at that index, from that block) dropped, the held rows
// added, all of it logged. The site's own rule for replaced blocks sees it (the height map names
// the new hash). A tick cut short drops the held rows; the next poll finds the same replacement.
//
// A ROW IS FROM ITS BLOCK, A ROW REPLAYED ON ANOTHER BLOCK AT THE SAME HEIGHT AND INDEX: a row now names the HASH of the
// block its replay ran on (`blockHash`, from the candidate). A row is kept only when that hash is
// the recorded block's; otherwise it is replayed again (in the window) or written as a late row
// that says why (below it). A row from before this field has no hash: never a silent match. At
// finality it is adopted (`blockHashAdopted: 'at-finality'`, logged) when it was observed at or
// after the recorded block's timestamp; observed BEFORE it, it ran on another block and is replaced.
const rwLib = await import('./lib/finality.mjs');
/** 100 finalized; 100..107 recorded on fork 'c'; rows for 106 (A at 0, B at 1) and 107 (C) carry
 *  the hashes of the recorded blocks. The node now has fork 'x' from 106: 106 lists B then D. */
function windowReorgCase({ recordTo = 107, nodeTo = 107, new106 = [h('B'), h('D')] } = {}) {
  const old = chain(100, recordTo, 'c');
  withTxs(old, 106, [h('A'), h('B')]);
  if (recordTo >= 107) withTxs(old, 107, [h('C')]);
  const now = chain(100, nodeTo, 'x', 106);
  if (new106.length) withTxs(now, 106, new106);
  if (nodeTo >= 107) withTxs(now, 107, [h('C')]);
  const recorded = (n) => ({ ...libs.blockRow(n, old.get(n)), transactions: [...old.get(n).txs] });
  const withHash = (t, n) => ({ ...t, blockHash: old.get(n).hash });
  const heights = []; for (let n = 100; n <= recordTo; n++) heights.push(n);
  const snap = { blocks: heights.map(recorded), finalityCheckedTo: 100,
                 transactions: [withHash(traced(h('A'), 106, 0), 106), withHash(traced(h('B'), 106, 1), 106),
                                ...(recordTo >= 107 ? [withHash(traced(h('C'), 107, 0), 107)] : [])] };
  const knownBlocks = new Map(snap.blocks.map((b) => [b.number, b]));
  const seen = new Set(snap.transactions.map((t) => t.txHash));
  return { old, now, nd: node(now), snap, knownBlocks, seen };
}
const contHolds = (snap) => { try { assertBlockContinuity(snap, 100); return 'holds'; } catch (e) { return e?.reason ?? String(e); } };

test('a replaced block is swapped in place: a recorded block above finality that the node replaced is found by the window');
await guarded(3, async () => {
  const c = windowReorgCase();
  const head = await c.nd.getBlock(106, false), full = await c.nd.getBlock(106, true);
  const r = rwLib.recordedReplacement(c.knownBlocks, 106, head, full);
  ck('the window names the replacement of the recorded 106: the old hash, the new, the new list',
     r?.n === 106 && r.was === c.old.get(106).hash && r.now === c.now.get(106).hash
     && JSON.stringify(r.row.transactions) === JSON.stringify([h('B'), h('D')]));
  ck('CONTROL: a recorded block the node still has (105) and a height not recorded (108) are no replacement',
     rwLib.recordedReplacement(c.knownBlocks, 105, await c.nd.getBlock(105, false), await c.nd.getBlock(105, true)) === null
     && rwLib.recordedReplacement(c.knownBlocks, 108, { hash: h('x108'), header: { globalVariables: { blockNumber: 108 } } }, null) === null);
  ck('an answer that is not for block 106 is no replacement (lib/block-answer.mjs)',
     rwLib.recordedReplacement(c.knownBlocks, 106, { ...head, header: { ...head.header, globalVariables: { blockNumber: 105 } } }, full) === null);
});

/** One poll and tick as follow-chain.mjs makes them, at lib level: replacements opened, the
 *  candidates ordered, each replayed candidate's row routed (held, or to the record), install. */
async function windowReorgTick(lib, { replay = (cand) => traced(cand.txHash, cand.blockNumber, cand.txIndexInBlock), cutAfter = Infinity, caseOpts = {}, c: given = null, tip = null } = {}) {
  // `c` and `tip`: a LATER poll on the same record, the node's tip where it is then.
  const c = given ?? windowReorgCase(caseOpts);
  const logged = [];
  const pending = new lib.PendingReplacements();
  const candidates = [];
  for (let n = tip ?? caseOpts.nodeTo ?? 107; n > 100; n--) {
    const head = await c.nd.getBlock(n, false), full = await c.nd.getBlock(n, true);
    const rep = lib.recordedReplacement(c.knownBlocks, n, head, full);
    if (rep) pending.open(rep, { snap: c.snap, seen: c.seen });
    candidates.push(...lib.windowCandidates(n, full, c.seen));
  }
  // as the follower: what needs no replay is installed before the tick
  const installedBeforeTick = pending.installComplete(c.snap, { seen: c.seen, knownBlocks: c.knownBlocks, log: (e) => logged.push(e) });
  const ordered = pending.orderFirst(candidates);
  const savedStates = [];
  let done = 0;
  for (const cand of ordered) {
    if (done >= cutAfter) break;
    const row = { ...replay(cand), blockHash: cand.blockHash };
    if (pending.takesRow(row)) pending.addRow(row); else c.snap.transactions.push(row);
    c.seen.add(cand.txHash); done++;
    // after each replay the follower installs what is complete (all pending blocks or none)
    pending.installComplete(c.snap, { seen: c.seen, knownBlocks: c.knownBlocks, log: (e) => logged.push(e) });
    // a save the follower would make mid-tick: only while nothing is held
    if (pending.size === 0) savedStates.push(contHolds(c.snap));
  }
  pending.discardIncomplete({ seen: c.seen, log: (e) => logged.push(e) });
  return { c, ordered, logged, savedStates, after: contHolds(c.snap), pending, installedBeforeTick };
}

test('a replaced block is swapped in place: the replaced 106 is swapped IN PLACE once its transactions have rows, and the record passes re-verify');
await guarded(7, async () => {
  const r = await windowReorgTick(rwLib);
  const b106 = r.c.snap.blocks.find((b) => b.number === 106);
  const heads = r.c.snap.blocks.map((b) => b.number);
  // The fork starts at 106, so 107 was replaced too (its parent is the new 106): both are pending,
  // and both are installed together or not at all, or the link between them would break.
  ck('the replaced blocks\' candidates come first, lowest block first, in index order: B, D (106), then C (107)',
     r.ordered.slice(0, 3).map((x) => x.txHash).join() === [h('B'), h('D'), h('C')].join());
  ck('the record holds the NEW 106 and 107 at the same heights, the head is still 107, and no height was removed',
     b106?.hash === r.c.now.get(106).hash && r.c.snap.blocks.find((b) => b.number === 107)?.hash === r.c.now.get(107).hash
     && Math.max(...heads) === 107 && heads.length === 8);
  ck('A (only in the old 106) has no row, and B and D each have exactly one row, in the new 106, with its hash',
     rowsOf(r.c.snap, h('A')).length === 0
     && [h('B'), h('D')].every((t) => rowsOf(r.c.snap, t).length === 1 && rowsOf(r.c.snap, t)[0].blockNumber === 106
       && rowsOf(r.c.snap, t)[0].blockHash === r.c.now.get(106).hash));
  ck('B\'s row from the OLD 106 (same height, other block, index 1 there and 0 now) was dropped and B replayed again',
     rowsOf(r.c.snap, h('B'))[0].txIndexInBlock === 0);
  ck(`the record 100..107 passes the continuity check re-verify applies (it says: ${r.after})`, r.after === 'holds');
  ck('the swap is logged with the old and the new hash and what it dropped and added: no record changes silently',
     r.logged.some((e) => e.event === 'window-reorg-replaced' && e.block === 106 && e.was === r.c.old.get(106).hash
       && e.now === r.c.now.get(106).hash && e.droppedRows === 2 && e.addedRows === 2));
  ck('every state the tick could have saved passes the check: nothing is saved while the new 106 is half done',
     r.savedStates.length > 0 && r.savedStates.every((s) => s === 'holds'));
  ck('the new 106 names the block it replaced (`replaces`, S5-BLOCK-REPLACES), so the archive takes it at a height it holds',
     r.c.snap.blocks.find((b) => b.number === 106)?.replaces === r.c.old.get(106).hash
     && !('replaces' in (r.c.snap.blocks.find((b) => b.number === 105) ?? {})));
});

test('a replaced block is swapped in place: a tick cut short before 106 is complete leaves the record as it was, and drops the held rows');
await guarded(2, async () => {
  const r = await windowReorgTick(rwLib, { cutAfter: 1 });
  ck('the old 106 and its rows are still recorded, and the record passes the check',
     r.c.snap.blocks.find((b) => b.number === 106)?.hash === r.c.old.get(106).hash
     && rowsOf(r.c.snap, h('A')).length === 1 && r.after === 'holds');
  // B was the one candidate reached: its new row was held, then dropped. Its row from the old 106
  // stays (the old 106 is still recorded), but B is unseen, so the next poll offers it again.
  // B keeps its old row, so it is seen as the rows say; the NEXT poll's replacement offers it again.
  const next = await windowReorgTick(rwLib, { c: r.c, cutAfter: 0 });
  ck('the held row is dropped, B keeps only its old row (seen, as its row says), the next poll offers B again, and the drop is logged',
     r.c.seen.has(h('B')) && rowsOf(r.c.snap, h('B')).length === 1
     && rowsOf(r.c.snap, h('B'))[0].blockHash === r.c.old.get(106).hash
     && next.ordered.some((x) => x.txHash === h('B') && x.blockNumber === 106)
     && r.logged.some((e) => e.event === 'window-reorg-held-rows-dropped' && e.block === 106));
});

test('swap in place, mutations: without the completeness check, or without the swap, re-verify refuses the record');
await guarded(2, async () => {
  const noComplete = await mutantOf('finality.mjs', '    if (!complete) return null;', '    void complete;',
    (m) => windowReorgTick(m));
  ck('installing before every new transaction has its row, a mid-tick save shows transaction-row-missing (so the arms above bite)',
     noComplete?.savedStates.includes('transaction-row-missing') === true);
  const noSwap = await mutantOf('finality.mjs', '      snap.blocks[at] = p.row;', '      void p.row;', (m) => windowReorgTick(m));
  ck('without the swap the record is refused after the tick (so the arms above bite)', noSwap?.after !== 'holds');
});

test('a replaced block is swapped in place: the tick bound never ends a tick between two replaced blocks');
await guarded(1, async () => {
  const { runBoundedTick } = await import('./lib/follower-tick.mjs');
  const cands = [{ txHash: 'a', blockNumber: 106 }, { txHash: 'b', blockNumber: 107 }, { txHash: 'c', blockNumber: 105 }];
  const pendingSet = new Set([106, 107]);
  const t = await runBoundedTick(cands, async () => {}, { maxCandidates: 1, maxMs: 0, now: () => 0,
    together: (a, b) => a.blockNumber === b.blockNumber || (pendingSet.has(a.blockNumber) && pendingSet.has(b.blockNumber)) });
  ck('with a bound of one candidate, 106 and 107 (both replaced) are done together and the tick ends before 105',
     t.done === 2 && t.left.length === 1 && t.left[0].blockNumber === 105 && t.reason === 'candidates');
});

test('a replaced block is swapped in place: a swap that would not link (the record\'s head 108 above the node\'s new tip 107) is NOT installed');
await guarded(3, async () => {
  const r = await windowReorgTick(rwLib, { caseOpts: { recordTo: 108, nodeTo: 107 } });
  const b = (n) => r.c.snap.blocks.find((x) => x.number === n);
  ck('106 and 107 stay the old blocks with their rows, the record still links, and the refusal is logged at 108',
     b(106).hash === r.c.old.get(106).hash && b(107).hash === r.c.old.get(107).hash && r.after === 'holds'
     && rowsOf(r.c.snap, h('A')).length === 1 && rowsOf(r.c.snap, h('D')).length === 0
     && r.logged.some((e) => e.event === 'window-reorg-not-installed' && e.brokenAt === 108)
     && !r.logged.some((e) => e.event === 'window-reorg-replaced'));
  ck('...and the held rows are dropped at the tick\'s end (logged), so nothing half done is kept',
     r.pending.size === 0 && r.logged.some((e) => e.event === 'window-reorg-held-rows-dropped'));
  const m = await mutantOf('finality.mjs', '    const breakAt = chainAfter.find(', '    const breakAt = false && chainAfter.find(',
    async (lib) => (await windowReorgTick(lib, { caseOpts: { recordTo: 108, nodeTo: 107 } })).after);
  ck('mutation: without the link check the swap is installed and the record breaks at 108 (so the arm above bites)',
     m !== null && m !== 'holds');
});

test('a replaced block is swapped in place: a swap held because it would not link ends by itself, and a long hold is on the report');
await guarded(3, async () => {
  // The node's fork reaches 108 but its tip is first seen at 107: poll one cannot link (108 is the
  // old one), poll two (tip 108) reads the whole fork and installs it.
  const one = await windowReorgTick(rwLib, { caseOpts: { recordTo: 108, nodeTo: 108 }, tip: 107 });
  const two = await windowReorgTick(rwLib, { c: one.c, tip: 108 });
  const b = (n) => two.c.snap.blocks.find((x) => x.number === n);
  ck('poll one holds (not installed, logged); poll two, the tip past the record\'s head, installs 106-108 and the record links',
     one.logged.some((e) => e.event === 'window-reorg-not-installed') && one.c.old.get(106).hash !== one.c.now.get(106).hash
     && [106, 107, 108].every((n) => b(n).hash === two.c.now.get(n).hash) && two.after === 'holds'
     && two.logged.filter((e) => e.event === 'window-reorg-replaced').length === 3);
  const ev = []; let st = null;
  for (let tip = 107; tip <= 150; tip++) st = rwLib.trackHeldReplacement(st, { blocks: [106, 107], brokenAt: 108 }, tip, (e) => ev.push(e));
  ck(`held from tip 107 to 150: on the state every poll (forBlocks 43), logged as long ONCE at ${rwLib.HELD_LONG_BLOCKS} blocks`,
     st?.forBlocks === 43 && ev.filter((e) => e.event === 'window-reorg-held-long').length === 1
     && ev.find((e) => e.event === 'window-reorg-held-long')?.forBlocks === rwLib.HELD_LONG_BLOCKS);
  const end = rwLib.trackHeldReplacement(st, null, 151, (e) => ev.push(e));
  ck('...and when nothing is held any more the state ends, logged with how long it lasted',
     end === null && ev.at(-1)?.event === 'window-reorg-held-ended' && ev.at(-1).forBlocks === 44);
});

test('a replaced block is swapped in place: a tick that drops a held replacement leaves `seen` as the rows say');
await guarded(2, async () => {
  const r = await windowReorgTick(rwLib, { cutAfter: 0 });
  const withRow = [...new Set(r.c.snap.transactions.map((t) => t.txHash))].sort();
  ck('every transaction with a row is seen again (B, whose row is the old 106\'s, too), and D (no row) is not',
     JSON.stringify([...r.c.seen].sort()) === JSON.stringify(withRow) && r.c.seen.has(h('B')) && !r.c.seen.has(h('D')));
  const m = await mutantOf('finality.mjs', '        if (hasRow.has(tx)) seen.add(tx); else seen.delete(tx);', '        seen.delete(tx);',
    async (lib) => (await windowReorgTick(lib, { cutAfter: 0 })).c.seen.has(h('B')));
  ck('mutation: a discard that only forgets leaves B unseen with its row (so the arm above bites)', m === false);
});

test('a replaced block is swapped in place: a replaced block that needs no replay (the new 106 is empty) is installed before the tick');
await guarded(2, async () => {
  const r = await windowReorgTick(rwLib, { caseOpts: { recordTo: 106, nodeTo: 106, new106: [] } });
  const b106 = r.c.snap.blocks.find((x) => x.number === 106);
  ck('the new, empty 106 is in place before any replay, and the old 106\'s rows (A, B) are gone, logged',
     r.installedBeforeTick?.[0]?.number === 106 && r.installedBeforeTick[0].droppedRows === 2 && r.ordered.length === 0
     && b106.hash === r.c.now.get(106).hash && b106.transactions.length === 0
     && rowsOf(r.c.snap, h('A')).length === 0 && rowsOf(r.c.snap, h('B')).length === 0
     && r.logged.some((e) => e.event === 'window-reorg-replaced' && e.block === 106));
  ck('...and the record passes re-verify\'s check', r.after === 'holds');
});

test('a row is from its block: a row from before the hash field at a REPLACED final height is dropped, logged, and its block keeps no transaction without a row');
await guarded(2, async () => {
  // The record's 105 (fork 'c') listed E, with a row from before the hash field, observed after
  // the canonical 105's timestamp; the node's 105 (fork 'x') lists E at the same index.
  const old = chain(100, 106, 'c'); withTxs(old, 105, [h('E')]);
  const now = chain(100, 106, 'x', 105); withTxs(now, 105, [h('E')]);
  const recorded = (n) => ({ ...libs.blockRow(n, old.get(n)), transactions: [...old.get(n).txs] });
  const ts = now.get(105).header.globalVariables.timestamp * 1000;
  const snap = { provenance: { chain: 'aztec-testnet' }, blocks: [100, 101, 102, 103, 104, 105, 106].map(recorded), finalityCheckedTo: 104,
                 transactions: [{ ...traced(h('E'), 105, 0), observedAt: new Date(ts + 5000).toISOString() }] };
  const logged = [];
  await rwLib.reconcileFinalized(snap, { finalized: 106, getBlock: node(now).getBlock, seen: new Set([h('E')]), log: (e) => logged.push(e) });
  const e = rowsOf(snap, h('E'));
  const { REDECIDE_SELECTIONS } = await import('./lib/redecided-set.mjs');
  ck('not adopted by the timestamp: dropped, logged naming chain, height, index and transaction, and E gets a late row naming the new 105 that the re-decision `store-unasked` picks (no trace until then)',
     e.length === 1 && e[0].outcome !== 'replayed' && e[0].blockHash === now.get(105).hash && e[0].blockHashAdopted === undefined
     && REDECIDE_SELECTIONS['store-unasked'].pick(e[0]) === true
     && logged.some((x) => x.event === 'row-replayed-on-another-block' && x.chain === 'aztec-testnet' && x.tx === h('E')
       && x.block === 105 && x.index === 0 && x.redecide === 'store-unasked'));
  // the site's rowlessPublished case: a final recorded block listing a transaction with no row at it
  const rowless = snap.blocks.filter((b) => b.number <= 106)
    .flatMap((b) => b.transactions.map((t, i) => [b.number, t, i]))
    .filter(([n, t, i]) => snap.transactions.filter((r) => r.txHash === t && r.blockNumber === n && r.txIndexInBlock === i).length !== 1);
  ck('every transaction a final recorded block lists has exactly one row at its index there (no rowlessPublished)', rowless.length === 0);
});

test('a row is from its block: a row from before the hash field at ANOTHER INDEX of the final block is not adopted');
await guarded(1, async () => {
  const c = chain(100, 106, 'c'); withTxs(c, 105, [h('G'), h('F')]);
  const recorded = (n) => ({ ...libs.blockRow(n, c.get(n)), transactions: [...c.get(n).txs] });
  const ts105 = c.get(105).header.globalVariables.timestamp * 1000;
  const snap = { blocks: [100, 101, 102, 103, 104, 105].map(recorded), finalityCheckedTo: 104,
                 transactions: [{ ...traced(h('F'), 105, 0), observedAt: new Date(ts105 + 5000).toISOString() },
                                { ...traced(h('G'), 105, 1), observedAt: new Date(ts105 + 5000).toISOString() }] };
  const logged = [];
  await rwLib.reconcileFinalized(snap, { finalized: 105, getBlock: node(c).getBlock, seen: new Set([h('F'), h('G')]), log: (e) => logged.push(e) });
  const f = rowsOf(snap, h('F'));
  ck('F (listed at 1, its row says 0) gets a late row at 1 with the block\'s hash, not an adoption; logged',
     f.length === 1 && f[0].txIndexInBlock === 1 && f[0].outcome !== 'replayed' && f[0].blockHashAdopted === undefined
     && f[0].blockHash === c.get(105).hash && logged.some((e) => e.event === 'row-replayed-on-another-block' && e.tx === h('F')));
});

test('a replaced block is swapped in place: a replay for a held block never touches the container of the row the record keeps');
await guarded(3, async () => {
  const { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const hc = await import('./lib/held-containers.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'held-'));
  try {
    mkdirSync(join(dir, 'ct')); mkdirSync(join(dir, 'sources'));
    const B = h('B'), newHash = h('a106');   // hex: a block hash names a folder
    writeFileSync(join(dir, 'ct', `${B}.ct`), 'OLD');                      // the kept row's container
    const stage = async () => { const base = await hc.heldBase(dir, newHash, B); writeFileSync(join(base, 'ct', `${B}.ct`), 'NEW');
                                writeFileSync(join(base, 'sources', `${B}.json`), '{}'); };
    await stage();
    const whileHeld = readFileSync(join(dir, 'ct', `${B}.ct`), 'utf8');
    await hc.discardHeld(dir, [{ txHash: B, blockNumber: 106, blockHash: newHash }]);
    ck('while held the kept container is untouched, and a dropped hold removes the replay, leaving the old container and no .held',
       whileHeld === 'OLD' && readFileSync(join(dir, 'ct', `${B}.ct`), 'utf8') === 'OLD' && !existsSync(join(dir, '.held')));
    await stage();
    await hc.promoteHeld(dir, [{ txHash: B, blockNumber: 106, blockHash: newHash }]);
    ck('an installed swap (after its save) moves the replay to its place: ct/ and sources/, and .held is gone',
       readFileSync(join(dir, 'ct', `${B}.ct`), 'utf8') === 'NEW' && existsSync(join(dir, 'sources', `${B}.json`)) && !existsSync(join(dir, '.held')));
    writeFileSync(join(dir, 'ct', `${B}.ct`), 'OLD');
    await stage();
    const C = h('C'); const cb = await hc.heldBase(dir, h('a107'), C); writeFileSync(join(cb, 'ct', `${C}.ct`), 'NEWC');
    writeFileSync(join(dir, 'ct', `${C}.ct`), 'OLDC');
    // a stop after the save that installed 106 (B's row names x106) but not 107 (C's row is the old one)
    const r = await hc.recoverHeld(dir, { transactions: [{ txHash: B, blockHash: newHash }, { txHash: C, blockHash: h('c107') }] });
    ck('at start, what a stop left is finished against the saved record: B (installed) moved in, C (not installed) removed',
       r.promoted === 1 && r.removed === 1 && readFileSync(join(dir, 'ct', `${B}.ct`), 'utf8') === 'NEW'
       && readFileSync(join(dir, 'ct', `${C}.ct`), 'utf8') === 'OLDC' && !existsSync(join(dir, '.held')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a replaced block is swapped in place: a move that fails half-way leaves the new sources beside the OLD container, and is retried');
await guarded(2, async () => {
  const { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } = await import('node:fs');
  const { rename } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const hc = await import('./lib/held-containers.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'held-'));
  try {
    mkdirSync(join(dir, 'ct')); mkdirSync(join(dir, 'sources'));
    const B = h('B'), hash = h('a106'), row = { txHash: B, blockNumber: 106, blockHash: hash };
    writeFileSync(join(dir, 'ct', `${B}.ct`), 'OLD'); writeFileSync(join(dir, 'sources', `${B}.json`), 'OLDSRC');
    const base = await hc.heldBase(dir, hash, B);
    writeFileSync(join(base, 'ct', `${B}.ct`), 'NEW'); writeFileSync(join(base, 'sources', `${B}.json`), 'NEWSRC');
    const order = []; const logged = [];
    // the second rename (whichever it is) fails
    const flaky = async (a, b) => { order.push(a.includes('/ct/') ? 'ct' : 'sources'); if (order.length === 2) throw Object.assign(new Error('x'), { code: 'EIO' }); return rename(a, b); };
    const failed = await hc.promoteHeld(dir, [row], (e) => logged.push(e), { renameFile: flaky });
    ck('the sources move first and the container last: half-way, the new sources sit beside the OLD container (which a reader checking the container against its row refuses), and the failure is logged and returned',
       order.join() === 'sources,ct' && readFileSync(join(dir, 'sources', `${B}.json`), 'utf8') === 'NEWSRC'
       && readFileSync(join(dir, 'ct', `${B}.ct`), 'utf8') === 'OLD' && failed.length === 1
       && logged.some((e) => e.event === 'held-container-move-failed'));
    const again = await hc.promoteHeld(dir, failed);
    ck('...and retried, it completes: the new container in place, nothing left in .held',
       again.length === 0 && readFileSync(join(dir, 'ct', `${B}.ct`), 'utf8') === 'NEW' && !existsSync(join(dir, '.held')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a replaced block is swapped in place: a held replay that wrote no sources removes the replaced block\'s; every stop state finishes, never deleting a moved file');
await guarded(3, async () => {
  const { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } = await import('node:fs');
  const { rename } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const hc = await import('./lib/held-containers.mjs');
  const B = h('b'), hash = h('a106'), row = { txHash: B, blockNumber: 106, blockHash: hash };
  const fresh = async (withSources) => {
    const dir = mkdtempSync(join(tmpdir(), 'held-'));
    mkdirSync(join(dir, 'ct')); mkdirSync(join(dir, 'sources'));
    writeFileSync(join(dir, 'ct', `${B}.ct`), 'OLD'); writeFileSync(join(dir, 'sources', `${B}.json`), 'OLDSRC');
    const base = await hc.heldBase(dir, hash, B);
    writeFileSync(join(base, 'ct', `${B}.ct`), 'NEW');
    if (withSources) writeFileSync(join(base, 'sources', `${B}.json`), 'NEWSRC');
    return dir;
  };
  const read = (dir, rel) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), 'utf8') : null);
  const dirs = [];
  try {
    const d1 = await fresh(false); dirs.push(d1);
    await hc.promoteHeld(d1, [row]);
    ck('a replay that wrote no sources file, installed: the OLD block\'s sources are removed (a reader takes sources/<tx>.json by default), the new container is in place',
       read(d1, `sources/${B}.json`) === null && read(d1, `ct/${B}.ct`) === 'NEW' && !existsSync(join(d1, '.held')));
    // a stop at EVERY step of the install, then the start's recovery: each step is one fs call
    let allGood = true; const bad = [];
    for (const withSources of [true, false]) {
      for (let stopAt = 0; stopAt < 6; stopAt++) {
        const d = await fresh(withSources); dirs.push(d);
        let n = 0;
        const stopping = async (a, b) => { if (n++ === stopAt) throw new Error('stop'); return rename(a, b); };
        // the stop is simulated at a rename; removals before it have happened
        await hc.promoteHeld(d, [row], () => {}, { renameFile: stopping });
        await hc.recoverHeld(d, { transactions: [{ txHash: B, blockHash: hash }] });
        const ok = read(d, `ct/${B}.ct`) === 'NEW' && read(d, `sources/${B}.json`) === (withSources ? 'NEWSRC' : null)
          && !existsSync(join(d, '.held'));
        if (!ok) { allGood = false; bad.push(`${withSources}/${stopAt}`); }
      }
    }
    if (!allGood) console.error(`    stop states not finished: ${bad.join(', ')}`);
    ck('a stop at any rename of the install, finished at start, ends with exactly the new files in place, sources or none', allGood);
    // the marker order: a moved file is never removed by a second run
    const d3 = await fresh(true); dirs.push(d3);
    await hc.promoteHeld(d3, [row]);
    await hc.recoverHeld(d3, { transactions: [{ txHash: B, blockHash: hash }] });
    await hc.promoteHeld(d3, [row]);
    ck('installing twice (a retry after a success) changes nothing: the new sources and container stay',
       read(d3, `sources/${B}.json`) === 'NEWSRC' && read(d3, `ct/${B}.ct`) === 'NEW');
  } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
});

test('a replaced block is swapped in place: a swap that would not link is not replayed toward, and a held replay\'s capture joins only with its row');
await guarded(2, async () => {
  const r = await windowReorgTick(rwLib, { caseOpts: { recordTo: 108, nodeTo: 107 } });
  ck('with the swap refused, no candidate of 106 or 107 is replayed; the rest of the window is (none here)',
     r.ordered.every((x) => x.blockNumber !== 106 && x.blockNumber !== 107)
     && r.logged.filter((e) => e.event === 'window-reorg-not-installed').length === 1);
  const c = windowReorgCase();
  const pr = new rwLib.PendingReplacements();
  pr.open(rwLib.recordedReplacement(c.knownBlocks, 106, await c.nd.getBlock(106, false), await c.nd.getBlock(106, true)), { snap: c.snap, seen: c.seen });
  pr.addRow({ ...traced(h('B'), 106, 0), blockHash: c.now.get(106).hash }, { yielded: [{ txHash: h('B') }] });
  pr.discardIncomplete({ seen: c.seen });
  const dropped = !(c.snap.captures ?? []).some((x) => x.yielded?.[0]?.txHash === h('B'));
  const pr2 = new rwLib.PendingReplacements();
  pr2.open(rwLib.recordedReplacement(c.knownBlocks, 106, await c.nd.getBlock(106, false), await c.nd.getBlock(106, true)), { snap: c.snap, seen: c.seen });
  pr2.addRow({ ...traced(h('B'), 106, 0), blockHash: c.now.get(106).hash }, { yielded: [{ txHash: h('B') }] });
  pr2.addRow({ ...traced(h('D'), 106, 1), blockHash: c.now.get(106).hash }, { yielded: [{ txHash: h('D') }] });
  // 107 is replaced too (its parent changed), with C: open it and give C its row, so the swap links
  pr2.open(rwLib.recordedReplacement(c.knownBlocks, 107, await c.nd.getBlock(107, false), await c.nd.getBlock(107, true)), { snap: c.snap, seen: c.seen });
  pr2.addRow({ ...traced(h('C'), 107, 0), blockHash: c.now.get(107).hash }, { yielded: [{ txHash: h('C') }] });
  const inst = pr2.installComplete(c.snap, { seen: c.seen, knownBlocks: c.knownBlocks });
  const caps = (c.snap.captures ?? []).map((x) => x.yielded?.[0]?.txHash);
  ck('a dropped held replay leaves no captures entry; an installed one adds its entries with its rows',
     dropped && inst?.length === 2 && caps.includes(h('B')) && caps.includes(h('D')) && caps.includes(h('C')));
});

test('a row is from its block: a row replayed on the REPLACED block at the same height and index is not kept');
await guarded(4, async () => {
  // 105 recorded as old (lists E at 0); the row for E carries the old hash. The node's 105 is new
  // and lists E at 0 too. recordBlocks (recording 105 again after a gap) and reconcileFinalized
  // (at finality) must both refuse the row from the other block.
  const old = chain(100, 106, 'c'); withTxs(old, 105, [h('E')]);
  const now = chain(100, 106, 'x', 105); withTxs(now, 105, [h('E')]);
  const recorded = (c, n) => ({ ...libs.blockRow(n, c.get(n)), transactions: [...c.get(n).txs] });
  // (a) the backfill: 105 not yet recorded; E's row was written on the old 105
  const snapA = { blocks: [100, 101, 102, 103, 104].map((n) => recorded(old, n)),
                  transactions: [{ ...traced(h('E'), 105, 0), blockHash: old.get(105).hash }] };
  const seenA = new Set([h('E')]);
  const tA = await rwLib.recordBlocks(snapA, { from: 105, to: 105, getBlock: node(now).getBlock, seen: seenA,
    knownBlocks: new Map(snapA.blocks.map((b) => [b.number, b])), deferred: new rwLib.DeferredCandidates(), finalized: 100 });
  ck('recording the NEW 105 drops E\'s row from the old 105 (other-block) though the index is the same, and defers E for a replay',
     tA.droppedRows.some((d) => d.txHash === h('E') && d.why === 'other-block') && rowsOf(snapA, h('E')).length === 0
     && tA.deferredByReorg.some((d) => d.txHash === h('E')));
  // (b) the finality re-check: 105 recorded as old, E's row on the old 105; the node has the new 105
  const snapB = { blocks: [100, 101, 102, 103, 104, 105].map((n) => recorded(old, n)), finalityCheckedTo: 104,
                  transactions: [{ ...traced(h('E'), 105, 0), blockHash: old.get(105).hash }] };
  const seenB = new Set([h('E')]);
  const rB = await rwLib.reconcileFinalized(snapB, { finalized: 105, getBlock: node(now).getBlock, seen: seenB });
  ck('the finality re-check replaces 105 and does NOT keep E\'s row from the old block at the same index: E gets a late row with the new hash',
     rB.replaced.length === 1 && rowsOf(snapB, h('E')).length === 1 && rowsOf(snapB, h('E'))[0].outcome !== 'replayed'
     && rowsOf(snapB, h('E'))[0].blockHash === now.get(105).hash);
  ck('CONTROL: a row whose hash is the recorded block\'s is kept as replayed',
     await (async () => { const s = { blocks: [100, 101, 102, 103, 104].map((n) => recorded(now, n)),
       transactions: [{ ...traced(h('E'), 105, 0), blockHash: now.get(105).hash }] };
       await rwLib.recordBlocks(s, { from: 105, to: 105, getBlock: node(now).getBlock, seen: new Set([h('E')]),
         knownBlocks: new Map(s.blocks.map((b) => [b.number, b])), deferred: new rwLib.DeferredCandidates(), finalized: 100 });
       return rowsOf(s, h('E')).length === 1 && rowsOf(s, h('E'))[0].outcome === 'replayed'; })());
  ck('a window candidate carries the hash of the block it was listed in, so its row can name it',
     rwLib.windowCandidates(105, await node(now).getBlock(105, true), new Set())[0]?.blockHash === now.get(105).hash);
});

test('a row is from its block: a row from BEFORE the hash field is never a silent match');
await guarded(4, async () => {
  const c = chain(100, 106, 'c'); withTxs(c, 105, [h('F')]);
  const recorded = (n) => ({ ...libs.blockRow(n, c.get(n)), transactions: [...c.get(n).txs] });
  const ts105 = c.get(105).header.globalVariables.timestamp * 1000;
  const run = async (observedAt) => {
    const snap = { blocks: [100, 101, 102, 103, 104, 105].map(recorded), finalityCheckedTo: 104,
                   transactions: [{ ...traced(h('F'), 105, 0), observedAt: new Date(observedAt).toISOString() }] };
    const logged = [];
    await rwLib.reconcileFinalized(snap, { finalized: 105, getBlock: node(c).getBlock, seen: new Set([h('F')]), log: (e) => logged.push(e) });
    return { row: rowsOf(snap, h('F')), logged };
  };
  const after = await run(ts105 + 5000), before = await run(ts105 - 5000);
  ck('observed at or after the final block\'s timestamp: kept, its hash adopted by name (blockHashAdopted at-finality), and logged',
     after.row.length === 1 && after.row[0].outcome === 'replayed' && after.row[0].blockHash === c.get(105).hash
     && after.row[0].blockHashAdopted === 'at-finality' && after.logged.some((e) => e.event === 'row-block-hash-adopted' && e.block === 105));
  ck('observed BEFORE that block existed: it ran on another block, so it is replaced by a late row that says so, and logged',
     before.row.length === 1 && before.row[0].outcome !== 'replayed' && before.row[0].blockHash === c.get(105).hash
     && before.logged.some((e) => e.event === 'row-replayed-on-another-block' && e.block === 105));
  ck('a pre-field row ABOVE finality is not adopted: recording its block does not give it a hash',
     await (async () => { const s = { blocks: [100, 101, 102, 103, 104].map(recorded), transactions: [{ ...traced(h('F'), 105, 0) }] };
       await rwLib.recordBlocks(s, { from: 105, to: 105, getBlock: node(c).getBlock, seen: new Set([h('F')]),
         knownBlocks: new Map(s.blocks.map((b) => [b.number, b])), deferred: new rwLib.DeferredCandidates(), finalized: 100 });
       return rowsOf(s, h('F')).every((t) => t.blockHash === undefined); })());
  const noAdoptCheck = await mutantOf('finality.mjs', '  if (observedMs < block.timestamp * 1000) {', '  if (false) {',
    async (m) => { const snap = { blocks: [100, 101, 102, 103, 104, 105].map(recorded), finalityCheckedTo: 104,
      transactions: [{ ...traced(h('F'), 105, 0), observedAt: new Date(ts105 - 5000).toISOString() }] };
      await m.reconcileFinalized(snap, { finalized: 105, getBlock: node(c).getBlock, seen: new Set([h('F')]) });
      return rowsOf(snap, h('F'))[0]; });
  ck('mutation: without the timestamp test a row replayed before its block existed is adopted (so the arm above bites)',
     noAdoptCheck?.outcome === 'replayed' && noAdoptCheck?.blockHashAdopted === 'at-finality');
});

test('one finality pass replaces m and n, T moved from n down to m: T gets its row in m with NO second fetch of m');
await guarded(3, async () => {
  // m = 105 and n = 107 recorded on fork 'c'; the node's fork 'x' from 105 (so 105 to 108 are all replaced). Old 107 listed T (its
  // row at 107); the canonical 105 lists T. Ascending: at 105, T is still "seen" (its row at 107)
  // and gets no row; at 107 its row is dropped; the re-inclusion pass must place it in 105 from
  // the body the walk has just fetched, because a second fetch of 105 fails here.
  const run = async (lib) => {
    const old = chain(100, 108, 'c'); withTxs(old, 107, [h('T')]);
    const now = chain(100, 108, 'x', 105); withTxs(now, 105, [h('T')]);
    const recorded = (n) => ({ ...libs.blockRow(n, old.get(n)), transactions: [...old.get(n).txs] });
    const snap = { blocks: [100, 101, 102, 103, 104, 105, 106, 107, 108].map(recorded), finalityCheckedTo: 104,
                   transactions: [{ ...traced(h('T'), 107, 0), blockHash: old.get(107).hash }] };
    const nd = node(now);
    const asked = new Map();
    const getBlock = async (n, full) => {
      const k = `${n}/${full}`; asked.set(k, (asked.get(k) ?? 0) + 1);
      if (n === 105 && asked.get(k) > 1) return { __err: 'the second fetch of 105 fails' };
      return nd.getBlock(n, full);
    };
    const r = await lib.reconcileFinalized(snap, { finalized: 108, getBlock, seen: new Set([h('T')]) });
    return { r, snap, asked };
  };
  const x = await run(rwLib);
  const t = rowsOf(x.snap, h('T'));
  ck('105 to 108 are replaced (the fork starts at 105), T has exactly one row, in 105, and nothing is left pending',
     x.r.replaced.map((b) => b.number).join() === '105,106,107,108' && t.length === 1 && t[0].blockNumber === 105
     && (x.snap.reinclusionPending ?? []).length === 0);
  ck('105\'s body was fetched once in the pass (the re-inclusion used the walk\'s own answer)', x.asked.get('105/true') === 1);
  const refetch = await mutantOf('finality.mjs', '  const bodies = new Map(fetchedThisPass);', '  const bodies = new Map();', (m) => run(m));
  ck('mutation: without the walk\'s bodies, the failed second fetch leaves T pending and 105 listing a T with no row (so the arms above bite)',
     (refetch?.snap.reinclusionPending ?? []).includes(h('T')) && rowsOf(refetch.snap, h('T')).length === 0);
});

test('follow-chain.mjs wires the window replacement and the row hash');
await guarded(5, async () => {
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  ck('the window loop asks recordedReplacement for every block it reads and opens what it finds',
     /recordedReplacement\(knownBlocks, n, head, full\)/.test(code) && /pending\.open\(/.test(code));
  ck('the tick takes the pending blocks\' candidates first, routes their rows through pending, and saves mid-tick only when nothing is held',
     /pending\.orderFirst\(/.test(code) && /pending\.takesRow\(/.test(code) && /if \(pending\.size === 0\)[^\n]*saveSnapshot\(snap\)/.test(code));
  ck('the row the follower writes for a replayed candidate names the candidate\'s block hash',
     /blockHash: c(and)?\.blockHash/.test(code));
  ck('a replay for a held block writes into .held (lib/held-containers.mjs), and a start finishes what a stop left there',
     /const writeBase = pending\.has\(c\.blockNumber\) \? await heldBase\(snapDir, c\.blockHash, c\.txHash\) : snapDir;/.test(code)
     && /ctPath: join\(writeBase, ctRel\)/.test(code) && /sourcesPath: join\(writeBase, srcRel\)/.test(code)
     && /if \(!dryRun\) await recoverHeld\(snapDir, snap, log\);/.test(code));
  ck('the follower hands the tick bound its rule for replaced blocks, installs what needs no replay before the tick, and saves at the tick\'s end what a held replacement kept unsaved',
     /together: \(a, b\) => a\.blockNumber === b\.blockNumber \|\| \(pending\.has\(a\.blockNumber\) && pending\.has\(b\.blockNumber\)\)/.test(code)
     && /const early = pending\.installComplete\(snap, \{ seen, knownBlocks, log, quietRefusal: Boolean\(heldReplacement\) \}\);\s*let unsaved = Boolean\(early\);/.test(code)
     // the tick's rows are saved BEFORE a dropped group's held folder is removed, and that removal is guarded
     && /const droppedHashes = pending\.heldHashes\(\);\s*pending\.discardIncomplete\(\{ seen, log \}\);\s*if \(unsaved && !dryRun\) \{\s*recount\(snap\);\s*await saveSnapshot\(snap\);\s*\}\s*if \(!dryRun\) \{\s*try \{ await discardHeldBlocks\(snapDir, droppedHashes\); \}/.test(code)
     // the files of an installed swap move only AFTER a save, and a failed move is retried after the tick's saves
     && /await saveSnapshot\(snap\); unsaved = false; installedHeld\.push\(\.\.\.await promoteHeld\(snapDir, installedHeld\.splice\(0\), log, \{ snap \}\)\);/.test(code)
     && /if \(!dryRun && installedHeld\.length\) installedHeld\.push\(\.\.\.await promoteHeld\(snapDir, installedHeld\.splice\(0\), log, \{ snap \}\)\);/.test(code));
});

// ── THE SECOND READ OF THE SWAP IN PLACE ──────────────────────────────────────────────────────
// A row names the block its replay RAN on, read around the replay; candidates come only from an
// answer fit to be believed; a held group that cannot complete pauses and lets the window go on; a
// retried move checks the record first; a dropped swap leaves nothing in .held; no old file is
// taken for a new replay's; the record is on disk before a file moves; the move never throws.
test('a row is from its block: a node whose block changes between the poll and the replay gets no row');
await guarded(4, async () => {
  const c = windowReorgCase();
  const [cand] = rwLib.windowCandidates(106, await node(c.old).getBlock(106, true), new Set([h('B')]));
  const oldHead = await node(c.old).getBlock(106, false), newHead = await c.nd.getBlock(106, false);
  const before = rwLib.replayBlockMoved(cand, newHead, newHead, {});
  const during = rwLib.replayBlockMoved(cand, oldHead, newHead, {});
  ck('the candidate was listed in the old 106; read before the replay the node has the new one, or it changes during the replay: no row, by name',
     cand?.blockHash === c.old.get(106).hash && before?.why === 'block-changed-before-replay' && before.now === c.now.get(106).hash
     && during?.why === 'block-changed-during-replay');
  ck('a driver that reports another height or another index than the candidate\'s gets no row; CONTROL: both reads the candidate\'s and the driver agreeing, kept',
     rwLib.replayBlockMoved(cand, oldHead, oldHead, { l2BlockNumber: 105 })?.why === 'driver-reports-another-height'
     && rwLib.replayBlockMoved(cand, oldHead, oldHead, { txIndexInBlock: 1 })?.why === 'driver-reports-another-index'
     && rwLib.replayBlockMoved(cand, oldHead, oldHead, { l2BlockNumber: 106, txIndexInBlock: 0 }) === null
     && rwLib.replayBlockMoved(cand, null, oldHead, {})?.why === 'block-changed-before-replay');
  const mut = await mutantOf('finality.mjs', 'if (a !== c.blockHash) return', 'if (false) return',
    (m) => m.replayBlockMoved(cand, oldHead, newHead, {}));
  ck('mutation: without the read after the replay, a block that changes during it keeps its row', mut === null);
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  const at = (re) => code.search(re);
  const iBefore = at(/const blockBefore = await rpc\('node_getBlock', \[c\.blockNumber\]\);/);
  const iReplay = at(/: await replayTransaction\(\{/);
  const iMoved = at(/const moved = replayBlockMoved\(c, blockBefore, await rpc\('node_getBlock', \[c\.blockNumber\]\), decided\);\s*if \(moved\) \{[\s\S]{0,600}?await rm\(join\(snapDir, ctRel\)[\s\S]{0,200}?await discardHeld\(snapDir, \[\{ txHash: c\.txHash, blockHash: c\.blockHash \}\][\s\S]{0,120}?return;\s*\}/);
  const iRow = at(/const row = \{\s*txHash: c\.txHash,/);
  ck('the follower reads the header before the replay and again after it, and on a moved block writes no row and drops the files, before the row is built',
     iBefore > 0 && iBefore < iReplay && iReplay < iMoved && iMoved < iRow);
});

test('a candidate comes only from an answer fit to be believed, and at a recorded height only from the recorded block or the opened replacement');
await guarded(3, async () => {
  const c = windowReorgCase();
  const head = await c.nd.getBlock(106, false), full = await c.nd.getBlock(106, true);
  const wbc = (lib, o) => lib.windowBlockCandidates({ knownBlocks: c.knownBlocks, n: 106, seen: new Set(), opened: false, head, full, ...o });
  const torn = { ...full, hash: h('y106') };
  const feeless = { ...head, header: { ...head.header, totalFees: '0x9' } };
  ck('a transaction list for another block than its header, or one that fails the header\'s totalFees, gives no candidate, even for an opened replacement',
     wbc(rwLib, { full: torn, opened: true }).length === 0
     && wbc(rwLib, { head: feeless, full: { ...full, header: feeless.header }, opened: true }).length === 0);
  ck('at the recorded 106 replaced by the node: none until the replacement is opened, then its transactions; CONTROL: the recorded block itself gives its unseen ones',
     wbc(rwLib, {}).length === 0 && wbc(rwLib, { opened: true }).map((x) => x.txHash).join() === [h('B'), h('D')].join()
     && rwLib.windowBlockCandidates({ knownBlocks: new Map([[106, { number: 106, hash: head.hash }]]), n: 106, head, full, seen: new Set([h('B')]) }).map((x) => x.txHash).join() === h('D')
     && rwLib.windowBlockCandidates({ knownBlocks: new Map(), n: 106, head, full, seen: new Set([h('B')]) }).map((x) => x.txHash).join() === h('D'));
  const mut = await mutantOf('finality.mjs', '  if (transactionsAnswerProblem(n, head, full)) return [];\n  const rec', '  const rec',
    (m) => wbc(m, { full: torn, opened: true }).length);
  ck('mutation: without the transaction-list check, a torn answer\'s transactions are replayed', mut === 2);
});

test('a held group that a candidate cannot complete pauses: no more of it this tick, that candidate first later, the window goes on');
await guarded(4, async () => {
  const c = windowReorgCase();
  const pr = new rwLib.PendingReplacements();
  pr.open(rwLib.recordedReplacement(c.knownBlocks, 106, await c.nd.getBlock(106, false), await c.nd.getBlock(106, true)), { snap: c.snap, seen: c.seen });
  const cands = [{ txHash: h('E'), blockNumber: 107, txIndexInBlock: 0 }, { txHash: h('B'), blockNumber: 106, txIndexInBlock: 0 },
                 { txHash: h('D'), blockNumber: 106, txIndexInBlock: 1 }];
  pr.preferFirst(h('D'));
  ck('the candidate that held the group back last time goes first in its group, the group before the rest',
     pr.orderFirst(cands).map((x) => x.txHash).join() === [h('D'), h('B'), h('E')].join());
  pr.pause({ tx: h('D'), block: 106 });
  ck('paused, the group gets no turn and the rest of the window keeps its order',
     pr.orderFirst(cands).map((x) => x.txHash).join() === h('E') && pr.paused?.tx === h('D'));
  const offered = [];
  const g = (i) => ({ txHash: h(`g${i}`), blockNumber: 106, txIndexInBlock: i });
  const r = (i) => ({ txHash: h(`r${i}`), blockNumber: 110 + i, txIndexInBlock: 0 });
  const t = await libs.runBoundedTick([g(0), g(1), g(2), g(3), r(1), r(2), r(3)], async (x) => { offered.push(x.txHash); return x.blockNumber === 106 && x.txIndexInBlock > 0 ? 'skip' : undefined; },
    { maxCandidates: 2, maxMs: 0, together: (a, b) => a.blockNumber === b.blockNumber });
  ck('a skipped held candidate takes no turn from the window: with a bound of two, the first other candidate still gets one',
     t.reason === 'candidates' && t.done === 5 && offered.at(-1) === h('r1'));
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  ck('the follower stops replaying a held group at its first candidate without a row, shows the pause on the poll, and asks that candidate first later',
     /if \(held && groupStalled\) return 'skip';/.test(code)
     && /if \(held && !seen\.has\(c\.txHash\) && !groupStalled\) \{\s*groupStalled = true;\s*heldBlocker = \{ tx: c\.txHash, block: c\.blockNumber, hash: c\.blockHash, sincePoll: polls \};/.test(code)
     && /heldBlocker = await heldPauseStep\(\{ blocker: heldBlocker, pending, obtainable: bodyObtainable, polls, log \}\);/.test(code)
     && /replacementPaused: pending\.paused \?\? null,/.test(code)
     && /const tick = await runBoundedTick\(replayable, offerOne, \{/.test(code));
});

test('held files: a retried move checks the record first, a dropped swap leaves nothing, an earlier replay\'s files are never this one\'s, and the move never throws');
await guarded(4, async () => {
  const { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const hc = await import('./lib/held-containers.mjs');
  const B = h('b'), X = h('a106'), row = { txHash: B, blockNumber: 106, blockHash: X };
  const fresh = () => { const d = mkdtempSync(join(tmpdir(), 'held-')); mkdirSync(join(d, 'ct')); mkdirSync(join(d, 'sources')); return d; };
  const dirs = [];
  try {
    // a move for X failed; then a reorg dropped that row and a replay in place wrote B's container anew
    let d = fresh(); dirs.push(d);
    let base = await hc.heldBase(d, X, B); writeFileSync(join(base, 'ct', `${B}.ct`), 'X');
    writeFileSync(join(d, 'ct', `${B}.ct`), 'NEWER');
    const logged = [];
    await hc.promoteHeld(d, [row], (e) => logged.push(e), { snap: { transactions: [{ txHash: B, blockHash: h('a206') }] } });
    ck('a retried move whose transaction the record no longer names under its block removes the held files and leaves the file in place',
       readFileSync(join(d, 'ct', `${B}.ct`), 'utf8') === 'NEWER' && !existsSync(join(d, '.held'))
       && logged.some((e) => e.event === 'held-container-stale'));
    d = fresh(); dirs.push(d);
    base = await hc.heldBase(d, X, B); writeFileSync(join(base, 'ct', `${B}.ct`), 'X');
    await hc.promoteHeld(d, [row], () => {}, { snap: { transactions: [{ txHash: B, blockHash: X }] } });
    ck('CONTROL: the record naming that block, the move is made', readFileSync(join(d, 'ct', `${B}.ct`), 'utf8') === 'X');
    d = fresh(); dirs.push(d);
    base = await hc.heldBase(d, X, B); writeFileSync(join(base, 'ct', `${B}.ct`), 'REFUSED-REPLAY');
    base = await hc.heldBase(d, X, B);                    // a second replay of B for X, writing nothing
    const clearedOnStart = !existsSync(join(base, 'ct', `${B}.ct`));
    writeFileSync(join(base, 'ct', `${h('c')}.ct`), 'NO-ROW');
    await hc.discardHeldBlocks(d, [X]);
    ck('a new replay starts with no file an earlier one left, and a dropped swap removes its block\'s whole held folder, files no row names included',
       clearedOnStart && !existsSync(join(d, '.held')));
    d = fresh(); dirs.push(d);
    writeFileSync(join(d, '.held'), 'not a folder');
    const logged2 = [];
    let threw = false, out = null;
    try { out = await hc.promoteHeld(d, [], (e) => logged2.push(e)); } catch { threw = true; }
    ck('a clean-up of .held that fails is logged, never thrown', !threw && Array.isArray(out) && logged2.some((e) => e.event === 'held-folder-cleanup-failed'));
  } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
});

test('no old file under a replay\'s names, and the record on disk before a held file moves');
await guarded(3, async () => {
  const { readFileSync } = await import('node:fs');
  const strip = (f) => readFileSync(new URL(`./${f}`, import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  const fc = strip('follow-chain.mjs'), ir = strip('ingest-range.mjs');
  const rmInPlace = fc.search(/if \(writeBase === snapDir\) \{\s*await rm\(join\(snapDir, ctRel\), \{ force: true \}\);\s*await rm\(join\(snapDir, srcRel\), \{ force: true \}\);\s*\}/);
  ck('the follower removes the container and sources under a replay-in-place\'s names before the replay',
     rmInPlace > 0 && rmInPlace < fc.search(/: await replayTransaction\(\{/));
  ck('the range re-decide removes both before its replay',
     /rmSync\(join\(ctx\.dir, ctRel\), \{ force: true \}\);\s*rmSync\(join\(ctx\.dir, srcRel\), \{ force: true \}\);\s*const decided = await replayTransaction\(\{/.test(ir));
  ck('the record\'s file is synced before its rename and its folder after it',
     /await writeFile\(tmp, [^\n]*\);\s*await syncPath\(tmp, 'r\+'\);\s*await rename\(tmp, p\);\s*await syncPath\(snapDir, 'r'\);\s*\}/.test(fc)
     && /async function syncPath\(path, flags\) \{\s*const fh = await open\(path, flags\);\s*try \{ await fh\.sync\(\); \} finally \{ await fh\.close\(\); \}\s*\}/.test(fc));
});

test('a long fork (its replays outlast a run): shown as a hold is, and finality ends it with late rows the re-decision finds');
await guarded(3, async () => {
  const pend = (blocks) => ({ blocks: () => blocks });
  const logged = [];
  let s = rwLib.trackOpenReplacement(null, pend([106, 107]), 120, (e) => logged.push(e));
  const quietAt14 = s?.forBlocks === 14 && logged.length === 0;
  s = rwLib.trackOpenReplacement(s, pend([106, 107]), 146, (e) => logged.push(e));
  s = rwLib.trackOpenReplacement(s, pend([106, 107]), 150, (e) => logged.push(e));
  const longs = logged.filter((e) => e.event === 'window-reorg-held-long' && e.kind === 'not-completed');
  s = rwLib.trackOpenReplacement(s, null, 151, (e) => logged.push(e));
  ck('an open replacement not yet complete is tracked from its lowest height, logged as held long once per 40 blocks, and its end logged',
     quietAt14 && longs.length === 1 && longs[0].forBlocks === 40 && JSON.stringify(longs[0].blocks) === '[106,107]'
     && s === null && logged.at(-1).event === 'window-reorg-open-ended'
     && rwLib.trackOpenReplacement(null, null, 151, () => { throw new Error('logged'); }) === null);
  // the held swap of 106 never completes (only one of its two replays ran), then 106 and 107 finalize
  const r = await windowReorgTick(rwLib, { cutAfter: 1 });
  const c = r.c;
  await rwLib.reconcileFinalized(c.snap, { finalized: 107, getBlock: c.nd.getBlock, seen: c.seen, log: () => {} });
  const { REDECIDE_SELECTIONS } = await import('./lib/redecided-set.mjs');
  const b106 = c.snap.blocks.find((b) => b.number === 106);
  const rowsAt = (t, i) => c.snap.transactions.filter((x) => x.txHash === t && x.blockNumber === 106 && x.txIndexInBlock === i);
  const listed = b106.transactions.map((t, i) => rowsAt(t, i));
  ck('finality puts the node\'s 106 in place and every transaction it lists has exactly one row there, a late one naming it that `store-unasked` picks',
     b106.hash === c.now.get(106).hash && listed.length === 2
     && listed.every((rs) => rs.length === 1 && rs[0].outcome !== 'replayed' && rs[0].blockHash === c.now.get(106).hash
       && REDECIDE_SELECTIONS['store-unasked'].pick(rs[0]) === true));
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  ck('the follower tracks an open replacement on every poll and shows it on the poll event',
     /heldReplacement = trackHeldReplacement\(heldReplacement, pending\.refused, tip, log\);\s*openReplacement = trackOpenReplacement\(openReplacement, pending\.refused \? null : pending, tip, log\);/.test(code)
     && /replacementOpen: openReplacement \? \{ blocks: openReplacement\.blocks, forBlocks: openReplacement\.forBlocks \} : null,/.test(code));
});

test('an unfit answer at an unrecorded height holds the record below it, and so does a block that moved around its replay');
await guarded(3, async () => {
  const c = windowReorgCase({ nodeTo: 109 });           // recorded to 107; 108 (F) and 109 (empty) are not
  withTxs(c.now, 108, [h('F')]);
  const head = await c.nd.getBlock(108, false), full = await c.nd.getBlock(108, true);
  const torn = { ...full, hash: h('y108') };
  const u = (lib, o) => lib.unfitUnrecordedAnswer({ knownBlocks: c.knownBlocks, n: 108, head, full, ...o });
  ck('unrecorded and torn, or with no header, or a header for another block: unfit; CONTROL: fit, empty, or a recorded height: not',
     u(rwLib, { full: torn }) && u(rwLib, { head: null }) && u(rwLib, { head: { ...head, header: { ...head.header, globalVariables: { blockNumber: 105 } } } })
     && !u(rwLib, {}) && !rwLib.unfitUnrecordedAnswer({ knownBlocks: c.knownBlocks, n: 109, head: await c.nd.getBlock(109, false), full: null })
     && !rwLib.unfitUnrecordedAnswer({ knownBlocks: c.knownBlocks, n: 105, head: null, full: null }));
  const mut = await mutantOf('finality.mjs', '  return Boolean(transactionsAnswerProblem(n, head, full));\n}', '  return false;\n}',
    (m) => u(m, { full: torn }));
  ck('mutation: without the list check, a torn answer lets the record reach the height', mut === false);
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  const d = new libs.DeferredCandidates(); const moved = { txHash: h('M'), blockNumber: 110 };
  d.reached([moved]); d.defer([moved]);
  ck('the record stops below an unfit unrecorded height and below a candidate whose block moved; the follower wires both',
     d.ceiling(120, 100) === 109
     && /if \(!head \|\| head\.__err\) \{ if \(!knownBlocks\.has\(n\)\) unfitLow = Math\.min\(unfitLow, n\); continue; \}/.test(code)
     && /if \(unfitUnrecordedAnswer\(\{ knownBlocks, n, head, full \}\)\) unfitLow = Math\.min\(unfitLow, n\);/.test(code)
     && /const recordTo = Math\.min\(deferred\.ceiling\(tip, finalized\), unfitLow - 1\);/.test(code)
     && /movedThisTick\.push\(c\);\s*return;/.test(code)
     && /deferred\.reached\(replayable\.slice\(0, tick\.done\)\);\s*deferred\.defer\(movedThisTick\);/.test(code));
});

test('one row per transaction: a candidate seen or named by a row is not replayed in place; a replay stopped in flight leaves no file; the row keeps the candidate\'s height and index');
await guarded(1, async () => {
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
  const iOffer = code.search(/const offer = async \(c\) => \{/);
  const iSkip = code.search(/if \(seen\.has\(c\.txHash\)\) return 'skip';\s*if \(!pending\.has\(c\.blockNumber\) && snap\.transactions\.some\(\(t\) => t\.txHash === c\.txHash\)\) \{[\s\S]{0,260}?return 'skip';\s*\}/);
  const iCross = code.search(/consequence: 'the replay in flight is discarded; no row written for it' \}\);\s*if \(writeBase === snapDir\) \{\s*await rm\(join\(snapDir, ctRel\), \{ force: true \}\);\s*await rm\(join\(snapDir, srcRel\), \{ force: true \}\);\s*\}\s*return;/);
  ck('at the top of each turn; on a cross-check stop in flight the in-place files go; and the row\'s height and index are set after the driver\'s facts',
     iOffer > 0 && iSkip > iOffer && iSkip - iOffer < 200 && iCross > iSkip
     && /\.\.\.decided,\s*blockNumber: c\.blockNumber,\s*txIndexInBlock: c\.txIndexInBlock,\s*\};/.test(code));
});

test('a paused held group, driven poll by poll: body back, still gone, block no longer pending, finalized; and a drop removes every pending block\'s held folder');
await guarded(4, async () => {
  const c = windowReorgCase();
  const head106 = await c.nd.getBlock(106, false), full106 = await c.nd.getBlock(106, true);
  const open = () => { const p = new rwLib.PendingReplacements();
    p.open(rwLib.recordedReplacement(c.knownBlocks, 106, head106, full106), { snap: c.snap, seen: new Set(c.seen) }); return p; };
  const blocker = { tx: h('D'), block: 106, hash: c.now.get(106).hash, sincePoll: 1 };
  const logs = [];
  let p = open();
  const still = await rwLib.heldPauseStep({ blocker, pending: p, obtainable: async () => ({ obtainable: false, outcome: 'store-absent' }), polls: 3, log: (e) => logs.push(e) });
  const stillOk = still === blocker && p.paused?.outcome === 'store-absent' && p.paused.forPolls === 2;
  p = open();
  const back = await rwLib.heldPauseStep({ blocker, pending: p, obtainable: async () => ({ obtainable: true, outcome: 'node' }), polls: 4, log: (e) => logs.push(e) });
  ck('still gone: kept, the set paused with the store\'s outcome; back: ended, and that candidate first in its group',
     stillOk && back === null && !p.paused && p.orderFirst([{ txHash: h('B'), blockNumber: 106, txIndexInBlock: 0 }, { txHash: h('D'), blockNumber: 106, txIndexInBlock: 1 }])[0].txHash === h('D')
     && logs.some((e) => e.event === 'held-replay-resumed'));
  const asked = [];
  const ob = async (t) => { asked.push(t); return { obtainable: false, outcome: 'store-absent' }; };
  const gone = await rwLib.heldPauseStep({ blocker, pending: new rwLib.PendingReplacements(), obtainable: ob, polls: 5, log: (e) => logs.push(e) });
  const again = await rwLib.heldPauseStep({ blocker: { ...blocker, hash: h('z106') }, pending: open(), obtainable: ob, polls: 5, log: (e) => logs.push(e) });
  ck('its block no longer pending (finalized, or installed), or pending at another hash (replaced again): ended, logged, and its body not even asked',
     gone === null && again === null && asked.length === 0 && logs.filter((e) => e.event === 'held-replay-pause-ended').length === 2);
  p = open();
  ck('a drop removes the held folder of every pending block: heldHashes names each', JSON.stringify(p.heldHashes()) === JSON.stringify([c.now.get(106).hash]));
  const mut = await mutantOf('finality.mjs', '  heldHashes() { return [...this.byBlock.values()].map((p) => p.now); }', '  heldHashes() { return []; }',
    (m) => { const q = new m.PendingReplacements(); q.open(m.recordedReplacement(c.knownBlocks, 106, head106, full106),
      { snap: c.snap, seen: new Set(c.seen) }); return q.heldHashes().length; });
  ck('mutation: a heldHashes that names nothing is caught (it would leave files no row names)', mut === 0);
});

// 116 → 129: a node's own error text is stored with no host, address or URL in it (the two
// reasons, an address across the length cut and across the redaction's input cap, a host with a
// non-ASCII letter, the stored gap end to end, a reason that is never empty) and six source mutants.
// 129 → 140: a row saved for block 105, then a different 105 recorded (the stale row dropped, a
// moved transaction re-placed, the replayed and the pending rows kept, the record passing
// re-verify's continuity check, what was done reported and logged, the dropped one placed when
// its block comes), a row a recorded block lists left to the finality re-check, two source
// mutants (without the drop, without the re-place) and follow-chain's log wiring by source.
// 140 → 149: --initialise-record-start is single use (the same block and another refused for
// that reason, two controls in one arm, a mutant, follow-chain's wiring by source), and the
// lowering's reason stored redacted (a host:port, an address and a URL; a host across the cut;
// a plain reason kept; a mutant).
// 149 → 156: a transaction list too short but not empty is refused by the header's totalFees
// (a control, the short list, an entry with no fee and a bad total, a mutant), and a history's
// own copy of the start block must be the record's (refused naming it, a control, a mutant).
// 156 → 160: a transaction a reorg moved into a block still in the window is deferred and the
// record stops below it, then it is replayed there (two arms, a mutant); a row kept for n must
// be at its index in n (one arm). The late row of a moved transaction now says a reorg moved it.
// 160 → 185: a reorg of a recorded height above finality is found by the window (three arms), the
// block swapped in place once its rows are complete with nothing half done ever saved (seven), a
// tick cut short leaves the record as it was (two), two mutants; a row is from its block, a row names the hash of its
// block and one from another block at the same height and index is not kept (four), a row from
// before the field is adopted at finality only when observed after its block, never silently
// (three and a mutant); follow-chain's wiring by source (three).
// 185 → 187: totalFees on a real mainnet block with five transactions (accepted; one removed, refused).
// 187 → 188: the tick bound keeps the replaced blocks together.
// 188 → 191: one finality pass replacing m and n with T moved from n to m places T in m from the
// walk's own body, with no second fetch (two arms and a mutant where that fetch fails).
// 191 → 200: review: a swap that would not link is not installed (2 + mutant); `seen` after a
// dropped replacement (1 + mutant); an empty replacement installed before the tick (2); a pre-field
// row at another index not adopted (1); the follower's tick-bound rule, early install and end save (1).
// 200 → 205: a held swap ends by itself and a long hold is reported (3); a pre-field row at a
// replaced final height is dropped and leaves no listed transaction without a row (2).
// 205 → 211: second review: held replays never touch a kept container (3); a refused swap is
// not replayed toward, and held captures join only with their rows (2); the .held wiring (1).
// 211 → 213: the move order (sources, then container) and the retry of a failed move (2).
// 213 → 216: a held replay without sources, every stop state, and a second install (3).
// 216 → 234: second read: the block read around the replay (4, a mutant); candidates only from fit
// answers (3, a mutant); a held group's pause (4); held files checked, cleared and never thrown on
// (4); no old file under a replay's names and the record on disk before a move (3).
// 234 → 237: a long fork: shown like a hold, ended by finality with late rows, and wired (3).
// 237 → 245: own read: unfit unrecorded answers and moved blocks hold the record (3, a mutant);
// one row per transaction (1); the paused group driven, and heldHashes (4, a mutant).
// 245 → 247: a swapped block names the one it replaced (`replaces`), window and finality (2).
// 247 → 251: a moved replay the new block does not list is released (3); the save before a
// removal of held folders (1).
const EXPECTED = 251;
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
  process.exit(1);
}
if (failed) { console.error(`\nFAIL — ${failed} problem(s)`); process.exit(1); }
console.log('OK');
