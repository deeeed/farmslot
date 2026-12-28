# ADR-030: Eval Experiments and Result Packages on Run Families

**Status:** Accepted
**Date:** 2026-05-09
**Relates to:** [ADR-013](013-gateway-mediated-orchestration.md), [ADR-018](018-dev-flow-interactive-autonomous.md), [ADR-024](024-run-lanes-and-run-family-model.md), [ADR-025](025-run-family-observability.md), [ADR-027](027-unified-gateway-state.md), [ADR-029](029-production-logging-intelligence-evidence.md)

## Context

Farmslot already has most of the raw material needed to evaluate agent output:

- run families from ADR-024
- execution lanes: `production`, `validation`, and `comparison`
- run artifacts, diffs, screenshots, videos, logs, recipes, and review signals
- family observability from ADR-025
- local-first PR publication packages for `fix-bug`

The missing product concept is not a second “line” taxonomy, and it is not a new top-level `replay` flow. The missing concept is an **experiment** over **result packages**.

A human evaluating a prompt/template/harness/model change does not only compare two run IDs. They compare the packaged output of each trial:

- what code changed,
- what base/head commits were used,
- what screenshots/videos/logs/recipe evidence were produced,
- what self-review or independent review found,
- what acceptance criteria or bug reproduction proof was covered,
- and whether the package proves the original objective.

This applies differently by task profile:

- For `fix-bug`, the package must prove the original bug was reproduced or understood, fixed, and not regressed.
- For `dev`, the package must prove the requested feature or acceptance criteria were implemented.

The eval-experiment foundation work surfaced this architecture gap. The first draft framed replay/reference behavior around “lines,” but in this codebase ADR-024 already uses **lane** as the implemented concept. Keeping both “line” and “lane” would create needless ontology drift.

## Decision Drivers

1. **Do not add a separate line concept.** Use the existing family/lane/run model from ADR-024.
2. **Add experiment as the missing concept.** An experiment is a judgment/comparison over packaged run or reference outputs.
3. **Compare result packages, not bare runs.** Diffs, visuals, evidence, review signals, baseline/head identity, and missing-data state are first-class experiment inputs.
4. **Keep task behavior separate from experiment/replay provenance.** `dev` and `fix-bug` remain execution/task profiles; replay/reference tells how a package was derived.
5. **Keep evaluation separate from publication.** Bugfix publication gates can produce package data, but publication safety policy is not automatically eval methodology.
6. **Preserve v1 safety.** Artifact-only evals must not mutate or link merge-intended GitHub PRs.
7. **Ship incrementally.** The current PR may land a narrow foundation if it is honest about the larger package/eval model.

## Decision

### 1. Family remains the objective scope

A **run family** remains the top-level grouping for one task, ticket, PR lineage, or reference problem space.

The family answers: “what objective are these trials related to?”

Examples:

- the original `fix-bug` run and its follow-up `pr-complete` / `update-branch` runs,
- multiple comparison-lane trials for the same ticket,
- a reference PR and one or more recreated candidate trials,
- future corpus items for recurring prompt/template/harness regression checks.

### 2. Lane remains execution intent, not an eval or line substitute

ADR-024’s lane field keeps its existing meaning:

- `production` — canonical publish-oriented work,
- `validation` — safe validation/replay/certification work,
- `comparison` — intentionally duplicated sibling trials.

A lane is not an eval. A lane is not a second object called a line. It is just execution policy/intent on a run.

### 3. A run is one execution record

A **run** remains the operational execution record:

- flow type / task profile (`dev`, `fix-bug`, `review-pr`, `pr-complete`, `update-branch`),
- lane,
- runner/model/template metadata,
- task file and artifacts,
- slot/branch/commit state,
- completion policy and decisions.

Runs are necessary for execution and observability, but an eval should not depend on reading live run state forever. The output of a run should be captured into a package.

### 4. Add a result package concept

A **result package** is an immutable or versioned bundle of the data needed to judge one trial or reference output.

This is broader than the shipped `ReadyGatePrPackage`. A ready-gate PR package is a publication package; an eval result package is an assessment input package. An experiment package may reference a ready-gate package, but it must also support artifact-only validation outputs that never publish a PR.

A result package should carry, or reference by stable artifact path/hash:

- package identity: `packageId`, version, creation time, producer,
- family identity: `familyId`, project, root ticket/PR/objective,
- source identity: source run ID, source PR, source branch/ref, or source commit,
- task profile: `dev`, `fix-bug`, or another future profile,
- execution lane and completion policy,
- baseline identity: base ref/SHA, head ref/SHA, merge commit when relevant,
- diff data: diff artifact, diff stat, changed files, contribution vs review-input provenance,
- visual evidence: before/after screenshots, videos, visual diffs, missing markers,
- validation evidence: tests, recipe results, logs, traces, acceptance-criteria mapping,
- review evidence: self-review, independent review, bugbot/human review signals, review-depth metadata,
- outcome claims: what bug was fixed or what feature was implemented,
- missing-data list with explicit reasons.

The package is the unit that can be compared, archived, re-scored, and fed into future corpus/regression workflows.

### 5. Add experiment as comparison/judgment over packages

An **experiment** is a first-class record that compares or scores one or more result packages.

An experiment should carry:

- `experimentId`, version, creation time,
- `familyId` / objective scope,
- one `EvalCase`,
- candidate strategies,
- experiment trials,
- objective kind: bugfix, feature/dev, review-quality, harness-regression, etc.,
- rubric and verdict,
- diff-to-diff comparison,
- visual comparison pairs,
- evidence coverage comparison,
- review-signal comparison,
- missing-data state,
- optional human annotations.

Product paradigm:

- **dataset** = catalog of reusable eval cases,
- **dataset item** = one source/objective/reference target that can seed a case,
- **case** = the known PR, prior run, package, or git ref that defines the problem,
- **candidate strategy** = one planned configuration of template, prompt, harness, base recipe, runner, and model,
- **trial** = one artifact-only execution of a candidate strategy for the case,
- **result package** = immutable output/evidence bundle from a reference or trial,
- **experiment** = judgment/comparison over reference and candidate packages,
- **suite draft** = non-executing plan over many dataset items and candidate strategies,
- **scorer config ref** = future scoring intent, not a score result,
- **suite** = future executed batch of many experiments over many cases.

Runtime mapping:

- A case and its trials live inside a run **family**.
- A trial is implemented as a gateway **run**.
- A candidate strategy is mapped to a comparison-run `variant` only at dispatch/runtime boundaries.
- The eval product should lead with cases, strategies, trials, packages, and rubrics; `flowType`, `mode`, `lane`, and `completionPolicy` are runtime controls.

Non-overlap with ADR-024 runtime terminology:

| Term               | Eval product meaning                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `flowType`         | Execution carrier only. A candidate can run through `dev` without meaning the eval is a dev-only product.  |
| `taskProfile`      | Rubric semantics: bugfix evals ask “was the bug fixed?” while dev evals ask “was the feature implemented?” |
| `lane`             | Run policy. Eval trials use `comparison` because old/new templates or models are sibling trials.           |
| `variant`          | Candidate sibling label, not a mode. Examples: `current-template`, `proposed-template`, `codex-gpt-5-5`.   |
| `mode`             | Autonomy/validation behavior preset. It is not used to distinguish eval trials.                            |
| `completionPolicy` | Side-effect policy. Eval trials use `artifact-only` to prevent PR mutation.                                |

### 6. Reference experiment is the v1 experiment type

A **reference experiment** is the first concrete experiment type.

It compares a reference package derived from a known-good merged PR against a candidate package produced by a replay/recreation trial.

The reference package comes from the merged PR:

- PR metadata,
- base/head/merge commits,
- reference diff,
- reference visual/evidence artifacts when available,
- linked ticket/issue context.

The candidate package comes from a new artifact-only run:

- task profile and carrier flow,
- baseline ref/SHA actually used,
- candidate diff,
- candidate visual/evidence artifacts,
- review/validation signals,
- missing-data reasons.

The experiment then compares the two packages, not just the two run records.

### 7. Bugfix and dev have different success semantics

Eval methodology must respect task profile.

For `fix-bug` packages, the core question is:

> Does this package prove that the original bug or failure mode is fixed, with sufficient before/after or reproduction evidence, and without unacceptable regression risk?

Useful evidence includes:

- reproduction or bug-scope artifact,
- before/after UI or state evidence,
- targeted tests or recipe runs,
- changed-code diff,
- self-review/independent-review findings,
- CI or smoke result.

For `dev` packages, the core question is:

> Does this package prove that the requested feature or acceptance criteria are implemented, with sufficient evidence for the changed surfaces?

Useful evidence includes:

- acceptance-criteria mapping,
- feature screenshots/videos/logs,
- tests or recipe validation,
- diff and changed-file analysis,
- review findings.

This means experiment policy is not one-size-fits-all. The package schema can be shared, but rubrics and required evidence vary by task profile.

### 8. Replay is provenance for producing a package

Replay/reference behavior should be modeled as provenance on a result package, not as a separate top-level flow.

Replay provenance answers:

- what source PR/run/commit/branch was used,
- what base SHA was checked out,
- what task prompt/template/harness generated the candidate,
- what runner/model executed it,
- whether the output was artifact-only or publishable.

This leaves `dev` and `fix-bug` as task profiles while allowing “candidate package recreated from PR 123 at commit X” to be compared against the reference package from that PR.

### 9. The foundation is the eval experiment package model

The product contract is now the experiment/package model, not the earlier pairwise eval manifest. Because the product has not shipped to external users, keeping a legacy bridge would create needless dual-source-of-truth debt.

The foundation establishes:

- `ResultPackageManifest` as the durable, hashable evidence bundle for reference/control/candidate outputs,
- `EvalExperimentManifest` as the experiment envelope over one case, candidate strategies, trials, rubric, and package comparison state,
- explicit `EvalCase`, `CandidateStrategy`, and `ExperimentTrial` records instead of generic package entries,
- `EvalDatasetManifest` / `EvalDatasetItem` as the reusable catalog of case seeds,
- `EvalSuiteDraftManifest` as a planning envelope over dataset items and candidate strategy refs,
- `EvalScorerConfigRef` as a future scoring configuration pointer, not a score value,
- package IDs/hashes, `experimentKey`, and idempotent candidate strategy fingerprints,
- `completionPolicy: 'artifact-only'`,
- `eval.experiment.create` and `eval.trial.start`,
- no-PR mutation guards,
- family-observability projection from experiment manifests and result packages.

It does **not** complete the full product. Remaining work includes:

- replay closure with stronger baseline/head identity and richer package metrics,
- gateway-owned suite execution from suite drafts with persisted progress/history,
- scorer execution, score values, and aggregate reports,
- corpus/history dashboards,
- promotion recommendations for template changes,
- external eval exports.

### 10. The `dev` carrier is an implementation detail; experiment trials use comparison lane

Experiment trials currently reuse `flowType: 'dev'` as the runner/template carrier so no new `FlowType` is required. Product semantics live in the experiment manifest and result packages:

- `taskProfile: 'fix-bug' | 'dev'` records what success means,
- `lane: 'comparison'` and a unique `variant` distinguish parallel trials,
- `completionPolicy: 'artifact-only'` prevents PR linking/mutation,
- `mode:'validation'` is not used for comparison-lane candidates under the current run classification invariant.

This does not mean eval “is dev.” It means the runner executes through the existing dev carrier while the experiment/package record stores the real semantics.

Concrete example for a bugfix-template regression:

- Reference source: merged PR `owner/repo#123` that fixed the bug.
- Experiment record: one `EvalExperimentManifest` for the case and rubric.
- Candidate A: `flowType:'dev'`, `taskProfile:'fix-bug'`, `lane:'comparison'`, `variant:'current-template'`, `completionPolicy:'artifact-only'`.
- Candidate B: `flowType:'dev'`, `taskProfile:'fix-bug'`, `lane:'comparison'`, `variant:'proposed-template'`, `completionPolicy:'artifact-only'`.
- Comparison output: result-package rows for diff, visual evidence, validation, review signals, timing, and cost.

### 11. Publication review policy remains separate from evaluation policy

`fix-bug` publication review-depth, ready gates, and public PR mutation rules remain publication safety policy.

Eval packages may include that review evidence, and future bugfix-style evals may choose a rubric that requires independent review evidence. But the current PR should not silently turn publication gates into global eval requirements.

### 12. Baseline identity is required for replay closure

Reference/candidate packages must ultimately persist baseline identity clearly enough to support reliable comparison:

- reference package: original PR base/head SHA and merge commit SHA when available,
- candidate package: actual replay base ref/SHA and resulting head/diff identity,
- harness identity: prompt/template/model/runner/config hashes.

The current PR may only partially capture this. Replay closure is a required follow-up before eval experiments become a durable template-regression program.

### 13. Local suite launch is an ephemeral operator cockpit, not a new durable suite runtime

The near-term suite builder may help an operator search/filter/preview hydrated PRs and runs, add manual package or git-ref cases, collect a UI-local basket, and launch the selected cases against a candidate-strategy matrix. That cockpit is allowed to fan out only through the existing single-case APIs:

1. `eval.experiment.create` once per selected case, carrying stable `datasetId` and `datasetItemId` hooks.
2. `eval.trial.start` once per enabled candidate strategy for that experiment.

`datasetId` is grouping metadata for the local basket/suite draft; it is not part of the single-case experiment identity. PR #78 intentionally re-keys any pre-release/local on-disk experiments that included `datasetId` in `experimentKey`; recreate those experiments rather than trying to reconcile duplicate/forked experiment roots.

The durable records remain the single-case `EvalExperimentManifest`, `ResultPackageManifest`, runs, and family-observability projections. The local launch summary may show operational status, timing/cost estimates, evidence counts, package paths, missing data, and row errors, but it must not become a quality-judgment, report-generation, export, or recommendation surface.

A future gateway-owned suite runner can add restart safety, persisted progress/history, suite-draft execution, scorer execution, and aggregate reports after the UX and fan-out semantics are proven.

## Alternatives Considered

### A. Add a separate line concept alongside lane

**Rejected.**

This duplicates ADR-024 terminology and confuses the implemented model. If the product later wants to rename `lane` to `line`, that should be a deliberate rename, not a new parallel concept.

### B. Add a top-level `replay` or `reference-eval` flow now

**Rejected for now.**

A new flow would mix task behavior, replay provenance, and eval methodology into one axis. It also increases blast radius across protocol, gateway, UI, worker templates, and tests before the experiment/package model is clear.

### C. Compare runs directly without packages

**Rejected.**

Runs are operational records. Experiments need stable, portable, hashable evidence bundles containing diff, visual evidence, validation output, review signals, missing-data state, and baseline identity. Direct run comparison keeps evals too coupled to mutable gateway state.

### D. Reuse `ReadyGatePrPackage` as the only package type

**Rejected.**

The ready-gate package is publish-oriented. Reference experiments and validation runs must support artifact-only outputs with no public PR mutation. The experiment package concept should be broader and may reference ready-gate packages when they exist.

### E. Reuse bugfix publication review depth for all evals immediately

**Rejected for this PR.**

This conflates publication safety with evaluation methodology. Bugfix-style evals can require stronger evidence later, but the foundation slice should record review signals without globally imposing publication gates.

## Consequences

### Positive

- Clarifies that experiments compare evidence packages, not abstract “lines.”
- Preserves ADR-024’s family/lane/run model without duplicating terminology.
- Gives bugfix and dev evals correct task-specific success semantics.
- Allows artifact-only validation packages and publishable PR packages to be compared through one model.
- Gives future corpus/regression workflows a stable experiment/package boundary.

### Negative

- The `dev` carrier remains semantically awkward until the product fully hides carrier details from operators.
- Artifact-only evals still need richer closure before they can be used as a strict quality gate across every template change.

## Follow-Ups

1. Finish the single-experiment cockpit: reference selector, candidate matrix, package comparison table, and family observability `experiments[]` detail.
2. Capture candidate baseline SHA, head SHA, prompt/template/harness hashes, and task-profile metadata for every eval trial package.
3. Add visual and diff comparison UX directly from package evidence.
4. Add operator workflow for selecting a merged PR or prior run, generating several candidate packages, and comparing packages inside a family.
5. Add task-profile-specific rubrics: bugfix proves the issue is fixed; dev proves the feature/ACs are implemented.
6. Add corpus/history views only after package identity and replay closure are reliable.
7. Revisit generalized eval-review policy separately from bugfix publication gates.
8. Make the artifact-only/comparison replay delta portable across slots. Those work branches are kept local-only by `services/gateway/src/projects/start-ref-policy.ts` (`assertStartRefWorkBranchIsLocalOnly`), and only the ≤50MB evidence diff artifact reaches the gateway, so such a run cannot be hydrated onto another slot. Persist a complete, re-appliable contribution patch as a package payload (tracked + untracked + binary), or push to a gateway-owned ref namespace (`refs/farmslot/runs/<runId>`), recorded on `ResultPackageManifest`, so any slot can fetch-and-apply. Enables the ADR-024 activate-on-slot swap for comparison runs without polluting PR remotes.
9. Cross-gateway reference seeding for worktree sandboxes — see [ADR-039](039-run-portable-bundles.md) (`farmrun` bundle export/import). Complements package-based eval references; does not replace slot-level replay delta in item 8.

