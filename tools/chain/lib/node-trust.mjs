// node-trust.mjs: the node a replay reads state from must be DECLARED operator-run, trusted
// or trusted-public (Chain-Data-Ingestion §4.9, Deployment-And-Operations §6c.5).
//
// A replay takes every pre-state value, block's data, published effect and contract from ONE node
// and checks them against nothing outside that node, so a node that answers falsely but
// consistently yields a trace that completes and is wrong. That holds for every runtime, so the
// check below applies to every replay, whatever the runtime.
//
// The declaration is configuration, never discovery: `--trusted-node URL` names the node, and
// `--node-trust operator-run|trusted|trusted-public` says why it is acceptable. A replay runs only when its
// `--url` IS that declared node. With no declaration the replay refuses: there is no default
// node and no default trust.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerNodeRef } from './redact-node-refs.mjs';

export const NODE_TRUST_KINDS = Object.freeze(['operator-run', 'trusted', 'trusted-public']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** dRPC, the public aggregator the deployment module ships as its default, by PARSED,
 *  lower-cased host: `drpc.org` itself or any subdomain, whatever the port, path or case.
 *  A public default is a replay node only through the reviewed override below
 *  (Deployment-And-Operations §6c.5). */
export function isPublicDefaultHost(u) {
  let host;
  try { host = new URL(String(u)).hostname.toLowerCase().replace(/\.+$/, ''); } catch { return false; }
  return host === 'drpc.org' || host.endsWith('.drpc.org');
}

/** The DEFAULT public label for a node of each kind. A label is published; a URL never is. */
const DEFAULT_LABEL = Object.freeze({ 'operator-run': 'operator-run node', trusted: 'operator-trusted node',
  'trusted-public': 'operator-trusted public node' });
export const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ()_-]{0,59}$/;
/** A decision is an operator decision ID (a fleet-ask id), never prose: q-YYYYMMDDTHHMMSS-xxxxxx. */
export const DECISION_ID_RE = /^q-\d{8}T\d{6}-[0-9a-f]{6}$/;

