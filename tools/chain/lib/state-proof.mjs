// state-proof.mjs — a historic state answer that proves itself (Chain-Data-Ingestion §4.9,
// limit 4, [status:proposed] 2026-12-27).
//
// The cross-check asks a second node every state question a replay asks. A public second node
// may keep only its last blocks of world state (the mainnet one: about 110), and at an older
// block it answers that its history was pruned. That answer is recognised here STRICTLY
// (`prunedAnswer`), and then the first node's answer is used only when it proves itself:
//   - the header of the block asked is the same on both nodes (`headersAgree`, the caller asks);
//   - the witness's sibling path, from its leaf's hash, leads to the root of its tree in that
//     header (`verifyWitness`), hashed with upstream's own per-tree hashers;
//   - the leaf is the right one: a public-data slot's own leaf or its low leaf, the nullifier
//     asked or the low leaf that brackets it, the note hash or L1-to-L2 message asked.
// A null answer ("not in the tree") carries no proof. A nullifier said to be absent is proven by
// its low leaf (`absenceProofRequest`); every other null is UNPROVABLE, which defers the
// transaction (the caller's rule), never accepts it.
//
// The classes come from the RUNTIME's node_modules, as lib/body-proxy.mjs loads them: this
// repository carries no Aztec dependency, and the hashing must be the protocol's own.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

/** The five witness methods: the only answers that may be "pruned" and then proven. */
export const WITNESS_METHODS = Object.freeze(new Set([
  'aztec_getPublicDataWitness',
  'aztec_getNullifierMembershipWitness',
  'aztec_getLowNullifierMembershipWitness',
  'aztec_getNoteHashMembershipWitness',
  'aztec_getL1ToL2MessageMembershipWitness',
]));

/** The node's own error for a block below its kept history (aztec-packages world state). */
export const PRUNED_CODE = -32702;
const PRUNED_RE = /^Unable to find leaf for block (\d+) in the archive tree: world state history has been pruned to block (\d+)$/;

/** The block a witness request names, when it names one by number; otherwise null. A hash, an
 *  archive root or a tag ('latest') is not a height the pruning rule can be checked against. */
export function askedBlock(params) {
  const b = Array.isArray(params) ? params[0] : undefined;
  const n = typeof b === 'number' ? b : (b && typeof b === 'object' && Object.keys(b).length === 1
    && typeof b.number === 'number' ? b.number : NaN);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * Is `answer` (a JSON-RPC response object) the second node saying it has pruned the block asked?
 * All of: a witness method, a numeric block, error code -32702, the exact wording, the same
 * block in the wording, and a pruning height ABOVE that block. Anything else is not "pruned"
 * (and the caller treats a difference as a difference).
 * @returns {{ prunedTo: number, block: number } | null}
 */
export function prunedAnswer(method, params, answer) {
  if (!WITNESS_METHODS.has(method)) return null;
  const block = askedBlock(params);
  if (block === null) return null;
  const e = answer?.error;
  if (!e || e.code !== PRUNED_CODE || typeof e.message !== 'string' || 'result' in (answer ?? {})) return null;
  const m = PRUNED_RE.exec(e.message);
  if (!m || Number(m[1]) !== block) return null;
  const prunedTo = Number(m[2]);
  return prunedTo > block ? { prunedTo, block } : null;
}

/** Two headers are the same header: every member, in a canonical spelling, except a client's
 *  own memo fields (a leading `_`, e.g. `_cachedHash`), which are not part of the header. */
export function headersAgree(a, b, canonicalJson) {
  const strip = (h) => (h && typeof h === 'object' && !Array.isArray(h)
    ? Object.fromEntries(Object.entries(h).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [k, strip(v)]))
    : Array.isArray(h) ? h.map(strip) : h);
  return a !== undefined && a !== null && b !== undefined && b !== null
    && canonicalJson(strip(a)) === canonicalJson(strip(b));
}

/** The request that proves a nullifier ABSENT at the same block: its low leaf. */
export function absenceProofRequest(params, id) {
  return { jsonrpc: '2.0', id, method: 'aztec_getLowNullifierMembershipWitness', params };
}

