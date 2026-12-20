#!/usr/bin/env node
// rederive-class.mjs — one class's source, re-derived from the release that pins it (SEC-962).
//
//   node tools/chain/rederive-class.mjs --name <pkg> --version <v> --integrity <sha512-…> \
//     --contract <ArtifactName> (--tarball <path> | --fetch)
//
// Prints one JSON object on stdout: `lib/release-rederive.mjs` `rederiveFromRelease`'s answer,
// `{ok: true, debugDigest, files, fileDigests}` or `{ok: false, why}`. `--tarball` reads the
// release from a file; `--fetch` downloads it from the npm registry. Either way the bytes are
// checked against `--integrity`, which the caller takes from tools/chain/source-display.json.
// `src/blocktracer/chain/ingest.nim` runs this when a generation would name a served bundle in
// its own pointer (Static-Site-Architecture.md §2.1a). Exit 0 with an answer, 2 on bad usage.
import { readFileSync } from 'node:fs';
import { rederiveFromRelease, registryTarballUrl } from './lib/release-rederive.mjs';

const argv = process.argv.slice(2);
const arg = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const release = { name: arg('name'), version: arg('version'), integrity: arg('integrity') };
const contract = arg('contract');
const tarball = arg('tarball');
const fetchIt = argv.includes('--fetch');
if (!release.name || !release.version || !release.integrity || !contract || (!tarball && !fetchIt)) {
  console.error('usage: rederive-class.mjs --name N --version V --integrity I --contract C '
    + '(--tarball PATH | --fetch)');
  process.exit(2);
}
const fetchRelease = tarball
  ? async () => readFileSync(tarball)
  : async (r) => {
    const res = await fetch(registryTarballUrl(r));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
process.stdout.write(JSON.stringify(await rederiveFromRelease(release, contract, fetchRelease)) + '\n');
