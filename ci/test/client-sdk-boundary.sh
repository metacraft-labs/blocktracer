#!/usr/bin/env bash
#
# client-sdk-boundary.sh — enforce the BlockTracer Client SDK's boundary, BY
# NAME, in both directions.
#
# WHY THIS EXISTS
# ---------------
# The Client SDK specification, §1.1: "Enforcement is a **bidirectional import
# lint** (M12a), not a review convention, for the same reason BlockTracer
# already lints its facade boundary: a rule that depends on someone remembering
# it is not a boundary."
#
# This is the chain-side half. The debugger-side half lives in the codetracer
# repository (`ci/test/sdk-facade-boundary.sh`), where the package it
# constrains lives. The two are deliberately not one script: each guards the
# package in its own repository, and neither can be disarmed by editing the
# other.
#
# THE THREE DIRECTIONS
# --------------------
#
#   DOWNWARD   The Client SDK may import the Embed SDK — but only through the
#              Embed SDK's facade (`codetracer_embed`), and only from ONE
#              module (`src/blocktracer_client_embed.nim`). Everything else in
#              the package must compile with no debugger anywhere near it,
#              which is what makes "most of what the Client SDK does is not
#              debugging" (Client-SDK.md §1) a checkable property rather than a
#              claim.
#
#   UPWARD     The Embed SDK must contain NO CHAIN CONCEPT — no transaction, no
#              block, no chain id, no generation, and no import of this package
#              (CodeTracer-Embed-SDK.md §3.2, last row; Client-SDK.md §1.1).
#              This is the direction that will actually be tested by events,
#              because BlockTracer is that SDK's first consumer and a chain
#              concept added "just for BlockTracer" always looks local and
#              reasonable. Noir Studio is the second consumer that needs the
#              whole lower layer and none of this one, which is what makes this
#              a boundary rather than a guess (Client-SDK.md §2).
#
#   OUTWARD    A consumer must reach this package only through its facade
#              (`src/blocktracer_client.nim`). Reaching into
#              `src/blocktracer_client/session` directly pins an internal as
#              public ABI, and the stability contract — "internal refactors
#              that do not change the facade are not breaking changes" —
#              becomes false the moment one consumer does it.
#
# HOW A CONSUMER IS DECLARED
# --------------------------
# Nothing is a consumer by accident. A file opts in in one of two spellings,
# both committed and both visible in review — the same two spellings
# codetracer's sdk-facade-boundary.sh uses, because a second convention for the
# same idea is a second thing to learn:
#
#   a. a header comment within the file's first ${MARKER_SCAN_LINES} lines:
#
#          ## SDK-CONSUMER: <reason>
#
#   b. a `.sdk-consumer` file in the file's directory or any ancestor up to the
#      repo root, whose contents are the reason. This is for a whole tree of
#      consumer code — the explorer's pages and components — where marking each
#      file would be noise.
#
# WHY LEXICAL, AND WHAT THAT COSTS
# --------------------------------
# The import graph is computed by reading `import` / `from` / `include`
# statements, not by asking the Nim compiler. That keeps the guard in the
# cheap, always-runnable half of CI (pure bash + awk, no toolchain, about a
# second). The cost is that resolution mimics Nim's rather than being Nim's:
# the importing file's own directory first, then the search roots below. If the
# two ever disagree, the resolver is what is wrong, not the rule.
#
# Usage:
#   ci/test/client-sdk-boundary.sh
#   ci/test/client-sdk-boundary.sh --root DIR          # drive a synthetic tree
#   ci/test/client-sdk-boundary.sh --embed-root DIR    # where codetracer's
#                                                      # viewmodel/ lives
#   ci/test/client-sdk-boundary.sh --require-embed     # absence of the Embed
#                                                      # SDK source is a failure
#   ci/test/client-sdk-boundary.sh --list-graph        # print the SDK's graph
#
# `--root` and `--embed-root` exist so ci/test/client-sdk-boundary-test.sh can
# drive every check against synthetic trees, including deliberate violations.

set -uo pipefail

# Answers from normpath / resolve_module, which write to globals rather than
# printing — see the comment above normpath.
NORMPATH_RESULT=""
RESOLVED_MODULE=""

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

# The facade — the one module a consumer may import.
FACADE_REL="src/blocktracer_client.nim"
FACADE_MODULE="blocktracer_client"

# The package's internals. Everything under here is private.
SDK_SUBTREE="src/blocktracer_client"

# The single module allowed to import the Embed SDK, and the Embed SDK's own
# facade module name. Both are asserted to appear in the facade's constants, so
# renaming a file without renaming the constant (or vice versa) is caught
# rather than silently disarming this guard.
EMBED_HANDOFF_REL="src/blocktracer_client_embed.nim"
EMBED_HANDOFF_MODULE="blocktracer_client_embed"
EMBED_FACADE_MODULE="codetracer_embed"

# The one entry point a BROWSER build may import instead of the facade, and the
# single internal it is allowed to carry.
#
# The facade's graph reaches `std/sha1` (via `blocktracer/contract/ids`), which
# does not compile on the JS backend, so `client/hydrate/` — the bundle that
# reads a shared URL and decides where the session lands — cannot import it.
# §6.0a's grammar and precedence need nothing but `std/strutils` and
# `std/tables`, so they get a named entry point of their own.
#
# What this guard enforces is that the entry point stays that narrow. Its whole
# value is being compilable for a browser; a second internal reaching into the
# reader or the contract would take that away silently — `nim js` would fail in
# a repository whose lint was green, or worse, the import would be pure and the
# next one would not be.
DEEPLINK_ENTRY_REL="src/blocktracer_client_deeplink.nim"
DEEPLINK_ENTRY_MODULE="blocktracer_client_deeplink"
DEEPLINK_INTERNAL_REL="src/blocktracer_client/deeplink.nim"

