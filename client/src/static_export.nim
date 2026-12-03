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

import std/[os, strutils, times, algorithm, sets, tables, json, sha1]
import blocktracer/contract/hashshard   # §5's shard codec + its published depth
import blocktracer/contract/identifier_encoding  # each chain's declared encoding — the index keys with it
import blocktracer/contract/chain_profile  # `dsDeclared`: whether a registry row states its ordering
import blocktracer/contract/versionidx  # the per-chain ledger-version index (globalVersion chains)
import blocktracer/demo/generator
import blocktracer/chain/ingest
import blocktracer/contract/container_encoding

const PublishedEncoding* = ceBrotli
  ## HOW EVERY CONTAINER THIS EXPORTER WRITES IS STORED AT REST. One constant
  ## because the tree has two producers — the chain ingest and the demo
  ## generator — and the question "what is the object at rest" must have one
  ## answer per tree. See the block beside the ingest call for why brotli and
  ## why now.
import ssr
import reader
import debugger/replay_engine
import components/layout   # `SearchBundle`/`SettingsBundle` — the URLs those <script>s name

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

proc installHydrationBundle() =
  ## Put the built hydration bundle where the pages say it is — or fail.
  ##
  ## `HydrationBundle` is a build-time URL (`replay_engine.nim`) and its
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
  if HydrationBundle.len == 0: return
  let built = repoRoot() / "client" / "hydrate" / "hydrate.js"
  if not fileExists(built):
    stderr.writeLine "hydration bundle not built: " & built
    stderr.writeLine "  This build declares -d:hydrationBundle=" & HydrationBundle &
                     ", so every debug page carries a <script> for it."
    stderr.writeLine "  Build it first (cd client && just hydrate) or drop the define."
    quit 2
  requireFreshBundle(built,
                     [repoRoot() / "client" / "hydrate",
                      repoRoot() / "client" / "src",
                      repoRoot() / "src"],
                     "hydration bundle",
                     "Build it first (cd client && just hydrate) or drop the define.")
  let dest = OutputDir / HydrationBundle.strip(chars = {'/'})
  ensureDir(parentDir(dest))
  copyFile(built, dest)
  echo "  + hydration bundle: " & HydrationBundle & " (" &
    $(getFileSize(built) div 1024) & " KB)"

