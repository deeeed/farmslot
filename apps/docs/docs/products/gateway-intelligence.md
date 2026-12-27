---
title: Gateway Intelligence
description: What the gateway watches for you, what it may suggest, and what stays your decision.
---

# Gateway Intelligence

The gateway watches every run, so you do not have to. When something needs a decision, it tells you and suggests a next step.

<img class="product-image" src="/img/demos/copilot.png" alt="Co-Pilot answering that one approval and one finished run need the operator" />

_Demo project with scripted agents._

## What it does

| Job       | Example                                                                |
| --------- | ---------------------------------------------------------------------- |
| Monitor   | Notice a worker that stopped making progress                           |
| Nudge     | Send that worker a message, and record it on the run                   |
| Summarize | Turn a finished run into a short brief                                 |
| Review    | Point at a claim with weak evidence                                    |
| Recover   | Offer a fix for a failure it recognizes                                |
| Improve   | Propose a change to a prompt, template or recipe after a retrospective |

[Co-Pilot](./chat-and-lanes.md#co-pilot) is where you ask it questions.

## What stays yours

It suggests and records. Approve, publish, merge and release gates stay closed until they are met. Each suggestion names the evidence behind it.

[How it works inside](../architecture/gateway-intelligence.md) covers the implementation.
