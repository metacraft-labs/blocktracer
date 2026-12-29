## Generate a synthetic demonstration chain using real recorded Noir programs.
##
## The seed and the declared producer inputs determine the published tree.
## tools/fixtures/prepare-recordings.mjs records each original source program
## before generation, using a stable UUIDv7 and logical working directory.
## Containers are copied into the published artifacts and remain untracked.
## Source bundles expose the exact interned paths beside those artifacts.

import std/[json, os, strutils, sha1, algorithm, tables]
import ../contract/[model, version, ids, searchidx, identifier_encoding,
                    chain_profile]
import ./entrypages
# `encodeContainer` and the closed `ContainerEncoding` set: the generator is the
# second producer writing into `/t/**` and must store containers the same way
# the ingest does.
import ../publish/encoding
import ../contract/container_encoding
# The display decision of a trace's address, read from the pointers this
# generator publishes, by the function the client derives the address with.
import ../chain/display_decision
import ../chain/source_display

type
  DemoConfig* = object
    outDir*: string
    seed*: string
    traceFixturePath*: string
    traceSourcesDir*: string  ## directory holding the traced program's sources,
                              ## published as content-addressed source bundles
                              ## (Source-Resolution.md §5). Its layout under
                              ## `src/` must match the paths the container
                              ## interns, or a step resolves to no source line.
    chain*: string            ## the slug the demo tree publishes under; "" =>
                              ## `DemoChainSlug`. It is a parameter because `aztec`
                              ## now belongs to the real mainnet capture, and a
                              ## fixture must be able to be told where to stand.
    generation*: string       ## generation label; "" => "1" (the M5c default).
    containerEncoding*: ContainerEncoding
      ## ── HOW THIS GENERATOR'S `/t/**/trace.ct` IS STORED (CCP-6) ──────────
      ##
      ## The same field `chain/ingest.nim`'s `IngestConfig` carries, and for the
      ## same reason: a published tree has TWO producers writing containers into
      ## one `/t/**`, and a tree where one of them pre-compresses and the other
      ## does not is a tree whose objects answer the same question two ways.
      ##
      ## Measured 2026-10-14 before this field existed: `nix build .#default`
      ## produced 25 containers of which the ingest's 10 were brotli with
      ## `container.encoding: "br"` in their manifests and the generator's 15
      ## were raw with no encoding field — including six copies of
      ## `zk_shields.ct`, which the compact conversion had just made 732,258
      ## bytes each. 4.4 MB of inflated members served uncompressed.
      ##
      ## `ceIdentity` is the zero value, so a caller that does not set it writes
      ## exactly the bytes this generator has always written.
    tourDir*: string          ## `fixtures/trace/tour` — the capability tour's corpus.
                              ## "" => no tour block, which is what every consumer
                              ## that only wants the M5c tree should get. When set,
                              ## every program in `tourDir/manifest.json` is published
                              ## as one transaction carrying ITS OWN container bytes
                              ## and ITS OWN source bundle. That is the whole point:
                              ## before the tour, one recording stood behind every
                              ## transaction on this chain, so "open a transaction"
                              ## and "open the fixture" were the same act.
    extraBlocks*: seq[int]     ## heights appended after 102, each carrying one new
                               ## public transaction. Empty => the byte-identical
                               ## M5c generation-1 tree. This is what lets the M8
                               ## publisher exercise a real incremental delta:
                               ## `extraBlocks = @[103]` at `generation = "2"`
                               ## regenerates the whole tree with block 103 added,
                               ## every generation-1 object staying byte-identical
                               ## (so key-existence skips it) and the pointer
                               ## flipping to the sealed generation 2.

type
  TourProgram* = object
    ## One entry of `fixtures/trace/tour/manifest.json`.
    ##
    ## The corpus is read at generation time rather than compiled in, for the same
    ## reason the container is: it is data about a recording, and a copy of it in
    ## Nim would be a second place for the numbers to be wrong.
    id*, package*, title*, summary*: string
    capabilities*: seq[string]
    language*: seq[string]
    containerPath*, sourcesDir*: string
    steps*, frames*: int
    ending*: ExecutionEnding
      ## How this program's recording ends, from its declared capabilities.
      ##
      ## `failure` is the capability whose whole content is "this recording
      ## stops on a constraint that did not hold" — the manifest's own registry
      ## defines it as "An execution that stops on a constraint", and the
      ## program's expectations spell out which assertion and on what values.
      ## Reading it here is the same act as reading `trace.steps`: the corpus
      ## states what its recordings contain, and when a claim turned out wrong
      ## the corpus was re-recorded rather than the claim weakened
      ## (`fixtures/trace/tour/README.md`).
      ##
      ## Every tour program is one or the other and none is `eeUnstated`: they
      ## are nine programs whose endings the corpus states, so declining to say
      ## would be withholding a fact this producer has.

const
  TourBlockHeight* = 90
    ## The tour's block sits BELOW the M5c tree's 100–102, and the reason is the
    ## capture harness rather than the chain.
    ##
    ## `tools/capture/lib/entities.mjs` walks transactions newest block first and
    ## every debugger view pins its subject by what the trace IS — "the first
    ## transaction whose trace is ready", "…divergent", "…on-demand". A new
    ## ready transaction ABOVE 102 would become `readyTx` and silently re-point
    ## the flagship `debugger` view and five pane views onto a different session,
    ## superseding every review recorded against them.
    ##
    ## Below the walk they add subjects without moving one. It is the same
    ## argument that put txF–txJ at the END of block 100, applied to a whole
    ## block; `client/tests/test_explorer_breadth.nim` is where it is checked.
    ##
    ## Block 89 is never published, so this block's parent is unindexed — the
    ## same `parentIndexed = false` case block 100 already exercises, now with a
    ## second instance rather than a unique one.

proc synthHash(seed, kind: string, n: int): string =
  ## Deterministic 32-byte (0x + 40 hex) synthetic hash.
  "0x" & toLowerAscii($secureHash(seed & "|" & kind & "|" & $n))[0 .. 39]

proc readTour*(tourDir: string): seq[TourProgram] =
  ## The capability tour's corpus, in manifest order.
  ##
  ## Order is the manifest's, not the filesystem's: it is the order a visitor
  ## reads the tour in, and a directory listing would make it alphabetical and
  ## therefore meaningless.
  if tourDir.len == 0: return
  let manifestPath = tourDir / "manifest.json"
  if not fileExists(manifestPath):
    raise newException(IOError, "tour manifest not found: " & manifestPath)
  let m = parseJson(readFile(manifestPath))
  for p in m["programs"]:
    var prog = TourProgram(
      id: p["id"].getStr, package: p["package"].getStr,
      title: p["title"].getStr, summary: p["summary"].getStr,
      containerPath: tourDir / p["container"].getStr,
      sourcesDir: tourDir / p["sources"].getStr,
      steps: p["trace"]["steps"].getInt,
      frames: p["trace"]["calls"].getInt)
    for c in p["capabilities"]: prog.capabilities.add c.getStr
    for l in p["language"]: prog.language.add l.getStr
    prog.ending =
      if "failure" in prog.capabilities: eeFailedConstraint else: eeCompleted
    # A manifest entry naming a container that is not there would publish a
    # transaction whose debug route cannot open — the one outcome the tour is
    # not allowed to have. Refuse at generation time, where the fix is obvious.
    if not fileExists(prog.containerPath):
      raise newException(IOError,
        "tour program '" & prog.id & "' names a container that is not there: " &
        prog.containerPath & " — re-record with fixtures/trace/tour/record.sh")
    if not dirExists(prog.sourcesDir):
      raise newException(IOError,
        "tour program '" & prog.id & "' names a sources dir that is not there: " &
        prog.sourcesDir)
    result.add prog

proc synthAddr(seed, kind: string, n: int): string =
  ## Deterministic 20-byte (0x + 40 hex) synthetic address.
  "0x" & toLowerAscii($secureHash(seed & "|addr|" & kind & "|" & $n))[0 .. 39]

proc writeJson(cfg: DemoConfig, rel: string, node: JsonNode) =
  let p = cfg.outDir / rel
  createDir parentDir(p)
  # `pretty` with a trailing newline; stable field order => byte-identical output.
  writeFile(p, node.pretty & "\n")

proc writeText(cfg: DemoConfig, rel, body: string) =
  ## Write a rendered artifact (an HTML entry page) verbatim. `body` is already the
  ## complete file content, so output stays byte-identical across runs.
  let p = cfg.outDir / rel
  createDir parentDir(p)
  writeFile(p, body)

proc writeBinary(cfg: DemoConfig, rel, bytes: string) =
  ## Write a binary index shard (`.bin`) verbatim.
  let p = cfg.outDir / rel
  createDir parentDir(p)
  writeFile(p, bytes)

