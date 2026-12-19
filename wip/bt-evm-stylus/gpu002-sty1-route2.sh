#!/usr/bin/env bash
# bt-evm-stylus@blocktracer-mgr — one heavy step on gpu-server-002:
#   codetracer-wasm-recorder dev shell +
#   `go vet ./internal/stylus/ ./cmd/wazero/` +
#   `go test -count=1 -v ./internal/stylus/ ./cmd/wazero/`
# Verifies Recorder-Stylus CXP-STY-1 step 2 (host-trace conformance as a hard
# failure, "route 2") at the recorder revision the review agent pushed. It is
# read-only toward every remote and makes no commits.
#
# Derived from blocktracer wip/bt-evm-stylus/gpu002-wasm-stylus-test.sh at
# origin/bt-evm-stylus-wip ced09102, keeping all of its guards. Changes:
#   * RECORDER_REV is the pushed tip of codetracer-wasm-recorder
#     cxp-sty-1-route2-conformance, set by the review agent; the script
#     refuses to run on the placeholder or on anything but a full sha
#     (--self-test runs regardless: it touches no revision).
#   * The step runs `go vet` before `go test`, and records each exit status
#     in its own file. A missing rc file means the step was killed.
#   * go vet's baseline on these packages was never measured, so vet GATES
#     only on findings in the .go files this change adds or modifies
#     (`git diff --name-only BASE_REV RECORDER_REV`); every other finding is
#     printed as INFO and does not fail the run. A vet that exits non-zero
#     with no file-attributed finding at all (it did not run) gates.
#     classify_vet is pure and covered by --self-test.
#   * It prints `== NAMED <plan test> PASS|FAIL|MISSING` for the two
#     CXP-STY-1 verification tests, and fails if either is not PASS, or if
#     the `--- PASS` count is below the baseline (153 at 78969c75, run
#     20261218T212236Z) plus the NEW_PASS_LINES this change adds.
#
# Pinned inputs: the recorder at RECORDER_REV, and its siblings at the
# revisions RECORDER_REV's repro.lock records. These differ from the
# baseline's (78969c75 pinned trace-format 2f01e602, trace-format-nim
# a1fb362b): the push gate required the branch to re-pin its locks at the
# workspace's sibling checkouts, in a commit of its own on top of the change
# (78a79777, parent 971bed6c). Every clone is shallow and fetched by exact
# sha.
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

