---
title: Prepare lifecycle
---

# Prepare lifecycle

Prepare is the gateway-owned lifecycle stage that turns a selected slot into a
known runnable state before dispatch. Projects keep ownership of
project-specific commands, while Farmslot owns the orchestration contract: slot
checks, phase ordering, profile selection, fallbacks, logging, and run state.

Use prepare profiles when a project has more than one valid entry point. A
project might have a full cold prepare, a fast "reuse current runtime" prepare,
or a cheap static-only prepare that only verifies files and dependencies.

## Prepare model

```mermaid
flowchart TD
  Start[prepare request]
  Invariants[always-run safety checks]
  Select[select prepare profile]
  Requires{profile requires pass?}
  Fallback[select fallback profile]
  Git[git]
  Fixtures[fixtures]
  Deps[deps]
  Preflight[preflight]
  Health[health]
  Done[slot ready for dispatch]

  Start --> Invariants --> Select --> Requires
  Requires -- no --> Fallback --> Requires
  Requires -- yes --> Git --> Fixtures --> Deps --> Preflight --> Health --> Done
```

The selected profile decides which predefined framework phases run. The phase
vocabulary and order are fixed even when a profile omits phases:

1. `git`
2. `fixtures`
3. `deps`
4. `preflight`
5. `health`

Farmslot still runs safety checks outside the profile phase list. These include
slot reachability, project config loading, device existence checks, prepare
sentinel locking, tmux session setup, and git origin/default-branch guards when
git work is required.

Projects may declare a read-only top-level `hooks.prerequisites` command. It runs before
worker retirement, sentinel acquisition and all prepare phases, including
bind-only profiles, and appears in `slot.check`. It receives the project and
pool environment plus `FARMSLOT_MACHINE`. A nonzero exit blocks prepare and
retains its diagnostic, for example `missing extension checkout on node, set
TERMINAL_EXTENSION_CHECKOUT`. The hook runs before profile selection. Profile
hook overrides, `FARMSLOT_PREPARE_PROFILE` and `FARMSLOT_FLOW_TYPE` do not
apply. Keep the check under ten seconds; it must not install dependencies or
change slot state.

### Preparing an older commit

A run whose `--start-ref` is an older commit can need things the current default branch does not.
Prepare handles two of them itself:

- **A Node version that is not installed.** Before prepare changes the checkout, the readiness
  check starts the Node that the target commit pins in `.tool-versions`, `.nvmrc` or
  `.node-version`. If that version is missing, nothing else blocks the run, and the worker shell
  has `asdf` with its `nodejs` plugin, Farmslot installs it, enables Corepack for it, and checks
  once more. The pin must be `major.minor` or an exact version. One install runs at a time per
  asdf data directory, for up to ten minutes. Installed versions, global version files and the
  checkout are not changed. A `major.minor` pin resolves only when the project's `command_env`
  sets `ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY=latest_installed`.
- **A nested Git checkout the older commit does not ignore**, such as a cache directory added to
  `.gitignore` later. Prepare moves it to `~/slot-retained/<slot>/` on the slot host with a
  `manifest.json`, repairs its worktree links, and retries the Git step once. It deletes nothing,
  and the prepare log and the slot's retained count show the move.

Prepare still refuses the run, with the reason, when the install fails, when the checkout would
move to another volume or is a submodule, or when the retry fails.

## Bundled phases

Prepare phases are bundled into the Farmslot flow. A project can select a subset
of the predefined phases, but it cannot add new phase names or reorder them in
`project.json`. Unknown phase names are rejected by the schema and by gateway
config validation.

This keeps prepare observable and comparable across projects: the UI, run
engine, retry actions, profile fallbacks, and recovery logic can all reason
about the same phase names.

Project-specific work should usually live inside the nearest existing phase:

| Project need                                                                                              | Put it here                                                     |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Generate worker files, runtime context, seed data, or harness files.                                      | `fixtures` or fixture mappings.                                 |
| Install packages, pods, gems, toolchains, or generated dependency artifacts.                              | `deps` via the dependency install hook.                         |
| Boot simulators, start dev servers, build/install apps, open browsers, warm bundles, seed local services. | `preflight` or a profile-specific `preflight` override.         |
| Prove readiness, unlock app state, check routes, verify ports, assert login/session health.               | `health` through `health_check`, parsing, and ready indicators. |

A new first-class phase is only necessary when Farmslot itself must observe,
skip, retry, time out, cache, or display that work independently across
projects. In that case, it is a framework change: update the protocol constants,
schema, config validation, prepare execution order, UI labels, tests, and docs.
It is not something an individual project can declare ad hoc.

