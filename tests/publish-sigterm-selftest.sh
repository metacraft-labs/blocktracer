#!/usr/bin/env bash
# SIGTERM releases the publisher's lease (Publishing-And-Caching §2.5).
#
# A stand-in `aws` on PATH plays the object store and records every call, in
# order, in one log. It answers everything before the lease as an empty bucket
# (the publisher reads the store back and scans before it takes any lease). It
# grants the lease's put-object ONLY when that put is the conditional create
# (`--if-none-match *`), and then writes a named line into the log:
#
#     STORE: LEASE HELD key=_leases/demo.lock (conditional put granted)
#
# It BLOCKS on the first call after that, so the publisher is provably HOLDING
# its lease when the signal arrives. The check requires, in this order:
#
#   1. the LEASE HELD line, before any signal is sent. Without it the run fails
#      by name and no signal is sent: a signal that lands before the lease is
#      taken proves nothing about releasing one;
#   2. no delete of the lease key before that line, and none between it and the
#      signal;
#   3. for SIGTERM, exactly one delete of the lease key after the signal.
#
# The negative control sends SIGKILL, which no handler can see. The delete must
# NOT appear there, or the check would pass without the handler.
#
# usage: tests/publish-sigterm-selftest.sh <blocktracer-publish binary> <tree>
#        tests/publish-sigterm-selftest.sh --mutants <blocktracer-publish binary> <tree>
#
# `--mutants` also proves that each check bites, from the repository root (it
# compiles two publisher variants with `nim`). Each mutant must fail on ITS OWN
# named line; one that fails on a different line counts as a MISS:
#
#   M1  the publisher with its SIGTERM handler not installed
#                                      -> "FAIL: SIGTERM did not release the lease"
#   M2  a store that never grants the lease
#                                      -> "FAIL: lease never held; signal not sent"
#   M3  the publisher's lease put without `--if-none-match`
#                                      -> "FAIL: lease put was not conditional"
set -euo pipefail

mutants=0
if [ "${1:-}" = "--mutants" ]; then mutants=1; shift; fi
bin=${1:?usage: publish-sigterm-selftest.sh [--mutants] <binary> <tree>}
tree=${2:?usage: publish-sigterm-selftest.sh [--mutants] <binary> <tree>}
bin=$(cd "$(dirname "$bin")" && pwd)/$(basename "$bin")
tree=$(cd "$tree" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/path"

# The store. STUB_STORE_MODE=never-grant answers the lease put as a held lease
# (PreconditionFailed); it exists for mutant M2 and can only make the check fail.
cat > "$work/path/aws" <<'AWS'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
case "$*" in
  *"put-object"*"--key _leases/demo.lock "*)
    if [ "${STUB_STORE_MODE:-}" = never-grant ]; then
      echo "An error occurred (PreconditionFailed) when calling the PutObject operation: At least one of the pre-conditions you specified did not hold" >&2
      exit 254
    fi
    case " $* " in
      *" --if-none-match * "*)
        echo "STORE: LEASE HELD key=_leases/demo.lock (conditional put granted)" >> "$AWS_LOG"
        touch "$AWS_LOG.leased"; exit 0 ;;
    esac
    echo "STORE: LEASE PUT NOT CONDITIONAL key=_leases/demo.lock (refused)" >> "$AWS_LOG"
    touch "$AWS_LOG.unconditional"
    echo "An error occurred (InvalidRequest): the stand-in store grants a lease only to a conditional put" >&2
    exit 254 ;;
  *"delete-object"*) exit 0 ;;
esac
if [ -e "$AWS_LOG.leased" ]; then touch "$AWS_LOG.held"; sleep 30; fi
case "$*" in
  *head-object*) echo "An error occurred (404) when calling the HeadObject operation: Not Found"; exit 254 ;;
  *get-object*|*" cp s3://"*) echo "An error occurred (NoSuchKey)"; exit 1 ;;
  *list-objects-v2*IsTruncated*) echo '{"keys": null, "truncated": false, "next": null}' ;;
esac
exit 0
AWS
chmod +x "$work/path/aws"

held_line="STORE: LEASE HELD key=_leases/demo.lock (conditional put granted)"
lease_delete="delete-object --bucket b --key _leases/demo.lock"

# count_deletes <log> <from-line-exclusive> <to-line-exclusive>; 0 = end of file.
count_deletes() {
  awk -v a="$2" -v b="$3" -v pat="$lease_delete" \
    'NR > a && (b == 0 || NR < b) && index($0, pat) { n++ } END { print n + 0 }' "$1"
}

