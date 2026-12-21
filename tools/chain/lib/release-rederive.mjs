// RE-DERIVING A CLASS'S SOURCE FROM THE RELEASE THAT PINS IT (SEC-962).
//
// Static-Site-Architecture.md §2.1a: a generation may write its own pointer naming a
// bundle an earlier generation served only when it can re-derive that bundle from first
// principles, trusting no digest stored anywhere. For a `pinned-package` class the first
// principles are the release `tools/chain/source-display.json` pins: its tarball, checked
// against the `integrity` the list records, and the class's debug information and source
// files read out of it. This module does that and nothing else; the caller compares what
// it returns with what is served.
//
// THE SHARED DIGEST RULE (Source-Resolution.md §4.4). A class's debug digest is the runtime's
// (aztec-avm-runtime `replay/src/artifact_resolution.ts`, `debugDigestOf`):
//   debugInfo = JSON.parse(inflateRaw(base64(public_dispatch.debug_symbols))).debug_infos[0]
//               (refused, as `debug-infos-count`, unless `debug_infos` has exactly one entry)
//   files     = file_map entries sorted by Number(id), each [Number(id), path, source, locs],
//               locs = (function_locations ?? functionLocations ?? []) as [start, name],
//               sorted by start, then name in UTF-16 code-unit order
//   digest    = hex sha256 of the UTF-8 of JSON.stringify({debugInfo, files})
// `tools/chain/fixtures/debug-digest-vector.json` is that rule's shared test vector, vendored
// from the runtime (verification/fixtures/debug-digest-vector.json at aztec-avm-runtime
// 5fca321); `release-rederive-selftest.mjs` checks this module against it.
//
// The fetch is injectable: `rederiveFromRelease` takes the tarball's bytes from a `fetchRelease`
// the caller passes, and a fetch that fails is an answer (`ok: false`), never a reason to trust
// anything else.

import { createHash } from 'node:crypto';
import { gunzipSync, inflateRawSync } from 'node:zlib';

/** Whether `bytes` match an npm `integrity` string (`sha512-<base64>`). */
export function integrityMatches(bytes, integrity) {
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) return false;
  const got = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  return got === integrity;
}

/**
 * The regular files of a gzipped tar archive, as a Map from path to Buffer. POSIX ustar and
 * GNU headers; a pax extended header's `path` replaces the next entry's name. Anything that is
 * not a well-formed archive throws.
 */
