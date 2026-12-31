## `blocktracer-chain-ingest` — the CLI for the REAL-chain producer.
##
## `src/blocktracer/chain/ingest.nim` has had exactly two callers since it was
## written: `client/src/static_export.nim`, which runs it at `isCurated` as one
## step of a whole-site build, and `tools/dev/dump_recorder_provenance.nim`,
## which is a diff harness. Neither can ingest a NAMED RANGE and report what it
## produced, which is what a coverage-by-ranges pipeline is made of — so the
## range operation had no command, and "ingest blocks 74000-74099" was a Nim
## snippet somebody wrote by hand each time.
##
## This is that command and nothing more: it parses flags, calls
## `ingestSnapshot`, and prints the `IngestResult` as JSON so a caller can read
## the numbers instead of scraping a build log. The scope defaults to `isFull`
## — the explorer's answer, every block the capture enumerated — because a range
## operation whose output silently shrank to a curated window would report
## coverage it did not publish.
##
## Usage:
##   blocktracer-chain-ingest --snapshot DIR --out DIR [--generation G]
##                            [--scope full|curated|curatedIfWhole|delta]
##                            [--base DIR]
##
## `--base DIR` (required by, and implied with, `--scope delta`) is a local tree
## holding what this chain has already published. The ingest then writes only what
## differs from it, and the new root lists the base's unchanged shards by their
## existing paths — see `IngestConfig.baseDir`. `delta` is `full` over the whole
## snapshot plus that rule; it is not a narrower selection of blocks.
##                            [--container-encoding br|identity]
##
## `curatedIfWhole` is what the SITE BUILD runs, and it is accepted here so that
## "why did this capture publish every transaction" is answerable by hand with
## one command instead of by reading a build log. It prints the scope it CHOSE
## plus `scopeFellBack`, so the answer is in the output rather than inferred
## from the counts.
##
## `--bundle-conflicts` DEFAULTS TO `report`, because this is the command a
## follower tick runs, and a live chain must not stop because one resolution
## answered differently for a class (a distributor that did not answer once makes a
## corroborated bundle single-distributor). The run still publishes ONE bundle per
## class, chosen by `bundle_choice.chooseSourceBundle`, and prints every conflict in
## its `bundleConflicts` member. `refuse` is what a fixed capture build uses, and is
## the library's zero value (`IngestConfig.bundleConflicts`).

## `--container-encoding` DEFAULTS TO `br`, AND THAT IS NOT THIS CLI'S OWN
## OPINION — it is the shape the site build already publishes.
##
## `IngestConfig.containerEncoding`'s zero value is `ceIdentity`, and its
## comment explains the caution: "reader support ships everywhere before any
## writer emits it … storing compressed bytes is correct only once the delivery
## layer SERVES the `Content-Encoding`". That condition is met now —
## `publisher.encodingOf` sets the object's `Content-Encoding` from the
## manifest, `tools/lib/stored-encoding.mjs` does the same for every local
## server the captures and journeys run against, and `_headers` carries it for
## the static hosts — and `static_export.nim` has been publishing `ceBrotli`
## since. This CLI was left on the zero value, so the two producers of a
## published tree disagreed: MEASURED on `aztec-testnet-frames`, the site build
## writes a container of 54,132 bytes as 3,652 brotli bytes with
## `container.encoding: "br"` in its manifest, and this CLI wrote the same kind
## of object raw with no encoding field.
##
## Both are readable — a raw object with no declared encoding is served raw and
## the engine opens it — so nothing was broken. What was wrong is that the
## operator path and the build path produced DIFFERENT trees for one chain, and
## the operator's was 15x larger over the wire. `identity` stays reachable by
## name for the case the zero value existed for: publishing into a store whose
## delivery layer does not set the header.

import std/[json, os, parseopt, sequtils]
import blocktracer/chain/ingest
import blocktracer/chain/bundle_choice
import blocktracer/contract/container_encoding
import blocktracer/contract/entrypage
import blocktracer/publish/chain_host
from blocktracer/publish/encoding import FollowerBrotliQuality

