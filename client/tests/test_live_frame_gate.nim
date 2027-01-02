## The live call trace shows no debug-derived name, file or line for a class the
## source-display rule withholds, exactly as the served call trace does not.
##
## THE SUBJECT. Once the debug page hydrates, the replay engine draws the call trace
## again, from the container, which names every frame of every class. The page carries
## the served call trace's class decision in its source island
## (`live_frame_gate`, `source_island.islandFrameGate`), and every live row is put
## through it (`gateLiveFrame`, which `session_project.projectCalltrace` calls per
## row).
##
## NO MOCKS. The tree is the committed `aztec-testnet-frames` capture, ingested by the
## real `ingestSnapshot` and served by the real `debugPage`; the gate is read back
## out of the served HTML. The live rows below are not invented: they are the
## `ct/load-calltrace-section` answer of the replay engine pinned in
## `client/hydrate/engine-pin.txt` (wasm sha256 `d696b18d…`) for transaction
## `0x0a807e4e…`, recorded as depth|rrTicks|name|path|line. They are recorded rather
## than produced here because driving the engine needs the Embed SDK and a worker
## host, which this suite deliberately does not link (`tests/tdebugpanes.nim` drives
## the live projection itself). The control arm binds the capture's
## protocol-contract records (`bound_capture`, whose header justifies it).
##
## THE CONTROL'S PREMISE IS CHECKED ON THE CONTAINER ITSELF. A page whose only
## withheld class resolved to no artifact is left ungated, which is safe only if
## that class put nothing from debug information into the container. The last
## suite decodes the container the ungated page hands the engine, with the trace
## format's own reader (`buildFullDocument`, the `ct-print --full` rendering), and
## checks every step and frame of that class.

import std/[unittest, os, json, strutils, sequtils, algorithm]
import ../src/ssr
import ../src/reader
import ../src/pages/debug
import ../src/debugger/session_view
import ../src/debugger/source_island
import ../src/debugger/live_frame_gate
import blocktracer/chain/ingest
import blocktracer/chain/source_display
import bound_capture
import ../../tests/runtmp
import results
# The SDK's own reading of a transaction's classes and of one class's pointer, which
# the gate's class decision is made from (`reader.gateTraceView`).
import blocktracer/publish/[objectstore, publisher]
import blocktracer/verify/publish_scan
from blocktracer_client import transaction, boundCodeEdges, classSourceWhyNot,
  syntheticGeneration
from codetracer_trace_writer/new_trace_reader import NewTraceReader, openNewTrace
from codetracer_trace_writer/full_document_json import FullOpts, buildFullDocument

const
  Chain = "aztec-testnet-frames"
  Tx = "0x0a807e4e9909fc66ceeb52e4192406077a06ce378ab9e00717555fbd41b50592"
  EngineRows = """
0|0|<toplevel>|/aztec/0x0a807e4e9909fc66ceeb52e4192406077a06ce378ab9e00717555fbd41b50592.avm|1
1|1|enqueued-call-0|/aztec/0x0a807e4e9909fc66ceeb52e4192406077a06ce378ab9e00717555fbd41b50592.avm|1
2|15|FeeJuice::public_dispatch|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/fee_juice_contract/src/main.nr|203
3|36|calldata_copy|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|85
3|43|derive_deserialize|/home/aztec-dev/aztec-packages/noir-projects/noir-protocol-circuits/crates/serde/src/reader.nr|12
4|43|<impl Deserialize for Field>::stream_deserialize|/home/aztec-dev/aztec-packages/noir-projects/noir-protocol-circuits/crates/serde/src/reader.nr|12
5|43|Reader<N>::read|/home/aztec-dev/aztec-packages/noir-projects/noir-protocol-circuits/crates/serde/src/reader.nr|12
3|45|<impl Deserialize for u128>::stream_deserialize|/home/aztec-dev/aztec-packages/noir-projects/noir-protocol-circuits/crates/serde/src/reader.nr|12
4|45|Reader<N>::read|/home/aztec-dev/aztec-packages/noir-projects/noir-protocol-circuits/crates/serde/src/reader.nr|12
3|50|FeeJuice::_increase_public_balance|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|12
4|50|PublicContext::maybe_msg_sender|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|12
5|50|sender|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|12
5|51|derive_eq|/aztec/std/cmp.nr|15
5|53|sender|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|12
4|55|Option<T>::unwrap|/aztec/std/option.nr|35
4|57|PublicContext::this_address|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|9
5|57|address|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|9
4|60|Map<K, V, Context>::at|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
5|60|derive_storage_slot_in_map|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
6|60|poseidon2_hash_with_separator|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
7|60|poseidon2_hash|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
8|60|Poseidon2::hash|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
9|60|Poseidon2::hash_internal|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
10|73|poseidon2_permutation|/aztec/std/hash/mod.nr|125
5|82|<impl StateVariable<M, Context> for PublicMutable<T, Context>>::new|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/state_vars/public_mutable.nr|19
4|85|PublicMutable<T, PublicContext>::read|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|9
5|85|PublicContext::storage_read|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|9
6|85|PublicContext::raw_storage_read|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|9
7|85|PublicContext::this_address|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|9
8|85|address|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|9
7|86|storage_read|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|114
6|87|<impl Packable for u128>::unpack|/home/aztec-dev/aztec-packages/noir-projects/noir-protocol-circuits/crates/types/src/type_packing.nr|103
4|90|<impl Add for u128>::add|/aztec/std/ops/arith.nr|17
4|93|Map<K, V, Context>::at|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
5|93|derive_storage_slot_in_map|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
6|93|poseidon2_hash_with_separator|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
7|93|poseidon2_hash|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
8|93|Poseidon2::hash|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
9|93|Poseidon2::hash_internal|/home/aztec-dev/nargo/github.com/noir-lang/poseidon/v0.3.0/src/poseidon2.nr|68
10|96|poseidon2_permutation|/aztec/std/hash/mod.nr|125
4|99|PublicMutable<T, PublicContext>::write|/home/aztec-dev/aztec-packages/noir-projects/noir-protocol-circuits/crates/types/src/type_packing.nr|98
5|99|PublicContext::storage_write|/home/aztec-dev/aztec-packages/noir-projects/noir-protocol-circuits/crates/types/src/type_packing.nr|98
6|99|<impl Packable for u128>::pack|/home/aztec-dev/aztec-packages/noir-projects/noir-protocol-circuits/crates/types/src/type_packing.nr|98
6|100|PublicContext::raw_storage_write|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|118
7|100|storage_write|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|118
3|104|avm_return|/home/aztec-dev/aztec-packages/noir-projects/noir-contracts/contracts/protocol/aztec_sublib/src/oracle/avm.nr|103
2|109|context2|/aztec/0x0a807e4e9909fc66ceeb52e4192406077a06ce378ab9e00717555fbd41b50592.avm|1
0|459|||0
"""

