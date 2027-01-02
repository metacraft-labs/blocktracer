## THE PRIVATE-PATH PATTERNS, READ FROM THEIR ONE DATA FILE (SEC-962).
##
## `tools/chain/private-path-patterns.json` is the one definition of a text no
## published trace container may carry because it names a host's account or build
## layout (home directories, build store paths). The same file is read by the
## pre-deploy check of the served trees in JavaScript; this module reads it at run
## time for the Nim container scan (`container_scan.privatePathShape`), so no
## pattern is written in code and both sides judge the same texts.
##
## The file keeps its regular expressions to a PORTABLE SUBSET, stated in its own
## `_comment`: what JavaScript `RegExp` with the `u` flag and PCRE read alike. This
## module implements exactly that subset and refuses the file when a pattern leaves
## it, so a pattern this matcher would read differently from JavaScript is never
## used:
##
## * literals, `.`, `^` (start of the text) and `$` (end of the text);
## * groups `( … )` and `(?: … )` (neither captures here), and alternation `|`;
## * bracket classes `[…]` and `[^…]` with ranges;
## * the quantifiers `*`, `+`, `?`, `{n}`, `{n,}` and `{n,m}`, each optionally
##   followed by `?` (laziness changes which text matches, never whether one does,
##   and only whether is asked);
## * escapes: `\xHH`, and a backslash before one of `\ / [ ] ( ) { } | ^ $ * + ? . -`.
##
## Everything else — other group modifiers, `\s`, `\w`, `\d`, `\v`, `\p{…}`,
## backreferences, an empty class or a class opening with `]` — refuses the file.
## Matching is over the text's bytes. A pattern is searched for anywhere in the
## text and matches case-sensitively.
##
## A file that cannot be read, does not parse, states another format, lists no
## patterns, or carries a pattern without a name, a regular expression or a
## description, with a repeated name, outside the subset, or that matches the empty
## text, is refused by name: the scan never runs without its patterns.
##
## References: JavaScript regular expressions,
## https://tc39.es/ecma262/#sec-regexp-regular-expression-objects; PCRE syntax,
## https://www.pcre.org/current/doc/html/pcre2pattern.html.

import std/[json, strutils]
import ../contract/sha256

const PrivatePathPatternsFormat* = "blocktracer/private-path-patterns@1"

type
  RxKind = enum
    rxChar, rxAny, rxClass, rxStart, rxEnd, rxGroup, rxRepeat

  Rx = ref object
    case kind: RxKind
    of rxChar: ch: char
    of rxClass: chars: set[char]
    of rxGroup: alts: seq[seq[Rx]]
    of rxRepeat:
      inner: Rx
      lo, hi: int          ## hi < 0: unbounded
    of rxAny, rxStart, rxEnd: discard

  PrivatePathPattern* = object
    name*: string
    regex*: string
    description*: string
    prog: seq[seq[Rx]]     ## the parsed alternatives of the whole expression
    needs: set[char]       ## characters that every match holds (`neededChars`)

  PrivatePathPatterns* = object
    ## The loaded file: its patterns in file order, and the sha256 of its bytes (a
    ## verdict reached under one set of patterns is never reused under another).
    patterns*: seq[PrivatePathPattern]
    digest*: string

  RegexSubsetError = object of ValueError

const EscapablePunctuation = {'\\', '/', '[', ']', '(', ')', '{', '}', '|', '^', '$',
                              '*', '+', '?', '.', '-'}

proc refuse(why: string) {.noreturn.} =
  raise newException(RegexSubsetError, why)

proc hexByte(s: string, i: int): int =
  ## The `\xHH` value at `s[i ..< i + 2]`, or -1.
  if i + 1 >= s.len or s[i] notin HexDigits or s[i + 1] notin HexDigits: return -1
  parseHexInt(s[i .. i + 1])

proc parseEscape(s: string, i: var int): char =
  ## The character a backslash at `s[i]` stands for; advances `i` past the escape.
  if i + 1 >= s.len: refuse("a trailing backslash at offset " & $i)
  let e = s[i + 1]
  if e == 'x':
    let h = hexByte(s, i + 2)
    if h < 0: refuse("the escape \\x at offset " & $i & " is not followed by two hex digits")
    i += 4
    return char(h)
  if e in EscapablePunctuation:
    i += 2
    return e
  refuse("the escape \\" & $e & " at offset " & $i &
    " (only escaped punctuation and \\xHH are portable)")

