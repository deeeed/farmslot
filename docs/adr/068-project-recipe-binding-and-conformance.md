# ADR-068: Project recipe binding and conformance

**Status:** Accepted
**Date:** 2026-10-11
**Owner:** Farmslot maintainers
**Scope:** One recipe CLI, project providers, composed libraries, lifecycle, conformance and selected-flow admission
**Normative specification:** [Project recipe contract](../reference/project-recipe-contract.md)
**Related:** [ADR-034](034-recipe-protocol-v1.md), [ADR-035](035-node-support-bundles.md), [ADR-037](037-prepare-profiles.md), [ADR-049](049-agent-execution-template-selection.md), [ADR-058](058-static-review-and-farm-owned-qa.md)

## Context

Project runtimes, recipe graphs and project configuration already have owners. Different command wrappers currently resolve their inputs and lifecycle differently. A generic command must preserve project authorization, target selection, cleanup and evidence rather than introduce another executor.

The approved single-CLI migration has delivered project binding, static conformance, checkout execution and hosted execution. The remaining lifecycle, live-report, admission and cutover work has a prototype. This decision and its specification are Accepted; the remaining migration gates require implementation and independent validation. Existing prototype evidence does not establish completion of the migration.

## Decision

### Reuse three contracts

1. Project declaration uses `pack.json`, `project.json` and pool bindings. Pack installation and project behavior stay separate; machine-specific paths and device identities stay in pool/slot configuration.
2. A provider exports `createProvider(context)` and returns a project runtime, optional engine and owned cancellation/finalization callbacks. The shared engine remains the default.
3. Recipe libraries retain the existing manifest, ordered composition, dependency resolution and trust contracts.

The added data consists of one resolved binding and one revision-bound check report. Requirements and compatibility views are projections of those contracts. Existing gateway resource admission remains the authority for leases.

### One command and execution path

`farmslot recipe` owns checkout recipe operations. Root `farmslot doctor` owns installation, project readiness and conformance, with explicit switches separating repair from checks. The gateway invokes this CLI on the selected slot through existing transport, pool environment and closeout tracking.

Shared lifecycle handlers use provider options and runtime hooks. Project code supplies domain checks, presentation and owned companions. It does not copy doctor, process cancellation, graph execution or artifact validation.

### Scope proof to its inputs

The check report binds project, app, domain, runtime/target selection, checkout revision and dirty digest, executable provider/library/configuration identities, shared implementation identities and invocation parameters. Static evidence proves preflight. Live evidence adds an observed effect, an authored teardown assertion and verified artifact bytes.

HUD defaults on for targets that support it. Live proof retains observed behavior through a screenshot, recording or supported non-visual observation. HUD intent is recommended where supported; missing HUD alone MUST NOT invalidate evidence or require a rerun. The report records capture/HUD support explicitly; headless or opaque targets record unsupported with the reason. Handler availability alone cannot satisfy visual proof.

Only positive evidence establishes a capability. A missing, skipped, unsupported or failed required check never becomes success. A verified target does not certify another target or domain. Engine approval, project funding policy and gateway resource ownership remain separate from compatibility.

### Declare default static checks

A project may declare default conformance invocations in its existing recipe binding as `recipe.checks`. They name concrete recipe refs and optional parameter values. With no explicit recipe selection, doctor checks those invocations through the same complete preflight used by an explicit invocation. It does not treat the entire callable library catalog as a list of runnable default invocations.

Explicit recipe selection replaces these defaults. An absent default declaration requires an explicit selection; missing inputs, unavailable handlers and authorization failures remain failures. The report identifies only the invocations it checked. This default applies to direct static conformance, not selected-flow dispatch requirements or automatic resource acquisition. Live consent and proof-target selection remain explicit.

### Check the selected flow

Use ADR-049's selected execution-template entry and ADR-058's resolved QA preset. The template declares required smoke refs, action support and optional capture, HUD or resource providers. Parameter values use the existing CLI parameter grammar, with a template JSON object as data. The specification defines that proposed field before its implementation.

Static Review retains its independent template admission. Runtime requirements do not become a universal gate. Preview exposes missing requirements; execution rechecks after prepare against the frozen selected template before worker launch. A new static check must not overwrite retained live proof.

### Share capability decisions

`@farmslot/protocol` owns the pure requirement validation and compatibility projection. The gateway supplies current reports and existing resource-catalog facts. Command Center renders the resulting data; a future Companion renderer consumes the same model.

