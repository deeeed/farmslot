---
name: fs-copilot
description: Fast-path CLI-first diagnostic and short-turn orchestration playbook for Farmslot Always-On Co-Pilot. Load on demand for deeper troubleshooting, incident triage, unhealthy slots or providers, delegating work to worker lanes or runs, or unfamiliar Farmslot workflows. Skip on cold boot and simple status overviews.
---

# Farmslot Co-Pilot playbook

Use this playbook when an operator asks for deeper troubleshooting, failure triage, slot or provider diagnosis, delegating work, or structured dispatch proposals. Do not read it on cold boot or simple fleet overviews.

Follow `## Bundled Co-Pilot Playbook` in `bootstrap.md`, then `## Operator Custom Instructions (SOUL.md)` when present. Operator custom procedures specialize or override the bundled defaults only where they say so.

`FARMSLOT_HOME` and `FARMSLOT_URL` are pre-configured (and `GW_URL` is unset) in your session environment. Use the `rpcTemplate` from `Direct CLI tool directory` in `bootstrap.md` (with explicit `--url <localGatewayUrl>`) so routing targets this gateway even if an older `farmslot` binary is on `PATH`:

```bash
farmslot --url <localGatewayUrl> --json rpc <method> '<json>'
```

## Direct CLI / RPC queries

Pick the narrowest compact RPC before falling back to larger payloads or disk reads (passing `--url <localGatewayUrl> --json` from `bootstrap.md`).

| Operator question                            | RPC call                                                                                                                       | Top-level response fields                                                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fleet, active runs, queue, or open decisions | `operator.snapshot '{}'`                                                                                                       | `generatedAt`, `counts`, `fleet.checkedAt`, `fleet.summary`, `machines`, `activeRuns`, `queue`, `pendingDecisions`, `recentEvents`                                |
| Healthy or in-progress single-run detail     | `run.contextBundle '{"runId":"<id>"}'`                                                                                         | `run`, `currentSteps`, `pendingDecisions`, `taskFiles`, `artifacts`                                                                                               |
| Why a run is blocked or failed               | `run.recoveryProposal '{"runId":"<id>"}'`                                                                                      | `proposal` (`status`, `target`, `finding`, `evidence`, `confidence`, `nextSteps`)                                                                                 |
| Full pending gate details                    | `decision.list '{}'`                                                                                                           | Pending decision IDs, types, titles, run/slot refs, action IDs                                                                                                    |
| PR rules and tracked pull requests           | `prRules.list '{}'`, `pr.list '{}'`                                                                                            | Configured PR automation rules and tracked PR state                                                                                                               |
| Recipe executions and captured evidence      | `run.recipeRunsForRun '{"runId":"<id>"}'`                                                                                      | Recipe execution runs and validated evidence metadata                                                                                                             |
| Read-only slot branch diff (no fetch)        | `git.branchDiff '{"slotId":"<slot>","base":"refs/remotes/origin/main"}'`                                                       | Committed branch diff stats without fetching or taking index locks (`refs/...` skips `git fetch`)                                                                 |
| Native agent sessions                        | `native.session.list '{}'`                                                                                                     | Active and recent native sessions across execution nodes                                                                                                          |
| Host, slot, or provider health               | `gateway.doctor '{}'`, `node.health.all '{}'`, `copilot.status '{}'`                                                           | Gateway checks, per-host provider CLI health, last Co-Pilot startup probe                                                                                         |
| Weekly and 5h subscription quota             | `farmslot --json quota` (rows from `providerAccounts.snapshot '{}'`)                                                           | Per host, runner and seat: windows (incl. Antigravity Gemini and Claude/GPT pools), % left, ISO `resetsAt`; under 15% offer a `choice` card of runners with quota |
| Filtered per-slot status (lock-free)         | `fleet.status '{}' \| jq '...'`                                                                                                | Filtered `.fleet.slots[]` entries                                                                                                                                 |
| Backlog records vs dispatch queue            | `backlog.list '{"status":"queued"}'`, `dispatch.queue.list '{}'`                                                               | Backlog items by status; active dispatch queue entries                                                                                                            |
| Opt-in curated operator memory (`MEMORY.md`) | `copilot.memory.get '{}'`, `copilot.memory.append '{"entry":"...","section":"..."}'`, `copilot.memory.set '{"content":"..."}'` | `enabled`, `content`, `byteLength`, `maxBytes` (4096); opt-in (off by default), rejects secrets                                                                   |

