// aptos-rebuild.mjs — the snapshot producer's own rebuild of a verified Aptos module, and the
// rebuild record it leaves behind.
//
// ── WHY THE PRODUCER REBUILDS ─────────────────────────────────────────────────────────
//
// The capture (`capture-aptos-range.mjs`, through `lib/aptos-source.mjs`) proves a module's
// published source against the bytes the chain held, and writes what it proved into the replay
// directory: the module's source, every other published file its code was positioned in, the
// compiler's source map translated to `codetracer/aptos-source-map@1`, and `sources.json`. The
// producer publishes from that directory. A source file or a source map is a DEBUG ARTIFACT:
// nothing on chain commits to it, and a debugger that shows it is asserting that the code ran
// there. So the producer does not take the directory's word for any of it. For every module
// the directory's report calls verified it compiles the module's package again ITSELF:
//
//   * from the package registries the capture read (`0x1::code::PackageRegistry` at the
//     version before the transaction), served from the capture's REST transcript by
//     `transcriptFetch`, so no network is reached;
//   * with the same CLI, in a fresh private scratch directory (`privateScratch`), each compile
//     inside the same bubblewrap sandbox the Sui compiler runs in (`sandbox.mjs`): every
//     namespace new, so no network at all, the compiler's own Nix runtime closure read-only,
//     the build tree read-write, the environment cleared and set;
//   * and it accepts the directory's artifacts only when the rebuilt ones are byte-equal to
//     them, file by file, by SHA-256 (`verifyDebugArtifacts`).
//
// A module whose artifacts are not reproduced publishes neither its source nor its source map,
// and its artifact entry says which file differed. Where no sandbox can be made, nothing is
// rebuilt and no module publishes source: the compile is never started outside the sandbox.
//
// ── THE REBUILD RECORD ────────────────────────────────────────────────────────────────
//
// Each accepted module yields one JSON record (`rebuildRecord`): the toolchain and the build
// profile that matched, the registry's source digest with the SHA-256 of every published file
// the module's code is positioned in, the dependency packages with their own digests, the
// module's built and deployed SHA-256 under the byte-equality rule, the source map's path in
// the snapshot tree with its SHA-256 and translation id, and the module bytes the recorder
// replays. The producer writes it outside every source bundle and lists it in the snapshot. A
// record exists only for a build that matched; a record-shaped file found in the replay
// directory or a bundle is never read.
//
// The source map itself is a tree file too (`sourceMapPath`): the bytes the comparison passed,
// as they were held in memory when it passed, so a reader can hash the file and hold it to the
// record. A module that was withheld has no record, and so no source map file either.
//
// bubblewrap: https://github.com/containers/bubblewrap. The Aptos CLI's Move compiler:
// https://aptos.dev/build/cli/working-with-move-contracts.

import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { SOURCE_MAP_FORMAT, SOURCE_RESOLUTION_FORMAT, resolveSources } from './aptos-source.mjs';
import { compilerNetworkEnv, runProcess, sandboxArgv, sandboxIsolation } from './sui-verify.mjs';
import { privateScratch } from './sui-source.mjs';
import { transcriptFetch } from '../aptos-rest-transcript.mjs';

/** The match rule a Move module's record is made under: the built bytes equal the deployed. */
export const MOVE_MATCH_RULE = 'move-bytes-equal@1';

/** Where a module's record lives in the snapshot tree, relative to its root. */
export const recordPath = (address, module) => `rebuild/aptos/${address}--${module}.json`;

/** Where a module's translated source map lives in the snapshot tree, relative to its root. */
export const sourceMapPath = (address, module) => `sourcemaps/aptos/${address}--${module}.json`;

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const unitOf = (m) => `${m.address}::${m.module}`;

/** A Nix store path with nothing after it (`/nix/store/<32 base-32 chars>-<name>`). */
const STORE_ROOT = /^\/nix\/store\/[0-9a-df-np-sv-z]{32}-[^/\s]+$/;

