# Command Center — Development Guide

## Project Overview

Farmslot Command Center: real-time fleet management UI + gateway daemon for autonomous coding agents.

- **PRD**: [docs/PRD-command-center-canonical.md](../../docs/PRD-command-center-canonical.md)
- **ADRs**: [docs/adr/](../../docs/adr/) — canonical architecture decision records
- **Roadmaps**: [docs/ROADMAP.md](../../docs/ROADMAP.md) and [docs/ROADMAP-next.md](../../docs/ROADMAP-next.md) are canonical.

## Package Structure

```
farmslot/
  packages/
    protocol/       # @farmslot/protocol — shared types, methods, and recipe contracts
    recipe-runner/  # @farmslot/recipe-runner — shared recipe runner runtime
    theme/          # @farmslot/theme — shared UI tokens
    cli/            # @farmslot/cli — operator CLI for gateway/control-plane actions
  services/
    gateway/        # @farmslot/gateway — WebSocket server, fleet state, method handlers
    node/           # @farmslot/node — lightweight daemon deployed to each machine (ADR-020)
  apps/
    command-center/
      ui/           # Lit.js SPA — Vite build, connects to gateway via WebSocket
    companion/      # mobile companion app
```

Yarn workspaces. Root `packages/*` are consumed by app surfaces under `apps/*`.

## Development Rules

### Scope Control — HARD RULE

**STOP and ask before building anything that is not already in canonical roadmap scope ([ROADMAP.md](../../docs/ROADMAP.md), [ROADMAP-next.md](../../docs/ROADMAP-next.md)) or an accepted PRD.**

If a task, bug fix, or feature request doesn't map to an existing roadmap milestone:

1. **Do NOT start coding.** Ask the maintainer first.
2. **Capture it** — propose whether it should be: (a) a new PRD section, (b) a sub-item of an existing milestone, or (c) deferred.
3. **Get explicit approval** to add it to the roadmap before writing any code.

### Validate Via CDP — HARD RULE

**Every UI change MUST be validated through Chrome DevTools Protocol (CDP) before considering it done.** Do not rely on TypeScript compilation alone — render the component in the browser and verify it works.

Two committed helpers do the work — do NOT write throwaway `cdp-*.mjs` files:

- `scripts/debug-chrome.sh` — idempotent launcher. Reuses an existing CDP session on `$FARMSLOT_CDP_PORT` if one is already listening; otherwise spawns Chrome with a dedicated profile.
- `scripts/cdp.mjs` — reusable runner. Wraps `Runtime.evaluate` against a tab by route hash, plus a `gateway <method>` mode for direct WS RPC against the gateway.

**Default port is 9323** (non-default, avoids 9222/4355 conflicts). Override via `FARMSLOT_CDP_PORT`, `FARMSLOT_CDP_PROFILE`, or `FARMSLOT_UI_URL`.

Validation flow:

1. **Start the dev server**: `cd apps/command-center && yarn farmdev > /tmp/farmslot-dev.log 2>&1 &`
2. **Launch Chrome**: `bash scripts/debug-chrome.sh`
3. **Evaluate in the page**:
   ```bash
   node scripts/cdp.mjs eval fleet "return document.querySelectorAll('slot-card').length"
   node scripts/cdp.mjs eval slot/runner-browser-1 --file probes/cleanup-button.js
   ```
4. **Query the gateway directly** when disambiguating UI bugs from empty data:
   ```bash
   node scripts/cdp.mjs gateway fleet.status
   node scripts/cdp.mjs gateway run.list '{"limit":5}'
   ```

### Dev Stack and Local CLI — HARD RULE

**Never use a globally installed `farmslot` binary in dev.** It may point at a different install than the checkout under test (wrong `FARMSLOT_ROOT`, pool path, gateway port/token).

| Task                   | Command                                              |
| ---------------------- | ---------------------------------------------------- |
| Start gateway + UI     | `cd apps/command-center && yarn farmdev`             |
| CLI (this repo)        | `cd apps/command-center && yarn farmslot …`          |
| Gateway RPC            | `node apps/command-center/scripts/cdp.mjs gateway …` |
| Isolated gateway watch | `yarn workspace @farmslot/gateway dev`               |

