# ADR-089: Farm import, export and stale-config detection

**Status:** Accepted for PR 1 and PR 2 (2026-12-31); [PR 1 notes](#pr-1-implementation-notes) and [PR 2 notes](#pr-2-implementation-notes) record what they shipped. PR 3 is Proposed, and so are the [open decisions](#open-decisions) marked open
**Date:** 2026-12-31
**Owner:** Arthur / Farmslot
**Extends:** ADR-069 (declared pinned sources), ADR-084 (gateway roles), ADR-088 (interactive lead-driven runs)
**Audited at:** `gh/main` `c69e6c2d7`, local ref, not fetched during the audit. Read-only CLI calls, `git ls-remote` and the bundle budget script, nothing built

## Summary

Import mostly exists. `farmslot project add` already clones a pack from Git, takes `--reference` and `--adopt`, sizes slots, preserves operator files and ends with doctor. It is CLI-only, it cannot pin a ref, and it forgets which commit it installed. Export does not exist.

I propose to wrap that engine rather than write a second one. The gateway runs it as a child process and streams its steps. Every import and update becomes two actions: plan, which shows the exact commit, files and scripts, then apply, which installs that same commit.

Two existing systems already cover part of this. ADR-069 has a complete resolver for pinned sources. Packs can also declare an `auto_update` hook, which the gateway runs by default. Section 2 says how this ADR fits beside both.

## 1. Context and gap audit

### What exists

| Need                             | Already in the code                                                                                                         |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Git or directory import          | `packages/cli/src/onboarding/add.ts` `projectAdd`, called by `packages/cli/src/commands/project.ts`                         |
| Fast clone from a local copy     | `--reference`, using `--reference-if-able --dissociate`, in `clone-progress.ts`                                             |
| Taking over an existing checkout | `--adopt`, guarded by `assertTakeoverSafe`                                                                                  |
| Pack validation                  | `pack.ts` `validatePackDir` and `packages/protocol/src/node/pack-portability.ts`, which refuse home paths and machine names |
| Keeping operator files           | `operatorAddedFiles`, `requires.files`, and `.pack-sync-backups/` for anything replaced                                     |
| Resync of all packs              | `farmslot update`, in `onboarding/update.ts`                                                                                |
| Pinned Git sources               | ADR-069: `sources.*` RPCs and `packages/slot-config/src/sources/git.ts`, which already uses `ls-remote`                     |
| Secret detection                 | `scanForFloorSecrets` in `@farmslot/handoff/scrub`                                                                          |
| L1 to L5 report                  | `project.integrationStatus`, `farmslot project maturity`, and the Settings card with "Level up with Co-Pilot"               |

`farmslot project` has only `add` and `maturity`, and `rpc/registry.ts` has only `project.integrationStatus`.

### Gaps that shape the design

**Gap 1. The installed version is not recorded.** `PackState` in `onboarding/workspace.ts` holds `source`, `hash`, `projects` and `slots`. There is no commit or ref. `resolvePackSource` always resets to `origin/HEAD`, so a pack cannot follow a branch or tag.

**Gap 2. One SHA is not enough.** `updatePackSubmodules` runs `submodule update --remote`, so each submodule moves to its own branch tip whatever the pack commit says. For a pack made of submodules, which `docs/operations/onboarding-flow.md` describes as the team layout, the parent SHA can stay the same while every project changes. A check that reads only the parent would report "up to date" and be wrong.

**Gap 3. Resync can drop settings made in Command Center.** `registerProject` replaces the whole project directory. `project-defaults.ts` carries over the `defaults` block of `project.json` and nothing else. `config.project.autoRecovery.update` and `config.project.backlog.update` write `auto_recovery` and `backlog` into that same file, so the next changed sync replaces them. A backup lands in `.pack-sync-backups/`, but the setting stops applying. Uncommitted edits inside the pack clone are worse off: `reset --hard` discards them with no backup. I read this in code and did not reproduce it.

**Gap 4. Imported code runs without a clear question.** Adding a pack runs `hooks.pre_add`, each project's `setup/<platform>.sh`, preflight, `post_add` and `smoke`. If the pack declares `hooks.auto_update`, `host-services/pack-auto-update.ts` also runs it when the farm is idle, and `DEFAULT_PACK_AUTO_UPDATE_CONFIG.enabled` is `true`. That is acceptable for someone typing a command about a repo they know. It is not acceptable behind a link.

**Gap 5. The gateway cannot call the engine directly.** The engine lives in `packages/cli`, which the gateway does not depend on, and it uses `spawnSync` throughout. In-process, one slow clone would stop the gateway for everybody.

**Gap 6. Two writers share the pool file.** `project add` reads the pool once, keeps it in memory and writes it back after each slot. `config.slot.update` and `config.pool.update` do not take `.onboarding.lock`. A slot toggled in Command Center during a long import can be overwritten. This is rare from a terminal and likely once import has a button.

**Gap 7. Credentials can enter state.** `isGitPackSource` accepts `https://user:token@host/...`, plus plain `http://` and `git://`. The URL is saved in `state.json`, and `packDoctorChecks` prints it in its repair hint. `canonicalSourceRepo` from ADR-069 refuses all three forms, but `project add` does not call it.

**Gap 8. Empty screens mislead.** With zero slots, `fleet-canvas.ts` says it is "waiting for fleet data", which reads as loading. Runs says "Nothing running". The Setup route covers only the gateway connection and leaves the sidebar once connected.

### Facts later slices need

- `project.schema.json` is closed at the top level, so a new key needs a schema change first.
- `computeMaturityLevel` never returns less than L1, even with missing hooks. "L1" alone does not prove that an adoption worked.
- Farms placed by hand have no provenance and need a path in.

## 2. Decision

### Three kinds of farm, one status

| Kind         | How it got here                                             | How it updates                                                              |
| ------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------- |
| Installed    | `project add` or `project import`, recorded in `state.json` | `project update`, on request                                                |
| Source-bound | Declared under ADR-069                                      | `farmslot sources sync`. `project update` refuses and prints that command   |
| Unmanaged    | Directory placed by hand                                    | No checks until it is claimed with `project import <url> --claim <project>` |

New imports are **installed**. ADR-069 follows branches automatically, refuses new runs when a source is stale, and rejects submodules. Those are good rules for a central farm. They are heavy for a team trying Farmslot for the first time, and they contradict "tell me, then let me choose".

The unit of update is the pack, because `hash` and ownership are per pack. `farmslot project update <project>` finds the pack and lists every project it will change.

### Plan, then apply

Plan fetches into a staging directory, validates, and returns a `planId` tied to exact commits and to a digest of the current local files. It runs no pack code. Apply takes the `planId` and installs those commits. If the local files changed in between, apply refuses with `PLAN_STALE`. A branch that moves after the review has no effect, because apply never resolves a ref.

### Where the code runs

The gateway starts the checkout's own CLI as `farmslot internal project-operation <request-file>` in a detached process group. The child writes one JSON event per line. `pack-auto-update.ts` already uses this pattern, with secrets stripped from the environment, a persisted record, a timeout and recovery after a gateway restart. I would extract its process guard and share it.

The CLI commands call the same engine directly, so they work before any gateway exists.

## 3. Contracts

### CLI

```bash
# Import. Without --yes it prints the plan and asks.
farmslot project import <git-url | dir | file.zip | file.tar.gz> \
  [--ref <branch|tag|sha>] [--project <name>]... [--slots <spec>] \
  [--reference <dir>] [--no-setup] [--no-auto-check] [--claim <project>] \
  [--allow-auto-update-hook] [--yes] [--json]

# A Git repo with no pack.json. Uses the default templates.
farmslot project import --adopt-repo <dir | git-url> \
  [--name <name>] [--platform cli|web] [--take-over] [--yes]

farmslot project export <project> [--out <file.tar.gz | file.zip>] \
  [--whole-pack] [--include-learnings] [--json]

farmslot project status [<project>] [--check] [--json]

farmslot project update <project> [--ref <ref>] [--dry-run] \
  [--overwrite-local] [--yes] [--json]
```

`project add` stays as it is for scripts and becomes a thin caller of the same engine. `--yes` accepts the plan. It never implies `--overwrite-local` or `--allow-auto-update-hook`.

`project import owner/repo` expands to `https://github.com/owner/repo` only when no local directory has that name.

### RPC

Six methods, all classified `admin` like `config.pool.update`. ADR-084 members neither see nor call them.

```ts
// packages/protocol/src/rpc/project-packs.ts
type PackInput =
  | { kind: 'git'; url: string; ref?: string }
  | { kind: 'archive'; fileName: string; contentBase64: string }
  | { kind: 'repo'; location: string; name?: string; platform?: 'cli' | 'web' };

type ProjectImportParams =
  | {
      action: 'plan';
      operationId: string;
      input: PackInput;
      projects?: string[];
      slots?: Record<string, number>;
      reference?: string;
      claim?: string;
    }
  | {
      action: 'apply';
      operationId: string;
      planId: string;
      acceptScripts: true;
      allowAutoUpdateHook?: boolean;
      autoCheckUpdates?: boolean;
      deferSetup?: boolean;
    };

type ProjectUpdateParams =
  | { action: 'plan'; operationId: string; project: string; ref?: string }
  | {
      action: 'apply';
      operationId: string;
      planId: string;
      acceptScripts: true;
      overwriteLocal?: string[];
    }; // exact paths, never a wildcard

interface ProjectExportParams {
  operationId: string;
  project: string;
  format: 'zip' | 'tar.gz';
  wholePack?: boolean;
  includeLearnings?: boolean;
}

// project.import, project.update and project.export all return at once.
interface ProjectOperationStarted {
  operationId: string;
}

// project.operation: read, used after a reload or reconnect.
interface ProjectOperation {
  operationId: string;
  kind: 'import' | 'update' | 'export';
  state: 'running' | 'planned' | 'done' | 'partial' | 'failed';
  steps: Array<{
    id: string;
    label: string;
    detail?: string;
    state: 'running' | 'done' | 'failed';
    at: string;
  }>;
  plan?: ProjectPlan;
  result?: { projects: string[]; slots: string[]; download?: { path: string; sha256: string } };
  error?: { code: ProjectOperationErrorCode; message: string; retry: 'same' | 'edit' | 'none' };
}

interface ProjectPlan {
  planId: string;
  pack: { name: string; description?: string };
  commits: Array<{ path: string; url: string; from?: string; to: string }>;
  projects: Array<{ name: string; repoUrl: string; platform: string; slots: number }>;
  scripts: Array<{ when: string; command: string; changed: boolean }>;
  files: Array<{
    path: string;
    change: 'add' | 'edit' | 'delete' | 'keep-local' | 'conflict';
    diff?: string;
  }>;
  blockers: string[];
}

// project.sourceStatus: read. Never touches the network.
interface ProjectSourceStatus {
  project: string;
  kind: 'installed' | 'source-bound' | 'unmanaged';
  origin?: PackOrigin;
  check?: PackCheck;
  localEdits: number;
}

// project.checkUpdates: "Check now". Passing autoCheckUpdates saves the preference first.
interface ProjectCheckUpdatesParams {
  project?: string;
  autoCheckUpdates?: boolean;
}
```

Steps are broadcast as `project.operation.step`, to admin connections only. Repeating an `operationId` returns the existing operation, so a double click cannot start two imports. One import or update runs at a time per workspace.

### Provenance

What was installed goes into `state.json`, as an optional field on `PackState`:

```ts
interface PackOrigin {
  kind: 'git' | 'archive' | 'directory' | 'generated';
  sourceUrl?: string; // credential-free, from canonicalSourceRepo
  ref?: string; // absent means the remote's default branch
  installedSha?: string; // full object id
  submodules?: Array<{ path: string; url: string; ref?: string; sha: string }>;
  archiveSha256?: string;
  installedAt: string;
  autoCheckUpdates: boolean; // false unless the operator turns it on
}
```

What was last seen goes into `$FARMSLOT_HOME/state/pack-update-checks.json`, owned by the gateway:

```ts
interface PackCheck {
  lastCheckedAt: string; // last attempt that got an answer
  lastAttemptAt: string;
  state: 'current' | 'update-available' | 'unknown';
  remoteShas: Record<string, string>; // '.' for the pack, else the submodule path
  error?: 'offline' | 'auth' | 'ref-missing' | 'timeout';
}
```

The split matters. A timer that writes `state.json` would compete for the onboarding lock with a running import. The API joins both records, so clients still see `sourceUrl`, `ref`, `installedSha`, `lastCheckedAt` and `autoCheckUpdates` together.

Two details for the implementer. The final state write in `projectAddLocked` rebuilds the pack entry from literals, so it must spread the old entry or it will erase `origin`. Existing installs get their origin from the pack clone's `HEAD`, but only when `hashPackDir` of that clone still equals the recorded `hash`. Otherwise the version stays unknown until the next update.

### Update checks

- Run `git ls-remote <url> <ref>` for the pack and each recorded submodule, with a 10 s timeout and `GIT_TERMINAL_PROMPT=0`. Three calls against the farmslot repo took 0.72 to 1.22 s.
- No GitHub REST path. `ls-remote` works on every host, uses the credentials Git already has and avoids the API rate limit.
- With `autoCheckUpdates` on, check every 6 hours with jitter, two remotes at a time. Off means only "Check now" and `project status --check`.
- A failed check keeps the last good result, shows its age, and never raises or clears a badge. In doctor it is a warning, not a failure.
- `ls-remote` proves that the commit is different, not that it is newer. The badge says "Update available". The plan, which has fetched the objects, says how many commits and whether history was rewritten.
- A tag that moved is reported as a rewrite, not as an update.
- Archive and generated farms have nothing to check, and the UI says so.

### Applying an update

For each file, compare the installed base, the local copy and the new commit. The base comes from the pack clone at `installedSha`.

| Local     | Upstream             | Result                                                                               |
| --------- | -------------------- | ------------------------------------------------------------------------------------ |
| Unchanged | Changed              | Take upstream                                                                        |
| Changed   | Unchanged            | Keep local, count it in `localEdits`                                                 |
| Changed   | Changed the same way | Nothing to do                                                                        |
| Changed   | Changed differently  | Conflict. Refuse unless the path is in `overwriteLocal`, then back it up and replace |
| Changed   | Deleted              | Conflict, same rule                                                                  |

`project.json` is compared by top-level key, which keeps `defaults`, `auto_recovery` and `backlog` without naming them one by one.

Update never writes the pool. Slot paths, ports, devices, `enabled`, `vars` and `fixture_overrides` live there, so they are safe by construction. If the new pack wants more slots, the plan prints the `project add` command that creates them. Files declared in `requires.files` and Git-ignored operator files are never candidates.

Apply refuses with `PROJECT_BUSY` while the pack has active runs, and lists them. It then holds admission for those projects, using the same admission check that returns `FARM_UPDATING` for the whole farm today. `farmslot update` must use this function too. If it keeps its own full replace, it will undo every "keep local" the operator chose.

### Export

1. Start from the files the pack owns (`listPackOwnedEntries`), using the pack clone's ignore rules as well as the project's own. `registerProject` copies only the project directory, so an ignore rule at the pack root is missing from the installed copy. A filled-in secret file would then look like pack content.
2. Leave out `requires.files` targets, `tasks/`, `runs/`, `.agent/`, backups and `learnings/`. Samples stay. `--include-learnings` adds the notes back.
3. Never read the pool, except to count slots and find the platform. No paths, ports, hosts, devices, `vars` or `fixture_overrides`.
4. Drop `origin` credentials by construction and rewrite a workspace-local `repo_url` to `{{workspace}}` when it matches. Otherwise stop and ask for a real URL.
5. Run `scanForFloorSecrets` and `validatePackPortability` on every remaining file. A hit **stops** the export and names the file and rule, never the value. Silent redaction would produce a pack that looks fine and fails on somebody else's machine.
6. Write `pack.json`. A single-project export drops pack-level hooks and says so. `--whole-pack` keeps them.
7. Validate the result with the import validator before offering the file. The archive has sorted entries and fixed timestamps, so two exports of the same farm have the same SHA-256.

The scan finds known secret formats. It cannot recognise an internal hostname in a prompt or a password with no recognisable shape. The export screen shows the file list before download for that reason.

### Adopting a repo with no pack

This generates a pack in `<workspace>/packs/<name>` with one project, a `cli` or `web` platform, and one slot. The generator reads the lockfile and the `test`, `lint` and `typecheck` scripts, and puts what it found in the plan for editing. It guesses nothing silently. A missing test command appears as an empty field, not as `true`.

It writes `fix-bug.md`, `review-pr.md` and a short `dev-interactive.md`, plus the parts `validatePackDir` requires: `setup/<platform>.sh` and one `qa.profiles` entry. ADR-088 needs the third template, because an adopted farm that defaults to interactive runs would otherwise have no prompt for them.

Success means `hooks-slots` is `ready` in `project.integrationStatus`, not just that the badge says L1. After that, the existing "Level up with Co-Pilot" button hands over to the `project-adopt` skill for L2 to L5. This ADR adds no second path up the ladder.

`location` is a path on the gateway's machine. The UI names that machine beside the field, because a browser user will otherwise type a path from their laptop.

## 4. Security bounds

**The link never acts.** `farmslot://import?pack=<url>` opens a prefilled form. The gateway fetches nothing until the operator presses Review, and installs nothing until they press Import. `deep-links.mjs` promises "only navigation targets", and this keeps that promise. The parser accepts exactly one `pack` parameter and an optional `ref`, applies `canonicalSourceRepo`, and rejects everything else. The hosted Command Center accepts `#import?pack=` for people without the desktop app.

**Git URLs.** Only credential-free `https:` and `ssh:` with user `git`, through `canonicalSourceRepo`. Set `GIT_ALLOW_PROTOCOL=https:ssh`, disable hooks, and pass URLs and refs after `--`. A ref may not start with `-` or contain whitespace. Submodule URLs follow the same rules and are listed in the plan, capped at 20, with no nesting beyond one level. The CLI may still use a local directory. The RPC may not, except through adoption.

**Scripts.** The plan lists every hook and setup script with its content. Apply requires `acceptScripts: true`. On update, only changed scripts are highlighted. `hooks.auto_update` is off for new imports until the operator allows it, stored per pack. Packs installed today keep their current behaviour.

**What this does not protect against.** A pack is code that runs as the gateway's user. The review shows what will run. It does not sandbox it, and the UI should say that in one plain sentence.

**Archives.** Read entries as a stream, validate all of them, and only then write files ourselves. Never call an extract-to-directory function. There is no archive reader in the gateway or CLI today, so this adds two dependencies. I suggest `yauzl` and `tar-stream`.

| Bound                                | Limit                |
| ------------------------------------ | -------------------- |
| Compressed size                      | 10 MiB               |
| Expanded size, counted while reading | 50 MiB               |
| Single file                          | 10 MiB               |
| Entries                              | 5,000                |
| Expansion ratio                      | 100 to 1             |
| Path length and depth                | 240 bytes, 16 levels |

For scale, the largest project directory in the farm I checked is 800 kB. A 10 MiB file is about 13.4 MB as base64, well under the 100 MiB WebSocket limit in `ws-limits.ts`.

Refuse absolute paths, drive letters, `..`, backslashes, control characters, any `.git` component, hard links, devices, encrypted zips, and two names that differ only by case. Symlinks are allowed only when relative and resolving inside the pack, and are created after all files. Keep the executable bit and drop every other mode bit. `pack.json` must sit at the root or inside one single top-level folder.

**Staging.** Work happens in `$FARMSLOT_HOME/state/pack-staging/<operationId>`, mode 0700, removed on completion and swept after 24 hours.

**Pool writes.** Before each write, re-read the pool under a short file lock and merge in only the slot being added. The gateway's pool writers take the same short lock. Making them take `.onboarding.lock` instead would block a slot toggle for the length of a clone.

## 5. Command Center

| Place                                                     | What appears                                                                                                               |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Home, Fleet and Runs, when the farm has zero **projects** | One card with "Import a farm" and "Adopt a repo". It keys off projects, because a farm with projects and no runs is normal |
| Fleet with projects but zero slots                        | "No slots configured" and the fix, replacing the endless "waiting" text                                                    |
| Fleet and Runs headers                                    | A small "Farm update" link, only when there is one                                                                         |
| Settings, project page                                    | Source, ref, installed commit, last check, Check now, the automatic-check switch, Review update, Export                    |
| Settings, projects list                                   | "Import or adopt" for farms that already have projects                                                                     |
| `#import`                                                 | The import, adopt and update screen: input, review, live steps, result                                                     |

Setup only covers the connection, so Home is the first screen after it. Its card is the post-onboarding step.

**Steps and errors.** The screen shows steps as they finish and survives a reload through `project.operation`.

| Error            | What the operator sees                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| `SOURCE_AUTH`    | The gateway's machine cannot read this repo. Shows the `git ls-remote` command to test there. Never asks for a token |
| `SOURCE_OFFLINE` | Retry, with the form kept                                                                                            |
| `PACK_INVALID`   | Every validator message with its file, plus "Adopt as a repo" if `pack.json` is missing                              |
| `NAME_TAKEN`     | Which pack or directory owns the name, and the claim option if it is unmanaged                                       |
| `PLAN_STALE`     | Review again                                                                                                         |
| `PROJECT_BUSY`   | The active runs, linked                                                                                              |
| Partial install  | Which project failed at which step. Retry repeats only that part, as `project add` does today                        |

**Bundle size.** The gate is 248,000 bytes gzip, in `scripts/quality/bundle-budget.json`. PR #3461 reports 231.93 kB in CI. That leaves about 16 kB.

- `#import` is one entry in `shellLazyPanels`. The form, plan, diff and steps load with it. The diff reuses the existing lazy viewer.
- Cards and badges live in the Home, Fleet, Runs and Settings modules, which are already lazy.
- Cold start gains a route name, a lazy entry, link parameters, six method names and their cache registrations. Protocol modules with types and plan helpers go in `LAZY_CLIENT_CACHE_MODULES`.
- I estimate about 1 kB gzip. The PR must stay under 235 kB in CI. That is a review rule, and the hard gate stays at 248.

**CLI and doctor.** `project status` prints the same facts. Doctor adds one line per pack to its Packs section from the stored check and makes no network call. An available update is a warning with the update command.

## 6. ADR-088 alignment

Adoption sets one key in the generated `project.json`:

```json
{ "lead_run_mode": "interactive" }
```

The DTO exposes it as `defaultLeadRunMode`. File keys in that schema use snake case. It applies only to dev runs created from a lead session, so backlog and scheduled runs stay autonomous. The operator can leave it out. Import and update never add it to an existing pack.

Until ADR-088 PR 1 ships, nothing reads the key. The generator must not write it before then, or adopted farms will claim a behaviour they do not have.

## 7. Delivery

Three slices. Each is useful alone.

### PR 1: engine and CLI

| Package                                        | Change                                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `packages/cli/src/onboarding/`                 | Plan and apply, ref and submodule commits, `origin`, file comparison, export, archive reader, pool re-read before write |
| `packages/cli/src/commands/project.ts`         | `import`, `export`, `status`, `update`. `add` calls the same engine                                                     |
| `packages/cli/src/onboarding/update.ts`        | Use the shared apply function                                                                                           |
| `packages/protocol`                            | `PackOrigin`, plan types, credential-free source rule                                                                   |
| `packages/cli/src/onboarding/pack.ts`          | Doctor line, no raw URL in hints                                                                                        |
| `docs/adr/`, `docs/reference/project-packs.md` | This record and the reference                                                                                           |

This slice also fixes gaps 3 and 7, which affect people today.

### PR 2: gateway and Command Center

The six RPCs, the child-process runner shared with `pack-auto-update.ts`, the check scheduler, the pool lock, per-pack consent for `auto_update`, the `#import` screen, cards, badges, Settings and the deep link in `apps/command-center-desktop/src/deep-links.mjs`.

### PR 3: adopting a repo with no pack

The generator, three templates, the adopt form, and `lead_run_mode` in the schema. It follows ADR-088 PR 1.

### Canary

`scripts/e2e-project-import.mts`, against a built checkout. It starts a real gateway with its own home, workspace, port and tmux server, the way `scripts/quality/test-onboarding.sh` isolates itself. Packs come from a local HTTPS Git server with a throwaway certificate trusted through `GIT_SSL_CAINFO`, so the production URL rules stay on. Setup is deferred.

| Step                                                                                               | Proof                                                                                                 | Budget |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------ |
| Start gateway and headless Chrome                                                                  | Empty Fleet shows the import card                                                                     | 4 s    |
| Open `#import?pack=...`                                                                            | The Git server's log is empty before Review is pressed                                                | 1 s    |
| Review and import `example-app`                                                                    | Scripts listed, steps stream, slot appears on Fleet                                                   | 4 s    |
| Set a slot port and an `auto_recovery` value, push a commit that edits a template, press Check now | Badge on Fleet, Runs and Settings. No clone in the server log                                         | 2 s    |
| Edit that template locally, then update                                                            | Conflict refuses. After confirming, the backup exists, and the port and `auto_recovery` are unchanged | 2 s    |
| Export with a planted fake key, then without                                                       | First stops and names the file. Second imports cleanly in plan mode                                   | 1 s    |
| Stop the Git server, press Check now                                                               | Last result and its age stay, no new badge                                                            | 1 s    |

The total is 15 s with builds excluded. These are targets. I have not timed them, and the first two rows are the likely ones to slip.

Unit tests cover only pure logic: archive entry rules, URL and link parsing, and the file comparison table. A slower check before merge imports one real submodule pack and runs one full setup.

### Non-goals

- A pack marketplace, search or ratings.
- Pushing local edits back to the pack repo. Export and a normal PR cover it.
- Installing updates without a person. Packs that want that have the `auto_update` hook.
- Creating slots on other nodes. `project add` registers slots on the gateway's machine, and so does this.
- Sandboxing pack scripts.
- Moving existing farms to or from ADR-069 sources.
- Importing from Companion.

### Risks

- The three-way comparison is the riskiest code here. A wrong base would label upstream changes as local edits. When the base commit is missing, the plan must treat every difference as a conflict.
- Submodule packs need one network call per submodule, so "Check now" on a large team pack takes several seconds.
- Holding admission during apply is safe only if it always releases. The shared process guard already handles timeouts and restarts, which is why I want to reuse it.

## Open decisions

1. **Should new Git imports be plain installs or ADR-069 sources?** Decided for PR 2: plain installs. I recommended plain installs with a manual update. ADR-069 gives stronger guarantees, but it follows branches by itself, blocks runs when stale, and does not accept submodule packs.
2. Open, PR 3. **What happens to a local repo when someone adopts it?** I recommend cloning a slot from it with `--reference` and leaving the original alone. `--take-over` makes it the slot, and slots get reset and cleaned. One click should not do that to someone's working copy.
3. **Should `hooks.auto_update` be off for newly imported packs?** Decided for PR 2: yes, with a switch in the review and in Settings. Packs installed before keep running theirs. Background checks for updates are the opposite: on by default, because they only look.
4. Open, PR 3. **When does interactive become the default for adopted farms?** ADR-088 is accepted, and its open question asked for two weeks of explicit use. I recommend holding `lead_run_mode` until ADR-088 PR 1 ships, then setting it for newly adopted repos only.

## PR 1 implementation notes

What shipped, and where it differs from the text above.

- **The comparison base is a snapshot.** Each sync copies the pack content it installed to `<workspace>/packs/.installed/<pack>/`. Archives and local directories have no commit to read a base from, and a submodule pack would need several. An older install uses its clone, but only while the clone still hashes to the recorded `hash`; its first sync writes the snapshot before anything else.
- **Settings without a base are kept.** When no base is known, `defaults`, `auto_recovery` and `backlog` in the installed copy count as the operator's. Any other difference is a conflict, a missing file included, because it may have been deleted on purpose. A missing `project.json` always asks, unless the whole directory is gone: then the project is built again.
- **Each project is compared again right before it is replaced.** An earlier project's setup or the `sync` hook can take minutes, and a setting saved meanwhile must stay.
- **Two more refusals.** A link in a project may not leave the projects being installed, because once installed it would open the Farmslot checkout or an older copy of another project. A product `repo_url` may not carry credentials, in the pack or in the installed copy.
- **Only reviewed files are installed.** Untracked files somebody left in a pack clone are not copied. Files the pack ignores still are, because operators provision secrets there.
- **`PackCheck.error` also has `refused`,** for an older install whose URL the source rule rejects now. It is reported and never contacted.
- **`project add` still lets the pack win a conflict, with a backup.** Settings are the exception and stay. Local edits that do not conflict now survive a re-add once a base exists. `farmslot update` holds a pack that has conflicts or active runs, prints `[HELD]` and exits 1.
- **Submodules follow their branch tips, as before.** `state.json` records the commit of each.
- **`project import` also takes `--overwrite-local`,** because a claim or a re-import can conflict too. `--allow-auto-update-hook` waits for PR 2. Until then the plan says that `hooks.auto_update` runs by default.
- **`PROJECT_BUSY` reads the run records and does not hold admission.** A run created during the few seconds of an apply is not blocked. Admission belongs to the gateway, so PR 2 adds the hold.
- **The pool is re-read under a short lock beside the file.** The gateway's own pool writers take that lock in PR 2.
- **`scripts/e2e-project-import.mts` covers the CLI rows of the canary table.** The browser rows come with PR 2.

## PR 2 implementation notes

What shipped, and where it differs from the text above.

- **The contract is `packages/protocol/src/rpc/project-packs.ts`.** `project.export`, `project.checkUpdates` and `project.sourceStatus` answer with their result. Only import and update are operations with steps. An archive travels as base64 in both directions, 10 MiB at most.
- **One operation covers plan and apply.** Its state is `planning`, `planned`, `applying`, then `done`, `partial` or `failed`. An apply refused because the project is busy goes back to `planned`, so it can be tried again. Any other failure needs a new review, because the apply may have used up the plan's content. Operations are kept for 24 hours under `$FARMSLOT_HOME/state/project-operations/`.
- **Choices are stored in `state.json` as `preferences`:** `autoCheckUpdates` and `allowAutoUpdateHook`. Absent means yes for both. `project import` writes `allowAutoUpdateHook: false` for a new pack before its first hook runs, unless the operator allows it. `project add` writes nothing, so packs added that way keep the old behaviour.
- **Background checks run about every six hours**, one pack and one process at a time, and only for packs with a Git origin and checks switched on. The first starts a few minutes after the gateway does.
- **An apply holds its projects.** Run creation, slot prepare and manual reservation are refused with `FARM_UPDATING` until it ends. An apply is refused while one of its slots is being prepared, and a pack's own updater and an import never run together.
- **Gateway pool writers take the pool file lock.** `config.slot.update` and `config.pool.update` wait for an import that is adding a slot. The pool editor also sends the text it opened, and a file that changed since is refused with `POOL_CONFIG_CONFLICT`.
- **A repository holds one pack.** If a pack renames itself, importing it again is blocked until the old one is removed, and its updater does not run under the old pack's permission.
- **`localEdits` is CLI only.** It compares every file of a pack, which is too much for a status read that three screens make.
- **A farm without machines has an empty fleet.** The gateway used to report it as unreadable, because nothing wrote the fleet status file until the first pool existed.
- **A link that does not name a usable repository opens an empty form.** Its value is dropped from the address and not shown, because it may hold a token.
- **`scripts/e2e-project-import-ui.mts` covers the browser rows of the canary table.** It runs the example pack's real setup, so it takes about a minute, not 15 s.
