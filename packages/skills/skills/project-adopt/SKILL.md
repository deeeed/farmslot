---
name: project-adopt
description: Audit, plan, scaffold, and verify Farmslot integration (L0 to L5) for any repository from either the target project or a Farmslot checkout
compatibility: Claude, Codex, Cursor, and Markdown skill runners with repo read/write and shell access
metadata:
  package: '@farmslot/skills'
allowed-tools: Read Write Edit Bash(rg:*) Bash(node:*) Bash(npm:*) Bash(yarn:*) Bash(pnpm:*) Bash(git:*) Bash(farmslot:*) Bash(farmslot-skills:*) Bash(farmslot-agent:*)
---

# Project Adopt (L0 → L5)

Guide any repository from standalone `@farmslot/skills` adoption (L0) to full self-improving Farmslot integration (L5). Works whether this session starts inside the target repository or inside a Farmslot checkout.

## Pragmatic Rule

Always audit first and recommend the **lowest level** that solves the user's current goal. Do not force L5 when L0 or L3 is enough; when the user asks for full Farmslot integration, execute cleanly from the current level up to L5.

## Step 1 — Discover Context & Target Farmslot Instance

1. **Detect workspace role:**
   - Check whether the current working directory is the **target project** or a **Farmslot checkout** (for example, presence of `schemas/project.schema.json`, `projects/`, and `services/gateway/`).
   - If started inside Farmslot, confirm the target project's local path and repository URL before scaffolding.
   - If started inside the target project, inspect it directly before touching any Farmslot pack directory.

2. **Inspect the target repository:**
   - **Project type:** Expo / React Native, Web (Vite, Next.js, SPA), Node / TypeScript library or service, Python, or monorepo.
   - **Package manager & scripts:** detect lockfile (`yarn.lock`, `pnpm-lock.yaml`, `package-lock.json`, `uv.lock`, `pyproject.toml`) and extract existing `test`, `typecheck`, `lint`, `build`, and local CI commands.
   - **Existing agent docs & skills:** check `AGENTS.md`, `CLAUDE.md` (and whether `CLAUDE.md` is already a symlink to `AGENTS.md`), `.agents/skills/`, `.claude/skills/`, `.codex/skills/`, `.cursor/skills/`.
   - **Existing proof surfaces:** unit/integration tests, headless browser / CDP, Expo / iOS simulator / Android ADB, CLI output, screenshots, traces.

3. **Discover available Farmslot instances (required for L1+):**
   - Run the CLI matching your working directory:
     - Inside a **target project**: `farmslot gateway list` (and `farmslot gateway status` when an active profile exists).
     - Inside a **Farmslot source checkout**: `yarn --cwd apps/command-center farmslot gateway list` (and `yarn --cwd apps/command-center farmslot gateway status`) so the workspace checkout CLI is used instead of a potentially older global install.
   - Check `$FARMSLOT_HOME` and common local gateway defaults (`ws://127.0.0.1:7801` or `ws://127.0.0.1:7777`).
   - Confirm with the user **which Farmslot gateway, host machine, and pack directory (`projects/<name>-farm/`)** should own the project pack unless already specified. Never overwrite an existing pack or target an unconfirmed gateway.

## Step 2 — Audit Integration Maturity (L0 → L5)

Score the repository against all six levels and report current status, concrete gaps, and the recommended target level before making changes:

| Level  | Name                                 | Required Artifacts & Capabilities                                                                                                                                                                                                                                     |
| ------ | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L0** | **Skills only**                      | `@farmslot/skills` installed as a `devDependency` and linked via `farmslot-skills sync` (or copy-installed for non-Node repos), passing `farmslot-skills check`. No gateway or slots needed.                                                                          |
| **L1** | **Pack & hooks**                     | `projects/<name>-farm/project.json`, slot pool entry on the target Farmslot host, working `setup`, `preflight`, `health_check`, `teardown`, and `ci.local_check`.                                                                                                     |
| **L2** | **Agent docs & compaction contract** | Canonical `AGENTS.md` + relative symlink `CLAUDE.md -> AGENTS.md`, repo task contract (`.task/` or `temp/tasks/`), `worker_terminal.requireSignal: true`, and `farmslot-agent` completion/mark flow (`./mark`, never hand-editing `SIGNAL.json`).                     |
| **L3** | **Executable recipes**               | `hooks.recipe_action_manifest`, `hooks.recipe_doctor`, `hooks.recipe_run` in `project.json`, plus a starter smoke recipe emitting Recipe Protocol v1 evidence (`artifacts/evidence-manifest.json`, `artifacts/recipe-coverage.md`) using slot-isolated ports/devices. |
| **L4** | **Execution templates & acceptance** | `execution_templates` (`dev`, `fix-bug`, `qa`, `review-pr`), per-flow `acceptance.require: true`, and automated review loop (`review`, `publication_review`, optional `static_review`).                                                                               |
| **L5** | **Self-improvement loop**            | `debrief` (`prompt_file: "templates/debrief.md"`, `ask_on_clean: true`), `postRunDebrief: true` frontmatter on non-read-only templates, `# Learnings v1` checklist instructions, and `vars.knowledge_destination` for domain antipattern drafts.                      |

