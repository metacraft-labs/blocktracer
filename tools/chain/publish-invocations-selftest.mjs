#!/usr/bin/env node
// Every place this repository runs `blocktracer-publish` runs the in-repo build, with
// no flag that skips or relaxes the container scan (SEC-962).
//
// Static-Site-Architecture §2.1a, "The publish runs the container scan itself": the
// publisher scans every key a run serves in process, before it writes anything
// (`publisher.assertRunScanned`). The R2 workflows build `./blocktracer-publish` from
// `src/blocktracer_publish.nim` and publish with `--backend s3` directly, not through
// `tools/chain/scanned-publish.mjs`, so for them that in-process scan IS the gate. A
// workflow or script that ran some other binary, or passed a flag that relaxes the scan,
// would publish around it. This reads, and never changes:
//
//  * every `.github/workflows/*.yml`, every file under `scripts/`, every `*.sh` under
//    `tools/`, the root `Justfile`, `client/Justfile` and the root `*.just` files;
//  * in each, every logical command line (backslash continuations joined, comments
//    dropped) that runs a binary named `blocktracer-publish` with an argument starting
//    `-`, and every `--publish-bin VALUE` (the launchers pass the binary on);
//  * and requires of each one: (a) the binary is the in-repo build: the same file
//    builds that path with `nim c ... -o:PATH src/blocktracer_publish.nim`, or it is the
//    packaged publisher (`.../bin/blocktracer-publish` of `nix build ...#site-publisher`);
//    a shell variable is followed to its assignments in the file; (b) no argument, nor
//    the value of a variable expanded among the arguments, is a flag in FORBIDDEN.
//
// THE FLAGS, CLASSIFIED. `src/blocktracer_publish.nim`'s every flag must appear in
// exactly one of ALLOWED or FORBIDDEN below, with the reason; a new flag fails this
// suite until someone decides which it is. FORBIDDEN flags relax the scan or a
// deploy-time gate beside it, and no workflow or script may pass one.
//
// Not covered here: the Node launchers (`ingest-range.mjs`, `eth-ingest-range.mjs`,
// `follow-eth-chain.mjs`) receive their binary through `--publish-bin`, which the shell
// lines above are checked for, and their default (`blocktracer-publish` on PATH) is the
// packaged publisher on the hosts that run them. Test files are not covered either: they
// build or stub the binary on purpose.
//
// Mutants (in memory): a forbidden flag appended to an R2 workflow's invocation, that
// workflow's build line removed, and a new unclassified flag added to the CLI each turn
// the suite red. Offline, node only.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const CLI = 'src/blocktracer_publish.nim';
let n = 0;
const ok = (cond, what, detail = '') => {
  if (!cond && detail) console.log(detail);
  assert.ok(cond, what);
  n += 1;
  console.log(`  ok      ${what}`);
};

/** Each publisher flag, and why a workflow or script may pass it. */
export const ALLOWED = {
  tree: 'the tree to publish', t: 'alias of --tree', backend: 'which store', b: 'alias of --backend',
  dest: 'the local store', d: 'alias of --dest', bucket: 'the bucket', endpoint: 'the endpoint',
  prefix: 'the key prefix', chain: 'publishes fewer chains; the scan covers what is published',
  c: 'alias of --chain', writer: 'lease owner id', w: 'alias of --writer',
  'declared-globals': 'narrows a merged publish', 'base-generation': 'narrows a compare-and-set flip',
  'overwrite-pages': 'pages rewritten after the pointer, guarded', parallelism: 'transfer tuning',
  'transfer-concurrency': 'transfer tuning', 'forget-sitemap-part': 'a tombstone; reads no tree',
  reason: 'the tombstone\'s reason', 'no-lease': 'concurrency only; the scan still runs first',
  'halt-before-pointer': 'a drill; the scan runs before any write, so it is not a way around it',
  refresh: 'supersedes changed content; the scan still runs first', 'merge-registry': 'registry merge',
  'allow-new-chain': 'a promotion decision', 'pointer-cas': 'a stricter flip',
  'withdraw-unadmitted-unjudged': 'stricter: withdraws more', 'recover-own-lease': 'own dead leases only, after the scan has passed',
  'break-stale-leases': 'every lease, after the scan has passed; for a bucket one serialized workflow writes',
  quiet: 'progress output', help: 'usage', h: 'usage',
  'container-scan-verdict': 'checked IN ADDITION to the in-process scan, never instead',
};
/** Flags that relax the scan or a gate beside it: no workflow or script may pass one. */
export const FORBIDDEN = {
  'private-path-patterns': 'replaces the patterns the scan judges text by',
  'private-path-allowlist': 'replaces the upstream allow-list the scan excuses paths by',
  drops: 'replaces the reviewed drops allow-list of the deploy-time drop check',
};

