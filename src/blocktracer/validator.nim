## The conformance validator (M5b).
##
## Both producers — the Demo Data Generator (M5c) and the real extractor/recorder
## (M6, M7, M10) — run this in CI. It checks a static tree + trace manifests
## against the single contract version. It reads **raw JSON**, so it validates any
## producer's output without that output having to pass through model.nim's types
## — which is what makes the demo and real trees interchangeable behind the seam.
##
## What it checks (Data-Contract.md §4):
##   - `root.json` / `manifest.json` carry the supported contract version;
##   - the discriminated-union transaction schema (Static-Site-Architecture §2.3);
##   - `availability: absent` handling — a reason, never a failed fetch (§2.3a);
##   - the four-layer split — immutable facts must NOT carry mutable fields (§2.3b);
##   - index and generation-root shape (§2);
##   - manifest fields, container size/hash, and derived `traceArtifactId` (§4, §2.1);
##   - **walkability**: every reference from `current.json` resolves (no dangles).
##
## It performs no cryptographic provenance check — v1 has none
## (Trace-Artifacts.md §8) — and it recomputes container hashes only structurally.

import std/[algorithm, json, os, sequtils, strutils, sets, tables]
import ./contract/[model, version, ids, searchidx, entrypage, chain_profile, trace_record,
                   accepted]
import ./publish/[cache_policy, encoding]
import ./verify/unpacked_record
import ./chain/refusal_reasons
import ./chain/contract_rules
import ./chain/source_display
import ./chain/display_decision
from ./chain/rebuild_records import insideTreePath

type
  ValidationFinding* = object
    ## One producer-side finding, with its context kept SEPARATE from its sentence.
    ##
    ## ── WHY THIS TYPE EXISTS, AND IT IS A DEFECT REPORT ─────────────────────
    ##
    ## `Data-Contract.md` §5.5 promised that "every refusal names the §5.2c rule it
    ## enforces and the path of the offending file". For the reader that is true —
    ## `chain/contract_rules.nim` puts both in the message. For THIS check it was
    ## false in both halves, and a cold reader writing a recorder against §5 alone
    ## hit thirty-odd of them: every one printed
    ## `rule: (this refusal cites no rule the contract states)` and usually
    ## `path: (this refusal names no file in the tree under test)` beside it.
    ##
    ## The path half was recoverable and is recovered here. `err(ctx, msg)` has
    ## always been given the tree-relative path as its first argument and has
    ## always thrown it away by concatenating — and `blocktracer-conformance`
    ## then tried to find it again by SCANNING the sentence for a token that
    ## exists on disk, which is exactly the one case a dangling reference cannot
    ## satisfy. So the commonest producer-side finding there is, "this file is
    ## referenced and not there", reported no path at all.
    ##
    ## THE RULE HALF IS NOT RECOVERABLE AND IS NOT FAKED, and this type carries no
    ## `rule` field for that reason. This check enforces
    ## `Static-Site-Architecture.md`'s PUBLISHED-tree contract; §5.2c's rules are
    ## the SNAPSHOT contract's, and `snapshot-contract-selftest.mjs` §3 requires
    ## every one of them to be cited from a refusal in the reader — so inventing
    ## ids here would either fail that check or move rules out of the reader they
    ## belong to. Where a §5 rule genuinely existed the fix was the other
    ## direction: `containerBytes` was checked HERE, citing nothing, and is now
    ## checked by the reader citing `S5-CONTAINER-BYTES`, which runs first. §5.5
    ## states in those words which of the three checks names a rule.
    context*: string  ## the tree-relative path, sometimes with a `.member` suffix
    message*: string  ## the sentence, without the context

  Validator* = object
    root*: string                 ## filesystem path to the published tree root
    pointerTargets*: string
      ## A second, read-only tree that data-plane objects may be resolved
      ## against when the tree at `root` does not carry them. Empty (the
      ## default) means every object must be under `root`, as it always was.
      ##
      ## It exists for a tree rendered over another deployment's data: the
      ## tree carries its own pages and the chain pointers it publishes, and
      ## the generations those pointers name live in a staged copy of the
      ## bucket they are already in. Lookup is `root` first, then this tree,
      ## and only for the data-plane prefixes in `PointerTargetPrefixes`. An
      ## object found here goes through exactly the same checks as one found
      ## under `root`; an object found in neither is reported as missing.
    findings*: seq[ValidationFinding]
    objectsRead*: int
      ## Files the walk read (JSON objects, byte objects, containers).
    progressEvery*: int
      ## When positive, a `checked N objects` line goes to stderr every
      ## `progressEvery` objects read. Zero (the default) prints nothing.
    notMeasured*: seq[ValidationFinding]
      ## ── THE THIRD STATE, AND IT IS NOT A FINDING AND NOT A PASS (CCP-6) ───
      ##
      ## A check that could not be RUN is neither. `CTFS-Reader-Revision-Rollout`
      ## CRR-3 is the doctrine and it has three rows, not two: a tool that is
      ## ABSENT is a skip that must say which tool; a tool that is PRESENT and
      ## refuses is a failure; and collapsing the two is how a product break
      ## comes to read as a green run — or, in the other direction, how a host
      ## missing an optional decoder comes to read as a non-conformant tree.
      ##
      ## There is exactly one occupant today: `container.bytes` / `container.hash`
      ## describe the RAW container, and against a pre-compressed object they can
      ## only be checked with a brotli decoder. The object AT REST is still
      ## verified exactly, by `storedBytes` / `storedHash`, which need no decoder
      ## — so this is a partial verdict with a named gap rather than a shrug.
      ##
      ## `validateTree` and `validateTreeFindings` keep their signatures and
      ## their behaviour: this channel is reached through `validateTreeReport`,
      ## so nothing that existed before CCP-6 sees a new finding or loses one.
    unpacked: UnpackedRecord
      ## What packed containers were found to unpack to; nil, the default, unpacks each.
    visited: HashSet[string]      ## files reached during the walk
    registry: Table[string, JsonNode]  ## chain -> registry entry
    identifierEncodings: Table[string, ChainIdentifierEncoding]
      ## chain -> how that chain DECLARES its identifiers, read out of the tree
      ## under validation. See `encodingFor`.
    profiles: Table[string, ChainProfile]
      ## chain -> what that chain DECLARES about its history, its ordering and
      ## its instruction set, read out of the same row. See `profileFor`.
    syntheticGeneration: bool
      ## Whether the generation being walked declares `provenance.kind: synthetic`
      ## in its summary. See `checkGeneration`.
    syntheticChains: HashSet[string]
      ## The chains whose current generation declares itself synthetic, for the walk
      ## over every published `/src` object (`checkEveryPublishedBundle`), which runs
      ## after the generations.
    currentClassOf: Table[string, string]
      ## The transaction being walked's code edges, lowercase address -> class, so
      ## the call frames and position steps beside its manifests can be attributed
      ## to the class they ran in. Empty outside one.
    classWhyNotCache: Table[string, string]
      ## `classWhyNot` per `<chain>/<class>`, so each pointer is read once.
    artifactVersion: int                 ## `artifactSchemaVersion` of the generation being walked
    currentCodeHashes: seq[string]
    currentTxWithheld: string
      ## Why the transaction being walked binds no class at source level, from its
      ## txstate's `sourceWithheld` (Source-Resolution §4.4), or "". Every class it ran
      ## is then judged withheld beside its manifests, and its display decision is the
      ## empty set's. Empty outside one.
      ## The transaction being walked's code hashes, from its code edges, in order
      ## and without repeats: the classes its display decision is made over
      ## (`publishedDecisionId`). Empty outside one.
    # Entities reached during the current generation's walk, so the render layer
    # (entry pages) and the /idx/** search indices can be checked for completeness:
    # every walked entity MUST have a page and MUST be resolvable in the hash index.
    walkedTx: seq[string]
    walkedBlock: seq[string]
    walkedAddr: seq[string]
    walkedGeneration: Table[string, string]
      ## chain -> the generation this run's walk validated in full: the one its
      ## pointer names, or the override (`runValidation`). What a receipt lists.
    onlyChain: string
      ## When set, the walk judges this chain alone: its generation, its source
      ## bundles, and not the tree's own files (`validateGenerationRun`). Empty: every
      ## chain and the whole tree.
    recordCheck: bool
      ## Whether each chain's accepted-generations record is judged
      ## (`checkAcceptedRecord`). Off only for the bootstrap's per-generation
      ## validation, which runs before any record exists.

const
  outcomeOveralls = ["succeeded", "reverted", "partial", "failedWithEffects"]
  availabilities = ["ready", "onDemand", "unsupported", "absent", "divergent"]
  validationStatuses = ["match", "divergent", "unchecked"]

proc err(v: var Validator, ctx, msg: string) =
  ## ONE RECORDING SITE, AND THE RENDERING IS DERIVED FROM IT. `errorLine` below
  ## is the only place the two parts are joined, so the string form and the
  ## structured form cannot disagree about what this finding says — which is the
  ## failure a second formatter beside a structured error is. The line it
  ## produces is byte-for-byte what this proc used to `add` directly.
  v.findings.add ValidationFinding(context: ctx, message: msg)

proc notMeasured(v: var Validator, ctx, msg: string) =
  ## Record a check that could not be run, with the reason. See `Validator.notMeasured`.
  v.notMeasured.add ValidationFinding(context: ctx, message: msg)

proc errorLine*(f: ValidationFinding): string =
  ## The one-line rendering. `validateTree` is this over every finding.
  f.context & ": " & f.message

proc findingFile*(f: ValidationFinding): string =
  ## The FILE this finding is about, out of its context.
  ##
  ## A context is either a tree-relative path (`d/x/tx/ab/0x….json`) or that path
  ## with the member it is about appended (`…json.order`), which is more than a
  ## path and is deliberately kept: it says which member without making the
  ## reader search the sentence. This trims to the file, so a caller that wants
  ## to open something has something to open. A context that names no file at all
  ## — `registry`, `idx` — yields "", which is reported as naming none rather
  ## than rendered as a blank.
  const dot = ".json"
  let i = f.context.rfind(dot)
  if i >= 0: return f.context[0 ..< i + dot.len]
  if '/' in f.context: return f.context
  ""

const RegistryRel = "registry/chains.v" & $ContractVersion & ".json"
  ## The chain registry every chain's recorder pin, profile and identifier
  ## encoding are read from. Always the tree's own (`PointerTargetPrefixes`).

const PointerTargetPrefixes = ["d", "idx", "t", "src"]
  ## The data-plane prefixes `Validator.pointerTargets` may stand in for. Pages,
  ## assets and the registry are the tree's own and are always read from `root`.

proc resolvePath(root, pointerTargets, rel: string): string =
  ## Where the tree-relative object `rel` is read from: `root / rel` when it is
  ## there, otherwise `pointerTargets / rel` when that tree is given, `rel` is
  ## under a data-plane prefix and the object is there. When neither holds it,
  ## `root / rel`, so a missing object is reported against the tree under test.
  ##
  ## THE ONE LOOKUP. Every read of a data-plane object in this module goes through
  ## it, by `pathOf` or by `treeReader`, so the walk, the source-display checks
  ## and the display decision all see the same file for the same path.
  result = root / rel
  if pointerTargets.len == 0 or fileExists(result): return
  # Only a plain relative path under a data-plane prefix is looked up there: a
  # path with an empty, `.` or `..` segment is read from the tree under test alone.
  let segments = rel.split({DirSep, AltSep})
  if segments[0] notin PointerTargetPrefixes: return
  for s in segments:
    if s in ["", ".", ".."]: return
  let there = pointerTargets / rel
  if fileExists(there): result = there

proc pathOf(v: Validator, rel: string): string =
  ## `resolvePath` for the tree this validator walks.
  ##
  ## THE INVARIANT FOR A PATH PRESENT IN BOTH TREES: it is read, and so judged,
  ## from the tree under test only; the pointer-targets copy is never read for it.
  ## The tree under test is what is uploaded, so its copy is the one that will be
  ## served. Walks that list the data plane (`checkEveryPublishedBundle`) list BOTH
  ## trees, so a path only the pointer-targets tree holds is still seen and judged.
  resolvePath(v.root, v.pointerTargets, rel)

proc treeReader(v: Validator): PublishedRead =
  ## A `display_decision.PublishedRead` over the tree this validator walks, resolved
  ## through `resolvePath`, so the display decision reads the objects the walk reads.
  ## Its answers are `display_decision.fileReader`'s, over the same lookup.
  let root = v.root
  let pointerTargets = v.pointerTargets
  result = proc (rel: string): tuple[found: bool, node: JsonNode,
                                     error: string, data: string] =
    if not insideTreePath(rel): return (true, nil, "'" & rel & "' is not a path below the tree", "")
    let p = resolvePath(root, pointerTargets, rel)
    if not fileExists(p): return (false, nil, "", "")
    var data = ""
    try:
      data = readFile(p)
      return (true, parseJson(data), "", data)
    except CatchableError as e: return (true, nil, p & ": " & e.msg, data)

proc countObject(v: var Validator) =
  ## One more object read. The only cost per object is the counter; a line is
  ## written only every `progressEvery` objects.
  inc v.objectsRead
  if v.progressEvery > 0 and v.objectsRead mod v.progressEvery == 0:
    stderr.writeLine "checked " & $v.objectsRead & " objects"

