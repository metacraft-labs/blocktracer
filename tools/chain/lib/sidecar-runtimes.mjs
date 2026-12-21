// The checks on `tools/chain/sidecar-runtimes.json`, the security-reviewed trust table of the
// runtime revisions an `artifact-resolution.json` sidecar is read from (Source-Resolution.md
// §4.4, "The runtime allow-list"). `frozen-bundles-selftest.mjs` runs them over the committed
// table and `flake.lock`, and over broken copies, one per check.
//
// `src/blocktracer/chain/source_display.nim` reads the same file at compile time and refuses
// a table whose entries are malformed. The checks that need `flake.lock` live only here.

/** The format the table states. */
export const SIDECAR_RUNTIMES_FORMAT = 'blocktracer/sidecar-runtimes@3';

/**
 * The flake inputs whose runtime WRITES sidecars, and the runtime inputs whose runtime writes
 * none. Every `aztec-avm-runtime` input `flake.lock` records must be in exactly one of the two,
 * so a new runtime input fails the check until someone decides which it is.
 *
 * A sidecar is written only by `tools/chain/resolve-frozen-artifacts.mjs --write`, which resolves
 * classes against the LIVE network the capture names (its node still serves the contract
 * instance and class) and through the runtime's live-chain providers. Both live networks run
 * node 6.0.0, which only `aztec-avm-runtime` speaks (`@aztec-labs/*` packages); it is also the
 * runtime the follower and the published packages use (`chain` in flake.nix).
 *
 * `aztec-avm-runtime-historical` (`@aztec/*` 5.x packages) is used for one thing only: the
 * fixture environment replays the v5-era JSON-RPC transcripts offline through it
 * (`CT_AZTEC_RUNTIME = chainHistorical.avmRuntime` in flake.nix's `fixtureEnv`). Nothing runs the
 * resolver through it, so it writes no sidecar.
 */
export const SIDECAR_WRITING_INPUTS = Object.freeze(['aztec-avm-runtime']);
export const RUNTIME_INPUTS_WRITING_NO_SIDECAR = Object.freeze(['aztec-avm-runtime-historical']);

const isRev = (r) => typeof r === 'string' && /^[0-9a-f]{40}$/.test(r);
const nonEmpty = (s) => typeof s === 'string' && s.trim().length > 0;

/**
 * Whether `s` is an ISO calendar date, `YYYY-MM-DD`, naming a day that exists (`2026-02-30`
 * is not one). `source_display.nim`'s `isIsoDate` applies the same rule.
 */
export function isIsoDate(s) {
  const m = typeof s === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s) : null;
  if (!m) return false;
  const [y, mo, d] = m.slice(1).map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * Whether `r` is one review record: an object with a non-empty `id`, an ISO `date` and, optionally,
 * `bound`, the commit its review section binds (exactly 40 lowercase hex), and no other member.
 */
const isReviewRecord = (r) => r !== null && typeof r === 'object' && !Array.isArray(r)
  && nonEmpty(r.id) && isIsoDate(r.date)
  && Object.keys(r).every((k) => ['id', 'date', 'bound'].includes(k))
  && (r.bound === undefined || (typeof r.bound === 'string' && /^[0-9a-f]{40}$/.test(r.bound)));

/** The `aztec-avm-runtime` inputs `flake.lock` records for the root flake: `{input: rev}`. */
export function runtimeInputsOf(lock) {
  const out = {};
  const root = lock?.nodes?.[lock?.root ?? 'root'];
  for (const [input, node] of Object.entries(root?.inputs ?? {})) {
    const locked = typeof node === 'string' ? lock.nodes[node]?.locked : undefined;
    if (locked?.repo === 'aztec-avm-runtime') out[input] = locked.rev;
  }
  return out;
}

/**
 * Every way `table` breaks the trust table's rules, as `{check, what}` findings; empty when it
 * keeps them. `lock` is the parsed `flake.lock`. The checks, each with its own name:
 *
 * - `format`: the table states `SIDECAR_RUNTIMES_FORMAT`, and both lists are lists.
 * - `entry`: each entry names a non-empty `flakeInput` and one full lowercase `rev`.
 * - `reason`: each `allowListed` entry states a non-empty `reason`.
 * - `review`: each entry in both lists carries `review` with a non-empty `by` and a `record`
 *   list of one or more records, each `{id, date}` with a non-empty `id` and its own ISO date
 *   (`YYYY-MM-DD`): every review record is dated by itself, not by a date shared across them.
 * - `conditions`: where an entry carries `conditions`, it is a list of one or more non-empty
 *   strings (recorded verbatim from the review; no code acts on them).
 * - `both-lists`: no revision is in both lists.
 * - `input-classified`: every runtime input `flake.lock` records is either sidecar-writing or
 *   writes none (`SIDECAR_WRITING_INPUTS`, `RUNTIME_INPUTS_WRITING_NO_SIDECAR`).
 * - `pinned-writes-no-sidecar`: no `pinned` entry is for an input that writes no sidecar.
 * - `pinned-equals-lock`: `pinned` is exactly one entry per sidecar-writing input, at the
 *   revision `flake.lock` records for it.
 */
