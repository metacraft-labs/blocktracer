## chain/source_display.nim — whether a resolved artifact's source may be shown.
##
## A resolved contract artifact is checked against the chain's record of its
## class: its bytecode, its artifact hash and its class id. Until a rebuild can tie
## its source text and debug information to
## the code (Source-Resolution.md §4.0, §4.4), this pipeline shows them only for a
## class whose records state the `pinned-package` binding with a pin that is exactly
## one of the package releases `tools/chain/source-display.json` lists, and shows
## every other class at the bytecode level.
##
## WHICH CAPTURES, WHICH RECORDERS AND WHICH RELEASES is DATA:
## `tools/chain/source-display.json`, read at compile time, so a malformed table fails
## the build. The ingest (`chain/ingest.nim`), the validator (`validator.nim`) and the
## client (`client/src/reader.nim` and the SDK's `blocktracer_client/sources.nim`)
## all ask this module, so the producer, the check and the page cannot come to
## disagree.
##
## THE ONE DECISION. `classDecision` is the only place a class's source-level view is
## decided. The ingest computes it once per class, from the class's records, and
## every surface it publishes (the bundle and its `/src` pointer, the positions, the
## call frames, the manifest's `sourceLevel`) reads that one answer.

import std/[json, sequtils, strutils, tables]
import ../contract/sha256
import std/sha1
import ../contract/[shards, identifier_encoding, trace_record]

const sourceDisplayJson = staticRead("../../../tools/chain/source-display.json")

const SourceDisplayFormat* = "blocktracer/source-display@2"

const PinnedPackageBinding* = "pinned-package"
  ## The one `binding` (Source-Resolution.md §4.4) this pipeline shows source for.
  ## `rebuilt` needs a rebuild record (§4.0), which no producer writes yet, so a
  ## class that claims it is shown at the bytecode level until one exists.

type
  AllowedRelease* = object
    ## One package release whose own debug information may be shown.
    name*, version*, integrity*: string

  SourceDisplayTable = object
    chainPrefixes, instructionSets, recorders: seq[string]
    releases: seq[AllowedRelease]
    frameNamesExact, frameNamesNumbered: seq[string]
    registerNames: seq[string]
    fixtureProvider, fixtureCompiler: string

  SourcePin* = object
    ## The lockfile pin a `pinned-package` record carries: the package name, the
    ## exact version and the sha512 integrity of the release.
    name*, version*, integrity*: string

  ClassBinding* = object
    ## What ONE record — an artifact entry, or a source bundle — states about the
    ## binding of its class's debug information. Read by `bindingOf`.
    binding*: string     ## `""` when the record states none
    refusal*: string     ## `""` when absent or `null`
    hasPin*: bool
    pin*: SourcePin
    origin*: string      ## descriptive; never decides anything on its own
    resolved*: bool      ## an artifact entry's `resolved`; a bundle states none
    malformed*: string   ## non-empty when a member has the wrong shape

proc isExactVersion*(v: string): bool =
  ## A full semantic version, <https://semver.org/#backusnaur-form-grammar>:
  ## `MAJOR.MINOR.PATCH`, each a number with no leading zero, then an optional
  ## `-pre.release` and an optional `+build`, each made of dot-separated
  ## `[0-9A-Za-z-]` identifiers. Anything else — a range (`^`, `~`, `>=`, `||`), a
  ## wildcard (`x`, `*`), a tag (`latest`) or an empty string — is not one version.
  var core = v
  var rest = ""
  let cut = v.find({'-', '+'})
  if cut >= 0:
    core = v[0 ..< cut]
    rest = v[cut .. ^1]
  let parts = core.split('.')
  if parts.len != 3: return false
  for p in parts:
    if p.len == 0 or not p.allCharsInSet(Digits): return false
    if p.len > 1 and p[0] == '0': return false
  if rest.len == 0: return true
  var pre = ""
  var build = ""
  if rest[0] == '-':
    let plus = rest.find('+')
    if plus >= 0:
      pre = rest[1 ..< plus]
      build = rest[plus + 1 .. ^1]
      if build.len == 0: return false
    else:
      pre = rest[1 .. ^1]
    if pre.len == 0: return false
  else:
    build = rest[1 .. ^1]
    if build.len == 0: return false
  for section in [pre, build]:
    if section.len == 0: continue
    for ident in section.split('.'):
      if ident.len == 0 or not ident.allCharsInSet(Letters + Digits + {'-'}): return false
  # A numeric pre-release identifier has no leading zero either (semver item 9).
  if pre.len > 0:
    for ident in pre.split('.'):
      if ident.len > 1 and ident.allCharsInSet(Digits) and ident[0] == '0': return false
  true

proc isFullSha512Integrity*(s: string): bool =
  ## A Subresource Integrity value for ONE sha512 digest, the form npm writes into
  ## `package-lock.json`: `sha512-` and the 88-character base64 of 64 bytes, which is
  ## 86 alphabet characters and `==`
  ## (<https://w3c.github.io/webappsec-subresource-integrity/#integrity-metadata-description>).
  const prefix = "sha512-"
  if not s.startsWith(prefix) or s.len != prefix.len + 88: return false
  let b64 = s[prefix.len .. ^1]
  b64.endsWith("==") and
    b64[0 ..< 86].allCharsInSet(Letters + Digits + {'+', '/'})

proc strings(n: JsonNode, what: string): seq[string] =
  if n == nil or n.kind != JArray or n.len == 0:
    raise newException(ValueError,
      "tools/chain/source-display.json: `" & what & "` must be a non-empty list; an " &
      "empty one would make the rule judge nothing")
  for e in n:
    if e.kind != JString or e.getStr.len == 0:
      raise newException(ValueError,
        "tools/chain/source-display.json: every entry of `" & what & "` is a non-empty string")
    result.add e.getStr

proc readTable(): SourceDisplayTable =
  let doc = parseJson(sourceDisplayJson)
  if doc{"format"}.getStr != SourceDisplayFormat:
    raise newException(ValueError,
      "tools/chain/source-display.json states no `" & SourceDisplayFormat & "` format")
  let scope = doc{"scope"}
  if scope == nil or scope.kind != JObject:
    raise newException(ValueError, "tools/chain/source-display.json states no `scope`")
  result.chainPrefixes = strings(scope{"chainPrefixes"}, "scope.chainPrefixes")
  result.instructionSets = strings(scope{"instructionSets"}, "scope.instructionSets")
  result.recorders = strings(scope{"recorders"}, "scope.recorders")
  let frames = doc{"recorderFrameNames"}
  if frames == nil or frames.kind != JObject:
    raise newException(ValueError,
      "tools/chain/source-display.json states no `recorderFrameNames`")
  result.frameNamesExact = strings(frames{"exact"}, "recorderFrameNames.exact")
  result.frameNamesNumbered = strings(frames{"numbered"}, "recorderFrameNames.numbered")
  result.registerNames = strings(doc{"recorderRegisterNames"}, "recorderRegisterNames")
  let fixture = doc{"syntheticFixture"}
  if fixture == nil or fixture.kind != JObject or fixture{"provider"}.getStr.len == 0 or
     fixture{"compiler"}.getStr.len == 0:
    raise newException(ValueError,
      "tools/chain/source-display.json states no `syntheticFixture` provider and compiler")
  result.fixtureProvider = fixture{"provider"}.getStr
  result.fixtureCompiler = fixture{"compiler"}.getStr
  let rels = doc{"releases"}
  if rels == nil or rels.kind != JArray or rels.len == 0:
    raise newException(ValueError,
      "tools/chain/source-display.json must list at least one release")
  for r in rels:
    let rel = AllowedRelease(name: r{"name"}.getStr, version: r{"version"}.getStr,
                             integrity: r{"integrity"}.getStr)
    if rel.name.len == 0 or not isExactVersion(rel.version) or
       not isFullSha512Integrity(rel.integrity):
      raise newException(ValueError,
        "tools/chain/source-display.json: every release names a package, one exact " &
        "version and one full sha512 integrity; '" & $r & "' does not")
    result.releases.add rel