/** Load the runtime's own classes and hashers (v6 `@aztec-labs`/`@aztec-foundation` first, then v5 `@aztec`). */
export async function loadProofKit(runtime) {
  const at = (p) => pathToFileURL(resolve(runtime, 'replay/node_modules', p)).href;
  const load = async (candidates, what) => {
    let last;
    for (const c of candidates) { try { return await import(at(c)); } catch (err) { last = err; } }
    throw new Error(`state-proof: no ${what} in ${runtime}/replay/node_modules (tried ${candidates.join(', ')}): ${last?.message ?? last}`);
  };
  const { BarretenbergSync } = await load(['@aztec-foundation/bb.js/dest/node/index.js', '@aztec/bb.js/dest/node/index.js'], 'bb.js');
  await BarretenbergSync.initSingleton();
  const pick = (rel) => [`@aztec-labs/${rel}`, `@aztec/${rel}`];
  const { PublicDataWitness } = await load(pick('stdlib/dest/trees/public_data_witness.js'), 'PublicDataWitness');
  const { NullifierMembershipWitness } = await load(pick('stdlib/dest/trees/nullifier_membership_witness.js'), 'NullifierMembershipWitness');
  const { computeMerkleHash, computeNullifierMerkleHash, computePublicDataMerkleHash } = await load(pick('stdlib/dest/hash/hash.js'), 'the tree hashers');
  const { computeRootFromSiblingPath, SiblingPath } = await load([...pick('foundation/dest/trees/sibling_path.js'), '@aztec-foundation/foundation/dest/trees/sibling_path.js'], 'SiblingPath');
  const { MembershipWitness } = await load([...pick('foundation/dest/trees/membership_witness.js'), '@aztec-foundation/foundation/dest/trees/membership_witness.js'], 'MembershipWitness');
  const { poseidon2Hash } = await load([...pick('foundation/dest/crypto/poseidon/index.js'), '@aztec-foundation/foundation/dest/crypto/poseidon/index.js'], 'poseidon2');
  const { Fr } = await load([...pick('foundation/dest/curves/bn254/index.js'), '@aztec-foundation/foundation/dest/curves/bn254/index.js'], 'Fr');
  const C = await load(pick('constants/dest/constants.gen.js'), 'constants');
  return { PublicDataWitness, NullifierMembershipWitness, computeMerkleHash, computeNullifierMerkleHash,
    computePublicDataMerkleHash, computeRootFromSiblingPath, SiblingPath, MembershipWitness, poseidon2Hash, Fr,
    NOTE_HASH_TREE_HEIGHT: C.NOTE_HASH_TREE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT: C.L1_TO_L2_MSG_TREE_HEIGHT };
}

const big = (x) => (typeof x === 'bigint' ? x : x.toBigInt());
const hex = (buf) => `0x${Buffer.from(buf).toString('hex')}`;

/** An indexed leaf's place relative to `key`: its own (`member`), its low leaf (`low`), or neither. */
function bracket(leafKey, nextKey, key) {
  if (leafKey === key) return 'member';
  if (leafKey < key && (nextKey === 0n || key < nextKey)) return 'low';
  return 'neither';
}

/**
 * Does `result` (the first node's JSON answer to `method(params)`) prove itself against `header`
 * (the block's header, as both nodes gave it)?
 * @returns {Promise<{ ok: true } | { ok: false, contradiction: boolean, why: string }>}
 *   `contradiction`: the answer is FALSE (a wrong leaf, a path to another root): stop the run.
 *   Otherwise it merely carries no proof (a null): defer the transaction.
 */
