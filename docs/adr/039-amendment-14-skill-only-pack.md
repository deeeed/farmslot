# ADR-039 Amendment 14: skill-only task packing and import

**Status:** Accepted by Arthur, 2027-01-01. Field detail: [skill-only packs](../reference/skill-only-packs.md).
**Builds on:** [ADR-039](039-run-portable-bundles.md), the `farmrun` v1 format and import modes, Amendment 1 (retained bundles), Amendment 4 (episodes), Amendment 10 (run traces).
**Amends:** the import rules for skill-only bundles only. Every other bundle imports as before.
**Numbering:** Amendment 13 is [archive expiry](039-amendment-13-archive-expiry.md).

## Context

An engineer can run a Farmslot skill in a plain checkout with no gateway. The skill leaves a
task directory under `temp/tasks/` with the same files a dispatched run has
([task directory contract](../reference/task-directory-contract.md)), but no run record.
`farmslot runs export` starts from a run record, so this work cannot reach a gateway today.

## Decision

Add one offline command that builds a run record from a finished task directory and writes a
standard `.farmrun` file. The existing `farmslot runs import` loads it. The bundle stays
`version: 1`, and every new field is optional.

### 1. Pack command

```bash
farmslot runs pack-task <task-dir> [-o <out.farmrun>] [--transcript <path>] \
  [--project <name>] [--repo <owner/repo>]
farmslot runs import task.farmrun --gateway local
```

- Packing makes no gateway or network call. It needs `tar` and `zstd`, as export does.
- `-o` defaults to `<task-dir-name>.farmrun` in the current directory.
- `--project` and `--repo` override `project` and `repo` from `inputs/handoff.json`. Packing
  refuses when neither source gives a project. A missing repo is recorded as missing data.
- `TASK.md`, `CHECKLIST.md`, `SIGNAL.json` and `inputs/handoff.json` are required. Packing refuses
  a missing or malformed one, and any optional file below that exists but does not parse.
- `SIGNAL.json` must hold a terminal status. A `running` task is refused with the
  `mark complete` or `mark blocked` command that ends it.
- A handoff with `surface: "farmslot"` is refused. That task already has a run, so the operator
  uses `farmslot runs export`.

The command builds everything in a private temporary directory. It writes the archive beside the
output path and renames it last, so a refusal leaves no output file.

### 2. Field mapping

The packer builds the `Run` field by field. It never copies an unknown input field into it.

| Source                                                                       | `Run` or bundle field                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `handoff.attemptId`                                                          | `id`: a UUID derived from `sha256("skill-only:" + attemptId)`. `familyId` is the same value.                                                                                                                                  |
| `handoff.project`, `flow`, `startedAt`                                       | `project`, `flowType`, `createdAt` and `startedAt`. A flow outside `FLOW_TYPES` is refused.                                                                                                                                   |
| `handoff.task`                                                               | `ticketOrPr` (`ticket`, else `title`), `summary` (`title`), and `ticketData`: `source: "manual"`, `title`, `acceptanceCriteria` (empty when absent), and empty `affectedArea`, `stepsToReproduce`, `screenshots` and `labels` |
| `TASK.md`                                                                    | `ticketData.description`, from its `## Description` section, else an empty string                                                                                                                                             |
| `SIGNAL.json` status                                                         | `status`: `complete` and `done` become `done`; `failed` and `blocked` become `failed`, with `error` from `reason`                                                                                                             |
| `SIGNAL.json` other fields                                                   | `metrics.outcome`, `metrics.disposition` (`blocked` for a blocked task), `metrics.terminalEvidence`, `metrics.checklistTiming`, `prNumber`                                                                                    |
| `SIGNAL.json` timestamp                                                      | `updatedAt`, `completedAt` and `output.capturedAt`                                                                                                                                                                            |
| `artifacts/acceptance-status.json`                                           | `completionAcceptance`                                                                                                                                                                                                        |
| `artifacts/live-cost.json`                                                   | `metrics.runner`, `metrics.model`, `metrics.costEstimate` and the `metrics.session*` token counts. Without the file, `runner` and `model` are `null`.                                                                         |
| `artifacts/pr-description.md`                                                | `output.reportPath`, unless `SIGNAL.json` names another existing report in `evidence.reportPath`                                                                                                                              |
| `artifacts/recipe-runs/`, `review.html`, `learnings.md` and other task files | `output.artifactManifest`, with `output.manifestDigest` computed over it by `outputManifestDigest` and `output.workerFinished: true`                                                                                          |
| Git branch, base and head                                                    | `branch` (`null` when unknown), `startRef` with `requestedRef` and `resolvedSha` both set to the base (`null` without one), and `finalHead`                                                                                   |
| Fixed values                                                                 | `lane: "production"`, `slotId: null`, `taskFile: null`, `steps: []`, `decisions: []`, `metrics.nudgeCount: 0`                                                                                                                 |