const SourceDisplayTableData = readTable()

const SyntheticFixtureProvider* = SourceDisplayTableData.fixtureProvider
  ## The provider `demo/generator.nim` writes on the bundles of the synthetic demo
  ## chain, whose sources are the fixture programs it compiled itself. The validator
  ## exempts a bundle from the rule only when its generation declares itself synthetic
  ## AND the bundle names exactly this provider, so a generation's own declaration is
  ## never enough to publish another provider's source.

proc allowedReleases*(): seq[AllowedRelease] = SourceDisplayTableData.releases
  ## The releases the table lists, for a test or a report that names them.

proc sourceDisplayRecorderKnown*(recorderId: string): bool =
  ## Whether captures by this recorder carry the records the rule reads.
  recorderId in SourceDisplayTableData.recorders

proc sourceDisplayInScope*(chain, recorderId: string,
                           instructionSets: openArray[string]): bool =
  ## Whether the rule judges a capture (or a published chain): its slug is one of the
  ## table's chain prefixes or starts with one and a `-`, one of the instruction
  ## sets it states is listed, or its recorder is listed.
  ##
  ## ANY ONE IS ENOUGH, which is the fail-closed direction: a capture of one of
  ## these chains made by a recorder the table does not know is still judged, and
  ## `sourceDisplayRecorderKnown` then refuses it.
  for p in SourceDisplayTableData.chainPrefixes:
    if chain == p or chain.startsWith(p & "-"): return true
  for isa in instructionSets:
    if isa in SourceDisplayTableData.instructionSets: return true
  sourceDisplayRecorderKnown(recorderId)

proc isContractName(s: string): bool =
  ## The optional contract name after the version: one identifier,
  ## `[A-Za-z_][A-Za-z0-9_]*`, and nothing else, so the suffix can carry no second
  ## version, no separator and no whitespace.
  s.len > 0 and s[0] in Letters + {'_'} and s.allCharsInSet(Letters + Digits + {'_'})

proc originNames*(origin, name, version: string): bool =
  ## Whether a resolver's provenance string names exactly this package release:
  ## `npm:<name>@<version>` or `npm:<name>@<version> <Contract>`, with one exact
  ## version and at most one identifier after it.
  ##
  ## A CONSISTENCY CHECK, NEVER A GRANT. The same string is written for a pinned and
  ## an unpinned release of the same package, so it is compared with the pin and
  ## never read in its place.
  if not isExactVersion(version) or name.len == 0: return false
  let prefix = "npm:" & name & "@" & version
  if not origin.startsWith(prefix): return false
  let tail = origin[prefix.len .. ^1]
  tail.len == 0 or (tail[0] == ' ' and isContractName(tail[1 .. ^1]))

proc bindingFromMembers*(binding, refusal, origin, resolved, pin,
                         pinName, pinVersion, pinIntegrity: JsonNode): ClassBinding =
  ## What one record states about its class's binding, from its members as the
  ## caller read them (`nil` for an absent one). An absent member states nothing,
  ## which never admits; a member of the wrong shape is recorded in `malformed`.
  ##
  ## THE MEMBERS ARE PASSED IN RATHER THAN READ HERE so that the reader
  ## (`chain/ingest.nim`) spells every subscript itself, where its member census
  ## (`tools/chain/lib/reader-contract.mjs`) can see each one.
  result.resolved = resolved != nil and resolved.kind == JBool and resolved.getBool
  if binding != nil and binding.kind != JNull:
    if binding.kind != JString: result.malformed = "`binding` is not a string"
    else: result.binding = binding.getStr
  if refusal != nil and refusal.kind != JNull:
    if refusal.kind != JString: result.malformed = "`bindingRefusal` is not a string or null"
    else: result.refusal = (if refusal.getStr.len == 0: "(empty)" else: refusal.getStr)
  if origin != nil and origin.kind != JNull:
    if origin.kind != JString: result.malformed = "`origin` is not a string"
    else: result.origin = origin.getStr
  if pin != nil and pin.kind != JNull:
    if pin.kind != JObject:
      result.malformed = "`pin` is not an object or null"
    else:
      for (k, m) in [("name", pinName), ("version", pinVersion), ("integrity", pinIntegrity)]:
        if m == nil or m.kind != JString:
          result.malformed = "`pin." & k & "` is not a string"
      result.hasPin = true
      result.pin = SourcePin(name: pinName.getStr, version: pinVersion.getStr,
                             integrity: pinIntegrity.getStr)

proc bindingOf*(n: JsonNode): ClassBinding =
  ## `bindingFromMembers` over one record object: `binding`, `bindingRefusal`,
  ## `origin`, `resolved` and `pin`. For the validator and the client, which read
  ## published objects; the reader spells its subscripts itself.
  if n == nil or n.kind != JObject:
    result.malformed = "the record is not an object"
    return
  let p = n{"pin"}
  let isObj = p != nil and p.kind == JObject
  bindingFromMembers(n{"binding"}, n{"bindingRefusal"}, n{"origin"}, n{"resolved"}, p,
                     (if isObj: p{"name"} else: nil), (if isObj: p{"version"} else: nil),
                     (if isObj: p{"integrity"} else: nil))

proc sameBinding*(a, b: ClassBinding): bool =
  ## Whether two records of one class state the same binding, pin and origin.
  ## `resolved` is not compared: a bundle states none.
  a.binding == b.binding and a.refusal == b.refusal and a.hasPin == b.hasPin and
    a.pin == b.pin and a.origin == b.origin

proc describe*(b: ClassBinding): string =
  ## The binding as a refusal names it.
  "binding=" & (if b.binding.len == 0: "(none)" else: b.binding) &
    (if b.refusal.len > 0: " refusal=" & b.refusal else: "") &
    (if b.hasPin: " pin=" & b.pin.name & "@" & b.pin.version & " " & b.pin.integrity
     else: " pin=(none)") &
    " origin=" & (if b.origin.len == 0: "(none)" else: "'" & b.origin & "'")

proc sourceLevelWhyNot*(b: ClassBinding): string =
  ## `""` when this record's class may be shown at source level, otherwise the reason
  ## it may not. The ONE predicate; `classDecision` and the validator both call it.
  if b.malformed.len > 0: return b.malformed
  if b.binding != PinnedPackageBinding:
    return "its binding is '" & (if b.binding.len == 0: "(none)" else: b.binding) &
           "', and only '" & PinnedPackageBinding & "' is shown"
  if b.refusal.len > 0: return "it carries the binding refusal '" & b.refusal & "'"
  if not b.hasPin: return "a '" & PinnedPackageBinding & "' record with no pin"
  if not isFullSha512Integrity(b.pin.integrity):
    return "its pin's integrity is not one full sha512"
  var listed = false
  for r in SourceDisplayTableData.releases:
    if r.name == b.pin.name and r.version == b.pin.version and
       r.integrity == b.pin.integrity:
      listed = true
  if not listed:
    return "its pin " & b.pin.name & "@" & b.pin.version & " " & b.pin.integrity &
           " is not a release tools/chain/source-display.json lists"
  if not originNames(b.origin, b.pin.name, b.pin.version):
    return "its origin '" & b.origin & "' does not name the pinned release " &
           b.pin.name & "@" & b.pin.version
  ""

proc sourceLevelAdmits*(b: ClassBinding): bool = sourceLevelWhyNot(b).len == 0

proc classDecision*(inScope: bool, artifactEntries: openArray[ClassBinding],
                    bundle: ClassBinding, hasBundle: bool): bool =
  ## THE decision for one class: may its source and debug information be shown?
  ##
  ## Outside the rule's scope, yes, as before this rule existed. Inside it, only when
  ## the class has at least one artifact entry, every entry is resolved and admits,
  ## and the bundle, when there is one, admits too. Disagreement between the records is not decided
  ## here: the ingest refuses a capture whose records disagree before it asks.
  if not inScope: return true
  if artifactEntries.len == 0: return false
  for a in artifactEntries:
    if not a.resolved or not sourceLevelAdmits(a): return false
  if hasBundle and not sourceLevelAdmits(bundle): return false
  true