proc usage() =
  stderr.writeLine """usage:
  blocktracer-chain-ingest --snapshot DIR --out DIR [--generation G]
                           [--scope full|curated|curatedIfWhole|delta] [--base DIR]
                           [--container-encoding br|identity]
                           [--rederive-tool tools/chain/rederive-class.mjs
                            [--rederive-releases DIR]]
                           [--debug-digest-tool tools/chain/debug-digest.mjs]
                           [--render-layer entry-pages|none]
                           [--bundle-conflicts report|refuse]

  --rederive-tool lets a delta name a served bundle in its own pointer for a shown
  class whose capture offers no bundle, after re-deriving that bundle from the
  release tools/chain/source-display.json pins (fetched from the npm registry).
  Without it every such class is withdrawn (Static-Site-Architecture.md §2.1a).

  --rederive-releases reads each release from a pinned-release set instead of the
  registry: a directory holding, per release, `release.tgz` and the `pin.json` that
  names it (the set the capture runtime is packaged with, which its wrapper exports).
  A release the set does not hold is not re-derived, and its class is withdrawn.

  --debug-digest-tool recomputes, by the shared digest rule, the debug digest of every
  source bundle the capture or its sidecar offers for a class the source-display rule
  judges, from the debug information the bundle carries; a bundle whose digest is not
  every recorded one is withheld. Without it every such bundle is withheld.

  --pack-store names a folder of the caller's own in which the ingest keeps what it
  learned of each recording and packed, by the recording's sha256. A later run reads and
  packs only what the folder and the base don't have. Everything in it can be made again.

  --render-layer states the entry-page layer the generation root declares (`render`,
  Rendering-And-Delivery.md §4.2): `entry-pages` (the site renders this chain's home
  and per-entity pages, and they are judged against /d) or `none` (data only). A full
  generation defaults to `none`. A delta carries its base's declaration forward and is
  refused when the flag names a different one.

  --bundle-conflicts says what happens when the transactions offer different source
  bundles for one class: `report` (the default; the chosen bundle is published and
  the conflict is counted in `bundleConflicts`) or `refuse` (a fixed capture build:
  nothing is published). Either way one bundle per class is published."""

