// check-untrusted-text.mjs — decide, over a rendered site, whether a
// chain-controlled payload ever became MARKUP rather than TEXT.
//
// WHY THIS IS A TOKENISER AND NOT A GREP
// --------------------------------------
// `grep -F '<btprobe>'` over the current tree reports three files, and all
// three are FALSE. `isonim/ssr/escape.escapeAttr` escapes `"` and `&` and
// deliberately not `<`, which is correct: inside a double-quoted attribute
// value a `<` is an ordinary character and starts no tag. The three hits are a
// contract name inside `title="…"`, escaped exactly as the HTML spec requires.
//
// A grep therefore cannot tell an escape from a non-escape here, and a gate
// that cannot tell them apart is one that will be deleted the first time it
// cries wolf. So the file is tokenised — quoted attribute values consumed as
// values, <script>/<style> bodies consumed as raw text — and the question asked
// of the RESULT: did an element, an attribute, an event handler or a dangerous
// URL scheme appear that the payload put there?
//
// FOUR DETECTORS, AND ci/test/untrusted-text-test.sh DRIVES EACH ONE RED
// ---------------------------------------------------------------------
//   1. an element whose tag name carries the needle
//   2. an attribute whose NAME carries the needle
//   3. any `on*` event-handler attribute (this site emits none)
//   4. `javascript:`/`vbscript:`/`data:` in href/src/action/poster
//   + a raw-text breakout: the needle closing a <script> or <style> early.
//   + an INLINE JSON ISLAND (`<script type="application/json">`) that is not
//     one whole JSON value — it was closed early by a `</script` inside it — or
//     that contains `<!--`, or a raw U+2028 or U+2029. Checked on EVERY page,
//     carrier or not: an island's structure does not depend on where the
//     payload landed. (The tokeniser ends an island at the first `</script`, in
//     any letter case, as the HTML tokenizer does, so an island that held one
//     shows up as "not one JSON value".)
//
// POSITIVE CONTROL, BUILT IN
// --------------------------
// `--min-carriers N` fails the run when fewer than N pages carry the payload at
// all. Without it a gate that stopped rendering the hostile chain — a fixture
// that failed to ingest, an exporter that skipped it — would report a clean
// PASS over 0 measured pages, which is the shape of a check that passes by not
// running.
//
// `--manifest FILE` names the manifest tools/ci/hostile-chain-corpus.mjs wrote
// for the corpus this site was exported from. It adds two floors, and a
// manifest that is missing, unreadable or of another format fails the run
// (exit 3) rather than falling back to anything weaker:
//
//   ENTRY-PAGE ISLAND FLOOR. When the manifest's `entryPageIslandReachingPoisoned`
//   is true, at least one entry page's `#bt-data` island must carry the payload. Only a
//   transaction, block or address page counts (`<chain>/{tx,block,address}/<id>/index.html`):
//   a debug page carries its transaction page's island, and the home page lists chains.
//   REACHED reports how many of those islands carry it.
//
//   ISLAND FLOOR. Chosen by the manifest's `islandReachingPoisoned`, which the
//   generator derives from what it actually poisoned. When true, at least one
//   island must carry the payload. When false — no field that reaches an island
//   was poisoned — at least one island must exist, and the island detectors
//   above (one JSON value, no `<!--`, no raw U+2028/U+2029) hold
//   for every one of them.
//
//   NON-VACUITY FLOOR. Over the surfaces the poisoned fields do reach, the
//   payload must be found ESCAPED at least once and RAW never:
//     * a page (.html): ESCAPED is an occurrence of the needle with a markup
//       character before or after it entity-escaped — `&lt;NEEDLE&gt;` (text)
//       or `&quot; NEEDLE=1` (an attribute value, where `<` may stay); RAW is a
//       payload that became markup — an element or attribute named by the
//       needle, or the needle opening a tag inside a raw-text element.
//     * published JSON (.json): ESCAPED is a string (key or value) that, once
//       parsed, contains the manifest's payload intact; RAW is a file carrying
//       the needle that does not parse, or a needle occurrence outside every
//       string of a file that does.
//   Both counts are printed per surface, and each failure names itself.
//
// Usage:
//   node tools/ci/check-untrusted-text.mjs <distDir> [--needle btprobe]
//                                          [--min-carriers N]
//                                          [--manifest FILE] [--quiet]
// Exit: 0 clean · 1 findings (reported before any floor) · 3 nothing measured
//       or a floor not met · 2 bad usage
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const root = args.find((a) => !a.startsWith("--"));
const flag = (n, d) => {
  const i = args.indexOf("--" + n);
  return i < 0 ? d : args[i + 1];
};
const NEEDLE = flag("needle", "btprobe");
const MIN_CARRIERS = Number(flag("min-carriers", "0"));
const MANIFEST_PATH = flag("manifest", null);
const QUIET = args.includes("--quiet");
if (!root || !fs.existsSync(root)) {
  console.error("usage: check-untrusted-text.mjs <distDir> [--needle s] [--min-carriers n]");
  process.exit(2);
}

