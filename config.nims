# Project-wide Nim configuration.
import std/strutils
switch("path", "$projectDir/src")

# THE PINNED TRACE-FORMAT LIBRARY (SEC-962): the shared container decoder
# (`src/blocktracer/verify/container_scan.nim`) that the publisher scans the
# containers it serves with, in process. `$CT_TRACE_FORMAT_NIM_SRC` is the flake's
# `codetracer-trace-format-nim` input and `$CT_NIM_EXTRA_PATHS` its requires
# (colon-joined); the dev shells, and the packages that compile the publisher, the
# ingest and the static export, set both.
# A build without them fails on `codetracer_ctfs/types`, never silently without the
# decoder. Read here because this file is the parent configuration of every project
# in the repository (src/, tests/, client/).
let traceFormatSrc = getEnv("CT_TRACE_FORMAT_NIM_SRC")
if traceFormatSrc.len > 0:
  switch("path", traceFormatSrc & "/src")
  # The checker version a verdict states and the publisher requires names this library
  # (`src/blocktracer/verify/checker_version.nim`), so every build is told which it is.
  switch("define", "TraceFormatSrc=" & traceFormatSrc)
  for p in getEnv("CT_NIM_EXTRA_PATHS").split(':'):
    if p.len > 0: switch("path", p)
switch("styleCheck", "hint")
when defined(release):
  switch("opt", "speed")
