// recompute-client-real.mjs — THE CLASS RECOMPUTATION, FOR REAL, through the client a caller asks
// it with (lib/recompute-client.mjs) and the release runtime this repository pins
// (`packages.aztec-recomputer-runtime`, built from the pinned aztec-avm-runtime source).
//
//   node tools/chain/recompute-client-real.mjs <release-store-path>     (just recompute-client-real)
//
// It runs the unit's fixed command directly on the built release, with an empty environment
// (`commandRecomputerForTests`), because a test host has no unit; the command, the script and the
// answers are the unit's. Checked:
//   * FeeJuice's executed class 0x1f85d8b9… — the class the testnet fixture's FeeJuice contract
//     ran, which a node no longer serves after an upgrade — is recomputed from the pinned
//     protocol-contracts release, with the artifact hash the chain registered, and the answer
//     names the read-only store install it ran on, under the release this build embedded;
//   * a class no pinned artifact produces is answered as a refusal with its reason, in the same
//     batch, in order — never as a failure of the whole run and never as a class.
// It needs the built release, so it is a recipe and not part of `chain-selftest`.
import { realpathSync } from 'node:fs';
import { commandRecomputerForTests, recomputeClasses } from './lib/recompute-client.mjs';

const FEE_JUICE_CLASS = '0x1f85d8b901a87b3fa9b93a44ab569ca2f5eb62412dfd58c894fdfff218be11a4';
const FEE_JUICE_ARTIFACT_HASH = '0x1a57ff2a8e653094229bd15c028683e08b2086dfeadecac4c6b950c383b3ae1d';
const NO_SUCH_CLASS = `0x${'0123456789abcdef'.repeat(4)}`;

const release = process.argv[2];
if (!release) { console.error('usage: recompute-client-real.mjs <release-store-path>'); process.exit(2); }
let failed = 0, asserted = 0;
const ck = (label, cond) => {
  asserted++;
  if (cond) console.log(`  ok    ${label}`);
  else { failed++; console.error(`  FAIL  ${label}`); }
};

const answers = await recomputeClasses([FEE_JUICE_CLASS, NO_SUCH_CLASS], commandRecomputerForTests(release));
const fee = answers.get(FEE_JUICE_CLASS);
ck('FeeJuice\'s executed class is recomputed, with the artifact hash the chain registered',
   fee?.contractClass?.id === FEE_JUICE_CLASS && fee.contractClass.artifactHash === FEE_JUICE_ARTIFACT_HASH
   && typeof fee.contractClass.packedBytecode === 'string' && fee.contractClass.packedBytecode.length > 0);
ck('…from the pinned FeeJuice artifact, on a read-only store install with its NAR hash',
   fee?.classSource?.kind === 'recomputed' && fee.classSource.artifact === 'FeeJuice'
   && /^@aztec\/protocol-contracts@/.test(fee.classSource.artifactRelease ?? '')
   && fee.classSource.install.storePath.startsWith('/nix/store/') && /^sha256-/.test(fee.classSource.install.narHash));
ck('…and that install is the one this release links, not another',
   realpathSync(`${release}/replay/node_modules`) === `${fee?.classSource?.install?.storePath}/node_modules`);
const none = answers.get(NO_SUCH_CLASS);
ck('a class no pinned artifact produces is answered as a refusal with its reason, in the same batch',
   typeof none?.refused === 'string' && none.refused.length > 0 && none.contractClass === undefined);
console.error(`\n${asserted} assertion(s), ${failed} failure(s)`);
process.exit(failed === 0 && asserted === 4 ? 0 : 1);
