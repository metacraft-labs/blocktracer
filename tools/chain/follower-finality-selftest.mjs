#!/usr/bin/env node
// follower-finality-selftest.mjs — the follower re-checks its block record at finality and
// replaces a block a reorg replaced (lib/finality.mjs), and bounds each tick so a burst cannot
// hold off the next poll (lib/follower-tick.mjs). Host-independent: the node is a function
// over a canonical chain the test owns, and the tick arms run in fake time.

import { reconcileFinalized } from './lib/finality.mjs';

let asserted = 0, failed = 0;
const ck = (label, cond) => {
  asserted++;
  if (cond) console.log(`  ok    ${label}`);
  else { failed++; console.log(`  FAIL  ${label}`); }
};
const test = (name) => console.log(`\n── ${name} ──`);

const h = (s) => `0x${String(s).padStart(64, '0')}`;
/** A chain: block n's archive is `a<fork><n>`, its parent link the archive below it. */
function chain(n0, n1, fork, forkFrom = Infinity) {
  const out = new Map();
  for (let n = n0; n <= n1; n++) {
    const f = n >= forkFrom ? fork : 'c';
    const pf = n - 1 >= forkFrom ? fork : 'c';
    out.set(n, { hash: h(`${f}${n}`), archive: { root: h(`a${f}${n}`) },
      header: { totalManaUsed: '0x0', lastArchive: { root: h(`a${pf}${n - 1}`) },
        globalVariables: { timestamp: 1700000000 + n, coinbase: '0x0',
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
  const r = await reconcileFinalized(snap, { finalized: 8, getBlock: node(canon).getBlock, seen });
  const rows = rowsOf(snap, T);
  ck('T keeps exactly one row, at its canonical height 5', rows.length === 1 && rows[0].blockNumber === 5);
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
  const needle = 'await rowReincluded(snap, report, { getBlock, seen, log });';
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
        globalVariables: { timestamp: 1700000000 + n, coinbase: '0x0', gasFees: { feePerL2Gas: '0x1' } } } };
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

/** Import the shipped `lib/<file>` with one needle rewritten (it must occur exactly once). */
async function mutantOf(file, needle, replacement, use) {
  // A NAME OF ITS OWN: an ES module is cached by URL, and the arms above import their own
  // `finality.mjs` mutants, so a shared name would hand this arm a different mutant.
  const { readFileSync, writeFileSync, rmSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const lib = fileURLToPath(new URL(`./lib/${file}`, import.meta.url));
  const src = readFileSync(lib, 'utf8');
  if (src.split(needle).length !== 2) return null;
  const mutant = lib.replace(/[^/]+$/, `.${file.replace(/\.mjs$/, '')}-tick-mutant-${process.pid}.mjs`);
  writeFileSync(mutant, src.replace(needle, replacement));
  try { return await use({ ...libs, ...(await import(mutant)) }); }
  finally { rmSync(mutant, { force: true }); }
}

test('mutation: lib/follower-tick.mjs without its in-loop bound replays the burst unbroken');
{
  const red = await mutantOf('follower-tick.mjs',
    "if (maxCandidates > 0 && done >= maxCandidates) return result('candidates', i + 1);\n"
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
     && /runBoundedTick\(replayable, offer, \{[\s\S]{0,120}deadline,[\s\S]{0,120}maxCandidates: tickBound\.maxCandidates, maxMs: tickBound\.maxMs/.test(code));
  ck('it defers what the tick left, records no further than the ceiling, and logs the cut',
     /deferred\.defer\(tick\.left\)/.test(code)
     && /const recordTo = deferred\.ceiling\(tip, finalized\);/.test(code)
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

// 23 → 24 (L6): the backfilled canonical rows carry no retired `not-first-in-block`.
// 24 → 46: the bounded tick (lib/follower-tick.mjs) — the flags, a burst in fake time (re-poll,
// block boundary, the new tip seen first, order kept), progress held below a block a tick
// left, the run deadline inside a tick, two source mutants, follow-chain's wiring by source,
// and the cut on its own log end to end.
const EXPECTED = 46;
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
  process.exit(1);
}
if (failed) { console.error(`\nFAIL — ${failed} problem(s)`); process.exit(1); }
console.log('OK');