proc loadJson(v: var Validator, rel: string): JsonNode =
  ## Load a tree-relative file, recording it as reached (walkability).
  let p = v.pathOf(rel)
  v.visited.incl rel
  if not fileExists(p):
    v.err(rel, "dangling reference — file does not exist")
    return nil
  v.countObject()
  try:
    result = parseFile(p)
  except CatchableError as e:
    v.err(rel, "invalid JSON: " & e.msg)
    result = nil

proc need(v: var Validator, n: JsonNode, ctx, field: string): bool =
  if n == nil or n.kind != JObject or field notin n:
    v.err(ctx, "missing required field '" & field & "'")
    return false
  true

proc kindPhrase(k: JsonNodeKind): string =
  case k
  of JObject: "a JSON object"
  of JArray: "a JSON array"
  of JString: "a JSON string"
  of JInt, JFloat: "a JSON number"
  of JBool: "a JSON boolean"
  of JNull: "JSON null"

proc shapeIs(v: var Validator, n: JsonNode, ctx, what: string,
             want: JsonNodeKind): bool =
  ## Whether a published object, or one member of it, is of the JSON kind the
  ## contract gives it. When it is not, a finding names `ctx` and the shape found,
  ## and the caller reads nothing further from it.
  ##
  ## THE WALK READS NO MEMBER OF A NODE WHOSE KIND IT HAS NOT ESTABLISHED. std/json's
  ## `in`, `hasKey`, `[]` and `items` assert the node's kind, so an object of the wrong
  ## shape stopped the walk with an AssertionDefect instead of becoming one line of the
  ## list this validator exists to produce. `{}`, `getElems` and `getStr` are the
  ## kind-tolerant readers and need no guard.
  if n != nil and n.kind == want: return true
  let wanted = (if want == JObject: "an object" elif want == JArray: "an array"
                else: kindPhrase(want))
  v.err(ctx, what & " is " & (if n == nil: "absent" else: kindPhrase(n.kind)) &
        ", not " & wanted & ", so none of its members can be read")
  false

proc mustBeOneOf(v: var Validator, n: JsonNode, ctx, field: string,
                 allowed: openArray[string]) =
  if not v.need(n, ctx, field): return
  let got = n[field].getStr
  if got notin allowed:
    v.err(ctx, "field '" & field & "' has value '" & got &
          "' not in {" & allowed.join(", ") & "}")

# ---------------------------------------------------------------------------

proc profileFor(v: var Validator, chain: string): ChainProfile
  ## Forward-declared because the artifact walk below needs the chain's declared
  ## instruction set and the registry readers are defined after it. Declaring it
  ## here rather than moving either block keeps the readers together with the
  ## caching they share.

proc registryFor(v: var Validator, chain: string): JsonNode
  ## Forward-declared for `profileFor`'s reason: the source-display checks below
  ## read the chain's pinned recorder.

# ── THE SOURCE-DISPLAY RULE, ON THE PUBLISHED SIDE (`chain/source_display`) ─────
#
# Source-Resolution.md §4.4: "The validator enforces the generic rule." In the rule's
# scope a published source bundle must carry the `pinned-package` binding with a pin
# that is one of the releases `tools/chain/source-display.json` lists, and the
# transaction it was published for must have decided, in its own published summary,
# that the class's source is shown. Positions and call frames may point only into
# published text. The ingest makes each of these decisions once; this re-derives them
# from the published objects alone, so a producer that published past its own
# decision is caught here rather than rendered.

proc chainInScope(v: var Validator, chain: string): bool =
  ## Whether the rule judges this chain's published objects: its slug, its declared
  ## instruction set, or the recorder its registry row pins (`sourceDisplayInScope`).
  ## A judged chain whose pinned recorder the table does not know is a finding.
  let reg = v.registryFor(chain)
  let recorderId = (if reg == nil: "" else: reg{"recorder"}{"id"}.getStr)
  let vm = v.profileFor(chain).vm
  result = sourceDisplayInScope(chain, recorderId,
                                (if vm.stated: @[vm.instructionSet] else: @[]))
  if result and reg != nil and not sourceDisplayRecorderKnown(recorderId):
    v.err("registry", "chain '" & chain & "' is judged by the source-display rule and " &
          "pins recorder '" & recorderId & "', which tools/chain/source-display.json " &
          "does not list")

proc judgeBundle(v: var Validator, bundleRel, chain: string, bundle: JsonNode) =
  ## One published bundle object on its own terms. THE ONE EXEMPTION is the synthetic
  ## demo chain's own fixture bundles: the generation must declare itself synthetic
  ## AND the bundle must be exactly the demo generator's shape
  ## (`source_display.isSyntheticFixtureBundle`), so neither fact alone exempts a
  ## bundle.
  if bundle == nil or bundle.kind != JObject: return
  if chain in v.syntheticChains and isSyntheticFixtureBundle(bundle): return
  if not v.chainInScope(chain): return
  let why = sourceLevelWhyNot(publishedBundleBinding(bundle))
  if why.len > 0:
    v.err(bundleRel, "source bundle for code hash '" & bundle{"codeHash"}.getStr &
          "' is published although " & why & "; its class must be shown at the " &
          "bytecode level (tools/chain/source-display.json)")

proc readIfPresent(v: Validator, rel: string): JsonNode =
  ## A published object, or nil when it is absent or unreadable. For the class
  ## decision, where absence is an answer and not a finding.
  let p = v.pathOf(rel)
  if not fileExists(p): return nil
  try: parseJson(readFile(p)) except CatchableError: nil

proc classWhyNot(v: var Validator, chain, codeHash: string): string =
  ## THE PUBLISHED CLASS DECISION (Static-Site-Architecture.md §2.1a): `""` when the
  ## class's `/src` pointer exists and names a bundle that states an admissible
  ## binding and pin, otherwise why its source is shown at the bytecode level.
  ## Decided by `source_display.admissionOf`, the function every reader of a pointer
  ## uses, from the pointer and the bundle alone, never from a transaction object.
  ## Outside the rule's scope every class is shown. A pointer `admissionOf` refuses
  ## is reported by `checkEveryPublishedBundle`, and withholds the class here.
  if not v.chainInScope(chain): return ""
  let key = chain & "/" & codeHash
  if key in v.classWhyNotCache: return v.classWhyNotCache[key]
  let a = admissionOf(chain, codeHash, true, chain in v.syntheticChains,
                      v.treeReader())
  result = (if a.admitted: "" elif a.error.len > 0: a.error else: a.why)
  v.classWhyNotCache[key] = result

proc publishedDecisionId(v: var Validator, chain: string,
                         codeHashes: openArray[string]): string =
  ## `displayDecisionId` (Trace-Artifacts.md §2.1a) for a transaction with these
  ## code hashes, from the published `/src` pointers alone, through the function
  ## the client derives the address with (`display_decision.decisionFromPointers`).
  ## `""` with a finding when the pointers cannot form one.
  let d = decisionFromPointers(chain, codeHashes, v.chainInScope(chain),
                               chain in v.syntheticChains, v.treeReader())
  if d.error.len > 0:
    v.err("src/" & chain, "the source pointers of a transaction's classes cannot " &
          "form a display decision: " & d.error)
  d.id

proc checkSourceDecision(v: var Validator, bundleRel, chain, codeHash: string,
                         bundle: JsonNode) =
  ## A bundle a manifest recommends, against the published class decision: the
  ## class's pointer must exist and name a bundle that may be shown.
  v.judgeBundle(bundleRel, chain, bundle)
  if chain in v.syntheticChains and isSyntheticFixtureBundle(bundle): return
  let why = v.classWhyNot(chain, codeHash)
  if why.len > 0:
    v.err(bundleRel, "this bundle is recommended for class '" & codeHash & "' and " &
          "that class is shown at the bytecode level: " & why)

proc columnsInStep(pos: JsonNode): bool =
  ## Whether a position stream's `pathId`, `line` and `column` are three arrays of
  ## one length, which `keepClassPositions` needs before it indexes them in step.
  let pid = pos{"pathId"}
  let pln = pos{"line"}
  let pcol = pos{"column"}
  pid != nil and pid.kind == JArray and pln != nil and pln.kind == JArray and
    pcol != nil and pcol.kind == JArray and pln.len == pid.len and pcol.len == pid.len

proc checkPublishedPositionsAndFrames(v: var Validator, dir, chain: string,
    m: JsonNode, filesOf: Table[string, Table[string, string]]) =
  ## In the rule's scope, beside one manifest:
  ##
  ## * `sourceLevel` is claimed only when NOTHING is withheld: a bundle is beside
  ##   the manifest and every class the transaction executed may be shown.
  ## * a position stream points only into text published FOR THE CLASS each step
  ##   ran in, and inside it (`keepClassPositions`), so a withheld class's step
  ##   cannot borrow a path another class published;
  ## * a call frame that carries anything from debug information — a path, a line,
  ##   arguments, or a name the recorder does not write itself — belongs to a class
  ##   that may be shown.
  ##
  ## A step or a frame no recorded contract address places is judged as shown only
  ## while some executed class is shown and none is withheld.
  if not v.chainInScope(chain): return
  let mrel = dir / "manifest.json"
  let sb = m{"sourceBundles"}
  let bundleCount = (if sb != nil and sb.kind == JObject: sb.len else: 0)
  var withheld: seq[string]
  var shown: seq[string]
  for _, cls in v.currentClassOf:
    if cls in withheld or cls in shown: continue
    # A transaction its txstate withholds shows none of its classes, whatever their
    # pointers admit (Source-Resolution §4.4).
    if v.currentTxWithheld.len > 0 or v.classWhyNot(chain, cls).len > 0: withheld.add cls
    else: shown.add cls
  if v.currentTxWithheld.len > 0 and bundleCount > 0:
    v.err(mrel, "the transaction's txstate withholds its source (" &
          v.currentTxWithheld & ") and its manifest recommends " & $bundleCount &
          " source bundle(s)")
  if m{"execution"}{"sourceLevel"}.getBool:
    if bundleCount == 0:
      v.err(mrel, "the manifest claims sourceLevel with no source bundle beside it")
    if withheld.len > 0:
      v.err(mrel, "the manifest claims sourceLevel although class '" & withheld[0] &
            "', which the transaction executed, is shown at the bytecode level")
  # THE FRAMES, read once: they attribute both the steps and themselves.
  let crel = dir / "calltrace.json"
  var frames: JsonNode = nil
  if fileExists(v.pathOf(crel)):
    let cf = v.loadJson(crel)
    frames = (if cf == nil: nil else: cf{"frame"})
  var spans: seq[FrameSpan]
  if frames != nil and frames.kind == JArray:
    for f in frames:
      if f.kind != JObject: continue
      let e = f{"endStep"}
      spans.add FrameSpan(step: f{"step"}.getInt(0),
        endStep: (if e != nil and e.kind == JInt: e.getInt else: -1),
        depth: f{"depth"}.getInt(0), address: f{"contractAddress"}.getStr)
  var allFiles = initTable[string, string]()
  var shownFiles = initTable[string, Table[string, string]]()
  for cls, files in filesOf:
    if cls in withheld: continue
    shownFiles[cls] = files
    for path, content in files: allFiles[path] = content
  let prel = dir / "positions.json"
  if fileExists(v.pathOf(prel)):
    let pos = v.loadJson(prel)
    if pos != nil:
      if bundleCount == 0:
        v.err(prel, "positions are published beside a manifest that recommends no " &
              "source bundle, so they point into text the tree does not carry")
      elif not columnsInStep(pos):
        # `keepClassPositions` indexes the three columns in step; a stream whose
        # columns are missing or of different lengths is a finding, not a crash.
        v.err(prel, "the position stream's pathId, line and column are not three " &
              "arrays of one length")
      else:
        let pid = pos{"pathId"}
        let stepClass = stepClasses(spans, (if pid == nil: 0 else: pid.len),
                                    v.currentClassOf)
        let kept = keepClassPositions(pos{"pathId"}, pos{"line"}, pos{"column"},
          pos{"paths"}, shownFiles, stepClass,
          (if withheld.len > 0: initTable[string, string]() else: allFiles))
        if kept.dropped > 0:
          v.err(prel, $kept.dropped & " step(s) are positioned outside the text the " &
                "manifest's source bundles publish for the class each step ran in, " &
                "or outside their files' lines")
  if frames != nil and frames.kind == JArray:
    var unbound = 0
    for f in frames:
      if f.kind != JObject: continue
      if not frameFromDebug(f{"name"}, f{"path"}, f{"line"}, f{"args"}): continue
      let cls = v.currentClassOf.getOrDefault(f{"contractAddress"}.getStr.toLowerAscii)
      let isShown = (if cls.len > 0: cls in shown
                     else: withheld.len == 0 and shown.len > 0)
      if not isShown: inc unbound
    if unbound > 0:
      v.err(crel, $unbound & " call frame(s) carry a name, path, line or arguments " &
            "from the debug information of a class that is shown at the bytecode level")

