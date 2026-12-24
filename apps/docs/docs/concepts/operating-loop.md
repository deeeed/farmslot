---
title: How a run works
---

# How a run works

A run is one attempt at one task. This page follows a typical development run from request to pull request, then covers other kinds of run and what happens when something stops one. Your project's policy can skip or defer some steps. For the wider picture, start with [the mental model](./mental-model.mdx).

## From request to publication

1. **Dispatch.** You start a run from a backlog item, a work graph, or a direct request. The kind of run you pick sets its steps.
2. **Prepare.** The gateway claims a slot on a node. Farmslot syncs the checkout, copies the fixtures your project pack names, and checks that the required devices and ports are ready.
3. **Work.** The agent gets a task folder with the brief, the acceptance criteria, and a checklist. It reports progress with the `mark` command. You can watch it and send instructions at any point.
4. **Prove.** The agent runs a recipe that exercises the change and asserts the result. [Recipes and evidence](./recipe-evidence-loop.md) explains what counts as proof.
5. **Review.** A separate session checks the change. It can use the same runner as the worker or a different one.
6. **Decide.** The gateway checks the evidence, the review, and the required receipts. If anything is missing, the gate stays closed and shows the reason. Once it opens, you approve or send the work back.
7. **Publish.** The gateway opens or updates the pull request with the evidence you approved. It refuses if the code or the evidence changed after your approval. The title and description are different. You can edit those until the last moment, and the gateway publishes the current text.
8. **Watch CI.** The gateway follows the checks. A failure can start a fix run on the same branch.

## COLD and WARM reviews

The two words say whether the reviewer remembers an earlier review. They say nothing about which model it uses.

| Mode | The reviewer                                         | It usually reads                   |
| ---- | ---------------------------------------------------- | ---------------------------------- |
| COLD | Starts a new session                                 | The whole diff                     |
| WARM | Resumes the session that reviewed an earlier version | What changed since its last review |

The first review is COLD unless you or the project choose otherwise. After a fix, the next review is WARM, so you do not pay for a full read twice. Farmslot can skip the second review when a fix is small and every finding was minor, and the gate shows that it did. Ask for COLD when you want an opinion with no history.

Sometimes Farmslot knows the earlier reviewer but cannot reopen its session. It then starts a new session, usually on the changes only, and shows you why. If it cannot tell which earlier review you mean, it refuses the WARM request.

## Kinds of run

| Kind                    | Ends with                                     |
| ----------------------- | --------------------------------------------- |
| Development, bug fix    | A new or updated pull request                 |
| QA                      | A report                                      |
| Pull request review     | A review that you post or dismiss             |
| Pull request completion | Updates to a pull request that already exists |
| Branch update           | An existing branch brought up to date         |

A run can also stop at its report and publish nothing, if you ask for that. Pull request completion, called `pr-complete`, and `update-branch` have no separate approval step. A development or bug fix run that works on its own still needs your approval, even when it updates a pull request that is already open. A review that only reads the diff can run without a slot.

You drive an interactive development run yourself, and it can open its own draft pull request. The [run states reference](../reference/run-states-and-gate.generated.md#flows-and-publication) lists the exact steps for each kind.

## Stacked work

Sometimes one pull request builds on another. In a [work graph](../guides/roadmap-to-work-graph.md) you can record that link. The link must be a completion edge that waits for the parent to merge and uses `rebase-onto`. When the parent merges, the gateway then points the child at the main branch. An ordinary dependency does not do that, so you retarget the child yourself.

## Stops and recovery

A run stops when it needs you, when a check fails, or when the gateway cannot tell what happened. Each stop shows a reason.

The last case deserves care. If the gateway loses contact while it hands work to an agent, it does not assume the agent stopped, and it does not send the work again. It first compares its records with what the agent did.

The state `done` means that the run is closed. It does not promise a good result, so read the evidence. The [run states reference](../reference/run-states-and-gate.generated.md) defines every state.
