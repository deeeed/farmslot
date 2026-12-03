---
name: fs-retro-bulk
description: Process pending farmslot retros in bulk — extract a digest, curate learnings into LEARNINGS.md, then resolve the decisions in one pass. Use when the retro inbox has accumulated more than ~5 unresolved items and per-retro accept/dismiss in the UI is too slow, or when you want to feed several runs' signal into the self-improvement loop at once.
---

# FS Retro Bulk

Pending retros pile up in `.runs/<id>.json` as `decisions[]` entries with `type:retrospective` + `resolvedAt:null`. The UI's per-retro accept/dismiss is great when one or two land, but it scales badly: each `accept` triggers an LLM analysis pass via `improvement-engine.ts::analyzeAndPropose()` and each `dismiss` loses the signal entirely. When 10+ retros queue up, neither path is right.

This skill replaces the per-retro loop with a **3-pass bulk workflow**: extract → curate → resolve.

## When to invoke

- Retro inbox shows ≥ 5 pending items.
- Multiple runs in the same flow/family want a single consolidated learning, not one per run.
- You want to seed `LEARNINGS.md` from a window of activity (sprint retro, weekly review).

Skip when:

- A single high-signal retro is sitting alone — use the UI's accept flow so the improvement-engine can propose template diffs.
- Gateway is down — extraction works but Pass 3 needs the WS RPC.

## Inputs / outputs

- **Inputs:** `.runs/<id>.json` (read-only).
- **Pass 1 output:** `.omc/retro-digest/<YYYY-MM-DD>-<project>.md` per project — flow-grouped retros with PR links, ciWatch, REAL-triaged review items, run IDs.
- **Pass 2 output:** appended/created `projects/<name>/learnings/LEARNINGS.md` entries — curated by the human, never auto-appended (per `farmslot/CLAUDE.md` learnings-file rule).
- **Pass 3 output:** `.omc/retro-digest/<YYYY-MM-DD>-resolved.log` audit trail; each pending retro decision has `resolvedAt` + `resolvedAction:'batch-extracted'` set via the gateway WS API.

## Pass 1 — Extract

```bash
python3 scripts/extract-pending-retros.py
```

Idempotent and read-only. Walks `.runs/`, filters for unresolved retros, groups by project + flow, writes per-project digest markdown. Counts and a flat list of run IDs are emitted in a fenced block at the top — Pass 3 reads them straight back.

