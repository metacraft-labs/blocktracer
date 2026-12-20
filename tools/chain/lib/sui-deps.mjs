// sui-deps.mjs — the dependency graph of a staged Sui package, fetched ahead of the compile
// through the module's own pinned path, so that `sui move build` runs offline.
//
// ── WHY ───────────────────────────────────────────────────────────────────────────────
//
// A Move.toml names its dependencies either by `local = "<path>"` or by `git = "<url>"`
// with a `rev` and an optional `subdir` (https://docs.sui.io/concepts/sui-move-concepts/packages).
// Left to itself, `sui move build` fetches every `git` dependency with its own git, from
// whatever host the manifest names, and adds the framework (`Sui` and `MoveStdlib`) as
// implicit git dependencies of every package that does not declare them. None of that goes
// through the checks `sui-source.mjs` applies (GitHub only, the sandboxed egress path, blobs
// bound to the tree that names them). So the graph is resolved here instead:
//
//   1. Every manifest of the staged tree is parsed as TOML (`dependencyEntries`, over the
//      table tree `move-toml.mjs` builds), so a dependency reaches the same place whichever
//      spelling it was written in. A form the rewrite below cannot carry over is refused, not
//      skipped.
//   2. Every `git` dependency becomes a node `(repository, revision, subdir)`; a `local`
//      dependency of a node is a node of the SAME repository and commit at the joined path;
//      a package that declares no framework dependency and does not set
//      `implicit-dependencies = false` gets the framework nodes the compiler would have added
//      (`SYSTEM_DEPENDENCIES`). Each node's revision is bound to a commit (below), and the
//      node is looked up in a dependency cache (`dependencyCache`) filled beforehand by
//      `fetchIntoCache` through `gitTree` and `fetchPackageFiles`. A node that is not in the
//      cache is missing, and a graph with a missing node is refused before the compiler is
//      started.
//   3. The nodes are staged beside the package (`<work>/deps/<owner>__<repo>/<commit>/<subdir>`)
//      and each manifest that named a `git` dependency, or relied on the implicit framework,
//      is rewritten so that the dependency is `local = "<relative path to the staged node>"`.
//      Only those dependency values change: the revision, the subdir and the files are the
//      ones the manifest named, so what is compiled is what the compiler would have fetched.
//
// The compiler is then started with git refusing every transport (`compilerNetworkEnv` in
// sui-verify.mjs) and in a sandbox with no network and no git binary at all, so a dependency
// this resolution missed fails the build loudly instead of being fetched.
//
// ── WHAT THE CACHE IS TRUSTED FOR: NOTHING ────────────────────────────────────────────
//
// The cache is a directory on disk, and nothing it holds is believed because it holds it.
// What a node's files are follows from its 40-hex COMMIT ID alone:
//
//   - The commit id comes from outside the cache: from the manifest that names it (a staged
//     manifest is either a plan file, checked against the SHA-256 the committed plan recorded,
//     or a cached dependency's manifest, itself proved by this same rule), from
//     `SYSTEM_DEPENDENCIES` (this file), or, for a named revision such as a tag, from the
//     committed records (`committedBindings`: the plan's located rows and the committed
//     reading's resolved dependencies) and, when fetching is allowed, from github.com asked
//     again on this run. When both answer and differ, the node is refused. A tag is never
//     resolved from the cache.
//   - Each cache entry carries the raw commit object and the raw tree objects from the
//     commit's root down to the package and through its `sources/` (the "proof", gathered by
//     `gitTree(..., proof: true)`), and, when the 40-hex revision a manifest names is an
//     annotated TAG object rather than a commit (git checks either out to the same tree), the
//     raw tag objects between it and its commit. `verifyTreeProof` hashes each object and
//     checks it against the id that names it — a tag against the revision (or the tag before
//     it), the commit object against the revision or the commit the last tag names, each tree
//     against the id its parent names — and then reads the package's file list and every
//     file's blob id out of the proved trees. The index's own file list is not used. A
//     symbolic link, a submodule or any other non-file entry where the package's files are
//     taken from refuses the package.
//   - Every cached file is read (without following a symbolic link) and its git blob id
//     computed from the bytes as read; a file whose id is not the one the proved tree names
//     refuses the node.
//
// So an entry edited consistently — a file and its index entry, or the tree objects too —
// still fails, because the edit cannot keep the commit object's hash. (Git's ids are SHA-1,
// and that is the strength of this binding: the same as the commit pin in the manifest.)
//
// The cache directory itself must be the user's own: `ensurePrivateDir` creates it 0700
// (by default under `$XDG_CACHE_HOME/blocktracer/sui-deps`, else `~/.cache/blocktracer/sui-deps`),
// and refuses one that is not owned by the user, is group- or world-writable, or has a
// symbolic link in its path (other than a root-owned one in the system layout, such as
// macOS's `/var` -> `/private/var`). Inside it no symbolic link is followed: every directory
// is checked with lstat and every file opened with O_NOFOLLOW.
//
// ── THE IMPLICIT FRAMEWORK ────────────────────────────────────────────────────────────
//
// Which framework revision the compiler adds is the compiler's own choice: Sui's CLI takes
// it from the framework snapshot manifest compiled into the binary
// (`crates/sui-framework-snapshot/manifest.json`, read by `crates/sui-package-alt`). For the
// pinned compiler (`sui 1.81.1-e04cf9aa915c`) the highest protocol that manifest holds is
// 138, whose revision is `SYSTEM_DEPENDENCIES.revision`, and the packages it adds are
// `MoveStdlib` and `Sui` (its build log names exactly those two). A different compiler may
// choose another revision, so the implicit nodes are refused for any other compiler version
// (`implicitFor`) rather than guessed.

