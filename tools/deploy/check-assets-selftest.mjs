#!/usr/bin/env node
// The self-test for `tools/deploy/check-assets.mjs`.
//
//   node tools/deploy/check-assets-selftest.mjs
//
// ── The bar ────────────────────────────────────────────────────────────────
//
// EVERY CHECK MUST BE SHOWN TO DECIDE. A guard that has never been observed to
// go red has not been demonstrated to do anything — and this particular guard
// was written in response to two incidents in which a green signal meant
// nothing, so a green signal from the guard itself is worth exactly as much as
// it can be shown to be.
//
// Each arm below builds a synthetic publish directory under `os.tmpdir()`,
// applies ONE mutation, and asserts three things:
//
//   1. the tree WITHOUT the mutation PASSES. Without this control, every
//      failure below is meaningless — a checker that failed unconditionally
//      would score identically on the breaks alone. The control is per-arm, not
//      global: an arm whose setup adds a bundle and a reference to it has a
//      different clean state from the base tree, and it is THAT state which
//      must be green before the mutation is applied.
//   2. the tree WITH the mutation FAILS (non-zero exit).
//   3. the check that goes red is THE ONE WRITTEN FOR THAT MUTATION, matched on
//      the check id in the output. Exit code alone would let A5 stand in for
//      A1's work and nobody would know.
//
// Arms 9, 10, 11 and 16 invert the test: they assert the guard stays GREEN on
// input that a careless implementation would flag. A gate that cries wolf is a
// gate that gets switched off, and then the incidents this exists to prevent
// recur with the guard still nominally in place. A false positive is therefore
// a failure of this self-test, not a rounding error.
//
// ── The three incidents, as arms ───────────────────────────────────────────
//
//   * `data-replay-engine="/replay-engine/"` with the directory missing, and
//     the same with the directory present but EMPTY (arms 7a/7b). Production
//     failure 1, reproduced as a fixture.
//   * `/assets/hydrate.js` shipped at full size with no page naming it
//     (arm 4). Production failure 2, reproduced as a fixture.
//   * the compiled stylesheet naming nine CodeTracer icons by their path in
//     CODETRACER's source tree, so `/_a/<hash>.css` sent every visitor to
//     `/public/resources/…` and 9 of 13 `url()`s were 404 (arm 12). Production
//     failure 3, reproduced as a fixture — and the one that went undetected
//     longest, because no gate had ever opened a stylesheet.
//
// The first two are the reason arms 4 and 5 exist at all: they are the "vacuous
// pass" direction, and a guard that only resolved references would be green on
// both. The third is the reason arm 16 pins COUNTS rather than a verdict: a
// `url()` lexer that silently stopped matching would make A6 green over any
// tree whatsoever, which is the same nothing the gap it closes was.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { bundleKeyFor } from "../capture/lib/hydration-bundle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CHECKER = join(HERE, "check-assets.mjs");

// ── The synthetic publish tree ─────────────────────────────────────────────
//
// A tree is a plain map of publish-relative path → contents. `DIR` makes an
// entry an empty DIRECTORY, which is a state a file map cannot otherwise
// express and which arm 7b needs: an empty `/replay-engine/` is a different
// defect from an absent one, and git itself cannot hold the fixture.
//
// It is a STRING sentinel rather than an object: trees are cloned with
// `structuredClone` before each run so an arm's mutation cannot leak into its
// own control, and a clone would break an identity comparison against an object.
// SPELLED AS AN ESCAPE, NOT A RAW NUL, so this file is TEXT to git. The byte
// was literal here, which made every diff of this file read
// "Bin 23386 -> 25156 bytes" — including the one that added arms 6c and 6d,
// so a reviewer got a size and no content. The escape is the same string at
// run time and leaves the sentinel exactly as the paragraph above argues for;
// only the source spelling changes.
const DIR = "\x00<empty-directory>";