## Amendment 1: blind trial inputs and comparison eligibility (2026-10-30)

**Status:** Accepted, lead-approved amendment.

**Decision.** A candidate receives the problem statement and a frozen base commit. Reference packages, PR descriptions, reference identities and experiment manifests stay in gateway storage. The candidate uses an independent, shallow Git object store containing the base snapshot and its own work, with no reference objects, remote URLs or fetch access. Slot teardown restores the original Git metadata and retains the candidate work under the existing ownership guards.

Freeze the first worker output before review can change it. Compare its stable patch identity with the reference on the gateway. A matching output is contaminated and excluded from comparisons. Missing blind-input or isolation proof makes a trial invalid for comparison. Package finality and comparison eligibility remain separate facts; historical output bytes are retained.

**Rationale.** Giving a candidate the reference answer measures its ability to copy that answer. Moving a branch to the base while retaining later Git objects does not make the trial blind.

**Consequences.** Existing trials without blind provenance cannot supply valid comparison results. An experiment needs explicit problem text before a new candidate can launch. Production runs keep their current checkout and publication behavior.

**Public surface.** The existing `eval.experiment.create`, `eval.trial.start` and `eval.trial.result.get` methods remain the entry points. Protocol-owned case, trial and result-package records carry the problem statement and comparison eligibility for gateway execution and Command Center readers. Optional wire fields require the normal protocol patch release and matching readers. No new worker command, harness API or dispatch flag is introduced. The normative contract is [Blind eval trials](../reference/blind-eval-trials.md).

## Amendment 2: judge the first output once (2026-10-30)

**Status:** Accepted, lead-approved amendment.

**Decision.** A valid completed eval worker output receives one review as a judge. Invalid blind trials retain their package and reason without judging. Findings are measurements: both passing and issues verdicts finish the artifact-only trial without a fix handoff, another review or a person decision. Eval review axes and disabled production review settings do not suppress this judge. Production review and fix loops retain their existing policy.

Freeze the worker's contribution, evidence, native usage, cost and elapsed worker phase before judging. The final package combines those frozen worker facts with the judge's verdict and findings by severity. Unavailable measurements remain unknown. Replays reuse a completed judge; infrastructure failures remain separate from model quality. Completed historical packages retain their bytes.

**Rationale.** Review-driven fixes measure a model together with its reviewer instead of measuring the model's first output.

