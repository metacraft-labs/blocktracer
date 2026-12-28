#!/usr/bin/env node
// identifier-encoding-selftest.mjs — the JavaScript half of the registry's
// identifier-encoding declaration, and the proof that the two halves agree.
//
//   node tools/chain/identifier-encoding-selftest.mjs
//
// ── WHY THIS EXISTS, GIVEN THAT NO JAVASCRIPT READS THE DECLARATION ───────────────────
//
// `tools/chain/identifier-encodings.json` is the closed set of encodings a chain's
// identifiers may be declared in (Configuration.md §2.1, §2.2; the members come from
// Search-And-Routing.md §2's shape table) AND, per member, the two rules that declaration
// implies: `shardKey`, where a path segment's payload starts, and `case`, how case is
// handled. `src/blocktracer/contract/identifier_encoding.nim` reads it with `staticRead` at
// compile time, so the Nim half fails the BUILD if the file is missing, malformed, of a
// format it does not know, or carries a member missing either rule.
//
// The JavaScript half has no such backstop, and that asymmetry is the whole reason this
// file is here. A shared file whose JavaScript side nothing ever opens is a shared file that
// will drift on the JavaScript side undetected, and the drift would not surface until a
// consumer arrives. So the JavaScript read happens NOW, as a test.
//
// It is a TEST AND NOT A CONSUMER, and that is now a settled state rather than a pending
// one. Derivation and case handling are Nim, compiled to both C and the JS backend from one
// source, so the browser needs no JavaScript reader. The capture tooling was the one site
// that looked like it would need one — it open-coded the hex shard rule at three sites —
// and it does not: it ENUMERATES the published shard directories instead of recomputing
// them, which needs no reader of this set at all. What is left is the §5 hash index's
// hex-pair parser, which is Nim, is a published self-describing wire format, and is a
// migration plus a compatibility window (Publishing-And-Caching.md §6.1, §6.2).
//
// ── AND THE BOUNDARY RULE, WHICH WAS ALSO WRITTEN TWICE ───────────────────────────────
//
// The extensions, the pruned directories, the floors and the allowlists this file's
// boundary arms sweep with were spelled out here AND in `tests/tidentifierencoding.nim`,
// and nothing compared the copies — they agreed because two independently-maintained lists
// happened to. They now live in `tools/chain/identifier-encoding-boundary.json`, which both
// halves read, and this file additionally answers `--emit-population` so the Nim half can
// require the two SWEPT POPULATIONS to be identical. See that file's header for why a
// shared rule alone would not have caught the one divergence this pair has had.
//
// ── WHAT IT CHECKS THAT THE NIM SUITE CANNOT ──────────────────────────────────────────
//
// `tests/tidentifierencoding.nim` owns everything behavioural: the producers' round trip,
// the closed-set refusal, and §2.2's additive rule with its controls. What it cannot do is
// check that the OTHER language's view of the shared file is the same one — a Nim suite
// comparing the Nim reader to the file it was compiled from is a closed loop. So this file
// parses the shared file with JavaScript's own parser and checks the Nim source's
// expectations against it as text.
//
// ── EVERY VALIDATION ARM HAS A MUTATION THAT REDDENS IT ────────────────────────────────
//
// Verification-Harness-Traps §4: a check never observed refusing is indistinguishable from
// `return true`. The structural rules are a pure function of the parsed document, so each
// one is driven over the real document (expecting silence) AND over a deep copy mutated in
// exactly one way (expecting that rule and no other).
//
// OFFLINE AND TOOLCHAIN-FREE — plain node reading files in this repository, no network, no
// Nim, no temporary state — which is what qualifies it for `chain-selftest`.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
const SHARED = join(HERE, 'identifier-encodings.json');
const BOUNDARY = join(HERE, 'identifier-encoding-boundary.json');
const NIM_READER = join(REPO, 'src', 'blocktracer', 'contract', 'identifier_encoding.nim');
const BOUNDARY_FORMAT = 'blocktracer/identifier-encoding-boundary@1';

let asserted = 0, failed = 0;
const ck = (label, cond) => {
  asserted++;
  if (!cond) { failed++; console.error(`  FAIL  ${label}`); } else console.error(`  ok    ${label}`);
};
/** A mutation arm is only evidence if it REDDENS. */
const bite = (label, cond) => {
  asserted++;
  if (!cond) { failed++; console.error(`  FAIL  MUTATION DID NOT BITE  ${label}`); }
  else console.error(`  bite  ${label}`);
};
const test = (name) => console.error(`\n${name}`);

const raw = readFileSync(SHARED, 'utf8');
const doc = JSON.parse(raw);
const nimSrc = readFileSync(NIM_READER, 'utf8');
const bnd = JSON.parse(readFileSync(BOUNDARY, 'utf8'));

