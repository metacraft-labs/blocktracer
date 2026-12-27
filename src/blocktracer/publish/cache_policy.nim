## The `Cache-Control` a published object is served with, by its key: the mutable rows of
## Publishing-And-Caching §4, the row of an address segment, and `idx/**/meta.json` as an index pointer. Every write of
## every store takes the header from here, so a pointer moved by a conditional put carries
## the same one as a page in a batch.
##
## TWO IMMUTABLE ROWS ARE SENT, both for names that carry a content hash: an address segment
## and a release asset under `_a/`. The table
## gives a year to other classes whose bytes can still change under the same key (a block object
## is superseded, a transaction included again keeps its hash), so a key of those classes, like
## one that no row names, gets no header and the edge's own rule applies.
import std/strutils
import ../contract/shards

const
  pointerCacheControl* = "public, max-age=0, s-maxage=5, stale-while-revalidate=60"
    ## The chain's generation pointer and the index pointers.
  sourcePointerCacheControl* = "public, max-age=60, s-maxage=60, stale-while-revalidate=3600"
    ## `src/{chain}/{codeHash}/current.json`.
  shortCacheControl* = "public, max-age=300, stale-while-revalidate=86400"
    ## Labels, the chain registry, the sitemap and its parts.
  pageCacheControl* = "public, max-age=60, stale-while-revalidate=600"
    ## Every HTML page.
  sitemapCacheControl* = shortCacheControl
  immutableCacheControl* = "public, max-age=31536000, immutable"
    ## A key that other bytes can never take.

func isReleaseAssetName(parts: seq[string]): bool =
  ## `_a/<16 hex>.<ext>` (the stylesheet, the page's script) and `_a/<16 hex>/<file>` (the
  ## replay engine: files that import each other share one directory, named by the hash of
  ## all of them). Any other name under `_a/` says nothing about its bytes.
  if parts.len < 2 or parts[0] != "_a": return false
  let name = parts[1]
  if name.len < 16: return false
  for c in name[0 ..< 16]:
    if c notin {'0'..'9', 'a'..'f'}: return false
  if parts.len == 2: name.len > 17 and name[16] == '.'
  else: name.len == 16 and "" notin parts and ".." notin parts and "." notin parts

func cacheControlFor*(key: string): string =
  ## "" = no header.
  let k = key.replace('\\', '/')
  let p = k.split('/')
  if p.len == 3 and p[0] == "d" and p[2] == "current.json": pointerCacheControl
  elif p[0] == "idx" and p.len >= 3 and p[^1] in ["current.json", "meta.json"]:
    # `meta.json` is what names an index's shards in the layout written today, and it is
    # rewritten in place: the index pointer under its older name.
    pointerCacheControl
  elif p.len == 4 and p[0] == "src" and p[3] == "current.json": sourcePointerCacheControl
  elif p.len >= 4 and p[0] == "d" and p[2] == "labels": shortCacheControl
  elif p.len >= 5 and p[0] == "d" and p[2] == "seg" and k.endsWith(".json"):
    # Under a name of the older form, by range alone, the object can be behind the chain's
    # history, so no cache keeps it long.
    if addressSegmentName(k).digest.len > 0: immutableCacheControl else: shortCacheControl
  elif p.len == 2 and p[0] == "registry" and p[1].startsWith("chains.v") and
       p[1].endsWith(".json"): shortCacheControl
  elif k == "sitemap.xml" or (p[0] == "sitemap" and p.len > 1 and k.endsWith(".xml")): sitemapCacheControl
  elif isReleaseAssetName(p): immutableCacheControl
  elif k.endsWith(".html") and p[0] notin ["d", "t", "idx", "src"]: pageCacheControl
  else: ""