proc main() =
  # CHAIN DATA IS INGESTED BY LINUX BUILDS ONLY (SEC-962): the re-derivation's pinned
  # releases and the capture runtime do not exist elsewhere; refuse, never ingest without.
  when not chainDataHost:
    stderr.writeLine chainDataRefusal("blocktracer-chain-ingest")
    quit ExitChainDataUnsupported
  var
    snapshotDir = ""
    outDir = ""
    generation = ""
    scope = isFull
    baseDir = ""
    packStore = ""
    wantDelta = false
    encoding = ceBrotli
    pending = ""
    rederiveTool = ""
    rederiveReleases = ""
    debugDigestTool = ""
    renderLayer = ""
    conflicts = bcpReport

  proc assign(k, v: string) =
    case k
    of "snapshot", "s": snapshotDir = v
    of "out", "o": outDir = v
    of "generation", "g": generation = v
    of "container-encoding":
      let parsed = parseContainerEncoding(v)
      if not parsed.ok:
        stderr.writeLine "error: " & parsed.why
        quit 2
      encoding = parsed.enc
    of "scope":
      case v
      of "full": scope = isFull
      of "curated": scope = isCurated
      of "curatedIfWhole": scope = isCuratedIfWhole
      of "delta": scope = isFull; wantDelta = true
      else:
        stderr.writeLine "error: --scope must be 'full', 'curated' or " &
          "'curatedIfWhole', got '" & v & "'"
        quit 2
    of "base": baseDir = v
    of "pack-store": packStore = v
    of "rederive-tool": rederiveTool = v
    of "rederive-releases": rederiveReleases = v
    of "debug-digest-tool": debugDigestTool = v
    of "render-layer": renderLayer = v
    of "bundle-conflicts":
      case v
      of "report": conflicts = bcpReport
      of "refuse": conflicts = bcpRefuse
      else:
        stderr.writeLine "error: --bundle-conflicts must be 'report' or 'refuse', got '" &
          v & "'"
        quit 2
    else: discard

  const valueFlags = ["snapshot", "s", "out", "o", "generation", "g", "scope",
                      "container-encoding", "base", "pack-store", "rederive-tool",
                      "rederive-releases", "debug-digest-tool", "render-layer",
                      "bundle-conflicts"]
  var p = initOptParser()
  for kind, key, val in p.getopt():
    case kind
    of cmdLongOption, cmdShortOption:
      case key
      of "help", "h": usage(); return
      else:
        if key in valueFlags:
          if val.len > 0: assign(key, val)
          else: pending = key
        else:
          stderr.writeLine "error: unknown flag --" & key
          quit 2
    of cmdArgument:
      if pending.len > 0: assign(pending, key); pending = ""
    else: discard

  if snapshotDir.len == 0 or outDir.len == 0:
    usage(); quit 2
  if not fileExists(snapshotDir / "snapshot.json"):
    stderr.writeLine "error: no snapshot.json under " & snapshotDir
    quit 2

  if wantDelta and (baseDir.len == 0 or not dirExists(baseDir)):
    stderr.writeLine "error: --scope delta needs --base DIR, the tree this chain " &
      "has already published"
    quit 2
  if rederiveReleases.len > 0 and (rederiveTool.len == 0 or not dirExists(rederiveReleases)):
    stderr.writeLine "error: --rederive-releases needs --rederive-tool and an existing " &
      "directory, got '" & rederiveReleases & "'"
    quit 2
  if renderLayer notin ["", "entry-pages", "none"]:
    stderr.writeLine "error: --render-layer must be 'entry-pages' or 'none', got '" &
      renderLayer & "'"
    quit 2
  let renderNode = renderLayerFlag(renderLayer, isDelta = baseDir.len > 0)
  createDir outDir
  var ing: IngestResult
  try:
    ing = ingestSnapshot(IngestConfig(outDir: outDir, snapshotDir: snapshotDir,
                                      generation: generation, scope: scope,
                                      containerEncoding: encoding,
                                      containerQuality: FollowerBrotliQuality,
                                      packStore: packStore,
                                      baseDir: baseDir,
                                      renderLayer: renderNode,
                                      bundleConflicts: conflicts,
                                      rederive: ingestRederiver(rederiveTool, rederiveReleases),
                                      debugDigest: (if debugDigestTool.len == 0: nil
                                                    else: nodeDebugDigester(debugDigestTool))))
  except CatchableError as e:
    # THE REFUSAL IS THE PRODUCT, not an error to swallow: `ingest.nim` raises
    # rather than publishing a half-ingested chain, and a range operation has to
    # be able to record WHICH range was refused and why.
    # `bundleConflicts` is in the refusal's line too: the conflicts themselves when
    # they are what was refused (`--bundle-conflicts refuse`), and `null` when the
    # run was refused for another reason, so that a refusal never reads as "no
    # conflicts".
    let conflicts =
      if e of BundleConflictError:
        # EVERY conflict is named on a refusal (the refusal's own message names only
        # those that fit, and points here).
        let all = (ref BundleConflictError)(e).conflicts
        conflictReport(all, named = all.len)
      else: newJNull()
    echo (%*{"ok": false, "snapshot": snapshotDir, "out": outDir,
             "error": e.msg, "errorType": $e.name,
             "bundleConflicts": conflicts}).pretty
    quit 1

  echo (%*{
    "ok": true,
    "snapshot": snapshotDir,
    "out": outDir,
    "chain": ing.chain,
    # THE SCOPE THAT WAS APPLIED, which under `curatedIfWhole` is not the one
    # asked for. `scopeFellBack` beside it is what says a choice happened — the
    # two together answer "what did this publish, and was that decided or
    # stated", which one field cannot.
    "scope": (if ing.scope == isFull: "full" else: "curated"),
    "scopeFellBack": ing.scopeFellBack,
    "blocks": ing.blocks,
    "transactions": ing.transactions,
    "withTrace": ing.withTrace,
    "divergent": ing.divergent,
    # Recorded again with other bytes, each with why: the published trace stays.
    "tracesKept": ing.tracesKept.mapIt(%*{"tx": it.tx, "reason": it.reason}),
    "pruned": ing.pruned,
    "containerBytes": ing.containerBytes,
    "observedBlocks": ing.observedBlocks,
    "observedTransactions": ing.observedTransactions,
    "windowFrom": ing.windowFrom,
    "windowTo": ing.windowTo,
    # What the capture's artifact-resolution sidecar did not supply, and why.
    "sidecarNotices": ing.sidecarNotices,
    # THE CLASSES WHOSE TRANSACTIONS OFFERED DIFFERENT BUNDLES, always present, also
    # when there are none: `classes`, `transactions` and the first few `named`, each
    # with the members that differ. A follower tick reports and alarms on it.
    "bundleConflicts": conflictReport(ing.bundleConflicts),
  }).pretty

main()