/** The flags `src/blocktracer_publish.nim` reads: every `of "flag"` in its `main`. */
export function cliFlags(src) {
  // Only the option parser: `assign` and the getopt loop (the backend names are values).
  const body = src.slice(src.indexOf('proc assign('), src.indexOf('if forgetPart.len == 0'));
  const flags = new Set();
  for (const m of body.matchAll(/^\s*of ((?:"[\w-]+"(?:,\s*)?)+):/gm)) {
    for (const f of m[1].matchAll(/"([\w-]+)"/g)) flags.add(f[1]);
  }
  return [...flags].sort();
}

/** The files this suite reads, repository-relative. */
export function scopeFiles(root = REPO) {
  const out = [];
  const walk = (d, keep) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (e === 'node_modules' || e === 'fixtures' || e === '.git') continue;
      if (statSync(p).isDirectory()) walk(p, keep);
      else if (keep(e)) out.push(relative(root, p));
    }
  };
  walk(join(root, '.github', 'workflows'), (e) => e.endsWith('.yml') || e.endsWith('.yaml'));
  walk(join(root, 'scripts'), () => true);
  walk(join(root, 'tools'), (e) => e.endsWith('.sh'));
  for (const f of ['Justfile', 'client/Justfile']) if (existsSync(join(root, f))) out.push(f);
  for (const e of readdirSync(root)) if (e.endsWith('.just')) out.push(e);
  return out.sort();
}

/** Logical command lines: continuations joined, comment lines dropped. */
export function logicalLines(text) {
  const out = [];
  let cur = '';
  let start = 0;
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (cur === '' && /^\s*(#|\/\/)/.test(line)) return;
    if (cur === '') start = i + 1;
    if (/\\\s*$/.test(line)) { cur += `${line.replace(/\\\s*$/, '')} `; return; }
    out.push({ line: start, text: cur + line });
    cur = '';
  });
  if (cur) out.push({ line: start, text: cur });
  return out;
}

