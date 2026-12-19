// snapshot-format.mjs — the snapshot's version token, read from the one file both languages
// read (`tools/chain/snapshot-format.json`). Data-Contract.md §5.2.
//
// ── WHY A MODULE FOR ONE STRING ─────────────────────────────────────────────────────────
//
// Because it was ten strings. `blocktracer/chain-snapshot@1` was spelled at four producers
// (`follow-chain.mjs`, `capture-chain.mjs`, `ingest-range.mjs` twice), two consumers
// (`ingest.nim`'s gate, `backfill-blocks.mjs`'s refusal), one test helper and three committed
// fixtures — and the reader's gate was a bare `!=` against its own copy of the literal. A
// version gate spelled twice is two gates, and the interesting failure is not that one goes
// stale but that the tree can then claim a token whose requirements it does not meet.
//
// That is not hypothetical here. `refusalReason` became MANDATORY on every untraced row
// while the token stayed `@1`, and the evidence that this is a new format rather than an
// additive change is that `migrate-refusal-reasons.mjs` had to be written: the committed
// `@1` captures could not pass the gate their own producers now run. `@1` therefore named
// two incompatible shapes. See `snapshot-format.json` for the full statement.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FORMAT_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'snapshot-format.json');

// `readFileSync` rather than a JSON import assertion, for the reason `refusal.mjs` gives:
// the assertion syntax is still flagged on some Node versions this repository runs under,
// and a module that fails to LOAD takes the pipeline down for a reason unrelated to what it
// decides.
const spec = JSON.parse(readFileSync(FORMAT_PATH, 'utf8'));

if (spec.format !== 'blocktracer/snapshot-format@1') {
  throw new Error(
    `${FORMAT_PATH} declares format ${JSON.stringify(spec.format)}, and this module only `
    + `knows blocktracer/snapshot-format@1. Refusing to read a version policy it may not `
    + `understand — a half-read version gate is no gate.`);
}

/** The token a producer in this tree WRITES. */
export const SNAPSHOT_FORMAT = spec.current;

/** Every token this tree can read, in order. A token outside this list is refused by name
 *  and never partially read (Data-Contract.md §3, §5.2). */
export const READABLE_SNAPSHOT_FORMATS = Object.freeze([...spec.readable]);

/** The token whose ONE added requirement is `refusalReason` on every untraced row — the
 *  token `migrate-refusal-reasons.mjs` earns and stamps. It is named here rather than taken
 *  from `current`, because `current` moved to `@3` and that tool establishes nothing about
 *  §5.3's facts: stamping `current` would have it claim a requirement it never checked. */
export const REFUSAL_REASON_FORMAT = 'blocktracer/chain-snapshot@2';

/** The token whose added requirement is §5.3's stated facts — the token
 *  `migrate-chain-facts.mjs` earns and stamps (CPC-7). Named for `REFUSAL_REASON_FORMAT`'s
 *  reason: `current` moved to `@4`, whose one addition is a prohibition that tool checks
 *  nothing about, so stamping `current` would have it claim what it never established. */
export const STATED_FACTS_FORMAT = 'blocktracer/chain-snapshot@3';

if (!READABLE_SNAPSHOT_FORMATS.includes(SNAPSHOT_FORMAT)) {
  throw new Error(`${FORMAT_PATH}: \`current\` is ${JSON.stringify(SNAPSHOT_FORMAT)} and it `
    + `is not in \`readable\`. A tree that cannot read what it writes is not a version `
    + `policy.`);
}

export const isReadableSnapshotFormat = (t) => READABLE_SNAPSHOT_FORMATS.includes(t);

/** Does this token require `refusalReason` on every untraced row?
 *
 *  THE WHOLE CONTENT OF THE BUMP. `@1` left it optional and `@2` requires it, and the
 *  reader enforces exactly this difference — which is what makes the token a checkable
 *  statement about the tree rather than a label. A producer that writes the member must
 *  write the token that requires it; a tree carrying `@1` is read with the member optional,
 *  fully, with nothing skipped. */
export const requiresRefusalReason = (t) =>
  (spec.mandatoryMembers?.[t] ?? []).includes('transactions[].refusalReason');

