// sui-verify.mjs — compile a located Sui package source and compare every module, byte for
// byte, with the module bytes that ran.
//
// ── WHAT IT DECIDES ───────────────────────────────────────────────────────────────────
//
// `sui-source.mjs` LOCATES a package's source: a repository, a commit and a path that a
// registry or Sui's own framework manifest names for the version that ran. That is a claim.
// This module turns it into a verdict. A Sui package is a set of compiled Move modules
// (https://docs.sui.io/concepts/sui-move-concepts/packages), and the chain holds each
// module's exact bytes; a source is shown beside a trace only when compiling it yields those
// bytes. Comparing compiled bytecode with deployed bytecode is how every Move source
// verifier works (Sui's own `sui client verify-source` does the same comparison:
// https://docs.sui.io/references/cli/client), so it needs no trust in whoever registered the
// source.
//
// Per module, one of `MODULE_OUTCOMES`:
//
//   verified           the compiled module's bytes equal the chain's
//   mismatch           both exist and their bytes differ
//   missing-on-chain   the build produced a module the package that ran does not have
//   missing-in-build   the package that ran has a module the build did not produce
//   build-failed       the compiler produced nothing to compare
//
// Per package, the same names, by precedence: build-failed, then mismatch, then
// missing-in-build, then missing-on-chain, and verified only when every module on both
// sides is verified. A package that is not verified has its WHOLE bundle discarded — not
// only the modules that differ. A source tree that reproduces nine modules and not the
// tenth is a different tree from the one that was published, and its nine "equal" files
// say nothing reliable about what the tenth ran, so none of it is shown (`bundle`,
// `displayable` below).
//
// ── BUILD PROFILES ────────────────────────────────────────────────────────────────────
//
// A Sui package records no compiler version and no build settings, so the only honest
// procedure is to compile with a NAMED profile, record which, and let the measured
// verification rate say what that costs. `BUILD_PROFILES` holds exactly one today:
//
//   default   `sui move build --build-env mainnet`: the compiler's own defaults, the
//             package's Move.toml exactly as published, and its dependency graph resolved
//             for Sui mainnet. The environment is named because a fresh client
//             configuration makes TESTNET the active environment, and the environment
//             decides which framework an implicit dependency resolves to and which
//             published addresses a lock file supplies — so leaving it unnamed would make
//             the result depend on whichever configuration the host happened to generate.
//             The packages verified here all ran on mainnet.
//
// No other setting is tried. A package that does not reproduce under `default` is reported
// as such; adding a profile is a decision to record, not a search to run until the bytes
// match (a search over settings would eventually "verify" by construction).
//
// ── THE BUILD TREE ────────────────────────────────────────────────────────────────────
//
// The located source is the package directory's `Move.toml` and `sources/**.move` at a
// commit, not a checkout. Each file is checked against the SHA-256 the resolution plan
// recorded for it before it is staged. A `local = "../x"` dependency is staged at its
// relative path, so the tree the compiler sees has the repository's own layout; its files
// must come from the same repository and commit, from a resolver the caller supplies (the
// plan's other located packages, or a fetch through the same blob-bound path). Nothing in
// Move.toml is rewritten. A `git` dependency is left to the compiler, which fetches it into
// its own cache (`MOVE_HOME`); this module records it but does not fetch it.
//
// The compiler runs with its own `HOME` and `MOVE_HOME` under the scratch directory (or a
// cache directory the caller names), so no host configuration enters the build and the
// client configuration the CLI generates on first use stays in scratch.
//
// Limits, stated: the compiler is an external binary, so this module can bound its time
// (`timeoutMs`) but not its memory; the caller runs it under a resource-limited unit.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';

import { moduleSelfId } from './sui-packages.mjs';
import { moveTomlDependencies, safeRepoPath } from './sui-source.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** The verification reading's own format tag. */
export const VERIFY_FORMAT = 'blocktracer/sui-source-verify@1';

/** Per-module outcomes, closed. */
export const MODULE_OUTCOMES = Object.freeze({
  verified: 'the compiled module\'s bytes equal the bytes that ran',
  mismatch: 'the compiled module\'s bytes differ from the bytes that ran',
  'missing-on-chain': 'the build produced a module the package that ran does not have',
  'missing-in-build': 'the package that ran has a module the build did not produce',
  'build-failed': 'the compiler produced no module to compare',
});

