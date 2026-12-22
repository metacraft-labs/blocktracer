## The sitemap's XML: the per-file `<urlset>` and the `<sitemapindex>` over the
## files (https://www.sitemaps.org/protocol.html).
##
## These are the one hand-built markup the static export writes outside the
## `ui:` DSL, so the two rules a DSL would otherwise keep are kept here:
##
## * **Every `<loc>` value is XML-escaped** (`xmlEscape`): `&`, `<`, `>`, `"`
##   and `'` are written as the five predefined entities (XML 1.0 §4.6), which
##   the sitemap protocol requires of a URL ("Entity Escaping"). A site domain
##   carrying any of them is therefore written correctly rather than
##   producing a document that does not parse.
## * **Every route segment is within the alphabet routes are built from**
##   (`requireSitemapPath`). A route is `/` or `/seg/seg/…`, and each segment
##   is a chain slug, a literal route word, a decimal cursor or segment range
##   (`10-20`), or an identifier in its KEY form, whose alphabets are declared
##   in `tools/chain/identifier-encodings.json`: hex with its `0x` prefix,
##   base58, bech32 and bech32m with their prefixes, ss58, decimal, and
##   base64url (`-`, `_`, `=`). Their union is ASCII letters, digits, `-`, `_`
##   and `=`. A route with any other byte — or an empty segment — is refused by
##   name with a `ValueError`, failing the export, rather than written or
##   silently dropped. Escaping alone would publish such a URL; refusing it
##   reports the producer that made it.
##
## Kept in its own module, with no dependency on the data plane, so the rules
## are testable without an export (`client/tests/test_island_escape.nim`).

import std/strutils

const
  RouteSegmentChars* = {'A' .. 'Z', 'a' .. 'z', '0' .. '9', '-', '_', '='}
    ## The bytes a route segment may carry: the union of the identifier key-form
    ## alphabets, the chain slugs and the literal route words. See the module
    ## comment for where each comes from.
  SitemapFileChars = RouteSegmentChars + {'.'}
    ## A sitemap FILE path additionally carries its `.xml` extension.

proc xmlEscape*(s: string): string =
  ## `s` with the five XML special characters written as the predefined
  ## entities (XML 1.0 §4.6), so it is safe as element text or a quoted
  ## attribute value. The one escaping routine for the sitemap.
  result = newStringOfCap(s.len)
  for c in s:
    case c
    of '&': result.add "&amp;"
    of '<': result.add "&lt;"
    of '>': result.add "&gt;"
    of '"': result.add "&quot;"
    of '\'': result.add "&apos;"
    else: result.add c

proc requirePathIn(path, what: string, allowed: set[char]) =
  ## Refuse `path` unless it is `/` or `/` followed by non-empty segments drawn
  ## from `allowed`. The message names the path and the offending byte.
  if path == "/": return
  if not path.startsWith("/"):
    raise newException(ValueError,
      what & " '" & path & "' does not start with '/'; the sitemap refuses it")
  for seg in path[1 .. ^1].split('/'):
    if seg.len == 0:
      raise newException(ValueError,
        what & " '" & path & "' has an empty segment; the sitemap refuses it")
    for c in seg:
      if c notin allowed:
        raise newException(ValueError,
          what & " '" & path & "' carries the byte 0x" & toHex(ord(c), 2) &
          " outside the route alphabet (ASCII letters, digits, '-', '_', '='); " &
          "the sitemap refuses it rather than publishing or dropping it")

proc requireSitemapPath*(route: string) =
  ## Refuse a route outside the route alphabet. See the module comment.
  requirePathIn(route, "route", RouteSegmentChars)

proc locElement(domain, path: string): string =
  "<loc>" & xmlEscape(domain & path) & "</loc>"

proc urlsetXml*(domain: string, routes: seq[string]): string =
  ## One sitemap file: a `<url><loc>` per route, under `domain`.
  result = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
  result.add "<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n"
  for route in routes:
    requireSitemapPath(route)
    result.add "  <url>" & locElement(domain, route) & "</url>\n"
  result.add "</urlset>\n"

proc sitemapIndexXml*(domain: string, files: seq[string]): string =
  ## The sitemap index: a `<sitemap><loc>` per file, each file a path relative
  ## to the site root (`sitemap/<chain>/e0.xml`).
  result = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
  result.add "<sitemapindex xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n"
  for file in files:
    requirePathIn("/" & file, "sitemap file", SitemapFileChars)
    result.add "  <sitemap>" & locElement(domain, "/" & file) & "</sitemap>\n"
  result.add "</sitemapindex>\n"