proc checkEveryPublishedBundle(v: var Validator) =
  ## EVERY `/src/<chain>/<codeHash>/<id>.json` IN THE TREE, not only the ones a
  ## manifest points at. An older bundle object stays reachable through its
  ## `current.json` pointer and through the address code page
  ## (`client/src/reader.nim` `sourceBundleAt`), so a tree that still carries one the
  ## rule refuses is refused, whoever wrote it.
  ##
  ## With a pointer-targets tree, `/src` is listed in BOTH trees and each path is
  ## judged once, read through `pathOf` like every other object: the set of bundles
  ## judged is the set a reader of the deployed bucket can reach. A path in both
  ## trees is judged from the tree under test's copy only (`pathOf`'s invariant),
  ## and a path only the pointer-targets tree holds is still listed, so nothing
  ## there goes unseen.
  var seen = initHashSet[string]()
  for base in [v.root, v.pointerTargets]:
    if base.len == 0 or not dirExists(base / "src"): continue
    for chainDir in walkDir(base / "src"):
      if chainDir.kind != pcDir: continue
      let chain = extractFilename(chainDir.path)
      if v.onlyChain.len > 0 and chain != v.onlyChain: continue
      for classDir in walkDir(chainDir.path):
        if classDir.kind != pcDir: continue
        for f in walkDir(classDir.path):
          if f.kind != pcFile or not f.path.endsWith(".json"): continue
          let rel = relativePath(f.path, base).replace('\\', '/')
          if rel in seen: continue
          seen.incl rel
          if extractFilename(f.path) == "current.json":
            # EVERY POINTER NAMES A PUBLISHED BUNDLE. A pointer is read for the
            # display decision of every transaction that ran the class
            # (Trace-Artifacts.md §2.1a), not only through a manifest, so a dangling
            # one is a finding wherever it is.
            #
            # AND EVERY POINTER IS ONE A READER CAN ACT ON (`readSourcePointer`): a
            # withdrawal, or one bundle named by both its id and its path. Any other
            # pointer is refused by name, wherever it is, because every reader takes
            # it as admitting nothing and the ingest refuses to address a trace by it.
            let cur = v.loadJson(rel)
            if cur == nil: continue
            let p = readSourcePointer(cur, chain, extractFilename(classDir.path))
            case p.kind
            of pkRefused: v.err(rel, p.why)
            of pkNames:
              if not fileExists(v.pathOf(p.bundle)):
                v.err(rel, "pointer references a missing bundle: " & p.bundle)
              else:
                # THE BUNDLE IS THE BYTES ITS ID NAMES, on every chain.
                let why = bundleBytesWhyNot(p.sourceBundleId, readFile(v.pathOf(p.bundle)),
                                            p.bundle)
                if why.len > 0: v.err(rel, why)
            of pkWithheld, pkAbsent: discard
            continue
          let bundle = v.loadJson(rel)
          if bundle == nil: continue
          v.judgeBundle(rel, chain, bundle)

proc checkSourceBundles(v: var Validator, mrel, chain: string, m: JsonNode,
                        filesOf: var Table[string, Table[string, string]]) =
  ## Every bundle a manifest RECOMMENDS must actually be published, and the
  ## `current.json` pointer for that code hash must resolve too
  ## (Source-Resolution.md §5, Trace-Artifacts.md §2.5).
  ##
  ## This edge is load-bearing rather than decorative: the CTFS container carries
  ## no source text, so a manifest naming a bundle that is not there yields a
  ## debugger that steps correctly through code it cannot display.
  if "sourceBundles" notin m: return
  let sb = m["sourceBundles"]
  if sb.kind != JObject: return
  for codeHash, idNode in sb:
    let bundleId = idNode.getStr
    if bundleId.len == 0:
      v.err(mrel, "sourceBundles['" & codeHash & "'] is empty")
      continue
    let dir = "src" / chain / codeHash
    # The pointer must exist and must agree with the id the manifest pinned.
    let curRel = dir / "current.json"
    let cur = v.loadJson(curRel)
    if cur == nil:
      v.err(mrel, "sourceBundles names code hash '" & codeHash &
            "' with no published " & curRel)
      continue
    let p = readSourcePointer(cur, chain, codeHash)
    case p.kind
    of pkNames: discard
    of pkWithheld:
      v.err(mrel, "sourceBundles names code hash '" & codeHash & "', and its " &
            curRel & " withdraws that class")
      continue
    of pkRefused, pkAbsent:
      # Reported by name by `checkEveryPublishedBundle`.
      continue
    let bundleRel = p.bundle
    let bundle = v.loadJson(bundleRel)
    if bundle == nil:
      v.err(curRel, "pointer references a missing bundle: " & bundleRel)
      continue
    if bundle{"codeHash"}.getStr != codeHash:
      v.err(bundleRel, "bundle codeHash disagrees with the path it is published at")
    # THE BUNDLE ITSELF IS JUDGED BY `judgeBundle`, which the walk over every `/src`
    # object also calls; here it is judged AGAINST THE CLASS DECISION the transaction
    # published beside it (`checkSourceDecision`).
    v.checkSourceDecision(bundleRel, chain, codeHash, bundle)
    for path, _ in (if bundle{"sources"} != nil and bundle{"sources"}.kind == JObject:
                      bundle{"sources"} else: newJObject()):
      filesOf.mgetOrPut(codeHash, initTable[string, string]())[path] =
        bundle{"sources"}{path}{"content"}.getStr
    # A bundle with no sources would satisfy every structural check and still be
    # useless, so require at least one source file.
    let srcs = bundle{"sources"}
    if srcs == nil or srcs.kind != JObject or srcs.len == 0:
      v.err(bundleRel, "source bundle carries no sources")
    else:
      for path, entry in srcs:
        if entry{"content"}.getStr.len == 0:
          v.err(bundleRel, "source '" & path & "' has empty content")


proc checkContainerAndManifest(v: var Validator, tid, txHash, chain,
                               execInputId: string, overlayBytes: int,
                               overlayRecorderBuild = "") =
  ## Derived-path check: the artifact must live exactly where the id says, and
  ## its manifest must be internally consistent (Trace-Artifacts §3, §4, §2.1).
  let sh = traceShards(tid)
  let dir = "t" / sh.a / sh.b / tid
  let mrel = dir / "manifest.json"
  let m = v.loadJson(mrel)
  if m == nil: return
  if not v.shapeIs(m, mrel, "the trace manifest", JObject): return
  # ── AN UNSUPPORTED VERSION IS A REFUSAL, NOT A FINDING ALONGSIDE OTHERS ─────
  #
  # Data-Contract.md §3.1 rule 1: an unknown version token is refused BY NAME and
  # NOTHING IS READ. This used to record the error and then go on checking every
  # field of the manifest against THIS build's schema — which is precisely the
  # best-effort parse rule 1 forbids, and it produced a report in which the real
  # finding ("this artifact is from another contract version") sat among a dozen
  # consequences of reading it as though it were not.
  #
  # The snapshot half of the seam has always refused; this half did not, and "the
  # version refusal is the same statement in both halves" is the deliverable that
  # noticed. The message now names what it found AND what this build accepts, for
  # the reason §3.1 gives: a refusal that names only what it rejected makes the
  # reader go looking.
  if v.need(m, mrel, "schema"):
    let sv = m["schema"].getInt
    if not contractSupported(sv):
      v.err(mrel, "manifest schema version " & $sv &
            " is unsupported (this build reads " & $ContractVersion &
            "); refused by name rather than read in part — Data-Contract.md §3.1 rule 1")
      return
  if v.need(m, mrel, "traceArtifactId"):
    if m["traceArtifactId"].getStr != tid:
      v.err(mrel, "manifest traceArtifactId does not match its directory " & tid)
  if v.need(m, mrel, "executionInputId"):
    if m["executionInputId"].getStr != execInputId:
      v.err(mrel, "manifest executionInputId disagrees with the transaction facts")
  if v.need(m, mrel, "tx") and m["tx"].getStr != txHash:
    v.err(mrel, "manifest tx does not match the referencing transaction")
  for f in ["recorder", "profile", "container", "execution", "validation",
            "prestateStrategy"]:
    discard v.need(m, mrel, f)
  # ── AND `prestateStrategy` IS CHECKED FOR ITS VALUE, NOT ONLY ITS PRESENCE ──
  #
  # The loop above requires the member. That is all this half of the seam used to
  # do, and Chain-Support-Matrix.md §1.4 said so in as many words: the strategy
  # comes from a CLOSED set of six, "nothing in the tree enforces that today", and
  # an unlisted value published silently. A present-but-unlisted strategy is the
  # shape that matters — §1.4's rule is that such a value is a GAP IN THAT TABLE
  # and its remedy is a row there, never a new string in an artifact — so a
  # validator that only asked whether the field existed could not tell a producer
  # it had invented one.
  #
  # The set is the same data the snapshot reader draws from
  # (`tools/chain/snapshot-contract.json`, read at compile time), so the two
  # halves of the seam cannot come to disagree about what the six are.
  if "prestateStrategy" in m:
    let ps = m["prestateStrategy"].getStr
    if not isPrestateStrategy(ps):
      v.err(mrel, "manifest prestateStrategy '" & ps &
            "' is not one of Chain-Support-Matrix.md §1.4's six (" &
            prestateStrategyList() &
            "). An unlisted strategy is a gap in that table, not a free-text " &
            "field: add a row there saying what it means")
  # THE OVERLAY AND THE MANIFEST MUST NAME THE SAME RECORDER, and this is the
  # `overlayBytes` check one field over: the overlay advertises something about
  # the artifact and the artifact must agree.
  #
  # It is not redundant with the address derivation, which is the tempting
  # reading. The address was derived FROM the overlay's recorder, so a manifest
  # naming a different one is a container filed at an address that describes a
  # build other than the one it says produced it — two answers to "what recorded
  # this", one of which every published URL is derived from. The producer writes
  # both from one binding precisely so they cannot drift; nothing else notices
  # if that ever stops being true.
  if overlayRecorderBuild.len > 0 and "recorder" in m:
    let mb = m["recorder"]{"build"}.getStr
    if mb != overlayRecorderBuild:
      v.err(mrel, "the overlay addresses this trace under recorder build '" &
            overlayRecorderBuild & "' and its manifest says it was produced by '" &
            mb & "'")
  # container: bytes must equal the real file size; hash must match its bytes.
  #
  # ── AND "THE REAL FILE SIZE" IS TWO SIZES ONCE THE OBJECT IS PRE-COMPRESSED
  #    (CCP-6) ─────────────────────────────────────────────────────────────────
  #
  # This is one of the three doors CCP-6 names: it reads bytes it obtained by a
  # FILE READ, and a file read negotiates nothing. Against an object stored with
  # `Content-Encoding: br` the two comparisons below used to produce
  #
  #     container.bytes 77824 != actual file size 1058
  #
  # which is a format defect that does not exist, and which sends a reader
  # looking for a truncated writer. `container.encoding` is what makes the
  # diagnosis precise, and it HAS to be the manifest rather than the bytes:
  # brotli has no magic number, so an absent CTFS magic is the only evidence the
  # bytes themselves carry and it is evidence for nothing in particular.
  if "container" in m:
    let c = m["container"]
    let crel = dir / c{"file"}.getStr("trace.ct")
    let cpath = v.pathOf(crel)
    v.visited.incl crel
    if not fileExists(cpath):
      v.err(mrel, "container file missing: " & crel)
    else:
      v.countObject()
      let stored = readFile(cpath)
      let encField = c{"encoding"}.getStr("")
      let parsed = parseContainerEncoding(encField)
      if not parsed.ok:
        # §1c: refused BY NAME, never read as identity. An encoding this build
        # does not implement must not be treated as "stored raw", because that
        # reading turns compressed bytes into a container comparison and the
        # only thing it can produce is a wrong diagnosis.
        v.err(mrel, parsed.why)
      elif parsed.enc == ceIdentity:
        # The pre-CCP-6 path, unchanged and still the default.
        if c{"bytes"}.getInt != stored.len:
          v.err(mrel, "container.bytes " & $c{"bytes"}.getInt &
                " != actual file size " & $stored.len)
        let want = contentHashSha1(stored)
        if c{"hash"}.getStr != want:
          v.err(mrel, "container.hash does not match container bytes")
        if overlayBytes >= 0 and overlayBytes != stored.len:
          v.err(mrel, "overlay advertises bytes " & $overlayBytes &
                " but the container is " & $stored.len & " bytes")
      else:
        # ── THE OBJECT AT REST, CHECKABLE WITH NO DECODER AT ALL ────────────
        #
        # This is why `storedBytes`/`storedHash` exist. A kit with no brotli on
        # PATH still reaches a VERDICT about the bytes in front of it rather
        # than a skip, and the decoder then adds the stronger claim on top.
        let sb = c{"storedBytes"}.getInt
        let sh = c{"storedHash"}.getStr
        if sb != stored.len:
          v.err(mrel, "container.storedBytes " & $sb &
                " != actual file size " & $stored.len &
                " (this is the OBJECT AT REST under Content-Encoding '" &
                $parsed.enc & "'; container.bytes " & $c{"bytes"}.getInt &
                " is the raw container a loader sees)")
        let storedIs = contentHashSha1(stored)
        if sh.len > 0 and sh != storedIs:
          v.err(mrel, "container.storedHash does not match the bytes at rest")
        # THE MIRROR CASE, which is invisible without an arm for it: the
        # manifest records an encoding the publication did not apply.
        if looksLikeContainer(stored):
          v.err(mrel, identityButDeclaredEncodedDiagnosis(crel, parsed.enc))
        else:
          # ── AND THE RAW FIGURES, WHEN A DECODER IS IN REACH ───────────────
          # These very bytes may have been unpacked before (`verify/unpacked_record`): then
          # what they hold is known, and the figures are held to that.
          var was: Unpacked
          # An entry only ever spares the unpacking of what conforms. One that disagrees with the
          # manifest or the overlay is not believed: the bytes are unpacked and speak for themselves.
          let known = v.unpacked.lookup(storedIs, $parsed.enc, was) and
            c{"bytes"}.getInt == was.bytes and c{"hash"}.getStr == was.hash and
            (overlayBytes < 0 or overlayBytes == was.bytes)
          let dec = if known: (data: "", ok: true, why: "") else: decodeContainer(stored, parsed.enc)
          if known:
            discard
          elif not dec.ok and dec.why != brotliAbsentReason():
            # CRR-3's second row: the decoder is PRESENT and REFUSES the bytes. That is
            # a statement about the object, not about the host, so it is a finding,
            # and it names the object. Only an ABSENT decoder (below) leaves the
            # check unrun.
            v.err(mrel, "the object at " & crel & " declares Content-Encoding '" &
                  $parsed.enc & "' and the decoder refused it (" & dec.why &
                  "), so what is stored is not a '" & $parsed.enc & "' stream of a " &
                  "container")
          elif not dec.ok:
            # THE DIAGNOSIS FIRST, THE MISSING TOOL SECOND. The shared sentence says what
            # the bytes ARE, which is the half a reader has to have before the half about
            # a decoder means anything — and it ends with the remedy, so putting the tool
            # after it would bury that. The object AT REST was checked exactly, above.
            v.notMeasured(mrel,
              unNegotiatedDiagnosis(crel, parsed.enc, stored.len, sb, c{"bytes"}.getInt) &
              ". So container.bytes and container.hash, which describe the RAW container, " &
              "were NOT CHECKED here: " & dec.why)
          else:
            if not looksLikeContainer(dec.data):
              v.err(mrel, "the object at " & crel & " decompressed under Content-Encoding '" &
                    $parsed.enc & "' and the result does not begin with the CTFS magic, so " &
                    "what was stored was not a container")
            let hash = contentHashSha1(dec.data)
            if c{"bytes"}.getInt != dec.data.len:
              v.err(mrel, "container.bytes " & $c{"bytes"}.getInt &
                    " != " & $dec.data.len & ", the length of the DECOMPRESSED container")
            if c{"hash"}.getStr != hash:
              v.err(mrel, "container.hash does not match the decompressed container bytes")
            # The overlay advertises what a CLIENT will hold, which is the raw
            # container: it negotiates, so it never sees the stored length.
            if overlayBytes >= 0 and overlayBytes != dec.data.len:
              v.err(mrel, "overlay advertises bytes " & $overlayBytes &
                    " but the decompressed container is " & $dec.data.len & " bytes")
            if looksLikeContainer(dec.data):
              v.unpacked.learn(storedIs, $parsed.enc, (dec.data.len, hash))
  # ── THE LISTING'S INSTRUCTION SET AGAINST THE CHAIN'S DECLARED ONE ─────────
  #
  # `instructions.json` states the instruction set its opcode numbers are
  # numbers in, and the registry states the chain's. A consumer SELECTS a
  # mnemonic table from the chain's identity, so the two disagreeing means a
  # table chosen for one instruction set would be applied to a recording of
  # another — which is the "confident nonsense" failure the per-recording check
  # exists to catch after the fact, caught here before anything is published.
  #
  # The per-recording check is NOT replaced by this. Agreement about the NAME of
  # an instruction set says nothing about whether a particular table describes
  # this particular recording; only the program counters say that, and they
  # still have to.
  let irel = dir / "instructions.json"
  if fileExists(v.pathOf(irel)):
    let ins = v.loadJson(irel)
    if ins != nil:
      let declaredVm = v.profileFor(chain).vm
      let carried = ins{"isa"}.getStr
      if declaredVm.stated and carried.len > 0 and
         carried != declaredVm.instructionSet:
        v.err(irel, "this listing declares instruction set '" & carried &
              "' and the registry declares this chain runs '" &
              declaredVm.instructionSet & "'")
  # Source bundles the manifest recommends must resolve (§2.5).
  var filesOf = initTable[string, Table[string, string]]()
  v.checkSourceBundles(mrel, chain, m, filesOf)
  v.checkPublishedPositionsAndFrames(dir, chain, m, filesOf)
  # validation block is not optional decoration (§4).
  if "validation" in m:
    v.mustBeOneOf(m["validation"], mrel & ".validation", "status", validationStatuses)