// ── THE BOUNDARY SWEEP, HOISTED, BECAUSE THE NIM HALF ASKS FOR ITS ANSWER ─────────────
//
// The rule — extensions, pruned directories, floors, allowlists, pins — is
// `tools/chain/identifier-encoding-boundary.json`, read by both halves, because it used to
// be spelled out twice and compared to nothing. See that file's header.
//
// AND A SHARED RULE IS NOT ENOUGH. The one divergence this pair has actually had was not a
// disagreement about the rule: both halves already agreed that `dist/` is pruned and
// disagreed about what `dist/` MEANS, in their own sweep code, in two languages — an
// unanchored `contains("dist/")` on the Nim side also matched `redist/`, putting the two
// populations at 102 and 103. Moving the words into a shared file would not have caught it.
//
// So `--emit-population` prints THIS half's swept file list, per top-level directory, as
// JSON on STDOUT — the suite's own output is stderr, so stdout is clean — and
// `tests/tidentifierencoding.nim` runs it and requires the two lists to be identical as
// sets. That compares the two IMPLEMENTATIONS rather than the two configurations.
const gitLines = (args) => {
  const r = spawnSync('git', ['-C', REPO, ...args], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr}`);
  }
  return r.stdout.split('\n').filter((l) => l.length > 0);
};
const inRepo = new Set([...gitLines(['ls-files']),
                        ...gitLines(['ls-files', '--others', '--exclude-standard'])]);
const walk = (rel) => {
  const out = [];
  for (const e of readdirSync(join(REPO, rel), { withFileTypes: true })) {
    if (bnd.skipDirectories.includes(e.name)) continue;
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...walk(child));
    else if (e.isFile()) out.push(child);
  }
  return out;
};
/** Every path under `top` that counts as this repository's source. */
const sweptSource = (top) => {
  const out = [];
  for (const path of walk(top)) {
    if (!bnd.sourceExtensions.some((x) => path.endsWith(x))) continue;
    // Generated and vendored trees are not this repository's source. Anchored at BOTH ends
    // of the segment, or `redist/` matches `dist/` — see the boundary file's header.
    if (bnd.skipDirectories.some((d) => path.includes(`/${d}/`))) continue;
    if (!inRepo.has(path)) continue;
    out.push(path);
  }
  out.sort();
  return out;
};
/** Code lines only, in either language's comment syntax. COUNTED OVER CODE AND NOT OVER
 *  COMMENTS, because a paragraph explaining a defect reads as the defect: this file's own
 *  pins name `slice(2, 6)` and `stripHex` in prose. */
const codeOf = (src) => src.split('\n')
  .filter((l) => {
    const t = l.trim();
    return !(t.startsWith('#') || t.startsWith('//') || t.startsWith('*')
             || t.startsWith('/*'));
  }).join('\n');
const occurrences = (hay, needle) => hay.split(needle).length - 1;

if (process.argv.includes('--emit-population')) {
  const pop = {};
  for (const { top } of bnd.floors) pop[top] = sweptSource(top);
  process.stdout.write(JSON.stringify(pop));
  process.exit(0);
}

// ── The structural rules, as a pure function so a mutation can be run through them ────
//
// These are the SAME rules `parseIdentifierEncodings` raises on, restated here because
// the point is that both languages hold the file to them. A rule enforced on one side
// only is a rule the other side can violate.
const FORMAT = 'blocktracer/identifier-encodings@1';
function problems(d) {
  const out = [];
  if (d?.format !== FORMAT) out.push('format');
  for (const [field, label] of [['kinds', 'kinds'], ['encodings', 'encodings']]) {
    const rows = d?.[field];
    if (!Array.isArray(rows) || rows.length === 0) { out.push(`${label}-empty`); continue; }
    const seen = new Set();
    for (const row of rows) {
      const id = row?.id;
      if (typeof id !== 'string' || id.length === 0) { out.push(`${label}-no-id`); continue; }
      if (seen.has(id)) out.push(`${label}-duplicate`);
      seen.add(id);
      // A bare lowercase token: it is published verbatim — as an object KEY for a kind
      // and as a VALUE for an encoding — and a token that has to be normalised before it
      // can be compared is the drift a closed set exists to stop.
      if (id !== id.toLowerCase() || /\s/.test(id)) out.push(`${label}-not-a-token`);
    }
    const provenance = field === 'kinds' ? 'pathSites' : 'shapeRows';
    for (const row of rows) {
      if (typeof row?.[provenance] !== 'string' || row[provenance].length === 0) {
        out.push(`${label}-no-provenance`);
      }
    }
  }
  // ── THE SHARD RULE, WHICH IS WHAT MAKES A MEMBER MEAN SOMETHING ─────────────────────
  //
  // `src/blocktracer/contract/shards.nim` derives every sharded path segment from these
  // four fields rather than from a table of its own, so a member with no rule is a token a
  // producer could declare and a chain could publish under that the derivation cannot
  // honour. The Nim side fails the BUILD on each of these; they are restated here for the
  // reason the rules above are — a rule enforced on one side only is a rule the other side
  // can violate.
  for (const row of Array.isArray(d?.encodings) ? d.encodings : []) {
    const sk = row?.shardKey;
    if (sk === null || typeof sk !== 'object' || Array.isArray(sk)) {
      out.push('encodings-no-shardkey');
      continue;
    }
    // A pad is exactly one character: the ALPHABET's zero digit. It right-pads an
    // identifier shorter than a shard segment, so none could not widen one and several
    // would overshoot. It is per encoding because `0` is not a digit of base58, of bech32
    // or of base64 — padding with a character the alphabet does not contain would name a
    // shard no identifier could produce.
    if (typeof sk.pad !== 'string' || sk.pad.length !== 1) out.push('encodings-bad-pad');
    // ABSENT IS NOT FALSE. A member that forgot to answer would be refused at every shard
    // site as if its alphabet contained a separator; one that defaulted to true would
    // publish a path segment with a `/` in it.
    if (typeof sk.pathSafe !== 'boolean') out.push('encodings-no-pathsafe');
    // `foldKey` — WHETHER THE SHARD SEGMENT AND THE §5 INDEX'S `.bin` NAME FOLD CASE, which
    // is a narrower question than `case.keyForm` and has a different answer for four
    // members. A shard name is a FILENAME: unfolded, `Ab.bin` and `aB.bin` are ONE file on a
    // case-insensitive filesystem (macOS APFS and Windows NTFS at their defaults), the last
    // writer wins, rc is 0, nothing warns, and the other shard's entries VANISH — the false
    // absence Search-And-Routing.md §5.0a forbids. ABSENT IS NOT FALSE for that reason.
    if (typeof sk.foldKey !== 'boolean') out.push('encodings-no-foldkey');
    for (const f of ['stripPrefix', 'payloadAfterLast']) {
      if (typeof sk[f] !== 'string') out.push('encodings-bad-payload-rule');
    }
    // THE ALPHABET, which is what lets the §5 index REFUSE an identifier it cannot key
    // rather than crash on it. A member with no alphabet admits every string, so the
    // refusal never fires; a repeated digit is an alphabet whose size is not its
    // cardinality; and a pad outside its own alphabet right-pads a short identifier into
    // a shard name no identifier of that encoding could produce — which is the very
    // defect the per-encoding pad was added to prevent, and nothing checked it held.
    if (typeof sk.alphabet !== 'string' || sk.alphabet.length === 0) {
      out.push('encodings-no-alphabet');
    } else {
      if (new Set(sk.alphabet).size !== sk.alphabet.length) {
        out.push('encodings-repeated-alphabet-digit');
      }
      if (typeof sk.pad === 'string' && sk.pad.length === 1
          && !sk.alphabet.includes(sk.pad)) {
        out.push('encodings-pad-outside-alphabet');
      }
    }
  }
  // ── THE SHAPE RULE: HOW A MEMBER IS RECOGNISED FROM A QUERY STRING ALONE ─────────────
  //
  // §5's index has no chain segment, so it keys per SHAPE — which turned §2's shape table
  // from search UX into a derivation site. ABSENT IS NOT EMPTY: an empty list is
  // `decimal`'s deliberate answer (a number is §3's local inference at zero requests), and
  // an absent one is nobody having answered.
  for (const row of Array.isArray(d?.encodings) ? d.encodings : []) {
    if (!Array.isArray(row?.shapes)) { out.push('encodings-no-shapes'); continue; }
    for (const sh of row.shapes) {
      if (typeof sh?.row !== 'string' || sh.row.length === 0) {
        out.push('encodings-shape-no-row');
      }
      // A range that admits nothing is a §2 row this build cannot recognise; one that
      // admits the empty payload would key every query at once.
      if (!Number.isInteger(sh?.minPayload) || !Number.isInteger(sh?.maxPayload)
          || sh.minPayload <= 0 || sh.maxPayload < sh.minPayload) {
        out.push('encodings-shape-bad-range');
      }
      if (!Array.isArray(sh?.prefixes)) out.push('encodings-shape-bad-prefixes');
      else if (sh.prefixes.some((x) => typeof x !== 'string' || x.length === 0)) {
        // An empty prefix matches everything, which an empty prefix LIST already says.
        out.push('encodings-shape-empty-prefix');
      }
      // `suffixes` — ABSENT IS NOT EMPTY, for `pathSafe`'s reason one level down. It exists
      // for exactly one distinction and the distinction is a DECODE LENGTH: 44 base64
      // characters with one `=` are 32 bytes (a digest) and 44 unpadded are 33, and a length
      // band cannot tell them apart. A row that forgot to answer would admit both.
      if (!Array.isArray(sh?.suffixes)) out.push('encodings-shape-bad-suffixes');
      else if (sh.suffixes.some((x) => typeof x !== 'string' || x.length === 0)) {
        out.push('encodings-shape-empty-suffix');
      } else if (sh.suffixes.some(
          (x) => Number.isInteger(sh.maxPayload) && x.length > sh.maxPayload)) {
        // A required suffix longer than the row's own maximum payload admits nothing.
        out.push('encodings-shape-unsatisfiable-suffix');
      }
    }
  }
  // ── THE CASE RULE, WHICH IS A DIFFERENT QUESTION FROM WHERE THE PAYLOAD STARTS ───────
  //
  // One normalisation applied to every encoding is the silently-wrong outcome this rule
  // exists to prevent: lowercasing is the right KEY for hex and DESTROYS base58 and
  // base64url, which are case-significant; bech32 requires a UNIFORM case rather than an
  // arbitrary one; and an EIP-55 hex address carries its checksum IN ITS CASE, so its
  // display form and its key form are two different strings. The Nim side fails the BUILD
  // on each of these; they are restated here because a rule enforced on one side only is a
  // rule the other side can violate.
  for (const row of Array.isArray(d?.encodings) ? d.encodings : []) {
    const cs = row?.case;
    if (cs === null || typeof cs !== 'object' || Array.isArray(cs)) {
      out.push('encodings-no-case');
      continue;
    }
    // ABSENT IS NOT FALSE, for `significant`'s own reason: a member that forgot to answer
    // would be folded as if two spellings were one identifier, which for base58 does not
    // normalise an identifier — it names a different one.
    if (typeof cs.significant !== 'boolean') out.push('encodings-no-significance');
    if (!['lower', 'preserve'].includes(cs.keyForm)) out.push('encodings-bad-keyform');
    if (!['preserve', 'key'].includes(cs.displayForm)) out.push('encodings-bad-displayform');
    // THE TWO CROSS-FIELD RULES, which are the point of splitting the fields. Each field is
    // answerable on its own; the PAIR is what can be wrong.
    if (cs.significant === true && cs.keyForm !== 'preserve') {
      // A fold on a case-significant alphabet is not a normalisation.
      out.push('encodings-folds-a-significant-alphabet');
    }
    if (cs.displayForm === 'key' && cs.keyForm === 'preserve') {
      // "the display form is the key form" beside a key form that preserves says nothing.
      out.push('encodings-vacuous-displayform');
    }
    // AND THE SHARD FOLD'S TWO-SIDED RULE, checked here because it needs `keyForm` and the
    // ALPHABET together and a check written before its premises cannot fire. A member that
    // has already folded must not declare a second fold (a field stating a decision with no
    // effect leaves a reader unable to say which one holds the layout); and a member that
    // preserves case must fold the BUCKET exactly when its alphabet contains some letter in
    // both cases, which is precisely when two distinct identifiers can name one file.
    const sk2 = row?.shardKey;
    if (sk2 !== null && typeof sk2 === 'object' && typeof sk2.foldKey === 'boolean') {
      if (cs.keyForm === 'lower' && sk2.foldKey) out.push('encodings-redundant-foldkey');
      if (cs.keyForm === 'preserve' && typeof sk2.alphabet === 'string') {
        const cased = [...sk2.alphabet].some(
          (c) => /[a-z]/.test(c) && sk2.alphabet.includes(c.toUpperCase()));
        if (cased && !sk2.foldKey) out.push('encodings-unfolded-case-significant-shard');
        if (!cased && sk2.foldKey) out.push('encodings-pointless-foldkey');
      }
    }
  }
  return out;
}
const clone = () => JSON.parse(raw);
/** A well-formed shardKey, so a mutation that adds a ROW tests one rule and not two. */
const validRule = () => ({ stripPrefix: '', payloadAfterLast: '', pad: 'x',
                           alphabet: 'xyz', pathSafe: true, foldKey: false });
/** …and a well-formed `shapes`, for `validCase`'s reason: a row added to test the SHAPE of
 *  the set must not also be missing a shape rule. */
const validShapes = () => [{ row: 'a test row', prefixes: [], suffixes: [],
                             minPayload: 1, maxPayload: 8 }];
/** …and a well-formed `case`, for the same reason: a row added to test the SHAPE of the set
 *  must not also be missing a case rule, or the mutation would report two problems and the
 *  `only()` comparison below could not say which rule refused. */
const validCase = () => ({ significant: false, keyForm: 'preserve', displayForm: 'preserve' });

test('the shared file satisfies the rules both halves hold it to');
{
  const p = problems(doc);
  ck(`the real document has no structural problem — [${p.join(', ')}]`, p.length === 0);
  ck(`it declares the format token — ${doc.format}`, doc.format === FORMAT);
  ck('the `_comment` header names the spec sections the members come from',
     JSON.stringify(doc._comment).includes('Search-And-Routing.md §2')
     && JSON.stringify(doc._comment).includes('Configuration.md §2.1'));
  // The header has to say WHAT READS THE MEMBER and WHAT STILL DOES NOT, because the
  // standing defect in this corpus is documentation claiming a consumption that does not
  // exist — and, now that a consumer has arrived, its mirror image: a header still saying
  // "nobody reads this" a release after somebody did.
  const header = JSON.stringify(doc._comment);
  ck('…and states that shard derivation reads the declaration',
     /SHARD DERIVATION READS/.test(header));
  ck('…and names the site that still derives from the string AND the one that stopped',
     header.includes('hashshard.nim') && header.includes('entities.mjs'));
  // THE CASE RULE HAS TO BE IN THE HEADER TOO, and with the EIP-55 reason: a header that
  // described the shard rule and left the case rule to be inferred from eight `case`
  // objects would be the state this step replaced, one file over.
  ck('…and states the case rule, with the display form it exists for',
     /`case`/.test(header) && /EIP-55/.test(header)
     && /keyForm/.test(header) && /displayForm/.test(header));
  ck('…and states the shard-rule contract the four `shardKey` fields implement',
     /stripPrefix/.test(header) && /payloadAfterLast/.test(header)
     && /pathSafe/.test(header));
}

test('the Nim half and the JavaScript half agree about the file they read');
{
  // The token, read out of the Nim source rather than assumed. If the two ever diverge
  // the Nim side fails its own build — but only after somebody rebuilds it, and the
  // producer that would have been rebuilt may not be the one that changed the file.
  const m = /IdentifierEncodingsFormat\* = "([^"]+)"/.exec(nimSrc);
  ck('the Nim reader names its expected format token in one place', m !== null);
  ck(`…and it is the token this file declares — ${m ? m[1] : '(unparsed)'}`,
     m !== null && m[1] === doc.format);
  ck('the Nim reader reads THIS file, by path, at compile time',
     /staticRead\("\.\.\/\.\.\/\.\.\/tools\/chain\/identifier-encodings\.json"\)/.test(nimSrc));
  // AND IT DOES NOT SPELL THE MEMBERS ITSELF. A reader carrying its own copy of the set
  // would make the shared file decoration.
  //
  // OVER CODE AND NOT OVER COMMENTS. The module explains the omitted-kind rule with a
  // `{address: "ss58"}` example in its own prose, and a check that counted that as a second
  // copy of the set would fail the module for documenting itself. Comments have no
  // behaviour; a token in one cannot make the derivation disagree with this file.
  const nimCode = nimSrc.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  const inlined = doc.encodings.map((e) => e.id)
    .filter((id) => new RegExp(`"${id}"`).test(nimCode) && id !== 'hex');
  ck(`the Nim reader inlines no encoding token of its own — [${inlined.join(', ')}]`,
     inlined.length === 0);
  // `hex` is the ONE exception and it is not a second copy of the set: it is the
  // declaration the producers write, which has to name a member to name anything.
  ck('…and its one `hex` literal is the declaration helper, not a set',
     /pairs\.add \(k\.id, "hex"\)/.test(nimSrc));
  // AND IT READS THE SHARD RULE FROM THIS FILE RATHER THAN ANSWERING FOR IT. The four field
  // names have to appear in the reader, because a reader that ignored one would leave that
  // field decoration while the derivation used a default nobody wrote down.
  for (const f of ['stripPrefix', 'payloadAfterLast', 'pad', 'pathSafe', 'foldKey']) {
    ck(`the Nim reader reads \`shardKey.${f}\``,
       new RegExp(`sk\\{"${f}"\\}`).test(nimSrc));
  }

  // ── AND THE DERIVATION HOLDS NO TABLE OF ITS OWN ─────────────────────────────────────
  //
  // `shards.nim` is the module the whole set exists to feed. If it grew a `case` over the
  // tokens the set would be closed in this file and re-opened one module over, which is the
  // exact failure the data-not-an-enum decision was made to avoid.
  const shardsSrc = readFileSync(
    join(REPO, 'src', 'blocktracer', 'contract', 'shards.nim'), 'utf8');
  const shardsCode = shardsSrc.split('\n')
    .filter((l) => !l.trim().startsWith('#')).join('\n');
  ck('shards.nim gets each member\'s rule from this file',
     /identifierEncodingRule\(encoding\)/.test(shardsCode));
  const shardsInlined = doc.encodings.map((e) => e.id)
    .filter((id) => new RegExp(`"${id}"`).test(shardsCode));
  ck(`…and spells no token of the set itself — [${shardsInlined.join(', ')}]`,
     shardsInlined.length === 0);
  // A non-member must REFUSE rather than fall back to hex, which is the assumption the
  // member exists to remove; the refusal is what makes that checkable by reading.
  ck('…and refuses a shard key for an encoding whose alphabet is not path-safe',
     /if not rule\.pathSafe:/.test(shardsCode));

  // ── AND THE CASE RULE IS READ FROM THIS FILE TOO, RATHER THAN FOLDED IN NIM ──────────
  //
  // The defect this step removed was ONE unconditional `toLowerAscii`, applied to every
  // identifier of every encoding. A reader that admitted the three `case` fields and then
  // folded anyway would leave them decoration while the behaviour stayed global, so the
  // field names have to appear in the reader AND the fold has to be absent from the two
  // modules that key identifiers.
  for (const f of ['significant', 'keyForm', 'displayForm']) {
    ck(`the Nim reader reads \`case.${f}\``, new RegExp(`cs\\{"${f}"\\}`).test(nimSrc));
  }
  // The two cross-field rules, which are what stop a member declaring that case carries
  // identity and then folding it away.
  ck('…and refuses a member that folds a case-significant alphabet',
     /cs\{"significant"\}\.getBool and keyForm != "preserve"/.test(nimSrc));
  ck('…and refuses a displayForm of `key` beside a keyForm that preserves',
     /displayForm == "key" and keyForm == "preserve"/.test(nimSrc));
  // THE DERIVATION FOLDS THROUGH THE RULE AND NOWHERE ELSE. The ban used to be "no
  // `toLowerAscii` at all" and is now "none that is not DECLARED", because
  // `shardKey.foldKey` gave `shards.nim` one legitimate fold: the PAD. `pad` is declared in
  // the alphabet's own spelling (`A` is base64's zero digit), so a folded payload padded
  // with the declared spelling yields `eqAA` — a name that is NOT closed under case
  // folding, which is the property the fold exists to establish. The narrower ban is what
  // the original protected: an UNCONDITIONAL fold is right for hex and destroys four of the
  // eight members, so every fold here must be reached through the member's declaration.
  ck('shards.nim folds per encoding, through the shared rule',
     /identifierShardPayload\(encoding, identifier\)/.test(shardsCode));
  const shardFolds = shardsCode.split('\n').filter((l) => l.includes('toLowerAscii'));
  // ANTI-VACUITY: a sweep that matched nothing would satisfy the `every` below.
  ck('…and its ONE fold is the declared one', shardFolds.length === 1
     && shardFolds.every((l) => l.includes('rule.foldKey')));
  ck('…and it never folds upward', !/toUpperAscii/.test(shardsCode));
}

