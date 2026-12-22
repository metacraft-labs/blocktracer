#!/usr/bin/env bash
#
# untrusted-text-test.sh — the escaping gate's own test suite.
#
# A gate nobody has watched fail is a gate that might be passing vacuously, and
# this one passes on the current tree by design — which is exactly the state in
# which a broken detector is invisible. So every case below hands
# tools/ci/check-untrusted-text.mjs a page carrying ONE deliberate breakout and
# asserts it is rejected, plus a clean control and an empty control.
#
# The cases are not hypothetical shapes. Each is the exact form the payload in
# tools/ci/hostile-chain-corpus.mjs would take if the corresponding half of the
# boundary were removed:
#
#   element      `text` stops calling escapeHtml           → <btprobe>
#   attribute    `escapeAttr` stops escaping `"`           → " btprobe=1 x="
#   URL scheme   an href is built from a chain string      → javascript:…
#   handler      an on* attribute is emitted from data     → onclick="…"
#   raw-text     the JSON island stops escaping `<`        → </script><btprobe>
#   island       the island is closed early, or holds <!--  → </script> / <!--
#   carriers     the hostile corpus stops being rendered   → --min-carriers
#   islands      the payload stops reaching an island      → --min-island-carriers
#   precheck     the corpus poisons a field a rule reads    → hostile-corpus-precheck.mjs
#
# The last case is the one that matters most and the one a checker of this shape
# usually lacks: a run over a site the payload never reached is a PASS that
# measured nothing, and it must be a failure instead.
#
# Usage: ci/test/untrusted-text-test.sh

set -uo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
checker="${repo_root}/tools/ci/check-untrusted-text.mjs"

pass=0
fail=0
work="$(mktemp -d "${TMPDIR:-/tmp}/untrusted-text-test.XXXXXX")"
trap 'rm -rf "${work}"' EXIT

report_pass() {
	pass=$((pass + 1))
	echo "  ok   $1"
}
report_fail() {
	fail=$((fail + 1))
	echo "  FAIL $1" >&2
	[ -n "${2:-}" ] && echo "       $2" >&2
}

# expect <name> <expected-rc> <page-body> [extra checker args...]
expect() {
	local name="$1" want="$2" body="$3"
	shift 3
	local dir="${work}/case-${pass}-${fail}-$RANDOM"
	mkdir -p "${dir}"
	printf '%s' "${body}" >"${dir}/index.html"
	local out
	out="$(node "${checker}" "${dir}" --quiet "$@" 2>&1)"
	local rc=$?
	if [ "${rc}" -eq "${want}" ]; then
		report_pass "${name} (rc=${rc})"
	else
		report_fail "${name}: expected rc=${want}, got rc=${rc}" "${out}"
	fi
}

SHELL_HEAD='<!doctype html><html><head><title>t</title></head><body>'
SHELL_TAIL='</body></html>'

echo "== the five breakouts, each of which must be rejected =="

expect "an injected element" 1 \
	"${SHELL_HEAD}<p>name: <btprobe>x</btprobe></p>${SHELL_TAIL}"

expect "an injected attribute" 1 \
	"${SHELL_HEAD}<span title=\"name\" btprobe=\"1\">x</span>${SHELL_TAIL}"

expect "a javascript: URL" 1 \
	"${SHELL_HEAD}<a href=\"javascript:btprobe()\">open</a>${SHELL_TAIL}"

expect "an event-handler attribute" 1 \
	"${SHELL_HEAD}<div onclick=\"btprobe()\">x</div>${SHELL_TAIL}"

expect "a breakout from the JSON island" 1 \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"</script><btprobe>\"}</script>${SHELL_TAIL}"

# The island cases carry no `<btprobe>` element after the break, so only the
# island detector can catch them: one is closed early by a `</script>` inside a
# string (what remains is not one JSON value), one contains `<!--`, and one is
# closed early on a page that does not carry the needle at all.
expect "an island closed early by </script> in a string" 1 \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"btprobe</script>\"}</script>${SHELL_TAIL}"

expect "an island containing <!--" 1 \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"btprobe<!--<script>\"}</script>${SHELL_TAIL}"

expect "an island closed early on a page without the needle" 1 \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"</script>\"}</script>${SHELL_TAIL}"

echo "== the controls, which must NOT be rejected =="

# The exact shape the current tree emits: a contract name inside a
# double-quoted attribute, with `"` and `&` escaped and `<` left alone. This is
# what `grep -F '<btprobe>'` reports as a hit and what a correct checker must
# not. If this case ever fails, the gate has started crying wolf and would be
# deleted within a day — see the header of check-untrusted-text.mjs.
expect "a payload correctly escaped in an attribute value" 0 \
	"${SHELL_HEAD}<span title=\"Published by Foo&lt;btprobe&gt;&quot; btprobe=1 x=&quot;javascript:btprobe()&amp;btprobe;\">x</span>${SHELL_TAIL}"

