#!/usr/bin/env node
// Self-test for H2 of `check-hydration-divergence.mjs`:
// "hydration adds no class the page cannot draw".
//
//   node tools/capture/check-hydration-divergence-selftest.mjs
//
// ── Why this exists ────────────────────────────────────────────────────────
//
// H2 went silent once already, and nothing noticed. It looked for an inline
// `<style>` in a built page; the whole-site export moved the stylesheet to a
// content-addressed `<link rel="stylesheet" href="/_a/<hash>.css">`, the regex
// matched nothing, and H2 reported NOT RUN — which exits 0 — on every run from
// then on (codetracer-pm issue 2026-11-26, "H2 never runs since the stylesheet
// left the page"). The CI step that runs the checker stayed green throughout.
//
// So every arm of H2's stylesheet resolution is driven here over a tree this
// file writes, and each verdict is asserted — including the two that must NOT
// be green: a linked target the tree does not hold FAILS, and a class the
// linked sheet does not draw FAILS. The arm that regressed is
// `linked-root-absolute`: with the inline-only reader it answers NOT RUN, and
// this file fails on that.
//
// No mocks: the fixtures are real files in a real directory, read through the
// same exported `judgeH2` the checker's `main` calls. Only the bundle and the
// Nim source are strings, and they are passed exactly as `main` reads them.

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";

import { judgeH2 } from "./check-hydration-divergence.mjs";

// A bundle that adds two literal classes, and a Nim source whose ternary adds
// two more — the two populations `judgeH2` reads.
const BUNDLE_JS = `el.classList.add("alpha"); other.classList.add('beta'); x.classList.add(Temporary1);`;
const HYDRATE_NIM = `btn.classList.add(if ok: "gamma".cstring else: "delta".cstring)`;
const DRAWS_ALL = `.alpha{color:red}\n.beta,.gamma{color:blue}\n.delta:hover{color:green}`;
// `.delta` appears only inside a comment, which is not a rule.
const DRAWS_ALL_BUT_DELTA = `.alpha{color:red}\n.beta,.gamma{color:blue}\n/* .delta is drawn elsewhere */`;

/** `.delta` excused, guarded on the attribute CodeTracer's Call Trace selects. */
const BY_DESIGN_DELTA = new Map([
  ["delta", { reason: "test reason", appearsOn: { attr: "data-ct-panel-content", value: "Calltrace" } }],
]);

