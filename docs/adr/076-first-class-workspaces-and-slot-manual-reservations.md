# ADR-076: First-Class Workspaces, Manual Slot Reservations, and Standalone-to-Farm Graduation

- **Status:** Accepted
- **Date:** 2026-12-07
- **Builds on:** ADR-065 (Fail-Closed Run Lifecycle), ADR-071 (Gateway Change Notifications), ADR-074 (Terminal Native Chat & Session Driver), ADR-075 (Slot Multiplexing & Unified Execution Plan)

---

## 1. Context & Problem

Today Farmslot has two sharply disconnected user experiences:

1. **Farm-Linked Slots (`projects/<farm>` + `pool/*.json`):** Full autonomous orchestration (slot scheduling, `prepare` / `health_check`, executable recipes, acceptance gates, CI parity, debrief retros, domain learnings). However, an engineer cannot simply click an idle slot on `#fleet` to start an interactive session safely without risking a scheduler collision — and onboarding a brand-new repository requires writing a full project pack before getting value.
2. **Standalone Native Sessions (`cwd` on a node):** Any directory can host a native chat session (`claude`, `codex`, `pi`, `antigravity`, `cursor`, `opencode`), with a live workspace drawer (file tree, diff, media preview, editor links, live cost/subagent analytics). However, standalone directories have no first-class workspace identity: they are invisible in `#fleet` / project pickers, lack saved per-workspace defaults (preferred runner/model/interface), cannot spin up isolated Git worktrees per session, and have no structured path to graduate into a managed farm (`L1–L5`).

Tools like `t3code` prove how compelling a zero-config workspace + worktree + multi-agent experience is on Day 0. Farmslot already has **stronger** underlying primitives (multi-machine node links, phone/desktop/web continuity, live cost/cache/subagent telemetry, byte-range media preview, and L1–L5 autonomous verification) — it just lacks the unifying **Workspace** abstraction that bridges Day-0 standalone repos and full L1–L5 farm slots.

---

## 2. Decision

Introduce **First-Class Workspaces** as a single unified model with two explicit binding modes:

| Mode                                    | Maturity | Backing Target                                                                                  | Capabilities                                                                                                                                                                                                                                                                |
| --------------------------------------- | -------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Standalone Workspace**                | `L0`     | Any registered local or remote directory / Git repo on a connected node (`nodeId` + `rootPath`) | Persistent workspace entry in UI/CLI, multi-session native chat, optional per-session Git worktree isolation, live file tree / diff / media preview, Open in Cursor/VS Code, saved runner/model/interface defaults, phone continuity, zero `project.json` required.         |
| **Farm-Linked Workspace (Slot-Backed)** | `L1–L5`  | A managed Farmslot slot (`slotId` bound to a `project` pack)                                    | Everything in Standalone **plus** atomic manual slot reservation when launching interactive sessions, `prepare` / `health_check`, executable recipes & visual proof, deterministic CI parity, debrief retros, domain-aware `# Learnings v1`, and autonomous scheduled runs. |

```mermaid
flowchart LR
  A["Add Any Folder / Git Repo (L0 Standalone Workspace)"] --> B["Instant Multi-Agent Sessions + Worktrees + Diff/Media Preview + Phone Continuity"]
  B -->|"Optional 1-click Graduate"| C["Farm-Linked Workspace (L1-L5 Slot)"]
  C --> D["Autonomous Runs (find-slot / Queue / Recipes / Retros)"]
  C --> E["Interactive Manual Session (Atomic Manual Reservation on Ready Slot)"]
  E -->|"Session Closed / Release Slot"| C
```

---

## 3. Core Semantics & Invariants

### 3.1 Standalone Workspace Registry (`L0`)

- Stored durably in gateway state (separate from `pool/*.json` so standalone workspaces never pollute autonomous slot scheduling):
  ```ts
  export interface RegisteredWorkspace {
    id: string;
    name: string;
    executionNodeId: string;
    rootPath: string; // canonical path on executionNodeId
    kind: 'standalone' | 'farm-slot'; // farm-slot entries are projected dynamically from fleet state
    slotId?: string; // present iff kind === 'farm-slot'
    project?: string; // present iff kind === 'farm-slot'
    gitRemote?: string;
    defaultBranch?: string;
    defaults?: {
      runner?: string;
      model?: string;
      transport?: 'native' | 'tmux';
      approvalMode?: 'ask' | 'bypass';
      worktreeMode?: 'in-place' | 'new-worktree';
    };
    createdAt: string;
    lastUsedAt: string;
  }
  ```
