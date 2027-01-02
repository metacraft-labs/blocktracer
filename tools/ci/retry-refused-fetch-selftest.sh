#!/usr/bin/env bash
#
# retry-refused-fetch-selftest.sh — does it repeat a refused download, and
# nothing else?
#
# The command under it is a stand-in that plays one prepared answer per run and
# counts its runs. No network, no Nix. Every case states how often the stand-in
# must have run: a wrapper that never repeats and one that always does are both
# caught here.
#
# Usage:  bash tools/ci/retry-refused-fetch-selftest.sh

set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
subject="${here}/retry-refused-fetch.sh"
work="$(mktemp -d)"
trap 'rm -rf -- "${work}"' EXIT
mkdir "${work}/tmp"

# One file per run: first line the exit code, the rest its stderr.
cat >"${work}/stand-in" <<'STANDIN'
#!/usr/bin/env bash
dir="$1"
n=$(($(cat "${dir}/runs") + 1))
echo "${n}" >"${dir}/runs"
[ -e "${dir}/${n}" ] || n=last
tail -n +2 "${dir}/${n}" >&2
echo "stdout of a run with arguments <$2> <$3>"
exit "$(head -n 1 "${dir}/${n}")"
STANDIN
chmod +x "${work}/stand-in"

login="fatal: could not read Username for 'https://github.com': No such device or address"
busy="fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 429"
nix503="error: unable to download 'https://github.com/a/b/archive/c.tar.gz': HTTP error 503"

checks=0
failures=0
# NAME  WANTED-CODE  WANTED-RUNS  ANSWER...   (an answer is "CODE|stderr text")
check() {
	local name="$1" want_code="$2" want_runs="$3" dir i=0 answer code runs out verdict=OK
	shift 3
	checks=$((checks + 1))
	dir="${work}/case-${checks}"
	mkdir "${dir}"
	echo 0 >"${dir}/runs"
	for answer in "$@"; do
		i=$((i + 1))
		printf '%s\n%s\n' "${answer%%|*}" "${answer#*|}" >"${dir}/${i}"
	done
	cp "${dir}/${i}" "${dir}/last"
	RUNNER_TEMP="${work}/tmp" RETRY_REFUSED_FETCH_WAITS="0 0" \
		bash "${subject}" "${work}/stand-in" "${dir}" "two words" '*' >"${dir}/out" 2>"${dir}/err" </dev/null
	code=$?
	runs="$(cat "${dir}/runs")"
	out="$(sort -u "${dir}/out")"
	[ "${code}" = "${want_code}" ] && [ "${runs}" = "${want_runs}" ] || verdict=FAILED
	# The command's own words reach the log, its stdout carries nothing else, its
	# arguments arrive unsplit, and every repetition is announced.
	[ "${out}" = "stdout of a run with arguments <two words> <*>" ] || verdict=FAILED
	[ "$(grep -cF -- "stdout of a run" "${dir}/out")" = "${want_runs}" ] || verdict=FAILED
	grep -qF -- "${answer#*|}" "${dir}/err" || verdict=FAILED
	[ "$(grep -c '^::warning::' "${dir}/err")" = "$((want_runs - 1))" ] || verdict=FAILED
	[ -z "$(ls -A "${work}/tmp")" ] || verdict=FAILED
	[ "${verdict}" = OK ] || failures=$((failures + 1))
	printf '  [%-6s] %s (exit %s, %s run(s))\n' "${verdict}" "${name}" "${code}" "${runs}"
}

check "a good build runs once" 0 1 "0|built"
check "a refusal mentioned by a good build changes nothing" 0 1 "0|${login}"
check "refused once, then good" 0 2 "128|${login}" "0|built"
check "no login for a private source is a refusal too" 0 2 "128|fatal: could not read Password for 'https://github.com': x" "0|built"
check "refused twice, then good" 0 3 "1|${busy}" "1|${nix503}" "0|built"
check "refused every time: three runs, and the command's own code" 7 3 "7|${login}"
check "refused once, then a compile error: that error ends it" 2 2 "1|${login}" "2|Error: undeclared identifier"
check "a compile error is not repeated" 3 1 "3|Error: undeclared identifier"
check "a wrong hash is not repeated" 102 1 "102|error: hash mismatch in fixed-output derivation"
check "a missing file is not repeated" 1 1 "1|error: unable to download 'https://github.com/a/b': HTTP error 404"
check "no login for another host is not repeated" 1 1 "1|fatal: could not read Username for 'https://example.org': x"

checks=$((checks + 1))
bash "${subject}" >/dev/null 2>&1 </dev/null
code=$?
if [ "${code}" = 64 ]; then
	echo "  [OK    ] no command at all is a usage error"
else
	failures=$((failures + 1))
	echo "  [FAILED] no command at all ended with ${code}, not 64"
fi

# The waits that CI uses: every case above sets its own, so a default that
# went missing (and with it every repetition) would pass them all.
checks=$((checks + 1))
mkdir "${work}/bin" "${work}/default"
echo 0 >"${work}/default/runs"
printf '1\n%s\n' "${login}" >"${work}/default/last"
printf '#!/usr/bin/env bash\necho "$1" >>"%s"\n' "${work}/waited" >"${work}/bin/sleep"
chmod +x "${work}/bin/sleep"
env -u RETRY_REFUSED_FETCH_WAITS PATH="${work}/bin:${PATH}" RUNNER_TEMP="${work}/tmp" \
	bash "${subject}" "${work}/stand-in" "${work}/default" a b >/dev/null 2>&1 </dev/null
waited="$(tr '\n' ' ' <"${work}/waited")"
if [ "${waited}" = "30 90 " ] && [ "$(cat "${work}/default/runs")" = 3 ]; then
	echo "  [OK    ] without a setting it waits 30 s and 90 s, three runs"
else
	failures=$((failures + 1))
	echo "  [FAILED] without a setting it waited '${waited}'"
fi

echo
if [ "${failures}" -ne 0 ] || [ "${checks}" -ne 13 ]; then
	echo "RESULT: FAILED — ${failures} of ${checks} case(s), 13 wanted"
	exit 1
fi
echo "RESULT: OK — ${checks} case(s)"
