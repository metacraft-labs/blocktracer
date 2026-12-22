#!/usr/bin/env node
// Does `publish-r2.yml`'s publish step hand the publisher the flags the inputs asked for?
//
//   node tools/deploy/check-publish-flags.mjs
//
// ── WHY, AND IT IS A DEFECT THIS REPOSITORY SHIPPED ───────────────────────────────────
//
// The `chain` input was added in 23addfb and its `REFRESH`/`CHAIN_ARG` assembly sat BELOW
// the `dry-run` branch, so the local-backend invocation ran with neither `--chain` nor
// `--refresh` whatever the inputs said. A dry run of a one-chain publish exercised the
// every-chain path and printed "N objects would be written" for a publish nobody had
// asked for. Fixed in 2ccbd0d by hoisting the assembly — and NOTHING OFFLINE EXERCISED
// EITHER STATE, before or after. A workflow step is the one place in this repository
// where a defect costs a whole publish to discover.
//
// ── IT EXECUTES THE DECISION, IT DOES NOT READ IT ─────────────────────────────────────
//
// A static check over the YAML would assert that `$CHAIN_ARG` appears on the right line,
// which a comment could satisfy. So this extracts the step's flag-assembly FRAGMENT,
// sets the environment variables the step's `env:` maps from `${{ inputs.* }}` to the
// values GitHub would give them, and RUNS it under bash with `blocktracer-publish` stubbed
// to record its argv. What is asserted is the argv the publisher would actually have
// received.
//
// NO EXPRESSION INSIDE A `run:` SCRIPT. The inputs reach the scripts of the R2 workflows
// (`publish-r2.yml`, `publish-r2-site.yml`, `r2-staging.yml`) only through a step's `env:`,
// never as a `${{ … }}` written into the script text, which the credential workflows' bound
// check refuses (SEC-962). This file also sweeps those three for any expression inside a
// `run:` block (`runExpressions`), and a fragment that still holds one is refused.
//
// The fragment is bounded by anchors rather than line numbers, and a missing anchor is a
// REFUSAL rather than a skip: the step being restructured is exactly when this must speak
// up, and a check that silently matched nothing would go quiet at that moment.

import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// `--workflow <path>` exists so the mutation proof below can point this at a copy whose
// assembly has been moved back below the dry-run branch. A gate that cannot be aimed at a
// known-bad input is a gate whose redness nobody has seen.
const WORKFLOW = process.argv.includes("--workflow")
  ? process.argv[process.argv.indexOf("--workflow") + 1]
  : ".github/workflows/publish-r2.yml";

/** The step's whole `run:` body, dedented, without parsing YAML — the block scalar's
 *  indentation is uniform and `js-yaml` is not a dependency of this repository's gates. */
export function publishStepBody(text) {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => /^\s*- name: Publish$/.test(l));
  if (i < 0) return { error: "no `- name: Publish` step in the workflow" };
  const runIdx = lines.findIndex((l, k) => k > i && /^\s*run: \|/.test(l));
  if (runIdx < 0) return { error: "the Publish step has no `run: |` block" };
  const indent = lines[runIdx + 1].match(/^\s*/)[0].length;
  const out = [];
  for (let k = runIdx + 1; k < lines.length; k++) {
    const l = lines[k];
    if (l.trim() === "") { out.push(""); continue; }
    if (l.match(/^\s*/)[0].length < indent) break;
    out.push(l.slice(indent));
  }
  return { body: out.join("\n") };
}

/** From `REFRESH=()` through the end of the dry-run branch: the decision under test. */
export function flagFragment(body) {
  const start = body.indexOf('REFRESH=()');
  if (start < 0) return { error: 'the body no longer contains `REFRESH=()`' };
  const marker = 'if [ "$DRY_RUN" = "true" ]; then';
  const dry = body.indexOf(marker, start);
  if (dry < 0) return { error: "the dry-run branch is not below the flag assembly — " +
    "which is the defect 2ccbd0d fixed, so this is a refusal and not a parse failure" };
  // To the end of the branch: `exit 0` is its last statement, and the `fi` after it
  // closes the branch. (Two further bindings stood here, computed while this was being
  // written and read by nothing — found by auditing my own files for exactly that, after
  // three such values turned out to be the night's actual defects.)
  const tail = body.indexOf("exit 0", dry);
  if (tail < 0) return { error: "the dry-run branch has no `exit 0`" };
  const fiAfter = body.indexOf("fi", tail);
  return { fragment: body.slice(start, fiAfter + 2) };
}

