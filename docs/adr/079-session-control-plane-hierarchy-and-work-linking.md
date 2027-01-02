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
  - `NativeSessionHierarchy`: `parentSessionId`, `parentExecutionNodeId`, `spawnedBy`, `laneLabel`, and `parentNotify: false` to opt out of settlement messages (section 5).
  - `NativeSessionPrLink`: `host`, `repo`, `number`, `url`, `branch?`, `role?: 'created' | 'pushed' | 'reviewed' | 'linked'`, `source: 'auto' | 'manual'`, `attachedAt`.
  - `NativeSessionTicketLink` with the same `source` and `attachedAt` shape.
  - `NativeSessionWorkLinks`: `project?`, `repo?`, `branch?`, `familyId?`, `prs`, `tickets`, `runIds`, `workGraphId?`, `workGraphNodeId?`, `dropIds`.
  - `NativeSessionLinksUpdateParams` and `NativeSessionLinksUpdateResult`.
- **Dedup and caps:** Links are deduplicated by canonical identity (`host/repo#number` for PRs, tracker key for tickets, id for runs and drops). Each list has a hard per-session cap enforced by the validator. Caller-supplied overflow is rejected, never truncated silently; auto links past the cap stay in the index tables and remain reachable through search.
- **Create and ensure:** `NativeSessionCreateParams` and `NativeSessionEnsureParams` accept optional `hierarchy` and initial `workLinks`. Validation fails closed: an unknown parent, a parent outside the caller's principal scope, or an over-cap list rejects the call.
- **Projection:** `NativeSessionInfo` and `NativeSessionSummary` carry compact `hierarchy` and `workLinks`, plus an opening-prompt snippet capped at `512` characters. List payloads stay bounded regardless of transcript size.
- **Server-injected identity:** Reuse the existing `FARMSLOT_NATIVE_EXECUTION_NODE_ID` (already in `BLOCKED_NATIVE_SESSION_ENV_KEYS`) and add `FARMSLOT_NATIVE_SESSION_ID` beside it in `packages/protocol/src/rpc/native-session-env.ts`, so launch callers cannot override either. The node id is injected when the supervisor is spawned (`packages/agent-runtime/src/native/client.ts`); both values reach child agent processes through `packages/agent-runtime/src/native/manager/startup-launch.ts`.
- **Attribution trust model:** Blocking these keys stops external RPC callers from setting them at launch. Inside a running session, values that `farmslot drop` reads from its environment are advisory: any process of the same principal can change its own environment. The gateway `drop.push` handler therefore authenticates the caller's principal independently, verifies under [ADR-051](051-principal-and-credential-model.md) that the claimed `(sessionId, executionNodeId)` belongs to that principal, fails closed across principals, and stores the authenticated principal separately from the advisory session attribution.

### 2. Gateway `node:sqlite` metadata index and structured PR auto-attachment

- **Durable owner:** A gateway-owned session-links record (one JSON file per session under the gateway state directory, beside session state, written atomically on create, ensure, and `native.session.links.update`) is the source of truth for `hierarchy`, manual links (`source: 'manual'`), and `dismissedAutoLinks`.
- **Derived index:** Node's built-in `node:sqlite` (`DatabaseSync`, WAL mode) under the gateway state directory is a derived, rebuildable index only. It never owns manual edits or dismissals. No new native dependency.
- **Schema:** Normalized indexed tables `sessions_meta`, `session_prs`, `session_tickets`, `session_runs`, `session_drops`, plus one FTS5 virtual table over title, lane label, opening-prompt snippet, branch, and link labels.
- **Hard OOM invariant:** `native.list`, hierarchy resolution, search, and work-link lookups never open or replay `.journal` files. This preserves the bounds from `#3015` and `#3018`. Any code path that needs transcript text for indexing reads it once at the write site, capped, and stores only the snippet.
- **Incremental upserts** fire on session create, ensure, rename, state change, close, and archive; on `farmslot drop`; on `Run` creation and completion; on `PRPublicationRecord` and `PRMonitor` enrollment ([ADR-055](055-persistent-pr-monitoring-and-review-intake.md)); and on [ADR-040](040-work-graph-orchestration.md) `WorkGraph` session node bindings. There is no periodic full rescan.
- **Structured PR auto-attachment, zero stdout scraping:** On session launch, branch observation, or turn settlement, the gateway joins the session's structured `cwd` and git branch against its cached PR inventory in O(1) and attaches matches with `source: 'auto'`. PR publication, `PRMonitor` enrollment, and run completion attach directly through hooks. Runner stdout, stderr, and TUI text are never parsed for PR numbers or URLs.
- **PRs a chat opened (2026-12-30 amendment):** A standalone chat has no run to publish its PR, so two facts link it with `role: 'created'`. The native host reports `createdPrs` from its own structured tool events: only a completed, non-failed command whose last step is `gh pr create` counts, with no pipe or fallback after it, and only an output line that is exactly a GitHub PR URL. Output that says the PR already exists does not count. This is the one exception to the rule above; no other output is read. The gateway also matches the session's `cwdGit` repo and branch against its cached open PRs, limited to PRs opened between the session's start and the end of its last turn, so neither a reviewer sent to an existing PR nor another chat that used the checkout before or after gets it as created. A host too old to report when a turn ended is matched only while a turn runs. Two chats at work on one branch at that moment both do. PRs from `main`, `master`, `develop` and `trunk` are a fork's and never match. The PR list is read only for owners who are administrators: other people's boards are filtered by repository access. Progress text from `farmslot work` never links a PR. Dismissals and principal scope apply as to any auto link.
- **Manual edits:** `native.session.links.update` adds or removes links with `source: 'manual'`. It is scoped under [ADR-051](051-principal-and-credential-model.md) principal ownership: a caller can only edit sessions its principal owns, and manual removal of an `auto` link is written to `dismissedAutoLinks` in the session-links record so auto-attachment does not re-add it.

