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
// verification rate say what that costs. `BUILD_PROFILES` holds exactly two, tried in
// `PROFILE_ORDER`:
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
//   v6        `default` plus the environment variable `MOVE_BYTECODE_VERSION=6`, which the
//             Move compiler reads to choose the bytecode version it writes. Packages
//             published while the chain's framework wrote version 6 do not reproduce under a
//             compiler that writes version 7 by default: every module then differs from the
//             byte after the magic (the version word) onward. Tried ONLY for a package whose
//             `default` build compiled and compared as a `mismatch` — never first, never
//             after a verified build, and never after a build that failed or a module that
//             went missing (those are not what a version word explains).
//
// Both attempts are kept in the package's result (`attempts`), so the `default` mismatch
// stays on the record beside the `v6` verdict, and the reading states the verification
// rate BOTH ways — `default` alone, and `default` or `v6` — so a second profile cannot
// silently inflate the figure (`verificationRates`). No other setting is tried: adding a
// profile is a decision to record, not a search to run until the bytes match (a search over
// settings would eventually "verify" by construction). A package that still differs under
// `v6` is classified (`CLASSIFICATIONS`), not searched further.
//
// ── THE BUILD TREE ────────────────────────────────────────────────────────────────────
//
// The located source is the package directory's `Move.toml` and `sources/**.move` at a
// commit, not a checkout. Each file is checked against the SHA-256 the resolution plan
// recorded for it before it is staged. A `local = "../x"` dependency is staged at its
// relative path, so the tree the compiler sees has the repository's own layout; its files
// must come from the same repository and commit, from a resolver the caller supplies (the
// plan's other located packages, or a fetch through the same blob-bound path).
//
// The compiler never fetches. Every `git` dependency the tree reaches, transitively, and the
// framework the compiler would add implicitly, is resolved by `sui-deps.mjs` from a
// dependency cache filled beforehand through the same pinned, blob-bound path, staged beside
// the package, and named by a `local` path in the staged manifests; only those dependency
// lines are rewritten, at the revisions and subdirectories the manifests named. A dependency
// missing from the cache refuses the build before the compiler starts, and the resolved set
// (repository, revision, commit, subdir, tree id) is recorded with the attempt.
//
// The compiler runs with its own `HOME` and `MOVE_HOME` under the scratch directory (or a
// cache directory the caller names), so no host configuration enters the build and the
// client configuration the CLI generates on first use stays in scratch. Its environment
// is set here in full (`PATH` is the compiler's own `bin`, `TMPDIR` the sandbox's `/tmp`)
// and git refuses every transport (`compilerNetworkEnv`): `sui move build` 1.81.1 has no
// offline flag, and with every dependency a `local` path it has no git transfer to make.
//
// And the compiler runs in a bubblewrap sandbox (`sandboxIsolation`, `sandboxArgv`), which
// is what decides what it can reach, whether or not it honours the environment:
//
//   - every namespace bubblewrap can unshare is new (`--unshare-all`): the network namespace
//     holds only a loopback interface that is down, so no TCP or UDP connection leaves it and
//     no name server is reachable; a user namespace in which no further one can be made
//     (`--disable-userns`); its own PID, IPC, UTS and cgroup namespaces;
//   - the filesystem is a new, empty root holding only: the compiler's Nix runtime closure,
//     read-only (`nix-store --query --requisites`, so its loader and libraries and nothing
//     else of /nix/store); the build directory, read-only, with the package directory, HOME
//     and MOVE_HOME read-write over it; a fresh tmpfs at /tmp; and its own /proc and a minimal
//     /dev. Only those paths are bound into the sandbox, and no socket is bound into it at
//     all: no /etc, /run, /var, /usr, /home (beyond the path down to the build directory) or
//     /nix/var is there, so no host socket — systemd-resolved's, nscd's, D-Bus's, a container
//     engine's, the Nix daemon's, an agent's, X11's or Wayland's — exists inside;
//   - the environment is cleared (`--clearenv`) and set from the list above; the session is
//     new (`--new-session`), and the sandbox ends with this process (`--die-with-parent`).
//
// bubblewrap is found by an absolute path that the flake pins (`SUI_SANDBOX_BWRAP`, set by
// the dev shells to nixpkgs' bubblewrap) or the caller names, never through PATH, and is
// refused unless it is a read-only Nix store file or a root-owned one. A host where the
// sandbox cannot be made (not Linux, no bubblewrap, a compiler outside the Nix store, user
// namespaces disabled) refuses the build before the compiler starts.
//
// Limits, stated: the compiler is an external binary, so this module can bound its time
// (`timeoutMs`) but not its memory; the caller runs it under a resource-limited unit.

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, posix } from 'node:path';