export function trustTableFindings(table, lock) {
  const findings = [];
  const find = (check, what) => findings.push({ check, what });
  if (table?.format !== SIDECAR_RUNTIMES_FORMAT) {
    find('format', `the table states format ${JSON.stringify(table?.format)}, not ${SIDECAR_RUNTIMES_FORMAT}`);
  }
  const lists = {};
  for (const member of ['pinned', 'allowListed']) {
    if (!Array.isArray(table?.[member])) {
      find('format', `\`${member}\` is not a list`);
      lists[member] = [];
    } else {
      lists[member] = table[member];
    }
  }
  for (const [member, list] of Object.entries(lists)) {
    list.forEach((e, i) => {
      const at = `${member}[${i}]`;
      if (!nonEmpty(e?.flakeInput)) find('entry', `${at} names no flake input`);
      if (!isRev(e?.rev)) find('entry', `${at} does not name one full lowercase revision`);
      if (member === 'allowListed' && !nonEmpty(e?.reason)) {
        find('reason', `${at} (${e?.rev}) states no reason`);
      }
      const r = e?.review;
      if (r === null || typeof r !== 'object' || Array.isArray(r)) {
        find('review', `${at} (${e?.rev}) carries no review`);
      } else {
        if (!nonEmpty(r.by)) find('review', `${at} (${e?.rev}) review states no \`by\``);
        // `record` lists the review records the entry was bound under: at least one, each
        // with its own id and the ISO date of that record, and optionally the commit its
        // review section binds (`bound`); no other member.
        if (!Array.isArray(r.record) || r.record.length === 0 || !r.record.every(isReviewRecord)) {
          find('review', `${at} (${e?.rev}) review states no \`record\` list of `
            + '`{id, date}` records, each with a non-empty id and an ISO date (and, '
            + 'optionally, `bound`: 40 lowercase hex), and nothing else');
        }
      }
      // `conditions`, where an entry carries them: the review's requirements, verbatim.
      if (e?.conditions !== undefined
          && (!Array.isArray(e.conditions) || e.conditions.length === 0 || !e.conditions.every(nonEmpty))) {
        find('conditions', `${at} (${e?.rev}) states \`conditions\` that are not a list of non-empty strings`);
      }
    });
  }
  const pinnedRevs = new Set(lists.pinned.map((e) => e?.rev));
  for (const e of lists.allowListed) {
    if (pinnedRevs.has(e?.rev)) find('both-lists', `${e.rev} is both pinned and allow-listed`);
  }
  const fromLock = runtimeInputsOf(lock);
  for (const input of Object.keys(fromLock)) {
    if (!SIDECAR_WRITING_INPUTS.includes(input) && !RUNTIME_INPUTS_WRITING_NO_SIDECAR.includes(input)) {
      find('input-classified', `flake input ${input} is a runtime input that is neither `
        + 'sidecar-writing nor known to write none');
    }
  }
  for (const e of lists.pinned) {
    if (!SIDECAR_WRITING_INPUTS.includes(e?.flakeInput)) {
      find('pinned-writes-no-sidecar', `pinned entry ${e?.flakeInput}=${e?.rev} is for an input `
        + 'that writes no sidecar');
    }
  }
  const want = SIDECAR_WRITING_INPUTS.filter((i) => i in fromLock).map((i) => `${i}=${fromLock[i]}`).sort();
  const have = lists.pinned.filter((e) => SIDECAR_WRITING_INPUTS.includes(e?.flakeInput))
    .map((e) => `${e.flakeInput}=${e.rev}`).sort();
  if (JSON.stringify(want) !== JSON.stringify(have)) {
    find('pinned-equals-lock', `pinned lists ${have.join(', ') || 'nothing'} for the sidecar-writing `
      + `inputs; flake.lock records ${want.join(', ') || 'nothing'}`);
  }
  return findings;
}
