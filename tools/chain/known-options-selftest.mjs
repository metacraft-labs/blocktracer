#!/usr/bin/env node
// known-options-selftest.mjs: a tool that writes, replays or publishes refuses a command line it
// does not fully understand, before it asks a node anything and before it writes a file
// (lib/known-options.mjs). Offline: the only server is a counter on the loopback.
//
//   node tools/chain/known-options-selftest.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { optionsProblem, NODE_OPTIONS } from './lib/known-options.mjs';
import { SNAPSHOT_FORMAT } from './lib/snapshot-format.mjs';

let asserted = 0, failed = 0;
const ck = (what, ok) => { asserted++; if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${what}`); };
const HERE = import.meta.dirname;
const tmp = mkdtempSync(join(tmpdir(), 'known-options-'));
let requests = 0;
const server = createServer((q, r) => { requests++; r.writeHead(500); r.end(); });
await new Promise((res) => server.listen(0, '127.0.0.1', res));
const node = `http://127.0.0.1:${server.address().port}`;

console.log('the helper');
{
  const known = { values: ['from', 'to', 'url'], switches: ['no-publish'], equals: ['url'] };
  const says = (...argv) => optionsProblem(argv, known);
  ck('a line of known options passes, in any order', says('--no-publish', '--from', '1', '--to', '-5', '--url=http://n') === '');
  ck('no arguments at all pass: what is missing is for the tool to say', says() === '');
  ck('an empty value passes', says('--from', '') === '');
  ck('an unknown option is named, with the options there are', /^unknown option --no-publsih\. It takes --from VALUE, .*--no-publish\.$/.test(says('--from', '1', '--no-publsih')));
  ck('one dash is not two', /unknown option -no-publish\./.test(says('-no-publish')));
  ck('a word that is no option', /argument 3 is neither/.test(says('--from', '1', 'no-publish')));
  ck('an option in the place of a value', /--from needs a value/.test(says('--from', '--to', '5')));
  ck('no value at the end', /--to needs a value/.test(says('--from', '1', '--to')));
  ck('--name=value only where the tool reads it', /unknown option --from=\./.test(says('--from=1')) && /unknown option --no-publish=\./.test(says('--no-publish=no')));
  ck('a value is never repeated', ['--urll=http://secret', 'http://secret'].every((w) => says(w) !== '' && !says(w).includes('secret')));
}

// Every tool with a command line in which one option is misspelt. `typo` is what is misspelt and
// `right` the option it should have been. The two backfills would send requests with this command
// line; the others also lack something that would stop them later (a runtime, a publisher), so for
// them the refusal by name is the assertion that shows the check.
const snapshot = (dir) => {
  mkdirSync(join(dir, 'snap'));
  writeFileSync(join(dir, 'snap', 'snapshot.json'), JSON.stringify({ format: SNAPSHOT_FORMAT,
    provenance: { endpoint: node, chain: 'aztec-testnet' }, blocks: [], transactions: [] }));
};
const TOOLS = [
  { tool: 'ingest-range', right: '--no-publish', typo: '--no-publsih',
    argv: (d) => ['--url', node, '--from', '1', '--to', '2', '--state', join(d, 'state')] },
  { tool: 'eth-ingest-range', right: '--no-publish', typo: '--no-publsih',
    argv: (d) => ['--snapshot', join(d, 'snap'), '--state', join(d, 'state')] },
  { tool: 'backfill-blocks', right: '--dry-run', typo: '--dryrun',
    argv: (d) => ['--snapshot', join(d, 'snap'), '--url', node, '--from', '1', '--to', '2'] },
  { tool: 'follow-chain', right: '--dry-run', typo: '--dryrun',
    argv: (d) => ['--url', node, '--snapshot', join(d, 'new'), '--deadline-min', '0'] },
  { tool: 'produce-eth-snapshot', right: '--dry-run', typo: '--dryrun',
    argv: (d) => ['--rpc-url', node, '--out', join(d, 'out')] },
  { tool: 'rerecord-snapshot', right: '--dry-run', typo: '--dryrun',
    argv: (d) => ['--dir', join(d, 'snap'), '--url', node] },
  { tool: 'freeze-snapshot', right: '--check-only', typo: '--check-olny',
    argv: (d) => ['--snapshot', join(d, 'snap'), '--url', node] },
  { tool: 'backfill-history', right: '--heights', typo: '--hieghts', value: 'list.txt',
    argv: (d) => ['--url', node, '--out', join(d, 'out'), '--from', '1', '--to', '2'] },
];
const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .map((e) => { const p = join(e.parentPath, e.name); return e.isFile() ? `${p} ${readFileSync(p, 'utf8')}` : p; }).sort().join('\n');
const run = (tool, argv, cwd) => new Promise((res) => {
  const c = spawn(process.execPath, [join(HERE, `${tool}.mjs`), ...argv],
    { cwd, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH ?? '', HOME: cwd } });
  let err = '';
  c.stderr.on('data', (b) => { err += b; });
  const t = setTimeout(() => c.kill('SIGKILL'), 30000);
  c.on('close', (code) => { clearTimeout(t); res({ code, err }); });
});

