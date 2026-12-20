// sui-source.mjs — where the source of a Sui package that ran is published, and the one
// path through which it is fetched.
//
// ── WHAT IT ANSWERS ───────────────────────────────────────────────────────────────────
//
// A Sui fullnode serves a package's module BYTES and never its source, so the bytes come
// from the chain (`sui-packages.mjs` decodes them out of the capture's transcript) and the
// source from one of two keyless origins, chosen by the package:
//
//   system packages   0x1, 0x2, 0x3, 0xb, 0xdee9 are upgraded in place by the protocol, so
//                     the framework that ran is the one the transaction's EPOCH ran. Sui
//                     records, per protocol version, the git revision of its own repository
//                     the framework was built from and each package's path in it, in
//                     `crates/sui-framework-snapshot/manifest.json`
//                     (https://github.com/MystenLabs/sui/blob/main/crates/sui-framework-snapshot/manifest.json).
//                     The same directory holds the compiled framework per protocol
//                     (`bytecode_snapshot/<protocol>/<package id>`, a BCS `SystemPackage { id,
//                     bytes: Vec<Vec<u8>>, dependencies }`, crates/sui-framework/src/lib.rs),
//                     so the revision is tied to the chain's bytes BEFORE any compile: the
//                     module bytes the chain held for the package must equal the snapshot's
//                     for that protocol, or the protocol does not name this version.
//
//   other packages    the Move Registry (MVR, https://mainnet.mvr.mystenlabs.com). Its
//                     `POST /v1/reverse-resolution/bulk` names a package's registered name
//                     from a storage id (it matches the id itself or any version sharing its
//                     original id), and `GET /v1/names/<name>/<version>` answers that
//                     version's `package_address` and `git_info { repository_url, path, tag }`
//                     (routes and SQL: github.com/MystenLabs/mvr, crates/mvr-api/src/route.rs,
//                     handlers/reverse_resolution.rs, data/package_by_name_loader.rs). The
//                     version asked for is the version that RAN (S1's identity), never the
//                     latest, and the answer's `package_address` must be the storage id that
//                     ran, or the registry is describing another package.
//
// Every outcome is one of `OUTCOMES`, closed. `located` is the only one that names a source;
// it is a claim, not a verification: the source is shown only when it compiles to the
// chain's bytes (a later step compiles it and compares the bytes).
//
// ── THE FETCH PATH, AND WHY IT IS THE ONLY ONE ────────────────────────────────────────
//
// What MVR answers is chosen by whoever registered the name, and the repository it names is
// attacker-directed input: a URL, a path and a revision picked for free. So nothing here
// requests a URL taken from an answer. The rules:
//
//   - Only GitHub-hosted repositories are fetched: `https://github.com/<owner>/<repo>`,
//     with owner and repo matched against GitHub's own name grammar. Any other host is the
//     outcome `host-not-supported`. That is a limit, stated: a package published from
//     GitLab, a self-hosted forge or a tarball resolves to no source here.
//   - A repository path or file path with `..`, a leading `/`, a backslash, a control
//     character or an empty segment is refused, as is a revision that is not a plain
//     ref name or a 40-hex commit.
//   - Every transfer leaves through ONE egress path (`egress-proxy.mjs`): the client that
//     makes it — Node for a file or a registry answer, git for a tree listing — runs in a
//     bubblewrap sandbox with a network namespace of its own, holding only a loopback
//     interface, and the egress proxy's UNIX socket bound into it is its only way out. The
//     proxy allows the fixed host list on port 443 alone, resolves each name once itself,
//     refuses every special-purpose address, connects only to the address it checked, caps
//     each tunnel's bytes and time, and carries TLS end to end (it sees no plaintext and holds
//     no credential). A host where the sandbox cannot be made refuses the fetch; there is no
//     direct path to fall back to.
//   - Bytes are fetched by `fetchLimited` alone: `https:` only, a fixed host allow-list
//     (`FETCH_HOSTS`), the host resolved and checked public before the sandbox is started,
//     the name kept as the Host header, the TLS server name and the name the certificate is
//     verified for, redirects refused rather than followed, and a byte cap and a deadline
//     enforced WHILE the body streams, so a response that never ends or is larger than
//     declared is cut off.
//   - The tree a revision holds is read with git over https from github.com — trees only
//     (`--depth 1 --filter=blob:none`, lazy fetching disabled with `GIT_NO_LAZY_FETCH`),
//     with no user or system git configuration, no credential helper, certificate
//     verification on against a system bundle from a fixed list (the caller's CA variables are
//     dropped), and redirects off. github.com is checked the same way before a transfer, and
//     git's only proxy is the egress bridge inside the sandbox (`GIT_PROXY_ARGS`); every git
//     invocation that does not transfer runs with every transport refused (`GIT_LOCAL_ARGS`).
//     The tree's blob ids then bind each fetched file: a file whose git blob id is not the one
//     the tree names at that commit is refused. Listing first also means the file-count
//     limit is applied before any file is fetched.
//   - A tag is resolved to its commit once (`git ls-remote`), and the commit is what is
//     recorded and fetched, so a tag moved later does not change what was read.
//   - A registry name is interpolated into an MVR request path, so it must match MVR's own
//     name grammar (`@org/app` or `org.sui/app`, lowercase alphanumerics and hyphens) before
//     it is used; any other name is `unsafe-location` and is never requested.
//
// A 40-hex revision is fetched by commit id, and GitHub serves any commit of a repository's
// fork network under the parent's URL, so the repository a `located` row names is the
// registry's claim; only the compile step's byte comparison makes it more than that.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import {
  accessSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve as resolvePath, sep } from 'node:path';
import { promisify } from 'node:util';

import { Bcs } from './aptos-source.mjs';
import { BRIDGE_PORT, isNonPublicAddress, openEgress, validatedAddress } from './egress-proxy.mjs';
import { isSystemPackage, moduleSelfId, normalizeId } from './sui-packages.mjs';

const run = promisify(execFile);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** The resolution plan's own format tag. */
export const SOURCE_PLAN_FORMAT = 'blocktracer/sui-source-plan@1';

/** Sui's own repository, where the framework snapshot and the framework source live. */
export const SUI_REPOSITORY = Object.freeze({ owner: 'MystenLabs', repo: 'sui' });
export const SNAPSHOT_DIR = 'crates/sui-framework-snapshot';
export const SNAPSHOT_MANIFEST = `${SNAPSHOT_DIR}/manifest.json`;
export const MVR_ENDPOINT = 'https://mainnet.mvr.mystenlabs.com';

/** The only hosts `fetchLimited` requests. */
export const FETCH_HOSTS = Object.freeze(['raw.githubusercontent.com', 'mainnet.mvr.mystenlabs.com']);

/** The fetch limits: size, count, duration. */
export const LIMITS = Object.freeze({
  maxFileBytes: 1 << 20, // one source file, or one snapshot package
  maxPackageBytes: 8 << 20, // every file of one package together
  maxFiles: 400, // files of one package
  maxApiBytes: 2 << 20, // one answer from MVR, or the snapshot manifest
  maxTreeEntries: 200_000, // entries one `git ls-tree` may list
  timeoutMs: 30_000,
});

/**
 * Every outcome a package can have, closed. `located` is the only one that names a source.
 * The reasons are what a page says about a package that has none.
 */
