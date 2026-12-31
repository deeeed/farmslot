# Changelog

All notable changes to `@farmslot/skills` are tracked here.

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.18.2 - 2027-01-01

- Tell child sessions to report with `farmslot chat send --parent`.

## 0.18.1 - 2026-12-29

- Align workspace dependency ranges with the @farmslot/agent-runtime@0.57.0, @farmslot/protocol@0.100.0 release cohort.

## 0.18.0 - 2026-12-28

- `farmslot-session` tells native sessions to message other Farmslot sessions with `farmslot chat send`, not runner-local tools or a plain-text ending.

## 0.17.0 - 2026-12-27

- `proof-before-pr` documents `--evidence off|stills|clips` and where an indexed still appears on the evidence page.
- Tell `proof-before-pr` users how to show an indexed still under its criterion with `proves` on `index_artifacts`.
- Expand `farmslot-drop` with interactive explanations as a first-class use case (Ask/Change/Explore feedback intents), a responsive HTML authoring playbook, corrected live sandbox CSP (`allow-popups allow-popups-to-escape-sandbox`), and four worked standalone HTML examples (interactive explanation with tappable SVG node/edge IDs, decision comparison, status table, and architecture diagram).
- Add the `local-eval` skill for running blind proof evals and model or library A/B checks on a single Mac, with a zero-dependency `scripts/local-eval-preflight.mjs` that sizes concurrent trials and the pool `max_concurrent_runs` cap from host memory.
- Document `farmslot work prove` and `farmslot work wait` in the `observable-work` skill, with a complete proof example and `--root` / `OBSERVABLE_WORK_ROOT`.
- Add the `observable-work` skill: report work with `farmslot work`, ask decisions in it, and keep the three proof checks apart.
- The `observable-work` skill shows how to name plan steps and report each one.
- The Observable Work skill shows how to add notes, evidence, files, named checks and break-path counts.
- Add the runner-agnostic `operator-learn` skill for turning live incidents, failures, and operator corrections into the smallest durable fix using a code-guard-first promotion ladder across Claude, Codex, Gemini, Cursor, Pi, and Markdown skill runners.
- Add the `proof-before-pr` skill: prove a change, freeze the evidence and publish it with the pull request from t3code, Claude Code, Codex or Cursor, with no Gateway.
- `project-adopt` and `recipe-doctor` now cover keeping recipe output out of Metro and Watchman in Expo and React Native projects.
- `prepare-cooking-run` passes Jira credentials to `curl` over stdin, so they no longer show in its command line, and refuses credentials that contain line breaks or NUL. Set `JIRA_EMAIL` and `JIRA_API_TOKEN` instead of `--jira-email` and `--jira-token`, which still show in the script's own command line.
- Document `--root`, `check`, `reconcile`, `verify --require-pass` and the `--review` flags in the `observable-work` skill.
- `recipe-cook` ends a run with `./mark complete` or `./mark blocked` instead of a hand-written `SIGNAL.json`, and its repo overlays' `rg` discovery patterns now match `.json` recipe files.
- `proof-before-pr` and `recipe-quality` require a trace citation for each acceptance criterion and reject proxy checks (`app.status`, `hasTotals`) and silent test fallbacks as major findings.
- The local eval preflight no longer needs macOS `sandbox-exec` for its `devCapsule` profile.
- The `observable-work` rule asks for a new unit per multi-step task in a long-running session, and none for quick questions.

## 0.16.0 - 2026-12-18

- **Breaking:** remove the `farmslot-clip` skill. Use `farmslot-drop`.
- Add the session sharing guide and document authenticated drop links.

## 0.15.1 - 2026-12-08

- Active-development baseline; add user-facing changes here before release or package publication.
- Align published workspace dependency ranges with the `@farmslot/protocol@0.95.0` cohort (`@farmslot/protocol@0.95.0`, `@farmslot/agent-runtime@0.53.0`).

## 0.15.0 - 2026-12-07

