# Recipe Runtime Capability Contract v1

> This document is capability/manifest guidance for Recipe Protocol v1 runners. The canonical protocol source of truth is [Recipe Protocol v1](recipe-protocol-v1.md).
> It also specifies fleet slot recovery and its release/readiness boundary under ADR-042/054.
> This document defines the runtime seam between Farmslot, project runners, and
> skills. It is the contract that keeps the base harness portable while still
> allowing projects such as Example App to expose high-leverage custom actions.

## Boundary summary

| Layer                     | Owns                                                                                                | Must not own                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Farmslot protocol         | Recipe schema, action manifest schema, official action names, trace/summary/artifact package shape. | Product concepts such as wallets, Perps, app routes, fixture secrets, selectors.            |
| `@farmslot/recipe-runner` | Graph execution, core adapters, official `ui.*` adapter host, generic runtime capability helpers.   | Project-specific target discovery, account setup, domain assertions.                        |
| Base runtime helpers      | CDP sessions, web page UI driver, browser-extension target helpers, React Native bridge contract.   | Example App extension IDs, Example App profile seeding, Perps controller calls.             |
| Project runner            | Composes base helpers with app-specific target providers and custom actions.                        | A second recipe schema or graph executor.                                                   |
| Skill                     | Resolves/installs/runs the runner and reads manifests.                                              | Harness runtime implementation.                                                             |
| Fleet lifecycle           | Slot ownership, idle checkout, fixture synchronization and recovery outcomes.                       | Product fixture values, resource-policy overrides, or independent client eligibility rules. |

## Capability families

### Core/headless

Base package: `createStandardCoreAdapters()`

Actions: `command`, `wait`, `assert_file`, `assert_json`, `assert_exit_code`,
`assert_output`, `state_read`, `watch_logs`, `index_artifacts`, `call`, `switch`, `manual`, `end`.

Use for backend services, CLI projects, static checks, and artifact-only proof.

### UI

Base package: `createStandardUiAdapters({ transport })`

Actions: `ui.navigate`, `ui.press`, `ui.key_press`, `ui.set_input`,
`ui.scroll`, `ui.scroll_to`, `ui.swipe`, `ui.pan`, `ui.drag`, `ui.long_press`, `ui.wait_for`,
`ui.screenshot`, plus app-level helpers such as `app.status`, `app.lifecycle`,
`app.hud`, and `app.trace` when the platform can expose them.

Farmslot owns the action semantics and, for common platform families, the
transport implementation. A runner should first compose a base Farmslot transport
(`createCdpWebUiTransport`, `createReactNativeCdpBridgeUiTransport`, etc.) and
supply only the runtime binding: page/target selection, CDP port, bridge
command/eval hooks, screenshot destination, and launch policy. A runner should
implement custom `ui.*` transport methods only when the platform family is not
yet covered by Farmslot. Transport results are treated as node output by default;
graph control requires an explicit `{ control: ... }` wrapper.

### Scrolling: `ui.scroll_to` vs `ui.scroll`

Pick the action by the claim:

| Claim                                     | Action         | Inputs                                                                                                                                                 |
| ----------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "this element is reviewable on screen"    | `ui.scroll_to` | `surface_test_id`, `target_test_id`, optional `visibility_anchor_test_id`, `align`, `viewport_policy` (`hud_safe` default), `verify_visible`, `settle` |
| "the list moves by / to this many pixels" | `ui.scroll`    | either `offset_x`/`offset_y` (absolute position) or `delta_x`/`delta_y` (relative movement), never both                                                |

`ui.scroll_to` runs one algorithm in the harness for every provider: measure the
surface, target, optional anchor, and HUD/overlay occlusion; do nothing when the
proof element already rests in the safe viewport (`alreadyVisible: true`); otherwise
move the surface once, wait until consecutive measurements match, and verify the
final bounds. It never retries. The `visibility_anchor_test_id` positions and
verifies a flattened Text target that has no box of its own; the target itself must
still be present, so the anchor never stands in for a missing target.

Providers implement `UiActionTransport.withScrollSession(request, node, context, use)`:
open or reuse the backend session, hand `use` a session exposing `measure()` (rects
in window coordinates, like DOM `getBoundingClientRect` or React Native
`measureInWindow`) and `scrollTo(offset)` (absolute), and release the device lock
before resolving. `createCdpWebUiTransport` implements it; a transport without it
fails closed with `SCROLL_UNSUPPORTED`. A React Native provider can back it with the
app bridge it already has: `measureInWindow` for the surface, target, anchor, and HUD
rects, the content container's position relative to the surface for the current
offset, and `scrollTo({ x, y })` for the move. The target must already be mounted; a
virtualized row outside the render window fails `SCROLL_TARGET_MISSING` rather than
being searched for.

Under `hud_safe`, an occlusion spanning at least half of one viewport axis is a bar;
when it spans both, the fuller axis decides. Wide bars (the recipe HUD) trim the top or
bottom edge, tall bars (side panels) the left or right edge, and smaller cards only
block the elements they cover.

Settlement compares consecutive measurements `interval_ms` apart. Layout that
oscillates with a period matching that interval can look settled; raise
`stable_samples` or change `interval_ms` when a surface animates periodically.

Visibility is stricter than a bridge's "intersects the window" check: the proof
element must rest fully inside the safe viewport, or cover it when it is taller.

Migration: `delta_y` always means relative movement. Adapters that forwarded
`delta_y` as an absolute offset (for example to a `scrollTo({ y })` bridge) must read
`offset_y` for that and move by `delta_y` from the current offset.

Authoritative evidence is the node's trace output (`UiScrollToObservation` in
`@farmslot/recipe-runner`). A screenshot or Fiber presence alone does not prove the
target was reviewable. A package from a `--stop-after-node` run validates with an
`artifact_package.partial_run` warning, and gateway QA refuses it as proof.

Contract failures are `harness` failures with a stable `error_code` and the
geometry observed at failure in `error_details`: `SCROLL_SURFACE_MISSING`,
`SCROLL_TARGET_MISSING`, `SCROLL_TARGET_NOT_MEASURABLE`, `SCROLL_SESSION_CONFLICT`,
`SCROLL_SETTLEMENT_TIMEOUT`, `SCROLL_TARGET_NOT_VISIBLE`, `SCROLL_UNSUPPORTED`.

Prove one scroll node before composing a larger flow: run the canonical recipe with
`--stop-after-node <node-id>` (`stopAfterNode` on `RecipeRunRequest`). The runner
executes the graph through that node, then the declared `workflow.teardown`, with no
edge rewrites or probe parameters. A plan pass is schema confidence only, not runtime proof:
it never exercises the selected scroll backend.

### HUD / overlay visual proof

`app.hud` is the UI-class capability for reviewer-facing overlays during live
playback and proof-window recording. For UI-capable runners it is a first-class
progress loop, not a task-local convenience action. Farmslot defines the
semantics: display run status/progress plus one human intent by default, without
changing app state. Flow/domain, phase, node id, action name, proof target, and
record policy are trace/debug metadata, not default HUD copy. Platform transports
decide only how to render it: DOM overlay for web/extension, React Native
injected overlay/bridge command for RN, native test-host overlay for native apps,
or unsupported for headless projects.

