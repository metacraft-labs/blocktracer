## Content-addressed identity helpers shared by BOTH producers and the validator.
##
## The whole point of the seam is that a trace's URL is *computable* from what the
## client already knows — `executionInputId` (from the immutable transaction facts)
## plus the recorder pin (from the chain registry) — with no lookup
## (Trace-Artifacts.md §2.1, Static-Site-Architecture.md §3.2). Because the
## derivation lives in ONE module, the demo generator and the conformance validator
## necessarily agree on where every `/t/...` artifact must live.
##
## DEMO STAND-IN NOTE: the real pipeline hashes with BLAKE3. The Nim standard
## library ships SHA-1 but not BLAKE3, so this demo derivation uses SHA-1 and tags
## its opaque ids with the algorithm honestly (`sha1:...`). The *contract* treats
## these ids as opaque strings — the browser cannot recompute `executionInputId`
## either (Trace-Artifacts.md §2.1) — so swapping in BLAKE3 behind this module is a
## producer change, not a contract change.

import std/[algorithm, sha1, strutils]

import ./sha256
import ./shards
export shards   # `shardKeyFor`, `traceShards` and the identifier-keyed path
                # builders — see the note where they used to be, and
                # `shards.nim`'s own header on why the builders are down there

const
  ContractTagTrace = "blocktracer/trace/v1"
    ## Domain-separation tag for `traceArtifactId` (Trace-Artifacts.md §2.1). The
    ## same under every `artifactSchemaVersion`: the version is its own input, so
    ## a version 2 id (which adds the display decision) never equals a version 1
    ## one.
  ArtifactSchemaVersionInt = 2
    ## `artifactSchemaVersion` input; kept in lock-step with
    ## version.ArtifactSchemaVersion by the test suite.
  DisplayDecisionPrefix* = "blocktracer/display-decision/v1\n"
    ## The domain prefix of the `displayDecisionId` preimage
    ## (Trace-Artifacts.md §2.1a). Also the whole preimage of the empty decision.

proc addressSegmentPath*(chain, address: string, fromBlock, toBlock: int, bytes: string,
                         enc: ChainIdentifierEncoding): string =
  ## The path of an address segment that holds `bytes`, exactly as they are stored
  ## (uncompressed). The name carries their hash (Static-Site-Architecture §2.2): the history
  ## of a block range can change, and a published object is never written again. Every
  ## producer names a segment here.
  addressSegmentPath(chain, address, $fromBlock & "-" & $toBlock & "-" &
    sha256Hex(bytes)[0 ..< SegmentDigestWidth], enc)

const b32Alphabet = "abcdefghijklmnopqrstuvwxyz234567"
  ## RFC 4648 base32, lowercased (base32 is used for `traceArtifactId`,
  ## Trace-Artifacts.md §2.1).