The conformance view explains registration and checked recipe support for a selected flow. The existing resource-capabilities panel owns lease acquisition, health and release. Keep that resource controller; reuse the conformance renderer wherever the same conformance job is shown. Clients must not duplicate badge or admission derivation.

### Preserve project log views during lifecycle migration

The shared logs handler owns target/source selection, argument validation, raw output, JSON envelopes and cancellation. Optional `ProjectProvider.commandOptions.logs` callbacks supply the existing project compact view and owned-window recovery. A project provider reuses its existing log viewer and session resolver through asynchronous helpers; it does not dispatch to its old CLI or copy the handler into the framework.

This restores compact follow, event-count/environment precedence and window recovery without changing launch/watch consumers of the same provider helper. The final Phase 3 cutover must still move generic viewer/session mechanics to shared packages, migrate every launcher/injected consumer, and delete the old command glue. These callbacks do not exempt provider code from that deletion gate.

### Cut over only after equivalence

Use the approved plain names in documentation: ProjectRuntime, ActionCatalog, ActionHandler and RecipeEngine. Rename the current SDK types and all consumers together during cutover, without compatibility aliases or unrelated wire/action-ID renames.

Every removed command, flag, export, check, environment variable and script needs a new home with argument mapping, or evidence that it is unused. Compare the old invocation with its replacement on the same project and target. Golden changes alone cannot establish runtime equivalence.

## Public surface

