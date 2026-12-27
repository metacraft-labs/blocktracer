#!/usr/bin/env bash
# MUTATIONS OF THE EXECUTED-CLASS BINDING RULE AND ITS DISPLAY GATE.
#
# The subject is the suite "a transaction whose executed classes are not pinned binds no
# class" in tests/tchainsnapshot.nim. Each mutation below is applied to a scratch copy of
# src/ (never to this tree), the test is compiled against it and that suite is run, and it
# must FAIL. A mutation the suite survives is a hole in the suite, and this script fails.
#
#   1. the rule switched off: no transaction is ever doubted;
#   2. a sidecar entry's executed-class source is not checked (a resolution measured with
#      the contract's CURRENT class binds);
#   2b. a sidecar entry is not checked against the row's own pinned record (one naming
#      another class for the address binds);
#   3. the ingest ignores the doubt where it publishes (bundles, positions, frames): both
#      of its guards removed, since either alone holds;
#   4. the ingest addresses a doubted trace under its classes' pointers, not the empty set;
#   5. the client ignores the txstate's withholding (it falls back to the class pointers);
#   6. the validator ignores the txstate's withholding.
#
# No mocks. The fixtures are read from this tree, through links.
set -euo pipefail
root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
work="$(mktemp -d "${TMPDIR:-/tmp}/execgate-mutation-XXXXXX")"
trap '[ -n "${KEEP_MUTATION_WORK:-}" ] || rm -rf "$work"' EXIT
suite_name='a transaction whose executed classes are not pinned binds no class'
suite="${suite_name}::*"

# The suite's own section of a run's output. Filtered, the binary still runs every other
# suite's "assertion count" test with nothing asserted, which fails, so the exit status
# says nothing about this suite: only its section is read.
section() {
  awk -v want="[Suite] ${suite_name}" '
    index($0, "[Suite] ") == 1 { inside = ($0 == want); next }
    inside { print }' "$1"
}

# mutate NAME FILE NEEDLE REPLACEMENT [NEEDLE2 REPLACEMENT2]: a second pair, in the same
# file, mutates two sites at once where they guard the same thing.
mutate() {
  local name="$1" file="$2" needle="$3" replacement="$4" needle2="${5:-}" replacement2="${6:-}"
  local dir="$work/$name"
  mkdir -p "$dir"
  cp -r "$root/src" "$root/tests" "$dir/"
  mkdir -p "$dir/tools"
  cp -r "$root/tools/chain" "$root/tools/verify" "$dir/tools/"
  cp "$root/config.nims" "$dir/"
  # Read-only inputs: the committed captures and the conformance kit.
  ln -s "$root/client" "$dir/client"
  ln -s "$root/conformance-kit" "$dir/conformance-kit"
  NEEDLE="$needle" REPLACEMENT="$replacement" NEEDLE2="$needle2" REPLACEMENT2="$replacement2" \
    python3 - "$dir/$file" <<'PY'
import os, sys
p = sys.argv[1]; s = open(p).read()
for n, r in ((os.environ['NEEDLE'], os.environ['REPLACEMENT']),
             (os.environ['NEEDLE2'], os.environ['REPLACEMENT2'])):
    if not n: continue
    if s.count(n) != 1:
        sys.exit(f'the mutation site is not exactly once in {p}: {n!r}')
    s = s.replace(n, r)
open(p, 'w').write(s)
PY
  if ! (cd "$dir" && nim c --hints:off --warnings:off -o:"$dir/t" tests/tchainsnapshot.nim) >"$dir/build.log" 2>&1; then
    echo "FAIL mutation $name does not build"; tail -5 "$dir/build.log"; return 1
  fi
  (cd "$dir" && ./t "$suite") >"$dir/log" 2>&1 || true
  section "$dir/log" >"$dir/section"
  grep -q '\[OK\]\|\[FAILED\]' "$dir/section" || { echo "FAIL mutation $name: the suite did not run"; tail -5 "$dir/log"; return 1; }
  grep -q '\[FAILED\]' "$dir/section" || { echo "FAIL mutation survived: $name"; return 1; }
  echo "ok   mutation: $name -> $(grep -c '\[FAILED\]' "$dir/section") case(s) RED"
}

# THE UNMUTATED SUITE PASSES, or no mutation result below means anything.
(cd "$root" && nim c --hints:off --warnings:off -o:"$work/t0" tests/tchainsnapshot.nim) >"$work/build0.log" 2>&1 \
  || { echo "FAIL the unmutated suite does not build"; tail -5 "$work/build0.log"; exit 1; }
(cd "$root" && "$work/t0" "$suite") >"$work/log0" 2>&1 || true
section "$work/log0" >"$work/section0"
if ! grep -q '\[OK\]' "$work/section0" || grep -q '\[FAILED\]' "$work/section0"; then
  echo "FAIL the unmutated suite does not pass"; grep -E '\[FAILED\]' "$work/section0"; exit 1
fi
echo "ok   unmutated: $(grep -c '\[OK\]' "$work/section0") case(s) green"

rc=0
mutate rule-off src/blocktracer/chain/source_display.nim \
  '  if not inScope: return ""
  if flagged: return ExecutedClassUnpinned' '  return ""' || rc=1
mutate entry-source-ignored src/blocktracer/chain/source_display.nim \
  '    if e.classId.len == 0 or e.source notin PinnedExecutedClassSources:' '    if false:' || rc=1
mutate entry-agreement-ignored src/blocktracer/chain/source_display.nim \
  '      if not agrees: return ExecutedClassUnpinned' '      discard agrees' || rc=1
# The ingest guards a doubted transaction's source twice: its classes are not shown
# (`classShownIn`), and its bundles and positions are not read (the bundle pre-pass). Either
# alone holds, so the two are removed together.
mutate ingest-gate-removed src/blocktracer/chain/ingest.nim \
  '    rec.classDoubt.len == 0 and
      classDecision(' '      classDecision(' \
  '    if txWithheld.len == 0 and (measuredSourceLevel or hasPostHocPositions or' \
  '    if (measuredSourceLevel or hasPostHocPositions or' || rc=1
mutate ingest-decision-over-classes src/blocktracer/chain/ingest.nim \
  '        if txWithheld.len > 0: newSeq[CodeEdge]() else: codeEdges' '        codeEdges' || rc=1
mutate client-ignores-txstate src/blocktracer_client/entities.nim \
  '    v.sourceWithheld = sourceWithheldMember(if v.hasState: st.node else: nil)' \
  '    v.sourceWithheld = ""' || rc=1
mutate validator-ignores-txstate src/blocktracer/validator.nim \
  '  v.currentTxWithheld = sourceWithheldMember(st)' '  discard' || rc=1
[ "$rc" -eq 0 ] && echo "executed-class-gate-mutation: PASS" || echo "executed-class-gate-mutation: FAIL"
exit "$rc"