/**
 * Per-package outcomes: the module outcomes, decided by precedence (first match wins).
 * Only `verified` keeps the bundle; every other outcome discards all of it.
 */
export const PACKAGE_PRECEDENCE = Object.freeze(
  ['build-failed', 'mismatch', 'missing-in-build', 'missing-on-chain', 'verified']);

/** The named build profiles. See the header for why there is one. */
export const BUILD_PROFILES = Object.freeze({
  default: Object.freeze({
    args: Object.freeze(['--build-env', 'mainnet']),
    description: 'compiler defaults; Move.toml as published; dependencies resolved for Sui mainnet',
  }),
});

/** The compiler's time bound per build, below the 600 s a unit is given. */
export const BUILD_TIMEOUT_MS = 540_000;

// ── THE COMPARISON ────────────────────────────────────────────────────────────────────

/** Index of the first differing byte, or -1 when equal. A length difference counts. */
export function firstDifference(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

/** What a module's bytes say about themselves, or `null` if they are not Move bytecode. */
const selfOf = (bytes) => { try { return moduleSelfId(bytes); } catch { return null; } };

/**
 * Compare the chain's modules with the built ones. Both are `[{ name, bytes }]`.
 * Returns one row per module name on either side, sorted by name:
 *   `{ name, outcome, chainSha256?, builtSha256?, chainBytes?, builtBytes?, firstDifference?,
 *      selfAddress?: { chain, built }, binaryVersion?: { chain, built } }`
 * The last two appear on a mismatch where they differ, as a diagnosis; they never change
 * the outcome.
 */
export function compareModules(chainModules, builtModules) {
  const chain = new Map(chainModules.map((m) => [m.name, Buffer.from(m.bytes)]));
  const built = new Map(builtModules.map((m) => [m.name, Buffer.from(m.bytes)]));
  if (chain.size !== chainModules.length) throw new Error('the chain side names a module twice');
  if (built.size !== builtModules.length) throw new Error('the built side names a module twice');
  const names = [...new Set([...chain.keys(), ...built.keys()])].sort();
  return names.map((name) => {
    const c = chain.get(name);
    const b = built.get(name);
    const row = { name };
    if (c !== undefined) { row.chainSha256 = sha256(c); row.chainBytes = c.length; }
    if (b !== undefined) { row.builtSha256 = sha256(b); row.builtBytes = b.length; }
    if (c === undefined) return { ...row, outcome: 'missing-on-chain' };
    if (b === undefined) return { ...row, outcome: 'missing-in-build' };
    const at = firstDifference(c, b);
    if (at < 0) return { ...row, outcome: 'verified' };
    row.outcome = 'mismatch';
    row.firstDifference = at;
    const sc = selfOf(c);
    const sb = selfOf(b);
    if (sc && sb && sc.address !== sb.address) row.selfAddress = { chain: sc.address, built: sb.address };
    if (sc && sb && sc.binaryVersion !== sb.binaryVersion) {
      row.binaryVersion = { chain: sc.binaryVersion, built: sb.binaryVersion };
    }
    return row;
  });
}

/** The rows a failed build gives: every module of the package that ran, `build-failed`. */
export const buildFailedRows = (chainModules) => chainModules
  .map((m) => ({ name: m.name, chainSha256: sha256(m.bytes), chainBytes: m.bytes.length,
                 outcome: 'build-failed' }))
  .sort((a, b) => (a.name < b.name ? -1 : 1));

/**
 * The package's verdict from its module rows: the outcome by `PACKAGE_PRECEDENCE`, the
 * counts, and the bundle decision. `displayable` is set on every row from the PACKAGE's
 * outcome alone, so a module whose own bytes matched is still not shown when its bundle is
 * discarded.
 */
export function packageVerdict(rows) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('a package verdict needs module rows');
  for (const r of rows) {
    if (!Object.hasOwn(MODULE_OUTCOMES, r.outcome)) throw new Error(`'${r.outcome}' is not a module outcome`);
  }
  const present = new Set(rows.map((r) => r.outcome));
  const outcome = PACKAGE_PRECEDENCE.find((o) => present.has(o));
  const kept = outcome === 'verified';
  const count = (o) => rows.filter((r) => r.outcome === o).length;
  return {
    outcome,
    bundle: kept ? 'verified' : 'discarded',
    counts: {
      onChain: rows.filter((r) => r.chainSha256 !== undefined).length,
      built: rows.filter((r) => r.builtSha256 !== undefined).length,
      byteEqual: count('verified'),
      mismatch: count('mismatch'),
      missingInBuild: count('missing-in-build'),
      missingOnChain: count('missing-on-chain'),
    },
    modules: rows.map((r) => ({ ...r, displayable: kept })),
  };
}

