#!/usr/bin/env node
// node-trust-selftest.mjs: proof that a replay refuses unless the node it reads state from is
// DECLARED operator-run, trusted or trusted-public (lib/node-trust.mjs, Chain-Data-Ingestion §4.9).
//
//   node tools/chain/node-trust-selftest.mjs
//
// Offline. Each refusal is paired with the control it must differ from:
//   A. the library: no declaration, a missing or unknown kind, a different node, and a non-plain
//      URL each refuse; the same input with only that one thing put right is admitted;
//   B. spelling: the same endpoint written with a trailing slash, an explicit default port or
//      upper-case host is the SAME node; a different path, port or scheme is not;
//   C. end to end: `follow-chain.mjs` with everything a replay needs EXCEPT the declaration exits
//      65 with the refusal, and a local node sees ZERO requests. The control is the same run with
//      the declaration: it gets past the check (a different outcome, no refusal message);
//   D. `ingest-range.mjs` checks the declaration in its replay session BEFORE it starts the body
//      proxy that forwards to the node (source order, since a session needs a sealed input);
//   E. end to end, every other producer that replays refuses (exit 2) with ZERO requests to the
//      node: `ingest-range --replay` (before fetching the range), `capture-chain`, and
//      `rerecord-snapshot` (whose URL comes from the snapshot's own provenance); controls show
//      the same runs with the declaration DO reach the node;
//   F. plain http only on loopback; and every producer records the node in its provenance.
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  NODE_TRUST_KINDS, ReplayNodeNotDeclared, assertReplayNodeDeclared, replayNodeProblems,
  normaliseNodeUrl, nodeDeclarationFromArgv, replayNodeProvenance, publishableProvenance, isPublicDefaultHost,
  loadTrustedPublic, trustedPublicEntryProblems, declaredReplayNode,
} from './lib/node-trust.mjs';
import { useMetaDatV7Stub } from './lib/meta-dat-v7-stub.mjs';
// The replaying tools this runs as children refuse to start without a meta.dat 7 converter.
useMetaDatV7Stub();

const HERE = dirname(fileURLToPath(import.meta.url));
// THE DECLARED COUNT. Every arm below is offline and host-independent, so this is the total,
// and `ci.yml`'s step for this suite states the same figure (`refusal-selftest.mjs` compares
// the two). A run that executes a different number of arms fails, so an arm that stopped
// running cannot pass by being absent.
const BASE_ARMS = 246;
let n = 0, failed = 0;
const ok = (cond, what) => { n++; if (!cond) { failed++; console.log(`FAIL ${what}`); } else console.log(`ok   ${what}`); };
const N = 'https://node.example.org';

// ── A. the library ──────────────────────────────────────────────────────────────────────────
ok(NODE_TRUST_KINDS.join() === 'operator-run,trusted,trusted-public', 'A0 the three kinds, and only them');
ok(replayNodeProblems({ url: N }).length === 2, 'A1 no declaration at all: refused (node and kind both missing)');
ok(replayNodeProblems({ url: N, trustedNode: N, nodeTrust: 'operator-run' }).length === 0, 'A1 control: declared operator-run is admitted');
ok(replayNodeProblems({ url: N, trustedNode: N }).some((p) => p.includes('--node-trust')), 'A2 a node with no kind: refused');
ok(replayNodeProblems({ url: N, trustedNode: N, nodeTrust: 'public' }).some((p) => p.includes('"public"')), 'A3 an unknown kind: refused, naming it');
ok(replayNodeProblems({ url: N, trustedNode: N, nodeTrust: 'trusted' }).length === 0, 'A3 control: the kind put right is admitted');
ok(replayNodeProblems({ url: 'https://aztec.drpc.org', trustedNode: N, nodeTrust: 'trusted' }).some((p) => p.includes('is not the declared node')),
  'A4 a replay endpoint other than the declared node: refused');
ok(replayNodeProblems({ url: 'https://u:p@node.example.org', trustedNode: N, nodeTrust: 'trusted' }).length === 1, 'A5 credentials in the URL: refused');
ok(replayNodeProblems({ url: `${N}/?x=1`, trustedNode: N, nodeTrust: 'trusted' }).length === 1, 'A5 a query string: refused');
ok(replayNodeProblems({ url: 'ftp://node.example.org', trustedNode: N, nodeTrust: 'trusted' }).length === 1, 'A5 a non-http scheme: refused');
let thrown = null;
try { assertReplayNodeDeclared({ url: N }); } catch (e) { thrown = e; }
ok(thrown instanceof ReplayNodeNotDeclared && thrown.exitCode === 65 && thrown.message.includes('§4.9'), 'A6 assert throws ReplayNodeNotDeclared, exit 65, citing §4.9');
ok(assertReplayNodeDeclared({ url: N, trustedNode: N, nodeTrust: 'trusted' }).kind === 'trusted', 'A6 control: assert returns the declared kind');
const d = nodeDeclarationFromArgv(['--url', N, '--trusted-node', N, '--node-trust', 'operator-run']);
ok(d.trustedNode === N && d.nodeTrust === 'operator-run', 'A7 the declaration is read from argv');
ok(nodeDeclarationFromArgv(['--trusted-node']).trustedNode === undefined, 'A7 a flag with no value is no declaration');

// ── B. spelling ─────────────────────────────────────────────────────────────────────────────
for (const same of [`${N}/`, 'https://NODE.example.org', 'https://node.example.org:443']) {
  ok(normaliseNodeUrl(same) === normaliseNodeUrl(N), `B1 ${same} is the same node`);
}
for (const other of ['https://node.example.org:8443', 'http://node.example.org', 'https://node.example.org/rpc', 'https://other.example.org']) {
  ok(normaliseNodeUrl(other) !== normaliseNodeUrl(N), `B2 ${other} is a different node`);
}

