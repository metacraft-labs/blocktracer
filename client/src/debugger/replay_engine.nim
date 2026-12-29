## Where the browser replay engine is fetched from.
##
## The engine — `worker.js`, `gateway-client.js` and `pkg/db_backend_bg.wasm` —
## is **already built and published** by CodeTracer's own
## `deploy-web-codetracer.yml`, and BlockTracer is its intended cross-origin
## consumer. Nothing here builds a worker or packages wasm; this module decides
## one thing, which is the URL prefix the future hydration entry point loads
## them from.
##
## ## Why it is a build-time value and not a constant in a page
##
## CodeTracer-Embed-SDK.md §5.1 calls this `assetBase` and warns that it **must
## not default to a cross-origin URL**. That warning is the whole design here:
##
##   * The **default is same-origin** (`/replay-engine/`). A build that says
##     nothing loads nothing from anybody else, hydration does not happen, and
##     §7.0's guarantee holds unchanged — "no state renders less than the
##     pre-hydration page". A default that silently reached a third-party
##     origin would make every deployment of this repository a client of a host
##     its operator never named.
##
##   * The cross-origin case is **explicit**, one `-d:` away, and recorded in
##     the built page so a reader can see which origin a given build trusts.
##
## ## Which origin a cross-origin build should name
##
## `https://ide.codetracer.com` is the stable product domain for the in-browser
## Cloud IDE. It is a custom domain on the **same** `web-codetracer` Cloudflare
## Pages project as `https://web-codetracer.pages.dev`, so it serves the
## identical bundle with the right CORS headers (`access-control-allow-origin:
## *`, `Accept-Ranges` and `Content-Range` exposed, so range requests work) —
## it is the origin a cross-origin build should name.
##
## An earlier version of this comment named `https://web.codetracer.com` as a
## separate authenticated application that the IDE was given its own `ide.` name
## to avoid disturbing. That is superseded: as of 2026-08-29 `ide.` is simply the
## hosted product's domain, and `web.codetracer.com` is not a host this
## repository targets. Note the distinction the rename did **not** touch —
## `web-codetracer` above is the Cloudflare Pages *project*, and
## `web-codetracer.pages.dev` its preview host; both keep those names.
##
## Even so, no domain is baked into the source: a compile-time default that
## reached any third-party origin would make every deployment of this repository
## a client of a host its operator never named. The deploy decides
## (`-d:replayEngineBase=https://ide.codetracer.com/`); this module only makes
## the decision expressible.

const ReplayEngineBase* {.strdefine: "replayEngineBase".} = "/replay-engine/"
  ## The URL prefix the engine's assets live under, with a trailing slash.
  ##
  ## Override at build time (the production IDE origin):
  ##   nim c -d:replayEngineBase=https://ide.codetracer.com/ …

var engineHref = ReplayEngineBase

proc useReplayEngine*(href: string) =
  ## The directory the pages rendered from here on start the engine from: the
  ## one the exporter has just written into the same output, under its own hash.
  ## A page keeps the engine it was rendered with, as it keeps its script.
  engineHref = href

proc replayEngineHref*(): string = engineHref

func isCrossOrigin*(base: string): bool =
  ## Whether `base` names another origin.
  ##
  ## Derived from the value rather than carried as a second flag, because two
  ## fields that must agree are one field and a bug: a build could otherwise
  ## declare a cross-origin base and a `false`, and the page would report the
  ## opposite of what it loads.
  ##
  ## Protocol-relative (`//host/…`) counts: it is a different origin whenever
  ## the host differs, and a page cannot tell that it does not at build time.
  base.len > 0 and (base.len >= 2 and base[0 .. 1] == "//" or
                    base.len >= 7 and base[0 .. 6] == "http://" or
                    base.len >= 8 and base[0 .. 7] == "https://")

proc replayEngineIsCrossOrigin*(): bool = isCrossOrigin(engineHref)