/**
 * A `closureOf` (as `storeClosure` in lib/sandbox.mjs) that reads the closure from a FILE
 * instead of asking `nix-store`: one store path per line, as nixpkgs' `closureInfo` writes it
 * in `store-paths` (https://github.com/NixOS/nixpkgs/blob/master/pkgs/build-support/closure-info.nix).
 * Inside a Nix build there is no `nix-store` to ask, and the derivation knows the closure
 * already. A list holding anything but store paths, or not holding the store path of the
 * executable itself, is refused, so the sandbox is never made from a list that is not one.
 */
export function closureFromFile(file) {
  return (executable) => {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { return { refusal: `the closure list '${file}' cannot be read` }; }
    const paths = text.split('\n').map((l) => l.trim()).filter(Boolean);
    const bad = paths.find((p) => !STORE_ROOT.test(p));
    if (bad !== undefined) return { refusal: `the closure list '${file}' holds '${bad}', which is not a store path` };
    let real;
    try { real = realpathSync(String(executable)); } catch { return { refusal: `'${executable}' does not exist` }; }
    const root = real.split('/').slice(0, 4).join('/');
    if (!STORE_ROOT.test(root)) return { refusal: `'${executable}' is not in the Nix store` };
    if (!paths.includes(root)) return { refusal: `the closure list '${file}' does not hold ${root}` };
    return { closure: [...new Set(paths)].sort(), executable: real };
  };
}

/**
 * How the Aptos CLI is sandboxed here: `sandboxIsolation` (lib/sui-verify.mjs) for `aptos`,
 * i.e. `{ kind: 'bwrap', bwrap, closure, executable }` or `{ refusal }` (not Linux; no
 * bubblewrap at a pinned path; the CLI outside the Nix store; the namespaces cannot be made).
 * `bwrap` defaults to `SUI_SANDBOX_BWRAP`, which the flake's dev shells set. `closureFile`
 * names the CLI's runtime closure as a list (`closureFromFile`) where `nix-store` cannot be
 * asked, as inside a Nix build; without it the closure is asked of `nix-store`.
 */
export function aptosSandbox({ aptos, bwrap, closureFile, ...seams }) {
  if (typeof aptos !== 'string' || aptos === '') return { refusal: 'no Aptos CLI was named' };
  return sandboxIsolation({ sui: aptos, ...(bwrap === undefined ? {} : { bwrap }),
                            ...(closureFile ? { closureOf: closureFromFile(closureFile) } : {}), ...seams });
}

/**
 * The compile runner `resolveSources` takes (`runCompiler`), starting each compile inside the
 * sandbox `iso`. The CLI sees its own closure read-only and `root` (the build tree, which holds
 * the packages, the output and the scratch HOME) read-write, and an environment of exactly:
 * PATH to the CLI's directory, the build's HOME, MVC_EXP and NO_COLOR, TMPDIR on the sandbox's
 * own /tmp, telemetry off, and git kept off every transport (`compilerNetworkEnv`). Nothing of
 * the caller's environment is inherited. Rejects as `execFile` does, so `resolveSources` reads
 * a failed compile the same way.
 */
export function sandboxedCompiler(iso, { runImpl = runProcess } = {}) {
  if (!iso || iso.refusal || iso.kind !== 'bwrap' || typeof iso.bwrap !== 'string'
      || !Array.isArray(iso.closure)) {
    throw new Error(`the compiler was not started: ${iso?.refusal ?? 'no sandbox'}`);
  }
  return async ({ args, cwd, env, root, timeoutMs }) => {
    const exe = iso.executable;
    const home = env.HOME;
    const childEnv = {
      PATH: dirname(exe),
      TMPDIR: '/tmp',
      APTOS_DISABLE_TELEMETRY: 'true',
      ...compilerNetworkEnv(home),
      HOME: home,
      MVC_EXP: env.MVC_EXP ?? '',
      NO_COLOR: env.NO_COLOR ?? '1',
    };
    const argv = sandboxArgv({ closure: iso.closure, rw: [root], env: childEnv, cwd,
                               argv: [exe, ...args] });
    const r = await runImpl(iso.bwrap, argv, { cwd, env: {}, timeoutMs });
    if (r.code === 0) return { stdout: r.stdout, stderr: r.stderr };
    const e = new Error(`the sandboxed compile exited ${r.code ?? r.signal}`);
    e.stdout = r.stdout;
    e.stderr = r.stderr;
    throw e;
  };
}