# ── A TRANSACTION WHOSE EXECUTED CLASSES ARE NOT PINNED BINDS NOTHING ──────────────
#
# Source-Resolution.md §4.4, "The executed class". `classDecision` above decides a
# CLASS. This decides a TRANSACTION: whether the class ids its records name are the
# classes it ran at its own block. When they are not, the transaction binds no class
# at source level, whatever each class's own decision is, because the class its
# records name may not be the one it ran. The gate is per transaction and per class:
# the class keeps its decision (and its `/src` pointer) for every other transaction.

const
  ExecutedClassUnpinned* = "executed-class-unpinned"
    ## The reason a transaction binds no class at source level: its executed classes
    ## are not recorded pinned to its block.
  PinnedExecutedClassSources* = ["capture", "node-at-block"]
    ## The executed-class sources §4.4 accepts on an entry the sidecar supplies, as
    ## `tools/chain/lib/executed-class.mjs` names them.

type
  RecordedClass* = tuple[address, classId: string]
    ## One entry of a row's own `artifacts` record: the contract and the class it ran.
  PostHocClass* = tuple[address, classId, source: string]
    ## One entry of the artifact-resolution sidecar for a transaction, with the
    ## `executedClassFrom` it states ("" when it states none).

proc executedClassDoubt*(inScope, flagged: bool, referenceBlock, blockNumber: JsonNode,
                         hasOwnRecord: bool, own: openArray[RecordedClass],
                         postHoc: openArray[PostHocClass],
                         postHocPositions = false): string =
  ## Why a transaction may bind no class at source level, or "" when it may.
  ##
  ## Inside the rule's scope a transaction binds only on a record that pins each class
  ## it ran to its own block, and anything missing is a doubt:
  ##
  ## * `flagged`: its producer flagged it `executedClassUnpinned`;
  ## * it carries its own `artifacts` record (`hasOwnRecord`), and that record is empty,
  ##   names an entry without a class, or does not state `contractReferenceBlock` equal
  ##   to its `blockNumber` (an absent one included);
  ## * it carries its own pinned record, and a sidecar entry names a class that record
  ##   does not name for the entry's address: the two disagree about what ran, whatever
  ##   the entry says its class came from. An entry that repeats the record needs no
  ##   source of its own, because the record is the source;
  ## * it carries no record of its own, and the sidecar supplies none either: there is
  ##   no class it may bind;
  ## * it carries no record of its own, and a sidecar entry does not say its class came
  ##   from the capture or from a node query pinned to the transaction's block
  ##   (`executedClassFrom`; a missing one is a doubt), or names no class;
  ## * the sidecar offers positions (`postHocPositions`) and no entry at all: positions
  ##   place steps in classes, and nothing states which classes those were, even where
  ##   the transaction's own record is pinned.
  ##
  ## A sidecar is never taken at its word that a transaction binds: the verdict is
  ## derived here from what the reader read. Outside the scope nothing is decided.
  if not inScope: return ""
  if flagged: return ExecutedClassUnpinned
  if postHocPositions and postHoc.len == 0: return ExecutedClassUnpinned
  if hasOwnRecord:
    if own.len == 0: return ExecutedClassUnpinned
    for r in own:
      if r.classId.len == 0: return ExecutedClassUnpinned
    if referenceBlock == nil or referenceBlock.kind != JInt or
       blockNumber == nil or blockNumber.kind != JInt or
       referenceBlock.getInt != blockNumber.getInt:
      return ExecutedClassUnpinned
    for e in postHoc:
      var agrees = false
      for r in own:
        if r.address.len > 0 and r.address.toLowerAscii == e.address.toLowerAscii and
           r.classId.toLowerAscii == e.classId.toLowerAscii:
          agrees = true
      if not agrees: return ExecutedClassUnpinned
    return ""
  if postHoc.len == 0: return ExecutedClassUnpinned
  for e in postHoc:
    if e.classId.len == 0 or e.source notin PinnedExecutedClassSources:
      return ExecutedClassUnpinned
  ""

# ── A RESOLUTION MEASURED AFTERWARDS: IT MAY FILL A MISSING BINDING, NEVER REPLACE ONE ──
#
# Source-Resolution.md §4.4. A capture taken by a runtime that states no binding can
# have its binding and pin supplied by the capture's `artifact-resolution.json`
# sidecar, written later by `tools/chain/resolve-frozen-artifacts.mjs --write`. The
# sidecar is read only when the runtime revision that wrote it is one
# `tools/chain/sidecar-runtimes.json` lists, and each entry supplies a binding only
# under the conditions `sidecarSupplement` states.

const sidecarRuntimesJson = staticRead("../../../tools/chain/sidecar-runtimes.json")

const SidecarRuntimesFormat* = "blocktracer/sidecar-runtimes@3"

type
  SidecarRuntime* = object
    ## One entry of `tools/chain/sidecar-runtimes.json`, a security-reviewed trust table
    ## (Source-Resolution.md §4.4, "The runtime allow-list").
    flakeInput*: string  ## the flake input whose runtime wrote the sidecar
    rev*: string         ## the runtime revision, one full lowercase commit
    pinned*: bool        ## from `pinned` (else `allowListed`)

proc isIsoDate*(s: string): bool =
  ## Whether `s` is an ISO calendar date, `YYYY-MM-DD`, naming a day that exists
  ## (`2026-02-30` is not one). `tools/chain/lib/sidecar-runtimes.mjs`'s `isIsoDate`
  ## applies the same rule.
  if s.len != 10 or s[4] != '-' or s[7] != '-': return false
  for i in [0, 1, 2, 3, 5, 6, 8, 9]:
    if s[i] notin Digits: return false
  let y = parseInt(s[0 .. 3])
  let m = parseInt(s[5 .. 6])
  let d = parseInt(s[8 .. 9])
  if m < 1 or m > 12 or d < 1: return false
  let leap = (y mod 4 == 0 and y mod 100 != 0) or y mod 400 == 0
  const days = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  d <= (if m == 2 and leap: 29 else: days[m - 1])

proc parseSidecarRuntimes*(text: string): seq[SidecarRuntime] =
  ## Read the trust table, refusing it with the reason when an entry breaks its shape:
  ## every entry of `pinned` and `allowListed` names a `flakeInput` and one full
  ## lowercase `rev`, and carries a `review` with a non-empty `by` and a `record`
  ## list of one or more records, each an object with a non-empty `id` and its own
  ## ISO date (`isIsoDate`), so every review record is dated by itself;
  ## every `allowListed` entry states a `reason`; no revision is in both lists; and the
  ## table lists at least one revision. Whether `pinned` matches `flake.lock` is checked
  ## by `tools/chain/frozen-bundles-selftest.mjs`, which can read the lock.
  const file = "tools/chain/sidecar-runtimes.json"
  let doc = parseJson(text)
  if doc.kind != JObject or doc{"format"}.getStr != SidecarRuntimesFormat:
    raise newException(ValueError,
      file & " states no `" & SidecarRuntimesFormat & "` format")
  for (member, isPinned) in [("pinned", true), ("allowListed", false)]:
    let list = doc{member}
    if list == nil or list.kind != JArray:
      raise newException(ValueError, file & ": `" & member & "` must be a list")
    for e in list:
      if e.kind != JObject:
        raise newException(ValueError,
          file & ": every `" & member & "` entry is an object; '" & $e & "' is not")
      let input = e{"flakeInput"}.getStr
      if input.strip.len == 0:
        raise newException(ValueError,
          file & ": every `" & member & "` entry names its `flakeInput`; '" & $e &
          "' does not")
      let rev = e{"rev"}.getStr
      if rev.len != 40 or not rev.allCharsInSet(HexDigits - {'A' .. 'F'}):
        raise newException(ValueError,
          file & ": every `" & member & "` entry names one full lowercase `rev`; '" &
          $e & "' does not")
      if not isPinned and e{"reason"}.getStr.strip.len == 0:
        raise newException(ValueError,
          file & ": every `allowListed` entry states its `reason`; '" & $e & "' does not")
      let review = e{"review"}
      if review == nil or review.kind != JObject or review{"by"}.getStr.strip.len == 0:
        raise newException(ValueError,
          file & ": every `" & member & "` entry carries a `review` stating `by`; '" &
          $e & "' does not")
      # `record`: the review records the entry was bound under, one or more, each with
      # its own id and the ISO date of that record.
      let records = review{"record"}
      var recordsOk = records != nil and records.kind == JArray and records.len > 0
      if recordsOk:
        for r in records:
          if r.kind != JObject or r{"id"}.getStr.strip.len == 0 or
             r{"date"} == nil or r{"date"}.kind != JString or
             not isIsoDate(r{"date"}.getStr):
            recordsOk = false
      if not recordsOk:
        raise newException(ValueError,
          file & ": every `" & member & "` entry carries a `review` whose `record` " &
          "lists one or more `{id, date}` records, each with a non-empty id and an " &
          "ISO date; '" & $e & "' does not")
      # A record may also carry `bound`: the commit its review section binds, exactly
      # 40 lowercase hex. No other member is accepted.
      for r in records:
        for k, v in r:
          if k notin ["id", "date", "bound"]:
            raise newException(ValueError,
              file & ": a review record carries only `id`, `date` and an optional " &
              "`bound`; '" & $r & "' carries `" & k & "`")
        let bound = r{"bound"}
        if bound != nil and (bound.kind != JString or bound.getStr.len != 40 or
                             not bound.getStr.allCharsInSet({'0'..'9', 'a'..'f'})):
          raise newException(ValueError,
            file & ": a review record's `bound` is the commit its review section " &
            "binds, 40 lowercase hex; '" & $r & "' is not")
      for prior in result:
        if prior.rev == rev and prior.pinned != isPinned:
          raise newException(ValueError,
            file & ": revision " & rev & " is both pinned and allow-listed")
      result.add SidecarRuntime(flakeInput: input, rev: rev, pinned: isPinned)
  if result.len == 0:
    raise newException(ValueError, file & " lists no runtime revision")