// ── C. end to end: follow-chain ─────────────────────────────────────────────────────────────
let requests = 0;
const server = createServer((req, res) => { requests++; res.writeHead(500); res.end(); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const local = `http://127.0.0.1:${server.address().port}`;
const tmp = await mkdtemp(join(tmpdir(), 'node-trust-selftest-'));
for (const f of ['avm.wasm', 'ct.wasm']) await writeFile(join(tmp, f), '');
const run = (extra) => new Promise((resolve) => {
  const p = spawn(process.execPath, [join(HERE, 'follow-chain.mjs'), '--runtime', tmp, '--avm', join(tmp, 'avm.wasm'),
    '--ct-writer', join(tmp, 'ct.wasm'), '--url', local, '--snapshot', join(tmp, 'snap'),
    '--deadline-min', '0', '--until', '1', ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (b) => { err += b; });
  const t = setTimeout(() => p.kill('SIGKILL'), 30000);
  p.on('exit', (code) => { clearTimeout(t); resolve({ code, err }); });
});
const before = requests;
const refused = await run([]);
ok(refused.code === 65 && refused.err.includes('refusing to replay') && refused.err.includes('no --trusted-node'),
  `C1 follow-chain with no declaration exits 65 with the refusal (got ${refused.code})`);
ok(requests === before, `C1 the node saw ZERO requests from the refused run (saw ${requests - before})`);
const mism = await run(['--trusted-node', 'https://other.example.org', '--node-trust', 'trusted']);
ok(mism.code === 65 && mism.err.includes('is not the declared node'), 'C2 a declaration naming another node: exits 65');
const control = await run(['--trusted-node', local, '--node-trust', 'operator-run']);
ok(control.code !== 65 && !control.err.includes('refusing to replay'),
  `C3 control: with the declaration it gets past the check (exit ${control.code}, no refusal)`);
server.close();
await rm(tmp, { recursive: true, force: true });

// ── D. ingest-range checks before it starts the body proxy ──────────────────────────────────
const src = readFileSync(join(HERE, 'ingest-range.mjs'), 'utf8');
const session = src.slice(src.indexOf('async function openReplaySession('));
const check = session.indexOf('REPLAY_NODE.refusedNow()');
const proxy = session.indexOf('startBodyProxy(');
ok(check > 0 && proxy > 0 && check < proxy, 'D1 ingest-range: the declaration is checked before the body proxy starts');
ok(/if \(nodeRefused\) return \{ ok: false/.test(session), 'D2 ingest-range: an undeclared node ends the session (ok: false)');

// ── E. every other producer that replays, end to end ─────────────────────────────────────────
{
  let hits = 0;
  const node = createServer((req, res) => { hits++; res.writeHead(500); res.end(); });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  const nodeUrl = `http://127.0.0.1:${node.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'node-trust-producers-'));
  for (const f of ['avm.wasm', 'ct.wasm']) await writeFile(join(dir, f), '');
  // capture-chain checks the runtime can resolve artifacts before it asks the node.
  await mkdir(join(dir, 'replay/src'), { recursive: true });
  await writeFile(join(dir, 'replay/src/artifact_resolution.ts'), '');
  await writeFile(join(dir, 'snapshot.json'), JSON.stringify({ format: 'blocktracer/chain-snapshot@4',
    provenance: { chain: 'aztec-testnet', endpoint: nodeUrl }, transactions: [] }, null, 2) + '\n');
  const tool = (file, args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [join(HERE, file), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (b) => { err += b; });
    const t = setTimeout(() => p.kill('SIGKILL'), 30000);
    p.on('exit', (code) => { clearTimeout(t); resolve({ code, err }); });
  });
  const decl = ['--trusted-node', nodeUrl, '--node-trust', 'operator-run'];
  const common = ['--runtime', dir, '--avm', join(dir, 'avm.wasm'), '--ct-writer', join(dir, 'ct.wasm'), '--node', process.execPath];
  const cases = [
    ['ingest-range.mjs --replay', 'ingest-range.mjs', ['--url', nodeUrl, '--from', '10', '--to', '11', '--replay', '--no-publish',
      '--state', join(dir, 'state'), ...common]],
    ['capture-chain.mjs', 'capture-chain.mjs', ['--url', nodeUrl, '--out', join(dir, 'out'), ...common]],
    ['rerecord-snapshot.mjs (URL from the snapshot)', 'rerecord-snapshot.mjs', ['--dir', dir, ...common]],
    ['rerecord-snapshot.mjs --dry-run', 'rerecord-snapshot.mjs', ['--dir', dir, '--dry-run', ...common]],
  ];
  for (const [what, file, args] of cases) {
    const before = hits;
    const r = await tool(file, args);
    ok(r.code === 2 && r.err.includes('refusing to replay'), `E ${what}: no declaration exits 2 with the refusal (got ${r.code})`);
    ok(hits === before, `E ${what}: ZERO requests to the node (saw ${hits - before})`);
  }
  // Controls: the same runs, declared, get past the check. ingest-range and capture-chain then
  // ask the node (proof the zero above is the refusal, not an unreachable node); rerecord has
  // nothing to replay in an empty snapshot, so its control is "no refusal".
  for (const [what, file, args] of cases) {
    const before = hits;
    const r = await tool(file, [...args, ...decl]);
    const reached = file === 'rerecord-snapshot.mjs' ? true : hits > before;
    ok(!r.err.includes('refusing to replay') && reached,
      `E ${what}: control, declared: no refusal${file === 'rerecord-snapshot.mjs' ? '' : `, and the node was asked (${hits - before})`}`);
  }
  node.close();
  await rm(dir, { recursive: true, force: true });
}

// ── F. plain http only on loopback; provenance records the node ──────────────────────────────
ok(replayNodeProblems({ url: 'http://node.example.org', trustedNode: 'http://node.example.org', nodeTrust: 'trusted' }).length > 0,
  'F1 plain http to a non-loopback host is refused');
ok(replayNodeProblems({ url: 'http://127.0.0.1:8080', trustedNode: 'http://127.0.0.1:8080', nodeTrust: 'operator-run' }).length === 0,
  'F1 control: plain http on loopback is admitted');
const prov = replayNodeProvenance({ url: `${N}/`, trustedNode: N, nodeTrust: 'operator-run' });
ok(prov.kind === 'operator-run' && prov.label === 'operator-run node' && Object.keys(prov).sort().join() === 'kind,label',
  'F2 the published record of a node of our own is {kind, label} only: no URL, no host');
for (const f of ['follow-chain.mjs', 'ingest-range.mjs', 'capture-chain.mjs', 'rerecord-snapshot.mjs']) {
  ok(/provenance[\s\S]*replayNode(: | = )REPLAY_NODE\.provenance/.test(readFileSync(join(HERE, f), 'utf8')), `F3 ${f} records the replay node in its provenance`);
}

// ── G. dRPC by parsed host, every bypass fr-1 named ──────────────────────────────────────────
for (const u of ['https://aztec.drpc.org', 'https://drpc.org', 'https://AZTEC.DRPC.ORG', 'https://aztec.drpc.org:8443/x',
  'https://aztec.drpc.org//', 'https://a.b.drpc.org/rpc', 'https://aztec.drpc.org./']) {
  ok(isPublicDefaultHost(u), `G1 ${u} is a dRPC host`);
  ok(replayNodeProblems({ url: u, trustedNode: u, nodeTrust: 'trusted' }).some((x) => x.includes('dRPC host')),
    `G1 …and a declared ${u} is refused`);
}
for (const u of ['https://notdrpc.org', 'https://drpc.org.example.com', 'https://aztec-node.example.org']) {
  ok(!isPublicDefaultHost(u), `G2 control: ${u} is not a dRPC host`);
}

// ── H. privacy: no node URL or host is published ────────────────────────────────────────────
ok(Object.keys(publishableProvenance({ chain: 'c', endpoint: N, label: 'x' })).join() === 'chain,label', 'H1 publishable provenance drops endpoint');
let badLabel = null;
try { replayNodeProvenance({ url: N, trustedNode: N, nodeTrust: 'operator-run', nodeLabel: 'node.example.org' }); } catch (e) { badLabel = e; }
ok(badLabel instanceof ReplayNodeNotDeclared, 'H2 a label that is a hostname is refused');
ok(replayNodeProvenance({ url: N, trustedNode: N, nodeTrust: 'operator-run', nodeLabel: 'ING-5 node (mainnet)' }).label === 'ING-5 node (mainnet)',
  'H2 control: a plain label is published as given');
// DISCOVERED, not a hard-coded list: every tools/chain producer, every object written to
// provenance or as an artifact-resolution sidecar, no URL-ish key (keyed or shorthand).
{
  const { scanAll, scanSource, producerFiles } = await import('./lib/provenance-scan.mjs');
  const files = producerFiles(HERE);
  const hits = scanAll(HERE);
  ok(files.length > 30 && hits.length === 0,
    `H3 none of the ${files.length} producers writes a URL-ish key into provenance or an artifact-resolution sidecar`
    + (hits.length ? `: ${hits.map((h) => `${h.file.split('/').pop()}:${h.line} ${h.key}`).join(', ')}` : ''));
  const keys = (src) => scanSource(src).map((h) => h.key).join();
  ok(keys('s.provenance = { chain, endpoint }') === 'endpoint', 'H3 control: the scanner sees a shorthand endpoint');
  ok(keys('provenance: { kind: 1, url: u }') === 'url', 'H3 control: …a keyed url');
  ok(keys('snapshot.provenance.rerecordings.push({ at, url, })') === 'url', 'H3 control: …a pushed entry');
  ok(keys("writeJson('a.json', { format: 'blocktracer/artifact-resolution@1', endpoint: e })") === 'endpoint',
    'H3 control: …an artifact-resolution sidecar');
  ok(keys("provenance: { chain: url, label: 'url', ...meta } // endpoint: x") === '', 'H3 control: values, strings, spreads and comments are not keys');
}
// H4. THE ONE EXEMPTION is by FILE and EXACT PATH (Solana's attributed public data sources,
// provenance.accountProviders, Data-Contract snapshot.provenance), never by key name.
{
  const { scanAll, provenanceValueProblems, EXEMPT } = await import('./lib/provenance-scan.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync: wf, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  ok(EXEMPT.length === 1 && EXEMPT[0].file === 'produce-sol-snapshot.mjs' && EXEMPT[0].path === 'provenance.accountProviders',
    'H4 exactly one static exemption: produce-sol-snapshot.mjs provenance.accountProviders');
  const tree = (files) => {
    const d = mkdtempSync(join(tmpdir(), 'prov-scan-'));
    mkdirSync(join(d, 'lib'));
    for (const [f, src] of Object.entries(files)) wf(join(d, f), src);
    const got = scanAll(d).map((h) => `${h.file.split('/').pop()}:${h.path}`).sort().join(' ');
    rmSync(d, { recursive: true, force: true });
    return got;
  };
  ok(tree({ 'produce-sol-snapshot.mjs': 'const s = { provenance: { chain, accountProviders: a } };' }) === '',
    'H4 control: the exempt path itself is not reported');
  ok(tree({ 'produce-sol-snapshot.mjs': 'const s = { provenance: { chain, accountProviders: a, accessNode: n, rpcUrl: u } };' })
    === 'produce-sol-snapshot.mjs:provenance.accessNode produce-sol-snapshot.mjs:provenance.rpcUrl',
    'H4 a URL-ish key NEXT TO the exempt one, in the same file and literal, is still reported');
  ok(tree({ 'produce-sol-snapshot.mjs': 'const s = { provenance: { meta: { accountProviders: a } } };' })
    === 'produce-sol-snapshot.mjs:provenance.meta.accountProviders',
    'H4 the same key at ANOTHER path is reported (exact path, not key name)');
  ok(tree({ 'produce-eth-snapshot.mjs': 'const s = { provenance: { accountProviders: a } };' })
    === 'produce-eth-snapshot.mjs:provenance.accountProviders',
    'H4 the same path in ANOTHER producer is reported (exempt per file)');
  // VALUES: what a producer actually wrote. A URL under ANY key name is caught by its value.
  const sol = { provenance: { chain: 'solana-mainnet', accountProviders: ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'] } };
  ok(provenanceValueProblems(sol).length === 0, 'H4 value control: Solana attribution URLs at the exact path pass');
  ok(provenanceValueProblems({ provenance: { ...sol.provenance, dataSource: 'https://n.example.org', note: 'via 10.0.0.5' } }).join() === 'provenance.dataSource,provenance.note',
    'H4 a URL or IP under any OTHER key beside the exempt one is caught by value');
  ok(provenanceValueProblems({ provenance: { ...sol.provenance, chain: 'aztec-mainnet' } }).length === 2,
    'H4 the exempt path on ANOTHER chain is caught (exempt per chain)');
  ok(provenanceValueProblems({ provenance: { chain: 'solana-mainnet', accountProviders: [{ url: 'https://x.example.org' }], extra: { accountProviders: ['rpc.example.org'] } } }).join()
    === 'provenance.accountProviders[0].url,provenance.extra.accountProviders[0]',
    'H4 a URL nested below, or under the same key at another path, is caught');
}
ok(/for \(const r of snapshot\.provenance\.rerecordings\)[^\n]*delete r\.url/.test(readFileSync(join(HERE, 'rerecord-snapshot.mjs'), 'utf8')),
  'H3 rerecord-snapshot drops the url an older re-recording entry carries');
ok(/delete snapshot\.provenance\.endpoint/.test(readFileSync(join(HERE, 'rerecord-snapshot.mjs'), 'utf8')), 'H3 rerecord-snapshot drops an inherited endpoint');
ok(/\.\.\.publishableProvenance\(snap\.provenance\)/.test(readFileSync(join(HERE, 'follow-chain.mjs'), 'utf8')), 'H3 follow-chain\'s grow path drops an inherited endpoint');
const nim = readFileSync(join(HERE, '../../src/blocktracer/chain/ingest.nim'), 'utf8');
ok(!/"endpoint": provOrNull/.test(nim), 'H4 the summary writer does not publish provenance.endpoint');
for (const f of ['follow-chain.mjs', 'ingest-range.mjs', 'capture-chain.mjs', 'rerecord-snapshot.mjs']) {
  ok((readFileSync(join(HERE, f), 'utf8').match(/replayNode(: | = )REPLAY_NODE\.provenance/g) ?? []).length >= 2, `H5 ${f} records the node PER ROW`);
}

// ── J. a row's detail (driver stderr) never publishes a URL or host ───────────────────────────
{
  const { redactNodeRefs } = await import('./lib/redact-node-refs.mjs');
  const { refusalDetail } = await import('./lib/replay.mjs');
  for (const [t, gone] of [
    ['NodeUnreachable: fetch https://aztec.drpc.org/rpc failed', 'drpc'],
    ['connect ECONNREFUSED 10.0.0.5:8080', '10.0.0.5'],
    ['host aztec-node.internal.example.com:443 refused', 'example.com'],
    ['getaddrinfo ENOTFOUND rpc.aztec.citizenweb3.com', 'citizenweb3'],
    ['error at [2001:db8::1]:8545', '2001:db8'],
    ['ws://node.example.org/ws closed', 'node.example.org'],
  ]) ok(!redactNodeRefs(t).includes(gone), `J1 redacted: ${t}`);
  for (const [t, gone] of [
    ['connect ECONNREFUSED fd00::5:8545', 'fd00'],
    ['at 2001:db8:0:0:0:0:0:1 port', '2001'],
    ['aztec-node-01:8080 refused', 'aztec-node-01'],
    ['localhost:8545 down', 'localhost'],
    ['GET https%3A%2F%2Fnode.example.org%2Frpc failed', 'example'],
    ['host node%2Eexample%2Eorg', 'example'],
    ['node.example.sh:8545', 'example'],
    ['peer evil.md', 'evil'],
    ['peer x.rs and y.py', 'x.rs'],
  ]) ok(!redactNodeRefs(t).includes(gone), `J4 redacted (IPv6 bare, single label:port, percent-encoded, ccTLD): ${t}`);
  ok(redactNodeRefs('peer x.rs and y.py').includes('<host> and <host>'), 'J4 .rs and .py are ccTLDs, never kept as file names');
  ok(redactNodeRefs('at 10:27:20, 2026-12-20T10:27:20.123Z, ratio 3:4, abcd:ef01, replay.mjs:42') === 'at 10:27:20, 2026-12-20T10:27:20.123Z, ratio 3:4, abcd:ef01, replay.mjs:42',
    'J4 control: times, ratios, short hex pairs and file:line are kept');
  {
    const { registerNodeRef, resolveNodeRefs, declaredNodeRefs } = await import('./lib/redact-node-refs.mjs');
    const { replayNodeProblems: rnp } = await import('./lib/node-trust.mjs');
    rnp({ url: 'https://my-aztec-box.lan:8080', trustedNode: 'https://my-aztec-box.lan:8080', nodeTrust: 'operator-run' });
    registerNodeRef('localhost');
    await resolveNodeRefs();
    ok(declaredNodeRefs().includes('my-aztec-box.lan'), 'J5 replayNodeProblems registers the declared node');
    ok(declaredNodeRefs().some((a) => a === '127.0.0.1' || a === '::1'), 'J5 a registered host\'s resolved addresses are registered (localhost)');
    const d5 = redactNodeRefs('MY-AZTEC-BOX.lan said no; peer my-aztec-box.lan%3A8080 reset');
    ok(!/aztec-box/i.test(d5), `J5 the DECLARED host is replaced literally, any case, any shape: ${JSON.stringify(d5)}`);
  }
  ok(redactNodeRefs('in historical_state.ts via replay.mjs and ingest.nim at 0x2e17') === 'in historical_state.ts via replay.mjs and ingest.nim at 0x2e17',
    'J2 control: file names and hex values are kept');
  const d = refusalDetail('NodeUnreachable: fetch https://aztec.drpc.org failed at 10.1.2.3:80', 'NodeUnreachable');
  ok(d.length > 0 && !/drpc|10\.1\.2\.3/.test(d), `J3 refusalDetail (every row detail) publishes no URL or host: ${JSON.stringify(d)}`);
}

// ── K. the scan reads every way a member reaches provenance ──────────────────────────────────
{
  const { scanSource } = await import('./lib/provenance-scan.mjs');
  const t = (src) => scanSource(src).map((h) => h.path).join();
  for (const [src, want, what] of [
    ["provenance: { 'endpoint': u, \"rpcUrl\": v, ok: 1 }", 'provenance.endpoint,provenance.rpcUrl', 'QUOTED keys'],
    ['snap.provenance.endpoint = url;', 'provenance.endpoint', 'a member ASSIGNMENT'],
    ["snap.provenance['nodeUrl'] = url;", 'provenance.nodeUrl', 'a bracketed member assignment'],
    ['snap.provenance.meta = { host };', 'provenance.meta.host', 'an object literal assigned to a member'],
    ['Object.assign(snap.provenance, { url }, { ok: 1, accessNode: n });', 'provenance.url,provenance.accessNode', 'Object.assign literals'],
    ["Object.assign(s.provenance['x'], { rpcUrl });", 'provenance.x.rpcUrl', 'Object.assign into a bracketed member'],
    ['provenance: { chain, ...{ endpoint }, ...(c ? { host: h } : {}) }', 'provenance.endpoint,provenance.host', 'object literals inside a SPREAD'],
  ]) ok(t(src) === want, `K1 the scan catches ${what}: ${t(src) || '(nothing)'}`);
  for (const [src, what] of [
    ['if (snap.provenance.endpoint === u) {} const e = snap.provenance.endpoint;', 'comparisons and reads'],
    ["provenance: { chain: url, label: 'url', ...meta } // endpoint: x", 'values, strings, opaque spreads and comments'],
    ['provenance: { endpointControl: { http: 1 }, rollupAddress: 3 }', 'a measurement and a contract address'],
    ["// snap.provenance.endpoint = u\nconst s = 'snap.provenance.url = u';", 'an assignment inside a comment or a string'],
  ]) ok(t(src) === '', `K2 control: not reported: ${what}`);
  // a quote inside a REGEX LITERAL must not open a phantom string that hides the code after it
  ok(t("const q = /(['\"`])\\s*\\1/g; const r = a / b / c;\nsnap.provenance.endpoint = u;") === 'provenance.endpoint',
    'K3 a regex literal holding quotes, and division, do not hide a later assignment');
  ok(t("if (ok) /'/.test(x);\nsnap.provenance.endpoint = u;") === 'provenance.endpoint',
    'K4 a regex after `)` the blanker reads as division hides at most its own line');
}

// ── L. the WRITE-TIME gate: a snapshot is refused before it reaches disk ─────────────────────
{
  const { publishableProblems } = await import('./lib/publishable.mjs');
  const { producerFiles } = await import('./lib/provenance-scan.mjs');
  const base = () => ({ provenance: { chain: 'aztec-mainnet', kind: 'live-capture', label: 'g',
    replayNode: { kind: 'operator-run', label: 'operator-run node' } } });
  ok(publishableProblems(base()).length === 0, 'L1 control: a clean provenance passes');
  const legacy = base(); legacy.provenance.endpoint = N; legacy.provenance.rerecordings = [{ at: 'x', url: N }];
  ok(publishableProblems(legacy).length === 0 && !('endpoint' in legacy.provenance) && !('url' in legacy.provenance.rerecordings[0]),
    'L2 the two legacy members (endpoint, rerecordings[].url) are DROPPED, as the reader drops them');
  for (const [mut, what] of [
    [(p) => { p.dataSource = 'https://n.example.org'; }, 'a URL under any other key'],
    [(p) => { p.note = 'taken via 10.0.0.5'; }, 'an IP inside prose'],
    [(p) => { p.replayNode.url = 'https://n.example.org'; }, 'a URL inside replayNode'],
    [(p) => { p.replayNode.host = 'x'; }, 'a replayNode member other than kind, label, decision'],
    [(p) => { p.replayNode.decision = 'the operator said yes on chat'; }, 'a decision in PROSE'],
    [(p) => { p.replayNode.decision = 'q-2026-12-20-fa1ce4'; }, 'a malformed decision id'],
    [(p) => { p.replayNode.label = 'node.example.org'; }, 'a host passed off as a label'],
    [(p) => { p.replayNode.kind = 'public'; }, 'an unknown kind'],
    [(p) => { p.replayNode.kind = 'trusted-public'; }, 'a trusted-public node with no decision'],
    [(p) => { p.rerecordings = [{ replayNode: { kind: 'trusted-public', label: 'x' } }]; }, 'the same in a re-recording'],
  ]) { const x = base(); mut(x.provenance); ok(publishableProblems(x).length > 0, `L3 refused at write time: ${what}`); }
  const inRow = (replayNode) => publishableProblems({ ...base(), transactions: [{}, { replayNode }] });
  ok(inRow({ kind: 'trusted-public', label: 'x' }).join().includes('transactions[1].replayNode.decision is missing')
    && inRow({ kind: 'trusted', label: 'x', url: N }).length > 0, 'L3 refused at write time: the same faults on a ROW');
  ok(inRow({ kind: 'trusted-public', label: 'operator-trusted public node', decision: 'q-20261220T083345-fa1ce4' }).length === 0,
    'L3 control: a row with a complete record passes');
  const okDecision = base(); okDecision.provenance.replayNode.decision = 'q-20261220T083345-fa1ce4';
  ok(publishableProblems(okDecision).length === 0, 'L3 control: a decision that is a fleet-ask id passes');
  // DISCOVERED: every tool that writes a snapshot calls the gate at least once per write
  // a write call whose LINE names snapshot.json or serialises a snapshot-shaped variable
  const writeRe = /(?:writeFile(?:Sync)?|writeJson)\([^\n]*(?:'snapshot\.json'|JSON\.stringify\((?:snap|snapshot|merged)\b)/g;
  const missing = [];
  let writers = 0;
  for (const f of producerFiles(HERE)) {
    const src = readFileSync(f, 'utf8');
    const writes = (src.match(writeRe) ?? []).length;
    if (!writes) continue;
    writers++;
    const gates = (src.match(/assertPublishableProvenance\(/g) ?? []).length;
    if (gates < writes) missing.push(`${f.split('/').pop()} (${writes} write(s), ${gates} gate(s))`);
  }
  ok(writers >= 15 && missing.length === 0, `L4 every one of the ${writers} snapshot writers gates each write${missing.length ? `: ${missing.join(', ')}` : ''}`);
  ok((readFileSync(join(HERE, 'follow-chain.mjs'), 'utf8').match(/async function saveSnapshot\(s\) \{\n[^\n]*assertPublishableProvenance\(s,/) ?? []).length === 1,
    'L4 follow-chain gates inside saveSnapshot, the one place it writes');
  // L4, BY NAME: follow-chain's every write site and every caller of the gated save, named, each
  // with a mutant that turns it ungated and is red BY THAT NAME.
  {
    const fcSrc = readFileSync(join(HERE, 'follow-chain.mjs'), 'utf8');
    const SAVE_CALLERS = {
      // The swap in place: not while a replaced block is held (lib/finality.mjs PendingReplacements); still the gated save.
      'the per-replay save': /recount\(snap\);\n(?:\s*\/\/[^\n]*\n)*\s*if \(pending\.size === 0\) \{ await saveSnapshot\(snap\); unsaved = false; installedHeld\.push\(\.\.\.await promoteHeld\(snapDir, installedHeld\.splice\(0\), log, \{ snap \}\)\); \}\n\s*heartbeat\('replayed'/,
      // The swap in place: what a tick changed while a replacement was held, saved once nothing is held.
      // ... and before a dropped group's held folders are removed (that removal comes after it, guarded).
      'the save at the end of a tick that held a replacement': /pending\.discardIncomplete\(\{ seen, log \}\);\n(?:\s*\/\/[^\n]*\n)*\s*if \(unsaved && !dryRun\) \{\n\s*recount\(snap\);\n\s*await saveSnapshot\(snap\);/,
      'the save after a recorded-start operation': /keptStart = keptRecordStart\(snap\);\n\s*if \(changed && !dryRun\) await saveSnapshot\(snap\);/,
      'the backfill save': /recount\(snap\);\n\s*await saveSnapshot\(snap\);\n\s*\/\/ `highest` is the RECORD's head/,
      'the gap-only save': /\} else if \(gapChanged\) \{\n[^\n]*\n\s*await saveSnapshot\(snap\);/,
    };
    // Problems with follow-chain's write sites, each naming its site.
    const writeSiteProblems = (code) => {
      const p = [];
      const body = code.match(/async function saveSnapshot\(s\) \{\n([\s\S]*?)\n\}\n/)?.[1] ?? '';
      if (!/^\s*assertPublishableProvenance\(s, /.test(body)) p.push('saveSnapshot: the provenance gate is not its first statement');
      if (!/\n\s*assertRecordStartKept\(s, keptStart\);/.test(body)) p.push('saveSnapshot: the recorded-start gate is missing');
      const writes = (code.match(/\bawait writeFile\(|\bwriteFileSync\(|\bawait rename\(|\brenameSync\(/g) ?? []).length;
      const inSave = (body.match(/\bawait writeFile\(|\bawait rename\(/g) ?? []).length;
      if (inSave !== 2 || writes !== 2) p.push(`the snapshot write: ${writes} write/rename call(s) in the file, ${inSave} inside saveSnapshot (want 2 and 2)`);
      const calls = (code.match(/await saveSnapshot\(snap\)/g) ?? []).length;
      for (const [name, re] of Object.entries(SAVE_CALLERS)) if (!re.test(code)) p.push(`${name}: not found going through saveSnapshot`);
      if (calls !== Object.keys(SAVE_CALLERS).length) p.push(`saveSnapshot callers: ${calls}, named ${Object.keys(SAVE_CALLERS).length}`);
      return p;
    };
    const real = writeSiteProblems(fcSrc);
    ok(real.length === 0, `L4 follow-chain's ONE snapshot write is inside saveSnapshot behind both gates, and its ${Object.keys(SAVE_CALLERS).length} callers are named: ${Object.keys(SAVE_CALLERS).join('; ')}${real.length ? ` -- ${real.join('; ')}` : ''}`);
    const direct = "await writeFile(join(snapDir, 'snapshot.json'), JSON.stringify(snap))";
    for (const [name, re] of Object.entries(SAVE_CALLERS)) {
      const m = fcSrc.replace(re, (whole) => whole.replace('await saveSnapshot(snap)', direct));
      ok(m !== fcSrc && writeSiteProblems(m).some((x) => x.startsWith(`${name}:`)),
         `L4 mutant: ${name} writing the snapshot directly (ungated) is red BY NAME`);
    }
    const noProv = fcSrc.replace("async function saveSnapshot(s) {\n  assertPublishableProvenance(s, 'tools/chain/follow-chain.mjs'); // §4.9, the write-time gate\n", 'async function saveSnapshot(s) {\n');
    ok(noProv !== fcSrc && writeSiteProblems(noProv).some((x) => /provenance gate/.test(x)), 'L4 mutant: saveSnapshot without its provenance gate is red BY NAME');
    const noStart = fcSrc.replace('  assertRecordStartKept(s, keptStart);\n', '');
    ok(noStart !== fcSrc && writeSiteProblems(noStart).some((x) => /recorded-start gate/.test(x)), 'L4 mutant: saveSnapshot without its recorded-start gate is red BY NAME');
  }
  // REAL BOUNDARY: a writer run as a process refuses a hostile snapshot and leaves the file as it was
  {
    const { mkdtempSync: mk, writeFileSync: wf, rmSync: rm } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { createHash } = await import('node:crypto');
    const { spawnSync } = await import('node:child_process');
    const fx = JSON.parse(readFileSync(join(HERE, '../../tests/fixtures/chain-snapshots/aztec-mainnet-live/snapshot.json'), 'utf8'));
    fx.counts.blocks += 7; // a stale tally, so the tool has a reason to write
    const d = mk(join(tmpdir(), 'gate-'));
    const run = (snap) => {
      const f = join(d, 'snapshot.json');
      wf(f, `${JSON.stringify(snap, null, 1)}\n`);
      const before = createHash('sha256').update(readFileSync(f)).digest('hex');
      const r = spawnSync(process.execPath, [join(HERE, 'migrate-refusal-reasons.mjs'), f], { encoding: 'utf8' });
      return { rc: r.status, err: r.stderr, changed: createHash('sha256').update(readFileSync(f)).digest('hex') !== before, after: JSON.parse(readFileSync(f, 'utf8')) };
    };
    const hostile = run({ ...fx, provenance: { ...fx.provenance, dataSource: 'https://n.example.org' } });
    ok(hostile.rc !== 0 && /ProvenanceNotPublishable/.test(hostile.err) && !hostile.changed,
      `L5 migrate-refusal-reasons REFUSES a hostile provenance and leaves the file byte-identical (rc ${hostile.rc})`);
    const clean = run(fx);
    ok(clean.rc === 0 && clean.changed && !('endpoint' in clean.after.provenance),
      `L5 control: the same stale snapshot without it is written, legacy endpoint dropped (rc ${clean.rc})`);
    rm(d, { recursive: true, force: true });
  }
}

// ── M. publishableProvenance is an ALLOW-list ─────────────────────────────────────────────────
{
  const { PUBLISHED_PROVENANCE_MEMBERS } = await import('./lib/node-trust.mjs');
  const got = publishableProvenance({ chain: 'c', kind: 'live-capture', endpoint: N, rpcUrl: N, nodeHost: 'n.example.org',
    recorder: { r: 1 }, replayNode: { kind: 'trusted', label: 'x', url: N, decision: 'q-20261220T083345-fa1ce4' },
    rerecordings: [{ at: 't', url: N }] });
  ok(JSON.stringify(got) === JSON.stringify({ kind: 'live-capture', chain: 'c', replayNode: { kind: 'trusted', label: 'x', decision: 'q-20261220T083345-fa1ce4' }, recorder: { r: 1 }, rerecordings: [{ at: 't' }] }),
    `M1 only named members survive; replayNode cut to kind/label/decision; re-recordings lose url: ${JSON.stringify(got)}`);
  const { URLISH_RE } = await import('./lib/provenance-scan.mjs');
  ok(PUBLISHED_PROVENANCE_MEMBERS.length > 10 && !PUBLISHED_PROVENANCE_MEMBERS.some((k) => URLISH_RE.test(k)),
    'M2 the allow-list names no member the scan reads as URL-ish');
  const { DECISION_ID_RE } = await import('./lib/node-trust.mjs');
  ok(DECISION_ID_RE.test('q-20261220T083345-fa1ce4') && !DECISION_ID_RE.test('yes, per chat') && !DECISION_ID_RE.test('q-20261220T083345-fa1ce4 approved'),
    'M3 a decision is an id only: prose, or an id with prose after it, is not one');
}

// ── N. each VALUE exemption allows exact values at an exact path on one chain ──────────────────
{
  const { provenanceValueProblems: vp, EXEMPT_VALUE_PATHS } = await import('./lib/provenance-scan.mjs');
  ok(EXEMPT_VALUE_PATHS.length === 2, 'N1 exactly two value exemptions (Solana attribution, Starknet executor registry)');
  const sn = (e, chain = 'starknet-mainnet') => vp({ provenance: { chain, executor: e } }).length;
  ok(sn('blockifier 0.20.0-rc.1 (crates.io) + blockifier-patch') === 0, 'N2 control: the Starknet executor may name crates.io');
  ok(sn('blockifier via node.example.io') === 1 && sn('https://crates.io/x') === 1 && sn('crates.io and rpc.example.org') === 1,
    'N2 any OTHER host, or a URL, in the executor string is refused');
  ok(sn('x (crates.io)', 'aztec-mainnet') === 1 && vp({ provenance: { chain: 'starknet-mainnet', note: 'crates.io' } }).length === 1,
    'N2 crates.io on another chain, or at another path, is refused');
  const so = (u) => vp({ provenance: { chain: 'solana-mainnet', accountProviders: [u] } }).length;
  ok(so('https://api.mainnet-beta.solana.com') === 0 && so('https://evil.example.org') === 1,
    'N3 a Solana attribution must be a source the committed terms table lists');
}

// ── J6. the declared node is replaced at TOKEN BOUNDARIES, never inside a neighbour ────────────
{
  const { registerNodeRef, redactNodeRefs: r } = await import('./lib/redact-node-refs.mjs');
  registerNodeRef('http://10.0.0.5:8080'); registerNodeRef('https://node.lan'); registerNodeRef('https://[fd00::5]:8545');
  for (const [t, want] of [
    ['peer 10.0.0.5:8080 reset', 'peer <node>:8080 reset'],
    ['at 10.0.0.5.', 'at <node>.'],
    ['GET http://10.0.0.5/rpc', 'GET http://<node>/rpc'],
    ['node.lan:443 said no', '<node>:443 said no'],
    ['[fd00::5]:8545 closed', '[<node>]:8545 closed'],
  ]) ok(r(t) === want, `J6 the declared node itself is replaced: ${JSON.stringify(t)} -> ${JSON.stringify(r(t))}`);
  for (const t of ['peer 10.0.0.50 reset', 'peer 110.0.0.5 reset', 'mynode.lan said', 'node.lan.example said',
    'sub.node.lan said', 'fd00::50 closed', 'GET https://10.0.0.55/rpc']) {
    const got = r(t);
    ok(!got.includes('<node>') && !/<node>\w|\w<node>/.test(got), `J6 a NEIGHBOUR is not cut by the literal: ${JSON.stringify(t)} -> ${JSON.stringify(got)}`);
    ok(got !== t && !/\d+\.\d+\.\d+\.\d+|\.lan\b|fd00/.test(got), `J6 ...and the generic rules still redact it: ${JSON.stringify(got)}`);
  }
}

// ── L6. EVERY snapshot writer is found: any tool naming a snapshot that writes any file ─────────
{
  const { ungatedSnapshotWriters, NOT_SNAPSHOT_WRITERS } = await import('./lib/provenance-scan.mjs');
  const { mkdtempSync: mk, mkdirSync: md, writeFileSync: wf, rmSync: rm, existsSync: ex } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  ok(ungatedSnapshotWriters(HERE).length === 0, `L6 no tool that names a snapshot and writes a file is ungated: ${ungatedSnapshotWriters(HERE).join(', ')}`);
  ok(Object.keys(NOT_SNAPSHOT_WRITERS).every((f) => ex(join(HERE, f))), 'L6 every listed non-writer exists (the list cannot outlive its files)');
  const found = (files) => {
    const d = mk(join(tmpdir(), 'writers-'));
    md(join(d, 'lib'));
    for (const [f, src] of Object.entries(files)) wf(join(d, f), src);
    const got = ungatedSnapshotWriters(d).join(' ');
    rm(d, { recursive: true, force: true });
    return got;
  };
  for (const [src, what] of [
    ["const p = join(dir, 'snapshot.json'); fs.writeFileSync(p, JSON.stringify(doc));", 'writeFileSync of any variable'],
    ["await rename(tmp, join(d, 'snapshot.json'));", 'a rename into place'],
    ["copyFileSync(a, `${d}/snapshot.json`);", 'a copy'],
    ["import { SNAPSHOT_FORMAT } from './lib/snapshot-format.mjs'; writeFileSync(argv[0], text);", 'a path from argv, named only by the format'],
    ["writeFileAtomic(join(d, 'snapshot.json'), body);", 'an atomic-write helper'],
  ]) ok(found({ 'x.mjs': src }) === 'x.mjs', `L6 found as a writer: ${what}`);
  ok(found({ 'x.mjs': "// writes snapshot.json\nwriteFileSync(join(d, 'report.json'), t);" }) === '', 'L6 control: snapshot.json only in a comment');
  ok(found({ 'x.mjs': "const s = readFileSync(join(d, 'snapshot.json'));" }) === '', 'L6 control: a reader that writes nothing');
  ok(found({ 'x.mjs': "assertPublishableProvenance(doc, 'x'); writeFileSync(join(d, 'snapshot.json'), t);" }) === '', 'L6 control: a gated writer');
}

// ── J7. boundaries per literal KIND: a single-label host with a port, and IPv6 :: forms ────────
{
  const { registerNodeRef, redactNodeRefs: r } = await import('./lib/redact-node-refs.mjs');
  registerNodeRef('http://geth:8545');
  ok(r('dial tcp geth:8545: connect: connection refused') === 'dial tcp <node>:8545: connect: connection refused',
    `J7 a declared SINGLE-LABEL node with a port, then a colon, is replaced: ${JSON.stringify(r('dial tcp geth:8545: connect: connection refused'))}`);
  for (const t of ['dial tcp geth2:8545: connect', 'mygeth:8545 x', 'geth.example:8545 x']) {
    ok(!r(t).includes('<node>') && !/geth/.test(r(t)), `J7 near miss: not the node, still redacted: ${JSON.stringify(t)} -> ${JSON.stringify(r(t))}`);
  }
  ok(r('dial tcp other:8545: connect') === 'dial tcp <host>: connect', 'J7 the generic single-label rule also redacts host:port followed by a colon');
  // fd00::5 is declared (J6): a DIFFERENT address that begins with it is not the node
  ok(!r('fd00::5:8 refused').includes('<node>') && r('fd00::5:8 refused') === '<host> refused',
    `J7 a different IPv6 (fd00::5:8) is not cut by the literal fd00::5: ${JSON.stringify(r('fd00::5:8 refused'))}`);
  ok(r('fd00::5 refused') === '<node> refused' && r('[fd00::5]:8545 closed') === '[<node>]:8545 closed',
    'J7 near miss: fd00::5 itself, bare or bracketed with a port, IS the node');
  ok(r('fd00::55 refused') === '<host> refused', 'J7 near miss: fd00::55 is another address, redacted generically');
}

// ── J8. an IPv4 address glued to a letter is still an address ─────────────────────────────────
{
  const { redactNodeRefs: r } = await import('./lib/redact-node-refs.mjs');
  // 10.0.0.5 is declared (J6)
  ok(r('dial ip10.0.0.5:8080 x') === 'dial ip<node>:8080 x', `J8 the declared IPv4 after a letter is replaced: ${JSON.stringify(r('dial ip10.0.0.5:8080 x'))}`);
  ok(r('dial ip10.0.0.6:80 x') === 'dial ip<host> x', `J8 any IPv4 after a letter is redacted generically, port included: ${JSON.stringify(r('dial ip10.0.0.6:80 x'))}`);
  ok(r('ip10.0.0.50 x') === 'ip<host> x' && r('ip110.0.0.5 x') === 'ip<host> x',
    'J8 near miss: 10.0.0.50 and 110.0.0.5 after a letter are not the node, and are still redacted');
}

// ── I. the narrow override for a PUBLIC node (trusted-public-nodes.json) ─────────────────────────
{
  const D = 'https://aztec.drpc.org';
  const good = { chain: 'aztec-mainnet', endpoint: D, decision: 'q-20261220T083345-fa1ce4', decidedOn: '2026-12-27',
    expires: '2027-01-26', crossCheck: { required: true } };
  const now = new Date('2026-12-28T12:00:00Z');
  const base = { url: D, trustedNode: D, nodeTrust: 'trusted-public', chain: 'aztec-mainnet',
    crossCheckUrl: 'https://rpc.example.org', now, entries: [good] };
  const probs = (over) => replayNodeProblems({ ...base, ...over });
  // The committed config: exactly the decision's two entries, one endpoint for each chain.
  const committed = loadTrustedPublic();
  ok(committed.map((e) => `${e.chain} ${e.endpoint} ${e.decision} ${e.decidedOn} ${'expires' in e} ${e.crossCheck?.required}`).join('; ')
      === 'aztec-mainnet https://aztec.drpc.org q-20261220T083345-fa1ce4 2026-12-27 false true; '
        + 'aztec-testnet https://aztec-testnet.drpc.org q-20261220T083345-fa1ce4 2026-12-27 false false'
    && committed.every((e) => trustedPublicEntryProblems(e).length === 0),
    'I0 the committed config holds exactly the decision\'s two entries, each valid and without a last day');
  ok(probs({ entries: committed }).length === 0
     && probs({ entries: committed, crossCheckUrl: '' }).some((x) => x.includes('requires the cross-check'))
     && probs({ entries: committed, now: new Date('2036-12-27T00:00:00Z') }).length === 0
     && probs({ entries: committed.slice(1) }).some((x) => x.includes('no reviewed trusted-public entry')),
     'I0 …so the mainnet node is admitted ONLY with the cross-check, for as long as its entry is there');
  ok(probs({}).length === 0, 'I1 control: a complete, current entry with the cross-check on is admitted');
  ok(probs({ nodeTrust: 'trusted' }).some((x) => x.includes('dRPC host')), 'I1 a public node under any other kind is still refused');
  ok(probs({ url: 'https://aztec-node.example.org', trustedNode: 'https://aztec-node.example.org' }).some((x) => x.includes('only for a public node')),
    'I1 trusted-public on a node that is not public is refused');
  // (1) one exact endpoint per chain
  ok(probs({ chain: 'aztec-testnet' }).some((x) => x.includes('no reviewed trusted-public entry')), 'I2 an entry for another chain does not cover this one');
  ok(probs({ url: `${D}/rpc`, trustedNode: `${D}/rpc` }).some((x) => x.includes('no reviewed trusted-public entry')), 'I2 the endpoint must match EXACTLY (another path is refused)');
  ok(probs({ entries: [good, { ...good }] }).some((x) => x.includes('one is allowed')), 'I2 two entries for one chain and endpoint are refused');
  ok(probs({ entries: [good, { ...good, endpoint: 'https://lb.drpc.org' }] }).some((x) => x.includes('one is allowed')),
    'I2 a second endpoint for the same chain is refused');
  ok(probs({ chain: undefined }).some((x) => x.includes('no reviewed trusted-public entry')), 'I2 a caller that names no chain is refused');
  ok(trustedPublicEntryProblems({ ...good, endpoint: 'https://*.drpc.org' }).length > 0, 'I2 a wildcard endpoint is not an entry');
  ok(trustedPublicEntryProblems({ ...good, endpoint: 'https://aztec-node.example.org' }).some((x) => x.includes('not a public default')),
    'I2 an override is only for a public default node');
  // (2) the decision id
  ok(probs({ entries: [{ ...good, decision: 'operator said yes' }] }).some((x) => x.includes('not a fleet-ask id')), 'I3 free-text decision refused');
  ok(probs({ entries: [{ ...good, decidedOn: '2026-12-19' }] }).some((x) => x.includes('before the question was asked')),
    'I3 an answer dated before its question is refused');
  ok(probs({ entries: [{ ...good, decidedOn: '2026-12-20', expires: '2027-01-19' }] }).length === 0, 'I3 control: an answer on the day of the question is admitted');
  ok(probs({ entries: [{ ...good, decidedOn: '2027-03-01', expires: '2027-03-31' }] }).some((x) => x.includes('in the future')),
    'I3 a decision dated in the future is refused, with or without a last day');
  ok(probs({ now: new Date('2026-12-26T23:59:59Z') }).some((x) => x.includes('in the future')), 'I3 …also when it is only the next day');
  // (3) the last day, where an entry has one
  ok(probs({ entries: [{ ...good, expires: '2026-12-26' }] }).some((x) => x.includes('is before decidedOn')), 'I4 a last day before the answer is refused');
  ok([null, '', undefined, 'never', '2027-13-01'].every((expires) => probs({ entries: [{ ...good, expires }] }).some((x) => x.includes('expires is not YYYY-MM-DD'))),
    'I4 a last day that is there and is not a date is refused, never read as "no last day"');
  ok(['Expires', 'expiry', 'expires '].every((k) => { const { expires, ...rest } = good;
    return probs({ entries: [{ ...rest, [k]: expires }] }).some((x) => x.includes('unknown member')); }),
    'I4 a misspelled last day is refused, never read as "no last day"');
  ok(probs({ now: new Date('2027-01-27T00:00:01Z') }).some((x) => x.includes('EXPIRED')), 'I4 after the expiry the refusal returns');
  ok(probs({ now: new Date('2027-01-26T23:00:00Z') }).length === 0, 'I4 control: on the expiry day it still holds');
  // (5) cross-check
  ok(probs({ crossCheckUrl: '' }).some((x) => x.includes('requires the cross-check')), 'I5 cross-check required and missing: refused');
  ok(probs({ crossCheckUrl: '', entries: [{ ...good, crossCheck: { required: false, reason: 'testnet: no independent second node found' } }] }).length === 0,
    'I5 control: not required, with the reason stated, is admitted');
  ok(probs({ crossCheckUrl: '', entries: [{ ...good, crossCheck: { required: false, reason: '  ' } }] }).some((x) => x.includes('no reason')),
    'I5 not required with a blank reason is refused');
  ok(probs({ crossCheckUrl: 'http://127.0.0.1:8080' }).some((x) => x.includes('loopback')),
    'I5 a cross-check node on this machine, which may be the first node again, is refused');
  {
    const { crossCheckUrlFromArgv } = await import('./lib/cross-check-url.mjs');
    const why = (u, primary = D) => { try { return `admitted ${crossCheckUrlFromArgv(['--cross-check-url', u], primary)}`; } catch (e) { return e.message; } };
    ok(why(`${D}.`).includes('dRPC host') && why('https://LB.drpc.org../x').includes('dRPC host'),
      'I5 the public node spelled with a trailing dot is not a second node');
    ok(why('https://rpc.example.org.', 'https://rpc.example.org').includes('primary node itself'), 'I5 …nor is any primary spelled that way');
    ok(why('https://rpc.example.org') === 'admitted https://rpc.example.org', 'I5 control: an independent node is admitted');
  }
  // (4) published provenance: kind and decision id, never the host
  const pv = replayNodeProvenance({ ...base });
  ok(pv.kind === 'trusted-public' && pv.decision === good.decision && !JSON.stringify(pv).includes('drpc'),
    'I6 published provenance is {kind: trusted-public, label, decision}, with no host');
  let labelled = '';
  try { replayNodeProvenance({ ...base, nodeLabel: 'operator-run node' }); } catch (e) { labelled = e.message; }
  ok(labelled.includes('--node-label'), 'I6 a label of one\'s own beside this kind is refused');
  // THE END COMES WHILE A RUN GOES ON: the record stays what it was, and there is no further replay.
  const run1 = declaredReplayNode({ ...base });
  ok(run1.refusedNow() === null && (run1.refusedNow(new Date('2027-01-27T00:00:01Z')) ?? '').includes('EXPIRED')
    && run1.provenance.decision === good.decision, 'I8 a run asks again before each replay, and its record needs no second look');
  let damaged = false;
  const run2 = declaredReplayNode({ ...base, get entries() {
    if (damaged) throw new SyntaxError('Unexpected end of JSON input');
    return [good];
  } });
  ok(run2.refusedNow() === null, 'I8 control: a list that can be read allows the next replay');
  damaged = true;
  ok((run2.refusedNow() ?? '').includes('cannot be read: Unexpected end of JSON input'),
    'I8 a list that is damaged during a run is a refusal, not an exception, so the run can save');
  ok(/await admitWhenLoadBelow\([\s\S]{0,500}?if \(REPLAY_NODE\.refusedNow\(\)\)[\s\S]{0,400}?queue\.shift\(\)/
    .test(readFileSync(join(HERE, 'ingest-range.mjs'), 'utf8')), 'I8 ingest-range asks again after the wait for a lower load');
  ok(/if \(nodeRefused\) \{\n[^\n]*\n\s*process\.exit\(75\);\n\}\s*$/.test(readFileSync(join(HERE, 'capture-chain.mjs'), 'utf8')),
    'I8 a capture that the end of the entry cut short exits 75');
  // (6) the tools pass the chain and the cross-check on: every declaration they check names both,
  // and a real run refuses the mainnet endpoint for the other chain, before any request.
  // Each tool declares its node ONCE, and asks again right before it replays.
  for (const [f, want, asks] of [
    ['follow-chain.mjs', 'url, chain, crossCheckUrl, ...', /while \(Date\.now\(\) < deadline\) \{\n\s*nodeRefused = REPLAY_NODE\?\.refusedNow\(\)[\s\S]*const offer = async[\s\S]*if \(REPLAY_NODE\?\.refusedNow\(\)\) \{ movedThisTick\.push\(c\); return 'stop'; \}[\s\S]*await replayTransaction\(/],
    ['ingest-range.mjs', 'url, chain, crossCheckUrl, ...', /for \(const t of snap\.transactions\) \{[\s\S]*REPLAY_NODE\.refusedNow\(\)[\s\S]*await decideRow\(t, ctx\)[\s\S]*const worker = async[\s\S]*REPLAY_NODE\.refusedNow\(\)[\s\S]*await decideRow\(work, ctx\)/],
    ['capture-chain.mjs', 'url, chain, ...', /for \(const c of candidates\) \{\n\s*nodeRefused = REPLAY_NODE\.refusedNow\(\);\n\s*if \(nodeRefused\) \{[^\n]*break; \}[\s\S]*await run\(nodeBin/],
    ['rerecord-snapshot.mjs', 'url, chain: snapshot?.provenance?.chain, ...', /for \(const row of subjects\) \{[\s\S]*REPLAY_NODE\.refusedNow\(\)[\s\S]*await replayTransaction\([\s\S]*await copyFile\(/]]) {
    const code = readFileSync(join(HERE, f), 'utf8');
    const calls = code.match(/\w+\(\{ [^{}]*\.\.\.nodeDeclarationFromArgv\(/g) ?? [];
    ok(calls.length === 1 && calls[0] === `declaredReplayNode({ ${want}nodeDeclarationFromArgv(`, `I7 ${f} declares its node once, with what the entry is checked against`);
    ok(asks.test(code), `I8 ${f} asks again before each replay`);
  }
  const dir = await mkdtemp(join(tmpdir(), 'node-trust-public-'));
  for (const f of ['avm.wasm', 'ct.wasm']) await writeFile(join(dir, f), '');
  const follow = async (chain, url, extra = [], nodeArgs = []) => {
    const child = spawn(process.execPath, [...nodeArgs, join(HERE, 'follow-chain.mjs'), '--runtime', dir, '--avm', join(dir, 'avm.wasm'),
      '--ct-writer', join(dir, 'ct.wasm'), '--url', url, '--trusted-node', url, '--node-trust', 'trusted-public', '--chain', chain,
      '--snapshot', join(dir, 'snap'), '--until', '1', ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (b) => { err += b; });
    const t = setTimeout(() => child.kill('SIGKILL'), 30000);
    const code = await new Promise((r) => child.on('close', r));
    clearTimeout(t);
    return { code, err };
  };
  const other = await follow('aztec-testnet', D, ['--deadline-min', '0']);
  ok(other.code === 65 && other.err.includes('no reviewed trusted-public entry') && other.err.includes('for chain aztec-testnet'),
    `I7 follow-chain refuses the mainnet endpoint for testnet, exit 65 (got ${other.code})`);
  // THE REAL FOLLOWER, RUNNING WHEN THE ENTRY ENDS. The preload is its clock, its node and, for the
  // second run, its list: the entry is current until the first poll, and every later moment is 28
  // January. No network. The committed entry has no last day, so with it the polls go on.
  await mkdir(join(dir, 'replay/src'), { recursive: true });
  await writeFile(join(dir, 'replay/src/artifact_resolution.ts'), '');
  const testnet = committed.find((e) => e.chain === 'aztec-testnet');
  await writeFile(join(dir, 'clock.mjs'), `
    import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readFileSync, last = process.env.TEST_LAST_DAY;
    if (last) fs.readFileSync = (p, ...a) => {
      if (!String(p).endsWith('/trusted-public-nodes.json')) return read(p, ...a);
      const c = JSON.parse(read(p, 'utf8')); for (const e of c.entries) e.expires = last; return JSON.stringify(c);
    };
    syncBuiltinESMExports();
    let polls = 0; const Real = Date; let shift = Real.parse('2027-01-26T12:00:00Z') - Real.now();
    globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); } static now() { return Real.now() + shift; } };
    globalThis.fetch = async (u, o) => {
      const m = JSON.parse(o.body).method;
      console.error('ASKED ' + m);
      if (m === 'node_getNodeInfo') return new Response(JSON.stringify({ result: { nodeVersion: 'stub' } }));
      if (m === 'node_getBlockNumber' && ++polls === 2) shift = Real.parse('2027-01-28T12:00:00Z') - Real.now();
      if (polls === 8) shift += 400 * 86_400_000;   // past the run's own deadline
      throw new Error('offline');
    };`);
  process.env.TEST_LAST_DAY = '2027-01-26';
  const ends = await follow('aztec-testnet', testnet.endpoint, ['--deadline-min', '100000', '--interval', '1', '--no-body-store',
    '--initialise-record-start', '1'], ['--import', pathToFileURL(join(dir, 'clock.mjs')).href]);
  ok(ends.code === 65 && ends.err.includes('EXPIRED') && ends.err.includes('"reason":"replay-node-refused"')
     && (ends.err.match(/ASKED node_getBlockNumber/g) ?? []).length === 2,
    `I8 a running follower polls while the entry holds, and ends with exit 65 at the first poll after it (got ${ends.code})`);
  delete process.env.TEST_LAST_DAY;
  const goesOn = await follow('aztec-testnet', testnet.endpoint, ['--deadline-min', '100000', '--interval', '1', '--no-body-store',
    '--initialise-record-start', '1'], ['--import', pathToFileURL(join(dir, 'clock.mjs')).href]);
  ok(!goesOn.err.includes('replay-node-refused') && (goesOn.err.match(/ASKED node_getBlockNumber/g) ?? []).length >= 8,
    `I8 without a last day the same run, over the same days, goes on polling (exit ${goesOn.code})`);
  await rm(dir, { recursive: true, force: true });
}

console.log(`\n${n - failed}/${n} passed`);
if (n !== BASE_ARMS) {
  console.error(`node-trust-selftest: ${n} arm(s) ran and ${BASE_ARMS} are declared`);
  process.exit(1);
}
process.exit(failed ? 1 : 0);
