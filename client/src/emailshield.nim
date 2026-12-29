## Pages must not contain text an edge "email obfuscator" mistakes for an address.
##
## Cloudflare's Email Address Obfuscation (Scrape Shield) rewrites every HTML response
## that contains something shaped like `local@domain.tld`: the text becomes an
## `<a class="__cf_email__" data-cfemail="…">[email protected]</a>` link with a key
## that changes on EVERY response, and a decoder script is injected. Package
## specifications are exactly that shape — `npm:@aztec-labs/protocol-contracts@6.0.0`
## — so a debug page read "Published by npm:@aztec-labs/[email protected]",
## and the served bytes stopped matching the published object, which is what a
## byte-exact post-publish verification compares (2026-12-19, testnet cutover T3).
##
## So the page never carries the literal shape: the `@` of every address-shaped run
## is written as the character reference `&#64;`. A browser shows `@` exactly as
## before; the obfuscator has no literal address to match. The page's bytes then do
## not depend on the zone setting.
##
## Inside `<script>` and `<style>` nothing is changed: character references are NOT
## decoded there, so `&#64;` would change what the script or stylesheet sees.

import std/strutils

const
  LocalChars = {'A'..'Z', 'a'..'z', '0'..'9', '.', '_', '%', '+', '-'}
  DomainChars = {'A'..'Z', 'a'..'z', '0'..'9', '-'}

func addressShapedAt(s: string, at: int): bool =
  ## True when the `@` at `at` sits between a local part and a dotted domain —
  ## the loosest form an obfuscator matches (`contracts@6.0.0` counts: the "domain"
  ## need not be a real one).
  if at <= 0 or s[at - 1] notin LocalChars: return false
  var i = at + 1
  var labels = 0
  while true:
    let start = i
    while i < s.len and s[i] in DomainChars: inc i
    if i == start: return false
    inc labels
    if i < s.len and s[i] == '.' and i + 1 < s.len and s[i + 1] in DomainChars:
      inc i
    else:
      break
  labels >= 2

func rawTextEnd(s: string, start: int, tag: string): int =
  ## Index just past the `</tag>` closing the raw-text element opened before `start`,
  ## or s.len when it is never closed.
  let close = s.toLowerAscii.find("</" & tag, start)
  if close < 0: return s.len
  let gt = s.find('>', close)
  if gt < 0: s.len else: gt + 1

func shieldEmailLike*(html: string): string =
  ## `html` with the `@` of every address-shaped run (outside `<script>` and
  ## `<style>`) written as `&#64;`. Everything else is byte-for-byte unchanged.
  result = newStringOfCap(html.len + 16)
  let lower = html.toLowerAscii
  var i = 0
  while i < html.len:
    let c = html[i]
    if c == '<':
      var raw = ""
      if lower.continuesWith("<script", i): raw = "script"
      elif lower.continuesWith("<style", i): raw = "style"
      if raw.len > 0:
        let stop = rawTextEnd(html, i + 1, raw)
        result.add html[i ..< stop]
        i = stop
        continue
    if c == '@' and addressShapedAt(html, i):
      result.add "&#64;"
    else:
      result.add c
    inc i

func hasAddressShapedText*(html: string): bool =
  ## The check a post-render test makes: does any address-shaped run survive outside
  ## `<script>`/`<style>`? (What an edge obfuscator would rewrite.)
  shieldEmailLike(html) != html