**Worktree slot dispatch:** `run.create` uses the **operator** gateway (`7777`, default CLI URL). Slot ports `8808+` are for recipe/CDP validation after prepare `sandbox` — do not pass `--url ws://localhost:8809` when dispatching. See [worktree-operator-model.md](../../docs/operations/worktree-operator-model.md).

`farmdev` → `scripts/dev.sh` → `yarn dev` → `concurrently` with `scripts/dev-gateway.sh` and Vite. Bare `yarn dev` skips `.env.ports` unless ports are already exported — prefer `yarn farmdev` on the main operator tree. The `farmslot` CLI auto-loads `<checkout>/.env.ports` then `.env` at startup (non-overriding — an explicit shell env var always wins).

### Preferred Typecheck Command — HARD RULE

Use root `yarn typecheck` (parallelized across all TypeScript workspaces) or `cd apps/command-center && yarn typecheck`.

Do **not** use `tsc -b` for routine validation in this repo — some workspace configs do not emit into an isolated `outDir` and can leak `.js`/`.d.ts` files into source paths.

### Quality Commands

```bash
yarn format:check
yarn lint
yarn lint:type-escapes
yarn typecheck
```

See [`CODE_QUALITY.md`](CODE_QUALITY.md) for the current large-file breakup inventory and shared URL-state conventions (`ui/src/utils/url-state.ts`).

### Type Reuse — No Inline Duplication

Check `@farmslot/protocol` before defining inline types (`OkResult`, `ExecResult`, `CommandOutput`, `FLOW_STEPS`, `RunMeta`). Shared cross-package types go in `packages/protocol/src/`; gateway-internal types go in `services/gateway/src/core/` and re-export from `core/index.ts`.

### Abstract Runner-Specific Code Behind Interfaces — HARD RULE

**Any code that directly inspects a runner's identity (e.g., `runner === 'claude'`), parses runner-shaped output, or invokes a runner-specific binary MUST live behind a typed interface in `services/gateway/src/runners.ts`.**

- Declarative capability flags go on `RunnerDefinition`.
- Per-runner behavior goes through typed provider registries (e.g., `KNOWN_RUNNER_STATUS_PROVIDERS`).
- Callers outside `runners.ts` (`methods/`, `run-engine/`, UI) must remain runner-neutral.

### Interactive Row and Link Affordance

Every clickable row, sub-item, link and toggle needs, from stylesheet rules:

- a subtle `:hover` background or contrast shift (`colors.bgCardHover`, `colors.textPrimary`), with `cursor: pointer`;
- a `:focus-visible` outline (`colors.accent`).

Never set `color` or `background` in an inline `style` on the interactive element: inline values beat `:hover`. For state tints such as attention, set a data attribute and style it after the `:hover` rule so the tint survives hovering.

### Isolation First & Dev Harness

Every feature MUST work in isolation before integration (UI components accept data via props/state, gateway methods work with mock state, node daemon works standalone).

The UI exposes `#dev/*` routes (`ui/src/dev/`) rendering components with mock data (`#dev/slot-card`, `#dev/fleet-map`, `#dev/terminal`, `#dev/dispatch`, `#dev/pr-board`, `#dev/diff`, `#dev/decisions`).

## UI Conventions

- **Framework**: Lit v3 — `@customElement`, `@property`, `@state`, `css`, `html`
- **DOM**: Light DOM by default for Command Center views (ADR-010); check sibling components before choosing Shadow DOM
- **Styling**: Dark theme, monospace, dense information layout; theme tokens from `@farmslot/theme`
- **No emojis** in UI unless explicitly requested
- **Direct choices, no dropdowns**: when the options are a small fixed or recent set (nodes, recent folders, modes, flows), never use `<select>`, `<sleek-select>` or another popover. Show 1-press buttons or pills (`renderChoiceButtons`), let number or arrow keys pick among them, preselect the last choice, and give the primary action the default focus, so shortcut then `Enter` works without a mouse. `quick-shell-drawer.ts` is the reference.

## Gateway & Node Conventions

- **WebSocket port**: 7777 (default, override via `GATEWAY_PORT`)
- **Frame protocol**: `{ type: 'req'|'res'|'event', ... }` — see `@farmslot/protocol`
- **State**: Gateway owns canonical state with atomic JSON snapshots to `.farm-status.json`
- **Node daemon**: Minimal deps (`ws` + `@farmslot/protocol`), auto-reconnect with exponential backoff, standalone bundle deployment
