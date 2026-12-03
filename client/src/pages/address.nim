## Address / account (`/{chain}/address/{address}`) — Page-Descriptions §9.
##
## "This page exists in V1 to **get you to a transaction worth tracing**, and is
## scoped accordingly." So its centre of gravity is the shared transactions
## table with Debug on every row, and everything above the table is there to
## tell you what you are looking at before you pick one.
##
## ## What §9 says is deliberately absent, and what is merely not published yet
##
## Two different things, and collapsing them would misrepresent the product:
##
##   * **Deliberately absent in V1** (FR-D8): balances, token holdings,
##     portfolio value, price, profit/loss, holder analytics. §9 states the
##     reason — "V1 is a transaction-tracing product, and this page earns its
##     place by listing executions, not assets" — and this page therefore does
##     not carry a placeholder for them either. A greyed "Balance: —" would be
##     the feature announcing itself as missing rather than as out of scope.
##   * **Not published yet**: code size, proxy relationships, and the address's
##     own logs. `Static-Site-Architecture.md` §2 has no account object and no
##     log index; `viewmodel/address_vm.nim` records the same two gaps and, for
##     the same reason, carries no signal for them. The page says so where the
##     section would be, because §9 promises "complete log coverage" and
##     silence there would read as "this address emitted none".
##
## ## §9's one claim this page can already make in full
##
## "There is no 'Requires' column, and its absence is the point. The pipeline
## builds the address index, so **every listed chain has complete history and
## complete log coverage** — no capability to negotiate, no degraded variant of
## this page, and no record cap."
##
## THE COMPLETE-HISTORY HALF HOLDS ONLY WHERE THE TREE CARRIES IT. A tree with no
## chain history for an address (§5.2 `addressHistory` absent, "the window only")
## lists what the export recorded. The page then says so, and states the blocks
## covered, rather than calling the list complete (`AddressView.historyComplete`).
## This was first seen on Starknet, whose nodes answer no per-address query.
##
## The no-record-cap half is structural here and not a promise: history is paged
## by block-range segment (§2.2), the page reads ONE segment, and the pager
## walks the generation's own list. The cost of the thousandth page is the cost
## of the first.

import std/times
import isonim/ssr/escape
import isonim/dsl/ui
import ../reader
import ../viewutil
import ../components/tables
import ../components/pager
import ../components/degraded

proc identityBadges(label: LabelRow, code: seq[SourceBundleView]): string =
  ui:
    span(class = "badgerow"):
      # Contract or EOA is decided by whether the tree binds CODE to this
      # address (§2.3's `codeEdges`), never by the shape of the address —
      # which on several families is indistinguishable.
      if code.len > 0:
        span(class = "badge lg info"): text "Contract"
      else:
        span(class = "badge lg muted"): text "Account"
      if label.name.len > 0:
        span(class = "badge lg ok"): text label.name
        # Provenance travels with the name. A self-declared label and a curated
        # one are different claims, and a name shown without its provenance is
        # the stronger of the two by default (Search-And-Routing §6.2).
        span(class = "badge " & (if label.provenance == "curated": "ok"
                                 else: "muted")):
          text label.provenance

proc codeSummary(chain: string, address: string,
                 code: seq[SourceBundleView]): string =
  ui:
    tdiv(id = "code-summary"):
      h2(class = "sec-title next"): text "Code"
      if code.len == 0:
        tdiv(class = "stub"):
          tdiv(class = "measure"):
            text "No code is bound to this address in the published tree, so "
            text "it is an account rather than a contract. A code binding is "
            text "published as a code edge on the transactions that ran it."
      else:
        dl(class = "dl"):
          for b in code:
            dt: text "Code hash"
            dd:
              a(href = addressCodeUrl(chain, address), class = "identifier"):
                text b.codeHash
            dt: text "Verification"
            dd:
              if b.resolved:
                span(class = "badge ok"): text b.match & " match"
                span(class = "muted"): text " via " & b.provider
              else:
                span(class = "badge muted"): text "No verified source"
            if b.resolved:
              dt: text "Compiler"
              dd(class = "mono"):
                text b.compilerName & " " & b.compilerVersion
              dt: text "Language"
              dd(class = "mono"): text b.language
            else:
              dt: text "Why"
              dd(class = "measure"): text b.reason
        p(class = "muted stack"):
          a(href = addressCodeUrl(chain, address)):
            text "Browse the verified source →"

