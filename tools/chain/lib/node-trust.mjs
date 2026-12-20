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

export const NODE_TRUST_KINDS = Object.freeze(['operator-run', 'trusted']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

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
  const problems = [];
  if (!trustedNode) problems.push('no --trusted-node is declared');
  if (!NODE_TRUST_KINDS.includes(nodeTrust)) {
    problems.push(`--node-trust is ${nodeTrust === undefined ? 'not set' : JSON.stringify(nodeTrust)}, `
      + `not one of ${NODE_TRUST_KINDS.join(', ')}`);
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

/** What a snapshot's provenance records about the node its replays read from (§4.9). */
export function replayNodeProvenance(decl) {
  const d = assertReplayNodeDeclared(decl);
  return { url: d.node, kind: d.kind };
}

/** The declaration as given on a command line. */
export function nodeDeclarationFromArgv(argv) {
  const at = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined; };
  return { trustedNode: at('trusted-node'), nodeTrust: at('node-trust') };
}
