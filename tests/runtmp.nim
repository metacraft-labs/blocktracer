## One temporary directory per test-suite RUN, shared by every case of that run.
##
## The suites used to build their trees under a FIXED path such as
## `getTempDir()/blocktracer-test`. Every run on a host shared it, so two runs at
## once deleted and rewrote each other's trees, and each run left its trees behind.
## `testRunDir` creates a fresh directory under `$TMPDIR` with `createTempDir`
## (https://nim-lang.org/docs/tempfiles.html#createTempDir%2Cstring%2Cstring%2Cstring)
## the first time it is called, returns that same directory for the rest of the run,
## and removes it when the process exits, a failing run included. Set
## `BT_KEEP_TEST_TMP=1` to keep it for inspection; its path is then printed.

import std/[os, tempfiles, exitprocs]

var runDir = ""

proc testRunDir*(prefix: string): string =
  ## This run's temporary directory, created under `$TMPDIR` on first use with
  ## `prefix` as its name's prefix. Later calls return the same directory whatever
  ## prefix they pass.
  if runDir.len == 0:
    runDir = createTempDir(prefix, "")
    let dir = runDir
    addExitProc(proc () =
      if getEnv("BT_KEEP_TEST_TMP") == "1":
        stderr.writeLine "BT_KEEP_TEST_TMP=1: kept " & dir
      else:
        try: removeDir(dir)
        except OSError as e: stderr.writeLine "could not remove " & dir & ": " & e.msg)
  runDir
