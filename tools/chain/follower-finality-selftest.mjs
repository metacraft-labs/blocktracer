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
const EXPECTED = 160;
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
  process.exit(1);
}
if (failed) { console.error(`\nFAIL — ${failed} problem(s)`); process.exit(1); }
console.log('OK');
