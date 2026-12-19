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

### 2. Composable Interactive Action Cards (`farmslot-card` v1 / v1.1)

Define a shared protocol module (`packages/protocol/src/interactive-cards.ts`, exported from `@farmslot/protocol`) with:

- **Canonical Envelope:** Every card shares `{ version?: 1, kind, id?, title, detail?, submitLabel?, links? }`. All v1.1 kinds preserve `version: 1` and remain 100% backward-compatible with existing v1 cards.
- **Pluggable Kind Registry (`InteractiveCardKindSpec`):** Built-in kinds register alongside an explicit extension seam (`parseInteractiveCardBlock(raw, extraKinds?)` / `parseInteractiveCards(text, extraKinds?)`):
  - **`choice`**: 1–6 structured questions with 1–12 unique option labels, optional descriptions, `badge`, `recommended` highlight, `multiSelect`, and optional custom free-text input (`allowCustom`).
  - **`dispatch`**: Pre-filled run dispatch proposal (`project`, `task`, `flow`, `machine`, `slot`, `runner`, `model`, `effort`, `allowDirectDispatch`) rendered with the shared live `<review-dispatch-picker>` (`@farmslot/review-dispatch`) in Command Center and Companion.
  - **`navigate`**: Pure jump-to-view card with 1–6 typed semantic deep links (`links`) and a shared `Dismiss` action.
  - **`media`** (v1.1): 1–12 captured evidence items (`kind: 'image' | 'video'`, `label`, optional `caption`, authenticated gateway artifact reference `{ runId, artifactPath }`, plus optional immutable snapshot pinning `{ bundleDigest?, decisionId?, sha256? }`), plus optional `openTarget` (e.g. `{ view: 'run', runId, tab: 'evidence' }`). Designed mobile-first so operators can glance through before/after screenshots or video clips in a horizontal strip (tap to expand/lightbox or open the tapped artifact) without leaving the conversation. Video playback grants are deferred until the operator clicks a tile.
  - **`diff`** (v1.1): Compact code-change summary (`summary: { filesChanged, additions, deletions }`, 1–20 `files` with safe relative `path`, per-file `+add / -del`, optional `status`, and clamped unified `snippet` bounded to `<= 25` lines total / `<= 2,000` chars), plus optional `openTarget` (e.g. `{ view: 'run', runId, tab: 'diff' }` or `{ view: 'slot', slotId, tab: 'diff' }`). Keeps diff triage scannable on phone screens while linking straight into the full diff viewer.
  - **`review-gate`** (v1.1): Human review summary for a run (`runId`, optional `decisionId`, optional `bundleDigest`, optional `ticket`, `costLabel`, `statusBadge`, 0–12 `claims` with `verdict: 'proven' | 'awaiting-review' | 'failed' | 'unverified'`, 0–4 `media` thumbnails — each required to pin to a reviewed `bundleDigest` or `decisionId`, directly or inherited from the card, per `docs/reference/retained-run-artifacts.md` — optional `openTarget` defaulting to `{ view: 'run', runId, tab: 'evidence' }`, and 1–4 explicit operator `actions` such as `approve`, `request-fix`, `hold`). Gives operators a fast mobile/desktop triage card while preserving gateway publish-gate authority.
  - **`confirm`** (v1.1): Explicit operator confirmation card (`severity?: 'info' | 'warning' | 'destructive'`, 0–10 concise `steps` describing what will happen, `confirmLabel`, `cancelLabel`, and optional `allowEdit` note input). Both clients preserve visibly distinct client-owned `"Confirm"` / `"Cancel"` action verbs (`resolveConfirmCardLabels`) and reject swapped/identical labels so prompt text cannot disguise Confirm as Cancel. Submitting either Confirm or Cancel sends a structured decision reply back to the native conversation and locks the card.
  - **`client-setting`** (v1.2): Proposes one personal preference (`setting`, `value`, optional `reason`) from the closed list in `packages/protocol/src/operator-prefs.ts`. The card shows the live current value next to the proposed one, with **Apply**, **Undo** after applying, and **Show in Settings**. Any other key, such as `approvalMode`, `safetyTier` or `defaultTransport`, fails validation and the block stays plain text.