type LiveRow = object
  depth, tick, line: int
  name, file: string

proc engineRows(): seq[LiveRow] =
  for l in EngineRows.strip.splitLines:
    let c = l.split('|')
    doAssert c.len == 5, l
    result.add LiveRow(depth: parseInt(c[0]), tick: parseInt(c[1]), name: c[2],
                       file: c[3], line: parseInt(c[4]))

proc gated(rows: seq[LiveRow], g: LiveFrameGate): seq[LiveRow] =
  for r in rows:
    var x = r
    g.gateLiveFrame(x.tick, x.name, x.file, x.line)
    result.add x

type ServedRun = object
  outDir: string
    ## The served tree.
  recordWhy: seq[tuple[cls, where, why: string]]
    ## For each record of `Tx` the ingest read (the capture's artifact entries and
    ## the source bundles it offers), the source-display rule's reason over it
    ## (`source_display.sourceLevelWhyNot`, the one predicate the class decision
    ## asks of every record); `""` where the record admits its class.
  digestWithheld: seq[string]
    ## The classes of `Tx` whose offered bundle the ingest withheld because its debug
    ## digest did not recompute to every recorded one (`IngestResult.withheldForDigest`).

proc servedRun(tag: string, bound: bool, chain = Chain): ServedRun =
  ## The served tree, with what the ingest read and reported on the way. The tree
  ## alone cannot say WHY a class is withheld: every class the ingest shows at the
  ## bytecode level gets the same withdrawal pointer, whatever withheld it, and the
  ## published transaction object carries no display decision. So a case about one
  ## cause asks the rule's reason over the records the ingest read, and whether the
  ## ingest withheld the class's bundle for its debug digest instead.
  let inDir = testRunDir("bt-livegate-") / ("in-" & tag)
  result.outDir = testRunDir("bt-livegate-") / ("out-" & tag)
  removeDir inDir
  removeDir result.outDir
  copyDir(currentSourcePath.parentDir / ".." / "fixtures" / "chain" / chain, inDir)
  # The committed capture states FeeJuice's binding. A case about a class whose
  # records state none starts from the capture with that binding removed, as the
  # recorder wrote it; a bound case starts from the capture with it stated.
  if bound: bindCapture(inDir) else: unbindCapture(inDir)
  # The records the ingest reads for `Tx`, each with the rule's reason over it.
  for t in parseJson(readFile(inDir / "snapshot.json")){"transactions"}.getElems:
    if t{"txHash"}.getStr != Tx: continue
    for a in t{"artifacts"}.getElems:
      result.recordWhy.add (cls: a{"contractClassId"}.getStr,
                            where: "the capture's artifact entry",
                            why: sourceLevelWhyNot(bindingOf(a)))
  let sources = inDir / "sources" / (Tx & ".json")
  if fileExists(sources):
    for b in parseJson(readFile(sources)){"bundles"}.getElems:
      result.recordWhy.add (cls: b{"codeHash"}.getStr, where: "the source bundle",
                            why: sourceLevelWhyNot(bindingOf(b)))
  # The digest tool every suite ingests with: without one, the ingest cannot
  # recompute a bundle's debug digest and withholds every judged class, so a
  # withheld class here would be withheld for that reason and not for its own.
  let ing = ingestSnapshot(IngestConfig(debugDigest: testDigester,
                                        outDir: result.outDir, snapshotDir: inDir))
  for w in ing.withheldForDigest:
    if w.txHash == Tx: result.digestWithheld.add w.codeHash
  removeDir inDir

proc servedTree(tag: string, bound: bool, chain = Chain): string =
  servedRun(tag, bound, chain).outDir

proc recordWhyOf(run: ServedRun, cls: string): seq[string] =
  ## The rule's reason over each record of `cls` the ingest read, as
  ## "<which record>: <reason>", in the order it read them.
  for r in run.recordWhy:
    if r.cls == cls: result.add r.where & ": " & r.why

proc servedGate(outDir: string, chain = Chain, tx = Tx): LiveFrameGate =
  ## The gate as the served page carries it: the island, cut out of the debug
  ## page's HTML (`pages/debug.debugPage`, without the site chrome around it).
  ##
  ## A page with no session carries no island and names no container, so nothing is
  ## hydrated; the gate is then the one the view holds.
  let view = debugSessionFor(newDataRoot(outDir), chain, tx)
  let html = debugPage(view)
  if not view.hasFrame:
    doAssert "data-trace=\"\"" in html, "a page with no session names a container"
    return view.liveFrameGate
  let open = "id=\"" & SourceIslandId & "\">"
  let a = html.find(open)
  doAssert a >= 0, "the served page carries no source island"
  let b = html.find("</script>", a)
  islandFrameGate(html[a + open.len ..< b])

proc servedFrames(outDir: string): seq[JsonNode] =
  let root = newDataRoot(outDir)
  let t = traceView(root, chainInfo(root, Chain), Tx)
  doAssert t.callFrames != nil
  t.callFrames{"frame"}.getElems

proc removePublishedCallTrace(outDir, tx: string): int =
  ## Delete the call trace published for `tx`, as a tree written without one has
  ## none. Returns how many files were removed.
  for f in walkDirRec(outDir / "t"):
    if f.extractFilename == "calltrace.json" and
       parseJson(readFile(f)){"tx"}.getStr == tx:
      removeFile f
      inc result

proc editPublishedArtifacts(outDir, tx: string,
                            edit: proc(arts: JsonNode): JsonNode) =
  ## Rewrite `native.replay.artifacts` of the transaction object published for
  ## `tx`: the per-class records the source-display decision reads.
  var edited = 0
  for f in walkDirRec(outDir / "d" / Chain / "tx"):
    if f.extractFilename != tx & ".json": continue
    var doc = parseJson(readFile(f))
    let replay = doc{"native"}{"replay"}
    doAssert replay != nil and replay.kind == JObject, f
    replay["artifacts"] = edit(replay{"artifacts"})
    writeFile(f, $doc)
    inc edited
  doAssert edited == 1, "no published transaction object for " & tx

const
  FeeJuiceClass = "0x1f85d8b901a87b3fa9b93a44ab569ca2f5eb62412dfd58c894fdfff218be11a4"
    ## The class `FeeJuice::public_dispatch` runs in, which RESOLVED.
  UnresolvedClass = "0x18e71511d56a60456b0e17c109e4227faa28ab4d2fd1799361fe47fa2ea6d32b"
    ## The class the transaction calls at step 108, which resolved to no artifact.

