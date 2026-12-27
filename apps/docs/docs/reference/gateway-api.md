---
title: Gateway API capability surface
---

# Gateway API capability surface

The gateway API is the shared contract for Command Center, Mobile Companion, CLI tools, node agents, and LLM-driven clients.

The public surface should be understood through capabilities, not by reading every internal method name.

## High-value capabilities

| Capability           | Example methods                                                                                    | Safety shape                                                  |
| -------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Gateway self-status  | `gateway.ping`, `gateway.status`, `gateway.doctor`                                                 | Read-only liveness, version, and diagnostic metadata.         |
| Fleet state          | `fleet.status`, `node.health.all`                                                                  | Read-only observation of machines, slots, and health.         |
| Dispatch and backlog | `backlog.create`, `backlog.enqueue`, `dispatch.preview`, `dispatch.queue.list`                     | Bounded-write/lifecycle actions with operator policy.         |
| Worker observation   | `tmux.worker.list`, `tmux.worker.inventory.updated`, `terminal.worker.snapshot`, `stream.snapshot` | Read-only state for terminals and workers.                    |
| Worker steering      | `terminal.worker.input`, `terminal.send`                                                           | Bounded-write actions that should be visible and auditable.   |
| Slot lifecycle       | `slot.prepare`, `slot.release`, `slot.recycle`                                                     | Lifecycle operations that change runtime state.               |
| Run lifecycle        | `run.create`, `run.pause`, `run.resume`, `run.cancel`                                              | Lifecycle operations over supervised work.                    |
| Recipe control       | `recipe.command`, `recipe.projectHookCommand`, `recipe.projectHookRun`                             | Project validation and evidence production.                   |
| Decisions            | `decision.list`, `decision.resolve`                                                                | Read/resolve explicit human gates.                            |
| Files and git        | `fs.read`, `git.status`, `git.diff`, `git.discard`                                                 | Read-only by default; destructive operations are high-impact. |

## Copy an example

These examples need `jq` and the CLI, [signed in to your gateway](../guides/getting-started.generated.md). Reading the snapshot and adding tasks need an admin login.

### See what needs you

```bash
farmslot rpc operator.snapshot '{}' |
  jq '{counts, decisions: [.pendingDecisions[] | {id, title, ticketOrPr}]}'
```

```json
{
  "counts": {
    "totalSlots": 1,
    "readySlots": 1,
    "busySlots": 0,
    "heldSlots": 0,
    "activeRuns": 4,
    "queuedItems": 1,
    "pendingDecisions": 1,
    "recentEvents": 0
  },
  "decisions": [{ "id": "AUDIO-12-output", "title": "Review run output", "ticketOrPr": "AUDIO-12" }]
}
```

### Add a task

Replace `audiolab` with a project from your farm. This saves a candidate. It does not start an agent.

```bash
farmslot rpc backlog.create '{
  "project": "audiolab",
  "title": "Color each speaker on the timeline",
  "sourceKind": "manual",
  "flowType": "dev"
}' | jq '.item | {id, sourceRef, status}'
```

Pass the printed `id` as `itemId` to `backlog.markReady`, then to `backlog.enqueue`. The second call puts the task in the dispatch queue.

### Message an agent

List your chats and the machine each one runs on.

```bash
farmslot rpc native.session.list '{}' |
  jq -r '.sessions[] | [.id, .executionNodeId, .state, .name] | @tsv'
```

Copy the ID and machine of the chat you want.

```bash
SESSION=<id>
NODE=<machine>

farmslot rpc native.session.send "$(jq -n \
  --arg id "$SESSION" --arg node "$NODE" --arg command "$(uuidgen)" \
  '{sessionId: $id, executionNodeId: $node, commandId: $command, text: "What is left to do?"}')"
```

Use a new `commandId` for each message. The reply says the message was submitted, or queued behind the current turn. `accepted: false` is normal here, so do not send it again.

### Connect your own client

Node 22 and later include `WebSocket`. Save this as `snapshot.mjs`. Set `GATEWAY_URL` and `GATEWAY_TOKEN`, then run `node snapshot.mjs`.

```js
const ws = new WebSocket(process.env.GATEWAY_URL ?? 'ws://localhost:7777');
const pending = new Map();
let nextId = 0;

function call(method, params = {}) {
  const id = String(++nextId);
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ type: 'req', id, method, params }));
  });
}

ws.addEventListener('message', ({ data }) => {
  const frame = JSON.parse(data);
  if (frame.type !== 'res') return; // Events arrive on the same connection.
  const { resolve, reject } = pending.get(frame.id);
  pending.delete(frame.id);
  if (frame.ok) resolve(frame.payload);
  else reject(new Error(frame.error.message));
});

await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', reject);
});
await call('auth.connect', {
  clientKind: 'ui',
  clientName: 'my-dashboard',
  token: process.env.GATEWAY_TOKEN,
});
console.log((await call('operator.snapshot')).counts);
ws.close();
```

## Worker status surfaces

Use `worker.signal` only for task-template semantics from [`SIGNAL.json`](worker-signal-protocol.md) (completion, blocked state, phase, and optional checklist timing). Runner process activity is exposed through tmux-worker inventory rows: `tmux.worker.list` returns attachable panes with a `status.source` such as `hook`, `statusline`, `task-file`, or `tmux`; `tmux.worker.inventory.updated` broadcasts the same list shape when a node observes a changed pane/status snapshot. This keeps run completion signals separate from terminal/runner liveness.

Worker rows may set `status.requiresAttention` with an `attentionReason` such as `waiting`, `idle`, or `stale-signal`. Clients can use that runner-neutral flag to highlight pinned slots or watchlist panes without parsing Claude/Codex/Cursor-specific output. Plain tmux-only idle panes do not set this flag because that would be a fragile inference.

## Returning to manual work

Manual terminal continuation is slot state, not a gateway run-lifecycle primitive. If a run completes and an operator keeps working in that slot, Command Center should help them keep the slot visible with client-local pinned slots and optional local display labels. Those pins are filtered by the active Command Center project/machine selection in the UI, but they are not gateway state. When the work needs Farmslot supervision again, use a durable ref as the handoff boundary: push/open the branch or draft PR manually, then start an interactive `pr-complete` run against that PR.

There is intentionally no `run.adopt` protocol method. A run should represent a supervised workflow with a clear task/ref and completion contract; a pinned slot represents operator focus on an ongoing workspace.

## Safety tiers

| Tier            | Meaning                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------- |
| `read-only`     | Observes state or metadata.                                                                     |
| `bounded-write` | Sends a nudge, edits queue/config state, or writes scoped data.                                 |
| `lifecycle`     | Starts, prepares, releases, pauses, resumes, or otherwise changes supervised run state.         |
| `high-impact`   | Deletes, discards, applies, submits, or resolves actions that need stronger human confirmation. |

## Client pattern

1. Connect to the gateway WebSocket.
2. Authenticate with `auth.connect` when auth is enabled.
3. Resolve the method set ahead of time from this page or the generated reference below — the gateway has no runtime capability-discovery method.
4. Use read-only methods to observe state.
5. Require explicit operator confirmation before bounded-write, lifecycle, or high-impact actions.

## Generated reference

A full method table is generated from `@farmslot/protocol` during the docs build for advanced implementer review. It is intentionally not the public entry point until every method has first-class descriptions, examples, and public-safe grouping.

Use the curated capability surface above for onboarding and external clients.

<details>
<summary>Advanced: raw generated method table</summary>

If you are implementing protocol support itself, see the unlisted [Gateway API generated reference](./gateway-api.generated.md). Expect rough generated summaries while TSDoc coverage continues to mature.

</details>
