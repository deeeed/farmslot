---
title: Your job moves to both ends
description: Define done before the run, judge the proof after it, and spend less time in between.
---

# Your job moves to both ends

Agents write more code than you can read. Your time is worth more before and after the code.

## Before: define done

Write criteria an agent can check without you.

| Request                                                                                            | What happens                                 |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| "Improve the waveform colors"                                                                      | The agent guesses. You correct it.           |
| "Given the two-speaker sample, each speaker's bars use a different color. Silent parts stay gray." | The agent builds it, tests it and shows you. |

A checkable criterion names three things.

1. The starting point, such as a sample file or a signed-in account.
2. The action.
3. What the screen or output must show.

If the agent needs a test account or a fixture, add it to the [project pack](../guides/import-a-project.md) once.

## After: judge, then improve

Start from the evidence. Read the code where the risk is high or the proof is thin.

Then ask why the agent needed you.

| It needed you because       | Fix this                 |
| --------------------------- | ------------------------ |
| The request was vague       | The acceptance criterion |
| It could not reach a screen | A recipe                 |
| Setup failed                | A project hook           |
| It repeated a known mistake | The task template        |

Each fix removes a reason to interrupt you. [The feedback loop](./recursive-feedback-loop.md) shows how to keep the useful ones.

## Next

- [Write a recipe](../guides/write-a-recipe.md)
- [How a run works](./operating-loop.md)
