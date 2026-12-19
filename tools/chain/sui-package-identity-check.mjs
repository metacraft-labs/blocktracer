#!/usr/bin/env node
// sui-package-identity-check.mjs — the package identities `lib/sui-packages.mjs` decodes
// out of a capture's object bytes, compared with what Sui's GraphQL service reports for the
// same package versions.
//
//   node tools/chain/sui-package-identity-check.mjs            # offline: re-check the reading
//   node tools/chain/sui-package-identity-check.mjs --record   # ask GraphQL, write the reading
//   node tools/chain/sui-package-identity-check.mjs --record-entered --deployed-commit SHA [--site URL]
//                                    # read the served tree's executed modules, write them
//
// ── WHY A SECOND READER ───────────────────────────────────────────────────────────────
//
// The decoder reads Sui's `Object` BCS and the Move binary format by hand. A decoder that
// is wrong in a way it agrees with itself about — a field read in the wrong order, the
// original id taken from the wrong place — would round-trip its own output forever. The
// GraphQL service computes the same facts from its own index: per module name its bytes,
// the linkage table, the type-origin table, and (as `packageAt(version: 1)`) the original
// id. So the reading compares the two for a handful of packages the committed transcripts
// hold, chosen to cover each shape that matters:
//
//   - a system package (0x1 and 0x2), upgraded in place: original id = storage id at a
//     version above 1;
//   - two upgraded ordinary packages, original id ≠ storage id: 0x04e2…@2 (original
//     0x8d97…, version 1 is in the same transcript) and 0xa5b1…@9 (original 0x978f…,
//     whose linkage table links 0x8d97… to 0x04e2…@2);
//   - an ordinary package never upgraded, 0x9f6d…@1.
//
// Asked with `--record`, it reads GraphQL (about two requests per package, paced) and
// writes `measurements/sui-package-identity.json`. Without it, it decodes the transcripts
// again and compares with the committed reading, with no network:
// `sui-producer-selftest.mjs` §9 runs the same comparison.
//
// ── THE EXECUTED RECORD, FOR THE SAME WINDOWS ─────────────────────────────────────────
//
// Which packages a transaction ENTERED is a fact of its trace, and the containers are not
// committed. The tree the site serves for Sui is produced, in the Nix sandbox, from exactly
// these transcripts (`tools/chain/nix/sui.nix`), and its debug page for a transaction lists
// the module disassemblies its source bundle carries — which the producer restricts to the
// modules a step landed in (`produce-sui-snapshot.mjs`, "Only the modules a step lands in
// are published"). `--record-entered` reads that list for every transaction the
// transcripts replayed and writes `measurements/sui-entered-modules.json`, so
// `enteredPackages` is exercised offline on a real executed record. It is a stand-in for the
// trace's frames, not a second reader: the served list is the trace's own step→path record
// passed through, so it says which modules ran and nothing the trace does not. The reading
// names when it was taken and the commit the served tree was built from (`--deployed-commit`;
// the site exposes no build id). A module entered only
// through a native function has no step and is not listed; every such module the
// committed windows reach is in 0x2, which every traced transaction steps into anyway.
//
// Exit status: 0 every package agrees, 1 one disagrees, 2 no committed reading.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { graphql, graphqlUrlFor } from './lib/sui-graphql.mjs';
import {
  compareFacts, graphqlPackageFacts, packageFacts, packagesFromTranscript,
} from './lib/sui-packages.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const READING_FORMAT = 'blocktracer/sui-package-identity-check@1';
export const READING = join(HERE, 'measurements', 'sui-package-identity.json');
export const ENTERED = join(HERE, 'measurements', 'sui-entered-modules.json');
export const ENTERED_FORMAT = 'blocktracer/sui-entered-modules@1';
export const TRANSCRIPTS = join(HERE, '..', '..', 'fixtures', 'chain-inputs', 'sui-mainnet');

/** The packages compared: `[window, storage id, version, why]`. */
export const COMPARED = Object.freeze([
  ['28845372-28845373', '0x2', 18, 'system package (Sui framework), upgraded in place'],
  ['336000001', '0x1', 25, 'system package (Move stdlib), upgraded in place'],
  ['28845372-28845373', '0x04e20ddf36af412a4096f9014f4a565af9e812db9a05cc40254846cf6ed0ad91', 2,
   'upgraded package: original id is version 1, in the same transcript'],
  ['336000001', '0xa5b1b7a4cc8a765b422f41b8cfbc43553574f5731abdfa038df8d3cce09efec9', 9,
   'upgraded package whose linkage table links another upgraded one'],
  ['336000001', '0x9f6de0f9c1333cecfafed4fd51ecf445d237a6295bd6ae88754821c8f8189789', 1,
   'package never upgraded'],
]);

