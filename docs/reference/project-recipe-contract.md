# Project recipe contract

**Status:** Accepted normative specification, approved with [ADR-068](../adr/068-project-recipe-binding-and-conformance.md).
**Owner:** Farmslot maintainers

MUST, MUST NOT and SHOULD describe the intended contract. This specification extends [Recipe Protocol v1](recipe-protocol-v1.md), the [runtime capability contract](recipe-runtime-capability-contract.md) and the existing project/template/resource contracts. It does not claim that all migration gates are already implemented or validated.

## 1. Ownership

| Contract                      | Owner                                               | Project responsibility                                                                                                                     |
| ----------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Pack/project/pool declaration | CLI onboarding, protocol and slot-config            | Declare provider, app/domain and ordered library references; supply machine values through pool/slot configuration                         |
| Executable provider           | adapter-sdk runtime and recipe-cli host             | Implement project runtime/action behavior and domain authorization; return an engine only when the default needs a domain policy extension |
| Recipe library                | recipe-runner library loader and protocol manifests | Declare strict actions and reusable graphs with source ownership and versions                                                              |

There MUST be one resolved binding shared by direct and hosted commands. There MUST be one revision-bound report representation for static and live results. Resource leases MUST remain gateway-owned. No report, badge or CLI flag grants a lease, funding approval or permission to import discovered code.

## 2. Binding and defaults

Resolution order MUST be explicit flags, checkout runtime binding, pool slot, unique detection, then configured default. Resolution begins at the checkout Git root and then selects the declared app. Ambiguous project, app, runtime or target selection MUST refuse with candidates or a concrete repair instruction.

A retained task's checkout and its run/call application target are separate. An explicit application `--target` MAY name a sibling checkout without changing the recorded project, independently retained libraries or original task receipt. The invocation MUST report the actual application target. `RECIPE_TASK_DIR`, or its `FARMSLOT_TASK_DIR` fallback, binds acceptance artifacts to the task independently of that application target. An absolute task directory MUST NOT be discarded because it is outside the application checkout. Relative task paths retain the task-checkout boundary. Successful attempts remain contained by the task's existing artifact-selection rules.

The binding MUST include project, app/domain, runtime and requested platform, target checkout, selected pool slot when any, device/ports, provider and library references, and runtime/artifact directories. Explicit device or port inputs MUST NOT silently select a different leased target. Device mutation MUST never broadcast to all discovered targets.

Executable providers and library plugins MUST be configured or explicitly authorized before import. Metadata discovery alone MUST NOT authorize executable code. A declared repository library MUST name its owner and exact revision. Bundled libraries inherit their provider's identity. Local overrides MUST be explicit and visible in provenance.

Every run and check MUST use the same resolved provider and recipe bytes throughout the operation. Source/configuration drift detected during checking MUST fail the result. Generated runtime and artifact outputs may be excluded only through the existing guarded output-root rules; source files cannot be exempted merely to keep a report current.

In hosted project CLI runs (`farmslot recipe run` through `@farmslot/recipe-cli`), `commandHelperPaths` preflights `command` node helper tokens before execution: a command node's helper path MUST be a static path relative to the target (static absolute regular file paths are also accepted); tokens ending in `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.sh`, or `.py` are preflighted as regular files. Avoid shell-interpolated helper paths (`$(...)`), git object specs ending in script extensions (`git show <ref>:<path>`), and package-relative paths that do not resolve from the target root. Direct `@farmslot/recipe-runner` invocations outside the hosted CLI bypass this preflight unless the caller invokes `commandHelperPaths`.

## 3. Provider composition and lifecycle

`createProvider(context)` returns a runtime and MAY return an engine, `cancel`, `finalize`, and shared doctor/status/stop/logs command options. The host MUST validate provider-specific invocation grammar before calling the factory. A partially failing factory owns its own rollback; once a provider is returned, the host MUST await its finalization on success, refusal and failure.

The default engine MUST use existing graph, action, library, trust and artifact contracts. Projects MUST NOT implement a second graph executor, CLI parser, resource allocator or artifact validator.

Project hooks may contribute:

- Readiness checks, device views, checkout/feature-flag presentation and optional recorder readiness.
- Explicit repair callbacks and their next actions, only under `doctor --fix`.
- Runtime launch/reload/stop/log sources and owned companion cleanup.
- Domain action implementations, plugin policy and plan-bound funding authorization.

Ordinary doctor, discovery and plan modes MUST NOT repair fixtures, launch apps, claim mainnet ownership or execute actions. Report writes are ordinary output artifacts. `--fix`, lifecycle mutation, action calls and recipe execution are explicit operations. Source-build and verified-artifact launch modes remain project-owned capabilities and must retain their existing arguments and checks.

SIGINT, SIGTERM and SIGHUP MUST reach owned execution children. Cancellation MUST run authored teardown with a usable cleanup signal and then finalize provider-owned resources. Cleanup MUST NOT kill foreign processes or alter another run's slot. Closeout errors MUST remain visible; an unconfirmed remote closeout MUST preserve the existing gateway hold and MUST NOT be retried as a fresh execution.

Status MUST retain readiness, latest command and latest execution evidence pointers. A later plan or stop MUST NOT hide the latest recipe evidence. Failure evidence remains evidence of failure, never a success badge.

### Bridge installation (proposed Amendment 2)

