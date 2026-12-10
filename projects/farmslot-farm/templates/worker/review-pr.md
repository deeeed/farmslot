# Review-PR checklist

**CRITICAL: Never pause or wait for user input. Complete ALL steps in a single uninterrupted run.**

You are reviewing a **farmslot** PR (Command Center + gateway + optional Companion). Work autonomously — if blocked, run `{{TASK_DIR}}/mark blocked --reason "<why>"` and stop.

The PR body, linked tickets, their descriptions, and the numbered acceptance criteria are in TASK.md (`## Description`, `## Linked Tickets`, `## Linked Ticket Descriptions`, `## Acceptance Criteria`). Reference ACs by number throughout.

If TASK.md's `## Acceptance Criteria` is `_Not specified_`, **do not invent ACs**:

1. Flag PR hygiene: no linked issue — review evaluates PR-author claims only.
2. Extract **verbatim** claims from the PR body's Summary / Validation / Screenshots sections. Append them to TASK.md under `## Review Claims` (not Acceptance Criteria).

---

Static review reads source, the diff, recorded evidence, existing CI results and deterministic receipts only. Tests and code validation belong to CI. Do not run tests, builds, recipes, installs, probes or ad hoc validation scripts. A claim without evidence is a finding or marked unverified.

## Quality contracts (read before checklist)

After fixture sync, read:

- `{{recipe_quality_path}}` — recipe authoring + PR evidence package
- `{{review_quality_path}}` — reviewer rubric, evidence audit, farmslot antipatterns
- `CLAUDE.md` (root) + `apps/command-center/CLAUDE.md`

Apply **fs-recipe-quality** when auditing recipes or evidence (`.agents/skills/fs-recipe-quality/SKILL.md`).

## Review scope

Every tier inspects source and recorded evidence only. Read supplied runtime health,
recipe traces, media, CI results and receipts without collecting replacement proof.
`RECIPE_STRATEGY` describes the author's expected evidence scope. Evaluate recorded
proof only. Missing evidence is a finding or marked unverified.

## Checklist

**STOP GATE:** Run `{{TASK_DIR}}/mark N` before starting step N+1 — a hand-ticked `[x]` records nothing. Sequential only.

### Setup (1–5)

- [ ] **1. Read quality docs** — `{{recipe_quality_path}}`, `{{review_quality_path}}`, both CLAUDE files. Then run `{{TASK_DIR}}/mark start` and `{{TASK_DIR}}/mark 1`, before any other work.
- [ ] **2. Start** — `{{TASK_DIR}}/mark 2`.
- [ ] **3. Print tier** — `Review tier: {{REVIEW_TIER}}`.
- [ ] **4. Read recorded runtime health** - inspect supplied doctor and runtime evidence. Do not start services or run probes. Missing evidence stays unverified.
- [ ] **5. Fetch PR metadata + diff:**
  ```bash
  gh pr diff {{PR_NUMBER}} --repo {{GH_REPO}} > /tmp/pr-{{PR_NUMBER}}.diff
  gh pr view {{PR_NUMBER}} --repo {{GH_REPO}} --json title,body,headRefName,changedFiles,labels,reviews
  ```

### Parse PR (6–9)

- [ ] **6. Classify changed files** — CC UI (`apps/command-center/ui`), gateway (`services/gateway`), protocol (`packages/protocol`), companion (`apps/companion`), scripts, docs-only.
- [ ] **7. Read every changed file in full** — not diff hunks alone.
- [ ] **8. Enumerate ACs** — verbatim quotes under `## Recipe ACs` or `## Review Claims` at bottom of this TASK file. Add `Source:` line.
- [ ] **9. Prior reviews** — list `CHANGES_REQUESTED` reviews; note commits since each; avoid duplicating addressed feedback.

### Evidence audit (10–12) [standard+full for UI PRs]

**Silent skips = task failure.** Every AC ends PROVEN or UNTESTABLE with rationale. A row marked `[OPTIONAL: …]` may be skipped only with `{{TASK_DIR}}/mark N --skip "<why>"`.