export const OUTCOMES = Object.freeze({
  located: { found: true, reason: 'source located at a recorded revision; shown only if it compiles to the chain\'s bytes' },
  'no-manifest-entry': { found: false, reason: 'not found: the framework snapshot manifest names no revision for the protocol version the transaction executed under' },
  'not-in-manifest': { found: false, reason: 'not found: the manifest entry for the protocol version lists no package with this id' },
  'snapshot-bytes-differ': { found: false, reason: 'not found: the chain\'s module bytes for this version are not the framework snapshot\'s for the protocol version, so the protocol does not name this version' },
  'not-registered': { found: false, reason: 'not found: not registered in the Move Registry' },
  'registry-version-mismatch': { found: false, reason: 'not found: the Move Registry\'s answer for the version that ran names another package address' },
  'no-git-info': { found: false, reason: 'not found: registered in the Move Registry, with no source repository for the version that ran' },
  'host-not-supported': { found: false, reason: 'not found: repository host not supported (only GitHub-hosted repositories are fetched)' },
  'unsafe-location': { found: false, reason: 'not found: the registry name, the repository path or the revision is not in its plain form' },
  'revision-not-found': { found: false, reason: 'not found: the repository has no such revision' },
  'not-a-move-package': { found: false, reason: 'not found: the path holds no Move.toml at that revision' },
  'limits-exceeded': { found: false, reason: 'not found: the source exceeds the fetch limits (file count or size)' },
});

/** An outcome record: `{ outcome, found, reason, ...extra }`. */
export function outcome(name, extra = {}) {
  const o = OUTCOMES[name];
  if (o === undefined) throw new Error(`'${name}' is not a source outcome`);
  return { outcome: name, found: o.found, reason: o.reason, ...extra };
}

// ── LOCATIONS: WHAT AN ANSWER MAY NAME ────────────────────────────────────────────────

/**
 * A repository URL MVR names, as `{ host, owner, repo, url }`, or `null` when its host is
 * not GitHub. Throws on a GitHub URL that is not a plain `owner/repo` (traversal, extra
 * segments, a query): that is not "another host", it is a malformed location.
 * Owner names: GitHub's 1–39 alphanumerics and single inner hyphens; repository names:
 * `[A-Za-z0-9._-]`, at most 100, never `.` or `..`.
 */
export function parseRepository(url) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com'
      || u.port !== '' || u.username !== '' || u.password !== '') return null;
  if (u.search !== '' || u.hash !== '') throw new Error(`repository URL '${url}' carries a query or fragment`);
  const m = /^\/([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/
    .exec(u.pathname);
  if (m === null || m[2] === '.' || m[2] === '..') {
    throw new Error(`repository URL '${url}' is not https://github.com/<owner>/<repo>`);
  }
  return { host: 'github.com', owner: m[1], repo: m[2], url: `https://github.com/${m[1]}/${m[2]}` };
}

/** A path inside a repository: relative, `/`-separated, no `.`/`..`/empty segment. */
export function safeRepoPath(p, { allowEmpty = false } = {}) {
  const s = String(p ?? '').replace(/\/+$/, '');
  if (s === '' && allowEmpty) return '';
  if (s === '' || s.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(s)
      || s.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`'${p}' is not a plain relative repository path`);
  }
  return s;
}

/** A revision: a 40-hex commit, or a plain ref name (git check-ref-format's core rules). */
export function safeRevision(r) {
  const s = String(r ?? '');
  if (/^[0-9a-f]{40}$/.test(s)) return s;
  if (!/^[A-Za-z0-9._/+-]{1,200}$/.test(s) || s.startsWith('-') || s.startsWith('/')
      || s.endsWith('/') || s.endsWith('.lock') || s.includes('..') || s.includes('//')
      || s.includes('@{')) {
    throw new Error(`'${r}' is not a plain revision name`);
  }
  return s;
}

