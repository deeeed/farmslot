# ADR-073: Native Runner and Co-Pilot Interactive Cards

**Status:** Accepted  
**Date:** 2026-12-02  
**Owner:** Arthur / Farmslot  
**Related:** [ADR-016](016-d9-copilot.md), [ADR-048](048-interactive-operator-packets.md), [ADR-051](051-principal-and-credential-model.md), [ADR-057](057-structured-runner-transports.md), [ADR-063](063-review-modes-warm-cold.md)

## Context

Farmslot's structured native runner transport ([ADR-057](057-structured-runner-transports.md)) already models **blocking mid-turn requests** (`approval.requested` and `question.requested`) for runners whose native protocol exposes a blocking RPC. However, two real operator workflows remain poorly served by blocking requests alone:

1. **Runners without a native question RPC** (such as Pi or model-agnostic local runners) cannot pause mid-turn to ask structured multi-choice questions; operators fall back to typing prose replies to numbered lists.
2. **Non-blocking operator action proposals in Gateway Co-Pilot** (and interactive native conversations) need rich domain pickers — most immediately confirming or launching a Farmslot run with project, task, flow, target machine/slot, and the live Runner / Model / Effort picker ([ADR-063](063-review-modes-warm-cold.md)) — without freezing a runner turn or bypassing operator authorization.

Meanwhile, [ADR-048](048-interactive-operator-packets.md) targets durable run-artifact review surfaces for worker runs, not lightweight conversational prompts inside native sessions or Co-Pilot chat across both Command Center and Companion.

## Prior Art Comparison

| System                                                                                  | Blocking Mid-Turn Input                                                                                                                    | Non-Blocking Action Cards                                                                                              | Composition & Lifecycle                                                                                                                                     | Takeaway for Farmslot                                                                                                                             |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T3 Code** (`pingdotgg/t3code`)                                                        | Provider adapters normalize `AskUserQuestion`, approvals, and plan mode into canonical events rendered in `ComposerPendingUserInputPanel`. | Not modeled as separate domain action cards.                                                                           | Typing in the composer steers/supersedes pending input cleanly.                                                                                             | Validates Farmslot's existing ADR-057 blocking request model and confirms that later operator turns should supersede stale pending prompts.       |
| **DeepSeek Harness** (`@deepseek-ai/dsh-action-cards` + `dsh-client-ui-user-questions`) | Dedicated user-question UI for blocking mid-turn clarifications.                                                                           | Dedicated post-answer **Action Cards** with one canonical envelope and a pluggable `ActionCardKind<Details>` registry. | Shared `dismiss` verb, derived `replaced` phase when newer cards/turns arrive, and strict separation between card proposals and operator decision receipts. | Directly solves non-blocking operator proposals, keeps scrollback uncluttered, and provides a clean extensibility seam for domain cards.          |
| **Farmslot ADR-048 & ADR-057**                                                          | ADR-057 owns `approval.requested` and `question.requested` over native session streams.                                                    | ADR-048 owns durable run-artifact packets for tmux workers; conversational action cards were absent.                   | ADR-057 receipts live in the session stream; ADR-063 provides the shared `ReviewDispatchViewModel` catalog.                                                 | Keep ADR-057 for blocking requests, upgrade its UI to match, and add a lightweight composable action-card primitive for conversational proposals. |

## Decision

Adopt a simple **two-primitive mental model** across `@farmslot/protocol`, Command Center, Companion, and Gateway Co-Pilot:

### 1. Blocking Runner Requests (ADR-057)

Mid-turn `approval.requested` and `question.requested` events remain owned by ADR-057's native-session request/response protocol. Their Command Center `question.requested` UI is upgraded to sleek selectable option cards matching the interactive card visual language while preserving all native form semantics and accessibility attributes.

### 2. Composable Interactive Action Cards (`farmslot-card` v1)

Define a shared protocol module (`packages/protocol/src/interactive-cards.ts`, exported from `@farmslot/protocol`) with:

- **Canonical Envelope:** Every card shares `{ version?: 1, kind, id?, title, detail?, submitLabel? }`.
- **Pluggable Kind Registry (`InteractiveCardKindSpec`):** Built-in v1 kinds register alongside an explicit extension seam (`parseInteractiveCardBlock(raw, extraKinds?)` / `parseInteractiveCards(text, extraKinds?)`):
  - **`choice`**: 1–6 structured questions with 1–12 unique option labels, optional descriptions, `badge`, `recommended` highlight, `multiSelect`, and optional custom free-text input (`allowCustom`).
  - **`dispatch`**: Pre-filled run dispatch proposal (`project`, `task`, `flow`, `machine`, `slot`, `runner`, `model`, `effort`, `allowDirectDispatch`) rendered with the shared live `<review-dispatch-picker>` (`@farmslot/review-dispatch`) in Command Center and Companion.
  - **`navigate`**: Pure jump-to-view card with 1–6 typed semantic deep links (`links`) and a shared `Dismiss` action.
