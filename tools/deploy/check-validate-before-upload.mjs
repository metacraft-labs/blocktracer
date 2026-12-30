#!/usr/bin/env node
// check-validate-before-upload.mjs — does every workflow that uploads a site tree
// run `blocktracer_validate` over the directory it uploads, after its last change
// and before the upload?
//
// This checks WHERE the validator runs, not what it judges. What the validator
// judges in that directory is stated in `docs/data-contract.md` under
// "validateTree".
//
// Usage:
//   node tools/deploy/check-validate-before-upload.mjs
//
// ── WHAT IT ASSERTS, PER WORKFLOW IN `UPLOADS` ──────────────────────────────
//
//   V1  the job holds exactly one step named `VALIDATE_STEP`;
//   V2  that step runs `nix develop .#ci --command just validate-release <dir>`,
//       the Justfile's release recipe (one body with `validate`, so the validator
//       has one definition), and nothing else. In the one workflow that renders
//       over a staged copy of the bucket (`publish-r2.yml`), the run is exactly
//       an `if` on the render-over-live input, passing `--pointer-targets` with
//       the staged copy in that branch only, and the env binds the condition to
//       that input. Where the upload goes through the publisher (the entry
//       sets `receipt`), every such command ends with
//       `--receipt "$RUNNER_TEMP/validation-receipt.json"`;
//   V3  it is unconditional: no `if:` and no `continue-on-error:`, so a failing
//       validation fails the job, and no upload step carries either, so none runs
//       after a failed validation. The validate step sets no `shell:`, an upload step
//       none but `bash`, neither a `working-directory:`, and the workflow no
//       `defaults:`, so both run as written, in the same directory. A step key this
//       parser cannot read (quoted, or with a space before its colon) is refused, and
//       so is `BASH_ENV` anywhere in the workflow. Where the entry sets
//       `maxTimeoutMinutes`
//       (publish-r2.yml, whose tree can be a whole live history), the step
//       carries its own `timeout-minutes:` of at most that value, and a timeout
//       fails the job like any other failure;
//   V4  every declared upload step exists, and the directory it uploads
//       (`blocktracer-publish --tree <dir>`, `wrangler pages deploy <dir>`) is
//       the directory the validate step names;
//   V5  every step in the job that LOOKS like an upload (the same command
//       shapes, `wrangler@<version>` too, plus `aws s3 cp|sync|mv` from a local
//       path into `s3://`, options before the path included) is a
//       declared upload step, so an upload added later is not missed;
//   V6  the validate step comes before every upload step;
//   V7  every step between the validate step and the last upload step is an
//       upload step or on that workflow's allow-list of steps known to leave the
//       tree unchanged. Any other step fails, so a step that changes the tree
//       after it was validated cannot be added without updating this list.
//   V8  across every workflow in `.github/workflows/`, `--pointer-targets` is
//       an argument of exactly two commands: the validator's own command line
//       (`just validate-release …` or `blocktracer_validate …`, bare or through
//       `nix develop .#ci --command`) and
//       `nix develop .#ci --command node tools/chain/check-served-trees.mjs …`.
//       Its value there is `"$LIVE_ORIGIN"`, never a literal path, with one
//       exception: in a workflow whose entry sets `selfOrigin` (the Pages deploy,
//       which replaces everything that origin serves), check-served-trees.mjs may
//       take the uploaded directory itself, and only when `--site`, `--origin` and
//       `--pointer-targets` are each given once and all name it. Its `--cache`,
//       where given, is a path under `$RUNNER_TEMP`, outside the tree, and it takes no
//       other option there. On any other
//       command line (an uploader, a script, another node tool), or where it is
//       not a command's argument at all, it is refused. Comment lines are
//       skipped, and a command continued over lines with `\` is read as one.
//       Where the validator may take it is narrowed further by V2.
//   V9  where the entry sets `receipt`, every `blocktracer-publish` command in
//       the upload steps reads the receipt the validate step writes:
//       `--accept-receipt` with the same path, exactly once.
//
// ── WHAT IT DOES NOT CATCH ─────────────────────────────────────────────────
//
// It reads the workflows' text, so it is a check on how they are written, not a
// sandbox. Known gaps, each needing a deliberate edit of a workflow that review
// sees:
//
//   * a command inside an upload step's own script that changes the tree before
//     the upload command runs (V7 judges the steps between, not inside one);
//   * a step renamed to an allow-listed name (V7 matches the allow-list by name);
//   * an upload done by a `uses:` action, or by a publisher reached through a
//     variable (V5 reads `run:` text for the command shapes above);
//   * an upload job or workflow that is not in `UPLOADS`.

// ── THE FALSIFYING SELF-CHECK ───────────────────────────────────────────────
//
// The same assertions are then run on in-memory copies of each workflow, each
// with one mutation applied, and every mutated copy must FAIL under the rule that
// mutation breaks (`MUTATION_RULE`), with a finding the unmutated copy does not have.
// A refusal for any other reason does not count:
//
//   m1  the validate step removed;
//   m2  the validate step moved after the last upload step;
//   m3  the validate step aimed at a different directory;
//   m4  an unknown step inserted between the validate step and the upload;
//   m5  `continue-on-error: true` added to the validate step;
//   m6  `--pointer-targets` passed outside the render-over-live branch;
//   m7  the debug recipe used instead of the release one;
//   m8  (publish-r2.yml) the branch's condition bound to another input;
//   m9  (publish-r2.yml) the step's `timeout-minutes:` removed;
//   m10 a `shell:` of its own on the validate step;
//   m11 a `working-directory:` on the validate step;
//   m12 `if: always()` on the upload step;
//   m13 a `working-directory:` on the upload step;
//   m14 a `shell:` other than bash on the upload step;
//   m15 a workflow-wide `defaults:` that sets the shell;
//   m16 `npx wrangler@4 pages deploy` of another directory in the upload step;
//   m17 `aws s3 cp --recursive` of another directory in the upload step;
//   m18 `continue-on-error: true` on the upload step;
//   m19 a `defaults:` on the job;
//   m20 a quoted `"if": always()` on the upload step;
//   m21 `shell : echo {0}`, a space before the colon, on the validate step;
//   m22 a `BASH_ENV` in the workflow's `env:`;
//   m23 `npx wrangler --config x pages deploy` of another directory in the upload step;
//   m24 `npx wrangler --cwd other-site pages deploy` in the upload step;
//   r1  (receipt entries) the validate step writes no receipt;
//   r2  (receipt entries) the publisher reads no receipt;
//   r3  (receipt entries) the publisher reads a different receipt path;
//   r4  (receipt entries) the publisher is handed a second tree (`-t other-site`);
//   x1  (every workflow) a step passing `--pointer-targets` to a command that
//       is neither of V8's two added to `ci.yml`.
//
// And V8's allow-list is run over synthetic workflow texts (`V8_CASES`): the
// validator's command line and check-served-trees.mjs, on one line and
// continued over lines, must be accepted, and so must the Pages deploy's own
// directory; an uploader, another node tool, check-served-trees.mjs with a literal
// path, check-served-trees.mjs outside the dev shell, and the own-directory form in
// another workflow, over a different tree or given to the validator must be refused,
// each for the reason its case names.
//
// A check that passes over its own mutations is checking nothing, so a mutation
// that is not refused is a failure of this script.
//
// ── THE PARSER ──────────────────────────────────────────────────────────────
//
// A small targeted parser and not a YAML library, like `check-runner-labels.mjs`:
// the `deploy-gates` job runs plain node with no dependencies. It reads the
// shape these workflows are written in (two-space indentation, steps as
// `      - key: value` items under `    steps:`) and REFUSES a job it cannot
// find steps in, rather than reporting nothing about it.

