#!/usr/bin/env bash
# verify.sh ORIGIN W SLUG FIRST MANIFESTS [NDATA NPAGES]   env: JQ (bin dir)
# Read-only post-publish verification of an opening, over public HTTPS, against the local
# opening tree $W/tree (run as a user that can read it). Nothing is written to any store.
#   1. the pointer: generation and head equal the tree's, and the served bytes equal the tree's
#   2. every trace manifest and every trace container (t/**); each count must equal MANIFESTS
#      (ONLY_TRACES=1 stops after this step; ONLY_KEYS=FILE checks only the keys in FILE)
#   3. NDATA random data objects (non-.html, not a pointer) and NPAGES random pages, byte for
#      byte as served: trace containers are fetched with Accept-Encoding: br and must come
#      back with the Content-Encoding their manifest declares; everything else as identity
#   4. routes: /<slug>/, a history block (< FIRST), a follower block (> FIRST), a tx page,
#      every reorged height in $REORGS (canonical block page and its list page), and the
#      deepest block and tx list pages (byte-compared too)
# Self-test first: a flipped byte and an absent key must both be detected, or the run fails.
# Exit 0 only if every check passed and no count is below its floor.
set -uo pipefail
ORIGIN=$1 W=$2 SLUG=$3 FIRST=$4 MANIFESTS=$5 NDATA=${6:-2000} NPAGES=${7:-2000}
export PATH="$JQ:$PATH"
REORGS=${REORGS:-/var/tmp/bt-cutover/reorged-blocks.txt}
T=$W/tree; P=16
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
log() { echo "verify[$SLUG] $(date -u +%H:%M:%S) $*"; }
FAIL=0; fail() { FAIL=$((FAIL+1)); log "FAIL $*"; }
GEN=$(jq -r .generation "$T/d/$SLUG/current.json"); HEAD=$(jq -r .head.height "$T/d/$SLUG/current.json")
HEADHASH=$(jq -r .head.hash "$T/d/$SLUG/current.json")
log "origin $ORIGIN, tree generation $GEN head $HEAD"

# fetch OUT HDR URL [curl args...]: GET with up to 3 retries (backoff 2, 4, 8 s) on http 000 or 5xx only,
# each retry logged to stderr (the journal); a 2xx/3xx/4xx returns at once. Prints the final code.
fetch() {
  local out=$1 hdr=$2 url=$3; shift 3; local c try
  for try in 0 1 2 3; do
    c=$(curl -s "$@" -D "$hdr" -o "$out" -w '%{http_code}' "$url")
    [[ "$c" == 000 || "$c" == 5?? ]] || break
    (( try < 3 )) && { echo "verify[retry] ${url#$ORIGIN} http $c, retry $((try+1))/3 in $((2 << try)) s" >&2; sleep $((2 << try)); }
  done
  echo "$c"
}
export -f fetch