proc untracedTable(seg: AddressSegmentRow): string =
  ## The chain's own history below the window (§5.2 `addressHistory`). Nothing
  ## here has a container in this tree, so an identifier is TEXT, never a link:
  ## a link would open a page this tree does not hold.
  ui:
    tdiv(class = "tablewrap"):
      table(class = "tbl txtbl"):
        thead:
          tr:
            th: text "Tx hash"
            th(class = "num"): text "Block"
            th: text "Time (UTC)"
            th: text "Status"
        tbody:
          for e in seg.untraced:
            tr(class = (if e.failed: "reverted" else: "")):
              td(class = "hash identifier", `data-label` = "Tx hash"): text e.txHash
              td(class = "num", `data-label` = "Block"): text $e.blockNumber
              td(`data-label` = "Time (UTC)"):
                if e.timestamp > 0:
                  text fromUnix(e.timestamp).utc.format("yyyy-MM-dd HH:mm:ss")
                else:
                  span(class = "muted"): text "—"
              td(`data-label` = "Status"):
                text (if e.failed: "Failed" else: "Succeeded")

proc addressPage*(chain: string, info: ChainInfo, v: AddressView,
                  rows: seq[TxRow], label: LabelRow,
                  code: seq[SourceBundleView],
                  degradation: ChainDegradation,
                  note: DegradationNotice): string =
  let hasOlder = v.index >= 0 and v.index + 1 < v.segmentPaths.len
  ui:
    section(class = "sec"):
      tdiv(class = "inner"):
        tdiv(class = "crumbs"):
          a(href = "/"): text "Home"
          span(class = "sep"): text "/"
          a(href = chainUrl(chain)): text chain
          span(class = "sep"): text "/"
          span: text "address"
          span(class = "sep"): text "/"
          span: text truncHash(v.address)

        tdiv(class = "eyebrow"): text "Address"
        # The heading and its badges sit in a `titlerow`, as on the transaction
        # page, and the full value is the BLOCK beneath it. `.identifier` is
        # `display:inline-block`, so a bare `<h1 class="identifier">` followed
        # by a `<p class="identifier">` puts the truncation and the full value
        # on one line, reading as one 54-character string.
        tdiv(class = "titlerow"):
          h1(class = "h1 identifier"): text truncHash(v.address)
          raw identityBadges(label, code)
        # Rendered IN FULL, so §13's pre-hydration affordance holds: one click
        # selects the whole value, and what a selection yields is the value.
        # The truncated heading above is deliberately not offered as copyable.
        p(class = "identifier lead tight"): text v.address

        raw degraded.notice(degradation, note)

        if v.indexed and v.segment.untraced.len > 0:
          # THE OLDEST SEGMENT OF A CHAIN WHOSE PRODUCER CARRIED ITS HISTORY.
          # "Complete history" below would be false here twice over: these
          # transactions were not replayed, and unless the chain was asked for
          # more than it holds, older ones exist that were not fetched.
          h2(class = "sec-title next"): text "Earlier transactions"
          p(class = "lead"):
            text "Recorded by the chain before this capture began. They were "
            text "not replayed here, so none of them opens a trace."
          raw untracedTable(v.segment)
          if not v.segment.complete:
            p(class = "muted"):
              text "Older history was not fetched: the chain was asked for the " &
                $v.segment.limit & " transactions before this capture began, " &
                "and it holds more."
          raw pager(Pager(
            summary: "Blocks " & $v.segment.toBlock & " to " &
                     $v.segment.fromBlock & " · segment " &
                     $(v.index + 1) & " of " & $v.segmentPaths.len,
            newestHref: (if v.index > 0: addressUrl(chain, v.address) else: ""),
            olderHref: (if hasOlder:
                          addressSegmentUrl(chain, v.address,
                            segmentIdOf(v.segmentPaths[v.index + 1]))
                        else: "")))
        elif v.indexed:
          h2(class = "sec-title next"): text "Transactions"
          p(class = "lead"):
            # "no capability to negotiate" and "the pipeline builds this index"
            # are both this system describing itself. The reader's version is
            # the promise underneath them: the list is complete and nothing is
            # cut off at a row count.
            #
            # BUT ONLY WHERE THE TREE SAYS THE LIST IS COMPLETE (`historyComplete`).
            # A tree that carries no chain history for the address publishes the
            # transactions IT recorded, and calling that "complete history" told
            # a visitor that the address did nothing outside those blocks.
            # Starknet's nodes have no per-address query, so its pages are this
            # case on every address. The operator's ruling (2026-11-25) is to say
            # plainly that the list is not the full history, and which blocks it
            # covers.
            if v.historyComplete:
              text "Complete history, one block-range segment at a time. "
              text "Nothing is cut off at a row limit."
            else:
              text "Recorded transactions only — this is not the address's full "
              text "history. "
              if v.coveredBlocks > 0:
                # FROM, NOT FROM-TO: the upper end is the chain head, and an
                # address page that named it would change on every publish for
                # an address nothing touched (Rendering-And-Delivery §4.4).
                text "BlockTracer records this chain from block " & $v.coveredFrom &
                  " (the chain overview says which blocks it holds), and this "
                text "lists the address's transactions in the blocks it recorded. "
                text "Its transactions in other blocks are not listed."
              else:
                text "Its transactions in blocks this export did not record are "
                text "not listed."
          raw txTable(chain, rows,
            "This segment of the address's history resolved but listed no " &
            "transactions this generation still holds. The segment list " &
            "below continues backwards.")
          raw pager(Pager(
            # No "segment k of N": a new segment is PREPENDED, so k and N of
            # every older segment would move with each one, and a sealed
            # segment page must not change (Rendering-And-Delivery §4.4).
            summary: (if v.index >= 0 and v.segment.loaded:
                        "Blocks " & $v.segment.toBlock & " to " &
                        $v.segment.fromBlock
                      else: ""),
            newestHref: (if v.index > 0: addressUrl(chain, v.address) else: ""),
            olderHref: (if hasOlder:
                          addressSegmentUrl(chain, v.address,
                            segmentIdOf(v.segmentPaths[v.index + 1]))
                        else: "")))

        raw codeSummary(chain, v.address, code)

        tdiv(id = "events"):
          h2(class = "sec-title next"): text "Events"
          tdiv(class = "stub"):
            tdiv(class = "measure"):
              # THE DISAMBIGUATION STAYS, because this one is a gap the reader
              # can SEE: an "Events" heading over nothing reads as "this address
              # emitted no logs", which would be false. What went is the account
              # of which pipeline stage owes the index and when it fills in —
              # "the published tree does not carry yet", "this section fills in
              # when the pipeline publishes the per-address index". The reader
              # keeps the two facts they can act on: the list is empty for a
              # reason that is not silence, and the logs are on the
              # transactions above.
              text "This list is empty because BlockTracer does not index logs "
              text "per address — not because this address emitted none. Each "
              text "transaction above shows the logs it emitted."

        tdiv(class = "stub"):
          tdiv(class = "measure"):
            # "Balances and token holdings are out of scope in V1, not missing.
            # They are the account-explorer data model, with their own
            # aggregates, their own reorg-recomputation surface and their own
            # correctness problem. This page earns its place by listing
            # executions."
            #
            # "V1" is this repository's word, "out of scope … not missing" is a
            # distinction that matters to a planner and not to a reader, and the
            # last sentence is the page defending its own right to exist. A
            # visitor wondering where the balance is needs one thing: to know it
            # is not here and to stop looking.
            text "BlockTracer does not show balances or token holdings. This "
            text "page lists what this address has executed."
