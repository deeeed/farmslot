# ADR Implementation Status

**Owner:** Arthur / Farmslot
**Last updated:** 2026-10-13 (focused reconciliation of ADR-040/051/060 and recent review/evidence/lifecycle delivery; older detailed rows retain their historical scope)
**Stale by:** 2026-11-13
**Authority:** Derived visibility doc. When this file disagrees with an ADR body, the ADR wins for intent; git history and `IMPLEMENTED-HISTORY.md` win for what actually shipped.

This focused matrix distinguishes shipped scope from partial and open work for the ADRs listed below. Use it with [adr/README.md](../adr/README.md), [ROADMAP-next.md](../ROADMAP-next.md), and [IMPLEMENTED-HISTORY.md](../IMPLEMENTED-HISTORY.md).

## How to read status

| Status          | Meaning                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------- |
| **Shipped**     | Decision is implemented in `main` for its core scope; only polish/policy tuning may remain. |
| **Partial**     | Foundational code or UX exists; ADR follow-ups or product closure items are still open.     |
| **In progress** | Implementation is actively landing; core scope not yet complete on `main`.                  |
| **Not started** | Accepted/planned decision with no meaningful implementation yet.                            |
| **Proposed**    | ADR not accepted — treat as design intent only.                                             |

## Summary

This is a focused delivery inventory, not a re-audit of every legacy implementation. Acceptance means design approval, not deployment or npm publication. Newer rows below cite shipping PRs and leave later consolidation work open.

