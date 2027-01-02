#!/usr/bin/env bash
#
# retry-refused-fetch.sh — run a build that downloads its sources, and run it
# again only when the server refused one of those downloads.
#
# GitHub sometimes refuses an anonymous fetch of a public repository, and a cache
# server is sometimes too busy. The same fetch succeeds a little later, but one
# refusal ended the whole job. Nix keeps
# everything it has already fetched and built, so a second run only repeats the
# part that was refused.
#
# ONLY A REFUSAL IS REPEATED. A compile error, a red test or a wrong hash comes
# back at once with its own exit code, unless a download was refused in the same
# run: repeating those costs runner time and can turn a real failure green. What
# counts as a refusal is the list below; add to it only what a log has shown.
#
# Usage:  bash tools/ci/retry-refused-fetch.sh COMMAND [ARGUMENT...]
#
# The command's stdout and stderr stay where they were. Three runs at most.
# RETRY_REFUSED_FETCH_WAITS: seconds to wait before each further run ("30 90").

set -uo pipefail

[ $# -gt 0 ] || {
	echo "usage: retry-refused-fetch.sh COMMAND [ARGUMENT...]" >&2
	exit 64
}
read -r -a waits <<<"${RETRY_REFUSED_FETCH_WAITS:-30 90}"

# git without a login, git with an HTTP status, and Nix's own downloader.
refusal="could not read (Username|Password) for 'https://github\.com'"
refusal+="|unable to access .{1,300}: The requested URL returned error: (429|5[0-9][0-9])"
refusal+="|unable to download .{1,300}: HTTP error (429|5[0-9][0-9])"

log="$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/retry-refused-fetch.XXXXXX")" || exit 73
trap 'rm -f -- "${log}"' EXIT

run=1
while :; do
	# stderr goes to the log AND to our stderr; stdout passes by on descriptor 3.
	{ "$@" 2>&1 >&3 3>&- | tee -- "${log}" >&2; } 3>&1
	code="${PIPESTATUS[0]}"
	[ "${code}" -ne 0 ] || exit 0
	line="$(grep -m 1 -aoE "${refusal}" "${log}")" || exit "${code}"
	if [ "${run}" -gt "${#waits[@]}" ]; then
		echo "::error::a download was refused in all ${run} runs, the last time with: ${line}" >&2
		exit "${code}"
	fi
	wait="${waits[run - 1]}"
	echo "::warning::run ${run}: a download was refused (${line}). Running it again in ${wait} s." >&2
	sleep "${wait}"
	run=$((run + 1))
done
