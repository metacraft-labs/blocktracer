## Small presentation helpers shared by the explorer components and pages:
## hash truncation, clean-URL builders, and the label/CSS-class mapping for the
## two status vocabularies the views surface (transaction outcome and trace
## availability). These map the contract enums to human labels + a class the
## design-system-token CSS colours; they hold no data of their own.

import std/[json, strutils]
import blocktracer_client
import blocktracer/chain/refusal_reasons
import blocktracer/chain/retired_networks
export retired_networks  ## `networkRetired` is part of this module's wording contract, so every
                         ## surface the compiler forces to decide can reach the answer
                         ## without importing the registry itself.
import ./reader
import ./debugger/session_view
import ./components/provenance

# `truncHash` moved DOWN into `session_view`, and is re-exported here so no
# call site moved. See the proc's own comment for why: `components/debugger`
# needed this one symbol and nothing else from this module, and that edge put a
# filesystem reader on the pane renderers' import graph — which the `nim js`
# hydration build cannot follow.
export session_view.truncHash

# The copy affordance's class, re-exported for the same reason and by the same
# route. §7.1 binds the explorer's transaction page and the metadata pane to one
# source for the FACTS; the affordance those facts are presented with has to
# come from one place too, or one surface acquires it and the other does not —
# which is exactly what had happened. See `session_view.Copyable`.
export session_view.Copyable

# ── clean-URL route builders (mirror the exporter) ─────────────────────────

proc chainsUrl*(): string = "/chains"
proc chainUrl*(chain: string): string = "/" & chain
proc blocksUrl*(chain: string): string = "/" & chain & "/blocks"
proc blocksFromUrl*(chain: string, height: int): string =
  ## §5.1's backwards-walking cursor, in the URL. The cursor is a block NUMBER,
  ## so the page is addressable and needs no server — and, unlike `?page=2`, it
  ## does not shift when the chain grows.
  "/" & chain & "/blocks/from/" & $height
proc blockUrl*(chain, hash: string): string = "/" & chain & "/block/" & hash

proc orderRowLabel*(kind: TxOrderKind): string =
  ## The name of a transaction's ordering coordinate on its page, per
  ## Static-Site-Architecture.md §2.3's ordering union.
  case kind
  of tokBlockIndex: "Block"
  of tokCheckpoint: "Checkpoint"
  of tokConsensusTime: "Consensus time"
  of tokGlobalVersion: "Version"
  of tokLogicalTime: "Logical time"

proc txsUrl*(chain: string): string = "/" & chain & "/txs"
proc txsFromUrl*(chain: string, height: int): string =
  "/" & chain & "/txs/from/" & $height
proc txUrl*(chain, hash: string): string = "/" & chain & "/tx/" & hash
proc debugUrl*(chain, hash: string): string =
  "/" & chain & "/tx/" & hash & "/debug"
proc addressUrl*(chain, address: string): string =
  "/" & chain & "/address/" & address
proc addressSegmentUrl*(chain, address, segment: string): string =
  ## One block-range page of an address's history (§2.2). The segment id IS the
  ## range, for the reason `reader.segmentId` states.
  "/" & chain & "/address/" & address & "/seg/" & segment
proc addressCodeUrl*(chain, address: string): string =
  "/" & chain & "/address/" & address & "/code"
proc searchUrl*(): string = "/search"
proc aboutUrl*(): string = "/about"
proc settingsUrl*(): string = "/settings"
  ## The keyboard-shortcut preset and the full list of bindings.
  ##
  ## The address is `/settings` and the page is titled `Keyboard shortcuts`,
  ## and the two differing is deliberate rather than an oversight. The ROUTE is
  ## the product's settings route and keeps its conventional name; the PAGE
  ## names what is actually on it, which today is one setting. A link to it
  ## should carry the page's name and not the route's — the label the deleted
  ## page's footer link used, `Privacy & settings`, promised two destinations
  ## and delivered neither.

# ── outcome ────────────────────────────────────────────────────────────────

proc outcomeLabel*(o: OutcomeOverall): string =
  case o
  of ooSucceeded: "Succeeded"
  of ooReverted: "Reverted"
  of ooPartial: "Partial"
  of ooFailedWithEffects: "Failed (with effects)"

proc outcomeClass*(o: OutcomeOverall): string =
  ## CSS modifier → a semantic design-system status colour.
  case o
  of ooSucceeded: "ok"
  of ooReverted, ooFailedWithEffects: "bad"
  of ooPartial: "warn"

# ── trace availability ─────────────────────────────────────────────────────

type
  AbsenceKind* = enum
    ## WHY an `absent` execution has no trace, to the one level of detail every
    ## surface that words the absence needs.
    ##
    ## ## The claim `absent` alone cannot support
    ##
    ## `TraceAvailability` has one member for "no trace can be had" and the
    ## product has always worded it `Not observable`, with a note asserting "a
    ## permanent answer rather than a failed fetch". Both are claims about
    ## DURABILITY, and the enum cannot tell durability apart — `availabilityNote`'s
    ## own docstring says so about the CAUSE and then asserts permanence anyway.
    ##
    ## `reviews/QUEUED-DECISIONS.md` Q10 holds the decision and recorded the page
    ## defect as open and graded: "The page is currently presenting 'not now' as
    ## 'not ever'. A reader told the answer is permanent may never return to a
    ## page that will have a trace on it." `tools/capture/expectations.mjs`'s
    ## `tx-detail--mainnet-zero-trace` item grades it and says it "must keep
    ## failing until the page is fixed", over "a repairable member on 918 of the
    ## 922 committed rows that carry one".
    ##
    ## ## Why (b) and not Q10's recommended (a)
    ##
    ## Q10 offered (a) stop asserting durability at all, (b) thread the
    ## distinction through so the sentence is correct in both cases, (c) leave
    ## it. It recommended (a) as the smallest change. This is (b), because (a)
    ## removes the false sentence and leaves the BADGE — and the badge is the
    ## part a visitor reads. Measured on the exported Ethereum block: 207 of 208
    ## rows carried `Not observable`, every one of them a settled public
    ## transaction whose body is sitting in the committed input set and which
    ## this run simply did not attempt. `observable` asserts exactly what the
    ## note was told to stop asserting, in one word, 207 times. Deleting the
    ## sentence would have left the page saying the same untrue thing more
    ## quietly.
    ##
    ## ## The axis is published, not invented here
    ##
    ## `tools/chain/refusal-reasons.json` classifies every member `permanent` or
    ## `repairable` and `refusalReasonDurability` reads it. Nothing in this
    ## module decides which cause is which; a member added there is classified
    ## here with nobody copying anything.
    akUnobservable  ## the chain never published it, or the obstacle is permanent
    akNotAttempted  ## it could have been had; this run did not get it
    akStranded      ## it could have been had, and the network that would serve
                    ## the repair has since been retired
    akOnItsWay      ## replayed and recorded; the trace file has not arrived yet
    akReplaced      ## its trace was on its way, and its block is no longer on the chain
    akUnstated      ## a member this build does not recognise — claim nothing

func absenceKind*(refusalReason: string; networkRetired: bool): AbsenceKind =
  ## Which of these an `absent` execution is, from its published member AND
  ## whether the chain's upstream still exists.
  ##
  ## ## `networkRetired` IS REQUIRED AND HAS NO DEFAULT
  ##
  ## For the reason `availabilityLabel`'s docstring gives about `refusalReason`,
  ## one layer out: a defaulted parameter would let a call site keep the old
  ## answer by saying nothing, and "nothing had to mention durability in order
  ## to assert it" is exactly how the previous wrong claim survived on 918 of
  ## 922 rows. With no default the compiler names every surface that words an
  ## absence, and a new one cannot be added without deciding.
  ##
  ## ## Durability is a property of the PAIR, not of the member
  ##
  ## `refusal-reasons.json` is unchanged and must stay so. `not-attempted` and
  ## `runtime-refused` really are repairable AS MEMBERS — on a chain whose
  ## network is up, re-running the range produces the trace, which is what Sui's
  ## refused rows are waiting on. What a member cannot know is whether the
  ## network that would serve the repair still exists.
  ##
  ## Measured 2026-10-28: both Aztec rollups were restarted, and the endpoints
  ## ANSWER — at their own low block numbers — while `node_getBlock` at any
  ## height inside the captured range returns `Unknown block`. 24,609 rows on
  ## `aztec` and 1,565 on `aztec-testnet` were published `repairable`, truthfully
  ## at the time, and the page read that as "not a permanent answer". It no
  ## longer is. `chain/retired_networks.nim` holds the list and the measurement.
  ##
  ## NO REASON AT ALL IS `akUnobservable`, and that is the case the old wording
  ## was right about: `S5-REFUSALREASON-FORBIDDEN` forbids the member on a
  ## chain-absent row, so an execution the chain never published — the Aztec
  ## private half — arrives here with `""`, and for it "not observable" is
  ## exactly true.
  ##
  ## AN UNRECOGNISED MEMBER CLAIMS NOTHING rather than defaulting to either
  ## side. The SDK decodes this member as a plain string on purpose ("a client
  ## that hard-failed on an id it did not recognise would make adding a member
  ## to the registry a coordinated release"), so a tree written by a newer
  ## producer can reach this function with an id the registry in this build does
  ## not hold. Guessing `permanent` there would be the confident wrong answer;
  ## guessing `repairable` would promise a trace nobody has evidence for.
  if refusalReason.len == 0: return akUnobservable
  # BEFORE THE RETIRED NETWORK IS ASKED ABOUT: the replay is finished, so nothing is
  # needed from the network any more (Static-Site-Architecture §2.3a).
  if refusalReason == "trace-pending": return akOnItsWay
  if refusalReason == "block-replaced": return akReplaced     # `entities.withdrawPromise`
  case refusalReasonDurability(refusalReason)
  of "permanent": akUnobservable
  of "repairable":
    # A RETIRED NETWORK DOES NOT MAKE THIS `akUnobservable`, and the distinction
    # is the whole point of the fourth member. `akUnobservable` says the
    # obstacle was always permanent — the chain never published it, or no
    # mechanism could ever have reached it. That is a different thing from an
    # execution that WAS reachable, that this run simply did not reach, and
    # whose window then closed. Collapsing the two would make the page's reason
    # and its durability contradict each other: the row says "this run did not
    # try", and a sentence claiming the obstacle was always permanent reads as
    # the producer having lied about it.
    if networkRetired: akStranded else: akNotAttempted
  else:
    # AN UNRECOGNISED MEMBER STILL CLAIMS NOTHING, retired network or not. The
    # retirement overrules a durability this build READ; it cannot supply one
    # this build never had.
    akUnstated