- Add the `farmslot-clip` skill documenting how agents share snippets, links, and self-contained sandboxed HTML/SVG/Markdown/image artifacts via `farmslot clip`.
- Document multi-domain knowledge routing (`vars.knowledge_destination.by_domain`/`default` and domain-scoped `recipe.libraries[].knowledge_path`) in the `project-adopt` and `retro-bulk` skills.
- Add the `farmslot-drop` skill documenting `farmslot drop` and `/drops/<slug>` and update `farmslot-clip` as a documented backwards-compatible alias.

## 0.14.0 - 2026-12-03

- Add `--link` relative symlink mode, multi-layout `--layouts` support, `farmslot-skills sync` (with `package.json` `farmslot.skills` config and dangling `@farmslot/skills` symlink pruning), and CI-friendly `farmslot-skills check` drift verification to the `farmslot-skills` CLI.
- Upgrade `project-adopt` into a full executable L0→L5 Farmslot integration skill covering instance discovery, maturity audit, scaffolding, and live proof.
- Promote generic public `task-resume`, `retro-bulk`, and `worker-template-quality` skills into `@farmslot/skills`.
- Support `--mode copy|link` aliases alongside `--copy` and `--link` in `farmslot-skills` (rejecting conflicting mode flags cleanly).
- Align `project-adopt` L1–L5 maturity numbering 1-to-1 with the live Maturity Matrix (`L1 Basic`, `L2 Recipes`, `L3 Templates`, `L4 Retros`, `L5 Full Loop` with `vars.knowledge_destination`, plus `L0` standalone `Docs/Skills`), document the minimal standalone Recipe Protocol v1 package contract, and add changed-file `ci-local.mjs` wrapper guidance for legacy repos.

## 0.13.26 - 2026-12-02

- Republish on @farmslot/protocol@0.93.0 and @farmslot/agent-runtime@0.51.8.

## 0.13.25 - 2026-11-25

- The child-unit example marks the rows done so far in one call (`mark sub perps-review 1-4`) and finishes with `complete --rows`, instead of one call per row.
- Republished in the 25 Nov cohort release with the other @farmslot packages, so an install resolves one copy of each.

## 0.13.24 - 2026-11-23

- Pin the Recipe Runner 0.52.2 cohort.

## 0.13.23 - 2026-11-21

- Pin the Protocol 0.92.0 producer cohort.

## 0.13.22 - 2026-11-21

- Pin the pending flow and recording timeline producer cohort.

## 0.13.21 - 2026-11-19

- Pin the structural inventory SDK cohort while retaining public protocol 0.91.0.

## 0.13.20 - 2026-11-19

- Pin the qualified invocation-timing SDK cohort with exact package dependencies.

## 0.13.19 - 2026-11-19

- Pin the shared composed-evidence SDK dependency cohort for consistent viewer data.

## 0.13.18 - 2026-11-18

- Align published dependencies with @farmslot/agent-runtime 0.50.0, @farmslot/protocol 0.90.0.

## 0.13.17 - 2026-11-18

- Update the exact dependency cohort for prepared recipe trees and overall progress.

## 0.13.16 - 2026-11-18

- Align exact internal dependencies with the protocol 0.88.0 release cohort consumed by mm-harness 0.96.33.

## 0.13.15 - 2026-11-17

- Align exact dependency pins with the JSON proof diagnostic release.

## 0.13.14 - 2026-11-17

- Align exact dependency pins with the implementation-isolated prepared-cache release.

## 0.13.13 - 2026-11-17

- Align exact dependency pins with the task-bound recipe evidence producer patch.

## 0.13.12 - 2026-11-16

- Align exact dependencies with the prepared-source-witness cohort for mm-harness 0.96.27.

## 0.13.11 - 2026-11-16

- Align exact package dependencies with the protocol 0.87.0 and adapter SDK 0.28.0 cohort.

## 0.13.10 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.1, runner 0.46.19 and runtime 0.48.2 release cohort.

## 0.13.9 - 2026-11-15

- Align exact package dependencies with the protocol 0.86.0 and runtime 0.48.1 release cohort.

## 0.13.8 - 2026-11-15

- Align exact package dependencies with the protocol 0.85.0 and runtime 0.48.0 release cohort.

## 0.13.7 - 2026-11-14

- Align published dependencies with the protocol 0.84 and runtime 0.47 release cohort.

## 0.13.6 - 2026-11-13

