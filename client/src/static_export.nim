## Static site generator for the BlockTracer IsoNim client.
##
## One command produces a servable `dist/` that combines the demo DATA plane and
## the rendered CLIENT:
##
##   1. Wire the demo generator (blocktracer-demo-gen) straight into dist: call
##      `generate` in-process so the `/d`, `/idx`, `/t`, `/registry` object tree
##      and the pre-rendered per-entity entry pages land under dist/. This is the
##      exact tree the real pipeline will emit (the M5b contract) — the client
##      never learns which producer wrote it.
##   2. Render the explorer views (home, chain overview, block list, block
##      detail, transaction detail) from that same tree via the isonim SSR
##      string renderer + the codetracer-design-system token layer, and write
##      them at their clean URLs — OVERWRITING the generator's minimal entry
##      pages with the full client render (the M5/M9 render, not §4.3's minimal
##      per-entity page).
##   3. Copy client/src/assets/** (the vendored brand fonts and CodeTracer's
##      vendored icons) and emit sitemap.xml + robots.txt.
##
## Usage:
##   nim c -r --mm:orc -d:isServer -d:release src/static_export.nim
##   # or via the Justfile:  just export
##
## A build with `-d:hydrationBundle` also takes `--hydration-bundle <file>`, for the
## whole site and for a render pack: the finished bundle to publish, for an exporter
## that runs without its source tree. Every build takes `--replay-engine <dir>`: the
## engine's three files, published under their own hash for the pages rendered here.

import std/[os, strutils, times, algorithm, sets, tables, json, sha1]
import blocktracer/contract/hashshard   # §5's shard codec + its published depth
import blocktracer/contract/identifier_encoding  # each chain's declared encoding — the index keys with it
import blocktracer/contract/chain_profile  # `dsDeclared`: whether a registry row states its ordering
import blocktracer/contract/versionidx  # the per-chain ledger-version index (globalVersion chains)
import blocktracer/demo/generator
import blocktracer/contract/entrypage  # `entryPagesRender`: the root's render declaration
import blocktracer/chain/ingest
import blocktracer/chain/bundle_choice  # `conflictLine`: one bundle conflict per log line
import blocktracer/chain/rederive  # `nodeDebugDigester`: the digest tool a production ingest runs
import blocktracer/contract/container_encoding

const PublishedEncoding* = ceBrotli
  ## HOW EVERY CONTAINER THIS EXPORTER WRITES IS STORED AT REST. One constant
  ## because the tree has two producers — the chain ingest and the demo
  ## generator — and the question "what is the object at rest" must have one
  ## answer per tree. See the block beside the ingest call for why brotli and
  ## why now.
import ssr
import reader
import hash_index
import islands      # each entry page's #bt-data island (Rendering-And-Delivery §4.2)
import debugger/replay_engine
import components/layout   # `SearchBundle`/`SettingsBundle` — the URLs those <script>s name
import sitemap_xml   # the sitemap's XML: escaped <loc>s, routes checked against the alphabet

const
  DefaultSeed = "blocktracer-demo-0"

var OutputDir = "dist"
  ## `dist` for a whole-site export; the pack's `--out` in pack mode.

# ── the deployment descriptor's data origins, at the composition root ───────
#
# BUILD TIME, AND NOWHERE ELSE. Configuration.md §1 puts origins at build time
# ("Nix flake inputs, registry source … changed by a rebuild and redeploy") and
# §6.1 forbids them anywhere later: "No preference, and no URL parameter, may
# change where bytes come from." So they are `strdefine`s — the same mechanism
# `replayEngineBase` and `hydrationBundle` already use for a deployment-varying
# URL — read in this file, which is the composition root, and read nowhere
# inside the reader or the Client SDK.
#
# BOTH DEFAULT TO EMPTY, and empty means "beside the software". A build that
# passes neither is byte-for-byte the build this repository has always made:
# one tree, every chain, no origin decision to review.
#
#   -d:dataOrigin=<dir>
#       Every chain's data comes from <dir> instead of from the tree this build
#       produced. This is "show the production data with different software":
#       CI stages the published production tree into <dir> and the staging site
#       renders it.
#
#   -d:chainOrigins=<chain>=<dir>[,<chain>=<dir>…]
#       Per-chain exceptions, for a chain the default data origin does not
#       carry. The list is short, comma-separated and printed in the build log
#       below, because Configuration.md §2.3 asks that the set of origins a
#       build may reach stay "enumerable and reviewable".
#
# A directory is the only transport here because this build renders on the
# filesystem. Nothing about the seam is filesystem-shaped — `storeFor` returns
# an `ObjectStore`, and a browser-side build would hand it a fetch closure — but
# an exporter that opened a socket would stop being reproducible, so it does not.
const
  DefaultDataOrigin* {.strdefine: "dataOrigin".} = ""
  ChainOriginSpec* {.strdefine: "chainOrigins".} = ""

proc repoRoot(): string =
  ## <repo>/client/src/static_export.nim → <repo>.
  currentSourcePath().parentDir.parentDir.parentDir

proc ensureDir(path: string) =
  if not dirExists(path): createDir(path)

proc writeCleanUrl(path, html: string) =
  ## dist/path/index.html (clean URLs); "/" → dist/index.html.
  let outputPath = if path == "/": OutputDir / "index.html"
                   else: OutputDir / path.strip(chars = {'/'}) / "index.html"
  ensureDir(parentDir(outputPath))
  writeFile(outputPath, html)

proc writePage(w: var IslandWriter, route, body: string) =
  ## One rendered route written as a page (`islands.withIslandFor`). A page that
  ## cannot be written stops the export with a named finding, the route and the
  ## reason, and exit 3: never a page written without its island, or with chain text
  ## that reads as page data.
  var page: string
  try:
    page = w.withIslandFor(route, body)
  except IslandError as e:
    stderr.writeLine e.msg                      # islands.refusalLine
    quit 3
  writeCleanUrl(route, page)

const StagedAssetSubdirs = ["fonts", "ct-icons"]
  ## Every subdirectory of `client/src/assets/` that MUST reach the publish
  ## tree, named so that its absence is a refusal rather than a quietly thinner
  ## site. The copy itself is recursive and takes whatever is there (see
  ## `copyStaticAssets`); this list is the floor, not the enumeration.
  ##
  ##   fonts/     the brand faces `components/styles.fontFaceCss` names.
  ##   ct-icons/  CodeTracer's icons, which the vendored Stylus sheets name and
  ##              `design_system/ct_styl.rewriteUrls` rewrites onto
  ##              `/assets/ct-icons/…`. See that directory's README.