proc availabilityLabel*(a: TraceAvailability; refusalReason: string;
                        networkRetired: bool): string =
  ## `refusalReason` IS REQUIRED AND HAS NO DEFAULT, deliberately. A defaulted
  ## parameter would let a call site keep the old answer by saying nothing,
  ## which is how this claim survived being wrong on 918 of 922 rows: nothing
  ## anywhere had to mention durability in order to assert it. With no default
  ## the compiler names every surface that words an absence, and a new one
  ## cannot be added without deciding.
  case a
  of taReady: "Debug"
  of taOnDemand: "Generate trace"
  of taUnsupported: "No recorder"
  of taAbsent:
    case absenceKind(refusalReason, networkRetired)
    of akUnobservable: "Not observable"
    of akNotAttempted: "Not traced yet"
    # `Not traced yet` IS THE WORD THAT GOES WRONG, and the badge is the half a
    # visitor actually reads — which is why Q10's recommended "delete the
    # sentence" was rejected. `yet` promises a later; there is no later once the
    # network is gone. So this falls back to the vocabulary that stays true, and
    # the NOTE carries the why, which is a DIFFERENT why from akUnobservable's.
    of akStranded: "Not observable"
    of akOnItsWay: "Trace on its way"
    of akReplaced: "No trace shown"
    of akUnstated: "No trace published"
  of taDivergent: "Debug (divergent)"

proc availabilityClass*(a: TraceAvailability): string =
  case a
  of taReady: "ok"
  of taDivergent: "bad"
  of taOnDemand: "info"
  of taAbsent, taUnsupported: "muted"

func offersDebugAction*(a: TraceAvailability): bool =
  ## Whether the shared transactions table's first column carries an ACTION for
  ## this row, or a stated reason instead.
  ##
  ## §6 column 1: "Instant when the overlay's `trace.availability` is `ready`;
  ## on an on-demand chain the pipeline generates it first; **absent with a
  ## stated reason** when `unsupported`." So the last two rows get no control at
  ## all — not even a disabled one. `pages/tx.nim` makes the same decision for
  ## the same reason and says why: a greyed control still occupies the position
  ## of the primary action and still invites the click it will refuse.
  case a
  of taReady, taDivergent, taOnDemand: true
  of taAbsent, taUnsupported: false

func debugActionClass*(a: TraceAvailability): string =
  ## Weight of the row's Debug affordance. `ready` and `divergent` land IN the
  ## session (§7.0), so they carry the primary weight; `onDemand` asks the
  ## pipeline for one, which is a different and lesser promise.
  case a
  of taReady, taDivergent: "btn sm primary"
  of taOnDemand: "btn sm ghost"
  of taAbsent, taUnsupported: ""

func decimalFromHexQuantity(s: string): string =
  ## `0x…` → the same integer written in base ten. `""` when `s` is not a
  ## hex quantity, so every caller falls back to the published string verbatim.
  ##
  ## Schoolbook, over a digit vector, because the values are 256-bit and Nim's
  ## stdlib integer is 64. `0x…0185cfcc84d2f103f` happens to fit in an int64 and
  ## the next transaction's fee may not, and a conversion that silently wrapped
  ## would be far worse than the hex it replaced: wrong and confident, rather
  ## than right and unreadable.
  if s.len < 3: return ""
  if s[0] != '0' or (s[1] != 'x' and s[1] != 'X'): return ""
  var digits = @[0]          # base-10 digits, least significant first
  for i in 2 ..< s.len:
    let v = case s[i]
      of '0' .. '9': ord(s[i]) - ord('0')
      of 'a' .. 'f': ord(s[i]) - ord('a') + 10
      of 'A' .. 'F': ord(s[i]) - ord('A') + 10
      else: return ""        # not a pure hex quantity — leave it alone
    var carry = v
    for j in 0 ..< digits.len:
      let t = digits[j] * 16 + carry
      digits[j] = t mod 10
      carry = t div 10
    while carry > 0:
      digits.add carry mod 10
      carry = carry div 10
  result = newStringOfCap(digits.len)
  for j in countdown(digits.high, 0):
    result.add chr(ord('0') + digits[j])

func quantity*(s: string): string =
  ## One published cost quantity, in the base a reader can compare.
  ##
  ## ## What was wrong
  ##
  ## The adapters do not agree on an encoding. The synthetic fixture publishes
  ## `"42000"`; the real Aztec chains publish a zero-padded 256-bit hex word —
  ## `0x0000000000000000000000000000000000000000000000000185cfcc84d2f103f` —
  ## and the view rendered whichever it was given, verbatim.
  ##
  ## In the metadata pane, at ~380px, that is three wrapped lines of mostly
  ## zeros under the `COST · TRANSACTIONFEE` label, and it is the single most
  ## reported element in the campaign: reviewers filed it on
  ## `tx-detail--mainnet-zero-trace/wide/light` (L1, L4) and on
  ## `debugger--testnet/wide/light` (L1, L3, L4, L5) in round vd8-r3 alone,
  ## six findings from six independent lenses on two different triples. A
  ## finding filed by several reviewers on several views is a defect rather
  ## than a preference.
  ##
  ## ## Why converting is a rendering and not a computation
  ##
  ## §7.2 ends with "it does not compute anything itself", and that rule is
  ## about DERIVING facts — running a trace, calling an endpoint, inferring an
  ## age from a height. A base conversion derives nothing: the digits are the
  ## same number, exactly, and the conversion is total and lossless. The page
  ## still says only what the tree published.
  ##
  ## What it deliberately does NOT do is scale by a token's decimals. That WOULD
  ## be a computation, it would need a fact the tree does not publish, and it
  ## would turn a fee into a different number under the same label. The unit and
  ## token stay in the suffix exactly as the adapter gave them.
  ##
  ## A non-hex string, an empty one, or anything with a non-hex character in it
  ## comes back untouched, so a family that publishes decimals already is
  ## unaffected and one that publishes something else entirely still shows up
  ## verbatim, to be noticed.
  let dec = decimalFromHexQuantity(s)
  if dec.len > 0: dec else: s

func costAmount*(c: Cost): string =
  ## The quantity half of one cost dimension: what was spent, and what it was
  ## spent against WHERE THE CHAIN PUBLISHES A CEILING.
  ##
  ## This proc exists because the guard did not. `costLabel` below has always
  ## been conditional; `txMetadataRows` spelled the same join a second time and
  ## unconditionally, as `c.used & " / " & c.limit`. On the synthetic chain the
  ## two agreed, because the fixture publishes a limit — so the divergence was
  ## invisible for as long as the corpus had no real chain in it. A real Aztec
  ## transaction publishes a fee and NO ceiling, and the second spelling
  ## rendered a dangling " / " with no operand after it under the fee label
  ## Both adversarial reviewers of round vd8-r1 named this row as their single
  ## weakest element; the reports are the two `*__ADV.json` files under
  ## reviews/rounds/vd8-r1/ for `debugger--testnet__wide__light` and
  ## `tx-detail--mainnet-zero-trace__wide__light`. Deliberately NOT cited in the
  ## `ledger@revision:id` form: round vd8-r2 replaced every review on both of
  ## those triples, so those finding ids now name different findings, and a
  ## citation that still resolves would be a comment that reads as evidence and
  ## is not — the exact defect check-tokens B4 exists to catch.
  ##
  ## The fix is one guard rather than two copies of it. A second `if
  ## c.limit.len > 0` at the other call site would have rendered the same
  ## pixels and left the same defect available to the third caller, because
  ## what was wrong was never the condition — it was that the condition was
  ## restatable at all.
  result = quantity(c.used)
  if c.limit.len > 0: result.add " / " & quantity(c.limit)

func costLabel*(c: Cost): string =
  ## One dimension of §2.3's cost VECTOR, spelled the chain's own way.
  result = costAmount(c)
  if c.unit.len > 0: result.add " " & c.unit

proc feeLabel*(cost: seq[Cost]): string =
  ## The table's fee cell. Every dimension, joined — never the first one alone,
  ## because a chain whose cost has two dimensions has a fee this product would
  ## otherwise under-report by exactly one of them.
  var parts: seq[string]
  for c in cost: parts.add costLabel(c)
  parts.join(" · ")

