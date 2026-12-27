#!/usr/bin/env node
// remake-redecided-sets.mjs — make a chain's SEALED RE-DECIDED SETS anew, once, so that the site
// delta can take them all together (Chain-Data-Ingestion §6.2 ⑥).
//
//   node tools/chain/remake-redecided-sets.mjs --chain-dir CHAIN --out-dir OUT \
//        --meta-dat-v7 BIN --ct-member-diff BIN [--plan] [SET...]
//
// With no SET, the sets are every CHAIN/redecide/*/ with a SEALED.json, except hist-sample and
// hist-sample-set. One command per chain; it uses no network.
//
// Two things keep the sets from being used as they are:
//
//   * A TRANSACTION IN TWO SETS is two answers to one question, and the site unit refuses it.
//     One answer is kept, by this rule: THE LATER SEAL WINS. An earlier row stays only when it
//     is a trace checked as matching the chain (outcome `replayed`) and the later row has no
//     trace: the later run may have refused it for a reason, but a refusal does not undo a
//     replay that matched. An earlier `divergent` does not beat a later row without a trace.
//     Every case where the earlier row stays is printed with both outcomes and the later reason.
//     The time of a seal is the original one: a set made anew keeps it in `remadeFrom.sealedAt`.
//   * A CONTAINER WITH `meta.dat` 6 is refused by the viewer of the new site, which reads 7 only.
//     Each container is converted with the uploader's tool (`meta-dat-v7`, which leaves a 7 as
//     it is), and `ct-member-diff` then shows, from the files on disk, that the converted file
//     has the same members with the same bytes except meta.dat's version, and decodes it in full.
//     A container that cannot be converted, or whose check fails, is NAMED and its row is left
//     out of the new set, to be recorded again; it is never published as it is.
//
// The input sets are only read; each must match its seal, and none may itself be a set made
// anew. For each input set that keeps a row, a new set OUT/<name>-remade is written: the kept
// rows, their converted containers and sources files (sealed), and the retained bodies of the
// kept rows byte for byte in bodies/ with a BODIES.SHA256SUMS (outside the seal, as in the
// originals; the tick and the re-verify read them before the store). The seal is written last,
// and the set is then read back as the site unit reads it. OUT must lie inside CHAIN, not in
// history/ or site/, with each new set at most three levels below CHAIN.
//
// THE SITE UNIT FINDS EVERY SEALED SET IN THE CHAIN'S DIRECTORY, so a transaction in an
// original and in its new set is in two sets and stops the tick. The originals (and the
// samples) have to leave the chain's directory before the first tick or re-verify: that move is
// the operator's, never this tool's. It may happen only after OUT/remake-report.json says
// "complete": true, which is written last, by the run that made every set.
//
// STOP AND CONTINUE. A run can be stopped at any point and started again with the same
// arguments. Each converted container is recorded in OUT/.work/<set>/<txHash>.json, beside its
// checksum; a later run reuses it when the file still has those bytes. A set already sealed with
// the same input seal is checked and kept. Nothing is ever deleted except a container copy whose
// conversion failed (by its exact path).
//
// --plan: write nothing; print the winners, the cases where an earlier row stays, and the disk
// the new sets need (the bytes of every container and sources file copied).

import { execFile } from 'node:child_process';
import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

import { TRACED_OUTCOMES } from './lib/refusal.mjs';
import { readSealedRedecidedSet, sealRedecidedSet, RedecidedSetRefused } from './lib/redecided-set.mjs';
import { fileDigests } from './lib/replay.mjs';

export const LEFT_OUT_SETS = Object.freeze(['hist-sample', 'hist-sample-set']);
export const REMADE_SUFFIX = '-remade';
const NAME_RE = /^[A-Za-z0-9._-]+$/;
const TX_RE = /^0x[0-9a-fA-F]{64}$/;
/** The longest set name the site unit's report keeps whole. */
export const MAX_NAME = 128;
/** A snapshot.json above this is not taken as a set by the site unit. */
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
export const REPORT_NAME = 'remake-report.json';

const traced = (row) => TRACED_OUTCOMES.includes(row.outcome);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
/** When the answers of a set were sealed; making a set anew decides nothing, so it keeps the time. */
export const sealedAt = ({ set, seal }) => set.remadeFrom?.sealedAt ?? seal.sealedAt;
/** The input's whole seal (every file's checksum and the time), so a set made anew is tied to it. */
const sealFileSha = (dir, name = 'SEALED.json') => sha256(readFileSync(join(dir, name)));
/** The retained body of a transaction: from its own set first, then from any other input set. */
function bodyFor(sets, i, txHash) {
  const name = `${txHash.toLowerCase()}.bin`;
  for (const s of [sets[i], ...sets.filter((_, j) => j !== i)]) {
    const f = join(s.dir, 'bodies', name);
    if (existsSync(f) && statSync(f).isFile()) return f;
  }
  return null;
}
const reasonOf = (row) => row.refusalReason ?? row.reason ?? null;

