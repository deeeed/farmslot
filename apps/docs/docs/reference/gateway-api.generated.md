---
title: Gateway API generated reference (raw)
unlisted: true
---

# Gateway API generated reference (raw)

This advanced reference is generated from `@farmslot/protocol` capability metadata plus TSDoc comments on protocol interfaces. Do not edit it by hand. For public onboarding, start with [Gateway API capability surface](./gateway-api.md). This raw table is intentionally unlisted because some low-level methods still have generated summaries while public-safe capability grouping and TSDoc coverage mature.

Protocol version: `0.101.0`

## WebSocket frame shape

### `RequestFrame`

Source: `packages/protocol/src/transport/frames.ts`

| Field          | Required | Comment                                                                    |
| -------------- | -------- | -------------------------------------------------------------------------- |
| `type`         | yes      | —                                                                          |
| `id`           | yes      | —                                                                          |
| `method`       | yes      | —                                                                          |
| `params`       | no       | —                                                                          |
| `resourceRead` | no       | Optional experimental observed-read contract; never authorizes a mutation. |

### `ResponseFrame`

Source: `packages/protocol/src/transport/frames.ts`

| Field           | Required | Comment                                                                 |
| --------------- | -------- | ----------------------------------------------------------------------- |
| `type`          | yes      | —                                                                       |
| `id`            | yes      | —                                                                       |
| `ok`            | yes      | —                                                                       |
| `payload`       | no       | —                                                                       |
| `resourceState` | no       | Sampled before the cacheable read, independently of its domain payload. |
| `error`         | no       | —                                                                       |

### `EventFrame`

Source: `packages/protocol/src/transport/frames.ts`

| Field     | Required | Comment |
| --------- | -------- | ------- |
| `type`    | yes      | —       |
| `event`   | yes      | —       |
| `payload` | no       | —       |
| `seq`     | no       | —       |

## Method capabilities