proc publishPointer(outDir, cls: string, pointer: string) =
  ## Write `pointer` (raw JSON text) as the class's
  ## `/src/<chain>/<codeHash>/current.json`, replacing any pointer there.
  let dir = outDir / "src" / Chain / cls
  createDir dir
  writeFile(dir / "current.json", pointer)

proc withdrawal(cls: string): string =
  ## The withdrawal the ingest publishes for a class it shows at the bytecode
  ## level: `{chain, codeHash, withheld: true}`, naming no bundle.
  $(%*{"chain": Chain, "codeHash": cls, "withheld": true})

const NoBindingWhy = "its binding is '(none)', and only 'pinned-package' is shown"
  ## Why the source-display rule withholds a class from a record that states no
  ## binding (`source_display.sourceLevelWhyNot`). The rule gives it for that cause
  ## alone: a record that states the binding with a listed pin gives `""`.

const WithdrawnReason = "the class's source pointer withholds it"
  ## Why the source-display rule withholds a class whose pointer is a withdrawal
  ## (`source_display.admissionOf`). The ingest publishes a withdrawal for every
  ## class it shows at the bytecode level.

proc withheldOf(outDir: string, chain = Chain, tx = Tx): seq[string] =
  ## The classes the served decision withholds for `tx`, sorted: `withheldClasses`
  ## over the transaction's code edges as this generation binds them
  ## (`boundCodeEdges`), which are the classes `reader.gateTraceView` judges.
  let info = chainInfo(newDataRoot(outDir), chain)
  let tr = transaction(info.store, info.session, tx)
  doAssert $tr.outcome == "found", "the served tree holds no transaction " & tx
  var hashes: seq[string]
  for e in boundCodeEdges(tr.view):
    if e.codeHash.len > 0 and e.codeHash notin hashes: hashes.add e.codeHash
  sorted(withheldClasses(info, hashes))

proc whyNot(outDir, cls: string, chain = Chain): string =
  ## Why the source-display rule withholds `cls` in the served tree, read from the
  ## class's pointer and the bundle it names (`classSourceWhyNot`); `""` when the
  ## class is shown.
  let info = chainInfo(newDataRoot(outDir), chain)
  classSourceWhyNot(info.store, info.slug, cls, syntheticGeneration(info.session))

proc recordResolved(outDir, cls: string): JsonNode =
  ## The `resolved` member of `cls`'s entry in the `native.replay.artifacts` of the
  ## transaction object published for `Tx`: the record the gate reads to decide
  ## whether a withheld class may carry debug information into the container.
  for f in walkDirRec(outDir / "d" / Chain / "tx"):
    if f.extractFilename != Tx & ".json": continue
    for a in parseJson(readFile(f)){"native"}{"replay"}{"artifacts"}:
      if a{"contractClassId"}.getStr == cls: return a{"resolved"}

proc bundleObjects(outDir, cls: string): seq[string] =
  ## The objects published under `src/<chain>/<cls>/` besides its pointer
  ## (`current.json`): the class's source bundles. The ingest writes one only for a
  ## class it admits.
  let dir = outDir / "src" / Chain / cls
  if not dirExists(dir): return
  for f in walkDir(dir):
    if f.path.extractFilename != "current.json": result.add f.path.extractFilename

proc gateOver(classes: openArray[string], withheld: openArray[string]): LiveFrameGate =
  ## A gate over synthetic step classes, judged as `reader.gateTraceView` judges
  ## a transaction that executed classes: a listed class is withheld.
  let w = @withheld
  liveFrameGateFor(classes, proc(cls: string): bool = cls.len > 0 and cls notin w)

proc debugDerived(r: LiveRow): bool =
  r.file.len > 0 or r.line != 0 or
    (r.name.len > 0 and not isRecorderFrameName(r.name))

