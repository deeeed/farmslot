# Farmslot Architecture

Farmslot is a project-agnostic orchestration platform for dispatching autonomous coding agents across isolated execution slots on local and remote machines.

## System Topology

```mermaid
flowchart LR
  subgraph Clients["Operator Surfaces (apps/* & packages/cli)"]
    CLI["farmslot CLI\n(packages/cli)"]
    CCWeb["Command Center Web\n(apps/command-center/ui)"]
    CCDesk["Command Center Desktop\n(apps/command-center-desktop)"]
    Mobile["Companion Mobile\n(apps/companion)"]
  end

  subgraph ControlPlane["Control Plane (services/gateway)"]
    GW["Gateway Daemon\nWebSocket RPC + HTTP API\nRun Engine · Principal Auth · Cache Notices"]
  end

  subgraph DataPlane["Execution Nodes (services/node)"]
    Node["Node Agent\nHost-Services · Slot Lifecycle · Resource Watch"]
    Slots["Isolated Slots\nGit Worktrees · Runners (tmux / native)\nRecipe Runner · Capture Helper"]
  end

  CLI <-->|"WS RPC / HTTP"| GW
  CCWeb <-->|"WS RPC + Bearer / Signed Grants"| GW
  CCDesk <-->|"WS RPC + Local Static Origin"| GW
  Mobile <-->|"WS RPC + Offline Cache"| GW
  GW <-->|"Node WS Tunnel"| Node
  Node --> Slots
```

## Monorepo Layer DAG

Dependencies flow strictly downward and are enforced in CI by `yarn quality:imports` (`scripts/quality/check-import-boundaries.mjs`):

```text
packages/*   (shared contracts, protocol, storage, adapters, CLI — zero service/app imports)
   ├──▶ services/*   (gateway & node runtime daemons — may import packages/*, never apps/*)
   └──▶ apps/*       (operator UIs & docs — may import packages/*, never services/*)
```

| Layer        | Workspaces                                                                                                                                                                                                                                        | Responsibility                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `packages/*` | `protocol`, `local-store`, `credential-store`, `agent-runtime`, `slot-config`, `run-bundle`, `handoff`, `review-dispatch`, `recipe-runner`, `recipe-cli`, `adapter-*`, `capabilities`, `capture-helper`, `cli`, `pi-extension`, `skills`, `theme` | Typed RPC/domain contracts, offline client cache, credential primitives, runner/recipe adapters, CLI |
| `services/*` | `gateway`, `node`                                                                                                                                                                                                                                 | Control-plane state, principal auth, run/review orchestration, remote host/slot execution daemons    |
| `apps/*`     | `command-center` (`ui`), `command-center-desktop`, `companion`, `docs`                                                                                                                                                                            | Lit web operator UI, Electron desktop shell, Expo/React Native mobile companion, Docusaurus docs     |

## Core Architectural Invariants

1. **Offline-First Shared Client Cache (ADR-071):** The gateway emits typed `resource.changed` invalidations over the authenticated WebSocket, scoped to each principal's authorization boundary. Command Center and Companion share one portable cache implementation in `@farmslot/protocol/client-cache` backed by `@farmslot/local-store`, eliminating ad-hoc polling loops and divergent event-to-query maps. Notifications invalidate cached reads; they never grant authority or bypass server checks.
2. **AST-Verified Authorization (Invariants I1–I7):** Every gateway RPC method is classified in `docs/reference/authorization-method-classification.json`, compiled into `services/gateway/src/security/authorization-classification.generated.ts`, and verified by TypeScript AST analysis (`yarn quality:authorization`). Unlisted or unproven methods fail closed as `admin`-only. Browser sessions use `Authorization: Bearer` headers and short-lived signed grants for media and sandboxed Drops rather than plaintext password cookies.
3. **Host-Services Process Isolation:** Execution nodes (`services/node`) own runner processes, tmux/native session lifecycles, git worktree operations, and local device probes on each execution host. The gateway coordinates fleet state, queues, and approval gates without embedding runner-specific TUI scraping or project-specific shell assumptions.
4. **Portable Bundles, Project Packs & Recipes:** Project-specific build hooks, fixtures, templates, and validation flows live in project packs (`project.json`, reference in `packs/example-app/`). Run artifacts and proof evidence travel as portable, hash-verified run bundles (`@farmslot/run-bundle`) validated by executable Recipe Protocol v1 contracts (`@farmslot/recipe-runner`).

## Quality & Deep-Dive References

- **Deterministic Quality Standard:** [CODE_QUALITY.md](CODE_QUALITY.md) (2-Layer Deterministic Quality Architecture, CI workflows, ratchets, and security hygiene)
- **Architecture Decision Records:** [docs/adr/](docs/adr/)
- **Gateway API & Authorization Contracts:** [docs/reference/authorization-method-classification.md](docs/reference/authorization-method-classification.md), [docs/reference/gateway-change-notifications.md](docs/reference/gateway-change-notifications.md)
- **Project Pack Contract:** [docs/reference/project-packs.md](docs/reference/project-packs.md)