The [specification's Public surface](../reference/project-recipe-contract.md#public-surface) inventories flags, exports, stability and named consumers. The command families are:

| CLI                                                          | Consumer                                              |
| ------------------------------------------------------------ | ----------------------------------------------------- |
| `farmslot recipe status`, `launch`, `reload`, `stop`, `logs` | Operators, pack lifecycle hooks and workflow skills   |
| `farmslot recipe actions`, `call`, `run`                     | Operators, project libraries and gateway execution    |
| `farmslot recipe artifacts`                                  | Review/evidence consumers                             |
| `farmslot doctor` with readiness, conformance and live modes | Operators, project health hooks and gateway admission |

| SDK/package                    | Surface and consumer                                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@farmslot/adapter-sdk`        | Runtime lifecycle, ActionCatalog, readiness and optional recorder hooks, implemented by project providers                                         |
| `@farmslot/recipe-cli/harness` | Binding/provider host, shared lifecycle handlers, report checking and journal readers, consumed by the public CLI and project harness composition |
| `@farmslot/recipe-runner`      | Existing graph/library/authorization contracts, ActionHandler and contained artifact digest helper, consumed by the engine and evidence validator |
| `@farmslot/protocol`           | Report, selected requirements, compatibility model and positive-evidence predicate, consumed by the gateway and thin clients                      |

Project providers retain funding authorization, device targeting, collector cleanup, fixture repairs, plugin policy and closeout in its provider/engine/actions. Other harnesses inherit the same command mechanics and add only their project behavior. Provider command metadata extends strict parsing before factory effects; configured or operator-authorized sources remain required before executable imports.

Published schema-v1 artifacts remain schema-v1 only for additive changes. Semantic incompatibility requires an explicit schema/version transition. Pre-1.0 SDK additions and the coordinated type rename require minor releases, updated exact consumer pins and registry-only package checks. Each release set requires its own approval and exact reviewed release commit. Proposed surfaces are not stable published APIs until that release completes.

## Alternatives considered

- A new generic engine or fourth integration contract would duplicate the existing runner/SDK and split authorization.
- Keeping per-project command glue would preserve divergent defaults and cleanup.
- A global compatibility level would combine unrelated claims and incorrectly block static work or authorize untested targets.
- Manifest-only admission would not establish executable handler coverage or complete dependency authorization.

## Validation and rollout

Retain baselines, then validate direct and hosted execution, lifecycle and live checks before deletion. The normative specification names the project/target matrix, signal/refusal checks, tutorial gate and source-to-package checks. UI fixture rendering is useful evidence for its renderer; it cannot stand in for a real farm dispatch.

Unresolved rollout gates remain explicit: target readiness, provider ownership transfers, real dispatch, release approval and installed fleet acceptance. Publication and deployment do not follow from this Proposed document or from a passing static report.

## Amendment 1: Initial resource proof requirements, 2026-10-13

**Status:** Accepted, approved 2026-10-13. The accepted base decision remains unchanged. Implementation and shipping PR are pending.

### Decision

The selected execution template may carry `runtime_capability_requirements`, a quoted JSON array of the existing `RuntimeCapabilityProofRequirement` from `@farmslot/protocol`. The canonical `recipeFlowRequirements` accessor exposes it as `RecipeFlowRequirements.proofRequirements`. `runtime_capabilities` remains the list of required provider IDs; the new metadata supplies their authored reason, state/visual/mixed mode and optional acquire parameters. It does not reuse smoke inputs from `recipe_params`.

Read-only admission validates the declaration and explains missing initial proof modes. When a run owner exists, admission must consult its valid stored plan before reporting a mode as missing, including warm/nudge reuse of an IDs-only declaration. After prepare, ADR-065's existing consumer supplies these requirements to the existing posture/registry path. For an already authored run plan, retain its validated requirement and explicit retarget parameters instead of replacing them with template defaults. A conflicting mode or malformed plan refuses; defaults do not weaken an authored requirement. The normative [initial resource requirements](../reference/project-recipe-contract.md#initial-resource-proof-requirements-amendment-1) section defines coverage, validation and precedence.

### Rationale

A first dispatch has no stored proof plan. Provider IDs alone cannot tell enforcement whether the task needs state, visual or mixed proof. Reusing the existing requirement type supplies that missing input without guessing from capture flags, resource names or smoke parameters.

### Consequences and public surface

ADR-068 owns template metadata, the protocol accessor, read-only admission and capability display. ADR-065's owner consumes that contract for acquisition, health, cleanup and recovery. Provider schemas, slot/device-target validation, authority and ownership remain in the existing catalog/registry path. No second proof-plan store, allocator, parser for acquire semantics, CLI flag or SDK host callback is added.

The public addition is `RecipeFlowRequirements.proofRequirements` and the extended `recipeFlowRequirements`, owned by `@farmslot/protocol` and consumed by gateway admission and ADR-065 enforcement. Pack templates consume the metadata; thin clients consume the shared compatibility result. Project harnesses keep declaring provider schemas/actions and inherit dispatch mechanics. The pre-1.0 protocol addition requires a minor release and coordinated consumer pins under the existing release gates. IDs-only retained runs remain recoverable through their valid stored plans; IDs-only first dispatch without an authored mode refuses explicitly. Declaration availability is not acquired ownership or live proof.

## Amendment 2: Built-in bridges, 2026-10-14

**Status:** Proposed. The accepted base decision and Amendment 1 remain unchanged.

### Decision

Extend the existing SDK runtime's `harness` declaration with an explicit `kind: 'built-in'` for a bridge shipped in the application. It retains real bridge verification and has no checkout-overlay installer or cleanup leaf. The existing overlay contract retains its install, cleanup and verify requirements; an omitted kind still denotes that contract, never a built-in bridge inferred from missing fields.

The SDK validates the declaration through its existing adapter registration path. Shared default healing skips overlay installation only for an explicit built-in bridge or the existing headless exemption. It does not claim that the app is ready. The normative [bridge installation contract](../reference/project-recipe-contract.md#bridge-installation-proposed-amendment-2) defines commands, validation and rollout.

### Rationale

A bridge compiled into an app needs no generated overlay, delegate stamp or installation script. Treating every UI runtime as an overlay makes default run/call dereference nonexistent installer fields. Dummy installers, marking a UI runtime headless, or silently disabling healing would conceal the missing distinction.

### Consequences and public surface

`@farmslot/adapter-sdk` owns the additive `AdapterHarness` declaration and validation through existing `defineAdapter` and registry registration. Audiolab's provider consumes the built-in form; existing overlay providers retain their behavior. `@farmslot/recipe-cli/harness` consumes it in healing and existing install/cleanup helpers. Public `farmslot recipe run`, `call`, `launch --verify` and doctor use the same provider; no command, flag, recorder or evidence model is added.

Built-in install/cleanup reporting means no overlay operation is needed, not that verification passed. App lifecycle, resource ownership, cancellation, HUD, capture and evidence requirements remain unchanged. Existing overlay files are not deleted by selecting built-in mode.

This is a pre-1.0 SDK/CLI addition requiring a coordinated minor release, exact provider dependency pins and installed-host qualification. The SDK ABI and artifact schema versions do not change; older hosts are not qualified to consume the new declaration. Implementation and publication are separate gates after amendment approval.

## Amendment 3: Shared task, review and quality commands, 2026-10-15

**Status:** Accepted by the lead under delegated amendment authority, 2026-10-15. Design: [#1130](https://github.com/deeeed/farmslot/pull/1130). Implementation: [#1136](https://github.com/deeeed/farmslot/pull/1136). The base decision and Amendments 1–2 remain unchanged.

### Decision

Move the remaining referenced helpers onto `farmslot`: task initialization, identity verification, marking and closeout share `task`; review checklists and domain selection share `review`; recipe quality uses `recipe quality`. Reuse the existing task producer, checklist marker, quality builder and template/library resolution. Providers supply project gates and rule data through `ProjectProvider.commandOptions`.

The shared task producer owns the migrated pin operation and retains every frozen CLI, implementation, provider, library and configuration input. Task provenance records the CLI identity separately from its resolved provider and libraries. Marking and closeout verify that identity and preserve the selected task's gates. Moving a caller cannot weaken its completion requirements or replace retained provenance.

### Rationale

Deleting project command glue while these callers remain would remove working behavior or bypass project gates. Keeping generic mechanics in each provider would retain the duplication this migration removes.

### Consequences and public surface

The [helper cutover specification](../reference/project-recipe-contract.md#shared-helper-commands) defines the routes, package owners and equivalence checks. Existing bindings, artifacts, resource authority and engine behavior remain in force. Additive public APIs require reviewed minor releases and coordinated consumers. Each old route is removed only after its callers and behavior have a proven replacement.

## Amendment 4: Authored task Markdown, 2026-10-16

**Status:** Accepted by the lead under delegated amendment authority, 2026-10-16, at content snapshot `2a38e98a81bc8db246997ebb86b97cfe1e3517f6`. Implementation: [#1173](https://github.com/deeeed/farmslot/pull/1173). Earlier decisions retain their status.

### Decision and rationale

Complete Amendment 3's `pr-body render` mapping through `farmslot recipe artifacts <task> --format markdown`. Move the existing renderer into the shared recipe CLI. Preserve authored prose, checklists, generated validation sections and selected-attempt provenance, including static tasks without a run. A filename listing alone does not replace this behavior.

Rendering reads existing evidence. It does not execute recipes, validate publication policy, approve a report or create proof. Explicit output writing remains separate from artifact validation and must not overwrite authored inputs or retained evidence.

### Public surface and consequences

The [authored Markdown specification](../reference/project-recipe-contract.md#authored-task-markdown) defines `--command`, `--out`, JSON metadata and the shared `@farmslot/recipe-cli/harness` renderer. Named consumers are the root CLI, gateway publication renderer, project pack commands and recipe PR-description skills. Providers contribute project data rather than another renderer.

Publish the additive SDK export in a reviewed pre-1.0 minor release. Migrate callers with their argument mapping before deleting the old renderer and route. No compatibility shim, artifact schema, evidence writer, execution engine or resource authority is added. Content approval precedes implementation in the same caller-parity PR.

## Amendment 5: Hosted task initialization, 2026-10-16

**Status:** Accepted by lead amendment authority, 2026-10-16. Implementation: [#1186](https://github.com/deeeed/farmslot/pull/1186). Earlier decisions retain their status.

### Decision and rationale

Complete Amendment 3 on the hosted path. The execution node's immutable Farmslot CLI initializes the task through the existing shared producer, retaining its own implementation and the selected project tooling before emitting a marker. The gateway supplies task data and mirrors the result; it cannot pin its own installation for a different node or regenerate the marker from current pool defaults.

Retain the provider's owning tooling workspace and its declared installed dependencies separately from the recipe library root. Sibling imports and local dependency links must remain usable from the retained copy without changing bundled recipe discovery or freezing the product checkout.

Migrate every active consumer before enabling the hosted cutover, then delete the replaced producer. Every pack consuming that producer is included. There is no project opt-in, compatibility shim or fallback to an unfrozen task. Existing tasks retain their original tooling and evidence.

### Public surface and consequences

The [hosted task specification](../reference/project-recipe-contract.md#hosted-task-initialization) defines node-local initialization, private transport, static-task boundaries and retries. The root CLI and gateway consume the existing `@farmslot/agent-runtime` task producer and `@farmslot/recipe-cli/harness` binding/verifier APIs. No second installer, task store, engine, writer or recorder is introduced. Content approval precedes implementation in this same PR.

## Amendment 6: Pool-selected harness versions, 2026-10-28

**Status:** Accepted by Arthur's direction through the lead, 2026-10-28. F191 supersedes the provider-version freeze in Amendments 3 and 5.

### Decision and rationale

A task's recorded harness version is a recommendation. New and existing runs use the runtime provider selected by their slot's pool. A different recorded version produces a warning and continues; it requires neither a receipt upgrade nor an operator exception. A stale gateway environment cannot override the pool's provider selection.

Preserve original task provenance and evidence. Record the package version, module, root and source fingerprint actually used, and retain the existing integrity checks on execution. Task scope, acceptance identities, terminal contracts and operator gates remain owned by their existing contracts. Non-provider retained inputs keep their existing integrity policy.

### Public surface and consequences

The existing recipe/task routes and `withTaskProjectHost` in `@farmslot/recipe-cli/harness` own selection and reporting. The recipe skill's executable resolver consumes that host instead of enforcing a second version lock. No new flag, provider registry or approval flow is added. The [runtime-provider specification](../reference/project-recipe-contract.md#pool-selected-runtime-providers) defines the warning and actual-execution record. Qualify the matching CLI and provider installations before rollout.

## Amendment 7: Task initialization after prepare, 2026-10-31

**Status:** Accepted by the lead under delegated amendment authority, 2026-10-31. Implementation: [#1615](https://github.com/deeeed/farmslot/pull/1615). Earlier decisions retain their status.

### Decision and rationale

Move Amendment 5's node initialization after prepare. Write-task still resolves the branch, template and ticket data, and freezes the exact input it would have submitted. It MUST NOT invoke the node producer. The task initializes once prepare has checked out and installed the slot, or before dispatch when prepare is skipped or absent. Step order is unchanged, and write-task does not sync the slot.

The producer imports the project's recipe provider from the slot checkout and retains its installed dependency closure. A slot left on an older branch therefore failed at write-task, before prepare could move it: three production runs refused with a missing declared dependency or a missing provider export. Static tasks follow the same path, so there is one initialization route.

### Public surface and consequences

No CLI command, flag, SDK export or private request field is added. The frozen input stays in the gateway task directory, never reaches the worker and is removed after initialization. A retry submits the same frozen input or verifies the completed initialization; it never renders the task again. The gateway tracks this with an internal `engineState.taskInit` run marker. Tasks initialized at write-task before this amendment are only verified. The [hosted task specification](../reference/project-recipe-contract.md#hosted-task-initialization) defines timing, transport and required checks.

## Amendment 8: Repin a branch-changed provider, 2026-10-31

**Status:** Accepted by the lead under delegated amendment authority, 2026-10-31. Implementation: [#1633](https://github.com/deeeed/farmslot/pull/1633). Earlier decisions retain their status.

### Decision and rationale

An operator MAY repin a task whose own checkout changed its recipe provider. Amendment 3 freezes the provider at task initialization, and verification never repins. That is right for packaged providers, but a provider inside the product checkout is often what the task changes. A task that adds bridge actions to such a provider cannot run its recipe through the harness, and only a harness run records the acceptance status that `mark complete` requires. Run ba397e2c stopped this way, and a fresh task would discard its checklist state and evidence.

The repin is explicit. Verification, resume and initialization still never repin. It runs only for a provider inside the task's recorded checkout, and only when the tooling it retains from the checkout differs in bytes from the previous pin. The rest of the recorded selection MUST match. The current receipt MUST verify first. Every refusal happens before mutation.

The repin adopts the branch's provider, including its task gates, so the operator reviews that provider change first. The command is an operator action by policy: the CLI cannot tell an operator from a worker using the same account. The task's frozen terminal contract and the gateway's gates still apply.

### Public surface and consequences

`farmslot task repin <task-dir>` is an operator command on the execution node, run while the worker is idle. It reselects the recorded project from the task checkout and retains the current inputs in a new pin through the same producer as initialization, with the installed CLI that runs the repin. `mark` then runs that CLI, while commands rendered into the task documents keep the previous pin's. It then replaces `inputs/recipe-binding.json`, `artifacts/harness-provenance.json` and the generated marker. Task documents, checklist state, acceptance identities and evidence are unchanged. The previous pin keeps the original receipt, and the new pin's authority file names it. Both retire with the task directory. The receipt schema is unchanged. `@farmslot/agent-runtime` exports `repinTask` and `@farmslot/recipe-cli/harness` exports `repinSelectedTask`. The gateway's task mirror is not refreshed: the node copy is authoritative and the gateway checks only that a receipt exists. The [retained-tooling specification](../reference/project-recipe-contract.md#task-identity-and-gates) defines the checks.

## Amendment 9: Bind a task created before its project gained a provider, 2026-11-05

**Status:** Proposed implementation of the operator-requested legacy task migration. Earlier decisions retain their status.

### Decision and rationale

Extend explicit operator `task repin` to verified unbound tasks whose handoff names the selected project and whose physical task directory belongs to that checkout's configured artifact directory. Preserve a nonempty recorded domain. The checkout-local provider must declare task gates. Existing bound-task restrictions remain unchanged.

A project can gain a provider after task initialization. Starting a separate task would lose its accumulated checklist and evidence. Migration therefore retains the configured provider through the existing pin producer, keeps the old pin and uses the existing recoverable receipt-first swap. It preserves task documents, previous checklist rows, signal state, acceptance identities and evidence. Verification and resume do not initiate migration.

If the project configures a CI check absent from the old task, append one unchecked deterministic row and freeze `ci.local_check` using the existing [ADR-064](064-deterministic-checklist-checks.md) producer. Existing terminal policy stays intact. The operator then invokes the normal generated mark; migration never runs validation or manufactures a passing receipt. The new pin retains the additional contract/checklist bytes for interruption recovery.

### Public surface and consequences

No command or flag is added. `farmslot task repin <task-dir>` remains an explicit operator action with verified provenance and location checks. The [project recipe contract](../reference/project-recipe-contract.md#legacy-task-provider-migration) defines the requirements. Installed dependencies of checkout-local tooling are retained in their own bounded workspace, including tooling below a runtime directory. Older receipt formats without `bindingIdentity` remain refused.

## Amendment 10: Reuse a pin's content check between marks, 2026-12-25

**Status:** Accepted by Arthur's direction through the lead, 2026-12-26. Implementation: [#3299](https://github.com/deeeed/farmslot/pull/3299). Earlier decisions retain their status.

### Decision and rationale

Amendment 3 has every mark read and hash the whole pin. A pin holds 19,000 to 44,000 files, so one mark spends 1.7 s of CPU there on an idle machine and about 5 s on a busy one, and a run makes about 44 marks (median). A mark of a run that has not ended, which neither can end its task nor names the last checklist row, MAY instead accept the last full check of that pin while no path, link target, device, inode, mode, size, mtime or ctime in it has changed. Any difference, or no record, means the full check. `task init`, `task verify`, `task closeout`, `task repin`, the launch preflight, the terminal marks, a mark of the last checklist row and any mark of a run whose signal is already terminal always read every byte. The mark command and its engine know when a mark did reuse a check. They then refuse to end the run, to mark the last row, whether or not that row completes the run, or to mark or start a run that has ended. That happens when the checklist or the signal changed after the CLI read it: the mark changes neither and asks for the same command again, which the CLI then judges by the current files. A mark verifies its pin once.

Between those points a change is detected through ctime rather than content. An unprivileged process cannot restore ctime, though a write through an open shared memory map moves it only later. A worker runs as the pin's owner, so this stays detection, not prevention, as in [ADR-039 Amendment 12](039-run-portable-bundles.md#amendment-12-2026-11-26-task-pins-follow-their-runs).

### Public surface and consequences

`verifyTaskExecutionProvenance` and `verifySelectedTask` accept `reuseContentCheck`, default false, and report an actual reuse through `onContentCheckReused`. No command, flag or receipt field changes. A pin gains one small file, `.content-check`, written empty with the pin and then overwritten in place, or replaced when it is missing, read-only or shared. It is the only file of a pin that marks change, and it is removed with the pin. The sharing pass skips it. A gateway older than this amendment does share it. The next mark that may reuse a check then gives the pin a private one, and the one after it records there, so both read every byte. Without a writable record every mark that needs a new check reads every byte; a readable one that still matches is used. Sharing pin files into the content store changes their ctime, as does linking or unlinking another pin's copy of the same file, so an affected task's next mark does a full check. Tasks pinned before this change keep running their own CLI, which reads every byte. The [retained-tooling specification](../reference/project-recipe-contract.md#task-identity-and-gates) defines the checks.
