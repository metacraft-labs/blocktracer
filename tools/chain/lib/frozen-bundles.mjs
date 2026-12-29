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

/**
 * The binding members a resolution states, copied as the runtime wrote them (`null` if absent).
 *
 * `admitted` is the runtime's own record of whether the class's debug information is admitted by
 * the source-display list it carries (Source-Resolution.md §4.4), and `verifiedWith` names the
 * stdlib release `{name, version, integrity}` that verified the artifact. Both are copied as
 * written: a runtime that records no admission gives `admitted: null`, which `ingest.nim` reads as
 * not admitted, and this module never derives one.
 */
export function bindingFieldsOf(res) {
  if (!res || res.resolved !== true) {
    return { binding: null, bindingRefusal: null, pin: null, admitted: null, verifiedWith: null };
  }
  return {
    binding: res.binding ?? null,
    bindingRefusal: res.bindingRefusal ?? null,
    pin: res.pin ?? null,
    admitted: typeof res.admitted === 'boolean' ? res.admitted : null,
    verifiedWith: pinOf(res.verifiedWith),
  };
}

/** A `{name, version, integrity}` record with exactly those three members, or `null`. */
function pinOf(p) {
  if (!p || typeof p !== 'object') return null;
  const { name, version, integrity } = p;
  if (![name, version, integrity].every((v) => typeof v === 'string' && v.length > 0)) return null;
  return { name, version, integrity };
}

/**
 * The artifact members of a resolution that every resolved answer carries, whatever its binding.
 *
 * A resolution that is not source level has its debug information removed by the runtime: it has
 * no `artifact.files` and no `artifact.debugInfo`, and a newer runtime may carry no `artifact`
 * object beyond the bytecode-level members. So every member is read optionally here, and a
 * missing file set counts as zero files rather than throwing.
 */
export function resolvedFieldsOf(res) {
  if (!res || res.resolved !== true) {
    return { origin: null, shape: null, debugDigest: null, sourceFiles: 0 };
  }
  const a = res.artifact ?? {};
  return {
    origin: a.origin ?? res.origin ?? null,
    shape: a.shape ?? res.shape ?? null,
    debugDigest: a.debugDigest ?? res.debugDigest ?? null,
    sourceFiles: a.files?.size ?? 0,
  };
}

/**
 * The runtime commit a sidecar records in `measuredBy.runtimeCommit`, from the runtime's own
 * `{commit, dirty}` identity (aztec-avm-runtime `replay/tools/runtime_identity.mjs`). `ingest.nim`
 * reads a sidecar only from a runtime revision `tools/chain/sidecar-runtimes.json` lists, so a
 * sidecar must name one exact commit: a dirty tree is that commit plus edits and is refused, and
 * so is a runtime that cannot name its commit. Throws with the reason.
 */
export function sidecarRuntimeCommitOf(identity) {
  if (!identity || typeof identity !== 'object') {
    throw new Error('the runtime states no identity, so the sidecar could not name the runtime '
      + 'revision that wrote it');
  }
  if (identity.dirty !== false) {
    throw new Error(identity.dirty === true
      ? `the runtime checkout at ${identity.commit} has uncommitted changes; a sidecar must name `
        + 'the exact runtime revision that wrote it, and a dirty tree is not one'
      : 'the runtime cannot say whether its checkout has uncommitted changes');
  }
  if (typeof identity.commit !== 'string' || !/^[0-9a-f]{40}$/.test(identity.commit)) {
    throw new Error('the runtime cannot name its own commit, so the sidecar could not name the '
      + 'runtime revision that wrote it');
  }
  return identity.commit;
}

