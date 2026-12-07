#!/usr/bin/env node
// VD.11 verification: verify_corpus_names_the_build_it_photographs
//                 and verify_hydration_adds_no_class_the_page_cannot_draw
//
//   node tools/capture/check-hydration-divergence.mjs [--write] [--json]
//
// ── Why this exists ────────────────────────────────────────────────────────
//
// THE ARTEFACT THIS CAMPAIGN PHOTOGRAPHS IS NOT THE ARTEFACT THE VISITOR LOADS.
//
// `client/dist` — what `cd client && just export` writes, and what every ready
// view that is not `hydrated: true` is captured from (`just check-coverage`
// prints the split; this line used to say "41 of the 49 ready views") — contains
// zero `.js`. `flake.nix`'s
// `packages.default`, which IS the deployed site, runs the same exporter with
// `-d:hydrationBundle=/assets/hydrate.js`, and `components/layout.debugLayout`
// emits that `<script>` on every debugger-shell route: every `debugger*` view,
// and every transaction whose trace is published. `pageLayout` emits none, so
// the explorer's other routes are the same bytes either way.
//
// That gap is not hypothetical and it has already produced two defects in the
// review record, one of them shipped:
//
//   * vd10-r2's `Supply sources` fix shipped a reason string that said "this
//     route ships no client script". True of the photographed build, FALSE of
//     the served one. A commit made to stop a control claiming what it could
//     not support misattributed its own cause.
//   * the same round's adversarial reviewer nearly filed a P1 on the engine
//     loading state before noticing that `hydrate.nim` rewrites that text on
//     the deployable build, so the state in the corpus is a capture-build
//     artefact rather than a page defect.
//
// Both are the same error, and neither is a reviewer's fault: nothing a
// reviewer reads has ever said which build the image in front of them is of.
// The brief's per-view table already carries a **Captured from** row for the
// `hydrated: true` views. The gap is that the OTHER arm said nothing, so
// the honest default reading — "this photograph is the product" — was wrong on
// exactly the views the campaign spends most of its rounds on.
//
// ── What is measured, and what deliberately is not ─────────────────────────
//
// The divergence has two halves and only one of them is knowable here.
//
//   * PRE-ENGINE. `hydrate.hydrate()` runs `upgradeCopyAffordances` first and
//     unconditionally — no worker, no wasm, no engine — then `announceLanding`.
//     Every visitor gets this, on every browser, whatever the engine does.
//     Fully determined by two artefacts this repository builds, so it is
//     measured here, exactly.
//   * POST-ENGINE. What the live session then paints. It depends on the 18 MB
//     replay wasm this repository deliberately does not vendor, and the harness
//     refuses to stand in for an engine that SUCCEEDS (`views.mjs`: "a stub
//     that pretended to step would file a fabricated session under the name of
//     a real one"). So it is NOT measured, and the divergence reported below is
//     a LOWER BOUND. Assertion H1's sentence says so, in the brief, where a
//     reviewer will read it.
//
// ── The assertions ─────────────────────────────────────────────────────────
//
//   H1. THE CORPUS NAMES THE BUILD IT PHOTOGRAPHS. For every ready view
//       captured from the plain tree, decide from the built trees — not from a
//       list — whether the route it photographs carries the hydration bundle on
//       the deployable build. The answer is committed to
//       `tools/capture/hydration-divergence.json`, `render-brief.mjs` renders
//       it into every affected view's block, and this assertion fails when the
//       committed answer and the built trees disagree. A view that starts
//       serving a session, or stops, moves its own brief row.
//
//       NOT RUN without both trees, and never passed: a check that cannot see
//       the hydrated build knows nothing, and `just capture ""` builds it.
//
//   H2. HYDRATION ADDS NO CLASS THE PAGE CANNOT DRAW. Every class literal the
//       BUILT bundle adds (`classList.add("…")` in `client/hydrate/hydrate.js`,
//       which is the shipped artefact rather than its source) must have at
//       least one rule in the stylesheet those pages load, or be listed in
//       `UNSTYLED_BY_DESIGN` with the reason it needs none — and an entry
//       that names the attribute its class would land on FAILS once any built
//       page carries that attribute. "Load" the way a
//       browser does: the page's inline `<style>` and the targets of its
//       `<link rel="stylesheet">`, read from the same built tree. NOT RUN only
//       when no built page carries either; a linked target the tree does not
//       hold FAILS, because that page reaches a visitor unstyled.
//
//       This is the assertion the campaign structurally could not make. A class
//       that only ever exists on the served build is invisible to every capture
//       and to every reviewer, so a control the bundle promises and the
//       stylesheet cannot draw survives every check in the pipeline. It is the
//       affordance-that-lies defect with a build boundary hiding it, and this
//       repository removes affordances for exactly that reason.
//
//       Runs against the bundle and the built stylesheet, so it needs a build
//       too — but only `just hydrate` plus `just export`, not a capture.

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, sep, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { VIEWS } from "./views.mjs";
import { buildEntityIndex } from "./lib/entities.mjs";
import { staleness, when } from "./lib/build-freshness.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolvePath(HERE, "..", "..");
const DIST = join(REPO_ROOT, "client", "dist");
const DIST_HYDRATED = join(REPO_ROOT, "client", "dist-hydrated");
const BUNDLE = join(REPO_ROOT, "client", "hydrate", "hydrate.js");
export const MAP_PATH = join(HERE, "hydration-divergence.json");

