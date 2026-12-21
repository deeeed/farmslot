# Farmslot architecture

Farmslot orchestrates coding agents across isolated execution slots on local and remote machines. Project-specific hooks, fixtures, and validation recipes live outside the core codebase in project packs.

## System topology

```mermaid
flowchart LR
  subgraph Clients["Operator clients (apps/* and packages/cli)"]
    CLI["farmslot CLI\n(packages/cli)"]
    CCWeb["Command Center Web\n(apps/command-center/ui)"]
    CCDesk["Command Center Desktop\n(apps/command-center-desktop)"]
    Mobile["Companion Mobile\n(apps/companion)"]
  end

  subgraph ControlPlane["Control plane (services/gateway)"]
    GW["Gateway daemon\nWS RPC + HTTP API\nRun engine · Auth · Cache notices · /metrics"]
  end

  subgraph DataPlane["Execution nodes (services/node)"]
    Node["Node agent\nHost services · Slot lifecycle · Resource watch"]
    Slots["Isolated slots\nGit worktrees · Runners (tmux / native)\nRecipe runner · Capture helper"]
  end

  CLI <-->|"WS RPC / HTTP"| GW
  CCWeb <-->|"WS RPC + Bearer / Signed grants"| GW
  CCDesk <-->|"WS RPC + Local static origin"| GW
  Mobile <-->|"WS RPC + Offline cache"| GW
  GW <-->|"Node WS tunnel"| Node
  Node --> Slots
```

## Monorepo layer DAG

Dependencies flow strictly downward. CI enforces this graph with `yarn quality:imports` (`scripts/quality/check-import-boundaries.mjs`).

```text
packages/*   (shared contracts, protocol, storage, adapters, CLI; zero service or app imports)
   ├──▶ services/*   (gateway and node daemons; may import packages/*, never apps/*)
   └──▶ apps/*       (operator UIs and docs; may import packages/*, never services/*)
```

| Layer        | Workspaces                                                                                                                                                                                                                                                                                                                            | Responsibility                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `packages/*` | `protocol`, `local-store`, `credential-store`, `trace-scrubber`, `agent-runtime`, `slot-config`, `run-bundle`, `handoff`, `review-dispatch`, `recipe-runner`, `recipe-cli`, `adapter-sdk`, `evidence-viewer`, `adapter-node`, `adapter-web`, `adapter-rn`, `capabilities`, `capture-helper`, `cli`, `pi-extension`, `skills`, `theme` | Typed RPC and domain contracts, offline client cache, credentials, runner and recipe adapters, CLI |
| `services/*` | `gateway`, `node`                                                                                                                                                                                                                                                                                                                     | Control-plane state, principal auth, run and review orchestration, remote host and slot execution  |
| `apps/*`     | `command-center` (`ui`), `command-center-desktop`, `companion`, `docs`                                                                                                                                                                                                                                                                | Lit web UI, Electron desktop shell, Expo/React Native mobile companion, Docusaurus documentation   |

## Gateway internal boundaries and RPC routing

Gateway internals follow a one-way dependency order enforced by TypeScript AST checks in `yarn quality:boundaries` (`scripts/quality/check-layer-boundaries.mjs`, 0 violations across 1,298 scanned files).

- **Modular RPC router.** `services/gateway/src/server/route-method.ts` (243 LOC) checks authorization and dispatches requests through `services/gateway/src/server/routes/index.ts`. That index merges nine acyclic domain route tables (`gateway-admin.ts`, `fleet-slots.ts`, `planning.ts`, `terminal.ts`, `stream.ts`, `pr-decisions.ts`, `config-workspace.ts`, `resources.ts`, `ai-copilot.ts`) and throws on duplicate method registrations. Specialized dispatch paths live beside them in `routes/node-connect.ts`, `routes/observers.ts`, and `server/run-route.ts`.
- **One-way domain layering.** RPC method adapters in `services/gateway/src/methods/*` call into domain modules. Domain directories (`run-engine/`, `machine-parking/`, `dispatch/`, `prepare/`, `runtime-capabilities/`) never import `methods/*`.
- **Client and protocol boundaries.** Companion route screens (`apps/companion/src/app/`) never import `@react-native-async-storage/async-storage`. Command Center UI components (`apps/command-center/ui/src/components/`) never read or write `localStorage` or assign `location.hash` directly. `packages/protocol/src/` hard-fails CI if it imports any UI framework (`react`, `react-native`, `lit`, `expo`) or any `apps/*` or `services/*` package.