## Phase contract

| Phase       | Purpose                                                                                            | Typical project hook or behavior                                          |
| ----------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `git`       | Put the worker repo on the requested branch, create/reset branches, and apply run-level git flags. | Gateway git operations plus branch policy.                                |
| `fixtures`  | Sync Farmslot-managed project fixtures, worker prompt files, runtime context, or harness files.    | Framework fixture sync from the project config.                           |
| `deps`      | Install dependencies and record the lockfile hash that proves the installed tree is current.       | `post_merge_install` or equivalent dependency install hook.               |
| `preflight` | Do project-specific runtime setup that should happen after code/deps are ready and before health.  | `preflight` hook, optionally overridden by the selected profile.          |
| `health`    | Prove the prepared slot is ready for dispatch.                                                     | `health_check`, optional `health.parse_health`, `health.ready_indicator`. |

Skipping a phase means Farmslot does not perform that work for this prepare
request. It does not mean the slot cannot already satisfy that condition. Cheap
profiles should use `requires` to prove the assumed state before relying on it.

## Profile selection

Profiles live in `project.json`:

```json
{
  "prepare": {
    "default": "full",
    "profiles": {
      "full": {
        "phases": ["git", "fixtures", "deps", "preflight", "health"]
      },
      "attach": {
        "label": "Attach to running app",
        "description": "Only verify an already-running app; fall back if health is missing.",
        "phases": ["health"],
        "requires": ["health_ok"],
        "fallback": "full"
      }
    }
  }
}
```

Farmslot resolves the starting profile in this order:

1. Explicit `prepareProfile` from CLI, RPC, dispatch wizard, or replay action.
2. `prepare.default`.
3. A profile literally named `full`.
4. A built-in implicit `full` profile when the project declares no `prepare`
   block.

Unknown explicit profile names fail prepare. Profile names must use lowercase
letters, numbers, and dashes, and must start with a letter.

`label` is the operator-facing button/list text. `description` is longer help
text for tooltips and documentation. The profile key remains the stable value
stored in run metadata and sent to prepare hooks.

## Preconditions and fallback

`requires` defines framework-owned checks that must pass before a cheap profile
can run. If any check fails, Farmslot selects the profile named by `fallback` and
checks that profile. Fallback chains must terminate and cannot contain cycles.

