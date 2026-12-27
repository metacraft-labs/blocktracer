#!/usr/bin/env node
// Deploy gate — the artefacts this deploy publishes must be the ones THIS
// COMMIT AND THIS RUN produced, not merely files that happen to bear the right
// names.
//
//   node tools/deploy/check-freshness.mjs record --built result --staged site …
//   node tools/deploy/check-freshness.mjs verify --manifest <m> --dir site
//   node tools/deploy/check-freshness.mjs verify --manifest <m> --origin <url>
//
// ── Why this file exists, stated as the thing it is NOT ────────────────────
//
// `check-assets.mjs` is the sibling of this file and it answers a DIFFERENT
// question. It asks: does every same-origin URL a published page names resolve
// to non-empty bytes? That is an EXISTENCE claim, and existence is not
// freshness. A publish tree carrying last week's `hydrate.js` under the right
// name passes every one of A1–A6 — the reference resolves, the file is not
// empty, a page names it, the tree has an index. Every number it prints would
// be a true number about the wrong bytes.
//
// That gap is not hypothetical for this repository. The deploy log already
// prints `ok: /assets/hydrate.js (1162553 bytes)` and
// `engine wasm: vendored 18284951 bytes`, and both lines are REPORTS. Nothing
// compares either figure to anything. On 2026-09-01 both were read off the
// live site and taken as evidence of a stale deploy; they were in fact
// faithful, and it took reading four workflow logs to establish that, because
// no check anywhere had ever asserted the property.
//
// So: this file asserts freshness, and `check-assets.mjs` keeps asserting
// existence. Neither subsumes the other — an artefact can be present and stale,
// or fresh and unreferenced, and those are different defects with different
// fixes.
//
// ── "Fresh" means three different things, and they are not interchangeable ──
//
// The site publishes three classes of artefact with three different origins,
// and a check that treated them alike would be wrong about at least two:
//
//   BUILT     the hydration bundle, every page, every stylesheet. This
//             repository builds them, from this commit, in this run. Freshness
//             is EXACT IDENTITY with `nix build .#default`'s output: the
//             staged byte and the built byte must be the same byte. Anything
//             else is a copy step that went wrong or a tree that was touched
//             after it was built.
//
//   VENDORED  `/replay-engine/**`. Built by ANOTHER REPOSITORY and fetched at
//             deploy time. Freshness here is identity with WHAT THIS RUN
//             FETCHED, recorded by `fetch-engine.sh` at fetch time. A STALE
//             engine — a leftover directory, a half-written file, an edge that
//             served the runner a previous deployment — does not match and
//             fails.
//
//             THIS CLASS IS NOT SELF-SUFFICIENT, and the reason is worth
//             stating because this file used to claim the opposite. It said
//             the check "catches staleness without ever having an opinion
//             about version", and that a version pin "would make an unrelated
//             CodeTracer release break this repository's deploy". The first
//             half was true and the second was the wrong conclusion drawn from
//             it: identity-with-what-this-run-fetched is vacuous about WHICH
//             engine was fetched, and on 2026-09-04 two runs an hour apart
//             fetched `e63dd40a…`/18,117,700 bytes and `22acb8e1…`/18,117,658
//             bytes. Both manifests were faithful. Both passed here. A
//             like-for-like comparison was lost anyway.
//
//             So the identity question is now answered one layer down, by
//             `client/hydrate/engine-pin.txt` and the assertions in
//             `fetch-engine.sh` — a CONTENT pin against content-addressed URLs,
//             which is not the version pin the old paragraph feared and does
//             not break on an unrelated release. This file's job is unchanged
//             and still necessary: the pin governs the FETCH, and everything
//             between the fetch and the visitor — the copy into `site/`, the
//             upload, what the origin ends up serving — is what these checks
//             see and the pin cannot.
//
//   FROZEN    `/t/**/*.ct`, the trace containers generated from immutable inputs
//             and a pinned recorder. Their bytes must match the prepared
//             fixtures or the explicitly declared producer output. A different
//             container under the same input-derived URL silently changes what
//             a visitor replays. The comparison therefore remains an
//             IMMUTABILITY claim even though the container bytes are generated
//             rather than committed.
//
// ── Where it runs, and why twice ───────────────────────────────────────────
//
// `verify --dir site` runs BEFORE the upload, over the staged bytes. That is
// where every existing gate in this workflow runs, and it proves the tree is
// what this commit built.
//
// `verify --origin <url>` runs AFTER `wrangler pages deploy`, against the
// deployment the visitor will actually be served. This is the half no check in
// this repository has ever performed: every gate up to now inspects the bytes
// the deploy INTENDS to upload and nothing observes what the origin ends up
// serving. `wrangler pages deploy` uploads by content hash and skips what it
// believes the project already has, so "the upload succeeded" and "the origin
// serves these bytes" are two claims and only the first was ever checked.
// Post-deploy verification is what makes "a deploy silently published a stale
// artefact" a failing build rather than an unfalsifiable worry.
//
// ── What this does NOT catch, stated rather than hidden ────────────────────
//
//   * `--origin` verifies the NAMED CRITICAL SET, not all ~690 files. Fetching
//     the whole tree over the network on every deploy would cost more than it
//     is worth, so the set is explicit and listed in the manifest. F6b then
//     asserts its MEMBERSHIP, not its size: the artefacts named in `MUST` must
//     be in it, so a set that silently shrank past them fails rather than
//     passing as "all 1 of 1 match". A set that loses only its frozen container
//     or its debug shell does NOT fail — both are added conditionally in
//     `record`, and nothing here asserts the tree produced them.
//   * A CDN that serves the correct bytes to this runner and stale bytes to a
//     visitor in another region is out of reach of any single-origin fetch.
//   * The BUILT class is identity with `result/`. If `nix build` itself
//     produced the wrong output, this file agrees with it. That is the flake's
//     claim to make, not this one's.