import { createHash } from 'node:crypto';
import {
  closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';

import { parseToml } from './move-toml.mjs';
import {
  blocktracerCacheDir, CacheRefusal, currentUid, ensurePrivateDir, fetchPackageFiles, gitBlobId, gitObjectId, gitTree, isRegularMode,
  MAX_TAG_CHAIN, packageTreeRefusal, parseGitTree, parseRepository, safeRepoPath, safeRevision, tagTarget,
} from './sui-source.mjs';

// The private-directory check lives with the fetch path, which every cache directory goes
// through; it is re-exported here, where the dependency cache uses it.
export { CacheRefusal, ensurePrivateDir };
// sui-verify.mjs imports this module too; the two functions are only called at run time, so
// the cycle is resolved before either is used.
import { localDependencyPath, stageFiles } from './sui-verify.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const isCommit = (c) => typeof c === 'string' && /^[0-9a-f]{40}$/.test(c);

/**
 * The framework packages the pinned compiler adds to a package that declares none, and the
 * revision it adds them at (see the header).
 */
export const SYSTEM_DEPENDENCIES = Object.freeze({
  compiler: 'sui 1.81.1-e04cf9aa915c',
  repository: 'https://github.com/MystenLabs/sui',
  revision: '83f11dc85d5695a57894329b005b78d75f9bb059',
  protocolVersion: 138,
  packages: Object.freeze([
    Object.freeze({ name: 'MoveStdlib', subdir: 'crates/sui-framework/packages/move-stdlib' }),
    Object.freeze({ name: 'Sui', subdir: 'crates/sui-framework/packages/sui-framework' }),
  ]),
});

/**
 * The `[package] name`s of Sui's system packages. A package with one of these names is part
 * of the framework and gets no implicit dependency, and a package that declares a dependency
 * by one of these names has chosen its framework itself.
 */
export const SYSTEM_PACKAGE_NAMES = Object.freeze(['MoveStdlib', 'Sui', 'SuiSystem', 'Bridge', 'DeepBook']);

/** The files a dependency fetch takes besides `Move.toml` and `sources/**.move`, when present. */
export const DEPENDENCY_EXTRA_FILES = Object.freeze(['Move.lock', 'Published.toml']);

/** The keys a dependency's inline table may carry; the rewrite carries `override` over. */
const DEPENDENCY_KEYS = new Set(['git', 'rev', 'subdir', 'local', 'override']);

/**
 * A manifest's package and dependency entries, read from its TOML table tree (`parseToml`):
 *
 *   { package: { name, implicitDependencies }, dependencies: [{ name, fields, span, line }],
 *     devGit: [names], problems: [sentences], table: { exists, how, insertAt } }
 *
 * Every spelling of the `dependencies` table reaches it — a header with or without inner
 * spaces or quotes, a dotted key at the top level, an inline table — and every entry in it is
 * read: an entry must be an inline table (`Name = { … }`, which is what the rewrite replaces,
 * by its `span`, whatever line it is on) with keys from `DEPENDENCY_KEYS` and string or boolean
 * values. Anything else is a problem, because the rewrite could not carry it over: an entry
 * written as a sub-table (`[dependencies.Name]`) or with dotted keys (`Name.git = …`), a nested
 * table (`addr_subst`), an unknown key, an array of tables (`[[dependencies]]`), and a document
 * that does not parse. A `git` entry in `[dev-dependencies]` is a problem too: nothing here
 * fetches it. A manifest in the newer format (`[environments]`, `[dep-replacements]`) is a
 * problem: the implicit dependencies are named differently there (https://toml.io/en/v1.0.0).
 * `table.insertAt` is where an entry can be added: after the `[dependencies]` header line, or
 * null when the table is not a header section (an inline table cannot be extended).
 */
export function dependencyEntries(text) {
  const out = { package: { name: null, implicitDependencies: true }, dependencies: [], devGit: [], problems: [],
                table: { exists: false, how: null, insertAt: null } };
  let root;
  try { root = parseToml(text); } catch (e) {
    out.problems.push(`the manifest is not TOML this reader accepts (${e.message}), so its dependencies are not read`);
    return out;
  }
  for (const k of ['environments', 'dep-replacements']) {
    if (root.entries.has(k)) out.problems.push(`[${k}] is the newer manifest format, whose dependencies are not rewritten here`);
  }
  const pkg = root.entries.get('package');
  if (pkg !== undefined && pkg.type !== 'table') out.problems.push('`package` is not a table');
  if (pkg?.type === 'table') {
    const n = pkg.entries.get('name');
    if (n?.type === 'string') out.package.name = n.value;
    else if (n !== undefined) out.problems.push('[package] name is not a string');
    const imp = pkg.entries.get('implicit-dependencies');
    if (imp?.type === 'boolean') out.package.implicitDependencies = imp.value;
    else if (imp !== undefined) out.problems.push('[package] implicit-dependencies is not a boolean');
  }
  const read = (section) => {
    const t = root.entries.get(section);
    if (t === undefined) return [];
    if (t.type === 'aot') { out.problems.push(`[[${section}]] is an array of tables, not a dependency table`); return []; }
    if (t.type !== 'table') { out.problems.push(`\`${section}\` is not a table`); return []; }
    if (section === 'dependencies') out.table = { exists: true, how: t.how, insertAt: t.how === 'header' ? t.headerEnd : null };
    const rows = [];
    for (const [name, v] of t.entries) {
      if (v.type !== 'table' || v.how !== 'inline') {
        const form = v.type !== 'table' ? 'a value that is not a table'
          : v.how === 'dotted' || v.how === 'inline-dotted' ? `dotted keys (${name}.…)` : `a table header ([${section}.${name}])`;
        out.problems.push(`${section}: ${name} is written as ${form}, not as an inline table, which the rewrite does not carry over`);
        continue;
      }
      const line = root.lineAt(v.span[0]);
      const fields = {};
      const nested = [];
      for (const [k, f] of v.entries) {
        if (f.type === 'string' || f.type === 'boolean') fields[k] = f.value;
        else nested.push(k);
      }
      if (nested.length) {
        out.problems.push(`line ${line}: dependency ${name} has a field the rewrite does not carry ('${nested.join(', ')}')`);
        continue;
      }
      const unknown = Object.keys(fields).filter((k) => !DEPENDENCY_KEYS.has(k));
      if (unknown.length) {
        out.problems.push(`line ${line}: dependency ${name} has field(s) ${unknown.join(', ')}, which the rewrite does not carry`);
        continue;
      }
      if ((fields.git === undefined) === (fields.local === undefined)) {
        out.problems.push(`line ${line}: dependency ${name} names ${fields.git === undefined ? 'neither git nor local' : 'both git and local'}`);
        continue;
      }
      rows.push({ name, fields, span: v.span, line });
    }
    return rows;
  };
  out.dependencies = read('dependencies');
  for (const d of read('dev-dependencies')) if (d.fields.git !== undefined) out.devGit.push(d.name);
  for (const n of out.devGit) out.problems.push(`dev-dependency ${n} is a git dependency, which is not fetched here`);
  return out;
}

/** Whether a package gets the compiler's implicit framework dependencies. */
export function needsImplicit(parsed) {
  if (!parsed.package.implicitDependencies) return false;
  if (SYSTEM_PACKAGE_NAMES.includes(parsed.package.name)) return false;
  return !parsed.dependencies.some((d) => SYSTEM_PACKAGE_NAMES.includes(d.name));
}

/**
 * The implicit framework nodes for the compiler `compilerVersion`, or a refusal sentence when
 * that compiler is not the one `system` (default `SYSTEM_DEPENDENCIES`) was read for.
 */
export function implicitFor(compilerVersion, system = SYSTEM_DEPENDENCIES) {
  if (compilerVersion !== system.compiler) {
    return { refusal: `the implicit framework dependencies are known for ${system.compiler}, `
      + `not for ${compilerVersion === undefined ? 'an unnamed compiler' : `'${compilerVersion}'`}` };
  }
  return { nodes: system.packages.map((p) => ({ name: p.name,
    repository: system.repository, revision: system.revision, subdir: p.subdir })) };
}

/**
 * A manifest with the named dependencies' inline tables replaced by `{ local = "<path>" }`
 * (keeping `override = true`), each at the span `dependencyEntries` recorded, and `add`
 * entries inserted after the `[dependencies]` header line (the section is appended when there
 * is none; an inline or dotted dependency table cannot be extended, and is refused). Every
 * other byte is kept.
 */
export function rewriteManifest(text, parsed, { replace = new Map(), add = [] }) {
  const s = String(text);
  const value = (local, override) => {
    if (!/^[A-Za-z0-9._/-]+$/.test(local)) throw new Error(`'${local}' is not a plain relative path`);
    return `{ local = "${local}"${override ? ', override = true' : ''} }`;
  };
  const edits = [];
  for (const d of parsed.dependencies) {
    if (replace.has(d.name)) edits.push([d.span[0], d.span[1], value(replace.get(d.name), d.fields.override === true)]);
  }
  if (add.length) {
    if (!add.every((a) => /^[A-Za-z0-9_-]+$/.test(a.name))) throw new Error('an added dependency name is not a bare key');
    const lines = add.map((a) => `${a.name} = ${value(a.local, false)}\n`).join('');
    if (parsed.table.exists) {
      if (parsed.table.insertAt === null) {
        throw new Error('the dependency table is not a [dependencies] section, so no entry can be added to it');
      }
      const at = parsed.table.insertAt;
      edits.push([at, at, `${at > 0 && s[at - 1] !== '\n' ? '\n' : ''}${lines}`]);
    } else {
      edits.push([s.length, s.length, `${s === '' || s.endsWith('\n') ? '' : '\n'}\n[dependencies]\n${lines}`]);
    }
  }
  edits.sort((x, y) => y[0] - x[0]);
  let out = s;
  for (const [a, b, t] of edits) out = out.slice(0, a) + t + out.slice(b);
  return out;
}

// ── THE CACHE ─────────────────────────────────────────────────────────────────────────

const repoKey = (r) => `${r.owner}__${r.repo}`;
const encodePath = (p) => encodeURIComponent(p === '' ? '.' : p);
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/** The default dependency cache: per user, under `$XDG_CACHE_HOME` or `~/.cache`. */
export const defaultDependencyCacheDir = (env = process.env) => blocktracerCacheDir('sui-deps', env);

/** The directories `segs` under `root`, each checked (lstat: a directory of the user's, no link). */
function checkedDirs(root, segs, { create, uid }) {
  let cur = root;
  for (const seg of segs) {
    cur = join(cur, seg);
    let st;
    try { st = lstatSync(cur); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      if (!create) return null;
      mkdirSync(cur, { mode: 0o700 });
      st = lstatSync(cur);
    }
    if (st.isSymbolicLink()) throw new CacheRefusal(`${cur} is a symbolic link`);
    if (!st.isDirectory()) throw new CacheRefusal(`${cur} is not a directory`);
    if (st.uid !== uid) throw new CacheRefusal(`${cur} is not owned by this user`);
  }
  return cur;
}

/** Open `p` without following a final symbolic link (O_NOFOLLOW, and an lstat where it is absent). */
function openNoFollow(p, flags, mode) {
  try {
    if (NOFOLLOW === 0 && lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw Object.assign(new Error('symbolic link'), { code: 'ELOOP' });
    }
    return openSync(p, flags | NOFOLLOW, mode);
  } catch (e) {
    // Linux and macOS answer ELOOP for a final symbolic link under O_NOFOLLOW; FreeBSD EMLINK.
    if (e.code === 'ELOOP' || e.code === 'EMLINK') throw new CacheRefusal(`${p} is a symbolic link`);
    throw e;
  }
}

/** The bytes of `rel` under the checked `root`, or null when absent; never through a link. */
function readInside(root, rel, uid) {
  const segs = rel.split('/');
  const dir = checkedDirs(root, segs.slice(0, -1), { create: false, uid });
  if (dir === null) return null;
  const p = join(dir, segs[segs.length - 1]);
  let fd;
  try { fd = openNoFollow(p, fsConstants.O_RDONLY); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new CacheRefusal(`${p} is not a regular file`);
    if (st.uid !== uid) throw new CacheRefusal(`${p} is not owned by this user`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** Write `bytes` to `rel` under the checked `root` (mode 0600), never through a link. */
function writeInside(root, rel, bytes, uid) {
  const segs = rel.split('/');
  const dir = checkedDirs(root, segs.slice(0, -1), { create: true, uid });
  const fd = openNoFollow(join(dir, segs[segs.length - 1]),
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new CacheRefusal(`${rel} is not a regular file`);
    writeFileSync(fd, bytes);
  } finally { closeSync(fd); }
}

/**
 * Prove a package's file list from its 40-hex revision: `objects` is `{ commit, tags, trees }`
 * (base64 raw objects, as `gitTree(..., proof: true)` gathers them). When the revision names
 * an annotated tag, `tags` holds that tag object and any tag it names in turn: each must hash
 * to the id that names it (the first to `commit`), and the last must name a commit. The commit
 * object must hash to the revision itself or to the commit the last tag names, each tree to
 * the id its parent names, down to `subdir`; the package's files are then read out of the
 * proved trees exactly as `selectPackageFiles` chooses them: `Move.toml`, the `extra` files
 * present, and every regular `.move` file under `sources/`. A symbolic link, a submodule or
 * any other non-file entry in those places refuses the package (`packageTreeRefusal`).
 * Returns `{ treeId, commitObject, files: [{ path, blobId }] }` (paths package-relative) or
 * throws naming what failed.
 */
export function verifyTreeProof({ commit, subdir, objects, extra = DEPENDENCY_EXTRA_FILES }) {
  if (!isCommit(commit)) throw new Error(`'${commit}' is not a commit id`);
  if (objects === null || typeof objects !== 'object') throw new Error('the entry holds no tree proof');
  const tags = objects.tags === undefined ? [] : objects.tags;
  if (!Array.isArray(tags) || tags.length > MAX_TAG_CHAIN) throw new Error('the tree proof\'s tag chain is malformed');
  let commitId = commit;
  for (const [i, t] of tags.entries()) {
    const raw = Buffer.from(String(t), 'base64');
    if (gitObjectId('tag', raw) !== commitId) throw new Error(`the cached tag object is not tag ${commitId}`);
    const target = tagTarget(raw);
    const last = i === tags.length - 1;
    if (target === null || target.type !== (last ? 'commit' : 'tag')) {
      throw new Error(`the tag ${commitId} names ${target === null ? 'nothing' : `a ${target.type}`}, `
        + `not the ${last ? 'commit' : 'tag'} the proof holds next`);
    }
    commitId = target.object;
  }
  const commitRaw = Buffer.from(String(objects.commit ?? ''), 'base64');
  if (gitObjectId('commit', commitRaw) !== commitId) throw new Error(`the cached commit object is not commit ${commitId}`);
  const top = /^tree ([0-9a-f]{40})\n/.exec(commitRaw.subarray(0, 46).toString('latin1'));
  if (top === null) throw new Error(`commit ${commit} names no tree`);
  const trees = objects.trees !== null && typeof objects.trees === 'object' ? objects.trees : {};
  let count = 0;
  const treeOf = (id) => {
    if (!Object.hasOwn(trees, id)) throw new Error(`the tree proof lacks tree ${id}`);
    if (++count > 100_000) throw new Error('the tree proof is too large');
    const raw = Buffer.from(String(trees[id]), 'base64');
    if (gitObjectId('tree', raw) !== id) throw new Error(`the cached tree ${id} is not that tree`);
    return parseGitTree(raw);
  };
  const sub = safeRepoPath(subdir, { allowEmpty: true });
  let id = top[1];
  let here = treeOf(id);
  for (const seg of sub === '' ? [] : sub.split('/')) {
    const e = here.get(seg);
    if (e === undefined || e.mode !== '40000') throw new Error(`${sub} is not a directory at ${commit}`);
    id = e.id;
    here = treeOf(id);
  }
  const regular = (e) => e !== undefined && isRegularMode(e.mode);
  // The package directory's own entries, then (below) every entry under `sources/`, each
  // refused when it is a link, a submodule or anything but a file (or a directory to walk).
  const refuse = (entries, base) => {
    const r = packageTreeRefusal(entries, { base, extra });
    if (r !== null) throw new Error(`${sub || '.'} at ${commit}: ${r}`);
  };
  refuse([...here].map(([name, e]) => ({ path: name, mode: e.mode }))
    .filter((e) => !(e.path === 'sources' && e.mode === '40000')), '');
  const toml = here.get('Move.toml');
  if (!regular(toml)) throw new Error(`${sub || '.'} at ${commit} holds no Move.toml`);
  const files = [{ path: 'Move.toml', blobId: toml.id }];
  for (const x of extra) { const e = here.get(x); if (regular(e)) files.push({ path: x, blobId: e.id }); }
  const sources = [];
  const walk = (t, prefix) => {
    for (const [name, e] of t) {
      const p = `${prefix}/${name}`;
      if (e.mode === '40000') { walk(treeOf(e.id), p); continue; }
      refuse([{ path: p, mode: e.mode }], '');
      if (name.endsWith('.move')) sources.push({ path: safeRepoPath(p), blobId: e.id });
    }
  };
  const src = here.get('sources');
  if (src !== undefined && src.mode === '40000') walk(treeOf(src.id), 'sources');
  sources.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { treeId: id, commitObject: commitId, files: [...files, ...sources] };
}

/**
 * A dependency cache in `dir` (checked by `ensurePrivateDir` on first use):
 *   <owner>__<repo>/index/<commit>/<subdir>.json  { commit, subdir, objects, files }
 *   <owner>__<repo>/tree/<commit>/<subdir>/…      the files
 * `lookup(repository, commit, subdir)` takes a 40-hex commit only, and answers null (no entry),
 * `{ refused: reason }` (an entry that fails `verifyTreeProof`, a file that is not its proved
 * blob, a symbolic link, a directory that is not private) or `{ commit, commitObject, treeId, files,
 * read }`, where `commitObject` is the commit the proof reached (the revision itself, or the
 * commit an annotated tag at that id names), where `files` is the proved list with each file's size and SHA-256 taken from the bytes as
 * read, and `read(path)` returns those bytes. `store` writes one fetched package. `uid` is the
 * owner seam.
 */
export function dependencyCache(dir, { uid = currentUid() } = {}) {
  let checked = null;
  const base = () => (checked ??= ensurePrivateDir(dir, { uid }));
  return {
    dir,
    lookup(repository, commit, subdir) {
      const r = parseRepository(repository);
      if (r === null || !isCommit(commit)) return null;
      try {
        const sub = safeRepoPath(subdir, { allowEmpty: true });
        const root = base();
        const idx = readInside(root, `${repoKey(r)}/index/${commit}/${encodePath(sub)}.json`, uid);
        if (idx === null) return null;
        let index;
        try { index = JSON.parse(idx.toString('utf8')); } catch { return { refused: 'its index is not JSON' }; }
        let proved;
        try { proved = verifyTreeProof({ commit, subdir: sub, objects: index?.objects }); } catch (e) {
          return { refused: e.message };
        }
        const dirRel = `${repoKey(r)}/tree/${commit}${sub === '' ? '' : `/${sub}`}`;
        const bytesOf = new Map();
        const files = [];
        for (const f of proved.files) {
          const b = readInside(root, `${dirRel}/${f.path}`, uid);
          if (b === null) return { refused: `${f.path} is not in the cache` };
          if (gitBlobId(b) !== f.blobId) return { refused: `${f.path} is not the blob ${f.blobId} its proved tree names` };
          bytesOf.set(f.path, b);
          files.push({ path: f.path, size: b.length, sha256: sha256(b), blobId: f.blobId });
        }
        return { commit, commitObject: proved.commitObject, treeId: proved.treeId, files, read: (p) => bytesOf.get(p) ?? null };
      } catch (e) {
        if (e instanceof CacheRefusal) return { refused: e.message };
        throw e;
      }
    },
    store(repository, { commit, objects, files }, subdir) {
      const r = parseRepository(repository);
      if (r === null || !isCommit(commit)) throw new Error('a dependency is stored by repository and commit id');
      const sub = safeRepoPath(subdir, { allowEmpty: true });
      const root = base();
      const dirRel = `${repoKey(r)}/tree/${commit}${sub === '' ? '' : `/${sub}`}`;
      for (const f of files) writeInside(root, `${dirRel}/${safeRepoPath(f.path)}`, f.bytes, uid);
      writeInside(root, `${repoKey(r)}/index/${commit}/${encodePath(sub)}.json`,
        Buffer.from(`${JSON.stringify({ commit, subdir: sub, objects, files: files.map(({ path, size, sha256: h, blobId }) =>
          ({ path, size, sha256: h, blobId })) }, null, 1)}\n`), uid);
    },
  };
}

/**
 * Fetch one dependency `(repository, commit, subdir)` into `cache` through the pinned path:
 * `gitTree` (trees only, through the egress proxy to github.com, with the tree proof) and
 * `fetchPackageFiles` (each file bound to its blob id), with `DEPENDENCY_EXTRA_FILES`. Only a
 * 40-hex commit is fetched: a named revision is bound to its commit before (see the header).
 * Returns true when stored, false when the commit or the package does not exist or exceeds the
 * limits. `gitCacheDir` holds the bare tree caches (checked by `ensurePrivateDir`); `runImpl`,
 * `resolve` and `transport` are the seams, and `egress` the egress session (`openEgress`)
 * both halves go through instead of the process's default one (`defaultEgress`): its `git`
 * runs the tree transfers and its `transport` the file fetches, unless `runImpl` or
 * `transport` replaces that half.
 */
export async function fetchIntoCache({ cache, repository, commit, subdir, gitCacheDir, runImpl, resolve, transport,
                                       egress }) {
  const r = parseRepository(repository);
  if (r === null) return false;
  if (!isCommit(commit)) throw new Error(`a dependency is fetched by commit id, not '${commit}'`);
  ensurePrivateDir(gitCacheDir);
  const tree = await gitTree({ owner: r.owner, repo: r.repo, revision: commit, path: subdir, cacheDir: gitCacheDir,
                               proof: true, ...(runImpl ? { runImpl } : {}), ...(resolve ? { resolve } : {}),
                               ...(egress ? { egress } : {}) });
  if (tree === null) return false;
  // The files are fetched at the commit the proof reached (`commitObject`): a 40-hex revision
  // that names a tag object resolves to that commit, whose tree is the one listed.
  const got = await fetchPackageFiles({ owner: r.owner, repo: r.repo, commit: tree.commitObject ?? tree.commit, path: subdir,
    entries: tree.entries, extra: DEPENDENCY_EXTRA_FILES,
    ...(transport ? { transport } : egress ? { transport: (u, o) => egress.transport(u, o) } : {}),
    ...(resolve ? { resolve } : {}) });
  if (got === null || got.limits) return false;
  cache.store(r.url, { commit: tree.commit, objects: tree.proof, files: got.files }, subdir);
  return true;
}

/**
 * The committed `repository@revision -> commit` bindings of named revisions, from rows shaped
 * `{ repository, revision, commit }`: the plan's located rows' `source`, and the committed
 * reading's resolved dependencies. A 40-hex revision needs no binding and is skipped. Throws
 * when two committed rows bind one revision to two commits.
 */
export function committedBindings(rows) {
  const out = new Map();
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || typeof row.revision !== 'string' || isCommit(row.revision)) continue;
    let repo;
    try { repo = parseRepository(row.repository); } catch { continue; }
    if (repo === null || !isCommit(row.commit)) continue;
    const k = `${repo.url}@${row.revision}`;
    if (out.has(k) && out.get(k) !== row.commit) {
      throw new Error(`the committed records bind ${k} to two commits (${out.get(k)}, ${row.commit})`);
    }
    out.set(k, row.commit);
  }
  return out;
}

// ── THE GRAPH ─────────────────────────────────────────────────────────────────────────

/**
 * Resolve, stage and rewrite the dependency graph of a staged tree, offline.
 *
 *   packages         the staged packages of the located repository: `[{ dir, label }]`, each
 *                    `dir` holding a `Move.toml` that `stageTree` checked
 *   work             the build directory; nodes are staged under `<work>/deps`
 *   cache            a `dependencyCache`
 *   bindings         `committedBindings`: what a named revision is bound to (default: none)
 *   resolveRevision  optional `async ({ repository, revision }) => commit | null`, asking
 *                    github.com now through the pinned path (`gitResolveRevision`); when it
 *                    and `bindings` both answer and differ, the node is refused
 *   fetch            optional `async ({ repository, commit, subdir }) => void` that fills the
 *                    cache for a node it lacks or refuses (the pinned path); without it the
 *                    cache is all
 *   compilerVersion  `sui --version`'s answer, which decides the implicit framework nodes
 *   systemDependencies  the implicit framework's revision (default `SYSTEM_DEPENDENCIES`)
 *
 * Returns `{ ok: true, resolved, rewritten }` or `{ ok: false, reason, missing, problems }`.
 * `resolved` is the dependency set, one row per node: `{ repository, revision, commit, subdir,
 * treeId, binding, files, via: ['<package> -> <name> (git|local|implicit)'] }`, plus
 * `commitObject` (the commit the proved tag chain reaches) when `commit` is an annotated tag's id. Nothing is
 * written into the tree unless the whole graph resolves.
 */
export async function resolveOfflineGraph({ packages, work, cache, fetch, resolveRevision, bindings = new Map(),
                                            compilerVersion, systemDependencies = SYSTEM_DEPENDENCIES }) {
  const problems = [];
  const missing = [];
  const nodes = new Map(); // key -> { spec, hit, via, binding, dir }
  const manifests = []; // { dir, text, parsed, replace: Map(name -> nodeKey), add: [{ name, key }] }
  const keyOf = (s) => `${s.repository}@${s.revision}:${s.subdir}`;
  let implicit = null;

  const visitManifest = async (dir, label, text, origin) => {
    const parsed = dependencyEntries(text);
    for (const p of parsed.problems) problems.push(`${label}: ${p}`);
    const m = { dir, text, parsed, replace: new Map(), add: [] };
    manifests.push(m);
    const want = [];
    for (const d of parsed.dependencies) {
      if (d.fields.git !== undefined) {
        let repo;
        try { repo = parseRepository(d.fields.git); } catch (e) { problems.push(`${label}: ${d.name}: ${e.message}`); continue; }
        if (repo === null) { problems.push(`${label}: ${d.name}: ${d.fields.git} is not a GitHub repository`); continue; }
        if (d.fields.rev === undefined) { problems.push(`${label}: ${d.name}: a git dependency with no rev is not pinned`); continue; }
        let spec;
        try {
          spec = { repository: repo.url, revision: safeRevision(d.fields.rev),
                   subdir: safeRepoPath(d.fields.subdir ?? '', { allowEmpty: true }) };
        } catch (e) { problems.push(`${label}: ${d.name}: ${e.message}`); continue; }
        m.replace.set(d.name, keyOf(spec));
        want.push({ spec, via: `${label} -> ${d.name} (git)` });
      } else if (d.fields.local !== undefined && origin !== null) {
        // A local dependency of a fetched node: the same repository and commit, joined path.
        let p;
        try { p = localDependencyPath(origin.subdir, d.fields.local); } catch (e) { problems.push(`${label}: ${d.name}: ${e.message}`); continue; }
        want.push({ spec: { repository: origin.repository, revision: origin.commit, subdir: p },
                    via: `${label} -> ${d.name} (local)` });
      }
    }
    if (needsImplicit(parsed)) {
      implicit ??= implicitFor(compilerVersion, systemDependencies);
      if (implicit.refusal) problems.push(`${label}: ${implicit.refusal}`);
      else if (parsed.table.exists && parsed.table.insertAt === null) {
        problems.push(`${label}: the framework the compiler adds implicitly cannot be named in a dependency `
          + `table written as ${parsed.table.how === 'inline' ? 'an inline table' : 'dotted keys'}`);
      } else {
        for (const n of implicit.nodes) {
          const spec = { repository: n.repository, revision: n.revision, subdir: n.subdir };
          m.add.push({ name: n.name, key: keyOf(spec) });
          want.push({ spec, via: `${label} -> ${n.name} (implicit)` });
        }
      }
    }
    for (const w of want) await visitNode(w.spec, w.via);
  };

  // The commit a node's revision is bound to (see the header), or null with the problem recorded.
  const commitFor = async (spec, where) => {
    if (isCommit(spec.revision)) return { commit: spec.revision, binding: 'commit id' };
    const committed = bindings.get(`${spec.repository}@${spec.revision}`) ?? null;
    let live = null;
    if (resolveRevision) {
      try { live = await resolveRevision({ repository: spec.repository, revision: spec.revision }); } catch (e) {
        problems.push(`${where}: the revision could not be resolved through the pinned path: ${e.message}`);
        return null;
      }
      if (live === null) { problems.push(`${where}: the repository has no revision ${spec.revision} now`); return null; }
    }
    if (committed !== null && live !== null && committed !== live) {
      problems.push(`${where}: ${spec.revision} now names commit ${live}, but the committed record binds it to ${committed}`);
      return null;
    }
    const commit = committed ?? live;
    if (commit === null) return { commit: null };
    return { commit, binding: committed !== null && live !== null ? 'committed record, resolved now'
      : committed !== null ? 'committed record' : 'resolved now' };
  };

  const visitNode = async (spec, via) => {
    const key = keyOf(spec);
    const known = nodes.get(key);
    if (known) { known.via.push(via); return; }
    const entry = { spec, hit: null, via: [via] };
    nodes.set(key, entry);
    const where = `${spec.repository}@${spec.revision}:${spec.subdir || '.'}`;
    const bound = await commitFor(spec, where);
    if (bound === null) return;
    if (bound.commit === null) {
      missing.push({ repository: spec.repository, revision: spec.revision, subdir: spec.subdir, via,
                     reason: 'a named revision with no committed binding, and no live resolution' });
      return;
    }
    const look = () => cache.lookup(spec.repository, bound.commit, spec.subdir);
    let hit = look();
    if ((hit === null || hit.refused) && fetch) {
      try { await fetch({ repository: spec.repository, commit: bound.commit, subdir: spec.subdir }); } catch (e) {
        problems.push(`${where}: the fetch through the pinned path failed: ${e.message}`);
        return;
      }
      hit = look();
    }
    if (hit?.refused) { problems.push(`${where}: the cached entry is refused: ${hit.refused}`); return; }
    const toml = hit?.read('Move.toml') ?? null;
    if (hit === null || toml === null) {
      missing.push({ repository: spec.repository, revision: spec.revision, subdir: spec.subdir, via });
      return;
    }
    entry.hit = hit;
    entry.binding = bound.binding;
    entry.dir = join(work, 'deps', repoKey(parseRepository(spec.repository)), hit.commit,
                     ...(spec.subdir === '' ? [] : spec.subdir.split('/')));
    await visitManifest(entry.dir, `${parseRepository(spec.repository).repo}@${hit.commit.slice(0, 8)}:${spec.subdir || '.'}`,
                        toml.toString('utf8'), { repository: spec.repository, commit: hit.commit, subdir: spec.subdir });
  };

  for (const p of packages) {
    await visitManifest(p.dir, p.label, readFileSync(join(p.dir, 'Move.toml'), 'utf8'), null);
  }
  if (missing.length || problems.length) {
    const parts = [];
    if (missing.length) {
      parts.push(`dependenc${missing.length === 1 ? 'y' : 'ies'} not in the cache: `
        + missing.map((x) => `${x.repository}@${x.revision}:${x.subdir || '.'}${x.reason ? ` (${x.reason})` : ''}`).join(', '));
    }
    if (problems.length) parts.push(problems.join('; '));
    return { ok: false, reason: parts.join('; '), missing, problems };
  }

  // Stage every node (each file checked against the size and SHA-256 of the proved bytes the
  // lookup read), then rewrite the manifests that need it, in place.
  try {
    for (const n of nodes.values()) {
      mkdirSync(n.dir, { recursive: true });
      stageFiles(n.dir, '', n.hit.files, n.hit.read);
    }
  } catch (e) {
    return { ok: false, reason: `a cached dependency could not be staged: ${e.message}`, missing, problems };
  }
  const rel = (from, key) => relative(from, nodes.get(key).dir).split(sep).join('/');
  const rewritten = [];
  try {
    for (const m of manifests) {
      if (m.replace.size === 0 && m.add.length === 0) continue;
      const replace = new Map([...m.replace].map(([name, key]) => [name, rel(m.dir, key)]));
      const add = m.add.map((a) => ({ name: a.name, local: rel(m.dir, a.key) }));
      const text = rewriteManifest(m.text, m.parsed, { replace, add });
      writeFileSync(join(m.dir, 'Move.toml'), text);
      rewritten.push({ package: m.parsed.package.name, originalSha256: sha256(Buffer.from(m.text)),
                       stagedSha256: sha256(Buffer.from(text)),
                       replaced: [...m.replace.keys()], added: m.add.map((a) => a.name) });
    }
  } catch (e) {
    return { ok: false, reason: `a manifest could not be rewritten: ${e.message}`, missing, problems };
  }
  const resolved = [...nodes.values()].map((n) => ({
    repository: n.spec.repository, revision: n.spec.revision, commit: n.hit.commit, subdir: n.spec.subdir,
    // A revision that names an annotated tag records the commit the proved tag reaches too.
    ...(n.hit.commitObject !== undefined && n.hit.commitObject !== n.hit.commit ? { commitObject: n.hit.commitObject } : {}),
    treeId: n.hit.treeId, binding: n.binding, files: n.hit.files.length, via: n.via,
  })).sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
  return { ok: true, resolved, rewritten };
}
