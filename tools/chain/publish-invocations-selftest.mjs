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
// THE NODE DRIVERS. Every `.mjs` under `tools/` that is not a test is read too
// (`mjsFindings`): a `--publish-bin` default (`arg('publish-bin', X)`, or a `publishBin:`
// default) must be `defaultPublishBin()` (`tools/chain/lib/publish-bin.mjs`, the in-repo
// build), never a literal such as the bare name `blocktracer-publish`, which is a PATH
// lookup, and no code spawns a publisher named by a literal. The four drivers (`ingest-range.mjs`, `eth-ingest-range.mjs`,
// `follow-eth-chain.mjs`, `scanned-publish.mjs`) must each state that default.
//
// THE R2 UPLOAD PATHS, BY NAME. `publish-r2-site.yml` (which `deploy.yml`'s `deploy-r2`
// job calls for dev and the previews), `r2-staging.yml` and `publish-r2.yml` must each
// exist and build the in-repo publisher and run it against `--backend s3`; one renamed or
// removed fails here by name rather than dropping out of the check.
//
// NO OTHER BUCKET WRITER. Every `aws s3` / `aws s3api` / `rclone` / `wrangler r2|pages`
// command in the files above is classified (`bucketCommandClass`): read, lease-delete,
// bucket-config, pages-deploy or content-upload. A content upload outside the publisher
// is always a finding. Every other one must be listed, exactly (file and command text),
// in BUCKET_COMMANDS with its class, and a listed one that is gone is a finding too, so
// the exceptions are an inventory and never a pattern.
//
// Test files are not covered: they build or stub the binary on purpose.
//
// THE MISSING PUBLISHER, RUN. Each of the four drivers is run from a copy of `tools/chain`
// under a temporary root that holds no in-repo build, with no `--publish-bin`. Each must
// refuse at once: a non-zero exit, one line naming the missing path and `--publish-bin`, and
// nothing written (not the state directory it was given). A given `--publish-bin` that does
// not exist, or is not executable, is refused the same way. Controls: a run given an
// existing executable `--publish-bin`, and an `ingest-range.mjs --no-publish` run, are not
// refused for it.
//
// Mutants (in memory): a forbidden flag appended to an R2 workflow's invocation, that
// workflow's build line removed, a new unclassified flag added to the CLI, a driver's
// default put back to a PATH lookup, a direct `aws s3 cp site/ s3://…` step, and
// publish-r2-site.yml renamed each turn the suite red. A driver copy with its
// `publishBinRefusal` check removed runs past the missing default, and the arm above
// turns red for each of the four.
//
// THE LEDGER NEVER RECORDS '' FOR A MISSING BINARY. `binDigestFields` (lib/publish-bin.mjs)
// records an unreadable binary as `{<name>Digest: null, <name>Missing: true}`, and an
// existing one by its digest; `ingest-range.mjs` and `eth-ingest-range.mjs` record both
// binaries through it and keep no digest helper of their own that answers ''. Mutants: the
// helper answering '' for a missing file, and a driver given back its own swallowing
// digest, each turn the suite red. Offline, node only: the runs name a loopback endpoint
// that refuses connections and never reach a network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { binDigestFields } from './lib/publish-bin.mjs';
import { flagFragment, publishStepBody, publishStepInputEnv, render, runFragment } from '../deploy/check-publish-flags.mjs';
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
  report: 'writes a run report after a successful publish; relaxes no gate',
  'accept-receipt': 'adds refusals only: a receipt that does not match the published root stops the flip, else the generation may be added to the accepted record; the scan still runs first',
};
/** Flags that relax the scan or a gate beside it: no workflow or script may pass one. */
export const FORBIDDEN = {
  'private-path-patterns': 'replaces the patterns the scan judges text by',
  'private-path-allowlist': 'replaces the upstream allow-list the scan excuses paths by',
  drops: 'replaces the reviewed drops allow-list of the deploy-time drop check',
};

/**
 * Every bucket command a workflow or script may run outside the publisher, by file and
 * exact command text (from the tool's name to the end of its logical line, whitespace
 * collapsed), with its class, once per occurrence. Content uploads are never listed:
 * they are findings. `pages-deploy` is the Cloudflare Pages upload of a built site,
 * which deploy-cloudflare-pages.yml runs behind the served-tree check.
 */