**Status:** Proposed by [ADR-068 Amendment 2](../adr/068-project-recipe-binding-and-conformance.md#amendment-2-built-in-bridges-2026-10-14). This section is not a shipped capability until the amendment, implementation and coordinated release are accepted.

The existing `ProjectRuntime.harness` / `AdapterHarness` declaration in `@farmslot/adapter-sdk` MUST distinguish these forms:

| Declaration                                                 | Required members                                           | Meaning                                                               |
| ----------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------- |
| `kind: 'overlay'`, or the existing declaration with no kind | Existing `install`, `cleanup`, `verify` members            | The bridge uses the existing checkout overlay lifecycle.              |
| `kind: 'built-in'`                                          | Existing `verify` member; no `install` or `cleanup` member | The bridge ships in the application and requires no checkout overlay. |

Both forms retain existing verification arguments and restart behavior where declared. The SDK MUST validate through the existing `defineAdapter` / registry registration checks, including providers that return plain objects. Unknown kinds, a built-in declaration with installer/cleanup leaves, and incomplete overlay declarations MUST refuse before overlay effects. Missing members MUST NOT imply built-in mode. Headless runtimes retain their existing overlay exemption; built-in mode MUST NOT turn a UI runtime into a headless one.

For a built-in bridge:

- Default run/call healing MUST bypass only overlay-file installation. It MUST NOT create an overlay directory, delegate stamp or dummy installer, invoke an installer override, or rewrite the healing policy to `off`.
- Readiness and explicit verification MUST still observe the real runtime through the declared verifier and existing runtime checks. A missing or failed bridge MUST remain a failure; declaration alone is not live proof.
- Existing shared install/cleanup helpers, when exposed by a host, MUST report that no checkout overlay operation is needed and perform no file mutation. They MUST NOT certify runtime readiness or remove a prior overlay. No new public install/cleanup command is introduced.
- Launch, reload, owned stop, signals, cancellation, diagnostics, resource leases, recording and HUD behavior MUST retain their existing contracts. Capture still requires the recorder for the declared target; this declaration supplies no recorder or evidence exemption.

Overlay runtimes MUST retain existing installation, delegate validation, cleanup and bounded healing. Explicit `--heal off` retains its reproduction-preserving behavior for either form; it is not the default-healing compatibility test.

The public addition is the `AdapterHarness` discriminator in `@farmslot/adapter-sdk`, consumed by project providers and shared CLI handlers. Existing `defineAdapter` and `createAdapterRegistry().register` validate the same contract; no second parser, registry, host callback or CLI flag is added. Audiolab consumes the built-in form. Project providers remain responsible for bridge implementation and verification; shared code owns orchestration.

The SDK and CLI MUST ship compatible pre-1.0 minor versions before a provider adopts the new form. Providers MUST pin the qualified package versions, and rollout MUST qualify the actual shared host as well as the provider installation. The SDK ABI and artifact schema remain unchanged; old hosts are not certified for built-in providers. No SDK rename, compatibility alias or recorder migration belongs to this amendment.

Acceptance MUST prove default run and call on a real built-in UI bridge without overlay mutation, real verification failure when that bridge is unavailable, existing overlay install/cleanup and default-healing parity, malformed-declaration refusal, and unchanged explicit heal-off behavior. Use the public project loader and a registered owned target, then verify the released package/host combination. Unit tests alone do not close the live gate. The shared engine remains the sole trace, claim and artifact writer.

### Log view composition

`ProjectProvider.commandOptions.logs` MAY supply `LogsCommandOptions` from `@farmslot/recipe-cli/harness`. Its consumers are the shared `handleLogs` and project provider composition. The public types are:

```ts
interface LogsViewRequest {
  target: string;
  logFile: string;
  events: string;
  mode: string;
  signal?: AbortSignal;
}
interface LogsWindowRequest {
  target: string;
  logFile: string;
  signal?: AbortSignal;
}
interface LogsWindowResult {
  window: string;
  logFile: string;
  exitCode: number;
}
interface LogsCommandOptions {
  compact?(request: LogsViewRequest): Promise<number>;
  window?(request: LogsWindowRequest): Promise<LogsWindowResult>;
  announce?(request: { source: string; logFile: string; mode: 'compact' | 'full' | 'raw' }): void;
}
```

The shared handler MUST resolve and validate the source before calling either hook. It MUST prefer the named application source, retain the `app` selector, and refuse missing application output rather than substituting build logs. Hooks receive the resolved target and log path, not unvalidated CLI input. They MUST use the host signal and existing owned-child closeout.

| Invocation                      | Required behavior and consumer                                                                                                                                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `recipe logs --json`            | Operators and diagnostics get source metadata, with no follower or viewer window                                                                                                                                                                                         |
| `recipe logs` / `--events N`    | With a compact hook, human operators follow project events; explicit count overrides `RECIPE_LOG_EVENTS`, then20; explicit values retain legacy digit-only validation. Without that hook, the existing bounded raw default remains and `--events` refuses as unsupported |
| `recipe logs --full`            | Human operators get unfiltered output from the first line and the command exits; `--full --follow` keeps following, and raw `--lines N [--follow]` remains available                                                                                                     |
| `recipe logs --window [--json]` | Operators reopen the primary dev-server log window; JSON reports the window operation rather than starting a foreground follower                                                                                                                                         |

Ordinary JSON inspection MUST NOT call compact/window hooks. `--window --json` is an explicit window operation, as in the existing CLI. Window mode uses the first declared dev-server source, regardless of the selected application source, after the existing source-availability checks. It MUST refuse when that source or the window hook is absent. The provider MAY resolve its existing window name and ports, but MUST select only the explicitly handed-off or prepared run session. It MUST NOT create/kill a tmux server or session, choose an ambient session, or focus a window. It may replace only its own named log window, preserving the existing recovery contract and exposing command failures.

For compact display, the host forwards `RECIPE_LOG_UI_MODE` or `compact` to the provider hook. The project's existing event classification, formatting, count normalization and mode behavior MUST be preserved through the reused helper; this migration does not reinterpret zero or environment values. A runtime without a compact hook MUST retain the existing bounded 20-line default and opt-in `--follow`; it MUST refuse explicit `--events` as unsupported. Explicit `--lines` or `--follow` selects the existing raw-line path; `--events` with explicit raw-line selectors MUST refuse conflicting selection. `--full` keeps its existing raw precedence. The canonical `recipe-project.ts` grammar MUST register `--events <count>` and `--window`. It MUST distinguish an operator-supplied `--lines` from an omitted option: remove the Commander default and retain 20 in the handler, so invocation serialization cannot turn omission into an explicit raw selector. Regenerate the reference from that grammar. An absent window hook is an explicit unsupported operation, never a success.

The project provider MUST extract the compact/window calls once from its old handler into provider helpers, using the existing asynchronous streaming primitive. Both entrypoints may consume those helpers during Phase 2. A helper MUST NOT execute the legacy project logs command or delegate to the legacy handler. Provider grammar still runs before factory effects. Status/doctor/conformance do not open viewers.

The remaining provider log viewer also serves native/browser launch and injected browser scripts. Phase 3 MUST inventory and migrate those callers before extracting shared viewer/session mechanics or deleting old paths. Completion requires one generic implementation, project classification/policy only in the provider, and no legacy CLI alias or forwarding shim.

Acceptance requires legacy/shared compact output and count/environment parity, no JSON follower, observed appends, failed-source refusal, full raw output, and PID-only INT/TERM/HUP with complete child closeout. Public-CLI cases MUST prove that omission calls the compact hook, explicit `--lines`/`--follow` select raw output, `--events` is not rejected because of a synthesized default, and raw/event conflicts refuse. No-hook cases MUST prove a bounded 20-line default that exits, opt-in follow, and explicit unsupported-event refusal. Window command tests MUST use a fake tmux executable and prove exact run targeting, no server/session creation or destruction, no focus changes, and missing-session refusal. Actual existing-session window proof remains a separately coordinated live gate under the coordinated rollout plan; fake commands do not prove that live behavior.

## 4. Static and live conformance

Static conformance MUST validate declared recipe dependencies, effective parameters, manifest schemas/examples, handler availability and complete runner preflight, including authorization. It MUST NOT execute the recipe. A declaration without an implementation MUST fail when required by the checked invocation.

### Default static invocations

The optional `project.json` member `recipe.checks` declares the default static conformance invocations for that resolved project/app/runtime binding. It is metadata in the existing project declaration, not another provider or capability contract. Each entry MUST contain a nonempty `recipe` ref from the binding's composed libraries and MAY contain `params`, a JSON object. Defaults use the existing library resolver; they MUST NOT contain absolute or checkout-relative file paths. Explicit `--recipe` file behavior is unchanged. The array, when present, MUST be nonempty. Unknown entry members and duplicate refs after the existing ref normalization MUST be rejected. Different input sets for the same ref SHOULD use an authored wrapper recipe with existing `call` inputs.

For example, a configured provider with a bundled `smoke` recipe can declare:

```json
{
  "recipe": {
    "provider": { "module": "./provider.mjs" },
    "adapter": "headless",
    "checks": [{ "recipe": "smoke" }]
  }
}
```

Selection MUST follow these rules:

1. Explicit `--recipe` values replace the default list. Existing `--param` processing and its requirement for explicit `--recipe` remain unchanged; parameters MUST NOT silently merge into defaults.
2. Without explicit recipe selection, static conformance MUST use every declared default invocation with its declared `params`, or an empty parameter object when omitted. After JSON/type validation, these inputs use the existing recipe parameter/default validation and full dependency, handler and authorization preflight. No second semantic parameter parser is introduced.
3. With neither explicit refs nor declared defaults, the command MUST refuse and name both repairs: declare `recipe.checks` in the selected project, or pass `--recipe`. It MUST NOT select the first catalog recipe, enumerate the catalog as required invocations, guess missing inputs, or downgrade failed invocations to skipped/optional passes.
4. Invalid metadata MUST fail before executable provider import, including an empty array, malformed entry or duplicate ref. A well-formed default invocation that fails runtime preflight does not block checking a different explicit invocation; explicit selection still validates the project declaration itself.
5. Defaults MUST NOT grant mutation/funding consent, reset fixtures or acquire resources. Values needed for authorization remain governed by the existing engine/provider policy. Secrets belong in the existing provider/runtime configuration, not project metadata.

Default selection MUST NOT suppress the existing pack/library/schema/example, SDK/version or manifest-to-handler checks. It changes which concrete invocations receive complete preflight, not the validity requirements of the declared project and catalogs.

The report MUST bind the selected invocations, effective parameter identities and the complete project configuration. It certifies those checks, not every callable recipe. Changing default refs/params or configuration invalidates reuse through the existing identity checks. The report's result/identity meaning and serialization do not change; this amendment changes default selection only.

The public CLI and hosted execution continue to use the same binding and preflight. Gateway dispatch MUST still pass the chosen flow's explicit `recipe_checks`/`recipe_params`; project defaults MUST NOT add obligations to that flow or to Static Review. Live conformance still requires its existing explicit `--recipe`, disposable-target consent, named smoke/teardown assertions and allocation checks; defaults cannot activate a live run.

Before claiming the no-selection-flags acceptance gate, every prepared farm/sample in the rollout MUST declare its intended default checks, and the public command MUST pass with no target/project/library/recipe selection flags on that binding. An omitted declaration remains an explicit configuration refusal. Library applicability and other catalog invocations remain inspectable through normal discovery and explicit preflight; this selection policy does not conceal their failures when requested.

### Report identity and live evidence

A report identity MUST bind:

- Project, app, domain, runtime, requested target family, checkout and selected pool/device/port inputs.
- Checkout HEAD, dirty digest when applicable and a content fingerprint.
- Provider, library, configuration and shared implementation fingerprints.
- Selected recipe invocations and parameter digests.
- The execution trust inputs used by preflight, without exposing secret values.

Report schema version 1 contains `checkedAt`, `identity`, `status`, `mode`, `checks`, scoped `capabilities`, and resolution/provenance where available. A required check passes only with positive evidence. Missing, skipped and unsupported checks are distinct from a passing check. Static evidence includes the complete execution plan.

Live conformance MUST run one declared bounded smoke per requested target through the same public provider loader. It requires explicit disposable-target consent, a named runtime proof target and a named assertion in authored teardown. The default deadline is 120 seconds; the accepted override is positive and at most 300 seconds.

A standalone live target MUST be a disposable headless checkout. A pooled live target MUST name its existing owning run; the host MUST verify the gateway allocation and required resource health and observe ownership loss/disconnection. It MUST abort rather than acquire a lease or displace another run.

A live pass MUST retain and validate authored recipe/dependency resolution, trace, summary and artifact manifest, including runner provenance. The live evidence record names the smoke/teardown targets and hashes the retained files.

The report MUST record capture and HUD support for its checked target using the existing check entries `capture.support` and `hud.support`. These descriptive entries have `required: false`, with status `pass` and message `supported`, or status `unsupported` and message `headless` or `opaque`. They do not establish runtime proof. A broken advertised transport MUST fail validation, not become unsupported.

Recipe execution MUST default the HUD on where the target supports it. Live conformance MUST retain the proof-step observation required by that target and bind it to the execution, artifact manifest and live report's artifact hashes. On UI targets, a screenshot or recording shows the actual behavior; HUD intent is recommended so reviewers can identify the step. Missing HUD alone MUST NOT invalidate evidence, prevent a live pass or require a rerun. A registered handler, successful HUD command or trace marker alone does not establish behavioral proof. Headless or opaque targets record unsupported capture/HUD with the reason and MUST NOT receive fabricated UI proof. Selected capture requirements apply independently.

`--check-report` MUST recompute current identity/preflight and validate retained artifact bytes. Changed parameters, code, target, configuration or evidence MUST reject reuse. It MUST neither rerun the smoke nor overwrite the saved report. The report timestamp is provenance, not a grant of ongoing runtime readiness.

## 5. Selected-flow requirements and compatibility

The gateway MUST use the existing template selector and QA preset resolver. It MUST NOT infer requirements from a project name, numeric compatibility level or unrelated flow. Static Review keeps its existing template admission and MUST NOT acquire runtime QA requirements automatically.

Optional flat template metadata is:

| Field                             | Meaning                                                                                                   |
| --------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `recipe_checks`                   | Recipe refs whose complete preflight is required                                                          |
| `recipe_actions`                  | Action handlers that must occur in the successfully preflighted smoke plans                               |
| `recipe_capture`                  | Require capture action support in those plans                                                             |
| `recipe_hud`                      | Require HUD action support in those plans                                                                 |
| `runtime_capabilities`            | Existing resource-provider IDs required by the selected flow                                              |
| `runtime_capability_requirements` | Scalar JSON array of authored proof modes/reasons/acquire inputs; see Amendment 1 below                   |
| `recipe_params`                   | Proposed JSON object carried as a scalar in frontmatter and passed through the existing `--param` grammar |

Lists MUST contain nonempty names; capture/HUD fields MUST be booleans. Action/capture/HUD requirements MUST have an authored smoke in `recipe_checks`. They establish available handler support, not proof that a screenshot or HUD was produced at runtime.

`recipe_params` MUST decode as one JSON object. Each value MUST reach the CLI without type or quoting changes, including strings, arrays and nested objects. The gateway serializes values as JSON assignments and the canonical recipe parameter parser validates them; a second semantic parser MUST NOT be introduced. The same object applies to all selected refs, matching repeated CLI `--recipe` semantics. Different parameter sets SHOULD be composed through existing recipe `call` inputs in one authored smoke. Opaque QA skill inputs MUST NOT be guessed into recipe parameters.

For example, the existing flat frontmatter parser can carry:

```yaml
recipe_checks: [smoke]
recipe_actions: [example.read]
recipe_params: '{"expected":"hello, world","attempts":2,"items":["one","two"]}'
```

Preview MUST report missing requirements. Dispatch MUST recheck after prepare and before worker launch using the selected template's retained identity. Runtime resource support MUST come from the existing catalog; these checks MUST NOT acquire or release resources. A static check uses a separate contained report filename so it cannot replace retained live proof.

The shared compatibility model MUST expose:

- `registered`: a valid configured provider declaration exists.
- `recipeVerified`: current positive live evidence exists for the selected project/app/domain/runtime/target and required smoke checks.
- Each selected requirement as `declared`, `verified`, `failed` or `unknown`, with missing requirements and diagnostics.
- The checked revision, dirty digest, time and target scope.

Manifest presence alone MUST NOT establish handler coverage. Resource availability and preflighted capture/HUD support are declarations, not acquired-resource or visual-proof verdicts. A stale live report may lead to fresh static preflight, but the result MUST remain unverified for live execution and retain the refusal diagnostic.

Pure requirement validation and compatibility derivation belong in `@farmslot/protocol`. Gateway admission, Command Center and future Companion views MUST consume that model or its unchanged wire result. Renderers MUST clear retained results when their target/flow/profile or gateway identity changes and ignore late responses for prior selections. Existing resource lease controls remain the resource controller; no second lease panel or client-side admission implementation is introduced.

### Initial resource proof requirements, Amendment 1

This subsection is normative under the accepted [ADR-068 Amendment 1](../adr/068-project-recipe-binding-and-conformance.md#amendment-1-initial-resource-proof-requirements-2026-10-13). The amendment was approved on 2026-10-13; the accepted requirements above remain in force.

The optional flat metadata field `runtime_capability_requirements` MUST be a quoted scalar containing one JSON array. Each entry MUST use the existing `RuntimeCapabilityProofRequirement` shape from `@farmslot/protocol`:

```ts
interface RuntimeCapabilityProofRequirement {
  capabilityId: string;
  reason: string;
  mode: 'state' | 'visual' | 'mixed';
  parameters?: Record<string, unknown>;
}
```

For example, a flow reserving a catalog-declared browser for visual proof can declare:

```yaml
runtime_capabilities: [browser-cdp]
runtime_capability_requirements: '[{"capabilityId":"browser-cdp","reason":"Observe the selected application","mode":"visual"}]'
```

`recipeFlowRequirements` MUST decode this scalar once and expose its entries as `RecipeFlowRequirements.proofRequirements`. Missing metadata yields an empty array, not an inferred mode. The existing flat frontmatter parser MUST NOT become a nested YAML parser for this field. The accessor MUST reject invalid JSON, a non-array, unknown entry members, empty or padded provider IDs/reasons, invalid modes, duplicate provider IDs and non-object `parameters`. When the field is present, its provider IDs MUST exactly cover `runtime_capabilities`; extra or missing IDs refuse. An empty array is valid only with no declared resources. An absent field remains parseable for retained legacy tasks; it does not authorize first dispatch.

`parameters` are acquire inputs, distinct from `RecipeFlowRequirements.params`, which remain smoke inputs. The accessor MUST preserve JSON value types and MUST NOT interpret shell commands or interpolate strings. Portable template data MUST NOT contain machine names, absolute home paths, literal device identities or secrets. Node/device values come from the existing pool/slot binding and catalog authority. Provider parameter schemas, recording target identity and device ownership MUST be validated by their existing owners before any provider action. Omitted parameters mean no template-supplied inputs, not permission to guess missing required values.

The effective requirements MUST follow these rules:

1. Use only the canonically selected, revision-bound template for a fresh dispatch and the retained task/checklist declaration for an existing execution. Later template edits MUST NOT change that execution's obligations. Static Review remains independent of runtime requirements.
2. For each declared resource, use the matching requirement from an existing valid run/slot-owned proof plan when present. Its explicit retarget parameters remain authoritative; template defaults MUST NOT overwrite, merge into or undo them. Its mode MUST match the selected declaration's mode when that declaration is present. A mode conflict, duplicate requirement or foreign plan MUST refuse with the existing recovery guidance.
3. For a resource absent from the run plan, use its validated template requirement as the initial input. Preserve unrelated stored requirements and dependency parameters. An IDs-only declaration with no matching valid stored requirement MUST refuse with the resource ID and the missing authored proof mode before acquire/release or worker delivery. It MUST NOT infer mode from provider names, catalog availability, capture/HUD flags or recipe parameters.
4. Read-only preview/admission and compatibility display MUST consume the same pure validation result. When a run owner exists, admission MUST resolve modes against that run's valid stored plan per rules 2 and 3, including warm/nudge reuse. A resource satisfied by a valid stored requirement MUST NOT appear in `missingRequirements`. A run-less preview MUST display an IDs-only resource as requiring an authored mode; initial dispatch without one still refuses under rule 3. These reads MUST NOT create/update a plan, acquire a resource or execute its health/repair hooks. Display the required mode and concrete missing/conflicting requirement; a valid declaration is at most `declared`, never acquired ownership or verified live evidence.
5. After core prepare and target binding, the ADR-065 consumer MUST pass the effective requirements through the existing posture/registry path. Only that path may persist the existing proof plan and acquire resources. Existing schema/target checks, dependency ordering, parameter freezing, ownership, health, rollback and generation/restart fences remain mandatory. A valid mode MUST NOT bypass another refusal.

No additional proof-plan representation, store, CLI flag or project-specific acquisition loop is introduced. ADR-068 owns the declaration/accessor, read-only admission and shared display projection; ADR-065 owns its acquisition/recovery consumer. Harnesses retain provider schema/action extensions and inherit this behavior. `RecipeFlowRequirements.proofRequirements` and the extended `recipeFlowRequirements` are protocol exports consumed by those gateway paths; clients consume the shared compatibility result. This additive pre-1.0 API requires a minor protocol release and coordinated consumer pins, with the existing reviewed-release and registry gates. No conformance report schema or proof-mode semantics change.

Acceptance MUST cover a first dispatch with no pre-created plan, each authored mode, explicit acquire inputs and omitted optional inputs, malformed/partial/duplicate declarations, provider-schema/target refusals, zero preview effects, retained IDs-only recovery and warm/nudge admission with a valid stored plan, preserved explicit retargets, mode conflicts, and pinned declarations across replay/restart. A live gateway proof MUST start without a plan or held lease and observe acquisition plus health before worker delivery, using one real owned provider and normal cleanup. A pre-seeded plan or mocked acquisition alone does not prove first-dispatch completion.

## 6. Library references and cutover

The final composed-library interface MUST resolve `<library>/<ref>` to the named library. A bare ref MUST resolve only when unique across the composed set; ambiguity MUST list candidates. Exact qualified-ref overrides follow declared source precedence and MUST retain winners and shadows in describe/conformance/provenance. Cross-library dependency closure, version requirements and trust MUST be checked before effects.

The SDK contracts are `ProjectRuntime`, `ActionCatalog`, `ActionHandler` and `RecipeEngine`. Exports, imports and documentation MUST use these names consistently. Type renames MUST NOT independently rename protocol action IDs or unrelated wire fields. Compatibility aliases and deprecation shims MUST NOT remain.

Before deleting old binaries or command glue, every moved/removed command, flag, export, doctor check, environment variable and script MUST have an old-to-new mapping with parameter translation and a tested consumer, or an unused-reference proof. Project authorization, plugin fencing, device targeting, source/artifact checks, closeout and signal teardown MUST have provider/engine homes first.

The final `farmslot-recipe` binary and superseded user-facing harness/project-hook routes MUST be removed after that audit and live equivalence proof. Remaining gateway consumers MUST reach the canonical host. Obsolete recipe-harness code may be deleted only after the same caller audit.

## Public surface

### CLI

The canonical command grammar MUST generate help, completions and the CLI reference shipped with Phase 2. Provider-owned grammar remains the source for project-specific options.

| Command/flags                                                                                           | Named consumer and guarantee                                                                                                                   |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `recipe status`                                                                                         | Operators and task tooling; readiness, journal and evidence pointers                                                                           |
| `recipe launch [--verify]`, `reload`, `stop`, `logs`                                                    | Pack/workflow lifecycle callers; selected target and owned cleanup                                                                             |
| `recipe actions [query] [--action name]`                                                                | Operators and recipe authors; declared discovery and exact detail                                                                              |
| `recipe call <action> [key=value]`                                                                      | Single-action callers; same authorization and finalization as graphs                                                                           |
| `recipe run <ref\|file> [key=value] [--list\|--describe\|--plan]`                                       | Operators, libraries and hosted execution; complete resolution/preflight before effects                                                        |
| `recipe artifacts [dir\|task] [--validate] [--format markdown]`                                         | Evidence/review consumers; existing artifact validation and rendering                                                                          |
| `doctor [checkout]`, `--target`, `--expect-live`, `--print-ready`, `--all-devices`, `--action-manifest` | Operators and project health hooks; shared readiness with project options                                                                      |
| `doctor --fix [--json-stream]`                                                                          | Explicit operator repair; bounded owned children and one terminal result after finalization                                                    |
| `doctor --conformance [--recipe ref] [--param key=value]`                                               | Authors check declared defaults or explicit invocations through full preflight; gateway admission supplies explicit selected-flow requirements |
| `--live --disposable --smoke-target id --teardown-target id [--run id] [--live-timeout-ms ms]`          | Live conformance; explicit target ownership, observed effect and cleanup                                                                       |
| `--check-report path`                                                                                   | Gateway/author report reuse; current identities and artifact bytes required                                                                    |
| `--report-name name.json`                                                                               | Gateway dispatch preflight; separate artifact without overwriting live proof                                                                   |
| `--artifacts-dir`, source trust/kind and `--approve-plan`                                               | Existing output/authorization consumers; retain engine and project policy, never infer approval                                                |
| Project/registry/app/domain/library/provider/slot/device/port selection options                         | Direct CLI, pack and hosted callers; use the one binding and existing authorization rules                                                      |

The referenced grammar inventories exact selection/provider flags. This specification changes no authority by merely grouping them. Conformance-only switches MUST require `--conformance`; readiness repair/probe switches MUST NOT be mixed with it. `--report-name` MUST be a contained JSON filename and MUST NOT be combined with `--check-report`.

### SDK exports and extension points

| Owning package                 | Public surface                                                                                                                                         | Named consumer                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `@farmslot/adapter-sdk`        | Runtime/ActionCatalog contracts; optional `AdapterReadiness.recorder` until the coordinated naming cutover                                             | Project recorder readiness and other project runtime providers                                                                |
| `@farmslot/recipe-cli/harness` | Existing `resolveProjectContext`, `loadProjectProvider`, `withProjectRecipeHost`, `ProjectProvider`; optional doctor/status/stop/logs `commandOptions` | Public CLI and executable project providers                                                                                   |
| `@farmslot/recipe-cli/harness` | Shared `handleDoctor`, `handleLaunch`, `LaunchCommandOptions`, `handleLogs`, status/reload/stop handlers                                               | Public lifecycle CLI; harnesses inherit mechanics and supply runtime hooks                                                    |
| `@farmslot/recipe-cli/harness` | `LogsCommandOptions`, `LogsViewRequest`, `LogsWindowRequest`, `LogsWindowResult`                                                                       | Shared logs handler and project compact/window provider helpers; same pre-1.0 release policy below                            |
| `@farmslot/recipe-cli/harness` | `LogsCommandOptions.announce`: called with the source, log file and mode before a live follow, never under `--json`                                    | Host CLIs built with `createHarnessCli`                                                                                       |
| `@farmslot/recipe-cli/harness` | `ReadinessViewOptions.journal?: boolean`, default true; `false` drops the journal fields and lines from status                                         | Host CLIs built with `createHarnessCli`                                                                                       |
| `@farmslot/recipe-cli/harness` | `DoctorFixResult`, asynchronous doctor repair contract, `doctorReady`, `renderDoctorRecorder`                                                          | Shared readiness and project doctor composition                                                                               |
| `@farmslot/recipe-cli/harness` | `HarnessHost.doctorCommand`, host journal configuration, `readLatestProofJournal`                                                                      | Public recovery hints, status and artifact defaults                                                                           |
| `@farmslot/recipe-cli/harness` | Existing conformance identity/check/write/reuse APIs and extended runtime-proof validation                                                             | Root doctor and retained evidence verification                                                                                |
| `@farmslot/recipe-cli/harness` | Existing contained-path helper exposed as `isPathWithin`                                                                                               | Root doctor's retained artifact containment check                                                                             |
| `@farmslot/recipe-runner`      | Existing graph/library/trust APIs and `digestFileWithinRoot`                                                                                           | Default engine and artifact-byte binding                                                                                      |
| `@farmslot/protocol`           | `ProjectRecipeConfig.checks` and its existing declaration validator/schema                                                                             | Project packs declare default static invocations; the resolved binding and root doctor consume them                           |
| `@farmslot/protocol`           | `RecipeConformanceLiveEvidence`, report/check/scope types, `RecipeFlowRequirements`, `RecipeProjectCompatibility`, `conformanceChecksPass`             | CLI, gateway and compatibility consumers                                                                                      |
| `@farmslot/protocol`           | Proposed shared `recipeFlowRequirements` and `recipeProjectCompatibility` validation/projection                                                        | Gateway selected-flow admission; thin clients consume the resulting model                                                     |
| `@farmslot/protocol`           | `RecipeFlowRequirements.proofRequirements` and `resolveRecipeProofRequirements`                                                                        | Gateway admission and ADR-065 preparation share declaration/stored-plan precedence; clients consume required-mode diagnostics |

Gateway preview carries optional `recipeCompatibility`. The existing hosted hook result may carry a validated conformance report during migration. Internal conformance options MUST NOT be supplied by untrusted wire fields or bypass project/slot matching, pool environment, cancellation and closeout tracking.

Each project retains its own funding, fixture, plugin, device and collector policy. Its provider consumes shared command options and optional recorder readiness; its engine consumes the same scoped trust/cancellation path. Other harnesses can omit unsupported hooks and inherit the default engine. They MUST NOT copy generic orchestration to fill an absent capability.

### Stability and versioning

Existing published APIs retain their accepted behavior until the coordinated cutover. Proposed additions are experimental until reviewed release commits, CI and package checks pass. New pre-1.0 SDK features and breaking type renames receive minor releases; unchanged dependants receive required coordinated pin updates. Shared manifests, lockfiles and release versions require a reviewed release proposal before editing/publication. Registry-only consumer checks MUST prove dependency closure; a local source override cannot substitute for published dependencies.

A schema-v1 report may add optional data without changing existing meaning. Incompatible semantics require an explicit schema transition. The generated reference MUST change with the canonical grammar. No flag or SDK export may ship without the consumer named here or in an approved revision of this specification.

## 7. Acceptance gates

| Gate                 | Required evidence                                                                                                                                                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Binding/preflight    | Headless project success; ambiguous target/provider refusal; missing handler failure; changed identity or parameter refusal                                                                                                                          |
| Default conformance  | Declared checks pass without selection flags on every prepared farm/sample; explicit selection overrides; absent/invalid defaults, missing parameters/handlers and changed report identities refuse; no import/effect during invalid metadata checks |
| Direct/hosted parity | Same provider/recipe identities on the same target; mismatch refusal; retained evidence and confirmed signal closeout                                                                                                                                |
| Lifecycle/readiness  | Old/new field and behavior mapping, runtime launch/verify where supported, owned stop/collector cleanup, read-only status/doctor, explicit repairs                                                                                                   |
| Live conformance     | Actual effect, positive assertion, authored cleanup assertion, complete validated artifact bytes, no lease takeover; captured proof-step behavior verified; HUD intent recommended on supported targets, explicit capture/HUD support recorded       |
| Selected flow        | Static review independent of runtime QA; required recipe/action/resource/parameter failures; no cross-target or cross-domain verification                                                                                                            |
| UI                   | Actual browser interaction/rendering plus real gateway-backed dispatch evidence; late results cannot certify another selection                                                                                                                       |
| Tutorial/docs        | A fresh reader follows only the tutorial through passing live conformance and one real dispatched run reaching its gate; every point of confusion becomes a doc fix                                                                                  |
| Cutover              | Complete old-to-new/unused map, live differential outcomes and artifact shape, callers migrated, obsolete binaries/routes/aliases removed                                                                                                            |
| Release              | Exact-head independent approvals, green required CI, package/import/archive/registry checks, coordinated publication and installed validation                                                                                                        |

The target matrix MUST cover each declared project runtime and target independently, including headless, browser, native simulator and physical-device rows where supported. Each phase needs a real dispatch reaching its gate for every adopter and selected flow. A verified row does not establish another row. Record baseline failures and unresolved targets without inflating evidence.

Unit/fixture tests support regression diagnosis but cannot replace those live rows. Default tests must stay under five seconds each and suites under five minutes; longer runtime proof belongs in the manual live tier. Tests MUST NOT start or kill a real tmux server. No shared build output may be rewritten under readers.

## Shared helper commands

**Status:** Accepted under ADR-068 Amendment 3. Implementation: [#1136](https://github.com/deeeed/farmslot/pull/1136). Installed consumers require the matching shared-package release.

### Public surface

| Canonical command                                               | Replaces                                       | Named consumer                                                  |
| --------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------- |
| `farmslot task init`                                            | Project `task init` and `pin`                  | Task-template initialization and executable-resolution wrappers |
| `farmslot task verify`                                          | Private executable/receipt verification        | Task execution wrappers before invoking the frozen entry        |
| `farmslot task <mark\|closeout>`                                | Project `checklist mark`, `checklist closeout` | Generated task markers and closeout wrappers                    |
| `farmslot review <checklist\|domain>`                           | Project `review checklist`, `domain`           | Review workflows and domain-selection callers                   |
| `farmslot recipe quality <build\|plan\|advise\|advisor-status>` | Project `recipe-quality` operations            | Recipe authoring and quality-artifact consumers                 |

The canonical grammar MUST retain each referenced operation's argument mapping, output fields, exit codes and refusal behavior. It MUST preserve task/template selection, role-specific checklist and signal targets, subtask handling, incremental review base/since ranges, domain and parity resolution, quality guidance and explicit advisor policy. Root controls retain their meanings. Validation MUST precede provider effects; generated help and references MUST use that grammar. There MUST be no second public `checklist` or `recipe-quality` alias.

`@farmslot/recipe-cli/harness` owns these additive provider options and exports, consumed by the root CLI and project provider composition:

| Surface                                                                      | Contract                                                                                                                                                                     |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ProjectProvider.commandOptions.task?: ProjectTaskCommandOptions`            | Extends `TaskInitCommandOptions` and `ChecklistCommandOptions`, with required `stepGates: readonly ChecklistStepGate[]`                                                      |
| `ProjectProvider.commandOptions.recipeQuality?: RecipeQualityCommandOptions` | Existing builder and optional advisor subcommands; `guidance?: string` carries project quality text                                                                          |
| `ProjectProvider.commandOptions.review?: ReviewCommandOptions`               | Project rule data: `baseRules?: string`, `runtimeIds?: readonly string[]`, and `parityRuntimeIds?: Readonly<Record<string, string>>`                                         |
| `ReviewCommandOptions` hooks for host CLIs built with `createHarnessCli`     | `libraries`, `resolveLibrary`, `defaultDomain`, `domainCommand`, `usage`, `runtime`, `header`, `verdictRule`, with the exported `ReviewLibrary` type; a binding ignores them |

Generic parsing, task-directory production, marking, quality validation, domain matching and review rendering MUST have one shared implementation. Existing template/library resolution remains authoritative. Providers retain project gate predicates, closeout policy, supported runtime IDs, parity mappings and rule text. They MUST NOT invoke their retired CLI or copy a shared handler.

`ReviewCommandOptions.parity` MAY supply the existing project reference resolution and parity rules. The synchronous callback receives `{ runtime, target, hasParityGuide }` from the resolved binding and authorized library. It returns `steps: readonly string[]`, optional `reference: { adapter: string; root: string; source: string }` and optional `referenceMissing: string`. A project provider can use this hook to reuse configured/sibling checkout discovery and its reference-read-only and consumer-compile rules before migrating review callers. The shared handler renders the returned rules and retains the reference metadata and diagnostic in JSON; it MUST NOT substitute environment-only resolution for an explicit project result. Without this callback, existing parity mappings and output remain unchanged. The hook MUST remain read-only and MUST NOT acquire resources, fetch libraries or modify reference checkouts.

### Task identity and gates

Task initialization MUST freeze the actual Farmslot executable and implementation identity alongside the existing resolved provider, library and configuration identities in the task's execution provenance. The shared producer and provenance verification belong to `@farmslot/agent-runtime`; the recipe host supplies its existing binding and identity data. A provider package MUST NOT be recorded as the CLI executable. New wrappers MUST use the shared verifier, replacing their private resolver implementation.

`@farmslot/agent-runtime`'s task producer owns pin creation and retention. The gateway's run retention removes a pin once its task directory is gone (ADR-039 Amendment 2, [settled-run retention](retained-run-artifacts.md#settled-run-retention)). An existing project harness pin implementation MUST move/generalize there, with package and source selection supplied by the resolved binding. The CLI distribution/layout comes from the immutable snapshot installation stage in `scripts/deploy-node.sh`; task pinning retains that verified distribution and its dependencies, rather than creating a second CLI installer. `task init` owns this operation. A skill's private executable resolver moves to `task init`/`task verify`; its private pin implementation retires after caller migration. A harness that keeps its own pin command delegates to the same task producer and keeps no second implementation.

Every frozen implementation input MUST be retained immutably for the task lifetime before generating the marker and receipt: CLI, required shared implementations, provider code/dependencies, canonical libraries and selected configuration bytes. Reuse package installations and task-owned input snapshots; paths to mutable working checkouts alone are insufficient. This adds no global registry. Global CLI pruning, provider rollouts, library pulls and mutable pool updates MUST leave the selected retained inputs usable. Task callbacks resolve those retained provider/library inputs while product and task-recipe source remain editable.

The existing `artifacts/harness-provenance.json` receipt retains its `schemaVersion`, `package`, `source`, `resolvedExecutable`, `entrySha256`, `packageTreeSha256` and `recordedAt` fields and their meanings. New initialization adds `bindingIdentity: TaskRecipeBindingIdentity | null`. `null` means an unbound static task, not an omitted project check. A resolved project binding MUST NOT be discarded to obtain that mode. Missing identity in an older receipt MUST NOT be interpreted as a new unbound task.

`TaskRecipeBindingIdentity` projects the existing `RecipeConformanceIdentity` fields `project`, `app`, `domain`, `adapter`, `target`, `provider`, `implementation`, `libraries` and `configuration`. It excludes `checkout`, `invocations`, `selection` and `trustDigest`: ordinary source and task-recipe edits MUST remain possible. Per-execution reports still bind the current checkout, invocation, resource selection and authorization. The host reconstructs expected tooling identity from retained selected inputs, so new pool defaults MUST NOT reselect a retained task's provider. Configuration verification uses the retained recipe-binding inputs, rather than later unrelated edits to mutable pool records.

`@farmslot/agent-runtime` exports `TaskRecipeBindingIdentity`, `TaskExecutionProvenance` and `verifyTaskExecutionProvenance(taskDir, expectedBindingIdentity)`. The verifier returns the checked receipt or refuses before mutation; it checks the recorded executable/package/source bytes and the supplied tooling identity. Root `task verify`, marking and closeout consume it. Execution wrappers use `task verify --json` through the trusted installed CLI before invoking the verified frozen entry; they MUST NOT first execute a path supplied by an unchecked receipt. Recorded sources remain subject to existing configured/operator-authorized source policy; self-declared hashes alone do not authorize new executable code.

Generated markers MUST target the frozen CLI's `task mark` operation. A bound project's provider MUST opt into task composition through `commandOptions.task` with an explicit `stepGates` array; absence is unsupported. A provider without project gates declares `[]`. A provider with existing gated templates MUST supply its existing predicates and closeout policy, verified by old/new refusal checks; it cannot replace them with `[]`. The framework uses these existing provider declarations, not inferred or new template gate metadata. Explicit caller options retain their existing authority; they MUST NOT waive required gates. Marking and closeout MUST verify recorded identities before changing task state and preserve project checks, required quality evidence, closeout refusals and explicit sharing consent. Missing required provider hooks MUST refuse; an ungated generic fallback is invalid. Helpers MUST NOT acquire resources, repair a runtime or manufacture recipe proof to satisfy a gate. Unbound static task creation remains supported with explicit template inputs; it does not imply project support.

Verification reads every retained byte by default. `task init` on an initialized task, `task verify`, `task closeout`, `task repin`, the worker launch preflight and any mark that can end the task or a child of it (`complete`, `no-change`, `blocked`), that names the last row of the checklist it marks or that finds the signal it would mark already terminal MUST do this full check. Under ADR-068 Amendment 10, any other mark MAY reuse the last full check of its pin instead of reading the files again:

- Such a mark, once its whole provenance check has passed with a full read, stores one fingerprint in the pin's own `.content-check`. A failed provenance check stores no fingerprint; a later checklist or provider refusal does not discard a passed one. The fingerprint covers the `@farmslot/agent-runtime` version, the record format and, for every entry of the pin except the record (the pin directory and `provenance.json` included), its path, link target, device, inode, mode, size, mtime and ctime.
- A mark that reused a check MUST NOT end the run, mark the last row, or mark a row of or start a run that has ended. The mark engine is told whether the check was reused, not whether it could have been. On a reused one it refuses `complete`, `no-change`, `blocked`, a child's `complete` and `blocked`, and a numbered mark whose row is the last one by then, because the checklist changed after the CLI read it. It does so whether or not that row completes the run, on the same reading of the checklist it would otherwise write back and judge a rewritten proof by. When the run has ended since the CLI read its signal, both the command and the engine refuse a numbered mark or `start`, before a recorded claim is restated or the run resumed. A refusal comes before any change to a checklist or signal and asks for the same command again, which the CLI then judges by the current checklist and signal. One mark verifies its pin once and never retries itself. A row of a child's checklist is not the last row of the task's.
- A later mark walks the pin again and compares. A missing, unreadable or different record, including any added, removed, replaced or touched entry, means a full check. Only that check decides whether the content changed.
- Receipt, manifest, containment, relocation, binding, package name and version, and entry-hash checks run on every mark, and the task's own `inputs/recipe-binding.json` is always read.
- The pin producer writes the record empty. Such a mark overwrites it in place, and first replaces a file or link there that is missing, read-only or shared with another pin. Where it can be neither written nor replaced no check is recorded, but a readable record that still matches is used.
- No check is recorded when an entry changed less than 0.1 s before it (2 s where the filesystem keeps whole seconds), since a later write could then leave the same ctime, or on a filesystem where restoring mtime also restores ctime.

Between full checks, tamper evidence therefore rests on ctime, which an unprivileged process cannot set, instead of on content. It does not cover a process that sets the system clock, writes the raw device or rewrites the record; the last could already rewrite the pin's `provenance.json`. A write through a shared memory map shows only once the system updates ctime, on macOS when the map is synced or closed. A callback that must have content evidence calls `verifySelectedTask(taskDir)`, whose default is the full check.

Existing tasks and receipts MUST retain their recorded meaning. The receipt's `schemaVersion` remains `1` for the additive field. For older receipts lacking `bindingIdentity`, new `task verify`, mark and closeout MUST return a typed legacy-receipt refusal without mutation; the original pinned marker remains unchanged and usable. The new commands MUST NOT automatically forward to a legacy CLI.

Verification MUST NOT silently repin a task, rewrite markers, regenerate acceptance identities or replace retained evidence. This amendment introduces no in-place identity upgrade or implicit rebinding on resume. Missing or changed retained inputs refuse; restoring their exact recorded bytes through the owning installation mechanism preserves the receipt. Artifact schemas and selected engine publication remain unchanged.

ADR-068 Amendment 8 (proposed) adds one explicit operator repin, `farmslot task repin <task-dir>`, for a provider inside the task's recorded checkout. It first verifies the current receipt. It reselects the recorded project from that checkout and refuses before mutation in these cases: the provider is outside the checkout; the provider declares no task gates; the project, app, domain, adapter, target, library names and paths, pack root, checkout, provider reference, module, root, export or version, action manifest, or runtime and artifact directories differ; or the tooling it would retain from the checkout (outside the task directory) has the same bytes as the previous pin's. Retained digests do not depend on paths or Git state, so a product commit, a HEAD move or uncommitted edits kept since initialization are not provider changes, and a rebuilt retained delivery file is. That last check runs before the new pin exists. Configuration bytes and the CLI follow the current installation, as at initialization. It retains the current CLI, provider, libraries and configuration in a new pin through the same producer as initialization, carrying forward any other producer inputs. It stages the replacement selection and receipt beside the originals and renames them into place after the new pin exists, receipt first. Rerunning `task repin` after an interruption between the two renames installs the selection that the receipt's pin staged, follows the marker and reports the completed repin. It rewrites `mark` only when the marker is still the generated shim for the previous pin. Task documents, checklist and signal state, acceptance identities and evidence are unchanged. The previous pin keeps the original receipt; the new pin's `provenance.json` records `previousPin`. Retention retires both pins with the task directory. Verification, resume, `task init` and hosted initialization still never repin.

### Hosted task initialization

Status: Accepted under ADR-068 Amendment 5, 2026-10-16. Implementation: [#1186](https://github.com/deeeed/farmslot/pull/1186). Initialization timing is proposed under ADR-068 Amendment 7. Existing accepted requirements remain in force.

The gateway MUST initialize a new hosted task through the execution node's immutable CLI and the existing `@farmslot/agent-runtime` producer. Initialization MUST run after prepare has checked out and installed the slot, or before dispatch when prepare is skipped or absent: the producer imports project tooling from that checkout. Write-task freezes the request input and MUST NOT invoke the producer. The gateway MUST NOT retain its own executable for a remote worker. Provider authorization, `projectTaskExecution` selection and required `commandOptions.task` gates MUST precede task emission. The CLI, provider, libraries, selected template and configuration MUST be retained before rendering tooling commands; those commands and the fixed marker MUST reference the retained inputs.

Provider execution retention MUST be independent of recipe-library discovery. For a project-path provider, the nearest containing `package.json` within its authorized checkout declares its owning tooling workspace; no new project configuration field is added. Use its existing `files` allowlist when present; a manifest at the product root MUST supply a bounded tooling-source list. Retain that workspace's tooling sources and the resolved installed dependency closure declared by its manifest, including transitive and local/workspace dependencies. Preserve relative imports and package resolution inside the retained layout. The workspace replaces the narrow provider input, with the provider path mapped inside it, rather than adding a competing narrow copy. Keep the selected provider root, bundled library root and qualified recipe references unchanged; a wider execution closure MUST NOT become another recipe search root.

`TaskExecutionInput.dependencyRoots?: readonly string[]` from `@farmslot/agent-runtime` lets `projectTaskExecution` select provider workspaces from the existing `inputs`; it adds no project configuration or receipt field and follows the same minor-release gate. Use the existing task-input retention and verifier, recording source-to-retained mappings and content digests for this closure in `retainedInputs`. The existing copier MUST relink declared dependencies across retained inputs, with every link resolving within the retained closure. Missing or escaping dependencies refuse before emitting a usable marker. No dependency install or fallback to mutable source is permitted. Retention MUST NOT snapshot the enclosing product checkout, unrelated workspace packages, ambient dependencies, task/artifact/runtime output, caches or credentials. If the nearest manifest cannot delimit the required tooling closure, including a type-only manifest that omits sibling imports, initialization refuses instead of widening to the product checkout. The same descriptor accepts `excludedRoots?: readonly string[]`; the project host and static hosted initializer supply their configured task/output roots so previous runs never enter the retained tooling. Project owners declare a bounded tooling workspace and its dependencies during pack migration. Required qualification initializes a scratch task, changes or removes the original tooling, then runs a harmless numbered mark through the frozen provider while proving nested recipe references still resolve from the unchanged provider/library root inside the retained copy.

Private `farmslot internal task-init <input-file>` is the gateway transport consumer. Its bounded, temporary JSON request supplies task/template data and existing control-plane additions, not an executable, pin destination, provider authorization or gate override. The node validates the request and derives tooling from its configured installation and project selection. The command calls the shared task producer; it MUST NOT implement another renderer or marker. The request is transport, not a second task record, and MUST be removed on every exit path. Until initialization the gateway keeps the frozen input as pending transport in its own task directory; it is never copied to the worker and is removed once the node result is mirrored. No new public task alias or binary is added. Shared SDK exports retain their existing package ownership and versioning; any additive SDK change requires a reviewed minor release and coordinated consumers.

The private request is version-1 JSON, at most 8 MiB: `version`, `slotId`, `binding` (`project` or `static`), `task`, `template`, optional `taskDocumentAdditions` and optional `templateProvenance`. `task` uses `TaskInitSpec` data fields without `execution`, `markCommand` or `template`. `template` supplies `sourceId`, `id`, `sha256` and `selectionReason`; the node resolves these through its configured catalog and checks the selected source bytes. Roots and canonical tooling variables are derived there; request variables MUST NOT override node-derived tooling commands. `handoff.attemptId` is the existing run ID and `taskDir` belongs to its selected checkout. Additions are existing gateway Markdown sections, not another checklist or acceptance registry. Return the standard CLI envelope with `TaskInitResult` in `data`; invalid requests use a typed usage refusal. The private wire format belongs to the root CLI. `executionTemplateCatalogFlow` from `@farmslot/agent-runtime` shares existing QA-profile flow selection between this command and gateway previews. The shared producer consumes `applyArtifactOnlyTaskPolicy`; gateway evaluation also consumes the moved `assertArtifactOnlyTaskGuard` and `evaluateArtifactOnlyTaskGuard` from that package. These additive exports follow the same minor-release gate. The existing `isTemplateProvenance` and `isExecutionTemplateReference` validators from `@farmslot/protocol` are shared with this private command, avoiding a second metadata validator; their additive exports require a reviewed minor release.

Under ADR-049 Amendment 4, configured env-rooted template catalogs
are a narrow external-source exception to ADR-035. Remote support bundles MUST
place catalog Markdown under reserved
`projects/<project>/.execution-template-catalog/` and the version-1 descriptor
at `projects/<project>/.execution-template-catalog.json`. Declared support paths
MUST NOT collide with these paths.

The descriptor records configured source declarations (id, kind, root selector,
optional subpath and optional domains), available sources' confined relative roots, the gateway-observed
`sourceRevision`/`sourceDirty`, and unavailable-source diagnostics. The resolver
MUST use that recorded provenance, not run Git in the snapshot. The node's
project config remains authoritative for source declarations and defaults: the
resolver iterates that list, and a present matching descriptor entry with a
different kind, domain set or root selector/subpath MUST refuse with
`TASK_TEMPLATE_CATALOG_INVALID`. A declaration absent from the descriptor remains
unavailable, not an invitation to use the node's environment.

For both legacy and layout-2 nodes, hosted initialization MUST read the descriptor
from the gateway-selected `TaskRuntimeRequest.supportDir`, regardless of the
project config's installation path. Runtime context supplies this root; task JSON
cannot choose it. Hosted initialization, including the legacy CLI transport, MUST
select that bundle independently of farm-script hooks or `node_support` declarations.
Source IDs, flow/platform/domain filtering and selected SHA
checks remain mandatory. A configured optional source absent/unavailable in the
snapshot stays unavailable without node-local fallback; only selecting it
refuses with `TASK_TEMPLATE_SOURCE_UNAVAILABLE`. Malformed descriptors, escaping
or missing declared roots refuse with `TASK_TEMPLATE_CATALOG_INVALID`. Existing
bundle verification rejects missing promised files; selected digest mismatch
retains `TASK_TEMPLATE_CHANGED`.

Existing source-lock bindings keep authority. Catalog file or root-binding
changes MUST invalidate the bundle cache. Initialized receipts remain unchanged;
bundles without a descriptor retain existing resolution. Snapshot types/constants
in `@farmslot/agent-runtime` serve the gateway bundle builder and shared source
resolver and require a reviewed pre-1.0 minor release. No CLI, RPC or harness
configuration is added.

`@farmslot/agent-runtime` extends the existing `TaskInitSpec`, consumed by this root command: `template.selection?: SelectedExecutionTemplate`, `operatorPlan?: string`, `taskDocumentAdditions?: string`, `handoff.templateProvenance?: HandoffMetadata['templateProvenance']`, `artifactOnlyReplay?: { base?: string; ignoredPaths?: readonly string[] }` and `authored?: Pick<WriteTaskDirInput, 'taskMarkdown' | 'checklistMarkdown' | 'handoff'>`. Add optional string fields `affectedArea`, `screenshotsMarkdown`, `commentsMarkdown`, `linkedTicketsMarkdown`, `linkedDescriptionsMarkdown` and `commentSummaryMarkdown` to `task`; the existing document builder consumes them in their current positions. The host authorizes and resolves a supplied selection before invoking the producer; it cannot override project gates. The producer retains the existing selection reason/reference, renders through the shared helpers, appends the supplied document sections and writes the existing handoff field. `authored` supplies existing document/handoff data to that same producer and writer instead of re-rendering the documents; the node validates its project, flow and identity, preserves authored acceptance IDs and applies the configured terminal/replay policies. Authored documents MUST NOT be reported as unchanged catalog-template bytes. No second renderer or task record is added. When `operatorPlan` is supplied for the existing lightweight interactive layout, it remains the editable `CHECKLIST.md` and the selected template stays in `TASK.md`; the ordinary split layout is unchanged. These additive SDK fields require a reviewed pre-1.0 minor release.

For the existing artifact-only comparison dev/fix-bug replay, the gateway supplies `artifactOnlyReplay` from its completion policy, selected replay base and configured overlay exclusions. Move the existing publication-instruction policy and its guard into the shared producer. Apply them to both task and checklist after document additions and before computing rendered-template and deterministic-check digests. Preserve the replay-base comparisons, publication prohibition and local-artifact completion behavior. A replay whose run froze no base supplies none: the guardrails state that no base was recorded, forbid searching for one, and the template's own `main`-relative comparisons are rewritten to the working tree or dropped, never left naming the baseline the guardrails forbid. The gateway mirrors these final bytes without a second rewrite. Other runs retain their existing publication behavior.

An explicitly requested static template MAY retain `bindingIdentity: null` only when no recipe provider is declared and no project marker policy would be discarded. Its selected template/configuration bytes MUST still be retained. This mode claims no project recipe compatibility. A declared provider, failed selection, missing task gates or invalid binding MUST NOT become a static task. Existing public `task init` project-selection refusals remain unchanged.

The node result MUST preserve the run identity, normalized acceptance IDs, selected template/digests, worker terminal contract, role/subtask targets and authored/control-plane content. The gateway mirrors the producer's marker and provenance bytes rather than rebuilding them. Before launching a newly initialized task, the gateway MUST verify its retained tooling through the trusted installed CLI. A changed or missing retained input refuses. Resuming an older task preserves its original recorded tooling and marker; it MUST NOT invoke the new initializer or treat a legacy receipt as a new static task.

A retry MUST submit the same frozen input or verify an existing completed initialization, and preserve its documents, marker, acceptance identity and evidence. It MUST NOT reselect current defaults, regenerate a task or upgrade a legacy receipt. Partial or mismatched initialization MUST refuse with a supported recovery diagnostic, without creating a replacement task or pin.

`run create --task` and write-task replays initialize or verify after prepare, or before dispatch when prepare is skipped or absent. They MUST verify current receipts on the execution node for the final worker task directory, without calling the unfrozen marker producer. Only receipts originally produced there are valid; a receipt from another host or directory, including public `task init` in the gateway task root, MUST refuse before mutation as relocated, without automatic repinning. A newly submitted authored task without a receipt reaches the same private node initializer with `authored` document/handoff data at the final worker task directory; the gateway mirrors the node-produced result. Its authored source remains editable after that initialization. A same-run resume of an older retained task without a receipt preserves its original marker under the older-task boundary above. It MUST NOT be represented as a newly verified task. The separate ADR-058 review-workspace bundle runtime is not replaced by this hosted task cutover.

Before activation, every active pack consuming the old task helpers or hosted producer MUST have equivalent declarations, templates and gates. Replace consumers together and delete the old producer; no opt-in switch or unfrozen fallback is permitted. Each changed pack MUST pass the gateway's shared `validatePackPortability` before merge. Release/install worker-loaded changes and read back the actual selected entry on every node before using the cutover.

Dispatch of an initialized task MUST read its retained task requirements rather than reselect a changed control-plane template. A tmux retry MUST preserve task-local signals on admission refusal. Cold dispatch clears prior signals after pane replacement; admitted warm and nudge handoffs clear them at their task-delivery boundary. If a later dispatch retry was refused before replacing the original worker, operator `run.replayStep` at `monitor` or `dispatch` MAY adopt that worker only after verifying its exact live pane/process/session and matching task-local attempt signal. An unconfirmed live binding or mismatched signal MUST refuse without replacing the worker. A missing retained document MUST refuse instead of falling back to the current catalog. Before the first worker launch, `TASK_TEMPLATE_CHANGED` MAY be recovered through the existing operator `run.replayStep` at `write-task`, which clears the old selection and resolves the current catalog through ordinary task creation. This explicit task-generation replay MUST NOT be substituted for resuming an initialized worker and its frozen receipt.

Required checks cover local/remote CLI identity, bound gates and explicit static tasks, exact metadata preservation, role/subtask routing, rejected initialization writing no usable marker, unchanged retries, legacy-receipt refusal, and retained operation after global CLI/provider changes. Include artifact-only replay publication refusal with correct replay-base comparisons, receipt-free authored dispatch through node initialization, existing-task dispatch/retry with node-owned or older receipts, and relocated-receipt refusal. Timing checks cover a slot left on a stale branch, skipped prepare, a flow without prepare and a restart between write-task and prepare. Existing engine evidence and resource authority remain unchanged.

### Equivalence and deletion

Before moving a caller, its replacement MUST prove the same positive result and refusal cases. Checks include rejected gates leaving checklist/signal state untouched; role and subtask targets; ordinary source edits; usable pins after global CLI pruning, provider rollout and library pull; refused tooling identity drift; review domain/parity/base/since output; invalid quality input writing nothing; and advisor opt-out making no model request. Builder success alone is not a quality judgment.

Help, task verification, template selection and advisor status MUST preserve their read-only behavior. Explicit review generation and advice retain only their existing declared effects and authorization.

Every active pack, skill, template, library and completion caller MUST move or be explicitly retired before its producer is deleted. Other legacy operations retain their existing disposition and equivalence requirements. In particular, `pr-body render` maps to `recipe artifacts --format markdown` only after authored prose and provenance are preserved; help/JSON and review-guide callers move to canonical command help with the existing review/quality data. Settings and provisioning also retain their named replacement requirements. This amendment does not authorize dropping them. Final acceptance still requires the original project/target, real-dispatch and tutorial checks.

## Authored task Markdown

**Status:** Accepted under ADR-068 Amendment 4, lead approval 2026-10-16 at `2a38e98a81bc8db246997ebb86b97cfe1e3517f6`. Implementation: [#1173](https://github.com/deeeed/farmslot/pull/1173). Installed consumers require the matching shared-package release.

### Public surface

| Surface                                                                                                                        | Argument mapping and named consumer                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `farmslot recipe artifacts <task> --format markdown`                                                                           | Replaces `pr-body render <task>` for pack commands and recipe PR-description skills. Preserves authored sections and generated evidence rather than listing filenames.                                                                                                                                                 |
| `--command <text>`                                                                                                             | Preserves the displayed invocation for operators using the existing project harness README examples. Display only; MUST NOT execute it. Requires Markdown format.                                                                                                                                                      |
| `--out <file>`                                                                                                                 | Preserves explicit output selection for skills and the gateway's private temporary output. Requires Markdown format. No implicit output file is written; callers needing the old default pass `<task>/artifacts/pr-body.md` explicitly.                                                                                |
| `--json`                                                                                                                       | Retains inspection's `artifactDir`, `summary`, `manifest` and optional `validation`. Authored rendering adds `sections`, `recipe`, `run`, `workflow`, optional `out`, and the Markdown `body` when no output file is requested. Paths identify the files actually read; absent static-task package fields are omitted. |
| `renderTaskArtifactsMarkdown`, `TaskArtifactsMarkdownInput`, `TaskArtifactsMarkdownResult` from `@farmslot/recipe-cli/harness` | One renderer consumed by the root CLI; project wrappers migrate to that CLI. Input is `{ taskDir, artifactDir?, command? }`. Result is `{ body, sections, recipe, run, workflow }`; file metadata retains its task-relative `path`, and recipe metadata its node count.                                                |

`runnerRevision(runner: Record<string, unknown>): string | undefined` from `@farmslot/recipe-cli/harness` shares the existing revision-field selection between the root artifact validator and Markdown renderer. It selects the first non-nullish `git_ref`, `gitRef`, `ref` or `commit`, accepting only a string. This extraction preserves existing validation behavior and follows the same minor-release gate.

`renderRetainedArtifactsMarkdown({ directory?, candidates?, command?, out?, validate?, format? })` from `@farmslot/recipe-cli/harness` runs the root CLI's attempt selection, package validation (also exported as `validateRecipeArtifactDirectory`), rendering and guarded `out` write, and returns `{ result, body }`, where `result` is the `--json` document.

The recipe PR-description packager and gateway `renderFailureMessage` MUST migrate their JSON readers: successful exit replaces legacy `command`/`subcommand`/`status` checks; explicit `--out` plus `out`, or stdout `body`, replaces the always-written default file; the task argument supplies `taskDir`; `error.message` replaces the legacy error string. The packager MUST NOT silently fall back to authored prose when the canonical renderer fails.

The additive SDK API requires a reviewed minor release and installed consumer checks. The renderer MUST remain read-only and MUST NOT resolve another attempt after the caller supplies `artifactDir`. `renderRetainedArtifactsMarkdown` owns authoritative attempt selection and existing package validation; the root CLI and other host CLIs call it rather than reimplementing either. No provider import is required to render an explicit task.

### Rendering and refusals

Task rendering MUST refuse a missing `artifacts/pr-description.md`; it MUST NOT substitute a filename listing. Preserve authored sections, images, checklist contents and their order. Replace pasted Validation Recipe, Validation Logs and optional Recipe Workflow sections, inserting generated sections before the first checklist or appending when none exists. Retain graph and older array node counts, optional `artifacts/workflow.mmd`, escaped details summaries and fences longer than embedded backtick runs. Normalize line endings to LF.

For a selected retained attempt, render its captured recipe and report, never a mutable draft or older report. Markdown provenance MUST use only already-retained run IDs, digests and runner names/revisions, with no local paths. Full path metadata stays in JSON. Gateway sanitization and local-path guards MUST preserve the resulting Markdown structure. A missing, invalid, escaping or incomplete selected package MUST refuse without fallback. Use the existing retained-attempt reader and contained artifact reader; do not add another selection or filesystem policy.

Static tasks MAY render their authored `artifacts/recipe.json` or existing legacy `artifacts/recipe-run/report.md` without a package, with explicit not-applicable sections for missing files. This MUST NOT imply validated or live proof. `--validate` still requires a complete valid package and runner provenance. Existing explicit-package inspection and Markdown listing remain supported when an artifact package, rather than a task, is selected.

Default rendering writes only stdout. With `--out`, write the rendered body only after requested validation passes. Refuse outputs that overwrite authored inputs, selection metadata or retained attempt evidence. Rendering MUST NOT change task identities, checklist/signal state, attempt selection or publication authority. Without JSON, `--out` prints the output filename instead of the body. Gateway template checks and publication remain separate and consume the returned temporary output bytes. Its command MUST resolve the reviewed installed gateway-host CLI through the existing executable-selection mechanism, preserving provider resolution; it MUST NOT rely on an arbitrary global `farmslot` on PATH.

Before deletion, compare old/new static and selected-attempt rendering, authored sections, output/JSON consumers, missing prose, invalid selection and validation refusals. Expected selected-attempt differences are the captured recipe replacing the mutable draft and the added public-safe provenance; authored prose and generated section semantics remain equivalent. Migrate active pack, gateway and skill callers and prove installed behavior; remove the old renderer and route without forwarding wrappers.

### Pool-selected runtime providers

ADR-068 Amendment 6 supersedes the provider-version freeze above. When a configured runtime provider is selected through the slot pool, new tasks and retained tasks MUST use that pool selection. Pool provider values MUST win over a stale ambient gateway environment. The recorded harness version is advisory: a difference MUST emit a warning and continue, without an exact-version refusal, receipt upgrade or operator exception.

An explicit `--authorize-provider` for the declared provider permits that invocation to select its declared environment root ahead of the pool default. Without that authorization, stale ambient values MUST NOT override the selected pool. This uses the existing authorization option; it does not change the task's retained libraries or rewrite its recorded provider recommendation.

If a pool-selected installation no longer exists, a retained task uses its verified provider copy and retained dependencies. It emits a warning and records `fallback.reason: "pool-provider-unavailable"` and `fallback.configuredRoot` alongside the actual provider identity in `artifacts/provider-execution.json`. It never searches for another installed version. Missing explicitly authorized overrides, unreadable roots and broken installed providers still fail. Fresh tasks require an available configured installation.

The host MUST preserve the original task receipt and evidence. It MUST record the provider package/version, module, root and source fingerprint actually used in `artifacts/provider-execution.json`; mismatches include the recorded recommendation and warning. Recipe execution retains its existing before/after source-integrity checks. Other retained inputs, task identities, terminal contracts and operator gates retain their current policies. A provider's bundled libraries follow that provider; independently retained canonical libraries retain their original selection.

Existing recipe/task commands and `withTaskProjectHost`, owned by `@farmslot/recipe-cli/harness`, supply this behavior to the CLI, hosted initialization and the recipe skill resolver. No new CLI flag or SDK export is introduced. Regression qualification MUST capture a task on 0.94.1, change its pool selection to 0.94.6, resume successfully with the warning and actual-provider fingerprint, and preserve the original receipt. New-task qualification MUST reject stale ambient-provider precedence without changing unrelated library selections.

### Legacy task provider migration

ADR-068 Amendment 9 extends the explicit operator `task repin` to a verified task with `bindingIdentity: null`. Its handoff MUST name the selected project. A nonempty recorded domain MUST still match; an empty domain can adopt the project's newly configured recipe domain. The real task directory MUST be below that checkout's configured artifact directory, and the provider MUST be inside the checkout and declare task gates. Missing handoff identity, a different project or domain, or an unrelated task location refuses before mutation. Receipt formats predating `bindingIdentity` remain unsupported.

The migration uses the same retained-input producer and receipt-first repin transaction. Existing task documents, checked rows, signal state, acceptance identities and evidence remain unchanged. If the project now configures `ci.local_check` and the task has no frozen declaration for it, migration appends one unchecked row to `CHECKLIST.md` and freezes the configured command in the existing terminal contract. Existing terminal policy and frozen checks remain in force. Migration never executes validation or writes a passing receipt. Run the generated `mark` on the added row to execute the configured check and persist its receipt. Contract/checklist additions are retained in the new pin's repin authority so interrupted swaps finish before the new binding is exposed. Later bound repins retain Amendment 8's unchanged-selection checks.

Checkout-local tooling may live below a runtime directory. Its dedicated package workspace and declared dependencies are retained while other runtime outputs and task artifacts remain excluded. A provider must not depend on an unretained sibling installation.