proc availabilityState*(a: TraceAvailability; refusalReason: string;
                        networkRetired: bool): string =
  ## The badge beside the Debug action names the trace's STATE; the button
  ## names the ACTION. Previously the badge rendered the serialised enum
  ## (`onDemand`) — adapter vocabulary on an external-facing surface, and the
  ## same class of leak VD.1 removed from the deferred-section copy.
  ##
  ## This is the badge the explorer's table puts in its first column, so its
  ## `absent` wording is the one a visitor reads once per row. See `AbsenceKind`
  ## for why it is no longer one word for three states.
  case a
  of taReady: "Trace ready"
  of taOnDemand: "On demand"
  of taUnsupported: "No recorder"
  of taAbsent:
    case absenceKind(refusalReason, networkRetired)
    of akUnobservable: "Not observable"
    of akNotAttempted: "Not traced yet"
    # `Not traced yet` IS THE WORD THAT GOES WRONG, and the badge is the half a
    # visitor actually reads — which is why Q10's recommended "delete the
    # sentence" was rejected. `yet` promises a later; there is no later once the
    # network is gone. So this falls back to the vocabulary that stays true, and
    # the NOTE carries the why, which is a DIFFERENT why from akUnobservable's.
    of akStranded: "Not observable"
    of akOnItsWay: "Trace on its way"
    of akReplaced: "No trace shown"
    of akUnstated: "No trace published"
  of taDivergent: "Divergent"

proc roleLabel*(role: string): string =
  ## An adapter's role name → the label column's own vocabulary. Internal
  ## architecture was leaking into visitor-facing copy: `feePayer` sat beside
  ## `Block`, `Canonical` and `Finality`, so one column carried two languages.
  ## Cited by REPORT PATH rather than as `ledger@revision:id`, for the same
  ## reason as `costAmount` above — the VD.1 ledger this was originally filed
  ## against has been replaced several times over and its ids now name other
  ## findings. The reviewer's own words survive verbatim in the VD.1 break
  ## round, reviews/break-round-debug-affordance.json: L1's report records "a
  ## raw `feePayer` field name in a Capitalised label set", and the file's
  ## `_productFindingsSurfaced` list carries it as "The label column mixes
  ## prose labels (Block, Canonical, Finality) with raw adapter field names
  ## (feePayer)." That file is a recorded outcome, not a round's working
  ## ledger, so it does not change meaning when the next round lands.
  ##
  ## Unknown roles fall through verbatim rather than being hidden — a new chain
  ## family must show up as an unstyled label to be noticed, not vanish.
  case role
  of "feePayer": "Fee payer"
  of "from", "sender": "From"
  of "to", "recipient": "To"
  of "signer": "Signer"
  of "proposer": "Proposer"
  of "relayer": "Relayer"
  else: role

proc costLabel*(name: string): string =
  ## An adapter's cost-dimension name → the label column's own vocabulary.
  ##
  ## `roleLabel` one row down, for the same reason and against the same defect:
  ## internal vocabulary leaking into visitor-facing copy. The cost rows are
  ## built as `"Cost · " & c.name`, and `c.name` is whatever the adapter called
  ## the dimension — which on every chain in this tree is a **camelCase field
  ## name**. The label column is set in a caps style, and an uppercase transform
  ## destroys the one thing that made `transactionFee` readable: the word
  ## boundary. It renders `COST · TRANSACTIONFEE`, a fourteen-letter run that
  ## overflows the label column, wraps after the separator, orphans the `·` and
  ## makes the row 1.6x taller than every other row in the grid.
  ##
  ## L1 filed it on `tx-detail--mainnet-zero-trace/wide/light` in round vd9-r1
  ## having seen the one instance its subject publishes. Counting the whole
  ## built tree afterwards found the defect is five times wider than the row
  ## that exposed it: across the 67 transactions this tree publishes, the cost
  ## dimensions are `transactionFee` (57), `mana` (10), and one each of `daGas`,
  ## `l2Gas`, `proofSlots` and `noteHashes` — so `DAGAS`, `L2GAS`, `PROOFSLOTS`
  ## and `NOTEHASHES` are all reachable and only the first was ever photographed.
  ## That is the `costAmount` shape again: correct-looking for as long as the
  ## corpus happened not to contain the other cases.
  ##
  ## Unknown dimensions fall through VERBATIM, exactly as `roleLabel` does and
  ## for exactly its reason — a new chain family must show up as an unstyled
  ## label to be noticed, not be silently rewritten into something plausible.
  case name
  of "transactionFee": "Transaction fee"
  of "mana": "Mana"
  of "daGas": "DA gas"
  of "l2Gas": "L2 gas"
  of "proofSlots": "Proof slots"
  of "noteHashes": "Note hashes"
  else: name

func unbreakableDimension*(s: string): string =
  ## A cost dimension's own spaces become NO-BREAK spaces, so the only place a
  ## `Cost · <dimension>` label may break is at the separator.
  ##
  ## This exists because `costLabel` above fixed the words and made the LAYOUT
  ## worse, which round vd9-r2 measured and filed against the fix rather than
  ## against the defect it replaced. Measured on
  ## `tx-detail--mainnet-zero-trace/wide/light`, label cell 160px wide:
  ##
  ##   * before `costLabel`: `COST · TRANSACTIONFEE` — one unbreakable
  ##     fourteen-letter run, wrapped after the separator, row 60px against a
  ##     37px grid row: **1.62x**;
  ##   * after `costLabel`: `COST · TRANSACTION FEE` — correct English, and it
  ##     breaks in one more place, so it wrapped to THREE lines at 84px:
  ##     **2.27x**. Worse than what it replaced, on the axis the original
  ##     finding was about;
  ##   * with this: `COST ·` / `TRANSACTION FEE`, two lines, 60px, **1.62x** —
  ##     the words of the fix at the height of the thing it fixed.
  ##
  ## It does NOT get the row to 1.0x and cannot. The `dt` is a 160px track with
  ## `6px 24px` padding, so the label has a 112px content box, and
  ## `TRANSACTION FEE` measures 112.4px at 12px/0.72px tracking — over by four
  ## tenths of a pixel. Every cost dimension this tree publishes whose name is
  ## two words is in the same position (`PROOF SLOTS`, `NOTE HASHES`), and so
  ## was `TRANSACTIONFEE` before any of this. The row is two lines because the
  ## column is too narrow for a cost dimension in caps, which is a geometry
  ## decision and not a string one — see `reviews/QUEUED-DECISIONS.md` Q9, and
  ## note that `--bt-layout-label-column` is ALSO the max-width of the
  ## omniscience inline-value chip (`debugger_css.nim` `.fv`), so widening it
  ## is not the one-line change it looks like.
  ##
  ## Applied at the JOIN SITE and not inside `costLabel`, deliberately: the
  ## no-break is a fact about the two-part label this row composes, not about
  ## the dimension's name. `costLabel` keeps returning ordinary text, so the
  ## fall-through arm still hands an unknown chain's dimension back verbatim
  ## and the tests that read it are reading words rather than typography.
  s.replace(" ", " ")

proc outcomeReasonLabel*(o: OutcomeOverall): string =
  ## What to call `outcome.reason`.
  ##
  ## §7.2 asks for "status (with decoded revert reason if any)", and the label
  ## was `Revert reason:` unconditionally. On the demo's Aztec split
  ## transaction that renders "Revert reason: private-part-succeeded-public-
  ## part-succeeded" over a transaction in which nothing reverted — the label
  ## contradicting the value it introduces. The reason field is a status
  ## reason; only some statuses make it a revert.
  case o
  of ooReverted, ooFailedWithEffects: "Revert reason"
  of ooPartial, ooSucceeded: "Status reason"

proc outcomeReasonTone*(o: OutcomeOverall): string =
  ## How severe `outcome.reason` is — the colour half of `outcomeReasonLabel`.
  ##
  ## The two answer the same question and must not be able to disagree, which
  ## is why they are next to each other and read from the same `case`. Calling
  ## a reason a "Status reason" and then painting it in the danger colour is
  ## the label defect made again one layer down.
  case o
  of ooReverted, ooFailedWithEffects: "bad"
  of ooPartial, ooSucceeded: "note"

proc yesNo*(b: bool): string =
  ## A boolean fact in the explorer register reads as a word, not as a literal.
  if b: "Yes" else: "No"

proc sentenceCase*(s: string): string =
  ## An enum literal (`pending`, `finalized`) rendered as prose. Only the first
  ## letter moves; the rest is left alone so a hyphenated or camelCase value is
  ## still recognisably itself rather than silently rewritten.
  if s.len == 0: s
  else: (if s[0] in {'a'..'z'}: chr(ord(s[0]) - 32) else: s[0]) & s[1 .. ^1]

func blockFinality*(info: ChainInfo, height: int): string =
  ## A block's finality, from the ONE mutable pointer every page already reads.
  ##
  ## Two values and not three. `current.json` carries the canonical tip and the
  ## finalized height and nothing between them (§3.3: "it carries the current
  ## generation, the canonical tip and the finalized height — and nothing else,
  ## so it stays small and hot"), so a chain's intermediate `safe` rung has no
  ## published source here. Rendering one would be a badge asserting a
  ## distinction the data plane does not make.
  if info.finalizedHeight > 0 and height <= info.finalizedHeight: "finalized"
  else: "unfinalized"

proc finalityClass*(finality: string): string =
  ## Finality is a status fact and gets the status vocabulary, so the page does
  ## not present three members of one family in three different primitives
  ## (VD.2 L3/7, L5/9).
  case finality
  of "finalized", "final", "irreversible": "ok"
  of "pending", "unconfirmed": "muted"
  of "reorged", "orphaned": "bad"
  else: "muted"

