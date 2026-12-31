## THE JUDGE OF `verify/container_scan`: its judgement as it was when it matched the private-path
## patterns against every text it met, kept word for word (its comments are in the module).
## `tscanonce.nim` holds the module to it: the same findings, in the same order. Don't make it faster.

import std/[importutils, json, sets, strutils, tables]
import ../src/blocktracer/verify/container_scan {.all.}
import ../src/blocktracer/verify/private_paths {.all.}
import ../src/blocktracer/verify/upstream_paths
import ../src/blocktracer/chain/source_display
import codetracer_ctfs/compact
import codetracer_trace_types

privateAccess(Rx)
privateAccess(PrivatePathPattern)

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
  let done: Cont = proc (pos: int): bool = true
  for start in 0 .. text.len:
    for alt in p.prog:
      if matchSeq(text, alt, 0, start, done): return true
  false

proc firstMatching*(ps: PrivatePathPatterns, text: string): string =
  for p in ps.patterns:
    if p.matches(text): return p.name
  ""

proc privatePathShape*(text: string, patterns: PrivatePathPatterns): string =
  let name = patterns.firstMatching(text)
  if name.len > 0: "pattern " & name else: ""

proc rawStrings*(payload: openArray[byte], minLen = MinRawStringLen): seq[string] =
  for (_, s) in rawRunsAt(payload, minLen):
    if s notin result: result.add s

proc privatePathFindings*(f: ContainerFacts, patterns: PrivatePathPatterns,
                          allow: UpstreamAllowlist): seq[ScanFinding] =
  var hit = initHashSet[string]()   # member stems a non-excusable finding covers
  proc judge(member: string, stems: openArray[string],
             texts: openArray[tuple[at, text: string]], acc: var seq[ScanFinding]) =
    var count = 0
    var first = ""
    for t in texts:
      let shape = privatePathShape(t.text, patterns)
      if shape.len > 0:
        inc count
        if first.len == 0: first = t.at & " (" & shape & ")"
    if count > 0:
      acc.add ScanFinding(member: member, what: $count &
        " private-path-shaped text(s), first: " & first)
      for s in stems: hit.incl s
  var t: seq[tuple[at, text: string]]
  for i, x in f.functions: t.add ("function " & $i, x)
  judge("funcs", ["funcs"], t, result)
  t.setLen 0
  var listed: seq[tuple[id: int, entries: seq[string], shape: string]]
  for i, x in f.paths:
    let entries = allow.allowEntriesFor(x)
    if entries.len > 0:
      let shape = privatePathShape(x, patterns)
      if shape.len > 0: listed.add (i, entries, shape)
    else:
      t.add ("path " & $i, x)
  judge("paths", ["paths"], t, result)
  for l in listed:
    result.add ScanFinding(member: "paths", what: "path " & $l.id &
      " is an allow-listed upstream path (" & l.shape & ")", excuse: l.entries,
      excuseGroups: @[l.entries])
  t.setLen 0
  for i, x in f.varnames: t.add ("variable name " & $i, x)
  judge("varnames", ["varnames"], t, result)
  t.setLen 0
  for i, x in f.types: t.add ("type " & $i, x)
  judge("types", ["types"], t, result)
  t.setLen 0
  for i, x in f.events: t.add ("I/O event " & $i, x)
  judge("events", ["events"], t, result)
  t.setLen 0
  for x in f.sourceViewTexts: t.add ("the source view of path " & $x.pathId, x.text)
  judge("source-views", ["srcviews"], t, result)
  t.setLen 0
  for x in f.valueTexts: t.add (x.at, x.text)
  # Values are stored in the value stream, call arguments in the call stream and a
  # raised exception's message in the exec stream.
  judge("values", ["values", "calls", "steps"], t, result)
  t.setLen 0
  for x in f.metaTexts: t.add (x.at, x.text)
  judge("meta", ["meta"], t, result)
  # The stored bytes.
  for m in f.rawMembers:
    let stem = m.name.split('.')[0]
    if stem in hit: continue
    var shape = ""
    var excuse: seq[string]
    var groups: seq[seq[string]]
    if m.name == "paths.dat":
      for (offset, run) in rawRunsAt(m.payload):
        var rest = run
        var used: seq[seq[string]]
        for (first, last) in f.pathTextRanges:
          let a = first - offset
          let b = last - offset
          if first < 0 or a < 0 or b > run.len or b <= a: continue
          let entries = allow.allowEntriesFor(run[a ..< b])
          if entries.len == 0: continue
          if entries notin used: used.add entries
          # NULs keep every other byte where it was; no pattern continues through one.
          for k in a ..< b: rest[k] = '\0'
        # What is left is judged first, so bytes an excused range only abutted (a
        # text that starts where an entry ends) are judged as starting there.
        let left = privatePathShape(rest, patterns)
        if left.len > 0:
          shape = left
          excuse.setLen 0
          groups.setLen 0
          break
        if used.len > 0:
          let whole = privatePathShape(run, patterns)
          if whole.len > 0:
            if shape.len == 0: shape = whole
            for g in used:
              if g notin groups: groups.add g
              for e in g:
                if e notin excuse: excuse.add e
    else:
      for s in rawStrings(m.payload):
        let x = privatePathShape(s, patterns)
        if x.len > 0:
          shape = x
          break
    if shape.len > 0:
      result.add ScanFinding(member: m.name, what: "stored bytes hold a " &
        "private-path-shaped text (" & shape & ")", excuse: excuse,
        excuseGroups: groups)

