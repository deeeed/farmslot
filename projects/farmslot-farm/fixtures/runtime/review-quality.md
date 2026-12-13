# Farmslot review rules

This is the canonical Farmslot rule set and reviewer execution template, maintained for F382. Static reviews retain it through `static_review.instruction_files`; lane reviews read the same file from the reviewed checkout. Change this source, never a frozen task copy.

## Execute the review

1. Freeze the publication base, head and reviewed range. Inventory every changed path against the approved request, using the shared `review-diff-scope.cjs` packet when available. Warm reviews retain the whole-contribution scope inventory and inspect their saved correctness delta.
2. Read each rule below and decide applicability from the diff and affected callers. Open applicable source, producer contracts and tests. A family heading or a claim that a file was read is not an outcome.
3. Put a criteria ledger in the requested review artifact, normally `artifacts/review.md`. Include one row per rule, including exclusions:

   `Rule ID | Applies and why | Outcome | Frozen source/test evidence or gap`

   Outcomes are `PASS`, `FINDING`, `NOT_APPLICABLE` and `NOT_CHECKED`. `PASS` needs cited evidence; `NOT_APPLICABLE` needs a concrete scope reason. Missing source or runtime proof is `NOT_CHECKED`, never an assumed pass. Report an incomplete review explicitly.
4. A `FINDING` needs a concrete failure, its applicable rule, and a changed line or affected changed caller. Every confirmed violation of an applicable rule blocks and requires `REQUEST_CHANGES`. Other findings follow the shared approval policy. A coverage gap alone is not an invented behavior defect. Put pre-existing, unrelated issues outside the diff findings. Rate a finding Blocker or Major only for a failure reachable in a supported configuration and caller, with a concrete trigger that occurs in practice, and cite the failing test, command or code path. Hypothetical environments (unusual locales or paths, scale far beyond the fleet, adversaries outside a security boundary, races that need a crash at one exact instruction) are Minor notes unless the change is itself a security boundary. In delta rounds, review the delta and the prior findings; a new Blocker or Major outside the delta must be a regression the delta introduced.
5. State the frozen head, completeness and evidence limits before the verdict. Use the existing report/signal contract; this file adds no new verdict or protocol field.

Respect the selected validation depth. A static review reads retained source, tests and supplied evidence; it does not acquire a device, start services, dispatch a run or publish. Record missing runtime evidence without claiming it was obtained. For an authorized live review, use the existing recipe-quality guidance and assert the observable result through the real client or gateway. Pixels prove rendering; retained bytes and state readbacks prove data changes. Never inject UI/store values as proof.

## Rules

<a id="fsr-01"></a>

### FSR-01. Fix the demonstrated failure at its shared owner