# The demo chain's slug.
#
# IT IS NO LONGER `aztec`, AND THAT IS AN OWNERSHIP CHANGE RATHER THAN A RENAME.
# `aztec` is the Aztec MAINNET's slug — the real chain, captured from a node and served at
# `blocktracer.org/aztec`. The synthetic tree is a fixture, and a fixture that occupies the
# canonical name of the network it imitates is the exact confusion this repository has
# always refused: "two chains at one slug would overwrite each other's blocks and make real
# and generated data indistinguishable in a URL". That sentence was written to keep a real
# chain OFF this slug; it now keeps the demo off it, because the ownership moved and the
# hazard did not.
#
# A `var`, not a `const`, so `generate` can be told which slug to write under; the default
# is what every consumer that does not care should get. `ingest.nim` enforces the
# collision rule in both directions — see `assertSlugAvailable`.
const DemoChainSlug* = "demo"

var chain = DemoChainSlug

# The Aztec recorder pin, as it would appear in the chain registry. The real
# values come from M5a; these are deterministic stand-ins.
#
# `recorderId` is NOT the slug: `aztec-avm` names the recorder, and `ingest.nim` publishes
# the same id for the real chains. It stays as it is.
const
  recorderId = "aztec-avm"
  fixtureRecorderManifest = staticRead(currentSourcePath().parentDir / "../../../fixtures/trace/tour/manifest.json")
  tracerCommit = "noir-fixture-recorder-v6@" & parseJson(fixtureRecorderManifest)["recorder"]["fixturePackageRevision"].getStr
  # Bind addresses to the complete declared producer graph and its invocation,
  # including platform-specific compilation. A changed producer must not publish
  # different bytes under the previous recorder's immutable artifact address.
  recorderBuildInputs =
    fixtureRecorderManifest & "\0" &
    staticRead(currentSourcePath().parentDir / "../../../flake.lock") & "\0" &
    staticRead(currentSourcePath().parentDir / "../../../flake.nix") & "\0" &
    staticRead(currentSourcePath().parentDir / "../../../tools/fixtures/recordings.json") & "\0" &
    staticRead(currentSourcePath().parentDir / "../../../tools/fixtures/prepare-recordings.mjs") & "\0" &
    staticRead(currentSourcePath().parentDir / "../../../tools/fixtures/compact-container.nix") & "\0" &
    staticRead(currentSourcePath().parentDir / "../../../tools/chain/compact_container.nim") & "\0" &
    # The `meta.dat` 7 regeneration preparation applies after the producer
    # (since 2026-10-28) is part of the producer graph too.
    staticRead(currentSourcePath().parentDir / "../../../tools/chain/meta_dat_v7.nim") & "\0" & hostOS & "/" & hostCPU
  # Preparation converts every demo recording to the compact CTFS profile.
  traceSchema = "ctfs/v6"
  profileName = "default"
  tsv = "1"

  # --- The REAL execution summary of the packaged `noir_space_ship` trace ------
  # These are not invented numbers. They are what `ct-print --summary` reports for
  # `fixtures/trace/noir_space_ship/zk_shields.ct`, and `tcontract` asserts the
  # manifests still agree with the vendored container, so re-recording the fixture
  # without updating them fails the suite rather than silently publishing a lie.
  # It did exactly that: re-recording at the 2026-10 revision took `tcontract`
  # red on `frames` and on `container.bytes`, which is the mechanism working.
  traceSteps = 1315         ## ct-print: steps — UNMOVED by the re-recording
  traceFrames = 81          ## ct-print: calls. MOVED 80 -> 81, and the program did
                            ## not gain a call: the 2026-10 writer wraps every
                            ## recording in a synthetic `<toplevel>` frame at depth
                            ## 0 whose only child is `main`. Measured in the bytes —
                            ## the function table now begins `"<toplevel>", "main"`,
                            ## and the `<toplevel>` `call_entry` has
                            ## `parent_call_key: -1`. This constant stays a verbatim
                            ## ct-print reading, as the comment above requires, so
                            ## it carries the frame.
  traceLanguage = "noir"
  # The producer package identity is declared in the shared corpus manifest.
  nargoVersion = "1.0.0-beta.26"
  # Search-index parameters (Search-And-Routing §5.3, §6). Version-addressed and
  # independent of the contract version; the depths are small for the demo's tiny
  # dataset and are recomputable for the real pipeline (documented D4/D5).
  nameIdxVersion = "1"  ## the curated name corpus does not grow with new blocks,
                        ## so its version is fixed; the hash index is versioned by
                        ## generation instead (see `generate`).
  hashPrefixLen = HashShardPrefixLen
    ## Hex chars of the hash that select a hash-index shard. Read from the
    ## contract rather than restated: the exporter builds a GLOBAL index over
    ## every chain at the same path, and two writers disagreeing about the
    ## shard depth would publish a tree where half the shard names are wrong.
  nameShardBits = 1      ## low bits of the term hash that select a name shard (2 shards)

# std/sha1 uses C memory helpers on this compiler, so hash the immutable
# compile-time inputs once at module initialization rather than in the Nim VM.
let recorderVersion = "demo-fixture-v6-" & $secureHash(recorderBuildInputs)

proc demoIdentifierEncoding(): ChainIdentifierEncoding =
  ## HOW THIS CHAIN WRITES ITS IDENTIFIERS — ONE DECISION FOR THIS PRODUCER.
  ##
  ## `writeRegistry` publishes it and `generate` derives every sharded object path
  ## from it, and they are two procs, so the decision is a function rather than a
  ## local: two `hexIdentifierEncoding()` calls in two procs would be two places
  ## that could come to disagree, which is exactly what the registry member exists
  ## to prevent. A change here moves the declaration and the keys together, or it
  ## moves neither.
  ##
  ## `hex` is right for this chain for its own measured reason: `synthAddr` emits
  ## `0x` + 40 lowercase hex and every synthetic hash here is the same shape.
  hexIdentifierEncoding()

const DemoOrderingKind* = tokBlockIndex
  ## WHICH QUANTITY SEQUENCES THIS CHAIN'S TRANSACTIONS — ONE DECISION FOR THIS
  ## PRODUCER, for `demoIdentifierEncoding`'s reason.
  ##
  ## Every `TxOrder` this generator constructs takes its kind from here, and
  ## `writeRegistry` declares the same constant, so the registry's claim about
  ## this chain and the rows it published cannot come to disagree. Two literals
  ## in two procs would be two places to drift, which is what
  ## Static-Site-Architecture.md §2.3's union exists to prevent one level down.
  ##
  ## This chain is a synthetic one whose blocks are numbered and whose
  ## transactions carry an index within their block, so `blockIndex` is what its
  ## rows are and not an assumption about chains in general.

proc recorderRef(): RecorderRef =
  RecorderRef(id: recorderId, build: recorderBuildHash(recorderId, recorderVersion),
              version: recorderVersion)

proc profileRef(): ProfileRef =
  ProfileRef(name: profileName, hash: profileHash(profileName))

proc writeRegistry(cfg: DemoConfig) =
  ## ADD this chain to the registry; never replace the file.
  ##
  ## It used to write the whole registry, which was correct while the demo ran first and
  ## was the only producer to have written one. It is not correct now: the live captures
  ## publish BEFORE the demo, so an overwrite here would silently delete `aztec` and
  ## `aztec-testnet` from the registry and leave a tree whose pages exist and whose
  ## chain list does not mention them. `ingest.nim` has merged for exactly this reason
  ## since it was written; this is the same rule, arriving at the other producer.
  let path = cfg.outDir / "registry" / "chains.v" & $ContractVersion & ".json"
  var reg =
    if fileExists(path): parseJson(readFile(path))
    else: %*{"version": ContractVersion, "chains": {}}
  # `identifierEncoding` — DECLARED, ADDITIVE, AND CONSUMED BY SHARD DERIVATION.
  # The same member `ingest.nim` writes, through the same closed set
  # (`contract/identifier_encoding.nim` over
  # `tools/chain/identifier-encodings.json`), so the two producers cannot come to
  # disagree about which tokens exist. Configuration.md §2.1 is the schema, §2.2
  # the additive rule.
  #
  # IT IS `demoIdentifierEncoding()`, WHICH IS ALSO WHAT `generate` KEYS WITH —
  # that function's doc says why this producer's declaration and its derivation
  # have to be one decision.
  let row = %*{
    "recorder": {"id": recorderId, "build": recorderBuildHash(recorderId, recorderVersion),
                 "version": recorderVersion},
    "profile": {"name": profileName, "hash": profileHash(profileName)},
    "traceSchema": traceSchema,
    "identifierEncoding": demoIdentifierEncoding().identifierEncodingNode()
  }
  # THE CHAIN PROFILE — Configuration.md §2.1, additive under §2.2.
  #
  # ONE OF ITS FOUR MEMBERS IS DECLARED HERE AND THREE ARE NOT, and the
  # asymmetry is the point rather than an omission. The ordering kind is a fact
  # this producer knows because it constructs every row (`DemoOrderingKind`, the
  # same constant those rows take their kind from). The other three are facts it
  # does not have: this chain has no node with a retention window, so there is no
  # boundary to measure and no reach to state — and `archive` would be a claim
  # that any historical position is reachable, which is a strong claim to make
  # about a chain that is generated rather than observed. It publishes no
  # instruction listing either, so there is no instruction set to name.
  #
  # Absent is the honest answer for all three, and the consumer distinguishes
  # "nobody said" from every value it could have said.
  row.mergeChainProfile(ChainProfile(
    ordering: ChainOrdering(state: dsDeclared, kind: DemoOrderingKind,
                            token: $DemoOrderingKind)))
  reg["chains"][chain] = row
  cfg.writeJson("registry" / "chains.v" & $ContractVersion & ".json", reg)