/** For each txHash, the index in `sets` of the one set whose row is kept, and every case where
 *  an earlier row beat a later one (`keptOlder`). */
export function chooseRows(sets) {
  const times = sets.map((s) => {
    const t = Date.parse(sealedAt(s));
    if (Number.isNaN(t)) throw new RedecidedSetRefused(`${s.dir}: its seal states no time`);
    return t;
  });
  const byTx = new Map();
  sets.forEach((s, i) => {
    const seen = new Set();
    for (const row of s.set.transactions) {
      if (seen.has(row.txHash)) throw new RedecidedSetRefused(`${s.dir}: ${row.txHash} is in it twice`);
      seen.add(row.txHash);
      if (!byTx.has(row.txHash)) byTx.set(row.txHash, []);
      byTx.get(row.txHash).push({ i, row });
    }
  });
  const kept = new Map();
  const keptOlder = [];
  for (const [tx, cands] of byTx) {
    if (cands.length === 1) { kept.set(tx, cands[0].i); continue; }
    for (const c of cands.slice(1)) {
      if (c.row.blockNumber !== cands[0].row.blockNumber || c.row.txIndexInBlock !== cands[0].row.txIndexInBlock) {
        throw new RedecidedSetRefused(`${tx} is at another place in ${sets[c.i].dir} than in ${sets[cands[0].i].dir}`);
      }
    }
    const order = [...cands].sort((a, b) => times[b.i] - times[a.i]);   // latest first
    if (times[order[0].i] === times[order[1].i]) {
      throw new RedecidedSetRefused(`${tx} is in ${sets[order[0].i].dir} and ${sets[order[1].i].dir}, sealed at the same time`);
    }
    let win = order[0];
    if (!traced(win.row)) {
      const replayed = order.slice(1).find((c) => c.row.outcome === 'replayed');
      if (replayed) {
        keptOlder.push({ txHash: tx, kept: { set: basename(sets[replayed.i].dir), outcome: replayed.row.outcome },
          later: { set: basename(sets[win.i].dir), outcome: win.row.outcome, reason: reasonOf(win.row) } });
        win = replayed;
      }
    }
    kept.set(tx, win.i);
  }
  return { kept, keptOlder };
}

/** Where the sets are, and the checks on OUT. */
export function discoverSets(chainDir) {
  const root = join(chainDir, 'redecide');
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !LEFT_OUT_SETS.includes(d.name) && existsSync(join(root, d.name, 'SEALED.json')))
    .map((d) => join(root, d.name)).sort();
}

export function outDirProblem(chainDir, outDir, inputDirs) {
  const chain = realpathSync(chainDir);
  let parent = resolve(outDir);
  while (!existsSync(parent)) parent = resolve(parent, '..');
  const real = join(realpathSync(parent), relative(parent, resolve(outDir)));
  const rel = relative(chain, real);
  if (rel === '' || rel.startsWith('..') || rel.startsWith(sep)) return `${outDir} is not inside the chain's directory ${chain}`;
  const parts = rel.split(sep);
  if (parts[0] === 'history' || parts[0] === 'site') return `${outDir} is in ${parts[0]}/, where the site unit reads no set`;
  for (const d of inputDirs) {
    const r = relative(realpathSync(d), real);
    if (r === '' || !r.startsWith('..')) return `${outDir} is inside the input set ${d}`;
  }
  if (parts.length + 1 > 3) return `${outDir}: a new set would be ${parts.length + 1} levels below the chain's directory; at most 3`;
  return null;
}

function runTool(bin, args) {
  return new Promise((res) => {
    execFile(bin, args, { timeout: 300_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      res({ code: err ? (err.code ?? 1) : 0, out: String(stdout), err: String(stderr) });
    });
  });
}

const lastLine = (s) => String(s).trim().split('\n').slice(-1)[0]?.slice(0, 300) ?? '';

/** Copy, convert and check one traced row's container. Returns the record kept in .work, or
 *  `{ failed: reason }`. */
