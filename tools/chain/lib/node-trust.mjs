// node-trust.mjs: the node a replay reads state from must be DECLARED operator-run or trusted
// (Chain-Data-Ingestion §4.9, Deployment-And-Operations §6c.5).
//
// A replay takes every pre-state value, block's data, published effect and contract from ONE node
// and checks them against nothing outside that node, so a node that answers falsely but
// consistently yields a trace that completes and is wrong. That holds for every runtime, so the
// check below applies to every replay, whatever the runtime.
//
// The declaration is configuration, never discovery: `--trusted-node URL` names the node, and
// `--node-trust operator-run|trusted` says why it is acceptable. A replay runs only when its
// `--url` IS that declared node. With no declaration the replay refuses: there is no default
// node and no default trust.

import { registerNodeRef } from './redact-node-refs.mjs';

export const NODE_TRUST_KINDS = Object.freeze(['operator-run', 'trusted']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** dRPC, the public aggregator the deployment module ships as its default, by PARSED,
 *  lower-cased host: `drpc.org` itself or any subdomain, whatever the port, path or case.
 *  A public default is never a replay node (Deployment-And-Operations §6c.5). */
export function isPublicDefaultHost(u) {
  let host;
  try { host = new URL(String(u)).hostname.toLowerCase().replace(/\.+$/, ''); } catch { return false; }
  return host === 'drpc.org' || host.endsWith('.drpc.org');
}

/** The DEFAULT public label for a node of each kind. A label is published; a URL never is. */
const DEFAULT_LABEL = Object.freeze({ 'operator-run': 'operator-run node', trusted: 'operator-trusted node' });
export const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ()_-]{0,59}$/;
/** A decision is an operator decision ID (a fleet-ask id), never prose: q-YYYYMMDDTHHMMSS-xxxxxx. */
export const DECISION_ID_RE = /^q-\d{8}T\d{6}-[0-9a-f]{6}$/;

export class ReplayNodeNotDeclared extends Error {
  constructor(problems) {
    super('refusing to replay: the node a replay reads state from must be declared operator-run '
      + 'or trusted (Chain-Data-Ingestion §4.9): ' + problems.join('; '));
    this.name = 'ReplayNodeNotDeclared';
    this.exitCode = 65;
  }
}

/** One spelling per endpoint: scheme and host lower-cased, default port and trailing slashes dropped. */
export function normaliseNodeUrl(u) {
  let p;
  try { p = new URL(String(u)); } catch { return null; }
  if (p.protocol !== 'https:' && p.protocol !== 'http:') return null;
  // PLAIN HTTP ONLY ON LOOPBACK (a local test node, or a local proxy in front of one): a
  // replay node reached over the network unencrypted could be anyone on the path.
  if (p.protocol === 'http:' && !LOOPBACK.has(p.hostname.toLowerCase())) return null;
  if (p.username || p.password || p.search || p.hash) return null;
  const port = p.port && !((p.protocol === 'https:' && p.port === '443')
    || (p.protocol === 'http:' && p.port === '80')) ? `:${p.port}` : '';
  return `${p.protocol}//${p.hostname.toLowerCase()}${port}${p.pathname.replace(/\/+$/, '')}`;
}

