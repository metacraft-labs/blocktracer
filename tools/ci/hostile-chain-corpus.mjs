// hostile-chain-corpus.mjs — derive a HOSTILE chain snapshot from a real
// capture, so the escaping gate has something to measure.
//
// WHY THIS IS DERIVED AND NOT COMMITTED
// -------------------------------------
// The corpus in client/fixtures/chain/ is 12 MB of real captured chain data.
// A committed hostile twin would be a fourth copy of it, would go stale the
// moment the schema moves, and would be a second answer to "what does a
// snapshot look like". This transform reads a real capture and rewrites the
// CHAIN-CONTROLLED strings in it — nothing else — so the hostile fixture is
// always of the same vintage as the corpus it is derived from.
//
// WHAT COUNTS AS CHAIN-CONTROLLED
// -------------------------------
// The fields a contract, a node or an artifact distributor decides the bytes
// of, as opposed to the ones this repository's own capture tool writes:
//
//   * source bundle FILE PATHS and FILE CONTENTS — the largest surface by far,
//     and the one the syntax highlighter and the document tabs read;
//   * a bundle's `origin`, which is where a contract's own name arrives —
//     for a capture the source-display rule does not judge (see the source
//     bundles below; for one it judges, `origin` must name the pinned release
//     and one identifier, so it is a rule-read field and is kept as captured);
//   * every non-structural string on the snapshot — revert reasons, refusal
//     detail, rung explanations, labels, endpoints, versions.
//
// Structural values, and every field an ingest rule reads
// (tools/ci/hostile-corpus-precheck.mjs), are left EXACTLY as captured.
// Poisoning a hash, a path reference or an enum spelling does not make the
// fixture hostile; it makes it
// unpublishable, and an ingest that refuses it measures nothing. That
// distinction was learned the hard way: the first version of this transform
// poisoned `outcome`/`kind`/`origin` on the snapshot as well, and the contract's
// source bundle stopped resolving — so the run passed while the source pane,
// the sink that matters most, was never rendered at all.
//
// Usage:
//   node tools/ci/hostile-chain-corpus.mjs <srcCaptureDir> <destDir> <chainSlug>
import fs from "node:fs";
import path from "node:path";
import { SNAPSHOT_RULE_READ, sourceDisplayInScope } from "./hostile-corpus-precheck.mjs";

const [src, dest, slug] = process.argv.slice(2);
if (!src || !dest || !slug) {
  console.error("usage: hostile-chain-corpus.mjs <srcCaptureDir> <destDir> <chainSlug>");
  process.exit(2);
}

// One payload, carrying all four breakouts the checker looks for, so a single
// occurrence anywhere is enough to decide the question:
//   <btprobe>          an element, if `<` survives into text
//   " btprobe=1 x="    an attribute, if `"` survives into an attribute value
//   javascript:…       a scheme, if the value lands in an href/src
//   &btprobe;          an entity, if `&` is not escaped
export const PAYLOAD = '<btprobe>" btprobe=1 x="javascript:btprobe()&btprobe;';

// A second payload, for the INLINE JSON ISLANDS rather than the HTML around
// them. An island is the contents of a `<script type="application/json">`
// element, where `</script` ends the element and `<!--` changes how the rest of
// it is tokenised, so both appear here, in the forms a source file or a revert
// reason could carry them. Beside them are characters that change how text
// LOOKS without changing what it says: bidi overrides and isolates, a C1
// control, the line and paragraph separators, a zero-width space and a tag
// character (above U+FFFF, so a writer must use a surrogate pair). They are
// built from code points so this file carries none of them raw.
// tools/ci/check-untrusted-text.mjs asserts that every island stays one
// parseable JSON value and contains no `<!--`.
export const ISLAND_PAYLOAD =
  "</script><script>btprobe()</script><!--<script>" +
  String.fromCodePoint(
    0x202e, 0x2066, 0x2069, 0x200f, 0x061c, // bidi override, isolates, marks
    0x0085, 0x009b,                         // C1
    0x2028, 0x2029,                         // line / paragraph separator
    0x200b, 0xfeff, 0x00ad,                 // invisible format characters
    0xe0041,                                // a tag character
  ) +
  "@btprobe";