proc base32Lower*(data: openArray[uint8]): string =
  ## Lowercase, unpadded base32 of the given bytes.
  var acc: uint64 = 0
  var bits = 0
  for b in data:
    acc = (acc shl 8) or uint64(b)
    bits += 8
    while bits >= 5:
      bits -= 5
      result.add b32Alphabet[int((acc shr uint64(bits)) and 0x1F'u64)]
  if bits > 0:
    result.add b32Alphabet[int((acc shl uint64(5 - bits)) and 0x1F'u64)]

proc sha1Bytes(s: string): array[20, uint8] =
  array[20, uint8](secureHash(s))

proc sha1LowerHex(s: string): string =
  toLowerAscii($secureHash(s))

const idSep = "\x1f"  ## unit separator; unambiguous field join for hashing

proc demoExecutionInputId*(chain, txHash, selector: string,
                           programInputsDigest = ""): string =
  ## Deterministic stand-in for the execution capsule hash (Trace-Artifacts.md
  ## §2.0). Real pipeline: `BLAKE3(canonical execution capsule)`. This is a pure
  ## function of consensus-ish inputs, so it belongs in the immutable transaction
  ## facts (Static-Site-Architecture.md §2.3b) — which is exactly where the demo
  ## generator puts it, under `executions[].executionInputId`.
  # Synthetic recorded programs also carry their supplied source/prover capsule.
  # Existing chain callers retain the three-field identity: source resolution
  # must not reinterpret a real transaction's execution inputs.
  var material = chain & idSep & txHash & idSep & selector
  if programInputsDigest.len > 0:
    material.add idSep & "recorded-program-inputs-v1" & idSep & programInputsDigest
  "sha1:" & sha1LowerHex(material)

type
  DisplayDecisionPair* = tuple[codeHash, sourceBundleId: string]
    ## One class whose source may be shown, and the bundle its pointer names.

  DisplayDecisionError* = object of ValueError
    ## A pair that cannot be framed (a tab or a newline in either member), or a
    ## class named twice. Refused rather than escaped (Trace-Artifacts.md §2.1a).

proc deriveDisplayDecisionId*(pairs: openArray[DisplayDecisionPair]): string =
  ## `displayDecisionId` (Trace-Artifacts.md §2.1a): which classes of one
  ## transaction may be shown at source level, and from which bundle.
  ##
  ## ```
  ## "sha256:" & lowercase-hex(SHA-256(UTF-8(
  ##     "blocktracer/display-decision/v1\n" &
  ##     for each pair, sorted bytewise on codeHash then sourceBundleId:
  ##         codeHash & "\t" & sourceBundleId & "\n")))
  ## ```
  ##
  ## The input order does not matter: the pairs are sorted here, so every
  ## producer and the client reach one id for one decision. The empty set is a
  ## decision too, and its preimage is the prefix alone.
  var sorted = @pairs
  for p in sorted:
    for member in [p.codeHash, p.sourceBundleId]:
      if '\t' in member or '\n' in member:
        raise newException(DisplayDecisionError,
          "a display decision pair may not contain a tab or a newline: '" &
          p.codeHash.escape & "' -> '" & p.sourceBundleId.escape & "'")
  # `cmp` on strings compares bytes, which is the order the spec names.
  sorted.sort(proc (x, y: DisplayDecisionPair): int =
    result = cmp(x.codeHash, y.codeHash)
    if result == 0: result = cmp(x.sourceBundleId, y.sourceBundleId))
  var preimage = DisplayDecisionPrefix
  for i, p in sorted:
    if i > 0 and sorted[i - 1].codeHash == p.codeHash:
      raise newException(DisplayDecisionError,
        "class " & p.codeHash & " appears twice in one display decision")
    preimage.add p.codeHash & "\t" & p.sourceBundleId & "\n"
  "sha256:" & sha256Hex(preimage)

proc deriveTraceArtifactId*(executionInputId, recorderId, recorderBuild,
                            profileHash, traceSchema,
                            displayDecisionId: string): string =
  ## `traceArtifactId = base32(hash(...))[0..25]` — Trace-Artifacts.md §2.1,
  ## `artifactSchemaVersion` 2.
  ## `recorderBuild` is load-bearing: changing the recorder must change the URL so
  ## a stale artifact cannot outlive a bug fix. `displayDecisionId`
  ## (`deriveDisplayDecisionId`) is the last input for the same reason: the
  ## objects beside the container depend on which classes' source may be shown,
  ## and they are immutable, so a changed decision is a new address.
  let material = [ContractTagTrace, $ArtifactSchemaVersionInt, executionInputId,
                  recorderId, recorderBuild, profileHash, traceSchema,
                  displayDecisionId].join(idSep)
  base32Lower(sha1Bytes(material))[0 .. 25]

proc deriveTraceArtifactIdV1*(executionInputId, recorderId, recorderBuild,
                              profileHash, traceSchema: string): string =
  ## The `artifactSchemaVersion` 1 derivation, which had no display decision.
  ## Artifacts written under it keep their ids (Trace-Artifacts.md §2.1a); this
  ## exists to address them, and no producer writes under it.
  let material = [ContractTagTrace, "1", executionInputId,
                  recorderId, recorderBuild, profileHash, traceSchema].join(idSep)
  base32Lower(sha1Bytes(material))[0 .. 25]

proc profileHash*(name: string): string =
  ## Deterministic stand-in for the recording-profile hash (Trace-Artifacts.md
  ## §2.3). Real pipeline hashes the full `RecordingProfile` struct.
  "sha1:" & sha1LowerHex("profile" & idSep & name)

proc recorderBuildHash*(recorderId, version: string): string =
  ## Deterministic stand-in for `recorderBuildHash` (Trace-Artifacts.md §2.1).
  "sha1:" & sha1LowerHex("recorder" & idSep & recorderId & idSep & version)

proc recorderBuildHash*(recorderId, version, artifact: string): string =
  ## `recorderBuildHash` for a recorder whose executable is known by digest.
  ##
  ## The two-argument form hashes the recorder's SOURCE commit, and a source commit
  ## does not name the artifact that wrote the bytes. On 2026-10-28 the trace writer
  ## the chain recorders link moved from `meta.dat` 6 to 7 while every recorder
  ## commit stayed put: 36 containers changed bytes under 36 unchanged `/t/**`
  ## addresses, and the staging publish refused all of them as determinism
  ## incidents. `artifact` is the digest of the executable that ran, so anything
  ## linked into it moves the address. An empty `artifact` is the two-argument
  ## form, unchanged, so a snapshot that states none keeps every address it had.
  if artifact.len == 0: return recorderBuildHash(recorderId, version)
  "sha1:" & sha1LowerHex("recorder" & idSep & recorderId & idSep & version &
                         idSep & "artifact" & idSep & artifact)

proc contentHashSha1*(bytes: string): string =
  ## Content hash of a container's bytes. Real pipeline: `blake3:...`.
  "sha1:" & sha1LowerHex(bytes)

# --- path sharding (Static-Site-Architecture.md §2, Trace-Artifacts.md §3) ---
#
# Moved to `./shards` and re-exported: the browser needs `shardKeyFor` and this
# module's `std/sha1` does not compile on the JS backend. See shards.nim.
#
# `traceShards` STAYS UNPARAMETERISED while `shardKeyFor` took the chain's encoding
# as data, and the asymmetry belongs here rather than only in shards.nim: a
# `traceArtifactId` is derived by THIS module, from an execution input id and a
# recorder pin, so its alphabet is this pipeline's and no chain has a say in it.