suite "the live call trace reads the served class decision":
  let rows = engineRows()

  test "the engine's rows name the withheld class's functions and files":
    # The precondition: without the gate the live pane shows these.
    check rows.len == 48
    check rows[2].name == "FeeJuice::public_dispatch"
    check "fee_juice_contract" in rows[2].file and rows[2].line == 203

  test "the capture with its binding removed, which is withheld, shows none of them live":
    let run = servedRun("asis", bound = false)
    let outDir = run.outDir
    defer: removeDir outDir
    # The class withheld, and why: FeeJuice's records state no binding, so the ingest
    # withdrew it, and its record says it RESOLVED, so the container may carry its
    # debug information. The unresolved class is withheld too; on its own it leaves
    # the page ungated (the control below).
    check withheldOf(outDir) == sorted(@[FeeJuiceClass, UnresolvedClass])
    check whyNot(outDir, FeeJuiceClass) == WithdrawnReason
    check recordResolved(outDir, FeeJuiceClass) == %true
    # The ingest published no bundle for it: its records state no binding it admits.
    check bundleObjects(outDir, FeeJuiceClass).len == 0
    # WHY, pinned to the cause this case is named for, which the served tree cannot
    # tell apart from another (the withdrawal is the same whatever withheld the
    # class): every record of FeeJuice the ingest read states no binding, and the
    # rule says so over each; and the ingest did not withhold its bundle for its
    # debug digest, the other cause that publishes the same withdrawal.
    check recordWhyOf(run, FeeJuiceClass) == @[
      "the capture's artifact entry: " & NoBindingWhy, "the source bundle: " & NoBindingWhy]
    check FeeJuiceClass notin run.digestWithheld
    let g = servedGate(outDir)
    check g.gated
    let live = gated(rows, g)
    for r in live:
      check not debugDerived(r)
      check "public_dispatch" notin r.name
      check "fee_juice_contract" notin r.file
    check live[2].name == BytecodeFrameName
    check live[2].file == "" and live[2].line == 0
    check live[1].name == "enqueued-call-0"   # the recorder's own name stays
    # Row for row, the name the served pane shows (the static frames are the
    # engine's frames, in the same order, with one trailing row at the end tick).
    let served = servedFrames(outDir)
    check served.len == 47
    for i, f in served:
      check live[i].depth == f{"depth"}.getInt
      check live[i].name == f{"name"}.getStr

  test "a gated page mounts none of the shared views and says why in two of them":
    let run = servedRun("asis-mount", bound = false)
    let outDir = run.outDir
    defer: removeDir outDir
    # Gated by FeeJuice: withdrawn, and recorded as resolved.
    check withheldOf(outDir) == sorted(@[FeeJuiceClass, UnresolvedClass])
    check whyNot(outDir, FeeJuiceClass) == WithdrawnReason
    check recordResolved(outDir, FeeJuiceClass) == %true
    # The ingest published no bundle for it: its records state no binding it admits.
    check bundleObjects(outDir, FeeJuiceClass).len == 0
    # WHY, pinned to the cause this case is named for, which the served tree cannot
    # tell apart from another (the withdrawal is the same whatever withheld the
    # class): every record of FeeJuice the ingest read states no binding, and the
    # rule says so over each; and the ingest did not withhold its bundle for its
    # debug digest, the other cause that publishes the same withdrawal.
    check recordWhyOf(run, FeeJuiceClass) == @[
      "the capture's artifact entry: " & NoBindingWhy, "the source bundle: " & NoBindingWhy]
    check FeeJuiceClass notin run.digestWithheld
    let g = servedGate(outDir)
    check not mountsSharedPanes(g)
    # What the page draws instead: its own call trace, from the gated rows (the
    # arm above), and the two notes (`hideSharedPanes`, which the live projection
    # applies on such a page).
    var v = debugSessionFor(newDataRoot(outDir), Chain, Tx)
    v.hideSharedPanes()
    check v.state.values.len == 0 and v.state.note == HiddenSharedPaneNote
    check v.eventLog.rows.len == 0 and v.eventLog.note == HiddenSharedPaneNote
    check HiddenSharedPaneNote == "hidden: unverified debug information"

  test "CONTROL: a page whose only withheld class is unresolved is unchanged":
    # FeeJuice is bound, so shown. The class the transaction calls at step 108
    # resolved to no artifact (`resolved: false`, no origin, no source pointer),
    # so the container carries nothing from its debug information: the page is
    # not gated, mounts the shared Call Trace and draws the engine's rows as
    # they are.
    let outDir = servedTree("bound", bound = true)
    defer: removeDir outDir
    let g = servedGate(outDir)
    check not g.gated
    check mountsSharedPanes(g)
    check gated(rows, g) == rows
    let served = servedFrames(outDir)
    check served.len == 47
    for i, f in served:
      check rows[i].name == f{"name"}.getStr

  test "CONTROL: a withdrawn class that resolved to no artifact leaves the page unchanged":
    # The same page as the control above, with the unresolved class's pointer
    # published as a WITHDRAWAL, as an ingest that withdraws every class it shows
    # at the bytecode level writes it. A withdrawal names no bundle, so it says
    # nothing about whether the class resolved; its record (`resolved: false`)
    # does, and an unresolved class contributes nothing from debug information to
    # the container. So the page stays exactly as the control finds it.
    let outDir = servedTree("withdrawn-unresolved", bound = true)
    defer: removeDir outDir
    publishPointer(outDir, UnresolvedClass, withdrawal(UnresolvedClass))
    let g = servedGate(outDir)
    check not g.gated
    check mountsSharedPanes(g)
    check gated(rows, g) == rows

  test "a withdrawn class whose record says it resolved gates the page":
    # The same page and withdrawal, with the class's record saying it RESOLVED:
    # the container may then carry its debug information, so the page is gated.
    let outDir = servedTree("withdrawn-resolved", bound = true)
    defer: removeDir outDir
    publishPointer(outDir, UnresolvedClass, withdrawal(UnresolvedClass))
    editPublishedArtifacts(outDir, Tx, proc(arts: JsonNode): JsonNode =
      for a in arts:
        if a{"contractClassId"}.getStr == UnresolvedClass: a["resolved"] = %true
      arts)
    # The class withheld, and why: its pointer withdraws it, and its record now says
    # it resolved. FeeJuice is shown.
    check withheldOf(outDir) == @[UnresolvedClass]
    check whyNot(outDir, UnresolvedClass) == WithdrawnReason
    check recordResolved(outDir, UnresolvedClass) == %true
    let g = servedGate(outDir)
    check g.gated
    check not mountsSharedPanes(g)
    check not g.liveFrameShown(109)
    check g.liveFrameShown(15)     # FeeJuice is bound and shown

  test "a withdrawn class whose record carries a source shows none of it":
    # FeeJuice is bound and shown, and its record says it RESOLVED and names where
    # its source came from. Its pointer is then replaced by a withdrawal, and the
    # records cannot make it shown: the decision withholds it because its pointer
    # withdraws it, no FeeJuice file is published to the page, no step that ran in
    # it is shown live (the gate is what the live source pane, the flow overlay and
    # a stop's `src:` anchor all ask), and no live row keeps its name, file or line.
    let outDir = servedTree("withdrawn-feejuice", bound = true)
    defer: removeDir outDir
    # Before the withdrawal: FeeJuice is shown, its files are published and the
    # page is not gated.
    check whyNot(outDir, FeeJuiceClass) == ""
    check FeeJuiceClass notin withheldOf(outDir)
    check bundleObjects(outDir, FeeJuiceClass).len > 0   # the ingest admitted it
    let before = debugSessionFor(newDataRoot(outDir), Chain, Tx)
    check before.containerPath.len > 0
    check rows[2].file in islandSourcePaths(encodeSourceIsland(before.editor))
    let before0 = servedGate(outDir)
    check not before0.gated
    check before0.liveFrameShown(15)
    publishPointer(outDir, FeeJuiceClass, withdrawal(FeeJuiceClass))
    # The class withheld, and why: its pointer withdraws it, and its record says it
    # resolved, so the container may carry its debug information.
    check withheldOf(outDir) == sorted(@[FeeJuiceClass, UnresolvedClass])
    check whyNot(outDir, FeeJuiceClass) == WithdrawnReason
    check recordResolved(outDir, FeeJuiceClass) == %true
    # Its bundle is still published: only the pointer withdraws the class.
    check bundleObjects(outDir, FeeJuiceClass).len > 0
    let s = debugSessionFor(newDataRoot(outDir), Chain, Tx)
    for p in islandSourcePaths(encodeSourceIsland(s.editor)):
      check "fee_juice_contract" notin p
    let g = servedGate(outDir)
    check g.gated
    check not mountsSharedPanes(g)
    for tick in 15 .. 105: check not g.liveFrameShown(tick)
    for r in gated(rows, g):
      check not debugDerived(r)
      check "fee_juice_contract" notin r.file

  test "a malformed pointer is not read as a withdrawal":
    # Each of these is neither a pointer that names a bundle nor a well-formed
    # withdrawal of this class. Reading one as a withdrawal would let the
    # unresolved record ungate the page. The page is gated and shows no step.
    # The class each case withholds is the unresolved one, and the reason is the
    # pointer: refused, never the withdrawal reason. FeeJuice is bound and shown.
    let other = "0x" & repeat("cd", 32)
    for i, raw in [
        "[]", "\"withheld\"", "{}",
        """{"withheld": false}""",
        """{"withheld": "true"}""",
        """{"withheld": 1}""",
        """{"withheld": true, "sourceBundleId": "sha1:00"}""",
        """{"withheld": true, "bundle": "src/x/y/z.json"}""",
        """{"withheld": true, "sourceBundleId": ""}""",
        """{"withheld": true, "chain": "aztec-testnet"}""",
        """{"withheld": true, "chain": null}""",
        $(%*{"withheld": true, "codeHash": other})]:
      let outDir = servedTree("malformed-" & $i, bound = true)
      # The ingest's own withdrawal of the class reads as one, so the reading below
      # can tell a withdrawal when it sees one.
      check whyNot(outDir, UnresolvedClass) == WithdrawnReason
      publishPointer(outDir, UnresolvedClass, raw)
      let why = whyNot(outDir, UnresolvedClass)
      check "the source pointer" in why
      check why != WithdrawnReason
      check withheldOf(outDir) == @[UnresolvedClass]
      let g = servedGate(outDir)
      check g.gated
      check not mountsSharedPanes(g)
      # No trace address can be derived from a refused pointer, so no trace is read
      # and no step is shown, FeeJuice's included.
      check not g.liveFrameShown(109)
      check not g.liveFrameShown(15)
      # The transaction's own page is served too, and says why there is no session.
      let page = renderRoute(newDataRoot(outDir), "/" & Chain & "/tx/" & Tx)
      check page.status == 200
      check NoRecordingHereNote in page.body
      removeDir outDir

  test "a code edge that names no class gates the page, with no call trace to say so":
    # The unresolved-only page again. The transaction also ran a contract whose class
    # its records do not give, and no call trace is published that could show it.
    let outDir = servedTree("classless-edge", bound = true)
    defer: removeDir outDir
    check removePublishedCallTrace(outDir, Tx) == 1
    # CONTROL: without the edge, the missing call trace alone gates nothing.
    check not servedGate(outDir).gated
    var edited = 0
    for f in walkDirRec(outDir / "d" / Chain / "tx"):
      if f.extractFilename != Tx & ".json": continue
      var doc = parseJson(readFile(f))
      doc["codeEdges"].add %*{"address": "0x" & repeat("ab", 32), "codeHash": "",
                              "boundAt": ""}
      writeFile(f, $doc)
      inc edited
    check edited == 1
    check withheldOf(outDir) == @[UnresolvedClass]
    let g = servedGate(outDir)
    check g.gated
    check not mountsSharedPanes(g)

  test "a frame of a contract the transaction's code edges do not name is gated":
    # The same unresolved-only page, with the call frame at step 108 placed at
    # an address no code edge names. Its class is unknown, so the page is gated
    # and that frame's steps are not shown.
    let outDir = servedTree("unmapped", bound = true)
    defer: removeDir outDir
    # Before the frame is moved: the page is not gated. Its only withheld class is the
    # unresolved one, so the gate below can come only from the unplaced frame.
    check withheldOf(outDir) == @[UnresolvedClass]
    check not servedGate(outDir).gated
    var edited = 0
    for f in walkDirRec(outDir / "t"):
      if f.extractFilename != "calltrace.json": continue
      var doc = parseJson(readFile(f))
      if doc{"tx"}.getStr != Tx: continue
      for fr in doc["frame"]:
        if fr{"name"}.getStr == "context2":
          fr["contractAddress"] = %("0x" & repeat("ab", 32))
          inc edited
      writeFile(f, $doc)
    check edited == 1
    check withheldOf(outDir) == @[UnresolvedClass]
    let g = servedGate(outDir)
    check g.gated
    check not mountsSharedPanes(g)
    check not g.liveFrameShown(109)
    check g.liveFrameShown(15)

  test "on a fully shown page, an unplaced frame gates it and its steps are not shown":
    # `0x20ed5b91…` executes FeeJuice alone, bound and shown, and its frames name
    # no address. One frame placed at an address no code edge names is a
    # contract the records cannot place: the page is gated and no step that no
    # class owns is shown.
    const ShownChain = "aztec-testnet"
    const ShownTx = "0x20ed5b91fae2fc7e564a062434b305d1c250ecad93da70e8e46e7f124d26185f"
    let outDir = servedTree("unmapped-shown", bound = true, chain = ShownChain)
    defer: removeDir outDir
    # Before the frame is moved: no class is withheld and the page is not gated, so
    # the gate below can come only from the unplaced frame.
    check withheldOf(outDir, ShownChain, ShownTx).len == 0
    check not servedGate(outDir, ShownChain, ShownTx).gated
    var edited = 0
    for f in walkDirRec(outDir / "t"):
      if f.extractFilename != "calltrace.json": continue
      var doc = parseJson(readFile(f))
      if doc{"tx"}.getStr != ShownTx: continue
      for fr in doc["frame"]:
        # `calldata_copy`, steps 35..41, by its place: the ingest publishes the
        # frames of this capture's unplaced calls under the recorder's own name.
        if fr{"step"}.getInt == 35 and fr{"depth"}.getInt == 3:
          fr["contractAddress"] = %("0x" & repeat("ab", 32))
          inc edited
      writeFile(f, $doc)
    check edited == 1
    check withheldOf(outDir, ShownChain, ShownTx).len == 0
    let g = servedGate(outDir, ShownChain, ShownTx)
    check g.gated
    check not mountsSharedPanes(g)
    check not g.liveFrameShown(37)
    # This capture's frames name no address, so no step is attributed to a class,
    # and with an unplaced frame on the page no unattributed step is shown.
    check g.shown.len == 0

  test "the page publishes each file under the path the recorder recorded":
    # The engine reports the recorder's own paths, and the island's documents
    # carry the same strings, so an exact match finds them.
    let outDir = servedTree("paths", bound = true)
    defer: removeDir outDir
    let s = debugSessionFor(newDataRoot(outDir), Chain, Tx)
    let published = islandSourcePaths(encodeSourceIsland(s.editor))
    check rows[2].file in published        # FeeJuice::public_dispatch's main.nr

  test "a page whose class records cannot be read is gated":
    # The same page, with the withheld class's record made unreadable in turn:
    # its `resolved` member of the wrong type, the entry missing, and the whole
    # list absent. Each time the decision cannot say the class is unresolved,
    # so the page is gated.
    const Unresolved = "0x18e71511d56a60456b0e17c109e4227faa28ab4d2fd1799361fe47fa2ea6d32b"
    proc wrongType(arts: JsonNode): JsonNode =
      for a in arts:
        if a{"contractClassId"}.getStr == Unresolved: a["resolved"] = %"false"
      arts
    proc entryMissing(arts: JsonNode): JsonNode =
      result = newJArray()
      for a in arts:
        if a{"contractClassId"}.getStr != Unresolved: result.add a
    proc listAbsent(arts: JsonNode): JsonNode = newJNull()
    let edits = [wrongType, entryMissing, listAbsent]
    for i, e in edits:
      let outDir = servedTree("unreadable-" & $i, bound = true)
      editPublishedArtifacts(outDir, Tx, e)
      # The class withheld, and why: the unresolved class, withdrawn by the ingest.
      # It gates the page only because its record can no longer say it is unresolved.
      check withheldOf(outDir) == @[Unresolved]
      check whyNot(outDir, Unresolved) == WithdrawnReason
      let g = servedGate(outDir)
      check g.gated
      check not mountsSharedPanes(g)
      check g.liveFrameShown(15)       # FeeJuice is bound and shown
      check not g.liveFrameShown(109)  # the withheld class's frame
      removeDir outDir

  test "a withheld page with no published call trace mounts no shared view":
    # With its binding removed, the capture withholds FeeJuice, whose record says
    # it RESOLVED. The engine reads the container, whatever the tree publishes
    # beside it, so the page is gated by that record even when its call trace is
    # absent.
    let run = servedRun("asis-nocalltrace", bound = false)
    let outDir = run.outDir
    defer: removeDir outDir
    check removePublishedCallTrace(outDir, Tx) == 1
    # Gated by FeeJuice: withdrawn, and recorded as resolved.
    check withheldOf(outDir) == sorted(@[FeeJuiceClass, UnresolvedClass])
    check whyNot(outDir, FeeJuiceClass) == WithdrawnReason
    check recordResolved(outDir, FeeJuiceClass) == %true
    # The ingest published no bundle for it: its records state no binding it admits.
    check bundleObjects(outDir, FeeJuiceClass).len == 0
    # WHY, pinned to the cause this case is named for, which the served tree cannot
    # tell apart from another (the withdrawal is the same whatever withheld the
    # class): every record of FeeJuice the ingest read states no binding, and the
    # rule says so over each; and the ingest did not withhold its bundle for its
    # debug digest, the other cause that publishes the same withdrawal.
    check recordWhyOf(run, FeeJuiceClass) == @[
      "the capture's artifact entry: " & NoBindingWhy, "the source bundle: " & NoBindingWhy]
    check FeeJuiceClass notin run.digestWithheld
    let g = servedGate(outDir)
    check g.gated
    check not mountsSharedPanes(g)
    check not g.liveFrameShown(15)

  test "CONTROL: a fully shown page with no published call trace mounts them":
    # `0x20ed5b91…` on `aztec-testnet` runs FeeJuice alone; bound, every class
    # it executed is shown.
    const ShownChain = "aztec-testnet"
    const ShownTx = "0x20ed5b91fae2fc7e564a062434b305d1c250ecad93da70e8e46e7f124d26185f"
    let outDir = servedTree("shown-nocalltrace", bound = true, chain = ShownChain)
    defer: removeDir outDir
    check removePublishedCallTrace(outDir, ShownTx) == 1
    let g = servedGate(outDir, ShownChain, ShownTx)
    check not g.gated
    check mountsSharedPanes(g)

  test "the tick offset was measured on the engine the page pins":
    # The join's `+1` is a measurement of one engine build. A pin to another
    # build must be re-measured before this passes again.
    let pin = readFile(currentSourcePath.parentDir / ".." / "hydrate" / "engine-pin.txt")
    var pinned = ""
    for l in pin.splitLines:
      if l.startsWith("#") or l.strip.len == 0: continue
      let cols = l.splitWhitespace
      if cols.len >= 3 and cols[0] == "pkg/db_backend_bg.wasm": pinned = cols[2]
    check pinned.len == 64
    check pinned == OffsetMeasuredOnEngineWasm

  test "the hydrated page asks the decision before it mounts or projects":
    # Structural: the browser bundle cannot run here. The shared views are mounted only
    # through the builders that ask the decision, and the stop's address only through
    # `stopQuery`.
    let hydrate = readFile(currentSourcePath.parentDir / ".." / "hydrate" / "hydrate.nim")
    for view in ["renderCalltracePanel", "renderStatePanel", "renderEventLogPanel"]:
      check hydrate.count(view) == 0
    for builder in ["calltraceViewBuilder[WebRenderer", "stateViewBuilder[WebRenderer",
                    "eventLogViewBuilder[WebRenderer"]:
      check hydrate.count(builder) == 1
    let mount = hydrate.find("proc mountSharedPanes(")
    check mount >= 0
    let guard = hydrate.find("if not mountsSharedPanes(h.session.frameGate): return", mount)
    check guard > mount and guard < hydrate.find("let r = WebRenderer()", mount)
    check "view.eventLog.note == HiddenSharedPaneNote" in hydrate
    let project = readFile(currentSourcePath.parentDir / ".." / "hydrate" / "session_project.nim")
    check "if not mountsSharedPanes(s.frameGate):\n    result.hideSharedPanes()" in project
    check hydrate.count("h.pendingQuery = h.session.stopQuery(") == 1
    check "h.pendingQuery = positionQuery(" notin hydrate
    # The session is opened with the page's own decision, not with a constant.
    check hydrate.count("frameGate = islandFrameGate(ui.island)") == 1
    check hydrate.count("shownFiles = islandSourcePaths(ui.island)") == 1
    # The gate is compiled for the browser, so it must not reach the module that
    # hashes (`blocktracer/chain/frame_names`).
    let gate = readFile(currentSourcePath.parentDir / ".." / "src" / "debugger" /
                        "live_frame_gate.nim")
    check "import blocktracer/chain/source_display" notin gate
    check "import blocktracer/chain/frame_names" in gate

  test "an island written without a decision shows no live row's name":
    let g = islandFrameGate(encodeSourceIsland(EditorPane()))
    check g.gated and g.shown.len == 0
    check not mountsSharedPanes(g)

  test "a trace that is not at the address its pointers give is never loaded":
    # The tree is written with FeeJuice shown. Removing its source pointer moves
    # the trace address the client derives (the display decision is one of its
    # inputs), so nothing is published there; the trace written under the
    # earlier decision is still in the tree, at the earlier address. The page
    # must hand the engine neither: no container to load, so no hydration.
    let outDir = servedTree("moved", bound = true)
    defer: removeDir outDir
    let before = debugSessionFor(newDataRoot(outDir), Chain, Tx)
    check before.containerPath.len > 0
    # CONTROL: while the manifest is at the derived address, the page names the
    # container, and offers it for download.
    let shown = debugPage(before)
    check ("data-trace=\"/" & before.containerPath & "\"") in shown
    check "download=\"trace.ct\"" in shown
    check before.phase == spFetching
    check NoRecordingHereNote notin shown
    let pointer = outDir / "src" / Chain / FeeJuiceClass / "current.json"
    check fileExists(pointer)
    removeFile pointer
    # The earlier trace is still published: what keeps it off the page is the
    # address, not a missing file.
    check fileExists(outDir / before.containerPath)
    let after = debugSessionFor(newDataRoot(outDir), Chain, Tx)
    check after.containerPath == ""
    let html = debugPage(after)
    check before.containerPath notin html
    check "data-trace=\"\"" in html
    check "download=\"trace.ct\"" notin html
    # And there is no session: no toolbar, no phases of a load that will not happen,
    # no step count of any recording, and nothing to ask for.
    check not after.hasFrame
    check after.phase == spNotPublished
    check NoRecordingHereNote in html
    for absent in ["class=\"phaserail\"", "class=\"dbgctl\"", "1,315", "1315",
                   "Generate trace", "id=\"" & SourceIslandId & "\""]:
      check absent notin html
    check "class=\"phaserail\"" in shown and "class=\"dbgctl\"" in shown
    check "data-total-steps=\"0\"" in html
    # Nor does any banner speak of a recording that is not here.
    check after.integrity == siUnknown and after.scopeTitle == ""
    # Both of the transaction's addresses serve that page.
    for route in ["/" & Chain & "/tx/" & Tx, "/" & Chain & "/tx/" & Tx & "/debug"]:
      let page = renderRoute(newDataRoot(outDir), route)
      check page.status == 200
      check NoRecordingHereNote in page.body
      check before.containerPath notin page.body

  test "a one-step frame of a withheld class between shown steps is held back":
    # Steps 0..9 and 11..19 ran in class A, step 10 in class B, which is withheld.
    # The B frame opens at static step 10, so the engine reports it at tick 11.
    var classes: seq[string]
    for i in 0 ..< 20: classes.add (if i == 10: "B" else: "A")
    let g = gateOver(classes, ["B"])
    var r = LiveRow(tick: 11, name: "B::f", file: "b.nr", line: 3)
    g.gateLiveFrame(r.tick, r.name, r.file, r.line)
    check r.name == BytecodeFrameName and r.file == "" and r.line == 0
    # CONTROL: the A frame that opens at step 11 (tick 12) is shown.
    var a = LiveRow(tick: 12, name: "A::g", file: "a.nr", line: 7)
    g.gateLiveFrame(a.tick, a.name, a.file, a.line)
    check a.name == "A::g" and a.file == "a.nr" and a.line == 7

  test "a page whose decision cannot be read shows no row's debug information":
    for raw in ["", "not json", "{}", """{"frameGate": null}""",
                """{"frameGate": {"gated": true}}""",
                """{"frameGate": {"gated": true, "shown": [[0]]}}""",
                """{"frameGate": {"gated": "no"}}"""]:
      let g = islandFrameGate(raw)
      check g.gated
      check not mountsSharedPanes(g)
      check not g.liveFrameShown(15)
    # A tick past every shown range is not shown either.
    let g = gateOver(["A", "A"], ["B"])
    check g.liveFrameShown(1)
    check not g.liveFrameShown(2)
    check not g.liveFrameShown(-1)

  test "CONTROL: an ungated page, and the gate's round trip":
    let ungated = islandFrameGate("""{"frameGate": {"gated": false}}""")
    check not ungated.gated
    check mountsSharedPanes(ungated)
    check gated(rows, ungated) == rows
    let g = gateOver(["A", "", "A", "A", "B"], ["B"])
    check g.shown == @[(lo: 0, hi: 1), (lo: 2, hi: 4)]
    check liveFrameGateFromJson(g.toJson) == g

