## BLAKE3 in pure Nim: the default hash mode with 32 bytes of output.
##
## The standard library has no BLAKE3, and `traceArtifactId` is specified with it
## (Trace-Artifacts.md §2.1). `tests/tcontract.nim` checks this module against the
## reference program over every input length at which the algorithm takes another path.
##
## Reference: https://github.com/BLAKE3-team/BLAKE3-specs/blob/master/blake3.pdf

const
  Iv = [0x6a09e667'u32, 0xbb67ae85'u32, 0x3c6ef372'u32, 0xa54ff53a'u32,
        0x510e527f'u32, 0x9b05688c'u32, 0x1f83d9ab'u32, 0x5be0cd19'u32]
  Permutation = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8]
  BlockLen = 64
  ChunkLen = 1024
  ChunkStart = 1'u32
  ChunkEnd = 2'u32
  Parent = 4'u32
  Root = 8'u32

type
  Words8 = array[8, uint32]
  Words16 = array[16, uint32]

proc rotr(x: uint32, n: int): uint32 {.inline.} = (x shr n) or (x shl (32 - n))

proc mix(s: var Words16, a, b, c, d: int, x, y: uint32) {.inline.} =
  s[a] = s[a] + s[b] + x
  s[d] = rotr(s[d] xor s[a], 16)
  s[c] = s[c] + s[d]
  s[b] = rotr(s[b] xor s[c], 12)
  s[a] = s[a] + s[b] + y
  s[d] = rotr(s[d] xor s[a], 8)
  s[c] = s[c] + s[d]
  s[b] = rotr(s[b] xor s[c], 7)

proc compress(cv: Words8, words: Words16, counter: uint64, blockLen, flags: uint32): Words8 =
  var s: Words16
  for i in 0 ..< 8: s[i] = cv[i]
  for i in 0 ..< 4: s[8 + i] = Iv[i]
  s[12] = uint32(counter and 0xffff_ffff'u64)
  s[13] = uint32(counter shr 32)
  s[14] = blockLen
  s[15] = flags
  var m = words
  for round in 0 ..< 7:
    s.mix(0, 4, 8, 12, m[0], m[1])
    s.mix(1, 5, 9, 13, m[2], m[3])
    s.mix(2, 6, 10, 14, m[4], m[5])
    s.mix(3, 7, 11, 15, m[6], m[7])
    s.mix(0, 5, 10, 15, m[8], m[9])
    s.mix(1, 6, 11, 12, m[10], m[11])
    s.mix(2, 7, 8, 13, m[12], m[13])
    s.mix(3, 4, 9, 14, m[14], m[15])
    var next: Words16
    for i in 0 ..< 16: next[i] = m[Permutation[i]]
    m = next
  for i in 0 ..< 8: result[i] = s[i] xor s[i + 8]

proc chunkValue(data: string, first, len: int, rootFlag: uint32): Words8 =
  ## The chaining value of the chunk of `len` bytes at `first`, a multiple of `ChunkLen`.
  result = Iv
  let blocks = max(1, (len + BlockLen - 1) div BlockLen)
  for b in 0 ..< blocks:
    let at = b * BlockLen
    let n = min(BlockLen, len - at)
    var words: Words16
    for i in 0 ..< n:
      words[i div 4] = words[i div 4] or (uint32(ord(data[first + at + i])) shl (8 * (i mod 4)))
    var flags = 0'u32
    if b == 0: flags = flags or ChunkStart
    if b == blocks - 1: flags = flags or ChunkEnd or rootFlag
    result = compress(result, words, uint64(first div ChunkLen), uint32(n), flags)

proc treeValue(data: string, first, len: int, rootFlag: uint32): Words8 =
  if len <= ChunkLen: return chunkValue(data, first, len, rootFlag)
  # The left subtree is the largest power of two of whole chunks that leaves at least one byte.
  var left = ChunkLen
  while left * 2 < len: left *= 2
  let l = treeValue(data, first, left, 0)
  let r = treeValue(data, first + left, len - left, 0)
  var words: Words16
  for i in 0 ..< 8:
    words[i] = l[i]
    words[8 + i] = r[i]
  compress(Iv, words, 0, BlockLen, Parent or rootFlag)

proc blake3*(data: string): array[32, uint8] =
  ## The BLAKE3 hash of `data`.
  let words = treeValue(data, 0, data.len, Root)
  for i in 0 ..< 32: result[i] = uint8((words[i div 4] shr (8 * (i mod 4))) and 0xff)