proc withheldDebugFindings*(f: ContainerFacts, s: ScanSubject): seq[ScanFinding] =
  for k, c in f.calls:
    if c.address.len > 0 and c.address.toLowerAscii notin s.classOfAddress:
      result.add ScanFinding(member: "calls", what: "call " & $k & " ('" & c.function &
        "') runs at address " & c.address & ", which the transaction maps to no class")
  if s.withheld.len == 0 and s.shown.len > 0: return
  let own = recorderOwnPath(s.recorderId, s.txHash)
  proc isOwn(p: string): bool = own.len > 0 and p.toLowerAscii == own
  proc classShown(cls: string): bool = cls.len > 0 and cls in s.shown
  var spans: seq[FrameSpan]
  var shownFunctions = initHashSet[string]()
  var badFunctions: seq[string]
  for c in f.calls:
    let cls = s.classOfAddress.getOrDefault(c.address.toLowerAscii)
    spans.add FrameSpan(step: int(c.entryStep), endStep: int(c.exitStep) + 1,
                        depth: c.depth, address: c.address)
    if classShown(cls):
      shownFunctions.incl c.function
    elif not isRecorderFrameName(c.function) and c.function notin badFunctions:
      badFunctions.add c.function
  for name in badFunctions:
    result.add ScanFinding(member: "funcs", what: "a call of a class shown at the " &
      "bytecode level is named '" & name & "'")
  for name in f.functions:
    if not isRecorderFrameName(name) and name notin shownFunctions and
       name notin badFunctions:
      result.add ScanFinding(member: "funcs", what: "the function table names '" &
        name & "', and no call of a shown class uses it")
  let stepClass = stepClasses(spans, f.stepPath.len, s.classOfAddress)
  var justified = initHashSet[int]()
  var badSteps = 0
  var firstBad = -1
  for i, p in f.stepPath:
    if p < 0: continue
    if classShown(stepClass[i]): justified.incl p
    elif not isOwn(f.paths[p]):
      inc badSteps
      if firstBad < 0: firstBad = i
  if badSteps > 0:
    result.add ScanFinding(member: "steps", what: $badSteps & " step(s) of a class " &
      "shown at the bytecode level are positioned in a source file, first step " &
      $firstBad & " in '" & f.paths[f.stepPath[firstBad]] & "'")
  for p, path in f.paths:
    if isOwn(path) or p in justified: continue
    result.add ScanFinding(member: "paths", what: "the path table names '" & path &
      "', and no step of a shown class runs in it")
  for p in f.lineTablePaths:
    if p < f.paths.len and not isOwn(f.paths[p]) and p notin justified:
      result.add ScanFinding(member: "line-lengths", what: "'" & f.paths[p] &
        "' carries a per-line length table, and no step of a shown class runs in it")
  for p in f.sourceViewPaths:
    if p >= f.paths.len or (not isOwn(f.paths[p]) and p notin justified):
      result.add ScanFinding(member: "source-views", what: "a source view carries " &
        "text for path " & $p & ", and no step of a shown class runs in it")
  for p in f.stepMapPaths:
    if p >= f.paths.len or (not isOwn(f.paths[p]) and p notin justified):
      result.add ScanFinding(member: "step-map", what: "the step map lists lines of " &
        "path " & $p & ", and no step of a shown class runs in it")
  # The references: the withheld classes' debug data, as events and values are
  # matched against it — what the caller knows from their source bundles, and what
  # this container names for no shown class (the same paths, function names and
  # source views judged above).
  var refPaths = s.references.paths
  var refNames = s.references.names
  var refLines = initHashSet[string]()
  for l in s.references.sourceLines: refLines.incl l
  for p, path in f.paths:
    if path.len > 0 and not isOwn(path) and p notin justified and path notin refPaths:
      refPaths.add path
  for name in f.functions:
    if not isRecorderFrameName(name) and name notin shownFunctions and name notin refNames:
      refNames.add name
  for name in badFunctions:
    if name notin refNames: refNames.add name
  for (p, t) in f.sourceViewTexts:
    if p >= f.paths.len or (not isOwn(f.paths[p]) and p notin justified):
      for l in sourceLinesOf(t): refLines.incl l
  # I/O events: the provenance records. A withheld class's record names only its
  # address, its rung and the words `binding` and `admitted=no` (Source-Resolution
  # §4.4), so a record that names a withheld address beside a source-level rung, an
  # artifact or an admission fails; so does any event that names a withheld path or
  # function name (the references), and, when no executed class is shown, one that
  # counts Noir frames.
  # `artifact=NONE-PROVED` is the bytecode-level record and is not debug data.
  var withheldAddrs: seq[string]
  for a, cls in s.classOfAddress:
    if cls in s.withheld: withheldAddrs.add a.toLowerAscii
  for k, ev in f.events:
    let low = ev.toLowerAscii
    var bad = ""
    for seg in low.split("||"):
      for a in withheldAddrs:
        if a in seg:
          for marker in ["rung=1", "rung=2", "admitted=yes"]:
            if marker in seg:
              bad = "it states '" & marker & "' for withheld address " & a
              break
          # `artifact=NONE-…` says no artifact was proved; any other value names one.
          let at = seg.find("artifact=")
          if bad.len == 0 and at >= 0 and
             not seg[at + "artifact=".len .. ^1].startsWith("none"):
            bad = "it names an artifact for withheld address " & a
        if bad.len > 0: break
      if bad.len > 0: break
    if bad.len == 0:
      for path in refPaths:
        if path in ev:
          bad = "it names the path '" & path & "'"
          break
    if bad.len == 0:
      for name in refNames:
        if containsToken(ev, name):
          bad = "it names the function '" & name & "'"
          break
    if bad.len == 0 and s.shown.len == 0:
      for key in ["noirframes=", "noirfunctions="]:
        let at = low.find(key)
        if at >= 0:
          var j = at + key.len
          var digits = ""
          while j < low.len and low[j] in Digits:
            digits.add low[j]
            inc j
          if digits.len > 0 and digits.strip(trailing = false, chars = {'0'}).len > 0:
            bad = "it counts " & key & digits & " with no class shown"
            break
    if bad.len > 0:
      result.add ScanFinding(member: "events", what: "I/O event " & $k & ": " & bad)
  # Variable values. A value belongs to the class of the step its record is (a
  # call's argument, return value and exception to the call's own class), and is
  # judged unless that class is shown. Its text is matched against the references
  # built above; the variable it is the value of is judged below.
  proc ownerClass(record, call: int): string =
    if call >= 0 and call < f.calls.len:
      let c = f.calls[call]
      result = s.classOfAddress.getOrDefault(c.address.toLowerAscii)
      if result.len == 0 and int(c.entryStep) < stepClass.len:
        result = stepClass[int(c.entryStep)]
    elif record >= 0 and record < stepClass.len:
      result = stepClass[record]
  var counts: array[4, int]
  var firsts: array[4, string]
  proc note(kind: int, what: string) =
    inc counts[kind]
    if firsts[kind].len == 0: firsts[kind] = what
  for vt in f.valueTexts:
    if classShown(ownerClass(vt.record, vt.call)): continue
    let shape = privatePathShape(vt.text, s.privatePaths)
    if shape.len > 0:
      note(0, vt.at & " holds a private-path-shaped text (" & shape & ")")
    for p in refPaths:
      if p in vt.text:
        note(1, vt.at & " names the path '" & p & "'")
        break
    for name in refNames:
      if containsToken(vt.text, name):
        note(2, vt.at & " names the function '" & name & "'")
        break
    if refLines.len > 0:
      for l in sourceLinesOf(vt.text):
        if l in refLines:
          note(3, vt.at & " holds the source line '" &
            (if l.len > 60: l[0 ..< 60] & "…" else: l) & "'")
          break
  for kind, what in ["private-path-shaped value(s)", "value(s) naming a withheld path",
                     "value(s) naming a withheld function", "value(s) holding a withheld source line"]:
    if counts[kind] > 0:
      result.add ScanFinding(member: "values", what: $counts[kind] & " " & what &
        " of a class shown at the bytecode level, first: " & firsts[kind])
  # Variables and call arguments (Source-Resolution §4.4; the same definition the
  # live-frame gate applies to a class it leaves ungated): a variable or argument
  # that is not a recorder register (`source_display.isRecorderRegisterName`) came
  # from debug information, so its presence in a step or call of a withheld class
  # fails, whatever its value. The variable-name and type tables are judged like
  # the function table: an entry no register and no value of a shown class uses
  # fails.
  var usedVarnames = initHashSet[int]()
  var usedTypes = initHashSet[uint64]()
  var varCount = 0
  var firstVar = ""
  for u in f.valueUses:
    let name = (if u.varnameId >= 0 and u.varnameId < f.varnames.len: f.varnames[u.varnameId]
                else: "")
    let register = u.varnameId >= 0 and isRecorderRegisterName(s.recorderId, name)
    if register or classShown(ownerClass(u.record, u.call)):
      if u.varnameId >= 0: usedVarnames.incl u.varnameId
      for t in u.typeIds: usedTypes.incl t
    elif u.varnameId >= 0:
      inc varCount
      if firstVar.len == 0:
        firstVar = u.at & " is the variable '" & name & "'"
  if varCount > 0:
    result.add ScanFinding(member: "variables", what: $varCount & " variable(s) or " &
      "argument(s) that are not recorder registers, of a class shown at the bytecode " &
      "level, first: " & firstVar)
  for i, name in f.varnames:
    if i notin usedVarnames and not isRecorderRegisterName(s.recorderId, name):
      result.add ScanFinding(member: "varnames", what: "the variable-name table names '" &
        name & "', and no register or value of a shown class uses it")
  for i, name in f.types:
    # Type id 0 is the trace format's reserved `None` type (`NoneTypeId`), the type
    # of an absent value, which a recording carries whatever its classes.
    if uint64(i) == uint64(NoneTypeId) and name == "None": continue
    if uint64(i) notin usedTypes:
      result.add ScanFinding(member: "types", what: "the type table names '" & name &
        "', and no register or value of a shown class uses it")
