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
#   floors       no island / no escaped payload / nothing reached → --manifest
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

# expect_named <name> <expected-rc> <must-name> <page-body> [extra checker args...]
# `expect`, and the checker's output must also contain <must-name>: the finding
# or refusal it prints for this case. A case that is rejected for some other
# reason — or whose detector is gone while another one still fires — fails.
expect_named() {
	local name="$1" want="$2" must="$3" body="$4"
	shift 4
	local dir="${work}/ncase-${pass}-${fail}-$RANDOM"
	mkdir -p "${dir}"
	printf '%s' "${body}" >"${dir}/index.html"
	local out
	out="$(node "${checker}" "${dir}" --quiet "$@" 2>&1)"
	local rc=$?
	if [ "${rc}" -eq "${want}" ] && printf '%s' "${out}" | grep -qF -- "${must}"; then
		report_pass "${name} (rc=${rc}, names '${must}')"
	else
		report_fail "${name}: expected rc=${want} naming '${must}', got rc=${rc}" "${out}"
	fi
}

SHELL_HEAD='<!doctype html><html><head><title>t</title></head><body>'
SHELL_TAIL='</body></html>'

echo "== the five breakouts, each of which must be rejected =="

expect_named "an injected element" 1 \
	"INJECTED ELEMENT <btprobe>" \
	"${SHELL_HEAD}<p>name: <btprobe>x</btprobe></p>${SHELL_TAIL}"

expect_named "an injected attribute" 1 \
	"INJECTED ATTRIBUTE btprobe on <span>" \
	"${SHELL_HEAD}<span title=\"name\" btprobe=\"1\">x</span>${SHELL_TAIL}"

expect_named "a javascript: URL" 1 \
	"DANGEROUS URL SCHEME in href" \
	"${SHELL_HEAD}<a href=\"javascript:btprobe()\">open</a>${SHELL_TAIL}"

expect_named "an event-handler attribute" 1 \
	"EVENT HANDLER onclick on <div>" \
	"${SHELL_HEAD}<div onclick=\"btprobe()\">x</div>${SHELL_TAIL}"

expect_named "a breakout from the JSON island" 1 \
	"INLINE JSON ISLAND IS NOT ONE JSON VALUE" \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"</script><btprobe>\"}</script>${SHELL_TAIL}"

# The island cases carry no `<btprobe>` element after the break, so only the
# island detector can catch them: one is closed early by a `</script>` inside a
# string (what remains is not one JSON value), one contains `<!--`, and one is
# closed early on a page that does not carry the needle at all.
expect_named "an island closed early by </script> in a string" 1 \
	"INLINE JSON ISLAND IS NOT ONE JSON VALUE" \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"btprobe</script>\"}</script>${SHELL_TAIL}"

expect_named "an island containing <!--" 1 \
	"INLINE JSON ISLAND CONTAINS <!--" \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"btprobe<!--<script>\"}</script>${SHELL_TAIL}"

expect_named "an island closed early on a page without the needle" 1 \
	"INLINE JSON ISLAND IS NOT ONE JSON VALUE" \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"</script>\"}</script>${SHELL_TAIL}"

# There is no separate "island contains </script" detector: the tokeniser ends
# the element at the first `</script` in any letter case, as the HTML tokenizer
# does, so an early one inside a string is refused as not one JSON value. This
# case pins that, with a mixed-case end tag and more JSON after it.
expect_named "an early </script> inside island text is refused as not one JSON value" 1 \
	"INLINE JSON ISLAND IS NOT ONE JSON VALUE" \
	"${SHELL_HEAD}<script type=\"application/json\" id=\"i\">{\"p\":\"a</ScRiPt>b\",\"q\":[1,2]}</script>${SHELL_TAIL}"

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

expect_named "a site the payload never reached, with a floor" 3 \
	"NOTHING MEASURED — 0 page(s) carry the payload" \
	"${SHELL_HEAD}<p>nothing hostile here</p>${SHELL_TAIL}" --min-carriers 1

expect "…and the same site with no floor is simply clean" 0 \
	"${SHELL_HEAD}<p>nothing hostile here</p>${SHELL_TAIL}"

echo "== the manifest floors: island, non-vacuity and REACHED =="