for (const { tool, right, typo, value, argv } of TOOLS) {
  console.log(tool);
  const dir = join(tmp, tool);
  mkdirSync(dir); snapshot(dir);
  const before = files(dir);
  const asked = requests;
  const bad = await run(tool, [...argv(dir), typo, ...(value ? [value] : [])], dir);
  ck(`${typo} is refused by its name (exit ${bad.code})`, bad.code === 2 && bad.err.includes(`unknown option ${typo}.`));
  ck('... before a request and before a file', requests === asked && files(dir) === before);
  // THE LIST THE TOOL REFUSES BY IS THE LIST IT READS. An option read and not listed would stop
  // every caller that uses it; one listed and not read is ignored again.
  const takes = /It takes (.*)\.$/m.exec(bad.err)?.[1] ?? '';
  const listed = new Set(takes.split(', '));
  ck(`${right} is one of them`, listed.has(value ? `${right} VALUE` : right));
  const src = readFileSync(join(HERE, `${tool}.mjs`), 'utf8');
  const read = new Set();
  const valued = tool === 'produce-eth-snapshot' ? ['flag', 'many'] : ['arg', 'intArg'];
  const bare = tool === 'produce-eth-snapshot' ? ['has'] : ['flag', 'has'];
  for (const m of src.matchAll(/\b(arg|intArg|many|flag|has)\('([a-z0-9-]+)'/g)) {
    if (valued.includes(m[1])) read.add(`--${m[2]} VALUE`);
    if (bare.includes(m[1])) read.add(`--${m[2]}`);
  }
  // Read by a library, by hand, or (`endpoint-label`) taken and on purpose not read.
  if (src.includes('nodeDeclarationFromArgv(')) for (const n of NODE_OPTIONS) read.add(`--${n} VALUE`);
  if (src.includes('crossCheckUrlFromArgv(')) read.add('--cross-check-url VALUE');
  if (src.includes('allowStoreHostsFromArgv(')) read.add('--allow-store-host VALUE');
  if (tool === 'follow-chain') read.add('--history VALUE');
  if (tool === 'produce-eth-snapshot') read.add('--endpoint-label VALUE');
  const odd = [...[...read].filter((x) => !listed.has(x)), ...[...listed].filter((x) => !read.has(x))];
  ck(`the ${listed.size} options it takes are those it reads${odd.length ? `, except ${odd.join(', ')}` : ''}`, read.size > 3 && odd.length === 0);
}

server.close();
rmSync(tmp, { recursive: true, force: true });
const EXPECTED = 42;
console.log(`\nassertion count: ${asserted}${asserted === EXPECTED ? ' (as declared)' : ''}`);
if (asserted !== EXPECTED) { console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED ${EXPECTED}`); process.exit(1); }
if (failed) { console.error(`\nFAIL: ${failed} problem(s)`); process.exit(1); }
console.log('OK');