- Use the runtime 0.46 catalog snapshot contract for hosted task initialization.

## 0.13.5 - 2026-11-13

- Preserve literal source text and validation evidence in cooking task templates.
- Update shared adapter/runtime dependencies for unchanged-call plan reuse.

## 0.13.4 - 2026-11-12

- Republish against recipe-runner 0.46.13 so consumers load one copy of it, with the faster `status` on checkouts that hold many stale operation records.

## 0.13.3 - 2026-11-04

- Align published dependencies with the native delegation and recording-tail release cohort.

## 0.13.2 - 2026-11-03

- Align published dependency pins with the coordinated protocol, recorded-evidence and duplicate-timestamp timeline fixes.

## 0.13.1 - 2026-10-21

- Align with `@farmslot/agent-runtime` 0.37.0.

## 0.13.0 - 2026-10-20

- Align with `@farmslot/agent-runtime` 0.36.0.

## 0.12.0 - 2026-10-19

- Align with `@farmslot/agent-runtime` 0.35.0.

## 0.11.0 - 2026-10-19

- Align with `@farmslot/agent-runtime` 0.34.0.

## 0.10.0 - 2026-10-19

- Align with `@farmslot/agent-runtime` 0.33.0.

## 0.9.0 - 2026-10-19

- Align with `@farmslot/agent-runtime` 0.32.0.

## 0.8.0 - 2026-10-19

- Align with `@farmslot/agent-runtime` 0.31.0.

## 0.7.0 - 2026-10-19

- Align with `@farmslot/agent-runtime` 0.30.0.
- The `recipe-harness` skill inspects recipes with `farmslot recipe run --list` and `--describe` (allowed tool `Bash(farmslot recipe:*)`), since `farmslot-recipe` is removed.

## 0.6.27 - 2026-10-18

- Align with `@farmslot/agent-runtime` 0.29.5.

## 0.6.26 - 2026-10-18

- Align with `@farmslot/agent-runtime` 0.29.4.

## 0.6.25 - 2026-10-18

- Align with `@farmslot/agent-runtime` 0.29.3.

## 0.6.24 - 2026-10-18

- Align with `@farmslot/agent-runtime` 0.29.2, which merges a QA task's case packages into one acceptance ledger.

## 0.6.23 - 2026-10-17

- Align with `@farmslot/agent-runtime` 0.29.1, which moves to `@farmslot/adapter-sdk` 0.18.1 and `@farmslot/recipe-runner` 0.39.1.

## 0.6.22 - 2026-10-17

- Submit lane handoffs with Enter only and prove delivery from native transcripts or the exact next-tool-call steering block; a retry presses Enter for owned text left in the composer without retyping.

## 0.6.21 - 2026-10-16

- Align the worker dependency set with parent acceptance inheritance and Protocol 0.53.0.

## 0.6.20 - 2026-10-16

- Align the worker dependency set with Protocol 0.52.0 and default pipeline visual review.

## 0.6.19 - 2026-10-16

- Align the worker dependency set with Protocol 0.51.0.

## 0.6.18 - 2026-10-16

- Consume the recipe-runner 0.38.1 still-filename fix throughout the worker dependency set.

## 0.6.17 - 2026-10-16

- Align the worker dependency set with Protocol 0.50.0 and the qualified one-tap visual review readers.

## 0.6.16 - 2026-10-16

- Align the worker dependency set with Protocol 0.49.0 person-device sessions.

## 0.6.15 - 2026-10-15

- Use runtime 0.25.1 for retained task input lookup.

## 0.6.14 - 2026-10-15

- Use the retained task-tooling runtime dependency set.

## 0.6.13 - 2026-10-15

- Use the operator-wait runtime and protocol dependency set.

## 0.6.12 - 2026-10-15

- Align the published dependency set with the plain runtime and action contract names.

## 0.6.11 - 2026-10-15

- Align the published dependency set with protocol 0.47.0 initial resource proof modes.

## 0.6.10 - 2026-10-15

- Use agent-runtime 0.23.1 for native review account preflight and isolated account hooks.

## 0.6.9 - 2026-10-15

- Keep source and review diff identities stable across user Git settings; disable external diff and text conversion.

