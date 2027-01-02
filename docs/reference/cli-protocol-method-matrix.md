# CLI Protocol Method Matrix

Generated from [`cli-protocol-method-matrix.json`](cli-protocol-method-matrix.json) —
edit the JSON, then run `node scripts/quality/check-method-matrix.mjs --write-markdown`.
CI fails when a registry method is missing from the matrix or this file is stale.

- **typed-command** — Reachable through a dedicated farmslot subcommand (envelope-emitting).
- **tui** — Driven from a farmslot tui surface.
- **rpc-only** — Reachable via `farmslot rpc <method>`; no dedicated command yet.
- **na** — Not a CLI target (web-UI-internal or transport-level); note explains why.

## acceptance.\*

| Method                        | Surface  | CLI command | TUI | Note                                                                                          |
| ----------------------------- | -------- | ----------- | --- | --------------------------------------------------------------------------------------------- |
| `acceptance.evidence.get`     | rpc-only |             |     | Read-only criterion evidence and assessment preview via farmslot rpc acceptance.evidence.get. |
| `acceptance.evidence.analyze` | rpc-only |             |     | Explicit source-admitted textual AC assessment via farmslot rpc acceptance.evidence.analyze.  |

## analytics.\*

| Method               | Surface       | CLI command          | TUI | Note |
| -------------------- | ------------- | -------------------- | --- | ---- |
| `analytics.query`    | typed-command | `farmslot analytics` |     |      |
| `analytics.backfill` | typed-command | `farmslot analytics` |     |      |

## assessment.\*

| Method                          | Surface  | CLI command | TUI | Note                                                                                                                                                  |
| ------------------------------- | -------- | ----------- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assessment.evaluate`           | rpc-only |             |     | Owner-scoped assessment monitoring and evaluation; use farmslot rpc assessment.evaluate.                                                              |
| `assessment.get`                | rpc-only |             |     | Owner-scoped assessment monitoring and evaluation; use farmslot rpc assessment.get.                                                                   |
| `assessment.report`             | rpc-only |             |     | Owner-scoped assessment monitoring and evaluation; use farmslot rpc assessment.report.                                                                |
| `assessment.list`               | rpc-only |             |     | Owner-scoped assessment monitoring and evaluation; use farmslot rpc assessment.list.                                                                  |
| `assessment.feedback`           | rpc-only |             |     | Owner-scoped assessment monitoring and evaluation; use farmslot rpc assessment.feedback.                                                              |
| `assessment.summary`            | rpc-only |             |     | Owner-scoped assessment monitoring and evaluation; use farmslot rpc assessment.summary.                                                               |
| `assessment.status`             | rpc-only |             |     | Interim provider status inspection.                                                                                                                   |
| `assessment.test`               | rpc-only |             |     | Explicit provider smoke test; use `farmslot rpc assessment.test`.                                                                                     |
| `assessment.suggestion.preview` | rpc-only |             |     | Read-only preview of an explicitly admitted checklist, Co-Pilot context or review-routing suggestion; use farmslot rpc assessment.suggestion.preview. |
| `assessment.suggestion.analyze` | rpc-only |             |     | Confirmed opt-in assessment of the previewed packet; use farmslot rpc assessment.suggestion.analyze.                                                  |

## auth.\*

| Method                      | Surface       | CLI command               | TUI | Note                                                                                                              |
| --------------------------- | ------------- | ------------------------- | --- | ----------------------------------------------------------------------------------------------------------------- |
| `auth.connect`              | typed-command | `farmslot login`          |     | Also the implicit transport handshake on every authenticated client connection.                                   |
| `auth.session.exchange`     | typed-command | `farmslot login`          |     | Person credential or one-use pairing code creates the selected CLI device session.                                |
| `auth.session.refresh`      | na            |                           |     | Transport-private renewal through the shared PersonSessionClient; refresh tokens never authenticate general RPCs. |
| `auth.session.list`         | rpc-only      |                           |     | Command Center signed-in device settings and farmslot rpc auth.session.list.                                      |
| `auth.session.revoke`       | typed-command | `farmslot logout`         |     | Confirmed logout revokes the selected CLI device. Device settings or rpc can revoke another owned session.        |
| `auth.github.start`         | typed-command | `farmslot login --github` |     | Starts a GitHub sign-in; auth.session.exchange redeems its one-use code and verifier.                             |
| `auth.github.link.start`    | na            |                           |     | Command Center's account menu links a GitHub account after a fresh password or credential.                        |
| `auth.github.link.complete` | na            |                           |     | Browser half of linking: Command Center's account menu redeems the code GitHub sign-in returned.                  |

## backlog.\*

| Method                          | Surface       | CLI command                           | TUI | Note |
| ------------------------------- | ------------- | ------------------------------------- | --- | ---- |
| `backlog.create`                | typed-command | `farmslot backlog`                    |     |      |
| `backlog.list`                  | typed-command | `farmslot backlog`                    | yes |      |
| `backlog.update`                | typed-command | `farmslot backlog`                    |     |      |
| `backlog.delete`                | typed-command | `farmslot backlog delete`             |     |      |
| `backlog.markReady`             | typed-command | `farmslot backlog`                    | yes |      |
| `backlog.archive`               | typed-command | `farmslot backlog archive`            |     |      |
| `backlog.enqueue`               | typed-command | `farmslot backlog`                    | yes |      |
| `backlog.dequeue`               | typed-command | `farmslot backlog dequeue`            |     |      |
| `backlog.autoDispatchTick`      | typed-command | `farmslot backlog`                    | yes |      |
| `backlog.upcoming`              | typed-command | `farmslot backlog upcoming`           |     |      |
| `backlog.spec.get`              | typed-command | `farmslot backlog`                    |     |      |
| `backlog.reconcileRun`          | typed-command | `farmslot backlog reconcile-run`      |     |      |
| `backlog.closeShipped`          | typed-command | `farmslot backlog`                    | yes |      |
| `backlog.refine`                | typed-command | `farmslot backlog refine`             |     |      |
| `backlog.refinementSession.get` | typed-command | `farmslot backlog refinement-session` |     |      |

## chat.\*

| Method                    | Surface  | CLI command | TUI | Note                                                                       |
| ------------------------- | -------- | ----------- | --- | -------------------------------------------------------------------------- |
| `chat.archive`            | rpc-only |             |     | Read immutable pre-native conversations through the scoped archive reader. |
| `chat.clear`              | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.new`                | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.sessions`           | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.sessionCreate`      | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.sessionDelete`      | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.sessionsBulkDelete` | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.sessionPin`         | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.screenEvidence`     | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.observerEvidence`   | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.saveMemory`         | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.confirmAction`      | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.listActions`        | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.context`            | na       |             |     | Command Center chat surface (web UI).                                      |
| `chat.sessionContext`     | na       |             |     | Command Center chat surface (web UI).                                      |

## computerUse.\*

| Method                | Surface  | CLI command | TUI | Note                                                                                                                                               |
| --------------------- | -------- | ----------- | --- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computerUse.install` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. Also used by the Command Center computer-use panel. |
| `computerUse.approve` | na       |             |     | A person allows one run on an attended Mac in Command Center; a command line could not tell a person from a worker.                                |
| `computerUse.revoke`  | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. Also used by the Command Center computer-use panel. |

## config.\*