proc hashEntries(root: DataRoot, routes: seq[string]): seq[HashEntry] =
  ## The §5 index entries for `routes`, keyed by each chain's declared encoding.
  var encodingOfChain = initTable[string, ChainIdentifierEncoding]()
  proc indexEncodingOf(chain: string, kind: int): string =
    ## The token THIS CHAIN declared for this KIND of identifier, out of the tree
    ## being exported.
    ##
    ## Through `encodingFor`, which raises on a kind the chain declared it cannot
    ## describe — Substrate's `blockIndex` transaction identity is the case that
    ## forces it. Indexing such an entity under a guessed encoding is how the
    ## index comes to hold a key nothing can recompute, so it is refused and
    ## counted by the caller.
    if chain notin encodingOfChain:
      encodingOfChain[chain] = chainInfo(root, chain).session.identifierEncoding
    let kindId = identifierKindOf(kind)
    if kindId.len == 0:
      raise newException(ValueError,
        "hash-index kind code " & $kind & " names no identifier kind")
    encodingOfChain[chain].encodingFor(kindId)

  var refused: seq[string]
  var seen = initHashSet[string]()
  for route in routes:
    # `/{chain}/{kind}/{id}` — and nothing longer. `/tx/{h}/debug` is the same
    # transaction at a second address, and a second entry for it would make the
    # index claim two objects where there is one.
    let parts = route.strip(chars = {'/'}).split('/')
    if parts.len != 3: continue
    let (chain, kindSeg, id) = (parts[0], parts[1], parts[2])
    let kind = kindOfRouteSegment(kindSeg)
    if kind == 0: continue
    let key = chain & "/" & $kind & "/" & id
    if key in seen: continue
    seen.incl key
    # ── THE ENCODING COMES FROM THE CHAIN'S OWN REGISTRY ROW ─────────────────
    #
    # Read back out of the tree being exported, through the one reader — so this
    # builder holds no opinion about how any chain writes its identifiers, and a
    # chain that declared `base58` is indexed as base58 without this file
    # learning what base58 is.
    #
    # A REFUSAL IS COUNTED AND NAMED, NOT SWALLOWED. `identifierIndexKey` raises
    # on an identifier its declared alphabet does not admit, and `encodingFor`
    # raises on a kind the chain declared it cannot describe. Both are producer
    # bugs, and the old code had neither: it reached `parseHexInt` and KILLED the
    # export with a stack trace naming a string function. Dropping them silently
    # would be worse than the crash, though, because §5's index is exact and a
    # missing entry is a confident false absence (§5.0a) — so they are reported,
    # loudly, and the count is published in the descriptor.
    let encoding = try:
        indexEncodingOf(chain, kind)
      except ValueError as e:
        refused.add route & ": " & e.msg
        continue
    try:
      discard identifierIndexKey(encoding, id)
    except ValueError as e:
      refused.add route & ": " & e.msg
      continue
    result.add HashEntry(encoding: encoding, identifier: id,
                          chain: chain, kind: kind)

  if refused.len > 0:
    stderr.writeLine "  ! global hash index: " & $refused.len &
      " route(s) could not be keyed and are NOT in the index:"
    for r in refused: stderr.writeLine "      " & r
    stderr.writeLine "    An entity the index omits is reported ABSENT by a " &
      "prefix search (Search-And-Routing §5.0a), not merely unfound, so this " &
      "is a defect in the publishing chain rather than a degraded index."


