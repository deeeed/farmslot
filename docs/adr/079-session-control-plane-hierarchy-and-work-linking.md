# ADR-079: Session Control Plane Hierarchy, Search, and Work Linking

- **Status:** Accepted
- **Date:** 2026-12-17
- **Owner:** Arthur / Farmslot
- **Related:** [ADR-016](016-d9-copilot.md), [ADR-040](040-work-graph-orchestration.md), [ADR-051](051-principal-and-credential-model.md), [ADR-055](055-persistent-pr-monitoring-and-review-intake.md), [ADR-073](073-native-interactive-cards.md), [ADR-074](074-terminal-native-chat-tui-and-session-driver.md), [ADR-078](078-unified-plan-copilot-lead-and-zero-slot-pr-monitoring.md)

## Context

Native chat sessions are now the operator's main unit of work. Co-Pilot ([ADR-016](016-d9-copilot.md)) spawns lanes, lanes spawn reviewers, and each of them opens PRs, touches tickets, starts runs, and drops artifacts. [ADR-074](074-terminal-native-chat-tui-and-session-driver.md) made sessions renameable and drivable, and [ADR-078](078-unified-plan-copilot-lead-and-zero-slot-pr-monitoring.md) put `session` nodes on the Plan canvas. The session list itself has not kept up, across three gaps:

1. **No hierarchy.** Sessions are a flat list. Nothing records which session spawned which, so a Co-Pilot with six child lanes looks like seven unrelated chats and closing a parent leaves its children unexplained.
2. **No durable work links.** The PR, ticket, branch, run, and drop a session produced live only in its transcript. Finding "the session that opened PR 3012" means scrolling or grepping journals.
3. **No fast search.** Any lookup that touches transcripts replays `.journal` files, which is exactly the memory path `#3015` and `#3018` had to bound. Search across tens of sessions cannot reuse it.

## Decision

Give every native session a bounded hierarchy and work-link record, index it in a gateway-owned SQLite store, search it without reading journals, and render it as a grouped tree on every surface.

### 1. Bounded protocol contracts and server-injected identity

- **New contract module** `packages/protocol/src/rpc/native-session-links.ts` defines:
  - `NativeSessionHierarchy`: `parentSessionId`, `parentExecutionNodeId`, `spawnedBy`, `laneLabel`.
  - `NativeSessionPrLink`: `host`, `repo`, `number`, `url`, `branch?`, `role?: 'created' | 'pushed' | 'reviewed' | 'linked'`, `source: 'auto' | 'manual'`, `attachedAt`.
  - `NativeSessionTicketLink` with the same `source` and `attachedAt` shape.
  - `NativeSessionWorkLinks`: `project?`, `repo?`, `branch?`, `familyId?`, `prs`, `tickets`, `runIds`, `workGraphId?`, `workGraphNodeId?`, `dropIds`.
  - `NativeSessionLinksUpdateParams` and `NativeSessionLinksUpdateResult`.
- **Dedup and caps:** Links are deduplicated by canonical identity (`host/repo#number` for PRs, tracker key for tickets, id for runs and drops). Each list has a hard per-session cap enforced by the validator. Caller-supplied overflow is rejected, never truncated silently; auto links past the cap stay in the index tables and remain reachable through search.
- **Create and ensure:** `NativeSessionCreateParams` and `NativeSessionEnsureParams` accept optional `hierarchy` and initial `workLinks`. Validation fails closed: an unknown parent, a parent outside the caller's principal scope, or an over-cap list rejects the call.
- **Projection:** `NativeSessionInfo` and `NativeSessionSummary` carry compact `hierarchy` and `workLinks`, plus an opening-prompt snippet capped at `512` characters. List payloads stay bounded regardless of transcript size.
- **Server-injected identity:** `FARMSLOT_SESSION_ID` and `FARMSLOT_EXECUTION_NODE_ID` join `BLOCKED_NATIVE_SESSION_ENV_KEYS` in `packages/protocol/src/rpc/native-session-env.ts`, so callers cannot set them. The native adapter launch path (`packages/agent-runtime/src/native/manager/startup-launch.ts`) injects both server-side. `farmslot drop` and downstream tools read them to attribute artifacts to the right session without trusting caller input.

### 2. Gateway `node:sqlite` metadata index and structured PR auto-attachment