test('the members are the shape table\'s rows, each naming the row it came from');
{
  const ids = doc.encodings.map((e) => e.id);
  // Spelled out rather than counted: a count stays green when a member is REPLACED.
  for (const want of ['hex', 'base58', 'base64', 'base64url', 'bech32', 'bech32m',
                      'ss58', 'decimal']) {
    ck(`\`${want}\` is a member`, ids.includes(want));
  }
  ck(`and there are no others — [${ids.join(', ')}]`, ids.length === 8);
  // `base64` and `base64url` are SEPARATE members and must stay separate: TON's address
  // is base64url and its transaction hash is base64, on one chain, so collapsing them
  // would make that chain undeclarable.
  ck('`base64` and `base64url` are distinct members', ids.includes('base64')
     && ids.includes('base64url') && ids.indexOf('base64') !== ids.indexOf('base64url'));
  // Same for bech32 and bech32m: Cardano is bech32, Fuel is bech32m, and the checksum
  // constants differ, so an address valid under one is invalid under the other.
  ck('`bech32` and `bech32m` are distinct members', ids.includes('bech32')
     && ids.includes('bech32m'));

  const kinds = doc.kinds.map((k) => k.id);
  ck(`the kinds are the three chain-supplied path segments — [${kinds.join(', ')}]`,
     kinds.length === 3 && ['address', 'block', 'transaction']
       .every((k) => kinds.includes(k)));
  // Ours are deliberately absent: a trace artifact id and a code hash are derived by this
  // pipeline, so no chain can contradict them and no chain should declare them.
  for (const ours of ['traceartifactid', 'codehash', 'bundlehash', 'trace']) {
    ck(`\`${ours}\` is not a kind`, !kinds.includes(ours));
  }
}

