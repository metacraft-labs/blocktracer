// Recheck markers: a row decided from a body the transaction file store served is published only
// when an accepted checker has re-verified that body and recorded the verdict for the row.
//
// A marker file is JSON: { checker, at, basis, rows: { "<txHash>": { verdict, flags? } } }, where
// `checker` is the checker's sha256. Markers from a checker not on ACCEPTED_RECHECKERS are ignored,
// so a row they name counts as unchecked. Only a MATCH verdict admits a row.
import { readFileSync } from 'node:fs';

/** The sha256 of every checker whose markers are accepted. A new checker is a reviewed change here. */
export const ACCEPTED_RECHECKERS = Object.freeze([
  'bd259cb3d1a78805e359df199e089ebdb2824e5c5dbf030968aca5f2d2cc31e2',
]);

export class BodyRecheckMissing extends Error {
  constructor(rows) {
    const first = rows.slice(0, 10).map((r) => `${r.txHash} (block ${r.blockNumber})`).join(', ');
    super(`${rows.length} row(s) decided from a store body carry no MATCH recheck marker from an `
      + `accepted checker, so the delta is refused: ${first}${rows.length > 10 ? ', …' : ''}`);
    this.name = 'BodyRecheckMissing';
    this.exitCode = 65;
    this.rows = rows.map((r) => r.txHash);
  }
}

/** txHash (lowercase) -> { verdict, checker, at, basis }, from accepted checkers' marker files. */
export function readRecheckMarkers(paths) {
  const out = new Map();
  for (const path of paths) {
    const m = JSON.parse(readFileSync(path, 'utf8'));
    if (!ACCEPTED_RECHECKERS.includes(String(m.checker ?? ''))) continue;
    for (const [tx, row] of Object.entries(m.rows ?? {})) {
      const key = tx.toLowerCase();
      const prior = out.get(key);
      // A MISMATCH anywhere outranks a MATCH elsewhere: one failed recheck is enough to withhold.
      if (prior?.verdict === 'MISMATCH') continue;
      out.set(key, { verdict: row?.verdict, checker: m.checker, at: m.at, basis: m.basis });
    }
  }
  return out;
}

/** Was this row decided from a store body's content? A row whose body was never used is not. */
export function decidedFromStoreBody(row) {
  return row?.bodySource === 'store' && row.bodyRetained !== false
    && row.outcome !== 'pruned' && row.outcome !== 'not-attempted';
}

/** Refuse, by name, unless every row decided from a store body has a MATCH marker. */
export function assertStoreBodyRowsRechecked(rows, rechecks) {
  const unchecked = rows.filter((r) => decidedFromStoreBody(r)
    && rechecks?.get(String(r.txHash).toLowerCase())?.verdict !== 'MATCH');
  if (unchecked.length) throw new BodyRecheckMissing(unchecked);
}