const HydrationBundle* {.strdefine: "hydrationBundle".} = ""
  ## Non-empty for a build that hydrates, `""` for a build that ships no bundle.
  ##
  ## ## Why the DEFAULT is "no script"
  ##
  ## Same shape as `ReplayEngineBase` above and for a stronger reason.
  ## `Page-Descriptions.md` §7.0: "If wasm, workers or range requests fail,
  ## hydration does not happen and the visitor is already looking at the page
  ## that fallback would have produced. **No state renders less than the
  ## pre-hydration page.**"
  ##
  ## That guarantee has a build-time half and a run-time half, and this is the
  ## build-time one. The bundle is a SEPARATE compilation — `nim js` over
  ## `client/hydrate/hydrate.nim`, which needs the CodeTracer Embed SDK on the
  ## Nim path, while `static_export.nim` deliberately compiles with isonim and
  ## nim-everywhere and nothing else. A build that cannot produce the bundle
  ## must therefore still produce the site, and the site it produces is exactly
  ## today's: an empty value emits no `<script>` at all.
  ##
  ## ## It is a switch, and NOT the URL a page names
  ##
  ## The URL is `/_a/<hash>.js`, where the hash is of the bytes that are served, so
  ## it cannot be known when the exporter is compiled. `static_export.nim` writes
  ## the bundle before it renders the first page and hands the URL to
  ## `components/layout.useHydrationBundle`; a hydrating build with no bundle file
  ## refuses. So "hydration was requested" and "hydration was built" cannot drift
  ## apart, and a page cannot name a script this build did not write. The value is
  ## never read as a path; `/assets/hydrate.js` is what the recipes pass.
  ##
  ## Set by `client/Justfile`'s `hydrate` target and by `flake.nix`, both of
  ## which build the bundle first:
  ##   nim c -d:hydrationBundle=/assets/hydrate.js … src/static_export.nim

const ReplayEngineWasmBytes* = 18_445_028
  ## The size of `pkg/db_backend_bg.wasm`, **as pinned**.
  ##
  ## ## It is no longer a measurement, and that is the fix
  ##
  ## This constant was a number somebody re-measured by hand, and on 2026-09-05
  ## it was the THIRD disagreeing description of one artefact. It read
  ## 18_281_361 ("re-measured 2026-08-30 against `codetracer` `cloud`@82f8f5e7").
  ## Meanwhile `client/hydrate/fetch-engine.sh` was fetching whatever the
  ## publisher's Pages root happened to serve — 18_117_700 bytes to one agent
  ## and 18_117_658 to another an hour later — and RECORDING the hashes rather
  ## than checking them. Three places, three numbers, no comparison anywhere.
  ##
  ## The engine is now pinned by content in `client/hydrate/engine-pin.txt`,
  ## and this constant is **the pinned wasm's byte count**, not an independent
  ## observation of it. `tools/deploy/engine-pin-selftest.mjs`'s R3 asserts the
  ## two are equal and fails naming both numbers — it is what caught the
  ## divergence above. Re-pinning (`just engine-pin-update`) therefore changes
  ## this line too, and the gate is what makes forgetting it a red build rather
  ## than a page quoting a size for an engine it does not ship.
  ##
  ## The old comment's reasoning for leaving it unasserted — that a byte-exact
  ## check would make an unrelated engine bump fail this repository's CI — was
  ## answered by pinning rather than by loosening: an unrelated bump does not
  ## reach a pinned fetch at all. What still holds is the granularity argument:
  ## `approxMegabytes` renders "18 MB" across the whole range these numbers have
  ## ever taken, so `check-freshness.mjs`'s F5 goes on asserting the claim the
  ## PAGE makes, and R3 asserts the claim this FILE makes. Different claims.
  ##
  ## Recorded because it is a **design constraint, not a statistic**: 18 MB on
  ## the critical path is why Page-Descriptions §7.0 makes the transaction page
  ## the debugger's loading state rather than a waiting room, and why the debug
  ## route renders a complete, positioned first frame from published data
  ## before any of it is fetched. A page that blocked on this would be blank
  ## for seconds on a good connection.
  ##
  ## It is shown to the visitor, in the honest phase line, for the same reason:
  ## "loading" with no quantity is the indeterminate spinner §8 rules out,
  ## wearing words.

func approxMegabytes*(bytes: int): string =
  ## `18094114` → `"18 MB"`.
  ##
  ## Decimal megabytes, not mebibytes: the figure exists to set a visitor's
  ## expectation, and the number a browser's own download UI shows them is the
  ## decimal one. Reporting 17 for a file every other tool calls 18 would be
  ## technically defensible and read as an error.
  ##
  ## Whole units, because a decimal place would imply a precision the figure
  ## does not have between one deploy of the engine and the next.
  $((bytes + 500_000) div 1_000_000) & " MB"