test('the kinds are the ones that actually become path segments');
{
  // The kind set is only defensible if it matches the module that builds every path this
  // package reads. Read that module rather than restating its conclusion.
  //
  // THAT MODULE IS `contract/shards.nim` AND NO LONGER `blocktracer_client/paths.nim`.
  // The identifier-keyed builders moved down into the contract because the PRODUCERS
  // could not reach them in the client SDK and were therefore building their sharded
  // paths by hand — which, once `shardKeyFor` folded, wrote a folded shard beside a raw
  // name. `paths.nim` re-exports them, and this arm checks the re-export too, because a
  // builder that existed and was not exported would be a builder the browser cannot call.
  const shards = shardsSrcForKinds();
  const paths = readFileSync(join(REPO, 'src', 'blocktracer_client', 'paths.nim'), 'utf8');
  ck('shards.nim shards a transaction hash under the `transaction` kind',
     /shardKeyFor\(enc, KindTransaction, txHash\)/.test(shards));
  ck('shards.nim shards an address under the `address` kind',
     /shardKeyFor\(enc, KindAddress, address\)/.test(shards));
  ck('shards.nim builds a block path, and it KEY-FORMS its identifier',
     /func blockPath\*\(chain, blockHash: string,/.test(shards)
     && /identifierKeyForm\(enc, KindBlock, blockHash\)/.test(shards));
  // …and every one of them takes the chain's declaration rather than assuming one. A
  // DEFAULT ARGUMENT is what this arm is really watching for: with one, every call site
  // that was not updated would keep deciding the encoding for itself, silently and
  // correctly-looking. SIX AND NOT FIVE since `blockPath` joined them: it has no shard
  // segment, and the case question is not the alphabet question. SEVEN AND NOT SIX
  // (2026-12-03): `listedAddressIndexPath`, which finds the address index a generation
  // root lists, possibly under an earlier generation, keys it the same way.
  ck('…and all seven builders take the chain\'s encoding, with no default',
     (shards.match(/enc: ChainIdentifierEncoding\)/g) || []).length === 7
     && !/enc: ChainIdentifierEncoding = /.test(shards));
  ck('…and the client SDK re-exports them rather than restating them',
     /^export blockPath, txFactsPath, txStatePath, traceSelectionPath,$/m.test(paths)
     && !/^func txFactsPath\*/m.test(paths) && !/^proc txFactsPath\*/m.test(paths));
  // And it shards a trace artifact id by a DIFFERENT function, which is why that one is
  // not a kind: it is not a chain's identifier and is not derived from a chain's.
  ck('…and a trace artifact id is sharded by `traceShards`, not by the chain\'s encoding',
     /traceShards\(traceArtifactId\)/.test(paths));
  ck('…whose signature carries no encoding at all, so no caller can pass one',
     /func traceShards\*\(tid: string\): tuple\[a, b: string\]/.test(shards));
}

/** `shards.nim`, read once for the arm above. */
function shardsSrcForKinds() {
  return readFileSync(join(REPO, 'src', 'blocktracer', 'contract', 'shards.nim'), 'utf8');
}

test('the producers build their paths with those builders, not by hand');
{
  // ── THE DEFECT THIS ARM EXISTS FOR, AND WHY IT IS IN THE FAST GATE ──────────────────
  //
  // Both producers used to build every sharded path by hand — `"d" / chain / "tx" /
  // shardKeyFor(txEncoding, h) / h & ".json"` — because the builders lived in the client
  // SDK, which is what READS what a producer wrote. The day `shardKeyFor` began folding
  // per the declared case rule, those fourteen hand-built paths — twelve of them sharded
  // — became HALF-FOLDED: a folded shard segment beside a RAW name segment. MEASURED on an uppercased `txHash`, the producer
  // wrote `d/{chain}/tx/0a80/0x0A807E….json` and the client computed
  // `.../0x0a807e….json` — a 404.
  //
  // It was found by a NULL MUTATION RESULT (no case mutation moved a published byte,
  // because every committed identifier is lowercase) rather than by any check, which is
  // why it gets one here as well as in `tests/tidentifierencoding.nim`: this is the gate
  // people run, and a producer is where a wrong published path comes from.
  //
  // Counted over CODE, for the reason the pins are: both producers explain the rule in
  // prose beside it, and a text count would read the explanation as the defect.
  for (const rel of ['src/blocktracer/chain/ingest.nim',
                     'src/blocktracer/demo/generator.nim']) {
    const code = codeOf(readFileSync(join(REPO, rel), 'utf8'));
    ck(`${rel} names the declaration once and derives every path from it`,
       occurrences(code, 'let identifierEncoding = ') === 1);
    // NO SHARD KEY IS TAKEN DIRECTLY. `shardKeyFor` in a producer is, by construction,
    // one half of a two-segment path whose other half is written by hand.
    ck(`${rel} takes no shard key of its own`,
       occurrences(code, 'shardKeyFor(') === 0);
    // …and it builds the paths through the contract's builders, which derive both
    // segments from one expression.
    for (const builder of ['blockPath(', 'txFactsPath(', 'txStatePath(',
                           'traceSelectionPath(', 'addressIndexPath(',
                           'addressSegmentPath(']) {
      ck(`${rel} builds ${builder}…) through the shared builder`,
         occurrences(code, builder) >= 1);
    }
  }
}

test('the boundary rule is one file, and both halves are held to it');
{
  // ── WHY THE RULE IS DATA AND NOT SPELLED HERE ───────────────────────────────────────
  //
  // It used to be spelled here AND in `tests/tidentifierencoding.nim`: the extensions, the
  // pruned directories, the allowlists and both floors, twice, compared to nothing. The two
  // halves agreed only because two independently-maintained copies happened to match — and
  // one divergence (`redist/`) had already been found and fixed by hand. So the rule moved
  // to `tools/chain/identifier-encoding-boundary.json` and both halves read it, for the
  // reason the encoding set itself is data.
  ck(`the boundary rule declares the format token this half knows — ${bnd.format}`,
     bnd.format === BOUNDARY_FORMAT);
  ck('…and the Nim half reads the SAME file, by path',
     readFileSync(join(REPO, 'tests/tidentifierencoding.nim'), 'utf8')
       .includes('identifier-encoding-boundary.json'));
  // The rule has to SAY something: an empty extension list sweeps nothing and an empty
  // sweep list asserts nothing, and both would be green.
  ck(`the rule names the source extensions — [${bnd.sourceExtensions.join(', ')}]`,
     Array.isArray(bnd.sourceExtensions) && bnd.sourceExtensions.length > 0);
  ck(`…the directories that are not this repository's source — `
     + `[${bnd.skipDirectories.join(', ')}]`,
     Array.isArray(bnd.skipDirectories) && bnd.skipDirectories.length > 0);
  ck(`…a population floor per top-level directory — `
     + `[${bnd.floors.map((f) => `${f.top}>=${f.floor}`).join(', ')}]`,
     Array.isArray(bnd.floors) && bnd.floors.length === 3
     && bnd.floors.every((f) => typeof f.top === 'string' && Number.isInteger(f.floor)
                                && f.floor > 0));
  // THREE SWEEPS, AND THEY ARE THREE FACTS. A file may key an identifier without reading a
  // registry row, may read the row without keying anything (the session pins it), and may
  // derive a §5 INDEX key without doing either — that third one arrived when the index
  // stopped being hex-only and started keying per identifier SHAPE, which is derivable
  // from a query string with no registry in hand at all. One merged allowlist would let a
  // new consumer of any seam be excused by another's list.
  ck(`…and three sweeps, the declaration, the case rule and the index key — `
     + `[${bnd.sweeps.map((w) => w.id).join(', ')}]`,
     bnd.sweeps.length === 3 && bnd.sweeps[0].id === 'declaration'
     && bnd.sweeps[1].id === 'caseRule' && bnd.sweeps[2].id === 'indexKey');
  // EVERY expected entry carries the REASON it is one. An allowlist whose entries say
  // nothing is a list nobody reviews.
  const unexplained = [];
  for (const w of bnd.sweeps) {
    for (const top of Object.keys(w.expected)) {
      for (const row of w.expected[top]) {
        if (typeof row.path !== 'string' || typeof row.why !== 'string'
            || row.why.length === 0) unexplained.push(`${w.id}:${row.path}`);
      }
    }
  }
  ck(`every expected consumer says why it is one — ${unexplained.length} unexplained`,
     unexplained.length === 0);
}