proc copyStaticAssets() =
  ## `client/src/assets/**` → `dist/assets/**`, published at `/assets/`.
  ##
  ## RECURSIVE, AND THAT IS THE FIX RATHER THAN A TIDY-UP. This proc was
  ## `copyFonts` and it copied exactly one hard-coded subdirectory, `fonts`,
  ## one level deep. So the nine CodeTracer icons vendored under
  ## `assets/ct-icons/<group>/` would have been in the source tree, named by the
  ## stylesheet, and ABSENT FROM THE PUBLISH — the same defect one layer down
  ## from the one that sent the browser to `/public/resources/…`, and with the
  ## same symptom. A recursive walk means a new asset subdirectory ships by
  ## existing; `StagedAssetSubdirs` then refuses a build in which one that is
  ## REQUIRED has gone missing, which a glob alone cannot say.
  let src = repoRoot() / "client" / "src" / "assets"
  if not dirExists(src):
    raise newException(IOError,
      "client/src/assets is missing — every page names /assets/fonts/* and the " &
      "debugger stylesheet names /assets/ct-icons/*; publishing without them " &
      "ships a site whose own stylesheet 404s")
  for want in StagedAssetSubdirs:
    if not dirExists(src / want):
      raise newException(IOError,
        "client/src/assets/" & want & " is missing. It is named in " &
        "StagedAssetSubdirs because something in the published CSS references " &
        "it by name; a publish without it is broken for every visitor.")
  let dest = OutputDir / "assets"
  ensureDir(dest)
  var copied = 0
  var skipped = 0
  for rel in walkDirRec(src, relative = true):
    let source = src / rel
    if not fileExists(source): continue
    # A vendor README is provenance for a READER OF THIS REPOSITORY, not an
    # asset. Nothing in any page or stylesheet names it, and publishing it would
    # put the upstream commit and the vendoring rationale on the public site for
    # no visitor's benefit. Skipped by extension rather than by name so a second
    # one does not have to be remembered.
    if rel.splitFile.ext == ".md":
      inc skipped
      continue
    ensureDir(parentDir(dest / rel))
    copyFile(source, dest / rel)
    inc copied
  echo "  + static assets: " & $copied & " file(s) under /assets/ (" &
    StagedAssetSubdirs.join(", ") & " required; " & $skipped &
    " vendor README(s) not published)"

const MtimeFloor = 315_532_800'i64
  ## 1980-01-01T00:00:00Z. Nix writes every file in the store with mtime 1, on
  ## purpose, so an mtime read off a store path is not OLD — it is ABSENT, and
  ## reporting "stale" about it would be a confident wrong answer. Same constant
  ## and same sentence as `tools/capture/lib/build-freshness.mjs`'s
  ## `MTIME_FLOOR_MS`, which asks this question on the CONSUMER side.

proc newestSourceIn(dirs: openArray[string]): tuple[path: string, at: Time] =
  ## The most recently modified compilable input under `dirs`.
  ##
  ## `.nim`/`.nims`/`.cfg` only. The three bundles this file installs are `.js`
  ## written INTO two of these directories, so a walk that counted them would
  ## compare a build against itself and could never report stale. `nimcache*`
  ## is skipped for the same reason.
  result = ("", fromUnix(0))
  for d in dirs:
    if not dirExists(d): continue
    for path in walkDirRec(d):
      let (dir, _, ext) = splitFile(path)
      if ext notin [".nim", ".nims", ".cfg"]: continue
      if "nimcache" in dir: continue
      let at = try: getLastModificationTime(path) except CatchableError: continue
      if at > result.at: result = (path, at)

proc requireFreshBundle(built: string; sourceDirs: openArray[string];
                        what, remedy: string) =
  ## The half `fileExists` could not ask: is this bundle OF THIS SOURCE?
  ##
  ## ## Why the three call sites needed more than an existence test
  ##
  ## Each of them reasons, correctly and at length, about a `<script>` that
  ## 404s — the affordance-that-lies defect with a build error's cause — and
  ## each answers it with `fileExists` and the message "Build it first". That
  ## remedy names EXACTLY the condition the guard cannot detect: once the
  ## bundle has been built once, `fileExists` is true forever. All three are
  ## gitignored outputs written in place by `nim js`, and nothing cleans them.
  ##
  ## So a bundle compiled from an older `hydrate.nim` is copied into the
  ## published site under the current name, and every downstream gate then
  ## passes — `check-assets.mjs` because the reference resolves and the file is
  ## non-empty, `check-freshness.mjs` because the staged byte IS the built byte
  ## (the build step faithfully copied a stale input), the capture corpus
  ## because it photographs whatever the page does. The page does not 404. It
  ## hydrates into last week's behaviour, silently, which is worse: a 404 is
  ## visible in a console and this is not.
  ##
  ## THE ASYMMETRY THIS CLOSES. `tools/capture/lib/build-freshness.mjs`'s
  ## `SITE_ARTEFACTS` lists these three paths by name as the artefacts a rebuild
  ## must have rewritten — the CONSUMERS have asked this question since the
  ## capture sweep. The PRODUCER, which is the last place the bundle can still
  ## be refused before it is published, did not.
  ##
  ## ## The three answers that are not "stale"
  ##
  ## Refuses only when it can say so. A store-epoch mtime means the question
  ## cannot be asked (`nix build` is hermetic and its inputs carry mtime 1), and
  ## an empty source walk means the same; both continue, and say which sentence
  ## they mean, because a gate that cried wolf on the ordinary hermetic build
  ## would be deleted within a day and then absent for the real case.
  let builtAt = getLastModificationTime(built)
  if builtAt.toUnix < MtimeFloor:
    echo "  ~ ", what, ": mtime ", $builtAt, " is the epoch stamp Nix gives store files, ",
         "so freshness cannot be judged here. Copying it."
    return
  let newest = newestSourceIn(sourceDirs)
  if newest.path.len == 0:
    echo "  ~ ", what, ": no .nim/.nims/.cfg found under ", sourceDirs.join(", "),
         " — freshness cannot be judged here. Copying it."
    return
  if newest.at <= builtAt: return
  stderr.writeLine what & " is stale: " & built
  stderr.writeLine "  built   " & $builtAt
  stderr.writeLine "  but     " & newest.path & " changed " & $newest.at
  stderr.writeLine "  Publishing it would ship a page that hydrates into the behaviour of an"
  stderr.writeLine "  older source, under the current name. Nothing downstream can see that:"
  stderr.writeLine "  the reference resolves, the file is not empty, and the staged byte IS the"
  stderr.writeLine "  built byte. A 404 would at least be visible."
  stderr.writeLine "  " & remedy
  quit 2

proc contentName(bytes, ext: string): string =
  ## THE ONE RULE for the name of a content-addressed asset: the first 16 hex digits
  ## of the hash of the bytes that are served. The stylesheet and the hydration
  ## bundle both use it, in the whole-site export and in a render pack.
  ($secureHash(bytes)).toLowerAscii[0 ..< 16] & "." & ext

proc writeContentAddressed(bytes, ext: string): string =
  ## Write `bytes` into the output under their own name; returns the key.
  result = "_a/" & contentName(bytes, ext)
  ensureDir(OutputDir / "_a")
  writeFile(OutputDir / result, bytes)

const HydrationBundleOption = "--hydration-bundle"

