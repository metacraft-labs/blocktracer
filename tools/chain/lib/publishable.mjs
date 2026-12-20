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
import { NODE_TRUST_KINDS, LABEL_RE, DECISION_ID_RE } from './node-trust.mjs';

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
  const rn = p.replayNode;
  if (rn !== undefined) {
    if (!rn || typeof rn !== 'object' || Array.isArray(rn)) problems.push('provenance.replayNode is not an object');
    else {
      for (const k of Object.keys(rn)) {
        if (!['kind', 'label', 'decision'].includes(k)) problems.push(`provenance.replayNode.${k} is not a published member (kind, label, decision)`);
      }
      if (!NODE_TRUST_KINDS.includes(rn.kind)) problems.push(`provenance.replayNode.kind ${JSON.stringify(rn.kind)} is not one of ${NODE_TRUST_KINDS.join(', ')}`);
      if (typeof rn.label !== 'string' || !LABEL_RE.test(rn.label)) problems.push('provenance.replayNode.label is not a plain label');
      if (rn.decision !== undefined && !(typeof rn.decision === 'string' && DECISION_ID_RE.test(rn.decision))) {
        problems.push('provenance.replayNode.decision is not an operator decision id (q-YYYYMMDDTHHMMSS-xxxxxx), and prose is never published');
      }
    }
  }
  return problems;
}

/** Throws ProvenanceNotPublishable unless the snapshot may be written. Returns the snapshot. */
export function assertPublishableProvenance(snapshot, tool) {
  const problems = publishableProblems(snapshot);
  if (problems.length) throw new ProvenanceNotPublishable(tool, problems);
  return snapshot;
}