function page(head) {
  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>t</title>${head}</head><body><main></main></body></html>\n`;
}

/** Each case: the files of one built tree, and the verdict H2 must reach. */
const CASES = [
  {
    name: "inline-style",
    files: { "index.html": page(`<style>${DRAWS_ALL}</style>`) },
    verdict: "pass",
  },
  {
    name: "inline-style-undrawn",
    files: { "index.html": page(`<style>${DRAWS_ALL_BUT_DELTA}</style>`) },
    verdict: "fail",
    failureMatches: /\.delta/,
  },
  {
    // THE REGRESSED ARM: what every built page has looked like since the
    // stylesheet became an asset.
    name: "linked-root-absolute",
    files: {
      "index.html": page(`<link rel="stylesheet" href="/_a/0123456789abcdef.css" />`),
      "_a/0123456789abcdef.css": DRAWS_ALL,
    },
    verdict: "pass",
  },
  {
    name: "linked-attribute-order-and-query",
    files: {
      "index.html": page(`<link href='/_a/s.css?v=1#x' media=all rel="preload stylesheet">`),
      "_a/s.css": DRAWS_ALL,
    },
    verdict: "pass",
  },
  {
    name: "linked-relative-from-a-nested-page",
    files: {
      "tx/abc/index.html": page(`<link rel="stylesheet" href="../../_a/s.css">`),
      "_a/s.css": DRAWS_ALL,
    },
    verdict: "pass",
  },
  {
    name: "linked-and-inline-together",
    files: {
      "index.html": page(`<link rel="stylesheet" href="/_a/s.css"><style>.delta{color:green}</style>`),
      "_a/s.css": DRAWS_ALL_BUT_DELTA,
    },
    verdict: "pass",
  },
  {
    name: "linked-undrawn",
    files: {
      "index.html": page(`<link rel="stylesheet" href="/_a/s.css">`),
      "_a/s.css": DRAWS_ALL_BUT_DELTA,
    },
    verdict: "fail",
    failureMatches: /class\(es\) the shipped stylesheet has no rule for: \.delta/,
  },
  {
    name: "linked-target-missing",
    files: { "index.html": page(`<link rel="stylesheet" href="/_a/gone.css">`) },
    verdict: "fail",
    failureMatches: /does not hold: "\/_a\/gone\.css"/,
  },
  {
    // One sheet present is not enough when the page links two.
    name: "one-of-two-linked-targets-missing",
    files: {
      "index.html": page(`<link rel="stylesheet" href="/_a/s.css"><link rel="stylesheet" href="/_a/gone.css">`),
      "_a/s.css": DRAWS_ALL,
    },
    verdict: "fail",
    failureMatches: /"\/_a\/gone\.css"/,
  },
  {
    name: "linked-outside-the-tree",
    files: { "index.html": page(`<link rel="stylesheet" href="../outside.css">`) },
    verdict: "fail",
    failureMatches: /outside the tree/,
  },
  {
    name: "linked-on-another-origin",
    files: { "index.html": page(`<link rel="stylesheet" href="https://example.invalid/s.css">`) },
    verdict: "fail",
    failureMatches: /another origin/,
  },
  {
    // A <link> that is not a stylesheet is not one, and a page with only that
    // carries no sheet at all.
    name: "neither-only-a-non-stylesheet-link",
    files: { "index.html": page(`<link rel="canonical" href="/">`) },
    verdict: "not-run",
  },
  {
    name: "neither-no-page-at-all",
    files: { "_a/s.css": DRAWS_ALL },
    verdict: "not-run",
  },
  // ── UNSTYLED_BY_DESIGN and its guard ─────────────────────────────────────
  //
  // An entry excuses an undrawn class only while no built page carries the
  // element the bundle would put it on. The first arm is the state the real
  // tree is in (the selector is present, as it is in the shipped bundle, but
  // no element carries the attribute); the other three are a page growing
  // that element, in each quoting HTML allows, and each must FAIL.
  {
    name: "by-design-excused-no-page-carries-it",
    files: {
      "index.html": page(
        `<link rel="stylesheet" href="/_a/s.css">` +
          `<script>document.querySelectorAll("[data-ct-panel-content='Calltrace']")</script>` +
          `<style>[data-ct-panel-content="Calltrace"]{}</style>`,
      ),
      "tx/abc/index.html": page(`<link rel="stylesheet" href="/_a/s.css"><div data-ct-panel-content="State"></div>`),
      "_a/s.css": DRAWS_ALL_BUT_DELTA,
    },
    unstyled: BY_DESIGN_DELTA,
    verdict: "pass",
    lineMatches: /^  · \.delta unstyled by design: test reason \[guarded: no built page carries data-ct-panel-content="Calltrace", 2 page\(s\) read/,
  },
  {
    name: "by-design-breached-double-quoted",
    files: {
      "index.html": page(`<link rel="stylesheet" href="/_a/s.css">`),
      "tx/abc/index.html": page(`<link rel="stylesheet" href="/_a/s.css"><li class="lm_tab" data-ct-panel-content="Calltrace"></li>`),
      "_a/s.css": DRAWS_ALL_BUT_DELTA,
    },
    unstyled: BY_DESIGN_DELTA,
    verdict: "fail",
    failureMatches: /\.delta is in UNSTYLED_BY_DESIGN because no page carries data-ct-panel-content="Calltrace", but 1 built page\(s\) do: .*tx\/abc\/index\.html/,
  },
  {
    name: "by-design-breached-single-quoted",
    files: {
      "index.html": page(`<link rel="stylesheet" href="/_a/s.css"><li\nDATA-CT-PANEL-CONTENT = 'Calltrace'>`),
      "_a/s.css": DRAWS_ALL_BUT_DELTA,
    },
    unstyled: BY_DESIGN_DELTA,
    verdict: "fail",
    failureMatches: /\.delta is in UNSTYLED_BY_DESIGN/,
  },
  {
    name: "by-design-breached-unquoted-in-another-tree",
    files: {
      "index.html": page(`<link rel="stylesheet" href="/_a/s.css">`),
      "_a/s.css": DRAWS_ALL_BUT_DELTA,
      // A second built tree, as main passes both dist and dist-hydrated.
      "../dist-hydrated/tx/abc/index.html": page(`<li data-ct-panel-content=Calltrace>`),
    },
    pageRoots: ["dist", "dist-hydrated"],
    unstyled: BY_DESIGN_DELTA,
    verdict: "fail",
    failureMatches: /\.delta is in UNSTYLED_BY_DESIGN.*dist-hydrated/,
  },
];

const root = mkdtempSync(join(tmpdir(), "hydration-divergence-selftest-"));
const failures = [];
try {
  for (const c of CASES) {
    const tree = join(root, c.name, "dist");
    for (const [rel, body] of Object.entries(c.files)) {
      const p = join(tree, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, body);
    }
    mkdirSync(tree, { recursive: true });
    const r = judgeH2({
      sheetRoot: tree,
      bundleJs: BUNDLE_JS,
      hydrateNim: HYDRATE_NIM,
      // Every other arm runs with an EMPTY list, so the stylesheet alone
      // decides it, whatever the checker's real list holds.
      unstyledByDesign: c.unstyled ?? new Map(),
      ...(c.pageRoots ? { pageRoots: c.pageRoots.map((d) => join(root, c.name, d)) } : {}),
    });
    const problems = [];
    if (r.verdict !== c.verdict) problems.push(`verdict ${r.verdict}, expected ${c.verdict}`);
    if (c.verdict === "fail" && !(r.failure && c.failureMatches.test(r.failure))) {
      problems.push(`failure sentence ${JSON.stringify(r.failure)} does not match ${c.failureMatches}`);
    }
    if (c.verdict !== "fail" && r.failure) problems.push(`unexpected failure: ${r.failure}`);
    if (c.verdict === "pass" && !r.lines.some((l) => l.startsWith("✓ H2  4 class(es)"))) {
      // Four: two literals plus the ternary's two. Fewer would mean the class
      // scan, not the stylesheet, decided the pass.
      problems.push(`no pass line over all four classes: ${JSON.stringify(r.lines)}`);
    }
    if (c.lineMatches && !r.lines.some((l) => c.lineMatches.test(l))) {
      problems.push(`no line matches ${c.lineMatches}: ${JSON.stringify(r.lines)}`);
    }
    if (problems.length) {
      failures.push(`${c.name}: ${problems.join("; ")}`);
      console.log(`✗ ${c.name.padEnd(44)} ${problems.join("; ")}`);
    } else {
      console.log(`✓ ${c.name.padEnd(44)} ${r.verdict}`);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("");
if (failures.length) {
  console.log(`H2 SELF-TEST: FAILED (${failures.length} of ${CASES.length} arm(s))`);
  process.exit(1);
}
console.log(`H2 SELF-TEST: PASS (${CASES.length} arms, each verdict reached)`);
