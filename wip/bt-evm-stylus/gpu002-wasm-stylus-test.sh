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
#   * Toolchains come from the substituters (Attic). If the dev shell would
#     build more than MAX_LOCAL_DRVS derivations locally, the script stops
#     and lists them. It never compiles a toolchain.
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
MAX_LOCAL_DRVS=6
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
for d in codetracer-wasm-recorder codetracer-trace-format-nim; do
  plan=$(cd "$RUN/$d" && nix build --dry-run --no-link ".#devShells.$(nix eval --impure --raw --expr builtins.currentSystem).default" 2>&1 || true)
  n=$(printf '%s\n' "$plan" | sed -n '/will be built:/,/will be fetched/p' | grep -c '\.drv' || true)
  echo "== $d dev shell: $n derivation(s) to build locally"
  printf '%s\n' "$plan" | sed -n '/will be built:/,/will be fetched/p' | head -40
  if [ "$n" -gt "$MAX_LOCAL_DRVS" ]; then echo "STOP: $d would build $n derivations locally (Attic miss?)"; exit 4; fi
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
