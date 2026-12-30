#!/usr/bin/env node
// refusal-selftest.mjs — proof that the closed set in `lib/refusal.mjs` bites.
//
//   node tools/chain/refusal-selftest.mjs
//
// Chain-Ingestion ING-3's four named verifications, run offline. The four test names below
// are the spec's, verbatim, so a reader of the milestone can grep for them here.
//
// ── WHY OFFLINE, AND WHY THAT IS THE POINT RATHER THAN A COMPROMISE ────────────────────
//
// This milestone exists because of a ZERO. A 400-block mainnet backfill exited 0 reporting
// "0 divergent, 0 refused", and a sample of sixty-one mainnet transactions were all at index
// 0 — so the refusal path has never fired in a real run. Every universal claim about it is
// therefore vacuously true (Verification-Harness-Traps §4), and a suite that only exercised
// the pipeline against a live chain would report green while never once executing the branch
// it was written to check. A refusal branch that only appears when it first fires appears for
// the first time in production.
//
// So every reason in the closed set is reached HERE, on every run, from recorded inputs, and
// the count of them is asserted rather than their non-emptiness (§4b: an "at least one"
// control was satisfied by one member of three).
//
// Each test carries a CONTROL arm and, where there is something to mutate, a MUTATION arm
// that is checked to REDDEN (§4a: a negative assertion with no positive twin running through
// the same code path has nothing to fail).

import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REFUSAL_REASONS, REFUSAL_REASON_IDS, REFUSAL_REASONS_PATH,
  UnknownRefusalCondition, UnexplainedAbsence,
  classifyRefusal, reasonForRuntimeClass, refusalCounts, auditRefusals,
  assertRefusalsAreClosed, assertAbsentIsNotARefusal, isRefusalReason, refusalDurability,
  refuseNotFirstInBlock, refuseBodyUnavailable, refuseBodySourceUnreachable,
  refuseBodyNotSoughtFromStore, storeWasAskedAndSaidNoBody,
  STORE_ANSWERS_MEANING_NO_BODY, BodyUnavailableWithoutStoreEvidence,
  memberForLegacyUntracedRow, reasonForRuntimeClassWithEvidence, refuseSettledNotFoundStoreNotAsked,
  chainPublishedNoPublicExecution, looksLikePrivateOnlyCrash, withholdNoTerms,
  OUTCOMES, TRACED_OUTCOMES, UNTRACED_OUTCOMES, CHAIN_ABSENT_OUTCOMES,
} from './lib/refusal.mjs';
import { decideOutcome } from './lib/replay.mjs';
import { scanVerdict } from './scan-tx-index.mjs';
import { traceOnItsWay } from './site-publish.mjs';
import { countsDisagreements, recountSnapshot } from './lib/recount.mjs';
import { SNAPSHOT_FORMAT, READABLE_SNAPSHOT_FORMATS, requiresRefusalReason,
         isReadableSnapshotFormat, requiresStatedFacts, assertStatedFacts }
  from './lib/snapshot-format.mjs';
import { useMetaDatV7Stub } from './lib/meta-dat-v7-stub.mjs';
// The replaying tools this runs as children refuse to start without a meta.dat 7 converter.
useMetaDatV7Stub();

let asserted = 0;
let failed = 0;
let current = '';
const test = (name) => { current = name; console.error(`\n── ${name} ──`); };
const ck = (label, cond) => {
  asserted++;
  if (!cond) { failed++; console.error(`  FAIL  ${label}`); }
  else console.error(`  ok    ${label}`);
};
/** A mutation arm is only evidence if it REDDENS. */
const bite = (label, cond) => {
  asserted++;
  if (!cond) { failed++; console.error(`  FAIL  MUTATION DID NOT BITE  ${label}`); }
  else console.error(`  bite  ${label}`);
};
const expectCount = (expected) => {
  if (asserted !== expected) {
    failed++;
    console.error(`\nASSERTION COUNT IS ${asserted}, EXPECTED ${expected} — a case was `
      + `added, removed or silently skipped.`);
  } else {
    console.error(`\nassertion count: ${asserted} (as declared)`);
  }
};
/** Run `fn` and return the error it threw, or `null`. Never rethrows: a test asserts about
 *  the throw, and a suite that died on the first one could not check the rest. */
const threw = (fn) => { try { fn(); return null; } catch (e) { return e; } };

/** Suite-shaped files under `tools/**`. A name containing `selftest` is the
 *  population the issue audited. Only source files of suites count: a report
 *  whose name happens to contain `selftest` is not a suite, and neither is a
 *  file git ignores. `node_modules` is skipped so a dependency's own tests
 *  cannot enter the set. */
const SUITE_NAME = /selftest/;
const SUITE_SOURCE = /\.(?:mjs|cjs|js|sh|bash|py)$/i;
const SKIP_DIR = new Set(['node_modules', '.git']);

function gitIgnoredPaths(repoRoot, relPaths) {
  if (relPaths.length === 0) return new Set();
  const r = spawnSync('git', ['-C', repoRoot, 'check-ignore', '--stdin'], {
    encoding: 'utf8',
    input: `${relPaths.join('\n')}\n`,
  });
  // 0 = some ignored, 1 = none ignored, 128 = not a git repo / git error.
  if (r.status !== 0 && r.status !== 1) return new Set();
  return new Set((r.stdout ?? '').split('\n').map((s) => s.trim()).filter(Boolean));
}

function listToolsSuites(repoRoot) {
  const toolsRoot = join(repoRoot, 'tools');
  const candidates = [];
  const walk = (abs, rel) => {
    for (const ent of readdirSync(abs, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        if (SKIP_DIR.has(ent.name)) continue;
        walk(join(abs, ent.name), `${rel}/${ent.name}`);
      } else if (SUITE_NAME.test(ent.name) && SUITE_SOURCE.test(ent.name)) {
        candidates.push(`${rel}/${ent.name}`);
      }
    }
  };
  walk(toolsRoot, 'tools');
  const ignored = gitIgnoredPaths(repoRoot, candidates);
  return candidates.filter((p) => !ignored.has(p)).sort();
}

/** Strip shell comments from a `run:` script. YAML comments never reach here:
 *  they are not part of the parsed `run:` value. */
function stripShellComments(script) {
  return script.split('\n').map((line) => {
    let out = '';
    let quote = null;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) {
        out += c;
        if (c === quote && line[i - 1] !== '\\') quote = null;
        continue;
      }
      if (c === '"' || c === "'") { quote = c; out += c; continue; }
      if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
      out += c;
    }
    return out;
  }).join('\n');
}

const EXTRACT_WORKFLOW_RUNS_PY = [
  'import json, sys, yaml',
  'docs = json.load(sys.stdin)',
  'out = []',
  'for text in docs:',
  '    doc = yaml.safe_load(text)',
  '    runs = []',
  '    jobs = doc.get("jobs") if isinstance(doc, dict) else None',
  '    if isinstance(jobs, dict):',
  '        for job in jobs.values():',
  '            steps = job.get("steps") if isinstance(job, dict) else None',
  '            if isinstance(steps, list):',
  '                for step in steps:',
  '                    if isinstance(step, dict) and isinstance(step.get("run"), str):',
  '                        runs.append(step["run"])',
  '    out.append(runs)',
  'json.dump(out, sys.stdout)',
].join('\n');

/** Parse workflow YAML documents using the repository's PyYAML dependency and
 *  return every step `run:` script (with shell comments stripped). `with.path`,
 *  `env:`, artifact `name`, and YAML comments are never part of `run:`. */
function workflowRunScriptsBatch(yamlTexts) {
  if (yamlTexts.length === 0) return [];
  const r = spawnSync('python3', ['-c', EXTRACT_WORKFLOW_RUNS_PY], {
    input: JSON.stringify(yamlTexts),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(
      `failed to parse workflow YAML with python3/pyyaml (status ${r.status}): ${(r.stderr || '').trim()}`,
    );
  }
  const perDoc = JSON.parse(r.stdout);
  return perDoc.map((runs) => runs.map((script) => stripShellComments(script)));
}

/** Recipe bodies from a Justfile, keyed by recipe name. Comments are dropped. */
function justRecipesOf(text) {
  const recipes = new Map();
  let current = null;
  let body = [];
  const flush = () => {
    if (current) recipes.set(current, stripShellComments(body.join('\n')));
    current = null;
    body = [];
  };
  for (const line of text.split('\n')) {
    if (/^[A-Za-z0-9_-]/.test(line) && line.includes(':') && !line.startsWith('#')) {
      flush();
      current = line.slice(0, line.indexOf(':')).trim().split(/\s+/)[0];
      continue;
    }
    if (current && (/^[ \t]/.test(line) || line.trim() === '')) {
      if (!/^[ \t]*#/.test(line)) body.push(line);
    } else if (current && line.trim() !== '' && !/^[ \t]/.test(line) && !line.startsWith('#')) {
      flush();
    }
  }
  flush();
  return recipes;
}

function recipesCalledBy(runText, recipeMaps) {
  const called = [];
  const re = /\bjust\b(?:\s+--justfile\s+\S+)?\s+([A-Za-z0-9_-]+)/g;
  let m;
  while ((m = re.exec(runText))) {
    for (const recipes of recipeMaps) {
      if (recipes.has(m[1])) called.push(recipes.get(m[1]));
    }
  }
  return called;
}

/** Command texts that actually run something: Justfile recipe bodies, workflow
 *  `run:` scripts without comments, and the recipes those scripts call.
 *  Recipe maps stay per Justfile: the root and `client/` files share names
 *  (`prepare-recordings`, `test`) whose bodies are not the same. */
function commandLinesOf({ justfiles, workflows }) {
  const recipeMaps = justfiles.map((text) => justRecipesOf(text));
  const lines = recipeMaps.flatMap((recipes) => [...recipes.values()]);
  for (const runs of workflowRunScriptsBatch(workflows)) {
    for (const run of runs) {
      lines.push(run);
      lines.push(...recipesCalledBy(run, recipeMaps));
    }
  }
  return lines;
}

/** Tokenize a shell script into simple commands (lists of words), handling
 *  quotes, escapes, backslash-newline continuations, and command separators. */
function splitShellCommands(script) {
  const commands = [];
  let tokens = [];
  let tok = '';
  let inTok = false;
  let quote = null;
  const pushTok = () => {
    if (inTok) { tokens.push(tok); tok = ''; inTok = false; }
  };
  const pushCmd = () => {
    pushTok();
    if (tokens.length > 0) { commands.push(tokens); tokens = []; }
  };
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else tok += c;
      inTok = true;
      continue;
    }
    if (quote === '"') {
      if (c === '\\' && i + 1 < script.length) {
        const next = script[i + 1];
        if (next === '\n') { i++; continue; }
        if (next === '\r' && script[i + 2] === '\n') { i += 2; continue; }
        tok += next;
        inTok = true;
        i++;
        continue;
      }
      if (c === '"') quote = null;
      else tok += c;
      inTok = true;
      continue;
    }
    if (c === '\\' && i + 1 < script.length) {
      const next = script[i + 1];
      if (next === '\n') { i++; continue; }
      if (next === '\r' && script[i + 2] === '\n') { i += 2; continue; }
      tok += next;
      inTok = true;
      i++;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; inTok = true; continue; }
    if (c === '#' && !inTok) {
      while (i < script.length && script[i] !== '\n') i++;
      pushCmd();
      continue;
    }
    if (c === '\n' || c === '\r' || c === ';' || c === '(' || c === ')') {
      pushCmd();
      continue;
    }
    if (c === '&' || c === '|') {
      if (script[i + 1] === c) i++;
      pushCmd();
      continue;
    }
    if (/\s/.test(c)) { pushTok(); continue; }
    tok += c;
    inTok = true;
  }
  pushCmd();
  return commands;
}

const NODE_NON_EXEC_FLAGS = new Set([
  '-c', '--check', '-e', '--eval', '-p', '--print',
  '-i', '--interactive', '-v', '--version', '-h', '--help',
]);
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-C', '--conditions', '--env-file', '--env-file-if-exists',
  '--inspect-port', '--max-old-space-size', '--title', '--redirect-warnings',
  '--test-name-pattern', '--input-type', '--diagnostic-dir',
  '--heapsnapshot-signal', '--report-directory', '--report-filename',
  '--icu-data-dir', '--openssl-config', '--cpu-prof-dir', '--cpu-prof-name',
  '--heap-prof-dir', '--heap-prof-name', '--trace-event-categories',
  '--trace-event-file-pattern',
]);

/** Strip env assignments and command wrappers (`env`, `nix run ... --`,
 *  `nix develop ... --command`, `vd0-capture-env`, `{{rq}}`, etc.). */
function unwrapCommand(rawTokens) {
  const tokens = rawTokens.slice();
  if (tokens.length > 0 && /^[@-]+/.test(tokens[0]) && tokens[0].length > 1 && !tokens[0].startsWith('--')) {
    tokens[0] = tokens[0].replace(/^[@-]+/, '');
  }
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || /^\{\{[^}]+\}\}$/.test(t)) {
      idx++;
      continue;
    }
    const base = t.split('/').pop();
    if (base === 'env') {
      idx++;
      while (idx < tokens.length) {
        const arg = tokens[idx];
        if (arg === '--') { idx++; break; }
        if (arg === '-u' || arg === '-C' || arg === '--unset' || arg === '--chdir') { idx += 2; continue; }
        if (arg.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) { idx++; continue; }
        break;
      }
      continue;
    }
    if (base === 'exec' || base === 'command' || base === 'nohup' || base === 'time' || base === 'vd0-capture-env') {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (base === 'exec' && tokens[idx] === '-a') { idx += 2; continue; }
        if (tokens[idx] === '--') { idx++; break; }
        idx++;
      }
      continue;
    }
    if (base === 'nice') {
      idx++;
      if (idx < tokens.length && tokens[idx] === '-n') idx += 2;
      continue;
    }
    if (base === 'timeout') {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (tokens[idx] === '-k' || tokens[idx] === '-s') { idx += 2; continue; }
        if (tokens[idx] === '--') { idx++; break; }
        idx++;
      }
      if (idx < tokens.length) idx++; // duration
      continue;
    }
    if (base === 'nix' && idx + 1 < tokens.length) {
      const sub = tokens[idx + 1];
      if (sub === 'run') {
        const sep = tokens.indexOf('--', idx + 2);
        if (sep >= 0) { idx = sep + 1; continue; }
      } else if (sub === 'develop' || sub === 'shell') {
        let j = idx + 2;
        while (j < tokens.length && tokens[j] !== '--command' && tokens[j] !== '-c') j++;
        if (j < tokens.length) { idx = j + 1; continue; }
      }
    }
    break;
  }
  return tokens.slice(idx);
}

function normalizeScriptPath(token) {
  return token.replace(/^\.\//, '');
}

/** Return `{ kind, script, args }` for a simple command that actually executes
 *  a script (`node <script>`, `bash <script>`, `python3 <script>`, or direct
 *  `<script>`), or `null` for syntax checks / evals / non-script commands. */
function invokedScript(rawTokens) {
  const tokens = unwrapCommand(rawTokens);
  if (tokens.length === 0) return null;
  const prog = tokens[0];
  const base = prog.split('/').pop();
  const rest = tokens.slice(1);

  if (base === 'node' || base === 'nodejs') {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--') {
        return i + 1 < rest.length
          ? { kind: 'node', script: normalizeScriptPath(rest[i + 1]), args: rest.slice(i + 2) }
          : null;
      }
      if (NODE_NON_EXEC_FLAGS.has(arg) || arg.startsWith('--eval=') || arg.startsWith('--print=')) {
        return null;
      }
      if (NODE_VALUE_FLAGS.has(arg)) { i++; continue; }
      if (arg.startsWith('-')) continue;
      return { kind: 'node', script: normalizeScriptPath(arg), args: rest.slice(i + 1) };
    }
    return null;
  }

  if (base === 'bash' || base === 'sh') {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--') {
        return i + 1 < rest.length
          ? { kind: 'sh', script: normalizeScriptPath(rest[i + 1]), args: rest.slice(i + 2) }
          : null;
      }
      if (arg === '--version' || arg === '--help') return null;
      if (arg === '-o' || arg === '+o') { i++; continue; }
      if (/^-[^-]/.test(arg)) {
        if (/[cn]/.test(arg.slice(1))) return null;
        continue;
      }
      if (arg.startsWith('--') || arg.startsWith('+')) continue;
      return { kind: 'sh', script: normalizeScriptPath(arg), args: rest.slice(i + 1) };
    }
    return null;
  }

  if (base === 'python3' || base === 'python') {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--') {
        return i + 1 < rest.length
          ? { kind: 'python', script: normalizeScriptPath(rest[i + 1]), args: rest.slice(i + 2) }
          : null;
      }
      if (arg === '--version' || arg === '--help') return null;
      if (arg === '-W' || arg === '-X' || arg === '--check-hash-based-pycs') { i++; continue; }
      if (/^-[^-]/.test(arg)) {
        if (/[cmVh]/.test(arg.slice(1))) return null;
        continue;
      }
      if (arg.startsWith('--')) continue;
      return { kind: 'python', script: normalizeScriptPath(arg), args: rest.slice(i + 1) };
    }
    return null;
  }

  return { kind: 'direct', script: normalizeScriptPath(prog), args: rest };
}

function interpreterMatchesExtension(kind, scriptPath) {
  if (kind === 'direct') return true;
  if (/\.(?:mjs|cjs|js)$/i.test(scriptPath)) return kind === 'node';
  if (/\.(?:sh|bash)$/i.test(scriptPath)) return kind === 'sh';
  if (/\.py$/i.test(scriptPath)) return kind === 'python';
  return false;
}

/** A suite whose runner does not spell the suite's own path. The directory
 *  sweep finds the file; the recipe and `ci.yml` invoke the tool. */
const SUITE_RUN_ALIASES = Object.freeze({
  'tools/chain/rerecord-snapshot-selftest.mjs': [
    'tools/chain/rerecord-snapshot.mjs --selftest',
  ],
});