// The corpus manifest, when one is named. Anything but a well-formed one is a
// failure: the floors it selects must never silently become the weaker ones.
let MANIFEST = null;
if (MANIFEST_PATH !== null) {
  let m = null;
  try { m = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8")); } catch { m = null; }
  if (!m || m.format !== "blocktracer/hostile-corpus-manifest@2" ||
      typeof m.islandReachingPoisoned !== "boolean" ||
      typeof m.entryPageIslandReachingPoisoned !== "boolean" ||
      typeof m.payloads?.payload !== "string" || m.payloads.payload.length === 0) {
    console.error(`check-untrusted-text: NOTHING MEASURED — the corpus manifest ` +
                  `${MANIFEST_PATH} is missing, unreadable or not a ` +
                  `blocktracer/hostile-corpus-manifest@2, so no floor can be chosen.`);
    process.exit(3);
  }
  MANIFEST = m;
}
const LINE_SEPARATORS = [String.fromCodePoint(0x2028), String.fromCodePoint(0x2029)];

const URL_ATTRS = ["href", "src", "action", "formaction", "xlink:href", "poster"];
const RAW_TEXT = new Set(["script", "style"]);

function* walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

function tokenise(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt < 0) break;
    if (!/[A-Za-z/!?]/.test(s[lt + 1] ?? "")) { i = lt + 1; continue; }
    if (s.startsWith("<!--", lt)) {
      const end = s.indexOf("-->", lt);
      i = end < 0 ? s.length : end + 3;
      continue;
    }
    // Scan to the tag's `>`, honouring quoted attribute values so a `<` or `>`
    // INSIDE one does not end it. This is the whole reason for the tokeniser.
    let j = lt + 1, q = null;
    while (j < s.length) {
      const c = s[j];
      if (q) { if (c === q) q = null; }
      else if (c === '"' || c === "'") q = c;
      else if (c === ">") break;
      j++;
    }
    const body = s.slice(lt + 1, j);
    const nm = /^\/?\s*([A-Za-z0-9:_-]*)/.exec(body);
    const name = (nm?.[1] ?? "").toLowerCase();

    // Attributes are parsed by walking left to right and CONSUMING each value.
    // A regex sweep over the tag body matches words inside quoted values —
    // `content="Block 69357 on hostile …"` yielded a bare `on` attribute, i.e.
    // a fabricated event handler on 41 pages. That was this checker being wrong
    // about a tree that was right, and it is why the parse is a state machine.
    const attrs = [];
    let k = nm[0].length;
    while (k < body.length) {
      while (k < body.length && /[\s/]/.test(body[k])) k++;
      if (k >= body.length) break;
      const ns = k;
      while (k < body.length && /[A-Za-z0-9:_.@\-]/.test(body[k])) k++;
      if (k === ns) { k++; continue; }
      const an = body.slice(ns, k).toLowerCase();
      let ws = k;
      while (ws < body.length && /\s/.test(body[ws])) ws++;
      if (body[ws] !== "=") { attrs.push([an, null]); continue; }
      k = ws + 1;
      while (k < body.length && /\s/.test(body[k])) k++;
      let av = "";
      if (body[k] === '"' || body[k] === "'") {
        const qc = body[k];
        const e = body.indexOf(qc, k + 1);
        av = body.slice(k + 1, e < 0 ? body.length : e);
        k = e < 0 ? body.length : e + 1;
      } else {
        const vs = k;
        while (k < body.length && !/\s/.test(body[k])) k++;
        av = body.slice(vs, k);
      }
      attrs.push([an, av]);
    }
    out.push({ kind: "tag", name, attrs, raw: s.slice(lt, j + 1) });

    if (RAW_TEXT.has(name) && !body.startsWith("/")) {
      const close = s.toLowerCase().indexOf("</" + name, j);
      const e = close < 0 ? s.length : close;
      out.push({ kind: "rawtext", owner: name, attrs, text: s.slice(j + 1, e) });
      i = e;
      continue;
    }
    i = j + 1;
  }
  return out;
}

