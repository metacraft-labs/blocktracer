#!/usr/bin/env bash
# cutover-prepublish-selftest.sh RUNTIME STALE_RUNTIME [CUTOVER_SH]: runs `cutover.sh publish` against a fake
# origin (python http.server on 127.0.0.1) and a stub publisher, and checks that the store-body
# check runs FIRST: a body that does not verify, a tree that is not the snapshot's generation, or
# a missing verifier, or a runtime that is not the pinned one (STALE_RUNTIME, e.g.
# chain-runtime-historical), refuses with exit 65 before any credential is read or anything published.
# RUNTIME is an aztec-avm-runtime with replay/node_modules (chain-runtime); the genuine body is
# stdlib's own transaction mock built there. No network: every body is a retained copy.
set -u
RT=$(realpath "${1:?usage: cutover-prepublish-selftest.sh RUNTIME STALE_RUNTIME [CUTOVER_SH]}")
STALE=$(realpath "${2:?usage: cutover-prepublish-selftest.sh RUNTIME STALE_RUNTIME [CUTOVER_SH]}")
C=$(realpath "${3:-$(dirname "$0")/cutover.sh}")
TOOLS=$(realpath "$(dirname "$C")/..")
NODE=${NODE:-$(command -v node)}
SP=$(mktemp -d); PORT=$(( 20000 + RANDOM % 20000 )); PID=
trap '[[ -n "$PID" ]] && kill "$PID"; rm -rf "$SP"' EXIT
mkdir -p "$SP"/{srv/d/aztec,srv/idx/hash,W/tree/d/aztec,W/delta/snap/bodies,W/pack-meta,pub}
cd "$SP"

# two genuine bodies (seeds 7 and 8); GOOD is the row's, OTHER is another transaction's
cat > mkbodies.mjs <<'E'
const rt = process.argv[2];
const at = (p) => `${rt}/replay/node_modules/${p}`;
const { BarretenbergSync } = await import(at("@aztec-foundation/bb.js/dest/node/index.js"));
await BarretenbergSync.initSingleton();
const { mockTx } = await import(at("@aztec-labs/stdlib/dest/tests/mocks.js"));
const { writeFileSync } = await import("node:fs");
for (const [seed, name] of [[7, "good"], [8, "other"]]) {
  const tx = await mockTx(seed, { numberOfNonRevertiblePublicCallRequests: 1, numberOfRevertiblePublicCallRequests: 1 });
  writeFileSync(`${name}.bin`, tx.toBuffer());
  writeFileSync(`${name}.hash`, tx.txHash.toString().toLowerCase());
}
E
"$NODE" mkbodies.mjs "$RT" || { echo "FAIL could not build the genuine bodies from $RT"; exit 1; }
H=$(cat good.hash)
cat > W/delta/snap/snapshot.json <<E
{"provenance":{"l1ChainId":"1","rollupVersion":"2","rollupAddress":"0xabc"},
 "transactions":[{"txHash":"$H","blockNumber":7,"bodySource":"store","outcome":"replayed"},
                 {"txHash":"0x$(printf '11%.0s' {1..32})","blockNumber":7,"bodySource":"node","outcome":"replayed"}]}
E
setgen() { echo "{\"generation\":\"r$(sha256sum < W/delta/snap/snapshot.json | cut -c1-12)\"}" > W/tree/d/aztec/current.json; }
setgen
echo '{"meta":"prod"}' > srv/idx/hash/meta.json; sha256sum < srv/idx/hash/meta.json | cut -d' ' -f1 > W/idx-base.sha256
echo index.html > W/scope-dropped.txt; : > W/pack-meta/declared-globals.txt; : > W/pack-meta/pages.txt
echo '{"generation":"raztec00001"}' > srv/d/aztec/current.json
cat > pub/blocktracer-publish <<'E'
#!/usr/bin/env bash
echo "PUBLISH $*" >> "$LOG"; exit 0
E
chmod +x pub/blocktracer-publish; echo '{"accessKeyId":"x","secretAccessKey":"y"}' > cred.json
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory srv >/dev/null 2>&1 & PID=$!
for _ in $(seq 50); do curl -fs "http://127.0.0.1:$PORT/d/aztec/current.json" >/dev/null 2>&1 && break; sleep 0.1; done

