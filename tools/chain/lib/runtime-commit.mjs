// Which commit a runtime (or recorder) directory is at — read from that directory ITSELF.
//
// The revision a runtime reports becomes `provenance.runtimeCommit`, every re-decided row's
// `recordedBy`, the key the capability gate looks up in `runtime-capabilities.json`, and —
// through `ingest.nim:recorderForTx` -> `deriveTraceArtifactId` — every container's `/t/**`
// address. A wrong value does not fail anywhere: it silently files new bytes under another
// recorder's identity. So the value has exactly two trusted sources, and nothing else:
//
//   1. GIT, ONLY WHEN THE DIRECTORY IS ITS OWN REPOSITORY'S TOP LEVEL. `git rev-parse HEAD`
//      run in a directory that is not a repository walks UP the tree and answers with the
//      HEAD of whatever repository encloses it — a workspace checkout, a scratch directory
//      under a home that is itself versioned — and exits 0. Every caller used to trust that
//      answer. A dir is trusted only when `git rev-parse --show-toplevel` names the dir
//      itself (compared after `realpath` on both sides, so a symlinked path matches).
//   2. THE `.runtime-commit` STAMP, which a packaged runtime carries because it has no
//      `.git` (`tools/chain/nix/default.nix` writes the pinned revision there). It must look
//      like a full commit id — 40 hex digits (SHA-1) or 64 (SHA-256) — or it is refused:
//      an empty or truncated stamp is not a revision.
//
// A real checkout wins over a stamp, as before: a stamp in a checkout could be stale.
// Anything else is REFUSED with the reason, and each caller keeps its own contract for what
// a refusal means (an empty string, a `null`, or a hard stop).
//
// git reference: https://git-scm.com/docs/git-rev-parse#Documentation/git-rev-parse.txt---show-toplevel

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** A full git object id: SHA-1 (40) or SHA-256 (64), lowercase as git prints it. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const RUNTIME_COMMIT_STAMP = '.runtime-commit';

/** Environment for a git child that cannot prompt and cannot be steered at another
 *  repository. A caller running under a git hook inherits `GIT_DIR` / `GIT_WORK_TREE`,
 *  which would make `git -C <dir>` answer about the HOOK's repository instead of `<dir>`. */
function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) delete env[k];
  return env;
}

/** Run git against `dir` (absolute), independent of the caller's cwd. */
function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args],
    { cwd: dir, encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
}

function realOrNull(p) {
  try { return realpathSync(p); } catch { return null; }
}

/**
 * Read the commit the runtime directory `dir` is at.
 *
 * @returns {{ commit: string, source: 'git' | 'stamp' | '', problem: string }}
 *   `commit` is a full commit id, or '' with `problem` saying why none could be trusted.
 */
export function readRuntimeCommit(dir) {
  const real = realOrNull(resolve(String(dir ?? '')));
  if (!real) {
    return { commit: '', source: '', problem: `${resolve(String(dir ?? ''))} does not exist` };
  }

  // (1) git, only for a directory that IS the top level of its own repository.
  const top = git(real, ['rev-parse', '--show-toplevel']);
  const topReal = top.ok && top.out ? realOrNull(top.out) : null;
  const ownRepo = topReal !== null && topReal === real;
  if (ownRepo) {
    const head = git(real, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (head.ok && COMMIT_ID.test(head.out)) return { commit: head.out, source: 'git', problem: '' };
  }

  // (2) the packaged runtime's stamp.
  const stampPath = join(real, RUNTIME_COMMIT_STAMP);
  if (existsSync(stampPath)) {
    let stamp;
    try { stamp = readFileSync(stampPath, 'utf8').trim(); } catch (e) {
      return { commit: '', source: '', problem: `${stampPath} cannot be read: ${e.message}` };
    }
    if (COMMIT_ID.test(stamp)) return { commit: stamp, source: 'stamp', problem: '' };
    return { commit: '', source: '',
      problem: `${stampPath} is ${stamp === '' ? 'empty' : `[${stamp.slice(0, 80)}]`}, `
        + 'not a full commit id (40 or 64 lowercase hex digits)' };
  }

  // (3) refused, saying which of the two sources was missing and why.
  const why = ownRepo
    ? `${real} is a git checkout whose HEAD is not a commit`
    : topReal
      ? `${real} is not a git checkout itself: it sits inside the repository at ${topReal}, `
        + 'whose HEAD says nothing about this directory'
      : `${real} is not a git checkout`;
  return { commit: '', source: '', problem: `${why}, and has no ${RUNTIME_COMMIT_STAMP} stamp` };
}

/** The commit `dir` is at (its own git HEAD, or its `.runtime-commit` stamp), or ''. */
export function runtimeCommitAt(dir) {
  return readRuntimeCommit(dir).commit;
}
