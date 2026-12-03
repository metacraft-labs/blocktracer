#!/usr/bin/env bash
# SIGTERM releases the publisher's lease (Publishing-And-Caching §2.5).
#
# A stand-in `aws` on PATH records every call and BLOCKS on the first listing, so
# the publisher is provably holding its lease when the signal arrives. The test
# then requires a `delete-object` for exactly that lease key. The negative
# control runs the same publish with SIGKILL, which no handler can see: the
# delete must NOT appear, or the check would pass without the handler.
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
  *list-objects-v2*) touch "$AWS_LOG.listing"; sleep 30 ;;
  *head-object*) echo "An error occurred (404) when calling the HeadObject operation: Not Found"; exit 254 ;;
  *get-object*|*" cp s3://"*) echo "An error occurred (NoSuchKey)"; exit 1 ;;
esac
exit 0
AWS
chmod +x "$work/path/aws"

run() { # $1 = signal
  local log="$work/aws-$1.log"; : > "$log"
  AWS_LOG=$log PATH="$work/path:$PATH" "$bin" --tree "$tree" --backend s3 \
      --bucket b --chain demo --writer "w-$1" >/dev/null 2>&1 &
  local pid=$!
  for _ in $(seq 100); do [ -e "$log.listing" ] && break; sleep 0.1; done
  [ -e "$log.listing" ] || { echo "FAIL: publisher never reached its listing"; exit 1; }
  kill "-$1" "$pid"; wait "$pid" 2>/dev/null || true
  grep -c "delete-object --bucket b --key _leases/demo.lock" "$log" || true
}
term=$(run TERM); kill=$(run KILL)
echo "SIGTERM: lease deletes = $term; SIGKILL (negative control): lease deletes = $kill"
[ "$term" = 1 ] || { echo "FAIL: SIGTERM did not release the lease"; exit 1; }
[ "$kill" = 0 ] || { echo "FAIL: the control released a lease with no handler running"; exit 1; }
echo "OK: SIGTERM releases the held lease; SIGKILL cannot, so the check bites"