F=0; N=0; ok() { N=$((N+1)); echo "ok   $*"; }; bad() { N=$((N+1)); echo "FAIL $*"; F=$((F+1)); }
body() { cp "$1" "W/delta/snap/bodies/$H.bin"; }
run() { : > pub.log; LOG=$SP/pub.log ORIGIN=http://127.0.0.1:$PORT AWS=$SP/pub JQ=$(dirname "$(command -v jq)") \
  CRED=$SP/cred.json NODE=$NODE TOOLS=$TOOLS RUNTIME=${RUNTIME_OVERRIDE-$RT} \
  STORE_BASE=https://aztec-labs-snapshots.com/mainnet/txs bash "$C" publish "$SP/W" aztec "$SP/pub" > out.log 2>&1; echo $?; }

# 1. CONTROL: the row's genuine body verifies, and the publish goes ahead
body good.bin; e=$(run)
[[ $e == 0 ]] && grep -q 'store bodies verified: {"verified":1' out.log && grep -qF "\"rev\":\"$(jq -r .rev "$TOOLS/lib/runtime-pin.json")\"" out.log && grep -q '^PUBLISH ' pub.log \
  && ok "CONTROL: a genuine retained body verifies and the publish runs" || bad "control (exit $e): $(tail -3 out.log)"
# 2. another transaction's genuine body under this row's hash: refused before publishing
body other.bin; e=$(run)
[[ $e == 65 && ! -s pub.log ]] && grep -q "$H" out.log && grep -q 'mismatched' out.log \
  && ok "another transaction's body is refused by name, nothing published" || bad "other body (exit $e)"
# 3. the genuine body with one trailing byte: refused
{ cat good.bin; printf '\0'; } > tb.bin; body tb.bin; e=$(run)
[[ $e == 65 && ! -s pub.log ]] && grep -q 'trailing-bytes' out.log \
  && ok "a body with a trailing byte is refused, nothing published" || bad "trailing byte (exit $e)"
# 4. the snapshot changed after the tree was built: the tree is not its generation
body good.bin; cp W/delta/snap/snapshot.json snap.keep; echo ' ' >> W/delta/snap/snapshot.json; e=$(run)
[[ $e == 65 && ! -s pub.log ]] && grep -q 'is not the one' out.log \
  && ok "a tree that is not the verified snapshot's generation is refused" || bad "generation binding (exit $e)"
cp snap.keep W/delta/snap/snapshot.json
# 5. no verifier given: refused
e=$(RUNTIME_OVERRIDE= run)
[[ $e == 65 && ! -s pub.log ]] && grep -q 'RUNTIME and STORE_BASE are required' out.log \
  && ok "without RUNTIME the publish is refused" || bad "no runtime (exit $e)"
# 6. a runtime that is not the pinned one: refused by the pin, nothing published
e=$(RUNTIME_OVERRIDE=$STALE run)
[[ $e == 65 && ! -s pub.log ]] && grep -q 'RuntimeNotPinned' out.log \
  && ok "a runtime that is not the pinned one is refused, nothing published" || bad "stale runtime (exit $e): $(tail -2 out.log)"
# 7. vacuity: the control still passes after the refusals (state restored)
e=$(run); [[ $e == 0 && -s pub.log ]] && ok "CONTROL again: restored state publishes" || bad "control again (exit $e)"

[[ $N == 7 ]] || { echo "FAIL ran $N arms, expected 7"; F=$((F+1)); }
[[ $F == 0 ]] && { echo "cutover prepublish selftest: all 7 passed"; exit 0; }
echo "cutover prepublish selftest: $F failed"; exit 1