export function filesOfTgz(tgz) {
  const tar = gunzipSync(tgz);
  const out = new Map();
  const field = (buf, off, len) => {
    const s = buf.subarray(off, off + len);
    const z = s.indexOf(0);
    return (z < 0 ? s : s.subarray(0, z)).toString('utf8');
  };
  let off = 0;
  let paxPath = null;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = field(h, 0, 100);
    const size = parseInt(field(h, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = field(h, 345, 155);
    if (!Number.isFinite(size) || size < 0) throw new Error(`a tar header at ${off} states no size`);
    const body = tar.subarray(off + 512, off + 512 + size);
    if (body.length !== size) throw new Error(`the tar entry ${name} is truncated`);
    if (type === 'x') {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
      paxPath = m ? m[1] : null;
    } else if (type === '0' || type === '\0' || type === '7') {
      const path = paxPath ?? (prefix ? `${prefix}/${name}` : name);
      out.set(path, Buffer.from(body));
      paxPath = null;
    } else {
      paxPath = null;
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** UTF-16 code-unit order, which is JavaScript's own `<` on strings. */
const cmpUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The name an ambiguous `debug_infos` is refused by, the runtime's own reason word
 * (aztec-avm-runtime `replay/src/artifact_resolution.ts`, `debug-infos-count`). */
export const DEBUG_INFOS_COUNT = 'debug-infos-count';

/**
 * The one debug-information entry of a decoded `{debug_infos}` document, or a throw that
 * names `debug-infos-count`. The digest, the source map and the recording all read
 * `debug_infos[0]`, so a second entry would be bytes nothing checks, and none is no debug
 * information at all: the runtime refuses any count other than exactly one, and so does
 * everything here that reads a bundle's or an artifact's debug symbols.
 */
export function soleDebugInfoOf(decoded) {
  const infos = decoded?.debug_infos;
  if (!Array.isArray(infos)) {
    throw new Error(`${DEBUG_INFOS_COUNT}: the debug symbols carry no debug_infos array`);
  }
  if (infos.length !== 1) {
    throw new Error(`${DEBUG_INFOS_COUNT}: the debug symbols carry ${infos.length} debug_infos `
      + 'entries, not exactly 1');
  }
  return infos[0];
}

/** The one debug-information entry of base64 raw-DEFLATE debug symbols (`soleDebugInfoOf`). */
export function decodeSoleDebugInfo(debugSymbols) {
  return soleDebugInfoOf(
    JSON.parse(inflateRawSync(Buffer.from(debugSymbols, 'base64')).toString('utf8')));
}

/**
 * The debug digest of one artifact function, by the shared rule above, with its preimage.
 * `debugSymbols` is the base64 of raw DEFLATE; `fileMap` is the artifact's `file_map`.
 * Throws, naming `debug-infos-count`, when the symbols carry other than one `debug_infos`
 * entry (`soleDebugInfoOf`).
 */
export function debugDigestOf(debugSymbols, fileMap) {
  const debugInfo = decodeSoleDebugInfo(debugSymbols);
  const files = Object.entries(fileMap)
    .map(([id, f]) => [Number(id), f.path, f.source,
      (f.function_locations ?? f.functionLocations ?? [])
        .map((l) => [l.start, l.name])
        .sort((x, y) => (x[0] - y[0]) || cmpUnits(x[1], y[1]))])
    .sort((x, y) => x[0] - y[0]);
  const preimage = JSON.stringify({ debugInfo, files });
  const digest = createHash('sha256').update(preimage, 'utf8').digest('hex');
  return { preimage, digest };
}

/**
 * A SOURCE BUNDLE'S DEBUG DIGEST, RECOMPUTED FROM WHAT THE BUNDLE CARRIES (SEC-962).
 *
 * A bundle the capture or the sidecar offers carries the class's debug information as the
 * runtime's `SourceBundle` does (aztec-avm-runtime `replay/src/artifact_resolution.ts`):
 * `debugSymbols.public_dispatch` (the artifact's base64 raw-DEFLATE debug symbols) and
 * `fileMap` (the artifact's `file_map`), beside the `files` (`path -> source`) it publishes.
 * The digest is recomputed from those two by the shared rule (`debugDigestOf`), and the
 * published files must be exactly the file map's: every path once, each with the file map's
 * source, and nothing else. The caller compares the digest with every recorded one.
 *
 * Returns `{ok: true, debugDigest}` or `{ok: false, why}`.
 */
export function bundleDebugDigestOf(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    return { ok: false, why: 'the bundle is not an object' };
  }
  const symbols = bundle.debugSymbols?.public_dispatch;
  if (typeof symbols !== 'string' || symbols.length === 0) {
    return { ok: false, why: 'the bundle carries no debugSymbols.public_dispatch' };
  }
  const fileMap = bundle.fileMap;
  if (!fileMap || typeof fileMap !== 'object' || Array.isArray(fileMap)) {
    return { ok: false, why: 'the bundle carries no fileMap' };
  }
  const files = bundle.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    return { ok: false, why: 'the bundle carries no files' };
  }
  const mapped = new Map();
  for (const [id, f] of Object.entries(fileMap)) {
    if (!f || typeof f.path !== 'string' || typeof f.source !== 'string') {
      return { ok: false, why: `fileMap entry ${id} states no path and source` };
    }
    if (mapped.has(f.path)) return { ok: false, why: `fileMap names ${f.path} twice` };
    mapped.set(f.path, f.source);
  }
  for (const [path, content] of Object.entries(files)) {
    if (!mapped.has(path)) return { ok: false, why: `the file ${path} is not in the bundle's fileMap` };
    if (mapped.get(path) !== content) {
      return { ok: false, why: `the file ${path} differs from the bundle's fileMap source` };
    }
  }
  for (const path of mapped.keys()) {
    if (!Object.prototype.hasOwnProperty.call(files, path)) {
      return { ok: false, why: `the fileMap file ${path} is missing from the bundle's files` };
    }
  }
  try {
    return { ok: true, debugDigest: debugDigestOf(symbols, fileMap).digest };
  } catch (e) {
    return { ok: false, why: `the debug digest cannot be recomputed: ${e.message}` };
  }
}

/** Lowercase hex sha256 of a string's UTF-8. */
export const sha256Hex = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * Re-derive one contract class from the release that pins it.
 *
 * `release` is `{name, version, integrity}` exactly as source-display.json lists it, `contract`
 * the artifact's name (`FeeJuice`), and `fetchRelease(release)` returns the tarball's bytes
 * (or throws). Returns `{ok: true, debugDigest, files: {path: source}, fileDigests: {path: sha256}}`,
 * or `{ok: false, why}` when the release cannot be fetched, does not match its integrity, or
 * does not hold the contract's artifact with public-dispatch debug symbols.
 */
export async function rederiveFromRelease(release, contract, fetchRelease) {
  let tgz;
  try {
    tgz = await fetchRelease(release);
  } catch (e) {
    return { ok: false, why: `the release ${release.name}@${release.version} could not be fetched: ${e.message}` };
  }
  if (!tgz || !integrityMatches(tgz, release.integrity)) {
    return { ok: false, why: `the fetched ${release.name}@${release.version} does not match its integrity` };
  }
  let files;
  try {
    files = filesOfTgz(tgz);
  } catch (e) {
    return { ok: false, why: `the release is not a readable tarball: ${e.message}` };
  }
  if (!/^[A-Za-z0-9_]+$/.test(contract ?? '')) {
    return { ok: false, why: `'${contract}' does not name a contract artifact` };
  }
  const raw = files.get(`package/artifacts/${contract}.json`);
  if (!raw) return { ok: false, why: `the release holds no artifacts/${contract}.json` };
  let artifact;
  try {
    artifact = JSON.parse(raw.toString('utf8'));
  } catch {
    return { ok: false, why: `artifacts/${contract}.json is not JSON` };
  }
  const dispatch = (artifact.functions ?? []).find((f) => f.name === 'public_dispatch');
  if (!dispatch?.debug_symbols || !artifact.file_map) {
    return { ok: false, why: `artifacts/${contract}.json carries no public_dispatch debug symbols or file map` };
  }
  let digest;
  try {
    ({ digest } = debugDigestOf(dispatch.debug_symbols, artifact.file_map));
  } catch (e) {
    return { ok: false, why: `the debug digest cannot be recomputed: ${e.message}` };
  }
  const out = {};
  const fileDigests = {};
  for (const f of Object.values(artifact.file_map)) {
    out[f.path] = f.source;
    fileDigests[f.path] = sha256Hex(f.source);
  }
  // A Noir artifact states its compiler version; its sources are Noir.
  const language = typeof artifact.noir_version === 'string' ? 'noir' : '';
  // The debug information the digest was computed from, as the artifact stores it: a bundle
  // built from this release carries it (`bundleDebugDigestOf`).
  return { ok: true, debugDigest: digest, language, files: out, fileDigests,
    debugSymbols: { public_dispatch: dispatch.debug_symbols }, fileMap: artifact.file_map };
}

/** The npm registry URL of a release's tarball. */
export function registryTarballUrl({ name, version }) {
  const base = name.includes('/') ? name.split('/')[1] : name;
  return `https://registry.npmjs.org/${name}/-/${base}-${version}.tgz`;
}