const findings = [];
let files = 0, carriers = 0, islands = 0, islandCarriers = 0, entryIslands = 0, entryIslandCarriers = 0;
// The entry pages the floor counts: a transaction, block or address page, never its debug
// page or the home page.
const ENTRY_PAGE = /^[^/]+\/(tx|block|address)\/[^/]+\/index\.html$/;
let firstTxCarrier = null;
let escapedHtml = 0, rawHtml = 0, escapedJson = 0, rawJson = 0, jsonFiles = 0;
let reachedHtml = 0, reachedJson = 0;
const ESCAPED_HTML_FORMS = ["&lt;" + NEEDLE + "&gt;", "&quot; " + NEEDLE + "=1"];
const countOf = (s, sub) => s.split(sub).length - 1;

// EVERY PAGE IS READABLE: chain text cannot be mistaken for page data. The reader's
// rule (contract/entrypage.extractInlineData): a page with the island holds it once,
// in the writer's form, closed by </script> right after its JSON, and no "bt-data"
// token outside it; a page without one holds no such token at all. The token is
// searched case-folded, with numeric character references decoded. Its neutralised
// form (the hyphen written as &hyphen;) is counted, for the token floor below.
const ISLAND_OPEN = '<script type="application/json" id="bt-data">';
const ISLAND_CLOSE = "</script>";
const tokenText = (x) => x.replace(/&#(?:[xX]([0-9a-fA-F]+)|([0-9]+));?/g, (_, h, d) => {
  const cp = h !== undefined ? parseInt(h, 16) : parseInt(d, 10);
  return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : "\ufffd";
}).toLowerCase();
const hasToken = (x) => tokenText(x).includes("bt-data");
function pageUnreadable(s) {
  const opens = countOf(s, ISLAND_OPEN);
  if (opens === 0) return hasToken(s) ? "the page carries the \"bt-data\" token" : null;
  if (opens > 1) return `${opens} islands`;
  const a = s.indexOf(ISLAND_OPEN), c = a + ISLAND_OPEN.length, e = s.indexOf("<", c);
  if (e < 0 || !s.startsWith(ISLAND_CLOSE, e)) return "the island is not closed by </script> after its JSON";
  if (hasToken(s.slice(0, a)) || hasToken(s.slice(e + ISLAND_CLOSE.length)))
    return "a second \"bt-data\" token outside the one island";
  return null;
}
let tokenNeutralised = 0, tokenTxPage = null, tokenDebugPage = null;

for (const f of walk(root)) {
  if (!f.endsWith(".html")) continue;
  files++;
  const s = fs.readFileSync(f, "utf8");
  const unreadable = pageUnreadable(s);
  if (unreadable) findings.push([path.relative(root, f), "PAGE UNREADABLE: " + unreadable, s.slice(0, 140)]);
  const neutral = countOf(s.toLowerCase(), "bt&hyphen;data");
  tokenNeutralised += neutral;
  if (neutral > 0) {
    const r = path.relative(root, f).split(path.sep).join("/");
    if (tokenTxPage === null && /^[^/]+\/tx\/[^/]+\/index\.html$/.test(r)) tokenTxPage = r;
    if (tokenDebugPage === null && /^[^/]+\/tx\/[^/]+\/debug\/index\.html$/.test(r)) tokenDebugPage = r;
  }
  const carries = s.includes(NEEDLE);
  if (!carries && !/application\/(ld\+)?json/i.test(s)) continue;
  if (carries) carriers++;
  if (carries) {
    reachedHtml += countOf(s, NEEDLE);
    for (const form of ESCAPED_HTML_FORMS) escapedHtml += countOf(s, form);
  }
  const rel = path.relative(root, f);
  for (const t of tokenise(s)) {
    if (t.kind === "rawtext" && t.owner === "script") {
      const type = (t.attrs.find(([k]) => k === "type") ?? [])[1] ?? "";
      if (/^application\/(ld\+)?json$/i.test(type.trim())) {
        islands++;
        if (t.text.includes(NEEDLE)) islandCarriers++;
        // An entry page's `#bt-data` island, counted apart: it carries the entity's
        // published /d objects, so a poisoned field that reaches them reaches it.
        const entry = ENTRY_PAGE.exec(rel.split(path.sep).join("/"));
        if (entry && ((t.attrs.find(([k]) => k === "id") ?? [])[1] ?? "") === "bt-data") {
          entryIslands++;
          if (t.text.includes(NEEDLE)) {
            entryIslandCarriers++;
            if (entry[1] === "tx" && firstTxCarrier === null) firstTxCarrier = rel.split(path.sep).join("/");
          }
        }
        if (/<!--/.test(t.text))
          findings.push([rel, "INLINE JSON ISLAND CONTAINS <!--",
                         t.text.slice(Math.max(0, t.text.indexOf("<!--") - 60), t.text.indexOf("<!--") + 80)]);
        for (const sep of LINE_SEPARATORS)
          if (t.text.includes(sep))
            findings.push([rel, "INLINE JSON ISLAND CONTAINS A RAW U+" +
                           sep.codePointAt(0).toString(16).toUpperCase(), t.text.slice(0, 140)]);
        // A `</script` inside island text ends the script element (the tokeniser
        // ends the body there), so what remains is caught as not one JSON value.
        let whole = true;
        try { JSON.parse(t.text); } catch { whole = false; }
        if (!whole)
          findings.push([rel, "INLINE JSON ISLAND IS NOT ONE JSON VALUE (closed early by </script?)",
                         t.text.slice(-140)]);
      }
    }
    if (!carries) continue;
    if (t.kind === "tag") {
      if (t.name.includes(NEEDLE)) {
        rawHtml++;
        findings.push([rel, "INJECTED ELEMENT <" + t.name + ">", t.raw.slice(0, 140)]);
      }
      for (const [k, v] of t.attrs) {
        if (k.includes(NEEDLE)) {
          rawHtml++;
          findings.push([rel, "INJECTED ATTRIBUTE " + k + " on <" + t.name + ">", t.raw.slice(0, 140)]);
        }
        if (k.startsWith("on"))
          findings.push([rel, "EVENT HANDLER " + k + " on <" + t.name + ">", t.raw.slice(0, 140)]);
        if (v && URL_ATTRS.includes(k) && /^\s*(javascript|vbscript|data):/i.test(v))
          findings.push([rel, "DANGEROUS URL SCHEME in " + k, v.slice(0, 140)]);
      }
    } else if (t.kind === "rawtext" && t.text.includes(NEEDLE)) {
      if (/<\/\s*(script|style)/i.test(t.text) || t.text.includes("<" + NEEDLE)) {
        const at = t.text.indexOf(NEEDLE);
        rawHtml++;
        findings.push([rel, "PAYLOAD BREAKS OUT OF <" + t.owner + ">",
                       t.text.slice(Math.max(0, at - 60), at + 80)]);
      }
    }
  }
}

