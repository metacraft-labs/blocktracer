#!/usr/bin/env bash
# cutover.sh MODE W SLUG PUB [LIST_SHA256]   MODE: prepare | publish | delete | base | rollback (env BACKUP)
#   env: AWS, JQ (bin dirs); CRED (publish, delete): the PRODUCTION site token, a 0400 file
#   readable only by blocktracer on a tmpfs. Run as blocktracer (the operator starts it).
#
# prepare  run as the LAST step before publish, after any other chain's cutover. Makes the
#          publish touch only this chain plus the global hash index:
#          - SCOPE: drops from the tree and both lists every key outside this chain: the root
#            index.html (its bt-head mark carries every chain's head, and a v5 head above the v6
#            one would guard it shut), sitemap.xml, and every page or sitemap of another slug.
#            The registry stays: the publisher merges it under its lease (R4).
#          - HASH INDEX: re-mirrors production's idx/hash over HTTPS NOW and rebuilds this slug's
#            entries on it, so another chain's entries published since the build are kept.
#            Records production's meta.json sha256 in $W/idx-base.sha256.
# publish  the opening tree to the production bucket exactly as rehearse.sh staging did,
#          minus the seeding: production already holds the registry, the pointer and idx/hash.
#          Pointer CAS from the generation production serves now; refuses if it is not v5.
#          FIRST, before any credential is read: every row of the opening's snapshot decided
#          from a store body is verified HERE by the pinned runtime's verifier
#          (`site-publish.mjs verify-bodies`), and the tree must be that snapshot's generation.
#          env: NODE (node binary), TOOLS (dir holding site-publish.mjs), RUNTIME (the pinned
#          aztec-avm-runtime, chain-runtime), STORE_BASE (txCollectionFileStoreUrls[0]), and
#          optional BODIES (space-separated dirs of retained <txHash>.bin bodies).
# delete   D10: deletes exactly the keys in $W/v5-delete.txt, after checking its sha256
#          against LIST_SHA256 and that production's pointer is already the opening
#          generation. DeleteObjects in batches of 1000, 8 at a time. Any per-key error,
#          or any of 200 sampled keys still served afterwards, fails the run.
# rollback back to v5 before D10 (env BACKUP); see the rollback case below.
# base     the tick's base, only after publish: copies the tree to site/base and the
#          delta manifest to site/last-manifest.json (runbook §4).
# The token is read from $CRED here and never printed.
set -euo pipefail
MODE=$1 W=$2 SLUG=$3 PUB=$4 WANT_SHA=${5:-}
export PATH="$AWS:$JQ:$PATH"
R2=https://803741d99690718276ea30950f690c46.r2.cloudflarestorage.com
ORIGIN=${ORIGIN:-https://blocktracer.org}   # override only for tests
B=blocktracer
log() { echo "cutover[$MODE/$SLUG] $(date -u +%H:%M:%S) $*"; }
served() { curl -fsS "$ORIGIN/d/$SLUG/current.json?probe=$(date +%s%N)" | jq -r .generation; }
OPENGEN=$(jq -r .generation "$W/tree/d/$SLUG/current.json")
creds() {
  AWS_ACCESS_KEY_ID=$(jq -r .accessKeyId "$CRED"); AWS_SECRET_ACCESS_KEY=$(jq -r .secretAccessKey "$CRED")
  export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION=auto
}

idxmeta() { curl -fsS "$ORIGIN/idx/hash/meta.json?probe=$(date +%s%N)" | sha256sum | cut -d' ' -f1; }

case "$MODE" in
prepare)
  M=$W/pack-meta
  [[ -f "$M/pages.txt.orig" ]] || { cp "$M/pages.txt" "$M/pages.txt.orig"; cp "$M/declared-globals.txt" "$M/declared-globals.txt.orig"; }
  # 1. scope: keys outside this chain, computed ONCE from the untouched tree, then reused
  [[ -s "$W/scope-dropped.txt" ]] || (cd "$W/tree" && find . -type f | sed 's|^\./||') | grep -E "^(index\.html|sitemap\.xml)$|^[^/]+/" \
    | grep -vE "^($SLUG|d|t|idx|registry|_a|assets|src)/|^sitemap/$SLUG/" | LC_ALL=C sort > "$W/scope-dropped.txt" || true
  grep -E "^(index\.html|sitemap\.xml)$" -q "$W/scope-dropped.txt" || [[ ! -e "$W/tree/index.html" ]] || { log "REFUSED: scope list misses index.html"; exit 65; }
  while read -r k; do rm -f "$W/tree/$k"; done < "$W/scope-dropped.txt"
  # 2. the hash index, rebuilt on production's idx/hash as it is NOW
  rm -rf "$W/hstore2" "$W/hidx2"; mkdir -p "$W/hstore2/idx/hash"
  curl -fsS "$ORIGIN/idx/hash/meta.json?probe=$(date +%s%N)" -o "$W/hstore2/idx/hash/meta.json"
  sha256sum < "$W/hstore2/idx/hash/meta.json" | cut -d' ' -f1 > "$W/idx-base.sha256"
  { jq -r '(.indexVersion // "1") as $v | .shards[] | "\($v)/\(.)"' "$W/hstore2/idx/hash/meta.json"
    jq -r '.versions[]? | .version as $v | .shards[] | "\($v)/\(.)"' "$W/hstore2/idx/hash/meta.json"; } | while read -r rel; do
    mkdir -p "$W/hstore2/idx/hash/$(dirname "$rel")"; curl -fsS "$ORIGIN/idx/hash/$rel.bin?probe=$(date +%s%N)" -o "$W/hstore2/idx/hash/$rel.bin"; done
  "$PUB/static-export" --rebuild-hash-index "$SLUG" --data "$W/view" --hash-store "$W/hstore2" --out "$W/hidx2" > "$W/hidx2.json"
  rm -rf "$W/tree/idx/hash"; mkdir -p "$W/tree/idx"; cp -r "$W/hidx2/idx/hash" "$W/tree/idx/hash"
  for f in pages.txt declared-globals.txt; do
    grep -vxF -f "$W/scope-dropped.txt" "$M/$f.orig" | grep -v '^idx/hash/' > "$M/$f" || true
    cat "$W/hidx2/_hashidx/keys.txt" >> "$M/$f"
  done
  [[ -s "$W/scope-dropped.txt" ]] || { log "REFUSED: empty scope list (expected index.html at least)"; exit 65; }
  left=$(grep -cxF -f "$W/scope-dropped.txt" "$M/pages.txt" || true)
  [[ "$left" == 0 ]] || { log "REFUSED: $left dropped key(s) still listed"; exit 65; }
  log "DONE prepare: dropped $(wc -l < "$W/scope-dropped.txt") key(s) outside $SLUG ($(tr '\n' ' ' < "$W/scope-dropped.txt" | cut -c1-300)); hash index rebuilt on production meta $(cut -c1-12 "$W/idx-base.sha256"): $(jq -c . "$W/hidx2.json" | cut -c1-200); pages.txt $(wc -l < "$M/pages.txt"), tree $(find "$W/tree" -type f | wc -l)"
  ;;
