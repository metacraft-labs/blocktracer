#!/usr/bin/env node
// remake-redecided-sets.mjs — make a chain's SEALED RE-DECIDED SETS anew, once, so that the site
// delta can take them all together (Chain-Data-Ingestion §6.2 ⑥).
//
//   node tools/chain/remake-redecided-sets.mjs --chain-dir CHAIN --out-dir OUT \
//        --meta-dat-v7 BIN --ct-member-diff BIN --leave-out FILE [--jobs N] [--plan] [SET...]
//   node tools/chain/remake-redecided-sets.mjs --chain-dir CHAIN --out-dir OUT --leave-out FILE --check
//
// --leave-out names the file of the rows that go into no new set (see parseLeaveOut). Every command
// line needs it, so a list that was forgotten is not taken for a chain that has none. The word
// `none` in place of FILE says that no row is left out; an empty file is refused.
//
// --check reads a finished OUT against its report and the inputs, and writes nothing (see
// checkRemade below).
//
// With no SET, the sets are every CHAIN/redecide/*/ with a SEALED.json, except hist-sample and
// hist-sample-set. One command per chain; it uses no network.
//
// Two things keep the sets from being used as they are:
//
//   * A TRANSACTION IN TWO SETS is two answers to one question, and the site unit refuses it.
//     One answer is kept, by this rule: THE LATER SEAL WINS. An earlier row stays only when it
//     is a trace checked as matching the chain (outcome `replayed`) and the later row is not:
//     the later run may have refused it or diverged, but that does not undo a replay that
//     matched. An earlier `divergent` never beats a later row. Every case where an earlier row
//     stays is printed with both outcomes, the later reason, and every later row it beat.
//     The time of a seal is the original one: a set made anew keeps it in `remadeFrom.sealedAt`.
//   * A CONTAINER WITH `meta.dat` 6 is refused by the viewer of the new site, which reads 7 only.
//     Each container is converted with the uploader's tool (`meta-dat-v7`, which leaves a 7 as
//     it is), and `ct-member-diff` then shows, from the files on disk, that the converted file
//     has the same members with the same bytes except meta.dat's version, and decodes it in full.
//     A container either tool REFUSES (exit 1 with its own "<file>: <reason>" line) is NAMED and
//     its row is left out of the new set, to be recorded again; it is never published as it is.
//     Any other end of a tool (a signal, the timeout, a tool that cannot start, an unhandled
//     exception such as a full disk, an answer without the expected line) STOPS the run before
//     that set is sealed: it says nothing about the container, and a rerun converts it.
//
// --leave-out FILE names rows that go into no new set: rows of a block that a reorganisation
// replaced, or at a place where the chain does not have the transaction. The site delta refuses a
// WHOLE set for one row that matches no published row. One row per line, `txHash<TAB>block<TAB>why`.
// A row is left out only at the block the line names, before the rule above chooses; the other
// rows of that block stay. A line that no input set answers, a repeated line and an empty file
// are refused: the list was then made from something else. The report and each new set name the
// rows, apart from the ones to be recorded again.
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
// arguments. Each converted container is kept in OUT/.work/<input seal>/, named by the input
// set's whole SEALED.json, so a resealed input never reuses a conversion made from other bytes.
// Each new set's folder is assembled afresh from that cache and the inputs until it is sealed; a
// sealed one is kept only when it was made from the same input list and holds the same rows,
// and is checked again as when it was made. Otherwise the run stops and names it: a sealed set
// is never written over or removed. Before the report says "complete", every sealed set in OUT
// must be one this run expects, and each transaction must be in one of them only. The only
// things removed are this tool's own: an unsealed set folder it is about to assemble again, a
// part-converted container, and the previous report — each by its exact path.
//
// --plan: write nothing; print the winners, the cases where an earlier row stays, and the disk
// the new sets need (the bytes of every container, sources file and body copied).

import { execFile } from 'node:child_process';
import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

