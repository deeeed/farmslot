# @farmslot/skills

Generic Farmslot skills for Claude, Codex, Cursor, and repo-local agent skill folders.

Public guide: https://farmslot.io/docs/guides/recipe-skills-adoption

## What This Package Is

`@farmslot/skills` is the recipe-first and L0→L5 Farmslot adoption kit. It teaches agents how to adopt Farmslot incrementally, author and review validation recipes, resume tasks safely after compaction, review worker prompt templates, triage live incidents into code guards, and bulk-curate retrospectives.

It does not require Gateway, Command Center, a pool file, slots, or Companion for first use.

## Install

### Recommended for JS/TS repos (`devDependency` + zero-drift symlinks)

Install `@farmslot/skills` as a `devDependency` and link skills with `farmslot-skills sync`:

```bash
yarn add -D @farmslot/skills
npx farmslot-skills sync
```

Add scripts and optional layout config in `package.json`:

```json
{
  "scripts": {
    "skills:sync": "farmslot-skills sync",
    "skills:check": "farmslot-skills check"
  },
  "farmslot": {
    "skills": {
      "layouts": ["agents", "claude"]
    }
  }
}
```

- `farmslot-skills sync` (or `farmslot-skills install --mode link` / `--link`) creates clean relative symlinks (for example `.agents/skills/project-adopt -> ../../node_modules/@farmslot/skills/skills/project-adopt`) so upgrading `@farmslot/skills` updates every linked skill automatically with zero copy drift, and prunes dangling symlinks previously pointing into `@farmslot/skills/skills/`. Requires a `node_modules` linker (npm, pnpm, or Yarn with `nodeLinker: node-modules`); Yarn Plug'n'Play (PnP) repos should use copy mode instead.
- `farmslot-skills check` verifies in CI that every installed or linked skill matches the current `@farmslot/skills` package and exits non-zero with a remediation list when skills are missing, broken, or drifted. Declare `farmslot.skills.layouts` in `package.json` (or pass `--layouts`) so CI also detects a removed layout directory.
- Non-symlink directories and foreign symlinks are never overwritten unless `--force` is passed.

### Zero-`node_modules` / Copy Install (`npx`)

Install file copies directly into a repo-local agent folder (default mode for `install` / `init`; pass `--mode copy` or `--copy` explicitly):

```bash
npx --package=@farmslot/skills farmslot-skills install --mode copy --target . --layout agents
```

Install into multiple layouts or install a subset:

```bash
npx --package=@farmslot/skills farmslot-skills install --target . --layouts agents,claude
npx --package=@farmslot/skills farmslot-skills install --target . --layout agents --include recipe-cook,recipe-doctor
npx --package=@farmslot/skills farmslot-skills check --target . --layout agents
```

Supported layouts:

| Layout   | Destination under `--target` |
| -------- | ---------------------------- |
| `agents` | `.agents/skills/`            |
| `codex`  | `.codex/skills/`             |
| `claude` | `.claude/skills/`            |
| `cursor` | `.cursor/skills/`            |

## Skills

| Skill                     | Purpose                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `project-adopt`           | Audit, plan, scaffold, and verify Farmslot integration from L0 (skills only) to L5 (self-improvement).                        |
| `recipe-cook`             | Turn acceptance criteria, PR intent, or investigation findings into a validation recipe.                                      |
| `recipe-quality`          | Critique recipe and evidence quality; flag fake proof, hidden state injection, and weak claims.                               |
| `recipe-doctor`           | Check local readiness for recipe authoring or execution.                                                                      |
| `recipe-harness`          | Help install or run the local recipe runtime when the project has one.                                                        |
| `proof-before-pr`         | Prove a change before its PR from t3code, Claude Code, Codex or Cursor, with no Gateway.                                      |
| `observable-work`         | Report one attempt at some work as a small local file any tool can read.                                                      |
| `local-eval`              | Run proof evals and model/library A/B checks on one Mac, sized by a memory preflight.                                         |
| `task-resume`             | Discover and safely resume Farmslot-compatible tasks after compaction, restart, or agent switch.                              |
| `worker-template-quality` | Lint and review Farmslot worker/execution prompt templates against contract and quality rubrics.                              |
| `operator-learn`          | Turn a live incident, failure, or operator correction into the smallest durable fix, preferring code guards over prose rules. |
| `retro-bulk`              | Bulk-curate pending Farmslot retrospectives into canonical learnings and resolve decisions in one pass.                       |
| `packet`                  | Communicate plans, blockers, decisions, and evidence reviews as compact operator packets.                                     |
| `farmslot-drop`           | Share live HTML boards, markdown, links, snippets, and sandboxed artifacts via Farmslot Drops.                                |