proc registryFor(v: var Validator, chain: string): JsonNode =
  if chain in v.registry: return v.registry[chain]
  let reg = v.loadJson(RegistryRel)
  if reg == nil: return nil
  let chains = reg{"chains"}
  if chains != nil and chains.kind != JObject:
    # Reported once per chain: the failure is cached as nil, so the walk's many
    # reads of this chain's row do not repeat it.
    discard v.shapeIs(chains, RegistryRel & ".chains", "the registry's 'chains'", JObject)
    v.registry[chain] = nil
    return nil
  if chains == nil or chain notin chains:
    v.err("registry", "no recorder pin for chain '" & chain & "'")
    return nil
  v.registry[chain] = chains[chain]
  chains[chain]

proc encodingFor(v: var Validator, chain: string): ChainIdentifierEncoding =
  ## HOW THE TREE UNDER VALIDATION SAYS IT WRITES ITS IDENTIFIERS.
  ##
  ## Read from the tree's own registry rather than assumed, which is the whole
  ## point of the validator here: it recomputes the shard path the way the
  ## PUBLISHER declared, so a producer that keyed its objects one way and declared
  ## another fails this walk with the object reported missing. A validator that
  ## carried its own opinion of the encoding could not catch that at all — it
  ## would agree with whichever producer shared its opinion.
  ##
  ## Cached per chain in `identifierEncodings` for `registryFor`'s reason: the
  ## walk asks per transaction and per address.
  ##
  ## A registry that could not be read at all yields the compatibility layout, not
  ## a crash: `registryFor` has already recorded the error, and a walk that threw
  ## here would report one failure instead of the list this validator exists to
  ## produce.
  if chain in v.identifierEncodings: return v.identifierEncodings[chain]
  let row = v.registryFor(chain)
  var enc: ChainIdentifierEncoding
  try:
    enc = parseChainIdentifierEncoding(row)
  except ValueError as e:
    v.err("registry", "chain '" & chain & "': " & e.msg)
    enc = parseChainIdentifierEncoding(nil)
  v.identifierEncodings[chain] = enc
  enc

proc profileFor(v: var Validator, chain: string): ChainProfile =
  ## **WHAT THE TREE UNDER VALIDATION SAYS ABOUT THIS CHAIN**, read back out of
  ## its own registry row for `encodingFor`'s reason: a validator carrying its
  ## own opinion could not catch a producer that declared one thing and
  ## published another, because it would agree with whichever producer shared
  ## its opinion.
  ##
  ## Every refusal `contract/chain_profile.nim` can produce is collected HERE,
  ## once per chain, and every one of them is a finding rather than a throw —
  ## this walk exists to produce a list, and a raise would report one problem
  ## and hide the rest. The sentences are that module's, not restated: the
  ## client's view model displays the same strings, so the rule has one
  ## statement and two consumers.
  if chain in v.profiles: return v.profiles[chain]
  let row = v.registryFor(chain)
  let p = parseChainProfile(row)
  for r in p.refusals:
    v.err("registry", "chain '" & chain & "': " & r)
  let inconsistent = profileConsistency(p)
  if inconsistent.len > 0:
    v.err("registry", "chain '" & chain & "': " & inconsistent)
  v.profiles[chain] = p
  p

proc checkIdentifierForms(v: var Validator, chain, rel, kind, named: string,
                          carried: string) =
  ## **THE KEY FORM AND THE DISPLAY FORM, CHECKED WHERE THE TREE STATES BOTH.**
  ##
  ## Per-encoding case handling turns one rule into two published facts, and a
  ## rule nothing measures is prose. So this asserts both, per object:
  ##
  ##   1. `named` — the identifier as it appears in the object's PATH — is its
  ##      own key form. A producer that published `0xAbCd….json` under the shard
  ##      `abcd` wrote a file no client can address, because a client folds
  ##      before it derives. This bites on an uppercase hex object name and is
  ##      the arm that would have caught the fold being applied to the shard and
  ##      not to the name.
  ##   2. `carried` — the identifier the object's BODY states — is the SAME
  ##      identifier, i.e. its key form is the name. Differing in case where the
  ##      encoding permits it is legal and is the whole point; differing in
  ##      anything else means the object is about something other than its path.
  ##   3. `carried` is its own display form. For `hex` that is vacuous by
  ##      construction — the rule preserves, so every string is its own display
  ##      form — and it is stated all the same, because for `bech32` and
  ##      `bech32m` it is not: BIP-173 makes a mixed-case string invalid, so a
  ##      published `Addr1Q…` is an address no reader may render. A check that
  ##      is vacuous for the one encoding this tree publishes and biting for the
  ##      four it is gated on is the shape this whole seam is: the point is that
  ##      it is HERE when the first non-hex producer arrives, keyed off the
  ##      declaration rather than off a token somebody remembered to add.
  ##
  ## An empty `carried` means the object states no identifier of its own and
  ## rules 2 and 3 have nothing to be about; the object's own `need` checks are
  ## what report a missing field, and reporting it twice from here would name the
  ## wrong defect.
  let enc = v.encodingFor(chain)
  var key, token: string
  try:
    key = identifierKeyForm(enc, kind, named)
    # The token this chain declared for THIS kind, resolved once. Reached only
    # after the call above has succeeded, so the raise `encodingFor` makes on an
    # omitted kind is already handled below rather than escaping from here.
    token = enc.encodingFor(kind)
  except ValueError as e:
    # An omitted kind, or a token outside the closed set. Already reported
    # against the registry by `encodingFor`; naming it once more per object
    # would bury the walk's real findings.
    v.err(rel, "cannot normalise a " & kind & " identifier for this chain: " &
          e.msg)
    return
  if key != named:
    # ── THE SENTENCE A PRODUCER READS WHEN IT WROTE CANONICAL IDENTIFIERS ─────
    #
    # This message used to say only that the path was wrong, and it was the
    # message a cold reader writing a Tezos recorder against §5 alone hit about
    # THIRTY TIMES for a snapshot that was right: real Tezos operation hashes are
    # base58check and carry both cases, the reader ingests every chain as `hex`
    # (`chain/ingest.nim`, one hard-coded `hexIdentifierEncoding()`, with no
    # member of §5.2b's census through which a producer could say otherwise), and
    # `hex`'s declared case rule FOLDS. So the tree was keyed by a form the
    # producer never wrote, and the only way to make the walk green was to
    # lowercase the chain's identifiers — which produces a tree whose transaction
    # hashes do not exist on the chain.
    #
    # The diagnosis is therefore not "you spelled the path wrong", and saying so
    # sent thirty refusals' worth of a recorder team at the wrong repair. The
    # constraint as it actually stands is stated instead, in the words a producer
    # can act on, and Data-Contract.md §5.6 carries the whole of it.
    v.err(rel, "the " & kind & " identifier in this object's path is '" & named &
          "', whose key form is '" & key & "'. A sharded path is derived from " &
          "and named by the KEY form, so this object is at an address no " &
          "client computes: it folds before it derives. THE KEY FORM IS A " &
          "PER-ENCODING RULE, and this tree declares the '" & token &
          "' encoding for a " & kind & ", whose case rule is keyForm=" &
          identifierCaseRule(token).keyForm &
          ". If your chain writes case-SIGNIFICANT identifiers (base58, " &
          "base58check, base64url, ss58 — Solana, Sui, TON, Cardano, Tezos, " &
          "Cosmos), lowercasing them to satisfy this is the WRONG repair: it " &
          "produces a tree whose identifiers do not exist on your chain. " &
          "Data-Contract.md §5.6 states what a producer can and cannot express " &
          "here today, and names the open blocker: a snapshot has no member " &
          "with which to declare its chain's identifier encoding, so every " &
          "snapshot is read as 'hex' and hex folds.")
  if carried.len == 0: return
  if identifierKeyForm(enc, kind, carried) != key:
    v.err(rel, "this object is published as " & kind & " '" & named &
          "' and carries '" & carried & "'. Those are two identifiers, not two " &
          "spellings of one: their key forms differ.")
  let shown = identifierDisplayForm(enc, kind, carried)
  if shown != carried:
    v.err(rel, "this object carries the " & kind & " identifier '" & carried &
          "', whose display form is '" & shown & "'. The body carries what a " &
          "page renders, and this encoding's rule says that is not it.")

const ValidationReceiptFormat* = "blocktracer/validation-receipt/v1"
  ## The `format` member of the receipt `validateTreeRunWithReceipt` issues.