expect "a payload correctly escaped in a text node" 0 \
	"${SHELL_HEAD}<p>Foo&lt;btprobe&gt;\" btprobe=1 x=\"javascript:btprobe()&amp;btprobe;</p>${SHELL_TAIL}"

expect "a payload inside a JSON island with < escaped" 0 \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"\\u003cbtprobe\\u003e\"}</script>${SHELL_TAIL}"

expect "a payload inside a JSON island with every breakout escaped" 0 \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"btprobe\\u003c/script\\u003e\\u003c!--\"}</script>${SHELL_TAIL}"

echo "== the vacuity floor: a clean site must not pass as if it were measured =="

expect "a site the payload never reached, with a floor" 3 \
	"${SHELL_HEAD}<p>nothing hostile here</p>${SHELL_TAIL}" --min-carriers 1

expect "…and the same site with no floor is simply clean" 0 \
	"${SHELL_HEAD}<p>nothing hostile here</p>${SHELL_TAIL}"

# The island floor: pages carry the payload, but no island does, so the
# island detectors measured nothing.
expect "payload on the page but in no island, with an island floor" 3 \
	"${SHELL_HEAD}<p>Foo&lt;btprobe&gt;</p><script type=\"application/json\" id=\"i\">{\"p\":1}</script>${SHELL_TAIL}" --min-island-carriers 1

expect "…and an island that carries it meets the floor" 0 \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"\\u003cbtprobe\\u003e\"}</script>${SHELL_TAIL}" --min-island-carriers 1

echo "== the corpus pre-check: a poisoned rule-read field is refused by name =="

precheck="${repo_root}/tools/ci/hostile-corpus-precheck.mjs"

# precheck_case <name> <expected-rc> <must-name> <capture json> <corpus json>
# Writes the two snapshots, runs the pre-check, and asserts its exit code and —
# for a refusal — that the output names <must-name>.
precheck_case() {
	local name="$1" want="$2" must="$3" src="$4" corpus="$5"
	local dir="${work}/precheck-${pass}-${fail}-$RANDOM"
	mkdir -p "${dir}/src" "${dir}/corpus"
	printf '%s' "${src}" >"${dir}/src/snapshot.json"
	printf '%s' "${corpus}" >"${dir}/corpus/snapshot.json"
	local out
	out="$(node "${precheck}" "${dir}/src" "${dir}/corpus" hostile-gate 2>&1)"
	local rc=$?
	if [ "${rc}" -eq "${want}" ] && { [ -z "${must}" ] || printf '%s' "${out}" | grep -qF -- "${must}"; }; then
		report_pass "${name} (rc=${rc})"
	else
		report_fail "${name}: expected rc=${want} naming '${must}', got rc=${rc}" "${out}"
	fi
}

# A one-transaction capture by a recorder the source-display table does not
# list, so the rule does not judge it and no bundle is needed.
cap() { # <recorder id> <reason>
	printf '{"provenance":{"recorder":{"id":"%s","traceSchema":"ctfs/v6"},"runtimeCommit":"%s"},"transactions":[{"txHash":"0x01","reason":"%s"}]}' \
		"$1" "0123456789abcdef0123456789abcdef01234567" "$2"
}

precheck_case "a corpus that poisoned the recorder id is refused, naming the path" 1 \
	"provenance.recorder" "$(cap test-recorder r)" "$(cap 'test-recorder<btprobe>' r)"
precheck_case "a corpus that poisoned only free text passes" 0 "" \
	"$(cap test-recorder r)" "$(cap test-recorder 'r<btprobe>')"
precheck_case "two empty snapshots compare nothing and are refused" 1 \
	"nothing was compared" '{}' '{}'
precheck_case "a capture without a required path is refused, naming it" 1 \
	"provenance.runtimeCommit is absent" \
	'{"provenance":{"recorder":{"id":"test-recorder"}},"transactions":[{"txHash":"0x01"}]}' \
	'{"provenance":{"recorder":{"id":"test-recorder"}},"transactions":[{"txHash":"0x01"}]}'
precheck_case "a judged capture with no source bundle is refused" 1 \
	"no source bundle" "$(cap aztec-avm r)" "$(cap aztec-avm r)"

echo
if [ "${fail}" -eq 0 ]; then
	echo "untrusted-text-test.sh: ${pass} passed"
	exit 0
fi
echo "untrusted-text-test.sh: ${pass} passed, ${fail} FAILED" >&2
exit 1
