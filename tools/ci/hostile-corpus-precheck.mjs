// hostile-corpus-precheck.mjs — assert that a hostile chain corpus left every
// field the ingest's rules read exactly as captured, before any export runs.
//
// WHY THIS EXISTS
// ---------------
// tools/ci/hostile-chain-corpus.mjs poisons the chain-controlled TEXT of a real
// capture so the escaping gate (ci/test/untrusted-text.sh) has something to
// measure. A field the ingest decides on is not text: poison one and the ingest
// refuses the capture, or withholds a class, before a single page is rendered,
// and the gate measures nothing. Each time an ingest rule started reading a new
// field the corpus broke that way, and it was found only by a full export, which
// costs a Nim build. This check finds it with node alone: every path below must
// be byte-identical between the capture and the corpus, and a difference is
// refused by path and by the rule that reads it.
//
// THE LIST IS THE RULE-READ FIELDS OF src/blocktracer/chain/ingest.nim and
// chain/source_display.nim. When a rule starts reading another snapshot field,
// add it here with the rule's id. A field that is only carried to a page is NOT
// listed: that is what the corpus exists to poison.
//
// Usage:
//   node tools/ci/hostile-corpus-precheck.mjs <srcCaptureDir> <corpusDir> <chainSlug>
// Exit: 0 every rule-read field is as captured · 1 one is not, or nothing was
//       compared · 2 bad usage
//
// NOT VACUOUS. A path absent from both files compares equal, so a PASS over two
// empty snapshots would compare nothing. The check therefore counts the values it
// compared, fails when that count is zero, fails when the capture lacks a path
// the ingest requires (SNAPSHOT_REQUIRED), and, for a capture the source-display
// rule judges, fails when there is no source bundle to compare. The PASS line
// prints the counts compared, not the length of the list.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Paths into snapshot.json. `[]` means every element of an array. Each entry
// names the rule ids (contract_rules.nim) or the decision that reads it.
export const SNAPSHOT_RULE_READ = [
  ["provenance.recorder", "S5-SOURCE-RECORDER-KNOWN; the recorder ref of every container"],
  ["provenance.runtimeCommit", "S5-RECORDER-LABEL-UNIQUE; the recorder ref"],
  ["captures[].runtimeCommit", "S5-RECORDER-LABEL-UNIQUE; the recorder ref"],
  ["transactions[].recordedBy", "S5-RECORDER-LABEL-UNIQUE; the recorder ref"],
  ["provenance.prestateStrategy", "S5-PRESTATE-CLOSED"],
  ["provenance.identifierEncoding", "S5-IDENTIFIER-ENCODING-CLOSED"],
  ["provenance.vm", "the source-display scope and the chain's vm"],
  ["transactions[].artifacts[].binding", "S5-SOURCE-BINDING-AGREE"],
  ["transactions[].artifacts[].bindingRefusal", "S5-SOURCE-BINDING-AGREE"],
  ["transactions[].artifacts[].origin", "S5-SOURCE-BINDING-AGREE; originNames"],
  ["transactions[].artifacts[].resolved", "S5-SOURCE-BINDING-AGREE"],
  ["transactions[].artifacts[].pin", "S5-SOURCE-BINDING-AGREE; the listed releases"],
  ["transactions[].artifacts[].debugDigest", "the recomputed debug digest (bundleDigestWhyNot)"],
  ["transactions[].artifacts[].contractClassId", "the class every record is keyed by"],
  ["transactions[].artifacts[].artifactHash", "the bundle attestation"],
  ["transactions[].artifacts[].agreeingDistributors", "the bundle attestation"],
  ["transactions[].executions[].selector", "S5-EXECUTIONS-NAMED; the execution input id"],
  ["transactions[].payload", "the payload's selector, target and raw calldata"],
  ["transactions[].outcome", "the outcome enum"],
  ["transactions[].refusalReason", "ING-3's closed-set reason"],
  ["transactions[].refusal", "the refusal name"],
  ["transactions[].skipped", "enum reasons over identifiers"],
  ["transactions[].roots", "tree names and roots"],
  ["transactions[].cost", "the cost vector: names, units, token, amounts"],
  ["transactions[].txHash", "every path"],
  ["transactions[].sourceBundles", "the bundle path"],
];