/** The major version of an exact `x.y.z[-pre][+build]` version, or `null`. */
function majorOf(version) {
  const m = /^(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(version ?? '');
  return m === null ? null : Number(m[1]);
}

/**
 * What the resolver verifies candidates with, and which listed releases it cannot verify.
 *
 * A protocol-contracts release is verified with the stdlib of its own major version. A runtime
 * that exports per-major `artifactLoaders` (aztec-avm-runtime `replay/tools/artifact_sources.mjs`:
 * `{ byMajor: Map<major, loader>, unpinnedMajor, absent: { [major]: reason } }`) is asked for them,
 * and a release on blocktracer's source-display list whose major has no loader is named, with the
 * runtime's own reason. A runtime that exports only one `artifactCrypto` keeps it, and EVERY listed
 * release is named, because one verifier cannot verify a release of another major and the runtime
 * does not say which major it is. Either way the caller reports the names: a class of such a
 * release comes back unresolved, and "nothing resolved" must not be read where the runtime could
 * not ask.
 *
 * `runtimeSources` is the runtime's `artifact_sources.mjs` module; `releases` the `releases` of
 * `tools/chain/source-display.json`. Returns `{ verifier, unverifiable: [{ release, why }] }`;
 * `verifier` is the 4th argument of the runtime's `resolveContractArtifact`.
 */
export async function verifierFor(runtimeSources, releases) {
  const named = (r) => `${r.name}@${r.version}`;
  if (typeof runtimeSources?.artifactLoaders !== 'function') {
    if (!runtimeSources?.artifactCrypto) {
      throw new Error('the runtime exports neither `artifactLoaders` nor `artifactCrypto`, so it '
        + 'cannot verify any artifact');
    }
    return {
      verifier: runtimeSources.artifactCrypto,
      unverifiable: releases.map((r) => ({ release: named(r),
        why: 'this runtime exports no per-major `artifactLoaders`, and its one verifier cannot '
          + 'verify a release of another major version' })),
    };
  }
  const loaders = await runtimeSources.artifactLoaders();
  if (!(loaders?.byMajor instanceof Map)) {
    throw new Error('the runtime\'s `artifactLoaders` returned no per-major loader map');
  }
  const unverifiable = [];
  for (const r of releases) {
    const major = majorOf(r.version);
    if (loaders.byMajor.has(major)) continue;
    const absent = loaders.absent?.[major];
    unverifiable.push({ release: named(r),
      why: `this runtime has no loader for major version ${major}`
        + (absent ? `: ${absent}` : '') });
  }
  return { verifier: loaders, unverifiable };
}

/** The source files of a source-level resolution, and `null` for every other one. */
export function sourceFilesOf(res, sourceLevel) {
  if (!sourceLevel || !res?.artifact?.files) return null;
  return [...res.artifact.files.values()].map((f) => ({ path: f.path, source: f.source }));
}

/**
 * The debug information a source-level resolution's bundle carries, and `null` for every other
 * one: the artifact's `public_dispatch` debug symbols and its `file_map`, exactly as stored
 * (aztec-avm-runtime `VerifiedArtifact.rawDebugSymbols` / `rawFileMap`, which its own
 * `SourceBundle` carries as `debugSymbols` / `fileMap`). The ingest recomputes the bundle's debug
 * digest from them by the shared rule and withholds a bundle that carries none.
 */
export function debugInfoOf(res, sourceLevel) {
  const a = res?.artifact;
  if (!sourceLevel || !a?.rawDebugSymbols || !a?.rawFileMap) return { debugSymbols: null, fileMap: null };
  return { debugSymbols: a.rawDebugSymbols, fileMap: a.rawFileMap };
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
      admitted: r.admitted ?? null,
      verifiedWith: r.verifiedWith ?? null,
      corroboration: r.corroboration,
      agreeingDistributors: r.agreeingDistributors ?? [],
      debugDigest: r.debugDigest,
      language,
      files: Object.fromEntries(r.files.map((f) => [f.path, f.source])),
      // What the digest is recomputed from (`debugInfoOf`); absent, the ingest withholds it.
      ...(r.debugSymbols && r.fileMap ? { debugSymbols: r.debugSymbols, fileMap: r.fileMap } : {}),
    }));
}

/** One sidecar `artifacts[]` entry for a row, with its binding members. */
export function artifactEntryOf(r) {
  return {
    address: r.address,
    contractClassId: r.contractClassId,
    // Where the executed class id came from (lib/executed-class.mjs): `ingest.nim` derives from it
    // and from the row whether the row's classes may bind at all (Source-Resolution §4.4).
    executedClassFrom: r.executedClassFrom,
    // A class the node no longer serves, recomputed from a pinned artifact: the recomputation's own
    // record of how (Source-Resolution §4.4). Absent for a class the node served.
    ...(r.classSource ? { classSource: r.classSource } : {}),
    artifactHash: r.artifactHash,
    resolved: r.resolved,
    origin: r.origin,
    corroboration: r.corroboration,
    binding: r.binding,
    bindingRefusal: r.bindingRefusal,
    pin: r.pin,
    // The runtime's admission and verifying stdlib, copied (`bindingFieldsOf`), and the debug
    // digest: `ingest.nim` takes a binding from this entry only when its class id, artifact hash
    // and debug digest equal the capture's.
    admitted: r.admitted ?? null,
    verifiedWith: r.verifiedWith ?? null,
    debugDigest: r.debugDigest ?? null,
    candidatesConsidered: r.candidatesConsidered,
    rejected: r.rejected,
    reason: r.reason,
  };
}
