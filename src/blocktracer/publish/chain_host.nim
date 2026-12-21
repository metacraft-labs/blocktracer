## Where chain data may be produced and published (SEC-962).
##
## Publishing chain data depends on three things that exist only on Linux: the capture
## runtime, the pinned-release set the ingest re-derives source bundles from, and the
## container scan's view of what that runtime wrote. A build for any other platform
## therefore refuses to ingest or publish chain data, with a message that says so. It
## never publishes without the scan or without the re-derivation instead.
##
## The site's other tools (the static export, the client SDK, the selftests) are not
## affected: only the two command-line entry points that put chain data into a store
## consult this.
##
## `-d:btSimulateNonLinux` builds the refusing form on Linux, so a test can drive it
## where the real other-platform build cannot run. It can only take publishing AWAY.

import std/os

const chainDataHost* = defined(linux) and not defined(btSimulateNonLinux)
  ## True when this build may ingest and publish chain data.

const ExitChainDataUnsupported* = 2
  ## The status a refusing build exits with (a usage-class error: nothing was read).

proc chainDataRefusal*(tool: string): string =
  ## The message a refusing build prints, naming the tool and the reason.
  tool & ": chain data is ingested and published only by Linux builds. This build " &
    "(" & hostOS & ") has no capture runtime and no pinned-release set, so it cannot " &
    "re-derive source bundles or judge containers the way a publish must; it refuses " &
    "instead of publishing without them. Run it on a Linux host."

proc treeCarriesChainData*(tree: string): bool =
  ## True when a site tree holds any chain under `d/` (the published chain data).
  let d = tree / "d"
  if not dirExists(d): return false
  for kind, _ in walkDir(d):
    if kind in {pcDir, pcLinkToDir}: return true
  false
