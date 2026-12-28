# Running one journey selftest arm locally

`tools/journeys/selftest.mjs` asks whether the journeys bite: each arm makes one
mutation in real product source and requires one named assertion to go red. CI
runs all of it, sharded (the `journeys-bite` jobs, then `--combine`). This note
is for the smaller case: you changed a file some arms mutate, or an arm's own
text, and want to see those arms killed before you hand the change on.

The full arm set is still the suite's claim. A filtered run prints
`RESULT: OK OVER n OF m ARMS — a filtered run`, and that is not a pass of the
suite (see "A suite that did not finish is not a suite that failed" in
[`tools/journeys/README.md`](../tools/journeys/README.md)).

## 1. Use a separate checkout, away from sibling repositories

The selftest **edits tracked files in the working tree** and restores them after
each arm. A run that is killed can leave a mutation applied; the next run
refuses and names the file (`git checkout HEAD -- <file>` restores it). Run it in
a worktree of its own, not in the checkout you commit from:

```sh
git worktree add --detach <dir>/blocktracer <commit>
```

Choose `<dir>` so that **`<dir>/isonim` and `<dir>/nim-everywhere` do not
exist**. `client/nim.cfg` searches `../../isonim/src` and
`../../nim-everywhere/src` before the pinned sources the build passes, so inside
a multi-repository workspace the client compiles against whatever those sibling
checkouts hold, and can fail on code that is not this repository's.
`client/hydrate/build.sh` warns `A SIBLING CHECKOUT SHADOWS THE PIN` when that
happens; a build CI would reproduce prints `sources: all at their pins`.

## 2. Prepare what the arms read

Run each step from the worktree's root.

```sh
# The generated recordings (55 containers; see tools/fixtures/recordings.json).
nix develop .#ci --command just prepare-recordings

# The pinned Playwright npm package, without running install scripts.
nix develop .#capture --command npm --prefix tools/capture ci --no-audit --no-fund --ignore-scripts

# The replay engine. Every file is checked against client/hydrate/engine-pin.txt,
# and the script refuses a file whose sha256 differs.
./client/hydrate/fetch-engine.sh client/.replay-engine-cache

# The hydration bundle, in the pinned capture environment.
nix develop .#capture --command bash -c 'cd client && just hydrate'
```

The engine fetch and `npm ci` need the network. Nothing after them does.

## 3. Run one arm at a time

```sh
nix develop .#capture --command node tools/journeys/selftest.mjs --list-arms
nix develop .#capture --command vd0-capture-env node tools/journeys/selftest.mjs --arm '<arm id>'
```

`--arm` matches a substring of the arm id (not a journey name), so pass the whole
id to get exactly one arm. `tools/journeys/arm-costs.json` gives each arm's median
seconds in CI. Most take between one and five minutes; the arms of the
`the-timeline-can-be-dragged` journey (ids `SC1` to `SC8`) take 14 to 21 minutes,
and a few others take up to 15.

Each run rebuilds the unmutated tree first, then for the arm reports `before:`
(the journey green on the unmutated build), the verdict, and `after:` (green
again once the mutation is restored). Read it as:

- `KILLED`: the mutation turned its assertion red. This is what you want.
- `SURVIVED`: the journey stayed green with the defect in place, so the arm
  proves nothing and the run fails, unless the arm is listed in
  `tools/journeys/known-survivors.json`, which the `RESULT` line then counts.
- `BLOCKED`: the assertion was already red before the mutation, for a cause recorded
  in the `known_blocked` section of the same file. The line prints that cause.
- `NEVER RAN`: nothing was measured. For example, the mutation site was not
  found exactly once, the assertion was already red with no recorded cause, the
  mutated tree did not compile, or the mutated build is byte-identical to the
  unmutated one. The line says which. It is never counted as a kill.

`RESULT: DID NOT RUN` is about the whole run, not one arm: `--arm` matched no
arm id, the unmutated tree did not build, or a previous run's mutation is still
in the tree.

One arm per process keeps a slow or stuck arm from taking the others with it.
On Linux, a transient user unit gives each run a memory cap and a network
namespace with only its own loopback:

```sh
systemd-run --user --wait --pipe --same-dir \
  -p MemoryMax=4G -p PrivateNetwork=yes -p PrivateUsers=yes \
  -E PATH="$PATH" -- \
  nix develop .#capture --command vd0-capture-env node tools/journeys/selftest.mjs --arm '<arm id>'
```

`--pipe` shows the run's output, `--same-dir` starts it in the worktree, and
`-E PATH` passes your `PATH`, which the user manager may not have. An arm needs
no network once step 2 is done: it builds and serves its pages on loopback and
the browser loads only those. Nix then warns that it has no Internet access;
that is expected.

## 4. Check that a run can fail

To see that a run can go red, make one arm's `replace` harmless in your scratch
worktree. It must still compile and change the build, or the arm reports
`NEVER RAN`, not `SURVIVED`. For example, `W/the-breakpoint-names-a-file-the-trace-does-not-have`
replaces a string expression, so a `replace` that is the original expression with
`& ""` appended works. Run that arm: it must report `SURVIVED`, and the run
`RESULT: FAILED`. Then restore `tools/journeys/selftest.mjs`.
