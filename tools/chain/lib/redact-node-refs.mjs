// redact-node-refs.mjs: remove every URL and host from text that will be PUBLISHED (a row's
// `detail` is the replay driver's stderr, which can name the node it asked). Chain-Data-
// Ingestion §4.9: no node URL or host is ever published.
//
// In this order:
//   1. the DECLARED nodes, literally: every host (and every address it resolved to) that a
//      tool registered with registerNodeRef / resolveNodeRefs -> `<node>`, whatever shape
//      surrounds it;
//   2. a token with percent-escapes whose DECODED form holds a URL or host -> `<url>`;
//   3. any `scheme://…` URL -> `<url>`;
//   4. an IPv6 address, bracketed or not (a token with `::`, or with four or more colons),
//      with any port -> `<host>`;
//   5. a dotted IPv4 address, with any port -> `<host>`;
//   6. a dotted host name -> `<host>`, unless its last label is a source-file extension that is
//      NOT a top-level domain (`historical_state.ts`, `replay.mjs:42`, `ingest.nim`), so a
//      refusal still says where it came from. `.sh`, `.md`, `.rs`, `.py`, `.cc`, `.nr` are
//      ccTLDs and are never kept;
//   7. a single-label host with a port (`aztec-node-01:8080`, `localhost:8545`) -> `<host>`.
import { lookup } from 'node:dns/promises';

// File extensions that are not delegated top-level domains: a name ending in one is a file.
const FILE_EXT = new Set(['ts', 'js', 'mjs', 'cjs', 'nim', 'json', 'wasm', 'cpp', 'hpp', 'h', 'c',
  'txt', 'ct', 'toml', 'yaml', 'yml', 'nix', 'cairo', 'tsx', 'jsx', 'proto', 'zig', 'wat']);
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>()[\]{}]+/gi;
const IPV6_BRACKET_RE = /\[[0-9a-f:.]+\](?::\d+)?/gi;
const IPV6_BARE_RE = /(?<![\w:.])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,8}(?:\.\d{1,3}){0,3}(?![\w:])/gi;
// digits and dots are the only boundaries: an address glued to a letter (`ip10.0.0.5`) is one too
const IPV4_RE = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?!\d|\.\d)/g;
const HOST_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63})\b(?::\d+)?/gi;
const LABEL_PORT_RE = /(?<![\w.\/@:<-])[a-z][a-z0-9-]{0,62}:\d{2,5}\b(?!\.\d|:\d)/gi;
const PERCENT_RE = /[^\s'"<>]*%[0-9a-f]{2}[^\s'"<>]*/gi;

const declared = new Set();

/** Register a node this process talks to (a URL or a bare host): it is replaced LITERALLY in
 *  everything redactNodeRefs returns. Unparseable input registers nothing. */
export function registerNodeRef(u) {
  if (!u) return;
  let host = String(u);
  try { host = new URL(String(u)).hostname; } catch { /* a bare host */ }
  host = host.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (host.length >= 3) declared.add(host);
}

/** Resolve every registered host and register its addresses too. A host that does not resolve
 *  is still redacted by name. Awaited once at start-up, after the declaration is checked. */
export async function resolveNodeRefs() {
  for (const host of [...declared]) {
    try {
      for (const a of await lookup(host, { all: true })) declared.add(a.address.toLowerCase());
    } catch { /* not resolvable here: the name itself is still replaced */ }
  }
}

/** The registered literals (for selftests). */
export const declaredNodeRefs = () => [...declared];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The declared literal as a regex with TOKEN BOUNDARIES chosen per kind, so it is never cut
 *  out of a neighbour and never misses itself:
 *   - IPv6 (any `::` form): no hex digit, `:` or `.` on either side. `fd00::5` is not inside
 *     `fd00::55` or `fd00::5:8` (a different address); a port is written `[fd00::5]:8545`;
 *   - IPv4: no digit or `.` before and no digit or `.digit` after (a letter is not a boundary:
 *     `ip10.0.0.5` holds the node); `:port` may follow;
 *   - a host name (single-label `geth` or an FQDN): no label character or `.label` on either
 *     side; `:port` may follow, and so may a `:` after it (`dial tcp geth:8545: connect`). */
function literalRe(lit, flags) {
  const e = escapeRe(lit);
  if (lit.includes(':')) return new RegExp(`(?<![0-9a-f:.])${e}(?![0-9a-f:.])`, flags);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lit)) return new RegExp(`(?<![\\d.])${e}(?!\\d|\\.\\d)`, flags);
  return new RegExp(`(?<![\\w.-])${e}(?![\\w-]|\\.[\\w-])`, flags);
}

function isV6(tok) {
  const t = tok.replace(/^\[|\](?::\d+)?$/g, '');
  return /[0-9a-f]/i.test(t) && (t.includes('::') || (t.match(/:/g) ?? []).length >= 4);
}

function redactPlain(text) {
  return text
    .replace(URL_RE, '<url>')
    .replace(IPV6_BRACKET_RE, '<host>')
    .replace(IPV6_BARE_RE, (m) => (isV6(m) ? '<host>' : m))
    .replace(IPV4_RE, '<host>')
    .replace(HOST_RE, (m, tld) => (FILE_EXT.has(tld.toLowerCase()) ? m : '<host>'))
    .replace(LABEL_PORT_RE, '<host>');
}

function decodePercent(s) {
  return s.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

export function redactNodeRefs(text) {
  let s = String(text ?? '');
  // longest first, so a host is never half-replaced by a registered suffix of it
  for (const lit of [...declared].sort((a, b) => b.length - a.length)) {
    s = s.replace(literalRe(lit, 'gi'), '<node>');
  }
  s = s.replace(PERCENT_RE, (tok) => {
    const dec = decodePercent(decodePercent(tok));
    return redactPlain(dec) !== dec || [...declared].some((l) => literalRe(l, 'i').test(dec)) ? '<url>' : tok;
  });
  return redactPlain(s);
}