## Step 3 — Scaffold & Wire

Execute only the levels up to the user's confirmed target level.

### L0 — Skills Only

Choose **one** installation mode matching the repository stack:

#### Option A — JS/TS repos (`devDependency` + zero-drift symlinks)

- [ ] Install `@farmslot/skills` as a `devDependency` (for example `yarn add -D @farmslot/skills`).
- [ ] Add `package.json` scripts and optional layout config:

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

- [ ] Run `farmslot-skills sync` to create relative symlinks (for example `.agents/skills/project-adopt -> ../../node_modules/@farmslot/skills/skills/project-adopt`) with zero copy drift on package upgrades.
- [ ] Wire `skills:check` (`farmslot-skills check`) into local CI so broken or missing symlinks fail fast.

#### Option B — Non-Node / zero-`node_modules` repos (copy mode)

- [ ] Copy skills directly without creating a `package.json` or running symlink `sync`:

```bash
npx --package=@farmslot/skills farmslot-skills install --target . --layout agents
```

- [ ] Verify copies in CI or after upgrades with:

```bash
npx --package=@farmslot/skills farmslot-skills check --target . --layout agents
```

To refresh copies against a newer `@farmslot/skills` version, re-run `install --force` rather than link-mode `sync`.

### L1 — Pack & Hooks

