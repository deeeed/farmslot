---
title: Plan ordered work
description: Split a feature into steps, connect the ones that depend on each other, and let the gateway start each one in turn.
---

# Plan ordered work

Use a work graph when one task must wait for another. The gateway starts each step when the steps before it are done.

This plan adds a color for each speaker to an audio player. The Android check and the docs wait for the code. The release waits for both.

<img class="product-image" src="/img/demos/plan-map.png" alt="A dependency map where one step unlocks two others, and both unlock a release" />

_Demo project with scripted agents._

## Build a plan

1. Open **Plan** and choose **New plan**.
2. Add one step per task. Each step is a backlog item with its own acceptance criteria.
3. Link the steps that depend on each other.
4. Mark the first step ready.

You can also ask an agent to draft the plan, then correct it.

## Choose what unlocks a step

A link can wait for the earlier task to finish, for its pull request to open, or for that pull request to merge. Use merge when the next step needs the code on your main branch.

A step can also wait for something outside Farmslot, such as an issue, a package release or a decision.

## Three views of one plan

| View         | It answers                     |
| ------------ | ------------------------------ |
| **Overview** | What is done and what is next? |
| **Lanes**    | Which slot runs which step?    |
| **Map**      | What is this step waiting for? |

<img class="product-image" src="/img/demos/plan-lanes.png" alt="The same plan by lane, with the step that runs and the steps that wait" />

Select a step to see its spec, its latest run, and its runner, model and priority. You can change those until the step starts.

## Do you need a plan?

Independent tasks can go straight to the [backlog](../products/backlog-dispatch.md). Add a plan when order matters.
