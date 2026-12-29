#!/usr/bin/env node
// aztec-network-config-selftest.mjs: proof that the Aztec tools read `network_config.json`
// PINNED and use only ALLOW-LISTED store hosts (lib/aztec-network-config.mjs,
// Chain-Data-Ingestion §4.4).
//
//   node tools/chain/aztec-network-config-selftest.mjs
//
// Offline. Each refusal is paired with the control it must differ from, so a check that
// passes for some other reason (an unreachable host, a parse error) does not count:
//   A. the vendored file is the one recorded (sha256), and its store hosts are EXACTLY the
//      allow-list, so a pin bump that forgets one half fails here;
//   B. the library refuses an unlisted host, a non-https scheme, a non-443 port and
//      credentials, and admits each when only that one thing is changed back;
//   C. one bad base in a list refuses the whole list;
//   D. end to end: `backfill-bodies.mjs` given a config naming an unlisted host exits 1
//      with the allow-list refusal, and its store sees ZERO requests. The control is the
//      same run with `--allow-store-host`, whose store IS asked (proof that D's zero is
//      the refusal, not an unreachable server);
//   E. `--config` names a file: an http(s) URL is refused, with ZERO requests to it, unless
//      the test-only switch is set. The control sets the switch and the same URL is read,
//      both through the library and through the real tool.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  NETWORK_CONFIG_SOURCE, PINNED_NETWORK_CONFIG, STORE_HOSTS, CONFIG_URL_TEST_SWITCH,
  readNetworkConfig, storeBases, storeUrlRefusal,
} from './lib/aztec-network-config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
let n = 0, failed = 0;
const ok = (cond, what) => { n++; if (!cond) { failed++; console.log(`FAIL ${what}`); } else console.log(`ok   ${what}`); };
const throws = (f) => { try { f(); return ''; } catch (e) { return e.message; } };

// ── A. the pin ──────────────────────────────────────────────────────────────
const bytes = readFileSync(PINNED_NETWORK_CONFIG);
ok(createHash('sha256').update(bytes).digest('hex') === NETWORK_CONFIG_SOURCE.sha256,
   `vendored network_config.json is ${NETWORK_CONFIG_SOURCE.repo}@${NETWORK_CONFIG_SOURCE.commit.slice(0, 8)} (sha256 recorded)`);
ok(/^[0-9a-f]{40}$/.test(NETWORK_CONFIG_SOURCE.commit), 'the source is a full commit sha, not a branch');
const pinned = await readNetworkConfig();
const named = new Set();
for (const net of Object.keys(pinned)) {
  for (const u of pinned[net]?.txCollectionFileStoreUrls ?? []) named.add(new URL(u).hostname);
}
ok([...named].sort().join() === [...STORE_HOSTS].sort().join(),
   `the allow-list is exactly the store hosts the pin names (${[...named].sort().join(', ')})`);
ok(storeBases(pinned, 'mainnet').length >= 1 && storeBases(pinned, 'testnet').length >= 1,
   'the pin passes its own allow-list for mainnet and testnet');

// ── B. one property at a time ───────────────────────────────────────────────
const good = 'https://aztec-labs-snapshots.com/mainnet/txs';
ok(storeUrlRefusal(good) === '', 'control: an allow-listed https base is admitted');
ok(/not on the store allow-list/.test(storeUrlRefusal('https://evil.example/mainnet/txs')), 'an unlisted host is refused');
ok(storeUrlRefusal('https://evil.example/mainnet/txs', { allowHosts: ['evil.example'] }) === '',
   'control: the same host is admitted only when the command line names it');
ok(/not https/.test(storeUrlRefusal('http://aztec-labs-snapshots.com/mainnet/txs')), 'http on a listed host is refused');
ok(/port 8443/.test(storeUrlRefusal('https://aztec-labs-snapshots.com:8443/mainnet/txs')), 'a non-443 port is refused');
ok(storeUrlRefusal('https://aztec-labs-snapshots.com:443/mainnet/txs') === '', 'control: an explicit :443 is admitted');
ok(/credentials/.test(storeUrlRefusal('https://u:p@aztec-labs-snapshots.com/mainnet/txs')), 'a URL carrying credentials is refused');
ok(/not on the store allow-list/.test(storeUrlRefusal('http://127.0.0.1:9/txs')), 'loopback is refused by default');
ok(/not on the store allow-list/.test(storeUrlRefusal('https://aztec-labs-snapshots.com.evil.example/txs')),
   'a listed name as a prefix of another domain is refused');

// ── C. one bad base refuses them all ────────────────────────────────────────
const mixed = { mainnet: { txCollectionFileStoreUrls: [good, 'https://evil.example/txs'] } };
ok(/evil\.example/.test(throws(() => storeBases(mixed, 'mainnet'))), 'a list with one unlisted host is refused whole');
ok(throws(() => storeBases({ mainnet: { txCollectionFileStoreUrls: [good] } }, 'mainnet')) === '',
   'control: the same list without it is admitted');
ok(storeBases({ mainnet: {} }, 'mainnet').length === 0, 'a network with no store yields none (callers refuse that themselves)');