HUD rendering is project-configurable. The base harness may provide defaults,
but each runner owns its display policy: overlay bar, docked bottom bar with
reserved app space, card, top/bottom/corner placement, title visibility, debug
metadata visibility, width, and detail-line budget. The project must not fork the action semantics to change presentation.

HUD intent contract:

- `intent` is the agent-to-human explanation of the current goal. Write it as a short verb phrase or sentence a reviewer can understand without knowing the recipe schema.
- `intent` must not be an action name, domain name, node id, selector, test id, implementation primitive, or generic label such as `ui`, `wallet`, `perps`, `setup`, or `run`.
- `flow`/`domain` describe organization for trace/debug only; they are hidden by default.
- `detail` is optional supporting context for trace/review metadata; runners hide it from the default HUD unless `display.showDetail: true` is explicitly configured.

Default display rules:

- show the current intent as the main line, with progress as small muted text and no status badge: `Open a small ETH long position` `12/19`;
- keep the default HUD to the current intent plus one discreet line for the step that just finished (`✓ intent`, or `✗ intent` in red); runners may internally retain parent/child flow context for trace/debug views;
- show any other secondary HUD line only for explicit detail/debug display or failure/error information;
- hide `flow`, `domain`, node id, action name, and proof target unless
  `display.showDebug` is enabled.

A runner that advertises HUD/overlay must:

- include `app.hud` in the action manifest and register the official UI adapter;
- let the base harness publish automatic `running`, `pass`, `fail`, and
  `complete` HUD updates for graph nodes;
- reserve explicit recipe `app.hud` nodes for extra reviewer annotations;
- fail validation if the advertised HUD transport cannot render, rather than
  silently dropping reviewer feedback;
- ensure overlays do not cover the visual claim, or emit a paired raw artifact;
- keep overlay injection in the runner/harness layer, not in skill docs or
  product-domain actions.

### CDP / web

Base package exports:

- `CdpSession`
- `CdpWebPage`
- `jsonGet`
- `retryJsonGet`
- `selectCdpTarget`
- `selectorForUiInput`
- `createCdpWebUiTransport`

Use for any browser or WebView-like surface that can be controlled through
Chrome DevTools Protocol. The base driver covers generic page operations:
navigate, evaluate, click, fill, scroll, wait, screenshot, and safe artifact
paths.

A web project should only implement target selection and launch policy, then
compose the base transport:

```ts
createStandardUiAdapters({
  transport: createCdpWebUiTransport({
    async getPage(context) {
      return connectToTheProjectPage(context);
    },
  }),
});
```

### Browser extension

Base package exports:

- `selectBrowserExtensionPageTarget`
- `extensionIdFromTarget`
- `openBrowserExtensionPage`

Use for Chrome extension style projects. Farmslot provides generic target
selection and extension-origin derivation. The project runner owns build/profile
launch policy and domain actions.

For Example App this means generic browser-extension mechanics stay in Farmslot,
while wallet fixture seeding, unlock semantics, background API calls, Perps
state, and Example App selectors stay in the Example App runner.

### React Native / cross-platform app bridge

Base package exports:

- `ReactNativeBridge`
- `ReactNativeBridgeCommand`
- `createReactNativeBridgeUiTransport`

Use for React Native apps on iOS and Android. Farmslot defines the command
contract and maps official `ui.*` actions to bridge commands. A project supplies
the bridge transport: Hermes/CDP, Metro debugger, Detox, Maestro, native test
host, or a project-local app-control service.

The generic bridge commands are:

| Command      | Purpose                                                                                                                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `navigate`   | Move to route/screen/view.                                                                                                                |
| `press`      | Press visible selector/testID/text.                                                                                                       |
| `setInput`   | Set text through a supported input path.                                                                                                  |
| `scroll`     | Raw scroll movement: `offset_y` absolute or `delta_y` relative. Legacy `scroll_into_view` stays accepted; new recipes use `ui.scroll_to`. |
| `waitFor`    | Wait for visible selector/text/condition.                                                                                                 |
| `screenshot` | Capture device/simulator evidence when implemented.                                                                                       |

The bridge must drive supported app/user or test-host paths. It must not mutate
React/Redux/MobX state to fabricate proof.

## Run resource posture

Runtime capability leases say who owns a provider. The **resource posture**
(ADR-054) says which providers should be live at the run's current lifecycle
boundary. The Gateway owns it. Recipes, runners, skills, and clients read it and
never resolve it themselves, and never stop a provider with their own shell
command — every change goes through the capability provider's declared release
action.

### The four postures

| Posture         | Intent                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------- |
| `active`        | Keep only the capabilities the current proof plan requires acquired and healthy.                  |
| `operator-wait` | Apply the effective retention policy while the run waits for an operator or CI.                   |
| `parked`        | Delegate to machine parking for this one run: stop worker and manifest resources, keep workspace. |
| `terminal`      | Stop every run- and family-owned capability in dependency order, bypassing keep-warm.             |

Preparing a validation or a recipe rerun is not a fifth posture. It is `active`
with the validation's proof plan re-applied: the Gateway reacquires the selected
proof requirements and passes their health checks before the action starts.

### The four gate choices

A human-gate decision carries one operator choice, which resolves to a posture
plus a proof plan.

| Choice                | Resolves to                                                        |
| --------------------- | ------------------------------------------------------------------ |
| `keep-for-validation` | `active` with the validation proof plan                            |
| `minimize`            | `operator-wait` with expensive providers released, worker retained |
| `free-slot`           | `parked`; a typed rejection until the run is park-eligible         |
| `project-default`     | Whatever the lower precedence levels resolve to                    |

### Release parks and terminal cleanup

A cancelled run whose worker was dispatched retains its slot for replay until another run requests that slot; a run cancelled before dispatch releases it (ADR-054, 2026-11-24 amendment). On an
explicit request, or find-slot with no free eligible slot, the gateway MUST perform the
existing owned cleanup, confirm it, and free ownership before the requester claims it.
A pending request alone is not occupancy. Foreign ownership, successor reservations and
in-flight release fences MUST retain their guards; failed cleanup MUST NOT grant readiness.
Reclamation MUST preserve the checkout, cancelled record and evidence. The gateway MUST
persist the read-only `Run.slotReclaimed` result before freeing ownership; later replay of
that cancelled run MUST refuse with the slot and requesting run identity. Cancel alone
MUST NOT mark the slot reclaimed.

A cancelled hold also ends without a request once it expires or its pull request merged, and a
failed workspace recovery is retried, but only when a fresh inspection proves the checkout keeps
no unmerged commit or local change (ADR-054, 2026-12-19 amendment).

- A successful release-mode machine park, including `free-slot`, MUST release the
  run's slot occupancy and capability leases. Monitor and CI-watch runs MUST pause
  their engine; publication-gate runs retain their pending gate status.
- Before freeing occupancy, parking MUST confirm worker/provider shutdown,
  preserve the clean branch and recorded head, and detach its workspace through
  the existing guarded path. A dirty tree, changed owner, unknown process or failed
  cleanup MUST produce a refusal or partial park, never a free slot.
- Orchestration-only pauses MUST retain slot occupancy, worker and leases.
- Release parks MUST bypass provider keep-warm. Restore MUST reclaim an eligible
  slot, reattach the preserved branch and reacquire the recorded capability plan
  before resuming. A new slot occupant MUST remain untouched.