/** A Move Registry name in MVR's grammar: `@org/app` or `org.sui/app`. Throws otherwise. */
export function safeMvrName(n) {
  const s = String(n ?? '');
  if (!/^(?:@[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?|[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.sui)\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(s)) {
    throw new Error(`'${n}' is not a Move Registry name`);
  }
  return s;
}

/** Git's blob id of `bytes`: SHA-1 over `blob <length>\0<bytes>`. */
export const gitBlobId = (bytes) => createHash('sha1')
  .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');

// ── THE TRANSACTION'S PROTOCOL VERSION, FROM THE TRANSCRIPT ───────────────────────────

/**
 * Per transaction digest, the checkpoint, epoch and protocol version it executed under, read
 * from a capture transcript's checkpoint reads (`checkpoint { epoch { epochId protocolConfigs
 * { protocolVersion } } transactions { nodes { digest } } }`). A transaction executes in the
 * epoch of the checkpoint that includes it. Where the transcript also read the transaction
 * itself (`Query.transaction … effects { checkpoint { sequenceNumber } }`), the two must name
 * the same checkpoint, or the transcript is refused.
 */
export function transactionProtocols(transcriptDir) {
  const dir = join(transcriptDir, 'calls');
  const out = new Map();
  const fromTx = new Map();
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    const call = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    const cp = call.response?.data?.checkpoint;
    if (cp?.transactions?.nodes && cp.epoch?.protocolConfigs) {
      for (const n of cp.transactions.nodes) {
        const at = { checkpoint: Number(cp.sequenceNumber), epoch: Number(cp.epoch.epochId),
                     protocolVersion: Number(cp.epoch.protocolConfigs.protocolVersion) };
        const prior = out.get(n.digest);
        if (prior && JSON.stringify(prior) !== JSON.stringify(at)) {
          throw new Error(`${n.digest} is listed by two checkpoints (${prior.checkpoint}, ${at.checkpoint})`);
        }
        out.set(n.digest, at);
      }
    }
    const tx = call.response?.data?.transaction;
    const seq = tx?.effects?.checkpoint?.sequenceNumber;
    if (seq != null && call.request?.variables?.digest) {
      fromTx.set(call.request.variables.digest, Number(seq));
    }
  }
  for (const [digest, seq] of fromTx) {
    const at = out.get(digest);
    if (at !== undefined && at.checkpoint !== seq) {
      throw new Error(`${digest}: its effects name checkpoint ${seq}, the checkpoint read lists it in ${at.checkpoint}`);
    }
  }
  return out;
}

// ── PROVIDER 1: THE FRAMEWORK SNAPSHOT ────────────────────────────────────────────────

/**
 * Where a system package's source is, for the protocol version its transaction ran:
 * `manifest` is the parsed `manifest.json` (protocol → `{ git_revision, packages: [{ name,
 * path, id }] }`). The entry must be the protocol's OWN: Sui's loader falls back to the
 * nearest lower snapshot when a protocol has none (`snapshot_path_for_version`), but the
 * manifest's revision is a claim about one protocol, so a missing entry is reported as such,
 * with the nearest lower protocol named for whoever decides next.
 */
export function systemSourcePlan(pkg, protocolVersion, manifest) {
  if (!isSystemPackage(pkg.storageId)) throw new Error(`${pkg.storageId} is not a system package`);
  const entry = manifest[String(protocolVersion)];
  if (entry === undefined) {
    const below = Object.keys(manifest).map(Number).filter((p) => p < protocolVersion);
    return outcome('no-manifest-entry', { protocolVersion,
      nearestLowerProtocol: below.length ? Math.max(...below) : null });
  }
  const listed = entry.packages.find((p) => normalizeId(p.id) === pkg.storageId);
  if (listed === undefined) return outcome('not-in-manifest', { protocolVersion });
  return outcome('located', {
    protocolVersion,
    source: { repository: `https://github.com/${SUI_REPOSITORY.owner}/${SUI_REPOSITORY.repo}`,
              revision: safeRevision(entry.git_revision), path: safeRepoPath(listed.path),
              name: listed.name },
  });
}

/** A `bytecode_snapshot/<protocol>/<id>` file: `SystemPackage { id, bytes, dependencies }`. */
export function decodeSnapshotPackage(buf) {
  const r = new Bcs(Buffer.from(buf));
  const id = normalizeId(r.bytes(32).toString('hex'));
  const modules = r.vec((x) => Buffer.from(x.vecBytes())).map((bytes) => {
    const self = moduleSelfId(bytes);
    if (self.address !== id) throw new Error(`snapshot ${id}: module ${self.name} names ${self.address}`);
    return { name: self.name, sha256: sha256(bytes) };
  });
  const dependencies = r.vec((x) => normalizeId(x.bytes(32).toString('hex')));
  r.end();
  return { id, modules, dependencies };
}

/**
 * The chain's modules for a package against a snapshot's, by module name and SHA-256. Empty
 * means every module is present in both with equal bytes.
 */
export function snapshotDifferences(chainModules, snapshotModules) {
  const snap = new Map(snapshotModules.map((m) => [m.name, m.sha256]));
  const chain = new Map(chainModules.map((m) => [m.name, m.sha256]));
  const out = [];
  for (const [name, h] of chain) {
    if (!snap.has(name)) out.push(`module ${name}: not in the snapshot`);
    else if (snap.get(name) !== h) out.push(`module ${name}: bytes differ`);
  }
  for (const name of snap.keys()) if (!chain.has(name)) out.push(`module ${name}: only in the snapshot`);
  return out;
}

/** The system plan with the snapshot pre-check applied: a difference is the outcome. */
export function checkedSystemPlan(pkg, protocolVersion, manifest, snapshotModules) {
  const plan = systemSourcePlan(pkg, protocolVersion, manifest);
  if (!plan.found) return plan;
  const differences = snapshotDifferences(pkg.modules, snapshotModules);
  if (differences.length) {
    return outcome('snapshot-bytes-differ', { protocolVersion, differences,
                                              claimed: plan.source });
  }
  return { ...plan, snapshotCheck: { modules: pkg.modules.length, equal: true } };
}

// ── PROVIDER 2: THE MOVE REGISTRY ─────────────────────────────────────────────────────

/**
 * Where a non-system package's source is, from MVR's answers: `name` is the reverse
 * resolution for the storage id (null when MVR lists none), `atVersion` the answer of
 * `/v1/names/<name>/<version that ran>`.
 */
export function mvrSourcePlan(pkg, { name, atVersion }) {
  if (isSystemPackage(pkg.storageId)) throw new Error(`${pkg.storageId} is a system package`);
  if (name == null) return outcome('not-registered');
  try { safeMvrName(name); } catch (e) {
    return outcome('unsafe-location', { detail: e.message });
  }
  if (atVersion == null || Number(atVersion.version) !== pkg.version
      || normalizeId(atVersion.package_address) !== pkg.storageId) {
    return outcome('registry-version-mismatch', { registryName: name,
      answered: atVersion == null ? null
        : { version: atVersion.version, packageAddress: atVersion.package_address } });
  }
  const g = atVersion.git_info;
  if (g == null || !g.repository_url) return outcome('no-git-info', { registryName: name });
  let repo;
  try { repo = parseRepository(g.repository_url); } catch (e) {
    return outcome('unsafe-location', { registryName: name, detail: e.message });
  }
  if (repo === null) {
    return outcome('host-not-supported', { registryName: name, repository: String(g.repository_url) });
  }
  let path; let revision;
  try {
    path = safeRepoPath(g.path, { allowEmpty: true });
    revision = safeRevision(g.tag);
  } catch (e) {
    return outcome('unsafe-location', { registryName: name, detail: e.message });
  }
  return outcome('located', { registryName: name,
                              source: { repository: repo.url, revision, path } });
}

// ── THE ONE FETCH PATH ────────────────────────────────────────────────────────────────

// The address rule (`isNonPublicAddress`) and the one-lookup check (`validatedAddress`) are the
// egress proxy's, which applies them to every tunnel it opens; they are re-exported here, and
// `fetchLimited` and `pinnedGit` also apply them first, so a name that resolves to a
// special-purpose address is refused before a sandbox is started for it.
export { isNonPublicAddress, validatedAddress };

/**
 * The egress session every fetch and every git transfer here goes through unless a caller hands
 * its own (`openEgress`): the proxy's socket in a fresh private directory (`privateScratch`),
 * removed when the process exits. Made on first use, so a run that fetches nothing starts no
 * proxy and needs no sandbox.
 */
let egressSession = null;
export function defaultEgress() {
  if (egressSession === null) {
    let made = null;
    egressSession = openEgress({ dir: () => (made = privateScratch('sui-egress')) });
    process.once('exit', () => { if (made !== null) rmSync(made, { recursive: true, force: true }); });
  }
  return egressSession;
}

/**
 * Fetch `url` and return its body as a Buffer. `https:` to an allow-listed host only; the host
 * is resolved once and refused unless every address it resolves to is public
 * (`validatedAddress`); the request is made by `transport`, by default the egress session's
 * (`defaultEgress`): a Node client in a sandbox with no network of its own, whose one way out is
 * the egress proxy, which resolves and checks the host again itself and connects only to the
 * address IT checked. No redirect is followed; the body is read as a stream and refused the
 * moment it passes `maxBytes` or `timeoutMs`. `resolve` is the DNS seam, `transport` the HTTP
 * one (called with the URL and the validated `{ address, family }`, which the egress transport
 * does not use: the proxy's own check is the one that binds the connection), and
 * `addressAllowed` the address rule; the selftest replaces them.
 */
export async function fetchLimited(url, {
  maxBytes = LIMITS.maxFileBytes, timeoutMs = LIMITS.timeoutMs, method = 'GET', body,
  headers = {}, transport = (u, o) => defaultEgress().transport(u, o), resolve = (h) => lookup(h, { all: true }),
  addressAllowed,
} = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error(`fetch refused: '${u.protocol}' is not https`);
  if (!FETCH_HOSTS.includes(u.hostname) || u.port !== '' || u.username !== '') {
    throw new Error(`fetch refused: host '${u.host}' is not on the allow-list`);
  }
  const { address, family } = await validatedAddress(u.hostname,
    { resolve, ...(addressAllowed ? { addressAllowed } : {}) });
  const signal = AbortSignal.timeout(timeoutMs);
  const res = await transport(u, { address, family, method, body, signal,
    headers: { 'accept-encoding': 'identity', ...headers } });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`fetch refused: ${u.href} redirects (HTTP ${res.status}); redirects are not followed`);
  }
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`fetch refused: ${u.href} declares ${declared} bytes, over ${maxBytes}`);
  }
  const chunks = [];
  let n = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`fetch refused: ${u.href} passed ${maxBytes} bytes while streaming`);
      }
      chunks.push(Buffer.from(value));
    }
  }
  const out = Buffer.concat(chunks);
  if (!res.ok) {
    const e = new Error(`HTTP ${res.status} from ${u.href}`);
    e.status = res.status;
    e.body = out;
    throw e;
  }
  return out;
}