# The SECOND browser entry point, for the same reason and with the same guard:
# object-path derivation. `/search?q=` is resolved in a tab because a static
# file server never sees a query string, so Search-And-Routing §4's "the client
# computes the object path from the identifier and fetches it" happens there —
# and the alternative to this entry point is a JavaScript restatement of
# `d/{chain}/tx/{shard}/{hash}.json`, which is the second place for the layout
# to drift that `paths.nim` exists to prevent.
#
# Unlike the deep link, this one carries four modules rather than one, and each
# is named below rather than waved at. `paths` needs the sharding rule, the
# identifier-encoding vocabulary that rule is parameterised on, and the contract
# version — all pure and JS-safe; what it must NOT reach is
# `blocktracer/contract/ids`, which is where `std/sha1` and therefore
# `std/endians` and therefore `copyMem` come in. The allowlist is the whole
# point: it is short enough that adding to it is visible.
#
# `identifier_encoding.nim` WAS ADDED DELIBERATELY, and this is the note the
# refusal message asks for. A sharded object path is derived from an identifier,
# and how an identifier is written is a per-chain, per-kind fact the registry
# publishes (`chains[<slug>].identifierEncoding`, Configuration.md §2.1) — so
# `paths.nim`'s signatures are written in that vocabulary and `shards.nim` reads
# each encoding's rule out of `tools/chain/identifier-encodings.json`. The
# alternative was a table of per-encoding behaviour inside `shards.nim`, which is
# a second place the layout could drift, in the one module whose whole purpose is
# that there is not one.
#
# IT IS JS-SAFE, AND THAT WAS MEASURED RATHER THAN ARGUED. It imports `std/json`
# for the compile-time `staticRead` of the closed set, which is exactly the kind
# of import this check exists to catch — so the search bundle was built before and
# after: `nim js` succeeds, and the validating path deliberately touches no
# `JsonNode` (see `sortedDeclaration`, which records the 78 KB that routing it
# through `newJObject` cost).
PATHS_ENTRY_REL="src/blocktracer_client_paths.nim"
PATHS_ENTRY_MODULE="blocktracer_client_paths"
PATHS_INTERNAL_REL="src/blocktracer_client/paths.nim"
PATHS_ALLOWED_RELS=(
	"src/blocktracer/contract/identifier_encoding.nim"
	"src/blocktracer/contract/shards.nim"
	"src/blocktracer/contract/version.nim"
)

# Where an unqualified module spec is looked up, after the importing file's own
# directory. Mirrors client/nim.cfg and the repo's own layout.
SEARCH_ROOTS=("src" "client/src" ".")

# How far into a file the `## SDK-CONSUMER:` header marker may appear.
MARKER_SCAN_LINES=40

# Modules the Client SDK's own graph must not contain, as POSIX ERE over the
# module spec (for anything outside the repo) or the repo-relative path (for
# anything inside it), each with the reason a reader needs.
FORBIDDEN_PATTERNS=(
	"(^|/)isonim/(ui|dsl|renderers|web|components|theming|layout|editor|native|ssr|ssr_nginx|accessibility)(/|$);an IsoNim rendering module — the SDK renders nothing (Client-SDK.md §3, inherited from CodeTracer-Embed-SDK.md §3.2)"
	"(^|/)karax(/|$)|(^|/)kdom(\.nim)?$|(^|/)vdom(\.nim)?$|(^|/)dom(\.nim)?$;a renderer or the DOM — the SDK renders nothing"
	"^client/;the explorer — the SDK is what the explorer consumes, not the other way round"
	"^src/blocktracer/demo/;the demo data GENERATOR. This package reads published files and must contain no producer-specific branch; importing one is how 'the front end never learns which producer wrote the tree' (Data-Contract.md §4) stops being true"
	"^src/blocktracer/publish/;the publisher — writing of any kind is excluded (Client-SDK.md §3)"
	"^src/blocktracer/validator\.nim$;the PRODUCER-side conformance validator. The consumer-side suite is blocktracer_client/conformance.nim and must not borrow the producer's oracle"
	"(^|/)(httpclient|asyncdispatch|asynchttpserver|net|nativesockets)(\.nim)?$;a socket. This package reads published files through an injected path->bytes closure; chain RPC of any kind is excluded (Client-SDK.md §3) and so is opening a connection itself"
	"(^|/)osproc(\.nim)?$;spawns processes — an embeddable library cannot"
	"(^|/)${EMBED_FACADE_MODULE}(\.nim)?$;the Embed SDK. The chain half of this package must compile with no debugger on the path at all; the handoff belongs in ${EMBED_HANDOFF_REL} and nowhere else (Client-SDK.md §5)"
)

# Identity. CodeTracer-Identity.md §4: the read path carries no identity, and
# M12a's deliverable is "no identity anywhere in this package".
#
# Matched case-insensitively as substrings, comments excluded — a comment has
# no behaviour, and this package's modules must be able to SAY that they carry
# no identity without tripping the guard that checks it. See token_hits below
# for why substring and not whole word.
#
# `session` is deliberately NOT a token: `ChainSession` is the generation pin
# (Static-Site-Architecture.md §3.3) and has nothing to do with a login. What
# is banned is unambiguous: nothing in a static-file reader has a reason to say
# `setCookie`.
IDENTITY_TOKENS=(
	"cookie"
	"setcookie"
	"set_cookie"
	"authorization"
	"authenticate"
	"bearer"
	"credentials"
	"withcredentials"
	"apikey"
	"api_key"
	"oauth"
	"jwt"
	"sessiontoken"
	"session_token"
	"accesstoken"
	"access_token"
	"refreshtoken"
	"userid"
	"user_id"
	"telemetry"
	"analytics"
	"sendbeacon"
	"fingerprint"
)

# Chain concepts, banned from the EMBED SDK's graph. Copied deliberately
# verbatim from codetracer's ci/test/sdk-facade-boundary.sh so the two halves
# of one boundary cannot drift into disagreeing about what a chain concept is;
# ci/test/client-sdk-boundary-test.sh asserts the two lists are identical when
# that repository is available.
#
# Three deliberate exclusions, because a lint that cries wolf gets switched off:
# bare `chain` (Value Origin Tracking has chains of causes), bare `block` (a
# CTFS container has byte blocks, and `BlockSource` is the Embed SDK's own
# name for its custom trace-source escape hatch) and bare `generation`
# (`sourceGeneration` is recompilation identity).
#
# `blocktracer` is in the list, which is also how the reverse import direction
# is enforced: the Embed SDK cannot name this package at all.
CHAIN_TOKENS=(
	"chainid"
	"chain_id"
	"chaingeneration"
	"chain_generation"
	"blocknumber"
	"block_number"
	"blockhash"
	"block_hash"
	"blockheight"
	"block_height"
	"blocktimestamp"
	"blockexplorer"
	"blocktracer"
	"txhash"
	"tx_hash"
	"transactionhash"
	"transaction_hash"
	"transactionindex"
	"transaction_index"
	"transactionreceipt"
)

# ---------------------------------------------------------------------------
# Argument handling
# ---------------------------------------------------------------------------

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
embed_root=""
require_embed=0
list_graph=0
while [ $# -gt 0 ]; do
	case "$1" in
	--root)
		shift
		root="$1"
		;;
	--embed-root)
		shift
		embed_root="$1"
		;;
	--require-embed) require_embed=1 ;;
	--list-graph) list_graph=1 ;;
	*)
		echo "client-sdk-boundary.sh: unknown argument '$1'" >&2
		exit 2
		;;
	esac
	shift
done
cd "${root}" || exit 2
root="$PWD"

# ---------------------------------------------------------------------------
# Reporting — every check runs and reports; the status is decided at the end,
# so one run tells a contributor everything that is wrong rather than the first
# thing.
# ---------------------------------------------------------------------------

failures=0
checks_run=0
skipped=0

check_ok() {
	checks_run=$((checks_run + 1))
	echo "  OK        $1"
}