/** §5.3's producer-stated facts, as `snapshot-format.json` names them in
 *  `mandatoryMembers`. Data-Contract.md §5.2a: required from `@3` on.
 *
 *  ONE SET, LISTED WHOLE OR NOT AT ALL. A token that required the recorder but not the
 *  execution partition would be a token whose trace addresses still could not be derived
 *  from what it promises, so a policy listing some of the four is refused at load — here
 *  and in `snapshot_format.nim`, which applies the same rule to the same file. */
export const STATED_FACT_MEMBERS = Object.freeze([
  'provenance.recorder',
  'provenance.prestateStrategy',
  'transactions[].cost',
  'transactions[].executions',
]);

for (const [tok, members] of Object.entries(spec.mandatoryMembers ?? {})) {
  const listed = STATED_FACT_MEMBERS.filter((m) => members.includes(m));
  if (listed.length !== 0 && listed.length !== STATED_FACT_MEMBERS.length) {
    throw new Error(`${FORMAT_PATH}: ${tok} lists ${listed.join(', ')} of §5.3's stated `
      + `facts and not the rest (${STATED_FACT_MEMBERS.filter((m) => !listed.includes(m))
        .join(', ')}). The four are one set: list all of them or none.`);
  }
}

/** Does this token REQUIRE §5.3's stated facts (CPC-7)?
 *
 *  True on `@3`. On `@1`/`@2` the reader still refuses a snapshot short of one — the
 *  operator's ruling of 2026-12-19 keeps that behaviour, because the published contract has
 *  no "not stated" form — so this answers what the TOKEN PROMISES, which is what a producer
 *  and the refusal message cite, not whether an older snapshot without them is read. */
export const requiresStatedFacts = (t) =>
  STATED_FACT_MEMBERS.every((m) => (spec.mandatoryMembers?.[t] ?? []).includes(m));

/**
 * Which of §5.3's facts this snapshot does not state, as `<member>` or
 * `<member> on <txHash>` strings — empty when it states all of them.
 *
 * PRESENCE, NOT VALIDITY. The reader checks each fact's shape and closed set by its own rule
 * (S5-PRESTATE-CLOSED, S5-COST-VECTOR's entry rules, S5-EXECUTIONS-ONE-TRACED); this answers
 * only the question a token stamp depends on — does the snapshot carry every member `@3`
 * makes mandatory — so a producer cannot write `@3` over a file the reader would refuse for
 * an ABSENT fact. It mirrors the reader's absence tests: a recorder with an empty `id` or
 * `traceSchema` is absent, as is an empty `prestateStrategy` and an `executions` that is not
 * a non-empty array; a `cost` must merely be present, because an empty or malformed vector
 * is S5-COST-VECTOR's to name.
 *
 * @param {object} snap a parsed snapshot
 * @returns {string[]}
 */
export function statedFactsMissing(snap) {
  const out = [];
  const prov = snap?.provenance ?? {};
  const rec = prov.recorder;
  if (!rec || typeof rec !== 'object') out.push('provenance.recorder');
  else {
    if (typeof rec.id !== 'string' || rec.id.length === 0) out.push('provenance.recorder.id');
    if (typeof rec.traceSchema !== 'string' || rec.traceSchema.length === 0) {
      out.push('provenance.recorder.traceSchema');
    }
  }
  if (typeof prov.prestateStrategy !== 'string' || prov.prestateStrategy.length === 0) {
    out.push('provenance.prestateStrategy');
  }
  for (const t of snap?.transactions ?? []) {
    if (t?.cost === undefined) out.push(`transactions[].cost on ${t?.txHash}`);
    if (!Array.isArray(t?.executions) || t.executions.length === 0) {
      out.push(`transactions[].executions on ${t?.txHash}`);
    }
  }
  return out;
}

/**
 * Refuse to write a snapshot whose token promises §5.3's facts and which does not state
 * them, naming each one. A no-op on a token that does not promise them (`@1`, `@2`).
 *
 * @param {object} snap a parsed snapshot about to be written
 * @param {string} where the file or tool, for the message
 */
