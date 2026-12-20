## The served-trees decoder's own contract (SEC-962,
## `tools/chain/served_trees_decode.nim`): what it cannot read it refuses, and the
## printable runs it lists from a member's stored bytes are the ones a private-path
## pattern would be matched against.
##
## `tools/chain/check-served-trees-selftest.mjs` drives the whole check over real
## containers and judges the pattern file; this suite pins the two pieces of the
## decoder that suite cannot reach in isolation, and the helper's answer to where a
## served transaction is keyed. The path-shaped bytes below are
## synthetic, naming no real host or account.
##
## It imports the pinned trace-format library, so it is built inside the dev shell
## (`just check-served-trees-selftest` builds and runs it).

import std/[json, unittest, strutils]
import results
import ../tools/chain/served_trees_decode
import ../tools/chain/served_trees_scan

proc bytesOf(s: string): seq[byte] =
  for c in s: result.add byte(c)

suite "rawStrings":
  test "printable runs of at least seven bytes, each once, in order":
    let b = bytesOf("ab\0/home/example-user/x\1short\0/home/example-user/x\0~~~~~~~")
    check rawStrings(b) == @["/home/example-user/x", "~~~~~~~"]

  test "a run is cut at every non-printable byte":
    check rawStrings(bytesOf("/root/\x80x")) == newSeq[string]()
    check rawStrings(bytesOf("/root/x")) == @["/root/x"]

suite "decodeContainerTexts":
  test "bytes that are not a compact container are refused, never skipped":
    check decodeContainerTexts("").isErr
    check decodeContainerTexts("not a container at all").isErr
    let r = decodeContainerTexts("\xc0\xde\x72\xac\xe2\x06" & "\x00".repeat(10))
    check r.isErr

  test "a refusal says what could not be decoded":
    let r = decodeContainerTexts("not a container at all")
    check r.isErr and "version-6" in r.error

suite "txKeyOne (where a served transaction is keyed)":
  # The helper answers through `txFactsPath` in src/blocktracer/contract/shards.nim,
  # the function the producers write with; these pin that it does, and that a row
  # it cannot read is reported rather than defaulted.
  let hexRow = %*{"identifierEncoding": {"address": "hex", "block": "hex", "transaction": "hex"}}

  test "a hex tx in either case is keyed lower-case, in the shard it derives":
    let a = txKeyOne("1", "chain-a", hexRow, "0x0A807E4E99")
    check a["ok"].getBool
    check a["factsPath"].getStr == "d/chain-a/tx/0a80/0x0a807e4e99.json"
    check a["key"].getStr == "0x0a807e4e99"
    let b = txKeyOne("2", "chain-a", hexRow, "0x7")
    check b["factsPath"].getStr == "d/chain-a/tx/7000/0x7.json"

  test "a row that declares nothing is read as the legacy hex layout":
    let a = txKeyOne("3", "chain-a", nil, "0xABCDEF")
    check a["ok"].getBool and a["factsPath"].getStr == "d/chain-a/tx/abcd/0xabcdef.json"

  test "a case-significant encoding keeps the case it was given":
    let row = %*{"identifierEncoding": {"address": "base58", "block": "base58", "transaction": "base58"}}
    let a = txKeyOne("4", "chain-s", row, "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnb")
    check a["ok"].getBool and a["key"].getStr == "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnb"

  test "an unshardable or unknown encoding is reported, never defaulted":
    let bad = %*{"identifierEncoding": {"transaction": "base64"}}
    check not txKeyOne("5", "chain-x", bad, "abc")["ok"].getBool
    let unknown = %*{"identifierEncoding": {"transaction": "rot13"}}
    check not txKeyOne("6", "chain-x", unknown, "abc")["ok"].getBool
