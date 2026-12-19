// What `resolve-frozen-artifacts.mjs` writes for one resolution, as pure functions.
//
// A resolution proves a contract class's bytecode, artifact hash and class id. Whether its
// debug information (debug symbols, file map, source text) may be shown is a separate
// answer, the resolution's BINDING (Source-Resolution.md §4.4): `pinned-package` or
// `rebuilt` is source level, and `unbound`, a refusal such as `debug-conflict`, or no binding
// at all is the bytecode-level view. The runtime decides it, in `isSourceLevel`
// (aztec-avm-runtime `replay/src/artifact_resolution.ts`), and this module never decides it
// a second time: it asks that function, and a runtime that has no such function (one built
// before the binding existed) answers "not source level" for every class.
//
// So a class that is not source level gets no positions, no source files and no bundle, and
// every record that does go out carries `binding`, `bindingRefusal` and `pin` exactly as the
// runtime emitted them, which is what `ingest.nim` compares across records
// (`S5-SOURCE-BINDING-AGREE`) and what `tools/chain/source-display.json` admits.
//
// These are functions rather than inline code so that the rule has a test that needs no
// chain node (`tools/chain/frozen-bundles-selftest.mjs`).

/**
 * Whether a resolution may be used at source level, as the RUNTIME says. `isSourceLevel` is
 * the runtime's own export, or `undefined` for a runtime that predates it, which fails closed.
 */
export function sourceLevelOf(res, isSourceLevel) {
  if (!res || res.resolved !== true) return false;
  if (typeof isSourceLevel !== 'function') return false;
  return isSourceLevel(res) === true;
}

/** The binding members a resolution states, copied as the runtime wrote them (`null` if absent). */
export function bindingFieldsOf(res) {
  if (!res || res.resolved !== true) return { binding: null, bindingRefusal: null, pin: null };
  return {
    binding: res.binding ?? null,
    bindingRefusal: res.bindingRefusal ?? null,
    pin: res.pin ?? null,
  };
}

/** The source files of a source-level resolution, and `null` for every other one. */
export function sourceFilesOf(res, sourceLevel) {
  if (!sourceLevel || !res?.artifact?.files) return null;
  return [...res.artifact.files.values()].map((f) => ({ path: f.path, source: f.source }));
}

/**
 * The bundles a transaction's rows publish: one per SOURCE-LEVEL row with files, carrying its
 * binding and pin. `language` is the producer fact §5.3 asks a bundle to state.
 */
export function bundlesOf(rows, language) {
  return rows
    .filter((r) => r.resolved && r.sourceLevel === true && r.files && r.files.length > 0)
    .map((r) => ({
      address: r.address,
      codeHash: r.contractClassId,
      artifactHash: r.artifactHash,
      origin: r.origin,
      shape: r.shape,
      binding: r.binding,
      pin: r.pin,
      corroboration: r.corroboration,
      agreeingDistributors: r.agreeingDistributors ?? [],
      debugDigest: r.debugDigest,
      language,
      files: Object.fromEntries(r.files.map((f) => [f.path, f.source])),
    }));
}

/** One sidecar `artifacts[]` entry for a row, with its binding members. */
export function artifactEntryOf(r) {
  return {
    address: r.address,
    contractClassId: r.contractClassId,
    artifactHash: r.artifactHash,
    resolved: r.resolved,
    origin: r.origin,
    corroboration: r.corroboration,
    binding: r.binding,
    bindingRefusal: r.bindingRefusal,
    pin: r.pin,
    candidatesConsidered: r.candidatesConsidered,
    rejected: r.rejected,
    reason: r.reason,
  };
}
