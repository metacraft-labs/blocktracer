// sui-packages.mjs — a Sui package's identity, read from the chain's own object bytes.
//
// ── WHAT IT ANSWERS ───────────────────────────────────────────────────────────────────
//
// Source resolution on Move resolves every package the execution ENTERED, and the package
// that ran is the one to resolve, not the latest one published. On Sui an upgrade publishes
// a new package object at a new id, so two ids name a package:
//
//   storage id   the object id of the package version that ran. The recorder's frames
//                carry it as `version_id`, and `sui replay` writes a package's modules under
//                `0x<storage id>/bytecode/<module>.mvb`.
//   original id  the id of the package's FIRST version, which every module's bytecode names
//                as its own address (the "runtime id"). The recorder's frames carry it as
//                `module.address`.
//
// They are equal for a package never upgraded, and for the system packages (0x1, 0x2, 0x3,
// …), which are upgraded in place: the same id at increasing versions. So a storage id is
// the identity of the code that ran for every package except a system one, where the
// VERSION is what tells two frameworks apart.
//
// This module decodes the package objects themselves — the `objectBcs` that `sui replay`
// read over GraphQL (`multiGetObjects { address version objectBcs }`) and that the capture's
// transcript keeps verbatim — into that identity: storage id, original id, version, every
// module's bytes and SHA-256, the type-origin table and the linkage table. It reads files
// and bytes and nothing else: no network, no toolchain.
//
// ── THE LAYOUT, FROM SUI'S OWN TYPES ──────────────────────────────────────────────────
//
// An object's BCS is `ObjectInner { data: Data, owner: Owner, previous_transaction:
// TransactionDigest, storage_rebate: u64 }`, with `enum Data { Move(MoveObject),
// Package(MovePackage) }`, and `MovePackage { id: ObjectID, version: SequenceNumber,
// module_map: BTreeMap<String, Vec<u8>>, type_origin_table: Vec<TypeOrigin>,
// linkage_table: BTreeMap<ObjectID, UpgradeInfo> }`, at the release `sui replay` is pinned
// to (`tools/chain/nix/sui.nix`, mainnet-v1.81.1):
//
//   https://github.com/MystenLabs/sui/blob/mainnet-v1.81.1/crates/sui-types/src/object.rs
//     (`ObjectInner`, `Data`, `Owner`)
//   https://github.com/MystenLabs/sui/blob/mainnet-v1.81.1/crates/sui-types/src/move_package.rs
//     (`MovePackage`, `TypeOrigin`, `UpgradeInfo`, `original_package_id`)
//   https://github.com/MystenLabs/sui/blob/mainnet-v1.81.1/crates/sui-types/src/base_types.rs
//     (`ObjectID`/`SuiAddress`: 32 raw bytes; `SequenceNumber`: u64)
//   https://github.com/MystenLabs/sui/blob/mainnet-v1.81.1/crates/sui-types/src/digests.rs
//     (`Digest`: `[u8; 32]` serialized as `Bytes`, so a length-prefixed byte vector in BCS)
//
// BCS itself: https://github.com/diem/bcs (a map is a ULEB length and its entries in
// strictly increasing order of their key's serialized bytes; an enum is a ULEB variant
// index; integers are little-endian). A decoder that accepted a map out of order, a
// truncated object or a trailing byte would accept bytes Sui's own decoder refuses, so all
// three are refused here.
//
// ── THE ORIGINAL ID, AS SUI COMPUTES IT ───────────────────────────────────────────────
//
// `MovePackage::original_package_id` returns the package id when the version is 1, and
// otherwise the address the first module names as its own. This module reads that address
// out of EVERY module's bytecode (the Move binary format's module-handle table, indexed by
// the self-handle index after the tables; the layout is
// https://github.com/MystenLabs/sui/blob/mainnet-v1.81.1/external-crates/move/crates/move-binary-format/src/deserializer.rs
// `VersionedBinary::initialize`, `load_module_handles`, `load_address_identifiers`), and
// refuses a package whose modules disagree, whose self name is not its map key, or whose
// version-1 modules name an address other than the package id. Each of those is a package
// Sui could not have published, so an identity built from one would be a guess.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { Bcs } from './aptos-source.mjs';

