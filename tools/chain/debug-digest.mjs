#!/usr/bin/env node
// debug-digest.mjs — a source bundle's debug digest, recomputed from what it carries (SEC-962).
//
//   node tools/chain/debug-digest.mjs BUNDLE.json
//
// Prints one JSON object on stdout: `lib/release-rederive.mjs` `bundleDebugDigestOf`'s answer,
// `{ok: true, debugDigest}` or `{ok: false, why}`. The digest is the shared rule's (the runtime's
// `debugDigestOf`, checked against its vector by `release-rederive-selftest.mjs`) over the
// bundle's `debugSymbols.public_dispatch` and `fileMap`, and the bundle's `files` must be exactly
// the file map's. `src/blocktracer/chain/ingest.nim` runs this over every bundle a capture or its
// sidecar offers for a class the source-display rule judges. Exit 0 with an answer, 2 on bad usage.
import { readFileSync } from 'node:fs';
import { bundleDebugDigestOf } from './lib/release-rederive.mjs';

const [path] = process.argv.slice(2);
if (!path) {
  console.error('usage: debug-digest.mjs BUNDLE.json');
  process.exit(2);
}
let bundle;
try {
  bundle = JSON.parse(readFileSync(path, 'utf8'));
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, why: `the bundle cannot be read: ${e.message}` }) + '\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify(bundleDebugDigestOf(bundle)) + '\n');