| Method                               | Surface       | CLI command                          | TUI | Note                                                                                                 |
| ------------------------------------ | ------------- | ------------------------------------ | --- | ---------------------------------------------------------------------------------------------------- |
| `config.pools`                       | typed-command | `farmslot config`                    |     |                                                                                                      |
| `config.pool`                        | rpc-only      |                                      |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.       |
| `config.projects`                    | typed-command | `farmslot config`                    |     |                                                                                                      |
| `config.githubAccounts`              | rpc-only      | `farmslot rpc config.githubAccounts` |     | List verified gateway GitHub accounts without credentials; explicit refresh rechecks authentication. |
| `config.project`                     | rpc-only      |                                      |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.       |
| `config.pool.raw`                    | rpc-only      |                                      |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.       |
| `config.templates`                   | rpc-only      |                                      |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.       |
| `config.templatePreview`             | rpc-only      |                                      |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.       |
| `config.templateOptions`             | rpc-only      |                                      |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.       |
| `config.slot.update`                 | rpc-only      |                                      |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.       |
| `config.pool.update`                 | rpc-only      |                                      |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.       |
| `config.externalFiles.get`           | rpc-only      |                                      |     | Read the gateway's external file preview folders as an admin.                                        |
| `config.externalFiles.set`           | rpc-only      |                                      |     | Replace the gateway's external file preview folders as an admin.                                     |
| `config.sessionTransport.get`        | typed-command | `farmslot config`                    |     |                                                                                                      |
| `config.sessionTransport.set`        | typed-command | `farmslot config`                    |     |                                                                                                      |
| `config.project.autoRecovery.update` | rpc-only      |                                      |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.       |
| `config.project.backlog.update`      | rpc-only      |                                      |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.       |

## copilot.\*

| Method                      | Surface       | CLI command                     | TUI | Note                                                                                                                                                                                                              |
| --------------------------- | ------------- | ------------------------------- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `copilot.formatInstruction` | na            |                                 |     | Command Center copilot surface (web UI).                                                                                                                                                                          |
| `copilot.status`            | typed-command | `farmslot chat list`            | yes | Queried best-effort by `farmslot chat` (TUI picker, `list`, `read`, `send`, `steer`, `wait`) to pin and tag Co-Pilot even when stopped.                                                                           |
| `copilot.configure`         | rpc-only      |                                 |     | Shared Co-Pilot runtime configuration is client-neutral; use `farmslot rpc copilot.configure [json]` until a typed CLI lifecycle command is promoted.                                                             |
| `copilot.start`             | typed-command | `farmslot chat copilot --start` | yes | Safe start/reconnect from `farmslot chat` TUI (`s` / `/start`) and `farmslot chat copilot --start` / `farmslot chat send copilot --start`; explicit dangerous confirmation stays on `farmslot rpc copilot.start`. |
| `copilot.stop`              | rpc-only      |                                 |     | Shared Co-Pilot runtime lifecycle is client-neutral; use `farmslot rpc copilot.stop [json]` until a typed CLI lifecycle command is promoted.                                                                      |
| `copilot.soul.get`          | rpc-only      |                                 |     | Shared Co-Pilot SOUL.md configuration is client-neutral; use `farmslot rpc copilot.soul.get` until a typed CLI lifecycle command is promoted.                                                                     |
| `copilot.soul.set`          | rpc-only      |                                 |     | Shared Co-Pilot SOUL.md configuration is client-neutral; use `farmslot rpc copilot.soul.set [json]` until a typed CLI lifecycle command is promoted.                                                              |
| `copilot.memory.get`        | rpc-only      |                                 |     | Shared Co-Pilot opt-in MEMORY.md configuration is client-neutral; use `farmslot rpc copilot.memory.get` until a typed CLI lifecycle command is promoted.                                                          |
| `copilot.memory.set`        | rpc-only      |                                 |     | Shared Co-Pilot opt-in MEMORY.md configuration is client-neutral; use `farmslot rpc copilot.memory.set [json]` until a typed CLI lifecycle command is promoted.                                                   |
| `copilot.memory.append`     | rpc-only      |                                 |     | Shared Co-Pilot opt-in MEMORY.md curation is client-neutral; use `farmslot rpc copilot.memory.append [json]` until a typed CLI lifecycle command is promoted.                                                     |

## credential.\*

| Method              | Surface       | CLI command                  | TUI | Note |
| ------------------- | ------------- | ---------------------------- | --- | ---- |
| `credential.issue`  | typed-command | `farmslot credential issue`  |     |      |
| `credential.list`   | typed-command | `farmslot credential list`   |     |      |
| `credential.revoke` | typed-command | `farmslot credential revoke` |     |      |

## decision.\*

| Method                    | Surface       | CLI command                 | TUI | Note                                                                                  |
| ------------------------- | ------------- | --------------------------- | --- | ------------------------------------------------------------------------------------- |
| `decision.list`           | typed-command | `farmslot decision list`    | yes |                                                                                       |
| `decision.advice.get`     | rpc-only      |                             |     | Pending-decision advice eligibility and results via farmslot rpc decision.advice.get. |
| `decision.advice.analyze` | rpc-only      |                             |     | Admitted pending-decision assessment via farmslot rpc decision.advice.analyze.        |
| `decision.resolve`        | typed-command | `farmslot decision resolve` |     |                                                                                       |

## device.\*

| Method                    | Surface  | CLI command | TUI | Note                                   |
| ------------------------- | -------- | ----------- | --- | -------------------------------------- |
| `device.inventory.fleet`  | rpc-only |             |     | Devices hub and Companion.             |
| `device.control.takeOver` | na       |             |     | UI only: ends with its own socket.     |
| `device.control.release`  | na       |             |     | UI only: the socket that holds it.     |
| `device.input`            | na       |             |     | UI only: needs a held control session. |
| `device.tools.ui`         | na       |             |     | UI only: needs a held control session. |
| `device.tools.host`       | na       |             |     | UI only: needs a held control session. |

## diagnostics.\*

| Method                               | Surface  | CLI command | TUI | Note                                                                                           |
| ------------------------------------ | -------- | ----------- | --- | ---------------------------------------------------------------------------------------------- |
| `diagnostics.fileTransfer.smoke`     | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `diagnostics.fileTransfer.remoteE2e` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `diagnostics.run`                    | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |

## dispatch.\*

| Method                                  | Surface       | CLI command                                            | TUI | Note                                                                                           |
| --------------------------------------- | ------------- | ------------------------------------------------------ | --- | ---------------------------------------------------------------------------------------------- |
| `dispatch.preview`                      | typed-command | `farmslot dispatch`                                    |     |                                                                                                |
| `dispatch.pressureAdmission.get`        | typed-command | `farmslot dispatch pressure-admission status`          |     |                                                                                                |
| `dispatch.pressureAdmission.setEnabled` | typed-command | `farmslot dispatch pressure-admission enable\|disable` |     |                                                                                                |
| `dispatch.matchProject`                 | rpc-only      |                                                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `dispatch.candidates`                   | rpc-only      |                                                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `dispatch.queue.add`                    | rpc-only      |                                                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `dispatch.queue.list`                   | typed-command | `farmslot dispatch queue list`                         |     |                                                                                                |
| `dispatch.queue.remove`                 | rpc-only      |                                                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `dispatch.queue.removeOrphan`           | rpc-only      |                                                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `dispatch.queue.update`                 | rpc-only      |                                                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `dispatch.queue.reorder`                | rpc-only      |                                                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |

## drop.\*

| Method         | Surface       | CLI command        | TUI | Note                                     |
| -------------- | ------------- | ------------------ | --- | ---------------------------------------- |
| `drop.push`    | typed-command | `farmslot drop`    |     |                                          |
| `drop.list`    | na            |                    |     | Command Center and Companion Drops list. |
| `drop.compare` | na            |                    |     | Command Center Drops revision changes.   |
| `drop.delete`  | typed-command | `farmslot drop rm` |     |                                          |

## eval.\*

