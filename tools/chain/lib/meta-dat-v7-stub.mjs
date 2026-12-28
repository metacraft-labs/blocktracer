// meta-dat-v7-stub.mjs — FOR TESTS: a stand-in for `meta-dat-v7` (tools/chain/meta_dat_v7.nim).
//
// The real tool regenerates a compact container's `meta.dat` from version 6 to 7 and leaves one
// already at 7 as it is; it needs the pinned trace-format library. The stand-in keeps the one
// property the tests are about: it CHANGES the bytes of a "version 6" file and leaves a "version
// 7" one alone. Its version is the byte at `STUB_META_AT`. The uploader runs the same tool on its
// copy, so a test can make the archive's bytes exactly as the uploader would.
import { writeFileSync, chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/** The offset of the stand-in's "meta.dat version" byte. */
export const STUB_META_AT = 20;

/** Write the stand-in into `dir` and return its path (.cjs, so it is CommonJS wherever it lies). `fail`: it refuses as the real tool does, "<file>: <reason>" and exit 1. */
export function writeMetaDatV7Stub(dir, { fail = false, name = fail ? 'meta-dat-v7-fails.cjs' : 'meta-dat-v7.cjs' } = {}) {
  const path = join(dir, name);
  const body = fail
    ? "process.stderr.write(process.argv[2] + ': not a compact container (stand-in refusal)\\n'); process.exit(1);\n"
    : `const { readFileSync, writeFileSync } = require('node:fs');
const f = process.argv[2];
const b = readFileSync(f);
if (b.length > ${STUB_META_AT} && b[${STUB_META_AT}] === 6) { b[${STUB_META_AT}] = 7; writeFileSync(f, b); console.log(f + ': meta.dat 6 -> 7'); }
else console.log(f + ': already meta.dat 7');
`;
  writeFileSync(path, `#!${process.execPath}\n${body}`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * For a suite that runs the replaying tools as children (follow-chain, ingest-range --replay or
 * --redecide, rerecord-snapshot): put the stand-in in its own temporary directory and name it in
 * CT_META_DAT_V7, ALWAYS, so a development shell's real converter is never run on a stub's
 * container. The directory goes when the process exits. Returns the stand-in's path.
 */
export function useMetaDatV7Stub() {
  const dir = mkdtempSync(join(tmpdir(), 'meta-dat-v7-stub-'));
  process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
  process.env.CT_META_DAT_V7 = writeMetaDatV7Stub(dir);
  return process.env.CT_META_DAT_V7;
}