import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const VALIDATE_STEP = "Validate the tree about to be uploaded (blocktracer_validate)";

// A step that may sit between the validate step and the upload, in every
// workflow: a check over the trees about to be served, which reads them and
// writes nothing.
const SERVED_TREES_CHECK = "Check the trees the new client will serve (check-served-trees.mjs)";

// THE VALIDATION RECEIPT. Where the upload goes through the publisher, the validate
// step writes the validator's receipt to this path (`--receipt`) and every publisher
// command in the upload step reads the same path (`--accept-receipt`): the publisher
// appends a generation to the chain's accepted-generations record only on it
// (docs/data-contract.md, "The accepted-generations record"). `wrangler` takes no
// receipt, so the Pages entry carries none.
export const RECEIPT = "$RUNNER_TEMP/validation-receipt.json";

// `allowedBetween` lists the steps known to leave the uploaded tree unchanged.
// `Break stale publish leases` deletes `_leases/*` objects in the bucket and
// neither reads nor writes `site/`.
export const UPLOADS = [
  {
    file: ".github/workflows/publish-r2-site.yml",
    job: "publish",
    dir: "site",
    recipe: "validate-release",
    uploads: ["Publish"],
    allowedBetween: [SERVED_TREES_CHECK],
    receipt: RECEIPT,
  },
  {
    file: ".github/workflows/deploy-cloudflare-pages.yml",
    job: "deploy",
    dir: "site",
    recipe: "validate-release",
    uploads: ["Deploy to Cloudflare Pages"],
    allowedBetween: [SERVED_TREES_CHECK],
    // The deploy replaces the whole Pages deployment and the tree is self-contained,
    // so what the origin will serve is this tree: V8 lets check-served-trees.mjs take
    // it as its own live copy. The publisher's workflows add to a bucket that already
    // serves other generations, so none of them may set this.
    selfOrigin: true,
  },
  {
    file: ".github/workflows/r2-staging.yml",
    job: "publish",
    dir: "site",
    recipe: "validate-release",
    uploads: ["Publish to the staging bucket"],
    allowedBetween: [SERVED_TREES_CHECK],
    receipt: RECEIPT,
  },
  {
    file: ".github/workflows/publish-r2.yml",
    job: "publish",
    dir: "site",
    recipe: "validate-release",
    uploads: ["Publish"],
    allowedBetween: [SERVED_TREES_CHECK, "Break stale publish leases"],
    receipt: RECEIPT,
    // The staged copy of the bucket's data plane, which the staging step exports
    // as LIVE_ORIGIN, is the pointer-targets tree, under render-over-live only.
    pointerTargets: { env: "RENDER_OVER_LIVE", input: "render-over-live", origin: "LIVE_ORIGIN" },
    // A render-over-live tree is the whole live history; the step is bounded
    // on its own, inside the job's 600 minutes.
    maxTimeoutMinutes: 180,
  },
];

// ── parsing ─────────────────────────────────────────────────────────────────

const indentOf = (line) => line.match(/^ */)[0].length;
const isBlank = (line) => /^\s*$/.test(line);
const unquote = (v) => {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
};

/** The steps of job `job`, each `{ name, keys, start, end }`, where `keys` maps a
 *  step key to its value (a block scalar dedented, a nested mapping as raw text)
 *  and `start`/`end` are the step's line range, `end` exclusive. `null` when the
 *  job or its `steps:` cannot be found. */