# check <publisher> <signal> [store mode]. Prints the evidence; the LAST line is
# either "OK ..." or "FAIL: ...". Returns 0 only on OK.
check() {
  local pub=$1 sig=$2 mode=${3:-}
  local log="$work/aws-$sig-$RANDOM.log"; : > "$log"
  AWS_LOG=$log STUB_STORE_MODE=$mode PATH="$work/path:$PATH" "$pub" --tree "$tree" \
      --backend s3 --bucket b --chain demo --writer "w-$sig" >/dev/null 2>&1 &
  local pid=$!
  # The wait ends when the publisher blocks while holding the lease, when the
  # store refuses an unconditional lease put, or when the publisher exits; not
  # after a fixed delay. Before the lease it decodes and judges every container
  # it would serve, which takes tens of seconds for the demo tree in a debug
  # build. The cap only stops a publisher that hangs.
  for _ in $(seq 3000); do
    [ -e "$log.held" ] || [ -e "$log.unconditional" ] && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  if [ -e "$log.unconditional" ]; then
    kill -KILL "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
    grep -m1 "LEASE PUT NOT CONDITIONAL" "$log" || true
    echo "FAIL: lease put was not conditional; signal not sent"; return 1
  fi
  local held
  held=$(grep -n -m1 -xF -- "$held_line" "$log" | cut -d: -f1 || true)
  if [ -z "$held" ] || [ ! -e "$log.held" ]; then
    kill -KILL "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
    echo "FAIL: lease never held; signal not sent"; return 1
  fi
  echo "$sig run, store log line $held: $held_line"
  echo "SELFTEST: SIGNAL $sig SENT" >> "$log"
  local sent; sent=$(wc -l < "$log")
  kill "-$sig" "$pid"; wait "$pid" 2>/dev/null || true
  local before between after
  before=$(count_deletes "$log" 0 "$held")
  between=$(count_deletes "$log" "$held" "$sent")
  after=$(count_deletes "$log" "$sent" 0)
  echo "$sig run, lease deletes: before held = $before, held..signal = $between, after signal = $after"
  [ "$before" = 0 ] || { echo "FAIL: the lease was deleted before it was held"; return 1; }
  [ "$between" = 0 ] || { echo "FAIL: the lease was deleted before the signal"; return 1; }
  case "$sig" in
    TERM) [ "$after" = 1 ] || { echo "FAIL: SIGTERM did not release the lease"; return 1; } ;;
    KILL) [ "$after" = 0 ] || { echo "FAIL: the control released a lease with no handler running"; return 1; } ;;
  esac
  echo "OK: $sig"
}

out=$(check "$bin" TERM) || { echo "$out"; exit 1; }
echo "$out"
out=$(check "$bin" KILL) || { echo "$out"; exit 1; }
echo "$out"
echo "OK: the lease was held (named store line) before the signal; SIGTERM released it exactly once; SIGKILL cannot, so the check bites"

[ "$mutants" = 1 ] || exit 0

# ── The mutants: each must fail on its own named line. ─────────────────────
[ -f src/blocktracer_publish.nim ] || { echo "FAIL: --mutants runs from the repository root"; exit 1; }
# mutant_build <name> <file> <exact line to change> <replacement>. The line must
# occur exactly once, or the mutant would not be the one described above.
mutant_build() {
  local name=$1 file=$2 from=$3 to=$4 dir="$work/$1"
  mkdir -p "$dir"
  cp -a src tools config.nims blocktracer.nimble "$dir/"
  local n; n=$(grep -cxF -- "$from" "$dir/$file" || true)
  [ "$n" = 1 ] || { echo "FAIL: $name: the line to mutate occurs $n times in $file"; return 1; }
  awk -v from="$from" -v to="$to" '$0 == from { print to; next } { print }' \
    "$dir/$file" > "$dir/$file.new" && mv "$dir/$file.new" "$dir/$file"
  (cd "$dir" && nim c --parallelBuild:"${RUNQUOTA_RUN_WIDTH:-0}" --hints:off --warnings:off -o:"$dir/publisher" src/blocktracer_publish.nim) \
    > "$dir/build.log" 2>&1 || { echo "FAIL: $name did not compile (see $dir/build.log)"; tail -20 "$dir/build.log"; return 1; }
}
missed=0
expect() { # <name> <wanted FAIL line> <publisher> [store mode]
  local name=$1 want=$2 pub=$3 mode=${4:-} got
  if got=$(check "$pub" TERM "$mode"); then
    echo "MISS $name: the check passed against the mutant"; missed=1; return
  fi
  got=$(printf '%s\n' "$got" | tail -1)
  case "$got" in
    "$want"*) echo "KILLED $name: $got" ;;
    *) echo "MISS $name: killed by another line: $got (wanted: $want)"; missed=1 ;;
  esac
}
mutant_build M1 src/blocktracer_publish.nim "  signal(SIGTERM, onTerm)" "  discard # mutant M1: no SIGTERM handler"
mutant_build M3 src/blocktracer/publish/objectstore.nim \
  '    "--key", s.fullKey(key), "--if-none-match", "*",' \
  '    "--key", s.fullKey(key),'
expect M1 "FAIL: SIGTERM did not release the lease" "$work/M1/publisher"
expect M2 "FAIL: lease never held; signal not sent" "$bin" never-grant
expect M3 "FAIL: lease put was not conditional" "$work/M3/publisher"
[ "$missed" = 0 ] || { echo "FAIL: a mutant was not killed by its own check"; exit 1; }
echo "OK: M1, M2 and M3 each fail on their own named line"