- **Zero scheduler interference:** `find-slot`, `queue`, and autonomous run dispatch **never** see `kind === 'standalone'` workspaces.
- **Git worktree isolation (optional, user's choice):**
  - When a standalone workspace is a **Git repository**, the user can choose **`In place`** (directly in the folder) or **`Sibling worktree`** (`<repo>-wt/<slug>`, easy to inspect in Finder/Cursor, with clean teardown on archive/delete).
  - When a standalone workspace is **not a Git repository**, sessions launch directly in the folder itself (no Git requirement).
- **Security & confinement:** Each standalone workspace session remains confined to its workspace root. Read-only previews can also open files in registered slots. Admins in Bypass can preview files under the folders configured in Settings under External file folders. The list starts empty, and sensitive paths stay blocked.

### 3.2 Atomic Manual Slot Reservation (Farm-Linked `ready` Slots Only)

When launching an interactive session directly from `#fleet` on a farm slot:

1. **Strict eligibility precondition:** Only allowed when the slot is **`ready`** (`currentRunId === null`, not `busy`, not `held`, not `disabled`, not already reserved by another manual session).
2. **Atomic reservation (`slot.claimManual`):**
   - Transitions the slot in gateway state under the existing atomic slot lock to a **manual reservation** (`lifecycle: 'held'`, `manualReservation: { sessionId, executionNodeId, principalId?, claimedAt, note? }`).
   - `find-slot`, queue dispatch, and auto-refresh **treat manually reserved slots as ineligible** (identical to active run ownership — zero race conditions or branch clobbering!).
   - Immediately emits the standard `fleet` change notification (ADR-071) so `#fleet`, `#dispatch`, and Companion update live.
3. **Linked native session launch:**
   - Spawns a standalone native session rooted at the slot's `repo` on the slot's `executionNodeId` (default name `<slotId>` unless overridden) and links `manualReservation.sessionId`.
   - If session creation fails, the reservation rolls back atomically so the slot never leaks into `held`.
4. **Explicit prompt-first release (`slot.releaseManual` / `slot.release`):**
   - Closing a manually reserved slot session **always asks the user** rather than silently changing slot state:
     - **Default choice: `Keep held`** — clearly explaining _"Keeping this slot held preserves your workspace state, but blocks automated dispatch and queues from using `<slotId>` until you release it."_
     - **Release actions:** 1-click **`Release slot` (`ready`)** when the working tree is clean on baseline, or **`Park & release`** / **`Reset & release`** (`slot.release`) when uncommitted changes or a feature branch exist. **`Reset & release`** also stops the slot's resources (simulator, dev server, browser), under the release's own claim and before any file is removed; one that does not stop keeps it held, with the reason.
   - Orphan reconciliation: if the linked session is already `closed`, `#fleet` clearly shows the manual hold with a 1-click **`Release manual hold`** button (never silently discarding user edits!).

### 3.3 Fleet & Workspace UI Discoverability

- **`#fleet` gains a clean dual-scope view:**
  - **Farm Slots** (default) with quick status filters (`All` | `Active` | `Ready` | `Manual` | `Attention`), instant search, and per-card quick actions:
    - Idle (`ready`) slots: **`New session`** (claims manual hold + opens native chat), `Dispatch`, `Refresh`, `Open in Cursor/VS Code`.
    - Manually reserved slots: clear **`Manual · <sessionName>`** badge + **`Open session`** + **`Release slot`**.
    - Busy slots: **`Open run`** / **`Open terminal`** (never offers `New session` on an occupied slot!).
  - **External Workspaces (`L0`)** section / tab right alongside Farm Slots (with **`+ Add workspace`** — pick node + folder — and 1-click **`New session`**, **`New worktree session`**, **`Open in Cursor`**, and **`Graduate to Farm (L1→L5)`**).

---

## 4. Phased Implementation Plan

- **Phase 1 (UX-9 — Manual Slot Reservations & `#fleet` UX):**
  - Add durable `manualReservation` field + atomic `slot.claimManual` / `slot.releaseManual` RPCs (`@farmslot/protocol`, `services/gateway`, `quality:authorization` = `admin`), making `find-slot` and queue dispatch strictly skip manually reserved slots.
  - Add `New session` (ready slots only), `Manual` status filter + badge, `Open session` / `Release slot`, close-session prompt defaulting to `Keep held`, and overall `#fleet` discoverability & filter bar polish.
- **Phase 2 (Standalone Workspace Registry `L0`):**
  - Add `workspace.list` / `workspace.add` / `workspace.update` / `workspace.remove` RPCs + durable store in `services/gateway`.
  - Surface External Workspaces in Command Center (`#fleet` + sidebar switcher + `#terminal` new-session picker) and Companion (zero native deps).
- **Phase 3 (Per-Session Git Worktree Isolation + 1-Click Farm Graduation):**
  - Add optional `worktreeMode: 'new-worktree'` on standalone workspace session launch (with clean worktree list/cleanup).
  - Wire **`Graduate to Farm`** button straight into the `project-adopt` skill / setup wizard (`L0 → L1 → L5`).

---

## 5. Non-Goals & Guardrails

- **No silent git destruction:** Releasing a manual slot hold or closing a standalone worktree session must NEVER `git reset --hard` dirty user changes without explicit confirmation.
- **No weakening of farm slot isolation:** Standalone workspaces cannot bypass `find-slot` invariants, pool resource limits, or credential boundaries.
- **100% OSS purity:** Zero organization-specific assumptions in workspace schemas, UI copy, or graduation flows.
- **OTA-safe Companion:** All Phase 1–3 Companion changes remain pure JS/TS with zero native dependency additions.
