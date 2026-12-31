# ADR-088: Interactive lead-driven runs

**Status:** Accepted (2026-12-31). [Decisions](#decisions) records Arthur's four answers; [PR 1 notes](#pr-1-implementation-notes) records what shipped. PR 2 is on hold
**Date:** 2026-12-31
**Owner:** Arthur / Farmslot
**Extends:** ADR-018 (run modes), ADR-037 (prepare profiles), ADR-076 (workspaces and manual reservations), ADR-079 (session hierarchy and work links), ADR-082 (evidence and review)
**Audited at:** `gh/main` `34fb5cd1e`, local ref, not fetched during the audit

## Summary

Farmslot already has an interactive dev run. Nobody uses it. The default gateway lists 51 runs across the four target farms since late November (audiolab 15, echobridge 3, siteed-web 0, farmslot 33) and none has `mode: interactive`.

The run record, the held completion, the cost, diff and evidence views and the PR linkage all exist. The connection between the lead and the worker does not. The lead cannot message the worker from the CLI, never hears when a turn ends, and waits minutes for a checkout that git can produce in about two seconds.

I propose to finish the mode we have. Add `--interactive` to `farmslot run create`, give it a git-only start, link the worker session to its lead, and add a review and a close command that match how a lead works. No new flow type and no new kind of session.

## 1. Context and gap audit

### What exists

| Need                              | Already in the code                                                                                                                                                                             |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Interactive run without a ticket  | `farmslot run create --flow-type dev --mode interactive`. `create-plan-validation.ts` turns free text into a local `DEV-*` ref and defaults the profile to `lightweight`.                       |
| Worker finishes, operator decides | `run-engine/post-dispatch-steps.ts` holds a lightweight completion and skips the pipeline review and human gate. `run.interactiveDev.resolve` and `farmslot run resolve-interactive` settle it. |
| Who started the run               | `Run.origin`, verified and stamped by `native-control/session-links.ts` `withRunSessionAttribution`.                                                                                            |
| Steering a native worker          | `runners/native/worker-input.ts` `routeNativeWorkerInput` handles send, steer, respond, interrupt, cancel and close.                                                                            |
| Parent callbacks for chats        | `native-control/child-settlement.ts` and `waiting-escalation.ts` (ADR-079).                                                                                                                     |
| Fast worktrees for chats          | `packages/agent-runtime/src/native/worktree.ts` `createSessionWorktree`, reached through `native.session.create { workspace }`.                                                                 |
| Run without a slot                | `pr-monitoring/repair-workspace.ts` and `review-workspaces/*`, for repair and static review only.                                                                                               |
| Diff base and PR links            | `Run.worktreeHeadAtDispatch`, `Run.prPublications`, `integrations/pr-linkage.ts`.                                                                                                               |

Gateway paths in this document are relative to `services/gateway/src/`.

Three details in the brief differ from the repo. ADRs live in `docs/adr/`, not `docs/decisions/`. The start command is `farmslot run create`; `farmslot run start` does not exist. The roadmap directory `~/dev/roadmap/ideas/` is absent on `mini`, so I read none of its documents.

### The five missing pieces

**Gap 1. The worker is not a child of the lead.** `Run.origin` links the run to the lead's record, but the worker session gets no hierarchy. `child-settlement.ts` then drops any child with `workerManaged` set, and so do `waiting-escalation.ts`, the session list in `methods/native-session.ts`, `session-prs.ts` and `workbench/projection.ts`. The lead gets no message when a turn ends or a question opens. `farmslot chat watch --run <id>` covers run endings and decisions, not turns.

**Gap 2. The lead cannot steer from the CLI.** `methods/native-session.ts` refuses a `workerManaged` session with "Worker-managed sessions require pinned worker controls" unless the caller sends `worker { runId, contextId, generation, leaseId }`. `packages/cli/src/commands/chat.ts` never sends it. The gateway route underneath works.

**Gap 3. The worker does not know its run.** `runners/native/worker-launch.ts` sets `FARMSLOT_TASK_DIR` only for the `pi-farmslot` profile. Nothing in the gateway sets `FARMSLOT_RUN_ID`, although `packages/cli/src/commands/clip.ts` already reads it. I also found no path from `farmslot drop` to a run, so a dropped screenshot reaches the session record but not Run Detail.

**Gap 4. There is no fast start.** An interactive run gets the same prepare as an autonomous one. That means `core` (git, fixtures, deps) on three farms, and all five phases on echobridge, which declares no `prepare` block. `--skip-prepare` is the opposite extreme. It does no fetch, no branch and no reset, so the worker inherits whatever the slot had.

| Farm       | Prepare, median (max) | Dispatch, median (max) | Runs counted for prepare |
| ---------- | --------------------- | ---------------------- | ------------------------ |
| audiolab   | 85 s (335 s)          | 82 s (324 s)           | 12                       |
| echobridge | 71 s (126 s)          | 66 s (77 s)            | 3                        |
| farmslot   | 126 s (300 s)         | 69 s (723 s)           | 33                       |

These come from step timestamps on autonomous runs, over native and tmux transports. Dispatch is the uncomfortable column. Skipping prepare does not touch it, and the recorded `readinessWaitMs` covers the whole step, so it does not say where the time goes. The fastest native dispatch of a slot-backed run took 8 s.

**Gap 5. A quiet worker looks stuck, and review means publish.** Reading `run-monitor/violations.ts` and `nudges.ts`, a native worker idle for 20 minutes is marked `stuck`, receives up to five "You appear stuck" nudges, then opens a blocked card. For a worker waiting on Arthur's reply, that is wrong. I traced this in code and did not reproduce it live. The other half is `resolve-interactive run-review`, which switches the run to `reviewed`, continues into publication, and accepts no reviewer or model.

## 2. Proposed design

### Decision: extend `mode: interactive`

`flowType: interactive` is the wrong shape. ADR-018 rejected modes as flow types because the combinations multiply, and ADR-024 repeats the rule. A new flow would need its own steps, templates, pack config and UI cases to describe a dev run with a human attached.

`farmslot run create --interactive` fills in defaults:

```text
flowType              dev
mode                  interactive
devInteractiveProfile lightweight
transport             native
prepareProfile        interactive   (new built-in, git phase only)
parentSession         the calling session, from FARMSLOT_NATIVE_SESSION_ID
```

I would not add a `run start` alias. Two verbs for one action is how people end up with two mental models.

### CLI contract

```bash
# Start. The task is free text, a ticket ref or a TASK.md.
farmslot run create --interactive --project echobridge-farm \
  --ticket "Show upload progress on the meeting list" \
  [--slot <id>] [--base <ref>] [--prepare-profile <name>] \
  [--parent <session> | --no-parent] [--runner <r>] [--model <m>] --json

# Talk. Same commands as any chat, addressed by run.
farmslot chat send  --run <runId> --queue --message-file -
farmslot chat steer --run <runId> --message "Keep the old label"
farmslot chat read  --run <runId>

# Optional second-model review. The run stays open.
farmslot run review <runId> [--runner codex] [--model <m>] [--effort high]

# Finish.
farmslot run close <runId> [--pr <n>] [--keep | --discard]
```

`--interactive` conflicts with `--mode autonomous`, `--mode validation`, any other `--flow-type`, and `--transport tmux`. Those combinations fail with a message that names the conflict.

### RPC contract

```ts
// packages/protocol/src/rpc/run.ts
interface RunCreateParams {
  // existing fields unchanged
  /** Lead that receives turn and question callbacks. Same principal only. */
  parentSession?: { executionNodeId: string; sessionId: string };
  /** PR 2. Omitted means 'slot'. */
  placement?: 'slot' | 'worktree';
}

interface RunReviewParams {
  runId: string;
  reviewer?: { runner: string; model?: string; effort?: string };
}

interface RunCloseParams {
  runId: string;
  prRef?: string;
  /** Omitted refuses when work would be lost. */
  unsavedWork?: 'keep' | 'discard';
}
```

`parentSession` is an address and `nativeSession` stays the verified claim. The gateway checks that the parent belongs to the calling principal, as `native.session.create` does today. `run.create` returns as soon as the run exists. The caller waits on the run for the worker session to appear.

### Checkout and the 5 second target

The target is defined as run created to clean checkout at `origin/main`, on a slot that was already free. It excludes runner startup.

The `interactive` profile is a gateway built-in with `phases: ['git']`, next to `blindReviewPrepareProfile()` in `prepare/prepare-profile-config.ts`. A pack can override it by declaring `prepare.profiles.interactive`. Fixtures, deps, simulators and Metro stay off until someone passes `--prepare-profile` or the worker runs them.

The target looks reachable. I timed plain git on `mini` with scratch clones, since removed.

| Operation                            | farmslot     | audiolab                                      |
| ------------------------------------ | ------------ | --------------------------------------------- |
| New detached worktree at main        | 1.2 to 2.3 s | 0.9 s warm, 13.4 s when blobs had to download |
| `git fetch origin main`, nothing new | not timed    | 0.65 to 0.67 s                                |

Those are git costs only. The gateway's claim, lock and task writing come on top. `find-slot` plus `write-task` medians add 4 to 7 s today, so PR 1 has to run the git phase alongside task writing or trim both. If the canary measures 7 s, the ADR should say 7 s.

PR 1 also splits dispatch into named timings (admission, auth check, launch, first prompt accepted). We cannot promise a fast first turn until we know which one costs a minute.

**Slot first, worktree second.** The default placement is a ready slot. It keeps `node_modules` from its last prepare, has ports assigned, and already has locks, cleanup and UI. A new worktree has none of that. PR 2 adds `placement: 'worktree'` for docs, CLI and server work when slots are busy, reusing `addWorktree` with its limits of 20 per host and 10 GB free. It follows the `slotId = null` precedent from repair workspaces.

### Binding the worker to the lead

When the gateway ensures the worker session for an interactive run, it also:

1. Writes the worker's links record with `hierarchy` pointing at `parentSession`, `runIds: [run.id]`, the project and the branch.
2. Marks the record `leadDriven: true`.
3. Sets `FARMSLOT_RUN_ID` and an absolute `FARMSLOT_TASK_DIR` for every runner.

The `workerManaged` exclusions then become "worker-managed and not lead-driven". Autonomous workers keep today's silence. `FARMSLOT_RUN_ID` joins `BLOCKED_NATIVE_SESSION_ENV_KEYS` so a chat cannot claim another run through `--env`.

Steering stays pinned. `chat --run <id>` sends the run ID, and the gateway resolves the current context, generation and lease on the server before calling `routeNativeWorkerInput`. A direct call to a worker session without a run or a pin is still refused. The resolver accepts only the run's owner, and only for lead-driven runs.

### Turns, callbacks and run state

The run stays in its `monitor` step for the whole conversation. Turn state is a separate field, `engineState.interactiveDev.waitingOn: 'worker' | 'lead'`.

| Event                                          | Run                                                 | Lead receives                                                        |
| ---------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------- |
| Lead or Arthur sends a message                 | `waitingOn: worker`                                 | Nothing                                                              |
| Message sent mid-turn with `chat steer`        | Joins the current turn where the runner supports it | Nothing                                                              |
| Message sent mid-turn with `chat send --queue` | Runs after the turn ends, in order                  | Nothing                                                              |
| Turn ends                                      | `waitingOn: lead`, stuck and timeout clocks paused  | Settlement message, queued                                           |
| Worker asks a question                         | `waitingOn: lead`                                   | Waiting escalation. Arthur or the lead may answer, first answer wins |
| Worker runs `mark complete`                    | Held for the operator, as today                     | "Ready to review or close"                                           |
| Lead session ends                              | Unchanged, run stays open                           | Nothing. Arthur sees it in Command Center                            |
| Worker process dies                            | Existing recovery applies                           | Blocked card and escalation                                          |

Arthur and the lead share one conversation, so both sides see every message. Each keeps its `[from: ...]` tag. The settlement message should say who spoke last, otherwise a lead will undo an instruction Arthur gave ten seconds earlier.

An idle run still holds a slot. After 4 hours of `waitingOn: lead`, post one reminder. Never auto-close.

### Run Detail

Most of this is a data problem, since `apps/command-center/ui/src/components/runs/` already renders cost, evidence, sessions, diffs and the interactive handoff.

- **Diff.** Compare the worktree with `worktreeHeadAtDispatch`, uncommitted files included, and refresh when a turn ends. After close, show the saved final diff.
- **PR pills.** Read them from `prPublications`. For lead-driven runs, a PR the worker opens on the run's branch attaches through `attachRunPublication` without waiting for close.
- **Screenshots and files.** Files in `$FARMSLOT_TASK_DIR/artifacts` work today. PR 1 adds a `runId` to drops made with `FARMSLOT_RUN_ID` set, once the gateway confirms that the calling session belongs to that run.
- **Cost and turns.** Use `sessionUsage` and `liveSessionUsage`, and show turn count, steer count and time spent waiting on the lead. The lead's own cost stays on the lead's session.

### Cross-review

`farmslot run review` starts one read-only reviewer over the diff from `worktreeHeadAtDispatch` to `HEAD`. It refuses a dirty tree and lists the files, because findings need a stable commit to point at. With no flags it uses the pack's `review` block, and otherwise picks a different model family from the worker.

Findings land on Run Detail and in the lead's queue. They do not go to the worker automatically. The lead decides which ones are worth a turn. The run returns to `waitingOn: lead` and never moves toward publication. `resolve-interactive run-review` keeps its current meaning.

### Close and teardown

`run close` ends the worker, saves the final diff and usage, copies artifacts, then frees the checkout. With `--pr` it maps to `link-pr-and-ci-watch`. Without, it maps to `done-no-pr`.

| State at close                      | Default                                    | `--keep`                                       | `--discard`                                  |
| ----------------------------------- | ------------------------------------------ | ---------------------------------------------- | -------------------------------------------- |
| Clean, all commits pushed or merged | Free the checkout, delete the local branch | Same, branch kept                              | Same as default                              |
| Clean, unpushed commits             | Refuse, list commits                       | Free the slot, keep the branch                 | Delete the branch, record its SHA on the run |
| Uncommitted files                   | Refuse, list files                         | Save a patch in the artifacts, keep the branch | Remove the files                             |

Remote branches are never deleted here. A refused close leaves the worker alive so the lead can say "commit and push". Repeating a finished close returns the same result.

## 3. Pack changes

With the profile built in, no farm needs a `prepare` edit. The framework should also stop applying autonomous proof rules to lightweight interactive runs. `resolveWorkerTerminalContract` in `packages/agent-runtime/scripts/worker-terminal-contract.cjs` already relaxes `requireSignal` for interactive `pr-complete`. The same place should drop required artifacts and `acceptance.require` for interactive dev with the lightweight profile. The function receives `mode` today and will need the profile too.

| Farm            | `project.json`                                                                                | Template                                                                |
| --------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| audiolab-farm   | None. `dev/interactive` is already the interactive default                                    | Slim `dev-interactive.md`, which demands three reports and recipe proof |
| farmslot-farm   | None                                                                                          | None. Already uses `checklist: none`                                    |
| echobridge-farm | Add the interactive default below. Today these runs silently get the autonomous `dev/default` | Slim `dev-interactive.md`, same reason                                  |
| siteed-web-farm | Add the interactive default below                                                             | Add `dev-interactive.md`, which does not exist                          |

The same entry goes into `execution_templates.defaults` for echobridge and siteed-web:

```json
{ "when": { "flow": "dev", "runMode": "interactive" }, "templateId": "dev/interactive" }
```

The slim template is short: read the task, work in small turns, put screenshots in `$FARMSLOT_TASK_DIR/artifacts`, never open a PR unless told to, and run `mark complete` only when the lead says so.

**Adoption is progressive.** A pack with no changes still gets the fast checkout, steering, callbacks and close. The template only improves the worker's manners.

**No MetaMask assumptions.** The contract uses git, a session and a task directory. It needs no Jira key, simulator, wallet fixture, Metro or CDP port. MetaMask packs keep their defaults because nothing changes unless `--interactive` is passed.

**Fixtures and recipes are opt-in.** Use `--prepare-profile core`, or a pack profile such as audiolab's `native-client-ios`. A recipe the worker chooses to run still appears as evidence.

Only `farmslot-farm` is tracked in the farmslot repo. The other three packs change in their own repos.

## 4. Delivery

Two PRs in farmslot, then small pack commits. The house rule is one PR per task unless Arthur asks for a split. The brief asked for an ordered plan, and this boundary is real because PR 1 is useful alone and PR 2 can be dropped.

### PR 1: lead-driven interactive runs on a slot

| Package                     | Files                                                                                                                                                                                                       | Change                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| protocol                    | `rpc/run.ts`, `rpc/registry.ts`, `rpc/native-session-env.ts`, `contracts/runs/engine-state.ts`                                                                                                              | `parentSession`, review and close RPCs, blocked env key, `waitingOn` |
| cli                         | `commands/run.ts`, `commands/run-operator-exits.ts`, `commands/chat.ts`                                                                                                                                     | `--interactive`, `run review`, `run close`, `chat --run`             |
| gateway, start              | `prepare/prepare-profile-config.ts`, `methods/run/create-plan-validation.ts`, `run-engine/dispatch-lifecycle-steps.ts`                                                                                      | Built-in profile, defaults, dispatch timings                         |
| gateway, session            | `runners/native/worker-launch.ts`, `runners/native/worker.ts`, `methods/native-session.ts`, `native-control/session-links.ts`, `native-control/child-settlement.ts`, `native-control/waiting-escalation.ts` | Env, hierarchy, server-side pin, callbacks                           |
| gateway, monitor and finish | `run-engine/run-monitor/violations.ts`, `run-engine/run-monitor/nudges.ts`, `methods/run/interactive-dev.ts`                                                                                                | Waiting state, review that holds, safe close                         |
| agent-runtime               | `scripts/worker-terminal-contract.cjs`                                                                                                                                                                      | Lightweight interactive rules                                        |
| command-center              | `components/runs/*`                                                                                                                                                                                         | Waiting state, turn counts, live diff, run-linked drops              |
| docs                        | `docs/adr/088-interactive-lead-driven-runs.md`                                                                                                                                                              | This record                                                          |

### PR 2: worktree placement without a slot

`packages/agent-runtime/src/native/worktree.ts` is reused as is. The work is in `run-engine/` slot selection, `methods/run/create-plan-validation.ts`, a run-owned workspace record modelled on `pr-monitoring/repair-workspace.ts`, and the readers that assume a slot. Go ahead only if PR 1 shows leads waiting for slots.

### Pack commits

Echobridge and siteed-web get the default and the template, audiolab gets the slimmer template. Ship after PR 1 is deployed.

### Canary

Run on a ready `macpro-echobridge-*` slot from a real lead session. Echobridge is the best test because it has no `prepare` block and the wrong default template today. `mini-audiolab-1` is reserved and stays out of it.

Unit tests cover the pure parts only: flag conflicts, terminal contract resolution and the close decision table.

**Fast check, budget 15 s once the worker is ready.** One script against the live gateway, using a cheap model:

1. Create the run from a lead session with a one-line task. Record created-to-checkout time, target 5 s. Record dispatch separately, with no pass limit until we have the breakdown.
2. Start the 15 s clock when the worker accepts input. Send a task with a deliberate pause, steer it mid-turn, and require the steered word in the reply.
3. Confirm the worker sees the right `$FARMSLOT_RUN_ID`, writes a PNG into `$FARMSLOT_TASK_DIR/artifacts` and edits one file.
4. Require one settlement message in the lead's queue, and the diff and PNG on the run.
5. Close with the file uncommitted and require a refusal. Close with `--discard`. Require a clean slot, no local branch and no live worker.

I am not claiming 15 s from an empty prompt to teardown. Current dispatch times rule it out, and a canary that always fails teaches people to ignore it.

**Slow check, once before merge.** Run one real audiolab or echobridge change with Arthur steering, a cross-review and a PR. Leave one worker idle for 25 minutes and confirm it gets no nudge.

### Non-goals

- A new flow type, step pipeline or session kind.
- Changes to autonomous, validation or MetaMask runs.
- Turning an existing chat into a run. That needs a different ownership transfer and can come later.
- Automatic merge, automatic PR creation or automatic forwarding of review findings.
- Tmux transport.

### Risks

- Opening `workerManaged` sessions is the sensitive change. A predicate that is too broad would let a lead write into autonomous or evaluation workers, so the canary must also prove that an autonomous worker still refuses `chat steer --run`.
- Slots kept warm by idle conversations reduce autonomous capacity. The 4 hour reminder only makes that visible.
- `node_modules` on a reused slot can be behind `origin/main`. The profile should compare the lockfile with the last deps run and warn, not install.

## Decisions

Arthur answered the four open questions on 2026-12-31.

1. **Placement: a ready slot first.** Every interactive run takes a ready slot, the default that section 2 names `placement: 'slot'`. PR 2, worktrees without a slot, is on hold. With one placement there is nothing to choose, so the `placement` parameter arrives with PR 2.
2. **Default on the four non-MetaMask farms: now.** A `dev` run created from a lead session is interactive when its pack sets `default_lead_run_mode: "interactive"`. `farmslot-farm` sets it in PR 1. The audiolab, echobridge and siteed-web packs each get that line in their own repo after PR 1 is deployed. Backlog and scheduled runs stay autonomous, and MetaMask packs change only when someone passes `--interactive`.
3. **Discard: leads may do it directly.** `run close` still checks who owns the run. It refuses unsaved work when neither `--keep` nor `--discard` is passed, records the SHA of a discarded branch on the run, and never deletes a remote branch.
4. **Scope: PR 1 ships whole**, across every package it touches.

## PR 1 implementation notes

- `prepare` keeps a warning step when `package.json` or the lockfile changed since the last recorded install in the checkout. It installs nothing.
- The node checks a task's terminal contract against its own configuration, so the contract carries `leadSettles: true` and the node resolves the same relaxed rules from it. It accepts that mark only on an interactive `dev` task.
- A lead-driven worker gets a two-line checklist. The operator checklist stops at human gates and records a CI check, neither of which a lead asks for.
- A lead-driven run reports its own turn, steer and lead-wait counts. The 25 minute stall timer stops while the run waits on the lead.
- `run close --pr` leaves the checkout on its branch until CI watch ends, so it refuses to discard unpushed commits.
- `run close` writes down the PR, the choice and the state of the files before it stops the worker, and the result before it touches the checkout. If the gateway stops halfway, running it again without flags finishes the same close. It refuses other flags, and it refuses if the checkout holds anything the recorded choice did not cover. The commit the checkout is going to is recorded too, so a retry recognizes files that a killed Git had already switched. A tracked file that somebody deleted in the meantime is reported, not restored. The saved patches are never written twice. Until then a restarted gateway leaves the run alone, because its engine would take the stopped worker for a finished one.
- A close deletes only the files it recorded; it never runs `git clean`. It never saves or deletes an ignored file either, because one can hold credentials. If the close would take away the ignore rule of a file on disk, or write over an ignored file, it refuses with `--keep` and `--discard` alike, names the paths and leaves the checkout alone. That happens when the rule was never committed, or exists only on the branch the close leaves.
- A close never moves a branch that exists. If the branch it should keep now points at another commit, it refuses and changes nothing.
- If the files or commits change while the worker stops, the close keeps everything, even with `--discard`, because nobody decided about that work. When the staged version differs from both the commit and the files, it gets a second patch, `staged.patch`. That includes a staged deletion of a file that is still on disk.
- The slot can go to another run while a close is stopped. A close first confirms that its run still holds the slot and that the files are the ones it read.
- While a close runs, its fence is on the slot row (`close_fence`), so it survives a gateway restart. The cleanup command leaves its PID and start time in the checkout's Git directory, under the fence's token. A forced `slot.release`, an orphan reset or another close asks the slot's host about that process. If it runs, they refuse. If it has ended, or the PID belongs to another process after a reboot, they clear the fence and go on. A command that never started is revoked, so it cannot start late.
- `--pr` is resolved to one PR before the worker stops. The close counts as done only once the pipeline runs again.
- `chat send --run` refuses `--wait`. The lead already gets a message when the turn ends.
- `scripts/runner-validation/gateway/lead-driven-run.mts` proves the whole loop on an isolated gateway, with real Git repositories and a scripted worker. It kills the gateway four times during one close, once with the cleanup command still running afterwards, and makes one attempt fail halfway through dropping the files. It does not cover `run close --pr`, which needs GitHub.

Measured with that script on an idle Mac mini (2026-12-31):

| Step                          | Time   | Target |
| ----------------------------- | ------ | ------ |
| Run created to checkout ready | 4.3 s  | 5 s    |
| Dispatch, total               | 1.3 s  |        |
| Dispatch: admission           | 0.06 s |        |
| Dispatch: runner auth check   | 0.05 s |        |
| Dispatch: worker launch       | 0.6 s  |        |
| Dispatch: first prompt        | 0.2 s  |        |
| `run close --keep`            | 13 s   |        |
| `run close --discard`         | 12 s   |        |

Six quiet runs took 4.0 to 4.7 s to a checkout. With other jobs on the machine it rose to between 5 and 8 s.