check_failed() {
	checks_run=$((checks_run + 1))
	failures=$((failures + 1))
	echo "  VIOLATION $1"
}

check_skipped() {
	skipped=$((skipped + 1))
	echo "  SKIP      $1"
}

violation_detail() {
	echo "              $1"
}

# ---------------------------------------------------------------------------
# Nim import extraction
#
# Emits one module spec per line for a file. Handles the forms this repo
# actually uses:
#
#   import a                     import a, b            import a/b
#   import a/[b, c]              from a/b import c      include a
#   import a as b                import a except c
#   indented imports inside `when defined(js):`
#   bracket lists split over several lines
# ---------------------------------------------------------------------------

nim_imports() {
	[ -f "$1" ] || return 0
	awk '
	function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
	function count(s, ch,   n, i) {
		n = 0
		for (i = 1; i <= length(s); i++) if (substr(s, i, 1) == ch) n++
		return n
	}
	function emit_spec(spec) {
		spec = trim(spec)
		sub(/[ \t]+as[ \t]+.*$/, "", spec)
		spec = trim(spec)
		if (spec != "") print spec
	}
	function emit_list(body,   depth, i, ch, item, pre, inner, n, parts, j) {
		depth = 0; item = ""
		body = body ","
		for (i = 1; i <= length(body); i++) {
			ch = substr(body, i, 1)
			if (ch == "[") depth++
			else if (ch == "]") depth--
			if (ch == "," && depth == 0) {
				item = trim(item)
				if (item != "") {
					if (item ~ /\[.*\]$/) {
						pre = item; sub(/\[.*$/, "", pre); pre = trim(pre)
						sub(/\/$/, "", pre); pre = trim(pre)
						inner = item; sub(/^[^[]*\[/, "", inner); sub(/\][^]]*$/, "", inner)
						n = split(inner, parts, ",")
						for (j = 1; j <= n; j++) {
							if (trim(parts[j]) != "") emit_spec(pre "/" trim(parts[j]))
						}
					} else {
						emit_spec(item)
					}
				}
				item = ""
			} else {
				item = item ch
			}
		}
	}
	function flush(stmt,   p) {
		if (stmt ~ /^from[ \t]/) {
			sub(/^from[ \t]+/, "", stmt)
			p = index(stmt, " import ")
			if (p > 0) stmt = substr(stmt, 1, p - 1)
		} else {
			sub(/^import[ \t]+/, "", stmt)
			sub(/^include[ \t]+/, "", stmt)
		}
		sub(/[ \t]+except[ \t]+.*$/, "", stmt)
		emit_list(stmt)
	}
	{
		line = $0
		h = index(line, "#")
		if (h > 0) line = substr(line, 1, h - 1)
		t = trim(line)
		if (collecting == 0) {
			if (t ~ /^import[ \t]/ || t ~ /^from[ \t]/ || t ~ /^include[ \t]/ ||
			    t == "import" || t == "include") {
				buf = t
				collecting = 1
			} else {
				next
			}
		} else {
			if (t == "") next
			buf = buf " " t
		}
		if (buf ~ /^(import|from|include)$/) next
		if (count(buf, "[") == count(buf, "]") && buf !~ /,$/ && buf !~ /\[$/) {
			flush(buf)
			collecting = 0
			buf = ""
		}
	}
	END { if (collecting == 1) flush(buf) }
	' "$1"
}

# normpath PATH — collapse `.` and `..` textually, into the global
# NORMPATH_RESULT. No filesystem access, so it works for paths that do not
# exist yet (which is what the synthetic-tree tests need).
#
# It answers through a global rather than by printing, and so does
# resolve_module below, because the graph walk calls them thousands of times
# and a command substitution is a fork each. Doing it the tidy way made this
# guard take twelve seconds on the real Embed SDK graph; this way it takes
# under two, which is the difference between a lint that runs on every commit
# and one someone eventually moves to nightly.
normpath() {
	local p="$1" part last n
	local out=()
	local IFS='/'
	for part in $p; do
		case "${part}" in
		"" | ".") continue ;;
		"..")
			n="${#out[@]}"
			last=""
			[ "${n}" -gt 0 ] && last="${out[$((n - 1))]}"
			if [ "${n}" -gt 0 ] && [ "${last}" != ".." ]; then
				out=(${out[@]+"${out[@]:0:$((n - 1))}"})
			else
				out+=("..")
			fi
			;;
		*) out+=("${part}") ;;
		esac
	done
	NORMPATH_RESULT="${out[*]:-}"
}

