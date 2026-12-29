## The `#bt-data` island of each entry page the static export writes.
##
## Rendering-And-Delivery.md §4.2 and Static-Site-Architecture.md §2: the home page
## and every transaction, block and address entry page carry the entity's data
## inlined, so one request reaches first paint (SSA §3). A transaction's debug page
## carries the same island as the transaction page: a debug URL is served by a
## pre-rendered entry page (Debugger-Integration.md §6.1), and the entity it serves
## is the transaction.
##
## Every member is a published `/d` object, read from the same store the page was
## rendered from, so the island never carries anything `/d` does not (it is not a
## view model). The island text is written by `contract/entrypage.dataIsland`, the
## one writer the demo generator's pages use too.
##
## No other page carries an island: the chain list, about, a chain's overview, the
## block and transaction lists and their cursors, an address's code and segment
## pages, search and settings.

import std/[json, strutils, tables]
import blocktracer/contract/shards
import blocktracer/contract/entrypage
import blocktracer_client
import reader

type IslandError* = object of CatchableError
  ## A `/d` object an island must carry could not be read. The export stops: a
  ## page whose island is missing a member, or holds something other than `/d`,
  ## is a page the validator refuses.

proc required(store: ObjectStore, path, what: string): JsonNode =
  let r = store.getJson(path)
  if not r.found:
    raise newException(IslandError, what & ": " & path & " is not published")
  if r.error.len > 0 or r.node.isNil:
    raise newException(IslandError, what & ": " & path & " does not parse: " & r.error)
  r.node

proc optional(r: JsonResponse, path, what: string): JsonNode =
  if not r.found: return newJNull()
  if r.error.len > 0 or r.node.isNil:
    raise newException(IslandError, what & ": " & path & " does not parse: " & r.error)
  r.node

proc txIsland*(r: DataRoot, info: ChainInfo, txHash: string): JsonNode =
  ## `{kind: "tx", chain, txHash, facts, txstate, trace}`: the transaction's facts,
  ## its state in this generation (null when none is published) and its trace
  ## selection overlay (null when none is). A state object the root LISTS for the
  ## transaction and the tree does not hold stops the export: null would say that the
  ## transaction has no state.
  let enc = info.session.identifierEncoding
  let facts = required(info.store, txFactsPath(info.slug, txHash, enc), "tx facts")
  var height = -1
  let o = facts{"order"}
  if o != nil and o.kind == JObject: height = o{"height"}.getInt(-1)
  let st = readTxState(info.store, info.session, txHash, height)
  if not st.found:
    let key = txStateKey(enc, txHash)
    for p in info.session.root.txstatePaths:
      let epoch = txStateShardEpoch(p)
      # Any shard can hold it (`nearestEpochs`), so each one must be readable.
      let covers = (if epoch >= 0: height >= 0
                    else: p.endsWith("/" & key & ".json"))
      if covers: discard required(info.store, p, "tx state")
  let txstate = optional(st, "txstate of " & txHash, "tx state")
  let tsv = (if info.traceSelectionVersion.len > 0: info.traceSelectionVersion else: "1")
  let tsPath = traceSelectionPath(info.slug, traceVersionOf(txstate, tsv), txHash, enc)
  let trace = optional(info.store.getJson(tsPath), tsPath, "trace selection")
  %*{"kind": "tx", "chain": info.slug, "txHash": txHash,
     "facts": facts, "txstate": txstate, "trace": trace}

proc blockIsland*(r: DataRoot, info: ChainInfo, blockHash: string): JsonNode =
  ## `{kind: "block", chain, blockHash, block}`: the block's `/d` object.
  let blk = required(info.store,
    blockPath(info.slug, blockHash, info.session.identifierEncoding), "block")
  %*{"kind": "block", "chain": info.slug, "blockHash": blockHash, "block": blk}

proc addressIsland*(r: DataRoot, info: ChainInfo, address: string): JsonNode =
  ## `{kind: "address", chain, address, addressList}`: the address index this
  ## generation lists for it.
  let list = required(info.store, addressIndexPathFor(info.session, address),
                      "address index")
  %*{"kind": "address", "chain": info.slug, "address": address, "addressList": list}

proc homeIsland*(chains: openArray[string]): JsonNode =
  ## `{kind: "home", chains}`: every chain the tree's registry lists, which
  ## includes every chain whose root declares a render layer.
  var cs = newJArray()
  for c in chains: cs.add %c
  %*{"kind": "home", "chains": cs}

type IslandWriter* = object
  ## One export's islands: the tree, its chains, and each chain's opened session,
  ## opened once rather than once per page.
  root: DataRoot
  chains: seq[string]
  infos: Table[string, ChainInfo]

proc newIslandWriter*(r: DataRoot): IslandWriter =
  IslandWriter(root: r, chains: chains(r), infos: initTable[string, ChainInfo]())

proc info(w: var IslandWriter, chain: string): ChainInfo =
  if chain notin w.infos: w.infos[chain] = chainInfo(w.root, chain)
  w.infos[chain]

proc islandFor*(w: var IslandWriter, route: string): JsonNode =
  ## The island `route`'s page carries, or nil for a page that carries none. An entity
  ## page of a chain the tree's registry does not list is refused: its data cannot be
  ## read, and the page would otherwise be written without an island.
  let p = route.strip(chars = {'/'})
  if p.len == 0: return homeIsland(w.chains)
  let parts = p.split('/')
  if parts.len notin 3 .. 4: return nil
  let kind = parts[1]
  if parts.len == 4 and not (kind == "tx" and parts[3] == "debug"): return nil
  if parts[0] notin w.chains:
    if kind notin ["tx", "block", "address"]: return nil
    raise newException(IslandError, "chain " & parts[0] & " is not in the tree's registry")
  case kind
  of "tx": txIsland(w.root, w.info(parts[0]), parts[2])
  of "block":
    if parts.len == 4: nil else: blockIsland(w.root, w.info(parts[0]), parts[2])
  of "address":
    if parts.len == 4: nil else: addressIsland(w.root, w.info(parts[0]), parts[2])
  else: nil

proc refusalLine*(route, reason: string): string =
  ## The one line a refused page stops the export with: the page, the entity it is
  ## the page of, and the reason (which names the byte where there is one):
  ## `static-export: REFUSED page <route> (tx <hash>): <reason>`.
  let parts = route.strip(chars = {'/'}).split('/')
  let entity = (if parts.len >= 3 and parts[1] in ["tx", "block", "address"]:
                  " (" & parts[1] & " " & parts[2] & ")" else: "")
  "static-export: REFUSED page " & route & entity & ": " & reason

proc withIslandFor*(w: var IslandWriter, route, html: string): string =
  ## `html` as the export writes it: chain text that would read as the island's id
  ## rewritten (`neutralizeIslandToken`), and its island placed, when its route
  ## carries one. Every page the export writes comes through here, so chain text
  ## cannot be mistaken for page data on any page. A page that cannot be written (its
  ## island's data cannot be read, or the page still holds the id) raises an
  ## `IslandError` whose message is the page's `refusalLine`.
  try:
    let data = w.islandFor(route)
    let page = neutralizeIslandToken(html)
    if data == nil:
      let problem = pageTokenProblem(page)
      if problem.len > 0: raise newException(ValueError, problem)
      page
    else: withIsland(page, data)
  except IslandError as e:
    raise newException(IslandError, refusalLine(route, e.msg))
  except ValueError as e:
    raise newException(IslandError, refusalLine(route, e.msg))