export async function verifyWitness(kit, method, params, result, header) {
  const no = (why) => ({ ok: false, contradiction: true, why });
  const unprovable = (why) => ({ ok: false, contradiction: false, why });
  const state = header?.state;
  if (!state?.partial || !state?.l1ToL2MessageTree) return no('the header carries no state roots');
  if (result === null || result === undefined) {
    return unprovable(`${method} answered "not in the tree", which carries no proof`);
  }
  const key = (() => { try { return big(kit.Fr.fromString(String(params?.[1]))); } catch { return null; } })();
  if (key === null) return no(`${method}: the value asked is not a field element`);
  // THE ROOT BY BIGINT INDEX: upstream's computeRootFromSiblingPath shifts the index with JS's
  // 32-bit `>>=`, which is wrong from leaf 2^31 on, and these trees are 40 high.
  const rootOf = async (leafHash, path, index, hasher) => {
    let i = BigInt(index), node = Buffer.from(leafHash);
    if (i < 0n || i >= (1n << BigInt(path.length))) return 'an index outside the tree';
    for (const sib of path) {
      node = (await ((i & 1n) ? hasher(sib, node) : hasher(node, sib))).toBuffer();
      i >>= 1n;
    }
    return hex(node);
  };
  const parse = async (schema, v) => { try { return await schema.parseAsync(v); } catch (e) { return { bad: e.message }; } };

  if (method === 'aztec_getPublicDataWitness') {
    const w = await parse(kit.PublicDataWitness.schema, result);
    if (w.bad) return no(`public data witness does not parse: ${w.bad}`);
    const p = w.leafPreimage;
    const where = bracket(big(p.leaf.slot), big(p.nextKey), key);
    if (where === 'neither') return no('public data witness: its leaf is neither the slot asked nor its low leaf');
    const leafHash = (await kit.poseidon2Hash(p.toHashInputs())).toBuffer();
    const root = await rootOf(leafHash, w.siblingPath.toBufferArray(), w.index, kit.computePublicDataMerkleHash);
    return root === state.partial.publicDataTree.root ? { ok: true }
      : no(`public data witness: its path leads to ${root}, not the header's public data root`);
  }
  if (method === 'aztec_getNullifierMembershipWitness' || method === 'aztec_getLowNullifierMembershipWitness') {
    const w = await parse(kit.NullifierMembershipWitness.schema, result);
    if (w.bad) return no(`nullifier witness does not parse: ${w.bad}`);
    const p = w.leafPreimage;
    const where = bracket(big(p.leaf.nullifier), big(p.nextKey), key);
    // A low-nullifier answer holding the nullifier itself is no honest answer: upstream's
    // getLowNullifierMembershipWitness throws when the nullifier is already in the tree
    // (stdlib interfaces/aztec-node.d.ts, "non-inclusion cannot be proven").
    const want = method === 'aztec_getNullifierMembershipWitness' ? 'member' : 'low';
    if (where !== want) {
      return no(`${method}: its leaf is ${where === 'neither' ? 'neither the nullifier nor its low leaf' : `the ${where} leaf, not the ${want} leaf`}`);
    }
    const leafHash = (await kit.poseidon2Hash(p.toHashInputs())).toBuffer();
    const root = await rootOf(leafHash, w.siblingPath.toBufferArray(), w.index, kit.computeNullifierMerkleHash);
    return root === state.partial.nullifierTree.root ? { ok: true }
      : no(`nullifier witness: its path leads to ${root}, not the header's nullifier root`);
  }
  if (method === 'aztec_getNoteHashMembershipWitness') {
    const w = await parse(kit.MembershipWitness.schemaFor(kit.NOTE_HASH_TREE_HEIGHT), result);
    if (w.bad) return no(`note hash witness does not parse: ${w.bad}`);
    const leaf = kit.Fr.fromString(String(params[1])).toBuffer();
    const path = w.siblingPath.map((f) => f.toBuffer());
    const root = await rootOf(leaf, path, w.leafIndex, kit.computeMerkleHash);
    return root === state.partial.noteHashTree.root ? { ok: true }
      : no(`note hash witness: its path from the note hash asked leads to ${root}, not the header's note hash root`);
  }
  if (method === 'aztec_getL1ToL2MessageMembershipWitness') {
    if (!Array.isArray(result) || result.length !== 2) return no('L1-to-L2 witness is not [index, siblingPath]');
    let path;
    try { path = kit.SiblingPath.schemaFor(kit.L1_TO_L2_MSG_TREE_HEIGHT).parse(result[1]).toBufferArray(); }
    catch (e) { return no(`L1-to-L2 witness path does not parse: ${e.message}`); }
    // THE INDEX AS THE RUNTIME READS IT (a whole number, or its decimal or hex string): nothing
    // else is proven and then served, only for the runtime's own parser to refuse it.
    const raw = result[0];
    const isIndex = (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0)
      || (typeof raw === 'string' && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(raw));
    if (!isIndex) return no('L1-to-L2 witness index is not a whole number');
    const index = BigInt(raw);
    const leaf = kit.Fr.fromString(String(params[1])).toBuffer();
    const root = await rootOf(leaf, path, index, kit.computeMerkleHash);
    return root === state.l1ToL2MessageTree.root ? { ok: true }
      : no(`L1-to-L2 witness: its path from the message asked leads to ${root}, not the header's L1-to-L2 root`);
  }
  return no(`${method} is not a witness method`);
}
