---
title: Use everything you pay for
description: Spread work across your AI subscriptions, and replay app checks without a model.
---

# Use everything you pay for

Unused quota disappears at the reset. Repeated exploration wastes the rest. Farmslot helps with both.

## See what is left

```bash
farmslot quota
```

This lists the weekly and five-hour windows for each host and supported account, with the percentage left and the reset time.

Command Center shows the same windows under **Settings**, and Companion under **Quotas & Accounts**.

<img class="product-image" src="/img/demos/quota.png" alt="The five-hour and weekly use of each account on one machine" />

_Demo data._

You choose which runner takes which work. Farmslot does not balance quotas for you, but [Co-Pilot](../products/chat-and-lanes.md#co-pilot) can suggest a runner that has quota left.

## Flat rate or API prices

On a flat subscription, the waste is quota you never use. Queue more work before the reset.

At API prices, the waste is paying a model to do the same thing twice. Three habits keep the bill down.

- Replay a recipe to check the app again, instead of asking an agent to explore it.
- Start clear, well-specified work on a cheaper model. Prove the result in the real app, whichever model wrote it.
- Keep the strong model for unclear bugs, design, and the first version of a hard recipe.

## Match the model to the work

| Work                         | Good fit                          |
| ---------------------------- | --------------------------------- |
| Unclear design or bug        | Your strongest model              |
| Clear, well-specified change | A cheaper or faster model         |
| Review                       | A different model from the author |
| Checking the app again       | A recipe, with no model           |

Not sure a cheaper model can do it? Give both the same task in Evals and compare.

## Replay for zero tokens

Without a recipe, an agent reads the screen, decides, taps, then reads again. It pays for that path on every check.

A recipe saves the path. Replaying it uses zero model tokens, and parameters let one recipe cover many cases. The exception is a recipe with a command that calls a model itself.

Writing the recipe costs tokens, and so does an agent that reads the result. The saving comes from reuse. It matters most at API prices, where every token is on your bill.

Your app needs an adapter for its screens. Command-line checks need none. Start with [Write a recipe](../guides/write-a-recipe.md).
