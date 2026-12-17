# ADR-078: Unified Plan, Co-Pilot Lead, and Zero-Slot PR Monitoring

- **Status:** Accepted
- **Date:** 2026-12-17
- **Owner:** Arthur / Farmslot
- **Related:** [ADR-016](016-d9-copilot.md), [ADR-040](040-work-graph-orchestration.md), [ADR-051](051-principal-and-credential-model.md), [ADR-055](055-persistent-pr-monitoring-and-review-intake.md), [ADR-058](058-static-review-and-farm-owned-qa.md), [ADR-073](073-native-interactive-cards.md), [ADR-075](075-slot-multiplexing-and-unified-execution-plan.md), [ADR-077](077-visual-plan-workbench-and-stacked-prs.md)

## Context

Farmslot has built strong individual pieces over the past year: fleet observer and Co-Pilot chat ([ADR-016](016-d9-copilot.md)), horizontal dependency DAGs ([ADR-040](040-work-graph-orchestration.md)), principal-scoped authorization ([ADR-051](051-principal-and-credential-model.md)), persistent PR monitoring ([ADR-055](055-persistent-pr-monitoring-and-review-intake.md)), slot-free static review workspaces ([ADR-058](058-static-review-and-farm-owned-qa.md)), interactive operator cards ([ADR-073](073-native-interactive-cards.md)), single-laptop slot multiplexing ([ADR-075](075-slot-multiplexing-and-unified-execution-plan.md)), and the visual Plan workbench ([ADR-077](077-visual-plan-workbench-and-stacked-prs.md)).

On a solo operator's laptop with 1 to 2 physical runtime slots, 16 to 32 GB RAM, and tight SSD headroom, those pieces still leak resources and force mental context switches across four gaps:

1. **Planning entry points stay fragmented.** Legacy Alpha navigation entries (`Roadmap`, `Backlog`, `Graphs`) still appear beside `#plan`, and `#plan` opens on a flat queue with a fleet-wide `.slot-pills` active-slot wall instead of showing live execution graphs.
2. **Co-Pilot lacks a clear ownership contract over multi-graph plans.** Without explicit node ownership and bounded AFK goal envelopes, conversational lead turns drift from graph state or stall waiting on long turns.
3. **Interactive cards split across Chat and Plan.** Operator prompts need one bounded receipt lifecycle across Chat and `#plan` so pending proposals stay clickable without duplicating side effects or bypassing CSP isolation.
4. **Long-term PR monitoring still pulls work back onto heavy slots.** Handing a published PR from [ADR-075](075-slot-multiplexing-and-unified-execution-plan.md) detached CI watch into [ADR-055](055-persistent-pr-monitoring-and-review-intake.md) long-term monitoring works at 0 slots while idle, but small follow-up fixes (lint, typo, review comment, doc tweak) still contend for scarce simulator or browser slots or fail `git worktree add` when a slot holds the local branch ref.

## Decision

Unify the solo-operator loop around one low-resource architecture anchored on 1 to 2 physical slots, 16 to 32 GB RAM, and tight SSD budgets.

### 1. End-to-end 1-slot lifecycle

```text
Ideas -> Plan (Visual Multi-Graph Canvas + Lead Cards)
      -> Bounded Slot Validation (1-2 heavy slots)
      -> Immediate Slot Release (free-slot park / PR handoff)
      -> 0-Slot Long-Term PR Monitoring (ADR-055 + lazy off-slot repair)
```