| Method                      | Surface       | CLI command                      | TUI | Note                                                                                                                              |
| --------------------------- | ------------- | -------------------------------- | --- | --------------------------------------------------------------------------------------------------------------------------------- |
| `eval.experiment.create`    | typed-command | `farmslot eval run`              |     |                                                                                                                                   |
| `eval.trial.start`          | typed-command | `farmslot eval run`              |     |                                                                                                                                   |
| `eval.trial.debrief`        | rpc-only      |                                  |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                    |
| `eval.trial.result.get`     | rpc-only      |                                  |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                    |
| `eval.coverage.preflight`   | typed-command | `farmslot eval coverage`         |     |                                                                                                                                   |
| `eval.bench.get`            | rpc-only      |                                  |     | Read-only operator-configured benchmark results and rollups via farmslot rpc eval.bench.get.                                      |
| `eval.bench.comparison.get` | rpc-only      |                                  |     | Read-only comparison of selected benchmark trials and retained evidence via farmslot rpc eval.bench.comparison.get.               |
| `eval.suite.cap.get`        | rpc-only      |                                  |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                    |
| `eval.suite.cap.update`     | rpc-only      |                                  |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                    |
| `eval.dataset.create`       | typed-command | `farmslot eval dataset create`   |     |                                                                                                                                   |
| `eval.dataset.update`       | typed-command | `farmslot eval dataset update`   |     |                                                                                                                                   |
| `eval.dataset.get`          | typed-command | `farmslot eval dataset show`     |     |                                                                                                                                   |
| `eval.dataset.list`         | typed-command | `farmslot eval dataset list`     |     |                                                                                                                                   |
| `eval.dataset.case.upsert`  | typed-command | `farmslot eval dataset add-case` |     |                                                                                                                                   |
| `eval.archive.purge`        | rpc-only      |                                  |     | Lists archived failed, cancelled and blocked eval runs; deletes them only with execute true. Use farmslot rpc eval.archive.purge. |

## family.\*

| Method                     | Surface  | CLI command | TUI | Note                                                                                           |
| -------------------------- | -------- | ----------- | --- | ---------------------------------------------------------------------------------------------- |
| `family.observability.get` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `family.report.generate`   | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |

## file.\*

| Method                 | Surface  | CLI command | TUI | Note                                                                                                                                  |
| ---------------------- | -------- | ----------- | --- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `file.transfer.smoke`  | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. Prefer diagnostics.fileTransfer.smoke. |
| `file.transfer.cancel` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                        |
| `file.transfer.list`   | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                        |

## finetune.\*

| Method               | Surface  | CLI command | TUI | Note                                                                                           |
| -------------------- | -------- | ----------- | --- | ---------------------------------------------------------------------------------------------- |
| `finetune.index`     | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `finetune.exportSFT` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `finetune.exportDPO` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |

## fleet.\*

| Method                      | Surface       | CLI command      | TUI | Note                                                                                           |
| --------------------------- | ------------- | ---------------- | --- | ---------------------------------------------------------------------------------------------- |
| `fleet.status`              | typed-command | `farmslot fleet` | yes |                                                                                                |
| `fleet.refresh`             | typed-command | `farmslot fleet` |     |                                                                                                |
| `fleet.health.get`          | rpc-only      |                  |     | Cached fleet health snapshot.                                                                  |
| `fleet.health.refresh`      | rpc-only      |                  |     | On-demand fleet health check.                                                                  |
| `fleet.refreshSlots`        | rpc-only      |                  |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `fleet.refreshSlots.cancel` | rpc-only      |                  |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `fleet.prSummary`           | rpc-only      |                  |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `fleet.worktrees.prune`     | typed-command | `farmslot fleet` |     |                                                                                                |

## fs.\*

| Method      | Surface | CLI command | TUI | Note                                   |
| ----------- | ------- | ----------- | --- | -------------------------------------- |
| `fs.list`   | na      |             |     | Slot Workspace IDE file view (web UI). |
| `fs.index`  | na      |             |     | Slot Workspace IDE file view (web UI). |
| `fs.read`   | na      |             |     | Slot Workspace IDE file view (web UI). |
| `fs.hash`   | na      |             |     | Slot Workspace IDE file view (web UI). |
| `fs.write`  | na      |             |     | Slot Workspace IDE file view (web UI). |
| `fs.rename` | na      |             |     | Slot Workspace IDE file view (web UI). |
| `fs.delete` | na      |             |     | Slot Workspace IDE file view (web UI). |
| `fs.reveal` | na      |             |     | Slot Workspace IDE file view (web UI). |
| `fs.mkdir`  | na      |             |     | Slot Workspace IDE file view (web UI). |

## gateway.\*

| Method                       | Surface       | CLI command        | TUI | Note                                                                                           |
| ---------------------------- | ------------- | ------------------ | --- | ---------------------------------------------------------------------------------------------- |
| `gateway.ping`               | rpc-only      |                    |     | Interim: lightweight authenticated liveness probe; use `farmslot rpc gateway.ping`.            |
| `gateway.status`             | rpc-only      |                    |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `gateway.update`             | rpc-only      |                    |     | Update a clean default-branch checkout through the shared UI or farmslot rpc gateway.update.   |
| `gateway.performance.get`    | rpc-only      |                    |     | Performance diagnostics via the shared client, Doctor and farmslot rpc.                        |
| `gateway.performance.report` | rpc-only      |                    |     | Performance diagnostics via the shared client, Doctor and farmslot rpc.                        |
| `gateway.doctor`             | rpc-only      |                    |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `gateway.drain`              | typed-command | `farmslot gateway` |     |                                                                                                |

## git.\*

| Method           | Surface | CLI command | TUI | Note                              |
| ---------------- | ------- | ----------- | --- | --------------------------------- |
| `git.status`     | na      |             |     | Slot Workspace git view (web UI). |
| `git.diff`       | na      |             |     | Slot Workspace git view (web UI). |
| `git.log`        | na      |             |     | Slot Workspace git view (web UI). |
| `git.show`       | na      |             |     | Slot Workspace git view (web UI). |
| `git.branchDiff` | na      |             |     | Slot Workspace git view (web UI). |
| `git.stage`      | na      |             |     | Slot Workspace git view (web UI). |
| `git.unstage`    | na      |             |     | Slot Workspace git view (web UI). |
| `git.discard`    | na      |             |     | Slot Workspace git view (web UI). |

## improvement.\*

| Method              | Surface  | CLI command | TUI | Note                                                                                           |
| ------------------- | -------- | ----------- | --- | ---------------------------------------------------------------------------------------------- |
| `improvement.chat`  | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `improvement.apply` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |

## intelligence.\*

| Method                         | Surface  | CLI command | TUI | Note                                                                                                                                                     |
| ------------------------------ | -------- | ----------- | --- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `intelligence.actions.summary` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                                           |
| `intelligence.triage.get`      | rpc-only |             |     | Explicit experimental failure triage via farmslot rpc intelligence.triage.get; shared typed gateway result, no arbitrary paths or terminal buffers.      |
| `intelligence.triage.analyze`  | rpc-only |             |     | Explicit experimental failure triage via farmslot rpc intelligence.triage.analyze; shared typed gateway result, no arbitrary paths or terminal buffers.  |
| `intelligence.triage.feedback` | rpc-only |             |     | Explicit experimental failure triage via farmslot rpc intelligence.triage.feedback; shared typed gateway result, no arbitrary paths or terminal buffers. |

## llm.\*

| Method             | Surface  | CLI command | TUI | Note                                                                                           |
| ------------------ | -------- | ----------- | --- | ---------------------------------------------------------------------------------------------- |
| `llm.auth.list`    | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `llm.auth.add`     | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `llm.auth.remove`  | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `llm.auth.test`    | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `llm.auth.import`  | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `llm.auth.refresh` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `llm.auth.login`   | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `llm.config.get`   | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `llm.config.set`   | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `llm.tiers`        | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |

## machine.\*

| Method                  | Surface       | CLI command                        | TUI | Note |
| ----------------------- | ------------- | ---------------------------------- | --- | ---- |
| `machine.pause.preview` | typed-command | `farmslot machine pause`           |     |      |
| `machine.pause.execute` | typed-command | `farmslot machine pause --execute` |     |      |
| `machine.pause.status`  | typed-command | `farmslot machine status`          |     |      |
| `machine.pause.restore` | typed-command | `farmslot machine restore`         |     |      |