- Terminal cleanup MUST release only the selected run's capabilities through the
  registry's provider/process ownership checks. An unrelated workspace blocker
  MUST NOT defer every capability. A foreign lease or unverifiable provider
  identity MUST remain protected and report its reason.
- Runs reaching `done`, `cancelled` or `failed` MUST also stop their owned worker
  and configured slot runtimes through existing shutdown hooks, including dev
  servers, Metro, browser helpers and the configured simulator. An absent or
  unknown resource-watch status MUST NOT skip shutdown. Successful CI completion
  without a successor MUST perform cleanup even when no step deferred a release.
- COMPLETE or FINALIZE prerequisite and publish-package refusals MUST retain the
  existing worker, slot, checkout and leases for in-place recovery under ADR-065.
  A missing delivered result or failed result-decision write MUST NOT trigger
  automatic terminal cleanup. Re-entry MUST preserve the retained failure until
  supported replay or an explicit operator close/discard settles it. Cancel and
  archive MUST keep their existing ownership and confirmed-cleanup guards.
  Retained refusals MUST remain active owners of node-support fixture references.
- A live stacked child, fix round, foreign owner, successor reservation or foreign
  capability lease MUST prevent teardown of its resources. Shutdown MUST recheck
  the expected owner, slot epoch and replay generation before each resource.
  Failed shutdown MUST be recorded and MUST NOT publish the slot ready. Terminal
  visibility MUST NOT wait for cleanup. Cancel MUST preserve its checkout,
  evidence and replay hold while stopping the runtime. Non-terminal gate and
  CI-watch holds retain their existing resource policy.
- Node-support activation MUST retain every bundle selected by any slot,
  including disabled slots, and every bundle referenced by a non-archived run,
  regardless of run status. Active slot fixture files and symlink targets count as
  references even when they still use a previous selection. Once observed, their
  bundles MUST remain until the owning run ends, including after fixture refresh.
  One-shot activations MUST include persisted run ownership; an absent record
  MUST NOT release another caller's active references. Durable archive receipts
  release archived owners. A complete inventory from the journal's owning run
  store MAY release deleted owners; another store's absence MUST NOT do so.
  Durable start/end generations MUST bracket inventory capture and survive
  process restarts. A releasing inventory MUST start after the last active
  observation finishes, including when producer captures overlap. It MUST prune other
  completed bundle directories.
  Publication, verification, selection and pruning MUST serialize on the execution
  node. Unknown selection state MUST refuse pruning; staging directories, active
  publishers and paths outside the bundle root MUST remain untouched.
  Read-only and unconvertible historical run records MUST NOT count as live owners.
  An unreadable run inventory MUST disable pruning and journal release without
  blocking verified bundle delivery or review execution.
  Cached read-only consumers MUST retain their bundle without changing any slot
  selection, and executing readers MUST prevent pruning until they exit.
  Device shutdown MUST share the registry acquisition lock and check device
  ownership across slots on the machine. A re-targeted foreign device lease MUST
  remain protected. Runtime cleanup MUST use the shared confirmed shutdown path,
  including skipped-hook and post-shutdown health checks, without deleting replay
  storage.
- A deferred terminal workspace cleanup MUST keep a durable cleanup identity and
  slot epoch. Reconciliation MUST recheck it through the same cleanup owner and
  use a conditional release. A live owner, changed epoch, unknown identity or
  in-flight teardown MUST prevent reclamation. An occupied hold whose run has no live,
  archived or quarantined record MAY be reset to ready only after a fresh census finds no
  live pane or process in the checkout beyond tmux and declared slot resources, by a
  conditional write bound to the inspected epoch, owner and reason. Unreadable census
  evidence keeps the hold. Every reclaimed stale hold MUST be logged as a
  `slot.stale-hold-reclaimed` record. A hold that names no run MUST be left alone. Archive MUST NOT erase authority
  for terminal capability recovery. A hold whose runtime shutdown was not
  confirmed (`cleanup_stop_unconfirmed`) is recorded once and is not rechecked:
  an operator release clears it, and slot cleanup reruns the stop.

The public methods and request formats are unchanged. Clients and harnesses read
existing slot, lease, park and cleanup outcomes; no new execution path is exposed.

### Precedence

The effective policy resolves in this order, and the winning level is recorded on
every decision as its policy source:

1. **`gate-choice`** — the operator's choice for the current wait.
2. **`run-dispatch`** — the run's `waitPolicy`, copied from backlog dispatch
   settings at creation, so a batch or overnight dispatch presets every wait.
3. **`project-default`** — `runtime_capabilities.posture.defaults` and a
   provider's own `retention` map in `project.json`; the provider overrides the
   project default.
4. **`framework-default`** — retain what keeps the current operator action
   usable, release expensive unneeded providers at durable waits, stop every
   run-owned provider at terminal.

A client cannot widen an operator choice or invent its own cleanup policy.
Projects configure retention only for `operator-wait` and `terminal`: `active` is
derived from the proof plan and `parked` delegates to machine parking, and
`terminal` accepts only `stop`.

```json
{
  "runtime_capabilities": {
    "posture": { "defaults": { "operator-wait": "warm", "terminal": "stop" } },
    "providers": {
      "browser-cdp": {
        "keep_warm_ms": 600000,
        "retention": { "operator-wait": "warm", "terminal": "stop" }
      },
      "companion-metro": { "retention": { "operator-wait": "stop", "terminal": "stop" } }
    }
  }
}
```

### Bounded shared claims and recorded proof admission

Proposed under ADR-054's 2026-11-05 amendment. The existing runtime capability
registry remains the sole lease and queue authority.

A resource claim MAY declare `capacity`, a positive safe integer, only with
`access: "shared"`. Omission means unlimited sharing. `scope` keeps its existing
slot, machine and fleet meanings. A shared external quota uses `fleet` so all
nodes served by the gateway contend for the same resource ID.

```json
{
  "id": "shared-testnet",
  "kind": "service",
  "access": "shared",
  "scope": "fleet",
  "capacity": 2
}
```

Capacity MUST be copied into each acquired or queued lease's claims. Count each
holding lease once per claim ID, including acquiring reservations, acquired and
releasing leases, warm holders and unresolved cleanup. Queued leases hold no
capacity. Idempotent acquisition of an existing lease consumes no extra permit.
The applicable limit is the minimum declared by the request and its participating
holders; removing or increasing a declaration cannot evade a stricter live holder.
Existing exclusive and unbounded shared behavior MUST remain unchanged.

Acquisition and FIFO reservation MUST share one conflict policy. On release,
reserve only available permits and preserve queue order. New reservations count
before another grant can occur. A cancelled waiter frees no permit and MUST NOT
wake a second proof into occupied capacity. Restart MUST retain claim limits,
queue order and ownership. Bounded shared proof permits MAY queue family siblings
whose commands can release independently; exclusive-family and self-deadlock
protections retain their existing behavior.

`recipe.recordingCapability` MAY name one declared provider. The hosted project
`recipe run` and `recipe call` commands MUST acquire it for `--record-video=full-run`
before invoking recipe fixture setup or execution. A scoped conflict waits for
an owned capability lifecycle notification on the existing gateway connection,
then retries acquisition. No timer, model inference, provider boot for a queued
proof, or separate quota service is permitted.

