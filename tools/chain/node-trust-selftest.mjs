#!/usr/bin/env node
// node-trust-selftest.mjs: proof that a replay refuses unless the node it reads state from is
// DECLARED operator-run or trusted (lib/node-trust.mjs, Chain-Data-Ingestion §4.9).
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
//      proxy that forwards to the node (source order, since a session needs a sealed input).
import { readFileSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  NODE_TRUST_KINDS, ReplayNodeNotDeclared, assertReplayNodeDeclared, replayNodeProblems,
  normaliseNodeUrl, nodeDeclarationFromArgv,
} from './lib/node-trust.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
let n = 0, failed = 0;
const ok = (cond, what) => { n++; if (!cond) { failed++; console.log(`FAIL ${what}`); } else console.log(`ok   ${what}`); };
const N = 'https://node.example.org';

// ── A. the library ──────────────────────────────────────────────────────────────────────────
ok(NODE_TRUST_KINDS.join() === 'operator-run,trusted', 'A0 the two kinds, and only them');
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
const check = session.indexOf('replayNodeProblems(');
const proxy = session.indexOf('startBodyProxy(');
ok(check > 0 && proxy > 0 && check < proxy, 'D1 ingest-range: the declaration is checked before the body proxy starts');
ok(/if \(nodeProblems\.length\)[\s\S]{0,120}return \{ ok: false/.test(session), 'D2 ingest-range: an undeclared node ends the session (ok: false)');

console.log(`\n${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
