---
title: Who owns what
---

# Who owns what

Farmslot has several components, and each fact has one owner. Use this page when you wonder where a behavior lives or where to change it. For the order of events, read [How a run works](./operating-loop.md).

| Component                         | Owns                                                              |
| --------------------------------- | ----------------------------------------------------------------- |
| Gateway                           | Runs, slot claims, approvals, and publication                     |
| Node                              | Agent processes, files, and devices on one machine                |
| Pool file                         | The slots on one machine, with their paths, ports, and devices    |
| Project pack                      | Install and health commands, fixtures, task templates, and policy |
| Worker                            | The code, the recipe, and the task report                         |
| Recipe engine                     | Running a recipe, recording it, and deriving each verdict         |
| Command Center, Companion and CLI | Showing gateway state and sending your decisions back             |

## Three rules follow

**Screens do not decide.** Command Center and Companion show whether a gate can open. The gateway works that out. Two screens can lag, but they cannot approve the same run in two different ways.

**Workers do not grade themselves.** An agent writes the recipe, and the engine derives the verdict from what ran. An agent cannot mark its own claim as proven.

**Projects stay out of the core.** If a command only makes sense for your app, it goes in your pack. You can then update Farmslot without merging your own changes into it.

## Where to change things

| You want to change                | Edit                                                             |
| --------------------------------- | ---------------------------------------------------------------- |
| How your app installs or starts   | The hooks in your project pack                                   |
| How many slots a machine has      | Its pool file                                                    |
| What an agent is told             | [Worker templates](../guides/customize-worker-prompts.md)        |
| Which steps and checks a run uses | [Flows](../architecture/configurable-flows.md)                   |
| What a recipe can do in your app  | Your project's [recipe actions](../reference/recipe-concepts.md) |

[Protocol boundaries](../architecture/protocol-boundaries.md) describes the packages behind these components.
