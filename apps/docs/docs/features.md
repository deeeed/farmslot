---
title: All features
description: Everything Farmslot does, grouped by the job it helps with.
---

# All features

[Four features](./intro.md#four-things-it-does) explain why you would use Farmslot. The ones below make it work every day.

**Alpha** and **Early** mark parts that still change a lot.

## Direct your agents

| Feature                                                  | What it does                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [One chat for every agent](./products/chat-and-lanes.md) | Talk to Claude, Codex, Cursor, OpenCode, Pi and Gemini models in the same view. |
| [Voice](./products/chat-and-lanes.md#text-or-voice)      | Dictate a message at your desk or on your phone.                                |
| [Lanes](./products/chat-and-lanes.md#lanes)              | Split a feature across agents that message and wake each other.                 |
| [Co-Pilot](./products/chat-and-lanes.md#co-pilot)        | Ask one session about all the others, and let it coordinate them.               |
| [Needs You](./products/command-center.md)                | Find every approval, question and finished run in one list.                     |
| Steer, queue and interrupt                               | Redirect an agent while it works, or line up the next message.                  |
| Switch runner or account                                 | Continue a chat with another agent or another subscription.                     |
| Files and changes                                        | Browse files and read the diff beside the chat.                                 |
| [Drops](./products/command-center.md#share-a-page)       | Share a page, image or note at a link that also opens on your phone.            |

## Reach your machines

| Feature                                                                 | What it does                                                                                       |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [Remote nodes](./guides/add-a-machine.md)                               | Connect your Macs and Linux machines to one gateway, and send QA or reviews to the one you choose. |
| [Terminals on any node](./deep-dives/tmux-multi-node.md)                | Open, split and type in a terminal on any connected machine, from your desktop or phone.           |
| [Slots](./concepts/mental-model.mdx#layer-1-where-work-runs)            | Keep several copies of your app ready, each with its own checkout and ports.                       |
| [Prepare](./reference/prepare-lifecycle.md)                             | Check out the branch, install dependencies and start the app before an agent begins.               |
| Fleet health                                                            | See load, free disk and busy slots on each machine.                                                |
| Pause a machine                                                         | Park its runs, then restore them later.                                                            |
| [Resource cleanup](./architecture/resource-management-and-streaming.md) | Find idle simulators, browsers and servers, and stop them.                                         |

## Control devices and browsers

| Feature                                                             | What it does                                                                                   |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [Live screens](./architecture/resource-management-and-streaming.md) | Watch simulators, emulators, Android phones and browser windows from any node.                 |
| Remote control                                                      | Tap, drag, scroll and type on an iOS simulator or Android device from its live picture.        |
| Device tools                                                        | Install a build, open a link, rotate, change permissions, set a location or take a screenshot. |
| Take over and give back                                             | Take a device from a run. Only one person or agent controls it at a time.                      |
| Shared devices                                                      | Let slots take turns on one phone, with a cleanup check in between.                            |
| [Browser automation](./reference/adapter-web.md)                    | Let recipes drive a browser, a web app or a browser extension.                                 |
| [Mobile automation](./guides/adapter-rn.md)                         | Let recipes drive an Expo or React Native app on iOS and Android.                              |

Farmslot does not control the whole desktop. It controls the devices and browsers that your project declares.

## Plan and run work

| Feature                                                | What it does                                                                  |
| ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| [Backlog](./products/backlog-dispatch.md)              | Turn an idea or an issue into a task with acceptance criteria.                |
| [Dispatch queue](./products/backlog-dispatch.md#queue) | Start ready tasks when a slot that fits is free.                              |
| [Work graph](./guides/roadmap-to-work-graph.md)        | Order tasks that depend on each other.                                        |
| [Flows](./architecture/configurable-flows.md)          | Use a set process for a feature, a bug fix, a review or an open pull request. |
| [Templates](./guides/customize-worker-prompts.md)      | Adapt the instructions agents get to your project.                            |
| [Project packs](./guides/import-a-project.md)          | Describe how to build, start and check your app, once.                        |
| Recovery                                               | Pick up a run after a crash, a restart or an exhausted account.               |

## Prove and review

| Feature                                                            | What it does                                                         |
| ------------------------------------------------------------------ | -------------------------------------------------------------------- |
| [Recipes](./concepts/recipe-evidence-loop.md)                      | Check a claim in the real app, and replay the check without a model. |
| [Recorded replay](./concepts/recipe-evidence-loop.md#replay-a-run) | Watch what ran, with a caption for each step and a timeline.         |
| Before and after                                                   | Compare the app without and with the change, for each criterion.     |
| [Independent review](./reference/review-modes-warm-cold.md)        | Have another agent or model review the change.                       |
| [Review rules](./reference/review-rule-packs.md)                   | Write down what your reviews must check.                             |
| Pull request board                                                 | Follow reviews, conflicts and CI, and send comments from one page.   |
| Pull request watch · **Early**                                     | Get told when a pull request needs work, or start a repair run.      |
| Evidence publishing                                                | Put the proof you approved on the pull request.                      |

## Measure and improve

| Feature                                                            | What it does                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------- |
| [Quota view](./deep-dives/runner-token-maxing.md)                  | See what is left on each AI subscription.                           |
| [Gateway Intelligence](./products/gateway-intelligence.md)         | Spot stuck agents and suggest a fix.                                |
| [Feedback loop](./concepts/recursive-feedback-loop.md) · **Early** | Grade a run, and turn its lesson into a change you approve.         |
| Analytics · **Alpha**                                              | Compare cost, time and results across runs.                         |
| Evals · **Alpha**                                                  | Give the same task to different models or setups, and compare them. |
| Fine-tuning export · **Alpha**                                     | Export graded runs as training data.                                |

## Connect and extend

| Feature                                        | What it does                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| [Command Center](./products/command-center.md) | Work in a browser, or in the Mac app.                                                 |
| [Companion](./products/mobile-companion.md)    | Chat, approve, use a terminal and control a device from iOS or Android.               |
| [CLI](./guides/local-demo-and-cli.md)          | Do the same work from a script or a terminal.                                         |
| [Gateway API](./specs/gateway-api.md)          | Build your own client, or connect another tool.                                       |
| [Observable Work](./specs/observable-work.md)  | Show progress from an agent that Farmslot did not start.                              |
| GitHub and Jira                                | Read tickets, and follow pull requests and CI.                                        |
| Access control                                 | Give each person, phone and node its own credential, and revoke it.                   |
| Team sign-in · **Early**                       | Sign in with GitHub, and add your own machine to a shared gateway.                    |
| Self-hosted                                    | Keep runs, evidence and credentials on your machines, unless you send them elsewhere. |