// Paths the ingest REQUIRES of every capture, so a capture without one is not a
// capture this check can vouch for: the recorder (refused when absent,
// ingest.nim's `provenance.recorder` guard), the snapshot's runtime commit (the
// recorder ref of every container) and each transaction's hash.
export const SNAPSHOT_REQUIRED = [
  "provenance.recorder", "provenance.runtimeCommit", "transactions[].txHash",
];

// Members of each `sources/*.json` bundle, read for a class the source-display
// rule judges: the binding agreement (S5-SOURCE-BINDING-AGREE) and the recomputed
// debug digest over `files`, `fileMap` and `debugSymbols` (bundleDigestWhyNot).
export const BUNDLE_RULE_READ = [
  "codeHash", "artifactHash", "binding", "bindingRefusal", "origin", "pin",
  "debugDigest", "agreeingDistributors", "files", "fileMap", "debugSymbols",
];

// Whether the source-display rule judges a capture, read from the same table the
// ingest reads (tools/chain/source-display.json) by the same test
// (source_display.sourceDisplayInScope): the slug is a listed chain prefix or
// starts with one and `-`, the recorder is listed, or an instruction set the
// capture states — `provenance.vm.instructionSet` or an instruction listing's
// `isa` — is listed. ANY ONE puts it in scope.
export function sourceDisplayInScope(captureDir, slug) {
  const table = JSON.parse(fs.readFileSync(
    path.join(repoRoot, "tools", "chain", "source-display.json"), "utf8"));
  const scope = table.scope ?? {};
  const snap = JSON.parse(fs.readFileSync(path.join(captureDir, "snapshot.json"), "utf8"));
  for (const p of scope.chainPrefixes ?? [])
    if (slug === p || slug.startsWith(p + "-")) return true;
  if ((scope.recorders ?? []).includes(snap.provenance?.recorder?.id)) return true;
  const isas = [];
  if (typeof snap.provenance?.vm?.instructionSet === "string")
    isas.push(snap.provenance.vm.instructionSet);
  // Each row's own listing, where ingest looks for it: `transactions[].instructions`
  // when stated, else `instructions/<txHash>.json` (ingest.nim, `rowListingIsa`).
  // Every file in the default directory is read as well, which can only put more
  // captures in scope — the safe direction for a check that keeps fields intact.
  const listings = new Set();
  for (const t of Array.isArray(snap.transactions) ? snap.transactions : []) {
    const rel = typeof t?.instructions === "string" && t.instructions.length > 0
      ? t.instructions
      : typeof t?.txHash === "string" ? path.join("instructions", t.txHash + ".json") : null;
    if (rel) listings.add(path.join(captureDir, rel));
  }
  const idir = path.join(captureDir, "instructions");
  if (fs.existsSync(idir))
    for (const f of fs.readdirSync(idir))
      if (f.endsWith(".json")) listings.add(path.join(idir, f));
  for (const file of listings) {
    if (!fs.existsSync(file)) continue;
    try {
      const isa = JSON.parse(fs.readFileSync(file, "utf8")).isa;
      if (typeof isa === "string") isas.push(isa);
    } catch { /* not a listing */ }
  }
  return isas.some((i) => (scope.instructionSets ?? []).includes(i));
}

// Every value at `p` in `doc`, with its concrete path.
function valuesAt(doc, p) {
  let cur = [["", doc]];
  for (const seg of p.split(".")) {
    const arr = seg.endsWith("[]");
    const key = arr ? seg.slice(0, -2) : seg;
    const next = [];
    for (const [where, v] of cur) {
      if (v === null || typeof v !== "object" || !(key in v)) continue;
      const w = where ? where + "." + key : key;
      if (arr) {
        if (Array.isArray(v[key])) v[key].forEach((x, i) => next.push([`${w}[${i}]`, x]));
      } else next.push([w, v[key]]);
    }
    cur = next;
  }
  return cur;
}