proc checkExecTrace(v: var Validator, ctx: string, t: JsonNode,
                    chain, txHash: string, execIds: Table[string, string]) =
  if not v.shapeIs(t, ctx, "the overlay execution row", JObject): return
  v.mustBeOneOf(t, ctx, "availability", availabilities)
  let avail = t{"availability"}.getStr
  # §2.3a: a structurally-unobservable execution is `absent` WITH a reason,
  # never a failed fetch.
  # ING-3: a refusal reason, when the row carries one, must be a member of the
  # closed set — and only an untraced row may carry one at all. Checked here
  # rather than only at ingest because this validator is what stands between a
  # tree and publication: a reason outside the set is a failure of the pipeline,
  # and a tree that carried one would render a refusal the client cannot name.
  let rr = t{"refusalReason"}.getStr
  if rr.len > 0:
    if not isRefusalReason(rr):
      v.err(ctx, "refusalReason '" & rr & "' is not in the closed set (" &
            refusalReasonList() & "). A reason outside the set is a failure of " &
            "the pipeline, not a free-text fallback")
    if avail in ["ready", "divergent"]:
      # The fold in the other direction. A traced execution declined nothing,
      # and a refusal reason on one would be counted as a refusal by every
      # consumer that ranges over them.
      v.err(ctx, "availability '" & avail & "' is traced and must carry no " &
            "refusalReason, but carries '" & rr & "'")
  if avail in ["absent", "unsupported"]:
    if t{"reason"}.getStr.len == 0:
      v.err(ctx, "availability '" & avail & "' must carry a non-empty reason")
    return  # no artifact expected
  if avail == "onDemand":
    return  # artifact may legitimately not exist yet
  if avail in ["ready", "divergent"]:
    # Must resolve to a real, well-formed artifact. Derive its URL exactly as the
    # client would (Trace-Artifacts §2.1): executionInputId + registry pin.
    let sel = t{"selector"}.getStr("")
    let key = if sel.len > 0: sel else: "*"
    var execInputId = ""
    if key in execIds: execInputId = execIds[key]
    elif execIds.len == 1:
      # A single-execution transaction: the overlay's singular `trace` need not
      # name a selector; the one execution is unambiguous.
      for _, vId in execIds: execInputId = vId
    if execInputId.len == 0:
      v.err(ctx, "overlay execution selector '" & sel &
            "' has no matching executionInputId in the transaction facts")
      return
    if v.artifactVersion != ArtifactSchemaVersion:
      v.err(ctx, "the generation root states artifactSchemaVersion " & $v.artifactVersion &
            " (0: none), and the client derives this trace's address under version " &
            $ArtifactSchemaVersion & " (Trace-Artifacts.md §2.1)")
      return
    let reg = v.registryFor(chain)
    if reg == nil: return
    # EXACTLY AS THE CLIENT WOULD: the row's own recorder when it names one, the
    # chain's pin otherwise (blocktracer_client/trace.nim `resolveExec`). Reading
    # the pin unconditionally here would make the validator green on precisely
    # the tree the client cannot open — a chain whose containers came from two
    # recorders — which is the one shape this check exists to grade.
    # `{}` rather than `hasKey`: a row of another JSON kind names no recorder, and
    # is reported as a row by `checkExecTrace` rather than aborting the walk here.
    let rec = if t{"recorder"} != nil: t{"recorder"} else: reg{"recorder"}
    let prof = reg{"profile"}
    if rec == nil or rec{"id"}.getStr.len == 0 or rec{"build"}.getStr.len == 0:
      v.err(ctx, "no recorder to derive this trace's address from: the overlay " &
            "row names none and the chain registry pins none")
      return
    # AND THE DISPLAY DECISION, from the `/src` pointers of the transaction's code
    # hashes (Trace-Artifacts.md §2.1a). A trace written under any other decision,
    # an earlier one included, is not at this address, and its absence here is the
    # finding: the client derives this address and no other.
    # A transaction its txstate withholds admits no pair: the empty set's decision.
    let decisionHashes =
      if v.currentTxWithheld.len > 0: newSeq[string]() else: v.currentCodeHashes
    let decision = v.publishedDecisionId(chain, decisionHashes)
    if decision.len == 0: return
    let tid = deriveTraceArtifactId(execInputId, rec{"id"}.getStr,
      rec{"build"}.getStr, prof{"hash"}.getStr, reg{"traceSchema"}.getStr, decision)
    let tsh = traceShards(tid)
    let tdir = "t" / tsh.a / tsh.b / tid
    if not fileExists(v.pathOf(tdir / "manifest.json")):
      var pointers: seq[string]
      for cls in decisionHashes: pointers.add "src/" & chain & "/" & cls & "/current.json"
      let why =
        if v.currentTxWithheld.len > 0:
          "the transaction's txstate withholds its source (" & v.currentTxWithheld &
            "), so it admits no class"
        elif pointers.len == 0: "it ran none"
        else: pointers.join(", ")
      v.err(ctx, "no trace is published at " & tdir & ", the address derived from " &
            "this execution, its recorder and the display decision " & decision &
            " that the source pointers of the transaction's classes give (" & why &
            "; Trace-Artifacts.md §2.1a)")
      return
    # -1 means the overlay did not advertise a size, which is legal; a size that
    # is present must be the truth.
    let overlayBytes = if "bytes" in t: t["bytes"].getInt else: -1
    v.checkContainerAndManifest(tid, txHash, chain, execInputId, overlayBytes,
                                rec{"build"}.getStr)

# ╔══════════════════════════════════════════════════════════════════════════╗
# ║ THE VALIDATOR IS EXEMPT FROM "BUILD EVERY PATH WITH THE PATH BUILDERS",   ║
# ║ AND THE EXEMPTION IS DELIBERATE, NARROW, AND STATED HERE BECAUSE NOTHING  ║
# ║ ELSE IN THIS FILE SAID SO.                                                ║
# ╚══════════════════════════════════════════════════════════════════════════╝
#
# `contract/shards.nim` moved the six path builders down precisely so that no
# caller would ever again pair a FOLDED shard segment with a RAW name segment —
# the half-folded construction that made the producer write
# `d/{chain}/tx/0a80/0x0A807E….json` while the client computed
# `…/0x0a807e….json`, a 404. Every producer and every consumer now calls
# `txFactsPath`, `blockPath` and their siblings.
#
# THIS FILE STILL BUILDS THOSE PATHS BY HAND, on purpose, and the half-folded
# shape is the point rather than an oversight:
#
#   * `checkTransaction` below computes `shardKeyFor(…)` — which FOLDS — beside a
#     RAW `txHash` name segment, and `checkGeneration` open-codes
#     `d/{chain}/block/{raw}.json` while `blockPath` now key-forms.
#   * `txHash` and `bh` are the identifiers a published BLOCK and a published
#     BLOCK INDEX actually listed. The validator's job is to report what the tree
#     SAYS, and folding the reference before resolving it would make a
#     non-key-form reference RESOLVE — the object is there, under its key form —
#     and the tree would validate while carrying a reference no client could
#     follow. The diagnosis would be destroyed by the very normalisation that is
#     correct everywhere else.
#   * MEASURED, and this is what makes it a rule rather than a preference: the
#     identical mutation gives 4 errors on a transaction reference (the dangle
#     plus `whose key form is …`) and 1 on a block reference (the dangle alone) —
#     see `checkGeneration`'s note. Both are errors. Under the builders, both
#     would be silence.
#
# SO THE RULE HERE IS THE INVERSE OF THE RULE ELSEWHERE: a path this file builds
# to CHECK a reference is built from the reference AS WRITTEN, and
# `checkIdentifierForms` is what separately asserts that the reference was in key
# form. A future reader who "fixes" these call sites to use the builders will
# make every one of those assertions unreachable and every test still pass.
#
# WHAT IS NOT EXEMPT: anything this file derives in order to ASK A QUESTION of
# its own rather than to follow a reference. `assertHashResolves` keys the §5
# index through `hashPrefix` and the chain's declared encoding, because there it
# is the client's computation being reproduced, not the tree's claim being
# quoted.

proc readSourceWithheld(v: var Validator, chain, ctx: string, st: JsonNode) =
  ## A transaction's `sourceWithheld` (Source-Resolution §4.4), from its txstate, into
  ## `currentTxWithheld`. Where the rule judges the chain every state states it: the
  ## reason as a non-empty string, or null. An absent member, or one of any other
  ## kind, is a finding, and the transaction is then judged withheld, which is how
  ## every reader takes it.
  if not v.chainInScope(chain): return
  let w = st{"sourceWithheld"}
  if w == nil:
    v.err(ctx, "the rule judges this chain and the txstate does not state " &
          "sourceWithheld (the reason, or null)")
  elif not (w.kind == JNull or (w.kind == JString and w.getStr.len > 0)):
    v.err(ctx, "sourceWithheld is neither a non-empty reason nor null")
  v.currentTxWithheld = sourceWithheldMember(st)

proc checkTransaction(v: var Validator, chain, txHash, gen, tsv: string,
                      txShards: Table[int, JsonNode],
                      inBlock: string, inHeight: int) =
  v.walkedTx.add txHash
  v.currentTxWithheld = ""
  # Folded shard, RAW name — see the exemption above. Not a bug, and not to be
  # replaced with `txFactsPath`.
  let sh = shardKeyFor(v.encodingFor(chain), KindTransaction, txHash)
  # --- immutable TransactionFacts (§2.3) ---
  let frel = "d" / chain / "tx" / sh / txHash & ".json"
  var f = v.loadJson(frel)
  # Facts of another JSON kind are reported and then read as absent: every member
  # read below assumes an object.
  if f != nil and not v.shapeIs(f, frel, "the transaction facts", JObject): f = nil
  # ── THE TWO FORMS, CHECKED ON THE REFERENCE AND ON THE BODY ────────────────
  #
  # OUTSIDE the `f != nil` guard on purpose. `txHash` is the identifier a
  # published BLOCK listed, and its form is a fact about that reference whether
  # or not the object it names is there — a block that referenced a transaction
  # by a checksummed spelling would dangle AND be wrong, and reporting only the
  # dangle would send the reader looking for a missing file.
  #
  # It is also what makes this walk's own path construction sound: `frel` is
  # built from the raw `txHash`, so it agrees with `blocktracer_client/paths.nim`
  # — which names the object by its key form — exactly when the reference is
  # already in key form, which is what this asserts.
  #
  # `id` is a union and only its `hash` member is an encoded identifier —
  # Substrate's `blockIndex` is a pair, which is why a kind may be omitted from a
  # declaration at all — so a union of another kind carries nothing for the body
  # half of this check to be about. Aptos's `version` kind carries the
  # transaction's hash BESIDE the version, under the same member name, and that
  # hash is the identifier the object is keyed by, so it is checked too.
  v.checkIdentifierForms(chain, frel, KindTransaction, txHash,
                         (if f != nil and f{"id"}{"kind"}.getStr in ["hash", "version"]:
                            f{"id"}{"hash"}.getStr else: ""))
  var execIds = initTable[string, string]()
  if f != nil:
    for field in ["chain", "id", "order", "outcome", "roles", "cost",
                  "payload", "logs", "codeEdges", "executions", "native"]:
      discard v.need(f, frel, field)
    # discriminated unions must carry their kind
    if "id" in f: discard v.need(f["id"], frel & ".id", "kind")
    if "order" in f:
      discard v.need(f["order"], frel & ".order", "kind")
      # ── THE CHAIN'S DECLARED ORDERING KIND, CHECKED AGAINST THE ROW ────────
      #
      # The registry states which quantity sequences this chain's transactions
      # (Configuration.md §2.1, from Static-Site-Architecture.md §2.3's union).
      # A row of a different kind means the chain-wide claim is false of at
      # least one of its own transactions — and a consumer that selected a
      # comparison from the declaration would then be comparing the wrong
      # quantity, silently, which is the failure a declaration is supposed to
      # remove rather than introduce.
      #
      # A chain that declares nothing is checked against nothing. That is the
      # compatibility case (§2.2), not a finding.
      let declaredOrder = v.profileFor(chain).ordering
      let rowKind = f["order"]{"kind"}.getStr
      if declaredOrder.state == dsDeclared and rowKind.len > 0 and
         rowKind != $declaredOrder.kind:
        v.err(frel, "this row is ordered by '" & rowKind &
              "' and the registry declares this chain is ordered by '" &
              $declaredOrder.kind & "'")
    if "outcome" in f:
      v.mustBeOneOf(f["outcome"], frel & ".outcome", "overall", outcomeOveralls)
    # §2.3b: mutable interpretation must NOT be baked into the immutable facts.
    for forbidden in ["canonical", "canonicality", "finality", "trace",
                      "validation"]:
      if forbidden in f:
        v.err(frel, "immutable facts must not carry mutable field '" &
              forbidden & "' (four-layer split, §2.3b)")
    if "executions" in f and v.shapeIs(f["executions"], frel & ".executions",
                                       "the facts' 'executions'", JArray):
      for e in f["executions"]:
        let sel = e{"selector"}.getStr("")
        let eid = e{"executionInputId"}.getStr
        if eid.len == 0:
          v.err(frel, "execution selector '" & sel & "' missing executionInputId")
        execIds[if sel.len > 0: sel else: "*"] = eid
  # --- GenerationTransactionState (§2.3b) ---
  # Per-epoch shards when the root lists them (Static-Site-Architecture §2.1,
  # amended 2026-12-02), found by the height the facts state; otherwise the
  # per-transaction object every older generation publishes.
  let fh = (if f != nil: f{"order"}{"height"} else: nil)
  var stateEntry: JsonNode
  if txShards.len > 0 and fh != nil and fh.kind == JInt:
    # The block that lists it says where it is; its facts can state the height a
    # reorganisation took it from. One state, in that epoch's shard and in no other:
    # a reader starts at the facts' height and takes the first it finds.
    let key = txStateKey(v.encodingFor(chain), txHash)
    let e = epochOf(if inHeight >= 0: inHeight else: fh.getInt)
    let ctx = "txstate epoch " & $e & " ← " & frel
    for other, shard in txShards:
      if other != e and shard != nil and shard{"states"}{key} != nil:
        v.err(ctx, "the shard of epoch " & $other & " has a state for " & txHash & " too")
    if e notin txShards:
      v.err(ctx, "the root lists txstate shards and none for this transaction's epoch")
    elif txShards[e] != nil:
      let st = txShards[e]{"states"}{key}
      if st == nil:
        v.err(ctx, "the epoch's txstate shard has no state for " & txHash)
      else:
        stateEntry = st
        discard v.need(st, ctx, "canonical")
        discard v.need(st, ctx, "finality")
        # Optional: a generation published before it states none.
        let now = st{"inclusion"}
        if now != nil:
          if now{"block"}.getStr != inBlock or now{"height"}.getInt(-1) != inHeight or
             now{"index"}.getInt(-1) < 0:
            v.err(ctx, "inclusion does not name the block that lists the transaction, " &
                  inBlock & " at " & $inHeight)
        v.readSourceWithheld(chain, ctx, st)
  else:
    let strel = "d" / chain / "g" / gen / "txstate" / sh / txHash & ".json"
    let st = v.loadJson(strel)
    if st != nil:
      stateEntry = st
      discard v.need(st, strel, "canonical")
      discard v.need(st, strel, "finality")
      v.readSourceWithheld(chain, strel, st)
  # --- TraceSelection overlay (§2.3a/§2.3b) ---
  let version = traceVersionOf(stateEntry, tsv)
  let orel = "d" / chain / "ts" / version / sh / txHash & ".json"
  let ov = v.loadJson(orel)
  # A version of its own is the name of the record's bytes, so the two cannot disagree.
  if ov != nil and version != tsv and version != ownVersionOf(readFile(v.pathOf(orel))):
    v.err(orel, "the record's version is not the name of its content")
  if version == tsv and addsReplay(ov):
    v.err(orel, "the record adds to the transaction's facts, and its state names no version for it")
  # The facts as a reader takes them: with what the record says of the replay.
  let served = withReplay(f, ov)
  # THE CLASS EACH EXECUTED ADDRESS RAN, from the transaction's code edges, for the
  # frame and position checks the overlay walk below reaches. The display decision
  # itself is read from the `/src` pointers (`classWhyNot`), never from this object.
  v.currentClassOf = initTable[string, string]()
  v.currentCodeHashes = @[]
  let edges = (if served != nil: served{"codeEdges"} else: nil)
  if edges != nil and edges.kind == JArray:
    for e in edges:
      let ad = e{"address"}.getStr.toLowerAscii
      let cls = e{"codeHash"}.getStr
      if ad.len > 0 and cls.len > 0: v.currentClassOf[ad] = cls
      if cls.len > 0 and cls notin v.currentCodeHashes: v.currentCodeHashes.add cls
  if ov != nil and v.shapeIs(ov, orel, "the trace-selection overlay", JObject):
    if "executions" in ov:
      if v.shapeIs(ov["executions"], orel & ".executions", "the overlay's 'executions'",
                   JArray):
        for t in ov["executions"]:
          v.checkExecTrace(orel & ".executions[]", t, chain, txHash, execIds)
    elif "trace" in ov:
      v.checkExecTrace(orel & ".trace", ov["trace"], chain, txHash, execIds)
    else:
      v.err(orel, "overlay must carry either 'trace' or 'executions'")