## member.\*

| Method               | Surface  | CLI command                       | TUI | Note                                                                         |
| -------------------- | -------- | --------------------------------- | --- | ---------------------------------------------------------------------------- |
| `member.pr.list`     | rpc-only | `farmslot rpc member.pr.list`     |     | The caller's pull requests, limited to repositories they can read on GitHub. |
| `member.review.list` | rpc-only | `farmslot rpc member.review.list` |     | The caller's own review requests and what became of them.                    |
| `member.node.list`   | rpc-only | `farmslot rpc member.node.list`   |     | The machines linked to the caller.                                           |

## native.\*

| Method                               | Surface       | CLI command                                    | TUI | Note                                                                                                     |
| ------------------------------------ | ------------- | ---------------------------------------------- | --- | -------------------------------------------------------------------------------------------------------- |
| `native.session.continueWorker`      | typed-command | `farmslot chat continue <runId>`               |     | Continue a closed native worker in a standalone chat. Requires administrator access.                     |
| `native.session.create`              | typed-command | `farmslot chat new`                            |     | Create a standalone native session (optionally named and attached to the Ink TUI).                       |
| `native.profile.list`                | typed-command | `farmslot profile bootstrap`                   |     |                                                                                                          |
| `native.profile.add`                 | typed-command | `farmslot profile bootstrap`                   |     | Register a native configuration directory without accepting credentials.                                 |
| `native.profile.status`              | typed-command | `farmslot profile bootstrap`                   |     | Read runner-reported login state and the native login command for a configuration.                       |
| `native.profile.remove`              | rpc-only      |                                                |     | Retire a configuration after session cleanup; native files stay on the execution node.                   |
| `native.session.ensure`              | rpc-only      |                                                |     | Idempotent native session creation under a caller-reserved UUID; authenticated ownership required.       |
| `native.session.read`                | typed-command | `farmslot chat read <target>`                  |     | Read structured recent turns, tool calls, and pending requests.                                          |
| `native.session.subscribe`           | typed-command | `farmslot chat wait <target>`                  | yes | Stream live conversation deltas in farmslot chat TUI, farmslot chat wait, or farmslot rpc --follow.      |
| `native.session.unsubscribe`         | rpc-only      |                                                |     | End this connection's feed.                                                                              |
| `native.session.setApprovalMode`     | rpc-only      |                                                |     | Change an idle standalone session tool policy through farmslot rpc native.session.setApprovalMode.       |
| `native.session.switchProfile`       | rpc-only      |                                                |     | Switch session profile.                                                                                  |
| `native.session.setModel`            | rpc-only      |                                                |     | Switch session model.                                                                                    |
| `native.session.restoreFiles`        | rpc-only      |                                                |     | Restore a turn's files.                                                                                  |
| `native.session.rename`              | typed-command | `farmslot chat rename <target> <name>`         |     | Assign or clear a friendly single-line alias on a standalone native session.                             |
| `native.session.links.update`        | rpc-only      |                                                |     | Edit owned session links.                                                                                |
| `native.session.task.attach`         | rpc-only      |                                                |     | Attach a checklist.                                                                                      |
| `native.session.tmuxLinks.update`    | rpc-only      |                                                |     | Edit linked panes.                                                                                       |
| `native.session.list`                | typed-command | `farmslot chat list`                           | yes | List active native sessions across execution nodes.                                                      |
| `native.session.search`              | typed-command | `farmslot chat search`                         |     |                                                                                                          |
| `native.session.watch.list`          | typed-command | `farmslot chat watches\|children`              |     |                                                                                                          |
| `native.session.watch.create`        | typed-command | `farmslot chat watch`                          |     |                                                                                                          |
| `native.session.watch.cancel`        | typed-command | `farmslot chat unwatch`                        |     |                                                                                                          |
| `native.session.outline.get`         | rpc-only      |                                                |     | Chapter titles.                                                                                          |
| `native.session.outline.update`      | rpc-only      |                                                |     | Title chapters.                                                                                          |
| `native.session.cardReceipts.get`    | rpc-only      |                                                |     | Closed cards.                                                                                            |
| `native.session.cardReceipts.update` | rpc-only      |                                                |     | Close cards.                                                                                             |
| `native.session.attachment.upload`   | rpc-only      |                                                |     | Chunked multimodal attachment staging for an owned native session on its execution node.                 |
| `native.session.send`                | typed-command | `farmslot chat send <target> --message <text>` | yes | Deliver a prompt or steer (farmslot chat steer) to a native session, or to the parent with `--parent`.   |
| `native.session.respond`             | tui           |                                                | yes | Respond inline to approval.requested and question.requested prompts in farmslot chat.                    |
| `native.session.interrupt`           | tui           |                                                | yes | Stop an active native turn via Esc or /stop inside farmslot chat.                                        |
| `native.session.cancel`              | rpc-only      |                                                |     | Opt-in native runner session; use farmslot rpc with an owning principal and execution node.              |
| `native.session.editQueued`          | rpc-only      |                                                |     | Updates an actively queued follow-up prompt in place while preserving FIFO order and staged attachments. |
| `native.session.steerAllQueued`      | rpc-only      |                                                |     | Coalesces active queued follow-ups in FIFO order and delivers one combined steer turn.                   |
| `native.session.close`               | rpc-only      |                                                |     | Opt-in native runner session; use farmslot rpc with an owning principal and execution node.              |
| `native.session.catalog`             | rpc-only      |                                                |     | Owned agent workspace session; available in Copilot and farmslot rpc.                                    |
| `native.node.listDir`                | rpc-only      |                                                |     | List authorized child directories on a native execution node through farmslot rpc native.node.listDir.   |
| `native.session.workspace.list`      | rpc-only      |                                                |     | Owned agent workspace session; available in Copilot and farmslot rpc.                                    |
| `native.session.workspace.index`     | rpc-only      |                                                |     | Owned agent workspace session; available in Copilot and farmslot rpc.                                    |
| `native.session.workspace.read`      | rpc-only      |                                                |     | Owned agent workspace session; available in Copilot and farmslot rpc.                                    |
| `native.session.workspace.changes`   | rpc-only      |                                                |     | Owned agent workspace session; available in Copilot and farmslot rpc.                                    |
| `native.session.workspace.diff`      | rpc-only      |                                                |     | Owned agent workspace session; available in Copilot and farmslot rpc.                                    |
| `native.session.workspace.resolve`   | rpc-only      |                                                |     | Find which file relative chat paths name on the session's node; available through farmslot rpc.          |
| `native.session.turn.diff`           | rpc-only      |                                                |     | Owned agent workspace session; available in Copilot and farmslot rpc.                                    |
| `native.session.attachment.read`     | rpc-only      |                                                |     | Read one piece of a file staged for an owned native session.                                             |
| `native.session.subagent.read`       | rpc-only      |                                                |     | Subagent activity page.                                                                                  |
| `native.session.work.read`           | rpc-only      |                                                |     | Work Inspector detail.                                                                                   |

## node.\*

| Method                    | Surface       | CLI command                            | TUI | Note                                                                                           |
| ------------------------- | ------------- | -------------------------------------- | --- | ---------------------------------------------------------------------------------------------- |
| `node.enrollment.create`  | rpc-only      | `farmslot rpc node.enrollment.create`  |     | One-use code that adds the caller's own machine; Command Center shows it under My machines.    |
| `node.enrollment.redeem`  | typed-command | `farmslot node join`                   |     | Exchanges the one-use code for the machine's name and credential.                              |
| `node.enrollment.list`    | rpc-only      | `farmslot rpc node.enrollment.list`    |     | Members' machines, waiting and approved.                                                       |
| `node.enrollment.approve` | rpc-only      | `farmslot rpc node.enrollment.approve` |     | Lets a member's waiting machine join; Command Center shows it on the fleet page.               |
| `node.enrollment.revoke`  | rpc-only      | `farmslot rpc node.enrollment.revoke`  |     | Refuses a waiting machine or removes an approved one.                                          |
| `node.enrollment.leave`   | typed-command | `farmslot node leave`                  |     |                                                                                                |
| `node.drain`              | typed-command | `farmslot node`                        |     |                                                                                                |
| `node.health`             | rpc-only      |                                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `node.health.all`         | rpc-only      |                                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |

## nodes.\*

| Method         | Surface       | CLI command        | TUI | Note |
| -------------- | ------------- | ------------------ | --- | ---- |
| `nodes.list`   | typed-command | `farmslot gateway` |     |      |
| `nodes.deploy` | typed-command | `farmslot node`    |     |      |

## operator.\*

| Method                   | Surface       | CLI command     | TUI | Note                                                                                           |
| ------------------------ | ------------- | --------------- | --- | ---------------------------------------------------------------------------------------------- |
| `operator.snapshot`      | rpc-only      |                 |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `operator.prefs.get`     | rpc-only      |                 |     | Own synced preferences.                                                                        |
| `operator.prefs.set`     | rpc-only      |                 |     | Own synced preferences.                                                                        |
| `operator.pins.get`      | typed-command | `farmslot pins` |     |                                                                                                |
| `operator.pins.set`      | rpc-only      |                 |     | Own synced pins; changed from Command Center and Companion.                                    |
| `operator.quickAsks.get` | rpc-only      |                 |     | Own synced Quick Asks.                                                                         |
| `operator.quickAsks.set` | rpc-only      |                 |     | Own synced Quick Asks.                                                                         |

## packs.\*

| Method                    | Surface  | CLI command | TUI | Note                     |
| ------------------------- | -------- | ----------- | --- | ------------------------ |
| `packs.autoUpdate.status` | rpc-only |             |     | Pack auto-update status. |

## pairing.\*

| Method               | Surface       | CLI command                       | TUI | Note                                                                                           |
| -------------------- | ------------- | --------------------------------- | --- | ---------------------------------------------------------------------------------------------- |
| `pairing.create`     | typed-command | `farmslot pair`                   |     |                                                                                                |
| `pairing.createSelf` | rpc-only      | `farmslot rpc pairing.createSelf` |     | Pair one more device of the caller; no other person can be named.                              |
| `pairing.candidates` | rpc-only      |                                   |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `pairing.exchange`   | typed-command | `farmslot login --code`           |     |                                                                                                |

## pr.\*

| Method              | Surface       | CLI command   | TUI | Note                                                                                           |
| ------------------- | ------------- | ------------- | --- | ---------------------------------------------------------------------------------------------- |
| `pr.status`         | typed-command | `farmslot pr` |     |                                                                                                |
| `pr.list`           | typed-command | `farmslot pr` |     |                                                                                                |
| `pr.monitor`        | rpc-only      |               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `pr.reviewComments` | rpc-only      |               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `pr.addComment`     | rpc-only      |               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `pr.resolveThread`  | rpc-only      |               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `pr.forSlot`        | rpc-only      |               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `pr.editComment`    | rpc-only      |               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `pr.deleteComment`  | rpc-only      |               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `pr.submitReview`   | rpc-only      |               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |

## principal.\*

| Method                      | Surface       | CLI command                                         | TUI | Note                                                                           |
| --------------------------- | ------------- | --------------------------------------------------- | --- | ------------------------------------------------------------------------------ |
| `principal.create`          | typed-command | `farmslot principal create`                         |     |                                                                                |
| `principal.reuseRetiredId`  | typed-command | `farmslot principal create --reuse-retired-id <id>` |     | Admin-only explicit replacement; ordinary creation keeps retired ids reserved. |
| `principal.bindNativeOwner` | typed-command | `farmslot principal bind-native-owner`              |     |                                                                                |
| `principal.list`            | typed-command | `farmslot principal list`                           |     |                                                                                |
| `principal.grant`           | typed-command | `farmslot principal grant`                          |     |                                                                                |
| `principal.revokeRole`      | typed-command | `farmslot principal revokeRole`                     |     |                                                                                |
| `principal.retire`          | typed-command | `farmslot principal retire`                         |     |                                                                                |

## project.\*

| Method                      | Surface       | CLI command                       | TUI | Note                                                                                              |
| --------------------------- | ------------- | --------------------------------- | --- | ------------------------------------------------------------------------------------------------- |
| `project.integrationStatus` | typed-command | `farmslot project maturity`       |     |                                                                                                   |
| `project.import`            | typed-command | `farmslot project import`         |     |                                                                                                   |
| `project.update`            | typed-command | `farmslot project update`         |     |                                                                                                   |
| `project.export`            | typed-command | `farmslot project export`         |     |                                                                                                   |
| `project.operation`         | na            |                                   |     | Progress of an import or update started in Command Center; the CLI runs the same engine in place. |
| `project.sourceStatus`      | typed-command | `farmslot project status`         |     |                                                                                                   |
| `project.checkUpdates`      | typed-command | `farmslot project status --check` |     |                                                                                                   |

## providerAccounts.\*

| Method                          | Surface       | CLI command      | TUI | Note                                                                                   |
| ------------------------------- | ------------- | ---------------- | --- | -------------------------------------------------------------------------------------- |
| `providerAccounts.snapshot`     | typed-command | `farmslot quota` |     |                                                                                        |
| `providerAccounts.resetOptions` | na            |                  |     | Settings → Subscriptions reads the banked resets of the account it opens.              |
| `providerAccounts.useReset`     | na            |                  |     | A person confirms this in Command Center. The gateway refuses CLI and service callers. |

## prPush.\*

| Method               | Surface  | CLI command | TUI | Note                                                                           |
| -------------------- | -------- | ----------- | --- | ------------------------------------------------------------------------------ |
| `prPush.register`    | rpc-only |             |     | Recipient-scoped PR attention and Companion push registration/delivery status. |
| `prPush.unregister`  | rpc-only |             |     | Recipient-scoped PR attention and Companion push registration/delivery status. |
| `prPush.list`        | rpc-only |             |     | Recipient-scoped PR attention and Companion push registration/delivery status. |
| `prPush.acknowledge` | rpc-only |             |     | Recipient-scoped PR attention and Companion push registration/delivery status. |

## prReview.\*

| Method                  | Surface  | CLI command                          | TUI | Note                                                                                     |
| ----------------------- | -------- | ------------------------------------ | --- | ---------------------------------------------------------------------------------------- |
| `prReview.submit`       | rpc-only | `farmslot rpc prReview.submit`       |     | Submit an idempotent PR review/QA request under a team policy.                           |
| `prReview.publish`      | rpc-only | `farmslot rpc prReview.publish`      |     | Publish or reconcile a completed static review using its recorded account and authority. |
| `prReview.get`          | rpc-only | `farmslot rpc prReview.get`          |     | Read the authenticated owner's review request and linked work.                           |
| `prReview.cancel`       | rpc-only | `farmslot rpc prReview.cancel`       |     | Cancel unstarted review intake and retain its idempotency receipt.                       |
| `prReview.request`      | rpc-only | `farmslot rpc prReview.request`      |     | Ask for a review of a pull request on the caller's board; it waits for a team.           |
| `prReview.held.list`    | rpc-only | `farmslot rpc prReview.held.list`    |     | Members' review requests waiting for a team.                                             |
| `prReview.held.accept`  | rpc-only | `farmslot rpc prReview.held.accept`  |     | Accept a member's review request for the commit and team revision the owner saw.         |
| `prReview.held.decline` | rpc-only | `farmslot rpc prReview.held.decline` |     | Decline a member's review request.                                                       |

## prRules.\*