RECORDER_REV=78a797776d7e564a1f27846bc42a3e8faf5b9ca0
# The recorder revision the change is measured against (the baseline run's),
# used only to list the files the change touches, for the vet gate.
BASE_REV=78969c75847c2296eff795aebd824159c6c771f6
# The baseline `--- PASS` count (wasm-recorder 78969c75, gpu-server-002, run
# 20261218T212236Z: 153 PASS, 0 SKIP, 0 FAIL) and the lines this change adds:
# five tests in internal/stylus/stylus_conformance_test.go and two in
# cmd/wazero/stylus_conformance_test.go, none with subtests (no t.Run).
BASELINE_PASS=153
NEW_PASS_LINES=7
# The CXP-STY-1 verification tests: "<plan name>=<Go test function>".
NAMED_TESTS=(
  test_a_substituted_binary_fails_host_trace_conformance=TestASubstitutedBinaryFailsHostTraceConformance
  test_a_replay_with_nothing_to_compare_is_not_reported_as_conforming=TestAReplayWithNothingToCompareIsNotReportedAsConforming
)
declare -A SIBLINGS=(
  [codetracer-trace-format]=ed24b187cd3d322b6eae3b66ad6fb1f0af0c1057
  [codetracer-trace-format-nim]=455a472630397b75ace84160566f18b992635e10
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

# classify_vet CHANGED_LIST VET_OUT VET_RC: prints "GATE <line>" for a vet
# finding in a file listed (one repo-relative path per line) in CHANGED_LIST,
# "INFO <line>" for any other finding, and returns 1 when anything gates. A
# non-zero VET_RC with no file-attributed finding gates too: vet did not run
# to completion, so "no finding in a changed file" would be vacuous. Paths
# are normalised from vet's spellings ("vet: " prefix, "./", or absolute
# under VET_ROOT). Pure, so --self-test exercises it.
classify_vet() {
  local line path f any=0 findings=0
  while IFS= read -r line; do
    path=${line#vet: }; path=${path#./}; path=${path#"${VET_ROOT:-/nonexistent}"/}
    [[ $path =~ ^([^:[:space:]]+\.go):[0-9]+(:[0-9]+)?: ]] || continue
    findings=$((findings + 1)); f=${BASH_REMATCH[1]}
    if grep -qxF -- "$f" "$1"; then echo "GATE $line"; any=1; else echo "INFO $line"; fi
  done < "$2"
  if [ "$3" != 0 ] && [ "$findings" -eq 0 ]; then
    echo "GATE go vet exited $3 with no file-attributed finding (it did not run to completion)"; any=1
  fi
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
  # classify_vet: a scratch directory of its own, removed on the way out.
  st=$(mktemp -d); VET_ROOT=/r/rec
  printf '%s\n' cmd/wazero/wazero.go internal/stylus/conformance.go > "$st/changed"
  # Pre-existing findings only (other files): informational, rc 1 from vet.
  printf '%s\n' '# github.com/tetratelabs/wazero/cmd/wazero' \
    'cmd/wazero/other.go:10:2: unreachable code' \
    './internal/stylus/stylus.go:3:1: something' > "$st/old"
  out=$(classify_vet "$st/changed" "$st/old" 1) || { echo "SELF-TEST FAIL: pre-existing vet findings gated"; echo "$out"; rm -rf "$st"; exit 1; }
  [ "$(grep -c '^INFO' <<<"$out")" -eq 2 ] || { echo "SELF-TEST FAIL: expected 2 INFO"; echo "$out"; rm -rf "$st"; exit 1; }
  # Clean vet: nothing to say, passes.
  : > "$st/clean"
  classify_vet "$st/changed" "$st/clean" 0 >/dev/null || { echo "SELF-TEST FAIL: clean vet gated"; rm -rf "$st"; exit 1; }
  # Negative controls: each spelling of a finding in a changed file gates,
  # and a failed vet with no findings at all gates.
  for bad in 'cmd/wazero/wazero.go:5:1: x' './internal/stylus/conformance.go:7: y' \
             'vet: cmd/wazero/wazero.go:9:3: undefined: z' '/r/rec/internal/stylus/conformance.go:1:1: w'; do
    printf '%s\n' 'cmd/wazero/other.go:10:2: unreachable code' "$bad" > "$st/bad"
    if classify_vet "$st/changed" "$st/bad" 1 >/dev/null; then echo "SELF-TEST FAIL: '$bad' did not gate"; rm -rf "$st"; exit 1; fi
  done
  printf '%s\n' 'go: downloading something' 'go: module lookup failed' > "$st/broken"
  if classify_vet "$st/changed" "$st/broken" 1 >/dev/null; then echo "SELF-TEST FAIL: a vet that did not run passed"; rm -rf "$st"; exit 1; fi
  # A changed file must match whole, not as a suffix of another path.
  printf '%s\n' 'xcmd/wazero/wazero.go:5:1: x' > "$st/suffix"
  classify_vet "$st/changed" "$st/suffix" 1 >/dev/null || { echo "SELF-TEST FAIL: a path suffix gated"; rm -rf "$st"; exit 1; }
  rm -rf "$st"
  echo "SELF-TEST OK: 13 cold-store derivations allowed, 7 compiles stopped; vet: 2 pre-existing findings informational, 5 gating cases gated"
  exit 0
fi

if [ "$RECORDER_REV" = __SET_BY_REVIEW__ ] || ! [[ $RECORDER_REV =~ ^[0-9a-f]{40}$ ]]; then
  echo "STOP: RECORDER_REV is '$RECORDER_REV'; set it to the full sha of the pushed recorder commit" >&2
  exit 2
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

# The files this change adds or modifies, for the vet gate. The base is
# fetched shallow too: a tree diff needs both trees, not the history.
git -C "$RUN/codetracer-wasm-recorder" fetch -q --depth 1 \
  https://github.com/metacraft-labs/codetracer-wasm-recorder "$BASE_REV"
git -C "$RUN/codetracer-wasm-recorder" diff --name-only "$BASE_REV" HEAD -- '*.go' > "$RUN/changed-go-files"
echo "== .go files changed since $BASE_REV (vet gates on these):"; cat "$RUN/changed-go-files"
[ -s "$RUN/changed-go-files" ] || { echo "STOP: no changed .go file; the vet gate would be vacuous"; exit 4; }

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
# vet and test each leave their own rc file; the outer script reads them, so
# a vet failure does not hide the test run and a killed step shows as a
# missing rc file rather than as a result.
nix develop --command bash -c '
  go version
  go vet ./internal/stylus/ ./cmd/wazero/ > "$RUN/go-vet.out" 2>&1; echo $? > "$RUN/go-vet.rc"
  go test -count=1 -v ./internal/stylus/ ./cmd/wazero/ > "$RUN/go-test.out" 2>&1; echo $? > "$RUN/go-test.rc"
'
STEP
export RUN
set +e
~/dotfiles/bin/heavy-slot --timeout 90m --mem 8 -- bash "$RUN/step.sh"
rc=$?
set -e
echo "== heavy step rc=$rc"
fail=0
[ "$rc" -eq 0 ] || fail=1
if [ -f "$RUN/go-test.rc" ]; then echo "== go-test rc=$(cat "$RUN/go-test.rc")"; [ "$(cat "$RUN/go-test.rc")" = 0 ] || fail=1
else echo "== go-test rc=MISSING (the step did not reach it, or was killed)"; fail=1; fi
if [ -f "$RUN/go-vet.rc" ]; then
  echo "== go-vet rc=$(cat "$RUN/go-vet.rc") (gates only on findings in changed files)"
  echo "== go vet output:"; cat "$RUN/go-vet.out" 2>/dev/null || true
  touch "$RUN/go-vet.out"
  if VET_ROOT="$RUN/codetracer-wasm-recorder" classify_vet "$RUN/changed-go-files" "$RUN/go-vet.out" "$(cat "$RUN/go-vet.rc")" > "$RUN/go-vet.classified"; then
    echo "== go-vet gate: PASS"
  else
    echo "== go-vet gate: FAIL"; fail=1
  fi
  sed 's/^/== vet /' "$RUN/go-vet.classified"
else echo "== go-vet rc=MISSING (the step did not reach it, or was killed)"; fail=1; fi
touch "$RUN/go-test.out"
grep -E -- '^(--- (FAIL|SKIP)|ok |FAIL|PASS)' "$RUN/go-test.out" || true
tail -n 40 "$RUN/go-test.out" || true
floor "after"
pass=$(grep -cE -- '--- PASS' "$RUN/go-test.out" || true)
skip=$(grep -cE -- '--- SKIP' "$RUN/go-test.out" || true)
echo "== PASS lines: $pass (floor $((BASELINE_PASS + NEW_PASS_LINES)) = $BASELINE_PASS baseline + $NEW_PASS_LINES new)"
echo "== SKIP lines: $skip"
grep -E -- '--- (FAIL|SKIP)' "$RUN/go-test.out" || true
[ "$pass" -ge $((BASELINE_PASS + NEW_PASS_LINES)) ] || { echo "== PASS count below the floor"; fail=1; }
for pair in "${NAMED_TESTS[@]}"; do
  plan=${pair%%=*} fn=${pair#*=}
  if grep -qE -- "^--- PASS: $fn \(" "$RUN/go-test.out"; then verdict=PASS
  elif grep -qE -- "^--- FAIL: $fn \(" "$RUN/go-test.out"; then verdict=FAIL
  else verdict=MISSING; fi
  echo "== NAMED $plan $verdict ($fn)"
  [ "$verdict" = PASS ] || fail=1
done
echo "== verdict: $([ "$fail" -eq 0 ] && echo PASS || echo FAIL)"
exit $fail
