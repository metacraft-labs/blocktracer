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
// through the checks `sui-source.mjs` applies (GitHub only, a validated address, blobs bound
// to the tree that names them). So the graph is resolved here instead:
//
//   1. Every manifest of the staged tree is read (`dependencyEntries`, strict: a form the
//      rewrite below would not carry over is refused, not skipped).
//   2. Every `git` dependency becomes a node `(repository, revision, subdir)`; a `local`
//      dependency of a node is a node of the SAME repository and commit at the joined path;
//      a package that declares no framework dependency and does not set
//      `implicit-dependencies = false` gets the framework nodes the compiler would have added
//      (`SYSTEM_DEPENDENCIES`). Each node is looked up in a dependency cache
//      (`dependencyCache`), filled beforehand by `fetchIntoCache` through `gitTree` and
//      `fetchPackageFiles`, and read back with each file checked against the git blob id its
//      tree named. A node that is not in the cache is missing, and a graph with a missing node
//      is refused before the compiler is started.
//   3. The nodes are staged beside the package (`<work>/deps/<owner>__<repo>/<commit>/<subdir>`)
//      and each manifest that named a `git` dependency, or relied on the implicit framework,
//      is rewritten so that the dependency is `local = "<relative path to the staged node>"`.
//      Only those dependency lines change: the revision, the subdir and the files are the
//      ones the manifest named, so what is compiled is what the compiler would have fetched.
//
// The compiler is then started with an environment in which git may use no transport but
// `file` (`compilerNetworkEnv` in sui-verify.mjs), so a dependency this resolution missed
// fails the build loudly instead of being fetched.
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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { fetchPackageFiles, gitBlobId, gitTree, parseRepository, safeRepoPath, safeRevision } from './sui-source.mjs';
// sui-verify.mjs imports this module too; the two functions are only called at run time, so
// the cycle is resolved before either is used.
import { localDependencyPath, stageFiles } from './sui-verify.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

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
 * A manifest's dependency entries, strictly: `{ name, package: { name, implicitDependencies },
 * dependencies: [{ name, fields, line }], devGit: [names], problems: [sentences] }`. Each
 * non-blank line of `[dependencies]` must be `Name = { key = "value", … }` with keys from
 * `DEPENDENCY_KEYS` and string or boolean values; anything else (a `[dependencies.Name]`
 * table, a nested table such as `addr_subst`, a multi-line entry) is a problem, because the
 * rewrite could not carry it over. A `git` entry in `[dev-dependencies]` is a problem too:
 * nothing here fetches it. A manifest in the newer format (`[environments]`,
 * `[dep-replacements]`) is a problem: the implicit dependencies are named differently there.
 * So is every spelling through which TOML would reach a dependency table that this reader does
 * not follow: a quoted or spaced header (`["dependencies"]`), an array of tables
 * (`[[dependencies]]`), and a dotted key (`dependencies.Name = …`, at the top level or in any
 * table), because the compiler would see a dependency the rewrite did not
 * (https://toml.io/en/v1.0.0#keys, #table).
 */
export function dependencyEntries(text) {
  const out = { package: { name: null, implicitDependencies: true }, dependencies: [], devGit: [], problems: [] };
  let section = null;
  const lines = String(text).split('\n');
  lines.forEach((raw, i) => {
    const line = raw.replace(/#.*$/, '').trim();
    if (line === '') return;
    const header = /^\[(.*)\]$/.exec(line);
    if (header) {
      section = header[1].trim();
      const bare = section.replace(/[\s"'\[\]]/g, '');
      if (/(^|\.)(dev-)?dependencies(\.|$)/.test(bare) && !/^(dependencies|dev-dependencies)(\.[A-Za-z0-9_-]+)?$/.test(section)) {
        out.problems.push(`line ${i + 1}: the header [${section}] names a dependency table in a form that is not read here`);
      }
      if (/^(dependencies|dev-dependencies)\./.test(section)) {
        out.problems.push(`line ${i + 1}: the table form [${section}] is not carried over`);
      }
      if (section === 'environments' || section.startsWith('dep-replacements')) {
        out.problems.push(`line ${i + 1}: [${section}] is the newer manifest format, whose dependencies are not rewritten here`);
      }
      return;
    }
    // A key that is not a bare name: dotted or quoted. Outside the dependency tables it could
    // still define one (`dependencies.X = …`); inside them it is an entry the reader skips.
    const key = /^([^=]*?)\s*=/.exec(line);
    if (key && !/^[A-Za-z0-9_-]+$/.test(key[1])) {
      out.problems.push(`line ${i + 1}: the key '${key[1]}' is dotted or quoted, which is not read here`);
      return;
    }
    if (section === 'package') {
      const m = /^(name|implicit-dependencies)\s*=\s*("([^"]*)"|true|false)\s*$/.exec(line);
      if (m && m[1] === 'name') out.package.name = m[3] ?? null;
      if (m && m[1] === 'implicit-dependencies') out.package.implicitDependencies = m[2] !== 'false';
      return;
    }
    if (section !== 'dependencies' && section !== 'dev-dependencies') return;
    const m = /^([A-Za-z0-9_-]+)\s*=\s*\{(.*)\}$/.exec(line);
    if (m === null) { out.problems.push(`line ${i + 1}: dependency '${line}' is not a one-line inline table`); return; }
    const fields = {};
    let rest = m[2];
    const pair = /^\s*([A-Za-z_]+)\s*=\s*("([^"\\]*)"|true|false)\s*(,|$)/;
    for (let p = pair.exec(rest); p !== null && rest.trim() !== ''; p = pair.exec(rest)) {
      fields[p[1]] = p[3] ?? (p[2] === 'true');
      rest = rest.slice(p[0].length);
    }
    if (rest.trim() !== '') { out.problems.push(`line ${i + 1}: dependency ${m[1]} has a field the rewrite does not carry ('${rest.trim()}')`); return; }
    const unknown = Object.keys(fields).filter((k) => !DEPENDENCY_KEYS.has(k));
    if (unknown.length) { out.problems.push(`line ${i + 1}: dependency ${m[1]} has field(s) ${unknown.join(', ')}, which the rewrite does not carry`); return; }
    if (section === 'dev-dependencies') { if (fields.git !== undefined) out.devGit.push(m[1]); return; }
    out.dependencies.push({ name: m[1], fields, line: i });
  });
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
 * that compiler is not the one `SYSTEM_DEPENDENCIES` was read for.
 */
export function implicitFor(compilerVersion) {
  if (compilerVersion !== SYSTEM_DEPENDENCIES.compiler) {
    return { refusal: `the implicit framework dependencies are known for ${SYSTEM_DEPENDENCIES.compiler}, `
      + `not for ${compilerVersion === undefined ? 'an unnamed compiler' : `'${compilerVersion}'`}` };
  }
  return { nodes: SYSTEM_DEPENDENCIES.packages.map((p) => ({ name: p.name,
    repository: SYSTEM_DEPENDENCIES.repository, revision: SYSTEM_DEPENDENCIES.revision, subdir: p.subdir })) };
}

/**
 * A manifest with the named dependency lines replaced by `Name = { local = "<path>" }`
 * (keeping `override = true`) and `add` entries inserted after `[dependencies]` (the section is
 * appended when there is none). Every other line is kept byte for byte.
 */
export function rewriteManifest(text, parsed, { replace = new Map(), add = [] }) {
  const lines = String(text).split('\n');
  const fmt = (name, local, override) => {
    if (!/^[A-Za-z0-9._/-]+$/.test(local)) throw new Error(`'${local}' is not a plain relative path`);
    return `${name} = { local = "${local}"${override ? ', override = true' : ''} }`;
  };
  for (const d of parsed.dependencies) {
    if (replace.has(d.name)) lines[d.line] = fmt(d.name, replace.get(d.name), d.fields.override === true);
  }
  if (add.length) {
    const added = add.map((a) => fmt(a.name, a.local, false));
    const h = lines.findIndex((l) => l.replace(/#.*$/, '').trim() === '[dependencies]');
    if (h >= 0) lines.splice(h + 1, 0, ...added);
    else lines.push('', '[dependencies]', ...added, '');
  }
  return lines.join('\n');
}

// ── THE CACHE ─────────────────────────────────────────────────────────────────────────

const repoKey = (r) => `${r.owner}__${r.repo}`;
const encodePath = (p) => encodeURIComponent(p === '' ? '.' : p);

/**
 * A dependency cache in `dir`:
 *   <owner>__<repo>/revisions.json               revision → commit
 *   <owner>__<repo>/index/<commit>/<subdir>.json  { commit, treeId, files: [{ path, size, sha256, blobId }] }
 *   <owner>__<repo>/tree/<commit>/<subdir>/…      the files
 * `lookup` answers `{ commit, treeId, files, read }` or null; `read` returns a file's bytes only
 * when they are the git blob the index names, so a file altered in the cache reads as absent.
 * `store` writes one fetched package.
 */
export function dependencyCache(dir) {
  const base = (r) => join(dir, repoKey(r));
  const revisions = (r) => {
    const f = join(base(r), 'revisions.json');
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {};
  };
  const commitOf = (r, revision) => {
    const c = /^[0-9a-f]{40}$/.test(revision) ? revision : revisions(r)[revision] ?? null;
    // The commit becomes a directory segment, so a cache entry that maps a name to anything
    // but a commit id is not followed.
    return typeof c === 'string' && /^[0-9a-f]{40}$/.test(c) ? c : null;
  };
  return {
    dir,
    lookup(repository, revision, subdir) {
      const r = parseRepository(repository);
      const commit = commitOf(r, safeRevision(revision));
      if (commit === null) return null;
      const idx = join(base(r), 'index', commit, `${encodePath(subdir)}.json`);
      if (!existsSync(idx)) return null;
      const index = JSON.parse(readFileSync(idx, 'utf8'));
      const root = join(base(r), 'tree', commit, ...(subdir === '' ? [] : subdir.split('/')));
      const blobs = new Map(index.files.map((f) => [f.path, f.blobId]));
      const read = (rel) => {
        const p = join(root, ...safeRepoPath(rel).split('/'));
        if (!existsSync(p)) return null;
        const b = readFileSync(p);
        return gitBlobId(b) === blobs.get(rel) ? b : null;
      };
      return { commit, treeId: index.treeId ?? null, files: index.files, read };
    },
    store(repository, revision, { commit, treeId, files }, subdir) {
      const r = parseRepository(repository);
      mkdirSync(base(r), { recursive: true });
      if (!/^[0-9a-f]{40}$/.test(revision)) {
        const revs = revisions(r);
        revs[revision] = commit;
        writeFileSync(join(base(r), 'revisions.json'), `${JSON.stringify(revs, null, 1)}\n`);
      }
      const root = join(base(r), 'tree', commit, ...(subdir === '' ? [] : subdir.split('/')));
      for (const f of files) {
        const p = join(root, ...safeRepoPath(f.path).split('/'));
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, f.bytes);
      }
      const idx = join(base(r), 'index', commit, `${encodePath(subdir)}.json`);
      mkdirSync(dirname(idx), { recursive: true });
      writeFileSync(idx, `${JSON.stringify({ commit, treeId, files: files.map(({ path, size, sha256: h, blobId }) =>
        ({ path, size, sha256: h, blobId })) }, null, 1)}\n`);
    },
  };
}

/**
 * Fetch one dependency `(repository, revision, subdir)` into `cache` through the pinned path:
 * `gitTree` (trees only, a validated address of github.com) and `fetchPackageFiles` (each file
 * bound to its blob id), with `DEPENDENCY_EXTRA_FILES`. Returns true when stored, false when the
 * revision or the package does not exist or exceeds the limits. `gitCacheDir` holds the bare
 * tree caches; `runImpl`, `resolve` and `transport` are the seams.
 */
export async function fetchIntoCache({ cache, repository, revision, subdir, gitCacheDir, runImpl, resolve, transport }) {
  const r = parseRepository(repository);
  if (r === null) return false;
  const tree = await gitTree({ owner: r.owner, repo: r.repo, revision, path: subdir, cacheDir: gitCacheDir,
                               ...(runImpl ? { runImpl } : {}), ...(resolve ? { resolve } : {}) });
  if (tree === null) return false;
  const got = await fetchPackageFiles({ owner: r.owner, repo: r.repo, commit: tree.commit, path: subdir,
    entries: tree.entries, extra: DEPENDENCY_EXTRA_FILES,
    ...(transport ? { transport } : {}), ...(resolve ? { resolve } : {}) });
  if (got === null || got.limits) return false;
  cache.store(r.url, revision, { commit: tree.commit, treeId: tree.treeId, files: got.files }, subdir);
  return true;
}

// ── THE GRAPH ─────────────────────────────────────────────────────────────────────────

/**
 * Resolve, stage and rewrite the dependency graph of a staged tree, offline.
 *
 *   packages         the staged packages of the located repository: `[{ dir, label }]`, each
 *                    `dir` holding a `Move.toml` that `stageTree` checked
 *   work             the build directory; nodes are staged under `<work>/deps`
 *   cache            a `dependencyCache`
 *   fetch            optional `async ({ repository, revision, subdir }) => void` that fills the
 *                    cache for a node it lacks (the pinned path); without it the cache is all
 *   compilerVersion  `sui --version`'s answer, which decides the implicit framework nodes
 *
 * Returns `{ ok: true, resolved, rewritten }` or `{ ok: false, reason, missing, problems }`.
 * `resolved` is the dependency set, one row per node: `{ repository, revision, commit, subdir,
 * treeId, via: ['<package> -> <name> (git|local|implicit)'] }`. Nothing is written into the
 * tree unless the whole graph resolves.
 */
export async function resolveOfflineGraph({ packages, work, cache, fetch, compilerVersion }) {
  const problems = [];
  const missing = [];
  const nodes = new Map(); // key -> { spec, hit, via }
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
      implicit ??= implicitFor(compilerVersion);
      if (implicit.refusal) problems.push(`${label}: ${implicit.refusal}`);
      else {
        for (const n of implicit.nodes) {
          const spec = { repository: n.repository, revision: n.revision, subdir: n.subdir };
          m.add.push({ name: n.name, key: keyOf(spec) });
          want.push({ spec, via: `${label} -> ${n.name} (implicit)` });
        }
      }
    }
    for (const w of want) await visitNode(w.spec, w.via);
  };

  const visitNode = async (spec, via) => {
    const key = keyOf(spec);
    const known = nodes.get(key);
    if (known) { known.via.push(via); return; }
    const entry = { spec, hit: null, via: [via] };
    nodes.set(key, entry);
    let hit = cache.lookup(spec.repository, spec.revision, spec.subdir);
    if (hit === null && fetch) {
      await fetch(spec);
      hit = cache.lookup(spec.repository, spec.revision, spec.subdir);
    }
    const toml = hit?.read('Move.toml') ?? null;
    if (hit === null || toml === null || hit.files.some((f) => hit.read(f.path) === null)) {
      missing.push({ repository: spec.repository, revision: spec.revision, subdir: spec.subdir, via });
      return;
    }
    entry.hit = hit;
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
        + missing.map((x) => `${x.repository}@${x.revision}:${x.subdir || '.'}`).join(', '));
    }
    if (problems.length) parts.push(problems.join('; '));
    return { ok: false, reason: parts.join('; '), missing, problems };
  }

  // Stage every node (each file checked against the sha256 its index recorded and, in `read`,
  // the blob id), then rewrite the manifests that need it, in place.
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
  const resolved = [...nodes.values()].map((n) => ({
    repository: n.spec.repository, revision: n.spec.revision, commit: n.hit.commit, subdir: n.spec.subdir,
    treeId: n.hit.treeId, files: n.hit.files.length, via: n.via,
  })).sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
  return { ok: true, resolved, rewritten };
}
