// redact-node-refs.mjs: remove every URL and host from text that will be PUBLISHED (a row's
// `detail` is the replay driver's stderr, which can name the node it asked). Chain-Data-
// Ingestion §4.9: no node URL or host is ever published.
//
// Replaced, in this order: any `scheme://…` URL -> `<url>`; a bracketed IPv6 address or a dotted
// IPv4 address, with any port -> `<host>`; a dotted host name (labels plus an alphabetic last
// label), with any port -> `<host>`. A name whose last label is a source or data file extension
// (`historical_state.ts`, `replay.mjs`, `ingest.nim`, …) is a FILE, not a host, and is kept, so
// a refusal still says where it came from.
const FILE_EXT = new Set(['ts', 'js', 'mjs', 'cjs', 'nim', 'json', 'wasm', 'rs', 'md', 'cpp', 'hpp',
  'cc', 'h', 'c', 'sh', 'py', 'txt', 'ct', 'bin', 'lock', 'toml', 'yaml', 'yml', 'nix', 'sol', 'nr',
  'move', 'cairo', 'tsx', 'jsx', 'map', 'log', 'html', 'css', 'proto', 'go', 'zig']);
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>()[\]{}]+/gi;
const IPV6_RE = /\[[0-9a-f:.]+\](?::\d+)?/gi;
const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g;
const HOST_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63})\b(?::\d+)?/gi;

export function redactNodeRefs(text) {
  return String(text ?? '')
    .replace(URL_RE, '<url>')
    .replace(IPV6_RE, '<host>')
    .replace(IPV4_RE, '<host>')
    .replace(HOST_RE, (m, tld) => (FILE_EXT.has(tld.toLowerCase()) ? m : '<host>'));
}