export function parseSteps(text, job) {
  const lines = text.split("\n");
  const jobsAt = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsAt < 0) return null;
  let jobAt = -1;
  for (let i = jobsAt + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i]) && !/^#/.test(lines[i])) break; // left `jobs:`
    if (new RegExp(`^  ${job}:\\s*$`).test(lines[i])) { jobAt = i; break; }
  }
  if (jobAt < 0) return null;
  let jobEnd = lines.length;
  for (let i = jobAt + 1; i < lines.length; i++) {
    const l = lines[i];
    if (isBlank(l) || /^\s*#/.test(l)) continue;
    if (indentOf(l) <= 2) { jobEnd = i; break; }
  }
  let stepsAt = -1;
  for (let i = jobAt + 1; i < jobEnd; i++) {
    if (/^ {4}steps:\s*$/.test(lines[i])) { stepsAt = i; break; }
  }
  if (stepsAt < 0) return null;

  const steps = [];
  let i = stepsAt + 1;
  while (i < jobEnd) {
    const l = lines[i];
    if (isBlank(l) || /^\s*#/.test(l)) { i++; continue; }
    if (indentOf(l) < 6) break; // left `steps:`
    if (!/^ {6}- /.test(l)) { i++; continue; }
    const start = i;
    let end = i + 1;
    while (end < jobEnd) {
      const m = lines[end];
      if (!isBlank(m) && indentOf(m) <= 6) break;
      end++;
    }
    // Trailing blank lines belong between steps, not to this one.
    while (end > start + 1 && isBlank(lines[end - 1])) end--;
    const body = [" ".repeat(8) + l.slice(8), ...lines.slice(start + 1, end)];
    steps.push({ ...parseStepBody(body), start, end });
    i = end;
  }
  return steps;
}

function parseStepBody(body) {
  const keys = {};
  const unread = []; // lines where a step key stands that the pattern below does not read
  let k = 0;
  while (k < body.length) {
    const m = body[k].match(/^ {8}([A-Za-z0-9_-]+):(?:\s(.*))?$/);
    if (!m) {
      if (/^ {8}[^\s#]/.test(body[k])) unread.push(body[k].trim());
      k++;
      continue;
    }
    const key = m[1];
    const raw = (m[2] ?? "").trim();
    const nested = [];
    let j = k + 1;
    while (j < body.length && (isBlank(body[j]) || indentOf(body[j]) > 8)) {
      nested.push(body[j]);
      j++;
    }
    if (/^[|>][-+]?$/.test(raw)) {
      const ind = Math.min(...nested.filter((n) => !isBlank(n)).map(indentOf));
      keys[key] = nested.map((n) => n.slice(Number.isFinite(ind) ? ind : 0)).join("\n").trimEnd();
    } else if (raw === "" || raw.startsWith("#")) {
      keys[key] = nested.join("\n");
    } else {
      const inline = ["uses", "if", "name", "id", "continue-on-error", "timeout-minutes"].includes(key)
        ? raw.replace(/\s+#.*$/, "")
        : raw;
      keys[key] = [inline, ...nested.map((n) => n.trim())].join(" ").trim();
    }
    k = j;
  }
  return { name: keys.name !== undefined ? unquote(keys.name) : undefined, keys, unread };
}

// ── what an upload looks like ───────────────────────────────────────────────

/** The directories a step uploads, or `null` when it uploads nothing. Shell line
 *  continuations are joined first, so `--tree` on the next line is still seen. */
export function uploadDirs(step) {
  const run = (step.keys.run ?? "").replace(/\\\n\s*/g, " ");
  const dirs = [];
  let found = false;
  for (const m of run.matchAll(/blocktracer-publish\b(?![./])([^\n]*)/g)) {
    if (/^\s*src\//.test(m[1])) continue;
    found = true;
    // EVERY spelling of the tree option the publisher's parser accepts (`--tree`,
    // `-t`, with a space, `=` or `:`), each one reported: a second `--tree` or a
    // `-t` aimed elsewhere is a second directory, and V4 refuses any that is not the
    // validated one.
    const ts = [...m[1].matchAll(/(?:^|\s)(?:--tree|-t)(?:\s+|[=:])("?)([^\s"]+)\1/g)];
    if (ts.length === 0) dirs.push("<no --tree>");
    for (const t of ts) dirs.push(t[2]);
  }
  for (const m of run.matchAll(/wrangler(?:@[^\s"]+)?\s+(?:-[^\n;|&]*?\s)?pages\s+(?:deploy|publish)\s+("?)([^\s"]+)\1/g)) {
    found = true;
    dirs.push(m[2]);
  }
  // wrangler reads its directory argument from there, so what it uploads is not the
  // directory its argument names here.
  if (/wrangler\b[^\n;|&]*\s--cwd\b/.test(run)) {
    found = true;
    dirs.push("<wrangler --cwd>");
  }
  // The word before the first `s3://` is the local source, unless only options come
  // before it, which is a copy out of a bucket.
  for (const m of run.matchAll(/\baws\s+(?:--?\S+\s+(?:[^\s-]\S*\s+)?)*?s3\s+(?:cp|sync|mv)\s+([^\n;|&]*)/g)) {
    const words = m[1].replace(/["']/g, "").trim().split(/\s+/);
    const at = words.findIndex((w) => w.startsWith("s3://"));
    const before = words.slice(0, Math.max(at, 0))
      .filter((w, i, all) => !w.startsWith("-") && !/^--(?:endpoint-url|region|profile)$/.test(all[i - 1] ?? ""));
    if (before.length === 0) continue;
    found = true;
    dirs.push(before.at(-1));
  }
  if (/\brclone\s+(?:copy|sync|move)\b/.test(run)) {
    found = true;
    dirs.push("<rclone>");
  }
  return found ? dirs : null;
}

// ── the rules ───────────────────────────────────────────────────────────────

const VALIDATE_CMD = /^nix develop \.#ci --command just (validate(?:-release)?) (\S+)$/;
const POINTER_FLAG = "--pointer-targets";

/** The non-blank, non-comment lines of a `run:` body, trimmed. */
const runLines = (run) => (run ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

/** V2: the problems with the validate step's command. */
function checkValidateRun(vstep, spec, where) {
  const problems = [];
  let lines = runLines(vstep.keys.run);
  if (lines[0] === "set -euo pipefail") lines = lines.slice(1);
  // Where the upload goes through the publisher, the command ends by writing the
  // validation receipt the upload step reads (V9).
  const receiptArg = spec.receipt ? ` --receipt "${spec.receipt}"` : "";
  const cmd = (line0) => {
    if (receiptArg && !line0.endsWith(receiptArg)) {
      return `does not write the validation receipt: it must end with '${receiptArg.trim()}'`;
    }
    const line = receiptArg ? line0.slice(0, -receiptArg.length) : line0;
    const m = line.match(VALIDATE_CMD);
    if (!m) return `runs ${JSON.stringify(line0)}, not 'nix develop .#ci --command just ${spec.recipe} ${spec.dir}${receiptArg}'`;
    if (m[1] !== spec.recipe) return `uses the '${m[1]}' recipe, the deploy paths use '${spec.recipe}'`;
    if (m[2] !== spec.dir) return `validates '${m[2]}', the upload reads '${spec.dir}'`;
    return null;
  };
  const pt = spec.pointerTargets;
  if (!pt) {
    if (lines.length !== 1) {
      problems.push(`${where}: V2 the validate step must run one command, runs ${lines.length} line(s): ${JSON.stringify(lines)}`);
    } else {
      const why = cmd(lines[0]);
      if (why) problems.push(`${where}: V2 the validate step ${why}`);
    }
    return problems;
  }
  const want = [
    `if [ "$${pt.env}" = "true" ]; then`,
    `nix develop .#ci --command just ${spec.recipe} ${spec.dir} ${POINTER_FLAG} "$${pt.origin}"${receiptArg}`,
    "else",
    `nix develop .#ci --command just ${spec.recipe} ${spec.dir}${receiptArg}`,
    "fi",
  ];
  if (lines.length !== want.length || lines.some((l, i) => l !== want[i])) {
    problems.push(`${where}: V2 the validate step must pass ${POINTER_FLAG} only when ${pt.env} is true; expected ${JSON.stringify(want)}, runs ${JSON.stringify(lines)}`);
  }
  const bound = new RegExp(`^\\s*${pt.env}:\\s*\\$\\{\\{\\s*inputs\\.${pt.input}\\s*\\}\\}\\s*$`, "m");
  if (!bound.test(vstep.keys.env ?? "")) {
    problems.push(`${where}: V2 the validate step's env must bind ${pt.env} to \${{ inputs.${pt.input} }}`);
  }
  return problems;
}

// V8's allow-list: the only commands `--pointer-targets` may be an argument of.
// `devShell` says whether the command must be run as `nix develop .#ci --command …`
// (required) or may also be run bare (optional). The flag's value must be the staged
// copy of the bucket, by its environment variable and quoted, never a literal path.
const POINTER_TARGETS_VALUE = '"$LIVE_ORIGIN"';
const DEV_SHELL = ["nix", "develop", ".#ci", "--command"];
const POINTER_TARGETS_COMMANDS = [
  // The validator's own command line, through the release recipe or the binary.
  { what: "just validate-release", devShell: "optional",
    matches: (w) => w[0] === "just" && w[1] === "validate-release" },
  { what: "blocktracer_validate", devShell: "optional",
    matches: (w) => /(^|\/)blocktracer[_-]validate$/.test(w[0] ?? "") },
  // The check over the trees the new client will serve, in the dev shell only.
  { what: "node tools/chain/check-served-trees.mjs", devShell: "required",
    matches: (w) => w[0] === "node" && w[1] === "tools/chain/check-served-trees.mjs" },
];

/** The logical lines of a workflow text: comment lines dropped, and a line ending
 *  in `\` joined with the lines it continues onto. Each is `{ line, text }`, where
 *  `line` is the 1-based number of its first physical line. */
function logicalLines(text) {
  const lines = text.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*#/.test(lines[i])) continue;
    const first = i;
    let joined = lines[i].trimEnd();
    while (joined.endsWith("\\") && i + 1 < lines.length) {
      i++;
      joined = joined.slice(0, -1) + " " + lines[i].trim();
    }
    out.push({ line: first + 1, text: joined });
  }
  return out;
}

/** The shell words of one logical line, quotes kept on each word, split into simple
 *  commands at `;`, `&&`, `||` and `|`, and cut at a `#` that starts a word. A small
 *  reading for the plain lines these workflows write, not a shell. */
function simpleCommands(line) {
  const commands = [[]];
  let word = "";
  let quote = "";
  let started = false;
  const endWord = () => {
    if (started) commands.at(-1).push(word);
    word = ""; started = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      word += c;
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && i + 1 < line.length) word += line[++i];
      continue;
    }
    if (c === "'" || c === '"') { quote = c; word += c; started = true; continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    if (c === "#" && !started) break;
    if (c === ";" || c === "|" || (c === "&" && line[i + 1] === "&")) {
      endWord();
      if ((c === "|" || c === "&") && line[i + 1] === c) i++;
      commands.push([]);
      continue;
    }
    word += c; started = true;
  }
  endWord();
  return commands.filter((c) => c.length);
}

/** Whether `w`, a check-served-trees.mjs command line, judges the directory `dir`
 *  against itself: `--site`, `--origin` and `--pointer-targets` each once, each `dir`. */
const CACHE_VALUE = /^"\$(?:RUNNER_TEMP|\{RUNNER_TEMP:\?\})\/[A-Za-z0-9_-]+"$/;
const SELF_OPTIONS = ["--site", "--origin", POINTER_FLAG, "--cache"];
const optionsKnown = (w) => w.slice(2).every((x, i, all) => (i % 2 === 0
  ? SELF_OPTIONS.includes(x)
  : all[i - 1] !== "--cache" || CACHE_VALUE.test(x)));
const judgesItself = (w, dir) => optionsKnown(w) && ["--site", "--origin", POINTER_FLAG].every((flag) => {
  const at = w.flatMap((x, i) => (x === flag || x.startsWith(`${flag}=`) ? [i] : []));
  return at.length === 1 && w[at[0]] === flag && w[at[0] + 1] === dir;
});

/** Why the simple command `words` of workflow `file`, which carries
 *  `--pointer-targets`, may not carry it, or `null` when it may. */
function pointerTargetsRefusal(words, file) {
  let w = words;
  // A step's one-line `run:` and the shell keywords that can precede a command.
  if (/^(- )?run:$/.test(w[0]) ) w = w.slice(1);
  else if (w[0] === "-" && w[1] === "run:") w = w.slice(2);
  while (["then", "else", "do", "!"].includes(w[0])) w = w.slice(1);
  const inDevShell = DEV_SHELL.every((d, i) => w[i] === d);
  if (inDevShell) w = w.slice(DEV_SHELL.length);
  const cmd = POINTER_TARGETS_COMMANDS.find((c) => c.matches(w));
  if (!cmd) {
    return `is an argument of '${w.slice(0, 3).join(" ")}', which is not the validator ` +
      `(just validate-release, blocktracer_validate) or ${POINTER_TARGETS_COMMANDS[2].what}`;
  }
  if (cmd.devShell === "required" && !inDevShell) {
    return `'${cmd.what}' must run as '${DEV_SHELL.join(" ")} ${cmd.what}'`;
  }
  const self = UPLOADS.find((u) => u.file === file && u.selfOrigin);
  if (self && cmd.devShell === "required" && judgesItself(w, self.dir)) return null;
  for (let i = 0; i < w.length; i++) {
    if (!w[i].includes(POINTER_FLAG)) continue;
    if (w[i] !== POINTER_FLAG) return `is spelled '${w[i]}'; pass it as '${POINTER_FLAG} ${POINTER_TARGETS_VALUE}'`;
    if (w[i + 1] !== POINTER_TARGETS_VALUE) {
      return `has the value ${JSON.stringify(w[i + 1] ?? "")}; its value must be ${POINTER_TARGETS_VALUE}`;
    }
  }
  return null;
}

/** V8: every line, in every workflow text given, that passes `--pointer-targets` to
 *  a command other than the validator's own command line or check-served-trees.mjs
 *  (`POINTER_TARGETS_COMMANDS`), or with a value other than `"$LIVE_ORIGIN"` (and,
 *  in a `selfOrigin` workflow, the uploaded directory judged against itself).
 *  Comment lines are skipped, and a command continued over lines with `\` is read
 *  as one. */
export function checkPointerTargetsPlacement(texts) {
  const problems = [];
  for (const [file, text] of texts) {
    for (const { line, text: logical } of logicalLines(text)) {
      if (!logical.includes(POINTER_FLAG)) continue;
      const carrying = simpleCommands(logical).filter((c) => c.some((w) => w.includes(POINTER_FLAG)));
      // The flag in a part of the line the reading above does not take as a word,
      // such as after a `#`, is not passed to anything, but is not accepted either.
      if (carrying.length === 0) {
        problems.push(`${file}:${line}: V8 ${POINTER_FLAG} where it is not an argument of a command`);
      }
      for (const words of carrying) {
        const why = pointerTargetsRefusal(words, file);
        if (why) problems.push(`${file}:${line}: V8 ${POINTER_FLAG} ${why}`);
      }
    }
  }
  return problems;
}

/** V9: every publisher command in an upload step reads the receipt the validate
 *  step writes: `--accept-receipt` with exactly `spec.receipt`, once per command.
 *  Continuation lines are joined first, as for `uploadDirs`. */
export function checkReceiptConsumed(step, spec, where) {
  const problems = [];
  const run = (step.keys.run ?? "").replace(/\\\n\s*/g, " ");
  for (const m of run.matchAll(/blocktracer-publish\b(?![./])([^\n]*)/g)) {
    if (/^\s*src\//.test(m[1])) continue; // the build line, not a run
    const args = [...m[1].matchAll(/--accept-receipt\s+("[^"]*"|\S+)/g)].map((a) => a[1]);
    if (args.length !== 1) {
      problems.push(`${where}: V9 '${step.name}' runs blocktracer-publish with ${args.length} --accept-receipt argument(s); it must read the validate step's receipt once ('--accept-receipt "${spec.receipt}"')`);
    } else if (args[0] !== `"${spec.receipt}"`) {
      problems.push(`${where}: V9 '${step.name}' reads the receipt ${args[0]}, and the validate step writes "${spec.receipt}"`);
    }
  }
  return problems;
}

/** The problems with one workflow text against one `UPLOADS` entry. Empty means
 *  the workflow holds every rule. */
export function checkWorkflow(text, spec) {
  const problems = [];
  const where = `${spec.file} job '${spec.job}'`;
  const steps = parseSteps(text, spec.job);
  if (!steps || steps.length === 0) return [`${where}: no steps found (job or steps: missing)`];

  const validates = steps.map((s, i) => [s, i]).filter(([s]) => s.name === VALIDATE_STEP);
  if (validates.length !== 1) {
    problems.push(`${where}: V1 expected exactly one step named '${VALIDATE_STEP}', found ${validates.length}`);
    return problems;
  }
  const [vstep, vAt] = validates[0];

  problems.push(...checkValidateRun(vstep, spec, where));

  for (const k of ["if", "continue-on-error"]) {
    if (k in vstep.keys) problems.push(`${where}: V3 the validate step carries '${k}: ${vstep.keys[k]}'; it must be unconditional and fail the job`);
  }
  for (const k of ["shell", "working-directory"]) {
    if (k in vstep.keys) problems.push(`${where}: V3 the validate step carries '${k}: ${vstep.keys[k]}'; it must run as written, in the job's own directory`);
  }
  for (const s of steps.filter((x) => spec.uploads.includes(x.name))) {
    for (const k of ["if", "continue-on-error", "working-directory"]) {
      if (k in s.keys) problems.push(`${where}: V3 the upload step '${s.name}' carries '${k}: ${s.keys[k]}'; it must run only after a passed validation, in the same directory`);
    }
    if ("shell" in s.keys && s.keys.shell !== "bash") {
      problems.push(`${where}: V3 the upload step '${s.name}' carries 'shell: ${s.keys.shell}'; only bash is read here`);
    }
  }
  for (const s of steps) {
    for (const l of s.unread) problems.push(`${where}: V3 step '${s.name ?? "unnamed"}' has a line this check cannot read as a key: ${JSON.stringify(l)}`);
  }
  if (text.includes("BASH_ENV")) {
    problems.push(`${where}: V3 the workflow names BASH_ENV, which runs a file before each bash step`);
  }
  if (/^(?: {4})?["']?defaults["']?\s*:/m.test(text)) {
    problems.push(`${where}: V3 the workflow or a job sets 'defaults:', which can change how the validate step runs`);
  }
  if (spec.maxTimeoutMinutes !== undefined) {
    const t = vstep.keys["timeout-minutes"];
    if (t === undefined) {
      problems.push(`${where}: V3 the validate step must carry its own 'timeout-minutes:' (at most ${spec.maxTimeoutMinutes})`);
    } else if (!/^[0-9]+$/.test(t) || Number(t) < 1 || Number(t) > spec.maxTimeoutMinutes) {
      problems.push(`${where}: V3 the validate step's 'timeout-minutes: ${t}' is not a whole number from 1 to ${spec.maxTimeoutMinutes}`);
    }
  }

  const uploadAt = [];
  for (const name of spec.uploads) {
    const at = steps.findIndex((s) => s.name === name);
    if (at < 0) { problems.push(`${where}: V4 declared upload step '${name}' not found`); continue; }
    uploadAt.push(at);
    const dirs = uploadDirs(steps[at]);
    if (!dirs) {
      problems.push(`${where}: V4 declared upload step '${name}' runs no recognised upload command`);
    } else {
      for (const d of dirs) {
        if (d !== spec.dir) problems.push(`${where}: V4 '${name}' uploads '${d}', the validate step checks '${spec.dir}'`);
      }
    }
  }

  if (spec.receipt) {
    for (const name of spec.uploads) {
      const st = steps.find((s) => s.name === name);
      if (st) problems.push(...checkReceiptConsumed(st, spec, where));
    }
  }

  steps.forEach((s, i) => {
    if (uploadDirs(s) && !spec.uploads.includes(s.name)) {
      problems.push(`${where}: V5 step ${i + 1} ('${s.name ?? s.keys.uses ?? "unnamed"}') uploads but is not a declared upload step`);
    }
  });

  for (const at of uploadAt) {
    if (at < vAt) problems.push(`${where}: V6 upload step '${steps[at].name}' runs before the validate step`);
  }

  const lastUpload = Math.max(-1, ...uploadAt);
  for (let i = vAt + 1; i < lastUpload; i++) {
    const s = steps[i];
    if (spec.uploads.includes(s.name)) continue;
    if (s.name && spec.allowedBetween.includes(s.name)) continue;
    problems.push(`${where}: V7 step '${s.name ?? s.keys.uses ?? "unnamed"}' sits between the validate step and the upload and is not known to leave '${spec.dir}' unchanged`);
  }
  return problems;
}

// ── mutations for the self-check ────────────────────────────────────────────

function withLines(text, f) {
  const lines = text.split("\n");
  f(lines);
  return lines.join("\n");
}

function findStep(text, spec, name) {
  return (parseSteps(text, spec.job) ?? []).find((s) => s.name === name);
}

const lastUploadStep = (text, spec) => {
  const steps = parseSteps(text, spec.job) ?? [];
  return steps.filter((s) => spec.uploads.includes(s.name)).at(-1);
};

export const MUTATIONS = {
  "m1 validate step removed": (text, spec) => {
    const v = findStep(text, spec, VALIDATE_STEP);
    if (!v) return null;
    return withLines(text, (l) => l.splice(v.start, v.end - v.start));
  },
  "m2 validate step moved after the upload": (text, spec) => {
    const v = findStep(text, spec, VALIDATE_STEP);
    if (!v) return null;
    const block = text.split("\n").slice(v.start, v.end);
    const without = withLines(text, (l) => l.splice(v.start, v.end - v.start));
    const u = lastUploadStep(without, spec);
    if (!u) return null;
    return withLines(without, (l) => l.splice(u.end, 0, ...block));
  },
  "m3 validate step aimed at another directory": (text, spec) => {
    const v = findStep(text, spec, VALIDATE_STEP);
    if (!v) return null;
    return withLines(text, (l) => {
      for (let i = v.start; i < v.end; i++) {
        l[i] = l[i].replace(`just ${spec.recipe} ${spec.dir}`, `just ${spec.recipe} ${spec.dir}-elsewhere`);
      }
    });
  },
  "m4 unknown step between validate and upload": (text, spec) => {
    const v = findStep(text, spec, VALIDATE_STEP);
    if (!v) return null;
    return withLines(text, (l) => l.splice(v.end, 0,
      "      - name: Add a file to the tree",
      `        run: echo x > ${spec.dir}/added.txt`));
  },
  "m5 validate step allowed to fail": (text, spec) => {
    const v = findStep(text, spec, VALIDATE_STEP);
    if (!v) return null;
    return withLines(text, (l) => l.splice(v.start + 1, 0, "        continue-on-error: true"));
  },
  "m6 pointer targets passed outside render-over-live": (text, spec) => {
    const v = findStep(text, spec, VALIDATE_STEP);
    if (!v) return null;
    return withLines(text, (l) => {
      // Inserted right after the directory, so a line that goes on to write the
      // receipt still carries the flag where the validator reads it.
      for (let i = v.start; i < v.end; i++) {
        if (l[i].includes(`just ${spec.recipe} ${spec.dir}`) && !l[i].includes(POINTER_FLAG)) {
          l[i] = l[i].replace(`just ${spec.recipe} ${spec.dir}`,
                              `just ${spec.recipe} ${spec.dir} ${POINTER_FLAG} "$LIVE_ORIGIN"`);
        }
      }
    });
  },
  "m7 debug recipe instead of the release one": (text, spec) => {
    const v = findStep(text, spec, VALIDATE_STEP);
    if (!v) return null;
    return withLines(text, (l) => {
      for (let i = v.start; i < v.end; i++) l[i] = l[i].replace(`just ${spec.recipe} `, "just validate ");
    });
  },
};

// Applied to the entries whose upload goes through the publisher (`receipt`).
export const RECEIPT_MUTATIONS = {
  "r1 the validate step writes no receipt": (text, spec) => {
    const v = findStep(text, spec, VALIDATE_STEP);
    if (!v) return null;
    return withLines(text, (l) => {
      for (let i = v.start; i < v.end; i++) l[i] = l[i].replace(` --receipt "${spec.receipt}"`, "");
    });
  },
  "r2 the publisher reads no receipt": (text, spec) => {
    const u = lastUploadStep(text, spec);
    if (!u) return null;
    return withLines(text, (l) => {
      for (let i = u.start; i < u.end; i++) l[i] = l[i].replace(` --accept-receipt "${spec.receipt}"`, "");
    });
  },
  "r3 the publisher reads another receipt path": (text, spec) => {
    const u = lastUploadStep(text, spec);
    if (!u) return null;
    return withLines(text, (l) => {
      for (let i = u.start; i < u.end; i++) {
        l[i] = l[i].replace(`--accept-receipt "${spec.receipt}"`,
                            `--accept-receipt "$RUNNER_TEMP/other-receipt.json"`);
      }
    });
  },
  "r4 the publisher is handed a second tree": (text, spec) => {
    const u = lastUploadStep(text, spec);
    if (!u) return null;
    return withLines(text, (l) => {
      for (let i = u.start; i < u.end; i++) {
        l[i] = l[i].replace(`--accept-receipt "${spec.receipt}"`,
                            `--accept-receipt "${spec.receipt}" -t other-site`);
      }
    });
  },
};

// One key set on a step (in place of its own, where it has one), or one command added
// to the end of an upload step's script.
const withKey = (name, line) => (text, spec) => {
  const s = findStep(text, spec, name(spec));
  if (!s) return null;
  const key = line.slice(0, line.indexOf(":") + 1);
  return withLines(text, (l) => {
    for (let i = s.end - 1; i > s.start; i--) if (l[i].startsWith(`        ${key}`)) l.splice(i, 1);
    l.splice(s.start + 1, 0, `        ${line}`);
  });
};
const withCommand = (command) => (text, spec) => {
  const u = lastUploadStep(text, spec);
  return u ? withLines(text, (l) => l.splice(u.end, 0, `          ${command}`)) : null;
};
const validateStep = () => VALIDATE_STEP;
const uploadStep = (spec) => spec.uploads.at(-1);
Object.assign(MUTATIONS, {
  "m10 a shell of its own on the validate step": withKey(validateStep, "shell: echo {0}"),
  "m11 a working-directory on the validate step": withKey(validateStep, "working-directory: other-site"),
  "m12 the upload step runs after a failure": withKey(uploadStep, "if: always()"),
  "m13 a working-directory on the upload step": withKey(uploadStep, "working-directory: other-site"),
  "m14 another shell on the upload step": withKey(uploadStep, "shell: python {0}"),
  "m15 a workflow-wide default shell": (text) =>
    text.replace(/^jobs:$/m, "defaults:\n  run:\n    shell: echo {0}\n\njobs:"),
  "m16 a versioned wrangler uploads another directory": withCommand("npx wrangler@4 pages deploy other-site"),
  "m17 aws s3 with an option first uploads another directory": withCommand("aws s3 cp --recursive other-site s3://b"),
  "m18 a failing upload is ignored": withKey(uploadStep, "continue-on-error: true"),
  "m19 a job's default working directory": (text, spec) =>
    text.replace(new RegExp(`^  ${spec.job}:$`, "m"), `  ${spec.job}:\n    defaults:\n      run:\n        working-directory: other-site`),
  "m20 a quoted condition on the upload step": withKey(uploadStep, '"if": always()'),
  "m21 a shell with a space before its colon on the validate step": withKey(validateStep, "shell : echo {0}"),
  "m22 BASH_ENV in the workflow": (text) => text.replace(/^jobs:$/m, "env:\n  BASH_ENV: ./other.sh\n\njobs:"),
  "m23 wrangler with an option first uploads another directory": withCommand("npx wrangler --config x pages deploy other-site"),
  "m24 wrangler runs in another directory": (text, spec) =>
    withCommand(`npx wrangler --cwd other-site pages deploy ${spec.dir}`)(text, spec),
});

// Applied only to publish-r2.yml's entry (pointer targets and its own timeout).
export const POINTER_MUTATIONS = {
  "m8 render-over-live condition bound to another input": (text, spec) => {
    const v = findStep(text, spec, VALIDATE_STEP);
    if (!v) return null;
    return withLines(text, (l) => {
      for (let i = v.start; i < v.end; i++) {
        l[i] = l[i].replace(`inputs.${spec.pointerTargets.input}`, "inputs.refresh");
      }
    });
  },
  "m9 the step's own timeout removed": (text, spec) => {
    const v = findStep(text, spec, VALIDATE_STEP);
    if (!v) return null;
    return withLines(text, (l) => {
      for (let i = v.end - 1; i >= v.start; i--) if (/^ {8}timeout-minutes:/.test(l[i])) l.splice(i, 1);
    });
  },
};

// The rule each mutation breaks: its arm holds only on a finding of that rule.
const MUTATION_RULE = {
  m1: "V1", m2: "V6", m3: "V2", m4: "V7", m5: "V3", m6: "V2", m7: "V2", m8: "V2", m9: "V3",
  m10: "V3", m11: "V3", m12: "V3", m13: "V3", m14: "V3", m15: "V3", m16: "V4", m17: "V4", m18: "V3",
  m19: "V3", m20: "V3", m21: "V3", m22: "V3", m23: "V4", m24: "V4",
  r1: "V2", r2: "V9", r3: "V9", r4: "V4",
};

// ── V8's synthetic cases ────────────────────────────────────────────────────

const V8_FIXTURE = ".github/workflows/v8-fixture.yml";
const step = (name, ...run) =>
  [`      - name: ${name}`, "        run: |", ...run.map((r) => `          ${r}`)].join("\n");
const PAGES = ".github/workflows/deploy-cloudflare-pages.yml";
const NOT_ALLOWED = "which is not the validator";
const SERVED_TREES_CMD = "nix develop .#ci --command node tools/chain/check-served-trees.mjs";

// `file` is the workflow the text is read as (V8_FIXTURE when absent); `why` is a
// part of the refusal the case must get.
export const V8_CASES = [
  {
    label: "accept: the validator's own command line",
    expect: "accept",
    text: step(VALIDATE_STEP,
      `nix develop .#ci --command just validate-release site ${POINTER_FLAG} "$LIVE_ORIGIN"`),
  },
  {
    label: "accept: check-served-trees on one line",
    expect: "accept",
    text: step(SERVED_TREES_CHECK,
      ': "${LIVE_ORIGIN:?the staged copy of the bucket is required}"',
      `${SERVED_TREES_CMD} --site site --origin "$ORIGIN" ${POINTER_FLAG} "$LIVE_ORIGIN" --cache "$RUNNER_TEMP/served-trees-cache"`),
  },
  {
    label: "accept: check-served-trees continued over lines",
    expect: "accept",
    text: step(SERVED_TREES_CHECK,
      ': "${LIVE_ORIGIN:?the staged copy of the bucket is required}"',
      `${SERVED_TREES_CMD} \\`,
      '  --site site --origin "$LIVE_ORIGIN" \\',
      `  ${POINTER_FLAG} "$LIVE_ORIGIN" \\`,
      '  --cache "$RUNNER_TEMP/served-trees-cache"'),
  },
  {
    label: "accept: the Pages deploy judges its own directory",
    expect: "accept",
    file: PAGES,
    text: step(SERVED_TREES_CHECK,
      `${SERVED_TREES_CMD} \\`,
      `  --site site --origin site ${POINTER_FLAG} site \\`,
      '  --cache "${RUNNER_TEMP:?}/served-trees"'),
  },
  {
    label: "refuse: another upload workflow judging its own directory",
    expect: "refuse",
    why: 'has the value "site"',
    file: ".github/workflows/publish-r2-site.yml",
    text: step(SERVED_TREES_CHECK,
      `${SERVED_TREES_CMD} --site site --origin site ${POINTER_FLAG} site`),
  },
  {
    label: "refuse: the Pages deploy judging one tree against another",
    expect: "refuse",
    why: 'has the value "site"',
    file: PAGES,
    text: step(SERVED_TREES_CHECK,
      `${SERVED_TREES_CMD} --site other-site --origin site ${POINTER_FLAG} site`),
  },
  {
    label: "refuse: the Pages deploy naming a second live copy",
    expect: "refuse",
    why: 'has the value "site"',
    file: PAGES,
    text: step(SERVED_TREES_CHECK,
      `${SERVED_TREES_CMD} --site site --origin site ${POINTER_FLAG} site ${POINTER_FLAG} other-site`),
  },
  {
    label: "refuse: the Pages deploy's check writing its verdict into the tree",
    expect: "refuse",
    why: 'has the value "site"',
    file: PAGES,
    text: step(SERVED_TREES_CHECK,
      `${SERVED_TREES_CMD} --site site --origin site ${POINTER_FLAG} site --verdict-out site/v.json`),
  },
  {
    label: "refuse: the Pages deploy's check keeping its cache in the tree",
    expect: "refuse",
    why: 'has the value "site"',
    file: PAGES,
    text: step(SERVED_TREES_CHECK,
      `${SERVED_TREES_CMD} --site site --origin site ${POINTER_FLAG} site --cache site/c`),
  },
  {
    label: "refuse: the Pages deploy's validator given its own directory",
    expect: "refuse",
    why: 'has the value "site"',
    file: PAGES,
    text: step(VALIDATE_STEP,
      `nix develop .#ci --command just validate-release site ${POINTER_FLAG} site`),
  },
  {
    label: "refuse: an uploader carrying the flag",
    expect: "refuse",
    why: NOT_ALLOWED,
    text: step("Upload", `aws s3 sync site s3://x ${POINTER_FLAG} "$LIVE_ORIGIN"`),
  },
  {
    label: "refuse: check-served-trees with a literal path",
    expect: "refuse",
    why: 'has the value "/srv/live-copy"',
    text: step(SERVED_TREES_CHECK,
      `${SERVED_TREES_CMD} --site site --origin "$ORIGIN" ${POINTER_FLAG} /srv/live-copy`),
  },
  {
    label: "refuse: another node tool carrying the flag",
    expect: "refuse",
    why: NOT_ALLOWED,
    text: step("Another tool",
      `nix develop .#ci --command node tools/chain/check-something-else.mjs --site site ${POINTER_FLAG} "$LIVE_ORIGIN"`),
  },
  {
    label: "refuse: check-served-trees outside the dev shell",
    expect: "refuse",
    why: "must run as",
    text: step(SERVED_TREES_CHECK,
      `node tools/chain/check-served-trees.mjs --site site --origin "$ORIGIN" ${POINTER_FLAG} "$LIVE_ORIGIN"`),
  },
];

const workflowTexts = () => {
  const dir = join(ROOT, ".github", "workflows");
  return new Map(readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()
    .map((f) => [`.github/workflows/${f}`, readFileSync(join(dir, f), "utf8")]));
};

// ── main ────────────────────────────────────────────────────────────────────

function main() {
  let failed = 0;
  let arms = 0;
  // An arm holds only on a finding that contains `why`, the mark of the rule under test.
  const refused = (label, file, problems, why) => {
    arms++;
    const own = why ? problems.filter((p) => p.includes(why)) : [];
    if (own.length === 0) {
      failed++;
      console.error(problems.length === 0
        ? `FAIL ${file} [${label}]: the mutated workflow PASSED; the check does not bite`
        : `FAIL ${file} [${label}]: refused, but not for its own reason (${why}): ${problems[0]}`);
    } else {
      console.log(`ok   ${file} [${label}]: refused (${own[0]})`);
    }
  };
  for (const spec of UPLOADS) {
    const text = readFileSync(join(ROOT, spec.file), "utf8");
    arms++;
    const problems = checkWorkflow(text, spec);
    if (problems.length) {
      failed++;
      console.error(`FAIL ${spec.file}:`);
      for (const p of problems) console.error(`  - ${p}`);
    } else {
      console.log(`ok   ${spec.file}: '${VALIDATE_STEP}' validates '${spec.dir}' before ${spec.uploads.map((u) => `'${u}'`).join(", ")}`);
    }
    const mutations = { ...MUTATIONS, ...(spec.pointerTargets ? POINTER_MUTATIONS : {}),
                        ...(spec.receipt ? RECEIPT_MUTATIONS : {}) };
    for (const [label, mutate] of Object.entries(mutations)) {
      const mutated = mutate(text, spec);
      if (mutated === null || mutated === text) {
        arms++;
        failed++;
        console.error(`FAIL ${spec.file} [${label}]: the mutation ${mutated === null ? "could not be applied" : "changed nothing"}, so the check was not exercised`);
        continue;
      }
      const rule = MUTATION_RULE[label.split(" ")[0]];
      refused(label, spec.file, checkWorkflow(mutated, spec).filter((p) => !problems.includes(p)),
              rule && `: ${rule} `);
    }
  }

  // V8 over every workflow as committed, then with a stray use added to ci.yml.
  const texts = workflowTexts();
  arms++;
  const placement = checkPointerTargetsPlacement(texts);
  if (placement.length) {
    failed++;
    console.error("FAIL V8:");
    for (const p of placement) console.error(`  - ${p}`);
  } else {
    console.log(`ok   ${POINTER_FLAG} is passed only to the validator or check-served-trees.mjs, as ${POINTER_TARGETS_VALUE} or the Pages deploy's own directory (${texts.size} workflows read)`);
  }
  const ci = ".github/workflows/ci.yml";
  if (!texts.has(ci)) {
    arms++;
    failed++;
    console.error(`FAIL [x1]: ${ci} not found, so the placement check was not exercised`);
  } else {
    // A command that is neither of V8's two, with the permitted value, so only the
    // command makes it a refusal.
    texts.set(ci, texts.get(ci) + `\n      - name: Stray\n        run: ./scripts/stray.sh site ${POINTER_FLAG} ${POINTER_TARGETS_VALUE}\n`);
    refused(`x1 ${POINTER_FLAG} added to another workflow`, ci, checkPointerTargetsPlacement(texts),
            `V8 ${POINTER_FLAG} is an argument of './scripts/stray.sh`);
  }

  // V8's allow-list, arm by arm, over synthetic workflow texts: the two commands
  // that may carry the flag are accepted in the forms the workflows write them, and
  // every other command line carrying it is refused.
  for (const c of V8_CASES) {
    const file = c.file ?? V8_FIXTURE;
    const problems = checkPointerTargetsPlacement(new Map([[file, c.text]]));
    if (c.expect === "refuse") {
      refused(`v8 ${c.label}`, file, problems, c.why);
    } else {
      arms++;
      if (problems.length) {
        failed++;
        console.error(`FAIL ${file} [v8 ${c.label}]: refused a permitted form`);
        for (const p of problems) console.error(`  - ${p}`);
      } else {
        console.log(`ok   ${file} [v8 ${c.label}]: accepted`);
      }
    }
  }

  console.log(`${arms - failed}/${arms} arms held (${UPLOADS.length} workflows)`);
  if (failed) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