publish)
  [[ -s "$W/idx-base.sha256" && -s "$W/scope-dropped.txt" ]] || { log "REFUSED: run prepare first"; exit 65; }
  # Store bodies: verified now, by the pinned verifier, over the snapshot this tree was built from.
  SNAP=$W/delta/snap
  [[ -n "${NODE:-}" && -n "${TOOLS:-}" && -n "${RUNTIME:-}" && -n "${STORE_BASE:-}" ]] \
    || { log "REFUSED: NODE, TOOLS, RUNTIME and STORE_BASE are required to verify store bodies"; exit 65; }
  [[ "$OPENGEN" == "r$(sha256sum "$SNAP/snapshot.json" | cut -c1-12)" ]] \
    || { log "REFUSED: the tree's generation $OPENGEN is not the one $SNAP/snapshot.json derives"; exit 65; }
  BARGS=(); for d in ${BODIES:-}; do BARGS+=(--bodies "$d"); done
  VB=$("$NODE" "$TOOLS/site-publish.mjs" verify-bodies --snapshot "$SNAP" --runtime "$RUNTIME" \
       --store-base "$STORE_BASE" "${BARGS[@]}") || { log "REFUSED: store bodies did not verify (above)"; exit 65; }
  log "store bodies verified: $VB"
  [[ "$(idxmeta)" == "$(cat "$W/idx-base.sha256")" ]] || { log "REFUSED: production's idx/hash/meta.json changed since prepare (another publish?); run prepare again"; exit 65; }
  BASEGEN=$(served)
  [[ "$BASEGEN" =~ ^r(testnet|aztec)0+1$ ]] || { log "REFUSED: production serves $BASEGEN, not the v5 generation"; exit 65; }
  creds
  WRITER="blocktracer-opening-$SLUG@$(cat /etc/machine-id):$(cat /proc/sys/kernel/random/boot_id):$$:$(cat /proc/sys/kernel/random/uuid)"
  log "base generation $BASEGEN -> $OPENGEN; tree $(find "$W/tree" -type f | wc -l) objects"
  "$PUB/blocktracer-publish" --tree "$W/tree" --chain "$SLUG" --writer "$WRITER" --merge-registry --pointer-cas \
    --base-generation "$BASEGEN" --declared-globals "$W/pack-meta/declared-globals.txt" \
    --overwrite-pages "$W/pack-meta/pages.txt" --backend s3 --bucket "$B" --endpoint "$R2"
  log "DONE publish: $ORIGIN/d/$SLUG/current.json -> $(served)"
  ;;