# expect_m <name> <expected-rc> <must-name> <manifest|missing> <page-body> [json-body]
# A site at <dir>/site (index.html when <page-body> is non-empty, d/x.json when
# <json-body> is given), checked with --manifest. For a refusal the output must
# name <must-name>, so a case cannot pass on some other, earlier failure.
expect_m() {
	local name="$1" want="$2" must="$3" man="$4" page="$5" json="${6:-}"
	local dir="${work}/mcase-${pass}-${fail}-$RANDOM"
	local rel="${PAGE_REL:-index.html}"
	mkdir -p "${dir}/site/d" "$(dirname "${dir}/site/${rel}")"
	[ -n "${page}" ] && printf '%s' "${page}" >"${dir}/site/${rel}"
	[ -n "${json}" ] && printf '%s' "${json}" >"${dir}/site/d/x.json"
	[ "${man}" != "missing" ] && printf '%s' "${man}" >"${dir}/m.json"
	local out
	out="$(node "${checker}" "${dir}/site" --quiet --manifest "${dir}/m.json" 2>&1)"
	local rc=$?
	if [ "${rc}" -eq "${want}" ] && { [ -z "${must}" ] || printf '%s' "${out}" | grep -qF -- "${must}"; }; then
		report_pass "${name} (rc=${rc})"
	else
		report_fail "${name}: expected rc=${want} naming '${must}', got rc=${rc}" "${out}"
	fi
}

# mf <islandReachingPoisoned> [entryPageIslandReachingPoisoned]: a manifest whose
# payload is `<btprobe>`. The entry-page flag defaults to false.
# A third argument adds payloads.token (the corpus carries the island's id).
mf() {
	local tok=""
	[ -n "${3:-}" ] && tok=',"token":" bt-data"'
	printf '{"format":"blocktracer/hostile-corpus-manifest@2","chain":"hostile-gate","judged":true,"payloads":{"payload":"<btprobe>","island":"x"%s},"poisonedPaths":[],"islandReaching":[],"islandReachingPoisoned":%s,"entryPageIslandReaching":[],"entryPageIslandReachingPoisoned":%s}' "$tok" "$1" "${2:-false}"
}

ISLAND_CLEAN="<script type=\"application/json\" id=\"i\">{\"p\":1}</script>"
ISLAND_CARRIES="<script type=\"application/json\" id=\"i\">{\"p\":\"\\u003cbtprobe\\u003e\"}</script>"
ESCAPED_TEXT="<p>Foo&lt;btprobe&gt;</p>"
LS="$(printf '\342\200\250')"
PS="$(printf '\342\200\251')"

expect_m "a missing manifest is refused, never a weaker floor" 3 \
	"is missing, unreadable or not a blocktracer/hostile-corpus-manifest@2" missing \
	"${SHELL_HEAD}${ESCAPED_TEXT}${ISLAND_CLEAN}${SHELL_TAIL}"
expect_m "an unreadable manifest is refused" 3 \
	"is missing, unreadable or not a blocktracer/hostile-corpus-manifest@2" "not json" \
	"${SHELL_HEAD}${ESCAPED_TEXT}${ISLAND_CLEAN}${SHELL_TAIL}"
expect_m "REACHED: nothing poisoned in the output is refused by name" 3 "NOTHING REACHED" \
	"$(mf false)" ""
expect_m "island-reaching corpus, no island carries the payload" 3 "island floor" \
	"$(mf true)" "${SHELL_HEAD}${ESCAPED_TEXT}${ISLAND_CLEAN}${SHELL_TAIL}"
expect_m "…and an island that carries it meets the floor" 0 "" \
	"$(mf true)" "${SHELL_HEAD}${ESCAPED_TEXT}${ISLAND_CARRIES}${SHELL_TAIL}"
expect_m "no island-reaching field poisoned, and no island at all" 3 "island floor" \
	"$(mf false)" "${SHELL_HEAD}${ESCAPED_TEXT}${SHELL_TAIL}"
expect_m "…and one clean island meets the floor" 0 "" \
	"$(mf false)" "${SHELL_HEAD}${ESCAPED_TEXT}${ISLAND_CLEAN}${SHELL_TAIL}"
