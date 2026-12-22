# Farmslot — Agent Instructions

Canonical references: [ARCHITECTURE.md](ARCHITECTURE.md) · [CODE_QUALITY.md](CODE_QUALITY.md) · [apps/command-center/CLAUDE.md](apps/command-center/CLAUDE.md) · [docs/operations/performance.md](docs/operations/performance.md) · [docs/DOCS-GOVERNANCE.md](docs/DOCS-GOVERNANCE.md).

## Repo Layout & Boundaries

- **Monorepo**: `packages/*` (shared contracts/CLI) → `services/{gateway,node}` → `apps/{command-center,command-center-desktop,companion,docs}`, plus project-agnostic `scripts/` (source `scripts/lib/slot-common.sh`; expand `{{var}}` hooks from `projects/<name>/project.json` + `pool/<machine>.json`, where pool overrides project).
- **OSS Purity**: Never put private/proprietary project names, project-specific logic, private checklists, or generated evidence dumps into root `scripts/` or `docs/`. `projects/<name>/` and `pool/` are gitignored; inspect/commit nested project repos inside `projects/<name>/`.
- **Companion Native Deps**: Zero new native dependencies in `apps/companion/package.json` unless Arthur explicitly approves.

## Essential Commands & Runtime Ports

```bash
yarn install --immutable                 # required after creating any new worktree
yarn ci:local                            # dependency-affected local CI parity + changelog check
yarn quality                             # full aggregate local quality gate
cd apps/command-center && yarn typecheck # NEVER run `tsc -b` here (leaks emitted files into src/)
cd apps/command-center && yarn farmdev   # dev stack (gateway + Vite UI; restart to apply gateway edits)
cd apps/command-center && yarn farmslot <cmd> # local CLI — NEVER invoke global `farmslot` or `npx farmslot`
bash apps/command-center/scripts/debug-chrome.sh # CDP on port 9323 (override: FARMSLOT_CDP_PORT; 9222/4355 reserved)
node apps/command-center/scripts/cdp.mjs eval <hash> "<expr>" # or `gateway <method> '<json>'` — no throwaway cdp-*.mjs
```

- **Gateway Ports & Ownership**: Main operator checkout (`~/dev/farmslot`) owns canonical gateway **7777** / UI **5174** (`pool/` hot-reloads; source edits require restarting `yarn farmdev`). Per-worktree sandboxes (`8808+`, `FARMSLOT_DISABLE_ORCHESTRATION=1`) are for validation only — never run `yarn farmslot --url ws://localhost:8809 run create` for normal dispatches.
- **Atomic Dist Builds**: Use `scripts/build-dist-atomic.mjs` for workspace `dist/` refreshes; never rebuild shared `dist/` concurrently under active test readers.
- **Scripted Runner Validation**: Prefer checkout-local `scripted` runner (`docs/operations/scripted-runner-validation.md`; set `FARMSLOT_ENABLE_SCRIPTED_SCENARIOS=1` for scenario mode).

## Git, Scope & Ship Rules (HARD)

- **Approved Scope**: STOP and ask before building unapproved scope. `docs/ROADMAP.md`, `docs/ROADMAP-next.md`, and `docs/IMPLEMENTED-HISTORY.md` are frozen snapshots.
- **Branching & History**: Never commit/push directly to `main`. Never `git commit --amend` (always add new commits). Branch in place off `main`; never hand-edit `farmslot-wt/farmslot-*` or spin extra worktrees unless asked.
- **Conventional Commits**: Every commit and PR title uses `<type>(<scope>)?: <subject>` (imperative, no trailing period; breaking changes append `!` and include a `BREAKING CHANGE:` footer).
- **Changelog Fragments**: Touching any publishable workspace (`packages/*`, `services/*`, `apps/*`) requires `<workspace>/.changes/<branch-with-dashes>.md` with concise user-facing `- ` bullets (never edit `CHANGELOG.md` directly). Enforced by `yarn quality:changelogs:pr`.
- **No Seatbelt on Eval Capsules**: Never start an eval capsule worker (dev, fix-bug or proof; tmux or native) under `sandbox-exec`/macOS Seatbelt, and never add a toggle for it (ADR-030 Amendment 11). Enforced by `services/gateway/src/evals/no-seatbelt-eval-capsule.test.ts`.
- **PR Ready Gate**: If Arthur only says "open a PR", open it and continue through this checklist — a PR URL alone is not done. Before claiming ready/mergeable: (1) `.changes/` fragment present, (2) `gh pr checks` green, (3) independent review + cross-model review (`.agents/skills/cross-model-orchestrator/SKILL.md`) approving the **exact HEAD SHA** using `node packages/agent-runtime/scripts/review-diff-scope.cjs instructions` (round 2+ covers the delta; escalate at round 4, stop at round 5; freeze the approved head once verdicts approve and CI is green), (4) all required findings fixed and re-verified.