proc buildGlobalHashIndex(root: DataRoot, routes: seq[string]) =
  ## §5's global hash index — "which chains hold this hash, and as what kind of
  ## entity?" — built over EVERY published chain, from the same route
  ## enumeration that decides which pages exist.
  ##
  ## ## Why this is here and not in a producer
  ##
  ## Because the artifact is GLOBAL and the producers are not. The demo
  ## generator already emitted `/idx/hash/{version}/{prefix}.bin`, and it
  ## emitted it from inside a per-chain generation — so it indexed `demo` and
  ## nothing else, and `chain/ingest.nim` writes `idx: nil` for a captured
  ## chain, so the two real Aztec chains were in no index at all. Measured on a
  ## hydrated build of 37afe34: 52 shards, 56 entries, every one of them
  ## `demo`; `/aztec`'s own generation root carried no `idx` descriptor.
  ##
  ## That is worse than an index that does not exist, because §5's contract is
  ## that "a hit is definite" and therefore a MISS is definite too. A prefix
  ## search served from a demo-only index would have answered "no chain holds
  ## this" for every real transaction on the site — a confident false absence,
  ## which is the exact defect class this route has already been through once.
  ##
  ## Two per-chain producers writing one global path would also have raced:
  ## `/idx/hash/{v}/{prefix}.bin` has no chain segment, so the second writer
  ## wins and the first chain silently vanishes from the index. One global
  ## artifact needs one writer, and this is the only place that has seen every
  ## chain.
  ##
  ## `routes` is that place's evidence. It is the enumeration `staticRoutes`
  ## already produced to decide which pages to render, so the index covers
  ## exactly what the site publishes, by construction rather than by a second
  ## walk that could disagree with the first.
  # THE DECLARATION IS READ ONCE PER CHAIN AND CACHED, not per route. There are
  # tens of thousands of routes and a handful of chains, and `chainInfo` opens
  # the chain — a `readBlockDetail`-shaped cost — so asking it per route would
  # make the index build quadratic in the thing it is enumerating.
  let entries = hashEntries(root, routes)
  if entries.len == 0:
    # Nothing published has a hash. Emitting an empty index would publish a
    # descriptor asserting that the index is authoritative over a corpus it
    # does not contain, and the browser would read a definite "no" from it.
    echo "  ! global hash index: no hash-addressable routes; not published"
    return

  # ── THE TWO PUBLISHED VERSIONS, AND WHY BOTH ────────────────────────────────
  #
  # Publishing-And-Caching §6.1: "a breaking change increments the schema version
  # and is published ALONGSIDE the old version until the release that reads it is
  # fully rolled out". §5 already puts a `{version}` segment in the index path, so
  # the alongside needs no new mechanism — it is two directories.
  #
  #   /idx/hash/1/   the HEX entries only, in format 1 — byte-for-byte what this
  #                  project has always published, and exactly as complete as the
  #                  questions an old client can put to it (that client's
  #                  `shapesOf` classified every non-hex string as `qsText`, so it
  #                  never asked the index about one).
  #   /idx/hash/2/   EVERY entry, in format 2, with a per-entry encoding tag.
  #
  # AND V2 IS WRITTEN ONLY WHEN IT HAS SOMETHING TO SAY. On a hex-only deployment
  # — which is every chain this tree publishes today — it would be a re-encoding
  # of v1 at a second path, doubling the object count for no reader. So the
  # ordinary build emits exactly what it emitted before, which is also what keeps
  # `just byte-identity` at zero rather than at "zero plus some new files".
  var hexEntries: seq[HashEntry]
  for e in entries:
    if e.encoding == HashIndexLegacyEncoding: hexEntries.add e
  let needV2 = hexEntries.len != entries.len

  proc writeVersion(ver: string, es: seq[HashEntry]):
      tuple[prefixes: seq[string], largest: int] =
    var byPrefix = initTable[string, seq[HashEntry]]()
    for e in es:
      byPrefix.mgetOrPut(hashPrefix(e.encoding, e.identifier, HashShardPrefixLen),
                         @[]).add e
    for p in byPrefix.keys: result.prefixes.add p
    result.prefixes.sort()
    for p in result.prefixes:
      let bytes = encodeHashShard(byPrefix[p], HashShardPrefixLen)
      if bytes.len > result.largest: result.largest = bytes.len
      let rel = "idx" / "hash" / ver / p & ".bin"
      ensureDir(parentDir(OutputDir / rel))
      writeFile(OutputDir / rel, bytes)

  let v1 = writeVersion(HashIndexVersion, hexEntries)
  let prefixes = v1.prefixes
  let largest = v1.largest
  var v2prefixes: seq[string]
  var v2largest = 0
  if needV2:
    let v2 = writeVersion(HashIndexVersionAll, entries)
    v2prefixes = v2.prefixes
    v2largest = v2.largest

  # THE DESCRIPTOR, which the spec does not define and the client cannot work
  # without.
  #
  # Search-And-Routing §5 requires the client to "compute the shard path
  # directly" AND requires shard depth to vary — §5.3: "shard depth follows
  # arithmetically from the total entry count across all chains, and should be
  # recomputed rather than fixed: more chains or more history means a deeper
  # prefix". Those two are only compatible if the depth is discoverable, and §5
  # names no carrier for it: the `meta.json` in that spec belongs to §6's name
  # index, and the `{version}` in the path is given no source either.
  #
  # So this file closes the gap, deliberately mirroring §6's meta.json rather
  # than inventing a shape — same directory position, same "shard count, hash
  # function, entry count" role. `prefixLen` is what makes the depth a
  # published fact instead of a constant compiled into a client, which is what
  # `client/searchboot/` reads it as: it derives the minimum usable prefix
  # length from this number and never hardcodes one. `shards` lets a query for
  # an unoccupied prefix be answered definitively with ZERO requests.
  #
  # THE TOP-LEVEL FIELDS DESCRIBE VERSION 1 AND KEEP THEIR MEANING EXACTLY.
  # §6.1's other rule — "data schemas are additive only within a schema version;
  # new fields are ignored by older clients" — is what makes the window work from
  # this end: an old client reads `indexVersion`, `prefixLen` and `shards` and
  # gets the hex index it has always got, and never learns v2 exists. The
  # `versions` array is the additive field a new client reads instead, and it
  # describes each published version SEPARATELY because the two do not share a
  # shard list, a largest-shard size, or — in general — a depth.
  #
  # DEPTH IS PER VERSION AND NOT GLOBAL, which is the part §5.3's arithmetic
  # forces once the index is not single-alphabet. "Shard depth follows
  # arithmetically from the total entry count" assumes a character carries a
  # fixed amount of key space, and it does not across alphabets: two hex
  # characters select one of 256 shards, two base58 characters one of 3,364.
  # A single published `prefixLen` could not size both, so each version carries
  # its own — and `entryCountByEncoding` is published beside it so §5.3's
  # recomputation can actually be RUN by a reader rather than estimated.
  proc shardsArray(ps: seq[string]): JsonNode =
    result = newJArray()
    for p in ps: result.add %p
  var byEncoding = initTable[string, int]()
  for e in entries: byEncoding[e.encoding] = byEncoding.getOrDefault(e.encoding) + 1
  var encCounts = newJObject()
  var encNames: seq[string]
  for k in byEncoding.keys: encNames.add k
  encNames.sort()
  for k in encNames: encCounts[k] = %byEncoding[k]

  var versions = newJArray()
  versions.add %*{
    "version": HashIndexVersion, "format": HashFmtHexBytes,
    "prefixLen": HashShardPrefixLen, "encodings": [%HashIndexLegacyEncoding],
    "shardCount": prefixes.len, "entryCount": hexEntries.len,
    "largestShardBytes": largest, "shards": shardsArray(prefixes)}
  if needV2:
    var allEncodings = newJArray()
    for k in encNames: allEncodings.add %k
    versions.add %*{
      "version": HashIndexVersionAll, "format": HashFmtKeyForm,
      "prefixLen": HashShardPrefixLen, "encodings": allEncodings,
      "shardCount": v2prefixes.len, "entryCount": entries.len,
      "largestShardBytes": v2largest, "shards": shardsArray(v2prefixes)}

  var meta = %*{
    "indexVersion": HashIndexVersion,
    "prefixLen": HashShardPrefixLen,
    "shardCount": prefixes.len,
    "entryCount": hexEntries.len,
    "largestShardBytes": largest,
    "shards": shardsArray(prefixes)}
  # ADDITIVE, AND ONLY WHEN THERE IS A SECOND VERSION. A `versions` array that
  # described one version would be a second, redundant statement of the six
  # fields above — two places for the same fact, which is the drift every other
  # part of this seam was spent removing. It appears exactly when it says
  # something the top-level fields cannot.
  if needV2:
    meta["versions"] = versions
    meta["entryCountByEncoding"] = encCounts
    meta["preferredVersion"] = %HashIndexVersionAll
  writeFile(OutputDir / "idx" / "hash" / "meta.json", pretty(meta))
  echo "  + global hash index: " & $hexEntries.len & " entries over " &
    $prefixes.len & " shards (v" & HashIndexVersion & ", prefixLen " &
    $HashShardPrefixLen & ", largest " & $largest & " B)"
  if needV2:
    echo "  + global hash index: " & $entries.len & " entries over " &
      $v2prefixes.len & " shards (v" & HashIndexVersionAll & ", all encodings, " &
      "largest " & $v2largest & " B) — published alongside v" & HashIndexVersion &
      " per Publishing-And-Caching §6.1"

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