/** `<!--SLOT-->` in the home page is where arms splice their references, so a
 *  mutation is a one-line string edit rather than a second copy of the page. */
const SLOT = "<!--SLOT-->";

const baseTree = () => ({
  "index.html":
    `<!doctype html><html><head><title>t</title>` +
    `<link rel="stylesheet" href="/assets/app.css"></head><body>` +
    `<a href="/about">About</a><a href="/">Home</a>${SLOT}</body></html>`,
  "about/index.html": `<!doctype html><a href="/">Home</a>`,
  // The base stylesheet carries ONE resolvable RELATIVE url, so every arm's
  // control exercises A6 on the subtle half rather than only on the easy one:
  // `url(bg.png)` in `/assets/app.css` is `/assets/bg.png`, and a checker that
  // resolved it against the site root instead would miss it. A sheet with no
  // url at all would have left A6 vacuous in every control here.
  "assets/app.css": "body{margin:0;background:url(bg.png)}\n",
  "assets/bg.png": "\x89PNG\r\n\x1a\n",
});

const CONTAINER = "t/mk/kx/mkkxsjcmx6uk3l5d76rg2gie3n/trace.ct";
const CONTAINER_URL = "/" + CONTAINER;

// The hydration bundle under its content-addressed name, and the page's tag for it.
const BUNDLE_BODY = "console.log('hydrate')\n";
const BUNDLE = bundleKeyFor(BUNDLE_BODY);
const BUNDLE_TAG = `<script src="/${BUNDLE}" defer></script>`;

/** Splice markup into the home page at the slot. */
const inHome = (tree, markup) => {
  tree["index.html"] = tree["index.html"].replace(SLOT, markup + SLOT);
  return tree;
};

