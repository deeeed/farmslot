---
title: Why Farmslot?
---

# Why Farmslot?

You can start ten agents in a minute. You cannot read ten diffs in a minute. Your attention is the limit now, and Farmslot is built around that limit.

You want as much agent work as possible running at once, and you want to trust what comes back. Those goals pull against each other. More agents mean more output to check, more questions waiting for you, and more ways to step on the same files.

## The problems it solves

**Your attention is limited.** Farmslot lists the runs that need you and leaves the rest alone. Each result arrives with its evidence and a review, so you judge a short recording and a verdict before you open the diff.

**Agents get in each other's way.** Each run gets a slot with its own checkout and ports. You can add slots on other machines when one is full. A work graph runs independent tasks side by side and holds back the ones that must wait.

**"I tested it" is not proof.** A recipe runs the app and stores what happened. The recipe engine decides the verdict, not the agent. A separate session reviews the change before you do.

**Every model lives in its own app.** Farmslot puts them in one interface, and this is where it saves you the most. Let one model write the change and another review it. Ask for several reviews from different models when the change is risky. Give the same task to several models and compare the results side by side. You see all of them in the same chat view, with the same evidence, so you judge the work and not the tool.

**Subscriptions sit unused.** Many plans reset every five hours or every week, and what you did not use is gone. Queue work across Claude, Codex, and the other runners you pay for. `farmslot quota` shows what each account has left. [Runners and token-maxing](../deep-dives/runner-token-maxing.md) goes further.

**Agents pay twice to learn the same thing.** Without a recipe, each agent spends tokens to work out how to open your app and reach a screen. A recipe library stores those steps. The next agent calls the recipe, and replaying it needs no model. You can also send simple work to a cheaper model and use evals to check that the quality holds.

**A blocked agent waits until you are back at your desk.** The [Companion phone app](../products/mobile-companion.md) shows the decision, the evidence, and the chat. You can approve, answer a question, or redirect an agent from anywhere your phone can reach the gateway. The other agents keep working in the meantime.

## What stays with you

You choose the work and its priority. You judge anything that depends on how it looks. You decide what publishes. Farmslot collects what you need for those decisions, and it does not make them.

## When you do not need it

Skip Farmslot if you run one agent at a time and you enjoy reading its terminal. The setup would cost you more than it saves.

You might still want recipes on their own. They need no gateway and no slots. Level 0 of the [adoption path](../guides/adoption-path.md) asks an agent to write one proof plan, and you can stop there.

You can also keep your own tools and use only the specs. [The framework](./agentic-engineering-framework.mdx) explains how.

## What it costs

You describe your project once, in a project pack. You need a machine with room for each slot you want to run at the same time. A web project needs little, while a mobile project needs memory for a simulator per slot.

Farmslot also moves fast, and some of it is unfinished. [Product direction](./vision.md) separates what works today from what is planned.
