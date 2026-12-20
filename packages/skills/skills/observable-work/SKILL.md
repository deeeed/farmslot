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

Units live in one root per Git worktree. To use another, pass `--root <absolute-dir>` on every call or set `OBSERVABLE_WORK_ROOT` once. Outside a Git worktree one of them is required.

## Turn 1

Every write prints the next command with the right `<id>` and `<seq>`. Pass the `seq` you last read.

```bash
farmslot work init --title "Fix the login redirect" --total 4
farmslot work step <id> --if-seq 1 --done 1 --current "Write the fix"
farmslot work put <id> --if-seq 2 --ask "Keep the old cookies?" --choice keep="Keep them" --choice drop="Drop them"
farmslot work read <id>                                # wait here for ask.reply
farmslot work resolve <id> --if-seq 4 accept running   # or: reject, withdraw
farmslot work put <id> --if-seq 5 --proof sha256:<hex> --proof-format <name>
farmslot work put <id> --if-seq 6 --state done         # or failed, cancelled
farmslot work verify <id> --store <dir> --repo <owner/name> --head <sha> --run-result <file> --require-pass
```

A person or another agent answers with the `replyCommand` that `--ask` printed, like `farmslot work reply <id> --if-seq 3 keep`. Never answer your own question. The first reply wins. Until you close the question, every other write is refused.

Inside a Farmslot run, keep using `mark`. `farmslot work reconcile --task-dir <dir>` (default: `FARMSLOT_TASK_DIR`) projects `SIGNAL.json` and its checklist into a unit. It is safe to repeat; never write that unit yourself.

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

## Drop-in for AGENTS.md

```markdown
## Observable work

- Start each task with `farmslot work init --title "<task>" --total <steps>`.
- After each step run the `step` command the last write printed.
- For a decision, use `work put --ask` with `--choice key=label`, then wait for `ask.reply`.
- On exit 3, read the unit again before writing.
- Finish with `--state done`, `failed` or `cancelled`. Say "verified" only when `work verify` does.
```
