# tools/chain/nix — the chain follower, packaged.
#
# ═══════════════════════════════════════════════════════════════════════════════
# WHAT THIS IS FOR
# ═══════════════════════════════════════════════════════════════════════════════
#
# `tools/chain/follow-chain.mjs` has only ever run by hand, on a workstation, out
# of a git worktree, against three artefacts a developer happened to have built.
# `metacraft-labs/infra`'s `services/blocktracer-ingest` wants to run it as a
# resident systemd unit, and declares the shape it needs as four `nullOr` options
# that fail at EVAL time naming whichever is missing:
#
#     mcl.blocktracer-ingest.blocktracerSrc        tools/chain/follow-chain.mjs + tools/chain/lib
#     mcl.blocktracer-ingest.runtime.src           an aztec-avm-runtime with replay/tools/…
#     mcl.blocktracer-ingest.runtime.avmWasm       avm.wasm, --import-memory build
#     mcl.blocktracer-ingest.runtime.ctWriterWasm  aztec_ct_writer.wasm
#     mcl.blocktracer-ingest.nodePackage           the node BOTH halves run on
#
# The outputs here are shaped to be dropped straight into those options — that is
# the interface, and it is not changed here.
#
# ═══════════════════════════════════════════════════════════════════════════════
# THE NODE VERSION, WHICH WAS THE REASON TO LOOK AT ANY OF THIS — AND MEASURED
# ═══════════════════════════════════════════════════════════════════════════════
#
# The claim carried into the infra module is that the follower needs node ≥ 24
# "because the driver runs with `--experimental-wasm-exnref`", while blocktracer's
# devshell pins `nodejs_22` — so the follower had, by construction, never run
# inside the devshell it is developed in. That divergence is the defect shape this
# repository has already paid for once.
#
# It was measured rather than reasoned about, on 2026-09-07, on darwin-aarch64,
# with `nodejs_22` (22.20.0) and `nodejs_24` (24.11.1) from this flake's nixpkgs:
#
#   1. `--experimental-wasm-exnref` is ACCEPTED BY BOTH. Node 22 does not reject
#      the flag; the premise that the flag is what forces 24 is simply false.
#   2. The `--import-memory` `avm.wasm` COMPILES ON NODE 22 WITHOUT THE FLAG AT
#      ALL, and needs it on node 24 (which fails with
#      `invalid value type 'exn', enable with --experimental-wasm-exnref`).
#      The flag is a requirement of the NEWER V8, not of the older one.
#   3. `preflightToolchain`'s real probe — `node-host/src/loader.ts`'s
#      `compileAvm` — returns `PREFLIGHT_OK 13` on both.
#   4. THE WHOLE REPLAY, on both: `replay/tools/replay_settled_transaction.mjs`
#      --fixture replay/fixtures/testnet_replay_tx.json, a real settled testnet
#      transaction played back offline, produced on each of 22 and 24
#          verdict {"reproduced":true,"matched":23,"mismatched":0}
#          345 steps, revertCode 0, 188416-byte container
#      and the two `.ct` containers are BYTE-IDENTICAL —
#      sha256 6aa2e60432364688cb2d3442c1c8d80917222050a8abfdde0a17c096220f301e.
#
# So node ≥ 24 is not a requirement of the replay path, and `nodejs` here is the
# devshell's `nodejs_22`: ONE pin, used by the devshell, by this package, and —
# via `packages.chain-follower-nodejs` — by the infra module's `nodePackage`, so
# the three cannot drift apart again.
#
# WHAT WOULD JUSTIFY MOVING IT, stated so a future bump is deliberate: the
# runtime's `node-host/package.json` DECLARES `"engines": {"node": ">=24.0.0"}`.
# Nothing enforces that declaration on this path (node-host has no dependencies
# and is never `npm install`ed here) and the measurement above contradicts it for
# everything the follower does — but it is the runtime's own statement of intent,
# and if node-host ever reaches for a 24-only API this pin is where that lands.
# Change it in one place, and record what needed it.
#
# ═══════════════════════════════════════════════════════════════════════════════
# THE ONE INPUT THAT IS NOT PINNED HERE, AND WHY THAT IS SAID RATHER THAN HIDDEN
# ═══════════════════════════════════════════════════════════════════════════════
#
# `avmWasm` defaults to `null`, and a `null` means the wrapper requires `--avm` on
# the command line — exactly as the infra module supplies it from
# `cfg.runtime.avmWasm`. It is NOT vendored as a prebuilt blob, because a binary
# nobody can rebuild is worse than an absent one.
#
# It is absent for a stated reason and not an unexamined one. `avm.wasm` is a
# barretenberg build: aztec-packages @ 233d8e099336c1773b89e939100af047ed9c4f71
# (`pins.json`'s `cpp` anchor) with THIRTEEN patches applied — four
# upstream-bug fixes, nine from `aztec-avm-runtime` itself —
# configured with the `wasm-avm` CMake preset against wasi-sdk 33. Every one of
# those inputs is pinned and fetchable, so this is buildable in principle. Two
# things stop it being built here:
#
#   * barretenberg's CMake calls `FetchContent_Populate` at CONFIGURE time
#     (httplib, and the libdeflate/nlohmann_json pair the closure names), which a
#     nix sandbox has no network for. Prefetching each and passing
#     `FETCHCONTENT_SOURCE_DIR_<name>` + `FETCHCONTENT_FULLY_DISCONNECTED=ON` is
#     the known shape of the fix; it is work, not a trick.
#   * `verification/lib_avm_wasm.sh` asserts 8 GB of free work space before it
#     starts, and the machine this was packaged on had 14 GB free with a 12 GB
#     floor. A build that would have to be abandoned halfway is not evidence.
#
# Until that derivation exists, `runtime.avmWasm` stays an operator-supplied path
# and this file says so instead of pretending otherwise.
#
# ═══════════════════════════════════════════════════════════════════════════════
# BUILT ON THE PLATFORM IT DEPLOYS TO — 2026-09-08
# ═══════════════════════════════════════════════════════════════════════════════
#
# Everything above was measured on aarch64-darwin. The systemd unit runs on
# x86_64-linux, and until this date not one of these four derivations had ever
# been BUILT there. They EVALUATED there, which is a statement about this
# expression and not about the compiler, the npm cache or the linker — and no
# job in any of `.github/workflows/`'s five files named a single one of these
# outputs, so nothing would have reported it if they had stopped building.
#
# `ci.yml`'s `chain-follower-linux` job is what closed that. All four built
# COLD, from source, on a bare-metal NixOS runner: 115 derivations, with
# `aztec-ct-writer`'s release profile in 32 s and the whole job in 2 min 2 s
# (run 34229795600, gpu-server-002-mcl-003). The green verdict is run
# 34230315685 on a sibling runner sharing that host's store, in 32 s — which is
# also the measurement that says what this gate costs to keep.
#
# WHAT THE LINUX BUILD SHOWED THAT THE DARWIN ONE COULD NOT:
#
#   * THE FIXED-OUTPUT npm HASH IS NOT A DARWIN HASH — and the reason it is not
#     is worth writing down, because the obvious check for it is wrong.
#     `replay/node_modules` carries 19 native prebuilds and they are
#     deliberately NOT all Linux: 8 ELF64-x86-64, 3 ELF64-aarch64, 3 ELF32-arm,
#     3 Mach-O and 2 Windows PE. `@aztec-foundation/bb.js` ships four platforms inside one
#     package and `leveldown` ships nine; a Mach-O sitting beside an ELF is
#     those packages working as designed, and a gate that refused on its
#     presence — the first version of this one did, and failed — would be
#     unpassable everywhere. The question is which object node SELECTS. On
#     linux-x64 that was `bb.js/build/amd64-linux/nodejs_module.node` and
#     `leveldown/prebuilds/linux-x64/node.napi.glibc.node`; both are
#     ELF64-x86-64. (bb.js's is now removed, because it needs x86-64-v3; see
#     the replay runtime's installPhase.) All three `@aztec` packages the replay driver declares
#     import successfully under this `nodejs`. So a hash computed on darwin
#     yields a working Linux tree. That was an open question; it is now a
#     measured one.
#   * `aztec_ct_writer.wasm`, linked by the Linux `lld` this file names rather
#     than a rustup toolchain's, is 268,136 bytes with 39 exports and 0 imports
#     and compiles under the packaged node.
#   * The wrapper's argument passthrough — the `set --` defect recorded at the
#     wrapper below, which built perfectly and dropped every argument — is
#     asserted on Linux by two probes that differ only in the message they are
#     required to produce, because exit code alone cannot tell them apart.
#
# `avm.wasm` is unchanged by any of this. It is still `null`, still
# operator-supplied, and still for the reasons in the section above; nothing
# here replays, on Linux or anywhere else.
{
  lib,
  stdenv,
  stdenvNoCC,
  nodejs,
  git,
  coreutils,
  fetchNpmDeps,
  npmHooks,
  rustPlatform,
  capnproto,
  lld,
  writeShellApplication,

  # ── The Path B toolchain, resolved here instead of by `build.rs` ──────────
  #
  # `ct-writer/build.rs` resolves clang, llvm-ar, lld, the wasi-libc headers and
  # the zstd source by shelling out to `nix build --inputs-from <repo>`, which
  # pins them against the RUNTIME's flake.lock rather than the invoking user's
  # registry. That is a good argument and it cannot run inside a nix build: a
  # sandbox has no daemon socket and no network, so the resolver aborts before
  # one file is compiled. These five are the same pieces resolved against THIS
  # flake's lock — the same kind of pin by the same argument — and CCP-7's
  # per-piece environment overrides are how they get in.
  #
  # `nim` is the sixth and is not overridable: `build.rs` takes it from PATH and
  # REFUSES a version other than `pins.json`'s `toolchain.nim.version`. Measured
  # on this flake's lock: nixpkgs here is at nim 2.2.10, which is that version,
  # so the gate is satisfied rather than worked around. If a nixpkgs bump moves
  # nim, this build fails loudly with both versions named, which is the gate
  # doing its job and not a breakage to route around.
  nim,
  llvmPackages,
  pkgsCross,
  zstd,

  # Sources, all pinned by the flake's lock.
  blocktracerSrc,
  avmRuntimeSrc,
  avmRuntimeRev,

  # The npm-deps hash for THIS revision's `replay/` lock pair, supplied by the
  # caller and deliberately not defaulted.
  #
  # Two revisions of this runtime are pinned at once — see `flake.nix`. The v6
  # rename rewrote the very two files the fetcher below hashes, so the two
  # revisions have DIFFERENT npm-deps hashes, and a default here would let the
  # second instantiation inherit the first one's. That failure is quiet in the
  # worst way: a fixed-output derivation's path is a function of its hash, so a
  # wrong-but-valid hash does not mismatch, it fetches the OTHER revision's
  # tarballs and builds a tree whose `node_modules` belongs to a different
  # protocol version. Making it a required argument means a new pin cannot be
  # added without stating what it hashes to.
  avmRuntimeNpmDepsHash,

  # WHICH `replay/node_modules` SCOPES THIS REVISION MUST CONTAIN, supplied by
  # the caller for the same reason the hash above is: the two pinned revisions
  # do not agree on the vocabulary. v6 split the packages three ways —
  # protocol to `@aztec-labs/*`, cryptography and Noir bindings to
  # `@aztec-foundation/*` — while the historical revision still installs
  # `@aztec/*`. An assertion hard-coded to either one is a build failure for the
  # other, which is exactly how it failed: the v6 spelling was asserted against
  # the v5 tree and `installPhase` stopped on a tree that was perfectly correct
  # for its own revision.
  avmRuntimeRequiredPackages,

  # WHERE THIS REVISION'S bb.js PACKAGES KEEP THEIR PREBUILT x86-64 BINARIES (a list: one entry
  # per bb.js the revision installs, two since `44341aef`), relative to
  # `replay/node_modules`, supplied by the caller for the same reason as the two
  # arguments above. The strip below is SAFETY-CRITICAL and scope-dependent: v6
  # puts bb.js under `@aztec-foundation/`, the historical pin under `@aztec/`,
  # and a path that names the wrong one fails `test -d` SILENTLY — which is
  # exactly how it failed when this file served one revision and was handed two.
  avmRuntimeBbNativeDirs,

  # THE 5.x ARTIFACT LOADER'S INSTALL (SEC-962): the npm-deps hash of THIS revision's
  # `orchestration/` lock pair, or `null` for a revision that has no 5.x loader to install.
  #
  # The runtime verifies a protocol-contracts release with the stdlib of the release's own major
  # (`replay/tools/artifact_sources.mjs` `artifactLoaders`): 6.x with `replay/`'s install, 5.x with
  # the 5.0 `@aztec/stdlib` that `orchestration/` installs from ITS lock. Without
  # `orchestration/node_modules` the 5.x loader is absent and every 5.x candidate is refused as
  # `no-loader-for-release`. Required, not defaulted, for the same reason as the hash above: a
  # second pinned revision must state its own value (the historical pin passes `null`).
  avmRuntimeOrchestrationNpmDepsHash,

  # THE PINNED RELEASES THE CAPTURE RUNTIME READS OFFLINE (SEC-962), or `null` for a revision
  # without them: the runtime's own `nix/pinned-release-fetches.nix` (its flake's
  # `packages.<system>.pinned-release-fetches`), one directory per release holding the registry
  # tarball (`release.tgz`) and `pin.json`. The runtime reads it from
  # `AZTEC_PINNED_RELEASE_FETCHES`, which the follower below exports.
  avmRuntimePinnedReleaseFetches,
  traceFormatSrc,
  traceFormatRev,
  traceFormatNimSrc,
  traceFormatNimRev,
  traceFormatNimDeps,

  # The one input this repository cannot yet build. See the header.
  avmWasm ? null,
}:

