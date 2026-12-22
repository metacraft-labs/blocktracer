#!/usr/bin/env node
// Print a tree's identity (Publishing-And-Caching §7.1): `sha256:` over its sorted
// tree-relative keys, one line `KEY\tSHA256-OF-BYTES\n` each, as
// `check-served-trees.mjs` computes it (`treeIdentity`). The withheld-objects lister writes
// the staged live copy's and the upload's identity into its listing, and the deploy that
// uses the listing as its excuse recomputes both from the trees it reads and is refused
// unless they match. This tool only prints an identity, for an operator to read.
//
//   node tools/chain/tree-identity.mjs DIR
//
// Reads DIR only. Exit 0 with the identity on stdout; 2 on a usage error or an unreadable
// tree (a symbolic link or any other non-file in it included).

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { treeIdentity } from './check-served-trees.mjs';

export function main(argv = process.argv.slice(2)) {
  if (argv.length !== 1) { console.error('usage: tree-identity.mjs DIR'); return 2; }
  try { console.log(treeIdentity(argv[0])); } catch (e) {
    console.error(`tree-identity: ${e.message}`);
    return 2;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
