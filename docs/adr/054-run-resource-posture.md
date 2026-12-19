# ADR-054: Run resource posture at lifecycle boundaries

**Status:** Proposed
**Date:** 2026-09-04
**Relates to:** [ADR-013](013-gateway-mediated-orchestration.md), [ADR-015](015-resource-streams.md), [ADR-022](022-slot-lifecycle-simplification.md), [ADR-024](024-run-lanes-and-run-family-model.md), [ADR-037](037-prepare-profiles.md), [ADR-038](038-gate-held-worker-session.md), [ADR-053](053-run-lifecycle-transition-routing.md)

## Goal

A run should hold only the processes it needs for what it is doing right now, and an operator
should be able to see and change that without shell commands. Concretely:

| #   | Operator want                                                            | What it needs                                                                               |
| --- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| 1   | Metro, Webpack, Chrome, simulators stop when a run ends                  | Run-owned processes stopped at terminal, in dependency order, bypassing keep-warm           |
| 2   | A run at a human step stops hogging resources so other work can proceed  | Shed unneeded processes at durable waits; optionally free the slot itself and restore later |
| 3   | Re-run validation on another device, simulator, or platform              | Re-target the validation step to a different device identity                                |
| 4   | Several runs share one scarce device: wait, get notified, claim, release | Fleet-scoped exclusive claim with a wait queue and an availability signal                   |

This ADR decides item 1, item 2 shedding, and the policy/status contract the other items build on.
Items 2 (slot freeing), 3, and 4 are captured as separate backlog items (see **Captured
separately**) so this decision stays small enough to ship.

## Context

Runtime capability leases already exist (`packages/protocol/src/contracts/runtime-capabilities.ts`,
`services/gateway/src/runtime-capabilities/`). They give exclusive/shared policy, dependencies,
`keepWarmMs`, health, cleanup-failure tracking, restart recovery, and a Command Center panel. The
worker acquires capabilities from its proof plan; the Gateway releases them at slot teardown.

Machine pause/restore also exists (`services/gateway/src/machine-parking/service.ts`, with the
per-run `MachineParkRecord` in `packages/protocol/src/contracts/runs.ts`): an operator can pause
runs on a machine in `release` mode, stop the worker plus the running, controllable resources in its
manifest, and later restore the runner session and re-drive the step. Eligibility is limited to
`monitoring` and `ci-watching`, and the run keeps its slot while parked.

What is missing is lifecycle policy between those two ends. A run can wait at a human gate, wait
for CI, or finish validation while Metro, Webpack, Chrome, and a simulator stay live. Nothing
answers three operator questions:

1. Which resources should be live at this point in the run?
2. Which are actually live, warm, stopped, or unhealthy?
3. What will be restarted before validation resumes?

Lease state alone cannot answer the second. A lease in state `released` may still have a live
provider until `keepWarmUntil`, and Command Center renders it as simply released. A fixed
provider deadline cannot express different policy for an operator wait versus final cleanup.

Lifecycle boundaries differ across flows: local-first publication flows keep the worker alive
through the gate and CI watch under ADR-038; some interactive `dev` runs wait inside `MONITOR`;
others reach a later `HUMAN_GATE`. Keying cleanup to a step name would behave inconsistently.

## Decision

### Gateway-owned resource posture

The Gateway owns a run resource posture describing intent at semantic lifecycle boundaries:

| Posture         | Intent                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------- |
| `active`        | Keep only capabilities required by the current proof plan acquired and healthy.                   |
| `operator-wait` | Apply the effective retention policy while the run waits for an operator or CI.                   |
| `parked`        | Delegate to machine parking for this one run: stop worker and manifest resources, keep workspace. |
| `terminal`      | Stop every run- or family-owned runtime capability in dependency order, bypassing keep-warm.      |

Flows map their concrete steps to these postures in the run engine. Clients and project hooks
never infer a posture from raw run status, step names, or slot phases.

`parked` is not a new mechanism. It routes the run into the existing machine-pause release path
with a single-run selector and reports that path's eligibility verdict. Extending eligibility to
gate-held runs is a separate item.

Preparing validation or a recipe rerun is `active` with the validation's proof plan re-applied:
the Gateway reacquires the selected proof requirements and passes provider health checks before
starting the action. It is not a separate posture.

### Desired disposition and observed provider state are separate

For every capability relevant to a run, posture status records:

- desired disposition: `acquired`, `warm`, or `stopped`;
- observed provider state: `running`, `stopped`, `unhealthy`, `transitioning`, or `unknown`;
- the policy source and reason;
- lease, owner, warm deadline, last transition, effects, and cleanup failure when present.