proc availabilityNote*(a: TraceAvailability; refusalReason: string;
                       networkRetired: bool): string =
  ## The one-line honest explanation the tx-detail hero shows beneath Debug.
  case a
  of taReady:
    "A recorded trace is published — Debug loads it immediately and anonymously."
  of taDivergent:
    "A trace exists but the differential oracle disagreed with the chain; it opens with a divergence banner."
  of taOnDemand:
    "No trace has been recorded for this transaction yet. Generating one replays the transaction on our side and publishes the result — it needs an account, and nothing is computed in your browser."
  of taAbsent:
    # THE ENUM'S SENTENCE MAY NOT NAME A CAUSE, because `absent` now has more
    # than one and this line cannot tell them apart. It used to read
    # "Structurally unobservable — there is no call structure to trace", which
    # was true while the only absent execution in any published tree was an
    # Aztec private one. It stopped being true the moment a real chain was
    # ingested: a settled public transaction whose body the network has pruned
    # has a perfectly good call structure, was replayable an hour earlier, and
    # would have been told by this line that it never had one.
    #
    # What IS common to every absent execution is the part a visitor needs: no
    # trace can be had, and waiting will not help. The cause is published per
    # execution and rendered directly beneath this, which is where a claim
    # specific enough to be wrong belongs.
    #
    # ── AND THE SENTENCE WAS DOING TO DURABILITY WHAT IT HAD STOPPED DOING TO
    #    CAUSE ─────────────────────────────────────────────────────────────────
    #
    # "a permanent answer rather than a failed fetch" is a claim the enum cannot
    # support, for exactly the reason the paragraph above gives about the cause:
    # `absent` has more than one, and this line could not tell them apart. It
    # went on asserting the strongest of them anyway. `QUEUED-DECISIONS.md` Q10
    # names this line as where the fix goes and §14.1a as the rule it breaks:
    # "'Not now' and 'not ever' are different states … presenting either as the
    # other is the failure this table exists to prevent."
    #
    # The durability is now READ (`refusal-reasons.json` classifies each member)
    # rather than assumed, so each branch below says only what its member
    # supports. `akUnobservable` keeps the original sentence verbatim, because
    # under a permanent member — or a chain-absent execution carrying no member
    # at all — it was always the true one.
    case absenceKind(refusalReason, networkRetired)
    of akUnobservable:
      "No trace can be produced for this execution — a permanent answer rather than a failed fetch. The published reason states why."
    of akNotAttempted:
      "No trace has been produced for this execution yet, and what stopped it is on our side rather than the chain's — so this is not a permanent answer. The published reason states what this run did not do."
    # THE PUBLISHED REASON IS NOT CONTRADICTED, it is dated. The row says this
    # run did not try, and that was true and remains true; what has changed is
    # that trying is no longer possible. Saying so in this order — what the run
    # did, then what the network did — is what keeps the page from reading as
    # though the producer had misreported its own refusal.
    of akStranded:
      "No trace was produced for this execution, and none can be now: what stopped it was on our side, but the network that would serve the repair has since been retired. The published reason states what this run did not do — it was written while that repair was still possible."
    of akOnItsWay:
      "This execution was replayed and its trace is recorded. The trace file is on its way to this site, and a later update adds it."
    of akReplaced:
      "The block that held this transaction is no longer on the chain, so no trace is shown for it here."
    of akUnstated:
      "No trace is published for this execution. The published reason states why; this build does not recognise its id, so it makes no claim about whether one can be had."
  of taUnsupported:
    "No recorder exists for this VM yet, so no trace can be produced."

# ── source coverage: available, and deliberately not verified ──────────────
#
# ## THE WORD IS `AVAILABLE`, AND THAT IS A DECISION WITH TWO REASONS
#
# **One: a transaction is not one contract.** It executes several, and the
# recording resolves them one at a time — `sourceCoverage` folds a per-contract
# array precisely because a transaction that resolved two of its three contracts
# is a normal shape and not an edge case. A per-transaction word that admitted no
# partiality would have to round, and the only safe rounding is down, which would
# hide every partially-debuggable transaction behind the same word as a
# completely opaque one.
#
# **Two, and it holds even for a single-contract transaction: the three
# acceptance checks are about the bytecode.** They establish that the BYTECODE
# which ran is the bytecode in the artifact — `computeArtifactHash` equals the
# class's `artifactHash`, `public_dispatch` is byte-equal to `packedBytecode`,
# the class id recomputes. Whether a class's source text and debug information
# are shown is decided separately, once per class (SEC-962).
#
# So the honest sentence is "source was distributed for this code and it proves
# out against the chain's commitment to the artifact", which is `available`. The
# sentence `verified` would claim is "this text is the text that was compiled",
# which nothing in the chain attests. `Source-Resolution.md` §4 and
# Page-Descriptions §9 already reserve *verification* for exactly the surface
# that can make that claim — the contract source browser, over a provider's
# match level — so borrowing the word for a transaction row would also have made
# two surfaces say one word about two different guarantees.
#
# `corroboration` is where the residual strength lives, and it is a SEPARATE
# axis rather than a stronger label, because it is a fact about how many
# independent parties served the same symbols and not about the chain.

proc sourcesState*(v: SourceCoverageView): string =
  ## The badge's words. Names a STATE, like `availabilityState` beside it —
  ## never an enum spelling and never a verdict the tree cannot support.
  ##
  ## ## IT TAKES THE VIEW AND NOT THE ENUM, AND A USER PAID FOR THAT
  ##
  ## It used to take `SourceCoverage` alone, so it could only report what
  ## RESOLVED. A visitor read `Sources available` on testnet `0x12525d6d…`,
  ## clicked it, and got bytecode: the artifact was genuinely proved, and the
  ## recording it was proved for was captured before any runtime could write
  ## steps against a source map. Both facts were published, and the note said so
  ## in full — the note was right there on the page and it did not help, because
  ## THE BADGE IS THE HEADLINE AND THE NOTE IS A PARAGRAPH UNDER IT. A visitor
  ## decides what to expect from the badge and then stops reading.
  ##
  ## So the label is computed from both axes. `positioned` is the one that says
  ## whether this recording can show what resolved, and a badge that ignored it
  ## was a badge stating a fact about a CLASS in the row of a TRANSACTION.
  ##
  ## The signature changed rather than a second proc being added beside it: a
  ## `sourcesStateOf(view)` next to a `sourcesState(enum)` is two spellings of
  ## one question, and the surface that kept calling the old one would have gone
  ## on over-promising with nothing to say so. Changing the type makes every
  ## caller re-resolve.
  case v.state
  of scAll, scPartial:
    if v.resolved > 0 and v.withheld == v.resolved:
      # EVERY RESOLVED CONTRACT IS SHOWN AT THE BYTECODE LEVEL: its bytecode was
      # proved, and its source is not the package's own (`SourceCoverageView.withheld`).
      # Whatever the recording positioned, no source is published for it.
      "Bytecode only"
    elif not v.positioned:
      # WHAT THE VISITOR WILL GET, said first. The artifact resolved and the
      # source exists; this recording cannot position a single step against it,
      # so the pane will show instructions. Naming the recording — not the
      # source — is what stops the badge promising a view the container has not
      # got. `sourcesNote` carries the rest, including that the source is real.
      "Source not recorded"
    elif v.state == scAll and v.withheld == 0: "Sources available"
    else: "Sources partial"
  of scNone:
    # NOT "No sources". The recording steps perfectly; what it lacks is text,
    # and this is the majority state in every capture the site carries today.
    # A row that reads as broken for the common case teaches a visitor to
    # ignore the column, and then it is not there for the uncommon one. This is
    # also the source pane's own existing sentence — "Stepping continues at
    # instruction level" — so the two surfaces name the state the same way.
    "Instruction level"
  of scNoCode: "No contract code"
  of scUnchecked, scUnrecorded:
    # ONE LABEL FOR TWO STATES, and the same rule `availabilityNote` states for
    # `absent`: a badge may not name a cause it cannot tell apart. Both mean no
    # artifact resolution result exists for this transaction; `sourcesNote`
    # says which, where there is room for a sentence.
    "Not checked"

proc sourcesClass*(v: SourceCoverageView): string =
  ## The status family, so colour never carries the meaning alone (rubric A7) —
  ## the words above already do, and this only ranks them.
  ##
  ## `scNone` is MUTED and not `bad`. It is the state of every real transaction
  ## this site publishes today, it is a fact about what anybody has published
  ## for those contracts rather than a fault in the transaction, and `bad` is
  ## the treatment `outcomeClass` gives a reverted execution. Two unrelated
  ## things in one colour is how a status vocabulary stops meaning anything.
  ##
  ## AND AN UNPOSITIONED RESOLUTION IS MUTED TOO, for the same reason its label
  ## changed: `ok` is the affirmative treatment, it reads as a promise at a
  ## glance, and it would have gone on making that promise in colour after the
  ## words stopped making it.
  case v.state
  of scAll, scPartial:
    if not v.positioned or v.withheld == v.resolved: "muted"
    elif v.state == scAll and v.withheld == 0: "ok"
    else: "warn"
  of scNone, scNoCode, scUnchecked, scUnrecorded: "muted"