/** A package identity's own format tag, so a consumer can tell it from a guess. */
export const PACKAGE_IDENTITY_FORMAT = 'blocktracer/sui-package-identity@1';

/** The version every non-system package is published at (`OBJECT_START_VERSION`). */
export const OBJECT_START_VERSION = 1;

/**
 * The system packages, upgraded in place at their own id: the Move stdlib, the Sui
 * framework, Sui system, DeepBook and Bridge
 * (https://github.com/MystenLabs/sui/blob/mainnet-v1.81.1/crates/sui-types/src/lib.rs,
 * `SYSTEM_PACKAGE_ADDRESSES`).
 */
export const SYSTEM_PACKAGE_IDS = Object.freeze(['0x1', '0x2', '0x3', '0xb', '0xdee9']
  .map((a) => normalizeId(a)));

/** A Sui object id as `0x` and 64 lowercase hex digits; anything else is refused. */
export function normalizeId(a) {
  const hex = String(a).replace(/^0[xX]/, '').toLowerCase();
  if (!/^[0-9a-f]{1,64}$/.test(hex)) throw new Error(`not a Sui object id: '${a}'`);
  return `0x${hex.padStart(64, '0')}`;
}

export const isSystemPackage = (id) => SYSTEM_PACKAGE_IDS.includes(normalizeId(id));

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const hex = (b) => `0x${Buffer.from(b).toString('hex')}`;
const ADDRESS_BYTES = 32;