proc urlsetXml(routes: seq[string]): string =
  result = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
  result.add "<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n"
  for route in routes:
    result.add "  <url><loc>" & SiteDomain & route & "</loc></url>\n"
  result.add "</urlset>\n"

proc writeSitemapFiles(files: OrderedTable[string, seq[string]], only: HashSet[string]) =
  ## S1 (Rendering-And-Delivery §4.4): `sitemap.xml` is an INDEX of per-chain,
  ## per-epoch files, never one file — the single file had grown to 288,187 URLs,
  ## nearly six times the protocol's 50,000. A sealed epoch's file never changes, so
  ## a pack writes only the files it touched (`only`; empty = all) plus the index.
  var index = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
  index.add "<sitemapindex xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n"
  for file, routes in files:
    doAssert routes.len <= 50_000, file & " holds " & $routes.len & " URLs"
    index.add "  <sitemap><loc>" & SiteDomain & "/" & file & "</loc></sitemap>\n"
    if only.len == 0 or file in only:
      ensureDir(parentDir(OutputDir / file))
      writeFile(OutputDir / file, urlsetXml(routes))
  index.add "</sitemapindex>\n"
  writeFile(OutputDir / "sitemap.xml", index)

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
    let ing = ingestSnapshot(IngestConfig(outDir: OutputDir,
                                          snapshotDir: snapshotDir,
                                          scope: isCuratedIfWhole,
                                          containerEncoding: PublishedEncoding))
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
    let cssName = ($secureHash(cssBytes)).toLowerAscii[0 ..< 16] & ".css"
    ensureDir(OutputDir / "_a")
    writeFile(OutputDir / "_a" / cssName, cssBytes)
    useExternalCss("/_a/" & cssName)
    echo "  + stylesheet: /_a/" & cssName & " (" & $cssBytes.len &
      " bytes, once instead of per page)"
  var rendered = 0
  # SAME REASONING AS THE ENUMERATION ABOVE: over a production data plane this
  # loop is 288,000-odd renders and a write each, and its only output was the
  # total at the end. Every 5,000 — a fifth of the enumeration's cadence,
  # because a render is slower than a walk step and a line per 2,000 would be
  # noisier without being more informative.
  let renderStart = epochTime()
  for route in routes:
    let (status, body, _) = renderRoute(root, route)
    if status == 200:
      writeCleanUrl(route, body)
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
  buildGlobalHashIndex(root, routes)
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
  writeFile(OutputDir / "404.html", notFoundBody)
  echo "  + 404.html (Page-Descriptions §14 'not on this chain')"

  # Step 3: assets + crawl files.
  copyStaticAssets()
  installHydrationBundle()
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
    prevHead: m{"prevHead"}.getInt(-1), prevFinalized: m{"prevFinalized"}.getInt(-1))
  OutputDir = outDir
  ensureDir(OutputDir)
  let root = newDataRoot(dataDir)
  enableSingletonJsonCache()
  let cssBytes = siteCss()
  let cssName = ($secureHash(cssBytes)).toLowerAscii[0 ..< 16] & ".css"
  ensureDir(OutputDir / "_a")
  writeFile(OutputDir / "_a" / cssName, cssBytes)
  useExternalCss("/_a/" & cssName)
  var declared = @["_a/" & cssName, "sitemap.xml"]
  var rendered = 0
  var pages: seq[string]       # every page this pack rendered: the publisher
                               # overwrites the ones the store already holds
  let routes = routesAffectedBy(root, delta)
  for route in routes:
    let (status, body, _) = renderRoute(root, route)
    if status != 200:
      echo "  ! " & route & " (status " & $status & ")"
      continue
    writeCleanUrl(route, body)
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
  let touched = sitemapFilesOf(root, routes)
  writeSitemapFiles(files, touched)
  for f in touched: declared.add f
  ensureDir(OutputDir / "_pack")
  writeFile(OutputDir / "_pack" / "declared-globals.txt", declared.join("\n") & "\n")
  writeFile(OutputDir / "_pack" / "pages.txt", pages.join("\n") & "\n")
  echo $(%*{"chain": delta.chain, "routes": routes.len, "rendered": rendered,
            "sitemapFiles": touched.len, "declaredGlobals": declared.len})

when isMainModule:
  let args = commandLineParams()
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
