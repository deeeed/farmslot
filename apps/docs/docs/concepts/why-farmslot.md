---
title: Why Farmslot?
---

# Why Farmslot?

Agents write good code now, and they write more of it than anyone can read. You can start ten agents in a minute. You cannot read ten diffs in a minute. Your attention is the limit now, and Farmslot is built around that limit.

You want as much agent work as possible running at once, and you want to trust what comes back. Those goals pull against each other. More agents mean more output to check, more questions waiting for you, and more ways to step on the same files.

## The problems it solves

**Your attention is limited.** Farmslot lists the runs that need you and leaves the rest alone. A finished run brings its evidence with it. You can judge a verdict and, where the project supports it, a recording before you open the diff.

**Agents get in each other's way.** Agents that share a checkout, a dev server, or a simulator break each other's work. A development run gets a slot, which is a complete working environment of its own. It has its own checkout, ports, runtime files, and evidence, plus its own browser or simulator when the project needs one. So several copies of your app can run at once, each with a different change, and each agent tests its own copy. Slots that share a simulator take turns using it. You can add slots on other machines when one is full. A work graph runs independent tasks side by side and holds back the ones that must wait.

**You cannot review everything.** Reading every line stops working when agents write most of them. Farmslot adds a trust layer between the agent and you. Each claim about the change needs clean proof. For behavior, a recipe runs the real app, asserts the result, and stores the evidence. The recipe engine decides the verdict, not the agent. A separate session can review the change too. You start from the claims and their evidence, and you read code where the risk is high or the proof is thin.

**Every model lives in its own app.** Farmslot brings them into one interface. Let one model write the change and another review it. When the change is risky, ask for more reviews from other models, one after another. In Evals, give several models the same task and compare the results side by side. Chat, reviews, and comparisons all live in Command Center, so you do not switch tools to switch models.

**Subscriptions sit unused.** Many plans reset every five hours or every week, and what you did not use is gone. Queue work across Claude, Codex, and the other runners you pay for. For supported accounts, `farmslot quota` shows the usage that the provider reports. You choose which runner takes which work, because Farmslot does not balance quotas for you. [Runners and token-maxing](../deep-dives/runner-token-maxing.md) goes further.

**Agents pay twice to learn the same thing.** Without a recipe, each agent spends tokens to work out how to open your app and reach a screen. A recipe library stores those steps. The next agent calls the recipe, and the recipe engine replays it without a model. The two features work well together. A strong model finds the hard path once, the library keeps it, and evals tell you whether a cheaper model can take over.

**A blocked agent waits until you are back at your desk.** The [Companion phone app](../products/mobile-companion.md) shows the decision, the evidence, and the chat. You can approve, answer a question, or redirect an agent from anywhere your phone can reach the gateway. The other agents keep working in the meantime.

## What stays with you

You choose the work and its priority. You decide which claims matter, because a recipe only proves what it checks. You have the last word on anything that depends on how it looks. You decide what publishes. Farmslot collects what you need for those decisions, and it does not make them.

## When you do not need it

Skip Farmslot if you run one agent at a time and you enjoy reading its terminal. The setup would cost you more than it saves.

You might still want recipes on their own. They need no gateway and no slots. Level 0 of the [adoption path](../guides/adoption-path.md) asks an agent to write one proof plan, and you can stop there.

You can also keep your own tools and use only the specs. [The framework](./agentic-engineering-framework.mdx) explains how.

## Where your data lives

Farmslot runs on your own machines, with no hosted service in between. Runs, evidence, and credentials are stored there by default. Data leaves in the ways you set up. Agents send what they read to your model providers, and runs can push code and evidence to GitHub or to storage that you configure. A review run can upload its evidence before you decide whether to post the review.

## What it costs

You describe your project once, in a project pack. You need a machine with room for each slot you want to run at the same time. A web project needs little, while a mobile project needs memory for each simulator that runs at the same time.

Farmslot also moves fast, and some of it is unfinished. [Product direction](./vision.md) separates what works today from what is planned.