// Published JSON, for the non-vacuity floor: only when a manifest names the
// payload to look for.
if (MANIFEST) {
  const strings = (v, out) => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v)) { out.push(k); strings(x, out); }
    return out;
  };
  for (const f of walk(root)) {
    if (!f.endsWith(".json")) continue;
    const s = fs.readFileSync(f, "utf8");
    if (!s.includes(NEEDLE)) continue;
    jsonFiles++;
    reachedJson += countOf(s, NEEDLE);
    const rel = path.relative(root, f);
    let doc;
    try { doc = JSON.parse(s); } catch {
      rawJson++;
      findings.push([rel, "PUBLISHED JSON CARRYING THE PAYLOAD DOES NOT PARSE", s.slice(0, 140)]);
      continue;
    }
    const all = strings(doc, []);
    escapedJson += all.filter((x) => x.includes(MANIFEST.payloads.payload)).length;
    const inStrings = all.reduce((n, x) => n + countOf(x, NEEDLE), 0);
    const inBytes = countOf(s, NEEDLE);
    if (inBytes > inStrings) {
      rawJson += inBytes - inStrings;
      findings.push([rel, "PAYLOAD OUTSIDE EVERY JSON STRING", s.slice(0, 140)]);
    }
  }
}

if (!QUIET)
  console.log(`check-untrusted-text: ${files} page(s) scanned, ${carriers} carrying '${NEEDLE}'; ` +
              `${islands} JSON island(s), ${islandCarriers} carrying it`);
if (MANIFEST)
  console.log(`check-untrusted-text: payload ESCAPED ${escapedHtml} time(s) in pages and ` +
              `${escapedJson} in ${jsonFiles} published JSON file(s); RAW ${rawHtml} in pages ` +
              `and ${rawJson} in published JSON; island floor: ` +
              (MANIFEST.islandReachingPoisoned ? "an island must carry the payload"
                                               : "no island-reaching field was poisoned, so an island must exist"));

