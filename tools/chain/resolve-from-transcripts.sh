#!/usr/bin/env bash
# resolve-from-transcripts.sh — re-resolve the committed Aztec captures' contract classes
# against the node's own committed answers, with no network (SEC-962).
#
#   tools/chain/resolve-from-transcripts.sh RUNTIME [resolve-frozen-artifacts.mjs flags…]
#
# RUNTIME is the pinned capture runtime (`nix build .#chain-runtime`), and
# $AZTEC_PINNED_RELEASE_FETCHES must name the pinned release set it is packaged with
# (`nix eval --raw .#chain-runtime.captureEnv.AZTEC_PINNED_RELEASE_FETCHES`): without it the
# runtime offers no 5.3.0-nightly protocol-contracts candidate, and FeeJuice on these
# captures is not resolved. The `just resolve-from-transcripts` recipe sets both. The script re-executes
# itself inside a new user and network namespace (`unshare -rn`), where the only interface is
# loopback, and there:
#
#   1. brings loopback up and proves the namespace has no route out: a fetch of an outside
#      address must fail, or the script stops (exit 3) before anything is resolved;
#   2. serves each rollup's committed capture-time node transcripts
#      (fixtures/chain-inputs/aztec/<rollup>/) on 127.0.0.1 with `transcript-endpoint.mjs`;
#   3. runs `resolve-frozen-artifacts.mjs --runtime RUNTIME` over client/fixtures/chain/aztec-testnet
#      and client/fixtures/chain/aztec against those endpoints, passing on any further flags
#      (`--json`, `--write`).
#
# WHAT IT CANNOT ANSWER, measured with runtime 44341aef: the resolver takes every
# `0x`+64-hex string a container interned as an address, and these containers also intern
# tree roots and other hashes. The transcripts hold no `aztec_getContract` answer for those
# (the replay never asked the node about them), so the endpoint answers -32004 and the
# resolver records `executed-class-unknown` for them; a transaction with any such row is
# written `artifacts: null`. Every one of the 27 traced transactions has eleven.
#
# The resolver asks the node only `aztec_getContract(address, block)` and
# `aztec_getContractClass(classId)`, and the transcripts hold the node's answers to exactly
# those. Any other source the runtime's resolver consults (an explorer for a third-party
# class) is unreachable here, and the runtime records that as its provider's error.
#
# Also `just resolve-from-transcripts`, which builds the runtime and sets the release set.
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "usage: resolve-from-transcripts.sh RUNTIME [resolve-frozen-artifacts.mjs flags…]" >&2
  exit 2
fi
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"

if [ -z "${AZTEC_PINNED_RELEASE_FETCHES:-}" ] || [ ! -d "${AZTEC_PINNED_RELEASE_FETCHES}" ]; then
  echo "resolve-from-transcripts: AZTEC_PINNED_RELEASE_FETCHES does not name the pinned release set" \
       "(nix eval --raw .#chain-runtime.captureEnv.AZTEC_PINNED_RELEASE_FETCHES)" >&2
  exit 2
fi
if [ "${BT_RESOLVE_NETLESS:-}" != "1" ]; then
  exec unshare -rn env BT_RESOLVE_NETLESS=1 bash "${BASH_SOURCE[0]}" "$@"
fi

runtime="$1"
shift
ip link set lo up

# THE CONTROL: no outside address is reachable from here.
if node -e 'fetch("http://1.1.1.1/", { signal: AbortSignal.timeout(5000) })
    .then(() => process.exit(0), (e) => { console.error(`control: ${e.cause?.code ?? e.message}`); process.exit(1); })'; then
  echo "resolve-from-transcripts: CONTROL FAILED: an outside address answered inside the namespace" >&2
  exit 3
fi
echo "resolve-from-transcripts: control: an outside address is unreachable in this namespace" >&2

work="$(mktemp -d)"
pids=()
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  rm -rf "$work"
}
trap cleanup EXIT

serve() { # rollup -> url
  node "$here/transcript-endpoint.mjs" --transcripts "$repo/fixtures/chain-inputs/aztec/$1" \
    --ready-file "$work/$1.url" >/dev/null 2>"$work/$1.log" &
  pids+=("$!")
  for _ in $(seq 1 100); do
    [ -s "$work/$1.url" ] && { cat "$work/$1.url"; return 0; }
    sleep 0.1
  done
  echo "resolve-from-transcripts: the endpoint for rollup $1 did not start" >&2
  cat "$work/$1.log" >&2
  return 1
}
testnet="$(serve 1821665230)"
mainnet="$(serve 4248422647)"

node --experimental-strip-types "$here/resolve-frozen-artifacts.mjs" --runtime "$runtime" \
  --endpoint "aztec-testnet=$testnet" --endpoint "aztec=$mainnet" \
  --snapshot "$repo/client/fixtures/chain/aztec-testnet" \
  --snapshot "$repo/client/fixtures/chain/aztec" "$@"