proc readSourceFiles(dir: string): seq[tuple[path, content: string]] =
  ## Collect the traced program's sources keyed by the path the CONTAINER interns
  ## (`src/main.nr`, `src/shield.nr`), in sorted order so bundle bytes are stable
  ## across runs and across filesystems with different directory ordering.
  if dir.len == 0 or not dirExists(dir): return
  var rels: seq[string]
  for p in walkDirRec(dir, relative = true):
    rels.add p.replace('\\', '/')
  rels.sort()
  for r in rels:
    result.add (path: r, content: readFile(dir / r))

proc programInputsDigest(files: seq[tuple[path, content: string]]): string =
  ## The actual synthetic program capsule: sorted relative paths and original
  ## bytes, including Nargo.toml and Prover.toml. No generated container bytes
  ## participate in execution identity.
  if files.len == 0: return "" # A generic caller supplied no program capsule.
  var capsule = newJArray()
  for file in files:
    capsule.add %*{"path": file.path, "content": file.content}
  contentHashSha1($capsule)

proc writeSourceBundle(cfg: DemoConfig, codeHash: string,
                       files: seq[tuple[path, content: string]]): string =
  ## Publish one content-addressed source bundle plus its `current.json` pointer
  ## (Source-Resolution.md §5) and return its `sourceBundleId`.
  ##
  ## The separate bundle lets clients resolve each interned path without first
  ## decoding the container's embedded source views.
  var srcs = newJObject()
  for f in files:
    srcs[f.path] = %*{"content": f.content}
  let bundle = %*{
    "schema": ContractVersion,
    "codeHash": codeHash,
    "chain": chain,
    "match": "full",
    "provider": "demo-vendored",
    "language": traceLanguage,
    "compiler": {"name": "nargo", "version": nargoVersion,
                 "settings": {"tracerCommit": tracerCommit}},
    "sources": srcs,
    "debug": newJObject()}
  # `writeJson` emits exactly `pretty & "\n"`, so hashing that string content-
  # addresses the bytes actually published.
  let bundleId = contentHashSha1(bundle.pretty & "\n")
  # The filename must be the id with ONLY its algorithm tag stripped. A consumer
  # reaching the bundle through a manifest's `sourceBundles` has no pointer to
  # read, so it reconstructs this path from the id alone and may not assume any
  # further shortening (blocktracer_client/paths.nim `shortBundleHash`).
  # Truncating here would publish a bundle only the pointer route could find.
  # The pointer names it by that id and by this path, and a reader admits it only
  # when the two are one bundle (`source_display.readSourcePointer`).
  let rel = sourceBundleObjectPath(chain, codeHash, bundleId)
  cfg.writeJson(rel, bundle)
  # Only `current.json` ever moves; bundle objects are immutable (§5).
  cfg.writeJson(sourcePointerPath(chain, codeHash),
    %*{"chain": chain, "codeHash": codeHash, "sourceBundleId": bundleId,
       "bundle": rel})
  bundleId

type Recording = object
  ## Which container a transaction's artifacts carry, and what it contains.
  ##
  ## It exists because the answer stopped being "the one fixture". Before the
  ## capability tour every published execution on this chain carried the SAME
  ## 147,456 bytes, so the container was a property of the generator; now it is a
  ## property of the transaction, and a step count that described some other
  ## recording would be the manifest lying about the bytes beside it.
  containerPath, sourcesDir: string
  steps, frames: int
  ending: ExecutionEnding
    ## How this recording ends. A property of the CONTAINER, which is why it
    ## sits here beside the step count and not on the transaction: the same
    ## reasoning that put `steps` here — a manifest stating an ending that
    ## belonged to some other recording would be lying about the bytes beside
    ## it. `eeUnstated` for the M5c fixture, which nothing has established an
    ## ending for.

proc fixtureRecording(cfg: DemoConfig): Recording =
  ## The M5c tree's recording: the `noir_space_ship` container, whose real
  ## `ct-print --summary` counts are the constants above. `tcontract` asserts the
  ## manifests still agree with the vendored container, so re-recording it
  ## without updating them fails the suite rather than publishing a lie.
  Recording(containerPath: cfg.traceFixturePath, sourcesDir: cfg.traceSourcesDir,
            steps: traceSteps, frames: traceFrames)

proc writeArtifact(cfg: DemoConfig, rec: Recording, txHash, execInputId: string,
                   vs: ValidationStatus, strength: int, oracle: string,
                   codeHash, sourceBundleId, displayDecisionId: string,
                   truncated = false) =
  ## Emit `/t/{shard}/{shard}/{tid}/` — manifest.json + trace.ct — for one
  ## published execution. `traceArtifactId` is DERIVED (Trace-Artifacts §2.1), so
  ## the URL is exactly what the client (and the validator) compute independently.
  ##
  ## `truncated` is §14's "Trace truncated" row as published data: the recorder
  ## reached the profile's budget, so the recording's ending is the budget
  ## rather than the program's end. It does NOT change `steps` or `frames` —
  ## those still describe the prepared flagship container exactly (1315 / 81), because
  ## the container really does carry that many and a manifest that shrank them
  ## to look truncated would be describing a container that is not the one
  ## beside it. The claim is about where the recording STOPS, not about how big
  ## it is, and it is demo data in exactly the way `validation: divergent` on
  ## txC already is — a published verdict over the same completed container.
  let r = recorderRef()
  let p = profileRef()
  let tid = deriveTraceArtifactId(execInputId, r.id, r.build, p.hash, traceSchema,
                                  displayDecisionId)
  let sh = traceShards(tid)
  let dir = "t" / sh.a / sh.b / tid
  # Publish this transaction's finished producer output verbatim. Recording is
  # handled by preparation; publication preserves its bytes and measured facts.
  let bytes = readFile(rec.containerPath)
  # AND ENCODED FOR REST, if this publication asks for it. `bytes` stays the RAW
  # container throughout — every figure the manifest publishes about the
  # container (`bytes`, `hash`) describes what the loader sees, and only
  # `storedBytes`/`storedHash` describe the object. Conflating the two is what
  # `contract/model.nim`'s ContainerRef comment calls "how a 10x and a 21% came
  # to be conflated".
  let encoded = encodeContainer(bytes, cfg.containerEncoding)
  if not encoded.ok:
    raise newException(ValueError,
      "cannot publish the demo container for " & txHash & ": " & encoded.why)
  let storedCt = encoded.data
  createDir(cfg.outDir / dir)
  writeFile(cfg.outDir / dir / "trace.ct", storedCt)
  var bundles = newJObject()
  if sourceBundleId.len > 0:
    bundles[codeHash] = %sourceBundleId
  let manifest = TraceManifest(
    schema: ContractVersion,
    traceArtifactId: tid,
    executionInputId: execInputId,
    chain: chain,
    tx: txHash,
    recorder: r,
    profile: p,
    sourceBundles: bundles,
    container: ContainerRef(file: "trace.ct", bytes: bytes.len, blockSize: 4096,
                            hash: contentHashSha1(bytes),
                            # Omitted entirely under identity, so a tree
                            # published without pre-compression is
                            # byte-identical to one published before CCP-6.
                            encoding: (if cfg.containerEncoding == ceIdentity: ""
                                       else: $cfg.containerEncoding),
                            storedBytes: (if cfg.containerEncoding == ceIdentity: 0
                                          else: storedCt.len),
                            storedHash: (if cfg.containerEncoding == ceIdentity: ""
                                         else: contentHashSha1(storedCt))),
    execution: ExecutionSummary(steps: rec.steps, frames: rec.frames,
                                truncated: truncated, sourceLevel: true,
                                languages: @[traceLanguage],
                                ending: rec.ending),
    validation: ValidationSummary(status: vs, strength: strength),
    validationOracle: oracle,
    prestateStrategy: "self-contained-circuit")
  cfg.writeJson(dir / "manifest.json", manifest.toJson)

type DemoTx = object
  hash: string
  height: int
  index: int
  tourProgram: string        ## the tour program this transaction publishes, or ""
                             ## for the M5c tree's own transactions. It selects the
                             ## container and the sources; it is not a display
                             ## string and never reaches a page.
  facts: TransactionFacts
  txstate: JsonNode
  overlay: TraceSelection
  artifacts: seq[tuple[selector, execInputId: string, vs: ValidationStatus,
                       strength: int, oracle: string, reconstructed: bool,
                       truncated: bool]]