Missing optional files go in the run entry's existing `missingData` list. Nothing is guessed.

**Git values.** Task files do not record a base commit, so the packer reads the checkout that
holds the task directory. `headSha` is `HEAD`, and `baseSha` is the merge base of `HEAD` and the
local `refs/remotes/origin/HEAD`. It never fetches. Two checks stop it from recording the wrong work:

- if `HEAD` was committed after the `SIGNAL.json` timestamp, the checkout has moved on. Branch,
  base and head stay unset, with `git-moved` in `missingData`. Checking out the task's commit and
  packing again fixes it; and
- if the checkout has uncommitted changes outside `temp/tasks/`, `headSha` stays unset, with
  `git-dirty` in `missingData`. The base is kept.

**Paths.** The task tree goes under `tasks/<taskKey>/`, where `taskKey` is the run id. The
entry leaves `taskRelativePath` unset, so import cannot create a project directory. For this
origin, import restores to `.sandbox/imported/tasks/<imported run id>/` instead of using `taskKey`.
Otherwise a changed task would overwrite the files of its earlier import.
`manifest.source.farmslotRoot` is a required string, so it holds the literal `skill-only` instead
of a laptop path. The task's `mark` file and other root-level launchers are left out. Symbolic
links are refused, because the current copy helper follows them out of the task directory.
Result packages and experiment manifests are left out too.

### 3. Origin and benchmark boundary

One additive type records where the work came from:

```ts
interface SkillOnlyOrigin {
  kind: 'skill-only';
  attemptId: string;
  repo: string | null;
  baseSha: string | null;
  headSha: string | null;
}
```

It is stored as `origin` on `RunBundleRunEntry`. Import copies it to
`Run.importProvenance.origin`. `Run.origin` already names a native session (ADR-080) and is not
reused. Export deletes `importProvenance` today, so it must copy `origin` back to the run entry.
Otherwise, exporting an imported run would erase its origin. No command clears it, and replay keeps it.

A skill-only run never counts on a blind benchmark scoreboard. Nobody controlled what its worker
could read. One helper, `isSkillOnlyRun(run)`, applies the rule in these places:

- `trialComparisonEligibility` returns `status: "invalid"` with the reason
  `Skill-only run: produced outside a blind trial.` before it checks anything else;
- `eval.experiment.create` refuses a `prior-run` source that names a skill-only run, and skips
  skill-only siblings when it looks through a family for a reference diff or artifacts. Reference
  packages count as eligible by default, so either path would bypass the first rule; and
- `readEvalBench` looks up each trial's `runId` in the live and archived runs before it builds
  rollups, and refuses a skill-only one. An id this gateway does not know loads as it does today,
  because those records often name runs from another gateway. Packing never writes a
  `bench-trial/1` record.

An older gateway ignores `origin`. Its runs still have no blind trial record, which
`blindTrialEligibility` already reports as `invalid`.

What an imported run can do:

- **Evidence.** Command Center opens its task files, recipe runs and review page from the
  retained bundle. Run list and run detail show a `Skill-only` badge. Acceptance verdicts appear
  as the skill reported them, and the gateway does not claim to have verified them.
- **Eval cases.** `farmslot eval dataset add-case --dataset <id> --run <runId>` builds a case for
  the existing `eval.dataset.case.upsert` method. The source is `git-ref` with `repository`,
  `baseSha`, `headSha`, and `ref` set to the head or else the base. `problemStatement` is the title,
  description and acceptance criteria. The command refuses a run without a repo or full base
  commit, and accepts only `dev` and `fix-bug` runs. The case is stored as a seed and cannot start a
  trial yet: a blind trial needs a reference diff, and `git-ref` sources have none today. Once
  the PR merges, `add-case --pr` makes a case that can start. Its trials follow the existing
  eligibility rules.