const unquote = (s) => s.replace(/^["']|["']$/g, '').replace(/^\.\//, '');
const tokens = (s) => (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []);

/**
 * Every finding over one file's text: a publisher it runs that is not the in-repo build,
 * or a forbidden flag it passes. Returns `{invocations, findings}`.
 */
export function fileFindings(rel, text) {
  const lines = logicalLines(text);
  const findings = [];
  let invocations = 0;
  // `nim c ... -o:PATH src/blocktracer_publish.nim`: the paths the file builds.
  const built = new Set();
  for (const { text: l } of lines) {
    if (!/\bnim\s+c\b/.test(l) || !l.includes(CLI)) continue;
    for (const m of l.matchAll(/-o:("[^"]*"|'[^']*'|\S+)/g)) built.add(unquote(m[1]));
  }
  const packaged = /#site-publisher\b/.test(text);
  // `VAR=value` assignments, for a variable used as the binary or among the arguments.
  const assigned = {};
  for (const { text: l } of lines) {
    for (const m of l.matchAll(/(?:^|[\s;(])(?:local\s+|export\s+)?([A-Za-z_]\w*)=("[^"]*"|'[^']*'|\$\([^)]*\)|\S*)/g)) {
      (assigned[m[1]] ??= []).push(m[2]);
    }
  }
  const isInRepo = (bin, depth = 0) => {
    const b = unquote(bin);
    if (built.has(b)) return true;
    if (packaged && /\/bin\/blocktracer-publish$/.test(b)) return true;
    const v = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(b);
    if (v && depth < 3 && assigned[v[1]]?.length) return assigned[v[1]].every((a) => isInRepo(a, depth + 1));
    return false;
  };
  const flagsIn = (args) => {
    const out = [];
    for (const a of args) {
      const t = unquote(a);
      const v = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(t);
      const parts = v ? (assigned[v[1]] ?? []).flatMap((x) => tokens(unquote(x))) : [t];
      for (const p of parts) {
        const f = /^--?([\w-]+)(?:[=:].*)?$/.exec(unquote(p));
        if (f) out.push(f[1]);
      }
    }
    return out;
  };
  for (const { line, text: l } of lines) {
    const toks = tokens(l);
    toks.forEach((tok, i) => {
      const t = unquote(tok);
      if (i > 0 && unquote(toks[i - 1]) === '--publish-bin') {
        invocations += 1;
        if (!isInRepo(tok)) {
          findings.push(`${rel}:${line}: --publish-bin ${t} is not the in-repo build of ${CLI}`);
        }
        return;
      }
      if (!/(^|\/)blocktracer-publish$/.test(t) || t.startsWith('-o:')) return;
      const next = toks[i + 1] ? unquote(toks[i + 1]) : '';
      if (!next.startsWith('-')) return;                 // a mention, not a command
      invocations += 1;
      if (!isInRepo(tok)) findings.push(`${rel}:${line}: runs ${t}, which is not the in-repo build of ${CLI}`);
      for (const f of flagsIn(toks.slice(i + 1))) {
        if (f in FORBIDDEN) findings.push(`${rel}:${line}: passes --${f}, which ${FORBIDDEN[f]}`);
      }
    });
  }
  return { invocations, findings };
}

/** Every finding over the repository (or `files`, a map of rel -> text, in place of it). */
export function repoFindings({ files = null, cliSrc = null } = {}) {
  const findings = [];
  let invocations = 0;
  const perFile = {};
  const texts = files ?? Object.fromEntries(scopeFiles().map((f) => [f, readFileSync(join(REPO, f), 'utf8')]));
  for (const [rel, text] of Object.entries(texts)) {
    const r = fileFindings(rel, text);
    invocations += r.invocations;
    perFile[rel] = r.invocations;
    findings.push(...r.findings);
  }
  for (const f of cliFlags(cliSrc ?? readFileSync(join(REPO, CLI), 'utf8'))) {
    const classes = (f in ALLOWED ? 1 : 0) + (f in FORBIDDEN ? 1 : 0);
    if (classes !== 1) findings.push(`${CLI}: the flag --${f} is ${classes ? 'classified twice' : 'not classified'} (ALLOWED or FORBIDDEN, with the reason)`);
  }
  return { findings, invocations, perFile };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log('every blocktracer-publish a workflow or script runs is the in-repo build, with no flag that relaxes the scan');
  const files = Object.fromEntries(scopeFiles().map((f) => [f, readFileSync(join(REPO, f), 'utf8')]));
  const cliSrc = readFileSync(join(REPO, CLI), 'utf8');
  const real = repoFindings({ files, cliSrc });
  ok(real.findings.length === 0, 'no workflow or script runs another publisher or passes a forbidden flag',
    real.findings.join('\n'));
  const R2 = ['.github/workflows/publish-r2.yml', '.github/workflows/publish-r2-site.yml', '.github/workflows/r2-staging.yml'];
  ok(R2.every((f) => (real.perFile[f] ?? 0) > 0) && real.invocations >= 10,
    `vacuity: the three R2 workflows' invocations are found (${real.invocations} invocation(s) in ${Object.keys(files).length} files)`,
    JSON.stringify(real.perFile));
  ok(cliFlags(cliSrc).length >= 20 && cliFlags(cliSrc).includes('halt-before-pointer'),
    `vacuity: the CLI's flags are read (${cliFlags(cliSrc).length})`);

  // MUTANT: a forbidden flag appended to the site workflow's S3 publish.
  const site = '.github/workflows/publish-r2-site.yml';
  const anchor = '--tree site --backend s3 --bucket "$BUCKET" --endpoint "$ENDPOINT" --refresh';
  assert.equal(files[site].split(anchor).length, 2, 'the mutation has one target');
  for (const flag of Object.keys(FORBIDDEN)) {
    const m = repoFindings({ files: { ...files, [site]: files[site].replace(anchor, `${anchor} --${flag} x.json`) }, cliSrc });
    ok(m.findings.some((f) => f.startsWith(site) && f.includes(`--${flag}`)),
      `MUTANT: --${flag} added to ${site}'s publish is refused`);
  }
  // MUTANT: the workflow's build line gone, so the binary it runs is not the in-repo build.
  const staging = '.github/workflows/r2-staging.yml';
  const build = '-o:blocktracer-publish src/blocktracer_publish.nim';
  assert.equal(files[staging].split(build).length, 2, 'the mutation has one target');
  const m2 = repoFindings({ files: { ...files, [staging]: files[staging].replace(build, '-o:other src/other.nim') }, cliSrc });
  ok(m2.findings.some((f) => f.startsWith(staging) && f.includes('not the in-repo build')),
    `MUTANT: ${staging} running a publisher it did not build from ${CLI} is refused`);
  // MUTANT: a new flag the classification does not know.
  const m3 = repoFindings({ files, cliSrc: cliSrc.replace('of "no-lease": opts.takeLease = false',
    'of "no-lease": opts.takeLease = false\n      of "skip-scan": discard') });
  ok(m3.findings.some((f) => f.includes('--skip-scan is not classified')),
    'MUTANT: a CLI flag nobody classified is refused');

  console.log(`\nassertion count: ${n}`);
  assert.equal(n, 3 + Object.keys(FORBIDDEN).length + 2);
  console.log('PASS');
}