Managed commands MUST obtain their owner from the existing
`RECIPE_TASK_DIR/inputs/runtime-capability-catalog.json`. Validate version, project,
slot and owner; reject an incompatible explicit `--run`. Direct allocated
recordings MUST supply `--run` and the selected slot. The existing acquire RPC
rechecks the active run, project and current slot allocation on every acquisition.
The client also reads `run.get` before acquisition retries and fixture execution.
This metadata grants no authority.

Each command MUST use a fresh `invocationId`, stable across its acquisition retries.
The gateway accepts it only for the configured recording capability. These leases
carry server-derived `purpose: "recording"` and their own `proofRequirement` for
audit. They MUST NOT enter the persistent run resource plan or cause a later run
restore to acquire a permit during coding. Separate invocations, including those
on one run, consume separate permits and retain independent queue places.

The catalog list MUST acknowledge its `recordingCapability` before the client
uses invocation-scoped acquire or release. An older or mismatched gateway is
refused before mutation. Invocation identity narrows ownership; it grants none.
The command MUST release only its invocation's lease or queue place when it
succeeds, fails or is cancelled, including an acquisition whose reply was lost.
It MUST NOT adopt or release another invocation's existing lease. Abort execution
when its own held lease or gateway connection is lost. Report cleanup failure
without hiding the execution failure. Existing owner cleanup and recovery handle
unconfirmed releases. Its requirement remains auditable on the released lease. Explicit run-scoped
posture and resource controls retain their existing authority.

Preview, list, describe and explicit recording-off commands MUST NOT acquire this
capability. Projects without the declaration MUST add no gateway traffic.

#### Public surface

- `@farmslot/protocol`: optional `RuntimeCapabilityResourceClaim.capacity`,
  `RuntimeCapabilityLeaseClaim.capacity` and `ProjectRecipeConfig.recordingCapability`.
  `RuntimeCapabilityAcquireParams.invocationId` and
  `RuntimeCapabilityReleaseParams.invocationId` identify command-owned leases;
  `RuntimeCapabilityLease` carries `invocationId`, `purpose` and its requirement.
  `RuntimeCapabilityListResult.recordingCapability` acknowledges this contract.
  The gateway registry, CLI, configuration parser and project recipe host consume them.
- `@farmslot/slot-config`: `RawProjectJson` accepts and validates the claim limit
  and recording provider reference. Consumers are gateway and task initialization.
- `@farmslot/recipe-cli/harness`: `ResolvedProjectBinding.recordingCapability`
  carries the selected pack declaration to the Farmslot CLI. Harness adapters
  retain their own execution and capture behavior. `ProjectRecipeHost.abort` cancels
  the command signal used by inherited setup helpers and provider cleanup. The
  hosted CLI propagates permit loss through this method before releasing its permit.
- `farmslot recipe run/call --run <runId>` names a direct recording's owner.
  Terminal recorded proofs are the initial consumer. Existing runtime capability
  acquire, release and lifecycle RPCs supply all admission and cleanup operations.

These additions use minor versioning. Deploy the gateway and CLI before the pack;
refresh or repin existing frozen tasks through supported operations. Do not
silently mutate retained task inputs or adopt another run's resources. Drain
recorded commands before changing provider configuration or capacity, preserving
the existing provider-provenance cleanup guard.

### Host-pressure admission

Refusing an acquire because the host is loaded is **opt-in per project and off by
default**. With no `host_pressure_admission` block, a medium- or high-cost acquire
on a machine at critical pressure goes through, and the pressure snapshot is
carried on the granted lease with `enforced: false` — visible on
`runtime.capability.status` as `pressure`, and never a refusal. That keeps a busy
operator machine usable while still telling anyone reading the lease why the
machine is slow.

- **`mode: "off"`** (the default) — report, never enforce.
- **`mode: "refuse"`** — refuse a medium/high-cost acquire at critical pressure.
- **`mode: "queue"`** — refuse and park the caller in the pressure queue, whether
  or not the acquire passed `queueOnPressure`.

Low-cost capabilities are admissible in every mode, and machine unavailability
(offline, no health metrics) is refused in every mode — that is an availability
check, not a pressure gate.

The critical band a project enforces on is tunable; the warn band and thermal
pressure are not. Defaults: 1.5x cores, 90% CPU, 90% memory, 95% disk. Only the
admission path sees these overrides — fleet charts and
`resource.pressure.snapshot` keep the shared defaults, because they describe the
machine for every project on it.

```json
{
  "runtime_capabilities": {
    "host_pressure_admission": {
      "mode": "refuse",
      "load1_critical_multiplier": 2.5,
      "cpu_critical_percent": 95
    },
    "providers": {}
  }
}
```

`FARMSLOT_HOST_PRESSURE_ADMISSION=off|refuse|queue` on the gateway process
overrides the project mode for every project on that stack, for operators who
want one behaviour on one machine without editing project config. Thresholds stay
project-owned. An unrecognized value fails the acquire loudly rather than falling
back to a mode nobody chose. The dispatch-side sustained-pressure gate is a
separate, also-default-off switch: `dispatch.pressureAdmission.setEnabled`, with
`FARMSLOT_DISPATCH_PRESSURE_ADMISSION=off|refuse` overriding it per gateway
process.

Automatic slot placement uses the latest live sampled CPU idle percentage,
`100 - cpuPercent`, even when dispatch pressure refusal is off. It skips machines
with idle below 15%. Gateway setting
`FARMSLOT_AUTOMATIC_CPU_IDLE_MIN_PERCENT_BY_MACHINE` is a JSON map, for example
`{"machine-a": 10, "machine-b": 20}`. Values must be numbers in [0, 100]; omitted
machines use 15. Invalid configuration refuses gateway startup. Load average
remains diagnostic and does not decide automatic placement.

Eligible machines retain red-headroom priority, then rank by higher idle before
branch or CDP preference. Unknown or stale CPU samples fall back to existing slot
ranking after machines with current samples. FIND_SLOT records samples and reasons
in `hostLoadSelection` before binding. An explicit `slotId`/`--slot` or a one-slot
`allowedSlots` supplied by the operator bypasses this automatic gate. Internal
recovery or spread narrowing must preserve the original pin intent. The run records a warning in
`selectionReason` when below the minimum. Other dispatch admission checks apply.

A project with `slot_selection.physical_devices: "on-request"` keeps automatic
placement off physical device slots (an `android-device` resource and no
`android-emu` AVD). A run that passes run.create `requiredCapabilities` is placed
by the capability check instead, so a phone that provides them stays eligible.
The same pins bypass the policy. The default `"any"` places on any slot.

### Affected resources

`retention` is policy: it says what the framework should _want_ at a boundary, and
an operator gate choice can override it. `affected_resources` is not policy. It is
a factual claim about what the provider's own actions do, so nothing overrides it
and no boundary changes it.

A provider declares, per slot resource it touches:

- **`resource_id`** — a key of the project's `resources` map.
- **`ownership`** — `capability` (default) means a lease owns the resource, so
  machine parking treats a running resource with no lease as an unowned leak.
  `slot-lifecycle` means prepare or the operator owns it and the capability only
  rides on it, so a running resource with no lease is the normal state.
- **`release_effect`** — `stop` (default) means releasing the provider shuts the
  resource down. `retain` means the release action leaves it running, so parking
  must not stop it either and restore verifies it is still up instead of booting
  a second copy.

