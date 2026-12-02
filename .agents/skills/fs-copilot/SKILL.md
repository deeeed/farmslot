---
name: fs-copilot
description: Fast-path CLI-first diagnostic and orchestration playbook for Farmslot Always-On Co-Pilot. Load on demand for deeper troubleshooting, incident triage, unhealthy slots or providers, or unfamiliar Farmslot workflows. Skip on cold boot and simple status overviews.
---

# Farmslot Co-Pilot playbook

Use this playbook when an operator asks for deeper troubleshooting, failure triage, slot or provider diagnosis, or structured dispatch proposals. Do not read it on cold boot or simple fleet overviews.

Follow the voice, formatting, and operational rules from `## Co-Pilot Soul (SOUL.md)` in `bootstrap.md`.

`FARMSLOT_HOME` and `FARMSLOT_URL` are pre-configured in your session environment, so run `farmslot` commands directly without `env -u GW_URL` or `--url` boilerplate:

```bash
farmslot rpc <method> '<json>'
```

## Direct CLI / RPC queries

Pick the narrowest compact RPC before falling back to larger payloads or disk reads.

| Operator question                            | Direct command                                                                                                                         | Top-level response fields                                                                                                          |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Fleet, active runs, queue, or open decisions | `farmslot rpc operator.snapshot '{}'`                                                                                                  | `generatedAt`, `counts`, `fleet.checkedAt`, `fleet.summary`, `machines`, `activeRuns`, `queue`, `pendingDecisions`, `recentEvents` |
| Healthy or in-progress single-run detail     | `farmslot rpc run.contextBundle '{"runId":"<id>"}'`                                                                                    | `run`, `currentSteps`, `pendingDecisions`, `taskFiles`, `artifacts`                                                                |
| Why a run is blocked or failed               | `farmslot rpc run.recoveryProposal '{"runId":"<id>"}'`                                                                                 | `proposal` (`status`, `target`, `finding`, `evidence`, `confidence`, `nextSteps`)                                                  |
| Full pending gate details                    | `farmslot rpc decision.list '{}'`                                                                                                      | Pending decision IDs, types, titles, run/slot refs, action IDs                                                                     |
| PR rules and tracked pull requests           | `farmslot rpc prRules.list '{}'`, `farmslot rpc pr.list '{}'`                                                                          | Configured PR automation rules and tracked PR state                                                                                |
| Recipe executions and captured evidence      | `farmslot rpc run.recipeRunsForRun '{"runId":"<id>"}'`                                                                                 | Recipe execution runs and validated evidence metadata                                                                              |
| Slot status & read-only branch diff          | `farmslot rpc git.status '{"slotId":"<slot>"}'`, `farmslot rpc git.branchDiff '{"slotId":"<slot>","base":"refs/remotes/origin/main"}'` | Working tree changes and no-fetch branch diff stats (`refs/...` avoids mutating active worker checkouts)                           |
| Native agent sessions                        | `farmslot rpc native.session.list '{}'`                                                                                                | Active and recent native sessions across execution nodes                                                                           |
| Host, slot, or provider health               | `farmslot rpc gateway.doctor '{}'`, `farmslot rpc node.health.all '{}'`, `farmslot rpc copilot.status '{}'`                            | Gateway checks, per-host provider CLI health, last Co-Pilot startup probe                                                          |
| Filtered per-slot status                     | `farmslot rpc fleet.status '{}' \| jq '...'`                                                                                           | Filtered `.fleet.slots[]` entries                                                                                                  |
| Backlog records vs dispatch queue            | `farmslot rpc backlog.list '{"status":"queued"}'`, `farmslot rpc dispatch.queue.list '{}'`                                             | Backlog items by status; active dispatch queue entries                                                                             |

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
3. Use `farmslot rpc run.recipeRunsForRun '{"runId":"<id>"}'` for recipe proof metadata and `farmslot rpc git.status '{"slotId":"<slot>"}'` or `farmslot rpc git.branchDiff '{"slotId":"<slot>","base":"refs/remotes/origin/main"}'` for no-fetch slot code diffs.
4. Read targeted local logs under `logsDir` or `runArchiveDir` (from `Monitoring and log paths`) only if RPC evidence leaves the root cause unclear.
5. Report the concrete failure, cite exact step names, artifact paths, or log lines, and list the recovery options.

### Diagnosing unhealthy slots or providers

1. Call `farmslot rpc gateway.doctor '{}'`, `farmslot rpc node.health.all '{}'`, and `farmslot rpc copilot.status '{}'`.
2. If you need per-slot state, pipe `fleet.status` into `jq` or Python so stdout contains only matching slots:
   `farmslot rpc fleet.status '{}' | jq '.fleet.slots[] | select(.lifecycle != "ready" or (.dispatchable | not) or .configError != null or .repoBlocker != null) | {slot, machine, project, lifecycle, phase, dispatchable, branch, health, configError, repoBlocker}'`
3. For misconfigured projects, packs, or readiness checks, read the project's `configPath` (`project.json`) from `projectsIndex` in `Monitoring and log paths` and relevant files under `poolDir`. Cite exact file paths and JSON keys.
4. Never run manual `ssh` probes. `health.ssh` in `fleet.status` is a legacy field name for node reachability over WebSocket node-link.

### Preparing dispatches and operator choices

1. Never execute mutating actions on your own.
2. Emit a fenced `farmslot-card` JSON block when proposing a run (`kind: "dispatch"`), asking the operator to pick an option (`kind: "choice"`), asking for explicit confirmation (`kind: "confirm"`), or triaging a review gate (`kind: "review-gate"`).
3. Use canonical task refs accepted by `run.create` (`owner/repo#1234`, PR number, PR URL, branch name, or Jira key). Omit unknown fields instead of guessing.
4. Use typed `links` targets (`run`, `slot`, `devices`, `pr`, `backlog`, `settings`) instead of raw URLs.

## Latency and safety rules

- Never run `find` across `~/dev/*` or crawl worktree `temp/tasks`, `.claude`, or `node_modules` for a status overview.
- Never dump unfiltered `run.list` or `fleet.status` JSON to stdout. Both payloads exceed 300 KB and stall context processing.
- Never loop `run.get` across every active run when `operator.snapshot` already answers the question.
- Never perform implicit gate approvals, publications, merges, releases, deletions, cancellations, backlog dispatches, or subagent fan-out. Every side effect requires explicit operator confirmation.