export class ReplayNodeNotDeclared extends Error {
  constructor(problems) {
    super('refusing to replay: the node a replay reads state from must be declared operator-run, '
      + 'trusted or trusted-public (Chain-Data-Ingestion §4.9): ' + problems.join('; '));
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
  // "node.example.org." is the same host as "node.example.org".
  return `${p.protocol}//${p.hostname.toLowerCase().replace(/\.+$/, '')}${port}${p.pathname.replace(/\/+$/, '')}`;
}

// ── THE NARROW OVERRIDE (Chain-Data-Ingestion §4.9; trusted-public-nodes.json) ─────────────────
// A public node is a replay node only by an entry in the REVIEWED config: one exact endpoint per
// chain, a format-checked operator decision and the day it was given, a last day if the decision
// has one, and the cross-check ON wherever an independent second node exists.
export const TRUSTED_PUBLIC_CONFIG = join(dirname(fileURLToPath(import.meta.url)), '../trusted-public-nodes.json');
const isLoopback = (u) => { try { return LOOPBACK.has(new URL(String(u)).hostname.toLowerCase()); } catch { return true; } };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const day = (d) => Date.parse(`${d}T00:00:00Z`);
const ENTRY_MEMBERS = ['chain', 'endpoint', 'decision', 'decidedOn', 'expires', 'crossCheck'];

export function loadTrustedPublic(path = TRUSTED_PUBLIC_CONFIG) {
  const c = JSON.parse(readFileSync(path, 'utf8'));
  if (c.format !== 'blocktracer/trusted-public-nodes@1' || !Array.isArray(c.entries)) {
    throw new Error(`${path}: not a blocktracer/trusted-public-nodes@1 file`);
  }
  return c.entries;
}

/** Why an entry is not a valid override, or [] when it is (ignoring expiry, checked at use). */
export function trustedPublicEntryProblems(e) {
  const p = [];
  if (!e || typeof e !== 'object') return ['an entry is not an object'];
  if (typeof e.chain !== 'string' || !e.chain) p.push('no chain');
  if (normaliseNodeUrl(e.endpoint) === null || !String(e.endpoint).startsWith('https://')) p.push(`endpoint ${e.endpoint} is not one exact https URL`);
  else if (/[*?]/.test(e.endpoint)) p.push('endpoint has a wildcard');
  else if (!isPublicDefaultHost(e.endpoint)) p.push(`endpoint ${e.endpoint} is not a public default; an override is only for one`);
  const asked = DECISION_ID_RE.test(String(e.decision ?? ''))
    ? e.decision.replace(/^q-(\d{4})(\d{2})(\d{2}).*$/, '$1-$2-$3') : null;
  if (!asked) p.push(`decision ${JSON.stringify(e.decision)} is not a fleet-ask id q-YYYYMMDDTHHMMSS-xxxxxx`);
  if (!DATE_RE.test(String(e.decidedOn ?? '')) || Number.isNaN(day(e.decidedOn))) p.push('decidedOn is not YYYY-MM-DD');
  // The id carries the day the question was ASKED; the answer comes that day or later.
  else if (asked && e.decidedOn < asked) p.push(`decidedOn ${e.decidedOn} is before the question was asked (${asked})`);
  // A misspelled `expires` must not read as "no last day".
  for (const k of Object.keys(e)) if (!ENTRY_MEMBERS.includes(k)) p.push(`unknown member ${JSON.stringify(k)}`);
  // No last day: the entry holds until it is removed. A member that is there must be a date.
  if ('expires' in e) {
    if (!DATE_RE.test(String(e.expires)) || Number.isNaN(day(e.expires))) p.push('expires is not YYYY-MM-DD');
    else if (e.expires < e.decidedOn) p.push(`expires ${e.expires} is before decidedOn ${e.decidedOn}`);
  }
  const cc = e.crossCheck;
  if (!cc || (cc.required !== true && cc.required !== false)) p.push('crossCheck.required is not stated');
  else if (cc.required === false && !(typeof cc.reason === 'string' && cc.reason.trim())) p.push('crossCheck is not required but no reason is stated');
  return p;
}

/** The override for a replay against a PUBLIC node: problems, or [] and the entry. */
export function trustedPublicProblems({ url, chain, crossCheckUrl, now = new Date(), entries }) {
  const want = normaliseNodeUrl(url);
  const mine = (entries ?? []).filter((e) => e?.chain === chain);
  if (mine.length > 1) return { problems: [`${mine.length} trusted-public entries for chain ${chain}; one is allowed`] };
  const e = mine[0];
  if (!e || want === null || normaliseNodeUrl(e.endpoint) !== want) {
    return { problems: [`no reviewed trusted-public entry names ${url} for chain ${chain}`] };
  }
  const problems = trustedPublicEntryProblems(e).map((x) => `trusted-public entry for ${chain}: ${x}`);
  if (!problems.length && now.getTime() < day(e.decidedOn)) {
    problems.push(`trusted-public entry for ${chain}: decidedOn ${e.decidedOn} is in the future`);
  }
  if (!problems.length && e.expires !== undefined && now.getTime() >= day(e.expires) + 86_400_000) {
    problems.push(`trusted-public entry for ${chain} EXPIRED on ${e.expires} (decision ${e.decision}); the refusal is back`);
  }
  if (!problems.length && e.crossCheck.required && !crossCheckUrl) {
    problems.push(`trusted-public entry for ${chain} requires the cross-check (an independent node exists): pass --cross-check-url`);
  }
  // A second node on this machine may be a proxy in front of the first one.
  if (!problems.length && crossCheckUrl && isLoopback(crossCheckUrl)) {
    problems.push(`trusted-public entry for ${chain}: the cross-check node is on loopback, which may be the same node again`);
  }
  return { problems, entry: e };
}

/** The problems with a replay's node declaration; empty when the replay may run. */
export function replayNodeProblems({ url, trustedNode, nodeTrust, chain, crossCheckUrl, now, entries }) {
  // Every node named here is replaced literally in every published row detail (B3), whether
  // or not the declaration passes: a refused run's stderr names it too.
  registerNodeRef(url);
  registerNodeRef(trustedNode);
  const problems = [];
  // A PUBLIC node only as 'trusted-public', and only through the reviewed override.
  if (nodeTrust === 'trusted-public') {
    if (!isPublicDefaultHost(url)) problems.push(`--node-trust trusted-public is only for a public node; ${url} is not one`);
    else problems.push(...trustedPublicProblems({ url, chain, crossCheckUrl, now,
      entries: entries ?? loadTrustedPublic() }).problems);
  }
  if (!trustedNode) problems.push('no --trusted-node is declared');
  if (!NODE_TRUST_KINDS.includes(nodeTrust)) {
    problems.push(`--node-trust is ${nodeTrust === undefined ? 'not set' : JSON.stringify(nodeTrust)}, `
      + `not one of ${NODE_TRUST_KINDS.join(', ')}`);
  }
  for (const [what, u] of [['--trusted-node', trustedNode], ['the replay endpoint', url]]) {
    if (u && isPublicDefaultHost(u) && nodeTrust !== 'trusted-public') {
      problems.push(`${what} ${u} is a dRPC host, a public default, which is a replay node only as trusted-public (Deployment-And-Operations §6c.5)`);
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
  if (d.kind === 'trusted-public') {
    // the decision id, never the host: {kind, label, decision}
    const { entry } = trustedPublicProblems({ ...decl, entries: decl.entries ?? loadTrustedPublic() });
    // The label is ours for this kind: free text beside it could call the node something else.
    if (decl.nodeLabel !== undefined) throw new ReplayNodeNotDeclared(['--node-label is not for a trusted-public node; its label is fixed']);
    return { kind: d.kind, label, decision: entry.decision };
  }
  if (!LABEL_RE.test(label)) {
    throw new ReplayNodeNotDeclared([`--node-label ${JSON.stringify(label)} is not a plain label `
      + '(letters, digits, spaces, ( ) _ -; at most 60; no dots, colons or slashes, so never a host)']);
  }
  return { kind: d.kind, label };
}

/** The node of ONE RUN: declared when the run starts (it throws otherwise), with what every row and
 *  snapshot of the run records about it. A declaration can end while the run is going on, so
 *  `refusedNow()` is asked again before each replay: null, or why there may be no further one. What
 *  was replayed before that keeps its record: the node was a declared one then. */
export function declaredReplayNode(decl) {
  const provenance = Object.freeze(replayNodeProvenance(decl));
  return Object.freeze({
    provenance,
    refusedNow(now = decl.now) {
      // A list that cannot be read now allows nothing, and the run still saves what it has.
      let problems;
      try { problems = replayNodeProblems({ ...decl, now }); }
      catch (e) { problems = [`the list of trusted public nodes cannot be read: ${e.message}`]; }
      return problems.length ? new ReplayNodeNotDeclared(problems).message : null;
    },
  });
}

/** The problems with a recorded replay node, named by its path: {kind, label}, and the decision
 *  where the kind needs one. */
export function recordedReplayNodeProblems(rn, path) {
  if (!rn || typeof rn !== 'object' || Array.isArray(rn)) return [`${path} is not an object`];
  const problems = [];
  for (const k of Object.keys(rn)) {
    if (!['kind', 'label', 'decision'].includes(k)) problems.push(`${path}.${k} is not a published member (kind, label, decision)`);
  }
  if (!NODE_TRUST_KINDS.includes(rn.kind)) problems.push(`${path}.kind ${JSON.stringify(rn.kind)} is not one of ${NODE_TRUST_KINDS.join(', ')}`);
  if (typeof rn.label !== 'string' || !LABEL_RE.test(rn.label)) problems.push(`${path}.label is not a plain label`);
  if (rn.decision === undefined) {
    if (rn.kind === 'trusted-public') problems.push(`${path}.decision is missing: a trusted-public node is one by a decision`);
  } else if (!(typeof rn.decision === 'string' && DECISION_ID_RE.test(rn.decision))) {
    problems.push(`${path}.decision is not an operator decision id (q-YYYYMMDDTHHMMSS-xxxxxx), and prose is never published`);
  }
  return problems;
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