// ── D. end to end through the real tool ─────────────────────────────────────
let storeHits = 0;
const store = createServer((req, res) => { storeHits++; res.writeHead(404).end(); });
const node = createServer((req, res) => {
  let body = ''; req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const { id, method } = JSON.parse(body || '{}');
    const result = method === 'node_getNodeInfo'
      ? { l1ChainId: 1, rollupVersion: 1, l1ContractAddresses: { rollupAddress: '0x' + '11'.repeat(20) } }
      : method === 'node_getBlockNumber' ? 20
      : method === 'node_getBlock' ? null : null;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
});
await new Promise((r) => store.listen(0, '127.0.0.1', r));
await new Promise((r) => node.listen(0, '127.0.0.1', r));
const dir = await mkdtemp(join(tmpdir(), 'bt-netcfg-selftest-'));
const CONFIG = join(dir, 'network_config.json');
await writeFile(CONFIG, JSON.stringify({
  mainnet: { txCollectionFileStoreUrls: [`http://127.0.0.1:${store.address().port}/mainnet/txs`] },
}));
const childEnv = { ...process.env }; delete childEnv[CONFIG_URL_TEST_SWITCH];
const run = (extra, { config = CONFIG, env = childEnv } = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [join(HERE, 'backfill-bodies.mjs'), ...extra,
    '--url', `http://127.0.0.1:${node.address().port}`, '--config', config, '--network', 'mainnet',
    '--from', '10', '--to', '12', '--quiet'], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let err = ''; p.stderr.on('data', (d) => { err += d; }); p.stdout.resume();
  p.on('close', (code) => resolve({ code, err }));
});
storeHits = 0;
const refused = await run([]);
const refusedHits = storeHits;
ok(refused.code === 1 && /not on the store allow-list/.test(refused.err),
   `backfill-bodies refuses a config naming an unlisted host (exit ${refused.code})`);
ok(refusedHits === 0, `...and its store received no request (${refusedHits})`);
storeHits = 0;
const admitted = await run(['--allow-store-host', '127.0.0.1']);
ok(!/not on the store allow-list/.test(admitted.err), 'control: admitted with --allow-store-host, no allow-list refusal');
ok(storeHits > 0, `control: ...and that run did ask the store (${storeHits} request(s)), so the zero above is the refusal`);

// ── E. a URL in --config needs the test-only switch ─────────────────────────
let cfgHits = 0;
const cfgBody = readFileSync(CONFIG);
const cfgServer = createServer((req, res) => {
  cfgHits++; res.writeHead(200, { 'content-type': 'application/json' }).end(cfgBody);
});
await new Promise((r) => cfgServer.listen(0, '127.0.0.1', r));
const CFG_URL = `http://127.0.0.1:${cfgServer.address().port}/network_config.json`;
cfgHits = 0;
let msg = '';
try { await readNetworkConfig(CFG_URL, { env: {} }); } catch (e) { msg = e.message; }
ok(/must name a file/.test(msg) && cfgHits === 0, `a URL config is refused without the switch, 0 requests (${cfgHits})`);
ok(/must name a file/.test(await readNetworkConfig(CFG_URL, { env: { [CONFIG_URL_TEST_SWITCH]: 'yes' } }).then(() => '', (e) => e.message)),
   'a switch value other than 1 does not count');
ok(/must name a file/.test(await readNetworkConfig('file:///etc/hosts', { env: { [CONFIG_URL_TEST_SWITCH]: '1' } }).then(() => '', (e) => e.message)),
   'a non-http URL is refused even with the switch');
const viaSwitch = await readNetworkConfig(CFG_URL, { env: { [CONFIG_URL_TEST_SWITCH]: '1' } });
ok(Array.isArray(viaSwitch?.mainnet?.txCollectionFileStoreUrls) && cfgHits === 1,
   'control: with the switch set the same URL is read (1 request)');
cfgHits = 0; storeHits = 0;
const urlRefused = await run(['--allow-store-host', '127.0.0.1'], { config: CFG_URL });
ok(urlRefused.code === 1 && /must name a file/.test(urlRefused.err) && cfgHits === 0,
   `backfill-bodies refuses --config <url> without the switch (exit ${urlRefused.code}, ${cfgHits} config request(s))`);
cfgHits = 0; storeHits = 0;
const urlAdmitted = await run(['--allow-store-host', '127.0.0.1'],
  { config: CFG_URL, env: { ...childEnv, [CONFIG_URL_TEST_SWITCH]: '1' } });
ok(!/must name a file/.test(urlAdmitted.err) && cfgHits === 1 && storeHits > 0,
   `control: with the switch the tool reads the URL (${cfgHits}) and reaches the store (${storeHits})`);
cfgServer.close();

store.close(); node.close(); await rm(dir, { recursive: true, force: true });

const DECLARED = 26;
console.log(`assertion count: ${n}${n === DECLARED ? ' (as declared)' : ` (DECLARED ${DECLARED})`}`);
if (failed || n !== DECLARED) { console.log(`FAIL: ${failed} failed`); process.exit(1); }
console.log('PASS: the network config is pinned and only allow-listed store hosts are used');