/** The Publish step's `env:` entries that map an input: NAME -> input name. */
export function publishStepInputEnv(text) {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => /^\s*- name: Publish$/.test(l));
  const out = {};
  if (i < 0) return out;
  let inEnv = false;
  for (let k = i + 1; k < lines.length; k++) {
    const l = lines[k];
    if (/^\s*run: \|/.test(l)) break;
    if (/^\s{8}env:\s*$/.test(l)) { inEnv = true; continue; }
    if (inEnv && /^\s{8}\S/.test(l)) inEnv = false;
    const m = inEnv && /^\s{10}([A-Z_][A-Z0-9_]*):\s*\$\{\{\s*inputs\.([a-z-]+)\s*\}\}\s*$/.exec(l);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** The fragment with the step's input variables set as GitHub would set them. An input this
 *  check does not set is a REFUSAL (a silently-empty input would make every assertion below
 *  vacuous), and so is any expression left in the fragment itself. */
export function render(fragment, inputs, env) {
  if (/\$\{\{/.test(fragment)) {
    return { error: "the fragment holds a ${{ … }} expression inside the run: script; inputs reach it through the step's env:" };
  }
  const unknown = [];
  const sets = [];
  for (const [name, input] of Object.entries(env)) {
    if (!(input in inputs)) { unknown.push(input); continue; }
    sets.push(`${name}='${String(inputs[input]).replace(/'/g, "'\\''")}'`);
  }
  return unknown.length ? { error: `the step's env: names inputs this check does not set: ${[...new Set(unknown)].join(", ")}` }
                        : { rendered: `${sets.join("\n")}\n${fragment}` };
}

/** Every `${{ … }}` inside a `run:` script of `text` (a workflow), as `file:line: text`. */
export function runExpressions(text, file) {
  const lines = text.split("\n");
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    if (/^[|>]/.test(m[2])) {
      let j = i + 1;
      for (; j < lines.length; j++) {
        const l = lines[j];
        if (l.trim() !== "" && l.match(/^\s*/)[0].length <= indent) break;
        if (l.includes("${{")) found.push(`${file}:${j + 1}: ${l.trim()}`);
      }
      i = j - 1;
    } else if (m[2].includes("${{")) {
      found.push(`${file}:${i + 1}: ${lines[i].trim()}`);
    }
  }
  return found;
}

/** The three R2 workflows whose scripts must hold no expression. */
export const R2_WORKFLOWS = [".github/workflows/publish-r2.yml", ".github/workflows/publish-r2-site.yml",
  ".github/workflows/r2-staging.yml"];

export function runFragment(rendered, { chainsInTree = ["demo"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pubflags-"));
  try {
    for (const c of chainsInTree) mkdirSync(join(dir, "site", "d", c), { recursive: true });
    mkdirSync(join(dir, "bin"), { recursive: true });
    const rec = join(dir, "argv.txt");
    // The stub records argv and nothing else. `nix develop … --command X …` is stubbed too,
    // so the fragment's own `nix` wrapper does not need the store.
    for (const name of ["blocktracer-publish", "nix"]) {
      const p = join(dir, "bin", name);
      writeFileSync(p, `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> ${JSON.stringify(rec)}\nexit 0\n`);
      chmodSync(p, 0o755);
    }
    // `./blocktracer-publish` is called by path, so the stub goes there as well.
    writeFileSync(join(dir, "blocktracer-publish"),
      `#!/bin/sh\nprintf '%s\\n' "blocktracer-publish $*" >> ${JSON.stringify(rec)}\nexit 0\n`);
    chmodSync(join(dir, "blocktracer-publish"), 0o755);
    const script = join(dir, "frag.sh");
    writeFileSync(script, `set -uo pipefail\nRUNNER_TEMP=${JSON.stringify(join(dir, "tmp"))}\nmkdir -p "$RUNNER_TEMP"\n${rendered}\n`);
    const r = spawnSync("bash", [script], {
      cwd: dir, encoding: "utf8", timeout: 20_000,
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
    });
    let argv = "";
    try { argv = readFileSync(rec, "utf8"); } catch { argv = ""; }
    return { status: r.status, out: `${r.stdout}${r.stderr}`, argv };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CASES = [
  { name: "a dry run of ONE chain rehearses that chain",
    inputs: { "render-over-live": "false", refresh: "false", chain: "demo", "dry-run": "true", "break-stale-leases": "false" },
    want: [/blocktracer-publish .*--backend local/, /--chain demo/] },
  { name: "a dry run with --refresh rehearses the refresh",
    inputs: { "render-over-live": "false", refresh: "true", chain: "", "dry-run": "true", "break-stale-leases": "false" },
    want: [/--backend local/, /--refresh/] },
  { name: "a dry run of every chain names no chain",
    inputs: { "render-over-live": "false", refresh: "false", chain: "", "dry-run": "true", "break-stale-leases": "false" },
    want: [/--backend local/], notWant: [/--chain/] },
  { name: "render-over-live implies --refresh even when refresh is false",
    inputs: { "render-over-live": "true", refresh: "false", chain: "", "dry-run": "true", "break-stale-leases": "false" },
    want: [/--refresh/] },
  { name: "a chain that is not in the tree is REFUSED, in a dry run too",
    inputs: { "render-over-live": "false", refresh: "false", chain: "nosuch", "dry-run": "true", "break-stale-leases": "false" },
    wantStatus: 1, want: [], notWant: [/blocktracer-publish/],
    says: /the chain input names no chain in this tree/, notSays: /nosuch/ },
];

// ── THE LIVE BUCKET TAKES ONLY A RENDER-OVER-LIVE PUBLISH ──────────────────────────────
//
// The job's first step refuses any other publish into the live bucket, before any build or
// write. Like the flag assembly above, the step is RUN here, not read: its script is
// extracted, given the env: its step maps, and executed under bash.

export const LIVE_GUARD_STEP = "Publishes into the live bucket require render-over-live";

/** The `- name:` lines of the job's steps, in order. */
export function stepNames(text) {
  return text.split("\n").map((l) => /^\s{6}- name: (.*)$/.exec(l)).filter(Boolean).map((m) => m[1].trim());
}

/** The named step's `run: |` body, dedented, and its `env:` lines as written (name -> expression). */
export function namedStep(text, name) {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (i < 0) return { error: `no \`- name: ${name}\` step in the workflow` };
  const env = {};
  let inEnv = false, runIdx = -1;
  for (let k = i + 1; k < lines.length; k++) {
    const l = lines[k];
    if (/^\s{6}- /.test(l)) break;
    if (/^\s*run: \|/.test(l)) { runIdx = k; break; }
    if (/^\s{8}env:\s*$/.test(l)) { inEnv = true; continue; }
    if (inEnv && /^\s{8}\S/.test(l)) inEnv = false;
    const m = inEnv && /^\s{10}([A-Z_][A-Z0-9_]*):\s*(.*?)\s*$/.exec(l);
    if (m) env[m[1]] = m[2];
  }
  if (runIdx < 0) return { error: `the \`${name}\` step has no \`run: |\` block` };
  const indent = lines[runIdx + 1].match(/^\s*/)[0].length;
  const out = [];
  for (let k = runIdx + 1; k < lines.length; k++) {
    const l = lines[k];
    if (l.trim() === "") { out.push(""); continue; }
    if (l.match(/^\s*/)[0].length < indent) break;
    out.push(l.slice(indent));
  }
  return { body: out.join("\n"), env };
}

/** What the guard step's env: must map, exactly: the two inputs and the same live-bucket
 *  expression the workflow's other steps compare against. */
export const LIVE_GUARD_ENV = {
  BUCKET: "${{ inputs.bucket }}",
  LIVE_BUCKET: "${{ secrets.R2_BUCKET || 'blocktracer' }}",
  RENDER_OVER_LIVE: "${{ inputs.render-over-live }}",
};

const LIVE_GUARD_CASES = [
  { name: "the live bucket WITHOUT render-over-live is REFUSED",
    vars: { BUCKET: "blocktracer", LIVE_BUCKET: "blocktracer", RENDER_OVER_LIVE: "false" },
    wantStatus: 1, says: /refusing: publishes into the live bucket require render-over-live\./ },
  { name: "the live bucket WITH render-over-live proceeds",
    vars: { BUCKET: "blocktracer", LIVE_BUCKET: "blocktracer", RENDER_OVER_LIVE: "true" },
    wantStatus: 0 },
  { name: "a staging bucket without render-over-live proceeds",
    vars: { BUCKET: "blocktracer-staging", LIVE_BUCKET: "blocktracer", RENDER_OVER_LIVE: "false" },
    wantStatus: 0 },
  { name: "a live bucket set by the R2_BUCKET secret is the one compared",
    vars: { BUCKET: "blocktracer-prod-x", LIVE_BUCKET: "blocktracer-prod-x", RENDER_OVER_LIVE: "false" },
    wantStatus: 1, says: /refusing: publishes into the live bucket require render-over-live\./ },
];

/** Run the guard step's body with `vars`; nothing else on PATH is stubbed, because the step
 *  calls nothing. */
export function runGuard(body, vars) {
  const dir = mkdtempSync(join(tmpdir(), "liveguard-"));
  try {
    const sets = Object.entries(vars).map(([k, v]) => `${k}='${String(v).replace(/'/g, "'\\''")}'`).join("\n");
    const script = join(dir, "guard.sh");
    writeFileSync(script, `${sets}\n${body}\n`);
    const r = spawnSync("bash", [script], { cwd: dir, encoding: "utf8", timeout: 20_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every assertion about the guard over `text`; returns the failure lines. */
export function liveGuardFindings(text) {
  const bad = [];
  const step = namedStep(text, LIVE_GUARD_STEP);
  if (step.error) return [step.error];
  if (/\$\{\{/.test(step.body)) bad.push("the guard's run: script holds a ${{ … }} expression");
  for (const [k, v] of Object.entries(LIVE_GUARD_ENV)) {
    if (step.env[k] !== v) bad.push(`the guard's env: maps ${k} to ${step.env[k] ?? "nothing"}, expected ${v}`);
  }
  // FIRST: before any step builds, stages or writes anything.
  const names = stepNames(text);
  if (names[0] !== LIVE_GUARD_STEP) bad.push(`the guard is step ${names.indexOf(LIVE_GUARD_STEP) + 1} of the job, not the first`);
  for (const c of LIVE_GUARD_CASES) {
    const got = runGuard(step.body, c.vars);
    const problems = [];
    if (got.status !== c.wantStatus) problems.push(`exit ${got.status}, wanted ${c.wantStatus}`);
    if (c.says && !c.says.test(got.out)) problems.push(`output did not match ${c.says}`);
    // No message names the bucket: a refusal is a workflow command the runner reads.
    if (/blocktracer-prod-x/.test(got.out)) problems.push("the output names the bucket");
    if (problems.length) bad.push(`${c.name}: ${problems.join("; ")}\n        output: ${got.out.trim().replace(/\n/g, " | ")}`);
  }
  return bad;
}

export function main() {
  let text;
  try { text = readFileSync(WORKFLOW, "utf8"); }
  catch (e) { console.log(`::error::${WORKFLOW} is unreadable: ${e.message}`); return 1; }
  const step = publishStepBody(text);
  if (step.error) { console.log(`::error::${step.error}`); return 1; }
  const frag = flagFragment(step.body);
  if (frag.error) { console.log(`::error::${frag.error}`); return 1; }

  const env = publishStepInputEnv(text);

  let failures = 0;
  // NO EXPRESSION INSIDE A run: SCRIPT, in any of the three R2 workflows (see the header).
  let swept = 0;
  for (const f of R2_WORKFLOWS) {
    let t;
    try { t = f === WORKFLOW ? text : readFileSync(f, "utf8"); }
    catch (e) { console.log(`  FAIL  ${f} is unreadable: ${e.message}`); failures += 1; continue; }
    swept += 1;
    const found = runExpressions(t, f);
    if (found.length) {
      failures += 1;
      console.log(`  FAIL  ${f}: ${found.length} expression(s) inside a run: script; pass them through env:`);
      for (const x of found) console.log(`        ${x}`);
    }
  }
  console.log(failures === 0 ? `  ok    no \${{ … }} inside a run: script in the ${swept} R2 workflows` : "");
  // MUTANT: one expression put back into the Publish step's script is found.
  const mutated = text.replace('if [ "$DRY_RUN" = "true" ]; then', 'if [ "${{ inputs.dry-run }}" = "true" ]; then');
  if (mutated === text || runExpressions(mutated, "mutant").length !== 1) {
    console.log("  FAIL  MUTANT: an expression put back into the Publish script is not found");
    failures += 1;
  } else {
    console.log("  ok    MUTANT: an expression put back into the Publish script is found");
  }

  for (const c of CASES) {
    // The two inputs the flag assembly does not read, set so the step's env: is complete.
    const r = render(frag.fragment, { bucket: "blocktracer-test", "allow-foreign-chains": "false", ...c.inputs }, env);
    if (r.error) { console.log(`  FAIL  ${c.name}\n        ${r.error}`); failures += 1; continue; }
    const got = runFragment(r.rendered);
    const problems = [];
    const wantStatus = c.wantStatus ?? 0;
    if (got.status !== wantStatus) problems.push(`exit ${got.status}, wanted ${wantStatus}`);
    for (const re of c.want ?? []) if (!re.test(got.argv)) problems.push(`argv did not match ${re}`);
    for (const re of c.notWant ?? []) if (re.test(got.argv)) problems.push(`argv matched ${re} and should not`);
    if (c.says && !c.says.test(got.out)) problems.push(`output did not match ${c.says}`);
    if (c.notSays && c.notSays.test(got.out)) problems.push(`output matched ${c.notSays} and should not`);
    if (problems.length) {
      failures += 1;
      console.log(`  FAIL  ${c.name}`);
      for (const p of problems) console.log(`        ${p}`);
      console.log(`        argv: ${got.argv.trim().replace(/\n/g, " | ") || "(nothing recorded)"}`);
    } else {
      console.log(`  ok    ${c.name}`);
    }
  }
  // THE LIVE-BUCKET GUARD, and its mutant: the same workflow with the guard's condition
  // replaced by `false`, a guard that never refuses, must be caught.
  const guard = liveGuardFindings(text);
  if (guard.length) { failures += guard.length; for (const g of guard) console.log(`  FAIL  live-bucket guard: ${g}`); }
  else console.log(`  ok    the live bucket takes only a render-over-live publish (${LIVE_GUARD_CASES.length} cases; the guard is the first step)`);
  const neutered = text.replace('if [ "$BUCKET" = "$LIVE_BUCKET" ] && [ "$RENDER_OVER_LIVE" != "true" ]; then',
                                'if false; then');
  if (neutered === text || liveGuardFindings(neutered).length === 0) {
    console.log("  FAIL  MUTANT: a guard that never refuses is not caught"); failures += 1;
  } else {
    console.log("  ok    MUTANT: a guard that never refuses is caught");
  }

  const asserted = CASES.length;
  if (asserted !== 5) { console.log(`  FAIL  this check declares 5 cases and ran ${asserted}`); failures += 1; }
  console.log(failures === 0
    ? `\nthe publish step hands the publisher the flags the inputs ask for — ${asserted} case(s)`
    : `\n${failures} of ${asserted} case(s) did not decide as written.`);
  return failures === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