async function convertOne({ src, out, row, metaDatV7, ctMemberDiff }) {
  const ct = `ct/${row.txHash}.ct`, srcRel = `sources/${row.txHash}.json`;
  const outCt = join(out, ct), outSrc = join(out, srcRel);
  copyFileSync(join(src, ct), outCt, constants.COPYFILE_FICLONE);
  const hasSources = existsSync(join(src, srcRel));
  if (hasSources) copyFileSync(join(src, srcRel), outSrc, constants.COPYFILE_FICLONE);
  const fail = (why) => {
    unlinkSync(outCt);
    if (hasSources && existsSync(outSrc)) unlinkSync(outSrc);
    return { failed: why };
  };
  const conv = await runTool(metaDatV7, [outCt]);
  if (conv.code !== 0) return fail(`meta-dat-v7 exited ${conv.code}: ${lastLine(conv.err || conv.out)}`);
  const from = /already meta\.dat 7/.test(conv.out) ? 7 : /meta\.dat 6 -> 7/.test(conv.out) ? 6 : null;
  if (from === null) return fail(`meta-dat-v7 said neither "6 -> 7" nor "already 7": ${lastLine(conv.out)}`);
  const diff = await runTool(ctMemberDiff, [join(src, ct), outCt]);
  if (diff.code !== 0) return fail(`ct-member-diff exited ${diff.code}: ${lastLine(diff.err || diff.out)}`);
  const m = /identical except meta\.dat (\d+) -> (\d+); decoded: (\d+) paths, (\d+) steps, (\d+) values/.exec(diff.out);
  if (!m || Number(m[1]) !== from || Number(m[2]) !== 7) return fail(`ct-member-diff did not confirm ${from} -> 7: ${lastLine(diff.out)}`);
  const bytes = readFileSync(outCt);
  return {
    txHash: row.txHash, from, steps: Number(m[4]), values: Number(m[5]),
    containerBytes: bytes.length, ...fileDigests(bytes, hasSources ? readFileSync(outSrc) : null),
    original: { containerSha256: sha256(readFileSync(join(src, ct))) },
  };
}