import { TRACED_OUTCOMES } from './lib/refusal.mjs';
import { readSealedRedecidedSet, sealRedecidedSet, RedecidedSetRefused } from './lib/redecided-set.mjs';
import { fileDigests } from './lib/replay.mjs';
import { assertPublishableProvenance, publishableProblems } from './lib/publishable.mjs';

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
/** The rows of a --leave-out file: `[{ txHash, blockNumber, why }]`. */
export function parseLeaveOut(text) {
  const rows = [], seen = new Set();
  for (const [i, line] of text.split('\n').entries()) {
    if (line === '') continue;
    const [txHash, block, why = '', ...more] = line.split('\t');
    if (!TX_RE.test(txHash) || !/^[1-9][0-9]*$/.test(block ?? '') || why === '' || more.length) {
      throw new RedecidedSetRefused(`--leave-out line ${i + 1} is not "txHash<TAB>block<TAB>why"`);
    }
    const row = { txHash: txHash.toLowerCase(), blockNumber: Number(block), why };
    if (seen.has(rowKey(row))) throw new RedecidedSetRefused(`--leave-out names ${txHash} at block ${block} twice`);
    seen.add(rowKey(row)); rows.push(row);
  }
  if (rows.length === 0) throw new RedecidedSetRefused('--leave-out names no row');
  return rows;
}
const rowKey = (t) => `${t.blockNumber}/${String(t.txHash).toLowerCase()}`;

/** The sets without the listed rows, each with what was taken from it (`listed`). Every listed
 *  row must be in at least one set at that block. */
export function withoutListed(sets, list) {
  const why = new Map(list.map((t) => [rowKey(t), t.why]));
  const met = new Set();
  const out = sets.map((s) => {
    const listed = [];
    const transactions = s.set.transactions.filter((t) => {
      const k = rowKey(t);
      if (!why.has(k)) return true;
      met.add(k);
      listed.push({ txHash: t.txHash, set: basename(s.dir), blockNumber: t.blockNumber, outcome: t.outcome, why: why.get(k) });
      return false;
    });
    return { ...s, set: { ...s.set, transactions }, listed };
  });
  const unmet = list.filter((t) => !met.has(rowKey(t)));
  if (unmet.length) {
    throw new RedecidedSetRefused(`--leave-out names ${unmet.length} row(s) that no input set holds at that block, first ${unmet[0].txHash} at ${unmet[0].blockNumber}`);
  }
  return out;
}

const reasonOf = (row) => row.refusalReason ?? row.reason ?? null;

/** For each txHash, the index in `sets` of the one set whose row is kept, and every case where
 *  an earlier row beat a later one (`keptOlder`, naming every later row it beat). The latest
 *  row wins unless it is not `replayed` and an earlier one is: then the latest earlier replay. */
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
    if (win.row.outcome !== 'replayed') {
      const at = order.findIndex((c) => c.row.outcome === 'replayed');   // the latest replay, if any
      if (at > 0) {
        const replayed = order[at];
        const passedOver = order.slice(0, at).map((c) => ({ set: basename(sets[c.i].dir), outcome: c.row.outcome, reason: reasonOf(c.row) }));
        keptOlder.push({ txHash: tx, kept: { set: basename(sets[replayed.i].dir), outcome: replayed.row.outcome },
          later: passedOver[0], passedOver });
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

/** A given SET must be a sealed set directly in CHAIN/redecide, and not a sample. */
export function inputProblem(chainDir, dir) {
  const root = realpathSync(join(chainDir, 'redecide'));
  if (lstatSync(dir).isSymbolicLink()) return `${dir} is a symbolic link`;
  const real = realpathSync(dir);
  if (relative(root, real) !== basename(real)) return `${dir} is not a set directly in ${root}`;
  if (LEFT_OUT_SETS.includes(basename(real))) return `${dir} is a sample, which is never made anew`;
  if (!existsSync(join(real, 'SEALED.json'))) return `${dir} holds no SEALED.json`;
  return null;
}

/** A path from CHAIN to `p` that passes through a symbolic link, or null. */
function linkOnTheWay(chain, p) {
  let cur = chain;
  for (const part of relative(chain, p).split(sep).filter(Boolean)) {
    cur = join(cur, part);
    if (!existsSync(cur) && !isLink(cur)) return null;
    if (isLink(cur)) return cur;
  }
  return null;
}
const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

export function outDirProblem(chainDir, outDir, inputDirs) {
  const chain = realpathSync(chainDir);
  const link = linkOnTheWay(chain, join(chain, relative(chain, resolve(outDir))));
  if (link) return `${link} is a symbolic link; the new sets are written through no link`;
  if (resolve(outDir) === join(chain, 'redecide') || resolve(outDir) === resolve(chainDir, 'redecide')) {
    return `${outDir} is the sets' own folder: the new sets would be taken as inputs on the next run`;
  }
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
      res({ code: err ? err.code : 0, signal: err?.signal ?? null, killed: err?.killed ?? false,
        out: String(stdout ?? ''), err: String(stderr ?? '') });
    });
  });
}

