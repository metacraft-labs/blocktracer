// cross-check-url.mjs: the interim cross-check's second node, parsed strictly
// (Chain-Data-Ingestion §4.9; lib/body-proxy.mjs `crossCheckUrl`).
//
// A second node is only worth asking if it is a DIFFERENT, independent node reached safely, so
// the URL is refused when it is malformed, given twice or without a value, plain http off
// loopback, the primary node itself, or any dRPC host (the primary's own substrate today).

import { registerNodeRef } from './redact-node-refs.mjs';
import { isPublicDefaultHost } from './node-trust.mjs';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export class CrossCheckUrlRefused extends Error {
  constructor(why) {
    super(`refusing --cross-check-url: ${why} (Chain-Data-Ingestion §4.9)`);
    this.name = 'CrossCheckUrlRefused';
    this.exitCode = 2;
  }
}

/** One spelling per endpoint, or null when it is not an acceptable node URL. */
export function normaliseCrossCheckUrl(u) {
  let p;
  try { p = new URL(String(u)); } catch { return null; }
  if (p.protocol !== 'https:' && !(p.protocol === 'http:' && LOOPBACK.has(p.hostname.toLowerCase()))) return null;
  if (p.username || p.password || p.search || p.hash) return null;
  const port = p.port && !((p.protocol === 'https:' && p.port === '443')
    || (p.protocol === 'http:' && p.port === '80')) ? `:${p.port}` : '';
  // "node.example.org." is the same host as "node.example.org".
  return `${p.protocol}//${p.hostname.toLowerCase().replace(/\.+$/, '')}${port}${p.pathname.replace(/\/+$/, '')}`;
}

/**
 * The second node from a command line: `--cross-check-url URL` or `--cross-check-url=URL`.
 * Returns '' when the flag is absent (the cross-check is off). Throws CrossCheckUrlRefused on
 * any doubt, so a run never proceeds believing it is cross-checked when it is not.
 */
export function crossCheckUrlFromArgv(argv, primaryUrl) {
  const found = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cross-check-url') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new CrossCheckUrlRefused('the flag has no value');
      found.push(v); i++;
    } else if (a.startsWith('--cross-check-url=')) {
      const v = a.slice('--cross-check-url='.length);
      if (!v) throw new CrossCheckUrlRefused('the flag has no value');
      found.push(v);
    }
  }
  if (found.length === 0) return '';
  for (const f of found) registerNodeRef(f); // replaced literally in every row detail (B3)
  if (found.length > 1) throw new CrossCheckUrlRefused(`given ${found.length} times`);
  const url = normaliseCrossCheckUrl(found[0]);
  if (url === null) {
    throw new CrossCheckUrlRefused(`${found[0]} is not an https URL (plain http only on loopback) without credentials, query or fragment`);
  }
  const host = new URL(url).hostname;
  if (isPublicDefaultHost(url)) {
    throw new CrossCheckUrlRefused(`${host} is a dRPC host, the primary's own substrate, so it is not an independent node`);
  }
  if (primaryUrl && normaliseCrossCheckUrl(primaryUrl) === url) {
    throw new CrossCheckUrlRefused(`${found[0]} is the primary node itself`);
  }
  return url;
}