// ── THE BUILD TREE ────────────────────────────────────────────────────────────────────

/** The `[package] name` of a Move.toml, or null. */
export function movePackageName(text) {
  let inPkg = false;
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (/^\[.*\]$/.test(line)) { inPkg = line === '[package]'; continue; }
    const m = inPkg ? /^name\s*=\s*"([^"]+)"\s*$/.exec(line) : null;
    if (m) return m[1];
  }
  return null;
}

/**
 * Write a bundle's files under `root/<path>`, each checked against the SHA-256 the plan
 * recorded for it. `files` is the plan's list (`{ path, size, sha256 }`, paths relative to
 * the package directory); `read(path)` returns the bytes. Throws on a missing or altered
 * file: the compile must be of the files the plan located, not of whatever is on disk.
 */
export function stageFiles(root, path, files, read) {
  const base = path === '' ? root : join(root, ...safeRepoPath(path).split('/'));
  for (const f of files) {
    const rel = safeRepoPath(f.path);
    const bytes = read(rel);
    if (bytes === null || bytes === undefined) throw new Error(`${path}/${rel}: the file is not available`);
    if (bytes.length !== f.size || sha256(bytes) !== f.sha256) {
      throw new Error(`${path}/${rel}: its bytes are not the ones the plan recorded (sha256 ${f.sha256})`);
    }
    mkdirSync(dirname(join(base, ...rel.split('/'))), { recursive: true });
    writeFileSync(join(base, ...rel.split('/')), bytes);
  }
  return base;
}

/**
 * A `local` dependency's path inside the repository, from the depending package's path, or
 * throws when it leaves the repository (a `..` past its root, or an absolute path).
 */
export function localDependencyPath(fromPath, local) {
  if (String(local).startsWith('/')) throw new Error(`local dependency '${local}' is absolute`);
  const joined = posix.normalize(posix.join(fromPath === '' ? '.' : fromPath, String(local)));
  if (joined === '..' || joined.startsWith('../')) {
    throw new Error(`local dependency '${local}' of '${fromPath}' leaves the repository`);
  }
  return joined === '.' ? '' : safeRepoPath(joined);
}

/**
 * Stage a bundle and the `local` dependencies it reaches (transitively) under `root`, in
 * the repository's own layout. `bundle` is `{ path, files, read }`; `resolveLocal(repoPath)`
 * returns another bundle of the SAME repository and commit at that path, or null. Returns
 * `{ packageDir, local: [{ name, path, files }], git: [{ name, git, rev, subdir }],
 * unresolved: [{ name, path, reason }] }`.
 */
export async function stageTree(root, bundle, resolveLocal) {
  const local = [];
  const git = [];
  const unresolved = [];
  const seen = new Set();
  const visit = async (b, isRoot) => {
    if (seen.has(b.path)) return null;
    seen.add(b.path);
    // The manifest is read below to find dependencies, so it must be one of the files the
    // plan located and `stageFiles` just checked; otherwise it would be read unchecked.
    if (!b.files.some((f) => f.path === 'Move.toml')) {
      throw new Error(`${b.path}: the plan's files do not include Move.toml`);
    }
    const dir = stageFiles(root, b.path, b.files, b.read);
    const tomlBytes = b.read('Move.toml');
    const deps = moveTomlDependencies(tomlBytes.toString('utf8'));
    for (const [name, d] of Object.entries(deps)) {
      if (d.git) { git.push({ name, from: b.path, git: d.git, rev: d.rev ?? null, subdir: d.subdir ?? null }); continue; }
      if (d.local === undefined) continue;
      let p;
      try { p = localDependencyPath(b.path, d.local); } catch (e) {
        unresolved.push({ name, from: b.path, local: d.local, reason: e.message }); continue;
      }
      if (seen.has(p)) continue;
      const dep = await resolveLocal(p);
      if (dep === null || dep === undefined) {
        unresolved.push({ name, from: b.path, local: d.local, path: p,
                          reason: 'not part of the located source, and no resolver supplied it' });
        continue;
      }
      local.push({ name, path: p, files: dep.files.map(({ path: fp, size, sha256: h }) => ({ path: fp, size, sha256: h })) });
      await visit({ ...dep, path: p }, false);
    }
    return isRoot ? dir : null;
  };
  const packageDir = await visit(bundle, true);
  return { packageDir, local, git, unresolved };
}

