# Runner model preferences

In a runner picker, choose **Other models** to load that runner's catalog. Select
a model name to use it for the current request. Check models and choose **Save
visible models** to change the shortcut list.

Choose **Use selected as default** to save a default for that runner. **Reset to
built-in default** removes the override. Defaults apply to fresh selections and
untouched new Dispatch and Evals forms. Existing runs, restored drafts, explicit
project workflow models, and the current selection are not rewritten by saving
or resetting a default. The default remains selectable even when hidden from
the shortcut list.

Preferences belong to the authenticated principal on the connected gateway.
They are stored below `FARMSLOT_HOME/runner-preferences/`; switching credentials
or gateways does not reuse another principal's preferences. These preference
and catalog RPCs currently require admin access.

Shared project-workflow and PR-rule editors can browse catalogs, but do not apply
or edit personal defaults and shortcut preferences. Their saved configuration is
shared rather than owned by the current operator.

Discovery is a runner capability, queried on the gateway host unless noted:

| Runner   | Source                                                               |
| -------- | -------------------------------------------------------------------- |
| Cursor   | `cursor-agent --list-models`, with a bounded timeout and output size |
| Codex    | `.codex/models_cache.json` under the gateway user's home             |
| Grok     | `.grok/models_cache.json` under the gateway user's home              |
| Pi       | `pi --list-models` on every execution node (see below)               |
| OpenCode | `opencode models` on every execution node (see below)                |
| Claude   | No catalog source declared; the picker reports unsupported           |

Pi and OpenCode have no built-in model list. The gateway runs their listing on
every pool machine, local or remote, through that machine's slot exec path with a
20-second timeout. It does so shortly after startup and while a picker watches the
catalog, and keeps each node's last good listing when a node fails. The picker shows
LiteLLM ("Consensys LiteLLM"), xAI, Anthropic and local (omlx, lmstudio) models,
without Claude 4.x or older or Grok before 4.7, and names the nodes that have a
model when some do not. Dispatch places a Pi or OpenCode model only on a slot whose
node lists it, and Dispatch candidate rows on other nodes show why; a node with no
listing yet is not excluded. Native session pickers list the models of the node the
session runs on, and only the default until that node has listed.

The Cursor catalog uses the gateway host's configured `cursor_path` when present,
otherwise `cursor-agent` from its PATH. Remote slots can use a different binary;
their launch configuration is not changed by browsing this catalog.

Catalogs can differ by installed runner version, account and host. An unavailable
catalog is not an empty list of supported models. **Custom model ID** remains an
escape hatch; launch validation still applies. Discovery never starts a prompt
or parses an interactive terminal session.

The RPCs are `runner.modelCatalog`, `runner.visibleModels.get`, and
`runner.visibleModels.set`. The set call accepts `models`, `defaultModel`, or
both. Omitting a field preserves it; `defaultModel: null` resets only the default.

Evals encodes candidate choices in its URL. Reloading a saved Evals URL restores
those choices rather than replacing them with a newer default. Open `#evals`
without a saved state to start from the current default.

If a preference file is invalid JSON, the gateway reports `INVALID_STATE` instead
of discarding preferences. Back up the affected principal's
`runner-visible-models.json`, then repair it or remove that file to restore the
built-in preferences. Other principals' files do not need to change.

Runner-validation scripts may intentionally pin a model for reproducible transport
checks. Such explicit test selections are not application defaults and do not
change when an operator saves a preference.

## Pi compatible-provider limits

Ollama discovery is optional with shell-inherited `OLLAMA_HOST` or `OLLAMA_BASE_URL`.
Set `FARMSLOT_PI_OLLAMA=1` or `FARMSLOT_PI_OLLAMA_URL` in the execution node's pool
or project environment to require successful discovery for catalog listing.
`FARMSLOT_PI_OLLAMA=0` skips the probe. Router and LiteLLM discovery remain required
when their endpoints are configured.

`FARMSLOT_PI_ROUTER_ID` sets the router provider name, defaulting to `router`.
For example, set it to `localsparks` in the execution node's pool environment to
list models as `localsparks/GLM-5.3-Flash-s12`. Use lowercase letters, digits,
dots, underscores or hyphens, beginning and ending with a letter or digit.
Names reserved for other providers, including `litellm`, `ollama` and `lmstudio`,
are rejected. Keep the `FARMSLOT_PI_ROUTER_*` setting names when renaming the provider.
Terminal workers keep saved `router/<model>` references as authenticated aliases
of the same models. Worker pickers hide those aliases, and existing worker runs
retain their saved model names during replay or restoration.

With the default `router` id, catalogs keep the native `pi --list-models` membership
and order. A renamed router replaces only that router's worker catalog through
discovery; other providers keep their native entries. Native RPC sessions do not
load the worker provider extension. Their pickers and placement checks use the raw
native registry, so a worker-only provider name is not offered there. Configure
that provider in Pi's native registry to use it in a native session.