test('exactly the expected files know about each half of the seam');
{
  // ── WHY THE SWEEP, AND NOT ONLY THE NAMES ──────────────────────────────────────────
  //
  // Because naming was MEASURED leaking. Consumers planted one file over from two named
  // files (`client/src/viewmodel/chain_vm.nim` beside `chain_registry_vm.nim`,
  // `tools/capture/lib/provenance.mjs` beside `entities.mjs`) once left every arm here
  // green while this suite printed a universal claim.
  //
  // AND WHY THIS SUITE HAS ONE when `tests/tidentifierencoding.nim` sweeps the same
  // population: the two are in different recipes. The Nim suite is in `just test`, which
  // takes ~37 minutes; this one is in `just chain-selftest`, the fast gate people actually
  // run. The rule is now ONE FILE both read, so a disagreement between the halves is a real
  // disagreement and not a definition — and the Nim half additionally compares the two
  // swept populations, which is the check a shared rule cannot make.
  const counts = {};
  for (const { top, floor } of bnd.floors) {
    const swept = sweptSource(top);
    counts[top] = swept.length;
    ck(`${top}/: swept ${swept.length} source file(s), floor ${floor} — an emptied sweep is `
       + `not a green`, swept.length >= floor);
    for (const w of bnd.sweeps) {
      const want = (w.expected[top] ?? []).map((r) => r.path).sort();
      // OVER CODE AND NOT OVER THE WHOLE FILE. Matched over the whole file, this
      // equality's REVERSE direction — "an expected consumer that stopped being one" —
      // is inert for any entry whose doc comment still names the token, which was
      // MEASURED at 14 of the 22 expected entries. Proof: reverting
      // `client/src/viewmodel/search_shapes.nim` to its own unconditional `toLowerAscii`
      // left nought code occurrences of all three `caseRule` tokens and one in a doc
      // comment, and both halves stayed green; deleting the comment's mention too
      // reddened both. `codeOf` is the same filter the pins have always used.
      const naming = swept.filter((path) => {
        const src = codeOf(readFileSync(join(REPO, path), 'utf8'));
        return w.tokens.some((t) => src.includes(t));
      });
      // AN EQUALITY, NOT A SUBSET. An unexpected consumer fails it in one direction and an
      // expected consumer that stopped being one fails it in the other, and the message
      // prints both sides so the reader does not have to guess which happened.
      ck(`${top}/ ${w.id}: the files naming [${w.tokens.join(', ')}] are exactly the `
         + `expected ones — swept [${naming.join(', ')}] vs expected [${want.join(', ')}]`,
         naming.length === want.length && naming.every((x, i) => x === want[i]));
    }
  }
  // Named as well as swept, so a file that STOPS EXISTING fails loudly instead of silently
  // leaving the expected set.
  const missing = [];
  for (const w of bnd.sweeps) {
    for (const top of Object.keys(w.expected)) {
      for (const row of w.expected[top]) {
        if (!existsSync(join(REPO, row.path))) missing.push(row.path);
      }
    }
  }
  ck(`every expected consumer exists — ${missing.length} missing`, missing.length === 0);
  // The SIZES of the two expected sets, spelled out rather than derived, for the reason
  // above: these are the numbers a diff shows moving.
  const sizeOf = (id) => bnd.sweeps.find((w) => w.id === id).expected;
  // EIGHT AND NOT NINE: `src/blocktracer_client_paths.nim` left this set when the sweep
  // started matching over CODE. Two lines of `import`/`export` under a sixty-line header,
  // whose only mention of the member was in that header — documentation of
  // `blocktracer_client/paths.nim`'s signature, not a second reader of the declaration,
  // and the module it re-exports is in the set.
  // TEN AND NOT NINE: `verify/audit.nim` joined 2026-09-29 with the production
  // verifier. It samples object keys across a chain's whole range, and a key is
  // derived from an identifier — so it reads the chain's encoding from the registry
  // row rather than assuming hex. A reader, not an exempter.
  ck('ten files under src/ read the declaration', sizeOf('declaration').src.length === 10);
  // THREE under tools/ AND NOT TWO: `snapshot-contract-selftest.mjs` joined when §5.6's
  // declaration became reachable. `provenance.identifierEncoding` is in §5.2b's census
  // now, so the census check names it, and its §15 asserts the SHAPE of the reader's one
  // binding. It derives nothing — it reads a Nim file as text.
  //
  // `hostile-chain-corpus.mjs` joined on 2026-09-29, and it is the first member that
  // names the declaration in order to LEAVE IT ALONE. It poisons every snapshot string
  // it does not recognise as structural, and a closed-set enum spelling is not something
  // a chain decides a byte of — poisoning it only makes `ingest` refuse on the closed-set
  // rule before a single page renders, which is how `ci/test/untrusted-text.sh` came to
  // exit 2 having scanned 0 pages and measured nothing. It sits beside `outcome`, `kind`,
  // `refusalReason` and `prestateStrategy` in that generator's exemptions.
  //
  // So this set now holds two KINDS of member, and the distinction is worth keeping when
  // the next one arrives: a reader that derives behaviour from the declaration, and an
  // exempter that names it to avoid corrupting it. Both must be listed — the sweep asks
  // who NAMES the member, not who uses it — but only the first is a consumer.
  //
  // FIVE AND NOT THREE: `produce-sui-snapshot.mjs` joined 2026-10-20 as the first
  // PRODUCER that declares the member — a third kind beside the reader and the exempter —
  // and `sui-producer-selftest.mjs` with it, asserting the declaration is made. Sui's
  // digests are base58, so leaving the member absent would publish them as hex.
  //
  // SEVEN AND NOT FIVE: `produce-starknet-snapshot.mjs` joined the same day as the second
  // producer that declares it (hex for every kind — Starknet felts), and
  // `starknet-producer-selftest.mjs` with it.
  //
  // EIGHT AND NOT SEVEN: `produce-sol-snapshot.mjs` joined the same day as the third producer
  // that declares it (base58 for every kind — signatures, addresses and blockhashes).
  // NINE AND NOT EIGHT (2026-10-26): `merge-sui-windows.mjs`, the union of Sui's windows,
  // names the member to require every window to agree on it, and refuses one that does not.
  // TEN AND NOT NINE (2026-11-03): `produce-aptos-snapshot.mjs` joined as the fourth producer
  // that declares it (hex for every kind — Aptos hashes and addresses).
  // NINE AND NOT SEVEN under client/ (2026-11-07): the in-app search view model reads a
  // session's declaration to filter a query's spellings by chain, and its suite writes
  // Sui's base58 declaration into a test tree.
  // SEVEN AND NOT NINE under client/ (2026-12-03): the address and chain view models
  // now ask the Client SDK for the listed path instead of building it.
  // ELEVEN AND NOT TEN under tools/ (2026-12-20): `check-served-trees-selftest.mjs`
  // writes the registry row of its fixture trees, so it declares the member as a
  // published registry does (hex for every kind); the check under test reads that row
  // through the reader's own parser. A fixture writer, like the producers' selftests.
  // TWELVE AND NOT ELEVEN under tools/ (2026-12-22): `hostile-corpus-precheck.mjs` lists
  // the member among the snapshot paths an ingest rule reads, and refuses a hostile corpus
  // in which it differs from the capture. It compares the member; it derives nothing.
  // EIGHT AND NOT SEVEN under client/ (2026-12-22): `client/src/islands.nim` writes each
  // entry page's #bt-data island from the entity's published /d objects, read at the paths
  // the chain's declaration keys them under, as the reader reads them.
  ck('eight under client/, and TWELVE under tools/ — this suite, the census check, '
     + 'the hostile corpus that exempts the member and its pre-check that compares it, '
     + 'the Sui, Starknet, Solana and Aptos '
     + 'producers that declare it, the Sui window union that compares it, the Sui and '
     + 'Starknet selftests, and the served-trees check\'s selftest',
     sizeOf('declaration').client.length === 8
     && sizeOf('declaration').tools.length === 12);
  ck('six files under src/ read the case rule', sizeOf('caseRule').src.length === 6);
  ck('three under client/ — the query canonicaliser, the route enumerator and the '
     + 'browser bundle — and one under tools/',
     sizeOf('caseRule').client.length === 3 && sizeOf('caseRule').tools.length === 1);
  // THE THIRD SWEEP, AND WHY IT DID NOT EXIST BEFORE. While the §5 index was hex-only
  // there was nothing per-encoding to derive: `hashPrefix` took one string and a constant
  // said it was hex. Now the producer keys from the chain's declaration and the client
  // keys from the query's SHAPE, and the two have to meet on one shard — so the set of
  // files that may compute an index KEY is as load-bearing as the set that may compute a
  // shard PATH.
  ck('four files under src/ derive a §5 index key', sizeOf('indexKey').src.length === 4);
  // FIVE AND NOT THREE under client/ (2026-12-16): #139 moved the index's entries and
  // writer out of `static_export.nim` into `hash_index.nim`, which the release and the
  // opening's one-chain rebuild both call; the release keeps keying its delta layer, and
  // `test_render_pack.nim` writes a stored index with a delta shard.
  // FOUR AND NOT FIVE (2026-12-27): the release's file, `static_export.nim`, left. The layer
  // that a publish adds is keyed in `hash_index.nim` (`addIndexLayer`) now.
  ck('four under client/ — the classifier, the browser bundle, the index\'s writer and '
     + 'the render-pack suite — and one under tools/',
     sizeOf('indexKey').client.length === 4 && sizeOf('indexKey').tools.length === 1);
}