export function assertStatedFacts(snap, where) {
  if (!requiresStatedFacts(snap?.format)) return;
  const missing = statedFactsMissing(snap);
  if (missing.length === 0) return;
  throw new Error(`${where}: this snapshot claims ${snap.format}, which requires §5.3's `
    + `stated facts (Data-Contract.md §5.2a), and it does not state ${missing.length} of `
    + `them: ${missing.slice(0, 10).join('; ')}${missing.length > 10 ? '; …' : ''}. Refused `
    + `rather than written — the reader would refuse it by S5-RECORDER-STATED, `
    + `S5-PRESTATE-STATED, S5-COST-VECTOR or S5-EXECUTIONS-NAMED.`);
}

if (!isReadableSnapshotFormat(REFUSAL_REASON_FORMAT)
    || !requiresRefusalReason(REFUSAL_REASON_FORMAT)
    || requiresStatedFacts(REFUSAL_REASON_FORMAT)) {
  throw new Error(`${FORMAT_PATH}: ${REFUSAL_REASON_FORMAT} must be readable, require `
    + `refusalReason and require none of §5.3's facts — it is the token the refusal-reason `
    + `migration stamps, and that migration checks refusalReason and nothing else.`);
}

// ── RETIRED VALUES: WHAT A TOKEN PROHIBITS (`@4`, Data-Contract.md §5.2a) ──────────────
//
// `@4` is `@3` plus ONE PROHIBITION: no row carries `outcome` or `refusalReason`
// `not-first-in-block`, a member retired because the runtime now replays a transaction at
// any index of its block (Aztec-Live-Chain-Replay L6). The prohibition is data in
// `snapshot-format.json`'s `retiredValues`, read here and by `snapshot_format.nim`, so the
// producer's refusal to write such a row and the reader's refusal to read one are one rule.

/** The two row members a retired value can sit in. A policy naming any other is refused at
 *  load: a prohibition on a member nothing checks would be a gate that waves everything
 *  through. */
export const RETIRABLE_MEMBERS = Object.freeze(['transactions[].outcome',
                                                'transactions[].refusalReason']);

const RETIRED = (() => {
  const out = {};
  const table = spec.retiredValues;
  if (!table || typeof table !== 'object' || Array.isArray(table)) {
    throw new Error(`${FORMAT_PATH} declares no \`retiredValues\`. State an empty list per `
      + `token deliberately; an absent table cannot be told from a forgotten one.`);
  }
  for (const tok of spec.readable) {
    const list = table[tok];
    if (!Array.isArray(list)) {
      throw new Error(`${FORMAT_PATH}: readable token ${tok} has no \`retiredValues\` entry. `
        + `State the empty list deliberately.`);
    }
    out[tok] = Object.freeze(list.map((e) => {
      if (!RETIRABLE_MEMBERS.includes(e?.member)
          || typeof e?.value !== 'string' || e.value.length === 0
          || typeof e?.rule !== 'string' || !e.rule.startsWith('S5-')) {
        throw new Error(`${FORMAT_PATH}: ${tok} retires ${JSON.stringify(e)}; an entry names `
          + `one of ${RETIRABLE_MEMBERS.join(', ')}, a non-empty value and the S5 rule its `
          + `refusal cites.`);
      }
      return Object.freeze({ member: e.member, value: e.value, rule: e.rule });
    }));
  }
  return Object.freeze(out);
})();

/** The values this token prohibits, as `{member, value, rule}`. Empty for `@1`–`@3`. */
export const retiredValuesFor = (t) => RETIRED[t] ?? Object.freeze([]);

/** Every row of this snapshot that carries a value its OWN token (or `token`, when given)
 *  prohibits, as `{txHash, blockNumber, txIndexInBlock, member, value, rule}`. */
export function retiredRows(snap, token = snap?.format) {
  const retired = retiredValuesFor(token);
  if (retired.length === 0) return [];
  const out = [];
  for (const t of snap?.transactions ?? []) {
    for (const r of retired) {
      const field = r.member === 'transactions[].outcome' ? 'outcome' : 'refusalReason';
      if (t?.[field] === r.value) {
        out.push({ txHash: t?.txHash, blockNumber: t?.blockNumber,
                   txIndexInBlock: t?.txIndexInBlock, member: r.member, value: r.value,
                   rule: r.rule });
      }
    }
  }
  return out;
}