| Method                                  | Category         | Safety        | Params                             | Result                             | Summary                                               |
| --------------------------------------- | ---------------- | ------------- | ---------------------------------- | ---------------------------------- | ----------------------------------------------------- |
| `acceptance.evidence.analyze`           | acceptance       | bounded-write | —                                  | —                                  | Acceptance Evidence Analyze gateway method.           |
| `acceptance.evidence.get`               | acceptance       | read-only     | —                                  | —                                  | Acceptance Evidence Get gateway method.               |
| `analytics.backfill`                    | analytics        | bounded-write | —                                  | —                                  | Analytics Backfill gateway method.                    |
| `analytics.query`                       | analytics        | bounded-write | —                                  | —                                  | Analytics Query gateway method.                       |
| `assessment.evaluate`                   | assessment       | bounded-write | —                                  | —                                  | Assessment Evaluate gateway method.                   |
| `assessment.feedback`                   | assessment       | bounded-write | —                                  | —                                  | Assessment Feedback gateway method.                   |
| `assessment.get`                        | assessment       | read-only     | —                                  | —                                  | Assessment Get gateway method.                        |
| `assessment.list`                       | assessment       | read-only     | —                                  | —                                  | Assessment List gateway method.                       |
| `assessment.report`                     | assessment       | bounded-write | —                                  | —                                  | Assessment Report gateway method.                     |
| `assessment.status`                     | assessment       | read-only     | —                                  | —                                  | Assessment Status gateway method.                     |
| `assessment.suggestion.analyze`         | assessment       | bounded-write | —                                  | —                                  | Assessment Suggestion Analyze gateway method.         |
| `assessment.suggestion.preview`         | assessment       | read-only     | —                                  | —                                  | Assessment Suggestion Preview gateway method.         |
| `assessment.summary`                    | assessment       | read-only     | —                                  | —                                  | Assessment Summary gateway method.                    |
| `assessment.test`                       | assessment       | bounded-write | —                                  | —                                  | Assessment Test gateway method.                       |
| `auth.connect`                          | auth             | bounded-write | —                                  | —                                  | Auth Connect gateway method.                          |
| `auth.github.link.complete`             | auth             | bounded-write | —                                  | —                                  | Auth Github Link Complete gateway method.             |
| `auth.github.link.start`                | auth             | bounded-write | —                                  | —                                  | Auth Github Link Start gateway method.                |
| `auth.github.start`                     | auth             | bounded-write | —                                  | —                                  | Auth Github Start gateway method.                     |
| `auth.session.exchange`                 | auth             | bounded-write | —                                  | —                                  | Auth Session Exchange gateway method.                 |
| `auth.session.list`                     | auth             | read-only     | —                                  | —                                  | Auth Session List gateway method.                     |
| `auth.session.refresh`                  | auth             | bounded-write | —                                  | —                                  | Auth Session Refresh gateway method.                  |
| `auth.session.revoke`                   | auth             | bounded-write | —                                  | —                                  | Auth Session Revoke gateway method.                   |
| `backlog.archive`                       | backlog          | bounded-write | —                                  | —                                  | Backlog Archive gateway method.                       |
| `backlog.autoDispatchTick`              | backlog          | bounded-write | —                                  | —                                  | Backlog AutoDispatchTick gateway method.              |
| `backlog.closeShipped`                  | backlog          | bounded-write | —                                  | —                                  | Backlog CloseShipped gateway method.                  |
| `backlog.create`                        | backlog          | bounded-write | —                                  | —                                  | Backlog Create gateway method.                        |
| `backlog.delete`                        | backlog          | high-impact   | —                                  | —                                  | Backlog Delete gateway method.                        |
| `backlog.dequeue`                       | backlog          | bounded-write | —                                  | —                                  | Backlog Dequeue gateway method.                       |
| `backlog.enqueue`                       | backlog          | bounded-write | —                                  | —                                  | Backlog Enqueue gateway method.                       |
| `backlog.list`                          | backlog          | read-only     | —                                  | —                                  | Backlog List gateway method.                          |
| `backlog.markReady`                     | backlog          | bounded-write | —                                  | —                                  | Backlog MarkReady gateway method.                     |
| `backlog.reconcileRun`                  | backlog          | bounded-write | —                                  | —                                  | Backlog ReconcileRun gateway method.                  |
| `backlog.refine`                        | backlog          | bounded-write | —                                  | —                                  | Backlog Refine gateway method.                        |
| `backlog.refinementSession.get`         | backlog          | read-only     | —                                  | —                                  | Backlog RefinementSession Get gateway method.         |
| `backlog.spec.get`                      | backlog          | read-only     | —                                  | —                                  | Backlog Spec Get gateway method.                      |
| `backlog.upcoming`                      | backlog          | bounded-write | —                                  | —                                  | Backlog Upcoming gateway method.                      |
| `backlog.update`                        | backlog          | bounded-write | —                                  | —                                  | Backlog Update gateway method.                        |
| `chat.archive`                          | chat             | bounded-write | —                                  | —                                  | Chat Archive gateway method.                          |
| `chat.clear`                            | chat             | bounded-write | —                                  | —                                  | Chat Clear gateway method.                            |
| `chat.confirmAction`                    | chat             | bounded-write | —                                  | —                                  | Chat ConfirmAction gateway method.                    |
| `chat.context`                          | chat             | bounded-write | —                                  | —                                  | Chat Context gateway method.                          |
| `chat.listActions`                      | chat             | read-only     | —                                  | —                                  | Chat ListActions gateway method.                      |
| `chat.new`                              | chat             | bounded-write | —                                  | —                                  | Chat New gateway method.                              |
| `chat.observerEvidence`                 | chat             | bounded-write | —                                  | —                                  | Chat ObserverEvidence gateway method.                 |
| `chat.saveMemory`                       | chat             | bounded-write | —                                  | —                                  | Chat SaveMemory gateway method.                       |
| `chat.screenEvidence`                   | chat             | bounded-write | —                                  | —                                  | Chat ScreenEvidence gateway method.                   |
| `chat.sessionContext`                   | chat             | bounded-write | —                                  | —                                  | Chat SessionContext gateway method.                   |
| `chat.sessionCreate`                    | chat             | bounded-write | —                                  | —                                  | Chat SessionCreate gateway method.                    |
| `chat.sessionDelete`                    | chat             | bounded-write | —                                  | —                                  | Chat SessionDelete gateway method.                    |
| `chat.sessionPin`                       | chat             | bounded-write | —                                  | —                                  | Chat SessionPin gateway method.                       |
| `chat.sessions`                         | chat             | bounded-write | —                                  | —                                  | Chat Sessions gateway method.                         |
| `chat.sessionsBulkDelete`               | chat             | bounded-write | —                                  | —                                  | Chat SessionsBulkDelete gateway method.               |
| `computerUse.approve`                   | computerUse      | bounded-write | —                                  | —                                  | ComputerUse Approve gateway method.                   |
| `computerUse.install`                   | computerUse      | bounded-write | —                                  | —                                  | ComputerUse Install gateway method.                   |
| `computerUse.revoke`                    | computerUse      | bounded-write | —                                  | —                                  | ComputerUse Revoke gateway method.                    |
| `config.externalFiles.get`              | config           | read-only     | —                                  | —                                  | Config ExternalFiles Get gateway method.              |
| `config.externalFiles.set`              | config           | bounded-write | —                                  | —                                  | Config ExternalFiles Set gateway method.              |
| `config.githubAccounts`                 | config           | bounded-write | —                                  | —                                  | Config GithubAccounts gateway method.                 |
| `config.pool`                           | config           | bounded-write | —                                  | —                                  | Config Pool gateway method.                           |
| `config.pool.raw`                       | config           | bounded-write | —                                  | —                                  | Config Pool Raw gateway method.                       |
| `config.pool.update`                    | config           | bounded-write | —                                  | —                                  | Config Pool Update gateway method.                    |
| `config.pools`                          | config           | bounded-write | —                                  | —                                  | Config Pools gateway method.                          |
| `config.project`                        | config           | bounded-write | —                                  | —                                  | Config Project gateway method.                        |
| `config.project.autoRecovery.update`    | config           | bounded-write | —                                  | —                                  | Config Project AutoRecovery Update gateway method.    |
| `config.project.backlog.update`         | config           | bounded-write | —                                  | —                                  | Config Project Backlog Update gateway method.         |
| `config.projects`                       | config           | bounded-write | —                                  | —                                  | Config Projects gateway method.                       |
| `config.sessionTransport.get`           | config           | read-only     | —                                  | —                                  | Config SessionTransport Get gateway method.           |
| `config.sessionTransport.set`           | config           | bounded-write | —                                  | —                                  | Config SessionTransport Set gateway method.           |
| `config.slot.update`                    | config           | bounded-write | —                                  | —                                  | Config Slot Update gateway method.                    |
| `config.templateOptions`                | config           | bounded-write | —                                  | —                                  | Config TemplateOptions gateway method.                |
| `config.templatePreview`                | config           | bounded-write | —                                  | —                                  | Config TemplatePreview gateway method.                |
| `config.templates`                      | config           | bounded-write | —                                  | —                                  | Config Templates gateway method.                      |
| `copilot.configure`                     | copilot          | bounded-write | —                                  | —                                  | Copilot Configure gateway method.                     |
| `copilot.formatInstruction`             | copilot          | bounded-write | —                                  | —                                  | Copilot FormatInstruction gateway method.             |
| `copilot.memory.append`                 | copilot          | bounded-write | —                                  | —                                  | Copilot Memory Append gateway method.                 |
| `copilot.memory.get`                    | copilot          | read-only     | —                                  | —                                  | Copilot Memory Get gateway method.                    |
| `copilot.memory.set`                    | copilot          | bounded-write | —                                  | —                                  | Copilot Memory Set gateway method.                    |
| `copilot.soul.get`                      | copilot          | read-only     | —                                  | —                                  | Copilot Soul Get gateway method.                      |
| `copilot.soul.set`                      | copilot          | bounded-write | —                                  | —                                  | Copilot Soul Set gateway method.                      |
| `copilot.start`                         | copilot          | bounded-write | —                                  | —                                  | Copilot Start gateway method.                         |
| `copilot.status`                        | copilot          | read-only     | —                                  | —                                  | Copilot Status gateway method.                        |
| `copilot.stop`                          | copilot          | bounded-write | —                                  | —                                  | Copilot Stop gateway method.                          |
| `credential.issue`                      | credential       | bounded-write | —                                  | —                                  | Credential Issue gateway method.                      |
| `credential.list`                       | credential       | read-only     | —                                  | —                                  | Credential List gateway method.                       |
| `credential.revoke`                     | credential       | bounded-write | —                                  | —                                  | Credential Revoke gateway method.                     |
| `decision.advice.analyze`               | decision         | bounded-write | —                                  | —                                  | Decision Advice Analyze gateway method.               |
| `decision.advice.get`                   | decision         | read-only     | —                                  | —                                  | Decision Advice Get gateway method.                   |
| `decision.list`                         | decision         | read-only     | —                                  | —                                  | Decision List gateway method.                         |
| `decision.resolve`                      | decision         | high-impact   | —                                  | —                                  | Decision Resolve gateway method.                      |
| `device.control.release`                | device           | lifecycle     | —                                  | —                                  | Device Control Release gateway method.                |
| `device.control.takeOver`               | device           | bounded-write | —                                  | —                                  | Device Control TakeOver gateway method.               |
| `device.input`                          | device           | bounded-write | —                                  | —                                  | Device Input gateway method.                          |
| `device.inventory.fleet`                | device           | bounded-write | —                                  | —                                  | Device Inventory Fleet gateway method.                |
| `device.tools.host`                     | device           | bounded-write | —                                  | —                                  | Device Tools Host gateway method.                     |
| `device.tools.ui`                       | device           | bounded-write | —                                  | —                                  | Device Tools Ui gateway method.                       |
| `diagnostics.fileTransfer.remoteE2e`    | diagnostics      | bounded-write | —                                  | —                                  | Diagnostics FileTransfer RemoteE2e gateway method.    |
| `diagnostics.fileTransfer.smoke`        | diagnostics      | bounded-write | —                                  | —                                  | Diagnostics FileTransfer Smoke gateway method.        |
| `diagnostics.run`                       | diagnostics      | bounded-write | —                                  | —                                  | Diagnostics Run gateway method.                       |
| `dispatch.candidates`                   | dispatch         | bounded-write | —                                  | —                                  | Dispatch Candidates gateway method.                   |
| `dispatch.matchProject`                 | dispatch         | bounded-write | —                                  | —                                  | Dispatch MatchProject gateway method.                 |
| `dispatch.pressureAdmission.get`        | dispatch         | read-only     | —                                  | —                                  | Dispatch PressureAdmission Get gateway method.        |
| `dispatch.pressureAdmission.setEnabled` | dispatch         | bounded-write | —                                  | —                                  | Dispatch PressureAdmission SetEnabled gateway method. |
| `dispatch.preview`                      | dispatch         | bounded-write | —                                  | —                                  | Dispatch Preview gateway method.                      |
| `dispatch.queue.add`                    | dispatch         | bounded-write | —                                  | —                                  | Dispatch Queue Add gateway method.                    |
| `dispatch.queue.list`                   | dispatch         | read-only     | —                                  | —                                  | Dispatch Queue List gateway method.                   |
| `dispatch.queue.remove`                 | dispatch         | bounded-write | —                                  | —                                  | Dispatch Queue Remove gateway method.                 |
| `dispatch.queue.removeOrphan`           | dispatch         | bounded-write | —                                  | —                                  | Dispatch Queue RemoveOrphan gateway method.           |
| `dispatch.queue.reorder`                | dispatch         | bounded-write | —                                  | —                                  | Dispatch Queue Reorder gateway method.                |
| `dispatch.queue.update`                 | dispatch         | bounded-write | —                                  | —                                  | Dispatch Queue Update gateway method.                 |
| `drop.compare`                          | drop             | bounded-write | —                                  | —                                  | Drop Compare gateway method.                          |
| `drop.delete`                           | drop             | high-impact   | —                                  | —                                  | Drop Delete gateway method.                           |
| `drop.list`                             | drop             | read-only     | —                                  | —                                  | Drop List gateway method.                             |
| `drop.push`                             | drop             | bounded-write | —                                  | —                                  | Drop Push gateway method.                             |
| `eval.archive.purge`                    | eval             | bounded-write | —                                  | —                                  | Eval Archive Purge gateway method.                    |
| `eval.bench.comparison.get`             | eval             | read-only     | —                                  | —                                  | Eval Bench Comparison Get gateway method.             |
| `eval.bench.get`                        | eval             | read-only     | —                                  | —                                  | Eval Bench Get gateway method.                        |
| `eval.coverage.preflight`               | eval             | read-only     | —                                  | —                                  | Eval Coverage Preflight gateway method.               |
| `eval.dataset.case.upsert`              | eval             | bounded-write | —                                  | —                                  | Eval Dataset Case Upsert gateway method.              |
| `eval.dataset.create`                   | eval             | bounded-write | —                                  | —                                  | Eval Dataset Create gateway method.                   |
| `eval.dataset.get`                      | eval             | read-only     | —                                  | —                                  | Eval Dataset Get gateway method.                      |
| `eval.dataset.list`                     | eval             | read-only     | —                                  | —                                  | Eval Dataset List gateway method.                     |
| `eval.dataset.update`                   | eval             | bounded-write | —                                  | —                                  | Eval Dataset Update gateway method.                   |
| `eval.experiment.create`                | eval             | bounded-write | —                                  | —                                  | Eval Experiment Create gateway method.                |
| `eval.suite.cap.get`                    | eval             | read-only     | —                                  | —                                  | Eval Suite Cap Get gateway method.                    |
| `eval.suite.cap.update`                 | eval             | bounded-write | —                                  | —                                  | Eval Suite Cap Update gateway method.                 |
| `eval.trial.debrief`                    | eval             | bounded-write | —                                  | —                                  | Eval Trial Debrief gateway method.                    |
| `eval.trial.result.get`                 | eval             | read-only     | —                                  | —                                  | Eval Trial Result Get gateway method.                 |
| `eval.trial.start`                      | eval             | bounded-write | —                                  | —                                  | Eval Trial Start gateway method.                      |
| `family.observability.get`              | family           | read-only     | —                                  | —                                  | Family Observability Get gateway method.              |
| `family.report.generate`                | family           | bounded-write | —                                  | —                                  | Family Report Generate gateway method.                |
| `file.transfer.cancel`                  | file             | bounded-write | —                                  | —                                  | File Transfer Cancel gateway method.                  |
| `file.transfer.list`                    | file             | read-only     | —                                  | —                                  | File Transfer List gateway method.                    |
| `file.transfer.smoke`                   | file             | bounded-write | —                                  | —                                  | File Transfer Smoke gateway method.                   |
| `finetune.exportDPO`                    | finetune         | bounded-write | —                                  | —                                  | Finetune ExportDPO gateway method.                    |
| `finetune.exportSFT`                    | finetune         | bounded-write | —                                  | —                                  | Finetune ExportSFT gateway method.                    |
| `finetune.index`                        | finetune         | bounded-write | —                                  | —                                  | Finetune Index gateway method.                        |
| `fleet.health.get`                      | fleet            | read-only     | —                                  | —                                  | Fleet Health Get gateway method.                      |
| `fleet.health.refresh`                  | fleet            | bounded-write | —                                  | —                                  | Fleet Health Refresh gateway method.                  |
| `fleet.prSummary`                       | fleet            | bounded-write | —                                  | —                                  | Fleet PrSummary gateway method.                       |
| `fleet.refresh`                         | fleet            | bounded-write | —                                  | —                                  | Fleet Refresh gateway method.                         |
| `fleet.refreshSlots`                    | fleet            | bounded-write | —                                  | —                                  | Fleet RefreshSlots gateway method.                    |
| `fleet.refreshSlots.cancel`             | fleet            | bounded-write | —                                  | —                                  | Fleet RefreshSlots Cancel gateway method.             |
| `fleet.status`                          | fleet            | read-only     | —                                  | —                                  | Fleet Status gateway method.                          |
| `fleet.worktrees.prune`                 | fleet            | bounded-write | —                                  | —                                  | Fleet Worktrees Prune gateway method.                 |
| `fs.delete`                             | fs               | high-impact   | —                                  | —                                  | Fs Delete gateway method.                             |
| `fs.hash`                               | fs               | bounded-write | —                                  | —                                  | Fs Hash gateway method.                               |
| `fs.index`                              | fs               | read-only     | —                                  | —                                  | Fs Index gateway method.                              |
| `fs.list`                               | fs               | read-only     | —                                  | —                                  | Fs List gateway method.                               |
| `fs.mkdir`                              | fs               | bounded-write | —                                  | —                                  | Fs Mkdir gateway method.                              |
| `fs.read`                               | fs               | read-only     | —                                  | —                                  | Fs Read gateway method.                               |
| `fs.rename`                             | fs               | bounded-write | —                                  | —                                  | Fs Rename gateway method.                             |
| `fs.reveal`                             | fs               | bounded-write | —                                  | —                                  | Fs Reveal gateway method.                             |
| `fs.write`                              | fs               | bounded-write | —                                  | —                                  | Fs Write gateway method.                              |
| `gateway.doctor`                        | gateway          | read-only     | —                                  | —                                  | Gateway Doctor gateway method.                        |
| `gateway.drain`                         | gateway          | bounded-write | —                                  | —                                  | Gateway Drain gateway method.                         |
| `gateway.performance.get`               | gateway          | read-only     | —                                  | —                                  | Gateway Performance Get gateway method.               |
| `gateway.performance.report`            | gateway          | bounded-write | —                                  | —                                  | Gateway Performance Report gateway method.            |
| `gateway.ping`                          | gateway          | read-only     | —                                  | —                                  | Gateway Ping gateway method.                          |
| `gateway.status`                        | gateway          | read-only     | —                                  | —                                  | Gateway Status gateway method.                        |
| `gateway.update`                        | gateway          | bounded-write | —                                  | —                                  | Gateway Update gateway method.                        |
| `git.branchDiff`                        | git              | bounded-write | —                                  | —                                  | Git BranchDiff gateway method.                        |
| `git.diff`                              | git              | bounded-write | —                                  | —                                  | Git Diff gateway method.                              |
| `git.discard`                           | git              | high-impact   | —                                  | —                                  | Git Discard gateway method.                           |
| `git.log`                               | git              | bounded-write | —                                  | —                                  | Git Log gateway method.                               |
| `git.show`                              | git              | bounded-write | —                                  | —                                  | Git Show gateway method.                              |
| `git.stage`                             | git              | bounded-write | —                                  | —                                  | Git Stage gateway method.                             |
| `git.status`                            | git              | read-only     | —                                  | —                                  | Git Status gateway method.                            |
| `git.unstage`                           | git              | bounded-write | —                                  | —                                  | Git Unstage gateway method.                           |
| `improvement.apply`                     | improvement      | bounded-write | —                                  | —                                  | Improvement Apply gateway method.                     |
| `improvement.chat`                      | improvement      | bounded-write | —                                  | —                                  | Improvement Chat gateway method.                      |
| `intelligence.actions.summary`          | intelligence     | bounded-write | —                                  | —                                  | Intelligence Actions Summary gateway method.          |
| `intelligence.triage.analyze`           | intelligence     | bounded-write | —                                  | —                                  | Intelligence Triage Analyze gateway method.           |
| `intelligence.triage.feedback`          | intelligence     | bounded-write | —                                  | —                                  | Intelligence Triage Feedback gateway method.          |
| `intelligence.triage.get`               | intelligence     | read-only     | —                                  | —                                  | Intelligence Triage Get gateway method.               |
| `llm.auth.add`                          | llm              | bounded-write | —                                  | —                                  | Llm Auth Add gateway method.                          |
| `llm.auth.import`                       | llm              | bounded-write | —                                  | —                                  | Llm Auth Import gateway method.                       |
| `llm.auth.list`                         | llm              | read-only     | —                                  | —                                  | Llm Auth List gateway method.                         |
| `llm.auth.login`                        | llm              | bounded-write | —                                  | —                                  | Llm Auth Login gateway method.                        |
| `llm.auth.refresh`                      | llm              | bounded-write | —                                  | —                                  | Llm Auth Refresh gateway method.                      |
| `llm.auth.remove`                       | llm              | bounded-write | —                                  | —                                  | Llm Auth Remove gateway method.                       |
| `llm.auth.test`                         | llm              | bounded-write | —                                  | —                                  | Llm Auth Test gateway method.                         |
| `llm.config.get`                        | llm              | read-only     | —                                  | —                                  | Llm Config Get gateway method.                        |
| `llm.config.set`                        | llm              | bounded-write | —                                  | —                                  | Llm Config Set gateway method.                        |
| `llm.tiers`                             | llm              | bounded-write | —                                  | —                                  | Llm Tiers gateway method.                             |
| `machine.pause.execute`                 | machine          | lifecycle     | —                                  | —                                  | Machine Pause Execute gateway method.                 |
| `machine.pause.preview`                 | machine          | lifecycle     | —                                  | —                                  | Machine Pause Preview gateway method.                 |
| `machine.pause.restore`                 | machine          | lifecycle     | —                                  | —                                  | Machine Pause Restore gateway method.                 |
| `machine.pause.status`                  | machine          | lifecycle     | —                                  | —                                  | Machine Pause Status gateway method.                  |
| `member.node.list`                      | member           | read-only     | —                                  | —                                  | Member Node List gateway method.                      |
| `member.pr.list`                        | member           | read-only     | —                                  | —                                  | Member Pr List gateway method.                        |
| `member.review.list`                    | member           | read-only     | —                                  | —                                  | Member Review List gateway method.                    |
| `native.node.listDir`                   | native           | read-only     | —                                  | —                                  | Native Node ListDir gateway method.                   |
| `native.profile.add`                    | native           | bounded-write | —                                  | —                                  | Native Profile Add gateway method.                    |
| `native.profile.list`                   | native           | read-only     | —                                  | —                                  | Native Profile List gateway method.                   |
| `native.profile.remove`                 | native           | bounded-write | —                                  | —                                  | Native Profile Remove gateway method.                 |
| `native.profile.status`                 | native           | read-only     | —                                  | —                                  | Native Profile Status gateway method.                 |
| `native.session.attachment.read`        | native           | read-only     | —                                  | —                                  | Native Session Attachment Read gateway method.        |
| `native.session.attachment.upload`      | native           | bounded-write | —                                  | —                                  | Native Session Attachment Upload gateway method.      |
| `native.session.cancel`                 | native           | bounded-write | —                                  | —                                  | Native Session Cancel gateway method.                 |
| `native.session.cardReceipts.get`       | native           | read-only     | —                                  | —                                  | Native Session CardReceipts Get gateway method.       |
| `native.session.cardReceipts.update`    | native           | bounded-write | —                                  | —                                  | Native Session CardReceipts Update gateway method.    |
| `native.session.catalog`                | native           | bounded-write | —                                  | —                                  | Native Session Catalog gateway method.                |
| `native.session.close`                  | native           | bounded-write | —                                  | —                                  | Native Session Close gateway method.                  |
| `native.session.continueWorker`         | native           | bounded-write | —                                  | —                                  | Native Session ContinueWorker gateway method.         |
| `native.session.create`                 | native           | bounded-write | —                                  | —                                  | Native Session Create gateway method.                 |
| `native.session.editQueued`             | native           | bounded-write | —                                  | —                                  | Native Session EditQueued gateway method.             |
| `native.session.ensure`                 | native           | bounded-write | —                                  | —                                  | Native Session Ensure gateway method.                 |
| `native.session.interrupt`              | native           | bounded-write | —                                  | —                                  | Native Session Interrupt gateway method.              |
| `native.session.links.update`           | native           | bounded-write | —                                  | —                                  | Native Session Links Update gateway method.           |
| `native.session.list`                   | native           | read-only     | —                                  | —                                  | Native Session List gateway method.                   |
| `native.session.outline.get`            | native           | read-only     | —                                  | —                                  | Native Session Outline Get gateway method.            |
| `native.session.outline.update`         | native           | bounded-write | —                                  | —                                  | Native Session Outline Update gateway method.         |
| `native.session.read`                   | native           | read-only     | —                                  | —                                  | Native Session Read gateway method.                   |
| `native.session.rename`                 | native           | bounded-write | —                                  | —                                  | Native Session Rename gateway method.                 |
| `native.session.respond`                | native           | bounded-write | —                                  | —                                  | Native Session Respond gateway method.                |
| `native.session.restoreFiles`           | native           | bounded-write | —                                  | —                                  | Native Session RestoreFiles gateway method.           |
| `native.session.search`                 | native           | bounded-write | —                                  | —                                  | Native Session Search gateway method.                 |
| `native.session.send`                   | native           | bounded-write | —                                  | —                                  | Native Session Send gateway method.                   |
| `native.session.setApprovalMode`        | native           | bounded-write | —                                  | —                                  | Native Session SetApprovalMode gateway method.        |
| `native.session.setModel`               | native           | bounded-write | —                                  | —                                  | Native Session SetModel gateway method.               |
| `native.session.steerAllQueued`         | native           | bounded-write | —                                  | —                                  | Native Session SteerAllQueued gateway method.         |
| `native.session.subagent.read`          | native           | read-only     | —                                  | —                                  | Native Session Subagent Read gateway method.          |
| `native.session.subscribe`              | native           | bounded-write | —                                  | —                                  | Native Session Subscribe gateway method.              |
| `native.session.switchProfile`          | native           | bounded-write | —                                  | —                                  | Native Session SwitchProfile gateway method.          |
| `native.session.task.attach`            | native           | bounded-write | —                                  | —                                  | Native Session Task Attach gateway method.            |
| `native.session.tmuxLinks.update`       | native           | bounded-write | —                                  | —                                  | Native Session TmuxLinks Update gateway method.       |
| `native.session.turn.diff`              | native           | bounded-write | —                                  | —                                  | Native Session Turn Diff gateway method.              |
| `native.session.unsubscribe`            | native           | bounded-write | —                                  | —                                  | Native Session Unsubscribe gateway method.            |
| `native.session.watch.cancel`           | native           | bounded-write | —                                  | —                                  | Native Session Watch Cancel gateway method.           |
| `native.session.watch.create`           | native           | bounded-write | —                                  | —                                  | Native Session Watch Create gateway method.           |
| `native.session.watch.list`             | native           | read-only     | —                                  | —                                  | Native Session Watch List gateway method.             |
| `native.session.work.read`              | native           | read-only     | —                                  | —                                  | Native Session Work Read gateway method.              |
| `native.session.workspace.changes`      | native           | bounded-write | —                                  | —                                  | Native Session Workspace Changes gateway method.      |
| `native.session.workspace.diff`         | native           | bounded-write | —                                  | —                                  | Native Session Workspace Diff gateway method.         |
| `native.session.workspace.index`        | native           | read-only     | —                                  | —                                  | Native Session Workspace Index gateway method.        |
| `native.session.workspace.list`         | native           | read-only     | —                                  | —                                  | Native Session Workspace List gateway method.         |
| `native.session.workspace.read`         | native           | read-only     | —                                  | —                                  | Native Session Workspace Read gateway method.         |
| `native.session.workspace.resolve`      | native           | high-impact   | —                                  | —                                  | Native Session Workspace Resolve gateway method.      |
| `node.drain`                            | node             | bounded-write | —                                  | —                                  | Node Drain gateway method.                            |
| `node.enrollment.approve`               | node             | bounded-write | —                                  | —                                  | Node Enrollment Approve gateway method.               |
| `node.enrollment.create`                | node             | bounded-write | —                                  | —                                  | Node Enrollment Create gateway method.                |
| `node.enrollment.leave`                 | node             | bounded-write | —                                  | —                                  | Node Enrollment Leave gateway method.                 |
| `node.enrollment.list`                  | node             | read-only     | —                                  | —                                  | Node Enrollment List gateway method.                  |
| `node.enrollment.redeem`                | node             | bounded-write | —                                  | —                                  | Node Enrollment Redeem gateway method.                |
| `node.enrollment.revoke`                | node             | bounded-write | —                                  | —                                  | Node Enrollment Revoke gateway method.                |
| `node.health`                           | node             | bounded-write | —                                  | —                                  | Node Health gateway method.                           |
| `node.health.all`                       | node             | bounded-write | —                                  | —                                  | Node Health All gateway method.                       |
| `nodes.deploy`                          | nodes            | bounded-write | —                                  | —                                  | Nodes Deploy gateway method.                          |
| `nodes.list`                            | nodes            | read-only     | —                                  | —                                  | Nodes List gateway method.                            |
| `operator.pins.get`                     | operator         | read-only     | —                                  | —                                  | Operator Pins Get gateway method.                     |
| `operator.pins.set`                     | operator         | bounded-write | —                                  | —                                  | Operator Pins Set gateway method.                     |
| `operator.prefs.get`                    | operator         | read-only     | —                                  | —                                  | Operator Prefs Get gateway method.                    |
| `operator.prefs.set`                    | operator         | bounded-write | —                                  | —                                  | Operator Prefs Set gateway method.                    |
| `operator.quickAsks.get`                | operator         | read-only     | —                                  | —                                  | Operator QuickAsks Get gateway method.                |
| `operator.quickAsks.set`                | operator         | bounded-write | —                                  | —                                  | Operator QuickAsks Set gateway method.                |
| `operator.snapshot`                     | operator         | bounded-write | —                                  | —                                  | Operator Snapshot gateway method.                     |
| `packs.autoUpdate.status`               | packs            | read-only     | —                                  | —                                  | Packs AutoUpdate Status gateway method.               |
| `pairing.candidates`                    | pairing          | bounded-write | —                                  | —                                  | Pairing Candidates gateway method.                    |
| `pairing.create`                        | pairing          | bounded-write | —                                  | —                                  | Pairing Create gateway method.                        |
| `pairing.createSelf`                    | pairing          | bounded-write | —                                  | —                                  | Pairing CreateSelf gateway method.                    |
| `pairing.exchange`                      | pairing          | bounded-write | —                                  | —                                  | Pairing Exchange gateway method.                      |
| `pr.addComment`                         | pr               | bounded-write | —                                  | —                                  | Pr AddComment gateway method.                         |
| `pr.deleteComment`                      | pr               | high-impact   | —                                  | —                                  | Pr DeleteComment gateway method.                      |
| `pr.editComment`                        | pr               | bounded-write | —                                  | —                                  | Pr EditComment gateway method.                        |
| `pr.forSlot`                            | pr               | bounded-write | —                                  | —                                  | Pr ForSlot gateway method.                            |
| `pr.list`                               | pr               | read-only     | —                                  | —                                  | Pr List gateway method.                               |
| `pr.monitor`                            | pr               | bounded-write | —                                  | —                                  | Pr Monitor gateway method.                            |
| `pr.resolveThread`                      | pr               | high-impact   | —                                  | —                                  | Pr ResolveThread gateway method.                      |
| `pr.reviewComments`                     | pr               | bounded-write | —                                  | —                                  | Pr ReviewComments gateway method.                     |
| `pr.status`                             | pr               | read-only     | —                                  | —                                  | Pr Status gateway method.                             |
| `pr.submitReview`                       | pr               | bounded-write | —                                  | —                                  | Pr SubmitReview gateway method.                       |
| `prPush.acknowledge`                    | prPush           | bounded-write | —                                  | —                                  | PrPush Acknowledge gateway method.                    |
| `prPush.list`                           | prPush           | read-only     | —                                  | —                                  | PrPush List gateway method.                           |
| `prPush.register`                       | prPush           | bounded-write | —                                  | —                                  | PrPush Register gateway method.                       |
| `prPush.unregister`                     | prPush           | bounded-write | —                                  | —                                  | PrPush Unregister gateway method.                     |
| `prReview.cancel`                       | prReview         | bounded-write | —                                  | —                                  | PrReview Cancel gateway method.                       |
| `prReview.get`                          | prReview         | read-only     | —                                  | —                                  | PrReview Get gateway method.                          |
| `prReview.held.accept`                  | prReview         | bounded-write | —                                  | —                                  | PrReview Held Accept gateway method.                  |
| `prReview.held.decline`                 | prReview         | bounded-write | —                                  | —                                  | PrReview Held Decline gateway method.                 |
| `prReview.held.list`                    | prReview         | read-only     | —                                  | —                                  | PrReview Held List gateway method.                    |
| `prReview.publish`                      | prReview         | bounded-write | —                                  | —                                  | PrReview Publish gateway method.                      |
| `prReview.request`                      | prReview         | bounded-write | —                                  | —                                  | PrReview Request gateway method.                      |
| `prReview.submit`                       | prReview         | bounded-write | —                                  | —                                  | PrReview Submit gateway method.                       |
| `prRules.accept`                        | prRules          | bounded-write | —                                  | —                                  | PrRules Accept gateway method.                        |
| `prRules.acknowledgeAction`             | prRules          | bounded-write | —                                  | —                                  | PrRules AcknowledgeAction gateway method.             |
| `prRules.defer`                         | prRules          | bounded-write | —                                  | —                                  | PrRules Defer gateway method.                         |
| `prRules.list`                          | prRules          | read-only     | —                                  | —                                  | PrRules List gateway method.                          |
| `prRules.preview`                       | prRules          | bounded-write | —                                  | —                                  | PrRules Preview gateway method.                       |
| `prRules.projectImport`                 | prRules          | bounded-write | —                                  | —                                  | PrRules ProjectImport gateway method.                 |
| `prRules.ruleSave`                      | prRules          | bounded-write | —                                  | —                                  | PrRules RuleSave gateway method.                      |
| `prRules.scan`                          | prRules          | bounded-write | —                                  | —                                  | PrRules Scan gateway method.                          |
| `prRules.setEnabled`                    | prRules          | bounded-write | —                                  | —                                  | PrRules SetEnabled gateway method.                    |
| `prRules.teamSave`                      | prRules          | bounded-write | —                                  | —                                  | PrRules TeamSave gateway method.                      |
| `prWatch.acknowledge`                   | prWatch          | bounded-write | —                                  | —                                  | PrWatch Acknowledge gateway method.                   |
| `prWatch.configure`                     | prWatch          | bounded-write | —                                  | —                                  | PrWatch Configure gateway method.                     |
| `prWatch.escalate`                      | prWatch          | bounded-write | —                                  | —                                  | PrWatch Escalate gateway method.                      |
| `prWatch.get`                           | prWatch          | read-only     | —                                  | —                                  | PrWatch Get gateway method.                           |
| `prWatch.handoff`                       | prWatch          | bounded-write | —                                  | —                                  | PrWatch Handoff gateway method.                       |
| `prWatch.lifecycle`                     | prWatch          | bounded-write | —                                  | —                                  | PrWatch Lifecycle gateway method.                     |
| `prWatch.list`                          | prWatch          | read-only     | —                                  | —                                  | PrWatch List gateway method.                          |
| `prWatch.projectPolicy.set`             | prWatch          | bounded-write | —                                  | —                                  | PrWatch ProjectPolicy Set gateway method.             |
| `prWatch.pruneWorkspace`                | prWatch          | bounded-write | —                                  | —                                  | PrWatch PruneWorkspace gateway method.                |
| `prWatch.refresh`                       | prWatch          | bounded-write | —                                  | —                                  | PrWatch Refresh gateway method.                       |
| `prWatch.repair`                        | prWatch          | bounded-write | —                                  | —                                  | PrWatch Repair gateway method.                        |
| `prWatch.subscribe`                     | prWatch          | bounded-write | —                                  | —                                  | PrWatch Subscribe gateway method.                     |
| `principal.bindNativeOwner`             | principal        | bounded-write | —                                  | —                                  | Principal BindNativeOwner gateway method.             |
| `principal.create`                      | principal        | bounded-write | —                                  | —                                  | Principal Create gateway method.                      |
| `principal.grant`                       | principal        | bounded-write | —                                  | —                                  | Principal Grant gateway method.                       |
| `principal.list`                        | principal        | read-only     | —                                  | —                                  | Principal List gateway method.                        |
| `principal.retire`                      | principal        | bounded-write | —                                  | —                                  | Principal Retire gateway method.                      |
| `principal.reuseRetiredId`              | principal        | bounded-write | —                                  | —                                  | Principal ReuseRetiredId gateway method.              |
| `principal.revokeRole`                  | principal        | bounded-write | —                                  | —                                  | Principal RevokeRole gateway method.                  |
| `project.checkUpdates`                  | project          | bounded-write | —                                  | —                                  | Project CheckUpdates gateway method.                  |
| `project.export`                        | project          | bounded-write | —                                  | —                                  | Project Export gateway method.                        |
| `project.import`                        | project          | high-impact   | —                                  | —                                  | Project Import gateway method.                        |
| `project.integrationStatus`             | project          | read-only     | `ProjectIntegrationMaturityParams` | `ProjectIntegrationMaturityResult` | Project IntegrationStatus gateway method.             |
| `project.operation`                     | project          | read-only     | —                                  | —                                  | Project Operation gateway method.                     |
| `project.sourceStatus`                  | project          | read-only     | —                                  | —                                  | Project SourceStatus gateway method.                  |
| `project.update`                        | project          | high-impact   | —                                  | —                                  | Project Update gateway method.                        |
| `providerAccounts.resetOptions`         | providerAccounts | bounded-write | —                                  | —                                  | ProviderAccounts ResetOptions gateway method.         |
| `providerAccounts.snapshot`             | providerAccounts | bounded-write | —                                  | —                                  | ProviderAccounts Snapshot gateway method.             |
| `providerAccounts.useReset`             | providerAccounts | bounded-write | —                                  | —                                  | ProviderAccounts UseReset gateway method.             |
| `recipe.cancel`                         | recipe           | bounded-write | —                                  | —                                  | Recipe Cancel gateway method.                         |
| `recipe.command`                        | recipe           | bounded-write | —                                  | —                                  | Recipe Command gateway method.                        |
| `recipe.projectHookCommand`             | recipe           | bounded-write | —                                  | —                                  | Recipe ProjectHookCommand gateway method.             |
| `recipe.projectHookRun`                 | recipe           | bounded-write | —                                  | —                                  | Recipe ProjectHookRun gateway method.                 |
| `recipe.rerun`                          | recipe           | bounded-write | —                                  | —                                  | Recipe Rerun gateway method.                          |
| `resource.cleanup`                      | resource         | bounded-write | —                                  | —                                  | Resource Cleanup gateway method.                      |
| `resource.control`                      | resource         | bounded-write | —                                  | —                                  | Resource Control gateway method.                      |
| `resource.device.inventory`             | resource         | read-only     | —                                  | —                                  | Resource Device Inventory gateway method.             |
| `resource.health`                       | resource         | bounded-write | —                                  | —                                  | Resource Health gateway method.                       |
| `resource.list`                         | resource         | read-only     | —                                  | —                                  | Resource List gateway method.                         |
| `resource.observers.replace`            | resource         | bounded-write | —                                  | —                                  | Resource Observers Replace gateway method.            |
| `resource.pressure.history`             | resource         | read-only     | —                                  | —                                  | Resource Pressure History gateway method.             |
| `resource.pressure.snapshot`            | resource         | bounded-write | —                                  | —                                  | Resource Pressure Snapshot gateway method.            |
| `resource.watch.setEnabled`             | resource         | bounded-write | —                                  | —                                  | Resource Watch SetEnabled gateway method.             |
| `roadmap.delete`                        | roadmap          | high-impact   | —                                  | —                                  | Roadmap Delete gateway method.                        |
| `roadmap.get`                           | roadmap          | read-only     | —                                  | —                                  | Roadmap Get gateway method.                           |
| `roadmap.list`                          | roadmap          | read-only     | —                                  | —                                  | Roadmap List gateway method.                          |
| `roadmap.promote`                       | roadmap          | bounded-write | —                                  | —                                  | Roadmap Promote gateway method.                       |
| `roadmap.promotionDraft.get`            | roadmap          | read-only     | —                                  | —                                  | Roadmap PromotionDraft Get gateway method.            |
| `roadmap.promotionDraft.list`           | roadmap          | read-only     | —                                  | —                                  | Roadmap PromotionDraft List gateway method.           |
| `roadmap.promotionDraft.save`           | roadmap          | bounded-write | —                                  | —                                  | Roadmap PromotionDraft Save gateway method.           |
| `roadmap.prompt.get`                    | roadmap          | read-only     | —                                  | —                                  | Roadmap Prompt Get gateway method.                    |
| `roadmap.refine`                        | roadmap          | bounded-write | —                                  | —                                  | Roadmap Refine gateway method.                        |
| `roadmap.refinementSession.get`         | roadmap          | read-only     | —                                  | —                                  | Roadmap RefinementSession Get gateway method.         |
| `roadmap.save`                          | roadmap          | bounded-write | —                                  | —                                  | Roadmap Save gateway method.                          |
| `run.activateOnSlot`                    | run              | bounded-write | —                                  | —                                  | Run ActivateOnSlot gateway method.                    |
| `run.adopt`                             | run              | bounded-write | —                                  | —                                  | Run Adopt gateway method.                             |
| `run.adoptPublishedPr`                  | run              | bounded-write | —                                  | —                                  | Run AdoptPublishedPr gateway method.                  |
| `run.archive`                           | run              | bounded-write | —                                  | —                                  | Run Archive gateway method.                           |
| `run.attestBeforeAttempt`               | run              | bounded-write | —                                  | —                                  | Run AttestBeforeAttempt gateway method.               |
| `run.autoRecovery.stop`                 | run              | bounded-write | —                                  | —                                  | Run AutoRecovery Stop gateway method.                 |
| `run.backfillSummaries`                 | run              | bounded-write | —                                  | —                                  | Run BackfillSummaries gateway method.                 |
| `run.bulkDelete`                        | run              | bounded-write | —                                  | —                                  | Run BulkDelete gateway method.                        |
| `run.bundle.export`                     | run              | bounded-write | —                                  | —                                  | Run Bundle Export gateway method.                     |
| `run.bundle.import`                     | run              | bounded-write | —                                  | —                                  | Run Bundle Import gateway method.                     |
| `run.bundle.list`                       | run              | read-only     | —                                  | —                                  | Run Bundle List gateway method.                       |
| `run.bundle.retain`                     | run              | bounded-write | —                                  | —                                  | Run Bundle Retain gateway method.                     |
| `run.cancel`                            | run              | bounded-write | —                                  | —                                  | Run Cancel gateway method.                            |
| `run.ciWatch.poke`                      | run              | bounded-write | —                                  | —                                  | Run CiWatch Poke gateway method.                      |
| `run.cleanup`                           | run              | bounded-write | —                                  | —                                  | Run Cleanup gateway method.                           |
| `run.close`                             | run              | bounded-write | —                                  | —                                  | Run Close gateway method.                             |
| `run.contextBundle`                     | run              | bounded-write | —                                  | —                                  | Run ContextBundle gateway method.                     |
| `run.create`                            | run              | bounded-write | —                                  | —                                  | Run Create gateway method.                            |
| `run.createNative`                      | run              | bounded-write | —                                  | —                                  | Run CreateNative gateway method.                      |
| `run.delete`                            | run              | high-impact   | —                                  | —                                  | Run Delete gateway method.                            |
| `run.episode.recapture`                 | run              | bounded-write | —                                  | —                                  | Run Episode Recapture gateway method.                 |
| `run.extendReviewBudget`                | run              | bounded-write | —                                  | —                                  | Run ExtendReviewBudget gateway method.                |
| `run.forSlot`                           | run              | bounded-write | —                                  | —                                  | Run ForSlot gateway method.                           |
| `run.forceComplete`                     | run              | bounded-write | —                                  | —                                  | Run ForceComplete gateway method.                     |
| `run.get`                               | run              | read-only     | —                                  | —                                  | Run Get gateway method.                               |
| `run.getGrade`                          | run              | read-only     | —                                  | —                                  | Run GetGrade gateway method.                          |
| `run.grade`                             | run              | bounded-write | —                                  | —                                  | Run Grade gateway method.                             |
| `run.grade.external.record`             | run              | bounded-write | —                                  | —                                  | Run Grade External Record gateway method.             |
| `run.interactiveDev.resolve`            | run              | high-impact   | —                                  | —                                  | Run InteractiveDev Resolve gateway method.            |
| `run.interview.record`                  | run              | bounded-write | —                                  | —                                  | Run Interview Record gateway method.                  |
| `run.linkedTickets.set`                 | run              | bounded-write | —                                  | —                                  | Run LinkedTickets Set gateway method.                 |
| `run.list`                              | run              | read-only     | —                                  | —                                  | Run List gateway method.                              |
| `run.overrideClaim`                     | run              | bounded-write | —                                  | —                                  | Run OverrideClaim gateway method.                     |
| `run.pause`                             | run              | lifecycle     | —                                  | —                                  | Run Pause gateway method.                             |
| `run.probeWorkerSignal`                 | run              | bounded-write | —                                  | —                                  | Run ProbeWorkerSignal gateway method.                 |
| `run.proposeImprovement`                | run              | bounded-write | —                                  | —                                  | Run ProposeImprovement gateway method.                |
| `run.recipeRunsForRun`                  | run              | bounded-write | —                                  | —                                  | Run RecipeRunsForRun gateway method.                  |
| `run.recipeRunsForSlot`                 | run              | bounded-write | —                                  | —                                  | Run RecipeRunsForSlot gateway method.                 |
| `run.recoveryProposal`                  | run              | bounded-write | —                                  | —                                  | Run RecoveryProposal gateway method.                  |
| `run.refreshMirror`                     | run              | bounded-write | —                                  | —                                  | Run RefreshMirror gateway method.                     |
| `run.refreshPublishPackage`             | run              | bounded-write | —                                  | —                                  | Run RefreshPublishPackage gateway method.             |
| `run.refreshPublishedEvidence`          | run              | bounded-write | —                                  | —                                  | Run RefreshPublishedEvidence gateway method.          |
| `run.refreshReviewGate`                 | run              | bounded-write | —                                  | —                                  | Run RefreshReviewGate gateway method.                 |
| `run.rehydratePrNumber`                 | run              | bounded-write | —                                  | —                                  | Run RehydratePrNumber gateway method.                 |
| `run.replayStep`                        | run              | bounded-write | —                                  | —                                  | Run ReplayStep gateway method.                        |
| `run.rereviewLatestHead`                | run              | bounded-write | —                                  | —                                  | Run RereviewLatestHead gateway method.                |
| `run.resolveDecision`                   | run              | high-impact   | —                                  | —                                  | Run ResolveDecision gateway method.                   |
| `run.resume`                            | run              | lifecycle     | —                                  | —                                  | Run Resume gateway method.                            |
| `run.review`                            | run              | bounded-write | —                                  | —                                  | Run Review gateway method.                            |
| `run.reviewVisualClaim`                 | run              | bounded-write | —                                  | —                                  | Run ReviewVisualClaim gateway method.                 |
| `run.searchArtifacts`                   | run              | read-only     | `RunArtifactSearchParams`          | `RunArtifactSearchResult`          | Run SearchArtifacts gateway method.                   |
| `run.sessionCommand`                    | run              | bounded-write | —                                  | —                                  | Run SessionCommand gateway method.                    |
| `run.slotHistory`                       | run              | bounded-write | —                                  | —                                  | Run SlotHistory gateway method.                       |
| `run.tags.list`                         | run              | read-only     | —                                  | —                                  | Run Tags List gateway method.                         |
| `run.tags.set`                          | run              | bounded-write | —                                  | —                                  | Run Tags Set gateway method.                          |
| `runner.modelCatalog`                   | runner           | bounded-write | —                                  | —                                  | Runner ModelCatalog gateway method.                   |
| `runner.visibleModels.get`              | runner           | read-only     | —                                  | —                                  | Runner VisibleModels Get gateway method.              |
| `runner.visibleModels.set`              | runner           | bounded-write | —                                  | —                                  | Runner VisibleModels Set gateway method.              |
| `runtime.capability.acquire`            | runtime          | bounded-write | —                                  | —                                  | Runtime Capability Acquire gateway method.            |
| `runtime.capability.claims`             | runtime          | read-only     | —                                  | —                                  | Runtime Capability Claims gateway method.             |
| `runtime.capability.list`               | runtime          | read-only     | —                                  | —                                  | Runtime Capability List gateway method.               |
| `runtime.capability.release`            | runtime          | lifecycle     | —                                  | —                                  | Runtime Capability Release gateway method.            |
| `runtime.capability.retryClean`         | runtime          | bounded-write | —                                  | —                                  | Runtime Capability RetryClean gateway method.         |
| `runtime.capability.status`             | runtime          | read-only     | —                                  | —                                  | Runtime Capability Status gateway method.             |
| `runtime.capability.stopWarm`           | runtime          | bounded-write | —                                  | —                                  | Runtime Capability StopWarm gateway method.           |
| `runtime.posture.apply`                 | runtime          | bounded-write | —                                  | —                                  | Runtime Posture Apply gateway method.                 |
| `runtime.posture.preview`               | runtime          | bounded-write | —                                  | —                                  | Runtime Posture Preview gateway method.               |
| `runtime.posture.status`                | runtime          | read-only     | —                                  | —                                  | Runtime Posture Status gateway method.                |
| `screen.requestIdr`                     | screen           | bounded-write | —                                  | —                                  | Screen RequestIdr gateway method.                     |
| `screen.subscribe`                      | screen           | bounded-write | —                                  | —                                  | Screen Subscribe gateway method.                      |
| `screen.thumbnail`                      | screen           | bounded-write | —                                  | —                                  | Screen Thumbnail gateway method.                      |
| `screen.unsubscribe`                    | screen           | bounded-write | —                                  | —                                  | Screen Unsubscribe gateway method.                    |
| `search.query`                          | search           | bounded-write | —                                  | —                                  | Search Query gateway method.                          |
| `slot.action.list`                      | slot             | read-only     | —                                  | —                                  | Slot Action List gateway method.                      |
| `slot.action.run`                       | slot             | bounded-write | —                                  | —                                  | Slot Action Run gateway method.                       |
| `slot.autoRefresh`                      | slot             | bounded-write | —                                  | —                                  | Slot AutoRefresh gateway method.                      |
| `slot.captureScreenshot`                | slot             | bounded-write | —                                  | —                                  | Slot CaptureScreenshot gateway method.                |
| `slot.check`                            | slot             | bounded-write | `SlotCheckParams`                  | `SlotCheckResult`                  | Slot Check gateway method.                            |
| `slot.claimManual`                      | slot             | bounded-write | —                                  | —                                  | Slot ClaimManual gateway method.                      |
| `slot.cleanup`                          | slot             | bounded-write | —                                  | —                                  | Slot Cleanup gateway method.                          |
| `slot.fixtureRefresh`                   | slot             | bounded-write | —                                  | —                                  | Slot FixtureRefresh gateway method.                   |
| `slot.monitor`                          | slot             | bounded-write | —                                  | —                                  | Slot Monitor gateway method.                          |
| `slot.openEditor`                       | slot             | bounded-write | —                                  | —                                  | Slot OpenEditor gateway method.                       |
| `slot.parked`                           | slot             | bounded-write | —                                  | —                                  | Slot Parked gateway method.                           |
| `slot.prepare`                          | slot             | lifecycle     | —                                  | —                                  | Slot Prepare gateway method.                          |
| `slot.prepareStatus`                    | slot             | lifecycle     | —                                  | —                                  | Slot PrepareStatus gateway method.                    |
| `slot.recycle`                          | slot             | lifecycle     | —                                  | —                                  | Slot Recycle gateway method.                          |
| `slot.refresh`                          | slot             | bounded-write | —                                  | —                                  | Slot Refresh gateway method.                          |
| `slot.release`                          | slot             | lifecycle     | —                                  | —                                  | Slot Release gateway method.                          |
| `slot.releaseManual`                    | slot             | lifecycle     | —                                  | —                                  | Slot ReleaseManual gateway method.                    |
| `slot.reopen`                           | slot             | bounded-write | —                                  | —                                  | Slot Reopen gateway method.                           |
| `slot.show`                             | slot             | bounded-write | —                                  | —                                  | Slot Show gateway method.                             |
| `slot.softRefresh`                      | slot             | bounded-write | —                                  | —                                  | Slot SoftRefresh gateway method.                      |
| `sources.pin`                           | sources          | bounded-write | —                                  | —                                  | Sources Pin gateway method.                           |
| `sources.status`                        | sources          | read-only     | —                                  | —                                  | Sources Status gateway method.                        |
| `sources.sync`                          | sources          | bounded-write | —                                  | —                                  | Sources Sync gateway method.                          |
| `sources.unpin`                         | sources          | bounded-write | —                                  | —                                  | Sources Unpin gateway method.                         |
| `stream.requestIdr`                     | stream           | bounded-write | —                                  | —                                  | Stream RequestIdr gateway method.                     |
| `stream.snapshot`                       | stream           | bounded-write | —                                  | —                                  | Stream Snapshot gateway method.                       |
| `stream.subscribe`                      | stream           | bounded-write | —                                  | —                                  | Stream Subscribe gateway method.                      |
| `stream.unsubscribe`                    | stream           | bounded-write | —                                  | —                                  | Stream Unsubscribe gateway method.                    |
| `task.progress`                         | task             | bounded-write | —                                  | —                                  | Task Progress gateway method.                         |
| `terminal.attachment.cleanup`           | terminal         | bounded-write | —                                  | —                                  | Terminal Attachment Cleanup gateway method.           |
| `terminal.attachment.deliver`           | terminal         | bounded-write | —                                  | —                                  | Terminal Attachment Deliver gateway method.           |
| `terminal.attachment.upload`            | terminal         | bounded-write | —                                  | —                                  | Terminal Attachment Upload gateway method.            |
| `terminal.input`                        | terminal         | bounded-write | —                                  | —                                  | Terminal Input gateway method.                        |
| `terminal.reinit`                       | terminal         | bounded-write | —                                  | —                                  | Terminal Reinit gateway method.                       |
| `terminal.resize`                       | terminal         | bounded-write | —                                  | —                                  | Terminal Resize gateway method.                       |
| `terminal.scroll`                       | terminal         | bounded-write | —                                  | —                                  | Terminal Scroll gateway method.                       |
| `terminal.send`                         | terminal         | bounded-write | —                                  | —                                  | Terminal Send gateway method.                         |
| `terminal.snapshot`                     | terminal         | bounded-write | —                                  | —                                  | Terminal Snapshot gateway method.                     |
| `terminal.subscribe`                    | terminal         | bounded-write | —                                  | —                                  | Terminal Subscribe gateway method.                    |
| `terminal.unsubscribe`                  | terminal         | bounded-write | —                                  | —                                  | Terminal Unsubscribe gateway method.                  |
| `terminal.worker.input`                 | terminal         | bounded-write | —                                  | —                                  | Terminal Worker Input gateway method.                 |
| `terminal.worker.resize`                | terminal         | bounded-write | —                                  | —                                  | Terminal Worker Resize gateway method.                |
| `terminal.worker.scroll`                | terminal         | bounded-write | —                                  | —                                  | Terminal Worker Scroll gateway method.                |
| `terminal.worker.snapshot`              | terminal         | bounded-write | —                                  | —                                  | Terminal Worker Snapshot gateway method.              |
| `terminal.worker.subscribe`             | terminal         | bounded-write | —                                  | —                                  | Terminal Worker Subscribe gateway method.             |
| `terminal.worker.unsubscribe`           | terminal         | bounded-write | —                                  | —                                  | Terminal Worker Unsubscribe gateway method.           |
| `tmux.killPane`                         | tmux             | bounded-write | —                                  | —                                  | Tmux KillPane gateway method.                         |
| `tmux.list`                             | tmux             | read-only     | —                                  | —                                  | Tmux List gateway method.                             |
| `tmux.newWindow`                        | tmux             | bounded-write | —                                  | —                                  | Tmux NewWindow gateway method.                        |
| `tmux.pasteText`                        | tmux             | bounded-write | —                                  | —                                  | Tmux PasteText gateway method.                        |
| `tmux.renameWindow`                     | tmux             | bounded-write | —                                  | —                                  | Tmux RenameWindow gateway method.                     |
| `tmux.selectPane`                       | tmux             | bounded-write | —                                  | —                                  | Tmux SelectPane gateway method.                       |
| `tmux.selectWindow`                     | tmux             | bounded-write | —                                  | —                                  | Tmux SelectWindow gateway method.                     |
| `tmux.sendKeys`                         | tmux             | bounded-write | —                                  | —                                  | Tmux SendKeys gateway method.                         |
| `tmux.split`                            | tmux             | bounded-write | —                                  | —                                  | Tmux Split gateway method.                            |
| `tmux.synchronizePanes`                 | tmux             | bounded-write | —                                  | —                                  | Tmux SynchronizePanes gateway method.                 |
| `tmux.worker.createSession`             | tmux             | bounded-write | —                                  | —                                  | Tmux Worker CreateSession gateway method.             |
| `tmux.worker.endSession`                | tmux             | bounded-write | —                                  | —                                  | Tmux Worker EndSession gateway method.                |
| `tmux.worker.list`                      | tmux             | read-only     | —                                  | —                                  | Tmux Worker List gateway method.                      |
| `tmux.worker.restore`                   | tmux             | bounded-write | —                                  | —                                  | Tmux Worker Restore gateway method.                   |
| `tmux.zoomPane`                         | tmux             | bounded-write | —                                  | —                                  | Tmux ZoomPane gateway method.                         |
| `workGraph.activate`                    | workGraph        | bounded-write | —                                  | —                                  | WorkGraph Activate gateway method.                    |
| `workGraph.addEdge`                     | workGraph        | bounded-write | —                                  | —                                  | WorkGraph AddEdge gateway method.                     |
| `workGraph.addNode`                     | workGraph        | bounded-write | —                                  | —                                  | WorkGraph AddNode gateway method.                     |
| `workGraph.addNodesBatch`               | workGraph        | bounded-write | —                                  | —                                  | WorkGraph AddNodesBatch gateway method.               |
| `workGraph.archive`                     | workGraph        | bounded-write | —                                  | —                                  | WorkGraph Archive gateway method.                     |
| `workGraph.attachRun`                   | workGraph        | bounded-write | —                                  | —                                  | WorkGraph AttachRun gateway method.                   |
| `workGraph.card.list`                   | workGraph        | read-only     | —                                  | —                                  | WorkGraph Card List gateway method.                   |
| `workGraph.card.remove`                 | workGraph        | bounded-write | —                                  | —                                  | WorkGraph Card Remove gateway method.                 |
| `workGraph.card.transition`             | workGraph        | bounded-write | —                                  | —                                  | WorkGraph Card Transition gateway method.             |
| `workGraph.card.upsert`                 | workGraph        | bounded-write | —                                  | —                                  | WorkGraph Card Upsert gateway method.                 |
| `workGraph.clone`                       | workGraph        | bounded-write | —                                  | —                                  | WorkGraph Clone gateway method.                       |
| `workGraph.create`                      | workGraph        | bounded-write | —                                  | —                                  | WorkGraph Create gateway method.                      |
| `workGraph.delete`                      | workGraph        | high-impact   | —                                  | —                                  | WorkGraph Delete gateway method.                      |
| `workGraph.gateResolve`                 | workGraph        | bounded-write | —                                  | —                                  | WorkGraph GateResolve gateway method.                 |
| `workGraph.get`                         | workGraph        | read-only     | —                                  | —                                  | WorkGraph Get gateway method.                         |
| `workGraph.goal.activate`               | workGraph        | bounded-write | —                                  | —                                  | WorkGraph Goal Activate gateway method.               |
| `workGraph.goal.configure`              | workGraph        | bounded-write | —                                  | —                                  | WorkGraph Goal Configure gateway method.              |
| `workGraph.list`                        | workGraph        | read-only     | —                                  | —                                  | WorkGraph List gateway method.                        |
| `workGraph.pause`                       | workGraph        | lifecycle     | —                                  | —                                  | WorkGraph Pause gateway method.                       |
| `workGraph.proposeStackSplit`           | workGraph        | bounded-write | —                                  | —                                  | WorkGraph ProposeStackSplit gateway method.           |
| `workGraph.removeEdge`                  | workGraph        | bounded-write | —                                  | —                                  | WorkGraph RemoveEdge gateway method.                  |
| `workGraph.removeNode`                  | workGraph        | bounded-write | —                                  | —                                  | WorkGraph RemoveNode gateway method.                  |
| `workGraph.reorderLane`                 | workGraph        | bounded-write | —                                  | —                                  | WorkGraph ReorderLane gateway method.                 |
| `workGraph.retry`                       | workGraph        | bounded-write | —                                  | —                                  | WorkGraph Retry gateway method.                       |
| `workGraph.schedulerTick`               | workGraph        | bounded-write | —                                  | —                                  | WorkGraph SchedulerTick gateway method.               |
| `workGraph.updateNode`                  | workGraph        | bounded-write | —                                  | —                                  | WorkGraph UpdateNode gateway method.                  |
| `workGraph.upsertEdge`                  | workGraph        | bounded-write | —                                  | —                                  | WorkGraph UpsertEdge gateway method.                  |
| `workbench.attention.resolve`           | workbench        | high-impact   | —                                  | —                                  | Workbench Attention Resolve gateway method.           |
| `workbench.get`                         | workbench        | read-only     | —                                  | —                                  | Workbench Get gateway method.                         |
| `workbench.list`                        | workbench        | read-only     | —                                  | —                                  | Workbench List gateway method.                        |
| `worker.session.history.get`            | worker           | read-only     | —                                  | —                                  | Worker Session History Get gateway method.            |
| `worker.session.history.subscribe`      | worker           | bounded-write | —                                  | —                                  | Worker Session History Subscribe gateway method.      |
| `worker.session.history.unsubscribe`    | worker           | bounded-write | —                                  | —                                  | Worker Session History Unsubscribe gateway method.    |
| `workspace.metro.subscribe`             | workspace        | bounded-write | —                                  | —                                  | Workspace Metro Subscribe gateway method.             |
| `workspace.metro.unsubscribe`           | workspace        | bounded-write | —                                  | —                                  | Workspace Metro Unsubscribe gateway method.           |