export const BUCKET_COMMANDS = [
  [".github/workflows/deploy-cloudflare-pages.yml","wrangler pages deploy site --project-name=\"$PROJECT_NAME\" --branch=\"$DEPLOY_BRANCH\" --commit-dirty=true | tee wrangler-deploy.log","pages-deploy"],
  [".github/workflows/publish-r2.yml","aws s3 ls \"s3://$BUCKET/_leases/\" --endpoint-url \"$ENDPOINT\" 2>/dev/null || true)","read"],
  [".github/workflows/publish-r2.yml","aws s3 cp \"s3://$BUCKET/_leases/$k\" - --endpoint-url \"$ENDPOINT\" 2>/dev/null | tr -d \"\\n\" || true)","read"],
  [".github/workflows/publish-r2.yml","aws s3 sync \"s3://$LIVE_BUCKET/$prefix\" \"$LIVE_ORIGIN/$prefix\" --endpoint-url \"$R2_ENDPOINT\" --only-show-errors; do","read"],
  [".github/workflows/publish-r2.yml","aws s3 cp \"s3://$BUCKET/registry/chains.v1.json\" - --endpoint-url \"$ENDPOINT\" 2>/dev/null || true)","read"],
  [".github/workflows/publish-r2.yml","aws s3api head-bucket --bucket \"$BUCKET\" --endpoint-url \"$ENDPOINT\" 2>&1); then","read"],
  [".github/workflows/publish-r2.yml","aws s3 ls \"s3://$BUCKET/$prefix/\" --recursive --endpoint-url \"$ENDPOINT\" 2>/dev/null | awk \"{print \\$4}\" | sort || true)","read"],
  [".github/workflows/publish-r2.yml","aws s3 ls \"s3://$LIVE_BUCKET/$prefix/\" --recursive --endpoint-url \"$ENDPOINT\" 2>/dev/null | awk \"{print \\$4}\" | sort || true)","read"],
  [".github/workflows/publish-r2.yml","aws s3api head-object --bucket \"$LIVE_BUCKET\" --key \"$k\" --endpoint-url \"$ENDPOINT\" --query \"[ContentLength,ETag,ContentType,LastModified]\" --output text 2>/dev/null || true)","read"],
  [".github/workflows/publish-r2.yml","aws s3api head-object --bucket \"$b\" --key assets/hydrate.js --endpoint-url \"$ENDPOINT\" --query ContentLength --output text 2>/dev/null || echo \"unreadable\")","read"],
  ["scripts/go-live.sh","aws s3api put-bucket-cors --bucket \"$BUCKET\" --endpoint-url \"$ENDPOINT\" --cors-configuration \"file://$cors_json\" || { no \"could not set CORS on $BUCKET\"; exit 1; }","bucket-config"],
  ["scripts/go-live.sh","aws s3api get-bucket-cors --bucket \"$BUCKET\" --endpoint-url \"$ENDPOINT\" | grep -q 'Range' || { no \"CORS read-back does not mention Range — the policy did not take\"; exit 1; }","read"],
  ["tools/chain/stage-live-data-plane.sh","aws s3 sync \"s3://$bucket/$prefix\" \"$dest/$prefix\" --endpoint-url \"$endpoint\" --only-show-errors; do","read"],
];

const AWS_S3_VERBS = new Set(['ls', 'cp', 'mv', 'rm', 'sync', 'mb', 'rb', 'presign', 'website']);

/**
 * The class of one bucket command (`frag` starts at the tool's name): `read` (lists or
 * copies OUT of a bucket), `lease-delete` (`aws s3 rm` of a `_leases/` key),
 * `bucket-config`, `pages-deploy`, or `content-upload` (anything that writes objects:
 * `aws s3 cp|sync|mv` into `s3://`, `aws s3 rm` of content, `aws s3api put-object|
 * copy-object|upload-part|…`, `rclone copy|sync|…`, `wrangler r2 object put`). Null for
 * prose that only mentions a tool.
 */
