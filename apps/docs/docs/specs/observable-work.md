---
title: Observable Work
description: Report any agent's progress, questions and proof in one small JSON file.
---

# Observable Work

One attempt at some work is one `work.json` file. Any tool can write it, and any reader can show it. No gateway, network or login is needed.

:::note Draft

The format is version 1 and already in use. The spec text is still a final draft.

:::

Command Center reads that file and shows each step beside the chat.

<img class="product-image" src="/img/demos/work.png" alt="An agent's chat with its three work steps beside it, the second one in progress" />

_Demo project with scripted agents._

## Try it

```bash
farmslot work init --title "Fix the login redirect" --step "Reproduce it" --step "Write the fix"
```

The command creates this file and prints the next command to run.

```json
{
  "v": 1,
  "id": "3f2a9c0d4e5b6a7f8091a2b3c4d5e6f7",
  "producer": "local.agent-cli",
  "title": "Fix the login redirect",
  "state": "running",
  "seq": 1,
  "at": 1798340400000,
  "plan": { "total": 2, "done": 0, "current": "Reproduce it" },
  "steps": [
    {
      "id": "s1",
      "title": "Reproduce it",
      "status": "in_progress",
      "startedAt": "2026-12-27T03:00:00.000Z"
    },
    { "id": "s2", "title": "Write the fix", "status": "pending" }
  ],
  "progressAt": 1798340400000
}
```

Only the first seven fields are required.

## Who writes, who reads

- **One owner writes.** Each write adds 1 to `seq`. A writer with an old `seq` is refused.
- **Anyone can read.** Readers never guess a state that the file does not report.
- **A reply answers a question.** The owner can ask one with fixed choices. The first reply wins.

The file only reports work. Farmslot runs move forward on the [task folder](./task-folder.md) status instead. This file never grants permission to run, approve or publish anything.

[Read the full spec](https://github.com/deeeed/farmslot/blob/main/docs/specs/observable-work-v1.md)