| ADR                                                         | Title                              | ADR status | Implementation | Top open gap                                                                                                                    |
| ----------------------------------------------------------- | ---------------------------------- | ---------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [026](../adr/026-self-improvement-recursive-loop.md)        | Self-improvement recursive loop    | Proposed   | Partial        | Structured retrospective grading + improvement loop not fully wired                                                             |
| [030](../adr/030-replay-provenance-and-reference-evals.md)  | Eval packages on run families      | Accepted   | Partial        | Replay closure: baseline/head identity, live regression evidence                                                                |
| [031](../adr/031-deterministic-first-auto-recovery.md)      | Deterministic-first auto-recovery  | Accepted   | Shipped        | Policy tuning from audit evidence                                                                                               |
| [032](../adr/032-runner-observability-via-hooks.md)         | Runner observability via hooks     | Accepted   | Shipped        | Phase 3 shipped — Claude send path is hook-only (pane retired)                                                                  |
| [033](../adr/033-mobile-tmux-worker-control.md)             | Mobile tmux worker control         | Accepted   | Shipped        | Deferred: background wake-word, auto-send, remote provisioning                                                                  |
| [034](../adr/034-recipe-protocol-v1.md)                     | Recipe Protocol v1                 | Accepted   | Shipped        | Maintenance: external adoption and replay use                                                                                   |
| [035](../adr/035-node-support-bundles.md)                   | Node support bundles               | Accepted   | Partial        | Gateway prepare sync; not all projects declare bundles                                                                          |
| [036](../adr/036-cli-gateway-profiles.md)                   | CLI gateway profiles               | Accepted   | Partial        | Core shipped; demo/onboarding rehearsal follow-ups                                                                              |
| [037](../adr/037-prepare-profiles.md)                       | Prepare profiles                   | Accepted   | Shipped        | Automatic profile selection deferred by ADR                                                                                     |
| [038](../adr/038-gate-held-worker-session.md)               | Gate-held worker session           | Accepted   | Partial        | Companion gate-held affordances; optional pane-died softening                                                                   |
| [039](../adr/039-run-portable-bundles.md)                   | Portable run bundles               | Accepted   | Shipped        | v1.1 selectors, CC export UI, `--seed-eval` helper                                                                              |
| [040](../adr/040-work-graph-orchestration.md)               | Work-graph orchestration           | Accepted   | Partial        | Scheduler/graph UI and stacked runs exist; dispatch config parity open                                                          |
| [041](../adr/041-roadmap-idea-refinement-layer.md)          | Operator roadmap idea refinement   | Proposed   | Partial        | Multi-project `targetProjects` + project-aware promotion fan-out                                                                |
| [042](../adr/042-slot-tracking-branches.md)                 | Slot tracking branches             | Accepted   | Shipped        | Polish: fleet-status `@ origin/main` display string; bash release parity doc                                                    |
| [045](../adr/045-worker-terminal-contract.md)               | Worker terminal contract           | Accepted   | Shipped        | None tracked; authoring-quality tooling is optional                                                                             |
| [047](../adr/047-worker-session-history-panel.md)           | Worker session history panel       | Accepted   | Partial        | Live History shipped; recycle snapshot is ADR-056                                                                               |
| [048](../adr/048-interactive-operator-packets.md)           | Interactive operator packets       | Accepted   | Partial        | Eval/replay packet response persistence remains open                                                                            |
| [049](../adr/049-agent-execution-template-selection.md)     | Agent execution template selection | Accepted   | Shipped        | None tracked                                                                                                                    |
| [051](../adr/051-principal-and-credential-model.md)         | Principal and credential model     | Accepted   | Shipped        | Core model #509, `30ea26b1b`; containment/scoping follow-ons remain separate                                                    |
| [056](../adr/056-runner-session-archive.md)                 | Runner session archive at recycle  | Accepted   | In progress    | Opaque jsonl snapshot for Claude/Codex/Grok; History fallback                                                                   |
| [060](../adr/060-sub-task-observability.md)                 | Sub-task observability             | Accepted   | Shipped        | Slot runs (#682) and slot-free review workspaces (#692)                                                                         |
| [062](../adr/062-recorded-run-evidence.md)                  | Recorded evidence and review       | Accepted   | Partial        | Curation #963 and saved results #985 shipped; single-ledger cutover, immutable package closure and historical footprint pending |
| [063](../adr/063-review-modes-warm-cold.md)                 | Review modes WARM/COLD             | Accepted   | Shipped        | Shared picker and COLD/WARM migration #947; later resolver consolidation pending                                                |
| [064](../adr/064-deterministic-checklist-checks.md)         | Deterministic checklist checks     | Accepted   | Shipped        | Deterministic receipts #952 and CI decision context #951; subsequent cutover work is separate                                   |
| [065](../adr/065-fail-closed-run-lifecycle.md)              | Fail-closed lifecycle              | Accepted   | Partial        | Prerequisites #961, recovery scenarios #950 and acquisition #990 shipped; remaining transition/consumer consolidation pending   |
| [068](../adr/068-project-recipe-binding-and-conformance.md) | Project recipe binding             | Accepted   | Partial        | Shared CLI/hosted binding shipped; remaining conformance/adopter cutover gates open                                             |
| [069](../adr/069-declared-pinned-sources.md)                | Declared pinned sources            | Accepted   | Partial        | Source status and pre-execution locks #981 shipped; remaining exact-commit sync/deployment closure pending                      |

Older ADRs **001–025** are foundation/shipped for their core scope. This file does not re-audit every legacy ADR; use `IMPLEMENTED-HISTORY.md` for historical detail.

## ADR-026 — Self-Improvement Recursive Loop (Proposed)

**Implementation: Partial (fragments only, loop not closed)**

| ADR requirement                           | Status                           | Evidence / gap                                                                                                                                         |
| ----------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Retrospective as primary grading surface  | Partial                          | `family-observability` exists; structured proof-target checklist grading per ADR-026 not fully productized                                             |
| Structured proof-target checklist grades  | Not started                      | `grade-form.ts` on run-detail remains legacy three-button flow                                                                                         |
| Rerun verdict as scoped grade             | Not started                      | Warm-slot rerun exists; no structured rerun-grade contract                                                                                             |
| Improvement proposals gated on bad grades | Partial                          | ADR-021 improvement-engine / `learnings.md` path exists; ADR-026 wiring into retrospective incomplete                                                  |
| Validator-loop scoring in UI              | Not started                      | `packages/skills` validator-loop scripts are CLI-only                                                                                                  |
| Shared advisory recipe shape feedback     | Implemented, awaiting live proof | Amendment 3; protocol scorer, task-local helper and portable Gateway recomputation share policy; structural verdicts and existing gates stay unchanged |

**Do not schedule as shipped.** Accept ADR-026 or revise before treating the recursive loop as canonical.

---

## ADR-030 — Eval Packages and Reference Evals (Accepted)

**Implementation: Partial (foundation + cockpit shipped)**

| ADR requirement                                    | Status      | Evidence / gap                                                  |
| -------------------------------------------------- | ----------- | --------------------------------------------------------------- |
| `EvalExperimentManifest` + `ResultPackageManifest` | Shipped     | PRs #74–#78                                                     |
| `#evals` Reference/Candidate cockpit               | Shipped     | Local suite builder, template provenance                        |
| Artifact-only comparison trials                    | Shipped     | `lane: comparison`, `completionPolicy: artifact-only`           |
| Baseline/head/diff identity on every package       | Partial     | Fields exist; not consistently populated on live runs           |
| Gateway-owned suite runner + persisted history     | Not started | Local basket fan-out only                                       |
| Scorer execution + aggregate reports               | Not started | `EvalScorerConfigRef` is catalog seam only                      |
| Corpus/history dashboards                          | Not started | Explicit ADR non-goal until replay closure                      |
| Portable replay delta (follow-up #8)               | Not started | Artifact-only branches local-only; cross-slot hydration blocked |

**Next product lane:** replay closure on real merged PRs, not re-building the experiment model.

---

## ADR-031 — Deterministic-First Auto-Recovery (Accepted)

**Implementation: Shipped**

| ADR requirement                        | Status  | Evidence / gap                                   |
| -------------------------------------- | ------- | ------------------------------------------------ |
| Watcher + allowlisted recovery actions | Shipped | PR #82, `a371d7d` lineage on historical branches |
| Audit log + intelligence summary       | Shipped | Gateway surfaces                                 |
| Policy tuning per project/category     | Partial | Opportunistic from audit evidence                |

---

## ADR-032 — Runner Observability via Hooks (Accepted)

**Implementation: Shipped (Phases 1–3; Claude send decisions are hook-only)**

| ADR requirement                                     | Status  | Evidence / gap                                                                                                                                                                                                                                                                    |
| --------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hook installers + `hooks.jsonl` / statusline writes | Shipped | PR #81 (`e4cbcb4`)                                                                                                                                                                                                                                                                |
| `scripts/runner-validation/` harness                | Shipped | Operator guide in `docs/operations/`                                                                                                                                                                                                                                              |
| Obs-first `sendRunnerInstructionSafely`             | Shipped | PRs #82–#84, `91674d9` follow-up                                                                                                                                                                                                                                                  |
| Phase 2 exit: zero `nudgeTimeoutCount` over 7 days  | Shipped | `docs/operations/evidence/adr032/phase2-exit-window.json` (`exitPass: true`)                                                                                                                                                                                                      |
| Committed macwork evidence snapshots                | Shipped | Four JSONs listed in `docs/operations/evidence/adr032/GOAL-SCOPE.json`; closeout verifiers retired from `scripts/`                                                                                                                                                                |
| Phase 3: retire Claude pane for send decisions      | Shipped | Claude `sendRunnerInstructionSafely` is unconditionally hook-only (`isRunnerPaneRetired`); Phase 3A `FARMSLOT_OBS_PANE_RETIRED` / `observabilityPaneRetired` flags removed; `parseClaudeCtxPctFromPane` demoted to a debug helper (statusline is the sole ctx-% source)           |
| Phase 3: Claude pane branches in shared monitors    | Partial | Run-monitor **stuck** uses `RunnerObservability.getActivity` / `getTurnState` and fails closed when activity is unknown (Cursor pane-only). `runnerLineLooksWaiting` remains for run-monitor waiting plus self-review/ci-monitor completion/relaunch — those are not yet on hooks |
| Cursor/Grok hook path                               | Partial | Cursor remains `pane-only`; Grok uses its native session event/history protocol for activity and exact prompt acceptance, with the generic pane fallback only while native activity is unknown                                                                                    |

**ADR-text drift corrections (Phase 3):** the referenced source moved from `runners.ts` to `services/gateway/src/runners/registry.ts` and `.../status-provider.ts`. Contrary to the ADR-matrix note that `requiresBusyComposerPoll`'s only consumer was Claude, the flag is now consumed by **Codex** (event-driven, Phase 1.5), so it is retained and instead serves as the intrinsic discriminator between hook-only (Claude) and pane-fallback (Codex) send decisions. Hook-only is the new drift class: a Claude version upgrade that breaks the hook contract is mitigated by preflight/health `hook-smoke` plus the loud degraded-mode busy/attention/ADR-031 path (unchanged from Phase 3A).

---

## ADR-033 — Mobile Tmux Worker Control (Accepted)

**Implementation: Shipped (V1/M8)**

| ADR requirement                            | Status      | Evidence / gap                |
| ------------------------------------------ | ----------- | ----------------------------- |
| Worker inventory + terminal + voice nudges | Shipped     | 2026-05-22 sprint, ADR-033 M8 |
| Background wake-word / auto-send           | Not started | Explicitly deferred           |
| Remote node provisioning                   | Not started | Explicitly deferred           |
| Companion structural refactor              | Not started | Captured plan only            |

---

## ADR-034 — Recipe Protocol v1 (Accepted)

**Implementation: Shipped (core contract and first-party rollout complete)**

The protocol is **not** a future proposal. Validators, harness runtime, CLI, typed producer tooling, manifest-first Gateway rendering, first-party project hook alignment, local self-validation execution, and live MetaMask harness conformance are implemented. Remaining work is external adoption/replay use, not ADR-034 implementation.

| ADR / PRD requirement                                                                        | Status  | Evidence / gap                                                                                                                        |
| -------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Canonical spec `recipe-protocol-v1.md`                                                       | Shipped | `docs/reference/recipe-protocol-v1.md`                                                                                                |
| `validateRecipeDocument` / `validateRecipeWithManifest` / `validateRecipeArtifactPackage`    | Shipped | `@farmslot/protocol`                                                                                                                  |
| Canonical graph + composition (`workflow`, `call`, `paramsSchema`, `proofTargets`, teardown) | Shipped | Protocol tests + `@farmslot/recipe-runner`                                                                                            |
| Recipe-quality runtime contract owner                                                        | Shipped | `RecipeQualityArtifact` validator in `@farmslot/protocol`; task checks in `@farmslot/agent-runtime`                                   |
| `farmslot recipe validate`                                                                   | Shipped | `packages/cli/src/commands/recipe.ts`                                                                                                 |
| Farmslot self-validation recipe **fixtures**                                                 | Shipped | `docs/examples/recipes/farmslot/*.recipe.json`                                                                                        |
| Typed `artifact-manifest.json` on first-party project runs                                   | Shipped | Harness-backed producers write manifests; Gateway rejects invalid `hooks.recipe_run` / live-rerun artifact packages                   |
| UI manifest-first rendering (inference quarantined to fallback)                              | Shipped | Valid typed manifests are the rendering source of truth; invalid/missing manifests use the explicit legacy scan fallback              |
| First-party `hooks.recipe_run` alignment                                                     | Shipped | `farmslot-farm` has conformance-checked CLI/web + Companion mobile hook routes; no tracked Audiolab project hook remains in this repo |
| `recipe-quality.json` producer tooling                                                       | Shipped | `@farmslot/agent-runtime` exposes `buildRecipeQualityArtifact()` and `farmslot-agent recipe-quality build`                            |
| Live/local self-validation suite                                                             | Shipped | `yarn e2e:recipe-protocol` executes a local harness run and validates its emitted package; live MetaMask core-slot conformance passed |
| Onboarding doc consolidation                                                                 | Shipped | Spec, project hook boundaries, recipe quality runtime guidance, and operation validation commands are documented                      |

**Validate locally:**

```bash
cd apps/command-center
yarn farmslot recipe validate ../../docs/examples/recipes/farmslot/command-center-ui.recipe.json \
  --artifact-dir ../../docs/examples/recipes/farmslot/artifacts/command-center-ui
```

---

## ADR-035 — Node Support Bundles (Accepted)

**Implementation: Partial**

| ADR requirement                               | Status  | Evidence / gap                                     |
| --------------------------------------------- | ------- | -------------------------------------------------- |
| Content-addressed bundle sync on prepare      | Shipped | `services/gateway/src/node-support/`, prepare step |
| `scripts/check-node-support-bundles.ts` gate  | Shipped | CI/check script                                    |
| Every remote farm-script call uses the bundle | Shipped | `execOnSlot` → `node-support/remote-command.ts`    |
| All hook-heavy projects declare bundles       | Partial | Optional per ADR; project adoption varies          |
| Amendment 1: fixtures and worker templates    | Shipped | `node_support_dir` in fixture sync and task writer |

---

## ADR-036 — CLI Gateway Profiles (Accepted)

**Implementation: Partial (operator core shipped)**

| ADR requirement                                              | Status      | Evidence / gap            |
| ------------------------------------------------------------ | ----------- | ------------------------- |
| `farmslot gateway add/use/list`, `~/.farmslot/gateways.json` | Shipped     | `packages/cli`            |
| `login` / `logout` / `auth status`                           | Shipped     | Reuses pairing flow       |
| Doctor Gateways section                                      | Shipped     | Reachability + auth hints |
| `farmslot up` / `down` / `pair`                              | Shipped     | PRs #30, #46              |
| `gateway.status` update freshness + CC banner                | Shipped     | `70742c2` lineage         |
| Portable companion pack + clean-machine rehearsal            | Not started | Onboarding follow-up      |
| npm-publish standalone `@farmslot/cli`                       | Not started | Explicitly deferred       |

---

## ADR-037 — Prepare Profiles (Accepted)

**Implementation: Shipped**

| ADR requirement                                          | Status  | Evidence / gap                                                                                                                                                                                                                              |
| -------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare.profiles` in project.json                       | Shipped | PR #32 (`7ec8827`)                                                                                                                                                                                                                          |
| CLI/RPC/UI `prepareProfile` + `FARMSLOT_PREPARE_PROFILE` | Shipped | Gateway + `slot-prepare-options`                                                                                                                                                                                                            |
| `skip_prepare_requires_health` removed                   | Shipped | Schema/gateway clean                                                                                                                                                                                                                        |
| `prepare.core` + explicit compatibility profile          | Shipped | Core is implicit when declared; named legacy profiles and the compatibility alias remain explicit                                                                                                                                           |
| Lazy proof-capability catalog and durable leases         | Shipped | Shared protocol, Gateway registry/store, task context, Farmslot providers, and Command Center projection                                                                                                                                    |
| Auto cheapest-profile selection                          | Partial | Profile-fit gate + dispatch preview for `farmslot` shipped (`profile-fit-gate.ts`); ADR-037 per-flow default map still open — see [plans/farmslot-unified-project-validation-plan.md](../plans/farmslot-unified-project-validation-plan.md) |

---

## ADR-038 — Gate-Held Worker Session (Accepted)

**Implementation: Partial (gateway shipped)**

| ADR requirement                                 | Status      | Evidence / gap              |
| ----------------------------------------------- | ----------- | --------------------------- |
| `holdSlotForPublicationGate` through HUMAN_GATE | Shipped     | PR #62                      |
| `fleet.refresh` + `slot.release` guards         | Shipped     | `blocksGateHeldSlotRelease` |
| Worker templates stay alive after SIGNAL        | Shipped     | Nested project templates    |
| Companion affordances for gate-held phase       | Not started | ADR consequence callout     |
| Optional `pane-died` softening during gate wait | Not started | Captured follow-up          |
| Session resume on relaunch                      | Not started | ROADMAP-next captured lane  |

---

## ADR-040 — Work-Graph Orchestration

**Implementation: Partial (foundation exists; product closure open)**

ADR-040 is accepted and its v1 implementation is partially present.
The shipped slice is useful for dogfooding roadmap promotion into graph-linked backlog
items, but it is not yet a complete execution product.

| ADR requirement                                                                                | Status  | Evidence / gap                                                                                                                        |
| ---------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| WorkGraph / WorkNode / WorkEdge protocol contracts                                             | Shipped | Protocol contracts and graph state are present                                                                                        |
| Gateway graph store + action ledger                                                            | Partial | Graph store/projection exists; restart and ledger edge cases need more E2E coverage                                                   |
| Scheduler events and graph enqueue authority                                                   | Partial | Graph-linked backlog items route through `workGraph.schedulerTick`; result UX and queue linkage still need polish                     |
| Command Center graph surface                                                                   | Partial | Graph/node URL state, selected-node styling, and slot filtering exist; config/review flows remain incomplete                          |
| Dispatch configuration parity                                                                  | Partial | Shared runner/model/effort control exists; mode, task template, prepare profile, and publication review reuse are still being unified |
| Roadmap promotion into graph-linked backlog specs                                              | Partial | Promotion can draft graph/backlog outputs; review/accept UI and attachment visibility are still rough                                 |
| Stacked runs (`published` edge, stacked prepare/PR base, Stack section, stacked `rebase-onto`) | Shipped | Retarget merges the default branch into the PR head; conflicts go to update-branch; non-stacked `rebase-onto` asks the operator       |

---

## ADR-041 — Operator Roadmap Idea Refinement Layer (Proposed)

**Implementation: Partial (capture/refine/promotion scaffolding exists)**

ADR-041 remains Proposed as an ADR, but markdown-backed roadmap capture/refinement and
promotion scaffolding now exist. The current implementation is intentionally not marked
shipped because the human review loop and promotion-to-backlog UX still need closure.

| ADR requirement                                      | Status  | Evidence / gap                                                                                     |
| ---------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------- |
| `{farmslotRoot}/.roadmap` markdown index             | Partial | Markdown item and draft attachment paths exist; runtime state must remain uncommitted              |
| Tmux refinement helper outside dispatch/run families | Partial | Runner launch/attach exists; session reuse, prompt clarity, and terminal handoff need polish       |
| Roadmap promotion to backlog markdown specs with ACs | Partial | Multi-project drafts and promotion requests exist; accept/revise/review UX is still incomplete     |
| Roadmap/backlog/run tag convergence                  | Partial | Shared tags/links are in progress; full propagation through backlog, graph, and runs is not proven |
| Draft attachment review                              | Partial | Draft spec files can be generated; Command Center needs clearer attachment review/edit affordances |

---

## ADR-042 — Slot Tracking Branches (Accepted)

**Implementation: Shipped (prepare/release/refresh parity in PR #146/#147)**

| ADR requirement                                   | Status  | Evidence / gap                                                                      |
| ------------------------------------------------- | ------- | ----------------------------------------------------------------------------------- |
| Idle = tracking branch @ `origin/defaultBranch`   | Shipped | `resetSlotRepoToIdle` on prepare/release/refresh; shared `tracking-branch.ts`       |
| Linked worktree reset without `checkout main`     | Shipped | `slot-tracking.ts`; fleet refresh probes `linked_worktree` into `.farm-status.json` |
| Project `slot_tracking_branch` template           | Shipped | Schema + `farmslot-farm` `wt/{{session}}`; legacy `wt/ff-*` regex shim **removed**  |
| `merge_main_strategy` rebase vs merge             | Shipped | `resolveMergeMainStrategy` in prepare merge step                                    |
| Worker `pr-complete` rebase + skip-if-current     | Shipped | ADR-042 addendum 2026-06-29; MetaMask pack templates                                |
| Contribution diff base `origin/defaultBranch`     | Shipped | `contributionDiffBaseSpec` + fetch before capture                                   |
| Per-run iteration diff (`worktreeHeadAtDispatch`) | Shipped | `iteration-diff-stat.json`; ledger prefers iteration for follow-ups                 |
| Shared idle-reset helper prepare + release        | Shipped | `resetSlotRepoToIdle` on release + refresh; prepare uses `detectLinkedWorktree`     |
| Fleet status shows tracking branch @ default      | Partial | `.farm-status.json` persists `linked_worktree`; `@ origin/main` display still TBD   |

**Follow-ups:** bash `release-slot.sh` parity doc, fleet-status `@ origin/main` display string.

---

## ADR-045 — Worker Terminal Contract (Accepted)

**Implementation: Shipped**

| ADR requirement                                 | Status  | Evidence / gap                                                                                                           |
| ----------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| Project-owned `worker_terminal` config          | Shipped | `projects/farmslot-farm/project.json`; task writer emits `inputs/worker-terminal-contract.json`                          |
| `./mark` + artifact contract enforcement        | Shipped | `packages/agent-runtime/scripts/mark-checklist-step.cjs` + `check-task-artifact-contract.mjs`                            |
| Terminal template lint                          | Shipped | mark-less templates now fail lint when the contract requires a terminal signal; `requireSignal: false` flows stay exempt |
| Monitor holds on missing terminal `SIGNAL.json` | Shipped | `requireSignal` hold when the agent exits without a terminal signal                                                      |

**Follow-ups:** none tracked; authoring-quality tooling (`fs-worker-template-quality`) stays optional, not runtime.

## ADR-049 — Agent Execution Template Selection (Accepted)

**Implementation: Implemented; final remote multi-node operational proof remains**

| ADR requirement                                              | Status        | Evidence / gap                                                                |
| ------------------------------------------------------------ | ------------- | ----------------------------------------------------------------------------- |
| Markdown catalog, lint, authoring, selection                 | Implemented   | `packages/agent-runtime/src/execution-template/`                              |
| Source-aware portable provenance and immutable task snapshot | Implemented   | protocol execution-template contract + gateway task writer/eval package store |
| Gateway, API, CLI, and Command Center integration            | Implemented   | shared gateway catalog consumed by preview/create/options and dispatch UI     |
| Direct skill and hosted-resume parity                        | Implemented   | thin harness `execution-template` delegation and canonical skill templates    |
| Project/domain configuration and MetaMask migration          | Implemented   | generic project schema plus MetaMask farm-pack configuration                  |
| Remote control-plane/worker separation                       | Pending proof | Requires an online remote registered node; local contract/snapshot tests pass |

**Follow-up:** capture one genuine remote-node snapshot/environment proof when a registered node is available.

---

## ADR-060 — Sub-Task Observability Through Child Checklist Units (Accepted)

**Implementation: Shipped for slot runs (PRs #681–#685, released in #687) and slot-free review workspaces (#692)**

| ADR requirement                                          | Status        | Evidence / gap                                                                                                                    |
| -------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Child unit is a checklist plus signal under `subtasks/`  | Shipped       | protocol child-unit contract, `mark sub` verbs and materializer in `@farmslot/agent-runtime` (#681)                               |
| Parent step owned by its child until settled             | Shipped       | `isSettledSubtaskStatus` drives every refusal in `mark` and the gateway terminal check (#681, #682)                               |
| Recursive progress projection, watched and broadcast     | Shipped       | gateway watch + projection for slot runs (#682); review-workspace monitor-loop publisher with the same projection (#692)          |
| Clients render the child under its parent step           | Shipped       | Command Center and Companion (#683); project harness `status --watch`                                                             |
| Farmslot spawns nothing                                  | Shipped       | registration writes files only; no tmux, process, or session code was added                                                       |
| Acceptance criteria as a verdict ledger                  | Shipped       | `farmslot-agent ac` writes `artifacts/acceptance-status.json`; run-detail AC panel (#685)                                         |
| Enforcement of the ledger at terminal marks              | Opt-in        | deviation: gated on project `worker_terminal.acceptance`, informational otherwise                                                 |
| Child source from a catalog template id                  | Not supported | deviation: `--from template:<id>` refused; register skills by installed path                                                      |
| Farm templates register the review skill as a child unit | Shipped       | three MetaMask farm templates; authoring rule in `@farmslot/skills` (#684)                                                        |
| Per-child durations in family observability              | Shipped       | child mark events feed the existing per-phase breakdown                                                                           |
| Token/cost attribution per sub-agent                     | Not started   | stays in the per-model capture lane by ADR decision, not a gap in this ADR                                                        |
| Child units in slot-free static review workspaces        | Shipped       | projection, view mirror under worker names, `run.metrics.subtasks` and the open-child terminal refusal on the ADR-058 path (#692) |

**Live proof (2026-09-20, run `e5f3ba88`, static perps review of `metamask-mobile#36415`):** the worker contract is proven end to end — the reviewer registered `perps-review` from the installed skill through `mark sub`, marked all 22 rows, completed with its report, and that completion ticked parent box 1. That run also exposed the review-workspace gap — Phase 2 implemented the slot path only — which #692 closed: `scripts/e2e-subtask-workspace.mts` drives the real MONITOR step on a materialized workspace task directory and asserts the projection, the broadcast, the view mirror, the open-child refusal and the recorded child metrics.

**Follow-up:** one real static review dispatched after #692 with the child visible in run detail; per-sub-agent cost roll-up when the per-model capture lane lands. The ADR decision stands as Accepted.

---

## ADR-075: Single-Laptop Slot Multiplexing and Unified Execution Plan

**Implementation: Shipped (Phases 1–3 complete; AFK benchmark follow-up)**

| ADR requirement                                                                     | Status  | Evidence / gap                                                                                                                                      |
| ----------------------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extend `free-slot` auto-parking to `needs-decision` / `blocked` + safe WIP snapshot | Shipped | Phase 1 (#2722): `machine-parking/service.ts` + `wip-snapshot.ts` (`refs/farmslot/parked-wip/<id>`)                                                 |
| Deferred `restore-pending` priority lane in `dispatch-queue.ts`                     | Shipped | Phase 1 (#2722): `enqueueRestore` queues busy-slot restores ahead of fresh dispatches                                                               |
| Auto-default `waitPolicy: 'free-slot'` on `<= 2` active slots                       | Shipped | Phase 1 (#2722): `resolveEffectiveWaitPolicy` + `countProjectActiveSlotsOnMachine`                                                                  |
| Implement `WorkNode.onFailure` (`isolate` / `skip-dependents`) + periodic tick      | Shipped | Phase 1 (#2722): `work-graph/store.ts` + `startWorkGraphBackgroundTick`                                                                             |
| Detached CI / PR review watch while parked (0 slots held)                           | Shipped | Phase 2 (#2724): `machine-parking/detached-ci-watch.ts` + `ci-watch-step.ts` + `service.ts`                                                         |
| Two-tier portable run reload (Tier-1 warm + Tier-2 `HANDOFF.md` cold continuation)  | Shipped | Phase 2 (#2724): `machine-parking/cold-continuation.ts` + `service.ts` + warm-infra affinity                                                        |
| Unified `Plan` UI (`Queue` \| `Graph` \| `Ideas`) + Strip + AFK Mode + AFK Digest   | Shipped | Phase 3 (#2725): `@farmslot/protocol` execution-plan projections, Command Center `<execution-plan-panel>`, and Companion `Plan` tab (0 native deps) |

---

## Index hygiene notes

These ADR index mismatches are doc-only (fix in `adr/README.md`, not by rewriting ADRs):

- **ADR-034** body is **Accepted**; index incorrectly said Proposed (fixed 2026-06-27).
- **ADR-026** remains **Proposed** — do not mark Accepted until the loop is implemented or the ADR is revised.
- **ADR-013** body still says Proposed while gateway-orchestrated runs are production — historical record; implementation is shipped.

## Maintenance

Update this file when:

1. An ADR follow-up section closes or new follow-ups are added.
2. A roadmap item moves between shipped and active execution.
3. A validator, gateway method, or UI surface makes a prior "not started" row obsolete.

After edits, sync `ROADMAP-next.md` immediate execution order and `IMPLEMENTED-HISTORY.md` if the change reflects newly shipped history.