- Applies to fixes, migrations and new abstractions.
- Inspect the approved trigger and the changed producer, sibling callers and replacement path. Prefer removing the failing work. Carry every required capability to its single owner; remove the replaced path instead of adding a shim, alias or parallel implementation. Derive credential shapes, provider lists and labels from their owning schema/catalog.
- Contradicted by a speculative fix with no approved scope or reproduction, a timeout increase that leaves the demonstrated redundant work, or a second implementation serving the same contract, including copied credential shapes or hard-coded provider lists in consumers. Explicitly approved planned work is a valid trigger.
- Failure: F310/F313 led to removing release copies in [#1747](https://github.com/deeeed/farmslot/pull/1747); F318 needed one worker/preflight environment in [#1758](https://github.com/deeeed/farmslot/pull/1758). F382 carries the standing no-shims and real-bugs-only requirements. [#2139](https://github.com/deeeed/farmslot/pull/2139) removed a second credential-shape definition.

<a id="fsr-02"></a>

### FSR-02. Use current authoritative facts, not inferred state

- Applies to state classification, identity discovery, publication verification, configuration selection and error classification.
- Inspect where each fact comes from and when it remains authoritative. Use explicit dispatch/API records, native receipts and the actual remote or producer. Never derive tickets, ownership, acceptance or completion from free prose, TUI appearance or a regex over incidental text. Parsing a documented wire format or identifying a process from argv is distinct from inferring its turn state. Error messages must name the failed stage and preserve the actual cause; check process status before interpreting its output.
- Contradicted by a local tracking ref treated as proof of the actual remote branch, an unrecognized producer status treated as absence, business state guessed from display text, or a failed child command mislabeled as malformed output. Missing facts remain unknown or explicitly refused.
- Failure: F301 lost a valid session status, fixed by [#1720](https://github.com/deeeed/farmslot/pull/1720); F326 rejected an already pushed branch from a stale ref, fixed by [#1767](https://github.com/deeeed/farmslot/pull/1767). F382 also carries the standing no-prose-inference requirement. [#2161](https://github.com/deeeed/farmslot/pull/2161) fixed child-command failures mislabeled as invalid JSON.

<a id="fsr-03"></a>

### FSR-03. Prove ownership and quiescence before destructive cleanup

- Applies to stop, release, cancel, archive, reset and replacement.
- Inspect all recorded and unrecorded workers, resource owners, handoffs and process identities before acting. Recheck the claim/epoch after asynchronous inspection. Only the owner's confirmed processes may stop; unreadable identity and a protected worker preserve the hold.
- Contradicted by killing before an unrecorded-worker check, treating a missing node as proof of exit, or resetting a checkout after its owner changed. A safe hold is not evidence that cleanup should bypass its guard.
- Failure: F315's unrecorded idle worker required guarded ownership in [#1755](https://github.com/deeeed/farmslot/pull/1755). F375 and the preservation finding in [#1824](https://github.com/deeeed/farmslot/pull/1824) require daemon cleanup after worker checks.

<a id="fsr-04"></a>

### FSR-04. Persist handoffs and preserve history across interruption

- Applies to asynchronous delivery, replay, restart, recovery and replacement of durable records.
- Inspect the durable marker before the effect, exact acceptance binding, generation checks and recovery branches. Reattach to an acknowledged turn; uncertain delivery preserves the worker. Append or retain decision history before replacing an active list.
- Contradicted by re-sending an acknowledged prompt after restart, rebuilding ownership from a display flag, a late result acting on a newer generation, or dropping resolved records without durable preservation.
- Failure: F331/F332 were fixed by [#1782](https://github.com/deeeed/farmslot/pull/1782) and [#1788](https://github.com/deeeed/farmslot/pull/1788); F347/F351 required stable gate IDs and durable history in [#1797](https://github.com/deeeed/farmslot/pull/1797).

<a id="fsr-05"></a>

### FSR-05. Refresh must preserve requested gate authority

- Applies to package refresh, readiness, action projection, approval and final publication.
- Trace the operator's requested policy and the exact reviewed head/inputs through every reader and mutation-time check. Refresh may invalidate stale proof; it may not silently weaken the requested policy. Available actions and final enforcement must agree.
- Contradicted by replacing a requested review requirement with a weaker project default, offering publication despite a known conflict, or accepting an approval against another package or head.
- Failure: F302's unmergeable publication action was fixed by [#1728](https://github.com/deeeed/farmslot/pull/1728); F346's refresh lowered a required review, fixed by [#1792](https://github.com/deeeed/farmslot/pull/1792).

<a id="fsr-06"></a>

### FSR-06. Bound work at the correct owner and keep idle reads cheap

- Applies to polling, file acquisition, retention, locks, resource hooks and interactive reads.
- Enumerate the work added per poll, slot and run, including subprocesses and bytes. Reuse retained results, batch host work and keep heavy acquisition off unviewed/interactive paths. Rechecks inspect changed entities through the existing incremental owner; count work as the store grows. Locks cover the owning run/resource, and timed-out effects cannot retain a farm-wide queue indefinitely.
- Contradicted by recopying evidence during release, full per-slot inspection without a viewer, a whole-store rescan/deep comparison on every recheck, or unrelated runs waiting behind one unbounded hook. A larger deadline does not remove unnecessary work.
- Failure: F313 removed duplicate acquisition in [#1747](https://github.com/deeeed/farmslot/pull/1747); F330 split the farm-wide queue in [#1778](https://github.com/deeeed/farmslot/pull/1778); F372 removed background workspace probes in [#1823](https://github.com/deeeed/farmslot/pull/1823). [#2133](https://github.com/deeeed/farmslot/pull/2133) added a whole PR-rule-store comparison per recheck.

<a id="fsr-07"></a>

### FSR-07. Bind evidence and caches to their actual retained identity

- Applies to output acquisition, digests, caches, reports, review findings and publication evidence.
- Trace producer through retention, selected attempt/head, consumer and displayed claim. Serialize competing writes at their owner. Keep task paths and recipe paths distinct. Exclude only paths explicitly omitted by the retained bundle, and preserve all other missing/changed refusals. Use the canonical producer and exact inputs for gate-validated JSON, including QA scope. If no producer exists, record that gap.
- Contradicted by a stale-head cache used for a current package, overlapping captures that overwrite each other, an alias opening another artifact, a pass derived from evidence belonging to another attempt, or hand-written JSON replacing an available canonical producer. Missing or untimed evidence stays honestly labeled.
- Failure: F304/F305 required exact exclusions and per-run acquisition in [#1722](https://github.com/deeeed/farmslot/pull/1722) and [#1731](https://github.com/deeeed/farmslot/pull/1731); F341/F343 corrected artifact and head identity in [#1794](https://github.com/deeeed/farmslot/pull/1794) and [#1795](https://github.com/deeeed/farmslot/pull/1795). [#2156](https://github.com/deeeed/farmslot/pull/2156) followed a hand-written QA scope rejected by the gate.

<a id="fsr-08"></a>

### FSR-08. Validate real contracts and make tests contradict the bug

- Applies to boundary decoding, type changes, fixtures, regression tests and launch/sandbox/isolation changes.
- Read the producer and every required field. Narrow unknown input or construct a typed fixture; never double-assert through `unknown`, `any` or an equivalent intermediate type. An invalid-input test names its expected type error. Verify the test reaches the changed behavior and fails when that behavior is removed, rather than asserting an unused field or rebuilding the implementation's answer. Launch, sandbox or isolation changes also need supplied evidence of one real launch reaching the model; synthetic tests alone do not prove that boundary.
- Contradicted by a forced value presented as valid domain data, a fixture that passes only because its runner skips typechecking, or a purported behavior assertion that has no consumer-visible effect.
- Failure: review of [#1698](https://github.com/deeeed/farmslot/pull/1698) found incomplete claim fixtures that passed execution but failed the contract typecheck, and a tested field unused by judgment controls. F382 retains the standing ban on double assertions. [#2131](https://github.com/deeeed/farmslot/pull/2131) passed synthetic tests but broke real blind launches.

<a id="fsr-09"></a>

### FSR-09. Keep default tests fast and control time

- Applies to new or changed default tests, especially sleeps, polling, retry, timeout, subprocess, FSEvents and cleanup timing.
- Inspect the clock and scheduler the code actually reads. Drive elapsed time with fake timers or injected time, restore them on every exit, and wait for observable completion rather than a guessed delay. Measure each changed test and default-suite duration. Tests over five seconds belong in the live tier outside default/CI; default suites stay within five minutes. Live proof of external processes uses bounded condition checks in its authorized scope and does not substitute for a timer regression test. In `scripts/tests/` and `scripts/quality/`, child subprocess and FSEvents watchdogs must leave a `>=15s` floor (`>=15_000` ms) so loaded multi-slot hosts do not flake with `ETIMEDOUT`. Parallel tests must not use bare short wall-clock deadlines such as `Date.now() + 500` to gate subprocess or async convergence.
- Contradicted by waiting out a production delay in a unit/CI test, a fixed sleep presented as proof that an effect finished, fake timers that leave an asynchronous completion path untested, a `<15s` hardcoded subprocess or FSEvents timeout in `scripts/tests/` or `scripts/quality/`, or a bare `Date.now() + 500` wall-clock deadline in parallel tests.
- Failure: review of [#1708](https://github.com/deeeed/farmslot/pull/1708) caught a fixed-sleep proof; F382 imports the standing real-timer prohibition after repeated slow and flaky tests; [#2554](https://github.com/deeeed/farmslot/pull/2554) fixed 500 ms wall-clock budgets flaking under load; [#2575](https://github.com/deeeed/farmslot/pull/2575) and [#2576](https://github.com/deeeed/farmslot/pull/2576) raised `<15s` subprocess and FSEvents timeouts in `scripts/tests/` and `scripts/quality/`.

<a id="fsr-10"></a>

### FSR-10. Share UI state and keep asynchronous layout stable

- Applies to Command Center and Companion views, shared models, loading, warnings and errors.
- Trace the common view model and every affected client. Keep useful prior data during background reads. Reserve the final layout space or use an overlay for transient content; inspect poll/load/error transitions and the actual rendered or accessible state when evidence is supplied.
- Contradicted by separate implementations of one shared decision, controls reading a different flag than the test, or a banner/skeleton changing surrounding layout on each refresh. Static source inspection does not establish a measured visual result.
- Failure: F342's misleading panels/rounds were fixed in [#1793](https://github.com/deeeed/farmslot/pull/1793) and [#1806](https://github.com/deeeed/farmslot/pull/1806); [#1819](https://github.com/deeeed/farmslot/pull/1819) corrected terminal layout and irrelevant progress notices.

<a id="fsr-11"></a>

### FSR-11. Restore persistent view choices through the URL

- Applies to a person's persistent view choices: filters, sorting, selected entity, tabs, expanded panels, review rounds, and shareable deep links across Command Center, Desktop, and Companion.
- Inspect round-trip through the shared context-configured URL mechanism (`url-state.ts` / `view-state.ts`). Register every route and URL query parameter in `packages/protocol/src/surfaces/view-links.ts` (`view-links-schema.ts` / `view-state.ts`) so Desktop `desktop:copy-current-link` and Companion deep links stay in sync, keep parameter names identical across Command Center and Companion (zero drift), avoid raw `location.hash` / `history.pushState` / `history.replaceState` bypasses outside the canonical URL helpers, and verify with `yarn quality:view-links` (`scripts/quality/check-view-link-contract.mjs`). Omit defaults; reload and Back/Forward restore the chosen view before paint. Keep ephemeral interaction state and private or unsaved form content out of the URL.
- Contradicted by a persistent choice missing from the URL, an unregistered route or query parameter missing from `packages/protocol/src/surfaces/view-links.ts`, drifted parameter names between Command Center and Companion, a raw `location.hash` or `history.pushState`/`history.replaceState` write outside the canonical URL helpers, a duplicate per-view mechanism, encoded defaults, restoration after paint, or private/unsaved form content in the URL.
- Failure: F386's run-detail panels did not update the URL and sharing could not carry the selected options. F341's missing artifact URL state was corrected in [#1794](https://github.com/deeeed/farmslot/pull/1794). Unregistered routes/parameters and Companion parameter drift broke Desktop `desktop:copy-current-link` until enforced by `yarn quality:view-links`.

<a id="fsr-12"></a>

### FSR-12. Bind native-owner and package-hash authority fail-closed

- Applies to native worker/session ownership, background run actions, approval/attestation gates and publication package bindings.
- Inspect that principal authority bindings stay distinct and fail-closed: background and run-creator actions bind `createdByPrincipalId` to `createdByPrincipalGeneration` (never falling back to ambient `system` or skipping creator checks); delegated static reviews record the delegated native owner as `createdByPrincipalId` (with `createdByPrincipalGeneration` cleared) while keeping `requestedByPrincipalId` / `requestedByPrincipalGeneration` for audit only without granting authority; and native worker/session profile ownership separately resolves `nativeOwnerPrincipalId` through a generation-zero owner check (`resolveNativeWorkerOwner` / `resolveReviewWorkspaceOwner`) and matches every native session context to that owner even when `createdByPrincipalId` and `nativeOwnerPrincipalId` differ (such as a follow-up run created by another principal that inherits a live parent's `nativeOwnerPrincipalId`). Inspect that package-bound gates, attestations and refreshes verify the exact `packageHash`, `packageHeadSha` and `reviewSubjectHash` against the displayed package and current owned head, refusing missing, stale or mismatched hashes instead of silently adopting latest state.
- Contradicted by acting on an unverified or retired principal owner, cross-validating `nativeOwnerPrincipalId` against `createdByPrincipalGeneration`, granting authority from audit-only `requestedByPrincipalId`, inventing a synthetic or ambient `system` owner, or accepting a gate approval, attestation or refresh when `packageHash` or head SHA is missing or changed.
- Failure: [#1260](https://github.com/deeeed/farmslot/pull/1260) bound stored creator owners to `createdByPrincipalGeneration` while keeping native profile authorization on its generation-zero owner check (ADR-051 A5); [#1111](https://github.com/deeeed/farmslot/pull/1111) and [#1815](https://github.com/deeeed/farmslot/pull/1815) enforced fail-closed package-hash and head bindings at refresh and publication.

<a id="fsr-13"></a>

### FSR-13. Keep synced multi-copy scripts in verified parity

- Applies to lifecycle wrappers, checklist markers, pack generators and scripts that exist in more than one package or mirror (`packages/agent-runtime`, `packages/skills`, `scripts/quality`, `projects/farmslot-farm`).
- Inspect whether a single canonical owner can replace duplicated scripts. Where distribution requires synced copies or a generated companion artifact (`review-pack.json`, packaged skill scripts), update every copy in the same commit and assert byte or contract parity with a deterministic check (`single-canonical-worker-scripts.test.mjs`, `review-pack.mjs --check`, CJS/ESM export guards).
- Contradicted by editing one copy of a shared worker/runtime script while leaving a mirrored copy stale, committing a hand-edited generated pack out of sync with its source, or introducing a new copied script without a parity test.
- Failure: [#274](https://github.com/deeeed/farmslot/pull/274) added `single-canonical-worker-scripts.test.mjs` after duplicated worker lifecycle scripts drifted; [#2346](https://github.com/deeeed/farmslot/pull/2346) enforced generated pack parity via `review-pack.mjs --check`.

## Maintaining the rules

### Closed recursive self-improvement loop (ADR-026)

Farmslot improves its own dogfooding pack through one closed, human-gated loop:

1. **Production friction** — a real run, CI check, review miss or gate failure exposes a recurring defect with retained evidence (run ID, artifact path, file and line).
2. **Root-cause fix** — fix the defect at its shared code owner first (`FSR-01`) and add a deterministic test or hygiene check that contradicts the bug (`FSR-08`).
3. **ADR-026 learnings curation & human-approved proposal** — workers emit structured `# Learnings v1` entries (`evidence`, `family`/`examined`, outside `confirmation`); bulk or per-run curation (`fs-retro-bulk` Pass 2 and `docs/reference/learning-curation.md`) verifies outside confirmation against retained run records and presents a rule proposal for human decision before any repository rule edit.
4. **Approved checklist & review-rule update** — only after human approval, and only for residual failure classes that code alone does not eliminate, sharpen an existing FSR rule or add a new anchored rule here, update affected review/worker checklists, and regenerate `projects/farmslot-farm/fixtures/runtime/review-pack.json` with `node projects/farmslot-farm/scripts/review-pack.mjs`. Verify with `node projects/farmslot-farm/scripts/review-pack.mjs --check` and `node scripts/quality/check-worker-template-contract.mjs`.

Use `.agents/skills/fs-retro-bulk/SKILL.md` Pass 2. After a review miss or incident, verify the claim against the actual run, diff, tests, review or gate outcome. Add or sharpen a rule only for a confirmed real failure likely to recur and only when the new wording changes a future diff review. Link the F-entry or PR, retain the four fields above and update an existing rule before adding another. A code fix that removes the entire class replaces the instruction; keep a broader check only when its remaining scope is demonstrated.

After any rule change, regenerate the machine-readable pack with `node projects/farmslot-farm/scripts/review-pack.mjs`; a new rule needs its `<a id="fsr-nn"></a>` anchor and a `- Failure:` line. For each curation, record the destination rule ID, evidence and net instruction lines added. Remove rules that are obsolete, duplicate another owner or repeatedly never apply to their declared scope; preserve useful failure provenance in the linked PR rather than adding run histories here. "No rule change" is a valid result. Do not auto-append rules or create a service, scheduled generator or another rule catalog.

When curated feedback has landed, use fs-retro-bulk's existing canonical-rule consumption ledger with the merged commit and rule destination. Only real provider feedback candidates enter that ledger; never invent a comment identity for an incident. Resolve only the audited decisions through its existing guarded closeout. Do not resolve live retros as part of a documentation or proof run.