| Method                      | Surface  | CLI command                              | TUI | Note                                                                                                   |
| --------------------------- | -------- | ---------------------------------------- | --- | ------------------------------------------------------------------------------------------------------ |
| `prRules.list`              | rpc-only | `farmslot rpc prRules.list`              |     | Team PR trigger rules and durable review intake.                                                       |
| `prRules.projectImport`     | rpc-only | `farmslot rpc prRules.projectImport`     |     | Inspect a GitHub Project/view and import typed filter mappings without saving policy or starting work. |
| `prRules.teamSave`          | rpc-only | `farmslot rpc prRules.teamSave`          |     | Team PR trigger rules and durable review intake.                                                       |
| `prRules.ruleSave`          | rpc-only | `farmslot rpc prRules.ruleSave`          |     | Team PR trigger rules and durable review intake.                                                       |
| `prRules.preview`           | rpc-only | `farmslot rpc prRules.preview`           |     | Team PR trigger rules and durable review intake.                                                       |
| `prRules.setEnabled`        | rpc-only | `farmslot rpc prRules.setEnabled`        |     | Team PR trigger rules and durable review intake.                                                       |
| `prRules.scan`              | rpc-only | `farmslot rpc prRules.scan`              |     | Team PR trigger rules and durable review intake.                                                       |
| `prRules.acknowledgeAction` | rpc-only | `farmslot rpc prRules.acknowledgeAction` |     | Acknowledge a rule notification for the authenticated recipient.                                       |
| `prRules.accept`            | rpc-only | `farmslot rpc prRules.accept`            |     | Accept or defer durable PR review intake.                                                              |
| `prRules.defer`             | rpc-only | `farmslot rpc prRules.defer`             |     | Accept or defer durable PR review intake.                                                              |

## prWatch.\*