/** The `<script>` `layout.hydrationScriptTag()` emits. Matched on the URL
 *  rather than on the whole tag so an attribute-order change in the SSR
 *  codegen does not read as "the bundle stopped shipping". */
const BUNDLE_URL = "/assets/hydrate.js";

/** Classes the bundle adds that the stylesheet is right not to have a rule for.
 *
 *  It should be hard to add to. Every name here is a claim that a class the
 *  shipped bundle puts on a visitor's page needs no rule to draw it, and that
 *  claim is exactly the one this assertion exists to stop being made by
 *  accident. The other literals the bundle adds are NOT here because they do
 *  not need to be: `off` is `dcbtn`'s disabled state, and `seekable` and
 *  `scrubbing` are the scrubber's cursor states — `debugger_css.nim` draws all
 *  three. (Grep `classList.add("` under `client/hydrate/` for the real set,
 *  which is what the scan below recovers from the built bundle anyway.)
 *
 *  EACH ENTRY STATES WHERE ITS CLASS WOULD LAND, AND H2 CHECKS IT. A reason
 *  of the form "no page here has the element it goes on" goes stale silently
 *  the day a page grows that element, and the class is then undrawn on a real
 *  page while this list still excuses it. So an entry carries `appearsOn`, the
 *  attribute the bundle selects the element by, and `judgeH2` FAILS when any
 *  built page carries it (`unstyledByDesignBreaches`). An entry without
 *  `appearsOn` has no such guard and needs a reason that does not depend on
 *  the pages at all.
 *
 *  In particular this is not the place to silence `.copybtn`, `.copied` and
 *  `.copyfailed`. See QUEUED-DECISIONS Q23: they are undrawn because of a
 *  defect, not because they were meant to be. */
const UNSTYLED_BY_DESIGN = new Map([
  [
    "lm_tab_busy",
    {
      reason:
        "set only by CodeTracer's shared Call Trace view, `setCalltraceTabBusy` in " +
        "src/frontend/viewmodel/views/isonim_calltrace_view.nim (line 243 at the pin " +
        "a7cddd8b; the bundle reaches it through `codetracer_ui_components`, beside the " +
        "Embed SDK), on the tabs matching [data-ct-panel-content='Calltrace'], an " +
        "attribute CodeTracer's GoldenLayout `markPanelTab` (ui/layout.nim) stamps; no " +
        "BlockTracer page renders that attribute (client/src, client/hydrate, client/dist " +
        "and client/dist-hydrated name it only in the vendored golden_layout.styl comment and that selector), so the call matches " +
        "nothing; and the rule is dropped on purpose by " +
        "client/src/components/ct_components_css.nim:600 (`Dropped`, with " +
        "`@keyframes lm-tab-busy-pulse`: \"a static page has no panel that can become busy\")",
      appearsOn: { attr: "data-ct-panel-content", value: "Calltrace" },
    },
  ],
]);

// ── The trees ──────────────────────────────────────────────────────────────