import {
  defaultDependencyCacheDir, dependencyCache, dependencyEntries, resolveOfflineGraph, SYSTEM_DEPENDENCIES,
} from './sui-deps.mjs';
import { moduleSelfId } from './sui-packages.mjs';
import { ensurePrivateDir, safeRepoPath } from './sui-source.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/**
 * The verification reading's own format tag. @2: each package records its `attempts` (one per
 * profile tried) and its `classification`, and the reading states `rates` both ways.
 */
export const VERIFY_FORMAT = 'blocktracer/sui-source-verify@2';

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

/** The named build profiles. See the header for why there are two and when each runs. */
export const BUILD_PROFILES = Object.freeze({
  default: Object.freeze({
    args: Object.freeze(['--build-env', 'mainnet']),
    env: Object.freeze({}),
    description: 'compiler defaults; Move.toml as published; dependencies resolved for Sui mainnet',
    tried: 'always',
  }),
  v6: Object.freeze({
    args: Object.freeze(['--build-env', 'mainnet']),
    env: Object.freeze({ MOVE_BYTECODE_VERSION: '6' }),
    description: 'default, writing Move bytecode version 6',
    tried: 'only when the default build compiled and its comparison is a mismatch',
  }),
});

/** The order profiles are tried in; each after the first only on the previous one's mismatch. */
export const PROFILE_ORDER = Object.freeze(['default', 'v6']);

/**
 * What a package's attempts amount to, closed. Decided by `classify`, in this order:
 *
 *   verified                    the `default` build reproduces every module
 *   verified-v6                 `default` was a mismatch and the `v6` build reproduces every module
 *   not-reproduced-named-address-0x0
 *                               a built module names itself at 0x0 where the module that ran
 *                               names its published address: the package's Move.toml binds its
 *                               own named address to 0x0, and the self address is part of every
 *                               module's bytes, so no compiler setting can reproduce it
 *   not-reproduced-compiler-era `v6` wrote bytecode version 6 (the chain's) and the lengths or
 *                               bytes still differ: the package came from an older compiler
 *   not-reproduced              anything else (a failed build, a missing module, a `default`
 *                               mismatch whose `v6` build did not write version 6)
 *
 * Only the two `verified*` classifications keep the bundle.
 */
