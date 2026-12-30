## `blocktracer-validate` — run the conformance validator over a static tree (M5b).
##
## Usage:
##   blocktracer-validate PATH [--pointer-targets DIR]
##
## Exits 0 when the tree conforms to the supported contract version, 1 with a
## list of conformance errors otherwise, and 2 on a usage error. Both the demo
## generator (M5c) and the real pipeline (M7 + M10) run this in CI.
##
## `--pointer-targets DIR` names a second, read-only tree that the data plane
## (`d/`, `idx/`, `t/`, `src/`) may be resolved against when PATH does not carry
## an object: the case of a tree rendered over another deployment's data, whose
## chain pointers name generations that are already published. Every object
## found there is checked exactly as if it were under PATH, and an object found
## in neither tree is a failure. It has no default: without it, every object
## must be under PATH.

import std/[os, strutils, times]
import blocktracer/validator
import blocktracer/contract/version

const Usage = "usage: blocktracer-validate PATH [--pointer-targets DIR]"

proc main() =
  # Hand-parsed rather than through `parseopt`, so the one option is accepted
  # only in its explicit two-word form with a value, and anything else is a
  # usage error rather than a positional argument read as a path.
  var root = ""
  var pointerTargets = ""
  var i = 1
  while i <= paramCount():
    let a = paramStr(i)
    if a == "--pointer-targets":
      if i == paramCount() or pointerTargets.len > 0:
        stderr.writeLine Usage
        quit 2
      pointerTargets = paramStr(i + 1)
      if pointerTargets.len == 0 or not dirExists(pointerTargets):
        stderr.writeLine "--pointer-targets: not a directory: " & pointerTargets
        quit 2
      i += 2
    elif a.startsWith("-") or root.len > 0:
      stderr.writeLine Usage
      quit 2
    else:
      root = a
      i += 1
  if root.len == 0:
    stderr.writeLine Usage
    quit 2
  if pointerTargets.len > 0:
    echo "pointer targets: data-plane objects absent from " & root &
      " are read from " & pointerTargets
  # Progress goes to stderr, every 50,000 objects and once at the end, so the
  # verdict lines and the exit codes below are unchanged.
  let started = epochTime()
  let rep = validateTreeRun(root, pointerTargets, progressEvery = 50_000)
  stderr.writeLine "checked " & $rep.objects & " objects in " &
    formatFloat(epochTime() - started, ffDecimal, 1) & " s"
  # ── WHAT WAS NOT LOOKED AT IS PRINTED AS LOUDLY AS WHAT WAS (CCP-6) ────────
  #
  # Printed BEFORE the verdict and on both paths, because a gap reported after an
  # "OK" is a gap nobody reads. It is not an error: its occupant today is the raw
  # container figures behind a pre-compressed object with no `brotli` on PATH, and
  # the remedy is to supply a decoder or to fetch with negotiation — never to
  # change the tree. The object AT REST was still verified exactly.
  if rep.notMeasured.len > 0:
    stderr.writeLine "NOT MEASURED: " & $rep.notMeasured.len &
      " check(s) could not be run. They are not counted as passed:"
    for f in rep.notMeasured:
      stderr.writeLine "  ? " & f.errorLine
  if rep.findings.len == 0:
    echo "OK: tree at " & root & " conforms to contract version " & $ContractVersion
    quit 0
  stderr.writeLine "FAIL: " & $rep.findings.len & " conformance error(s):"
  for f in rep.findings:
    stderr.writeLine "  - " & f.errorLine
  quit 1

main()
