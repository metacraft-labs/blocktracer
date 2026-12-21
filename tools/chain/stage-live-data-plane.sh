#!/usr/bin/env bash
# Stage a bucket's served data plane into a local directory, READ-ONLY (SEC-962).
#
#   tools/chain/stage-live-data-plane.sh BUCKET ENDPOINT DEST
#
# `tools/chain/check-served-trees.mjs --pointer-targets DIR` judges a deploy against a
# copy of what the origin serves now, and refuses one without it. Every deploy workflow
# stages that copy with this one script, so the copy is made the same way wherever it is
# made: `d/`, `idx/`, `t/`, `src/` and `registry/`, the prefixes a data origin is read
# through (`client/src/reader.nim` `DataRoot.dataStore`) plus the registry the client
# reads its chains from. Nothing else the bucket holds is the data plane.
#
# It only ever READS the bucket: the one `aws` verb it runs is `s3 sync` with the bucket
# as the SOURCE and DEST as the destination. Credentials come from the environment
# (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY), and `aws` from PATH (run it under
# `nix develop .#ci --command`).
#
# Transfer settings, retries and the empty-stage refusal follow the live-bucket staging
# step of the production publish: the AWS CLI reads its s3 transfer settings only from a
# config file (`AWS_CONFIG_FILE`), adaptive retries ride out the bucket's rate limit, and
# `sync` is resumable, so a failed attempt is retried and fetches only what is missing.
#
# Exit 0 with DEST staged; 1 when a prefix cannot be synced or nothing was staged; 2 on a
# usage error. With GITHUB_ENV set, `LIVE_ORIGIN=DEST` is appended to it.
set -euo pipefail

if [ "$#" -ne 3 ] || [ -z "$1" ] || [ -z "$2" ] || [ -z "$3" ]; then
  echo "usage: stage-live-data-plane.sh BUCKET ENDPOINT DEST" >&2
  exit 2
fi
bucket=$1
endpoint=$2
dest=$3
case "$bucket" in
  */* | s3:*) echo "stage-live-data-plane: BUCKET is a bucket name, not a URL: $bucket" >&2; exit 2 ;;
esac
if [ -z "${AWS_ACCESS_KEY_ID:-}" ] || [ -z "${AWS_SECRET_ACCESS_KEY:-}" ]; then
  echo "stage-live-data-plane: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are needed to" \
       "read s3://$bucket; refusing to stage nothing" >&2
  exit 1
fi
mkdir -p "$dest"
dest=$(cd "$dest" && pwd)

# Tuning only; credentials stay in the environment. Written with printf so the file's own
# columns are where configparser needs them.
conf=$(mktemp "${TMPDIR:-/tmp}/stage-live-aws.XXXXXX")
trap 'rm -f "$conf"' EXIT
{ printf '[default]\n'
  printf 's3 =\n'
  printf '    max_concurrent_requests = 32\n'
  printf '    max_queue_size = 10000\n'
} > "$conf"
export AWS_CONFIG_FILE="$conf"
export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"

for prefix in d idx t src registry; do
  mkdir -p "$dest/$prefix"
  t0=$(date +%s)
  attempt=1
  until aws s3 sync "s3://$bucket/$prefix" "$dest/$prefix" \
          --endpoint-url "$endpoint" --only-show-errors; do
    if [ "$attempt" -ge 4 ]; then
      echo "stage-live-data-plane: $prefix/: sync still failing after $attempt attempts" >&2
      exit 1
    fi
    echo "  $prefix/: attempt $attempt did not complete; retrying in $(( attempt * 30 ))s" \
         "(sync resumes, so what is staged is not fetched again)"
    sleep $(( attempt * 30 ))
    attempt=$(( attempt + 1 ))
  done
  n=$(find "$dest/$prefix" -type f | wc -l)
  echo "  $prefix/: $n object(s) in $(( $(date +%s) - t0 ))s ($attempt attempt(s))"
done

staged=$(find "$dest" -type f | wc -l)
echo "staged $staged object(s) from s3://$bucket/{d,idx,t,src,registry}"
# AN EMPTY STAGE IS A REFUSAL: every check that reads DEST would compare against absence.
if [ "$staged" -eq 0 ]; then
  echo "stage-live-data-plane: s3://$bucket staged ZERO objects; refusing. Check the bucket" \
       "name, the endpoint, and that the credential can LIST." >&2
  exit 1
fi
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "LIVE_ORIGIN=$dest" >> "$GITHUB_ENV"
fi