Discovered model metadata supplies context and output limits. LiteLLM also uses
`/v1/model/info` for limits and reasoning support, with one bounded metadata request
per source rather than per model. When fields are absent,
set `FARMSLOT_PI_ROUTER_CONTEXT`, `FARMSLOT_PI_ROUTER_MAX_TOKENS` and
`FARMSLOT_PI_ROUTER_REASONING` in the execution node's pool environment.
The same suffixes work with `FARMSLOT_PI_LITELLM` and `FARMSLOT_PI_OLLAMA`.
Limits must be positive safe integers; reasoning accepts `true`/`false` or `1`/`0`.
Invalid values refuse configuration rather than reverting to defaults. Only unknown
limits keep the previous 128000-context and 8192-output defaults.

Router models require reasoning for code work and default to reasoning enabled.
The worker's thinking level supplies the provider's reasoning effort. An off or
missing wire effort is refused before the request reaches the router. Provider
registration logs show each model's limits; router request logs and Pi session
entries record the actual effort and requested output budget, without prompts or keys.

Compatible-provider requests must send the requested thinking level mapped through
the model's `thinkingLevelMap`, or the same level when no mapping is declared.
`PI_REASONING_EFFORT_MISMATCH` refuses an undeclared clamp before network delivery.
Every worker model declares text and image input. There is no image admission
check; a provider that cannot accept images reports its own error.

A provider can also cap how many images one request carries (Sparks vLLM refuses
more than its `--vision-max-images`, 50). Before each request the extension replaces
the oldest images over the selected model's cap with a short note; the session
history keeps them all. The cap is, in order:

1. `inputLimits.images.maxPerRequest` declared by the model: in Pi's own catalog
   (for example Anthropic's per-request limits), in a static `models.json` entry,
   or set from the settings below for a discovered model.
2. `maxImages` for the model in its source's `_MODEL_LIMITS`.
3. `FARMSLOT_PI_<SOURCE>_MAX_IMAGES` for every model of the source, e.g.
   `FARMSLOT_PI_ROUTER_MAX_IMAGES=50` for Sparks. It also covers static-only models
   and a source whose discovery failed.

A declared `maxPerMessage` (Pi's Bedrock catalog: 20) is applied per provider
message; consecutive tool results count as one message, as Pi sends them. Over the
request cap, images go in batches of a fifth of the cap, so the trimmed prefix (and
the provider's prompt cache) stays the same until that many more images arrive.
Multi-frame animated images (animated GIF, APNG, and animated WebP) count by their
decoded frame count against both `maxPerMessage` and `maxPerRequest`, and single
animated images exceeding either cap are dropped before count eviction so they do
not displace fitting static images. Video blocks (`video`, `video_url`, `input_video`,
or `video/*` MIME payloads) are stripped when a frame cap is active and count toward
the payload byte cap otherwise. Both terminal workers and native Pi RPC sessions
(`pi --mode rpc`) enforce these context media and byte limits.
Total kept encoded image payload bytes are also capped at 1 MiB by default for all
models (preventing HTTP gateway or provider 413 payload-size rejections even when
under the image count limit), evicting oldest images in the same 20% batch strategy
and dropping any single image larger than the cap before count limits apply. When
neither a model limit nor a provider-specific count cap is configured, requests
also default to at most 4 images (`DEFAULT_MAX_IMAGES = 4`). Override or disable
the global count cap across all providers with `FARMSLOT_PI_MAX_IMAGES` (`0`
disables the default count fallback; a positive value also tightens higher
model/provider caps). When a model declares `inputLimits.maxRequestBytes`,
non-image request content and JSON framing overhead are reserved against it so
serialized requests stay under the provider body limit. Override the byte cap with
`inputLimits.imageBytes` on the model or `FARMSLOT_PI_MAX_IMAGE_BYTES` in the
environment (`0` disables the byte cap).
Transient HTTP `429` responses on model `POST` requests (such as temporary in-flight
vision-concurrency limits) back off with exponential jitter up to 60 seconds per
request (5s initial delay, 30s per-retry ceiling), honoring `Retry-After` /
`retry-after-ms`, failing fast on `x-should-retry: false`, permanent quota/billing
errors, or server retry delays longer than the wait budget. Configure with
`FARMSLOT_PI_429_MAX_WAIT_MS` (`0` disables fetch-level 429 retries),
`FARMSLOT_PI_429_BASE_DELAY_MS`, and `FARMSLOT_PI_429_MAX_DELAY_MS`.
`maxImages` is a cap of its own, not a budget against reported limits.
Each new batch adds a `farmslot-image-cap` entry (dropped and total images, plus
frame/video counts when multi-frame or video blocks are present) to the
session; without a TUI (print or JSON mode) it is also logged to stderr as
`[farmslot-pi] image cap`. A bad `FARMSLOT_PI_MAX_IMAGE_BYTES`, `FARMSLOT_PI_429_*`,
`_MAX_IMAGES`, or any bad `_MODEL_LIMITS` value refuses configuration when the
extension loads, even for a source that is not configured.

For a comparison budget on a shared provider, use `FARMSLOT_PI_LITELLM_MODEL_LIMITS`,
a JSON object keyed by exact model ID, for example:

```json
{ "comparison-model": { "contextWindow": 1048576, "maxTokens": 32768, "reasoning": true } }
```

The same `_MODEL_LIMITS` suffix works for router and Ollama sources. A model-specific
budget caps reported limits; it cannot enlarge them. When metadata is unavailable,
these values supply the missing limits without affecting other models. Reasoning
requests on LiteLLM use the same wire check and session record as router requests.

LiteLLM's `/v1/model/info` supplies token prices and declared thinking levels.
Per-token prices become USD per million tokens for Pi, including reported
context-price tiers. An unreported price stays null; an explicit zero stays free.
Missing cache prices make cost unavailable only when those cache tokens are used.

Pi requires numeric SDK price fields. The extension keeps their nullable provenance
in the existing `farmslot-model-request` journal entry, so accounting never treats
an unpriced SDK placeholder as a quote. Provider-reported charges remain
authoritative. Without a recorded native cost, accounting does not estimate one.
An SDK counter must agree with the used reported token prices. A distinct reasoning-token
rate the SDK cannot bill or an unreported long-cache price leaves it unknown.
The quote validates a recorded counter; it never fills a missing native charge.
An SDK zero without recorded token usage stays unknown; a provider-reported zero
remains an authoritative charge.
Earlier request entries without prices make an unproven zero unknown; existing
nonzero recorded charges and transcripts without extension metadata are preserved.

Reported `reasoning_effort_levels` and per-level support flags populate the thinking
map. Explicitly unsupported levels map to null; unreported extended levels remain
unavailable. No model-name guesses or image detection are used.

Selected Claude terminal effort reaches the runner once across initial launch,
pool dispatch, session reload and interactive refinement. A pool template may
provide its own `{effort}` placeholder; otherwise the launch adapter adds the
flag. An unset or explicit `auto` terminal choice leaves the runner's own
configuration in effect.

New native Codex sessions and turns use `DEFAULT_CODEX_EFFORT` when effort is
unspecified or `auto`. Unspecified terminal effort uses the same default; terminal
`auto` leaves the CLI configuration in control. Explicit supported levels are
preserved. The terminal and native adapters use `resolveCodexReasoningEffort` from
`@farmslot/protocol` to validate the resolved model's supported levels. Native
refusals close the owned process before any turn is sent. Retained sessions keep
their previously recorded effort.

## Runner observability identity

Under [ADR-035](../adr/035-node-support-bundles.md), a terminal worker's installer
and its dependency closure MUST match the gateway deployment by content, relative
path and mode. The code preflight checks the selected immutable support bundle or
the verified service deployment for a source-bound project, before task-source
legacy handling. Missing or changed bytes refuse with
`RUNNER_OBSERVABILITY_BUNDLE_MISMATCH`; they cannot become an unverified pass.

The launch adapter repeats that check at the installer boundary. It computes the
gateway identity once, asynchronously at startup. The execution node reads a fixed
file list in one process. The installer receives those verified bytes directly;
it does not rescan them. The existing node-support manifest hash format is unchanged.

The gateway's identity is the bytes it read at startup, not its live checkout. It writes
them to `<state cache>/runner-observability/<hash>` and checks that copy on every use,
rewriting only a file that is missing or changed. A local slot whose support directory is
the gateway's checkout installs from the copy and runs the Pi auth check and model listing
from it. A node support bundle ships the same start-time bytes for these files without
reading the checkout's. A checkout or pull under the running gateway therefore does not
fail prepare or launch, even one that removes a runner file;
the new bytes take effect at the next gateway start.

Pi MUST NOT fall back from a missing selection to a global node installer. Its
existing required-install boundary remains fatal. The private `install.json`
records `bundleHash`; every Pi launch checks that identity and the actual copied
extension/provider bytes and modes before starting the runner. Source identity
errors remain fatal through other runners' optional hook wrappers too.

### Public surface

No public package, RPC, model admission or provider capability changes. Private
consumers are gateway worker preflight, the shared launch adapter and
`installRunnerObservability` in the installer. Existing scripted command support
uses the generalized private `supportDir` launch option. Native RPC observation
retains its existing source contract. Harnesses inherit these checks through
normal prepare and dispatch, with no new flag or configuration.
