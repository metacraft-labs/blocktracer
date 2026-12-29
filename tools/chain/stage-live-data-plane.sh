#!/usr/bin/env bash
# Stage a bucket's served data plane into a local directory, READ-ONLY (SEC-962).
#
#   tools/chain/stage-live-data-plane.sh BUCKET ENDPOINT DEST
#
# `tools/chain/check-served-trees.mjs --pointer-targets DIR` judges a deploy against a
# copy of what the origin serves now, and refuses one without it. This script stages that
# copy by hand (the operator's removal of withheld traces, Publishing-And-Caching §7.1, and
# `scripts/go-live.sh` name it); no workflow runs it today, and `publish-r2.yml` stages its
# own copy inline. It stages `d/`, `idx/`, `t/`, `src/` and `registry/`, the prefixes a data origin is read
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
# Last, it prints the staged copy's IDENTITY (`staged identity: sha256:…`, from
# `tree-identity.mjs`): a digest over every staged key and the sha256 of its bytes, for the
# operator to read. In the removal of withheld traces (Publishing-And-Caching §7.1) the
# lister writes the staged copy's identity into the listing itself, and the deploy that uses
# the listing recomputes it from the copy it reads; no identity is passed on a command line.
#
# A WORKFLOW THAT RUNS THIS SCRIPT, or passes the one-deploy excuse to the check, is a
# security-reviewed change: the first such workflow needs that review before it lands. And it
# must NEVER feed `LIVE_ORIGIN_IDENTITY` (or any identity this script prints) to the check as
# the expected identity of the trees: the check takes the expected identities from the
# recorded listing only, and an identity computed from the trees being judged always matches.
#
# THE TRUST ROOT IS THE LISTING'S SHA256. It binds the listing, and through it both
# identities and the generation, so whoever sets `--excuse-listing-sha256` decides what the
# check excuses. Such a workflow takes it only from a place its own inputs cannot write: a
# value the operator sets from the recorded removal (§7.1, step 3), such as a protected
# environment's variable, never a dispatch input, a pull request's content, or anything
# the job or the run that triggered it produced.
#
# BUCKET and ENDPOINT are held to one shape each before anything runs: a bucket name of
# 3 to 63 lowercase letters, digits and `-` (starting and ending with a letter or digit), and
# an endpoint `https://HOST` with a host of lowercase dot-separated labels and nothing after
# it (no port, path, query or credentials). A refusal never prints the value it refused, so a
# value cannot carry a workflow command into a job's log.
#
# Exit 0 with DEST staged; 1 when a prefix cannot be synced, nothing was staged or the
# identity cannot be computed; 2 on a usage error, a DEST that is not a plain path included. With GITHUB_ENV set, `LIVE_ORIGIN=DEST`
# and `LIVE_ORIGIN_IDENTITY=sha256:…` are appended to it.
set -euo pipefail

if [ "$#" -ne 3 ] || [ -z "$1" ] || [ -z "$2" ] || [ -z "$3" ]; then
  echo "usage: stage-live-data-plane.sh BUCKET ENDPOINT DEST" >&2
  exit 2
fi
bucket=$1
endpoint=$2
dest=$3
# DEST IS A PLAIN PATH: letters, digits, `.`, `_`, `-` and `/`, not starting with `-`. That
# is every directory a caller stages into (an operator's working directory, a runner's
# `$RUNNER_TEMP/live-origin`), and it excludes every newline, control character, space,
# `=`, quote and `$`. DEST is written to GITHUB_ENV, which is read line by line, so a value
# outside this shape could set further variables of the job; it is refused before anything
# is staged, checked again once resolved to an absolute path, and again right before the write. The characters are listed, not a
# range, so no locale widens the class.
dest_shape='^[ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/][ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/-]*$'
if ! [[ "$dest" =~ $dest_shape ]]; then
  echo "stage-live-data-plane: DEST must be a plain path (letters, digits, . _ - /, not starting with -); refusing" >&2
  exit 2
fi
lower_digit='abcdefghijklmnopqrstuvwxyz0123456789'
bucket_shape="^[$lower_digit][$lower_digit-]{1,61}[$lower_digit]\$"
if ! [[ "$bucket" =~ $bucket_shape ]]; then
  echo "stage-live-data-plane: BUCKET must be a bucket name (3-63 of a-z 0-9 -, not starting or ending with -); refusing" >&2
  exit 2
fi
label="[$lower_digit]([$lower_digit-]*[$lower_digit])?"
endpoint_shape="^https://$label(\\.$label)+\$"
if ! [[ "$endpoint" =~ $endpoint_shape ]]; then
  echo "stage-live-data-plane: ENDPOINT must be https://HOST (lowercase dot-separated labels, nothing after the host); refusing" >&2
  exit 2
fi
if [ -z "${AWS_ACCESS_KEY_ID:-}" ] || [ -z "${AWS_SECRET_ACCESS_KEY:-}" ]; then
  echo "stage-live-data-plane: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are needed to" \
       "read s3://$bucket; refusing to stage nothing" >&2
  exit 1
fi
mkdir -p "$dest"
dest=$(cd "$dest" && pwd)
# THE RESOLVED PATH IS CHECKED AGAIN, before anything prints or uses it: a relative DEST is
# resolved against the working directory, which is not held to the shape. Nothing below
# prints DEST, so no message carries it into a job's log either.
if ! [[ "$dest" =~ $dest_shape ]]; then
  echo "stage-live-data-plane: DEST resolves to a path that is not plain (letters, digits, . _ - /); refusing" >&2
  exit 1
fi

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
identity=$(node "$(dirname "${BASH_SOURCE[0]}")/tree-identity.mjs" "$dest") || {
  echo "stage-live-data-plane: the identity of the staged copy cannot be computed; refusing" >&2
  exit 1
}
# THE IDENTITY IS WRITTEN ONLY IN ITS ONE SHAPE, `sha256:` and 64 lowercase hex digits,
# checked here, right before the write: GITHUB_ENV is read line by line, so a value
# carrying a newline (or anything else) would set further variables of the deploy job.
# The digits are listed, not a range, so no locale widens the class; bash's `=~` anchors
# `$` at the end of the whole string, so an embedded newline does not match.
identity_shape='^sha256:[0123456789abcdef]{64}$'
if ! [[ "$identity" =~ $identity_shape ]]; then
  echo "stage-live-data-plane: the identity of the staged copy is not sha256:<64 hex digits>; refusing" >&2
  exit 1
fi
if ! [[ "$dest" =~ $dest_shape ]]; then
  echo "stage-live-data-plane: DEST is not a plain path; refusing" >&2
  exit 1
fi
if [ -n "${GITHUB_ENV:-}" ]; then
  printf 'LIVE_ORIGIN=%s\n' "$dest" >> "$GITHUB_ENV"
  printf 'LIVE_ORIGIN_IDENTITY=%s\n' "$identity" >> "$GITHUB_ENV"
fi
echo "staged identity: $identity"