## Documented params/results

### `ProjectIntegrationMaturityParams`

Parameters for `project.integrationStatus`.

Source: `packages/protocol/src/rpc/project-integration.ts`

| Field     | Required | Comment                                                                      |
| --------- | -------- | ---------------------------------------------------------------------------- |
| `project` | no       | Optional single-project selector; omit to inspect all registered farm packs. |

### `ProjectIntegrationMaturityResult`

Result for `project.integrationStatus`.

Source: `packages/protocol/src/rpc/project-integration.ts`

| Field         | Required | Comment                                                              |
| ------------- | -------- | -------------------------------------------------------------------- |
| `generatedAt` | yes      | ISO-8601 timestamp when the gateway evaluated the maturity snapshot. |
| `projects`    | yes      | Per-project maturity reports sorted by project name.                 |
| `summary`     | yes      | Aggregate counts across all inspected projects.                      |

### `RunArtifactSearchParams`

Bounded literal search of a run's retained text artifacts.

Source: `packages/protocol/src/rpc/run.ts`

| Field          | Required | Comment                                          |
| -------------- | -------- | ------------------------------------------------ |
| `runId`        | yes      | —                                                |
| `query`        | yes      | —                                                |
| `paths`        | yes      | —                                                |
| `versions`     | no       | Existing artifact-link versions, scoped by path. |
| `bundleDigest` | no       | —                                                |
| `recipeRunId`  | no       | —                                                |
| `decisionId`   | no       | —                                                |