## Runtime performance and observability

Performance instrumentation is split between a pure protocol contract and gateway sampling:

- **Canonical metrics contract (`@farmslot/protocol/performance`).** `packages/protocol/src/performance/types.ts` defines bounded-cardinality histograms (`farmslot_rpc_duration_seconds`, `farmslot_http_duration_seconds`, `farmslot_rpc_response_bytes`, `farmslot_event_loop_lag_seconds`, and client paint/read/cache histograms), counters (`farmslot_rpc_errors_total`, `farmslot_http_requests_total`, `farmslot_exec_*`, `farmslot_node_*`, and outbound WebSocket broadcast counters `farmslot_ws_broadcast_frames_total` and `farmslot_ws_broadcast_bytes_total`), and gauges (`farmslot_process_rss_bytes`, `farmslot_process_heap_used_bytes`, `farmslot_ws_clients_active`, `farmslot_client_rereads_per_minute`), recorded through `PerformanceRecorder`.
- **Gateway collector (`services/gateway/src/observability/performance.ts`).** `startPerformanceSampling` samples Node event-loop lag (`monitorEventLoopDelay`, 1s interval), process RSS and heap usage, and active WebSocket client counts. `measureGatewayRequest` and `measureGatewayHttpRequest` attribute subprocess (`git`, `tmux`, `ssh`, `node`, `shell`) and node-tunnel costs to the initiating request via `AsyncLocalStorage` and log slow requests (`> 2s`). `recordGatewayResponse` emits a rate-limited warning (at most once every 60s per method) when an RPC response exceeds `512 KiB` (`LARGE_RPC_RESPONSE_BYTES_THRESHOLD`), and `recordGatewayBroadcast` records outbound `EventFrame` counts and byte volume per event name.
- **Inspection endpoints.** Authenticated HTTP `GET /metrics` (`services/gateway/src/observability/performance-http.ts`) renders the snapshot in Prometheus text format (`Content-Type: text/plain; version=0.0.4`). Admin RPC `gateway.performance.get` returns the structured `PerformanceSnapshot`.

## Core architectural invariants

1. **Offline-first shared client cache (ADR-071).** The gateway emits typed `resource.changed` invalidations over the authenticated WebSocket, scoped to each principal's authorization boundary. Command Center and Companion share one cache implementation in `@farmslot/protocol/client-cache` backed by `@farmslot/local-store`. Notifications invalidate cached reads; they never grant authority or bypass server checks.
2. **AST-verified authorization (invariants I1 to I7).** Every gateway RPC method is classified in `docs/reference/authorization-method-classification.json`, compiled into `services/gateway/src/security/authorization-classification.generated.ts`, and verified by TypeScript AST analysis (`yarn quality:authorization`, 409 routed/registry methods, 8 operator methods). Unlisted or unproven methods fail closed as `admin`-only. Browser sessions use `Authorization: Bearer` headers and short-lived signed grants for media and sandboxed Drops instead of plaintext password cookies.
3. **Host-services process isolation.** Execution nodes (`services/node`) own runner processes, tmux and native session lifecycles, git worktree operations, and local device probes on each host. The gateway coordinates fleet state, queues, and approval gates without embedding runner-specific terminal scraping or project-specific shell logic.
4. **Portable bundles, project packs, and recipes.** Project build hooks, fixtures, templates, and validation flows live in project packs (`project.json`, reference in `packs/example-app/`). Run artifacts and proof evidence travel as hash-verified run bundles (`@farmslot/run-bundle`) checked by executable Recipe Protocol v1 contracts (`@farmslot/recipe-runner`).

## Quality and deep-dive references

- **Deterministic quality standard:** [CODE_QUALITY.md](CODE_QUALITY.md) (blocking gates, locked baseline counts, bundle budget, CI workflows, and security rules)
- **Architecture decision records:** [docs/adr/](docs/adr/)
- **Gateway API and authorization contracts:** [docs/reference/authorization-method-classification.md](docs/reference/authorization-method-classification.md), [docs/reference/gateway-change-notifications.md](docs/reference/gateway-change-notifications.md)
- **Project pack contract:** [docs/reference/project-packs.md](docs/reference/project-packs.md)
