# The test targets (SEC-962): the publisher's suites publish into scratch stores behind
# `rehearse/scan_attestation`'s verdict, which asserts a container scan it did not run.
# That module compiles only where this is defined; no production entry point defines it
# (tools/chain/scratch-attestation-guard-selftest.mjs).
switch("define", "btScratchAttestation")

# The test targets (SEC-962) may read a synthetic `artifact-resolution.json` sidecar
# when their caller asks (`IngestConfig.syntheticSidecars`): the committed fixture
# sidecars under client/fixtures/chain/ are marked synthetic. No production entry
# point defines it (tests/tchainsnapshot.nim checks), so a production ingest refuses
# to be asked.
switch("define", "btSyntheticSidecars")

# `tests/tscanonce.nim` counts how many texts the container scan searches for a private path.
switch("define", "btCountPatternSearches")