/** A file of a GitHub repository at a commit, through `fetchLimited`. */
export const rawUrl = (owner, repo, commit, path) => `https://raw.githubusercontent.com/${owner}/${repo}/${
  safeRevision(commit)}/${safeRepoPath(path).split('/').map(encodeURIComponent).join('/')}`;

// ── PRIVATE DIRECTORIES ───────────────────────────────────────────────────────────────
//
// Every directory this module and its callers write into — the bare tree caches, git's
// scratch HOME, a build's scratch directory, the dependency cache — must be the user's own:
// a directory under a shared, world-writable parent with a predictable name (`/tmp/x`) can be
// made first by another user, or be a symbolic link to somewhere else, and whatever is then
// read back from it is theirs. `ensurePrivateDir` is the one check, and `privateScratch`
// makes a fresh directory under a checked parent: `$TMPDIR` when it passes the check, else a
// directory of the user's cache (`$XDG_CACHE_HOME/blocktracer/<name>` or
// `~/.cache/blocktracer/<name>`). A `$TMPDIR` that is the shared `/tmp` does not pass (it is
// root's), so a host with no private TMPDIR builds under the cache directory instead.

/** A directory that is refused by `ensurePrivateDir`; its message names why. */
export class CacheRefusal extends Error {}

/** This process's uid, or -1 where the platform has none. */
export const currentUid = () => (typeof process.getuid === 'function' ? process.getuid() : -1);

/**
 * `dir`, created (each missing component mode 0700) and checked: every component of its path
 * is a directory that is not a symbolic link (a root-owned link above `dir` is followed and
 * its target checked: that is the system's own layout, such as macOS's `/var` ->
 * `/private/var`), each ancestor is owned by root or the user and, when group- or
 * world-writable, has the sticky bit; and `dir` itself is owned by the user (`uid`) and
 * writable by nobody else — with `exclusive`, accessible by nobody else (no group or other
 * bit at all, as 0700). Returns the checked absolute path, or throws a `CacheRefusal`.
 */
export function ensurePrivateDir(dir, { uid = currentUid(), create = true, exclusive = false } = {}) {
  const parts = resolvePath(String(dir)).split(sep).filter(Boolean);
  let cur = sep;
  for (let k = 0; k < parts.length; k++) {
    const last = k === parts.length - 1;
    let next = join(cur, parts[k]);
    let st;
    try { st = lstatSync(next); } catch (e) {
      if (e.code !== 'ENOENT' || !create) throw new CacheRefusal(`${next}: ${e.code ?? e.message}`);
      mkdirSync(next, { mode: 0o700 });
      st = lstatSync(next);
    }
    if (st.isSymbolicLink()) {
      if (last || st.uid !== 0) throw new CacheRefusal(`${next} is a symbolic link; the cache path may hold none`);
      next = realpathSync(next);
      st = lstatSync(next);
    }
    if (!st.isDirectory()) throw new CacheRefusal(`${next} is not a directory`);
    if (last) {
      if (st.uid !== uid) throw new CacheRefusal(`${next} is not owned by this user (uid ${st.uid})`);
      if (st.mode & 0o022) {
        throw new CacheRefusal(`${next} is writable by its group or by others (mode ${(st.mode & 0o777).toString(8)})`);
      }
      if (exclusive && (st.mode & 0o077)) {
        throw new CacheRefusal(`${next} is accessible by its group or by others (mode ${(st.mode & 0o777).toString(8)}, not 0700)`);
      }
    } else {
      if (st.uid !== 0 && st.uid !== uid) throw new CacheRefusal(`${next} is owned by another user (uid ${st.uid})`);
      if ((st.mode & 0o022) && !(st.mode & 0o1000)) {
        throw new CacheRefusal(`${next} is writable by its group or by others without the sticky bit`);
      }
    }
    cur = next;
  }
  return cur;
}

/** `$XDG_CACHE_HOME/blocktracer/<name>` (an absolute XDG_CACHE_HOME only), else `~/.cache/blocktracer/<name>`. */
export function blocktracerCacheDir(name, env = process.env) {
  const xdg = env.XDG_CACHE_HOME;
  const base = typeof xdg === 'string' && xdg.startsWith('/') ? xdg : join(env.HOME || homedir(), '.cache');
  return join(base, 'blocktracer', name);
}

/** `$TMPDIR` when it is set, absolute and passes `ensurePrivateDir` as it is (nothing created), else null. */
export function privateTmpdir({ env = process.env, uid = currentUid() } = {}) {
  const t = env.TMPDIR;
  if (typeof t !== 'string' || !t.startsWith('/')) return null;
  try { return ensurePrivateDir(t, { uid, create: false }); } catch (e) {
    if (e instanceof CacheRefusal) return null;
    throw e;
  }
}

/**
 * A FRESH directory `<base>/<name>-XXXXXX` (`mkdtemp`), checked owned by the user and 0700,
 * where `<base>` is `privateTmpdir()` or else `blocktracerCacheDir(name)` (created 0700 and
 * checked). The caller removes it. `env` and `uid` are the seams.
 */
export function privateScratch(name, { env = process.env, uid = currentUid() } = {}) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`'${name}' is not a scratch name`);
  const base = privateTmpdir({ env, uid }) ?? ensurePrivateDir(blocktracerCacheDir(name, env), { uid });
  const dir = mkdtempSync(join(base, `${name}-`));
  try { return ensurePrivateDir(dir, { uid, create: false, exclusive: true }); } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/**
 * The default directory of the plan's source cache and bare tree caches: `$TMPDIR/sui-src-cache`
 * under a private TMPDIR (`privateTmpdir`), else `blocktracerCacheDir('sui-src-cache')`. Not
 * created here; every git run in it checks it (`bareCache`).
 */
export const defaultSourceCacheDir = ({ env = process.env, uid = currentUid() } = {}) => {
  const t = privateTmpdir({ env, uid });
  return t !== null ? join(t, 'sui-src-cache') : blocktracerCacheDir('sui-src-cache', env);
};

// git, run with no inherited configuration and no way to prompt, fetch blobs, follow a
// redirect, go through a proxy or skip certificate verification. Its environment is an
// ALLOWLIST (`gitEnv`): a scratch `HOME`, a fixed `PATH`, the C locale and the `GIT_*`
// settings below, and nothing of the caller's. So no variable that would inject
// configuration (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`), choose another repository or
// object store (`GIT_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`),
// replace objects (`GIT_REPLACE_REF_BASE`), run other helpers (`GIT_EXEC_PATH`,
// `GIT_PROXY_COMMAND`, `GIT_SSH_COMMAND`), load code into git (`LD_PRELOAD`,
// `LD_LIBRARY_PATH`), disable verification (`GIT_SSL_NO_VERIFY`), route through a proxy
// (curl's `*_proxy`) or choose which certificate authorities are trusted (`GIT_SSL_CAINFO`,
// `SSL_CERT_FILE`, `NIX_SSL_CERT_FILE`, `CURL_CA_BUNDLE`, …) reaches it. The trust store git
// verifies github.com against is chosen here instead, from `CA_BUNDLES` (`caBundleArgs`), and
// handed over with `-c`, which outranks every configuration file, the repository's included
// (https://git-scm.com/docs/git-config#SCOPES).