function suiteIsRun(path, commandLines, aliases = SUITE_RUN_ALIASES) {
  const targets = [
    { script: normalizeScriptPath(path), requiredArgs: [] },
    ...(aliases[path] ?? []).map((alias) => {
      const parts = alias.trim().split(/\s+/);
      return { script: normalizeScriptPath(parts[0]), requiredArgs: parts.slice(1) };
    }),
  ];
  for (const block of commandLines) {
    for (const tokens of splitShellCommands(block)) {
      const inv = invokedScript(tokens);
      if (!inv) continue;
      for (const target of targets) {
        if (
          inv.script === target.script
          && interpreterMatchesExtension(inv.kind, target.script)
          && target.requiredArgs.every((req) => inv.args.includes(req))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Classify every suite under `tools/**` against command lines and the
 *  exception list. Used by the live check and by the mutation arms that
 *  prove it bites. */
function classifyToolsSuites({ suites, commandLines, exceptions }) {
  const excepted = new Map(exceptions.map(([path, reason]) => [path, reason]));
  const unnamed = [];
  const both = [];
  for (const path of suites) {
    const run = suiteIsRun(path, commandLines);
    const ex = excepted.has(path);
    if (run && ex) both.push(path);
    else if (!run && !ex) unnamed.push(path);
  }
  const stale = exceptions.filter(([path]) => !suites.includes(path)).map(([path]) => path);
  const unreasoned = exceptions
    .filter(([, reason]) => typeof reason !== 'string' || reason.trim() === '')
    .map(([path]) => path);
  return { unnamed, both, stale, unreasoned };
}

/** EVERY snapshot this repository commits, repo-relative.
 *
 *  WRITTEN DOWN RATHER THAN GLOBBED, and the reason is that a glob is what missed them. The
 *  committed-captures block below reads `client/fixtures/chain/` and finds three; the other
 *  three live under `client/fixtures/noir-frames/`, `fixtures/chain-artifacts/` and
 *  `tests/fixtures/chain-snapshots/`, and a sweep aimed at one directory cannot report on a
 *  file in another. The `existsSync` arm on this list is what makes the list fail LOUDLY
 *  when a file moves, rather than quietly shrinking the population — which is the failure
 *  mode a glob has and a list does not.
 *
 *  AND IT IS NOT ONE POPULATION, WHICH IS THE CORRECTION OF 2026-09-17. Until the
 *  conformance kit shipped, every snapshot this repository committed was one this
 *  repository's own producers had WRITTEN, so "every committed snapshot" and "every capture
 *  we took" were the same set and no rule below had to say which one it meant.
 *  `conformance-kit/template/` broke that: its trees are hand-authored demonstrations of
 *  §5, written to be exactly what a third-party recorder may write, and one rule below —
 *  the `counts.captureSessions` sweep — is about a PRODUCER-INTERNAL member that §5 does not
 *  name and no reader consumes. Requiring it of the templates would have made §5 an
 *  incomplete statement of the contract, which is the failure the member census exists to
 *  remove. So
 *  the two sets are separate and each rule says which one it ranges over. */
const KIT_TEMPLATE_SNAPSHOTS = Object.freeze([
  'conformance-kit/template/complete/snapshot.json',
  'conformance-kit/template/minimal/snapshot.json',
  'conformance-kit/template/version-ordered/snapshot.json',
]);

/** the snapshots a producer IN THIS REPOSITORY wrote — the captures */
const OWN_CAPTURE_SNAPSHOTS = Object.freeze([
  'client/fixtures/chain/aztec/snapshot.json',
  'client/fixtures/chain/aztec-testnet/snapshot.json',
  'client/fixtures/chain/aztec-testnet-frames/snapshot.json',
  'client/fixtures/noir-frames/snapshot.json',
  'fixtures/chain-artifacts/aztec-testnet/snapshot.json',
  'tests/fixtures/chain-snapshots/aztec-mainnet-live/snapshot.json',
]);

/** The one tree whose recording a CURRENT reader can open.
 *
 *  Not a capture and not a template. Every other container in this repository declares
 *  `meta.dat` schema version 3, which every current reader refuses by name, so the checks that
 *  compare a container's own measurements against the row's claim about it had no subject at
 *  all. This tree is that subject — a vendored v4 container in a conformant snapshot around it.
 *  `fixtures/chain-health/readable-container/MAKING.md` states what it is, what it is NOT, and
 *  every command that produced it. */
const READABLE_CONTAINER_SNAPSHOTS = Object.freeze([
  'fixtures/chain-health/readable-container/snapshot.json',
]);

const ALL_COMMITTED_SNAPSHOTS = Object.freeze([
  ...OWN_CAPTURE_SNAPSHOTS, ...KIT_TEMPLATE_SNAPSHOTS, ...READABLE_CONTAINER_SNAPSHOTS,
]);

/** The three of those the migration tool must not promote. See the hold-out test below. */
const HELD_OUT_PATHS = Object.freeze([
  'client/fixtures/noir-frames/snapshot.json',
  'fixtures/chain-artifacts/aztec-testnet/snapshot.json',
  'tests/fixtures/chain-snapshots/aztec-mainnet-live/snapshot.json',
]);

// ── recorded driver output, shaped as `replay_settled_transaction.mjs --json` prints it ──
//
// A refusal reaches `decideOutcome` as an EMPTY stdout and a Node uncaught-throw on stderr,
// which is what the driver produces when the runtime declines. The stderr below is the real
// shape — the `(node:…) ExperimentalWarning` preamble included, because that preamble is
// what once made `refusalDetail` structurally incapable of its job.
const nodeThrow = (className, message) =>
  `(node:42017) ExperimentalWarning: WASI is an experimental feature and might change at any time\n`
  + `(Use \`node --trace-warnings ...\` to show where the warning was created)\n`
  + `replay: 0xabc via https://aztec.drpc.org\n`
  + `file:///runtime/replay/src/settled_transaction.ts:180\n`
  + `    throw new ${className}(\n`
  + `    ^\n\n`
  + `${className}: ${message}\n`
  + `    at file:///runtime/replay/src/settled_transaction.ts:180:11\n`
  + `\nNode.js v24.19.0\n`;

const reproducedReport = {
  l2BlockNumber: 63675, txIndexInBlock: 0, preStateReadAt: 63674,
  contractReferenceBlock: 63674, rounds: 3, seedSize: 4096, instructionsExecuted: 128_311,
  published: { revertCode: 0 }, replayed: { revertCode: 0 },
  verdict: { reproduced: true, matched: 13, mismatched: 0 },
  mismatches: [], recording: { steps: 41_233, declaredRung: 3, stepsPositioned: 0 },
  roots: { noteHash: '0xaa' }, rootsAnyAgree: false, skipped: [],
};

/** One untraced row of each reachable reason, built through the REAL producers rather than
 *  written out by hand. A fixture that spelled the rows itself would pass while every
 *  producer in the tree wrote something else. */
function untracedRowOfEveryReason() {
  const rows = [];
  // 1. not-first-in-block — through the producer three tools now share.
  rows.push({ txHash: '0x01', blockNumber: 100, txIndexInBlock: 2,
              ...refuseNotFirstInBlock({ blockNumber: 100, txIndexInBlock: 2, where: 'selftest' }) });
  // 2. body-unavailable — likewise, AND WITH THE STORE'S ANSWER, because it cannot be
  //    reached without one any more. The member asserts two clauses and the producer now
  //    demands the evidence for the second; a row here built without `storeOutcome` would
  //    throw, which is the point.
  rows.push({ txHash: '0x02', blockNumber: 101, txIndexInBlock: 0, storeOutcome: 'absent',
              ...refuseBodyUnavailable({ blockNumber: 101, observedAs: 'it was below the window',
                                         storeOutcome: 'absent', where: 'selftest' }) });
  // 3-5. the three that arrive as a runtime throw, through `decideOutcome`.
  for (const [hash, cls] of [
    ['0x03', 'MissingContractArtifact'],
    ['0x04', 'SettlingBlockUnavailable'],
    ['0x05', 'AvmToolchainRegression'],
  ]) {
    rows.push({ txHash: hash, blockNumber: 102, txIndexInBlock: 0,
                ...decideOutcome({ code: 1, out: '', err: nodeThrow(cls, 'declined') },
                                 'ct/x.ct', false, 0) });
  }
  // 6. no-container-written — a report that claims success over nothing.
  rows.push({ txHash: '0x06', blockNumber: 103, txIndexInBlock: 0,
              ...decideOutcome({ code: 0, out: JSON.stringify(reproducedReport), err: '' },
                               'ct/y.ct', false, 0) });
  // 7. not-attempted — the run's own budget.
  rows.push({ txHash: '0x07', blockNumber: 104, txIndexInBlock: 0, outcome: 'not-attempted',
              ...classifyRefusal({ condition: 'beyond-this-run-budget', where: 'selftest',
                                   narrative: 'This transaction was replayable when it was '
                                     + 'seen and this run reached its own --max of 1 before '
                                     + 'taking it. The run declined it, not the chain.' }) });
  // 8. body-source-unreachable — the BODY SOURCE could not be asked. Reached through the
  //    shared producer, like the two above it, because a row this file spelled itself would
  //    pass while `ingest-range.mjs` wrote something else.
  //
  //    IT IS ITS OWN MEMBER AND NOT `body-unavailable`, which is the whole reason it exists:
  //    `ingest-range.mjs replayRange` routed `absent`, `mismatched`, `truncated` AND
  //    `unavailable` into `refuseBodyUnavailable`, whose member is durability PERMANENT — so
  //    one store 5xx published "this transaction can never be re-executed" about a body the
  //    store holds. And it is not `not-attempted` either: every `not-attempted` narrative in
  //    this tree asserts the body IS obtainable, which is precisely the claim a run that
  //    could not reach the store has failed to establish.
  rows.push({ txHash: '0x08', blockNumber: 105, txIndexInBlock: 0,
              ...refuseBodySourceUnreachable({
                blockNumber: 105, storeOutcome: 'unavailable',
                storeReason: 'The file store answered HTTP 503 for this key, which is '
                  + 'neither a body nor a denial that it holds one.',
                where: 'selftest' }) });
  // 9. instruction-unimplemented — the recorder, not the acquisition. Every member above is
  //    about something that had to be FETCHED; this one is about a capability the recorder
  //    does not have, which is why `runtime-refused` was the wrong home for it: that member
  //    asserts the runtime declined by name, and a recorder that never started the execution
  //    has established nothing of the kind.
  rows.push({ txHash: '0x09', blockNumber: 106, txIndexInBlock: 0, outcome: 'refused',
              ...classifyRefusal({ condition: 'recorder-does-not-implement-instruction',
                                   where: 'selftest',
                                   narrative: 'This execution reached an instruction this '
                                     + 'recorder does not implement, so no trace was '
                                     + 'written for it. The chain published the execution '
                                     + 'and the body was served; what is missing is on '
                                     + 'our side.' }) });
  // 10. runtime-crashed — THE DRIVER DIED WITHOUT DECLINING, and it is reached through
  //     `decideOutcome` rather than spelled here, because the whole point of the member is
  //     that the EXIT STATUS names it: a row this file wrote by hand would pass while
  //     `decideOutcome` kept publishing `runtime-refused` with `refusal: "unknown"`, which
  //     is exactly what it did for 7 of 13 live transactions on 2026-11-26 before rule 2a
  //     existed.
  //
  //     NOT `runtime-refused`, for that member's own stated reason. It asserts the runtime
  //     DECLINED BY NAME — two clauses — and a process killed by a signal established the
  //     first and not the second.
  rows.push({ txHash: '0x0a', blockNumber: 107, txIndexInBlock: 0,
              ...decideOutcome({ code: null, signal: 'SIGSEGV', out: '',
                                 err: 'Simulating... (mem: N/A)\n' },
                               'ct/j.ct', false, 0) });
  // 11. l1-to-l2-message-unseedable — THE TRANSACTION CONSUMED AN L1->L2 MESSAGE the
  //     runtime cannot seed, and the runtime said so by name. Reached through
  //     `decideOutcome` for the reason row 10 is: the member exists because of the runtime's
  //     class, and a hand-written row would pass while the class still published as
  //     `runtime-refused`. Before aztec-avm-runtime #26 these 43 aztec-testnet transactions
  //     were not refused at all; they were published as divergent traces.
  rows.push({ txHash: '0x0b', blockNumber: 108, txIndexInBlock: 0,
              ...decideOutcome({ code: 1, out: '',
                                 err: nodeThrow('L1ToL2MessageReadUnanswerable',
                                   'transaction 0x0b (block 108) read the L1->L2 message tree '
                                   + 'at leaf index 6970 (L1TOL2MSGEXISTS).') },
                               'ct/k.ct', false, 0) });
  // 12. runtime-threw-unnamed — THE RUNTIME THREW A BUILT-IN CLASS. Reached through
  //     `decideOutcome` for row 10's reason: 3,488 deployed rows once published `Error` as a
  //     named refusal, and only the real producer can show that it no longer does.
  rows.push({ txHash: '0x0c', blockNumber: 109, txIndexInBlock: 0,
              ...decideOutcome({ code: 1, out: '', err: nodeThrow('Error', 'boom') },
                               'ct/l.ct', false, 0) });
  // 13. withheld-no-terms — THE BODY CAME ONLY FROM THE NO-TERMS STORE. Reached through
  //     `withholdNoTerms`, the function `site-publish.mjs delta` applies to every row whose
  //     `bodySource` is not `node`, over a row that WAS traced from the store's body.
  rows.push(withholdNoTerms({ txHash: '0x0d', blockNumber: 110, txIndexInBlock: 0,
                              revertCode: 0, transactionFee: '0x1', bodySource: 'store',
                              outcome: 'replayed', refusalReason: undefined }));
  // 14. runtime-budget-exceeded — THE REPLAY RAN OUT OF TIME. Reached through
  //     `decideOutcome` with the runtime's own throw (aztec-avm-runtime
  //     `ReplayBudgetExceeded`), for row 10's reason: a hand-written row would pass while the
  //     class still published as `runtime-refused`. replay-selftest case 15 drives the other
  //     path to it, a driver `run` stopped at budget + grace.
  rows.push({ txHash: '0x0e', blockNumber: 111, txIndexInBlock: 0,
              ...decideOutcome({ code: 1, out: '',
                                 err: nodeThrow('ReplayBudgetExceeded',
                                   '0x0e was not replayed within the time budget: 1201 s '
                                   + 'elapsed of 1200 s after 21 hydration round(s), noticed '
                                   + 'before round 22.') },
                               'ct/m.ct', false, 0) });
  // 15. trace-pending — THE TRACE IS RECORDED AND ITS FILE HAS NOT ARRIVED. Reached through
  //     `traceOnItsWay`, the function `site-publish.mjs delta` applies, over a traced row.
  rows.push(traceOnItsWay({ txHash: '0x0f', blockNumber: 112, txIndexInBlock: 0, revertCode: 0,
                            outcome: 'replayed', container: 'ct/n.ct', containerBytes: 4 }));
  return rows;
}

/** A range in which everything traced. The CONTROL for test 1. */
const tracedRows = () => [
  { txHash: '0xf1', blockNumber: 200, txIndexInBlock: 0,
    ...decideOutcome({ code: 0, out: JSON.stringify(reproducedReport), err: '' }, 'ct/a.ct', true, 4096) },
  { txHash: '0xf2', blockNumber: 201, txIndexInBlock: 0,
    ...decideOutcome({ code: 1, out: JSON.stringify({ ...reproducedReport,
        verdict: { reproduced: false, matched: 11, mismatched: 2 },
        mismatches: [{ kind: 'transactionFee' }] }), err: '' }, 'ct/b.ct', true, 4096) },
];

// ═══════════════════════════════════════════════════════════════════════════════════════
// 1. test_every_untraced_transaction_carries_a_reason
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// "Over a range containing at least one refusal of each reachable reason, no transaction is
//  left with an untraced status and no reason. Control: a range in which every transaction
//  traces produces no reasons at all."

test('test_every_untraced_transaction_carries_a_reason');
{
  const rows = untracedRowOfEveryReason();
  const audit = auditRefusals(rows);

  ck('every reachable reason is reached by a real producer, and the SIZE is asserted — '
     + `${REFUSAL_REASON_IDS.length} members, ${rows.length} rows`,
     rows.length === REFUSAL_REASON_IDS.length);
  const reached = new Set(rows.map((r) => r.refusalReason));
  for (const id of REFUSAL_REASON_IDS) {
    ck(`reason ${id} is reached`, reached.has(id));
  }
  ck('no transaction is untraced-without-reason', audit.problems.length === 0);
  ck(`and all ${rows.length} are counted as untraced`, audit.untraced === rows.length);
  ck('…and none as traced', audit.traced === 0);

  const counts = refusalCounts(rows);
  ck('the per-reason counts total the untraced rows', counts.total === rows.length);
  ck('nothing is unclassified', counts.unclassified === 0);
  ck('every member has a key in the published counts, zero-filled or not',
     REFUSAL_REASON_IDS.every((id) => Object.prototype.hasOwnProperty.call(counts.byReason, id)));
  ck('every reason states WHY in a sentence, not just an id',
     rows.every((r) => typeof r.reason === 'string' && r.reason.length > 40));
  ck('every reason has a durability the page can grade its claim against — LOOKED UP from '
     + 'the member, never stored on the row, so it cannot disagree with the table it came from',
     rows.every((r) => ['permanent', 'repairable'].includes(refusalDurability(r.refusalReason))));
  ck('…and no producer writes it onto a row', rows.every((r) => r.durability === undefined));

  // THE CONTROL. A range where everything traced must produce NO reasons at all — not an
  // empty string, not a zero-length list, no key. An assertion that only ever ran over
  // refusals could be satisfied by a rule that labelled everything.
  const traced = tracedRows();
  const tracedAudit = auditRefusals(traced);
  const tracedCounts = refusalCounts(traced);
  ck('control: a fully-traced range produces no problems', tracedAudit.problems.length === 0);
  ck('control: …and no untraced rows', tracedAudit.untraced === 0);
  ck('control: …and every per-reason count is zero', tracedCounts.total === 0
     && REFUSAL_REASON_IDS.every((id) => tracedCounts.byReason[id] === 0));
  ck('control: …and no traced row carries a refusalReason',
     traced.every((r) => r.refusalReason === undefined));
  ck('control: the two traced rows are `replayed` and `divergent` — divergent is NOT a refusal',
     traced[0].outcome === 'replayed' && traced[1].outcome === 'divergent');

  // MUTATION. Strip the reason from one row and the audit must name that row. Without this
  // arm, "no problems" is a sentence the audit could produce by never looking.
  const stripped = untracedRowOfEveryReason();
  delete stripped[0].refusalReason;
  const strippedAudit = auditRefusals(stripped);
  bite('mutation: a row with no refusalReason is reported, by hash',
       strippedAudit.problems.length === 1 && strippedAudit.problems[0].includes('0x01'));
  bite('mutation: …and `refusalCounts` reports it as unclassified rather than dropping it',
       refusalCounts(stripped).unclassified === 1);

  const blanked = untracedRowOfEveryReason();
  blanked[3].reason = '   ';
  bite('mutation: a member id with a BLANK sentence is reported — an id is a machine\'s word '
       + 'and §14 requires the page to state why',
       auditRefusals(blanked).problems.length === 1);

  const mislabelled = tracedRows();
  mislabelled[0].refusalReason = 'not-first-in-block';
  bite('mutation: a TRACED row carrying a refusal reason is reported too — the fold is a '
       + 'defect in both directions',
       auditRefusals(mislabelled).problems.length === 1);
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// 2. test_unknown_refusal_condition_fails_rather_than_defaults
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// "A condition outside the closed set is injected; the pipeline fails naming it, rather than
//  recording a generic or empty reason. This is the assertion that keeps the set closed."
//
// THE MOST IMPORTANT TEST IN THIS FILE. Everything else here checks that reasons are
// present; this one checks that the set is CLOSED, which is the only thing standing between
// a registry and a free-text field with seven popular values.

test('test_unknown_refusal_condition_fails_rather_than_defaults');
{
  // ── injected at the PRODUCER boundary ──
  const injected = 'the-sequencer-ate-it';
  let returned = 'NOTHING WAS RETURNED';
  const e = threw(() => { returned = classifyRefusal({ condition: injected, where: 'selftest' }); });

  ck('an unknown condition THROWS', e !== null);
  ck('…and the throw is UnknownRefusalCondition, not a bare Error',
     e instanceof UnknownRefusalCondition);
  ck('…and it NAMES the condition it did not recognise, in a field a caller can read',
     e?.condition === injected);
  ck('…and in the message, so a log line is enough to diagnose it',
     String(e?.message).includes(injected));
  ck('…and it names WHERE, so four producers do not become four searches',
     String(e?.message).includes('selftest'));
  ck('…and it enumerates the conditions it does know, rather than saying only "unknown"',
     String(e?.message).includes('transaction-index-is-not-zero'));
  ck('…and it says a NEW member must be added rather than a neighbour widened',
     /add it to REFUSAL_REASONS/.test(String(e?.message)));
  ck('NOTHING was returned — not a generic reason, not an empty one',
     returned === 'NOTHING WAS RETURNED');

  // ── injected at the SNAPSHOT boundary ──
  // The producers are guarded above. This is the other half: a row that reached a snapshot
  // some other way — hand-edited, or written by a tool that predates this registry — must
  // not be publishable either.
  const outside = [{ txHash: '0xbad', outcome: 'refused', reason: 'it did not work',
                     refusalReason: 'because-reasons' }];
  const e2 = threw(() => assertRefusalsAreClosed(outside));
  ck('a snapshot row whose refusalReason is outside the set is refused',
     e2 instanceof UnexplainedAbsence);
  ck('…naming the offending value', String(e2?.message).includes('because-reasons'));
  ck('…and naming the transaction', String(e2?.message).includes('0xbad'));
  ck('…and listing the closed set, so the fix is visible from the failure',
     String(e2?.message).includes('prestate-unavailable'));

  const noReason = [{ txHash: '0xnone', outcome: 'pruned', reason: 'it is gone' }];
  const e3 = threw(() => assertRefusalsAreClosed(noReason));
  ck('an untraced row with NO refusalReason is refused — an unexplained absence',
     e3 instanceof UnexplainedAbsence);
  ck('…and the failure calls it that, in the milestone\'s own words',
     /unexplained absence/i.test(String(e3?.message)));

  const strangeOutcome = [{ txHash: '0xodd', outcome: 'sort-of-worked', reason: 'hm',
                            refusalReason: 'runtime-refused' }];
  const e4 = threw(() => assertRefusalsAreClosed(strangeOutcome));
  ck('the OUTCOME vocabulary is closed too — a reason inside the set does not license an '
     + 'outcome outside it', e4 instanceof UnexplainedAbsence);
  ck('…and the failure enumerates the outcomes it knows',
     OUTCOMES.every((o) => String(e4?.message).includes(o)));

  // ── the CONTROL: the same call with a known condition must work ──
  // Without this, every assertion above is satisfied by a `classifyRefusal` that throws
  // unconditionally, which is the shape of green that costs the most.
  const good = classifyRefusal({ condition: 'transaction-index-is-not-zero', where: 'selftest' });
  ck('control: a KNOWN condition returns a member', isRefusalReason(good.refusalReason));
  ck('control: …the right one', good.refusalReason === 'not-first-in-block');
  ck('control: …with a sentence, defaulted from the registry when none was passed',
     good.reason === REFUSAL_REASONS['not-first-in-block'].condition);
  ck('control: …and a caller-supplied narrative wins over the registry\'s general one',
     classifyRefusal({ condition: 'transaction-index-is-not-zero', narrative: 'this one, here' })
       .reason === 'this one, here');
  ck('control: a well-formed snapshot passes the same gate that refused the four above',
     threw(() => assertRefusalsAreClosed(untracedRowOfEveryReason())) === null);

  // ── the runtime's open set does NOT leak into ours ──
  // (This arm named `IntraBlockPredecessorsUnavailable` -> `not-first-in-block` until L6
  // retired that member; the class's L6 mapping is asserted in the L6 test below.)
  ck('a runtime class the registry classifies maps to its named member',
     reasonForRuntimeClass('MissingContractArtifact') === 'artifact-unresolvable');
  ck('a runtime class it does not classify becomes `runtime-refused`, a MEMBER with its own '
     + 'count — not an unknown reason', reasonForRuntimeClass('SomeClassInventedTomorrow') === 'runtime-refused');
  // `RuntimeCrashed` is the one runtime class that is NOT a refusal. aztec-avm-runtime's
  // crash guard (`replay/tools/runtime_crash_guard.mjs`, from 6c28eb93) prints it when the
  // driver it supervises dies by a signal, so it names a crash and maps to the crash member.
  ck('the runtime crash guard\'s `RuntimeCrashed` maps to `runtime-crashed`, not '
     + '`runtime-refused`', reasonForRuntimeClass('RuntimeCrashed') === 'runtime-crashed');
  // `L1ToL2MessageReadUnanswerable` (aztec-avm-runtime abd5aade, #26): the transaction
  // consumed an L1->L2 message the runtime cannot seed. Its own member, not the fallback.
  ck('the runtime\'s `L1ToL2MessageReadUnanswerable` maps to `l1-to-l2-message-unseedable`',
     reasonForRuntimeClass('L1ToL2MessageReadUnanswerable') === 'l1-to-l2-message-unseedable');
  // `L1ToL2MessageNotConfirmed` (aztec-avm-runtime l1_to_l2_message_seed.ts): the runtime knew
  // the tested hash and the node did not confirm it at the tested leaf. The SAME member, and
  // rule 2b gives it its own sentence naming the message, the leaf and the node's answer.
  ck('the runtime\'s `L1ToL2MessageNotConfirmed` maps to `l1-to-l2-message-unseedable`',
     reasonForRuntimeClass('L1ToL2MessageNotConfirmed') === 'l1-to-l2-message-unseedable');
  {
    const nc = decideOutcome({ code: 1, out: '', err: nodeThrow('L1ToL2MessageNotConfirmed',
      'transaction 0x0b (block 108) checked L1->L2 message 0x00ab at leaf index 6970, and the '
      + 'node places that hash at leaf index 6971, not 6970. An unconfirmed read is REFUSED.') },
    'ct/k2.ct', false, 0);
    ck('…and a not-confirmed row is refused under that member, carrying the class as evidence',
       nc.outcome === 'refused' && nc.refusalReason === 'l1-to-l2-message-unseedable'
       && nc.refusal === 'L1ToL2MessageNotConfirmed');
    ck('…and its sentence names the message, the leaf and what the node said',
       /0x00ab/.test(nc.reason) && /leaf 6970/.test(nc.reason) && /6971/.test(nc.reason));
    ck('…and it is not the cannot-hold sentence of `L1ToL2MessageReadUnanswerable`',
       !/cannot hold that message/.test(nc.reason));
  }
  ck('…and `runtime-refused` is in the set, so it is counted rather than swallowed',
     isRefusalReason('runtime-refused'));
  ck('…and the class name survives as EVIDENCE beside it, so the specific condition is '
     + 'recoverable from the row',
     decideOutcome({ code: 1, out: '', err: nodeThrow('SomeClassInventedTomorrow', 'no') },
                   'ct/x.ct', false, 0).refusal === 'SomeClassInventedTomorrow');

  // ── the registry cannot silently lose a member ──
  const disk = JSON.parse(readFileSync(REFUSAL_REASONS_PATH, 'utf8'));
  ck('the members come from the file the Nim side also reads, not from a second copy',
     disk.reasons.map((r) => r.id).join(',') === REFUSAL_REASON_IDS.join(','));
  ck('and `absent` may never be one of them — it is the chain\'s statement, not ours',
     threw(assertAbsentIsNotARefusal) === null && !isRefusalReason('absent'));
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// 3. test_absent_and_refused_are_not_the_same_statement
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// "An Aztec private half is published as `absent` and a non-index-0 public half as
//  refused-with-reason, and the two render differently. Control: a transaction with a traced
//  public half carries neither."
//
// The RENDER half of this is `client/tests/test_chain_provenance.nim`, which drives the real
// ingest and the real page. What is checked here is the half this side owns: that the two
// statements are structurally distinguishable BEFORE they reach the ingest, because a
// distinction the producer never made cannot be recovered by any renderer.

test('test_absent_and_refused_are_not_the_same_statement');
{
  // The Aztec private half. The chain never published this execution — there is nothing to
  // decline, so this is not a refusal and carries no reason from the set. It is not even an
  // untraced OUTCOME: it is a second execution on a transaction whose public half traced.
  const privateHalf = { selector: 'private', availability: 'absent',
    reason: 'Aztec does not publish the private half of a transaction\'s execution; there is '
      + 'no call structure on chain to record.' };

  // A public half WE declined, and the set says why. It was a `not-first-in-block` row until
  // L6 retired that member as permanent; `body-unavailable` is the permanent member a
  // producer still writes, with the store's own answer that its second clause needs.
  const publicHalf = { txHash: '0x11', blockNumber: 300, txIndexInBlock: 1, storeOutcome: 'absent',
    ...refuseBodyUnavailable({ blockNumber: 300, observedAs: 'it was below the window',
                               storeOutcome: 'absent', where: 'selftest' }) };

  ck('the refusal carries a member of the closed set', isRefusalReason(publicHalf.refusalReason));
  ck('the private half carries none — nothing was declined',
     privateHalf.refusalReason === undefined);
  ck('the private half is `absent`, which is not an untraced outcome of ours',
     privateHalf.availability === 'absent' && !UNTRACED_OUTCOMES.includes('absent'));
  ck('the refusal is counted', refusalCounts([publicHalf]).total === 1);
  ck('the private half is NOT counted as a refusal — it would inflate every per-reason '
     + 'figure on a chain with a private half on every transaction',
     refusalCounts([privateHalf]).total === 0);
  ck('their sentences are different sentences', privateHalf.reason !== publicHalf.reason);
  ck('the refusal\'s sentence locates the limitation in OUR pipeline',
     /no longer serves/.test(publicHalf.reason));
  ck('the absent sentence locates it in the CHAIN',
     /Aztec does not publish/.test(privateHalf.reason));
  ck('the refusal claims permanence, and the registry — not the prose — decides that',
     refusalDurability(publicHalf.refusalReason) === 'permanent');
  ck('a repairable refusal does NOT claim permanence, so a page cannot assert the strong '
     + 'sentence under it',
     refusalDurability('runtime-refused') === 'repairable'
     && refusalDurability('artifact-unresolvable') === 'repairable');

  // THE CONTROL. A traced public half carries neither statement.
  const tracedHalf = tracedRows()[0];
  ck('control: a traced public half carries no refusalReason',
     tracedHalf.refusalReason === undefined);
  ck('control: …and is not `absent`', tracedHalf.outcome === 'replayed'
     && TRACED_OUTCOMES.includes(tracedHalf.outcome));
  ck('control: …and contributes nothing to any per-reason count',
     refusalCounts([tracedHalf]).total === 0);

  // MUTATION. Fold them together — give the private half a refusal reason — and the audit
  // must not be able to tell the two apart any more. This is the arm that proves the
  // distinction above is carried by the data and not by the test's own arrangement.
  const folded = { ...privateHalf, txHash: '0x12', outcome: 'refused',
                   refusalReason: 'runtime-refused' };
  bite('mutation: an `absent` private half given a refusal reason IS counted as a refusal — '
       + 'which is the overcount the separation prevents',
       refusalCounts([folded]).total === 1);

  // ── THE SAME DISTINCTION ON A WHOLE TRANSACTION, WHICH IS THE CASE HISTORIC REPLAY
  //    FOUND AND THE PRODUCER SIDE COULD NOT EXPRESS ────────────────────────────────────
  //
  // Everything above is about the private HALF of a transaction whose public half traced.
  // A private-ONLY transaction has no public half at all: `data.forPublic` is undefined,
  // `numberOfPublicCalls()` is 0, and there is nothing anywhere to re-execute. Until
  // `private-only` existed the driver was spawned on these, crashed inside upstream's
  // `getPublicCallRequestsWithCalldata()`, and `decideOutcome` filed the crash as
  // `runtime-refused` — durability `repairable`, on a limit that is permanent and is the
  // chain's. Measured on the historic sample, that was 21% of the first-in-block
  // transactions in one 200-block window.
  const privateOnly = { txHash: '0x13', blockNumber: 301, txIndexInBlock: 0,
    firstInBlock: true, ...chainPublishedNoPublicExecution({ blockNumber: 301 }) };

  ck('a private-only transaction is an OUTCOME this pipeline writes, unlike bare `absent`',
     OUTCOMES.includes(privateOnly.outcome) && privateOnly.outcome === 'private-only');
  ck('…and it is not one of the untraced outcomes, which all owe a reason id',
     !UNTRACED_OUTCOMES.includes(privateOnly.outcome)
     && CHAIN_ABSENT_OUTCOMES.includes(privateOnly.outcome));
  ck('it carries NO refusalReason — nothing was declined',
     privateOnly.refusalReason === undefined);
  ck('it carries a sentence anyway: `absent` with no explanation is indistinguishable from '
     + 'a failed fetch', privateOnly.reason.length > 0);
  ck('its sentence locates the limitation in the CHAIN, not in this pipeline',
     /execution was never public/.test(privateOnly.reason));
  ck('the audit accepts it', auditRefusals([privateOnly]).problems.length === 0);
  ck('…and counts it apart from both traces and refusals, so it lands in no total it '
     + 'does not belong in',
     refusalCounts([privateOnly]).total === 0
     && refusalCounts([privateOnly]).unclassified === 0
     && refusalCounts([privateOnly]).chainAbsent === 1);
  ck('…and is in no traced count either',
     auditRefusals([privateOnly]).traced === 0
     && auditRefusals([privateOnly]).untraced === 0
     && auditRefusals([privateOnly]).chainAbsent === 1);

  bite('mutation: strip its sentence and the audit refuses it — the id may be absent, the '
       + 'explanation may not',
       auditRefusals([{ ...privateOnly, reason: '' }]).problems.length === 1);
  bite('mutation: give it a reason id and the audit refuses it — that is "we declined" and '
       + '"it was never public" folded into one row, which is what this outcome exists to '
       + 'keep apart',
       auditRefusals([{ ...privateOnly, refusalReason: 'runtime-refused' }])
         .problems.length === 1);
  bite('mutation: file it as `runtime-refused` instead and the durability claim flips from '
       + 'permanent-by-the-chain to repairable-by-us, which is the false sentence a page '
       + 'would print', refusalDurability('runtime-refused') === 'repairable');
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// 4. test_index_zero_distribution_is_measured_not_assumed
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// "The committed scanner reports the observed index distribution over a live range and the
//  refusal branch is exercised against a synthetic non-zero-index subject, so the branch is
//  proven to work while its production count is zero."
//
// TWO CLAIMS, AND THEY FAIL DIFFERENTLY. The first is that the distribution is measured
// rather than quoted — checked against the committed measurement, which has a date and a
// population on it. The second is that the branch WORKS, which cannot be checked against
// production data at all while production produces none of it, so it is checked against a
// subject constructed to have index 3.

test('test_index_zero_distribution_is_measured_not_assumed');
{
  // ── the branch, exercised against a synthetic non-zero-index subject ──
  const subject = { txHash: '0x21', blockNumber: 400, txIndexInBlock: 3 };
  const refused = { ...subject, ...refuseNotFirstInBlock({ ...subject, where: 'selftest' }) };
  ck('a synthetic index-3 subject is refused', refused.outcome === 'not-first-in-block');
  ck('…with the member the milestone names', refused.refusalReason === 'not-first-in-block');
  ck('…and the sentence carries THIS transaction\'s index and block, not the general rule',
     refused.reason.includes('3 transaction(s)') && refused.reason.includes('block 400'));
  ck('…and it is counted', refusalCounts([refused]).byReason['not-first-in-block'] === 1);
  ck('…and the snapshot gate accepts it', threw(() => assertRefusalsAreClosed([refused])) === null);

  // THE CONTROL. The same path with index 0 must not refuse. Without it, "index 3 refuses"
  // is satisfied by a rule that refuses everything — which is exactly how a branch that
  // never fires in production could be "proven" by a test that proves nothing.
  const atZero = { txHash: '0x22', blockNumber: 401, txIndexInBlock: 0 };
  const zeroCounts = refusalCounts([{ ...atZero,
    ...decideOutcome({ code: 0, out: JSON.stringify(reproducedReport), err: '' },
                     'ct/z.ct', true, 4096) }]);
  ck('control: an index-0 subject through the same producers is not refused at all',
     zeroCounts.total === 0 && zeroCounts.byReason['not-first-in-block'] === 0);

  // ── the scanner's verdict rule, driven with recorded populations ──
  //
  // The arm that matters is `no-population`, and a live run against a chain with traffic
  // will never take it. It is unreachable from production and therefore only ever checked
  // here.
  ck('a scan that saw transactions and whose control held is `measured`',
     scanVerdict({ transactions: 43, controlChecked: 12, controlViolations: [] }).verdict === 'measured');
  bite('mutation: a scan that saw NOTHING refuses to report a distribution — it is '
       + '`no-population`, not "all at index 0"',
       scanVerdict({ transactions: 0, controlChecked: 12, controlViolations: [] }).verdict === 'no-population');
  bite('mutation: a scan whose prefilter control was VIOLATED is void — it was skipping '
       + 'blocks that had content',
       scanVerdict({ transactions: 43, controlChecked: 12,
                     controlViolations: [{ blockNumber: 7, transactions: 1 }] }).verdict === 'void');
  bite('mutation: a control with ZERO samples is void too — no violations out of no samples '
       + 'is the empty-set pass one layer down',
       scanVerdict({ transactions: 43, controlChecked: 0, controlViolations: [] }).verdict === 'void');

  // ── the committed measurement: a sentence with a date on it ──
  const measured = join(new URL('.', import.meta.url).pathname, 'measurements',
                        'tx-index-distribution.json');
  ck('the scanner\'s measurement is COMMITTED, so "it costs nothing today" can be checked '
     + 'rather than believed', existsSync(measured));
  if (existsSync(measured)) {
    const m = JSON.parse(readFileSync(measured, 'utf8'));
    ck('…and it carries the moment it was taken', typeof m.scannedAt === 'string'
       && !Number.isNaN(Date.parse(m.scannedAt)));
    ck('…and the endpoint it was taken against', typeof m.endpoint === 'string' && m.endpoint.length > 0);
    ck('…and an ENUMERATED population, not just a headline', m.population
       && typeof m.population.blocksRequested === 'number'
       && typeof m.population.blockHeadersServed === 'number'
       && typeof m.population.transactions === 'number');
    ck('…and it distinguishes blocks REQUESTED from blocks the node SERVED, so an '
       + 'unreachable range cannot pass as an empty one',
       m.population.blockHeadersServed <= m.population.blocksRequested);
    ck('…and its verdict is `measured`, which it may only be with a non-empty population',
       m.verdict === 'measured' && m.population.transactions > 0);
    ck('…and its prefilter control was checked against real bodies and held',
       m.prefilterControl?.held === true && m.prefilterControl.sampled > 0);
    ck('…and the distribution accounts for every transaction it counted',
       Object.values(m.distribution).reduce((a, b) => a + b, 0) === m.population.transactions);
    ck('…and `wouldBeRefused` lists the subjects rather than only counting them',
       Array.isArray(m.wouldBeRefused) && m.wouldBeRefused.length === m.beyondIndexZero);
  }
}

// ── the snapshot gate, end to end, on a temporary file ──────────────────────────────────
//
// The three assertions above are about functions. This is about the FILE: the gate has to be
// in the path that writes a snapshot, or it is a check nobody runs.

test('the gate is in the write path, not beside it');
{
  const dir = await mkdtemp(join(tmpdir(), 'refusal-'));
  try {
    const good = { transactions: untracedRowOfEveryReason() };
    await writeFile(join(dir, 'ok.json'), JSON.stringify(good));
    ck('a snapshot whose rows all classify is writable',
       threw(() => assertRefusalsAreClosed(good.transactions)) === null);

    const followSrc = readFileSync(new URL('./follow-chain.mjs', import.meta.url), 'utf8');
    ck('`follow-chain.mjs` calls the gate inside `saveSnapshot`',
       /async function saveSnapshot[\s\S]{0,700}?assertRefusalsAreClosed/.test(followSrc));
    // ── ONE TALLY, AND THE CHECK IS THAT NOBODY CARRIES A SECOND ────────────────────
    //
    // This used to assert `/function recount[\s\S]{0,2000}?refusalCounts/` per producer —
    // that each of them had its own `recount` and that its own copy reached
    // `refusalCounts`. It passed while the three copies DISAGREED:
    // `follow-chain.mjs`'s had no `privateOnly` line, so its `accountedFor` omitted every
    // chain-absent row, and `backfill-blocks.mjs`'s spread `...s.counts` and preserved
    // every outcome line across a run that added rows — which is how
    // `client/fixtures/chain/aztec-testnet/snapshot.json` came to declare
    // `counts.pruned: 25` against 835 pruned rows. A check that each producer has its own
    // spelling of a measurement is a check that there are three answers.
    //
    // So the assertion is inverted: the tally lives in `lib/recount.mjs`, every producer
    // calls it, and NONE of them defines a `recount` of its own.
    const recountSrc = readFileSync(new URL('./lib/recount.mjs', import.meta.url), 'utf8');
    ck('the tally is single-sourced in `lib/recount.mjs`, and it publishes per-reason counts',
       /export function recountSnapshot[\s\S]*?counts\.refusals = refusals\.byReason/
         .test(recountSrc));
    ck('…and it publishes the three-population reconciliation, `privateOnly` included',
       /counts\.privateOnly = refusals\.chainAbsent/.test(recountSrc)
         && /counts\.accountedFor =[\s\S]{0,120}?counts\.privateOnly/.test(recountSrc));
    ck('`follow-chain.mjs` takes the tally from there rather than spelling its own',
       /import \{ recountSnapshot \} from '\.\/lib\/recount\.mjs'/.test(followSrc)
         && !/function recount\s*\(/.test(followSrc));

    // ── BOTH PRODUCERS DECIDE PRIVATE-ONLY FROM THE BODY, NEVER FROM A CRASH ──────────
    //
    // `ingest-range.mjs` decides it from `publicCalls === 0`, which it knows before it
    // replays. `follow-chain.mjs` used to replay first and relabel the driver's TypeError
    // (`looksLikePrivateOnlyCrash(decided)`), keeping `refusal` and `detail` on the row.
    // That is an inference from an exception: any TypeError with that wording on a
    // transaction WITH a public half would have been published as "the chain never
    // published this execution". Measured on production 2026-12-10: mainnet 0x24836097…
    // came out private-only with `refusal: "TypeError"`; its body, decoded, has
    // `numberOfPublicCalls()` 0. `body-proxy-selftest.mjs` judges the shape reader itself.
    ck('`follow-chain.mjs` reads the node-served body\'s shape with the shared reader',
       /import \{[^}]*\bnodeBodyPublicCalls\b[^}]*\} from '\.\/lib\/body-proxy\.mjs'/.test(followSrc)
         && /chainPublishedNoPublicExecution/.test(followSrc));
    const shapeArm = /const decided = publicCalls === 0\s*\?[\s\S]{0,300}?: await replayTransaction\(/
      .exec(followSrc)?.[0] ?? '';
    ck('control: the shape decision is found, and it stands IN FRONT of the replay',
       shapeArm.length > 0 && /chainPublishedNoPublicExecution/.test(shapeArm));
    ck('…and a private-only row it writes carries no `refusal` and no `detail`',
       shapeArm.length > 0 && !/\brefusal\b|\bdetail\b/.test(shapeArm));
    ck('`follow-chain.mjs` no longer relabels a crash as private-only',
       !/looksLikePrivateOnlyCrash/.test(followSrc.replace(/\/\/.*$/gm, '')));
    bite('mutation: the old crash-relabelling arm, put back, is RED',
         /looksLikePrivateOnlyCrash/.test((followSrc + "\nif (decided.outcome === 'refused' && "
           + 'looksLikePrivateOnlyCrash(decided)) {}').replace(/\/\/.*$/gm, '')));

    // ── A DEAD ENDPOINT MUST NOT EXIT LIKE A QUIET CHAIN ─────────────────────────────
    //
    // `docs/BlockTracer-Chain-Ingestion.proposal.md` 6.1 records the risk ING-1 accepted
    // and asks for exactly this. Both conditions used to return 1, and under the infra
    // module the unit is `Restart = always`, so an unreachable endpoint was an endless
    // restart cycle whose journal looked like a window with nothing in it. Verified by
    // reproduction on 2026-11-17: a stub answering `node_getNodeInfo` and then 503-ing
    // every poll gave 12 `poll-error` events and exit 69, while a live endpoint with an
    // empty window still gave `reason: deadline` and exit 1.
    ck('`follow-chain.mjs` counts CONSECUTIVE poll failures rather than only logging them',
       /consecutivePollFailures\+\+/.test(followSrc)
         && /POLL_FAILURES_BEFORE_GIVING_UP/.test(followSrc));
    ck('…and a good poll resets the count, so an occasional 5xx does not fail a long arm',
       /consecutivePollFailures = 0;/.test(followSrc));
    ck('…and the `poll-error` event carries the count and the threshold, so the journal '
       + 'shows the breaker approaching rather than only its verdict',
       /event: 'poll-error'[\s\S]{0,200}?consecutive: consecutivePollFailures/.test(followSrc)
         && /givingUpAt: POLL_FAILURES_BEFORE_GIVING_UP/.test(followSrc));
    ck('…and it ends with its OWN reason and its own exit code, which is the whole point',
       /reason: 'endpoint-unreachable'/.test(followSrc)
         && /return 69;/.test(followSrc));
    bite('mutation: with the threshold test removed the loop never breaks, which is the '
         + 'arm-length `poll-error` loop 6.1 describes',
         !/consecutivePollFailures >= POLL_FAILURES_BEFORE_GIVING_UP/
            .test(followSrc.replace(/consecutivePollFailures >= POLL_FAILURES_BEFORE_GIVING_UP/g, 'false')));

    // ── THE JOURNAL HAS TO SAY WHY, NOT ONLY THAT ───────────────────────────────────
    //
    // `decideOutcome` fills `detail` from the runtime's stderr for the express purpose of
    // explaining a refusal, and the snapshot row gets it through `...decided`. The LOG
    // line did not name it, and that is not a cosmetic gap: on high-mem-server's
    // aztec-testnet follower, 2026-11-16, 2,533 of 2,553 refused rows carried
    // `refusal: "Error"` — a bare JS Error, the least informative class name there is —
    // so `journalctl -u blocktracer-ingest` and `follow.jsonl` said "Error" 2,533 times
    // and nothing else, while the detail those same rows carried named the fault in one
    // line (`Value 0x… is greater or equal to field modulus.`). Diagnosing it meant
    // pulling a 13 MB snapshot off the host to read a field the follower had already
    // computed.
    //
    // A value only one of two readers can reach is the defect, so this is asserted and
    // not left to review. The mutation arm below is the point: the regex must be able to
    // go red, or it is a sentence about the source rather than a check on it.
    const replayedLogCall = /log\(\{ event: 'replayed'[\s\S]{0,600}?\}\)/.exec(followSrc)?.[0] ?? '';
    ck('control: the `replayed` log call is found, so the two arms below are not about an '
       + 'empty string', /outcome: decided\.outcome/.test(replayedLogCall));
    ck('the `replayed` log event names `detail`, so the journal explains a refusal and not '
       + 'only its class name',
       /\bdetail: decided\.detail\b/.test(replayedLogCall));
    ck('…and it defaults explicitly, because `JSON.stringify` DROPS an `undefined` value and '
       + 'a reproduced replay would otherwise have no `detail` key to tell from a refusal '
       + 'that failed to explain itself',
       /\bdetail: decided\.detail \?\? null\b/.test(replayedLogCall));
    bite('mutation: the same arm over a log call with `detail` removed is RED, so it is '
         + 'reading the field and not merely matching the call',
         !/\bdetail: decided\.detail\b/
            .test(replayedLogCall.replace(/,\s*\n\s*detail: decided\.detail \?\? null/, '')));
    const captureSrc = readFileSync(new URL('./capture-chain.mjs', import.meta.url), 'utf8');
    ck('`capture-chain.mjs` calls the gate before it writes',
       /assertRefusalsAreClosed[\s\S]{0,200}?writeFile\(join\(outDir, 'snapshot\.json'\)/.test(captureSrc));
    const backfillSrc = readFileSync(new URL('./backfill-blocks.mjs', import.meta.url), 'utf8');
    ck('`backfill-blocks.mjs` calls the gate before it writes',
       /assertRefusalsAreClosed[\s\S]{0,900}?writeFileSync\(tmp/.test(backfillSrc));
    // `ingest-range.mjs` BECAME A PRODUCER WHEN IT GAINED `--replay`, and a producer this
    // check does not name is a producer whose rows nothing gates. It writes untraced rows in
    // two places — the placeholder each first-in-block transaction starts as, and the
    // `not-attempted` a budget or a rate limit leaves behind — and both go through
    // `classifyRefusal`, with the gate immediately before the snapshot is written.
    const rangeSrc = readFileSync(new URL('./ingest-range.mjs', import.meta.url), 'utf8');
    ck('`ingest-range.mjs` calls the gate before it writes a replayed range',
       /assertRefusalsAreClosed[\s\S]{0,300}?writeFileSync\(tmp/.test(rangeSrc));
    ck('…and takes the tally from `lib/recount.mjs` rather than spelling its own',
       /import \{ recountSnapshot \} from '\.\/lib\/recount\.mjs'/.test(rangeSrc)
         && !/function recount\s*\(/.test(rangeSrc));
    ck('…and so does `backfill-blocks.mjs`, whose own copy PRESERVED every outcome line '
       + 'across a run that added rows',
       /import \{ recountSnapshot \} from '\.\/lib\/recount\.mjs'/.test(backfillSrc)
         && !/function recount\s*\(/.test(backfillSrc));
    ck('…and never writes an outcome for a declined transaction outside `classifyRefusal`',
       // Every `outcome:` literal it writes is either traced (which comes from the driver's
       // own verdict, via `decideOutcome`) or is immediately followed by a classification.
       [...rangeSrc.matchAll(/outcome: '([a-z-]+)'/g)]
         .every(([, o]) => o === 'not-attempted'));
    ck('…and a rate limit reaches `not-attempted` rather than the transaction\'s own row',
       /endpoint-throttled-this-run/.test(rangeSrc)
       && /if \(proxy\.throttled\)[\s\S]{0,400}?attempted--/.test(rangeSrc));
    ck('…and no producer spells the two shared sentences a second time',
       ![followSrc, captureSrc, backfillSrc, rangeSrc].some((s) =>
         s.includes('getTxByHash prunes at the finalized tip and')));

    // THE HOSTILE CORPUS MUST NOT POISON A MEMBER ID. `tools/ci/hostile-chain-corpus.mjs`
    // appends an XSS payload to every non-structural string in a capture and re-ingests it,
    // and a member id with a payload on the end is outside the closed set — so the ingest
    // would refuse the fixture and the run would measure nothing, which is the exact failure
    // that file's header records having already paid for with `outcome`/`kind`/`origin`.
    // The SENTENCE beside it must stay poisonable: it is free text that reaches the page.
    const hostileSrc = readFileSync(new URL('../ci/hostile-chain-corpus.mjs', import.meta.url), 'utf8');
    ck('the hostile corpus treats `refusalReason` as structural, like `outcome` beside it',
       /STRUCTURAL_KEYS[\s\S]{0,1400}?"refusalReason"/.test(hostileSrc));
    ck('…and does NOT exempt `reason`, which is free text and must stay poisonable',
       !/STRUCTURAL_KEYS = new Set\(\[[\s\S]*?"reason"[\s\S]*?\]\)/.test(hostileSrc));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ── and the committed data plane, which is the only population there is ────────────────
//
// Every assertion above runs over rows this file constructed. That is deliberate — it is
// the only way to reach a branch production has never taken — and it is also the classic
// way for a suite to be green over a tree that is broken. So the gate is also run against
// the snapshots this repository actually ships, with the population STATED: a pass over
// zero untraced rows would be the empty-set green this whole milestone is about.

test('the committed captures are inside the closed set');
{
  const fixtures = join(new URL('../../', import.meta.url).pathname, 'client', 'fixtures', 'chain');
  const snaps = readdirSync(fixtures, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(fixtures, d.name, 'snapshot.json')))
    .map((d) => join(fixtures, d.name, 'snapshot.json'));
  ck(`there are committed captures to check — ${snaps.length} of them`, snaps.length >= 3);

  let untraced = 0;
  let traced = 0;
  let chainAbsent = 0;
  const seen = new Set();
  const problems = [];
  // ── WIDENED PAST `.transactions`, BECAUSE THAT IS WHY IT MISSED ────────────────────────
  //
  // This block read `.transactions` and nothing else, so it could not see — and did not —
  // that `client/fixtures/chain/aztec-testnet/snapshot.json` declared `counts.pruned: 25`
  // against 835 actual pruned rows, and that its four outcome lines summed to 51 against
  // `counts.transactions: 866`. Data-Contract.md §5.2 gives `counts` exactly one job, "so a
  // partial ingest is detectable", so a `counts` that disagrees with the rows is the
  // detector reading clean on the condition it detects — and it is the defect ING-3 was
  // written to eliminate, surviving in committed data because the gate over that data only
  // looked at half the file.
  //
  // Three more things about the FILE are checked here for the same reason: each was wrong in
  // the committed tree and invisible to a check that read only the rows.
  const staleCounts = [];
  const badFormat = [];
  const notArray = [];
  const claimedButMissing = [];
  for (const p of snaps) {
    const snap = JSON.parse(readFileSync(p, 'utf8'));
    const rows = snap.transactions ?? [];
    const a = auditRefusals(rows);
    untraced += a.untraced;
    traced += a.traced;
    chainAbsent += a.chainAbsent;
    for (const q of a.problems) problems.push(`${p}: ${q}`);
    const byReason = refusalCounts(rows).byReason;
    for (const id of Object.keys(byReason)) if (byReason[id] > 0) seen.add(id);

    // 1. THE TALLY AGREES WITH THE ROWS, member by member.
    for (const d of countsDisagreements(snap)) {
      staleCounts.push(`${p}: counts.${d.member} declares ${JSON.stringify(d.declared)}, `
        + `the rows say ${JSON.stringify(d.actual)}`);
    }
    // 2. THE TOKEN IS ONE THIS TREE READS, and if it is one that makes `refusalReason`
    //    mandatory, every untraced row carries one. A tree that claimed `@1` while carrying
    //    mandatory `@2` members, or the reverse, is the ambiguity the bump removed.
    if (!isReadableSnapshotFormat(snap.format)) {
      badFormat.push(`${p}: format ${JSON.stringify(snap.format)} is not one of `
        + `${READABLE_SNAPSHOT_FORMATS.join(', ')}`);
    } else if (!requiresRefusalReason(snap.format)
               && rows.some((t) => typeof t.refusalReason === 'string')) {
      claimedButMissing.push(`${p}: format ${snap.format} does not require `
        + `refusalReason and rows carry it — the token understates the tree`);
    } else if (requiresRefusalReason(snap.format)) {
      const missing = rows.filter((t) => UNTRACED_OUTCOMES.includes(t.outcome)
                                         && t.refusalReason == null);
      if (missing.length) {
        claimedButMissing.push(`${p}: format ${snap.format} requires refusalReason and `
          + `${missing.length} untraced row(s) carry none`);
      }
    }
    // 3. `captures` IS AN ARRAY. `ingest.nim` gates the per-capture recorder attribution on
    //    `caps.kind == JArray`, so a `captures` committed as a JSON OBJECT with numeric
    //    string keys — which `aztec-testnet-frames` was — silently skips the whole mapping
    //    and files every container under the snapshot-level `runtimeCommit`. It cost nothing
    //    there only because all eight commits happened to be identical; the next snapshot
    //    grown by a second runtime build would misattribute containers, which is exactly
    //    what `traceArtifactId`'s commitment to `recorderBuild` exists to prevent.
    if (snap.captures !== undefined && !Array.isArray(snap.captures)) {
      notArray.push(`${p}: captures is ${typeof snap.captures}, not an array — `
        + `ingest.nim skips per-capture recorder attribution for it entirely`);
    }
  }
  ck(`the population is not empty — ${untraced} untraced row(s) across ${snaps.length} `
     + `captures, against ${traced} traced and ${chainAbsent} chain-absent`, untraced > 100);
  ck('every one of them carries a reason from the closed set', problems.length === 0);
  if (problems.length) console.error(`    ${problems.slice(0, 5).join('\n    ')}`);
  ck('every capture\'s `counts` agrees with its own rows, member by member — §5.2\'s '
     + '"so a partial ingest is detectable"', staleCounts.length === 0);
  if (staleCounts.length) console.error(`    ${staleCounts.slice(0, 8).join('\n    ')}`);
  ck(`every capture declares a format this tree reads — ${SNAPSHOT_FORMAT} or an earlier `
     + 'one it still accepts', badFormat.length === 0);
  if (badFormat.length) console.error(`    ${badFormat.join('\n    ')}`);
  ck('…and no capture claims a token whose mandatory members it does not carry, in either '
     + 'direction', claimedButMissing.length === 0);
  if (claimedButMissing.length) console.error(`    ${claimedButMissing.join('\n    ')}`);
  ck('every capture\'s `captures` is an ARRAY, which is the shape ingest.nim attributes '
     + 'recorders from', notArray.length === 0);
  if (notArray.length) console.error(`    ${notArray.join('\n    ')}`);

  // ── AND THE SEVEN RECLASSIFIED ROWS STAY RECLASSIFIED ──────────────────────────────────
  //
  // Seven committed rows carried `refusalReason: runtime-refused` — durability REPAIRABLE,
  // so every one of them told a reader that a better runtime would trace it — and were
  // `private-only`: no public execution, nothing to re-run, nothing this pipeline declined.
  // The signature is in the row: a driver `TypeError` naming `forPublic`'s accumulator,
  // which is what the crash looked like before the outcome existed. Asserted both ways so a
  // re-migration, a re-capture or a hand edit cannot quietly put them back.
  const crashSignature = [];
  const stillMisfiled = [];
  for (const p of snaps) {
    for (const t of JSON.parse(readFileSync(p, 'utf8')).transactions ?? []) {
      if (!looksLikePrivateOnlyCrash(t)) continue;
      crashSignature.push(t.txHash);
      if (t.outcome !== 'private-only' || t.refusalReason != null) {
        stillMisfiled.push(`${p}: ${t.txHash} carries the private-only crash signature and `
          + `is filed ${t.outcome} / ${JSON.stringify(t.refusalReason ?? null)}`);
      }
    }
  }
  ck(`the signature still matches the rows it was derived from — ${crashSignature.length} `
     + 'of them, so this arm is not vacuous', crashSignature.length === 7);
  ck('…and every one is `private-only` with NO reason id — a permanent property of the '
     + 'CHAIN is never published as a repairable fault of ours', stillMisfiled.length === 0);
  if (stillMisfiled.length) console.error(`    ${stillMisfiled.join('\n    ')}`);
  // WHICH MEMBERS THE REAL DATA HAS ALREADY REACHED, asserted so the fact stops being
  // something someone once noticed. `not-first-in-block` is among them: the committed
  // testnet capture holds four transactions at a non-zero index, which is a refusal branch
  // firing on real traffic, not a hypothetical.
  ck('the real captures have already reached `not-first-in-block` — the branch whose '
     + 'production count on mainnet is zero', seen.has('not-first-in-block'));
  ck('…and `runtime-refused`', seen.has('runtime-refused'));
  ck('…and `not-attempted`', seen.has('not-attempted'));
  // ── `body-unavailable`'S PRODUCTION COUNT IS ZERO, AND THAT IS THE CORRECTION ────────
  //
  // It read 912 — 835 here and 77 in the mainnet capture — and every one of them was
  // written by a producer that had spoken only to the node. The member's condition needs
  // the file store to have been asked and to have answered that it holds no such body, and
  // no committed capture ever asked it. So the honest figure is ZERO, and it is asserted
  // as zero rather than left as an absence: a member whose count silently returns to
  // non-zero is a producer having found a way back to the claim.
  ck('…and `body-unavailable` is reached by NO committed capture, because no committed '
     + 'capture ever asked the file store — the member needs both of its clauses',
     !seen.has('body-unavailable'));
  // The members real data has NOT reached are named rather than left implicit: a set whose
  // unreached members are invisible is a set nobody can ask questions about. FIVE became
  // SIX on 2026-09-17 — `body-unavailable` joined them when the 912 rows that were claiming
  // it were shown to have established only half its condition, and `instruction-unimplemented`
  // joined them on arrival: no chain this repository has captured has a recorder with a
  // capability gap to report, so its production count here is zero and is asserted as zero.
  //
  // SIX BECAME SEVEN on 2026-11-26 with `runtime-crashed`, and it will not stay unreached:
  // the member was added BECAUSE a live window produced it — 7 of 13 transactions on
  // aztec-testnet blocks 69,233-69,252, every one a SIGSEGV that the pipeline was filing as
  // `runtime-refused` with `refusal: "unknown"`. No COMMITTED capture carries it, because
  // every committed capture was written by the code that could not name it. The first
  // production cycle is expected to move this number, and this arm is what will say so.
  //
  // SEVEN BECAME EIGHT the same day with `l1-to-l2-message-unseedable`, for the same reason:
  // the member follows aztec-avm-runtime #26, and every committed capture predates it. On
  // the rehearsal window that produced it, 43 rows are expected to reach it.
  //
  // EIGHT BECAME TEN on 2026-12-03: `runtime-threw-unnamed` and `withheld-no-terms`. The
  // first was being filed as `runtime-refused` with `refusal: "Error"` by every committed
  // capture's producer; the second exists only on the site path, which postdates them all.
  //
  // TEN BECAME ELEVEN on 2026-12-20 with `runtime-budget-exceeded`: the replay's time budget
  // (aztec-avm-runtime `ReplayBudgetExceeded`, and `run`'s hard stop) postdates every
  // committed capture, whose replays ran without one.
  //
  // ELEVEN BECAME TWELVE on 2026-12-27 with `trace-pending`, which only a site publish writes.
  ck('twelve members are not yet reached by any committed capture, and that is stated '
     + `rather than silent: ${REFUSAL_REASON_IDS.filter((i) => !seen.has(i)).join(', ')}`,
     REFUSAL_REASON_IDS.filter((i) => !seen.has(i)).length === 12);
}

// ── the version policy, and the four store outcomes that are not one fact ───────────────
//
// Two properties of the SEAM, both of which were published false and neither of which the
// suite above could see.

test('the format token says something checkable, and `@1` is read whole');
{
  ck(`the token this tree writes is ${SNAPSHOT_FORMAT}`,
     SNAPSHOT_FORMAT === 'blocktracer/chain-snapshot@4');
  // §3: a version the reader does not SUPPORT is refused by name. `@1` is supported, so it
  // is read — and read WHOLE, which is the other half of §5.2's rule. The bump is not a
  // drop of the old format; it is the end of one token meaning two shapes.
  ck('…and `@1` is still readable, so an existing tree is not orphaned',
     isReadableSnapshotFormat('blocktracer/chain-snapshot@1'));
  // `@3` IS NOW READ (CPC-7), so the planted unknown token is `@4`: a token the reader
  // came to accept would make the arm below a measurement of nothing.
  ck('…and `@3` is readable, which is the token this tree writes',
     isReadableSnapshotFormat('blocktracer/chain-snapshot@3'));
  // `@4` IS READ TOO (L6), so the planted unknown token is `@5`.
  ck('…and an unknown token is NOT readable, so it is refused by name rather than guessed',
     isReadableSnapshotFormat('blocktracer/chain-snapshot@4')
       && !isReadableSnapshotFormat('blocktracer/chain-snapshot@5')
       && !isReadableSnapshotFormat('')
       && !isReadableSnapshotFormat('blocktracer/chain-snapshot'));
  // THE DIFFERENCE BETWEEN THE TWO TOKENS, asserted. A version whose only difference a
  // reader does not act on is a label, and that is exactly what `@1` had become: ING-3 made
  // `refusalReason` mandatory on the producer side while the token and the reader both went
  // on treating it as optional.
  ck('`@2` requires `refusalReason` on every untraced row and `@1` does not — which is the '
     + 'whole content of the bump',
     requiresRefusalReason('blocktracer/chain-snapshot@2')
       && !requiresRefusalReason('blocktracer/chain-snapshot@1'));
  // AND `@3`'s, which is §5.3's four facts on top of `@2`'s member (CPC-7).
  ck('`@3` promises §5.3\'s stated facts and keeps `@2`\'s member; `@2` and `@1` promise '
     + 'no fact',
     requiresStatedFacts('blocktracer/chain-snapshot@3')
       && requiresRefusalReason('blocktracer/chain-snapshot@3')
       && !requiresStatedFacts('blocktracer/chain-snapshot@2')
       && !requiresStatedFacts('blocktracer/chain-snapshot@1'));
  // THE PRODUCER HALF OF THE PROMISE, driven: a writer refuses to put `@3` on a snapshot
  // short of a fact, naming it — and is silent on `@2`, whose token promises none (the
  // READER still refuses that one; that half is `tests/tchainsnapshot.nim`'s).
  {
    const stated = {
      provenance: { recorder: { id: 'r', traceSchema: 's/1' }, prestateStrategy: 'p' },
      transactions: [{ txHash: '0xaa', cost: [{ name: 'fee', used: '1' }] }],
    };
    let said = '';
    try { assertStatedFacts({ ...stated, format: 'blocktracer/chain-snapshot@3' }, 'probe'); }
    catch (e) { said = e.message; }
    let quietOnV2 = true;
    try { assertStatedFacts({ ...stated, format: 'blocktracer/chain-snapshot@2' }, 'probe'); }
    catch { quietOnV2 = false; }
    ck('a writer refuses `@3` over a row stating no `executions`, naming the member and the '
       + 'row, and does not on `@2`',
       said.includes('transactions[].executions on 0xaa') && quietOnV2);
  }
  // The Nim reader reads the SAME file, with `staticRead`. Asserted over the source because
  // the two halves of the seam are in different languages and a token closed in one and open
  // in the other is not closed — the reasoning `refusal-reasons.json` already carries.
  const nimSrc = readFileSync(
    new URL('../../src/blocktracer/chain/snapshot_format.nim', import.meta.url), 'utf8');
  ck('the reader takes the policy from the same file, at COMPILE time, rather than spelling '
     + 'a literal of its own',
     /staticRead\("\.\.\/\.\.\/\.\.\/tools\/chain\/snapshot-format\.json"\)/.test(nimSrc));
  const ingestSrc = readFileSync(
    new URL('../../src/blocktracer/chain/ingest.nim', import.meta.url), 'utf8');
  ck('…and `ingest.nim`\'s gate is that policy and not a `!=` against one token',
     /isReadableSnapshotFormat\(snapFormat\)/.test(ingestSrc)
       && !/getStr != "blocktracer\/chain-snapshot@/.test(ingestSrc));
  ck('…and it ENFORCES the mandatory member on the token that requires it, naming the row',
     /requireRefusalReason and rr\.len == 0 and isUntracedSnapshotOutcome\(outcome\)/
       .test(ingestSrc));
  // And the migration is expressible: the tool that adds the member is the tool that stamps
  // the token, and it stamps only what it has just proved.
  const migrateSrc = readFileSync(
    new URL('./migrate-refusal-reasons.mjs', import.meta.url), 'utf8');
  // It stamps `@2` BY NAME since CPC-7 moved `current` to `@3`: this tool earns
  // `refusalReason` and nothing about §5.3's facts, so stamping `current` would claim a
  // requirement it never checked.
  ck('the `@1` -> `@2` migration is one command, and it stamps the token only after the '
     + 'audit is clean — `@2` by name, never `current`',
     /audit\.problems\.length === 0 && noReason\.length === 0 && needsPromotion/
       .test(migrateSrc)
       && /snap\.format = REFUSAL_REASON_FORMAT/.test(migrateSrc)
       && !/snap\.format = SNAPSHOT_FORMAT/.test(migrateSrc));
  // …and `@2` -> `@3` is the facts migration's, earned the same way: from `@2` only, and
  // only when nothing is missing — which is what keeps a held-out `@1` subject at `@1`.
  const factsSrc = readFileSync(new URL('./migrate-chain-facts.mjs', import.meta.url), 'utf8');
  ck('the `@2` -> `@3` migration stamps only from `@2`, and only when every fact is stated',
     // `@3` BY NAME since L6 moved `current` to `@4`, for the reason the `@2` stamp is named.
     /if \(snap\.format === REFUSAL_REASON_FORMAT\) \{\s*const missing = statedFactsMissing\(snap\);\s*if \(missing\.length === 0 && problems === problemsAtStart\) \{[\s\S]{0,300}?snap\.format = STATED_FACTS_FORMAT;/
       .test(factsSrc) && !/snap\.format = SNAPSHOT_FORMAT/.test(factsSrc));
}

test('a store that could not be asked is not a body that does not exist');
{
  const rangeSrc = readFileSync(new URL('./ingest-range.mjs', import.meta.url), 'utf8');
  // ── C6: `unavailable` MUST NOT BECOME `body-unavailable` ────────────────────────────
  //
  // `replayRange` had one arm — `if (seen.outcome !== 'verified')` — into
  // `refuseBodyUnavailable`, whose member is declared durability PERMANENT. So a store 5xx,
  // a 429 or a TLS failure published "this transaction can never be re-executed" about a
  // body the store holds and serves, and the run exited 0.
  ck('`unavailable` reaches `body-source-unreachable`, which is repairable',
     refusalDurability('body-source-unreachable') === 'repairable'
       && /seen\.outcome === 'unavailable'[\s\S]{0,400}?refuseBodySourceUnreachable/
            .test(rangeSrc));
  ck('…and `body-unavailable`, which the four used to share, is permanent — so the split is '
     + 'between two different claims and not two spellings of one',
     refusalDurability('body-unavailable') === 'permanent');
  ck('…and a store throttle ends the run, the way the node path\'s already does',
     /if \(proxy\.storeThrottled\)[\s\S]{0,200}?stoppedBy = 'body-store-unreachable-this-run'/
       .test(rangeSrc)
       && /body-store-unreachable-this-run'\)[\s\S]{0,900}?process\.exit\(3\)/.test(rangeSrc));
  // ── C7: `mismatched` IS AN ALARM, matching the mirroring tool ───────────────────────
  //
  // "The corpus lied." `backfill-bodies.mjs` exits 1 on `counts.mismatched` because "the
  // exit code says whether the JOIN HELD"; this seam read the same store through the same
  // `classify`, filed it as `body-unavailable` and exited 0. Two tools, one corpus, opposite
  // verdicts — and the publishing one was the forgiving one.
  ck('`mismatched` is collected rather than published as a pruned body',
     /seen\.outcome === 'mismatched'[\s\S]{0,2500}?mismatchedBodies\.push/.test(rangeSrc));
  ck('…and it is FATAL in the replay path too, matching backfill-bodies.mjs',
     /report\.replay\.mismatchedBodies\?\.length[\s\S]{0,1400}?process\.exit\(1\)/
       .test(rangeSrc));
  const bodiesSrc = readFileSync(new URL('./backfill-bodies.mjs', import.meta.url), 'utf8');
  ck('…which is the tool it now agrees with', /counts\.mismatched \|\|/.test(bodiesSrc));
  // ── C6: THE STORE PATH HAS THE DISCIPLINE THE NODE PATH HAD ─────────────────────────
  //
  // No retry, no backoff, no `Retry-After`, no timeout, and the negative answer cached
  // unconditionally — so ONE 503 decided a key for the rest of the run.
  const proxySrc = readFileSync(new URL('./lib/body-proxy.mjs', import.meta.url), 'utf8');
  ck('the body fetch retries, backs off and honours `Retry-After` up to the same cap the '
     + 'node path uses',
     /for \(let attempt = 0; attempt < storeAttempts/.test(proxySrc)
       && /retryAfterMs > MAX_HONOURED_RETRY_AFTER_MS[\s\S]{0,300}?stats\.storeThrottled = true/
            .test(proxySrc));
  ck('…and it has a TIMEOUT, so a store that accepts a connection and stalls cannot hang '
     + 'the handler the driver is blocked on',
     /AbortSignal\.timeout\(storeTimeoutMs\)/.test(proxySrc));
  ck('…and an `unavailable` answer is NOT cached, because it is a fact about the run',
     /if \(entry\.outcome !== 'unavailable'\) bodies\.set\(key, entry\)/.test(proxySrc));
  // The guard is on ONE write site, and the condition names `unavailable` alone — so
  // `verified`, `absent`, `mismatched` and `truncated` are all still cached, which is the
  // deduplication this proxy exists for. A second, unguarded `bodies.set` would restore the
  // defect beside the fix, so the count of write sites is what is asserted.
  ck('…while every answer about the CORPUS still is, which is what the proxy is for — and '
     + 'there is exactly one place a body answer is cached, so the guard cannot be bypassed',
     (proxySrc.match(/bodies\.set\(/g) ?? []).length === 1);
  // ── `storeOutcome` / `storeReason` HAVE A CONSUMER ──────────────────────────────────
  //
  // They were written onto rows and read by nothing. A field with no consumer is a field
  // nobody notices going wrong.
  ck('the store\'s own answers reach the run report rather than only the row',
     /bodySourceUnreachable: storeUnreachable/.test(rangeSrc)
       && /mismatchedBodies,/.test(rangeSrc));
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// A PERMANENT CLAIM NEEDS BOTH ITS CLAUSES, AND THE CORPUS IS SWEPT FOR ONE THAT DOES NOT
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// ── THE DEFECT, WHICH HAS NOW BEEN REPORTED THREE TIMES ────────────────────────────────
//
// `body-unavailable` is durability **permanent** — the page it reaches tells a reader that
// nothing anyone does to this pipeline will ever produce a trace — and its stated condition
// is a CONJUNCTION: "the node no longer serves the transaction's body AND THE FILE STORE
// CANNOT SUPPLY IT EITHER".
//
// Only the first clause is observable from a node. Four producers reached the member having
// established only that one, because the condition key they named (`node-no-longer-serves-
// body`) was spelled after that half, and a static migration map turned the legacy outcome
// `pruned` straight into the member with a comment calling the mapping "exact". 912
// committed rows carried the full permanent claim off the half: 835 in
// `client/fixtures/chain/aztec-testnet` and 77 in `client/fixtures/chain/aztec`, every one
// `firstInBlock: true` and `bodyRetained: 0`, in blocks 63,520–67,007 and 66,749–70,151.
//
// The second clause was then measured FALSE across exactly that range — 21 of 21 bodies
// sampled from block 10 to block 75,969 served and self-verified, and 12 of 12 from the
// frozen mainnet capture, six of them rows it had recorded as `pruned`.
//
// ── WHY THE CHECK IS OVER THE DATA AND NOT OVER THE CODE ───────────────────────────────
//
// Because the previous two reports were fixed in the code and the DATA kept the claim. A
// source scan asserting that `follow-chain.mjs` no longer calls `refuseBodyUnavailable`
// would go green over a tree holding 912 rows that say it did. So the row is asked for its
// evidence: `storeOutcome` is written onto a row by every producer that asked the store,
// and its absence beside `body-unavailable` is a permanent claim whose second clause
// nobody checked.
//
// Both halves are here — the corpus sweep, and the producer that can no longer be talked
// into it — and each has a mutation arm, because a sweep over a corpus that happens to be
// clean proves nothing about the sweep.

test('no committed row claims a permanent body loss the store was never asked about');
{
  // EVERY snapshot in the tree, not only `client/fixtures/chain/`. The block above reads
  // that one directory, and two of the three `@1` subjects live outside it — a sweep that
  // could not see them is a sweep the migration tool could walk past.
  const root = new URL('../../', import.meta.url).pathname;
  const all = ALL_COMMITTED_SNAPSHOTS.map((p) => join(root, p));
  ck(`the corpus is the whole tree's — ${all.length} snapshot(s), and every one exists`,
     all.length === 10 && all.every((p) => existsSync(p)));

  // ── AND IT IS A PARTITION, STATED, SO THE SCOPED RULE BELOW CANNOT WIDEN BACK ──────
  //
  // One rule in this file — the `counts.captureSessions` sweep — ranges over the CAPTURES
  // rather than over every committed snapshot, because that member is producer-internal
  // and §5 does not name it. A scope is only a scope if it cannot move quietly, so: the
  // three lists partition this one, each exempt class is derived from the PATH rather than
  // from membership of a list, and every size is asserted. Dropping a capture into
  // `conformance-kit/` or `fixtures/chain-health/` to dodge a rule moves two numbers.
  const kitPrefix = 'conformance-kit/';
  const readablePrefix = 'fixtures/chain-health/';
  ck(`the corpus splits into ${OWN_CAPTURE_SNAPSHOTS.length} capture(s) this repository's `
     + `own producers wrote, ${KIT_TEMPLATE_SNAPSHOTS.length} hand-authored kit template(s) `
     + `and ${READABLE_CONTAINER_SNAPSHOTS.length} readable-container fixture(s), and the `
     + `three make up the whole of it`,
     OWN_CAPTURE_SNAPSHOTS.length === 6 && KIT_TEMPLATE_SNAPSHOTS.length === 3
     && READABLE_CONTAINER_SNAPSHOTS.length === 1
     && OWN_CAPTURE_SNAPSHOTS.length + KIT_TEMPLATE_SNAPSHOTS.length
        + READABLE_CONTAINER_SNAPSHOTS.length === ALL_COMMITTED_SNAPSHOTS.length);
  ck('…and each exempt class is exactly what lives under its own directory, so the '
     + 'exemption is a PATH rule rather than a membership list somebody can add a capture to',
     KIT_TEMPLATE_SNAPSHOTS.every((p) => p.startsWith(kitPrefix))
     && READABLE_CONTAINER_SNAPSHOTS.every((p) => p.startsWith(readablePrefix))
     && OWN_CAPTURE_SNAPSHOTS.every((p) => !p.startsWith(kitPrefix)
                                       && !p.startsWith(readablePrefix))
     && ALL_COMMITTED_SNAPSHOTS.filter((p) => p.startsWith(kitPrefix)).length
        === KIT_TEMPLATE_SNAPSHOTS.length
     && ALL_COMMITTED_SNAPSHOTS.filter((p) => p.startsWith(readablePrefix)).length
        === READABLE_CONTAINER_SNAPSHOTS.length);

  // ── AND THE LIST IS THE WHOLE TREE'S, WHICH THE `existsSync` ARM CANNOT SAY ────────
  //
  // The list is written down rather than globbed on purpose, and the reason at its
  // declaration is sound: a glob aimed at one directory missed three of the six, and the
  // `existsSync` arm above makes a MOVED file fail loudly instead of quietly shrinking
  // the population. But that covers one direction only. A snapshot ADDED to the tree and
  // not added to the list is invisible to both arms — the list still has six, all six
  // still exist, and the new one is simply not in the corpus every sweep below reads.
  // The claim this block makes ("no committed row …") is about the tree, so the list has
  // to be checked against the tree.
  //
  // `git ls-files` and not a directory walk, because the claim is about what is
  // COMMITTED: a walk would also see the snapshot the live follower writes into
  // `client/fixtures/chain/` on a developer's machine and turn this red over a file
  // nobody committed. `ci/test/client-sdk-boundary.sh` enumerates its own population the
  // same way and for the same reason. A `git` that cannot answer is a FAILURE here, not
  // a skip — an enumeration that could not run is not an enumeration that found nothing.
  const ls = spawnSync('git', ['-C', root, 'ls-files', '*snapshot.json'],
                       { encoding: 'utf8' });
  ck('the tree can be enumerated, so the comparison below is not vacuous',
     ls.status === 0 && `${ls.stdout}`.trim().length > 0);
  const onDisk = `${ls.stdout}`.split('\n').map((s) => s.trim()).filter(Boolean).sort();
  const listed = [...ALL_COMMITTED_SNAPSHOTS].sort();
  const unlisted = onDisk.filter((p) => !listed.includes(p));
  ck(`every committed snapshot is IN the list — ${onDisk.length} on disk, `
     + `${listed.length} listed${unlisted.length ? `, unlisted: ${unlisted.join(', ')}` : ''}`,
     unlisted.length === 0);

  const unevidenced = [];
  let bodyUnavailable = 0;
  let rows = 0;
  for (const p of all) {
    for (const t of JSON.parse(readFileSync(p, 'utf8')).transactions ?? []) {
      rows++;
      if (t.refusalReason !== 'body-unavailable') continue;
      bodyUnavailable++;
      if (!storeWasAskedAndSaidNoBody(t)) {
        unevidenced.push(`${p}: ${t.txHash} claims body-unavailable (PERMANENT) with `
          + `storeOutcome ${JSON.stringify(t.storeOutcome ?? null)} — the store was never `
          + `asked, so the member's second clause was never established`);
      }
    }
  }
  ck(`the sweep is not vacuous — ${rows} committed row(s) read`, rows > 900);
  ck(`no row claims \`body-unavailable\` without the store's own answer beside it `
     + `(${bodyUnavailable} row(s) carry the member)`, unevidenced.length === 0);
  if (unevidenced.length) console.error(`    ${unevidenced.slice(0, 5).join('\n    ')}`);

  // MUTATION: the sweep's own predicate, driven against the shape 912 rows had. A sweep
  // that reported zero over a clean corpus and would also report zero over a dirty one is
  // the check reading `return true`.
  const asShipped = { txHash: '0xdead', blockNumber: 63620, outcome: 'pruned',
                      firstInBlock: true, bodyRetained: false,
                      refusalReason: 'body-unavailable',
                      reason: 'The node still serves this transaction\'s effects but no '
                        + 'longer serves its body … it can no longer be re-executed.' };
  bite('mutation: a row in the shape all 912 were committed in is CAUGHT by the predicate '
       + 'this sweep uses', !storeWasAskedAndSaidNoBody(asShipped));
  ck('control: the same row with the store\'s 404 recorded on it is accepted, so the '
     + 'predicate is not simply refusing the member',
     storeWasAskedAndSaidNoBody({ ...asShipped, storeOutcome: 'absent' }));
  // And the three answers that establish the clause are the three that mean "the store
  // spoke about this key and holds no body". `unavailable` is NOT one: a 503 is the store
  // saying nothing at all, and folding it in here would restore the defect the
  // `body-source-unreachable` split was made to end, at the evidence layer instead.
  ck('the three store answers that establish the clause are exactly absent, truncated and '
     + 'mismatched — and `unavailable` is not among them',
     STORE_ANSWERS_MEANING_NO_BODY.length === 3
       && ['absent', 'truncated', 'mismatched']
            .every((o) => storeWasAskedAndSaidNoBody({ storeOutcome: o }))
       && !storeWasAskedAndSaidNoBody({ storeOutcome: 'unavailable' })
       && !storeWasAskedAndSaidNoBody({ storeOutcome: 'verified' }));
}

test('the producer refuses to write the permanent member without the evidence for it');
{
  // THE ROOT CAUSE, CLOSED AT THE ONLY PLACE THE MEMBER CAN BE PRODUCED. A guard in one
  // producer would be a guard a fifth producer walks around; this one is in the function
  // all of them call.
  const e = threw(() => refuseBodyUnavailable({
    blockNumber: 63620, observedAs: 'it was below the replayable window', where: 'selftest' }));
  bite('mutation: `refuseBodyUnavailable` with no store answer THROWS rather than '
       + 'publishing a permanent claim', e !== null);
  bite('…and it throws the named error rather than dying near the problem',
       e?.name === 'BodyUnavailableWithoutStoreEvidence');
  bite('…and the message says what to write instead, both ways — `not-attempted` if the '
       + 'run did not ask, `body-source-unreachable` if it could not',
       /refuseBodyNotSoughtFromStore/.test(`${e?.message}`)
         && /refuseBodySourceUnreachable/.test(`${e?.message}`));
  // A 503 is not evidence EITHER, and this is the arm that keeps the two splits from
  // collapsing into each other: `unavailable` must not buy its way into the permanent
  // member by being a `storeOutcome`.
  bite('mutation: a store answer of `unavailable` is not evidence — the store said nothing '
       + 'about this key',
       threw(() => refuseBodyUnavailable({ blockNumber: 1, observedAs: 'x',
         storeOutcome: 'unavailable', where: 'selftest' }))
         ?.name === 'BodyUnavailableWithoutStoreEvidence');
  const ok = refuseBodyUnavailable({ blockNumber: 63620, observedAs: 'it was below the window',
                                     storeOutcome: 'absent', where: 'selftest' });
  ck('control: with the store\'s 404 it returns the member, so the guard is not refusing '
     + 'the whole path', ok.refusalReason === 'body-unavailable' && ok.outcome === 'pruned');
  ck('…and the sentence it writes SAYS the store was asked and what it answered, so the '
     + 'evidence is on the page and not only in a field',
     /was asked for it on this run and answered absent/.test(ok.reason));

  // AND THE MEMBER THE FOUR PRODUCERS GET INSTEAD, whose narrative is the one this
  // repository can support: the run did not look.
  const notSought = refuseBodyNotSoughtFromStore({
    blockNumber: 63620, observedAs: 'it was already below the replayable window when this '
      + 'follower first saw it', where: 'selftest' });
  ck('`refuseBodyNotSoughtFromStore` writes `not-attempted`, which is repairable',
     notSought.refusalReason === 'not-attempted'
       && refusalDurability(notSought.refusalReason) === 'repairable');
  ck('…and its outcome stays `pruned`, because that IS what the producer observed of the '
     + 'node — the correction is to the published claim, not to the observation',
     notSought.outcome === 'pruned');
  ck('…and its sentence does NOT say the transaction can no longer be re-executed, which '
     + 'is the clause that was measured false',
     !/can no longer be re-executed/.test(notSought.reason)
       && /this run never asked it/.test(notSought.reason));

  // THE OLD CONDITION KEY IS GONE RATHER THAN LEFT AS AN ALIAS. A producer still naming the
  // one-clause condition gets `UnknownRefusalCondition` — this module's stated policy for a
  // condition it does not know — instead of the member it used to reach.
  bite('mutation: the one-clause condition key `node-no-longer-serves-body` is no longer a '
       + 'condition at all',
       threw(() => classifyRefusal({ condition: 'node-no-longer-serves-body',
                                     where: 'selftest' }))
         ?.name === 'UnknownRefusalCondition');
  ck('…and the condition that does reach the member names BOTH clauses in its own key',
     classifyRefusal({ condition: 'node-pruned-and-store-does-not-hold-it',
                       where: 'selftest' }).refusalReason === 'body-unavailable');

  // THE THREE NODE-ONLY PRODUCERS CANNOT REACH IT, checked at the import. This is the
  // cheap half and it is kept because it names WHICH file would have to change to bring
  // the defect back, which the data sweep above cannot say.
  for (const tool of ['follow-chain.mjs', 'capture-chain.mjs', 'backfill-blocks.mjs']) {
    // COMMENTS STRIPPED FIRST, and that is not a convenience. All three carry a comment
    // naming `refuseBodyUnavailable` to say why they no longer call it — which is exactly
    // the record a later reader needs — and a scan that could not tell an explanation from
    // a call would force the explanation to be deleted to make the check green. A check
    // that penalises the note about itself is a check that erases its own history.
    const code = readFileSync(new URL(`./${tool}`, import.meta.url), 'utf8')
      .replace(/^[ \t]*\/\/.*$/gm, '');
    ck(`${tool} — which talks to the node and to nothing else — neither imports nor calls `
       + `\`refuseBodyUnavailable\``, !/refuseBodyUnavailable/.test(code));
  }
  // …and the one that DOES ask the store passes the answer at every site that produces the
  // member. Counted, so a new site added without the argument is a red arm rather than a
  // silent third call.
  const rangeSrc = readFileSync(new URL('./ingest-range.mjs', import.meta.url), 'utf8');
  const calls = rangeSrc.match(/refuseBodyUnavailable\(\{/g) ?? [];
  ck(`ingest-range.mjs is the only producer that reaches the member, at ${calls.length} `
     + `site(s), and every one passes \`storeOutcome\``,
     calls.length === 2
       && (rangeSrc.match(/refuseBodyUnavailable\(\{[\s\S]{0,700}?storeOutcome: seen\.outcome/g)
           ?? []).length === 2);
}

test('the legacy classifier decides `pruned` from evidence, not from the outcome\'s name');
{
  // THE MIGRATION MAP THAT MADE THE 912. It was `FROM_OUTCOME = { pruned: 'body-unavailable',
  // … }`, a frozen literal under a comment calling the mapping exact. It is now a function
  // in `lib/refusal.mjs` — shared with the tool, for the reason `looksLikePrivateOnlyCrash`
  // is shared — and it asks the row.
  const bare = { outcome: 'pruned', txHash: '0x1', blockNumber: 63620 };
  bite('mutation: a `pruned` row with no record of the store being asked classifies as '
       + '`not-attempted`, NOT as the permanent member',
       memberForLegacyUntracedRow(bare).member === 'not-attempted');
  ck('…and the classifier says why, so a reader can check the grounds rather than the map',
     /never established/.test(memberForLegacyUntracedRow(bare).why));
  ck('control: the same row carrying the store\'s 404 classifies as `body-unavailable`, so '
     + 'the arm is a decision and not a blanket rewrite',
     memberForLegacyUntracedRow({ ...bare, storeOutcome: 'absent' }).member
       === 'body-unavailable');
  // The two that really do name their member, and the one decided by the runtime class —
  // unchanged, and asserted so this correction cannot quietly move them.
  ck('`not-first-in-block` and `not-attempted` still come from the outcome, which names '
     + 'the member in both',
     memberForLegacyUntracedRow({ outcome: 'not-first-in-block' }).member
       === 'not-first-in-block'
       && memberForLegacyUntracedRow({ outcome: 'not-attempted' }).member === 'not-attempted');
  ck('…and `refused` still comes from the runtime class the row recorded',
     memberForLegacyUntracedRow({ outcome: 'refused', refusal: 'MissingContractArtifact' })
       .member === 'artifact-unresolvable'
       && memberForLegacyUntracedRow({ outcome: 'refused', refusal: 'unknown' }).member
            === 'runtime-refused');
  ck('an outcome with no rule returns null rather than a default — this tool\'s job is to '
     + 'leave nothing unclassified, and a default would hide the gap',
     memberForLegacyUntracedRow({ outcome: 'something-else' }).member === null);
  // AND THE TOOL USES IT. A shared classifier the migration tool does not call would be two
  // classifiers again, which is the arrangement that produced the defect.
  const migrateSrc = readFileSync(
    new URL('./migrate-refusal-reasons.mjs', import.meta.url), 'utf8');
  ck('the migration tool takes its classification from the shared function and declares no '
     + 'outcome→member literal of its own',
     /memberForLegacyUntracedRow\(t\)/.test(migrateSrc)
       && !/FROM_OUTCOME/.test(migrateSrc));
  ck('…and it corrects a WRONG member rather than only filling in blanks, asking before '
     + 'the already-classified short-circuit',
     /t\.refusalReason === 'body-unavailable'\s*\n?\s*&& !storeWasAskedAndSaidNoBody\(t\)/
       .test(migrateSrc)
       && migrateSrc.indexOf('!storeWasAskedAndSaidNoBody(t)')
            < migrateSrc.indexOf('if (isRefusalReason(t.refusalReason)) { already++'));
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// THE THREE `@1` SUBJECTS THE MIGRATION TOOL MUST NOT CONSUME
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// `@1` is not only a legacy token, it is a SHAPE THE READER HAS TO BE TESTED AGAINST:
// Data-Contract.md §3.1 rule 2 obliges a reader that accepts a token to consume every member
// that token defines, and the only way to check that obligation is to hold an artifact in
// that shape and read it. This repository has exactly three, and
// `migrate-refusal-reasons.mjs` run over the corpus with a glob would promote all three in
// one command — it did, in a review rehearsal. The reader's `@1` path would then have no
// population and the `@1` half of §5.2a's both-directions token audit would be vacuously
// true, which is a gate losing its subjects through the tool written to close it.
//
// Nothing in the tree recorded that intent, so both halves are asserted: the tool holds
// them out, and each file says why it is frozen.

test('the three `@1` subjects stay `@1`, and each one records why');
{
  const root = new URL('../../', import.meta.url).pathname;
  const migrateSrc = readFileSync(
    new URL('./migrate-refusal-reasons.mjs', import.meta.url), 'utf8');
  ck(`the tool carries an explicit hold-out list — ${HELD_OUT_PATHS.length} path(s)`,
     HELD_OUT_PATHS.length === 3
       && HELD_OUT_PATHS.every((p) => migrateSrc.includes(p)));
  ck('…and an explicit override for the day `@1` support is actually retired, so the '
     + 'hold-out is a decision and not a wall',
     /--include-held-out/.test(migrateSrc));
  const stillV1 = HELD_OUT_PATHS.filter((p) =>
    JSON.parse(readFileSync(join(root, p), 'utf8')).format
      === 'blocktracer/chain-snapshot@1');
  ck('every held-out subject is still `blocktracer/chain-snapshot@1` on disk',
     stillV1.length === 3);
  // THE SHAPES THEY CARRY ARE DIFFERENT, and that is why three are held rather than one: a
  // single `@1` subject would leave two of the three shapes with no population.
  const shapes = HELD_OUT_PATHS.map((p) => {
    const s = JSON.parse(readFileSync(join(root, p), 'utf8'));
    const rows = s.transactions ?? [];
    return { untraced: rows.filter((t) => UNTRACED_OUTCOMES.includes(t.outcome)).length,
             withMember: rows.filter((t) => typeof t.refusalReason === 'string').length,
             counts: s.counts !== undefined };
  });
  ck('one carries NO untraced rows at all, which is the simplest `@1` tree there is',
     shapes.some((s) => s.untraced === 0));
  ck('…and two carry untraced rows with NO member, which is exactly the shape `@1` permits '
     + 'and `@2` forbids — the population the reader\'s older-token path is checked on',
     shapes.filter((s) => s.untraced > 0 && s.withMember === 0).length === 2);
  // THE INTENT IS RECORDED IN THE TREE, which is what was missing. Two say so in a
  // `_comment` inside the JSON; the third cannot, because it is the live follower's output
  // byte for byte and editing it would end the property that makes it worth keeping — so
  // it says so in a sidecar beside it. Either is accepted; NEITHER is not.
  const undocumented = [];
  for (const p of HELD_OUT_PATHS) {
    const doc = JSON.parse(readFileSync(join(root, p), 'utf8'));
    const inFile = `${JSON.stringify(doc._comment ?? '')}`;
    const sidecar = join(root, p.replace(/snapshot\.json$/, 'HELD-AT-V1.md'));
    const beside = existsSync(sidecar) ? readFileSync(sidecar, 'utf8') : '';
    if (!/HELD AT blocktracer\/chain-snapshot@1/.test(inFile)
        && !/held at `blocktracer\/chain-snapshot@1`/.test(beside)) {
      undocumented.push(p);
    }
  }
  ck('each held-out subject records the intent where a reader of that file meets it — in '
     + 'its own `_comment`, or in a `HELD-AT-V1.md` beside it', undocumented.length === 0);
  if (undocumented.length) console.error(`    ${undocumented.join('\n    ')}`);
}

// ═══════════════════════════════════════════════════════════════════════════════════════
// `captureSessions`: THE HALF OF THE `captures` FIX NOTHING COVERED
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// `recount.mjs` writes `counts.captureSessions = Array.isArray(s.captures) ? s.captures.length
// : null`, and the comment above it explains at length why `null` and not `undefined`. A
// review reverted it to `(s.captures ?? []).length` — the exact half the comment is about —
// and EVERY SUITE IN THIS REPOSITORY STILL PASSED. The member appears at one site tree-wide
// and nothing read it.
//
// The mechanism is the one that produced the `l1ChainId` crash: `JSON.stringify` DROPS an
// undefined-valued key, so the reverted line does not write a wrong number, it writes NO
// KEY — and an absent count reads as a snapshot that never had one rather than as a count
// that could not be taken. That is not hypothetical: `aztec-testnet-frames`' `captures` was
// committed as a JSON OBJECT with numeric string keys, `.length` on it is `undefined`, and
// `ingest.nim` — gating on `caps.kind == JArray` — silently skipped the whole per-capture
// recorder attribution for that snapshot.
//
// So the assertion is made where the defect lives: after a round trip through JSON, which
// is the only place the difference between `null` and `undefined` becomes visible.

test('a `captures` that cannot be counted publishes `null`, and the key SURVIVES');
{
  const base = { blocks: [], transactions: [] };
  const roundTrip = (s) => { const c = { ...s }; recountSnapshot(c);
                             return JSON.parse(JSON.stringify(c)).counts; };

  // 1. THE COMMITTED SHAPE. `aztec-testnet-frames` shipped `captures` as an object.
  const asObject = roundTrip({ ...base, captures: { 0: { at: 'x' }, 1: { at: 'y' } } });
  bite('mutation: a `captures` committed as a JSON OBJECT counts as `null` — not countable '
       + '— rather than as a number', asObject.captureSessions === null);
  bite('…and the key is STILL THERE after a JSON round trip, which is the whole difference '
       + 'between `null` and `undefined` and the mechanism behind the `l1ChainId` crash',
       Object.prototype.hasOwnProperty.call(asObject, 'captureSessions'));

  // 2. AND AN ABSENT `captures`, which the reverted line scores as a confident zero.
  const absent = roundTrip({ ...base });
  bite('mutation: an ABSENT `captures` is `null` and not `0` — "no sessions were recorded" '
       + 'and "this is not countable" are different facts', absent.captureSessions === null);
  bite('…and it too survives the round trip rather than vanishing from the tally',
       Object.prototype.hasOwnProperty.call(absent, 'captureSessions'));

  // 3. THE CONTROL. A real `captures` array still counts, so none of the above is satisfied
  //    by a member that is always `null`.
  const real = roundTrip({ ...base, captures: [{ at: 'a' }, { at: 'b' }, { at: 'c' }] });
  ck('control: an ARRAY of three capture sessions still counts as 3',
     real.captureSessions === 3);
  ck('…and an EMPTY array counts as 0, which is a measurement and not an absence — the one '
     + 'value the reverted line and this one agree on, stated so the split is visible',
     roundTrip({ ...base, captures: [] }).captureSessions === 0);

  // 4. AND THIS REPOSITORY'S OWN CAPTURES ARE ASKED THE SAME QUESTION. The arms above run
  //    over rows this file built; this is the population.
  //
  //    SCOPED TO THE CAPTURES, AND THE SCOPE IS THE POINT RATHER THAN A CONVENIENCE.
  //    `captureSessions` is written by `tools/chain/lib/recount.mjs` and read by NOTHING:
  //    it is not in §5's census, no reader consumes it, and `snapshot-contract.json`
  //    records it as producer-internal. So it is a rule about OUR producer's output, not
  //    about a conforming snapshot — and when this sweep first ranged over every committed
  //    snapshot it failed the conformance kit's own template trees, which are hand-authored
  //    to be exactly what §5 asks for and nothing more. That direction of failure is worse
  //    than it looks: a gate that requires a member §5 does not name makes §5 an incomplete
  //    statement of the contract, which is the defect the member census exists to remove. The rule is
  //    right, its subject was wrong, and the subject is now said out loud.
  const root = new URL('../../', import.meta.url).pathname;
  const missing = [];
  for (const p of OWN_CAPTURE_SNAPSHOTS) {
    const s = JSON.parse(readFileSync(join(root, p), 'utf8'));
    if (s.counts === undefined) continue;   // `@1` subjects predate the tally — §5.2 scopes
                                            // the reconciliation to `@2`.
    if (!Object.prototype.hasOwnProperty.call(s.counts, 'captureSessions')) missing.push(p);
  }
  ck('every capture THIS REPOSITORY\'S OWN PRODUCERS wrote that publishes a `counts` '
     + 'publishes a `captureSessions` in it, present rather than dropped — a hand-authored '
     + `snapshot is not asked for a member §5 does not name (${OWN_CAPTURE_SNAPSHOTS.length} `
     + `capture(s), ${KIT_TEMPLATE_SNAPSHOTS.length} template(s) out of scope)`,
     missing.length === 0);
  if (missing.length) console.error(`    ${missing.join('\n    ')}`);

  // …AND THE SCOPE IS NOT VACUOUS. A population of zero satisfies "none is missing", and a
  // scoping edit is exactly the change that can empty one. Measured here: how many of the
  // captures actually reach the arm above, and that the exempt trees really are short of
  // the member — so the exemption is doing work rather than covering nothing.
  const inScope = OWN_CAPTURE_SNAPSHOTS
    .filter((p) => JSON.parse(readFileSync(join(root, p), 'utf8')).counts !== undefined);
  ck(`…and that sweep has subjects — ${inScope.length} of ${OWN_CAPTURE_SNAPSHOTS.length} `
     + 'captures publish a `counts` and are therefore asked', inScope.length >= 3);
  const templatesCarrying = KIT_TEMPLATE_SNAPSHOTS.filter((p) => {
    const c = JSON.parse(readFileSync(join(root, p), 'utf8')).counts;
    return c !== undefined && Object.prototype.hasOwnProperty.call(c, 'captureSessions');
  });
  ck('…and the exempted template trees are short of the member, so the exemption is what '
     + `keeps them conforming rather than a no-op — ${templatesCarrying.length} of `
     + `${KIT_TEMPLATE_SNAPSHOTS.length} carry it`, templatesCarrying.length === 0);
}

/** How many suites the `chain-selftest` registry below holds, set by the arm that owns it.
 *
 *  This file's OWN expected count depends on it: the registry arm spends exactly one
 *  assertion per suite (the one that reads that suite's declared count), so `expectCount`
 *  at the end of the file is `BASE_ARMS + registeredSuites`. Registering a suite therefore
 *  never edits this file's `BASE_ARMS`, its CI step's comment, or any shared total. `NaN`
 *  until the arm runs, so an arm that never reached its registry fails the count. */
let registeredSuites = NaN;

test('every chain selftest is registered, and each one\'s declared count is its CI step\'s');
{
  // ── WHAT THIS ARM USED TO CHECK, AND WHY IT NO LONGER DOES ─────────────────────────────
  //
  // `chain-selftest`'s Justfile header used to state every suite's count and their sum as
  // one hand-summed line, and this arm checked it term by term: the suite word against the
  // term count, the terms against the suites' own declarations in recipe order, and the
  // arithmetic. That closed the drift — the line had been wrong three times, always a copy
  // that nobody re-read — but it left ONE line every branch adding an assertion to ANY
  // suite had to edit, so any two such branches conflicted on it. The line is gone. What
  // it was checked against, each suite's own declared count, is still checked below
  // against that suite's own `ci.yml` step, which only that suite's branch edits. The sum
  // is PRINTED rather than stored, and a stored total coming back is a red.
  // `git log -p -S'counted assertions' -- Justfile` is the line's history.
  //
  // THE DECLARATIONS ARE IN SEVERAL DIFFERENT PATTERNS, which is why each row has its own
  // regex rather than one generic sweep. A generic regex over the phrasings is the
  // false-green this file exists to refuse: it would silently match most of them and score
  // the rest as absent. If a suite rephrases its declaration this arm goes RED, which is
  // correct — the declaration moved, and a checker that guessed where it went would be
  // back to reading prose.
  const declared = [
    ['replay-selftest.mjs', /^\s*expectCount\((\d+)\);/m],
    ['check-chain-compat-selftest.mjs', /asserted !== (\d+)\) \{/],
    ['freeze-snapshot-selftest.mjs', /asserted !== (\d+)\) \{/],
    ['watch-chain-selftest.sh', /"\$asserted" -ne (\d+) \]/],
    ['calltrace-fold-selftest.mjs', /asserted !== (\d+)\) \{/],
    ['backfill-bodies-selftest.mjs', /asserted !== (\d+)\) \{/],
    // In the recipe since 57bb8232 and missing here until it was found by the arm below:
    // the recipe ran it, and nothing counted it.
    ['aztec-network-config-selftest.mjs', /^const DECLARED = (\d+);/m],
    // THIS FILE. Its term is its `BASE_ARMS`, the part of its count that does not grow with
    // this registry; it also spends one assertion per row here (see `registeredSuites`).
    ['refusal-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    ['coverage-contiguity-selftest.mjs', /asserted !== (\d+)\) \{/],
    ['identifier-encoding-selftest.mjs', /asserted !== (\d+)\) \{/],
    ['object-set-selftest.mjs', /asserted !== (\d+)\) \{/],
    ['snapshot-contract-selftest.mjs', /asserted !== (\d+)\) \{/],
    // THE FIFTH PATTERN, and it is a different shape for a reason rather than by accident.
    // `chain-health-selftest` runs a different number of arms in each of two host
    // configurations — the container reader `ct-print` is present or it is not — so it declares
    // a host-independent BASE plus one figure per configuration, and checks the base plus the
    // configuration it actually ran in. The term below, and CI's copy of it, are the
    // BASE: the only one of the three figures that is the same on every host, and
    // therefore the only one a static cross-check can state.
    ['chain-health-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    ['yield-method-selftest.mjs', /asserted !== (\d+)\) \{/],
    // The census comparator now tests its controlled positive cases without a
    // reader, because the real committed population is empty. BASE_ARMS is its
    // complete host-independent total, including the real empty-population base.
    // Its separately counted actual-reader integration runs with the compatible
    // producer/reader environment and is not part of this host-independent sum.
    ['ct-corpus-census-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // THE THIRD SUITE IN PATTERN FIVE. `eth-rpc-transcript-selftest` declares a
    // `BASE_ARMS` like the two above, but for a different reason: it has no host
    // configurations at all — every arm is offline and needs only node — so the base IS
    // the total. The spelling is shared because the cross-check reads a spelling and not
    // a rationale, and a fourth pattern for a figure that is already stated in the third
    // would be a pattern per suite.
    // READ FROM `DECLARED_ARMS` AND NOT `BASE_ARMS`, because that suite's `BASE_ARMS`
    // is now an EXPRESSION — `20 + 10 * INPUT_SETS.length`, since Sepolia joined its
    // input sets — and this cross-check reads source text rather than evaluating it. It
    // matched nothing and read NaN, which failed three arms here and would otherwise have
    // quietly excused the copy of the figure the Justfile then held, which was stale by ten.
    ['eth-rpc-transcript-selftest.mjs', /^const DECLARED_ARMS = (\d+);/m],
    // THE FOURTH SUITE IN PATTERN FIVE, for the third suite's reason: no host
    // configurations, so its `BASE_ARMS` is its total.
    ['eth-regen-check-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // THE FIFTH SUITE IN PATTERN FIVE: the Flow producer's facts, offline, so its
    // `BASE_ARMS` is its total.
    ['flow-producer-facts-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // The Flow conformance fixture's cases, offline, so its `BASE_ARMS` is its total.
    ['flow-awkward-cases-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // The era expectation's judge, offline, so its `BASE_ARMS` is its total.
    ['era-analysis-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // The Sui producer's offline suite. Its literal is what ran plus what a platform skipped
    // by name (the arms that bind 127.0.0.2, on darwin), so it is read in that spelling.
    ['sui-producer-selftest.mjs', /asserted \+ skipped !== (\d+)\) \{/],
    // The Starknet producer's offline suite, which states its figure as a constant.
    ['starknet-producer-selftest.mjs', /^const DECLARED = (\d+);/m],
    // The Solana producer's offline suite: no host configurations, so `BASE_ARMS` is its total.
    ['solana-producer-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // DEL-7's two verification entries, both in pattern five for the third suite's reason:
    // no host configurations, so each `BASE_ARMS` is its total. `abstraction-consumers`
    // spawns the five producers but needs nothing but node to do it.
    ['abstraction-consumers-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    ['classification-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // The Aptos producer's offline suite, in the commonest pattern.
    ['aptos-producer-selftest.mjs', /asserted !== (\d+)\) \{/],
    // Recorder-Solana CXP-SOL-5's depth-yield accounting and classifier, offline, so its
    // `BASE_ARMS` is its total.
    ['sol-depth-yield-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // THE INGEST-TO-SITE JOIN'S REFUSALS, offline, so its `BASE_ARMS` is its total.
    // Listed here because it was not listed anywhere: the suite shipped with no entry
    // in this registry, no `ci.yml` step and no line in the recipe body, so it never
    // ran — and this list was a hard-coded set rather than a directory sweep, which is
    // exactly why nothing went red. (The registry arm now also sweeps the directory.)
    // A converter whose refusals are untested publishes a snapshot with an invented
    // `tip` or a `prestateStrategy` of "unknown", which ingests, publishes, and is wrong
    // in a way no reader of the site can detect.
    ['snapshot-from-ingest-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // THE TIP-FOLLOWER'S REFUSALS, offline, so its `BASE_ARMS` is its total. The two
    // that matter are about one measured hazard: BOTH Aztec networks were restarted
    // after this project captured them (`tools/chain/retired-networks.json`), so a
    // follower that reads "head below the highest covered height" as "nothing to do"
    // files a new rollup's blocks into a generation whose height map belongs to the
    // retired one — every object well-formed, the pointer agreeing with the map, and
    // the map a lie about which chain it holds.
    ['follow-to-tip-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // THE SITE PATH'S TERMS GATE AND THE HISTORY BACKFILL, offline (stub HTTP on
    // loopback), so its `BASE_ARMS` is its total. Chain-Data-Ingestion §4.8 and §6.2 ⑤.
    ['site-publish-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // THE DAILY FULL STORE-BODY RE-VERIFY AND ITS READ-BACK, offline (a stub verifier), so its
    // `BASE_ARMS` is its total. Chain-Data-Ingestion §6.2 ③b.
    ['reverify-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // THE ONE-TIME REMAKE OF A CHAIN'S RE-DECIDED SETS, offline (stand-in converters), so its
    // EXPECTED is its total. Chain-Data-Ingestion §6.2 ⑥.
    ['remake-redecided-sets-selftest.mjs', /^const EXPECTED = (\d+);/m],
    // WHETHER A VISITOR'S SEARCH FINDS WHAT WAS PUBLISHED, against a server on the loopback, so its
    // EXPECTED is its total. Search-And-Routing §5.
    ['search-served-selftest.mjs', /^const EXPECTED = (\d+);/m],
    ['known-options-selftest.mjs', /^const EXPECTED = (\d+);/m],
    // THE RE-DECIDE WHEN A CONVERSION IS REFUSED, offline (no node, no runtime), so its EXPECTED
    // is its total. Chain-Data-Ingestion §6.2 ⑥.
    ['redecide-conversion-selftest.mjs', /^const EXPECTED = (\d+);/m],
    // THE FOLLOWER'S FINALITY RE-CHECK, offline (the node is a function). Its EXPECTED is
    // its total, the source mutant included. Issue 2026-12-16 (orphaned reorged blocks).
    ['follower-finality-selftest.mjs', /^const EXPECTED = (\d+);/m],
    // THE EVM INSTANCE SET AND ITS IDENTITIES, offline, so its `BASE_ARMS` is its total.
    // Recorder-EVM CXP-EVM-1 (Arbitrum Sepolia declared, 2026-12-18).
    ['eth-producer-facts-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // THE REPLAY-NODE DECLARATION and THE BODY PROXY'S INTERIM CROSS-CHECK, both offline,
    // so each `BASE_ARMS` is its total. Both ran only from their own recipes, listed below
    // as run elsewhere, until their counts were carried in CI.
    ['node-trust-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    ['body-proxy-crosscheck-selftest.mjs', /^const BASE_ARMS = (\d+);/m],
    // THE ONE ROW WITH AN INVOCATION OF ITS OWN. `rerecord-snapshot-selftest.mjs` is not a
    // program but a module `rerecord-snapshot.mjs` imports under `--selftest`, so the row is
    // keyed by the FILE (that is what the directory sweep finds, and where the count is
    // declared) and carries a third element: the command the recipe and `ci.yml` run,
    // which is what their checks below match. Offline, with a stub driver.
    ['rerecord-snapshot-selftest.mjs', /^const BASE_ARMS = (\d+);/m, 'rerecord-snapshot.mjs --selftest'],
  ];
  registeredSuites = declared.length;
  // What the recipe and `ci.yml` run for a row: `tools/chain/<this>`. The file itself unless
  // the row names an invocation.
  const runOf = ([file, , run]) => run ?? file;

  // The `tools/chain/*-selftest.{mjs,sh}` files DELIBERATELY not in `chain-selftest`, each
  // with the command text that runs it instead. The sweep below requires every selftest
  // file to be in exactly one of this list and `declared`, so a new suite nobody
  // registered — or one dropped from both the registry and the recipe — is a red, not a
  // test that silently never runs. And each entry's invoker must appear on a command line
  // of the Justfile or `ci.yml`, so this list cannot account for a suite nothing runs.
  // Adding to this list is a decision; say why.
  const SELFTESTS_RUN_ELSEWHERE = [
    // Needs a built chain runtime (`--runtime`): `just body-proxy-selftest <runtime>` and
    // its own `ci.yml` step, after the runtime is built.
    ['body-proxy-selftest.mjs', 'tools/chain/body-proxy-selftest.mjs'],
    // Needs the v6 chain runtime (`--runtime`): its proofs use the runtime's own hashers.
    // `just pruned-second-node-selftest <runtime>` and its own `ci.yml` step.
    ['pruned-second-node-selftest.mjs', 'tools/chain/pruned-second-node-selftest.mjs'],
    // Needs the current and a stale chain runtime: `just body-recheck-selftest` and its
    // own `ci.yml` step.
    ['body-recheck-selftest.mjs', 'tools/chain/body-recheck-selftest.mjs'],
    // Only suites that need something `chain-selftest`'s job lacks belong here. A suite that
    // is offline and needs only node is registered in `declared` instead, with its count in
    // its own `ci.yml` step: `node-trust`, `body-proxy-crosscheck` and `rerecord-snapshot`
    // were listed here, run only by their own recipes, until they were moved there.
    // The publish-safety suites, run by `just publish-safety-selftest`. check-served-trees needs the dev
    // shell (it builds its helper against the trace-format library), which this job lacks.
    // The other three are offline and need only node, so they belong in `declared` with a
    // count in their own `ci.yml` step; that is a workflow change, which waits for its own
    // review, so until it lands they are listed here with the recipe that runs them.
    ['check-served-trees-selftest.mjs', 'tools/chain/check-served-trees-selftest.mjs'],
    ['follow-to-tip-raced-selftest.mjs', 'tools/chain/follow-to-tip-raced-selftest.mjs'],
    ['frozen-bundles-selftest.mjs', 'tools/chain/frozen-bundles-selftest.mjs'],
    ['release-rederive-selftest.mjs', 'tools/chain/release-rederive-selftest.mjs'],
    // The scratch attestation's guard compiles every production entry point with the
    // trace-format library on the path, so it needs the dev shell too.
    ['scratch-attestation-guard-selftest.mjs', 'tools/chain/scratch-attestation-guard-selftest.mjs'],
    // Offline and node only. ci.yml runs it in its own step, and `just publish-safety-selftest`
    // runs it too.
    ['publish-invocations-selftest.mjs', 'tools/chain/publish-invocations-selftest.mjs'],
    // Builds the production ingest (`nim`, the dev shell) to show it never reads a
    // sidecar marked synthetic; `just publish-safety-selftest` runs it.
    ['synthetic-sidecar-production-selftest.mjs', 'tools/chain/synthetic-sidecar-production-selftest.mjs'],
    // The Linux-only rule for chain data builds both entry points with the decoder.
    ['chain-data-host-selftest.mjs', 'tools/chain/chain-data-host-selftest.mjs'],
    // The pinned-release binding tool: its suite re-derives FeeJuice from the release
    // tarball, which the dev shell exports ($BT_PROTOCOL_CONTRACTS_53_TGZ).
    ['bind-pinned-records-selftest.mjs', 'tools/chain/bind-pinned-records-selftest.mjs'],
    // The loopback transcript endpoint: offline and node only, so it belongs in `declared`
    // with a count in its own `ci.yml` step once that workflow change is reviewed.
    ['transcript-endpoint-selftest.mjs', 'tools/chain/transcript-endpoint-selftest.mjs'],
    // The one-deploy excuse's suite: offline and node only, run by `just publish-safety-selftest`.
    // It belongs in `declared` with a count in its own `ci.yml` step once that workflow
    // change is reviewed.
    ['served-trees-excuse-selftest.mjs', 'tools/chain/served-trees-excuse-selftest.mjs'],
  ];
  const terms = [];
  for (const [file, re] of declared) {
    const src = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    const m = re.exec(src);
    ck(`${file} declares its own assertion count${m ? ` — ${m[1]}` : ''}`, m !== null);
    terms.push(m ? Number(m[1]) : NaN);
  }
  // THE SUM, PRINTED AND NOT STORED. Informative only: it is the figure the deleted header
  // used to carry. This file's own term is its `BASE_ARMS`; it also spends one assertion
  // per registered suite, which is added here so the printed figure is what actually ran.
  console.error(`    ${declared.length} suites; their declared counts sum to `
    + `${terms.reduce((a, b) => a + b, 0) + declared.length} assertions `
    + `(refusal-selftest's term is its base, plus ${declared.length} — one per suite)`);
  const justfile = readFileSync(new URL('../../Justfile', import.meta.url), 'utf8');
  const ciText = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

  // ── NO STORED TOTAL MAY COME BACK ──────────────────────────────────────────────────────
  //
  // Neither the Justfile nor `ci.yml` may hold a figure stated as `N counted assertions`,
  // or a sum of three or more terms with its result (`a + b + c = d`). Either is the
  // shared line this arm was rewritten to remove, and nothing would check it.
  const storedTotals = [];
  for (const [name, text] of [['Justfile', justfile], ['ci.yml', ciText]]) {
    for (const re of [/\b\d+ counted assertions\b/g, /\b(?:\d+ \+ ){2,}\d+ = \d+/g]) {
      for (const hit of text.match(re) ?? []) storedTotals.push(`${name}: \`${hit}\``);
    }
  }
  ck(`no stored assertion total in the Justfile or ci.yml — ${storedTotals.length} found`,
     storedTotals.length === 0);
  if (storedTotals.length) console.error(`    ${storedTotals.join('\n    ')}`);

  // ── EVERY SELFTEST FILE IS EITHER REGISTERED OR DELIBERATELY ELSEWHERE ────────────────
  //
  // The registry is a hand-written list, and a list cannot notice a file that was never
  // added to it: `snapshot-from-ingest-selftest` once shipped with no registry entry, no
  // CI step and no recipe line, and never ran. So the directory is swept, and every
  // `*-selftest.mjs` / `*-selftest.sh` must be in exactly one of the two lists.
  const chainDir = dirname(new URL(import.meta.url).pathname);
  const onDisk = readdirSync(chainDir).filter((f) => /-selftest\.(?:mjs|sh)$/.test(f)).sort();
  const registered = new Set(declared.map(([f]) => f));
  const elsewhere = new Set(SELFTESTS_RUN_ELSEWHERE.map(([f]) => f));
  // ANTI-VACUITY: a sweep that found nothing would pass the next arm over an empty set.
  ck(`the directory sweep finds the registered suites — ${onDisk.length} selftest file(s) `
     + `for ${registered.size} registered`, onDisk.length >= registered.size && registered.size > 0);
  const unregistered = onDisk.filter((f) => !registered.has(f) && !elsewhere.has(f));
  ck(`every tools/chain selftest is registered or listed as run elsewhere — `
     + `${unregistered.length} unaccounted for${unregistered.length ? `: ${unregistered.join(', ')}` : ''}`,
     unregistered.length === 0);
  const staleElsewhere = SELFTESTS_RUN_ELSEWHERE
    .filter(([f]) => !onDisk.includes(f) || registered.has(f)).map(([f]) => f);
  ck(`…and the run-elsewhere list names only files that exist and are not registered — `
     + `${staleElsewhere.length} stale${staleElsewhere.length ? `: ${staleElsewhere.join(', ')}` : ''}`,
     staleElsewhere.length === 0);
  // …AND SOMETHING ACTUALLY RUNS EACH OF THEM. "Run elsewhere" is a claim, so it is
  // checked: the entry's invoker must appear on a command line — a Justfile recipe line
  // (indented, not a comment) or a `ci.yml` line that is neither a comment nor a step's
  // `- name:`, which covers both `run:` lines and the continuation lines of a `run: |`
  // block. Mentioning a suite in prose does not run it.
  const commandLines = [
    ...justfile.split('\n').filter((l) => /^[ \t]+\S/.test(l) && !/^[ \t]*#/.test(l)),
    ...ciText.split('\n').filter((l) => !/^\s*#/.test(l) && !/^\s*- name:/.test(l)),
  ];
  const unrun = SELFTESTS_RUN_ELSEWHERE
    .filter(([, invoker]) => !commandLines.some((l) => l.includes(invoker))).map(([f]) => f);
  ck(`…and every run-elsewhere suite is invoked by a Justfile recipe or a ci.yml step — `
     + `${unrun.length} with no invoker${unrun.length ? `: ${unrun.join(', ')}` : ''}`,
     unrun.length === 0);

  // ── AND THE RECIPE BODY, WHICH IS THE THING THAT ACTUALLY RUNS ────────────────────
  //
  // The registry and the directory sweep above are descriptions; the recipe body is what
  // executes. When this arm still checked a Justfile header, the header and the registry
  // were for a while compared only to EACH OTHER, so a ninth invocation added to the body
  // with both left alone kept them consistent at eight while nine suites ran, and the
  // ninth's declared count was verified by nobody — the description was checked against a
  // description.
  //
  // So the body is parsed and matched against the registry's filenames, IN ORDER: the
  // recipe runs them in that order and a reader matches a suite's count to it by position.
  const recipe = /^chain-selftest:\n((?:[ \t]+.*\n)+)/m.exec(justfile);
  ck('the `chain-selftest` recipe body is found in the Justfile', recipe !== null);
  const bodyLines = recipe ? recipe[1].split('\n').filter((l) => l.trim() !== '') : [];
  // EVERY body line must parse as an invocation, and a line this pattern does not
  // recognise is counted as UNPARSED rather than skipped. Skipping is exactly how a ninth
  // suite spelled some other way — `npx`, a `cd &&`, a shell `for` loop — would stay
  // invisible to a matcher that only collected the lines it liked.
  const invoked = [];
  const unparsed = [];
  for (const line of bodyLines) {
    // An indented `#` line is a shell comment `just` hands straight to sh; it
    // cannot run a suite, so it is skipped rather than counted unparsed. This is
    // the ONE exception, and it is narrow on purpose: a gate that reddens on a
    // harmless edit is a gate someone weakens.
    if (/^[ \t]*#/.test(line)) continue;
    // A path, then optionally `--flag`s: the one row that names an invocation of its own
    // (`rerecord-snapshot.mjs --selftest`) is run that way. Anything else after the path
    // is still unparsed, and a flag on a row that names no invocation fails the order
    // comparison below, because the comparison is against each row's whole command.
    const inv = /^[ \t]+(?:node|bash) +tools\/chain\/(\S+(?: --[a-z][a-z-]*)*)$/.exec(line);
    if (inv) invoked.push(inv[1]); else unparsed.push(line.trim());
  }
  ck(`every line of the recipe body is a recognised suite invocation — `
     + `${bodyLines.length} line(s), ${unparsed.length} unparsed`, unparsed.length === 0);
  if (unparsed.length) console.error(`    ${unparsed.join('\n    ')}`);
  // ANTI-VACUITY. A body that parsed to NOTHING would make the order comparison below an
  // `every` over an empty array — vacuously true against an empty `declared`, and in the
  // general case the one input under which a population check reports success having
  // measured nothing. Zero invocations is a FAILURE here, stated separately so the log
  // says which of the two things went wrong.
  ck(`the recipe body parses to at least one invocation — ${invoked.length} found`,
     invoked.length > 0);
  ck(`the recipe RUNS exactly the suites the array names, in order — `
     + `[${invoked.join(', ')}] vs [${declared.map(runOf).join(', ')}]`,
     invoked.length === declared.length && invoked.every((f, i) => f === runOf(declared[i])));

  // ── AND CI'S COPY, WHICH IS A THIRD ONE OF THE SAME NUMBERS ──────────────────────
  //
  // `ci.yml` runs each of these suites as its own step, and every step's comment
  // states that suite's assertion count — in two phrasings, `N assertions` and `N
  // arms`. Those copies were read by nobody until this arm, and went stale the moment
  // two of the suites grew. They are now the ONLY copy of each suite's count outside the
  // suite, and deliberately so: each is that suite's own line, edited only by a branch that
  // changes that suite, so two branches growing two different suites never touch the same
  // line. (The Justfile header's hand-summed copy of every count, which all such branches
  // had to edit, is gone; see the top of this arm.)
  //
  // THERE WAS A FOURTH COPY, AND IT IS GONE. A summary sentence above the first of these
  // steps stated the suite count and their sum. It was deleted rather than corrected on
  // 2026-09-16, and NO VALUE OF IT IS TRANSCRIBED HERE — not even as a quotation of the
  // line that was removed. An earlier draft of this comment did quote one, and the number
  // it quoted was one the line had never held: a figure that came out of a review, went
  // into a brief, and was written into the tree twice without anybody re-reading the file
  // it claimed to quote. Three hands, one number, each trusting the previous quotation.
  // So: GIT IS THE HISTORY, and it is one command —
  //   git log -p -S'counted assertions' -- .github/workflows/ci.yml
  // — which reports every commit that changed the figure, with 4db3414 the last that
  // carried the line. A quotation in a comment is the fifth copy of the thing this arm
  // exists to stop having copies of.
  //
  // WHY DELETING IT COST NOTHING: this checker structurally could not see that copy, and
  // for two independent reasons. It bounds each step's comment to that step's own
  // `- name:`…`run:` block, and a sentence BETWEEN steps is in no such block. And the
  // shape matched below wants the number adjacent to the noun (`N assertions` / `N arms`),
  // while that sentence put a word between the two — so it would not have matched even
  // inside a block. A copy this checker cannot reach can only ever go stale unobserved.
  // Do not reintroduce a total there.
  //
  // A STEP WITH NO NUMBER, OR WITH TWO, IS A FAILURE AND NOT A SKIP. A checker that
  // quietly passed over the steps it could not read would score nine of ten and
  // report nine, which is the shape the `declared` array above exists to refuse.
  const ciLines = ciText.split('\n');
  const ciTerms = [];
  const ciProblems = [];
  for (const row of declared) {
    const [file] = row;
    const at = ciLines.findIndex((l) => /^\s*run:/.test(l) && l.includes(`tools/chain/${runOf(row)}`));
    if (at < 0) {
      ciProblems.push(`${file}: no ci.yml step runs it`);
      ciTerms.push(NaN);
      continue;
    }
    // The step's own comment block: the `#` lines between the `- name:` that opens
    // the step and the `run:` that closes it. Bounded by the step so a neighbouring
    // step's number can never be read as this one's.
    let open = at;
    while (open > 0 && !/^\s*- name:/.test(ciLines[open])) open--;
    const block = ciLines.slice(open, at).filter((l) => /^\s*#/.test(l)).join('\n');
    const hits = block.match(/\b\d+ (?:assertions|arms)\b/g) ?? [];
    if (hits.length !== 1) {
      ciProblems.push(`${file}: its ci.yml step's comment states ${hits.length} count(s) `
        + `(${hits.join(' / ') || 'none'}), expected exactly one`);
      ciTerms.push(NaN);
      continue;
    }
    ciTerms.push(Number(/\d+/.exec(hits[0])[0]));
  }
  ck(`every suite has a ci.yml step whose comment states its count exactly once — `
     + `${ciProblems.length} problem(s)`, ciProblems.length === 0);
  if (ciProblems.length) console.error(`    ${ciProblems.join('\n    ')}`);
  ck(`…and ci.yml's ${ciTerms.length} counts are the suites' own — [${ciTerms.join(', ')}] vs `
     + `[${terms.join(', ')}]`,
     ciTerms.length === terms.length && ciTerms.every((n, i) => n === terms[i]));
}

test('every tools/** suite is run by a workflow step or a recipe, or listed as an exception');
{
  // THE CHAIN SWEEP ABOVE STOPS AT `tools/chain/`. Issue 112: a suite-shaped
  // file anywhere else under `tools/` that no workflow step and no recipe
  // names is run by nobody, and nothing said so. The same idea — every suite
  // in exactly one of two lists — now ranges over the whole of `tools/**`.
  // The two lists are RUN (a command line names the file, or a declared
  // alias of it) and EXCEPTIONS (a reason, and the file must still exist).
  // A comment is not a command line.
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const suites = listToolsSuites(repoRoot);
  ck(`the tools/** sweep finds suite-shaped files — ${suites.length} found`,
     suites.length >= 50);

  const justfiles = [
    readFileSync(join(repoRoot, 'Justfile'), 'utf8'),
    readFileSync(join(repoRoot, 'client', 'Justfile'), 'utf8'),
  ];
  const workflowDir = join(repoRoot, '.github', 'workflows');
  const workflows = readdirSync(workflowDir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .map((f) => readFileSync(join(workflowDir, f), 'utf8'));
  const commandLines = commandLinesOf({ justfiles, workflows });
  ck(`command lines were collected from the Justfiles and workflows — ${commandLines.length} line(s)`,
     commandLines.length > 0);

  // Exceptions: a suite that is intentionally not invoked by a workflow step
  // or a recipe. Each entry is `[path, reason]`. An empty reason fails. A
  // path that is no longer on disk fails. A path that IS run fails, because
  // every suite belongs in exactly one of the two lists. Every suite the
  // check accepts as not run is named here with its reason.
  const TOOLS_SUITE_EXCEPTIONS = [
  ];
  ck(`suites accepted as not run — ${TOOLS_SUITE_EXCEPTIONS.length}`
     + `${TOOLS_SUITE_EXCEPTIONS.length
        ? `: ${TOOLS_SUITE_EXCEPTIONS.map(([p, r]) => `${p} (${r})`).join('; ')}`
        : ''}`,
     TOOLS_SUITE_EXCEPTIONS.every(([p, r]) => typeof p === 'string' && p.length > 0
       && typeof r === 'string' && r.trim() !== ''));

  const live = classifyToolsSuites({
    suites, commandLines, exceptions: TOOLS_SUITE_EXCEPTIONS,
  });
  ck(`every tools/** suite is run or listed as an exception — `
     + `${live.unnamed.length} unaccounted for`
     + `${live.unnamed.length ? `: ${live.unnamed.join(', ')}` : ''}`,
     live.unnamed.length === 0);
  ck(`…and no suite is both run and excepted — ${live.both.length} in both lists`
     + `${live.both.length ? `: ${live.both.join(', ')}` : ''}`,
     live.both.length === 0);
  ck(`…and every exception names a file that exists — ${live.stale.length} stale`
     + `${live.stale.length ? `: ${live.stale.join(', ')}` : ''}`,
     live.stale.length === 0);
  ck(`…and every exception states a reason — ${live.unreasoned.length} without one`
     + `${live.unreasoned.length ? `: ${live.unreasoned.join(', ')}` : ''}`,
     live.unreasoned.length === 0);

  // ── THE CHECK BITES ────────────────────────────────────────────────────
  // Mutations run in a temporary folder with a small tree of its own, so two
  // concurrent runs cannot collide and an existing checkout file cannot be
  // overwritten. An added suite nobody lists is a red. Named only in
  // `with.path`, a comment, or an artifact name, it is still a red. Named on
  // a `run:` line, it is accounted for.
  const probeRel = 'tools/lib/coverage-probe-selftest.mjs';
  const probeRoot = await mkdtemp(join(tmpdir(), 'tools-suite-probe-'));
  try {
    spawnSync('git', ['init', '-q'], { cwd: probeRoot });
    await mkdir(join(probeRoot, 'tools', 'lib'), { recursive: true });
    await mkdir(join(probeRoot, 'tools', 'journeys'), { recursive: true });
    await writeFile(join(probeRoot, '.gitignore'),
                    '/tools/journeys/.selftest-report.json\n'
                    + '/tools/journeys/.selftest-journal.json\n'
                    + '/tools/lib/ignored-selftest.mjs\n');
    await writeFile(join(probeRoot, probeRel),
                    '// coverage probe — lives only in this temporary tree\n');
    await writeFile(join(probeRoot, 'tools', 'lib', 'ignored-selftest.mjs'),
                    '// gitignored source — not a suite\n');
    await writeFile(join(probeRoot, 'tools', 'journeys', '.selftest-report.json'), '{}\n');
    await writeFile(join(probeRoot, 'tools', 'journeys', '.selftest-journal.json'), '{}\n');

    const planted = listToolsSuites(probeRoot);
    ck('the planted suite is visible to the sweep', planted.includes(probeRel));
    bite('a gitignored journey report is not a suite',
         !planted.includes('tools/journeys/.selftest-report.json')
         && !planted.includes('tools/journeys/.selftest-journal.json'));
    bite('a gitignored source file is not a suite',
         !planted.includes('tools/lib/ignored-selftest.mjs'));
    ck('a source suite in the same tree is still a suite',
       planted.includes(probeRel));

    const unlisted = classifyToolsSuites({
      suites: planted, commandLines: [], exceptions: TOOLS_SUITE_EXCEPTIONS,
    });
    bite(`an added, unlisted suite is refused — unnamed: ${unlisted.unnamed.join(', ') || 'none'}`,
         unlisted.unnamed.includes(probeRel));

    const commented = commandLinesOf({
      justfiles: [`# node ${probeRel}\n`],
      workflows: [`
jobs:
  x:
    steps:
      - name: hold
        # node ${probeRel}
        run: echo hi  # node ${probeRel}
`],
    });
    const commentOnly = classifyToolsSuites({
      suites: planted, commandLines: commented, exceptions: TOOLS_SUITE_EXCEPTIONS,
    });
    bite('the same suite named in a comment only is still refused',
         commentOnly.unnamed.includes(probeRel));

    const withPath = commandLinesOf({
      justfiles: [],
      workflows: [`
jobs:
  x:
    steps:
      - uses: actions/upload-artifact@v4
        with:
          name: reports
          path: ${probeRel}
`],
    });
    bite('a suite named only in with.path is not run',
         classifyToolsSuites({
           suites: planted, commandLines: withPath, exceptions: TOOLS_SUITE_EXCEPTIONS,
         }).unnamed.includes(probeRel));

    const artifactName = commandLinesOf({
      justfiles: [],
      workflows: [`
jobs:
  x:
    steps:
      - uses: actions/upload-artifact@v4
        with:
          name: ${probeRel}
          path: dist
`],
    });
    bite('a suite named only as an artifact name is not run',
         classifyToolsSuites({
           suites: planted, commandLines: artifactName, exceptions: TOOLS_SUITE_EXCEPTIONS,
         }).unnamed.includes(probeRel));

    const named = commandLinesOf({
      justfiles: [`coverage-probe:\n    node ${probeRel}\n`],
      workflows: [],
    });
    const listed = classifyToolsSuites({
      suites: planted, commandLines: named, exceptions: TOOLS_SUITE_EXCEPTIONS,
    });
    ck('listed on a command line, the planted suite passes',
       !listed.unnamed.includes(probeRel) && listed.both.length === 0);

    const runNamed = commandLinesOf({
      justfiles: [],
      workflows: [`
jobs:
  x:
    steps:
      - run: node ${probeRel}
`],
    });
    ck('a suite named on a run: line is run',
       suiteIsRun(probeRel, runNamed));

    const nodeCheckOnly = commandLinesOf({
      justfiles: [],
      workflows: [`
jobs:
  x:
    steps:
      - run: node --check ${probeRel}
      - run: node -c ${probeRel}
      - run: echo ${probeRel}
      - run: node tools/other.mjs ${probeRel}
`],
    });
    bite('node --check, echo, or passing the suite as an argument to another script is not a run',
         classifyToolsSuites({
           suites: planted, commandLines: nodeCheckOnly, exceptions: TOOLS_SUITE_EXCEPTIONS,
         }).unnamed.includes(probeRel));

    const directExec = commandLinesOf({
      justfiles: [],
      workflows: [`
jobs:
  x:
    steps:
      - run: ./${probeRel}
`],
    });
    ck('direct execution of the suite script itself counts as a run',
       suiteIsRun(probeRel, directExec));

    const stepEnvMetadata = commandLinesOf({
      justfiles: [],
      workflows: [`
jobs:
  x:
    steps:
      - run: |
          echo hi
        env:
          UNUSED_PATH: ${probeRel}
`],
    });
    bite('step metadata (env:) beside a block run: does not enter the command text',
         classifyToolsSuites({
           suites: planted, commandLines: stepEnvMetadata, exceptions: TOOLS_SUITE_EXCEPTIONS,
         }).unnamed.includes(probeRel));

    const blockHeaderComment = commandLinesOf({
      justfiles: [],
      workflows: [`
jobs:
  x:
    steps:
      - run: | # shell commands
          node ${probeRel}
`],
    });
    ck('a YAML block-header comment on run: | # ... still runs its body',
       suiteIsRun(probeRel, blockHeaderComment));

    const storedEncodingCheckOnly = commandLinesOf({
      justfiles: justfiles.map((t) => t.replaceAll(
        'node tools/lib/stored-encoding-selftest.mjs',
        'node --check tools/lib/stored-encoding-selftest.mjs',
      )),
      workflows: workflows.map((t) => t.replaceAll(
        'node tools/lib/stored-encoding-selftest.mjs',
        'node --check tools/lib/stored-encoding-selftest.mjs',
      )),
    });
    bite('replacing stored-encoding invocations with node --check leaves it unaccounted for',
         classifyToolsSuites({
           suites, commandLines: storedEncodingCheckOnly, exceptions: TOOLS_SUITE_EXCEPTIONS,
         }).unnamed.includes('tools/lib/stored-encoding-selftest.mjs'));

    const stale = classifyToolsSuites({
      suites: planted,
      commandLines: [],
      exceptions: [...TOOLS_SUITE_EXCEPTIONS,
        ['tools/lib/no-such-coverage-probe-selftest.mjs', 'planted stale exception']],
    });
    bite('an exception for a file that no longer exists is refused',
         stale.stale.includes('tools/lib/no-such-coverage-probe-selftest.mjs'));

    const blank = classifyToolsSuites({
      suites: planted,
      commandLines: [],
      exceptions: [...TOOLS_SUITE_EXCEPTIONS, [probeRel, '']],
    });
    bite('an exception with no reason is refused',
         blank.unreasoned.includes(probeRel));
  } finally {
    await rm(probeRoot, { recursive: true, force: true });
  }

  ck('the checkout was not used as the probe tree',
     !existsSync(join(repoRoot, probeRel)));

  const ciTextForSettle = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  const canary = ciTextForSettle.split(/^  visual-design-canary:\n/m)[1] ?? '';
  const canaryBody = canary.split(/^  [a-z0-9-]+:/m)[0] ?? '';
  const playwrightAt = canaryBody.indexOf('Install the pinned Playwright npm package');
  const settleAt = canaryBody.indexOf('node tools/capture/settle-selftest.mjs');
  const captureAt = canaryBody.indexOf('Full regeneration, and the named view list is covered');
  ck('the settle suite runs after Playwright is installed and before the full capture',
     playwrightAt >= 0 && settleAt >= 0 && captureAt >= 0
     && playwrightAt < settleAt && settleAt < captureAt);
}

test('a producer with no arguments prints usage instead of ingesting range 0..0');
{
  // ── WHY THIS IS A SPAWN AND NOT A SOURCE SCAN ─────────────────────────────────────
  //
  // `Number(arg('from', 0))` yields a finite `0` whether or not `--from` was passed, so
  // the guard at the top of each of these tools — whose stated job is to ask "were
  // numbers supplied" — could not ask it. `node tools/chain/ingest-range.mjs` with NO
  // ARGUMENTS therefore passed the guard and silently ingested range 0..0 against the
  // default testnet endpoint: a state directory, a range, a ledger entry and a publish
  // attempt, instead of the usage message the guard was written to print. The comment
  // above that guard said the opposite in the same breath.
  //
  // A source scan would assert the shape of the fix; this asserts the BEHAVIOUR, which
  // is the thing that was wrong. It is safe to run offline precisely because the fix
  // works — the process exits 2 before any `fetch` — so an arm that hung or reached the
  // network would itself be the failure. `--url` is pointed at a closed loopback port
  // as a second belt: if a future edit ever lets one of these past the guard with no
  // range, it fails to connect instead of touching a real endpoint.
  const guarded = [
    ['ingest-range.mjs', '--from N --to M'],
    ['backfill-blocks.mjs', '--snapshot <dir> --from N --to M'],
    ['backfill-bodies.mjs', '--from N --to M'],
  ];
  for (const [tool, wants] of guarded) {
    const r = spawnSync(process.execPath,
                        [new URL(`./${tool}`, import.meta.url).pathname,
                         '--url', 'http://127.0.0.1:1'],
                        { encoding: 'utf8', timeout: 30_000 });
    ck(`${tool} with no range exits 2 — the usage code, not a run`, r.status === 2);
    ck(`…and says what it wanted: ${wants}`,
       `${r.stderr}`.includes('usage:') && `${r.stderr}`.includes(wants));
    // AND IT DID NOT DO ANYTHING. A tool that printed usage and also wrote a state
    // directory would satisfy the two arms above and still be the defect.
    ck(`…and wrote nothing to stdout, so no report was produced`,
       `${r.stdout}`.trim().length === 0);
  }
  // THE DEFAULT IS `undefined` AND NOT `0`, which is the mechanism rather than the
  // symptom — asserted so a future edit cannot restore the `0` while leaving the
  // `Number.isFinite` guard in place and passing the arms above by accident on a
  // different path.
  for (const tool of ['ingest-range.mjs', 'backfill-blocks.mjs', 'backfill-bodies.mjs']) {
    const src = readFileSync(new URL(`./${tool}`, import.meta.url), 'utf8');
    ck(`${tool} defaults --from/--to to \`undefined\`, so absence is distinguishable `
       + `from zero`,
       /const from = Number\(arg\('from', undefined\)\)/.test(src)
         && /const to = Number\(arg\('to', undefined\)\)/.test(src));
    // …and height ZERO is still a legal request. `!from` refused it in two of the three,
    // and zero is the one height a genesis-to-tip pass starts at.
    ck(`…and its guard admits height zero`,
       /Number\.isFinite\(from\)/.test(src) && !/!from \|\|/.test(src));
  }
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//  L6 — EVERY PUBLIC TRANSACTION REPLAYS, NOT ONLY THE FIRST OF ITS BLOCK
// ═══════════════════════════════════════════════════════════════════════════════════════
//
// The milestone's blocktracer verification, by its spec name. Four claims, each with a
// control, and each control shown red by a mutation of the shipped source when this suite
// was written (the record is in the change that added it):
//
//   1. A k > 0 row REACHES THE RUNTIME. Driven end to end through `capture-chain.mjs` against
//      a stub node on loopback and a stub runtime: the stub records which transactions it was
//      asked to replay, and the k = 1 transaction must be one of them. No mock replaces any
//      blocktracer code; the two stubs stand in for the two things this repository does not
//      own and may not run here (a chain node and aztec-avm-runtime with its avm.wasm), and
//      they are as thin as the protocol allows.
//   2. The runtime's L6 classes map to NAMED members, each with its own sentence.
//   3. The re-decide set accepts `not-first-in-block` from the follower and the history and
//      still refuses every other non-replaceable member, enumerated over the closed set.
//   4. `@4` retires the member: the producer half refuses to write it and grows an older
//      file under the newest token that allows its rows; the migration promotes only an `@3`
//      file that carries none. The READER half (`@4` refused naming the row, `@1`–`@3` read
//      whole) is `tests/tchainsnapshot.nim`'s.

test('test_intra_block_rows_reach_runtime_and_redecide');
{
  const { REDECIDABLE, REDECIDE_SELECTIONS, isRedecidable } =
    await import('./lib/redecided-set.mjs');
  const { lateTxRow, windowCandidates } = await import('./lib/finality.mjs');
  const { retiredValuesFor, retiredRows, assertNoRetiredValues, formatForGrownSnapshot,
          STATED_FACTS_FORMAT } = await import('./lib/snapshot-format.mjs');
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { mkdirSync, writeFileSync, rmSync, mkdtempSync } = await import('node:fs');

  // ── 2. the runtime's classes, and their sentences ─────────────────────────────────────
  for (const cls of ['IntraBlockOverlayInconsistent', 'NoteHashReadUnanswerable',
                     'IntraBlockPredecessorsUnavailable']) {
    ck(`L6: the runtime's \`${cls}\` maps to the named member \`runtime-refused\``,
       reasonForRuntimeClass(cls) === 'runtime-refused');
  }
  // EXPLICIT, not the fallback: an unknown class reaches `runtime-refused` too, so the value
  // alone cannot show the mapping was decided. The table must name each class.
  const refusalSrc = readFileSync(new URL('./lib/refusal.mjs', import.meta.url), 'utf8');
  const table = refusalSrc.slice(refusalSrc.indexOf('const REASON_FOR_RUNTIME_CLASS'),
                                 refusalSrc.indexOf('export function reasonForRuntimeClass'));
  ck('L6: …and each is an entry of REASON_FOR_RUNTIME_CLASS, not the fallback',
     /\n  IntraBlockOverlayInconsistent: 'runtime-refused',/.test(table)
       && /\n  NoteHashReadUnanswerable: 'runtime-refused',/.test(table)
       && /\n  IntraBlockPredecessorsUnavailable: 'runtime-refused',/.test(table));
  const throwLine = (cls, msg) => `file:///x/replay.mjs:1\n${cls}: ${msg}\n    at f (x:1:1)\n`;
  const ov = decideOutcome({ code: 1, out: '', err: throwLine('IntraBlockOverlayInconsistent',
    'the intra-block overlay of block 108 for the transaction at index 2 failed 2 consistency '
    + 'check(s) (C2-last-write, C2-nullifier-delta): C2-last-write: slot 0x01 …') },
  'ct/o.ct', false, 0);
  ck('L6: an overlay refusal is a refused row under `runtime-refused`, the class as evidence',
     ov.outcome === 'refused' && ov.refusalReason === 'runtime-refused'
     && ov.refusal === 'IntraBlockOverlayInconsistent');
  ck('L6: …and its sentence names the checks that failed, not "refused with <class>"',
     /2 consistency check\(s\) \(C2-last-write, C2-nullifier-delta\)/.test(ov.reason)
     && !/refused with IntraBlockOverlayInconsistent/.test(ov.reason));
  const nh = decideOutcome({ code: 1, out: '', err: throwLine('NoteHashReadUnanswerable',
    'transaction 0x0b (block 108) read the note-hash tree at leaf index 4096, 4097 '
    + '(NOTEHASHEXISTS). The tree is append-only … no transaction before this one in its '
    + 'block placed a note hash there. REFUSING rather than reporting that replay.') },
  'ct/n.ct', false, 0);
  const nhp = decideOutcome({ code: 1, out: '', err: throwLine('NoteHashReadUnanswerable',
    'transaction 0x0b (block 108) read the note-hash tree at leaf index 4096 (NOTEHASHEXISTS). '
    + 'index 4096 holds a note hash an earlier transaction in this block emitted, but this AVM '
    + 'host cannot place a note-hash leaf. REFUSING rather than reporting that replay.') },
  'ct/p.ct', false, 0);
  ck('L6: a note-hash refusal is a refused row under `runtime-refused`, naming the leaves',
     nh.outcome === 'refused' && nh.refusalReason === 'runtime-refused'
     && nh.refusal === 'NoteHashReadUnanswerable' && /leaf 4096, 4097 of the note-hash tree/.test(nh.reason));
  ck('L6: …and a leaf the block placed but the host cannot seed is said to be that',
     /this replay host cannot place a note-hash leaf/.test(nhp.reason)
     && !/this replay host cannot place/.test(nh.reason));

  const ibp = decideOutcome({ code: 1, out: '', err: throwLine('IntraBlockPredecessorsUnavailable',
    'transaction 0x0c is at index 3 of block 108, and the state it saw is block 107\'s state PLUS '
    + 'the effects of the 3 transaction(s) before it in the same block. That view is built from '
    + 'the block body, and the body is not available: no verified block body was supplied to '
    + 'the replay. REFUSING rather than replaying against block 107 alone: …') },
  'ct/i.ct', false, 0);
  ck('L6: a narrowed predecessors refusal is `runtime-refused` with its own sentence: the body '
     + 'was not available, and the node serves it', ibp.outcome === 'refused'
     && ibp.refusalReason === 'runtime-refused' && ibp.refusal === 'IntraBlockPredecessorsUnavailable'
     && /at index 3 of block 108/.test(ibp.reason)
     && /\(no verified block body was supplied to the replay\)/.test(ibp.reason)
     && /node serves block bodies/.test(ibp.reason)
     && !/refused with IntraBlockPredecessorsUnavailable/.test(ibp.reason));

  // ── the retired sentence is gone, and no producer writes the member ───────────────────
  const reasonsSrc = readFileSync(REFUSAL_REASONS_PATH, 'utf8');
  const PRODUCERS = ['follow-chain.mjs', 'backfill-history.mjs', 'capture-chain.mjs',
                     'backfill-blocks.mjs', 'ingest-range.mjs', 'lib/finality.mjs'];
  const producerSrc = Object.fromEntries(PRODUCERS.map((f) =>
    [f, readFileSync(new URL(`./${f}`, import.meta.url), 'utf8')]));
  ck('L6: "Only the first transaction in a block can be re-executed" is said nowhere — not in '
     + 'the registry, the legacy producer or any producer',
     ![refusalSrc, reasonsSrc, ...Object.values(producerSrc)]
       .some((t) => /Only the first transaction in a block can be re-executed/.test(t)));
  ck('L6: `not-first-in-block` is REPAIRABLE, with Data-Contract §5.2\'s condition',
     refusalDurability('not-first-in-block') === 'repairable'
     && REFUSAL_REASONS['not-first-in-block'].condition.startsWith(
       'Recorded by a producer that did not apply intra-block predecessor effects; retired: '
       + 'no @4 producer writes it')
     // The intra-block overlay is cited by section and opaque plan id only.
     && REFUSAL_REASONS['not-first-in-block'].condition.includes(
       'the runtime now builds it as the intra-block overlay (Chain-Data-Ingestion.md §3.1, L6).'));
  const callers = PRODUCERS.filter((f) => /refuseNotFirstInBlock\(/.test(producerSrc[f]));
  ck(`L6: no producer calls the legacy \`refuseNotFirstInBlock\` (${callers.join(', ') || 'none'})`,
     callers.length === 0);
  // PendingReplacements.orderFirst, driven: with one pending block, every candidate comes back once.
  const orderFirstKeepsAll = await (async () => {
    const { PendingReplacements } = await import('./lib/finality.mjs');
    const pr = new PendingReplacements();
    pr.byBlock.set(106, { n: 106, listed: new Map(), rows: [] });
    const cs = [107, 106, 106, 105].map((blockNumber, i) => ({ txHash: `t${i}`, blockNumber, txIndexInBlock: i % 2 }));
    const out = pr.orderFirst(cs);
    return out.length === cs.length && new Set(out).size === cs.length && cs.every((c) => out.includes(c))
      && out[0].blockNumber === 106 && out[1].blockNumber === 106;
  })();
  ck('L6: …and the follower no longer skips index > 0, nor the capture, the range replay or '
     + 'the history backfill',
     !/if \(i !== 0\) \{/.test(producerSrc['follow-chain.mjs'])
       && !/skip: 'not-first-in-block'/.test(producerSrc['follow-chain.mjs'])
       // The follower is a long-running script with no importable selection, so its
       // replayable set is pinned by its one line: every candidate, unfiltered.
       // A replaced block's candidates go first (the swap in place); the order changes, the set does not
       // (driven below: every candidate, once).
       && /\n    const replayable = pending\.orderFirst\(candidates\);\n/.test(producerSrc['follow-chain.mjs'])
       && orderFirstKeepsAll
       // Only answers fit to be believed give candidates (lib/finality.mjs windowBlockCandidates),
       // and from a fit one it is every candidate: that function ends by returning them all.
       && /\n      candidates\.push\(\.\.\.windowBlockCandidates\(\{ knownBlocks, n, head, full, seen, opened: pending\.has\(n\) \}\)\);\n/
            .test(producerSrc['follow-chain.mjs'])
       && /\n  if \(rec && rec\.hash !== head\.hash && !opened\) return \[\];\n  return windowCandidates\(n, full, seen\);\n\}/
            .test(producerSrc['lib/finality.mjs'])
       && !/r\.bodyRetained && r\.firstInBlock/.test(producerSrc['capture-chain.mjs'])
       && !/if \(!t\.firstInBlock\) continue;/.test(producerSrc['ingest-range.mjs'])
       && !/if \(i !== 0\) \{/.test(producerSrc['backfill-history.mjs']));
  // The follower's selection itself, driven: a three-transaction block whose index 0 the
  // follower has seen contributes indexes 1 and 2, in body order, with nothing marked skipped.
  const wc = windowCandidates(108, { body: { txEffects: [{ txHash: '0x40' }, { txHash: '0x41' },
    { txHash: '0x42' }] } }, new Set(['0x40']));
  ck('L6: the follower\'s window candidates are every unseen index of the block, in body order',
     wc.map((c) => `${c.txHash}@${c.txIndexInBlock}`).join(',') === '0x41@1,0x42@2'
       && wc.every((c) => c.skip === undefined && c.blockNumber === 108));
  const late = lateTxRow(108, 1, { txHash: '0x31', revertCode: 0, transactionFee: '0x1' }, 'probe');
  ck('L6: a late index-1 row is the run not reaching it, as an index-0 one is',
     late.refusalReason === lateTxRow(108, 0, { txHash: '0x30', revertCode: 0,
       transactionFee: '0x1' }, 'probe').refusalReason
     && late.refusalReason !== 'not-first-in-block' && late.firstInBlock === false);

  // ── 3. the re-decide set: what each side may replace, over the WHOLE closed set ────────
  // `runtime-budget-exceeded` joined the follower side on 2026-12-20: it is a fact about the
  // run's time budget, not the transaction, so `ingest-range --redecide` must be able to retry it.
  const want = { follower: ['runtime-refused', 'runtime-budget-exceeded', 'not-first-in-block',
                            'not-attempted', 'l1-to-l2-message-unseedable'],
                 history: ['not-attempted', 'withheld-no-terms', 'runtime-budget-exceeded',
                           'not-first-in-block', 'l1-to-l2-message-unseedable'] };
  for (const side of ['follower', 'history']) {
    const accepted = REFUSAL_REASON_IDS.filter((id) =>
      isRedecidable({ outcome: id === 'not-first-in-block' ? id : 'refused', refusalReason: id }, side));
    ck(`L6: the ${side} side replaces exactly ${want[side].join(', ')} of the `
       + `${REFUSAL_REASON_IDS.length} members — every other is still refused`,
       accepted.length === want[side].length && want[side].every((m) => accepted.includes(m))
       && REDECIDABLE[side].length === want[side].length);
  }
  ck('L6: …and a TRACED row is never replaceable, whatever member it names',
     !isRedecidable({ outcome: 'replayed', refusalReason: 'not-first-in-block' }, 'follower')
     && !isRedecidable({ outcome: 'divergent', refusalReason: 'not-first-in-block' }, 'history'));
  const nfibRow = { txHash: '0x40', blockNumber: 9, txIndexInBlock: 1, firstInBlock: false,
    outcome: 'not-first-in-block', refusalReason: 'not-first-in-block' };
  const openK1 = { txHash: '0x41', blockNumber: 9, txIndexInBlock: 1, firstInBlock: false,
    outcome: 'not-attempted', refusalReason: 'not-attempted' };
  const S = REDECIDE_SELECTIONS;
  ck('L6: the selections: `not-first-in-block` (follower) and `history-not-first-in-block` '
     + 'pick the retired rows, `history-undecided` an index-1 `not-attempted` row, and no '
     + 'row is picked by two selections of one side',
     S['not-first-in-block'].side === 'follower' && S['not-first-in-block'].pick(nfibRow)
     && S['history-not-first-in-block'].side === 'history'
     && S['history-not-first-in-block'].pick(nfibRow)
     && S['history-undecided'].pick(openK1) && !S['history-undecided'].pick(nfibRow)
     && !S['generic-error'].pick({ ...nfibRow, refusal: 'Error' }));
  // THE ROWS A REPLAY RAN OUT OF TIME ON are selectable on each side, by exactly one selection
  // of that side, so `--redecide --select budget-exceeded` (or `history-budget-exceeded`) can
  // retry them with a larger budget. Without these selections no `--select` reached them.
  const overBudget = { txHash: '0x42', blockNumber: 9, txIndexInBlock: 0, outcome: 'refused',
    refusalReason: 'runtime-budget-exceeded', refusal: 'ReplayBudgetExceeded' };
  const pickers = (side) => Object.entries(S).filter(([, v]) => v.side === side && v.pick(overBudget))
    .map(([k]) => k);
  ck('a `runtime-budget-exceeded` row is picked by `budget-exceeded` on the follower side and by '
     + '`history-budget-exceeded` on the history side, and by no other selection',
     JSON.stringify(pickers('follower')) === '["budget-exceeded"]'
     && JSON.stringify(pickers('history')) === '["history-budget-exceeded"]'
     && !S['budget-exceeded'].pick(nfibRow) && !S['budget-exceeded'].pick(openK1));

  // THE FOLLOWER ROWS NOBODY ASKED THE STORE FOR: `store-unasked` picks exactly them — the
  // node-pruned rows (refuseBodyNotSoughtFromStore) and the runtime SettledTransactionNotFound
  // rows (refuseSettledNotFoundStoreNotAsked) — and no other follower selection does.
  {
    const { pendingRedecision } = await import('./lib/redecided-set.mjs');
    const unsought = { txHash: '0x43', blockNumber: 9, txIndexInBlock: 0,
      ...refuseBodyNotSoughtFromStore({ blockNumber: 9, observedAs: 'x', where: 'selftest' }) };
    const stnf = { txHash: '0x44', blockNumber: 9, txIndexInBlock: 1,
      ...refuseSettledNotFoundStoreNotAsked({ where: 'selftest' }) };
    const fpick = (t) => Object.entries(S).filter(([, v]) => v.side === 'follower' && v.pick(t)).map(([k]) => k);
    ck('`store-unasked` picks a node-pruned row the store was never asked for, and no other follower selection does',
       JSON.stringify(fpick(unsought)) === '["store-unasked"]');
    ck('…and a runtime SettledTransactionNotFound row the store was never asked for, likewise',
       JSON.stringify(fpick(stnf)) === '["store-unasked"]');
    ck('…but NOT a row that carries the store\'s answer (it was asked), nor a budget or a generic-error row',
       !S['store-unasked'].pick({ ...unsought, storeOutcome: 'absent' })
       && !S['store-unasked'].pick({ ...unsought, storeOutcome: 'verified' })
       && !S['store-unasked'].pick(overBudget) && !S['store-unasked'].pick({ ...overBudget, refusalReason: 'runtime-refused', refusal: 'Error' }));
    const pend = pendingRedecision(unsought, 'store-unasked', 'selftest');
    ck('…and its row waits with a sentence that says the store was not asked and a re-run is deciding it',
       pend.outcome === 'not-attempted' && /store was not asked/.test(pend.reason) && /re-run that asks the store/.test(pend.reason)
       && pend.redecided.select === 'store-unasked');
  }

  // L1-TO-L2 ROWS: a re-decide PATH, gated until a reviewed runtime can seed the message.
  {
    const { selectionGateProblem } = await import('./lib/redecided-set.mjs');
    const l1 = { txHash: '0x45', blockNumber: 9, txIndexInBlock: 0, outcome: 'refused',
      refusalReason: 'l1-to-l2-message-unseedable', refusal: 'L1ToL2MessageReadUnanswerable' };
    const sidePick = (side) => Object.entries(S).filter(([, v]) => v.side === side && v.pick(l1)).map(([k]) => k);
    ck('an l1-to-l2-message-unseedable row is picked ONLY by l1-to-l2-pending (follower) and '
       + 'history-l1-to-l2-pending (history): no generic-error, history-undecided or other overlap',
       JSON.stringify(sidePick('follower')) === '["l1-to-l2-pending"]'
       && JSON.stringify(sidePick('history')) === '["history-l1-to-l2-pending"]');
    const capsUrl = new URL('./runtime-capabilities.json', import.meta.url);
    const committed = JSON.parse(readFileSync(capsUrl, 'utf8'));
    // THE REVIEWED SEEDING RUNTIMES: aztec-avm-runtime fee706d7, the first commit that seeds
    // L1-to-L2 messages, and 44341aef, its descendant this repository pins now (the class
    // recomputation's release; the seed unchanged), each with the module it needs beside it.
    const SEEDING = 'fee706d780b464c863e584c02a7787ba4c466ac3';
    const PINNED = '44341aef94c6822ddf298ab9ab5eb399b05c7210';
    const PREVIOUS_PIN = '53aa86d8';
    const entryOk = (e, commit) => e?.commit === commit
       && JSON.stringify(e.capabilities) === '["l1-to-l2-seeding"]'
       && typeof e.reviewedIn === 'string' && e.reviewedIn.length > 20
       && e.module?.sha256 === 'ce867cfb8d6439dae8805dfaf027bdf841a4a3b4921418f255e9013fc307f123';
    const lockedRev = JSON.parse(readFileSync(new URL('../../flake.lock', import.meta.url), 'utf8'))
      .nodes['aztec-avm-runtime'].locked.rev;
    ck('the committed runtime-capabilities.json lists exactly fee706d7 and 44341aef (the flake.lock pin), '
       + 'each with l1-to-l2-seeding, a review and the module it needs (avm-wasm-ce867cfb)',
       committed.format === 'blocktracer/runtime-capabilities@1' && committed.runtimes.length === 2
       && entryOk(committed.runtimes[0], SEEDING) && entryOk(committed.runtimes[1], PINNED)
       && lockedRev === PINNED);
    ck('the committed file opens both l1-to-l2 selections for fee706d7 and 44341aef, and for the runtime flake.lock pins',
       selectionGateProblem('l1-to-l2-pending', SEEDING) === ''
       && selectionGateProblem('history-l1-to-l2-pending', SEEDING) === ''
       && selectionGateProblem('l1-to-l2-pending', PINNED) === ''
       && selectionGateProblem('history-l1-to-l2-pending', PINNED) === ''
       && selectionGateProblem('l1-to-l2-pending', lockedRev) === '');
    ck('…and keeps them closed for the previous pin (53aa86d8, no seeding) and for an abbreviated commit',
       /stay pending/.test(selectionGateProblem('l1-to-l2-pending', PREVIOUS_PIN))
       && /stay pending/.test(selectionGateProblem('history-l1-to-l2-pending', PREVIOUS_PIN))
       && /stay pending/.test(selectionGateProblem('l1-to-l2-pending', SEEDING.slice(0, 8))));
    {
      // MUTATIONS of the committed entries, each in a scratch copy: the gate must close for the
      // commit whose entry was doctored, fee706d7 and the pinned 44341aef alike.
      const mdir = await mkdtemp(join(tmpdir(), 'l1caps-'));
      const doctored = async (i, edit) => {
        const d = JSON.parse(JSON.stringify(committed)); edit(d.runtimes[i]);
        const p = join(mdir, `caps-${Math.random()}.json`); await writeFile(p, JSON.stringify(d)); return p;
      };
      const commitMoved = await doctored(0, (e) => { e.commit = `${SEEDING.slice(0, -1)}0`; });
      const capDropped = await doctored(0, (e) => { e.capabilities = []; });
      // The last digit changed to one it is not (44341aef ends in 0, so `0` would change nothing).
      const pinMoved = await doctored(1, (e) => { e.commit = `${PINNED.slice(0, -1)}${PINNED.endsWith('1') ? '2' : '1'}`; });
      const pinCapDropped = await doctored(1, (e) => { e.capabilities = []; });
      bite('mutation: an entry with its commit changed by one digit, or with the capability dropped, '
         + 'closes the gate for that commit (fee706d7, and the pinned 44341aef)',
         /stay pending/.test(selectionGateProblem('l1-to-l2-pending', SEEDING, commitMoved))
         && /stay pending/.test(selectionGateProblem('l1-to-l2-pending', SEEDING, capDropped))
         && /stay pending/.test(selectionGateProblem('l1-to-l2-pending', PINNED, pinMoved))
         && /stay pending/.test(selectionGateProblem('l1-to-l2-pending', PINNED, pinCapDropped)));
      await rm(mdir, { recursive: true, force: true });
    }
    ck('the gate keeps the rows pending on an unlisted runtime, for both l1-to-l2 selections, and '
       + 'leaves ungated selections alone',
       /stay pending/.test(selectionGateProblem('l1-to-l2-pending', 'cafe1234'))
       && /stay pending/.test(selectionGateProblem('history-l1-to-l2-pending', 'cafe1234'))
       && selectionGateProblem('generic-error', 'cafe1234') === '');
    const dir = await mkdtemp(join(tmpdir(), 'l1gate-'));
    const caps = join(dir, 'caps.json');
    await writeFile(caps, JSON.stringify({ format: 'blocktracer/runtime-capabilities@1',
      runtimes: [{ commit: 'cafe1234', capabilities: ['l1-to-l2-seeding'], reviewedIn: 'selftest' }] }));
    ck('…CONTROL: a runtime listed with l1-to-l2-seeding opens the gate, and only that commit',
       selectionGateProblem('l1-to-l2-pending', 'cafe1234', caps) === ''
       && selectionGateProblem('l1-to-l2-pending', 'beef5678', caps) !== '');
    // END TO END: ingest-range with the gated selection replays nothing, writes nothing, asks no node.
    // A full commit id: a truncated stamp is refused as a revision (`lib/runtime-commit.mjs`).
    await writeFile(join(dir, '.runtime-commit'), `${'cafe1234'.repeat(5)}\n`);
    const r = spawnSync(process.execPath, [join(dirname(new URL(import.meta.url).pathname), 'ingest-range.mjs'),
      '--redecide', '--select', 'l1-to-l2-pending', '--input', join(dir, 'in'), '--out', join(dir, 'out'),
      '--runtime', dir], { encoding: 'utf8', timeout: 60000 });
    ck(`ingest-range --redecide --select l1-to-l2-pending on an unlisted runtime exits 0, LEFT PENDING, writes no set (rc ${r.status})`,
       r.status === 0 && /LEFT PENDING/.test(r.stderr) && !existsSync(join(dir, 'out')));
    await rm(dir, { recursive: true, force: true });
  }

  // A RUNTIME'S REVISION IS READ FROM THE RUNTIME ITSELF. It keys the capability gate above,
  // `recordedBy` and every `/t/**` address. `git rev-parse HEAD` in a directory that is not a
  // repository walks up and answers, exit 0, with the HEAD of whatever repository encloses
  // it; `runtimeCommitAt` trusts git only for a directory that is its own top level, and
  // otherwise reads the `.runtime-commit` stamp or refuses.
  {
    const { readRuntimeCommit } = await import('./lib/runtime-commit.mjs');
    const { runtimeCommitAt } = await import('./lib/redecided-set.mjs');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });
    const git = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8', env });
    const repo = (d, msg) => {
      git(d, 'init', '-q');
      git(d, '-c', 'user.name=selftest', '-c', 'user.email=selftest@invalid',
          'commit', '-q', '--allow-empty', '--no-verify', '-m', msg);
      return git(d, 'rev-parse', 'HEAD').stdout.trim();
    };
    const STAMP = '5eed0000c0ffee00000000000000000000000002';
    const scratch = await mkdtemp(join(tmpdir(), 'rtcommit-'));
    const outer = join(scratch, 'outer');
    await mkdir(outer);
    const outerHead = repo(outer, 'outer');
    const nested = join(outer, 'runtime');
    await mkdir(nested);
    ck('…CONTROL: plain `git rev-parse HEAD` in a runtime nested inside a repository DOES '
       + 'answer, exit 0, with the enclosing HEAD (the hazard is real here)',
       /^[0-9a-f]{40}$/.test(outerHead) && git(nested, 'rev-parse', 'HEAD').stdout.trim() === outerHead);
    const noStamp = readRuntimeCommit(nested);
    ck('a nested runtime with NO stamp is refused, naming the enclosing repository, and does '
       + 'not report its HEAD',
       noStamp.commit === '' && runtimeCommitAt(nested) === ''
       && /sits inside the repository/.test(noStamp.problem) && !noStamp.problem.includes(outerHead));
    await writeFile(join(nested, '.runtime-commit'), `${STAMP}\n`);
    const stamped = readRuntimeCommit(nested);
    ck('a nested runtime WITH a stamp reports its stamp, not the enclosing HEAD',
       stamped.commit === STAMP && stamped.source === 'stamp' && runtimeCommitAt(nested) === STAMP);
    await writeFile(join(nested, '.runtime-commit'), '\n');
    const empty = readRuntimeCommit(nested).problem;
    await writeFile(join(nested, '.runtime-commit'), 'cafe1234\n');
    const short = readRuntimeCommit(nested).problem;
    ck('an empty or truncated stamp is refused, not reported',
       runtimeCommitAt(nested) === '' && /is empty/.test(empty) && /not a full commit id/.test(short));
    const own = join(outer, 'own');
    await mkdir(own);
    const ownHead = repo(own, 'own');
    ck('a runtime that IS its own repository (even inside another) reports its own HEAD',
       ownHead !== outerHead && runtimeCommitAt(own) === ownHead
       && readRuntimeCommit(own).source === 'git');
    await writeFile(join(own, '.runtime-commit'), `${STAMP}\n`);
    ck('…and its HEAD wins over a stamp that could be stale', runtimeCommitAt(own) === ownHead);
    const link = join(scratch, 'own-link');
    await symlink(own, link);
    ck('…and a symlinked path to it is the same repository (compared after realpath)',
       runtimeCommitAt(link) === ownHead);
    await rm(scratch, { recursive: true, force: true });
  }

  // THE ROWS AN OLDER HYDRATION BOUND STOPPED: picked by `hydration-unconverged` alone.
  {
    const hdnc = { txHash: '0x46', blockNumber: 89250, txIndexInBlock: 0, outcome: 'refused',
      refusalReason: 'runtime-refused', refusal: 'HydrationDidNotConverge' };
    const fp = Object.entries(S).filter(([, v]) => v.side === 'follower' && v.pick(hdnc)).map(([k]) => k);
    ck('a runtime-refused HydrationDidNotConverge row is picked by hydration-unconverged and no other follower selection',
       JSON.stringify(fp) === '["hydration-unconverged"]');
    ck('…and hydration-unconverged picks no other runtime class, nor a traced row',
       !S['hydration-unconverged'].pick({ ...hdnc, refusal: 'Error' })
       && !S['hydration-unconverged'].pick({ ...hdnc, refusal: 'ModuleRefusedReplay' })
       && !S['hydration-unconverged'].pick({ ...hdnc, outcome: 'replayed' }));
  }

  // ── 4. `@4`, the producer half ────────────────────────────────────────────────────────
  const r4 = retiredValuesFor(SNAPSHOT_FORMAT);
  ck('L6: `@4` retires `not-first-in-block` in `outcome` and in `refusalReason`, citing '
     + 'S5-NOT-FIRST-IN-BLOCK-RETIRED, and `@1`–`@3` retire nothing',
     r4.length === 2 && r4.every((r) => r.value === 'not-first-in-block'
       && r.rule === 'S5-NOT-FIRST-IN-BLOCK-RETIRED')
     && r4.some((r) => r.member === 'transactions[].outcome')
     && r4.some((r) => r.member === 'transactions[].refusalReason')
     && READABLE_SNAPSHOT_FORMATS.filter((t) => t !== SNAPSHOT_FORMAT)
       .every((t) => retiredValuesFor(t).length === 0));
  let said4 = '';
  try { assertNoRetiredValues({ format: SNAPSHOT_FORMAT, transactions: [nfibRow] }, 'probe'); }
  catch (e) { said4 = e.message; }
  let quiet3 = true;
  try { assertNoRetiredValues({ format: STATED_FACTS_FORMAT, transactions: [nfibRow] }, 'probe'); }
  catch { quiet3 = false; }
  ck('L6: a writer refuses `@4` over a `not-first-in-block` row, naming the row and the rule, '
     + 'and does not on `@3`',
     /0x40 \(block 9, index 1\)/.test(said4) && /S5-NOT-FIRST-IN-BLOCK-RETIRED/.test(said4)
     && quiet3);
  ck('L6: a grower keeps `@3` for a file whose older rows carry the member, and stamps `@4` '
     + 'over one that has none',
     formatForGrownSnapshot({ transactions: [openK1, nfibRow] }) === STATED_FACTS_FORMAT
     && formatForGrownSnapshot({ transactions: [openK1] }) === SNAPSHOT_FORMAT
     && retiredRows({ format: SNAPSHOT_FORMAT, transactions: [openK1] }).length === 0);

  // THE `@3` HOLD IS TRANSITIONAL (blocktracer manager decision, 2026-12-19): a writer that
  // keeps `@3` with no legacy row left is refused, and every writer settles before it saves.
  const { settleHeldFormat, assertNotNeedlesslyHeld } = await import('./lib/snapshot-format.mjs');
  const refusesHold = (snap) => {
    try { assertNotNeedlesslyHeld(snap, 'probe'); return null; } catch (e) { return e.message; }
  };
  const heldEmpty = refusesHold({ format: STATED_FACTS_FORMAT, transactions: [openK1] });
  ck('L6 hold: a writer refuses `@3` over a snapshot with ZERO legacy rows, saying `@4` is owed',
     heldEmpty !== null && heldEmpty.includes('carries no row')
     && heldEmpty.includes(SNAPSHOT_FORMAT));
  ck('L6 hold: …and does not refuse `@3` with a legacy row, `@4`, or `@2`/`@1` (other steps\' tokens)',
     refusesHold({ format: STATED_FACTS_FORMAT, transactions: [openK1, nfibRow] }) === null
     && refusesHold({ format: SNAPSHOT_FORMAT, transactions: [openK1] }) === null
     && refusesHold({ format: 'blocktracer/chain-snapshot@2', transactions: [openK1] }) === null
     && refusesHold({ format: 'blocktracer/chain-snapshot@1', transactions: [openK1] }) === null);
  const settledEmpty = { format: STATED_FACTS_FORMAT, transactions: [openK1] };
  const settledHeld = { format: STATED_FACTS_FORMAT, transactions: [openK1, nfibRow] };
  const settledV2 = { format: 'blocktracer/chain-snapshot@2', transactions: [openK1] };
  settleHeldFormat(settledEmpty); settleHeldFormat(settledHeld); settleHeldFormat(settledV2);
  ck('L6 hold: settling at save moves a `@3` with no legacy row to `@4` — the exit — and leaves '
     + 'a held one and an `@2` where they are',
     settledEmpty.format === SNAPSHOT_FORMAT && settledHeld.format === STATED_FACTS_FORMAT
     && settledV2.format === 'blocktracer/chain-snapshot@2');
  // EVERY WRITER OF A SNAPSHOT, by source: each calls the hold gate before it writes, and each
  // that writes over a file it did not start settles first. (`capture-chain.mjs` starts every
  // file at `current`, so it gates without settling.)
  const WRITERS = { 'follow-chain.mjs': true, 'site-publish.mjs': true, 'backfill-history.mjs': true,
    'backfill-blocks.mjs': true, 'ingest-range.mjs': true, 'migrate-chain-facts.mjs': true,
    'migrate-refusal-reasons.mjs': true, 'capture-chain.mjs': false,
    'migrate-retired-values.mjs': false };
  const gateless = Object.entries(WRITERS).filter(([f, settles]) => {
    const src = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    const gated = /assertNotNeedlesslyHeld\(|assertWritableSnapshot\(/.test(src);
    return !gated || (settles && !/settleHeldFormat\(/.test(src));
  }).map(([f]) => f);
  ck(`L6 hold: every snapshot writer gates the hold, and every grower settles it first `
     + `(${gateless.join(', ') || 'all ' + Object.keys(WRITERS).length})`, gateless.length === 0);

  // THE MIGRATION, run for real over temporary copies. `@3` with no retired row becomes `@4`
  // with only the `format` line changed; `@3` carrying one is held, byte for byte.
  const mdir = mkdtempSync(join(tmpdir(), 'l6-migrate-'));
  const v3 = (txs) => JSON.stringify({ format: STATED_FACTS_FORMAT, transactions: txs }, null, 1);
  const clean = v3([openK1]);
  const held = v3([openK1, nfibRow]);
  for (const [name, text] of [['clean', clean], ['held', held]]) {
    mkdirSync(join(mdir, name), { recursive: true });
    writeFileSync(join(mdir, name, 'snapshot.json'), text);
  }
  const mig = spawnSync(process.execPath, [new URL('./migrate-retired-values.mjs', import.meta.url)
    .pathname, '--write', join(mdir, 'clean'), join(mdir, 'held')], { encoding: 'utf8' });
  const after = (name) => readFileSync(join(mdir, name, 'snapshot.json'), 'utf8');
  ck('L6: the `@3` -> `@4` migration promotes the clean file by its format line alone and '
     + 'holds the one carrying the member, untouched',
     mig.status === 0
     && after('clean') === clean.replace(`"format": "${STATED_FACTS_FORMAT}"`,
                                         `"format": "${SNAPSHOT_FORMAT}"`)
     && after('held') === held && /HELD AT .* BY ITS CONTENT/.test(mig.stderr));
  rmSync(mdir, { recursive: true, force: true });

  // ── 1. a k > 0 row REACHES THE RUNTIME, through capture-chain.mjs ─────────────────────
  //
  // MOCK JUSTIFICATION. Two stubs, and only two. The node is an HTTP server on loopback that
  // answers the six JSON-RPC methods `capture-chain.mjs` calls, for one block of two
  // transactions; the runtime is a directory holding the two files the producer checks for
  // and a driver script that records the `--tx` it was given and declines index 1 with the
  // runtime's own `IntraBlockOverlayInconsistent` sentence. A real node and the real runtime
  // need network access and avm.wasm, neither of which this offline suite may use; every line
  // of blocktracer between them is the shipped producer, unmodified.
  const T0 = `0x${'a0'.repeat(32)}`, T1 = `0x${'a1'.repeat(32)}`;
  const sdir = mkdtempSync(join(tmpdir(), 'l6-capture-'));
  const rt = join(sdir, 'runtime');
  mkdirSync(join(rt, 'replay', 'src'), { recursive: true });
  mkdirSync(join(rt, 'replay', 'tools'), { recursive: true });
  writeFileSync(join(rt, 'replay', 'src', 'artifact_resolution.ts'), '// stub\n');
  const asked = join(sdir, 'asked.txt');
  writeFileSync(join(rt, 'replay', 'tools', 'replay_settled_transaction.mjs'),
    `import { appendFileSync } from 'node:fs';\n`
    + `const tx = process.argv[process.argv.indexOf('--tx') + 1];\n`
    + `appendFileSync(${JSON.stringify(asked)}, tx + '\\n');\n`
    + `console.error('IntraBlockOverlayInconsistent: the intra-block overlay of block 5 for the '`
    + ` + 'transaction at index ' + (tx === ${JSON.stringify(T1)} ? 1 : 0) + ' failed 1 consistency '`
    + ` + 'check(s) (C2-last-write): stub');\nprocess.exit(1);\n`);
  for (const f of ['avm.wasm', 'ct_writer.wasm']) writeFileSync(join(sdir, f), 'stub');
  const block5 = { hash: `0x${'b5'.repeat(32)}`, archive: { root: `0x${'c5'.repeat(32)}` },
    header: { totalManaUsed: '0x5', lastArchive: { root: `0x${'c4'.repeat(32)}` },
      globalVariables: { blockNumber: 5, timestamp: '1700000005', coinbase: '0x0',
                         gasFees: { feePerL2Gas: '0x1' } } } };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { id, method, params = [] } = JSON.parse(body);
      let result = null;
      if (method === 'node_getNodeInfo') result = { nodeVersion: 'stub', l1ChainId: 1, rollupVersion: 1 };
      else if (method === 'node_getBlockNumber') result = params[0] === undefined ? 5 : 4;
      else if (method === 'node_getBlock' && params[0] === 5) {
        result = { ...block5, ...(params[1]?.includeTransactions ? { body: { txEffects: [
          { txHash: T0, revertCode: 0, transactionFee: '0x2' },
          { txHash: T1, revertCode: 0, transactionFee: '0x2' }] } } : {}) };
      } else if (method === 'node_getTxByHash' || method === 'node_getTxEffect') {
        result = { txHash: params[0] };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // The driver is spawned as `<node> --experimental-wasm-exnref <driver> …`; `--node` is this
  // Node, which accepts the flag.
  const out = join(sdir, 'out');
  const cap = await new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('./capture-chain.mjs', import.meta.url).pathname,
      '--runtime', rt, '--url', `http://127.0.0.1:${server.address().port}`, '--chain',
      'aztec-testnet', '--out', out, '--avm', join(sdir, 'avm.wasm'), '--ct-writer',
      join(sdir, 'ct_writer.wasm'), '--depth', '1', '--max', '6',
      // The local node is this run's declared replay node (Chain-Data-Ingestion §4.9).
      '--trusted-node', `http://127.0.0.1:${server.address().port}`, '--node-trust', 'operator-run'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let se = '';
    p.stderr.on('data', (c) => { se += c; });
    p.on('close', (code) => resolve({ code, se }));
  });
  server.close();
  const askedTxs = existsSync(asked) ? readFileSync(asked, 'utf8').trim().split('\n') : [];
  let snap = null;
  try { snap = JSON.parse(readFileSync(join(out, 'snapshot.json'), 'utf8')); } catch { /* below */ }
  const row1 = snap?.transactions?.find((t) => t.txHash === T1);
  ck(`L6: the k = 1 transaction REACHES THE RUNTIME, after k = 0 (asked ${askedTxs.length}, `
     + `exit ${cap.code})`,
     cap.code === 0 && askedTxs.length === 2 && askedTxs[0] === T0 && askedTxs[1] === T1);
  ck('L6: …and its row is the runtime\'s named refusal, in a `@4` snapshot with no retired '
     + 'value anywhere',
     row1?.outcome === 'refused' && row1.refusalReason === 'runtime-refused'
     && row1.refusal === 'IntraBlockOverlayInconsistent' && row1.txIndexInBlock === 1
     && snap.format === SNAPSHOT_FORMAT && retiredRows(snap, SNAPSHOT_FORMAT).length === 0);
  if (cap.code !== 0) console.error(cap.se.split('\n').slice(-8).join('\n'));
  rmSync(sdir, { recursive: true, force: true });
}

// ── capture-chain: A BLOCK THAT USED GAS IS NEVER RECORDED FROM AN EMPTY TRANSACTION LIST ──────
// The node answers block 5's header (gas used) and then an EMPTY transaction list. The capture
// must record no block 5 and no row, ask the runtime nothing, and say why (lib/block-answer.mjs).
// The mutation runs a copy of the producer with the check removed: block 5 is then recorded empty.
{
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync, existsSync } = await import('node:fs');
  const sdir = mkdtempSync(join(tmpdir(), 'capture-empty-'));
  const rt = join(sdir, 'runtime');
  mkdirSync(join(rt, 'replay', 'src'), { recursive: true });
  mkdirSync(join(rt, 'replay', 'tools'), { recursive: true });
  writeFileSync(join(rt, 'replay', 'src', 'artifact_resolution.ts'), '// stub\n');
  const asked = join(sdir, 'asked.txt');
  writeFileSync(join(rt, 'replay', 'tools', 'replay_settled_transaction.mjs'),
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(asked)}, 'asked\\n');\nprocess.exit(1);\n`);
  for (const f of ['avm.wasm', 'ct_writer.wasm']) writeFileSync(join(sdir, f), 'stub');
  const block5 = { hash: `0x${'e5'.repeat(32)}`, archive: { root: `0x${'f5'.repeat(32)}` },
    header: { totalManaUsed: '0x5', lastArchive: { root: `0x${'f4'.repeat(32)}` },
      globalVariables: { blockNumber: 5, timestamp: '1700000005', coinbase: '0x0', gasFees: { feePerL2Gas: '0x1' } } } };
  // For the partial-window arms: a tip 6 that did no work (answered, empty), above that block 5.
  const block6 = { hash: `0x${'e6'.repeat(32)}`, archive: { root: `0x${'f6'.repeat(32)}` },
    header: { totalManaUsed: '0x0', lastArchive: { root: `0x${'f5'.repeat(32)}` },
      globalVariables: { blockNumber: 6, timestamp: '1700000006', coinbase: '0x0', gasFees: { feePerL2Gas: '0x1' } } } };
  let tipNow = 5;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { id, method, params = [] } = JSON.parse(body);
      let result = null;
      if (method === 'node_getNodeInfo') result = { nodeVersion: 'stub', l1ChainId: 1, rollupVersion: 1 };
      else if (method === 'node_getBlockNumber') result = params[0] === undefined ? tipNow : 4;
      else if (method === 'node_getBlock' && params[0] === 5) {
        result = { ...block5, ...(params[1]?.includeTransactions ? { body: { txEffects: [] } } : {}) };
      } else if (method === 'node_getBlock' && params[0] === 6 && tipNow === 6) result = block6;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const capture = (producer, out, depth = 1) => new Promise((resolve) => {
    const p = spawn(process.execPath, [producer, '--runtime', rt, '--url', url, '--chain', 'aztec-testnet',
      '--out', out, '--avm', join(sdir, 'avm.wasm'), '--ct-writer', join(sdir, 'ct_writer.wasm'), '--depth', String(depth),
      '--max', '6', '--trusted-node', url, '--node-trust', 'operator-run'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let se = '';
    p.stderr.on('data', (c) => { se += c; });
    p.on('close', (code) => {
      let snap = null;
      try { snap = JSON.parse(readFileSync(join(out, 'snapshot.json'), 'utf8')); } catch { /* none written */ }
      resolve({ code, se, written: snap !== null, window: snap?.window ?? null,
                numbers: (snap?.blocks ?? []).map((b) => b.number), block5: snap?.blocks?.find((b) => b.number === 5) ?? null });
    });
  });
  const producer = new URL('./capture-chain.mjs', import.meta.url).pathname;
  const fixed = await capture(producer, join(sdir, 'out'));
  ck('capture-chain: block 5 (which used gas) answered with an empty transaction list is NOT recorded, the runtime is not asked, and the reason is named',
     fixed.block5 === null && !existsSync(asked) && /block 5: a block that used gas .* answered with no transaction/.test(fixed.se));
  const src = readFileSync(producer, 'utf8');
  const guard = "    if (tp) { stopped = { block: n, reason: tp }; console.error(`capture-chain: block ${n}: ${tp}; the window stops above it`); break; }\n";
  const copy = join(dirname(producer), `.capture-chain-emptylist-${process.pid}.mjs`);
  try {
    writeFileSync(copy, src.replace(guard, ''));
    const broken = await capture(copy, join(sdir, 'out-mut'));
    bite('mutation: without the transaction-list check capture-chain records the gas-using block 5 EMPTY',
         src.split(guard).length === 2 && broken.block5 !== null && broken.block5.transactions.length === 0);
  } finally {
    rmSync(copy, { force: true });
  }
  // A WINDOW THAT STOPS EARLY IS NEVER REPORTED AS COMPLETE. Above: the tip (5) itself could not be
  // had, so nothing was captured; then a tip 6 that answers, over the same block 5, asked for depth 2.
  ck('capture-chain: when the TIP itself cannot be had nothing is written and it exits 75, naming the tip',
     fixed.code === 75 && fixed.written === false && /the tip block 5 itself could not be had/.test(fixed.se));
  tipNow = 6;
  const partial = await capture(producer, join(sdir, 'out-partial'), 2);
  ck('capture-chain: a window stopped by block 5 below the tip 6 is written with 6 only, states enumeratedDepth 1 of requestedDepth 2 and stoppedAt block 5 with its reason, and exits 75',
     partial.code === 75 && partial.written && partial.numbers.join() === '6'
     && partial.window?.enumeratedDepth === 1 && partial.window?.requestedDepth === 2
     && partial.window?.stoppedAt?.block === 5 && /used gas .* answered with no transaction/.test(partial.window?.stoppedAt?.reason ?? ''));
  const mutantRun = async (needle, replacement, tag) => {
    const c = join(dirname(producer), `.capture-chain-${tag}-${process.pid}.mjs`);
    try {
      if (src.split(needle).length !== 2) return null;
      writeFileSync(c, src.replace(needle, replacement));
      return await capture(c, join(sdir, `out-${tag}`), 2);
    } finally { rmSync(c, { force: true }); }
  };
  const askedDepth = await mutantRun('const enumeratedDepth = stopped ? tip - stopped.block : depth;', 'const enumeratedDepth = depth;', 'askeddepth');
  bite('mutation: writing the depth ASKED FOR, the stopped window claims enumeratedDepth 2', askedDepth?.window?.enumeratedDepth === 2);
  const zero = await mutantRun("    + `${depth} blocks enumerated; exit 75`);\n  process.exit(75);", "    + `${depth} blocks enumerated; exit 75`);", 'exitzero');
  bite('mutation: without the partial-window exit the stopped capture exits 0', zero?.code === 0 && zero?.written === true);
  server.close();
  rmSync(sdir, { recursive: true, force: true });
}

// ── ingest-range: a block is recorded only from answers for it (lib/block-answer.mjs) ──────────
// Pinned by SOURCE: the range ingest's block loop needs the publish toolchain to drive end to end,
// which this offline suite does not have. Both gates are asserted to stand where the loop reads the
// node, and a copy with the transaction-list gate removed is asserted NOT to pass the pin.
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./ingest-range.mjs', import.meta.url), 'utf8');
  const pin = (code) => /if \(headerAnswerProblem\(n, head\)\) \{/.test(code)
    && /if \(isThrottle\(full\) \|\| transactionsAnswerProblem\(n, head, full\)\) \{\s*\/\/[^\n]*\n[^\n]*\n\s*served--; throttledOut\.push\(n\); continue;/.test(code)
    && /for \(const \[i, eff\] of full\.body\.txEffects\.entries\(\)\) \{/.test(code);
  ck('ingest-range: the header gate and the transaction-list gate (an empty list for a gas-using block is a short range, never an empty block) stand in its block loop',
     pin(src));
  bite('mutation: ingest-range without the transaction-list gate fails the pin',
       !pin(src.replace('transactionsAnswerProblem(n, head, full)', 'false')));
}

// ── capture-chain: A STOPPED RUN IS NEVER A TRACE, whatever its stdout says ───────────────
//
// capture-chain parsed the driver's stdout BEFORE asking whether `run` had stopped the driver.
// A driver killed for time after writing a complete report and a container was therefore
// published as a trace. The stub driver here does exactly that: it writes its container and a
// reproduced report at once, then never exits. With a 1 s budget and 1 s of grace `run` stops
// it, and the row must be `runtime-budget-exceeded`. The mutation runs a copy of the producer
// with the stop check removed, and the same run comes back TRACED: that is the defect.
{
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync } = await import('node:fs');
  const T0 = `0x${'d0'.repeat(32)}`;
  const sdir = mkdtempSync(join(tmpdir(), 'capture-stop-'));
  const rt = join(sdir, 'runtime');
  mkdirSync(join(rt, 'replay', 'src'), { recursive: true });
  mkdirSync(join(rt, 'replay', 'tools'), { recursive: true });
  writeFileSync(join(rt, 'replay', 'src', 'artifact_resolution.ts'), '// stub\n');
  const report = { verdict: { reproduced: true, matched: 3, mismatched: 0 }, l2BlockNumber: 5,
    txIndexInBlock: 0, preStateReadAt: 4, rounds: 2, seedSize: { nullifiers: 1, publicData: 1 },
    instructionsExecuted: 10, published: { revertCode: 0 }, replayed: { revertCode: 0 },
    mismatches: [], recording: { steps: 10, declaredRung: 3, stepsPositioned: 0 }, artifacts: [],
    roots: [], rootsAnyAgree: false, skipped: [] };
  writeFileSync(join(rt, 'replay', 'tools', 'replay_settled_transaction.mjs'),
    `import { writeFileSync } from 'node:fs';\n`
    + `const ct = process.argv[process.argv.indexOf('--ct') + 1];\n`
    + `writeFileSync(ct, 'a container');\n`
    + `process.stdout.write(${JSON.stringify(JSON.stringify(report))});\n`
    + `setInterval(() => {}, 1000);\n`);
  for (const f of ['avm.wasm', 'ct_writer.wasm']) writeFileSync(join(sdir, f), 'stub');
  const block5 = { hash: `0x${'b5'.repeat(32)}`, archive: { root: `0x${'c5'.repeat(32)}` },
    header: { totalManaUsed: '0x5', lastArchive: { root: `0x${'c4'.repeat(32)}` },
      globalVariables: { blockNumber: 5, timestamp: '1700000005', coinbase: '0x0', gasFees: { feePerL2Gas: '0x1' } } } };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { id, method, params = [] } = JSON.parse(body);
      let result = null;
      if (method === 'node_getNodeInfo') result = { nodeVersion: 'stub', l1ChainId: 1, rollupVersion: 1 };
      else if (method === 'node_getBlockNumber') result = params[0] === undefined ? 5 : 4;
      else if (method === 'node_getBlock' && params[0] === 5) {
        result = { ...block5, ...(params[1]?.includeTransactions ? { body: { txEffects: [
          { txHash: T0, revertCode: 0, transactionFee: '0x2' }] } } : {}) };
      } else if (method === 'node_getTxByHash' || method === 'node_getTxEffect') {
        result = { txHash: params[0] };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const capture = (producer, out) => new Promise((resolve) => {
    const p = spawn(process.execPath, [producer,
      '--runtime', rt, '--url', `http://127.0.0.1:${server.address().port}`, '--chain',
      'aztec-testnet', '--out', out, '--avm', join(sdir, 'avm.wasm'), '--ct-writer',
      join(sdir, 'ct_writer.wasm'), '--depth', '1', '--max', '6',
      '--replay-budget-s', '1', '--replay-kill-grace-s', '1',
      // Every replaying producer must declare the node it reads state from (Chain-Data-Ingestion
      // §4.9); the stub node is this test's own, so it is declared operator-run.
      '--trusted-node', `http://127.0.0.1:${server.address().port}`, '--node-trust', 'operator-run'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let se = '';
    p.stderr.on('data', (c) => { se += c; });
    p.on('close', (code) => {
      let snap = null;
      try { snap = JSON.parse(readFileSync(join(out, 'snapshot.json'), 'utf8')); } catch { /* below */ }
      resolve({ code, se, row: snap?.transactions?.find((t) => t.txHash === T0) });
    });
  });
  const producer = new URL('./capture-chain.mjs', import.meta.url).pathname;
  const t0 = Date.now();
  const fixed = await capture(producer, join(sdir, 'out'));
  ck(`capture-chain: a driver stopped for time after writing a report and a container is `
     + `\`runtime-budget-exceeded\`, not a trace (exit ${fixed.code}, ${Date.now() - t0} ms)`,
     fixed.code === 0 && fixed.row?.outcome === 'refused'
     && fixed.row.refusalReason === 'runtime-budget-exceeded' && fixed.row.refusal === 'ReplayBudgetExceeded'
     && Date.now() - t0 < 60_000);
  if (fixed.code !== 0) console.error(fixed.se.split('\n').slice(-8).join('\n'));
  const src = readFileSync(producer, 'utf8');
  const guard = "  if (!stopped) {\n    try { facts = JSON.parse(r.out); } catch { /* no report — fall through to the refusal path */ }\n  }";
  const copy = join(dirname(producer), `.capture-chain-nostop-${process.pid}.mjs`);
  try {
    writeFileSync(copy, src.replace(guard, '  try { facts = JSON.parse(r.out); } catch { /* none */ }'));
    const broken = await capture(copy, join(sdir, 'out-mut'));
    bite('mutation: parsing before the stop check publishes the stopped run as a TRACE',
         src.includes(guard) && broken.row !== undefined && broken.row.outcome !== 'refused');
  } finally {
    rmSync(copy, { force: true });
  }
  server.close();
  rmSync(sdir, { recursive: true, force: true });
}

// 102 before `ingest-range.mjs --replay`.
//   +4  the fourth producer: its own gate, its per-reason counts, its outcome literals, and
//       the arm that keeps a rate limit off the transaction's row. Each of the four was run
//       against `ingest-range.mjs` as it stood at 77b1d59, before the seam existed, and all
//       four are FALSE there — so they are checks and not restatements.
//   +11 `private-only`: eight properties of the outcome and three mutations, all of which
//       redden. It is a whole new answer a transaction can have and it is the one that keeps
//       a permanent limit of the CHAIN'S from being published as a repairable fault of ours.
// = 117, which is where the pre-landing review found it.
//   +2  `body-source-unreachable`, the eighth member: one row of it built through the shared
//       producer, and the unreached-member count widened from three to four.
//   +1  the shared tally publishes the three-population reconciliation — the assertion that
//       `follow-chain.mjs`'s own copy of `recount` FAILED, because it had no `privateOnly`
//       line and its `accountedFor` therefore could not equal `transactions`.
//   +2  the two producers whose `recount` copies are gone take the tally from `lib/recount.mjs`.
//   +5  the committed captures, widened past `.transactions`: their `counts` agrees with
//       their rows member by member, their token is one this tree reads, the token's
//       mandatory members are all present, and `captures` is an array. Each of the four was
//       FALSE in the committed tree — `pruned: 25` against 835 rows, `privateOnly` absent
//       everywhere, and a `captures` committed as a JSON object.
//   +2  the seven reclassified rows keep the private-only crash signature AND stay
//       `private-only` with no reason id.
//   +8  the version policy: what this tree writes, that `@1` is still read, that an unknown
//       token is not, that the two tokens differ by the mandatory member, that the Nim
//       reader takes the policy from the same file at compile time, that its gate is that
//       policy rather than a `!=`, that it ENFORCES the member, and that the migration is
//       one command which stamps only what it proved.
//   +9  the store outcomes that are not one fact: `unavailable` is repairable and
//       `body-unavailable` permanent, a store throttle ends the run, `mismatched` is
//       collected and FATAL and agrees with the mirroring tool, the fetch retries/backs
//       off/honours Retry-After, it has a timeout, an `unavailable` answer is not cached
//       while corpus answers are, and the store's answers reach the report.
// = 170, which is where the landing review found it.
//   +8  THE SECOND CLAUSE OF `body-unavailable`, over the committed corpus: the sweep
//       covers all six snapshots tree-wide and is proved non-vacuous, no row claims the
//       permanent member without the store's own answer, the predicate CATCHES the shape
//       all 912 rows shipped in and ACCEPTS the same row with a 404 recorded, and the
//       three answers that establish the clause are exactly the three that mean the store
//       spoke about this key.
//   +11 …and the producer side of it: `refuseBodyUnavailable` throws a NAMED error without
//       evidence, its message says what to write instead in both directions, a 503 is not
//       evidence either, the control still returns the member and its sentence says what
//       the store answered, `refuseBodyNotSoughtFromStore` is repairable / keeps `pruned`
//       / drops the false clause, the one-clause condition key is gone rather than
//       aliased, and the three node-only producers cannot reach the member while the one
//       that asks the store passes its answer at both sites.
//   +8  the legacy classifier: `pruned` with no evidence is `not-attempted` and with a 404
//       is `body-unavailable`, it states its grounds, the two outcomes that really do name
//       their member still do, `refused` still comes from the runtime class, an unknown
//       outcome returns null, the tool uses the shared function and declares no literal of
//       its own, and it corrects a wrong member before the already-classified short-circuit.
//   +8  the three `@1` subjects: the hold-out list exists and names them, there is a
//       deliberate override, all three are still `@1` on disk, the three shapes they carry
//       are different, and each records the intent where a reader of that file meets it.
//   +8  `counts.captureSessions`, which appeared at ONE site tree-wide and was covered by
//       nothing — so the landing review's revert of it passed every suite. Asserted AFTER
//       a JSON round trip, which is the only place `null` and `undefined` differ, on the
//       object shape `aztec-testnet-frames` actually shipped and on an absent key, with an
//       array control and the committed tree asked the same question.
//   +4  THE RECIPE BODY, which neither of the two checks above ever read: they compared the
//       header to the array and the array to the header, so a ninth invocation added to the
//       recipe with both documents left alone kept all of them consistent at eight while
//       nine suites ran. The body's lines are now parsed and matched to the array in order,
//       every line must PARSE rather than be skipped, and a body that parses to zero
//       invocations is a failure and not a pass.
//   +2  `ALL_COMMITTED_SNAPSHOTS` against the TREE. The `existsSync` arm makes a file that
//       MOVED fail loudly; nothing made a file that ARRIVED fail at all, so a seventh
//       snapshot was simply not in the corpus every sweep here reads while all six arms
//       stayed green. The list is now compared to `git ls-files`, and a git that cannot
//       answer is a failure rather than a comparison against nothing.
//   +1  the NINTH member of the closed set, `instruction-unimplemented`. The set's per-member
//       arm is a loop over `REFUSAL_REASON_IDS`, so a member adds exactly one assertion —
//       the row that reaches it is built through `classifyRefusal` like every other, and the
//       unreached-member count widened from five to six because no chain captured here has a
//       recorder with a capability gap to report.
//   +1  a TWELFTH suite joined `chain-selftest` — the one that applies the yield method to
//       the two committed readings, which until then were read by nothing at all — and the
//       `declared` array's per-suite arm is a loop, so a suite adds exactly one assertion
//       here: the one that reads its own count out of it. The three cross-checks that
//       follow (the header's arithmetic, the recipe body's order, ci.yml's copy) are
//       aggregates and do not grow with it. The ELEVENTH, one line above this in the
//       history, cost exactly the same one.
//   +1  a FOURTEENTH suite joined `chain-selftest` — `eth-rpc-transcript-selftest`, over the
//       committed Ethereum JSON-RPC input set and the endpoint that replays it — and it
//       costs the same single assertion for the same reason: the `declared` loop reads one
//       more suite's own count. The THIRTEENTH cost exactly the same one.
//   +1  a FIFTEENTH suite joined `chain-selftest` — `eth-regen-check-selftest`, the canonical
//       form a regenerated Ethereum container is compared in — at the same single assertion.
//   +1  a SIXTEENTH suite joined `chain-selftest` — `sui-producer-selftest`, the Sui
//       producer's facts, effects comparison and refusals (Recorder-Move, 2026-10-20) — at
//       the same single assertion.
//   +1  a SEVENTEENTH suite joined `chain-selftest` — `flow-producer-facts-selftest`, the
//       Flow producer's role and cost facts (Recorder-Flow, 2026-10-20) — at the same
//       single assertion.

//   +1  an EIGHTEENTH suite joined `chain-selftest` — `starknet-producer-selftest`, the
//       Starknet producer's facts and refusals (Recorder-Cairo, 2026-10-20) — at the same
//       single assertion.
//   +1  a NINETEENTH suite joined `chain-selftest` — `solana-producer-selftest`, the
//       Solana producer's facts and committed inputs (Recorder-Solana, 2026-10-20) — at the
//       same single assertion.
//   +1  a TWENTY-SECOND suite joined `chain-selftest` — `flow-awkward-cases-selftest`, the
//       Flow conformance fixture's four cases (Recorder-Flow CXP-FLOW-4, 2026-10-23) — at
//       the same single assertion.
//   +1  a TWENTY-THIRD suite joined `chain-selftest` — `era-analysis-selftest`, the era
//       expectation judged on data (Recorder-Flow CXP-FLOW-5, 2026-10-23) — at the same
//       single assertion.
//   +1  a TWENTY-FOURTH suite joined `chain-selftest` — `aptos-producer-selftest`, the
//       Aptos producer's facts, comparison and refusals (Recorder-Move CXP-MOVE-7,
//       2026-11-03) — at the same single assertion.
//   +1  `RuntimeCrashed`, the runtime crash guard's class, maps to `runtime-crashed`
//       (aztec-avm-runtime 6c28eb93, 2026-11-26).
//   +2  `L1ToL2MessageReadUnanswerable` maps to `l1-to-l2-message-unseedable`, and the
//       member-is-reached loop gains its eleventh member (aztec-avm-runtime abd5aade, #26,
//       2026-11-26).
//   +2  the member-is-reached loop gains `runtime-threw-unnamed` (a generic `Error` is not
//       a name) and `withheld-no-terms` (Chain-Data-Ingestion §4.8 on the site path),
//       2026-12-03.
//   +1  a TWENTY-NINTH suite joined `chain-selftest` — `site-publish-selftest`, the site
//       path's terms gate and the history backfill (Chain-Data-Ingestion §4.8, §6.2 ⑤,
//       2026-12-03) — at the same single assertion.
//   +1  a THIRTY-SECOND suite joined `chain-selftest` — `eth-producer-facts-selftest`, the
//       EVM instance set and its identities (Recorder-EVM CXP-EVM-1, Arbitrum Sepolia
//       declared, 2026-12-18) — at the same single assertion.
//   +4  `blocktracer/chain-snapshot@3` (CPC-7): `@3` is readable, it promises §5.3's facts
//       and `@1`/`@2` promise none, a writer refuses `@3` over a row with no `executions`,
//       and the `@2` -> `@3` stamp is earned only from `@2` with every fact stated.
//   +23 L6, `test_intra_block_rows_reach_runtime_and_redecide` (L6, intra-block replay):
//       the three runtime classes and their explicit table entries (4), the overlay and
//       note-hash sentences (4), the retired sentence gone, the member repairable, no
//       producer calling the legacy refusal and none skipping index > 0, a late index-1 row
//       (5), the re-decide set over the whole closed set on both sides, traced rows, the
//       selections (4), `@4`'s prohibition, the writer's refusal, the grower's token and the
//       `@3` -> `@4` migration (4), and a k = 1 transaction reaching a stub runtime through
//       `capture-chain.mjs` with its named refusal in an `@4` snapshot (2). The other arms
//       this change touched were re-pointed, not added: the runtime-class control names
//       `MissingContractArtifact`, the permanent refusal subject is `body-unavailable`, and
//       the format test reads `@4` current and `@5` unknown.
//   +4  L6's transitional `@3` hold (manager condition, 2026-12-19): the writer gate refuses
//       a needless `@3` and is quiet otherwise (2), settling at save is the exit (1), and
//       every snapshot writer gates and every grower settles (1).
//   +1  the narrowed `IntraBlockPredecessorsUnavailable` carries its own sentence (L6 interim
//       mapping: each intra-block class says what happened, not "refused with <class>").
//   +1  the follower's window selection (`lib/finality.mjs windowCandidates`), driven over a
//       three-transaction block, so re-adding an index > 0 skip in any spelling reddens it.
//   +4  `L1ToL2MessageNotConfirmed` (aztec-avm-runtime l1_to_l2_message_seed.ts): its mapping
//       to `l1-to-l2-message-unseedable`, the refused row under that member, and its rule-2b
//       sentence (names the message, the leaf and the node's answer; not the cannot-hold one).
//   +9  SettledTransactionNotFound is the node's answer: the class alone is not-attempted (1), with
//       the store's no-body answer body-unavailable (1) and with any other answer never (1);
//       decideOutcome without evidence is pruned / not-attempted, keeps the class, says the
//       store was not asked (3), with evidence names the answer (1); the migration corrects a
//       published row and keeps the store-evidenced control (2).
//   +4  the follower rows nobody asked the store for: `store-unasked` picks the node-pruned and
//       the SettledTransactionNotFound rows by itself (2), not an asked, budget or generic row
//       (1), and its waiting sentence is truthful (1). The follower side also replaces
//       `not-attempted` now (the existing arm's list).
//   +5  L1-to-L2 rows: picked only by the two gated selections (1), the committed capabilities
//       file lists no runtime (1), the gate keeps rows pending and leaves ungated selections
//       alone (1), a listed runtime opens it for that commit only (1), and ingest-range leaves
//       them pending end to end (1). Both sides' lists include the member (existing arm).
//   +2  `hydration-unconverged` picks a HydrationDidNotConverge row alone (1) and no other class or
//       a traced row (1).
//   +1  the member-is-reached loop gains `trace-pending` (2026-12-27).
// = 333 with thirty-two suites registered. Then the expected count became `BASE_ARMS` plus
//   one per registered suite — 301 + 32, the same 333 — so the "+1 a suite joined" entries
//   above stop here: registering a suite no longer edits this file's figure, its `ci.yml`
//   comment or any total. In the same change the Justfile header's four arms (it parses;
//   its suite word fits its term count; its terms are the suites' own; its arithmetic
//   closes) were replaced by four that do not need a shared line: no stored total in the
//   Justfile or `ci.yml`, the `tools/chain` selftest sweep finds files, every selftest file
//   is registered or listed as run elsewhere, and that list names only real, unregistered
//   files.
//   +1  …and every run-elsewhere suite is invoked by a Justfile recipe or a `ci.yml` step,
//       so the list cannot account for a suite nothing runs (it held one, which gained a
//       recipe in the same change).
// ── SettledTransactionNotFound is the NODE's answer, not a permanence ────────────────────────
// The runtime class alone used to publish `body-unavailable` (PERMANENT) with the store never
// asked; the served generations carried 48 such rows and the store served all 48.
{
  ck('SettledTransactionNotFound ALONE is not-attempted: the class is the node\'s answer, one clause',
     reasonForRuntimeClass('SettledTransactionNotFound') === 'not-attempted');
  ck('…WITH the store\'s no-body answer (absent, mismatched, truncated) it is body-unavailable: both clauses',
     ['absent', 'mismatched', 'truncated'].every((o) =>
       reasonForRuntimeClassWithEvidence('SettledTransactionNotFound', { storeOutcome: o }) === 'body-unavailable'));
  ck('…and with no store answer, a verified one or an unreachable store it is NEVER body-unavailable',
     [undefined, null, 'verified', 'unavailable'].every((o) =>
       reasonForRuntimeClassWithEvidence('SettledTransactionNotFound', { storeOutcome: o }) !== 'body-unavailable'));
  const bare = decideOutcome({ code: 1, out: '', err: nodeThrow('SettledTransactionNotFound', 'tx not found') }, 'ct/x.ct', false, 0);
  ck('decideOutcome without store evidence: pruned / not-attempted, the node\'s observation and what the run established',
     bare.outcome === 'pruned' && bare.refusalReason === 'not-attempted' && bare.replayed === false);
  ck('…the runtime class stays as evidence', bare.refusal === 'SettledTransactionNotFound');
  ck('…and the page sentence says the store was NOT asked and never that it cannot be re-executed',
     /did not ask it/.test(bare.reason) && !/can no longer be re-executed/.test(bare.reason)
     && refusalDurability(bare.refusalReason) === 'repairable');
  const asked = decideOutcome({ code: 1, out: '', err: nodeThrow('SettledTransactionNotFound', 'tx not found') }, 'ct/x.ct', false, 0,
    { storeOutcome: 'absent' });
  ck('decideOutcome WITH the store\'s absent answer: body-unavailable, and the sentence names that answer',
     asked.outcome === 'refused' && asked.refusalReason === 'body-unavailable' && /answered absent/.test(asked.reason));
  // THE MIGRATION, run as a process over a committed fixture with two rows planted: one the old
  // mapping published (no store evidence), one with the store's absent answer (the control).
  const dir = await mkdtemp(join(tmpdir(), 'stnf-migrate-'));
  const fx = JSON.parse(readFileSync(new URL('../../client/fixtures/chain/aztec-testnet/snapshot.json', import.meta.url), 'utf8'));
  const untraced = fx.transactions.filter((t) => UNTRACED_OUTCOMES.includes(t.outcome)).slice(0, 2);
  const legacy = { outcome: 'refused', refusal: 'SettledTransactionNotFound', refusalReason: 'body-unavailable',
    reason: 'This transaction could not be re-executed: the replay runtime refused with SettledTransactionNotFound. No trace was recorded for it.' };
  Object.assign(untraced[0], legacy);
  delete untraced[0].storeOutcome;
  Object.assign(untraced[1], legacy, { storeOutcome: 'absent' });
  const f = join(dir, 'snapshot.json');
  await writeFile(f, JSON.stringify(fx, null, 1) + '\n');
  const run = spawnSync(process.execPath, [join(dirname(new URL(import.meta.url).pathname), 'migrate-refusal-reasons.mjs'), f], { encoding: 'utf8' });
  const after = JSON.parse(readFileSync(f, 'utf8')).transactions;
  const a0 = after.find((t) => t.txHash === untraced[0].txHash);
  const a1 = after.find((t) => t.txHash === untraced[1].txHash);
  ck(`migrate-refusal-reasons corrects a published SettledTransactionNotFound body-unavailable row with no store evidence (rc ${run.status})`,
     run.status === 0 && a0.outcome === 'pruned' && a0.refusalReason === 'not-attempted'
     && a0.refusal === 'SettledTransactionNotFound' && /did not ask it/.test(a0.reason));
  ck('…CONTROL: the row carrying the store\'s absent answer keeps body-unavailable',
     a1.outcome === 'refused' && a1.refusalReason === 'body-unavailable' && a1.storeOutcome === 'absent');
  await rm(dir, { recursive: true, force: true });
}

/** This file's assertions that do NOT depend on the `chain-selftest` registry. The registry
 *  arm spends exactly one more per registered suite (the one that reads that suite's own
 *  count), so the expected total is this base plus the registry's length, and registering
 *  a suite moves neither this figure nor its CI step's comment. Bump this only when an
 *  arm is added or removed here; the registry reads it as this suite's declared count.
 *  316 → 320: capture-chain's stopped window: the tip itself unanswered writes nothing and
 *  exits 75 (1); a window stopped below the tip states the depth it reached, the depth asked
 *  for and where it stopped, and exits 75 (1); two mutants (the asked-for depth, exit 0).
 *  321 → 333: the `tools/**` suite sweep — subjects found, command lines collected, every
 *  suite run or excepted, neither list overlapping, exceptions live and reasoned, a planted
 *  suite visible, unlisted refused, comment-only refused, named accepted, a stale exception
 *  refused, an empty reason refused.
 *  333 → 342: gitignored reports and gitignored sources are
 *  not suites, a source suite still is, with.path / comment / artifact name
 *  are not a run, a run: line is, the settle step sits before the capture,
 *  the probe lives in a temporary tree, and every not-run suite is named.
 *  342 → 347: workflow YAML parsed via PyYAML (step env: metadata excluded,
 *  block-header comments preserved), and suite execution matched on the
 *  invoked interpreter/script rather than substrings (node --check / echo /
 *  non-script arguments refused, direct execution accepted). */
const BASE_ARMS = 347;
expectCount(BASE_ARMS + registeredSuites);
console.error(failed === 0
  ? '\nPASS — the closed set bites on every arm'
  : `\nFAIL — ${failed} assertion(s)`);
process.exit(failed === 0 ? 0 : 1);