/** A tool's own refusal of `file`: exit 1, no signal, and its stderr is the one line it writes
 *  when it refuses, "<file>: <reason>". Anything else (a signal, the timeout, a tool that could
 *  not start, an unhandled exception such as a full disk) is not a judgement on the container. */
export function isRefusal(res, file) {
  if (res.code !== 1 || res.signal || res.killed) return false;
  const lines = res.err.trim().split('\n');
  return lines.length === 1 && lines[0].startsWith(`${file}: `) && !/unhandled exception/i.test(lines[0]);
}

/** The run stops, before any seal: the tool did not answer about the container. */
export class ConversionToolFailed extends Error {
  constructor(msg) { super(msg); this.name = 'ConversionToolFailed'; }
}

const how = (r) => (r.signal ? `was ended by ${r.signal}${r.killed ? ' (timeout or kill)' : ''}`
  : typeof r.code === 'number' ? `exited ${r.code}` : `could not run (${r.code})`);

const lastLine = (s) => String(s).trim().split('\n').slice(-1)[0]?.slice(0, 300) ?? '';

/** Copy, convert and check one traced row's container into the cache `work`. Returns the
 *  record (also written beside it), or `{ failed: reason }`. */
async function convertOne({ src, work, row, metaDatV7, ctMemberDiff }) {
  const ct = `ct/${row.txHash}.ct`;
  const part = join(work, `${row.txHash}.ct.part`), done = join(work, `${row.txHash}.ct`);
  copyFileSync(join(src, ct), part, constants.COPYFILE_FICLONE);
  const fail = (why) => { unlinkSync(part); return { failed: why }; };
  const stop = (tool, r, why) => {
    unlinkSync(part);
    throw new ConversionToolFailed(`${tool} on ${row.txHash}: ${why ?? how(r)}: ${lastLine(r.err || r.out)}; the run stops and seals nothing more`);
  };
  const conv = await runTool(metaDatV7, [part]);
  if (conv.code !== 0) {
    if (isRefusal(conv, part)) return fail(`meta-dat-v7 refused it: ${lastLine(conv.err).slice(part.length + 2)}`);
    stop('meta-dat-v7', conv);
  }
  const from = /already meta\.dat 7/.test(conv.out) ? 7 : /meta\.dat 6 -> 7/.test(conv.out) ? 6 : null;
  if (from === null) stop('meta-dat-v7', conv, 'exited 0 but said neither "6 -> 7" nor "already 7"');
  const diff = await runTool(ctMemberDiff, [join(src, ct), part]);
  if (diff.code !== 0) {
    if (isRefusal(diff, part)) return fail(`ct-member-diff refused it: ${lastLine(diff.err).slice(part.length + 2)}`);
    stop('ct-member-diff', diff);
  }
  const m = /identical except meta\.dat (\d+) -> (\d+); decoded: (\d+) paths, (\d+) steps, (\d+) values/.exec(diff.out);
  if (!m || Number(m[1]) !== from || Number(m[2]) !== 7) stop('ct-member-diff', diff, `exited 0 but did not confirm ${from} -> 7`);
  const bytes = readFileSync(part);
  const rec = {
    txHash: row.txHash, from, steps: Number(m[4]), values: Number(m[5]),
    containerBytes: bytes.length, containerSha256: sha256(bytes),
    original: { containerSha256: sha256(readFileSync(join(src, ct))) },
  };
  renameSync(part, done);
  writeFileSync(join(work, `${row.txHash}.json.tmp`), JSON.stringify(rec) + '\n');
  renameSync(join(work, `${row.txHash}.json.tmp`), join(work, `${row.txHash}.json`));
  return rec;
}

/** A conversion in the cache, when its record and file agree and it was made from the input's
 *  sealed container; else null. */