function readTreeFile(root, route, expectHttpStatus = 200) {
  // `serveDist`'s resolution, minus the parts a route never uses: strip the
  // query and the fragment (a static tree serves one file per path, which is
  // §6.0a's whole problem), then try the path and then its index.html.
  //
  // A view that declares a 404 is resolved to `404.html`, exactly as the
  // capture server resolves it. `not-found` points at an address the tree does
  // not publish ON PURPOSE, and reporting that as "unresolved" would be this
  // check calling the corpus's one deliberate miss a fault.
  const clean = route.split(/[?#]/)[0].replace(/\/+$/, "");
  const candidates =
    expectHttpStatus === 404
      ? [join(root, "404.html")]
      : [join(root, clean, "index.html"), join(root, clean), join(root, clean + ".html")];
  for (const c of candidates) {
    try {
      if (statSync(c).isFile()) return { path: c, body: readFileSync(c, "utf8") };
    } catch {
      /* next */
    }
  }
  return null;
}

/** The stylesheet a built page loads, resolved the way the browser resolves
 *  it, taken from a BUILT page rather than from the Nim source: what matters is
 *  the bytes that reach the browser, and `styles.nim` + `debugger_css.nim` are
 *  concatenated by `layout.nim` at export time. Any built page carries the
 *  whole sheet.
 *
 *  INLINE OR LINKED, AND THE PAGE SAYS WHICH. This read only an inline
 *  `<style>`, and the pages stopped carrying one: a whole-site export calls
 *  `layout.useExternalCss`, so every page links the content-addressed
 *  `<link rel="stylesheet" href="/_a/<hash>.css">` instead. The regex then
 *  matched nothing, H2 printed NOT RUN, NOT RUN exits 0, and the one assertion
 *  that can see a class only the served build carries went silent while the CI
 *  step that runs it stayed green (codetracer-pm issue 2026-11-26, "H2 never
 *  runs since the stylesheet left the page"). So both delivery forms are read
 *  here, and their CSS is concatenated in document order, as the cascade sees
 *  it.
 *
 *  THREE ANSWERS, NOT TWO, because they mean different things:
 *    * `null` — no built page in the tree, or no page carrying any stylesheet.
 *      The question cannot be asked here: NOT RUN.
 *    * `missing` non-empty — the page LINKS a sheet this tree does not hold
 *      (absent, outside the tree, or on another origin). That is not "cannot
 *      ask": the page a visitor loads would be unstyled, or styled by bytes
 *      this check cannot read, so H2 FAILS and names the href.
 *    * otherwise `css` is the sheet, and `from` names every file it came from.
 *
 *  The page read is the tree's root `index.html` when it carries a sheet, then
 *  the first such page in a sorted walk, so the answer does not depend on
 *  directory-listing order. */
export function pageStylesheet(root) {
  const pages = [];
  const rootIndex = join(root, "index.html");
  if (isFile(rootIndex)) pages.push(rootIndex);
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name === "index.html" && p !== rootIndex) pages.push(p);
    }
  }
  for (const page of pages) {
    const sheet = stylesheetOfPage(root, page, readFileSync(page, "utf8"));
    if (sheet) return sheet;
  }
  return null;
}

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The stylesheet ONE page loads: its inline `<style>` blocks and the targets
 *  of its `<link rel="stylesheet">` elements, in document order. `null` when the
 *  page carries neither. Exported for the self-test. */
export function stylesheetOfPage(root, pagePath, html) {
  const parts = [];
  const from = [];
  const missing = [];
  // One pass over both element kinds keeps document order. Attributes are
  // matched by name, not position, so an attribute-order change in the SSR
  // codegen does not read as "the page stopped linking its sheet".
  const tagRe = /<style\b[^>]*>([\s\S]*?)<\/style\s*>|<link\b([^>]*)>/gi;
  for (const m of html.matchAll(tagRe)) {
    if (m[1] !== undefined) {
      parts.push(m[1]);
      from.push(pagePath);
      continue;
    }
    const attrs = m[2];
    const rel = attrValue(attrs, "rel");
    if (!rel || !rel.toLowerCase().split(/\s+/).includes("stylesheet")) continue;
    const href = attrValue(attrs, "href");
    if (href === null || href === "") {
      missing.push({ href: href ?? "", why: "the <link rel=stylesheet> has no href" });
      continue;
    }
    const target = resolveHrefInTree(root, pagePath, href);
    if (target.error) {
      missing.push({ href, why: target.error });
      continue;
    }
    if (!isFile(target.path)) {
      missing.push({ href, why: `no file at ${target.path}` });
      continue;
    }
    parts.push(readFileSync(target.path, "utf8"));
    from.push(target.path);
  }
  if (!parts.length && !missing.length) return null;
  return { css: parts.join("\n"), from, page: pagePath, missing };
}

