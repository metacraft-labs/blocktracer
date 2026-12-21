#!/usr/bin/env bash
# SIGTERM releases the publisher's lease (Publishing-And-Caching §2.5).
#
# A stand-in `aws` on PATH records every call. It answers everything before the
# lease as an empty bucket (the publisher reads the store back and scans before
# it takes any lease), grants the lease's conditional PUT, and then BLOCKS on
# the first call after it, so the publisher is provably HOLDING its lease when
# the signal arrives. It used to block on the first listing, which now comes
# before the lease: the signal then landed with no lease held, and the check
# read "lease deletes = 0" although the release logic was intact.
#
# The test requires, for SIGTERM, exactly one `delete-object` of that lease key,
# and no delete of it before it was taken. The negative control runs the same
# publish with SIGKILL, which no handler can see: the delete must NOT appear,
# or the check would pass without the handler.
#
# usage: tests/publish-sigterm-selftest.sh <blocktracer-publish binary> <tree>
set -euo pipefail
bin=$1; tree=$2
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/path"
cat > "$work/path/aws" <<'AWS'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
case "$*" in
  *"put-object"*"--key _leases/demo.lock "*) touch "$AWS_LOG.leased"; exit 0 ;;
  *"delete-object"*) exit 0 ;;
esac
if [ -e "$AWS_LOG.leased" ]; then touch "$AWS_LOG.held"; sleep 30; fi
case "$*" in
  *head-object*) echo "An error occurred (404) when calling the HeadObject operation: Not Found"; exit 254 ;;
  *get-object*|*" cp s3://"*) echo "An error occurred (NoSuchKey)"; exit 1 ;;
esac
exit 0
AWS
chmod +x "$work/path/aws"

lease="delete-object --bucket b --key _leases/demo.lock"
run() { # $1 = signal; prints "<deletes> <deletes-before-the-lease-put>"
  local log="$work/aws-$1.log"; : > "$log"
  AWS_LOG=$log PATH="$work/path:$PATH" "$bin" --tree "$tree" --backend s3 \
      --bucket b --chain demo --writer "w-$1" >/dev/null 2>&1 &
  local pid=$!
  # The wait ends when the lease is held or the publisher has exited, not after a
  # fixed delay: before the lease it decodes and judges every container it would
  # serve, which takes tens of seconds for the demo tree in a debug build. The
  # cap only stops a publisher that hangs.
  for _ in $(seq 3000); do
    [ -e "$log.held" ] && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  [ -e "$log.held" ] || { echo "FAIL: publisher never held its lease (see $log)" >&2; kill -KILL "$pid" 2>/dev/null || true; exit 1; }
  kill "-$1" "$pid"; wait "$pid" 2>/dev/null || true
  local deletes early put
  deletes=$(grep -c -- "$lease" "$log" || true)
  put=$(grep -n -m1 -- "put-object.*--key _leases/demo.lock " "$log" | cut -d: -f1)
  early=$(head -n "$((put - 1))" "$log" | grep -c -- "$lease" || true)
  echo "$deletes $early"
}
# A command substitution, so a failed `run` (exit 1) stops the script under `set -e`.
termOut=$(run TERM); killOut=$(run KILL)
read -r term termEarly <<< "$termOut"
read -r kill killEarly <<< "$killOut"
echo "SIGTERM: lease deletes = $term (before the lease was taken: $termEarly); SIGKILL (negative control): lease deletes = $kill"
[ "$termEarly" = 0 ] && [ "$killEarly" = 0 ] || { echo "FAIL: a lease delete preceded the lease"; exit 1; }
[ "$term" = 1 ] || { echo "FAIL: SIGTERM did not release the lease"; exit 1; }
[ "$kill" = 0 ] || { echo "FAIL: the control released a lease with no handler running"; exit 1; }
echo "OK: SIGTERM releases the held lease; SIGKILL cannot, so the check bites"
