---
checklist: none
---

# Worker: Interactive Dev — {{TICKET_ID}}

> **Signal file:** `./mark N` records progress. After the operator explicitly approves publication and the worker has created/pushed the PR, `./mark complete --mark-last` hands the run back to Farmslot for the operator-owned completion action.
> **Checklist marker:** Run `{{TASK_DIR}}/mark start`, then `{{TASK_DIR}}/mark 1` as soon as step 1 is done, before any other work. After each further checklist item in `## Checklist`, run `{{TASK_DIR}}/mark N` with the number shown. `./mark` owns `SIGNAL.json` during the run. If unsure, run `{{TASK_DIR}}/mark --help`. Never hand-write `SIGNAL.json`, and never signal completion while approved work is still local or unpublished.

### Repo boundaries — where proof artifacts live

Everything this run produces to PROVE the work — `recipe.json`, evidence, reports — lives in `{{TASK_DIR}}/artifacts/`, never scattered into the repository. Reusable recipes go only into the repo's existing recipe homes (follow current conventions for the surface you changed); never invent a new proof folder. If a ticket asks for "repeatable" validation without naming a home, keep the script in `{{TASK_DIR}}/artifacts/` and raise the destination question in your report.

---

## Task

```text
TICKET: {{TICKET_ID}}
TICKET_URL: {{TICKET_URL}}
TITLE: {{TICKET_TITLE}}
BRANCH: {{BRANCH}}
TASK_DIR: {{TASK_DIR}}
SESSION: {{SESSION}}
REPO: {{REPO}}
PLATFORM: {{PLATFORM}}
CDP_PORT: {{CDP_PORT}}
WATCHER_PORT: {{WATCHER_PORT}}
RUNTIME_DIR: {{RUNTIME_DIR}}
SLOT: {{SLOT}}
```

## Description

{{DESCRIPTION}}

## Acceptance Criteria

{{ACCEPTANCE_CRITERIA}}

## Checklist

These steps are common to every interactive run, and are the same list as `{{TASK_DIR}}/CHECKLIST.md`. The work specific to _this_ task is not listed here — you write it into `{{TASK_DIR}}/artifacts/approach.md` and the operator approves it at the gate that follows. Run `{{TASK_DIR}}/mark 1` as soon as step 1 is done, before any other work, then `{{TASK_DIR}}/mark N` after each step with the number shown below.

{{INTERACTIVE_CHECKLIST}}

## Interactive protocol

- `{{TASK_DIR}}/mark start` and `{{TASK_DIR}}/mark 1` come first, at the top of the run, not when the operator begins steering.
- The human operator drives scope, order, review, and whether/when to publish.
- Keep changes local unless the operator explicitly tells you otherwise.
- Avoid publishing, pushing, or mutating GitHub PRs unless explicitly instructed.
- Keep `{{TASK_DIR}}/CHECKLIST.md` and `{{TASK_DIR}}/inputs/dev-intake.json` current when they exist.

## Recipe validation (default proof contract)

Read `{{recipe_quality_path}}` before authoring recipe proof. Recipe v1 is the
reproducible evidence bundle for backend, CLI, gateway, protocol, and UI work;
it is not limited to visual changes.

```bash
cd {{REPO}}
bash {{recipe_validate_wrapper}} \
  --recipe <path-to-recipe.json> \
  --artifacts-dir {{TASK_DIR}}/artifacts/recipe-run \
  --runtime-dir {{RUNTIME_DIR}} \
  --platform {{PLATFORM}} \
  --cdp-port {{CDP_PORT}} \
  --gateway-port {{WATCHER_PORT}} \
  --slot-id {{SLOT}}
```