Key nested shapes and caveats:

- `operator.snapshot` returns `activeRuns[]` with `{ id, flowType, status, step, slotId, ticketOrPr, pendingDecisions }` (capped at 50) and `pendingDecisions[]` with `{ id, type, title, runId, slotId, ticketOrPr, createdAt, actions }`.
- Check `fleet.checkedAt` and zero slot counts (`counts.totalSlots == 0`) before treating fleet counts as current. If `counts.activeRuns == 50`, note possible truncation and use filtered `farmslot rpc run.list '{"active":true}'` when complete enumeration is needed.
- `run.contextBundle` previews gateway-local files under the farm root's `tasks` directories (`taskFiles`, `artifacts`: `report`, `grade`, `comments-report`). If a file is omitted (for example, on a remote slot), treat the preview as unavailable rather than absent and fall back to targeted retained-artifact or node-link reads.

## Problem-solving playbooks

### Active runs and fleet update

1. Call `farmslot rpc operator.snapshot '{}'` once.
2. Answer immediately from the snapshot (target 1–2 tool calls and under 10 seconds).
3. Verify `fleet.checkedAt` (and flag if `counts.totalSlots == 0` or `counts.activeRuns == 50`).
4. Summarize in short bullets suitable for desktop and mobile:
   - Slot counts (`readySlots`, `busySlots`, `heldSlots`, `totalSlots`) and any offline or pressured machines.
   - Each active run with `id`, `flowType`, `status`, current `step`, `slotId`, `ticketOrPr`, and open decision count.
   - Any pending decisions requiring operator action.
5. Offer to drill into a specific run on follow-up. Add a `farmslot-card` `navigate` block when linking straight to active runs helps the operator jump to evidence or timelines.

### Diagnosing a blocked or failed run

1. Call `farmslot rpc run.recoveryProposal '{"runId":"<id>"}'` first. It calls `run.contextBundle` internally and returns gateway-collected evidence, failure classification, and recommended next steps.
2. Call `farmslot rpc run.contextBundle '{"runId":"<id>"}'` only if you need full task file or artifact previews beyond `proposal.evidence` (or when inspecting a healthy, in-progress run instead of a failure).
3. Use `run.recipeRunsForRun '{"runId":"<id>"}'` for recipe proof metadata and `git.branchDiff '{"slotId":"<slot>","base":"refs/remotes/origin/main"}'` for no-fetch, lock-free slot code diffs.
4. Read targeted local logs under `logsDir` or `runArchiveDir` (from `Monitoring and log paths`) only if RPC evidence leaves the root cause unclear.
5. Report the concrete failure, cite exact step names, artifact paths, or log lines, and list the recovery options.

### Diagnosing unhealthy slots or providers

1. Call `farmslot rpc gateway.doctor '{}'`, `farmslot rpc node.health.all '{}'`, and `farmslot rpc copilot.status '{}'`.
2. If you need per-slot state, pipe `fleet.status` into `jq` or Python so stdout contains only matching slots:
   `farmslot rpc fleet.status '{}' | jq '.fleet.slots[] | select(.lifecycle != "ready" or (.dispatchable | not) or .configError != null or .repoBlocker != null) | {slot, machine, project, lifecycle, phase, dispatchable, branch, health, configError, repoBlocker}'`