# ── The premise of the unresolved-class control, on the container ──────
#
# The recorder positions a step only through the source map of a class whose
# artifact resolved, and opens a frame named from debug information only through
# that map's inline call chain. A class with no such map is recorded at the
# bytecode level: its steps sit in the recording's own bytecode listing
# (`<workdir>/<tx>.avm`), its frame carries the recorder's own name
# (`context<N>`), and its steps carry only the recorder's per-step registers.
# What follows reads that back out of the published container.

const
  RecorderRegisters = ["contractAddress", "opcode", "contextId", "l2Gas", "daGas"]
    ## The per-step values the recorder writes for every instruction, whatever
    ## the class: AVM registers, not variables named by debug information.

proc publishedArtifacts(outDir: string): JsonNode =
  ## `native.replay.artifacts` of the transaction object published for `Tx`.
  for f in walkDirRec(outDir / "d" / Chain / "tx"):
    if f.extractFilename == Tx & ".json":
      return parseJson(readFile(f)){"native"}{"replay"}{"artifacts"}
  doAssert false, "no published transaction object for " & Tx

proc capturedTx(): JsonNode =
  ## The capture's own record of `Tx`, as the producer wrote it.
  let snap = parseJson(readFile(currentSourcePath.parentDir / ".." / "fixtures" /
                                "chain" / Chain / "snapshot.json"))
  for t in snap["transactions"]:
    if t{"txHash"}.getStr == Tx: return t
  doAssert false, "the capture holds no " & Tx