import { createHash } from "node:crypto";
import { brotliDecompressSync } from "node:zlib";
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, relative, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { BUNDLE_URL_PATTERN, bundleKeysOf } from "../capture/lib/hydration-bundle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolvePath(HERE, "..", "..");

// The URL prefix the vendored engine is published under. Written as a literal
// because this file reads PUBLISHED BYTES, and the published bytes are where the
// build configuration ended up. Reading the config instead would make the guard agree
// with the intent rather than with the deployment.
const ENGINE_PREFIX = "replay-engine/";

// The hydration bundle is named by the hash of its bytes, so its key is read from the
// recorded artefacts. A build publishes exactly one; F0 refuses none, and refuses more
// than one, which is a tree holding two builds' files.
const recordedBundles = (artefacts) => bundleKeysOf(Object.keys(artefacts));

// Where local fixture preparation writes trace containers. Two roots because
// it has two: chain captures live beside the chain fixtures, the language tour
// beside the trace fixtures. A root that matches nothing costs nothing; a root
// that EXISTS and is not listed is a hole, which is why F4 reports the count it
// found in each.
const FIXTURE_ROOTS = ["fixtures", join("client", "fixtures")];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

// ── The tree ───────────────────────────────────────────────────────────────

const statOf = (p) => { try { return statSync(p); } catch { return null; } };

