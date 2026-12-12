# `@farmslot/pi-extension` (`pi-farmslot-v1`)

Thin, versioned, optional extension for [`pi`](https://pi.dev) (`@earendil-works/pi-coding-agent` v1.7.0+) implementing the `pi-farmslot-v1` harness profile while keeping `pi-stock` vs `pi-farmslot-v1` vs `pi-farmslot-v1+subagent` strictly A/B-testable.

## Quick Start for Standalone / MetaMask Skills Users (No Farmslot Server Needed)

You do **not** need a Farmslot daemon, server, or CLI installed to use `@farmslot/pi-extension` with [`pi`](https://pi.dev) and MetaMask skills (`recipe-cook`, `perps-review-pr`).

```bash
# Install directly into pi (recommended)
pi install npm:@farmslot/pi-extension

# Or install via npx helper (add --local for project-local .pi/settings.json)
npx @farmslot/pi-extension install
```

What works out of the box standalone:

- **Live Telemetry Footer:** real-time streaming `tok/s`, per-turn TTFT, context fill % with color rollover thresholds, prompt cache hit %, cumulative session cost, and active tool/file badges (disable anytime with `FARMSLOT_PI_UI=0`).
- **Active `temp/tasks/` & `recipe-cook` Checklist Widget:** automatically discovers trusted `temp/tasks/<flow>/<slug>/` (including `recipe-cook` / `perps-review-pr`) and `.task/` workspaces and displays a live 2–5 line checklist progress panel.
- **Compaction Task-Anchor Hook:** preserves your active checklist and signal across compaction and tree navigation — with no task-anchor or mark-guideline prompt overhead outside a task workspace.
- **Slash Commands:** `/farmslot-task [on|off|path <dir>|path clear]` to toggle the widget or bind/clear a task path, and `/farmslot-stats` for a live telemetry + task snapshot.
- **Graceful `farmslot_mark` Fallback:** runs `<taskDir>/mark` when present, falls back to `farmslot-agent mark`, then `mm-harness checklist mark`, and returns a clean actionable message if no mark runner is installed.

## Capabilities

1. **Compaction Task-Anchor Hook & Configurable Task Discovery**
   - Resolves the active Farmslot task workspace in strict precedence order:
     1. Explicit operator overrides (`~/` expanded): `/farmslot-task path <dir>`, `--farmslot-task-dir <dir>`, `$FARMSLOT_TASK_DIR`, generic `$TASK_DIR`, or `$FARMSLOT_TASK_FILE`'s parent directory. Only exact, direct task directories named via `/farmslot-task path`, `--farmslot-task-dir`, `$FARMSLOT_TASK_DIR`, or `$FARMSLOT_TASK_FILE` bypass project trust; walking a tasks root requires a trusted checkout. Generic `$TASK_DIR` checks direct markers only (never walks), never bypasses project trust, and falls through cleanly if it does not point at a task directory.
     2. Configured tasks roots (trusted checkouts only): `--farmslot-tasks-root <dirs>` or `$FARMSLOT_TASKS_ROOT` (one or more paths separated by `path.delimiter` or `,`, preserving literal comma directory names and expanding `~/`), or trusted project config (`.farmslot/project.json` or `project.json` `task_dir` / `taskDir`, strictly confined inside `cwd` with no traversal or symlinks).
     3. Trusted workspace defaults: scans `.task` (preserving top-level `.task` symlinks for managed checkouts), `temp/tasks`, and `.farmslot/tasks` (supporting both flat `.task/` and nested layouts like `temp/tasks/<flow>/<slug>-<stamp>/` or `temp/tasks/recipe-cook/<stamp>-<slug>/`), never following nested directory symlinks, stopping descent once a nested directory qualifies as a task dir (ignoring `<task>/artifacts/`), collecting both root and nested candidates so stray root marker files do not hide fresher nested tasks, and ranking by newest `SIGNAL.json` / `CHECKLIST.md` / `TASK.md` / `progress.json` mtime.
   - Reads `TASK.md`, `CHECKLIST.md` / `checklist-target.json`, `progress.json`, role-matched `SIGNAL.json` (deriving `<ROLE>-SIGNAL.json` for role checklists such as `REVIEW.md`), and `./mark` path.
   - Injects a concise, strictly bounded (<2 KB UTF-8) task-anchor section on `before_agent_start` (via `event.systemPromptOptions.sections.farmslot_task_anchor` to preserve prompt caching) and immediately refreshes it before the next LLM request after `session_compact` and `session_tree` via the `context` hook. Any discovered task workspace (root walks, `$TASK_DIR`, `$FARMSLOT_TASKS_ROOT`, `project.json`, `temp/tasks`, `.task`, `.farmslot/tasks`) requires explicit project trust (`ctx.isProjectTrusted()`).
   - Safe no-op outside a Farmslot task workspace (no task-anchor section or mark prompt guidelines are injected during ad-hoc coding).
2. **Structured Farmslot Tools**
   - `farmslot_task_status`: read-only structured snapshot of the current task workspace (`TASK.md` header, checklist progress, `progress.json`, active phase/step, recent `SIGNAL.json`, and mark command path).
   - `farmslot_mark`: typed, shell-injection-safe wrapper around `<taskDir>/mark` (with automatic fallback to `farmslot-agent mark <taskDir>`, then `mm-harness checklist mark <taskDir>`, and a clean actionable error when no runner is installed) validating subcommands (`start`, `step`, `done`, `complete`, `blocked`, `no-change`, `wait`, `resume`, `note`, `phase`), accepting legacy `{ action }` compatibility arguments, resolving the same configurable task directory (including `temp/tasks/...` and session/flag overrides), requiring explicit project trust (`ctx.isProjectTrusted()`) or an operator-explicit task source before running repo-local `./mark`, invoking via `spawn(..., { shell: false, detached: true })`, and terminating the child process group on abort or timeout.
3. **Live Observability Footer & Active Task Widget (TUI interactive mode, opt-out via `FARMSLOT_PI_UI=0`)**
   - **Live Telemetry Footer (`ctx.ui.setFooter`):** 2-line ANSI-width-safe status bar displaying model, thinking level, git branch, live streaming `tok/s` (rolling window + turn average reconciled to exact output tokens on `turn_end`), per-turn TTFT, context fill % with rollover color thresholds (`normal <65%`, `warn >=65%`, `critical >=80%`), prompt cache hit %, cumulative session cost, active tool badges with elapsed timer and unique touched file counts, and preserved extension statuses.
   - **Active Task & Checklist Widget (`ctx.ui.setWidget('farmslot-task', ...)`):** compact 2–5 line live panel inside trusted Farmslot task workspaces showing task title, status/phase, checklist progress bar (`3/7`), active/next step, and latest signal summary. Automatically refreshes on `session_start`, `farmslot_mark`, `turn_end`, `session_compact`, `session_tree`, and `/farmslot-task path`.
   - **Slash commands & flags:** `/farmslot-task [on|off|path <dir>|path clear]` toggles the task widget or binds/clears a manual session task path; `/farmslot-stats` displays a concise telemetry + task progress snapshot; `--farmslot-task-dir <dir>` and `--farmslot-tasks-root <dirs>` configure task discovery at launch.
   - **Headless safety:** strictly no-op when `!ctx.hasUI`, in non-TUI modes (`rpc`/`print`/`json`), or when `FARMSLOT_PI_UI=0`.
4. **Cross-Turn Image-Payload Budgeting (`context` hook)**
   - Non-destructively prunes older inline binary image blocks (`type: "image"` with base64/binary `data` or `source.data`, and `image_url` / `input_image` `data:image/*` URLs) before each model request while leaving persisted session transcripts on disk untouched.
   - Defaults: preserves the 2 most recent inline images within a 750 KiB cumulative encoded payload budget (`DEFAULT_IMAGE_CONTEXT_MAX_IMAGES = 2`, `DEFAULT_IMAGE_CONTEXT_MAX_BYTES = 768000`), replacing pruned images in-place with a lightweight text placeholder while keeping sibling text blocks intact.
   - Single oversized image handling: a sole latest image above `maxBytes` (750 KiB) but within `singleImageMaxBytes` (default `maxBytes * 2` = 1.5 MiB) stays intact until superseded by a newer image; an image exceeding `singleImageMaxBytes` on its own is pruned even as the sole latest image without evicting fitting earlier images.
   - Configurable via `createFarmslotPiExtension({ imageContextBudget })` or environment variables: `FARMSLOT_PI_CONTEXT_IMAGE_BUDGET=0|false|off` (disable), `FARMSLOT_PI_CONTEXT_MAX_IMAGES` (fallback `FARMSLOT_PI_MAX_IMAGES`), `FARMSLOT_PI_CONTEXT_MAX_IMAGE_BYTES` (fallback `FARMSLOT_PI_MAX_IMAGE_BYTES`), and `FARMSLOT_PI_CONTEXT_SINGLE_IMAGE_MAX_BYTES` (`0` disables the corresponding limit).
5. **Opt-In Bounded Read-Only Subagent (`FARMSLOT_PI_SUBAGENT=1`, OFF by default)**
   - Disabled by default so baseline `pi-farmslot-v1` adds zero subagent prompt overhead.
   - When enabled via `FARMSLOT_PI_SUBAGENT=1` or `--farmslot-subagent`, registers `farmslot_explore`:
     - Hard recursion depth cap (`depth = 1`, enforced via `FARMSLOT_PI_SUBAGENT_DEPTH` and `--no-extensions`).
     - In-process `dist/explore-guard.js` guard extension loaded into the child (`--no-extensions -e dist/explore-guard.js`) that enforces read-only tool allowlist (`read`, `grep`, `find`, `ls`), canonical workspace-root confinement BEFORE filesystem access (`tool_call`), and hard turn stopping BEFORE the next model request (`turn_end` + `ctx.abort()`).
     - Disables ambient context/project files (`--no-context-files --no-approve --no-skills --no-prompt-templates --no-themes --no-mcp`) and wraps the query with a non-`@` literal prefix so `pi` never treats query text as `@file` attachments.
     - Fails closed if the guard extension is missing, propagates model `stopReason: "error" | "aborted"` as tool failures, and caps output at 16 KB UTF-8.
     - Optional `FARMSLOT_PI_EXPLORE_PROVIDER` / `FARMSLOT_PI_EXPLORE_MODEL` overrides allow choosing an independently configured provider/model when the parent session uses an extension-registered provider.

## Loading in `pi` (A/B Evals vs Persistent Config)

Load `@farmslot/pi-extension` standalone with `--no-extensions -e ...` rather than alongside internal Farmslot gateway observability extensions (which register their own slot-coupled `farmslot_mark` tool).

### Per-run loading (recommended for A/B evals)

```bash
# 1. Baseline stock pi (harnessProfile: "pi-stock")
pi --no-extensions -p "Solve the task"

# 2. Extension enabled, subagent OFF (harnessProfile: "pi-farmslot-v1")
EXT_PATH="$(farmslot-pi-extension path)"
pi --no-extensions -e "$EXT_PATH" -p "Solve the task"

# 3. Extension enabled + bounded read-only explore subagent (pi-farmslot-v1+subagent)
FARMSLOT_PI_SUBAGENT=1 pi --no-extensions -e "$EXT_PATH" -p "Solve the task"
# or via CLI flag:
pi --no-extensions -e "$EXT_PATH" --farmslot-subagent -p "Solve the task"
```

You can also pass the package directory directly (`pi -e ./packages/pi-extension`) because `package.json` declares `"pi": { "extensions": ["./dist/extension.js"] }`.

### Persistent installation in `pi` settings

```bash
# Personal settings (~/.pi/agent/settings.json)
farmslot-pi-extension install

# Project-local settings (.pi/settings.json)
farmslot-pi-extension install --local

# Preview command without modifying settings
farmslot-pi-extension install --dry-run
```

## Mapping to `harnessProfile: "pi-farmslot-v1"`

The package exports `PI_EXTENSION_PROFILE` and `resolvePiExtensionProfile(env?)` so eval runners and manifests record the exact active profile and capability flags:

```ts
import { PI_EXTENSION_PROFILE, resolvePiExtensionProfile } from '@farmslot/pi-extension';

PI_EXTENSION_PROFILE.id; // 'pi-farmslot-v1'
PI_EXTENSION_PROFILE.capabilities(process.env);
// { compactionTaskAnchor: true, structuredTaskStatus: true, structuredMark: true, boundedExploreSubagent: false }

resolvePiExtensionProfile({ FARMSLOT_PI_SUBAGENT: '1' }).variant;
// 'pi-farmslot-v1+subagent'
```

## Source layout

- `src/extension.ts` — Default `pi` extension factory (`(pi) => void`), tool registrations, `/farmslot-status` / `/farmslot-task` / `/farmslot-stats` commands, and lifecycle hooks (`session_start`, `before_agent_start`, `context`, `agent_start`/`agent_end`, `turn_start`/`turn_end`, `message_update`, `tool_execution_*`, `session_compact`, `session_tree`, `session_shutdown`).
- `src/image-context-budget.ts` — Non-destructive cross-turn inline image-payload budgeter (`budgetContextImages`, `resolveImageContextBudget`, `measureInlineImageBytes`).
- `src/telemetry.ts` — Live streaming `tok/s` (rolling window + turn average + exact `turn_end` reconciliation), TTFT, context rollover tone, prompt cache hit %, cumulative session cost, and active tool / touched file tracker.
- `src/observability-ui.ts` — ANSI-width-safe live telemetry footer, compact 2–5 line active task/checklist widget, `/farmslot-stats` formatter, and `FARMSLOT_PI_UI=0` / headless guard.
- `src/task-workspace.ts` — Task workspace resolution, `TASK.md` / `CHECKLIST.md` / `checklist-target.json` / `progress.json` / `SIGNAL.json` inspection, and UTF-8 byte-bounded (<2 KB) task-anchor formatting.
- `src/mark.ts` — Typed argv validation, trust checks, shell/option injection guards, and process-group-managed `spawn` runner for `./mark`, `farmslot-agent`, and standalone `mm-harness checklist mark` fallback.
- `src/explore.ts` — Opt-in bounded read-only `farmslot_explore` launcher with depth=1 cap, realpath workspace confinement, literal prompt framing, and turn/error/output enforcement.
- `src/explore-guard.ts` — In-process `pi` guard extension loaded into `farmslot_explore` children to enforce tool/path confinement before filesystem access and turn caps before the next model request.
- `src/profile.ts` — `PI_EXTENSION_PROFILE` metadata (version read from `package.json`) and `FARMSLOT_PI_SUBAGENT` capability resolution.
- `src/pi-types.ts` — Dependency-free structural types matching `@earendil-works/pi-coding-agent` v1.7.0 `ExtensionAPI`.
- `src/pi-tool-output-sanitize.mjs` — Byte-identical copy of `@farmslot/agent-runtime`'s tool-output sanitizer, kept in sync by `test/tool-output-sanitize.test.ts` so the package needs no runtime dependency.
- `src/cli.ts` & `bin/farmslot-pi-extension.mjs` — Thin CLI helper (`path`, `print-args`, `profile`, `install`).
- `test/*.test.ts` — Unit tests covering all hooks, tools, guardrails, real `farmslot-agent` execution, and credential-free offline `pi` RPC load verification.

## Maintenance rules

1. Keep this package strictly optional, public-safe (MIT), and free of runtime dependencies or gateway/service coupling.
2. Never add host-provided `pi` packages (`@earendil-works/pi-*`, `typebox`) to `dependencies`; keep them optional `peerDependencies` (`"*"`) per `pi`'s package contract.
3. Keep `farmslot_explore` strictly OFF by default so `pi-farmslot-v1` remains cleanly A/B-comparable against `pi-stock` and `pi-farmslot-v1+subagent`.
4. Never shell out through `sh -c` or `shell: true` in `farmslot_mark` or `farmslot_explore`, and never execute untrusted repo-local `./mark` shims without explicit project trust or `$FARMSLOT_TASK_DIR`.
5. Keep the compaction task anchor strictly under 2 KB UTF-8 regardless of input file sizes.

## Local quality

```bash
yarn workspace @farmslot/pi-extension quality
yarn workspace @farmslot/pi-extension build
yarn workspace @farmslot/pi-extension test
```