- **Episodes.** A gateway import captures the run's episode at once. An import without `--gateway`
  or `--url` has no gateway to do that, and the hourly pass skips runs that ended before its
  watermark. So the pass also lists the episode directory once and captures every loaded
  skill-only run that has no file. After that, `farmslot runs episodes recapture` works as it does
  for any run. `labels.task` gains `origin`.
- **Traces.** `farmslot runs traces export` includes the run like any other. It has a transcript
  only when the engineer passed `--transcript`. A project with `traces.enabled: false` is skipped.

### 4. Scrubbing and transcripts

Scrubbing always runs, before the archive is written, and has no off switch:

1. Refuse any JSON or JSONL input that repeats a key inside one object. Parsing keeps only the last
   value, so a later check would miss the others.
2. Replace the task directory with `<task>` and the checkout root with `<repo>` in text files and
   run fields.
3. Apply the `credential-scrub.ts` rules: `scrubRecordText` for JSON and JSONL, and the
   `redactCommandCredentials` function beneath it for all other text. The CLI cannot import gateway
   code, so `scrubRecordText` moves to `@farmslot/trace-scrubber`, and both callers use it there.
4. Apply `TraceScrubber` to every text file with this host's known secrets, usernames, home
   paths and machine names.
5. Scan the result again with both rule sets and the redaction markers removed. Any remaining match
   of `redactCommandCredentials` or `EVIDENCE_REFUSING_RULES` refuses the pack.
6. Hash the scrubbed files into `manifest.entries` and `output.artifactManifest`.

File names get the same rules before they reach an archive path, `missingData` or an error. A
name holding a credential refuses the pack, and so do two names that become equal after
scrubbing. Errors name the rule and the scrubbed path, never the value.

The validated repo name and commit SHAs are written after step 4, so a username rule cannot
change them. Files the existing copy rules skip by name are listed in `missingData`. So are
binary files that are not media. Images and video are copied without a scan, and the command
prints how many. The engineer must look at them before sharing the file.

Scrubbing changes bytes, so a digest the skill wrote inside its own manifests may no longer match.
The packer lists each changed file as `scrubbed:<path>` and does not rewrite those inner digests.

**Transcripts** are opt-in. `--transcript <path>` reads that one file. The command never searches
`$HOME` or a runner's session directory, and never suggests a path. It identifies Claude, Codex or
Pi from the structured session records, and refuses an unknown format, an invalid JSONL line or a
file over the existing 32 MiB archive limit. Amendment 10 keeps these three runners in native
JSONL, so normalizing means adding the runner, session id and digest. The records are not converted.

The scrubbed file goes to `transcripts/<taskKey>/<sessionKey>.jsonl`, outside the task tree, and the
run entry lists it in `transcripts: [{ path, runner, sessionKey }]`. Import still strips every
archive ref found in a run record. For a listed and hash-checked transcript, it writes
`session-archives/<runId>/<contextId>/<sessionKey>/transcript.jsonl` and builds a new ref, with no
`originalPath`, on one primary agent context.

### 5. Import and dedupe

| Mode             | Skill-only bundle                                                           |
| ---------------- | --------------------------------------------------------------------------- |
| `seed` (default) | Writable copy with a new run id                                             |
| `--read-only`    | `readOnly: true`, with a `ref-` id                                          |
| `--keep-ids`     | Refused. No gateway ever owned the source id, so there is nothing to mirror |

Today every import makes a random run id, so importing twice makes two runs. Skill-only bundles
use fixed ids instead:

- `bundleId` is a UUID derived from the SHA-256 of the sorted entry paths and hashes plus the
  canonical JSON of the run entry, `origin` included. Changing only `--repo` therefore changes it.
  Pack time appears only in `exportedAt`, which is not hashed, so packing an unchanged task in an
  unchanged checkout gives the same `bundleId`;
- the imported run id is derived from `bundleId`, `originalRunId` and the mode, in the two id
  shapes `assertSafeRunId` already accepts; and
- import takes an exclusive lock named by `bundleId` and holds it until the run record is saved.
  Under the lock, and before it writes anything, it looks for both ids in the live and archived run
  records. If either exists, it returns that run in `importedRunIds` and `existingRunIds` and
  changes nothing. To switch modes, delete the run and import again.

