# Changelog

## Unreleased

- Active-development baseline; add user-facing changes here before release or package publication.

## 0.2.0 - 2026-12-07

- Add live Pi observability footer (`tok/s`, TTFT, context fill with rollover thresholds, prompt cache hit %, session cost, active tool badges), auto-refreshing active task/checklist widget, `/farmslot-task` and `/farmslot-stats` commands, and `FARMSLOT_PI_UI=0` headless opt-out.
- Polish `@farmslot/pi-extension` for standalone MetaMask skills users (zero Farmslot daemon/CLI required): fall back to `mm-harness checklist mark` when `<taskDir>/mark` and `farmslot-agent` are absent, return a clean actionable error instead of raw `ENOENT` when no mark runner is installed, avoid injecting `farmslot_mark` / `SIGNAL.json` prompt guidelines outside an active task workspace, and add standalone quick-start installation docs.
- Add `@farmslot/pi-extension` (`pi-farmslot-v1`), an optional, versioned `pi` extension providing a bounded compaction task-anchor hook, structured `farmslot_task_status` and shell-injection-safe `farmslot_mark` tools, an opt-in bounded read-only `farmslot_explore` subagent (`FARMSLOT_PI_SUBAGENT=1`), `PI_EXTENSION_PROFILE` metadata, and the `farmslot-pi-extension` CLI loader helper.
- Allow `resolveExploreGuardExtensionPath` to fall back to `src/explore-guard.ts` when loaded from source bundles via `pi` jiti.
- Support configurable and multi-layout Farmslot task directory discovery (`TASK_DIR`, `FARMSLOT_TASK_DIR`, `FARMSLOT_TASKS_ROOT`, `--farmslot-task-dir`, `--farmslot-tasks-root`, `/farmslot-task path <dir|clear>`, trusted `project.json` `task_dir`, and depth-3 non-symlink discovery under `temp/tasks`, `.task`, and `.farmslot/tasks`).