// Four of them keep git from ever asking for, or reading, a credential or a setting of the
// caller's (https://git-scm.com/docs/git#_environment_variables,
// https://git-scm.com/docs/gitcredentials#_requesting_credentials):
//   - `GIT_TERMINAL_PROMPT=0`: git never prompts on the terminal; a transfer that would need a
//     username or password fails instead of waiting for one.
//   - `GIT_ASKPASS=/bin/false`: the askpass program git asks before the terminal answers
//     nothing and exits non-zero. Where `/bin/false` does not exist (NixOS, or inside the
//     egress sandbox, whose root holds only Nix closures) git cannot start it and fails the same
//     way ("could not read Username ...: terminal prompts disabled"), so the setting fails
//     closed on every host. `SSH_ASKPASS` and `core.askPass`, which git also consults, are not
//     set: the environment is an allowlist and no configuration file is read.
//   - `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=<an empty file>`: neither the system nor
//     the user's configuration is read (https://git-scm.com/docs/git-config#ENVIRONMENT), so no
//     credential helper, proxy, `url.<base>.insteadOf` rewrite or include of theirs applies.
// They are `GIT_NO_PROMPT_ENV`, which `gitEnv` starts from; the selftest runs every git of
// its own on the host with the same four (the global configuration there is `/dev/null`).

/** The settings that keep git from prompting or reading the caller's configuration (above). */
export const GIT_NO_PROMPT_ENV = Object.freeze({ GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false',
                                                 GIT_CONFIG_NOSYSTEM: '1' });