const SidecarRuntimes* = parseSidecarRuntimes(sidecarRuntimesJson)
  ## The trust table as this build reads it.

proc sidecarRuntimeAccepted*(runtimeCommit: string, flakeInput = "",
                             table: openArray[SidecarRuntime] = SidecarRuntimes): bool =
  ## Whether a sidecar whose `measuredBy.runtimeCommit` is `runtimeCommit` may be
  ## read: a revision the trust table lists, pinned or allow-listed, compared byte for
  ## byte. A sidecar that also names its flake input (`measuredBy.flakeInput`) is
  ## accepted only under that input. A sidecar that names no revision is never
  ## accepted.
  if runtimeCommit.len == 0: return false
  for e in table:
    if e.rev == runtimeCommit and (flakeInput.len == 0 or e.flakeInput == flakeInput):
      return true
  false

proc statesNoBinding*(b: ClassBinding): bool =
  ## Whether a record states nothing about its class's binding: no `binding`, no
  ## `bindingRefusal` and no `pin`. A refusal or a pin on its own is a statement.
  b.malformed.len == 0 and b.binding.len == 0 and b.refusal.len == 0 and not b.hasPin

proc sameBindingWords*(a, b: ClassBinding): bool =
  ## The binding a record states, without its descriptive `origin`.
  a.binding == b.binding and a.refusal == b.refusal and a.hasPin == b.hasPin and
    a.pin == b.pin

type
  SupplementOutcome* = enum
    soNone      ## nothing to supplement: the sidecar states no binding, or agrees
    soFilled    ## the capture stated none and the sidecar's binding is taken
    soWithheld  ## the capture stated none and the sidecar's binding is not taken
    soIgnored   ## the capture states a binding and the sidecar disagrees with it

  Supplement* = object
    outcome*: SupplementOutcome
    binding*: ClassBinding
      ## For `soFilled`, the record the class is then judged by: the sidecar's
      ## `binding`, `bindingRefusal` and `pin`, with the capture entry's own
      ## `origin` and `resolved`. Otherwise the capture's record, unchanged.
    why*: string  ## for `soWithheld` and `soIgnored`, the reason, for the report

proc sidecarSupplement*(captured: ClassBinding, capturedClass: string,
                        capturedArtifactHashes, capturedDebugDigests: openArray[string],
                        side: ClassBinding, sideClass, sideArtifactHash,
                        sideDebugDigest: string, sideAdmitted: bool): Supplement =
  ## What one sidecar entry supplies for one capture artifact entry of the same
  ## address (Source-Resolution.md §4.4).
  ##
  ## `capturedArtifactHashes` and `capturedDebugDigests` are the values the capture
  ## states for the class, on its artifact entry and on its source bundle, with
  ## absent ones left out. `sideAdmitted` is the sidecar entry's `admitted`, which
  ## the runtime that resolved the class recorded; an entry that carries none is
  ## passed as `false`.
  ##
  ## * The capture states a binding: it is kept. A sidecar entry that states a
  ##   different one is `soIgnored`, and the caller reports it.
  ## * The capture states none: the sidecar's binding is taken (`soFilled`) only
  ##   when its class id equals the capture's, its artifact hash and debug digest
  ##   equal every value the capture states (and the capture states at least one
  ##   of each), its runtime recorded the class as admitted, and the class is then
  ##   admitted by the current `tools/chain/source-display.json`. Anything else is
  ##   `soWithheld`, and the class keeps the bytecode-level view.
  result = Supplement(outcome: soNone, binding: captured)
  if not statesNoBinding(captured):
    if not statesNoBinding(side) and not sameBindingWords(captured, side):
      result.outcome = soIgnored
      result.why = "the capture states " & describe(captured) & " and the sidecar " &
                   describe(side) & "; the capture's binding is kept"
    return
  if statesNoBinding(side): return
  result.outcome = soWithheld
  if side.malformed.len > 0:
    result.why = "the sidecar entry is malformed: " & side.malformed
    return
  if sideClass != capturedClass:
    result.why = "the sidecar entry is for class " & sideClass & ", not " & capturedClass
    return
  for (what, stated, sideValue) in [("artifact hash", @capturedArtifactHashes, sideArtifactHash),
                                    ("debug digest", @capturedDebugDigests, sideDebugDigest)]:
    if stated.len == 0:
      result.why = "the capture states no " & what & " to compare the sidecar entry with"
      return
    for v in stated:
      if v != sideValue:
        result.why = "the sidecar entry's " & what & " '" & sideValue &
                     "' differs from the capture's '" & v & "'"
        return
  if not sideAdmitted:
    result.why = "the runtime that wrote the sidecar did not record the class as admitted"
    return
  var filled = side
  filled.origin = captured.origin
  filled.resolved = captured.resolved
  let whyNot = sourceLevelWhyNot(filled)
  if whyNot.len > 0:
    result.why = "the current source-display list does not admit it: " & whyNot
    return
  result.outcome = soFilled
  result.binding = filled

proc unboundCopy*(b: ClassBinding): ClassBinding =
  ## `b` with its binding statement removed (no `binding`, refusal or pin), keeping
  ## what it says about the resolution: its `origin` and `resolved`.
  result = b
  result.binding = ""
  result.refusal = ""
  result.hasPin = false
  result.pin = SourcePin()

proc inheritWhyNot*(decided: ClassBinding, decidedArtifactHash, decidedDebugDigest: string,
                    side: ClassBinding, sideArtifactHash, sideDebugDigest: string,
                    sideAdmitted: bool): string =
  ## Why a sidecar entry of a transaction known only through the sidecar cannot take
  ## the decision the capture made for its class from its own entries
  ## (Source-Resolution.md §4.4, "One decision per class per capture"), or `""` when
  ## it can. The entry is matched to the decision by its class id; its artifact hash
  ## and debug digest must equal the decision's bundle, the runtime must have
  ## recorded the class as admitted, and the binding it states must be the decided one.
  if side.malformed.len > 0: return "the sidecar entry is malformed: " & side.malformed
  for (what, decidedValue, sideValue) in [("artifact hash", decidedArtifactHash, sideArtifactHash),
                                          ("debug digest", decidedDebugDigest, sideDebugDigest)]:
    if decidedValue.len == 0:
      return "the capture's decision states no " & what & " to compare the sidecar entry with"
    if sideValue != decidedValue:
      return "the sidecar entry's " & what & " '" & sideValue &
             "' differs from the decided bundle's '" & decidedValue & "'"
  if not sideAdmitted:
    return "the runtime that wrote the sidecar did not record the class as admitted"
  if not sameBindingWords(decided, side):
    return "the sidecar entry states " & describe(side) & " and the capture decided " &
           describe(decided)
  ""

