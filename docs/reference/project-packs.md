# Project Packs

A project pack is the unit of project onboarding: a directory (local path or git
repo) that `farmslot project add <source>` turns into registered projects,
cloned repos, and validated pool slots.

## Layout

```
my-pack/
  pack.json                      # pack manifest (required)
  projects/<name>-farm/          # one or more project dirs, standard layout
    project.json                 # per schemas/project.schema.json
    setup/<platform>.sh          # required one-time slot bootstrap (run by setup-slot.sh)
    fixtures/                    # optional fixture templates
    templates/                   # optional task templates
  hooks/                         # optional pack hook scripts
```

## Check Node pins

Operator sync jobs can compare each enabled project's committed Node fixture with
its product main before scheduling work:

```bash
python3 scripts/check-pack-node-pins.py <farmslot-checkout>
```

The argument is the Farmslot checkout containing the default `pool/` and
`projects/` directories. Each project with a Node fixture needs Git-tracked
`project.json` and a GitHub `origin` remote; plain copied project directories
report `UNVERIFIED`. Git, Python 3 and authenticated `gh` access to both
repositories are required. The check compares the fixture mapped to
`.tool-versions`, its `nodejs` entry and the product's `.nvmrc` on `main`, using
fixed upstream commit SHAs once per project across the pools. It follows committed fixture symlinks and ignores
slot branches, local fixture edits and stale tracking refs. Numeric major and
minor requirements accept matching patch pins; `lts/*` requires a Node entry.
`DRIFT` or `UNVERIFIED` exits with status 1 and names the project or missing
checkout directory. Run regressions with
`python3 scripts/tests/pack-node-pins.test.py`.

## pack.json

```json
{
  "name": "my-pack",
  "description": "What this pack farms.",
  "projects": [
    {
      "dir": "projects/my-app-farm",
      "platform": "cli",
      "slots": 2,
      "short": "my-app",
      "repo_url": "git@github.com:you/my-app.git"
    }
  ],
  "hooks": {
    "pre_add": "bash hooks/pre-add.sh",
    "post_add": "bash hooks/post-add.sh",
    "sync": "bash hooks/sync.sh",
    "smoke": "bash hooks/smoke.sh"
  },
  "action_sheet": "Printed after a successful add — operator next steps."
}
```

| Field                 | Required | Meaning                                                                                        |
| --------------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `name`                | yes      | Kebab-case pack id; key in workspace `state.json`.                                             |
| `projects[].dir`      | yes      | Project dir inside the pack (`projects/<name>`); basename must equal `project.json` `name`.    |
| `projects[].platform` | yes      | Slot platform (`cli`, `web`, `ios`, ...).                                                      |
| `projects[].slots`    | yes      | Default slot count created on add.                                                             |
| `projects[].short`    | no       | Short name for slot ids/sessions; defaults to the project name minus a `-farm` suffix.         |
| `projects[].repo_url` | no       | Product repo to clone per slot; overrides `project.json` `repo_url`. Supports `{{workspace}}`. |
| `hooks.*`             | no       | Shell commands run with cwd = pack dir (see below).                                            |
| `action_sheet`        | no       | Text printed after a successful add.                                                           |

Note: a project.json `$schema` like `../../schemas/project.schema.json`
resolves once the dir is registered into the farmslot clone, not in the pack
source — editor validation works after `project add`.

Every project must declare nonempty `qa.profiles`; each profile selects a QA
checklist with `template_id`. The same pack validator checks this declaration
before `project add` registers anything and before gateway node-support sync.
`qa.default_profile` is optional and, when configured, must name a profile. Invalid QA reports `project.json` and a configuration hint. QA presets remain separate from prepare profiles and runner/model defaults.

### QA selection amendment, accepted

The following rules were accepted by lead on 2026-10-15 after R2 paired review of #1092, as [ADR-058 Amendment 1](../adr/058-static-review-and-farm-owned-qa.md#amendment-1-optional-qa-defaults-and-required-choices-2026-10-15).