export function bucketCommandClass(frag) {
  const s3 = (x) => /^["']?s3:\/\//.test(x ?? '');
  let m = /^wrangler\s+(\w+)\s*(\w*)\s*(\w*)/.exec(frag);
  if (m) {
    if (m[1] === 'pages') return m[2] === 'deploy' ? 'pages-deploy' : null;
    if (m[1] === 'r2') return m[2] === 'object' && m[3] === 'get' ? 'read' : 'content-upload';
    return null;
  }
  m = /^rclone\s+(\w+)/.exec(frag);
  if (m) return ['ls', 'lsf', 'lsd', 'lsl', 'cat', 'size', 'check', 'version'].includes(m[1]) ? 'read' : 'content-upload';
  m = /^aws\s+s3api\s+([\w-]+)/.exec(frag);
  if (m) {
    if (/^(head|get|list)-/.test(m[1])) return 'read';
    if (m[1] === 'put-bucket-cors') return 'bucket-config';
    return 'content-upload';
  }
  m = /^aws\s+s3\s+(\S+)(?:\s+(\S+))?(?:\s+(\S+))?/.exec(frag);
  if (m) {
    const [, verb, a, b] = m;
    if (!AWS_S3_VERBS.has(verb)) return null;
    if (verb === 'ls' || verb === 'presign') return 'read';
    if ((verb === 'cp' || verb === 'sync') && s3(a) && !s3(b)) return 'read';
    if (verb === 'rm' && s3(a) && /\/_leases\//.test(a)) return 'lease-delete';
    return 'content-upload';
  }
  return null;
}

/** Every bucket command in one shell-like file: `{line, text, cls}`. */
export function bucketCommands(text) {
  const out = [];
  for (const { line, text: l } of logicalLines(text)) {
    const starts = [...l.matchAll(/\b(?:aws\s+s3api|aws\s+s3|rclone|wrangler)\s/g)].map((m) => m.index);
    starts.forEach((at, i) => {
      const frag = l.slice(at, starts[i + 1] ?? l.length).replace(/\s+/g, ' ').trim();
      const cls = bucketCommandClass(frag);
      if (cls) out.push({ line, text: frag, cls });
    });
  }
  return out;
}

/**
 * Bucket-writer findings over the shell-like files `texts` (rel -> text): a content
 * upload anywhere; any other bucket command not listed, exactly, in `inventory`, or
 * listed under another class; and a listed command that is gone.
 */
export function bucketFindings(texts, inventory = BUCKET_COMMANDS) {
  const findings = [];
  const norm = (t) => t.replace(/\s+/g, ' ').trim();
  const listed = new Map();
  for (const [f, t, c] of inventory) {
    const key = `${f}\0${norm(t)}`;
    const e = listed.get(key) ?? { cls: c, count: 0, seen: 0 };
    e.count += 1;
    listed.set(key, e);
  }
  for (const [rel, text] of Object.entries(texts)) {
    for (const c of bucketCommands(text)) {
      const key = `${rel}\0${c.text}`;
      if (c.cls === 'content-upload') {
        findings.push(`${rel}:${c.line}: writes to a bucket directly (${c.text}); only blocktracer-publish uploads content, behind its scan`);
        continue;
      }
      const e = listed.get(key);
      if (!e || e.seen >= e.count) findings.push(`${rel}:${c.line}: an unlisted bucket command (${c.cls}): ${c.text}`);
      else if (e.cls !== c.cls) findings.push(`${rel}:${c.line}: listed as ${e.cls}, classified ${c.cls}: ${c.text}`);
      if (e) e.seen += 1;
    }
  }
  for (const [key, e] of listed) {
    if (e.seen < e.count) findings.push(`BUCKET_COMMANDS lists a ${e.cls} command that is gone: ${key.replace('\0', ': ')}`);
  }
  return findings;
}

/** The `.mjs` files read for the drivers' publisher: every non-test module under `tools/`. */
export function scopeMjs(root = REPO) {
  const out = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (['node_modules', 'fixtures', '.git', 'tests', 'journeys'].includes(e)) continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (e.endsWith('.mjs') && !/selftest|\.journey\.|-test\.mjs$/.test(e)) out.push(relative(root, p));
    }
  };
  walk(join(root, 'tools'));
  return out.sort();
}

/** The four drivers that run the publisher and take `--publish-bin`. */
export const DRIVERS = ['tools/chain/ingest-range.mjs', 'tools/chain/eth-ingest-range.mjs',
  'tools/chain/follow-eth-chain.mjs', 'tools/chain/scanned-publish.mjs'];

/** Code without its comment lines and trailing `//` comments. */
const codeOf = (text) => text.split('\n').map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l.replace(/(^|\s)\/\/.*$/, '$1')));

