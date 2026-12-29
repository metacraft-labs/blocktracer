#!/usr/bin/env node
// bind-pinned-records.mjs — state, on a committed capture, the binding of a class that a
// pinned protocol-contracts release supplies, with debug information re-derived from that
// release (SEC-962).
//
//   node tools/chain/bind-pinned-records.mjs --capture DIR --tx HASH --address ADDR \
//     --tarball RELEASE.tgz --expect-digest HEX [--check]
//
// WHY. A capture taken by a runtime that wrote no binding records a protocol class with no
// `binding` and no `pin`, and a debug digest computed by an earlier rule. The source-display
// rule (tools/chain/source-display.json, Source-Resolution.md §4.4) shows debug information
// only for a class whose records state `binding: "pinned-package"` with a `pin` that is
// exactly one of the listed releases, and only when the bundle's debug digest, recomputed by
// the shared rule (`tools/chain/debug-digest.mjs`), equals every recorded digest. Such a
// class is otherwise shown at the bytecode level, and the debug data its container carries
// is withheld. This tool writes the records a binding runtime would have written, from what
// is committed and pinned, and nothing else:
//
//   * the release is the one the record's own `origin` names (`npm:<name>@<version>
//     <Contract>`), and it must be listed in source-display.json `releases`; the `pin` is that
//     listing's `{name, version, integrity}`;
//   * the debug information (`debugSymbols.public_dispatch`, `fileMap`) is re-derived from the
//     release tarball by `lib/release-rederive.mjs` `rederiveFromRelease` (the code behind
//     `rederive-class.mjs`), which checks the tarball against the pin's integrity;
//   * the re-derived digest must equal `--expect-digest`, the bundle's source `files` must
//     already be the release's file map byte for byte, and the written bundle must recompute
//     (`bundleDebugDigestOf`, the code behind `debug-digest.mjs`) to that same digest.
//     Any of those failing refuses, and nothing is written.
//
// Exactly two files change: the transaction's artifact entry in `snapshot.json` (`binding`,
// `pin`, `debugDigest`) and its bundle in the transaction's `sourceBundles` file (`binding`,
// `pin`, `debugSymbols`, `fileMap`, `debugDigest`), and the row's `sourcesSha256` restated when it
// states one. Each file is written in the formatting it
// was committed in; a file whose bytes that formatting does not reproduce is refused, so the
// tool never reformats what it did not change. Running it again changes nothing. `--check`
// writes nothing and exits 1 when a file would change.
//
// The release tarball is the flake's fixed-output fetch (`nix develop` exports the 5.3.0
// nightly as $BT_PROTOCOL_CONTRACTS_53_TGZ). This tool never fetches.
//
// Exit status: 0 written (or, with --check, already as written); 1 refused or, with --check,
// would change; 2 bad usage. tools/chain/bind-pinned-records-selftest.mjs is its test.

import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleDebugDigestOf, rederiveFromRelease } from './lib/release-rederive.mjs';
import { assertPublishableProvenance } from './lib/publishable.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE_DISPLAY = join(HERE, 'source-display.json');
const BINDING = 'pinned-package';

/** A refusal: the reason, and nothing was written. */
export class Refused extends Error {}

/** The indentation `text` was written with (`JSON.stringify(v, null, n)` plus a newline). */
export function formatOf(text, path) {
  const v = JSON.parse(text);
  for (const n of [1, 2, 0]) {
    const out = n === 0 ? JSON.stringify(v) : `${JSON.stringify(v, null, n)}\n`;
    if (out === text) return n;
  }
  throw new Refused(`${path} is in no formatting this tool reproduces byte for byte; it is not rewritten`);
}

const render = (v, n) => (n === 0 ? JSON.stringify(v) : `${JSON.stringify(v, null, n)}\n`);

/** `{name, version, contract}` from an origin `npm:<name>@<version> <Contract>`, or null. */
export function originParts(origin) {
  const m = /^npm:(@?[^@\s]+)@(\S+) ([A-Za-z0-9_]+)$/.exec(origin ?? '');
  return m ? { name: m[1], version: m[2], contract: m[3] } : null;
}

/**
 * The edited documents for one class of one transaction, or a `Refused`. Pure apart from
 * reading the tarball through `fetchRelease`: `snapshot` and `sources` are parsed documents,
 * and copies come back edited.
 */