`warm` releases ownership but keeps a healthy provider until an explicit deadline. Status must not
label a provider stopped merely because its lease is released. Reacquiring a warm, healthy provider
reuses it through the existing health contract; an unhealthy warm provider is cleaned up first.

### Operator choices at a human gate

A gate decision carries one of four choices. Choices are operator vocabulary; each resolves to a
posture plus proof plan:

| Choice                | Resolves to                                                        |
| --------------------- | ------------------------------------------------------------------ |
| `keep-for-validation` | `active` with the validation proof plan                            |
| `minimize`            | `operator-wait` with expensive providers released, worker retained |
| `free-slot`           | `parked`; a typed rejection until the run is park-eligible         |
| `project-default`     | Whatever the lower precedence levels resolve to                    |

The Gateway returns a preview of the exact capabilities to acquire, retain, warm, or stop and
their declared release effects before the operator resolves the gate.

`free-slot` is defined here so the choice set, dispatch configuration, and clients are stable, but
this ADR does not make it effective at a gate. Machine parking rejects gate-held runs and keeps the
slot bound to the parked run, so until the follow-up item extends eligibility and frees the slot,
`free-slot` resolves to a typed rejection that changes no lease, process, or worker.

### Policy precedence

The effective policy resolves in this order, and every decision records its winning source:

1. the operator's gate choice for the current wait;
2. the run's dispatch configuration: backlog dispatch settings
   (`packages/protocol/src/contracts/backlog.ts`) gain a wait policy that is copied onto the run at
   creation, so a batch or overnight dispatch can select `minimize` or `free-slot` for every wait
   without operator input;
3. project posture defaults and per-provider retention settings in `runtime_capabilities`;
4. framework defaults: retain only what keeps the current operator action usable, release
   expensive unneeded providers at durable waits, stop every run-owned provider at terminal.

A client cannot widen an operator choice or invent its own cleanup policy.

### Reconciliation at semantic boundaries

The run engine asks one posture reconciler to preview or apply the effective policy when it enters
a durable operator wait, prepares validation, parks or resumes, reruns a recipe, or performs
terminal cleanup. Reconciliation is idempotent and uses the existing capability registry:
provider actions, dependency ordering, ownership checks, and recovery store. A client never
restarts Metro, Webpack, Chrome, or a simulator with its own shell command.

Terminal publication stays responsive. ADR-053 guarantees publish-before-cleanup for cancel only;
this ADR requires the same ordering for complete, fail, and block by routing their terminal
reconciliation through the transition router as an after-effect. Failures stay attached to posture
status and capability lifecycle events; the Gateway never reports a provider stopped when cleanup
failed.

### Client responsibilities

All clients consume the same posture status, preview, apply, and lifecycle events and render the
Gateway's policy source, reasons, progress, and failures. None duplicates policy resolution.

- Command Center: Run Detail shows posture and last transition; gate decisions show the four
  choices with the effect preview; Slot View keeps capability diagnostics with explicit acquire,
  restart, and release actions.
- Companion: the same gate choices and a compact run-level summary. No capability administration.
- CLI: posture inspect, preview, apply, and single-capability recovery with machine-readable output.

### Runner sessions remain runner capabilities

Runner session retention, handoff, and resume stay in the shared runner capability layer. Posture
status may report whether the worker is live or resumable, but runtime providers never implement
runner-specific resume commands.

ADR-038 stays in force under this ADR: no posture applied here stops a gate-held worker, whatever
source the policy came from. `parked` is the only posture that stops a worker at all, and it is
reachable only through machine-pause eligibility, which excludes gate-held runs today. Making
`free-slot` stop a gate-held worker is the follow-up item's decision and amends ADR-038 there,
under the machine-pause rule that a validated runner session reload exists.

## Captured separately

These are real operator wants that this ADR deliberately does not decide. Each has its own backlog
item and depends on this one.

