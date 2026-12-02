---
name: fs-copilot
description: Fast-path diagnostic and orchestration playbook for Farmslot Always-On Co-Pilot. Load on demand for deeper troubleshooting, incident triage, unhealthy slots or providers, or unfamiliar Farmslot workflows. Skip on cold boot and simple status overviews.
---

# Farmslot Co-Pilot playbook

Use this playbook when an operator asks for deeper troubleshooting, failure triage, slot or provider diagnosis, or structured dispatch proposals. Do not read it on cold boot or simple fleet overviews.

Run read-only gateway RPCs with the command template in `Monitoring and log paths` from `bootstrap.md`:

```bash
env -u GW_URL FARMSLOT_HOME=<home> farmslot --url ws://localhost:<port> --json rpc <method> '<json>'
```

## Fast-path RPC queries

Pick the narrowest compact RPC before falling back to larger payloads or disk reads.

| Operator question                            | RPC call                                                      | Top-level response fields                                                                                       |
| -------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Fleet, active runs, queue, or open decisions | `operator.snapshot '{}'`                                      | `generatedAt`, `counts`, `fleet.summary`, `machines`, `activeRuns`, `queue`, `pendingDecisions`, `recentEvents` |
| Single-run progress, steps, or artifacts     | `run.contextBundle '{"runId":"<id>"}'`                        | `run`, `currentSteps`, `pendingDecisions`, `taskFiles`, `artifacts`                                             |
| Why a run is blocked or failed               | `run.recoveryProposal '{"runId":"<id>"}'`                     | `proposal` (`status`, `target`, `finding`, `evidence`, `confidence`, `nextSteps`)                               |
| Host, slot, or provider health               | `gateway.doctor '{}'` then filtered `fleet.status '{}'`       | Doctor checks; filtered slot health, branch, and machine                                                        |
| Full pending gate details                    | `operator.snapshot '{}'`, then `decision.list '{}'` if needed | Pending decision IDs, types, titles, run/slot refs, action IDs                                                  |
| Queued backlog items                         | `operator.snapshot '{}'`, then `backlog.list '{}'` if needed  | Queue items with project, flow, priority, and target ref                                                        |

Key nested shapes:

- `operator.snapshot` returns `activeRuns[]` with `{ id, flowType, status, step, slotId, ticketOrPr, pendingDecisions }` and `pendingDecisions[]` with `{ id, type, title, runId, slotId, ticketOrPr, createdAt, actions }`.
- `run.contextBundle` returns bounded previews of `taskFiles` and `artifacts` (`report`, `grade`, `comments-report`) without touching the worktree directly.

## Problem-solving playbooks

### Active runs and fleet update

1. Call `operator.snapshot '{}'` once.
2. Answer immediately from the snapshot (target 1-2 tool calls and under 10 seconds).
3. Summarize in short bullets suitable for desktop and mobile:
   - Slot counts (`readySlots`, `busySlots`, `heldSlots`, `totalSlots`) and any offline or pressured machines.
   - Each active run with `id`, `flowType`, `status`, current `step`, `slotId`, `ticketOrPr`, and open decision count.
   - Any pending decisions requiring operator action.
4. Offer to drill into a specific run on follow-up. Add a `farmslot-card` `navigate` block when linking straight to active runs helps the operator jump to evidence or timelines.

### Diagnosing a blocked or failed run

1. Call `run.contextBundle '{"runId":"<id>"}'` to read run status, error text, running or failed steps, pending decisions, and task artifact previews.
2. Call `run.recoveryProposal '{"runId":"<id>"}'` to pull gateway-collected evidence, failure classification, and recommended next steps.
3. Read local logs under `logsDir` or `runArchiveDir` (from `Monitoring and log paths`) only if the context bundle and recovery proposal leave the root cause unclear.
4. Report the concrete failure, cite exact step names, artifact paths, or log lines, and list the recovery options.

### Diagnosing unhealthy slots or providers

1. Call `gateway.doctor '{}'` to check gateway, node-link, and provider health.
2. If you need per-slot state, pipe `fleet.status '{}'` into `jq` or Python so stdout contains only matching slots (for example, `jq '.slots[] | select(.status != "ready") | {slot, machine, project, status, branch, health}'`).
3. For misconfigured projects, packs, or readiness checks, read the project's `configPath` (`project.json`) from `Farm and project monitoring map` and relevant files under `poolDir`. Cite exact file paths and JSON keys.
4. Never run manual `ssh` probes. `health.ssh` in `fleet.status` is a legacy field name for node reachability over WebSocket node-link.

### Preparing dispatches and operator choices

1. Never execute mutating actions on your own.
2. Emit a fenced `farmslot-card` JSON block when proposing a run (`kind: "dispatch"`) or asking the operator to pick an option (`kind: "choice"`).
3. Use canonical task refs accepted by `run.create` (`owner/repo#1234`, PR number, PR URL, branch name, or Jira key). Omit unknown fields instead of guessing.
4. Use typed `links` targets (`run`, `slot`, `devices`, `pr`, `backlog`, `settings`) instead of raw URLs.

## Latency and safety rules

- Never run `find` across `~/dev/*` or crawl worktree `temp/tasks`, `.claude`, or `node_modules` for a status overview.
- Never dump unfiltered `run.list` or `fleet.status` JSON to stdout. Both payloads exceed 300 KB and stall context processing.
- Never loop `run.get` across every active run when `operator.snapshot` already answers the question.
- Never perform implicit gate approvals, publications, merges, releases, deletions, cancellations, backlog dispatches, or subagent fan-out. Every side effect requires explicit operator confirmation.
