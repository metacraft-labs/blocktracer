// "A visitor who steps through a recording of 21,014 steps waits no longer than on a
//  short one."
//
// WHAT WENT WRONG. The page asked the engine for the values beside the lines
// (`ct/load-flow`) at every step. The engine answers with every step of the call the
// debugger is in, and one call can hold nearly the whole recording: 85 MB on this one,
// about 20 s per step in a browser, and then dropped, because a page without published
// source has no line to draw a value beside. Every journey was green, because the longest
// recording on the site has 1,315 steps.
//
// THE SUBJECT IS A SWAP. No published recording is this long, so the page of a published
// transaction without source is opened with the fixture's container in the place of its
// own: `fixtures/long-recording.ct.br`, an Aztec mainnet transaction as the site stores it
// (brotli). The served frame therefore belongs to another recording, and nothing here
// reads it. Everything judged comes from the live session.
//
// THE LIMITS ARE COARSE ON PURPOSE. A step was measured at 41 to 71 ms and the largest
// answer at 56 KB. 2 s and 4 MB are far from both, so a slow runner does not go red and a
// cost that follows the length of the recording does.

import { readFile } from "node:fs/promises";
import { brotliDecompressSync } from "node:zlib";
import { visit } from "../lib/probe.mjs";
import { transactions, landingOf } from "../lib/corpus.mjs";

export const id = "a-step-in-a-long-recording-stays-fast";
export const claim =
  "A visitor who steps through a recording of 21,014 steps waits no longer than on a short one.";
export const spec = "Debugger-Integration.md §7; Page-Descriptions.md §7.0 — BlockTracer";
export const assertions = 10;
export const needsEngine = true;

const FIXTURE = new URL("../fixtures/long-recording.ct.br", import.meta.url);
// A page names its engine, and an exporter can publish that engine under its own hash. The
// page here gets such an address, and only that address answers with the engine.
const ENGINE_DIR = "/_a/0123456789abcdef/";
const LAST_STEP = 21_014;
const STEPS = 6;
const STEP_LIMIT_MS = 2_000;
const ANSWER_LIMIT_BYTES = 4_000_000;

/**
 * Counts what crosses between the page and the engine: requests by name, answers by size.
 *
 * `ct/load-flow` is noted and NOT passed on. Its answer on this recording takes the browser
 * past 3.9 GB, so a page that asks again would end this journey as a dead browser instead of
 * as the assertion that names it. Unanswered, it also fails the steps, which wait for it.
 */
const METER = () => {
  const m = (window.__meter = { sent: [], open: new Map(), answers: 0, largest: 0, largestOf: null });
  const Base = window.Worker;
  window.Worker = class extends Base {
    constructor(...args) {
      super(...args);
      super.addEventListener("message", (e) => {
        const text = typeof e.data === "string" ? e.data : JSON.stringify(e.data);
        const d = typeof e.data === "string" && text.startsWith("{") ? JSON.parse(text) : e.data;
        if (d?.type === "response") {
          m.answers += 1;
          m.open.delete(d.request_seq);
        }
        if (text.length > m.largest) {
          m.largest = text.length;
          m.largestOf = d?.command ?? d?.event ?? d?.type;
        }
      });
    }
    postMessage(d, ...rest) {
      if (d?.type === "request") {
        m.sent.push(d.command);
        m.open.set(d.seq, d.command);
        if (d.command === "ct/load-flow") return undefined;
      }
      return super.postMessage(d, ...rest);
    }
  };
};

/** One press of a stepping button: how long until the new step shows and every request is answered. */
const press = (page, action) =>
  page.evaluate(async (action) => {
    const step = () => Number(document.querySelector("[data-step]")?.getAttribute("data-step"));
    const from = step();
    const t0 = performance.now();
    document.querySelector(`[data-action="${action}"]`).click();
    while (performance.now() - t0 < 10_000 && (step() === from || window.__meter.open.size > 0))
      await new Promise((r) => setTimeout(r, 5));
    return { from, to: step(), ms: Math.round(performance.now() - t0), open: [...window.__meter.open.values()] };
  }, action);