Omitting the field means "derive it": every resource named by a resource-kind
action ref, owned by the capability and stopped on release. That is exactly what
machine parking assumed before the field existed, so an unannotated catalog keeps
its current meaning and its current refusals. An **empty array is not the same as
omitting the field** — it is the explicit claim that the provider touches no
watched slot resource, which is what lets a slot-action-only provider be parked
instead of refused with `CAPABILITY_SLOT_ACTION_UNMAPPED`.

Declare the field honestly or not at all. A `retain` on something the release
really does stop makes parking leave a dead resource in the manifest, and restore
will refuse it rather than boot it.

Three rules follow from taking the declaration as fact:

- **Ownership is per claimant.** Every provider that claims `capability` on a
  resource must itself be leased by the run. A lease on some other claimant of
  the same resource — a `slot-lifecycle` one especially — proves nothing about
  the owner and does not stand in for it.
- **Claimants must agree.** Two providers cannot both be right about what a
  release does to one resource, so a resource claimed `retain` by one and `stop`
  by another is refused with `CAPABILITY_CLAIM_CONFLICT` before anything is
  touched, rather than letting one silently win.
- **The hooks must match the claim.** A `stop` claim needs `boot` and `shutdown`
  on its resource, because the park stops it and the restore boots it back. A
  `retain` claim needs neither, which is what makes it usable for a physically
  attached device that has no boot hook, but it does need a `health` hook,
  because restore proves the resource stayed up instead of booting it. A `watch`
  does not substitute: resource polling reports a resource with no health hook
  as `unknown` whatever its watch config says, so restore could never verify it.
  Both are enforced when the project config loads.

```json
{
  "runtime_capabilities": {
    "providers": {
      "sandbox-gateway-ui": {
        "affected_resources": [
          { "resource_id": "dev-server", "ownership": "slot-lifecycle", "release_effect": "retain" }
        ]
      },
      "browser-cdp": {
        "affected_resources": [
          { "resource_id": "browser-cdp", "ownership": "capability", "release_effect": "stop" }
        ]
      },
      "recording": { "affected_resources": [] }
    }
  }
}
```

The field is part of the provider provenance digest, because it changes what a
release does. Adding it to a catalog therefore invalidates that project's live
leases once, on the deploy that adds it.

### Warm is not stopped

Posture status reports two independent things per capability, and they must never
be collapsed into one:

- **desired disposition** — `acquired`, `warm`, or `stopped`: what the Gateway
  intends.
- **observed provider state** — `running`, `stopped`, `unhealthy`,
  `transitioning`, or `unknown`: what it saw.

`warm` gives up ownership but deliberately keeps a healthy provider alive until
an explicit deadline, so a released lease with a live keep-warm provider is
observed `running`. Reacquiring a warm healthy provider reuses it through the
existing health contract; an unhealthy one is cleaned up first. A provider is
reported `stopped` only when the Gateway observed it stop — a failed cleanup
leaves it `unhealthy` or `unknown` with a reason attached, never `stopped`.
The lease stays in `error` and refuses acquires of that capability on its slot
until a cleanup succeeds. An operator release retries it. The Gateway also
retries a release action that could not reach the slot's node
(`cleanupUnreachable`) when that node reconnects. It does not retry a cleanup
that recovery refused, such as an unreadable catalog or changed provenance.

### Runner sessions are not runtime capabilities

Posture never touches a runner session. Session retention, handoff, and resume
stay in the shared runner capability layer, and no posture resolved here stops a
gate-held worker (ADR-038). Stopping a worker belongs to machine parking, which
is what `parked` delegates to and which excludes gate-held runs today. Posture
status may report whether the worker is live; runtime providers never implement
runner resume commands.

### Operator commands

```bash
farmslot resource posture status <runId>
farmslot resource posture preview <runId> --posture operator-wait
farmslot resource posture preview <runId> --choice minimize
farmslot resource posture apply <runId> --choice minimize --operation-id <key>

farmslot resource capability acquire <slotId> <capabilityId> --run <runId> --reason <text>
farmslot resource capability release <slotId> --run <runId> --capability <capabilityId> [--stop]
farmslot resource capability stop-warm <slotId> <capabilityId>
```

`preview` returns exactly what would be acquired, retained, warmed, or stopped
and the declared release effects, before an operator commits. `apply` takes an
`--operation-id` idempotency key: replaying it returns the stored transition
instead of executing again. `stop-warm` is the only way to stop a provider a
released lease is keeping alive — a plain release reports success while the
provider keeps running.

### Reading the machine output

Every command accepts `--json`, and machine mode is also implied whenever stdout
is not a terminal, so a piped or scripted invocation always emits one envelope
and never the human rendering. Where the Gateway's answer lands depends on the
exit code:

| Exit | Envelope                                                                     | Where the RPC result is                        |
| ---- | ---------------------------------------------------------------------------- | ---------------------------------------------- |
| `0`  | `{"status":"ok","exitCode":0,"data":…}`                                      | `data`, unchanged                              |
| `1`  | `{"status":"error","exitCode":1,"error":{code,message,userAction,details?}}` | `error.details`, unchanged; there is no `data` |

`error.details` carries the Gateway's result only for the typed outcomes listed
below. A transport, authentication, or request error has no `details` at all,
because there was no Gateway result to carry.

A non-zero exit is not only a transport failure. The CLI also exits `1` when the
Gateway answered successfully but the operator's request did not take effect, so
a script cannot mistake a refusal for a change:

- a previewed posture the Gateway would reject (`RESOURCE_POSTURE_REJECTED`);
- a transition that ended `rejected`, `failed`, or `partial`
  (`RESOURCE_POSTURE_TRANSITION_INCOMPLETE`);
- a refused acquire (`RUNTIME_CAPABILITY_ACQUIRE_REFUSED`);
- a release whose cleanup failed (`RUNTIME_CAPABILITY_RELEASE_FAILED`);
- a `stop-warm` whose cleanup failed (`RUNTIME_CAPABILITY_STOP_WARM_FAILED`) or
  that was deferred because something still needs the provider
  (`RUNTIME_CAPABILITY_STOP_WARM_DEFERRED`) — deferred means the provider is
  still running.

Read the Gateway result at `.data // .error.details` to handle both.

### What a release does and does not prove

`resource capability release` reports the request and the outcome separately.
`keep-warm requested: no` records the flag that was sent; it is not a claim that
anything stopped. The Gateway skips the release action entirely when another
holder still needs the provider, and that case reports no failure, so a released
lease with no warm deadline is reported as `provider=unknown`. Only
`resource posture status` and `stop-warm` report an observed stop.

## Project runner composition rule

A runner should be mostly composition:

```text
Base core adapters
+ Base UI adapters
+ Base runtime helper transport (CDP/web/RN/extension)
+ Project custom action adapters
= Project runner
```

Custom action namespaces are for domain semantics, not for reimplementing base
controls. For Example App, `example.wallet.*` and `example.trade.*` are valid
custom namespaces; generic names such as `extension.click`, `mobile.scroll`, or
`browser.screenshot` are not.

### Task-specific proof

Acceptance-criteria checks that exist for one ticket or demo do not become base or project capabilities just because a recipe needs them. The reusable layers should expose primitives such as `ui.wait_for`, `ui.screenshot`, `cdp.*`, and domain actions such as `example.trade.assert_positions({ state, market })`. A one-off claim like a specific banner color, copy string, or visual placement belongs in that recipe's task-local validation artifact or evidence narrative unless it is promoted into a broadly reusable action with a neutral schema.