### `RunArtifactSearchResult`

Source: `packages/protocol/src/rpc/run.ts`

| Field           | Required | Comment |
| --------------- | -------- | ------- |
| `runId`         | yes      | —       |
| `bundleDigest`  | yes      | —       |
| `files`         | yes      | —       |
| `searchedFiles` | yes      | —       |
| `skippedFiles`  | yes      | —       |
| `partial`       | yes      | —       |

### `SlotCheckParams`

Source: `packages/protocol/src/rpc/slot.ts`

| Field    | Required | Comment                                                                            |
| -------- | -------- | ---------------------------------------------------------------------------------- |
| `slotId` | yes      | —                                                                                  |
| `force`  | no       | Explicitly allow health hooks to run on an owned slot. Authorization is unchanged. |

### `SlotCheckResult`

Source: `packages/protocol/src/rpc/slot.ts`

| Field    | Required | Comment |
| -------- | -------- | ------- |
| `slot`   | yes      | —       |
| `checks` | yes      | —       |

## Events

| Event                                 | Category  | Summary                                            |
| ------------------------------------- | --------- | -------------------------------------------------- |
| `backlog.updated`                     | backlog   | Backlog Updated gateway event.                     |
| `chat.memory.saved`                   | chat      | Chat Memory Saved gateway event.                   |
| `ci.check.updated`                    | ci        | Ci Check Updated gateway event.                    |
| `copilot.observer.notification`       | copilot   | Copilot Observer Notification gateway event.       |
| `copilot.runtime.updated`             | copilot   | Copilot Runtime Updated gateway event.             |
| `decision.new`                        | decision  | Decision New gateway event.                        |
| `decision.resolved`                   | decision  | Decision Resolved gateway event.                   |
| `decision.updated`                    | decision  | Decision Updated gateway event.                    |
| `device.control.changed`              | device    | Device Control Changed gateway event.              |
| `file.transfer.progress`              | file      | File Transfer Progress gateway event.              |
| `fleet.health.updated`                | fleet     | Fleet Health Updated gateway event.                |
| `fleet.refresh.scheduled`             | fleet     | Fleet Refresh Scheduled gateway event.             |
| `fleet.refresh.slot-update`           | fleet     | Fleet Refresh Slot Update gateway event.           |
| `fleet.refresh.summary`               | fleet     | Fleet Refresh Summary gateway event.               |
| `fleet.thumbnails.updated`            | fleet     | Fleet Thumbnails Updated gateway event.            |
| `fleet.updated`                       | fleet     | Fleet Updated gateway event.                       |
| `github.rateLimit`                    | github    | Github RateLimit gateway event.                    |
| `hello`                               | hello     | Hello gateway event.                               |
| `llm.auth.login.progress`             | llm       | Llm Auth Login Progress gateway event.             |
| `machine.pause.updated`               | machine   | Machine Pause Updated gateway event.               |
| `member.workspace.updated`            | member    | Member Workspace Updated gateway event.            |
| `monitor.violation`                   | monitor   | Monitor Violation gateway event.                   |
| `native.session.cardReceipts.changed` | native    | Native Session CardReceipts Changed gateway event. |
| `native.session.delta`                | native    | Native Session Delta gateway event.                |
| `native.session.outline.changed`      | native    | Native Session Outline Changed gateway event.      |
| `native.session.quota.stopped`        | native    | Native Session Quota Stopped gateway event.        |
| `native.session.watches.changed`      | native    | Native Session Watches Changed gateway event.      |
| `node.connected`                      | node      | Node Connected gateway event.                      |
| `node.disconnected`                   | node      | Node Disconnected gateway event.                   |
| `node.enrollment.updated`             | node      | Node Enrollment Updated gateway event.             |
| `node.health.updated`                 | node      | Node Health Updated gateway event.                 |
| `node.version.mismatch`               | node      | Node Version Mismatch gateway event.               |
| `operator.pins.updated`               | operator  | Operator Pins Updated gateway event.               |
| `operator.prefs.updated`              | operator  | Operator Prefs Updated gateway event.              |
| `operator.quickAsks.updated`          | operator  | Operator QuickAsks Updated gateway event.          |
| `packs.autoUpdate.updated`            | packs     | Packs AutoUpdate Updated gateway event.            |
| `pr.list.updated`                     | pr        | Pr List Updated gateway event.                     |
| `pr.updated`                          | pr        | Pr Updated gateway event.                          |
| `prPush.updated`                      | prPush    | PrPush Updated gateway event.                      |
| `prReview.held.updated`               | prReview  | PrReview Held Updated gateway event.               |
| `prWatch.policy.updated`              | prWatch   | PrWatch Policy Updated gateway event.              |
| `prWatch.updated`                     | prWatch   | PrWatch Updated gateway event.                     |
| `project.operation.step`              | project   | Project Operation Step gateway event.              |
| `queue.updated`                       | queue     | Queue Updated gateway event.                       |
| `resource.changed`                    | resource  | Resource Changed gateway event.                    |
| `resource.relaunched`                 | resource  | Resource Relaunched gateway event.                 |
| `resource.status.updated`             | resource  | Resource Status Updated gateway event.             |
| `run.completed`                       | run       | Run Completed gateway event.                       |
| `run.created`                         | run       | Run Created gateway event.                         |
| `run.decision.new`                    | run       | Run Decision New gateway event.                    |
| `run.decision.resolved`               | run       | Run Decision Resolved gateway event.               |
| `run.decision.updated`                | run       | Run Decision Updated gateway event.                |
| `run.deleted`                         | run       | Run Deleted gateway event.                         |
| `run.improvement.failed`              | run       | Run Improvement Failed gateway event.              |
| `run.provider.fallback`               | run       | Run Provider Fallback gateway event.               |
| `run.step.completed`                  | run       | Run Step Completed gateway event.                  |
| `run.updated`                         | run       | Run Updated gateway event.                         |
| `runtime.capability.lifecycle`        | runtime   | Runtime Capability Lifecycle gateway event.        |
| `script.complete`                     | script    | Script Complete gateway event.                     |
| `script.output`                       | script    | Script Output gateway event.                       |
| `slot.changed`                        | slot      | Slot Changed gateway event.                        |
| `slot.prepare.done`                   | slot      | Slot Prepare Done gateway event.                   |
| `slot.prepare.step`                   | slot      | Slot Prepare Step gateway event.                   |
| `stream.frame`                        | stream    | Stream Frame gateway event.                        |
| `stream.status`                       | stream    | Stream Status gateway event.                       |
| `stream.tierChanged`                  | stream    | Stream TierChanged gateway event.                  |
| `task.progress.updated`               | task      | Task Progress Updated gateway event.               |
| `terminal.data`                       | terminal  | Terminal Data gateway event.                       |
| `terminal.exited`                     | terminal  | Terminal Exited gateway event.                     |
| `terminal.mode`                       | terminal  | Terminal Mode gateway event.                       |
| `tmux.worker.inventory.updated`       | tmux      | Tmux Worker Inventory Updated gateway event.       |
| `workGraph.updated`                   | workGraph | WorkGraph Updated gateway event.                   |
| `worker.session.history.delta`        | worker    | Worker Session History Delta gateway event.        |
| `worker.signal`                       | worker    | Worker Signal gateway event.                       |
| `workspace.metro.data`                | workspace | Workspace Metro Data gateway event.                |