func sourcesStated*(s: SourceCoverage): bool =
  ## Whether a transaction list renders this state at all.
  ##
  ## `scUnrecorded` is the one that does not, and the reason is that the badge
  ## reports the OUTCOME OF A PROCEDURE — off-chain artifact resolution against
  ## an on-chain class commitment. Where no such procedure ran, and could not
  ## have, there is no outcome to report: the synthetic demo chain has no chain
  ## class to resolve against, and a transaction with no replay record has no
  ## executed stream to measure over. Rendering "Not checked" there would state
  ## a result for a procedure that was never applicable, on a chain the strip,
  ## the banner and the page's own `data-provenance` already label `synthetic`.
  ##
  ## It is a func and not an `if` at each call site for the usual reason: three
  ## surfaces ask this question and a restatable condition is a condition that
  ## can come to differ.
  s != scUnrecorded

func sourcesCount*(v: SourceCoverageView): string =
  ## `"2/3"` — resolved over executed — or `""` where the ratio would say
  ## nothing. A partial transaction is the case the user named as the hard one,
  ## and "some of them" is not actionable while "2 of 3" is.
  ##
  ## Deliberately empty for `scAll`: "Sources available" already means all of
  ## them, and `3/3` beside it is the same fact twice.
  if v.state in {scPartial, scNone} and v.contracts > 0:
    $v.resolved & "/" & $v.contracts
  else:
    ""

proc sourcesNote*(v: SourceCoverageView): string =
  ## The sentence under the badge on the two surfaces that have room for one —
  ## the transaction page's overview grid and the debugger's metadata pane.
  ##
  ## This is where the strength of the claim is spelled out rather than implied,
  ## and where the two "no answer" states stop sharing a label.
  case v.state
  of scAll, scPartial:
    # THE UNPOSITIONED ARM COMES FIRST BECAUSE IT IS THE COMMON ONE, and because
    # a reader who has just been told the source is not here does not then need
    # a paragraph about how strongly it was proved. It answers, in order: what
    # you will see, that the source is real, and why it is not on screen.
    #
    # FIRST, A TRANSACTION WITHHELD AS A WHOLE: its record does not pin the class
    # each contract ran (`SourceCoverageView.txWithheld`), so nothing about any
    # class's source applies to it.
    if v.txWithheld.len > 0:
      return "You will see each contract as instructions here, not its source code. " &
             "This transaction's record does not pin the class each contract ran at " &
             "its block, so no source or debug information is shown for it."
    # BUT FIRST THE BYTECODE-ONLY ARM: every resolved contract is withheld, because
    # its source is not the package's own (`SourceCoverageView.withheld`). It says what
    # IS checked and why no source is shown, and nothing about the source itself.
    if v.resolved > 0 and v.withheld == v.resolved:
      return "You will see each contract as instructions here, not its source code. " &
             "The bytecode, artifact hash and class ID match the chain. Source is " &
             "shown only when its records name a release of the protocol contracts " &
             "package, by version and integrity hash, that this explorer lists, and " &
             "the source found for this transaction does not."
    if not v.positioned:
      var s = "You will see the contract's instructions here, not its source " &
              "code. The source for this " &
              (if v.contracts == 1: "contract" else: "code") &
              " has been published"
      if v.origins.len > 0: s.add " (from " & v.origins.join(", ") & ")"
      # WHAT THE CHAIN BACKS: the acceptance checks bind the bytecode to the
      # class's artifactHash and class id; whether source text and debug info are
      # shown is decided per class (the comment above sourcesState).
      s.add ". Its bytecode, artifact hash and class ID match the chain; its " &
            "source text and debug information are not checked against it. " &
            "This transaction was recorded before its source was resolved, " &
            "so its steps are not linked to any source lines. Nothing here can " &
            "be re-recorded: Aztec stops serving a transaction's contents soon " &
            "after it settles."
      return s
    # WHAT IS SHOWN is the resolved contracts less the withheld ones, so a resolved
    # contract shown at the bytecode level counts with the rest, not with the source.
    let shown = v.resolved - v.withheld
    let everyShown = v.state == scAll and v.withheld == 0
    var s =
      (if everyShown: "Source code is shown for "
       else: "Source code is shown for " & $shown & " of the ") &
      (if everyShown: "every one of the " & $v.contracts else: $v.contracts) &
      " contract" & (if v.contracts == 1: "" else: "s") &
      " this transaction ran. The bytecode, artifact hash and class ID match " &
      "the chain; the source text and debug information shown here are not " &
      "checked against it. "
    if v.origins.len > 0:
      s.add "Published by " & v.origins.join(", ") & ". "
    s.add(
      case v.corroboration
      of scCorroborated:
        # KEPT, AND IN PLAIN WORDS. Two parties agreeing is the difference
        # between a source claim a reader can lean on and one they cannot.
        "Two separate publishers provided the same source, so it is corroborated."
      of scSingleDistributor:
        # THE CAVEAT IS NOT OPTIONAL AND IT IS NOT A FOOTNOTE. The chain proves
        # the CODE that ran; it does not prove the source text sitting beside it,
        # and a published decoy exists that a code-only check accepts. Said in
        # the words a reader has rather than in the words the spec has.
        "The chain proves the code that ran, not the source text beside it — " &
        "that comes from a single publisher."
      of scNoClaim: "")
    if not everyShown:
      s.add " The rest step as instructions."
    s
  of scNone:
    "You will see the contract's instructions here, not its source code. " &
    "Nobody has published source for the " & $v.contracts & " contract" &
    (if v.contracts == 1: "" else: "s") & " this transaction ran. Stepping " &
    "through it works either way."
  of scNoCode:
    "This transaction ran no contract code, so there is no source to show."
  of scUnchecked:
    # STILL SAYS "NOBODY LOOKED", because that is the fact and it is not a
    # finding about what is published. Shorter, and without naming the record
    # that is missing.
    "Nobody has checked whether source is available for this transaction. " &
    "That is not the same as there being none."
  of scUnrecorded:
    "This transaction was not re-run, so there is nothing here to match " &
    "source code against."

proc sourcesRow*(v: SourceCoverageView): MetaRow =
  ## §7.2's overview fact, produced ONCE for both surfaces that render it.
  MetaRow(label: "Sources", value: sourcesState(v),
          badge: sourcesClass(v), note: sourcesNote(v))

func contractOrdinal(i: int): string =
  ## "a second", for the contract at published index `i`.
  ##
  ## An ordinal rather than "contract 2 of 2" because the fact a reader is
  ## missing is not the index — it is that the steps they cannot place belong to
  ## a DIFFERENT contract than the one whose source they are looking at, and an
  ## English ordinal says that where an index reads like a database row.
  case i
  of 0: "the first"
  of 1: "a second"
  of 2: "a third"
  of 3: "a fourth"
  of 4: "a fifth"
  else: "contract #" & $(i + 1)

func rungClause(rung: int): string =
  ## What the recording's own rung number means for a contract that positions
  ## nothing. Total over the integer, including the values this corpus does not
  ## contain — a note that silently said nothing for an unexpected rung would be
  ## a caption that disappears exactly where it is most surprising.
  if rung >= 3:
    "the recording puts it at rung 3, the bytecode ceiling. What was available " &
    "for that contract was its bytecode and a commitment to the compiled " &
    "artifact, not the artifact itself, so there are no debug symbols, no file " &
    "map, and nothing to key a program counter against."
  elif rung == 2:
    "the recording puts it at rung 2, so a debug map was available for it and " &
    "this recording keyed none of its steps through one."
  elif rung == 1:
    "the recording puts it at rung 1 — source text was available for it — and " &
    "it still positions none of its steps, which this recording does not explain."
  else:
    "the recording states no rung for it, so why its steps are unplaced is not " &
    "something this capture records."

func askingClause(c: ContractRung): string =
  ## WAS THE ARTIFACT LOOKED FOR — the distinction the whole note turns on.
  ##
  ## "There is no source" said flatly is the flattering version of three
  ## different facts, and the published tree separates all three. Saying "not
  ## published" of a contract nobody asked about is an overclaim against the
  ## world; saying "nobody looked" of a class that was searched and is genuinely
  ## unpublished withholds a real, creditable negative result. So each arm names
  ## which one it is, in as many words.
  case c.asking
  of aaNoCandidate:
    "Off-chain artifact resolution DID run for this contract and found nothing " &
    "to test: " & $c.candidatesConsidered & " candidate artifact(s) were " &
    "considered against the class's artifact hash. So this is \"no artifact is " &
    "published for this class\", not \"nobody looked\"."
  of aaRejected:
    "Off-chain artifact resolution DID run for this contract: " &
    $c.candidatesConsidered & " candidate artifact(s) were considered and none " &
    "was proved to be this class" &
    (if c.candidatesRejected > 0: " (" & $c.candidatesRejected & " recorded as " &
                                 "rejected)" else: "") &
    ". So this is \"looked for and not published\", not \"nobody looked\"."
  of aaResolved:
    "An artifact WAS proved for this contract, so its source exists and is " &
    "published; this recording simply never keyed its steps through the debug " &
    "map. That is a limit of the capture, not of what the world publishes."
  of aaUnasked:
    "This capture records no artifact resolution for it at all, so the source " &
    "is missing here because nobody looked — which is NOT a finding that none " &
    "is published."