The digest tags REAL review items from each `payload.reportExcerpt` and structured triage, quotes the full `artifacts/learnings.md` when it is readable (labelling the retrospective's own snapshot as possibly truncated otherwise), and writes a sibling `.json` snapshot of every decision id + hash for Pass 3. Zero REAL rows means "no triage recorded", never "clean": inspect findings and learnings separately.

## Pass 2 — Curate

This pass is **not automated**. Read both digests, decide what's actionable, hand-write entries into:

- `projects/<name>/learnings/LEARNINGS.md` for each affected project

Format mirrors existing entries — H2 per run or per template-change, bullets for findings, **bold** the actionable change. Cross-project lessons go in both files (or in a single `## Template additions (date)` section if the change applies to both templates).

Hard rule from `farmslot/CLAUDE.md`: **never auto-append to LEARNINGS.md**. Clean runs (0 nudges, no REAL items) get no entry. Curate, don't dump: keep a lesson only if the run's record confirms a failure that cost something and is likely to recur and it changes what a worker, reviewer or the engine does; write it as one line where that reader acts (no worker prompt loads LEARNINGS.md); unverified worker claims are dropped (ADR-026 Amendment 1).

For Farmslot review misses, the canonical destination is
`projects/farmslot-farm/fixtures/runtime/review-quality.md`. Follow its maintaining
note: verify the real failure, update the applicable rule before adding one, name
its scope and contradicting evidence, and prune obsolete or unused rules. Record
the rule ID and evidence as the curated destination. No change is valid when the
incident adds no recurring check. Do not append another copy to LEARNINGS.md.

If a learning maps to a concrete template change (worker/self-review/pr-complete/dev/fix-bug), apply it now — surgical edits, not template rewrites. Reference the run IDs that motivated each change in the LEARNINGS entry. Keep template diffs minimum-change: prefer adding one bullet to an existing checklist over restructuring a section.

## Pass 3 — Resolve

```bash
# Safe closeout: only audited decisions whose lesson has a recorded destination.
# The plan is `{"version":1,"decisions":[{runId,decisionId,decisionHash,destination}]}`;
# a decision whose hash changed since the audit, whose run is still active, that is
# already resolved, or that has no destination is skipped with an explicit reason.
python3 scripts/bulk-resolve-retros.py --from-plan <plan.json> --dry-run --receipt <receipt.jsonl>
python3 scripts/bulk-resolve-retros.py --from-plan <plan.json> --receipt <receipt.jsonl> --reason "..."

# Or scope to one digest (its `.json` snapshot carries the decision hashes captured in Pass 1):
python3 scripts/bulk-resolve-retros.py --from-digest .omc/retro-digest/2026-05-07-example-browser.md

# Or a hand-picked subset:
python3 scripts/bulk-resolve-retros.py --run-ids <id1> <id2> ...

# Every pending retro on disk — never against the live farm without a curated destination per decision:
python3 scripts/bulk-resolve-retros.py --dry-run --all-pending
```

Each call sends `run.resolveDecision` over WS (preferring `farmslot --json rpc run.resolveDecision`, with `apps/command-center/scripts/cdp.mjs gateway` as fallback) with `actionId:'batch-extracted'` by default (`--action dismiss` remains available as a compatibility fallback for older gateways). The gateway atomically sets `resolvedAt`/`resolvedAction` on the decision, skips `improvement-engine.analyzeAndPropose()`, and emits `RUN_DECISION_RESOLVED` so the UI quiets immediately. Refuses to run if the gateway (from the active CLI profile or `FARMSLOT_GATEWAY`, default `ws://localhost:7777`) is unreachable. `FARMSLOT_ROOT`, `FARMSLOT_RUNS_DIR` and `FARMSLOT_RETRO_DIGEST_DIR` isolate the inputs and outputs.

The audit log records every resolved run id + decision id + flow + project, plus the `--reason` string — stamped UTC so future archaeology can trace bulk passes back to the LEARNINGS entries that consumed them. `--receipt` appends one JSON line per audited decision (status, reason, decision hash, destination, dry-run flag) so the closeout is reconstructible.

## Feedback ledger — which rule consumed which comment

Retrospectives carry `feedbackCandidates`: one entry per provider comment/review id, merged from the family's `comments-triage.json` and the PR monitor's incidents, with author kind (human/bot/unknown), revision, reviewed commit, attribution (`family-change`, `follow-up-only`, `review-only`, `unknown`) and consumption state. The gateway reads `$FARMSLOT_HOME/state/feedback-ledger.json` (`FARMSLOT_FEEDBACK_LEDGER` overrides) to mark candidates a canonical rule already absorbed; an edited comment keeps the link and shows as revised.

- The learnings-draft card's **Recorded in canonical library** action writes the ledger for the drafts on that card after the library PR merged: one consumption per listed feedback candidate naming the card's drafts, plus one `learning:<hash>` entry per landed lesson so re-analysing unchanged learnings holds the lesson instead of drafting it again.
- Rules curated by hand (this skill's Pass 2) are recorded with `python3 scripts/seed-feedback-ledger.py --coverage <rule-coverage.json> --repo <library repo url> --commit <merged sha> [--github-dir <saved evidence>]`, so the next scan of the same PR does not re-propose them.
- `node scripts/feedback-loop-e2e.mjs` proves the whole loop against an isolated production gateway (candidate derivation, the landed gate, consumption display, plan-mode closeout refusals).

## Resolution semantics — `batch-extracted`

`scripts/bulk-resolve-retros.py` resolves retrospective decisions with `actionId:'batch-extracted'` by default (resolved from the earlier `dismiss` workaround):

1. `@farmslot/protocol` defines `'batch-extracted'` (`RETROSPECTIVE_BATCH_EXTRACTED_ACTION`) on `RunResolveDecisionParams.actionId` / `RetrospectiveActionId` and allows it in `isAllowedRunDecisionAction` exclusively for `type: 'retrospective'` decisions.
2. `runResolveDecision` (`services/gateway/src/methods/run.ts`) records `resolvedAction: 'batch-extracted'` while skipping `improvement-engine.analyzeAndPropose()` (which only fires on `'accept'`), and rejects `'batch-extracted'` on non-retrospective decisions.
3. Command Center UI renders `'batch-extracted'` with a distinct accent badge/label (`Batch-extracted`) separate from `Accepted` and `Dismissed`.

If you ever need to run Pass 3 against an older gateway that does not yet accept `'batch-extracted'`, pass `--action dismiss`.

## Invariants

- Gateway must be up for Pass 3. Pass 1 + Pass 2 work offline.
- Pass 2 is human-driven curation. Refuse to auto-write to `LEARNINGS.md`.
- Audit log appends — never overwrite. Multiple passes per day stack inside the same date file.
- Conventional Commits: any LEARNINGS update or template edit should land under `docs(learnings):` or `chore(templates):` per `farmslot/CLAUDE.md`.

## See also

- `scripts/extract-pending-retros.py` — Pass 1 implementation (digest markdown + `.json` decision-hash snapshot, full worker learnings when the artifact exists).
- `scripts/bulk-resolve-retros.py` — Pass 3 implementation.
- `scripts/seed-feedback-ledger.py` — record hand-curated rule consumption in the feedback ledger.
- `scripts/feedback-loop-e2e.mjs` — isolated-gateway proof of the feedback loop.
- `services/gateway/src/intelligence/feedback-candidates.ts` — candidate identity, dedupe and attribution.
- `services/gateway/src/intelligence/learnings-router.ts` — canonical destination resolution and the landed gate.
- `services/gateway/src/run-completion/orchestrator.ts::createRetrospective()` — where retros are produced.
- `services/gateway/src/methods/run.ts::runResolveDecision()` — the WS handler this skill drives.
- `services/gateway/src/improvement-engine.ts::analyzeAndPropose()` — what `accept` triggers; bulk path skips this.