- **Store:** Session metadata lives in Node's built-in `node:sqlite` (`DatabaseSync`, WAL mode) under the gateway state directory. No new native dependency.
- **Schema:** Normalized indexed tables `sessions_meta`, `session_prs`, `session_tickets`, `session_runs`, `session_drops`, plus one FTS5 virtual table over title, lane label, opening-prompt snippet, branch, and link labels.
- **Hard OOM invariant:** `native.list`, hierarchy resolution, search, and work-link lookups never open or replay `.journal` files. This preserves the bounds from `#3015` and `#3018`. Any code path that needs transcript text for indexing reads it once at the write site, capped, and stores only the snippet.
- **Incremental upserts** fire on session create, ensure, rename, state change, close, and archive; on `farmslot drop`; on `Run` creation and completion; on `PRPublicationRecord` and `PRMonitor` enrollment ([ADR-055](055-persistent-pr-monitoring-and-review-intake.md)); and on [ADR-040](040-work-graph-orchestration.md) `WorkGraph` session node bindings. There is no periodic full rescan.
- **Structured PR auto-attachment, zero stdout scraping:** On session launch, branch observation, or turn settlement, the gateway joins the session's structured `cwd` and git branch against its cached PR inventory in O(1) and attaches matches with `source: 'auto'`. PR publication, `PRMonitor` enrollment, and run completion attach directly through hooks. Runner stdout, stderr, and TUI text are never parsed for PR numbers or URLs.
- **Manual edits:** `native.session.links.update` adds or removes links with `source: 'manual'`. It is scoped under [ADR-051](051-principal-and-credential-model.md) principal ownership: a caller can only edit sessions its principal owns, and manual removal of an `auto` link is recorded so auto-attachment does not re-add it.

### 3. Sub-second cross-session search

- **RPC:** `native.session.search` takes `NativeSessionSearchParams` with free text and inline qualifiers `pr:`, `ticket:`, `branch:`, `repo:`, `artifact:`, `parent:`, `state:active|closed`. `NativeSessionSearchResult` returns compact summaries, `matchReasons[]` per hit, and `elapsedMs`.
- **Execution:** Queries run against FTS5 and the indexed link tables only, with zero `.journal` reads, filtered by [ADR-051](051-principal-and-credential-model.md) principal scope before ranking. Target is sub-second on a laptop with hundreds of sessions.
- **URL state:** Search and grouping query parameters are registered in `packages/protocol/src/surfaces/view-links-schema.ts` and `view-links.ts`, defaults omitted, and must pass `quality:view-links`.
- **Surfaces:**
  - CLI: `farmslot chat search <query>`.
  - Command Center: a `Sessions & PRs` section in the `Cmd+K` command palette, and server-side search on `#sessions`. The raw Command Center bundle stays within the `895 kB` budget.
  - Companion: inline search on `WorkersScreen`, with zero new native dependencies.

### 4. Grouped hierarchical UI and solo-operator ergonomics

- **One shared view model:** `packages/protocol/src/client-cache/session-control-plane-view.ts` is a pure, deterministic tree and rollup builder consumed by both Command Center and Companion, so neither app duplicates it (`quality:clones`). It provides:
  - Grouping modes `hierarchy` (default, labelled `Tree`), `project` (`Repo`), `work` (`PR / Work`), and `flat`.
  - Deterministic rolled-up status and attention counts per parent.
  - Orphan promotion: when a parent closes or detaches, its children are promoted to the nearest live ancestor or the root, never hidden.
  - URL state `sessionGroup`, omitted when it equals the default.
- **Command Center:**
  - `#sessions` renders the grouped tree.
  - `PINNED WORKSPACES` shows a compact child-lane badge and an expand toggle on each pinned session, keeping Co-Pilot pinned at `#1`.
  - The active session header shows a linked-work bar (PRs, tickets, runs, drops) and a lazily loaded `+ Link` popover that calls `native.session.links.update`.
- **Companion:** `WorkersScreen` renders the same tree, `NativeSessionCard` shows child counts and link chips, and `NativeConversation` exposes a link sheet. Zero new native dependencies.
- **Surface decoupling:** This ADR does not own or change the Cards Drawer (`#3020`), default-to-Chat routing (`d06f6204`), or the `#plan` multi-graph canvas and 0-slot PR monitoring (`#3019`, `4f5cbdfc`). Those surfaces may read `hierarchy` and `workLinks` but ship on their own schedules.

## Consequences

### Positive

- **One answer to "where did this come from":** Every PR, ticket, run, and drop resolves to the session that produced it, and every session to its parent, without reading transcripts.
- **Memory stays bounded:** List, tree, and search all read the SQLite index, so session count growth no longer touches the `.journal` replay path fixed in `#3015` and `#3018`.
- **Same tree everywhere:** Command Center and Companion render one shared model, so grouping, counts, and orphan handling cannot drift between apps.
- **Spoof-proof attribution:** Server-injected session and node ids make drop and run attribution deterministic.

### Trade-offs and risks

- **Index drift:** The SQLite index is derived state. A missed upsert hook leaves a stale link. Mitigation: hooks live at the single owner of each event, and a gateway startup reconcile compares session ids against the native manager without opening journals.
- **Auto-attach false positives:** Branch-name joins can match a PR on a reused branch name. Auto links carry `source: 'auto'`, are scoped by repo plus branch, and the operator can remove them durably.
- **Caps cut long-lived sessions short:** A Co-Pilot that touches more PRs than the cap must rely on search over the PR tables rather than its own projected list. Caps stay explicit so payload size never scales with session age.
- **`node:sqlite` maturity:** The built-in module is newer than third-party drivers. The store is a rebuildable index, not the source of truth, so corruption is handled by deleting and rebuilding it from session records and run, PR, and drop stores.