proc parseClass(s: string, i: var int): Rx =
  ## A bracket class starting at `s[i] == '['`; advances `i` past its `]`.
  inc i
  var negated = false
  if i < s.len and s[i] == '^':
    negated = true
    inc i
  if i < s.len and s[i] == ']':
    refuse("a class at offset " & $(i - 1) & " that is empty or opens with ']'")
  var chars: set[char] = {}
  proc member(s: string, i: var int): char =
    if s[i] == '\\': return parseEscape(s, i)
    if s[i] == '[': refuse("an unescaped '[' inside a class at offset " & $i)
    result = s[i]
    inc i
  while true:
    if i >= s.len: refuse("an unterminated class")
    if s[i] == ']':
      inc i
      break
    let a = member(s, i)
    if i + 1 < s.len and s[i] == '-' and s[i + 1] != ']':
      inc i
      let b = member(s, i)
      if b < a: refuse("a class range out of order before offset " & $i)
      for c in a .. b: chars.incl c
    else:
      chars.incl a
  if negated: chars = {'\0' .. '\255'} - chars
  Rx(kind: rxClass, chars: chars)

proc parseAlternatives(s: string, i: var int, depth: int): seq[seq[Rx]]

proc parseAtom(s: string, i: var int, depth: int): Rx =
  let c = s[i]
  case c
  of '(':
    if i + 1 < s.len and s[i + 1] == '?':
      if i + 2 < s.len and s[i + 2] == ':': i += 3
      else: refuse("a group modifier at offset " & $i & " (only \"(?:\" is portable)")
    else:
      inc i
    let alts = parseAlternatives(s, i, depth + 1)
    if i >= s.len or s[i] != ')': refuse("an unclosed group")
    inc i
    Rx(kind: rxGroup, alts: alts)
  of '[': parseClass(s, i)
  of '.':
    inc i
    Rx(kind: rxAny)
  of '^':
    inc i
    Rx(kind: rxStart)
  of '$':
    inc i
    Rx(kind: rxEnd)
  of '\\': Rx(kind: rxChar, ch: parseEscape(s, i))
  of ')': refuse("an unmatched ')' at offset " & $i)
  of '*', '+', '?', '{', '}', ']':
    refuse("a '" & $c & "' with nothing to repeat or unescaped, at offset " & $i)
  else:
    inc i
    Rx(kind: rxChar, ch: c)

proc parseCount(s: string, i: var int): int =
  var digits = ""
  while i < s.len and s[i] in Digits:
    digits.add s[i]
    inc i
  if digits.len == 0 or digits.len > 4: refuse("a repetition count at offset " & $i)
  parseInt(digits)

proc parseQuantified(s: string, i: var int, depth: int): Rx =
  result = parseAtom(s, i, depth)
  if i >= s.len: return
  var lo, hi = -2
  case s[i]
  of '*': lo = 0; hi = -1; inc i
  of '+': lo = 1; hi = -1; inc i
  of '?': lo = 0; hi = 1; inc i
  of '{':
    inc i
    lo = parseCount(s, i)
    hi = lo
    if i < s.len and s[i] == ',':
      inc i
      hi = (if i < s.len and s[i] == '}': -1 else: parseCount(s, i))
    if i >= s.len or s[i] != '}': refuse("an unterminated repetition at offset " & $i)
    inc i
    if hi >= 0 and hi < lo: refuse("a repetition whose maximum is below its minimum")
  else: return
  if result.kind in {rxStart, rxEnd}: refuse("a quantified anchor")
  if i < s.len and s[i] == '?': inc i     # lazy: whether a match exists is unchanged
  if i < s.len and s[i] in {'*', '+', '?', '{'}:
    refuse("a repeated quantifier at offset " & $i)
  result = Rx(kind: rxRepeat, inner: result, lo: lo, hi: hi)

proc parseAlternatives(s: string, i: var int, depth: int): seq[seq[Rx]] =
  if depth > 32: refuse("groups nested too deeply")
  var cur: seq[Rx]
  while i < s.len and s[i] != ')':
    if s[i] == '|':
      result.add cur
      cur = @[]
      inc i
    else:
      cur.add parseQuantified(s, i, depth)
  result.add cur

proc compileRegex(regex: string): seq[seq[Rx]] =
  var i = 0
  result = parseAlternatives(regex, i, 0)
  if i < regex.len: refuse("an unmatched ')' at offset " & $i)

proc neededChars(alts: seq[seq[Rx]]): set[char] =
  ## The characters that a text must hold for any of `alts` to match in it: those that every
  ## alternative spells out itself. Anything less plain than one spelled character (a class, a
  ## repetition that may be left out) adds nothing, so a text without one of these cannot match.
  result = {'\0' .. '\255'}
  for alt in alts:
    var here: set[char]
    for n in alt:
      case n.kind
      of rxChar: here.incl n.ch
      of rxGroup: here = here + neededChars(n.alts)
      of rxRepeat:
        if n.lo > 0: here = here + neededChars(@[@[n.inner]])
      of rxAny, rxClass, rxStart, rxEnd: discard
    result = result * here

