---
title: Chat, lanes and Co-Pilot
description: Drive every agent from one chat, split a feature across lanes, and let Co-Pilot coordinate them.
---

# Chat, lanes and Co-Pilot

Every agent has the same chat, on your desktop and on your phone. You can start a session, redirect it, answer its question or approve from either one.

<video class="product-image" src="/videos/demos/steer.mp4" poster="/img/demos/chat.png" controls muted playsInline preload="metadata" aria-label="A message to the lead agent, which passes the work to another lane"></video>

_Demo project with scripted agents._

Claude, Codex, Cursor, OpenCode and Pi work here, and Gemini models run through Antigravity. Each keeps its own login and tools. You can continue a chat in another runner, with a short handover that quotes the last messages.

## Text or voice

Type, or tap the microphone and talk. Your words become a draft you can edit before you send it. Command Center transcribes through the gateway. Companion does too when the gateway has speech-to-text, and otherwise uses a model on the phone.

## Lanes

A lane is one agent session with one job. Give each lane its own worktree or [slot](../concepts/mental-model.mdx#layer-1-where-work-runs), so two lanes never edit the same files.

<img class="product-image" src="/img/demos/lanes.png" alt="A lead chat and its three lanes side by side, each with its own progress" />

Lanes can message each other. This sends a report to the session named `lead` and waits its turn if `lead` is busy.

```bash
farmslot chat send lead --queue --message "Login fix is ready for review"
```

A lane can also ask the gateway to wake it when something happens, instead of checking in a loop.

```bash
farmslot chat watch --pr owner/repo#412 --on ci-settled
```

A lane started from another session stays quiet while its `farmslot work` goes on. The lead hears from it when the work finishes or is blocked, when a turn fails, when the lane answers the lead's own message, or when it has been idle for 30 minutes with nothing set to wake it. To look at the quiet ones, open Live Plan in the lead's chat or run this in the lead's session:

```bash
farmslot chat children
```

## Co-Pilot

Co-Pilot is the session you talk to about all the others. Ask it what is running, what is blocked, or which account has quota left.

<img class="product-image" src="/img/demos/copilot.png" alt="Co-Pilot listing the two things that need you" />

Give it a larger job and it can split the work, start lanes and collect their reports. It proposes actions as cards, and you confirm them. You can authorize specific actions in advance, but approval, publish, merge and release gates stay closed until they are met.

## When order matters

Use a [work graph](../guides/roadmap-to-work-graph.md) when one task must wait for another. The gateway starts each task when its dependencies allow it.

## On your phone

[Install Companion](./mobile-companion.md). Your phone needs to reach the gateway.

<div class="phone-row">
  <img src="/img/demos/phone-chat.png" alt="The same lead chat on a phone" />
</div>
