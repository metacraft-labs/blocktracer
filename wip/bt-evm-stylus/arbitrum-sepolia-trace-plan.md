# Paid Arbitrum Sepolia trace source: request for an operator decision

*bt-evm-stylus, 2026-12-18. Batched by blocktracer-mgr.*

**Why it's needed.** Free endpoints cannot supply Stylus host traces, and every
Recorder-Stylus milestone after STY-1 and STY-4 needs one: STY-2 (host-trace acquisition)
and everything that depends on it. The probe measured this on 2026-12-18 (blocktracer
`tools/chain/arbitrum-endpoint-probe.mjs`; under review, commit pending). Every free
endpoint on both Arbitrum networks refused `debug_traceTransaction` with `stylusTracer`. It
refused even on three real Arbitrum Sepolia Stylus calls, e.g. `0xefca564d…c561`. Archive
state is free (thirdweb answers every depth), so state reads are not what needs paying for.

**What must be served:** `debug_traceTransaction` with `stylusTracer` and with
`prestateTracer`, on **historical** Arbitrum Sepolia blocks. The volume is low: Stylus
traffic is sparse, and a yield window is tens to hundreds of trace calls.

| Provider | Tier, monthly price | stylusTracer documented? | Arbitrum Sepolia + archive | Open point |
|---|---|---|---|---|
| **QuickNode** | Build, about $49/mo (about $34/mo billed annually); QuickNode recommends Build "to unlock trace and debug methods" | **Yes**: its Arbitrum `debug_traceTransaction` page lists callTracer, prestateTracer, stylusTracer; debug_trace works for blocks after 22,207,818 (mainnet numbering) | Sepolia offered with "full archive data, debug and trace APIs" | Sepolia examples are not shown. Trace credit rates rose in 2026 (trace_transaction 2 → 40 credits), so the credit burn should be checked |
| **Chainstack** | Growth, $49/mo (20M RU); the first tier with archive and debug/trace | **Yes**: in its Arbitrum debug & trace reference, as a built-in tracer | Sepolia offered, archive on Global and Dedicated nodes | One Chainstack marketing page says stylusTracer is "currently available on Arbitrum One mainnet" / on Dedicated Nodes. This conflicts with the reference, and for Sepolia it's unconfirmed |
| **Alchemy** | Pay-as-you-go, about $0.45–0.525 per 1M CU (two Alchemy pages disagree) | **Not found** in any Alchemy source | Arbitrum debug/trace availability is contradictory between sources | Least certain; listed only as a fallback |

**Recommendation: QuickNode Build, monthly, Arbitrum Sepolia only, for one month.** It is
the only provider whose own method documentation names `stylusTracer`, and it costs about
$49. Before keeping it, we run our committed probe against the new endpoint on the three
known Sepolia Stylus transactions. If the probe gets no host trace, the plan is cancelled
within the month and we try Chainstack Growth. Arbitrum One stays out of scope until
Sepolia works.

**Cheaper first step, if the operator prefers.** QuickNode says `debug_traceTransaction`
is "included in the Free Trial with limited usage". The probe could be run on a trial
account first. Opening an account is the operator's action, because it uses the org's
identity. Whether the trial requires a card was not checked.

**Not requested:** an own Nitro archive node, which needs multi-TB disk; Arbitrum One
coverage; any provider key in CI. A key would be a per-chain secret in the pipeline's
private configuration, and that is a separate decision.

Sources: [QuickNode Arbitrum debug_traceTransaction](https://www.quicknode.com/docs/arbitrum/debug_traceTransaction),
[QuickNode Arbitrum](https://www.quicknode.com/chains/arbitrum),
[QuickNode pricing](https://www.quicknode.com/pricing.md),
[PricingSaaS QuickNode history](https://pricingsaas.com/companies/quicknode),
[Chainstack Arbitrum debug & trace reference](https://docs.chainstack.com/reference/arbitrum-debug-and-trace-rpc-methods.md),
[Chainstack pricing](https://chainstack.com/pricing/),
[Chainstack Arbitrum RPC](https://chainstack.com/build-better-with-arbitrum/),
[Alchemy debug trace pricing](https://www.alchemy.com/blog/debug-trace-now-3x-cheaper),
[Alchemy Arbitrum](https://alchemy.com/layer2/arbitrum),
[Arbitrum docs: debugging Stylus transactions](https://docs.arbitrum.io/stylus/cli-tools/debugging-tx).
Prices were read from provider pages and third-party trackers on 2026-12-18. Confirm them
at checkout.
