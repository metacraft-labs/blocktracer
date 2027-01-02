{
  description = "BlockTracer — static block explorer. The IsoNim client (M5 skeleton) renders the demo data tree into a browsable explorer, built on the codetracer-design-system token set.";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    # Node.js, brotli and the tools that carry them (curl, git, wrangler) ONLY, so those
    # can be raised without moving the Nim, Rust and browser versions every output is
    # built with. The capture harness (tools/capture) keeps the Node of `nixpkgs`: its pin
    # is part of the baselines.
    nixpkgs-node.url = "github:NixOS/nixpkgs/dc6ea0273c338051f4e9a3cbfc6f6525e1a04aa0";
    flake-utils.url = "github:numtide/flake-utils";

    # isonim framework + nim-everywhere as pinned, source-only flake inputs, so a
    # public-repo / CI build is hermetic and does NOT depend on sibling
    # ../isonim and ../nim-everywhere checkouts. Both are Nim source trees,
    # consumed via the Nim search path (not as flakes) -> flake = false. Pins are
    # latest-mainline (default `dev` branch) SHAs, matching the sibling isonim
    # static sites (reprobuild-web-site / codetracer-web-site), recorded in the
    # isonim-sites registry.
    # A TARBALL URL, NOT `github:`. isonim carries a submodule (src/isonim/layout/yoga) whose
    # empty directory one Nix keeps and another drops when it fetches `github:`, so the same rev
    # had two NAR hashes and one lock could only satisfy one fleet (2026-10-24: home-pc, Nix 2.34,
    # got sha256-L+Cy…; the CI runners got sha256-qNVe…). GitHub archive tarball unpacks the same
    # under every Nix version measured, to sha256-qNVe….
    isonim = {
      url = "https://github.com/metacraft-labs/isonim/archive/196dfe18a3a3480c80a54f8bd60f371f601940e0.tar.gz";
      flake = false;
    };
    nim-everywhere = {
      url = "github:metacraft-labs/nim-everywhere/2a41b67a6c0d41cbb55359c702f300eb2696682f";
      flake = false;
    };
    # The Embed SDK's editor core reads IsoNim-TUI's width tables
    # (`editor/selection.nim`), so the hydration bundle needs it. Pinned with
    # isonim and nim-everywhere to the revisions codetracer's own `repro.lock`
    # names at the CodeTracer pin (`ci/codetracer-ref.sh`) — the same three values
    # `ci/embed-sdk-pin.env` records, so the bundle nix builds is the one the pin names.
    isonim-tui = {
      url = "github:metacraft-labs/isonim-tui/ff295f7be6d7efc095ef4d249b1df0577d969c89";
      flake = false;
    };

    # The canonical Metacraft design system — the DTCG token source of truth
    # (brand/alias/mapped JSON + vendored brand fonts). Consumed as JSON at
    # runtime by client/src/design_system/tokens.nim via DESIGN_SYSTEM_SRC, so a
    # hermetic build does not need a ../codetracer-design-system sibling.
    codetracer-design-system = {
      url = "github:metacraft-labs/codetracer-design-system/dfb1de1b0d86576beb9e9c6d1cf03c5438d1fa95";
      flake = false;
    };

    # The CodeTracer Embed SDK — needed by ONE compilation in this repository,
    # `client/hydrate/hydrate.nim`, the `nim js` bundle the debug route defers.
    # Everything else still builds with no debugger on the Nim path at all;
    # that is the layering (AGENTS.md §1a) and this input does not change it,
    # because nothing under `client/src` imports it.
    #
    # ── THE ORGANISATION'S ONE CODETRACER PIN, NOT A REVISION OF OUR OWN ───
    #
    # STP3: CodeTracer
    # has ONE pin, `pins/codetracer.json` in metacraft-github-actions, and every
    # consumer reads it. This input is that pin set: a flake with no inputs and
    # one output, `pins`. `nix/codetracer-pin.nix` fetches `pins.codetracer` by
    # its rev AND narHash, as a source tree only, and `outputs` exports it as
    # `CODETRACER_SRC` (the tree) and `CODETRACER_REF` (its revision) in every
    # dev shell and in `packages.default`.
    #
    # So the revision is named in ONE place and this repository stores none:
    # not here, and not in `ci/embed-sdk-pin.env`, which used to carry it as
    # `CODETRACER_REF` and had to be kept equal to this input by hand.
    # `ci/codetracer-ref.sh` prints it for the scripts that compare against it
    # (the three vendor manifests must name it; `client/hydrate/build.sh`
    # reports and checks it). Moving CodeTracer here is
    # `nix flake update metacraft-github-actions` after the pin moved there,
    # plus re-vendoring the three manifests under
    # `client/src/debugger/vendor/` to the new revision in the same commit.
    #
    # NOT a `follows`-style override slot. Testing against another CodeTracer
    # is done the way it always was here, by pointing `$CODETRACER_SRC` at a
    # checkout and, for the hydration bundle, `CODETRACER_ALLOW_UNPINNED=1`;
    # the scripts identify such a tree by its git `HEAD`, never by the pin.
    #
    # ── NO SUBMODULES: WHY THE OLD INPUT STATED `submodules=0` ─────────────
    #
    # (History; it is why the pin's `github:` fetch, which carries no
    # submodules, is the right shape for this repository.)
    #
    # 5d1e44a set `submodules=1` to stop the lock's narHash and CI's resolved
    # narHash disagreeing. It settled that disagreement and introduced a worse
    # one: codetracer's `.gitmodules` carries `libs/tree-sitter-nim`, whose URL
    # is https://github.com/metacraft-labs/tree-sitter-nim.git, and THAT REPO
    # IS PRIVATE (`gh api repos/metacraft-labs/tree-sitter-nim` ->
    # `"private": true`). blocktracer is a PUBLIC repository whose CI
    # authenticates with `secrets.GITHUB_TOKEN`, which is scoped to this
    # repository and cannot read another repo's private contents. GitHub
    # answers such a fetch with 404, so every job that evaluated this input
    # died with the same four lines:
    #
    #   remote: Repository not found.
    #   fatal: repository '.../metacraft-labs/tree-sitter-nim.git/' not found
    #   error: Failed to fetch git repository '.../tree-sitter-nim.git'
    #   … while evaluating attribute 'CODETRACER_SRC' of derivation 'blocktracer-site'
    #
    # That is not a deploy bug even though the deploy is where it was noticed:
    # `deploy`, `journeys`, `debug-route`, `viewmodels`, `client-sdk` and
    # `contract` all failed identically on runs 34761732474 and 34778372790,
    # because they all evaluate `.#default`.
    #
    # WHY IT LOOKED GREEN FOR TWO WEEKS. It was never buildable from cold. The
    # deploys that succeeded on 2026-08-31 ran on a NixOS runner image with a
    # warm shared store — their logs say "Nix is already installed: nix (Nix)
    # 2.32.8", print no git fetch at all, and go straight to "this derivation
    # will be built", because the input's store path was already there. The
    # 2026-09-13 runs land on a machine that says "Nix is not installed, will
    # install it" and then fetches every input for real. Same runner group
    # name, same `eph-linux-x64` label, different machine — so a green run from
    # before the cutover is not evidence that this input could be fetched.
    # A workstation whose git credentials DO reach the private repo hides it
    # the same way, which is why it survived a local `nix build` at 5d1e44a.
    #
    # NOTHING HERE NEEDS THE SUBMODULES. Every consumer of `$CODETRACER_SRC` in
    # this repository reads `src/frontend/...`, `src/` or `ci/` from it —
    # `client/hydrate/build.sh` puts exactly `src/frontend/viewmodel`,
    # `src/frontend` and `src` on the Nim path — and not one path under
    # `libs/`. So the submodules were fetched for nothing and cost the whole
    # repository its ability to build. Measured: the site built from this
    # input with and without them differs in ONE file of 932, `hydrate.js`,
    # identical in length, differing only where Nim mangles the input's store
    # path into its symbol names.
    #
    # The old `git+https` input spelled `submodules=0` out so that the lock and
    # every fetcher computed one tree. The pin's `github:` fetch has no
    # submodule variant at all, and it is locked by the pin's own narHash.
    metacraft-github-actions.url = "github:metacraft-labs/metacraft-github-actions/dev";

    # The fixture producer is the version that recorded the existing Aztec
    # subjects. Its writer (`aztec-trace-format-nim` below) writes `meta.dat` 6,
    # and so does the Noir fixture recorder's. Since 2026-10-28 the published
    # replay engine reads 7 only, so preparation regenerates every container as
    # `meta.dat` 7 after its producer (`meta-dat-v7`, built in
    # tools/fixtures/compact-container.nix against `codetracer-trace-format-nim`
    # and verified by a full decode). The separate Nim input preserves that
    # producer's exact writer anchor, so the replays and their recorded figures
    # are unchanged; only the version field moves.
    #
    # ── THIS INPUT HAS TWO CONSUMERS, AND THEY PULL IN OPPOSITE DIRECTIONS ──
    #
    # It is the fixture producer ABOVE, and it is also `packages.chain-runtime`
    # and `packages.aztec-ct-writer-wasm` — the replay driver and trace writer
    # that infra's resident follower actually runs (`services/blocktracer-ingest`
    # binds both). The fixtures want it frozen; the follower wants it current.
    #
    # MOVED 2026-12-20 TO 44341aef (aztec-avm-runtime `agents`), FOR THE CLASS RECOMPUTATION — a
    # class the node no longer serves is recomputed from a pinned artifact (Source-Resolution §4.4).
    # The move is linear (fee706d7 is an ancestor, 24 commits). The replay, the L1-to-L2 seed and
    # `replay/tools/body_store.mjs` are unchanged, so the capability entry carries over and
    # runtime-pin.json's verifier sha256 stays f96ae4e1. What moves:
    #   * the recomputation's release runtime, `nix/replay-recomputer-runtime.nix`, which this flake
    #     builds from the pinned source as `packages.aztec-recomputer-runtime` (its embedded pin,
    #     its read-only install, the `bin/recompute-node` launcher with an environment and option
    #     allowlist, and `replay/tools/recompute_executed_classes.mjs`, the unit's fixed script);
    #   * `replay/package*.json`: the recomputation's release stdlib, `@aztec/stdlib` and
    #     `@aztec/foundation` 5.3.0-nightly.20260819, which bring a SECOND bb.js (`@aztec/bb.js`)
    #     with its own skylake binaries. So `avmRuntimeNpmDepsHash` moves (to the value the
    #     runtime records for the same lock), the required packages gain the two, the bb.js strip
    #     becomes a list over both, a scan fails the build if any bb.js keeps a native object, and
    #     runtime-pin.json's package-lock sha256 moves (b12f6b78 -> 1dac37ef).
    # The lock's narHash was computed from the commit's tree the way the `github:` fetcher does,
    # and it is the value `nix flake update` locked.
    #
    # MOVED 2026-12-20 TO fee706d7 (aztec-avm-runtime `agents`), FOR L7 — THE L1-TO-L2 SEED
    # REPLAYS BRIDGE CLAIMS. The move is linear (53aa86d8 is an ancestor). What it carries:
    #   * d33dae01: an L1-to-L2 read the node does not confirm is refused only on a round that
    #     changed nothing else, and deferred otherwise. A bridge hashes its portal address (read
    #     from its own storage) into the message, so the round that first fetches that slot had
    #     hashed with zero; two testnet claims now reproduce 21/21 where they were refused.
    #   * 2c8b9fbc: the seed's leaf index goes to the module as an integer (a JS number of 2^32 or
    #     more went as a float, which the module's unpack rejected).
    #   * 84ac6fb2 (in the same range): a --body-file is recorded by its sha256, never its path, so
    #     `replay/tools/body_store.mjs` changed and `tools/chain/lib/runtime-pin.json`'s verifier
    #     sha256 moves with it (407fe5e1 -> f96ae4e1).
    #   * 27a06d85: a `--control skip-l1-to-l2-seed` flag for L7's N4 control, refused beside every
    #     flag a follower passes; nothing here passes it.
    #   * the range also brings the 22-round discovery-chain regression fixture, L7's offline
    #     checks (`verify-l7`), R1/R2 at the reactor level and re-measured REACTOR-ABI figures,
    #     none of which the follower runs.
    # `replay/package*.json`, `ct-writer/` and `pins.json` are byte-identical to 53aa86d8, so
    # `avmRuntimeNpmDepsHash` and the writer's derivation are unchanged. The lock's narHash was
    # computed from the commit's tree the way the `github:` fetcher does, and the same
    # computation reproduces 53aa86d8's recorded narHash exactly.
    #
    # MOVED 2026-12-19 TO f12b2495 (aztec-avm-runtime `agents`): THE MERGE OF THE CONTRACT
    # DEBUG-INFORMATION BINDING (79bf02fc) ONTO 539d347c, WHICH MAKES THE REPLAY REFUSE A FOREIGN
    # NATIVE `bb` AND NAME A BODY IT CANNOT DECODE.
    #   * 539d347c: the runtime's dev shell exported the diffsim's v5 oracle `bb` as BB_BINARY_PATH,
    #     and an npm-installed bb.js 6.x honours that variable, so a replay started from that shell
    #     decoded no transaction body ("proof_compression: BN254 point not on curve") and reported
    #     each as `replay-node-unreachable`. The built `chain-runtime` ships no native `bb` and was
    #     never affected (measured 2026-12-19: 26/26 bodies decode with it). 539d347c refuses such
    #     a `bb` by name (`replay-foreign-bb-binary`) and keeps the body store's refusal as
    #     `body-store-refused`.
    #   * 79bf02fc: each resolved contract class carries its `binding` and `pin {name, version,
    #     integrity}` (replay/src/artifact_resolution.ts, replay/tools/artifact_sources.mjs).
    # The move is linear (c53f4ee4 -> 539d347c -> f12b2495). `replay/package*.json`, `ct-writer/`
    # and `pins.json` are byte-identical, so `avmRuntimeNpmDepsHash` and the writer's inputs are
    # unchanged. `replay/tools/body_store.mjs` changed in 539d347c (the guard call in
    # `initializeReplayCrypto`), so `tools/chain/lib/runtime-pin.json`'s verifier sha256 moves with
    # it (`just runtime-pin-update`), and so does the `chain-runtime` store path.
    #
    # MOVED 2026-12-19 TO 0afa496b (aztec-avm-runtime `agents`), FOR L6 — EVERY PUBLIC
    # TRANSACTION OF A BLOCK REPLAYS, not only the first of each block. The runtime
    # builds the intra-block overlay from the block body, so a transaction at index k > 0 is
    # replayed against block N-1 plus the effects of 0..k-1, and `replay_settled_transaction.mjs`
    # accepts k > 0. Its new refusal classes `IntraBlockOverlayInconsistent` and
    # `NoteHashReadUnanswerable` are mapped in `tools/chain/lib/refusal.mjs`. The range also
    # carries the L7 L1-to-L2 seed commits (62ec809, a95d0b7, 0afa496). The move is linear
    # (7022c3d4 is an ancestor). `ct-writer/` and `pins.json` are byte-identical.
    # `replay/package.json` gained `@aztec-labs/constants` as a DIRECT dependency, and the lock
    # file changed only in the root package's dependency list: the package was already locked,
    # at 6.0.0, as `@aztec-labs/stdlib`'s dependency, so the set of tarballs is unchanged. The
    # fetcher's output nevertheless holds `package-lock.json` itself, so `avmRuntimeNpmDepsHash`
    # MOVES: rebuilding the fetcher at the new pin reported the old value as a mismatch and
    # named the new one, which is the value now below.
    #
    # MOVED 2026-12-19 TO 7022c3d4 (aztec-avm-runtime `agents`, fix/hydration-round-bound), FOR
    # THE MAINNET RE-DECIDE. The hydration loop's bound goes from 12 to 64 rounds. On mainnet the
    # bound refused most re-decided rows as HydrationDidNotConverge while they were still
    # converging (94% of chunk 4, 87% of chunk 5): each round reaches one undeclared callee.
    # Measured with only the bound raised: 11 of 12 such rows replayed in exactly 22 rounds,
    # and all 8 older field-modulus rows replayed, in 2-29 rounds. A run still progressing at
    # 64 is still refused by name. The move is linear (abd5aade is an ancestor).
    # `replay/package*.json` and `ct-writer/` are byte-identical, so `avmRuntimeNpmDepsHash`
    # is unchanged. `pins.json` DID change: a comment and a new `npm.aztec_labs_v6` entry,
    # with no existing pin edited. The writer's build reads `pins.json`, so its derivation is
    # rebuilt.
    #
    # MOVED 2026-11-26 TO abd5aade (the merge of aztec-avm-runtime#26), FOR THE
    # FOLLOWER. A transaction that consumes an L1->L2 message reads the L1->L2
    # message tree, which the runtime cannot seed. The read answered "absent", the
    # claim reverted, and the row was published as a DIVERGENT trace: 43 of 276
    # attempted aztec-testnet transactions in the 2026-11-26 rehearsal. #26 makes
    # the runtime decline these by name (`L1ToL2MessageReadUnanswerable`), and
    # `lib/refusal.mjs` files them as `l1-to-l2-message-unseedable`. The diff from
    # 6c28eb93 is three replay/src files and one verification/ script, so
    # `replay/package*.json`, `ct-writer/` and `pins.json` are byte-identical and
    # `avmRuntimeNpmDepsHash` and the writer are unchanged. 6c28eb93 is an
    # ancestor of abd5aade, so the move is linear.
    #
    # MOVED 2026-11-26 TO 6c28eb93 (the merge of aztec-avm-runtime#25), FOR THE
    # FOLLOWER. On node 22.21.1 and later, which includes `followerNodejs`'s 22.24.0,
    # avm.wasm's `fd_write` goes through node:wasi's V8 fast API callback. uvwasi's
    # allocation in that callback can start a full GC, and the GC's stack walk
    # segfaults (exit 139, no output). That was the 104 unnamed refusals in
    # aztec-avm-runtime#24, and it is reproduced without Aztec as an upstream
    # Node.js garbage-collector segfault (nodejs/node#46777).
    # #25 does two things:
    #   1. node-host's loader turns V8 fast API calls off
    #      (`--no-turbo-fast-api-calls`) before any module is compiled.
    #   2. The driver now runs under a crash guard that turns any later
    #      signal death into a `RuntimeCrashed:` line on stderr.
    # The diff from 9e9ba381fd is node-host/src/loader.ts, the two replay/tools
    # files, verification/ and docs. `replay/package*.json`, `ct-writer/` and
    # `pins.json` are byte-identical, so `avmRuntimeNpmDepsHash` and the writer
    # are unchanged. The committed fixtures replay through
    # `aztec-avm-runtime-historical` and are not touched.
    #
    # MOVED 2026-11-13 TO 9e9ba381fd, AND THE HAZARD WAS MEASURED BEFORE MOVING.
    # `238a3a5b` carries the ct-writer's `ct_source_step` but NOT
    # `discoverContractsFromSeed`, so a follower on it aborts with
    # `maybe_instance.has_value()` on any transaction that calls a contract it did
    # not declare — 2 of the 8 first-in-block testnet transactions with retained
    # bodies do exactly that.
    #
    # WHY MOVING IT IS SAFE FOR THE 42 COMMITTED AZTEC FIXTURES, which replay from
    # committed RPC TRANSCRIPTS rather than from a chain: discovery issues
    # `getContract` calls those transcripts do not contain, and until
    # metacraft-labs/aztec-avm-runtime#22 that was a `FixtureMiss` — the exact
    # invalidation `settled_transaction.ts` records for `pinToSettlingBlock`. #22
    # makes a source that cannot answer discovery mean "nothing discovered", with
    # the reason on the round, so an old recording stays playable. Verified on a
    # fixture that reproduces: 14/14 matched, same rounds, same seed, same 58
    # instructions, before and after.
    #
    # `238a3a5b` is an ANCESTOR of 9e9ba381fd, and 9e9ba381fd is an ancestor of
    # 6c28eb93, so both moves are linear.
    # A move of this pin is reviewed together with src/blocktracer/verify/container_scan.nim,
    # which reads what this recorder writes.
    aztec-avm-runtime = {
      url = "github:metacraft-labs/aztec-avm-runtime/44341aef94c6822ddf298ab9ab5eb399b05c7210";
      flake = false;
    };
    # THE HISTORICAL RUNTIME, AND IT IS PINNED SEPARATELY BECAUSE THE WIRE FORMAT
    # CHANGED UNDER THE FIXTURES RATHER THAN BECAUSE ANYONE WANTS TWO PINS.
    #
    # `fixtures/chain-inputs/aztec/` holds 41 immutable JSON-RPC transcripts of
    # transactions on rollups `1821665230` and `4248422647`, captured from node
    # 5.2.0 archive nodes (its README records the restoration settings). They are
    # inputs to execution, replayed offline through the runtime's own upstream
    # response schemas — so the schemas have to be the ones that WROTE them.
    #
    # v6's `BlockHeader` consumes four bytes fewer than v5's before
    # `state.l1ToL2MessageTree`, which is provable from a transcript without
    # running anything: the recorded v5 `l1ToL2MessageTree.root` is
    # `0x28f3d860438bb323…ce3a938` with `nextAvailableLeafIndex` 64733184 =
    # `0x03DBB800`, and the value v6 dies on is `0x438bb323…ce3a938` + `03dbb800`
    # — v5's root shifted left four bytes with v5's own leaf index dragged in as
    # the tail, landing above the BN254 modulus. Every replay reads a prestate
    # header, so under v6 ALL 41 transcripts are unreplayable, and no choice of
    # single pin fixes that.
    #
    # Retiring them was considered and rejected on a measurement, not a
    # preference. Of 962 transactions across the three Aztec fixture chains,
    # exactly TWO carry source bundles, and the live chains cannot replace them:
    # of 23 contract classes the testnet explorer knows, ZERO publish a
    # `sourceCodeUrl`, only three are even named, and all three of those are
    # protocol contracts that `@aztec-labs/protocol-contracts` already ships
    # offline. Deleting the corpus would cost the only two Aztec source-level
    # subjects that exist and gain nothing.
    #
    # This pin is therefore load-bearing for the HISTORICAL corpus only. It is
    # the same shape as `fixtureAvm` below, which already pins the v5-era
    # `avm.wasm` for exactly this reason; the follower's own runtime is the one
    # above and must stay on v6, because both live networks are node 6.0.0.
    aztec-avm-runtime-historical = {
      url = "github:metacraft-labs/aztec-avm-runtime/238a3a5b9fe9346868cc7fab84a8aa54513287dd";
      flake = false;
    };
    noir-fixture-recorder = {
      url = "github:metacraft-labs/noir/b048e84842cc3ba55568ba7b4354a0c73709c9cc";
      flake = false;
    };
    codetracer-trace-format = {
      url = "github:metacraft-labs/codetracer-trace-format/3fada0b03c3d1a0cbc7c35f278aa639028d702c5";
      flake = false;
    };
    aztec-trace-format-nim = {
      url = "github:metacraft-labs/codetracer-trace-format-nim/051efd22b00ec3b88676fb07755a65c5a4ca8fde";
      flake = false;
    };

    # ── THE WRITER'S OWN NIM DEPENDENCIES ───────────────────────────────────
    #
    # `codetracer_trace_format.nimble` requires `stew` and `results`, and `stew`
    # transitively requires `unittest2`. `ct-writer/build.rs` passes exactly one
    # `-p:` — the writer's own `src` — so until CCP-7 those three were resolved
    # from whatever the building machine happened to have. In a sandbox it has
    # none, and the build died at `cannot open file: results` with the compiler
    # unable to say whose dependency it was.
    #
    # THE REVISIONS ARE NOT A FREE CHOICE EITHER. They are the ones
    # `codetracer-trace-format-nim`'s OWN `flake.lock` pins at the revision
    # above, read out of it rather than picked: that repository's flake declares
    # the same three inputs and describes the `--path:` list built from them as
    # what makes the `requires` importable "from a bare `nim c` (the package
    # build below, and the FFI static lib the Rust sibling's build.rs
    # compiles)". So this is that list, reconstructed here because the input is
    # consumed as a source tree and its outputs are not available.
    #
    # Moving the writer pin above means re-reading these three out of its lock.
    nim-stew = {
      url = "github:status-im/nim-stew/1a5d0b99209f50ff055d9b5216849ba0365f8cf5";
      flake = false;
    };
    nim-results = {
      url = "github:arnetheduck/nim-results/b319652e98a198fa881ca70a76754c2dd6f09804";
      flake = false;
    };
    nim-unittest2 = {
      url = "github:status-im/nim-unittest2/92e1c13dcfb6d7e4ea6fb624fe9cc31e3dc76813";
      flake = false;
    };

    # ── Chain two: the Ethereum recorder and the writer it links ──────────────
    # tools/chain/nix/eth.nix says why each pin is where it is. The writer writes
    # `meta.dat` 7, because the engine this site pins reads 7 only. Move it with
    # client/hydrate/engine-pin.txt, never ahead of it.
    codetracer-evm-recorder = {
      url = "github:metacraft-labs/codetracer-evm-recorder/dc516fdab3933bcdef877c51a44b0718fbcc1198";
      flake = false;
    };
    evm-trace-format = {
      url = "github:metacraft-labs/codetracer-trace-format/c8e57b1f21b1c4e82db5e14ab70fd16ecf217ce0";
      flake = false;
    };
    # A SOURCE input, not its flake: that flake's toolchain input brings ~100 lock
    # nodes (nixos-modules, home-manager, ethereum-nix, …) to build one archive and
    # one binary. eth.nix runs the same two builds, through the writer's own
    # `build_ffi.nims`, against its three Nim dependencies at the revisions the
    # writer's flake.lock records at this pin.
    # THE PIN MOVES WITH THE ENGINE, AND IT IS NOT A STYLE RULE. The engine
    # pinned at `client/hydrate/engine-pin.txt` decides which `meta.dat` version
    # this writer may emit; a writer ahead of it publishes containers this
    # site's own reader cannot open, and one behind it does the same.
    #
    # MOVED 2026-10-28, 7b8b587c72 -> e15374866, together with the engine.
    # The engine pin moved to codetracer `cloud` c0408ecad, which accepts
    # container {5,6} and `meta.dat` [7] ONLY, so the old ceiling (`meta.dat` 6)
    # became a floor this writer was below. Read at the place that decides it:
    #
    #     e15374866  src/codetracer_trace_writer/meta_dat.nim  MetaDatVersion = 7
    #
    # e15374866 rather than the engine's own lock (ccc4ba4e, which also writes
    # 7): it is ccc4ba4e plus d1d8e98, the reader fix that routes a compact
    # container with whole-file compression to the right reader, and this input
    # also builds the `ct-print` the fixture recipes use (`CT_FIXTURE_PRINT`).
    # Its flake.lock pins the same three Nim dependencies as before.
    #
    # The history this replaced, kept because it is how the ceiling was found:
    #
    # Two branches pinned this input independently and a merge brought both
    # spellings into one file, which Nix refuses as a duplicate attribute —
    # that is how the pair was noticed rather than one silently winning. The
    # revisions were then compared at the only place that decides it:
    #
    #     051efd22b0  src/codetracer_trace_writer/meta_dat.nim  MetaDatVersion = 6
    #     7b8b587c72  src/codetracer_trace_writer/meta_dat.nim  MetaDatVersion = 6
    #
    # Both were inside the then ceiling, so the newer one was taken.
    codetracer-trace-format-nim = {
      url = "github:metacraft-labs/codetracer-trace-format-nim/e15374866665556eae3eeecd34e6add476c98cb0";
      flake = false;
    };
    # ── Chain three: the Flow recorder and its trace-format siblings ──────────
    # tools/chain/nix/flow.nix says why each pin is where it is. The writer is
    # the `codetracer-trace-format-nim` input above, shared with chain two.
    codetracer-flow-recorder = {
      url = "github:metacraft-labs/codetracer-flow-recorder/229654be23faa0a667d136b72642b35382a9f54c";
      flake = false;
    };
    flow-trace-format = {
      url = "github:metacraft-labs/codetracer-trace-format/3fada0b03c3d1a0cbc7c35f278aa639028d702c5";
      flake = false;
    };
    # ── Solana: the SBF recorder (tools/chain/nix/sol.nix says why) ────────────
    # Its trace-format path dependencies are `sol-trace-format`, at exactly the
    # revision this recorder's repro.lock names (afa4dde since recorder 44628b6).
    codetracer-solana-recorder = {
      url = "github:metacraft-labs/codetracer-solana-recorder/ef52f8ed6a77df5d3efb9cdcdd385cf170e34a6e";
      flake = false;
    };
    sol-trace-format = {
      url = "github:metacraft-labs/codetracer-trace-format/afa4dde4156c168bec73711c8002418345fa249b";
      flake = false;
    };
    # ── Sui: the Move recorder (tools/chain/nix/sui.nix says why) ─────────────
    # Its trace-format path dependencies are `flow-trace-format` above, whose
    # revision is exactly the one this recorder's repro.lock names.
    codetracer-move-recorder = {
      url = "github:metacraft-labs/codetracer-move-recorder/6f27c33004012eb9d57bfa9f649a0486697ccf83";
      flake = false;
    };
    # ── Aptos: the fork's CLI, its toolchain, and the recorder's Aptos path ───
    # tools/chain/nix/aptos.nix says why each pin is where it is. On x86_64-linux
    # `produced-captures` and the `journeys-aptos` CI job reach them; see the note there.
    #
    # The value tracer on mainnet's aptos-node v1.49.8: metacraft-labs/aptos-core,
    # branch `codetracer/value-tracing-aptos-node-v1.49.8`.
    aptos-core = {
      url = "github:metacraft-labs/aptos-core/988a7e9288ca4f3b445e3c281872b03877f45485";
      flake = false;
    };
    # Rust 1.94.1, which the fork's `rust-toolchain.toml` names. Only the Aptos
    # derivations use it.
    rust-overlay = {
      url = "github:oxalica/rust-overlay/fb3eee9d296214ebbcc53921f34e80bb4166e859";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # The Move recorder at a revision with `aptos-replay`. A separate input from
    # Sui's above, so moving it does not move Sui's produced tree.
    codetracer-move-recorder-aptos = {
      url = "github:metacraft-labs/codetracer-move-recorder/fed70f3decfec450efee9a42a970fb1e7ac78f1e";
      flake = false;
    };
    # Its Cargo path dependencies, at the revision that recorder revision's
    # `repro.lock` names.
    aptos-trace-format = {
      url = "github:metacraft-labs/codetracer-trace-format/327d41aaa69520ce5a1ccc5daea6e73397757dfa";
      flake = false;
    };
    # ── Starknet: the Cairo recorder (and the transcript it commits) ──────────
    # tools/chain/nix/starknet.nix says why each pin is where it is. The writer is
    # the `codetracer-trace-format-nim` input above, shared with chains two and three.
    codetracer-cairo-recorder = {
      url = "github:metacraft-labs/codetracer-cairo-recorder/769c7223505747a9228af5305d00bf30929cb7e5";
      flake = false;
    };
    cairo-trace-format = {
      url = "github:metacraft-labs/codetracer-trace-format/3fada0b03c3d1a0cbc7c35f278aa639028d702c5";
      flake = false;
    };
    # (`nim-stew`, `nim-results` and `nim-unittest2` are declared once, above,
    # with the note on where their revisions are read from. Both branches added
    # them at the SAME three revisions; the duplicate copy that stood here was
    # removed rather than either set being re-pinned.)
  };

  outputs = { self, nixpkgs, nixpkgs-node, flake-utils, isonim, nim-everywhere, isonim-tui, codetracer-design-system, metacraft-github-actions
            , aztec-avm-runtime, aztec-avm-runtime-historical
            , codetracer-trace-format, aztec-trace-format-nim, noir-fixture-recorder
            , codetracer-evm-recorder, evm-trace-format, codetracer-trace-format-nim
            , codetracer-flow-recorder, flow-trace-format
            , codetracer-solana-recorder, sol-trace-format
            , codetracer-move-recorder
            , aptos-core, rust-overlay, codetracer-move-recorder-aptos, aptos-trace-format
            , codetracer-cairo-recorder, cairo-trace-format
            , nim-stew, nim-results, nim-unittest2 }:
    let
      # The organisation's CodeTracer pin (the `metacraft-github-actions` input):
      # `src` is the Embed SDK tree, `rev` the revision it is.
      codetracerPin = import ./nix/codetracer-pin.nix metacraft-github-actions.pins;
      codetracer = codetracerPin.src;
    in
    {
      # What `ci/codetracer-ref.sh` reads outside a dev shell. Evaluating it
      # fetches the pin set only, not the CodeTracer tree.
      lib.codetracerPin = { inherit (codetracerPin) owner repo rev narHash; };
    }
    // flake-utils.lib.eachDefaultSystem (system:
      let
        # Replaced as attributes and not by an overlay: an overlay's brotli would rebuild
        # everything that links it. curl and git link brotli, wrangler carries a Node, and
        # curl's dev output puts the brotli it was built with on a shell's PATH. What
        # `callPackage` fills in by itself still comes from `nixpkgs`, so a package that
        # needs one of these at run time is handed it by name.
        nodePkgs = import nixpkgs-node { inherit system; };
        pkgs = import nixpkgs { inherit system; } // {
          inherit (nodePkgs) nodejs_22 nodejs_24 brotli curl git wrangler;
        };

        fixtureRecorder = import "${noir-fixture-recorder}/nix/fixture-recorder.nix" { inherit pkgs; };
        fixtureContainerTools = import ./tools/fixtures/compact-container.nix {
          inherit pkgs;
          traceFormatNim = codetracer-trace-format-nim;
          nimDeps = [ nim-stew nim-results nim-unittest2 ];
        };
        # ── THE 5.3.0-NIGHTLY PROTOCOL CONTRACTS RELEASE, FOR THE TESTS (SEC-962) ──
        #
        # The suites that re-derive FeeJuice from `@aztec/protocol-contracts@
        # 5.3.0-nightly.20260819` read its tarball from $BT_PROTOCOL_CONTRACTS_53_TGZ,
        # which every dev shell below exports, and from nowhere else: no store scan,
        # no registry fetch, so a test never touches the network. Without the
        # variable they fail and say how to get it.
        #
        # ONE SOURCE OF TRUTH. The URL and the sha512 integrity are read from
        # tools/chain/private-path-allowlist.json, the entry that already cites this
        # release, so nothing is retyped here. Evaluation also refuses unless
        # tools/chain/source-display.json lists the same name, version and
        # integrity, so the two citations cannot drift apart unnoticed.
        protocolContracts53 =
          let
            name = "@aztec/protocol-contracts";
            version = "5.3.0-nightly.20260819";
            allowlist = builtins.fromJSON (builtins.readFile ./tools/chain/private-path-allowlist.json);
            cited = builtins.filter (e: e.release.package == name && e.release.version == version)
              allowlist.entries;
            release = (builtins.head cited).release;
            display = builtins.fromJSON (builtins.readFile ./tools/chain/source-display.json);
            listed = builtins.filter
              (r: r.name == name && r.version == version && r.integrity == release.integrity)
              display.releases;
          in
          assert pkgs.lib.assertMsg (builtins.length cited == 1)
            "private-path-allowlist.json must cite ${name}@${version} exactly once";
          assert pkgs.lib.assertMsg (builtins.length listed == 1)
            "source-display.json must list ${name}@${version} with the integrity private-path-allowlist.json cites";
          pkgs.fetchurl {
            name = "protocol-contracts-${version}.tgz";
            url = release.tarball;
            hash = release.integrity;
          };
        # ── THE 6.0.0 PROTOCOL CONTRACTS RELEASE, FOR THE ALLOW-LIST PROOF ──
        #
        # `@aztec-labs/protocol-contracts@6.0.0` is the release the allow-list's
        # FeeJuice and ContractInstanceRegistry 6.0.0 entries cite. The served-tree
        # selftest proves each entry's paths are exactly its artifact's absolute
        # file_map paths, reading the tarball from $BT_AZTEC_LABS_PROTOCOL_CONTRACTS_600_TGZ
        # and from nowhere else, so that proof never touches the network.
        #
        # ONE SOURCE OF TRUTH, as above: URL and integrity are read from the
        # allow-list, and every entry citing this release must cite the same tarball
        # and integrity.
        protocolContracts600 =
          let
            name = "@aztec-labs/protocol-contracts";
            version = "6.0.0";
            allowlist = builtins.fromJSON (builtins.readFile ./tools/chain/private-path-allowlist.json);
            cited = builtins.filter (e: e.release.package == name && e.release.version == version)
              allowlist.entries;
            release = (builtins.head cited).release;
            same = builtins.all (e: e.release.tarball == release.tarball && e.release.integrity == release.integrity) cited;
          in
          assert pkgs.lib.assertMsg (builtins.length cited >= 1)
            "private-path-allowlist.json must cite ${name}@${version}";
          assert pkgs.lib.assertMsg same
            "every private-path-allowlist.json entry citing ${name}@${version} must cite one tarball and integrity";
          pkgs.fetchurl {
            name = "aztec-labs-protocol-contracts-${version}.tgz";
            url = release.tarball;
            hash = release.integrity;
          };

        fixtureAvm = pkgs.fetchurl {
          name = "blocktracer-fixture-avm.wasm";
          url = "https://github.com/metacraft-labs/aztec-avm-runtime/releases/download/avm-wasm-41af520a/avm.wasm";
          hash = "sha256-Qa9SCnKTmv/dnMEof41hpY4hbhJqEffIJMrcw+S5Bac=";
        };
        fixtureEnv = {
          NARGO = "${fixtureRecorder}/bin/nargo";
          CT_AZTEC_NODE = "${pkgs.nodejs_24}/bin/node";
          # THE HISTORICAL RUNTIME, NOT `chain.avmRuntime`. Preparation replays
          # the 41 v5-era transcripts offline through the runtime's upstream
          # response schemas, and v6's schemas cannot read what v5 wrote — the
          # four-byte `BlockHeader` shift is spelled out at the
          # `aztec-avm-runtime-historical` input. The follower stays on v6.
          #
          # This is the same reasoning as `CT_AZTEC_AVM_WASM` below, which has
          # pinned the v5-era module all along.
          CT_AZTEC_RUNTIME = chainHistorical.avmRuntime;
          CT_AZTEC_WRITER_WASM = "${chain.ctWriterWasm}/lib/aztec_ct_writer.wasm";
          CT_AZTEC_AVM_WASM = fixtureAvm;
          CT_COMPACT_CONTAINER = "${fixtureContainerTools}/bin/compact-container";
          CT_META_DAT_V7 = "${fixtureContainerTools}/bin/meta-dat-v7";
          CT_FIXTURE_PRINT = "${fixtureContainerTools}/bin/ct-print";
        };
        fixtureRecordings = pkgs.runCommand "blocktracer-fixture-recordings" (fixtureEnv // {
          nativeBuildInputs = [ pkgs.nodejs_24 ];
        }) ''
          export HOME=$TMPDIR
          cp -r ${./.} source
          chmod -R u+w source
          cd source
          # SEC-958: before recording what the site publishes, prove a recording carries nothing
          # from the environment that made it (a planted canary, a real nargo recording, and a
          # mutant that must leak it). Producers run with PATH, HOME and TMPDIR only.
          node tools/fixtures/recorder-env-canary-selftest.mjs
          node tools/fixtures/prepare-recordings.mjs --force
          mkdir -p $out
          node --input-type=module - "$out" <<'JS'
          import { readFileSync, mkdirSync, copyFileSync } from 'node:fs';
          import { dirname, join } from 'node:path';
          const inventory = JSON.parse(readFileSync('tools/fixtures/recordings.json', 'utf8'));
          for (const row of inventory.recordings) {
            const target = join(process.argv[2], row.output);
            mkdirSync(dirname(target), { recursive: true });
            copyFileSync(row.output, target);
          }
          JS
        '';

        # isonim + nim-everywhere + the design system from the pinned flake
        # inputs. client/src/config.nims adds isonim + nim-everywhere (+ "/src")
        # to the Nim search path; tokens.nim reads the design system from
        # DESIGN_SYSTEM_SRC. So a build is hermetic inside `nix develop` without
        # any sibling checkout. Shared by every dev shell below (mkShell turns
        # these into env vars).
        srcEnv = fixtureEnv // {
          ISONIM_SRC = isonim;
          NIM_EVERYWHERE_SRC = nim-everywhere;
          ISONIM_TUI_SRC = isonim-tui;
          DESIGN_SYSTEM_SRC = codetracer-design-system;
          # The Embed SDK, for `just hydrate` and for the cross-repo suites
          # (`just debug-panes`, `just sdk-test-embed`, `just viewmodel-seam`),
          # every one of which resolves $CODETRACER_SRC before falling back to
          # a ../codetracer sibling.
          CODETRACER_SRC = codetracer;
          # Its revision, from the same pin. `ci/codetracer-ref.sh` returns this
          # when it is set, so the vendor gates and the hydration build compare
          # against the tree they were handed without evaluating the flake again.
          CODETRACER_REF = codetracerPin.rev;

          # ── THE CTFS WRITER'S NIM SOURCE, FOR TOOLS THAT LINK IT ──────────
          #
          # `tools/chain/compact_container.nim` imports `codetracer_ctfs` and
          # `codetracer_trace_writer` to apply `ctfs-container.md` §1e. Those
          # are not vendored here and not on any default Nim path, so without
          # these a recipe that builds it fails with `cannot open file:
          # codetracer_ctfs/types` — measured, on the first run of
          # `just ct-compact-check`.
          #
          # This library converts the container profile without changing its
          # recorded members. Aztec retains its own exact writer input above.
          CT_TRACE_FORMAT_NIM_SRC = codetracer-trace-format-nim;
          # Its `.nimble` requires, in the order that repository's own flake
          # lists them. Colon-joined because that is the shape
          # `ct-writer/build.rs` reads, and the same string serves both.
          CT_NIM_EXTRA_PATHS =
            builtins.concatStringsSep ":" [ nim-stew nim-results nim-unittest2 ];
          # The pinned release tarball the SEC-962 suites re-derive FeeJuice from
          # (`protocolContracts53` above). The only place a test reads it from.
          BT_PROTOCOL_CONTRACTS_53_TGZ = "${protocolContracts53}";
          # The 6.0.0 release the allow-list's 6.0.0 entries cite (`protocolContracts600`).
          BT_AZTEC_LABS_PROTOCOL_CONTRACTS_600_TGZ = "${protocolContracts600}";
        } // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          # ── THE SUI COMPILER'S SANDBOX ────────────────────────────────────
          #
          # `tools/chain/sui-source-verify.mjs` starts `sui move build` inside
          # bubblewrap (`lib/sui-verify.mjs`, `sandboxIsolation`), and finds
          # bubblewrap by this ABSOLUTE path, never through PATH: a `bwrap`
          # earlier on PATH would otherwise decide what the compiler can reach.
          # The same nixpkgs bubblewrap `devShells.ci` carries below, so one
          # pin; Linux only, for the reason given there (nixpkgs does not
          # evaluate bubblewrap on darwin, and the sandbox needs Linux
          # namespaces anyway, so a darwin run is refused, not skipped).
          SUI_SANDBOX_BWRAP = "${pkgs.bubblewrap}/bin/bwrap";
        };

        # CI dev shell — the execution environment CI runs project commands in
        # (`nix develop .#ci --command <cmd>`): the build toolchain PLUS wrangler
        # for the Cloudflare Pages deploy. We do NOT preinstall software on the
        # runners; the flake defines the environment, and the deploy command runs
        # inside it (wrangler pinned by flake.lock). Kept minimal on purpose.
        ci = pkgs.mkShell (srcEnv // {
          # `nodejs` is here because the DEPLOY runs a node guard over the bytes
          # it is about to upload (`tools/deploy/check-assets.mjs`): every
          # same-origin asset a published page names must resolve to a non-empty
          # file, and a publish carrying traces must have some page name one.
          # That check has to run in the deploy job, on the staged tree, which is
          # this shell — the Nim suites and the design gate grade the RENDERED
          # MARKUP and cannot see the file tree beside it.
          # `followerNodejs` and NOT a second `pkgs.nodejs_22` spelling: the
          # devshell node and the node the chain follower runs on are now one
          # pin, so they cannot drift apart again.
          #
          # `python3` CARRIES pyyaml, and that is not a convenience. Steps 3, 4
          # and 5 of `ci/test/ci-coverage.sh` parse the workflow YAML with
          # `python3 -c "import yaml"`, and they are written to REFUSE rather
          # than to skip when the parse cannot happen — "could not read
          # deploy.yml's push branches — step 3 would be vacuous" is a FAILURE,
          # because an instrument that could not be read is not an instrument
          # that said yes. That is the right behaviour and it is also why the
          # gate could not reach a verdict in this shell: `pkgs.python3` has no
          # pyyaml, while the `ubuntu-latest` runner that job uses has it
          # preinstalled. So the gate was green in CI and structurally red
          # locally, for a reason that had nothing to do with its subject — and
          # local testing is the operative gate here. The environments now agree.
          #
          # `bubblewrap` is here for the same reason, one gate over:
          # `ci/test/conformance-kit-sandbox.sh` proves the recorder conformance
          # kit reaches a verdict with no toolchain, no checkout and no network,
          # and it CONSTRUCTS all three absences rather than asserting them —
          # an empty tmpfs over the checkout, a network namespace with only
          # loopback, and a PATH holding nothing but the kit's own bin. Absent
          # `bwrap` it REFUSES rather than skipping, because a claim about three
          # absences that were never made is not a measurement. Pinned here so
          # the gate does not depend on a registry fetch at run time.
          #
          # It is LINUX-ONLY, and the guard below is not a convenience. The
          # three absences the gate constructs are namespaces, which darwin
          # does not have, so nixpkgs marks `bubblewrap` unsupported there and
          # REFUSES TO EVALUATE it. Unguarded, that refusal is not confined to
          # the gate: it is an evaluation error in `devShells.ci`, and
          # `devShells.default` takes `inputsFrom = [ ci ]`, so BOTH shells
          # stop instantiating and no macOS checkout can open either one.
          # Measured on 2026-09-30 against `origin/dev`: a package one gate
          # needs had taken the whole shell down on one platform. The gate
          # itself is unaffected — it runs on linux in CI, and on darwin it
          # refuses for absent `bwrap`, which is the honest answer, not a skip.
          buildInputs = (with pkgs; [
            nim
            nimble
            just
            (python3.withPackages (ps: [ ps.pyyaml ]))
            wrangler
            # `blocktracer-verify-published`'s HTTP backend shells out to curl
            # (verify/source.nim's header says why: TLS through `std/httpclient`
            # needs `-d:ssl` and a dynamically-resolved libssl, which is how a
            # tool comes to work only on the machine that built it). Its suite
            # drives that backend against an in-process fixture, so the suite
            # needs curl too — DECLARED rather than inherited from whatever the
            # runner happens to have on PATH.
            curl
            # `publish/encoding.nim` shells out to `brotli` for the one thing it
            # does: pre-compressing a published container so the object at rest
            # carries its own `Content-Encoding` and the browser's transparent
            # decompression is the only decompressor in the path (CCP-6). There
            # is no brotli binding in Nim here, and adding a C dependency would
            # put one into three released kit binaries a recorder team must be
            # able to run without a toolchain — so it is a subprocess, the same
            # way `aws` and `curl` above are.
            #
            # DECLARED rather than inherited, for the reason the curl entry
            # gives: a tool resolved from whatever a runner happens to carry is
            # a gate that measures the runner. Its ABSENCE is handled rather
            # than assumed — `encodeContainer` refuses to publish and
            # `decodeContainer` reports NOT MEASURED with the reason — so a host
            # without it degrades to a named gap and never to a silent pass.
            brotli
            # `aws`, which the brotli entry above already says is declared here
            # "the same way `aws` and `curl` above are" — and it WAS NOT. The
            # sentence described an entry nobody had added, and the gap surfaced
            # as `aws: command not found` with exit 127 in `publish-r2.yml`'s
            # "Stage the live bucket's data plane" on run 38269686081, after
            # four correct R2 credentials had already been handed to the step.
            # A credential check that passes and then cannot run the tool is the
            # worst-shaped failure available: it reads as a secrets problem.
            #
            # Two consumers, both subprocesses rather than SDK calls:
            # `publish/objectstore.nim`'s `S3ObjectStore.putMany` (`aws s3 cp
            # --recursive`, one call per Content-Encoding — see
            # `contract/container_encoding.nim`) and `publish-r2.yml`'s own
            # `aws s3 sync` of the live bucket's `d/ idx/ t/ src/` prefixes.
            awscli2
            # `ci/test/verify-published-readonly.sh:74` strips double-quoted
            # strings with `perl -pe` and says why in its own comment: "`perl`
            # and not `sed`: BSD sed has no non-greedy match and this needs
            # one." It was invoked bare, which worked on darwin — where
            # `/usr/bin/perl` leaks through — and failed on the NixOS runners
            # with `perl: command not found`. Publish run 38366603048 died
            # there, AFTER a successful publish, so the publish was reported as
            # a failed run.
            #
            # Third tool in this file with the same story: `curl` and `brotli`
            # are declared a few lines up for it, `awscli2` was declared above
            # after the same 127, and `cmp` was routed through this shell for
            # the same reason in the pointer-pin step. The pattern is "a tool a
            # script reaches for is a tool this file must name".
            perl
            # `git` is DECLARED for the Sui source tooling's egress sandbox
            # (`tools/chain/lib/egress-proxy.mjs`): its git transfers run
            # inside bubblewrap with only git's own Nix runtime closure bound
            # in, so the git on PATH must be a Nix store path, and a git the
            # runner happens to carry outside the store is refused, which is
            # what `sui-producer-selftest.mjs`'s sandboxed git arms would then
            # report rather than measure.
            git
          ] ++ lib.optionals stdenv.hostPlatform.isLinux [
            bubblewrap
          ]) ++ [ followerNodejs ];
        });

        # VD.0 — the PINNED CAPTURE ENVIRONMENT. Browser build, fontconfig set
        # and renderer flags fixed, so the tier-1 exact-hash canary measures the
        # product rather than the runner. See tools/capture/capture-env.nix for
        # what is pinned and — just as important — the one thing it cannot pin
        # (darwin's compositor).
        captureEnv = pkgs.callPackage ./tools/capture/capture-env.nix { };

        # ── The chain follower ────────────────────────────────────────────
        #
        # ONE `nodejs` binding, used by the devshells below, by the follower
        # package, and — through `packages.chain-follower-nodejs` — by the
        # infra module's `nodePackage` option. The whole reason this exists as
        # a binding rather than three occurrences of `pkgs.nodejs_22` is that
        # the follower's runtime node and the devshell's node had disagreed,
        # unnoticed, for the entire life of the tool. tools/chain/nix records
        # the measurement that settled which version is right.
        followerNodejs = pkgs.nodejs_22;

        # The packaged exporter, run as the follower runs it, writes the bundle the
        # whole-site build publishes: a pack's `/_a/*.js` is byte for byte
        # `packages.hydration-bundle`. The data directory is empty, so the run ends
        # there or soon after; the bundle is written before the first route is read, and
        # the file is what is compared. Without the wrapper's option no file is written.
        staticExportBundleCheck = ''
          mkdir -p bundle-check/data
          echo '{"chain": "none"}' > bundle-check/m.json
          $out/bin/static-export --routes-affected-by bundle-check/m.json \
            --data bundle-check/data --out bundle-check/pack > bundle-check/log 2>&1 || true
          packed=$(find bundle-check/pack/_a bundle-check/pack.partial/_a -maxdepth 1 -name '*.js' 2>/dev/null || true)
          test -n "$packed" || { cat bundle-check/log; echo "static-export wrote no hydration bundle"; exit 1; }
          cmp "$packed" ${self.packages.${system}.hydration-bundle}/hydrate.js
          worker=$(find bundle-check -path '*/_a/*/worker.js')
          test -n "$worker" || { cat bundle-check/log; echo "static-export wrote no replay engine"; exit 1; }
          diff -r "$(dirname "$worker")" ${self.packages.${system}.replay-engine}
        '';

        chain = pkgs.callPackage ./tools/chain/nix {
          nodejs = followerNodejs;
          # The follower ships this git, whose curl unpacks brotli answers: the same raise.
          inherit (pkgs) git;
          blocktracerSrc = ./.;
          avmRuntimeSrc = aztec-avm-runtime;
          avmRuntimeRev = aztec-avm-runtime.rev;
          # `9e9ba381fd` — the v6 lock pair, and v6's three-way scope split.
          # The same lock at `6c28eb93` and at `abd5aade`: their replay/package*.json are byte-identical.
          # MOVED at `0afa496b`: the root package also lists `@aztec-labs/constants`. The package
          # was already locked as a transitive dependency, so the tarballs are the same ones, but
          # the fetcher's output carries `package-lock.json` itself, so the hash moves with any
          # edit to that file. Taken from the fetcher run over the pinned lock
          # (`nix build --rebuild .#chain-runtime.npmDeps`, "got:").
          # MOVED at `44341aef`: the lock adds the class recomputation's release stdlib
          # (`@aztec/stdlib` and `@aztec/foundation` 5.3.0-nightly.20260819, with their own
          # `@aztec/bb.js`). The value is the one the runtime's own `nix/replay-node-modules.nix`
          # records for the same two files, and the fetcher here reproduces it.
          avmRuntimeNpmDepsHash = "sha256-GXdTNVX+GXfnCgrYGu1Sq2n4/8DJU/mOShau5UO64t0=";
          avmRuntimeRequiredPackages = [
            "@aztec-labs/stdlib" "@aztec-foundation/bb.js"
            # The recomputation's release stdlib, under the `@aztec/*` names (since `44341aef`):
            # both DIRECT dependencies. Its `@aztec/bb.js` is transitive, so it is not asserted
            # here (that would assert npm's hoisting); the strip below fails loudly without it.
            "@aztec/stdlib" "@aztec/foundation"
          ];
          # EVERY bb.js this revision installs, each of which ships prebuilt x86-64 binaries:
          # v6 keeps bb.js under `@aztec-foundation/`, and from `44341aef` the recomputation's
          # release brings `@aztec/bb.js` 5.3 with its own `bb`, `nodejs_module.node` and
          # `aztec-wsdb`. The strip in `tools/chain/nix` empties each, and its scan then fails
          # the build if ANY bb.js package anywhere in the tree still holds a native object.
          avmRuntimeBbNativeDirs = [
            "@aztec-foundation/bb.js/build/amd64-linux"
            "@aztec/bb.js/build/amd64-linux"
          ];
          # THE 5.x ARTIFACT LOADER (SEC-962): `orchestration/`'s install, which the runtime's
          # `artifactLoaders` reads the 5.x stdlib from. The hash of the fetcher run over the pinned
          # `orchestration/package{,-lock}.json` (`nix build .#chain-runtime.orchestrationNpmDeps`,
          # "got:"); it moves with that lock.
          avmRuntimeOrchestrationNpmDepsHash = "sha256-CNO2yDUBg1XNmfWHdv0UIWRUkFGPUXD2il2v1UfkLO0=";
          # The releases the runtime pins as fixed-output fetches, built from the pinned source
          # by the runtime's own `nix/pinned-release-fetches.nix` (its flake exposes the same
          # derivation as `packages.<system>.pinned-release-fetches`).
          avmRuntimePinnedReleaseFetches =
            pkgs.callPackage "${aztec-avm-runtime}/nix/pinned-release-fetches.nix" { };
          traceFormatSrc = codetracer-trace-format;
          traceFormatRev = codetracer-trace-format.rev;
          traceFormatNimSrc = aztec-trace-format-nim;
          traceFormatNimRev = aztec-trace-format-nim.rev;
          traceFormatNimDeps = [ nim-stew nim-results nim-unittest2 ];
        };

        # The same tooling built against the HISTORICAL runtime pin. Only
        # `.avmRuntime` is ever used from it — by `fixtureEnv` above, to replay
        # the v5-era transcripts in `fixtures/chain-inputs/aztec/`. Everything
        # the follower and the published packages use comes from `chain`, so
        # nothing in this attrset reaches a deployed host or a release.
        #
        # Instantiating the file twice is cheap: Nix only forces the attributes
        # someone demands, and the single demanded one is a source + npm install.
        chainHistorical = pkgs.callPackage ./tools/chain/nix {
          nodejs = followerNodejs;
          blocktracerSrc = ./.;
          avmRuntimeSrc = aztec-avm-runtime-historical;
          avmRuntimeRev = aztec-avm-runtime-historical.rev;
          # `238a3a5b9f` — the v5 lock pair, which is a DIFFERENT tree of
          # tarballs from the v6 one above and so a different hash.
          avmRuntimeNpmDepsHash = "sha256-LL2KQXpO0qBLiGK5yeiISoHyLdNJnANHFOYDwUf5I1A=";
          # AND A DIFFERENT VOCABULARY. This revision predates the v6 rename, so
          # it installs `@aztec/*` and has no `@aztec-labs/*` or
          # `@aztec-foundation/*` at all. Asserting the v6 spelling here is what
          # broke `.#fixture-recordings` on this branch: the v5 tree was correct
          # and the assertion was not.
          # Both are DIRECT dependencies of `replay/package.json` at this
          # revision. `@aztec/bb.js` is only transitive here and exists by
          # hoisting, so asserting it would be asserting npm's layout rather
          # than this revision's declared dependencies.
          avmRuntimeRequiredPackages = [ "@aztec/stdlib" "@aztec/foundation" ];
          # The historical pin predates the rename, so bb.js is `@aztec/bb.js`.
          # Verified against the published tarball:
          # `@aztec/bb.js@5.3.0-nightly.20260819` ships
          # `build/amd64-linux/{bb,nodejs_module.node,aztec-wsdb}` — three
          # skylake binaries that SIGILL on an x86-64-v2 runner if they survive.
          avmRuntimeBbNativeDirs = [ "@aztec/bb.js/build/amd64-linux" ];
          # Only `.avmRuntime` is used from this instantiation, to replay committed transcripts,
          # never to verify artifacts: no 5.x loader install and no pinned release fetches.
          avmRuntimeOrchestrationNpmDepsHash = null;
          avmRuntimePinnedReleaseFetches = null;
          traceFormatSrc = codetracer-trace-format;
          traceFormatRev = codetracer-trace-format.rev;
          traceFormatNimSrc = aztec-trace-format-nim;
          traceFormatNimRev = aztec-trace-format-nim.rev;
          traceFormatNimDeps = [ nim-stew nim-results nim-unittest2 ];
        };

        eth = pkgs.callPackage ./tools/chain/nix/eth.nix {
          nodejs = followerNodejs;
          recorderSrc = codetracer-evm-recorder;
          recorderRev = codetracer-evm-recorder.rev;
          evmTraceFormatSrc = evm-trace-format;
          writerSrc = codetracer-trace-format-nim;
          writerNimDeps = [ nim-stew nim-results nim-unittest2 ];
          blocktracerRoot = ./.;
        };

        flow = pkgs.callPackage ./tools/chain/nix/flow.nix {
          nodejs = followerNodejs;
          recorderSrc = codetracer-flow-recorder;
          recorderRev = codetracer-flow-recorder.rev;
          flowTraceFormatSrc = flow-trace-format;
          writerSrc = codetracer-trace-format-nim;
          writerNimDeps = [ nim-stew nim-results nim-unittest2 ];
          blocktracerRoot = ./.;
        };

        sol = pkgs.callPackage ./tools/chain/nix/sol.nix {
          nodejs = followerNodejs;
          recorderSrc = codetracer-solana-recorder;
          recorderRev = codetracer-solana-recorder.rev;
          solTraceFormatSrc = sol-trace-format;
          writerSrc = codetracer-trace-format-nim;
          writerNimDeps = [ nim-stew nim-results nim-unittest2 ];
          blocktracerRoot = ./.;
        };

        sui = pkgs.callPackage ./tools/chain/nix/sui.nix {
          nodejs = followerNodejs;
          recorderSrc = codetracer-move-recorder;
          recorderRev = codetracer-move-recorder.rev;
          suiTraceFormatSrc = flow-trace-format;
          writerSrc = codetracer-trace-format-nim;
          writerNimDeps = [ nim-stew nim-results nim-unittest2 ];
          blocktracerRoot = ./.;
        };

        aptos = pkgs.callPackage ./tools/chain/nix/aptos.nix {
          nodejs = followerNodejs;
          rustToolchain = (rust-overlay.lib.mkRustBin { } pkgs).stable."1.94.1".minimal;
          aptosCoreSrc = aptos-core;
          aptosCoreRev = aptos-core.rev;
          recorderSrc = codetracer-move-recorder-aptos;
          recorderRev = codetracer-move-recorder-aptos.rev;
          aptosTraceFormatSrc = aptos-trace-format;
          writerSrc = codetracer-trace-format-nim;
          writerNimDeps = [ nim-stew nim-results nim-unittest2 ];
          blocktracerRoot = ./.;
        };

        starknet = pkgs.callPackage ./tools/chain/nix/starknet.nix {
          nodejs = followerNodejs;
          recorderSrc = codetracer-cairo-recorder;
          recorderRev = codetracer-cairo-recorder.rev;
          cairoTraceFormatSrc = cairo-trace-format;
          writerSrc = codetracer-trace-format-nim;
          writerNimDeps = [ nim-stew nim-results nim-unittest2 ];
          blocktracerRoot = ./.;
        };

        # The body of `devShells.capture` and `devShells.sweep` below, which say what
        # the shell is for. They differ only in the environment they are given.
        captureShell = env: pkgs.mkShell (env // {
          buildInputs = [ captureEnv pkgs.nim pkgs.nimble pkgs.just followerNodejs pkgs.python3
                          pkgs.brotli ];
          shellHook = ''
            echo "blocktracer VD.0 pinned capture environment"
            echo "  vd0-capture-env --print-pin                       — what is pinned, and its id"
            echo "  vd0-capture-env node tools/capture/check-canary.mjs --no-build"
            echo ""
            echo "On darwin this environment still rasterises through the host"
            echo "compositor, so the canary verdict stays ADVISORY. Linux is where"
            echo "a tier-1 verdict is producible."
          '';
        });
      in {
        # The larger, interactive default shell includes the ci shell (so a local
        # `nix develop` has the exact CI toolchain plus any interactive extras).
        devShells.ci = ci;

        # `nix run .#capture-env -- <command>` runs a command with the pinned
        # browser, fonts and locale in place. No daemon, no VM, no image build.
        packages.capture-env = captureEnv;

        # ── The chain follower, and the pieces the infra module asks for ──
        #
        # `services/blocktracer-ingest` (metacraft-labs/infra) takes four paths
        # and a node package. These outputs are those, so a host reads:
        #
        #   mcl.blocktracer-ingest = {
        #     blocktracerSrc        = bt.packages.${system}.chain-tools;
        #     runtime.src           = bt.packages.${system}.chain-runtime;
        #     runtime.ctWriterWasm  = bt.packages.${system}.aztec-ct-writer-wasm
        #                             + "/lib/aztec_ct_writer.wasm";
        #     runtime.avmWasm       = …;   # see tools/chain/nix — still not built here
        #     nodePackage           = bt.packages.${system}.chain-follower-nodejs;
        #   };
        #
        # and the class recomputation unit runs `aztec-recomputer-runtime` (below).
        #
        # `chain-follower` is the same composition as a runnable command, for a
        # person who wants to watch a chain without a NixOS host:
        #
        #   nix run .#chain-follower -- --avm /path/to/avm.wasm --url … --dry-run
        # ── Chain two, produced rather than committed (Chain-Delivery DEL-5, route 3) ──
        packages.evm-recorder = eth.evmRecorder;
        packages.eth-capture-tree = eth.ethCaptureTree;
        # Sepolia, the second declared EVM instance (Recorder-EVM CXP-EVM-1), in
        # produced-captures as `ethereum-sepolia` since the operator's 2026-11-26 ruling
        # that every network but Aztec ships to staging (CXP-EVM-6).
        packages.eth-sepolia-capture-tree = eth.sepoliaCaptureTree;

        # ── Chain three, produced the same way (Chain-Delivery DEL-6) ──
        packages.flow-recorder = flow.flowRecorder;
        packages.cadence-replay-helper = flow.replayHelper;
        packages.flow-capture-tree = flow.flowCaptureTree;
        packages.flow-awkward-cases = flow.flowAwkwardCases;
        packages.flow-ct-print = flow.ctPrint;

        # ── Solana, produced the same way (Recorder-Solana CXP-SOL-6) ──
        # In produced-captures as `solana-mainnet` since 2026-10-22, when §1.4 gained the
        # `forward-capture` row. See tools/chain/nix/sol.nix.
        packages.solana-recorder = sol.solanaRecorder;
        packages.sol-capture-tree = sol.solCaptureTree;
        # The ct-print the Solana producer reads its containers with, at the writer's
        # revision: tests/tidentifierencoding.nim drives the real producer, and CI has no
        # sibling codetracer-trace-format-nim checkout to find one in.
        packages.sol-ct-print = sol.ctPrint;

        # ── Sui mainnet, produced the same way (Recorder-Move CXP-MOVE-6) ──────────
        # In produced-captures as `sui-mainnet`: byte-reproducible (`nix build --rebuild`
        # rc 0) from the committed GraphQL transcript. See tools/chain/nix/sui.nix.
        packages.move-recorder = sui.moveRecorder;
        packages.sui = sui.sui;
        packages.sui-capture-tree = sui.suiCaptureTree;
        packages.sui-ct-print = sui.ctPrint;

        # ── Aptos mainnet, produced the same way (Recorder-Move CXP-MOVE-7) ────────
        # In produced-captures as `aptos-mainnet` on x86_64-linux, the only system it
        # builds on (see the note there). The CLI is the fork's, built for generic
        # x86-64; see tools/chain/nix/aptos.nix.
        packages.aptos-cli = aptos.aptosCli;
        packages.aptos-move-recorder = aptos.moveRecorder;
        packages.aptos-capture-tree = aptos.aptosCaptureTree;

        # ── Starknet mainnet, produced the same way (Recorder-Cairo CXP-CAIRO-6) ──
        packages.cairo-onchain-recorder = starknet.onchainRecorder;
        packages.starknet-capture-tree = starknet.starknetCaptureTree;
        packages.starknet-ct-print = starknet.ctPrint;

        # The site with the STAGING-ONLY chains added: `default` plus the Ethereum
        # (mainnet and Sepolia), Flow, Solana, Starknet and Sui trees, and Aptos on x86_64-linux, placed where the exporter already looks for a live-chain capture.
        # deploy.yml and r2-staging.yml build this for dev, previews and staging. `default`
        # carries no chain the operator has not cleared for production; Chain-Expansion's environment
        # target is that only Aztec goes there. `postPatch` and not `preBuild`,
        # because `default`'s custom buildPhase never runs the preBuild hook.
        packages.site-staging = self.packages.${system}.default.overrideAttrs (old: {
          name = "blocktracer-site-staging";
          postPatch = (old.postPatch or "") + ''
            cp -r ${self.packages.${system}.produced-captures}/. client/fixtures/chain/
            chmod -R u+w client/fixtures/chain
          '';
        });

        # The site with Starknet's produced capture and no other produced chain:
        # the corpus the Starknet journey drives (the shared panes over felts,
        # CASM listings and a deep call tree). Not deployed anywhere; `default`
        # stays Aztec-only and `site-staging` carries every produced chain.
        packages.site-starknet = self.packages.${system}.default.overrideAttrs (old: {
          name = "blocktracer-site-starknet";
          postPatch = (old.postPatch or "") + ''
            cp -r ${starknet.starknetCaptureTree} client/fixtures/chain/starknet-mainnet
            chmod -R u+w client/fixtures/chain
          '';
        });

        # The site with the Move captures and no other produced chain: Aptos and the
        # Sui tree, the corpus the Aptos journeys drive (`--set aptos`). The CI job
        # `journeys-aptos` builds it; `just journeys-aptos` is the same over a tree you
        # name. x86_64-linux only, for `aptos-capture-tree`'s reason.
        packages.site-aptos = self.packages.${system}.default.overrideAttrs (old: {
          name = "blocktracer-site-aptos";
          postPatch = (old.postPatch or "") + ''
            cp -r ${aptos.aptosCaptureTree} client/fixtures/chain/aptos-mainnet
            cp -r ${sui.suiCaptureTree} client/fixtures/chain/sui-mainnet
            chmod -R u+w client/fixtures/chain
          '';
        });

        # Every chain capture the build PRODUCES rather than commits, one directory
        # per chain slug. site-staging copies it into the fixtures; the deploy hands
        # it to `check-freshness.mjs record --produced`, so F4 holds each published
        # container to this output. That is sound only because each producer here
        # is byte-reproducible. A real copy rather than a linkFarm, because the
        # checker's walk does not follow symlinks.
        #
        # APTOS IS HERE ON x86_64-linux ONLY, by the operator's decision of 2026-11-12.
        # `packages.aptos-capture-tree` produces `aptos-mainnet` byte-reproducibly, but
        # it needs the fork's `aptos` CLI, which builds only for x86-64 Linux and takes
        # about an hour cold (58 and 64 minutes, measured on high-mem-server). That
        # build now lands on every deploy and CI run with no cached copy, and Aptos is
        # on every `site-staging` deploy; the operator accepted both. On any other
        # system the set is every tree but Aptos, so a local build there still
        # evaluates.
        packages.produced-captures = pkgs.runCommand "blocktracer-produced-captures" { } (''
          mkdir -p $out
          cp -r ${eth.ethCaptureTree} $out/ethereum-mainnet
          cp -r ${eth.sepoliaCaptureTree} $out/ethereum-sepolia
          cp -r ${flow.flowCaptureTree} $out/flow-mainnet
          cp -r ${sol.solCaptureTree} $out/solana-mainnet
          cp -r ${starknet.starknetCaptureTree} $out/starknet-mainnet
          cp -r ${sui.suiCaptureTree} $out/sui-mainnet
        '' + pkgs.lib.optionalString (system == "x86_64-linux") ''
          cp -r ${aptos.aptosCaptureTree} $out/aptos-mainnet
        '');

        packages.fixture-recorder6 = fixtureRecorder;
        packages.fixture-container-tools = fixtureContainerTools;
        packages.fixture-recordings = fixtureRecordings;
        packages.all-produced-recordings = pkgs.runCommand "blocktracer-all-produced-recordings" { } ''
          mkdir -p $out
          cp -r ${fixtureRecordings} $out/fixture-recordings
          cp -r ${self.packages.${system}.produced-captures} $out/chain-captures
        '';

        packages.chain-tools = chain.chainTools;

        # THE CONTINUOUS SITE PUBLISHER'S BINARIES (Chain-Data-Ingestion §6.2 ③):
        # `blocktracer-chain-ingest` (the delta ingest), `static-export` (the
        # render pack, `--routes-affected-by`), `blocktracer-validate` (the
        # conformance check of the tree about to be uploaded) and
        # `blocktracer-publish` (the guarded, merged, compare-and-set publish). Compiled with the SAME
        # bundle defines `packages.default` renders with, and wrapped with the SAME
        # `packages.hydration-bundle`, so a pack's pages name the bundles the full
        # render published. `static-export` reads the design tokens at run time and
        # the ingest shells out to `brotli`, so both are wrapped in rather than left
        # to the host's environment.
        packages.site-publisher = pkgs.stdenv.mkDerivation {
          pname = "blocktracer-site-publisher";
          version = "0";
          src = ./.;
          nativeBuildInputs = [ pkgs.nim pkgs.makeWrapper ];
          # The shared container decoder (SEC-962): the publisher scans every container it
          # serves in process with the pinned trace-format library, which links libzstd
          # (config.nims reads the two variables). The ingest is built under the same path.
          buildInputs = [ pkgs.zstd ];
          CT_TRACE_FORMAT_NIM_SRC = codetracer-trace-format-nim;
          CT_NIM_EXTRA_PATHS = builtins.concatStringsSep ":" [ nim-stew nim-results nim-unittest2 ];
          ISONIM_SRC = isonim;
          NIM_EVERYWHERE_SRC = nim-everywhere;
          ISONIM_TUI_SRC = isonim-tui;
          DESIGN_SYSTEM_SRC = codetracer-design-system;
          CODETRACER_SRC = codetracer;
          buildPhase = ''
            export HOME=$TMPDIR
            nim c --hints:off -d:release -o:bin/blocktracer-publish src/blocktracer_publish.nim
            nim c --hints:off -d:release -o:bin/blocktracer-chain-ingest src/blocktracer_chain_ingest.nim
            nim c --hints:off -d:release -o:bin/blocktracer-validate src/blocktracer_validate.nim
            (cd client && nim c --mm:orc -d:isServer -d:release --hints:off \
              -d:hydrationBundle=/assets/hydrate.js \
              -d:searchBundle=/assets/search.js \
              -d:settingsBundle=/assets/settings.js \
              -o:../bin/static-export src/static_export.nim)
          '';
          installPhase = ''
            mkdir -p $out/bin
            # THE PUBLISHER CARRIES ITS OWN `brotli` (SEC-962): its container scan decodes a
            # brotli-stored container by running `brotli`, and fails closed when it is not on
            # PATH. Wrapped like the ingest, so the host's PATH is not what decides.
            install -m 0755 bin/blocktracer-publish $out/bin/.blocktracer-publish-unwrapped
            makeWrapper $out/bin/.blocktracer-publish-unwrapped $out/bin/blocktracer-publish \
              --prefix PATH : ${pkgs.brotli}/bin
            # THE VALIDATOR CARRIES ITS OWN `brotli` for the same reason: without one it cannot
            # check a brotli-stored container, exits 3 and the tree is not uploaded.
            install -m 0755 bin/blocktracer-validate $out/bin/.blocktracer-validate-unwrapped
            makeWrapper $out/bin/.blocktracer-validate-unwrapped $out/bin/blocktracer-validate \
              --prefix PATH : ${pkgs.brotli}/bin
            install -m 0755 bin/blocktracer-chain-ingest $out/bin/.blocktracer-chain-ingest-unwrapped
            # THE RE-DERIVATION, OFFLINE, FROM THE PINNED RELEASES (SEC-962). A delta re-derives a
            # shown class whose capture offers no bundle only when given `--rederive-tool`, and
            # withdraws it otherwise. The ingest this package ships always carries the packaged
            # tool and reads each release from the capture runtime's own pinned-release set
            # (`--rederive-releases`, the directory the follower exports as
            # AZTEC_PINNED_RELEASE_FETCHES), never from the registry: a release that set does
            # not hold is not re-derived, so the class is withdrawn. `node` runs the tool.
            # LINUX ONLY: chain data is ingested and published by Linux builds, the only ones
            # with the capture runtime and its release set. Elsewhere the ingest and the
            # publisher refuse chain data (`publish/chain_host.nim`), so neither the tool nor
            # the set is referenced and the closure holds no capture runtime.
            makeWrapper $out/bin/.blocktracer-chain-ingest-unwrapped $out/bin/blocktracer-chain-ingest \
              --prefix PATH : ${pkgs.brotli}/bin${pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux '':${followerNodejs}/bin \
              --add-flags "--rederive-tool ${chain.chainTools}/tools/chain/rederive-class.mjs" \
              --add-flags "--rederive-releases ${chain.avmRuntime.captureEnv.AZTEC_PINNED_RELEASE_FETCHES}"''}
            install -m 0755 bin/static-export $out/bin/.static-export-unwrapped
            makeWrapper $out/bin/.static-export-unwrapped $out/bin/static-export \
              --set DESIGN_SYSTEM_SRC ${codetracer-design-system} \
              --add-flags "--hydration-bundle ${self.packages.${system}.hydration-bundle}/hydrate.js" \
              --add-flags "--replay-engine ${self.packages.${system}.replay-engine}"
          '';
          # The ingest's re-derivation, checked in the sandbox (no network): the wrapper carries
          # both flags, and the packaged tool re-derives a class from the pinned-release set it
          # names. Dropping either flag, the tool or the set turns the build red. On a build
          # that is not Linux the check is the opposite one: both entry points refuse chain data.
          doInstallCheck = true;
          installCheckPhase = if !pkgs.stdenv.hostPlatform.isLinux then ''
            runHook preInstallCheck
            mkdir -p chain-tree/d/demo store
            set +e
            $out/bin/blocktracer-chain-ingest --snapshot chain-tree --out out > ingest.txt 2>&1
            ingestRc=$?
            $out/bin/blocktracer-publish --tree chain-tree --backend local --dest store > publish.txt 2>&1
            publishRc=$?
            set -e
            # Explicit failures: a `[ … ] && …` list does not stop the phase under `set -e`.
            test "$ingestRc" = 2 || { cat ingest.txt; echo "ingest exit $ingestRc, not a refusal"; exit 1; }
            grep -q 'only by Linux builds' ingest.txt || { cat ingest.txt; exit 1; }
            test "$publishRc" = 2 || { cat publish.txt; echo "publish exit $publishRc, not a refusal"; exit 1; }
            grep -q 'only by Linux builds' publish.txt || { cat publish.txt; exit 1; }
            test -z "$(ls -A store)" || { echo "the refusing publish wrote to the store"; exit 1; }
            # The publisher finds `brotli` through its wrapper on every platform.
            grep -qF -- '${pkgs.brotli}/bin' $out/bin/blocktracer-publish \
              || { echo "blocktracer-publish is not wrapped with brotli on PATH"; exit 1; }
            grep -qF -- '${pkgs.brotli}/bin' $out/bin/blocktracer-validate \
              || { echo "blocktracer-validate is not wrapped with brotli on PATH"; exit 1; }
            test -x ${pkgs.brotli}/bin/brotli
            ${staticExportBundleCheck}
            runHook postInstallCheck
          '' else ''
            runHook preInstallCheck
            ${staticExportBundleCheck}
            w=$out/bin/blocktracer-chain-ingest
            grep -qF -- '--rederive-tool ${chain.chainTools}/tools/chain/rederive-class.mjs' "$w"
            grep -qF -- '--rederive-releases ${chain.avmRuntime.captureEnv.AZTEC_PINNED_RELEASE_FETCHES}' "$w"
            rel=${chain.avmRuntime.captureEnv.AZTEC_PINNED_RELEASE_FETCHES}/@aztec+protocol-contracts@5.3.0-nightly.20260819
            ${followerNodejs}/bin/node ${chain.chainTools}/tools/chain/rederive-class.mjs \
              --name "$(${pkgs.jq}/bin/jq -r .name "$rel/pin.json")" \
              --version "$(${pkgs.jq}/bin/jq -r .version "$rel/pin.json")" \
              --integrity "$(${pkgs.jq}/bin/jq -r .integrity "$rel/pin.json")" \
              --contract FeeJuice --tarball "$rel/release.tgz" > rederived.json
            ${pkgs.jq}/bin/jq -e '.ok == true and (.debugDigest | length > 0)' rederived.json > /dev/null
            # The publisher finds `brotli` through its wrapper on every platform.
            grep -qF -- '${pkgs.brotli}/bin' $out/bin/blocktracer-publish \
              || { echo "blocktracer-publish is not wrapped with brotli on PATH"; exit 1; }
            test -x ${pkgs.brotli}/bin/brotli
            # And so does the validator. The tree below holds no container (the recorded ones are
            # not in the source), so the wrapper is what is read here; what the program says of a
            # container with and without `brotli` is tests/tcontainerencoding.nim's.
            grep -qF -- '${pkgs.brotli}/bin' $out/bin/blocktracer-validate \
              || { echo "blocktracer-validate is not wrapped with brotli on PATH"; exit 1; }
            # A caller asks the publisher's usage text whether it takes the validator's receipt.
            $out/bin/blocktracer-publish --help > publish-help.txt 2>&1
            grep -q -- '--accept-receipt' publish-help.txt || { cat publish-help.txt; exit 1; }
            # It judges a tree the packaged ingest made: 0 and a receipt, and 1 and no receipt
            # once a block that the tree lists is gone.
            $out/bin/blocktracer-chain-ingest --out validate-tree --generation check --scope full \
              --snapshot tests/fixtures/chain-snapshots/aztec-mainnet-live > validate-ingest.json \
              || { cat validate-ingest.json; exit 1; }
            validates() { # WANTED-EXIT RECEIPT
              local rc=0
              PATH=/nonexistent $out/bin/blocktracer-validate validate-tree --receipt "$2" > validate.txt 2>&1 || rc=$?
              test "$rc" = "$1" || { cat validate.txt; echo "blocktracer-validate: exit $rc, not $1"; exit 1; }
            }
            validates 0 good.json
            ${pkgs.jq}/bin/jq -e '.generations | length == 1' good.json > /dev/null
            rm "$(find validate-tree/d/aztec-mainnet/block -name '*.json' | sort | head -n 1)"
            validates 1 bad.json
            grep -q 'dangling reference' validate.txt || { cat validate.txt; exit 1; }
            test ! -e bad.json
            runHook postInstallCheck
          '';
        };
        packages.chain-runtime = chain.avmRuntime;
        # The v5-era runtime, exposed as a path because one SUITE needs a parser
        # of the fixture's own era. `tools/chain/body-proxy-selftest.mjs` builds
        # its subject by parsing the `aztec_getTxByHash` answer committed inside
        # the runtime at `replay/fixtures/testnet_replay_tx.json`, and that
        # recording is `nodeVersion 5.2.0` on rollup `0xd73a91bd…` — a retired
        # chain. v6's `Tx.schema` reaches `BlockHeader.fromBuffer` on it and
        # throws `greater or equal to field modulus`, which is the 4-byte header
        # shift between the two eras, NOT a defect in the seam under test.
        #
        # So the suite runs against THIS runtime, for the same reason
        # `fixtureEnv` above uses `chainHistorical.avmRuntime`: the transcripts
        # are v5. Nothing deployed resolves through it — the follower, the
        # published packages and every release come from `chain`.
        packages.chain-runtime-historical = chainHistorical.avmRuntime;
        # The 5.3.0-nightly protocol contracts tarball, fetched by its cited sha512
        # (`protocolContracts53`); the dev shells export it as BT_PROTOCOL_CONTRACTS_53_TGZ.
        packages.protocol-contracts-5-3-0-tarball = protocolContracts53;
        # The 6.0.0 tarball (`protocolContracts600`); the dev shells export it as
        # BT_AZTEC_LABS_PROTOCOL_CONTRACTS_600_TGZ.
        packages.protocol-contracts-6-0-0-tarball = protocolContracts600;
        # THE CLASS RECOMPUTATION'S RELEASE RUNTIME (Source-Resolution §4.4, "where the class comes
        # from"): the replay code with its recomputer pin embedded at build time, its read-only
        # install, and the launcher `bin/recompute-node`. Built from the PINNED runtime source by
        # the runtime's own `nix/replay-recomputer-runtime.nix`, so the install, its pin and the
        # code that embeds it come from one derivation graph and the same revision as
        # `chain-runtime`. It is what the recomputation unit runs, with fixed arguments and the
        # script inside this output:
        #
        #   <out>/bin/recompute-node --experimental-strip-types \
        #     <out>/replay/tools/recompute_executed_classes.mjs
        #
        # `chain-runtime` cannot do this itself, by design: it is a source tree with no embedded
        # pin, so its `classRecomputers()` refuses.
        packages.aztec-recomputer-runtime =
          pkgs.callPackage "${aztec-avm-runtime}/nix/replay-recomputer-runtime.nix" {
            inherit (pkgs) nodejs_24;
          };
        packages.aztec-ct-writer-wasm = chain.ctWriterWasm;
        packages.chain-follower = chain.follower;
        packages.chain-follower-nodejs = chain.nodePackage;

        apps.chain-follower = {
          type = "app";
          program = "${chain.follower}/bin/blocktracer-follow-chain";
        };
        apps.capture-env = {
          type = "app";
          program = "${captureEnv}/bin/vd0-capture-env";
        };

        # An interactive shell in the same environment, PLUS the Nim toolchain,
        # so `just capture` can rebuild client/dist and capture in one place.
        #
        # `python3` IS HERE FOR THE REASON IT IS IN `.#ci` ABOVE, one gate over,
        # and the failure was the same shape: a gate that REFUSES rather than
        # skips, run in a shell that could not give it what it needs.
        # `tools/journeys/selftest-verdict-test.sh` — CI's "Does it say when it
        # did NOT run — and does the sharding partition?" step, run as
        # `nix develop .#capture --command vd0-capture-env bash …` — builds the
        # synthetic shard journals that probe 6 hands to `--combine` with one
        # thing wrong in each, and it builds them with a `python3` heredoc at
        # five sites. The runner has no `python3` on its ambient PATH and this
        # shell did not supply one, so every one of those sites printed
        # `python3: command not found`, the journals were never written, and
        # probes 6b, 6c and 6e failed against journals that did not exist.
        #
        # THAT IS NOT A FAILURE OF THE THING BEING MEASURED. Probe 6 exists
        # because "a defence nobody has watched fail is indistinguishable from
        # no defence", and for the whole time this has been red it has been
        # exactly that: 6 of 36 probes reporting on a file the shell could not
        # create. The step is also the `journeys` job's FIRST gate, so its exit
        # 1 skipped both remaining steps — "Stage the deploy artefact" and "The
        # journeys, over the deployed artefact". The journeys themselves have
        # not run on `dev` since; the job's red X has been about a missing
        # interpreter, not about the product.
        #
        # No pyyaml here — these five sites use `json` from the standard
        # library and nothing else. It does not touch the capture pin: `envId`
        # is `captureEnv`'s own, and this is the devshell around it.
        #
        # `brotli` BECAUSE THIS SHELL RUNS THE EXPORTER. `check-canary.mjs`
        # builds and runs `client/src/static_export`, which since CCP-6 stores
        # every container pre-compressed, and `publish/encoding.nim` shells out
        # to the `brotli` binary to do it. Without it on PATH the exporter does
        # not degrade — it REFUSES, by design:
        #
        #   cannot publish the container for 0x00c67f6f…: cannot store a
        #   container with Content-Encoding 'br': `brotli` is not on PATH
        #
        # and the canary reported `capture failed: static exporter failed`
        # (run 38643115341). `devShells.ci` has carried brotli since CCP-6 and
        # this one was missed, which is the whole class of defect a second
        # shell with its own package list produces: the dependency was declared
        # where the author was looking.
        devShells.capture = captureShell srcEnv;

        # THE SAME SHELL WITHOUT THE RECORDERS, for a job that is handed the
        # generated recordings. `srcEnv` names every tool that makes them, so
        # entering `.#capture` on an empty store first builds about 410 packages,
        # one of them fetched with git while it builds. The bite sweep runs the
        # exporter and a browser over finished recordings and makes none.
        # Only the names in `fixtureEnv` are taken out. Run no suite here that
        # needs a recorder: some of those say NOT MEASURED instead of failing.
        devShells.sweep = captureShell (builtins.removeAttrs srcEnv (builtins.attrNames fixtureEnv));

        devShells.default = pkgs.mkShell (srcEnv // {
          inputsFrom = [ ci ];
          shellHook = ''
            # The cargo shim (reprobuild `repro-cargo-shim`, installed as
            # libexec/repro-cargo-shim/cargo beside the `repro` that ships it) records which
            # units of the target directory a build keeps live, so the daily `repro cargo gc`
            # can free the rest; without a recorded live set gc never touches a target
            # directory. reprobuild docs/cargo-gc.md.
            # Only where the shim exists (a `repro` older than the one that ships it leaves
            # the shell unchanged) and only on Linux until the shim is verified on macOS;
            # REPRO_CARGO_SHIM_DIR names the directory explicitly and opts in on any host.
            # REPRO_CARGO_RECORD=0 switches recording off at run time.
            _cargo_shim_dir="''${REPRO_CARGO_SHIM_DIR:-}"
            if [ -z "$_cargo_shim_dir" ] && [ "$(uname -s)" = Linux ]; then
              if _cargo_shim_repro="$(command -v repro 2>/dev/null)" \
                 && _cargo_shim_repro="$(readlink -f "$_cargo_shim_repro" 2>/dev/null)"; then
                _cargo_shim_dir="$(dirname "$(dirname "$_cargo_shim_repro")")/libexec/repro-cargo-shim"
              fi
            fi
            if [ -x "$_cargo_shim_dir/cargo" ]; then
              export PATH="$_cargo_shim_dir:$PATH"
            fi
            unset _cargo_shim_dir _cargo_shim_repro

            echo "blocktracer dev shell (includes .#ci)"
            echo "  (cd client && just export)  — render the explorer over the demo data tree -> client/dist/"
            echo "  (cd client && just test)    — static-export round-trip test"
            echo "  (cd client && just preview) — export, then serve dist/ on :8080"
            echo "  nix build .#default          — build the full deployable site -> result/"
            echo "  wrangler …                   — Cloudflare Pages deploy (CI uses .#ci)"
            echo ""
            echo "isonim + nim-everywhere from pinned flake inputs (ISONIM_SRC / NIM_EVERYWHERE_SRC);"
            echo "design-system tokens from DESIGN_SYSTEM_SRC — no sibling checkout required."
          '';
        });

        # THE PINNED REPLAY ENGINE, for an exporter that publishes it under its own hash.
        # The rows of `client/hydrate/engine-pin.txt`, each checked against the pin. The
        # publisher keeps the two built files under content-addressed names, which are
        # fetched; its `worker.js` has only a name that the next release overwrites, so
        # the pinned one is in this repository.
        packages.replay-engine = let
          lib = pkgs.lib;
          rows = map (l: lib.filter (w: w != "") (lib.splitString " " l))
            (lib.filter (l: l != "" && !(lib.hasPrefix "#" l))
              (lib.splitString "\n" (builtins.readFile ./client/hydrate/engine-pin.txt)));
          fileOf = row: let from = builtins.elemAt row 1; sha256 = builtins.elemAt row 2; in
            if builtins.elemAt row 4 == "immutable"
            then pkgs.fetchurl { url = "https://web-codetracer.pages.dev/${from}"; inherit sha256; }
            else ./client/hydrate/engine + "/${from}";
        in pkgs.runCommand "blocktracer-replay-engine" { } (lib.concatMapStrings (row: ''
          install -D -m 0644 ${fileOf row} $out/${builtins.elemAt row 0}
          echo "${builtins.elemAt row 2}  $out/${builtins.elemAt row 0}" | sha256sum -c -
        '') rows);

        # THE HYDRATION BUNDLE, BUILT ONCE. The site publishes it under the hash of its
        # bytes and every hydrating page names that file, so the whole-site export and a
        # render pack must carry the same bytes: `packages.default` and
        # `packages.site-publisher` both take this output and neither builds its own.
        # An override that patches the source of one of those does not reach this script:
        # override this package too, or patch the source tree itself.
        packages.hydration-bundle = pkgs.stdenv.mkDerivation {
          name = "blocktracer-hydration-bundle";
          src = ./.;
          nativeBuildInputs = [ pkgs.nim pkgs.bash ];
          # The repository's `config.nims` reads the first two for every Nim build in it.
          CT_TRACE_FORMAT_NIM_SRC = codetracer-trace-format-nim;
          CT_NIM_EXTRA_PATHS = builtins.concatStringsSep ":" [ nim-stew nim-results nim-unittest2 ];
          CODETRACER_SRC = codetracer;
          CODETRACER_REF = codetracerPin.rev;
          ISONIM_SRC = isonim;
          NIM_EVERYWHERE_SRC = nim-everywhere;
          ISONIM_TUI_SRC = isonim-tui;
          DESIGN_SYSTEM_SRC = codetracer-design-system;
          buildPhase = ''
            export HOME=$TMPDIR
            bash ./client/hydrate/build.sh --require
          '';
          installPhase = ''
            mkdir -p $out
            install -m 0644 client/hydrate/hydrate.js $out/hydrate.js
          '';
        };

        # Static-site build: the IsoNim client rendered over the demo data tree.
        # Hermetic — isonim + nim-everywhere + the design system all come from the
        # pinned flake inputs above. `src = ./.` is the whole repo, so the client
        # can import the in-repo data contract + demo generator and read the trace
        # fixture without any sibling checkout.
        packages.default = pkgs.stdenv.mkDerivation {
          name = "blocktracer-site";
          src = ./.;
          # `brotli` BECAUSE THE CONTAINERS ARE STORED PRE-COMPRESSED.
          # `static_export.nim`'s `PublishedEncoding` is `ceBrotli` and
          # `publish/encoding.nim` shells out to this binary — an absent one is
          # a NAMED refusal there and never a silent identity pass, so without
          # it this derivation fails loudly rather than publishing raw bytes
          # with no `Content-Encoding`.
          #
          # `followerNodejs` BECAUSE THE INGEST RECOMPUTES DEBUG DIGESTS. `static_export.nim` gives
          # its ingest `tools/chain/debug-digest.mjs`, run under `node`, as a production
          # ingest does (SEC-962); without node every source bundle is withheld.
          nativeBuildInputs = [ pkgs.nim pkgs.bash pkgs.brotli followerNodejs ];
          # The pinned trace-format library on the Nim path of the static export, which
          # compiles the ingest, as `site-publisher` has it (SEC-962).
          buildInputs = [ pkgs.zstd ];
          CT_TRACE_FORMAT_NIM_SRC = codetracer-trace-format-nim;
          CT_NIM_EXTRA_PATHS = builtins.concatStringsSep ":" [ nim-stew nim-results nim-unittest2 ];
          CODETRACER_SRC = codetracer;
          CODETRACER_REF = codetracerPin.rev;
          ISONIM_SRC = isonim;
          NIM_EVERYWHERE_SRC = nim-everywhere;
          ISONIM_TUI_SRC = isonim-tui;
          DESIGN_SYSTEM_SRC = codetracer-design-system;
          postPatch = ''
            cp -r ${fixtureRecordings}/. .
            chmod -R u+w client/fixtures fixtures/trace conformance-kit/template
          '';
          buildPhase = ''
            export HOME=$TMPDIR
            cd client

            # 1. The hydration bundle is `packages.hydration-bundle`, handed to the
            #    exporter in step 2, which publishes it as `/_a/<hash>.js` before it
            #    renders a page and refuses to render without it. A page must never
            #    carry a <script> for something that does not exist: its controls
            #    would sit inert forever, saying they are waiting for an engine
            #    nothing will ever ask for.

            # 1b. The SEARCH bundle, for the same reason and with the same
            #     refusal downstream (`installSearchBundle`). Plain `nim js`
            #     over this repo's own sources — no Embed SDK, no debugger on
            #     the Nim path. `/search` is the one route that cannot be
            #     server-rendered, because a static file server never sees
            #     `?q=`; without this step the deploy ships a search form that
            #     submits to a page which cannot read what it was given.
            nim js --hints:off -d:release \
              --path:src --path:../src \
              --nimcache:searchboot/nimcache \
              -o:searchboot/search.js searchboot/searchboot.nim

            # 1b. The settings bundle, on the same terms and for the same
            #     reason at a different address: `/settings` serves a preset
            #     chooser `hidden`, and this is the compilation that unhides it
            #     and makes it store anything. Without this step the deploy
            #     ships a settings page with no visible control — which is the
            #     page that was deleted from this address, rebuilt by accident.
            nim js --hints:off -d:release \
              --path:src --path:../src \
              --nimcache:settingsboot/nimcache \
              -o:settingsboot/settings.js settingsboot/settingsboot.nim

            # 2. The site, told where all three bundles went.
            nim c -r --mm:orc -d:isServer -d:release \
              -d:hydrationBundle=/assets/hydrate.js \
              -d:searchBundle=/assets/search.js \
              -d:settingsBundle=/assets/settings.js \
              src/static_export.nim \
              --hydration-bundle ${self.packages.${system}.hydration-bundle}/hydrate.js
          '';
          installPhase = ''
            mkdir -p $out
            cp -r dist/* $out/
          '';
        };
      }
    );
}
