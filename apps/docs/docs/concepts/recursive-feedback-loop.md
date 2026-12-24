---
title: The feedback loop
description: How the lessons from one run can improve the next one, and which parts exist today.
---

# The feedback loop

A run that fails for a reason you have seen before is a waste. The feedback loop turns that reason into a fix that lasts.

:::note Partly built

Today you can grade a run, write a retrospective, sort lessons, and ask for improvement proposals. A loop that does all of this on its own is a design, not a shipped feature. The [proposal](https://github.com/deeeed/farmslot/blob/main/docs/adr/026-self-improvement-recursive-loop.md) has the details.

:::

```mermaid
flowchart LR
  A[Run] --> B[Review]
  B --> C[Retrospective]
  C --> D[You pick the lessons]
  D --> E[Fix a recipe, prompt, doc or hook]
  E --> A
```

The step in the middle matters most. Agents can propose lessons, but you choose which ones last.

## What a useful lesson looks like

A useful lesson changes a file. If you cannot name the file, the lesson is not ready.

| What happened                                 | What you change                         |
| --------------------------------------------- | --------------------------------------- |
| A recipe asserted before the screen was ready | The recipe waits for a specific element |
| Reviewers asked for the same check twice      | The task template requires that check   |
| A screenshot did not show the change          | The recipe captures the right screen    |
| Setup failed on a fresh slot                  | The hook in the project pack            |

"Be more careful" changes nothing, so leave it out.

## Recipes make the best fixes

A note asks the next agent to remember. A recipe fails when the next agent forgets. After a failed run, ask these questions.

- Could a precondition catch this before the work starts?
- Is the assertion precise enough to fail when the feature breaks?
- Would a screenshot or a log have shown the problem sooner?

## Many lessons at once

After a busy week you may have dozens of retrospectives that repeat each other. Group the ones that share a cause and keep one lesson per cause. Put project lessons in the project pack and general ones in Farmslot. Write down what you rejected, so that nobody proposes it again.

## Limits

- Every lasting change goes through a commit and a review.
- Remove private names and data before a lesson becomes documentation.
- Test the improvement the way you would test a feature.

## Where to go next

- [Recipes and evidence](./recipe-evidence-loop.md)
- [Learning package](../guides/learning-package.md)
- [Recipe composition quality](../reference/recipe-composition-quality.md)