/** A u64 as a JS number, refused when it does not fit one exactly. */
function safeU64(v, what) {
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${what} ${v} exceeds 2^53`);
  return Number(v);
}

/** A BTreeMap: entries in STRICTLY increasing order of the key's serialized bytes. */
function bcsMap(r, readKey, readValue, what) {
  const n = r.uleb();
  const out = [];
  let prev = null;
  for (let i = 0; i < n; i++) {
    const at = r.o;
    const key = readKey(r);
    const keyBytes = r.b.subarray(at, r.o);
    if (prev !== null && Buffer.compare(prev, keyBytes) >= 0) {
      throw new Error(`BCS: ${what} keys are not in strictly increasing order at entry ${i}`);
    }
    prev = keyBytes;
    out.push([key, readValue(r)]);
  }
  return out;
}

const address = (r) => hex(r.bytes(ADDRESS_BYTES));

/** `enum Owner` (object.rs), every variant whose payload is fixed-size. */
function owner(r) {
  const tag = r.uleb();
  switch (tag) {
    case 0: return { kind: 'AddressOwner', address: address(r) };
    case 1: return { kind: 'ObjectOwner', address: address(r) };
    case 2: return { kind: 'Shared', initialSharedVersion: safeU64(r.u64(), 'version') };
    case 3: return { kind: 'Immutable' };
    case 4: return { kind: 'ConsensusAddressOwner',
                     startVersion: safeU64(r.u64(), 'version'), owner: address(r) };
    default:
      // `Party` (5) carries a permission table no package can have: a package is always
      // Immutable. Refusing it keeps this decoder from guessing at a layout it never read.
      throw new Error(`BCS: owner variant ${tag} is not one a package can carry`);
  }
}

/**
 * The address a Move module names as its own, and its own name, read from the binary
 * format: magic, version, the table headers, then (version ≥ 5) the self module-handle
 * index right after the tables' content.
 */
export function moduleSelfId(bytes) {
  const b = Buffer.from(bytes);
  if (b.length < 8 || b.readUInt32BE(0) !== 0xa11ceb0b) {
    throw new Error('module: not Move bytecode (bad magic)');
  }
  const flavored = b.readUInt32LE(4);
  const version = flavored <= 6 ? flavored : flavored & 0x00ffffff;
  if (version < 5) throw new Error(`module: binary version ${version} is below 5`);
  const r = new Bcs(b);
  r.o = 8;
  const tableCount = r.uleb();
  const tables = new Map();
  let size = 0;
  for (let i = 0; i < tableCount; i++) {
    const kind = r.u8();
    const offset = r.uleb();
    const count = r.uleb();
    if (tables.has(kind)) throw new Error(`module: table ${kind} appears twice`);
    tables.set(kind, { offset, count });
    size = Math.max(size, offset + count);
  }
  const data = r.o;
  if (data + size > b.length) throw new Error('module: tables run past the end');
  const table = (kind) => {
    const t = tables.get(kind);
    if (t === undefined) throw new Error(`module: no table ${kind}`);
    return new Bcs(b.subarray(data + t.offset, data + t.offset + t.count));
  };
  const self = new Bcs(b);
  self.o = data + size;
  const selfIdx = self.uleb();
  // MODULE_HANDLES = 0x1, IDENTIFIERS = 0x7, ADDRESS_IDENTIFIERS = 0x8 (file_format_common.rs).
  const handles = table(0x1);
  const list = [];
  while (handles.o < handles.b.length) list.push({ address: handles.uleb(), name: handles.uleb() });
  const idents = table(0x7);
  const names = [];
  while (idents.o < idents.b.length) names.push(idents.str());
  const addrs = table(0x8);
  if (addrs.b.length % ADDRESS_BYTES !== 0) throw new Error('module: bad address pool size');
  const handle = list[selfIdx];
  if (handle === undefined || handle.address * ADDRESS_BYTES >= addrs.b.length
      || names[handle.name] === undefined) {
    throw new Error(`module: self handle ${selfIdx} is out of range`);
  }
  addrs.o = handle.address * ADDRESS_BYTES;
  return { address: hex(addrs.bytes(ADDRESS_BYTES)), name: names[handle.name], binaryVersion: version };
}

/**
 * Decode one object's BCS (a Buffer, or the base64 string GraphQL's `objectBcs` carries).
 * Returns `{ kind: 'not-a-package', variant: 'Move' }` for a Move object, or a package
 * identity:
 *
 *   { format, kind: 'package', storageId, originalId, version, system,
 *     modules: [{ name, bytes: Buffer, sha256, binaryVersion }],
 *     typeOrigins: [{ module, datatype, package }],
 *     linkage: [{ originalId, storageId, version }],
 *     owner, previousTransaction, storageRebate }
 *
 * Throws on bytes Sui's decoder would refuse: a truncated object, a trailing byte, a map out
 * of order, or modules that disagree about the package they belong to.
 */
export function decodeObjectBcs(input) {
  const buf = typeof input === 'string' ? Buffer.from(input, 'base64') : Buffer.from(input);
  const r = new Bcs(buf);
  const variant = r.uleb();
  if (variant === 0) return { kind: 'not-a-package', variant: 'Move' };
  if (variant !== 1) throw new Error(`BCS: Data variant ${variant} is neither Move nor Package`);

  const storageId = address(r);
  const version = safeU64(r.u64(), 'package version');
  const moduleMap = bcsMap(r, (x) => x.str(), (x) => Buffer.from(x.vecBytes()), 'module_map');
  const typeOrigins = r.vec((x) => ({ module: x.str(), datatype: x.str(), package: address(x) }));
  const linkage = bcsMap(r, address, (x) => ({ storageId: address(x),
                                               version: safeU64(x.u64(), 'linkage version') }),
                         'linkage_table')
    .map(([originalId, info]) => ({ originalId, ...info }));
  const own = owner(r);
  const previousTransaction = r.vecBytes();
  if (previousTransaction.length !== 32) {
    throw new Error(`BCS: previous_transaction is ${previousTransaction.length} bytes, not 32`);
  }
  const storageRebate = r.u64().toString();
  r.end();

  if (moduleMap.length === 0) throw new Error(`package ${storageId} has no modules`);
  const modules = moduleMap.map(([name, bytes]) => {
    const self = moduleSelfId(bytes);
    if (self.name !== name) {
      throw new Error(`package ${storageId}: module '${name}' names itself '${self.name}'`);
    }
    return { name, bytes, sha256: sha256(bytes), binaryVersion: self.binaryVersion,
             selfAddress: self.address };
  });
  const selfAddresses = new Set(modules.map((m) => m.selfAddress));
  if (selfAddresses.size !== 1) {
    throw new Error(`package ${storageId}: its modules name ${selfAddresses.size} different `
      + `addresses (${[...selfAddresses].join(', ')}), so it has no one original id`);
  }
  // `original_package_id`: the package id at version 1, otherwise the first module's address.
  const originalId = version === OBJECT_START_VERSION ? storageId : modules[0].selfAddress;
  if (modules[0].selfAddress !== originalId) {
    throw new Error(`package ${storageId} at version 1 has modules at ${modules[0].selfAddress}`);
  }
  return {
    format: PACKAGE_IDENTITY_FORMAT,
    kind: 'package',
    storageId,
    originalId,
    version,
    system: isSystemPackage(storageId),
    modules: modules.map(({ selfAddress, ...m }) => m),
    typeOrigins,
    linkage,
    owner: own,
    previousTransaction: hex(previousTransaction),
    storageRebate,
  };
}

/** A key that tells two versions of one system package apart: `<storage id>@<version>`. */
export const packageKey = (p) => `${p.storageId}@${p.version}`;

/**
 * Every package object a GraphQL transcript directory holds (`<dir>/calls/*.json`, as
 * `sui-graphql-transcript.mjs` writes them), decoded. Returns a Map from storage id to the
 * list of identities read at that id, oldest version first: one entry for an ordinary
 * package, and one per version for a system package read at more than one.
 *
 * Each object is checked against the read that returned it: the id and version GraphQL
 * reported beside `objectBcs` must be the ones the bytes carry.
 */
export function packagesFromTranscript(dir) {
  const callsDir = join(dir, 'calls');
  const byKey = new Map();
  let objects = 0;
  let notPackages = 0;
  for (const f of readdirSync(callsDir).filter((n) => n.endsWith('.json')).sort()) {
    const call = JSON.parse(readFileSync(join(callsDir, f), 'utf8'));
    const answers = call.response?.data?.multiGetObjects;
    if (!Array.isArray(answers)) continue;
    for (const o of answers) {
      if (o === null || o.objectBcs == null) continue;
      objects++;
      let p;
      try {
        p = decodeObjectBcs(o.objectBcs);
      } catch (e) {
        throw new Error(`${basename(f)}: object ${o.address}@${o.version}: ${e.message}`);
      }
      if (p.kind !== 'package') { notPackages++; continue; }
      if (p.storageId !== normalizeId(o.address) || p.version !== Number(o.version)) {
        throw new Error(`${basename(f)}: GraphQL answered ${o.address}@${o.version} with the `
          + `bytes of package ${p.storageId}@${p.version}`);
      }
      const prior = byKey.get(packageKey(p));
      if (prior !== undefined && !samePackage(prior, p)) {
        throw new Error(`${basename(f)}: ${packageKey(p)} was read twice with different bytes`);
      }
      byKey.set(packageKey(p), p);
    }
  }
  const out = new Map();
  for (const p of [...byKey.values()].sort((a, b) => a.version - b.version)) {
    if (!out.has(p.storageId)) out.set(p.storageId, []);
    out.get(p.storageId).push(p);
  }
  Object.defineProperty(out, 'reads', { value: { objects, notPackages }, enumerable: false });
  return out;
}

const samePackage = (a, b) => a.modules.length === b.modules.length
  && a.modules.every((m, i) => m.name === b.modules[i].name && m.sha256 === b.modules[i].sha256)
  && JSON.stringify(a.linkage) === JSON.stringify(b.linkage);

/**
 * What one entry of the executed record names: `{ storageId, module, runtimeId }`.
 *
 *   - a replay-directory path, `0x<storage id>/bytecode/<module>.mvb` (or `.mv`/`.json`),
 *     as the recorder interns it (`runtimeId` is not in a path, so it is null);
 *   - a trace frame, `{ module: { address, name }, version_id }` (move_types.rs `Frame`):
 *     `version_id` is the storage id and `module.address` the runtime (original) id.
 *
 * A frame without `version_id` is refused rather than keyed by its module address: that
 * address is the ORIGINAL id, and resolving by it would resolve an upgraded package's first
 * version instead of the one that ran.
 */
export function executedEntry(e) {
  if (typeof e === 'string') {
    const m = /^(0x[0-9a-fA-F]{1,64})\/bytecode\/([A-Za-z_][A-Za-z0-9_]*)\.(?:mvb|mv|json)$/.exec(e);
    if (m === null) throw new Error(`'${e}' is not a replay-directory module path`);
    return { storageId: normalizeId(m[1]), module: m[2], runtimeId: null };
  }
  if (e && typeof e === 'object' && e.module && typeof e.module.name === 'string') {
    if (typeof e.version_id !== 'string' || e.version_id === '') {
      throw new Error(`frame ${e.module.address}::${e.module.name} carries no version_id; `
        + 'its module address is the original id, which does not name the version that ran');
    }
    return { storageId: normalizeId(e.version_id), module: e.module.name,
             runtimeId: normalizeId(e.module.address) };
  }
  throw new Error(`${JSON.stringify(e)?.slice(0, 120)} is neither a module path nor a frame`);
}

/**
 * The package identities the execution entered, one per storage id, in order of first
 * entry. `executed` is the executed record — the module paths a trace's steps landed in, or
 * the trace's frames — never the transaction's entry call. `packages` is what
 * `packagesFromTranscript` returns. `version`, when given, picks a system package's version
 * (the one the transaction's epoch ran); a system package read at more than one version and
 * no version given is refused rather than guessed.
 *
 * Each entry is checked against the package it names: the module must be one of the
 * package's modules, and a frame's runtime id must be the package's original id.
 */
export function enteredPackages(executed, packages, { versionOf = () => null } = {}) {
  const out = new Map();
  for (const e of executed) {
    const x = executedEntry(e);
    let p = out.get(x.storageId);
    if (p === undefined) {
      const candidates = packages.get(x.storageId) ?? [];
      const want = versionOf(x.storageId);
      const pick = want === null ? candidates : candidates.filter((c) => c.version === want);
      if (pick.length === 0) {
        throw new Error(`the execution entered ${x.storageId}${want === null ? '' : `@${want}`}, `
          + 'which the transcript holds no package object for');
      }
      if (pick.length > 1) {
        throw new Error(`${x.storageId} was read at versions ${pick.map((c) => c.version)
          .join(', ')}; say which one the transaction ran`);
      }
      p = pick[0];
      out.set(x.storageId, p);
    }
    if (!p.modules.some((m) => m.name === x.module)) {
      throw new Error(`the execution entered ${x.storageId}::${x.module}, which package `
        + `${packageKey(p)} does not contain`);
    }
    if (x.runtimeId !== null && x.runtimeId !== p.originalId) {
      throw new Error(`a frame names runtime id ${x.runtimeId} for storage id ${x.storageId}, `
        + `whose original id is ${p.originalId}`);
    }
  }
  return [...out.values()];
}

/**
 * The storage id and version a package links a dependency at, by the dependency's ORIGINAL
 * id, or null when it does not link it. System packages appear in linkage tables too, at
 * the version the package was published against; at run time a system package is loaded at
 * the version the epoch runs instead, so for one the entry records the build, not the run.
 */
export function linkedDependency(pkg, originalId) {
  const want = normalizeId(originalId);
  const hit = pkg.linkage.find((l) => l.originalId === want);
  return hit === undefined ? null : { storageId: hit.storageId, version: hit.version };
}

// ── THE SAME FACTS, AS SUI'S GRAPHQL SERVICE REPORTS THEM ──────────────────────────────
//
// GraphQL's `object(address, version) { asMovePackage { … } }` reports a package's
// modules, linkage and type origins from the service's own index, and `packageAt(version:
// 1) { address }` names its original id. Those are the facts this module decodes out of
// the object bytes, reported by a second reader, so comparing the two checks the decoder
// against the chain rather than against itself. The service's answer is reduced to
// `packageFacts` (module bytes as SHA-256, type origins as one digest over their sorted
// lines) so a committed reading stays small.

const canonicalTypeOrigins = (list) => sha256(list
  .map((t) => `${t.module}::${t.datatype}@${normalizeId(t.package)}`).sort().join('\n'));

/** The comparable facts of a decoded identity. */
export function packageFacts(p) {
  return {
    storageId: p.storageId,
    version: p.version,
    originalId: p.originalId,
    modules: p.modules.map((m) => ({ name: m.name, sha256: m.sha256 }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    linkage: p.linkage.map((l) => ({ originalId: l.originalId, storageId: l.storageId,
                                     version: l.version }))
      .sort((a, b) => (a.originalId < b.originalId ? -1 : 1)),
    typeOrigins: { count: p.typeOrigins.length, sha256: canonicalTypeOrigins(p.typeOrigins) },
  };
}

/**
 * The same facts from GraphQL answers: `object` is `object(address, version)` with
 * `version`, `asMovePackage { linkage { originalId upgradedId version } typeOrigins {
 * module struct definingId } }`, `modules` every `{ name bytes }` node across its pages,
 * and `originalId` the address `packageAt(version: 1)` answered.
 */
export function graphqlPackageFacts({ object, modules, originalId }) {
  const pkg = object.asMovePackage;
  if (pkg == null) throw new Error(`${object.address}@${object.version} is not a package`);
  return {
    storageId: normalizeId(object.address),
    version: Number(object.version),
    originalId: normalizeId(originalId),
    modules: modules.map((m) => ({ name: m.name, sha256: sha256(Buffer.from(m.bytes, 'base64')) }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    linkage: (pkg.linkage ?? []).map((l) => ({ originalId: normalizeId(l.originalId),
                                               storageId: normalizeId(l.upgradedId),
                                               version: Number(l.version) }))
      .sort((a, b) => (a.originalId < b.originalId ? -1 : 1)),
    typeOrigins: {
      count: (pkg.typeOrigins ?? []).length,
      sha256: canonicalTypeOrigins((pkg.typeOrigins ?? []).map((t) => ({
        module: t.module, datatype: t.struct, package: t.definingId }))),
    },
  };
}

/** Every way two fact sets disagree, as sentences; empty means they agree. */
export function compareFacts(decoded, reported) {
  const out = [];
  for (const k of ['storageId', 'version', 'originalId']) {
    if (decoded[k] !== reported[k]) out.push(`${k}: decoded ${decoded[k]}, reported ${reported[k]}`);
  }
  const names = (l) => l.map((m) => m.name).join(',');
  if (names(decoded.modules) !== names(reported.modules)) {
    out.push(`module names: decoded [${names(decoded.modules)}], reported [${names(reported.modules)}]`);
  } else {
    decoded.modules.forEach((m, i) => {
      if (m.sha256 !== reported.modules[i].sha256) out.push(`module ${m.name}: bytes differ`);
    });
  }
  if (JSON.stringify(decoded.linkage) !== JSON.stringify(reported.linkage)) {
    out.push('linkage tables differ');
  }
  if (JSON.stringify(decoded.typeOrigins) !== JSON.stringify(reported.typeOrigins)) {
    out.push('type origin tables differ');
  }
  return out;
}

// ── THE INVERSE, FOR THE ROUND TRIP ───────────────────────────────────────────────────

const uleb = (n) => {
  const out = [];
  do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return Buffer.from(out);
};
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const addr = (a) => Buffer.from(normalizeId(a).slice(2), 'hex');
const str = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([uleb(b.length), b]); };

/**
 * A package identity back to the object BCS it was decoded from. Entries are written in
 * the order the identity holds them, so an identity whose maps were reordered encodes to
 * bytes the decoder refuses — which is how the selftest builds that input.
 */
export function encodePackageObject(p) {
  const ownerBytes = {
    AddressOwner: () => Buffer.concat([uleb(0), addr(p.owner.address)]),
    ObjectOwner: () => Buffer.concat([uleb(1), addr(p.owner.address)]),
    Shared: () => Buffer.concat([uleb(2), u64(p.owner.initialSharedVersion)]),
    Immutable: () => uleb(3),
    ConsensusAddressOwner: () => Buffer.concat([uleb(4), u64(p.owner.startVersion),
                                                addr(p.owner.owner)]),
  }[p.owner.kind]();
  const prev = Buffer.from(p.previousTransaction.slice(2), 'hex');
  return Buffer.concat([
    uleb(1), addr(p.storageId), u64(p.version),
    uleb(p.modules.length),
    ...p.modules.flatMap((m) => [str(m.name), uleb(m.bytes.length), m.bytes]),
    uleb(p.typeOrigins.length),
    ...p.typeOrigins.flatMap((t) => [str(t.module), str(t.datatype), addr(t.package)]),
    uleb(p.linkage.length),
    ...p.linkage.flatMap((l) => [addr(l.originalId), addr(l.storageId), u64(l.version)]),
    ownerBytes, uleb(prev.length), prev, u64(p.storageRebate),
  ]);
}