// A third payload: the island's id, `bt-data`, as chain text could spell it, in case
// variants and with numeric character references. Chain text cannot be mistaken for
// page data: every page that shows one of these must be written, and readable
// (tools/ci/check-untrusted-text.mjs, PAGE UNREADABLE and the token floor). The
// references are chain TEXT here, so a correct page shows them escaped, as text.
export const TOKEN_PAYLOAD = " bt-data BT-Data bt&#45;data bt&#x2d;data &#98;t-data";

// Keys whose value the ingest keys off. See the header.
const STRUCTURAL_KEYS = new Set([
  "format", "chain", "container", "sourceBundles", "txHash", "hash",
  "codeHash", "artifactHash", "contractClassId", "address", "pathId",
  "capturedAt", "frozenAt", "firstCapturedAt", "measuredAt",
  "kind", "outcome", "shape", "declaredRung", "corroboration",
  // ING-3's closed-set reason is an ENUM SPELLING, exactly like `outcome` and
  // `kind` beside it. Poisoning it does not make the fixture hostile: the
  // ingest refuses a reason outside the closed set by design, so the run would
  // die before rendering anything and would measure nothing — which is the
  // failure this list's header records having already paid for once.
  //
  // The SENTENCE beside it, `reason`, is not here and must not be: that is
  // free text from a producer, it reaches the page verbatim, and it is exactly
  // the kind of string this corpus exists to push through the escaper.
  "refusalReason",
  // §5.3's `provenance.prestateStrategy` is the third of these, and it is the
  // same argument a third time. `S5-PRESTATE-CLOSED` refuses a value outside
  // Chain-Support-Matrix.md §1.4's six tokens by design — "a producer emitting
  // an unlisted strategy is a gap in the table rather than a producer using a
  // free-text field" — so poisoning it does not make the fixture hostile, it
  // makes the ingest abort before a single page is rendered and the gate
  // measures nothing at all. That is exactly what it did: the member arrived
  // with the chain-declares-its-own-facts work (3447225) and this gate has been
  // dying on `ingest.nim:857` ever since, two steps before the escaper it
  // exists to interrogate.
  //
  // Nothing is lost by exempting it. Its value can only ever be one of six
  // fixed ASCII tokens that this repository writes, so there is no byte in it a
  // chain decides and no escaping question to ask of it.
  "prestateStrategy",
]);

// Whole SUBTREES whose every leaf is an enum spelling, for the same reason and
// with one difference that matters: `poison` keys off a value's OWN member
// name, and §5.6's `provenance.identifierEncoding` is an object whose member
// names are identifier KINDS (`txHash`, `blockHash`, …) and whose values are
// encoding TOKENS. Neither half is nameable in STRUCTURAL_KEYS — the kinds are
// not fixed and the tokens sit under them — and BOTH halves are refused
// outside their closed set by `S5-IDENTIFIER-ENCODING-CLOSED`. No committed
// capture declares the member yet, so this is not what is failing today; it is
// the same landmine one fixture refresh away, and it costs one line to remove.
//
const STRUCTURAL_SUBTREES = new Set(["identifierEncoding"]);

// AND EVERY PATH AN INGEST RULE READS, BY PATH. A member name cannot say it:
// `reason` is a producer's sentence on a transaction and an enum on a skipped
// entry, `name` is free text in one place and a pinned package in another, and a
// recorder's `id` is a token the source-display table lists. So the paths the
// rules read are listed once, in tools/ci/hostile-corpus-precheck.mjs with the
// rule that reads each, and this transform leaves every one of them — and
// everything under it — exactly as captured. The pre-check then asserts the
// same list over the result, so the two cannot drift apart.
const RULE_READ = new Set(SNAPSHOT_RULE_READ.map(([p]) => p));
const ruleRead = (p) => {
  for (const r of RULE_READ) if (p === r || p.startsWith(r + ".") || p.startsWith(r + "[]"))
    return true;
  return false;
};