/** One `.mjs` file: its `--publish-bin` defaults, and its findings. */
export function mjsFindings(rel, text) {
  const findings = [];
  let defaults = 0;
  codeOf(text).forEach((l, i) => {
    const at = `${rel}:${i + 1}`;
    for (const m of l.matchAll(/\barg\(\s*['"]publish-bin['"]\s*,\s*((?:[^()]|\([^()]*\))*)\)/g)) {
      defaults += 1;
      if (m[1].trim() !== 'defaultPublishBin()') {
        findings.push(`${at}: --publish-bin defaults to ${m[1].trim()}, not defaultPublishBin() (the in-repo build)`);
      }
    }
    for (const m of l.matchAll(/\bpublishBin:\s*([^,}]+)/g)) {
      const v = m[1].trim();
      if (v === 'defaultPublishBin()') defaults += 1;
      else if (/^['"`]/.test(v)) findings.push(`${at}: publishBin defaults to the literal ${v}, not defaultPublishBin()`);
    }
    if (/\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\(\s*['"`][^'"`]*blocktracer-publish/.test(l)) {
      findings.push(`${at}: spawns a publisher named by a literal`);
    }
  });
  return { defaults, findings };
}

/** The R2 upload paths, by name, and the call that runs the site one for dev and previews. */
export const R2_PATHS = ['.github/workflows/publish-r2-site.yml', '.github/workflows/r2-staging.yml',
  '.github/workflows/publish-r2.yml'];

/** Findings over the R2 paths in `files` (rel -> text), with `perFile` invocation counts. */
export function r2PathFindings(files, perFile) {
  const findings = [];
  for (const f of R2_PATHS) {
    const t = files[f];
    if (t === undefined) { findings.push(`${f}: this R2 upload path is missing (renamed or removed)`); continue; }
    if (!(perFile[f] > 0)) findings.push(`${f}: runs no blocktracer-publish`);
    if (!logicalLines(t).some(({ text: l }) => /\bnim\s+c\b/.test(l) && l.includes(CLI) && /-o:\S*blocktracer-publish\b/.test(l))) {
      findings.push(`${f}: does not build blocktracer-publish from ${CLI}`);
    }
    if (!logicalLines(t).some(({ text: l }) => /blocktracer-publish\s/.test(l) && /--backend\s+s3\b/.test(l))) {
      findings.push(`${f}: runs no blocktracer-publish --backend s3`);
    }
  }
  const deploy = files['.github/workflows/deploy.yml'];
  const job = deploy === undefined ? '' : (/\n {2}deploy-r2:\n((?: {4,}.*\n|\s*\n)*)/.exec(deploy)?.[1] ?? '');
  if (!/\buses:\s*\.\/\.github\/workflows\/publish-r2-site\.yml\b/.test(job)
      || !/github\.ref_name == 'dev'/.test(job) || !/pull_request/.test(job)) {
    findings.push('.github/workflows/deploy.yml: its deploy-r2 job does not call publish-r2-site.yml for dev and the previews');
  }
  return findings;
}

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
  // `VAR=value` assignments, for a variable used as the binary or among the arguments, and
  // bash ARRAYS: `VAR=(a b)` and `VAR+=(c)` each add their words, so a flag kept in an array
  // and expanded as "${VAR[@]}" is judged like one written on the command line.
  const assigned = {};
  for (const { text: l } of lines) {
    for (const m of l.matchAll(/(?:^|[\s;(])(?:local\s+|export\s+)?([A-Za-z_]\w*)=("[^"]*"|'[^']*'|\$\([^)]*\)|\S*)/g)) {
      if (m[2].startsWith('(')) continue;               // an array, read below
      (assigned[m[1]] ??= []).push(m[2]);
    }
    for (const m of l.matchAll(/(?:^|[\s;(])(?:local\s+|declare\s+-a\s+)?([A-Za-z_]\w*)\+?=\(([^)]*)\)/g)) {
      (assigned[m[1]] ??= []).push(...tokens(m[2]));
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
      const v = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?:\[[@*]\])?\})$/.exec(t);
      if (v) v[1] = v[1] ?? v[2];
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

/**
 * Every finding over the repository (or `files`, a map of rel -> text of the shell-like
 * files, and `mjs`, of the `.mjs` ones, in place of it).
 */
export function repoFindings({ files = null, cliSrc = null, mjs = null } = {}) {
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
  findings.push(...r2PathFindings(texts, perFile));
  findings.push(...bucketFindings(texts));
  const modules = mjs ?? Object.fromEntries(scopeMjs().map((f) => [f, readFileSync(join(REPO, f), 'utf8')]));
  const defaults = {};
  for (const [rel, text] of Object.entries(modules)) {
    const r = mjsFindings(rel, text);
    defaults[rel] = r.defaults;
    findings.push(...r.findings);
  }
  for (const d of DRIVERS) {
    if (!(defaults[d] > 0)) findings.push(`${d}: states no --publish-bin default of defaultPublishBin()`);
  }
  for (const f of cliFlags(cliSrc ?? readFileSync(join(REPO, CLI), 'utf8'))) {
    const classes = (f in ALLOWED ? 1 : 0) + (f in FORBIDDEN ? 1 : 0);
    if (classes !== 1) findings.push(`${CLI}: the flag --${f} is ${classes ? 'classified twice' : 'not classified'} (ALLOWED or FORBIDDEN, with the reason)`);
  }
  return { findings, invocations, perFile, defaults };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log('every blocktracer-publish a workflow or script runs is the in-repo build, with no flag that relaxes the scan');
  const files = Object.fromEntries(scopeFiles().map((f) => [f, readFileSync(join(REPO, f), 'utf8')]));
  const cliSrc = readFileSync(join(REPO, CLI), 'utf8');
  const mjs = Object.fromEntries(scopeMjs().map((f) => [f, readFileSync(join(REPO, f), 'utf8')]));
  const real = repoFindings({ files, cliSrc, mjs });
  ok(real.findings.length === 0, 'no workflow, script or driver runs another publisher, passes a forbidden flag or writes a bucket around it',
    real.findings.join('\n'));
  ok(DRIVERS.every((d) => real.defaults[d] > 0) && Object.keys(mjs).length >= 20,
    `vacuity: each of the four drivers states its --publish-bin default (${Object.keys(mjs).length} .mjs files read)`,
    JSON.stringify(real.defaults));
  const inventory = Object.entries(files).flatMap(([f, t]) => bucketCommands(t).map((c) => `${f}:${c.line} ${c.cls}`));
  ok(inventory.length === BUCKET_COMMANDS.length,
    `vacuity: every listed bucket command is found, and nothing else (${inventory.length})`, inventory.join('\n'));
  const R2 = ['.github/workflows/publish-r2.yml', '.github/workflows/publish-r2-site.yml', '.github/workflows/r2-staging.yml'];
  ok(R2.every((f) => (real.perFile[f] ?? 0) > 0) && real.invocations >= 10,
    `vacuity: the three R2 workflows' invocations are found (${real.invocations} invocation(s) in ${Object.keys(files).length} files)`,
    JSON.stringify(real.perFile));
  ok(logicalLines(files['.github/workflows/ci.yml'] ?? '').some(({ text: l }) =>
    /^\s*run:\s*node tools\/chain\/publish-invocations-selftest\.mjs\s*$/.test(l)),
  'ci.yml runs this suite');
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
  // MUTANT: a forbidden flag kept in an ARRAY the publish expands ("${BREAK[@]}"), set at its
  // assignment and appended with +=; each is judged like a flag on the command line.
  const r2wf = '.github/workflows/publish-r2.yml';
  const arr = 'BREAK=(--break-stale-leases)';
  assert.equal(files[r2wf].split(arr).length, 2, 'the array mutation has one target');
  for (const [how, text] of [
    ['in the assignment', files[r2wf].replace(arr, `BREAK=(--break-stale-leases --${Object.keys(FORBIDDEN)[0]} x.json)`)],
    ['appended with +=', files[r2wf].replace(arr, `${arr}\n            BREAK+=(--${Object.keys(FORBIDDEN)[0]} x.json)`)]]) {
    const m = repoFindings({ files: { ...files, [r2wf]: text }, cliSrc });
    ok(m.findings.some((f) => f.startsWith(r2wf) && f.includes(`--${Object.keys(FORBIDDEN)[0]}`)),
      `MUTANT: a forbidden flag ${how} of an array the publish expands is refused`);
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

  // MUTANT: a driver's default put back to a PATH lookup, in each of the four.
  for (const d of DRIVERS) {
    const swapped = mjs[d].replace('defaultPublishBin()', '\'blocktracer-publish\'');
    assert.notEqual(swapped, mjs[d], `the mutation has a target in ${d}`);
    const m4 = repoFindings({ files, cliSrc, mjs: { ...mjs, [d]: swapped } });
    ok(m4.findings.some((f) => f.startsWith(d) && /not defaultPublishBin/.test(f)),
      `MUTANT: ${d}'s --publish-bin default back to a PATH lookup is refused`);
  }
  // MUTANT: a workflow that uploads the site to the bucket directly.
  const direct = files[staging].replace('      - name: Read it back over HTTPS\n',
    '      - name: Upload directly\n        run: aws s3 cp site/ s3://$BUCKET/ --recursive --endpoint-url "$ENDPOINT"\n'
    + '      - name: Read it back over HTTPS\n');
  assert.notEqual(direct, files[staging], 'the mutation has a target');
  const m5 = repoFindings({ files: { ...files, '.github/workflows/r2-staging-copy.yml': direct }, cliSrc, mjs });
  ok(m5.findings.some((f) => f.startsWith('.github/workflows/r2-staging-copy.yml') && f.includes('writes to a bucket directly')),
    'MUTANT: a copy of a workflow with a direct `aws s3 cp site/ s3://$BUCKET/ --recursive` step is refused');
  // MUTANT: the site R2 path renamed, so it would drop out of the check.
  const renamed = { ...files };
  renamed['.github/workflows/publish-r2-site-renamed.yml'] = renamed[site];
  delete renamed[site];
  const dy = '.github/workflows/deploy.yml';
  renamed[dy] = renamed[dy].replace('uses: ./.github/workflows/publish-r2-site.yml', 'uses: ./.github/workflows/publish-r2-site-renamed.yml');
  assert.notEqual(renamed[dy], files[dy], 'the mutation has a target in deploy.yml');
  const m6 = repoFindings({ files: renamed, cliSrc, mjs });
  ok(m6.findings.some((f) => f.startsWith(`${site}: this R2 upload path is missing`))
     && m6.findings.some((f) => f.includes('deploy-r2 job does not call publish-r2-site.yml')),
    `MUTANT: ${site} renamed is refused by name, and so is deploy.yml's call to it`);
  // MUTANT: a listed read turned into a write (its listing is then stale, too).
  const r2 = '.github/workflows/publish-r2.yml';
  const moved = files[r2].replace('aws s3api head-bucket --bucket "$BUCKET"', 'aws s3api put-object --bucket "$BUCKET"');
  assert.notEqual(moved, files[r2], 'the mutation has a target');
  const m7 = repoFindings({ files: { ...files, [r2]: moved }, cliSrc, mjs });
  ok(m7.findings.some((f) => f.startsWith(r2) && f.includes('writes to a bucket directly')) && m7.findings.some((f) => f.includes('is gone')),
    'MUTANT: a listed read turned into an object write is refused, and its stale listing is named');

  // THE MISSING DEFAULT, RUN (see the header). A copy of tools/chain under a root with
  // no `blocktracer-publish`, so `defaultPublishBin()` names a file that does not exist.
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'publish-bin-default-'));
  try {
    cpSync(HERE, join(root, 'tools', 'chain'), { recursive: true,
      filter: (src) => !src.includes(`${HERE}/fixtures`) && !src.includes(`${HERE}/measurements`) });
    const NOWHERE = 'http://127.0.0.1:9';
    const runs = (st) => ({
      'tools/chain/ingest-range.mjs': ['--url', NOWHERE, '--from', '1', '--to', '2', '--state', st],
      'tools/chain/eth-ingest-range.mjs': ['--snapshot', join(root, 'no-snapshot'), '--state', st],
      'tools/chain/follow-eth-chain.mjs': ['--url', NOWHERE, '--state', st, '--no-capture'],
      'tools/chain/scanned-publish.mjs': ['--', '--tree', join(root, 'no-tree'), '--backend', 'local', '--dest', st],
    });
    const run = (rel, args) => spawnSync(process.execPath, [join(root, rel), ...args],
      { encoding: 'utf8', timeout: 60_000, env: { ...process.env, XDG_CACHE_HOME: join(root, 'cache') } });
    /** The refusal holds for `rel` (as it is now on disk under `root`). */
    const refusesMissing = (rel) => {
      const st = join(root, 'state', rel.replace(/\W/g, '_'));
      const r = run(rel, runs(st)[rel]);
      const lines = r.stderr.trim().split('\n');
      return r.status === 2 && lines.length === 1 && lines[0].includes('--publish-bin')
        && lines[0].includes(`no publisher at ${join(root, 'blocktracer-publish')}`) && !existsSync(st);
    };
    for (const d of DRIVERS) {
      ok(refusesMissing(d), `${d}: the in-repo build missing and no --publish-bin => one-line refusal naming --publish-bin, nothing written`);
    }
    const stub = join(root, 'stub-publisher');
    writeFileSync(stub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const plain = join(root, 'plain-file');
    writeFileSync(plain, 'not executable\n', { mode: 0o644 });
    const ethWith = (bin, st) => run('tools/chain/eth-ingest-range.mjs', ['--snapshot', join(root, 'no-snapshot'),
      '--state', join(root, st), '--publish-bin', bin]);
    const refusedFor = (r, bin, st) => r.status === 2 && r.stderr.trim().split('\n').length === 1
      && r.stderr.includes(`no publisher at ${bin}`) && r.stderr.includes('--publish-bin') && !existsSync(join(root, st));
    ok(refusedFor(ethWith(join(root, 'nowhere'), 'g1'), join(root, 'nowhere'), 'g1')
       && refusedFor(ethWith(plain, 'g2'), plain, 'g2'),
    'a given --publish-bin that does not exist, or is not executable, is refused the same way');
    const given = ethWith(stub, 'g3');
    const unpub = run('tools/chain/ingest-range.mjs', ['--url', NOWHERE, '--state', join(root, 'u'), '--no-publish']);
    ok(!/no publisher/.test(given.stderr) && /no snapshot/.test(given.stderr)
       && !/no publisher/.test(unpub.stderr) && unpub.status !== 0,
    'CONTROL: a run given an existing executable --publish-bin, and an ingest-range --no-publish run, are not refused for it');
    // MUTANT: each driver with its publishBinRefusal check removed.
    for (const d of DRIVERS) {
      const p = join(root, d);
      const orig = readFileSync(p, 'utf8');
      const cut = orig.split('\n').filter((l) => !/publishBinRefusal\(/.test(l) && !/if \(noPublisher\)/.test(l)).join('\n');
      assert.notEqual(cut, orig, `the mutation has a target in ${d}`);
      writeFileSync(p, cut);
      ok(!refusesMissing(d), `MUTANT: ${d} without its publishBinRefusal check runs past the missing default`);
      writeFileSync(p, orig);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // THE LEDGER'S BINARY DIGESTS (see the header).
  /** Findings: a code-version block that can record '' for a missing binary. */
  const ledgerFindings = (rel, text) => {
    const f = [];
    if (/catch\s*\{\s*return\s*''\s*;?\s*\}/.test(text)) f.push(`${rel}: a digest helper answers '' when it cannot read`);
    for (const b of ['ingestBin', 'publishBin']) {
      if (!text.includes(`...binDigestFields('${b}', `)) f.push(`${rel}: ${b} is not recorded through binDigestFields`);
    }
    return f;
  };
  const LEDGER_DRIVERS = ['tools/chain/ingest-range.mjs', 'tools/chain/eth-ingest-range.mjs'];
  ok(LEDGER_DRIVERS.every((d) => ledgerFindings(d, mjs[d]).length === 0),
    'ingest-range.mjs and eth-ingest-range.mjs record both binaries through binDigestFields, with no digest that swallows a missing file',
    LEDGER_DRIVERS.flatMap((d) => ledgerFindings(d, mjs[d])).join('\n'));
  const bdir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'bin-digest-'));
  try {
    const present = join(bdir, 'present');
    writeFileSync(present, 'bytes');
    const gone = binDigestFields('publishBin', join(bdir, 'absent'));
    const there = binDigestFields('publishBin', present);
    ok(gone.publishBinDigest === null && gone.publishBinMissing === true
       && /^[0-9a-f]{16}$/.test(there.publishBinDigest) && !('publishBinMissing' in there),
    "a missing binary is recorded as {publishBinDigest: null, publishBinMissing: true}, never ''; an existing one by its digest");
    // MUTANT: the helper answering '' for a missing file.
    const libText = readFileSync(join(HERE, 'lib', 'publish-bin.mjs'), 'utf8');
    const swallowed = libText.replace("return { [`${name}Digest`]: null, [`${name}Missing`]: true };", "return { [`${name}Digest`]: '' };");
    assert.notEqual(swallowed, libText, 'the mutation has a target in lib/publish-bin.mjs');
    const mutLib = join(HERE, 'lib', `.publish-bin-mutant-${process.pid}.mjs`);
    writeFileSync(mutLib, swallowed);
    try {
      const m = await import(`${mutLib}?m`);
      const g = m.binDigestFields('publishBin', join(bdir, 'absent'));
      ok(!(g.publishBinDigest === null && g.publishBinMissing === true),
        "MUTANT: the helper answering '' for a missing binary fails the ledger arm");
    } finally { rmSync(mutLib, { force: true }); }
    // MUTANT: each ledger driver given back its own swallowing digest.
    for (const d of LEDGER_DRIVERS) {
      const back = mjs[d].replace("...binDigestFields('publishBin', resolveBin(publishBin)),",
        "publishBinDigest: (() => { try { return sha(readFileSync(resolveBin(publishBin))).slice(0, 16); } catch { return ''; } })(),");
      assert.notEqual(back, mjs[d], `the mutation has a target in ${d}`);
      ok(ledgerFindings(d, back).length > 0, `MUTANT: ${d} with a digest that swallows a missing publisher is refused`);
    }
  } finally { rmSync(bdir, { recursive: true, force: true }); }

  // THE LIVE ORIGIN IS WRITTEN TO GITHUB_ENV ONLY AFTER ITS SHAPE CHECK. publish-r2.yml's
  // staging step writes `LIVE_ORIGIN` to $GITHUB_ENV, which the runner reads line by line, so
  // the write must be preceded, immediately, by the exact check, and be the step's only write
  // of that name. The check is then RUN: the lines from the pattern to the write, taken out of
  // the workflow as they stand, run under bash -e with a value the runner would not give.
  console.log('publish-r2.yml writes LIVE_ORIGIN to GITHUB_ENV only after its exact shape check');
  {
    const wf = readFileSync(join(REPO, '.github', 'workflows', 'publish-r2.yml'), 'utf8').split('\n');
    const WRITE = `printf 'LIVE_ORIGIN=%s\\n' "$LIVE_ORIGIN" >> "$GITHUB_ENV"`;
    const CHECK = [
      `live_origin_shape='^/[ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/-]*$'`,
      'if ! [[ "$LIVE_ORIGIN" =~ $live_origin_shape ]]; then',
      'echo "::error::the live origin directory is not a plain absolute path; refusing to write it to GITHUB_ENV."',
      'exit 1',
      'fi',
    ];
    const at = wf.findIndex((l) => l.trim() === WRITE);
    const before = at < CHECK.length ? [] : wf.slice(at - CHECK.length, at).map((l) => l.trim());
    ok(at >= 0 && JSON.stringify(before) === JSON.stringify(CHECK),
       'the LIVE_ORIGIN write is a fixed-name printf, immediately preceded by the exact shape check');
    const writes = wf.filter((l) => /GITHUB_ENV/.test(l) && /LIVE_ORIGIN=/.test(l) && !/^\s*#/.test(l));
    ok(writes.length === 1 && writes[0].trim() === WRITE, 'it is the workflow\'s only write of LIVE_ORIGIN to GITHUB_ENV');
    const block = wf.slice(at - CHECK.length, at + 1).map((l) => l.trim()).join('\n');
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'live-origin-write-'));
    try {
      const run = (value, body = block) => {
        const env = join(dir, `env-${Math.random().toString(36).slice(2)}`);
        writeFileSync(env, '');
        const r = spawnSync('bash', ['-e', '-c', body], { encoding: 'utf8',
          env: { PATH: process.env.PATH, GITHUB_ENV: env, LIVE_ORIGIN: value } });
        return { code: r.status, env: readFileSync(env, 'utf8'), out: `${r.stdout}${r.stderr}` };
      };
      const good = run('/home/runner/work/_temp/live-origin');
      ok(good.code === 0 && good.env === 'LIVE_ORIGIN=/home/runner/work/_temp/live-origin\n',
         'CONTROL: the runner\'s directory is written as given, one line');
      const nl = run('/home/runner/work/_temp/live-origin\nEVIL=1');
      ok(nl.code === 1 && nl.env === '' && !nl.out.includes('EVIL'),
         'a value with a newline is refused, GITHUB_ENV stays empty, and the refusal does not print the value');
      for (const [what, v] of [['a relative path', 'live-origin'], ['a space', '/tmp/a b'], ['a carriage return', '/tmp/a\rEVIL=1'],
        ['a dollar sign', '/tmp/a$b'], ['nothing in it', '']]) {
        const r = run(v);
        ok(r.code === 1 && r.env === '', `a value with ${what} is refused, and GITHUB_ENV stays empty`);
      }
      const mutant = block.replace(CHECK[1], 'if false; then');
      const m = run('/tmp/x\nEVIL=1', mutant);
      ok(mutant !== block && m.code === 0 && m.env.split('\n').includes('EVIL=1'),
         'MUTATION live-origin-shape-unchecked: without the check a newline sets another variable, which the arm refuses');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  console.log(`\nassertion count: ${n}`);
  // THE CHAIN INPUT, IN ITS ONE SHAPE. publish-r2.yml's Publish step takes the `chain` dispatch
  // input through env: only, checks it against a chain name's shape before it reaches a path,
  // a flag or a message, and never prints it in a workflow command. The step's flag assembly is
  // taken out of the workflow as it stands (`check-publish-flags.mjs`) and RUN, with the
  // publisher stubbed to record its argv, for each value the runner could be given.
  console.log('publish-r2.yml takes the chain input only as a chain name, and never prints it');
  {
    const text = files['.github/workflows/publish-r2.yml'];
    const frag = flagFragment(publishStepBody(text).body ?? '');
    const env = publishStepInputEnv(text);
    ok(!frag.error && env.CHAIN_INPUT === 'chain' && !/\$\{\{/.test(frag.fragment),
      'the chain input reaches the step only through env: (CHAIN_INPUT), and the flag assembly holds no expression');
    const base = { bucket: 'blocktracer-test', 'allow-foreign-chains': 'false', 'render-over-live': 'false',
      refresh: 'false', 'dry-run': 'true', 'break-stale-leases': 'false' };
    const runChain = (chain, fragment = frag.fragment) => {
      const r = render(fragment, { ...base, chain }, env);
      return r.error ? { status: -1, out: r.error, argv: '' } : runFragment(r.rendered, { chainsInTree: ['demo', 'aztec-testnet'] });
    };
    for (const c of ['demo', 'aztec-testnet']) {
      const r = runChain(c);
      ok(r.status === 0 && r.argv.includes(`--chain ${c}`), `CONTROL: the chain ${c} is published, named once in the argv`);
    }
    const INJECTED = '::error::injected';
    for (const [what, v] of [['..', '..'], ['.', '.'], ['a leading dash', '-x'], ['a newline', `demo\n${INJECTED}`],
      ['upper case', 'Demo'], ['a space', 'de mo']]) {
      const r = runChain(v);
      ok(r.status === 1 && r.argv === '' && /the chain input is not a chain name/.test(r.out) && !r.out.includes(INJECTED)
         && !r.out.includes(`'${v}'`),
        `a chain input of ${what} is refused before it reaches a path or the publisher, and the refusal does not print it`);
    }
    const absent = runChain('nosuch');
    ok(absent.status === 1 && absent.argv === '' && /names no chain in this tree/.test(absent.out) && !absent.out.includes('nosuch'),
      'a well-shaped chain the tree does not carry is refused without printing it');
    const CHECK = 'if ! [[ "$CHAIN_INPUT" =~ $chain_shape ]]; then';
    assert.equal(frag.fragment.split(CHECK).length, 2, 'mutation chain-shape-unchecked: its site is not exactly once');
    const m = runChain('..', frag.fragment.replace(CHECK, 'if false; then'));
    ok(m.status === 0 && /--chain \.\./.test(m.argv),
      'MUTATION chain-shape-unchecked: without the check `..` passes the tree test and reaches the publisher, which the arm refuses');
  }

  assert.equal(n, 3 + 2 + 1 + Object.keys(FORBIDDEN).length + 2 + DRIVERS.length + 3 + DRIVERS.length * 2 + 2 + 3 + LEDGER_DRIVERS.length
    + 2 + 2 + 5 + 1
    + 2 + 1 + 2 + 6 + 1 + 1);
  console.log('PASS');
}
