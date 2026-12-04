# ADR-075: Single-Laptop Slot Multiplexing and Unified Execution Plan

**Status:** Accepted  
**Date:** 2026-12-04  
**Owner:** Arthur / Farmslot  
**Related:** [ADR-038](038-gate-held-worker-session.md), [ADR-040](040-work-graph-orchestration.md), [ADR-041](041-roadmap-idea-refinement-layer.md), [ADR-044](044-backlog-launch-plans.md), [ADR-054](054-run-resource-posture.md), [ADR-055](055-persistent-pr-monitoring-and-review-intake.md), [ADR-058](058-static-review-and-farm-owned-qa.md), [ADR-071](071-gateway-change-notifications.md)

## Context

Farmslot's slot architecture isolates each concurrent coding agent inside its own checkout, runtime directory, ports, browser/simulator profile, and evidence bundle. On dedicated multi-machine fleets (64–128 GB workstations with 3–6 slots per project), holding a slot during human gates, CI waits, or decision reviews is inexpensive.

Most individual engineers, however, operate on a **single 24–32 GB laptop** where only **1–2 active runtime slots** (for example, 1 active mobile simulator + 1 active browser extension slot) fit within safe memory headroom without triggering macOS swap thrash or pressure-admission rejections. On these constrained machines, an engineer still wants to queue **8–10 tasks overnight** — feature PRs, bug fixes, static PR reviews, stacked follow-ups, and CI repairs — and wake up to completed PRs and a clean decision inbox.

Farmslot already implements ~80% of the underlying primitives:

- Write-ahead `free-slot` parking and staged restore ([ADR-038](038-gate-held-worker-session.md), [ADR-054](054-run-resource-posture.md), `services/gateway/src/machine-parking/service.ts`).
- Pressure-aware exclusive-claim dispatch queue and off-slot static `review-pr` workspaces ([ADR-058](058-static-review-and-farm-owned-qa.md), `services/gateway/src/backlog/dispatch-queue.ts`).
- Horizontal DAG orchestration with stacked-PR retargeting ([ADR-040](040-work-graph-orchestration.md), `services/gateway/src/work-graph/`).
- Persistent PR monitoring and repair intake ([ADR-055](055-persistent-pr-monitoring-and-review-intake.md)).

An end-to-end audit of these subsystems revealed **five structural leaks** that currently stall 1–2 slot overnight execution, plus **UX fragmentation** across four disconnected Alpha planning views:

1. **Blocked and `needs-decision` runs permanently hog slots:** `machine-parking/service.ts` refuses to park `needs-decision` or non-gate `blocked` runs (`STATUS_NOT_ELIGIBLE`) and fails closed on dirty working trees, while `finished-slot-reclaim.ts` refuses to reclaim them. One run asking a question or awaiting a result decision consumes the laptop's only active slot until morning.
2. **Restoring a parked run fails synchronously if the slot is busy:** `restoreForGateResolution` and `machine.pause.restore` fail immediately with `RESTORE_SLOT_TAKEN` when another run occupies the slot, rather than queuing a deferred restore to fire as soon as a compatible slot frees.
3. **Parking during `ci-watching` stops CI observation:** Parking a `ci-watching` run cancels the run engine and pauses CI watch (`lifecycle-control.ts`), forcing an operator to choose between holding a heavy runtime slot idle during 20–40 minute CI runs or losing automatic CI-fix follow-ups.
4. **Cross-slot reload refuses all tmux and non-portable runners:** Every tmux runner declares `sessionPortability: 'workspace'` (and several runners lack tmux `gracefulExit`), blocking re-homing across sibling slots on `RESTORE_REHOME_SESSION_NOT_PORTABLE`.
5. **Single-node failures stall entire overnight graphs and upstream merges require manual ticks:** `WorkNode.onFailure` (`isolate` / `skip-dependents`) is declared in protocol but unimplemented in `work-graph/store.ts` (one failure flips the whole graph to `needs-attention`), and external GitHub merge checks run only on manual operator ticks.
6. **Planning UX is fragmented across 4 Alpha surfaces:** `Roadmap`, `Backlog`, and `Graphs` are hidden behind the `alpha` flag in Command Center; `Dispatch Queue` has no top-level route and hides parked runs; Backlog forbids enqueueing items attached to a graph; and Companion buries `Dispatch Queue` and `Work Graphs` two levels deep inside `Advanced → Backlog`.

## Decision

Introduce **Single-Laptop Slot Multiplexing** across the gateway scheduler and unify Farmslot's planning views into one first-class **`Plan`** experience so **1–2 physical slots can reliably multiplex 8–10+ queued, parked, and dependent runs overnight**.

