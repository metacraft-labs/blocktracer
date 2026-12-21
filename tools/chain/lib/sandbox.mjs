// sandbox.mjs — the bubblewrap sandbox every child process this tooling confines runs in.
//
// One sandbox, used twice: `sui-verify.mjs` starts the Move compiler in it with no network
// at all, and `egress-proxy.mjs` starts the fetch clients (Node and git) in it with the egress
// proxy's UNIX socket as their only way out. Both start from `SANDBOX_FLAGS` and build their
// argument lists with `sandboxArgv`, and both find bubblewrap and the programs they run by
// absolute paths nobody but root can change (`pinnedExecutable`), each bound into the sandbox
// with its own Nix runtime closure and nothing else of /nix/store (`storeClosure`).
//
// bubblewrap: https://github.com/containers/bubblewrap (bwrap(1)).

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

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
 * name, except the `[source, target]` pairs of `roAt`, each a read-only file or directory bound
 * at another name (a host file whose real path is not the name a program looks it up by). The
 * order is bubblewrap's order of mounting: /proc, /dev and the /tmp tmpfs first, so a bind
 * below /tmp lands on the new tmpfs, then the read-only binds, then the read-write ones over
 * them.
 */
export function sandboxArgv({ closure, ro = [], roAt = [], rw = [], env = {}, cwd, argv }) {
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
    if (flag === '--ro-bind' && list === ro) {
      for (const pair of roAt) {
        if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(plainPath)) {
          throw new Error(`'${pair}' is not a pair of absolute paths to bind`);
        }
        a.push('--ro-bind', pair[0], pair[1]);
      }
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