- **Ideas to Plan:** Capture rough ideas in `#plan?tab=ideas`, refine into backlog specs (`#plan?tab=queue`), and wire execution dependencies directly on `#plan` (default `Graph` tab). Remove legacy Alpha planning menus (`Roadmap`, `Backlog`, `Graphs`) while normalizing `#roadmap?...`, `#backlog?...`, and `#work-graphs?...` onto `#plan?tab=ideas|queue|graph` with all query parameters intact and zero `ALPHA` banner.
- **Visual Multi-Graph Canvas Overview:** `#plan` opens on the `Graph` tab in a Multi-Graph Canvas Overview showing all active and live execution graphs grouped by status, with live node status pills and 1-click focus into a single-graph DAG, Slot Swimlanes, or `All plans (N)` inventory. The `#plan` header replaces the fleet-wide `.slot-pills` wall with compact plan-relevant counts (active plans, queued/restore counts, parked/monitored 0-slot counts) and collapses empty multiplexer notices when idle.
- **Bounded Slot Validation:** Heavy runtime slots (simulators, emulators, full dev servers, browser profiles) are reserved only for active build, implementation, or runtime QA turns.
- **Immediate Slot Release:** As soon as a run publishes a PR, waits on external CI/review, or hits an operator decision, the gateway releases the slot under [ADR-075](075-slot-multiplexing-and-unified-execution-plan.md) `free-slot` posture so the next queued or restore-pending item starts immediately.
- **0-Slot Long-Term PR Monitoring:** Published PRs hand off cleanly to [ADR-055](055-persistent-pr-monitoring-and-review-intake.md) persistent PR monitoring at 0 slots and 0 MB idle workspace footprint until merge or close.

### 2. Co-Pilot Lead and WorkGraph ownership

Building on `#3017`'s bundled short-turn playbook, additive `SOUL.md` layering, and rollover-safe `copilot --queue` delivery:

- **Short-turn lead loop:** Co-Pilot Lead operates through short, non-blocking turns that inspect live gateway state, update `WorkGraph` state, and enqueue bounded work rather than holding long blocking turns or polling in-session. Rollover-safe `copilot --queue` preserves queued notifications across session rollovers without dropping reports.
- **Canonical WorkGraph node types:** Co-Pilot Lead maintains live `session`, `backlog`, `monitored-pr`, and `reference` nodes inside [ADR-040](040-work-graph-orchestration.md) work graphs so active operator chats, dispatchable backlog tasks, 0-slot monitored PRs, and external blockers live on one canvas without overloading [ADR-024](024-run-lanes-and-run-family-model.md) vertical run families.
- **Bounded AFK Goal envelopes under ADR-051:** Autonomous overnight batches execute inside explicit goal envelopes specifying allowed projects, max active slots, spend cap, failure isolation (`isolate` default), and stop conditions. Every envelope inherits [ADR-051](051-principal-and-credential-model.md) default-deny authority: execution authorship follows the originating principal, deferred starts re-validate principal grants before dispatch, and Co-Pilot Lead cannot escalate credentials or silently approve publish/merge gates.

### 3. Unified interactive card lifecycle across Chat and `#plan`

Extend [ADR-073](073-native-interactive-cards.md) interactive cards (`farmslot-card` v1) so Lead proposals render identically in Chat and `#plan`:

- **Strict payload bounds and CSP sandboxing:** Cards enforce schema allowlists, bounded item/option/snippet limits, and typed semantic targets (`InteractiveCardTarget`). Rich visual or HTML artifact previews render only inside sandboxed CSP frames (`sandbox` without same-origin privilege escape) with authenticated gateway artifact paths; raw URLs and inline scripts are rejected.
- **Shared receipt states (`open`, `past`, `dismissed`):** Both Chat and `#plan` project every card through one receipt state machine:
  - `open`: actionable proposal awaiting operator input; never auto-dismissed by incoming queued worker messages.
  - `past`: settled receipt (`submitted`, `dispatched`, or `replaced` when a newer card with the same identity supersedes it), locked against double-submission and showing its resulting action or run link.
  - `dismissed`: locally closed by the operator without forcing a follow-up turn.
- **Proposal vs execution separation:** Rendering a card in Chat or `#plan` grants zero execution authority. Clicking an action either posts an explicit operator reply or invokes an operator-authenticated gateway RPC.

### 4. ADR-075 <-> ADR-055 handoff and lazy 3-tier off-slot PR repair worktrees

Close the resource gap between short-term run CI watch ([ADR-075](075-slot-multiplexing-and-unified-execution-plan.md)) and long-term PR monitoring ([ADR-055](055-persistent-pr-monitoring-and-review-intake.md)):