function cached(work, row, sealedCtSha) {
  const rec = join(work, `${row.txHash}.json`), f = join(work, `${row.txHash}.ct`);
  if (!existsSync(rec) || !existsSync(f)) return null;
  const r = JSON.parse(readFileSync(rec, 'utf8'));
  if (r.txHash !== row.txHash || r.original?.containerSha256 !== sealedCtSha) return null;
  return sha256(readFileSync(f)) === r.containerSha256 ? r : null;
}

/** What a new set must hold, checked against the folder: before its seal, after it, and when a
 *  later run finds it sealed. `rows` are the rows it must state. */
function verifySet(out, rows, { sealed }) {
  const fail = (why) => { throw new RedecidedSetRefused(`${out}: ${why}`); };
  const want = new Map(rows.filter(traced).map((t) => [t.txHash, t]));
  for (const sub of ['ct', 'sources']) {
    for (const f of existsSync(join(out, sub)) ? readdirSync(join(out, sub)) : []) {
      const tx = f.replace(/\.(ct|json)$/, '');
      if (!want.has(tx) || f !== (sub === 'ct' ? `${tx}.ct` : `${tx}.json`)) fail(`${sub}/${f} belongs to no kept trace`);
    }
  }
  for (const [tx, t] of want) {
    const ct = join(out, `ct/${tx}.ct`), src = join(out, `sources/${tx}.json`);
    if (!existsSync(ct)) fail(`${tx}: its container is missing`);
    const b = readFileSync(ct);
    if (sha256(b) !== t.containerSha256 || b.length !== t.containerBytes) fail(`${tx}: the container is not the bytes its row states`);
    const has = existsSync(src);
    if (has !== (t.sourcesSha256 !== undefined)) fail(`${tx} states ${t.sourcesSha256 ? 'a' : 'no'} sources digest with ${has ? 'a' : 'no'} sources file`);
    if (has && sha256(readFileSync(src)) !== t.sourcesSha256) fail(`${tx}: the sources file is not the bytes its row states`);
  }
  if (existsSync(join(out, 'bodies'))) {
    const sums = existsSync(join(out, 'BODIES.SHA256SUMS')) ? readFileSync(join(out, 'BODIES.SHA256SUMS'), 'utf8').split('\n').filter(Boolean) : [];
    const listed = new Map(sums.map((l) => [l.slice(66), l.slice(0, 64)]));
    const kept = new Set(rows.map((t) => `bodies/${t.txHash.toLowerCase()}.bin`));
    for (const f of readdirSync(join(out, 'bodies'))) {
      const k = `bodies/${f}`;
      if (!kept.has(k) || listed.get(k) !== sha256(readFileSync(join(out, k)))) fail(`${k} is not a listed body of a kept row`);
    }
    if (listed.size !== readdirSync(join(out, 'bodies')).length) fail('BODIES.SHA256SUMS lists a body that is not there');
  }
  if (sealed) {
    const back = readSealedRedecidedSet(out);
    const names = Object.keys(back.seal.files).sort();
    const expect = [...want.values()].flatMap((t) => [`ct/${t.txHash}.ct`, ...(t.sourcesSha256 ? [`sources/${t.txHash}.json`] : [])]).sort();
    if (JSON.stringify(names) !== JSON.stringify(expect)) fail('its seal names other files than its kept traces');
    if (JSON.stringify(back.set.transactions.map((t) => t.txHash).sort()) !== JSON.stringify(rows.map((t) => t.txHash).sort())) {
      fail('it states other rows than this run keeps');
    }
  }
}

