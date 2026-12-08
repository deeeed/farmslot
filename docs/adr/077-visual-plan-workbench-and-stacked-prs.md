# ADR-077: Visual Plan Workbench, Slot Swimlanes, and Stacked PR Execution

**Status:** Accepted  
**Date:** 2026-12-08  
**Owner:** Arthur / Farmslot  
**Related:** [ADR-040](040-work-graph-orchestration.md), [ADR-041](041-roadmap-idea-refinement-layer.md), [ADR-044](044-backlog-launch-plans.md), [ADR-054](054-run-resource-posture.md), [ADR-055](055-persistent-pr-monitoring-and-review-intake.md), [ADR-075](075-slot-multiplexing-and-unified-execution-plan.md), [ADR-076](076-first-class-workspaces-and-slot-manual-reservations.md)

## Context

[ADR-075](075-slot-multiplexing-and-unified-execution-plan.md) introduced single-laptop slot multiplexing (`free-slot` auto-parking with safe WIP snapshots, detached 0-slot CI watch, high-priority `restore-pending`, and Tier-2 portable cold reload) so **1–2 active runtime slots can reliably ship 8–10 PRs overnight**, and consolidated Farmslot's planning screens into one top-level `#plan` route (`Queue | Graph | Ideas`).

In daily overnight operation, however, five remaining UX and workflow friction points limit how quickly an operator can assemble, understand, and execute multi-PR batches:

1. **Mandatory graph inventory wall:** Opening `Plan → Graph` drops the operator onto a flat table of work graphs and forces an extra click plus a `← Back to graph inventory` bounce, even when a single active graph (or one live project graph) is clearly the focus.
2. **Cluttered DAG edge rendering:** Long textual edge labels (`complete after rebase`, `complete after gate`) exceed the column gutter width and overlap adjacent node cards and crossing curves on fan-out graphs.
3. **Lack of visual slot ordering and bulk intake:** Queue-only lists do not show which tasks will land on which physical slots in what sequence, nor do they provide a fast bulk ticket drop or drag-and-drop lane ordering without switching between Backlog, Dispatch, and Graph views.
4. **Slow stacked-PR handoffs:** Dependent follow-up PRs frequently wait for full upstream merge or manual stack wiring instead of unlocking as soon as the parent PR passes local review and publishes its branch, then automatically restacking and retargeting when the parent updates or merges.
5. **Missing in-app mental model:** Operators new to AFK multiplexing and graph edges have no embedded explanation of how 0-slot parking, restore priority, or edge types behave directly inside `#plan`.

## Decision

Evolve `#plan` into a **Visual Plan Workbench** built on top of [ADR-075](075-slot-multiplexing-and-unified-execution-plan.md) slot multiplexing and one canonical `WorkGraph` model, locking in five architectural decisions:

### 1. Direct Active-Graph Canvas & Inline Switcher (No Mandatory Inventory Wall)

- Opening `Plan → Graph` (scoped to the active project filter when set, with optional cross-project family graphs) **immediately opens the highest-priority active graph** directly onto the Dependency Map canvas whenever at least one graph exists.
- Auto-selection ranks live graphs (`active` / `running` / `waiting` / `needs-attention`) ahead of `planning` / `paused`, `failed`, `done` / `completed`, and `archived`, breaking ties by most recently updated timestamp.
- Replace the full-width `← Back to graph inventory` bounce with an **inline Graph Switcher bar** in the canvas header:
  - A 1-click active graph selector (`work-graph-switcher`) ordered by live priority so operators switch graphs without leaving the canvas.
  - A compact `All plans (N)` toggle (`work-graph-inventory-toggle`) for operators who explicitly want to inspect or sort the full inventory table.
- Upgrade DAG edge rendering to compact semantic pill badges (`↳ Stack`, `🔀 Rebase`, `⏳ Merge`, `→ After`) with full human descriptions in `<title>` tooltips, dark pill backgrounds, and gutter-staggered placement so labels never bleed into node cards or collide on fan-out/crossing curves.

### 2. Dual-View `#plan` Workbench: Slot Swimlanes + Dependency Map Over One `WorkGraph`

- Move `#plan`'s default landing experience toward **Slot Swimlanes**:
  - Visual columns/lanes representing the operator's available slots, supporting drag-and-drop execution ordering on chosen slots and fast bulk ticket intake (paste/drop multiple tickets or backlog items in one action).
  - Live indicators showing active occupancy, high-priority `restore-pending` items, and 0-slot parked runs (`Detached CI`, `Needs Decision`, `Paused`).
- Provide a **1-click toggle between Slot Swimlanes and Dependency Map (DAG)** backed by the exact same `WorkGraph` and dispatch-queue state—eliminating split-brain planning across separate models.