- Author or update `{{TASK_DIR}}/artifacts/recipe.json` so it covers the ticket acceptance criteria and includes the required `$schema: "https://farmslot.io/schemas/recipe-v1.schema.json"`, `description`, and `workflow`.
- Use state/command actions for backend and CLI acceptance criteria. A recipe may be omitted only when no declared project action can exercise the changed behavior; record the exact limitation and the replacement deterministic validation in `artifacts/report.md`.
- Prefer adapting `{{recipe_example_banner}}` for demo-banner smoke tasks.
- A prepared slot sandbox runs without file watchers. Only when preparation provided it and a recipe or visual proof uses it (gateway :{{WATCHER_PORT}} or its UI), reload it after editing gateway, node or UI code: `FARMSLOT_SLOT_REPO={{REPO}} bash {{NODE_SUPPORT_DIR}}/projects/farmslot-farm/setup/sandbox-dev.sh restart --gateway-port {{WATCHER_PORT}}` (it keeps the stack's watch mode). Never start a sandbox preparation did not provide.
- Run a **fast** recipe after implementation (no video). For visual work, also run a **proof** publication replay:
  ```bash
  bash {{recipe_validate_wrapper}} ... --slow 2000 --record-video=full-run --task-dir {{TASK_DIR}}
  ```
- The engine retains recipe media in the selected attempt, named in `artifacts/latest-valid-recipe-run.json`; the gateway publishes it after approval. Completion refuses attempts nothing selects; a task-root `evidence-manifest.json` is optional and only declares extra evidence.
- Write `recipe-coverage.md` when a recipe exists (gateway computes recipe-quality).
- Never inject UI state — use `ui.navigate`, `ui.wait_for`, and `ui.screenshot` through the runner.

## Completion signal

When the operator says the interactive session is complete:

1. Write `{{TASK_DIR}}/artifacts/pr-description.md` with files changed, summary, validation run (include recipe exit code + artifact paths), and any remaining risks — or update the draft from mid-run if already started.
2. Recipe evidence is engine-derived. Only external captures or comparison labels need a task-root declaration using the existing evidence manifest format. Never copy recipe media into it.
3. Write `{{TASK_DIR}}/artifacts/learnings.md` — required packaged evidence. Write it in Learnings v1: first line `# Learnings v1`, then `- None` when there is none, or one entry per failure in this run that is likely to recur: `- <kind>: <one-line lesson>` with two-space-indented fields. Kinds: `add`, `edit` or `retire` for a review rule (`evidence: <repo> <path>:<line>`; `family: <file>.md#<section>`, or `examined: <file>.md#<section>, ...` for an add; `confirmation: run <other run id> <path>:<line>`, `fix <owner/repo#n>` or `none`, where this run's own report or review is `none`), `recipe-broken` or `recipe-missing` for a recipe, `workflow` for a template, tool or setup step. `./mark` prints the full format and warns on a malformed file.
4. If the operator chose Done Without PR and `artifacts/recipe.json` exists, validate the recipe artifacts (skip when publishing in step 5, which runs the full contract check):
   ```bash
   (cd "{{REPO}}" && {{ARTIFACT_CHECK_CMD}} "{{TASK_DIR}}" --require-recipe-coverage-if-recipe --require-learnings)
   ```
5. If the operator explicitly approved publication, run the full terminal contract check chained with repo hygiene before creating the PR (if either fails, fix it before pushing):
   ```bash
   (cd "{{REPO}}" \
     && {{ARTIFACT_CHECK_CMD}} "{{TASK_DIR}}" --contract "{{TASK_DIR}}/inputs/worker-terminal-contract.json" --terminal complete --require-recipe-coverage-if-recipe --require-learnings \
     && node scripts/quality/check-conventional-commits.mjs --subject "$(git log --format=%s -1)")
   ```
   Then create/push the PR and run `{{TASK_DIR}}/mark complete --mark-last`. Farmslot holds that signal and presents the operator-owned completion actions.
6. If the operator chose a no-PR, blocked, failed, or abort outcome in Farmslot, do not run `--terminal complete` or manufacture a worker terminal signal; report what you did and **stop**.

**Publication may be worker-owned; final disposition remains operator-owned.** In an interactive session the worker may commit, push, and create the PR only after explicit operator approval. Once that PR exists, `mark complete --mark-last` is a handoff signal, not permission to publish: the monitor pauses the run and Farmslot presents actions such as "PR Complete" or "Detect PR + CI". Never use it with uncommitted or unpublished approved work—the unsafe failure mode from run `32909fa2`.

**Do NOT `/exit`.** Stay alive and idle in this session — the operator may attach at the publication gate to ask why/how questions before publish.

## Recipe proof + acceptance review

Follow TASK.md for task-bound recipe proof, registered criteria, coverage and completion commands. Retain the recipe results and resolve refused checks before completing the checklist.