- **Typed Semantic Deep Links & Universal Link Resolution (`links` / `openTarget`):**
  - Every card envelope optionally carries `links?: InteractiveCardLink[]` (and `media`/`diff`/`review-gate` also accept `openTarget?: InteractiveCardTarget`), where each target points to a strictly validated discriminated union (`InteractiveCardTarget`) of Farmslot-native views — never arbitrary raw URLs or `javascript:`/`http:` hrefs (preserving ADR-048's "deep links must not execute actions" rule):
    - `{ view: 'run'; runId; tab?: 'overview' | 'evidence' | 'timeline' | 'diff' }`
    - `{ view: 'slot'; slotId; tab?: 'overview' | 'terminal' | 'diff' }`
    - `{ view: 'devices'; panes?: string[] }` (`slotId:resourceId` pane IDs)
    - `{ view: 'pr'; repo?: string; number?: number }`
    - `{ view: 'backlog'; itemId?: string }`
    - `{ view: 'settings'; section?: SettingsSectionId; setting?: SettingKey }` (registered keys only, from `packages/protocol/src/surfaces/settings-view-state.ts`)
  - **Surface-specific pure resolvers** in `@farmslot/protocol` keep Web, Desktop, and Mobile in lockstep:
    - **Command Center (Web + Desktop):** `resolveCommandCenterCardTarget(target)` emits canonical hash routes (`#run/<id>`, `#run/<id>?panel=evidence&tab=evidence`, `#run/<id>?panel=timeline`, `#run/<id>?tab=diff`, `#slot/<id>`, `#slot/<id>?tab=diff`, `#terminal/<id>`, `#devices?devicePanes=slotId:resourceId`, `#prs?...`, `#backlog?...`, `#config`, `#config/settings?setting=chat.composer.delivery`) validated against `validViewRoute` (`packages/protocol/src/surfaces/view-links.ts`).
    - **Companion (iOS + Android):** `resolveCompanionCardTarget(target)` resolves each target onto real Expo Router screens (`/run/[id]`, `/workspace/run/[runId]/evidence`, `/workspace/run/[runId]/timeline`, `/workspace/run/[runId]/diff`, `/slot/[id]`, `/workspace/slot/[slotId]/diff`, `/terminal/[slotId]`, `/(tabs)/fleet`, `/(tabs)/prs`, `/backlog/[id]`, `/(tabs)/settings` with `section`/`setting`) and navigates via `router.push(...)`.
- **Safe Streaming & Fallback:** Only closed ` ```farmslot-card ` fences outside other code blocks are parsed. Unclosed streaming fences, malformed JSON, unknown kinds, unknown object keys, reserved prototype keys, or oversized/invalid payloads fall back silently to plain markdown — never throwing and never flickering during streaming.
- **Shared Lifecycle & Derived `replaced` Phase:**
  - Every card transitions cleanly through `open` → `queued` | `submitted` | `dispatched` | `dismissed` | `replaced`.
  - Queued card replies (`queued: true, submitted: false`) stay distinct from `submitted` and reconcile automatically when submitted (promoting to `submitted`) or cancelled/dropped (unlocking back to `open`).
  - Every open card exposes a non-destructive local **`Dismiss`** action (records a `dismissed` receipt locally without forcing an LLM turn).
  - An unsubmitted card is derived as **`replaced`** (`resolveSupersededInteractiveCards`) only when a later assistant message carries a card with the same identity (its `id`, else its kind and title). Replacement is per card: other cards in the same message stay open. Incoming user messages, including free-text replies and queued worker notifications (`farmslot chat send --queue`), never replace an open card; it stays clickable until it is submitted, dismissed, or asked again.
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
- **Explicit operator confirmation:** Clicking **Send selection** / **Confirm in chat** / **Confirm** / **Cancel** sends a normal operator-authored session message (`formatInteractiveCardResponse`); clicking **Dispatch now** invokes the operator-authenticated `run.create` Gateway RPC directly from the client.
- **Client-setting cards change only the clicking operator's own preferences:** rendering reads the live value and writes nothing. **Apply** and **Undo** call `operator.prefs.set`, which the gateway binds to the caller's exact principal id and generation and which accepts only the closed preference list. No caller, admins included, can read or write another principal's preferences.
- **Review-gate cards never bypass gateway publish-gate authority:** Clicking an action on a `review-gate` card (`approve`, `request-fix`, `hold`, etc.) ONLY sends a structured operator reply back to the conversation or navigates to the run's evidence/gate screen — it NEVER silently merges a PR, publishes artifacts, or resolves a gateway publish gate without explicit gateway gate confirmation.
- **Authenticated & pinned artifact boundary for `media` and `review-gate` thumbnails:** Card payloads never carry raw filesystem paths, arbitrary URLs, or credential-bearing links. Every media item carries `{ runId, artifactPath }` validated against `SAFE_VIEW_ID_RE` and `isSafeInteractiveArtifactPath` (rejecting `..`, `.`, leading/trailing `/`, backslashes, query/fragment delimiters, control chars, and URL schemes), plus optional `{ bundleDigest, decisionId, sha256 }` pinning; `review-gate` thumbnails MUST pin to a reviewed `bundleDigest` or `decisionId` so gate reviews never drift to a newer run capture. Clients resolve each item strictly through the authenticated gateway `/api/run-artifact` pipeline (`runArtifactUrl` + `gatewayMediaSrc`/`gatewayVideoSrc` in Command Center, forwarding `bundleDigest`/`decisionId`/`sha256` and deferring video playback grants until click; `artifactUrl` + `ArtifactImage` with active profile HTTP auth headers in Companion), while the Dev Harness supplies an explicit local fixture resolver.
- **Strict input validation:** Untrusted model output is bounded in size, depth, snippet lines/chars, and field counts; invalid payloads render safely as plain text.

## Phased Evolution

- **Phase 1 (Shipped):** Validated fenced `farmslot-card` v1 envelope in assistant messages (`choice`, `dispatch`, `navigate`), shared lifecycle helpers, Command Center & Companion renderers, upgraded ADR-057 `question.requested` cards, Dev Harness showcase, and Co-Pilot bootstrap brief guidance.
- **Phase 1.1 (Shipped):** Added `media`, `diff`, `review-gate`, and `confirm` built-in card kinds plus `tab: 'diff'` semantic links (`run` and `slot`), unified `formatInteractiveCardResponse`, authenticated artifact resolution across Command Center & Companion, and full Dev Harness fixtures.
- **Phase 1.2 (Shipped):** Added the `client-setting` kind, backed by per-principal preferences the gateway stores and syncs (`operator.prefs.get`, `operator.prefs.set`, `operator.prefs.updated`).
- **Phase 2 (Future, zero UI or kind-schema breakage):** Optional native `propose_action` tool / MCP surface and gateway-persisted card decision receipts in the native session journal for cross-device receipt sync, reusing the exact same envelope, `InteractiveCardKindSpec` registry, and surface renderers.
