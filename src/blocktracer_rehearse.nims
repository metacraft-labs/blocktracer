# The rehearsal drill (SEC-962) publishes into scratch stores nothing serves, behind
# `rehearse/scan_attestation`'s verdict. That module compiles only where this is
# defined: the rehearsal binary and the test targets, never a production entry point
# (tools/chain/scratch-attestation-guard-selftest.mjs).
switch("define", "btScratchAttestation")
