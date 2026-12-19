## chain/source_display.nim — whether a resolved artifact's source may be shown.
##
## A resolved contract artifact is checked against the chain's record of its
## class: its bytecode, its artifact hash and its class id. Until a rebuild can tie
## its source text and debug information to
## the code (Source-Resolution.md §4.0, §4.4), this pipeline shows them only for an
## artifact that is a release of a known package at one exact version, and shows
## every other class at the bytecode level.
##
## Which packages, and which captures the rule applies to, is DATA:
## `tools/chain/source-display.json`, read at compile time, so a malformed table fails
## the build. The ingest (`chain/ingest.nim`) and the validator (`validator.nim`) both
## ask this module, so the producer and the check cannot come to disagree.

import std/[json, strutils]

const sourceDisplayJson = staticRead("../../../tools/chain/source-display.json")

proc readTable(): tuple[recorders, prefixes: seq[string]] =
  let doc = parseJson(sourceDisplayJson)
  if doc{"format"}.getStr != "blocktracer/source-display@1":
    raise newException(ValueError,
      "tools/chain/source-display.json states no `blocktracer/source-display@1` format")
  let recs = doc{"recorders"}
  let pkgs = doc{"packages"}
  if recs == nil or recs.kind != JArray or recs.len == 0 or
     pkgs == nil or pkgs.kind != JArray or pkgs.len == 0:
    raise newException(ValueError,
      "tools/chain/source-display.json must list at least one recorder and one package; " &
      "an empty list would make the rule judge nothing")
  for r in recs: result.recorders.add r.getStr
  for p in pkgs:
    let prefix = p{"prefix"}.getStr
    if prefix.len == 0 or not prefix.endsWith("@"):
      raise newException(ValueError,
        "tools/chain/source-display.json: a package prefix must end at the `@` before " &
        "the version")
    result.prefixes.add prefix

const SourceDisplayTable = readTable()

const SyntheticFixtureProvider* = "demo-vendored"
  ## The provider `demo/generator.nim` writes on the bundles of the synthetic demo
  ## chain, whose sources are the fixture programs it compiled itself. The validator
  ## exempts a bundle from the rule only when its generation declares itself synthetic
  ## AND the bundle names exactly this provider, so a generation's own declaration is
  ## never enough to publish another provider's source.

proc sourceDisplayApplies*(recorderId: string): bool =
  ## Whether the rule judges the bundles of a capture made by this recorder.
  recorderId in SourceDisplayTable.recorders

proc isExactVersion*(v: string): bool =
  ## A full semantic version, <https://semver.org/#backusnaur-form-grammar>:
  ## `MAJOR.MINOR.PATCH`, each a number with no leading zero, then an optional
  ## `-pre.release` and an optional `+build`, each made of dot-separated
  ## `[0-9A-Za-z-]` identifiers. Anything else — a range (`^`, `~`, `>=`, `||`), a
  ## wildcard (`x`, `*`), a tag (`latest`) or an empty string — is not one version.
  var core = v
  var rest = ""
  let cut = v.find({'-', '+'})
  if cut >= 0:
    core = v[0 ..< cut]
    rest = v[cut .. ^1]
  let parts = core.split('.')
  if parts.len != 3: return false
  for p in parts:
    if p.len == 0 or not p.allCharsInSet(Digits): return false
    if p.len > 1 and p[0] == '0': return false
  if rest.len == 0: return true
  var pre = ""
  var build = ""
  if rest[0] == '-':
    let plus = rest.find('+')
    if plus >= 0:
      pre = rest[1 ..< plus]
      build = rest[plus + 1 .. ^1]
      if build.len == 0: return false
    else:
      pre = rest[1 .. ^1]
    if pre.len == 0: return false
  else:
    build = rest[1 .. ^1]
    if build.len == 0: return false
  for section in [pre, build]:
    if section.len == 0: continue
    for ident in section.split('.'):
      if ident.len == 0 or not ident.allCharsInSet(Letters + Digits + {'-'}): return false
  # A numeric pre-release identifier has no leading zero either (semver item 9).
  if pre.len > 0:
    for ident in pre.split('.'):
      if ident.len > 1 and ident.allCharsInSet(Digits) and ident[0] == '0': return false
  true

proc isContractName(s: string): bool =
  ## The optional contract name after the version: one identifier,
  ## `[A-Za-z_][A-Za-z0-9_]*`, and nothing else, so the suffix can carry no second
  ## version, no separator and no whitespace.
  s.len > 0 and s[0] in Letters + {'_'} and s.allCharsInSet(Letters + Digits + {'_'})

proc sourceDisplayAdmits*(provider: string): bool =
  ## Whether a resolved artifact from `provider` may have its source shown.
  ##
  ## `provider` is the resolver's provenance string, e.g.
  ## `npm:<package>@5.3.0-nightly.20260819 FeeJuice`: a listed package prefix, one
  ## exact version, then optionally one space and the contract's name (one
  ## identifier, `isContractName`).
  for prefix in SourceDisplayTable.prefixes:
    if not provider.startsWith(prefix): continue
    let tail = provider[prefix.len .. ^1]
    let sp = tail.find(' ')
    let version = (if sp >= 0: tail[0 ..< sp] else: tail)
    if sp >= 0 and not isContractName(tail[sp + 1 .. ^1]): return false
    return isExactVersion(version)
  false