# ---------------------------------------------------------------------------
# Optional render + search-index layers (Static-Site-Architecture §2, §4;
# Search-And-Routing §5, §6). The sealed generation root ENUMERATES whichever of
# these layers a generation carries (§2.9: entry pages are "route" objects, `/idx/**`
# is "in root"). When declared, they must be present and complete: every entity the
# validator walked must have an entry page and must resolve in the hash index. A
# data-only tree (no `render`/`idx` in root) is still contract-valid — the layers are
# additive, `may decline` for old clients (§2.9).
# ---------------------------------------------------------------------------

proc loadBytes(v: var Validator, rel: string): tuple[data: string, ok: bool] =
  let p = v.pathOf(rel)
  v.visited.incl rel
  if not fileExists(p):
    v.err(rel, "declared in generation root but missing")
    return ("", false)
  v.countObject()
  (readFile(p), true)

proc checkEntryPage(v: var Validator, htmlRel, canonicalPath, robots,
                    wantKind, wantId: string): JsonNode =
  ## Shared entry-page conformance: the page exists, carries the right metadata, and
  ## inlines a `#bt-data` island whose JSON identifies the entity (§4.2). Returns the
  ## parsed inlined data (or nil) so the caller can cross-check it against the data
  ## plane — an entry page is a materialised view, never a second source of truth (§3.1).
  let (html, ok) = v.loadBytes(htmlRel)
  if not ok: return nil
  if ("<link rel=\"canonical\" href=\"" & siteBase & canonicalPath & "\">") notin html:
    v.err(htmlRel, "missing/incorrect canonical link for " & canonicalPath)
  if ("<meta name=\"robots\" content=\"" & robots & "\">") notin html:
    v.err(htmlRel, "missing/incorrect robots policy (expected '" & robots & "')")
  let (payload, found) = extractInlineData(html)
  if not found:
    v.err(htmlRel, "no inlined #bt-data island (§4.2): " & islandProblem(html))
    return nil
  # The payload must be intact JSON after unescaping — the escaping of <, >, & must
  # round-trip (a `</script>` breakout would corrupt it here).
  var data: JsonNode
  try: data = parseJson(payload)
  except CatchableError as e:
    v.err(htmlRel, "inlined data is not valid JSON: " & e.msg)
    return nil
  if data{"kind"}.getStr != wantKind:
    v.err(htmlRel, "inlined data.kind '" & data{"kind"}.getStr &
          "' != expected '" & wantKind & "'")
  if wantId.len > 0 and data{wantKind & "Hash"}.getStr("") != wantId and
     data{"address"}.getStr("") != wantId and data{"txHash"}.getStr("") != wantId and
     data{"blockHash"}.getStr("") != wantId:
    v.err(htmlRel, "inlined data does not identify entity " & wantId)
  data

proc checkRenderLayer(v: var Validator, chain: string, root: JsonNode) =
  let render = root{"render"}
  if render == nil: return   # data-only tree — entry pages not required
  # Home (Page-Descriptions §2) — the one page that is index,follow (§5 class I0).
  let homeRel = render{"home"}.getStr("index.html")
  let home = v.checkEntryPage(homeRel, "/", "index,follow", "home", "")
  if home != nil:
    var listed = false
    let chains = home{"chains"}
    if chains != nil and v.shapeIs(chains, homeRel & " #bt-data.chains",
                                   "the home page island's 'chains'", JArray):
      for c in chains:
        if c.getStr == chain: listed = true
    if not listed:
      v.err(homeRel, "home page does not list chain '" & chain & "'")
  if not render{"entryPages"}.getBool(false): return
  # Every walked transaction, block and address is an ordinary addressable entity
  # (§5 class N1, noindex,follow) and MUST have a per-entity page inlining its data.
  for tx in v.walkedTx:
    let rel = chain / "tx" / tx / "index.html"
    let d = v.checkEntryPage(rel, "/" & chain & "/tx/" & tx, "noindex,follow", "tx", tx)
    if d != nil:
      let onDisk = v.loadJson("d" / chain / "tx" /
                              shardKeyFor(v.encodingFor(chain), KindTransaction, tx) /
                              tx & ".json")
      if onDisk != nil and d{"facts"} != onDisk:
        v.err(rel, "inlined tx facts differ from the /d data plane (not a view)")
  for bh in v.walkedBlock:
    let rel = chain / "block" / bh / "index.html"
    let d = v.checkEntryPage(rel, "/" & chain & "/block/" & bh, "noindex,follow", "block", bh)
    if d != nil:
      let onDisk = v.loadJson("d" / chain / "block" / bh & ".json")
      if onDisk != nil and d{"block"} != onDisk:
        v.err(rel, "inlined block detail differs from the /d data plane (not a view)")
  for a in v.walkedAddr:
    discard v.checkEntryPage(chain / "address" / a / "index.html",
      "/" & chain & "/address/" & a, "noindex,follow", "address", a)

proc assertHashResolves(v: var Validator, shards: Table[string, string],
                        prefixLen: int, identifier, chain: string, kind: int) =
  ## Is this entity resolvable through the §5 index?
  ##
  ## THE ENCODING COMES FROM THE CHAIN'S OWN DECLARATION, read back out of the
  ## tree under validation — the same value the producer keyed with. A validator
  ## that assumed hex here would pass a base58 chain's tree by looking in a shard
  ## the producer never wrote and reporting the miss as the producer's.
  let encoding = try:
      v.encodingFor(chain).encodingFor(identifierKindOf(kind))
    except ValueError as e:
      v.err("idx/hash", "cannot key " & hkName(kind) & " " & identifier &
            " on chain " & chain & ": " & e.msg)
      return
  let prefix = hashPrefix(encoding, identifier, prefixLen)
  if prefix notin shards:
    v.err("idx/hash", "no shard covers " & hkName(kind) & " " & identifier)
    return
  var hit = false
  for e in lookupHash(shards[prefix], encoding, identifier):
    if e.chain == chain and e.kind == kind: hit = true
  if not hit:
    v.err("idx/hash", "hash index does not resolve " & hkName(kind) & " " &
          identifier & " on chain " & chain)

# ── EVERY ARRAY THIS WALK ITERATES IS TAKEN WITH `getElems` ───────────────────
#
# `for x in node{"k"}` ITERATES A NIL `JsonNode` WHEN THE KEY IS ABSENT, and `items`
# on a nil node does not raise — it SEGFAULTS. So a published tree whose generation
# root carried `maps` but no `maps.height` KILLED this validator rather than being
# walked or reported, and a dead process is the least actionable report there is.
# Reproduced by deleting that one member from a conforming tree: exit 139, no
# finding, no output at all.
#
# `getElems` answers the empty sequence for an absent key, which is also the right
# READING of it: an absent array and an empty one say the same thing here, and both
# are shapes a producer legitimately writes — a generation with no height epochs, a
# chain with no address lists, a block that settled no transaction. A finding would
# be wrong as well as noisy.
#
# It matters more than it did, because this validator is now SHIPPED: the recorder
# conformance kit hands it to people whose trees are malformed by definition, which
# is what they are running it to find out.

proc checkSearchIndices(v: var Validator, chain: string, root: JsonNode) =
  let idx = root{"idx"}
  if idx == nil: return   # no search indices in this generation
  # --- §5 the global hash index ---
  let hi = idx{"hash"}
  if hi == nil:
    v.err("idx", "root.idx missing 'hash' descriptor")
  else:
    let ver = hi{"version"}.getStr("1")
    let prefixLen = hi{"prefixLen"}.getInt(2)
    var shards = initTable[string, string]()
    for pn in hi{"shards"}.getElems:
      let prefix = pn.getStr
      let (data, ok) = v.loadBytes("idx" / "hash" / ver / prefix & ".bin")
      if not ok: continue
      let dec = decodeHashShard(data)
      if dec.err.len > 0:
        v.err("idx/hash/" & ver / prefix & ".bin", "malformed shard: " & dec.err)
        continue
      if dec.prefixLen != prefixLen:
        v.err("idx/hash/" & ver / prefix & ".bin",
              "shard prefixLen " & $dec.prefixLen & " != root's " & $prefixLen)
      shards[prefix] = data
    # Coverage: the index must actually index the demo's dataset (§5).
    for h in v.walkedTx: v.assertHashResolves(shards, prefixLen, h, chain, hkTx)
    for h in v.walkedBlock: v.assertHashResolves(shards, prefixLen, h, chain, hkBlock)
    for h in v.walkedAddr: v.assertHashResolves(shards, prefixLen, h, chain, hkAddress)
  # --- §6 name shards ---
  for mp in idx{"names"}.getElems:
    let meta = v.loadJson(mp.getStr)
    if meta == nil: continue
    for f in ["shardBits", "shardCount", "shards"]: discard v.need(meta, mp.getStr, f)
    let shardBits = meta{"shardBits"}.getInt(0)
    for sp in meta{"shards"}.getElems:
      let (data, ok) = v.loadBytes(sp.getStr)
      if not ok: continue
      let dec = decodeNameShard(data)
      if dec.err.len > 0:
        v.err(sp.getStr, "malformed name shard: " & dec.err); continue
      if dec.shardBits != shardBits:
        v.err(sp.getStr, "shard shardBits disagrees with meta.json")
      for t in dec.terms:
        # Every term must hash into the shard it was placed in (§6 sharding rule).
        if shardOf(t.term, shardBits) != dec.shardNo:
          v.err(sp.getStr, "term '" & t.term & "' does not hash to this shard")
        for p in t.postings:
          if p.kind.len == 0 or p.id.len == 0:
            v.err(sp.getStr, "posting for '" & t.term & "' missing kind/id")
          if p.provenance notin [provCurated, provSelfDeclared]:
            v.err(sp.getStr, "posting for '" & t.term &
                  "' has no valid provenance (§6.2)")

