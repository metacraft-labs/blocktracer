## The version of the container-scan checker, shared by the checker and the publisher
## that accepts its verdict (SEC-962).
##
## `tools/chain/check-served-trees.mjs` writes a verdict stating the version of the
## served-trees helper (`blocktracer_served_trees`) that reached it, and
## `blocktracer-publish` accepts a verdict only from the EXACT checker it was built
## with: the same served-trees rules (`ServedTreesVersion`), the same container rules
## (`ContainerScanVersion`), the same pinned trace-format library (`TraceFormatSrc`,
## the store path both builds are handed; `config.nims` defines it from
## `$CT_TRACE_FORMAT_NIM_SRC`), the same source-display table, under the committed
## private-path patterns and upstream allow-list (`checkerVersionUnder`). A verdict from
## an older or newer checker, or from a checker built against another decoder or table, is
## refused by name.
##
## Decoder-free, so the publisher can import it without the trace-format library.

import std/os
import ../chain/source_display

const ContainerScanVersion* = "container-scan/10"
  ## Part of every cache key a caller derives from this module's verdict: a change
  ## to what is decoded or how it is judged changes this, so no verdict reached by
  ## an older rule is reused (`verify/container_scan`'s rules). `/2`: variable values are decoded and judged. `/3`:
  ## every variable and call argument that is not a recorder register, the
  ## variable-name and type tables, calls at an address that maps to no class,
  ## and withheld function names in events are judged too. `/7`: `meta.dat`'s
  ## strings and every member's stored bytes are matched against the private-path
  ## patterns, and a path-table entry an upstream allow-list entry lists is marked
  ## excusable rather than reported outright. `/8`: an excusable text carries EVERY
  ## allow-list entry that lists it (`excuseGroups`), not only the first. `/9`: a call whose
  ## contract address is not one text is refused. `/10`: a source file no step stands in
  ## passes when a shown class's published bundle holds it and the container carries
  ## nothing else of it (`shownWithoutStep`).

const ServedTreesVersion* = "served-trees/15"
  ## /8: above both lines it joins, so no verdict cached by either is reused: the
  ## private-path checks (/7) and the per-transaction withholding (/4 on its own line).
  ## A transaction the served generation withholds is judged with every class
  ## withheld, and no allow-listed upstream path excuses anything in its containers.
  ## /9: a text listed by several entries is excused by any one whose class the served
  ## facts resolve (`chooseExcusing`), all other conditions holding for every chosen
  ## entry; the verdict's `excuse` is per text.
  ## /10: a trace's position stream, call trace and instruction listing are judged too, by
  ## the private-path patterns and by the decision for each class (`alreadyServed`).
  ## /11: where source is withheld they hold only the members their writers write; their
  ## bytes are matched, one that is not plain JSON is refused, and so is a link under `t/`.
  ## /12: a source bundle of a withheld class that cannot be read, or carries no sources, is
  ## refused, in either tree, and so are facts whose replay has a form the rule does not know.
  ## A transaction that its facts withhold is judged with every class withheld. A call frame's
  ## address, a refused artifact's class, the list of state entries and a state's trace version
  ## are refused in a form the rule does not know.
  ## /13: a folder of either tree that cannot be listed is refused by its name.
  ## /14: a cached verdict is kept under everything it was reached from (`subjectDigest`), so
  ## none kept under less is reused.
  ## /15: the files of the bundles are part of the subject (`BundleFiles`), a shown class's and a
  ## withheld one's.
const TraceFormatSrc* {.strdefine.} = ""
  ## The pinned library's source path the build was handed (its store path names
  ## its content), part of the checker version.
  ## The Nim libraries it is built with (nim-stew, nim-results and nim-unittest2, which
  ## `flake.nix` pins) are not in it: whoever moves one of these pins raises
  ## `ContainerScanVersion` by hand.
const CheckerVersion* = ServedTreesVersion & "+" & ContainerScanVersion & "+" &
  TraceFormatSrc.extractFilename

proc checkerVersionUnder*(patternsSha256, allowlistSha256: string): string =
  ## The full version a verdict states: `CheckerVersion` under the patterns and the
  ## allow-list it ran with, and the source-display table it was built with (their sha256,
  ## first 16 hex digits each). The served-trees helper states it, and it is part of its
  ## verdict cache's key.
  CheckerVersion & "+patterns:" & patternsSha256[0 ..< min(16, patternsSha256.len)] &
    "+allow:" & allowlistSha256[0 ..< min(16, allowlistSha256.len)] &
    "+display:" & sourceDisplayDigest()[0 ..< 16]
