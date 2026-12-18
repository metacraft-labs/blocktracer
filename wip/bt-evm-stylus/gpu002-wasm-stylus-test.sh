#!/usr/bin/env bash
# bt-evm-stylus@blocktracer-mgr — one heavy step on gpu-server-002, approved
# by main-manager via blocktracer-mgr on 2026-12-18:
#   codetracer-wasm-recorder dev shell + `go test ./internal/stylus/ ./cmd/wazero/`
# This is the baseline before Recorder-Stylus CXP-STY-1 step 2 (host-call
# conformance as a hard failure). It is read-only toward every remote and
# makes no commits.
#
# Pinned inputs: the recorder at RECORDER_REV (its `agents` tip when this
# script was written), and its siblings at the revisions that commit's
# repro.lock records. Every clone is shallow and fetched by exact sha.
#
# Guards:
#   * /home must keep at least FLOOR_GB free. Checked before every step.
#   * Toolchains come from the substituters (Attic). Before entering a dev
#     shell the script dry-runs it and classifies every derivation listed
#     under "will be built" (classify_build_plan): a fixed-output derivation
#     (a download, e.g. rustc-1.90.0-<triple>.tar.gz) or a name on the
#     TRIVIAL_DRV_RES list (unpacking an official binary release, a symlink
#     join, an env/shell wrapper) is allowed; anything else is a local
#     compile and the script STOPS (exit 4) and lists it. A from-source
#     toolchain (nixpkgs' rustc-1.90.0, rustc-unwrapped-*, a gcc, a Nim) is
#     never on the list, so it always stops. It never compiles a toolchain.
#     Self-test: bash <this script> --self-test (no network, no nix).
#   * The heavy part runs under ~/dotfiles/bin/heavy-slot --mem 8. The step's
#     peak is unmeasured: 6 GB was the estimate, and 8 covers the Nim
#     trace-writer build and the Rust fixture compiles inside cmd/wazero.
#   * Everything (clones, GOCACHE, GOMODCACHE, TMPDIR) lives under one run
#     directory, which is deleted on exit. Only the log is kept.
set -euo pipefail

