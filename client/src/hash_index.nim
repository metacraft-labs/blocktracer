## The global hash index (Search-And-Routing §5): its entries, its writer, and the
## opening's rebuild of one chain's entries over the stored index.
##
## Moved out of `static_export.nim` verbatim, so the whole-site release and the
## opening's rebuild write through one function, and so a test can import it.

import std/[os, strutils, algorithm, sets, tables, json]
import blocktracer/contract/hashshard
import blocktracer/contract/identifier_encoding
import blocktracer/contract/sha256
import ssr
import reader

proc hashEntries*(root: DataRoot, routes: seq[string]): seq[HashEntry] =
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


proc writeGlobalHashIndex*(outDir: string, entries: seq[HashEntry]) =
  ## The whole-site index over `entries`, written under `outDir/idx/hash/`. A release
  ## calls it through `buildGlobalHashIndex`; the opening's rebuild
  ## (`rebuildHashIndexFor`) calls it with the stored entries of every other chain
  ## plus the opening chain's own, so both write byte-for-byte the same format.
  ##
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
      createDir(parentDir(outDir / rel))
      writeFile(outDir / rel, bytes)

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
  writeFile(outDir / "idx" / "hash" / "meta.json", pretty(meta))
  echo "  + global hash index: " & $hexEntries.len & " entries over " &
    $prefixes.len & " shards (v" & HashIndexVersion & ", prefixLen " &
    $HashShardPrefixLen & ", largest " & $largest & " B)"
  if needV2:
    echo "  + global hash index: " & $entries.len & " entries over " &
      $v2prefixes.len & " shards (v" & HashIndexVersionAll & ", all encodings, " &
      "largest " & $v2largest & " B) — published alongside v" & HashIndexVersion &
      " per Publishing-And-Caching §6.1"

# ── THE LAYERS CONTINUOUS PUBLISHES ADD (S2) ────────────────────────────────

const LayerFoldRatio* = 4
  ## A new layer takes in every earlier layer of its chain that is less than this many times
  ## its own size. Each layer that stays is then at least four times the next newer one, so
  ## their number grows with the logarithm of the entries and not with the number of publishes:
  ## a search asks one request per layer that holds its prefix.

type StoredLayer = tuple[ok: bool, entries: seq[HashEntry]]

proc layerDir(parts: seq[tuple[prefix, bytes: string]]): string =
  ## A layer's directory, named by its content: every part's prefix and SHA-256, in order.
  var content = ""
  for (prefix, bytes) in parts: content.add prefix & " " & sha256Hex(bytes) & "\n"
  "d-" & sha256Hex(content)[0 ..< 32]

proc readLayer(verDir: string, layer: JsonNode): StoredLayer =
  ## The entries of a layer from `verDir`, or `ok = false` when it is not there whole. The name of
  ## the directory is the test (`layerDir`): a part whose bytes are damaged can still decode, and
  ## folding it would drop its entries for good.
  if layer{"dir"}.getStr.len == 0: return
  var parts: seq[tuple[prefix, bytes: string]]
  for s in layer{"shards"}.getElems:
    let p = verDir / layer{"dir"}.getStr / s.getStr & ".bin"
    if not fileExists(p): return
    let bytes = readFile(p)
    parts.add (s.getStr, bytes)
    let dec = decodeHashShard(bytes)
    if dec.err.len > 0: return
    result.entries.add dec.entries
  result.ok = layerDir(parts) == layer{"dir"}.getStr

