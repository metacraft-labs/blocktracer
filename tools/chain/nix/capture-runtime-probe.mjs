#!/usr/bin/env node
// capture-runtime-probe.mjs — DOES THE PACKAGED CAPTURE RUNTIME HAVE WHAT A CAPTURE NEEDS (SEC-962).
//
// Run by the follower's build (`tools/chain/nix/default.nix`, the follower's `postCheck`) under
// the `AZTEC_*` variables the follower's wrapper exports, against the packaged runtime. It asks
// the runtime's OWN code rather than restating it, so the check moves with the pinned revision:
//
//   1. `artifactLoaders()` (replay/tools/artifact_sources.mjs) holds a 6.x loader and, when the
//      caller says the revision installs one, a 5.x loader. The 5.x loader is the stdlib that
//      `orchestration/` installs; without that install every 5.x release is refused as
//      `no-loader-for-release`.
//   2. `AZTEC_AVM_RUNTIME_COMMIT` is the pinned commit, and `runtimeIdentity()`
//      (replay/tools/runtime_identity.mjs) reports it from that variable: a store path has no
//      `.git`, so without it every resolution names its runtime `unknown`.
//   3. `AZTEC_PINNED_RELEASE_FETCHES` is the pinned fetch tree whenever the runtime lists pinned
//      releases (replay/pinned-release-fetches.json), and `pinnedReleaseFetches()` reads every
//      listed release out of it, each with a loader for its major. Without the variable the
//      runtime reads none, silently.
//
// Exits 0 and prints one line per check when all hold; exits 1 naming every one that does not.
//
//   node --experimental-strip-types capture-runtime-probe.mjs --runtime <store path> \
//     --commit <40 hex> --fetches <store path or ""> --orchestration required|absent

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({
  options: {
    runtime: { type: 'string' },
    commit: { type: 'string' },
    fetches: { type: 'string', default: '' },
    orchestration: { type: 'string' },
  },
});
if (!opt.runtime || !/^[0-9a-f]{40}$/.test(opt.commit ?? '')
  || !['required', 'absent'].includes(opt.orchestration)) {
  console.error('usage: capture-runtime-probe.mjs --runtime <dir> --commit <40 hex> '
    + '--fetches <dir or ""> --orchestration required|absent');
  process.exit(2);
}

const failures = [];
const ok = (line) => console.log(`capture-runtime-probe: ok   ${line}`);
const bad = (line) => { failures.push(line); console.error(`capture-runtime-probe: FAIL ${line}`); };
const load = (rel) => import(pathToFileURL(join(opt.runtime, rel)).href);

const sources = await load('replay/tools/artifact_sources.mjs');
const { runtimeIdentity } = await load('replay/tools/runtime_identity.mjs');

// 1. The loaders, one per artifact release major.
const loaders = await sources.artifactLoaders();
if (loaders.byMajor.has(6)) ok('6.x artifact loader present');
else bad(`no 6.x artifact loader: ${loaders.absent[6]}`);
if (opt.orchestration === 'required') {
  if (loaders.byMajor.has(5)) ok(`5.x artifact loader present (${loaders.byMajor.get(5).verifiedWith.name}@`
    + `${loaders.byMajor.get(5).verifiedWith.version}, from orchestration/)`);
  else bad(`no 5.x artifact loader, so every 5.x release is refused as no-loader-for-release: ${loaders.absent[5]}`);
}

// 2. The runtime's identity, from the environment.
const stated = process.env.AZTEC_AVM_RUNTIME_COMMIT;
if (stated !== opt.commit) bad(`AZTEC_AVM_RUNTIME_COMMIT is ${JSON.stringify(stated)}, not the pinned ${opt.commit}`);
const identity = runtimeIdentity();
if (identity.commit === opt.commit && identity.source === 'AZTEC_AVM_RUNTIME_COMMIT') {
  ok(`runtime_identity reports ${identity.commit} from AZTEC_AVM_RUNTIME_COMMIT`);
} else {
  bad(`runtime_identity reports ${JSON.stringify(identity)}, not ${opt.commit} from AZTEC_AVM_RUNTIME_COMMIT`);
}

// 3. The pinned releases, read offline from the fetched tree.
const manifestPath = join(opt.runtime, 'replay/pinned-release-fetches.json');
if (existsSync(manifestPath)) {
  const listed = JSON.parse(readFileSync(manifestPath, 'utf8')).releases ?? [];
  const env = process.env.AZTEC_PINNED_RELEASE_FETCHES;
  if (opt.fetches === '') bad('the runtime lists pinned releases, but the package names no fetched tree for them');
  else if (env !== opt.fetches) bad(`AZTEC_PINNED_RELEASE_FETCHES is ${JSON.stringify(env)}, not ${opt.fetches}`);
  let read = [];
  try {
    read = sources.pinnedReleaseFetches();
  } catch (err) {
    bad(`pinnedReleaseFetches() refused the tree: ${err?.message ?? err}`);
  }
  if (listed.length > 0 && read.length === listed.length) {
    ok(`pinnedReleaseFetches() reads all ${read.length} listed release(s): `
      + read.map((r) => `${r.packageName}@${r.version}`).join(', '));
  } else {
    bad(`pinnedReleaseFetches() read ${read.length} of the ${listed.length} listed release(s)`);
  }
  for (const r of read) {
    const major = Number(/^(\d+)\./.exec(r.version)?.[1]);
    if (!loaders.byMajor.has(major)) bad(`the pinned release ${r.packageName}@${r.version} has no ${major}.x loader`);
  }
}

if (failures.length > 0) {
  console.error(`capture-runtime-probe: ${failures.length} check(s) failed for the runtime at ${opt.runtime}`);
  process.exit(1);
}