## Layer 1 — Blocking Deterministic Gates (`yarn quality`, `yarn ci:local` & CI)

Do not duplicate rules already enforced by fail-closed tooling (exact commands & baselines in [CODE_QUALITY.md](CODE_QUALITY.md)):

- **In `yarn quality` & CI**: `yarn format:check` · `yarn lint` · `yarn typecheck` · `yarn lint:type-escapes` · `yarn quality:imports` · `yarn quality:boundaries` · `yarn quality:structure` · `yarn quality:large-files` (`<=500` LOC code) · `yarn quality:complexity` (`<=120` LOC / `<=25` CC) · `yarn quality:clones` (`>=25` normalized lines Companion↔CC) · `yarn quality:swallowed-exceptions` · `yarn quality:docs-hygiene` · `yarn quality:cached-panel-reads` · `yarn quality:view-links`
- **In `yarn ci:local` & PR CI**: also `yarn quality:authorization` · `yarn quality:method-matrix` · `yarn quality:changelogs:pr`

## Layer 2 — 6-Rule Semantic Review Checklist

Every implementation and review pass checks these six semantic invariants:

1. **Shared-Contract-First**: Reuse named domain types and extend `@farmslot/protocol`, `RunnerDefinition`/`RunnerObservability`, or shared client-cache/URL view-state helpers instead of duplicating logic across apps or branching on runner names. Never regex- or substring-match runner stdout/stderr/TUI text to derive state — use structured hooks, session files, process/pid signals, and Gateway RPC.
2. **Decomposition Trigger**: Extract focused owner modules whenever touching legacy mega-files, tighten ratchet baselines (`--write-baseline`), and delete/replace unused code — never add `@deprecated`.
3. **Single State Owner & Concurrency Purity**: Keep one authoritative owner per state slice; route all persistent screen view/filter/panel state through the canonical URL state helpers (`url-state.ts` / `view-state.ts`) and register every route and query parameter in `packages/protocol/src/surfaces/view-links.ts` (omit defaults, restore before paint, keep secrets/ephemeral flags out, zero raw `location.hash` / `history.pushState` / `history.replaceState` bypasses, and zero Command Center↔Companion parameter drift); prefer events/watchers over polling; teardown every spawned test process on all exit paths.
4. **Trust Boundary & Sibling Callers**: Diagnose and fix root causes, not bandages (null-checks hiding bugs, silent catch wrappers, one-caller special cases). Never log-and-continue (`catch (e) { console.log(e) }`) or swallow exceptions — only recover from genuinely expected errors with a comment explaining why recovery is safe. Enumerate blast radius — callers, sibling sites, schemas, docs, authorization invariants — and verify each before committing.
5. **Runtime Complexity & Render Efficiency**: Zero per-call loops scaling with run/file/record count; batch node-side Git into one trusted command; state process + Git count deltas and before/after measurements on hot-path changes.
6. **Behavioral Proof & Test Speed**: Prove protocol/runtime changes through real endpoints (living recipes, browser CDP on port `9323`, live runner scenarios in `scripts/runner-validation/`) — never mocked unit tests or UI value injection (drive real inputs/keystrokes only). If CDP is unreachable, say so explicitly — never claim UI works from typecheck alone. Extend living recipes for every review fix and prove each new node can fail (break path → watch fail → restore). Keep default tests `<5s` each (no `>=1s` fixed waits; report measured times in PRs).