function attrValue(attrs, name) {
  const m = attrs.match(
    new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, "i"),
  );
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3];
}

/** Where a static server rooted at `root` finds `href`, requested from
 *  `pagePath`. A root-relative href resolves against the tree root (the site
 *  is served from `/`), a relative one against the page's directory; the query
 *  and fragment are not part of the file. Anything on another origin, or that
 *  climbs out of the tree, is not a file this tree holds. */
function resolveHrefInTree(root, pagePath, href) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) {
    return { error: "it is on another origin, so this tree cannot show what it draws" };
  }
  let path = href.split(/[?#]/)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    return { error: "its path is not valid percent-encoding" };
  }
  const rootAbs = resolvePath(root);
  const target = path.startsWith("/")
    ? resolvePath(rootAbs, "." + path)
    : resolvePath(dirname(resolvePath(pagePath)), path);
  if (target !== rootAbs && !target.startsWith(rootAbs + sep)) {
    return { error: `it resolves to ${target}, outside the tree at ${rootAbs}` };
  }
  return { path: target };
}

/** Class literals the SHIPPED bundle adds to the document.
 *
 *  Read out of `hydrate.js` and not out of `hydrate.nim`, because the bundle is
 *  the artefact served and the question is what it does to a visitor's page.
 *  `nim js` emits `classList.add("copybtn")` verbatim for a literal; a computed
 *  argument (`classList.add(Temporary1)`, which is `bindCopy`'s
 *  succeeded/failed ternary) is reported separately, since a name this scan
 *  cannot see is a name the stylesheet cannot be checked against. */
