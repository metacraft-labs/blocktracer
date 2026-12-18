# bt-evm-stylus handoff: gpu-server-001 → arch, 2026-12-18

This is work in progress, NOT for landing as is. Branch `bt-evm-stylus-wip` in `blocktracer`
carries everything that could not land yet. Remove the `wip/` directory before anything from
this branch goes to `agents`.

## Repos

| repo | branch | sha | state |
|---|---|---|---|
| codetracer-pm | `latest` | `5db54ce60cb` | pushed. Holds: the reading pass; :manager:/:landing_branch:; Sepolia live on staging; the STY-4 status correction; Arbitrum Sepolia declared (Chain-Support-Matrix §3.1/§4, Recorder-EVM CXP-EVM-1, both plans' "Next steps, 2026-12-18") |
| blocktracer | `bt-evm-stylus-wip` | see `git log -1 origin/bt-evm-stylus-wip`; base `af7aaae4` (agents at the time; agents is now ahead, at de335cdc or later) | pushed WIP: probe + JSON + this directory |
| codetracer-wasm-recorder | `agents` | unchanged (agents tip `78969c75`) | nothing local |
| codetracer-evm-recorder | `agents` | unchanged (`2a05c45`) | nothing local |

## Probe review (Recorder-EVM next-steps step A)

- `tools/chain/arbitrum-endpoint-probe.mjs`, sha256 `fa3ad73e…229b`. This is the version
  after a reviewer's edit at 17:21, whose content was not recorded.
- `tools/chain/measurements/arbitrum-endpoint-capability.json` was written at 17:15 by the
  EARLIER version (sha256 `8604247d…7091`). **It therefore does not describe the committed
  probe.**
- To do: review the current probe in full, re-run it so the JSON records the committed sha,
  then land on `agents`. Both review attempts died: one in the 17:25 reset, one stopped for
  the move.
- Author's results, to verify:
  - **no free endpoint serves stylusTracer** on Arbitrum Sepolia or Arbitrum One;
  - Sepolia Stylus txs `0xefca564d…c561` (block 315,114,204), `0xd15ef233…4f88` and
    `0xfa07d99a…df44`, each proven by a log from the program address;
  - Arbitrum One: no invocation found among its newest 49 programs;
  - no floor found on either network (Sepolia deep reads come from thirdweb alone);
  - receipts carry gasUsedForL1, l1BlockNumber and timeboosted;
  - safe and finalized are answered, about 15–20 min behind latest.

## Step B (Arbitrum Sepolia registry identity and producer facts)

Not started.

## Paid-plan page

`wip/bt-evm-stylus/arbitrum-sepolia-trace-plan.md`. Recommendation: QuickNode Build, about
$49/mo, for one month on Arbitrum Sepolia, kept only if our probe gets host traces;
Chainstack Growth ($49) as the fallback. Not yet sent to blocktracer-mgr or the operator.

## Go test on gpu-server-002 (CXP-STY-1 baseline; approved by main-manager)

`wip/bt-evm-stylus/gpu002-wasm-stylus-test.sh`. sha256 is in the commit message and the
pane. It pins codetracer-wasm-recorder `78969c75` and its repro.lock siblings, checks a
22 GB floor before each step, stops if the dev shell would build more than 6 derivations
locally, runs under `heavy-slot --mem 8`, and removes its run directory. The step is the
ct-print build + `go test ./internal/stylus/ ./cmd/wazero/`. Not run yet.

## Host findings (gpu-server-001)

- `/nix/store/hynrwk3…-libvirt-12.2.0/etc/ssh/ssh_config.d/30-libvirt-ssh-proxy.conf`:
  "Bad owner or permissions" breaks plain ssh.
- The Agent Harbor branch view clones /home. Inside it, `~/.ssh/agent/*` sockets are dead
  copies, and `~/.local/state/fleet-questions` is the clone's, so fleet-ask never reaches the
  hub and the questions stay in the clone. Possibly an agent-harbor defect to record (pass
  those two through).
- RunQuota's `/run/runquota` shows as uid 65534 inside the view; pushes need
  `REPROBUILD_NO_RUNQUOTA=1`.