## Shared capability profiles

For multi-platform projects, publish a shared domain interface matrix in addition to executable action manifests. The executable manifest must list only actions the runner can run. The capability profile may also list `partial`, `unsupported`, or `planned` capabilities so agents can understand platform parity and avoid inventing different Mobile/Extension vocabularies.

Use this for domains such as wallet/perps: define the common interface once, then record Mobile and Extension support status per capability. Unsupported capabilities are not callable; they are review/planning signals.

## Recipe discoverability

Action manifests describe atomic runner capabilities. Recipe libraries publish parameterized graphs that compose those actions. Agents discover recipes with `run --list` and `run <id> --describe`, then inspect the action manifest only when no existing recipe fits.

Farmslot owns recipe indexing, `call` execution, validation, nested trace, and artifact mapping. Project and team libraries own domain recipes such as `example.trade.start_state`.

## Manifest discoverability

Every runner manifest should declare:

- one keyed `actions` allowlist;
- strict schemas and copyable examples for every action;
- explicit `execution_capabilities` for every custom action.

The loader derives official/custom identity from the protocol registry and source
identity from resolution provenance. Agents should use runner discovery instead
of guessing actions.

## Injection rule

Injection installs a runner and its target-specific provider code into ignored
checkout paths so the same capability is available on fresh checkouts and
historical commits. Injection does not change ownership boundaries:

- Farmslot runtime helpers remain Farmslot-owned;
- project runners remain project-owned;
- skills remain resolver/install/run UX.

## Fleet slot recovery

The original contract shipped in PR #1490 under Amendment 1 and PR #1515 under Amendment 2. Status: Accepted local-work amendment under [ADR-042 Amendment 3](../adr/042-slot-tracking-branches.md#amendment-3-park-before-reset-2026-11-13). Existing ownership, source, resource and readiness requirements remain authoritative.

### Workspace evidence and shared model

Add optional gateway-owned `SlotStatus.workspace`, persisted in the existing slot row where recovery state is needed. Workspace evidence names observation time, epoch, branch/HEAD, local default-ref SHA/fetch time, observed remote-default SHA/time, publication state, dirty/unpublished counts and a dirty-work fingerprint. Name the project default branch in behind labels. Count behind local `origin/<default>` and label its fetch time; show remote-advanced when the observed remote SHA differs or is absent locally. An unavailable local reference or count is unknown, never zero. Include verified PR identity/state when used to establish publication. Expose current run, cleanup owner, handoff reservation and typed hold kind/reason separately; the latest historical run is never the owner. Missing, unreadable or expired evidence is unknown.

Publication states are `baseline`, `merged`, `pushed`, `unpushed`, `unknown`. Baseline equals the observed remote default; merged work is fully contained, patch-equivalent, or covered by a verified merged PR into that default. Pushed means the actual HEAD is reachable from a verified publication ref, including a fork. Unpushed requires positive evidence of local unpublished commits. Dirty work is a separate warning. Neither deleted upstreams nor stale local refs prove publication. Even the default/tracking branch must be inspected for local commits and dirt.

Fleet status reads never fetch or write refs, index, checkout, task inputs or fixture selection. Use local evidence plus cached read-only network evidence; network probes run only for idle candidates, use existing request caching and a five-second probe timeout, with at most one in-flight inspection per slot and one default-ref query per repository per refresh. Cache results by HEAD and observed default SHA, with timestamps; no browser/GitHub poller per client. A cache miss or failed probe stays unknown. The mutation path inspects current work inside its fence. Publication uncertainty requires conservative parking when local Git work can be captured; it is not permission to discard. All reset callers share the park-before-reset rule below. A deleted upstream or default-branch name never proves publication or ownership.

`@farmslot/protocol` provides one pure recovery eligibility predicate for the gateway's fresh recheck and `FleetRefreshViewModel` in `@farmslot/review-dispatch`. The model owns both clients' labels, logical filters, target set/count, confirmations, RPC parameters and progress. Move browser fleet-refresh logic into it and remove duplicate eligibility/substring-based force decisions for this action. `fleet.prSummary` becomes a thin projection of the same workspace evidence, not a second lookup or release authority.

### Recovery ownership and confirmation

Bulk targets only enabled, online, non-manual `ready` slots with no worker, current/cleanup owner, handoff, occupancy or protected hold with readable local work that can be durably parked when needed. Recheck before each start. Held/occupied rows are excluded from bulk. A single-slot action may release an ordinary terminal owner only through existing owner guards. Active workers/runs, publication gates, run-gate/machine park records, retained-result or refused-completion holds, deferred cleanup, occupancy and manual slots refuse with their required existing action. Cancelled replay holds reuse the existing owner-bound cancelled-hold release UI; this action does not discard them implicitly. A project's opt-in scheduled refresh (`auto_recycle.refresh`) uses this same bulk path and targets only clean slots whose commits are all merged.

Extend `SlotRefreshParams` and each `FleetRefreshSlotsParams.slots` entry with optional `release: true` and `expectedWorkspace`. Identity includes epoch, explicit current/cleanup/handoff owners or null, branch, HEAD, dirty-work fingerprint and recovery ID or null. The gateway fingerprint covers staged, unstaged and relevant untracked paths/content, using existing scaffolding exclusions. Expose only hashes/counts, never file contents. Check owner/epoch/recovery identity atomically when acquiring the release fence and again before mutation. Capture current branch/HEAD/dirt inside that fence; stale client Git evidence requires fresh capture, not local-work refusal. If work changes before mutation, capture it again or fail safely. Owned phase writes advance verified identity; foreign owner changes refuse.

Every eligible operation that would delete, overwrite, move off or reset local unpublished or dirty work MUST park first. This covers release/force, refresh, archive/close return-to-idle, recovery, automatic find-slot, fresh same-branch prepare and restore. Preserve every threatened head, including a requested or idle branch that will be overwritten. Create and verify immutable `refs/farmslot/parked/<slot>/<run-or-timestamp>/<snapshot-key>` refs through the existing parking owner. Dirty work uses a stash-style commit graph retaining staged/index, unstaged and relevant untracked contents, including modes and symlinks. Apply ADR-037 farm-owned untracked exclusions, never filename guesses. Ignored user files outside the cleanup set remain untouched; anything the operation would remove must first be retained.

Use `ParkedRunCommits` as the one canonical receipt across runs and ownerless work, extended for dirty snapshots and verified checkpoint versus prior-work provenance. Retain the commit list and count, slot/repository, optional run, original branch/HEAD, retained ref/snapshot SHA, kind/version and actual parking time. `SlotParkedCommits` remains only a derived progress summary of this receipt, not a second inventory or writer. Recording prior work on an incoming run never makes it that run's replay checkpoint.

The existing `validation-run-commits` parking owner is the single writer. Persist each canonical receipt as Git metadata beside its immutable snapshot ref, using a companion `refs/farmslot/parked-meta/<slot>/<run-or-timestamp>/<snapshot-key>` ref and one create-only Git ref transaction. The raw slot status row's durable `parked_work` inventory binding stores the namespace and bounded count/latest-ref summary; it is not cleared with `workspace_recovery`. Detailed receipts stay in Git metadata, not full arrays in every fleet row or scans of all runs. Legacy refs are found from their exact run receipt by ID or the slot in the manual key, without whole-run-store scans; unproven legacy association/age remains unknown.