`qa.default_profile` MUST be optional. When present it MUST identify a configured
profile. The existing `resolvePRWorkflowDefaults` owner MUST first resolve request ids over
repository, team and farm workflow-policy ids, including
`workflow_defaults.qa.review.qaProfileId`. QA selection MUST use that effective
id, otherwise the configured default or sole profile. If several profiles remain
without an effective id or configured default,
admission MUST return `REVIEW_QA_NEEDS_CONFIGURATION` with the available ids and
titles before creating a run or allocating resources. An invalid explicit id MUST
refuse rather than fall back. Empty profile lists and invalid defaults MUST fail
configuration validation.

Clients MUST resolve the same workflow policy before preselection and show its
effective id, otherwise the configured default or sole profile. A user change
MUST override the resolved policy choice. Otherwise they
MUST show an empty required choice and disable Dispatch. They MUST submit the
visible selected id. CLI omission is valid only when the shared resolver can select
an effective policy id, default or sole profile. Manual and automatic intake MUST share these rules.

The admitted Run MUST retain the chosen id, title, effective inputs and selected
template. Replays and migrations MUST preserve an already-recorded selection.
Existing run detail and QA report/PR evidence displays MUST identify the profile
by id and title. First-party packs MUST remove their current defaults after the
optional-default runtime is deployed; third-party defaults remain supported.

The shared protocol, schema, gateway and clients implement this selection contract.
Pack default removal follows deployment of the compatible runtime.

## Required skills

