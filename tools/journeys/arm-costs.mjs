#!/usr/bin/env node
// Rewrites `arm-costs.json` from `journeys-bite` shard journals.
//
//   gh run download <run> -p 'journey-selftest-journal-*' -D <dir>   (per run)
//   node tools/journeys/arm-costs.mjs --source "<what was read>" <journal.json>...
//
// Each arm's cost is the MEDIAN of its `seconds` over every journal given, so a
// run on a slow runner moves no arm's weight on its own. `selftest.mjs`'s
// `shardOf` deals arms to shards by these weights; an arm absent from the table
// weighs the table's median. Re-run this when the shard times drift, rather than
// editing numbers by hand: the table is a measurement and says where it came from.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "arm-costs.json");
const args = process.argv.slice(2);
const srcIdx = args.indexOf("--source");
const source = srcIdx >= 0 ? args.splice(srcIdx, 2)[1] : null;
if (!source || args.length === 0) {
  console.error('usage: arm-costs.mjs --source "<runs read>" <journal.json>...');
  process.exit(2);
}

const seen = new Map();
for (const f of args) {
  for (const a of JSON.parse(readFileSync(f, "utf8")).arms ?? []) {
    if (!(a.seconds > 0)) continue;
    seen.set(a.id, [...(seen.get(a.id) ?? []), a.seconds]);
  }
}
const median = (v) => {
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const seconds = Object.fromEntries(
  [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, v]) => [id, median(v)]),
);
writeFileSync(
  OUT,
  JSON.stringify(
    {
      _about:
        "Median seconds per selftest arm, the weights `selftest.mjs` `shardOf` deals shards by. " +
        "Written by `tools/journeys/arm-costs.mjs`; regenerate it, do not hand-edit it.",
      source,
      journals: args.length,
      seconds,
    },
    null,
    2,
  ) + "\n",
);
console.log(`${Object.keys(seconds).length} arm(s) from ${args.length} journal(s) -> ${OUT}`);
