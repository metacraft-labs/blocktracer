## A rendered page carries no text an edge email obfuscator would rewrite.
##
## Cloudflare's Email Address Obfuscation turned "npm:@aztec-labs/protocol-contracts@6.0.0"
## on a debug page into a per-response `__cf_email__` link, so the served bytes stopped
## matching the published object (testnet cutover T3, 2026-12-19). `emailshield` writes
## the `@` of such runs as `&#64;`. This test checks the RENDERED page with its own,
## independent scan in the obfuscator's shape, so it does not trust the code it tests.
##
##   nim c -r tests/test_email_shield.nim

import std/[strutils, re, os, osproc]
import ../src/components/layout
import ../src/components/emailshield
import isonim/ssr/renderer
import isonim/dsl/ui

var asserted, failed = 0
proc ck(label: string, cond: bool) =
  inc asserted
  if cond: echo "  ok    ", label
  else:
    inc failed
    echo "  FAIL  ", label

let cfShape = re"[A-Za-z0-9._%+\-]@[A-Za-z0-9\-]+\.[A-Za-z0-9\-]"
proc outsideRawText(html: string): string =
  ## The page minus `<script>…</script>` and `<style>…</style>`, which an obfuscator
  ## also leaves alone (and where the shield must not write).
  html.replacef(re"(?is)<(script|style)\b.*?</\1>", "")
proc obfuscatorWouldRewrite(html: string): bool = outsideRawText(html).contains(cfShape)

const Pkg = "npm:@aztec-labs/protocol-contracts@6.0.0 FeeJuice"
const Content = "<p class=\"reason\">Source code is shown. Published by " & Pkg & ". </p>" &
  "<pre>{\"origin\": \"" & Pkg & "\"}</pre>" &
  "<a data-origin=\"" & Pkg & "\" href=\"/x\">x</a>" &
  "<script>var s = 'contracts@6.0.0';</script><style>/* a@b.co */</style>"

echo "── a debug-shaped page through the real layouts ──"
for (name, page) in [("pageLayout", pageLayout("t", "d", Content)),
                     ("debugLayout", debugLayout("t", "d", Content))]:
  ck name & ": no address-shaped text survives outside script/style",
     not obfuscatorWouldRewrite(page)
  ck name & ": the package reads the same once character references are read",
     page.contains("protocol-contracts&#64;6.0.0 FeeJuice") and
     not page.contains("protocol-contracts@6.0.0 FeeJuice</p>")
  ck name & ": script and style bytes are untouched",
     page.contains("<script>var s = 'contracts@6.0.0';</script>") and
     page.contains("<style>/* a@b.co */</style>")

echo "── CONTROL: the same content without the shield is what the obfuscator rewrote ──"
let unshielded = "<!doctype html>\n" & renderToString(proc(): string =
  ui:
    tdiv:
      raw Content)
ck "the independent scan finds the address in the unshielded page",
   obfuscatorWouldRewrite(unshielded)

echo "── what is NOT an address is left alone ──"
ck "a scope `@aztec-labs/` (no local part) is unchanged",
   shieldEmailLike("npm:@aztec-labs/x") == "npm:@aztec-labs/x"
ck "an `@` with no dotted domain is unchanged", shieldEmailLike("a@b and @ c") == "a@b and @ c"
ck "everything but the `@` is byte-for-byte the input",
   shieldEmailLike(Content).replace("&#64;", "@") == Content

echo "── the tree patcher (tools/deploy/shield-pages.mjs) writes the same bytes ──"
block:
  let dir = getTempDir() / ("email-shield-" & $getCurrentProcessId())
  createDir(dir)
  let page = pageLayout("t", "d", Content)
  # The unshielded page, as a pre-shield render wrote it: undo exactly the shield's edit.
  writeFile(dir / "a.html", Content)
  writeFile(dir / "b.html", page.replace("&#64;", "@"))
  writeFile(dir / "list.txt", "a.html\nb.html\n")
  let tool = currentSourcePath().parentDir / ".." / ".." / "tools" / "deploy" / "shield-pages.mjs"
  let (o, code) = execCmdEx("node " & quoteShell(tool) & " " & quoteShell(dir) & " " & quoteShell(dir / "list.txt"))
  ck "the patcher ran (" & o.strip & ")", code == 0
  ck "…and its output is byte-identical to the Nim shield, for the fixture and a full page",
     readFile(dir / "a.html") == shieldEmailLike(Content) and readFile(dir / "b.html") == page
  removeDir(dir)

const Expected = 12
echo "\nassertion count: ", asserted, (if asserted == Expected: " (as declared)" else: "")
if asserted != Expected:
  echo "ASSERTION COUNT IS ", asserted, ", EXPECTED ", Expected
  quit 1
if failed > 0:
  echo "FAIL: ", failed
  quit 1
echo "OK"