- **Free the slot at an operator wait.** Extend machine-pause release eligibility to gate-held runs,
  mark the slot free, restore or re-dispatch on gate resolution. Amends ADR-038.
  `.backlog/specs/farmslot-farm/2026-09-04-free-slot-at-operator-wait.md`
  Eligibility, slot freeing, and restore have since landed and are recorded in
  [ADR-038's `free-slot` amendment](038-gate-held-worker-session.md#amendment-free-slot-at-the-publication-gate-2026-09-05):
  `free-slot` at a gate is no longer a typed rejection when the run's runner declares a graceful
  exit and a persisted session reload, and a freed park is restored into the slot it was freed from
  — triggered by the operator answering the gate. Cross-slot re-dispatch has since landed
  (MANUAL-000122, [ADR-038's cross-slot amendment](038-gate-held-worker-session.md#amendment-cross-slot-re-dispatch-of-a-freed-park-2026-09-08)):
  when a successor holds the original, the restore re-homes the run into another free slot on the
  same machine, chosen by dispatch's own scoring and proved read-only before anything mutates, and
  the alternative target is visible in the restore preview. It is gated on a runner-declared
  session portability and fails closed — no runner registered today declares its session portable
  across working directories, so claude and codex parks are still refused, now with
  `RESTORE_REHOME_SESSION_NOT_PORTABLE` naming the actual reason. `RESTORE_SLOT_TAKEN` remains the
  answer for a machine with no other free slot; an operation that needs the run back before a
  restore is still refused with `FREED_SLOT_RESTORE_REQUIRED`.
- **Re-target validation to another device or platform.** Device-identity parameters on device
  capability providers; a rerun accepts a target override and reacquires.
  `.backlog/specs/farmslot-farm/2026-09-04-validation-device-retarget.md`
- **Fleet-scoped device claims with a wait queue.** _Implemented and proven live._ Two real runs on
  two slots contended for one `fleet`-scoped `capture-helper` claim through the production gateway:
  the second queued, was reserved when the first released, completed without being asked again, and
  released, leaving no lease behind. Recorded in
  `docs/operations/evidence/runner-validate-macwork-scripted-fleet-device-contention.json` with all
  seven assertion nodes populated, at a host load of 0.93 per core on 16 cores — a working machine,
  not an idle one, which matters because admission refuses every medium-cost acquire above 1.5x
  cores and an earlier attempt was correctly recorded as blocked rather than passed. Still not
  covered live: `android-device` at `fleet` scope, which stays a config-only example in
  `projects/farmslot-farm/project.json` because no slot in the pool configures an `android-device`
  resource, so that provider is unavailable fleet-wide and there is no device to contend for; and
  the work-graph `waitingOn` projection, which needs a run that is a graph node and is unit-covered
  instead. A resource claim declares a
  `scope` (`slot`, the unchanged default, `machine`, or `fleet`); conflict checks span every slot
  the scope reaches, judged from the claims and machine each lease persists at acquire time. An
  acquire that passes `queueOnConflict` takes a durable FIFO place in line and is refused with a
  typed `scoped-wait`; releasing the holder drains the head waiter and signals it with the existing
  lifecycle event. The device-identity guard is unrelated and unchanged: it refuses a second boot of
  one physical device whatever the catalog says, and yields only to an acquire that asked to queue,
  which is the same contention serialized rather than denied. The drain reserves the claim and stops
  there; the run engine completes the reservation by re-running the waiter's own preparation, so no
  provider is ever booted for a run the engine has moved on from. A reservation is never left
  stranded: a completion refused by host pressure keeps it, since that pressure would refuse the next
  waiter too and the stale-reservation clock keeps running from the grant; any other refusal or throw
  releases it and drains to the next waiter; and one nothing settled at all — a Gateway that went
  down between the grant and the completion — is reclaimed by the keep-warm sweep. Giving the claim
  back to the queue instead would free it with nothing able to pick it up again, because a grant only
  ever comes from a drain and every drain comes from a release. Preparation completes the reserved capability before any other in the plan. A queued run is
  reported two ways, both as `waitingOn.kind: 'resource'`: queued behind a holder, and granted, which
  is the claim reserved with no provider started yet, so a reservation that stalls is visible rather
  than reading as ordinary running work. A `recipe.rerun` that queues owns its wait in-process — it
  re-drives its own preparation until the capabilities are held and only then runs the recipe, and
  gives up if the run is cancelled or the wait passes its bound. A Gateway restart loses that wait
  like any other in-flight rerun, though the queue place itself is durable. A re-target takes its
  place in line before it releases the device it holds, so it never ends up with neither.
  `.backlog/specs/farmslot-farm/2026-09-04-fleet-scoped-device-claims.md`

## Consequences

- Durable waits can shed Metro, Webpack, browsers, and simulators without losing the workspace or
  silently breaking the next validation.
- Command Center, Companion, and CLI explain the same desired and observed state.
- Project configuration gains a lifecycle policy next to provider mechanics; `keep_warm_ms` alone
  stays valid.
- Backlog dispatch settings gain a wait policy field that batch dispatches can set.
- The run engine gains reconciler calls at several boundaries that must compose with gate-held
  workers, CI watch, cancellation, slot release, machine parking, and restart recovery.

## Rejected alternatives

- **Cleanup hooks on human gate and completion.** Step order differs per flow, and hook names
  cannot express ownership, dependencies, warm reuse, or client-visible outcomes.
- **Each client decides what to stop.** Clients would diverge and could bypass lease ownership.
- **Released lease means stopped process.** Keep-warm deliberately leaves the provider running.
- **A separate `parked` mechanism.** Machine parking already persists a park record, stops manifest
  resources, and restores the runner session. Duplicating it would fork recovery logic.
- **A separate `validation-ready` posture.** It is `active` with a different proof plan; a new state
  adds surface without behavior.
- **Runner sessions as runtime providers.** Relaunch and retained-session delivery have their own
  capability and safety contract.

## Non-goals

- Changing backlog, work-graph, run, or slot lifecycle state machines
- Replacing machine-wide resource-pressure cleanup or machine pause
- Project-specific process names or kill commands in Gateway workflow code
- Making Companion a capability administration console
- Freeing slots, device re-targeting, or cross-run device queueing (captured separately above)

## Implementation contract

Backlog item `MANUAL-000111` owns the implementation contract in
`.backlog/specs/farmslot-farm/2026-09-03-run-resource-posture.md`.

## Amendment: release-mode parks and terminal cleanup (2026-10-13)

Status: Proposed. Lead approved the scope; acceptance follows paired review.

### Decision

A release-mode park, including `free-slot`, releases slot occupancy and the run's
capability leases after confirmed worker/provider shutdown and branch preservation.
This applies at monitor, CI watch and publication gates. Orchestration-only pauses
retain the slot, worker and leases. Existing preservation, ownership and restore
checks remain mandatory; failed cleanup reports a partial park and retains its hold.

Terminal provider cleanup is independent of workspace teardown. The capability
registry checks each provider's process identity and other lease holders. A foreign
pane can defer workspace cleanup without retaining an unrelated device lease.
Identified terminal workspace holds are rechecked through their original cleanup
owner. Archived terminal owners remain authoritative during lease recovery.

### Rationale and consequences

Previously `free-slot` could succeed while retaining a monitoring slot. A cancelled
run could also retain a device claim solely because its workspace contained another
pane. Reusing the existing parking and cleanup owners removes those mismatches.
Release parks preserve the branch and saved conversation for explicit restore.
Unknown workers/providers and unidentifiable holds remain protected.

### Public surface

Existing `resource.posture.apply`, `machine.pause` release mode, `machine.restore`,
`run.cancel` and capability status APIs keep their names and request formats.
No new CLI flags, project fields or SDK exports are added. Clients observe freed
slot ownership, released leases and truthful partial-cleanup results. Providers
and downstream harnesses keep their declared acquire, health and release actions.
The normative rules are in the [runtime capability contract](../reference/recipe-runtime-capability-contract.md#release-parks-and-terminal-cleanup).

## Amendment: cancel stops the run and keeps its slot for replay (2026-10-19)

Status: Proposed. Arthur decided the rule (2026-10-19 16:00, replacing the 15:10 rule); acceptance follows paired review.

### Decision

`run.cancel` stops everything the run started and keeps the run's checkout and slot for replay.

- **What cancel stops.** The run's own workers are the agents in its `agentContexts`. Cancel stops them whether or not their pane or saved conversation identity was recorded: an exact, identity-checked stop when it has one, otherwise the slot agent kill that `slot.release` uses (ADR-038). Run-owned providers, its prepare scope and its browser session are stopped as before. A run-owned process that survives the stop is named on the run in `slotTeardownSkipped`.
- **The slot stays the run's.** Cancel does not reset the checkout, and the slot stays bound to the run: `held`, `occupied`, `current_run_id` the cancelled run, reason "Held by cancelled run <id>: replay it or release the slot". `run.replayStep` reclaims it with the work intact. Automatic slot reconciliation leaves it alone.
- **Release.** The slot is released by `slot.release`, or by `run.delete` or `run.archive` of the cancelled run. Both release the slot before the run record leaves the store, through `slot.release` with the run as the expected owner. That release has no repository-occupant check, so an unrelated process such as an editor with the checkout open never blocks it. Delete and archive say the run is over, so it is the release of `slot release --reset`: it resets the checkout and discards the run's local work without refusing, and the gateway log names the discarded HEAD and dirty file count for reflog recovery.
- **Another active run.** Another active run keeps the slot (one that owns it, is its native handoff successor, or holds an open publication gate there). Cancel, delete and archive then leave that run's slot alone.

Other terminal transitions (complete, fail, block, settlement) keep the occupancy checks of the 2026-10-13 amendment.

### Rationale and consequences

On 10-19, four cancels at the human gate left their slots held. Their runs were then deleted. The held-slot retry finds a slot's owner only while the run exists, and delete never released, so the slots stayed held until a manual `slot.release`. A rule that freed the slot on cancel broke cancel-then-replay: a free slot can be taken by another run, whose prepare resets the checkout. Keeping the slot bound to the cancelled run preserves replay. Moving the release to delete and archive frees it once the run is really over.

### Public surface

No new API, flag or field. After `run.cancel` the slot reads `held`, with the replay-or-release reason and `current_run_id` set to the run. `run.delete` and `run.archive` of a cancelled run release that slot, or refuse with the release guard's reason. `slotTeardownSkipped` names another active run that kept the slot, or a run-owned process that survived the stop. Command Center and Companion show the kept slot on the run view, with "Replay from <step>" and "Release slot" side by side, and in the fleet as "held by cancelled run <id>" with "Release slot". Both read the shared `cancelledRunSlotHold` model in `@farmslot/protocol`, and Release calls `slot.release` with the run as the expected owner and `forceReset`, the release delete does.

## Amendment: reclaim cancelled replay holds on demand (2026-10-22)

Status: Proposed. Lead approved this amendment's scope; paired review and lead acceptance are required before merge.

Cancel still stops its run-owned resources and retains the checkout and slot for replay.
That reservation lasts until another run needs the slot. An explicit slot request, or
find-slot with no free eligible slot, invokes the same owned cancellation cleanup before
claiming the cancelled holder's slot. A request that has not claimed the slot is not an
occupant. A live owner, successor reservation, release fence or unconfirmed cleanup still
prevents reclamation. Nothing resets, cleans or checks out the preserved repository during
reclamation, and the cancelled run's record and evidence remain available.

The gateway persists `Run.slotReclaimed` before releasing ownership, naming the slot,
requesting run and time. Replay of that cancelled run then refuses with those details,
even if the successor later releases the slot. A refused cleanup retains both the hold and
the marker so deferred cleanup cannot free an unprotected checkout. This preserves the
10-19 replay intent without requiring a manual release before a new selection can proceed.

### Public surface

No new command, flag or RPC. `run.create` and find-slot consume the guarded reclaim path;
`run.replayStep` returns the explicit reclaimed-slot refusal. `Run.slotReclaimed` is an
optional read-only result field owned by `@farmslot/protocol`. The normative rules are in
[the resource contract](../reference/recipe-runtime-capability-contract.md#release-parks-and-terminal-cleanup).

## Amendment: terminal runs stop slot runtimes (2026-10-23)

Status: Proposed. Lead assigned the shutdown policy and ADR-054 routing; acceptance follows paired review.

### Decision

When a run reaches `done`, `cancelled` or `failed`, the engine stops its worker and
configured slot runtime through the existing owned cleanup and resource shutdown
hooks. This includes detached dev servers, browsers and console helpers, Metro
and the configured simulator, even when no resource watcher still reports them.
Successful CI completion without a successor owes the same cleanup. Publishing
the terminal run remains ahead of cleanup.

Explicit archive/delete also confirms the terminal run's owned release before
its live ownership record leaves the store. Done and failed runs use keep-work
release so their checkout survives. Cancelled runs retain the existing reset
policy for explicit eviction. Replay is fenced during cleanup, and foreign or
successor ownership still prevents teardown.

A live stacked child, fix round, successor reservation or foreign capability
owner keeps the resources it still owns. Cleanup rechecks slot ownership and
epoch before each resource shutdown. Unconfirmed shutdown is recorded and cannot
publish slot readiness. Cancel retains its checkout, evidence and replay hold;
retaining a checkout does not retain a running runtime. Existing gate and
non-terminal CI-watch holds remain warm.

This supersedes terminal resource keep-warm and pre-finalize failed-worker
retention in earlier release rules and ADR-038. Blocked decision holds are unchanged.

Refused COMPLETE or FINALIZE prerequisites and publish packages remain recoverable
under [ADR-065](065-fail-closed-run-lifecycle.md), Amendments 6 and 7. They retain
the same worker, slot, checkout and leases for in-place repair and replay, including
when no delivered result can be recorded or a result-decision write fails. Terminal
cleanup MUST NOT retire that worker merely because the run reads `failed`. Existing
operator close, discard, cancel and archive guards still own confirmed teardown.

At node-support activation, retain bundles selected by any slot or referenced by
any non-archived run, including completed, failed and cancelled records. Delete
other completed bundles. References include support paths still embedded in active
slot fixtures. Keep their observed bundles until the owning run ends, even after
a selection or fixture refresh. An absent in-memory record is not a terminal
receipt; one-shot activations read persisted ownership too. Publication, selection
and pruning share a node-local
lock so concurrent activations cannot remove each other's selected bytes.
Unreadable selections refuse pruning; staging directories and active publishers
are protected. Read-only command caches hold a bounded node-side reader reference;
execution holds a shared activation lock until the command exits. No periodic or
manual deletion path is added.

### Rationale and consequences

Terminal runs left detached services, idle workers and booted simulators running
for hours or days. Completion could omit release, failure could reset only the
slot row, and lease cleanup did not stop resident slot resources. Terminal cleanup
now uses the same declared shutdown hooks as explicit resource control. Cold
reuse may need to boot resources again; another live owner remains protected.

### Public surface

No new CLI command, RPC, flag, SDK export or project field. Existing terminal
transitions, slot cleanup outcomes and resource shutdown hooks carry the change.
Clients and downstream harnesses consume the existing resource and slot contract.

## Amendment: safe checkout return after settlement (2026-10-27)

**Status:** Accepted. Lead approval on 2026-10-27; both independent amendment reviews approved proposal `7e7e6e19`. Implementation: PR #1515.

### Decision

A run reaching `done`, an explicit output close, or archive attempts to return its
checkout to the configured idle branch through the existing safe release/reset
path. The tree must be clean and work must be baseline, merged or verifiably
pushed. Dirty, unpublished or unverified work stays intact with a visible reason;
settled resource cleanup does not imply that the checkout was normalized.

Publish-before-cleanup and existing owner, epoch, successor, native, recovery and
capability guards remain authoritative. Retain run records, branch refs and
recorded evidence. Cancellation still keeps the replay hold until reclamation,
owner-bound release, delete or archive. Recoverable completion and result-decision
holds are not automatic completion.

For archive, Arthur's new instruction to preserve dirty/unpublished work replaces
the 10-19/10-23 cancelled-archive force-reset rule. Cancelled delete and explicit
owner-bound force release keep their current discard policy. Archive cleanup may
stop its worker and clear its ownership while retaining its local work.

Use the shared release-mode publication evidence and recovery eligibility,
including dirt/local commits on the idle branch. Skip reset for active pinned
warm, native or skip-prepare successors. A post-prepare replay must verify the
recorded branch/HEAD; otherwise refuse and name prepare or earlier as its restart
point. Archive alone does not authorize local-work discard.

This replaces keep-work-only checkout retention for the named settlement paths;
the existing resource-shutdown policy remains. Normal prepare owns fixtures.

### Public surface

Existing completion, output-close, archive and safe slot-release paths report
reset or retention through current cleanup outcomes. No new command, RPC, SDK
field, provider contract or harness operation. See
[automatic safe reuse](../reference/recipe-runtime-capability-contract.md#automatic-safe-reuse).

### Cold runtime on reuse, F169/F170 supplement (2026-10-27)

Status: Accepted by the lead under the frozen #1515 scope, including companion Mobile and Extension pack hooks. Independent supplement delta review precedes implementation.

After safe reset and fixture sync, every fresh worker launch health-checks the
slot-configured managed runtime, including replay and skip-prepare fallback when
the prepare profile omitted health. The gate covers controllable dev-server,
browser and device resources with both health and boot hooks. Missing-hook and
attached resources retain their existing policy. Delivery to a retained worker
or a nudge does not boot resources.

Run idempotent pack boot hooks only for stopped resources, dev server first,
then browser or simulator, and verify health before launch. Reuse healthy
resources without restart. Error, unknown or unavailable observations refuse
launch, as do failed boots. Boot only after the slot claim, under dispatch
pressure admission, passing the run ID for resource ownership. Preserve owner,
successor, device, source and cancellation fences. Mobile and Extension companion
packs supply their missing boot hooks through existing harness launch commands.

This is part of normal dispatch, not a recurring or scheduled canary. Capability
health reads and release remain read-only. No new daemon or pipeline enum.

Captured source bindings retain priority for reopen/boot fixture paths. Otherwise,
remote slots use their pool-env `FARMSLOT_WORKSPACE` before the legacy remote
deployment default. Read no gateway process override. The configured deployment
root has `projects/` directly beneath it. Local slots retain repo-root resolution.
The private slot-config helper requires matching CLI rollout after merge.

Use targeted regressions before merge. As the lead directs, after #1515 lands
and matching source is live, run one disposable proof per Extension, Mobile and
Terminal project, including cold runtime health/boot and configured-root reopen.
Preserve other sessions/resources and clean only proof-owned resources. No
recurring/scheduled smoke infrastructure or additional pre-merge canary runs.

## Amendment: CPU-idle placement and explicit pins (2026-10-29)

**Status:** Proposed, requested by Arthur.

Automatic placement uses sampled CPU idle, not load average. macOS load includes
short-lived and background work that does not establish CPU saturation. Skip a
machine below 15% idle by default; gateway configuration may override the minimum
per machine. Prefer more idle CPU among eligible machines.

An explicit slot or a one-slot operator allowlist bypasses this placement gate.
Internal recovery or queue-spread narrowing is not an explicit pin. Record a
warning in the step detail when its machine is below the minimum. Ownership,
prepare, availability and the separate opt-in pressure policy still apply.

**Public surface:** No new RPC, CLI flag, SDK export or worker contract. Gateway
placement reads `FARMSLOT_AUTOMATIC_CPU_IDLE_MIN_PERCENT_BY_MACHINE`, a JSON map
from machine ID to minimum idle percentage in [0, 100]. Omitted machines use 15.
The existing `hostLoadSelection` inputs and `selectionReason` output record the
CPU sample, threshold and bypass warning for clients and harnesses.

## Amendment: physical device slots on request (2026-10-31)

**Status:** Approved by the lead under delegated authority; rule set by Arthur.

A physical device slot has an Android `android-device` and no `android-emu` AVD,
for example `macpro-mm-pixel6`. A project may reserve these slots for runs that
need a real device. Under `slot_selection.physical_devices: "on-request"`,
automatic selection skips a physical device slot unless the run names required
capabilities. The capability check then decides, so a phone that provides them
stays eligible. The default, `"any"`, keeps today's selection. MetaMask Mobile
opts in; projects that use the phone for real audio keep the default.

The same pins as the CPU-idle gate bypass this policy: an explicit slot, an
operator pick, or a one-slot operator allowlist. Internal recovery or
queue-spread narrowing is not a pin. Availability and capability checks still
apply.

**Public surface:** project.json `slot_selection.physical_devices` (`any` |
`on-request`, default `any`). run.create `requiredCapabilities`, a list of
capability ids that FIND_SLOT requires of the slot. Where dispatch lists slot
blockers (the preview's no-slot error, a queued item's waiting reason), a skipped
slot reads "Physical device slot is reserved for runs that request a device
(project slot_selection.physical_devices = on-request)". No CLI flag, SDK export
or worker contract.

## Amendment: bounded shared claims for recorded proofs (2026-11-05)

**Status:** Proposed.

### Decision

Extend the existing scoped resource claims with optional shared `capacity`.
The gateway admits at most that many holding leases across the claim's scope,
including reservations, warm holders and unresolved cleanup. Missing capacity
retains unlimited sharing. Exclusive claims retain their existing behavior.
Persist capacity with each lease and use the same conflict policy for acquisition
and FIFO reservation. The strictest limit among a request and its participating
holders applies. A configuration change never revokes a holder's work.

A project may declare `recipe.recordingCapability`. Hosted recorded recipe commands
acquire that capability before fixture setup, wait on the existing scoped queue
and release their own invocation-scoped lease on exit. Each command has a stable
invocation identity, including parallel commands on one run. Its auditable
requirement stays on the lease instead of entering the run resource plan, so
coding and later resource restores do not automatically reserve proof permits. Managed tasks use their existing runtime
catalog owner receipt; direct allocated commands name their run explicitly.
Unrecorded commands, previews and unconfigured projects retain their current path.
The recorder's target-specific capture admission keeps its existing role.

This addresses shared external quotas, such as several nodes using one testnet
API through the same public IP. A two-permit fleet claim limits simultaneous
admitted proofs; it does not meter HTTP requests. The project pack owns the limit.
No quota service, new scheduler, resource store or project-specific gateway logic
is introduced. Existing cancellation, cleanup and owner fences remain authoritative.

The normative details are in the
[resource capability contract](../reference/recipe-runtime-capability-contract.md#bounded-shared-claims-and-recorded-proof-admission).

### Public surface

`@farmslot/protocol` adds optional `capacity` on declared and persisted claims,
and `ProjectRecipeConfig.recordingCapability`. Existing acquire/release RPCs accept
an optional recording `invocationId`; the lease retains its purpose and requirement,
and the catalog list acknowledges recording admission before a client mutates it. `@farmslot/slot-config` validates
and preserves those fields. `@farmslot/recipe-cli/harness` carries the selected
recording capability in `ResolvedProjectBinding`. Consumers are the gateway's
existing registry and the public Farmslot project recipe commands.

`farmslot recipe run` and `recipe call` gain optional `--run <runId>` for direct
allocated recordings. Managed commands use `RECIPE_TASK_DIR`'s existing owner
receipt and reject a conflicting override. The Terminal pack is the initial
consumer; upper-layer harnesses inherit admission when invoked through the hosted
command. `ProjectRecipeHost.abort` propagates permit loss to inherited setup
helpers and provider cancellation. There is no new RPC or adapter hook. These are
additive minor changes.

### Consequences

The existing lease queue now supports bounded sharing as well as exclusivity.
Recorded commands add one owned subscription while waiting and no polling timer.
The gateway persists the queue and reserves available capacity before notifying
its owner. A failed proof still releases its permit; failed cleanup stays visible.

Deploy the updated gateway and CLI before enabling the pack declaration. Existing
frozen tasks adopt the updated pack through supported task refresh/repin. Preserve
their identity, progress and evidence; do not rewrite retained inputs in place.

## Amendment: a cancel before dispatch releases the slot (2026-11-24)

A cancel keeps the slot for replay only once the run's worker was dispatched. A run cancelled before that, for example during prepare, has nothing to replay, so the cancel releases its slot. It first stops and joins the run's in-flight prepare, bounded like `slot.release`. A prepare that won't stop keeps the slot held, and the run names why. "Dispatched" means any of:

- the dispatch step started or recorded outputs;
- a head was recorded at dispatch;
- a worker context carries a start, a prompt delivery, a runner session or a native session.

Replays reset the dispatch step, not these markers. 510ed181 kept macpro-mmt-6 held after a cancel during prepare on 2026-11-23. The engine's prepare now also refuses a slot its run no longer holds, so a cancel that frees the slot early can't be followed by the cancelled run resetting it.

## Amendment: stale held slots and machine dispatch policy (2026-11-29)

**Status:** Proposed, MANUAL-000227.

Orphan reconciliation reclaims an occupied hold whose run is gone. Lookup misses do not
count: the run must have no live, archived or quarantined record, and a fresh census, run as a
terminal teardown, must find no live pane or process in the checkout beyond tmux and declared
slot resources. The reset is a conditional write bound to the inspected epoch, owner and reason.
A done or failed run's hold keeps its guarded cleanup retry, bound to the run the pass inspected.
Cancelled replay holds are untouched: the 10-19 and 10-22 amendments stand, and they are released
only when another run needs the slot or on release, delete or archive. Holds that name no run,
non-terminal runs (including blocked and needs-decision), handoffs, workspace recoveries and
unconfirmed stops are left alone. Each reclaim logs one `slot.stale-hold-reclaimed` JSON record.

A machine's `pool/<machine>.json` may set `dispatch_priority` (integer, lower fills first,
default 0) and `max_concurrent_runs` (positive integer). Automatic selection ranks by model
availability, then priority, then load and score. A machine whose busy slots reach its cap is
skipped like a node under the CPU-idle minimum: a dispatch waits for it, and an explicit pin
bypasses it. The claim write rechecks the cap over every status row, so concurrent automatic
claims on different slots cannot exceed it. PR-affinity reuse ranks priority the same way.

**Public surface:** Two optional pool keys and `SlotStatus.machineDispatch`. No new RPC or CLI flag.

## Amendment: holds that end on their own (2026-12-19)

**Status:** Proposed, MANUAL-000288.

Each minute, beside orphan reconciliation, the gateway looks at two holds that only an operator
or another run could end before:

- **A failed workspace recovery.** Its cause is often gone by the next try: a dev server or
  fixture hook that timed out, a Watchman cookie file, a submodule left at an older commit. The
  same fenced recovery runs again, five minutes after the hold is first seen, then after 5, 10,
  20, 40 and at most 60 minutes.
- **A cancelled replay hold.** It ends when its run has been cancelled for
  `auto_recycle.cancelled_hold_hours` (default 24), or sooner once its pull request's commits are
  in the default branch. `0` keeps every such hold, as the 10-19 and 10-22 amendments did. The
  run records `slotReclaimed.reason`, and a later replay refuses with it.

Both need a fresh fetch and inspection that prove the checkout keeps no work: every commit is in
the default branch, also on the local branch the slot idles on, and nothing is changed except
submodules whose only difference is a published older commit. A cancelled hold is checked again,
under the run's transition, before it is released. Pushed but unmerged commits, local commits, local changes and an unknown
publication keep the hold, however old it is. Active and parked runs, human gates, handoffs,
manual reservations, unconfirmed stops, preparing slots and slots on an absent node are skipped.
Existing `refs/farmslot/parked/*` snapshots are neither written nor deleted. Each reclaim logs one
`slot.hold-reclaimed` JSON record; a hold that stays logs its reason when the reason changes.

A project may also set `auto_recycle.refresh.enabled` to move its clean idle slots to the default
branch on a schedule (`interval_min`, default 60, at least 5). It is off by default. It uses
`fleet.refreshSlots` in `safe` mode under the rule above, so a slot with unmerged work, an owner
or an unfinished run pinned to it is skipped, and a checkout that changed after its inspection is
refused before anything is stopped. The schedule rests while the gateway drains or updates a
pack. A scheduled refresh that fails leaves the slot held like a manual one, and the retry above
then applies.

**Public surface:** `auto_recycle.cancelled_hold_hours`, `auto_recycle.refresh` and
`Run.slotReclaimed.reason`; `slotReclaimed.byRunId` is absent when no run asked. No new RPC.
