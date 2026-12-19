#!/usr/bin/env node
// follower-finality-selftest.mjs — the follower re-checks its block record at finality and
// replaces a block a reorg replaced (lib/finality.mjs). Host-independent: the node is a
// function over a canonical chain the test owns.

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

// 23 → 24 (L6): the backfilled canonical rows carry no retired `not-first-in-block`.
const EXPECTED = 24;
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`);
  process.exit(1);
}
if (failed) { console.error(`\nFAIL — ${failed} problem(s)`); process.exit(1); }
console.log('OK');
