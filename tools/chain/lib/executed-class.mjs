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
 * `getContractAtBlock(address, blockNumber)` is a block-pinned instance query (`node_getContract`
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