- **Zero-slot handoff:** When a run enters detached CI watch or publishes a PR and releases its heavy slot, the gateway links the run's canonical PR identity (`host`, `repo`, `number`) to an [ADR-055](055-persistent-pr-monitoring-and-review-intake.md) monitor subscription. Monitoring consumes 0 physical slots and 0 MB of extra disk while idle.
- **0 MB-idle lazy worktree allocation:** When an actionable PR incident arrives (review comment, minor CI lint/typecheck failure, doc/config fix), the execution node allocates a disposable repair worktree on demand from the project or slot git object store, reusing [ADR-058](058-static-review-and-farm-owned-qa.md) workspace primitives.
- **Detached `HEAD` checkout and refspec push:** Lazy repair worktrees always check out **detached `HEAD` at `origin/<branch>`** (never attaching a local branch ref) and push updates with `git push origin HEAD:refs/heads/<branch>` (with exact-head verification before push). Because no local branch ref is checked out in the repair worktree, `git worktree add` never collides with a heavy slot that currently holds or previously checked out the same local branch.
- **3-tier repair escalation ladder:**

| Tier                                   | Allocation                                                                                                                | Intended work                                                                       | Resource posture                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **Tier A (Zero-install)**              | Detached worktree only, no package install or build artifacts                                                             | Code edits, lint/format fixes with repo tools, doc/config/test fixes                | Minimal disk (working tree delta only), 0 heavy slots              |
| **Tier B (Opt-in shared-cache / CoW)** | Detached worktree with opt-in shared dependency cache or copy-on-write clone (`clonefile` / reflink / package store link) | Typecheck, fast unit tests, schema generation                                       | Bounded disk budget, 0 heavy slots, explicit per-project opt-in    |
| **Tier C (Full-slot escalation)**      | Explicit handoff to dispatch queue `restore-pending` / heavy slot                                                         | Native mobile builds, simulator/emulator tests, browser CDP QA, full runtime proofs | Acquires 1 physical slot under normal admission and pressure gates |

- **Concurrency, disk budget, pressure gating, and orphan cleanup:**
  - `maxConcurrentLightRepairs` defaults to `1` per node so light repairs never thrash laptop CPU or RAM alongside an active heavy slot.
  - Every node enforces a strict worktree count cap and disk budget before creating a Tier A or Tier B repair workspace, gated by existing host memory/disk pressure checks.
  - Repair worktrees are removed automatically on PR merge, PR close, idle TTL expiry, and node startup orphan sweep so disk usage returns to 0 MB when PRs settle.

## Consequences

### Positive

- **One canonical planning surface:** Removing Alpha `Roadmap`, `Backlog`, and `Graphs` menus eliminates split-brain navigation while keeping every legacy bookmark and deep link working via canonical `#plan?tab=...` normalization.
- **Immediate multi-graph visibility:** Landing on `#plan` shows live execution graphs at a glance without scrolling past a fleet-wide slot wall or clicking through a flat table.
- **Sustained 1-slot laptop throughput:** Heavy slots stay dedicated to active build/validation turns while long-term PR monitoring and Tier A/B light repairs run off-slot with 0 MB idle footprint and zero git branch-ref lock collisions.
- **Consistent governance:** Co-Pilot Lead goals, interactive cards, and lazy PR repairs all inherit [ADR-051](051-principal-and-credential-model.md) principal authority and [ADR-058](058-static-review-and-farm-owned-qa.md) workspace isolation.

### Trade-offs and risks

- **Tier B cache hygiene:** Shared caches or CoW clones can drift if lockfiles change across branches; Tier B must stay opt-in per project and fail closed to Tier C when lockfile hashes or native bindings diverge.
- **Exact-head push races:** Because a detached repair worktree pushes `HEAD:refs/heads/<branch>`, concurrent human pushes can advance the remote branch; repairs must fetch and verify expected remote `HEAD` before pushing and fall back to conflict attention rather than force-pushing.
- **Canvas density across many graphs:** Multi-graph overview cards must stay compact (bounded node pill previews with 1-click focus into the full DAG or Swimlanes) so large fleets remain scannable on laptop screens.