proc hydrationBundleBytes(): string =
  ## The bytes of the hydration bundle this output will carry — or fail. `""` means
  ## a build that does not hydrate.
  ##
  ## Two sources. `--hydration-bundle <file>` names a finished file: a packaged
  ## exporter has no source tree beside it, and its wrapper passes the bundle the
  ## whole-site build publishes. Without the option it is the working tree's
  ## `client/hydrate/hydrate.js`, which must also be as new as its sources.
  ##
  ## `HydrationBundle` is a build-time switch (`replay_engine.nim`) and its
  ## default is empty, which is a build that ships no script and produces the
  ## page this route has always produced. That case does nothing here, and it
  ## must not warn: it is the ordinary shape of a build without the CodeTracer
  ## Embed SDK on its Nim path.
  ##
  ## When it is NOT empty, the page carries a `<script src=…>`, and a `<script>`
  ## pointing at a 404 is the one outcome this must never produce quietly. It is
  ## not merely a dead script tag — it is the page CLAIMING to hydrate while its
  ## controls sit inert forever, saying they are waiting for an engine nothing
  ## will ever ask for. That is the affordance-that-lies defect with a build
  ## error's cause, so it is made a build error: `quit 2`, at the point where a
  ## missing file is still cheap to notice.
  if HydrationBundle.len == 0:
    if HydrationBundleOption in commandLineParams():
      quit(HydrationBundleOption & " was given, and this exporter was compiled without " &
           "-d:hydrationBundle: its pages would carry no script", 2)
    return ""
  proc refuseEmpty(path: string) =
    stderr.writeLine "hydration bundle is empty: " & path
    stderr.writeLine "  An empty script hydrates nothing, and the page would claim that it does."
    quit 2
  let args = commandLineParams()
  let oi = args.find(HydrationBundleOption)
  if oi >= 0:
    if oi + 1 >= args.len: quit(HydrationBundleOption & " needs a file", 2)
    let given = args[oi + 1]
    if not fileExists(given):
      stderr.writeLine "hydration bundle not found: " & given
      stderr.writeLine "  " & HydrationBundleOption & " must name the built bundle."
      quit 2
    result = readFile(given)
    if result.len == 0: refuseEmpty(given)
    return
  let built = repoRoot() / "client" / "hydrate" / "hydrate.js"
  if not fileExists(built):
    stderr.writeLine "hydration bundle not built: " & built
    stderr.writeLine "  This build declares -d:hydrationBundle=" & HydrationBundle &
                     ", so every debug page carries a <script> for it."
    stderr.writeLine "  Build it first (cd client && just hydrate), name a built one with " &
                     HydrationBundleOption & " <file>, or drop the define."
    quit 2
  requireFreshBundle(built,
                     [repoRoot() / "client" / "hydrate",
                      repoRoot() / "client" / "src",
                      repoRoot() / "src"],
                     "hydration bundle",
                     "Build it first (cd client && just hydrate) or drop the define.")
  result = readFile(built)
  if result.len == 0: refuseEmpty(built)

proc installHydrationBundle(bytes: string): string =
  ## Write the bundle under its own hash and tell the pages that name, BEFORE the
  ## first page is rendered. Returns the key written, `""` in a build without one.
  ##
  ## The fixed `/assets/hydrate.js` is not written: a page published earlier names
  ## it, and replacing it would give that page a script it was not rendered with.
  if bytes.len == 0: return ""
  result = writeContentAddressed(bytes, "js")
  useHydrationBundle("/" & result)
  echo "  + hydration bundle: /" & result & " (" & $(bytes.len div 1024) & " KB)"

const ReplayEngineOption = "--replay-engine"
const EngineFiles = ["worker.js", "pkg/db_backend.js", "pkg/db_backend_bg.wasm"]
  ## What `client/hydrate/engine-pin.txt` pins. The worker imports the other two
  ## relative to itself, so they are published as one directory.

proc installReplayEngine(): seq[string] =
  ## `--replay-engine <dir>`: write the engine under a name taken from the hash of
  ## its three files, and tell the pages that name, BEFORE the first page is
  ## rendered. Returns the keys written; none without the option, and the pages
  ## then name `ReplayEngineBase`, where a deployment puts an engine itself.
  ##
  ## That address holds one engine at a time, for every page ever published. Here a
  ## new engine gets a new address, and an earlier page keeps the one it was
  ## rendered with.
  let args = commandLineParams()
  let oi = args.find(ReplayEngineOption)
  if oi < 0: return @[]
  if oi + 1 >= args.len: quit(ReplayEngineOption & " needs a directory", 2)
  let given = args[oi + 1]
  var bytes: seq[string]
  var named = ""
  for f in EngineFiles:
    if not fileExists(given / f):
      quit("replay engine is incomplete: " & given / f & " is not there", 2)
    bytes.add readFile(given / f)
    if bytes[^1].len == 0: quit("replay engine is incomplete: " & given / f & " is empty", 2)
    named.add f & " " & ($secureHash(bytes[^1])).toLowerAscii & "\n"
  let dir = "_a/" & ($secureHash(named)).toLowerAscii[0 ..< 16]
  for i, f in EngineFiles:
    let key = dir & "/" & f
    ensureDir(parentDir(OutputDir / key))
    writeFile(OutputDir / key, bytes[i])
    result.add key
  useReplayEngine("/" & dir & "/")
  echo "  + replay engine: /" & dir & "/"

proc buildVersionIndexes(root: DataRoot, routes: seq[string]) =
  ## The ledger-version index (`contract/versionidx.nim`), one per chain whose registry
  ## row declares `ordering.kind: globalVersion`: an exact map from each published
  ## transaction's version to the hash its page is named by.
  ##
  ## From the same route enumeration as §5's index, for §5's reason: what got a page is
  ## what the index claims, so a version the index answers is a page that exists.
  ##
  ## SCOPED BY THE REGISTRY'S DECLARATION, NOT BY A CHAIN NAME. A chain ordered by block
  ## height or checkpoint publishes nothing here, so a number typed for it keeps meaning
  ## what it meant. And a row on a version-ordered chain that carries no version is
  ## REFUSED and counted, like a route §5's index cannot key: an index that silently
  ## omitted it would answer "no transaction at this version" about one that is published.
  var hashesOf = initOrderedTable[string, seq[string]]()
  var seen = initHashSet[string]()
  for route in routes:
    # `/{chain}/tx/{hash}` and nothing longer, as §5's builder reads it.
    let parts = route.strip(chars = {'/'}).split('/')
    if parts.len != 3 or parts[1] != "tx": continue
    if not seen.containsOrIncl(parts[0] & "/" & parts[2]):
      hashesOf.mgetOrPut(parts[0], @[]).add parts[2]

  for chain, hashes in hashesOf:
    let info = chainInfo(root, chain)
    let ordering = info.chainProfile.ordering
    if ordering.state != dsDeclared or $ordering.kind != GlobalVersionOrdering: continue

    var entries: seq[VersionEntry]
    var refused: seq[string]
    var hashAt = initTable[string, string]()
    for h in hashes:
      let v = txVersion(root, info, h)
      if v.len == 0 or canonicalVersion(v) != v:
        refused.add "/" & chain & "/tx/" & h & "/: the published row states no canonical " &
          "`id.version`, on a chain whose registry declares " & GlobalVersionOrdering
        continue
      # One version, one transaction. Two rows claiming one version is a producer
      # defect, and indexing either would answer the query with a guess.
      if v in hashAt:
        refused.add "/" & chain & "/tx/" & h & "/: version " & v & " is also claimed by " &
          hashAt[v]
        continue
      hashAt[v] = h
      entries.add VersionEntry(version: v, identifier: h)

    if refused.len > 0:
      stderr.writeLine "  ! version index (" & chain & "): " & $refused.len &
        " transaction(s) could not be keyed and are NOT in the index:"
      for r in refused: stderr.writeLine "      " & r
    if entries.len == 0:
      echo "  ! version index (" & chain & "): no transaction carries a version; not published"
      continue

    var byBucket = initTable[string, seq[VersionEntry]]()
    for e in entries:
      byBucket.mgetOrPut(versionBucket(e.version, VersionBucketDigits), @[]).add e
    var buckets: seq[string]
    for b in byBucket.keys: buckets.add b
    buckets.sort(cmpVersion)
    var largest = 0
    for b in buckets:
      let bytes = encodeVersionShard(byBucket[b], VersionBucketDigits)
      if bytes.len > largest: largest = bytes.len
      let rel = versionShardPath(chain, VersionIndexVersion, b)
      ensureDir(parentDir(OutputDir / rel))
      writeFile(OutputDir / rel, bytes)
    var shards = newJArray()
    for b in buckets: shards.add %b
    # The descriptor a client reads before it computes a path: the bucket width is
    # PUBLISHED rather than compiled into the client, as §5's shard depth is.
    writeFile(OutputDir / versionMetaPath(chain), pretty(%*{
      "indexVersion": VersionIndexVersion, "format": VersionIndexFormat,
      "ordering": GlobalVersionOrdering, "bucketDigits": VersionBucketDigits,
      "shardCount": buckets.len, "entryCount": entries.len,
      "largestShardBytes": largest, "shards": shards}))
    echo "  + version index (" & chain & "): " & $entries.len & " versions over " &
      $buckets.len & " bucket(s) of 10^" & $VersionBucketDigits & " (largest " &
      $largest & " B)"