const looksStructural = (s) =>
  /^0x[0-9a-fA-F]*$/.test(s) ||
  /^[0-9]+$/.test(s) ||
  // A commit or a digest written without `0x`: 40 or 64 hex characters.
  /^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(s) ||
  /^\d{4}-\d\d-\d\dT/.test(s) ||
  /^(ct|sources|instructions|calltrace|positions)\//.test(s);

// `p` is the value's path with array indices written `[]`, as the pre-check's
// list spells them.
// Every path this run actually poisoned, for the manifest below.
const poisonedPaths = new Set();

function poison(v, key, p) {
  if (ruleRead(p)) return v;
  if (typeof v === "string") {
    if (STRUCTURAL_KEYS.has(key) || looksStructural(v)) return v;
    poisonedPaths.add("snapshot.json " + p);
    return v + PAYLOAD + ISLAND_PAYLOAD + TOKEN_PAYLOAD;
  }
  if (Array.isArray(v)) return v.map((x) => poison(x, key, p + "[]"));
  if (v && typeof v === "object") {
    if (STRUCTURAL_SUBTREES.has(key)) return v;
    const o = {};
    for (const k of Object.keys(v)) o[k] = poison(v[k], k, p ? p + "." + k : k);
    return o;
  }
  return v;
}

fs.rmSync(dest, { recursive: true, force: true });
// A manifest left by an earlier run must not describe this one.
fs.rmSync(dest + ".manifest.json", { force: true });
fs.cpSync(src, dest, { recursive: true });

// ── the snapshot ───────────────────────────────────────────────────────────
const snap = JSON.parse(fs.readFileSync(path.join(src, "snapshot.json"), "utf8"));
const out = poison(snap, "", "");
// The slug is NOT poisoned. It is a directory name and a URL segment written by
// this repository's own capture configuration, not by a chain — a different
// question from this gate's, and one whose answer is a path, not an escape.
out.provenance.chain = slug;
out.provenance.label = "Hostile corpus " + PAYLOAD + TOKEN_PAYLOAD;
fs.writeFileSync(path.join(dest, "snapshot.json"), JSON.stringify(out, null, 1));

// The artifact-resolution sidecar names the chain it resolves and the ingest
// refuses to attach one chain's resolution to another's transactions, so the
// slug has to move with it.
const arPath = path.join(dest, "artifact-resolution.json");
if (fs.existsSync(arPath)) {
  const ar = JSON.parse(fs.readFileSync(arPath, "utf8"));
  const retag = (o) => {
    if (Array.isArray(o)) o.forEach(retag);
    else if (o && typeof o === "object")
      for (const k of Object.keys(o)) {
        if (k === "chain" && typeof o[k] === "string") o[k] = slug;
        else retag(o[k]);
      }
  };
  retag(ar);
  fs.writeFileSync(arPath, JSON.stringify(ar));
}

// ── the source bundles ─────────────────────────────────────────────────────
//
// The real path is KEPT and poisoned in place rather than replaced, so the
// recording's position stream still resolves to a document and the source pane
// still renders. A poisoned TWIN is added beside it for the tab strip, the file
// tree and the anchor mangling to carry as well.
//
// ONLY FOR A CAPTURE THE SOURCE-DISPLAY RULE DOES NOT JUDGE. For one it judges
// (tools/chain/source-display.json: a listed chain prefix, recorder or
// instruction set), a bundle is shown only when its binding agrees with the
// capture's artifact entries (S5-SOURCE-BINDING-AGREE) and the debug digest
// recomputed over its files is the one every record states. Its files are the
// pinned release's bytes, so no chain decides them: poisoned, the bundle would
// be withheld or the capture refused, and the source pane would measure
// nothing. Such a capture's hostile text arrives through the snapshot's
// free-text members instead.
const sdir = path.join(dest, "sources");
let poisonedBundles = 0;
const judged = sourceDisplayInScope(dest, slug);
if (!judged && fs.existsSync(sdir)) {
  for (const f of fs.readdirSync(sdir)) {
    const p = path.join(sdir, f);
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    for (const b of j.bundles ?? []) {
      if (b.origin) b.origin = b.origin + PAYLOAD + TOKEN_PAYLOAD;
      if (b.files) {
        const nf = {};
        for (const [k, v] of Object.entries(b.files)) {
          nf[k] = "// " + PAYLOAD + ISLAND_PAYLOAD + TOKEN_PAYLOAD + '\nlet probe = "' + PAYLOAD + '";\n' + v;
          nf[path.dirname(k) + "/" + PAYLOAD + ".nr"] = "// " + PAYLOAD;
        }
        b.files = nf;
      }
      poisonedBundles++;
      if (b.origin) poisonedPaths.add("sources/*.json bundles[].origin");
      if (b.files) poisonedPaths.add("sources/*.json bundles[].files");
    }
    fs.writeFileSync(p, JSON.stringify(j));
  }
}