// REACHED: the poisoned values that actually appear in the exported output and
// that this run examined — every occurrence of the needle, escaped, raw or
// neither, in pages and in published JSON. It
// is printed as its own line, and with a manifest a count of zero fails BY NAME
// before any other floor: a site the export never produced, or one the corpus
// never reached, must read as "nothing reached", not as a quieter failure.
const reached = reachedHtml + reachedJson;
if (MANIFEST) {
  console.log(`REACHED: ${reached} poisoned value(s) reached the export and were checked ` +
              `(pages: ${reachedHtml} occurrence(s), ${escapedHtml} escaped, ${rawHtml} raw; ` +
              `published JSON: ${reachedJson} occurrence(s), ${escapedJson} escaped, ` +
              `${rawJson} raw; entry-page islands (#bt-data): ${entryIslandCarriers} of ` +
              `${entryIslands} carry the payload, first tx page ${firstTxCarrier ?? "none"}; ` +
              `island-id token: ${tokenNeutralised} neutralised on pages, first tx page ` +
              `${tokenTxPage ?? "none"}, first debug page ${tokenDebugPage ?? "none"})`);
  if (reached === 0) {
    console.error(`check-untrusted-text: NOTHING REACHED — REACHED: 0 poisoned value(s) ` +
                  `appear in ${root}; the export did not run over the hostile corpus, or ` +
                  `the corpus reached none of its output.`);
    process.exit(3);
  }
}

// FINDINGS BEFORE ANY FLOOR. A payload that became markup is a finding and
// exits 1, whatever else was or was not measured; a floor (exit 3) must never
// hide one as "nothing measured". REACHED stays ahead of this: with nothing
// reached there is nothing a finding could be about.
for (const [f, why, ctx] of findings.slice(0, 40))
  console.error(`  !! ${why}\n     ${f}\n     ${JSON.stringify(ctx)}`);

if (findings.length > 0) {
  console.error(`check-untrusted-text: FAIL — ${findings.length} markup-level escape(s)`);
  process.exit(1);
}

if (carriers < MIN_CARRIERS) {
  console.error(
    `check-untrusted-text: NOTHING MEASURED — ${carriers} page(s) carry the payload, ` +
    `expected at least ${MIN_CARRIERS}. The hostile corpus did not reach the render.`);
  process.exit(3);
}

// THE ISLAND FLOOR (see the header). The manifest chooses it.
const islandFloorMet = MANIFEST === null ||
  (MANIFEST.islandReachingPoisoned ? islandCarriers >= 1 : islands >= 1);
if (MANIFEST && !islandFloorMet) {
  console.error(
    `check-untrusted-text: NOTHING MEASURED (island floor) — ` +
    (MANIFEST.islandReachingPoisoned
      ? `the corpus poisoned an island-reaching field and ${islandCarriers} of ${islands} ` +
        `JSON island(s) carry the payload; at least one must.`
      : `${islands} JSON island(s) were found; at least one must exist for the island ` +
        `checks to have measured anything.`));
  process.exit(3);
}

// THE ENTRY-PAGE ISLAND FLOOR. When the corpus poisoned a field that reaches the
// entry pages' `#bt-data` islands (the manifest's `entryPageIslandReachingPoisoned`),
// at least one such island must carry the payload; another island carrying it does
// not count.
if (MANIFEST && MANIFEST.entryPageIslandReachingPoisoned && entryIslandCarriers < 1) {
  console.error(
    `check-untrusted-text: NOTHING MEASURED (entry-page island floor) — the corpus ` +
    `poisoned a field that reaches the entry pages' #bt-data islands and ` +
    `${entryIslandCarriers} of ${entryIslands} #bt-data island(s) carry the payload; ` +
    `at least one must.`);
  process.exit(3);
}

// THE TOKEN FLOOR. When the corpus put the island's id into the fields it poisoned
// (the manifest's `payloads.token`), its neutralised form must appear on a page: the
// rewrite ran over chain text, and every page above was readable with it.
if (MANIFEST && typeof MANIFEST.payloads?.token === "string" && tokenNeutralised < 1) {
  console.error(`check-untrusted-text: NOTHING MEASURED (token floor) — the corpus carries ` +
                `the island's id and no page shows its neutralised form.`);
  process.exit(3);
}

// THE NON-VACUITY FLOOR (see the header): the payload found escaped somewhere.
// RAW occurrences are findings, already reported above with exit 1. This floor
// catches a payload that reached the output (REACHED > 0) in a form that is
// neither escaped nor raw markup — present, but never shown to be escaped.
const escapedTotal = escapedHtml + escapedJson;
if (MANIFEST && escapedTotal === 0) {
  console.error(
    `check-untrusted-text: NOTHING MEASURED (non-vacuity floor) — the payload was found ` +
    `escaped 0 times in pages and in published JSON; at least once is required.`);
  process.exit(3);
}

if (!QUIET)
  console.log(`check-untrusted-text: PASS — payload on ${carriers} page(s), never as markup`);
process.exit(0);