### 3. Sub-second cross-session search

- **RPC:** `native.session.search` takes `NativeSessionSearchParams` with free text and inline qualifiers `pr:`, `ticket:`, `branch:`, `repo:`, `artifact:`, `parent:`, `prompt:`, `state:active|closed`. Free text matches title, lane label, branch, and link labels; opening prompts are noisy, so only `prompt:` searches them. `NativeSessionSearchResult` returns compact summaries, `matchReasons[]` per hit, and `elapsedMs`.
- **Execution:** Queries run against FTS5 and the indexed link tables only, with zero `.journal` reads, filtered by [ADR-051](051-principal-and-credential-model.md) principal scope before ranking. Target is sub-second on a laptop with hundreds of sessions.
- **Ranking and closed sessions:** Title and lane-label matches rank ahead of FTS rank and recency, and grouped lists keep that order while a query is active. `#sessions` and Companion add `state:active` to the request while closed sessions are hidden, so only a typed `state:closed` or Show closed reveals them. Failed sessions count as closed in both places. Cards name the matching field when the title does not.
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
- **PR order (2026-12-30 amendment):** `sortNativeSessionPrs` orders every PR list and pill: open before finished, then PRs the session created, then newest `attachedAt`. Stored records keep attachment order.
- **Surface decoupling:** This ADR does not own or change the Cards Drawer (`#3020`), default-to-Chat transport routing, or the `#plan` multi-graph canvas (`#3019`) and 0-slot PR monitoring ([ADR-078](078-unified-plan-copilot-lead-and-zero-slot-pr-monitoring.md)). Those surfaces may read `hierarchy` and `workLinks` but ship on their own schedules.

### 5. Child settlement messages (2026-12-30 amendment)

- **What the parent hears:** When a linked child's turn ends idle, failed or closed, the child did not message its parent in that turn and the quiet rollup below does not keep it silent, the gateway queues one `[from: <child> | idle|failed|closed]` line to the live parent: the start of the last assistant message, `farmslot work` progress, linked PRs and a deep link. Run workers and children created with `farmslot chat new --no-parent-notify` are left out. Approval and question escalations are separate and still arrive.
- **When it is sent:** Once the child stops. Turns that queued input runs back to back count as one, because the child never went idle: the parent hears the last turn's outcome, or nothing when that turn reported. A turn that failed is told as failed, also when the runner stays ready for input.
- **Turn identity:** A turn is named by the start time its host gave it, so gateway and node clocks are never compared. The message's `commandId` is a hash of node, session and turn.
- **Restart safety:** Input to a child is noted in its session-links record before it is forwarded, so a turn that starts and ends while the gateway is down is still found. An earlier turn that ended unseen is settled first, so new input cannot hide it. The first time the gateway meets a child, the turn it finds already ended is the baseline, not news. The open turn, the settled turn and up to 20 unsent messages live there too. A message is written before it is sent and removed once the parent's host has it, also while the child's own host is unreachable. A gateway that dies in between sends the same `commandId`, which the host deduplicates. A message no parent could take for 24 hours is dropped.
- **Explicit report:** `farmslot chat send --parent` sends `native.session.send` with `toParent` and the caller's `nativeSession` claim. The gateway verifies the claim under [ADR-051](051-principal-and-credential-model.md), resolves the parent from the stored hierarchy and saves the report under its `commandId` before it sends. A confirmed report keeps its turn silent. A refused one is forgotten, so the settlement message goes out. One with an unknown fate is sent again as the same command when the turn ends, which the host deduplicates; with attachments, which are not saved, it only keeps the turn silent. A plain send to the parent counts too.
- **Cost:** The tracker reuses the waiting-escalation sweep and its change events. It adds one session read when a followed turn ends, one before each report a child sends its parent, one before input to a child with an unsettled turn or no baseline, and one parent read per delivery attempt. A session read may refresh the host's cached Git facts. After input to an idle child it reads until the turn shows, for at most 2 minutes. Listing sessions reads nothing more.

#### Quiet rollup (2027-01-02 amendment)

Most settlement messages said that the child's work was still running, and each one cost the parent a turn. Silence is now the default while work goes on. The gateway decides from the turn's outcome and the child's `farmslot work` unit, never from the agent's words. The first row that matches applies:

| When the child's turn ends                                                       | Parent                           |
| -------------------------------------------------------------------------------- | -------------------------------- |
| It sent its parent a message in that turn                                        | Gets that message, and no other  |
| The turn failed, or the session closed during it                                 | Woken                            |
| The worker of a lead-driven run ([ADR-088](088-interactive-lead-driven-runs.md)) | Woken, as before                 |
| The parent's own message was part of its input                                   | Woken: this is the answer        |
| It has no work unit                                                              | Woken                            |
| Its work is `blocked`                                                            | Woken once per question or block |
| Its work is `done`, `failed` or `cancelled`                                      | Woken once per unit              |
| Its work is `queued` or `running`                                                | Silent: only the board shows it  |

- **Open approvals and questions** still wake the parent once each, while the turn waits.
- **Once:** The record keeps the block and the newest finished unit seen at the last turn end. A question is known by the revision that opened it: a reply does not make it another one, and the same words asked again are. The session summary names the newest finished unit while the next one runs (`ended`), so a child that finishes one unit and starts another in the same turn still wakes its parent. Several units finished in one turn are one message.
- **After a finished unit:** Once the parent heard of it, from the child's own report or from the gateway, later turns on that unit are silent, such as one a late reviewer starts. Only a failure, a close, a question, an answer to the parent or a new unit speaks again.
- **Closing a child:** `native.session.close` takes back the `idle` and `stalled` notices of that child that still wait in the parent's queue, with `native.session.cancel`, and drops those not sent yet. The child's own reports, failures and the notice of a close during a turn stay. The record keeps which notices went out until the parent's queue is seen empty, so this survives a gateway restart and a parent that is out of reach for a while. A notice the parent already started to read is not taken back. A session that fails by itself is not a close.
- **Late news:** The first read of a session after its turn waits until the host has read the units again, so it has all that turn wrote. Lists never wait. A silent child is also read again 2, 20 and 40 seconds after its turn, for a unit that ends after the turn did and for a host that predates this.
- **30 minute stall check:** A silent child that is still idle after 30 minutes, with its work `running` and no active gateway watch, wakes its parent once per silent turn as `[from: <child> | stalled]`. An active watch puts the check off until it ends. The time counts from the turn's end by the host's clock, never later than the gateway's own, and is saved in the record. A restart does not start it over, and a turn that ended while the gateway was down counts in full.
- **The parent's own message** is recognized by the sender's verified `nativeSession` claim. It waits for the turn it starts, so the end of the turn before is not taken for the answer. A refused message is taken back. One that joins the running turn is answered by that turn. A message sent with `--no-sender-tag` carries no claim, and its answer can stay silent.
- **On the board:** Live Plan shows each idle child lane with its step, count and idle time. Lanes with an open PR show the same on the PR's row. Idle lanes come after work that moves, and lanes past the section limit are counted.
- **For agents:** `farmslot chat children [target] [--json]` lists every open session below this one with its state, step, count, idle time, work state and active watches, from the model Live Plan uses (`child-lanes.ts`). It makes one session list call and one `native.session.watch.list` call with `includeChildren`.
- **Cost:** At most four session reads per silent turn, one before each message from the parent, one more read of the unit directory by the host per turn, and no new sweep.

## Consequences

### Positive

- **One answer to "where did this come from":** Every PR, ticket, run, and drop resolves to the session that produced it, and every session to its parent, without reading transcripts.
- **Memory stays bounded:** List, tree, and search all read the SQLite index, so session count growth no longer touches the `.journal` replay path fixed in `#3015` and `#3018`.
- **Same tree everywhere:** Command Center and Companion render one shared model, so grouping, counts, and orphan handling cannot drift between apps.
- **Principal-checked attribution:** Drops and runs carry an authenticated principal plus a session attribution the gateway has verified belongs to that principal.

### Trade-offs and risks

- **Index drift:** The SQLite index is derived state. A missed upsert hook leaves a stale link. Mitigation: hooks live at the single owner of each event, and a gateway startup reconcile compares session ids against the native manager and re-reads session-links records without opening journals.
- **Auto-attach false positives:** Branch-name joins can match a PR on a reused branch name. Auto links carry `source: 'auto'`, are scoped by repo plus branch, and the operator can remove them durably.
- **Caps cut long-lived sessions short:** A Co-Pilot that touches more PRs than the cap must rely on search over the PR tables rather than its own projected list. Caps stay explicit so payload size never scales with session age.
- **`node:sqlite` maturity:** The built-in module is newer than third-party drivers. The database is a rebuildable index, not the source of truth, so corruption is handled by deleting and rebuilding it from session records, session-links records (keeping `hierarchy`, manual links, and `dismissedAutoLinks`), and run, PR, and drop stores. A rebuild never erases manual links or resurrects dismissed ones.
- **Shared-principal lanes are not isolated:** Session attribution is advisory among sessions of one principal. Cryptographic per-lane isolation under a shared principal is out of scope here and would need per-session scoped tokens in a future ADR.
