# Package

version       = "0.0.1"
author        = "Metacraft Labs"
description    = "BlockTracer — static block explorer. M5b/M5c: the versioned data contract + Demo Data Generator; M8: the resumable, incremental delta publisher; M12a: @blocktracer/client, the chain-aware Client SDK over the published tree."
license        = "MIT"
srcDir         = "src"
installExt     = @["nim"]
bin            = @["blocktracer_demo_gen", "blocktracer_validate", "blocktracer_publish",
                   "blocktracer_chain_ingest", "blocktracer_client_conformance",
                   "blocktracer_conformance", "blocktracer_rehearse",
                   "blocktracer_verify_published", "blocktracer_accept_generations"]
namedBin["blocktracer_demo_gen"] = "blocktracer-demo-gen"
# The one-time accepted-generations bootstrap (docs/data-contract.md).
namedBin["blocktracer_accept_generations"] = "blocktracer-accept-generations"
namedBin["blocktracer_validate"] = "blocktracer-validate"
namedBin["blocktracer_publish"] = "blocktracer-publish"
# The real-chain producer's CLI. `chain/ingest.nim` had no command over it: its two
# callers were a whole-site build and a diff harness, neither of which can ingest a
# named block range and report what it produced.
namedBin["blocktracer_chain_ingest"] = "blocktracer-chain-ingest"

# The CONSUMER side of the seam, packaged the way the producer side already was.
# `consumerConformance` was a library proc whose only callers were in
# `tests/tclientsdk.nim`, so "can a consumer read this tree?" was a question only
# somebody with this repository built could ask — while "is this tree well-formed?"
# has had a command since M5b.
namedBin["blocktracer_client_conformance"] = "blocktracer-client-conformance"
# The conformance kit's one command. It takes a chain-snapshot tree, ingests it, and
# runs both of the checks above over what that produced. It restates no rule: each of
# its three steps IS one of the existing entry points.
namedBin["blocktracer_conformance"] = "blocktracer-conformance"

# The publish-side drill. `blocktracer-validate` asks whether a tree is
# well-formed and `blocktracer-client-conformance` whether a consumer can read
# it; neither asks whether PUBLISHING it works, which is a property of the tree
# and the store together and was until now measured only by publishing the whole
# thing and watching. `blocktracer-rehearse` asks it against a coverage contract,
# so a partial run can be sufficient and a full one can still be insufficient.
namedBin["blocktracer_rehearse"] = "blocktracer-rehearse"

# The PRODUCTION side of the same seam. `blocktracer-validate` answers "is this
# tree well-formed" about a directory, by walking every object in it. That
# question has never been asked of a published instance and could not be: the
# tree is 882,639 objects. This asks it against a live URL, bucket or store
# directory in a bounded number of requests, and it cannot write.
namedBin["blocktracer_verify_published"] = "blocktracer-verify-published"

# Requires

requires "nim >= 2.0.0"
# No third-party dependencies: the contract, validator and demo generator use the
# Nim standard library only, so `nimble build` and CI need no package resolution.

# Tasks

task test, "Run the conformance + publisher + Client SDK test suites":
  exec "node tools/fixtures/check-recordings-policy-selftest.mjs"
  exec "node tools/fixtures/prepare-recordings-selftest.mjs"
  exec "node tools/fixtures/check-recordings-policy.mjs"
  exec "node tools/fixtures/prepare-recordings.mjs"
  exec "nim c -r --hints:off tests/tcontract.nim"
  exec "nim c -r --hints:off tests/tblake3.nim"
  exec "nim js -r --hints:off tests/tblake3.nim"
  exec "nim c -r --hints:off tests/tislandescape.nim"
  exec "nim c -r --hints:off tests/tepochshards.nim"
  exec "nim c -r --hints:off tests/tunmarkedbase.nim"
  exec "nim c -r --hints:off tests/tpublish.nim"
  # A publish stopped between its objects and its pointer, then a changed row: which bytes
  # the store serves afterwards. The real delta ingest over a base and the real publisher.
  exec "nim c -r --hints:off tests/tstoppedpublish.nim"
  # M12a: the consumer-side conformance suite for @blocktracer/client. It needs
  # no debugger on the Nim path — the handoff to the CodeTracer Embed SDK is a
  # separate suite (tests/tembedhandoff.nim, `just sdk-test-embed`), because the
  # chain half compiling without one IS the layering.
  exec "nim c -r --hints:off tests/tclientsdk.nim"
  # The four suites the root `just test` ran and NOTHING ELSE did. CI's `contract`
  # job runs this task, not the root recipe, so until they were listed here they
  # executed in no job — and three of them went red on `agents` with nobody told:
  # an assertion total edited past its code, a rule with no case, and an arm
  # asserting a refusal its own remedy had replaced. `ci/test/ci-coverage.sh`
  # step 1c now fails by name on a root-recipe suite that no job runs.
  exec "nim c -r --hints:off tests/tchainsnapshot.nim"
  exec "nim c -r --hints:off tests/tidentifierencoding.nim"
  exec "nim c -r --hints:off tests/tchainprofile.nim"
  exec "nim c -r --hints:off tests/tcontainerencoding.nim"
  # A delta over containers that are served already, and the record of unpacked ones.
  exec "nim c -r --hints:off tests/tservedcontainer.nim"
  exec "nim c -r --hints:off tests/tunpackedrecord.nim"
  # Does the publish rehearsal's coverage gate bite? The suite asserts both
  # ends — that a healthy corpus reaches every cell of the contract (a gate
  # that can never be green gets turned off) and that each deliberately broken
  # corpus is refused by name.
  exec "nim c -r --hints:off tests/trehearse.nim"
  # The production verifier, and the nine deliberately-broken trees it must
  # refuse. Offline: its HTTP cases run against an in-process fixture on
  # 127.0.0.1, which is the only way to drive the cache-header check and the
  # catch-all host without a network.
  exec "nim c -r --hints:off tests/tverifypublished.nim"

task demo, "Generate a demo tree into ./demo-site and validate it":
  exec "node tools/fixtures/check-recordings-policy.mjs"
  exec "node tools/fixtures/prepare-recordings.mjs"
  exec "nim c -r --hints:off src/blocktracer_demo_gen.nim --out:demo-site"
  exec "nim c -r --hints:off src/blocktracer_validate.nim demo-site"