export async function run({ browser, site, j }) {
  const subjects = (await transactions(site.root)).filter(
    (t) => t.real && landingOf(t.phase) === "session" && !t.hasSource,
  );
  j.subjects(subjects, 1, "published transactions without source, whose page opens a session");
  const tx = subjects[0];
  if (!tx) return;

  const container = brotliDecompressSync(await readFile(FIXTURE));
  const context = await browser.newContext();
  let swapped = 0;
  await context.route("**/t/**/trace.ct", (route) => {
    swapped += 1;
    return route.fulfill({ status: 200, contentType: "application/octet-stream", body: container });
  });
  let named = null;
  const asked = { named: 0, fixed: 0 };
  await context.route("**/debug/", async (route) => {
    const response = await route.fetch();
    const html = (await response.text()).replace(/data-replay-engine="([^"]*)"/, (_, from) => {
      named = from;
      return `data-replay-engine="${ENGINE_DIR}"`;
    });
    return route.fulfill({ response, body: html });
  });
  await context.route("**/replay-engine/**", (route) => {
    asked.fixed += 1;
    return route.abort();
  });
  await context.route(`**${ENGINE_DIR}**`, async (route) => {
    asked.named += 1;
    const url = new URL(route.request().url());
    url.pathname = url.pathname.replace(ENGINE_DIR, named);
    return route.fulfill({ response: await route.fetch({ url: url.href }) });
  });
  const live = await visit(browser, site.origin, `${tx.debugPath}/`, {
    context,
    initScript: METER,
    settle: (f) => f.phase === "ready" && f.controlsLive > 0,
  });
  const { page } = live;
  try {
    const sent = await page.evaluate(() => window.__meter.sent);
    j.expect(
      swapped > 0 && live.settled && sent.includes("ct/load-locals"),
      "CONTROL: the long recording opened in place of the page's own, and the meter saw it ask for values",
      `containers swapped ${swapped}, settled ${live.settled}, asked ${[...new Set(sent)].join(" ")}`,
    );
    j.expect(
      named !== null && asked.named >= 3 && asked.fixed === 0,
      "the script starts the engine its page names, and no other",
      `the page named ${named}, given ${ENGINE_DIR}: ${asked.named} requests there, ${asked.fixed} at the fixed address`,
    );
    j.countIs(
      sent.filter((c) => c === "ct/load-flow").length,
      0,
      "a page that shows no source never asks for the values beside the lines",
    );
    j.countIs(
      live.consoleLines.filter((l) => /src\/\w+\.rs/.test(l.text)).length,
      0,
      "the engine's own log is off",
    );

    const there = [];
    for (let i = 0; i < STEPS; i += 1) there.push(await press(page, "step-forward"));
    const back = [];
    for (let i = 0; i < 2; i += 1) back.push(await press(page, "step-backward"));
    const told = (all) => all.map((s) => `${s.from}->${s.to} ${s.ms} ms ${s.open.join(" ")}`).join(", ");
    j.expect(
      there.every((s) => s.to === s.from + 1) && back.every((s) => s.to === s.from - 1),
      "every press moved the session by one step",
      told([...there, ...back]),
    );
    j.expect(
      [...there, ...back].every((s) => s.ms <= STEP_LIMIT_MS),
      `every step is shown and fully answered within ${STEP_LIMIT_MS} ms`,
      told([...there, ...back]),
    );

    // THE FAR END, which is also what proves the length: the engine, not the served page,
    // says where the recording stops.
    await page.evaluate(
      (last) =>
        globalThis.__btReplayWorker.postMessage({
          seq: 900001,
          type: "request",
          command: "ct/goto-ticks",
          arguments: { ticks: last },
        }),
      LAST_STEP,
    );
    await page
      .waitForFunction((last) => document.querySelector("[data-step]")?.getAttribute("data-step") === String(last), LAST_STEP, { timeout: 15000 })
      .catch(() => {});
    const end = await press(page, "step-backward");
    j.expect(
      end.from === LAST_STEP && end.to === LAST_STEP - 1 && end.ms <= STEP_LIMIT_MS,
      `a step at the far end of ${LAST_STEP} steps is as quick`,
      told([end]),
    );

    const meter = await page.evaluate(() => {
      const { answers, largest, largestOf } = window.__meter;
      return { answers, largest, largestOf };
    });
    j.expect(
      meter.answers >= STEPS && meter.largest > 1000 && meter.largest <= ANSWER_LIMIT_BYTES,
      `no answer of the engine is larger than ${ANSWER_LIMIT_BYTES} bytes`,
      `${meter.answers} answers, the largest ${meter.largest} bytes (${meter.largestOf})`,
    );
    j.countIs(live.pageErrors.length, 0, "the page raised no error");
  } finally {
    await page.close();
    await context.close();
  }
}
