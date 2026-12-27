---
title: Roadmap
description: What works today, what we are finishing, and what we are considering.
---

# Roadmap

Farmslot changes every day. This page shows direction, not dates.

## Works today

- **Your fleet:** run Claude, Codex, Cursor, OpenCode, Pi and Gemini models across your machines and slots.
- **Lanes:** split a feature across agents that message and wake each other.
- **Proof:** replay a recipe in the real app and check each acceptance criterion.
- **Phone:** chat, approve, open a terminal and control a device from Companion.

See [all features](./features.md).

## Finishing now

| Area                                                      | Goal                                                                             |
| --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [Evals](./features.md#measure-and-improve)                | Compare models, prompts and setups on the same task, with results you can trust. |
| [Feedback loop](./concepts/recursive-feedback-loop.md)    | Show that an accepted lesson improves the next run.                              |
| [Team sign-in](./features.md#connect-and-extend)          | Let a team share one gateway, with GitHub sign-in and machines members own.      |
| [Pull request watch](./features.md#prove-and-review)      | Notice late reviews, conflicts and failed CI, then start the repair.             |
| [Companion](./products/mobile-companion.md#install)       | Move from invited testers to public store releases.                              |
| [Gateway API](./reference/gateway-api.md#copy-an-example) | Add tested examples for more calls.                                              |

## Considering

- **Proof without a source checkout.** `farmslot recipe` already proves a change without a gateway, but the CLI runs from a Farmslot checkout. An npm install would make it a one-line setup. See the [open decision](https://github.com/deeeed/farmslot/blob/main/docs/adr/083-portable-proof-moat-and-external-orchestrators.md).
- **More ways to plan.** Turn voice notes and documents into backlog tasks that you refine.

## Help choose

[Open an issue](https://github.com/deeeed/farmslot/issues) with the job you want done and what stops you today.
