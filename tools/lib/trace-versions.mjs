// Which trace record each transaction reads (Static-Site-Architecture §2.3b): the layer's
// version, or the one its own state entry names (`traceVersion`).

import { basename } from "node:path";

/** The transactions of the generation `current` serves whose trace record has a version of its
 *  own: Map of transaction key -> version. `readJson` takes a tree-relative path. */
export function ownTraceVersions(chain, current, readJson) {
  const own = new Map();
  const root = readJson(`d/${chain}/g/${current.generation}/root.json`);
  if (!root) throw new Error(`${chain}: the root of the generation ${current.generation} cannot be read`);
  for (const rel of root.maps?.txstate ?? []) {
    const doc = readJson(rel);
    if (!doc) throw new Error(`${chain}: the state entries at ${rel} cannot be read`);
    const entries = doc.states ? Object.entries(doc.states) : [[basename(rel, ".json"), doc]];
    for (const [tx, state] of entries) if (state.traceVersion) own.set(tx, state.traceVersion);
  }
  return own;
}