proc installSearchBundle() =
  ## Put the built search bundle where `/search` says it is — or fail.
  ##
  ## Exactly the shape of `installHydrationBundle` above, and for a reason that
  ## is sharper here rather than weaker. `/search` is the route whose entire
  ## defect was an affordance that rendered and could not act: the form
  ## submitted, the page loaded, every layer reported success and nothing
  ## resolved. A `<script>` pointing at a 404 would restore precisely that
  ## state, with the page now also claiming — in its own copy — that resolution
  ## runs in the browser. So a missing bundle is `quit 2` at build time, not a
  ## silent 404 at visit time.
  if SearchBundle.len == 0: return
  let built = repoRoot() / "client" / "searchboot" / "search.js"
  if not fileExists(built):
    stderr.writeLine "search bundle not built: " & built
    stderr.writeLine "  This build declares -d:searchBundle=" & SearchBundle &
                     ", so /search carries a <script> for it."
    stderr.writeLine "  Build it first (cd client && just search-bundle) or drop the define."
    quit 2
  requireFreshBundle(built,
                     [repoRoot() / "client" / "searchboot",
                      repoRoot() / "client" / "src",
                      repoRoot() / "src"],
                     "search bundle",
                     "Build it first (cd client && just search-bundle) or drop the define.")
  let dest = OutputDir / SearchBundle.strip(chars = {'/'})
  ensureDir(parentDir(dest))
  copyFile(built, dest)
  echo "  + search bundle: " & SearchBundle & " (" &
    $(getFileSize(built) div 1024) & " KB)"

proc installSettingsBundle() =
  ## Put the built settings bundle where `/settings` says it is — or fail.
  ##
  ## The same `quit 2` as the two above, and the reason it is not merely
  ## consistency: a page at this address was DELETED for having controls-worth
  ## of prose and no controls. The page that replaced it serves a preset
  ## chooser `hidden`, to be unhidden by this bundle. A build that shipped the
  ## page without the bundle would serve a settings page whose only control is
  ## invisible — which is the deleted page again, arriving by a build accident
  ## rather than by a decision, and looking from the outside exactly like the
  ## thing that was just fixed.
  if SettingsBundle.len == 0: return
  let built = repoRoot() / "client" / "settingsboot" / "settings.js"
  if not fileExists(built):
    stderr.writeLine "settings bundle not built: " & built
    stderr.writeLine "  This build declares -d:settingsBundle=" & SettingsBundle &
                     ", so /settings carries a <script> for it."
    stderr.writeLine "  Build it first (cd client && just settings-bundle) or drop the define."
    quit 2
  requireFreshBundle(built,
                     [repoRoot() / "client" / "settingsboot",
                      repoRoot() / "client" / "src",
                      repoRoot() / "src"],
                     "settings bundle",
                     "Build it first (cd client && just settings-bundle) or drop the define.")
  let dest = OutputDir / SettingsBundle.strip(chars = {'/'})
  ensureDir(parentDir(dest))
  copyFile(built, dest)
  echo "  + settings bundle: " & SettingsBundle & " (" &
    $(getFileSize(built) div 1024) & " KB)"

proc writeSitemapFiles(files: OrderedTable[string, seq[string]], only: HashSet[string]) =
  ## S1 (Rendering-And-Delivery §4.4): `sitemap.xml` is an INDEX of per-chain,
  ## per-epoch files, never one file — the single file had grown to 288,187 URLs,
  ## nearly six times the protocol's 50,000. A sealed epoch's file never changes, so
  ## a pack writes only the files it touched (`only`; empty = all) plus the index.
  ##
  ## The XML is written by `sitemap_xml`: every `<loc>` is XML-escaped, and a
  ## route or file name outside the route alphabet raises, failing the export.
  var names: seq[string]
  for file, routes in files:
    doAssert routes.len <= 50_000, file & " holds " & $routes.len & " URLs"
    names.add file
    if only.len == 0 or file in only:
      ensureDir(parentDir(OutputDir / file))
      writeFile(OutputDir / file, urlsetXml(SiteDomain, routes))
  writeFile(OutputDir / "sitemap.xml", sitemapIndexXml(SiteDomain, names))

proc generateSitemap(r: DataRoot) =
  writeSitemapFiles(sitemapFiles(r), initHashSet[string]())

proc generateRobots() =
  writeFile(OutputDir / "robots.txt",
    "User-agent: *\nAllow: /\nSitemap: " & SiteDomain & "/sitemap.xml\n")

proc requireOriginDir(dir, what: string) =
  ## An origin that is not there is a FAILED BUILD, not a chain that silently
  ## renders empty. Same standing as the trace fixture and the tour manifest
  ## above: this build was told where a chain's bytes come from, and a
  ## mistyped path must not resolve to "no such chain" three steps later.
  if dir.len == 0 or not dirExists(dir):
    stderr.writeLine "data origin not found: " & dir & "  (" & what & ")"
    quit 2

proc resolveDataOrigins(r: DataRoot): DataRoot =
  ## Apply this build's declared origins, and SAY what was applied.
  ##
  ## The echo is not decoration. A site that renders one chain out of a
  ## different store looks identical to one that does not, so the build log is
  ## where "which origins did this deployment reach" is answerable after the
  ## fact — the enumerable-and-reviewable property Configuration.md §2.3 asks
  ## for, in the one artifact CI keeps.
  result = r
  if DefaultDataOrigin.len > 0:
    requireOriginDir(DefaultDataOrigin, "-d:dataOrigin")
    result = result.withDataOrigin(localTree(DefaultDataOrigin))
    echo "  + default data origin: " & DefaultDataOrigin &
      " (this build renders another deployment's tree)"
  else:
    echo "  + default data origin: " & OutputDir & " (this build's own tree)"
  var declared = 0
  for entry in ChainOriginSpec.split(','):
    let spec = entry.strip()
    if spec.len == 0: continue
    let eq = spec.find('=')
    if eq <= 0 or eq == spec.high:
      stderr.writeLine "-d:chainOrigins entry is not '<chain>=<dir>': " & spec
      quit 2
    let chain = spec[0 ..< eq].strip()
    let dir = spec[eq + 1 .. ^1].strip()
    requireOriginDir(dir, "-d:chainOrigins entry '" & chain & "'")
    result = result.withChainOrigin(chain, localTree(dir))
    echo "  + per-chain data origin: /" & chain & " <- " & dir
    inc declared
  if declared == 0:
    echo "  + per-chain data origins: none declared (every chain uses the default)"