/**
 * Refuse to write a snapshot that carries a value its token prohibits, naming each row —
 * the producer half of S5-NOT-FIRST-IN-BLOCK-RETIRED. A no-op on `@1`–`@3`.
 *
 * @param {object} snap a parsed snapshot about to be written
 * @param {string} where the file or tool, for the message
 */
export function assertNoRetiredValues(snap, where) {
  const hits = retiredRows(snap);
  if (hits.length === 0) return;
  const named = hits.slice(0, 5).map((h) => `${h.txHash} (block ${h.blockNumber}, index `
    + `${h.txIndexInBlock}) ${h.member} ${JSON.stringify(h.value)}`);
  throw new Error(`${where}: this snapshot claims ${snap.format}, which prohibits `
    + `${[...new Set(hits.map((h) => h.value))].join(', ')} (Data-Contract.md §5.2a, `
    + `${[...new Set(hits.map((h) => h.rule))].join(', ')}), and ${hits.length} row(s) carry `
    + `it: ${named.join('; ')}${hits.length > 5 ? '; …' : ''}. Refused rather than written — `
    + `the reader would refuse it by the same rule.`);
}

/**
 * The token a producer that GROWS an existing snapshot writes over it.
 *
 * `current`, unless a row already in the file carries a value `current` prohibits. Such a
 * row was written under an older token, is read whole under it (§5.2a, "Compatibility"),
 * and is replaced by a ⑥ re-decided set rather than rewritten: Chain-Data-Ingestion §6.2 ⑥
 * never rewrites a follower's live snapshot. So the file cannot become `current` and it
 * keeps the NEWEST readable token that prohibits nothing it carries — for a follower
 * snapshot holding pre-L6 `not-first-in-block` rows that is `@3`, whose requirements the
 * grower still meets (`assertStatedFacts`). No row the grower ADDS carries a retired value:
 * those are checked against `current` by `assertNoRetiredValues` over the added rows.
 *
 * @param {object} snap the parsed snapshot being grown
 * @returns {string}
 */
export function formatForGrownSnapshot(snap) {
  // `readable` is in order, and `current` is in it (asserted at load). Walk down from it.
  for (let i = READABLE_SNAPSHOT_FORMATS.indexOf(SNAPSHOT_FORMAT); i >= 0; i--) {
    const tok = READABLE_SNAPSHOT_FORMATS[i];
    if (retiredRows(snap, tok).length === 0) return tok;
  }
  // Unreachable while `@1` retires nothing; stated so the caller's gate names the rows.
  return SNAPSHOT_FORMAT;
}

// ── `@3` IS A TRANSITIONAL HOLD, NOT A TOKEN A WRITER MAY CHOOSE (L6) ─────────────────
//
// `formatForGrownSnapshot` keeps a snapshot at `@3` only while a row in it carries a value
// `@4` prohibits — a pre-L6 `not-first-in-block` row, read whole and awaiting a ⑥ re-decided
// set. That hold is transitional (blocktracer manager decision, 2026-12-19): the moment the
// last such row is gone — replaced in the site join, dropped by a reorg, re-decided in place
// by a range replay — the next snapshot written is `@4`. Without a gate a writer could keep
// stamping `@3` for ever and nothing would notice, so every writer of a snapshot settles the
// token at save time (`settleHeldFormat`) and then refuses a needless hold
// (`assertNotNeedlesslyHeld`). `assertWritableSnapshot` is the two writer gates together.

/** Re-decide a held token at save time: a snapshot that promises §5.3's facts under a token
 *  older than `current` is moved to the newest token its rows allow — `current` once no row
 *  carries a retired value. A no-op on `current` and on `@1`/`@2`, whose promotion is the
 *  refusal-reason and facts migrations' to earn. Returns the token. */
export function settleHeldFormat(snap) {
  if (snap && snap.format !== SNAPSHOT_FORMAT && requiresStatedFacts(snap.format)) {
    snap.format = formatForGrownSnapshot(snap);
  }
  return snap?.format;
}

/**
 * Refuse to write a snapshot held at an older facts-promising token (`@3`) when it carries
 * NO row that `current` prohibits: such a hold has no reason left, and `current` (`@4`) is
 * what a writer owes. A no-op on `current`, on `@1`/`@2`, and on an `@3` that carries a
 * legacy row.
 *
 * @param {object} snap a parsed snapshot about to be written
 * @param {string} where the file or tool, for the message
 */
