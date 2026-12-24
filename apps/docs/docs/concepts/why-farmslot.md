---
title: Why Farmslot?
---

# Why Farmslot?

One agent in one terminal works well. You read what it does, run the app yourself, and commit.

Three agents break that routine. They fight over the same checkout and the same ports. You lose track of which one is waiting for you. Each one says it tested its change, and you cannot check them all.

Farmslot takes over the parts that stop scaling.

| When you run agents by hand            | With Farmslot                                          |
| -------------------------------------- | ------------------------------------------------------ |
| Agents share one checkout              | Each run gets a slot with its own checkout and ports   |
| You scan terminals to see who is stuck | Command Center and your phone list what waits for you  |
| "I tested it" is the proof             | A recipe runs the app and stores the result            |
| You are the only reviewer              | A separate agent session reviews before you do         |
| You watch CI yourself                  | The gateway follows the checks and can start a fix run |

## What stays with you

You choose the work and its priority. You judge anything that depends on how it looks. You decide what publishes. Farmslot collects what you need for those decisions, and it does not make them.

## When you do not need it

Skip Farmslot if you run one agent at a time and you enjoy reading its terminal. The setup would cost you more than it saves.

You might still want recipes on their own. They need no gateway and no slots. Level 0 of the [adoption path](../guides/adoption-path.md) asks an agent to write one proof plan, and you can stop there.

## What it costs

You describe your project once, in a project pack. You need a machine with room for each slot you want to run at the same time. A web project needs little, while a mobile project needs memory for a simulator per slot.

Farmslot also moves fast, and some of it is unfinished. [Product direction](./vision.md) separates what works today from what is planned.