export async function bindRecords({ snapshot, sources, txHash, address, releases, expectDigest,
                                    fetchRelease }) {
  const snap = structuredClone(snapshot);
  const src = structuredClone(sources);
  const row = (snap.transactions ?? []).find((t) => t.txHash === txHash);
  if (!row) throw new Refused(`the snapshot holds no transaction ${txHash}`);
  const entries = (row.artifacts ?? []).filter((a) => a?.address === address);
  if (entries.length !== 1) {
    throw new Refused(`${txHash} records ${entries.length} artifact entries at ${address}, not one`);
  }
  const entry = entries[0];
  if (entry.resolved !== true) throw new Refused(`${txHash}'s entry at ${address} is not resolved`);
  const parts = originParts(entry.origin);
  if (!parts) throw new Refused(`the entry's origin '${entry.origin}' names no npm release and contract`);
  const release = releases.find((r) => r.name === parts.name && r.version === parts.version);
  if (!release) {
    throw new Refused(`${parts.name}@${parts.version} is not a release tools/chain/source-display.json lists`);
  }
  if (src.txHash !== txHash) throw new Refused(`the bundle file is ${src.txHash}'s, not ${txHash}'s`);
  const bundles = (src.bundles ?? []).filter((b) => b?.address === address
    && b.codeHash === entry.contractClassId && b.artifactHash === entry.artifactHash
    && b.origin === entry.origin);
  if (bundles.length !== 1) {
    throw new Refused(`the bundle file holds ${bundles.length} bundles of this class at ${address}, not one`);
  }
  const bundle = bundles[0];
  for (const rec of [entry, bundle]) {
    if (rec.bindingRefusal != null) {
      throw new Refused(`a record states the binding refusal '${rec.bindingRefusal}'; a refusal is never overridden`);
    }
    if (rec.binding != null && rec.binding !== BINDING) {
      throw new Refused(`a record states the binding '${rec.binding}'; a stated binding is never replaced`);
    }
  }
  const pin = { name: release.name, version: release.version, integrity: release.integrity };
  const r = await rederiveFromRelease(pin, parts.contract, fetchRelease);
  if (!r.ok) throw new Refused(`the release could not be re-derived: ${r.why}`);
  if (r.debugDigest !== expectDigest) {
    throw new Refused(`the re-derived debug digest is ${r.debugDigest}, not the expected ${expectDigest}`);
  }
  const have = bundle.files ?? {};
  const want = r.files;
  const keys = (o) => Object.keys(o).sort();
  if (JSON.stringify(keys(have)) !== JSON.stringify(keys(want))
      || keys(want).some((p) => have[p] !== want[p])) {
    throw new Refused('the bundle\'s source files are not the release\'s file map byte for byte');
  }
  for (const rec of [entry, bundle]) {
    rec.binding = BINDING;
    rec.pin = { ...pin };
    rec.debugDigest = r.debugDigest;
  }
  bundle.debugSymbols = r.debugSymbols;
  bundle.fileMap = r.fileMap;
  const again = bundleDebugDigestOf(bundle);
  if (!again.ok || again.debugDigest !== expectDigest) {
    throw new Refused(`the written bundle recomputes to ${again.debugDigest ?? again.why}, not ${expectDigest}`);
  }
  return { snapshot: snap, sources: src };
}

/** Write `text` to `path` through a sibling temporary file, so a reader never sees half. */
function writeWhole(path, text) {
  const tmp = `${path}.bind-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** The command line. Returns the exit status. */
export async function main(argv, log = (m) => console.error(m)) {
  const arg = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const capture = arg('capture');
  const txHash = arg('tx');
  const address = arg('address');
  const tarball = arg('tarball');
  const expectDigest = arg('expect-digest');
  const check = argv.includes('--check');
  if (!capture || !txHash || !address || !tarball || !/^[0-9a-f]{64}$/.test(expectDigest ?? '')) {
    log('usage: bind-pinned-records.mjs --capture DIR --tx HASH --address ADDR --tarball RELEASE.tgz '
      + '--expect-digest HEX [--check]');
    return 2;
  }
  try {
    const snapPath = join(resolve(capture), 'snapshot.json');
    if (!existsSync(snapPath)) throw new Refused(`no snapshot.json under ${capture}`);
    const snapText = readFileSync(snapPath, 'utf8');
    const snapFmt = formatOf(snapText, snapPath);
    const snapshot = JSON.parse(snapText);
    const row = (snapshot.transactions ?? []).find((t) => t.txHash === txHash);
    if (!row?.sourceBundles) throw new Refused(`${txHash} names no sourceBundles file`);
    const srcPath = join(resolve(capture), row.sourceBundles);
    const srcText = readFileSync(srcPath, 'utf8');
    const srcFmt = formatOf(srcText, srcPath);
    const { releases } = JSON.parse(readFileSync(SOURCE_DISPLAY, 'utf8'));
    const out = await bindRecords({ snapshot, sources: JSON.parse(srcText), txHash, address, releases,
      expectDigest, fetchRelease: async () => readFileSync(tarball) });
    const newSrc = render(out.sources, srcFmt);
    // THE ROW STATES ITS SOURCES' BYTES (S5-CONTAINER-BYTES, sourcesSha256): the file is rewritten,
    // so the digest is restated from the bytes written; a reader would refuse the row otherwise.
    // A row whose digest is not its file's now is refused: what it names is not this file.
    if (typeof row.sourcesSha256 === 'string') {
      const sha = (t) => createHash('sha256').update(t).digest('hex');
      if (sha(srcText) !== row.sourcesSha256) {
        throw new Refused(`${txHash} states sourcesSha256 ${row.sourcesSha256} and ${row.sourceBundles} has sha256 ${sha(srcText)}`);
      }
      out.snapshot.transactions.find((t) => t.txHash === txHash).sourcesSha256 = sha(newSrc);
    }
    const newSnap = render(out.snapshot, snapFmt);
    const changed = [[snapPath, snapText, newSnap], [srcPath, srcText, newSrc]].filter(([, a, b]) => a !== b);
    if (check) {
      for (const [p] of changed) log(`bind-pinned-records: ${p} would change`);
      return changed.length ? 1 : 0;
    }
    // §4.9, the write-time gate every snapshot writer runs: the provenance it writes back
    // must be publishable (this tool never changes it, and refuses one that is not).
    assertPublishableProvenance(out.snapshot, 'tools/chain/bind-pinned-records.mjs');
    for (const [p, , text] of changed) writeWhole(p, text);
    log(`bind-pinned-records: ${txHash} ${address}: bound to the pinned release, digest ${expectDigest}`
      + ` (${changed.length} file(s) written)`);
    return 0;
  } catch (e) {
    if (e instanceof Refused) { log(`bind-pinned-records: REFUSED: ${e.message}`); return 1; }
    if (e?.name === 'ProvenanceNotPublishable') { log(`bind-pinned-records: REFUSED: ${e.message}`); return 1; }
    throw e;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