/** The variables git runs with, each set here (see above). */
export const GIT_ENV_KEYS = Object.freeze(['HOME', 'PATH', 'LANG', 'LC_ALL', 'GIT_TERMINAL_PROMPT',
  'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_NO_LAZY_FETCH', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_ATTR_NOSYSTEM', 'GIT_ASKPASS']);

/** The fixed `PATH` git runs with: it needs no helper outside its own exec path. */
export const GIT_PATH = '/usr/bin:/bin';

/**
 * A fresh scratch HOME for one git session (`privateScratch`: under a private TMPDIR or the
 * user's cache directory, 0700), holding an empty file that is its global configuration. `pinnedGit` makes one on first use and removes it (`dispose`); `gitTree` and
 * `gitResolveRevision` dispose of theirs in a `finally`.
 */
export function makeGitHome() {
  const home = privateScratch('sui-git-home');
  const config = join(home, 'gitconfig');
  writeFileSync(config, '', { mode: 0o600 });
  return { home, config };
}

/**
 * The environment git runs with: the allowlist above, with `scratch` (`makeGitHome`) as its
 * HOME, and nothing from `_base` (the caller's environment), which is accepted only so a
 * caller can show that it does not reach git.
 */
export function gitEnv(_base, scratch) {
  if (scratch === null || typeof scratch !== 'object' || typeof scratch.home !== 'string') {
    throw new Error('gitEnv needs a scratch home (makeGitHome)');
  }
  const { home, config } = scratch;
  return { HOME: home, PATH: GIT_PATH, LANG: 'C', LC_ALL: 'C', ...GIT_NO_PROMPT_ENV,
           GIT_CONFIG_GLOBAL: config, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
           GIT_ATTR_NOSYSTEM: '1' };
}

/**
 * The git binary: the first `git` on the caller's PATH, as an absolute path, because git's own
 * environment has the fixed `GIT_PATH` and not the caller's. Resolved once.
 */
let gitBinaryPath = null;
export function gitBinary(pathVar = process.env.PATH ?? '') {
  if (gitBinaryPath !== null) return gitBinaryPath;
  for (const d of String(pathVar).split(':')) {
    if (!d.startsWith('/')) continue;
    const p = join(d, 'git');
    try { accessSync(p, fsConstants.X_OK); if (statSync(p).isFile()) { gitBinaryPath = p; return p; } } catch { /* next */ }
  }
  throw new Error('git refused: no git on PATH');
}

/**
 * The `-c` settings every git invocation carries. Every transport is refused but https
 * (`protocol.allow=never`, `protocol.https.allow=always`), and the file and ext transports
 * are named as refused too, so a repository-local setting cannot re-allow them; no credential
 * helper, redirect or hook; certificate verification on; and no proxy, which a transfer then
 * replaces with the egress bridge (`GIT_PROXY_ARGS`) and nothing else can.
 */
const GIT_SAFE = ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
                  '-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never',
                  '-c', 'credential.helper=', '-c', 'http.followRedirects=false',
                  '-c', 'http.sslVerify=true', '-c', 'http.proxy=', '-c', 'core.hooksPath=/dev/null'];
export const GIT_SAFE_ARGS = Object.freeze([...GIT_SAFE]);

/**
 * The whole configuration of a bare tree cache, as written here. `gitTree` writes it before
 * every use, so a setting someone else wrote into the cache's `config` is gone before git
 * reads it, and removes the files through which a repository borrows or rewrites objects
 * (`objects/info/alternates`, `info/grafts`).
 */
export const BARE_CONFIG = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n';

/**
 * The system certificate bundles git may verify github.com against, in the order they are
 * tried: Debian, Ubuntu, Arch and NixOS; Fedora and RHEL; macOS, Alpine and Arch; openSUSE.
 * The list is fixed here and never extended from the environment, so a caller's variable
 * cannot add a certificate authority to the transfers.
 */
export const CA_BUNDLES = Object.freeze(['/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/cert.pem', '/etc/ssl/ca-bundle.pem']);

/**
 * `-c http.sslCAInfo=<bundle>` for the first of `CA_BUNDLES` that exists (`exists` is the
 * filesystem seam). Throws when none does: git would then fall back to whatever trust store
 * its build names, which is not a choice this module makes.
 */
export function caBundleArgs({ bundles = CA_BUNDLES, exists = existsSync } = {}) {
  const found = bundles.find((p) => exists(p));
  if (found === undefined) {
    throw new Error(`git refused: no system certificate bundle at ${bundles.join(', ')}`);
  }
  return ['-c', `http.sslCAInfo=${found}`];
}

/** The host every git transfer here talks to. */
export const GIT_HOST = 'github.com';

/**
 * The proxy every git transfer is configured with: the egress child's bridge on the sandbox's
 * own loopback (`BRIDGE_PORT`, `egress-proxy.mjs`), through which libcurl tunnels https with
 * CONNECT to the egress proxy. Given after `GIT_SAFE`'s empty `http.proxy`, so it is the value
 * git uses (the last `-c` of a key wins).
 */
export const GIT_PROXY_ARGS = Object.freeze(['-c', `http.proxy=http://127.0.0.1:${BRIDGE_PORT}`]);

/**
 * What every invocation that does NOT transfer carries after `GIT_SAFE`: https refused as well,
 * so with every transport refused such an invocation cannot reach any network, whatever its
 * arguments or the repository it reads; only `network: true` invocations, which run in the
 * egress sandbox, may.
 */
export const GIT_LOCAL_ARGS = Object.freeze(['-c', 'protocol.https.allow=never']);

// The environment is always the one `pinnedGit` hands over (`opts.env`); there is no default.
const defaultGitRun = (args, opts = {}) => {
  if (opts.env === undefined) throw new Error('git refused: no environment was given');
  return run(gitBinary(), args, { timeout: LIMITS.timeoutMs * 4, maxBuffer: 256 << 20, ...opts });
};

/**
 * A git runner for `gitTree`: every invocation carries `GIT_SAFE` and runs with `gitEnv`
 * (built from `baseEnv`, the caller's environment by default). An invocation that reaches the
 * network (`network: true`) also carries the certificate bundle `caBundleArgs` chose and
 * `GIT_PROXY_ARGS`, is refused first when github.com does not resolve to public addresses only
 * (`validatedAddress`, asked once per runner), and runs in the egress sandbox (`egress.git`,
 * `defaultEgress()` unless given), where the proxy is its only way out; every other invocation
 * carries `GIT_LOCAL_ARGS` and runs on the host. `runImpl(args, opts)` replaces the process for
 * every invocation, network ones included (it is handed the environment as `opts.env`);
 * `resolve` and `addressAllowed` are the DNS seams, `caBundles` and `exists` the trust-store
 * ones. The runner's `dispose()` removes the scratch HOME it made (`makeGitHome`); a later call
 * makes a new one.
 */
export function pinnedGit({ runImpl, resolve, addressAllowed, baseEnv = process.env,
                            caBundles, exists, egress } = {}) {
  let network = null;
  let scratch = null;
  let env = null;
  const envNow = () => {
    if (env === null) { scratch = makeGitHome(); env = gitEnv(baseEnv, scratch); }
    return env;
  };
  const ensureNetwork = () => (network ??= (async () => {
    const ca = caBundleArgs({ ...(caBundles ? { bundles: caBundles } : {}), ...(exists ? { exists } : {}) });
    await validatedAddress(GIT_HOST, {
      ...(resolve ? { resolve } : {}), ...(addressAllowed ? { addressAllowed } : {}) });
    return [...ca, ...GIT_PROXY_ARGS];
  })());
  const git = async (args, { network: net = false, ...opts } = {}) => {
    const full = [...GIT_SAFE, ...(net ? await ensureNetwork() : GIT_LOCAL_ARGS), ...args];
    if (runImpl !== undefined) return runImpl(full, { env: envNow(), ...opts });
    if (!net) return defaultGitRun(full, { env: envNow(), ...opts });
    return (egress ?? defaultEgress()).git(gitBinary(), full, { env: envNow(), ...opts });
  };
  git.dispose = () => {
    if (scratch !== null) rmSync(scratch.home, { recursive: true, force: true });
    scratch = null;
    env = null;
  };
  return git;
}

/** Git's id of an object of `type` with content `raw`: SHA-1 over `<type> <length>\0<raw>`. */
export const gitObjectId = (type, raw) => createHash('sha1')
  .update(Buffer.concat([Buffer.from(`${type} ${raw.length}\0`), raw])).digest('hex');

/**
 * The entries of a raw git tree object (`<mode> <name>\0<20-byte id>`, repeated, as
 * `git cat-file tree` prints it; https://git-scm.com/book/en/v2/Git-Internals-Git-Objects), as a Map
 * of name to `{ mode, id }`. Throws on a malformed tree or a name given twice.
 */
export function parseGitTree(raw) {
  const out = new Map();
  let p = 0;
  while (p < raw.length) {
    const sp = raw.indexOf(0x20, p);
    const nul = sp < 0 ? -1 : raw.indexOf(0, sp);
    if (sp < 0 || nul < 0 || nul + 21 > raw.length) throw new Error('a malformed git tree object');
    const mode = raw.toString('latin1', p, sp);
    const name = raw.toString('utf8', sp + 1, nul);
    if (!/^[0-7]{5,6}$/.test(mode) || name === '' || out.has(name)) throw new Error('a malformed git tree object');
    out.set(name, { mode, id: raw.subarray(nul + 1, nul + 21).toString('hex') });
    p = nul + 21;
  }
  return out;
}

/**
 * The object a raw annotated tag object names: its header begins `object <id>` then
 * `type <type>` (https://git-scm.com/docs/git-mktag). Returns `{ object, type }`, or null when
 * the header is not that.
 */
export function tagTarget(raw) {
  const m = /^object ([0-9a-f]{40})\ntype (commit|tree|blob|tag)\n/.exec(raw.subarray(0, 64).toString('latin1'));
  return m === null ? null : { object: m[1], type: m[2] };
}

/** How many annotated tags may stand between a 40-hex revision and the commit it names. */
export const MAX_TAG_CHAIN = 8;

/**
 * The bare tree cache of a repository under `cacheDir`, made ready for this module's git.
 * `cacheDir` and every directory down to the bare repository are checked by
 * `ensurePrivateDir` (the user's own, writable by nobody else, no symbolic link) BEFORE git
 * runs in it, so every git invocation here — a tree read and a revision lookup alike — runs
 * only in a directory of the user's.
 */
function bareCache(git, cacheDir, parsed) {
  return (async () => {
    let bare;
    try {
      const root = ensurePrivateDir(cacheDir);
      bare = ensurePrivateDir(join(root, 'git', `${parsed.owner}__${parsed.repo}.git`));
    } catch (e) {
      if (e instanceof CacheRefusal) throw new Error(`git refused: the tree cache is not private: ${e.message}`);
      throw e;
    }
    await git(['init', '-q', '--bare', bare]);
    // Only the configuration written here, whatever the cache held before (see BARE_CONFIG).
    // Removed first and created exclusively, so the write never follows a link planted there.
    rmSync(join(bare, 'config'), { force: true });
    writeFileSync(join(bare, 'config'), BARE_CONFIG, { flag: 'wx', mode: 0o600 });
    rmSync(join(bare, 'objects', 'info', 'alternates'), { force: true });
    rmSync(join(bare, 'info', 'grafts'), { force: true });
    return bare;
  })();
}

/**
 * The commit a named revision (a tag or a branch; a 40-hex commit is returned as it is) names
 * NOW in `https://github.com/<owner>/<repo>`, asked of github.com through `pinnedGit`
 * (`git ls-remote`), or null when the repository has no such ref. Nothing is cached: each call
 * asks again, so a tag that was moved is seen as moved. The seams are `gitTree`'s.
 */
export async function gitResolveRevision({ owner, repo, revision, cacheDir, runImpl, resolve, addressAllowed,
                                           baseEnv, caBundles, exists, egress, git: given }) {
  const rev = safeRevision(revision);
  if (/^[0-9a-f]{40}$/.test(rev)) return rev;
  const git = given ?? pinnedGit({ runImpl, resolve, addressAllowed, baseEnv, caBundles, exists, egress });
  // A runner made here is disposed of here (its scratch HOME removed); a given one is the caller's.
  try { return await resolveWith(git, owner, repo, rev, cacheDir); } finally { if (given === undefined) git.dispose(); }
}

async function resolveWith(git, owner, repo, rev, cacheDir) {
  const parsed = parseRepository(`https://github.com/${owner}/${repo}`);
  const bare = await bareCache(git, cacheDir, parsed);
  // Inside the bare cache, so the only repository configuration git reads is the one
  // `bareCache` just wrote, not that of whatever repository the caller's directory is in.
  const { stdout } = await git(['-C', bare, 'ls-remote', parsed.url, `refs/tags/${rev}`,
                                `refs/tags/${rev}^{}`, `refs/heads/${rev}`], { network: true });
  const refs = new Map(String(stdout).trim().split('\n').filter(Boolean)
    .map((l) => l.split('\t')).map(([sha, ref]) => [ref, sha]));
  const commit = refs.get(`refs/tags/${rev}^{}`) ?? refs.get(`refs/tags/${rev}`) ?? refs.get(`refs/heads/${rev}`) ?? null;
  return commit !== null && /^[0-9a-f]{40}$/.test(commit) ? commit : null;
}

/**
 * The commit `revision` names in `https://github.com/<owner>/<repo>` and the tree under
 * `path` at it (plus the repository root's top level, where a LICENSE is), read with git
 * into a bare cache under `cacheDir`. Trees only: no blob is fetched. git runs through
 * `pinnedGit`, so the transfers run in the egress sandbox and reach github.com only through the
 * egress proxy; `runImpl`, `resolve`, `addressAllowed`, `baseEnv`, `caBundles`, `exists` and
 * `egress` are its seams.
 * Returns `{ commit, treeId, entries: [{ path, blobId }], root: [{ path, blobId }] }`, or null
 * when the revision does not exist. `treeId` is git's id of the tree at `path` (null when git
 * does not answer one).
 *
 * With `proof: true` the result also carries `proof: { commit, tags, trees }`: the raw
 * annotated tag objects a 40-hex revision passes through before its commit (none when the
 * revision is a commit id), the raw commit object, and every raw tree object from the
 * commit's root tree down to `path`, and below `path` the trees of `sources/` (base64), and
 * `commitObject`, the id of that commit. Each object's id is its own hash, so the set proves,
 * from the 40-hex revision alone, which blob every package file is (`verifyTreeProof` in
 * sui-deps.mjs).
 */
export async function gitTree({ owner, repo, revision, path, cacheDir, runImpl, resolve, addressAllowed,
                                baseEnv, caBundles, exists, egress, proof = false }) {
  const git = pinnedGit({ runImpl, resolve, addressAllowed, baseEnv, caBundles, exists, egress });
  // The runner's scratch HOME is removed however the read ends.
  try { return await gitTreeWith(git, { owner, repo, revision, path, cacheDir, proof }); } finally { git.dispose(); }
}

async function gitTreeWith(git, { owner, repo, revision, path, cacheDir, proof }) {
  const parsed = parseRepository(`https://github.com/${owner}/${repo}`);
  const url = parsed.url;
  const rev = safeRevision(revision);
  const sub = safeRepoPath(path, { allowEmpty: true });
  const bare = await bareCache(git, cacheDir, parsed);
  const commit = /^[0-9a-f]{40}$/.test(rev) ? rev
    : await gitResolveRevision({ owner, repo, revision: rev, cacheDir, git });
  if (commit === null) return null;
  try {
    await git(['-C', bare, 'cat-file', '-e', `${commit}^{commit}`]);
  } catch {
    try {
      await git(['-C', bare, '-c', 'remote.origin.promisor=true', 'fetch', '-q', '--depth', '1',
                 '--filter=blob:none', '--no-tags', url, commit], { network: true });
    } catch (e) {
      if (/not our ref|couldn't find remote ref|unadvertised object/i.test(e.stderr ?? '')) return null;
      throw e;
    }
  }
  const list = async (args) => {
    const { stdout } = await git(['-C', bare, 'ls-tree', '-z', ...args]);
    const rows = stdout.split('\0').filter(Boolean).map((l) => {
      const [meta, p] = l.split('\t');
      const [mode, type, blobId] = meta.split(' ');
      return { mode, type, blobId, path: p };
    });
    if (rows.length > LIMITS.maxTreeEntries) throw new Error(`${url}@${commit}: tree too large`);
    // Files, symbolic links (blobs of mode 120000) and submodules (mode 160000, type
    // `commit`) are all kept, so `selectPackageFiles` can refuse a package that holds a link
    // or a submodule where its files are taken from rather than never seeing it.
    return rows.filter((r) => r.type === 'blob' || r.type === 'commit')
      .map(({ path: p, blobId, mode }) => ({ path: p, blobId, mode }));
  };
  const entries = await list(['-r', commit, '--', ...(sub === '' ? [] : [`${sub}/`])]);
  const root = await list([commit]);
  const { stdout: tid } = await git(['-C', bare, 'rev-parse', sub === '' ? `${commit}^{tree}` : `${commit}:${sub}`]);
  const treeId = /^[0-9a-f]{40}$/.test(String(tid).trim()) ? String(tid).trim() : null;
  if (!proof) return { commit, treeId, entries, root };

  // The proof: raw objects, each read as ITS OWN type. `cat-file <type> <id>` prints an
  // object's content exactly when `<type>` is the object's real type, but when it is not, git
  // dereferences: `cat-file commit <tag id>` prints the commit the tag points at
  // (https://git-scm.com/docs/git-cat-file, `<type>`). A 40-hex revision may name an
  // annotated TAG object rather than a commit (git resolves either to the same tree), so the
  // type is asked first (`cat-file -t`), and a tag's own raw object is kept and followed to
  // the object it names, up to `MAX_TAG_CHAIN` tags, until a commit. Each object is checked
  // against its id here, so a cache that holds a different object under that id is caught
  // before anything is stored.
  const typeOf = async (id) => String((await git(['-C', bare, 'cat-file', '-t', id])).stdout).trim();
  const rawObject = async (type, id) => {
    const { stdout } = await git(['-C', bare, 'cat-file', type, id], { encoding: 'buffer' });
    const raw = Buffer.from(stdout);
    if (gitObjectId(type, raw) !== id) throw new Error(`${url}@${commit}: the ${type} object ${id} is not that object`);
    return raw;
  };
  const tagsRaw = [];
  let commitId = commit;
  for (let type = await typeOf(commitId); type !== 'commit'; type = await typeOf(commitId)) {
    if (type !== 'tag') throw new Error(`${url}@${commit}: ${commitId} is a ${type} object, not a commit or a tag`);
    if (tagsRaw.length >= MAX_TAG_CHAIN) throw new Error(`${url}@${commit}: more than ${MAX_TAG_CHAIN} tags before a commit`);
    const raw = await rawObject('tag', commitId);
    const t = tagTarget(raw);
    if (t === null || (t.type !== 'commit' && t.type !== 'tag')) {
      throw new Error(`${url}@${commit}: the tag object ${commitId} names no commit`);
    }
    tagsRaw.push(raw);
    commitId = t.object;
  }
  const commitRaw = await rawObject('commit', commitId);
  const top = /^tree ([0-9a-f]{40})\n/.exec(commitRaw.subarray(0, 46).toString('latin1'));
  if (top === null) throw new Error(`${url}@${commit}: the commit names no tree`);
  const trees = {};
  let count = 0;
  const treeAt = async (id) => {
    if (++count > LIMITS.maxTreeEntries) throw new Error(`${url}@${commit}: too many trees`);
    const raw = await rawObject('tree', id);
    trees[id] = raw.toString('base64');
    return parseGitTree(raw);
  };
  let id = top[1];
  let here = await treeAt(id);
  for (const seg of sub === '' ? [] : sub.split('/')) {
    const e = here.get(seg);
    if (e === undefined || e.mode !== '40000') return null;
    id = e.id;
    here = await treeAt(id);
  }
  const below = async (t) => {
    for (const e of t.values()) if (e.mode === '40000') await below(await treeAt(e.id));
  };
  const sources = here.get('sources');
  if (sources !== undefined && sources.mode === '40000') await below(await treeAt(sources.id));
  return { commit, commitObject: commitId, treeId: id, entries, root,
           proof: { commit: commitRaw.toString('base64'), tags: tagsRaw.map((t) => t.toString('base64')), trees } };
}

/** Git's modes for a regular file (https://git-scm.com/docs/gitformat-index, "mode"). */
export const isRegularMode = (mode) => mode === '100644' || mode === '100755';

/** What a non-regular tree entry is, for a refusal's reason. */
const entryKind = (mode) => (mode === '120000' ? 'a symbolic link' : mode === '160000' ? 'a submodule'
  : `an entry of mode ${mode}`);

/**
 * Why a package's tree cannot be taken as it is, or null: an entry where the package's files
 * are taken from — `Move.toml`, one of `extra`, `sources` itself or anything under
 * `sources/` — that is not a regular file (a symbolic link, a submodule, any other mode). Such
 * a package is REFUSED, not trimmed: the compiler would follow the link or see the submodule
 * as missing, so the files taken would not be the package the tree holds. `entries` are
 * `{ path, mode }` relative to the package (`base` is the prefix to strip).
 */
export function packageTreeRefusal(entries, { base = '', extra = [] } = {}) {
  const named = new Set(['Move.toml', ...extra, 'sources']);
  for (const e of entries) {
    if (!e.path.startsWith(base)) continue;
    const rel = e.path.slice(base.length);
    if (!(named.has(rel) || rel.startsWith('sources/')) || isRegularMode(e.mode)) continue;
    return `${e.path} is ${entryKind(e.mode)}; a package whose Move.toml, lock files or sources/ hold `
      + 'a symbolic link or a submodule is refused';
  }
  return null;
}

/**
 * The files of a Move package at `path`, chosen from a tree listing: its `Move.toml`, the
 * files named in `extra` that the package directory holds (package-relative; a dependency
 * fetch asks for its lock files), and every `.move` file under `sources/`. Null when there is
 * no `Move.toml`. Throws when one of those places holds a symbolic link, a submodule or any
 * other entry that is not a regular file (`packageTreeRefusal`).
 */
export function selectPackageFiles(entries, path, { extra = [] } = {}) {
  const base = path === '' ? '' : `${path}/`;
  const refusal = packageTreeRefusal(entries, { base, extra });
  if (refusal !== null) throw new Error(`the package at ${path || '.'} is refused: ${refusal}`);
  const regular = entries.filter((e) => isRegularMode(e.mode));
  const toml = regular.find((e) => e.path === `${base}Move.toml`);
  if (toml === undefined) return null;
  const extras = extra.map((x) => regular.find((e) => e.path === `${base}${x}`)).filter(Boolean);
  const sources = regular.filter((e) => e.path.startsWith(`${base}sources/`) && e.path.endsWith('.move'))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const e of [toml, ...extras, ...sources]) safeRepoPath(e.path);
  return [toml, ...extras, ...sources];
}

/** The repository's licence file at the root, by GitHub's usual names. */
export const licenceFile = (root) => root.find((e) => /^(LICEN[CS]E|COPYING)(\.(md|txt))?$/i.test(e.path)) ?? null;

/**
 * The SPDX id a licence text is, for the licences this corpus meets, and whether it lets us
 * republish the files. `null` when the text is not recognised: then
 * nobody has decided, and the plan says so rather than guessing.
 */
export function classifyLicence(text) {
  const t = String(text);
  const known = [
    [/Apache License[\s\S]{0,80}Version 2\.0/i, 'Apache-2.0', true],
    [/Permission is hereby granted, free of charge/i, 'MIT', true],
    [/Business Source License/i, 'BUSL-1.1', false],
    [/GNU AFFERO GENERAL PUBLIC LICENSE/i, 'AGPL-3.0', true],
    [/GNU GENERAL PUBLIC LICENSE/i, 'GPL', true],
    [/Redistribution and use in source and binary forms/i, 'BSD', true],
  ];
  for (const [re, spdx, permits] of known) if (re.test(t)) return { spdx, permitsRepublishing: permits };
  return { spdx: null, permitsRepublishing: null };
}

/**
 * The republication rule, stated where the plan records it. Source the pipeline proves by a
 * build of a public repository (the compiled modules equal the chain's) is republished
 * licence notwithstanding, with the SPDX id shown beside it: an operator decision of
 * 2026-10-22, recorded in the BlockTracer source-resolution design's "Privacy and Licensing"
 * section. Until that proof exists, a repository whose licence does not permit republishing,
 * or has no licence file at all (all rights reserved by default), is NOT republished.
 */
export const REPUBLICATION_RULE = 'build-proved source of a public repository is republished licence '
  + 'notwithstanding, SPDX shown beside it (operator decision 2026-10-22); otherwise only what its licence permits';

/**
 * Whether a repository's files may be republished, from its classified licence:
 * `licence-permits`, or `only-if-proved-by-build` (no licence file, an unrecognised one, or one
 * that reserves distribution — republished only once the compile step proves the bytes).
 */
export const republicationFor = (licence) => (licence?.permitsRepublishing === true
  ? 'licence-permits' : 'only-if-proved-by-build');

/**
 * The `[dependencies]` of a Move.toml, minimally: per name, the keys of its inline table
 * (`git`, `subdir`, `rev`, `local`, `override`). Informational, for the compile step that
 * rewrites them; nothing here decides on it.
 */
export function moveTomlDependencies(text) {
  const out = {};
  let inDeps = false;
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (/^\[.*\]$/.test(line)) { inDeps = line === '[dependencies]'; continue; }
    if (!inDeps || line === '') continue;
    const m = /^([A-Za-z0-9_-]+)\s*=\s*\{(.*)\}\s*$/.exec(line);
    if (m === null) continue;
    const fields = {};
    for (const f of m[2].matchAll(/([A-Za-z_]+)\s*=\s*("([^"]*)"|true|false)/g)) {
      fields[f[1]] = f[3] ?? (f[2] === 'true');
    }
    out[m[1]] = fields;
  }
  return out;
}

