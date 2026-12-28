## Test helper: what an exporter's output says about its hydration bundle.
##
## Shared by the whole-site and the render-pack suites, so both are held to the same
## rule: a page names a script that exists in the same output, and that script's name is
## the hash of its own bytes. The hash is taken here and not by the exporter's code.

import std/[os, strutils, sha1]

proc bundleNameOf*(bytes: string): string =
  ($secureHash(bytes)).toLowerAscii[0 ..< 16] & ".js"

proc bundleUrlsIn*(html: string): seq[string] =
  ## Every `/_a/*.js` a script tag of this page names.
  const open = "src=\"/_a/"
  var i = html.find("<script")
  while i >= 0:
    let tagEnd = html.find('>', i)
    let tag = html[i ..< (if tagEnd < 0: html.len else: tagEnd)]
    let at = tag.find(open)
    if at >= 0:
      let start = at + "src=\"".len
      let url = tag[start ..< tag.find('"', start)]
      if url.endsWith(".js"): result.add url
    i = html.find("<script", i + 1)

proc bundleProblem*(output, page: string): string =
  ## `""` when `page` names exactly one bundle, `output` holds it, and its name is the
  ## hash of its bytes; otherwise what is wrong.
  let urls = bundleUrlsIn(readFile(output / page))
  if urls.len != 1: return page & " names " & $urls.len & " hydration bundles"
  let file = output / urls[0].strip(chars = {'/'})
  if not fileExists(file): return page & " names " & urls[0] & ", which is not in the output"
  let own = bundleNameOf(readFile(file))
  if extractFilename(file) != own: return urls[0] & " holds the bytes of " & own

proc isDebuggerPage*(html: string): bool =
  ## Whether the page is the debugger shell, which is the one that hydrates. Read from
  ## the `<html>` tag, never from the script tag: a shell that lost its script is found.
  let i = html.find("<html")
  if i < 0: return false
  let e = html.find('>', i)
  "data-register=\"debugger\"" in html[i ..< (if e < 0: html.len else: e)]

proc debuggerPages*(output: string): seq[string] =
  ## Output-relative paths of the pages that must hydrate.
  for f in walkDirRec(output):
    if f.endsWith(".html") and isDebuggerPage(readFile(f)): result.add relativePath(f, output)

proc hydrationProblems*(output: string): seq[string] =
  ## Every page of `output` that breaks the rule: a debugger page without exactly one
  ## bundle that is present under its own hash, any other page that names one, and any
  ## page that still names the old fixed address.
  for f in walkDirRec(output):
    if not f.endsWith(".html"): continue
    let page = relativePath(f, output)
    let html = readFile(f)
    if "src=\"/assets/hydrate.js\"" in html: result.add page & " names the old fixed address"
    if isDebuggerPage(html):
      let p = bundleProblem(output, page)
      if p.len > 0: result.add p
    elif bundleUrlsIn(html).len > 0:
      result.add page & " is not a debugger page and names a hydration bundle"

proc pagesNamingABundle*(output: string): seq[string] =
  ## Output-relative paths of the pages that name one.
  for f in walkDirRec(output):
    if f.endsWith(".html") and bundleUrlsIn(readFile(f)).len > 0:
      result.add relativePath(f, output)

proc bundleFiles*(output: string): seq[string] =
  ## The names of the bundles the output holds.
  for kind, f in walkDir(output / "_a"):
    if kind == pcFile and f.endsWith(".js"): result.add extractFilename(f)
