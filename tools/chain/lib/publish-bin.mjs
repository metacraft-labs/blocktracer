// The publisher a chain driver runs when it is given no `--publish-bin` (SEC-962).
//
// `blocktracer-publish` switches a chain only behind its own in-process container scan
// (Static-Site-Architecture §2.1a), so WHICH binary a driver runs decides which scan
// guards the publish. A bare `blocktracer-publish` is whatever the caller's PATH
// resolves first: an older install, a build of another checkout, or a stand-in. So no
// driver defaults to a PATH lookup. The default is the in-repo build, the binary
// `just chain-range` compiles from this checkout's `src/blocktracer_publish.nim` at the
// repository root. A host that runs the packaged publisher (`nix build .#site-publisher`,
// `bin/blocktracer-publish`) passes that path as `--publish-bin`; where neither is
// given, or the one given, is not an existing executable file, the driver REFUSES before it
// does anything (`publishBinRefusal`): one line naming the path and `--publish-bin`, rather
// than finding some other publisher or failing only after it has fetched, ingested or
// scanned. A run that will not publish (`--no-publish`, `--scan-only`) needs no publisher
// and is not refused.
//
// tools/chain/publish-invocations-selftest.mjs checks that every driver's
// `--publish-bin` default is `defaultPublishBin()` and that no driver names the
// publisher by its bare name.

import { createHash } from 'node:crypto';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository root: this file is `tools/chain/lib/publish-bin.mjs`. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The in-repo build's path, absolute (so no PATH lookup can stand in for it). */
export const IN_REPO_PUBLISH_BIN = join(REPO, 'blocktracer-publish');

/** The `--publish-bin` default of every chain driver: the in-repo build. */
export function defaultPublishBin() {
  return IN_REPO_PUBLISH_BIN;
}

/**
 * Why a driver must refuse to start, or `''` when it may. `publishBin` is the driver's
 * effective `--publish-bin` (the default or the one given); `publishes` is false for a run
 * that will not run the publisher at all. A publisher that is not an existing executable
 * file is refused before the driver fetches, ingests or scans anything, and is never
 * replaced by a PATH lookup.
 */
export function publishBinRefusal(publishBin, { publishes = true } = {}) {
  if (!publishes) return '';
  try {
    if (statSync(publishBin).isFile()) {
      accessSync(publishBin, constants.X_OK);
      return '';
    }
  } catch { /* missing, or not executable: refused below */ }
  return `no publisher at ${publishBin}: build it (just chain-range builds it) or pass --publish-bin`;
}

/**
 * The ledger's record of one binary a run used (`ingestBin`, `publishBin`): `{<name>Digest}`,
 * the first 16 hex digits of the file's sha256, or, when the file cannot be read,
 * `{<name>Digest: null, <name>Missing: true}`. A missing binary is recorded as ABSENT and never
 * as the empty digest `''`, which a reader would compare as just another build. The drivers'
 * code-version block (`ingest-range.mjs`, `eth-ingest-range.mjs`) records both binaries
 * through this.
 */
export function binDigestFields(name, path) {
  try {
    return { [`${name}Digest`]: createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16) };
  } catch {
    return { [`${name}Digest`]: null, [`${name}Missing`]: true };
  }
}