proc addIndexLayer*(outDir, dataDir, chain: string, meta: JsonNode,
                    entries: seq[HashEntry]): seq[string] =
  ## Add `entries`, all of `chain`, to the stored index that `meta` describes: write the layer
  ## under `outDir/idx/hash/`, change `meta` to name it, and return the keys written.
  ##
  ## NO STORED OBJECT IS EVER REWRITTEN. A layer's directory is named by its content, `d-` and
  ## the first 32 hex digits of a SHA-256, so other bytes always have another name. That is what
  ## lets every cache keep these objects for a year; only `meta.json` changes in place.
  ##
  ## FOLDING. `dataDir` holds the layers this chain published before. The new layer takes in the
  ## smaller ones (`LayerFoldRatio`), and `meta` names it in their place. Their objects stay in the
  ## store for readers that still hold the previous `meta.json`. A layer of another chain, one
  ## that names no chain, and one that `dataDir` does not hold whole stay as they are: a layer is a
  ## set of entries, so leaving one out of a fold loses nothing.
  let prefixLen = meta["prefixLen"].getInt
  var keys: seq[string]
  for e in entries:
    if e.chain != chain:
      raise newException(ValueError, "a new index entry names chain '" & e.chain & "', not '" & chain & "'")

  proc layerFor(node: JsonNode, ver: string, fresh: seq[HashEntry]): JsonNode =
    let verDir = dataDir / "idx" / "hash" / ver
    var all: seq[HashEntry]
    var seen = initHashSet[string]()
    proc take(es: seq[HashEntry]) =
      for e in es:
        let k = e.encoding & "|" & e.identifier & "|" & e.chain & "|" & $e.kind
        if not seen.containsOrIncl(k): all.add e
    take fresh
    var kept = node{"deltas"}.getElems
    # Newest first, and again from the newest whenever the layer grew: what it did not take in
    # before may be small beside it now.
    var i = kept.high
    while i >= 0:
      let old = kept[i]
      if old{"chain"}.getStr == chain and old{"entryCount"}.getInt < LayerFoldRatio * all.len:
        let stored = readLayer(verDir, old)
        if stored.ok:
          take stored.entries
          kept.delete i
          i = kept.high
          continue
      dec i
    var byPrefix = initTable[string, seq[HashEntry]]()
    for e in all:
      byPrefix.mgetOrPut(hashPrefix(e.encoding, e.identifier, prefixLen), @[]).add e
    var prefixes: seq[string]
    for p in byPrefix.keys: prefixes.add p
    prefixes.sort()
    var shards: seq[tuple[prefix, bytes: string]]
    for p in prefixes: shards.add (p, encodeHashShard(byPrefix[p], prefixLen))
    let dir = layerDir(shards)
    var names = newJArray()
    for (p, bytes) in shards:
      let rel = "idx/hash/" & ver & "/" & dir & "/" & p & ".bin"
      createDir(parentDir(outDir / rel))
      writeFile(outDir / rel, bytes)
      keys.add rel
      names.add %p
    result = newJArray()
    for k in kept:
      if k{"dir"}.getStr != dir: result.add k      # a re-run replaces its own layer
    result.add %*{"dir": dir, "chain": chain, "entryCount": all.len, "shards": names}

  var hexEntries: seq[HashEntry]
  for e in entries:
    if e.encoding == HashIndexLegacyEncoding: hexEntries.add e
  let v1 = meta{"indexVersion"}.getStr(HashIndexVersion)
  if hexEntries.len > 0:
    meta["deltas"] = layerFor(meta, v1, hexEntries)
  for v in meta{"versions"}.getElems:
    let ver = v{"version"}.getStr
    if ver == v1:
      if hexEntries.len > 0: v["deltas"] = meta["deltas"]
    elif entries.len > 0:
      v["deltas"] = layerFor(v, ver, entries)
  createDir(outDir / "idx" / "hash")
  writeFile(outDir / "idx" / "hash" / "meta.json", pretty(meta))
  keys.add "idx/hash/meta.json"
  keys

proc buildGlobalHashIndex*(outDir: string, root: DataRoot, routes: seq[string]) =
  ## The release's index: every chain's entries, from the routes the site publishes.
  writeGlobalHashIndex(outDir, hashEntries(root, routes))