// One capture/corpus pair: `findings` has one line per rule-read value that
// differs, and per reason the comparison would be vacuous, each naming the path;
// the counts are the values actually compared.
export function precheck(srcDir, corpusDir, slug) {
  const findings = [];
  const counts = { snapshotValues: 0, snapshotPaths: 0, bundleFiles: 0, bundleMembers: 0,
                   judged: false };
  const read = (d) => JSON.parse(fs.readFileSync(path.join(d, "snapshot.json"), "utf8"));
  const a = read(srcDir), b = read(corpusDir);
  for (const p of SNAPSHOT_REQUIRED)
    if (valuesAt(a, p).length === 0)
      findings.push(`snapshot.json ${p} is absent from the capture, and the ingest ` +
                    `requires it; this capture cannot be vouched for`);
  for (const [p, rule] of SNAPSHOT_RULE_READ) {
    const va = new Map(valuesAt(a, p).map(([w, v]) => [w, JSON.stringify(v)]));
    const vb = new Map(valuesAt(b, p).map(([w, v]) => [w, JSON.stringify(v)]));
    const where = new Set([...va.keys(), ...vb.keys()]);
    if (where.size > 0) counts.snapshotPaths++;
    for (const w of where) {
      counts.snapshotValues++;
      if (va.get(w) !== vb.get(w))
        findings.push(`snapshot.json ${w} differs from the capture (read by ${rule})`);
    }
  }
  if (counts.snapshotValues === 0)
    findings.push("no rule-read value was found in either snapshot.json: " +
                  "nothing was compared");
  counts.judged = sourceDisplayInScope(corpusDir, slug);
  if (counts.judged) {
    const sa = path.join(srcDir, "sources"), sb = path.join(corpusDir, "sources");
    const files = fs.existsSync(sa) ? fs.readdirSync(sa).filter((f) => f.endsWith(".json")) : [];
    for (const f of files) {
      const ba = JSON.parse(fs.readFileSync(path.join(sa, f), "utf8")).bundles ?? [];
      const pb = path.join(sb, f);
      const bb = fs.existsSync(pb)
        ? JSON.parse(fs.readFileSync(pb, "utf8")).bundles ?? [] : [];
      counts.bundleFiles++;
      ba.forEach((x, i) => {
        for (const k of BUNDLE_RULE_READ) {
          counts.bundleMembers++;
          if (JSON.stringify(x?.[k]) !== JSON.stringify(bb[i]?.[k]))
            findings.push(`sources/${f} bundles[${i}].${k} differs from the capture ` +
                          `(read for a judged class: S5-SOURCE-BINDING-AGREE and ` +
                          `the recomputed debug digest)`);
        }
      });
    }
    if (counts.bundleMembers === 0)
      findings.push("the source-display rule judges this capture and it has no source " +
                    "bundle under sources/ to compare: nothing was compared for its classes");
  }
  return { findings, counts };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [src, corpus, slug] = process.argv.slice(2);
  if (!src || !corpus || !slug) {
    console.error("usage: hostile-corpus-precheck.mjs <srcCaptureDir> <corpusDir> <chainSlug>");
    process.exit(2);
  }
  const { findings, counts } = precheck(src, corpus, slug);
  for (const f of findings.slice(0, 40)) console.error("  !! " + f);
  if (findings.length > 0) {
    console.error(`hostile-corpus-precheck: FAIL — ${findings.length} finding(s) over ` +
                  `${counts.snapshotValues} compared value(s); the corpus cannot be ` +
                  `vouched for, and the ingest would refuse or withhold before rendering`);
    process.exit(1);
  }
  console.log(`hostile-corpus-precheck: PASS — compared ${counts.snapshotValues} ` +
              `rule-read value(s) at ${counts.snapshotPaths} of ` +
              `${SNAPSHOT_RULE_READ.length} listed path(s)` +
              (counts.judged
                ? `, and ${counts.bundleMembers} member(s) of the bundles in ` +
                  `${counts.bundleFiles} source file(s) (judged capture)`
                : " (capture not judged: bundles not compared)") +
              "; every one as captured");
}
