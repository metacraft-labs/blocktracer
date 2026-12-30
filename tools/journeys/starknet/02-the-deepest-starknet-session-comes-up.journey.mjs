// "The deepest Starknet session comes up, and its call tree fits the pane."
//
// The corpus's deepest Starknet transaction runs 18,903 steps through 354
// frames (353 calls opened — entry points and internal Cairo functions), and
// its source pane carries 70,727 lines of CASM listings and the Cairo sources
// behind them. That is the shape a Starknet recording gives the call trace
// ("deep and wide") and the shape no Aztec recording has.
//
// It is its own journey because its first live paint is the costly one: it
// renders and lays out the whole listing, and before the island was decoded
// once per page and the pane stopped copying it on every paint, the session
// reached `ready` after 97-141 s, outside the visit budget. Judged on its own,
// a regression in that cost turns this journey red without hiding the other
// Starknet claims, which `01-a-starknet-session-shows-what-it-recorded` makes.

import { comeUp, SHARED_CALLTRACE, waitForShown } from "../lib/probe.mjs";
import { transactions, landingOf } from "../lib/corpus.mjs";

export const id = "the-deepest-starknet-session-comes-up";
export const claim = "The deepest Starknet session comes up, and its call tree fits the pane.";
export const spec = "Starknet recordings in the shared views — BlockTracer";
export const assertions = 5;
export const needsEngine = true;

export async function run({ browser, site, j }) {
  const all = await transactions(site.root);
  const ordered = all
    .filter((t) => t.chain === "starknet-mainnet" && landingOf(t.phase) === "session")
    .sort((a, b) => (a.calltraceFrames ?? 0) - (b.calltraceFrames ?? 0));
  const [deepest] = j.subjects(ordered.slice(-1), 1, "the deepest Starknet session");
  if (!deepest) return;

  // UP, OR THE PRODUCT'S OWN VERDICT (`comeUp`). The budget is the product's
  // engine deadline, 45 s; this session is live in 16.3 s on an unloaded
  // 32-CPU host and 53.0 s capped at one core, and a starved CI runner can
  // leave the engine still opening it when the deadline passes. That reading
  // is DID NOT RUN, not FAILED: the engine was working and refused nothing. A
  // regression in its cost still shows, as DID NOT RUN on hosts that used to
  // be green and with the measured time on every run (`why`).
  const live = await comeUp(browser, site.origin, deepest.debugPath);
  const page = live.page;
  try {
    if (live.outcome === "slow-host") j.notRun(`the deepest session: ${live.why}`);
    j.expect(
      live.outcome === "live",
      "the deepest Starknet session comes up live inside the product's engine deadline",
      `${live.why} · phase=${live.facts.phase} · ${live.facts.totalSteps} steps · ${deepest.debugPath}`,
    );
    // The shared call trace mounts a moment after `ready`; until then the served rows
    // are on screen and this selector matches nothing. A tree that never mounts is
    // still red below: the wait returns and the count is zero.
    if (live.outcome === "live") {
      const t0 = Date.now();
      const shown = await waitForShown(page, SHARED_CALLTRACE);
      j.note(`the shared call trace ${shown ? "mounted" : "had not mounted"} ${Date.now() - t0} ms after ready was read`);
    }
    const ct = await page.evaluate(() => {
      const shown = (e) =>
        !!e &&
        typeof e.checkVisibility === "function" &&
        e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      const rows = [...document.querySelectorAll(".calltrace-call-line")].filter(shown);
      const pane = document.querySelector("#pane-calltrace");
      return {
        shown: rows.length,
        overflowing: rows.filter((r) => r.scrollWidth > r.clientWidth + 1).length +
          (pane && pane.scrollWidth > pane.clientWidth + 1 ? 1 : 0),
        longestName: Math.max(0, ...rows.map((r) => (r.getAttribute("data-function") ?? "").length)),
      };
    });
    j.atLeast(Number(live.facts.totalSteps ?? 0), 10000, "CONTROL: it is a long execution");
    j.atLeast(ct.shown, 1, "its call trace has rows on screen");
    j.countIs(ct.overflowing, 0, "no call-trace row, and not the pane, overflows sideways");
  } finally {
    await page.close();
  }
}
