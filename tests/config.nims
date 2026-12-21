# The test targets (SEC-962): the publisher's suites publish into scratch stores behind
# `rehearse/scan_attestation`'s verdict, which asserts a container scan it did not run.
# That module compiles only where this is defined; no production entry point defines it
# (tools/chain/scratch-attestation-guard-selftest.mjs).
switch("define", "btScratchAttestation")