```text
                       Unified `Plan` Surface (Queue | Graph | Ideas)
                                             │
            ┌────────────────────────────────▼────────────────────────────────┐
            │                Slot Multiplexer Scheduler (Gateway)             │
            │  Priority: [1] restore-pending  ▶  [2] queued  ▶  [3] ready     │
            └──────────┬──────────────────────────────────────────▲───────────┘
                       │ Dispatch / Reload                        │ Auto-Park (`free-slot`)
                       ▼                                          │ on gate / needs-decision /
            ┌──────────────────────┐                              │ blocked / ci-watching
            │  1–2 Physical Slots  │──────────────────────────────┘
            │  (Warm Sim / Chrome) │  Saves branch + `refs/farmslot/parked-wip/<runId>`
            └──────────────────────┘  (0 active slots held while waiting)
                       │
                       ▼  Gateway-side lightweight GitHub polling (ADR-055)
            ┌──────────────────────┐
            │ Detached CI / Review │──► CI fail / review comment / decision resolved
            │  Watch (0 slots)     │    ──► Enqueues high-priority `restore-pending`
            └──────────────────────┘
```

### 1. Expand Auto-Parking (`free-slot`) to All Non-Active Wait States + Safe WIP Snapshots

Extend [ADR-054](054-run-resource-posture.md) `free-slot` parking beyond `HUMAN_GATE` to cover every non-active operator or external wait boundary:

- **Eligible park states:** `gateHeld`, `needs-decision`, `blocked` (including worker questions, review-budget holds, and prerequisite/decision holds), `monitoring` (manual/preemption pause), and `ci-watching`.
- **Safe dirty-tree WIP preservation:** When a run enters `free-slot` parking with uncommitted working-tree changes (`dirtyPaths.length > 0`), the node creates a non-destructive snapshot commit without mutating user branches or stash stacks:
  1. Stage tracked + untracked non-ignored task changes into a temporary index (`GIT_INDEX_FILE` in a private temp path) and write a commit object via `git commit-tree` referencing `HEAD`.
  2. Pin that commit under `refs/farmslot/parked-wip/<runId>` (covered by existing parked-ref retention) and record `{ wipRef, wipSha, baseSha }` inside `run.park.preservedWorkspace`.
  3. Clean the working tree and detach HEAD cleanly so the slot is immediately dispatchable.
  4. On restore, check out the branch tip, verify `baseSha === HEAD`, and re-apply the WIP tree cleanly (`git read-tree` / `git checkout <wipSha> -- .` without creating a stray commit on the user branch). If the branch tip diverged externally, fail closed with an explicit conflict status instead of silently discarding work.
- **Constrained-machine default posture:** When a project has `<= 2` active slots configured on the target machine (or when **Overnight Mode** is enabled on a batch/graph), the effective default `waitPolicy` resolves to `'free-slot'` unless explicitly overridden by the operator or project policy to `'keep-for-validation'`.
- **Warm-infra affinity across consecutive same-project runs:** When freeing a slot to immediately dispatch another queued run for the **same project** on that slot, retain warm shared runtime infrastructure (such as an already-booted simulator or pre-warmed dev server) where safe, while still shedding heavy runtimes when switching projects, hitting memory pressure, or going idle.

### 2. First-Class `restore-pending` Priority Lane in the Dispatch Queue

Eliminate synchronous `RESTORE_SLOT_TAKEN` failures on 1–2 slot machines by introducing deferred restores inside `services/gateway/src/backlog/dispatch-queue.ts`:

- Add a queue entry kind (`kind: 'dispatch' | 'restore'`) with `runId` and `restoreTrigger` (`'decision-resolved' | 'ci-failed' | 'review-feedback' | 'manual' | 'upstream-unblocked'`).
- **Scheduling priority:** Eligible `restore` entries always schedule ahead of brand-new `dispatch` entries (within priority tier), preventing starvation of nearly-finished PRs that only need a 3-minute fix or finalize step.
- **Trigger wiring:**
  - When `run.resolveDecision` or `machine.pause.restore` runs for a `free-slot` parked run:
    - If a compatible slot is free immediately and passes pressure admission, restore starts synchronously as today.
    - If all compatible slots are currently busy or pressure-held, the gateway **enqueues a durable `restore` queue item** (idempotent per `runId`), marks the run's park state `restorePending: true` (`restoreQueueItemId`), and returns `{ queued: true, queueItemId }` instead of failing with `RESTORE_SLOT_TAKEN`.
  - Whenever any run settles, cancels, or auto-parks (`free-slot`), the dispatch loop immediately evaluates pending `restore` items before fresh `dispatch` items.

### 3. Detached CI & Review Watching (Zero-Slot Waiting)