export async function remakeSets({ chainDir, outDir, dirs, metaDatV7, ctMemberDiff, plan = false,
  leaveOut = null, jobs = 4, say = () => {} }) {
  chainDir = resolve(chainDir); outDir = resolve(outDir);
  const inputs = (dirs?.length ? dirs.map((d) => resolve(d)) : discoverSets(chainDir));
  if (inputs.length === 0) throw new RedecidedSetRefused(`no sealed set below ${chainDir}/redecide`);
  for (const d of dirs?.length ? inputs : []) {
    const why = inputProblem(chainDir, d);
    if (why) throw new RedecidedSetRefused(why);
  }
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
  const list = leaveOut === null ? [] : parseLeaveOut(leaveOut);
  let sets = inputs.map((d) => readSealedRedecidedSet(d));
  for (const s of sets) {
    if (s.set.remadeFrom !== undefined) throw new RedecidedSetRefused(`${s.dir} is a set made anew (it states remadeFrom); a remade set is never remade`);
    for (const t of s.set.transactions) {
      if (!TX_RE.test(String(t.txHash))) throw new RedecidedSetRefused(`${s.dir}: a row's txHash is not a transaction hash`);
    }
    // Asked before any work, of a copy (the gate drops legacy members): the new set is written
    // through the same gate, and a refusal there would come only after every conversion.
    const problems = publishableProblems(structuredClone(s.set));
    if (problems.length) throw new RedecidedSetRefused(`${s.dir}: its provenance is not publishable, so no new set can be made from it: ${problems.join('; ')}`);
  }
  const chains = new Set(sets.map((s) => s.set.chain));
  if (chains.size !== 1) throw new RedecidedSetRefused(`the sets are of ${chains.size} chains: ${[...chains].join(', ')}`);
  sets = withoutListed(sets, list);
  for (const s of sets) for (const l of s.listed) say({ leftOutByList: l });
  const { kept, keptOlder } = chooseRows(sets);
  for (const k of keptOlder) say({ keptOlder: k });
  // What this run is made from: every input's name and whole seal. A sealed new set from
  // another list is not this run's.
  const sealShas = sets.map((s) => sealFileSha(s.dir));
  const inputsSha256 = sha256(JSON.stringify(names.map((n, i) => [n, sealShas[i]]).sort()));
  // A report says "complete" only for the run that wrote it: an older one goes before anything is written.
  if (!plan && existsSync(join(outDir, REPORT_NAME))) unlinkSync(join(outDir, REPORT_NAME));

  const report = { format: 'blocktracer/remake-report@1', complete: false, chain: [...chains][0], inputsSha256,
    inputs: names.map((n, i) => ({ set: n, sealSha256: sealShas[i] })), sets: [], keptOlder, toRecordAgain: [], plan,
    ...(leaveOut === null ? {} : { leftOutByList: { sha256: sha256(leaveOut), rows: sets.flatMap((s) => s.listed) } }) };
  const expected = new Set();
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
    if (s.listed.length) line.leftOutByList = s.listed.length;
    report.sets.push(line);
    if (rows.length === 0) { line.note = `every row is ${s.listed.length ? 'left out by the list or ' : ''}kept in another set: no new set`; say(line); continue; }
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
    const out = join(outDir, newName), work = join(outDir, '.work', `${sealShas[i].slice(0, 32)}-${names[i]}`);
    for (const p of [outDir, join(outDir, '.work'), work, out]) {
      if (isLink(p)) throw new RedecidedSetRefused(`${p} is a symbolic link`);
    }
    const rowsSha256 = sha256(rows.map((t) => t.txHash).sort().join('\n'));
    if (existsSync(join(out, 'SEALED.json'))) {
      const done = readSealedRedecidedSet(out);
      const f = done.set.remadeFrom ?? {};
      if (f.sealSha256 !== sealShas[i] || f.inputsSha256 !== inputsSha256) {
        throw new RedecidedSetRefused(`${out} is sealed, but from another seal or another list of input sets; a sealed set is never written over (move it away by hand)`);
      }
      const leftOut = done.set.remadeLeftOut ?? [];
      if (f.rowsSha256 !== rowsSha256) throw new RedecidedSetRefused(`${out} is sealed with other rows than this run keeps`);
      if (JSON.stringify(done.set.remadeLeftOutByList ?? []) !== JSON.stringify(s.listed)) {
        throw new RedecidedSetRefused(`${out} is sealed with another --leave-out list than this run's`);
      }
      verifySet(out, done.set.transactions, { sealed: true });
      Object.assign(line, done.set.remadeCounts ?? {}, { resumed: 'already sealed, checked again' });
      report.toRecordAgain.push(...leftOut);
      expected.add(newName);
      say(line); continue;
    }
    // Not sealed: whatever a stopped run left in the folder is assembled again from the cache.
    if (existsSync(out)) rmSync(out, { recursive: true });
    for (const sub of ['ct', 'sources']) mkdirSync(join(out, sub), { recursive: true });
    mkdirSync(work, { recursive: true });
    const leftOut = [];
    const queue = rows.filter(traced);
    let stopped = null;
    const worker = async () => {
      for (let row = stopped ? null : queue.shift(); row; row = stopped ? null : queue.shift()) {
        const sealedCt = s.seal.files[`ct/${row.txHash}.ct`];
        let r = cached(work, row, sealedCt);
        if (!r) {
          try { r = await convertOne({ src: s.dir, work, row, metaDatV7, ctMemberDiff }); } catch (e) { stopped ??= e; return; }
        }
        if (!r.failed && r.original.containerSha256 !== sealedCt) r = { failed: 'the container is not the one the input set seals' };
        if (r.failed) {
          line.failed++;
          leftOut.push({ txHash: row.txHash, set: names[i], blockNumber: row.blockNumber, reason: r.failed });
          say({ leftOut: leftOut[leftOut.length - 1] });
          continue;
        }
        copyFileSync(join(work, `${row.txHash}.ct`), join(out, `ct/${row.txHash}.ct`), constants.COPYFILE_FICLONE);
        const srcIn = join(s.dir, `sources/${row.txHash}.json`);
        const srcBytes = existsSync(srcIn) ? readFileSync(srcIn) : null;
        if (srcBytes) writeFileSync(join(out, `sources/${row.txHash}.json`), srcBytes);
        if (r.from === 6) line.metaDat6++; else line.metaDat7++;
        line.bytes += r.containerBytes + (srcBytes?.length ?? 0);
        delete row.containerSha256; delete row.sourcesSha256;
        Object.assign(row, { containerBytes: r.containerBytes }, fileDigests(readFileSync(join(out, `ct/${row.txHash}.ct`)), srcBytes));
      }
    };
    await Promise.all(Array.from({ length: jobs }, worker));
    if (stopped) throw stopped;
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
    if (keptRows.length === 0) {
      rmSync(out, { recursive: true });
      line.note = 'every kept row was left out: no new set'; say(line); continue;
    }
    // A new set is a snapshot the site publishes from: its provenance passes the same gate as
    // every other snapshot writer's (Chain-Data-Ingestion §4.9), here and not only upstream.
    const doc = assertPublishableProvenance({
      ...s.set, transactions: keptRows,
      remadeFrom: { set: names[i], sha256: s.seal.sha256, sealSha256: sealShas[i], sealedAt: sealedAt(s), inputsSha256, rowsSha256 },
      remadeCounts: counts, remadeLeftOut: leftOut,
      ...(s.listed.length ? { remadeLeftOutByList: s.listed } : {}),
    }, 'remake-redecided-sets.mjs');
    writeFileSync(join(out, 'snapshot.json'), JSON.stringify(doc, null, 1) + '\n');
    if (statSync(join(out, 'snapshot.json')).size > MAX_SNAPSHOT_BYTES) {
      throw new RedecidedSetRefused(`${out}/snapshot.json is above ${MAX_SNAPSHOT_BYTES} bytes; the site unit would not take it as a set`);
    }
    verifySet(out, keptRows, { sealed: false });
    sealRedecidedSet(out);
    verifySet(out, keptRows, { sealed: true });
    expected.add(newName);
    line.sealed = true;
    say(line);
  }
  if (!plan) {
    // Every sealed set in OUT must be one of this run's, and each transaction in one of them only.
    const seen = new Map();
    for (const e of readdirSync(outDir, { withFileTypes: true })) {
      if (e.name === '.work' || e.name === REPORT_NAME || e.name === `${REPORT_NAME}.tmp`) continue;
      if (!expected.has(e.name)) throw new RedecidedSetRefused(`${join(outDir, e.name)} is not a set this run makes; move it away by hand`);
      for (const t of readSealedRedecidedSet(join(outDir, e.name)).set.transactions) {
        if (seen.has(t.txHash)) throw new RedecidedSetRefused(`${t.txHash} is in ${seen.get(t.txHash)} and ${e.name}`);
        seen.set(t.txHash, e.name);
      }
    }
    // LAST, and only now "complete": the originals may leave the chain's directory after this.
    report.complete = true;
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `${REPORT_NAME}.tmp`), JSON.stringify(report, null, 1) + '\n');
    renameSync(join(outDir, `${REPORT_NAME}.tmp`), join(outDir, REPORT_NAME));
  }
  return report;
}

