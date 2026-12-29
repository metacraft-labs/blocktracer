// publishable.mjs: the WRITE-TIME gate on a snapshot's provenance (Chain-Data-Ingestion §4.9;
// Data-Contract, snapshot.provenance). Every tool that writes a snapshot.json calls
// assertPublishableProvenance(snapshot) first, so a provenance carrying a node URL or host
// outside the one exempt attribution path is REFUSED before it reaches disk, not only found
// later by a selftest.
//
// Two members an older build wrote are DROPPED rather than refused, as the reader drops them
// (Data-Contract): `provenance.endpoint` and `provenance.rerecordings[].url`. Anything else
// URL-ish is refused, exit 65.
import { provenanceValueProblems } from './provenance-scan.mjs';
import { recordedReplayNodeProblems } from './node-trust.mjs';

export class ProvenanceNotPublishable extends Error {
  constructor(tool, problems) {
    super(`${tool}: refusing to write a snapshot whose provenance is not publishable `
      + `(Chain-Data-Ingestion §4.9: no node URL or host is published): ${problems.join('; ')}`);
    this.name = 'ProvenanceNotPublishable';
    this.exitCode = 65;
  }
}

/** The problems with a snapshot's provenance as it would be written; drops the two legacy
 *  members first (mutating `snapshot`). Empty when it may be written. */
export function publishableProblems(snapshot) {
  const p = snapshot?.provenance;
  if (!p || typeof p !== 'object') return [];
  delete p.endpoint;
  if (Array.isArray(p.rerecordings)) for (const r of p.rerecordings) if (r && typeof r === 'object') delete r.url;
  const problems = provenanceValueProblems(snapshot).map((path) => `${path} holds a URL, host or IP address`);
  // Every place that records a replay node: the snapshot, its re-recordings, and each row.
  const recorded = [[p.replayNode, 'provenance.replayNode'],
    ...(Array.isArray(p.rerecordings) ? p.rerecordings : []).map((r, i) => [r?.replayNode, `provenance.rerecordings[${i}].replayNode`]),
    ...(Array.isArray(snapshot.transactions) ? snapshot.transactions : []).map((t, i) => [t?.replayNode, `transactions[${i}].replayNode`])];
  for (const [rn, path] of recorded) if (rn !== undefined) problems.push(...recordedReplayNodeProblems(rn, path));
  return problems;
}

/** Throws ProvenanceNotPublishable unless the snapshot may be written. Returns the snapshot. */
export function assertPublishableProvenance(snapshot, tool) {
  const problems = publishableProblems(snapshot);
  if (problems.length) throw new ProvenanceNotPublishable(tool, problems);
  return snapshot;
}