proc exportSite() =
  let startTime = epochTime()

  # Fresh output tree.
  if dirExists(OutputDir): removeDir(OutputDir)
  ensureDir(OutputDir)

  # Asked first, so a hydrating build without its bundle stops before the ingest.
  let hydrationBytes = hydrationBundleBytes()

  # Step 1: ingest every captured live-chain snapshot. Two producers, one tree, one
  # contract — everything below (route enumeration, reader, the five §7.0 views, the
  # validator) is shared, because a second chain is data rather than a second explorer.
  #
  # THE REAL CHAINS GO FIRST, AND THE ORDER IS THE POINT. They used to go second, behind
  # the demo, which was harmless while the demo owned a slug of its own. It is not
  # harmless now that the Aztec mainnet IS `/aztec`: whoever writes second is the one
  # able to overwrite, so the producer that must never overwrite a real chain is the one
  # that has to run last and check. The real chains are the site's subject; the fixture
  # is a guest.
  #
  # ITS ABSENCE IS A VALID BUILD, and deliberately so: a checkout without a
  # capture serves exactly the synthetic demo it always did. What must never
  # happen is the opposite — a snapshot present and silently half-ingested — so
  # `ingestSnapshot` raises rather than skipping a transaction it cannot publish.
  # EVERY capture in the tree, in a stable order. A second real chain is a
  # directory, not a code change — which is the whole claim the two-producer
  # split makes, and this loop is where it is either true or it is not.
  let chainFixtures = repoRoot() / "client" / "fixtures" / "chain"
  var snapshotDirs: seq[string]
  if dirExists(chainFixtures):
    for kind, path in walkDir(chainFixtures):
      if kind == pcDir and fileExists(path / "snapshot.json"):
        snapshotDirs.add path
  sort(snapshotDirs)
  if snapshotDirs.len == 0:
    echo "  + live-chain snapshots: none in this checkout (synthetic demo only)"
  for snapshotDir in snapshotDirs:
    # `isCurated`, and the choice is here rather than defaulted in the ingest —
    # see `IngestScope`. The deployed site's promise about a real chain is that
    # every transaction on it opens a container that steps, and the shape of the
    # data made the uncurated tree unable to keep it: the mainnet capture is 994
    # blocks and 27 transactions with no trace on any of them, because Aztec
    # prunes a body at the finalized tip and the arrivals are further apart than
    # the replay window is wide. Publishing all of it put ~30 pages of honest
    # paragraph where the product should be. The transactions that are left out
    # are still IN the snapshot, still counted in the banner, and still published
    # in full by an `isFull` ingest — which is the scope their pages are graded
    # in (`test_chain_provenance`).
    # `isCuratedIfWhole` AND NOT `isCurated`, AND THE CHANGE IS ABOUT CAPTURES
    # THIS LOOP HAS NOT MET YET.
    #
    # The promise `isCurated` makes — every transaction on this chain opens a
    # container that steps — is a property of a CAPTURE, and this line is the one
    # place in the build that has to decide it for all of them. Stated outright
    # it was not a decision at all: a capture for which the promise cannot hold
    # failed the whole site build rather than publishing a smaller chain, and
    # took the three chains that were fine down with it. Measured on the Ethereum
    # mainnet capture (one block, 208 transactions, one replayed): the build
    # aborted inside `ingestSnapshot` and wrote no `dist/`.
    #
    # A single-transaction-per-block chain keeps that promise by accident of its
    # block shape. An EVM block settles two hundred transactions and a
    # `replay-preceding` capture reaches the index it was aimed at and stops, so
    # no window over it can be whole, however good the one recording is.
    #
    # So the scope is now a question the ingest answers from the capture, and
    # the answer is reported below rather than assumed. Nothing moves for the
    # three Aztec captures: each has a whole window, each still publishes the
    # curated tree, and `scopeFellBack` says so in the log.
    # ── THE CONTAINER IS STORED PRE-COMPRESSED WITH BROTLI (CCP-6) ────────
    #
    # `ctfs-container.md` §1f has a compact container store its members RAW —
    # every zstd frame replaced by its content — and §1e says why that is not a
    # size regression: "a compact archive is a representation intended to be
    # STORED AND SERVED pre-compressed". Serving it raw is the one way to make
    # the compact profile cost bytes instead of saving them.
    #
    # BROTLI AND NOT ZSTD, and the reason is coverage rather than ratio. A
    # stored encoding is NOT negotiated: the object carries one
    # `Content-Encoding` and every client gets it. Measured against caniuse on
    # 2026-10-14, brotli is 97.24% globally — Chrome 50+, Edge 15+, Firefox 44+,
    # Safari 11+, iOS Safari 11+ — while zstd is 85.6%, with Safari desktop
    # unsupported through 18.7 and iOS Safari complete only from 26.3. The
    # closed `ContainerEncoding` set has exactly `identity` and `br` for this
    # reason, so there is no third choice to make here.
    #
    # WHAT IT IS WORTH, measured over this repository's ten `fixtures/trace`
    # containers in both profiles: compact is 20% LARGER at rest (929,792 ->
    # 1,118,778 B) and smaller on the wire in every codec with a window wide
    # enough to see across members — gzip -7.2%, zstd -13.6%, brotli -15.7%.
    #
    # THE RULE THIS SATISFIES, which held it back until now: `chain/ingest.nim`
    # says "reader support ships everywhere before any writer emits it…
    # flipping this before that lands would hand compressed bytes to every
    # existing consumer with nothing telling them so". Two things now tell
    # them. `publisher.encodingOf` reads `container.encoding` out of each
    # manifest and sets it as the object's `Content-Encoding`, so a browser
    # decodes transparently; and for a FILE READ, where there is no header and
    # brotli has no magic number, the manifest's `encoding`/`storedBytes`/
    # `storedHash` are what say so — which is exactly why those three fields
    # exist.
    # THE DEBUG DIGEST TOOL, AS A PRODUCTION INGEST RUNS IT (SEC-962). The ingest shows a
    # bundle the capture offers only when its debug digest, recomputed by the shared rule
    # from the debug information the bundle carries, equals every recorded digest
    # (`tools/chain/debug-digest.mjs`, which `ingest-range.mjs` passes the chain ingest).
    # Without a digester every such bundle is withheld, so a class whose records state the
    # pinned binding would be published at the bytecode level here while the chain ingest
    # admits it. `node` is on the build's PATH (`packages.default`'s `nodejs`); a missing
    # one makes the digester answer "not recomputed", which withholds, never admits.
    # A CAPTURE WHOSE TRANSACTIONS OFFER CONFLICTING SOURCE BUNDLES is refused (this is a
    # fixed capture build), and every conflict is printed here, one per line, before
    # the refusal: its message is bounded so that it survives Nim's printer of an
    # uncaught exception, and it points to these lines for the whole list.
    let ing =
      try:
        ingestSnapshot(IngestConfig(outDir: OutputDir,
                                    snapshotDir: snapshotDir,
                                    scope: isCuratedIfWhole,
                                    containerEncoding: PublishedEncoding,
                                    # This export renders the chain's home and
                                    # entry pages, so its root declares them.
                                    renderLayer: entryPagesRender(),
                                    debugDigest: nodeDebugDigester(
                                      repoRoot() / "tools" / "chain" / "debug-digest.mjs")))
      except BundleConflictError as e:
        echo "  ! source bundle conflicts in " & snapshotDir & " (" & $e.conflicts.len & "):"
        for c in e.conflicts: echo "    " & conflictLine(c)
        raise
    # A chain with NO traces is reported as such rather than omitted. It is the
    # expected outcome on a chain whose transactions arrive further apart than
    # the replay window is wide, and a build log that quietly said nothing about
    # it would be the first place the fact went missing.
    let traceNote =
      if ing.withTrace == 0: "NO replayable transaction in the window"
      else: $ing.withTrace & " with a published trace (" & $ing.divergent &
            " divergent, " & $ing.containerBytes & " bytes)"
    # THE SCOPE IS IN THE LINE, and the fallback is called a fallback. Under
    # `isCuratedIfWhole` the ingest decides how much of a capture becomes pages;
    # a log line that reported only the resulting counts would leave "why does
    # this chain publish 208 transactions and that one 2" answerable only by
    # reading the snapshot.
    let scopeNote =
      if ing.scopeFellBack:
        "; scope FULL — no window over this capture has a trace on every " &
        "transaction in it, so every transaction is published with the " &
        "producer's own sentence about why"
      else: "; scope " & $ing.scope
    echo "  + live-chain snapshot: /" & ing.chain & " — published " &
      $ing.blocks & " blocks (" & $ing.windowFrom & "–" & $ing.windowTo &
      "), " & $ing.transactions & " transactions, " & traceNote &
      "; watched " & $ing.observedBlocks & " blocks / " &
      $ing.observedTransactions & " transactions" & scopeNote
    # What the capture's artifact-resolution sidecar did not supply, one line each.
    for n in ing.sidecarNotices:
      echo "    sidecar: " & n

  # Step 1b: the SYNTHETIC demo tree — published again, and the reason is the front page.
  #
  # IT WAS TURNED OFF ONE COMMIT AGO, ON A PREMISE THAT WAS TRUE AND INCOMPLETE. The
  # premise: "the deployed site carries real chains only", because the fixture is the
  # subject of the review corpus and of the exporter-driven suites, and those are reasons
  # to keep GENERATING it rather than to SERVE it. What that missed is that the fixture is
  # also the only SOURCE-LEVEL recording this tree can publish, and the home page's
  # exhibit needs one.
  #
  # Every real chain in TODAY'S FROZEN CAPTURES is rung 3, and the sentence that used to
  # sit here said something stronger and wrong: that `ingest.nim` "will go on doing so for
  # every Aztec transaction this site ever records". It will not, and the correction
  # matters because this file is where the consequence is spent.
  #
  # WHAT IS TRUE: an Aztec `ContractClassPublic` carries bytecode and no `debug_symbols`,
  # no `file_map` and no source text, so a NODE can never position a step against a line.
  # WHAT WAS MISSING: upstream's own doc comment says `artifactHash` exists so a client can
  # "verify that an OFFCHAIN FETCHED ARTIFACT matches a registered class" — the chain holds
  # a commitment, not the artifact — and `aztec-avm-runtime` now performs that fetch and
  # that verification. A contract whose artifact is proved against its class's
  # `artifactHash`, its `packedBytecode` and its class id records at RUNG 1 with real Noir
  # positions, and `ingest.nim` publishes `execution.sourceLevel: true` with a source
  # bundle for it.
  #
  # WHY THE CONCLUSION BELOW SURVIVES THE CORRECTION UNCHANGED. It is a fact about the
  # captures this site actually carries, and that fact is measured: of the six frozen
  # testnet containers exactly one executes a class anybody publishes (FeeJuice at
  # `0x…03`), and neither mainnet container does — their third-party classes have no
  # artifact on npm and none verified on any explorer. So a tree of today's real chains
  # still contains nothing that can show a line of source, and the home page's
  # `canHeadline` rule still finds nothing to feature. It featured a rung-3 recording
  # instead, which is how three sentences about what cannot be shown ended up under
  # "the deepest view into every transaction".
  #
  # THE DAY A SOURCE-LEVEL CAPTURE IS FROZEN INTO THIS TREE, THIS BLOCK IS WRONG AGAIN —
  # `canHeadline` will have a real chain to feature and the fixture's role as the site's
  # only source-level exhibit ends. That is a change to make deliberately, with the
  # capture, rather than something to discover.
  #
  # So both halves are kept rather than traded: the real chains are the site's SUBJECT and
  # lead the chain strip (`home.stripOrder`, keyed off published provenance), and the
  # fixture is the site's EXHIBIT and is labelled as one everywhere it appears — the strip
  # badges it `synthetic`, the chain banner does, and the home page's embed carries the
  # same badge (`home.liveDemo`). A reader is never asked to tell them apart by the slug.
  #
  # `-d:noDemoChain` builds the real-chains-only tree, which is what the previous default
  # produced; nothing in this repository sets it, and it exists so the question can be
  # asked of a build rather than argued about again.
  #
  # The trace fixture is still required: the real `noir_space_ship` container carries no
  # source text, so without the Noir sources the exported site would step through code it
  # cannot show.
  when not defined(noDemoChain):
    let fixtureDir = repoRoot() / "fixtures" / "trace" / "noir_space_ship"
    let fixture = fixtureDir / "zk_shields.ct"
    let sources = fixtureDir / "sources"
    if not fileExists(fixture):
      stderr.writeLine "trace fixture not found: " & fixture
      quit 2
    if not dirExists(sources):
      stderr.writeLine "trace sources not found: " & sources
      quit 2
    # The guard, at the composition root — the one place both producers meet. It refuses
    # rather than trusting the slugs not to have collided, which is what the rule it
    # replaced did in the other direction.
    # The capability tour's corpus: eight small Noir programs, each with its own
    # recording. It is what makes this chain worth visiting rather than a
    # fixture with a URL — before it, the same container stood behind every
    # transaction here, so "open a transaction" and "open the fixture" were one
    # act. Required, not optional: a demo chain that silently lost its tour
    # would look exactly like one that never had it.
    let tourDir = repoRoot() / "fixtures" / "trace" / "tour"
    if not fileExists(tourDir / "manifest.json"):
      stderr.writeLine "capability tour manifest not found: " &
                       (tourDir / "manifest.json")
      quit 2
    assertSlugAvailable(OutputDir, DemoChainSlug, "synthetic")
    # The SAME encoding the ingest above uses. Two producers write into one
    # `/t/**`, and a tree where one pre-compresses and the other does not is a
    # tree whose objects answer the same question two ways.
    let n = generate(DemoConfig(outDir: OutputDir, seed: DefaultSeed,
                                chain: DemoChainSlug,
                                traceFixturePath: fixture,
                                traceSourcesDir: sources,
                                containerEncoding: PublishedEncoding,
                                tourDir: tourDir))
    echo "  + synthetic demo chain: /" & DemoChainSlug & " (" & $n & " transactions) " &
      "— published, badged `synthetic`; build -d:noDemoChain to leave it out"
  else:
    echo "  + synthetic demo chain: not published (this build set -d:noDemoChain)"

  # Step 2: render the explorer views over that tree, at clean URLs.
  #
  # `withDataOrigin` / `withChainOrigin` are no-ops unless this build declared
  # one, so the ordinary build resolves every chain to `OutputDir` exactly as it
  # did before the seam existed — see `resolveDataOrigins`, which echoes what it
  # resolved rather than leaving a reader to infer it from a flag.
  let root = resolveDataOrigins(newDataRoot(OutputDir))
  # ── THE ENUMERATION IS THE LONG PART, AND IT USED TO BE SILENT ────────────
  #
  # Publish run 38270630793 rendered over the live data plane, printed the
  # origins above, and then said nothing for 106 minutes before the job's
  # ceiling killed it. It had not reached the stylesheet write below, which is
  # the next thing that prints — so all 106 minutes were inside `staticRoutes`,
  # and the log could not distinguish that from a hang.
  #
  # A rate, not a spinner. Each line carries the phase, the count and the
  # elapsed seconds, so the first two lines of a production walk are enough to
  # decide whether to wait — which is the whole difference between a long job
  # and an unbounded one.
  # ── THE CACHES GO ON BEFORE THE ENUMERATION, WHICH IS WHERE THEY WERE NOT ──
  #
  # All three of these used to be enabled AFTER `staticRoutes` returned, so the
  # phase that makes them useful ran with none of them. Their own headers say
  # what they are for and it is not only the render loop:
  #
  #   `enableSingletonJsonCache` — "the whole-chain singletons it re-reads per
  #     page may be parsed once", keyed on paths containing `/g/`, ending
  #     `/current.json`, or under `registry/`. The enumeration reads exactly
  #     those: `chains`, `chainInfo`, and `blocksFrom`/`txsFrom` once per
  #     cursor page, each walked TO EXHAUSTION.
  #   `enableBlockRefMemo` — "the block list itself, once per generation rather
  #     than once per page… this removes the [quadratic] ACROSS calls". The
  #     cursor walk is the across-calls case, and it ran uncached.
  #   `enableHeightIndexMemo` — "companion… same bound and same gate".
  #
  # Moving them earlier cannot change what is read: an export is one moment and
  # the origin does not change under it, which is the premise the caches are
  # built on. It also does NOT make the enumeration cheap — `readBlockDetail`
  # is a per-block object and not a singleton, so one read per block stays one
  # read per block, and that is the irreducible part.
  #
  # THE SIZE OF THE WIN IS NOT MEASURED HERE, deliberately rather than by
  # omission: the claim is structural — caches designed for these reads were off
  # during them — and the progress lines below are what will put a number on it,
  # on a host with production's data plane rather than on a laptop.
  enableSingletonJsonCache()
  enableBlockRefMemo()
  enableHeightIndexMemo()
  let enumStart = epochTime()
  let routes = staticRoutes(root, proc (what: string, done: int) {.closure, gcsafe, raises: [].} =
    try:
      echo "  … " & what & ": " & $done & "  (" &
        $int(epochTime() - enumStart) & "s elapsed)"
    except CatchableError, Exception:
      discard)
  echo "  + routes enumerated: " & $routes.len & " in " &
    $int(epochTime() - enumStart) & "s"

  # ── THE STYLESHEET AS ONE ASSET, NOT 288,046 COPIES ───────────────────────
  # See `layout.nim`'s `useExternalCss`. Content-addressed so the year-long
  # immutable policy on `/_a/*` is safe, and written before the first page is
  # rendered because every page's `<head>` names it.
  block:
    let cssBytes = siteCss()
    let cssKey = writeContentAddressed(cssBytes, "css")
    useExternalCss("/" & cssKey)
    echo "  + stylesheet: /" & cssKey & " (" & $cssBytes.len &
      " bytes, once instead of per page)"
  # The hydration bundle the same way, for the same reason and at the same moment.
  discard installHydrationBundle(hydrationBytes)
  discard installReplayEngine()
  var rendered = 0
  # SAME REASONING AS THE ENUMERATION ABOVE: over a production data plane this
  # loop is 288,000-odd renders and a write each, and its only output was the
  # total at the end. Every 5,000 — a fifth of the enumeration's cadence,
  # because a render is slower than a walk step and a line per 2,000 would be
  # noisier without being more informative.
  var islandWriter = newIslandWriter(root)
  let renderStart = epochTime()
  for route in routes:
    let (status, body, _) = renderRoute(root, route)
    if status == 200:
      islandWriter.writePage(route, body)
      inc rendered
    else:
      echo "  ! " & route & " (status " & $status & ")"
    if rendered > 0 and rendered mod 5_000 == 0:
      let secs = max(1, int(epochTime() - renderStart))
      echo "  … rendered " & $rendered & " of " & $routes.len & "  (" & $secs &
        "s elapsed, " & $(rendered div secs) & "/s)"
  echo "  + client views: " & $rendered &
    " pages (home, chains, chain, blocks, block, txs, tx, debug, address, code, search, about)"

  # §5's global hash index, over the routes just rendered. After the render
  # loop because it is built from the same enumeration: whatever got a page is
  # what the index claims to cover, and neither can drift from the other.
  buildGlobalHashIndex(OutputDir, root, routes)
  # …and the per-chain ledger-version index, from the same enumeration, for the chains
  # whose registry row declares `globalVersion` and for no other.
  buildVersionIndexes(root, routes)

  # The not-found body, at the file a static host serves for an unmatched path.
  #
  # SEO-And-Crawl-Budget.md §6 class G0: "Real `404`, never a successful
  # generic shell", and "unknown paths must produce genuine `404` responses
  # rather than mapping every path to `index.html`". The BYTES are the same
  # ones `renderRoute` returns with a 404 status, taken from `renderRoute`
  # itself rather than re-rendered here: a 404 file that differs from the 404
  # body is two answers to one question, and only one of them would be tested.
  let (notFoundStatus, notFoundBody, _) = renderRoute(root, "/__not_found__")
  doAssert notFoundStatus == 404, "renderRoute stopped 404ing an unknown path"
  # Through the same rewrite as every other page, and the same refusal.
  let notFoundPage = neutralizeIslandToken(notFoundBody)
  if pageTokenProblem(notFoundPage).len > 0:
    stderr.writeLine "static-export: REFUSED page 404.html: " & pageTokenProblem(notFoundPage)
    quit 3
  writeFile(OutputDir / "404.html", notFoundPage)
  echo "  + 404.html (Page-Descriptions §14 'not on this chain')"

  # Step 3: assets + crawl files.
  copyStaticAssets()
  installSearchBundle()
  installSettingsBundle()
  # `sitemapRoutes`, not `routes`: every route is RENDERED, and a `noindex`
  # route is not SUBMITTED (SEO-And-Crawl-Budget.md §5). The debug route is the
  # transaction's content at a second address, so a sitemap entry for it would
  # invite a crawler to fetch a duplicate and be told not to index it.
  generateSitemap(root)
  generateRobots()

  let elapsed = epochTime() - startTime
  echo "\nExported " & $rendered & " client pages over the demo data tree in " &
    formatFloat(elapsed, ffDecimal, 2) & "s -> " & OutputDir & "/"