export function classesAddedByBundle(js) {
  const literals = new Set();
  let computed = 0;
  for (const m of js.matchAll(/classList\.add\(\s*("([^"\\]*)"|'([^'\\]*)')\s*\)/g)) {
    literals.add(m[2] ?? m[3]);
  }
  for (const _ of js.matchAll(/classList\.add\(\s*(?!["'])/g)) computed++;
  return { literals: [...literals].sort(), computed };
}

/** Class literals a COMPUTED `classList.add` can reach, recovered from the Nim
 *  source's string literals in the same expression.
 *
 *  Deliberately narrow: it looks only for the one construct the bundle uses —
 *  `classList.add(if …: "a".cstring else: "b".cstring)` — because a scan that
 *  guessed would report classes the bundle cannot add and teach its reader to
 *  ignore it. Everything it cannot recover is COUNTED and reported, never
 *  silently dropped. */
export function classesAddedByTernary(nim) {
  const found = new Set();
  for (const m of nim.matchAll(
    /classList\.add\(\s*if[^)]*?"([^"]+)"\.cstring\s+else:\s*"([^"]+)"\.cstring\s*\)/g,
  )) {
    found.add(m[1]);
    found.add(m[2]);
  }
  return [...found].sort();
}

/** Does the built stylesheet have a RULE for this class — not merely the
 *  characters somewhere in a comment? `.copied` appears twice in the shipped
 *  sheet, both times as the English word inside a comment, and a substring
 *  search would have called that styled. */
export function stylesheetDrawsClass(css, cls) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return new RegExp(`\\.${cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(stripped);
}

// ── H1 ─────────────────────────────────────────────────────────────────────

function measureRoutes() {
  if (!existsSync(DIST)) return { ok: false, reason: `no plain build at ${DIST}` };
  if (!existsSync(DIST_HYDRATED)) {
    return {
      ok: false,
      reason:
        `no hydrated build at ${DIST_HYDRATED} — this check compares the two ` +
        `trees, so with one of them missing it knows nothing. \`just capture ""\` ` +
        `builds both`,
    };
  }
  // BOTH TREES, AND EXISTENCE IS NOT ENOUGH FOR EITHER.
  //
  // H1's whole claim is a COMPARISON OF TWO TREES, and until now the only
  // question it asked of either was whether it was there. Both are gitignored,
  // written in place, and never cleaned, so H1 could compare a plain tree from
  // one commit against a hydrated tree from another and report a divergence set
  // that is an artefact of the mismatch rather than a property of the product.
  //
  // The consequence is not confined to a console: `--write` puts this verdict
  // into `tools/capture/hydration-divergence.json`, which IS COMMITTED. A
  // wrong answer here becomes a checked-in fact.
  //
  // And note the remedy the message above names — "`just capture \"\"` builds
  // both" — is precisely the condition an existence test cannot detect: after
  // it has been run once, both directories exist forever.
  const notes = [];
  for (const [label, root] of [["plain", DIST], ["hydrated", DIST_HYDRATED]]) {
    const stale = staleness(root, REPO_ROOT);
    if (stale !== null && stale.why === "stale") {
      return {
        ok: false,
        reason:
          `the ${label} build at ${root} is not one this source could have produced — ` +
          `${stale.message}. Comparing it would describe the gap between two commits and ` +
          `report it as the gap between the two rendering paths. Rebuild both ` +
          `(\`just capture ""\`).`,
      };
    }
    if (stale !== null) {
      // The three not-stale not-fresh answers. Reported, not refused: they mean
      // the mtime question cannot be asked here, which is a different sentence
      // from "these trees disagree" and must not be printed as if it were.
      notes.push(
        `  ~ freshness of the ${label} tree could not be judged (${stale.why}): ${stale.message}`,
      );
    }
  }
  const index = buildEntityIndex(DIST);
  const rows = [];
  const unresolved = [];
  for (const v of VIEWS) {
    if (v.status !== "ready") continue;
    let route;
    try {
      route = typeof v.route === "function" ? v.route(index) : v.route;
    } catch (e) {
      unresolved.push({ id: v.id, reason: e.message });
      continue;
    }
    const served = readTreeFile(DIST_HYDRATED, route, v.expectHttpStatus ?? 200);
    if (!served) {
      unresolved.push({ id: v.id, reason: `no file in the hydrated tree for ${route}` });
      continue;
    }
    rows.push({
      id: v.id,
      route,
      capturedFrom: v.hydrated ? "hydrated" : "plain",
      shipsBundle: served.body.includes(BUNDLE_URL),
    });
  }
  rows.sort((a, b) => a.id.localeCompare(b.id));
  return { ok: true, rows, unresolved, notes };
}

/** The map, in the shape `render-brief.mjs` reads. */
export function buildMap(rows) {
  return {
    _comment:
      "Generated by tools/capture/check-hydration-divergence.mjs. Which ready " +
      "views photograph a route that carries the hydration bundle on the " +
      "DEPLOYED build (flake.nix packages.default), and are therefore captures " +
      "of a build no visitor is served. Regenerate with " +
      "`just capture-hydration-divergence-write`; `just capture-hydration-divergence` " +
      "fails when this file and the built trees disagree.",
    bundleUrl: BUNDLE_URL,
    views: Object.fromEntries(
      rows.map((r) => [r.id, { route: r.route, capturedFrom: r.capturedFrom, shipsBundle: r.shipsBundle }]),
    ),
  };
}

export function readMap() {
  if (!existsSync(MAP_PATH)) return null;
  return JSON.parse(readFileSync(MAP_PATH, "utf8"));
}

// The SENTENCES this measurement produces live in `lib/provenance.mjs`, with
// the hydrated arm's, because both renderers need both sets and a second copy
// of either is how they would drift. This module decides WHICH one applies.

// ── H2 ─────────────────────────────────────────────────────────────────────

/** Every `UNSTYLED_BY_DESIGN` entry whose `appearsOn` attribute a built page
 *  carries: the condition under which "this class needs no rule" stops being
 *  true. Every `*.html` file under each of `roots` is read, since one page
 *  growing the element is enough. The attribute is matched inside a tag, by
 *  name case-insensitively, with the value double-, single- or un-quoted, so a
 *  selector spelling the same pair (`[data-ct-panel-content='Calltrace']` in an
 *  inline script or style) is not a page carrying it.
 *
 *  Returns `{ pagesRead, breaches: [{ cls, attr, value, pages }] }`. Exported
 *  for the self-test. */
export function unstyledByDesignBreaches(roots, unstyledByDesign) {
  const guarded = [...unstyledByDesign].filter(([, e]) => e && e.appearsOn);
  const pages = [];
  if (guarded.length) {
    for (const root of roots) {
      const stack = [root];
      while (stack.length) {
        const dir = stack.pop();
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          const p = join(dir, e.name);
          if (e.isDirectory()) stack.push(p);
          else if (e.name.endsWith(".html")) pages.push(p);
        }
      }
    }
    pages.sort();
  }
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const breaches = [];
  const tests = guarded.map(([cls, { appearsOn: { attr, value } }]) => ({
    cls,
    attr,
    value,
    re: new RegExp(
      `<[a-z][^>]*?\\s${esc(attr)}\\s*=\\s*(?:"${esc(value)}"|'${esc(value)}'|${esc(value)}(?=[\\s/>]))`,
      "i",
    ),
    pages: [],
  }));
  for (const page of pages) {
    const html = readFileSync(page, "utf8");
    for (const t of tests) if (t.re.test(html)) t.pages.push(page);
  }
  for (const t of tests) {
    if (t.pages.length) breaches.push({ cls: t.cls, attr: t.attr, value: t.value, pages: t.pages });
  }
  return { pagesRead: pages.length, breaches };
}

/** H2's verdict over one built tree and one bundle, with no other inputs, so
 *  the self-test (`check-hydration-divergence-selftest.mjs`) can drive every
 *  arm over trees it writes itself.
 *
 *  `verdict` is `"pass"`, `"fail"` or `"not-run"`; `failure` is the sentence
 *  for a FAIL; `lines` are what the console prints otherwise. */
export function judgeH2({
  sheetRoot,
  bundleJs,
  hydrateNim,
  displayRoot = "",
  unstyledByDesign = UNSTYLED_BY_DESIGN,
  pageRoots = [sheetRoot],
}) {
  const show = (p) =>
    displayRoot && p.startsWith(displayRoot + sep) ? p.slice(displayRoot.length + 1) : p;
  const lines = [];
  const sheet = pageStylesheet(sheetRoot);
  if (!sheet) {
    lines.push(
      `~ H2  NOT RUN — no built page under ${show(sheetRoot)} carries a stylesheet ` +
        `(neither an inline <style> nor a <link rel="stylesheet">)`,
    );
    return { verdict: "not-run", lines, failure: null };
  }
  if (sheet.missing.length) {
    // A page that links a sheet the tree does not hold is a page a visitor
    // loads unstyled. That is a finding about the product, not a precondition
    // this checkout lacks, so it is a FAIL and never folded into NOT RUN.
    return {
      verdict: "fail",
      lines,
      failure:
        `H2: ${show(sheet.page)} links ${sheet.missing.length} stylesheet(s) the built ` +
        `tree does not hold: ` +
        sheet.missing.map((m) => `"${m.href}" (${m.why})`).join("; ") +
        `. A visitor would load that page without them, and H2 cannot say what they draw`,
    };
  }
  const { literals, computed } = classesAddedByBundle(bundleJs);
  const ternary = classesAddedByTernary(hydrateNim);
  const all = [...new Set([...literals, ...ternary])].sort();
  const undrawnAll = all.filter((c) => !stylesheetDrawsClass(sheet.css, c));
  const undrawn = undrawnAll.filter((c) => !unstyledByDesign.has(c));
  const excused = undrawnAll.filter((c) => unstyledByDesign.has(c));
  // The excuses are re-checked on every run: an entry whose element a built
  // page now carries is a class undrawn on that page, which is the failure
  // above wearing a reason.
  const guard = unstyledByDesignBreaches(pageRoots, unstyledByDesign);
  const failures = [];
  if (undrawn.length) {
    failures.push(
      `H2: the hydration bundle adds ${undrawn.length} class(es) the shipped ` +
        `stylesheet has no rule for: ${undrawn.map((c) => "." + c).join(", ")}. ` +
        `These exist only on the build a visitor loads, so no capture and no ` +
        `reviewer can see them. Draw them, or list them in UNSTYLED_BY_DESIGN ` +
        `with the reason they need no rule`,
    );
  }
  for (const b of guard.breaches) {
    failures.push(
      `H2: .${b.cls} is in UNSTYLED_BY_DESIGN because no page carries ` +
        `${b.attr}="${b.value}", but ${b.pages.length} built page(s) do: ` +
        `${b.pages.slice(0, 3).map(show).join(", ")}${b.pages.length > 3 ? ", …" : ""}. ` +
        `The bundle can now put .${b.cls} on a visitor's page with no rule to ` +
        `draw it. Draw it, or take the element off the page`,
    );
  }
  const failure = failures.length ? failures.join("; ") : null;
  if (!failure) {
    lines.push(
      `✓ H2  ${all.length} class(es) added by the bundle, ` +
        (excused.length ? `${all.length - excused.length} ` : `every one `) +
        `drawn by the stylesheet ${show(sheet.page)} loads ` +
        `(${sheet.from.map(show).join(", ")})` +
        (excused.length ? `, ${excused.length} unstyled by design` : ""),
    );
    for (const c of excused) {
      const e = unstyledByDesign.get(c);
      const reason = typeof e === "string" ? e : e?.reason;
      const guardNote = e?.appearsOn
        ? ` [guarded: no built page carries ${e.appearsOn.attr}="${e.appearsOn.value}", ` +
          `${guard.pagesRead} page(s) read under ${pageRoots.map(show).join(", ")}]`
        : " [unguarded]";
      lines.push(`  · .${c} unstyled by design: ${reason}${guardNote}`);
    }
  }
  // Always reported when there are any. A class name this scan cannot read
  // is a class the stylesheet cannot be checked against, so the number of
  // them is the honest measure of how much H2 does NOT cover — and a silent
  // zero-coverage scan that prints a tick is the failure this whole file is
  // about.
  if (computed) {
    lines.push(
      `  · ${computed} computed classList.add call(s) in the bundle; ` +
        `${ternary.length} name(s) recovered from the source's ternaries ` +
        `(${ternary.map((c) => "." + c).join(", ") || "none"})`,
    );
  }
  return { verdict: failure ? "fail" : "pass", lines, failure };
}

// ── Run ────────────────────────────────────────────────────────────────────

function main(argv) {
  const write = argv.includes("--write");
  const asJson = argv.includes("--json");
  const out = [];
  const failures = [];
  let notRun = 0;

  // H1
  const measured = measureRoutes();
  let h1 = null;
  if (!measured.ok) {
    notRun++;
    out.push(`~ H1  NOT RUN — ${measured.reason}`);
  } else {
    const diverging = measured.rows.filter((r) => r.capturedFrom === "plain" && r.shipsBundle);
    const same = measured.rows.filter((r) => r.capturedFrom === "plain" && !r.shipsBundle);
    const hydratedArm = measured.rows.filter((r) => r.capturedFrom === "hydrated");
    h1 = { diverging, same, hydratedArm };
    const fresh = buildMap(measured.rows);
    if (write) {
      writeFileSync(MAP_PATH, JSON.stringify(fresh, null, 2) + "\n");
      out.push(`  wrote ${MAP_PATH}`);
    }
    const committed = readMap();
    if (!committed) {
      failures.push(
        `H1: no committed map at ${MAP_PATH} — run ` +
          `\`just capture-hydration-divergence-write\`, and read the diff before committing it`,
      );
    } else if (JSON.stringify(committed.views) !== JSON.stringify(fresh.views)) {
      const ids = new Set([...Object.keys(committed.views), ...Object.keys(fresh.views)]);
      const changed = [...ids].filter(
        (id) =>
          JSON.stringify(committed.views[id] ?? null) !== JSON.stringify(fresh.views[id] ?? null),
      );
      failures.push(
        `H1: the committed divergence map disagrees with the built trees on ` +
          `${changed.length} view(s): ${changed.slice(0, 8).join(", ")}` +
          (changed.length > 8 ? ", …" : "") +
          ` — a view that started or stopped serving a session moves its own brief row`,
      );
    } else {
      out.push(
        `✓ H1  ${measured.rows.length} ready view(s) resolved: ` +
          `${diverging.length} captured from the plain build on a route that SHIPS the bundle, ` +
          `${same.length} whose bytes are the same on both builds, ` +
          `${hydratedArm.length} on the hydrated arm`,
      );
    }
    for (const n of measured.notes ?? []) out.push(n);
    for (const u of measured.unresolved) out.push(`  ! unresolved: ${u.id} — ${u.reason}`);
    if (diverging.length) {
      out.push(`  the ${diverging.length} views whose image is not the page a visitor loads:`);
      for (const r of diverging) out.push(`    ${r.id.padEnd(36)} ${r.route}`);
    }
  }

  // H2
  //
  // EXISTENCE IS NOT FRESHNESS HERE EITHER, AND THE FAILURE DIRECTION IS GREEN.
  // H2 reads class literals out of the BUILT bundle and asserts the stylesheet
  // draws them. A `hydrate.js` older than `hydrate.nim` yields a confident "no
  // undrawn classes" over a class set the current source no longer emits —
  // exactly the affordance-that-lies defect this assertion exists to catch,
  // wearing a pass. `build.sh` writes the bundle in place and nothing cleans
  // it, and the remedy the NOT RUN message names (`just hydrate`) is the
  // condition an `existsSync` cannot see once it has been run once.
  const bundleStale = existsSync(BUNDLE)
    ? staleness(dirname(BUNDLE), REPO_ROOT, { artefacts: [["hydrate.js"]] })
    : null;
  if (!existsSync(BUNDLE)) {
    notRun++;
    out.push(
      `~ H2  NOT RUN — no built bundle at ${BUNDLE} (\`cd client && just hydrate\`)`,
    );
  } else if (bundleStale !== null && bundleStale.why === "stale") {
    // NOT RUN, not FAIL. A stale bundle is a statement about this checkout's
    // build state, not about the product, and reddening the assertion would
    // file it against the page. `notRun` is already the verdict this file uses
    // for "the question could not be asked", and it is counted.
    notRun++;
    out.push(
      `~ H2  NOT RUN — ${BUNDLE} was built ${when(bundleStale.built.mtimeMs)}, but ` +
        `${bundleStale.source.path} changed ${when(bundleStale.source.mtimeMs)}. Reading it ` +
        `would assert over classes the current hydrate.nim no longer emits, and would PASS. ` +
        `\`cd client && just hydrate\``,
    );
  } else {
    // AND THE STYLESHEET IS CHOSEN BY FRESHNESS, NOT BY EXISTENCE. This read
    // `existsSync(DIST_HYDRATED) ? DIST_HYDRATED : DIST`, so a leftover
    // `dist-hydrated` silently outranked a freshly-exported `dist` — a
    // preference expressed as a presence test. The hydrated tree is still
    // preferred when it is usable, because it is the tree whose pages ship the
    // bundle; it is simply no longer preferred merely for being there.
    const hydratedUsable =
      existsSync(DIST_HYDRATED) && (staleness(DIST_HYDRATED, REPO_ROOT)?.why ?? null) !== "stale";
    const sheetRoot = hydratedUsable ? DIST_HYDRATED : DIST;
    if (existsSync(DIST_HYDRATED) && !hydratedUsable) {
      out.push(
        `  ~ H2 read the stylesheet from ${DIST} — ${DIST_HYDRATED} is present but stale`,
      );
    }
    if (bundleStale !== null) {
      out.push(`  ~ H2 could not judge the bundle's freshness (${bundleStale.why}): ${bundleStale.message}`);
    }
    const h2 = judgeH2({
      sheetRoot,
      // Every built tree present, not only the one the sheet came from: a
      // page in either that grows an excused class's element voids the excuse.
      pageRoots: [DIST, DIST_HYDRATED].filter((d) => existsSync(d)),
      bundleJs: readFileSync(BUNDLE, "utf8"),
      hydrateNim: readFileSync(join(REPO_ROOT, "client", "hydrate", "hydrate.nim"), "utf8"),
      displayRoot: REPO_ROOT,
    });
    if (h2.verdict === "not-run") notRun++;
    if (h2.failure) failures.push(h2.failure);
    out.push(...h2.lines);
  }

  if (asJson) {
    console.log(
      JSON.stringify(
        { ok: failures.length === 0, notRun, failures, h1: h1 && { diverging: h1.diverging } },
        null,
        2,
      ),
    );
  } else {
    for (const line of out) console.log(line);
    for (const f of failures) console.log(`✗ ${f}`);
    console.log("");
    if (failures.length) console.log(`HYDRATION DIVERGENCE: FAILED (${failures.length})`);
    else if (notRun) console.log(`HYDRATION DIVERGENCE: NO VERDICT (${notRun} assertion(s) not run)`);
    else console.log("HYDRATION DIVERGENCE: PASS");
  }
  return failures.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main(process.argv.slice(2)));
}