export function assertNotNeedlesslyHeld(snap, where) {
  if (!snap || snap.format === SNAPSHOT_FORMAT || !requiresStatedFacts(snap.format)) return;
  if (retiredRows(snap, SNAPSHOT_FORMAT).length > 0) return;
  throw new Error(`${where}: this snapshot is written at ${snap.format} and carries no row `
    + `${SNAPSHOT_FORMAT} prohibits. The ${snap.format} hold exists only while a legacy `
    + `\`not-first-in-block\` row awaits re-decision (Data-Contract.md §5.2a); with none left `
    + `it must be written at ${SNAPSHOT_FORMAT}. Refused rather than written — call `
    + `settleHeldFormat before saving.`);
}

/** Both writer gates: no row carries a value its token prohibits, and the token is not held
 *  back without a reason. */
export function assertWritableSnapshot(snap, where) {
  assertNoRetiredValues(snap, where);
  assertNotNeedlesslyHeld(snap, where);
}

/** The three populations a transaction row can be in. Single-sourced here because the
 *  mandatory-member gate above is only checkable against a definition of "untraced", and a
 *  second definition of that is a second answer. `lib/refusal.mjs` reads these. */
export const SNAPSHOT_OUTCOMES = Object.freeze({
  traced: Object.freeze([...spec.outcomes.traced]),
  untraced: Object.freeze([...spec.outcomes.untraced]),
  chainAbsent: Object.freeze([...spec.outcomes.chainAbsent]),
});

// The three lists must be DISJOINT and that is asserted rather than assumed: an outcome in
// two of them would make `accountedFor` double-count and would make "every untraced row
// carries a reason" true and false of the same row.
{
  const seen = new Set();
  for (const [group, members] of Object.entries(SNAPSHOT_OUTCOMES)) {
    for (const o of members) {
      if (seen.has(o)) {
        throw new Error(`${FORMAT_PATH}: outcome ${JSON.stringify(o)} appears in more than `
          + `one population (last seen in ${group}). The three are a partition; an overlap `
          + `makes one of the published counts a double-count.`);
      }
      seen.add(o);
    }
  }
}

// A RETIRED OUTCOME MUST STILL BE AN OUTCOME. `not-first-in-block` stays in the untraced
// population because `@1`–`@3` rows carrying it are read whole; a prohibition on a token no
// population holds would retire nothing and could never fire.
for (const [tok, list] of Object.entries(RETIRED)) {
  for (const r of list) {
    if (r.member === 'transactions[].outcome'
        && !Object.values(SNAPSHOT_OUTCOMES).some((g) => g.includes(r.value))) {
      throw new Error(`${FORMAT_PATH}: ${tok} retires outcome ${JSON.stringify(r.value)}, which `
        + `is in no population. Keep a retired outcome in \`outcomes\` so older tokens read it.`);
    }
  }
}

if (!isReadableSnapshotFormat(STATED_FACTS_FORMAT) || !requiresStatedFacts(STATED_FACTS_FORMAT)
    || retiredValuesFor(STATED_FACTS_FORMAT).length !== 0) {
  throw new Error(`${FORMAT_PATH}: ${STATED_FACTS_FORMAT} must be readable, require §5.3's `
    + `facts and retire nothing — it is the token the stated-facts migration stamps, and that `
    + `migration checks the facts and nothing else.`);
}

/**
 * Refuse a token this tree cannot read, BY NAME.
 *
 * §3: "the site-generator and the conformance validator refuse a version they do not support
 * rather than misreading it." §5.2: the reader "refuses a token it does not know, by name,
 * rather than attempting a partial read". One implementation, so the producers' own
 * consistency checks and the reader say the same thing.
 *
 * @param {string} token the `format` member as found
 * @param {string} where the file or tool, for the message
 */
export function assertReadableSnapshotFormat(token, where) {
  if (isReadableSnapshotFormat(token)) return token;
  throw new Error(
    `${where}: unsupported chain snapshot format ${JSON.stringify(token ?? null)}; this `
    + `build reads ${READABLE_SNAPSHOT_FORMATS.join(' and ')}. Refused by name rather than `
    + `read in part — a snapshot half-read against the wrong schema publishes a chain that `
    + `never existed.`);
}