proc exportPack(manifestPath, dataDir, outDir: string) =
  ## THE RENDER PACK (Rendering-And-Delivery §4.4): render exactly
  ## `routesAffectedBy(Δ)` over the chain's data tree into `outDir`, plus the
  ## sitemap files those routes fall in and the sitemap index, and write
  ## `outDir/_pack/declared-globals.txt` — the whole-site keys this pack carries,
  ## which the publisher's R5 admits and refuses every other one
  ## (Publishing-And-Caching §2.5).
  let m = parseJson(readFile(manifestPath))
  let delta = RenderDelta(chain: m["chain"].getStr,
    prevHead: m{"prevHead"}.getInt(-1), prevFinalized: m{"prevFinalized"}.getInt(-1),
    prevGeneration: m{"prevGeneration"}.getStr)          # "" for a chain's first pack
  # Rendered into a SIBLING directory and moved into place only when the pack is
  # complete, so a pack that stops (a refused page exits 3) leaves `outDir` exactly as
  # it was: never a partial or a stale page beside the new ones. A partial directory
  # from an earlier stopped run is removed first.
  # `outDir` must be new or empty: the pack is the whole of it, so nothing stale from
  # another run can sit beside it, and no data tree given as `--out` is ever removed.
  if dirExists(outDir):
    for _ in walkDir(outDir):
      stderr.writeLine "static-export: REFUSED --out " & outDir &
        ": it is not empty; a render pack is written to a new directory"
      quit 2
  # A pack's pages carry the same <script> as a release's, so the pack carries the file
  # it names. Asked before anything is written: a pack without it is refused whole.
  let hydrationBytes = hydrationBundleBytes()
  let partial = outDir.normalizedPath & ".partial"
  if dirExists(partial): removeDir(partial)
  OutputDir = partial
  ensureDir(OutputDir)
  let root = newDataRoot(dataDir)
  # The same three caches the whole-site export turns on, for the same reason
  # (one export is one moment): `routesAffectedBy` with `prevHead -1` IS the
  # whole-site enumeration for one chain, and every list page it then renders
  # asks for the block list again. Without the memo each of those rebuilt it.
  enableSingletonJsonCache()
  enableBlockRefMemo()
  enableHeightIndexMemo()
  let cssKey = writeContentAddressed(siteCss(), "css")
  useExternalCss("/" & cssKey)
  var declared = @[cssKey, "sitemap.xml"]
  let bundleKey = installHydrationBundle(hydrationBytes)
  if bundleKey.len > 0: declared.add bundleKey
  declared.add installReplayEngine()
  var rendered = 0
  var pages: seq[string]       # every page this pack rendered: the publisher
                               # overwrites the ones the store already holds
  let routes =
    try: routesAffectedBy(root, delta)
    except DataPlaneError:
      stderr.writeLine "static-export: REFUSED pack: " & getCurrentExceptionMsg().replace('\n', ' ')
      quit 3
  var islandWriter = newIslandWriter(root)
  for route in routes:
    # A page whose data the tree does not hold (a block that lists a transaction with no
    # facts, for one) is a refused pack, by name and route, exit 3 like the refusal
    # above: never an unhandled exception. `outDir` stays as it was: the partial
    # directory is the only thing written, and the next run with that `--out` removes it.
    let (status, body, _) =
      try: renderRoute(root, route)
      except DataPlaneError:
        stderr.writeLine "static-export: REFUSED pack: " & route & ": " &
          getCurrentExceptionMsg().replace('\n', ' ')
        quit 3
    if status != 200:
      echo "  ! " & route & " (status " & $status & ")"
      continue
    islandWriter.writePage(route, body)
    pages.add (if route == "/": "index.html" else: route.strip(chars = {'/'}) & "/index.html")
    inc rendered
    let seg = route.strip(chars = {'/'}).split('/')[0]
    if seg != delta.chain:
      declared.add (if route == "/": "index.html" else: route.strip(chars = {'/'}) & "/index.html")
  # S2: the hashes this pack added, as a DELTA layer over the stored index
  # (`--hash-meta`, the descriptor the store serves now). A release folds them.
  let params = commandLineParams()
  let mi = params.find("--hash-meta")
  if mi >= 0 and mi + 1 < params.len:
    var meta = parseJson(readFile(params[mi + 1]))
    let prefixLen = meta["prefixLen"].getInt
    let dir = "d-" & chainInfo(root, delta.chain).generation
    var entityRoutes: seq[string]
    for route in routes:
      if route.strip(chars = {'/'}).split('/').len == 3: entityRoutes.add route
    let entries = hashEntries(root, entityRoutes)
    proc writeDelta(ver: string, es: seq[HashEntry]): JsonNode =
      var byPrefix = initTable[string, seq[HashEntry]]()
      for e in es:
        byPrefix.mgetOrPut(hashPrefix(e.encoding, e.identifier, prefixLen), @[]).add e
      var ps: seq[string]
      for k in byPrefix.keys: ps.add k
      ps.sort()
      var shards = newJArray()
      for p in ps:
        let rel = "idx" / "hash" / ver / dir / p & ".bin"
        ensureDir(parentDir(OutputDir / rel))
        writeFile(OutputDir / rel, encodeHashShard(byPrefix[p], prefixLen))
        declared.add rel
        shards.add %p
      %*{"dir": dir, "entryCount": es.len, "shards": shards}
    proc appendDelta(node: JsonNode, d: JsonNode) =
      var kept = newJArray()
      if node{"deltas"} != nil:
        for x in node["deltas"]:
          if x{"dir"}.getStr != dir: kept.add x     # a re-run replaces its own delta
      kept.add d
      node["deltas"] = kept
    var hexEntries: seq[HashEntry]
    for e in entries:
      if e.encoding == HashIndexLegacyEncoding: hexEntries.add e
    let v1 = meta{"indexVersion"}.getStr(HashIndexVersion)
    var v1Delta: JsonNode = nil
    if hexEntries.len > 0:
      v1Delta = writeDelta(v1, hexEntries)
      appendDelta(meta, v1Delta)
    if meta{"versions"} != nil:
      for v in meta["versions"]:
        let ver = v{"version"}.getStr
        if ver == v1:
          if v1Delta != nil: appendDelta(v, v1Delta)
        elif entries.len > 0:
          appendDelta(v, writeDelta(ver, entries))
    ensureDir(OutputDir / "idx" / "hash")
    writeFile(OutputDir / "idx" / "hash" / "meta.json", pretty(meta))
    declared.add "idx/hash/meta.json"
    echo "  + hash index delta " & dir & ": " & $entries.len & " entries"
  let files = sitemapFiles(root)
  var touched = sitemapFilesOf(root, routes)
  # Every pack writes the site part as well: it is tiny, every chain's pack can build it,
  # and the publisher's merged index names every part in the store, so a part no pack
  # writes would be the one the index cannot name (Publishing-And-Caching §2.5, S4).
  if files.hasKey("sitemap/site.xml"): touched.incl "sitemap/site.xml"
  writeSitemapFiles(files, touched)
  for f in touched: declared.add f
  ensureDir(OutputDir / "_pack")
  writeFile(OutputDir / "_pack" / "declared-globals.txt", declared.join("\n") & "\n")
  writeFile(OutputDir / "_pack" / "pages.txt", pages.join("\n") & "\n")
  # Complete: the pack becomes `outDir` (new or empty, checked above).
  if dirExists(outDir): removeDir(outDir)
  moveDir(partial, outDir)
  OutputDir = outDir
  echo $(%*{"chain": delta.chain, "routes": routes.len, "rendered": rendered,
            "sitemapFiles": touched.len, "declaredGlobals": declared.len})