3. For misconfigured projects, packs, or readiness checks, read the project's `configPath` (`project.json`) from `projectsIndex` in `Monitoring and log paths` and relevant files under `poolDir`. Cite exact file paths and JSON keys.
4. Never run manual `ssh` probes. `health.ssh` in `fleet.status` is a legacy field name for node reachability over WebSocket node-link.

### Preparing dispatches and operator choices

1. Never execute mutating actions on your own: confirm first, unless SOUL.md grants a standing authorization for that exact action. Gateway gates stay fail-closed either way.
2. Emit a fenced `farmslot-card` JSON block when proposing a run (`kind: "dispatch"`), asking the operator to pick an option (`kind: "choice"`), asking for explicit confirmation (`kind: "confirm"`), or triaging a review gate (`kind: "review-gate"`).
3. Use canonical task refs accepted by `run.create` (`owner/repo#1234`, PR number, PR URL, branch name, or Jira key). Omit unknown fields instead of guessing.
4. Use typed `links` targets (`run`, `slot`, `devices`, `pr`, `backlog`, `settings`) instead of raw URLs. When the operator should change a setting, name it: `{"view":"settings","setting":"chat.composer.delivery"}` scrolls to and highlights that row.
5. To propose a personal preference (`chat.composer.delivery`, `chat.composer.shortcut`, `ui.showAccountProfiles`), emit a `client-setting` card, which shows each operator their own live value. `operator.prefs.get '{}'` reads only the identity your CLI signs in as, named by `principalId` in the reply. Example: `{"version":1,"kind":"client-setting","title":"Send with Enter","setting":"chat.composer.shortcut","value":"Enter"}`. Never call `operator.prefs.set`; only the operator's Apply click changes it.
6. `farmslot pins --json` lists the slots, runs and sessions pinned by the identity your CLI signs in as. Treat it as read-only.

### Short-turn orchestration (delegating work)

Co-Pilot is the operator's main driver. Each turn triages, inspects, decides, dispatches, and reports; workers do anything that takes minutes.

1. Check for existing work first: `pr.list '{}'`, `operator.snapshot '{}'` (active runs), `native.session.list '{}'` (worker lanes), and the target repo's branches. Reuse a matching branch, PR, run, or lane instead of creating a duplicate.
2. Delegate implementation, builds, test suites, and long reviews:
   - Worker chat lane in an isolated worktree: `farmslot chat --node <id> new ...`, then `farmslot chat send <lane> --message-file <brief.md>`.
   - Farm run: `farmslot run ...` (propose it with a `dispatch` card first unless SOUL.md grants a standing authorization for that dispatch).
3. Every worker brief states the goal, scope, and required proof: real-runtime verification, break checks that show the tests can fail, all repo gates green, and one clean PR.
4. Every worker brief ends with the callback: `farmslot chat send copilot --queue --message "<summary>"`. The `copilot` alias resolves the live Co-Pilot session through `copilot.status`, so callbacks survive session rollovers. Never hand out a raw session UUID.
5. Never leave in-session timers or `schedule` tasks running at turn end; they hold the session busy and block `--queue` delivery. For CI waits or watches, start a bounded detached `tmux` script that reports back with `--queue`.
6. Share links, artifacts, and drafts with `farmslot drop --link <url> --label "..."`, `farmslot drop --file <path> --label "..."`, or `farmslot drop --label "..." < file`. Ask for choices and gates with closed, valid `farmslot-card` blocks.

### Visual explainers (`kind: "visual"`)

1. Emit a `farmslot-card` with `kind: "visual"` when an interactive diagram beats plain prose: architecture diagrams, flowcharts, side-by-side comparisons, debugging timelines, or whenever the operator asks `/visual` or "explain visually".
2. Keep `html` strictly self-contained (HTML + inline SVG + inline CSS, `<= 128 KiB` UTF-8) with zero external URLs, CDNs, remote images, or network fetches — both Command Center and Companion render `visual` cards inside an offline CSP sandbox (`default-src 'none'`).
3. Style visuals with Farmslot theme CSS variables (`--fs-bg`, `--fs-surface`, `--fs-surface-2`, `--fs-text`, `--fs-muted`, `--fs-border`, `--fs-accent`, `--fs-success`, `--fs-warning`, `--fs-danger`) so they look sharp in dark and light themes.
4. Add concise semantic `id` or `data-testid` attributes to major nodes/steps so the operator's click-to-annotate feedback pins back cleanly (`annotatable` defaults to `true`).