proc utf16Length*(s: string): int =
  ## The length of `s` in UTF-16 code units, which is what a position stream's
  ## `column` counts: the recorder computes it as a JavaScript string length over the
  ## line's prefix (`ct-host/src/source_map.ts` `lineColumnOf`), and JavaScript
  ## strings are UTF-16 (<https://tc39.es/ecma262/#sec-ecmascript-language-types-string-type>).
  ## Invalid UTF-8 counts one unit per byte, the most it could decode to.
  var i = 0
  while i < s.len:
    let c = s[i].uint8
    let width =
      if c < 0x80: 1
      elif c shr 5 == 0b110: 2
      elif c shr 4 == 0b1110: 3
      elif c shr 3 == 0b11110: 4
      else: 1
    result += (if width == 4: 2 else: 1)
    i += width

type FilteredPositions* = object
  ## `keepPublishedPositions`'s answer: the three columns, the rebuilt `paths`
  ## table, and how many steps kept and lost a position.
  pathId*, line*, column*, paths*: JsonNode
  kept*, dropped*: int

type PositionsBuilder = object
  ## The rebuilt columns and `paths` table, as one step after another is kept or
  ## dropped. Shared by `keepPublishedPositions` and `keepClassPositions`.
  res: FilteredPositions
  newIndex: Table[string, int]

proc init(T: type PositionsBuilder): PositionsBuilder =
  result.res = FilteredPositions(pathId: newJArray(), line: newJArray(),
                                 column: newJArray(), paths: newJArray())
  result.newIndex = initTable[string, int]()

proc add(b: var PositionsBuilder, id, ln, col: JsonNode, keptPath: string) =
  ## One step: kept at `keptPath` when it is non-empty, otherwise unpositioned.
  if keptPath.len > 0:
    if keptPath notin b.newIndex:
      b.newIndex[keptPath] = b.res.paths.len
      b.res.paths.add %keptPath
    b.res.pathId.add %b.newIndex[keptPath]
    b.res.line.add ln
    b.res.column.add col
    inc b.res.kept
  else:
    if id.kind != JNull: inc b.res.dropped
    b.res.pathId.add newJNull()
    b.res.line.add newJNull()
    b.res.column.add newJNull()

proc finish(b: PositionsBuilder): FilteredPositions = b.res

proc stepPathIn(id, ln, col: JsonNode, pathList: seq[JsonNode],
                files: Table[string, string],
                lineLengths: var Table[string, seq[int]]): string =
  ## The path one step is positioned in, when that position lies inside a file of
  ## `files`; `""` otherwise (the rule `keepPublishedPositions` states).
  if not (id.kind == JInt and id.getInt >= 0 and id.getInt < pathList.len and
          pathList[id.getInt].kind == JString):
    return ""
  let path = pathList[id.getInt].getStr
  if path notin files: return ""
  if path notin lineLengths:
    var lens: seq[int]
    for l in files[path].split('\n'): lens.add utf16Length(l)
    lineLengths[path] = lens
  let lens = lineLengths[path]
  # A `null` column is the stream's "no column measured", which a position may
  # have; a column that IS stated must lie on the line.
  let ok = ln.kind == JInt and ln.getInt >= 1 and ln.getInt <= lens.len and
           (col.kind == JNull or
            (col.kind == JInt and col.getInt >= 1 and
             col.getInt <= lens[ln.getInt - 1] + 1))
  if ok: path else: ""

proc keepPublishedPositions*(pathIdCol, lineCol, columnCol, paths: JsonNode,
                            files: Table[string, string]): FilteredPositions =
  ## The position stream with every step that does not point into a PUBLISHED file
  ## made unpositioned (`null` in all three columns, the stream's own word for it).
  ##
  ## A step keeps its position only when its `pathId` names a path of `paths` that is
  ## a file of a published bundle, its `line` is a line of that file, and its
  ## `column`, when stated (`null` is "not measured"), lies on that line (one past its last character included, the empty
  ## span at its end). Anything else is REFUSED, never moved to the nearest line
  ## (Source-Resolution.md §4): a position outside its file is not a position.
  ##
  ## THE `paths` TABLE IS REBUILT from the paths a kept step names, in their first
  ## order, and the kept ids are renumbered into it, so a path whose text is not
  ## published is not published either.
  ##
  ## The columns have been checked to be arrays of one length by the caller.
  var lineLengths = initTable[string, seq[int]]()
  let ids = pathIdCol.getElems
  let lines = lineCol.getElems
  let cols = columnCol.getElems
  let pathList = (if paths != nil and paths.kind == JArray: paths.getElems
                  else: @[])
  var acc = PositionsBuilder.init
  for i in 0 ..< ids.len:
    acc.add(ids[i], lines[i], cols[i],
            stepPathIn(ids[i], lines[i], cols[i], pathList, files, lineLengths))
  acc.finish

proc publishedBundleBinding*(bundle: JsonNode): ClassBinding =
  ## A PUBLISHED bundle's binding, as `chain/ingest.nim` writes it: `debug.binding`,
  ## `debug.pin`, and the bundle's `provider` as the origin. The validator judges a
  ## published bundle with it, and the client gates what it displays with it.
  let d = (if bundle == nil: nil else: bundle{"debug"})
  bindingOf(%*{"binding": (if d == nil or d{"binding"} == nil: newJNull() else: d{"binding"}),
               "pin": (if d == nil or d{"pin"} == nil: newJNull() else: d{"pin"}),
               "origin": (if bundle == nil or bundle{"provider"} == nil: newJNull()
                          else: bundle{"provider"})})

# ── THE DECISION AS PUBLISHED: THE POINTER AND THE BUNDLE IT NAMES ──────────────
#
# Static-Site-Architecture.md §2.1a and Source-Resolution.md §4.4: whether a class's
# source may be shown is interpretation, and lives where interpretation lives. The
# ingest publishes `/src/<chain>/<class>/current.json` for every class it judges:
# for a class it admits, a pointer naming the bundle whose `binding` and `pin` the
# decision was made from; for a class it shows at the bytecode level, a withdrawal
# (`withdrawalPointer`), because a published object is never deleted and an older
# pointer would otherwise keep admitting the class. Every reader of a published tree
# — the ingest itself, the validator, the client and the SDK — decides from those two
# objects alone, through `admissionOf`. A transaction object carries no display
# decision.

const SourceDecisionRule* = "class-decision@1"
  ## The value a generation's `summary.json` states as `sourceDecision` when its
  ## pointers were written under this rule (Static-Site-Architecture.md §2.1a).

const BytecodeFrameName* = "<internal call>"
  ## The label a call frame carries when its class may not be shown at source level:
  ## the frame, its depth and its step range are the recording's own facts, and its
  ## name, path and line came from debug information whose binding to the class is
  ## not established. It is one of the table's `recorderFrameNames`.

proc isRecorderFrameName*(name: string): bool =
  ## Whether a call frame's name is one the judged recorders write themselves
  ## (`recorderFrameNames` in `tools/chain/source-display.json`) rather than one taken
  ## from a contract's debug information.
  if name in SourceDisplayTableData.frameNamesExact: return true
  for p in SourceDisplayTableData.frameNamesNumbered:
    if name.len > p.len and name.startsWith(p) and
       name[p.len .. ^1].allCharsInSet(Digits):
      return true
  false

