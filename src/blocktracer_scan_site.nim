## `blocktracer-scan-site` — the publish's scan over a whole built site (SEC-962).
##
## A deploy that uploads a built site as a whole (Cloudflare Pages: the output of
## `nix build .#default`) never runs `blocktracer-publish`, so the scan that publish
## runs before every switch (`verify/publish_scan`) would not run for it. This runs the
## SAME scan, over the committed private-path patterns and upstream allow-list compiled
## into it, over every key the site serves: each trace container, each trace directory
## and each transaction-facts object. Such a deploy replaces the whole site, so the site
## is the whole origin: the scan reads the tree and an empty store, never a live one.
##
## Usage:
##   blocktracer-scan-site --tree DIR
##
## Exit 0: the scan passed. Exit 1: findings, one per line on stderr. Exit 2: usage.
## Nothing on the command line replaces the patterns or the allow-list.

import std/[algorithm, os, parseopt, sequtils, sets, strutils, tempfiles]
import blocktracer/publish/objectstore
import blocktracer/verify/publish_scan

proc siteKeys*(tree: string): seq[string] =
  ## Every file of `tree`, as a served key: the scan picks its containers, trace
  ## directories and facts objects from these, as it does from a publish's keys.
  for f in walkDirRec(tree, relative = true):
    result.add f.replace('\\', '/')
  result.sort()

proc scanSite*(tree: string): seq[string] =
  ## The findings of the publish's scan over the whole site `tree`, read with an empty
  ## store (the site is the whole origin). `[]` passes.
  let empty = createTempDir("bt-scan-site-", "")
  defer: removeDir empty
  servedContainerFindings(newLocalObjectStore(empty), tree, siteKeys(tree),
                          publishScanInputs(), initHashSet[string]())

proc main() =
  var tree = ""
  var pending = ""
  for kind, key, val in getopt():
    case kind
    of cmdLongOption, cmdShortOption:
      if key != "tree":
        stderr.writeLine "blocktracer-scan-site: unknown option --" & key
        quit 2
      if val.len > 0: tree = val else: pending = key
    of cmdArgument:
      if pending.len > 0: tree = key; pending = ""
      else:
        stderr.writeLine "blocktracer-scan-site: unexpected argument " & key
        quit 2
    of cmdEnd: discard
  if tree.len == 0 or not dirExists(tree):
    stderr.writeLine "usage: blocktracer-scan-site --tree DIR"
    quit 2
  let keys = siteKeys(tree)
  let containers = keys.countIt(it.endsWith(".ct"))
  let findings = scanSite(tree)
  if findings.len > 0:
    var byContainer = initHashSet[string]()
    for f in findings: byContainer.incl f.split(": ")[0]
    stderr.writeLine "site scan FAILED over " & $containers & " container(s): " &
      $findings.len & " finding(s) in " & $byContainer.len & " object(s):"
    for f in findings: stderr.writeLine "  " & f
    quit 1
  echo "site scan passed: ", containers, " container(s), ", keys.len, " key(s)"

when isMainModule:
  main()