| Requirement          | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deps_current`       | The current lockfile hash matches the sentinel written by `deps`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `dev_server_up`      | The project `dev_server_check` hook exits successfully.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `health_ok`          | The project `health_check` pipeline returns the configured ready value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `artifact_available` | The project `artifact_check` hook exits 0 — a fast, seconds-scale probe reporting whether the profile's prebuilt artifact could be resolved (never a download or install). The run's work ref is threaded as `{{prepare_ref}}` (empty when there is no work branch) and the default branch as `{{prepare_default_ref}}`, so the probe can order resolution (work ref, then default) and check the ref the run will run, not the slot's pre-checkout HEAD. A blind eval trial also threads its verified base commit as `{{prepare_base_sha}}` (empty for other runs), so the probe can pick the artifact built for that commit. `{{slot_id}}` is available for slot-scoped probe state. |

This makes warm reuse explicit. A profile such as `attach` says: "reuse the
current runtime only if health is already good; otherwise fall back to a full
prepare."

## Pinned comparison runs

A comparison-lane `dev` or `fix-bug` run with a `startRef` is **pinned**: it must run
on a build of its start commit, or fail before its worker starts. Blind capsule
trials (their own isolated base) and QA proof trials are not pinned. Pinning applies
to projects that take part, by declaring an `artifact_check` hook or
`prepare.pinned_profiles`; other projects prepare these runs as before. A project
config that fails to load refuses a run that would otherwise be pinned.

```json
"prepare": {
  "profiles": {
    "full": { "phases": ["git", "fixtures", "deps", "preflight", "health"], "pinned_kind": "source" },
    "runway": { "phases": ["git", "fixtures", "deps", "preflight"], "requires": ["artifact_available"], "fallback": "runtime", "pinned_kind": "runway" }
  },
  "pinned_profiles": { "ios": ["runway", "full"], "android": ["full"] }
}
```

- **Selection.** `pinned_profiles` is one list, or one list per platform. The first
  entry is the default; an explicitly requested profile must be listed for the slot's
  platform. Selection is strict (no fallback walk) and skips the `artifact_available`
  probe; any other requirement still applies. Every listed profile declares
  `pinned_kind`: `runway` (a prebuilt artifact of the start commit) or `source` (a
  build of the checked-out commit).
- **Preflight installs the build.** Prepare exports the resolved start commit (a full commit id)
  as `FARMSLOT_PREPARE_BASE_SHA`. The preflight writes
  `<runtime_dir>/prepare-artifact.json`, on success and on refusal:
  `{ status: "ok" | "failed", reason?, kind, baseSha, runId?, revision, platform }`.
  Prepare deletes the file before preflight and reads it after. A missing or malformed
  receipt, a `kind` or `platform` that does not match, a `baseSha` other than the
  start, or a `revision` that is not a full commit id fails the prepare. A `source` revision may
  descend from the start (a prepare replay keeps worker commits). A refusal's
  `reason` becomes the prepare error, flattened to one line.
- **The record.** `run.prepareArtifact` holds
  `{ kind, slotId, baseSha, runId?, revision, platform, installedAt, enforced }`,
  cleared when a prepare starts and returned by `run.get` beside `startRef`.
  `enforced: true` is a build prepare installed and verified. An eval trial that
  pinning excludes records, best effort, the Runway build its slot reports in
  `runway-provision.json` (`enforced: false`, only when the app is installed on the
  slot's simulator); `revision` may then be absent.
- **No way around it.** Dispatch refuses a pinned run without an enforced record for
  its slot and start. `skipPrepare` is refused for pinned runs at `run.create`, at a
  replay that would re-dispatch, and at prepare. A replay whose target lies after
  prepare and at or before dispatch restarts from prepare, unless it resumes a live
  native worker. Restart recovery prepares a pinned run with no matching record again
  instead of trusting its health check. `activateOnSlot` keeps a stored profile
  listed for the slot's platform, otherwise uses the pinned default, never `attach`.

## Native build coverage

A pinned run whose start commit has no installable build fails in prepare, after it
was queued and placed. `eval.coverage.preflight` answers the same question for a whole
eval split first, in one read-only call that starts no run and builds nothing:

```bash
farmslot eval coverage --project example --platform ios --cases holdout.json
```

`holdout.json` is an array of `{ id?, baseSha, platform?, machines? }`, or an object with
that array as `cases` and shared `platform` and `machines` defaults; `--base <sha>`
checks single commits. The command exits 1 unless every case is covered, so run it
before sealing a split. `missingBuilds` groups the uncovered cases by native
fingerprint: one build per row unblocks them.

| Case status            | Meaning                                                                         |
| ---------------------- | ------------------------------------------------------------------------------- |
| `covered`              | At least one host can install a matching build. `hosts` lists each answer.      |
| `missing-native-build` | No host can, and at least one said so.                                          |
| `unverified`           | No host could tell: offline, timed out, not logged in, or the commit is absent. |

**The hook.** The project declares `hooks.native_coverage`. Farmslot runs it once per
host and platform, in a slot checkout of that host, with the commits to check in
`FARMSLOT_COVERAGE_BASE_SHAS` (space-separated full ids). When that slot is inside a
blind capsule, `FARMSLOT_PREPARE_HISTORY_GIT_DIR` names the Git directory with the real
history. The hook must not build, download, install or write slot state: slots may be in
use. It has four minutes for all commits, so resolve them in parallel when each is slow.
Its last stdout line is one JSON object:

```json
{
  "cases": [
    {
      "baseSha": "<full id>",
      "status": "covered",
      "nativeFingerprint": "<optional>",
      "artifact": {
        "runId": "123",
        "revision": "<full id>",
        "match": "ancestor",
        "source": "cache"
      }
    },
    {
      "baseSha": "<full id>",
      "status": "missing-native-build",
      "nativeFingerprint": "<id>",
      "detail": "<why>"
    }
  ]
}
```

`match` is `exact` (built at the commit), `ancestor` (same native inputs) or
`fingerprint` (a local build keyed by them). Report `missing-native-build` only when the
lookup completed; a login or network failure is `unverified`. A non-zero exit, an
unreadable report or an unlisted commit also counts as `unverified`. Farmslot then asks
up to two more slots on that host, since one checkout may lack the commit.

**The guards.** On a project that declares the hook, two calls check coverage by default:

- `eval.experiment.create` refuses to freeze a `dev` or `fix-bug` case unless some host
  covers its base.
- `eval.trial.start` refuses before it creates the run when no host covers the base, or
  when a slot it could land on is on a host known to lack the build. Limit `slotId` or
  `allowedSlots` to the covered hosts the error names.

A queued cell whose hosts could not answer stays queued, lets other rows dispatch and is
checked again after five minutes. A cell with a known missing build is cancelled. A case
with no enabled slot, or no full base commit, is refused as unverified. Slots reserved by
`slot_selection.physical_devices: on-request` count only when pinned or when the run asks
for a capability, and then only slots that provide it. Each node is judged by its own
project sources, and one that cannot answer in time is unverified.

`run.create` of a pinned run (a comparison `dev` or `fix-bug` run with a `startRef`) is
checked the same way before the run exists. Its start ref may be a branch, tag or short
commit. A queued run refused for a missing build or a missing hook is cancelled.
The check runs once, at creation. A pack update before the run is placed can make a slot
eligible that was not checked. That is by design left to prepare, which refuses the run
with `Pinned build refused` when the slot has no matching build.

The guards look only at platforms whose pinned profile installs a prebuilt artifact. A
trial whose `prepareProfile` has `pinned_kind: "source"` and a proof trial are not
checked. A project that installs a prebuilt artifact for pinned runs but declares no
`native_coverage` hook is refused with `NATIVE_COVERAGE_UNAVAILABLE`: nothing could say
before prepare whether the build exists. Pass `nativeCoverage: "skip"` to
`eval.experiment.create` or `eval.trial.start` to go ahead without the check; a direct
`run.create` opts out with a source-build `prepareProfile`.

## Hook overrides

A profile can override project hooks for that prepare run:

```json
{
  "prepare": {
    "profiles": {
      "full": {
        "phases": ["git", "fixtures", "deps", "preflight", "health"]
      },
      "relaunch": {
        "label": "Switch branch + relaunch app",
        "description": "Reuse installed native artifacts while refreshing JS runtime state.",
        "phases": ["git", "fixtures", "preflight", "health"],
        "requires": ["deps_current", "dev_server_up"],
        "fallback": "full",
        "hooks": {
          "preflight": "bash {{farmslot_dir}}/projects/example/scripts/relaunch.sh '{{slot_id}}'"
        }
      }
    }
  }
}
```

Unspecified hooks resolve from the top-level project `hooks` block. Hook
overrides are useful when the runtime can be repaired incrementally instead of
rebuilt. If a profile overrides `preflight`, that hook owns its own runtime
cleanup; Farmslot does not do the default dev-server port cleanup before it.

Project lifecycle hooks (deps, preflight, health and unlock) receive
`FARMSLOT_PREPARE_PROFILE=<name>`, so a project can either use hook overrides or
keep one hook script that branches internally. They also receive
`FARMSLOT_FLOW_TYPE=<flow>` when the prepare belongs to a flow: `dev`,
`fix-bug`, `qa`, `review-pr`, `pr-complete` or `update-branch`. A script can
then set up a runtime for a dev run but not for a review. A flowless prepare
(`slot.recycle`, a keep-warm release, a manual prepare without `--flow-type`)
unsets it. Prerequisites, signing and the profile requirement probes see
neither.

#### Lockfile drift on a PR branch

The deps hook (`post_merge_install`) also receives
`FARMSLOT_PREPARE_LOCKFILE_DRIFT=allow` when the run works on an existing PR
branch: a `pr-complete` run, or a `dev` run whose branch was already on origin.
Such a run may have to fix that branch's lockfile, so when its frozen install
fails only because the lockfile and `package.json` disagree, the hook may run one
mutable install. It prints `[farmslot] lockfile drift fallback` before that
install. It must not stage the lockfile: prepare accepts the rewrite only from the
working tree. Prepare then accepts a deps phase that changed lockfiles only, when its
log shows the drift, records them as `lockfilesRewritten` in the prepare step
outputs and logs that the worker must commit them. Any other tracked change still
fails prepare. A failure after the marker is reported as itself, not as drift.

Without the flag, or when the hook does not fall back, a drift failure fails
prepare with `failureKind: 'lockfile-drift'` in the step outputs and a message
naming the package. `update-branch` and `review-pr` runs do not get the flag.

A mutable install resolves whatever the lockfile lacks afresh, so it gives up the
frozen-lockfile guarantee for those packages. That fits PR branches the farm owns;
a hook must not fall back for a PR from an outside contributor.

### Runtime ensure profiles

A common profile is an "ensure runtime" prepare: update code and generated
context, install stale dependencies, then make the existing runtime reachable
without doing the most expensive rebuild. For Mobile/Expo that can mean boot the
simulator, start or reuse Metro, prewarm the JS bundle, open the installed dev
client, and wait for the bridge. If the native dev client is missing, this
profile should fail clearly instead of silently running a native build.

```json
{
  "prepare": {
    "default": "ensure-js-runtime",
    "profiles": {
      "ensure-js-runtime": {
        "label": "Ensure JS runtime",
        "phases": ["git", "fixtures", "deps", "preflight", "health"],
        "hooks": {
          "preflight": "bash {{farmslot_dir}}/projects/mobile/scripts/recipe-hook.sh prepare --repo '{{repo}}' --platform '{{platform}}' --port '{{port}}' --runtime-dir '{{runtime_dir}}' --preflight-mode fast"
        }
      },
      "full": {
        "label": "Full native prepare",
        "phases": ["git", "fixtures", "deps", "preflight", "health"]
      }
    }
  }
}
```

The important boundary is the same for any project type: Farmslot selects the
profile and orders the phases; the project hook owns the meaning of "ensure" for
that runtime. A web app might ensure the browser and dev server are open. A
backend might ensure containers and workers are up. A mobile project might
ensure the JS bundle and installed dev client are ready.

## `skipPrepare` is different

`skipPrepare` is not a profile. It means no prepare work runs at all and the
operator or engine fully owns the slot state. Farmslot does not attach health
gating to `skipPrepare`.

Use profiles for verified reuse:

```json
"attach": {
  "phases": ["health"],
  "requires": ["health_ok"],
  "fallback": "full"
}
```

Use `skipPrepare` only when another part of the engine has already prepared the
same slot, or when an operator deliberately wants to dispatch into the current
state without checks.

## Mapping to project types

The phase names are intentionally generic. Their concrete meaning depends on
the project:

| Project type      | `fixtures`                                                      | `deps`                                                                         | `preflight`                                                                       | `health`                                                      |
| ----------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Web app           | Write env files, browser profile config, seeded local data.     | `npm install`, `pnpm install`, `bundle install`, codegen.                      | Start or reuse Vite/Next/Rails/etc., open a browser profile, seed local services. | HTTP health route, browser route check, CDP page readiness.   |
| Backend/API       | Write test config, local secrets, fixture DB dumps.             | Install packages, build generated clients, run migrations needed by local dev. | Start API, worker, queue, database container, or compose stack.                   | HTTP `/health`, port check, smoke query, queue readiness.     |
| CLI/library       | Write task files, test fixtures, local config.                  | Install packages, build generated artifacts, compile native extensions.        | Optional build step, cache warmup, local daemon start, or no-op.                  | Run a cheap command, import check, version check, smoke test. |
| Browser extension | Write extension profile, browser profile, fixture wallet state. | Install packages and build dependencies.                                       | Build/load extension, launch browser, attach CDP target.                          | Extension page/background readiness, route/state check.       |
| Mobile app        | Write runtime context, wallet/device fixtures, harness files.   | Install JS/native deps, pods, Gradle caches.                                   | Boot simulator/emulator, start Metro, build/install/launch app.                   | App route/bridge readiness, device/app health check.          |

Common profile shapes also translate across project types:

| Profile shape   | Phases                                           | Meaning                                                                                |
| --------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `full`          | `git`, `fixtures`, `deps`, `preflight`, `health` | Unknown or cold state; rebuild the slot into a known ready state.                      |
| `runtime-reuse` | `git`, `fixtures`, `preflight`, `health`         | Dependencies are current; update code/config and repair or relaunch runtime.           |
| `attach`        | `health`                                         | Runtime is already up; verify it before dispatch.                                      |
| `static`        | `git`, `fixtures`, `deps`                        | No live runtime is needed; useful for code-only analysis, libraries, or static review. |

For a project with no live runtime, `preflight` and `health` can be omitted from
the relevant profile. For a project with several services, `preflight` can start
or reconcile all of them, while `health` should provide a cheap readiness proof
that the worker can trust before dispatch.

## Observability

Prepare records sub-steps on the run:

- selected profile and fallback reasons;
- skipped phases with the active profile name;
- hook log paths for dependency install and preflight;
- health values and ready-indicator mismatches.

The prepare tmux window is named with the run label when possible, so operators
can attach to the slot session and inspect long-running dependency or preflight
work while the run detail page receives structured progress.

## Related files

- Schema: `schemas/project.schema.json`
- Protocol constants: `packages/protocol/src/contracts/config.ts`
- Profile selection: `services/gateway/src/methods/slot/prepare-profile.ts`
- Phase execution: `services/gateway/src/methods/slot/prepare.ts`
- Run-engine skip behavior: `services/gateway/src/run-engine/dispatch-lifecycle-steps.ts`

## Farm-owned support files

Packs declare current and retired support paths in `fixtures.owned_paths`. The
shared [project-pack ownership contract](https://github.com/deeeed/farmslot/blob/main/docs/reference/project-packs.md#farm-owned-support-paths)
keeps retired files out of dirty/recovery counts before a slot is prepared and
limits release/recovery deletion to declared untracked files. Packs without
the declaration retain existing scaffolding behavior.