delete)
  L=$W/v5-delete.txt
  [[ -n "$WANT_SHA" ]] || { log "REFUSED: give the reviewed list's sha256"; exit 64; }
  HAVE=$(sha256sum "$L" | cut -d' ' -f1)
  [[ "$HAVE" == "$WANT_SHA" ]] || { log "REFUSED: list sha256 $HAVE, reviewed $WANT_SHA"; exit 65; }
  [[ "$(served)" == "$OPENGEN" ]] || { log "REFUSED: production pointer is $(served), not $OPENGEN; publish first"; exit 65; }
  ! grep -qvE '^[A-Za-z0-9._/-]+$' "$L" || { log "REFUSED: a key with characters outside [A-Za-z0-9._/-]"; exit 65; }
  ! grep -qvE "^$SLUG/(block|tx|blocks/from|txs/from)/" "$L" || { log "REFUSED: a key outside $SLUG's page prefixes"; exit 65; }
  creds
  D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
  split -l 1000 -d -a 4 "$L" "$D/b."
  for f in "$D"/b.*; do jq -Rn '{Objects:[inputs|{Key:.}],Quiet:true}' < "$f" > "$f.json"; done
  N=$(ls "$D"/b.*.json | wc -l)
  log "deleting $(wc -l < "$L") keys in $N batches"
  ls "$D"/b.*.json | xargs -P 8 -I{} sh -c 'aws s3api delete-objects --bucket "$0" --endpoint-url "$1" --delete "file://{}" --output json > "{}.out" || echo "{}" >> "$2/failed"' "$B" "$R2" "$D"
  [[ ! -s "$D/failed" ]] || { log "FAILED batches: $(wc -l < "$D/failed")"; exit 1; }
  ERRS=$(cat "$D"/b.*.json.out | jq -s '[.[] | (.Errors // [])[]] | length')
  [[ "$ERRS" == 0 ]] || { log "FAILED: $ERRS per-key errors"; cat "$D"/b.*.json.out | jq -c '(.Errors // [])[]' | head -5; exit 1; }
  LEFT=0; while read -r k; do
    c=$(curl -s -o /dev/null -w '%{http_code}' "$ORIGIN/${k%index.html}?probe=$(date +%s%N)")
    [[ "$c" == 404 ]] || { LEFT=$((LEFT+1)); log "still served ($c): $k"; }
  done < <(shuf -n 200 "$L")
  [[ "$LEFT" == 0 ]] || { log "FAILED: $LEFT of 200 sampled keys still served"; exit 1; }
  log "DONE delete: $(wc -l < "$L") keys, 0 errors, 200/200 sampled keys 404"
  ;;
base)
  [[ "$(served)" == "$OPENGEN" ]] || { log "REFUSED: production pointer is not $OPENGEN"; exit 65; }
  C=$(dirname "$(dirname "$W")")   # /build/blocktracer-ingest/<chain>, from W=<chain dir>/opening/<stamp>
  [[ "$(basename "$(dirname "$W")")" == opening && -d "$C/snapshots" ]] || { log "REFUSED: $W is not <chain dir>/opening/<stamp>"; exit 65; }
  mkdir -p "$C/site/base"; cp -r "$W/tree/." "$C/site/base/"; cp "$W/delta/manifest.json" "$C/site/last-manifest.json"
  log "DONE base: $C/site/base ($(find "$C/site/base" -type f | wc -l) files), last-manifest.json"
  ;;