# ── THE OPENING'S REBUILD OF ONE CHAIN (site-publish.md §5, decided 2026-12-16) ──
#
# The opening replaces a chain's generation, and the stored index still holds the
# retired generation's hashes for it, whose pages are deleted (D10). A delta layer
# over them would answer prefix searches with hashes whose pages are gone. So the
# opening rewrites the index: every OTHER chain's entries exactly as stored (base
# AND every delta layer, folded, as a release folds them), this chain's replaced by
# the new generation's, written by `writeGlobalHashIndex` — the release's writer —
# with no deltas left in the descriptor.

type
  StoredIndex* = object
    version*: string            ## the version read: "2" when published, else "1"
    entries*: seq[HashEntry]
    shardsRead*: int

proc readStoredIndex*(storeDir: string): StoredIndex =
  ## Every entry the stored index holds, from `storeDir/idx/hash/` (a mirror of the
  ## store's keys): the most complete published version, its base shards and every
  ## delta layer. A shard the descriptor names that is missing or does not decode
  ## RAISES: a rebuild over a partial read would drop another chain's entries.
  let metaPath = storeDir / "idx" / "hash" / "meta.json"
  if not fileExists(metaPath):
    raise newException(IOError, "no stored hash index at " & metaPath)
  let meta = parseJson(readFile(metaPath))
  var node = meta
  result.version = meta{"indexVersion"}.getStr(HashIndexVersion)
  if meta{"versions"} != nil:
    for v in meta["versions"]:
      if v{"version"}.getStr == HashIndexVersionAll:
        node = v
        result.version = HashIndexVersionAll
  var paths: seq[string]
  for s in node{"shards"}.getElems:
    paths.add "idx" / "hash" / result.version / s.getStr & ".bin"
  for d in node{"deltas"}.getElems:
    for s in d{"shards"}.getElems:
      paths.add "idx" / "hash" / result.version / d{"dir"}.getStr / s.getStr & ".bin"
  var seen = initHashSet[string]()
  for rel in paths:
    let p = storeDir / rel
    if not fileExists(p):
      raise newException(IOError, "the stored index names " & rel & ", which is not in " & storeDir)
    let dec = decodeHashShard(readFile(p))
    if dec.err.len > 0:
      raise newException(ValueError, rel & ": " & dec.err)
    inc result.shardsRead
    for e in dec.entries:
      let k = e.encoding & "|" & e.identifier & "|" & e.chain & "|" & $e.kind
      if k notin seen:
        seen.incl k
        result.entries.add e

proc replaceChainEntries*(stored: seq[HashEntry], chain: string,
                          fresh: seq[HashEntry]): seq[HashEntry] =
  ## Every stored entry of another chain, then `fresh`. RAISES if `fresh` names any
  ## other chain: the rebuild may only change the chain it was asked to.
  for e in fresh:
    if e.chain != chain:
      raise newException(ValueError, "a fresh entry names chain '" & e.chain &
        "', not '" & chain & "'")
  for e in stored:
    if e.chain != chain: result.add e
  result.add fresh

proc rebuildHashIndexFor*(outDir, chain: string, root: DataRoot, routes: seq[string],
                          storeDir: string): tuple[kept, removed, added: int] =
  ## Write the rebuilt index under `outDir/idx/hash/` and return the counts.
  let stored = readStoredIndex(storeDir)
  var fresh: seq[string]
  for r in routes:
    if r.startsWith("/" & chain & "/"): fresh.add r
  let freshEntries = hashEntries(root, fresh)
  if freshEntries.len == 0:
    raise newException(ValueError, "the data for '" & chain & "' yields no hash-index " &
      "entries; refusing to remove the chain from the index")
  for e in stored.entries:
    if e.chain == chain: inc result.removed
  let entries = replaceChainEntries(stored.entries, chain, freshEntries)
  result.kept = entries.len - freshEntries.len
  result.added = freshEntries.len
  writeGlobalHashIndex(outDir, entries)