- **Typed Semantic Deep Links & Universal Link Resolution (`links`):**
  - Every card envelope optionally carries `links?: InteractiveCardLink[]`, where each link points to a strictly validated discriminated union (`InteractiveCardTarget`) of Farmslot-native views — never arbitrary raw URLs or `javascript:`/`http:` hrefs (preserving ADR-048's "deep links must not execute actions" rule):
    - `{ view: 'run'; runId; tab?: 'overview' | 'evidence' | 'timeline' }`
    - `{ view: 'slot'; slotId; tab?: 'overview' | 'terminal' }`
    - `{ view: 'devices'; panes?: string[] }` (`slotId:resourceId` pane IDs)
    - `{ view: 'pr'; repo?: string; number?: number }`
    - `{ view: 'backlog'; itemId?: string }`
    - `{ view: 'settings' }`
  - **Surface-specific pure resolvers** in `@farmslot/protocol` keep Web, Desktop, and Mobile in lockstep:
    - **Command Center (Web + Desktop):** `resolveCommandCenterCardTarget(target)` emits canonical hash routes (`#run/<id>`, `#run/<id>?panel=evidence&tab=evidence`, `#run/<id>?panel=timeline`, `#slot/<id>`, `#terminal/<id>`, `#devices?devicePanes=slotId:resourceId`, `#prs?...`, `#backlog?...`, `#config`) validated against `validViewRoute` (`packages/protocol/src/surfaces/view-links.ts`).
    - **Companion (iOS + Android):** `resolveCompanionCardTarget(target)` resolves each target onto real Expo Router screens (`/run/[id]`, `/workspace/run/[runId]/evidence`, `/workspace/run/[runId]/timeline`, `/slot/[id]`, `/terminal/[slotId]`, `/(tabs)/fleet`, `/(tabs)/prs`, `/backlog/[id]`, `/(tabs)/settings`) and navigates via `router.push(...)`.
- **Safe Streaming & Fallback:** Only closed ` ```farmslot-card ` fences outside other code blocks are parsed. Unclosed streaming fences, malformed JSON, unknown kinds, unknown object keys, reserved prototype keys, or oversized/invalid payloads fall back silently to plain markdown — never throwing and never flickering during streaming.
- **Shared Lifecycle & Derived `replaced` Phase:**
  - Every card transitions cleanly through `open` → `queued` | `submitted` | `dispatched` | `dismissed` | `replaced`.
  - Queued card replies (`queued: true, submitted: false`) stay distinct from `submitted` and reconcile automatically when submitted (promoting to `submitted`) or cancelled/dropped (unlocking back to `open`).
  - Every open card exposes a non-destructive local **`Dismiss`** action (records a `dismissed` receipt locally without forcing an LLM turn).
  - Unsubmitted cards are automatically derived as **`replaced`** (`resolveSupersededCardEntryKeys`) whenever a later user message or a newer interactive card appears in the conversation, preventing scrollback from accumulating multiple stale interactive forms.
- **Proposal vs. Decision Receipt Separation:**
  - Cards are strictly proposals; rendering a card never executes a side effect.
  - Operator clicks produce explicit receipts (`submitted` reply sent through the session's normal command delivery path, `dispatched` with a gateway `runId` and clickable `#runs?run=<id>` link, or local `dismissed`) and lock the card against double-submission.

### Surface Rendering & Dev Showcase

- **Command Center (`<native-interactive-card>`):** Wired into `native-session-view` for all native sessions and Co-Pilot; embeds `<review-dispatch-picker>` and `<sleek-select>` (zero raw `<select>` elements), supports both **Confirm in chat** and operator-clicked **Dispatch now** (`Methods.RUN_CREATE`).
- **Companion (`<NativeInteractiveCard>`):** Wired into `NativeTimelineCard` and `NativeConversationScreen`, reusing Companion's `ReviewDispatchPicker` and submitting replies through the controller's `sendText` command path without disturbing unsent composer drafts.
- **Dev Harness (`#dev/interactive-cards`):** Dedicated showcase rendering single-select `choice`, multi-select `choice`, live `dispatch`, upgraded blocking `question.requested`, and every lifecycle state (`open`, `submitted`, `dispatched`, `dismissed`, `replaced`) side-by-side.

## Future / Custom Action Kinds

Because the envelope, parser, lifecycle state machine, and Dev Harness showcase are decoupled from individual card payloads, future domain cards plug into `InteractiveCardKindSpec` without changing the fence parser or transport:

- **`review-evidence`**: Inspect a run's captured visual evidence summary and confirm approval or request follow-up fixes.
- **`qa-run`**: Propose a targeted QA recipe run with app variant, device/simulator slot, and profile overrides.
- **`pr-review`**: Propose a warm/cold PR review sequence reusing `ReviewDispatchViewModel` multi-row chains.
- **`branch-sync`**: Propose rebasing or merging active slot branches onto `origin/main`.
- **`schedule`**: Propose a recurring or one-shot scheduled check.

Each new kind supplies a bounded schema validator, a compact reply/action handler, a renderer, and a showcase fixture in `native-interactive-cards-dev.ts`.

## Security & Authorization Boundary

Interactive cards inherit Farmslot's strict governance boundary ([ADR-016](016-d9-copilot.md), [ADR-051](051-principal-and-credential-model.md), `services/gateway/src/copilot-runtime/authorization.ts`):

- **Context and cards are proposals, never authorization.** Emitting a `farmslot-card` block grants zero execution capability.
- **Explicit operator confirmation:** Clicking **Send selection** / **Confirm in chat** sends a normal operator-authored session message; clicking **Dispatch now** invokes the operator-authenticated `run.create` Gateway RPC directly from the client.
- **Strict input validation:** Untrusted model output is bounded in size, depth, and field counts; invalid payloads render safely as plain text.

## Phased Evolution

- **Phase 1 (Shipped):** Validated fenced `farmslot-card` v1 envelope in assistant messages (works immediately across Pi, Claude, Codex, Cursor, and Gateway Co-Pilot), shared lifecycle helpers, Command Center & Companion renderers, upgraded ADR-057 `question.requested` cards, Dev Harness showcase, and Co-Pilot bootstrap brief guidance.
- **Phase 2 (Future, zero UI or kind-schema breakage):** Optional native `propose_action` tool / MCP surface and gateway-persisted card decision receipts in the native session journal for cross-device receipt sync, reusing the exact same envelope, `InteractiveCardKindSpec` registry, and surface renderers.