/** `aptos --version`, asked inside the sandbox; null when it does not answer. */
async function sandboxedVersion(iso, runImpl = runProcess) {
  const r = await runImpl(iso.bwrap, sandboxArgv({ closure: iso.closure, env: { PATH: dirname(iso.executable) },
                                                  argv: [iso.executable, '--version'] }),
                          { env: {}, timeoutMs: 60_000 });
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * Copy the module bytes of `replayDir` (`0x<address>/bytecode/<module>.mv`, regular files
 * only) into `into`, and nothing else: the rebuild starts from the chain's bytes and never
 * sees the directory's sources, source maps or report.
 */
function copyModuleBytes(replayDir, into) {
  for (const d of readdirSync(replayDir).sort()) {
    const bytecode = join(replayDir, d, 'bytecode');
    if (!/^0x[0-9a-f]{64}$/.test(d) || !existsSync(bytecode) || !lstatSync(bytecode).isDirectory()) continue;
    for (const f of readdirSync(bytecode).sort()) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*\.mv$/.test(f)) continue;
      const src = join(bytecode, f);
      if (!lstatSync(src).isFile()) continue;
      mkdirSync(join(into, d, 'bytecode'), { recursive: true });
      copyFileSync(src, join(into, d, 'bytecode', f));
    }
  }
}

/**
 * The producer's rebuild: `async ({ replayDir, version }) => { dir, report, toolchain }` or
 * `{ refusal }`. It copies the replay directory's module bytes into a fresh private scratch
 * directory and runs `resolveSources` there, with the registries read from `transcript`
 * (`transcriptFetch`, no socket) and every compile in the sandbox (`sandboxedCompiler`).
 * `dir` holds what the rebuild wrote; the caller removes it with `cleanup()`. Without a
 * sandbox (`isolation`'s refusal) every call answers that refusal and nothing is compiled.
 * `cache` is `resolveSources`' (one run compiles a closure once); `runImpl` the process seam.
 */
export function sandboxedRebuild({ transcript, isolation, cache = new Map(), log = () => {},
                                   runImpl = runProcess, timeoutMs }) {
  if (isolation?.refusal) return async () => ({ refusal: isolation.refusal });
  if (typeof transcript !== 'string' || !existsSync(join(transcript, 'calls'))) {
    return async () => ({ refusal: 'no REST transcript holding the package registries was named' });
  }
  const fetchImpl = transcriptFetch(transcript);
  const runCompiler = sandboxedCompiler(isolation, { runImpl });
  let version = null;
  return async ({ replayDir, version: txVersion }) => {
    const scratch = privateScratch('aptos-rebuild');
    const cleanup = () => rmSync(scratch, { recursive: true, force: true });
    try {
      if (version === null) version = (await sandboxedVersion(isolation, runImpl)) ?? '';
      const dir = join(scratch, 'replay');
      mkdirSync(dir);
      copyModuleBytes(replayDir, dir);
      const report = await resolveSources({
        replayDir: dir, version: txVersion, base: 'http://transcript.invalid',
        aptos: isolation.executable, work: join(scratch, 'builds'), cache, fetchImpl, log,
        runCompiler, ...(timeoutMs ? { timeoutMs } : {}),
      });
      return { dir, report, toolchain: { name: 'aptos', version }, cleanup };
    } catch (e) {
      cleanup();
      return { refusal: `the rebuild failed: ${String(e.message).split('\n')[0]}` };
    }
  };
}

/** The bytes of `rel` under `root`, or null when it is not a regular file there. */
function readRegular(root, rel) {
  if (typeof rel !== 'string' || rel.startsWith('/') || rel.split('/').includes('..')) return null;
  const p = join(root, rel);
  try { return lstatSync(p).isFile() ? readFileSync(p) : null; } catch { return null; }
}

/**
 * The rebuild record of one accepted module (see the header). `d` is the rebuilt report's
 * entry, `files` the SHA-256 of each published file, `mapSha` the source map's, `deployed`
 * the SHA-256 of the module bytes the chain held.
 */