export function walkFiles(dir) {
  const out = [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const p = join(dir, e.name);
    // NOT `out.push(...walkFiles(p))`. A spread passes every element as an
    // ARGUMENT, and V8's argument limit is around 125,000 — so this threw
    // `RangeError: Maximum call stack size exceeded` the first time a publish
    // tree got big enough. Publish run 38328767038 reached this checker with a
    // 385,731-page tree, having passed the stage, the render, the pointer pin,
    // the index guard and the engine vendoring, and died here in 4 seconds.
    // Reproduced in isolation: 140,000 files in one directory is enough.
    // A loop has no argument list and no limit.
    if (e.isDirectory()) for (const f of walkFiles(p)) out.push(f);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** publish-relative, forward-slashed — the form a URL path takes. */
const relKey = (root, p) => relative(root, p).split(sep).join("/");

function hashTree(root) {
  const out = new Map();
  for (const f of walkFiles(root)) {
    const buf = readFileSync(f);
    out.set(relKey(root, f), { sha256: sha256(buf), bytes: buf.length });
  }
  return out;
}

// ── approxMegabytes, mirrored ──────────────────────────────────────────────

/** `client/src/debugger/replay_engine.nim`'s `approxMegabytes`, in JS.
 *
 *  Mirrored rather than imported because it is four Nim tokens and this file
 *  cannot run Nim. It is a mirror WITH A TEST: the selftest pins the two
 *  numbers this repository has actually shipped, so a drift between the two
 *  implementations fails here rather than in a visitor's browser. */
export function approxMegabytes(bytes) {
  return `${Math.floor((bytes + 500_000) / 1_000_000)} MB`;
}

/** The `ReplayEngineWasmBytes*` constant, read from the Nim source. */
export function declaredEngineBytes(nimSource) {
  const m = /ReplayEngineWasmBytes\*?\s*=\s*([0-9_]+)/.exec(nimSource);
  return m ? Number(m[1].replace(/_/g, "")) : null;
}

// ── record ─────────────────────────────────────────────────────────────────

export function record({ built, staged, engineFetch, nimSourcePath, repoRoot, produced = [] }) {
  const builtHashes = hashTree(built);
  const stagedHashes = hashTree(staged);

  const artefacts = {};
  for (const [rel, h] of builtHashes) artefacts[rel] = { class: "built", ...h };
  for (const [rel, h] of stagedHashes) {
    if (rel.startsWith(ENGINE_PREFIX)) artefacts[rel] = { class: "vendored", ...h };
  }
  // Frozen is a PROPERTY of a staged artefact, not a fourth tree: a container
  // is published from `result/` like everything else, so it is already recorded
  // as built. The class is overwritten because the stronger claim wins — for a
  // `.ct` the question is not "does it match this build" but "does it match the
  // capture that was frozen", and the second implies the first.
  for (const rel of Object.keys(artefacts)) {
    if (rel.startsWith("t/") && rel.endsWith(".ct")) artefacts[rel].class = "frozen";
  }

  // The prepared captures, by CONTENT rather than by path. The published
  // layout sharded them into `/t/<a>/<b>/<id>/trace.ct` and the fixture keeps
  // its transaction-hash filename, so a path map would be a second place for
  // the sharding rule to live — and a second place is how two spellings of one
  // rule come to disagree. Hashes need no map.
  const frozenSource = new Map();
  for (const root of FIXTURE_ROOTS) {
    const abs = join(repoRoot, root);
    for (const f of walkFiles(abs)) {
      if (!f.endsWith(".ct")) continue;
      frozenSource.set(sha256(readFileSync(f)), relKey(repoRoot, f));
    }
  }
  // AND THE CAPTURES THE BUILD PRODUCED, declared by the caller with `--produced`.
  // A chain whose container is recorded inside the flake (route 3 of Chain-Delivery
  // DEL-5: tools/chain/nix/eth.nix) has no committed `.ct` to be held to, by design.
  // It is held to the build's own declared output instead. That is legitimate ONLY
  // because the output is byte-reproducible: the recorder derives its recording id
  // and orders its variables, so a rebuild of the same inputs writes the same bytes.
  // A producer that was not reproducible would publish different bytes under the
  // same input-derived URL, which is what F4 exists to refuse, and declaring such a
  // tree here would launder exactly that.
  for (const dir of produced) {
    for (const f of walkFiles(dir)) {
      if (!f.endsWith(".ct")) continue;
      frozenSource.set(sha256(readFileSync(f)), `produced:${relKey(dir, f)}`);
    }
  }

  let nim = null;
  try { nim = readFileSync(nimSourcePath, "utf8"); } catch { /* reported by F5 */ }

  const counts = { built: 0, vendored: 0, frozen: 0 };
  for (const a of Object.values(artefacts)) counts[a.class]++;

  // THE CRITICAL SET — what `--origin` re-fetches from the live deployment.
  // One artefact per class plus the site's entry point, so a post-deploy
  // failure names which KIND of publishing went wrong rather than just that
  // something did. Chosen by rule, not by hand, so a tree that stops producing
  // one of them shrinks the set and fails F6b.
  const critical = [];
  const add = (rel) => { if (artefacts[rel] && !critical.includes(rel)) critical.push(rel); };
  add("index.html");
  for (const rel of recordedBundles(artefacts)) add(rel);
  add(`${ENGINE_PREFIX}worker.js`);
  add(`${ENGINE_PREFIX}pkg/db_backend.js`);
  add(`${ENGINE_PREFIX}pkg/db_backend_bg.wasm`);
  // The first debug shell, in sorted order, and the first frozen container.
  const firstOf = (pred) => Object.keys(artefacts).sort().find(pred);
  const shell = firstOf((r) => /^.*\/tx\/.*\/debug\/index\.html$/.test(r));
  if (shell) add(shell);
  const ct = firstOf((r) => artefacts[r].class === "frozen");
  if (ct) add(ct);

  return {
    version: 1,
    recordedAt: new Date().toISOString(),
    commit: process.env.GITHUB_SHA ?? "(not set)",
    runId: process.env.GITHUB_RUN_ID ?? "local",
    builtFrom: built,
    stagedFrom: staged,
    artefacts,
    counts,
    critical,
    engineFetch,
    frozenSource: Object.fromEntries(frozenSource),
    declaredEngineBytes: nim ? declaredEngineBytes(nim) : null,
  };
}

// ── verify ─────────────────────────────────────────────────────────────────

/** A verification target: something that can produce the bytes for a
 *  publish-relative path, and may or may not be able to enumerate itself. */
function dirTarget(dir) {
  return {
    what: `directory ${dir}`,
    canEnumerate: true,
    list: () => [...hashTree(dir).keys()],
    read: (rel) => { try { return readFileSync(join(dir, rel)); } catch { return null; } },
  };
}

function originTarget(base) {
  const root = base.replace(/\/+$/, "");
  return {
    what: `origin ${root}`,
    canEnumerate: false,
    list: () => null,
    read: async (rel) => {
      const res = await fetch(`${root}/${rel}`, { redirect: "follow" });
      if (!res.ok) return null;
      return Buffer.from(await res.arrayBuffer());
    },
  };
}

export async function verify({ manifest, target }) {
  const checks = [];
  /** ok === true PASS, false FAIL, null NOT REQUIRED (never counted as a pass). */
  const add = (id, title, ok, detail) => checks.push({ id, title, ok, detail });

  const A = manifest.artefacts ?? {};
  const bundles = recordedBundles(A);
  const bundle = bundles[0] ?? null;
  const inClass = (c) => Object.keys(A).filter((r) => A[r].class === c).sort();
  const fmt = (arr, render, n = 12) =>
    arr.slice(0, n).map((v) => `        ${render(v)}`).join("\n") +
    (arr.length > n ? `\n        … and ${arr.length - n} more` : "");

  // ── F0 — the manifest describes something ────────────────────────────────
  //
  // FIRST, because every check below is a comparison AGAINST it: an empty
  // manifest makes F1 "all 0 of 0 artefacts match" and green, which is the
  // vacuous pass this whole file exists to close. The subject's emptiness is
  // itself a check.
  const total = Object.keys(A).length;
  const recorded = manifest.counts ?? {};
  const countsAgree =
    recorded.built === inClass("built").length &&
    recorded.vendored === inClass("vendored").length &&
    recorded.frozen === inClass("frozen").length;
  if (total === 0) {
    add("F0", "the manifest records artefacts, and its own counts are true", false,
      "the manifest records ZERO artefacts — every check below would pass vacuously over it");
  } else if (!countsAgree) {
    add("F0", "the manifest records artefacts, and its own counts are true", false,
      `the manifest's own counts disagree with its artefact list: it declares ` +
      `built=${recorded.built} vendored=${recorded.vendored} frozen=${recorded.frozen}, ` +
      `and it contains built=${inClass("built").length} vendored=${inClass("vendored").length} ` +
      `frozen=${inClass("frozen").length}. A manifest that miscounts itself cannot be ` +
      `the standard anything else is held to.`);
  } else if (bundles.length !== 1) {
    // The one artefact this whole investigation was about. A manifest that
    // does not record it cannot fail on it, and F1 would be green.
    add("F0", "the manifest records artefacts, and its own counts are true", false,
      bundles.length === 0
        ? `${total} artefact(s) recorded but NONE of them is ${BUNDLE_URL_PATTERN}. The hydration ` +
          `bundle is the artefact this gate exists for; a manifest without it holds the deploy to ` +
          `nothing on the file whose staleness is user-visible. Check that nix build produced it ` +
          `(packages.default publishes packages.hydration-bundle).`
        : `${bundles.length} hydration bundles are recorded (${bundles.map((r) => "/" + r).join(", ")}) ` +
          `and one build publishes one. The others are another build's files in this output.`);
  } else {
    add("F0", "the manifest records artefacts, and its own counts are true", true,
      `${total} artefact(s): ${recorded.built} built, ${recorded.vendored} vendored, ` +
      `${recorded.frozen} frozen; /${bundle} is recorded ` +
      `(${A[bundle].bytes} bytes, sha256 ${A[bundle].sha256.slice(0, 12)}…)`);
  }

  if (target.canEnumerate) {
    // ── F1 — every BUILT artefact is byte-identical to this commit's build ──
    const builtRels = inClass("built");
    const wrong = [];
    const absent = [];
    for (const rel of builtRels) {
      const buf = await target.read(rel);
      if (buf === null) { absent.push(rel); continue; }
      const got = sha256(buf);
      if (got !== A[rel].sha256) {
        wrong.push({ rel, want: A[rel], gotSha: got, gotBytes: buf.length });
      }
    }
    const bad = wrong.length + absent.length;
    add("F1", "every built artefact is byte-identical to this commit's build", bad === 0,
      bad
        ? `${bad} of ${builtRels.length} built artefact(s) are NOT what this commit built — ` +
          `each is bytes a visitor would be served that this commit did not produce:\n` +
          fmt([
            ...wrong.map((w) =>
              `/${w.rel}  built ${w.want.bytes} bytes (${w.want.sha256.slice(0, 12)}…), ` +
              `${target.what} has ${w.gotBytes} bytes (${w.gotSha.slice(0, 12)}…)`),
            ...absent.map((r) => `/${r}  built, and ABSENT from ${target.what}`),
          ], (s) => s)
        : `all ${builtRels.length} built artefact(s) match` +
          (bundle
            ? `, including /${bundle} at ${A[bundle].bytes} bytes`
            : ` (this build shipped no hydration bundle — F0 owns that)`));

    // ── F2 — nothing was published that this deploy cannot account for ─────
    //
    // The other direction, and the one F1 cannot cover: F1 walks the MANIFEST,
    // so a file added to the publish tree after the manifest was recorded is
    // invisible to it. An unaccounted file in the upload is a file no step in
    // this workflow produced, which is the shape a leftover from a previous
    // run takes on a runner whose workspace was not clean.
    const listed = target.list() ?? [];
    const unaccounted = listed.filter((r) => !A[r]);
    add("F2", "the publish tree contains nothing this deploy cannot account for",
      unaccounted.length === 0,
      unaccounted.length
        ? `${unaccounted.length} file(s) in ${target.what} are in neither the build output nor ` +
          `the vendored engine — this deploy would upload bytes no step in it produced:\n` +
          fmt(unaccounted, (r) => `/${r}`)
        : `all ${listed.length} published file(s) are accounted for by the build or the fetch`);

    // ── F3 — every vendored artefact is what THIS RUN fetched ──────────────
    const vendored = inClass("vendored");
    const fetched = manifest.engineFetch?.files ?? null;
    if (!fetched) {
      // NOT REQUIRED rather than PASS. `fetch-engine.sh` writes no manifest
      // when it has no sha256 tool, and a green verdict over hashes nobody
      // computed is precisely the reassurance this file was written to stop
      // handing out.
      add("F3", "every vendored engine artefact is what this run fetched", null,
        `no fetch manifest — fetch-engine.sh recorded no hashes, so there is nothing to hold ` +
        `the ${vendored.length} vendored artefact(s) to. Pass a manifest path as its third ` +
        `argument to enforce.`);
    } else {
      const drifted = [];
      for (const rel of vendored) {
        const key = rel.slice(ENGINE_PREFIX.length);
        const f = fetched[key];
        if (!f) { drifted.push(`/${rel}  published, and NOT among the files this run fetched`); continue; }
        const buf = await target.read(rel);
        if (buf === null) { drifted.push(`/${rel}  fetched, and ABSENT from ${target.what}`); continue; }
        const got = sha256(buf);
        if (got !== f.sha256) {
          drifted.push(
            `/${rel}  fetched ${f.bytes} bytes (${f.sha256.slice(0, 12)}…), ` +
            `${target.what} has ${buf.length} bytes (${got.slice(0, 12)}…)`);
        }
      }
      const fetchedCount = Object.keys(fetched).length;
      const countOk = fetchedCount === vendored.length;
      add("F3", "every vendored engine artefact is what this run fetched",
        drifted.length === 0 && countOk,
        drifted.length || !countOk
          ? (drifted.length
              ? `${drifted.length} vendored artefact(s) are not the bytes this run fetched from ` +
                `${manifest.engineFetch.origin} at ${manifest.engineFetch.fetchedAt}:\n` +
                fmt(drifted, (s) => s) + "\n"
              : "") +
            (countOk ? "" :
              `        the fetch recorded ${fetchedCount} file(s) and ${vendored.length} are ` +
              `published — the engine is published in a shape the fetch did not produce`)
          : `all ${vendored.length} vendored artefact(s) are the bytes this run fetched from ` +
            `${manifest.engineFetch.origin} at ${manifest.engineFetch.fetchedAt} ` +
            `(run ${manifest.engineFetch.runId}); no opinion is expressed about WHICH engine that is`);
    }

    // ── F4 — every frozen container matches its source capture ────
    const frozen = inClass("frozen");
    const frozenSource = manifest.frozenSource ?? {};
    const known = new Set(Object.keys(frozenSource));
    if (frozen.length === 0) {
      // NOT REQUIRED, not PASS. A tree that publishes no container has nothing
      // for an immutability rule to be true OF, and calling that a pass would
      // put a green tick next to the class in exactly the deploy that lost it.
      // The vacuity direction is `check-assets.mjs`'s A3 under
      // `--require-traces`, which is the check that fails when a publish
      // claiming to carry traces names none — the two are complementary and
      // neither covers the other's half.
      add("F4", "every published trace container matches its source capture", null,
        `no /t/**/*.ct container is published, so there is no frozen capture to hold to its ` +
        `source bytes. check-assets.mjs's A3 --require-traces is what fails when a publish ` +
        `that should carry containers carries none; this check has no opinion about an empty set.`);
    } else if (known.size === 0) {
      add("F4", "every published trace container matches its source capture", false,
        `${frozen.length} container(s) are published and the repository's fixture roots ` +
        `(${FIXTURE_ROOTS.join(", ")}) yielded no prepared or declared-produced .ct file to hold them to. ` +
        `Either the fixtures moved — in which case this list is stale — or the record step ` +
        `omitted --produced for the build output or read the wrong repository root.`);
    } else {
      // ── THE COMPARISON IS AGAINST THE CONTAINER, NOT THE OBJECT ─────────
      //
      // This used to be `known.has(A[r].sha256)` — the sha256 of the published
      // FILE against the sha256s of the committed captures. That was the same
      // number until the exporter began storing containers pre-compressed
      // (CCP-6), and then it was two different figures compared as one. Run
      // 38640661710, the first dry run to reach this check over a brotli tree:
      //
      //   F4  FAIL  25 of 25 published container(s) match NO committed capture
      //
      // Twenty-five true statements about the wrong quantity. Nothing had
      // changed about any recording; the objects were brotli and the captures
      // were not. CTFS §1e names exactly this: "Three figures — at rest, on the
      // wire, and as the loader sees it — are what a publisher needs, and
      // conflating any two of them is how a size argument goes wrong." It goes
      // wrong for an immutability argument in the same way.
      //
      // So the object is brought back to the container before it is compared,
      // and the manifest beside it says how. Both halves are checked: the
      // object at rest IS what the manifest declares, and the container it
      // decodes to is a source capture. A manifest that described some other
      // object would fail the first; a container that changed fails the second.
      //
      // WHICH FIGURE ARRIVED IS DISCOVERED, NOT ASSUMED, because it depends on
      // the target. `dirTarget` reads the file, so the bytes are the object at
      // rest. `originTarget` uses `fetch`, which decodes `Content-Encoding`
      // transparently, so the bytes are already the container. Hard-coding
      // either would make this check pass vacuously against the other.
      const changed = [];
      const undecodable = [];
      for (const rel of frozen) {
        const buf = await target.read(rel);
        if (buf === null) { undecodable.push(`/${rel}  published, and ABSENT from ${target.what}`); continue; }

        const side = join(dirname(rel), "manifest.json").split(sep).join("/");
        const sideBuf = await target.read(side);
        let enc = "", declRaw = "", declStored = "";
        if (sideBuf !== null) {
          try {
            const c = JSON.parse(sideBuf.toString("utf8")).container ?? {};
            enc = c.encoding ?? "";
            declRaw = c.hash ?? "";
            declStored = c.storedHash ?? "";
          } catch (e) {
            undecodable.push(`/${rel}  /${side} is not readable JSON: ${e.message}`);
            continue;
          }
        }
        // NO MANIFEST IS NOT A FAILURE, and making it one would have been this
        // fix overreaching. Before CCP-6 there was no manifest in this check at
        // all and the comparison was sound, because the file WAS the container.
        // That is still true of any tree published under identity. So an
        // unmanifested container is compared directly, exactly as before — and
        // if it then fails, the message says both things, because "it is not a
        // committed capture" and "there is nothing here that would say it is an
        // encoded one" are different facts and the second changes what to look
        // at next.
        if (sideBuf === null) {
          const got0 = createHash("sha256").update(buf).digest("hex");
          if (!known.has(got0)) {
            changed.push(`/${rel}  ${buf.length} bytes (${got0.slice(0, 12)}…) is no source ` +
                         `capture, and there is no manifest at /${side} to say whether it is an ` +
                         `encoded one`);
          }
          continue;
        }

        // `contentHashSha1` is the manifest's own hash function
        // (`contract/ids.nim`): "sha1:" and the lowercase hex digest.
        const h = (b) => "sha1:" + createHash("sha1").update(b).digest("hex");
        let raw = null;
        if (declRaw && h(buf) === declRaw) {
          raw = buf;                       // already the container (origin, or identity)
        } else if (enc === "br" && declStored && h(buf) === declStored) {
          try { raw = brotliDecompressSync(buf); } catch (e) {
            undecodable.push(`/${rel}  declared ${enc} and did not decompress: ${e.message}`);
            continue;
          }
          if (h(raw) !== declRaw) {
            undecodable.push(
              `/${rel}  decoded from ${enc} to ${raw.length} bytes (${h(raw)}), and its ` +
              `manifest declares the container ${declRaw}`);
            continue;
          }
        } else {
          undecodable.push(
            `/${rel}  ${buf.length} bytes (${h(buf)}) is neither the container its manifest ` +
            `declares (${declRaw || "—"}) nor the object at rest it declares ` +
            `(${declStored || "—"}, encoding ${enc || "identity"})`);
          continue;
        }

        const got = createHash("sha256").update(raw).digest("hex");
        if (!known.has(got)) {
          changed.push(`/${rel}  container ${raw.length} bytes (${got.slice(0, 12)}…)` +
                       (enc ? `, stored ${enc} as ${buf.length} bytes` : ""));
        }
      }
      const bad = [...undecodable, ...changed];
      add("F4", "every published trace container matches its source capture",
        bad.length === 0,
        bad.length
          ? `${bad.length} of ${frozen.length} published container(s) are not a prepared ` +
            `or declared-produced capture. A frozen container that changed is a different ` +
            `recording under the same ` +
            `URL, and every visitor replays the new one without being told:\n` +
            fmt(bad, (s2) => s2)
          : `all ${frozen.length} published container(s) decode to one of the ${known.size} ` +
            `capture(s) prepared under ${FIXTURE_ROOTS.join(", ")} or declared with ` +
            `--produced (${Object.values(frozenSource).filter((s) => s.startsWith("produced:")).length} ` +
            `of them produced), and each object at rest is the one its manifest declares`);
    }

    // ── F5 — the engine size the page TELLS a visitor is true ──────────────
    //
    // THE JUDGEMENT THIS CHECK ENCODES. The deploy's engine step declined to
    // assert `ReplayEngineWasmBytes` against the vendored bytes, and its reason
    // was right: the engine comes from another repository, so a byte-exact
    // assertion would make an unrelated CodeTracer release break this
    // repository's deploy.
    //
    // But "report and continue" is the other extreme, and it left a number the
    // page SHOWS A VISITOR unverified for as long as it has existed. So the
    // assertion is made at the granularity the page actually renders:
    // `approxMegabytes` shows whole decimal megabytes, so an engine bump of a
    // few hundred KB passes exactly as the comment intended, and a divergence
    // large enough to make the page tell a visitor the wrong number fails.
    // The claim asserted is the one the product makes, not the one the
    // constant happens to hold.
    const wasmRel = `${ENGINE_PREFIX}pkg/db_backend_bg.wasm`;
    const declared = manifest.declaredEngineBytes;
    const actual = A[wasmRel]?.bytes ?? null;
    if (declared === null || actual === null) {
      add("F5", "the engine size the page shows a visitor is true of the engine it ships", null,
        `not checked — ${declared === null ? "ReplayEngineWasmBytes was not readable" : ""}` +
        `${declared === null && actual === null ? " and " : ""}` +
        `${actual === null ? "no engine wasm is published" : ""}`);
    } else {
      const shown = approxMegabytes(declared);
      const truth = approxMegabytes(actual);
      add("F5", "the engine size the page shows a visitor is true of the engine it ships",
        shown === truth,
        shown === truth
          ? `the page renders "${shown}" (ReplayEngineWasmBytes = ${declared}); the engine it ` +
            `ships is ${actual} bytes, which also renders "${truth}". The ${Math.abs(actual - declared)}-byte ` +
            `drift between them is invisible to a visitor, which is the tolerance this check is set to.`
          : `the page renders "${shown}" from ReplayEngineWasmBytes = ${declared}, and the engine ` +
            `it actually ships is ${actual} bytes — "${truth}". The page is telling every visitor a ` +
            `number that is not true of the file it is about to make them download. Re-measure the ` +
            `constant in client/src/debugger/replay_engine.nim.`);
    }

    add("F6", "the origin serves the bytes this run published", null,
      `not required against a directory — pass --origin <url> after the upload to check the ` +
      `deployment a visitor is served`);
  } else {
    // ── Origin mode ────────────────────────────────────────────────────────
    for (const id of ["F1", "F2", "F3", "F4", "F5"]) {
      add(id, `(directory-only check)`, null,
        `not required against an origin — these read the whole staged tree, which only exists ` +
        `on the runner. They ran before the upload.`);
    }

    // ── F6 — the origin serves exactly what this run published ─────────────
    //
    // THE CHECK NO GATE IN THIS REPOSITORY HAS EVER PERFORMED. Everything else
    // in this workflow inspects the bytes the deploy INTENDS to upload.
    // `wrangler pages deploy` uploads by content hash and skips what it
    // believes the project already holds, so a successful upload is a claim
    // about the upload and not about the origin. This fetches what a visitor
    // gets and compares it to what this run recorded.
    const critical = manifest.critical ?? [];
    const results = [];
    for (const rel of critical) {
      const want = A[rel];
      if (!want) { results.push({ rel, why: "in the critical set and not in the manifest" }); continue; }
      let buf;
      try { buf = await target.read(rel); }
      catch (e) { results.push({ rel, why: `fetch threw: ${e.message}` }); continue; }
      if (buf === null) { results.push({ rel, why: `the origin does not serve it (non-2xx)` }); continue; }
      const got = sha256(buf);
      if (got !== want.sha256) {
        results.push({
          rel,
          why: `published ${want.bytes} bytes (${want.sha256.slice(0, 12)}…), ` +
               `the origin serves ${buf.length} bytes (${got.slice(0, 12)}…)`,
        });
      }
    }
    add("F6", "the origin serves the bytes this run published", results.length === 0,
      results.length
        ? `${results.length} of ${critical.length} critical artefact(s) are NOT what this run ` +
          `published. The deploy reported success and the origin is serving something else:\n` +
          fmt(results, (r) => `/${r.rel}  ${r.why}`)
        : `all ${critical.length} critical artefact(s) at ${target.what} are byte-identical to ` +
          `what this run published`);

    // ── F6b — the critical set is not vacuous ──────────────────────────────
    //
    // F6 over an empty critical set is "all 0 of 0 match", green, and worth
    // nothing. The set is built by rule in `record`, so a tree that stopped
    // producing the bundle or the engine would quietly shrink it — and that is
    // exactly the deploy this check must not bless.
    const MUST = ["index.html", bundle ?? BUNDLE_URL_PATTERN.slice(1),
                  `${ENGINE_PREFIX}pkg/db_backend_bg.wasm`];
    const absent = MUST.filter((r) => !critical.includes(r));
    add("F6b", "the critical set names one artefact of every class that must be checked",
      absent.length === 0,
      absent.length
        ? `the critical set (${critical.length} entries) is missing ${absent.length} artefact(s) ` +
          `that must always be in it: ${absent.map((r) => "/" + r).join(", ")}. F6 above passed ` +
          `over a set that does not include them, which is a green verdict about nothing.`
        : `${critical.length} artefact(s), including all ${MUST.length} this check requires ` +
          `(${MUST.map((r) => "/" + r).join(", ")}). The others — the engine's worker and JS ` +
          `glue, the first debug shell, the first frozen container — are added by rule when ` +
          `the tree produced them, and F6b does NOT require them: ` +
          `${critical.map((r) => "/" + r).join(", ")}`);
  }

  return checks;
}

// ── main ───────────────────────────────────────────────────────────────────

export function parseArgs(argv) {
  const mode = argv[0];
  if (mode !== "record" && mode !== "verify") {
    throw new Error(
      `first argument must be "record" or "verify" (got ${mode ?? "nothing"})\n` +
      `usage: check-freshness.mjs record --built <dir> --staged <dir> [--engine-fetch <json>] ` +
      `[--produced <dir>]... --out <json>\n` +
      `       check-freshness.mjs verify --manifest <json> (--dir <dir> | --origin <url>)`);
  }
  const o = { mode, repoRoot: REPO_ROOT };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const take = (name) => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${name} needs a value`);
      return v;
    };
    if (a === "--built") o.built = take(a);
    else if (a === "--staged") o.staged = take(a);
    else if (a === "--engine-fetch") o.engineFetch = take(a);
    else if (a === "--nim-source") o.nimSource = take(a);
    else if (a === "--repo-root") o.repoRoot = resolvePath(take(a));
    else if (a === "--out") o.out = take(a);
    else if (a === "--produced") (o.produced ??= []).push(take(a));
    else if (a === "--manifest") o.manifest = take(a);
    else if (a === "--dir") o.dir = take(a);
    else if (a === "--origin") o.origin = take(a);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (mode === "record") {
    for (const k of ["built", "staged", "out"]) {
      if (!o[k]) throw new Error(`record needs --${k}`);
    }
    o.nimSource ??= join(o.repoRoot, "client", "src", "debugger", "replay_engine.nim");
  } else {
    if (!o.manifest) throw new Error("verify needs --manifest");
    if (!!o.dir === !!o.origin) throw new Error("verify needs exactly one of --dir or --origin");
  }
  return o;
}

async function main(argv) {
  const o = parseArgs(argv);

  if (o.mode === "record") {
    let engineFetch = null;
    if (o.engineFetch) {
      try { engineFetch = JSON.parse(readFileSync(o.engineFetch, "utf8")); }
      catch { engineFetch = null; }
    }
    const m = record({
      built: resolvePath(o.built),
      staged: resolvePath(o.staged),
      engineFetch,
      nimSourcePath: o.nimSource,
      repoRoot: o.repoRoot,
      produced: (o.produced ?? []).map((d) => resolvePath(d)),
    });
    mkdirSync(dirname(resolvePath(o.out)), { recursive: true });
    writeFileSync(o.out, JSON.stringify(m, null, 2) + "\n");
    console.log(`recorded:     ${o.out}`);
    console.log(`  built from  ${m.builtFrom}`);
    console.log(`  staged from ${m.stagedFrom}`);
    console.log(`  ${m.counts.built} built, ${m.counts.vendored} vendored, ${m.counts.frozen} frozen`);
    console.log(`  engine fetch: ${engineFetch ? `${engineFetch.origin} at ${engineFetch.fetchedAt}` : "(none recorded)"}`);
    console.log(`  critical set: ${m.critical.map((r) => "/" + r).join(", ") || "(empty)"}`);
    return 0;
  }

  const manifest = JSON.parse(readFileSync(o.manifest, "utf8"));
  const target = o.dir ? dirTarget(resolvePath(o.dir)) : originTarget(o.origin);
  const checks = await verify({ manifest, target });

  console.log(`manifest:     ${o.manifest}`);
  console.log(`              recorded ${manifest.recordedAt} from commit ${manifest.commit} (run ${manifest.runId})`);
  console.log(`target:       ${target.what}`);
  console.log("");
  for (const c of checks) {
    const verdict = c.ok === null ? "NOT REQUIRED" : c.ok ? "PASS" : "FAIL";
    console.log(`  ${c.id.padEnd(3)} ${verdict}  ${c.title}`);
    console.log(`        ${c.detail}`);
  }
  console.log("");
  const failed = checks.filter((c) => c.ok === false);
  const notRun = checks.filter((c) => c.ok === null);
  const passes = checks.filter((c) => c.ok === true).length;
  const required = checks.filter((c) => c.ok !== null).length;
  if (notRun.length) {
    console.log(`${notRun.length} check(s) NOT REQUIRED and therefore never counted as passes: ` +
                `${notRun.map((c) => c.id).join(", ")}`);
  }
  console.log(failed.length === 0
    ? `check-freshness: PASS — ${passes}/${required} checks`
    : `check-freshness: FAIL — ${failed.length} check(s) failed: ${failed.map((c) => c.id).join(", ")}`);
  return failed.length === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => { console.error(`check-freshness failed: ${e.stack ?? e.message}`); process.exit(2); },
  );
}
