#!/usr/bin/env bash
# cutover-rollback-selftest.sh [CUTOVER_SH]: runs `cutover.sh rollback` against a fake origin
# (python http.server on 127.0.0.1) and a stub `aws` that writes into the origin's directory.
# Checks which hash-index source the rollback picks, that it puts the index back exactly,
# and that it refuses or stops where it must. No network, no credentials.
set -u
C=$(realpath "${1:-$(dirname "$0")/cutover.sh}")
SP=$(mktemp -d); PORT=$(( 20000 + RANDOM % 20000 )); PID=
trap '[[ -n "$PID" ]] && kill "$PID"; rm -rf "$SP"' EXIT
mkdir -p "$SP"/{srv/d/aztec,srv/idx/hash/1,BK/tree/d/aztec,BK/tree/aztec/block/1,BK/tree/idx/hash/1,W/tree/d/aztec,W/tree/idx/hash/1,W/hstore2/idx/hash/1,bin}
cd "$SP"
echo '{"generation":"r274f6ebcde45"}' > W/tree/d/aztec/current.json            # the opening
echo '{"generation":"raztec00001"}' > BK/tree/d/aztec/current.json; echo done > BK/status.txt
echo v5page > BK/tree/aztec/block/1/index.html; echo root > BK/tree/index.html
echo '{"meta":"v5-before-the-other-chain"}' > BK/tree/idx/hash/meta.json; echo old > BK/tree/idx/hash/1/00.bin
echo '{"meta":"at-prepare"}' > W/hstore2/idx/hash/meta.json; echo p0 > W/hstore2/idx/hash/1/00.bin; echo p1 > W/hstore2/idx/hash/1/01.bin
echo '{"meta":"this-publish"}' > W/tree/idx/hash/meta.json
cat > bin/aws <<'E'
#!/usr/bin/env bash
echo "AWS $*" >> "$LOG"
src=$3 dst=${4#s3://blocktracer/}
if [[ "$*" == *--recursive* ]]; then
  [[ "$dst" == idx/hash/ ]] && (cd "$src" && find . -type f ! -name meta.json | while read -r f; do
    mkdir -p "$SRV/idx/hash/$(dirname "$f")"; cp "$f" "$SRV/idx/hash/$f"; echo "put idx/hash/${f#./}" >> "$LOG"; done)
elif [[ -n "${DROP_META:-}" && "$dst" == idx/hash/meta.json ]]; then echo "dropped $dst" >> "$LOG"
else cp "$src" "$SRV/$dst"; echo "put $dst" >> "$LOG"; fi
exit 0
E
chmod +x bin/aws; echo '{"accessKeyId":"x","secretAccessKey":"y"}' > cred.json
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory srv >/dev/null 2>&1 & PID=$!
for _ in $(seq 50); do curl -fs "http://127.0.0.1:$PORT/d/aztec/" >/dev/null 2>&1 && break; sleep 0.1; done
F=0; ok() { echo "ok   $*"; }; bad() { echo "FAIL $*"; F=$((F+1)); }
sha() { sha256sum < "$1" | cut -d' ' -f1; }
reset() { cp W/tree/idx/hash/meta.json srv/idx/hash/meta.json; echo pub > srv/idx/hash/1/00.bin; rm -f srv/idx/hash/1/01.bin
  cp W/tree/d/aztec/current.json srv/d/aztec/current.json; : > aws.log; }
run() { LOG=$SP/aws.log SRV=$SP/srv ORIGIN=http://127.0.0.1:$PORT AWS=$SP/bin JQ=$(dirname "$(command -v jq)") \
  CRED=$SP/cred.json BACKUP=$SP/BK bash "$C" rollback "$SP/W" aztec /x > out.log 2>&1; echo $?; }
gen() { jq -r .generation srv/d/aztec/current.json; }

# 1. the other chain published between this chain's backup and prepare: only prepare's mirror is the inverse
sha W/hstore2/idx/hash/meta.json > W/idx-base.sha256; reset; e=$(run)
[[ $e == 0 && $(gen) == raztec00001 ]] && cmp -s srv/idx/hash/meta.json W/hstore2/idx/hash/meta.json \
  && [[ $(cat srv/idx/hash/1/00.bin srv/idx/hash/1/01.bin | tr -d '\n') == p0p1 ]] && grep -q "prepare's mirror" out.log \
  && [[ $(grep -n 'put idx/hash/1/' aws.log | tail -1 | cut -d: -f1) -lt $(grep -n 'put idx/hash/meta.json' aws.log | cut -d: -f1) ]] \
  && [[ $(grep -n 'put idx/hash/meta.json' aws.log | cut -d: -f1) -lt $(grep -n 'put d/aztec/current.json' aws.log | cut -d: -f1) ]] \
  && ok "index restored from W/hstore2, shards before meta.json before the pointer" || bad "hstore2 restore (exit $e)"
# 2. another publish touched the index after this one: left alone
reset; echo '{"meta":"someone-else"}' > srv/idx/hash/meta.json; e=$(run)
[[ $e == 0 && $(gen) == raztec00001 && $(cat srv/idx/hash/meta.json) == '{"meta":"someone-else"}' ]] \
  && ! grep -q 'idx/hash' aws.log && grep -q 'hash index NOT restored: production no longer serves' out.log \
  && ok "index left alone when production's meta.json changed since the publish" || bad "changed-since case (exit $e)"
# 3. no usable mirror, the backup is the prepare-time index: restored from the backup
mv W/hstore2 W/hstore2.x; sha BK/tree/idx/hash/meta.json > W/idx-base.sha256; reset; e=$(run)
[[ $e == 0 ]] && cmp -s srv/idx/hash/meta.json BK/tree/idx/hash/meta.json && [[ $(cat srv/idx/hash/1/00.bin) == old ]] \
  && grep -q 'restored from the backup' out.log && ok "index restored from the backup when it is the inverse" || bad "backup restore (exit $e)"
mv W/hstore2.x W/hstore2
# 4. neither source is the prepare-time index: left alone
echo deadbeef > W/idx-base.sha256; reset; e=$(run)
[[ $e == 0 && $(gen) == raztec00001 ]] && ! grep -q 'idx/hash' aws.log && grep -q 'neither' out.log \
  && ok "index left alone when no source matches idx-base" || bad "no-source case (exit $e)"
# 5. prepare never ran: left alone
rm W/idx-base.sha256; reset; e=$(run)
[[ $e == 0 ]] && ! grep -q 'idx/hash' aws.log && ok "index left alone without idx-base.sha256" || bad "no-idx-base case (exit $e)"
# 6. the meta.json write does not land: stop before the pointer
sha W/hstore2/idx/hash/meta.json > W/idx-base.sha256; reset; e=$(DROP_META=1 run)
[[ $e == 1 && $(gen) == r274f6ebcde45 ]] && grep -q 'FAILED: production.s idx/hash/meta.json' out.log \
  && ok "a meta.json that did not land stops the run before the pointer" || bad "dropped-meta case (exit $e, pointer $(gen))"
# 7. production is not on the opening: refuse, write nothing
reset; cp BK/tree/d/aztec/current.json srv/d/aztec/current.json; e=$(run)
[[ $e == 65 && ! -s aws.log ]] && ok "refused when production is not on the opening generation" || bad "refusal (exit $e)"
# 8. unfinished backup: refuse, write nothing
reset; mv BK/status.txt BK/status.x; e=$(run); mv BK/status.x BK/status.txt
[[ $e == 65 && ! -s aws.log ]] && ok "refused without the backup's status.txt" || bad "unfinished-backup refusal (exit $e)"

[[ $F == 0 ]] && { echo "cutover rollback selftest: all passed"; exit 0; }
echo "cutover rollback selftest: $F failed"; exit 1