/** The problems with a replay's node declaration; empty when the replay may run. */
export function replayNodeProblems({ url, trustedNode, nodeTrust }) {
  // Every node named here is replaced literally in every published row detail (B3), whether
  // or not the declaration passes: a refused run's stderr names it too.
  registerNodeRef(url);
  registerNodeRef(trustedNode);
  const problems = [];
  if (!trustedNode) problems.push('no --trusted-node is declared');
  if (!NODE_TRUST_KINDS.includes(nodeTrust)) {
    problems.push(`--node-trust is ${nodeTrust === undefined ? 'not set' : JSON.stringify(nodeTrust)}, `
      + `not one of ${NODE_TRUST_KINDS.join(', ')}`);
  }
  for (const [what, u] of [['--trusted-node', trustedNode], ['the replay endpoint', url]]) {
    if (u && isPublicDefaultHost(u)) {
      problems.push(`${what} ${u} is a dRPC host, a public default, which is never a replay node (Deployment-And-Operations §6c.5)`);
    }
  }
  if (trustedNode) {
    const want = normaliseNodeUrl(trustedNode);
    const have = normaliseNodeUrl(url);
    if (want === null) problems.push(`--trusted-node ${trustedNode} is not an https URL (plain http only on loopback), without credentials, query or fragment`);
    else if (have === null) problems.push(`the replay endpoint ${url} is not an https URL (plain http only on loopback), without credentials, query or fragment`);
    else if (have !== want) problems.push(`the replay endpoint ${url} is not the declared node ${trustedNode}`);
  }
  return problems;
}

/** Throws ReplayNodeNotDeclared unless `url` is the declared node with a declared kind. */
export function assertReplayNodeDeclared(decl) {
  const problems = replayNodeProblems(decl);
  if (problems.length) throw new ReplayNodeNotDeclared(problems);
  return { node: normaliseNodeUrl(decl.url), kind: decl.nodeTrust };
}

/** What PUBLISHED data records about the node a replay read from (§4.9): its kind and a public
 *  label, NEVER its URL or host, because published snapshots, summaries and observation records
 *  are public and the node may be a private one. `nodeLabel` (from --node-label) is checked to
 *  be a plain label: no dots, colons or slashes, so a hostname cannot be passed off as one. */
export function replayNodeProvenance(decl) {
  const d = assertReplayNodeDeclared(decl);
  const label = decl.nodeLabel ?? DEFAULT_LABEL[d.kind];
  if (!LABEL_RE.test(label)) {
    throw new ReplayNodeNotDeclared([`--node-label ${JSON.stringify(label)} is not a plain label `
      + '(letters, digits, spaces, ( ) _ -; at most 60; no dots, colons or slashes, so never a host)']);
  }
  return { kind: d.kind, label };
}

/** The provenance members a published Aztec snapshot carries: an ALLOW-list (as infra's
 *  published-provenance.jq), so a member an older build or a later producer writes (a node URL
 *  under any name) is DROPPED unless named here. The followers' own members, plus the ones a
 *  frozen, re-recorded or generated snapshot carries. */
export const PUBLISHED_PROVENANCE_MEMBERS = Object.freeze(['kind', 'chain', 'label', 'replayNode',
  'capturedAt', 'firstCapturedAt', 'recorder', 'prestateStrategy', 'nodeVersion', 'l1ChainId',
  'rollupVersion', 'rollupAddress', 'runtimeCommit', 'tool', 'range', 'rerecordings',
  'generatedRecordings', 'frozen', 'frozenAt', 'completeBlocks', 'note', 'of']);

/** Provenance as it may be PUBLISHED: only the allow-listed members; `replayNode` cut to its
 *  kind, label and decision; each re-recording entry without a `url`. */
export function publishableProvenance(p) {
  const out = {};
  for (const k of PUBLISHED_PROVENANCE_MEMBERS) if (p && Object.hasOwn(p, k)) out[k] = p[k];
  if (out.replayNode && typeof out.replayNode === 'object') {
    const { kind, label, decision } = out.replayNode;
    out.replayNode = { kind, label, ...(decision === undefined ? {} : { decision }) };
  }
  if (Array.isArray(out.rerecordings)) {
    out.rerecordings = out.rerecordings.map((r) => {
      if (!r || typeof r !== 'object') return r;
      const { url, ...rest } = r;
      return rest;
    });
  }
  return out;
}

/** The declaration as given on a command line. */
export function nodeDeclarationFromArgv(argv) {
  const at = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined; };
  return { trustedNode: at('trusted-node'), nodeTrust: at('node-trust'), nodeLabel: at('node-label') };
}