proc contractCodeHash(seed: string, contractIdx: int): string =
  ## The code hash bound to demo contract `contractIdx`.
  ##
  ## Keyed by the CONTRACT, not by the transaction's position in its block.
  ## Static-Site-Architecture.md §2.1a makes source interpretation
  ## code-hash-addressed precisely so that one bundle serves every deployment of
  ## the same bytecode — a code hash keyed by `obIndex` broke that in both
  ## directions: two unrelated contracts at index 0 shared a bundle, and one
  ## contract called from two positions had two. It also made "an unverified
  ## contract" unreachable in the demo tree, because every hash that any
  ## transaction used was also a hash some *other* transaction had published a
  ## bundle for. Contract 3 — the on-demand transaction's target — is now
  ## genuinely unverified, which is §14's "No verified source" row as data.
  synthHash(seed, "code", contractIdx)

proc mkPublicFacts(seed, txHash, blockHash: string, height, index: int;
                   contractIdx: int; feePayerIdx = -1): TransactionFacts =
  ## `feePayerIdx` defaults to the transaction's INDEX IN ITS BLOCK, which is
  ## what the M5c tree has always used and is why its four fee payers are
  ## `feepayer 0..3`.
  ##
  ## The capability tour passes its own, and has to. Its transactions sit at
  ## indices 0..n-1 of block 90 — one per program in `fixtures/trace/tour/
  ## manifest.json` — so the default would have put the first four of them on the
  ## M5c tree's existing fee payers `feepayer 0..3` — silently extending four published
  ## address histories with a second segment. `tools/capture/lib/entities.mjs`
  ## selects `pagedAddress` as "the address whose history spans more than one
  ## block-range segment", and that is currently ONE address; four more would
  ## re-point the view. An addition may not move a subject.
  let contractAddr = synthAddr(seed, "contract", contractIdx)
  let payerIdx = if feePayerIdx >= 0: feePayerIdx else: index
  TransactionFacts(
    chain: chain,
    id: TxId(kind: tikHash, hash: txHash),
    order: TxOrder(kind: DemoOrderingKind, obBlock: blockHash, obHeight: height,
                   obIndex: index),
    outcome: Outcome(overall: ooSucceeded, parts: @[]),
    roles: @[Role(role: "feePayer", address: synthAddr(seed, "feepayer", payerIdx))],
    cost: @[Cost(name: "mana", used: "42000", limit: "100000", price: "1",
                 unit: "mana", token: "FeeJuice", refundable: false)],
    payloadRaw: "0x", payloadSelector: "0x1a2b3c4d", payloadTarget: contractAddr,
    logs: @[],
    codeEdges: @[CodeEdge(address: contractAddr,
                          codeHash: contractCodeHash(seed, contractIdx),
                          boundAt: blockHash)],
    executions: @[Execution(selector: "public",
                            executionInputId: demoExecutionInputId(chain, txHash, "public"))],
    native: %*{"aztec": {"kind": "public-avm-call", "contract": contractAddr}})

proc txstateJson(canonical: bool, finality: string): JsonNode =
  %*{"chain": chain, "canonical": canonical, "finality": finality}

