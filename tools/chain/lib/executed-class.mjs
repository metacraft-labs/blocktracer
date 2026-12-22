// executed-class.mjs — THE CLASS A TRANSACTION EXECUTED AT AN ADDRESS, FROM THE CHAIN'S RECORD OF
// THE EXECUTION, NEVER FROM THE CONTRACT'S CURRENT CLASS.
//
// An Aztec contract can be upgraded: its instance then runs a later class, and the node answers
// `getContract(address)` (no block) with that LATER class. A tool that resolves a frozen capture's
// contracts that way proves an artifact against code the transaction never ran: measured on
// aztec-testnet, FeeJuice at 0x…03 executed class 0x1f85d8b9… in the captures and the unpinned
// query now answers 0x1fa4d16b…. Source-Resolution §4.4 names the sources, in order:
//
//   1. the capture's own record: a traced row's `artifacts[].contractClassId` for the address,
//      accepted only when the row's `contractReferenceBlock` is the row's own block (the replay
//      driver resolves each contract as of the settling block and says so there). It is preferred
//      to rule 3 for a reason beyond availability: it names the class the replay EXECUTED and whose
//      effects were compared with the chain's, so an upgrade landing later in the same block cannot
//      change it, while a block-pinned query answers the instance as of the block and would;
//   2. a capture-time node transcript (committed fixtures only; not read here);
//   3. a node query PINNED TO THE ROW'S BLOCK, `getContract(address, block)`, which a node answers
//      only while it still holds that block's state;
//   4. otherwise the class is REFUSED as `executed-class-unknown`.
//
// Never an unpinned query, never a sidecar measured after the fact.

export const EXECUTED_CLASS_UNKNOWN = 'executed-class-unknown';

const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

/**
 * The executed class id of `address` in traced row `row`, and where it came from:
 * `{ classId, from: 'capture' | 'node-at-block' }`, or `{ refused: EXECUTED_CLASS_UNKNOWN, detail }`.
 * `getContractAtBlock(address, blockNumber)` is a block-pinned instance query (`aztec_getContract`
 * with the block); it is never called without the row's block.
 */
export async function executedClassIdFor(row, address, getContractAtBlock) {
  const block = row?.blockNumber;
  const pinned = Array.isArray(row?.artifacts) && Number.isInteger(block)
    && row.contractReferenceBlock === block;
  if (pinned) {
    const own = row.artifacts.find((a) => sameHex(a?.address, address) && typeof a?.contractClassId === 'string');
    if (own) return { classId: own.contractClassId, from: 'capture' };
  }
  if (!Number.isInteger(block)) {
    return { refused: EXECUTED_CLASS_UNKNOWN, detail: 'the row names no block, so no block-pinned query can be made' };
  }
  let instance;
  try {
    instance = await getContractAtBlock(address, block);
  } catch (err) {
    return { refused: EXECUTED_CLASS_UNKNOWN,
      detail: `the capture recorded no class for it, and the node did not answer getContract at block ${block} `
        + `(${String(err?.message ?? err).slice(0, 200)})` };
  }
  const classId = instance?.currentContractClassId ?? instance?.contractClassId;
  if (typeof classId !== 'string') {
    return { refused: EXECUTED_CLASS_UNKNOWN,
      detail: `the capture recorded no class for it, and the node knows no instance at block ${block}` };
  }
  return { classId, from: 'node-at-block' };
}

/**
 * Whether a `getContractClass(classId)` answer can be the class executed at `block`: it names that
 * class, and, when it carries its registration block (`l2BlockNumber`), the class was registered at
 * or before `block` (a class registered later cannot have run then). The instance answer
 * (`getContract`) carries no block of its own, so there is nothing to compare there.
 */
export function classAnswerIsTheClass(answer, classId, block) {
  if (answer == null || !sameHex(String(answer.id ?? ''), classId)) return false;
  const registered = answer.l2BlockNumber;
  if (Number.isInteger(block) && Number.isInteger(registered) && registered > block) return false;
  return true;
}

// ── THE BINDING RULE FOR A ROW WHOSE EXECUTED CLASSES ARE NOT RECORDED ─────────────────────────
//
// Source-Resolution §4.4 ("A row whose executed classes are not recorded binds nothing at source
// level") and Chain-Data-Ingestion §2: such a row's classes are bound `unbound`, bytecode level
// only, with this reason shown, whatever their candidates would otherwise earn; and since a doubt gates display
// the source and debug display for them is WITHHELD. The row and its trace still ingest.
export const EXECUTED_CLASS_UNPINNED = 'executed-class-unpinned';
/** The executed-class sources §4.4 accepts, as `executedClassIdFor` names them. */
export const PINNED_EXECUTED_CLASS_SOURCES = Object.freeze(['capture', 'node-at-block']);

/**
 * Why no class of traced row `row` may be bound at source level, or `null`. `entries` are the
 * per-contract resolutions about to be bound (a sidecar's, each naming `executedClassFrom`), and
 * `positions` says whether positions are offered beside them.
 *
 * The same rule as `executedClassDoubt` in src/blocktracer/chain/source_display.nim, for a row in
 * the source-display rule's scope (this tool resolves only such rows). A missing statement is a
 * doubt:
 *
 *   - the producer flagged the row `executedClassUnpinned`;
 *   - the row carries its own `artifacts` record and that record does not pin the executed classes
 *     to the row's block (`contractReferenceBlock` absent or not its block, the list empty, or an
 *     entry naming no class) — caught even when the producer did not flag it;
 *   - the row carries its own pinned record and an entry names another class than that record
 *     names for the entry's address, whatever source it states (an entry repeating the record
 *     needs no source of its own: the record is its source);
 *   - the row carries no record of its own and there is no entry either;
 *   - positions are offered and there is no entry stating which classes they are in;
 *   - the row carries no record of its own and an entry names no class, or does not name one of
 *     the accepted sources of its executed class (a resolution measured by a resolver that used
 *     the contract's CURRENT class names none).
 */
export function executedClassDoubt(row, entries = [], positions = false) {
  if (row === null || typeof row !== 'object') return EXECUTED_CLASS_UNPINNED;
  if (row.executedClassUnpinned === true) return EXECUTED_CLASS_UNPINNED;
  const list = Array.isArray(entries) ? entries : [];
  if (positions && list.length === 0) return EXECUTED_CLASS_UNPINNED;
  const lower = (v) => (typeof v === 'string' ? v.toLowerCase() : '');
  if (Object.hasOwn(row, 'artifacts')) {
    const block = row.blockNumber;
    const recorded = Array.isArray(row.artifacts) && row.artifacts.length > 0
      && Number.isInteger(block) && row.contractReferenceBlock === block
      && row.artifacts.every((a) => typeof a?.contractClassId === 'string' && a.contractClassId !== '');
    if (!recorded) return EXECUTED_CLASS_UNPINNED;
    // An entry must repeat the record for its address: the record is its source.
    const agrees = (e) => row.artifacts.some((a) => lower(a?.address) !== ''
      && lower(a.address) === lower(e?.address) && lower(a.contractClassId) === lower(e?.contractClassId));
    return list.every(agrees) ? null : EXECUTED_CLASS_UNPINNED;
  }
  if (list.length === 0) return EXECUTED_CLASS_UNPINNED;
  for (const e of list) {
    if (typeof e?.contractClassId !== 'string' || e.contractClassId === ''
        || !PINNED_EXECUTED_CLASS_SOURCES.includes(e?.executedClassFrom)) return EXECUTED_CLASS_UNPINNED;
  }
  return null;
}