export function rebuildRecord({ d, files, mapSha, deployed, toolchain }) {
  const unit = unitOf(d);
  const b = d.build ?? {};
  return {
    toolchain: {
      name: toolchain?.name ?? 'aptos',
      version: toolchain?.version ?? '',
      profile: { name: b.profile, experiments: [...(b.experiments ?? [])],
                 compilerVersion: b.compilerVersion ?? null, languageVersion: b.languageVersion ?? null,
                 bytecodeVersion: b.bytecodeVersion ?? null,
                 specificationsChanged: b.specificationsChanged ?? 0 },
    },
    sourceDigest: {
      kind: 'registry',
      value: d.sourceDigest,
      files: Object.fromEntries(Object.entries(files).sort(([x], [y]) => (x < y ? -1 : 1))),
      dependencies: (d.dependencies ?? []).map((x) => ({ name: x.name, digest: x.digest })),
    },
    units: { [unit]: { built: d.builtSha256, deployed,
                       match: { result: 'full', rule: MOVE_MATCH_RULE, params: {} } } },
    artifacts: { [`sourceMap:${unit}`]: { sha256: mapSha, translation: SOURCE_MAP_FORMAT } },
    consumed: { replay: { unit, sha256: d.builtSha256 } },
  };
}

/**
 * Hold every module `report` (the replay directory's own `sources.json`) calls verified to the
 * producer's rebuild. Returns `{ accepted, refused }`, both Maps keyed `<address>::<module>`:
 *
 *   accepted  `{ entry, texts: { path: text }, map, record }` — `entry` is the REBUILT report's
 *             entry (so the package, upgrade and build named are the rebuild's, never the
 *             directory's), `texts` the published files read once, as the bytes compared,
 *             `map` the source map's bytes as compared (a Buffer); `record` names no path for
 *             the map yet, because only the producer knows where it places it (`placeRecords`)
 *   refused   the reason, naming the artifact that was not reproduced
 *
 * A module is accepted only when the rebuild verified it, its rebuilt bytes equal the bytes
 * in the replay directory, and its source map and every published file its source map names
 * are byte-equal to the rebuild's. `rebuild` is the seam (`sandboxedRebuild`).
 */
export async function verifyDebugArtifacts({ replayDir, version, report, rebuild }) {
  const accepted = new Map();
  const refused = new Map();
  const claimed = (report?.modules ?? []).filter((m) => m.outcome === 'verified');
  if (claimed.length === 0) return { accepted, refused };
  const refuseAll = (why) => { for (const m of claimed) refused.set(unitOf(m), why); return { accepted, refused }; };
  if (typeof rebuild !== 'function') return refuseAll('no sandboxed rebuild was available');
  const r = await rebuild({ replayDir, version });
  if (!r || r.refusal) return refuseAll(r?.refusal ?? 'the rebuild answered nothing');
  try {
    if (r.report?.format !== SOURCE_RESOLUTION_FORMAT) return refuseAll('the rebuild wrote no resolution');
    const rebuilt = new Map(r.report.modules.map((x) => [unitOf(x), x]));
    for (const m of claimed) {
      const unit = unitOf(m);
      const d = rebuilt.get(unit);
      const mvRel = `${m.address}/bytecode/${m.module}.mv`;
      const mv = readRegular(replayDir, mvRel);
      if (!d || d.outcome !== 'verified') {
        refused.set(unit, `the rebuild did not verify it (${d ? d.outcome : 'not rebuilt'})`);
        continue;
      }
      const deployed = mv === null ? null : sha256(mv);
      if (deployed === null || typeof d.builtSha256 !== 'string' || d.builtSha256 !== deployed) {
        refused.set(unit, 'the rebuilt module bytes are not the bytes the chain held');
        continue;
      }
      // The published artifacts: the source map, then every file it names, in order.
      const mapRel = `${m.address}/source/${m.module}.json`;
      if (d.sourceMapPath !== mapRel || !Array.isArray(d.files) || !d.files.includes(d.sourcePath)) {
        refused.set(unit, 'the rebuild placed its artifacts where the producer does not read them');
        continue;
      }
      const differs = [];
      const texts = {};
      const files = {};
      let mapSha = null;
      let map = null;
      for (const rel of [mapRel, ...d.files]) {
        const ours = readRegular(r.dir, rel);
        const theirs = readRegular(replayDir, rel);
        if (ours === null || theirs === null || !ours.equals(theirs)) { differs.push(rel); continue; }
        if (rel === mapRel) { map = theirs; mapSha = sha256(theirs); continue; }
        // A published text is carried as a JSON string; bytes that are not UTF-8 would not
        // survive that, and what was compared would not be what is shown.
        const text = theirs.toString('utf8');
        if (!Buffer.from(text, 'utf8').equals(theirs)) { differs.push(`${rel} (not UTF-8)`); continue; }
        texts[rel] = text;
        files[rel] = sha256(theirs);
      }
      if (differs.length > 0) {
        refused.set(unit, `the pipeline's own rebuild does not reproduce ${differs.map((x) => (x === mapRel
          ? `its source map (${x})` : x)).join(', ')} as the capture holds ${differs.length === 1 ? 'it' : 'them'}`);
        continue;
      }
      accepted.set(unit, { entry: d, texts, map,
                           record: rebuildRecord({ d, files, mapSha, deployed, toolchain: r.toolchain }) });
    }
    return { accepted, refused };
  } finally {
    r.cleanup?.();
  }
}