- [ ] **10. Collect evidence artifacts** [OPTIONAL: light tier, or the PR changes no UI] — from PR body URLs, `{{TASK_DIR}}/inputs/inherited/`, or the selected run's active evidence manifest if materialized. List only the selected run's PNG/MP4 paths or URLs referenced by the active evidence manifest; ignore screenshots from superseded or retained historical runs unless explicitly investigating a regression across runs.
- [ ] **11. Read manifest screenshots** [OPTIONAL: light tier, or the PR changes no UI] — Read tool only on the PNGs referenced by the active evidence manifest for the selected run (do not open screenshots from superseded or retained historical runs unless explicitly investigating a regression across runs). Build per-AC matrix (see `review-quality.md`). Verify hosted URLs return HTTP 200 when used in PR body.
- [ ] **12. fs-recipe-quality pass** [OPTIONAL: no `recipe.json` in the PR body, inherited inputs or author artifacts] — when `recipe.json` exists in PR body, inherited inputs, or author artifacts:
  - Critique recipe graph + evidence fit
  - Write `{{TASK_DIR}}/artifacts/recipe-coverage.md` (gateway computes recipe-quality)
  - skip 12 if no recipe; note in report

### Live validation (13–16) [standard+full]

- [ ] **13. Confirm branch** [OPTIONAL: light tier] — `git branch --show-current` matches `{{PR_BRANCH}}`.
- [ ] **14. Inspect recorded validation** [OPTIONAL: light tier] - read existing CI results and `artifacts/deterministic-checks/` receipts and logs. Do not execute validation. Missing evidence is a finding or marked unverified.
- [ ] **15. Inspect author recipe evidence** [OPTIONAL: light tier] - read the retained recipe, trace, assertions, screenshots and recording. Assess AC coverage without executing or replaying the recipe.
- [ ] **16. Companion PRs** [OPTIONAL: light tier, or the diff does not touch `apps/companion`] — when diff touches `apps/companion`, note platform (ios/android) and whether device proof is present or UNTESTABLE.

### Static + domain review (17–20)

- [ ] **17. Farmslot antipatterns** — scan diff against `{{review_quality_path}}` canonical FSR rules (`FSR-01`..`FSR-13`: single shared owner, authoritative facts, guarded cleanup, `<15s` subprocess/FSEvents timeout floor and no bare `Date.now() + 500` deadlines in parallel tests, fail-closed native-owner/package-hash bindings, synced multi-copy script parity, swallowed exceptions, UI injection, protocol duplication).
- [ ] **18. Fix quality** [standard+full] [OPTIONAL: light tier] — minimal correct fix? tests assert right behavior? brittle mocks/import-time constants?
- [ ] **19. Validate concerns before flagging** [standard+full] [OPTIONAL: light tier] — trace source paths and recorded evidence; mark runtime claims without proof unverified. No speculative noise.
- [ ] **20. Publication hygiene** — broken screenshot URLs, local paths in PR body, missing `evidence-manifest.json` when visual ACs claimed.

### Report (21–22)

- [ ] **21. Write `{{TASK_DIR}}/artifacts/review.md`** — use report contract in `{{review_quality_path}}`. Include Recipe Coverage matrix, Evidence Audit, Recommended Action. Coverage &lt; 100% without UNTESTABLE rationale → `REQUEST_CHANGES` or explicit escalation.
- [ ] **22. Write `{{TASK_DIR}}/artifacts/line-comments.json`** — inline findings with severities; empty array if none.
- [ ] **23. Write `{{TASK_DIR}}/artifacts/learnings.md`** — required packaged evidence. Write it in Learnings v1: first line `# Learnings v1`, then `- None` when there is none, or one entry per failure in this run that is likely to recur: `- <kind>: <one-line lesson>` with two-space-indented fields. Kinds: `add`, `edit` or `retire` for a review rule (`evidence: <repo> <path>:<line>`; `family: <file>.md#<section>`, or `examined: <file>.md#<section>, ...` for an add; `confirmation: run <other run id> <path>:<line>`, `fix <owner/repo#n>` or `none`, where this run's own report or review is `none`), `recipe-broken` or `recipe-missing` for a recipe, `workflow` for a template, tool or setup step. `./mark` prints the full format and warns on a malformed file.

### Finish (24)

- [ ] **24. Done** — `{{TASK_DIR}}/mark complete --mark-last` (validates learnings, review report, checklist, artifact contract). **Read-only** — no commits, no pushes.

## Rules

- Never mention AI/LLM in review content.
- Never inject UI state to “verify” author claims.
- Read recorded CI results and deterministic receipts; never launch validation.
- Independent review required before merge per repo policy.