| Method                      | Surface       | CLI command                              | TUI | Note                                                                         |
| --------------------------- | ------------- | ---------------------------------------- | --- | ---------------------------------------------------------------------------- |
| `prWatch.list`              | typed-command | `farmslot pr watch list`                 |     | Persistent PR subscriptions; shared with Command Center and Companion.       |
| `prWatch.get`               | typed-command | `farmslot pr watch status`               |     | Resolve one PR monitor by id (owner/repo#num resolves through prWatch.list). |
| `prWatch.subscribe`         | rpc-only      | `farmslot rpc prWatch.subscribe`         |     | Persistent PR subscriptions; shared with Command Center and Companion.       |
| `prWatch.configure`         | rpc-only      | `farmslot rpc prWatch.configure`         |     | Persistent PR subscriptions; shared with Command Center and Companion.       |
| `prWatch.lifecycle`         | typed-command | `farmslot pr watch pause\|resume\|stop`  |     | Persistent PR subscriptions; shared with Command Center and Companion.       |
| `prWatch.acknowledge`       | rpc-only      | `farmslot rpc prWatch.acknowledge`       |     | Persistent PR subscriptions; shared with Command Center and Companion.       |
| `prWatch.refresh`           | rpc-only      | `farmslot rpc prWatch.refresh`           |     | Persistent PR subscriptions; shared with Command Center and Companion.       |
| `prWatch.repair`            | rpc-only      | `farmslot rpc prWatch.repair`            |     | Request repair of monitored PR incidents with explicit execution selection.  |
| `prWatch.handoff`           | rpc-only      |                                          |     | Handoff PR run to 0-slot watch.                                              |
| `prWatch.escalate`          | rpc-only      |                                          |     | Escalate PR repair to Tier C.                                                |
| `prWatch.pruneWorkspace`    | typed-command | `farmslot pr watch prune`                |     | Prune PR repair worktree.                                                    |
| `prWatch.projectPolicy.set` | rpc-only      | `farmslot rpc prWatch.projectPolicy.set` |     | Opt into monitoring newly published PRs per project.                         |

## recipe.\*

| Method                      | Surface       | CLI command       | TUI | Note                                                                                           |
| --------------------------- | ------------- | ----------------- | --- | ---------------------------------------------------------------------------------------------- |
| `recipe.rerun`              | rpc-only      |                   |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `recipe.cancel`             | rpc-only      |                   |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `recipe.command`            | rpc-only      |                   |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `recipe.projectHookCommand` | typed-command | `farmslot recipe` |     |                                                                                                |
| `recipe.projectHookRun`     | typed-command | `farmslot recipe` |     |                                                                                                |

## resource.\*

| Method                       | Surface       | CLI command                  | TUI | Note                                                                                                                                                        |
| ---------------------------- | ------------- | ---------------------------- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resource.observers.replace` | na            |                              |     | Connection-bound collector interest replacement, sent by the shared client cache on its existing authenticated socket.                                      |
| `resource.list`              | rpc-only      |                              |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                                              |
| `resource.control`           | rpc-only      |                              |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                                              |
| `resource.health`            | rpc-only      |                              |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                                              |
| `resource.cleanup`           | rpc-only      |                              |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                                              |
| `resource.watch.setEnabled`  | rpc-only      |                              |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                                              |
| `resource.pressure.snapshot` | typed-command | `farmslot resource pressure` |     |                                                                                                                                                             |
| `resource.pressure.history`  | rpc-only      |                              |     | Lightweight history-only read for fast Command Center first paint; the typed `farmslot resource pressure` command already renders the full snapshot.        |
| `resource.device.inventory`  | rpc-only      |                              |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. Also used by the Command Center recipe replay device picker. |

## roadmap.\*

| Method                          | Surface       | CLI command                             | TUI | Note |
| ------------------------------- | ------------- | --------------------------------------- | --- | ---- |
| `roadmap.list`                  | typed-command | `farmslot roadmap list`                 | yes |      |
| `roadmap.get`                   | typed-command | `farmslot roadmap get`                  | yes |      |
| `roadmap.save`                  | typed-command | `farmslot roadmap save`                 | yes |      |
| `roadmap.delete`                | typed-command | `farmslot roadmap delete`               |     |      |
| `roadmap.refine`                | typed-command | `farmslot roadmap refine`               |     |      |
| `roadmap.refinementSession.get` | typed-command | `farmslot roadmap refinement-session`   |     |      |
| `roadmap.prompt.get`            | typed-command | `farmslot roadmap prompt-get`           |     |      |
| `roadmap.promotionDraft.list`   | typed-command | `farmslot roadmap promotion-draft list` |     |      |
| `roadmap.promotionDraft.get`    | typed-command | `farmslot roadmap promotion-draft get`  |     |      |
| `roadmap.promotionDraft.save`   | typed-command | `farmslot roadmap promotion-draft save` |     |      |
| `roadmap.promote`               | typed-command | `farmslot roadmap promote`              |     |      |

## run.\*

| Method                         | Surface       | CLI command                                                | TUI | Note                                                                                                                |
| ------------------------------ | ------------- | ---------------------------------------------------------- | --- | ------------------------------------------------------------------------------------------------------------------- |
| `run.bundle.export`            | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.bundle.import`            | typed-command | `farmslot runs`                                            |     |                                                                                                                     |
| `run.bundle.list`              | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.bundle.retain`            | typed-command | `farmslot runs bundle retain`                              |     |                                                                                                                     |
| `run.create`                   | typed-command | `farmslot run`                                             |     |                                                                                                                     |
| `run.createNative`             | typed-command | `farmslot run --transport native`                          |     |                                                                                                                     |
| `run.get`                      | typed-command | `farmslot run`                                             |     |                                                                                                                     |
| `run.searchArtifacts`          | rpc-only      |                                                            |     | Bounded literal search of retained run artifacts; use `farmslot rpc run.searchArtifacts <json>`.                    |
| `run.contextBundle`            | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.recoveryProposal`         | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.list`                     | typed-command | `farmslot run`                                             | yes |                                                                                                                     |
| `run.slotHistory`              | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.cancel`                   | typed-command | `farmslot run`                                             |     |                                                                                                                     |
| `run.forceComplete`            | typed-command | `farmslot run force-complete`                              |     |                                                                                                                     |
| `run.pause`                    | typed-command | `farmslot run pause`                                       |     |                                                                                                                     |
| `run.resume`                   | typed-command | `farmslot run resume`                                      |     |                                                                                                                     |
| `run.adopt`                    | typed-command | `farmslot run adopt`                                       |     |                                                                                                                     |
| `run.replayStep`               | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.activateOnSlot`           | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.autoRecovery.stop`        | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.ciWatch.poke`             | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.refreshReviewGate`        | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.rereviewLatestHead`       | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.refreshPublishPackage`    | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.extendReviewBudget`       | typed-command | `farmslot run extend-review-budget`                        |     | Authenticated admin grants scoped additional rounds on the owned unpublished run.                                   |
| `run.refreshPublishedEvidence` | rpc-only      |                                                            |     | Repair hosted evidence on a finished published run through farmslot rpc; preserves historical approval and reviews. |
| `run.refreshMirror`            | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.rehydratePrNumber`        | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.adoptPublishedPr`         | typed-command | `farmslot run adopt-published-pr`                          |     | Credential-backed adoption of an existing same-repository publication by content match, or an attested head.        |
| `run.interactiveDev.resolve`   | typed-command | `farmslot run resolve-interactive`                         |     |                                                                                                                     |
| `run.review`                   | typed-command | `farmslot run review`                                      |     |                                                                                                                     |
| `run.close`                    | typed-command | `farmslot run close`                                       |     |                                                                                                                     |
| `run.forSlot`                  | typed-command | `farmslot run for-slot`                                    |     |                                                                                                                     |
| `run.resolveDecision`          | typed-command | `farmslot run`                                             | yes |                                                                                                                     |
| `run.overrideClaim`            | typed-command | `farmslot run gate --action mark-untestable`               |     | farmslot run gate --action mark-untestable records a verified human exception without resolving the gate.           |
| `run.attestBeforeAttempt`      | typed-command | `farmslot run gate --action attest-before-attempt`         |     | Records a verified person attestation of a same-run before-only attempt without resolving the gate.                 |
| `run.reviewVisualClaim`        | typed-command | `farmslot run gate --action confirm-visual\|reject-visual` |     | Record authenticated visual meaning for captured evidence without resolving the gate.                               |
| `run.probeWorkerSignal`        | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.sessionCommand`           | typed-command | `farmslot run session`                                     |     |                                                                                                                     |
| `run.grade`                    | typed-command | `farmslot run grade`                                       |     |                                                                                                                     |
| `run.getGrade`                 | typed-command | `farmslot run get-grade`                                   |     |                                                                                                                     |
| `run.grade.external.record`    | rpc-only      |                                                            |     | Appends an external grade line (ADR-039 Amendment 10) via farmslot rpc run.grade.external.record.                   |
| `run.interview.record`         | rpc-only      |                                                            |     | Stores a post-run interview (ADR-039 Amendment 10) via farmslot rpc run.interview.record.                           |
| `run.episode.recapture`        | typed-command | `farmslot runs episodes recapture`                         |     |                                                                                                                     |
| `run.proposeImprovement`       | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.delete`                   | typed-command | `farmslot run delete`                                      |     |                                                                                                                     |
| `run.archive`                  | typed-command | `farmslot run`                                             |     |                                                                                                                     |
| `run.bulkDelete`               | typed-command | `farmslot run delete`                                      |     |                                                                                                                     |
| `run.cleanup`                  | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.tags.set`                 | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.linkedTickets.set`        | rpc-only      |                                                            |     | Operator-added Jira metadata; use the existing farmslot rpc entry.                                                  |
| `run.tags.list`                | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.backfillSummaries`        | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.recipeRunsForSlot`        | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |
| `run.recipeRunsForRun`         | rpc-only      |                                                            |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                      |

## runner.\*

| Method                     | Surface  | CLI command | TUI | Note                                         |
| -------------------------- | -------- | ----------- | --- | -------------------------------------------- |
| `runner.modelCatalog`      | rpc-only |             |     | Query the runner model-discovery capability. |
| `runner.visibleModels.get` | rpc-only |             |     | Read saved visible runner models.            |
| `runner.visibleModels.set` | rpc-only |             |     | Save visible runner models.                  |

## runtime.\*

| Method                          | Surface       | CLI command                              | TUI | Note                                                                                                                                                       |
| ------------------------------- | ------------- | ---------------------------------------- | --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime.capability.list`       | rpc-only      |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                                             |
| `runtime.capability.acquire`    | typed-command | `farmslot resource capability acquire`   |     |                                                                                                                                                            |
| `runtime.capability.release`    | typed-command | `farmslot resource capability release`   |     | Also used by the Command Center runtime-capabilities panel.                                                                                                |
| `runtime.capability.status`     | rpc-only      |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. Also used by the Command Center runtime-capabilities panel. |
| `runtime.capability.claims`     | rpc-only      |                                          |     | Capability claims/waiters.                                                                                                                                 |
| `runtime.capability.stopWarm`   | typed-command | `farmslot resource capability stop-warm` |     | Also used by the Command Center Slot View to stop a warm provider.                                                                                         |
| `runtime.capability.retryClean` | rpc-only      |                                          |     | Admin: Devices hub clean.                                                                                                                                  |
| `runtime.posture.status`        | typed-command | `farmslot resource posture status`       |     |                                                                                                                                                            |
| `runtime.posture.preview`       | typed-command | `farmslot resource posture preview`      |     |                                                                                                                                                            |
| `runtime.posture.apply`         | typed-command | `farmslot resource posture apply`        |     |                                                                                                                                                            |

## screen.\*

| Method               | Surface | CLI command | TUI | Note                                        |
| -------------------- | ------- | ----------- | --- | ------------------------------------------- |
| `screen.subscribe`   | na      |             |     | Binary screen-capture relay for the web UI. |
| `screen.unsubscribe` | na      |             |     | Binary screen-capture relay for the web UI. |
| `screen.requestIdr`  | na      |             |     | Gateway-to-node screen keyframe request.    |
| `screen.thumbnail`   | na      |             |     | Binary screen-capture relay for the web UI. |

## search.\*

| Method         | Surface | CLI command | TUI | Note                                 |
| -------------- | ------- | ----------- | --- | ------------------------------------ |
| `search.query` | na      |             |     | Slot Workspace code search (web UI). |

## slot.\*

| Method                   | Surface       | CLI command            | TUI | Note                                                                                                                                                                                                                 |
| ------------------------ | ------------- | ---------------------- | --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slot.check`             | typed-command | `farmslot slot`        |     | Owned slots refuse before source sync and health hooks unless `slot check --force` is explicit.                                                                                                                      |
| `slot.prepare`           | typed-command | `farmslot slot`        | yes |                                                                                                                                                                                                                      |
| `slot.release`           | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.claimManual`       | rpc-only      |                        |     | Atomically reserves a ready slot and spawns a standalone native session rooted at the slot repo (ADR-076 Phase 1); use `farmslot rpc slot.claimManual` until promoted to a typed subcommand.                         |
| `slot.releaseManual`     | rpc-only      |                        |     | Releases an active manual slot reservation after closing its linked native session and verifying baseline cleanliness (ADR-076 Phase 1); use `farmslot rpc slot.releaseManual` until promoted to a typed subcommand. |
| `slot.parked`            | typed-command | `farmslot slot parked` |     |                                                                                                                                                                                                                      |
| `slot.recycle`           | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.refresh`           | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.cleanup`           | rpc-only      |                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                                                                                                       |
| `slot.prepareStatus`     | rpc-only      |                        |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                                                                                                       |
| `slot.fixtureRefresh`    | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.monitor`           | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.show`              | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.softRefresh`       | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.reopen`            | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.autoRefresh`       | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.captureScreenshot` | rpc-only      |                        |     | On-demand live slot device/simulator/CDP screenshot capture for Companion annotator and operators.                                                                                                                   |
| `slot.openEditor`        | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.action.list`       | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |
| `slot.action.run`        | typed-command | `farmslot slot`        |     |                                                                                                                                                                                                                      |

## sources.\*

| Method           | Surface       | CLI command               | TUI | Note |
| ---------------- | ------------- | ------------------------- | --- | ---- |
| `sources.status` | typed-command | `farmslot sources status` |     |      |
| `sources.sync`   | typed-command | `farmslot sources sync`   |     |      |
| `sources.pin`    | typed-command | `farmslot sources pin`    |     |      |
| `sources.unpin`  | typed-command | `farmslot sources unpin`  |     |      |

## stream.\*

| Method               | Surface | CLI command | TUI | Note                                |
| -------------------- | ------- | ----------- | --- | ----------------------------------- |
| `stream.subscribe`   | na      |             |     | Binary stream relay for the web UI. |
| `stream.unsubscribe` | na      |             |     | Binary stream relay for the web UI. |
| `stream.snapshot`    | na      |             |     | Binary stream relay for the web UI. |
| `stream.requestIdr`  | na      |             |     | Binary stream relay for the web UI. |

## task.\*

| Method          | Surface  | CLI command | TUI | Note                                                                                           |
| --------------- | -------- | ----------- | --- | ---------------------------------------------------------------------------------------------- |
| `task.progress` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |

## terminal.\*

| Method                        | Surface | CLI command | TUI | Note                                                                                      |
| ----------------------------- | ------- | ----------- | --- | ----------------------------------------------------------------------------------------- |
| `terminal.subscribe`          | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.unsubscribe`        | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.send`               | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.snapshot`           | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.input`              | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.scroll`             | na      |             |     | Web terminal PTY surface (Command Center and Companion).                                  |
| `terminal.resize`             | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.reinit`             | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.attachment.upload`  | na      |             |     | Web terminal image paste/drag-drop (Command Center); carries browser-held image bytes.    |
| `terminal.attachment.deliver` | na      |             |     | Web terminal image paste/drag-drop (Command Center); hands the staged path to the runner. |
| `terminal.attachment.cleanup` | na      |             |     | Web terminal image paste/drag-drop (Command Center); also called by slot release.         |
| `terminal.worker.subscribe`   | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.worker.unsubscribe` | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.worker.input`       | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.worker.scroll`      | na      |             |     | Web terminal PTY surface (Command Center and Companion).                                  |
| `terminal.worker.resize`      | na      |             |     | Web terminal PTY surface (Command Center).                                                |
| `terminal.worker.snapshot`    | na      |             |     | Web terminal PTY surface (Command Center).                                                |

## tmux.\*

| Method                      | Surface  | CLI command                              | TUI | Note                                                                                                                          |
| --------------------------- | -------- | ---------------------------------------- | --- | ----------------------------------------------------------------------------------------------------------------------------- |
| `tmux.split`                | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.selectPane`           | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.killPane`             | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.zoomPane`             | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.newWindow`            | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.selectWindow`         | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.list`                 | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.worker.list`          | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.worker.createSession` | rpc-only | `farmslot rpc tmux.worker.createSession` |     | Creates an isolated terminal on an explicitly selected connected machine; Command Center reuses the existing terminal viewer. |
| `tmux.worker.restore`       | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.worker.endSession`    | rpc-only | `farmslot rpc tmux.worker.endSession`    |     | Command Center ends an explicitly confirmed unmanaged session after checking current pane identity.                           |
| `tmux.renameWindow`         | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.sendKeys`             | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.pasteText`            | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |
| `tmux.synchronizePanes`     | rpc-only |                                          |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted.                                |

## workbench.\*

| Method                        | Surface  | CLI command | TUI | Note                                 |
| ----------------------------- | -------- | ----------- | --- | ------------------------------------ |
| `workbench.list`              | rpc-only |             |     | Workbench list projection (ADR-080). |
| `workbench.get`               | rpc-only |             |     | Workbench entity detail (ADR-080).   |
| `workbench.attention.resolve` | rpc-only |             |     | Answer a waiting row.                |

## worker.\*

| Method                               | Surface  | CLI command | TUI | Note                                                                                           |
| ------------------------------------ | -------- | ----------- | --- | ---------------------------------------------------------------------------------------------- |
| `worker.session.history.get`         | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `worker.session.history.subscribe`   | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `worker.session.history.unsubscribe` | rpc-only |             |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |

## workGraph.\*

| Method                        | Surface       | CLI command                   | TUI | Note                                                                                           |
| ----------------------------- | ------------- | ----------------------------- | --- | ---------------------------------------------------------------------------------------------- |
| `workGraph.create`            | typed-command | `farmslot graph create`       |     |                                                                                                |
| `workGraph.get`               | typed-command | `farmslot graph show`         |     |                                                                                                |
| `workGraph.list`              | typed-command | `farmslot graph list`         |     |                                                                                                |
| `workGraph.addNode`           | typed-command | `farmslot graph add-node`     |     |                                                                                                |
| `workGraph.addNodesBatch`     | rpc-only      |                               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `workGraph.addEdge`           | typed-command | `farmslot graph add-edge`     |     |                                                                                                |
| `workGraph.upsertEdge`        | rpc-only      |                               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `workGraph.removeNode`        | typed-command | `farmslot graph remove-node`  |     |                                                                                                |
| `workGraph.removeEdge`        | typed-command | `farmslot graph remove-edge`  |     |                                                                                                |
| `workGraph.reorderLane`       | rpc-only      |                               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `workGraph.updateNode`        | rpc-only      |                               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `workGraph.activate`          | typed-command | `farmslot graph activate`     |     |                                                                                                |
| `workGraph.pause`             | typed-command | `farmslot graph pause`        |     |                                                                                                |
| `workGraph.retry`             | typed-command | `farmslot graph retry`        |     |                                                                                                |
| `workGraph.attachRun`         | typed-command | `farmslot graph attach-run`   |     |                                                                                                |
| `workGraph.gateResolve`       | typed-command | `farmslot graph gate-resolve` |     |                                                                                                |
| `workGraph.schedulerTick`     | typed-command | `farmslot graph tick`         |     |                                                                                                |
| `workGraph.proposeStackSplit` | rpc-only      |                               |     | Interim: no dedicated typed subcommand yet; use `farmslot rpc <method> [json]` until promoted. |
| `workGraph.goal.configure`    | rpc-only      |                               |     | Save AFK goal caps as a draft.                                                                 |
| `workGraph.goal.activate`     | rpc-only      |                               |     | Operator AFK goal approval.                                                                    |
| `workGraph.archive`           | typed-command | `farmslot graph archive`      |     |                                                                                                |
| `workGraph.clone`             | typed-command | `farmslot graph clone`        |     |                                                                                                |
| `workGraph.delete`            | typed-command | `farmslot graph delete`       |     |                                                                                                |
| `workGraph.card.upsert`       | rpc-only      |                               |     | Upsert a graph Lead card.                                                                      |
| `workGraph.card.remove`       | rpc-only      |                               |     | Remove a graph Lead card.                                                                      |
| `workGraph.card.list`         | rpc-only      |                               |     | List graph Lead cards.                                                                         |
| `workGraph.card.transition`   | rpc-only      |                               |     | Set card receipt status.                                                                       |

## workspace.\*

| Method                        | Surface | CLI command | TUI | Note                              |
| ----------------------------- | ------- | ----------- | --- | --------------------------------- |
| `workspace.metro.subscribe`   | na      |             |     | Slot Workspace IDE view (web UI). |
| `workspace.metro.unsubscribe` | na      |             |     | Slot Workspace IDE view (web UI). |