rollback)
  # Back to v5 after a failed post-flip verification, BEFORE any D10 delete. Restores, from
  # BACKUP (production's own bytes, saved over HTTPS before the publish): every page the
  # opening overwrote, then the v5 pointer last. The opening's own new objects stay in the
  # store, unreferenced (safe, §2.3).
  # SCOPED to this chain: pages under $SLUG/ and d/$SLUG/current.json, plus the hash index
  # only as an exact inverse: production must still serve the meta.json this publish wrote
  # (no other chain has published since). The index then goes back to what production served
  # at prepare time, taken from the first source whose meta.json sha256 is $W/idx-base.sha256:
  #   1. $W/hstore2, prepare's own mirror of production's index (shards and meta.json);
  #   2. BACKUP's idx/hash, if it was taken while production served that same index.
  # Otherwise the index is left as it is and the run says so.
  # Root, registry, sitemap and other chains' pages are never restored.
  BK=${BACKUP:?BACKUP must name the frozen backup directory}
  [[ -s "$BK/status.txt" ]] || { log "REFUSED: $BK has no status.txt, so the backup did not finish"; exit 65; }
  BGEN=$(jq -r .generation "$BK/tree/d/$SLUG/current.json")
  [[ "$BGEN" =~ ^r(testnet|aztec)0+1$ ]] || { log "REFUSED: the backup pointer is $BGEN, not v5"; exit 65; }
  [[ "$(served)" == "$OPENGEN" ]] || { log "REFUSED: production serves $(served), not $OPENGEN; nothing to roll back"; exit 65; }
  BASE=$(cat "$W/idx-base.sha256" 2>/dev/null || true)
  msha() { [[ -s "$1/idx/hash/meta.json" ]] && sha256sum < "$1/idx/hash/meta.json" | cut -d' ' -f1; }
  IDXSRC=""; why="left as is"
  if [[ -z "$BASE" ]]; then
    log "hash index NOT restored: no $W/idx-base.sha256 (prepare did not run)"
  elif [[ "$(idxmeta)" != "$(msha "$W/tree")" ]]; then
    log "hash index NOT restored: production no longer serves this publish's meta.json (another publish touched it); rebuild it with the next tick"
  elif [[ "$(msha "$W/hstore2")" == "$BASE" ]]; then IDXSRC=$W/hstore2; why="restored from prepare's mirror $W/hstore2 (exact inverse)"
  elif [[ "$(msha "$BK/tree")" == "$BASE" ]]; then IDXSRC=$BK/tree; why="restored from the backup (exact inverse)"
  else log "hash index NOT restored: neither $W/hstore2 nor the backup holds the meta.json prepare rebuilt on ($(cut -c1-12 <<< "$BASE"))"; fi
  creds
  log "restoring $(find "$BK/tree/$SLUG" -type f | wc -l) $SLUG/ pages from $BK, hash index $why, then the pointer $BGEN"
  aws s3 cp "$BK/tree/" "s3://$B/" --recursive --exclude "*" --include "$SLUG/*" --only-show-errors --endpoint-url "$R2"
  if [[ -n "$IDXSRC" ]]; then   # the shards first, meta.json (which names them) after
    aws s3 cp "$IDXSRC/idx/hash/" "s3://$B/idx/hash/" --recursive --exclude "meta.json" --only-show-errors --endpoint-url "$R2"
    aws s3 cp "$IDXSRC/idx/hash/meta.json" "s3://$B/idx/hash/meta.json" --only-show-errors --endpoint-url "$R2"
    [[ "$(idxmeta)" == "$BASE" ]] || { log "FAILED: production's idx/hash/meta.json is not the restored one"; exit 1; }
  fi
  aws s3 cp "$BK/tree/d/$SLUG/current.json" "s3://$B/d/$SLUG/current.json" --only-show-errors --endpoint-url "$R2"
  [[ "$(served)" == "$BGEN" ]] || { log "FAILED: production still serves $(served)"; exit 1; }
  log "DONE rollback: $ORIGIN/d/$SLUG/current.json -> $BGEN; hash index $why"
  ;;
*) echo "MODE must be prepare, publish, delete, base or rollback" >&2; exit 64 ;;
esac