Write order is Git snapshot+receipt refs, run receipt when present, then slot inventory/verified phase in the existing owner/epoch CAS; reset starts only after every required write succeeds. A distinct captured head or dirty snapshot gets a distinct snapshot key covering retained index/worktree state, not just the run ID or original HEAD. Exact retries reuse the persisted key. Failed capture/ref/receipt persistence leaves work intact with a typed reason and existing retry/manual-repair instruction; there is no discard-without-parking escape. A crash after ref creation but before registration leaves the checkout intact; retry or the existing retention pass reconciles orphan per-slot refs. Recheck the dirty fingerprint and threatened refs in the same node-side mutation batch before reset; changed work requires another saved snapshot, never an unchecked reset.

Then proceed without a local-work picker, stale/unpushed/dirty refusal or discard confirmation. `--keep-work` still keeps the current branch/content because it performs no reset; a later archive captures at its own mutation boundary. Git parked-work receipts grant no ownership. Existing machine/run parking, protected holds and explicit protected-owner exemptions retain their authority; never translate automatic local-work preservation into broader `forceReset` or replay-rollback authority.

### One operation through existing RPCs

Release mode composes existing `slot.release` cleanup, shared idle reset and project fixture sync, retaining one release fence/epoch through verification. Acquire the status-row releasing fence and persist the recovery marker in the same CAS, blocking dispatch even on an unowned baseline checkout. No unguarded client-side release-then-refresh chain or intermediate ready state. The baseline path uses existing refresh reset plus fixture sync and skips only worker/browser/recycle teardown. Non-release callers retain their defaults and owner policy but use the same local-work parking rule.

The new fleet action replaces stale-row force groups and the dangerous override in the current refresh UI. Bulk release entries keep safe mode; parkable local work needs no force path. Legacy force options do not gain owner/hold authority. Reuse the existing bulk scheduler, per-machine serialization, global cap, cancellation and `fleet.refresh.*`/request-scoped script events. Keep typed identity, protected-owner, unavailable and failed-phase reasons; parkable local work is no longer a refusal; do not infer permissions from output text. Companion adds a thin progress renderer for the shared state.

Freeze logical displayed slot-ID membership after all current filters, including project, machine and text search. In Command Center that membership is the selected fleet table rows that are still visible; with none selected, or a selection the filters hide, the bulk action is disabled. Use that exact set for the scope/count and request targets. Virtualization does not narrow logical membership; later matching or hidden slots never expand the batch. Skip newly unsafe rows with a reason. Failure/cancellation reports actual per-slot outcomes and does not claim fleet-wide success.

### Completion, failure and retry

Before publishing ready, verify fetched `origin/<default>`, configured default/tracking branch, HEAD equality, no user dirt, released ownership and project fixtures. Fixtures must be `OK` when declared; none declared is typed `not-required`, contributing no fixture-stale penalty rather than pretending files were synced. Persist branch, headSha and fixture comparison result before ready. Branch/fixture stale penalties become zero through canonical scoring; unrelated load/device/CDP/profile/source gates remain.

Persist a per-slot recovery ID, epoch/owners, verified completed phases and failed/interrupted phase. On failure use existing `held`/`occupied` plus `held_reason` and that typed marker. Fleet refresh, orphan reconciliation and restart must preserve the non-dispatchable hold. An interrupted releasing fence may be reclaimed into this failed hold, never directly into ready; legacy fences without a recovery marker keep their existing policy. Other release/refresh paths cannot clear a recovery hold without verification.

The same `slot.refresh` release mode, bound to the held recovery ID and a fresh expected workspace, retries from the last verified phase. Recheck owners and current work, park changed content before proceeding, and do not blindly repeat verified destructive cleanup. Clear the hold only after all completion checks pass. Preserve evidence and show the failed phase. No new RPC, retry daemon, scheduler or job store.

### Automatic safe reuse

The existing automatic-reuse contract shipped under ADR-042 Amendment 2 and
ADR-054 in PR #1515. Its revised local-work clauses below are Accepted under
Amendment 3; protected-owner and admission rules remain Accepted.

Before a stale-work decision, automatic find-slot MUST inspect the selected free
candidate's actual dirt and publication evidence, including default-branch local
commits. A clean baseline, merged or verified-pushed checkout MUST be safely
released/reset before the incoming task is written, then revalidated and claimed.
Use the existing default/tracking branch and owner/epoch fences. A numeric stale
score MUST NOT substitute for work evidence.

Selection MUST continue past a refused or unavailable candidate and preserve its
reason. Park readable dirty/unpublished work rather than asking for a work-preservation
choice. Unknown publication uses conservative parking; unreadable Git or node
state cannot authorize reset. Existing owner/source/resource admission remains
authoritative. If no candidate is reusable and any candidate is unknown or
refused, find-slot MUST refuse with its recorded per-candidate reasons; the
operator may replay find-slot once the evidence returns. Keep the existing `slot_picker` payload/reason enum for non-local-work admission choices; local dirty/unpublished work alone never opens it. This uses existing step inputs and error reporting.
Never clear a held recovery or a protected owner to make a slot eligible. Pinned
slot and skip-prepare/warm selection retain their existing paths. Normal prepare
retains fixture setup responsibility.

Both automatic paths MUST use `slotRecoveryEligibility`, fresh local-work
capture and the parking rule inside the existing fence. A
default-branch name, deleted upstream or legacy release preflight alone MUST NOT
authorize reset. Machine/run parking protects its owner or an ownerless retained workspace; a Git parked-work receipt does not reserve the slot. A
named finished successor is judged on its own work; preserve the parked ref and
align the shared workspace guard with existing owner-bound release.

After `done`, explicit output close or archive, existing owned cleanup MUST
attempt the same safe idle return. Dirty/unpublished work MUST be parked before normalization; unavailable local
evidence or failed parking MUST remain intact with a reported reason. Existing cancelled replay, recoverable
completion, result-decision, successor and provider ownership guards apply.
Archive, including cancelled archive, MUST NOT imply local-work discard permission.
This supersedes the 10-19/10-23 cancelled-archive reset rule under Arthur's new
archive instruction; cancelled delete and explicit owner-bound force release
retain their ownership policy but park threatened local work before reset. Active pinned warm, native or skip-prepare
successors MUST prevent reset. A replay after prepare MUST verify its recorded
branch/HEAD and refuse a changed checkout with "replay from prepare or earlier".
The existing prepare-step outputs retain `checkoutBeforeIdleReturn` with the slot,
branch and settlement HEAD; the dispatch HEAD is not the settlement checkout.
Records, parked refs and
retained evidence MUST survive checkout normalization. Readiness MUST NOT be
published across an unconfirmed reset or a changed owner/epoch.

Proof MUST cover one disposable authenticated run whose only free slot has a
clean merged branch: create, safe recovery, write-task, prepare and dispatch
succeed without a picker decision, then cancel/archive the owned smoke. Include
safe terminal return, dirty/unpublished preservation, failed-first-candidate
fallback, exhausted unknown/refused candidates, an older parked owner beside a
finished successor, deleted publication refs, active pinned successors, changed
checkout replay and ownership/epoch-change refusals. Prove done or output-close
return independently of cancelled archive, and preserve cancelled archive dirt.
The manual-action proof seeds dirty/unpublished work and verifies parking before recovery proceeds.
No product run or model turn is needed.