proc checkGeneration(v: var Validator, chain, gen: string) =
  v.walkedTx = @[]; v.walkedBlock = @[]; v.walkedAddr = @[]
  let rrel = "d" / chain / "g" / gen / "root.json"
  let root = v.loadJson(rrel)
  if root == nil: return
  # THE SAME REFUSAL, FOR THE SAME REASON — see the manifest gate above. Walking a
  # generation whose root declares a version this build does not read means loading
  # every map and every object in it against a schema they were not written to, and
  # reporting the resulting noise as findings.
  if v.need(root, rrel, "contractVersion"):
    let cv = root["contractVersion"].getInt
    if not contractSupported(cv):
      v.err(rrel, "unsupported contract version " & $cv &
            " (validator supports " & $ContractVersion &
            "); refused by name rather than read in part — Data-Contract.md §3.1 rule 1")
      return
  v.artifactVersion = root{"artifactSchemaVersion"}.getInt
  let tsv = root{"traceSelectionVersion"}.getStr("1")
  let maps = root{"maps"}
  if maps == nil:
    v.err(rrel, "missing 'maps' — generation root must reference every derived map")
    return
  let summary = v.loadJson(maps{"summary"}.getStr)
  # WHETHER THIS GENERATION DECLARES ITSELF SYNTHETIC, read from its own summary (the
  # declaration every page renders). The source-display rule below judges resolved
  # artifacts of a real chain; a synthetic generation's bundles are the fixture
  # program its producer compiled itself, not an artifact any package distributed.
  v.syntheticGeneration = summary != nil and summary.kind == JObject and
    summary{"provenance"}{"kind"}.getStr == "synthetic"
  if v.syntheticGeneration: v.syntheticChains.incl chain
  # height epochs
  for p in maps{"height"}.getElems: discard v.loadJson(p.getStr)
  # txstate epoch shards, keyed by epoch for `checkTransaction`
  var txShards = initTable[int, JsonNode]()
  for p in maps{"txstate"}.getElems:
    let e = txStateShardEpoch(p.getStr)
    if e >= 0: txShards[e] = v.loadJson(p.getStr)
  # block indices -> block details -> transactions
  for p in maps{"blocks"}.getElems:
    let bi = v.loadJson(p.getStr)
    if bi == nil: continue
    for bh in bi{"blocks"}.getElems:
      v.walkedBlock.add bh.getStr
      # Open-coded rather than `blockPath`, which now key-forms — see the
      # exemption block above `checkTransaction`. `bh` is what the block index
      # WROTE, and resolving its key form instead would make a mis-spelled
      # reference resolve and delete the diagnosis.
      let brel = "d" / chain / "block" / bh.getStr & ".json"
      let bd = v.loadJson(brel)
      # ── OUTSIDE THE `bd == nil` GUARD, MIRRORING `checkTransaction` ──────────
      #
      # `bh` is the identifier a published BLOCK INDEX listed, and its form is a
      # fact about that reference whether or not the object it names is there — a
      # generation that referenced a block by a checksummed spelling would dangle
      # AND be wrong, and reporting only the dangle sends the reader looking for a
      # missing file. That argument was made at length on the transaction arm and
      # this arm had it the other way round: MEASURED, the identical mutation gave
      # 4 errors on a transaction reference (dangle plus `whose key form is …`) and
      # 1 on a block reference (dangle only). So "every published block reference
      # is its own key form" held only for references that RESOLVE — which is the
      # arm `blockPath`'s old no-fold reasoning leant on.
      #
      # An absent object carries no body, so rules 2 and 3 have nothing to be
      # about and `carried` is empty, which `checkIdentifierForms` documents.
      v.checkIdentifierForms(chain, brel, KindBlock, bh.getStr,
                             (if bd != nil: bd{"hash"}.getStr else: ""))
      if bd == nil: continue
      for tx in bd{"transactions"}.getElems:
        v.checkTransaction(chain, tx.getStr, gen, tsv, txShards,
                           bd{"hash"}.getStr, bd{"height"}.getInt(-1))
  # address lists -> segments
  for p in maps{"addr"}.getElems:
    let al = v.loadJson(p.getStr)
    # ── OUTSIDE THE `al == nil` GUARD, FOR THE BLOCK ARM'S REASON ─────────────
    #
    # `p` is the path the generation root REFERENCES, so its name segment is a
    # published reference to an address and its form is a fact about that
    # reference whether or not the object resolves. It was inside both this guard
    # and an `"address" in al` one, so a sealed root naming an address index in a
    # non-key form got the dangle alone.
    #
    # The published path names the key form; the body carries the display form.
    # `p` is the object's OWN path, so the name is read out of the layout rather
    # than recomputed — recomputing it here would compare the derivation to
    # itself.
    v.checkIdentifierForms(chain, p.getStr, KindAddress,
                           p.getStr.splitFile.name,
                           (if al != nil: al{"address"}.getStr else: ""))
    if al == nil: continue
    if not v.shapeIs(al, p.getStr, "the address list", JObject): continue
    if "address" in al:
      v.walkedAddr.add al{"address"}.getStr
    for sp in al{"segments"}.getElems: discard v.loadJson(sp.getStr)
  # Optional render + search-index layers the sealed root enumerates (§2.9).
  v.checkRenderLayer(chain, root)
  v.checkSearchIndices(chain, root)

# ── THE TREE'S OWN FILES, AS AN UPLOADER SEES THEM ──────────────────────────
#
# The uploaders upload every regular file under the tree (`publisher.enumerateTree`
# walks regular files and does not follow a link), so one walk over the tree under
# test, in the same terms, finds what the checks below hold to the contract:
#
# * a SYMBOLIC LINK is refused. The publisher skips one, so the bytes behind it are
#   not uploaded while a check that followed it would have read them; and a link to
#   a directory can make a walk that follows it endless. The walk does not follow
#   one, and the finding names it;
# * an `index.html` is an entry page: the page of an entity the walk reaches is checked
#   there (`checkEntryPage`), and one at any other path is not judged;
# * any other HTML file is refused, except `404.html` at the root, the site's
#   not-found page, which carries no island (`checkNotFoundPage`);
# * a static host's control file at the root is refused, except `_headers`, which
#   must be the Content-Encoding and Cache-Control rules the local object store
#   writes for files the tree holds (`checkHeadersFile`).
#
# The scope of the verdict, and what it leaves out, is stated in
# `docs/data-contract.md` ("Scope").

const
  NotFoundPage = "404.html"
    ## The not-found page `static_export` writes at the root (SEO-And-Crawl-Budget.md
    ## §5, class G0).
  HostControlFiles = ["_headers", "_redirects", "_routes.json", "_worker.js"]
    ## The names a static host reads at the root of an uploaded directory as its own
    ## configuration rather than serving them (Cloudflare Pages:
    ## https://developers.cloudflare.com/pages/configuration/headers/,
    ## …/redirects/, …/functions/routing/, …/functions/advanced-mode/).

proc isHtmlName(name: string): bool =
  let ext = name.splitFile.ext.toLowerAscii
  ext in [".html", ".htm"]

proc checkHeadersFile(v: var Validator, rel: string) =
  ## A `_headers` file at the root: Cloudflare Pages' format, a path at column zero
  ## followed by indented `Name: value` lines
  ## (https://developers.cloudflare.com/pages/configuration/headers/). The one
  ## producer of this file (`LocalObjectStore.noteHeaders`) writes the encoding of a
  ## pre-compressed object and the `cacheControlFor` its key, so that is all one may
  ## hold: each path names a regular file the tree carries, with no placeholder or
  ## splat, and each header is `Content-Encoding` with an encoding this build
  ## implements, or `Cache-Control` with exactly the policy's value for that key. It
  ## does not check that a rule's encoding is the one the file is stored in.
  ##
  ## The file holds printable ASCII and line feeds, and a path the characters of the
  ## tree's own names (`HeaderPathChars`). A static host decodes and normalises a rule's
  ## path, and a file lookup stops at a NUL, so with any other character the file looked
  ## up here and the one the host applies the rule to could differ.
  const HeaderPathChars = {'A'..'Z', 'a'..'z', '0'..'9', '/', '.', '_', '-', '~', '+', '@', '='}
  let (body, ok) = v.loadBytes(rel)
  if not ok: return
  for i, c in body:
    if c != '\n' and c notin {' ' .. '~'}:
      v.err(rel, "holds the byte 0x" & toHex(ord(c), 2) & " at offset " & $i &
            "; a _headers file here is printable ASCII and line feeds")
      return
  var path, target = ""
  var n = 0
  for line in body.splitLines:
    inc n
    let at = rel & ":" & $n
    if line.strip.len == 0 or line.strip.startsWith("#"): continue
    if line[0] notin {' ', '\t'}:
      path = line.strip
      target = (if path.startsWith("/"): path[1 .. ^1] else: path)
      # A path that leaves the tree (`..`, a second leading slash, a backslash) or
      # walks a link is refused before any lookup, so the check never reads outside
      # the tree to decide that a rule names "a file in it".
      var badSeg = false
      for seg in target.split('/'):
        if seg.len == 0 or seg == "." or seg == "..": badSeg = true
      if not path.startsWith("/") or not allCharsInSet(path, HeaderPathChars) or
         target.len == 0 or target.startsWith("/") or
         badSeg or
         not fileExists(v.root / target) or symlinkExists(v.root / target):
        v.err(at, "the rule's path '" & path & "' names no file in the tree")
      continue
    if path.len == 0:
      v.err(at, "a header line with no path before it")
      continue
    let colon = line.find(':')
    let name = (if colon < 0: line.strip else: line[0 ..< colon].strip)
    let value = (if colon < 0: "" else: line[colon + 1 .. ^1].strip)
    if name.toLowerAscii == "cache-control":
      let want = cacheControlFor(target)
      if value != want or value.len == 0:
        v.err(at, "Cache-Control '" & value & "' is not the cache policy's value for '" &
              path & "'" & (if want.len > 0: ", '" & want & "'" else: ": it has none"))
      continue
    if name.toLowerAscii != "content-encoding":
      v.err(at, "sets '" & name & "'; a _headers rule here sets Content-Encoding and " &
            "Cache-Control only")
      continue
    let enc = parseContainerEncoding(value)
    if not enc.ok or value.len == 0:
      v.err(at, "Content-Encoding '" & value & "' is not an encoding this build " &
            "implements")

proc checkNotFoundPage(v: var Validator, rel: string) =
  ## The root `404.html`. It is no entity's page, so it inlines no data: the island's
  ## id may not occur in it at all (`islandTokenAt`, the reserved-word reading).
  let (html, ok) = v.loadBytes(rel)
  if not ok: return
  if islandTokenAt(html) >= 0:
    v.err(rel, "carries the #bt-data island's id, and the not-found page inlines no data")

proc treePages(v: var Validator): seq[string] =
  ## One walk over the tree under test, in the uploader's terms (see above). Returns
  ## the `index.html` pages, sorted; records every other finding on the way. The
  ## pages themselves are checked where their entities are walked (`checkEntryPage`).
  if not dirExists(v.root): return
  var workerReported = false
  for rel0 in walkDirRec(v.root, yieldFilter = {pcFile, pcLinkToFile, pcLinkToDir},
                         followFilter = {pcDir}, relative = true):
    let rel = rel0.replace('\\', '/')
    let parts = rel.split('/')
    if symlinkExists(v.root / rel):
      v.err(rel, "is a symbolic link; the tree is uploaded as regular files and a " &
            "link is not one, so it is refused rather than followed")
      continue
    if parts[0] == "_worker.js":
      if not workerReported:
        workerReported = true
        v.err("_worker.js", "is a static host's control file, not content; the tree " &
              "carries no control file but _headers")
      continue
    if parts.len == 1 and parts[0] in HostControlFiles:
      if parts[0] == "_headers": v.checkHeadersFile(rel)
      else:
        v.err(rel, "is a static host's control file, not content; the tree carries " &
              "no control file but _headers")
      continue
    let name = parts[^1]
    if name == "index.html":
      result.add rel
    elif rel == NotFoundPage:
      v.checkNotFoundPage(rel)
    elif isHtmlName(name):
      v.err(rel, "is an HTML file and not a page: the explorer's pages are " &
            "index.html at a route's path and 404.html at the root")
  result.sort()


# ── THE ACCEPTED-GENERATIONS RECORD, AS PUBLISHED ───────────────────────────
#
# `d/<chain>/accepted.json` (`contract/accepted`) lists the generations that passed
# validation in full, append-only and hash-chained, and the chain pointer records
# its head (`acceptedHead`). Its one writer is the publisher, from a validation
# receipt. What is judged here is the record itself: that it parses, that its chain
# verifies, that the pointer names its head, and that every generation it lists is
# still published with the root bytes it was accepted with, at the schema floor,
# under a rule set this validator knows. Which pages may be judged against which
# accepted generation is not decided here.

