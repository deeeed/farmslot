---
title: Backlog and dispatch queue
description: Turn an idea into a task an agent can finish, and start it when a slot is free.
---

# Backlog and dispatch queue

An idea becomes work in three steps. You refine it, mark it ready, and a free [slot](../concepts/mental-model.mdx#layer-1-where-work-runs) picks it up.

<img class="product-image" src="/img/demos/plan-lanes.png" alt="A plan with five steps, showing which one runs and which ones wait" />

_Demo project with scripted agents._

## Ideas

Write a rough idea in **Plan → Ideas**, or import an issue. An idea never starts an agent.

## Backlog

A backlog item is a task with acceptance criteria. Before you mark it ready, check three things.

1. Could an agent tell when it is done? If not, [rewrite the criterion](../concepts/engineers-job.md).
2. Can it reach the screen or data it needs?
3. Is it one change, or several?

An agent can help you refine the item. You decide when it is ready.

## Queue

Ready items wait for a slot that fits. You can pick the runner, model, slot and priority, or leave them to the defaults.

Tasks that depend on each other belong in a [work graph](../guides/roadmap-to-work-graph.md).