/**
 * Place the records of the accepted modules (`verifyDebugArtifacts`' `accepted` entries, in
 * the order the producer meets them, i.e. by ascending ledger version) in the snapshot tree.
 * Returns a Map keyed by record path of `{ unit, path, bytes, mapPath, map }`: `bytes` the
 * record file's bytes, `mapPath` where the module's source map goes and `map` its bytes.
 *
 * The same unit with the same record (the same bytes built from the same source) is one
 * record. The same address and module with another record (an upgrade inside the window) gets
 * paths of its own, the deployed bytes' SHA-256 appended to the module name, for the record
 * and its source map alike, so neither ever overwrites the other's. The record names its map
 * by that path (`artifacts["sourceMap:<unit>"].path`, relative to the snapshot root), which is
 * why the record's bytes are made only once the path is known.
 */
export function placeRecords(acceptedInOrder) {
  const records = new Map();
  const seen = [];   // { unit, base } of every record placed, `base` its bytes without a map path
  for (const a of acceptedInOrder) {
    const unit = unitOf(a.entry);
    const base = `${JSON.stringify(a.record, null, 1)}\n`;
    if (seen.some((x) => x.unit === unit && x.base === base)) continue;
    const taken = seen.some((x) => x.unit === unit);
    seen.push({ unit, base });
    const name = taken ? `${a.entry.module}.${a.record.units[unit].deployed}` : a.entry.module;
    const path = recordPath(a.entry.address, name);
    const mapPath = sourceMapPath(a.entry.address, name);
    const key = `sourceMap:${unit}`;
    const entry = a.record.artifacts[key];
    const record = { ...a.record,
                     artifacts: { ...a.record.artifacts,
                                  [key]: { path: mapPath, sha256: entry.sha256, translation: entry.translation } } };
    records.set(path, { unit, path, bytes: `${JSON.stringify(record, null, 1)}\n`, mapPath, map: a.map });
  }
  return records;
}

/**
 * The row's `artifacts[]` entry for a module whose report called it verified and whose
 * artifacts the producer's rebuild did not reproduce, so that nothing of its source is shown.
 */
export function artifactWithheld(m, why, ledgerVersion) {
  const where = `${m.address}::${m.module}`;
  return {
    address: m.address,
    contractClassId: m.codeHash,
    resolved: false,
    origin: null,
    corroboration: null,
    reason: `No verified source for module ${where}: ${why}, so neither its source nor its `
      + 'source map is published. The module is identified by the SHA-256 of its bytecode as '
      + `the chain held it at version ${ledgerVersion}, and the steps the recording placed in `
      + 'that source are left unpositioned rather than shown in text that was not reproduced.',
  };
}