proc checkAcceptedRecord(v: var Validator, chain: string) =
  ## Judge `chain`'s accepted-generations record (see above). A tree with no record
  ## and no `acceptedHead` has nothing to judge.
  let recRel = acceptedPath(chain)
  let curRel = "d" / chain / "current.json"
  let pointer = v.readIfPresent(curRel)
  let headNode = (if pointer != nil and pointer.kind == JObject: pointer{"acceptedHead"}
                  else: nil)
  let headStr = (if headNode != nil and headNode.kind == JString: headNode.getStr else: "")
  if headNode != nil and headNode.kind != JString:
    v.err(curRel, "records acceptedHead " & $headNode & ", which is not a string")
    return
  let recFile = v.pathOf(recRel)
  if not fileExists(recFile):
    if headNode != nil:
      v.err(curRel, "records acceptedHead " & headStr & ", and there is no " & recRel &
            " for it to be the head of: the record was removed")
    return
  v.countObject()
  let (rec, perr) = parseAccepted(readFile(recFile), chain)
  if perr.len > 0:
    v.err(recRel, "is not an accepted-generations record: " & perr)
    return
  let (hashes, cerr) = verifyChain(rec)
  if cerr.len > 0:
    v.err(recRel, "its hash chain does not verify: " & cerr)
    return
  if headStr.len == 0:
    v.err(curRel, "records no acceptedHead, and " & recRel & " exists: the pointer " &
          "must name the record's head as of its flip")
    return
  if headStr notin hashes:
    v.err(curRel, "records acceptedHead " & headStr & ", which is the hash of no entry " &
          "of " & recRel & " (" & $rec.entries.len & " entries" &
          (if hashes.len > 0: ", last " & hashes[^1] else: "") &
          "): the record was truncated or the head belongs to another record")
    return
  for e in rec.entries:
    let ctx = recRel & ".entries[" & e.generation & "]"
    let rootRel = rootPath(chain, e.generation)
    let rootFile = v.pathOf(rootRel)
    if not fileExists(rootFile):
      v.err(ctx, "lists generation '" & e.generation & "', and its root " & rootRel &
            " is not published: the generation is partial")
      continue
    let bytes = readFile(rootFile)
    let why = entryWhyNot(e.generation, e.artifactSchemaVersion, e.rootSha256,
                          e.validatedUnder, declaredVersionOf(bytes))
    if why.len > 0:
      v.err(ctx, why)
    elif rootDigest(bytes) != e.rootSha256:
      v.err(ctx, "lists generation '" & e.generation & "' with root digest " &
            e.rootSha256 & ", and " & rootRel & " now hashes to " & rootDigest(bytes) &
            ": the root changed after it was accepted")


proc runValidation(root: string, pointerTargets = "", progressEvery = 0,
                   generationOverride = initTable[string, string](),
                   recordCheck = true, onlyChain = "", unpacked: UnpackedRecord = nil): Validator =
  ## THE ONE WALK. Everything public below is this, read differently — which is
  ## the property `validateTree`'s own doc comment asks for ("ONE walk and one
  ## sentence per finding rather than two implementations that can drift"), and
  ## which adding a second entry point would have broken if it had copied the
  ## body instead of calling it.
  result = Validator(root: root, pointerTargets: pointerTargets,
                     progressEvery: progressEvery, recordCheck: recordCheck,
                     onlyChain: onlyChain, unpacked: unpacked,
                     visited: initHashSet[string]())
  # A pointer-targets tree that was asked for and is not there is a finding, not
  # a silent fall back to `root` alone: the caller said the pointers' targets
  # live there, so validating without it would report every one as dangling
  # for the wrong reason, or, worse, find nothing to check.
  if pointerTargets.len > 0 and not dirExists(pointerTargets):
    result.findings.add ValidationFinding(
      context: pointerTargets,
      message: "the pointer-targets tree " & pointerTargets & " does not exist")
    return
  let crel = "d"  # discover chains under /d
  if not dirExists(root / crel):
    # THE CONTEXT IS THE ROOT ITSELF, which is the file this finding is about as
    # nearly as one exists: the tree has no data plane, so no object inside it
    # can be named. It used to be a bare sentence with no context at all, which
    # rendered as a finding `blocktracer-conformance` reported as naming no file.
    result.findings.add ValidationFinding(
      context: root / "d", message: "no /d data plane found under " & root)
    return
  # ── A TREE THAT PUBLISHES CHAINS CARRIES THEIR REGISTRY, CHECKED UP FRONT ─────
  #
  # Every chain's recorder pin, profile and identifier encoding are read from the
  # registry, so without it no trace address and no shard path in the tree can be
  # derived. Its absence used to be reported only when some later check happened to
  # read a registry row, so whether it was named at all depended on what else the
  # tree held. It is the tree's own file (`PointerTargetPrefixes`), so it is looked
  # for in `root` alone.
  var publishesChains = false
  for chainDir in walkDir(root / crel):
    if chainDir.kind == pcDir: publishesChains = true; break
  if publishesChains and not fileExists(root / RegistryRel):
    result.err(RegistryRel, "the tree publishes chains under d/ and carries no chain " &
               "registry; every chain's recorder pin, profile and identifier encoding " &
               "are read from it, so none of its trace addresses or shard paths can be " &
               "derived")
  for chainDir in walkDir(root / crel):
    if chainDir.kind != pcDir: continue
    let chain = extractFilename(chainDir.path)
    if onlyChain.len > 0 and chain != onlyChain: continue
    let cur = result.loadJson("d" / chain / "current.json")
    if cur == nil: continue
    for field in ["chain", "generation", "head", "finalized"]:
      discard result.need(cur, "d" / chain / "current.json", field)
    let gen = generationOverride.getOrDefault(chain, cur{"generation"}.getStr)
    if gen.len > 0:
      result.walkedGeneration[chain] = gen
      result.checkGeneration(chain, gen)
    # The chain's accepted-generations record, judged on its own: no page is
    # judged against it (`checkAcceptedRecord`).
    if result.recordCheck: result.checkAcceptedRecord(chain)
  # Every published source bundle, after every generation, so each chain's synthetic
  # declaration is known (`checkEveryPublishedBundle`).
  result.checkEveryPublishedBundle()
  # The tree's own files, as an uploader sees them: a link, a stray HTML file or a
  # host control file is a finding (`treePages`). Not in the one-chain walk, which
  # judges a generation, not an upload.
  if onlyChain.len == 0: discard result.treePages()

proc validateTreeFindings*(root: string, pointerTargets = ""): seq[ValidationFinding] =
  ## Validate a published tree rooted at `root`. Returns the findings — empty
  ## means the tree conforms to contract version `ContractVersion`.
  ##
  ## THE STRUCTURED ENTRY POINT, and `validateTree` below is this one rendered.
  ## A caller that wants to report the offending FILE takes it from
  ## `findingFile` rather than looking for it in the sentence: a dangling
  ## reference names a path that is not on disk, which is precisely the case a
  ## scan over "tokens that exist" cannot find, and it is the commonest finding
  ## this check produces.
  ##
  ## `pointerTargets`, when given, is a read-only tree the data plane may be
  ## resolved against too; see `Validator.pointerTargets`.
  runValidation(root, pointerTargets).findings

proc validateTree*(root: string, pointerTargets = ""): seq[string] =
  ## Validate a published tree rooted at `root`. Returns the list of conformance
  ## errors — empty means the tree conforms to contract version `ContractVersion`.
  ##
  ## Defined as `validateTreeFindings` rendered, so there is ONE walk and one
  ## sentence per finding rather than two implementations that can drift.
  for f in validateTreeFindings(root, pointerTargets): result.add f.errorLine

proc validateTreeReport*(root: string, pointerTargets = ""):
    tuple[findings, notMeasured: seq[ValidationFinding]] =
  ## `validateTreeFindings` PLUS the checks that could not be run and why.
  ##
  ## A separate entry point rather than a changed return type, deliberately: the
  ## twenty-odd existing call sites ask "does this tree conform" and that question
  ## and its answer are unchanged. What is new is a caller that also wants to
  ## report what it did not look at — `blocktracer-validate` and
  ## `blocktracer-conformance` — and a check nobody reports as unrun is a check
  ## that silently became optional.
  let v = runValidation(root, pointerTargets)
  (v.findings, v.notMeasured)

const
  ExitConforms* = 0
    ## `blocktracer-validate`'s exit status when the tree conforms and every check ran.
  ExitFindings* = 1
    ## ... when the tree has at least one conformance finding.
  ExitUsage* = 2
    ## ... on a usage error: no tree was read.
  ExitNotMeasured* = 3
    ## ... when the tree has no finding and at least one check could not be run
    ## (`Validator.notMeasured`: today, a pre-compressed object with no decoder on
    ## PATH; a decoder that is present and refuses the bytes is a finding). Such a tree is not reported as conforming: a
    ## check that did not run is not a check that passed, and every caller that
    ## gates an upload on this command reads any non-zero status as a refusal.

func verdictExitCode*(failed: bool, notMeasured: int): int =
  ## THE ONE EXIT-STATUS SCHEME for a conformance verdict, shared by
  ## `blocktracer-validate` and `blocktracer-conformance`. A failure outranks a
  ## check that could not be run: the tree is refused either way, and a failure is
  ## the stronger statement about it.
  if failed: ExitFindings
  elif notMeasured > 0: ExitNotMeasured
  else: ExitConforms

func validateExitCode*(findings, notMeasured: openArray[ValidationFinding]): int =
  ## `verdictExitCode` for one validator run.
  verdictExitCode(findings.len > 0, notMeasured.len)

proc validateTreeRun*(root: string, pointerTargets = "", progressEvery = 0):
    tuple[findings, notMeasured: seq[ValidationFinding], objects: int] =
  ## `validateTreeReport` plus the number of objects the walk read, with an
  ## optional `checked N objects` line on stderr every `progressEvery` objects.
  ## The command-line validator uses it; the findings are the same walk's.
  let v = runValidation(root, pointerTargets, progressEvery)
  (v.findings, v.notMeasured, v.objectsRead)

proc validateTreeRunWithReceipt*(root: string, pointerTargets = "", progressEvery = 0,
                                 unpackedRecord = ""):
    tuple[findings, notMeasured: seq[ValidationFinding], objects: int,
          receipt: JsonNode] =
  ## `validateTreeRun` plus the VALIDATION RECEIPT the publisher appends accepted
  ## entries from (`publish/publisher`, `--accept-receipt`): for each chain, the
  ## generation the walk validated in full, the SHA-256 of its root's exact bytes,
  ## the `artifactSchemaVersion` the root declares, and the rule set it was validated
  ## under (`ValidationRules`). `receipt` is nil unless the tree conforms with every
  ## check run: a receipt is never issued for a tree that was refused. A root below
  ## the schema floor, or one that declares no version, is a finding here, so the
  ## run that would have issued its receipt does not conform.
  ##
  ## `unpackedRecord` names a file of the caller's that keeps what each packed container was
  ## found to unpack to (`verify/unpacked_record`), so that the next walk unpacks only new ones.
  let unpacked = if unpackedRecord.len == 0: nil else: openUnpackedRecord(unpackedRecord)
  var v = runValidation(root, pointerTargets, progressEvery, unpacked = unpacked)
  unpacked.close(whole = v.findings.len == 0 and v.notMeasured.len == 0)
  var gens = newJArray()
  var chains = toSeq(v.walkedGeneration.keys)
  chains.sort()
  var complete = true
  for chain in chains:
    let gen = v.walkedGeneration[chain]
    let rel = rootPath(chain, gen)
    let p = resolvePath(root, pointerTargets, rel)
    if not fileExists(p):
      complete = false   # walked, so a finding names it already; never guess
      continue
    let bytes = readFile(p)
    let asv = declaredVersionOf(bytes)
    if asv < MinArtifactSchemaVersion:
      v.err(rel, "declares " & (if asv < 0: "no artifactSchemaVersion" else:
            "artifactSchemaVersion " & $asv) & ", and a generation is accepted only " &
            "at the schema floor " & $MinArtifactSchemaVersion & " or above: no " &
            "validation receipt is issued for it")
      continue
    gens.add %*{"chain": chain, "generation": gen, "rootSha256": rootDigest(bytes),
                "artifactSchemaVersion": asv, "validatedUnder": ValidationRules}
  result.findings = v.findings
  result.notMeasured = v.notMeasured
  result.objects = v.objectsRead
  if not complete or validateExitCode(v.findings, v.notMeasured) != ExitConforms: return
  result.receipt = %*{"format": ValidationReceiptFormat, "generations": gens}

proc validateGenerationRun*(root, chain, generation: string, pointerTargets = ""):
    tuple[findings, notMeasured: seq[ValidationFinding]] =
  ## Validate generation `generation` of `chain` in full, as if the chain pointer named
  ## it: its root, maps and every object they reach, under the same rules as the
  ## current generation. Only `chain` is walked, so another chain's findings, and the
  ## tree's own files, do not fail it. The accepted-generations record is not
  ## judged: this is the bootstrap's per-generation check, run before any record
  ## exists (`blocktracer_accept_generations`).
  var o = initTable[string, string]()
  o[chain] = generation
  let v = runValidation(root, pointerTargets, generationOverride = o,
                        recordCheck = false, onlyChain = chain)
  (v.findings, v.notMeasured)
