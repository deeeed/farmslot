# Runner token usage extraction

Status: stable technical reference supporting `docs/PRD-runner-execution-canonical.md` and runner cost attribution.
Assessment date: 2026-06-23.
Lifecycle: keep updated whenever a runner CLI version changes token/usage output.
Public safety: no local session IDs, private paths, credentials, or run evidence.

## Goal

Farmslot should attribute token usage per run from durable, runner-owned structured data. Never infer tokens from tmux panes, progress text, or regex over terminal UI. If a runner does not expose durable usage, mark usage `unavailable` with a reason instead of reporting zero.

There does not appear to be one stable cross-runner token-extraction library or CLI protocol that covers Claude Code, Codex CLI, Grok Build, and Cursor Agent TUI modes with identical semantics. Treat Farmslot's implementation as a thin adapter layer over each runner's best structured source. If an upstream runner later exposes a standard usage event or adopts a common agent protocol with usage metadata, prefer that contract and remove runner-specific scraping.

## Runner contracts

| Runner       | Farmslot source                                                      | Token status                       | Notes                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------ | -------------------------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code  | Persisted JSONL under Claude Code project sessions                   | exact tokens                       | Sum assistant `message.usage` once per `message.id`, including across incremental reads. Count each worker/fix session once, excluding reviewer sessions. `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, and `output_tokens` are separate Claude usage fields. Cost uses the company LiteLLM catalog rates recorded in the extractor's pricing table, and is omitted for unknown model IDs. |
| Codex CLI    | Persisted Codex JSONL session                                        | exact tokens                       | Prefer provider `total_tokens` from the token-count event. `cached_input_tokens` and `reasoning_output_tokens` are detail fields and must not be added to `total_tokens` when a provider total exists. Fallback total is `input_tokens + output_tokens`.                                                                                                                                                               |
| Pi           | Persisted Pi JSONL on the slot node                                  | exact tokens                       | Sum assistant `usage.input`, `output`, `cacheRead`, and `cacheWrite`. LiteLLM cost uses gateway model-info rates; other providers keep verified native `cost.total`. Record `getSessionFile()`. Recovery requires the owning role interval and a matching pane snapshot, or the first native user prompt's exact task-scoped `mark` path after snapshot cleanup.                                                       |
| Grok Build   | Grok session `summary.json` joined to Grok unified log by session id | exact tokens when log entry exists | Use `prompt_tokens + completion_tokens` as total. `cached_prompt_tokens` and `reasoning_tokens` are detail fields; expose them separately, but do not double-count them in total.                                                                                                                                                                                                                                      |
| Cursor Agent | Captured `--print --output-format json` stdout only                  | partial                            | The installed headless CLI emits usage, but the normal interactive TUI transcript does not persist usage fields. Interactive Cursor runs should remain `unavailable` until Farmslot captures a structured stdout/session source.                                                                                                                                                                                       |
| Antigravity  | Native host journal (`turn.completed` usage)                         | exact tokens                       | Verified on `agy` 1.5.19: `session/prompt` returns per-turn `usage`, journaled on `turn.completed`; `usage_update` is only the context window. Input excludes `cachedReadTokens`; output includes `thoughtTokens`; total = input + output + cache reads; `agy` has only reported zero cache writes, so a turn with writes is unpriced. Cost uses the Gemini reference rate in force at each turn, else unpriced.                                                                                     |

## LiteLLM session pricing

Pi accounting reads `/v1/model/info` with `LITELLM_URL` or `LITELLM_BASE_URL` and `LITELLM_API_KEY` from the worker environment. Local extraction receives the same pool environment as the worker. Normalized prices are cached for 24 hours under `~/.cache/farmslot/litellm-prices`; `FARMSLOT_LITELLM_PRICING_CACHE_DIR` overrides that directory. Cache files contain model names, prices, and a timestamp, with mode `0600`. They contain no credentials or deployment parameters.

For each message, cost is the sum of uncached input, output, cache-read, and cache-write tokens multiplied by their respective per-token rates. Context pricing tiers and one-hour cache writes use their reported rates. Provider-reported charges retain precedence. An expired cache requires a successful refresh. A missing model or a missing rate for a used category leaves USD unpriced while preserving tokens. Local providers display `local, unpriced`; SDK placeholder zeros are not free usage. Cost output retains ten decimal places for small calls.

Gate summaries show implementation cost, each review round, model totals, and the family total. A reused review session is labeled as shared; its final total is never allocated to every round. Usage tables retain the captured session cost separately from round-attributed cost. These are estimates at the current daily catalog rates, not historical invoices.

## Pi request stalls

Pi worker requests have a five-minute deadline through the last response byte.
`FARMSLOT_PI_REQUEST_TIMEOUT_MS` overrides that deadline in milliseconds. One
consecutive timeout retry is allowed; a second timeout aborts the current
operation and records a structured `StopFailure` before requesting cancellation.
The worker monitor raises its existing runner-unavailable operator decision; a
static review fails with the recorded reason, even if its tmux session survives.
Operator cancellation stays cancelled.

The default `FARMSLOT_PI_REQUEST_TIMEOUT_MODE=total` preserves the existing total
request deadline, including time before response headers and streamed response
bytes. Set `FARMSLOT_PI_REQUEST_TIMEOUT_MODE=idle` to use the same
`FARMSLOT_PI_REQUEST_TIMEOUT_MS` value as an inactivity deadline instead. Each
nonempty response chunk resets that timer; response headers and empty chunks do
not. A continuously streaming response may then exceed the configured duration,
while a stalled stream or missing headers still times out. Successful response
completion resets the consecutive-timeout budget. The timeout value, default,
and retry limit are unchanged.

Before the first task mark, a current-pane input hook keeps a static review
monitored for both request deadlines plus 30 seconds for retry settlement and
observation. Pi records this grace using its effective timeout configuration,
including node overrides. Idle mode keeps the active input monitored until its
terminal hook or the overall review deadline, since streaming can extend each
request. Launches with no proven current input still use the startup gate.

An active worker with no native token-usage progress for five minutes gets a
warning in its existing monitor or review-fix step. The warning clears when usage
advances or the turn stops. It does not stop the process or change its lease.

## TUI vs headless dispatch

Default interactive TUI dispatch is still the right mode when a worker needs a live pane, tmux steering, review nudges, or manual intervention. Token accuracy is runner-dependent in that mode because TUIs do not all persist structured usage with the same fidelity.

For small, bounded, non-interactive tasks, Farmslot may dispatch through a runner's headless mode instead of the TUI when all of these are true:

1. The runner documents a structured output mode (`json`, JSONL, or streaming JSON) for headless execution.
2. The structured output includes usage or can be joined to a durable session/log with a stable session id.
3. The task does not need mid-run human steering, pane inspection, or a long-lived interactive conversation.
4. Farmslot stores the structured stdout/session path as a run artifact and records the extractor status as `exact`, `partial`, or `unavailable`.

Headless mode is therefore an accuracy tool, not a universal replacement for TUI mode. If a headless path cannot prove token fields from structured data, do not improve the number by parsing terminal text; report `unavailable`.

## Official-source basis

- Claude Code documents `/usage` as the current-session token/cost view, and says cost is an estimated local calculation; status-line JSON exposes `cost.total_cost_usd` and context token totals. See <https://code.claude.com/docs/en/costs> and <https://code.claude.com/docs/en/statusline>.
- Codex documents `codex exec --json` as JSONL with `turn.completed` events. Codex pricing is based on input, cached input, and output token rates. See <https://developers.openai.com/codex/noninteractive> and <https://developers.openai.com/codex/pricing>.
- xAI documents Grok Build headless mode, `--output-format plain|json|streaming-json`, and session storage under `~/.grok/sessions`. xAI API usage examples define prompt/completion totals with cached/reasoning detail fields. See <https://docs.x.ai/build/cli/headless-scripting> and <https://docs.x.ai/developers/advanced-api-usage/prompt-caching/usage-and-pricing>.
- Cursor documents `--print --output-format text|json|stream-json`, but the public output-format page currently documents the success object without token fields. Treat headless stdout usage as local CLI evidence, not a guaranteed public spec. See <https://cursor.com/docs/cli/reference/output-format>.

## Known generic-tooling status

- Claude Code has third-party usage tools that parse Claude's local JSONL sessions. Those can be useful cross-checks for Claude-specific totals, but they do not solve Codex/Grok/Cursor extraction.
- Provider API/tokenizer libraries can estimate or price direct API usage, but runner CLIs add cache reads/writes, reasoning tokens, model aliases, and session-level accounting that must come from the runner or provider usage event.
- ACP-style integrations may eventually standardize agent transport, but do not currently replace runner-specific token usage contracts for all supported CLIs.

## Validation protocol

For every runner upgrade, run a tiny prompt such as `Reply exactly TOKEN_CHECK_OK.` and record:

1. CLI command and version.
2. Durable transcript/stdout path used by Farmslot.
3. Provider usage fields observed.
4. Farmslot extractor output.
5. Verdict: `exact`, `partial`, or `unavailable`.

Do not merge runner usage changes unless the extractor output matches the provider source for the tiny prompt or the runner is explicitly documented as unavailable.

## Automated validation

- **L1 fixtures:** `services/gateway/src/runtime/session-usage-script.test.ts` invokes `scripts/session-usage.sh` with committed per-runner session fixtures.
- **L3–L4 tmux:** `token-usage-smoke` in [runner-validation-harness.md](../operations/runner-validation-harness.md) polls the same script on a live-resolved session path (no duplicated JS token logic).
- **L5 manual:** this section's `TOKEN_CHECK_OK` protocol after runner CLI upgrades.

## Pipeline session receipts (ADR-057 Amendment 14)

Every agent session MUST retain one shared `RunnerSessionUsage` row, including all worker/reviewer roles, flows, helpers, failed attempts, relaunches and replays. The canonical durable collection is optional `Run.sessionUsage`; contexts and review results reuse the same receipt shape. New rows MUST contain:

| Field                                                                   | Meaning                                                                                                                                                                    |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| runner, actualModel, model, effort                                      | Actual execution runner/model and requested configuration; unknown configuration is null with a gap.                                                                       |
| role, roles, flowType, runId                                            | Owning stage and all known roles sharing the conversation; missing ownership is explicit.                                                                                  |
| runnerSessionId, identityKind                                           | Exact native conversation id, or a reserved request id for a stateless helper. No path or time heuristic.                                                                  |
| turns, inputTokens, outputTokens, cacheRead, cacheCreation, totalTokens | Verified shared-reader/provider counters; unknown counters are null with a capture gap. Cache detail follows the provider accounting convention.                           |
| costUsd, costStatus, costReason                                         | Finite estimate, including observed zero, or null plus `unpriced` and a reason. Missing prices MUST NOT become zero.                                                       |
| startedAt, completedAt, durationMs                                      | Observed session lifetime; unknown duration is null with a gap. Active duration is elapsed time at measurement.                                                            |
| source, measuredAt, error                                               | `runner-transcript`, `provider-response` or `unavailable`, measurement time and controlled acquisition reason. Supporting source metadata permits exact offline recapture. |

- Shared registration MUST retain each conversation before its context is replaced or cleared. Collection MUST run at settlement and before transcript/account cleanup. An unavailable lookup MUST NOT overwrite verified usage for the same conversation. Accounting MUST NOT affect lifecycle authority or invent verdicts.
- Exact resolution MUST use execution node/account identity. Token extraction, message-id deduplication and transcript pricing MUST reuse worker accounting. Transcript bodies MUST remain on their execution host.
- All session-total rollups MUST deduplicate exact runner/conversation ids across contexts, result rows and the canonical collection, selecting the largest verified total and latest measurement on ties. Family totals MUST also deduplicate conversations retained across runs. Legacy result/metric-only records remain supported without adding them again when a canonical receipt represents them.
- Verified accounting MUST preserve token and USD dimensions independently. Known cost MUST NOT be discarded when token totals are unknown, or vice versa. Derived family contributions MUST retain an independent cumulative baseline for each observed counter by exact runner/conversation id; unavailable dimensions MUST NOT reset known baselines or become measured zero. These accounting increments are not historical observations.
- `provider-response` MUST classify structured provider counters. It and `runner-transcript` are verified evidence for deduplication/rollups. Unknown pricing or metadata MUST NOT discard known token counters. A transport failure with no counters stays unavailable.
- The shared LLM layer MUST record each actual provider/CLI attempt, successful or failed, including all tool rounds. Run execution context supplies run/flow/stage attribution. A reserved request id identifies a stateless request; it MUST NOT be presented as a provider-native conversation id. Retrying the same persistence write MUST NOT duplicate a receipt.
- Unsupported sources, unpriced models and missing historical identity MUST appear as explicit capture gaps. Historical helper usage without a recorded identity remains historical step evidence; no native conversation id is invented. Out-of-run helper calls MUST return their receipt with null run/flow ownership. They have no canonical run storage destination; durable out-of-run retention is an explicit capture gap. They MUST NOT be charged to an unrelated run.
- Offline backfill MUST default to dry-run, refuse live-gateway writes and preserve unrelated fields, verdicts, learning content and audit/transcript bytes. Repeated application MUST be idempotent. Report failures, unresolved identities and remaining capture gaps.

### Public surface

`RunnerSessionUsage`, optional `Run.sessionUsage` and optional `AgentContext.usage` belong to `@farmslot/protocol`. Existing run RPCs serialize them. Shared gateway session/LLM accounting and reporting are the consumers; both clients and harnesses inherit the same rows. Optional fields preserve older data compatibility. No new RPC, node method or project-specific accounting hook is introduced.