# THE ENTRY-PAGE ISLANDS. A tx, block or address page carries its published /d objects
# in a `#bt-data` island, so a poisoned field that reaches those objects reaches the
# island. When the manifest says one was poisoned, at least one such page's `#bt-data`
# island must carry the payload; another island, or a debug or home page's, does not
# count. PAGE_REL places the page (default index.html).
BT_DATA_CLEAN="<script type=\"application/json\" id=\"bt-data\">{\"kind\":\"tx\"}</script>"
BT_DATA_CARRIES="<script type=\"application/json\" id=\"bt-data\">{\"kind\":\"tx\",\"facts\":{\"outcome\":{\"reason\":\"\\u003cbtprobe\\u003e\"}}}</script>"
TX_PAGE=c/tx/0xab/index.html
PAGE_REL=$TX_PAGE expect_m "entry-page island floor: a poisoned entry-page field and no #bt-data island carrying it is refused" 3 \
	"entry-page island floor" "$(mf true true)" "${SHELL_HEAD}${ESCAPED_TEXT}${ISLAND_CARRIES}${BT_DATA_CLEAN}${SHELL_TAIL}"
PAGE_REL=$TX_PAGE expect_m "entry-page island floor: ...and a #bt-data island that carries it meets it" 0 "" \
	"$(mf true true)" "${SHELL_HEAD}${ESCAPED_TEXT}${BT_DATA_CARRIES}${SHELL_TAIL}"
PAGE_REL=$TX_PAGE expect_m "entry-page island floor: no entry-page field poisoned needs no #bt-data carrier" 0 "" \
	"$(mf true false)" "${SHELL_HEAD}${ESCAPED_TEXT}${ISLAND_CARRIES}${BT_DATA_CLEAN}${SHELL_TAIL}"
PAGE_REL=c/tx/0xab/debug/index.html expect_m "entry-page island floor: a carrier on a debug page does not meet it" 3 \
	"entry-page island floor" "$(mf true true)" "${SHELL_HEAD}${ESCAPED_TEXT}${BT_DATA_CARRIES}${SHELL_TAIL}"
PAGE_REL=index.html expect_m "entry-page island floor: a carrier on the home page does not meet it" 3 \
	"entry-page island floor" "$(mf true true)" "${SHELL_HEAD}${ESCAPED_TEXT}${BT_DATA_CARRIES}${SHELL_TAIL}"
PAGE_REL=$TX_PAGE expect_m "REACHED names the entry-page islands it counted and the first tx page carrying it" 0 \
	"entry-page islands (#bt-data): 1 of 1 carry the payload, first tx page c/tx/0xab/index.html" \
	"$(mf true true)" "${SHELL_HEAD}${ESCAPED_TEXT}${BT_DATA_CARRIES}${SHELL_TAIL}"

# CHAIN TEXT CANNOT BE MISTAKEN FOR PAGE DATA. Every page must be readable by the
# reader's rule, and when the corpus carries the island's id (payloads.token) its
# neutralised form must appear on a page.
expect_m "a page with the island's id outside its island is a finding (PAGE UNREADABLE)" 1 \
	"PAGE UNREADABLE: a second \"bt-data\" token outside the one island" \
	"$(mf false)" "${SHELL_HEAD}${ESCAPED_TEXT}<p>bt-data</p>${BT_DATA_CLEAN}${SHELL_TAIL}"
expect_m "a page without an island holding the island's id is a finding (PAGE UNREADABLE)" 1 \
	"PAGE UNREADABLE: the page carries the \"bt-data\" token" \
	"$(mf false)" "${SHELL_HEAD}${ESCAPED_TEXT}<a title=\"bt&#45;data\">x</a>${ISLAND_CLEAN}${SHELL_TAIL}"
expect_m "token floor: a corpus carrying the island's id and no page showing it neutralised is refused" 3 \
	"token floor" "$(mf false false token)" "${SHELL_HEAD}${ESCAPED_TEXT}${ISLAND_CLEAN}${SHELL_TAIL}"
expect_m "token floor: ...and a page showing it neutralised meets it, and is readable" 0 \
	"island-id token: 1 neutralised on pages" \
	"$(mf false false token)" "${SHELL_HEAD}${ESCAPED_TEXT}<p>bt&hyphen;data</p>${BT_DATA_CLEAN}${SHELL_TAIL}"

