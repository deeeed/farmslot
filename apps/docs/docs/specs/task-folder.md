---
title: Task folder
description: What an agent receives, what it leaves behind, and how it says it is done.
---

# Task folder

Each task is one folder. It has the same shape whether Farmslot started the agent or you did.

## Smallest example

```text
my-task/
  TASK.md         the request and its acceptance criteria
  CHECKLIST.md    the steps to follow
  inputs/         frozen context for the run
  artifacts/      reports, recipes and evidence
  mark            reports progress
  SIGNAL.json     current status, written by mark
```

## Who writes, who reads

Farmslot or a skill creates the folder. The agent works through the checklist and fills `artifacts/`. The gateway, a reviewer or your own script reads the result.

The folder works without a gateway, so an agent in a plain terminal can use it too.

## Say when it is done

The agent reports its status with `mark`.

```bash
./mark start
./mark 1
./mark blocked --reason "The test account is locked"
./mark complete --mark-last
```

`mark` writes `SIGNAL.json`, and agents never edit it by hand. In a Farmslot run, the gateway acts on that status. Done sends the run to its next step. Blocked stops it and asks you.

No task folder? Use [Observable Work](./observable-work.md) to show progress from any agent.

## Full specs

- [Task folder contract](../reference/task-directory-contract.md) covers the files.
- [Worker signal protocol](../reference/worker-signal-protocol.md) covers `SIGNAL.json`.
- [Finish a worker run](../reference/worker-run-finish.md) is the short checklist for agents.