proc decodedContainer(outDir: string): JsonNode =
  ## The container the served page names for `Tx`, decoded by the trace format's
  ## reader into the `ct-print --full` document.
  let s = debugSessionFor(newDataRoot(outDir), Chain, Tx)
  doAssert s.containerPath.len > 0, "the served page names no container"
  let path = outDir / s.containerPath.strip(leading = true, trailing = false,
                                            chars = {'/'})
  let r = openNewTrace(path)
  doAssert r.isOk, "the published container does not decode: " & r.error
  var reader = r.get
  buildFullDocument(reader, FullOpts())

type ClassReading = object
  steps, frames: int
  debugData: seq[string]   ## each thing seen that came from debug information

proc argAddress(call: JsonNode): string =
  for a in call{"args"}:
    if a{"varname"}.getStr == "contractAddress": return a{"value"}{"text"}.getStr

proc stepAddress(step: JsonNode): string =
  for v in step{"vars"}:
    if v{"varname"}.getStr == "contractAddress": return v{"value"}{"text"}.getStr

proc readClass(doc: JsonNode, addresses: openArray[string],
               bytecodePath: string): ClassReading =
  ## Everything the container records for the contracts at `addresses`, and every
  ## part of it that is not the recorder's own: a step placed in any file but the
  ## bytecode listing, a frame or step function name the recorder does not write,
  ## a frame argument or step value other than the recorder's registers.
  let mine = @addresses
  for e in doc["events"]:
    case e{"kind"}.getStr
    of "call_entry":
      if e.argAddress notin mine: continue
      inc result.frames
      let fn = e{"function"}.getStr
      if not isRecorderFrameName(fn):
        result.debugData.add "frame name " & fn
      for a in e{"args"}:
        if a{"varname"}.getStr != "contractAddress":
          result.debugData.add "frame argument " & a{"varname"}.getStr & " of " & fn
    of "step":
      if e.stepAddress notin mine: continue
      inc result.steps
      let at = "step " & $e{"step_index"}.getInt
      if e{"path"}.getStr != bytecodePath:
        result.debugData.add at & " in " & e{"path"}.getStr & ":" & $e{"line"}.getInt
      if not isRecorderFrameName(e{"function"}.getStr):
        result.debugData.add at & " in function " & e{"function"}.getStr
      for v in e{"vars"}:
        if v{"varname"}.getStr notin RecorderRegisters:
          result.debugData.add at & " value " & v{"varname"}.getStr
    else: discard