/**
 * --check: hold OUT's report to the sets it names and to the inputs, writing nothing.
 *  - the report says complete, is of this chain, and names the inputs it was made from;
 *  - every input it names is still there with the same seal, and no other set lies in
 *    CHAIN/redecide (a sample apart);
 *  - every folder in OUT (.work apart) is a sealed new set the report names, made from that
 *    input list, read back against its seal and checked as when it was made;
 *  - each input transaction is in exactly one new set, or on the report's left-out list, and
 *    the new sets hold no other transaction; the counts are the report's. The rows the report
 *    says a --leave-out file named are in an input at that block and in no new set, and
 *    `leaveOut` must be that file's text; without a list on either side it is null;
 *  - each row stands where the input it comes from has it (block and index).
 * Returns the lines it found; throws RedecidedSetRefused naming the first difference.
 */
export function checkRemade({ chainDir, outDir, leaveOut = null }) {
  chainDir = resolve(chainDir); outDir = resolve(outDir);
  const fail = (why) => { throw new RedecidedSetRefused(`check: ${why}`); };
  const report = JSON.parse(readFileSync(join(outDir, REPORT_NAME), 'utf8'));
  if (report.format !== 'blocktracer/remake-report@1' || report.complete !== true || report.plan !== false) fail('the report does not say a complete run');
  const inputs = report.inputs ?? [];
  const onDisk = discoverSets(chainDir).map((d) => basename(d)).sort();
  const named = inputs.map((x) => x.set).sort();
  if (JSON.stringify(onDisk) !== JSON.stringify(named)) fail(`the sets in ${chainDir}/redecide are not the report's inputs`);
  const byList = report.leftOutByList?.rows ?? [];
  if (leaveOut === null && report.leftOutByList !== undefined) fail('the report was made with a --leave-out file, and none is given');
  if (leaveOut !== null && report.leftOutByList?.sha256 !== sha256(leaveOut)) fail('the report is not of this --leave-out file');
  const sets = withoutListed(inputs.map((x) => {
    const dir = join(chainDir, 'redecide', x.set);
    const s = readSealedRedecidedSet(dir);
    if (sealFileSha(dir) !== x.sealSha256) fail(`${x.set} has another seal than the report's`);
    if (s.set.chain !== report.chain) fail(`${x.set} is not of ${report.chain}`);
    return s;
  }), byList);
  if (JSON.stringify(sets.flatMap((s) => s.listed)) !== JSON.stringify(byList)) fail('the rows left out by the list are not the ones the inputs hold');
  const inputsSha256 = sha256(JSON.stringify(inputs.map((x) => [x.set, x.sealSha256]).sort()));
  if (inputsSha256 !== report.inputsSha256) fail('the report\'s input list does not hash to its inputsSha256');
  const leftOut = new Set((report.toRecordAgain ?? []).map((l) => l.txHash));
  const want = new Set(sets.flatMap((s) => s.set.transactions.map((t) => t.txHash)).filter((t) => !leftOut.has(t)));
  const madeSets = report.sets.filter((l) => l.sealed || /^already sealed/.test(l.resumed ?? '')).map((l) => l.newSet).sort();
  const folders = readdirSync(outDir).filter((n) => n !== '.work' && n !== REPORT_NAME).sort();
  if (JSON.stringify(folders) !== JSON.stringify(madeSets)) fail(`the folders in ${outDir} are not the sets the report names`);
  const seen = new Map();
  const lines = [];
  for (const n of folders) {
    const out = join(outDir, n);
    const done = readSealedRedecidedSet(out);
    const f = done.set.remadeFrom ?? {};
    if (f.inputsSha256 !== inputsSha256) fail(`${n} was made from another list of inputs`);
    const from = inputs.find((x) => x.set === f.set);
    if (!from || from.sealSha256 !== f.sealSha256 || n !== f.set + REMADE_SUFFIX) fail(`${n} does not come from an input the report names`);
    verifySet(out, done.set.transactions, { sealed: true });
    const place = (t) => `${t.txHash}/${t.blockNumber}/${t.txIndexInBlock}`;
    const places = new Set(sets[inputs.indexOf(from)].set.transactions.map(place));
    for (const t of done.set.transactions) {
      if (seen.has(t.txHash)) fail(`${t.txHash} is in ${seen.get(t.txHash)} and ${n}`);
      if (!want.has(t.txHash)) fail(`${n} holds ${t.txHash}, which no input holds or which is on the left-out list`);
      if (!places.has(place(t))) fail(`${n} holds ${t.txHash} at ${t.blockNumber}/${t.txIndexInBlock}, where ${f.set} does not have it`);
      seen.set(t.txHash, n);
    }
    const line = report.sets.find((l) => l.newSet === n);
    if (line.rows !== done.set.transactions.length || line.tracedRows !== done.set.transactions.filter(traced).length) fail(`${n}: the report's counts are not the set's`);
    lines.push({ set: n, rows: line.rows, tracedRows: line.tracedRows, ok: true });
  }
  const missing = [...want].filter((t) => !seen.has(t));
  if (missing.length) fail(`${missing.length} input transaction(s) are in no new set and not on the left-out list, first ${missing[0]}`);
  return { chain: report.chain, sets: lines.length, transactions: seen.size, leftOut: leftOut.size, leftOutByList: byList.length, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rest = process.argv.slice(2);
  let valueMissing = false;
  const take = (name) => {
    const i = rest.indexOf(name);
    if (i < 0) return undefined;
    const value = rest.splice(i, 2)[1];
    if (value === undefined || value.startsWith('--')) valueMissing = true;
    return value;
  };
  const flag = (name) => { const i = rest.indexOf(name); if (i < 0) return false; rest.splice(i, 1); return true; };
  const chainDir = take('--chain-dir'), outDir = take('--out-dir');
  const metaDatV7 = take('--meta-dat-v7') ?? process.env.CT_META_DAT_V7;
  const ctMemberDiff = take('--ct-member-diff') ?? process.env.CT_MEMBER_DIFF;
  const jobs = Number(take('--jobs') ?? 4);
  const leaveOutFile = take('--leave-out');
  const plan = flag('--plan');
  const check = flag('--check');
  // `none` is "no row is left out", which the report states by naming no list. A file that a failed
  // command left empty is not that, and parseLeaveOut refuses it.
  const readLeaveOut = () => (leaveOutFile === 'none' ? null : readFileSync(leaveOutFile, 'utf8'));
  if (!chainDir || !outDir || leaveOutFile === undefined || valueMissing || rest.some((a) => a.startsWith('-')) || !(jobs >= 1) || (check && (plan || rest.length))) {
    console.error('usage: remake-redecided-sets.mjs --chain-dir CHAIN --out-dir OUT --meta-dat-v7 BIN --ct-member-diff BIN --leave-out FILE [--jobs N] [--plan] [SET...]\n       remake-redecided-sets.mjs --chain-dir CHAIN --out-dir OUT --leave-out FILE --check\n       The word none in place of FILE says that no row is left out.');
    process.exit(2);
  }
  if (check) {
    try {
      const r = checkRemade({ chainDir, outDir, leaveOut: readLeaveOut() });
      for (const l of r.lines) console.log(JSON.stringify(l));
      console.log(JSON.stringify({ checked: true, chain: r.chain, sets: r.sets, transactions: r.transactions, leftOut: r.leftOut, leftOutByList: r.leftOutByList }));
    } catch (e) {
      console.error(`remake-redecided-sets: ${e.name}: ${e.message}`);
      process.exit(1);
    }
    process.exit(0);
  }
  try {
    const t0 = Date.now();
    const report = await remakeSets({ chainDir, outDir, dirs: rest, metaDatV7, ctMemberDiff, plan, jobs,
      leaveOut: readLeaveOut(),
      say: (l) => console.log(JSON.stringify(l)) });
    const sum = (k) => report.sets.reduce((n, l) => n + (l[k] ?? 0), 0);
    console.log(JSON.stringify({ done: true, plan, chain: report.chain, sets: report.sets.length,
      rows: sum('rows'), tracedRows: sum('tracedRows'), rowsInAnotherSet: sum('rowsInAnotherSet'),
      metaDat6: sum('metaDat6'), metaDat7: sum('metaDat7'), bodies: sum('bodies'), leftOut: report.toRecordAgain.length,
      leftOutByList: report.leftOutByList?.rows.length ?? 0,
      keptOlder: report.keptOlder.length, bytes: sum('bytes'), seconds: Math.round((Date.now() - t0) / 1000) }));
  } catch (e) {
    console.error(`remake-redecided-sets: ${e.name}: ${e.message}`);
    process.exit(1);
  }
}