proc build(cfg: DemoConfig): seq[DemoTx] =
  let seed = cfg.seed
  # The overlay advertises the container's size so the client can pick a fetch
  # strategy (whole-object vs range-filled) BEFORE fetching it. Read it from the
  # fixture rather than hardcoding: a re-recorded trace of a different size must
  # not leave the overlay advertising the old one. The validator cross-checks this
  # against the artifact's real file size.
  let tbytes = int(getFileSize(cfg.traceFixturePath))
  # Blocks 100, 101, 102.
  let b100 = synthHash(seed, "block", 100)
  let b101 = synthHash(seed, "block", 101)
  let b102 = synthHash(seed, "block", 102)

  # --- Block 100 ---
  # txA: a plain public AVM call — single execution, trace ready, verdict match.
  block:
    let h = synthHash(seed, "tx", 0)
    let c = synthAddr(seed, "contract", 0)
    var facts = mkPublicFacts(seed, h, b100, 100, 0, 0)
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(availability: taReady, bytes: tbytes, hasValidation: true,
        validation: ValidationSummary(status: vsMatch, strength: 2)))
    result.add DemoTx(hash: h, height: 100, index: 0, facts: facts,
      txstate: txstateJson(true, "finalized"), overlay: ov,
      artifacts: @[(selector: "public",
        execInputId: demoExecutionInputId(chain, h, "public"),
        vs: vsMatch, strength: 2, oracle: "avm-receipt-compare", reconstructed: false, truncated: false)])

  # --- Block 100, continued: the three degraded subjects ---------------------
  #
  # These three are in the OLDEST block on purpose, and the reason is about the
  # capture harness rather than about the chain. `tools/capture/lib/entities.mjs`
  # walks transactions newest block first, and every debugger view pins its
  # subject with `txWithAvailability(...)` — "the FIRST transaction whose trace
  # is ready", "…divergent", "…on-demand". A new ready transaction in block 102
  # would therefore become `readyTx` and silently re-point the flagship
  # `debugger` view, `tx-detail--session` and four pane views onto a different
  # session, superseding every review recorded against them. Placed at the
  # bottom of the walk they add subjects without moving any existing one, which
  # is checked by `client/tests/test_explorer_breadth.nim`.

  # txF: a transaction that REVERTED, with a published, undisputed trace.
  #
  # `debugger--event-log` renders five kinds — call, output, storage write,
  # event, revert — and until now the demo tree gave it four: nothing in it
  # reverted. The pane refuses to manufacture the fifth, and it is right to:
  # txB's `ooPartial` is the Aztec split with BOTH halves succeeded, and
  # drawing a failed constraint over it would be the pane inventing an event
  # the trace never carried. So the fix is a real reverted transaction, and
  # `client/src/debugger/demo_session.nim` appends the revert row off
  # `v.outcome in {ooReverted, ooFailedWithEffects}` with nothing else changed.
  #
  # A revert is a fact about the OUTCOME, not a fault in the recording — the
  # trace is `ready` and its verdict is `match`, because the recorder faithfully
  # recorded a transaction that failed its own constraint. The reason names the
  # assertion the packaged program actually carries (`src/main.nr:35`,
  # `assert(did_survive_positive == true)`), so the metadata pane's revert
  # reason and the event log's terminal row name one constraint rather than two.
  block:
    let h = synthHash(seed, "tx", 5)
    var facts = mkPublicFacts(seed, h, b100, 100, 1, 5)
    facts.outcome = Outcome(overall: ooReverted,
      reason: "assert(did_survive_positive == true) — constraint not satisfied " &
              "at src/main.nr:35",
      parts: @[])
    # A reverted AVM call still pays: the mana it burned before the failing
    # constraint is not refunded, so `used` is the whole limit rather than txA's
    # partial draw. A revert that cost less than a success would be the kind of
    # detail that makes a demo tree unusable as a fixture.
    facts.cost = @[Cost(name: "mana", used: "100000", limit: "100000", price: "1",
                        unit: "mana", token: "FeeJuice", refundable: false)]
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(availability: taReady, bytes: tbytes, hasValidation: true,
        validation: ValidationSummary(status: vsMatch, strength: 2)))
    result.add DemoTx(hash: h, height: 100, index: 1, facts: facts,
      txstate: txstateJson(true, "finalized"), overlay: ov,
      artifacts: @[(selector: "public",
        execInputId: demoExecutionInputId(chain, h, "public"),
        vs: vsMatch, strength: 2, oracle: "avm-receipt-compare", reconstructed: false,
        truncated: false)])

  # txG: a public call whose RECORDING hit the profile's budget — §14's "Trace
  # truncated" row, as published data rather than as a query parameter.
  #
  # `client/src/ssr.nim` already turns `execution.truncated` into `siTruncated`
  # and quantifies it from the manifest's own step and frame counts; nothing
  # published set the flag, so the banner had no subject. It does now.
  #
  # The transaction SUCCEEDED. Truncation is a fact about the recording, not
  # about the transaction, and pairing it with a revert would have made the
  # capture ambiguous in both directions — a truncated recording is precisely
  # one whose ending is missing, so it cannot also be showing the event that
  # ended it. That is why this is a second transaction and not a flag on txF.
  block:
    let h = synthHash(seed, "tx", 6)
    var facts = mkPublicFacts(seed, h, b100, 100, 2, 6)
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(availability: taReady, bytes: tbytes, hasValidation: true,
        validation: ValidationSummary(status: vsMatch, strength: 2)))
    result.add DemoTx(hash: h, height: 100, index: 2, facts: facts,
      txstate: txstateJson(true, "finalized"), overlay: ov,
      artifacts: @[(selector: "public",
        execInputId: demoExecutionInputId(chain, h, "public"),
        vs: vsMatch, strength: 2, oracle: "avm-receipt-compare", reconstructed: false,
        truncated: true)])

  # txH: a second TRACELESS transaction, and the densest one in the tree.
  #
  # After Page-Descriptions §7.0 the metadata page is served only where there is
  # no session, and the tree had exactly one such transaction — txD — which is
  # already `tx-detail`'s subject. `tx-detail--dense` therefore had nowhere to
  # point: capturing txD twice would answer VD.4's
  # `verify_transaction_page_holds_at_extreme_content` with a duplicate.
  #
  # So this is the density case as data: five roles rather than one, five cost
  # rows rather than one, and a raw payload long enough that the raw section is
  # a region rather than a line. It is `onDemand` so the route serves the
  # metadata page, which is the shape the dense view is named for.
  #
  # It targets CONTRACT 0 — txA's contract, whose source bundle is already
  # published — rather than a contract of its own, and that is deliberate.
  # §2.1a makes source interpretation code-hash-addressed exactly so one bundle
  # serves every call into the same bytecode, and giving this transaction a
  # fresh contract would have published an eighth address with code and no
  # bundle. `contractWithSource(false)` takes the lexicographically first such
  # address, and contract 7's happens to sort ahead of contract 3's, so
  # `contract-source--unverified` would have been re-pointed off txD's target
  # onto this one — a named view quietly photographing a different subject,
  # which is the silent baseline move this milestone is supposed to prevent.
  # Verified against the built tree by diffing every selector in
  # `lib/entities.mjs` before and after; contract 3 is still the unverified one.
  block:
    let h = synthHash(seed, "tx", 7)
    var facts = mkPublicFacts(seed, h, b100, 100, 3, 0)
    # Five distinct roles. Aztec separates who authorised a call from who pays
    # for it and from who submitted it, and a page that only ever renders one
    # role has never been asked whether its roles list is a list.
    facts.roles = @[
      Role(role: "feePayer", address: synthAddr(seed, "feepayer", 3)),
      Role(role: "sender", address: synthAddr(seed, "sender", 7)),
      Role(role: "authwitProvider", address: synthAddr(seed, "authwit", 7)),
      Role(role: "sequencer", address: synthAddr(seed, "sequencer", 7)),
      Role(role: "portalContract", address: synthAddr(seed, "portal", 7))]
    # Cost is a vector, never a scalar (Data-Contract `Cost`), and this is the
    # transaction that makes the vector visible: five named resources with
    # different units, different tokens and magnitudes three orders of
    # magnitude apart, which is what the dense view's "cost magnitudes vary"
    # watch-for is asking a reviewer to judge.
    facts.cost = @[
      Cost(name: "mana", used: "1874320", limit: "2000000", price: "1",
           unit: "mana", token: "FeeJuice", refundable: false),
      Cost(name: "daGas", used: "412800", limit: "500000", price: "2",
           unit: "gas", token: "FeeJuice", refundable: false),
      Cost(name: "l2Gas", used: "938114", limit: "1000000", price: "1",
           unit: "gas", token: "FeeJuice", refundable: false),
      Cost(name: "proofSlots", used: "6", limit: "8", price: "1500",
           unit: "slot", token: "FeeJuice", refundable: true),
      Cost(name: "noteHashes", used: "24", limit: "64", price: "0",
           unit: "count", token: "FeeJuice", refundable: false)]
    # A long raw payload: a selector plus sixteen 32-byte ABI words, which is
    # what a batched call actually looks like on the wire. Built by repetition
    # from the transaction's own synthetic hash so it stays a pure function of
    # the seed — a hand-typed blob would be one more literal to keep in step.
    var raw = "0x7f3e21c4"
    for i in 0 ..< 16:
      raw.add synthHash(seed, "calldata", i)[2 .. ^1] & "000000000000000000000000"
    facts.payloadRaw = raw
    facts.payloadSelector = "0x7f3e21c4"
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(availability: taOnDemand))
    result.add DemoTx(hash: h, height: 100, index: 3, facts: facts,
      txstate: txstateJson(true, "finalized"), overlay: ov, artifacts: @[])

  # txI and txJ: Page-Descriptions §7.0's THIRD row, which the tree has never
  # published — "`absent`, `unsupported` → the metadata, with the reason stated.
  # **No debugger, and no pretence of one**".
  #
  # Until now the demo tree carried five `ready`, one `divergent` and two
  # `onDemand` transactions and nothing else, so three of §7.0's five
  # availabilities had a subject and two did not. `txWithAvailability("absent")`
  # threw, no named view could point anywhere, and the two states the product is
  # most careful about in prose — `pages/tx.nim` spends a 12-line comment on why
  # they get no control at all, not even a disabled one — had never been
  # rendered, never been captured and never been looked at by anybody.
  #
  # TWO transactions and not one, because they are two different facts about the
  # world and §14.1a's rule is that presenting either as the other is the
  # failure the catalogue exists to prevent. `absent` is "there is nothing to
  # record"; `unsupported` is "we cannot record it". A single fixture would have
  # made the pair gradeable only against itself.
  #
  # In block 100 and at the END of the walk, for the reason the three above are:
  # `lib/entities.mjs` walks newest block first, `firstTracelessTx` is
  # `tx-detail`'s subject and `densestTracelessTx` is `tx-detail--dense`'s, and
  # both are resolved by CONTENT over that walk. Placed here they add subjects
  # without moving one.
  #
  # Neither introduces an address. Both reuse txA's contract (index 0, whose
  # source bundle is published) and txA's fee payer, so no new address enters
  # `/idx/`, `contractWithSource` cannot re-point, and `addressWithSegments`
  # cannot re-split — the three silent baseline moves txH's comment warns about.

  # txI: an Aztec transaction that is private END TO END — no public component
  # at all, where txB has one of each. The proofs, nullifiers and commitments
  # are published and the call structure is not, and never will be: there is
  # nothing to record, not something we failed to fetch.
  block:
    let h = synthHash(seed, "tx", 8)
    var facts = mkPublicFacts(seed, h, b100, 100, 4, 0)
    facts.roles = @[Role(role: "feePayer", address: synthAddr(seed, "feepayer", 0))]
    facts.native = %*{"aztec": {"kind": "private", "privateFunctions": ["transfer"]}}
    facts.executions = @[Execution(selector: "private",
      executionInputId: demoExecutionInputId(chain, h, "private"))]
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(selector: "private", availability: taAbsent,
        reason: "executed entirely client-side in the private kernel; only " &
                "proofs, nullifiers and commitments are published, so there " &
                "is no call structure to trace"))
    result.add DemoTx(hash: h, height: 100, index: 4, facts: facts,
      txstate: txstateJson(true, "finalized"), overlay: ov, artifacts: @[])

  # txJ: a public call that ran under an AVM revision no recorder is built for.
  # The execution HAS a call structure — that is the difference from txI — and
  # this product cannot get at it. A chain that forks its VM produces exactly
  # this, and it is why `taUnsupported` is a value rather than a synonym for
  # `taAbsent`.
  block:
    let h = synthHash(seed, "tx", 9)
    var facts = mkPublicFacts(seed, h, b100, 100, 5, 0)
    facts.roles = @[Role(role: "feePayer", address: synthAddr(seed, "feepayer", 0))]
    facts.native = %*{"aztec": {"kind": "public-avm-call",
                                "contract": synthAddr(seed, "contract", 0),
                                "avmRevision": "v0.34"}}
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(selector: "public", availability: taUnsupported,
        reason: "this execution ran under AVM revision v0.34, and the pinned " &
                "recorder set covers v0.41 and later"))
    result.add DemoTx(hash: h, height: 100, index: 5, facts: facts,
      txstate: txstateJson(true, "finalized"), overlay: ov, artifacts: @[])

  # --- Block 101 ---
  # txB: the Aztec private/public split — the hardest case, from the first render.
  # The PRIVATE part is structurally unobservable => availability: absent, with a
  # reason, never a failed fetch (§2.3a). The PUBLIC part carries a trace.
  block:
    let h = synthHash(seed, "tx", 1)
    let c = synthAddr(seed, "contract", 1)
    let privId = demoExecutionInputId(chain, h, "private")
    let pubId = demoExecutionInputId(chain, h, "public")
    var facts = TransactionFacts(
      chain: chain,
      id: TxId(kind: tikHash, hash: h),
      order: TxOrder(kind: DemoOrderingKind, obBlock: b101, obHeight: 101, obIndex: 0),
      outcome: Outcome(overall: ooPartial,
        reason: "private-part-succeeded-public-part-succeeded",
        parts: @[%*{"unit": "private", "outcome": "succeeded"},
                 %*{"unit": "public", "outcome": "succeeded"}]),
      roles: @[Role(role: "feePayer", address: synthAddr(seed, "feepayer", 1))],
      cost: @[Cost(name: "mana", used: "88000", limit: "200000", price: "1",
                   unit: "mana", token: "FeeJuice", refundable: false)],
      payloadRaw: "0x", payloadSelector: "0x", payloadTarget: c, logs: @[],
      codeEdges: @[CodeEdge(address: c, codeHash: synthHash(seed, "code", 1), boundAt: b101)],
      executions: @[
        Execution(selector: "private", executionInputId: privId),
        Execution(selector: "public", executionInputId: pubId)],
      native: %*{"aztec": {"kind": "private+public", "contract": c,
                           "privateFunctions": ["transfer"], "publicCall": "settle"}})
    var ov = TraceSelection(chain: chain, tx: h, executions: @[
      ExecTrace(selector: "private", availability: taAbsent,
        # A REASON IS QUOTED VERBATIM BY BOTH SURFACES, SO IT HAS TO BE A
        # SENTENCE. The page renders a producer's `reason` in its own words
        # rather than re-deriving it, which is right — and it means whatever is
        # written here is reader-facing prose, not a log line.
        #
        # It was neither. `aztec private function executed client-side; only
        # proofs …` opened with a lowercase token that reads as a chain SLUG
        # rather than as the protocol's name, and carried no terminal stop, in a
        # pane whose provenance paragraph twenty rows above is fully punctuated.
        # L5 filed it on `debugger/wide/light` in vd9-r1 as two standards for a
        # sentence within 500px, and read the lowercase `aztec` as contradicting
        # the `← demo` in the identity bar.
        #
        # Capitalised rather than renamed: this chain's recorder is `aztec-avm`
        # (registry `chains.v1.json`), so it IS an Aztec-family chain and the
        # privacy model named here is the reason the private part cannot be
        # observed. `Aztec` is the protocol; lowercase `aztec` read as a slug.
        #
        # AND THE SLUG STILL EXISTS, which is a stronger reason to capitalise
        # rather than a weaker one. An earlier version of this comment said
        # `aztec` was "a slug that no longer exists"; L5 checked the built site
        # in vd9-r2 and found `/aztec` alive in the chains index — it is the REAL
        # MAINNET now. So the lowercase token was not merely stale, it named a
        # DIFFERENT CHAIN than the page it appears on, which is `demo`. The
        # claim is unchanged — only its sentence-hood is.
        reason: "Aztec private functions execute client-side; only proofs, " &
                "nullifiers and commitments are published, so there is no " &
                "call structure to trace."),
      ExecTrace(selector: "public", availability: taReady, bytes: tbytes,
        hasValidation: true, validation: ValidationSummary(status: vsMatch, strength: 2))])
    result.add DemoTx(hash: h, height: 101, index: 0, facts: facts,
      txstate: txstateJson(true, "safe"), overlay: ov,
      artifacts: @[(selector: "public", execInputId: pubId, vs: vsMatch,
        strength: 2, oracle: "avm-receipt-compare", reconstructed: false, truncated: false)])

  # txC: a public call whose recorder verdict DIVERGED — the trace still exists and
  # remains inspectable, but the overlay is `divergent` (§ Failure Modes; §6).
  block:
    let h = synthHash(seed, "tx", 2)
    let c = synthAddr(seed, "contract", 2)
    var facts = mkPublicFacts(seed, h, b101, 101, 1, 2)
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(availability: taDivergent, bytes: tbytes, hasValidation: true,
        validation: ValidationSummary(status: vsDivergent, strength: 0)))
    result.add DemoTx(hash: h, height: 101, index: 1, facts: facts,
      txstate: txstateJson(true, "safe"), overlay: ov,
      artifacts: @[(selector: "public",
        execInputId: demoExecutionInputId(chain, h, "public"),
        vs: vsDivergent, strength: 0, oracle: "avm-receipt-compare", reconstructed: false, truncated: false)])

  # --- Block 102 ---
  # txD: a public call whose trace is not published yet — availability onDemand.
  # No `/t/` artifact exists; the client would compute the URL and offer generation.
  block:
    let h = synthHash(seed, "tx", 3)
    let c = synthAddr(seed, "contract", 3)
    var facts = mkPublicFacts(seed, h, b102, 102, 0, 3)
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(availability: taOnDemand))
    result.add DemoTx(hash: h, height: 102, index: 0, facts: facts,
      txstate: txstateJson(true, "pending"), overlay: ov, artifacts: @[])

  # txE: a heuristically-reconstructed trace, verdict unchecked — exercises the
  # `reconstructed` flag (§2.3a) and the `unchecked` verdict for M11.
  block:
    let h = synthHash(seed, "tx", 4)
    let c = synthAddr(seed, "contract", 4)
    var facts = mkPublicFacts(seed, h, b102, 102, 1, 4)
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(availability: taReady, bytes: tbytes, reconstructed: true,
        hasValidation: true, validation: ValidationSummary(status: vsUnchecked, strength: 0)))
    result.add DemoTx(hash: h, height: 102, index: 1, facts: facts,
      txstate: txstateJson(true, "pending"), overlay: ov,
      artifacts: @[(selector: "public",
        execInputId: demoExecutionInputId(chain, h, "public"),
        vs: vsUnchecked, strength: 0, oracle: "none", reconstructed: true, truncated: false)])

  # --- Extra blocks (M8 incremental delta) ---
  # Each appended height carries one plain public AVM call with a ready trace — the
  # simplest new-block-arrives case. Their hashes derive from the height, so gen 1
  # (empty extraBlocks) is untouched and each new block is deterministic. `n` keys
  # the synthetic entities off the height so two extra blocks never collide.
  for eb in cfg.extraBlocks:
    let n = 100 + eb            # 100..102 are used above; eb>=103 => n>=203, distinct
    let h = synthHash(seed, "tx", n)
    let c = synthAddr(seed, "contract", n)
    let bh = synthHash(seed, "block", eb)
    var facts = mkPublicFacts(seed, h, bh, eb, 0, n)
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(availability: taReady, bytes: tbytes, hasValidation: true,
        validation: ValidationSummary(status: vsMatch, strength: 2)))
    result.add DemoTx(hash: h, height: eb, index: 0, facts: facts,
      txstate: txstateJson(true, "finalized"), overlay: ov,
      artifacts: @[(selector: "public",
        execInputId: demoExecutionInputId(chain, h, "public"),
        vs: vsMatch, strength: 2, oracle: "avm-receipt-compare", reconstructed: false, truncated: false)])

  # --- Block 90: the capability tour ----------------------------------------
  #
  # One transaction per program in `fixtures/trace/tour`, each carrying that
  # program's OWN container and that program's OWN sources. This is the whole
  # change: until now every published execution on this chain carried the same
  # 147,456 bytes, so opening any transaction opened the same recording, and the
  # chain could not answer "what can this debugger show me?" with anything but
  # one answer repeated ten times.
  #
  # Every one of them is `taReady` / `vsMatch`: they are recordings of programs
  # that ran, and there is nothing degraded about any of them. The degraded
  # states have their own subjects in block 100 and keep them.
  #
  # The contract index is `500 + i`, disjoint from the M5c tree's 0..6 and from
  # the `extraBlocks` range, so each program gets its own address and its own
  # code hash — which is what makes its source bundle its own rather than one
  # bundle shared by every program while each claimed to be a different one.
  let tour = readTour(cfg.tourDir)
  for i, prog in tour:
    let n = 500 + i
    let h = synthHash(seed, "tx", n)
    let bh = synthHash(seed, "block", TourBlockHeight)
    var facts = mkPublicFacts(seed, h, bh, TourBlockHeight, i, n,
                              feePayerIdx = n)
    let ctBytes = int(getFileSize(prog.containerPath))
    var ov = TraceSelection(chain: chain, tx: h, hasSingle: true,
      singleTrace: ExecTrace(availability: taReady, bytes: ctBytes, hasValidation: true,
        validation: ValidationSummary(status: vsMatch, strength: 2)))
    result.add DemoTx(hash: h, height: TourBlockHeight, index: i,
      tourProgram: prog.id, facts: facts,
      txstate: txstateJson(true, "finalized"), overlay: ov,
      artifacts: @[(selector: "public",
        execInputId: demoExecutionInputId(chain, h, "public"),
        vs: vsMatch, strength: 2, oracle: "avm-receipt-compare",
        reconstructed: false, truncated: false)])

