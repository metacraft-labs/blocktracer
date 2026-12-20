// Where Aztec transaction bodies come from: `txCollectionFileStoreUrls` in
// `AztecProtocol/networks`' `network_config.json` (Chain-Data-Ingestion §4.4).
//
// PINNED, NOT LIVE. The tools run inside the fleet network. If they read the upstream
// branch live, an upstream edit could point their fetches at any host. So the default
// source is the copy vendored in `../vendor/aztec-networks/`, taken at
// NETWORK_CONFIG_SOURCE.commit, and a store base the configuration names is used only
// when it is an `https` URL whose host is on STORE_HOSTS. Anything else is refused
// and the caller fails closed; there is no fallback to another source.
//
// UPDATING THE PIN is one reviewed change: replace the vendored file, then update
// NETWORK_CONFIG_SOURCE (commit and sha256) and STORE_HOSTS together. The self-test
// checks that the file matches the recorded sha256 and that every store host it names
// is allow-listed.
//
// TESTS keep `--config <file>` to point at their own configuration. A loopback test store
// has to be admitted with an explicit `--allow-store-host 127.0.0.1`. The configuration
// alone can never widen the allow-list.
//
// `--config` NAMES A FILE. A URL is refused unless the environment sets
// BT_TEST_ALLOW_NETWORK_CONFIG_URL=1. That switch exists only for tests that serve a config over
// HTTP; no deployed unit sets it, and without it a URL never leaves this process.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const NETWORK_CONFIG_SOURCE = Object.freeze({
  repo: 'AztecProtocol/networks',
  path: 'network_config.json',
  commit: 'edda7fa3eab270d6625ffded79639f4c9edc24c5',   // main on 2026-12-19 (merge of #27, 2026-12-16)
  sha256: '5f523d790c1dcf88c963beb5b174e33d96b2a600b304a6b2bcdde03933c3e7fd',
});

export const PINNED_NETWORK_CONFIG =
  fileURLToPath(new URL('../vendor/aztec-networks/network_config.json', import.meta.url));

// Every host the pinned copy names in any network's `txCollectionFileStoreUrls`.
export const STORE_HOSTS = Object.freeze(['aztec-labs-snapshots.com', 'aztec-snapshots.ipstake.eu']);

/** The test-only switch that lets `--config` name a URL. */
export const CONFIG_URL_TEST_SWITCH = 'BT_TEST_ALLOW_NETWORK_CONFIG_URL';

/**
 * The configuration at `ref`: a file path (the default is the pinned copy). An http(s) URL
 * is read only when `env[CONFIG_URL_TEST_SWITCH]` is '1'; otherwise it is refused before
 * any request is made.
 */
export async function readNetworkConfig(ref = PINNED_NETWORK_CONFIG, { signal, env = process.env } = {}) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) {
    if (!/^https?:/i.test(ref) || env[CONFIG_URL_TEST_SWITCH] !== '1') {
      throw new Error(`--config ${ref} is a URL; --config must name a file (the pinned copy is the `
        + `default). A test that serves its config over HTTP sets ${CONFIG_URL_TEST_SWITCH}=1.`);
    }
    const res = await fetch(ref, { signal, redirect: 'error' });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${ref}`);
    return await res.json();
  }
  return JSON.parse(readFileSync(ref, 'utf8'));
}

/** `--allow-store-host a,b` (repeatable) out of an argv array: extra hosts for test stores. */
export function allowStoreHostsFromArgv(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--allow-store-host' && i + 1 < argv.length) {
      out.push(...argv[i + 1].split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));
    }
  }
  return out;
}

/** Why `url` may not be used as a store base, or '' when it may. */
export function storeUrlRefusal(url, { allowHosts = [] } = {}) {
  let u;
  try { u = new URL(url); } catch { return `not a URL: ${JSON.stringify(url)}`; }
  const host = u.hostname.toLowerCase();
  const extra = allowHosts.map((h) => h.toLowerCase());
  if (extra.includes(host)) return '';                  // admitted on the command line, any scheme
  if (!STORE_HOSTS.includes(host)) {
    return `${url}: host ${host} is not on the store allow-list (${STORE_HOSTS.join(', ')})`;
  }
  if (u.protocol !== 'https:') return `${url}: scheme ${u.protocol} is not https`;
  if (u.username || u.password) return `${url}: carries credentials`;
  if (u.port && u.port !== '443') return `${url}: port ${u.port} is not 443`;
  return '';
}

/**
 * The store bases `cfg` declares for `network`, every one checked. Throws, naming the
 * offender, if ANY of them is refused: a configuration that names one unlisted host is
 * not trusted for the others either. Returns [] when it declares none.
 */
export function storeBases(cfg, network, { allowHosts = [] } = {}) {
  const urls = cfg?.[network]?.txCollectionFileStoreUrls;
  if (urls === undefined || urls === null) return [];
  if (!Array.isArray(urls)) throw new Error(`txCollectionFileStoreUrls for ${network} is not a list`);
  for (const url of urls) {
    const why = storeUrlRefusal(url, { allowHosts });
    if (why) throw new Error(`refusing the network config: ${why}`);
  }
  return urls.slice();
}