# check KEY: fetch ORIGIN/KEY and compare with $T/KEY byte for byte; prints "PASS key" or "FAIL key why"
check() {
  local key=$1 local_file=${2:-$T/$1} enc="" ae=identity got
  if [[ "$key" == t/*/trace.ct ]]; then
    enc=$(jq -r '.container.encoding // ""' "$(dirname "$T/$key")/manifest.json")
    [[ -n "$enc" ]] && ae=$enc
  fi
  local b; b=$(mktemp -p "$D"); local h=$b.h
  local code; code=$(fetch "$b" "$h" "$ORIGIN/$key?verify=$RANDOM$RANDOM" -H "Accept-Encoding: $ae")
  got=$(grep -i '^content-encoding:' "$h" | tr -d '\r' | awk '{print tolower($2)}')
  if [[ "$code" != 200 ]]; then echo "FAIL $key http $code"
  elif [[ -n "$enc" && "$got" != "$enc" ]]; then echo "FAIL $key content-encoding '$got' != '$enc'"
  elif [[ -z "$enc" && -n "$got" && "$got" != identity ]]; then echo "FAIL $key served with content-encoding '$got'"
  elif ! cmp -s "$b" "$local_file"; then echo "FAIL $key bytes differ ($(stat -c%s "$b") vs $(stat -c%s "$local_file"))"
  else echo "PASS $key"; fi
  rm -f "$b" "$h"
}
export -f check; export ORIGIN T D
batch() { # batch NAME FILE FLOOR: check every key in FILE, P at a time
  local name=$1 f=$2 floor=$3
  xargs -a "$f" -P $P -I{} bash -c 'check "$@"' _ {} > "$D/$name.res"
  local n pass; n=$(wc -l < "$D/$name.res"); pass=$(grep -c '^PASS' "$D/$name.res")
  log "$name: $pass/$n passed (floor $floor)"
  awk '/^FAIL/ && n++ < 5 {print "    " $0}' "$D/$name.res"
  [[ "$pass" == "$n" ]] || fail "$name: $((n-pass)) failed"
  [[ "$n" -ge "$floor" ]] || fail "$name: only $n checked, floor $floor"
}

# 0. self-test: the comparison must be able to fail
M1=$T/d/$SLUG/current.json
cp "$M1" "$D/flip"; printf '\x00' | dd of="$D/flip" bs=1 seek=0 conv=notrunc status=none
r=$(check "${M1#$T/}" "$D/flip"); [[ "$r" == FAIL* ]] || fail "self-test: a flipped byte was not detected ($r)"
r=$(check "${M1#$T/}"); [[ "$r" == PASS* ]] || fail "self-test: the unmodified pointer did not pass ($r)"
r=$(check "$SLUG/blocks/from/999999999/index.html" "$M1"); [[ "$r" == *"http 404"* ]] || fail "self-test: an absent key was not detected ($r)"
log "self-test done (flipped byte, untouched file, absent key)"

# 1. the pointer
r=$(check "d/$SLUG/current.json"); [[ "$r" == PASS* ]] || fail "pointer: $r"
log "pointer: $r ($GEN, head $HEAD)"

# ONLY_KEYS=FILE: after the self-test and the pointer, check exactly the keys in FILE (a re-check of
# named failures), floor = their count, and stop.
if [[ -n "${ONLY_KEYS:-}" ]]; then
  batch only-keys "$ONLY_KEYS" "$(wc -l < "$ONLY_KEYS")"
  [[ $FAIL == 0 ]] && { log "VERIFIED (keys only, $(wc -l < "$ONLY_KEYS")): 0 failures"; exit 0; }
  log "NOT VERIFIED: $FAIL failure(s)"; exit 1
fi

# 2. every manifest
(cd "$T" && find t -name manifest.json 2>/dev/null) > "$D/manifests"
[[ $(wc -l < "$D/manifests") == "$MANIFESTS" ]] || fail "tree has $(wc -l < "$D/manifests") manifests, expected $MANIFESTS"
batch manifests "$D/manifests" "$MANIFESTS"

# 2b. every trace container, byte for byte as served (brotli stays brotli); same count as the manifests
(cd "$T" && find t -name trace.ct 2>/dev/null) > "$D/containers"
[[ $(wc -l < "$D/containers") == "$MANIFESTS" ]] || fail "tree has $(wc -l < "$D/containers") containers, expected $MANIFESTS"
batch containers "$D/containers" "$MANIFESTS"
[[ -n "${ONLY_TRACES:-}" ]] && { [[ $FAIL == 0 ]] && { log "VERIFIED (traces only): 0 failures"; exit 0; }; log "NOT VERIFIED: $FAIL failure(s)"; exit 1; }

# 3. random data objects and pages
(cd "$T" && find . -type f ! -name '*.html' ! -path './registry/*' ! -name current.json ! -name manifest.json | sed 's|^\./||') > "$D/data.all"
(cd "$T" && find . -type f -name '*.html' | sed 's|^\./||') > "$D/pages.all"
shuf -n "$NDATA" "$D/data.all" > "$D/data"; shuf -n "$NPAGES" "$D/pages.all" > "$D/pages"
log "data sample: $(wc -l < "$D/data") of $(wc -l < "$D/data.all"), $(grep -c "/trace.ct$" "$D/data") trace containers"
batch data "$D/data" "$NDATA"
batch pages "$D/pages" "$NPAGES"

# 4. routes
route() { # route NAME PATH [MUST_CONTAIN...]
  local name=$1 path=$2; shift 2
  local code; code=$(fetch "$D/r" "$D/r.h" "$ORIGIN$path?verify=$RANDOM")
  [[ "$code" == 200 ]] || { fail "route $name $path: http $code"; return; }
  for s in "$@"; do grep -q -- "$s" "$D/r" || { fail "route $name $path: no '$s'"; return; }; done
  log "route $name $path: 200${*:+, contains $*}"
}
hashAt() { jq -r --arg h "$1" '.heights[$h] // empty' "$T/d/$SLUG/g/$GEN/height/$(($1/1000)).json"; }
listOf() { echo $(( $1 + (24 - $1 % 25 + 25) % 25 )); }
route front "/$SLUG/" "$HEADHASH"
for H in $((FIRST/2)) $(((FIRST+HEAD)/2)); do
  h=$(hashAt $H); [[ -n "$h" ]] || { fail "no hash for height $H in the tree"; continue; }
  route "block@$H" "/$SLUG/block/$h/" "$h" "$H"
done
tx=$(grep -o "/$SLUG/tx/0x[0-9a-f]*" "$T/$SLUG/index.html" | awk 'NR==1')
[[ -n "$tx" ]] && route tx "$tx/" "${tx##*/}" || fail "no tx link on the tree's front page"
NR=0
while read -r s H _; do
  [[ "$s" == "$SLUG" ]] || continue
  (( H <= HEAD )) || { log "reorg@$H: above the head $HEAD, not in this opening"; continue; }
  NR=$((NR+1))
  h=$(hashAt "$H"); [[ -n "$h" ]] || { fail "reorg $H: no canonical hash in the tree"; continue; }
  route "reorg@$H" "/$SLUG/block/$h/" "$h"
  route "reorg-list@$H" "/$SLUG/blocks/from/$(listOf "$H")/" "$h"
done < "$REORGS"
log "reorged heights checked: $NR"
for kind in blocks txs; do
  c=$(ls "$T/$SLUG/$kind/from" | sort -n | awk 'NR==1')
  r=$(check "$SLUG/$kind/from/$c/index.html"); [[ "$r" == PASS* ]] || fail "deep $kind list $c: $r"
  log "deep $kind list from/$c: ${r%% *}"
done

[[ $FAIL == 0 ]] && { log "VERIFIED: 0 failures"; exit 0; }
log "NOT VERIFIED: $FAIL failure(s)"; exit 1