# MUTANT: the entry-page island floor removed. A copy of the checker whose floor
# condition is `false` must let the first case above through (exit 0), so that case
# fails by name if the floor goes; the target must occur once.
mutant_checker="${work}/check-untrusted-text-no-entry-floor.mjs"
if node -e '
const fs = require("fs");
const [src, dst] = process.argv.slice(1);
const s = fs.readFileSync(src, "utf8");
const t = "if (MANIFEST && MANIFEST.entryPageIslandReachingPoisoned && entryIslandCarriers < 1) {";
if (s.split(t).length !== 2) process.exit(4);
fs.writeFileSync(dst, s.replace(t, "if (false) {"));
' "${checker}" "${mutant_checker}"; then
	mdir="${work}/mutant-entry-floor"
	mkdir -p "${mdir}/site/d"
	mkdir -p "${mdir}/site/c/tx/0xab"
	printf '%s' "${SHELL_HEAD}${ESCAPED_TEXT}${ISLAND_CARRIES}${BT_DATA_CLEAN}${SHELL_TAIL}" >"${mdir}/site/c/tx/0xab/index.html"
	mf true true >"${mdir}/m.json"
	node "${mutant_checker}" "${mdir}/site" --quiet --manifest "${mdir}/m.json" >/dev/null 2>&1
	mrc=$?
	if [ "${mrc}" -eq 0 ]; then
		report_pass "mutant 'entry-page island floor removed': the uncarried #bt-data case passes it (rc=0), so that case goes red without the floor"
	else
		report_fail "mutant 'entry-page island floor removed' did not let the case through (rc=${mrc})"
	fi
else
	report_fail "mutant 'entry-page island floor removed': its target does not occur exactly once in the checker"
fi

expect_m "an island holding a raw U+2028 is rejected" 1 \
	"INLINE JSON ISLAND CONTAINS A RAW U+2028" \
	"$(mf false)" "${SHELL_HEAD}${ESCAPED_TEXT}<script type=\"application/json\" id=\"i\">{\"p\":\"a${LS}b\"}</script>${SHELL_TAIL}"
expect_m "an island holding a raw U+2029 is rejected" 1 \
	"INLINE JSON ISLAND CONTAINS A RAW U+2029" \
	"$(mf false)" "${SHELL_HEAD}${ESCAPED_TEXT}<script type=\"application/json\" id=\"i\">{\"p\":\"a${PS}b\"}</script>${SHELL_TAIL}"
expect_m "a raw payload is a finding (exit 1), never 'nothing measured'" 1 "INJECTED ELEMENT" \
	"$(mf false)" "${SHELL_HEAD}<p>x<btprobe>y</btprobe></p>${ISLAND_CLEAN}${SHELL_TAIL}"
expect_m "non-vacuity: reached, but escaped 0 times and raw 0 times" 3 "non-vacuity floor" \
	"$(mf false)" "${SHELL_HEAD}<p>plain btprobe text</p>${ISLAND_CLEAN}${SHELL_TAIL}"

# The gate is the checker's only production caller, and the floors above exist
# only with a manifest, so the gate must pass one.
if grep -q -- '--manifest "${manifest}"' "${repo_root}/ci/test/untrusted-text.sh"; then
	report_pass "the gate passes the corpus manifest to the checker"
else
	report_fail "the gate passes the corpus manifest to the checker" \
		"ci/test/untrusted-text.sh no longer passes --manifest"
fi
expect_m "the payload escaped only in published JSON meets the floor" 0 "" \
	"$(mf false)" "${SHELL_HEAD}${ISLAND_CLEAN}${SHELL_TAIL}" '{"reason":"r<btprobe>"}'
expect_m "published JSON carrying the payload that does not parse is rejected" 1 "DOES NOT PARSE" \
	"$(mf false)" "${SHELL_HEAD}${ESCAPED_TEXT}${ISLAND_CLEAN}${SHELL_TAIL}" '{"reason":"r"} btprobe'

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
	"snapshot.json provenance.recorder differs from the capture (read by S5-SOURCE-RECORDER-KNOWN" \
	"$(cap test-recorder r)" "$(cap 'test-recorder<btprobe>' r)"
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