# resolve_module SPEC IMPORTER_PATH — sets RESOLVED_MODULE to the path the spec
# resolves to inside the tree being scanned, or "" when it is external (stdlib,
# isonim, a sibling package).
resolve_module() {
	local spec="$1" importer="$2"
	RESOLVED_MODULE=""
	case "${spec}" in
	std/* | system | macros | unittest) return 0 ;;
	esac
	local dir candidate
	dir="${importer%/*}"
	[ "${dir}" = "${importer}" ] && dir="."
	normpath "${dir}/${spec}.nim"
	candidate="${NORMPATH_RESULT}"
	if [ -f "${candidate}" ]; then
		RESOLVED_MODULE="${candidate}"
		return 0
	fi
	case "${spec}" in
	./* | ../*) return 0 ;;
	esac
	local r
	for r in "${SEARCH_ROOTS[@]}"; do
		normpath "${r}/${spec}.nim"
		candidate="${NORMPATH_RESULT}"
		if [ -f "${candidate}" ]; then
			RESOLVED_MODULE="${candidate}"
			return 0
		fi
	done
	return 0
}

# closure_of FILE — every file reachable from FILE by imports, one per line,
# including FILE itself.
closure_of() {
	local start="$1"
	local queue=("${start}")
	# A delimited string rather than an associative array: this has to run under
	# the bash 3.2 that ships with macOS, where `declare -A` does not exist.
	local seen="|${start}|"
	local cur spec resolved
	while [ "${#queue[@]}" -gt 0 ]; do
		cur="${queue[0]}"
		queue=(${queue[@]+"${queue[@]:1}"})
		printf '%s\n' "${cur}"
		while read -r spec; do
			[ -n "${spec}" ] || continue
			resolve_module "${spec}" "${cur}"
			resolved="${RESOLVED_MODULE}"
			[ -n "${resolved}" ] || continue
			case "${seen}" in
			*"|${resolved}|"*) ;;
			*)
				seen="${seen}${resolved}|"
				queue+=("${resolved}")
				;;
			esac
		done < <(nim_imports "${cur}")
	done
}

# external_specs_of FILES... — module specs reached from a set of files that do
# not resolve inside the tree being scanned. These are what a forbidden-module
# rule has to match for `karax`, `isonim/ui` and friends.
external_specs_of() {
	local f spec
	for f in "$@"; do
		while read -r spec; do
			[ -n "${spec}" ] || continue
			resolve_module "${spec}" "${f}"
			if [ -z "${RESOLVED_MODULE}" ]; then
				printf '%s\n' "${spec}"
			fi
		done < <(nim_imports "${f}")
	done | sort -u
}

# token_hits TOKEN FILES... — case-insensitive SUBSTRING matches outside comment
# lines. Comments are excluded because a comment has no behaviour, and these
# modules must be able to cite the rule that constrains them without tripping
# the guard that checks it.
#
# Substring rather than whole-word, deliberately, and this is the one place
# this guard is stricter than codetracer's sibling half. A whole-word rule
# misses `DefaultChainId` and `parentBlockHash`: the banned token sits inside a
# larger identifier, which is exactly how a chain concept actually arrives —
# nobody adds a field called `chainid`. The tokens in both lists are compound
# spellings already (`blocknumber`, `txhash`), so the false-positive risk is
# small, and it is measured rather than assumed. What this guard actually scans
# is the FACADE'S IMPORT CLOSURE, not the whole tree, and that closure has held
# at 33 modules / 17 external specs with ZERO non-comment hits across every
# token in either list at each pin so far: 32 modules before M2b, 33 at
# `codetracer` `dev` 813510ad after it, and still 33 at 86719698 after M2a.
#
# The WIDER tree is a separate measurement, and as of 86719698 it is no longer
# zero, so record what it is rather than let a stale claim rot: substring-
# scanning all 194 `.nim` files under `src/frontend/viewmodel` finds
# `BlockTracerPanes`, an exported const in `src/frontend/headless_app/
# layout_model.nim` naming the five panes this repository renders, cited from
# two of that tree's unit tests, plus a `"blockExplorer"` string used as the
# deliberately-unrecognised pane name in a decode-failure fixture. Neither is
# reachable from the facade — `headless_app/` is CONSUMER code over there,
# carrying its own `.sdk-consumer` marker, and the dependency still runs one
# way — so the guard is right to stay green. But it means "the word BlockTracer
# does not occur in that tree" is no longer true, and a future widening of this
# scan past the closure has to reckon with those hits first.
#
# None of that is a false positive of SUBSTRING matching: every hit above is a
# genuine occurrence of the token, found where the rule does not reach, not a
# short word swallowed by a longer identifier. If a future measurement inside
# the closure is not zero, the answer is a more specific token, not a looser
# match: a whole-word rule misses `DefaultChainId`, and
# `ci/test/client-sdk-boundary-test.sh` has a case that goes red the moment
# this becomes `grep -w`. The LIST is identical in both halves — what is banned
# is one thing; how thoroughly it is found is not something the two can
# disagree about, because a stricter search cannot admit anything the looser
# one rejects.
token_hits() {
	local token="$1"
	shift
	grep -rniF "${token}" "$@" 2>/dev/null |
		awk -F: '{ rest = $0; sub(/^[^:]*:[0-9]+:/, "", rest); if (rest !~ /^[ \t]*#/) print }' |
		head -20
}

# ---------------------------------------------------------------------------
# File enumeration
#
# git when the tree is a repository (so vendored trees and build output stay
# out), a plain find otherwise — which is what the synthetic-tree tests need.
# ---------------------------------------------------------------------------

all_nim_files() {
	if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
		{
			git ls-files '*.nim' 2>/dev/null
			git ls-files --others --exclude-standard '*.nim' 2>/dev/null
		} | sort -u
	else
		find . -name '*.nim' -not -path './.git/*' 2>/dev/null | sed 's|^\./||' | sort -u
	fi
}

consumer_files() {
	local list header_hits marker d
	list="$(mktemp)"
	all_nim_files >"${list}"
	{
		if [ -s "${list}" ]; then
			header_hits="$(tr '\n' '\0' <"${list}" |
				xargs -0 grep -lE '^[[:space:]]*##[[:space:]]*SDK-CONSUMER:' 2>/dev/null)"
			while read -r f; do
				[ -n "${f}" ] || continue
				if head -n "${MARKER_SCAN_LINES}" "${f}" 2>/dev/null |
					grep -qE '^[[:space:]]*##[[:space:]]*SDK-CONSUMER:'; then
					printf '%s\n' "${f}"
				fi
			done <<<"${header_hits}"
		fi
		while read -r marker; do
			[ -n "${marker}" ] || continue
			d="$(dirname "${marker}")"
			if [ "${d}" = "." ]; then
				cat "${list}"
			else
				grep -E "^${d}/" "${list}" || true
			fi
		done < <(find . -name .sdk-consumer -not -path './.git/*' 2>/dev/null | sed 's|^\./||')
	} | sort -u
	rm -f "${list}"
}

# ---------------------------------------------------------------------------
# Check 1: the facade exists and knows its own name
# ---------------------------------------------------------------------------

if [ "${list_graph}" -eq 1 ]; then
	graph=()
	while IFS= read -r line; do graph+=("${line}"); done < <(closure_of "${FACADE_REL}" | sort -u)
	printf '%s\n' ${graph[@]+"${graph[@]}"}
	external_specs_of ${graph[@]+"${graph[@]}"} | sed 's/^/external: /'
	exit 0
fi

echo "=== Client SDK boundary (Client SDK specification §1.1, M12a) ==="

facade_ok=0
if [ ! -f "${FACADE_REL}" ]; then
	check_failed "facade-present"
	violation_detail "${FACADE_REL} does not exist — the package has no public surface"
elif ! grep -q "BlockTracerClientFacadeModule\* = \"${FACADE_MODULE}\"" "${FACADE_REL}"; then
	check_failed "facade-present"
	violation_detail "${FACADE_REL} does not declare BlockTracerClientFacadeModule* = \"${FACADE_MODULE}\";"
	violation_detail "the facade file and the name this guard enforces have drifted apart"
elif ! grep -q "BlockTracerClientEmbedModule\* = \"${EMBED_HANDOFF_MODULE}\"" "${FACADE_REL}"; then
	check_failed "facade-present"
	violation_detail "${FACADE_REL} does not declare BlockTracerClientEmbedModule* = \"${EMBED_HANDOFF_MODULE}\";"
	violation_detail "the handoff module's name and the name this guard enforces have drifted apart"
elif ! grep -q "BlockTracerClientDeepLinkModule\* = \"${DEEPLINK_ENTRY_MODULE}\"" "${FACADE_REL}"; then
	check_failed "facade-present"
	violation_detail "${FACADE_REL} does not declare BlockTracerClientDeepLinkModule* = \"${DEEPLINK_ENTRY_MODULE}\";"
	violation_detail "the browser entry point's name and the name this guard enforces have drifted apart"
elif ! grep -q "BlockTracerClientPathsModule\* = \"${PATHS_ENTRY_MODULE}\"" "${FACADE_REL}"; then
	check_failed "facade-present"
	violation_detail "${FACADE_REL} does not declare BlockTracerClientPathsModule* = \"${PATHS_ENTRY_MODULE}\";"
	violation_detail "the path entry point's name and the name this guard enforces have drifted apart"
else
	check_ok "facade-present"
	facade_ok=1
fi

# ---------------------------------------------------------------------------
# Checks 2 and 3: the Client SDK's own graph
# ---------------------------------------------------------------------------

if [ "${facade_ok}" -eq 1 ]; then
	sdk_closure=()
	while IFS= read -r line; do sdk_closure+=("${line}"); done < <(closure_of "${FACADE_REL}" | sort -u)
	sdk_externals=()
	while IFS= read -r line; do sdk_externals+=("${line}"); done < <(external_specs_of ${sdk_closure[@]+"${sdk_closure[@]}"})

	echo "  (SDK graph: ${#sdk_closure[@]} repo modules, ${#sdk_externals[@]} external specs)"

	# ── the graph is a POPULATION, and it is floored ─────────────────────────
	#
	# Checks 2 and 3 are universals over this closure: "no forbidden module is
	# reachable", "no identity token appears". Both are true of a closure holding
	# one file, and the number above was PRINTED and never asserted — so a facade
	# whose imports stopped resolving (a renamed module, a SEARCH_ROOTS that no
	# longer reaches `src/`, a `nim_imports` regex outgrown by a new import
	# syntax) would collapse the graph to the facade itself and both checks would
	# report OK having scanned one file. That is the same shape checks 4, 4b and
	# 4c are guarded against by `saw_embed_facade`, `saw_deeplink_internal` and
	# `saw_paths_internal`, and check 5 by its zero-consumer refusal; these two
	# were the ones with nothing.
	#
	# THE FLOOR IS 2, AND IT IS DELIBERATELY THE WEAKEST ONE THAT IS TREE-
	# INDEPENDENT. The real repository's closure is 14 modules, but this script is
	# also run by `client-sdk-boundary-test.sh` against synthetic trees of three or
	# four files, so a floor calibrated to this repository would reject every
	# synthetic case — and a floor the self-test has to be exempted from is a floor
	# with a hole in it. Two means "the entry resolved at least one import", which
	# is precisely the collapse condition: `closure_of` drops any spec
	# `resolve_module` cannot place, so an entry whose imports all stopped
	# resolving yields a closure of exactly itself and both checks below pass over
	# one file.
	#
	# A COUNT ALONE IS NOT ENOUGH, AND THE MEASUREMENT SAYS SO. Renaming seven of
	# the facade's nine imports takes the closure from 14 modules to 5: checks 2
	# and 3 then scan five files instead of fourteen, nine modules are examined for
	# neither a forbidden import nor an identity token, and — measured against the
	# script as it stood before this block — it exits 0 reporting `7 check(s), 0
	# failing, 1 skipped`. No count-based floor that tolerates ordinary growth
	# catches a 14-to-5 collapse, so the shape of the loss has to be named instead.
	#
	# THE MECHANISM IS THAT `resolve_module` RETURNING EMPTY MEANS TWO THINGS.
	# `closure_of` drops any spec it cannot place, and `external_specs_of` then
	# reports that spec as an EXTERNAL — so "this is `std/json`" and "this is ours
	# and the file moved" arrive at both checks as the same fact, and the second
	# one silently shrinks their population. The two are told apart here by the one
	# thing that distinguishes them: a spec in THIS PACKAGE'S OWN NAMESPACE must
	# resolve, because the package's modules are in the package. An external in our
	# namespace is a resolution failure wearing an external's clothes.
	#
	# AND A RELATIVE SPEC IS OURS BY CONSTRUCTION, which the absolute-prefix list
	# alone does not say — the first version of this check listed only the
	# `blocktracer*` prefixes and was MEASURED to be blind to the majority of the
	# graph's depth. Every module below the facade's own directory is reached
	# relatively: `blocktracer_client/paths.nim` imports `../blocktracer/contract/
	# shards` and `contract/ids.nim` imports `./shards`, so the four contract
	# modules in this closure are reachable by NO absolute spec at all. Renaming
	# all four took the closure from 14 modules to 10 while this arm printed
	# `none of them ours` with `../blocktracer/contract/ids` sitting in the
	# external list it had just counted. `./x` and `../x` cannot name another
	# package — you cannot reach out of a tree and into a dependency with a
	# relative path — so an unresolved one is always a file of ours that is not
	# where its importer says it is. Two rules, and together they cover every spec
	# a module of this package can be imported by.
	sdk_graph_floor=2
	unresolved_ours=()
	for spec in ${sdk_externals[@]+"${sdk_externals[@]}"}; do
		case "${spec}" in
		blocktracer_client | blocktracer_client/* | blocktracer/* | blocktracer_client_embed)
			unresolved_ours+=("${spec}") ;;
		./* | ../*)
			unresolved_ours+=("${spec}") ;;
		esac
	done
	if [ "${#unresolved_ours[@]}" -gt 0 ]; then
		check_failed "sdk-graph-population: ${#unresolved_ours[@]} import(s) in this package's own namespace did not resolve, so they left the graph checks 2 and 3 scan"
		for spec in "${unresolved_ours[@]}"; do
			violation_detail "'${spec}' was counted as an EXTERNAL spec"
			violation_detail "  A module of ours that does not resolve is reported the same way"
			violation_detail "  as std/json, and it takes everything it imports out of the"
			violation_detail "  population with it. Check whether the file moved or was renamed."
		done
	elif [ "${#sdk_closure[@]}" -lt "${sdk_graph_floor}" ]; then
		check_failed "sdk-graph-population: the facade's closure is ${#sdk_closure[@]} module(s), floor ${sdk_graph_floor} — checks 2 and 3 are universals over it and a universal over a collapsed graph is a pass that scanned nothing"
	else
		check_ok "sdk-graph-population (${#sdk_closure[@]} modules reachable from the facade, ${#sdk_externals[@]} external spec(s), none of them ours)"
	fi

	forbidden_violations=0
	for entry in "${FORBIDDEN_PATTERNS[@]}"; do
		pattern="${entry%%;*}"
		reason="${entry#*;}"
		for item in ${sdk_closure[@]+"${sdk_closure[@]}"} ${sdk_externals[@]+"${sdk_externals[@]}"}; do
			if printf '%s' "${item}" | grep -qE "${pattern}"; then
				forbidden_violations=$((forbidden_violations + 1))
				violation_detail "${item} — ${reason}"
			fi
		done
	done
	if [ "${forbidden_violations}" -eq 0 ]; then
		check_ok "sdk-graph-reads-only (no renderer, no producer, no socket, no debugger)"
	else
		check_failed "sdk-graph-reads-only: ${forbidden_violations} forbidden module(s) reachable from the facade"
	fi

	identity_violations=0
	for token in "${IDENTITY_TOKENS[@]}"; do
		while read -r hit; do
			[ -n "${hit}" ] || continue
			identity_violations=$((identity_violations + 1))
			violation_detail "${hit}"
			violation_detail "  '${token}' is an identity concept; the read path carries none"
			violation_detail "  (CodeTracer-Identity.md §4). Embedding this package must not make"
			violation_detail "  reading attributable."
		done < <(token_hits "${token}" ${sdk_closure[@]+"${sdk_closure[@]}"})
	done
	if [ "${identity_violations}" -eq 0 ]; then
		check_ok "sdk-graph-no-identity (CodeTracer-Identity.md §4)"
	else
		check_failed "sdk-graph-no-identity: ${identity_violations} identity reference(s) in the SDK graph"
	fi
fi

# ---------------------------------------------------------------------------
# Check 4: the handoff module reaches the Embed SDK only through its facade
# ---------------------------------------------------------------------------

if [ ! -f "${EMBED_HANDOFF_REL}" ]; then
	check_failed "embed-handoff-present"
	violation_detail "${EMBED_HANDOFF_REL} does not exist — nothing hands the Embed SDK a TraceSource,"
	violation_detail "which is M12a's central deliverable (Client-SDK.md §1)"
else
	handoff_violations=0
	saw_embed_facade=0
	while read -r spec; do
		[ -n "${spec}" ] || continue
		if [ "${spec}" = "${EMBED_FACADE_MODULE}" ]; then
			saw_embed_facade=1
			continue
		fi
		# Anything that looks like it comes from inside the Embed SDK's own
		# subtree is a reach past its facade. CodeTracer-Embed-SDK.md §7:
		# anything not exported from `codetracer_embed` is private.
		case "${spec}" in
		viewmodel/* | */viewmodel/* | sdk/trace_source | sdk/debugger_session | \
			store/types | store/replay_data_store | store/request_tracker | \
			backend/* | viewmodels/* | app/app_vm | session_vm | headless_session)
			handoff_violations=$((handoff_violations + 1))
			violation_detail "${EMBED_HANDOFF_REL} imports '${spec}'"
			violation_detail "  That is an Embed SDK internal. Import only '${EMBED_FACADE_MODULE}'."
			violation_detail "  (CodeTracer-Embed-SDK.md §7: anything not exported from the facade is private,"
			violation_detail "  and an internal refactor that does not change it is not a breaking change.)"
			;;
		esac
	done < <(nim_imports "${EMBED_HANDOFF_REL}")
	if [ "${saw_embed_facade}" -eq 0 ]; then
		handoff_violations=$((handoff_violations + 1))
		violation_detail "${EMBED_HANDOFF_REL} does not import '${EMBED_FACADE_MODULE}'"
		violation_detail "  This module exists to depend on the Embed SDK. If it stops doing so,"
		violation_detail "  the downward half of the boundary is being asserted about nobody."
	fi
	if [ "${handoff_violations}" -eq 0 ]; then
		check_ok "embed-handoff-facade-only: ${EMBED_HANDOFF_REL} imports '${EMBED_FACADE_MODULE}' and no internal"
	else
		check_failed "embed-handoff-facade-only: ${handoff_violations} violation(s)"
	fi
fi

# ---------------------------------------------------------------------------
# Check 4b: the browser entry point stays browser-compilable
#
# Not "it imports the right module" but "its whole closure is the two modules
# it is allowed to be". A reach into the reader, the contract or the facade
# would compile perfectly well on the C backend and break the ONE build this
# module exists for, in another directory, with an error naming `std/endians`.
# ---------------------------------------------------------------------------

if [ ! -f "${DEEPLINK_ENTRY_REL}" ]; then
	check_failed "deeplink-entry-present"
	violation_detail "${DEEPLINK_ENTRY_REL} does not exist — a browser build has no way to reach"
	violation_detail "§6.0a's link grammar, and the client would have to restate the precedence"
	violation_detail "that decides where a shared link lands (Debugger-Integration.md §6.0a)."
elif [ ! -f "${DEEPLINK_INTERNAL_REL}" ]; then
	check_failed "deeplink-entry-present"
	violation_detail "${DEEPLINK_INTERNAL_REL} does not exist — the entry point re-exports nothing"
else
	deeplink_violations=0
	saw_deeplink_internal=0
	deeplink_closure=()
	while IFS= read -r line; do deeplink_closure+=("${line}"); done < <(closure_of "${DEEPLINK_ENTRY_REL}" | sort -u)
	for m in ${deeplink_closure[@]+"${deeplink_closure[@]}"}; do
		case "${m}" in
		"${DEEPLINK_ENTRY_REL}") ;;
		"${DEEPLINK_INTERNAL_REL}") saw_deeplink_internal=1 ;;
		*)
			deeplink_violations=$((deeplink_violations + 1))
			violation_detail "${DEEPLINK_ENTRY_MODULE}'s graph reaches ${m}"
			violation_detail "  The browser entry point may carry ${DEEPLINK_INTERNAL_REL} and nothing"
			violation_detail "  else. Its value is that it compiles under \`nim js\`; the facade does not,"
			violation_detail "  because blocktracer/contract/ids hashes with std/sha1 and std/endians uses"
			violation_detail "  copyMem. Widening this is a deliberate edit here, not an import over there."
			;;
		esac
	done
	if [ "${saw_deeplink_internal}" -eq 0 ]; then
		deeplink_violations=$((deeplink_violations + 1))
		violation_detail "${DEEPLINK_ENTRY_REL} does not reach ${DEEPLINK_INTERNAL_REL}"
		violation_detail "  This module exists to re-export the deep-link grammar. If it stops doing so,"
		violation_detail "  the check above is being asserted about an empty graph."
	fi
	if [ "${deeplink_violations}" -eq 0 ]; then
		check_ok "deeplink-entry-browser-safe: ${DEEPLINK_ENTRY_REL} carries only ${DEEPLINK_INTERNAL_REL}"
	else
		check_failed "deeplink-entry-browser-safe: ${deeplink_violations} violation(s)"
	fi
fi

# ---------------------------------------------------------------------------
# Check 4c: the PATH entry point stays browser-compilable
#
# Same shape as 4b, and the same failure it prevents: a reach into the reader,
# the store or `blocktracer/contract/ids` compiles perfectly on the C backend
# and breaks the one build this module exists for, in another directory, with
# an error naming `std/endians`. The guard is the closure, not the import list.
# ---------------------------------------------------------------------------

if [ ! -f "${PATHS_ENTRY_REL}" ]; then
	check_failed "paths-entry-present"
	violation_detail "${PATHS_ENTRY_REL} does not exist — a browser build has no way to reach"
	violation_detail "object-path derivation, and client/searchboot/ would have to restate"
	violation_detail "d/{chain}/tx/{shard}/{hash}.json in JavaScript (Static-Site-Architecture.md §2.9)."
elif [ ! -f "${PATHS_INTERNAL_REL}" ]; then
	check_failed "paths-entry-present"
	violation_detail "${PATHS_INTERNAL_REL} does not exist — the entry point re-exports nothing"
else
	# THE ALLOWLIST'S OWN SIZE, ASSERTED — because the comment beside
	# `PATHS_ALLOWED_RELS` rests its whole case on "it is short enough that adding to
	# it is visible", and until this check existed nothing made an addition visible.
	# The list grew by one on 2026-09-14 (`identifier_encoding.nim`, for the reason
	# written up there) and that growth was caught by a reviewer reading a diff,
	# which is exactly the mechanism the two identifier-encoding boundary halves were
	# rewritten to stop relying on: both of them assert the SIZE of their expected set
	# for this reason. A list that may grow silently is a list nobody checks.
	if [ "${#PATHS_ALLOWED_RELS[@]}" -eq 3 ]; then
		check_ok "paths-allowlist-size — 3 contract modules, as named"
	else
		check_failed "paths-allowlist-size"
		violation_detail "PATHS_ALLOWED_RELS holds ${#PATHS_ALLOWED_RELS[@]} entries; this check expects 3."
		violation_detail "  Adding one is allowed and is meant to be deliberate: write the note the"
		violation_detail "  refusal above asks for, say why the module is JS-safe (build the search"
		violation_detail "  bundle before and after — that is how identifier_encoding.nim was cleared),"
		violation_detail "  and update this number in the same commit so the growth is in the diff."
	fi
	paths_violations=0
	saw_paths_internal=0
	paths_closure=()
	while IFS= read -r line; do paths_closure+=("${line}"); done < <(closure_of "${PATHS_ENTRY_REL}" | sort -u)
	for m in ${paths_closure[@]+"${paths_closure[@]}"}; do
		if [ "${m}" = "${PATHS_ENTRY_REL}" ]; then continue; fi
		if [ "${m}" = "${PATHS_INTERNAL_REL}" ]; then
			saw_paths_internal=1
			continue
		fi
		allowed=0
		for a in ${PATHS_ALLOWED_RELS[@]+"${PATHS_ALLOWED_RELS[@]}"}; do
			if [ "${m}" = "${a}" ]; then allowed=1; break; fi
		done
		if [ "${allowed}" -eq 1 ]; then continue; fi
		paths_violations=$((paths_violations + 1))
		violation_detail "${PATHS_ENTRY_MODULE}'s graph reaches ${m}"
		violation_detail "  The path entry point may carry ${PATHS_INTERNAL_REL} plus the pure"
		violation_detail "  contract modules named in PATHS_ALLOWED_RELS, and nothing else. Its value"
		violation_detail "  is that it compiles under \`nim js\`; the facade does not, because"
		violation_detail "  blocktracer/contract/ids hashes with std/sha1 and std/endians uses copyMem."
		violation_detail "  Widening this is a deliberate edit here, not an import over there."
	done
	if [ "${saw_paths_internal}" -eq 0 ]; then
		paths_violations=$((paths_violations + 1))
		violation_detail "${PATHS_ENTRY_REL} does not reach ${PATHS_INTERNAL_REL}"
		violation_detail "  This module exists to re-export the object layout. If it stops doing so,"
		violation_detail "  the check above is being asserted about an empty graph."
	fi
	if [ "${paths_violations}" -eq 0 ]; then
		check_ok "paths-entry-browser-safe: ${PATHS_ENTRY_REL} carries only ${PATHS_INTERNAL_REL} and the pure contract modules"
	else
		check_failed "paths-entry-browser-safe: ${paths_violations} violation(s)"
	fi
fi

# ---------------------------------------------------------------------------
# Check 5: declared consumers reach this package only through the facade
# ---------------------------------------------------------------------------

consumers=()
while IFS= read -r line; do consumers+=("${line}"); done < <(consumer_files)

consumer_violations=0
for c in ${consumers[@]+"${consumers[@]}"}; do
	while read -r spec; do
		[ -n "${spec}" ] || continue
		resolve_module "${spec}" "${c}"
		resolved="${RESOLVED_MODULE}"
		[ -n "${resolved}" ] || continue
		case "${resolved}" in
		"${SDK_SUBTREE}"/*) ;;
		*) continue ;;
		esac
		consumer_violations=$((consumer_violations + 1))
		violation_detail "${c} imports '${spec}' -> ${resolved}"
		violation_detail "  That is a Client SDK internal. A consumer may import only"
		violation_detail "  '${FACADE_MODULE}' (or '${EMBED_HANDOFF_MODULE}' to open a trace, or"
		violation_detail "  '${DEEPLINK_ENTRY_MODULE}' or '${PATHS_ENTRY_MODULE}' from a browser build that"
		violation_detail "  cannot compile the facade)."
	done < <(nim_imports "${c}")
done

if [ "${#consumers[@]}" -eq 0 ]; then
	check_failed "consumer-declared: no file declares itself an SDK consumer"
	violation_detail "This guard would pass vacuously. At least the explorer and the"
	violation_detail "consumer-side conformance suite must be declared consumers, or the"
	violation_detail "outward half of the boundary is being asserted about nobody."
elif [ "${consumer_violations}" -eq 0 ]; then
	check_ok "consumer-facade-only: ${#consumers[@]} declared consumer file(s), no reach past the facade"
else
	check_failed "consumer-facade-only: ${consumer_violations} import(s) past the facade"
fi

# ---------------------------------------------------------------------------
# Check 6: the Embed SDK contains no chain concept, and never names this package
#
# The upward half. Run against the real codetracer checkout when one is
# reachable; ci/test/client-sdk-boundary-test.sh runs the same code against
# synthetic Embed SDK trees — one clean, one carrying a deliberate violation —
# so the RULE is exercised on every CI run whether or not the sibling repo is.
# ---------------------------------------------------------------------------

if [ -z "${embed_root}" ]; then
	if [ -n "${CODETRACER_SRC:-}" ] && [ -d "${CODETRACER_SRC}/src/frontend/viewmodel" ]; then
		embed_root="${CODETRACER_SRC}/src/frontend/viewmodel"
	elif [ -d "${root}/../codetracer/src/frontend/viewmodel" ]; then
		embed_root="${root}/../codetracer/src/frontend/viewmodel"
	fi
fi

scan_embed_graph() {
	local dir="$1"
	local saved_pwd="${PWD}"
	local saved_roots=("${SEARCH_ROOTS[@]}")
	cd "${dir}" || return 2
	SEARCH_ROOTS=("." ".." "../..")

	if [ ! -f "${EMBED_FACADE_MODULE}.nim" ]; then
		cd "${saved_pwd}" || true
		SEARCH_ROOTS=("${saved_roots[@]}")
		return 3
	fi

	local graph=() externals=() line
	while IFS= read -r line; do graph+=("${line}"); done < <(closure_of "${EMBED_FACADE_MODULE}.nim" | sort -u)
	while IFS= read -r line; do externals+=("${line}"); done < <(external_specs_of ${graph[@]+"${graph[@]}"})
	echo "  (Embed SDK graph: ${#graph[@]} modules, ${#externals[@]} external specs, at ${dir})"

	# THE SAME FLOOR, for the same reason, over the other package's graph. This
	# one is a closure taken inside a PINNED CHECKOUT of somebody else's tree, so
	# it is the more likely of the two to collapse without anything in this
	# repository changing: a pin bump that renames the facade's neighbours leaves
	# `${EMBED_FACADE_MODULE}.nim` present — which is all the `return 3` above
	# asks — while the closure behind it goes to one file, and the chain-token
	# scan then reports OK over that one file. The `return 3` distinguishes "the
	# package is not here" from a verdict; this distinguishes "the package is here
	# but nothing was scanned" from one. 36 modules today; the floor is 2 for the
	# reason the one above states.
	#
	# AND THE RELATIVE-SPEC RULE, which is what actually bites on a pin bump. The
	# floor only catches a collapse to ONE file, and this graph does not collapse
	# that way: a rename inside the pinned tree drops a SUBTREE and leaves the rest
	# standing, so the count stays comfortably over 2 while the scan below stops
	# seeing whatever hung off the renamed module. There is no absolute-prefix list
	# to write here — this is somebody else's namespace and it is not this file's
	# business to enumerate it — but the relative half needs no namespace at all:
	# `sdk/debugger_session.nim` reaches `../session_vm` and `platform/platform.nim`
	# reaches `./outcome`, and a `./x` or `../x` that does not resolve is a file of
	# the PINNED TREE that moved. That is exactly the pin-bump failure this block
	# was written for, and it is the one the count cannot report.
	local graph_floor=2
	local unresolved_rel=() spec
	for spec in ${externals[@]+"${externals[@]}"}; do
		case "${spec}" in
		./* | ../*) unresolved_rel+=("${spec}") ;;
		esac
	done
	if [ "${#unresolved_rel[@]}" -gt 0 ]; then
		violation_detail "${#unresolved_rel[@]} relative import(s) in the Embed SDK tree did not resolve"
		for spec in "${unresolved_rel[@]}"; do
			violation_detail "  '${spec}' was counted as an EXTERNAL spec"
		done
		violation_detail "  A relative spec cannot name another package, so an unresolved one is"
		violation_detail "  a module of the PINNED TREE that moved — and it took everything it"
		violation_detail "  imports out of the population this scan covers. Check the pin."
		cd "${saved_pwd}" || true
		SEARCH_ROOTS=("${saved_roots[@]}")
		# 4 and not 1: the caller tells "nothing was scanned" apart from "a chain
		# concept was found", because they are different findings and a reader who
		# is handed the wrong headline looks at the wrong file.
		return 4
	fi
	if [ "${#graph[@]}" -lt "${graph_floor}" ]; then
		violation_detail "the Embed SDK closure is ${#graph[@]} module(s), floor ${graph_floor}"
		violation_detail "  The scans below are universals over it, and a universal over a"
		violation_detail "  collapsed graph is a pass that scanned nothing. Check whether the"
		violation_detail "  pin moved the modules this facade imports."
		cd "${saved_pwd}" || true
		SEARCH_ROOTS=("${saved_roots[@]}")
		return 4
	fi

	local violations=0 token hit spec
	for token in "${CHAIN_TOKENS[@]}"; do
		while read -r hit; do
			[ -n "${hit}" ] || continue
			violations=$((violations + 1))
			violation_detail "${hit}"
			violation_detail "  '${token}' is a chain concept; CodeTracer-Embed-SDK.md §3.2's last row"
			violation_detail "  bans it from that package. Resolving a chain's data to a trace"
			violation_detail "  belongs one layer up, in this one (Client-SDK.md §1.1)."
		done < <(token_hits "${token}" ${graph[@]+"${graph[@]}"})
	done
	# The reverse import direction, stated separately from the token scan so the
	# message names the actual failure rather than a word.
	for spec in ${externals[@]+"${externals[@]}"}; do
		case "${spec}" in
		blocktracer_client | blocktracer_client/* | blocktracer_client_embed | blocktracer/*)
			violations=$((violations + 1))
			violation_detail "the Embed SDK imports '${spec}'"
			violation_detail "  The dependency runs Client SDK -> Embed SDK and NEVER the reverse"
			violation_detail "  (Client-SDK.md §1.1)."
			;;
		esac
	done

	cd "${saved_pwd}" || true
	SEARCH_ROOTS=("${saved_roots[@]}")
	[ "${violations}" -eq 0 ]
}

if [ -n "${embed_root}" ] && [ -d "${embed_root}" ]; then
	if scan_embed_graph "${embed_root}"; then
		check_ok "embed-graph-no-chain-concept (CodeTracer-Embed-SDK.md §3.2, last row)"
	else
		rc=$?
		if [ "${rc}" -eq 3 ]; then
			# The directory exists but carries no facade — typically a sibling
			# codetracer checkout sitting on a branch that predates the Embed
			# SDK. That the facade EXISTS is codetracer's own guard to make;
			# this one has nothing to scan, and saying so is more honest than
			# failing a BlockTracer build for the state of another checkout.
			if [ "${require_embed}" -eq 1 ]; then
				check_failed "embed-graph-no-chain-concept: ${embed_root}/${EMBED_FACADE_MODULE}.nim not found"
				violation_detail "--require-embed was given and the directory carries no Embed SDK facade."
			else
				check_skipped "embed-graph-no-chain-concept — ${embed_root} carries no ${EMBED_FACADE_MODULE}.nim"
				echo "              The RULE is still exercised: ci/test/client-sdk-boundary-test.sh runs it"
				echo "              against synthetic Embed SDK trees, one of which violates it deliberately."
			fi
		elif [ "${rc}" -eq 4 ]; then
			check_failed "embed-graph-population: the Embed SDK graph is not scannable, so the chain-concept scan below it measured nothing"
		else
			check_failed "embed-graph-no-chain-concept: chain reference(s) in the Embed SDK graph"
		fi
	fi
elif [ "${require_embed}" -eq 1 ]; then
	check_failed "embed-graph-no-chain-concept: no Embed SDK source"
	violation_detail "--require-embed was given but neither --embed-root, \$CODETRACER_SRC nor"
	violation_detail "../codetracer/src/frontend/viewmodel is present."
else
	check_skipped "embed-graph-no-chain-concept — no Embed SDK source (set CODETRACER_SRC or pass --embed-root)"
	echo "              The RULE is still exercised: ci/test/client-sdk-boundary-test.sh runs it"
	echo "              against synthetic Embed SDK trees, one of which violates it deliberately."
fi

# ---------------------------------------------------------------------------
# Verdict
# ---------------------------------------------------------------------------

echo "--- ${checks_run} check(s), ${failures} failing, ${skipped} skipped"
if [ "${failures}" -gt 0 ]; then
	exit 1
fi
exit 0
