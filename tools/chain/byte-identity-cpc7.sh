#!/usr/bin/env bash
# byte-identity-cpc7.sh — CPC-7's byte-identity verification, re-based across the
# `blocktracer/chain-snapshot@2` -> `@3` bump.
#
#   tools/chain/byte-identity-cpc7.sh --ref <pre-bump commit> [--work DIR]
#
# Normally reached through `just byte-identity-cpc7 <ref>`.
#
# ── WHAT IT ESTABLISHES ───────────────────────────────────────────────────────────────
#
# Chain-Producer-Contract CPC-7, Verification: "The byte-identity comparison on the
# re-based baseline reports zero differences apart from the `format` token." The pre-bump
# producer refuses `@3` — a token it does not know — and writes nothing, so the ordinary
# `byte-identity.sh` cannot compare across the bump: both of its builds read the same
# capture files, and those files moved to `@3` in this change. So the BEFORE build reads
# each capture as `<ref>` committed it (`byte-identity.sh --before-inputs-at-ref`), and that
# mode first proves the two inputs differ in `format` and in nothing else. The `format`
# token is not published into any object, so the expected result is ZERO differing lines
# over a non-zero object count, with the mutant control live.
#
# ── WHY IT IS NOT RUN WHERE IT WAS WRITTEN ────────────────────────────────────────────
#
# It is two release builds of both producers plus twelve publishes and a mutant pair —
# the heavy half of CPC-7, "taken at the next full re-run of the producers". It is a
# script so that run is one command on a capable host, and it FAILS CLOSED: each
# prerequisite below is checked and named before anything is built, and a missing one is
# exit 2 with the remedy, never a skipped step reported as a pass.
#
# Prerequisites, in the order checked:
#   1. tools: git, nim, python3, sha256sum, tar, find, xargs (the comparison's own);
#   2. `--ref` names a commit whose `tools/chain/snapshot-format.json` writes `@2`, and
#      the working tree's writes `@3` — i.e. the ref is a PRE-bump build, which is what
#      "re-based" means here (the base on which CPC-7's change is the only difference);
#   3. every container a compared capture's rows name is present in the working tree.
#      They are generated, not committed (`just prepare-recordings`, which needs the
#      Aztec replay toolchain), and a publish without them fails mid-run.
#
# It never contacts a chain and never writes into this repository; the work directory
# defaults to `byte-identity.sh`'s (`/build/byte-identity`, or `BYTE_IDENTITY_WORK`).

set -u

REF=""
WORK_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --ref)  REF="${2:-}"; shift 2 ;;
    --work) WORK_ARGS=(--work "${2:-}"); shift 2 ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) echo "byte-identity-cpc7: unknown argument '$1'" >&2; exit 2 ;;
  esac
done

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
refuse() { echo "byte-identity-cpc7: PREREQUISITE NOT MET — $*" >&2; exit 2; }

# 1. tools
for t in git nim python3 sha256sum tar find xargs; do
  command -v "$t" > /dev/null 2>&1 || refuse "'$t' is not on PATH. Run inside the repository's dev shell (\`nix develop\` / direnv)."
done

# 2. the ref is the pre-bump base, and the working tree is the bump
[ -n "$REF" ] || refuse "--ref <commit> is required: the PRE-bump commit whose producers are the baseline (e.g. the commit this change was cut from). There is no default, for byte-identity.sh's reason."
git -C "$REPO" rev-parse --verify --quiet "$REF^{commit}" > /dev/null \
  || refuse "'$REF' is not a commit in $REPO"
current_of() {
  python3 -c 'import json,sys; print(json.load(sys.stdin)["current"])'
}
ref_current="$(git -C "$REPO" show "$REF:tools/chain/snapshot-format.json" 2> /dev/null | current_of 2> /dev/null)" \
  || refuse "$REF has no readable tools/chain/snapshot-format.json"
tree_current="$(current_of < "$REPO/tools/chain/snapshot-format.json")" \
  || refuse "the working tree's tools/chain/snapshot-format.json does not parse"
[ "$ref_current" = "blocktracer/chain-snapshot@2" ] \
  || refuse "$REF writes '$ref_current', not blocktracer/chain-snapshot@2: it is not a pre-bump base. Re-base onto the commit before the @3 bump."
[ "$tree_current" = "blocktracer/chain-snapshot@3" ] \
  || refuse "the working tree writes '$tree_current', not blocktracer/chain-snapshot@3: there is no bump here to compare across."

# 3. the containers the compared captures name
missing="$(cd "$REPO" && python3 - <<'PY'
import json, os
dirs = ["client/fixtures/chain/aztec", "client/fixtures/chain/aztec-testnet",
        "client/fixtures/chain/aztec-testnet-frames",
        "tests/fixtures/chain-snapshots/aztec-mainnet-live"]
n = 0
for d in dirs:
    for t in json.load(open(os.path.join(d, "snapshot.json")))["transactions"]:
        c = t.get("container")
        if c and not os.path.exists(os.path.join(d, c)):
            n += 1
            if n <= 5: print(os.path.join(d, c))
if n > 5: print(f"… and {n - 5} more")
PY
)"
[ -z "$missing" ] || refuse "containers the compared captures name are absent (generate them with \`just prepare-recordings\`):
$missing"

echo "byte-identity-cpc7: prerequisites met — base $REF writes $ref_current, the working tree writes $tree_current"
exec "$REPO/tools/chain/byte-identity.sh" --ref "$REF" --before-inputs-at-ref --mutant "${WORK_ARGS[@]}"