- [ ] Create `projects/<name>-farm/project.json` referencing `schemas/project.schema.json`:
  - Set `name`, `repo_url`, `type`, `default_branch`, and `ci.local_check` (using the repo's real lint/typecheck/test command).
  - Wire `hooks.setup`, `hooks.preflight`, `hooks.health_check`, and `hooks.teardown` using slot template placeholders (`{{repo}}`, `{{port}}`, `{{runtime_dir}}`).
  - Define `prepare.core` and a default `prepare.profiles.<name>` profile that prepares a checkout cleanly without relying on operator-specific shell state.
- [ ] Register at least one slot in the target Farmslot instance's slot pool configuration pointing to a clean checkout/worktree of the target repo.

### L2 — Agent Docs & Compaction Contract

- [ ] Create or consolidate a single canonical `AGENTS.md` at the target repo root covering architecture, dev/test/lint/typecheck commands, validation rules, and the task-directory contract.
- [ ] Link `CLAUDE.md` to `AGENTS.md` via a relative symlink (`ln -s AGENTS.md CLAUDE.md`) so Claude and Codex/other agents read identical instructions with zero drift.
- [ ] Ensure `.task/` and/or `temp/tasks/` are gitignored and follow the Farmslot task-directory contract (`TASK.md`, `CHECKLIST.md`, `SIGNAL.json`, `inputs/handoff.json`, `inputs/worker-terminal-contract.json`).
- [ ] Enable terminal signaling in `project.json`:

```json
{
  "worker_terminal": {
    "requireSignal": true
  }
}
```

- [ ] Document that workers advance and finish tasks exclusively through `{{TASK_DIR}}/mark` / `farmslot-agent mark` (never hand-editing `SIGNAL.json`) and recover after compaction/restarts with the `task-resume` skill.

### L3 — Executable Recipes

- [ ] Add `@farmslot/recipe-runner` and the appropriate adapter (`@farmslot/adapter-web`, `@farmslot/adapter-rn`, or `@farmslot/adapter-node`) when the project does not already have a recipe runner.
- [ ] Wire `hooks.recipe_action_manifest`, `hooks.recipe_doctor`, and `hooks.recipe_run` in `project.json`.
- [ ] Enforce slot-level isolation in `recipe_run` and `prepare` hooks:
  - Web apps: pass slot-scoped `{{port}}` and `{{cdp_port}}`.
  - Expo / React Native apps: pass slot-scoped `{{metro_port}}`, `{{simulator}}`, and `{{adb_serial}}` (isolated simulator/device and Metro port per slot).
- [ ] Add a starter smoke recipe that runs end-to-end without hidden state injection and emits Recipe Protocol v1 evidence (`artifacts/evidence-manifest.json`, `artifacts/recipe-coverage.md`).
- [ ] Keep the built-in `worker_terminal.whenPresent` recipe rule (which already requires `artifacts/recipe-coverage.md`, `artifacts/evidence-manifest.json`, `requireRecipeQuality: true`, and `requireRecipeCoverage: true` whenever `artifacts/recipe.json` is present). If you define an explicit `worker_terminal.whenPresent` array to add project-specific rules, preserve `requireRecipeQuality: true` on the `artifacts/recipe.json` entry so recipe quality gating is not silently dropped:

```json
{
  "worker_terminal": {
    "requireSignal": true,
    "whenPresent": [
      {
        "path": "artifacts/recipe.json",
        "alsoRequire": ["artifacts/recipe-coverage.md", "artifacts/evidence-manifest.json"],
        "requireRecipeQuality": true,
        "requireRecipeCoverage": true
      }
    ]
  }
}
```

### L4 — Execution Templates & Acceptance

- [ ] Author flow execution templates (`dev`, `fix-bug`, `qa`, `review-pr`) under `projects/<name>-farm/templates/worker/` (or a configured `execution_templates.sources` flow tree) with numbered `- [ ]` checklists and explicit `./mark complete --mark-last` / `./mark blocked` stop conditions.
- [ ] Configure `execution_templates.defaults` in `project.json` mapping flows and run modes to template IDs.
- [ ] Enable structured acceptance gates on implementation/fix flows in `project.json`:

```json
{
  "worker_terminal": {
    "requireSignal": true,
    "flows": {
      "dev": { "acceptance": { "require": true } },
      "fix-bug": { "acceptance": { "require": true } }
    }
  }
}
```

- [ ] Configure automated code review (`review.enabled: true`, runner/model/mode, `publication_review`, and optional `static_review` rule pack).
- [ ] Audit new or updated templates with the `worker-template-quality` skill.

### L5 — Self-Improvement Loop

- [ ] Add `projects/<name>-farm/templates/debrief.md` instructing finished workers to explain observations from receipts, surface checklist/tooling/flake friction, and propose minimal workflow edits.
- [ ] Configure `debrief` and `vars.knowledge_destination` in `project.json`:

```json
{
  "debrief": {
    "prompt_file": "templates/debrief.md",
    "ask_on_clean": true
  },
  "vars": {
    "knowledge_destination": {
      "repo": "<git-url-of-docs-or-rules-repo>",
      "path": "<path/to/antipatterns-or-review-guide.md>"
    }
  }
}
```

- [ ] Add `postRunDebrief: true` frontmatter to every **non-read-only** execution template (`dev`, `fix-bug`, `pr-complete`, etc.):

```markdown
---
postRunDebrief: true
---
```

- [ ] Include a checklist step in worker templates to write `{{TASK_DIR}}/artifacts/learnings.md` in `# Learnings v1` format (`LEARNINGS_V1_FORMAT` in `@farmslot/protocol/contracts/learnings`): first line `# Learnings v1`, then `- None` when nothing recurs, or one `- <kind>: <one-line lesson>` entry per recurring failure with kind-specific two-space-indented fields (`add`: `evidence`, `examined`, `confirmation`; `edit` / `retire`: `evidence`, `family`, `confirmation`; `recipe-broken` / `recipe-missing`: recipe evidence fields; `workflow`: one-line lesson only, no extra fields). `./mark` prints the full format and warns on malformed entries.
- [ ] Use the `retro-bulk` skill periodically to curate accumulated retrospectives into canonical rules and resolve decisions cleanly.

## Step 4 — Live Proof

Run the checks matching the target level (use `yarn --cwd apps/command-center farmslot ...` when running from inside a Farmslot source checkout) and record actual command results before reporting completion:

1. **L0 — Skills integrity:**
   ```bash
   # devDependency / symlink install:
   farmslot-skills check --target <project-dir>
   # or copy-only install:
   npx --package=@farmslot/skills farmslot-skills check --target <project-dir> --layout agents
   ```
2. **L1 — Gateway, pack, and slot wiring:**
   ```bash
   farmslot doctor
   farmslot slot check <slot-id>
   ```
   Also run the repo's configured `ci.local_check` command once to confirm clean baseline parity.
3. **L2 — Agent docs & compaction contract:**
   ```bash
   readlink <project-dir>/CLAUDE.md   # must resolve to AGENTS.md
   ```
   Confirm `worker_terminal.requireSignal: true` is set in `project.json` and task directories are gitignored.
4. **L3 — Recipe readiness & smoke proof:**
   ```bash
   farmslot recipe project-hook run recipe_doctor --project <name>-farm --slot <slot-id>
   ```
   Execute the starter smoke recipe and verify `artifacts/evidence-manifest.json` and `artifacts/recipe-coverage.md` are produced without errors.
5. **L4–L5 — Execution templates & dispatch preview:**
   ```bash
   farmslot execution-template lint <templates-dir>
   # or standalone via @farmslot/agent-runtime (runs lintExecutionTemplates):
   farmslot-agent execution-template lint <templates-dir>
   farmslot dispatch preview --project <name>-farm --flow-type dev --ticket <sample-ticket>
   ```
   Confirm zero template lint errors, clean dispatch preview against the chosen gateway, and `postRunDebrief: true` parsed on non-read-only templates.

## Hard Rules

- Never embed personal tokens, secrets, private hostnames, or machine-specific absolute paths in `project.json`, templates, or repo docs.
- Never require a project to replace its existing test stack before proving its first useful recipe.
- Never silently overwrite non-symlink skill directories, active `project.json` files, or an unconfirmed Farmslot gateway profile.
- Always distinguish verified live-proof results from unrun checks in your final summary.