**Public surface.** Existing eval entry points, result-package fields and review artifacts carry the result. This adds no dispatch flag or harness command. The normative contract is [Blind eval trials](../reference/blind-eval-trials.md#first-output-judging).

## Amendment 3: blind trial boundary (2026-10-31)

**Status:** Accepted, lead-approved amendment (2026-10-31). Implementation: [#1629](https://github.com/deeeed/farmslot/pull/1629).

**Decision.** Amendment 1's isolated object store is necessary but not sufficient. A blind worker also starts without source-host credentials and inside an operating-system sandbox. Its launch removes GitHub token variables, uses an empty GitHub CLI configuration, clears Git credential helpers and refuses Git SSH transport. Gateway-owned stand-ins in the trial capsule refuse GitHub CLI, credential and SSH-transport calls and record them. Git's trace in the capsule records transports the isolated repository refuses, whichever git binary ran. A recorded attempt makes the trial invalid at first-output capture. A GitHub CLI call that bypasses the stand-in, by absolute path or through a shell profile that reorders `PATH`, fails without credentials but is not recorded.

The sandbox profile is generated from the pool during preparation. It denies reads of the node's other slot checkouts, the blind capsule roots except this trial's boundary, and the GitHub CLI login. Preparation refuses a node without macOS `sandbox-exec`. Dispatch refuses a runner tier that applies its own sandbox, which cannot nest, and a native worker, which does not carry the boundary. A blind worker never starts unsandboxed.

**Rationale.** A candidate used an authenticated GitHub CLI to find the reference pull request and apply its diff. A credential-free probe still read the reference from a sibling slot checkout and from retained Git metadata.

**Consequences.** Blind workers cannot read GitHub. Blind trials run on macOS nodes, with runners and tiers that do not apply their own sandbox. Worker session reloads keep the same boundary. The network stays open, so a source repository readable without credentials needs a network boundary before its blind trials are valid. Production runs keep their credentials and launch path.

**Public surface.** No new RPC, field or flag. The existing invalid reason and dispatch errors carry the outcome. The normative contract is [Blind eval trials](../reference/blind-eval-trials.md#worker-boundary).

## Amendment 4: evaluate proof on a supplied implementation (2026-11-08)

**Status:** Proposed. Lead-assigned proof baseline capability.

**Decision.** Add a `proof` task profile to the existing eval APIs. It admits a farm QA preset, its inputs and its exact configured execution-template snapshot, including package-sourced templates, then runs the existing `qa` flow with explicit ordered ACs. The worker authors, composes, parameterizes and runs recipes for a supplied change. Product code and pinned tool/library inputs are immutable.

Freeze the implementation commit/tree/diff and `qaSource { baseSha, headSha }`. A merged PR uses its merge commit as the implementation and the merge's first parent as the QA base only when that range's stable patch identity matches the complete PR diff; otherwise admission refuses. The supplied diff is derived from the admitted QA range, with the PR diff retained as provenance. Other sources need an explicit committed QA range containing the change; uncommitted-only prior outputs refuse. The independent Git store contains those two shallow snapshots, so existing QA scope resolution can read base..head without exposing other history.

The implementation and QA base are allowed inputs. Golden recipes, retained reference packages, previous task directories and other candidates remain hidden, including gateway-hosted task/eval roots on the same machine. Reuse the existing credential, Git and ownership boundary, with proof-specific read/write rules. Allow writes to the current task and captured runtime-cache roots only where they do not overlap frozen product, Git or pinned inputs. Verify product/input identity and recipe-execution provenance before admitting output.

Freeze the first proof package, registered criteria and worker measurements before the existing one-shot judge. An empty product diff is expected; changed product code invalidates the trial. Equality with the supplied implementation patch is not contamination. For this profile, failed, unexecuted and capture-interrupted cases settle as measurements; completion does not send a worker back for another attempt. Package corruption and identity/scope violations still refuse. No publication or human gate is added.

**Rationale.** Existing fix trials hide the fix and start before it. The proof baseline supplies that fix and measures whether a model can validate it. Reusing QA's requirement that every case pass would trap a model that correctly finds a defect, and would measure gateway-driven retries instead of its first output.

**Consequences.** Implementation trials and ordinary QA keep their contracts. Proof packages carry distinct input/output identities and cannot be pooled with fix-trial results. Public-network limits remain visible and every benchmark row still needs an exposure check; unknown is not clean. The bench owns catalog AC provenance/approval and context exclusions. One profile validation does not authorize a benchmark matrix.

**Public surface.** Extend protocol-owned `EvalTaskProfile` with `proof`. Its experiment creation accepts `acceptanceCriteria` and the existing QA-selection shape, `qaProfileId` plus `qaInputs`. Freeze the admitted QA selection/template, QA source, implementation and proof-package identity in protocol records. Existing `eval.experiment.create`, `eval.trial.start` and `eval.trial.result.get` remain the entry points; existing recipe CLI/SDK and farm QA templates remain the worker interface. The named consumer is spark-bench's proof-only trial planner. The frozen terminal contract carries gateway-owned `proofMeasurement` metadata to the matching agent-runtime patch. Existing mark commands record incomplete outcomes without granting acceptance; harnesses inherit this behavior. Normal protocol versioning and matching-reader rollout apply. See the [proof-profile contract](../reference/blind-eval-trials.md#proof-profile).

## Amendment 5: trial-local candidate templates, 2026-11-14

Status: Proposed. Scope approved on 2026-11-14; paired review is pending.

**Decision.** A `dev` or `fix-bug` trial may name an experiment-owned local Markdown file. Freeze its bytes in the candidate inputs, record their SHA-256 in candidate/result provenance and reuse the snapshot through slot admission and task writing. Do not register it in any configured template catalog.

**Rationale and consequences.** Experiments can compare unpublished templates without changing live-run selection. Catalog-backed trials and ordinary runs retain their existing selection behavior. Source edits after admission cannot change an admitted trial.

**Public surface.** The protocol-owned `EvalTrialStartParams.candidateTemplatePath` is an optional gateway-local file path, consumed by template experiment launchers through the existing `eval.trial.start` RPC. Existing result axes and provenance carry its digest. The agent-runtime export `candidateExecutionTemplate` parses and validates one snapshot for the gateway and hosted CLI task initializer. No new CLI command or harness extension point; harnesses consume the resulting task through the existing lifecycle. Additive protocol fields follow patch versioning. See the [trial-local template contract](../reference/blind-eval-trials.md#trial-local-candidate-templates).

## Amendment 6: before-fix replays on normal slots, 2026-11-15

Status: Proposed. Scope approved on 2026-11-15; paired review is pending.

**Decision.** New `dev` and `fix-bug` trials use ordinary slots at the frozen before-fix commit. Retain neutral task identity, real criteria, autonomous artifact-only execution, candidate template hashes and frozen first output. Add a no-lookup instruction to farm-owned task context. Fresh preparation parks earlier ignored task/temp/artifact inputs outside the checkout while keeping caches and this trial's inputs. These trials create no eval capsule or worker sandbox. Existing capsule trials and proof trials keep their recorded lifecycle.

**Rationale and consequences.** Eval sandbox restrictions prevented normal harness tools from running. Benchmark collection owns detecting answer fetch/read access and discarding exposed rows. Farm eligibility does not wait on that check or treat a matching patch alone as exposure for normal-slot trials. A successful farm run is not a clean benchmark certification.

**Public surface.** No new RPC or caller flag. Protocol-owned trial provenance gains an internal execution policy consumed by gateway prepare, dispatch, collection and cleanup. The gateway Git adapter uses protocol/node/farm-paths' `EVAL_PRIOR_WORK_DIRECTORY` for same-volume prior-input parking. Existing task-init, result-package and harness interfaces remain in use. Matching protocol/gateway readers are required. See the [normal-slot replay contract](../reference/blind-eval-trials.md#normal-slot-before-fix-replays).

## Amendment 7: merged-PR trials default to the capsule, 2026-12-11

Status: Proposed. Scope approved on 2026-12-11 (MANUAL-000240); paired review is pending.

**Decision.** A `dev` or `fix-bug` trial whose case source is a merged PR runs in the blind capsule by default, and any before-fix trial can request it with `isolation: "capsule"`. A trial that needs the capsule and cannot get it refuses to start; it never falls back to a normal slot. `isolation: "exposed"` runs the trial on a normal slot as in Amendment 6, records `exposed` on the run's blind provenance and on the experiment trial, and makes its comparison eligibility `invalid`. A minute-zero probe runs once before the first worker launch and is kept beside the candidate package. Other sources keep Amendment 6's normal slot. Proof trials are unchanged.

**Rationale and consequences.** A normal slot keeps every ref, so a worker can read the merged answer. Patch equality and benchmark ref-checks catch only some of that. The capsule keeps dependency caches, a browser CDP port and `FARMSLOT_CI_BASE_REF` for the fix-bug loop; the steps it cannot run are documented rather than solved by dropping isolation. A direct `eval.trial.start` call now has a deadline: after it, the call fails and no run is created, rather than a late run appearing after the caller gave up.

**Public surface.** Additive protocol fields: `EvalTrialStartParams.isolation`, `EvalBlindTrial.exposed`, `ExperimentTrial.exposed`, `EvalTrialIsolation.probe`. No new RPC or CLI command. See the [capsule default contract](../reference/blind-eval-trials.md#capsule-default-for-merged-pr-trials).

## Amendment 8: proof trials launch without Seatbelt, 2026-12-19

Status: Proposed. Scope approved on 2026-12-18 (MANUAL-000271); paired review is pending.

**Decision.** Proof trials keep the capsule's Git store (the two admitted source snapshots, no remotes, no reference objects), its parking of earlier ignored task, runtime and artifact inputs, its credential-free environment and its recording GitHub CLI and Git transport stand-ins. Their worker no longer runs under `sandbox-exec`: preparation writes no Seatbelt profile and does not require `sandbox-exec`, the launch omits it and `FARMSLOT_BLIND_SEATBELT`, and dispatch no longer refuses a runner tier with its own sandbox. Every capsule worker gets `FARMSLOT_BLIND_TRIAL=1`, so recipes keep the trial browser port and Pi removes registered provider keys before tool shells start; `FARMSLOT_BLIND_SEATBELT` marks only an active Seatbelt. A retained proof trial relaunches without Seatbelt. Dispatch and first-output capture still verify HEAD, `HEAD^{tree}`, a clean index and worktree, the admitted task input digests and the absence of reference objects; a mismatch or a recorded GitHub attempt makes the frozen first output invalid. `dev` and `fix-bug` capsule trials keep Amendment 3's Seatbelt boundary.

**Rationale and consequences.** Proof canaries showed Seatbelt breaking ordinary validation tools: `realpath` parent denials, stat errors on filtered files and `EPERM` listing the task root, which crashed `mm-harness doctor`. Each fix added another profile exception. A proof worker is given the implementation, so its hidden material is reference proof, not code. Without the kernel boundary, reads of other slot checkouts, the capsule's original Git, gateway stores, operator credential files and loopback gateway endpoints are no longer refused; the boundary now prevents accidental access and records attempts, and post-run checks detect product or input tampering. Writes to the harness pin outside the task are not rehashed. A benchmark row still needs its exposure check.

**Public surface.** No protocol, RPC or CLI change. See the [proof Git and filesystem boundary](../reference/blind-eval-trials.md#git-and-filesystem-boundary).

## Amendment 9: scrubbed proof commits and QA worker input verification, 2026-12-19

**Status:** Proposed.

**Decision.** Blind proof trials pack only the admitted base and implementation Git trees (`baseTreeSha` and `treeSha`) into the isolated capsule — zero original commit objects — and synthesize deterministic neutral `scrubbedBaseSha` and `scrubbedHeadSha` commits (`Farmslot Blind Eval <blind@farmslot.invalid>`, `946684800 +0000`, `"Blind proof base snapshot"` and `"Blind proof implementation snapshot"`) via `git commit-tree`. Worker-facing `TASK.md`, `inputs/qa.json`, `qaSource`, `blind.baseSha`, and QA completion checks bind to the effective (scrubbed) base/head pair so commit messages never expose PR numbers or author validation recipes; `FARMSLOT_PREPARE_BASE_SHA` stays pinned to the real `proof.source.headSha` for Runway preflight and pinned receipt checks, and `restore` leaves the original `.git` untouched without exporting synthetic commits. Already-stored proof experiments derive scrubbed commits at `eval.trial.start` without recreating the experiment.

Post-run proof input verification reconciles `proof-inputs.json` with legitimate QA worker outputs while staying fail-closed: symbolic links anywhere under pinned roots remain forbidden; admitted files other than `TASK.md` and the entire `assets/` tree stay exact-set byte-immutable; `TASK.md` enforces exact byte-for-byte prefix immutability (requiring a leading `\n` or `\r` separator when appending to a file that lacked a trailing newline); and new regular files directly under `inputs/` are permitted only when not gateway-reserved and matching `^(qa-[a-z0-9._-]+\.(md|json)|smoke-[a-z0-9._-]+\.(md|json))$`. Pre-existing capsules lacking `taskMd`/`inputsDir` metadata fall back to the exact-match digest check.

**Public surface.** Additive optional fields `baseTreeSha`, `scrubbedBaseSha`, and `scrubbedHeadSha` on protocol-owned `EvalProofSource`. No new RPC or CLI flag.

## Amendment 10: native workers in the blind capsule, 2026-12-20

**Status:** Proposed.

**Decision.** A blind worker may run on Farmslot Chat (`native`) transport. This replaces Amendment 3's refusal of native workers; every other refusal stays. The gateway sends the host the capsule path, whether Seatbelt applies and the exact launch environment, and the launch digest binds all of them. The host validates the capsule, runs the same boundary verification as a terminal launch inside the profile, rebuilds the worker environment from a fixed list of names and starts the runner under `sandbox-exec`. A host that does not know the field refuses the launch. A native worker resumes only in its own capsule. Named native profiles are refused, because their login is outside the capsule.

**Public surface.** None. The normative contract is [Blind eval trials](../reference/blind-eval-trials.md).

## Amendment 11: no capsule trial runs under Seatbelt, 2026-12-22

**Status:** Proposed. Scope approved by the farm lead on 2026-12-22; paired review is pending.

**Decision.** Amendment 8 extends to every capsule trial. `dev`, `fix-bug` and proof workers, on tmux or native transport, launch without `sandbox-exec`, and there is no setting that brings it back. This replaces the operating-system sandbox of Amendment 3, the `dev` and `fix-bug` exception in Amendment 8 and the profile requirement in Amendment 10. The capsule keeps the stripped Git store at the trial base with no remotes, the minute-zero probe, the parking of earlier ignored inputs, the exact-name environment, the empty GitHub CLI configuration, the recording stand-ins, private temp and broker directories, the per-trial Pi home, post-run verification and restore. Claude and the other runners use the operator's login; the per-trial Claude home existed only because the profile hid the operator's. `FARMSLOT_BLIND_SEATBELT` is no longer set. A worker gets the capsule's browser port only when the gateway starts a trial browser there; otherwise it keeps the slot's CDP port. The private native launch still carries `seatbelt: false`, which hosts from before this amendment require, and a host refuses `true`.

**Rationale and consequences.** Seatbelt kept breaking tools a fix-bug worker needs, as it had for proof workers, and each repair was another profile exception. A `dev` or `fix-bug` worker can now read what Amendment 8 lists for proof workers, including other checkouts and the capsule's original Git, where the reference answer is. The capsule removes the answer from where a worker works and records GitHub attempts; it does not stop a worker that searches the disk. A benchmark row needs its exposure check. A native capsule trial started before this amendment cannot resume, because its launch digest no longer matches: the list of admitted environment names changed for every capsule, and the Seatbelt setting also changed for `dev` and `fix-bug`. Start a new trial. Trials on a normal slot are unaffected.

**Public surface.** No protocol, RPC or CLI change. Capsule trials no longer need macOS `sandbox-exec` or a runner tier without its own sandbox. `services/gateway/src/evals/no-seatbelt-eval-capsule.test.ts` enforces the decision. The normative contract is [Blind eval trials](../reference/blind-eval-trials.md#worker-boundary).

## Amendment 12: reusable datasets, ticket intake, held candidates and archive purge, 2026-12-23

**Status:** Proposed. Scope assigned by the farm lead on 2026-12-23; paired review is pending.

**Decision.** Farmslot owns the four jobs that external eval wave scripts did.

1. **Held candidates.** `completionPolicy: 'hold-for-promotion'` is for autonomous `dev` and `fix-bug` runs on live tickets; other modes are refused. The worker commits locally. COMPLETE refuses uncommitted tracked changes and an empty branch, checks commit signatures and freezes the branch head under `refs/farmslot/parked/<slot>/<run>/<sha>`. It then retains the run's output (report, diff and artifacts) and records both as `heldCandidate` on the step: the commit, and the output's manifest digest, bundle digest and report path. A run is refused if its report cannot be read back from the bundle, or if any artifact was not retained. If review stops the run first, Accept is not offered, because it would skip these checks; the person sends the run back or closes it. No step pushes, opens or edits a PR. A person promotes the winner by publishing its branch and recording the PR with `run.adoptPublishedPr`. Parked-work retention keeps the ref until a PR is recorded or the run is archived. `artifact-only` keeps its meaning: its output is never published. `startRef` stays limited to `artifact-only`.
2. **Dataset store.** The existing `EvalDatasetManifest` becomes durable. A case is stored once, as `cases/<caseId>.json`, and each dataset in `manifests/<datasetId>.json` lists case ids. `eval.dataset.get` derives `items` from the cases. Project, task profile, source and `objectiveHash` identify a case, so an upsert without `caseId` reuses the stored case in any dataset of its project. A stored case's objective, source and profile never change. Ids that differ only in letter case are refused, because macOS would store them in one file. Strategies merge by `candidateStrategyFingerprint`. `EvalCase` keeps its reference package for experiments; an `EvalDatasetCase` makes those fields optional, because a live ticket has no reference yet. Datasets and cases also take operator-only `tags`, under the rules of run tags. `eval.dataset.update` changes a dataset's name, description or tags in place.
3. **Ticket intake.** `farmslot eval intake` builds task text in two stages, without a model call. The first stage reads the ticket as it stood before the cutoff, which is the earlier of `--before` and the PR's first commit. It rolls the summary and description back through the changelog, and drops comments created or edited at or after the cutoff. A ticket that changed after the cutoff without its full changelog is refused, and so is a live read that stops before Jira's own count. Credentials are redacted from every output field, and a failing `keys-jira` or `gh` reports only its exit code and HTTP status. The second stage cleans the text. `verbatim-scrubbed`, the default, removes same-project Jira keys, Jira URLs, GitHub URLs, and PR and commit references. `minimal-sanitized` accepts a rewrite and rejects it if it names a file path or code identifier that the original text does not contain. A disguised form, such as a full-width dot or an HTML entity in the host, counts as the plain link. Other URLs stay, because they describe the problem. The gate does not judge plain English, and it cannot tell `word (aside)` from a call written with a space, so a rewrite still needs a reader.
4. **Archive purge.** `eval.archive.purge` lists archived eval runs whose status is `failed`, `cancelled` or `blocked`. It deletes them only with `execute: true`. Each record is read again inside its write queue before deletion. A `done` run, a run with a live record and a run that is not an eval trial always stay. A trial is a comparison-lane run that names its experiment and trial. If the record is deleted but its decision history or session copy is not, the entry carries `cleanupError`. Unknown parameters are refused, so a misspelled filter cannot widen a delete.

**Rationale and consequences.** Eval cases and live ticket bake-offs now share one case identity, so waves can be compared by `caseId`, `objectiveHash` and `candidateStrategyFingerprint`. Optional rerun fields on trials and bench rows record the wave, tool versions, host, assertions and friction. Bench import reads them; `eval.trial.start` does not fill them yet. A held candidate uses disk on its slot until someone promotes or archives it. Jira keeps no earlier version of an edited comment, so intake leaves such a comment out.

**Public surface.** Protocol: `RunCompletionPolicy` gains `hold-for-promotion`; new contracts `eval-datasets` and `eval-rerun`; new RPCs `eval.dataset.create`, `eval.dataset.get`, `eval.dataset.list`, `eval.dataset.case.upsert` and `eval.archive.purge`, which are admin methods. CLI: `farmslot eval intake`. Storage: `.evals/datasets/`, or `state/evals/datasets/` in the home layout; `FARMSLOT_EVAL_DATASET_STORE_DIR` overrides the legacy path. All fields are additive. A gateway from before this amendment treats the new policy as `default`, which publishes, so send it only to a matching gateway.

## Amendment 13: trials that end before their work, 2026-12-24

**Status:** Proposed. Scope assigned by the farm lead on 2026-12-24.

**Decision.**

1. **Worker blocked before any edit.** Amendment 2 finalizes an output its worker blocked. COMPLETE no longer refuses that trial for a missing `ci.local_check` receipt when its frozen first output is the trial base (same head, empty contribution) and the checkout is still that commit with nothing uncommitted. This is the check a no-change result already passes. The worker stopped ahead of its CI step, and the package keeps its reason as the outcome claim. Every other owed check still refuses: a failed, stale or interrupted receipt, another reference, a step without its frozen command, or any change in the checkout.
2. **Run failed before its worker started.** The failure ends the trial. Its experiment row becomes `failed`; its package becomes `final`, `invalid` for comparison, with `worker-never-started` in `missingData`. `eval.trial.result.get` does the same for a run that failed before this amendment. A replay of the run puts the row back to `running` and the package back to a `draft` that is `pending` for comparison before its first step.
3. **One writer per experiment manifest.** A trial's start, its end and its finalization read the manifest again under the experiment's lease before they change it, so trials that overlap keep each other's rows.

**Rationale and consequences.** Two trials that stopped on an environment blocker were recorded as missing a CI receipt, which hid the blocker. Trials whose prepare failed stayed `running` forever, because only COMPLETE finalized a package. A trial that fails after its worker launched is unchanged.

**Public surface.** No new field, method or flag. `eval.trial.result.get` can now write the two manifests of a trial that failed this way.

## Amendment 14: blind review of a pinned change, 2026-12-28

**Status:** Proposed. Scope assigned by the farm lead on 2026-12-28.

**Decision.** `taskProfile: 'review'` evaluates a reviewer instead of an author.

1. **Case.** `baseCommit` and `headCommit` are both required, as full commit ids, and no other profile takes them. The source is a merged PR or a pinned git ref with its repository; a run or a package holds an answer, not a change to read. Admission checks both commits on GitHub, requires the base to be an ancestor of the head, and refuses an empty change.
2. **Trial.** The change is supplied as it is for a proof: two neutral commits with the trees of the real ones, in the blind capsule. The reviewer sees no author, branch, PR, comment or verdict there, and the capsule has no remote. The trial runs in the `dev` flow with completion policy `artifact-only`. It never uses the `review-pr` flow, which is bound to a PR and publishes. It takes no recipe libraries, no fix rounds and no `exposed` isolation.
3. **Checklist.** An arm uses the built-in checklist, a `review-pr` template of the project, or a file named by `candidateTemplatePath`. The content is frozen for the trial, so checklists can be compared as arms, like models. A prompt is compared as a checklist too: a `prompt` axis with its own name, path or hash is refused, because no trial would read it.
4. **Output.** The reviewer leaves `artifacts/review-report.md` and `artifacts/line-comments.json`. They are frozen together before any judge runs, as `first-output.review.json`. The checkout is checked at that point and again when the reviewer is idle, so a late edit counts. A trial is invalid if its reviewer changed the checkout, or left an output that is missing or cannot be read.
5. **Score.** The judge checks the frozen findings against the change: it reports serious defects the review missed and findings the code does not support. The package records the count of findings per severity as `reviewOutput`. A benchmark record can carry the same field as `outcome.reviewOutput`, and Scorecards and the trial comparison show it.

**Rationale and consequences.** Reviewer models and checklists could only be compared on live PRs, where earlier comments are visible and the change moves. A frozen change removes both. The limit of Amendment 11 still applies: the capsule removes the answer from where a reviewer works, but does not stop one that searches the disk. The count of findings is a fact, not a score: a reviewer that reports more is not better.

**Public surface.** Protocol: `EvalTaskProfile` gains `review`; `baseCommit` and `headCommit` on `eval.experiment.create` and dataset cases; `reviewInput` and `reviewOutput` on manifests; error code `EVAL_REVIEW_CASE_INVALID`. CLI: `--profile review`, `--repo`, `--base-commit` and `--head-commit` on `farmslot eval dataset add-case`. All fields are additive; a gateway from before this amendment refuses the profile.