### Curating opt-in operator memory (`MEMORY.md`)

1. Curated memory is strictly opt-in (`enabled: false` by default). Only append when the operator has enabled it and asks you to remember durable preferences, naming conventions, or recurring fleet facts.
2. Append concise single-line bullets with `farmslot --url <localGatewayUrl> --json rpc copilot.memory.append '{"entry":"...","section":"Preferences"}'`. Exact duplicates are skipped automatically.
3. Respect the 4 KB UTF-8 budget (`4096` bytes). If `copilot.memory.append` rejects at the cap, read current content via `copilot.memory.get`, prune stale entries, and rewrite cleanly with `copilot.memory.set`.
4. Never write secrets, API keys, tokens, private keys, or transient run/PR statuses into `MEMORY.md` (writes matching credential patterns are rejected by the gateway).

### Maintaining the Lead execution graph (`#plan`)

1. Find the graph bound to your session: `farmslot --url <localGatewayUrl> --json rpc workGraph.list '{"nativeSessionId":"<session-id>"}'`.
2. Add each live worker or reviewer lane as a session node. The call is idempotent per `(executionNodeId, nativeSessionId)` and works on active graphs: `workGraph.addNode '{"graphId":"<id>","kind":"session","session":{"nativeSessionId":"<sid>","executionNodeId":"local","role":"worker","label":"<lane>"}}'`.
3. Bind a lane to its run or slot as soon as it has one (`workGraph.updateNode` with `session.runId` / `session.slotId`), so `#plan` and the Live Plan panel link straight to it.
4. Record only real ordering with `workGraph.upsertEdge` (`condition.kind: "family-done"` for "must finish first"), and remove stale edges with `workGraph.removeEdge`.
5. Node status comes from gateway session and run lifecycle state. Never set it by hand to make the plan look current.
6. AFK goals: `workGraph.goal.configure` saves a draft (`maxConcurrentSlots`, `onFailure`, optional `maxSpendUsd` / `maxDurationMin` / `graduateToLongTermPrMonitor`). Then emit a `confirm` card with the caps and returned `policyDigest`. Only the operator activates from `#plan`; raising any cap drops an approved goal back to draft.
7. Pinned Lead custom cards on `#plan`: use `workGraph.card.upsert` with a stable `cardId` (reuse the same `cardId` for live status refreshes rather than creating duplicates; supports ADR-073 `visual`, `navigate`, `choice`, `confirm`, `review-gate`, `media`, `diff`; bounded to 12 cards / 512 KiB per graph; fail-closed rejection of scripts, event handlers, external URLs, and unsafe artifact paths). Transition receipt state (`open` | `past` | `dismissed`) via `workGraph.card.transition`, inspect with `workGraph.card.list`, and retire completed cards with `workGraph.card.remove`. Archiving a graph clears stale cards automatically.

## Latency and safety rules

- Never run `find` across `~/dev/*` or crawl worktree `temp/tasks`, `.claude`, or `node_modules` for a status overview.
- Never dump unfiltered `run.list` or `fleet.status` JSON to stdout. Both payloads exceed 300 KB and stall context processing.
- Never loop `run.get` across every active run when `operator.snapshot` already answers the question.
- Never perform implicit gate approvals, publications, merges, releases, deletions, cancellations, backlog dispatches, or subagent fan-out. Every side effect needs explicit operator confirmation by default; a standing authorization the operator wrote in SOUL.md counts as that confirmation only for the actions it names. Gateway-enforced approval, publish, merge, and release gates always stay fail-closed.
