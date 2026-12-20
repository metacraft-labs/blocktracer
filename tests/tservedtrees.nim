## The served-trees decoder's own contract (SEC-962,
## `tools/chain/served_trees_decode.nim`): what it cannot read it refuses, and the
## printable runs it lists from a member's stored bytes are the ones a private-path
## pattern would be matched against.
##
## `tools/chain/check-served-trees-selftest.mjs` drives the whole check over real
## containers and judges the pattern file; this suite pins the two pieces of the
## decoder that suite cannot reach in isolation. The path-shaped bytes below are
## synthetic, naming no real host or account.
##
## It imports the pinned trace-format library, so it is built inside the dev shell
## (`just check-served-trees-selftest` builds and runs it).

import std/[unittest, strutils]
import results
import ../tools/chain/served_trees_decode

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
