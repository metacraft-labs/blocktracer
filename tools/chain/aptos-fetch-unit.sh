#!/usr/bin/env bash
# aptos-fetch-unit.sh — the Aptos FETCH phase as one long, light, unattended unit.
#
#   tools/chain/aptos-fetch-unit.sh ROOT APTOS_CLI
#
# Records, under ROOT/transcripts/<from>-<to>/, every REST answer a capture of each pinned
# Aptos mainnet window (`yield-method.json`) will ask for, from the anonymous archive,
# paced below its rate limit (see `capture-aptos-range.mjs --fetch-only` and
# `lib/aptos-fetch.mjs`). It is network-bound and light: one `node` process and one
# `aptos move replay` WITHOUT `--trace` at a time. The heavy step — the traced replay — runs
# afterwards, offline, from each transcript with `capture-aptos-range.mjs --transcript`.
#
# Resumable: rerun the same command and it continues where it stopped. It stops cleanly,
# exit 75, when the filesystem holding ROOT has less than APTOS_FETCH_MIN_FREE_GB free.
#
# Environment (all optional):
#   APTOS_FETCH_MIN_FREE_GB    the disk floor, in GB (default 80)
#   APTOS_FETCH_FREE_PATH      where free space is read (default ROOT)
#   APTOS_FETCH_RATE_PER_MIN   the proxy's pace (default 30)
#   APTOS_FETCH_MAX_WAIT_MIN   one request's total backoff before it fails loudly (default 30)
#   APTOS_FETCH_NODE           the upstream (default https://archive.mainnet.aptoslabs.com)
#
# Meant to be launched as a transient user unit, for example:
#   systemd-run --user --unit=<name> --collect --setenv=PATH="$PATH" \
#     tools/chain/aptos-fetch-unit.sh ROOT APTOS_CLI
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 ROOT APTOS_CLI" >&2
  exit 2
fi
root=$(realpath -m "$1")
aptos=$2
if [[ ! -x $aptos ]]; then
  echo "$0: the aptos CLI '$aptos' is not an executable file" >&2
  exit 2
fi
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

mkdir -p "$root/transcripts" "$root/work" "$root/tmp"
# Every temporary file of the run stays under ROOT, never in a shared /tmp.
export TMPDIR="$root/tmp"

exec node "$here/capture-aptos-range.mjs" --fetch-only \
  --record "$root/transcripts" \
  --work "$root/work" \
  --aptos "$aptos" \
  --node "${APTOS_FETCH_NODE:-https://archive.mainnet.aptoslabs.com}" \
  --rate-per-min "${APTOS_FETCH_RATE_PER_MIN:-30}" \
  --max-wait-min "${APTOS_FETCH_MAX_WAIT_MIN:-30}" \
  --min-free-gb "${APTOS_FETCH_MIN_FREE_GB:-80}" \
  --free-path "${APTOS_FETCH_FREE_PATH:-$root}"