let
  # ── The chain tooling itself ────────────────────────────────────────────────
  #
  # `tools/chain`, and the one module of `tools/deploy` it imports: the follower, its `lib/`, and the sibling
  # tools it shares that library with. No npm dependencies — the tooling imports
  # only `node:` builtins and its own modules, which is why a plain source
  # derivation is a complete answer here and is not one for the runtime below.
  chainTools = stdenvNoCC.mkDerivation {
    pname = "blocktracer-chain-tools";
    version = "0";
    src = blocktracerSrc;

    dontBuild = true;
    dontConfigure = true;

    installPhase = ''
      runHook preInstall
      mkdir -p "$out/tools"
      cp -r tools/chain "$out/tools/chain"
      # The reader of the search index's parts, which search-served.mjs imports.
      install -Dm444 tools/deploy/lib/hash-shard.mjs "$out/tools/deploy/lib/hash-shard.mjs"
      # The module names this exact path; assert it rather than assume the copy.
      test -f "$out/tools/chain/follow-chain.mjs"
      test -f "$out/tools/chain/lib/replay.mjs"
      # ...and the publish path's two, for the same reason. `follow-to-tip.mjs`
      # execs `ingest-range.mjs` BY PATH from its own directory, so a copy that
      # carried one without the other would build, install, deploy, and fail at
      # the first cycle with ENOENT on a file nothing had looked for.
      test -f "$out/tools/chain/follow-to-tip.mjs"
      test -f "$out/tools/chain/ingest-range.mjs"
      # The continuous site publisher's two tools (Chain-Data-Ingestion §6.2 ③⑤).
      test -f "$out/tools/chain/site-publish.mjs"
      test -f "$out/tools/chain/backfill-history.mjs"
      # The pinned Aztec network config (lib/aztec-network-config.mjs reads it by path).
      test -f "$out/tools/chain/vendor/aztec-networks/network_config.json"
      # The runtime pin the publish gate checks a --runtime against (lib/body-recheck.mjs).
      test -f "$out/tools/chain/lib/runtime-pin.json"
      test -f "$out/tools/chain/trusted-public-nodes.json"
      test -f "$out/tools/chain/check-served-trees.mjs"
      # Every publish in the tooling runs through it (the container scan before the switch).
      test -f "$out/tools/chain/scanned-publish.mjs"
      test -f "$out/tools/chain/source-display-drops.json"
      runHook postInstall
    '';

    meta = {
      description = "BlockTracer's Aztec chain tooling (follow-chain.mjs and its library)";
    };
  };

  # ── The replay runtime ──────────────────────────────────────────────────────
  #
  # A FIFTH INPUT THE MODULE'S INTERFACE DOES NOT NAME, and it is the one that
  # would have turned "it builds" into "it crashes on first catch":
  # `replay/tools/replay_settled_transaction.mjs` imports `@aztec-labs/foundation`,
  # `@aztec-labs/stdlib`, `@aztec-labs/protocol-contracts` AND
  # `@aztec-foundation/bb.js` — the v6 rename is a three-way split, with the
  # cryptography and Noir bindings under `@aztec-foundation/*` — so a bare source
  # export of
  # `aztec-avm-runtime` cannot replay anything. The live workstation follower has
  # 545 MB of `replay/node_modules` beside it, installed by hand and invisible in
  # the option that points at the checkout.
  #
  # So this derivation IS the checkout plus that install, done offline from the
  # committed `package-lock.json`. `--omit=dev` on purpose: the single devDep is
  # `@aztec-labs/noir-protocol-circuits-types` (92 MB), which exists for a pin
  # re-derivation check and which nothing the follower runs imports.
  avmRuntime = stdenv.mkDerivation (finalAttrs: {
    pname = "aztec-avm-runtime-replay";
    version = builtins.substring 0 10 avmRuntimeRev;
    src = avmRuntimeSrc;

    nativeBuildInputs = [
      nodejs
      nodejs.python
      npmHooks.npmConfigHook
    ];

    # Only the two lock-bearing files, not the whole checkout: a fetcher whose
    # input hash moved every time an unrelated source file changed would refetch
    # 300 MB of registry tarballs for a comment edit.
    npmDeps = fetchNpmDeps {
      name = "${finalAttrs.pname}-npm-deps";
      src = stdenvNoCC.mkDerivation {
        name = "aztec-avm-runtime-replay-lock";
        dontUnpack = true;
        installPhase = ''
          mkdir -p "$out"
          cp ${avmRuntimeSrc}/replay/package.json ${avmRuntimeSrc}/replay/package-lock.json "$out/"
        '';
      };
      # MOVES WITH THE RUNTIME PIN, because the v6 rename rewrote the very two
      # files this fetcher hashes: `replay/package.json` and
      # `replay/package-lock.json` went from `@aztec/*` to `@aztec-labs/*` and
      # `@aztec-foundation/*`. CI named it exactly — "ERROR: npmDepsHash is out of
      # date" building `aztec-avm-runtime-replay-9e9ba381fd.drv`.
      #
      # Each value is computed with `prefetch-npm-deps` over the PINNED lock file
      # rather than taken from a local `npm install`: the hash must describe the
      # revision the flake pins, and a locally resolved tree can differ from it
      # without saying so. It comes from the caller because two revisions are
      # pinned; `flake.nix` holds both values beside the revisions they describe.
      hash = avmRuntimeNpmDepsHash;
    };
    npmRoot = "replay";

    # `orchestration/`'s lock pair, fetched the same way and for the same reason (only the two
    # files, so an unrelated edit does not refetch). `npmConfigHook` serves ONE cache, `replay/`'s,
    # so this one is installed by hand in `buildPhase`, from its own copy of this cache.
    orchestrationNpmDeps =
      if avmRuntimeOrchestrationNpmDepsHash == null then null
      else fetchNpmDeps {
        name = "${finalAttrs.pname}-orchestration-npm-deps";
        src = stdenvNoCC.mkDerivation {
          name = "aztec-avm-runtime-orchestration-lock";
          dontUnpack = true;
          installPhase = ''
            mkdir -p "$out"
            cp ${avmRuntimeSrc}/orchestration/package.json ${avmRuntimeSrc}/orchestration/package-lock.json "$out/"
          '';
        };
        hash = avmRuntimeOrchestrationNpmDepsHash;
      };

    dontConfigure = true;

    # `orchestration/` is installed exactly as `replay/` is: offline, from the fixed-output cache,
    # `--ignore-scripts`, nothing built. The lockfile is NOT rewritten: the 5.x loader checks npm's
    # install record (`node_modules/.package-lock.json`) against `orchestration/package-lock.json`
    # entry by entry, so the lock in the output must be the committed one.
    buildPhase = ''
      runHook preBuild
      ( cd replay && npm ci --omit=dev --offline --no-audit --no-fund --ignore-scripts )
    '' + lib.optionalString (finalAttrs.orchestrationNpmDeps != null) ''
      cp -r ${finalAttrs.orchestrationNpmDeps} "$TMPDIR/orchestration-npm-cache"
      chmod -R u+w "$TMPDIR/orchestration-npm-cache"
      ( cd orchestration \
        && npm_config_cache="$TMPDIR/orchestration-npm-cache" \
           npm ci --omit=dev --offline --no-audit --no-fund --ignore-scripts )
    '' + ''
      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp -r . "$out/"

      # WHAT THE FOLLOWER ASKS OF A RUNTIME, asserted here so a layout change is a
      # build failure rather than a refusal hours into a watch.
      test -f "$out/replay/tools/replay_settled_transaction.mjs"
      test -f "$out/node-host/src/loader.ts"          # preflightToolchain's probe
      test -f "$out/replay/src/artifact_resolution.ts" # resolverPresence's gate
      # THE SCOPES THIS REVISION DECLARES, asserted by name. This is what caught
      # the v6 pin bump installing `@aztec-labs/*` while `ci.yml` still looked
      # for `@aztec/*`: the build stops here rather than the follower discovering
      # it hours into a watch, which is what the comment above asks of it.
      #
      # BOTH halves of a split are named by the caller on purpose — a rename that
      # moved only ONE scope would otherwise pass this phase and fail at import.
      for pkg in ${lib.escapeShellArgs avmRuntimeRequiredPackages}; do
        if [ ! -d "$out/replay/node_modules/$pkg" ]; then
          echo "the runtime at ${avmRuntimeRev} installed no replay/node_modules/$pkg;" \
               "either the pin moved scopes or the caller named the wrong set" >&2
          exit 1
        fi
      done
    '' + lib.optionalString (finalAttrs.orchestrationNpmDeps != null) ''
      # THE 5.x LOADER'S INSTALL, asserted by what `v5Loader` reads first: the two packages it
      # imports, and npm's install record it checks them against. That it then VERIFIES and loads
      # is the follower's check below, which imports the runtime's own `artifactLoaders`.
      for f in node_modules/@aztec/stdlib/package.json node_modules/@aztec/foundation/package.json \
               node_modules/.package-lock.json package-lock.json; do
        if [ ! -f "$out/orchestration/$f" ]; then
          echo "the runtime at ${avmRuntimeRev} has no orchestration/$f, so its 5.x artifact" \
               "loader is absent and every 5.x release would be refused (no-loader-for-release)" >&2
          exit 1
        fi
      done
    '' + ''

      # ── PROVENANCE WITHOUT A .git ────────────────────────────────────────────
      #
      # follow-chain.mjs stamps `provenance.runtimeCommit` from `git rev-parse HEAD`
      # run inside the runtime. A store path has no `.git`, and `run()` does not
      # throw on a non-zero exit — so the packaged follower would have recorded an
      # EMPTY runtime commit and every capture would have claimed no recorder
      # version, silently. The revision is known at build time; write it where the
      # follower's fallback reads it.
      printf '%s\n' ${lib.escapeShellArg avmRuntimeRev} > "$out/.runtime-commit"

      # ── BARRETENBERG RUNS AS WASM, SO THE REPLAY RUNS ON ANY x86-64 ──────────
      #
      # `@aztec-foundation/bb.js` ships three prebuilt x86_64 binaries built with
      # `-march=skylake` (barretenberg/cpp/cmake/arch.cmake: no cpuid, no IFUNC).
      # On a CPU without BMI2 they die of SIGILL. The addon is dlopen'd while the
      # module initialises, so nothing can catch it and no line is printed first.
      # Measured 2026-10-31 on high-mem-server (Ivy Bridge, x86-64-v2): gdb stops
      # at `mulx (%rcx),%r13,%r14` inside nodejs_module.node, called from
      # `_dl_init`. This was the empty-stderr `prepare-recordings` failure in
      # `debug-route` and `viewmodels` on every v2 runner.
      #
      # The replay asks barretenberg only to hash and decompress points
      # (`initializeReplayCrypto`), and bb.js already falls back to its WASM
      # backend when no native one is present. Without these files that fallback
      # is the path every host takes. Measured on high-mem-server: the replay of
      # 0x00689495… exits 0 in 29 s and writes a container byte-identical to the
      # native one in `.#fixture-recordings`, apart from the `meta.dat` version
      # byte that preparation rewrites afterwards.
      # THE SCOPE MOVED AND THIS REMOVAL HAD TO MOVE WITH IT. The v6 rename put
      # bb.js under `@aztec-foundation/`, not `@aztec-labs/` — the split is
      # three-way, with the cryptography and Noir bindings going to
      # `@aztec-foundation/*`. A path left on `@aztec/bb.js` is the WORST of the
      # three outcomes available here: `rm` fails loudly only because of `set -e`,
      # and anyone "fixing" that by adding `-f` would get a silent no-op that
      # leaves the skylake binaries in place and returns high-mem-server to the
      # empty-stderr SIGILL above. The `test -z` below is the guard that makes a
      # wrong path impossible to paper over, so it moves too.
      # THE DIRECTORY IS ASSERTED, THEN EMPTIED — rather than three file names
      # removed by hand. The hardcoded list was `bb nodejs_module.node
      # aztec-wsdb`, and at `9e9ba381fd` the third one is simply not shipped, so
      # the build failed on a file whose ABSENCE is harmless. A list of names is
      # version-fragile in both directions: a binary that disappears breaks the
      # build, and a binary that is ADDED is silently kept — and a kept skylake
      # binary is the SIGILL above, with empty stderr, on first catch.
      #
      # What actually has to hold is "no native x86-64 object survives in this
      # package", and that is what is written now. The `test -d` is what stops a
      # future scope rename turning the whole block into a no-op: without it,
      # emptying a directory that is not there succeeds.
      # THE PATH IS THE CALLER'S, AND A MISS IS LOUD NOW. It used to be a literal
      # on the v6 scope plus a bare `test -d`, which is the worst combination once
      # two revisions are pinned: against the historical tree the test failed with
      # NO MESSAGE, and `blocktracer-fixture-recordings` reported only that the
      # runtime derivation had failed in `installPhase`. Verified against the
      # published tarballs rather than assumed — `@aztec/bb.js@5.3.0-nightly.20260819`
      # ships `build/amd64-linux/{bb,nodejs_module.node,aztec-wsdb}` and
      # `@aztec-foundation/bb.js@6.0.0` ships the first two, which is why this
      # empties the directory instead of naming files.
      # A LIST SINCE `44341aef`: that revision installs a SECOND bb.js (`@aztec/bb.js` 5.3, the
      # class recomputation's release), with its own `bb`, `nodejs_module.node` and `aztec-wsdb`.
      # A single path would have stripped one and left the other's skylake binaries in place.
      for dir in ${lib.escapeShellArgs avmRuntimeBbNativeDirs}; do
        bbNative="$out/replay/node_modules/$dir"
        if [ ! -d "$bbNative" ]; then
          echo "the runtime at ${avmRuntimeRev} has no replay/node_modules/$dir," \
               "so the prebuilt x86-64 barretenberg binaries were NOT stripped. Leaving them is the" \
               "empty-stderr SIGILL on every x86-64-v2 runner, so this is a build failure rather" \
               "than a skipped step. Either the pin moved scopes or the caller named the wrong path." >&2
          exit 1
        fi
        find "$bbNative" -type f -delete
        test -z "$(find "$bbNative" -type f)"
      done

      # NO NATIVE OBJECT SURVIVES IN ANY bb.js, wherever npm put it. The list above names the
      # directories this revision is KNOWN to ship x86-64 binaries in, and asserts each exists so a
      # scope rename cannot turn the strip into a no-op. This pass is what catches the rest: every
      # bb.js package also ships other platforms' prebuilds (arm64 Linux ELF, macOS Mach-O), and
      # the next lock change may add a bb.js nested under another package or a binary outside
      # `build/amd64-linux`. Every `.node` addon and every file with ELF or Mach-O magic (thin or
      # fat) under any `bb.js` package is removed, on every platform: bb.js falls back to its WASM
      # backend, which is the path the replay already takes (see above). Then the same test runs
      # again and fails the build, naming the file, if anything native is left. Other packages'
      # prebuilds are not touched: leveldown's addon is the one node selects for it.
      isNative() {
        local magic
        case "$1" in *.node) return 0 ;; esac
        magic="$(head -c 4 "$1" | od -An -tx1 | tr -d ' \n')"
        case "$magic" in
          7f454c46|cffaedfe|cefaedfe|feedfacf|feedface|cafebabe|bebafeca) return 0 ;;
        esac
        return 1
      }
      # `orchestration/node_modules` too, where the 5.x loader's install is: its `@aztec/bb.js` 5.0
      # ships the same skylake binaries, and the loader's stdlib import must not be able to reach one.
      bbNativeRoots=""
      if [ -d "$out/orchestration/node_modules" ]; then bbNativeRoots="$out/orchestration/node_modules"; fi
      bbNativePass() {
        local pkg f found=""
        while IFS= read -r -d "" pkg; do
          while IFS= read -r -d "" f; do
            if isNative "$f"; then
              if [ "$1" = strip ]; then rm -f "$f"; else found="$found $f"; fi
            fi
          done < <(find "$pkg" -type f -print0)
        done < <(find "$out/replay/node_modules" ''${bbNativeRoots:+"$bbNativeRoots"} -type d -name bb.js -print0)
        if [ "$1" = check ] && [ -n "$found" ]; then
          echo "native code survived in a bb.js package of the runtime at ${avmRuntimeRev}:$found." \
               "On an x86-64-v2 runner it is the empty-stderr SIGILL above." >&2
          return 1
        fi
      }
      bbNativePass strip
      bbNativePass check || exit 1
      runHook postInstall
    '';

    dontFixup = true;

    # THE ENVIRONMENT A CAPTURE RUNS THIS RUNTIME UNDER (SEC-962). The runtime reads both names
    # itself: `replay/tools/runtime_identity.mjs` reports `AZTEC_AVM_RUNTIME_COMMIT` as the commit
    # that made a resolution (a store path has no `.git`, so without it the identity is `unknown`),
    # and `replay/tools/artifact_sources.mjs` `pinnedReleaseFetches` reads the fetched releases
    # from `AZTEC_PINNED_RELEASE_FETCHES` (without it there are none, and a class only a pinned
    # release proves goes unproved). The follower below exports exactly this set, and any other
    # consumer that starts the replay driver from this output must export it too.
    passthru.captureEnv =
      { AZTEC_AVM_RUNTIME_COMMIT = avmRuntimeRev; }
      // lib.optionalAttrs (avmRuntimePinnedReleaseFetches != null) {
        AZTEC_PINNED_RELEASE_FETCHES = "${avmRuntimePinnedReleaseFetches}";
      };

    meta = {
      description = "aztec-avm-runtime's replay driver with its npm dependencies installed offline";
    };
  });

  # ── The trace-container writer ──────────────────────────────────────────────
  #
  # `verification/build_ct_writer_wasm.sh` materialises `codetracer-trace-format`
  # at `pins.json`'s `trace_format` anchor into `ct-writer/build-wasm-deps/ctf`
  # and builds `--target wasm32-unknown-unknown`. The same thing, with the anchor
  # coming from the flake lock instead of a `git archive` out of a sibling
  # checkout — which is the whole difference between "works here" and "builds
  # anywhere".
  #
  # The extracted tree keeps its own `[workspace]` root, deliberately: the script
  # records that our crate must stay OUTSIDE that workspace while its path
  # dependencies are members of it, and one checkout reached by three paths is
  # what stops two copies of `codetracer_trace_types` becoming two distinct types.
  ctWriterWasm = rustPlatform.buildRustPackage {
    pname = "aztec-ct-writer-wasm";
    version = "0.0.0";

    src = stdenvNoCC.mkDerivation {
      name = "aztec-ct-writer-src";
      dontUnpack = true;
      installPhase = ''
        mkdir -p "$out"
        cp -r ${avmRuntimeSrc}/ct-writer/. "$out/"
        chmod -R u+w "$out"
        mkdir -p "$out/build-wasm-deps/ctf"
        cp -r ${traceFormatSrc}/. "$out/build-wasm-deps/ctf/"
        chmod -R u+w "$out"
        printf '%s\n' ${lib.escapeShellArg traceFormatRev} > "$out/build-wasm-deps/materialised-at"
      '';
    };

    cargoLock.lockFile = "${avmRuntimeSrc}/ct-writer/Cargo.lock";
    postPatch = ''
      cp ${avmRuntimeSrc}/ct-writer/Cargo.lock Cargo.lock

      # `pins.json` ONE LEVEL UP, because `build.rs` reads it from there.
      # `pins.json` is the runtime's single authority for every upstream pin
      # (`PINS.md`), and `build.rs` resolves it as `CARGO_MANIFEST_DIR`'s parent
      # — the repository root — rather than taking a sha1 typed into a build
      # script. The src here is the CRATE directory, so that parent is the build
      # sandbox's own cwd and carried no `pins.json` at all: measured, the build
      # died with `pins.json could not be read: No such file or directory` after
      # printing every one of CCP-7's `rerun-if-env-changed` lines, so the hooks
      # were reaching it and the authority was not.
      #
      # Copied rather than symlinked, and not vendored into the crate: the file
      # stays the runtime revision's own, so a flake bump moves the pins with
      # the source and cannot move one without the other.
      cp ${avmRuntimeSrc}/pins.json ../pins.json
    '';

    # `capnp` is a HARD build-time dependency whose absence does not say so: the
    # build dies inside codetracer_trace_format_capnp's build script four crates
    # deep, which reads like a broken branch. The upstream script says the same.
    #
    # `lld` is the wasm32 target's linker. Every crate in the graph compiles
    # without it and the failure lands on the LAST step, as `linker `lld` not
    # found` — several minutes of green output and then nothing to link with.
    # The workstation build gets it from the rustup toolchain, which is exactly
    # the ambient dependency this package exists to remove.
    #
    # `nim` IS A BUILD TOOL HERE, not a language this package is written in.
    # Under `path-b` — the runtime's default feature and its recorded decision —
    # the writer is Nim source that `build.rs` compiles to C and links as a
    # static library, so the compiler has to be on PATH. `build.rs` refuses a
    # version other than the runtime's `pins.json` pin, so this is a pin and not
    # a convenience.
    nativeBuildInputs = [ capnproto lld nim ];

    # ── WHAT MAKES PATH B BUILDABLE IN THE SANDBOX (CCP-7) ──────────────────
    #
    # Six values, each replacing one thing `build.rs` would otherwise reach
    # outside the sandbox for. Without them this derivation can only build Path
    # A, and a Path A module has no `ct_writer_set_compact_threshold` — measured
    # 2026-10-14 on the module this flake built at the previous pins: 38 ABI
    # functions plus `memory`, 0 imports, no lever.
    #
    # THE REVISION IS DECLARED AND CHECKED, NOT TRUSTED. `CT_TRACE_FORMAT_NIM_SRC`
    # is a plain store path with no `.git`, so it cannot prove which revision it
    # is; `CT_TRACE_FORMAT_NIM_SRC_REV` is this flake SAYING so, and `build.rs`
    # refuses unless it equals the runtime's `trace_format_nim_writer` anchor.
    # The two pins are therefore held together by a check rather than by a
    # comment, and a flake bump that moves one without the other fails the build
    # instead of producing a module built from the wrong writer.
    CT_TRACE_FORMAT_NIM_SRC = traceFormatNimSrc;
    CT_TRACE_FORMAT_NIM_SRC_REV = traceFormatNimRev;

    # `clang-unwrapped`, not `clang`: the wrapper injects the host sysroot and
    # host flags, and every one of these invocations is `--target=wasm32-…
    # -nostdlib` with an explicit `-isystem`. The runtime's own resolver asks
    # for the unwrapped one for the same reason.
    CT_WASM_CLANG = "${llvmPackages.clang-unwrapped}/bin/clang";
    CT_WASM_LLVM_AR = "${llvmPackages.bintools-unwrapped}/bin/llvm-ar";
    CT_WASM_LLD_BIN = "${lld}/bin";
    # `wasm32-wasip1` headers for a `wasm32-unknown-unknown` target. That looks
    # wrong and is what the runtime does: libzstd needs C library DECLARATIONS to
    # compile, nothing links against wasi at all (`-nostdlib`), and the module's
    # import count stays at zero — which is the property the runtime asserts
    # rather than assumes.
    CT_WASM_SYSROOT_INCLUDE = "${pkgsCross.wasi32.wasilibc.dev}/include/wasm32-wasip1";
    # The zstd SOURCE, cross-compiled by `build.rs` for wasm32. Not the zstd
    # package: nothing in nixpkgs builds libzstd for this target, which is why
    # `build.rs` builds it from source and why `zstd_bindings.nim`'s
    # unconditional `{.passL: "-lzstd".}` would otherwise have nothing to find.
    CT_ZSTD_SRC = zstd.src;

    # The writer .nimble's `requires`, as `-p:` entries. One colon-joined list
    # because that is the shape `build.rs` reads; the ORDER is the order
    # `codetracer-trace-format-nim`'s own flake lists them in.
    CT_NIM_EXTRA_PATHS = lib.concatStringsSep ":" (map toString traceFormatNimDeps);

    # THE BUILD PHASE IS WRITTEN OUT RATHER THAN CONFIGURED, and the reason is a
    # measured failure. `cargoBuildHook` always passes the HOST target, so adding
    # `--target wasm32-unknown-unknown` to `cargoBuildFlags` asks cargo for TWO
    # targets at once. That builds the whole graph for darwin as well — `ring`,
    # `zstd-sys` — and unifies features across both, which is how `uuid` acquired
    # a randomness feature it does not have in a wasm-only build and failed with
    # `to use uuid on wasm32-unknown-unknown, specify a source of randomness`.
    # The upstream script builds one target and so does this.
    buildPhase = ''
      runHook preBuild
      cargo build --release --offline --target wasm32-unknown-unknown -j "$NIX_BUILD_CORES"
      runHook postBuild
    '';

    doCheck = false; # the crate's tests are native; wasm32 has no test harness

    installPhase = ''
      runHook preInstall
      mkdir -p "$out/lib"
      cp target/wasm32-unknown-unknown/release/aztec_ct_writer.wasm "$out/lib/"
      runHook postInstall
    '';

    meta = {
      description = "aztec_ct_writer.wasm — the .ct container writer, built for wasm32";
    };
  };

  ctWriterWasmFile = "${ctWriterWasm}/lib/aztec_ct_writer.wasm";

  # ── The follower ────────────────────────────────────────────────────────────
  #
  # Every path here is a store path. `runtimeInputs` puts `git` and `coreutils` on
  # PATH because the follower shells out to `git rev-parse` for provenance — the
  # unit's PATH is not a developer's, which is the whole point of packaging it.
  #
  # NOT A `command -v node` WRAPPER. `--node` is passed the SAME interpreter this
  # script is executed by, so the follower and the replay driver it spawns cannot
  # be two different runtimes; a wrapper that found whatever node was on PATH
  # would reproduce the defect this package exists to remove.
  follower = writeShellApplication {
    name = "blocktracer-follow-chain";
    runtimeInputs = [ nodejs git coreutils ];
    # The capture runtime's environment (see `avmRuntime.captureEnv`), inherited by every replay
    # the follower spawns (`lib/replay.mjs` passes its own environment on).
    runtimeEnv = avmRuntime.captureEnv;
    # THE RED/GREEN CHECK OF THE CAPTURE RUNTIME (SEC-962), run on the built wrapper. The probe
    # runs under the `AZTEC_*` assignments this wrapper itself makes, read out of `$target`, and
    # asks the packaged runtime's own code: its `artifactLoaders()` must hold the 5.x and 6.x
    # loaders, `runtimeIdentity()` must report the pinned commit from the environment, and
    # `pinnedReleaseFetches()` must read every reviewed release. Dropping the `orchestration/`
    # install, or either variable, turns it red.
    derivationArgs.postCheck = ''
      (
        eval "$(grep -E '^(AZTEC_[A-Z0-9_]+=|export AZTEC_[A-Z0-9_]+$)' "$target")"
        ${nodejs}/bin/node --experimental-strip-types --no-warnings \
          ${./capture-runtime-probe.mjs} \
          --runtime ${avmRuntime} \
          --commit ${lib.escapeShellArg avmRuntimeRev} \
          --fetches ${lib.escapeShellArg (if avmRuntimePinnedReleaseFetches == null then "" else "${avmRuntimePinnedReleaseFetches}")} \
          --orchestration ${if avmRuntimeOrchestrationNpmDepsHash == null then "absent" else "required"}
      )
    '';
    # `set --` RATHER THAN AN INTERPOLATED CONTINUATION LINE. The first version of
    # this wrapper put `${"\${lib.optionalString …}"}` on its own backslash-continued
    # line; with `avmWasm = null` that line went empty, the continuation swallowed
    # the newline, and `"$@"` became a SEPARATE COMMAND — so every argument the
    # caller passed was silently dropped and the tool refused for a missing `--avm`
    # it had in fact been given. It built perfectly and failed on first use, which
    # is the exact defect a packaging task is supposed to remove.
    text = ''
      ${lib.optionalString (avmWasm != null) ''set -- --avm ${avmWasm} "$@"''}
      exec ${nodejs}/bin/node ${chainTools}/tools/chain/follow-chain.mjs \
        --runtime ${avmRuntime} \
        --ct-writer ${ctWriterWasmFile} \
        --node ${nodejs}/bin/node \
        "$@"
    '';
  };

in
{
  inherit chainTools avmRuntime ctWriterWasm follower;
  nodePackage = nodejs;
}