## Checklist-shaped skills

A checklist step can hand its work to a skill as a **child unit**: the step registers the
skill, `mark` materializes its body as `subtasks/<id>.md` beside the task checklist, and the
worker marks the skill's own rows so progress is visible per row instead of one box open for
the whole review. Farmslot only materializes and observes files; nothing is spawned.

A skill can be a child unit when its body is enumerable by the same parser the task checklist
uses:

- `##` (or deeper) headings and `- [ ]` rows, with at least one row. A prose-only skill cannot be
  a child unit.
- Name informational sections so the shared skip list drops them: `Rules`, `Description`,
  `Task`, `Acceptance Criteria`, `Affected Area`, `Screenshots`, `Comments`, `Root Cause`,
  `Recipe ACs`, `Pre-merge`. Boxes there are never steps.
- If a row label carries its own number (`**3. …**`), it must match the row's position. The
  numbering guard refuses a body where they diverge, because `mark` targets positions.

A template step registers the installed skill and finishes it:

```bash
{{TASK_DIR}}/mark sub start review-pass --step 21 --from .agents/skills/my-review-skill/SKILL.md
{{TASK_DIR}}/mark sub review-pass 1-4      # rows done so far, in one call: n or 2,4-6
{{TASK_DIR}}/mark sub review-pass complete --rows 5-9 --report artifacts/review.md
```

The step's own box is ticked by that `complete`, so the template says what to register, and the
skill owns what to check.

## Adoption Ladder (L0 → L5)

0. **L0 — Docs/Skills (standalone):** install `@farmslot/skills` (`farmslot-skills sync` / `check` or `--mode copy`), canonical `AGENTS.md` + `CLAUDE.md -> AGENTS.md` symlink, and gitignored task dirs.
1. **L1 — Basic (`L1 Basic`):** add `projects/<name>-farm/project.json`, bound pool slot (`pool/*.json` with `ssh_user`), lifecycle hooks (`setup`, `preflight`, `health_check`), and `ci.local_check`.
2. **L2 — Recipes (`L2 Recipes`):** wire `recipe_action_manifest`, `recipe_doctor`, `recipe_run` (or hosted `recipe` provider), `paths.recipe_dir`, and a starter smoke recipe emitting Recipe Protocol v1 evidence with isolated ports/devices.
3. **L3 — Templates (`L3 Templates`):** configure `execution_templates` + verified `defaults`, `worker_terminal.requireSignal: true`, `acceptance.require: true`, `./mark` flow, and automated review loops.
4. **L4 — Retros (`L4 Retros`):** configure `debrief.prompt_file` and `postRunDebrief: true` frontmatter on non-read-only execution templates (`dev`, `fix-bug`, `pr-complete`, `qa`).
5. **L5 — Full Loop (`L5 Full Loop`):** add `# Learnings v1` checklist instructions to primary flow templates (`dev`, `fix-bug`, `pr-complete`) and `vars.knowledge_destination` for domain antipattern curation via `retro-bulk`.

## Source layout

- `bin/`: CLI entry points (`farmslot-skills`, `farmslot-checklist`).
- `src/`: TypeScript metadata and type exports.
- `skills/`: Packaged skill directories installed or linked into consumer repos.
- `scripts/`: Compatibility shims for legacy runtime paths. Runtime logic lives in `@farmslot/agent-runtime`.
- `templates/`: Scenario fixtures and task templates used by the recipe-cook workflow.
- `test/`: Node smoke and behavior tests for CLI commands, installers, and runner scripts.

## Maintenance rules

- `scripts/mark-checklist-step.cjs`, `scripts/worker-terminal-contract.cjs`, and `scripts/check-task-artifact-contract.mjs` are compatibility shims that delegate to `@farmslot/agent-runtime`.
- Keep package payloads self-contained; consumers should not need the Farmslot monorepo.
- Update `CHANGELOG.md` (or add a `.changes/*.md` fragment) before packaging or publishing.
- Run the package readiness guard when files move, bins change, or exports are added.

## Local quality

```bash
yarn workspace @farmslot/skills quality
node scripts/quality/check-farmslot-package-readiness.mjs --packages @farmslot/skills
```

## License

MIT. See [LICENSE](LICENSE).