/** The decoded identity of one compared package, from its window's transcript. */
export function decodedFor(window, id, version, cache = new Map()) {
  if (!cache.has(window)) cache.set(window, packagesFromTranscript(join(TRANSCRIPTS, window)));
  const norm = `0x${id.replace(/^0x/, '').padStart(64, '0')}`;
  const p = (cache.get(window).get(norm) ?? []).find((x) => x.version === version);
  if (p === undefined) throw new Error(`${window} holds no package ${norm}@${version}`);
  return p;
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function reportedFor(url, id, version) {
  const modules = [];
  let after = null;
  let object = null;
  for (let page = 0; page < 10; page++) {
    const data = await graphql(url, `query($a: SuiAddress!, $v: UInt53!, $after: String) {
      object(address: $a, version: $v) { address version asMovePackage {
        modules(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { name bytes } }
        linkage { originalId upgradedId version }
        typeOrigins { module struct definingId }
        packageAt(version: 1) { address } } } }`, { a: id, v: version, after });
    await pause(700);
    if (data.object?.asMovePackage == null) throw new Error(`GraphQL has no package ${id}@${version}`);
    object ??= data.object;
    const m = data.object.asMovePackage.modules;
    modules.push(...m.nodes);
    if (!m.pageInfo.hasNextPage) {
      return graphqlPackageFacts({ object, modules,
                                   originalId: object.asMovePackage.packageAt.address });
    }
    after = m.pageInfo.endCursor;
  }
  throw new Error(`${id}@${version}: more than ten pages of modules`);
}

/** Every transaction a window's transcript replayed (`Query.transaction` reads), in order. */
export function replayedDigests(window) {
  const dir = join(TRANSCRIPTS, window, 'calls');
  return readdirSync(dir).filter((f) => f.startsWith('Query.transaction.')).sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')).request.variables.digest);
}

/** The replay-directory module paths a served debug page names, sorted and unique. */
export const modulePathsIn = (html) => [...new Set(
  html.match(/0x[0-9a-f]{1,64}\/bytecode\/[A-Za-z_][A-Za-z0-9_]*\.mvb/g) ?? [])].sort();

async function recordEntered(site, deployedCommit) {
  // The site exposes no build id, so the reader names the commit the served tree was built
  // from; a reading that cannot say which tree it read is not one a later check can trust.
  if (!/^[0-9a-f]{40}$/.test(deployedCommit ?? '')) {
    throw new Error('--record-entered needs --deployed-commit <40-hex sha>: the commit the '
      + 'served tree was built from (for staging, the staging branch tip r2-staging.yml published)');
  }
  const windows = [...new Set(COMPARED.map(([w]) => w))].sort();
  const transactions = [];
  for (const window of windows) {
    for (const digest of replayedDigests(window)) {
      const res = await fetch(`${site}/sui/tx/${digest}`);
      if (!res.ok) throw new Error(`${site}/sui/tx/${digest}: HTTP ${res.status}`);
      transactions.push({ digest, window, steppedModules: modulePathsIn(await res.text()) });
      await pause(500);
    }
  }
  writeFileSync(ENTERED, `${JSON.stringify({
    format: ENTERED_FORMAT,
    measuredAt: new Date().toISOString(),
    site,
    deployedCommit,
    deployedCommitBasis: 'named by the reader: the site exposes no build id',
    standsInFor: 'the trace\'s frames: the containers are not committed. The producer publishes '
      + 'the path-table entries a step\'s path_id names, so this is the trace\'s own record of the '
      + 'modules it stepped into, passed through the served tree',
    cannotShow: 'a module entered only through a native function (it has no step), and a frame\'s '
      + 'version_id / module.address pair as the recorder writes it (a path carries the storage id '
      + 'only)',
    method: 'per transaction the transcript replayed, the 0x<storage id>/bytecode/<module>.mvb '
      + 'paths its served debug page names: the modules its published source bundle carries, '
      + 'which are the modules a step of its trace landed in',
    transactions,
  }, null, 1)}\n`);
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--record-entered')) {
    const i = argv.indexOf('--site');
    const c = argv.indexOf('--deployed-commit');
    return recordEntered(i >= 0 ? argv[i + 1] : 'https://staging.blocktracer.org',
                         c >= 0 ? argv[c + 1] : null);
  }
  const record = argv.includes('--record');
  const cache = new Map();
  if (record) {
    const url = graphqlUrlFor('mainnet');
    const packages = [];
    for (const [window, id, version, why] of COMPARED) {
      const decoded = packageFacts(decodedFor(window, id, version, cache));
      const reported = await reportedFor(url, decoded.storageId, version);
      const disagreements = compareFacts(decoded, reported);
      packages.push({ window, why, reported, agrees: disagreements.length === 0, disagreements });
      console.error(`${decoded.storageId}@${version}: ${disagreements.length === 0 ? 'agrees'
        : disagreements.join('; ')}`);
    }
    writeFileSync(READING, `${JSON.stringify({
      format: READING_FORMAT,
      measuredAt: new Date().toISOString(),
      endpoint: url,
      method: 'object(address, version) { asMovePackage { modules { name bytes } linkage '
        + 'typeOrigins packageAt(version: 1) { address } } }, compared with the identity '
        + 'lib/sui-packages.mjs decodes from the committed transcript\'s objectBcs',
      packages,
    }, null, 1)}\n`);
    return packages.every((p) => p.agrees) ? 0 : 1;
  }
  if (!existsSync(READING)) { console.error(`no committed reading at ${READING}`); return 2; }
  const reading = JSON.parse(readFileSync(READING, 'utf8'));
  let bad = 0;
  for (const p of reading.packages) {
    const d = compareFacts(packageFacts(decodedFor(p.window, p.reported.storageId,
                                                   p.reported.version, cache)), p.reported);
    if (d.length) bad++;
    console.error(`${p.reported.storageId}@${p.reported.version}: ${d.length ? d.join('; ') : 'agrees'}`);
  }
  return bad ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });
}