proc isRecorderRegisterName*(recorderId, name: string): bool =
  ## THE ONE DEFINITION of a recorder register (SEC-962): whether a variable or
  ## call argument named `name` is one the judged recorder `recorderId` writes
  ## itself (`recorderRegisterNames` in `tools/chain/source-display.json`). Any
  ## other variable present for a class the decision withholds is that class's
  ## debug data, whatever its value. A recorder the table does not judge writes
  ## none, so every variable of its recordings is judged.
  sourceDisplayRecorderKnown(recorderId) and
    name in SourceDisplayTableData.registerNames

proc frameFromDebug*(name, path, line, args: JsonNode): bool =
  ## Whether a call frame carries anything taken from debug information: a path, a
  ## line, function arguments, or a name that is not one of the recorder's own. A
  ## frame with none of these is the recording's own structure and is left alone.
  ## The members are passed in for `bindingFromMembers`' reason.
  if path != nil and path.kind != JNull: return true
  if line != nil and line.kind != JNull: return true
  if args != nil and args.kind == JArray and args.len > 0: return true
  if name != nil and name.kind == JString and not isRecorderFrameName(name.getStr):
    return true
  false

type FrameSpan* = object
  ## One call frame's step range and contract, as `stepClasses` reads it.
  ## `endStep < 0` is a frame open to the end of the recording.
  step*, endStep*, depth*: int
  address*: string

proc stepClasses*(spans: openArray[FrameSpan], steps: int,
                  classOfAddress: Table[string, string]): seq[string] =
  ## The class each step of a recording ran in, from its call frames: the class of
  ## the deepest frame that names a contract address and spans the step. `""` where
  ## no frame says, or the address resolves to no class.
  result = newSeq[string](steps)
  var depthAt = newSeq[int](steps)
  for i in 0 ..< steps: depthAt[i] = -1
  for f in spans:
    if f.address.len == 0: continue
    let cls = classOfAddress.getOrDefault(f.address.toLowerAscii)
    let lo = max(f.step, 0)
    let hi = (if f.endStep < 0: steps else: min(f.endStep, steps))
    for i in lo ..< hi:
      if f.depth >= depthAt[i]:
        depthAt[i] = f.depth
        result[i] = cls

proc isSyntheticFixtureBundle*(bundle: JsonNode): bool =
  ## Whether a published bundle is exactly the shape `demo/generator.nim` writes for
  ## its own compiled fixture programs (`syntheticFixture` in the table): its provider,
  ## a compiler block naming its compiler, and an empty `debug` object, so it states
  ## no binding and carries no
  ## debug information from anyone else. The one exemption from the rule, and only
  ## for a generation that declares itself synthetic (the caller's half).
  if bundle == nil or bundle.kind != JObject: return false
  let d = bundle{"debug"}
  let c = bundle{"compiler"}
  bundle{"provider"}.getStr == SyntheticFixtureProvider and
    d != nil and d.kind == JObject and d.len == 0 and
    c != nil and c.kind == JObject and
    c{"name"}.getStr == SourceDisplayTableData.fixtureCompiler

type
  PublishedRead* = proc (rel: string): tuple[found: bool, node: JsonNode,
                                              error: string, data: string] {.closure.}
    ## Reads one published object by its tree-relative path. `found` false means
    ## the tree does not hold it; `error` names an object that is there and
    ## cannot be read; `data` is the stored bytes, which a bundle is checked
    ## against its id with (`bundleBytesWhyNot`).

  PointerKind* = enum
    pkAbsent     ## no pointer is published for the class
    pkWithheld   ## a withdrawal: the class is shown at the bytecode level
    pkNames      ## names one bundle, by its id and by its path
    pkRefused    ## a pointer no reader may act on; `why` says what is wrong

  SourcePointer* = object
    ## One `/src/<chain>/<codeHash>/current.json`, as `readSourcePointer` reads it.
    kind*: PointerKind
    sourceBundleId*: string  ## for `pkNames`
    bundle*: string          ## for `pkNames`: the bundle object's tree-relative path
    why*: string             ## for `pkRefused`

  Admission* = object
    ## Whether one class may be shown at source level, as `admissionOf` decides it.
    admitted*: bool
    sourceBundleId*: string  ## the admitted bundle's id, when `admitted`
    bundle*: string          ## the admitted bundle's path, when `admitted`
    why*: string             ## when not admitted, the reason
    error*: string
      ## Non-empty when the class's objects cannot be acted on at all: a pointer or
      ## bundle that is present and unreadable, or a pointer `readSourcePointer`
      ## refuses. The ingest and the validator refuse the tree on it; a reader shows
      ## the class at the bytecode level.

const WithheldMember* = "withheld"
  ## The member a withdrawal states, always `true` (`withdrawalPointer`).

proc sourcePointerPath*(chain, codeHash: string): string =
  ## `src/<chain>/<codeHash>/current.json`, tree-relative.
  "src/" & chain & "/" & codeHash & "/current.json"

proc sourceBundleObjectPath*(chain, codeHash, sourceBundleId: string): string =
  ## The tree-relative path of the bundle `sourceBundleId` names: the id with only its
  ## algorithm tag stripped (Source-Resolution.md §5; `blocktracer_client/paths.nim`
  ## `shortBundleHash`).
  "src/" & chain & "/" & codeHash & "/" &
    sourceBundleId[sourceBundleId.find(':') + 1 .. ^1] & ".json"

proc withdrawalPointer*(chain, codeHash: string): JsonNode =
  ## The pointer the ingest publishes for a class it shows at the bytecode level. It
  ## names no bundle, so no reader can reach one through it, and it replaces any
  ## pointer an earlier run published for the class.
  %*{"chain": chain, "codeHash": codeHash, WithheldMember: true}

proc isBundleId(id: string): bool =
  ## `<algorithm>:<lowercase hex>`, the shape every producer writes (`sha1:…`,
  ## `blake3:…`). Anything else could not name a file under the class's directory.
  let i = id.find(':')
  i > 0 and i < id.len - 1 and
    id[0 ..< i].allCharsInSet({'a' .. 'z', '0' .. '9'}) and
    id[i + 1 .. ^1].allCharsInSet({'0' .. '9', 'a' .. 'f'})

proc readSourcePointer*(pointer: JsonNode, chain, codeHash: string): SourcePointer =
  ## THE ONE READING of a class's published pointer (`nil` when it is absent).
  ##
  ## * A withdrawal states `withheld: true` and names no bundle: `pkWithheld`.
  ## * A pointer that names a bundle names it twice, by `sourceBundleId` (which enters
  ##   the trace's address, Trace-Artifacts.md §2.1a) and by `bundle` (the object a
  ##   reader opens), and the two must be one bundle: the path must be exactly the
  ##   one the id gives (`sourceBundleObjectPath`). Then `pkNames`.
  ## * Anything else is `pkRefused`, with the reason: a pointer that states only one
  ##   of the two, two that name different bundles, a withdrawal that also names a
  ##   bundle, or a pointer that states another chain or class than its own path.
  if pointer == nil: return SourcePointer(kind: pkAbsent)
  template refuse(reason: string): untyped =
    return SourcePointer(kind: pkRefused, why: reason)
  if pointer.kind != JObject: refuse("the source pointer is not an object")
  for (member, want) in [("chain", chain), ("codeHash", codeHash)]:
    let n = pointer{member}
    if n != nil and (n.kind != JString or n.getStr != want):
      refuse("the source pointer's `" & member & "` is not '" & want & "'")
  let idNode = pointer{"sourceBundleId"}
  let pathNode = pointer{"bundle"}
  let statesId = idNode != nil and idNode.kind != JNull
  let statesPath = pathNode != nil and pathNode.kind != JNull
  let w = pointer{WithheldMember}
  if w != nil:
    if w.kind != JBool or not w.getBool:
      refuse("the source pointer's `" & WithheldMember & "` is not `true`")
    if statesId or statesPath:
      refuse("the source pointer is `" & WithheldMember & "` and also names a bundle")
    return SourcePointer(kind: pkWithheld)
  if not statesId or idNode.kind != JString or idNode.getStr.len == 0:
    refuse("the source pointer names no `sourceBundleId`")
  if not statesPath or pathNode.kind != JString or pathNode.getStr.len == 0:
    refuse("the source pointer names no `bundle` path")
  let id = idNode.getStr
  if not isBundleId(id):
    refuse("the source pointer's `sourceBundleId` '" & id & "' is not " &
           "`<algorithm>:<lowercase hex>`")
  let expected = sourceBundleObjectPath(chain, codeHash, id)
  if pathNode.getStr != expected:
    refuse("the source pointer names two different bundles: `sourceBundleId` " & id &
           " is " & expected & ", and `bundle` is " & pathNode.getStr)
  SourcePointer(kind: pkNames, sourceBundleId: id, bundle: expected)