/**
 * Fetch every file of a located package through `fetchLimited`, check each against the git
 * blob id its tree names, and return the file list (`path` relative to the package, `size`,
 * `sha256`) and the bytes. Refuses on the limits; null when the path is not a Move package.
 */
export async function fetchPackageFiles({ owner, repo, commit, path, entries, transport, resolve,
                                         pace = () => Promise.resolve(), extra = [] }) {
  const chosen = selectPackageFiles(entries, path, { extra });
  if (chosen === null) return null;
  if (chosen.length > LIMITS.maxFiles) return { limits: `${chosen.length} files, over ${LIMITS.maxFiles}` };
  const files = [];
  let total = 0;
  for (const e of chosen) {
    const bytes = await fetchLimited(rawUrl(owner, repo, commit, e.path),
                                     { maxBytes: LIMITS.maxFileBytes,
                                       ...(transport ? { transport } : {}),
                                       ...(resolve ? { resolve } : {}) });
    await pace();
    if (gitBlobId(bytes) !== e.blobId) {
      throw new Error(`${e.path}@${commit}: the bytes served are not the blob ${e.blobId} the tree names`);
    }
    total += bytes.length;
    if (total > LIMITS.maxPackageBytes) return { limits: `over ${LIMITS.maxPackageBytes} bytes` };
    files.push({ path: path === '' ? e.path : e.path.slice(path.length + 1), size: bytes.length,
                 sha256: sha256(bytes), blobId: e.blobId, bytes });
  }
  return { files, bytes: total };
}
