# Committed chain captures

Each directory here is a frozen chain capture (`snapshot.json`, its containers
and its derived sidecars) that the static export and the test suites ingest.

## The `artifact-resolution.json` sidecars are synthetic

`aztec/artifact-resolution.json` and `aztec-testnet/artifact-resolution.json`
are **synthetic test fixtures**. They are not evidence of any real chain
capture, and nothing published from this repository may rest on them.

**Why.** These sidecars were written after the captures by
`tools/chain/resolve-frozen-artifacts.mjs --write`, using a runtime revision
(`measuredBy.runtimeCommit`) that `tools/chain/sidecar-runtimes.json` does not
list. That table lists only the revisions whose resolver answers the ingest may
trust. The sidecars cannot be regenerated offline with the pinned runtime,
because the resolver asks a live node about the contract instances and classes
it still serves. These fixtures stay offline, so they are not re-resolved.

**What they stand in for.** Each stands in for the answer a trusted, pinned
runtime's resolver would give about the classes the capture's transactions ran:
the shape, the members and the agreement rules the ingest applies to a real
sidecar. The test suites use them to exercise that reading path, including the
binding a sidecar may supply, the positions it may carry, and the refusals.

**How the code enforces it.** Each sidecar carries `"synthetic": true` in
`measuredBy`, and the ingest (`src/blocktracer/chain/ingest.nim`) checks it:

- A production ingest reads nothing from a sidecar that carries
  `measuredBy.synthetic`, whatever the value. That covers the static export that
  builds the site from this directory and the `blocktracer-chain-ingest` CLI.
  It ignores the sidecar for every transaction and reports it in
  `sidecarNotices`. The site built from these captures therefore shows none of
  their answers.
- A test reads one only when it sets `IngestConfig.syntheticSidecars`, and only
  in a build that defines `btSyntheticSidecars`. Only `tests/config.nims` and
  `client/tests/config.nims` define it. Any other build refuses an ingest that
  sets the switch. A synthetic sidecar that is read takes the place of the
  trust-table check on its runtime revision. Every other rule still applies.
- `tests/tchainsnapshot.nim` (the suite "a synthetic sidecar is read only by a
  test build that asks") holds both directions. It also fails if a production
  entry point names the switch or the symbol.

**Who reads them.** `tests/tchainsnapshot.nim` (the byte-identity and
judged-classes suites), `client/tests/test_chain_provenance.nim` and
`client/tests/test_instruction_listing.nim`. The last two ingest bound copies
built by `client/tests/bound_capture.nim`.

Do not remove the mark to make a sidecar "count". A sidecar that a real capture
should rely on must be resolved again by a runtime revision that the trust table
lists, and must not carry the mark.