proc unpositionedCauseNote*(cc: ContractCoverageView;
                            positionedSteps, positionedOf: int): string =
  ## WHY the steps this pane cannot place have no source line, per contract.
  ##
  ## The sentence `EditorPane.coverageNote` carries, and the whole reason that
  ## field exists — see `reader.ContractCoverageView` for the defect, which is
  ## the roots-banner defect a second time: a true, specific, creditable cause
  ## legible only inside the collapsed Raw JSON, for 81% of one recording's
  ## execution.
  ##
  ## ## THE THREE REFUSALS, and each one is a page that must not grow a note
  ##
  ##   * **No per-contract record.** `has` is false, so there is nothing to
  ##     attribute the shortfall to. A note built from an absent array would be
  ##     manufacturing the cause it claims to report.
  ##   * **No rung boundary in the pane.** `positionedSteps` and `positionedOf`
  ##     are the pane's own coverage, and the same pair gates `renderSource`'s
  ##     `.srcrung` header. A pane at one fidelity has no "other steps" for this
  ##     to be about: an all-source pane has none, and an all-listing pane's
  ##     whole chrome is already the explanation, so a second paragraph there
  ##     would restate `reason` in different words.
  ##   * **No contract fell short at all.** `unpositioned` and `partial` are both
  ##     empty, so the per-contract record attributes the pane's shortfall to
  ##     nothing and there is no cause in it to report. A transaction whose one
  ##     contract positions every step lands here, which is what makes "a
  ##     transaction with all steps positioned grows no note" a consequence of
  ##     the rule rather than a special case bolted onto it.
  ##
  ## ## Why the `partial`-only page gets a note too
  ##
  ## `0x20ed5b91…` has ONE contract, a rung boundary, and 22 steps its own
  ## resolved debug map does not key. That is a different and much weaker fact
  ## than an unpublished second contract — nothing is missing from the world, only
  ## from the map — and it was buried in the same place, `contractRungs[0].reason`
  ## inside the collapsed Raw JSON. Naming it is the same fix, and withholding it
  ## because it is the milder cause would leave this note answering "why" on one
  ## page and declining to on the page beside it.
  ##
  ## ## The arithmetic is asserted, not assumed
  ##
  ## `cc.shortfall` is summed from the per-contract records and the pane's own
  ## shortfall is `positionedOf - positionedSteps`. They are written by the same
  ## capture through different code paths, so the note claims to ACCOUNT FOR the
  ## pane's unplaced steps only where the two agree, and states the partial
  ## accounting where they do not. A caption that says "the other 373" while
  ## naming 350 of them is the same class of overclaim as the ratio-without-cause
  ## it replaces.
  if not cc.has: return ""
  if positionedSteps <= 0 or positionedOf <= positionedSteps: return ""
  if cc.unpositioned.len == 0 and cc.partial.len == 0: return ""
  let unplaced = positionedOf - positionedSteps
  let closes = cc.shortfall == unplaced
  var s =
    if closes:
      "Why the other " & $unplaced & " step(s) have no source line. "
    else:
      "Of the " & $unplaced & " step(s) with no source line, the recording's " &
      "per-contract record accounts for " & $cc.shortfall & ". "
  for k, i in cc.unpositioned:
    let c = cc.contracts[i]
    s.add $c.steps & (if k == 0 and closes: " of them ran in " else: " ran in ") &
      contractOrdinal(i) & " contract of this same transaction, " &
      truncHash(c.address, lead = 10, tail = 8) &
      ", which positions none of its " & $c.steps & " steps: " &
      rungClause(c.rung) & " " & askingClause(c) & " "
  if cc.partial.len > 0:
    var placed: seq[string]
    var rest = 0
    for i in cc.partial:
      placed.add truncHash(cc.contracts[i].address, lead = 10, tail = 8)
      rest += cc.contracts[i].steps - cc.contracts[i].positioned
    # THE REMAINDER IS NAMED TOO, because "the other N" minus the contract above
    # leaves a number a reader can subtract, and leaving it unexplained would
    # reproduce this note's own defect one level down. Its cause is a DIFFERENT
    # one — a debug map that resolved and does not key every region — and saying
    # so is what keeps the paragraph above from reading as the whole story.
    #
    # "The remaining" only where something preceded it: on a transaction whose
    # shortfall is ENTIRELY unkeyed regions this is the first and only clause, and
    # "the remaining 22" with nothing subtracted from is a sentence that implies a
    # missing contract the recording does not have.
    s.add (if cc.unpositioned.len > 0: "The remaining " else: "All ") &
      $rest & " step(s) are inside " & placed.join(", ") &
      ", whose artifact DID resolve: they sit in regions its own debug map does " &
      "not key, so the source for them is published and this recording carries " &
      "no line to put them on."
  s.strip()

# ── the transaction's facts, produced ONCE ─────────────────────────────────
#
# Page-Descriptions §7.1 puts the transaction's metadata inside the debugging
# session as a pane, and then states the constraint that makes that safe: the
# facts are "rendered in two places — the pre-rendered page and the metadata
# pane — **from one source**, and the two cannot be allowed to diverge."
#
# This is that source. `pages/tx.nim`'s overview grid and
# `components/debugger.nim`'s metadata pane both render the seq below and
# neither builds a row of its own, so a fact added here appears in both and a
# fact added to one of them appears in neither. M8b's
# `test_metadata_pane_and_page_cannot_diverge` drives exactly that: it mutates
# the underlying `TxView`, asserts both surfaces move, and asserts a
# hand-built second source fails.
#
# It lives in `viewutil` rather than in either view because a shared source
# owned by one of its two consumers is a source with a preferred consumer.

proc txTypeRow*(v: TxView): MetaRow =
  ## §7.2 section 2's **transaction type**, from the executions the tree
  ## publishes and from nothing else.
  ##
  ## ## Why the executions and not `native`
  ##
  ## Six reviewers of `tx-detail/wide/light` filed the same must-show absence
  ## and four of them named where the answer was hiding: `"kind":
  ## "public-avm-call"`, inside the chain-native JSON at the foot of the page.
  ## Reading it from there is the obvious fix and is the wrong one twice over.
  ##
  ## `native` is the family's verbatim payload — §7.2 section 8 — and `kind` is
  ## a key the demo generator happens to write. It is not a contract field, so
  ## nothing checks it: the REAL Aztec mainnet transactions in this tree publish
  ## `l2BlockNumber`, `txIndexInBlock`, `revertCode`, `bodyRetainedAtCapture`
  ## and `effectVisibleAtCapture`, and no `kind` at all. A row derived from it
  ## would therefore have rendered on the synthetic chain, where a reviewer
  ## could see it, and silently vanished on the two real ones — which is the
  ## precise shape of the `costAmount` defect this module already carries a
  ## comment about: a divergence invisible for exactly as long as the corpus had
  ## no real chain in it.
  ##
  ## `TransactionFacts.executions[].selector` is a contract field, is required,
  ## and is what the adapter calls the parts this transaction ran in —
  ## "public", "private", or both. On Aztec that IS the transaction's type, and
  ## it is the same string the trace URLs are keyed by, so the overview row and
  ## the per-execution rows cannot come to disagree.
  ##
  ## `v.executionSelectors` and NOT `v.executions`: the second is projected from
  ## the trace overlay and its selector is empty for a single-execution
  ## transaction, so it names the type of the split transaction and of nothing
  ## else. See the field's own comment in `reader.nim`.
  ##
  ## Emitted VERBATIM, and deliberately not mapped through a lookup: a family
  ## whose selectors are `0`, `1`, `2` will render `0` here and look wrong,
  ## which is what `roleLabel` already chooses for unknown roles — "a new chain
  ## family must show up as an unstyled label to be noticed, not vanish".
  var parts: seq[string]
  for sel in v.executionSelectors:
    if sel.len > 0 and sel notin parts:
      parts.add sel
  MetaRow(label: "Type",
          value: (if parts.len > 0: parts.join(" + ") else: "—"),
          identifier: parts.len > 0)

proc txAgeRow*(): MetaRow =
  ## §7.2 section 1's **age**, which this product cannot state and says so.
  ##
  ## ## The field does not exist, at any layer, on any chain
  ##
  ## `TransactionFacts` has no timestamp. Neither has `BlockDetail`, so one
  ## cannot be borrowed from the block either, and neither has the txstate
  ## overlay. That is not a gap in the synthetic fixture: the Aztec MAINNET
  ## objects in this tree carry `height`, `parentHash` and a transaction list
  ## and no time of any kind. There is nothing to read.
  ##
  ## ## So the row states the absence rather than being omitted
  ##
  ## `pages/blocklist.nim` settled this for §5.1's identical Age column and the
  ## rule it applied is the review brief's Rule 2 — "data or a statement, never
  ## nothing": three of that table's seven columns have no published source, and
  ## they are *named* rather than mocked, with "Nothing here is derived from the
  ## height to stand in for one" written next to them.
  ##
  ## The transaction page had taken the other option, which is neither of the
  ## two Rule 2 allows: age was simply not there. All six reviewers of vd8-r3
  ## reported it as absent "from the hero and from every other region of the
  ## page" — and an absence with no statement beside it is indistinguishable
  ## from an oversight, which is why six independent readers all filed it.
  ##
  ## A ROW rather than a line in the hero, for two reasons. It is a labelled
  ## overview fact in §7.2's own list, so the grid is where a reader looks for
  ## it; and the grid is the surface §7.1 shares, so the statement reaches the
  ## metadata pane too rather than living on one of the two surfaces.
  ##
  ## ## The whole statement is the VALUE, and it fits in a badge
  ##
  ## It was first written as `Not published` plus the sentence "— no timestamp
  ## is published for this chain's blocks" as the row's SUFFIX. On the explorer
  ## page, at a 1140px container, that reads correctly. In the metadata pane it
  ## does not: the pane is ~380px wide and `.mddl dd` is right-aligned, and the
  ## capture of `debugger--testnet/wide/light` shows the sentence running off
  ## the pane's right edge and clipping mid-word at "for thi".
  ##
  ## Which is the same lesson the provenance row had already taught in the other
  ## direction — a row that is fine on the page and wrong in the pane, because
  ## the two surfaces §7.1 binds to one source are 1140px and 380px wide. A
  ## shared source has to be authored for the NARROWER of its two hosts.
  ##
  ## So the value says the whole thing. `Age: No timestamp published` is
  ## complete under its own label — it states the absence and its cause in one
  ## badge-sized phrase, at the length of `Real Aztec mainnet data` and
  ## `Not observable`, which the pane already sets on one line.
  ##
  ## Deliberately NOT the row's `note`: a `note` renders as a full-width
  ## paragraph, and the pane's one existing paragraph — provenance — was already
  ## measured at 39% of the pane's height. Answering a review finding by
  ## creating the one beside it is not a fix.
  MetaRow(label: "Age", value: "No timestamp published", badge: "muted")

