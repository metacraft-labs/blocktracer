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
// given and no in-repo build exists, the driver REFUSES before it does anything
// (`publishBinRefusal`): a one-line message naming the path it looked for and
// `--publish-bin`, rather than finding some other publisher or failing only after it has
// fetched, ingested or scanned. A run that will not publish (`--no-publish`,
// `--scan-only`) needs no publisher and is not refused.
//
// tools/chain/publish-invocations-selftest.mjs checks that every driver's
// `--publish-bin` default is `defaultPublishBin()` and that no driver names the
// publisher by its bare name.

import { existsSync } from 'node:fs';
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
 * resolved `--publish-bin` (its default included); `publishes` is false for a run that
 * will not run the publisher at all. Only the default is checked here: a binary the
 * caller named is the caller's statement, and running it reports its own failure. The
 * default that does not exist is never replaced by a PATH lookup.
 */
export function publishBinRefusal(publishBin, { publishes = true } = {}) {
  if (!publishes || publishBin !== IN_REPO_PUBLISH_BIN || existsSync(IN_REPO_PUBLISH_BIN)) return '';
  return `no publisher: the in-repo build ${IN_REPO_PUBLISH_BIN} does not exist; `
    + 'build it (`just chain-range`) or pass --publish-bin <path to bin/blocktracer-publish>';
}