# ── The matcher: backtracking over the parsed expression, by continuation. Each
# step either consumes one byte or asserts a position, so it terminates; the
# patterns are short, and a text is searched from every start position.

type Cont = proc (pos: int): bool {.closure.}

proc matchSeq(t: string, nodes: seq[Rx], k: int, pos: int, cont: Cont): bool
proc matchNode(t: string, n: Rx, pos: int, cont: Cont): bool =
  case n.kind
  of rxChar: pos < t.len and t[pos] == n.ch and cont(pos + 1)
  of rxAny: pos < t.len and t[pos] notin {'\n', '\r'} and cont(pos + 1)
  of rxClass: pos < t.len and t[pos] in n.chars and cont(pos + 1)
  of rxStart: pos == 0 and cont(pos)
  of rxEnd: pos == t.len and cont(pos)
  of rxGroup:
    for alt in n.alts:
      if matchSeq(t, alt, 0, pos, cont): return true
    false
  of rxRepeat:
    proc rep(count, at: int): bool =
      # Greedy: one more repetition first (only if it advanced), then stop.
      if n.hi < 0 or count < n.hi:
        let more = matchNode(t, n.inner, at, proc (p: int): bool =
          p > at and rep(count + 1, p))
        if more: return true
      count >= n.lo and cont(at)
    rep(0, pos)

proc matchSeq(t: string, nodes: seq[Rx], k: int, pos: int, cont: Cont): bool =
  if k == nodes.len: return cont(pos)
  matchNode(t, nodes[k], pos, proc (p: int): bool = matchSeq(t, nodes, k + 1, p, cont))

proc matches*(p: PrivatePathPattern, text: string): bool =
  ## Whether the pattern occurs anywhere in `text`.
  let done: Cont = proc (pos: int): bool = true
  for start in 0 .. text.len:
    for alt in p.prog:
      if matchSeq(text, alt, 0, start, done): return true
  false

when defined(btCountPatternSearches):
  var patternSearches* {.threadvar.}: int
    ## How many texts were searched so far. For the tests, which define the switch.

proc firstMatching*(ps: PrivatePathPatterns, text: string): string =
  ## The name of the first pattern, in file order, that `text` holds; `""` when none.
  when defined(btCountPatternSearches): inc patternSearches
  var held: set[char]
  for c in text: held.incl c
  for p in ps.patterns:
    if p.needs <= held and p.matches(text): return p.name
  ""

proc parsePrivatePathPatterns*(bytes, at: string): tuple[patterns: PrivatePathPatterns,
                                                          why: string] =
  ## The patterns of a file's `bytes` (`at` names it in a refusal), or why the file
  ## is refused.
  var doc: JsonNode
  try: doc = parseJson(bytes)
  except CatchableError as e:
    return (PrivatePathPatterns(), at & " does not parse as JSON (" & e.msg & ")")
  if doc.kind != JObject: return (PrivatePathPatterns(), at & " is not a JSON object")
  if doc{"format"}.getStr != PrivatePathPatternsFormat:
    return (PrivatePathPatterns(), at & " states format " & $(doc{"format"}) & ", not " &
      PrivatePathPatternsFormat)
  let list = doc{"patterns"}
  if list == nil or list.kind != JArray or list.len == 0:
    return (PrivatePathPatterns(), at & " lists no patterns")
  var res = PrivatePathPatterns(digest: sha256Hex(bytes))
  for i, p in list.getElems:
    let where = at & " patterns[" & $i & "]"
    if p.kind != JObject: return (PrivatePathPatterns(), where & " is not an object")
    for k in ["name", "regex", "description"]:
      if p{k} == nil or p{k}.kind != JString or p{k}.getStr.strip.len == 0:
        return (PrivatePathPatterns(), where & " has no " & k)
    let name = p["name"].getStr
    for q in res.patterns:
      if q.name == name: return (PrivatePathPatterns(), where & " repeats the name " & name)
    var pat = PrivatePathPattern(name: name, regex: p["regex"].getStr,
                                 description: p["description"].getStr)
    try: pat.prog = compileRegex(pat.regex)
    except RegexSubsetError as e:
      return (PrivatePathPatterns(), where & " (" & name & ") leaves the portable subset: " & e.msg)
    pat.needs = neededChars(pat.prog)
    if pat.matches(""): return (PrivatePathPatterns(), where & " (" & name & ") matches the empty text")
    res.patterns.add pat
  (res, "")

proc loadPrivatePathPatterns*(path: string): tuple[patterns: PrivatePathPatterns,
                                                   why: string] =
  ## `parsePrivatePathPatterns` over the file at `path`, read now.
  var bytes = ""
  try: bytes = readFile(path)
  except CatchableError as e:
    return (PrivatePathPatterns(), path & " cannot be read (" & e.msg & ")")
  parsePrivatePathPatterns(bytes, path)