Decouple physical slot occupancy from external GitHub CI and PR review waiting:

- When a run pushes its PR and enters `ci-watching` or awaits external PR review under `waitPolicy: 'free-slot'`:
  - The gateway parks the slot (`free-slot`), preserving branch/WIP/session metadata and freeing 100% of slot RAM/simulator resources.
  - Rather than terminating observation, the gateway transitions the run to `detachedCiWatch: true` backed by lightweight gateway-side polling (reusing the [ADR-055](055-persistent-pr-monitoring-and-review-intake.md) GitHub poller cadence and rate-limit budget).
  - **On CI green / terminal pass:** transition cleanly to `done` (or `needs-decision` for final human approval) with **zero slot re-acquisition**.
  - **On CI failure or actionable review feedback:** automatically enqueue a high-priority `restore` item into `dispatch-queue` carrying the structured failure/review delta so the next free slot reloads the run and fixes the issue autonomously.

### 4. Two-Tier Portable Run Reload (Unlocking Every Runner Across Slots)

Replace the all-or-nothing `sessionPortability: 'workspace'` refusal with a deterministic **two-tier reload contract**:

- **Tier 1 — Warm Session Reload (preferred):** Used when restoring onto the original slot (or onto a sibling slot with a native transport declaring `resumeAcrossWorkspaces: true`). Reattaches or resumes the exact persisted runner conversation with structured acknowledgement proof.
- **Tier 2 — Portable Cold Continuation Reload (universal fallback):** Used when restoring onto _any_ free compatible slot for runners whose session files are workspace-bound (including tmux runners, `pi`, `cursor`, `opencode`, or cross-slot re-homes):
  1. Bind the free slot, check out the preserved branch tip, and restore any `refs/farmslot/parked-wip/<runId>` working-tree state.
  2. Materialize a deterministic continuation prompt from the retained task state (`HANDOFF.md`, `SIGNAL.json`, checklist progress, `git diff` summary, and the exact wakeup trigger: operator decision answer, CI failure log excerpt, or PR review comment).
  3. Launch a fresh worker turn in the existing run family / attempt lineage (preserving run ID, PR linkage, and recorded evidence history) without failing with `RESTORE_REHOME_SESSION_NOT_PORTABLE`.
- **Fail-closed safety:** Tier-2 reload is strictly scoped to compatible project slots on authorized machines and refuses if the branch tip cannot be verified or WIP restoration detects conflicts.

### 5. Autonomous Overnight Work Graph Execution

Complete the missing overnight execution guarantees in `services/gateway/src/work-graph/`:

- **Implement `WorkNode.onFailure` policies:**
  - `isolate` (recommended default for overnight batches): mark the failed node `failed` and its transitive downstream dependents `skipped` (or `waiting: upstream-failed`), while allowing all independent sibling branches in the graph to keep running to completion.
  - `skip-dependents`: mark downstream dependents `skipped` and allow the graph to settle cleanly with partial success rather than halting.
  - `halt`: preserve existing strict-stop behavior when explicitly requested.
- **Periodic background graph tick:** Run a lightweight gateway interval (default every 120s when at least one `active` graph exists, respecting GitHub rate limits) so external `merged` / `published` / `reference-status` edges unlock downstream stacked PRs overnight without requiring manual `workGraph.schedulerTick` clicks.
- **General concurrency & budget guardrails:** Extend the dispatch queue's concurrency controls beyond eval suites to support optional per-project / per-machine max-active-slot caps and per-batch spend caps (pausing new fresh dispatches cleanly while still allowing in-flight `restore` completions if within headroom).

### 6. Unified `Plan` UX (Graduating Out of Alpha)

Replace the fragmented 4-screen Alpha experience (`Roadmap` + `Backlog` + `Graphs` + buried `Dispatch Queue`) with **one coherent top-level `Plan` surface** across Command Center and Companion:

1. **Always-Pinned Slot Multiplexer Strip:**
   - Displays physical capacity and flow in one scannable bar:
     - **Active Slots** (`1/1 Mobile`, `1/1 Extension`, plus off-slot static reviews)
     - **Next Up** (`Restore Pending` shown first, then `Queued`)
     - **Parked (0 slots used)** (`Waiting on CI`, `Needs Decision`, `Paused`)
   - Includes an explicit **Overnight Mode** preset toggle (`waitPolicy: free-slot`, `onFailure: isolate`, off-slot static reviews).