test('the §5 index key is ONE derivation, reached from both sides');
{
  // ── WHY THIS ARM EXISTS AT ALL ────────────────────────────────────────────────────────
  //
  // The index keys per identifier SHAPE, which means the PRODUCER derives a shard from the
  // chain's declared encoding and the CLIENT derives the same shard from the query string
  // alone. Those are two different inputs reaching one answer, and there is no test that
  // can run both halves together in this file — so what is checked here is the weaker,
  // structural claim that neither half holds a derivation of its own.
  const hs = codeOf(readFileSync(join(REPO, 'src', 'blocktracer', 'contract',
                                      'hashshard.nim'), 'utf8'));
  // `identifierShardPayload` IS `identifierPayload` plus the declared `shardKey.foldKey`,
  // and the fold is scoped to the two sites where a payload becomes a NAME. It is a second
  // function rather than a widening because `identifierIndexKey`, `matchesShape` and
  // `entryPayload` all ask "which identifier is this" and a folded answer there accepts a
  // string base58's alphabet excludes (`O` folds to `o`, which IS a base58 digit).
  ck('hashPrefix slices `identifierShardPayload` rather than the identifier',
     /proc hashPrefix\*[\s\S]{0,2200}?identifierShardPayload\(encoding, identifier\)/.test(hs));
  ck('…and it takes the encoding as a PARAMETER, so it is not hex-shaped',
     /proc hashPrefix\*\(encoding, identifier: string, prefixLen: int\)/.test(hs));
  // THE REFUSAL, which is what replaced an unhandled `parseHexInt`. A codec that stored an
  // identifier without going through it would store a key nothing can recompute.
  ck('every stored entry is keyed through identifierIndexKey',
     occurrences(hs, 'identifierIndexKey') >= 4);
  ck('…and the public hex-pair parser is gone', !hs.includes('hexToBytes'));

  const shp = codeOf(readFileSync(join(REPO, 'client', 'src', 'viewmodel',
                                       'search_shapes.nim'), 'utf8'));
  ck('the client derives its candidate encodings from the shared table',
     shp.includes('identifierEncodingsMatching'));
  ck('…and skips a member whose alphabet cannot be a path segment rather than raising',
     /pathSafe/.test(shp));
  // A 44-character string is base58 AND base64 (§2 lists both), so a client that raised on
  // the unshardable one would drop the candidate the producer actually wrote.
  ck('…and the two halves agree that base64 is the unshardable member',
     JSON.parse(raw).encodings.filter((e) => e.shardKey.pathSafe === false)
       .map((e) => e.id).join(',') === 'base64');
}