// ── the manifest: what this run poisoned, and whether any of it reaches an island ──
//
// Written by this transform beside the corpus (`<dest>.manifest.json`), and read
// by tools/ci/check-untrusted-text.mjs to choose its island floors, so each floor
// follows what was actually poisoned rather than a flag a caller sets.
//
// The client writes two kinds of inline JSON island: the debug route's source island
// (`debugger/source_island.encodeSourceIsland`), and each entry page's `#bt-data`
// island (below).
//
// ISLAND_REACHING is the set of corpus fields whose text reaches the SOURCE island.
// The only chain-controlled text in it is a source bundle's file paths and contents
// (its documents). Its other members are built from counts, addresses and fixed
// sentences (`demo_session`, `viewutil.unpositionedCauseNote`,
// `instruction_listing.listingCaption`), and none of the snapshot's free-text members
// reaches it. So a corpus whose bundles were left as captured — every capture the
// source-display rule judges — poisons no field that reaches the source island.
const ISLAND_REACHING = ["sources/*.json bundles[].files"];

// ENTRY_PAGE_ISLAND_REACHING is the set of snapshot fields whose text reaches an
// entry page's `#bt-data` island (`contract/entrypage.dataIsland`, written by
// client/src/islands.nim). That island carries the entity's published /d objects,
// a transaction's facts, state and trace selection among them, so a field reaches it
// when the ingest republishes it verbatim into one of those:
//   - a transaction's `reason` and each execution's `reason`: the trace selection's
//     per-execution `reason` (`chain/ingest.nim`, the ExecTrace rows);
//   - the replay's effect mismatch records and the recording's per-contract rungs and
//     variable names: the facts' `native.replay`, republished whole as the capture
//     wrote them.
// A transaction's `detail`, and its artifacts' `reason` and source paths, are not
// republished into /d, so they reach no island.
// A poisoned path is in the set when it is one of these or lies under one.
const ENTRY_PAGE_ISLAND_REACHING = [
  "snapshot.json transactions[].reason",
  "snapshot.json transactions[].executions[].reason",
  "snapshot.json transactions[].effects.mismatches",
  "snapshot.json transactions[].recording.contractRungs",
  "snapshot.json transactions[].recording.varnames",
];
const reachesEntryPageIsland = (p) => ENTRY_PAGE_ISLAND_REACHING.some(
  (r) => p === r || p.startsWith(r + ".") || p.startsWith(r + "[]"));
const poisoned = [...poisonedPaths].sort();
const manifest = {
  format: "blocktracer/hostile-corpus-manifest@2",
  chain: slug,
  judged,
  payloads: { payload: PAYLOAD, island: ISLAND_PAYLOAD, token: TOKEN_PAYLOAD },
  poisonedPaths: poisoned,
  islandReaching: ISLAND_REACHING,
  islandReachingPoisoned: poisoned.some((x) => ISLAND_REACHING.includes(x)),
  entryPageIslandReaching: ENTRY_PAGE_ISLAND_REACHING,
  entryPageIslandReachingPoisoned: poisoned.some(reachesEntryPageIsland),
};
fs.writeFileSync(dest + ".manifest.json", JSON.stringify(manifest, null, 1) + "\n");

console.log(
  `hostile corpus: ${dest} (chain '${slug}', ${poisonedBundles} source bundle(s) poisoned` +
  (judged ? "; the source-display rule judges this capture, so its bundles are as captured)" : ")"));
