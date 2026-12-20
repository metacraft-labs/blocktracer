#!/usr/bin/env node
// SEC-958: a recording carries nothing from the shell that made it. A canary variable, random name
// suffix and random value, is planted in THIS process's environment, then:
//   A. one real fixture is recorded with the pinned `nargo trace` (NARGO, CT_COMPACT_CONTAINER from
//      the development shell or the fixture-recordings derivation), and neither the canary's name nor
//      its value may appear anywhere in what it wrote. Control: the same grep finds `main.nr`.
//   B. a stand-in recorder that writes its WHOLE environment into its output runs through the same
//      spawn path. The canary must be absent; control: `PATH` is present.
//   C. the mutant: a copy of prepare-recordings.mjs that passes `{ ...process.env }` again must leak
//      the canary through B, so A and B are not vacuous.
import { mkdtempSync, mkdirSync, cpSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ROOT, runProducer } from './prepare-recordings.mjs';

let failed = 0; let ran = 0;
const ck = (label, cond) => { ran++; if (!cond) failed++; console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${label}`); };
for (const name of ['NARGO', 'CT_COMPACT_CONTAINER']) {
  if (!process.env[name]) { console.error(`${name} must name the pinned producer (enter the development shell)`); process.exit(2); }
}
const NAME = `SEC958_CANARY_${randomBytes(4).toString('hex').toUpperCase()}`;
const VALUE = randomBytes(16).toString('hex');
process.env[NAME] = VALUE;

const filesUnder = (d) => readdirSync(d).flatMap((f) => {
  const p = join(d, f); return statSync(p).isDirectory() ? filesUnder(p) : [p];
});
const count = (files, needle) => files.reduce((n, f) => n + readFileSync(f).toString('latin1').split(needle).length - 1, 0);
const tmp = mkdtempSync(join(tmpdir(), 'sec958-'));
try {
  // A. a real recording
  const row = JSON.parse(readFileSync(join(ROOT, 'tools/fixtures/recordings.json'), 'utf8'))
    .recordings.find((r) => r.kind === 'noir' && r.output.endsWith('tour_branches.ct'));
  const out = join(tmp, 'a'); const src = join(out, 'sources');
  mkdirSync(out); cpSync(join(ROOT, row.sources), src, { recursive: true });
  runProducer(process.env.NARGO, ['trace', '--out-dir', out, '--recording-id', '00000000-0000-7000-8000-000000000958',
    '--recording-workdir', row.recordingWorkdir], src);
  runProducer(process.env.CT_COMPACT_CONTAINER, ['--threshold', '1048576', join(out, basename(row.output))], ROOT);
  const written = filesUnder(out).filter((f) => !f.startsWith(src));
  ck(`A. a real nargo recording was written (${written.length} file(s))`, written.some((f) => f.endsWith('.ct')));
  ck('A. control: the grep finds known text (main.nr) in it', count(written, 'main.nr') > 0);
  ck('A. the canary NAME is absent from everything it wrote', count(written, NAME) === 0);
  ck('A. the canary VALUE is absent from everything it wrote', count(written, VALUE) === 0);

  // B. a recorder that captures its environment, through the same spawn path
  const dump = (runner, file) => runner(process.execPath,
    ['-e', 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.env))', file], tmp);
  const b = join(tmp, 'b.dump'); dump(runProducer, b);
  ck('B. control: an env-capturing recorder does record its env (PATH present)', count([b], '"PATH"') === 1);
  ck('B. …but the canary name and value never reach it', count([b], NAME) === 0 && count([b], VALUE) === 0);

  // C. the mutant restores the shell env; B must then leak, or the checks above prove nothing
  const src0 = readFileSync(join(ROOT, 'tools/fixtures/prepare-recordings.mjs'), 'utf8');
  const mutantSrc = src0.replace('env: recorderEnv() });', 'env: { ...process.env } });');
  ck('C. the mutation applies (one spawn site)', mutantSrc !== src0);
  const mutantPath = join(ROOT, 'tools/fixtures', `.prepare-recordings.sec958-mutant-${process.pid}.mjs`);
  writeFileSync(mutantPath, mutantSrc);
  try {
    const mutant = await import(pathToFileURL(mutantPath).href);
    const c = join(tmp, 'c.dump'); dump(mutant.runProducer, c);
    ck('C. with { ...process.env } restored, the canary DOES leak (the check bites)', count([c], VALUE) === 1);
  } finally { rmSync(mutantPath, { force: true }); }
} finally { rmSync(tmp, { recursive: true, force: true }); delete process.env[NAME]; }
if (ran !== 8) { failed++; console.log(`  FAIL  ran ${ran} checks, expected 8`); }
console.log(failed ? `recorder env canary selftest: ${failed} FAILED` : 'recorder env canary selftest: all 8 passed');
process.exit(failed ? 1 : 0);