func executionEndingRow*(ending: ExecutionEnding): MetaRow =
  ## §7.2's overview row for HOW THE RECORDING ENDED — which is not how the
  ## transaction ended, and that is the whole reason it exists.
  ##
  ## `Outcome` two rows up is the chain's verdict: this transaction committed.
  ## A public AVM call whose circuit stops on a constraint that did not hold can
  ## be exactly that, and the demo tour publishes the pair — `tour_constraints`,
  ## which stops at `assert(margin > 0, …)`, and `tour_values`, which runs to the
  ## end. Before this row the two pages were byte-identical: the same six badges,
  ## the same provenance sentence, the same everything but a step count. A
  ## visitor could not tell a failed execution from a completed one without
  ## reading the Noir source in the pane and working it out.
  ##
  ## THE WHOLE STATEMENT IS THE VALUE, with no `note`, for the reason `txAgeRow`
  ## gives at length: a `note` renders as a full-width paragraph, this row's
  ## other host is a ~380px pane, and the one paragraph already there was
  ## measured at 39% of the pane's height. Answering a review finding by
  ## creating the one beside it is not a fix. Both values are badge-sized and
  ## complete under their own label.
  ##
  ## `eeUnstated` HAS NO ROW, and the caller is the one that knows: a recording
  ## whose ending nobody established must not acquire an opinion here, and
  ## "completed" is the specific opinion it would acquire. Every real-chain
  ## recording is unstated today.
  case ending
  of eeUnstated:
    MetaRow(label: "Execution", value: "")   # never emitted; see the caller
  of eeCompleted:
    MetaRow(label: "Execution", value: "Ran to completion", badge: "muted")
  of eeFailedConstraint:
    MetaRow(label: "Execution", value: "Stopped on a failed constraint",
            badge: "bad")

proc txMetadataRows*(chain: string, v: TxView, info: ChainInfo;
                     ending = eeUnstated): seq[MetaRow] =
  ## §7.2's overview facts, in spec order: WHERE THE DATA CAME FROM, then block
  ## position, the transaction's type, its age, canonical, finality, the roles
  ## the adapter reported, the payload target, and the cost rows.
  ##
  ## `info` is here for the provenance row and for nothing else. It is a
  ## parameter rather than a lookup because this proc is the one source §7.1
  ## requires and it must not acquire a second reader: the two surfaces that
  ## render these rows already hold the `ChainInfo` their page was rendered
  ## against, and a proc that fetched its own could come to describe a different
  ## generation than the facts beside it.
  ##
  ## Provenance is FIRST, and that is a decision rather than an accident of
  ## insertion order. Every other row is a fact about the transaction; this one
  ## says whether any of them describe anything that happened, so it qualifies
  ## the rows under it and belongs above them.
  ##
  ## Family-specific rows come from the adapter (`v.roles`, `v.cost`) and are
  ## emitted verbatim, so an EVM-shaped template cannot creep in: a Solana or
  ## Move transaction contributes whatever roles and cost dimensions it has.
  result.add provenanceRow(info)
  # The ordering row is the chain's own coordinate. A chain ordered by height
  # gets the block and index, linked; one ordered otherwise (a Sui checkpoint)
  # gets its own label and value and NO link, because a transaction object
  # names no block hash to link to, and `0:0` pointing at `/block/` would be a
  # fabricated position.
  if v.positionKnown:
    result.add MetaRow(label: "Block", value: $v.height & ":" & $v.index,
                       identifier: true, href: blockUrl(chain, v.blockHash))
  else:
    result.add MetaRow(label: orderRowLabel(v.orderKind), value: v.orderLabel,
                       identifier: true)
  result.add txTypeRow(v)
  result.add txAgeRow()
  result.add MetaRow(label: "Canonical", value: yesNo(v.canonical),
                     badge: (if v.canonical: "muted" else: "bad"))
  result.add MetaRow(label: "Finality", value: sentenceCase(v.finality),
                     badge: finalityClass(v.finality))
  # THE RECORDING'S ENDING, beside the transaction's own status facts and above
  # `Sources`, because it qualifies the session the rest of this pane is about.
  #
  # It is a parameter and not a lookup for the same reason `info` is: this proc
  # is the one source §7.1 requires and must not acquire a second reader. The
  # fact lives on the trace MANIFEST, and a proc that fetched its own would put
  # a manifest read behind every transaction-table row — which is exactly the
  # constant-per-page cost `test_explorer_breadth` asserts.
  #
  # The default is `eeUnstated`, so a caller with no manifest in hand states
  # nothing. That is not a divergence between §7.1's two surfaces: the only
  # caller that passes one is the session branch, and the other branch is
  # reached exactly when no artifact resolved (§7.0) — so both surfaces would
  # compute the same value, and one of them can spell it.
  if ending != eeUnstated:
    result.add executionEndingRow(ending)
  # SOURCES, beside the other two status facts and ABOVE the family-specific
  # rows, because it is a fact about this transaction on every chain and the
  # rows under it are whatever the adapter happened to report.
  #
  # It is added HERE and nowhere else, which is what gets it onto both surfaces
  # §7.1 names — the page's overview grid and the debugger's metadata pane —
  # "from one source, and the two cannot be allowed to diverge". A `Sources`
  # block written into `pages/tx.nim` would have been a second producer of the
  # same fact and the pane would have gone on lacking it.
  #
  # The gate is `sourcesStated`, the same one the transactions table uses: a
  # transaction with no replay record had no artifact resolution applied to it,
  # so there is no result to report and no row.
  if sourcesStated(v.sources.state):
    result.add sourcesRow(v.sources)
  for role in v.roles:
    result.add MetaRow(label: roleLabel(role.role), value: role.address,
                       identifier: true)
  if v.payloadTarget.len > 0:
    result.add MetaRow(label: "Target", value: v.payloadTarget, identifier: true)
  for c in v.cost:
    var suffix = c.unit
    if c.token.len > 0: suffix.add " (" & c.token & ")"
    # `costAmount` and NOT a second `c.used & " / " & c.limit`: the ceiling is
    # optional on a real chain, and the guard that knows so lives in one place.
    result.add MetaRow(label: "Cost · " & unbreakableDimension(costLabel(c.name)),
                       value: costAmount(c),
                       suffix: suffix, identifier: true)

func hasHexValue*(s: string): bool =
  ## Whether a published hex field carries a VALUE, rather than the empty
  ## string or the empty hex literal.
  ##
  ## `0x` is how both the fixture and the real adapters spell "nothing here" in
  ## a field whose type is bytes, and it is not a value: the demo's Aztec split
  ## transaction publishes `payloadSelector: "0x"`, so a `.len > 0` test called
  ## it a selector and told the reader no ABI resolved it.
  s.len > 0 and s != "0x" and s != "0X"