export async function remakeSets({ chainDir, outDir, dirs, metaDatV7, ctMemberDiff, plan = false,
  jobs = 4, say = () => {} }) {
  chainDir = resolve(chainDir); outDir = resolve(outDir);
  const inputs = (dirs?.length ? dirs.map((d) => resolve(d)) : discoverSets(chainDir));
  if (inputs.length === 0) throw new RedecidedSetRefused(`no sealed set below ${chainDir}/redecide`);
  const problem = outDirProblem(chainDir, outDir, inputs);
  if (problem) throw new RedecidedSetRefused(problem);
  if (!plan) {
    for (const [name, bin] of [['--meta-dat-v7', metaDatV7], ['--ct-member-diff', ctMemberDiff]]) {
      if (!bin || !existsSync(bin)) throw new RedecidedSetRefused(`${name}: no such tool ${bin ?? ''}`);
    }
  }
  const names = inputs.map((d) => basename(d));
  if (new Set(names).size !== names.length) throw new RedecidedSetRefused('two sets have the same folder name');
  for (const n of names) {
    if (!NAME_RE.test(n + REMADE_SUFFIX)) throw new RedecidedSetRefused(`${n}: not a name a new set can carry`);
    if ((n + REMADE_SUFFIX).length > MAX_NAME) throw new RedecidedSetRefused(`${n}: a new set's name would be longer than ${MAX_NAME}`);
    if (n.endsWith(REMADE_SUFFIX)) throw new RedecidedSetRefused(`${n} is already a set made anew; give its own inputs`);
  }
  const sets = inputs.map((d) => readSealedRedecidedSet(d));
  for (const s of sets) {
    if (s.set.remadeFrom !== undefined) throw new RedecidedSetRefused(`${s.dir} is a set made anew (it states remadeFrom); a remade set is never remade`);
    for (const t of s.set.transactions) {
      if (!TX_RE.test(String(t.txHash))) throw new RedecidedSetRefused(`${s.dir}: a row's txHash is not a transaction hash`);
    }
  }
  // A report says "complete" only for the run that wrote it: an older one goes before anything is written.
  if (!plan && existsSync(join(outDir, REPORT_NAME))) unlinkSync(join(outDir, REPORT_NAME));
  const chains = new Set(sets.map((s) => s.set.chain));
  if (chains.size !== 1) throw new RedecidedSetRefused(`the sets are of ${chains.size} chains: ${[...chains].join(', ')}`);
  const { kept, keptOlder } = chooseRows(sets);
  for (const k of keptOlder) say({ keptOlder: k });

  const report = { format: 'blocktracer/remake-report@1', complete: false, chain: [...chains][0], sets: [], keptOlder, toRecordAgain: [], plan };
  for (const [i, s] of sets.entries()) {
    const rows = s.set.transactions.filter((t) => kept.get(t.txHash) === i).map((t) => ({ ...t }));
    const newName = names[i] + REMADE_SUFFIX;
    const line = {
      set: names[i], newSet: newName, sealedAt: sealedAt(s), rows: rows.length,
      tracedRows: rows.filter(traced).length, rowsInAnotherSet: s.set.transactions.length - rows.length,
      metaDat6: 0, metaDat7: 0, failed: 0, bytes: 0, bodies: 0,
      recheckedSha256: existsSync(join(s.dir, 'RECHECKED.json')) ? sealFileSha(s.dir, 'RECHECKED.json') : null,
      originalHasBodies: existsSync(join(s.dir, 'bodies')),
    };
    report.sets.push(line);
    if (rows.length === 0) { line.note = 'every row is kept in another set'; say(line); continue; }
    if (plan) {
      for (const r of rows.filter(traced)) {
        line.bytes += statSync(join(s.dir, `ct/${r.txHash}.ct`)).size;
        const sp = join(s.dir, `sources/${r.txHash}.json`);
        if (existsSync(sp)) line.bytes += statSync(sp).size;
      }
      for (const r of rows) {
        const b = bodyFor(sets, i, r.txHash);
        if (b) { line.bodies++; line.bytes += statSync(b).size; }
      }
      say(line); continue;
    }
    const out = join(outDir, newName), work = join(outDir, '.work', newName);
    if (existsSync(join(out, 'SEALED.json'))) {
      const done = readSealedRedecidedSet(out);
      if (done.set.remadeFrom?.sealSha256 !== sealFileSha(s.dir)) {
        throw new RedecidedSetRefused(`${out} is sealed, but from another seal of ${names[i]}; a sealed set is never written over`);
      }
      Object.assign(line, done.set.remadeCounts ?? {}, { resumed: 'already sealed' });
      report.toRecordAgain.push(...(done.set.remadeLeftOut ?? []));
      say(line); continue;
    }
    for (const sub of ['ct', 'sources']) mkdirSync(join(out, sub), { recursive: true });
    mkdirSync(work, { recursive: true });
    const leftOut = [];
    const queue = rows.filter(traced);
    const worker = async () => {
      for (let row = queue.shift(); row; row = queue.shift()) {
        const rec = join(work, `${row.txHash}.json`);
        let r = null;
        if (existsSync(rec)) {
          const prev = JSON.parse(readFileSync(rec, 'utf8'));
          const ctPath = join(out, `ct/${row.txHash}.ct`);
          if (existsSync(ctPath) && sha256(readFileSync(ctPath)) === prev.containerSha256) r = prev;
        }
        if (!r) {
          r = await convertOne({ src: s.dir, out, row, metaDatV7, ctMemberDiff });
          if (!r.failed) writeFileSync(`${rec}.tmp`, JSON.stringify(r) + '\n'), renameSync(`${rec}.tmp`, rec);
        }
        if (r.failed) {
          line.failed++;
          leftOut.push({ txHash: row.txHash, set: names[i], blockNumber: row.blockNumber, reason: r.failed });
          say({ leftOut: leftOut[leftOut.length - 1] });
          continue;
        }
        if (r.from === 6) line.metaDat6++; else line.metaDat7++;
        line.bytes += r.containerBytes;
        delete row.containerSha256; delete row.sourcesSha256;
        Object.assign(row, { containerBytes: r.containerBytes, containerSha256: r.containerSha256 },
          r.sourcesSha256 ? { sourcesSha256: r.sourcesSha256 } : {});
      }
    };
    await Promise.all(Array.from({ length: jobs }, worker));
    const keptRows = rows.filter((r) => !leftOut.some((l) => l.txHash === r.txHash));
    report.toRecordAgain.push(...leftOut);
    // The bodies of the kept rows, byte for byte: the tick and the re-verify read them before
    // the store. They lie outside the seal, as in the originals.
    const bodySums = [];
    for (const r of keptRows) {
      const b = bodyFor(sets, i, r.txHash);
      if (!b) continue;
      const name = `${r.txHash.toLowerCase()}.bin`;
      mkdirSync(join(out, 'bodies'), { recursive: true });
      copyFileSync(b, join(out, 'bodies', name), constants.COPYFILE_FICLONE);
      const bytes = readFileSync(join(out, 'bodies', name));
      if (sha256(bytes) !== sha256(readFileSync(b))) throw new RedecidedSetRefused(`${out}: the copy of ${b} differs from it`);
      bodySums.push(`${sha256(bytes)}  bodies/${name}`);
      line.bodies++; line.bytes += bytes.length;
    }
    if (bodySums.length) writeFileSync(join(out, 'BODIES.SHA256SUMS'), bodySums.sort().join('\n') + '\n');
    const counts = { metaDat6: line.metaDat6, metaDat7: line.metaDat7, failed: line.failed, bytes: line.bytes, bodies: line.bodies,
      rows: keptRows.length, tracedRows: keptRows.filter(traced).length, rowsInAnotherSet: line.rowsInAnotherSet };
    Object.assign(line, counts);
    if (keptRows.length === 0) { line.note = 'every kept row was left out'; say(line); continue; }
    writeFileSync(join(out, 'snapshot.json'), JSON.stringify({
      ...s.set, transactions: keptRows,
      remadeFrom: { set: names[i], sha256: s.seal.sha256, sealSha256: sealFileSha(s.dir), sealedAt: sealedAt(s) },
      remadeCounts: counts, remadeLeftOut: leftOut,
    }, null, 1) + '\n');
    if (statSync(join(out, 'snapshot.json')).size > MAX_SNAPSHOT_BYTES) {
      throw new RedecidedSetRefused(`${out}/snapshot.json is above ${MAX_SNAPSHOT_BYTES} bytes; the site unit would not take it as a set`);
    }
    sealRedecidedSet(out);
    // Read back as the site unit reads it, and hold it to the rows' own rule: a sources file
    // present = its digest stated, absent = no digest.
    const back = readSealedRedecidedSet(out);
    for (const t of back.set.transactions.filter(traced)) {
      const has = existsSync(join(out, `sources/${t.txHash}.json`));
      if (has !== (t.sourcesSha256 !== undefined) || !t.containerSha256) {
        throw new RedecidedSetRefused(`${out}: ${t.txHash} states ${t.sourcesSha256 ? 'a' : 'no'} sources digest with ${has ? 'a' : 'no'} sources file`);
      }
    }
    line.sealed = true;
    say(line);
  }
  if (!plan) {
    // LAST, and only now "complete": the originals may leave the chain's directory after this.
    report.complete = true;
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `${REPORT_NAME}.tmp`), JSON.stringify(report, null, 1) + '\n');
    renameSync(join(outDir, `${REPORT_NAME}.tmp`), join(outDir, REPORT_NAME));
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rest = process.argv.slice(2);
  const take = (name) => { const i = rest.indexOf(name); return i < 0 ? undefined : rest.splice(i, 2)[1]; };
  const flag = (name) => { const i = rest.indexOf(name); if (i < 0) return false; rest.splice(i, 1); return true; };
  const chainDir = take('--chain-dir'), outDir = take('--out-dir');
  const metaDatV7 = take('--meta-dat-v7') ?? process.env.CT_META_DAT_V7;
  const ctMemberDiff = take('--ct-member-diff') ?? process.env.CT_MEMBER_DIFF;
  const jobs = Number(take('--jobs') ?? 4);
  const plan = flag('--plan');
  if (!chainDir || !outDir || rest.some((a) => a.startsWith('--')) || !(jobs >= 1)) {
    console.error('usage: remake-redecided-sets.mjs --chain-dir CHAIN --out-dir OUT --meta-dat-v7 BIN --ct-member-diff BIN [--jobs N] [--plan] [SET...]');
    process.exit(2);
  }
  try {
    const t0 = Date.now();
    const report = await remakeSets({ chainDir, outDir, dirs: rest, metaDatV7, ctMemberDiff, plan, jobs,
      say: (l) => console.log(JSON.stringify(l)) });
    const sum = (k) => report.sets.reduce((n, l) => n + (l[k] ?? 0), 0);
    console.log(JSON.stringify({ done: true, plan, chain: report.chain, sets: report.sets.length,
      rows: sum('rows'), tracedRows: sum('tracedRows'), rowsInAnotherSet: sum('rowsInAnotherSet'),
      metaDat6: sum('metaDat6'), metaDat7: sum('metaDat7'), bodies: sum('bodies'), leftOut: report.toRecordAgain.length,
      keptOlder: report.keptOlder.length, bytes: sum('bytes'), seconds: Math.round((Date.now() - t0) / 1000) }));
  } catch (e) {
    console.error(`remake-redecided-sets: ${e.name}: ${e.message}`);
    process.exit(1);
  }
}
