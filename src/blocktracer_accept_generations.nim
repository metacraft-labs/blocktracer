## `blocktracer-accept-generations` — the one-time accepted-generations bootstrap
## (Rendering-And-Delivery §4.2b; `publish/accept_bootstrap.nim`).
##
## Usage:
##   blocktracer-accept-generations --tree DIR [--plan]
##   blocktracer-accept-generations --tree DIR --apply --log FILE
##       (--backend local --dest DIR | --backend s3 --bucket NAME [--endpoint URL] [--prefix P])
##
## `--tree DIR` is a LOCAL snapshot of the store. `--plan`, the default, reads only
## that tree and prints, per chain and generation, the validation result and the exact
## entries (with hashes) the record would get, and the head `current.json` would get.
## It writes nothing anywhere.
##
## `--apply` computes the same plan, prints it, and writes the entries of the
## generations that passed to the store named by `--backend`, through the publisher's
## append-only writer, then `current.json`'s `acceptedHead`. It needs `--log FILE`,
## where the plan and everything written are recorded. It refuses when a record
## already exists unless it equals the plan, and when the store's roots or pointer
## are not what the plan saw.
##
## Exit status: 0 the plan was printed (and, with --apply, written); 1 a refusal,
## including a tree the plan cannot be made over (no `d/`, no registry, a chain
## pointer that is missing or names no generation); 2 a usage error. A Nim command
## rather than a script because it runs the validator in full and writes through the
## publisher's one writer, both of which are Nim.

import std/[os, strutils, times]
import blocktracer/publish/objectstore
import blocktracer/publish/publisher
import blocktracer/publish/accept_bootstrap

const Usage = "usage: blocktracer-accept-generations --tree DIR [--plan | --apply " &
  "--log FILE (--backend local --dest DIR | --backend s3 --bucket NAME " &
  "[--endpoint URL] [--prefix P])]"

proc main() =
  var tree, backend, dest, bucket, endpoint, prefix, logPath = ""
  var apply, plan = false
  var i = 1
  while i <= paramCount():
    let a = paramStr(i)
    case a
    of "--plan": plan = true; inc i
    of "--apply": apply = true; inc i
    of "--tree", "--backend", "--dest", "--bucket", "--endpoint", "--prefix", "--log":
      if i == paramCount():
        stderr.writeLine Usage; quit 2
      let v = paramStr(i + 1)
      case a
      of "--tree": tree = v
      of "--backend": backend = v
      of "--dest": dest = v
      of "--bucket": bucket = v
      of "--endpoint": endpoint = v
      of "--prefix": prefix = v
      else: logPath = v
      i += 2
    else:
      stderr.writeLine Usage; quit 2
  if tree.len == 0 or not dirExists(tree) or (plan and apply):
    stderr.writeLine Usage; quit 2
  if not apply and (backend.len > 0 or logPath.len > 0):
    # --plan never touches a store, so a store named with it is a mistake to refuse.
    stderr.writeLine "error: --backend and --log are for --apply; --plan reads only --tree"
    quit 2
  # A tree the plan cannot be made over is a refusal, named, like every other one.
  var p: BootstrapPlan
  try:
    p = planBootstrap(tree)
  except PublishError as e:
    stderr.writeLine "REFUSED: " & e.msg
    quit 1
  let lines = render(p)
  for l in lines: echo l
  if not apply:
    echo "PLAN ONLY: nothing was written. Re-run with --apply to write it."
    quit 0
  if logPath.len == 0:
    stderr.writeLine "error: --apply needs --log FILE"; quit 2
  var store: ObjectStore
  case backend
  of "local":
    if dest.len == 0: stderr.writeLine Usage; quit 2
    store = newLocalObjectStore(dest)
  of "s3", "r2":
    if bucket.len == 0: stderr.writeLine Usage; quit 2
    store = newS3ObjectStore(bucket, prefix = prefix, endpoint = endpoint)
  else:
    stderr.writeLine Usage; quit 2
  var log = @["accepted-generations bootstrap --apply at " & $now().utc &
              " over tree " & tree] & lines
  var code = 0
  try:
    applyBootstrap(store, p, log)
    log.add "DONE"
  except PublishError as e:
    log.add "REFUSED: " & e.msg
    stderr.writeLine "REFUSED: " & e.msg
    code = 1
  writeFile(logPath, log.join("\n") & "\n")
  echo "run log: " & logPath
  quit code

main()