proc generate*(cfg: DemoConfig): int =
  ## Emit the full demo tree. Returns the number of top-level objects written
  ## (for the CLI's summary line).
  let seed = cfg.seed
  # The slug this tree publishes under, set before anything is written. Every proc below
  # reads the module-level `chain`, so this one assignment scopes the whole generation.
  chain = if cfg.chain.len > 0: cfg.chain else: DemoChainSlug
  # The generation label and the generation-versioned hash index. Both default to
  # "1" (the M5c tree) and move together when a new generation is emitted, so a
  # sealed generation's `/idx/hash/{gen}/**` is immutable at a distinct path rather
  # than an in-place rewrite (Publishing-And-Caching §4: version in the path).
  let gen = if cfg.generation.len > 0: cfg.generation else: "1"
  let hashIdxVersion = gen
  let tour = readTour(cfg.tourDir)
  # The tour's block comes FIRST in height order and therefore LAST in every
  # newest-first walk. See `TourBlockHeight`.
  let heightList = (if tour.len > 0: @[TourBlockHeight] else: @[]) &
                   @[100, 101, 102] & cfg.extraBlocks
  # THE SAME DECLARATION `writeRegistry` JUST PUBLISHED, used to derive every
  # sharded object path below. One function answers for both — see
  # `demoIdentifierEncoding` — so this tree cannot declare one encoding and key
  # another.
  #
  # AND THE PATHS ARE BUILT BY THE FUNCTIONS THE CLIENT USES. Handing this value
  # to `shardKeyFor` and then naming the object with the raw identifier is two
  # decisions again, and it writes a folded shard beside an unfolded name; the
  # builders in `contract/shards.nim` derive both segments from one expression.
  let identifierEncoding = demoIdentifierEncoding()
  createDir cfg.outDir
  cfg.writeRegistry()

  let txs = build(cfg)

  # Each tour program's recording, by program id. `build` put the id on the
  # transaction; this is where it becomes bytes.
  var tourRec = initTable[string, Recording]()
  var tourById = initTable[string, TourProgram]()
  for prog in tour:
    tourRec[prog.id] = Recording(containerPath: prog.containerPath,
                                 sourcesDir: prog.sourcesDir,
                                 steps: prog.steps, frames: prog.frames,
                                 ending: prog.ending)
    tourById[prog.id] = prog

  # The traced program's sources, published once per code hash as a content-
  # addressed bundle (Source-Resolution.md §5). Read once: the bundle body is a
  # pure function of these bytes plus the code hash, so the tree stays
  # byte-identical at a given seed.
  let srcFiles = readSourceFiles(cfg.traceSourcesDir)

  # Group transactions by block.
  var blocks: seq[tuple[hash: string, height: int, parent: string, txs: seq[string]]]
  for height in heightList:
    let bh = synthHash(seed, "block", height)
    let parent = if height == 100: synthHash(seed, "block", 99)
                 else: synthHash(seed, "block", height - 1)
    var bt: seq[string]
    for t in txs:
      if t.height == height: bt.add t.hash
    blocks.add (bh, height, parent, bt)

  # Hash-index entries (§5): every hash-addressable entity that has an entry page —
  # blocks, transactions and the demo address — so the global hash → (chain, kind)
  # map resolves each of them without knowing the chain up front.
  var hashEntries: seq[HashEntry]

  # Block details (content-addressed) + tx facts + txstate + overlays + artifacts.
  # Each block/transaction also gets its pre-rendered HTML entry page (§2, §4.2).
  for b in blocks:
    let bd = BlockDetail(chain: chain, hash: b.hash, height: b.height,
                         parentHash: b.parent, transactions: b.txs)
    let bdJson = bd.toJson
    cfg.writeJson(blockPath(chain, b.hash, identifierEncoding), bdJson)
    cfg.writeText(chain / "block" / b.hash / "index.html",
                  renderBlockPage(chain, b.hash, bdJson))
    hashEntries.add HashEntry(encoding: identifierEncoding.encodingFor(KindBlock),
                              identifier: b.hash, chain: chain, kind: hkBlock)
  for originalTx in txs:
    var t = originalTx
    let rec = if t.tourProgram.len > 0: tourRec[t.tourProgram]
              else: cfg.fixtureRecording
    let files = if t.tourProgram.len > 0: readSourceFiles(rec.sourcesDir)
                else: srcFiles
    let inputDigest = programInputsDigest(files)
    for artifact in t.artifacts.mitems:
      let bound = demoExecutionInputId(chain, t.hash, artifact.selector, inputDigest)
      artifact.execInputId = bound
      for execution in t.facts.executions.mitems:
        if execution.selector == artifact.selector:
          execution.executionInputId = bound
    let factsJson = t.facts.toJson
    cfg.writeJson(txFactsPath(chain, t.hash, identifierEncoding), factsJson)
    var st = t.txstate
    st["tx"] = %t.hash
    # Where the source-display rule judges the chain, every txstate states whether
    # the transaction binds its classes (Source-Resolution §4.4): this generation's
    # fixtures name the classes they ran, so none is withheld.
    if sourceDisplayInScope(chain, recorderId, @[]):
      st["sourceWithheld"] = newJNull()
    cfg.writeJson(txStatePath(chain, gen, t.hash, identifierEncoding), st)
    let ovJson = t.overlay.toJson
    cfg.writeJson(traceSelectionPath(chain, tsv, t.hash, identifierEncoding),
                  ovJson)
    if t.artifacts.len > 0:
      # Publish the source bundle for the code this transaction executed, then
      # name it from every one of that transaction's manifests. The bundle is
      # keyed by code hash, so a contract's source is stored once however many
      # executions reference it (Trace-Artifacts.md §2.5).
      let codeHash = if t.facts.codeEdges.len > 0: t.facts.codeEdges[0].codeHash
                     else: ""
      # A tour transaction publishes ITS program's recording and ITS program's
      # sources. Other transactions publish the flagship recording generated
      # from the original M5c program and its prover inputs.
      var bundleId = ""
      if codeHash.len > 0 and files.len > 0:
        bundleId = cfg.writeSourceBundle(codeHash, files)
      # THE DISPLAY DECISION, an input of the trace's address (Trace-Artifacts.md
      # §2.1a), read back from the pointers just written for this transaction's
      # code hashes, as the client reads it. This generation declares itself
      # synthetic, so its fixture bundles are admitted where the rule judges the
      # chain (`source_display.isSyntheticFixtureBundle`).
      var hashes: seq[string]
      for e in t.facts.codeEdges: hashes.add e.codeHash
      let decision = decisionFromPointers(chain, hashes,
        sourceDisplayInScope(chain, recorderId, @[]), true,
        fileReader([cfg.outDir]))
      if decision.error.len > 0:
        raise newException(ValueError,
          "cannot derive the display decision of " & t.hash & ": " & decision.error)
      for a in t.artifacts:
        cfg.writeArtifact(rec, t.hash, a.execInputId, a.vs, a.strength, a.oracle,
                          codeHash, bundleId, decision.id, a.truncated)
    cfg.writeText(chain / "tx" / t.hash / "index.html",
                  renderTxPage(chain, t.hash, factsJson, st, ovJson))
    hashEntries.add HashEntry(encoding: identifierEncoding.encodingFor(KindTransaction),
                              identifier: t.hash, chain: chain, kind: hkTx)

  # ---- Address history: every participating address, segmented by block ------
  #
  # Static-Site-Architecture.md §2.2. An address's history is stored as
  # IMMUTABLE segments keyed by block range, never as ordinal pages, and the
  # generation's `addr` object lists the segments that exist "and their display
  # order".
  #
  # Two things changed here for M9, and both were needed before the address page
  # (§9) and the contract-source page (§10) could be anything but a stub:
  #
  #   * **Every participating address is indexed**, not one hand-picked fee
  #     payer. An address participates if it holds a role, is the payload
  #     target, or carries a code edge. Before this, five of the tree's seven
  #     addresses appeared in the transactions table as text that linked
  #     nowhere, and no contract had a history at all — so `/{chain}/address/
  #     {contract}/code` had no subject in the published tree.
  #   * **One segment per block**, rather than one segment spanning the whole
  #     chain. A single segment makes paging unobservable: the client fetches
  #     the list, fetches the one segment, and there is nothing to page. Per
  #     block is the finest honest granularity (a segment's identity is a fact
  #     about the chain, and compaction merges them later — §2.2), and it is
  #     what makes "pages from first to last with constant per-page cost" a
  #     property the demo tree can actually exercise.
  #
  # Display order is newest block first, which is the order the client walks.
  let demoAddr = synthAddr(seed, "feepayer", 0)
  var addrOrder: seq[string]
  var addrTxsByHeight = initTable[string, OrderedTable[int, seq[string]]]()
  proc participate(address: string, height: int, txHash: string) =
    if address.len == 0: return
    if address notin addrTxsByHeight:
      addrTxsByHeight[address] = initOrderedTable[int, seq[string]]()
      addrOrder.add address
    var byHeight = addrTxsByHeight[address]
    if height notin byHeight: byHeight[height] = @[]
    if txHash notin byHeight[height]: byHeight[height].add txHash
    addrTxsByHeight[address] = byHeight
  for t in txs:
    for r in t.facts.roles: participate(r.address, t.height, t.hash)
    participate(t.facts.payloadTarget, t.height, t.hash)
    for e in t.facts.codeEdges: participate(e.address, t.height, t.hash)
  addrOrder.sort()

  # (address, [segment relative paths, newest block first])
  var addrSegs: seq[tuple[address: string, segments: seq[string],
                          segJson: seq[JsonNode]]]
  for address in addrOrder:
    var heights: seq[int]
    for h in addrTxsByHeight[address].keys: heights.add h
    heights.sort(SortOrder.Descending)
    var segRels: seq[string]
    var segNodes: seq[JsonNode]
    for h in heights:
      let node = %*{"chain": chain, "address": address, "fromBlock": h,
                    "toBlock": h, "transactions": addrTxsByHeight[address][h]}
      let bytes = node.pretty & "\n"
      let rel = addressSegmentPath(chain, address, h, h, bytes, identifierEncoding)
      cfg.writeText(rel, bytes)
      segRels.add rel
      segNodes.add node
    addrSegs.add (address, segRels, segNodes)
    hashEntries.add HashEntry(encoding: identifierEncoding.encodingFor(KindAddress),
                              identifier: address, chain: chain, kind: hkAddress)

  # Generation-scoped derived maps.
  let heightRel = "d" / chain / "g" / gen / "height" / "0.json"
  var heights = newJObject()
  for b in blocks: heights[$b.height] = %b.hash
  cfg.writeJson(heightRel, %*{"chain": chain, "epoch": 0, "heights": heights})

  let blocksRel = "d" / chain / "g" / gen / "blocks" / "0.json"
  var blockHashes: seq[string]
  for b in blocks: blockHashes.add b.hash
  cfg.writeJson(blocksRel, %*{"chain": chain, "epoch": 0, "blocks": blockHashes})

  var addrRels: seq[string]
  for a in addrSegs:
    let rel = addressIndexPath(chain, gen, a.address, identifierEncoding)
    var segArray = newJArray()
    for s in a.segments: segArray.add %s
    let addrList = %*{"chain": chain, "address": a.address, "segments": segArray}
    cfg.writeJson(rel, addrList)
    addrRels.add rel
    cfg.writeText(chain / "address" / a.address / "index.html",
                  renderAddressPage(chain, a.address, addrList, a.segJson))

  var txstateRels: seq[string]
  for t in txs:
    txstateRels.add txStatePath(chain, gen, t.hash, identifierEncoding)

  let summaryRel = "d" / chain / "g" / gen / "summary.json"
  # THE SYNTHETIC TREE SAYS SO IN ITS OWN SUMMARY. Once a second producer
  # publishes a real chain into the same tree, "which of these am I looking at?"
  # becomes a question a visitor can actually get wrong, and the answer may not
  # depend on which template rendered the page or on what the chain is called.
  # So both producers publish a provenance block and every page renders it: the
  # marker is on the page a reader is on, not on a marketing page elsewhere.
  #
  # AND IT STATES THE RULE ITS SOURCE POINTERS WERE WRITTEN UNDER
  # (Static-Site-Architecture.md §2.1a): every class this full generation publishes
  # gets its own pointer, and every trace is addressed by the decision read back from
  # those pointers (`decisionFromPointers` above), which is the class-decision rule.
  # A deploy refuses to switch a judged chain whose generation does not say so.
  cfg.writeJson(summaryRel, %*{"chain": chain, "generation": gen,
    "counters": {"blocks": blocks.len, "transactions": txs.len},
    "coverageMode": "selective", "stale": false,
    "sourceDecision": SourceDecisionRule,
    "provenance": {
      "kind": "synthetic",
      "label": "Synthetic demo data",
      "detail":
        "Every block, transaction, address and hash on this chain is generated " &
        "from a fixed seed. None of them exists on any network, and none of " &
        "these values can be looked up anywhere else. The execution trace is " &
        "real — it is a recorded Noir program — but it is not the execution of " &
        "the transaction it is published under."}})

  # ---- The capability tour's index ----------------------------------------
  #
  # Published as data, in the generation, for the same reason everything else on
  # this page is: the chain overview renders it, and a client that reconstructed
  # it from a compiled-in copy of `manifest.json` would be a second place for the
  # transaction hashes to be wrong — and would go on rendering a tour after the
  # tour stopped being published.
  #
  # It is written only when there IS a tour. A generation with no tour has no
  # `tour.json`, and the chain page renders no tour section; an empty array
  # would be a claim that the tour is empty, which is a different fact.
  if tour.len > 0:
    var entries = newJArray()
    for t in txs:
      if t.tourProgram.len == 0: continue
      let prog = tourById[t.tourProgram]
      entries.add %*{
        "id": prog.id,
        "title": prog.title,
        "summary": prog.summary,
        "capabilities": prog.capabilities,
        "language": prog.language,
        "tx": t.hash,
        "steps": prog.steps,
        "calls": prog.frames}
    cfg.writeJson("d" / chain / "g" / gen / "tour.json", %*{
      "chain": chain, "generation": gen,
      "note":
        "Each entry is one small Noir program, recorded by `nargo trace` into " &
        "its own container. The transaction it is published under is synthetic, " &
        "like every other transaction on this chain; the program, its source and " &
        "its recording are real.",
      "programs": entries})

  # ---- /idx/** search indices (Search-And-Routing §5, §6) ------------------
  # (1) The global hash index: shard the (chain, kind) claims by a leading hex slice
  # of the hash, so the client computes the shard path and resolves any hash in one
  # fetch without knowing the chain (§5). Emit one `.bin` per occupied prefix.
  var byPrefix = initTable[string, seq[HashEntry]]()
  for e in hashEntries:
    byPrefix.mgetOrPut(hashPrefix(e.encoding, e.identifier, hashPrefixLen), @[]).add e
  var hashShardPrefixes: seq[string]
  for p in byPrefix.keys: hashShardPrefixes.add p
  hashShardPrefixes.sort()
  for p in hashShardPrefixes:
    cfg.writeBinary("idx" / "hash" / hashIdxVersion / p & ".bin",
                    encodeHashShard(byPrefix[p], hashPrefixLen))

  # (2) Name shards: a small CURATED label corpus (§6). The demo has no verified-
  # contract pipeline, so it publishes a labels object (§2.1a) and indexes it — the
  # honest, provenance-bearing source the real index is also built from (§6.2).
  let c0 = synthAddr(seed, "contract", 0)
  let c1 = synthAddr(seed, "contract", 1)
  let c2 = synthAddr(seed, "contract", 2)
  let labels = %*{"chain": chain, "labels": [
    {"id": c0, "kind": "token", "name": "Demo Token", "symbol": "DEMO",
     "provenance": provCurated},
    {"id": c1, "kind": "contract", "name": "Demo Router", "provenance": provCurated},
    {"id": c2, "kind": "contract", "name": "Demo Vault", "provenance": provCurated},
    {"id": demoAddr, "kind": "address", "name": "demo-payer.eth",
     "provenance": provSelfDeclared}]}
  cfg.writeJson("d" / chain / "labels" / "0.json", labels)

  # Flatten labels → (term, posting). A curated label outranks a self-declared one
  # (§6.2, §8): weight carries the provenance bonus.
  var flat: seq[NameTerm]
  proc addTerm(term: string, p: Posting) =
    let n = normTerm(term)
    if n.len == 0: return
    for i in 0 ..< flat.len:
      if flat[i].term == n: flat[i].postings.add p; return
    flat.add NameTerm(term: n, postings: @[p])
  # The chain's own route is indexed (§6: "the site's own routes").
  addTerm(chain, Posting(kind: "route", id: "/" & chain, displayName: chain,
    provenance: provCurated, weight: 100))
  for lab in labels["labels"]:
    let name = lab["name"].getStr
    let prov = lab["provenance"].getStr
    let w = if prov == provCurated: 100 else: 40
    let post = Posting(kind: lab["kind"].getStr, id: lab["id"].getStr,
      displayName: name, provenance: prov, weight: w)
    addTerm(name, post)
    if "symbol" in lab: addTerm(lab["symbol"].getStr, post)

  # Route terms to shards by the low bits of the term hash (§6).
  var byShard = initTable[int, seq[NameTerm]]()
  for t in flat:
    byShard.mgetOrPut(shardOf(t.term, nameShardBits), @[]).add t
  var shardRels: seq[string]
  for s in 0 ..< (1 shl nameShardBits):
    let rel = "idx" / chain / "names" / $s & ".bin"
    let terms = if s in byShard: byShard[s] else: @[]
    cfg.writeBinary(rel, encodeNameShard(s, nameShardBits, terms))
    shardRels.add rel
  let namesMetaRel = "idx" / chain / "names" / "meta.json"
  cfg.writeJson(namesMetaRel, %*{"indexVersion": nameIdxVersion, "chain": chain,
    "hashFunction": "sha1-low32", "shardBits": nameShardBits,
    "shardCount": (1 shl nameShardBits), "entryCount": labels["labels"].len,
    "termCount": flat.len, "shards": shardRels})

  # (3) The home page (Page-Descriptions §2) — the one demo page that is index,follow.
  cfg.writeText("index.html", renderHomePage(@[chain]))

  # The idx + render layer descriptors the sealed root enumerates (§2.9: `/idx/**`
  # is "in root"). Their presence tells the validator to require these layers whole.
  let idxJson = %*{
    "hash": {"version": hashIdxVersion, "prefixLen": hashPrefixLen,
             "shards": hashShardPrefixes},
    "names": [namesMetaRel]}
  let renderJson = entryPagesRender()

  # The sealed, immutable generation root — every derived map is reachable here.
  let root = GenerationRoot(contractVersion: ContractVersion, chain: chain,
    generation: gen, traceSelectionVersion: tsv,
    artifactSchemaVersion: ArtifactSchemaVersion, summaryPath: summaryRel,
    heightPaths: @[heightRel], blockIndexPaths: @[blocksRel], addrPaths: addrRels,
    txstatePaths: txstateRels, idx: idxJson, render: renderJson)
  cfg.writeJson("d" / chain / "g" / gen / "root.json", root.toJson)

  # The one mutable object per chain: the pointer. Its head advances to the tallest
  # block in this generation, so a new generation flips it forward.
  let headH = heightList[^1]
  cfg.writeJson("d" / chain / "current.json", %*{
    "chain": chain, "generation": gen, "traceSelectionVersion": tsv,
    "head": {"height": headH, "hash": synthHash(seed, "block", headH)},
    "finalized": {"height": 100, "hash": synthHash(seed, "block", 100)}})

  txs.len