### 3. First-Class Stacked PR Execution (`stacked-pr`) & Co-Pilot Stack Splitting

- Promote stacked PR dependencies to a first-class workflow (`stacked-pr` edges):
  - **Early child unlock:** A child node unlocks as soon as its parent passes local review and publishes its PR, branching directly off the parent's pushed `HEAD` and targeting the parent PR branch.
  - **Automatic restack & retarget:** When the parent PR receives follow-up commits (from review feedback or CI fixes), downstream children queue an automatic restack onto the updated parent `HEAD`. When the parent PR merges into the default branch, children automatically retarget their base branch and restack cleanly onto the merged base.
  - **Co-Pilot stack splitting:** Allow operators to hand an oversized ticket or spec to Co-Pilot inside `#plan` to decompose it into a clean sequence of small, independently reviewable stacked PR nodes wired with `stacked-pr` edges.

### 4. Embedded Interactive `? How Plan & AFK work` Guide

- Embed a collapsible `? How Plan & AFK work` guide directly in the `#plan` header (collapsed by default so active workspaces stay compact, toggleable in 1 click):
  - **4-Step Overnight AFK Workflow Strip:** (1) Drop or split tickets, (2) Order slots & dependencies, (3) Enable AFK slot multiplexing, (4) Triage the morning digest.
  - **Dependency & Stacking Cheat Sheet Table:** Concise reference comparing `Stacked PR`, `After PR / Review`, `After Merge`, and `After Rebase` across **Relationship**, **When child starts**, and **Branch & slot behavior**.

### 5. Phased Rollout

| Phase                                                                               | Scope                                                                                                                                                                                                                                    | Primary Exit Gate                                                                                                                          |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Phase 1 — Direct Canvas, Clean Graph & Embedded Guide**                           | Direct active-graph auto-open, inline graph switcher + `All plans (N)` inventory toggle, compact collision-free edge pill badges (`↳ Stack`, `🔀 Rebase`, `⏳ Merge`, `→ After`), and embedded `? How Plan & AFK work` guide in `#plan`. | Unit tests for auto-open selection, gutter-safe edge layout/de-overlap, and embedded guide toggle/content; clean UI build & bundle budget. |
| **Phase 2 — Slot Swimlanes, Bulk Drop & Interactive Graph Mutation RPCs**           | Default Slot Swimlanes drag-and-drop ordering, bulk ticket intake, and interactive canvas edge/node creation, removal, and reordering via gateway RPCs.                                                                                  | Gateway + UI integration tests proving drag-and-drop slot ordering and live edge mutations round-trip through one `WorkGraph`.             |
| **Phase 3 — First-Class Stacked PR Unlock, Auto-Restack & Co-Pilot Stack Splitter** | Early child unlock on parent local-review pass & PR publish, automated restack/retarget on parent push or merge, and Co-Pilot stack splitting into wired `WorkGraph` nodes.                                                              | Automated stack lifecycle tests covering parent publish unlock, parent push restack, and parent merge retarget.                            |
| **Phase 4 — Clean-Room Single-Machine AFK E2E Proof**                               | End-to-end validation on a single constrained (1–2 slot) machine shipping a multi-PR stacked overnight plan via `free-slot` parking, detached CI watch, and automatic restores.                                                          | Reproducible E2E run log showing all stacked PRs opened and verified with zero manual intervention or slot starvation.                     |

## Consequences

### Positive

- **Zero-click entry to active graphs:** Operators land straight on the live Dependency Map instead of clicking through an inventory wall.
- **Readable fan-out DAGs:** Compact semantic edge pills with staggered gutter coordinates eliminate overlapping text on dense dependency graphs.
- **Higher overnight throughput on 1–2 slots:** Unlocking stacked child PRs on parent PR publish (while the parent parks in 0-slot CI watch) keeps physical slots busy with useful implementation work instead of waiting on external merge latency.
- **Self-documenting UX:** Operators can verify AFK multiplexing and edge semantics inside `#plan` without hunting through repository docs.

### Trade-offs & Risks

- **Restack conflict handling:** Automated restacks after parent edits or merges can hit real git conflicts; Phase 3 must fail closed into a `needs-decision` / conflict state with preserved WIP rather than force-pushing broken resolutions.
- **Unified state complexity:** Rendering both Slot Swimlanes and Dependency Map over one `WorkGraph` requires deterministic ordering rules between explicit slot lanes and dependency edges so manual drag-and-drop never violates required upstream prerequisites.
- **Canvas density on large graphs:** Even with compact pills and gutter staggering, very wide fan-outs (8+ parallel edges from one node) will require vertical canvas growth; keeping layout calculation pure and deterministic ensures predictable scrolling and testability.