// ── THE COMPILER ──────────────────────────────────────────────────────────────────────

/**
 * Run `sui move build` for `packageDir` with a named profile. Returns
 * `{ ok, argv, ms, exitCode, signal, stderrTail, modules: [{ name, bytes }] }`; the modules are
 * the ROOT package's own (`build/<name>/bytecode_modules/*.mv`, not its `dependencies/`).
 * `runImpl(file, args, opts)` is the process seam (a promise of `{ code, signal, stdout,
 * stderr }`); the default runs the binary with stdin closed.
 */
export async function buildPackage({ sui, packageDir, profile = 'default', home, moveHome,
                                     timeoutMs = BUILD_TIMEOUT_MS, runImpl = runProcess }) {
  const p = BUILD_PROFILES[profile];
  if (p === undefined) throw new Error(`'${profile}' is not a build profile`);
  const name = movePackageName(readFileSync(join(packageDir, 'Move.toml'), 'utf8'));
  if (name === null) throw new Error(`${packageDir}/Move.toml names no package`);
  // The name becomes a directory segment (`build/<name>/`), so it must be a plain one.
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name) || name.includes('..')) {
    throw new Error(`${packageDir}/Move.toml names package '${name}', which is not a plain name`);
  }
  mkdirSync(home, { recursive: true });
  mkdirSync(moveHome, { recursive: true });
  const args = ['move', 'build', '--path', packageDir, ...p.args];
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    MOVE_HOME: moveHome,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const t0 = Date.now();
  const r = await runImpl(sui, args, { cwd: packageDir, env, timeoutMs });
  const ms = Date.now() - t0;
  const out = join(packageDir, 'build', name, 'bytecode_modules');
  const modules = existsSync(out)
    ? readdirSync(out).filter((f) => f.endsWith('.mv')).sort()
      .map((f) => ({ name: f.slice(0, -3), bytes: readFileSync(join(out, f)) }))
    : [];
  const stderrTail = `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').slice(-40).join('\n');
  return { ok: r.code === 0 && modules.length > 0, argv: ['sui', ...args.slice(0, 2), '--path', '<package>', ...p.args],
           ms, exitCode: r.code, signal: r.signal ?? null, stderrTail, modules, packageName: name };
}

/** The default process seam: run `file` with stdin closed and a deadline. */
export function runProcess(file, args, { cwd, env, timeoutMs }) {
  return new Promise((resolveP) => {
    const child = execFile(file, args, { cwd, env, timeout: timeoutMs, maxBuffer: 32 << 20,
                                         killSignal: 'SIGKILL' },
    (err, stdout, stderr) => {
      resolveP({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
                 signal: err?.signal ?? null, stdout: String(stdout ?? ''),
                 stderr: String(stderr ?? '') + (err && typeof err.code !== 'number' ? `\n${err.message}` : '') });
    });
    child.stdin?.end();
  });
}

/** `sui --version`'s answer, trimmed. */
export async function suiVersion(sui, runImpl = runProcess) {
  const r = await runImpl(sui, ['--version'], { env: { PATH: process.env.PATH ?? '' }, timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`${sui} --version failed: ${r.stderr}`);
  return r.stdout.trim();
}

// ── ONE PACKAGE, END TO END ───────────────────────────────────────────────────────────

/**
 * Verify one located bundle against the module bytes that ran.
 *
 *   bundle        `{ path, files, read }`: the package's path in its repository, the plan's
 *                 file list, and a reader returning a file's bytes by package-relative path
 *   chainModules  `[{ name, bytes }]`: the package that ran, at its storage id and version
 *   resolveLocal  as `stageTree`
 *   sui           the compiler binary; `profile` a key of `BUILD_PROFILES`
 *   scratch       a directory to build in (created; removed afterwards unless `keep`)
 *   moveHome      the compiler's git-dependency cache (default: inside scratch)
 *
 * Returns the package verdict plus `{ profile, build, dependencies }`. A tree that cannot be
 * staged (an unresolved local dependency, a file that is not the plan's) is `build-failed`
 * with the reason, and the compiler is not run.
 */
export async function verifyBundle({ bundle, chainModules, resolveLocal = async () => null, sui,
                                     profile = 'default', scratch, moveHome, keep = false,
                                     runImpl = runProcess, timeoutMs = BUILD_TIMEOUT_MS }) {
  if (!Object.hasOwn(BUILD_PROFILES, profile)) throw new Error(`'${profile}' is not a build profile`);
  if (!Array.isArray(chainModules) || chainModules.length === 0) {
    throw new Error('verification needs the module bytes that ran');
  }
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(join(scratch, 'build-'));
  try {
    let staged;
    try {
      staged = await stageTree(join(work, 'tree'), bundle, resolveLocal);
    } catch (e) {
      return { profile, ...packageVerdict(buildFailedRows(chainModules)),
               build: { ran: false, reason: `the source tree could not be staged: ${e.message}` },
               dependencies: null };
    }
    const dependencies = { local: staged.local, git: staged.git, unresolved: staged.unresolved };
    if (staged.unresolved.length) {
      return { profile, ...packageVerdict(buildFailedRows(chainModules)),
               build: { ran: false, reason: `unresolved local dependenc${staged.unresolved.length === 1 ? 'y' : 'ies'}: `
                 + staged.unresolved.map((u) => `${u.name} (${u.local})`).join(', ') },
               dependencies };
    }
    const b = await buildPackage({ sui, packageDir: staged.packageDir, profile, runImpl, timeoutMs,
                                   home: join(work, 'home'), moveHome: moveHome ?? join(work, 'move-home') });
    const build = { ran: true, argv: b.argv, ms: b.ms, exitCode: b.exitCode, signal: b.signal,
                    packageName: b.packageName, modulesBuilt: b.modules.length };
    if (!b.ok) {
      return { profile, ...packageVerdict(buildFailedRows(chainModules)),
               build: { ...build, reason: 'the compiler failed or produced no module', log: b.stderrTail },
               dependencies };
    }
    return { profile, ...packageVerdict(compareModules(chainModules, b.modules)), build, dependencies };
  } finally {
    if (!keep) rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Re-derive a recorded package verdict from its module rows' hashes alone: each row's
 * outcome from its two SHA-256s, then the package's. Returns the sentences that differ
 * (empty when the record is consistent). Used to check a committed reading offline.
 */
export function rederive(pkg) {
  const diffs = [];
  for (const r of pkg.modules) {
    let want;
    if (r.outcome === 'build-failed') want = r.builtSha256 === undefined ? 'build-failed' : 'not build-failed (it records built bytes)';
    else if (r.chainSha256 === undefined) want = 'missing-on-chain';
    else if (r.builtSha256 === undefined) want = 'missing-in-build';
    else want = r.chainSha256 === r.builtSha256 ? 'verified' : 'mismatch';
    if (want !== r.outcome) diffs.push(`module ${r.name}: recorded ${r.outcome}, its hashes say ${want}`);
  }
  const v = packageVerdict(pkg.modules.map(({ displayable, ...r }) => r));
  if (v.outcome !== pkg.outcome) diffs.push(`package: recorded ${pkg.outcome}, its modules say ${v.outcome}`);
  if (v.bundle !== pkg.bundle) diffs.push(`bundle: recorded ${pkg.bundle}, its modules say ${v.bundle}`);
  for (const [k, n] of Object.entries(v.counts)) {
    if (pkg.counts?.[k] !== n) diffs.push(`count ${k}: recorded ${pkg.counts?.[k]}, its modules say ${n}`);
  }
  if (pkg.modules.some((r) => r.displayable !== v.modules[0].displayable)) {
    diffs.push('a module\'s displayable flag disagrees with its bundle');
  }
  return diffs;
}

/**
 * The memory peak of the cgroup this process runs in (cgroup v2), in bytes, or null. The
 * cgroup's path is returned for diagnosis only; it names host-local units and is not recorded.
 */
export function cgroupMemoryPeak() {
  try {
    const line = readFileSync('/proc/self/cgroup', 'utf8').split('\n').find((l) => l.startsWith('0::'));
    if (!line) return null;
    const path = line.slice(3).trim();
    const peak = readFileSync(join('/sys/fs/cgroup', path, 'memory.peak'), 'utf8').trim();
    return { cgroup: path, peakBytes: Number(peak) };
  } catch { return null; }
}