RECORDER_REV=78969c75847c2296eff795aebd824159c6c771f6
declare -A SIBLINGS=(
  [codetracer-trace-format]=2f01e602e70f69a04675293f3fa0d5bad9f196a1
  [codetracer-trace-format-nim]=a1fb362b5b195712d06ff050420d9e43b8c68950
  [nim-stew]=dc32244eb18e35c20145330a179de38d64867c49
  [nim-results]=84b23a838da9edb158c54e80590841f6b6fd3201
)
FLOOR_GB=22
# Non-fixed-output derivations that do not compile anything, matched against
# the derivation name (store basename minus hash and .drv), anchored. Each
# entry names what produces it; extend it only with a derivation read and
# shown to compile nothing.
#   - oxalica/rust-overlay "rust-bin": one derivation per component that
#     unpacks and patchelfs the official release tarball (which is itself a
#     fixed-output fetch): <component>-<channel>-<date>, the joined toolchain
#     rust-<channel>-with-std-<date>, and the symlinkJoin rust-mixed.
#     Measured on gpu-server-002, 2026-12-18, run 20261218T211951Z.
#     nixpkgs' from-source rustc is named rustc-<version> and does NOT match.
#   - buildEnv's builder.pl text file, python3-<ver>-env (a buildEnv of
#     substituted packages), and mkShell's nix-shell / nix-shell-env.
TRIVIAL_DRV_RES=(
  '^(rustc|cargo|rust-std|rust-src|rust-docs|rust-analyzer|rust-analyzer-preview|clippy|clippy-preview|rustfmt|rustfmt-preview|llvm-tools|llvm-tools-preview|miri|miri-preview)-(stable|beta|nightly)-[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  '^rust-(stable|beta|nightly)-with-std-[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  '^rust-mixed$'
  '^builder\.pl$'
  '^python3-[0-9.]+-env$'
  '^nix-shell(-env)?$'
)

# classify_build_plan: reads "<drv-name> <fod:true|false>" lines on stdin,
# prints "ALLOW fod|trivial <name>" or "BUILD <name>" per line, and returns 1
# when any line is BUILD. Pure, so --self-test can exercise it without nix.
classify_build_plan() {
  local name fod re verdict any=0
  while read -r name fod; do
    [ -n "$name" ] || continue
    verdict="BUILD"
    if [ "$fod" = true ]; then verdict="ALLOW fod"
    else for re in "${TRIVIAL_DRV_RES[@]}"; do
      if [[ $name =~ $re ]]; then verdict="ALLOW trivial"; break; fi
    done; fi
    echo "$verdict $name"
    [ "$verdict" = BUILD ] && any=1
  done
  return $any
}

if [ "${1:-}" = --self-test ]; then
  # Positive: the 13 derivations of run 20261218T211951Z (gpu-server-002, cold
  # store, wasm-recorder 78969c75 dev shell), with their fixed-output flags as
  # `nix derivation show` reported them. All must be allowed.
  cold=$'rust-std-1.90.0-wasm32-wasip1.tar.gz true\nrust-std-stable-2025-09-18 false\ncargo-1.90.0-x86_64-unknown-linux-gnu.tar.gz true\ncargo-stable-2025-09-18 false\nrustc-1.90.0-x86_64-unknown-linux-gnu.tar.gz true\nrustc-stable-2025-09-18 false\nrust-std-1.90.0-x86_64-unknown-linux-gnu.tar.gz true\nrust-std-stable-2025-09-18 false\nrust-stable-with-std-2025-09-18 false\nrust-mixed false\nbuilder.pl false\npython3-3.13.12-env false\nnix-shell false'
  out=$(printf '%s\n' "$cold" | classify_build_plan) || { echo "SELF-TEST FAIL: cold plan stopped"; echo "$out"; exit 1; }
  [ "$(grep -c '^ALLOW' <<<"$out")" -eq 13 ] || { echo "SELF-TEST FAIL: expected 13 ALLOW"; echo "$out"; exit 1; }
  # Negative controls: each must stop on its own, including the from-source
  # rustc that the old count-based guard existed to catch, and a .tar.gz
  # name that is NOT fixed-output (the name alone must never exempt it).
  for bad in 'rustc-1.90.0 false' 'rustc-unwrapped-1.90.0 false' 'gcc-14.3.0 false' \
             'nim-2.2.4 false' 'rust-std-1.90.0-x86_64-unknown-linux-gnu.tar.gz false' \
             'rust-mixed-evil false' 'xrust-mixed false'; do
    if printf '%s\n' "$cold" "$bad" | classify_build_plan >/dev/null; then
      echo "SELF-TEST FAIL: '$bad' was allowed"; exit 1; fi
  done
  echo "SELF-TEST OK: 13 cold-store derivations allowed, 7 compiles stopped"
  exit 0
fi
BASE="$HOME/m/bt-evm-stylus-run"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
RUN="$BASE/run-$STAMP"
LOG="$BASE/logs/run-$STAMP.log"
mkdir -p "$BASE/logs" "$RUN"
echo "OWNER bt-evm-stylus@blocktracer-mgr $STAMP" > "$RUN/OWNER"
exec > >(tee -a "$LOG") 2>&1
cleanup() { rc=$?; chmod -R u+w "$RUN" 2>/dev/null || true; rm -rf "$RUN"; echo "== exit $rc; run dir removed; log: $LOG"; }
trap cleanup EXIT

floor() {
  local avail; avail=$(df -BG --output=avail "$HOME" | tail -1 | tr -dc 0-9)
  echo "== df /home: ${avail} GB free (floor ${FLOOR_GB} GB) before: $1"
  if [ "$avail" -lt "$FLOOR_GB" ]; then echo "STOP: under the floor"; exit 3; fi
}

clone() { # name rev
  mkdir -p "$RUN/$1"; git -C "$RUN/$1" init -q
  git -C "$RUN/$1" fetch -q --depth 1 "https://github.com/metacraft-labs/$1" "$2"
  git -C "$RUN/$1" checkout -q --detach FETCH_HEAD
  echo "== $1 @ $(git -C "$RUN/$1" rev-parse HEAD)"
}

floor "clone"
clone codetracer-wasm-recorder "$RECORDER_REV"
for n in "${!SIBLINGS[@]}"; do clone "$n" "${SIBLINGS[$n]}"; done

export TMPDIR="$RUN/tmp" GOCACHE="$RUN/gocache" GOMODCACHE="$RUN/gomod" GOTMPDIR="$RUN/tmp"
mkdir -p "$TMPDIR"

floor "dry-run"
command -v jq >/dev/null || { echo "STOP: jq is needed to classify the dry-run"; exit 4; }
for d in codetracer-wasm-recorder codetracer-trace-format-nim; do
  plan=$(cd "$RUN/$d" && nix build --dry-run --no-link ".#devShells.$(nix eval --impure --raw --expr builtins.currentSystem).default" 2>&1 || true)
  if printf '%s\n' "$plan" | grep -q '^error:'; then printf '%s\n' "$plan"; echo "STOP: $d dry-run failed"; exit 4; fi
  drvs=$(printf '%s\n' "$plan" | sed -n '/will be built:/,/will be fetched/p' | grep -o '/nix/store/[^ ]*\.drv' || true)
  echo "== $d dev shell: $(grep -c . <<<"$drvs" || true) derivation(s) listed to build"
  [ -z "$drvs" ] && continue
  # One line per derivation: its name and whether any output is fixed-output
  # (carries a hash). Handles both `nix derivation show` layouts (top-level
  # keys, and the 2.3x {"derivations": ...} wrapper).
  # shellcheck disable=SC2086 # one argument per derivation path
  facts=$(nix derivation show $drvs | jq -r '(.derivations // .) | to_entries[]
    | "\(.value.name) \([.value.outputs[] | has("hash") or has("outputHash")] | any)"')
  [ "$(grep -c . <<<"$facts")" -eq "$(grep -c . <<<"$drvs")" ] \
    || { echo "STOP: could not classify every derivation of $d"; printf '%s\n' "$facts"; exit 4; }
  if ! printf '%s\n' "$facts" | classify_build_plan; then
    echo "STOP: $d would compile the BUILD derivation(s) above locally (Attic miss?)"; exit 4; fi
done

floor "heavy step"
# The step itself, as a file, so no command line is quoted three levels deep.
cat > "$RUN/step.sh" <<'STEP'
set -euo pipefail
cd "$RUN/codetracer-trace-format-nim"
nix develop --command nimble buildCtPrint
cd "$RUN/codetracer-wasm-recorder"
nix develop --command bash -c 'go version && go test -count=1 -v ./internal/stylus/ ./cmd/wazero/' > "$RUN/go-test.out" 2>&1
STEP
export RUN
set +e
~/dotfiles/bin/heavy-slot --timeout 90m --mem 8 -- bash "$RUN/step.sh"
rc=$?
set -e
echo "== heavy step rc=$rc"
grep -E -- '^(--- (FAIL|SKIP)|ok |FAIL|PASS)' "$RUN/go-test.out" || true
tail -n 40 "$RUN/go-test.out" || true
floor "after"
grep -cE -- '--- PASS' "$RUN/go-test.out" | sed 's/^/== PASS lines: /' || true
grep -cE -- '--- SKIP' "$RUN/go-test.out" | sed 's/^/== SKIP lines: /' || true
grep -E -- '--- (FAIL|SKIP)' "$RUN/go-test.out" || true
exit $rc
