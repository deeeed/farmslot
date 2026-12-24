---
title: What is Farmslot?
---

# What is Farmslot?

Farmslot runs coding agents on your own machines and makes them prove their work. Each agent gets an isolated checkout. You see what it does while it works, and you approve the result before it publishes.

New here? Read [the mental model](./concepts/mental-model.mdx). It explains the whole system with six pictures.

> Why the name? I know. It stuck because it means farming out agent work across many isolated slots. Naming is harder than scheduling the agents.

:::caution Active development

Farmslot changes every day. Expect rough edges and changing APIs. Run `farmslot update` often.

:::

## The core problem

Agents write code faster than you can check it. A diff can look right while the app is broken, and "I tested it" is only a sentence.

So Farmslot changes what you review. You get the running app on video, the assertions that passed, a second agent's findings, and a gate that stays closed until you decide.

## What you get

**Runs with proof.** A run takes one task from a clean checkout to a pull request. The agent writes a [recipe](./concepts/recipe-evidence-loop.md), Farmslot runs it, and you review the evidence. [How a run works](./concepts/operating-loop.md) covers every step.

**Native Chat.** Talk to Claude, Codex, Cursor, or Pi in one place, and to Gemini models through Antigravity. Each runner keeps its own login and tools.

**Drops.** Agents publish pages, notes, and images to a link that stays the same across versions. You open it on your desktop or your phone.

**Work graphs.** Split a large change into tasks with dependencies. The gateway starts each task when the ones before it allow it. See [Roadmap to work graph](./guides/roadmap-to-work-graph.md).

**Evals.** Give the same task to different models, prompts, or runners and compare the results. Save good tasks in a dataset and run them again.

**Command Center.** Watch runs, review evidence, and approve from a browser or the Mac app. See [Command Center](./products/command-center.md).

**Companion.** Approve, chat, and check on a run from your phone. See [Mobile Companion](./products/mobile-companion.md).

## The operating loop

You describe the change. An agent makes it and proves it. A separate session reviews it. You decide, and the gateway publishes and watches CI.

You can adopt this in pieces. A single recipe is useful before you install a gateway, and the [adoption path](./guides/adoption-path.md) starts there.

## Reference integrations

Your project keeps its own commands, fixtures, and recipes. Farmslot reads them from a project pack. Two public projects show how that looks.

- [AudioLab](https://github.com/deeeed/audiolab) is an Expo and React Native monorepo. Its recipes navigate the app, take screenshots, and check native audio.
- Farmslot runs on itself. The [Farmslot monorepo example](./guides/farmslot-monorepo-example.md) explains its slots, worktrees, and prepare profiles. The demo slot stays hidden until you set `FARMSLOT_DEMO_POOL=1`.

## What to read next

- [The mental model](./concepts/mental-model.mdx) for the ideas
- [Getting started](./guides/getting-started.generated.md) to install Farmslot
- [Import a project](./guides/import-a-project.md) to connect your own repository
- [Write a recipe](./guides/write-a-recipe.md) to prove your first change
- [Gateway control plane](./architecture/gateway.md) for the internals
- [Gateway API](./reference/gateway-api.md) for scripts and tools