suite "a class that resolved to no artifact puts no debug information in the container":
  test "the ungated control page's container carries none from that class":
    let outDir = servedTree("container-unresolved", bound = true)
    defer: removeDir outDir
    # The page this premise is for: the control above, ungated.
    check not servedGate(outDir).gated

    # Which contracts ran in a class that resolved to nothing, by the records the
    # gate reads. The control's class is one of them.
    var unresolved, resolved: seq[string]
    for a in publishedArtifacts(outDir):
      if a{"resolved"}.getBool: resolved.add a{"address"}.getStr
      else: unresolved.add a{"address"}.getStr
      if a{"contractClassId"}.getStr == UnresolvedClass:
        check not a{"resolved"}.getBool
    check unresolved.len == 1 and resolved.len == 1

    let doc = decodedContainer(outDir)
    let bytecodePath = doc["metadata"]["workdir"].getStr & "/" & Tx & ".avm"
    check doc["paths"][0].getStr == bytecodePath

    let u = readClass(doc, unresolved, bytecodePath)
    # NOT VACUOUS: the class ran, at length, in this container — as many steps as
    # the producer counted for that contract — under a frame of its own.
    var counted = -1
    for r in capturedTx()["recording"]["contractRungs"]:
      if r{"address"}.getStr in unresolved:
        check not r{"resolved"}.getBool
        counted = r{"steps"}.getInt
    check counted == 351
    check u.steps == counted
    check u.frames == 1
    # THE PREMISE: none of it came from debug information.
    check u.debugData.len == 0
    if u.debugData.len > 0:
      echo "  debug information recorded for an unresolved class:"
      for d in u.debugData[0 ..< min(10, u.debugData.len)]: echo "    ", d

    # The same reading over the class that DID resolve finds its debug
    # information, so the reading above can see it where it is.
    let r = readClass(doc, resolved, bytecodePath)
    check r.steps == 108
    check r.debugData.len > 0
    check r.debugData.anyIt("fee_juice_contract" in it)
    check r.debugData.anyIt("FeeJuice::public_dispatch" in it)

  test "every file and debug name the container interns is the resolved class's":
    # Container-wide, so nothing of the unresolved class hides in a table no step
    # points at: each interned file is the bytecode listing or one of the files
    # the resolved class's artifact carries, no alternate source view is
    # embedded, and each function name is the recorder's own or one a frame or
    # step of the resolved class uses.
    let outDir = servedTree("container-tables", bound = true)
    defer: removeDir outDir
    var resolvedAddr: seq[string]
    for a in publishedArtifacts(outDir):
      if a{"resolved"}.getBool: resolvedAddr.add a{"address"}.getStr
    var artifactFiles: seq[string]
    for a in capturedTx()["artifacts"]:
      if a{"resolved"}.getBool:
        for f in a{"sources"}: artifactFiles.add f{"path"}.getStr
    check artifactFiles.len == 32
    let doc = decodedContainer(outDir)
    let bytecodePath = doc["metadata"]["workdir"].getStr & "/" & Tx & ".avm"
    check doc["paths"].len > 1
    for p in doc["paths"]:
      check p.getStr == bytecodePath or p.getStr in artifactFiles
    check doc["source_views"].len == 0
    var usedByResolved: seq[string]
    for e in doc["events"]:
      case e{"kind"}.getStr
      of "call_entry":
        if e.argAddress in resolvedAddr: usedByResolved.add e{"function"}.getStr
      of "step":
        if e.stepAddress in resolvedAddr: usedByResolved.add e{"function"}.getStr
      else: discard
    check doc["functions"].len > 1
    for f in doc["functions"]:
      let ok = isRecorderFrameName(f.getStr) or f.getStr in usedByResolved
      check ok
      if not ok: echo "  function name of no resolved class: ", f.getStr