A task that changed after the first pack has a new `bundleId` and imports as a separate run. Eval
cases need no new rule: the dataset store already matches them on project, profile, source
and objective.

The restored directory is outside the task roots that run retention archives, so it stays until
an operator deletes it. Evidence is read from the retained bundle, under that store's existing rules.

### 6. MVP implementation

| Step | Change                                                                                  | Files                                                                                                                                                                                                                                    |
| ---- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `SkillOnlyOrigin`, entry `origin` and `transcripts`, `existingRunIds`, `isSkillOnlyRun` | `packages/protocol/src/contracts/run-bundles.ts`, `packages/protocol/src/runs/portable-bundle.ts`                                                                                                                                        |
| 2    | Move `scrubRecordText`; the gateway scrub keeps its behavior                            | `packages/trace-scrubber/src/`, `services/gateway/src/runs/credential-scrub.ts`                                                                                                                                                          |
| 3    | Task reader, field mapping, staging, scrub and refusal                                  | `packages/run-bundle/src/pack-task.ts`                                                                                                                                                                                                   |
| 4    | Origin stamp, fixed ids, dedupe, transcript restore; origin kept on export              | `packages/run-bundle/src/import.ts`, `packages/run-bundle/src/export.ts`                                                                                                                                                                 |
| 5    | `runs pack-task` and `eval dataset add-case --run`                                      | `packages/cli/src/commands/runs.ts`, `packages/cli/src/commands/eval-dataset.ts`                                                                                                                                                         |
| 6    | Eligibility rules, episode capture, `labels.task.origin`                                | `services/gateway/src/evals/`, `services/gateway/src/methods/eval/source-resolution.ts`, `services/gateway/src/methods/run-bundle.ts`, `services/gateway/src/run-completion/run-episode.ts`, `services/gateway/src/run-traces/labels.ts` |
| 7    | `Skill-only` badge in run list and run detail                                           | `apps/command-center/ui/src/components/runs/`                                                                                                                                                                                            |

The scrubber reaches `packages/run-bundle` as a function argument from the CLI, so the
package gains no dependency. Steps 1 to 6 ship before step 7. The implementation PR also moves
field detail to `docs/reference/` and adds a changelog fragment per workspace.

**Canary.** Use a real finished `temp/tasks/` directory and a sandbox gateway, with no mocks:

1. Pack it twice and compare `bundleId`. Search the unpacked archive for the username and home path.
2. Import it twice with `--url`, then run a seed and a `--read-only` import of a second pack at the
   same time. Expect one run and one episode per pack. Change the task, pack and import again, and
   check that the first import's files did not change.
3. Open the run in Command Center over CDP. Check the badge, the review page and one recipe run.
4. Run `add-case --run` twice and expect one case. Create a `prior-run` experiment from the
   run and expect a refusal.
5. Export the imported run, import that file into a second sandbox, and check that `origin` survived.
6. Pack again with `--transcript`, import, and find the transcript in a `runs traces export`.
7. Put fake tokens in a copied Markdown file and JSON file, and check that neither reaches the
   archive. Then break `SIGNAL.json`, add a symbolic link, repeat a JSON key and put a token in a file
   name, one at a time. Each must refuse and leave no file.

**Non-goals.** No live sync or upload, no scan of `$HOME`, no batch packing, no packing of
unfinished tasks, no generated diff, no image or video redaction, no Companion import or badge, and no way
to make a skill-only run eligible later.

## Rationale and consequences

Building a normal run record keeps one archive format, one importer and one evidence view. The
cost is a small set of origin checks that every new scoreboard must also call.

Fixed ids make dedupe a file lookup instead of a scan over run history. They also mean a
changed task cannot update its earlier import.

The boundary is permanent because the missing facts cannot be recovered. A skill-only run can
show what an engineer's agent did and supply a case for a later trial. It cannot prove that the
agent worked without seeing the answer.

## Public surface

- `farmslot runs pack-task <task-dir>` with `-o`, `--transcript`, `--project` and `--repo`.
- `farmslot eval dataset add-case --run <runId>`.
- Optional `origin` and `transcripts` on `RunBundleRunEntry`, `origin` on `RunImportProvenance`,
  `existingRunIds` on `RunBundleImportResult`, and `labels.task.origin` in episodes.
- No new RPC, bundle version or import mode.
