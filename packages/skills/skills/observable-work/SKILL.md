---
name: observable-work
description: Report what you are working on as one small local file that any person or tool can read, ask a decision in it, and link proof to it
compatibility: Claude, Codex, Cursor, Pi, and Markdown skill runners with shell access
metadata:
  package: '@farmslot/skills'
allowed-tools: Bash(farmslot:*)
---

# Observable Work

One attempt at some work is one `work.json`, kept outside the checkout. You own it. No gateway, network or login is needed.

Units live in one root per Git worktree, outside the checkout. To use another, pass `--root <absolute-dir>` on every call or set `OBSERVABLE_WORK_ROOT` once (for example a fresh directory per CI job). Outside a Git worktree one of them is required. Farmslot sets the variable in each chat session it starts, so chats that share a checkout keep their units apart.

## Turn 1

Every write prints the next command with the right `<id>` and `<seq>`. Pass the `seq` you last read.

```bash
farmslot work init --title "Fix the login redirect" --step "Reproduce it" --step "Write the fix" --step "Run the tests"
farmslot work step <id> --if-seq 1 --step 1 --status done --next 2
farmslot work put <id> --if-seq 2 --ask "Keep the old cookies?" --choice keep="Keep them" --choice drop="Drop them"
farmslot work wait <id> --timeout 600                  # blocks until ask.reply; exit 6 on timeout
farmslot work resolve <id> --if-seq 4 accept running   # or: reject, withdraw
farmslot work prove <id> --if-seq 5 -- yarn test       # runs it and links the evidence as proof
farmslot work put <id> --if-seq 6 --state done         # or failed, cancelled
farmslot work verify <id> --require-pass
```

Named steps show people a live checklist. `init` starts the first one. `--step <n>` counts from 1, `--status` is `pending`, `in_progress`, `done`, `skipped` or `failed`, and `--next <n>` starts another step in the same write. The counts follow from the steps, so never pass `--done`, `--total` or `--current` as well. Name at most 20. For longer or unnamed plans, count instead:

```bash
farmslot work init --title "Migrate the fixtures" --total 64
farmslot work step <id> --if-seq 1 --done 1 --current "Billing fixtures"
```

Say what a step did as you close it. People open the step to read it:

```bash
farmslot work step <id> --if-seq <seq> --step 1 --status done --next 2 \
  --note "The cookie path is wrong" --evidence "curl shows two redirects" --file src/redirect.ts
```

Repeat `--evidence` (up to 8) and `--file` (up to 20). The start and finish times are stamped for you, and answered questions stay in the unit's log.

To change the list itself, send all of it: `echo '{"steps":[{"id":"s1","title":"Reproduce it","status":"done"}]}' | farmslot work put <id> --if-seq <seq> --stdin`.

A person or another agent answers with the `replyCommand` that `--ask` printed, like `farmslot work reply <id> --if-seq 3 keep`. Never answer your own question. The first reply wins. Until you close the question, every other write is refused.

Inside a Farmslot run, keep using `mark`. `farmslot work reconcile --task-dir <dir>` (default: `FARMSLOT_TASK_DIR`) projects `SIGNAL.json` and its checklist into a unit. It is safe to repeat; never write that unit yourself.

## Wait

`wait` watches the unit and writes nothing. By default it returns when the open question has a reply (`outcome: replied`) or was closed. `--until <state>` waits for a state and `--since-seq <n>` for any later revision; given both, both must hold. A unit that ends in another final state exits 3. `--timeout <seconds>` exits 6 with a `WORK_TIMEOUT` envelope. Run the same command again to keep waiting.

## Prove

`prove` runs the command after `--` in the current worktree, without a shell. It keeps the exit code, the combined output (up to 8 MiB) and each `--attach <path>` file as content-addressed blobs in `<root>/<id>/evidence/`. Then it sets `proof` under the owner lock, and only if `--if-seq` still matches. Output goes to stderr as it runs. Exit 1 means the command failed. The failing evidence is still linked.

The run result is the CLI's own record (`outcomeSource: cli-command-capture`), not an external verifier. `verify` checks it against the repo and HEAD of the checkout you run it in. Commit before you prove. A run that starts on, or leaves behind, uncommitted tracked changes never verifies as a pass. The command line is kept in the local evidence, so keep tokens out of it.

```bash
farmslot work prove 3f2a…c9 --if-seq 5 --attach coverage/summary.json -- yarn test
# The command passed; its evidence is sha256:1b66…
farmslot work verify 3f2a…c9 --require-pass && echo "verified, passed"
```

Add what the run stands for. `--check <name>` records the result under that name and keeps earlier checks of the same commit. `--break-paths 3/3` says how many deliberate breaks the checks caught, and `--review-verdict approved` what a review said. These are your reports: people see them apart from what the node verified. A new commit makes the proof stale, so prove again after you commit.

`verify --store <dir> --run-result <file>` reads evidence and a run result from somewhere else, such as an external runner's (`outcomeSource: external-run-result`).

## Check and link

```bash
farmslot work check <id>            # validate a unit under the root
farmslot work check ./work.json     # or any snapshot file
farmslot work put <id> --if-seq <seq> --review owner/repo#12 --revision <sha> --checks passing
```

`--revision` and `--checks` need `--review`, and `--proof` needs `--proof-format`. `verify` reports and exits 0 whatever it finds. Add `--require-pass` to exit 1 unless `verifiedPass` is true, as in `farmslot work verify ... --require-pass && ship`.

## Rules

- Write on real changes only. A heartbeat is refused.
- Leave `--cost` out when you do not know the spend. Absent is not zero.
- `done`, `failed` and `cancelled` are final. Start a new unit to reopen work.
- Keep prompts, tokens and private paths out of every field.
- **Telemetry never writes `work.json`.** A live process is not progress. Only you know whether a step finished, so hooks and watchers may display next to the file but not change it.
- **The three proof checks stay separate.** Matching bytes show the evidence is intact, not that it is for this commit or that the run passed. Claim a verified pass only when `verifiedPass` is true.

| Exit | Meaning              | Do                                                        |
| ---- | -------------------- | --------------------------------------------------------- |
| 1    | Pass not verified    | Read the reasons. Do not claim a pass.                    |
| 2    | Invalid input        | Fill in each `<...>` of the command it prints and run it. |
| 3    | Conflict or refused  | Read the unit, then decide. Do not just raise the `seq`.  |
| 4    | Another writer holds | Run the same command again.                               |
| 5    | I/O failure          | If `commitUnknown`, read the unit before you write again. |
| 6    | `wait` timed out     | Nothing changed. Wait again or read the unit.             |

## Drop-in for AGENTS.md

```markdown
## Observable work

- Start each task with `farmslot work init --title "<task>" --step "<first>" --step "<second>"`, at most 20 steps. For more, count them with `--total <steps>`.
- In a long-running session, open a new `farmslot work init` for each new multi-step task, and skip `farmslot work` on quick Q&A turns.
- After each step run the `step` command the last write printed.
- For a decision, use `work put --ask` with `--choice key=label`, then `work wait <id>`.
- Prove with `work prove <id> --if-seq <seq> -- <test command>` after you commit.
- On exit 3, read the unit again before writing.
- Finish with `--state done`, `failed` or `cancelled`. Say "verified" only when `work verify` does.
- Report to the session that started you with `farmslot chat send --parent --queue --message-file -`, never with a runner-local `SendMessage`.
```