# ── What a gated page's container may carry where it is served ───────────────────
#
# The gate decides what the page DRAWS. What a reader could take out of the container
# itself is decided earlier: the publish decodes every container it serves and refuses
# the run over debug data of a class the decision withholds (`verify/publish_scan`).
# The case asks that scan about trees ingested and served as the cases above do it.

proc withheldDataFindings(outDir, chain, tx: string): tuple[withheld, containers: int] =
  ## The publish scan's findings of withheld debug data over the container of `tx` in
  ## `outDir`, published into an empty store, and how many containers `tx` has there.
  let storeDir = outDir & "-store"
  removeDir storeDir
  defer: removeDir storeDir
  var container = ""
  for f in walkDirRec(outDir / "t", relative = true):
    if f.extractFilename != "manifest.json": continue
    let m = parseJson(readFile(outDir / "t" / f))
    if m{"tx"}.getStr == tx:
      container = "t/" & f.parentDir & "/" & m{"container"}{"file"}.getStr("trace.ct")
  let keys = servedKeysOfRun(outDir, @[chain])
  for f in servedContainerFindings(newLocalObjectStore(storeDir), outDir, keys,
                                   publishScanInputs()):
    if container.len > 0 and f.startsWith(container & ": [withheld-debug-data]"):
      inc result.withheld
  result.containers = keys.countIt(it == container)

suite "a container with a withheld class's debug information is not published":
  test "the tree of the gated page is refused, and the tree of the ungated one is not":
    # A recording that ran FeeJuice and nothing else, so that the one difference between
    # the two trees is whether its records state the class's binding. (Beside a withheld
    # class the scan also refuses a shown class's file that no step stands in.)
    const OneClassChain = "aztec-testnet"
    const OneClassTx = "0x20ed5b91fae2fc7e564a062434b305d1c250ecad93da70e8e46e7f124d26185f"
    let gatedTree = servedTree("scan-gated", bound = false, chain = OneClassChain)
    defer: removeDir gatedTree
    check servedGate(gatedTree, OneClassChain, OneClassTx).gated
    # Its container does carry the withheld class's names.
    let held = withheldDataFindings(gatedTree, OneClassChain, OneClassTx)
    check held.containers == 1
    check held.withheld > 0
    let shownTree = servedTree("scan-shown", bound = true, chain = OneClassChain)
    defer: removeDir shownTree
    check not servedGate(shownTree, OneClassChain, OneClassTx).gated
    let shown = withheldDataFindings(shownTree, OneClassChain, OneClassTx)
    check shown.containers == 1
    check shown.withheld == 0
