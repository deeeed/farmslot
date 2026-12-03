# ADR-074: Terminal Native Chat TUI, Renameable Sessions, and Structured Native Driver

**Status:** Proposed  
**Date:** 2026-12-03  
**Owner:** Arthur / Farmslot  
**Related:** [ADR-002](002-tmux-streaming.md), [ADR-050](050-dual-mode-cli-ink-tui.md), [ADR-051](051-principal-and-credential-model.md), [ADR-057](057-structured-runner-transports.md), [ADR-059](059-pi-tui-model-agnostic-runner.md), [ADR-071](071-gateway-change-notifications.md), [ADR-073](073-native-interactive-cards.md)

## Context

Farmslot's structured native runner transport ([ADR-057](057-structured-runner-transports.md)) gives Command Center Desktop/Web and Companion Mobile a unified, structured interface (`Farmslot Chat`) over any official runner harness (`claude`, `codex`, `antigravity`, `cursor`, `opencode`, `pi`).

In day-to-day engineering work, however, operators still fall back to raw `tmux` sessions for three concrete reasons:

1. **In-editor terminal ergonomics:** While coding inside an IDE terminal (Cursor, VS Code, iTerm), opening a terminal client is immediate; switching to a separate Electron window or phone just to steer an agent breaks flow.
2. **Human-memorable session names:** `tmux` sessions have short, renameable names (`lead`, `sparks`, `mobile-qa`) that both humans and scripts address directly, whereas native sessions are identified primarily by opaque UUIDs.
3. **Agent-to-agent orchestration:** Cross-model coordinator lanes currently drive peer agents by scraping `tmux` scrollback and injecting keystrokes (`tmux-model-driver`). Keystroke injection is inherently brittle across TUI harnesses (missed `Enter` events, ANSI wrap noise, ambiguous turn-completion detection, and runners whose terminal UIs resist scripted submission).

Meanwhile, `@farmslot/cli` already ships both an Ink TUI shell ([ADR-050](050-dual-mode-cli-ink-tui.md), `packages/cli/src/tui/app.tsx`) and a streaming native conversation client (`packages/cli/src/commands/native-session-follow.ts`) backed by the shared `@farmslot/protocol/client-cache` reducer (`createNativeConversationCache`).

## Decision

Extend Farmslot's CLI and native session protocol with three complementary capabilities so **Native Sessions (`Farmslot Chat`)** become a first-class daily driver in the terminal — while remaining **composable with `tmux`** whenever an operator wants terminal multiplexing on top.

```text
                  Farmslot Native Session (Gateway + Node)
                  (runs Claude / Codex / Antigravity / Pi)
                     │                 │                 │
         ┌───────────▼──┐      ┌───────▼──────┐     ┌────▼────────────────────────┐
         │ Command Ctr  │      │  Companion   │     │ NEW: `farmslot chat`        │
         │ Desktop/Web  │      │  Mobile App  │     │ Ink TUI in IDE / tmux pane  │
         │  (#native)   │      │   (Mobile)   │     │ + Structured CLI driver     │
         └──────────────┘      └──────────────┘     └─────────────────────────────┘
```

### 1. Interactive Terminal Client (`farmslot chat`)

Add a first-class Ink TUI subcommand under `@farmslot/cli` (`farmslot chat [target]`, also reachable by pressing `Enter` on a session or slot inside `farmslot tui`):

- **Shared live state:** Connects to the authenticated gateway profile (`--gateway` / `--url`) and subscribes to `native.conversation.subscribe` via `createNativeConversationCache` ([ADR-071](071-gateway-change-notifications.md)). The exact same session stays simultaneously visible and interactive in Command Center, Companion Mobile, and any attached terminal.
- **Uncluttered terminal UX:**
  - Single-line header showing session name/ID, runner + model, context fill %, live spend, and active run/phase status when bound to a slot.
  - Streaming assistant text with compact tool-call pills and a **Quiet / Standard / Verbose** display toggle matching Command Center and Companion.
  - Inline blocking prompts for [ADR-057](057-structured-runner-transports.md) `approval.requested` (`[y]` Approve, `[a]` Always, `[n]` Reject) and `question.requested`, plus compact text rendering for [ADR-073](073-native-interactive-cards.md) interactive cards.
  - Mid-turn composer supporting **Steer**, **Queue**, and **Stop** (`native.session.steer` / `native.session.send` / `native.session.cancel`).
- **Safe detach:** Exiting the TUI (`Ctrl+C` or `/detach`) detaches the terminal client cleanly without stopping the gateway-owned runner session. An operator can detach in Cursor and immediately continue the same conversation from Companion Mobile.
- **Composable with `tmux`:** Because `farmslot chat <name>` is a standard terminal Ink process, operators who prefer `tmux` layouts, split panes, or persistent terminal windows can run `farmslot chat lead` inside a `tmux` pane with zero conflict — getting `tmux` window management **on top of** structured gateway sessions.

### 2. Renameable and Name-Addressable Native Sessions

Add durable operator-assigned session names (aliases) to native sessions:

- **Protocol & Gateway:**
  - Add an optional `name?: string` (or `alias`) field on `NativeSessionInfo` and a `native.session.rename` RPC (`{ sessionId, executionNodeId?, name }`, authorized under the existing `native-owner` boundary from [ADR-051](051-principal-and-credential-model.md)).
  - Validate names as trimmed, non-empty, bounded single-line identifiers (rejecting control characters, whitespace-only strings, and collisions with active non-archived sessions owned by the same principal on the same scope; clearing with `null` / empty string removes the custom name).
  - Surface the custom name consistently in Command Center, Companion Mobile, `farmslot chat list`, and `farmslot tui`.
- **Target resolution (`farmslot chat <target>`):**
  - Accepts an exact session UUID, unique UUID prefix, or exact custom session name (e.g., `farmslot chat lead`).
  - Ambiguous prefixes or missing targets fail closed with a clear list of matching candidates.

### 3. Structured Native Driver CLI (`farmslot chat list|send|steer|read|wait|rename --json`)

Complement interactive human use with a deterministic, machine-readable CLI surface ([ADR-050](050-dual-mode-cli-ink-tui.md) dual-mode JSON envelope) so coordinator agents and scripts can drive peer native sessions without PTY screen-scraping:

| Command                                                                                       | Purpose                                                                                                        | Key Guarantee                                                                               |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `farmslot chat list [--json]`                                                                 | List active native sessions with `id`, `name`, `runner`, `model`, `executionNodeId`, `cwd`, `status`, `slotId` | Single authoritative view across all nodes                                                  |
| `farmslot chat new [--name <alias>] [--node <id>] [--cwd <dir>] [--runner <r>] [--model <m>]` | Create a new named native session (and optionally attach TUI)                                                  | Reuses existing `native.session.create` validation & auth                                   |
| `farmslot chat rename <target> <name>`                                                        | Assign or update a session's friendly name                                                                     | Persisted on the session record; visible across all clients                                 |
| `farmslot chat send <target> (--message <text> \| --message-file <path>) [--wait]`            | Deliver a prompt atomically via `native.session.send`                                                          | Returns a verified gateway receipt; `--wait` blocks until turn settles or requires approval |
| `farmslot chat steer <target> (--message <text> \| --message-file <path>)`                    | Mid-turn steer via `native.session.steer`                                                                      | Structured mid-turn redirection without interrupting PTY state                              |
| `farmslot chat read <target> [--last <n>] [--json]`                                           | Read structured recent turns, tool outcomes, and pending requests                                              | Zero ANSI stripping or scrollback truncation heuristics                                     |
| `farmslot chat wait <target> [--timeout <sec>] [--json]`                                      | Wait for the current turn to settle, fail, or raise a blocking request                                         | Event-driven over `native.conversation.subscribe`, never busy-polling                       |

All mutating commands enforce existing gateway principal authorization ([ADR-051](051-principal-and-credential-model.md)) and never bypass runner approval gates.

## Alternatives Considered

1. **Keep relying on `tmux` + `tmux-model-driver` for terminal workflows:**
   - Rejected as the sole path because `tmux` panes do not sync structured tool calls, context meters, interactive cards, or mobile approvals, and scripted keystroke injection fails unpredictably across runner TUIs.
2. **Replace `tmux` entirely and forbid `tmux` panes:**
   - Rejected. `CLI Terminal` (`tmux`) remains essential for debugging raw runner CLIs and operator preference, and running `farmslot chat <name>` _inside_ `tmux` composes cleanly when operators want `tmux` multiplexing.
3. **Build a separate terminal protocol instead of reusing `native.conversation.subscribe`:**
   - Rejected. Reusing `@farmslot/protocol/client-cache` guarantees identical transcript, quiet-mode, and approval semantics across Desktop, Mobile, and Terminal clients with zero protocol divergence.

## Consequences

### Positive

- Operators can dogfood `Farmslot Chat` directly inside Cursor, iTerm, or `tmux` without leaving their terminal workflow.
- Seamless multi-device handoff: start or steer a named session (`lead`, `soothly`) in Cursor, detach, and continue the exact same session in Companion Mobile or Command Center Desktop.
- Coordinator/lead agents gain deterministic, receipt-backed cross-agent messaging across every supported runner harness (`claude`, `codex`, `antigravity`, `pi`, `opencode`).

### Trade-offs & Guardrails

- Adds one small additive RPC (`native.session.rename`) and optional `name` metadata on native session records; requires updating the generated authorization matrix, CLI-protocol matrix, and gateway API docs in the implementing PR.
- Interactive Ink TUI must degrade cleanly in non-TTY / piped environments (refusing interactive attach without a TTY and pointing to `farmslot chat read` / `send --json`).
- Name collisions must fail closed rather than silently routing a message to the wrong session.

## Phased Delivery

1. **Phase 1 — Renameable Sessions & Structured Driver CLI:** Add `name` + `native.session.rename` across `@farmslot/protocol`, `@farmslot/gateway`, Command Center, and Companion, plus `farmslot chat list|new|rename|send|steer|read|wait` in `@farmslot/cli`.
2. **Phase 2 — Interactive `farmslot chat` Ink TUI:** Full streaming Ink TUI (`farmslot chat [target]`) with Quiet/Standard toggle, inline approval/question prompts, Steer/Queue/Stop composer, and `Enter`-to-attach from `farmslot tui`.
3. **Phase 3 — Orchestrator Skill Adoption:** Add a native-session driver path alongside `tmux-model-driver` so lead agents default to `farmslot chat send/wait/read --json` for native lanes while keeping `tmux` fallback for raw CLI panes.