### Cold runtime on reused slots

Status: Accepted F169/F170 supplement under the lead's frozen #1515 scope, including companion Mobile and Extension pack hooks.

Every fresh worker launch MUST check runtime after reset/fixtures, including
replays and skip-prepare fallback, regardless of the prepare profile's health
phase. Gate only slot-configured, controllable dev-server/browser/device resources
with health and boot hooks. Missing-hook and attached resources retain existing
policy. Retained-worker delivery and nudges do not boot resources.

Probe dev servers before browsers or devices. Healthy resources MUST be reused;
stopped resources use idempotent pack boot hooks followed by a health recheck.
Error/unknown/unavailable observations or boot failures MUST refuse launch with
the reason. Boot after claim under dispatch pressure admission and pass the run
ID for sidecar ownership. Preserve source, owner, successor, device and
cancellation fences. Companion Mobile/Extension hooks use existing harness launch
commands.
The fresh-launch gate uses the declared prepare/build budget, or the normal prepare
preflight budget when undeclared. Other control and acquire callers keep their
existing limits. Automatic selection and settlement recovery skip project
recycle; explicit manual recovery retains its existing project recycle hook. Boot shares the registry ownership fence with acquire and release;
this can serialize resource operations across slots until the boot settles. Capability health polling and release remain read-only.

Fixture expansion MUST preserve captured source bindings. Only remote slots
otherwise prefer the slot pool-env `FARMSLOT_WORKSPACE` to the legacy remote
deployment default for `farmslot_dir`. This deployment root contains `projects/`
directly. Do not read the gateway process env; local slots keep repo-root
resolution. No new RPC, CLI flag, SDK field, provider or pipeline enum. Private
slot-config ships in the matching CLI rollout without public publication.

Before merge, regress boot ordering, healthy reuse, unavailable observations,
boot failure and changed owners. The lead explicitly schedules one disposable
Extension, Mobile and Terminal proof AFTER #1515 lands and source rollout, using
cold configured resources and configured-root reopen. No recurring/scheduled
smoke jobs or further pre-merge canary runs. Preserve existing task pins, workers
and foreign resources; clean only proof-owned runtime.

### Parked work inventory and restore

One `slot.parked` RPC accepts `list` or `restore`, scoped and authorized like slot release. The CLI is `farmslot slot parked list <slot>` and `farmslot slot parked restore <slot> <ref>`. `list` reads verified receipt availability without checkout/ref mutation. `restore` validates membership and snapshot identity in the authorized slot/repository inventory, rechecks normal owner/held/source guards, parks threatened current work, and recovers into a fresh local branch. Return its actual branch/HEAD. Preserve configured posture and add no manual hold; a later dispatch may park/reset it again. Operators reserve slots through existing occupancy. Recover staged, unstaged and untracked contents; do not resume Git merge/rebase automation, a run or worker, or fabricate review/evidence results. Parking/restore never grants remote-write authority. Failures preserve saved and current work under the existing recovery fence.

The inventory has one writer and narrow slot reads. `@farmslot/protocol` owns proposed `SlotParkedParams`, `SlotParkedResult`, `SlotParkedWorkSummary` and the extended canonical `ParkedRunCommits` receipt; SDK transport and CLI consume them. Fleet rows expose only a bounded count/latest-ref summary, not full inventories or whole-run-store scans. The existing shared model supplies Command Center's slot-row line. Unknown/unavailable inventory differs from verified empty. Existing URL view-state rules apply to any persistent choice. No client implements Git or independent policy.

The existing hourly `startRunRetention` owner in `services/gateway/src/methods/run/retention.ts` prunes refs older than `FARMSLOT_PARKED_WORK_RETENTION_DAYS`, default 14, or, for commit-only records, whose retained tip is verifiably reachable from a remote branch. Dirty snapshots age out; reachability of their original HEAD does not qualify. The one exception is a dirty snapshot whose receipt lacks `ignoredVerified` (older captures swept in gitignored files with an untracked parent directory) and that holds nothing else: retention drops it, with prune reason `ignored`, once its original HEAD is published. It must add files only, every one ignored by the `.gitignore` rules of the snapshot and of its base and absent from the base. Such a receipt names no other reset target, so an ignored file it saved only because another branch tracks it or stops ignoring it is dropped too. Current captures save an ignored file only when a reset threatens it, set `ignoredVerified`, and only age out. Use actual parking time, never commit age; unknown legacy timestamps do not authorize age pruning. Protect snapshots required by protected/in-flight operations, verify expected ref identity, update inventory/summary and record truthful prune provenance. Publication uncertainty never proves early-prune eligibility. Legacy entries retain only proven facts, not invented dirty snapshots or age. Existing `<run>/<head>` and `manual-<slot>-<time>/<head>` refs remain listable/restorable through their recorded facts; age pruning requires a real `parkedAt`. A replay that needs a pruned/missing checkpoint MUST refuse with that reason, not silently prepare fresh; prior-work receipts never authorize checkpoint replay.

These additive experimental contracts require matching protocol, gateway, CLI/SDK and client readers before activation. Harnesses inherit parking through prepare/release; no new hook, daemon or job store.

Reproduce the archive branch-loss and keep-work-then-archive incidents plus dirty-release and fresh same-branch refusal, then prove durable run/slot receipts before reset, complete restore and next dispatch. Include default/tracking and linked-worktree heads, index/worktree/untracked content, retries/crash windows, owner/epoch changes, protected holds, unavailable volume/persistence, retention/remote-reachability and legacy gaps. Use real production RPC/CLI paths with temporary Git/remotes, plus create/write-task/prepare/dispatch smoke and cancel/release. Validate the Command Center line via its real update path.

### Acceptance proof

1. Both real fleet renderers show branch, actual owners/holds, publication state and behind-default count, including unknown/error states. Real presses drive actions against the authenticated gateway; screenshots are rendering proof, not a substitute for RPC/slot-row effects.
2. Cover both explicit fleet recovery and automatic safe reuse. An unpinned `run.create` with one free clean merged-branch fixture MUST recover and select it without `engine_no_suitable_slot`; manual fleet recovery remains separately available. Assert the fetched idle HEAD, ownership and normal prepare fixtures through real reads.
3. Bulk includes every safe target in its displayed scope, including search, and excludes hidden/unsafe/held rows. Single-slot cancel leaves work intact. Alter a dirty/untracked file at unchanged HEAD to prove fresh capture before mutation; change ownership/epoch to prove successor protection.
4. Cover primary clones, linked worktrees, squash merges/deleted refs, dirty idle branches, unknown publication, absent fixtures and per-slot progress. Fail fixture sync, age/restart the gateway and prove the slot stays held; retry through the same RPC and verify before ready. Real Git/fixtures and a command/scripted engineering runner suffice; no occupied product slot, model turn or `#dev` bypass.
5. Source-breaking controls must fail the recovery-to-dispatch and failed-recovery guards, followed by exact restoration. Retain one shared model/predicate; do not weaken work-preservation, ownership or pressure admission to pass.

The reusable [recovery recipe](../examples/recipes/farmslot/fleet-slot-recovery.recipe.json) runs authenticated CC selection, native actions and disposable RPC safety checks with independent Git/status/fixture readbacks. Its caller owns the isolated UI fixture and device teardown. Run it against the final frozen source.