2. **Three Views Over One Data Model (`Queue` | `Graph` | `Ideas`):**
   - **`Queue` (default):** Prioritized execution list combining `Restore Pending`, `Queued`, `Parked (0 slots)`, and `Ready` items. Supports drag-to-reorder, inline dependency chips (`Waiting on #11700`), and direct enqueueing even for graph-linked items (automatically routing through graph admission rather than bouncing operators to a separate screen).
   - **`Graph` (DAG):** Interactive DAG view over the exact same items with live node state pills (`Running on slot-1`, `Parked · CI watch`, `Restore queued`, `Blocked by upstream`) and inline gate/retry actions.
   - **`Ideas` (Roadmap):** Preserves the [ADR-041](041-roadmap-idea-refinement-layer.md) markdown-backed idea refinement flow (`rough → refined → promoted`) with 1-click **Add to Queue** or **Add to Graph**.
3. **Morning Digest & Companion Parity:**
   - Surface a concise **Overnight Digest** summary (PRs opened, reviews posted, runs parked awaiting decision with 1-tap _Approve & Queue Restore_, total spend, zero-OOM pressure summary).
   - Promote `Plan` (with `Queue & Parked` default) to a direct first-class destination in Companion rather than burying it under `Advanced → Backlog`.

## Phased Rollout & Verification Criteria

### Phase 1 — Overnight Slot Multiplexer Core (Gateway & Protocol)

- Extend `free-slot` auto-parking to `needs-decision` and `blocked` runs with safe `refs/farmslot/parked-wip/<runId>` WIP snapshots and clean restore verification.
- Add `kind: 'restore'` priority entries (`restore-pending`) to `dispatch-queue.ts` and wire `run.resolveDecision` / `machine.pause.restore` to enqueue deferred restores when slots are busy.
- Default `waitPolicy: 'free-slot'` automatically for projects with `<= 2` active slots.
- Implement `WorkNode.onFailure: 'isolate' | 'skip-dependents'` and periodic background `work-graph` scheduling ticks.
- **Exit gate:** Automated gateway integration tests proving 6 queued/dependent tasks (including 1 `needs-decision` hold with dirty WIP, 1 failed branch with `onFailure: 'isolate'`, and 1 deferred restore) complete cleanly through **1 physical slot** with zero stuck holds.

### Phase 2 — Detached CI/PR Watch & Tier-2 Portable Cold Reload

- Decouple `ci-watching` / PR review waiting from slot occupancy (0 active slots held while polling GitHub; auto-enqueue high-priority `restore` on CI failure or review comment).
- Implement Tier-2 `HANDOFF.md` + branch-tip continuation reload so `pi`, `claude`, `codex`, `cursor`, and `antigravity` can all switch freely across sibling slots without `RESTORE_REHOME_SESSION_NOT_PORTABLE`.
- Add warm-infra affinity across back-to-back same-project runs on a single slot.
- **Exit gate:** Live E2E proof of a run parking on CI watch, freeing its slot for a second PR, detecting a simulated CI failure/review comment, and automatically reloading onto the freed slot to finish.

### Phase 3 — Unified `Plan` UI & Single-Laptop Overnight Benchmark

- Graduate `Plan` (`Queue` | `Graph` | `Ideas`) + pinned **Slot Multiplexer Strip** + **Morning Digest** out of Alpha in Command Center and Companion (with zero native Companion deps so it ships via OTA).
- Record a reproducible **Single-Laptop Overnight Benchmark** (1–2 active slots executing 8–10 mixed PRs, reviews, and stacked follow-ups autonomously with automatic parking/switching/reloading and memory telemetry).

## Consequences

### Positive

- Makes Farmslot immediately practical on standard **24–32 GB developer laptops** (1–2 active slots), removing the hardware barrier to broad team adoption.
- Eliminates silent overnight stalls caused by one blocked run, one failed DAG node, or long GitHub CI waits.
- Collapses four overlapping Alpha screens into one intuitive mental model centered on physical slot multiplexing.
- Builds directly on [ADR-038](038-gate-held-worker-session.md), [ADR-040](040-work-graph-orchestration.md), [ADR-054](054-run-resource-posture.md), and [ADR-055](055-persistent-pr-monitoring-and-review-intake.md) without inventing a parallel scheduler.

### Trade-offs & Risks

- **WIP snapshot fidelity:** Untracked ignored build caches (`node_modules`, `DerivedData`) must never be captured in `refs/farmslot/parked-wip/<runId>`; temporary-index snapshots strictly respect `.gitignore` and cap snapshot size.
- **Tier-2 cold continuation context loss:** A fresh continuation turn loses implicit in-memory reasoning from the prior model session compared to Tier-1 warm resume. Mitigated by structured `HANDOFF.md` + `SIGNAL.json` + exact diff/delta injection and preferring Tier-1 whenever available.
- **GitHub API rate limits on periodic graph ticks:** Background ticks must share the gateway's centralized GitHub polling cache/backoff and run only when active graphs have unresolved external edges.