proc bundleBytesWhyNot*(sourceBundleId, data, at: string): string =
  ## THE BUNDLE IS THE BYTES ITS ID NAMES (SEC-962): `""` when `data`, the bytes
  ## stored at `at`, hash to `sourceBundleId` (`<algorithm>:<lowercase hex>`, with
  ## `sha1` and `sha256` known), otherwise why not. A pointer names a bundle by its
  ## id and its path; reading the path and trusting the id would let a bundle be
  ## replaced at the path while every pointer and manifest still names the old id.
  let c = sourceBundleId.find(':')
  if c <= 0: return "the sourceBundleId '" & sourceBundleId & "' names no algorithm"
  let alg = sourceBundleId[0 ..< c]
  let want = sourceBundleId[c + 1 .. ^1]
  let got =
    case alg
    of "sha1": toLowerAscii($secureHash(data))
    of "sha256": sha256Hex(data)
    else: ""
  if got.len == 0:
    return "the sourceBundleId '" & sourceBundleId & "' names an algorithm this " &
      "reader cannot check ('" & alg & "')"
  if got != want:
    return "the bytes at " & at & " hash to " & alg & ":" & got & ", not to its " &
      "sourceBundleId " & sourceBundleId
  ""

proc bundleWhyNot(bundle: JsonNode, codeHash: string, syntheticGeneration: bool): string =
  ## Where the rule judges the chain, why the bundle a valid pointer names may not be
  ## shown, or `""`. Only `admissionOf` asks.
  if bundle == nil or bundle.kind != JObject:
    return "the source pointer names no published bundle"
  if bundle{"codeHash"}.getStr != codeHash:
    return "the bundle the source pointer names is for another class"
  if syntheticGeneration and isSyntheticFixtureBundle(bundle): return ""
  sourceLevelWhyNot(publishedBundleBinding(bundle))

# ── A TRANSACTION'S `sourceWithheld`, AS A GENERATION STATES IT ──────────────────
#
# Source-Resolution §4.4. Whether a transaction binds its classes is display state,
# so it is published per generation in the transaction's txstate, never in the
# immutable facts. Every reader takes it through these two functions.

const SourceWithheldUnstated* = "unstated"
  ## The reason a reader uses where the rule judges the chain and the txstate does
  ## not state `sourceWithheld` as a reason or null: a missing statement is a doubt.

proc sourceWithheldMember*(state: JsonNode): string =
  ## A txstate's `sourceWithheld`, for a chain the rule judges: "" for null (the
  ## transaction may bind its classes), the reason for a non-empty string, and
  ## `SourceWithheldUnstated` for an absent state or member, or any other value.
  let w = (if state != nil and state.kind == JObject: state{"sourceWithheld"} else: nil)
  if w != nil and w.kind == JNull: ""
  elif w != nil and w.kind == JString and w.getStr.len > 0: w.getStr
  else: SourceWithheldUnstated

proc servedSourceWithheld*(read: PublishedRead, chain, txHash: string, height: int,
                           enc: ChainIdentifierEncoding): string =
  ## `sourceWithheldMember` of the transaction's txstate in the generation the chain's
  ## `d/<chain>/current.json` serves: from its epoch shard where the generation root
  ## lists txstate shards (found by `height`, `nearestEpochs`), otherwise from the per-transaction
  ## object. Anything that cannot be read is `SourceWithheldUnstated`.
  proc node(rel: string): JsonNode =
    let r = read(rel)
    if r.found and r.error.len == 0: r.node else: nil
  let cur = node("d/" & chain & "/current.json")
  let gen = (if cur != nil and cur.kind == JObject: cur{"generation"}.getStr else: "")
  if gen.len == 0: return SourceWithheldUnstated
  let root = node("d/" & chain & "/g/" & gen & "/root.json")
  let listed = (if root != nil and root.kind == JObject: root{"maps"}{"txstate"} else: nil)
  var shardOfEpoch = initTable[int, string]()
  if listed != nil and listed.kind == JArray:
    for p in listed:
      let e = txStateShardEpoch(p.getStr)
      if e >= 0: shardOfEpoch[e] = p.getStr
  if shardOfEpoch.len > 0:
    if height < 0: return SourceWithheldUnstated
    for e in nearestEpochs(toSeq(shardOfEpoch.keys), epochOf(height)):
      let shard = node(shardOfEpoch[e])
      if shard == nil or shard.kind != JObject: return SourceWithheldUnstated
      let states = shard{"states"}
      if states == nil or states.kind != JObject: return SourceWithheldUnstated
      let st = states{txStateKey(enc, txHash)}
      if st != nil: return sourceWithheldMember(st)
    return SourceWithheldUnstated
  sourceWithheldMember(node(txStatePath(chain, gen, txHash, enc)))

proc ownTraceVersions*(read: PublishedRead, chain: string): tuple[versionOf: Table[string, string], error: string] =
  ## The transactions whose trace record has a version of its own in the generation the
  ## chain's `d/<chain>/current.json` serves, by state key (`txStateKey`), and why they
  ## cannot be known: a list or a version in a form that no writer writes is such a reason.
  ## A chain that serves nothing has none, and neither has a root that lists no state entries.
  let cur = read("d/" & chain & "/current.json")
  let gen = (if cur.node != nil and cur.node.kind == JObject: cur.node{"generation"}.getStr else: "")
  if gen.len == 0: return
  let root = read("d/" & chain & "/g/" & gen & "/root.json").node
  if root == nil or root.kind != JObject:
    result.error = "the root of the generation " & gen & " cannot be read"
    return
  let maps = root{"maps"}
  let listed = maps{"txstate"}
  if (maps != nil and maps.kind notin {JNull, JObject}) or
     (listed != nil and listed.kind notin {JNull, JArray}):
    result.error = "the root of the generation " & gen & " lists its state entries in a form " &
      "the rule does not know"
  if listed == nil or listed.kind != JArray: return
  proc versionIn(state: JsonNode, rel: string, error: var string): string =
    ## The version `state` names, "" where it names none.
    let v = (if state.kind == JObject: state{"traceVersion"} else: nil)
    if v != nil and v.kind notin {JNull, JString}:
      error = "a state entry at " & rel & " names its trace record in a form the rule does not know"
    v.getStr
  for p in listed:
    let rel = p.getStr
    let node = read(rel).node
    if node == nil or node.kind != JObject:
      result.error = "the state entries at " & rel & " cannot be read"
      return
    if txStateShardEpoch(rel) < 0:
      let v = versionIn(node, rel, result.error)
      if v.len > 0: result.versionOf[rel.rsplit('/', maxsplit = 1)[^1][0 ..< ^".json".len]] = v
    elif node{"states"} != nil and node{"states"}.kind == JObject:
      for key, st in node["states"]:
        let v = versionIn(st, rel, result.error)
        if v.len > 0: result.versionOf[key] = v

proc servedReplayRecord*(read: PublishedRead, own: tuple[versionOf: Table[string, string], error: string],
                         chain, txHash: string,
                         enc: ChainIdentifierEncoding): tuple[rel: string, node: JsonNode, error: string] =
  ## The record that adds to the transaction's facts (`contract/trace_record`) in the
  ## generation `own` was read from: `node` is nil where the facts are the whole of it.
  if own.error.len > 0: return ("", nil, own.error)
  let version = own.versionOf.getOrDefault(txStateKey(enc, txHash))
  if version.len == 0: return
  result.rel = traceSelectionPath(chain, version, txHash, enc)
  let r = read(result.rel)
  if r.node == nil or r.node.kind != JObject:
    result.error = "its trace record " & result.rel & " cannot be read"
  elif addsReplay(r.node): result.node = r.node

