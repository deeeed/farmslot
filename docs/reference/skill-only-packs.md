# Skill-only packs

Field reference for [ADR-039 Amendment 14](../adr/039-amendment-14-skill-only-pack.md).

A skill that runs in a plain checkout leaves a task directory under `temp/tasks/`, but no run.
`farmslot runs pack-task` turns that finished directory into a `.farmrun` file that any gateway
imports. Packing is offline and always scrubs.

```bash
farmslot runs pack-task temp/tasks/dev/my-task -o task.farmrun
farmslot runs import task.farmrun
```

## Inputs

| File                               | Needed | Read for                                                                            |
| ---------------------------------- | ------ | ----------------------------------------------------------------------------------- |
| `TASK.md`                          | yes    | The text of its `## Description` section                                            |
| `CHECKLIST.md`                     | yes    | Packed as it is                                                                     |
| `SIGNAL.json`                      | yes    | Status, reason, timestamp, outcome, disposition, evidence, checklist times, PR      |
| `inputs/handoff.json`              | yes    | Attempt id, project, repository, flow, start time, title, ticket, criteria          |
| `artifacts/acceptance-status.json` | no     | The acceptance verdicts, as the skill reported them                                 |
| `artifacts/live-cost.json`         | no     | Runner, model, cost and tokens                                                      |
| `artifacts/pr-description.md`      | no     | The report, unless `SIGNAL.json` names another packed file in `evidence.reportPath` |
| `artifacts/recipe-runs/`           | no     | Recipe runs                                                                         |
| `artifacts/review.html`            | no     | Review page                                                                         |
| `artifacts/learnings.md`           | no     | Packed as it is                                                                     |

An optional file that exists but does not parse stops the pack.

`live-cost.json` is one JSON object. Every field is optional: `runner`, `model`, `costUsd`,
`turns`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` and `totalTokens`.
Numbers must be zero or more.

A known field that holds the wrong kind of value stops the pack, here and in `SIGNAL.json`.

## Missing data

The run entry's `missingData` list says what the pack lacks. Nothing is guessed.

| Entry                                 | Meaning                                                                     |
| ------------------------------------- | --------------------------------------------------------------------------- |
| `missing:<path>`                      | An optional file from the table above does not exist                        |
| `repo`                                | Neither the handoff nor `--repo` names a repository                         |
| `git-unavailable`                     | The task directory is not in a Git checkout with a commit                   |
| `git-moved`                           | `HEAD` was committed after the task ended, so no commit is recorded         |
| `git-base`                            | No merge base with the local `origin/HEAD`                                  |
| `git-dirty`                           | Uncommitted changes outside `temp/tasks/`, so no head commit is recorded    |
| `scrubbed:<path>`                     | The scrub changed this file, so a digest elsewhere may not match it         |
| `binary:<path>`                       | A binary file that is not an image, video or audio; not packed              |
| `skipped:<path>`, `not-packed:<path>` | Left out by name: environment and key files, build folders, result packages |

## Origin

The run entry's `origin` has `kind: "skill-only"`, `attemptId`, `repo`, `baseSha` and `headSha`.
Import copies it to `importProvenance.origin`, and export copies it back. A run with this origin:

- never counts in an eval comparison or benchmark, because nobody controlled what its worker read;
- cannot be the `prior-run` source of an eval experiment; and
- can still supply an eval case: `farmslot eval dataset add-case --dataset <id> --run <runId>`.

## Import

Importing one pack twice returns the first run in `existingRunIds` and changes nothing. That holds
between the writable and `--read-only` modes too: delete the run to import it the other way.
An import that stopped before its images and video were stored is finished by the next one.
`--keep-ids` is refused. A task that changed after its first pack imports as a separate run.

Task files go to `.sandbox/imported/tasks/<run id>/`. They stay until an operator deletes them.

## External review outputs

`--review-dir <path>` attaches allowlisted blind review outputs (`feedback.md`, `result.json`,
`REVIEW.md`) from an external review directory under `artifacts/review/` in the packed task tree.
Unlisted files in `--review-dir` are ignored. Symbolic links, non-regular files, binary content,
malformed `result.json`, and empty review directories (none of the three allowlisted files present)
stop the pack. Attached files pass the same path-replacement (`<review>`) and secret scrubbing rules
as every other text file.

## Transcripts

`--transcript <path>` adds one Claude, Codex, Pi, Antigravity (`transcript.jsonl` /
`transcript_full.jsonl` or `stream.jsonl`) or Grok (`chat_history.jsonl`, `updates.jsonl`, or
`events.jsonl`) session file of at most 32 MiB. The command never looks for one. It is stored at
`transcripts/<task key>/<session id>.jsonl`, and import puts it in the gateway's session archive,
where `farmslot runs traces export` finds it.

For Grok, all three session JSONL files pack and restore into the gateway session archive, but
`farmslot runs traces export` converts Grok transcripts through the chat-history reader. Pass
`chat_history.jsonl` when you want message turns exported in traces (`updates.jsonl` and
`events.jsonl` archive as raw logs and export only a session header).

## Before sharing a pack

Images, video and audio are copied without a scan. The command prints how many; look at them first.