test('SEVERAL SHAPES CAN BE SEVERAL PAYLOADS — the overlap, re-derived in JavaScript');
{
  // ── WHY THIS ARM EXISTS, AND WHY IT IS ANALYTIC RATHER THAN ENUMERATIVE ───────────────
  //
  // This file used to state, in the shared table's own header, that "every member a single
  // query matches yields the SAME payload, and therefore the same shard… §2's rows for
  // [hex, bech32, bech32m] are mutually exclusive with every other row". The browser
  // consumed that sentence by taking the FIRST of several index keys. **It is false**, and
  // the Nim suite now sweeps 53,935 generated strings to say so.
  //
  // What is done HERE is deliberately a DIFFERENT derivation of the same fact, because two
  // implementations agreeing is the only thing that makes either one evidence. The Nim half
  // ENUMERATES candidates; this half SOLVES the bands. A member whose payload is the whole
  // string and a member whose payload starts after a prefix overlap exactly when some
  // admissible payload length of the second, plus its human-readable part, lands inside a
  // band of the first, and the characters involved are writable in both alphabets. No
  // string is generated; the answer comes out of the declaration.
  // PATH-SAFE MEMBERS ONLY, and that restriction is the consumption rule rather than a
  // convenience: `base64` contains `/`, has no shard path, and yields no probe — so a
  // `base64`-vs-`bech32m` band overlap is real in the table and costs no request. It is
  // counted in the `hidden` tally below instead, because the day the path-safe
  // re-encoding question this file defers is answered, it stops being hidden.
  const encs = doc.encodings.filter((e) => e.shapes.length > 0
                                        && e.shardKey.pathSafe === true);
  const hidden = doc.encodings.filter((e) => e.shapes.length > 0
                                          && e.shardKey.pathSafe === false)
    .map((e) => e.id);
  ck('exactly one declared member has shapes and no shard path, so exactly one overlap '
     + 'family is invisible to the client rather than absent from the table',
     hidden.join(',') === 'base64');
  const whole = encs.filter((e) => !e.shardKey.stripPrefix && !e.shardKey.payloadAfterLast);
  const split = encs.filter((e) => e.shardKey.stripPrefix || e.shardKey.payloadAfterLast);
  const subsetOf = (alphabet, chars) => [...chars].every((c) => alphabet.includes(c));
  const sharesADigit = (a, b) => [...a].some((c) => b.includes(c));

  const families = [];
  for (const sp of split) {
    for (const rs of sp.shapes) {
      // The human-readable part a witness would carry. An empty prefix list means the
      // member is recognised without one, and then there is nothing to be written in a
      // second alphabet — `hex`'s `0x` is a prefix and `0` is in no base58 alphabet, which
      // is exactly why hex does not appear below.
      for (const hrp of (rs.prefixes.length ? rs.prefixes : [''])) {
        for (const w of whole) {
          if (w.id === sp.id) continue;
          if (!subsetOf(w.shardKey.alphabet, hrp)) continue;
          if (!sharesADigit(sp.shardKey.alphabet, w.shardKey.alphabet)) continue;
          for (const rw of w.shapes) {
            // `w`'s OWN prefix rule has to admit a string that starts with `hrp`. Leaving
            // this out over-approximates and it showed: without it the solver reported
            // `base64url`x`bech32` and `base64url`x`hex`, neither of which exists — a TON
            // address is recognised by `EQ`/`UQ`/`kQ` and no string beginning `addr1` or
            // `0x` carries one. An over-approximating checker reports a defect that is not
            // there, which costs exactly as much reader time as missing one.
            if (rw.prefixes.length
                && !rw.prefixes.some((q) => hrp.startsWith(q))) continue;
            // AND `w`'s SUFFIX RULE HAS TO BE SATISFIABLE INSIDE `sp`'s ALPHABET, for the
            // same reason and it showed the same way. The `base64url, 44 chars, = padded`
            // row admits no prefix, so without this the solver reported
            // `base64url`xbech32 and `base64url`xbech32m — neither of which exists: the
            // string would have to END with `=`, that character is the TAIL of the string
            // and therefore part of bech32's payload, and BIP-173's data charset does not
            // contain it. Over-approximating reports a defect that is not there, which
            // costs a reader exactly as much as missing one.
            if (rw.suffixes.length
                && !rw.suffixes.some((q) => subsetOf(sp.shardKey.alphabet, q))) continue;
            // A payload length of `sp` that makes the WHOLE string a valid `w`.
            const lo = Math.max(rs.minPayload, rw.minPayload - hrp.length);
            const hi = Math.min(rs.maxPayload, rw.maxPayload - hrp.length);
            if (lo > hi) continue;
            const key = [w.id, sp.id].sort().join('x');
            if (!families.includes(key)) families.push(key);
          }
        }
      }
    }
  }
  families.sort();
  ck('the old claim is FALSE and this half computes it independently: at least one pair '
     + 'of §2 rows admits ONE string with TWO payloads', families.length > 0);
  ck('…and the pairs are exactly base58xbech32 and bech32xss58 — the second one was not '
     + 'in the defect report, and is the same mechanism at SS58\'s 46-48 band',
     families.join(', ') === 'base58xbech32, bech32xss58');
  // A WITNESS, CONSTRUCTED FROM THE TABLE, so the pair above is not an arithmetic
  // curiosity: `addr1` + 38 of bech32's zero digit is 43 characters, which is inside
  // base58's lower band, and every character of it is a base58 digit.
  const bech = doc.encodings.find((e) => e.id === 'bech32');
  const b58 = doc.encodings.find((e) => e.id === 'base58');
  const witness = 'addr1' + bech.shardKey.pad.repeat(38);
  ck('a witness is constructible from the declaration alone: `addr1` + 38 pad digits',
     witness.length === 43 && bech.shapes[0].prefixes.includes('addr1'));
  ck('…it is admissible as base58 — right length band, every character a base58 digit',
     witness.length >= b58.shapes[0].minPayload
     && witness.length <= b58.shapes[0].maxPayload
     && subsetOf(b58.shardKey.alphabet, witness));
  ck('…and as bech32, whose payload is the 38 characters after the last `1`',
     witness.slice(witness.lastIndexOf('1') + 1).length >= bech.shapes[0].minPayload);
  ck('…and BOTH members are pathSafe, so neither is skipped and the client must ask both',
     bech.shardKey.pathSafe === true && b58.shardKey.pathSafe === true);

  // ── AND THE CONSUMPTION RULE, WHICH IS THE PART THAT WAS ACTUALLY WRONG ───────────────
  //
  // Source-shape pins, so each ABSENCE is paired with a PRESENCE: a scan that matched
  // nothing would satisfy every "must not contain" on its own, which is the first trap in
  // Verification-Harness-Traps.md.
  const shp2 = codeOf(readFileSync(join(REPO, 'client', 'src', 'viewmodel',
                                        'search_shapes.nim'), 'utf8'));
  const boot = codeOf(readFileSync(join(REPO, 'client', 'searchboot',
                                        'searchboot.nim'), 'utf8'));
  ck('the client exposes a DEDUPLICATED PROBE SET rather than a list to pick from',
     /func indexProbesOf\*/.test(shp2));
  ck('…the browser consumes it, and consumes no single key: `indexProbesOf(raw)` present, '
     + '`keys[0]` absent', boot.includes('indexProbesOf(raw)')
     && !boot.includes('keys[0]'));
  ck('…every probe becomes a request: the plan is a LIST of shard fetches',
     /func indexPlanFor\*/.test(boot) && boot.includes('for req in plan.requests'));
  // THE HEX ARM'S EARLY RETURN was a false absence of its own — a bare uppercase hex
  // string is also an SS58 account, and `return @[…]` discarded that reading before the
  // probe set could hold it.
  ck('…and the hex arm ADDS a key rather than returning one',
     /if hex\.len > 0: result\.add /.test(shp2)
     && !/if hex\.len > 0: return @\[/.test(shp2));
}

test('the string-deriving sites are pinned, including the one that had no pin');
{
  // ── THE HALF OF THE SEAM THAT IS STILL OPEN, AND THE HALF THAT WAS INVISIBLE ────────
  //
  // A boundary check that only watched the closed half would report the seam shut. These
  // pins assert what is still hex-shaped AND what must no longer be there, and they are
  // expected to go red in their turn — at which point whoever moved one reads the reason
  // recorded beside it in the boundary file.
  //
  // THE `absent` HALF IS THE RESIDUAL THIS STEP CLOSED. Before it, both halves counted only
  // `startsWith("0x")` in the capture tooling — so the three `slice(2, 6)` derivations in
  // the same file, and a fourth added beside them, were invisible to both.
  for (const pin of bnd.pins) {
    const src = readFileSync(join(REPO, pin.file), 'utf8');
    const code = codeOf(src);
    for (const { needle, count } of pin.present) {
      const n = occurrences(code, needle);
      ck(`${pin.file}: \`${needle}\` appears ${n} time(s) in CODE, pinned at ${count}`,
         n === count);
    }
    for (const { needle } of pin.absent) {
      const n = occurrences(code, needle);
      ck(`${pin.file}: \`${needle}\` is gone from CODE — ${n} occurrence(s)`, n === 0);
    }
  }
  // AND THE PINS THEMSELVES SAY WHY, for the reason the allowlist entries do.
  const unexplained = [];
  for (const pin of bnd.pins) {
    for (const row of [...pin.present, ...pin.absent]) {
      if (typeof row.why !== 'string' || row.why.length === 0) {
        unexplained.push(`${pin.file}:${row.needle}`);
      }
    }
  }
  ck(`every pin says why it is one — ${unexplained.length} unexplained`,
     unexplained.length === 0);
  // ANTI-VACUITY: a `pins` array that parsed to nothing would make both loops above run
  // zero times and report success having measured nothing.
  ck(`two files are pinned and both have present AND absent needles — `
     + `[${bnd.pins.map((p) => p.file).join(', ')}]`,
     bnd.pins.length === 2
     && bnd.pins.every((p) => p.present.length > 0 && p.absent.length > 0));
}

test('MUTATIONS: each structural rule refuses on its own');
{
  const only = (d, want) => {
    const p = problems(d);
    return p.length === 1 && p[0] === want;
  };
  /** Exactly these problems and no others — for a mutation that legitimately violates more
   *  than one rule, which `shardKey.foldKey` introduced: its correct value is a FUNCTION of
   *  `case.keyForm`, so changing a member's key form necessarily leaves its fold declaration
   *  wrong as well. Listing both is stronger than relaxing to "contains", which would stop
   *  the arm noticing a third, unrelated finding. */
  const onlyAll = (d, ...want) => {
    const p = problems(d).slice().sort();
    const w = want.slice().sort();
    return p.length === w.length && p.every((x, i) => x === w[i]);
  };
  let d = clone(); d.format = 'blocktracer/identifier-encodings@99';
  bite('a format token this build does not know is refused', only(d, 'format'));

  d = clone(); d.encodings = [];
  bite('an empty encoding set is refused — otherwise every "the declared encoding is a '
       + 'member" check is vacuously false and every "no encoding is outside the set" '
       + 'check vacuously true', only(d, 'encodings-empty'));

  d = clone(); d.kinds = [];
  bite('an empty kind set is refused', only(d, 'kinds-empty'));

  d = clone(); d.encodings.push({ id: 'hex', shapeRows: 'a second hex', shardKey: validRule(), case: validCase(), shapes: validShapes() });
  bite('a duplicated encoding member is refused — a set that states two things about one '
       + 'member cannot answer a membership question', only(d, 'encodings-duplicate'));

  d = clone(); d.kinds.push({ id: 'address', pathSites: 'a second address' });
  bite('a duplicated kind is refused', only(d, 'kinds-duplicate'));

  d = clone(); d.encodings.push({ id: 'Base32', shapeRows: 'invented', shardKey: validRule(), case: validCase(), shapes: validShapes() });
  bite('a member that is not a bare lowercase token is refused, because it is published '
       + 'verbatim as a registry value', only(d, 'encodings-not-a-token'));

  d = clone(); d.kinds.push({ id: 'block hash', pathSites: 'invented' });
  bite('a kind with whitespace is refused, because it is a published object KEY',
       only(d, 'kinds-not-a-token'));

  d = clone(); d.encodings.push({ id: 'base32', shardKey: validRule(), case: validCase(), shapes: validShapes() });
  bite('a member naming no row of the shape table is refused — that is what makes the set '
       + 'reviewable against the spec rather than merely finite',
       only(d, 'encodings-no-provenance'));

  d = clone(); d.kinds.push({ id: 'checkpoint' });
  bite('a kind naming no path site is refused', only(d, 'kinds-no-provenance'));

  d = clone(); d.encodings.push({ id: '', shapeRows: 'nameless', shardKey: validRule(), case: validCase(), shapes: validShapes() });
  bite('a member with no id is refused', only(d, 'encodings-no-id'));

  // ── AND THE SHARD RULE'S OWN ARMS ───────────────────────────────────────────────────
  //
  // The rule is what makes a member mean something to the derivation, so each of its four
  // fields gets a mutation. Without these the fields would be four strings nobody held to
  // anything, and a member whose rule was quietly dropped would still pass every arm above.
  d = clone(); delete d.encodings[0].shardKey;
  bite('a member with no shardKey rule is refused — it would be a token the derivation '
       + 'cannot honour', only(d, 'encodings-no-shardkey'));

  d = clone(); d.encodings[0].shardKey.pad = '';
  bite('a pad of no characters is refused: it could not widen a short identifier',
       only(d, 'encodings-bad-pad'));

  d = clone(); d.encodings[0].shardKey.pad = '00';
  bite('a pad of several characters is refused: it would overshoot the shard width',
       only(d, 'encodings-bad-pad'));

  d = clone(); delete d.encodings[0].shardKey.pathSafe;
  bite('a member that does not say whether it is pathSafe is refused — absent is not '
       + 'false, and a default either way is wrong in a different direction',
       only(d, 'encodings-no-pathsafe'));

  d = clone(); d.encodings[0].shardKey.stripPrefix = 12;
  bite('a non-string stripPrefix is refused', only(d, 'encodings-bad-payload-rule'));

  d = clone(); delete d.encodings[0].shardKey.payloadAfterLast;
  bite('an absent payloadAfterLast is refused rather than read as "no separator" — the '
       + 'field says the separator is empty, and a silent default cannot be reviewed',
       only(d, 'encodings-bad-payload-rule'));

  d = clone(); delete d.encodings[0].shardKey.alphabet;
  bite('a member with no alphabet is refused — the §5 index refuses an identifier its '
       + 'alphabet does not admit BY NAME, and an empty alphabet admits everything, so '
       + 'the refusal would never fire', only(d, 'encodings-no-alphabet'));

  d = clone(); d.encodings[0].shardKey.alphabet = '0123456789abcdeff';
  bite('a repeated digit in an alphabet is refused — an alphabet whose size is not its '
       + 'cardinality says two things about one character while every membership check '
       + 'still passes', only(d, 'encodings-repeated-alphabet-digit'));

  d = clone(); d.encodings[0].shardKey.pad = 'z';
  bite('a pad outside its own alphabet is refused — it right-pads a short identifier into '
       + 'a shard name no identifier of that encoding could produce, which is the defect '
       + 'the per-encoding pad was ADDED to prevent and nothing checked',
       only(d, 'encodings-pad-outside-alphabet'));

  // ── AND THE SHARD FOLD, WHOSE ABSENCE DESTROYS DATA RATHER THAN FAILING ──────────────
  //
  // Three arms, because the field has one presence rule and two cross-field rules and the
  // cross-field ones are what a member can get wrong while answering.
  d = clone(); delete d.encodings[0].shardKey.foldKey;
  bite('a member that does not say whether its SHARD KEY folds is refused — absent is not '
       + 'false, and false leaves `Ab.bin` and `aB.bin` as one file on a case-insensitive '
       + 'filesystem, at rc 0, with one shard\'s entries gone',
       only(d, 'encodings-no-foldkey'));

  d = clone(); d.encodings[0].shardKey.foldKey = true;   // `hex`, whose keyForm is `lower`
  bite('a member that has already folded its key and declares a second fold is refused — '
       + 'the no-op reads as a decision, and a later reader cannot say which field holds '
       + 'the layout', only(d, 'encodings-redundant-foldkey'));

  d = clone();
  d.encodings.find((e) => e.id === 'base58').shardKey.foldKey = false;
  bite('a case-PRESERVING member whose alphabet carries both cases and does NOT fold its '
       + 'shard key is refused — that is the collision itself, and it is the arm this '
       + 'whole field exists for',
       only(d, 'encodings-unfolded-case-significant-shard'));

  d = clone();
  d.encodings.find((e) => e.id === 'decimal').shardKey.foldKey = true;
  bite('a member with no letter in two cases that declares a fold is refused — the fold '
       + 'can never do anything, which is the vacuous-rule defect the displayForm arm '
       + 'below also refuses', only(d, 'encodings-pointless-foldkey'));

  // ── AND THE SHAPE RULE'S OWN ARMS ───────────────────────────────────────────────────
  //
  // §2's table became a DERIVATION SITE when the index started keying per shape, so its
  // machine-readable form gets arms like every other rule here.
  d = clone(); delete d.encodings[0].shapes;
  bite('a member with no shapes list is refused — ABSENT is not EMPTY, and empty is '
       + '`decimal`\'s deliberate answer rather than an omission',
       only(d, 'encodings-no-shapes'));

  d = clone(); d.encodings[0].shapes[0].row = '';
  bite('a shape naming no row of §2 is refused, for the reason a member naming no '
       + 'shapeRows is', only(d, 'encodings-shape-no-row'));

  d = clone(); d.encodings[0].shapes[0].minPayload = 0;
  bite('a shape admitting an EMPTY payload is refused — it would key every query at once',
       only(d, 'encodings-shape-bad-range'));

  d = clone(); d.encodings[0].shapes[0].maxPayload = 0;
  bite('a shape whose range admits nothing is refused — it is a row of §2 this build '
       + 'cannot recognise, which is a false absence rather than a missing feature',
       only(d, 'encodings-shape-bad-range'));

  d = clone(); d.encodings[0].shapes[0].prefixes = [''];
  bite('an empty prefix inside a shape is refused — it matches everything, which an empty '
       + 'prefix LIST already says, so it reads as a restriction while imposing none',
       only(d, 'encodings-shape-empty-prefix'));

  // ── AND THE SUFFIX, WHICH IS §2's `44 chars` AMBIGUITY MADE CHECKABLE ────────────────
  //
  // 44 base64 characters with one `=` are 32 decoded bytes — a digest — and 44 unpadded are
  // 33, which is not a digest of anything this tree routes. Both are 44 characters and both
  // are writable in the alphabet, so the length band cannot tell them apart and the row was
  // ambiguous for as long as it existed.
  d = clone(); delete d.encodings[0].shapes[0].suffixes;
  bite('a shape with no suffixes list is refused — ABSENT is not EMPTY, and a row that did '
       + 'not answer admits whatever its length band admits, which is the ambiguity the '
       + 'field closes', only(d, 'encodings-shape-bad-suffixes'));

  d = clone(); d.encodings[0].shapes[0].suffixes = [''];
  bite('an empty suffix inside a shape is refused — it matches everything, which an empty '
       + 'suffix LIST already says, so it reads as a restriction while imposing none',
       only(d, 'encodings-shape-empty-suffix'));

  d = clone();
  d.encodings[0].shapes[0].suffixes = ['='.repeat(d.encodings[0].shapes[0].maxPayload + 1)];
  bite('a required suffix longer than the row\'s own maximum payload is refused — no '
       + 'string can satisfy both, so the row admits nothing and is a §2 row this build '
       + 'cannot recognise', only(d, 'encodings-shape-unsatisfiable-suffix'));

  // ── AND THE CASE RULE'S OWN ARMS ────────────────────────────────────────────────────
  //
  // Six, because the rule has three fields and two CROSS-FIELD constraints, and the
  // cross-field ones are where the defect this step removed would reappear: a member
  // declaring that its case carries identity and then folding it away.
  d = clone(); delete d.encodings[0].case;
  bite('a member with no case rule is refused — lowercasing is the right key for hex and '
       + 'destroys base58, and a member that does not say which it is cannot be keyed',
       only(d, 'encodings-no-case'));

  d = clone(); delete d.encodings[0].case.significant;
  bite('a member that does not say whether its case is SIGNIFICANT is refused — absent is '
       + 'not false, and false is a fold', only(d, 'encodings-no-significance'));

  d = clone(); d.encodings[0].case.keyForm = 'upper';
  bite('a keyForm outside {lower, preserve} is refused: it is a normalisation nothing in '
       + 'this tree implements', only(d, 'encodings-bad-keyform'));

  d = clone(); d.encodings[0].case.displayForm = 'raw';
  bite('a displayForm outside {preserve, key} is refused',
       only(d, 'encodings-bad-displayform'));

  // TWO findings from ONE mutation, and that is the cross-field rule working rather than a
  // loosening: `base58` says its case is significant, so folding its key form is refused —
  // AND its `shardKey.foldKey: true` becomes redundant the moment the key form folds, since
  // the payload would already be lowercase. A member cannot change its key form without
  // answering for its shard fold, which is exactly what the pair of rules is for.
  d = clone(); d.encodings[1].case.keyForm = 'lower';
  bite('a CASE-SIGNIFICANT member that folds is refused — base58 lowercased is not a '
       + 'normalised address, it is a different address that does not exist',
       onlyAll(d, 'encodings-folds-a-significant-alphabet',
               'encodings-redundant-foldkey'));

  d = clone(); d.encodings[1].case.displayForm = 'key';
  bite('`displayForm: key` beside a keyForm that preserves is refused as a statement that '
       + 'says nothing — a rule that reads as a decision while making none is worse than '
       + 'an absent one', only(d, 'encodings-vacuous-displayform'));

  // AND THE CONTROL FOR THE MUTATION MACHINERY ITSELF: a deep copy that is NOT mutated
  // must still be clean. Without this, a `clone()` that silently returned a broken
  // document would make all ten arms above pass for the wrong reason.
  bite('control: an unmutated deep copy has no problem, so the arms above are about the '
       + 'mutation and not about the copy', problems(clone()).length === 0);
}

console.error('');
if (asserted !== 162) {
  console.error(`ASSERTION COUNT IS ${asserted}, EXPECTED 162 — a case was added, removed or skipped.`);
  failed++;
} else {
  console.error(`assertion count: ${asserted} (as declared)`);
}
if (failed) { console.error(`FAIL — ${failed} problem(s)`); process.exit(1); }
console.error('PASS — both halves read one closed set and one boundary rule; shard '
                + 'derivation and case handling read the declaration, exactly the expected '
                + 'consumers name each half, and the string-deriving sites are pinned');