function materialise(tree) {
  const root = mkdtempSync(join(tmpdir(), "check-assets-selftest-"));
  for (const [rel, contents] of Object.entries(tree)) {
    const target = join(root, rel);
    if (contents === DIR) { mkdirSync(target, { recursive: true }); continue; }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return root;
}

/** Run the real checker, as a subprocess, against a materialised tree.
 *  A subprocess rather than an import on purpose: the exit code is half of what
 *  CI reads, and an in-process call cannot observe it. */
function runChecker(tree, args = []) {
  const root = materialise(tree);
  try {
    const r = spawnSync(process.execPath, [CHECKER, "--dir", root, ...args], { encoding: "utf8" });
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    const verdicts = new Map();
    for (const m of out.matchAll(/^ {2}(A\d)  (PASS|FAIL|NOT REQUIRED)  /gm)) verdicts.set(m[1], m[2]);
    const overall = /^check-assets: PASS/m.test(out) ? "PASS"
      : /^check-assets: FAIL/m.test(out) ? "FAIL" : "(no verdict line)";
    return { code: r.status, out, verdicts, overall, root };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── The arms ───────────────────────────────────────────────────────────────
//
// setup      clean additions the arm needs; the result must PASS (the control).
// mutate     the single defect; the result must FAIL, on `expect`.
// expect     the check id that must go red. Absent → the arm asserts a PASS.
// also       optional extra assertions on the mutated run's per-check verdicts.
// expectOut  a pattern the CLEAN run's output must match. A "stays green" arm
//            asserting only the exit code is weak: a guard that reclassified
//            off-origin URLs as document-relative would still exit 0, having
//            silently stopped doing the thing the arm exists to prove. This
//            pins the CLASSIFICATION, not just the verdict — found by mutating
//            the classifier and watching arm 10 stay green.

const arms = [
  {
    name: "1  control — a clean synthetic publish tree passes",
  },
  {
    name: "2  A1 — a page names the hydration bundle and the file is ABSENT",
    mutate: (t) => inHome(t, BUNDLE_TAG),
    expect: "A1",
  },
  {
    name: "3  A2 — the hydration bundle is named and is ZERO BYTES",
    setup: (t) => {
      t[BUNDLE] = BUNDLE_BODY;
      return inHome(t, BUNDLE_TAG);
    },
    mutate: (t) => { t[BUNDLE] = ""; return t; },
    expect: "A2",
    // A missing file and an empty one must not collapse into one finding: they
    // have different causes (a build that never ran vs a copy that ran out of
    // space) and different fixes.
    also: { A1: "PASS" },
  },
  {
    name: "4  A4 — the hydration bundle ships non-empty and NO page references it",
    mutate: (t) => {
      const body = "x".repeat(96 * 1024);
      t[bundleKeyFor(body)] = body;
      return t;
    },
    expect: "A4",
    // The vacuity direction, and the whole reason A4 exists: every reference in
    // the tree still resolves, so A1 is green while the product is broken.
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    // The fixed address the bundle had before it was named by its hash. A build that
    // writes it again is caught here: no page this exporter renders names it.
    name: "4b A4 — a file at the old fixed address that NO page references",
    setup: (t) => { t[BUNDLE] = BUNDLE_BODY; return inHome(t, BUNDLE_TAG); },
    mutate: (t) => { t["assets/hydrate.js"] = BUNDLE_BODY; return t; },
    expect: "A4",
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    // The control names a bundle that is its own hash; one changed byte is a file
    // whose immutable address no longer describes it.
    name: "4c A4 — ONE BYTE of the named bundle changed after it was named",
    setup: (t) => { t[BUNDLE] = BUNDLE_BODY; return inHome(t, BUNDLE_TAG); },
    mutate: (t) => { t[BUNDLE] = BUNDLE_BODY.replace("h", "H"); return t; },
    expect: "A4",
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    // Two builds' bundles in one tree: the reference resolves, so A1 is green, and the
    // second file is one nothing loads.
    name: "4d A4 — a SECOND bundle beside the one the pages name",
    setup: (t) => { t[BUNDLE] = BUNDLE_BODY; return inHome(t, BUNDLE_TAG); },
    mutate: (t) => { t[bundleKeyFor("older\n")] = "older\n"; return t; },
    expect: "A4",
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    // Another page still names the bundle, so it is referenced; this one is a still frame.
    name: "4e A4 — ONE debugger page lost its script while another keeps it",
    setup: (t) => {
      t[BUNDLE] = BUNDLE_BODY;
      t["c/tx/1/debug/index.html"] = `<!doctype html><html lang="en" data-register="debugger"><body>${BUNDLE_TAG}</body></html>`;
      t["c/tx/2/debug/index.html"] = t["c/tx/1/debug/index.html"];
      return t;
    },
    mutate: (t) => {
      t["c/tx/2/debug/index.html"] = t["c/tx/2/debug/index.html"].replace(BUNDLE_TAG, "");
      return t;
    },
    expect: "A4",
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    name: "5  A3 — --require-traces and NO page names any container (vacuity)",
    args: ["--require-traces"],
    setup: (t) => {
      t[CONTAINER] = "CTFMT0\x00trace bytes\n";
      return inHome(t, `<div data-trace="${CONTAINER_URL}"></div>`);
    },
    mutate: (t) => {
      t["index.html"] = t["index.html"].replace(`<div data-trace="${CONTAINER_URL}"></div>`, "");
      return t;
    },
    expect: "A3",
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    name: "6  A3 — --require-traces and the named container is ZERO BYTES",
    args: ["--require-traces"],
    setup: (t) => {
      t[CONTAINER] = "CTFMT0\x00trace bytes\n";
      return inHome(t, `<div data-trace="${CONTAINER_URL}"></div>`);
    },
    mutate: (t) => { t[CONTAINER] = ""; return t; },
    expect: "A3",
  },
  {
    // Not in the original arm list, and added because arm 6 alone does not
    // distinguish A3's second half from A2: in arm 6 the empty container is
    // also a named zero-byte asset, so A2 would have caught it anyway. Here the
    // empty container is named by NOTHING, which A2 cannot see by construction.
    name: "6b A3 — an UNREFERENCED container is zero bytes (the half A2 cannot see)",
    args: ["--require-traces"],
    setup: (t) => {
      t[CONTAINER] = "CTFMT0\x00trace bytes\n";
      return inHome(t, `<div data-trace="${CONTAINER_URL}"></div>`);
    },
    mutate: (t) => { t["t/zz/qq/zzqqorphanedcontainer000000/trace.ct"] = ""; return t; },
    expect: "A3",
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    // THE RENDER-OVER-LIVE SHAPE, and it is the arm A1 did not have on
    // 2026-11-03 when it cost a publish 97 minutes of render before failing.
    //
    // A `render-over-live` publish renders the pages over the live bucket data
    // plane and re-uploads none of the `/t/**` containers, which is what
    // `--require-traces` being ABSENT declares. Run 41577994135 got through
    // staging, the build, the pointer pin, the index guard and the engine
    // vendoring, and then A1 called 60 of those references 404s — each one a
    // container that answers 200 from production.
    //
    // `expectOut` pins the SENTENCE and not just the verdict, because an A1
    // that had stopped classifying container references at all would also exit
    // 0 here while having quietly stopped doing its job — the same reason arm
    // 10 pins its classification.
    name: "6c no false failure — a container named but ABSENT is the live bucket's without --require-traces",
    setup: (t) => inHome(t, `<div data-trace="${CONTAINER_URL}"></div>`),
    expectOut: /container reference\(s\) NOT checked here because --require-traces is absent/,
    also: { A1: "PASS", A3: "NOT REQUIRED" },
  },
  {
    // The other direction, and the one that keeps 6c from being a hole: a
    // publish that DOES claim to carry its containers gets the old reading
    // back, so the exemption cannot be reached by accident.
    name: "6d A1 — the same absent container IS a 404 when --require-traces is passed",
    args: ["--require-traces"],
    setup: (t) => {
      t[CONTAINER] = "CTFMT0\x00trace bytes\n";
      return inHome(t, `<div data-trace="${CONTAINER_URL}"></div>`);
    },
    mutate: (t) => { delete t[CONTAINER]; return t; },
    expect: "A1",
  },
  {
    name: "7a A1 — data-replay-engine names a directory that is MISSING (incident 1)",
    setup: (t) => {
      t["replay-engine/engine.wasm"] = "\0asm\x01\0\0\0";
      return inHome(t, `<div class="dbg" data-replay-engine="/replay-engine/"></div>`);
    },
    mutate: (t) => { delete t["replay-engine/engine.wasm"]; return t; },
    expect: "A1",
  },
  {
    name: "7b A1 — data-replay-engine names a directory that exists and is EMPTY",
    setup: (t) => {
      t["replay-engine/engine.wasm"] = "\0asm\x01\0\0\0";
      return inHome(t, `<div class="dbg" data-replay-engine="/replay-engine/"></div>`);
    },
    mutate: (t) => { delete t["replay-engine/engine.wasm"]; t["replay-engine"] = DIR; return t; },
    expect: "A1",
  },
  {
    name: "8a A5 — an EMPTY publish directory",
    mutate: () => ({}),
    expect: "A5",
  },
  {
    name: "8b A5 — a non-empty publish directory with no index.html",
    mutate: (t) => { delete t["index.html"]; return t; },
    expect: "A5",
  },
  {
    name: "9  no false failure — ?v=2#frag on an existing file passes",
    setup: (t) => inHome(t, `<link rel="preload" href="/assets/app.css?v=2#frag" as="style">`),
  },
  {
    name: "10 no false failure — an external https:// reference is not resolved",
    setup: (t) => inHome(t,
      `<script src="https://nonexistent.invalid/x.js"></script>` +
      `<a href="mailto:hi@example.com">mail</a><a href="#top">top</a>` +
      `<img src="//cdn.invalid/logo.png">`),
    // Three off-origin (https:, mailto:, protocol-relative) and one fragment,
    // and they must be classified as such rather than merely happening not to
    // fail: a classifier that called them "document-relative" would also exit 0.
    expectOut: /not resolved: 3 external, 1 fragment-only, 0 empty, 0 document-relative/,
  },
  {
    // The false-positive class that would make this guard unusable against the
    // real tree: this site links `/aztec`, and a static host serves that from
    // `/aztec/index.html`. A guard demanding a regular file at the literal path
    // would report hundreds of failures on a perfectly good publish.
    name: "11 no false failure — a clean URL served from a directory index passes",
    setup: (t) => {
      t["aztec/tx/0xdeadbeef/index.html"] = `<!doctype html><a href="/aztec">chain</a>`;
      t["aztec/index.html"] = `<!doctype html><a href="/aztec/tx/0xdeadbeef">tx</a>`;
      return inHome(t, `<a href="/aztec/tx/0xdeadbeef">tx</a>`);
    },
  },
  {
    // ── PRODUCTION FAILURE 3, reproduced as a fixture ────────────────────
    //
    // The vendored CodeTracer Stylus sheets name their icons relative to the
    // SHEET's place in CodeTracer's source tree. BlockTracer compiles them into
    // `/_a/<hash>.css`, so the browser fetched `/public/resources/…` — and 9 of
    // the 13 `url()`s in the shipped stylesheet were a 404 for every visitor,
    // all 9 inside the `[data-register="debugger"]` scope. The mutation here is
    // the exact byte difference between the fix and the defect.
    name: "12 A6 — a compiled stylesheet names an icon relative to the UPSTREAM source tree",
    setup: (t) => {
      t["assets/ct-icons/origin-icons/sigma.svg"] = `<svg xmlns="http://www.w3.org/2000/svg"/>\n`;
      t["_a/0bad1dea0bad1dea.css"] =
        `[data-register="debugger"] .ct-origin-icon-sigma .ct-origin-badge-icon` +
        `{mask-image:url("/assets/ct-icons/origin-icons/sigma.svg");}\n`;
      return inHome(t, `<link rel="stylesheet" href="/_a/0bad1dea0bad1dea.css">`);
    },
    mutate: (t) => {
      t["_a/0bad1dea0bad1dea.css"] = t["_a/0bad1dea0bad1dea.css"].replace(
        "/assets/ct-icons/origin-icons/sigma.svg",
        "../../../public/resources/origin-icons/sigma.svg");
      return t;
    },
    expect: "A6",
    // THE WHOLE REASON THIS DEFECT SHIPPED. A1 reads HTML attributes, and the
    // `<link>` to the stylesheet resolves perfectly both before and after; A2
    // sees no zero-byte file. Every gate stayed green while the debugger panels
    // lost nine icons. Asserting both stay PASS is what keeps A6 the check that
    // owns stylesheet urls, rather than letting an unrelated red stand in.
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    name: "13 A6 — a stylesheet names a site-absolute url with no file behind it",
    setup: (t) => {
      t["assets/icons/door.svg"] = `<svg xmlns="http://www.w3.org/2000/svg"/>\n`;
      t["_a/0bad1dea0bad1dea.css"] = `.door{mask-image:url(/assets/icons/door.svg)}\n`;
      return inHome(t, `<link rel="stylesheet" href="/_a/0bad1dea0bad1dea.css">`);
    },
    mutate: (t) => { delete t["assets/icons/door.svg"]; return t; },
    expect: "A6",
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    // A6's zero-byte half, and why it is A6's and not A2's: A2's subject is a
    // zero-byte asset named by a PUBLISHED PAGE, and nothing but the stylesheet
    // names this one. A2 cannot see it by construction, which is the same
    // relationship arm 6b has to A3.
    name: "14 A6 — a stylesheet names a file that exists and is ZERO BYTES (the half A2 cannot see)",
    setup: (t) => {
      t["assets/icons/globe.svg"] = `<svg xmlns="http://www.w3.org/2000/svg"/>\n`;
      t["_a/0bad1dea0bad1dea.css"] = `.globe{mask-image:url('/assets/icons/globe.svg')}\n`;
      return inHome(t, `<link rel="stylesheet" href="/_a/0bad1dea0bad1dea.css">`);
    },
    mutate: (t) => { t["assets/icons/globe.svg"] = ""; return t; },
    expect: "A6",
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    // The second carrier. CSS that moves from an external sheet into a `<style>`
    // block must not move out of A6's sight with it — and a `<style>` block's
    // relative urls resolve against THE PAGE's directory, not the sheet's, which
    // is a different base and therefore a separate thing to get right.
    name: "15 A6 — a <style> block in a page carries an unresolvable relative url",
    setup: (t) => {
      t["aztec/logo.svg"] = `<svg xmlns="http://www.w3.org/2000/svg"/>\n`;
      t["aztec/index.html"] =
        `<!doctype html><html><head><style>.l{background:url(logo.svg)}</style>` +
        `</head><body><a href="/">Home</a></body></html>`;
      return inHome(t, `<a href="/aztec">chain</a>`);
    },
    mutate: (t) => { delete t["aztec/logo.svg"]; return t; },
    expect: "A6",
    also: { A1: "PASS", A2: "PASS" },
  },
  {
    // The false-positive class that would make A6 unusable, with the counts
    // PINNED. A checker whose `url()` lexer had stopped matching would exit 0
    // here having checked nothing at all — which is precisely how the gap A6
    // closes stayed open — so the arm asserts the CLASSIFICATION, not the
    // verdict. 5 urls: the base sheet's `bg.png`, and the four below.
    name: "16 no false failure — data:, https:, a #fragment mask and a resolving relative url",
    setup: (t) => {
      t["_a/0bad1dea0bad1dea.css"] =
        `.a{background:url("data:image/svg+xml,%3Csvg%2F%3E")}` +
        `.b{background:url(https://cdn.invalid/x.png)}` +
        `.c{mask:url(#clip)}` +
        `.d{background:url("../assets/bg.png")}\n`;
      return inHome(t, `<link rel="stylesheet" href="/_a/0bad1dea0bad1dea.css">`);
    },
    expectOut:
      /stylesheets:  2 carrier\(s\), 5 url\(\) total \(2 same-origin → 1 distinct asset\(s\), 2 external, 1 fragment-only, 0 empty\)/,
  },
];

// ── Drive them ─────────────────────────────────────────────────────────────

let passed = 0;
const failures = [];

for (const arm of arms) {
  const args = arm.args ?? [];
  const problems = [];

  // The control: the arm's own clean state.
  const clean = (arm.setup ?? ((t) => t))(baseTree());
  const cleanRun = runChecker(structuredClone(clean), args);
  if (cleanRun.code !== 0 || cleanRun.overall !== "PASS") {
    problems.push(
      `control did not pass (exit ${cleanRun.code}, verdict ${cleanRun.overall}); ` +
      `every assertion below would be meaningless\n${indent(cleanRun.out)}`);
  }
  if (arm.expectOut && !arm.expectOut.test(cleanRun.out)) {
    problems.push(`the clean run's output did not match ${arm.expectOut} — the guard exits 0 ` +
      `but is no longer doing what this arm exists to prove\n${indent(cleanRun.out)}`);
  }

  if (arm.mutate) {
    const mutated = arm.mutate(structuredClone(clean)) ?? clean;
    const run = runChecker(mutated, args);
    if (run.code === 0 || run.overall !== "FAIL") {
      problems.push(`mutation did not turn the guard red (exit ${run.code}, verdict ${run.overall})\n${indent(run.out)}`);
    }
    const got = run.verdicts.get(arm.expect);
    if (got !== "FAIL") {
      problems.push(
        `${arm.expect} was "${got ?? "(not reported)"}", expected FAIL — ` +
        `the check written for this mutation is not the one that decided\n${indent(run.out)}`);
    }
    for (const [id, want] of Object.entries(arm.also ?? {})) {
      const v = run.verdicts.get(id);
      if (v !== want) {
        problems.push(`${id} was "${v ?? "(not reported)"}", expected ${want} — ` +
          `this mutation must be caught by ${arm.expect} alone\n${indent(run.out)}`);
      }
    }
  } else if (cleanRun.code !== 0) {
    // A pass-arm: already asserted above, but say so with the arm's own words.
    problems.push("this arm asserts the guard stays GREEN and it did not");
  }

  if (problems.length === 0) {
    passed++;
    console.log(`  PASS  ${arm.name}`);
  } else {
    failures.push(arm.name);
    console.log(`  FAIL  ${arm.name}`);
    for (const p of problems) console.log(`        ${p}`);
  }
}

function indent(text) {
  return text.trimEnd().split("\n").map((l) => `          | ${l}`).join("\n");
}

// ── THE SCALE SHAPE, ASSERTED ON THE SOURCE ───────────────────────────────
//
// `walkFiles` used to end a directory branch with `out.push(...walkFiles(p))`.
// A spread passes every element as an ARGUMENT, and V8's argument limit is
// around 125,000 — so on a big publish tree it threw `RangeError: Maximum call
// stack size exceeded` rather than checking anything. Publish run 38328767038
// reached this checker with a 385,731-page tree, having passed the stage, the
// render, the pointer pin, the index guard and the engine vendoring, and died
// here in four seconds.
//
// THIS IS A SHAPE ASSERTION, NOT A SCALE MEASUREMENT, and the distinction is
// stated because it matters: an honest scale arm needs more than 125,000 real
// files, which is ~20 s and 140,000 inodes per run, and a suite nobody will
// wait for is a suite that gets skipped. The scale failure WAS reproduced
// directly — 140,000 files in one directory, `RangeError` before the fix and
// `140000` after, in both `check-assets.mjs` and `check-freshness.mjs` — and
// what this arm keeps is the shape that caused it.
{
  const forbidden = /push\(\.\.\.\s*walkFiles/;
  const problems = [];
  for (const f of ["check-assets.mjs", "check-freshness.mjs"]) {
    // COMMENTS ARE STRIPPED FIRST, and the first version of this arm did not:
    // the fix's own comment quotes the forbidden spelling to explain it, so the
    // arm matched the explanation and reported both files as still broken. A
    // guard that reads prose as code is a guard that fails on being documented.
    const src = readFileSync(join(HERE, f), "utf8")
      .split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
    if (forbidden.test(src)) {
      problems.push(`${f} spreads walkFiles into push(); over ~125,000 entries that `
        + `throws RangeError instead of walking. Use a loop.`);
    }
    // THE CONTROL: the search is a search. Each file must still CONTAIN a
    // `walkFiles` recursion for the pattern above to have had anything to find.
    if (!/for \(const \w+ of walkFiles\(/.test(src)) {
      problems.push(`${f} has no \`for (… of walkFiles(…))\` at all, so the check `
        + `above would pass on a file that had stopped recursing entirely.`);
    }
  }
  if (problems.length === 0) {
    passed++;
    console.log("  PASS  neither walker spreads its recursion into push() — the shape that "
      + "broke on a 385,731-page tree");
  } else {
    failures.push("the walkers do not spread their recursion");
    console.log("  FAIL  neither walker spreads its recursion into push()");
    for (const p of problems) console.log(`        ${p}`);
  }
}

console.log("");
console.log(`arms: ${passed}/${arms.length + 1} passed`);
if (failures.length) {
  console.log(`check-assets-selftest: FAIL — ${failures.length} arm(s): ${failures.join("; ")}`);
  process.exit(1);
}
console.log("check-assets-selftest: PASS — every check in check-assets.mjs was shown to decide");