## 0.6.8 - 2026-10-15

- Align the installed dependency closure with protocol 0.45.0 and retained-run stack attachment.

## 0.6.7 - 2026-10-15

- Use agent-runtime 0.22.1 for verified stopped-host recovery while preserving native session journals.

## 0.6.6 - 2026-10-15

- Align the installed worker dependency closure with protocol 0.44.0 and provenance-bound branch maintenance.
- Keep lane terminals after runner exit, show retained session IDs and support guarded resume with skip-only startup updates.

## 0.6.5 - 2026-10-14

- Use agent-runtime 0.21.3 for guarded farm review startup.

## 0.6.4 - 2026-10-10

- Publish with agent-runtime 0.17.4 so consumers share one dependency copy. No code change.

## 0.6.3 - 2026-10-10

- Publish with agent-runtime 0.17.3 so consumers share one agent-runtime and one protocol copy. No code change.

## 0.6.2 - 2026-10-09

- Publish with agent-runtime 0.17.2 so consumers share one agent-runtime and one protocol copy. No code change.

## 0.6.1 - 2026-10-09

- Publish with agent-runtime 0.17.1 so consumers share one agent-runtime and one protocol copy. No code change.

## 0.6.0 - 2026-10-04

- `import` of `@farmslot/skills/scripts/worker-terminal-contract.cjs` exposes its names: it re-exports `@farmslot/agent-runtime/scripts/worker-terminal-contract.cjs` with a literal `require`, which ESM can follow, instead of a computed path with a repo-relative fallback.
- Skills refer to the recipe runner package as `@farmslot/recipe-runner` (renamed from `@farmslot/recipe-harness`).
- Publish with agent-runtime 0.17.0.

## 0.5.0 - 2026-09-20

- README documents the checklist-shaped skill rule: a skill invoked as a child checklist unit (ADR-060) needs `##` sections and `- [ ]` rows the shared parser can enumerate, informational sections named so the skip list drops them, and numbered labels matching their positions. A prose-only skill cannot be a child unit.

## 0.4.0 - 2026-09-17

- Recipe Cook lane: the runner envelope reports `terminal_status` (`done|blocked|failed`) and `terminal_reason`; the lane no longer reads or rewrites a `STATUS:` line in the run-local TASK.md, and `meta.json` records `terminal_reason`. Templates and skill text drop the field. An envelope without a valid `terminal_status`, or a blocked/failed one without `terminal_reason`, fails the run; the model output stays in `runner-output.txt`. The `tmux-model-driver` launcher and watcher stop mentioning or parsing the field.

## 0.3.0 - 2026-08-03

- Teach recipe authors to start from existing parameterized recipes and compose them node by node before adding new capabilities.
- Active-development baseline; add user-facing changes here before release or package publication.

## 0.2.0 - 2026-07-19

- Teach recipe authors to inspect declared actions and reusable flows before creating new capabilities

## 0.1.3 - 2026-07-08

- Update recipe-quality skill guidance to delegate runtime artifact generation to `@farmslot/agent-runtime`
- `packet`, a skill for packet-shaped operator communication aligned with ADR-048
- Convert task lifecycle scripts to compatibility shims over `@farmslot/agent-runtime`

## 0.1.2 - 2026-07-03

- Colocate finish-contract scripts in `packages/skills/scripts/` (`mark-checklist-step.cjs`, `worker-terminal-contract.cjs`, `check-task-artifact-contract.mjs`) for the initial `@farmslot/skills` and consensys-skills delegation path
- **dev / fix-bug:** terminal `./mark complete` requires `artifacts/learnings.md` + `artifacts/pr-description.md` (not `report.md`)
- `./mark` infers dev/fix-bug flow from embedded checklist `Skill:` header (standalone recipe skills)
- Export `./scripts/worker-terminal-contract.cjs` and `./scripts/check-task-artifact-contract.mjs` from the package

## 0.1.1 - 2026-06-30

- Single-path mark CLI for worker terminal signals.

## 0.1.0 - 2026-06-28

- Add the generic recipe-first skills package and migrate the former top-level recipe cooking kit into `skills/recipe-cook`.
