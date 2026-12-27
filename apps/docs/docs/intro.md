---
title: What is Farmslot?
---

# What is Farmslot?

Farmslot is an opinionated open source agentic control plane. Check proof, not promises.

Your fleet is made of slots. A slot is a checkout on one of your machines, with its own ports and app, where one agent works at a time. Start with one machine, then [add another](./guides/add-a-machine.md) to run the QA.

<img class="product-image" src="/img/demos/lanes.png" alt="Four agents working on one feature in Command Center" />

## Four things it does

**[Use everything you pay for](./deep-dives/runner-token-maxing.md).** Spread work across your AI subscriptions. Replay app checks with zero model tokens.

**[Drive by text or voice](./products/chat-and-lanes.md).** Type or talk, at your desk or on your phone.

**[Get proof with the code](./concepts/recipe-evidence-loop.md).** Agents test changes in your real app. You replay every step, then approve.

**[Fix problems once](./concepts/recursive-feedback-loop.md).** Turn a lesson into a better recipe, prompt or setup step.

See [all features](./features.md), from remote terminals to device control.

## Your part

[Your job moves to both ends](./concepts/engineers-job.md). Define "done" before the run. Judge the proof after it.

## Open specs

Farmslot is built on [four specs](./concepts/agentic-engineering-framework.mdx). Use one, or all of them.

## Start here

- [Install Farmslot](./guides/getting-started.generated.md)
- [See the system in six pictures](./concepts/mental-model.mdx)
- [Write one recipe](./guides/write-a-recipe.md), no gateway needed
- [Import your project](./guides/import-a-project.md)

:::caution Active development

Farmslot changes every day. Run `farmslot update` often.

:::
