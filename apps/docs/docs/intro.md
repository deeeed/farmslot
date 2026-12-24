---
title: What is Farmslot?
---

# What is Farmslot?

Farmslot lets one person run many coding agents and trust what they deliver. Each agent gets an isolated checkout on your own machines. It proves its work, and you decide what ships.

Farmslot is a framework. It defines open specs for agent work, and it ships the implementation we recommend. You can use all of it, or build your own client on the specs.

New here? Read [the mental model](./concepts/mental-model.mdx). It explains the whole system with six pictures.

> Why the name? I know. It stuck because it means farming out agent work across many isolated slots. Naming is harder than scheduling the agents.

:::caution Active development

Farmslot changes every day. Expect rough edges and changing APIs. Run `farmslot update` often.

:::

## The core problem

Agents write good code, and they write more of it than you can review. Your attention is the limit. A diff can look right while the app is broken, and "I tested it" is only a sentence. You need clean proof that you can check in a minute.

Farmslot helps you get more agent work done without lowering your guard.

- **Run more at once.** Each slot is an isolated environment with its own checkout, ports, and runtime files. Several copies of your app can run side by side, on one machine or several.
- **Trust the output.** A trust layer sits between the agent and you. Recipes check how the real app behaves, and you review the evidence first.
- **Work with many models in one place.** One model writes, another reviews, and you compare them on the same task.
- **Use what you pay for.** Spread work across your subscriptions before their limits reset.
- **Spend less.** Agents reuse recipes from a library instead of working out your app again, and a replay needs no model.
- **Unblock from anywhere.** Approve, answer, or redirect an agent from your phone.

[Why Farmslot?](./concepts/why-farmslot.md) explains each one and says when you do not need it.

Farmslot runs on your own machines, with no hosted service in between. Runs, evidence, and credentials are stored there by default. Agents still send what they read to your model providers, and runs can push code and evidence to GitHub or to storage that you configure.

## What you get

**Runs with proof.** A development run usually takes one task from a clean checkout to a pull request. The agent writes a [recipe](./concepts/recipe-evidence-loop.md), Farmslot runs it, and you review the evidence. [How a run works](./concepts/operating-loop.md) covers every step.

**Native Chat.** Talk to Claude, Codex, Cursor, OpenCode, or Pi in one place, and to Gemini models through Antigravity. Each runner keeps its own login and tools.

**Drops.** Agents publish pages, notes, and images to a link that stays the same across versions. You open it on your desktop or your phone.

**Work graphs.** Split a large change into tasks with dependencies. The gateway starts each task when the ones before it allow it. See [Roadmap to work graph](./guides/roadmap-to-work-graph.md).

**Evals.** Give the same task to different models, prompts, or runners and compare the results. Save good tasks in a dataset and run them again.

**Command Center.** Watch runs, review evidence, and approve from a browser or the Mac app. See [Command Center](./products/command-center.md).

**Companion.** Keep agents moving while you are away from your desk. Review evidence, approve, and chat from your phone. See [Mobile Companion](./products/mobile-companion.md).

## The operating loop

This is the usual path for a development run. You describe the change. An agent makes it and proves it. A separate session reviews it. You decide, and the gateway publishes and watches CI.

You can adopt this in pieces. A single recipe is useful before you install a gateway, and the [adoption path](./guides/adoption-path.md) starts there.

## Reference integrations

Your project keeps its own commands, fixtures, and recipes. Farmslot reads them from a project pack. Two public projects show how that looks.

- [AudioLab](https://github.com/deeeed/audiolab) is an Expo and React Native monorepo. Its recipes navigate the app, take screenshots, and check native audio.
- Farmslot runs on itself. The [Farmslot monorepo example](./guides/farmslot-monorepo-example.md) explains its slots, worktrees, and prepare profiles. An installed gateway hides the demo pool until you set `FARMSLOT_DEMO_POOL=1`.

## What to read next

- [The mental model](./concepts/mental-model.mdx) for the ideas
- [Getting started](./guides/getting-started.generated.md) to install Farmslot
- [Import a project](./guides/import-a-project.md) to connect your own repository
- [Write a recipe](./guides/write-a-recipe.md) to prove your first change
- [Gateway control plane](./architecture/gateway.md) for the internals
- [The framework](./concepts/agentic-engineering-framework.mdx) to build on the specs