proc payloadNote*(v: TxView): string =
  ## §7.2 section 3's degraded copy — which of the four things that can be true
  ## of a payload IS true of this one.
  ##
  ## ## The first version of this proc replaced a wrong sentence with a wrong
  ## ## sentence, and the round caught it
  ##
  ## It branched on three states and closed with "This transaction published no
  ## call data: no selector and an empty payload." That is an affirmative claim
  ## about what the CHAIN published, and on the mainnet subject the page's own
  ## data contradicts it twice over: the Not observable card says the node "no
  ## longer serves this transaction's body", and the raw block prints
  ## `"bodyRetainedAtCapture": false`. The body was PRUNED. Whether it once
  ## carried call data is not something this capture can know, and the note
  ## rendered unknown as known-empty.
  ##
  ## Three reviewers of `tx-detail--mainnet-zero-trace/wide/light` filed it
  ## independently in round vd8-r4 — ADV, L4 and L5 — and two of them read this
  ## proc to name the missing branch. It is §14.1a's rule broken in the small:
  ## "'Not now' and 'not ever' are different states. … Presenting either as the
  ## other is the failure this table exists to prevent." `availabilityNote`
  ## already states PERMANENT without stating WHY for exactly this reason, and
  ## this sentence should have been written the same way the first time.
  ##
  ## So the terminal branch now says what the TREE holds and explicitly declines
  ## the cause. The reason, where the pipeline published one, is already on the
  ## page above — quoted in the producer's own words rather than re-derived
  ## here.
  ##
  ## ## And the branch ORDER was wrong independently of that
  ##
  ## Testing the selector first meant a published selector with an empty payload
  ## got "the parameters are shown as raw bytes" while the RAW row beside it
  ## read `0x` — prose describing a display that is not on screen, which L4
  ## filed on `tx-detail/wide/light`. The two observations are independent, so
  ## they are now two booleans and four arms rather than a chain of `elif`s that
  ## can only see one of them.
  ##
  ## ## The note was unconditional, and therefore false on real chains
  ##
  ## Both surfaces rendered `UnknownSelectorNote` for every transaction, with
  ## no test of whether a selector had been published. On the synthetic fixture
  ## that is harmless — every demo transaction carries `0x1a2b3c4d`, so the
  ## sentence was always true. On the two live Aztec chains most transactions
  ## publish no payload at all, and the page then rendered `SELECTOR —`,
  ## `RAW 0x`, and directly beneath them "This selector is not in any ABI
  ## BlockTracer holds" — asserting the existence of a selector two rows after
  ## stating there was none, and blaming a missing ABI for it.
  ##
  ## Four reviewers filed it on `tx-detail--mainnet-zero-trace/wide/light` in
  ## round vd8-r3 — ADV, L1, L4 and L5, three of them at P1, all four pointing
  ## at the same bordered note card beneath the SELECTOR / RAW grid. It is the
  ## same class of defect as the unconditional `c.used & " / " & c.limit` this
  ## module already carries a comment about, and it was invisible for exactly
  ## as long as the corpus had no real chain in it.
  ##
  ## ## Three states, because there are three
  ##
  ## A selector that no ABI resolves, a payload with bytes but no selector to
  ## resolve them against, and no call data at all are three different facts.
  ## Rule 2 admits data or a statement and never nothing, and it does not admit
  ## the WRONG statement — a note that names the wrong cause is worse than an
  ## empty section, because a reader who believes it goes looking for an ABI
  ## that would not help.
  ##
  ## A proc rather than a const for the reason `txMetadataRows` is one: §7.0
  ## lands the transaction route in the SESSION for a published trace, so this
  ## sentence is rendered by the metadata pane too, and two spellings of it
  ## would be two answers to one question. `demo_session.nim` passed the const
  ## directly into `MetadataPane.payloadNote`, which is how the pane acquired
  ## the same defect independently.
  let selector = hasHexValue(v.payloadSelector)
  let bytes = hasHexValue(v.payloadRaw)
  result =
    # ## THE REMEDY IS NAMED, AND SO IS THE FACT THAT IT CANNOT BE TAKEN HERE
    #
    # §7.2 asks for "raw bytes with a 'supply an ABI' action when the selector
    # is unknown", and there is no such action anywhere in this product: no
    # route accepts an ABI, `/settings` has no field for one, and nothing
    # stores one. L5 filed the absence at P1 on `tx-detail/wide/light` in
    # vd9-r1 and was right — the element has two branches and neither was
    # satisfied.
    #
    # A control is not the fix. This route ships no JavaScript, so an upload
    # or a decode button could not succeed, and this page's own MUST-NOT-SHOW
    # forbids exactly that: "a disabled control standing in for an absent one"
    # and a button that "could only lead somewhere that says no". It is the
    # `panedismiss` defect and the inert `.ctsort` span, both already removed
    # from this codebase for the same reason. Adding a third would answer a
    # review finding by manufacturing the defect the campaign keeps deleting.
    #
    # So Rule 2 is applied to the ACTION as it already is to the DATA: data or
    # a statement, never nothing. The sentence stops promising a remedy the
    # reader cannot take and says where the capability stands instead. The
    # missing feature is a product gap, and it stays one — this makes the page
    # honest about it rather than silent, which is the part that was a defect.
    if selector and bytes:
      "This selector is not in any ABI BlockTracer holds, so the parameters " &
      "are shown as raw bytes below. An ABI would decode them, and BlockTracer " &
      "cannot yet be given one — no page here accepts an ABI."
    elif selector:
      "This selector is not in any ABI BlockTracer holds, and no call data " &
      "accompanies it here, so there are no parameters to decode. An ABI " &
      "would not help, and BlockTracer cannot yet be given one in any case."
    elif bytes:
      "No function selector accompanies these bytes, so there is nothing to " &
      "resolve them against. They are shown exactly as this tree holds them."
    else:
      # `BlockTracer holds` and NOT `This tree holds`. A "tree" is the build's
      # name for a published static site; a visitor has no way to resolve it,
      # and it is the only word in the sentence they cannot. L5 filed it on
      # `debugger/wide/light` in vd9-r1 and was right that the rest of this
      # sentence is the register's voice, which is what made the one build-side
      # noun conspicuous.
      #
      # The SUBJECT had to stay the holder, though, and that is why this is not
      # "This chain publishes no call data". The whole point of the second half
      # is that what the chain published is exactly what cannot be known here;
      # a subject naming the chain would assert it in the first half and then
      # decline it in the second. `BlockTracer` is already this copy's word for
      # the holder — "not in any ABI BlockTracer holds", two arms above.
      "BlockTracer holds no call data for this transaction, so there is " &
      "nothing here for an ABI to decode. Whether none was published or the " &
      "body was pruned before it was captured is not something this section " &
      "can tell; where that is known, it is stated above."

  ## §7.2 section 3's degraded copy. A constant rather than a literal in a
  ## view, for the same reason `txMetadataRows` is a proc: the transaction
  ## route now lands in the SESSION for a published trace, so this sentence is
  ## rendered by the metadata pane too and two spellings of it would be two
  ## answers to the same question.

proc txPayloadRows*(v: TxView): seq[MetaRow] =
  ## §7.2 section 3's decoded input, as rows.
  ##
  ## The same shape as `txMetadataRows` and for the same reason: §7.1 requires
  ## the pre-rendered page and the metadata pane to render the transaction's
  ## facts "from one source". The selector and the raw calldata are facts, so
  ## they get one producer rather than a hand-written `<dl>` per surface.
  ## ## The rows and the note must share ONE emptiness test
  ##
  ## They did not. `payloadNote` above tests `hasHexValue`, which rejects both
  ## `""` and the empty hex literal `0x`; these two rows tested `.len > 0`, which
  ## accepts `0x` as a value. So on a transaction whose payload the tree does not
  ## hold, the note said "This tree holds no call data for this transaction"
  ## while the `Raw` row directly above it printed `0x` — and printed it in the
  ## identifier treatment, marked copyable, offering to hand a reader a value
  ## that is not one.
  ##
  ## `0x` is not empty bytes. It is how both the fixture and the real adapters
  ## spell "nothing here" in a field whose type is bytes, which is precisely what
  ## `hasHexValue`'s own docstring says. Rendering it verbatim states that the
  ## chain published an empty payload — a fact — where the truth is that this
  ## capture holds none, which on the mainnet subject the page contradicts twice
  ## on the same screen: the `Not observable` card says the node no longer serves
  ## the body, and the raw block prints `"bodyRetainedAtCapture": false`.
  ##
  ## That is `payloadNote`'s own defect — "rendered unknown as known-empty" —
  ## left standing one row above the sentence written to fix it. The round after
  ## it caught exactly that: ADV and L4 filed it independently at P1 on
  ## `tx-detail--mainnet-zero-trace/wide/light`, both naming the asymmetry with
  ## the `Selector` row, which was already correct by accident — the mainnet
  ## subject publishes `""` for the selector and `0x` for the payload, so one
  ## row took the em dash and the other did not.
  ##
  ## Both now read `hasHexValue`, so the two rows and the note cannot disagree
  ## about whether there is a payload, and `identifier` follows the same test:
  ## an em dash is prose, not a machine value, and must not be offered for
  ## copying.
  let hasSelector = hasHexValue(v.payloadSelector)
  let hasRaw = hasHexValue(v.payloadRaw)
  result.add MetaRow(label: "Selector",
                     value: (if hasSelector: v.payloadSelector else: "—"),
                     identifier: hasSelector)
  result.add MetaRow(label: "Raw",
                     value: (if hasRaw: v.payloadRaw else: "—"),
                     identifier: hasRaw)

proc txNativePayload*(v: TxView): string =
  ## §7.2 section 8 — the chain-native payload, verbatim and pretty-printed.
  ##
  ## Empty when the tree published none, which is a different thing from an
  ## empty object and is rendered as nothing at all rather than as `null`.
  if v.native == nil or v.native.kind == JNull: "" else: pretty(v.native)

proc txExecutionRows*(v: TxView): seq[ExecutionRow] =
  ## The per-execution trace states — §7.1's "Aztec private/public split".
  ##
  ## Emitted for every transaction, including single-execution ones, because
  ## the pane is the only place a deep-linked visitor can see that the half
  ## they are NOT in is structurally absent. `pages/tx.nim` shows the list only
  ## when there is more than one execution, which is the right call for a page
  ## that already carries the headline affordance; the pane has no such
  ## headline.
  for e in v.executions:
    result.add ExecutionRow(
      selector: (if e.selector.len > 0: e.selector else: "execution"),
      # PER EXECUTION, so each half of a split transaction is worded from its
      # OWN member rather than from the row's collapsed one. This is the surface
      # the distinction is most load-bearing on: an Aztec transaction whose
      # private half the chain never published and whose public half this run
      # did not attempt has two absent executions for two different reasons, and
      # one word for both of them was the defect in miniature.
      availability: availabilityState(e.availability, e.refusalReason,
                                      isRetiredNetwork(v.chain)),
      reason: e.reason,
      badge: availabilityClass(e.availability))