[ADR-049 Amendment 3](../adr/049-agent-execution-template-selection.md#amendment-3-one-required-skill-set-2026-11-08) gives a dev task and its review one frozen required skill set. A pack declares it with optional `required_skills`:

```json
"required_skills": {
  "root": ".agents/skills",
  "rules": [
    { "id": "mobile-testing", "when": { "flows": ["dev", "fix-bug"] },
      "skills": [{ "name": "mms-mobile-testing", "files": ["SKILL.md", "references/layers.md"] }] }
  ]
}
```

- `root` MUST be a checkout-relative directory of installed skills. `name` is a directory under it; `files` are relative to that directory.
- A rule matches when every present `when` key matches: `flows` (task flow), `platforms` (slot platform) and `domains` (effective run domain: the run's `--domain`, else the slot's `domain`, else the pool's `domain`, else the pack's top-level `default_domain`). An absent key matches anything. Path-based rules wait for a task-path source at task init; none is declared yet. Selection MUST be the union of matching rules in pack order, each skill once. There is no model-based or fuzzy selection.
- Node task init MUST resolve the rules against the slot checkout before writing the task. A missing file MUST refuse initialization with `REQUIRED_SKILL_MISSING`, naming the skill, rule and path, so preparation stops before dispatch. Repository docs never substitute.
- Task init MUST freeze the set into `inputs/handoff.json` as `requiredSkills`: selection inputs, matched rule ids, and each file's path and sha256. Digests identify the installed bytes; installed copies carry no source revision, so none is recorded. The gateway cannot supply or override the set. TASK.md lists the frozen files; CHECKLIST.md is unchanged. An authored (imported) task whose handoff has no set receives the node-selected one and its TASK.md section; a handoff that already carries a set keeps it.
- A pipeline review reads the dev task's handoff, so it reads the same set. The set is never recomputed for review.
- ADR-065's Code drift probe MUST recheck the frozen digests before every dev, fix and recovery worker launch that runs it. A missing or changed file, or an invalid record, is a mismatch and refuses launch. A runtime that cannot check a frozen set reports unverified. Review launches do not run that probe; the reviewer's checklist step checks the same set with the pack harness and stops on a non-zero exit. No launch check is added.

A pack whose work is one domain SHOULD declare `"default_domain": "<domain>"` (a valid domain name, the same contract as `static_review.domain`). It is the last fallback for the task domain, so that domain's rules match and its handoff carries the domain without every dispatcher passing `--domain`. An explicit run, slot or pool domain always wins. Selection never infers a domain from changed paths: dev and fix-bug tasks have no diff at task init.

Public surface: `RequiredSkillsConfig`, `RequiredSkillSet`, `parseRequiredSkillsConfig` and `isRequiredSkillSet` in `@farmslot/protocol`. `selectRequiredSkills`, `freezeRequiredSkills`, `checkRequiredSkills`, `RequiredSkillsError` and `REQUIRED_SKILLS_REPAIR` in `@farmslot/agent-runtime`. The consumer is the MetaMask harness `mm-harness skills required`. All are additive; no CLI command, flag or RPC is added. Static review-pr keeps its own `static_review.support` bundle.

## Required fixture sources

Fixture planning is owned by `@farmslot/slot-config` and consumed by
`farmslot internal fixture-plan` before `sync-fixtures.sh` copies anything to a slot on the
gateway's machine. For a slot on another machine the gateway computes the same plan and pushes
the files over the node link; `sync-fixtures.sh` refuses such a slot.
Prepare and fixture refresh fail when a required template source, selected
compose variant, compose include or declared directory is absent. The error
names the source, destination and project configuration; restore the pack input
or correct its declaration before retrying prepare.

Use `optional: true` on a template or compose include only for an input that
the flow can operate without, such as an optional domain overlay or locally
supplied secrets. A missing optional input keeps its explicit skip log. A
compose entry whose selection variable is unset remains unselected and is
skipped. Unselected variant files do not need to exist. Declared directory
sources are required. Neither missing inputs nor copy failures count as a
successful fixture phase.

Private fixture sources may deliberately be untracked and supplied from a
committed sample using the pack's setup instructions. Provision them before
prepare; the sample file does not satisfy a different declared source path.

## Per-slot fixture overrides and vars

The pack sets the default fixture; a slot can override it. Parallel slots that
must not share one account, such as trading wallets, each name their own file in
`pool/<machine>.json`:

```json
{
  "id": "macpro-mme-2",
  "repo": "~/dev/mme-2",
  "session": "mme-2",
  "fixture_overrides": {
    "{{runtime_dir}}/wallet-fixture.json": "~/.farmslot-dev/slot-fixtures/hl-trader-2.json"
  },
  "vars": { "wallet_label": "hl-trader-2" }
}
```

- A `fixture_overrides` key is a `fixtures.templates[].dst`, in raw
  (`{{runtime_dir}}/wallet-fixture.json`) or expanded (`.agent/wallet-fixture.json`)
  form. The value is a path under the pack's `fixtures/` directory, or an absolute
  or `~/` path on the gateway host. Keep credentials in the local form so they
  never enter a pack repository.
- The override replaces the template's `src` or `compose` source whole. It is
  rendered like any template, so `{{var}}` placeholders still apply.
  Fixture sync logs `[OVERRIDE] <dst> <- <file name>` and never prints the
  content.
- A missing override file fails sync and `slot check`
  (`Slot <id> fixture override missing: <path>`); the shared default is never
  used in its place. A key that matches no template destination fails too.
  Paths with `..` segments, `~user` paths and control characters are refused.
- `vars` render as `{{name}}` (or `{{NAME}}`) in fixtures, hooks and task
  templates. A slot var wins over a project var of the same name. Names Farmslot
  derives, such as `slot_id`, `repo`, `session`, `run_id`, ports and directories,
  are refused, as are values with control characters or `{{...}}`.
- `farmslot slot check <id>` hashes the installed file against the resolved
  override and slot vars, so a synced overridden slot reports no drift.
  Fixture sync records what it installed in
  `$FARMSLOT_HOME/state/fixture-sync/<encoded-slot>.json` on the gateway host:
  `applying` once copies start, `applied` with its `--domain` (and optional
  `nodeSupportDir`) when they all land. A plan or local staging step that fails
  before copying keeps the previous record. Check renders under the recorded
  domain, with the same precedence as sync, and warns on an `applying` record.
  One sync per slot runs at a time per farm instance; a second is refused while
  the first lives.
- Command Center's pool page lists each slot's overrides with an **Override**
  badge and edits `fixture_overrides` and `vars` through `config.slot.update`,
  which replaces only those two fields.

## Hooks

All hooks run with cwd = the pack directory and env:

- `FARMSLOT_WORKSPACE` — workspace root
- `FARMSLOT_DIR` — the workspace farmslot clone
- `FARMSLOT_REPOS_DIR` — `<workspace>/repos`

Hook commands run through `bash -c` and the slot lifecycle shell — avoid single
quotes in workspace, repo, and hook paths.

| Hook          | When                                                                    |
| ------------- | ----------------------------------------------------------------------- |
| `pre_add`     | Before product repos are cloned (e.g. seed a local fixture repo).       |
| `post_add`    | After slots are created and validated.                                  |
| `sync`        | During `farmslot update`, when the pack content hash changed.           |
| `smoke`       | Last step of `project add`; non-zero exit fails the add.                |
| `auto_update` | Run by the gateway when idle, once the operator allows it for the pack. |

### `auto_update` hook contract

Packs declare `hooks.auto_update` (e.g. `"bash scripts/auto-update.sh run"`). When idle, the gateway runs it from the registered pack checkout in a detached process group with `FARMSLOT_WORKSPACE`, secrets stripped, and `--json --min-hours <N>` appended (`auto-update.json` sets `auto_update: { enabled, interval_hours, timeout_minutes }`, defaults `true / 12 / 45`).

- A pack brought in with `project import` or Command Center has this off until you switch on "Let this pack update itself" in the review or in Settings, or pass `--allow-auto-update-hook`. A pack added with `project add` runs it by default. Settings can switch it off.
- Exit codes: `0` updated, `10` skipped, `1` failed, `2` usage error; other exits or timeout record failure.
- stdout is one JSON line (`enabled`, `lastResult`, `reason`, `exitCode`, `lastCheck`, `lastUpdate`, `lastFailure`, `before`, `after`, `log`); unknown fields and stderr are ignored.
- A persisted maintenance guard holds dispatch admission across gateway restarts and adopts the outcome when the process group exits.

## Privacy tier

`project.json` MAY declare `privacy_tier`: `personal`, `employer` or `local`. It limits which providers a run can fall back to when its own provider is exhausted or unavailable.

| Tier       | May fall back to                                                       | Never          |
| ---------- | ---------------------------------------------------------------------- | -------------- |
| `personal` | Other personal seats (Codex, Claude, Antigravity, Cursor), self-hosted | LiteLLM        |
| `employer` | Self-hosted                                                            | Personal seats |
| `local`    | Self-hosted                                                            | Anything else  |

- The run waits on a card; nothing switches until an operator picks a target, unless `auto_failover` lets the worker change account. The tier is read again at that moment.
- `run.create` accepts `privacyTier` for one run. It can narrow the project tier, not widen it, and child runs inherit it.
- The tier of the provider the run asked for counts too, so LiteLLM work stays off personal seats even with no tier set.
- Self-hosted models are offered through Pi in tmux runs only. Native runs can use a named Pi profile whose addresses the gateway does not check, so they are offered personal seats where the tier allows.
- A self-hosted model is offered only when the node's Pi configuration gives its provider a private address: a private or loopback IP, `localhost` or a `.local` name. Any other name is refused, even under a local provider id.
- An unknown value fails the project load. The tier does not block the provider a run is first configured with.

## Automatic account failover

`project.json` MAY declare `auto_failover`: what a run does when its worker's account has no quota left.

| Value              | Effect                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ask` (default)    | The run waits on the fallback card.                                                                                                                     |
| `same-runner-only` | An autonomous native worker moves to another account of its own runner, then continues.                                                                 |
| `off`              | No fallback targets are offered, here or at dispatch. The run reports the provider failure. Which configured account a dispatch starts on is unchanged. |

- The worker moves only between turns, after its last turn failed and its account itself reports a spent window that has not reset. The spent account is fenced until that reset.
- Targets are registered Claude or Codex profiles on the same node, signed in, not known to be spent, in the privacy tier and with the same `scope` as the spent account. The lowest `failoverPriority` goes first, also when that account has no quota reading yet: a new account has none.
- The saved conversation, model and task stay the same. The node records `account.switched` with both accounts, the scope, the tier and the cost so far. The run's fallback receipt ends as `auto_switched`.
- With no eligible account, or when a switch fails, the run waits on the card as under `ask`. Continue finishes a switch that was interrupted.
- `run.create` accepts `autoFailover` for one run. It overrides the project value, and child runs inherit it.
- `farmslot profile bootstrap` registers spare accounts on the nodes.

## Proof evidence: transcript or visual

The pack's `vars.pr_body_cmd` renders the PR body. With `farmslot recipe artifacts --format markdown --transcript`,
the Validation Logs open with a transcript of the selected attempt: one line per node with its asserted values,
the recipe digest, the clean commit and the claims each node proves. `--format transcript` prints only that
text. Use transcript proof when no acceptance criterion is about what a user sees: Core controllers, backends,
CLIs and harness changes. The selected attempt's transcript is then the proof; no screenshots or video are
required. As with captures, the attempt must have run on the clean package head; the gate refuses an older or
dirty checkout. Any UI claim keeps the visual evidence rules (stills, recording, visual review). A Core change that
alters what a user sees still needs its own visual proof in each client that shows it. Declare each criterion
in the recipe's `proofTargets` so the transcript can name the nodes that prove it.

## Farm-owned support paths

`project.json` MAY declare one `fixtures.owned_paths` list:

```json
{
  "fixtures": {
    "owned_paths": [
      { "path": ".agents/skills/example-validation", "state": "current" },
      { "path": "CLAUDE.local.md", "state": "retired" }
    ]
  }
}
```

Each entry MUST contain a literal checkout-relative `path` and `state`, either
`current` or `retired`. Paths MUST be nonempty, normalized and unique; absolute
paths, globs, traversal, Git metadata and checkout-root ownership are forbidden.
A directory declares ownership of its untracked descendants. A retired path MUST
NOT contain a separately declared current path. Packs MUST declare
only regenerable farm-installed support files, not user content or task/runtime
data already governed by archive and retention rules.

Retirement MUST change the state and retain the entry permanently. Removing a
fixture mapping, required skill or Git exclusion MUST NOT remove its ownership
tombstone. Both states use one resolver for dirty checks, recovery verification
and cleanup. Declared untracked files MUST NOT count as user changes, even on a
slot that has not been prepared since the pack update. Tracked entries and
tracked edits MUST remain visible and MUST NOT be deleted by this cleanup.

Guarded release/recovery MUST remove the declared untracked support paths. The
operation MUST preserve undeclared paths, tracked files, nested repositories
and paths reached through an escaping parent symlink. Existing run/slot
ownership and worker-quiescence checks still apply. Prepare/fixture refresh MAY
recreate current support files; retired entries MUST NOT be installed again.

When `owned_paths` is absent, consumers MUST retain the existing
`slotScaffoldingPaths` fallback. This is an optional additive project contract,
with no new RPC or command. Framework task/runtime namespaces keep their
existing archive and retention behavior.

The one-time migration sweep MUST use merged pack declarations, inspect each
slot's Git status before and after, and delete only untracked `retired` paths.
It MUST report preserved tracked/undeclared work and failures per slot.

## Import, update and export

`project import` and `project update` show a plan, ask, then apply that same plan. `--yes` accepts it.

```bash
farmslot project import git@github.com:you/my-pack.git --ref v1.2
farmslot project status my-app-farm --check
farmslot project update my-app-farm
farmslot project export my-app-farm --out my-app.tar.gz
```

A plan lists the exact commits, every hook and setup script with its content, and each file that will change. A link that leaves the projects being installed is refused, and so is a product `repo_url` with credentials. It runs no pack code. Apply installs those commits even if the branch has moved since. If a local file changed in between, apply refuses with `PLAN_STALE`.

| Source    | Accepted form                                                                           |
| --------- | --------------------------------------------------------------------------------------- |
| Git       | `https://` or `git@` URL with no username, password or token. `owner/repo` means GitHub |
| Archive   | `.zip` or `.tar.gz`, up to 10 MiB packed and 50 MiB unpacked                            |
| Directory | A local path                                                                            |

`--ref` follows a branch, tag or full commit id, and later updates follow it too. `project update --ref HEAD` returns to the default branch. `--claim <project>` lets a pack own a directory that was placed by hand.

### In Command Center

Open `#import`, or press "Import a farm" on an empty farm or "Import or adopt" in Settings. The review shows the same plan as the CLI. The scripts run on the gateway machine as the gateway's user, so Import stays off until you accept them.

`https://<command-center>/#import?pack=<url>&ref=<ref>` and `farmslot://import?pack=<url>` fill the form in. Nothing is fetched until you press Review.

The project page in Settings shows the source, ref, installed commit and last check. From there you can check now, review an update, switch the background check or the pack's own updater, and export. The gateway looks for updates about every six hours; `--no-auto-check` or the switch turns that off. Fleet and Runs show "Farm update" when there is one.

### What is recorded

`state.json` keeps an `origin` for each pack: source URL, ref, installed commit, and the path and commit of each submodule. An archive records its SHA-256. An install made before this field existed gets its commit from the pack clone, but only while the clone still matches the recorded content hash.

`project status` counts local edits. `--check` asks the remotes with `git ls-remote` and stores the answer in `$FARMSLOT_HOME/state/pack-update-checks.json`. `farmslot doctor` prints the stored answer and makes no network call. A failed check keeps the last answer and its age.

### What an update keeps

Each file is compared three ways: the content the last sync installed, your copy, and the new pack content.

| Your copy | Pack               | Result                                                                |
| --------- | ------------------ | --------------------------------------------------------------------- |
| Unchanged | Changed            | Takes the pack's version                                              |
| Changed   | Unchanged          | Stays, counted as a local edit                                        |
| Changed   | Changed or deleted | Conflict: refused, or backed up and replaced with `--overwrite-local` |

- `project.json` is compared by top-level key. `defaults`, `auto_recovery` and `backlog` are compared by the key inside them, so a setting saved in Command Center survives a sync that changes the rest of the file.
- Without a known base, every difference is a conflict except those settings, which stay. A missing `project.json` is always a conflict. A missing project directory is built again.
- An update never writes the pool. New slots need `project add`.
- An update refuses with `PROJECT_BUSY` while the pack has active runs.
- `farmslot update` uses the same comparison. It holds a conflicting or busy pack, continues with the others and exits 1.

### Export

The archive holds the pack content of one project; `--whole-pack` takes every project and the pack hooks. It leaves out `tasks/`, `runs/`, `requires.files` targets, ignored files and everything in the pool. `learnings/` needs `--include-learnings`. The export stops on a known secret format and names the file. It cannot recognise an internal hostname or a plain password, so read the printed file list before sharing. Two exports of the same content have the same SHA-256.

## What `project add` does

1. Resolve the source (local dir, or git URL cloned under `<workspace>/packs/`).
2. Validate `pack.json` + each project dir against the contract above.
3. Decide: new pack → add; same content hash → no-op (re-verify); changed → repair.
4. Verify every declared project has `setup/<platform>.sh`; missing setup
   scripts fail early before product repos or slots are mutated.
5. Run `pre_add`.
6. Copy project dirs into the workspace farmslot `projects/` (applying
   `repo_url` overrides).
7. Per slot: blobless-clone (`--filter=blob:none`) the product repo into
   `<workspace>/repos/<short>-<n>`, register the slot in the machine pool file
   (ports allocated from 9300+; existing slots are never clobbered), then run
   the existing lifecycle scripts: `sync-fixtures.sh`, `setup-slot.sh`, the
   project `preflight` hook, and `preflight-slot.sh` (validation).
8. Run `post_add`, then `smoke`.
9. Record the pack (source, content hash, projects, slots) in workspace
   `state.json`, print the action sheet, and finish with `farmslot doctor`.

`prepare-slot.sh` is not part of onboarding: it delegates to the gateway
(`slot.prepare`), which is not running yet during install. Dispatch-time
prepare still owns the branch lifecycle.

Ownership rules:

- **Packs own their project dirs.** A sync re-copies `projects/<name>/` from the
  pack and keeps local edits as described in
  [What an update keeps](#what-an-update-keeps). `project add` lets the pack win a
  conflict outside the operator settings. Persist customizations in the pack source.
  The farm-owned `tasks/` and `learnings/` stay in place. Every local file the copy
  replaces or removes is first saved under
  `farmslot/.pack-sync-backups/<name>/<stamp>/`. Backlog, auto-recovery and
  visual-claim-review policy for a pack-copied project lives in
  `$FARMSLOT_HOME/sources/runtime-settings/<name>.json`, not its `project.json`.
  The installed `project.json` `defaults`, `auto_recovery` and `backlog` are the
  exception: each key you set keeps its value, and keys only the pack names
  are added. (Pool files are the opposite: user edits are always preserved.)
- **Nothing is deleted on removal.** Slots/projects removed from a pack stay in
  the pool and `projects/` until removed manually — repair only adds or
  verifies. State ownership (`state.json`) always reflects the pack's current
  manifest, so removed entries become unowned leftovers on disk.
- Re-running `project add` with an **unchanged** pack is verify-only: no
  mutation hooks (`pre_add`/`post_add`), no setup, no re-copy. Validation
  (`preflight-slot.sh`) and the `smoke` hook still run. Missing pieces (deleted
  repo, removed slot) escalate that run to a repair automatically.

## Example

`packs/example-app/` is the reference pack: a CLI-platform project whose
`pre_add` hook seeds a tiny local fixture repo, with a fast smoke check. The
onboarding E2E (`scripts/quality/test-onboarding.sh`) runs it end to end in a
scratch workspace.
`scripts/quality/test-onboarding-init.sh` covers `farmslot init` (non-interactive and
interactive) and `project add --adopt` in throwaway `FARMSLOT_HOME` dirs.

## Declared requirements

A project's `project.json` may declare `requires` (see `schemas/project.schema.json`):

```json
"requires": {
  "tools": [{ "command": "mm-harness", "minVersion": "1.4.0", "install": "npm i -g mm-harness" }],
  "env": [{ "name": "MM_SKILLS_DIR", "scope": "node", "detect": ["~/dev/metamask/metamask-skills"] }],
  "files": [{ "path": "fixtures/.env", "sample": "fixtures/.env.sample", "secret": true }]
}
```

One evaluator in `@farmslot/slot-config` grades each entry green, yellow or red with the
exact fix command. A version is graded only from a version command that exited 0. Env entries
are graded per runtime: the CLI reads its shell for both; `gateway.doctor` reads only its own
process, so node-scoped variables show as unknown there. `farmslot init`, `farmslot doctor --json` (`readiness`) and the
`gateway.doctor` `readiness` section shown in Command Center all use it. `project add`
and `init` copy a missing `files` entry from its `sample` and never overwrite an existing
file; a filled-in `requires.files` entry also survives later pack syncs.

## Adopting checkouts and guided setup

`farmslot project add <pack> --adopt <dir>` hands an existing checkout to slot 1 of the
project whose `repo_url` its origin tracks. The slot lifecycle resets that checkout, so adoption
refuses a linked worktree, a repository with linked worktrees, uncommitted or untracked files,
stashes, local commits on no remote, or a checkout another slot uses. Other slots clone with
`git clone --reference-if-able <dir> --dissociate`; `--reference <dir>` does that without
adopting, and is the choice for a checkout you keep working in. Without an install.sh workspace, onboarding keeps `state.json` in the selected
`FARMSLOT_HOME` and writes projects and pool where a gateway on that home reads them.

`farmslot init` (alias `setup`) checks Node, git and agent CLIs (presence only; sign-in is not
checked), installs the gateway service on macOS and deploys the local node next to it
(`scripts/deploy-node.sh`, verified in `node status`; an activated home first needs a node
credential), adds packs, prints the readiness summary and the Command Center URL. `gateway
install` keeps the installing shell's `FARMSLOT_POOL_DIR` / `FARMSLOT_PROJECTS_DIR` in the
service, so it reads the pool and projects onboarding wrote. It prompts
when run in a terminal; `--non-interactive --pack <src> [--adopt <dir>] --port <n>
--no-services --no-setup` scripts it.

## Deferred setup and per-project adds

Use `farmslot project add <pack> --no-setup` when a pack should register projects, clone slot repos, and sync fixtures without running expensive setup/build/preflight scripts. The pack hash is intentionally left repair-needed so a later run without `--no-setup` performs the full setup.

Use `--project <name>` to add or repair one project from a multi-project pack:

```bash
farmslot project add git@github.com:Example/team-farm.git --no-setup
farmslot project add git@github.com:Example/team-farm.git --project example-extension-farm
```

`--project` accepts the project dir basename, pack `short`, or `projects/<name>` path.
