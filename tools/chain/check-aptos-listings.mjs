#!/usr/bin/env node
// check-aptos-listings.mjs — is every disassembly an Aptos snapshot tree shows made from the chain's bytes?
//
//   node tools/chain/check-aptos-listings.mjs TREE --transcript DIR --aptos PATH
//
// A module without proved source is shown as its disassembly, and the ingest publishes that
// text with no rebuild record (Source-Resolution.md §4.3). So the text has to be the
// disassembler's own output for the module bytes the chain held, and nothing a package's
// author published. For every bundle of the tree whose shape is `disassembly` this
//
//   * takes the module's bytes from the REST transcript the capture read, by the bundle's code
//     hash (the SHA-256 of those bytes), never from the capture's own files, and requires that
//     the chain answered with them for the bundle's own address;
//   * disassembles them again with the pinned `aptos`, alone in an empty directory, so
//     that nothing beside them can take part;
//   * requires the published text to be that output, byte for byte (control characters pictured,
//     as the producer does), at `<address>/bytecode/<module>.mv.masm`.
//
// `nix build .#aptos-capture-tree` runs it on the tree it installs. It fails, naming why, on any
// other listing, and on a tree that shows none, where it would have measured nothing.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bodyPath, decodeBody } from './aptos-rest-transcript.mjs';
import { pictureControlChars } from './lib/producer-runtime.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** An address without the leading zeros a REST path may or may not write. */
const canonicalAddress = (a) => String(a).toLowerCase().replace(/^0x0*(?=[0-9a-f])/, '0x');

/** Every module the transcript answered with, by the SHA-256 of its bytes. */
export function transcriptModules(transcript) {
  const found = new Map();
  for (const f of readdirSync(join(transcript, 'calls')).sort()) {
    const call = JSON.parse(readFileSync(join(transcript, 'calls', f), 'utf8'));
    const m = /^\/v1\/accounts\/(0x[0-9a-f]+)\/module\/([A-Za-z0-9_$]+)\?/.exec(call.request?.path ?? '');
    if (!m || call.status !== 200) continue;
    const body = decodeBody(readFileSync(bodyPath(transcript, call.body), 'utf8'));
    if (sha256(body) !== call.body) throw new Error(`the transcript's body ${call.body} is not its own SHA-256`);
    const hex = JSON.parse(body.toString('utf8')).bytecode;
    if (typeof hex !== 'string' || !/^0x([0-9a-f]{2})+$/.test(hex)) continue;
    const bytes = Buffer.from(hex.slice(2), 'hex');
    const hash = sha256(bytes);
    if (!found.has(hash)) found.set(hash, { module: m[2], bytes, addresses: new Set() });
    found.get(hash).addresses.add(canonicalAddress(m[1]));
  }
  return found;
}

/** What `aptos move disassemble` says of `bytes`, alone in a directory of its own. */
export function disassembleWith(aptos) {
  return ({ module, bytes }) => {
    const dir = mkdtempSync(join(tmpdir(), 'aptos-listing-'));
    try {
      writeFileSync(join(dir, `${module}.mv`), bytes);
      execFileSync(aptos, ['move', 'disassemble', '--assume-yes', '--bytecode-path', join(dir, `${module}.mv`)],
        { stdio: ['ignore', 'pipe', 'pipe'], env: { HOME: dir, PATH: '', APTOS_DISABLE_TELEMETRY: 'true' } });
      const out = readdirSync(dir).filter((f) => f !== `${module}.mv`);
      if (out.length !== 1) throw new Error(`aptos wrote ${out.length} files for ${module}: ${out.join(', ')}`);
      return readFileSync(join(dir, out[0]), 'utf8');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

/** The problems of the tree at `root` (empty when it passes), and how many listings it compared. */
export function checkListings(root, modules, disassemble) {
  const problems = [];
  const made = new Map();
  let listings = 0;
  const snap = JSON.parse(readFileSync(join(root, 'snapshot.json'), 'utf8'));
  for (const row of snap.transactions ?? []) {
    // A row that names no file has the ingest read this one.
    const file = row.sourceBundles || `sources/${row.txHash}.json`;
    if (!existsSync(join(root, file))) {
      if (row.sourceBundles) problems.push(`${file}: transaction ${row.txHash} names it, and the tree does not hold it`);
      continue;
    }
    const doc = JSON.parse(readFileSync(join(root, file), 'utf8'));
    for (const b of doc.bundles ?? []) {
      if (b.shape !== 'disassembly') continue;
      listings++;
      const where = `${file}: the disassembly of ${b.address} (code ${b.codeHash})`;
      const hash = String(b.codeHash ?? '').replace(/^0x/, '');
      const chain = modules.get(hash);
      if (!chain) { problems.push(`${where}: the chain's answers hold no module of that code hash`); continue; }
      if (!chain.addresses.has(canonicalAddress(b.address))) {
        problems.push(`${where}: the chain answered with that code for another address`);
        continue;
      }
      const shown = Object.entries(b.files ?? {});
      const path = `${b.address}/bytecode/${chain.module}.mv.masm`;
      if (shown.length !== 1 || shown[0][0] !== path) {
        problems.push(`${where}: it shows ${shown.map(([p]) => p).join(', ') || 'no file'}, not ${path} alone`);
        continue;
      }
      if (!made.has(hash)) made.set(hash, pictureControlChars(disassemble(chain)));
      if (shown[0][1] !== made.get(hash)) {
        problems.push(`${where}: its text is not what the disassembler makes of the chain's bytes`);
      }
    }
  }
  if (listings === 0) problems.push('the tree shows no disassembly, so nothing was compared');
  return { problems, listings, modules: made.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, ...rest] = process.argv.slice(2);
  const arg = (name) => { const i = rest.indexOf(`--${name}`); return i < 0 ? null : rest[i + 1]; };
  const transcript = arg('transcript');
  const aptos = arg('aptos');
  if (!root || !transcript || !aptos || !existsSync(aptos)) {
    console.error('usage: check-aptos-listings.mjs TREE --transcript DIR --aptos PATH');
    process.exit(2);
  }
  const r = checkListings(resolve(root), transcriptModules(resolve(transcript)), disassembleWith(aptos));
  for (const p of r.problems) console.error(`check-aptos-listings: ${p}`);
  if (r.problems.length > 0) process.exit(1);
  console.log(`check-aptos-listings: ${r.listings} published disassembly bundle(s) of ${r.modules} module(s), `
    + 'each the disassembler\'s own output for the chain\'s bytes');
}