export const CLASSIFICATIONS = Object.freeze({
  verified: 'reproduced under the default profile',
  'verified-v6': 'not reproduced under default; reproduced under v6',
  'not-reproduced-named-address-0x0': 'not reproduced (named address 0x0): the build names the package at 0x0, the chain at its published address',
  'not-reproduced-compiler-era': 'not reproduced (compiler era): v6 writes the chain\'s bytecode version and the modules still differ',
  'not-reproduced': 'not reproduced',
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

/** The `[package] name` of a Move.toml (read as TOML, see `dependencyEntries`), or null. */
export function movePackageName(text) {
  return dependencyEntries(text).package.name;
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
    // Read as TOML, every spelling of the dependency table included, so a `local` path in any
    // of them is checked below; a manifest whose dependencies cannot all be read is refused.
    const parsed = dependencyEntries(tomlBytes.toString('utf8'));
    if (parsed.problems.length) throw new Error(`${b.path || '.'}: ${parsed.problems.join('; ')}`);
    for (const { name, fields: d } of parsed.dependencies) {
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
 * An address nothing listens on (the discard port on loopback): the compiler's HTTP clients
 * are pointed at it as their proxy, so a request the build should not make fails at once.
 */
export const NO_ROUTE_PROXY = 'http://127.0.0.1:9';

/**
 * The part of the compiler's environment that keeps git off every transport, and the git
 * configuration file it names, written into the compiler's scratch `home`:
 *
 *   GIT_ALLOW_PROTOCOL=''     an empty list: git refuses every transport before connecting
 *                             (https://git-scm.com/docs/git#Documentation/git.txt-GITALLOWPROTOCOL)
 *   GIT_CONFIG_GLOBAL         `<home>/.gitconfig`: `protocol.allow = never` with no exception,
 *                             no credential helper
 *   GIT_CONFIG_NOSYSTEM=1     no system configuration
 *   *_proxy                   `NO_ROUTE_PROXY`, and `no_proxy` empty
 *
 * The file transport is refused too: every dependency is a `local` path, which the compiler
 * reads as a directory, so it has no git transfer to make. (Inside the sandbox there is no
 * git binary at all; these settings are what a git would meet.) Returns the variables; the
 * caller's own environment is not consulted.
 */
export function compilerNetworkEnv(home) {
  mkdirSync(home, { recursive: true });
  const gitconfig = join(home, '.gitconfig');
  writeFileSync(gitconfig, '[protocol]\n\tallow = never\n[credential]\n\thelper =\n');
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_ALLOW_PROTOCOL: '',
    http_proxy: NO_ROUTE_PROXY, https_proxy: NO_ROUTE_PROXY, all_proxy: NO_ROUTE_PROXY,
    HTTP_PROXY: NO_ROUTE_PROXY, HTTPS_PROXY: NO_ROUTE_PROXY, ALL_PROXY: NO_ROUTE_PROXY,
    no_proxy: '', NO_PROXY: '',
  };
}

/** What bounds a compile, as recorded with a build (no host path). */
export const COMPILER_NETWORK = Object.freeze({
  gitAllowProtocol: '', gitProtocolAllow: 'never', proxy: NO_ROUTE_PROXY,
  sandbox: 'bubblewrap: every namespace new (network: loopback only, down; no nested user namespace); '
    + 'a new root holding the compiler\'s Nix closure read-only, the build directory read-only with the '
    + 'package, HOME and MOVE_HOME read-write, a fresh /tmp, /proc and /dev; environment cleared and set',
});

// ── THE SANDBOX ───────────────────────────────────────────────────────────────────────

/**
 * The bubblewrap options every sandboxed run starts with (bwrap(1),
 * https://github.com/containers/bubblewrap): every namespace new, a user namespace in which
 * no further one can be created, all capabilities dropped, a new session, the sandbox killed
 * with its parent, and the environment cleared.
 */
export const SANDBOX_FLAGS = Object.freeze(['--unshare-all', '--unshare-user', '--disable-userns',
  '--cap-drop', 'ALL', '--die-with-parent', '--new-session', '--clearenv']);

/** A Nix store path (`/nix/store/<32 base-32 chars>-<name>`), and what follows it. */
const STORE_PATH = /^(\/nix\/store\/[0-9a-df-np-sv-z]{32}-[^/\s]+)(\/.*)?$/;

/** Where `nix-store` is looked for when the caller names none: multi-user Nix, then NixOS. */
export const NIX_STORE_CANDIDATES = Object.freeze(['/nix/var/nix/profiles/default/bin/nix-store',
  '/run/current-system/sw/bin/nix-store']);

const plainPath = (p) => typeof p === 'string' && p.startsWith('/') && !/[\0\n]/.test(p);

/**
 * The bubblewrap argument list that runs `argv` with only `closure` and `ro` visible read-only
 * and `rw` read-write, `env` as its whole environment, in `cwd`. Each path is bound at its own
 * name. The order is bubblewrap's order of mounting: /proc, /dev and the /tmp tmpfs first, so
 * a bind below /tmp lands on the new tmpfs, then the read-only binds, then the read-write ones
 * over them.
 */
export function sandboxArgv({ closure, ro = [], rw = [], env = {}, cwd, argv }) {
  const a = [...SANDBOX_FLAGS];
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`'${k}' is not an environment variable name`);
    a.push('--setenv', k, String(v));
  }
  a.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');
  for (const [flag, list] of [['--ro-bind', closure], ['--ro-bind', ro], ['--bind', rw]]) {
    for (const p of list) {
      if (!plainPath(p)) throw new Error(`'${p}' is not an absolute path to bind`);
      a.push(flag, p, p);
    }
  }
  if (cwd !== undefined) {
    if (!plainPath(cwd)) throw new Error(`'${cwd}' is not an absolute directory`);
    a.push('--chdir', cwd);
  }
  return [...a, '--', ...argv];
}

/**
 * `{ path }`, the real path of an executable named by an absolute path that nobody but root
 * can change — a Nix store file with no write bit, or a root-owned file, writable only by
 * root, in a root-owned directory writable only by root — or `{ refusal }`. `what` names it.
 */
export function pinnedExecutable(path, what) {
  if (typeof path !== 'string' || path === '') return { refusal: `${what} is not named` };
  if (!plainPath(path)) return { refusal: `${what} '${path}' is not an absolute path` };
  let real;
  let st;
  try { real = realpathSync(path); st = statSync(real); } catch { return { refusal: `${what} '${path}' does not exist` }; }
  if (!st.isFile() || !(st.mode & 0o111)) return { refusal: `${what} '${path}' is not an executable file` };
  if (STORE_PATH.test(real)) {
    if (st.mode & 0o222) return { refusal: `${what} '${path}' is a Nix store file that is writable` };
    return { path: real };
  }
  const d = statSync(dirname(real));
  if (st.uid !== 0 || (st.mode & 0o022) || d.uid !== 0 || (d.mode & 0o022)) {
    return { refusal: `${what} '${path}' is neither in the Nix store nor a root-owned file only root can change` };
  }
  return { path: real };
}

/**
 * The Nix runtime closure of `executable`: `{ closure: [store paths], executable: real path }`
 * from `nix-store --query --requisites` (https://nix.dev/manual/nix/latest/command-ref/nix-store/query),
 * or `{ refusal }` when the executable is not in the Nix store or the query cannot be made.
 * `nixStore` names nix-store (default: `SUI_SANDBOX_NIX_STORE`, then `NIX_STORE_CANDIDATES`),
 * checked by `pinnedExecutable`; `run` is the process seam.
 */
export function storeClosure(executable, { nixStore = process.env.SUI_SANDBOX_NIX_STORE, run = execFileSync } = {}) {
  let real;
  try { real = realpathSync(String(executable)); } catch { return { refusal: `'${executable}' does not exist` }; }
  const m = STORE_PATH.exec(real);
  if (m === null) return { refusal: `'${executable}' is not in the Nix store, so its runtime closure cannot be listed` };
  const ns = pinnedExecutable(nixStore ?? NIX_STORE_CANDIDATES.find((p) => existsSync(p)), 'nix-store');
  if (ns.refusal) return { refusal: `the runtime closure cannot be listed: ${ns.refusal}` };
  let out;
  try {
    // Run by its checked real path, under the name it was called by: Nix installs `nix-store`
    // as a link to one `nix` binary that dispatches on its argv[0].
    out = run(ns.path, ['--query', '--requisites', m[1]], { encoding: 'utf8', timeout: 60_000, argv0: 'nix-store',
      env: { PATH: '/usr/bin:/bin', ...(process.env.HOME ? { HOME: process.env.HOME } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { return { refusal: `nix-store --query --requisites ${m[1]} failed: ${String(e.message).split('\n')[0]}` }; }
  const paths = String(out).split('\n').filter(Boolean);
  if (paths.length === 0 || !paths.every((p) => STORE_PATH.test(p) && STORE_PATH.exec(p)[2] === undefined)
      || !paths.includes(m[1])) {
    return { refusal: `nix-store did not answer a closure of ${m[1]}` };
  }
  return { closure: [...new Set(paths)].sort(), executable: real };
}

/** Whether bubblewrap can make the sandbox: `executable --version` inside it exits 0. */
function probeSandbox({ bwrap, closure, executable }) {
  try {
    execFileSync(bwrap, sandboxArgv({ closure, env: { PATH: dirname(executable) }, argv: [executable, '--version'] }),
      { env: {}, stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 });
    return true;
  } catch (e) { return String(e.stderr || e.message).trim().split('\n').pop(); }
}

/**
 * How the compiler `sui` is sandboxed on this host: `{ kind: 'bwrap', bwrap, closure,
 * executable }`, or `{ refusal }` when it cannot be (not Linux; bubblewrap not named, or not
 * a pinned executable; `sui` outside the Nix store; bubblewrap unable to make the namespaces,
 * as where user namespaces are disabled or restricted, which Ubuntu's AppArmor default does).
 * `bwrap` defaults to `SUI_SANDBOX_BWRAP`, which the flake's dev shells set; `platform`,
 * `closureOf` and `probe` are the seams. The environment settings of `compilerNetworkEnv`
 * apply as well; they are not a substitute, because a client that ignores the proxy variables
 * would still connect.
 */
export function sandboxIsolation({ sui, platform = process.platform, bwrap = process.env.SUI_SANDBOX_BWRAP,
                                   nixStore, closureOf = storeClosure, probe = probeSandbox } = {}) {
  if (platform !== 'linux') {
    return { refusal: `the compiler cannot be sandboxed on ${platform}: bubblewrap needs Linux namespaces` };
  }
  const b = pinnedExecutable(bwrap, 'bubblewrap (SUI_SANDBOX_BWRAP, or --bwrap)');
  if (b.refusal) return { refusal: `the compiler cannot be sandboxed: ${b.refusal}` };
  const c = closureOf(sui, nixStore === undefined ? {} : { nixStore });
  if (c.refusal) return { refusal: `the compiler cannot be sandboxed: ${c.refusal}` };
  const ok = probe({ bwrap: b.path, closure: c.closure, executable: c.executable });
  if (ok !== true) {
    return { refusal: `bubblewrap could not make the sandbox on this host (${ok}), so the compiler is not started` };
  }
  return { kind: 'bwrap', bwrap: b.path, closure: c.closure, executable: c.executable };
}

/**
 * The sandbox used when the process seam is replaced: bubblewrap's arguments are built as for a
 * real run, assumed rather than probed, with an empty closure and the compiler as named.
 */
export const ASSUMED_SANDBOX = Object.freeze({ kind: 'bwrap', bwrap: '/nonexistent/bwrap',
  closure: Object.freeze([]), executable: null, assumed: true });

const hostIsolation = new Map();
/** `sandboxIsolation()` for the real process seam (made once per compiler), `ASSUMED_SANDBOX` for a stub. */
const defaultIsolation = (runImpl, sui) => {
  if (runImpl !== runProcess) return ASSUMED_SANDBOX;
  if (!hostIsolation.has(sui)) hostIsolation.set(sui, sandboxIsolation({ sui }));
  return hostIsolation.get(sui);
};

/**
 * Run `sui move build` for `packageDir` with a named profile, inside the sandbox
 * (`isolation`, as `sandboxIsolation`; refused when it is not one). `buildRoot` is the build
 * directory, visible read-only (default: the package directory); the package directory,
 * `home` and `moveHome` are read-write. Returns `{ ok, argv, ms, exitCode, signal, stderrTail,
 * modules: [{ name, bytes }] }`; the modules are the ROOT package's own
 * (`build/<name>/bytecode_modules/*.mv`, not its `dependencies/`). `runImpl(file, args, opts)`
 * is the process seam (a promise of `{ code, signal, stdout, stderr }`); it is handed
 * bubblewrap and its arguments, the compiler's environment among them as `--setenv` pairs.
 */
export async function buildPackage({ sui, packageDir, profile = 'default', home, moveHome, buildRoot,
                                     timeoutMs = BUILD_TIMEOUT_MS, runImpl = runProcess, isolation }) {
  const p = BUILD_PROFILES[profile];
  if (p === undefined) throw new Error(`'${profile}' is not a build profile`);
  const iso = isolation ?? defaultIsolation(runImpl, sui);
  if (iso.refusal || iso.kind !== 'bwrap' || typeof iso.bwrap !== 'string' || !Array.isArray(iso.closure)) {
    throw new Error(`the compiler was not started: ${iso.refusal ?? 'no sandbox'}`);
  }
  const name = movePackageName(readFileSync(join(packageDir, 'Move.toml'), 'utf8'));
  if (name === null) throw new Error(`${packageDir}/Move.toml names no package`);
  // The name becomes a directory segment (`build/<name>/`), so it must be a plain one.
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name) || name.includes('..')) {
    throw new Error(`${packageDir}/Move.toml names package '${name}', which is not a plain name`);
  }
  mkdirSync(home, { recursive: true });
  mkdirSync(moveHome, { recursive: true });
  const exe = iso.executable ?? sui;
  const args = ['move', 'build', '--path', packageDir, ...p.args];
  // The whole environment the compiler sees: nothing is inherited (`--clearenv`).
  const env = {
    PATH: dirname(exe),
    HOME: home,
    MOVE_HOME: moveHome,
    TMPDIR: '/tmp',
    ...compilerNetworkEnv(home),
    // The profile's own variables last, so nothing above can override them.
    ...p.env,
  };
  const argv = sandboxArgv({ closure: iso.closure, ro: [buildRoot ?? packageDir], rw: [packageDir, home, moveHome],
                             env, cwd: packageDir, argv: [exe, ...args] });
  const t0 = Date.now();
  const r = await runImpl(iso.bwrap, argv, { cwd: packageDir, env: {}, timeoutMs });
  const ms = Date.now() - t0;
  const out = join(packageDir, 'build', name, 'bytecode_modules');
  const modules = existsSync(out)
    ? readdirSync(out).filter((f) => f.endsWith('.mv')).sort()
      .map((f) => ({ name: f.slice(0, -3), bytes: readFileSync(join(out, f)) }))
    : [];
  const stderrTail = `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').slice(-40).join('\n');
  return { ok: r.code === 0 && modules.length > 0, argv: ['sui', ...args.slice(0, 2), '--path', '<package>', ...p.args],
           env: { ...p.env }, network: { ...COMPILER_NETWORK, isolation: iso.kind }, ms, exitCode: r.code, signal: r.signal ?? null,
           stderrTail, modules, packageName: name };
}

/**
 * A compiler log fit for a published reading. The log names the scratch directory and the
 * compiler binary's host path (a failed process's message repeats its command line), so both
 * are replaced, by `<build>` and `sui`. And the CLI, finding no client configuration in its
 * scratch HOME, generates one with a fresh keypair and prints that key's address and SECRET
 * RECOVERY PHRASE: the key is throwaway and lives only in scratch, but a recovery phrase is
 * never published, so those lines are dropped.
 */
export function publishableLog(text, { work, sui, also = [] }) {
  let out = String(text);
  if (work) out = out.split(work).join('<build>');
  for (const p of [...also, sui]) if (p) out = out.split(p).join('sui');
  return out.split('\n')
    .filter((l) => !SECRET_LINE.test(l))
    .join('\n');
}

/**
 * A line that carries, or announces, key material: the CLI's "Generated new keypair" and
 * "Secret Recovery Phrase" lines, a bracketed list of 12 to 24 lowercase words (the shape the
 * CLI prints a BIP-39 phrase in, should its wording change), and an encoded Sui private key
 * (`suiprivkey1…`, the keystore's export form). `publishableLog` drops such lines, and the
 * offline check refuses a reading that still holds one.
 */
export const SECRET_LINE = /recovery phrase|generated new keypair|mnemonic|suiprivkey1|\[\s*(?:[a-z]+\s+){11,23}[a-z]+\s*\]/i;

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
 *   scratch       a private directory to build in (`ensurePrivateDir`: created 0700 when
 *                 missing, refused when another user owns it, others can write to it or its
 *                 path holds a symbolic link); each build gets a fresh `build-XXXXXX` in it,
 *                 removed afterwards unless `keep`
 *   moveHome      the compiler's own cache directory (default: inside scratch); with the
 *                 dependencies staged locally it should stay empty
 *   depCache      the dependency cache directory (default: `<scratch>/dependencies`)
 *   fetchDependency  optional `async ({ repository, revision, subdir }) => void` filling the
 *                 cache for a dependency it lacks, through the pinned path (`fetchIntoCache`);
 *                 without it, the cache must already hold the whole graph
 *   compilerVersion  `sui --version`'s answer, which decides the implicit framework dependencies
 *   bindings      `committedBindings` (sui-deps.mjs): the commit each named revision is bound to
 *   resolveRevision  optional `async ({ repository, revision }) => commit | null` asking
 *                 github.com now (`gitResolveRevision`); a disagreement with `bindings` refuses
 *   systemDependencies  the implicit framework's revision (default `SYSTEM_DEPENDENCIES`)
 *   isolation     as `sandboxIsolation()` (the default for the real process seam); a refusal
 *                 is `build-failed` with its reason, and the compiler is not run
 *
 * Returns the package verdict plus `{ profile, build, dependencies }`. A tree that cannot be
 * staged (an unresolved local dependency, a file that is not the plan's, a dependency missing
 * from the cache or a manifest the rewrite cannot carry) is `build-failed` with the reason,
 * and the compiler is not run.
 */
export async function verifyBundle({ bundle, chainModules, resolveLocal = async () => null, sui,
                                     profile = 'default', scratch, moveHome, keep = false,
                                     runImpl = runProcess, timeoutMs = BUILD_TIMEOUT_MS,
                                     depCache, fetchDependency, compilerVersion, isolation,
                                     bindings, resolveRevision, systemDependencies = SYSTEM_DEPENDENCIES }) {
  if (!Object.hasOwn(BUILD_PROFILES, profile)) throw new Error(`'${profile}' is not a build profile`);
  if (!Array.isArray(chainModules) || chainModules.length === 0) {
    throw new Error('verification needs the module bytes that ran');
  }
  // The scratch directory must be the user's own and private (`ensurePrivateDir`): what the
  // compiler reads is staged in it, so a directory someone else can write to is refused.
  const work = mkdtempSync(join(ensurePrivateDir(scratch), 'build-'));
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
    // The located repository's own packages: the root and the local dependencies staged
    // beside it. Their manifests, and every dependency they reach, are resolved offline.
    const tree = join(work, 'tree');
    const repoPackages = [{ path: bundle.path }, ...staged.local].map((l) => ({
      dir: l.path === '' ? tree : join(tree, ...l.path.split('/')), label: l.path || '.' }));
    const graph = await resolveOfflineGraph({ packages: repoPackages, work,
      cache: dependencyCache(depCache ?? defaultDependencyCacheDir()), systemDependencies,
      ...(bindings ? { bindings } : {}), ...(resolveRevision ? { resolveRevision } : {}),
      ...(fetchDependency ? { fetch: fetchDependency } : {}), compilerVersion });
    if (!graph.ok) {
      return { profile, ...packageVerdict(buildFailedRows(chainModules)),
               build: { ran: false, reason: `the dependency graph is not available offline: ${graph.reason}` },
               dependencies: { ...dependencies, missing: graph.missing } };
    }
    dependencies.resolved = graph.resolved;
    dependencies.rewritten = graph.rewritten;
    const iso = isolation ?? defaultIsolation(runImpl, sui);
    if (iso.refusal) {
      return { profile, ...packageVerdict(buildFailedRows(chainModules)),
               build: { ran: false, reason: iso.refusal }, dependencies };
    }
    const b = await buildPackage({ sui, packageDir: staged.packageDir, profile, runImpl, timeoutMs, isolation: iso,
                                   buildRoot: work, home: join(work, 'home'), moveHome: moveHome ?? join(work, 'move-home') });
    // The bytecode versions the build wrote, read from the modules themselves: what `v6`
    // is classified by (see `classify`), and recorded because the built bytes are not.
    const binaryVersions = [...new Set(b.modules.map((m) => selfOf(m.bytes)?.binaryVersion ?? null))]
      .sort((x, y) => (x ?? -1) - (y ?? -1));
    const build = { ran: true, argv: b.argv, env: b.env, network: b.network, ms: b.ms, exitCode: b.exitCode, signal: b.signal,
                    packageName: b.packageName, modulesBuilt: b.modules.length, binaryVersions };
    if (!b.ok) {
      return { profile, ...packageVerdict(buildFailedRows(chainModules)),
               build: { ...build, reason: 'the compiler failed or produced no module',
                        log: publishableLog(b.stderrTail, { work, sui, also: iso.executable ? [iso.executable] : [] }) },
               dependencies };
    }
    return { profile, ...packageVerdict(compareModules(chainModules, b.modules)), build, dependencies };
  } finally {
    // The scratch HOME holds the client configuration and keystore the CLI generates on its
    // first run, with a fresh private key. Nothing reads it afterwards, so it goes even when
    // `keep` asks for the build tree to stay.
    rmSync(join(work, 'home'), { recursive: true, force: true });
    if (!keep) rmSync(work, { recursive: true, force: true });
  }
}

/** The all-zero address a Move.toml's `name = "0x0"` binds a package to before publication. */
export const ZERO_ADDRESS = `0x${'0'.repeat(64)}`;

/**
 * A package's classification from its attempts (`[{ profile, outcome, modules, build }]`, in
 * the order tried). See `CLASSIFICATIONS` for the order the rules are applied in. Reads only
 * recorded fields — module outcomes, the self-address diagnosis on mismatching rows, and the
 * bytecode versions a build wrote — so a committed reading re-derives it offline.
 */
export function classify(attempts) {
  const hit = attempts.find((a) => a.outcome === 'verified');
  if (hit) return hit.profile === 'default' ? 'verified' : `verified-${hit.profile}`;
  const zeroSelf = attempts.some((a) => a.modules.some((m) => m.outcome === 'mismatch'
    && m.selfAddress?.built === ZERO_ADDRESS && m.selfAddress?.chain !== ZERO_ADDRESS));
  if (zeroSelf) return 'not-reproduced-named-address-0x0';
  const v6 = attempts.find((a) => a.profile === 'v6');
  if (v6 && v6.outcome === 'mismatch' && v6.build?.ran
      && JSON.stringify(v6.build.binaryVersions) === '[6]') return 'not-reproduced-compiler-era';
  return 'not-reproduced';
}

/** The package-level fields that follow from its attempts. */
function packageOf(attempts) {
  const matched = attempts.find((a) => a.outcome === 'verified');
  return {
    matchedProfile: matched ? matched.profile : null,
    classification: classify(attempts),
    outcome: attempts[attempts.length - 1].outcome,
    bundle: matched ? 'verified' : 'discarded',
  };
}

/**
 * Verify one located bundle under the profiles in `PROFILE_ORDER`: `default` first, and the
 * next profile only when the previous one compiled and compared as a `mismatch`. Takes
 * `verifyBundle`'s arguments except `profile`. Returns
 * `{ attempts: [verdict…], matchedProfile, classification, outcome, bundle }`, every attempt
 * kept, so a `default` mismatch stays in the result beside the `v6` verdict.
 */
export async function verifyPackage(args) {
  if (Object.hasOwn(args, 'profile')) throw new Error('verifyPackage chooses its own profiles');
  const attempts = [];
  for (const profile of PROFILE_ORDER) {
    const prev = attempts[attempts.length - 1];
    if (prev !== undefined && prev.outcome !== 'mismatch') break;
    attempts.push(await verifyBundle({ ...args, profile }));
  }
  return { attempts, ...packageOf(attempts) };
}

/**
 * The verification rate, both ways, over a reading's packages: how many verify under
 * `default` alone, and how many under `default` or `v6`, each out of the located packages
 * and out of every package entered (`entered` = located + the plan's not-located ones).
 */
export function verificationRates(packages, notLocatedCount) {
  const located = packages.length;
  const entered = located + notLocatedCount;
  const defaultOnly = packages.filter((p) => p.attempts?.[0]?.profile === 'default'
    && p.attempts[0].outcome === 'verified').length;
  const defaultOrV6 = packages.filter((p) => (p.attempts ?? []).some((a) => a.outcome === 'verified')).length;
  return {
    defaultOnly: { verified: defaultOnly, located, entered },
    defaultOrV6: { verified: defaultOrV6, located, entered },
  };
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
 * Re-derive a recorded package (`{ attempts, matchedProfile, classification, outcome, bundle }`)
 * offline: every attempt from its hashes (`rederive`), the order the profiles were tried in
 * (`default` first; each later one only after a `mismatch`; none after a verified one), and the
 * package-level fields from the attempts. Returns the sentences that differ.
 */
export function rederivePackage(pkg) {
  const diffs = [];
  const attempts = pkg.attempts;
  if (!Array.isArray(attempts) || attempts.length === 0) return ['the package records no attempt'];
  attempts.forEach((a, i) => {
    if (a.profile !== PROFILE_ORDER[i]) {
      diffs.push(`attempt ${i + 1}: profile '${a.profile}', the order says '${PROFILE_ORDER[i] ?? 'none'}'`);
    }
    if (i > 0 && attempts[i - 1].outcome !== 'mismatch') {
      diffs.push(`attempt ${i + 1} (${a.profile}) ran after a ${attempts[i - 1].outcome}; it runs only after a mismatch`);
    }
    for (const d of rederive(a)) diffs.push(`${a.profile}: ${d}`);
    if (a.build?.ran) {
      const env = BUILD_PROFILES[a.profile]?.env;
      if (env && JSON.stringify(a.build.env ?? {}) !== JSON.stringify(env)) {
        diffs.push(`${a.profile}: built with env ${JSON.stringify(a.build.env)}, the profile's is ${JSON.stringify(env)}`);
      }
      // The recorded versions are a measurement (the built bytes are not committed), but a
      // mismatching module's own diagnosis names the version it was built at, and the two
      // must agree.
      const named = [...new Set(a.modules.filter((m) => m.binaryVersion).map((m) => m.binaryVersion.built))];
      const omitted = named.filter((v) => !(a.build.binaryVersions ?? []).includes(v));
      if (omitted.length) {
        diffs.push(`${a.profile}: modules were built at version ${omitted.join(', ')}, which the build's `
          + `recorded versions [${a.build.binaryVersions ?? 'none'}] omit`);
      }
    }
  });
  const last = attempts[attempts.length - 1];
  if (last.outcome === 'mismatch' && attempts.length < PROFILE_ORDER.length) {
    diffs.push(`the last attempt (${last.profile}) is a mismatch, and ${PROFILE_ORDER[attempts.length]} was not tried`);
  }
  const want = packageOf(attempts);
  for (const [k, v] of Object.entries(want)) {
    if (pkg[k] !== v) diffs.push(`${k}: recorded ${pkg[k]}, its attempts say ${v}`);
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