proc exportHashIndexRebuild(chain, dataDir, storeDir, outDir: string) =
  ## The opening's index (site-publish.md §5): `chain`'s entries rebuilt from its new
  ## generation, every other chain's kept as the store holds them. Writes
  ## `outDir/idx/hash/**` and `outDir/_hashidx/keys.txt`, the keys to publish with
  ## `--declared-globals` and `--overwrite-pages` (a release overwrites the base too).
  ensureDir(outDir)
  let root = newDataRoot(dataDir)
  enableSingletonJsonCache()
  enableBlockRefMemo()      # the enumeration below walks every page; see `exportPack`
  enableHeightIndexMemo()
  let routes = routesAffectedBy(root, RenderDelta(chain: chain, prevHead: -1, prevFinalized: -1))
  let r = rebuildHashIndexFor(outDir, chain, root, routes, storeDir)
  var keys: seq[string]
  for f in walkDirRec(outDir / "idx" / "hash"):
    keys.add relativePath(f, outDir).replace('\\', '/')
  keys.sort()
  ensureDir(outDir / "_hashidx")
  writeFile(outDir / "_hashidx" / "keys.txt", keys.join("\n") & "\n")
  echo %*{"chain": chain, "kept": r.kept, "removed": r.removed, "added": r.added,
          "keys": keys.len}

when isMainModule:
  let args = commandLineParams()
  let hi = args.find("--rebuild-hash-index")
  if hi >= 0:
    proc hval(flag: string): string =
      let k = args.find(flag)
      if k < 0 or k + 1 >= args.len: quit("--rebuild-hash-index needs " & flag, 2)
      args[k + 1]
    if hi + 1 >= args.len: quit("--rebuild-hash-index needs a chain", 2)
    exportHashIndexRebuild(args[hi + 1], hval("--data"), hval("--hash-store"), hval("--out"))
    quit 0
  let i = args.find("--routes-affected-by")
  if i >= 0:
    proc val(flag: string): string =
      let k = args.find(flag)
      if k < 0 or k + 1 >= args.len: quit("pack mode needs " & flag, 2)
      args[k + 1]
    exportPack(args[i + 1], val("--data"), val("--out"))
  else:
    echo "Building BlockTracer static site -> " & OutputDir & "/"
    exportSite()
