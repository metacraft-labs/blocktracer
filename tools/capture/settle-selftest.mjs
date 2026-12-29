#!/usr/bin/env node
// Does a capture that misses domcontentloaded say what the page was doing?
//
//   node tools/capture/settle-selftest.mjs
//
// `lib/determinism.mjs`'s `settlePage` waits for domcontentloaded. When that wait
// times out, the capture is REFUSED (never retried) with the page's readyState, its
// navigation timing and each deferred script's resource timing in the error. These
// cases drive a real browser against a page served here, whose one deferred script
// is either answered or held, so the missed wait is deterministic and needs no load.
//
// Cases, by name:
//   control: the deferred script is answered, and the page settles
//   held: the deferred script is held; the refusal names the real time waited,
//     readyState=interactive and the script
//   no-retry: the held page's document was requested exactly once
//   mutant "diagnostics removed": the same held page under a settlePage that rethrows the
//     bare timeout does NOT satisfy the held case's check (the check can fail)
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { prepareContext, settlePage } from "./lib/determinism.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = "/assets/hydrate.js";
const BUDGET_MS = 1500; // the test's own domcontentloaded budget, not the capture's

let pass = 0;
let fail = 0;
const ck = (name, cond, detail = "") => {
  if (cond) { pass += 1; console.log(`  ok    ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
};

/** A server whose page has one deferred script, answered or held until close. */
async function serve({ holdScript }) {
  const held = [];
  let documentRequests = 0;
  const server = createServer((req, res) => {
    if (req.url === "/") {
      documentRequests += 1;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><script src="${SCRIPT}" defer></script></head>`
        + "<body><p>settle selftest</p></body></html>");
    } else if (req.url === SCRIPT) {
      if (holdScript) { held.push(res); return; }
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end("void 0;");
    } else {
      res.writeHead(404); res.end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    documentRequests: () => documentRequests,
    close: async () => { for (const r of held) r.destroy(); await new Promise((r) => server.close(r)); },
  };
}

/** Navigate as the capture does, then settle; the error message, or null when it settled. */
async function settleOnce(browser, { holdScript, settle }) {
  const srv = await serve({ holdScript });
  const context = await browser.newContext();
  try {
    await prepareContext(context, { theme: "light" });
    const page = await context.newPage();
    await page.goto(srv.url, { waitUntil: "commit", timeout: 30000 });
    let message = null;
    try { await settle(page, { timeoutMs: BUDGET_MS }); } catch (e) { message = String(e?.message ?? e); }
    return { message, documentRequests: srv.documentRequests() };
  } finally {
    await context.close().catch(() => {});
    await srv.close();
  }
}

/** The held case's check: refused, naming readyState=interactive and the held script. */
const namesTheStall = (message) => message !== null
  && /did not reach domcontentloaded after \d+ ms of real time/.test(message)
  && message.includes("readyState=interactive")
  && message.includes(`${SCRIPT} (no resource entry: still loading)`);

const browser = await chromium.launch({ chromiumSandbox: false });
const work = mkdtempSync(join(tmpdir(), "settle-selftest-"));
try {
  const control = await settleOnce(browser, { holdScript: false, settle: settlePage });
  ck("control: the deferred script is answered, and the page settles", control.message === null,
    `it was refused: ${control.message}`);

  const held = await settleOnce(browser, { holdScript: true, settle: settlePage });
  console.log(`        refusal: ${held.message}`);
  ck("held: the refusal names readyState=interactive and the held deferred script",
    namesTheStall(held.message), `message: ${held.message}`);
  ck("no-retry: the held page's document was requested exactly once", held.documentRequests === 1,
    `requested ${held.documentRequests} time(s)`);

  // MUTANT: the diagnostics removed. A copy of lib/determinism.mjs whose catch rethrows the
  // bare timeout, so a check that cannot fail would still pass here.
  const src = readFileSync(join(HERE, "lib", "determinism.mjs"), "utf8");
  const target = "    throw new Error(`${first} (the page did not reach domcontentloaded after ${Date.now() - started} ms of real time; ${await loadDiagnostics(page)})`);";
  ck('mutant "diagnostics removed": its target occurs once', src.split(target).length === 2);
  const mutantPath = join(work, "determinism-mutant.mjs");
  // The copy lives outside the tree, so its one relative import is made absolute.
  const viewsUrl = pathToFileURL(join(HERE, "views.mjs")).href;
  const relImport = 'from "../views.mjs"';
  ck('mutant "diagnostics removed": the copy\'s relative import is found once', src.split(relImport).length === 2);
  writeFileSync(mutantPath, src.replace(target, "    throw e;").replace(relImport, `from ${JSON.stringify(viewsUrl)}`));
  const mutant = await import(pathToFileURL(mutantPath).href);
  const bare = await settleOnce(browser, { holdScript: true, settle: mutant.settlePage });
  ck('mutant "diagnostics removed": the held page is still refused, and the held case\'s check rejects it (red)',
    bare.message !== null && !namesTheStall(bare.message), `message: ${bare.message}`);
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"}: ${pass} of ${pass + fail} assertion(s)`);
process.exit(fail === 0 ? 0 : 1);