proc admissionOf*(chain, codeHash: string, judged, syntheticGeneration: bool,
                  read: PublishedRead): Admission =
  ## THE ONE ADMISSION FUNCTION. Whether `codeHash`'s source may be shown in a
  ## published tree, read through `read` from its pointer and, where the rule judges
  ## the chain (`judged`), the bundle the pointer names. The ingest, the validator,
  ## the client's source pane and the SDK all decide through this, each with its own
  ## `read`, and so does the display decision a trace is addressed under
  ## (`display_decision.decisionFromPointers`).
  ##
  ## An absent pointer and a withdrawal admit nothing. A pointer that names a bundle
  ## admits it only when `readSourcePointer` takes it, and, where the rule judges
  ## the chain, when the bundle allows source-level display; outside the rule's
  ## scope the bundle is not consulted. A refused pointer, and an object that is
  ## present and unreadable, are an `error`: a guess would show, or address a trace
  ## under, a decision nobody published.
  let rel = sourcePointerPath(chain, codeHash)
  let pr = read(rel)
  if pr.found and pr.error.len > 0: return Admission(error: pr.error)
  let p = readSourcePointer((if pr.found: pr.node else: nil), chain, codeHash)
  case p.kind
  of pkAbsent:
    return Admission(why: "no source pointer is published for this class")
  of pkWithheld:
    return Admission(why: "the class's source pointer withholds it")
  of pkRefused:
    return Admission(error: rel & ": " & p.why)
  of pkNames: discard
  if judged:
    let br = read(p.bundle)
    if br.found and br.error.len > 0: return Admission(error: br.error)
    if br.found:
      let bytesWhy = bundleBytesWhyNot(p.sourceBundleId, br.data, p.bundle)
      if bytesWhy.len > 0: return Admission(why: bytesWhy)
    let why = bundleWhyNot((if br.found: br.node else: nil), codeHash,
                           syntheticGeneration)
    if why.len > 0: return Admission(why: why)
  Admission(admitted: true, sourceBundleId: p.sourceBundleId, bundle: p.bundle)

proc bundleSourceDigestFindings*(bundle: JsonNode,
                                 expected: Table[string, string]): seq[string] =
  ## THE PER-FILE SOURCE-DIGEST CHECKS over a published bundle (`sources`, path ->
  ## `{content}`) against the sha256 each path's source must have (`expected`,
  ## lowercase hex): one finding per file whose content hashes to something else,
  ## per path the bundle carries and `expected` does not, and per expected path the
  ## bundle lacks. Empty when every file is accounted for. The ingest runs it over a
  ## served bundle it would name in its own pointer, with the digests re-derived from
  ## the pinned release (Static-Site-Architecture.md §2.1a).
  let srcs = (if bundle == nil or bundle.kind != JObject: nil else: bundle{"sources"})
  if srcs == nil or srcs.kind != JObject:
    return @["the bundle carries no sources"]
  for path, f in srcs:
    let content = (if f.kind == JObject: f{"content"} else: nil)
    if content == nil or content.kind != JString:
      result.add path & ": no text content"
    elif path notin expected:
      result.add path & ": not a file of the release's artifact"
    elif sha256Hex(content.getStr) != expected[path]:
      result.add path & ": its sha256 is not the release's"
  for path in expected.keys:
    if not srcs.hasKey(path): result.add path & ": missing from the bundle"

proc servedBundleNoLongerAdmitted*(chain, codeHash: string, read: PublishedRead,
                                   syntheticGeneration: bool): bool =
  ## Whether the pointer served for a class names a bundle (it is not absent, not a
  ## withdrawal and not malformed) and the WHOLE admission function (`admissionOf`,
  ## under the current source-display list) does not admit it: the bundle is
  ## missing, unreadable, another class's, or states a binding or pin the list does
  ## not admit. This is the case the publish withdraws for a class the generation
  ## does not judge (Static-Site-Architecture.md §2.1a). A pointer that still admits
  ## is never touched; an absent pointer, a withdrawal and a malformed pointer are
  ## left to the deploy-time check.
  let pr = read(sourcePointerPath(chain, codeHash))
  if not pr.found or pr.error.len > 0: return false
  let p = readSourcePointer(pr.node, chain, codeHash)
  if p.kind != pkNames: return false
  not admissionOf(chain, codeHash, true, syntheticGeneration, read).admitted

proc keepClassPositions*(pathIdCol, lineCol, columnCol, paths: JsonNode,
                         filesOf: Table[string, Table[string, string]],
                         stepClass: openArray[string],
                         unknownClassFiles: Table[string, string]): FilteredPositions =
  ## `keepPublishedPositions`, keyed by CLASS: a step keeps its position only inside
  ## a file published for the class that step ran in (`filesOf[stepClass[i]]`). A
  ## path two classes share (a standard-library file, say) therefore keeps a shown
  ## class's steps and drops a withheld class's.
  ##
  ## A step whose class is unknown (`""`, or past the end of `stepClass`) is judged
  ## against `unknownClassFiles`, which the caller passes as every published file
  ## when no class was withheld and as nothing otherwise.
  var lineLengths = initTable[string, seq[int]]()
  let ids = pathIdCol.getElems
  let lines = lineCol.getElems
  let cols = columnCol.getElems
  let pathList = (if paths != nil and paths.kind == JArray: paths.getElems
                  else: @[])
  # Line lengths are cached per class, because two classes may publish different
  # text under one path.
  var lengthsOf = initTable[string, Table[string, seq[int]]]()
  var acc = PositionsBuilder.init
  for i in 0 ..< ids.len:
    let cls = (if i < stepClass.len: stepClass[i] else: "")
    var kept = ""
    if cls.len > 0:
      if cls in filesOf:
        var lens = lengthsOf.getOrDefault(cls)
        kept = stepPathIn(ids[i], lines[i], cols[i], pathList, filesOf[cls], lens)
        lengthsOf[cls] = lens
    else:
      kept = stepPathIn(ids[i], lines[i], cols[i], pathList, unknownClassFiles,
                        lineLengths)
    acc.add(ids[i], lines[i], cols[i], kept)
  acc.finish

proc stripDebugFromFrame*(f: JsonNode) =
  ## Reduce one call frame to what the recording itself measured — its depth, its
  ## step range and its contract address — for a class that is shown at the
  ## bytecode level: its name becomes `BytecodeFrameName`, its path and line `null`,
  ## its arguments empty, and its fold marks are cleared, because which frames are
  ## folded is decided from their paths. `add` replaces a member in `std/json`.
  f.add("name", %BytecodeFrameName)
  f.add("path", newJNull())
  f.add("line", newJNull())
  if f{"args"} != nil: f.add("args", newJArray())
  if f{"foldedBy"} != nil: f.add("foldedBy", newJNull())
  if f{"foldWhy"} != nil: f.add("foldWhy", newJNull())
  if f{"hiddenDescendants"} != nil: f.add("hiddenDescendants", %0)
  if f{"hiddenSteps"} != nil: f.add("hiddenSteps", %0)

proc retallyFolds*(cf: JsonNode) =
  ## Recompute a call trace's `foldedFrames` / `foldedSteps` from the fold marks its
  ## frames still carry, so the summary and the rows agree after
  ## `stripDebugFromFrame` (`S5-CALLTRACE-FOLD-TALLY`). Members the trace does not
  ## carry are left absent.
  if cf == nil or cf.kind != JObject: return
  let arr = cf{"frame"}
  if arr == nil or arr.kind != JArray: return
  var keptFolded = 0
  var keptFoldedSteps = 0
  for f in arr:
    if f.kind != JObject or f{"foldedBy"}.getStr("").len == 0: continue
    inc keptFolded
    keptFoldedSteps += f{"hiddenSteps"}.getInt(0)
  if cf{"foldedFrames"} != nil: cf.add("foldedFrames", %keptFolded)
  if cf{"foldedSteps"} != nil: cf.add("foldedSteps", %keptFoldedSteps)
